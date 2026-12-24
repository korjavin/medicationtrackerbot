
// ==================== Weight Tracking Functions ====================

// Cached server logs (plus pending/rejected locals) — used by showWeightModal
// to seed the input with the most recent weight.
let cachedWeightLogs = [];

// Range selector constants (Phase 6, Task 4). The active range persists
// across reloads via mt-weight-range. Default is 30d, matching the
// discovery layout. Keep the array in visual (asc) order so the selector
// renders 7d/30d/90d/All from left to right.
const WEIGHT_RANGE_STORAGE_KEY = 'mt-weight-range';
const WEIGHT_RANGE_OPTIONS = ['7d', '30d', '90d', 'all'];
const WEIGHT_RANGE_DEFAULT = '30d';

function getActiveWeightRange() {
    try {
        const raw = window.localStorage.getItem(WEIGHT_RANGE_STORAGE_KEY);
        if (WEIGHT_RANGE_OPTIONS.indexOf(raw) !== -1) return raw;
    } catch (_) { /* ignore */ }
    return WEIGHT_RANGE_DEFAULT;
}

function setActiveWeightRange(range) {
    if (WEIGHT_RANGE_OPTIONS.indexOf(range) === -1) return;
    try { window.localStorage.setItem(WEIGHT_RANGE_STORAGE_KEY, String(range)); } catch (_) { /* ignore */ }
    if (window.AppNav) window.AppNav.syncChrome(); // Health app-bar subtitle names the range
}

// Range selector row. Round-2 Task 12 (defect #15): the top "Latest" pane was
// deleted and `#add-weight-btn` moved inline next to the 7d/30d/90d/All pills
// — mirrors BP's buildBPInlineAddButton pattern. `.wg-range-row` holds the
// kit .wg-seg--sm range strip plus the trailing primary-toolbar button.
function renderWeightRangeSelector(opts) {
    const container = document.getElementById('weight-range-selector');
    if (!container) return;
    const options = opts || {};
    const active = WEIGHT_RANGE_OPTIONS.indexOf(options.active) !== -1
        ? options.active
        : WEIGHT_RANGE_DEFAULT;
    const onChange = typeof options.onChange === 'function' ? options.onChange : null;

    container.replaceChildren();
    container.className = 'wg-range-row';

    const track = document.createElement('div');
    track.className = 'wg-seg wg-seg--sm';
    track.setAttribute('role', 'group');
    track.setAttribute('aria-label', 'Range');

    WEIGHT_RANGE_OPTIONS.forEach((range) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wg-seg__opt';
        btn.setAttribute('data-range', range);
        btn.setAttribute('aria-pressed', range === active ? 'true' : 'false');
        btn.textContent = range === 'all' ? 'All' : range;
        btn.addEventListener('click', () => {
            if (range === active) return;
            if (onChange) onChange(range);
        });
        track.appendChild(btn);
    });

    container.appendChild(track);
    container.appendChild(buildWeightInlineAddButton());
}

// Build the inline +Log button that sits at the end of the range-selector
// row. Round-2 Task 12 (defect #15): replaces the paper-era header-row CTA.
// Kept as `#add-weight-btn` so offline-ui's disabled-state sweep still finds
// it and existing bindings (sync.js, showWeightModal wiring) keep working.
function buildWeightInlineAddButton() {
    const btn = document.createElement('button');
    btn.id = 'add-weight-btn';
    btn.type = 'button';
    btn.className = 'wg-btn wg-btn--primary wg-btn--sm';
    btn.setAttribute('aria-label', 'Log weight');

    if (window.WGIcons && typeof window.WGIcons.iconSvg === 'function') {
        const icon = window.WGIcons.iconSvg('plus', { size: 14 });
        if (icon) btn.appendChild(icon);
    }
    const label = document.createElement('span');
    label.textContent = 'Log';
    btn.appendChild(label);

    btn.addEventListener('click', () => {
        if (typeof window.showWeightModal === 'function') {
            window.showWeightModal();
        } else if (typeof showWeightModal === 'function') {
            showWeightModal();
        }
    });
    return btn;
}

// ==================== Weight Modal (Wandergeek Phase 6, Task 6) ====================
//
// State for the edit-weight modal. Tracked outside the DOM so the unit-toggle
// round-trip (kg → lb → kg) preserves the original kg value without drift from
// display rounding. editingWeightLog carries the log being edited when the user
// opened the modal via the history-row edit button; null when adding a new
// entry.

const WEIGHT_KG_PER_LB = 0.45359237;
let weightModalUnit = 'kg';
let editingWeightLog = null;
// Bumped on every showWeightModal() call so a late-resolving async seed from a
// prior open can't land on a subsequent one.
let weightModalOpenGen = 0;

function showWeightModal() {
    editingWeightLog = null;
    // Bump on every open so any in-flight async seed from a prior session
    // (even one where cachedWeightLogs is now populated and the fallback
    // branch below is skipped) can't overwrite the current input.
    const openGen = ++weightModalOpenGen;
    window.ModalManager.weight.open();
    setWeightModalEyebrow('New entry');
    document.getElementById('weight-modal-save-btn').disabled = false; // an earlier opening's save may still run

    document.getElementById('weight-datetime').value = formatDateTimeLocalForInput();
    document.getElementById('weight-notes').value = '';

    resetWeightUnitToggle();

    // Seed the weight input with the user's most recent logged weight so the
    // common case (log a value close to yesterday's) is one tap away. Users
    // who open the modal via the Today shortcut may not have visited the
    // Weight tab yet — cachedWeightLogs is empty then, so we fall back to
    // the DataStore / IndexedDB cache asynchronously and re-seed if the
    // user hasn't typed anything in the meantime.
    const sync = cachedWeightLogs && cachedWeightLogs.length > 0
        ? cachedWeightLogs[0].weight
        : 75.0;
    setWeightValue(sync);
    if (!cachedWeightLogs || cachedWeightLogs.length === 0) {
        const input = document.getElementById('weight-value');
        const baseline = input ? input.value : '';
        readCachedLatestWeightKg().then((kg) => {
            if (!Number.isFinite(kg)) return;
            // Caller (editWeightLog) sets editingWeightLog AFTER showWeightModal
            // returns, and the edited row's weight may coincidentally equal the
            // default 75.0 — bypassing the baseline guard. Skip the seed in
            // edit mode, and also skip if the modal was closed/reopened.
            if (editingWeightLog) return;
            if (openGen !== weightModalOpenGen) return;
            if (!input || input.value !== baseline) return;
            setWeightValue(kg);
        }).catch(() => {});
    }

    attachWeightUnitToggleHandlers();
    focusWeightModalInput();
}

// Reads the latest logged weight (kg) from the DataStore bootstrap cache.
// Returns NaN when nothing is available. Errors are swallowed — the caller
// only uses the result when it's a finite number.
async function readCachedLatestWeightKg() {
    const pickLatestKg = (arr) => {
        if (!Array.isArray(arr) || arr.length === 0) return NaN;
        const sorted = arr.slice().sort((a, b) => {
            const ta = new Date(a && a.measured_at).getTime();
            const tb = new Date(b && b.measured_at).getTime();
            return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
        });
        const top = sorted[0];
        const w = top && Number(top.weight);
        return Number.isFinite(w) ? w : NaN;
    };

    const combined = [];

    try {
        if (window.DataStore && typeof window.DataStore.getCached === 'function') {
            const cached = await window.DataStore.getCached('weight');
            if (cached && Array.isArray(cached.logsRes)) combined.push(...cached.logsRes);
        }
    } catch (_) { /* best-effort */ }

    return pickLatestKg(combined);
}

function focusWeightModalInput() {
    const input = document.getElementById('weight-value');
    if (!input) return;
    try { input.focus(); } catch (_) { /* jsdom may throw on hidden inputs */ }
    try { if (typeof input.select === 'function') input.select(); } catch (_) { /* numeric inputs can reject select() */ }
}

function closeWeightModal() {
    editingWeightLog = null;
    window.ModalManager.weight.close();
}

function setWeightModalEyebrow(text) {
    const el = document.getElementById('weight-modal-eyebrow');
    if (el) el.textContent = text;
    // Kit label rule: "Log" records a new reading, "Save" commits an edit.
    const save = document.getElementById('weight-modal-save-btn');
    if (save) save.textContent = text === 'Edit entry' ? 'Save' : 'Log';
}

function getPreferredWeightUnit() {
    return (typeof window !== 'undefined' && window.weightUnitPreference === 'lb') ? 'lb' : 'kg';
}

function resetWeightUnitToggle() {
    const preferred = getPreferredWeightUnit();
    weightModalUnit = preferred;
    // Restore the input bounds so a previous lb/kg toggle doesn't leak stale
    // min/max across modal close/reopen — setWeightModalUnit() would no-op
    // when weightModalUnit already matches the preferred unit.
    const input = document.getElementById('weight-value');
    if (input) {
        if (preferred === 'kg') {
            input.min = '30';
            input.max = '300';
        } else {
            input.min = '66';
            input.max = '660';
        }
    }
    const toggle = document.querySelector('#weight-modal .wg-weight-modal__unit-toggle');
    if (!toggle) return;
    toggle.querySelectorAll('.wg-weight-modal__unit-btn').forEach((btn) => {
        const isActive = btn.getAttribute('data-unit') === preferred;
        btn.classList.toggle('wg-weight-modal__unit-btn--active', isActive);
        btn.classList.toggle('wg-gloss--sun', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
}

function attachWeightUnitToggleHandlers() {
    const toggle = document.querySelector('#weight-modal .wg-weight-modal__unit-toggle');
    if (!toggle || toggle.dataset.wgBound === '1') return;
    toggle.dataset.wgBound = '1';
    toggle.addEventListener('click', (e) => {
        const btn = e.target.closest('.wg-weight-modal__unit-btn');
        if (!btn) return;
        const unit = btn.getAttribute('data-unit');
        if (unit !== 'kg' && unit !== 'lb') return;
        setWeightModalUnit(unit);
    });
}

function setWeightModalUnit(unit) {
    if (unit !== 'kg' && unit !== 'lb') return;
    if (unit === weightModalUnit) return;

    const input = document.getElementById('weight-value');
    const raw = input ? parseDecimal(input.value) : NaN;
    const prevUnit = weightModalUnit;
    weightModalUnit = unit;

    const toggle = document.querySelector('#weight-modal .wg-weight-modal__unit-toggle');
    if (toggle) {
        toggle.querySelectorAll('.wg-weight-modal__unit-btn').forEach((btn) => {
            const isActive = btn.getAttribute('data-unit') === unit;
            btn.classList.toggle('wg-weight-modal__unit-btn--active', isActive);
            btn.classList.toggle('wg-gloss--sun', isActive);
            btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        });
    }

    if (!input) return;
    if (unit === 'kg') {
        input.min = '30';
        input.max = '300';
    } else {
        input.min = '66';
        input.max = '660';
    }
    if (!Number.isFinite(raw)) return;
    const kg = prevUnit === 'kg' ? raw : raw * WEIGHT_KG_PER_LB;
    input.value = unit === 'kg' ? kg.toFixed(1) : (kg / WEIGHT_KG_PER_LB).toFixed(1);
}

function readWeightModalKg() {
    // type=text (bd med-mysj): no native min/max, so the unit's bounds are
    // enforced here; out of range reads as invalid.
    const input = document.getElementById('weight-value');
    const raw = parseDecimal(input.value);
    if (!Number.isFinite(raw) || raw < Number(input.min || 0) || (input.max !== '' && raw > Number(input.max))) return NaN;
    return weightModalUnit === 'lb' ? raw * WEIGHT_KG_PER_LB : raw;
}

async function handleWeightSubmit(event) {
    event.preventDefault();
    // A second press during a slow save must not store the entry twice (bd med-xngb).
    await withSubmit(document.getElementById('weight-modal-save-btn'), () => _saveWeightModal(weightModalOpenGen));
}

// openGen: the opening of the sheet this save belongs to.
async function _saveWeightModal(openGen) {
    const datetime = document.getElementById('weight-datetime').value;
    const weight = readWeightModalKg();
    const notes = document.getElementById('weight-notes').value;

    if (!datetime) {
        safeAlert('Please fill in all required fields');
        return;
    }
    if (!Number.isFinite(weight) || weight <= 0) {
        const input = document.getElementById('weight-value');
        safeAlert(`Enter a weight between ${input.min} and ${input.max} ${weightModalUnit}`);
        return;
    }

    const payload = {
        measured_at: new Date(datetime).toISOString(),
        weight: Math.round(weight * 10) / 10,
        notes
    };

    // Edit path: POST the replacement first so a failed POST leaves the
    // original row intact. Only after the replacement lands do we remove the
    // original — a DELETE failure at that point leaves a duplicate (surfaced
    // to the user and fixable from the history list) rather than data loss.
    // Server-backed originals are removed over the network; local
    // (pending/rejected) originals are purged from IndexedDB directly.
    //
    // When editing a server-backed log, pass ?replaces=<id> so the server's
    // weight_trend EMA skips the soon-to-be-deleted row. Without this, the
    // new trend is smoothed against a disappearing value and drifts on every
    // latest-entry edit — a drift that leaks into CSV export and MCP output.
    const editing = editingWeightLog;
    const submittedUnit = weightModalUnit;
    let postUrl = '/api/weight';
    if (editing && editing.id != null && !(typeof editing.id === 'string' && editing.id.startsWith('local_'))) {
        postUrl = `/api/weight?replaces=${encodeURIComponent(editing.id)}`;
    }

    // Optimistic: prepend the new log into the cached `weight` payload so the
    // History list + Today's tile repaint before the POST resolves. The cache
    // value is `{ logsRes, goalRes, lineRes }` — keep all three, or the goal
    // card drops to the gamification-off branch mid-write. On edit, also strip the prior entry so
    // the visible row count stays correct ahead of the trailing DELETE.
    const optimisticLog = {
        id: `local_optimistic_${Date.now()}`,
        measured_at: payload.measured_at,
        weight: payload.weight,
        notes: payload.notes,
        _optimistic: true
    };
    const editingId = editing && editing.id != null ? editing.id : null;
    let handle = null;
    if (window.DataStore && typeof window.DataStore.applyOptimistic === 'function') {
        handle = await window.DataStore.applyOptimistic('weight', (prev) => {
            const base = prev && typeof prev === 'object' ? prev : {};
            const prevLogs = Array.isArray(base.logsRes) ? base.logsRes : [];
            const filtered = editingId == null
                ? prevLogs
                : prevLogs.filter((l) => l && l.id !== editingId
                    && l.id !== parseInt(editingId, 10));
            return {
                logsRes: [optimisticLog, ...filtered],
                goalRes: base.goalRes || null,
                lineRes: base.lineRes || null,
                bmiRes: base.bmiRes || null
            };
        }, ['weight']);
    }

    let res;
    try {
        res = await apiCall(postUrl, 'POST', payload);
    } catch (e) {
        if (handle) { try { await handle.rollback(); } catch (_) { /* best-effort */ } }
        throw e;
    }
    if (!res) {
        if (handle) { try { await handle.rollback(); } catch (_) { /* best-effort */ } }
        return;
    }

    if (handle) { try { await handle.commit(null); } catch (_) { /* best-effort */ } }

    if (editing && editing.id != null) {
        // Local-only ids (DataStore optimistic rows) were already stripped
        // from the cache by the mutator above — no server row to delete.
        if (!(typeof editing.id === 'string' && editing.id.startsWith('local_'))) {
            await apiCall(`/api/weight/${editing.id}`, 'DELETE');
        }
    }

    // Smart unit-preference inference: if the user submitted in a different
    // unit than their saved preference, persist the new unit so the next open
    // (and other surfaces — Today tile, history) honors it. Stays best-effort:
    // if the PATCH fails the local write still succeeded. No offline gate:
    // in cloud mode the PATCH is local-first (apishim) and syncs later.
    //
    // Route through window.setWeightUnitPreference (app.js) rather than issuing
    // an inline PATCH so this modal-side write shares the Settings serial queue.
    // Two consequences: (a) a Settings click whose PATCH is still in flight no
    // longer races this one — the server sees PATCHes in click order; (b) the
    // helper performs the post-cache re-commit that protects window.weightUnitPreference
    // / weightUnitLastCommitted from a stale loadSettings() hydration landing in
    // the await window. We pass reload:false because the modal already calls
    // loadWeightLogs() (and conditionally loadToday()) after closing.
    if ((submittedUnit === 'kg' || submittedUnit === 'lb')
        && submittedUnit !== getPreferredWeightUnit()) {
        if (typeof window.setWeightUnitPreference === 'function') {
            await window.setWeightUnitPreference(submittedUnit, { reload: false });
        } else {
            // Early-boot fallback: helper hasn't loaded yet. Direct PATCH only;
            // the queue and post-cache re-commit aren't available pre-app.js.
            const patchRes = await apiCall('/api/settings/weight-unit', 'PATCH', { unit: submittedUnit });
            if (patchRes) window.weightUnitPreference = submittedUnit;
        }
    }

    await window.DataStore.invalidateTags(['weight', 'gamification']);
    // CacheKeys.registerAll wires the 'weight' key→tag mapping at boot, so
    // this covers the eviction. No direct clearCached: it would also wipe a
    // pending delete's optimistic payload (bd med-va47).
    // Closed meanwhile (Back) and opened for another entry: that one stays.
    if (openGen === weightModalOpenGen) closeWeightModal();
    loadWeightLogs();
    // Today shortcut path: the visible tab is 'today' while the weight modal
    // is open, and loadWeightLogs() only updates the hidden weight screen.
    // Refresh Today so the dashboard tile reflects the new reading.
    if (window.AppStore && window.AppStore.get('currentTab') === 'today'
        && typeof window.loadToday === 'function') {
        window.loadToday();
    }
}

function setWeightValue(weight) {
    // Clamp weight between min and max (kg), then round to 1 decimal. Always
    // stores the value back into the weight-value input in the active unit.
    let kg = Math.max(30, Math.min(300, Number(weight)));
    if (!Number.isFinite(kg)) kg = 75;
    kg = Math.round(kg * 10) / 10;

    const input = document.getElementById('weight-value');
    if (!input) return;
    if (weightModalUnit === 'lb') {
        const lb = kg / WEIGHT_KG_PER_LB;
        input.value = lb.toFixed(1);
    } else {
        input.value = kg.toFixed(1);
    }
}

// =================== Weight Goal Card (Wandergeek Phase 6) ===================
// Round-2 Task 12 (defect #15): the Latest-weight pane at the top of the
// Weight section was deleted. renderWeightCurrentCard, classifyWeightTrend,
// WEIGHT_TREND_ARROWS, and formatWeightTimestamp went with it — the value
// surfaces on Today's weight tile, the chart below, and the history list.


// "178 cm" or "5 ft 10 in", per the height unit the user picked.
function formatWeightBmiHeight(cm, unit) {
    if (unit !== 'ftin') return `${Math.round(cm)} cm`;
    const inches = Math.round(cm / 2.54);
    return `${Math.floor(inches / 12)} ft ${inches % 12} in`;
}

// BM3: the warn note under the goal target when it sits below the BMI 18.5
// border. Save is never blocked. Hidden without borders (ED-safe, no height);
// show_bmi does not gate it.
function buildWeightGoalBmiNote(raw, bmiRes) {
    const borders = bmiRes && Array.isArray(bmiRes.borders_kg) ? bmiRes.borders_kg : null;
    const cm = bmiRes && Number(bmiRes.height_cm);
    if (!borders || !Number.isFinite(cm) || cm <= 0) return null;
    const pref = getPreferredWeightUnit();
    const num = parseDecimal(raw);
    if (!Number.isFinite(num) || num <= 0) return null;
    const kg = pref === 'lb' ? num * WEIGHT_KG_PER_LB : num;
    const floorKg = Number(borders[0]);
    if (!(kg < floorKg)) return null;
    const fmt = (v) => { const d = formatWeight(v, pref); return `${d.value.toFixed(1)} ${d.label}`; };
    const bmiValue = (Math.round((kg / (cm / 100) ** 2) * 10) / 10).toFixed(1);

    const wrap = document.createElement('div');
    wrap.className = 'wg-vstack wg-weight-goal-bmi';
    const note = document.createElement('div');
    note.className = 'wg-note wg-note--warn';
    if (window.WGIcons && typeof window.WGIcons.iconSvg === 'function') {
        const icon = window.WGIcons.iconSvg('alert', { size: 18 });
        icon.setAttribute('class', 'wg-ico');
        note.appendChild(icon);
    }
    const body = document.createElement('span');
    body.className = 'wg-note__body';
    const first = document.createElement('span');
    const lead = document.createElement('b');
    lead.textContent = 'Below the healthy BMI range.';
    first.append(lead, ` At ${formatWeightBmiHeight(cm, bmiRes.height_unit)}, ${fmt(kg)} is a BMI of ${bmiValue}. The range starts at ${fmt(floorKg)}.`);
    const second = document.createElement('span');
    second.textContent = 'You can still save this goal.';
    body.append(first, second);
    note.appendChild(body);
    wrap.append(note, buildWeightBmiFinePrint());
    return wrap;
}

function renderWeightGoalCard(logs, goalData, goalLine, bmiRes) {
    const container = document.getElementById('weight-goal-card');
    if (!container) return;
    container.replaceChildren();
    container.className = 'wg-weight-goal-card';

    const goalValue = goalData && Number(goalData.goal);
    const hasGoal = Number.isFinite(goalValue);

    container.hidden = false;
    // Add position-relative class dynamically or rely on .wg-card which is already relative
    container.classList.add('wg-card', 'wg-card--inset');
    // Ensure the container is relative so the absolute button aligns correctly without inline styles
    container.style.setProperty('position', 'relative');

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'wg-icon-btn wg-weight-goal-card__action';
    actionBtn.setAttribute('aria-label', hasGoal ? 'Edit weight goal' : 'Set weight goal');

    const gloss = document.createElement('span');
    gloss.className = 'wg-gloss';
    if (window.WGIcons && typeof window.WGIcons.iconSvg === 'function') {
        gloss.appendChild(window.WGIcons.iconSvg(hasGoal ? 'pencil' : 'plus', { size: 16 }));
    }
    actionBtn.appendChild(gloss);

    actionBtn.addEventListener('click', async () => {
        const pref = getPreferredWeightUnit();
        const currentDisplay = hasGoal ? formatWeight(goalValue, pref).value : "";
        const valStr = await safePrompt('', {
            title: 'Target weight',
            label: `Target weight (${pref})`,
            value: currentDisplay,
            inputMode: 'decimal',
            emptyError: 'Enter a target weight.',
            note: (raw) => buildWeightGoalBmiNote(raw, bmiRes),
        });
        if (valStr !== null) {
            const num = parseDecimal(valStr);
            if (!isNaN(num) && num > 0) {
                // Convert back to kg if user's display is lb
                const kgValue = pref === 'lb' ? num / 2.20462 : num;

                apiCall('/api/weight/goal', 'POST', { target_weight: kgValue }).then(res => {
                    if (res) {
                        window.DataStore.invalidateTags(['weight']).then(() => {
                            if (window.DataStore.clearCached) {
                                window.DataStore.clearCached('weight').then(() => loadWeightLogs());
                            } else {
                                loadWeightLogs();
                            }
                        });
                    }
                }).catch(err => {
                    console.error("Failed to set weight goal:", err);
                    safeToast("Failed to set weight goal", 'error');
                });
            } else {
                safeAlert("Invalid weight value");
            }
        }
    });

    container.appendChild(actionBtn);

    if (!hasGoal) {
        const emptyLabel = document.createElement('div');
        emptyLabel.className = 'wg-section-label wg-weight-goal-card__label';
        emptyLabel.textContent = 'WEIGHT GOAL';
        container.appendChild(emptyLabel);

        const emptyText = document.createElement('div');
        emptyText.className = 'wg-muted wg-weight-goal-card__empty-text';
        emptyText.textContent = 'Set a weight goal to track your progress.';
        container.appendChild(emptyText);
        return;
    }

    const list = Array.isArray(logs) ? logs : [];
    const latestWeight = list.length > 0 ? Number(list[0].weight) : null;
    const hasLatest = Number.isFinite(latestWeight);
    const goalDirection = (goalData && typeof goalData.goal_direction === 'string')
        ? goalData.goal_direction.toLowerCase()
        : 'lose';

    const label = document.createElement('div');
    label.className = 'wg-section-label wg-weight-goal-card__label';
    label.textContent = 'GOAL';
    container.appendChild(label);

    const value = document.createElement('div');
    value.className = 'wg-mono-display wg-weight-goal-card__value';
    const preferredUnit = getPreferredWeightUnit();
    const goalDisplay = formatWeight(goalValue, preferredUnit);
    value.textContent = `${goalDisplay.value.toFixed(1)} ${goalDisplay.label}`;
    container.appendChild(value);

    // Progress bar. Uses the gloss-inset track primitive and a neutral
    // fill-pct custom property (same convention as WGMacroBar).
    const track = document.createElement('div');
    track.className = 'wg-gloss--inset wg-weight-goal-card__track';
    const fill = document.createElement('div');
    fill.className = 'wg-weight-goal-card__fill';

    // Gamification on → the Goal Line episode progress (docs/gamification.md
    // §0.3.1), the one distance/progress the read model computes.
    const line = goalLine && goalLine.enabled && goalLine.goal && goalLine.goal.status !== 'no_goal'
        ? goalLine.goal : null;
    const fmt = (kg) => {
        const d = formatWeight(kg, preferredUnit);
        return `${d.value.toFixed(1)} ${d.label}`;
    };
    const deltaLines = [];
    let pct = 0;
    if (line) {
        if (line.progress) pct = Math.round(line.progress.fraction * 1000) / 10;
        // fraction 1 covers a preliminary reading already past the target.
        const reached = line.status === 'at_goal' || line.status === 'maintaining'
            || (line.progress && line.progress.fraction === 1);
        if (line.status === 'maintaining') deltaLines.push('Maintaining your goal');
        else if (reached) deltaLines.push('At goal');
        else if (line.distance_to_goal !== null) deltaLines.push(`${fmt(line.distance_to_goal)} to goal`);
        else deltaLines.push('Log a weight to see progress');
        if (line.progress && line.progress.total_kg > 0 && !reached) {
            const done = line.progress.done_kg;
            const since = line.start_ref_source === 'first_reading' ? 'since your first reading' : 'since you set the goal';
            deltaLines.push(`${fmt(done)} of ${fmt(line.progress.total_kg)} ${since}`);
        }
        // Trend is labeled; the raw latest reading sits beside it as a reading.
        const readings = [];
        if (line.trend_weight !== null) readings.push(`Trend ${fmt(line.trend_weight)}`);
        if (hasLatest) readings.push(`Current ${fmt(latestWeight)}`);
        if (readings.length) deltaLines.push(readings.join(' \u00b7 '));
    } else {
        // Legacy (gamification off): lifetime highest/lowest → latest reading.
        if (hasLatest) {
            if (goalDirection === 'lose') {
                const start = Number(goalData.highest_weight);
                if (Number.isFinite(start) && start > goalValue) {
                    pct = ((start - latestWeight) / (start - goalValue)) * 100;
                } else if (latestWeight <= goalValue) {
                    pct = 100;
                }
            } else {
                const start = Number(goalData.lowest_weight);
                if (Number.isFinite(start) && start < goalValue) {
                    pct = ((latestWeight - start) / (goalValue - start)) * 100;
                } else if (latestWeight >= goalValue) {
                    pct = 100;
                }
            }
        }
        if (!hasLatest) {
            deltaLines.push('Log a weight to see progress');
        } else {
            const diff = latestWeight - goalValue;
            if (Math.abs(diff) < 0.05) {
                deltaLines.push('At goal');
            } else {
                deltaLines.push(`${fmt(Math.abs(diff))} to goal`);
            }
        }
    }
    if (!Number.isFinite(pct)) pct = 0;
    pct = Math.max(0, Math.min(100, pct));
    fill.style.setProperty('--fill-pct', `${pct}%`);
    track.appendChild(fill);
    container.appendChild(track);

    deltaLines.forEach((text) => {
        const delta = document.createElement('div');
        delta.className = 'wg-weight-goal-card__delta wg-muted';
        delta.textContent = text;
        container.appendChild(delta);
    });

    // The Goal Line's only pace judgment: a calm safety line, never praise
    // (moved here from Today / Journey in med-ge9q).
    if (line && line.too_fast) {
        const safety = document.createElement('p');
        safety.className = 'wg-hint';
        safety.setAttribute('data-fact', 'too-fast');
        safety.textContent = 'Faster than 1% a week — worth checking with your doctor.';
        container.appendChild(safety);
    }
}

// Render the chart legend — Actual / Plan / Goal swatches. Mirrors the design
// reference: shown only when the goal is set (otherwise Plan/Goal are
// meaningless and we hide the row entirely).
function renderWeightChartLegend(goalData) {
    const container = document.getElementById('weight-chart-legend');
    if (!container) return;
    const goalValue = goalData != null ? Number(goalData.goal) : NaN;
    if (!Number.isFinite(goalValue)) {
        container.hidden = true;
        container.replaceChildren();
        return;
    }
    container.hidden = false;
    container.replaceChildren();

    const goalDisplay = formatWeight(goalValue, getPreferredWeightUnit());
    const items = [
        { label: 'Actual', swatch: 'actual' },
        { label: 'Plan', swatch: 'plan' },
        { label: `Goal ${goalDisplay.value.toFixed(1)} ${goalDisplay.label}`, swatch: 'goal' },
    ];
    items.forEach((item) => {
        const li = document.createElement('span');
        li.className = 'wg-weight-chart-legend__item';
        const swatch = document.createElement('span');
        swatch.className = `wg-weight-chart-legend__swatch wg-weight-chart-legend__swatch--${item.swatch}`;
        li.appendChild(swatch);
        const label = document.createElement('span');
        label.className = 'wg-weight-chart-legend__label';
        label.textContent = item.label;
        li.appendChild(label);
        container.appendChild(li);
    });
}

// Render weight chart — delegates to WGWeightChart for the Wandergeek SVG,
// honours the active range (7d / 30d / 90d / all) from localStorage, and
// renders the goal overlay when a goal is set. Empty input or no match in
// the active window falls back to the component's empty-state card.
function renderWeightChart(logs, goalData, bmiRes) {
    const container = document.getElementById('weightChart');
    if (!container) return;

    container.replaceChildren();
    container.classList.add('wg-weight-chart-panel');

    const activeRange = getActiveWeightRange();
    container.setAttribute('data-weight-range', activeRange);

    // BMI (epic med-a6fb): the payload decides ED-safe (nulls); show_bmi=false
    // only hides the read-out, borders and nudge here.
    const showBmi = !!bmiRes && bmiRes.show_bmi !== false;
    const readout = showBmi ? buildWeightBmiReadout(bmiRes) : null;

    const list = Array.isArray(logs) ? logs : [];
    const current = buildWeightChartCurrentBadge(list);
    if (current) {
        if (readout) {
            current.classList.add('wg-weight-chart-panel__current--bmi');
            current.appendChild(readout);
        }
        container.appendChild(current);
    }

    if (!window.WGWeightChart || typeof window.WGWeightChart.render !== 'function') {
        container.appendChild(createErrorState('Chart unavailable'));
        return;
    }

    const node = window.WGWeightChart.render({
        logs: list,
        range: activeRange,
        goal: goalData || null,
        unit: getPreferredWeightUnit(),
        bands: showBmi && Array.isArray(bmiRes.borders_kg) ? bmiRes.borders_kg : null,
    });
    if (node) container.appendChild(node);

    if (current && readout) container.appendChild(buildWeightBmiFinePrint());
    if (bmiRes && bmiRes.nudge === true) container.appendChild(buildWeightBmiNudge());
}

// WHO class names (INDEX 2026-10-24 (3)): "Healthy" for WHO's "Normal weight".
const WEIGHT_BMI_BAND_LABELS = {
    underweight: 'Underweight', healthy: 'Healthy', overweight: 'Overweight',
    obesity_1: 'Obesity I', obesity_2: 'Obesity II', obesity_3: 'Obesity III',
};

function buildWeightBmiFinePrint() {
    const fine = document.createElement('p');
    fine.className = 'wg-shell__fine wg-weight-bmi-fine';
    fine.textContent = 'Adult ranges; not meant for under-18s.';
    return fine;
}

// BM1: "BMI 24.3" + the class chip beside the Now badge. Only Healthy gets the
// ok chip; every other class is neutral, never warn. Null without a value.
function buildWeightBmiReadout(bmiRes) {
    const value = Number(bmiRes && bmiRes.bmi);
    const band = bmiRes && WEIGHT_BMI_BAND_LABELS[bmiRes.band];
    if (!bmiRes || bmiRes.bmi == null || !Number.isFinite(value) || !band) return null;
    const wrap = document.createElement('span');
    wrap.className = 'wg-weight-bmi';
    wrap.setAttribute('aria-label', `BMI ${value.toFixed(1)}, ${band}`);
    const label = document.createElement('span');
    label.className = 'wg-weight-chart-panel__current-label';
    label.textContent = 'BMI';
    const num = document.createElement('span');
    num.className = 'wg-weight-bmi__value';
    num.textContent = value.toFixed(1);
    const chip = document.createElement('span');
    chip.className = bmiRes.band === 'healthy' ? 'wg-chip wg-chip--sm wg-chip--ok' : 'wg-chip wg-chip--sm';
    chip.textContent = band;
    wrap.append(label, num, chip);
    return wrap;
}

// Settings → Units & body with the height field focused (med-a6fb.4 owns
// SettingsView.openHeightField; the page alone until that lands).
function openWeightBmiHeightSettings() {
    if (typeof window.switchTab === 'function') window.switchTab('settings');
    const settings = window.SettingsView;
    if (!settings) return;
    if (typeof settings.openHeightField === 'function') settings.openHeightField();
    else if (typeof settings.openSettingsPage === 'function') settings.openSettingsPage('units');
}

// BM1 · no height: a ghost row at the end of the chart card. × dismisses it
// for good (bmi_nudge_dismissed), optimistically.
function buildWeightBmiNudge() {
    const row = document.createElement('div');
    row.className = 'wg-weight-bmi-nudge';
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'wg-btn wg-btn--ghost wg-btn--sm wg-weight-bmi-nudge__go';
    if (window.WGIcons && typeof window.WGIcons.iconSvg === 'function') {
        const icon = window.WGIcons.iconSvg('plus', { size: 14 });
        if (icon) go.appendChild(icon);
    }
    go.append('Add your height to see BMI');
    go.addEventListener('click', openWeightBmiHeightSettings);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wg-btn wg-btn--ghost wg-btn--icon wg-btn--sm wg-weight-bmi-nudge__close';
    close.setAttribute('aria-label', "Don't show again");
    if (window.WGIcons && typeof window.WGIcons.iconSvg === 'function') {
        const icon = window.WGIcons.iconSvg('close', { size: 14 });
        if (icon) close.appendChild(icon);
    }
    close.addEventListener('click', () => { row.remove(); dismissWeightBmiNudge(); });
    row.append(go, close);
    return row;
}

async function dismissWeightBmiNudge() {
    const handle = await window.DataStore.applyOptimistic('weight', (prev) => (prev && typeof prev === 'object'
        ? { ...prev, bmiRes: { ...(prev.bmiRes || {}), nudge: false, nudge_dismissed: true } }
        : prev), ['weight']);
    let res = null;
    try {
        res = await apiCall('/api/settings/body', 'PATCH', { bmi_nudge_dismissed: true });
    } catch (e) {
        console.error('Failed to dismiss the BMI nudge:', e);
    }
    if (res) {
        await handle.commit(null);
    } else {
        await handle.rollback();
        loadWeightLogs();
    }
}

// Current-weight badge shown at the top of the chart panel. The old Latest
// pane above the chart was removed in Round-2 Task 12 (#15) — but the value
// is still useful to surface right where users scan for trend context, so
// we inline it inside the chart card instead of resurrecting the old pane.
// Returns null when no valid entry is available so the chart still works on
// an empty dataset.
function buildWeightChartCurrentBadge(logs) {
    if (!Array.isArray(logs) || logs.length === 0) return null;
    const top = logs[0];
    const weight = top ? Number(top.weight) : NaN;
    if (!Number.isFinite(weight)) return null;

    const wrap = document.createElement('div');
    wrap.className = 'wg-weight-chart-panel__current';

    const label = document.createElement('span');
    label.className = 'wg-weight-chart-panel__current-label';
    label.textContent = 'Current';
    wrap.appendChild(label);

    const display = formatWeight(weight, getPreferredWeightUnit());
    const value = document.createElement('span');
    value.className = 'wg-weight-chart-panel__current-value';
    value.textContent = display.value.toFixed(1);

    const unit = document.createElement('span');
    unit.className = 'wg-weight-chart-panel__current-unit';
    unit.textContent = display.label;
    value.appendChild(unit);

    wrap.appendChild(value);
    return wrap;
}



// #weight-prognosis-card renders the Goal Line's goal.projected (domain
// read-model, med-8tur.7): "Around 15 Nov ± 3 weeks" only when the domain's
// coverage / freshness / horizon rules produced a date; beyond_horizon reads
// "More than a year at this pace"; every other reason hides the card — no guess.
function renderWeightPrognosisCard(goalLine) {
    const container = document.getElementById('weight-prognosis-card');
    if (!container) return;
    container.replaceChildren();
    const projected = goalLine && goalLine.enabled !== false && goalLine.goal && goalLine.goal.projected;
    let text = null;
    if (projected && projected.date) {
        const [y, m, d] = projected.date.split('-').map(Number);
        const when = new Date(y, m - 1, d);
        const opts = { day: 'numeric', month: 'short' };
        if (y !== new Date().getFullYear()) opts.year = 'numeric';
        const n = projected.plus_minus_weeks;
        text = `Around ${when.toLocaleDateString(undefined, opts)} \u00b1 ${n} week${n === 1 ? '' : 's'}`;
    } else if (projected && projected.reason === 'beyond_horizon') {
        text = 'More than a year at this pace';
    }
    container.hidden = text === null;
    if (text === null) return;

    const col = document.createElement('div');
    const label = document.createElement('div');
    label.className = 'wg-weight-prognosis-card__label';
    label.textContent = 'Projected goal date';
    const value = document.createElement('div');
    value.className = 'wg-weight-prognosis-card__value';
    value.textContent = text;
    col.append(label, value);
    container.appendChild(col);
}

async function loadWeightLogs() {
    const list = document.getElementById('weight-list');
    // Mirrors loadBPReadings: when offline with no api_cache row, apiCall
    // returns null silently and the SWR fetcher resolves to null, so none of
    // onCached / onFresh / onError fire. Track whether any callback painted
    // the list and fall back to the explicit empty state below.
    let renderedSomething = false;
    await window.DataStore.loadSWR({
        key: 'weight',
        tags: ['weight'],
        fetcher: async () => {
            // days=0 disables the server's since filter; limit=1000 overrides
            // the 100-row default so the 90d / All range-selector options can
            // actually plot older history for long-term users.
            // goal-line answers {enabled:false} when gamification is off.
            const [logsResult, goalResult, lineResult, bmiResult] = await Promise.allSettled([
                apiCall('/api/weight?days=0&limit=1000'),
                apiCall('/api/weight/goal'),
                apiCall('/api/gamification/goal-line'),
                apiCall('/api/weight/bmi')
            ]);
            const logsRes = logsResult.status === 'fulfilled' ? logsResult.value : null;
            const goalRes = goalResult.status === 'fulfilled' ? goalResult.value : null;
            const lineRes = lineResult.status === 'fulfilled' ? lineResult.value : null;
            const bmiRes = bmiResult.status === 'fulfilled' ? bmiResult.value : null;
            if (logsRes === null) return null;
            return { logsRes, goalRes, lineRes, bmiRes };
        },
        onCached: async (cached) => {
            renderedSomething = true;
            await _renderWeightData(cached.logsRes, cached.goalRes, cached.lineRes, cached.bmiRes);
        },
        onFresh: async (fresh) => {
            renderedSomething = true;
            await _renderWeightData(fresh.logsRes, fresh.goalRes, fresh.lineRes, fresh.bmiRes);
        },
        onError: async (e, cached) => {
            console.error('Failed to load weight data:', e);
            if (cached) {
                renderedSomething = true;
            } else if (list) {
                renderedSomething = true;
                list.replaceChildren(createOfflineEmptyState({ tag: 'li', reason: e }));
            }
        }
    });
    if (!renderedSomething && list) {
        list.replaceChildren(createOfflineEmptyState({ tag: 'li' }));
    }
}

async function _renderWeightData(logsRes, goalRes, lineRes, bmiRes) {
    const list = document.getElementById('weight-list');

    const allLogs = logsRes || [];

    // Sort by measured_at DESC so downstream renderers (current card, seed
    // for new-entry modal) see a true newest-first order even when the user
    // backdates an offline entry. The history grouping re-sorts within days,
    // and the chart has its own filter, so their output is unaffected.
    allLogs.sort((a, b) => {
        const ta = new Date(a && a.measured_at).getTime();
        const tb = new Date(b && b.measured_at).getTime();
        const va = Number.isFinite(ta) ? ta : 0;
        const vb = Number.isFinite(tb) ? tb : 0;
        return vb - va;
    });

    cachedWeightLogs = allLogs;

    const goalData = goalRes || {};
    renderWeightGoalCard(allLogs, goalData, lineRes, bmiRes);
    renderWeightRangeSelector({
        active: getActiveWeightRange(),
        onChange: (range) => {
            setActiveWeightRange(range);
            _renderWeightData(logsRes, goalRes, lineRes, bmiRes);
        }
    });
    renderWeightChart(allLogs, goalData, bmiRes);
    renderWeightChartLegend(goalData);
    renderWeightPrognosisCard(lineRes);

    if (allLogs.length === 0 && logsRes === null) {
        list.replaceChildren(createOfflineEmptyState({ tag: 'li' }));
        return;
    }

    renderWeightLogs(allLogs, getActiveWeightRange());
}

// Filter logs to entries inside the active range so the history list tracks
// the same window the chart shows. Anchor on Date.now() (not the newest
// log) so "7d" means "last 7 days from today" — matching the BP range
// selector's semantics and what a user expects from the label. 'all'
// returns unfiltered input.
const WEIGHT_RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 };

function filterWeightLogsByRange(logs, range) {
    if (!logs || logs.length === 0) return logs || [];
    if (!range || range === 'all') return logs;
    const days = WEIGHT_RANGE_DAYS[range];
    if (!days) return logs;
    // Cap upper bound at Date.now() so a mistyped future-dated entry does
    // not slip into "last N days" views. The chart filter applies the same
    // cap — keep the two in sync.
    const now = Date.now();
    const cutoff = now - days * 86400000;
    return logs.filter((l) => {
        const t = new Date(l && l.measured_at).getTime();
        return Number.isFinite(t) && t >= cutoff && t <= now;
    });
}

// Render weight logs grouped by day as Wandergeek gloss cards (Phase 6, Task 5).
// Mirrors renderBPReadings: each group is a .wg-weight-history__group <li>
// with a .wg-section-label header and a list of .wg-card rows. Offline +
// rejected states surface as a WGChip.sync chip. Row actions (tap = edit,
// swipe + overflow menu Edit/Delete) come from WGRowActions.
function renderWeightLogs(logs, range) {
    const list = document.getElementById('weight-list');
    if (!list) return;
    list.replaceChildren();
    list.classList.add('wg-weight-history');

    const filtered = filterWeightLogsByRange(logs || [], range);
    if (filtered.length === 0) {
        // Logs outside the active range → point at the range, not at logging.
        list.appendChild(createEmptyState((logs || []).length > 0 ? {
            tag: 'li', icon: 'history',
            title: 'No weigh-ins in this range',
            body: 'Pick a longer range to see older entries.',
        } : {
            tag: 'li', icon: 'scale',
            title: 'No weigh-ins yet',
            body: 'Log your first weight. Your trend line appears after a few weigh-ins.',
            actions: [{ label: 'Log weight', icon: 'plus', onClick: () => document.getElementById('add-weight-btn')?.click() }],
        }));
        return;
    }

    // The server fetch (loadWeightLogs) caps at 1000 rows — that bound is the
    // only truncation; the history list shows every fetched entry so "All"
    // really means every fetched entry and older rows stay editable.
    const groups = groupWeightLogsByDay(filtered);
    groups.forEach((group) => {
        const groupItem = buildWeightHistoryGroup(group.label, group.logs);
        if (groupItem) list.appendChild(groupItem);
    });
}

function groupWeightLogsByDay(logs) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    const buckets = new Map();
    const ensureBucket = (key, label, sortKey) => {
        if (!buckets.has(key)) buckets.set(key, { label, sortKey, logs: [] });
        return buckets.get(key);
    };

    logs.forEach((w) => {
        const d = new Date(w.measured_at);
        if (!Number.isFinite(d.getTime())) return;
        const dayStart = new Date(d);
        dayStart.setHours(0, 0, 0, 0);
        const dayMs = dayStart.getTime();

        let key;
        let label;
        if (dayMs === today.getTime()) {
            key = 'today';
            label = 'Today';
        } else if (dayMs === yesterday.getTime()) {
            key = 'yesterday';
            label = 'Yesterday';
        } else {
            key = String(dayMs);
            label = dayStart.toLocaleDateString(undefined, {
                day: '2-digit', month: '2-digit', year: 'numeric'
            });
        }
        ensureBucket(key, label, dayMs).logs.push(w);
    });

    return Array.from(buckets.values()).sort((a, b) => b.sortKey - a.sortKey);
}

function buildWeightHistoryGroup(label, logs) {
    if (!logs || logs.length === 0) return null;

    const sorted = [...logs].sort(
        (a, b) => new Date(b.measured_at) - new Date(a.measured_at)
    );

    const groupItem = document.createElement('li');
    groupItem.className = 'wg-weight-history__group';

    const header = document.createElement('div');
    header.className = 'wg-section-label wg-weight-history__group-label';
    const headerText = document.createElement('span');
    headerText.textContent = label;
    header.appendChild(headerText);
    groupItem.appendChild(header);

    const rowList = document.createElement('ul');
    rowList.className = 'list-reset wg-weight-history__rows';
    sorted.forEach((w) => rowList.appendChild(buildWeightHistoryRow(w)));
    groupItem.appendChild(rowList);

    return groupItem;
}

function buildWeightHistoryRow(log) {
    const item = document.createElement('li');
    item.className = 'wg-card wg-weight-history-row';
    item.setAttribute('data-weight-id', String(log.id));

    const body = document.createElement('div');
    body.className = 'wg-weight-history-row__body';

    const value = document.createElement('div');
    value.className = 'wg-mono-display wg-weight-history-row__value';
    const weightSpan = document.createElement('span');
    weightSpan.className = 'wg-weight-history-row__weight';
    const weightNum = Number(log.weight);
    const display = formatWeight(weightNum, getPreferredWeightUnit());
    weightSpan.textContent = Number.isFinite(display.value) ? display.value.toFixed(1) : '—';
    const unitSpan = document.createElement('span');
    unitSpan.className = 'wg-weight-history-row__unit';
    unitSpan.textContent = display.label;
    value.appendChild(weightSpan);
    value.appendChild(unitSpan);
    body.appendChild(value);

    const meta = document.createElement('div');
    meta.className = 'wg-weight-history-row__meta';

    const [, timeStr = ''] = formatDate(log.measured_at).split(' ');
    if (timeStr) {
        const time = document.createElement('span');
        time.className = 'wg-weight-history-row__time';
        time.textContent = timeStr;
        meta.appendChild(time);
    }

    // bd med-w6gx.32: Apple Health and Health Connect share this marker.
    if (log.source === 'apple_health') {
        const source = document.createElement('span');
        source.className = 'wg-source-label';
        source.textContent = 'Health import';
        meta.appendChild(source);
    }

    const syncChip = window.WGChip.sync(log);
    if (syncChip) meta.appendChild(syncChip);

    body.appendChild(meta);
    item.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'wg-weight-history-row__actions';
    item.appendChild(actions);

    return window.WGRowActions.attach(item, {
        label: `weight ${weightSpan.textContent} ${display.label}`,
        trail: actions,
        tapEdits: true,
        onEdit: () => {
            if (typeof window.editWeightLog === 'function') {
                window.editWeightLog(log);
            }
        },
        onDelete: () => deleteWeightLog(String(log.id)),
    });
}

// Edit a weight log — prefill the edit-weight modal with the selected log's
// values and open it. The save path still POSTs a new entry via
// handleWeightSubmit; this Phase 6 change updates the header to "Edit weight"
// so the UI reflects the user's intent even though the backend contract is
// preserved.
function editWeightLog(log) {
    if (!log) return;
    if (typeof window.showWeightModal === 'function') {
        window.showWeightModal();
    }
    editingWeightLog = log;
    setWeightModalEyebrow('Edit entry');
    resetWeightUnitToggle();
    const valueInput = document.getElementById('weight-value');
    const dtInput = document.getElementById('weight-datetime');
    const notesInput = document.getElementById('weight-notes');
    const weightNum = Number(log.weight);
    if (valueInput && Number.isFinite(weightNum)) {
        // Stored weight is always kg; route through setWeightValue so the
        // displayed value is converted into the user's preferred unit when
        // the modal opens in lb.
        setWeightValue(weightNum);
    }
    if (dtInput && log.measured_at) {
        const d = new Date(log.measured_at);
        if (Number.isFinite(d.getTime())) {
            const pad = (n) => String(n).padStart(2, '0');
            dtInput.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
    }
    if (notesInput) {
        notesInput.value = typeof log.notes === 'string' ? log.notes : '';
    }
}

// Drop one log from the cached `weight` payload. Keeps goalRes/lineRes
// (the post-delete loadWeightLogs refetch recomputes them).
function _weightWithoutLog(prev, id) {
    if (!prev || typeof prev !== 'object') return prev;
    const numericId = parseInt(id, 10);
    const prevLogs = Array.isArray(prev.logsRes) ? prev.logsRes : [];
    return {
        logsRes: prevLogs.filter((l) => l && l.id !== numericId && l.id !== id),
        goalRes: prev.goalRes || null,
        lineRes: prev.lineRes || null,
        bmiRes: prev.bmiRes || null
    };
}

// Delete a weight log: gone at once, Undo from the toast (kit rule 3).
function deleteWeightLog(id) {
    return deleteWithUndo({
        message: 'Weight deleted',
        optimistic: [{ key: 'weight', mutator: (prev) => _weightWithoutLog(prev, id), tags: ['weight'] }],
        remove: () => _deleteWeightApi(id),
        replay: { fn: '_deleteWeightApi', arg: id },
    });
}

async function _deleteWeightApi(id, opts) {
    // Local-only ids (DataStore optimistic rows) never reach the server —
    // just re-render from the cache.
    if (typeof id === 'string' && id.startsWith('local_')) {
        loadWeightLogs();
        return true;
    }

    // Optimistic: filter the log out of the cached `weight` payload before
    // awaiting the DELETE so the list + Today tile update immediately. The
    // mutator preserves `goalRes` and `lineRes` (recomputed by the post-commit loadWeightLogs
    // refetch).
    let handle = null;
    if (window.DataStore && typeof window.DataStore.applyOptimistic === 'function') {
        handle = await window.DataStore.applyOptimistic('weight', (prev) => _weightWithoutLog(prev, id), ['weight']);
    }

    let res;
    try {
        res = await apiCall(`/api/weight/${id}`, 'DELETE', null, { ...opts, deleting: true });
    } catch (e) {
        if (handle) { try { await handle.rollback(); } catch (_) { /* best-effort */ } }
        throw e;
    }

    if (!res) {
        if (handle) { try { await handle.rollback(); } catch (_) { /* best-effort */ } }
        return false;
    }

    if (handle) { try { await handle.commit(null); } catch (_) { /* best-effort */ } }
    await window.DataStore.invalidateTags(['weight', 'gamification']);
    loadWeightLogs();
    return true;
}
