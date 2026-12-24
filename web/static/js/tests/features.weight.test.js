// Plan 2026-05-17 Task 5 — Optimistic write conversion for Weight save + delete.
//
// handleWeightSubmit + _deleteWeightApi must update the cached `weight`
// payload BEFORE the network round-trip resolves, then roll back on failure.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTapPause, loadFrontendEnv } from './helpers/frontend-harness.js';

function installApiCache(window, seed = {}) {
    const map = new Map(Object.entries(seed));
    window.MedTrackerDB = {
        ...(window.MedTrackerDB || {}),
        ApiCache: {
            async get(key) { return map.has(key) ? map.get(key) : null; },
            async set(key, value) { map.set(key, value); },
            async clear(key) { map.delete(key); },
            async keys(prefix) {
                const all = [...map.keys()];
                return typeof prefix === 'string' && prefix
                    ? all.filter((k) => k.startsWith(prefix))
                    : all;
            }
        },
        WeightStore: {
            getPending: async () => [],
            getRejected: async () => [],
            getAll: async () => [],
            confirmDelete: async () => undefined
        }
    };
    return map;
}

function deferred() {
    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
}

describe('features/weight.js — optimistic write conversion', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('handleWeightSubmit prepends the new log into the cached weight payload before the POST resolves', async () => {
        const { window, document } = env;
        const cache = installApiCache(window, {
            weight: {
                logsRes: [
                    { id: 5, weight: 80.0, measured_at: '2026-05-10T08:00:00.000Z' }
                ],
                goalRes: { target_weight: 75.0 }
            }
        });

        // The modal needs to be open + a unit selected so handleWeightSubmit
        // can read weightModalUnit from the form state.
        if (typeof window.showWeightRecordModal === 'function') {
            window.showWeightRecordModal();
        }
        document.getElementById('weight-datetime').value = '2026-05-17T08:00';
        document.getElementById('weight-value').value = '79.5';
        document.getElementById('weight-notes').value = 'After run';

        let postCalledSignal;
        const postCalled = new Promise((r) => { postCalledSignal = r; });
        const pending = deferred();
        window.apiCall = vi.fn(async (url, method) => {
            if (method === 'POST' && url === '/api/weight') {
                postCalledSignal();
                return pending.promise;
            }
            if (!method || method === 'GET') {
                if (url.startsWith('/api/weight?')) return cache.get('weight')?.logsRes || [];
                if (url === '/api/weight/goal') return { target_weight: 75.0 };
            }
            return null;
        });
        // Suppress side-effects from the unit-preference path; we're only
        // asserting the optimistic cache write here.
        window.setWeightUnitPreference = vi.fn();
        window.loadWeightLogs = vi.fn();
        window.SyncManager = { isOnline: true, updateStatus: () => {} };

        const handlerDone = window.handleWeightSubmit({ preventDefault() {} });
        await postCalled;

        const w = cache.get('weight');
        expect(w).toBeTruthy();
        expect(w.logsRes.length).toBe(2);
        expect(w.logsRes[0].weight).toBe(79.5);
        expect(w.logsRes[0]._optimistic).toBe(true);
        // Goal survives so the latest tile + chart don't blank out while the
        // POST is in flight.
        expect(w.goalRes).toEqual({ target_weight: 75.0 });

        pending.resolve({ status: 'created', id: 999 });
        await handlerDone;
    });

    it('handleWeightSubmit rolls back the optimistic write when the POST returns null', async () => {
        const { window, document } = env;
        const cache = installApiCache(window, {
            weight: {
                logsRes: [
                    { id: 5, weight: 80.0, measured_at: '2026-05-10T08:00:00.000Z' }
                ],
                goalRes: {}
            }
        });

        if (typeof window.showWeightRecordModal === 'function') {
            window.showWeightRecordModal();
        }
        document.getElementById('weight-datetime').value = '2026-05-17T09:00';
        document.getElementById('weight-value').value = '85.5';

        window.apiCall = vi.fn(async () => null);
        window.setWeightUnitPreference = vi.fn();
        window.loadWeightLogs = vi.fn();
        window.SyncManager = { isOnline: true, updateStatus: () => {} };

        await window.handleWeightSubmit({ preventDefault() {} });

        const w = cache.get('weight');
        // Rollback restores the prior snapshot OR the cache was invalidated.
        // Either way, the optimistic 85.5 row must not survive.
        if (w) {
            expect(w.logsRes.length).toBe(1);
            expect(w.logsRes[0].weight).toBe(80.0);
        }
    });

    it('_deleteWeightApi removes the target log from the cached weight payload before the DELETE resolves', async () => {
        const { window } = env;
        const cache = installApiCache(window, {
            weight: {
                logsRes: [
                    { id: 1, weight: 80.0, measured_at: '2026-05-10T08:00:00.000Z' },
                    { id: 2, weight: 79.5, measured_at: '2026-05-12T08:00:00.000Z' }
                ],
                goalRes: { target_weight: 75.0 }
            }
        });

        let deleteCalledSignal;
        const deleteCalled = new Promise((r) => { deleteCalledSignal = r; });
        const pending = deferred();
        window.apiCall = vi.fn(async (url, method) => {
            if (method === 'DELETE' && url === '/api/weight/1') {
                deleteCalledSignal();
                return pending.promise;
            }
            return null;
        });
        window.loadWeightLogs = vi.fn();
        window.SyncManager = { updateStatus: () => {} };

        const handlerDone = window._deleteWeightApi(1);
        await deleteCalled;

        const w = cache.get('weight');
        expect(w).toBeTruthy();
        expect(w.logsRes.length).toBe(1);
        expect(w.logsRes[0].id).toBe(2);
        expect(w.goalRes).toEqual({ target_weight: 75.0 });

        pending.resolve({ ok: true });
        await handlerDone;
    });

    it('_deleteWeightApi rolls back the optimistic filter when the DELETE returns null', async () => {
        const { window } = env;
        const cache = installApiCache(window, {
            weight: {
                logsRes: [
                    { id: 1, weight: 80.0, measured_at: '2026-05-10T08:00:00.000Z' },
                    { id: 2, weight: 79.5, measured_at: '2026-05-12T08:00:00.000Z' }
                ],
                goalRes: {}
            }
        });

        window.apiCall = vi.fn(async () => null);
        window.loadWeightLogs = vi.fn();
        window.SyncManager = { updateStatus: () => {} };

        await window._deleteWeightApi(1);

        const w = cache.get('weight');
        if (w) {
            expect(w.logsRes.length).toBe(2);
            expect(w.logsRes.map(l => l.id).sort()).toEqual([1, 2]);
        }
    });
});

// med-v83g: the goal editor is the app's in-page safePrompt (numeric keypad),
// never a native prompt().
describe('features/weight.js — target-weight goal dialog', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('edits the goal through the styled dialog and POSTs the new target', async () => {
        const { window, document } = env;
        window.weightUnitPreference = 'kg';
        window.prompt = vi.fn();
        window.apiCall = vi.fn(async () => null);
        window.renderWeightGoalCard([{ measured_at: new Date().toISOString(), weight: 80 }], { goal: 75, goal_direction: 'lose', highest_weight: 85 });

        document.querySelector('.wg-weight-goal-card__action').click();
        const modal = document.querySelector('mt-modal.mt-confirm-modal');
        expect(modal).not.toBeNull();
        const input = modal.querySelector('.mt-confirm-modal__input');
        expect(input.value).toBe('75');
        expect(input.getAttribute('inputmode')).toBe('decimal');

        input.value = '72.5';
        modal.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(() => {
            if (window.apiCall.mock.calls.length === 0) throw new Error('not posted yet');
        });
        expect(window.apiCall).toHaveBeenCalledWith('/api/weight/goal', 'POST', { target_weight: 72.5 });
        expect(window.prompt).not.toHaveBeenCalled();
        expect(document.querySelector('.mt-confirm-modal')).toBeNull();
    });

    it('a Goal Line reading already past the target says "At goal", never "N kg to goal"', () => {
        const { window, document } = env;
        window.weightUnitPreference = 'kg';
        window.renderWeightGoalCard([{ measured_at: new Date().toISOString(), weight: 77 }], { goal: 78 }, {
            enabled: true,
            goal: {
                status: 'preliminary', distance_to_goal: 1, trend_weight: null, start_ref_source: 'first_reading',
                progress: { done_kg: 7, total_kg: 7, fraction: 1 },
            },
        });
        const texts = [...document.querySelectorAll('.wg-weight-goal-card__delta')].map((n) => n.textContent);
        expect(texts).toEqual(['At goal', 'Current 77.0 kg']);
        expect(document.querySelector('.wg-weight-goal-card__fill').style.getPropertyValue('--fill-pct')).toBe('100%');
        expect(document.querySelector('[data-fact="too-fast"]')).toBeNull();
    });

    // med-ge9q: Today's and Journey's goal cards are gone; the Goal Line's
    // too_fast safety line keeps its one surface here, same text.
    it('too_fast → the goal card carries one calm safety line, never praise', () => {
        const { window, document } = env;
        window.weightUnitPreference = 'kg';
        window.renderWeightGoalCard([{ measured_at: new Date().toISOString(), weight: 82 }], { goal: 78 }, {
            enabled: true,
            goal: {
                status: 'ok', distance_to_goal: 4.4, trend_weight: 82.4, start_ref_source: 'trend_at_set', too_fast: true,
                progress: { done_kg: 3.6, total_kg: 8, fraction: 0.45 },
            },
        });
        const card = document.getElementById('weight-goal-card');
        const lines = [...card.querySelectorAll('[data-fact="too-fast"]')];
        expect(lines.map((n) => n.textContent)).toEqual(['Faster than 1% a week — worth checking with your doctor.']);
        expect(lines[0].classList.contains('wg-hint')).toBe(true);
        expect(card.textContent).not.toMatch(/great|nice|well done|on pace|ahead/i);
    });

    it('cancelling the dialog leaves the goal untouched', async () => {
        const { window, document } = env;
        window.apiCall = vi.fn(async () => null);
        window.renderWeightGoalCard([], null);

        document.querySelector('.wg-weight-goal-card__action').click();
        document.querySelector('.mt-confirm-modal__cancel').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(window.apiCall).not.toHaveBeenCalled();
    });
});

describe('features/weight.js — row delete undoes from the toast (med-xso6.5)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv({ withSync: true });
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    it('deleteWeightLog hides the log at once; Undo restores it and sends no DELETE', async () => {
        const { window, document } = env;
        const cache = installApiCache(window, {
            weight: {
                logsRes: [
                    { id: 1, weight: 80.2, measured_at: '2026-05-10T08:00:00.000Z' },
                    { id: 2, weight: 80.0, measured_at: '2026-05-12T08:00:00.000Z' }
                ],
                goalRes: null,
                lineRes: null
            }
        });
        window.apiCall = vi.fn(async (_url, method) => (method === 'DELETE' ? { ok: true } : null));
        window.loadWeightLogs = vi.fn();

        const tapPause = holdTapPause(window);
        const ctl = window.deleteWeightLog('1');
        await vi.waitFor(() => expect(cache.get('weight').logsRes.map((l) => l.id)).toEqual([2]));
        expect(document.querySelector('.wg-toasts .wg-toast__text').textContent).toBe('Weight deleted');
        document.querySelector('.wg-toasts .wg-toast__undo').click();
        // The second tap of a double tap on Delete: Undo is dead for its first 1.5 s (med-rnn7).
        expect(document.querySelector('.wg-toasts .wg-toast__undo').getAttribute('aria-disabled')).toBe('true');
        expect(cache.get('weight').logsRes.map((l) => l.id)).toEqual([2]);
        // The delete waits that long more, so Undo still has its 5 s.
        expect(JSON.parse(window.localStorage.getItem('wg-pending-deletes'))[0].ttl).toBe(6500);
        tapPause.end();
        document.querySelector('.wg-toasts .wg-toast__undo').click();

        expect(await ctl.done).toBe('undone');
        expect(cache.get('weight').logsRes.map((l) => l.id)).toEqual([1, 2]);
        expect((window.apiCall.mock.calls.filter(([, m]) => m === 'DELETE'))).toHaveLength(0);
    });
});

// bd med-va47: deleting rows in device-only mode flashed "No cached data yet —
// This loads once you are back online" for seconds. The delete's own
// invalidateTags evicted the cache while deleteWithUndo's optimistic handle was
// still pending (so fetchFresh skipped the GET): neither cache nor fetch, and
// the loader painted the offline state until the settle's refetch landed.
describe('features/weight.js — deleting rows never shows the offline state (med-va47)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv({ withSync: true });
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    it('second-last and last rows leave at once; the list ends on the normal empty state', async () => {
        const { window, document } = env;
        document.documentElement.classList.add('wg-local-vault');
        const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
        let server = [
            { id: 1, weight: 80.2, measured_at: day(2) },
            { id: 2, weight: 80.0, measured_at: day(1) }
        ];
        installApiCache(window, { weight: { logsRes: server.slice(), goalRes: null, lineRes: null } });
        const gate = deferred();
        window.apiCall = vi.fn(async (url, method) => {
            if (method === 'DELETE') {
                await gate.promise; // a slow local delete
                const id = Number(url.split('/').pop());
                server = server.filter((l) => l.id !== id);
                return { ok: true };
            }
            if (url.startsWith('/api/weight?')) return server.slice();
            return {};
        });
        const loads = [];
        window.requestTabRefresh = () => { loads.push(window.loadWeightLogs()); };

        const list = document.getElementById('weight-list');
        const seen = [];
        new window.MutationObserver(() => seen.push(list.textContent)).observe(list, { childList: true, subtree: true });
        const rows = () => list.querySelectorAll('.wg-weight-history-row').length;

        await window.loadWeightLogs();
        expect(rows()).toBe(2);

        const first = window.deleteWeightLog('2');
        await vi.waitFor(() => expect(rows()).toBe(1));
        const second = window.deleteWeightLog('1'); // flushes the first
        await vi.waitFor(() => expect(rows()).toBe(0));
        gate.resolve();
        expect(await first.done).toBe('deleted');
        expect(await second.flush()).toBe('deleted');

        await vi.waitFor(() => expect(list.querySelector('.wg-empty__title').textContent).toBe('No weigh-ins yet'));
        // Let every refresh the writes fired finish before the env is torn down.
        for (let n = -1; n !== loads.length;) { n = loads.length; await Promise.allSettled(loads); }
        expect(seen.some((t) => /No cached data|back online|Nothing to show/.test(t))).toBe(false);
    });
});

// Epic med-a6fb (BM1, BM1 · no height, BM3): BMI read-out + class chip, WHO
// border hairlines on the chart, the no-height nudge and the goal warning, all
// driven by GET /api/weight/bmi through the real loader.
describe('features/weight.js — BMI on the weight graph (med-a6fb.5–.8)', () => {
    let env;
    const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const LOGS = [
        { id: 1, weight: 80.0, measured_at: day(10) },
        { id: 2, weight: 82.4, measured_at: day(1) },
    ];
    const BMI_180 = {
        height_cm: 180, bmi: 25.4, band: 'overweight', borders_kg: [59.9, 81.0, 97.2, 113.4, 129.6],
        height_unit: 'cm', show_bmi: true, nudge_dismissed: false, ed_safe: false, nudge: false,
    };
    const ED_SAFE = {
        height_cm: null, bmi: null, band: null, borders_kg: null,
        height_unit: 'cm', show_bmi: true, nudge_dismissed: false, ed_safe: true, nudge: false,
    };

    beforeEach(() => {
        env = loadFrontendEnv();
        env.window.weightUnitPreference = 'kg';
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    // Routes the loader's GETs; `state.bmi` is what GET /api/weight/bmi answers.
    async function load(window, state) {
        installApiCache(window);
        window.apiCall = vi.fn(async (url, method) => {
            if (method === 'PATCH' && url === '/api/settings/body') {
                state.bmi = { ...state.bmi, nudge_dismissed: true, nudge: false };
                return { bmi_nudge_dismissed: true };
            }
            if (method && method !== 'GET') return null;
            if (url.startsWith('/api/weight?')) return LOGS.slice();
            if (url === '/api/weight/goal') return { goal: 78 };
            if (url === '/api/weight/bmi') return state.bmi;
            return {};
        });
        await window.loadWeightLogs();
    }

    const q = (document, sel) => document.querySelector(`#weightChart ${sel}`);
    const bands = (document) => [...document.querySelectorAll('#weightChart .wg-weight-chart__band')];
    const bandLabels = (document) => [...document.querySelectorAll('#weightChart .wg-weight-chart__band-label')].map((t) => t.textContent);

    it('180 cm / 82.4 kg → "BMI 25.4" with a neutral Overweight chip, the 25 border only, and the fine print', async () => {
        const { window, document } = env;
        await load(window, { bmi: BMI_180 });

        const readout = q(document, '.wg-weight-bmi');
        expect(readout.getAttribute('aria-label')).toBe('BMI 25.4, Overweight');
        expect(readout.querySelector('.wg-weight-bmi__value').textContent).toBe('25.4');
        const chip = readout.querySelector('.wg-chip');
        expect(chip.textContent).toBe('Overweight');
        expect(chip.classList.contains('wg-chip--ok')).toBe(false);
        expect(chip.className).not.toMatch(/warn|danger/);
        // Data + goal span 78–82.4 kg: only the 81.0 kg border is inside.
        expect(bands(document).map((l) => l.dataset.weightBand)).toEqual(['81.0']);
        expect(bandLabels(document)).toEqual(['Overweight · 25']);
        expect(q(document, '.wg-weight-bmi-fine').textContent).toBe('Adult ranges; not meant for under-18s.');
        expect(q(document, '.wg-weight-bmi-nudge')).toBeNull();
        // No legend entry for the borders.
        expect(document.getElementById('weight-chart-legend').textContent).not.toMatch(/BMI|Overweight/);
    });

    it('Healthy is the only class with the ok chip', async () => {
        const { window, document } = env;
        await load(window, { bmi: { ...BMI_180, bmi: 24.3, band: 'healthy' } });
        const chip = q(document, '.wg-weight-bmi .wg-chip');
        expect(chip.textContent).toBe('Healthy');
        expect(chip.classList.contains('wg-chip--ok')).toBe(true);
    });

    it('every border inside the data-plus-goal range is drawn and labelled, none outside it, and the axis never stretches', async () => {
        const { window, document } = env;
        // Data + goal span 78–82.4 kg.
        await load(window, { bmi: { ...BMI_180, borders_kg: [70, 79, 82, 100, 110] } });
        expect(bands(document).map((l) => l.dataset.weightBand)).toEqual(['79.0', '82.0']);
        expect(bandLabels(document)).toEqual(['Overweight · 25', 'Obesity I · 30']);
        const svg = q(document, 'svg.wg-weight-chart');
        expect(Number(svg.dataset.weightYMin)).toBeGreaterThan(70);
        expect(Number(svg.dataset.weightYMax)).toBeLessThan(100);
    });

    it('a flat series draws no border its padding happens to cover, in kg or lb', async () => {
        const { window, document } = env;
        installApiCache(window);
        const flat = [{ id: 1, weight: 80.0, measured_at: day(1) }];
        window.apiCall = vi.fn(async (url) => {
            if (url.startsWith('/api/weight?')) return flat.slice();
            if (url === '/api/weight/goal') return {};
            if (url === '/api/weight/bmi') return BMI_180;
            return {};
        });
        await window.loadWeightLogs();
        expect(bands(document)).toHaveLength(0);
        window.weightUnitPreference = 'lb';
        await window.loadWeightLogs();
        expect(bands(document)).toHaveLength(0);
    });

    it('lb display draws the borders in lb', async () => {
        const { window, document } = env;
        window.weightUnitPreference = 'lb';
        await load(window, { bmi: BMI_180 });
        expect(bands(document).map((l) => l.dataset.weightBand)).toEqual([(81.0 / 0.45359237).toFixed(1)]);
        expect(bandLabels(document)).toEqual(['Overweight · 25']);
    });

    it('ED-safe payload → no BMI, no borders, no nudge, no goal warning', async () => {
        const { window, document } = env;
        await load(window, { bmi: ED_SAFE });
        expect(q(document, '.wg-weight-bmi')).toBeNull();
        expect(bands(document)).toHaveLength(0);
        expect(q(document, '.wg-weight-bmi-nudge')).toBeNull();
        expect(q(document, '.wg-weight-bmi-fine')).toBeNull();

        document.querySelector('.wg-weight-goal-card__action').click();
        const input = document.querySelector('.mt-confirm-modal__input');
        input.value = '55';
        input.dispatchEvent(new window.Event('input'));
        expect(document.querySelector('.mt-confirm-modal .wg-note--warn')).toBeNull();
    });

    it('show_bmi false → no read-out, borders or nudge', async () => {
        const { window, document } = env;
        await load(window, { bmi: { ...BMI_180, show_bmi: false } });
        expect(q(document, '.wg-weight-bmi')).toBeNull();
        expect(bands(document)).toHaveLength(0);
        expect(q(document, '.wg-weight-bmi-nudge')).toBeNull();
        // The Current badge itself stays.
        expect(q(document, '.wg-weight-chart-panel__current-value').textContent).toMatch(/^82\.4/);
    });

    it('no height → the nudge closes the chart card and opens Settings → Units & body; × PATCHes and it stays gone after reload', async () => {
        const { window, document } = env;
        const state = { bmi: { ...ED_SAFE, ed_safe: false, nudge: true } };
        await load(window, state);

        const nudge = q(document, '.wg-weight-bmi-nudge');
        expect(document.getElementById('weightChart').lastElementChild).toBe(nudge);
        expect(nudge.querySelector('.wg-weight-bmi-nudge__go').textContent).toBe('Add your height to see BMI');
        expect(q(document, '.wg-weight-bmi')).toBeNull();
        expect(bands(document)).toHaveLength(0);

        window.switchTab = vi.fn();
        window.SettingsView.openHeightField = vi.fn();
        nudge.querySelector('.wg-weight-bmi-nudge__go').click();
        expect(window.switchTab).toHaveBeenCalledWith('settings');
        expect(window.SettingsView.openHeightField).toHaveBeenCalledTimes(1);

        nudge.querySelector('.wg-weight-bmi-nudge__close').click();
        expect(q(document, '.wg-weight-bmi-nudge')).toBeNull();
        await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/settings/body', 'PATCH', { bmi_nudge_dismissed: true }));

        await window.loadWeightLogs();
        expect(q(document, '.wg-weight-bmi-nudge')).toBeNull();
    });

    it('goal target 55 kg at 180 cm → the warn note, and Save still posts; 65 kg → no note', async () => {
        const { window, document } = env;
        await load(window, { bmi: BMI_180 });

        document.querySelector('.wg-weight-goal-card__action').click();
        const modal = document.querySelector('mt-modal.mt-confirm-modal');
        const input = modal.querySelector('.mt-confirm-modal__input');
        const type = (v) => { input.value = v; input.dispatchEvent(new window.Event('input')); };

        type('55');
        const note = modal.querySelector('.wg-note--warn');
        expect(note.querySelector('b').textContent).toBe('Below the healthy BMI range.');
        expect(note.textContent).toContain('At 180 cm, 55.0 kg is a BMI of 17.0. The range starts at 59.9 kg.');
        expect(note.textContent).toContain('You can still save this goal.');
        expect(modal.querySelector('.wg-shell__fine').textContent).toBe('Adult ranges; not meant for under-18s.');

        type('65');
        expect(modal.querySelector('.wg-note--warn')).toBeNull();

        type('55');
        const confirm = modal.querySelector('.mt-confirm-modal__confirm');
        expect(confirm.disabled).toBe(false);
        confirm.click();
        await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/weight/goal', 'POST', { target_weight: 55 }));
    });
});
