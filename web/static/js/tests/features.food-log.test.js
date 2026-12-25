// Focused integration tests for the extracted features/food/log.js
// sub-file. Covers the public-API surface of window.FoodLog and the
// closure-private currentFoodLogs accessor that replaced the deleted
// `var currentFoodLogs = {}` global from app.js:1079.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTapPause, loadFrontendEnv } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';

// Wires a Map-backed ApiCache into the env so DataStore.applyOptimistic
// reads/writes are observable in tests. Mirrors the helper used by the
// workout/optimistic suites.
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
        FoodProductsStore: {
            saveCache: async () => undefined,
            getCache: async () => null,
            clearCache: vi.fn().mockResolvedValue(undefined)
        }
    };
    return map;
}

function isoDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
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

describe('features/food/log.js — split-file integration', () => {
    let env;
    let consoleErrorSpy;

    beforeEach(() => {
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        env = loadFrontendEnv();
    });

    afterEach(() => {
        consoleErrorSpy.mockRestore();
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    it('exposes the FoodLog public-API namespace on window', () => {
        const { window } = env;
        expect(window.FoodLog).toBeTypeOf('object');
        expect(window.FoodLog.load).toBeTypeOf('function');
        expect(window.FoodLog.save).toBeTypeOf('function');
        expect(window.FoodLog.delete).toBeTypeOf('function');
        expect(window.FoodLog.openAdd).toBeTypeOf('function');
        expect(window.FoodLog.openEdit).toBeTypeOf('function');
        expect(window.FoodLog.close).toBeTypeOf('function');
        expect(window.FoodLog.getCurrent).toBeTypeOf('function');
        expect(window.FoodLog.setCurrent).toBeTypeOf('function');
    });

    it('getCurrent / setCurrent round-trip the closure-private currentFoodLogs', () => {
        const { window } = env;
        // Initial state is an empty object.
        expect(window.FoodLog.getCurrent()).toEqual({});

        // setCurrent overwrites; setLog adds incrementally.
        window.FoodLog.setCurrent({ 5: { id: 5, name: 'Salad' } });
        expect(window.FoodLog.getCurrent()[5].name).toBe('Salad');
        window.FoodLog.setLog(6, { id: 6, name: 'Soup' });
        expect(window.FoodLog.getCurrent()[6].name).toBe('Soup');
    });

    it('editFoodLog looks up the log via the FoodLog closure (not the deleted window.currentFoodLogs)', () => {
        const { window, document } = env;
        window.FoodLog.setCurrent({
            99: {
                id: 99,
                name: 'Test Food',
                barcode: 'X1',
                weight: 50,
                carbs: 5,
                protein: 2,
                fat: 1,
                calories: 50,
                eaten_at: '2026-04-20T08:15:00Z',
            }
        });

        window.editFoodLog(99);

        expect(document.getElementById('food-id').value).toBe('99');
        expect(document.getElementById('food-name').value).toBe('Test Food');
        expect(document.getElementById('food-barcode').value).toBe('X1');
    });

    it('window.foodTargets remains the canonical alias for the closure-private targets state', () => {
        const { window } = env;
        // window.foodTargets is defined as a getter/setter on the log.js closure.
        window.FoodLog.targets = { calories: 2200, carbs: 250, protein: 150, fat: 70 };
        expect(window.foodTargets.calories).toBe(2200);

        // Direct assignment to window.foodTargets routes through the setter.
        window.foodTargets = { calories: 1800, carbs: 200, protein: 120, fat: 60 };
        expect(window.FoodLog.targets.calories).toBe(1800);
    });

    // ===========================================================================
    // Optimistic write conversion (Plan 2026-05-17 Task 4)
    //
    // saveFoodLog + deleteFoodLog must update the cached per-day food payloads
    // (`food_<date>_v2` + Today's `food_<date>_day`) BEFORE the network round-trip
    // resolves, then roll back on failure.
    // ===========================================================================

    it('saveFoodLog (create) appends optimistically to food_<date>_v2 + food_<date>_day before the POST resolves', async () => {
        const { window, document } = env;
        const now = new Date();
        const dateStr = isoDate(now);
        const v2Key = `food_${dateStr}_v2`;
        const dayKey = `food_${dateStr}_day`;

        const cache = installApiCache(window, {
            [v2Key]: { groups: [], weekStats: null },
            [dayKey]: { groups: [] }
        });

        document.getElementById('food-datetime').value =
            `${dateStr}T12:30`;
        document.getElementById('food-name').value = 'Banana';
        document.getElementById('food-weight').value = '100';
        document.getElementById('food-carbs').value = '23';
        document.getElementById('food-protein').value = '1';
        document.getElementById('food-fat').value = '0';
        document.getElementById('food-calories').value = '90';
        document.getElementById('food-per-100g').checked = false;
        document.getElementById('food-id').value = '';

        // Block the POST behind a deferred so we can assert the optimistic
        // cache writes happened before the network call resolves.
        let apiCallSignal;
        const apiCalled = new Promise((r) => { apiCallSignal = r; });
        const pending = deferred();
        window.apiCall = vi.fn(async (endpoint) => {
            if (endpoint === '/api/food/log') {
                apiCallSignal();
                return pending.promise;
            }
            return null;
        });
        window.loadFoodLogs = vi.fn();

        const handlerDone = window.saveFoodLog();
        // Wait until the POST fires — by then both applyOptimistic calls have
        // settled. Yielding fixed microtask counts is fragile because each
        // applyOptimistic has multiple internal awaits.
        await apiCalled;

        const v2 = cache.get(v2Key);
        expect(v2).toBeTruthy();
        expect(v2.groups.length).toBe(1);
        expect(v2.groups[0].logs[0].name).toBe('Banana');
        expect(v2.groups[0].calories).toBe(90);

        const day = cache.get(dayKey);
        expect(day).toBeTruthy();
        expect(day.groups.length).toBe(1);
        expect(day.groups[0].logs[0].name).toBe('Banana');
        expect(day.groups[0].calories).toBe(90);

        pending.resolve({ status: 'created', id: 777 });
        await handlerDone;
    });

    it('saveFoodLog rolls back the optimistic cache write when the POST returns null', async () => {
        const { window, document } = env;
        const now = new Date();
        const dateStr = isoDate(now);
        const v2Key = `food_${dateStr}_v2`;
        const dayKey = `food_${dateStr}_day`;

        const cache = installApiCache(window, {
            [v2Key]: { groups: [], weekStats: null },
            [dayKey]: { groups: [] }
        });

        document.getElementById('food-datetime').value =
            `${dateStr}T13:00`;
        document.getElementById('food-name').value = 'Apple';
        document.getElementById('food-weight').value = '150';
        document.getElementById('food-carbs').value = '20';
        document.getElementById('food-protein').value = '1';
        document.getElementById('food-fat').value = '0';
        document.getElementById('food-calories').value = '80';
        document.getElementById('food-per-100g').checked = false;
        document.getElementById('food-id').value = '';

        window.apiCall = vi.fn(async (endpoint) => {
            if (endpoint === '/api/food/log') return null;
            return null;
        });
        window.loadFoodLogs = vi.fn();

        await window.saveFoodLog();

        // The contract: the optimistic Apple row must not survive POST failure.
        // applyOptimistic.rollback restores the prior snapshot AND invalidates
        // tags so the next read goes to network. Either outcome (snapshot
        // restored OR cache evicted) is acceptable; the regression is the
        // optimistic state surviving.
        const v2 = cache.get(v2Key);
        if (v2) expect(v2.groups).toEqual([]);
        const day = cache.get(dayKey);
        if (day) expect(day.groups).toEqual([]);
    });

    it('deleteFoodLog drops the row from the cached groups before the DELETE resolves', async () => {
        const { window } = env;
        const now = new Date();
        const dateStr = isoDate(now);
        const v2Key = `food_${dateStr}_v2`;
        const dayKey = `food_${dateStr}_day`;

        const seedGroups = [{
            name: 'Lunch',
            time: '12:00',
            calories: 500,
            carbs: 50,
            protein: 30,
            fat: 15,
            logs: [
                { id: 11, name: 'Rice', weight: 200, calories: 300, carbs: 40, protein: 5, fat: 5 },
                { id: 12, name: 'Tofu', weight: 100, calories: 200, carbs: 10, protein: 25, fat: 10 }
            ]
        }];
        const cache = installApiCache(window, {
            [v2Key]: { groups: JSON.parse(JSON.stringify(seedGroups)), weekStats: null },
            [dayKey]: { groups: JSON.parse(JSON.stringify(seedGroups)) }
        });

        window.safeConfirm = (_msg, cb) => Promise.resolve(cb(true));

        const pending = deferred();
        window.apiCall = vi.fn(async (endpoint, method) => {
            if (endpoint === '/api/food/log/11' && method === 'DELETE') return pending.promise;
            return null;
        });
        window.loadFoodLogs = vi.fn();

        const dateFilter = window.document.getElementById('food-date-filter');
        if (dateFilter) dateFilter.value = dateStr;

        let apiCallSignal;
        const apiCalled = new Promise((r) => { apiCallSignal = r; });
        window.apiCall = vi.fn(async (endpoint, method) => {
            if (endpoint === '/api/food/log/11' && method === 'DELETE') {
                apiCallSignal();
                return pending.promise;
            }
            return null;
        });

        const handlerDone = window._deleteFoodLogApi(11);
        await apiCalled;

        const v2 = cache.get(v2Key);
        expect(v2.groups[0].logs.length).toBe(1);
        expect(v2.groups[0].logs[0].id).toBe(12);
        expect(v2.groups[0].calories).toBe(200);

        const day = cache.get(dayKey);
        expect(day.groups[0].logs.length).toBe(1);
        expect(day.groups[0].logs[0].id).toBe(12);

        pending.resolve(true);
        await handlerDone;
    });

    it('deleteFoodLog restores the cached groups when the DELETE returns null', async () => {
        const { window } = env;
        const now = new Date();
        const dateStr = isoDate(now);
        const v2Key = `food_${dateStr}_v2`;

        const seedGroups = [{
            name: 'Lunch',
            time: '12:00',
            calories: 500,
            carbs: 50,
            protein: 30,
            fat: 15,
            logs: [{ id: 21, name: 'Pasta', weight: 200, calories: 500, carbs: 50, protein: 30, fat: 15 }]
        }];
        const cache = installApiCache(window, {
            [v2Key]: { groups: JSON.parse(JSON.stringify(seedGroups)), weekStats: null }
        });

        window.safeConfirm = (_msg, cb) => Promise.resolve(cb(true));
        window.apiCall = vi.fn(async () => null);
        window.loadFoodLogs = vi.fn();

        const dateFilter = window.document.getElementById('food-date-filter');
        if (dateFilter) dateFilter.value = dateStr;

        await window._deleteFoodLogApi(21);

        // The contract: the optimistic delete must not survive POST failure.
        // applyOptimistic.rollback restores the prior snapshot then invalidates
        // tags so the next read goes to network — either outcome (snapshot
        // restored OR cache evicted) is acceptable.
        const v2 = cache.get(v2Key);
        if (v2) {
            expect(v2.groups[0].logs.length).toBe(1);
            expect(v2.groups[0].logs[0].id).toBe(21);
        }
    });

    it('deleteFoodLog (med-xso6.5): the row leaves at once, Undo restores it and sends no DELETE', async () => {
        env.cleanup();
        env = loadFrontendEnv({ withSync: true });
        const { window, document } = env;
        const dateStr = isoDate(new Date());
        const v2Key = `food_${dateStr}_v2`;
        const cache = installApiCache(window, {
            [v2Key]: {
                groups: [{
                    name: 'Lunch', time: '12:00', calories: 300, carbs: 40, protein: 5, fat: 5,
                    logs: [{ id: 31, name: 'Rice', weight: 200, calories: 300, carbs: 40, protein: 5, fat: 5 }]
                }],
                weekStats: null
            }
        });
        window.apiCall = vi.fn(async () => true);
        window.loadFoodLogs = vi.fn();
        const dateFilter = document.getElementById('food-date-filter');
        if (dateFilter) dateFilter.value = dateStr;

        const tapPause = holdTapPause(window);
        const ctl = window.deleteFoodLog(31);
        await vi.waitFor(() => expect(cache.get(v2Key).groups).toHaveLength(0));
        const undo = document.querySelector('.wg-toasts .wg-toast__undo');
        expect(undo.textContent).toBe('Undo');
        undo.click();
        // The second tap of a double tap on Delete: Undo is dead for its first 1.5 s (med-rnn7).
        expect(document.querySelector('.wg-toasts .wg-toast__undo').getAttribute('aria-disabled')).toBe('true');
        expect(cache.get(v2Key).groups).toHaveLength(0);
        tapPause.end();
        undo.click();

        expect(await ctl.done).toBe('undone');
        expect(cache.get(v2Key).groups[0].logs[0].id).toBe(31);
        expect(window.apiCall.mock.calls.filter(([, m]) => m === 'DELETE')).toHaveLength(0);
        expect(document.querySelector('.wg-toast')).toBeNull();
    });

});

// One Save starts several loadFoodLogs runs; whichever finishes last must not
// put an older list back, on screen or in the cache (bd med-4g8q).
describe('Food list: an older load never replaces a newer one', () => {
    const day = (ago = 0) => {
        const d = new Date();
        d.setDate(d.getDate() - ago);
        return isoDate(d);
    };
    const KEY = `food_${day()}_v2`;
    const meal = (id, name, calories) => ({ id, name, weight: 100, calories, carbs: 1, protein: 1, fat: 1 });
    const groupsOf = (meals) => meals.map((m) => ({ name: 'Snack', time: '10:00', calories: m.calories, carbs: 1, protein: 1, fat: 1, logs: [m] }));
    const settle = () => new Promise((r) => { setTimeout(r, 30); });
    let env;
    let window;
    let cache;
    let stored; // day → meals in the store
    let hold; // a list read waits here, with what the store held when it began ('late': when it ended)
    let post; // answers the POST
    let targets;

    const rows = () => Array.from(window.document.querySelectorAll('#food-list .wg-row__title')).map((e) => e.textContent.trim());
    const cachedNames = (key = KEY) => cache.get(key)?.groups.flatMap((g) => g.logs.map((l) => l.name));
    const kcal = () => window.document.getElementById('food-macros-card-kcal').textContent.replace(/\D/g, '');
    const save = (name, calories) => window.writeFoodLog({ name, calories, weight: 100, carbs: 1, protein: 1, fat: 1, eaten_at: new Date().toISOString() });
    // The next list read gets its answer only when release() is called.
    const holdNextRead = () => {
        const gate = deferred();
        const begun = deferred();
        hold = () => { hold = null; begun.resolve(); return gate.promise; };
        return { begun: begun.promise, release: gate.resolve };
    };

    beforeEach(async () => {
        env = loadFrontendEnv();
        window = env.window;
        cache = installApiCache(window);
        stored = { [day()]: [meal(1, 'Toast', 130)] };
        hold = null;
        targets = { calories: 2000 };
        post = async (body) => {
            const m = meal(`foodlog_${body.name}`, body.name, body.calories);
            stored[day()] = [...stored[day()], m];
            return m;
        };
        window.apiCall = async (url, method, body) => {
            if (url === '/api/food/log' && method === 'POST') return post(body);
            if (url === '/api/food/settings/targets') return targets;
            if (url.startsWith('/api/food/log?')) {
                const read = () => groupsOf(stored[new URL(url, 'http://x').searchParams.get('date')] || []);
                const answer = read();
                return hold && await hold() === 'late' ? read() : answer;
            }
            return null;
        };
        window.AppStore.set('currentTab', 'food');
        window.document.getElementById('food-date-filter').value = day();
        await window.loadFoodLogs();
        expect(rows()).toEqual(['Toast']);
    });
    afterEach(() => {
        try { window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
    });

    it('a load begun before Save and answered last leaves the saved meal on screen and in the cache', async () => {
        const early = holdNextRead();
        const old = window.loadFoodLogs();
        await early.begun;
        await save('Soup', 321);
        await settle();
        early.release();
        await old;
        await settle();
        expect.soft(rows()).toEqual(['Toast', 'Soup']);
        expect.soft(kcal()).toBe('451');
        expect.soft(cachedNames()).toEqual(['Toast', 'Soup']);
    });

    // The cache is read first too, and its answer can come late (bd med-4g8q).
    it.each([['the load\'s first', 1], ['the load\'s second', 2]])('%s cache read, answered after a newer load has drawn, draws nothing', async (_n, nth) => {
        const api = window.MedTrackerDB.ApiCache;
        const get = api.get;
        const gate = deferred();
        const begun = deferred();
        let n = 0;
        if (nth === 2) cache.delete(KEY); // the row comes up between the two
        api.get = async (key) => {
            if (key !== KEY || ++n !== nth) return get(key);
            const old = nth === 2 ? { groups: groupsOf([meal(1, 'Toast', 130)]), weekStats: null, incomplete: false } : structuredClone(cache.get(KEY));
            begun.resolve();
            await gate.promise;
            return old;
        };
        const old = window.loadFoodLogs();
        await begun.promise;
        await save('Soup', 321);
        await vi.waitFor(() => expect(rows()).toEqual(['Toast', 'Soup']));
        await settle();
        hold = () => new Promise(() => {}); // no later read repairs the screen
        gate.resolve();
        await Promise.race([old, settle()]);
        expect.soft(rows()).toEqual(['Toast', 'Soup']);
        expect.soft(kcal()).toBe('451');
    });

    it.each(['waits', 'fails'])('nothing cached: an older load whose read %s puts neither skeleton nor error over what a newer one drew', async (read) => {
        const api = window.MedTrackerDB.ApiCache;
        const get = api.get;
        const gate = deferred();
        const begun = deferred();
        let n = 0;
        api.get = async (key) => {
            if (key !== KEY || ++n > 1) return get(key);
            begun.resolve();
            await gate.promise;
            return null;
        };
        const old = window.loadFoodLogs();
        await begun.promise;
        await save('Soup', 321);
        await vi.waitFor(() => expect(rows()).toEqual(['Toast', 'Soup']));
        await settle();
        cache.delete(KEY); // evicted since: the older load finds nothing cached the second time either
        hold = read === 'waits' ? () => new Promise(() => {}) : () => Promise.reject(new Error('read failed'));
        const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
        gate.resolve();
        await (read === 'fails' ? old : settle());
        expect(failed).toHaveBeenCalledTimes(read === 'fails' ? 1 : 0); // onError has run
        expect(rows()).toEqual(['Toast', 'Soup']);
    });

    // The order traced on an iPhone: the list answers come old, old, new, new, new,
    // but a run that got an old one ends last, on a step between answer and drawing.
    it.each(['week totals', 'cache write'])('old answers first, new ones after, the old run\'s %s ends last: the new list stays', async (step) => {
        const gate = deferred();
        const answers = [];
        let slow = true;
        let held = 0;
        const wait = async () => { held += 1; await gate.promise; };
        const inner = window.apiCall;
        window.apiCall = async (url, ...rest) => {
            const v = await inner(url, ...rest);
            if (url.startsWith('/api/food/log?')) answers.push(v.length === 1 ? 'old' : 'new');
            if (url.startsWith('/api/food/stats') && slow && step === 'week totals') await wait();
            return v;
        };
        const api = window.MedTrackerDB.ApiCache;
        const set = api.set;
        api.set = async (key, v) => {
            await set(key, v);
            if (key === KEY && slow && step === 'cache write') await wait();
        };
        const first = window.loadFoodLogs();
        await vi.waitFor(() => expect(held).toBe(1));
        await window.DataStore.invalidateByTag('food'); // or the next load would share this read
        const second = window.loadFoodLogs();
        await vi.waitFor(() => expect(held).toBe(2));
        await window.DataStore.invalidateByTag('food');
        slow = false;
        stored[day()] = [...stored[day()], meal(2, 'Soup', 321)];
        for (let i = 0; i < 3; i += 1) await window.loadFoodLogs();
        expect(answers).toEqual(['old', 'old', 'new', 'new', 'new']);
        expect(rows()).toEqual(['Toast', 'Soup']);
        gate.resolve();
        await Promise.all([first, second]);
        await settle();
        expect.soft(rows()).toEqual(['Toast', 'Soup']);
        expect.soft(kcal()).toBe('451');
        expect.soft(cachedNames()).toEqual(['Toast', 'Soup']);
    });

    it('two quick saves: the read of the first, answered last, does not drop the second', async () => {
        const first = holdNextRead();
        await save('Soup', 321);
        await first.begun;
        await save('Apple', 80);
        await settle();
        first.release();
        await settle();
        expect.soft(rows()).toEqual(['Toast', 'Soup', 'Apple']);
        expect.soft(cachedNames()).toEqual(['Toast', 'Soup', 'Apple']);
    });

    it('a failed save: its row goes, the list ends on the store, not on a load begun before', async () => {
        const answer = deferred();
        post = () => answer.promise;
        const early = holdNextRead();
        const old = window.loadFoodLogs();
        await early.begun;
        const saving = save('Soup', 321);
        await vi.waitFor(() => expect(rows()).toEqual(['Toast', 'Soup']));
        stored[day()] = [...stored[day()], meal(2, 'Rice', 200)]; // came in meanwhile
        answer.resolve(null);
        expect(await saving).toBeNull();
        await settle();
        early.release();
        await old;
        await settle();
        expect.soft(rows()).toEqual(['Toast', 'Rice']);
        expect.soft(cachedNames()).toEqual(['Toast', 'Rice']);
    });

    it('a failed read keeps the cached day, on screen and in the cache', async () => {
        allowConsoleNoise(); // the load logs the thrown read
        const api = window.apiCall;
        for (const failed of [async () => null, async () => { throw new Error('offline'); }]) {
            window.apiCall = (url, ...rest) => (url.startsWith('/api/food/log?') ? failed() : api(url, ...rest));
            await window.loadFoodLogs();
            expect(rows()).toEqual(['Toast']);
            expect(window.document.getElementById('food-list').textContent).not.toContain('Failed to load');
            expect(cachedNames()).toEqual(['Toast']);
        }
    });

    it.each(['early', 'late'])('nothing cached, saved while the first load runs, its read %s: the meal is there once', async (read) => {
        cache.delete(KEY);
        const first = holdNextRead();
        const loading = window.loadFoodLogs();
        await first.begun;
        const inner = post;
        post = async (body) => {
            const m = await inner(body);
            first.release(read); // stored, the save not answered yet
            await settle();
            expect(rows()).toEqual(['Soup']);
            return m;
        };
        await save('Soup', 321);
        await loading;
        await settle();
        expect.soft(rows()).toEqual(['Toast', 'Soup']);
        expect.soft(cachedNames()).toEqual(['Toast', 'Soup']);
    });

    it('meals show without week totals and flag; the last known ones stay cached, none are made up', async () => {
        const known = { calories: 900, days: 7 };
        const api = window.apiCall;
        for (const fail of [async () => null, async () => { throw new Error('offline'); }]) {
            window.apiCall = (url, ...rest) => (/\/api\/food\/(stats|days)/.test(url) ? fail() : api(url, ...rest));
            stored[day()] = [meal(1, 'Toast', 130)];
            cache.delete(KEY);
            await window.loadFoodLogs();
            expect(rows()).toEqual(['Toast']);
            expect(cache.get(KEY).weekStats).toBeNull();

            cache.set(KEY, { ...cache.get(KEY), weekStats: known, incomplete: true });
            stored[day()] = [...stored[day()], meal(2, 'Rice', 200)];
            await window.loadFoodLogs();
            expect(rows()).toEqual(['Toast', 'Rice']);
            expect(cache.get(KEY)).toMatchObject({ weekStats: known, incomplete: true });
        }
    });

    it('a delete still open for Undo does not hold back a day that is not cached yet', async () => {
        const filter = window.document.getElementById('food-date-filter');
        const open = async (ago) => { filter.value = day(ago); await window.loadFoodLogs(); };
        stored[day(1)] = [meal(7, 'Rice', 200)];
        await open(1);
        cache.delete(KEY);
        const undo = window.deleteFoodLog(7);
        await vi.waitFor(() => expect(rows()).toEqual([]));
        await open(0);
        expect(rows()).toEqual(['Toast']);
        await open(1);
        expect(rows()).toEqual([]); // still hidden

        // A meal added to today meanwhile is never doubled by a read.
        await open(0);
        const inner = post;
        post = async (body) => {
            const m = await inner(body);
            await window.loadFoodLogs();
            expect(rows()).toEqual(['Toast', 'Soup']);
            return m;
        };
        await save('Soup', 321);
        await settle();
        expect(rows()).toEqual(['Toast', 'Soup']);
        await undo.undo();
        await settle();
        expect(rows()).toEqual(['Toast', 'Soup']);
        await open(1);
        expect(rows()).toEqual(['Rice']);
    });

    it('with nothing cached, a deleted row stays hidden in the read of its own day', async () => {
        cache.delete(KEY);
        const undo = window.deleteFoodLog(1);
        await settle();
        await window.loadFoodLogs();
        expect(rows()).toEqual([]);
        expect(window.document.querySelector('#food-list .wg-skel')).toBeNull();
        expect(cachedNames()).toEqual([]);
        await undo.undo();
        await settle();
        expect(rows()).toEqual(['Toast']);
    });

    it.each(['early', 'late'])('Undo while the read of an uncached day runs (answered %s): the meal is back once', async (read) => {
        cache.delete(KEY);
        const undo = window.deleteFoodLog(1);
        await settle();
        const running = holdNextRead();
        const loading = window.loadFoodLogs();
        await running.begun;
        await undo.undo();
        running.release(read);
        await loading;
        await settle();
        expect(rows()).toEqual(['Toast']);
        expect(cachedNames()).toEqual(['Toast']);
    });

    it('food targets: a read begun before their save does not put the old ones back', async () => {
        const gate = deferred();
        const api = window.apiCall;
        let held = false;
        window.apiCall = (url, method, body) => {
            if (url !== '/api/food/settings/targets') return api(url, method, body);
            if (method === 'POST') { targets = body; return Promise.resolve({ status: 'ok' }); }
            if (held) return Promise.resolve(targets);
            held = true;
            const answer = targets;
            return gate.promise.then(() => answer);
        };
        const old = window.loadFoodTargets();
        await vi.waitFor(() => expect(held).toBe(true));
        await window.saveFoodTargets({ toast: false, payload: { calories: 1800, carbs: 0, protein: 0, fat: 0 } });
        await settle();
        gate.resolve();
        await old;
        await settle();
        expect.soft(cache.get('food_targets').calories).toBe(1800);
        expect.soft(window.FoodLog.targets.calories).toBe(1800);
    });
});
