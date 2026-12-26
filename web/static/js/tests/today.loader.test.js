// Today view loading orchestration — features/today-loader.js (Plan 2026-06-10
// finish-app-js-split, Task 3). The loader is the *impure* shell around the
// pure features/today.js (window.TodayDashboard) contract: it reads every
// Today cache from IndexedDB, feeds the aggregator/renderer, and runs the
// refetch loop. These tests load today.js + today-loader.js together (mirroring
// the sibling today.*.test.js standalone pattern) with stubbed DataStore /
// MedTrackerDB / apiCall, and exercise:
//   1. offline render straight from caches,
//   2. the refetch in-flight guard coalescing concurrent loadToday() calls,
//   3. the next-intake fetch error paths (204 sentinel, OfflineNoCacheError,
//      generic-error rethrow, cachedFetch-absent fallback),
//   4. the wall-clock repaint tick (bd med-pn8g) that keeps time-derived UI
//      from going stale on a Today tab left open with no data changes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installApiCache, loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EMPTY_STATE_JS = path.join(REPO_ROOT, 'web/static/js/components/empty-state.js');
const WG_ICONS_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-icons.js');
const WG_SPARKLINE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-sparkline.js');
const TODAY_JS = path.join(REPO_ROOT, 'web/static/js/features/today.js');
const TZ_PLAN_BANNER_JS = path.join(REPO_ROOT, 'web/static/js/features/tz-plan-banner.js');
const TODAY_LOADER_JS = path.join(REPO_ROOT, 'web/static/js/features/today-loader.js');

const FEATURES_MED_ONLY = {
    medication: true, bp: false, weight: false, food: false, workout: false, health: false
};

// apiCall traffic other than the per-render W3 "Start here" read (a local
// vault read, bd med-ta2n.3) — i.e. the refetches these tests pin.
const START_HERE_URL = '/api/today/start-here';
const refetchCalls = (window) => window.apiCall.mock.calls.filter((c) => c[0] !== START_HERE_URL);

function makeDeferred() {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
}

function setOnline(window, value) {
    Object.defineProperty(window.navigator, 'onLine', { value, configurable: true });
}

// A minimal MedTrackerDB.ApiCache.getWithMeta backed by a plain map of
// key → { data, timestamp }. Unlisted keys resolve to null (cache miss).
function makeApiCache(entries) {
    return {
        ApiCache: {
            getWithMeta: async (key) => (Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null)
        }
    };
}

function loadLoaderEnv() {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="today-content"></div></body></html>', {
        url: 'https://example.test/',
        pretendToBeVisual: true,
        runScripts: 'outside-only'
    });
    const { window } = dom;

    // Component dependencies the renderer reaches at draw time.
    window.eval(fs.readFileSync(EMPTY_STATE_JS, 'utf8') + '\nwindow.createEmptyState = createEmptyState;');
    window.eval(fs.readFileSync(WG_ICONS_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_SPARKLINE_JS, 'utf8'));

    // Globals the loader resolves by bare name (normally provided by app.js +
    // sibling feature modules). Stubbed to no-ops/defaults so each test can
    // override the cache + fetch surfaces it cares about.
    window.apiCall = vi.fn(async () => null);
    window.readPersistedTabOrder = () => null;
    window.weightUnitPreference = 'kg';
    window.WeightUnitState = { applyAuthoritative: vi.fn() };
    window.MedicationUtils = { getNextScheduledDate: () => null, parseMedicationSchedule: () => null };
    window.AppStore = { get: () => 'today' };
    window.featureSettings = { ...FEATURES_MED_ONLY };
    window.featureSettingsLoaded = true;
    window.DataStore = {
        registerTags: vi.fn(),
        getCached: vi.fn(async () => null),
        fetchFresh: vi.fn(async () => null)
    };
    window.MedTrackerDB = makeApiCache({});

    window.eval(fs.readFileSync(TODAY_JS, 'utf8'));
    window.eval(fs.readFileSync(TODAY_LOADER_JS, 'utf8') + `\n//# sourceURL=file://${TODAY_LOADER_JS}`);

    return {
        window,
        document: window.document,
        cleanup: () => dom.window.close()
    };
}

describe('Today loader — features/today-loader.js', () => {
    let env;
    let window;
    beforeEach(() => { env = loadLoaderEnv(); window = env.window; });
    afterEach(() => { env.cleanup(); });

    describe('loadToday renders from caches offline', () => {
        it('paints the Today meds card from cached next_intake with no refetch', async () => {
            setOnline(window, false);
            const ts = Date.now() - 10 * 60 * 1000; // cached 10 min ago
            const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: {
                        featureSettings: { ...FEATURES_MED_ONLY },
                        foodTargets: { calories: 0, carbs: 0, protein: 0, fat: 0 },
                        tabOrder: ['today', 'meds'],
                        weightUnitPreference: 'kg'
                    },
                    timestamp: ts
                },
                next_intake: {
                    data: { scheduled_at: scheduledAt, medication_names: ['Aspirin'], medication_ids: [11] },
                    timestamp: ts
                }
            });

            await window.loadToday();

            const root = env.document.getElementById('today-content');
            const row = root.querySelector('[data-section="next-up"] [data-next="med"]');
            expect(row).not.toBeNull();
            expect(row.querySelector('.wg-row__title').textContent).toBe('Aspirin');
            // A cached start renders from cache — never the cold-start skeleton.
            expect(root.querySelector('.wg-skel')).toBeNull();

            // Offline short-circuits the refetch loop entirely.
            expect(window.DataStore.fetchFresh).not.toHaveBeenCalled();
            expect(refetchCalls(window)).toEqual([]);
            expect(window.apiCall).toHaveBeenCalledWith(START_HERE_URL, 'GET');
        });

        it('renders the offline first-run state (no Next up) when no cache exists at all', async () => {
            setOnline(window, false);
            window.MedTrackerDB = makeApiCache({}); // every key misses

            await window.loadToday();

            const root = env.document.getElementById('today-content');
            expect(root.querySelector('[data-section="next-up"]')).toBeNull();
            expect(root.querySelector('.wg-skel')).toBeNull();
            expect(root.querySelector('.wg-empty__title').textContent).toBe('No cached data yet');
        });

        it('cloud mode suppresses the offline banner and the "unavailable offline" kicker on a stale cache', async () => {
            window.__MEDTRACKER_CLOUD__ = true;
            setOnline(window, false);
            const ts = Date.now() - 2 * 60 * 60 * 1000; // stale cache: banner/kicker stay in online copy
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: {
                        featureSettings: { ...FEATURES_MED_ONLY },
                        foodTargets: { calories: 0, carbs: 0, protein: 0, fat: 0 },
                        tabOrder: ['today', 'meds'],
                        weightUnitPreference: 'kg'
                    },
                    timestamp: ts
                }
            });

            await window.loadToday();

            const root = env.document.getElementById('today-content');
            expect(root.querySelector('.today-offline-banner')).toBeNull();
            const nextUp = root.querySelector('[data-section="next-up"]');
            expect(nextUp).not.toBeNull();
            // Normal (non-offline) copy — the vault simply has no scheduled dose.
            expect(nextUp.querySelector('.wg-empty__title').textContent).toBe('Nothing scheduled');
            expect(root.textContent).not.toContain('Offline —');
            expect(root.textContent).not.toContain('unavailable offline');
        });

        it('cloud mode renders the shared offline first-run state when offline with no cache at all', async () => {
            window.__MEDTRACKER_CLOUD__ = true;
            setOnline(window, false);
            window.MedTrackerDB = makeApiCache({}); // every key misses

            await window.loadToday();

            const root = env.document.getElementById('today-content');
            expect(root.querySelector('.wg-empty__title').textContent).toBe('No cached data yet');
            expect(root.textContent).not.toContain('Offline —');
        });
    });

    // Kit T6: the skeleton shows only on a cold start (no cache of any kind)
    // while the first fetch is in flight; a refetch that still leaves nothing
    // turns into an error with Retry instead of an endless skeleton.
    describe('cold start (no cache, online)', () => {
        it('paints the skeleton first, then an error with Retry once the refetch settles empty', async () => {
            setOnline(window, true);
            window.MedTrackerDB = makeApiCache({}); // every key misses, fetches cache nothing
            const realRender = window.TodayDashboard.renderToday;
            const painted = [];
            window.TodayDashboard.renderToday = (state, root, opts) => {
                const out = realRender(state, root, opts);
                painted.push({
                    skeleton: !!root.querySelector('.wg-skel'),
                    error: !!root.querySelector('.wg-error'),
                    settled: opts.settled,
                    offline: opts.offline
                });
                return out;
            };

            await window.loadToday();

            expect(painted.length).toBe(2);
            expect(painted[0]).toEqual({ skeleton: true, error: false, settled: false, offline: false });
            expect(painted[1]).toEqual({ skeleton: false, error: true, settled: true, offline: false });
            const root = env.document.getElementById('today-content');
            const retry = root.querySelector('.wg-error .wg-btn');
            expect(retry.textContent).toBe('Retry');
        });

        // bd med-4kmt.20: without an account the caches are empty at every start.
        it.each([true, false])('without an account, online %s: the skeleton until every read is done, never "Nothing scheduled" before the dose', async (online) => {
            window.document.documentElement.classList.add('wg-local-vault');
            setOnline(window, online);
            window.offlineAwareApiCall = async () => null;
            const rows = {};
            window.MedTrackerDB = makeApiCache(rows);
            const gate = makeDeferred();
            window.DataStore.fetchFresh = vi.fn(async (key) => {
                if (key === 'settings_bundle') {
                    const data = { featureSettings: { ...FEATURES_MED_ONLY }, foodTargets: {}, tabOrder: ['today', 'meds'], weightUnitPreference: 'kg' };
                    rows.settings_bundle = { data, timestamp: Date.now() };
                }
            });
            window.readPendingDoses = async () => [];
            window.cachedFetch = vi.fn(async (key) => {
                await gate.promise;
                if (key === 'next_intake') rows.next_intake = { data: { scheduled_at: new Date(Date.now() + 3600e3).toISOString(), medication_names: ['Aspirin'], medication_ids: [11] }, timestamp: Date.now() };
                return rows[key] || null;
            });
            const root = env.document.getElementById('today-content');
            const loading = window.loadToday();
            await vi.waitFor(() => expect(rows.settings_bundle).toBeDefined());
            await window.TodayLoader._todayRender(window.todayFoodKey(new Date())); // a refresh in between
            expect(root.querySelector('.wg-skel')).not.toBeNull();
            expect(root.textContent).not.toContain('Nothing scheduled');
            gate.resolve();
            await loading;
            expect(root.querySelector('.wg-skel')).toBeNull();
            expect(root.querySelector('[data-next="med"] .wg-row__title').textContent).toBe('Aspirin');
        });

        it.each(['the next dose', 'the doses due'])('without an account, %s cannot be read: an error with Retry, never "Nothing scheduled"', async (which) => {
            window.document.documentElement.classList.add('wg-local-vault');
            window.offlineAwareApiCall = async () => null;
            const rows = { settings_bundle: { data: { featureSettings: { ...FEATURES_MED_ONLY }, foodTargets: {}, tabOrder: ['today', 'meds'], weightUnitPreference: 'kg' }, timestamp: Date.now() } };
            window.MedTrackerDB = makeApiCache(rows);
            window.DataStore.fetchFresh = vi.fn(async () => null);
            const none = { data: { scheduled_at: null, medication_names: [] }, timestamp: Date.now() };
            let fails = true;
            window.readPendingDoses = async () => (fails && which === 'the doses due' ? null : []);
            window.cachedFetch = vi.fn(async (key) => {
                if (key !== 'next_intake') return null;
                if (fails && which === 'the next dose') throw new Error('read failed');
                rows.next_intake = none;
                return none;
            });
            const root = env.document.getElementById('today-content');
            await window.loadToday();
            expect(root.textContent).not.toContain('Nothing scheduled');
            expect(root.querySelector('.wg-error').textContent).toBe('Couldn’t load your day.Retry');
            fails = false;
            await window.loadToday();
            expect(root.querySelector('.wg-error')).toBeNull();
            expect(root.textContent).toContain('Nothing scheduled');
        });

        it('without an account, a next dose an invalidation threw away is read again: no error', async () => {
            window.document.documentElement.classList.add('wg-local-vault');
            window.offlineAwareApiCall = async () => null;
            const rows = { settings_bundle: { data: { featureSettings: { ...FEATURES_MED_ONLY }, foodTargets: {}, tabOrder: ['today', 'meds'], weightUnitPreference: 'kg' }, timestamp: Date.now() } };
            window.MedTrackerDB = makeApiCache(rows);
            window.DataStore.fetchFresh = vi.fn(async () => null);
            window.readPendingDoses = async () => [];
            let reads = 0;
            window.cachedFetch = vi.fn(async (key) => {
                if (key !== 'next_intake') return null;
                reads += 1;
                if (reads === 1) return { data: null }; // cached-fetch.js: superseded, nothing cached
                rows.next_intake = { data: { scheduled_at: null, medication_names: [] }, timestamp: Date.now() };
                return rows.next_intake;
            });
            const root = env.document.getElementById('today-content');
            await window.loadToday();
            expect(reads).toBe(2);
            expect(root.querySelector('.wg-error')).toBeNull();
            expect(root.textContent).toContain('Nothing scheduled');
        });

        it('a repaint while the first refetch is still in flight keeps the skeleton (no error flash)', async () => {
            setOnline(window, true);
            window.MedTrackerDB = makeApiCache({});
            const gate = makeDeferred();
            window.DataStore.fetchFresh = vi.fn(() => gate.promise); // first refetch never settles until released
            let tick = null;
            window.setInterval = (fn) => { tick = fn; return 42; };
            const realRender = window.TodayDashboard.renderToday;
            const painted = [];
            let signal = null;
            window.TodayDashboard.renderToday = (state, root, opts) => {
                const out = realRender(state, root, opts);
                painted.push({ skeleton: !!root.querySelector('.wg-skel'), error: !!root.querySelector('.wg-error') });
                if (signal) signal();
                return out;
            };

            const loading = window.loadToday();
            await vi.waitFor(() => expect(window.DataStore.fetchFresh).toHaveBeenCalled());
            const repainted = new Promise((resolve) => { signal = resolve; });
            tick();
            await repainted;
            expect(painted[painted.length - 1]).toEqual({ skeleton: true, error: false });

            signal = null;
            gate.resolve(null);
            await loading;
            expect(painted[painted.length - 1]).toEqual({ skeleton: false, error: true });
        });
    });

    // Next up's missed doses are the Meds pending set (bd med-ry7b.7):
    // features/meds.js readCachedPendingDoses paints, readPendingDoses (the
    // badge's read) refetches on every load. meds.js is not loaded here.
    // A drawing reads the caches, then waits for "Start here": without a check
    // the one begun first can finish last (bd med-4g8q).
    describe('an older drawing never replaces a newer one', () => {
        const NEXT = (names) => ({ data: { scheduled_at: names.length ? new Date(Date.now() + 3600e3).toISOString() : null, medication_names: names }, timestamp: Date.now() });
        const shown = () => env.document.getElementById('today-content').textContent;
        let caches;
        let gates; // one per drawing, in the order they began

        beforeEach(() => {
            setOnline(window, true);
            caches = {
                settings_bundle: { data: { featureSettings: { ...FEATURES_MED_ONLY }, foodTargets: {}, weightUnitPreference: 'kg' }, timestamp: Date.now() },
                next_intake: NEXT(['Aspirin'])
            };
            window.MedTrackerDB = makeApiCache(caches);
            gates = [];
            window.apiCall = vi.fn((url) => {
                if (url !== START_HERE_URL) return Promise.resolve(null);
                const gate = makeDeferred();
                gates.push(gate);
                return gate.promise;
            });
        });

        it('a dose taken meanwhile stays taken, and the older load still refetches', async () => {
            const older = window.loadToday();
            await vi.waitFor(() => expect(gates).toHaveLength(1));
            caches.next_intake = NEXT([]); // taken: nothing due any more
            const newer = window.TodayLoader._todayRender(window.todayFoodKey(new Date()));
            await vi.waitFor(() => expect(gates).toHaveLength(2));
            gates[1].resolve(null);
            await newer;
            expect(shown()).not.toContain('Aspirin');

            gates[0].resolve(null);
            // The older load goes on to its refetch and its settled drawing.
            await vi.waitFor(() => expect(gates).toHaveLength(3));
            expect(shown()).not.toContain('Aspirin');
            expect(window.DataStore.fetchFresh).toHaveBeenCalledWith('gamification_goal_line', expect.anything(), expect.anything());
            const draw = vi.spyOn(window.TodayDashboard, 'renderToday');
            gates[2].resolve(null);
            await older;
            expect(draw).toHaveBeenCalledTimes(1);
            expect(draw.mock.calls[0][2].settled).toBe(true);
        });

        it('across midnight, the drawing of the day before does not come back', async () => {
            const draw = vi.spyOn(window.TodayDashboard, 'renderToday');
            const before = window.TodayLoader._todayRender('food_2026-05-01_day');
            await vi.waitFor(() => expect(gates).toHaveLength(1));
            const after = window.TodayLoader._todayRender('food_2026-05-02_day');
            await vi.waitFor(() => expect(gates).toHaveLength(2));
            gates[1].resolve(null);
            await after;
            gates[0].resolve(null);
            await before;
            expect(draw).toHaveBeenCalledTimes(1);
        });

        it('a newer drawing that fails leaves the older one to be drawn', async () => {
            const key = window.todayFoodKey(new Date());
            const older = window.TodayLoader._todayRender(key);
            await vi.waitFor(() => expect(gates).toHaveLength(1));
            const newer = window.TodayLoader._todayRender(key);
            await vi.waitFor(() => expect(gates).toHaveLength(2));
            vi.spyOn(window.TodayDashboard, 'renderToday').mockImplementationOnce(() => { throw new Error('boom'); });
            gates[1].resolve(null);
            await expect(newer).rejects.toThrow('boom');
            gates[0].resolve(null);
            expect((await older).rendered).toBe(true);
            expect(shown()).toContain('Aspirin');
        });
    });

    describe('missed doses from the pending set', () => {
        it('renders a Missed row from the cached pending set and refetches it online', async () => {
            setOnline(window, true);
            const ts = Date.now() - 60 * 1000;
            const slot = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
            const rows = [{ occId: 'i1', medId: 11, name: 'Aspirin', plannedAt: slot, state: 'due' }];
            window.readCachedPendingDoses = vi.fn(async () => rows);
            window.readPendingDoses = vi.fn(async () => rows);
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: {
                        featureSettings: { ...FEATURES_MED_ONLY },
                        foodTargets: { calories: 0, carbs: 0, protein: 0, fat: 0 },
                        tabOrder: ['today', 'meds'],
                        weightUnitPreference: 'kg'
                    },
                    timestamp: ts
                },
                medications: { data: [{ id: 11, name: 'Aspirin' }], timestamp: ts }
            });

            await window.loadToday();

            const root = env.document.getElementById('today-content');
            const row = root.querySelector('[data-section="next-up"] [data-next="med-missed"]');
            expect(row).not.toBeNull();
            expect(row.querySelector('.wg-row__title').textContent).toBe('Aspirin');
            expect(window.readPendingDoses).toHaveBeenCalled();
            expect(window.apiCall).not.toHaveBeenCalledWith(expect.stringMatching(/^\/api\/doses/));
        });
    });

    describe('refetch in-flight guard coalesces concurrent loadToday calls', () => {
        it('a second loadToday() while the first is refetching does not issue a duplicate next-intake fetch', async () => {
            setOnline(window, true);
            const ts = Date.now() - 10 * 60 * 1000;
            // settings_bundle present ⇒ bootstrap.settings set ⇒ Phase-1 refresh skipped.
            // Only `medication` is enabled, so the only refetch work is the
            // next-intake fetch (no cachedFetch ⇒ falls through to apiCall).
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: { featureSettings: { ...FEATURES_MED_ONLY }, foodTargets: {}, tabOrder: [], weightUnitPreference: 'kg' },
                    timestamp: ts
                },
                next_intake: {
                    data: { scheduled_at: new Date(Date.now() + 3600e3).toISOString(), medication_names: ['Aspirin'], medication_ids: [11] },
                    timestamp: ts
                }
            });

            const deferred = makeDeferred();
            let nextIntakeCalls = 0;
            window.apiCall = vi.fn(async (url) => {
                if (typeof url === 'string' && url.includes('/api/medications/next-intake')) {
                    nextIntakeCalls += 1;
                    return deferred.promise;
                }
                return null;
            });

            const p1 = window.loadToday();
            // Flush microtasks so p1 reaches the awaiting refetch with the
            // in-flight guard set before the second call starts.
            await new Promise((r) => setTimeout(r, 0));
            expect(nextIntakeCalls).toBe(1);

            // Ten calls while the pass is in flight: none fetches now...
            const during = Array.from({ length: 10 }, () => window.loadToday());
            await new Promise((r) => setTimeout(r, 0));
            expect(nextIntakeCalls).toBe(1);

            // ...and together they cause exactly one rerun after it (bd med-sjsa).
            deferred.resolve({ scheduled_at: null, medication_names: [] });
            await Promise.all([p1, ...during]);
            expect(nextIntakeCalls).toBe(2);

            // The guard is released and nothing stays pending: a later visit
            // runs one pass of its own.
            await window.loadToday();
            expect(nextIntakeCalls).toBe(3);
        });

        // bd med-sjsa: the boot pull's eviction lands while Today's pass is
        // refetching; the pass's missing list predates it, and the refresh the
        // eviction asks for arrives during the pass. The rerun refetches the
        // evicted rows, so the tiles show values with no tab switch.
        it('a refresh during the pass refetches rows evicted meanwhile, after the pass', async () => {
            setOnline(window, true);
            const vitals = { ...FEATURES_MED_ONLY, bp: true, weight: true };
            window.featureSettings = { ...vitals };
            const ts = Date.now();
            const at = new Date(Date.now() - 3600e3).toISOString();
            const entries = {
                settings_bundle: {
                    data: { featureSettings: vitals, foodTargets: {}, tabOrder: [], weightUnitPreference: 'kg' },
                    timestamp: ts
                },
                bp: { data: { readingsRes: [{ id: 1, systolic: 120, diastolic: 80, measured_at: at }] }, timestamp: ts },
                weight: { data: { logsRes: [{ id: 2, weight: 90, measured_at: at }] }, timestamp: ts }
            };
            window.MedTrackerDB = makeApiCache(entries);
            const deferred = makeDeferred();
            window.apiCall = vi.fn(async (url) => (String(url).includes('/api/medications/next-intake') ? deferred.promise : null));
            window.DataStore.fetchFresh = vi.fn(async (key) => {
                if (key === 'bp') entries.bp = { data: { readingsRes: [{ id: 3, systolic: 135, diastolic: 85, measured_at: at }] }, timestamp: Date.now() };
                if (key === 'weight') entries.weight = { data: { logsRes: [{ id: 4, weight: 82.1, measured_at: at }] }, timestamp: Date.now() };
                return null;
            });

            const p1 = window.loadToday();
            await new Promise((r) => setTimeout(r, 0));
            // Both rows were present at the pass's start: not refetched.
            expect(window.DataStore.fetchFresh).not.toHaveBeenCalledWith('bp', expect.anything(), expect.anything());

            // The eviction, then the refresh it requests.
            delete entries.bp;
            delete entries.weight;
            const p2 = window.loadToday();
            await new Promise((r) => setTimeout(r, 0)); // p2 meets the in-flight pass

            deferred.resolve({ scheduled_at: null, medication_names: [] });
            await Promise.all([p1, p2]);

            const root = env.document.getElementById('today-content');
            expect(root.querySelector('[data-section="bp"] .wg-stat__value').textContent).toBe('135/85');
            expect(root.querySelector('[data-section="weight"] .wg-stat__value').textContent).toContain('82.1');
        });
    });

    // bd med-pn8g: Today is full of time-derived UI ("in Xh Ym", the tz
    // transition card, dose boundaries) that no data change ever invalidates.
    // loadToday installs a one-minute repaint tick that re-renders from the
    // caches already in hand. These tests capture the interval callback by
    // stubbing the JSDOM window's setInterval (vitest fake timers patch the
    // outer realm, not this nested window).
    // med-s93c (breakage review): a trackers list cached on an earlier day is
    // refetched only while the Trackers feature is on. Off, the list is never
    // replaced, so treating it as "past day" re-ran loadToday on every tick.
    describe('past-day trackers list', () => {
        const pastDayTrackers = () => ({
            data: [{ id: 't1', name: 'Water', day: '2020-01-01', timeZone: 'UTC' }],
            timestamp: Date.now() - 60 * 1000
        });

        it.each([[true, 1], [false, 0]])('trackers %s → %i offline refetch of the stale list', async (on, calls) => {
            setOnline(window, false);
            // The apishim's seam (web/cloud/js/apishim.js installApiShim sets
            // window.offlineAwareApiCall): reads are local, so Today refetches offline.
            window.offlineAwareApiCall = vi.fn(async () => null);
            window.featureSettings = { ...FEATURES_MED_ONLY, trackers: on };
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: { featureSettings: { ...FEATURES_MED_ONLY, trackers: on }, foodTargets: {}, tabOrder: ['today'], weightUnitPreference: 'kg' },
                    timestamp: Date.now()
                },
                trackers: pastDayTrackers()
            });

            await window.loadToday();

            const trackerFetches = window.DataStore.fetchFresh.mock.calls.filter((c) => c[0] === 'trackers');
            expect(trackerFetches).toHaveLength(calls);
        });

        // The reported loop: online, the minute repaint tick saw the stale list
        // as "past day" and re-ran loadToday on every tick while Trackers was off.
        it.each([[true, true], [false, false]])('online repaint tick, trackers %s → reloads Today: %s', async (on, reloads) => {
            setOnline(window, true);
            window.featureSettings = { ...FEATURES_MED_ONLY, trackers: on };
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: { featureSettings: { ...FEATURES_MED_ONLY, trackers: on }, foodTargets: {}, tabOrder: ['today'], weightUnitPreference: 'kg' },
                    timestamp: Date.now()
                },
                trackers: pastDayTrackers()
            });
            let tick = null;
            window.setInterval = (fn) => { tick = fn; return 42; };

            await window.loadToday();
            // The tick calls the global loadToday by name: swap in a spy so a
            // reload is counted, not run.
            const reload = vi.fn();
            window.loadToday = reload;
            tick();
            await vi.waitFor(() => expect(reload).toHaveBeenCalled(), { timeout: on ? 1000 : 200 })
                .then(() => true, () => false)
                .then((reloaded) => expect(reloaded).toBe(reloads));
        });
    });

    describe('wall-clock repaint tick', () => {
        // Renders Today offline from a warm cache and returns the captured tick
        // callback plus a spy wrapping renderToday (installed after the first
        // render, so it only sees repaints).
        async function loadAndCaptureTick() {
            setOnline(window, false);
            const ts = Date.now() - 10 * 60 * 1000;
            window.MedTrackerDB = makeApiCache({
                settings_bundle: {
                    data: {
                        featureSettings: { ...FEATURES_MED_ONLY },
                        foodTargets: { calories: 0, carbs: 0, protein: 0, fat: 0 },
                        tabOrder: ['today', 'meds'],
                        weightUnitPreference: 'kg'
                    },
                    timestamp: ts
                },
                next_intake: {
                    data: {
                        scheduled_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
                        medication_names: ['Aspirin'],
                        medication_ids: [11]
                    },
                    timestamp: ts
                }
            });

            let tick = null;
            let intervalMs = null;
            window.setInterval = (fn, ms) => { tick = fn; intervalMs = ms; return 42; };

            await window.loadToday();

            // Spy installed after the first render, so it only sees repaints.
            // `nextRender()` resolves on the next renderToday call: the tick
            // fires _todayRender without awaiting it, so there is no promise to
            // await and microtask-spinning would be flaky.
            const realRender = window.TodayDashboard.renderToday;
            let signal = null;
            const renderToday = vi.fn((state, root, opts) => {
                const out = realRender(state, root, opts);
                if (signal) signal();
                return out;
            });
            window.TodayDashboard.renderToday = renderToday;
            const nextRender = () => new Promise((resolve) => { signal = resolve; });
            return { tick, intervalMs, renderToday, nextRender };
        }

        it('re-renders about once a minute with a later now, without refetching', async () => {
            const { tick, intervalMs, renderToday, nextRender } = await loadAndCaptureTick();
            expect(typeof tick).toBe('function');
            expect(intervalMs).toBe(60 * 1000);

            // Advance the clock the loader reads so the repaint's `now` is
            // provably later than the initial render's.
            const realNow = window.Date.now;
            window.Date.now = () => realNow() + 90 * 60 * 1000;
            const painted = nextRender();
            tick();
            await painted;
            window.Date.now = realNow;

            expect(renderToday).toHaveBeenCalledTimes(1);
            expect(renderToday.mock.calls[0][2].now).toBeGreaterThan(realNow());
            // A tick repaints from cache only — revalidation stays event-driven.
            expect(window.DataStore.fetchFresh).not.toHaveBeenCalled();
            expect(refetchCalls(window)).toEqual([]);
        });

        it('is inert while a voice call is connecting or live', async () => {
            const { tick, renderToday } = await loadAndCaptureTick();

            // A repaint mid-connect would swap the call card back to an idle
            // trigger the user can tap into a second session.
            window.WGCallAgent = { getState: () => ({ state: 'connecting' }) };
            tick();
            await new Promise((r) => setTimeout(r, 0));
            expect(renderToday).not.toHaveBeenCalled();

            window.WGCallAgent = { getState: () => ({ state: 'idle' }) };
            tick();
            await new Promise((r) => setTimeout(r, 0));
            expect(renderToday).toHaveBeenCalledTimes(1);
        });

        it('is inert while the tab is hidden or another tab is current', async () => {
            const { tick, renderToday } = await loadAndCaptureTick();

            Object.defineProperty(env.document, 'hidden', { value: true, configurable: true });
            tick();
            await new Promise((r) => setTimeout(r, 0));
            expect(renderToday).not.toHaveBeenCalled();

            Object.defineProperty(env.document, 'hidden', { value: false, configurable: true });
            window.AppStore = { get: () => 'meds' };
            tick();
            await new Promise((r) => setTimeout(r, 0));
            expect(renderToday).not.toHaveBeenCalled();
        });

        it('repaints on visibilitychange so a backgrounded tab is current again immediately', async () => {
            const { renderToday, nextRender } = await loadAndCaptureTick();

            const painted = nextRender();
            env.document.dispatchEvent(new window.Event('visibilitychange'));
            await painted;

            expect(renderToday).toHaveBeenCalledTimes(1);
        });

        // bd med-dyov: a time zone plan waiting for Apply marks a step whose
        // time went by while the page stayed open, without reading the plan again.
        it.each(['minute tick', 'page visible again'])('a time zone plan left open marks the step that has passed: %s', async (way) => {
            const at = (min) => new Date(Date.now() + min * 60_000).toISOString();
            const step = (n, min) => ({ medication_id: 1, med_name: 'Metformin', step_number: n, scheduled_at: at(min), note: '' });
            const plan = { id: 1, status: 'PENDING_APPROVAL', old_tz: 'America/New_York', new_tz: 'Asia/Tokyo', created_at: at(-60) };
            window.apiCall = vi.fn(async (url) => (url === '/api/tz-plan/current' ? { plan, steps: [step(1, 30), step(2, 600)] } : null));
            window.eval(fs.readFileSync(TZ_PLAN_BANNER_JS, 'utf8'));
            await window.TZPlanBanner.refresh();
            const { tick, renderToday, nextRender } = await loadAndCaptureTick();
            const marks = () => [...env.document.querySelectorAll('#today-content .wg-tz-plan-card__steps li')].map((li) => li.textContent.endsWith('already past'));
            const planReads = () => window.apiCall.mock.calls.filter(([url]) => url === '/api/tz-plan/current').length;
            expect(marks()).toEqual([false, false]);

            const realNow = window.Date.now;
            window.Date.now = () => realNow() + 45 * 60_000;
            if (way === 'page visible again') {
                Object.defineProperty(env.document, 'hidden', { value: true, configurable: true });
                tick();
                await new Promise((r) => setTimeout(r, 0));
                expect(renderToday).not.toHaveBeenCalled();
                expect(marks()).toEqual([false, false]);
                Object.defineProperty(env.document, 'hidden', { value: false, configurable: true });
            }
            const painted = nextRender();
            if (way === 'minute tick') tick();
            else env.document.dispatchEvent(new window.Event('visibilitychange'));
            await painted;

            expect(marks()).toEqual([true, false]);
            expect(planReads()).toBe(1);
        });
    });

    describe('next-intake payload fetch error paths', () => {
        it('fetchNextIntakePayload maps a 204 (apiCall → true) to the empty-state sentinel and null otherwise', async () => {
            window.apiCall = vi.fn(async () => true);
            expect(await window.fetchNextIntakePayload()).toEqual({ scheduled_at: null, medication_names: [] });

            window.apiCall = vi.fn(async () => null);
            expect(await window.fetchNextIntakePayload()).toBeNull();

            const payload = { scheduled_at: '2026-06-10T09:00:00Z', medication_names: ['A'] };
            window.apiCall = vi.fn(async () => payload);
            expect(await window.fetchNextIntakePayload()).toEqual(payload);
        });

        it('loadNextIntakeCached swallows OfflineNoCacheError to null but rethrows other errors', async () => {
            window.OfflineNoCacheError = class OfflineNoCacheError extends Error {};

            window.cachedFetch = vi.fn(async () => { throw new window.OfflineNoCacheError('offline'); });
            expect(await window.loadNextIntakeCached()).toBeNull();

            window.cachedFetch = vi.fn(async () => { throw new Error('boom'); });
            await expect(window.loadNextIntakeCached()).rejects.toThrow('boom');
        });

        it('loadNextIntakeCached falls back to fetchNextIntakePayload when cachedFetch is unavailable', async () => {
            delete window.cachedFetch;
            window.apiCall = vi.fn(async () => ({ scheduled_at: '2026-06-10T09:00:00Z', medication_names: ['A'] }));

            const result = await window.loadNextIntakeCached();
            expect(result.data).toEqual({ scheduled_at: '2026-06-10T09:00:00Z', medication_names: ['A'] });
            expect(result.isFromCache).toBe(false);
            expect(window.apiCall).toHaveBeenCalledWith('/api/medications/next-intake');
        });
    });

    // med-8tur.2: the Goal Line payload is day-relative (weighed_today, cta,
    // BP recorded today) and no tag fires at midnight, so a payload whose day
    // key (getGoalLine's `day`, bucketed in its `time_zone` — the pinned
    // settings timezone) is not today in that zone counts as missing.
    describe('Goal Line day-relative refetch', () => {
        const GAM_ONLY = { medication: false, bp: false, weight: true, food: false, workout: false, health: false, gamification: true };
        const dayIn = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        function cacheWithGoalLine(day, timeZone) {
            return makeApiCache({
                settings_bundle: {
                    data: { featureSettings: { ...GAM_ONLY }, foodTargets: {}, tabOrder: [], weightUnitPreference: 'kg' },
                    timestamp: Date.now()
                },
                gamification_goal_line: {
                    data: { enabled: true, goal: { status: 'no_goal', coverage: {} }, workouts: { feature_on: false }, bp: { feature_on: false }, cta: 'weigh_in', day, time_zone: timeZone },
                    timestamp: Date.now()
                }
            });
        }
        const goalLineFetches = () => window.DataStore.fetchFresh.mock.calls.filter((c) => c[0] === 'gamification_goal_line');
        async function run(day, timeZone) {
            setOnline(window, true);
            window.featureSettings = { ...GAM_ONLY };
            window.MedTrackerDB = cacheWithGoalLine(day, timeZone);
            await window.loadToday();
        }

        it('refetches a Goal Line from an earlier day', async () => {
            await run('2000-01-01', null);
            expect(goalLineFetches().length).toBe(1);
            expect(goalLineFetches()[0][2]).toEqual(['gamification', 'weight', 'workout', 'bp', 'settings', 'medications', 'history']);
        });

        it('keeps a Goal Line whose day is today in its pinned zone', async () => {
            await run(dayIn('Pacific/Kiritimati'), 'Pacific/Kiritimati');
            expect(goalLineFetches().length).toBe(0);
        });

        it('judges the day in the pinned zone, not the device zone', async () => {
            // UTC+14 vs UTC-11: their calendar days never coincide.
            await run(dayIn('Pacific/Pago_Pago'), 'Pacific/Kiritimati');
            expect(goalLineFetches().length).toBe(1);
        });
    });
});

// bd med-tebc (testscenarios/common/offline-cold-open.yaml): account
// mode, the real app over the cloud shim. The boot pull's eviction (every
// record tag since med-0nnf) lands while another tab is current, so Today's
// rows are gone; then the device goes offline and Today opens. The shim
// answers from the local vault, so Fuel, Sleep and Steps still show the saved
// values, and nothing goes to the network.
describe('Today offline over the cloud shim — rows evicted on another tab', () => {
    let env;
    afterEach(() => { env.cleanup(); env = null; });

    const localDay = (offset) => {
        const d = new Date();
        d.setDate(d.getDate() - offset);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    it('Fuel, Sleep and Steps keep the saved values offline', async () => {
        const yesterday = localDay(1);
        // Record shapes as web/domain/vitals.js stores them: a sleep night
        // (store.SleepLog fields) and 'daystats-<day>' (store.DayStat).
        // wrapApiCallDirect mirrors cloud-boot.js / local-boot.js routing
        // apiCallDirect's /api/* into the shim (Workout's next-session read).
        env = loadCloudShimFrontendEnv({
            wrapApiCallDirect: true,
            seedRecords: {
                sleep: [{
                    recordId: `sleep_${yesterday}`, clientTs: Date.now(), deleted: false,
                    start_time: `${yesterday}T22:00:00Z`, end_time: `${yesterday}T23:59:00Z`, timezone_offset: 0,
                    day: yesterday, total_minutes: 420, deep_minutes: 80, user_modified: false
                }],
                daystats: [{ recordId: `daystats-${yesterday}`, clientTs: Date.now(), deleted: false, day: yesterday, steps: 8123, calories: 0, distance: 0 }]
            }
        });
        const { window, document } = env;
        // db.js ApiCache keeps the write time beside each entry (getWithMeta);
        // installApiCache's map plus a stamp map mirrors it.
        const cache = installApiCache(window);
        const stamps = new Map();
        const api = window.MedTrackerDB.ApiCache;
        const set = api.set;
        api.set = async (k, v) => { stamps.set(k, Date.now()); return set(k, v); };
        api.getWithMeta = async (k) => (cache.has(k) ? { data: cache.get(k), timestamp: stamps.get(k) ?? 0 } : null);
        const features = { medication: false, bp: false, weight: false, food: true, workout: true, health: true, gamification: false };
        for (const [name, enabled] of Object.entries(features)) {
            await window.apiCall(`/api/settings/features/${name}`, 'POST', { enabled });
        }
        window.featureSettings = { ...features };
        window.featureSettingsLoaded = true;
        window.eval(fs.readFileSync(TODAY_JS, 'utf8'));
        await window.apiCall('/api/food/log', 'POST', {
            eaten_at: `${localDay(0)}T00:01:00`, weight: 100, carbs: 20, protein: 5, fat: 2, calories: 130, name: 'Toast', barcode: '', per_100g: false
        });

        const tile = (section) => document.querySelector(`#today-content [data-section="${section}"] .wg-stat__value`)?.textContent;
        const openToday = async () => {
            window.AppStore.set('currentTab', 'today');
            await window.loadToday();
        };

        // Online: Today paints the saved values and caches its rows.
        setOnline(window, true);
        await openToday();
        expect(tile('fuel')).toBe('130');
        expect(tile('sleep')).toBe('7h 00m');
        expect(tile('steps')).toBe('8,123');

        // The user moves to Food; the boot eviction lands there (its refresh
        // goes to the current tab only, sync.js invalidateAndRefresh).
        window.AppStore.set('currentTab', 'food');
        await window.DataStore.invalidateTags(['food', 'health', 'workout']);

        // Radios off, Today opens: the shim still answers, the network is not asked.
        setOnline(window, false);
        window.fetch = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
        document.getElementById('today-content').replaceChildren();
        await openToday();
        expect.soft(tile('fuel')).toBe('130');
        expect.soft(tile('sleep')).toBe('7h 00m');
        expect.soft(tile('steps')).toBe('8,123');
        // Workout's next-session row (apiCallDirect) came back from the shim too.
        expect(await window.DataStore.getCached('workout_next')).not.toBeNull();
        expect(window.fetch).not.toHaveBeenCalled();
    });

    // A failed food read (apiCall → null) must not cache an empty day over
    // the saved one: the food spec returns null, so fetchFresh keeps the row.
    it('a failed food read leaves the cached day untouched', async () => {
        env = loadCloudShimFrontendEnv();
        const { window } = env;
        installApiCache(window);
        window.eval(fs.readFileSync(TODAY_JS, 'utf8'));
        await window.apiCall('/api/food/log', 'POST', {
            eaten_at: `${localDay(0)}T00:01:00`, weight: 100, carbs: 20, protein: 5, fat: 2, calories: 130, name: 'Toast', barcode: '', per_100g: false
        });
        const key = window.todayFoodKey(new Date());
        const spec = window.TodayLoader.todayFetchSpecs(key)[key];
        await window.DataStore.fetchFresh(key, spec.fetch, spec.tags);
        const saved = await window.DataStore.getCached(key);
        expect(saved.groups.flatMap((g) => g.logs).map((l) => l.calories)).toEqual([130]);

        const apiCall = window.apiCall;
        window.apiCall = (url, ...rest) => (String(url).startsWith('/api/food/log?') ? Promise.resolve(null) : apiCall(url, ...rest));
        expect(await window.DataStore.fetchFresh(key, spec.fetch, spec.tags)).toBeNull();
        expect(await window.DataStore.getCached(key)).toEqual(saved);
    });
});
