// app.js — top-level orchestrator (post-split, 2026-06-10).
//
// After the two-round app.js split (2026-05-13 utilities/state machines,
// 2026-06-10 view orchestrators), this file holds ONLY the top-level glue
// that has no natural feature home:
//   • Messenger bootstrap — adapter init.
//   • checkAuth() / loadInitData() — the cloud auth-orchestration entry point.
//   • switchTab() / switchHealthTab() / switchMedTab() — section lifecycle.
//   • The held-refresh cluster (requestTabRefresh / reloadCurrentTab
//     / isSafeToAutoRefresh) — cross-section refresh coordination.
//   • Top-level wiring — control bindings (bindMedicationControls etc.),
//     handlePushAction routing, tab-order persistence, and the shared
//     webpush-status helpers (applyWebpushStatus/hideWebpushStatus) that the
//     cloud Notifications settings block uses.
//
// View orchestrators now live in their own feature modules:
//   features/today-loader.js  (window.TodayLoader)   — Today view loading.
//   features/settings.js      (window.SettingsView)  — Settings view.
//   features/meds-history.js  (window.MedsHistory)   — med modal + history.
//   features/workout/modals.js(window.WorkoutModals) — workout start/snooze/skip.
//
// Justified leftovers (documented per Task 5 of the split plan): the shared
// cross-feature module globals `medications`, `editingMedId`, and `formatDate`
// (declared near the "// State" marker below) stay here as their single
// declaration site. Several feature files read/write them by bare name —
// auth-bootstrap.js mirrors window.medications, meds.js / meds-history.js
// mutate editingMedId, and bp.js / weight.js / meds.js call formatDate — so
// moving them into any one feature module would make them private and break
// the others. They are owned here until a dedicated shared-state pass.
//
// Bootstrap the messenger host. window.MessengerAdapter (the BrowserAdapter)
// is set synchronously at the top of core/messenger-adapter.js so this never
// null-checks; init() resolves immediately.
window.MessengerAdapter.init();

var initialAuthLoad = false;

// Auth-cache constants and helpers are defined in features/auth-flow.js.
// checkAuth() (below) calls saveAuthState / getCachedAuthState / clearAuthState
// by name; those names resolve to the window-scoped definitions from auth-flow.js
// which is always loaded before checkAuth() is ever invoked.

if (!window.DataStore) {
    throw new Error('DataStore is not available. Ensure data-store.js loads before app.js');
}

// cacheApiSnapshot, normalizeSettingsBundle, applyBootstrapPayload,
// hydrateFeatureSettingsFromBundle, hydrateMedicationsFromDexie, and
// hydrateSectionsFromDexie live in features/auth-bootstrap.js (Plan
// 2026-05-13-split-app-js.md, Task 3). They remain reachable as the
// original window.X globals through the backwards-compat shims at the
// bottom of that file.

const TAB_ORDER_STORAGE_KEY = 'medtracker_tab_order';

// Persist tab_order to localStorage so it survives settings_bundle cache
// invalidations (timezone updates, feature toggles, 'settings' change-stream
// events) that would otherwise drop the user's Today card order until a full
// bootstrap restores it. /api/settings has no tab_order field, so the bundle
// fetcher needs a durable fallback.
function persistTabOrder(order) {
    if (!Array.isArray(order)) return;
    try {
        localStorage.setItem(TAB_ORDER_STORAGE_KEY, JSON.stringify(order));
    } catch (_) { /* localStorage unavailable — best-effort */ }
}

function readPersistedTabOrder() {
    try {
        const raw = localStorage.getItem(TAB_ORDER_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : null;
    } catch (_) { return null; }
}

function clearPersistedTabOrder() {
    try {
        localStorage.removeItem(TAB_ORDER_STORAGE_KEY);
    } catch (_) { /* localStorage unavailable — best-effort */ }
}

// Load init data (feature settings) needed before first render.
// Falls back gracefully so auth flow is not blocked on failure.
// apiCall() already catches errors and returns null – no try/catch needed here.
async function loadInitData() {
    const res = await apiCall('/api/init', 'GET');
    if (res && res.features) {
        window.SettingsState.applyBootstrapFeatures(res.features);
        updateFeatureTabVisibility();
    }
}

// Check Auth Environment — cloud-only. cloud-boot.js warm-unlocks the vault
// and installs the apiCall shim asynchronously; MedTrackerCloudReady gates
// the first network touch the same way. No cookie, no login UI.
async function checkAuth() {
    // Preflight Dexie hydration runs before any bootstrap fetch so a
    // relaunch-while-offline already has the meds list in DataStore by the
    // time the first switchTab() / Today tile / loadMeds() reads it.
    await hydrateMedicationsFromDexie();
    await hydrateSectionsFromDexie();

    if (window.MedTrackerCloudReady) {
        try { await window.MedTrackerCloudReady; } catch (_) { /* boot() already redirects to /unlock on failure */ }
    }
    sessionStorage.removeItem('medtracker_auth_reload_in_progress');
    saveAuthState('cloud');
    const bootstrap = await apiCall('/api/bootstrap', 'GET');
    if (bootstrap) {
        await applyBootstrapPayload(bootstrap);
    } else {
        await loadInitData();
        if (!window.SettingsState.isLoaded() && window.DataStore) {
            try {
                const cachedBundle = await window.DataStore.getCached('settings_bundle');
                if (cachedBundle) {
                    hydrateFeatureSettingsFromBundle(cachedBundle);
                }
            } catch (_) { /* best-effort cache read */ }
        }
    }
    return true;
}

// Bootstrap orchestration lives in features/bootstrap.js (loaded after all feature scripts).

// Shared webpush-status helpers for the Settings Notifications blocks
// (features/settings.js cloud branch calls these by name).
const WEBPUSH_STATUS_VARIANT_CLASSES = [
    'status-success', 'status-error', 'status-muted',
    'wg-tag--mono--success', 'wg-tag--mono--alert', 'wg-tag--mono--muted',
];
const WEBPUSH_STATUS_VARIANT_MAP = {
    success: ['status-success', 'wg-tag--mono--success'],
    error: ['status-error', 'wg-tag--mono--alert'],
    muted: ['status-muted', 'wg-tag--mono--muted'],
};

function applyWebpushStatus(status, text, variant) {
    status.textContent = text;
    status.classList.remove('wg-settings-hidden', ...WEBPUSH_STATUS_VARIANT_CLASSES);
    const classes = WEBPUSH_STATUS_VARIANT_MAP[variant];
    if (classes) status.classList.add(...classes);
}

function hideWebpushStatus(status) {
    status.classList.add('wg-settings-hidden');
    status.classList.remove(...WEBPUSH_STATUS_VARIANT_CLASSES);
}

// BP / weight reminder switches (rule 9): the switch reads settings_bundle
// (features/settings.js applyBundle), so the flip lands there first through
// applyOptimistic; a failed POST rolls the bundle and the switch back to
// `was`. `patch` is the POST body; without `enabled` the domain keeps the
// stored value (the RO3 hour-only write, med-inf4.9).
// `body` (default: the patch) is what is POSTed; `patch` is the optimistic
// bundle change, so a UI-only route flag never lands in the bundle.
async function saveReminderToggle(input, url, statusKey, patch = { enabled: input.checked }, was = !input.checked, body = patch) {
    const ds = window.DataStore;
    let handle = null;
    let ok = false;
    try {
        if (ds && typeof ds.applyOptimistic === 'function') {
            // settings_bundle keeps its loadSWR tags (features/settings.js).
            handle = await ds.applyOptimistic('settings_bundle',
                (prev) => (prev ? { ...prev, [statusKey]: { ...(prev[statusKey] || {}), ...patch } } : prev),
                ['settings', 'food_targets', 'feature_settings']);
        }
        // apiCall surfaces its own failure (null).
        ok = !!(await apiCall(url, 'POST', body));
    } catch (e) {
        console.error('Failed to save reminder switch:', e);
    }
    if (ok) {
        await handle?.commit();
    } else {
        await handle?.rollback();
        input.checked = was;
    }
    return ok;
}

// BP / weight reminder time (kit RO1–RO3, med-inf4.9).
const MEASURE_REMINDERS = {
    bp: {
        url: '/api/bp/reminder/toggle', statusUrl: '/api/bp/reminder/status',
        key: 'bpReminderStatus', input: 'bp-reminders-toggle',
        offer: 'Remind you to measure blood pressure?', title: 'Blood pressure reminder',
        note: () => 'Daily, unless you measured recently.',
    },
    weight: {
        url: '/api/weight/reminder/toggle', statusUrl: '/api/weight/reminder/status',
        key: 'weightReminderStatus', input: 'weight-reminders-toggle',
        offer: 'Remind you to weigh in?', title: 'Weight reminder',
        note: (s) => (s.cadence === 'daily' ? 'Every day.' : 'A week after your last weigh-in.'),
    },
};

// The time dialog: an hour stepper (whole hours) in the safeForm shell,
// starting at the status's hour (the domain defaults it: BP 20, weight 9).
// Resolves the picked hour, or null for Not now / Cancel / a dismiss.
function askReminderHour(kind, status, offer) {
    const m = MEASURE_REMINDERS[kind];
    let hour = Number.isInteger(status.preferred_reminder_hour) ? status.preferred_reminder_hour : (kind === 'bp' ? 20 : 9);
    const val = document.createElement('span');
    val.className = 'wg-stepper__val';
    const paint = () => { val.textContent = `${String(hour).padStart(2, '0')}:00`; };
    const stepBtn = (label, icon, delta) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wg-stepper__btn';
        btn.setAttribute('aria-label', label);
        const ico = document.createElement('i');
        ico.className = 'wg-ico';
        const svg = window.WGIcons?.iconSvg(icon);
        if (svg) ico.appendChild(svg);
        btn.appendChild(ico);
        btn.addEventListener('click', () => { hour = (hour + delta + 24) % 24; paint(); });
        return btn;
    };
    const stepper = document.createElement('div');
    stepper.className = 'wg-stepper';
    stepper.append(stepBtn('Earlier', 'minus', -1), val, stepBtn('Later', 'plus', 1));
    paint();
    const note = document.createElement('p');
    note.className = 'mt-confirm-modal__message';
    note.textContent = m.note(status);
    const content = document.createDocumentFragment();
    content.append(stepper, note);
    return safeForm('', content, {
        title: offer ? m.offer : m.title, icon: 'bell', tone: 'info', actsBelow: true,
        cancelLabel: offer ? 'Not now' : 'Cancel', confirmLabel: offer ? 'Remind me' : 'Save',
        collect: () => hour,
    });
}

// RO1/RO2: after the user's own Features switch off → on, offer the reminder
// once — only while no pref record exists (pref_set false, any device). Remind
// me enables it at the picked hour; Not now (or a dismiss) writes a floored
// enabled false (med-inf4.16: `declined`, under any real write, so a device
// that has not pulled cannot switch off a reminder set elsewhere), the answer
// that stops the offer everywhere. Nothing is enabled without the Remind me
// tap. A failed write keeps the offer open for the next switch on.
async function offerMeasureReminder(kind) {
    const m = MEASURE_REMINDERS[kind];
    const status = await apiCall(m.statusUrl, 'GET');
    if (!status || status.pref_set !== false) return;
    const hour = await askReminderHour(kind, status, true);
    const input = document.getElementById(m.input);
    const was = input.checked;
    input.checked = hour !== null;
    const patch = hour === null ? { enabled: false } : { enabled: true, preferred_reminder_hour: hour };
    await saveReminderToggle(input, m.url, m.key, patch, was, hour === null ? { ...patch, declined: true } : patch);
}

// RO3: tapping the BP / Weight row body opens the same dialog (Cancel / Save)
// to change the hour. The write carries the hour only, so the domain keeps the
// stored `enabled` and mutes, even if another device changed them while the
// dialog was open.
async function editMeasureReminderHour(kind) {
    const m = MEASURE_REMINDERS[kind];
    const status = await apiCall(m.statusUrl, 'GET');
    if (!status) return;
    const hour = await askReminderHour(kind, status, false);
    if (hour === null) return;
    const input = document.getElementById(m.input);
    await saveReminderToggle(input, m.url, m.key, { preferred_reminder_hour: hour }, input.checked);
}

for (const kind of Object.keys(MEASURE_REMINDERS)) {
    const body = document.getElementById(MEASURE_REMINDERS[kind].input)
        ?.closest('mt-setting-toggle')?.querySelector('.wg-setting__body');
    if (!body) continue;
    body.setAttribute('role', 'button');
    body.tabIndex = 0;
    body.addEventListener('click', () => editMeasureReminderHour(kind));
    body.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        editMeasureReminderHour(kind);
    });
}

document.getElementById('bp-reminders-toggle').addEventListener('change', function () {
    return saveReminderToggle(this, '/api/bp/reminder/toggle', 'bpReminderStatus');
});

document.getElementById('food-intake-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('food', this.checked);
});

// The Settings switch off → on is the only trigger of the reminder offer (kit
// RO1/RO2): never first run (which calls toggleFeatureSetting directly), a
// sync, an import or a boot. Not awaited — it waits on the dialog.
async function toggleMeasureFeature(kind, enabled) {
    if (await toggleFeatureSetting(kind, enabled) && enabled) {
        offerMeasureReminder(kind).catch((e) => console.error('Reminder offer failed:', e));
    }
}

document.getElementById('bp-feature-toggle').addEventListener('change', async function () {
    await toggleMeasureFeature('bp', this.checked);
});

document.getElementById('weight-feature-toggle').addEventListener('change', async function () {
    await toggleMeasureFeature('weight', this.checked);
});

document.getElementById('health-feature-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('health', this.checked);
});

document.getElementById('gamification-feature-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('gamification', this.checked);
});

document.getElementById('medication-feature-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('medication', this.checked);
});

document.getElementById('workout-feature-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('workout', this.checked);
});

document.getElementById('weekly-digest-feature-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('weekly_digest', this.checked);
});

document.getElementById('trackers-feature-toggle').addEventListener('change', async function () {
    await toggleFeatureSetting('trackers', this.checked);
});
// ED-safe mode switch — saveGamificationMode lives in features/settings.js,
// which loads after this file (resolved at event time). The Experiments /
// Traits / AI story switches went with the Journey screen (bd med-8xw5).
document.getElementById('gam-mode-ed-safe-toggle').addEventListener('change', async function () {
    await saveGamificationMode('ed_safe', this.checked);
});

// Food targets + target bands share one Save: the Settings Targets page's page-bar
// primary (features/settings.js openSettingsPage → saveTargets).

// The weight-unit (kg/lb) preference state machine — the PATCH serial queue,
// the optimistic-rollback baseline, the stale-hydration guard, and the
// segmented-toggle DOM helper — lives in features/weight-unit-state.js.
// app.js delegates via window.WeightUnitState (commit/apply/setPreference);
// window.commitAuthoritativeWeightUnit and window.setWeightUnitPreference
// remain as backwards-compatible shims for features/weight.js and tests.
(function bindWeightUnitSegmented() {
    const root = document.getElementById('weight-unit-segmented');
    if (!root) return;
    root.addEventListener('click', async (event) => {
        const btn = event.target.closest('[data-unit]');
        if (!btn || !root.contains(btn)) return;
        const unit = btn.getAttribute('data-unit');
        if (unit !== 'kg' && unit !== 'lb') return;
        await window.WeightUnitState.setPreference(unit);
    });
})();

document.getElementById('weight-reminders-toggle').addEventListener('change', function () {
    return saveReminderToggle(this, '/api/weight/reminder/toggle', 'weightReminderStatus');
});

// Listen for service worker messages
navigator.serviceWorker && navigator.serviceWorker.addEventListener('message', event => {
    if (event.data.type === 'MEDICATION_CONFIRMED') {
        // Reload data if visible
        refreshMedsAfterMutation();
    } else if (event.data.type === 'BOOTSTRAP_UPDATED' && event.data.data) {
        // Fresh bootstrap data arrived from SW background revalidation
        applyBootstrapPayload(event.data.data).then(() => {
            reloadCurrentTab();
        });
    }
});

// Auto-advance for BP input fields
document.getElementById('bp-systolic').addEventListener('input', function (e) {
    // After 3 digits, move to diastolic
    if (this.value.length >= 3) {
        document.getElementById('bp-diastolic').focus();
    }
});

document.getElementById('bp-diastolic').addEventListener('input', function (e) {
    // After 2 digits, move to pulse
    if (this.value.length >= 2) {
        document.getElementById('bp-pulse').focus();
    }
});

// State
var medications = [];
var editingMedId = null;
// `currentFoodLogs` and `foodTargets` previously lived here as top-level
// `var` declarations. They moved to features/food/log.js as part of the
// food.js split (2026-05-13). `currentFoodLogs` is now closure-private and
// accessed via window.FoodLog.getCurrent(); `foodTargets` is closure-private
// and accessed via window.FoodLog.targets (the legacy window.foodTargets
// alias is still defined for back-compat readers but new code should use
// the namespaced accessor).
// featureSettings + featureSettingsLoaded live in features/auth-bootstrap.js
// behind window.SettingsState (Plan 2026-05-13-split-app-js.md, Task 3).
// The reducer owns the previously-racy three-writer cluster (bootstrap,
// /api/init, Dexie hydration) and mirrors to window.featureSettings,
// window.featureSettingsLoaded, and AppStore on every transition. Readers
// here go through window.featureSettings; writers through SettingsState.

// Default weight-unit preference. Hydrated from /api/bootstrap into a window
// property so weight.js can seed the modal toggle synchronously on open.
// 'kg' is the storage canon and the conservative default before bootstrap
// resolves; persisted in IndexedDB via settings_bundle for offline reload.
if (typeof window.weightUnitPreference !== 'string'
    || (window.weightUnitPreference !== 'kg' && window.weightUnitPreference !== 'lb')) {
    window.weightUnitPreference = 'kg';
}
var formatDate = (dateStr) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    return d.toLocaleString('de-DE', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });
};

// UI Functions
// activateTabGroup + bindTabGroup live in features/tab-controller.js
// (Plan 2026-05-13, Task 6). Local aliases keep this file's call sites
// short; both helpers are also reachable as window.TabController.*.
const activateTabGroup = (tab, options) => window.TabController.activateTabGroup(tab, options);
const bindTabGroup = (options) => window.TabController.bindTabGroup(options);

function switchTab(tab) {
    // The Journey screen is hidden (bd med-8xw5): the `journey` section id stays
    // known (CLAUDE.md rule 6) and always lands on Today — first and before the
    // flags load, since #journey-view is gone and a saved `journey` restores
    // before featureSettingsLoaded (bootstrap.js readSavedActiveTab).
    if (tab === 'journey') tab = 'today';
    const tabToFeature = {
        food: 'food',
        health: 'health',
        bp: 'bp',
        weight: 'weight',
        meds: 'medication',
        workouts: 'workout'
    };
    const feature = tabToFeature[tab];
    if (feature && window.featureSettingsLoaded && !window.featureSettings[feature]) {
        switchTab('today');
        return;
    }

    const activated = activateTabGroup(tab, {
        contentSelector: '.view',
        contentIdFromTab: (tabName) => `${tabName}-view`,
        ariaCurrent: 'page'
    });
    if (!activated) return;

    window.AppStore && window.AppStore.set('currentTab', tab);
    // Persist the active section plus a "last activity" timestamp. bootstrap.js
    // only restores the saved section if the user returns within 30 min;
    // otherwise it opens Today (see readSavedActiveTab).
    try {
        window.localStorage.setItem('mt-active-tab', tab);
        window.localStorage.setItem('mt-active-tab-at', String(Date.now()));
    } catch (_) {}
    if (window.AppKernel && typeof window.AppKernel.onTabSwitch === 'function') {
        window.AppKernel.onTabSwitch(tab);
    }

    if (tab === 'meds') {
        const stored = typeof getActiveMedsSubTab === 'function' ? getActiveMedsSubTab() : 'timeline';
        const activeMedTab = document.querySelector('.med-tab.active');
        if (!activeMedTab || activeMedTab.dataset.tab !== stored) {
            switchMedTab(stored);
        } else if (stored === 'timeline') {
            // Opening Meds lands the timeline on Today (MT1).
            loadTimeline({ anchor: true });
        } else {
            reloadCurrentTab();
        }
    } else if (tab === 'bp') { loadBPReadings(); }
    else if (tab === 'weight') { loadWeightLogs(); }
    else if (tab === 'health') {
        const stored = typeof getActiveHealthSubTab === 'function' ? getActiveHealthSubTab() : 'overview';
        switchHealthTab(stored);
    }
    else if (tab === 'workouts') { loadWorkouts(); }
    else if (tab === 'food') { loadFoodLogs(); }
    else if (tab === 'today') { loadToday(); }
    else if (tab === 'settings') { loadSettings(); }
}

// The Today view loading orchestration — loadToday(), _todayRender(),
// _todayReadCaches(), fetchSettingsBundle(), todayFetchSpecs(),
// fetchNextIntakePayload(), loadNextIntakeCached(), todayFoodKey(),
// healthOverviewCacheKey(), and the Today subscription + refetch in-flight
// state — moved to features/today-loader.js (Plan 2026-06-10
// finish-app-js-split, Task 3). They remain reachable as the original bare
// globals (loadToday / todayFoodKey / fetchNextIntakePayload /
// fetchSettingsBundle / window.healthOverviewCacheKey): switchTab() and
// reloadCurrentTab() call loadToday() at call time; features/today.js
// (window.TodayDashboard) stays the pure aggregation/render contract this
// loader feeds. window.requestTabRefresh / window.reloadCurrentTab (section
// lifecycle + held refresh) stay below as top-level wiring.

function switchHealthTab(tab) {
    const activated = activateTabGroup(tab, {
        buttonSelector: '.health-tab',
        contentSelector: '.health-tab-content',
        contentIdFromTab: (t) => `health-${t}-tab`
    });
    if (!activated) return;

    if (typeof setActiveHealthSubTab === 'function') setActiveHealthSubTab(tab);

    if (tab === 'overview') { loadHealthOverview(); }
    else if (tab === 'notes') { loadNotes(); }
}

bindTabGroup({
    container: document.querySelector('.health-tabs'),
    buttonSelector: '.health-tab',
    onTabSelect: switchHealthTab
});

// The three bind* helpers below previously each carried their own
// module-level `*ControlsBound = false` flag. They now share a single
// TabController.bindOnce(scope, fn) registry (Plan 2026-05-13, Task 6),
// so adding a fourth bind-once scope is free and the flags can't drift
// apart.

function bindMedicationControls() {
    window.TabController.bindOnce('medicationControls', () => {
        const bindClick = (id, handler) => {
            const element = document.getElementById(id);
            if (element) element.addEventListener('click', handler);
        };

        const bindChange = (id, handler) => {
            const element = document.getElementById(id);
            if (element) element.addEventListener('change', handler);
        };

        bindClick('add-btn', () => showAddModal());
        bindClick('med-modal-cancel-btn', () => closeModal());
        bindClick('med-modal-save-btn', () => saveMedication());

        document.querySelectorAll('#med-modal [data-schedule-type]').forEach((opt) => {
            opt.addEventListener('click', () => setScheduleType(opt.dataset.scheduleType));
        });

        bindClick('initial-remove-time-btn', () => {
            const button = document.getElementById('initial-remove-time-btn');
            if (button) removeTime(button);
        });
        bindClick('add-time-btn', () => addTimeInput());

        bindChange('med-name', () => checkMedRx());
        document.querySelectorAll('#med-modal [data-date-input]').forEach((btn) => {
            btn.addEventListener('click', () => openMedDatePicker(btn.dataset.dateInput));
        });
        bindChange('med-start-date', () => syncMedDateLabel('med-start-date'));
        bindChange('med-end-date', () => syncMedDateLabel('med-end-date'));

        bindChange('med-track-inventory', () => toggleInventoryFields());
        bindClick('med-inventory-dec', () => stepMedInventory(-1));
        bindClick('med-inventory-inc', () => stepMedInventory(1));
        bindClick('med-stock-update', () => openMedEditorStock());
        bindClick('med-pack-size-btn', () => chooseMedPackSize());
        bindClick('med-tz-policy-btn', () => chooseMedTzPolicy());
        bindClick('med-delete-btn', () => deleteMedFromEditor());
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindMedicationControls, { once: true });
}
bindMedicationControls();

function bindMeasurementControls() {
    window.TabController.bindOnce('measurementControls', () => {
        const bindClick = (id, handler) => {
            const element = document.getElementById(id);
            if (element) element.addEventListener('click', handler);
        };

        // #add-bp-btn lives inside the dynamically-rendered #bp-range-selector
        // row (Phase 5, Task 5); its click handler is bound in renderRangeSelector.
        bindClick('bp-modal-cancel-btn', () => closeBPRecordModal());
        bindClick('add-weight-btn', () => showWeightModal());
        bindClick('weight-modal-cancel-btn', () => closeWeightModal());

        const bpForm = document.getElementById('bp-form');
        if (bpForm) {
            bpForm.addEventListener('submit', (event) => {
                handleBPSubmit(event);
            });
        }

        const weightForm = document.getElementById('weight-form');
        if (weightForm) {
            weightForm.addEventListener('submit', (event) => {
                handleWeightSubmit(event);
            });
        }
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindMeasurementControls, { once: true });
}
bindMeasurementControls();

function bindNotificationControls() {
    window.TabController.bindOnce('notificationControls', () => {
        const bindClick = (id, handler) => {
            const element = document.getElementById(id);
            if (element) element.addEventListener('click', handler);
        };


        bindClick('med-confirm-dismiss-btn', () => closeMedicationConfirmModal());
        bindClick('med-confirm-close-btn', () => closeMedicationConfirmModal());
        // NOTE: the action button (med-confirm-action-btn) is intentionally NOT
        // bound here. showMedicationConfirmModal() assigns its handler per mode via
        // actionBtn.onclick (confirm → confirmSelectedMedications, edit →
        // updateIntakeHistory, log_past → confirmLogPast). A permanent
        // addEventListener('click', confirmSelectedMedications) here would double-bind
        // the button: in edit mode confirmSelectedMedications fired first, disabled the
        // button via withSubmit, and the per-mode updateIntakeHistory then bailed out of
        // its own withSubmit guard — so unchecking a taken med POSTed
        // /api/medications/confirm-schedule ("Confirmed!") instead of /api/intakes/update
        // and never reverted the dose.
        bindClick('med-confirm-snooze-btn', () => snoozeMedicationConfirm());
        bindClick('med-confirm-skip-btn', () => skipSelectedMedications());
        bindClick('med-confirm-time-btn', () => openMedConfirmTimePicker());
        const medConfirmTime = document.getElementById('med-confirm-datetime');
        if (medConfirmTime) medConfirmTime.addEventListener('change', () => onMedConfirmTimeChange());

        bindClick('workout-start-now-btn', () => startWorkoutFromModal());
        bindClick('workout-start-snooze-60-btn', () => snoozeWorkout(60));
        bindClick('workout-start-snooze-120-btn', () => snoozeWorkout(120));
        bindClick('workout-start-skip-btn', () => skipWorkout());
        bindClick('workout-start-dismiss-btn', () => closeWorkoutStartModal());
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindNotificationControls, { once: true });
}
bindNotificationControls();


function switchMedTab(tab) {
    // Retired History / Upcoming values (stored, linked or scripted) land on
    // the timeline that replaced them (bd med-wi09.3); the retired Stock tab
    // (`inventory`) on My meds, scrolled to Needs a refill (bd med-5uwb.2).
    if (tab === 'history' || tab === 'upcoming') tab = 'timeline';
    const toRefill = tab === 'inventory';
    if (toRefill) tab = 'schedule';
    const activated = activateTabGroup(tab, {
        buttonSelector: '.med-tab',
        contentSelector: '.med-tab-content',
        contentIdFromTab: (tabName) => `med-${tabName}-tab`
    });
    if (!activated) return;

    if (typeof setActiveMedsSubTab === 'function') setActiveMedsSubTab(tab);
    if (typeof syncMedsAddButton === 'function') syncMedsAddButton();

    if (tab === 'schedule') {
        const loaded = loadMeds();
        // No refill group (nothing needs one): the list top is the landing.
        if (toRefill) Promise.resolve(loaded).then(() => {
            const group = document.querySelector('#med-list [data-group="refill"]');
            if (group) group.scrollIntoView({ block: 'start' });
        }, () => {});
    }
    else if (tab === 'timeline') { loadTimeline({ anchor: true }); }
}

bindTabGroup({
    container: document.querySelector('.med-tabs'),
    buttonSelector: '.med-tab',
    onTabSelect: switchMedTab
});

// The Settings view — loadSettings(),
// updateFeatureToggles(), updateFoodTargetsVisibility(), toggleFeatureSetting(),
// and updateFeatureTabVisibility() — moved to features/settings.js (Plan
// 2026-06-10 finish-app-js-split, Task 2). They remain reachable as the original
// bare globals (window.loadSettings / window.toggleFeatureSetting /
// window.updateFeatureTabVisibility …): switchTab/reloadCurrentTab call
// loadSettings(), the feature-toggle change handlers above call
// toggleFeatureSetting(), loadInitData()/auth-bootstrap.js call
// updateFeatureTabVisibility(), all resolved at call time. The weight-unit
// (kg/lb) state machine lives in features/weight-unit-state.js.

// A change that arrives while the user is in a sheet, a session or a field is
// held here and applied silently once they are done (bd med-vhdk): nothing
// covers or reloads what the user is doing, and there is no banner.
let pendingRefreshReason = null;
let refreshDebounceTimer = null;

function isEditingNow() {
    const activeElement = document.activeElement;
    if (!activeElement) return false;

    if (activeElement.isContentEditable) return true;
    const tagName = activeElement.tagName;
    return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

// The ModalManager stack sees runtime sheets without a -modal id (med-eu-sheet,
// WGPage), isDialogOpen the in-page safeConfirm/safeChoose dialogs; the id scan
// covers modals shown behind ModalManager's back.
function hasOpenModal() {
    const mm = window.ModalManager;
    if (mm && (mm._visibleStack().length > 0 || mm.isDialogOpen())) return true;
    const modalCandidates = document.querySelectorAll('[id$="-modal"]');
    return Array.from(modalCandidates).some((el) => {
        if (!el || el.classList.contains('hidden')) {
            return false;
        }
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
    });
}

function isSafeToAutoRefresh() {
    return !document.hidden && !isEditingNow() && !hasOpenModal();
}

// The one debounced reload. Safety is re-checked when it fires: a sheet opened
// or a field focused in the meantime keeps the refresh held.
function scheduleTabRefresh() {
    if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
    refreshDebounceTimer = setTimeout(() => {
        refreshDebounceTimer = null;
        if (!pendingRefreshReason || !isSafeToAutoRefresh()) return;
        pendingRefreshReason = null;
        reloadCurrentTab();
    }, 500);
}

// Applies a held refresh once it is safe: on a sheet or in-page dialog closing
// (modal:closed), a field losing focus, the page becoming visible.
function applyPendingTabRefresh() {
    if (pendingRefreshReason) scheduleTabRefresh();
}

function requestTabRefresh(meta = {}) {
    if (document.documentElement.hasAttribute('data-provider-reload-committed')) return;
    const source = meta?.source || 'changes';
    // Optimistic / commit / rollback paths originate from the caller's own
    // write flow: re-render the current tab immediately from the
    // freshly-written optimistic cache. fetchFresh suppresses concurrent GETs
    // during the optimistic window (see DataStore.fetchFresh's
    // pendingOptimistic check) so the user sees only optimistic → real.
    if (typeof source === 'string' && source.startsWith('optimistic')) {
        reloadCurrentTab(meta);
        return;
    }
    const safe = isSafeToAutoRefresh();
    // `self-echo` is the echo of one of the user's own recent writes, which
    // the optimistic commit already painted: reconcile now if safe, else drop
    // — the next loadX() fetches fresh.
    if (source === 'self-echo') {
        if (safe) reloadCurrentTab();
        return;
    }
    if (!safe) {
        // 'online' (static sync.js) brings no data, only a chance to refetch;
        // the pull the reconnect triggers reports a real change as its own
        // cloud-write, which is held below.
        if (source === 'online') return;
        console.log('[refresh] held: source=%s modal=%s editing=%s hidden=%s tags=%o',
            source, hasOpenModal(), isEditingNow(), document.hidden,
            meta?.changedTags || []);
        pendingRefreshReason = source;
        return;
    }
    pendingRefreshReason = source;
    scheduleTabRefresh();
}

window.requestTabRefresh = requestTabRefresh;

document.addEventListener('visibilitychange', applyPendingTabRefresh);
document.addEventListener('focusout', applyPendingTabRefresh);
document.addEventListener('modal:closed', applyPendingTabRefresh);

// Reload current active tab data.
function reloadCurrentTab(meta = {}) {
    if (document.documentElement.hasAttribute('data-provider-reload-committed')) return;
    let tab = window.AppStore && window.AppStore.get && window.AppStore.get('currentTab');
    if (!tab) {
        const activeView = document.querySelector('.view.active');
        if (!activeView) return;
        tab = activeView.id.replace(/-view$/, '');
    }

    if (tab === 'meds') {
        const activeMedTab = document.querySelector('.med-tab.active');
        const medTab = activeMedTab ? activeMedTab.dataset.tab : 'schedule';
        if (medTab === 'timeline') { loadTimeline(); }
        else { loadMeds(); }
    } else if (tab === 'bp') { loadBPReadings(); }
    else if (tab === 'weight') { loadWeightLogs(); }
    else if (tab === 'workouts') { loadWorkouts(); }
    else if (tab === 'food') { loadFoodLogs(); }
    else if (tab === 'today') { loadToday(); }
    else if (tab === 'health') {
        const stored = typeof getActiveHealthSubTab === 'function' ? getActiveHealthSubTab() : 'overview';
        switchHealthTab(stored);
    }
    else if (tab === 'settings') { loadSettings(meta); }
}

// Expose for sync manager
window.reloadCurrentTab = reloadCurrentTab;

// refreshMedsAfterMutation, the medication add modal + form helpers
// (showAddModal / setMedModalHeader / closeModal / toggleScheduleFields /
// addTimeInput / toggleInventoryFields / openMedEditorStock / isLowOnStock …)
// moved to features/meds-history.js (Plan 2026-06-10 finish-app-js-split, Task 1).
// Init
// loadMeds() removed to avoid redundant call. It is called by checkAuth -> switchTab.


/* Push Notification Modals */

// The live medications among ids, in ids order, or null when the list can't be
// read (then the caller opens the sheet as before rather than calling a med gone).
async function resolvePushMedications(ids) {
    let meds = null;
    try {
        meds = await apiCall('/api/medications?archived=true');
    } catch (_) { /* fall back to the in-memory list */ }
    if (!Array.isArray(meds)) meds = Array.isArray(medications) && medications.length ? medications : null;
    if (!meds) return null;
    const byId = new Map(meds.map((m) => [String(m.id), m]));
    return ids.map((id) => byId.get(String(id))).filter((m) => m && !m.archived);
}

// How long a tapped reminder waits for the account. Then the take sheet opens
// as it is: better one ring too many than a sheet that never opens (bd med-mjlb).
// ponytail: one fixed limit, tune if phones show it too short.
const REMINDER_PULL_WAIT_MS = 3000;

// Fetches what other devices logged. Resolves true once this mirror is current,
// false offline, on a failed or paused sync, or at the limit. null without an
// account: there is nothing to ask.
function pullForReminder() {
    const boot = window.MedTrackerCloudReady;
    if (document.documentElement.classList.contains('wg-local-vault') || !(window.MedTrackerCloud || boot)) return null;
    // Tapped while the app still starts: the account, then pullFresh, come with the boot.
    const pullFresh = () => window.MedTrackerCloud?.pullFresh?.();
    const pull = window.MedTrackerCloud?.pullFresh ? pullFresh() : Promise.resolve(boot).then(pullFresh);
    return Promise.race([
        Promise.resolve(pull).then((current) => current === true, () => false),
        new Promise((resolve) => setTimeout(resolve, REMINDER_PULL_WAIT_MS, false)),
    ]);
}

// Each med's dose at exactly the reminder's slot (bd med-wi09.4), read off the
// one dose projection (stored ∪ regenerated ∪ forecast): 'taken' / 'skipped'
// (a tap after the dose was logged must not offer it again), 'due', or 'gone' —
// no dose of that med at that instant any more (a tz change or schedule edit
// moved it), which lands on MT6 instead of guessing a neighbour. An unreadable
// projection counts as due: the sheet acts on exact ids only, so it cannot hit
// a neighbour either.
async function slotDoses(meds, scheduled) {
    const slotMs = Date.parse(scheduled);
    let rows = null;
    if (Number.isFinite(slotMs)) {
        try {
            // ?at= reads lineage-safe in the domain (dosesAtInstant).
            rows = await apiCall(`/api/doses?at=${encodeURIComponent(new Date(slotMs).toISOString())}`);
        } catch (_) { /* unreadable: due */ }
    }
    return meds.map((med) => {
        if (!Array.isArray(rows)) return { med, state: 'due' };
        const row = rows.find((r) => r && String(r.medId) === String(med.id));
        if (!row) return { med, state: 'gone' };
        const logged = row.state === 'taken' || row.state === 'skipped';
        return { med, state: logged ? row.state : 'due', takenAt: row.takenAt };
    });
}

function handlePushAction(action, params) {
    if (action === 'medication_confirm') {
        let ids = params.get('ids') ? params.get('ids').split(',').map(Number) : [];
        let names = params.get('names') ? params.get('names').split(',') : [];
        const scheduled = params.get('scheduled');
        // Intake ids are opaque strings (intake-<medId>-<slotUnix>): never
        // coerce them to numbers.
        const intakeIds = params.get('intake_ids') ? params.get('intake_ids').split(',').filter(Boolean) : [];
        const fromReminder = ids.length > 0 && !names.length;
        // Asked right at the tap, with the sheet open and saying so (bd med-mjlb).
        const pull = fromReminder ? pullForReminder() : null;
        const check = pull && showMedsReminderCheck(scheduled);

        setTimeout(async () => {
            let logged = [];
            let current = null;
            // A cloud reminder deeplink carries ids only (bd med-9d1a — names
            // are PII and the vault has them): resolve them here, dropping meds
            // deleted or archived since the reminder was scheduled, and those
            // already logged for this slot. Its confirm acts only on the
            // listed meds' exact slot ids (POST /api/doses/act), so a slot-mate
            // absent from the sheet is never touched. A med with no dose at
            // that exact instant any more is never offered — when nothing else
            // is due the tap lands on the MT6 out-of-date note instead.
            if (fromReminder) {
                current = await pull;
                // Before the boot ends no record can be read here, nor a Take written.
                try { await window.MedTrackerCloudReady; } catch (_) { /* boot() redirects to /unlock */ }
                const live = await resolvePushMedications(ids);
                const doses = live ? await slotDoses(live, scheduled) : null;
                // Closed, or replaced by another tap, meanwhile: stay out.
                if (check && !holdsMedsReminderCheck(check)) return;
                if (doses) {
                    const due = doses.filter((d) => d.state === 'due');
                    const gone = doses.find((d) => d.state === 'gone');
                    logged = doses.filter((d) => d.state === 'taken' || d.state === 'skipped');
                    if (!due.length && (gone || !logged.length)) {
                        if (check) closeMedicationConfirmModal();
                        if (gone) {
                            showMedsReminderOutOfDate({ medId: gone.med.id, scheduled });
                        } else {
                            switchTab('meds');
                            safeToast('That medication is no longer in your list.', 'info');
                        }
                        return;
                    }
                    if (!due.length) {
                        // Belt-and-braces (bd med-cnez): the answer just read the
                        // projection, so recount the badge off the same local
                        // data. No known product writer skips the data event;
                        // the trigger seen was a QA harness write without one.
                        window.AppNav?.refreshMedsBadge();
                        showMedsReminderLogged(logged, scheduled);
                        return;
                    }
                    ids = due.map((d) => d.med.id);
                    names = due.map((d) => d.med.name);
                }
            }
            // A reminder's sheet acts on its slot's own ids: the link's would no
            // longer line up with the doses left on it.
            showMedicationConfirmModal(ids, names, scheduled, 'confirm', fromReminder ? [] : intakeIds);
            if (!fromReminder) return;
            showMedsReminderNotes({ logged, unchecked: current === false, due: ids.length, wasOpen: Boolean(check) });
            // Kit RD3 (med-mt0l, med-5vy0): once per device, Generic pref, both modes.
            window.NotifyPermission?.reminderHint(document.getElementById('med-confirm-hint'));
        }, 500);
    } else if (action === 'workout_start') {
        // Coerce to Number — cached workout_next.session.id is numeric, and
        // the optimistic snooze/skip mutators compare via strict equality.
        const raw = params.get('session_id');
        const parsed = Number(raw);
        const sessionId = Number.isFinite(parsed) ? parsed : raw;
        setTimeout(() => {
            showWorkoutStartModal(sessionId);
        }, 500);
    }
}

// pendingMedConfirmIds / pendingMedConfirmScheduled / pendingWorkoutSessionId
// / pendingMedConfirmMode / pendingMedConfirmIntakeIds live in
// features/push-modal.js as closure-private fields on window.PushModalState
// (Plan 2026-05-13, Task 4). The "at most one push modal open at a time"
// invariant is enforced by the openMedConfirm / openWorkoutStart API.

// showMedicationConfirmModal() moved to features/meds.js (Phase 5 Task 1)

// closeMedicationConfirmModal, the optimistic cache helpers
// (_applyOptimisticNextIntakeClear / _commit/_rollbackOptimistic), and the
// confirm/skip/edit/log-past handlers (confirmSelectedMedications,
// skipSelectedMedications, updateIntakeHistory, confirmLogPast,
// snoozeMedicationConfirm) moved to features/meds-history.js (Plan
// 2026-06-10 finish-app-js-split, Task 1).

// showWorkoutStartModal, closeWorkoutStartModal, startWorkoutFromModal,
// snoozeWorkout, skipWorkout, skipWorkoutFromModal moved to
// features/workout/modals.js (Plan 2026-06-10 finish-app-js-split, Task 4).
// The workout-start modal buttons are still bound here in
// bindNotificationControls via call-time arrow wrappers, and handlePushAction
// (above) still opens the modal — both resolve the moved globals at call time.

window.saveTabOrder = async function(order) {
    if (!Array.isArray(order)) return;

    const res = await apiCall('/api/settings/tab-order', 'POST', { order });
    if (res) {
        persistTabOrder(order);
        if (window.DataStore) {
            const cached = await window.DataStore.getCached('settings_bundle');
            if (cached) {
                cached.tabOrder = order;
                await window.DataStore.setCached('settings_bundle', cached);
            }
        }
    }
};

// Modal back-gesture integration lives in features/modal-history.js.

// Health Overview + Diary Notes flow live in features/health.js.
