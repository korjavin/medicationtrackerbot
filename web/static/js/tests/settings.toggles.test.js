import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { loadFrontendEnv } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const INDEX_HTML = path.join(REPO_ROOT, 'web/static/index.html');

function loadIndex() {
    const html = fs.readFileSync(INDEX_HTML, 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/' });
    return { dom, cleanup: () => dom.window.close() };
}

const featuresPage = (doc) => doc.querySelector('[data-settings-page="features"]');
const eyebrows = (section) => section.querySelector('.wg-section__head .wg-eyebrow')?.textContent.trim();

describe('Settings Features page (kit S2, med-xso6.23)', () => {
    it('groups the feature toggles by intent: Tracking, Goal Line, Safety', () => {
        const { dom, cleanup } = loadIndex();
        try {
            const doc = dom.window.document;
            const sections = Array.from(featuresPage(doc).querySelectorAll(':scope > .wg-section'));
            const groups = sections.map((s) => [
                eyebrows(s),
                Array.from(s.querySelectorAll('mt-setting-toggle')).map((t) => t.getAttribute('input-id')),
            ]);
            expect(groups).toEqual([
                // "· shown in the nav" dropped: Trackers lives on Today (med-s93c).
                ['Tracking', [
                    'bp-feature-toggle', 'weight-feature-toggle', 'food-intake-toggle',
                    'medication-feature-toggle', 'workout-feature-toggle', 'health-feature-toggle',
                    'trackers-feature-toggle',
                ]],
                ['Medications', []],
                ['Goal Line', ['gamification-feature-toggle', 'weekly-digest-feature-toggle']],
                ['Safety', ['gam-mode-ed-safe-toggle']],
            ]);
            for (const s of sections) expect(s.querySelector(':scope > .wg-list')).not.toBeNull();
            const goalLine = featuresPage(doc).querySelector('mt-setting-toggle[input-id="gamification-feature-toggle"]');
            expect(goalLine.getAttribute('title')).toBe('Goal Line');
        } finally {
            cleanup();
        }
    });

    // bd med-8xw5: the Journey screen is hidden, and with it the Experiments /
    // Traits / AI story row and page; no "Journey" copy is left in Settings.
    it('has no Journey extras row or page and no Journey copy in Features or Targets', () => {
        const { dom, cleanup } = loadIndex();
        try {
            const doc = dom.window.document;
            expect(doc.querySelector('[data-settings-open="journey-extras"]')).toBeNull();
            expect(doc.querySelector('[data-settings-page="journey-extras"]')).toBeNull();
            for (const id of ['experiments', 'traits', 'narration']) {
                expect(doc.getElementById(`gam-mode-${id}-toggle`)).toBeNull();
            }
            expect(featuresPage(doc).querySelectorAll('mt-setting-toggle').length).toBe(10);
            const pages = ['features', 'targets'].map((p) => doc.querySelector(`[data-settings-page="${p}"]`));
            for (const page of pages) expect(page.outerHTML).not.toMatch(/journey/i);
            expect(doc.querySelector('#gamification-targets-settings .wg-settings-section__title').textContent).toBe('Target bands');
        } finally {
            cleanup();
        }
    });

    // ER1/ER2 (bd med-3u28.2/.6): one value row picks the register, US by
    // default; it reads GET /api/settings and writes PATCH /api/settings/body
    // through applyOptimistic, never localStorage.
    it('"Check names in" shows the record\'s register and saves a pick through PATCH /api/settings/body', async () => {
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.MedTrackerCloud = { ctx: { accountId: 'acct-1' } };
            window.apiCall = vi.fn(async (url, method, body) => (method === 'PATCH' ? { ...body } : null));
            window.bindMedRegister(); // loadSettings' first step
            const value = document.getElementById('med-register-value');
            expect(value.textContent).toBe('US register');
            const row = document.getElementById('med-register-choose');
            expect(row.querySelector('.wg-setting__title').textContent).toBe('Check names in');
            expect(row.closest('.wg-section').querySelector('.wg-eyebrow').textContent).toBe('Medications');

            const optimistic = vi.spyOn(window.DataStore, 'applyOptimistic');
            window.safeChoose = vi.fn().mockResolvedValue('eu');
            row.click();
            await vi.waitFor(() => expect(value.textContent).toBe('EU register'));
            const [msg, choices, opts] = window.safeChoose.mock.calls[0];
            expect(msg).toBe('');
            expect(choices).toEqual([
                { value: 'us', label: 'US register', sub: 'Sends the name through our server to NIH (RxNav).', selected: true },
                { value: 'eu', label: 'EU register', sub: 'Checked on this phone; nothing is sent.', selected: false },
            ]);
            // With an account the choice syncs: no "this phone only" hint.
            expect(opts).toEqual({ title: 'Check medicine names in', hint: '' });
            await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/settings/body', 'PATCH', { med_register: 'eu' }));
            expect(optimistic.mock.calls[0][0]).toBe('settings_bundle');
            expect(optimistic.mock.calls[0][1]({ body: { show_bmi: true } })).toEqual({ body: { show_bmi: true, med_register: 'eu' } });
            expect(window.localStorage.getItem('medRegister:acct-1')).toBeNull();

            // A pull from another device repaints from the bundle (GET /api/settings).
            window.applyBundleBody(window.AuthBootstrap.normalizeSettingsBundle({ settings: { med_register: 'us' } }).body);
            expect(value.textContent).toBe('US register');
            window.applyBundleBody(window.AuthBootstrap.normalizeSettingsBundle({ settings: { med_register: 'eu' } }).body);
            expect(value.textContent).toBe('EU register');

            // Local mode has no RxNav: the US option says so instead (ER2 local),
            // and the choice stays on this phone.
            document.documentElement.classList.add('wg-local-vault');
            window.safeChoose = vi.fn().mockResolvedValue(null);
            row.click();
            await vi.waitFor(() => expect(window.safeChoose).toHaveBeenCalled());
            expect(window.safeChoose.mock.calls[0][1][0].sub).toBe('Needs an account; then sends the name to RxNav (US NIH). Without one, no name check runs.');
            expect(window.safeChoose.mock.calls[0][1][1].selected).toBe(true);
            expect(window.safeChoose.mock.calls[0][2].hint).toBe('Kept on this phone. If you create an account, it moves there.');
            expect(value.textContent).toBe('EU register');
        } finally {
            cleanup();
        }
    });

    it('"Check names in" repaints the confirmed register when the PATCH fails', async () => {
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.apiCall = vi.fn().mockResolvedValue(null);
            window.bindMedRegister();
            window.safeChoose = vi.fn().mockResolvedValue('eu');
            document.getElementById('med-register-choose').click();
            await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/settings/body', 'PATCH', { med_register: 'eu' }));
            await vi.waitFor(() => expect(document.getElementById('med-register-value').textContent).toBe('US register'));
        } finally {
            cleanup();
        }
    });

    it('safeChoose renders the hint line under the choices (ER2)', async () => {
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const picked = window.safeChoose('', [{ value: 'us', label: 'US register', sub: 'Sends the name to RxNav (US NIH).' }],
                { title: 'Check medicine names in', hint: 'Kept on this phone. If you create an account, it moves there.' });
            const body = document.querySelector('.mt-confirm-modal__body');
            expect(body.lastElementChild.className).toBe('wg-hint');
            expect(body.lastElementChild.textContent).toBe('Kept on this phone. If you create an account, it moves there.');
            expect(body.querySelector('.wg-choice__sub').textContent).toBe('Sends the name to RxNav (US NIH).');
            document.querySelector('.mt-confirm-modal__choice').click();
            expect(await picked).toBe('us');
        } finally {
            cleanup();
        }
    });

    it('uses plain names — no "Feature:" prefixes', () => {
        const { dom, cleanup } = loadIndex();
        try {
            for (const t of dom.window.document.querySelectorAll('#settings-view mt-setting-toggle')) {
                expect(t.getAttribute('title')).not.toMatch(/^Feature:|^Journey:/);
            }
        } finally {
            cleanup();
        }
    });

    it('renders <mt-setting-toggle> as a kit .wg-setting row with an aria-labelled .wg-toggle', () => {
        const { document, cleanup } = loadFrontendEnv();
        try {
            const bp = document.getElementById('bp-feature-toggle').closest('mt-setting-toggle');
            expect(bp.classList.contains('wg-setting')).toBe(true);
            expect(bp.querySelector('.wg-row__lead .wg-ico').dataset.icon).toBe('activity');
            expect(bp.querySelector('.wg-setting__title').textContent).toBe('Blood pressure');
            expect(bp.hasAttribute('title')).toBe(false); // no hover tooltip on the row
            const input = bp.querySelector('.wg-toggle > .wg-toggle__input');
            expect(input.getAttribute('aria-label')).toBe('Blood pressure');
        } finally {
            cleanup();
        }
    });
});

describe('Settings Reminders section (notifications page)', () => {
    it('mounts both reminder toggles in the Reminders section of the notifications page', () => {
        const { dom, cleanup } = loadIndex();
        try {
            const doc = dom.window.document;
            const reminders = doc.querySelector('[data-settings-page="notifications"] .wg-settings-reminders');
            expect(eyebrows(reminders)).toBe('Remind me about');
            expect(Array.from(reminders.querySelectorAll('.wg-list mt-setting-toggle')).map((t) => t.getAttribute('input-id')))
                .toEqual(['bp-reminders-toggle', 'weight-reminders-toggle', 'reminder-repeat-toggle']);
            // Kit S8: medication times live per medication, one tap away in Meds.
            expect(reminders.querySelector('#settings-reminders-meds .wg-setting__desc').textContent).toBe('Set per medication in Meds');
            // Kit rule 7: the page has no native <select> (bd med-ckm5.8).
            expect(doc.querySelectorAll('[data-settings-page="notifications"] select')).toHaveLength(0);
            expect(featuresPage(doc).querySelector('[input-id="bp-reminders-toggle"]')).toBeNull();
        } finally {
            cleanup();
        }
    });
});

describe('Settings toggle `divider` attribute (Phase 9, Task 5)', () => {
    it('removes the `divider` attribute from all feature + reminder toggles in markup', () => {
        const { dom, cleanup } = loadIndex();
        try {
            for (const el of dom.window.document.querySelectorAll('#settings-view mt-setting-toggle')) {
                expect(el.hasAttribute('divider')).toBe(false);
            }
        } finally {
            cleanup();
        }
    });

    it('keeps the `divider` attribute working for backwards compatibility (still applies .setting-item-divider)', () => {
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const manual = document.createElement('mt-setting-toggle');
            manual.setAttribute('title', 'Legacy Toggle');
            manual.setAttribute('description', 'Created with divider attr');
            manual.setAttribute('input-id', 'legacy-divider-toggle');
            manual.setAttribute('divider', '');
            document.body.appendChild(manual);

            expect(manual.classList.contains('setting-item-divider')).toBe(true);
            expect(manual.classList.contains('wg-setting')).toBe(true);
        } finally {
            cleanup();
        }
    });
});

describe('Feature toggle round-trip via window.toggleFeatureSetting (Phase 9, Task 5)', () => {
    it('window.toggleFeatureSetting persists feature and invalidates settings tags', async () => {
        const { window, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue({ ok: true });
            const invalidateSpy = vi.fn().mockResolvedValue(undefined);
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = invalidateSpy;

            await window.toggleFeatureSetting('health', true);

            const call = apiCallSpy.mock.calls.find(
                (args) => typeof args[0] === 'string' && args[0] === '/api/settings/features/health'
            );
            expect(call).toBeDefined();
            expect(call[1]).toBe('POST');
            expect(call[2]).toEqual({ enabled: true });
            expect(invalidateSpy).toHaveBeenCalledWith(['settings', 'feature_settings']);
        } finally {
            cleanup();
        }
    });

    it('window.toggleFeatureSetting persists gamification and flipping the toggle drives it', async () => {
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue({ ok: true });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);

            await window.toggleFeatureSetting('gamification', true);
            let call = apiCallSpy.mock.calls.find(
                (args) => args[0] === '/api/settings/features/gamification'
            );
            expect(call).toBeDefined();
            expect(call[1]).toBe('POST');
            expect(call[2]).toEqual({ enabled: true });

            // Flipping the checkbox drives the same POST via the change listener.
            apiCallSpy.mockClear();
            const toggle = document.getElementById('gamification-feature-toggle');
            toggle.checked = false;
            toggle.dispatchEvent(new window.Event('change'));
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            call = apiCallSpy.mock.calls.find(
                (args) => args[0] === '/api/settings/features/gamification'
            );
            expect(call).toBeDefined();
            expect(call[2]).toEqual({ enabled: false });
        } finally {
            cleanup();
        }
    });

    it('window.toggleFeatureSetting reverts DOM when apiCall fails', async () => {
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue(null);
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);

            // set up initial state
            window.featureSettings = { health: false };
            const checkbox = document.getElementById('health-feature-toggle');
            checkbox.checked = true; // user clicked it

            await window.toggleFeatureSetting('health', true);

            expect(apiCallSpy).toHaveBeenCalledWith('/api/settings/features/health', 'POST', { enabled: true });

            // Should be reverted back to false based on window.featureSettings
            expect(checkbox.checked).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('window.toggleFeatureSetting routes each feature key to /api/settings/features/<feature>', async () => {
        const { window, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue({ ok: true });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);

            const features = ['bp', 'weight', 'workout', 'medication', 'food', 'health'];
            for (const feature of features) {
                apiCallSpy.mockClear();
                await window.toggleFeatureSetting(feature, false);
                const call = apiCallSpy.mock.calls.find(
                    (args) => typeof args[0] === 'string' && args[0] === `/api/settings/features/${feature}`
                );
                expect(call, `expected POST /api/settings/features/${feature}`).toBeDefined();
                expect(call[1]).toBe('POST');
                expect(call[2]).toEqual({ enabled: false });
            }
        } finally {
            cleanup();
        }
    });

    it('feature-toggle checkboxes exist with expected ids after harness boot', () => {
        const { document, cleanup } = loadFrontendEnv();
        try {
            const ids = [
                'bp-feature-toggle',
                'weight-feature-toggle',
                'workout-feature-toggle',
                'medication-feature-toggle',
                'food-intake-toggle',
                'health-feature-toggle',
                'gamification-feature-toggle',
                'weekly-digest-feature-toggle',
            ];
            for (const id of ids) {
                const input = document.getElementById(id);
                expect(input, `missing input#${id}`).not.toBeNull();
                expect(input.type).toBe('checkbox');
            }
        } finally {
            cleanup();
        }
    });
});

describe('Reminder toggle round-trip via change event (Phase 9, Task 5)', () => {
    it('flipping bp-reminders-toggle on hits POST /api/bp/reminder/toggle with enabled:true', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue({ ok: true });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);

            const toggle = document.getElementById('bp-reminders-toggle');
            expect(toggle).not.toBeNull();
            toggle.checked = true;
            toggle.dispatchEvent(new window.Event('change'));

            // Flush microtasks so both bound handlers finish before cleanup.
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            const call = apiCallSpy.mock.calls.find(
                (args) => typeof args[0] === 'string' && args[0] === '/api/bp/reminder/toggle'
            );
            expect(call).toBeDefined();
            expect(call[1]).toBe('POST');
            expect(call[2]).toEqual({ enabled: true });
            expect(toggle.checked).toBe(true);
        } finally {
            cleanup();
        }
    });

    it('flipping weight-reminders-toggle off hits POST /api/weight/reminder/toggle with enabled:false', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue({ ok: true });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);

            const toggle = document.getElementById('weight-reminders-toggle');
            expect(toggle).not.toBeNull();
            toggle.checked = false;
            toggle.dispatchEvent(new window.Event('change'));

            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            const call = apiCallSpy.mock.calls.find(
                (args) => typeof args[0] === 'string' && args[0] === '/api/weight/reminder/toggle'
            );
            expect(call).toBeDefined();
            expect(call[1]).toBe('POST');
            expect(call[2]).toEqual({ enabled: false });
            expect(toggle.checked).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('reminder toggle reverts its checked state when the API call fails', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const apiCallSpy = vi.fn().mockResolvedValue(null);
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);

            const toggle = document.getElementById('bp-reminders-toggle');
            toggle.checked = true;
            toggle.dispatchEvent(new window.Event('change'));

            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(apiCallSpy).toHaveBeenCalled();
            expect(toggle.checked).toBe(false);
        } finally {
            cleanup();
        }
    });
});

describe('Settings toggle disabled-state (Phase 9, Task 5)', () => {
    it('setting the checkbox to disabled reflects in the hidden input state', () => {
        const { document, cleanup } = loadFrontendEnv();
        try {
            const toggle = document.getElementById('bp-feature-toggle');
            expect(toggle).not.toBeNull();
            toggle.disabled = true;
            expect(toggle.disabled).toBe(true);

            toggle.disabled = false;
            expect(toggle.disabled).toBe(false);
        } finally {
            cleanup();
        }
    });
});

// ----------------------------------------------------------------------------
// Settings view extraction → features/settings.js (Plan 2026-06-10
// finish-app-js-split, Task 2). These exercise the moved code path through the
// frontend harness (which now loads features/settings.js after app.js):
//   • warm-cache render — applyBundle paints toggles + macros
//   • feature-toggle flips nav visibility — rebuildCanonicalBottomNav re-mount
//     + updateFeatureTabVisibility bounce to Today when the active section's
//     feature is turned off
//   • error/revert — apiCall null restores the toggle, skips the write side
// (warm-cache is also pinned in settings.refresh-on-mount.test.js;
//  here we assert the DOM-level outcome of the extracted applyBundle.)
// ----------------------------------------------------------------------------

function installSettingsBundleCache(window, bundle, timestamp) {
    const map = new Map([['settings_bundle', { id: 'settings_bundle', data: bundle, timestamp }]]);
    window.MedTrackerDB = window.MedTrackerDB || {};
    window.MedTrackerDB.ApiCache = {
        async get(key) { const e = map.get(key); return e ? e.data : null; },
        async getWithMeta(key) { const e = map.get(key); return e ? { data: e.data, timestamp: e.timestamp } : null; },
        async set(key, data) { map.set(key, { id: key, timestamp: Date.now(), data }); },
        async setWithMeta(key, data, ts) { map.set(key, { id: key, timestamp: ts, data }); },
        async clear(key) { if (key) map.delete(key); else map.clear(); }
    };
    return map;
}

function setOnline(window, online) {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
}

describe('Settings view extraction → features/settings.js (Plan 2026-06-10 Task 2)', () => {
    it('loadSettings renders feature toggles, food macros from a warm cache (offline)', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const bundle = {
                featureSettings: { medication: true, workout: false, food: true, bp: true, weight: false, health: true },
                tabOrder: null,
                timezone: 'Europe/Berlin',
                serverTime: new Date().toISOString(),
                serverTimezone: 'UTC',
                weightUnitPreference: 'kg',
                foodTargets: { calories: 1850, carbs: 190, protein: 125, fat: 62 },
                bpReminderStatus: { enabled: true },
                weightReminderStatus: { enabled: false }
            };
            installSettingsBundleCache(window, bundle, Date.now() - 90 * 60 * 1000); // 90 min old
            await window.hydrateSectionsFromDexie();

            // Offline: the fetcher throws so onCached (and the onError fallback)
            // paint the cached bundle without the network advancing anything.
            setOnline(window, false);
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });

            await window.loadSettings();

            // Feature toggle checkboxes mirror the cached flags.
            expect(document.getElementById('medication-feature-toggle').checked).toBe(true);
            expect(document.getElementById('workout-feature-toggle').checked).toBe(false);
            expect(document.getElementById('food-intake-toggle').checked).toBe(true);
            expect(document.getElementById('weight-feature-toggle').checked).toBe(false);
            // Food macro inputs reflect the cached targets.
            expect(document.getElementById('food-target-calories').value).toBe('1850');
            expect(document.getElementById('food-target-protein').value).toBe('125');
            // Reminder toggles mirror the cached statuses.
            expect(document.getElementById('bp-reminders-toggle').checked).toBe(true);
            expect(document.getElementById('weight-reminders-toggle').checked).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('toggling the active section\'s feature OFF re-mounts the canonical nav and bounces to Today', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            window.SettingsState.applyBootstrapFeatures({
                medication: true, workout: true, food: true, bp: true, weight: true, health: true
            });
            window.AppStore.set('currentTab', 'workouts');

            window.apiCall = vi.fn().mockResolvedValue({ ok: true });
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            const rebuildSpy = vi.fn();
            window.rebuildCanonicalBottomNav = rebuildSpy;
            const switchTabSpy = vi.fn();
            window.switchTab = switchTabSpy;

            await window.toggleFeatureSetting('workout', false);

            // The write succeeded → state flips, nav re-mounts with new flags.
            expect(window.featureSettings.workout).toBe(false);
            expect(rebuildSpy).toHaveBeenCalledTimes(1);
            // updateFeatureTabVisibility saw the active 'workouts' tab map to the
            // now-disabled 'workout' feature and bounced to Today.
            expect(switchTabSpy).toHaveBeenCalledWith('today');
        } finally {
            cleanup();
        }
    });

    it('toggling a NON-active feature OFF re-mounts the nav but does not bounce away from the current tab', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            window.SettingsState.applyBootstrapFeatures({
                medication: true, workout: true, food: true, bp: true, weight: true, health: true
            });
            window.AppStore.set('currentTab', 'today');

            window.apiCall = vi.fn().mockResolvedValue({ ok: true });
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.rebuildCanonicalBottomNav = vi.fn();
            const switchTabSpy = vi.fn();
            window.switchTab = switchTabSpy;

            await window.toggleFeatureSetting('weight', false);

            expect(window.featureSettings.weight).toBe(false);
            expect(window.rebuildCanonicalBottomNav).toHaveBeenCalledTimes(1);
            // Active tab is Today (no feature) → no bounce.
            expect(switchTabSpy).not.toHaveBeenCalled();
        } finally {
            cleanup();
        }
    });

    it('a failed feature toggle (apiCall null) reverts the checkbox and skips the write side-effects', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            // Authoritative state: food is OFF.
            window.SettingsState.applyBootstrapFeatures({
                medication: true, workout: true, food: false, bp: true, weight: true, health: true
            });
            // Simulate the user flipping the checkbox ON in the DOM before the
            // POST that is about to fail.
            const foodToggle = document.getElementById('food-intake-toggle');
            foodToggle.checked = true;

            window.apiCall = vi.fn().mockResolvedValue(null); // failure
            const setFeatureSpy = vi.spyOn(window.SettingsState, 'setFeature');
            const invalidateSpy = vi.fn().mockResolvedValue(undefined);
            window.DataStore.invalidateTags = invalidateSpy;
            window.rebuildCanonicalBottomNav = vi.fn();

            await window.toggleFeatureSetting('food', true);

            // updateFeatureToggles re-synced the checkbox back to the (still OFF)
            // authoritative state so the UI doesn't lie.
            expect(foodToggle.checked).toBe(false);
            // The write side-effects never ran on the failure path.
            expect(setFeatureSpy).not.toHaveBeenCalled();
            expect(invalidateSpy).not.toHaveBeenCalled();
            expect(window.rebuildCanonicalBottomNav).not.toHaveBeenCalled();
            expect(window.featureSettings.food).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('weekly-digest toggle: shown only with gamification on (both-on gate, med-eas.58)', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            const weeklyDigest = () => document.querySelector('mt-setting-toggle[input-id="weekly-digest-feature-toggle"]');
            await window.loadSettings(); // mount the DOM

            // Gamification on: visible (the toggle drives the digest push).
            window.featureSettings = { weekly_digest: true, gamification: true };
            window.SettingsView.updateFeatureToggles();
            expect(weeklyDigest().classList.contains('wg-settings-hidden')).toBe(false);

            // Gamification off: hidden (both-on gate).
            window.featureSettings = { weekly_digest: true, gamification: false };
            window.SettingsView.updateFeatureToggles();
            expect(weeklyDigest().classList.contains('wg-settings-hidden')).toBe(true);
        } finally {
            cleanup();
        }
    });

    it('Reminders > Medications row is hidden while the medication feature is off (med-v7bp)', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.SettingsState.applyBootstrapFeatures({
                medication: true, workout: true, food: true, bp: true, weight: true, health: true
            });
            window.AppStore.set('currentTab', 'today');
            window.apiCall = vi.fn().mockResolvedValue({ ok: true });
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.rebuildCanonicalBottomNav = vi.fn();
            window.switchTab = vi.fn();
            const row = document.getElementById('settings-reminders-meds');

            // The live toggle path: off hides the row, on brings it back.
            await window.toggleFeatureSetting('medication', false);
            expect(row.classList.contains('wg-settings-hidden')).toBe(true);

            await window.toggleFeatureSetting('medication', true);
            expect(row.classList.contains('wg-settings-hidden')).toBe(false);
        } finally {
            cleanup();
        }
    });

    // med-8tur.12 / med-njny: ED-safe stays reachable whatever the Goal Line
    // flag says, loads from GET /api/gamification/mode, PUTs one key per flip,
    // and reverts on failure. The other mode switches went with the Journey
    // screen (bd med-8xw5).
    it('ED-safe switch: ungated, loaded from and written to /api/gamification/mode', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            const row = document.querySelector('mt-setting-toggle[input-id="gam-mode-ed-safe-toggle"]');
            const digest = document.querySelector('mt-setting-toggle[input-id="weekly-digest-feature-toggle"]');
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            await window.loadSettings();

            window.featureSettings = { gamification: false };
            window.SettingsView.updateFeatureToggles();
            expect(row.classList.contains('wg-settings-hidden')).toBe(false);
            expect(digest.classList.contains('wg-settings-hidden')).toBe(true);
            window.featureSettings = { gamification: true };
            window.SettingsView.updateFeatureToggles();
            expect(row.classList.contains('wg-settings-hidden')).toBe(false);
            expect(digest.classList.contains('wg-settings-hidden')).toBe(false);

            // Mirrors the domain's GET/PUT /api/gamification/mode answer: the
            // whole mode record (web/domain/gamification.js getMode/putMode).
            window.apiCall = vi.fn(async (url, method, body) => {
                if (method === 'GET') return { enabled: true, ed_safe: false, experiments: true, traits: false, narration: true };
                return { enabled: true, ed_safe: body.ed_safe === true, experiments: true, traits: false, narration: true };
            });
            await window.SettingsView.loadGamificationMode();
            const edSafe = document.getElementById('gam-mode-ed-safe-toggle');
            expect(edSafe.checked).toBe(false);

            edSafe.checked = true;
            edSafe.dispatchEvent(new window.Event('change'));
            await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/gamification/mode', 'PUT', { ed_safe: true }));
            await vi.waitFor(() => expect(edSafe.checked).toBe(true));

            // A failed write restores the switch.
            window.apiCall = vi.fn(async () => null);
            edSafe.checked = false;
            await window.SettingsView.saveGamificationMode('ed_safe', false);
            expect(edSafe.checked).toBe(true);
        } finally {
            cleanup();
        }
    });

    it('shows the Devices row only when window.__MEDTRACKER_CLOUD__ is set (server/mobile builds never render it)', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });

            delete window.__MEDTRACKER_CLOUD__; // harness defaults to cloud; test the bot-first branch
            await window.loadSettings();
            expect(document.querySelector('.wg-settings-cloud-devices').classList.contains('wg-settings-hidden')).toBe(true);

            window.__MEDTRACKER_CLOUD__ = true;
            await window.loadSettings();
            expect(document.querySelector('.wg-settings-cloud-devices').classList.contains('wg-settings-hidden')).toBe(false);
            // med-xso6.25: no more links out to the passkey shell's /devices and
            // /connectors pages — both are in-app pages now.
            expect(document.querySelector('[data-settings-page="devices"] a[href="/devices"], [data-settings-page="devices"] a[href="/connectors"]')).toBeNull();
        } finally {
            delete window.__MEDTRACKER_CLOUD__;
            cleanup();
        }
    });

    // med-xso6.25 (kit S4–S5): the device list, add-device transfer and Claude
    // connector render inside Settings pages from the cloud modules
    // (web/cloud/js/devices.js, transfer.js, connectors.js — their own suites
    // cover the rendering); this pins the bridge. The modules come in through
    // the load*Module seams, like the privacy module above.
    describe('Devices & connectors page', () => {
        const installCloudModules = (window) => {
            const flow = { cancel: vi.fn(async () => true), stop: vi.fn() };
            const devices = {
                renderDeviceList: vi.fn((mount, ctx, hooks) => {
                    mount.innerHTML = '<button type="button" id="add-device-button" class="wg-btn wg-btn--primary">Add a device</button>';
                    mount.querySelector('#add-device-button').addEventListener('click', hooks.onAddDevice);
                    hooks.onLoaded([{}, {}]);
                }),
            };
            const transfer = { renderAddDevice: vi.fn(() => flow), resumeLiveTransfer: vi.fn(() => false) };
            const connectors = { renderConnectors: vi.fn(), claudeConnectorMode: vi.fn(async () => 'remote') };
            window.loadCloudDevicesModule = () => Promise.resolve(devices);
            window.loadCloudTransferModule = () => Promise.resolve(transfer);
            window.loadCloudConnectorsModule = () => Promise.resolve(connectors);
            return { flow, devices, transfer, connectors };
        };

        const mountCloud = async (window) => {
            window.__MEDTRACKER_CLOUD__ = true;
            window.MedTrackerCloud = { ctx: { accountId: 'acct-1', dek: 'dek' } };
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            window.fetch = vi.fn(async () => ({ ok: true, json: async () => [{ credential_id: 'c', created_at: '2026-07-01T00:00:00Z' }] }));
            await window.loadSettings();
        };

        const topPage = (document) => Array.from(document.querySelectorAll('mt-modal.wg-page[id^="wg-page-"]')).pop();
        const topTitle = (document) => topPage(document)?.querySelector('.wg-pagebar__title').textContent;

        it('mounts the device list into the pushed page and refreshes the row summaries from it', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const m = installCloudModules(window);
                await mountCloud(window);

                const page = window.SettingsView.openSettingsPage('devices');
                await vi.waitFor(() => expect(m.devices.renderDeviceList).toHaveBeenCalledTimes(1));
                const [mount, ctx] = m.devices.renderDeviceList.mock.calls[0];
                expect(mount.id).toBe('settings-devices-mount');
                expect(page.el.contains(mount)).toBe(true);
                expect(ctx.accountId).toBe('acct-1');

                await vi.waitFor(() => expect(document.querySelector('[data-settings-summary="devices"]').textContent).toBe('2 devices'));
                await vi.waitFor(() => expect(document.getElementById('settings-claude-connector-status').textContent).toBe('Connected'));

                // Kit S4: "Add a device" is the page's one sun primary; the
                // Emergency Kit row is sensitive (danger) but not a primary.
                expect(page.el.querySelectorAll('.wg-btn--primary')).toHaveLength(1);
                const kit = document.getElementById('settings-emergency-kit-row');
                expect(kit.classList.contains('wg-setting--danger')).toBe(true);
                expect(page.el.contains(kit)).toBe(true);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('Add a device pushes the transfer page, whose Back cancels the code server-side first', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const m = installCloudModules(window);
                await mountCloud(window);
                const page = window.SettingsView.openSettingsPage('devices');
                await vi.waitFor(() => expect(m.devices.renderDeviceList).toHaveBeenCalledTimes(1));

                page.el.querySelector('#add-device-button').click();
                await vi.waitFor(() => expect(topTitle(document)).toBe('Add a device'));
                const [body, ctx] = m.transfer.renderAddDevice.mock.calls[0];
                expect(topPage(document).contains(body)).toBe(true);
                expect(ctx.accountId).toBe('acct-1');

                // A failed cancel keeps the page: leaving would imply the code is dead.
                m.flow.cancel.mockResolvedValueOnce(false);
                topPage(document).querySelector('.wg-back').click();
                await vi.waitFor(() => expect(m.flow.cancel).toHaveBeenCalledTimes(1));
                await new Promise((r) => setTimeout(r, 0));
                expect(topTitle(document)).toBe('Add a device');
                expect(m.flow.stop).not.toHaveBeenCalled();

                topPage(document).querySelector('.wg-back').click();
                await vi.waitFor(() => expect(topTitle(document)).toBe('Devices & connectors'));
                expect(m.flow.stop).toHaveBeenCalledTimes(1);
                // Back on the list, freshly loaded (shows the new device).
                await vi.waitFor(() => expect(m.devices.renderDeviceList).toHaveBeenCalledTimes(2));
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('the Claude connector row pushes the connector page (kit S5) and refreshes its status on close', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const m = installCloudModules(window);
                await mountCloud(window);
                window.SettingsView.openSettingsPage('devices');
                await vi.waitFor(() => expect(m.connectors.claudeConnectorMode).toHaveBeenCalledTimes(1));

                document.getElementById('settings-claude-connector-row').click();
                await vi.waitFor(() => expect(topTitle(document)).toBe('Claude connector'));
                const [body, ctx] = m.connectors.renderConnectors.mock.calls[0];
                expect(topPage(document).contains(body)).toBe(true);
                expect(ctx.accountId).toBe('acct-1');
                expect(topPage(document).querySelector('.wg-back').textContent).toBe('Devices');

                const before = m.connectors.claudeConnectorMode.mock.calls.length;
                topPage(document).querySelector('.wg-back').click();
                await vi.waitFor(() => expect(m.connectors.claudeConnectorMode.mock.calls.length).toBeGreaterThan(before));
                expect(topTitle(document)).toBe('Devices & connectors');
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('the deeplink opens Devices, and Connectors on top of it; never outside cloud mode', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                installCloudModules(window);
                delete window.__MEDTRACKER_CLOUD__;
                window.SettingsView.openDevicesDeeplink('connectors');
                expect(document.querySelector('mt-modal.wg-page[id^="wg-page-"]')).toBeNull();

                await mountCloud(window);
                window.SettingsView.openDevicesDeeplink('connectors');
                await vi.waitFor(() => expect(topTitle(document)).toBe('Claude connector'));
                expect(Array.from(document.querySelectorAll('mt-modal.wg-page[id^="wg-page-"]')).map((p) => p.querySelector('.wg-pagebar__title').textContent))
                    .toEqual(['Devices & connectors', 'Claude connector']);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // med-r1j2.9: the "Approve the new device?" tap. A live flow in this
        // window is resumed in place (its page is already up); none here opens
        // Devices → Add a device on the AD4 "not open here" state.
        it('the add-device deeplink resumes a live flow, else opens Add a device on AD4', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const m = installCloudModules(window);
                await mountCloud(window);

                m.transfer.resumeLiveTransfer.mockReturnValueOnce(true);
                window.SettingsView.openDevicesDeeplink('add-device');
                await vi.waitFor(() => expect(m.transfer.resumeLiveTransfer).toHaveBeenCalledTimes(1));
                await new Promise((r) => setTimeout(r, 0));
                expect(document.querySelector('mt-modal.wg-page[id^="wg-page-"]')).toBeNull();
                expect(m.transfer.renderAddDevice).not.toHaveBeenCalled();

                window.SettingsView.openDevicesDeeplink('add-device');
                await vi.waitFor(() => expect(topTitle(document)).toBe('Add a device'));
                expect(Array.from(document.querySelectorAll('mt-modal.wg-page[id^="wg-page-"]')).map((p) => p.querySelector('.wg-pagebar__title').textContent))
                    .toEqual(['Devices & connectors', 'Add a device']);
                expect(m.transfer.renderAddDevice.mock.calls[0][3]).toEqual({ notHere: true });
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });
    });

    // med-d5t.9 — "What can the operator see?" transparency section. settings.js
    // dynamic-imports web/cloud/js/privacy.js via the bare loadPrivacyModule();
    // the harness can't resolve that specifier, so override the window global
    // with the real module imported statically here — the same seam the cloud
    // push modules use — so the actual render runs against jsdom.
    describe('operator-visibility section', () => {
        const mountCloudWithPrivacy = async (window, privacyModule) => {
            window.__MEDTRACKER_CLOUD__ = true;
            window.loadPrivacyModule = () => Promise.resolve(privacyModule);
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            window.fetch = vi.fn(async () => ({ ok: true, json: async () => [] }));
            await window.loadSettings();
        };

        it('reveals the section and renders the three transparency groups in cloud mode', async () => {
            allowConsoleNoise();
            const privacy = await import('../../../cloud/js/privacy.js');
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                // Server/mobile build: hidden.
                window.apiCall = vi.fn(async () => { throw new Error('offline'); });
                delete window.__MEDTRACKER_CLOUD__; // harness defaults to cloud; test the bot-first branch
                await window.loadSettings();
                expect(document.querySelector('.wg-settings-privacy').classList.contains('wg-settings-hidden')).toBe(true);

                await mountCloudWithPrivacy(window, privacy);

                expect(document.querySelector('.wg-settings-privacy').classList.contains('wg-settings-hidden')).toBe(false);
                const mount = document.getElementById('privacy-content');
                expect(mount.querySelectorAll('.wg-privacy-group').length).toBe(privacy.PRIVACY_CATEGORIES.length);
                expect(mount.querySelectorAll('.wg-privacy-item').length).toBe(privacy.PRIVACY_ITEMS.length);
                // The reassuring frame is present.
                expect(mount.textContent).toMatch(/encrypted on your device/i);

                // Kit S9 (bd med-ckm5.9): the Account list names the host, and
                // the content sits behind "What our server can see".
                expect(document.getElementById('settings-account-host').textContent).toBe(window.location.hostname);
                window.SettingsView.openSettingsPage('account');
                document.querySelector('[data-settings-open="operator"]').click();
                const top = Array.from(document.querySelectorAll('mt-modal.wg-page[id^="wg-page-"]')).pop();
                expect(top.querySelector('.wg-pagebar__title').textContent).toBe('What our server can see');
                expect(top.contains(mount)).toBe(true);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('does not break Settings if the transparency module fails to load', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.__MEDTRACKER_CLOUD__ = true;
                window.loadPrivacyModule = () => Promise.reject(new Error('load failed'));
                window.apiCall = vi.fn(async () => { throw new Error('offline'); });
                window.fetch = vi.fn(async () => ({ ok: true, json: async () => [] }));

                await window.loadSettings();

                // Section still revealed with its own description; other cloud
                // sections still bound.
                expect(document.querySelector('.wg-settings-privacy').classList.contains('wg-settings-hidden')).toBe(false);
                expect(document.getElementById('privacy-content').children.length).toBe(0);
                expect(document.querySelector('.wg-settings-cloud-devices').classList.contains('wg-settings-hidden')).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });
    });

    // med-d5t.8 — self-service account deletion. The security gate (fresh passkey,
    // stolen-session-can't-delete) is server-side; here we pin the UI flow:
    // reveal, typed-confirm gate, export-first, and that confirm drives the
    // cloud module's reauthAndDelete + redirect.
    describe('delete account flow', () => {
        const mountCloudWithDeleteModule = async (window, overrides = {}, sync = {}) => {
            // The sync engine the pre-wipe drain asks (bd med-kraa): drained, nothing pending.
            window.loadCloudSyncModule = () => Promise.resolve({
                requestDrain: vi.fn(async () => {}),
                getSyncStatus: vi.fn(async () => ({ pendingCount: 0, importPending: false })),
                ...sync,
            });
            const mod = {
                DELETE_CONFIRM_PHRASE: 'DELETE',
                reauthAndDelete: vi.fn(async () => {}),
                clearLocalVault: vi.fn(async () => {}),
                baseDomainURL: () => 'https://app.example/',
                ...overrides,
            };
            window.__MEDTRACKER_CLOUD__ = true;
            window.loadAccountDeleteModule = () => Promise.resolve(mod);
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            window.fetch = vi.fn(async () => ({ ok: true, json: async () => [] }));
            await window.loadSettings();
            return mod;
        };

        // Delete… opens the shared safeConfirm dialog (med-xso6.6: no bespoke
        // modal) — destructive, typed-confirm gated on the module's phrase.
        const openDeleteDialog = async (window, document) => {
            document.getElementById('delete-account-open').click();
            return vi.waitFor(() => {
                const dialog = document.querySelector('mt-modal.mt-confirm-modal');
                if (!dialog) throw new Error('no dialog open');
                return dialog;
            });
        };
        const typePhrase = (window, dialog, text) => {
            const input = dialog.querySelector('.mt-confirm-modal__input');
            input.value = text;
            input.dispatchEvent(new window.Event('input'));
        };
        const confirmDelete = async (window, document) => {
            const dialog = await openDeleteDialog(window, document);
            typePhrase(window, dialog, 'DELETE');
            dialog.querySelector('.mt-confirm-modal__confirm').click();
        };

        it('reveals the danger section only in cloud mode', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.apiCall = vi.fn(async () => { throw new Error('offline'); });
                delete window.__MEDTRACKER_CLOUD__; // harness defaults to cloud; test the bot-first branch
                await window.loadSettings();
                expect(document.querySelector('.wg-settings-danger').classList.contains('wg-settings-hidden')).toBe(true);

                await mountCloudWithDeleteModule(window);
                expect(document.querySelector('.wg-settings-danger').classList.contains('wg-settings-hidden')).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('opens the shared destructive dialog and keeps delete disabled until the exact phrase is typed', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const mod = await mountCloudWithDeleteModule(window);
                const dialog = await openDeleteDialog(window, document);

                const btn = dialog.querySelector('.mt-confirm-modal__confirm');
                expect(btn.classList.contains('wg-btn--danger')).toBe(true);
                expect(btn.disabled).toBe(true);

                // D1 (med-ckm5.5): danger tone, goes/stays facts, the
                // export-first link, "Type DELETE to confirm".
                expect(dialog.querySelector('.wg-dialog__icon:not(.wg-dialog__icon--warn)')).not.toBeNull();
                expect(dialog.querySelector('.mt-confirm-modal__label b').textContent).toBe('DELETE');
                expect([...dialog.querySelectorAll('.wg-dialog__facts li')].map((li) => li.classList.contains('is-gone'))).toEqual([true, true, false]);
                expect(dialog.querySelector('.mt-confirm-modal__link').textContent).toBe('Export a backup first');

                typePhrase(window, dialog, 'DEL');
                expect(btn.disabled).toBe(true);

                typePhrase(window, dialog, ' delete ');
                expect(btn.disabled).toBe(false);

                // Cancel closes just the dialog; nothing is deleted.
                dialog.querySelector('.mt-confirm-modal__cancel').click();
                expect(document.querySelector('mt-modal.mt-confirm-modal')).toBeNull();
                await Promise.resolve();
                expect(mod.clearLocalVault).not.toHaveBeenCalled();
                expect(mod.reauthAndDelete).not.toHaveBeenCalled();

                // Reopening after a cancel starts gated again.
                const again = await openDeleteDialog(window, document);
                expect(again.querySelector('.mt-confirm-modal__confirm').disabled).toBe(true);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // Kit S9 (bd med-ckm5.9): "Export a backup first" cancels the dialog
        // and opens Backup & import; nothing is deleted.
        it('the export-first link cancels the dialog and opens Backup & import', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const mod = await mountCloudWithDeleteModule(window);
                const dialog = await openDeleteDialog(window, document);
                dialog.querySelector('.mt-confirm-modal__link').click();
                await vi.waitFor(() => expect(Array.from(document.querySelectorAll('mt-modal.wg-page[id^="wg-page-"]')).pop()
                    ?.querySelector('.wg-pagebar__title').textContent).toBe('Backup & import'));
                expect(document.querySelector('mt-modal.mt-confirm-modal')).toBeNull();
                expect(mod.clearLocalVault).not.toHaveBeenCalled();
                expect(mod.reauthAndDelete).not.toHaveBeenCalled();
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('confirming runs reauthAndDelete, clears local state, and navigates to the base domain', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                // jsdom does not implement navigation, so pin the intent: after
                // the delete, the code consults baseDomainURL to leave the
                // now-deleted subdomain.
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                const mod = await mountCloudWithDeleteModule(window, { baseDomainURL });
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(mod.reauthAndDelete).toHaveBeenCalled());
                expect(mod.clearLocalVault).toHaveBeenCalled();
                await vi.waitFor(() => expect(baseDomainURL).toHaveBeenCalled());
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // bd med-o7zq.33: inside the iOS app the base-domain page is a dead
        // end, so a finished delete hands back to the shell's own first-run.
        it('in the iOS app, a finished delete leaves the account instead of navigating', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.LocalNotifications = { ...(window.LocalNotifications || {}), __native: { platform: 'ios' } };
                const leaveAccount = vi.fn(async () => {});
                window.CloudVault = { ...(window.CloudVault || {}), leaveAccount };
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                const mod = await mountCloudWithDeleteModule(window, { baseDomainURL });
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(leaveAccount).toHaveBeenCalledTimes(1));
                // No { then: 'local' }: a delete lands on the native first-run (bd med-o7zq.34).
                expect(leaveAccount.mock.calls[0][0]).toBeUndefined();
                expect(mod.clearLocalVault).toHaveBeenCalledTimes(2);
                expect(baseDomainURL).not.toHaveBeenCalled();
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('in an iOS shell without account.leave, a finished delete falls back to the redirect', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.LocalNotifications = { ...(window.LocalNotifications || {}), __native: { platform: 'ios' } };
                const leaveAccount = vi.fn(async () => { throw new Error('unsupported: account.leave'); });
                window.CloudVault = { ...(window.CloudVault || {}), leaveAccount };
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                await mountCloudWithDeleteModule(window, { baseDomainURL });
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(baseDomainURL).toHaveBeenCalled());
                expect(leaveAccount).toHaveBeenCalledTimes(1);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('on the web, a finished delete never calls leaveAccount', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const leaveAccount = vi.fn(async () => {});
                window.CloudVault = { ...(window.CloudVault || {}), leaveAccount };
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                await mountCloudWithDeleteModule(window, { baseDomainURL });
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(baseDomainURL).toHaveBeenCalled());
                expect(leaveAccount).not.toHaveBeenCalled();
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // bd med-nt9p.32.15: the Android shell leaves the account the same way;
        // a shell older than account.leave (Play 0.1.170) rejects and keeps today's redirect.
        it('in the Android app, a finished delete leaves the account instead of navigating', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.LocalNotifications = { ...(window.LocalNotifications || {}), __native: { platform: 'android' } };
                const leaveAccount = vi.fn(async () => {});
                window.CloudVault = { ...(window.CloudVault || {}), leaveAccount };
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                await mountCloudWithDeleteModule(window, { baseDomainURL });
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(leaveAccount).toHaveBeenCalledTimes(1));
                expect(leaveAccount.mock.calls[0][0]).toBeUndefined();
                expect(baseDomainURL).not.toHaveBeenCalled();
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('in an Android shell without account.leave, a finished delete falls back to the redirect', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.LocalNotifications = { ...(window.LocalNotifications || {}), __native: { platform: 'android' } };
                const leaveAccount = vi.fn(async () => { throw new Error('unsupported: account.leave'); });
                window.CloudVault = { ...(window.CloudVault || {}), leaveAccount };
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                await mountCloudWithDeleteModule(window, { baseDomainURL });
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(baseDomainURL).toHaveBeenCalled());
                expect(leaveAccount).toHaveBeenCalledTimes(1);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // bd med-kraa: the pre-wipe deletes the outbound queue, so a cancelled
        // passkey would lose entries the server lacks. Drain first; if any
        // remain, one in-page choice (Miles, Zulip 22739/22767): Export backup /
        // Continue / Cancel — a warning, never a refusal, and only Continue wipes.
        const UNSYNCED_COPY = "Some entries haven't synced yet. Connect and try again, or export a backup first. If you continue and then cancel the passkey step, they're gone.";
        const LOCAL_ONLY_COPY = "Some entries exist only on this device and can't sync. If you continue and then cancel the passkey step, they're gone. Export a backup first?";
        const status = (s) => ({ getSyncStatus: vi.fn(async () => ({ pendingCount: 0, importPending: false, importRejected: false, ...s })) });
        const lossChoice = async (window, document, sync) => {
            const mod = await mountCloudWithDeleteModule(window, {}, sync);
            await confirmDelete(window, document);
            const dialog = await vi.waitFor(() => {
                const d = document.querySelector('mt-modal.mt-confirm-modal');
                if (!d?.querySelector('.mt-confirm-modal__choice')) throw new Error('no choice dialog');
                return d;
            });
            expect(mod.clearLocalVault).not.toHaveBeenCalled();
            expect(mod.reauthAndDelete).not.toHaveBeenCalled();
            const pick = (label) => [...dialog.querySelectorAll('.mt-confirm-modal__choice')].find((b) => b.textContent === label).click();
            return { mod, dialog, pick };
        };

        it.each([
            ['entries waiting to sync', status({ pendingCount: 2 }), UNSYNCED_COPY],
            ['an import the server refused for good', status({ importRejected: true }), LOCAL_ONLY_COPY],
            ['an entry waiting behind the pause such an import caused', status({ pendingCount: 1, importRejected: true, restoreBlocked: true }), LOCAL_ONLY_COPY],
        ])('%s: the choice offers Export backup / Continue / Cancel; Continue proceeds in the current order', async (_name, sync, copy) => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const { mod, dialog, pick } = await lossChoice(window, document, sync);
                expect(dialog.textContent).toContain(copy);
                expect([...dialog.querySelectorAll('.mt-confirm-modal__choice')].map((b) => b.textContent)).toEqual(['Export backup', 'Continue']);
                expect(dialog.querySelector('.mt-confirm-modal__cancel').textContent).toBe('Cancel');
                pick('Continue');
                await vi.waitFor(() => expect(mod.reauthAndDelete).toHaveBeenCalledTimes(1));
                expect(mod.clearLocalVault).toHaveBeenCalledTimes(2);
                expect(mod.clearLocalVault.mock.invocationCallOrder[0]).toBeLessThan(mod.reauthAndDelete.mock.invocationCallOrder[0]);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it.each([
            ['entries waiting to sync', status({ pendingCount: 2 })],
            ['an import the server refused for good', status({ importRejected: true })],
        ])('%s: Export backup opens Backup & import and wipes nothing', async (_name, sync) => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const { mod, pick } = await lossChoice(window, document, sync);
                pick('Export backup');
                await vi.waitFor(() => expect(Array.from(document.querySelectorAll('mt-modal.wg-page[id^="wg-page-"]')).pop()
                    ?.querySelector('.wg-pagebar__title').textContent).toBe('Backup & import'));
                expect(mod.clearLocalVault).not.toHaveBeenCalled();
                expect(mod.reauthAndDelete).not.toHaveBeenCalled();
                expect(document.getElementById('delete-account-open').disabled).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it.each([
            ['entries waiting to sync', status({ pendingCount: 2 })],
            ['an import the server refused for good', status({ importRejected: true })],
        ])('%s: Cancel wipes and deletes nothing', async (_name, sync) => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const { mod, dialog } = await lossChoice(window, document, sync);
                dialog.querySelector('.mt-confirm-modal__cancel').click();
                await vi.waitFor(() => expect(document.getElementById('delete-account-open').disabled).toBe(false));
                expect(document.querySelector('mt-modal.mt-confirm-modal')).toBeNull();
                expect(mod.clearLocalVault).not.toHaveBeenCalled();
                expect(mod.reauthAndDelete).not.toHaveBeenCalled();
                expect(document.getElementById('delete-account-error').textContent).toBe('');
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // Every state the server may lack, or that can't be checked, gets the
        // unsynced warning — never a silent wipe, never a dead end.
        it.each([
            ['a drain that throws', { requestDrain: vi.fn(async () => { throw new Error('offline'); }) }],
            ['an unreadable sync status', { getSyncStatus: vi.fn(async () => { throw new Error('idb'); }) }],
            ['a full-vault import still waiting to upload', status({ importPending: true })],
            ['a queued edit beside a rejected import', status({ pendingCount: 1, importRejected: true })],
            // Precedence: an older tab never clears importRejected, so a stale
            // flag must not relabel an import that is still waiting to upload.
            ['an import waiting beside a (stale) rejected flag', status({ importPending: true, importRejected: true })],
        ])('%s shows the unsynced warning first', async (_name, sync) => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const { dialog } = await lossChoice(window, document, sync);
                expect(dialog.textContent).toContain(UNSYNCED_COPY);
                expect(dialog.textContent).not.toContain('exist only on this device');
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it.each([
            ['a drain', { requestDrain: vi.fn(() => new Promise(() => {})) }], // offline: never settles
            ['a status read', { getSyncStatus: vi.fn(() => new Promise(() => {})) }], // blocked IndexedDB
        ])('%s still running after 15 s shows the unsynced warning', async (_name, sync) => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const mod = await mountCloudWithDeleteModule(window, {}, sync);
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                await confirmDelete(window, document);
                await vi.advanceTimersByTimeAsync(15000);
                vi.useRealTimers();
                await vi.waitFor(() => expect(document.querySelector('mt-modal.mt-confirm-modal')?.textContent).toContain(UNSYNCED_COPY));
                expect(mod.clearLocalVault).not.toHaveBeenCalled();
                expect(mod.reauthAndDelete).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('with nothing pending, the drain runs before the pre-wipe and the order is unchanged', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const order = [];
                const mod = await mountCloudWithDeleteModule(window, {
                    clearLocalVault: vi.fn(async () => { order.push('wipe'); }),
                    reauthAndDelete: vi.fn(async () => { order.push('reauthAndDelete'); }),
                }, {
                    requestDrain: vi.fn(async () => { order.push('drain'); }),
                    getSyncStatus: vi.fn(async () => { order.push('status'); return { pendingCount: 0, importPending: false }; }),
                });
                await vi.waitFor(() => expect(order).toContain('status')); // the vault card's read on open
                order.length = 0;
                await confirmDelete(window, document);

                await vi.waitFor(() => expect(order).toEqual(['drain', 'status', 'wipe', 'reauthAndDelete', 'wipe']));
                expect(mod.clearLocalVault).toHaveBeenCalledTimes(2);
                expect(document.getElementById('delete-account-error').textContent).toBe('');
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('a failed delete shows an error and does not redirect', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const before = window.location.href;
                const mod = await mountCloudWithDeleteModule(window, {
                    reauthAndDelete: vi.fn(async () => { throw new Error('Passkey verification was cancelled.'); }),
                });
                await confirmDelete(window, document);

                await vi.waitFor(() => {
                    expect(document.getElementById('delete-account-error').textContent).toMatch(/cancelled/i);
                });
                // The pre-delete wipe already ran (safe: the account is intact
                // and the cloud copy re-syncs), but the post-delete wipe and
                // navigation must not.
                expect(mod.clearLocalVault).toHaveBeenCalledTimes(1);
                expect(window.location.href).toBe(before);
                // The user can try again.
                expect(document.getElementById('delete-account-open').disabled).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // med-yor.3 — clearLocalVault now throws on unverified local erasure
        // (e.g. the IDB delete was blocked). The server account is already
        // gone at that point, so the UI must NOT navigate, and the message
        // must be honest about the account being deleted server-side AND warn
        // that this tab is the last thing able to finish the wipe (the deleted
        // subdomain serves 404s — a reload strands the data forever).
        it('a failed local wipe after server delete shows an honest error and does not redirect', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const before = window.location.href;
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                const mod = await mountCloudWithDeleteModule(window, {
                    baseDomainURL,
                    // Pre-delete wipe succeeds; the post-delete wipe blocks.
                    clearLocalVault: vi.fn()
                        .mockResolvedValueOnce(undefined)
                        .mockRejectedValue(new Error('Close other open tabs of this app and try again.')),
                });
                await confirmDelete(window, document);

                await vi.waitFor(() => {
                    const text = document.getElementById('delete-account-error').textContent;
                    expect(text).toMatch(/account was deleted/i);
                    expect(text).toMatch(/close other open tabs/i);
                    expect(text).toMatch(/keep this tab open/i);
                });
                // The retry instruction reads as an error (kit .wg-error, danger token).
                expect(document.getElementById('delete-account-error').classList.contains('wg-error')).toBe(true);
                expect(mod.reauthAndDelete).toHaveBeenCalled();
                expect(baseDomainURL).not.toHaveBeenCalled();
                expect(window.location.href).toBe(before);
                expect(document.getElementById('delete-account-open').disabled).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // The advertised recovery ("close other tabs and try again") must
        // actually work: the account is already gone server-side, so the retry
        // click must NOT re-run the re-auth ceremony (it would 401 against the
        // deleted account) nor ask for the phrase again — it retries only the
        // local wipe, then navigates.
        it('retrying after a blocked post-delete wipe skips the dialog and re-auth and completes the wipe', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                // Pre-delete wipe ok, post-delete wipe blocked, retry ok.
                const clearLocalVault = vi.fn()
                    .mockResolvedValueOnce(undefined)
                    .mockRejectedValueOnce(new Error('Close other open tabs of this app and try again.'))
                    .mockResolvedValueOnce(undefined);
                const mod = await mountCloudWithDeleteModule(window, { baseDomainURL, clearLocalVault });
                await confirmDelete(window, document);
                const openBtn = document.getElementById('delete-account-open');
                await vi.waitFor(() => expect(document.getElementById('delete-account-error').textContent).toMatch(/account was deleted/i));
                await vi.waitFor(() => expect(openBtn.disabled).toBe(false));

                openBtn.click();
                await vi.waitFor(() => expect(baseDomainURL).toHaveBeenCalled());
                expect(document.querySelector('mt-modal.mt-confirm-modal')).toBeNull();
                expect(mod.clearLocalVault).toHaveBeenCalledTimes(3);
                expect(mod.reauthAndDelete).toHaveBeenCalledTimes(1);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // The wipe also runs BEFORE the server delete: a blocked wipe must
        // fail while the account still exists (no reauth, no delete, no
        // navigation), so abandoning the flow at that point can never strand
        // plaintext data on a dead origin. Retrying runs the full flow.
        it('a blocked pre-delete wipe fails before re-auth and is fully retryable', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const before = window.location.href;
                const baseDomainURL = vi.fn(() => 'https://app.example/');
                const clearLocalVault = vi.fn()
                    .mockRejectedValueOnce(new Error('Close other open tabs of this app and try again.'))
                    .mockResolvedValue(undefined);
                const mod = await mountCloudWithDeleteModule(window, { baseDomainURL, clearLocalVault });
                await confirmDelete(window, document);

                await vi.waitFor(() => {
                    const text = document.getElementById('delete-account-error').textContent;
                    expect(text).toMatch(/close other open tabs/i);
                    // The account is NOT deleted yet — no misleading prefix.
                    expect(text).not.toMatch(/account was deleted/i);
                });
                expect(mod.reauthAndDelete).not.toHaveBeenCalled();
                expect(window.location.href).toBe(before);

                // The account still exists, so the retry asks for the phrase again.
                await confirmDelete(window, document);
                await vi.waitFor(() => expect(baseDomainURL).toHaveBeenCalled());
                expect(mod.reauthAndDelete).toHaveBeenCalledTimes(1);
                // Retry pre-wipe + post-delete wipe, after the first blocked one.
                expect(mod.clearLocalVault).toHaveBeenCalledTimes(3);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });
    });

    // bd med-o7zq.32: the iOS app's account offers the way back to the
    // native first-run from Settings -> Account (not from the account's own
    // onboarding). Nothing is deleted on the server.
    describe('use this iPhone without an account', () => {
        const mount = async (window, { platform = 'ios', leave = true, call, copy } = {}) => {
            if (platform) window.LocalNotifications = { ...(window.LocalNotifications || {}), __native: { platform, call }, ...(copy ? { copy } : {}) };
            const leaveAccount = vi.fn(async () => {});
            window.CloudVault = { ...(window.CloudVault || {}), leaveAccount: leave ? leaveAccount : undefined };
            window.__MEDTRACKER_CLOUD__ = true;
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            window.fetch = vi.fn(async () => ({ ok: true, json: async () => [] }));
            await window.loadSettings();
            return leaveAccount;
        };
        const hidden = (document) => document.querySelector('.wg-settings-leave-account').classList.contains('wg-settings-hidden');

        it('shows only in an app shell with leaveAccount (Android: no shell.ops answer)', async () => {
            allowConsoleNoise();
            for (const opts of [{ platform: null }, { platform: 'android' }, { leave: false }]) {
                const { window, document, cleanup } = loadFrontendEnv();
                try {
                    await mount(window, opts);
                    expect(hidden(document)).toBe(true);
                } finally {
                    delete window.__MEDTRACKER_CLOUD__;
                    cleanup();
                }
            }
        });

        // bd med-y7b4.2: signed in only — the shell in local mode has no account to leave.
        it('stays hidden in local mode, even in an app shell with leaveAccount', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                document.documentElement.classList.add('wg-local-vault');
                window.LocalNotifications = { ...(window.LocalNotifications || {}), __native: { platform: 'ios', call: vi.fn(async () => null) } };
                window.CloudVault = { ...(window.CloudVault || {}), leaveAccount: vi.fn(async () => {}) };
                window.__MEDTRACKER_CLOUD__ = true;
                window.apiCall = vi.fn(async () => null);
                window.apiCallDirect = vi.fn(async () => null);
                window.fetch = vi.fn(async () => ({ ok: true, json: async () => [] }));
                // The local-mode binders need a shell this harness lacks; only the row matters here.
                await window.loadSettings().catch(() => {});
                expect(hidden(document)).toBe(true);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // bd med-nt9p.32.15: on Android the row waits for the shell to list
        // account.leave (shell.ops); Play 0.1.170 rejects the probe and sees nothing new.
        it('on Android stays hidden unless shell.ops lists account.leave', async () => {
            allowConsoleNoise();
            for (const call of [
                vi.fn(async () => { throw new Error('unsupported: shell.ops'); }),
                vi.fn(async () => ['ping', 'shell.ops', 'notifications.schedule']),
            ]) {
                const { window, document, cleanup } = loadFrontendEnv();
                try {
                    await mount(window, { platform: 'android', call });
                    await vi.waitFor(() => expect(call).toHaveBeenCalledWith('shell.ops'));
                    await new Promise((r) => setTimeout(r, 0));
                    expect(hidden(document)).toBe(true);
                } finally {
                    delete window.__MEDTRACKER_CLOUD__;
                    cleanup();
                }
            }
        });

        it('on Android with account.leave, shows the phone row and leaves for local mode', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const call = vi.fn(async () => ['ping', 'shell.ops', 'account.leave']);
                const leaveAccount = await mount(window, { platform: 'android', call, copy: { device: 'phone' } });
                await vi.waitFor(() => expect(hidden(document)).toBe(false));
                expect(call).toHaveBeenCalledTimes(1);
                expect(document.getElementById('settings-leave-account-btn').textContent).toMatch(/Use this phone without an account/);

                document.getElementById('settings-leave-account-btn').click();
                const dialog = await vi.waitFor(() => {
                    const d = document.querySelector('mt-modal.mt-confirm-modal');
                    if (!d) throw new Error('no dialog open');
                    return d;
                });
                expect(dialog.textContent).toMatch(/Use this phone without an account\?/);
                expect(dialog.textContent).not.toMatch(/iPhone/);
                dialog.querySelector('.mt-confirm-modal__confirm').click();
                await vi.waitFor(() => expect(leaveAccount).toHaveBeenCalledWith({ then: 'local' }));
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('confirms that nothing is deleted on the server, then leaves the account for local mode', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const leaveAccount = await mount(window);
                expect(hidden(document)).toBe(false);
                // SC1 (bd med-y7b4.2): slot ②, right under the vault card, and the only
                // entry — Account & privacy no longer has a Leave section.
                const btn = document.getElementById('settings-leave-account-btn');
                expect(btn.closest('[data-settings-slot]').dataset.settingsSlot).toBe('mode-actions');
                expect(btn.closest('.wg-settings-home')).not.toBeNull();
                expect(document.querySelector('[data-settings-page="account"]').textContent).not.toMatch(/without an account/);
                expect(document.querySelectorAll('#settings-leave-account-btn').length).toBe(1);

                btn.click();
                const dialog = await vi.waitFor(() => {
                    const d = document.querySelector('mt-modal.mt-confirm-modal');
                    if (!d) throw new Error('no dialog open');
                    return d;
                });
                // D1 (med-ckm5.5): the account staying on the server is a kept fact.
                const stays = [...dialog.querySelectorAll('.wg-dialog__facts li:not(.is-gone)')].map((li) => li.textContent);
                expect(stays).toContain(`Your account stays on ${window.location.hostname}`);
                // Kit S9: warn tile, and Leave is raised, not clay (nothing is destroyed).
                expect(dialog.querySelector('.wg-dialog__icon--warn')).not.toBeNull();
                expect(dialog.querySelector('.mt-confirm-modal__confirm').classList.contains('wg-btn--danger')).toBe(false);
                dialog.querySelector('.mt-confirm-modal__confirm').click();
                // bd med-o7zq.34: straight into local mode, not the native first-run.
                await vi.waitFor(() => expect(leaveAccount).toHaveBeenCalledWith({ then: 'local' }));
                expect(leaveAccount).toHaveBeenCalledTimes(1);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // A shell without account.leave rejects; the row shows leaveAccount's
        // own fallback message (iOS Settings → Switch account). A shell that
        // has the op but predates { then } ignores it and shows its first-run.
        it('a shell without account.leave shows the fallback message', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const leaveAccount = await mount(window);
                leaveAccount.mockRejectedValueOnce(new Error('Update Med Tracker, or open iOS Settings → Med Tracker → Switch account, then choose Only on this device.'));
                const btn = document.getElementById('settings-leave-account-btn');
                btn.click();
                const confirm = await vi.waitFor(() => {
                    const d = document.querySelector('mt-modal.mt-confirm-modal');
                    if (!d) throw new Error('no dialog open');
                    return d;
                });
                confirm.querySelector('.mt-confirm-modal__confirm').click();
                await vi.waitFor(() => expect(document.body.textContent).toMatch(/Switch account, then choose Only on this device/));
                expect(leaveAccount).toHaveBeenCalledWith({ then: 'local' });
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('cancelling the confirm stays in the account', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                const leaveAccount = await mount(window);
                const btn = document.getElementById('settings-leave-account-btn');
                btn.click();
                const dialog = await vi.waitFor(() => {
                    const d = document.querySelector('mt-modal.mt-confirm-modal');
                    if (!d) throw new Error('no dialog open');
                    return d;
                });
                dialog.querySelector('.mt-confirm-modal__cancel').click();
                await vi.waitFor(() => expect(btn.disabled).toBe(false));
                expect(leaveAccount).not.toHaveBeenCalled();
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });
        // bd med-o7zq.36: a shell listing leave.stash gets a copy of the vault
        // before the leave; an older shell leaves without one.
        describe('carries the records (leave.stash)', () => {
            const dialogMatching = (document, re) => vi.waitFor(() => {
                const d = [...document.querySelectorAll('mt-modal.mt-confirm-modal')].find((m) => re.test(m.textContent));
                if (!d) throw new Error(`no dialog matching ${re}`);
                return d;
            });
            // ops: shell.ops answer (an Error rejects); stash: leave.stash outcome.
            const setup = async (window, platform, { ops = ['shell.ops', 'account.leave', 'leave.stash'], stash, exportAll } = {}) => {
                const order = [];
                const call = vi.fn(async (op, args) => {
                    if (op === 'shell.ops') { if (ops instanceof Error) throw ops; return ops; }
                    if (op === 'leave.stash') { order.push(['leave.stash', args]); if (stash) throw stash; return null; }
                    throw new Error(`unsupported: ${op}`);
                });
                const leaveAccount = await mount(window, { platform, call, copy: { device: platform === 'ios' ? 'iPhone' : 'phone' } });
                leaveAccount.mockImplementation(async (opts) => { order.push(['leaveAccount', opts]); });
                window.CloudVault.exportAll = vi.fn(async (opts) => {
                    order.push(['exportAll', opts]);
                    if (exportAll) throw exportAll;
                    return { format: 'vault', records: [] };
                });
                return { call, leaveAccount, order };
            };
            const run = async (platform, opts, body) => {
                allowConsoleNoise();
                const { window, document, cleanup } = loadFrontendEnv();
                try {
                    const env = await setup(window, platform, opts);
                    await vi.waitFor(() => expect(hidden(document)).toBe(false));
                    const btn = document.getElementById('settings-leave-account-btn');
                    btn.click();
                    await body({ window, document, btn, ...env });
                } finally {
                    delete window.__MEDTRACKER_CLOUD__;
                    cleanup();
                }
            };

            for (const platform of ['ios', 'android']) {
                describe(platform, () => {
                    it('op listed: exportAll, then leave.stash({vault}), then leaveAccount', () => run(platform, {}, async ({ document, order }) => {
                        const dialog = await dialogMatching(document, /without an account\?/);
                        // D1 (med-ckm5.5): warn tone, goes/stays facts, Leave.
                        expect(dialog.querySelector('.wg-dialog__icon--warn')).not.toBeNull();
                        const facts = [...dialog.querySelectorAll('.wg-dialog__facts li')];
                        expect(facts.map((li) => li.classList.contains('is-gone'))).toEqual([false, false, true]);
                        expect(facts[0].textContent).toMatch(/A copy of your records stays on this /);
                        expect(facts[1].textContent).toMatch(/Your account stays on /);
                        expect(dialog.querySelector('.mt-confirm-modal__confirm').textContent).toBe('Leave');
                        dialog.querySelector('.mt-confirm-modal__confirm').click();
                        await vi.waitFor(() => expect(order).toHaveLength(3));
                        expect(order).toEqual([
                            ['exportAll', { includeSecrets: true }],
                            ['leave.stash', { vault: { format: 'vault', records: [] } }],
                            ['leaveAccount', { then: 'local' }],
                        ]);
                    }));

                    for (const [name, ops] of [['op absent', ['shell.ops', 'account.leave']], ['shell.ops rejects', new Error('unsupported: shell.ops')]]) {
                        if (platform === 'android' && ops instanceof Error) continue; // Android hides the row without shell.ops
                        it(`${name}: leaves without exporting`, () => run(platform, { ops }, async ({ window, document, leaveAccount, call }) => {
                            const dialog = await dialogMatching(document, /without an account\?/);
                            expect(dialog.querySelector('.wg-dialog__facts li.is-gone').textContent).toMatch(/starts empty: restore a backup file to bring your records/);
                            dialog.querySelector('.mt-confirm-modal__confirm').click();
                            await vi.waitFor(() => expect(leaveAccount).toHaveBeenCalledWith({ then: 'local' }));
                            expect(window.CloudVault.exportAll).not.toHaveBeenCalled();
                            expect(call).not.toHaveBeenCalledWith('leave.stash', expect.anything());
                        }));
                    }

                    for (const [name, opts] of [['leave.stash rejects', { stash: new Error('too large') }], ['exportAll throws', { exportAll: new Error('too large') }]]) {
                        it(`${name}: Cancel on the second dialog stays`, () => run(platform, opts, async ({ document, btn, leaveAccount }) => {
                            (await dialogMatching(document, /without an account\?/)).querySelector('.mt-confirm-modal__confirm').click();
                            const second = await dialogMatching(document, /could not be carried over/);
                            expect(second.textContent).toMatch(/\(too large\)/);
                            second.querySelector('.mt-confirm-modal__cancel').click();
                            await vi.waitFor(() => expect(btn.disabled).toBe(false));
                            expect(leaveAccount).not.toHaveBeenCalled();
                        }));
                        it(`${name}: Continue on the second dialog leaves`, () => run(platform, opts, async ({ document, leaveAccount }) => {
                            (await dialogMatching(document, /without an account\?/)).querySelector('.mt-confirm-modal__confirm').click();
                            const second = await dialogMatching(document, /could not be carried over/);
                            second.querySelector('.mt-confirm-modal__confirm').click();
                            await vi.waitFor(() => expect(leaveAccount).toHaveBeenCalledWith({ then: 'local' }));
                        }));
                    }
                });
            }
        });
    });

    // med-4pz.4 — nudge a single-device account to add a second one, so a lost
    // or broken phone doesn't lock the user out of their vault.
    describe('second-device nudge', () => {
        // The nudge fetches /api/devices via raw fetch (a real server route, not
        // the domain shim). Returns an N-device list.
        const withDevices = (window, n) => {
            window.fetch = vi.fn(async () => ({
                ok: true,
                json: async () => Array.from({ length: n }, (_, i) => ({ credential_id: `cred-${i}`, created_at: '2026-07-01T00:00:00Z' })),
            }));
        };

        const mountCloud = async (window) => {
            window.__MEDTRACKER_CLOUD__ = true;
            window.MedTrackerCloud = { ctx: { accountId: 'acct-1' } };
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            await window.loadSettings();
        };

        it('shows the nudge when the account has exactly one device', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.localStorage.clear();
                withDevices(window, 1);
                await mountCloud(window);

                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(false);
                // The nudge sits on the Devices page right above its one
                // primary, "Add a device" (kit S4) — it carries no second one.
                expect(document.getElementById('second-device-nudge').querySelector('a, .wg-btn--primary')).toBeNull();
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('hides the nudge once a second device exists — it self-retires', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.localStorage.clear();
                withDevices(window, 2);
                await mountCloud(window);

                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(true);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('stays hidden on a failed device fetch rather than nagging on incomplete info', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.localStorage.clear();
                window.fetch = vi.fn(async () => { throw new Error('offline'); });
                await mountCloud(window);

                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(true);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        // med-0ol.6 — loadSettings() re-runs on every tab repaint, and a cloud
        // write repaints the open tab. A bulk .nxk import fires hundreds of
        // writes, so an un-memoized /api/devices fetch here fanned a single
        // import out into thousands of requests. The count is memoized for the
        // page's lifetime, so a repaint storm can't multiply the fetch.
        it('memoizes the device fetch so a repaint storm cannot fan out into many /api/devices requests', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.localStorage.clear();
                withDevices(window, 1);
                await mountCloud(window);
                // Simulate the import's repeated repaints re-running loadSettings.
                for (let i = 0; i < 25; i++) await window.loadSettings();

                const deviceCalls = window.fetch.mock.calls.filter(([u]) => String(u) === '/api/devices');
                expect(deviceCalls.length).toBe(1);
                // The nudge still resolved correctly off that single fetch.
                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });

        it('dismiss hides it and keeps it hidden on the next mount, per account', async () => {
            allowConsoleNoise();
            const { window, document, cleanup } = loadFrontendEnv();
            try {
                window.localStorage.clear();
                withDevices(window, 1);
                await mountCloud(window);
                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(false);

                document.getElementById('second-device-nudge-dismiss').click();
                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(true);

                // Re-mount, still single-device: dismissal persists.
                await window.loadSettings();
                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(true);

                // A different account has not dismissed it.
                window.MedTrackerCloud = { ctx: { accountId: 'acct-2' } };
                await window.loadSettings();
                expect(document.getElementById('second-device-nudge').classList.contains('wg-settings-hidden')).toBe(false);
            } finally {
                delete window.__MEDTRACKER_CLOUD__;
                cleanup();
            }
        });
    });
});

// Cloud-only "Invite a friend" row (plan 20260707-user-mintable-invites, Task 4).
// settings.js reaches the QR generator through the bare global loadQrcodeModule(),
// so the test overrides window.loadQrcodeModule instead of making jsdom resolve
// a real import('/vendor/qrcode.mjs') — same seam as the cloud push modules.
describe('Settings → Invite a friend (cloud mode)', () => {
    const CLAIM_URL = 'https://sunny-vole-abc123.cloud.example/#claim=deadbeef';

    function enterCloudMode(window) {
        window.__MEDTRACKER_CLOUD__ = true;
        window.apiCall = vi.fn(async () => { throw new Error('offline'); });
        window.loadCloudPushModule = () => Promise.resolve({
            subscribe: vi.fn(), unsubscribe: vi.fn(), getSubscription: vi.fn().mockResolvedValue(null)
        });
        window.loadCloudRemindersModule = () => Promise.resolve({ sendTestPush: vi.fn() });
        window.loadQrcodeModule = () => Promise.resolve({
            qrcode: () => ({ addData() {}, make() {}, createSvgTag: () => '<svg data-qr="1"></svg>' })
        });
        window.SyncManager = { showToast: vi.fn() };
    }

    it('hides the invite row outside cloud mode', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        delete window.__MEDTRACKER_CLOUD__; // harness defaults to cloud; test outside-cloud behavior
        try {
            window.apiCall = vi.fn(async () => { throw new Error('offline'); });
            await window.loadSettings();
            expect(document.querySelector('.wg-settings-cloud-invite').classList.contains('wg-settings-hidden')).toBe(true);
        } finally {
            cleanup();
        }
    });

    it('mints an invite and shows the claim URL + QR in the modal', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            enterCloudMode(window);
            window.fetch = vi.fn().mockResolvedValue({
                ok: true, status: 200, json: async () => ({ claim_url: CLAIM_URL })
            });

            await window.loadSettings();
            expect(document.querySelector('.wg-settings-cloud-invite').classList.contains('wg-settings-hidden')).toBe(false);

            await window.SettingsView.mintInvite();

            expect(window.fetch).toHaveBeenCalledWith('/api/invite', { method: 'POST' });
            expect(document.getElementById('invite-modal').classList.contains('hidden')).toBe(false);
            expect(document.getElementById('invite-claim-url').textContent).toBe(CLAIM_URL);
            expect(document.querySelector('#invite-qr svg[data-qr]')).not.toBeNull();
        } finally {
            delete window.__MEDTRACKER_CLOUD__;
            cleanup();
        }
    });

    // med-bu2y: the row is on the Settings home list, not buried in the
    // Devices page. med-nyjw: the sheet shares --z-modal with pushed pages, so
    // it must be the last modal in the DOM or it opens behind and the tap
    // looks dead.
    it('tapping the home row opens the sheet on top of every page', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            enterCloudMode(window);
            window.fetch = vi.fn().mockResolvedValue({
                ok: true, status: 200, json: async () => ({ claim_url: CLAIM_URL })
            });

            await window.loadSettings();
            const row = document.querySelector('.wg-settings-home #settings-invite-btn');
            expect(row).not.toBeNull();
            expect(row.classList.contains('wg-settings-hidden')).toBe(false);
            expect(document.querySelector('[data-settings-page="devices"] #settings-invite-btn')).toBeNull();
            // A pushed page is still up when the row is tapped.
            const page = window.SettingsView.openSettingsPage('devices');

            row.click();

            const modal = document.getElementById('invite-modal');
            await vi.waitFor(() => expect(modal.classList.contains('hidden')).toBe(false));
            expect(window.fetch).toHaveBeenCalledWith('/api/invite', { method: 'POST' });
            expect(document.getElementById('invite-claim-url').textContent).toBe(CLAIM_URL);
            expect(page.el.compareDocumentPosition(modal) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            const modals = Array.from(document.body.querySelectorAll(':scope > mt-modal'));
            expect(modals[modals.length - 1]).toBe(modal);
            expect(window.ModalManager._stack[window.ModalManager._stack.length - 1]).toBe('invite-modal');
            expect(row.disabled).toBe(false);
        } finally {
            delete window.__MEDTRACKER_CLOUD__;
            cleanup();
        }
    });

    it('shows an error toast when the server fails the mint', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            enterCloudMode(window);
            window.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

            await window.loadSettings();
            await window.SettingsView.mintInvite();

            expect(window.SyncManager.showToast).toHaveBeenCalledWith('Could not create an invite.', 'info');
            expect(document.getElementById('invite-modal').classList.contains('hidden')).toBe(true);
        } finally {
            delete window.__MEDTRACKER_CLOUD__;
            cleanup();
        }
    });

    it('shows the limit toast on 429 and leaves the modal closed', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            enterCloudMode(window);
            window.fetch = vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });

            await window.loadSettings();
            await window.SettingsView.mintInvite();

            expect(window.SyncManager.showToast).toHaveBeenCalledWith(
                expect.stringContaining('Monthly invite limit reached'), 'info'
            );
            expect(document.getElementById('invite-modal').classList.contains('hidden')).toBe(true);
        } finally {
            delete window.__MEDTRACKER_CLOUD__;
            cleanup();
        }
    });
});
