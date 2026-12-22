/**
 * Navigation v2 (bd med-xso6.12) — the booted app's tab bar + app-bar chrome.
 *
 * Boots the real index.html + bootstrap.js (tab bar mounted by bootstrap,
 * chrome driven by features/app-nav.js) and drives it through taps:
 *   - five tabs; bp / weight / health all light the Health tab;
 *   - the Health tab reopens the last segment (mt-health-segment);
 *   - the segment strip hides with ≤1 enabled section, the Health tab only
 *     when all three are off, and a feature toggle rebuilds without reload;
 *   - gear → Settings, Back returns to the origin tab; Journey is hidden and
 *     its section id lands on Today (bd med-8xw5);
 *   - the Meds badge counts every pending dose and clears once taken.
 */
import { describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv, createMockResponse } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { macrotask } from './helpers/settle.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const BOOTSTRAP_JS = path.join(REPO_ROOT, 'web/static/js/features/bootstrap.js');

const ALL_ON = Object.freeze({
    bp: true, weight: true, health: true, medication: true,
    food: true, workout: true, gamification: true,
});

async function until(predicate, rounds = 200) {
    for (let i = 0; i < rounds; i++) {
        if (predicate()) return;
        await macrotask();
    }
    throw new Error('until: condition never became true');
}

async function boot({ features = ALL_ON, savedTab = null, savedSegment = null, pageOrigin = null, url, realDeepLinks = false } = {}) {
    allowConsoleNoise();
    const env = loadFrontendEnv(url ? { url } : undefined);
    const { window } = env;
    vi.spyOn(window, 'fetch').mockImplementation(async (url) => {
        if (url === '/api/bootstrap') return createMockResponse({ json: { features } });
        return createMockResponse({ json: {} });
    });
    if (!realDeepLinks) window.handleDeepLinks = vi.fn();
    // Navigation is under test, not the section loaders: stub what switchTab
    // fans out to so no async render outlives the test's window.
    for (const loader of ['loadToday', 'loadFoodLogs', 'loadBPReadings', 'loadWeightLogs', 'switchHealthTab',
        'loadWorkouts', 'loadSettings', 'switchMedTab', 'loadTimeline', 'loadMeds', 'reloadCurrentTab',
        'showBPRecordModal']) {
        window[loader] = vi.fn();
    }
    window.Gamification = { load: vi.fn() };
    window.featureSettings = { ...features };
    if (savedTab) {
        window.localStorage.setItem('mt-active-tab', savedTab);
        window.localStorage.setItem('mt-active-tab-at', String(Date.now()));
    }
    if (savedSegment) window.localStorage.setItem('mt-health-segment', savedSegment);
    if (pageOrigin) window.localStorage.setItem('mt-page-origin', pageOrigin);
    window.eval(fs.readFileSync(BOOTSTRAP_JS, 'utf8'));
    await until(() => window.document.querySelector('.wg-tabbar') && window.AppStore.get('currentTab'));
    return env;
}

const tab = (document, id) => document.querySelector(`.wg-tabbar [data-nav-id="${id}"]`);
const lit = (document) => Array.from(document.querySelectorAll('.wg-tabbar .wg-tab[aria-current="page"]'))
    .map((b) => b.dataset.navId);
const activeView = (document) => document.querySelector('.view.active').id;

describe('Navigation v2 — tab bar', () => {
    it('mounts five tabs and lights Health for bp / weight / health', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            expect(Array.from(document.querySelectorAll('.wg-tabbar .wg-tab')).map((b) => b.dataset.navId))
                .toEqual(['today', 'food', 'meds', 'workouts', 'health-group']);
            expect(lit(document)).toEqual(['today']);
            for (const section of ['bp', 'weight', 'health']) {
                window.switchTab(section);
                expect(activeView(document)).toBe(`${section}-view`);
                expect(lit(document)).toEqual(['health-group']);
            }
        } finally { cleanup(); }
    });

    it('restores mt-active-tab=weight onto the Health tab with the Weight segment pressed', async () => {
        const { window, cleanup } = await boot({ savedTab: 'weight' });
        const { document } = window;
        try {
            await until(() => activeView(document) === 'weight-view');
            expect(lit(document)).toEqual(['health-group']);
            const strip = document.querySelector('#weight-view .wg-health-seg');
            expect(strip.hidden).toBe(false);
            expect(strip.querySelector('[data-health-seg="weight"]').getAttribute('aria-pressed')).toBe('true');
            expect(window.localStorage.getItem('mt-health-segment')).toBe('weight');
        } finally { cleanup(); }
    });

    it('the Health tab reopens the last segment the user was on', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'health-group').click();
            expect(activeView(document)).toBe('bp-view'); // no memory yet → first enabled
            document.querySelector('#bp-view [data-health-seg="health"]').click();
            expect(activeView(document)).toBe('health-view');
            tab(document, 'food').click();
            expect(activeView(document)).toBe('food-view');
            tab(document, 'health-group').click();
            expect(activeView(document)).toBe('health-view');
            expect(window.localStorage.getItem('mt-health-segment')).toBe('health');
        } finally { cleanup(); }
    });

    it('a remembered segment whose feature is off falls back to the first enabled one', async () => {
        const { window, cleanup } = await boot({
            features: { ...ALL_ON, bp: false }, savedSegment: 'bp',
        });
        const { document } = window;
        try {
            tab(document, 'health-group').click();
            expect(activeView(document)).toBe('weight-view');
        } finally { cleanup(); }
    });
});

describe('Navigation v2 — feature-driven hiding', () => {
    it('hides the segment strip with one Health section, the Health tab with none, and rebuilds on toggle', async () => {
        const { window, cleanup } = await boot({
            features: { ...ALL_ON, weight: false, health: false },
        });
        const { document } = window;
        try {
            window.switchTab('bp');
            expect(lit(document)).toEqual(['health-group']);
            expect(document.querySelector('#bp-view .wg-health-seg').hidden).toBe(true);

            // Settings toggles Weight on → rebuild, no reload: strip appears with BP + Weight.
            window.featureSettings.weight = true;
            window.rebuildCanonicalBottomNav();
            const strip = document.querySelector('#bp-view .wg-health-seg');
            expect(strip.hidden).toBe(false);
            expect(strip.querySelector('[data-health-seg="weight"]').hidden).toBe(false);
            expect(strip.querySelector('[data-health-seg="health"]').hidden).toBe(true);

            // All three off → the Health tab goes; the bar shrinks to four.
            window.featureSettings.bp = false;
            window.featureSettings.weight = false;
            window.switchTab('today');
            window.rebuildCanonicalBottomNav();
            expect(tab(document, 'health-group')).toBeNull();
            expect(document.querySelectorAll('.wg-tabbar .wg-tab').length).toBe(4);
        } finally { cleanup(); }
    });
});

describe('Navigation v2 — app-bar actions', () => {
    it('every top-level view has an app-bar title', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            for (const id of ['today', 'food', 'meds', 'workouts', 'bp', 'weight', 'health']) {
                const title = document.querySelector(`#${id}-view > .wg-appbar .wg-appbar__title`);
                expect(title, `${id} app bar`).not.toBeNull();
                expect(document.querySelector(`#${id}-view [data-nav-to="settings"]`), `${id} gear`).not.toBeNull();
            }
            expect(document.querySelector('#settings-view > .wg-pagebar [data-nav-back]'), 'settings back').not.toBeNull();
        } finally { cleanup(); }
    });

    it('gear opens Settings with no tab lit; Back returns to the origin tab, lit again', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            document.querySelector('#food-view [data-nav-to="settings"]').click();
            expect(activeView(document)).toBe('settings-view');
            expect(lit(document)).toEqual([]);
            document.querySelector('#settings-view [data-nav-back]').click();
            expect(activeView(document)).toBe('food-view');
            expect(lit(document)).toEqual(['food']);
        } finally { cleanup(); }
    });

    it('a restored Settings page lights no tab and Back returns to its origin', async () => {
        const { window, cleanup } = await boot({ savedTab: 'settings', pageOrigin: 'food' });
        const { document } = window;
        try {
            await until(() => activeView(document) === 'settings-view');
            expect(lit(document)).toEqual([]);
            document.querySelector('#settings-view [data-nav-back]').click();
            expect(activeView(document)).toBe('food-view');
        } finally { cleanup(); }
    });

});

// The Journey screen is hidden (bd med-8xw5): no route icon, no view, and the
// still-known `journey` section id always lands on Today — flags loaded or not.
describe('Navigation v2 — Journey hidden', () => {
    it('has no Journey route icon or view, and switchTab(journey) lands on Today with Goal Line on', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            expect(document.querySelector('[data-nav-to="journey"]')).toBeNull();
            expect(document.getElementById('journey-view')).toBeNull();
            tab(document, 'food').click();
            window.switchTab('journey');
            expect(activeView(document)).toBe('today-view');
            expect(lit(document)).toEqual(['today']);
            expect(window.localStorage.getItem('mt-active-tab')).toBe('today');
            expect(window.Gamification.load).not.toHaveBeenCalled();
        } finally { cleanup(); }
    });

    it('switchTab(journey) lands on Today before the feature flags load', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            window.featureSettingsLoaded = false;
            window.switchTab('journey');
            expect(activeView(document)).toBe('today-view');
        } finally { cleanup(); }
    });

    it('a saved mt-active-tab=journey restores to Today', async () => {
        const { window, cleanup } = await boot({ savedTab: 'journey', pageOrigin: 'food' });
        const { document } = window;
        try {
            expect(activeView(document)).toBe('today-view');
            expect(lit(document)).toEqual(['today']);
            expect(window.localStorage.getItem('mt-active-tab')).toBe('today');
        } finally { cleanup(); }
    });
});

describe('Navigation v2 — Meds badge', () => {
    // GET /api/doses as the domain answers it: status keeps only those states,
    // from defaults to the start of the ledger. `reads` logs every path.
    function serveDoses(window, getRows) {
        const reads = [];
        window.apiCall = vi.fn(async (url) => {
            if (!String(url).startsWith('/api/doses')) return null;
            reads.push(String(url));
            const p = new URL(String(url), 'https://x.test').searchParams;
            const from = Date.parse(p.get('from') || '') || -Infinity;
            const to = Date.parse(p.get('to') || '') || Infinity;
            const states = (p.get('status') || '').split(',').filter(Boolean);
            return getRows()
                .filter((r) => Date.parse(r.plannedAt) >= from && Date.parse(r.plannedAt) <= to)
                .filter((r) => !states.length || states.includes(r.state))
                .map((r) => ({ ...r }));
        });
        return reads;
    }
    // A history change re-counts. Re-sent until it lands: a read still in
    // flight (the boot's tab switch) is shared, so one event can answer stale.
    async function recount(window, predicate) {
        for (let i = 0; i < 20; i++) {
            window.dispatchEvent(new window.CustomEvent('datastore:changed', { detail: { changedTags: ['history'] } }));
            for (let j = 0; j < 10; j++) {
                if (predicate()) {
                    // Let the other re-sent refreshes finish: each reads twice
                    // and must not outlive the test's window.
                    for (let k = 0; k < 20; k++) await macrotask();
                    return;
                }
                await macrotask();
            }
        }
        throw new Error('recount: the badge never matched');
    }

    it('counts every pending (due or snoozed) dose and clears once they are taken', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            const now = Date.now();
            const iso = (offsetMin) => new Date(now + offsetMin * 60_000).toISOString();
            // Occurrence-projection rows (GET /api/doses): the projection owns
            // the pending rule, the badge only counts due + snoozed.
            let rows = [
                { occId: 1, medId: 1, plannedAt: iso(-300), state: 'due' },
                { occId: 2, medId: 1, plannedAt: iso(-10), state: 'due' },
                { occId: 3, medId: 2, plannedAt: iso(-20), state: 'snoozed', snoozedUntil: iso(30) },
                { occId: 5, medId: 3, plannedAt: iso(-60), state: 'taken', takenAt: iso(-55) },
            ];
            serveDoses(window, () => rows);
            const badge = () => tab(document, 'meds').querySelector('.wg-tab__badge');

            await recount(window, () => badge() && badge().textContent === '3');

            rows = rows.map((r) => ({ ...r, state: 'taken', takenAt: iso(0) }));
            await recount(window, () => badge() === null);
        } finally { cleanup(); }
    });

    // bd med-ry7b.4: the badge, the timeline focus card + "+N more pending",
    // the Schedule tab's pending buckets and the app-bar sub count one set:
    // GET /api/doses?status=due,snoozed&to=now, every day since the ledger start.
    it('a dose due 3 days ago + one snoozed today → 2, and the app-bar sub says so; taking the old one → 1', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            const now = Date.now();
            const iso = (offsetMin) => new Date(now + offsetMin * 60_000).toISOString();
            window.medications = [
                { id: 1, name: 'Lisinopril', archived: false },
                { id: 2, name: 'Metformin', archived: false },
                { id: 3, name: 'Old', archived: true },
            ];
            const rows = [
                { occId: 'old', medId: 1, plannedAt: iso(-3 * 24 * 60), state: 'due' },
                { occId: 'today', medId: 2, plannedAt: iso(-20), state: 'snoozed', snoozedUntil: iso(30) },
            ];
            const reads = serveDoses(window, () => rows);
            const badge = () => tab(document, 'meds').querySelector('.wg-tab__badge');
            const sub = () => document.querySelector('#meds-view [data-meds-sub]');

            await recount(window, () => badge() && badge().textContent === '2');
            expect(sub().hidden).toBe(false);
            expect(sub().textContent).toBe('2 active · 2 pending');
            // The one pending read: status=due,snoozed up to now, no window.
            expect(reads.length).toBeGreaterThan(0);
            reads.forEach((path) => {
                const p = new URL(path, 'https://x.test').searchParams;
                expect(p.get('status')).toBe('due,snoozed');
                expect(p.get('from')).toBeNull();
            });

            rows[0].state = 'taken';
            await recount(window, () => badge() && badge().textContent === '1');
            expect(sub().textContent).toBe('2 active · 1 pending');

            rows[1].state = 'taken';
            await recount(window, () => badge() === null);
            await recount(window, () => sub().textContent === '2 active · all taken');
        } finally { cleanup(); }
    });

    // bd med-3kua: nothing pending is not "all taken" while a dose is still
    // ahead today. serveDoses filters by status/from/to like GET /api/doses
    // (web/domain/medintake.js occurrences); an as-needed med projects no row.
    it('the sub says "all taken" only when no dose is pending or still ahead today', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            const now = new Date();
            const at = (days, h, m, s) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, h, m, s).toISOString();
            const laterToday = at(0, 23, 59, 59);
            window.medications = [{ id: 1, name: 'Lisinopril', archived: false }];
            let rows = [];
            serveDoses(window, () => rows);
            const sub = () => document.querySelector('#meds-view [data-meds-sub]').textContent;
            const shows = async (next, text) => {
                rows = next;
                await recount(window, () => sub() === text);
            };
            const dose = (state, plannedAt, extra) => ({ occId: state + plannedAt, medId: 1, plannedAt, state, ...extra });

            // A day without any dose (also: only as-needed meds).
            await shows([], '1 active · all taken');
            await shows([dose('due', at(-2, 8, 0, 0))], '1 active · 1 pending'); // overdue
            await shows([dose('upcoming', laterToday)], '1 active');
            await shows([dose('taken', at(0, 0, 0, 0)), dose('skipped', at(0, 0, 0, 1))], '1 active · all taken');
            await shows([dose('snoozed', at(0, 0, 0, 0), { snoozedUntil: laterToday })], '1 active · 1 pending');
            // Snoozed before its slot came: outside the pending read, still ahead.
            await shows([dose('snoozed', laterToday, { snoozedUntil: laterToday })], '1 active');
            await shows([dose('upcoming', at(1, 8, 0, 0))], '1 active · all taken'); // tomorrow's
        } finally { cleanup(); }
    });
});

// bd med-y7b4.3: AppBack.step() is the one back order — sheet → Settings
// sub-page → previous section → false at Today — for the chevron, browser
// Back, Esc and the shells' back op alike.
describe('AppBack.step — one back order', () => {
    const view = (document) => activeView(document).replace(/-view$/, '');
    const hidden = (document, id) => document.getElementById(id).classList.contains('hidden');

    it('1. a sheet closes first; the section stays', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            window.ModalManager.weight.open();
            expect(window.AppBack.step()).toBe(true);
            expect(hidden(document, 'weight-modal')).toBe(true);
            expect(view(document)).toBe('food');
        } finally { cleanup(); }
    });

    it('2. an open Settings sub-page closes before Settings is left', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            document.querySelector('#food-view [data-nav-to="settings"]').click();
            const page = window.SettingsView.openSettingsPage('integrations');
            expect(page).not.toBeNull();
            expect(window.AppBack.step()).toBe(true);
            expect(page.el.isConnected).toBe(false);
            expect(view(document)).toBe('settings');
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('food');
        } finally { cleanup(); }
    });

    it('3. sections walk back in the order this session visited them, ending at Today', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            tab(document, 'meds').click();
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('food');
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('today');
        } finally { cleanup(); }
    });

    it('3. Health segments are one stop: Back leaves the Health tab', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'health-group').click();
            expect(view(document)).toBe('bp');
            document.querySelector('#bp-view [data-health-seg="weight"]').click();
            expect(view(document)).toBe('weight');
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('today');
        } finally { cleanup(); }
    });

    it('3. a restored section with no trail returns to Today', async () => {
        const { window, cleanup } = await boot({ savedTab: 'food' });
        const { document } = window;
        try {
            await until(() => activeView(document) === 'food-view');
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('today');
        } finally { cleanup(); }
    });

    it('3. startup routing is not history: a restored section plus a deep link goes back to Today', async () => {
        const { window, cleanup } = await boot({ savedTab: 'food', url: 'https://example.test/?tab=workouts', realDeepLinks: true });
        const { document } = window;
        try {
            await until(() => activeView(document) === 'workouts-view');
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('today');
        } finally { cleanup(); }
    });

    it('3. the deferred ?start=bp_add route replaces the restored section too', async () => {
        const { window, cleanup } = await boot({ savedTab: 'food', url: 'https://example.test/?start=bp_add', realDeepLinks: true });
        const { document } = window;
        try {
            await until(() => activeView(document) === 'bp-view', 2000); // the route polls every 100 ms
            expect(window.AppBack.step()).toBe(true);
            expect(view(document)).toBe('today');
        } finally { cleanup(); }
    });

    it('4. Today with nothing open: false, nothing happens', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            const switchTab = vi.spyOn(window, 'switchTab');
            expect(window.AppBack.canStep()).toBe(false);
            expect(window.AppBack.step()).toBe(false);
            expect(view(document)).toBe('today');
            expect(switchTab).not.toHaveBeenCalled();
        } finally { cleanup(); }
    });

    it('browser Back (popstate) and Esc run the same step', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            tab(document, 'meds').click();
            const step = vi.spyOn(window.AppBack, 'step');
            window.dispatchEvent(new window.PopStateEvent('popstate'));
            expect(step).toHaveBeenCalledTimes(1);
            expect(view(document)).toBe('food');
            document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(step).toHaveBeenCalledTimes(2);
            expect(view(document)).toBe('today');
        } finally { cleanup(); }
    });

    it('browser Back over a sheet steps once: the sheet closes, the section stays', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            window.ModalManager.weight.open();
            await macrotask(); // modal-history pushes the sheet's entry
            const step = vi.spyOn(window.AppBack, 'step');
            window.dispatchEvent(new window.PopStateEvent('popstate'));
            expect(step).toHaveBeenCalledTimes(1);
            expect(hidden(document, 'weight-modal')).toBe(true);
            expect(view(document)).toBe('food');
        } finally { cleanup(); }
    });

    it('Esc in a field with nothing open stays on the section', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            tab(document, 'food').click();
            const input = document.createElement('input');
            document.getElementById('food-view').appendChild(input);
            input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            expect(view(document)).toBe('food');
        } finally { cleanup(); }
    });

    it('back.state: canStep goes to the shell whenever it changes', async () => {
        const { window, cleanup } = await boot();
        const { document } = window;
        try {
            const setState = vi.spyOn(window.NativeBack, 'setState');
            window.ModalManager.weight.open();
            await macrotask();
            window.ModalManager.weight.close();
            await macrotask();
            tab(document, 'food').click();
            tab(document, 'meds').click(); // still true: no new report
            expect(setState.mock.calls.map((c) => c[0])).toEqual([true, false, true]);
        } finally { cleanup(); }
    });

    it('back.state: a bfcache restore reports again even when unchanged; a plain pageshow does not', async () => {
        const { window, cleanup } = await boot();
        try {
            const setState = vi.spyOn(window.NativeBack, 'setState');
            const pageshow = (persisted) => (typeof window.PageTransitionEvent === 'function'
                ? new window.PageTransitionEvent('pageshow', { persisted })
                : Object.assign(new window.Event('pageshow'), { persisted }));
            window.dispatchEvent(pageshow(false));
            expect(setState).not.toHaveBeenCalled();
            window.dispatchEvent(pageshow(true));
            expect(setState.mock.calls.map((c) => c[0])).toEqual([false]);
        } finally { cleanup(); }
    });
});
