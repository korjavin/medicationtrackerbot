// ==================== Today view loading orchestration ====================
// Extracted from app.js (Plan 2026-06-10 "finish-app-js-split", Task 3).
//
// This file owns the *impure* loading layer for the Today dashboard: reading
// every Today cache from IndexedDB (_todayReadCaches), feeding the pure
// aggregator/renderer in features/today.js (window.TodayDashboard) via
// _todayRender, and the loadToday() refetch loop that revalidates each cache
// and re-renders. features/today.js stays a pure, side-effect-free contract
// (zero module-level state); this file is its orchestration shell.
//
// These functions remain global (script-tag loading) and rely on app.js +
// sibling globals at call time: apiCall, apiCallDirect, readPersistedTabOrder,
// window.DataStore, window.MedTrackerDB, window.TodayDashboard,
// window.MedicationUtils, window.WeightUnitState, window.cachedFetch,
// window.OfflineNoCacheError, window.featureSettings, window.featureSettingsLoaded,
// window.AppStore, window.weightUnitPreference, and features/meds.js's
// readPendingDoses / readCachedPendingDoses. switchTab()/reloadCurrentTab()
// (app.js) call loadToday() by bare name, resolved at call time.
//
// Shared helpers used outside the Today view keep their original global names:
// window.healthOverviewCacheKey (health.js, auth-bootstrap.js), todayFoodKey
// (food/*.js, auth-bootstrap.js), fetchNextIntakePayload (meds-history.js),
// and fetchSettingsBundle (tests). Public surface is mirrored on
// window.TodayLoader for discoverability; the bare function names are the live
// call path.

// module-state: the Today subscription handle (unsubscribe), the refetch
// in-flight guard (refreshInFlight) that coalesces concurrent loadToday() runs
// into one rerun after the pass (rerunPending), and the wall-clock repaint
// interval handle (repaintTick).
let _todayLoaderState = { unsubscribe: null, refreshInFlight: false, rerunPending: false, repaintTick: null, filled: false, unread: false, started: 0, drawn: 0 }; // module-state: Today subscription handle + refetch in-flight guard + pending rerun + repaint tick handle + a refetch has settled + it could not read what is due + number of the drawing last started / last drawn

function todayFoodKey(nowDate) {
    const d = nowDate || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `food_${y}-${m}-${day}_day`;
}

// /api/medications/next-intake returns 204 No Content when no dose is upcoming;
// apiCall coerces that into boolean `true`. Map it to an explicit empty-state
// object so fetchFresh caches the authoritative "no upcoming" result. Without
// this, a previously-cached reminder whose scheduled time drifted into the
// past (no change event fired — wall-clock time alone doesn't invalidate)
// would keep rendering in Today indefinitely.
// today.js nextMedCell treats a falsy
// scheduled_at as "missing", so the empty-state sentinel renders as no card.
async function fetchNextIntakePayload() {
    const res = await apiCall('/api/medications/next-intake');
    if (res === true) return { scheduled_at: null, medication_names: [] };
    return res && typeof res === 'object' ? res : null;
}

// next_intake freshness windows: revalidate after 5 min so the card cannot lag
// the schedule by more than a few minutes online; treat anything beyond 12 h
// as "stale" for the offline badge tone (longer than that and the schedule
// itself may no longer match reality after a TZ change or course edit).
const NEXT_INTAKE_FRESH_AFTER_MS = 5 * 60 * 1000;
const NEXT_INTAKE_STALE_AFTER_MS = 12 * 60 * 60 * 1000;

// Read-through wrapper for the Next Medication tile. Returns the same payload
// shape as fetchNextIntakePayload plus { fetchedAt, isFromCache, isStale } so
// Today can attach freshness metadata to the rendered cell. When cachedFetch
// is unavailable (e.g. tests that didn't load it) or throws OfflineNoCacheError,
// resolves to null so callers can fall back to the existing render path.
async function loadNextIntakeCached() {
    if (typeof window.cachedFetch !== 'function') {
        const data = await fetchNextIntakePayload();
        return data == null ? null : { data, fetchedAt: Date.now(), isFromCache: false, isStale: false };
    }
    try {
        const result = await window.cachedFetch('next_intake', '/api/medications/next-intake', {
            tags: ['history', 'medications'],
            freshAfterMs: NEXT_INTAKE_FRESH_AFTER_MS,
            staleAfterMs: NEXT_INTAKE_STALE_AFTER_MS,
            // No dose in the 12 h window (null; `true` from older servers) is
            // an answer, cached as the empty card: an absent one would let
            // Today's schedule fallback put back the dose just taken.
            // apiCallDirect throws on a failed read, so null is never an error.
            transform: (raw) => (raw && typeof raw === 'object' ? raw : { scheduled_at: null, medication_names: [] })
        });
        return result;
    } catch (err) {
        if (window.OfflineNoCacheError && err instanceof window.OfflineNoCacheError) {
            return null;
        }
        throw err;
    }
}

// Trackers card (med-1vy5.2): local-first read through cachedFetch — the
// cached list renders at once and revalidates in the background (progress and
// todayLogs are day-relative, so every Today load revalidates). Tile taps
// write the same key through DataStore.applyOptimistic. Resolves null when
// cachedFetch is missing or there is no cache offline.
async function loadTrackersCached() {
    if (typeof window.cachedFetch !== 'function') return null;
    try {
        return await window.cachedFetch('trackers', '/api/trackers', { tags: ['trackers'] });
    } catch (_) {
        return null;
    }
}

// Returns a timezone-qualified DataStore key for health overview so that a
// cached response from a prior timezone is never served as though it were
// current. The in-memory swrCaches object always uses the fixed property name
// 'health_overview'; only the IndexedDB key is qualified.
function healthOverviewCacheKey() {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? `health_overview_${tz}` : `health_overview_offset_${new Date().getTimezoneOffset()}`;
}
window.healthOverviewCacheKey = healthOverviewCacheKey;

// Fetchers for every key Today reads from IndexedDB. Calling fetchFresh with
// these tags both populates the cache and registers the key→tag mapping, so
// future tag invalidations can evict the entry.
// Next up's missed doses are not here: they are the Meds pending set, read
// through features/meds.js readPendingDoses / readCachedPendingDoses — the
// badge's and timeline's request, key and tags, so one optimistic flip
// repaints all three (bd med-ry7b.7).
function todayFetchSpecs(foodKey) {
    return {
        settings_bundle: {
            feature: null,
            tags: ['settings', 'food_targets', 'feature_settings'],
            fetch: fetchSettingsBundle
        },
        next_intake: {
            feature: 'medication',
            tags: ['history', 'medications'],
            fetch: fetchNextIntakePayload
        },
        bp: {
            feature: 'bp',
            tags: ['bp'],
            fetch: async () => {
                const [r, g, s] = await Promise.allSettled([
                    apiCall('/api/bp?days=60'),
                    apiCall('/api/bp/goal'),
                    apiCall('/api/bp/stats')
                ]);
                const readingsRes = r.status === 'fulfilled' ? r.value : null;
                const goalRes = g.status === 'fulfilled' ? g.value : null;
                const statsRes = s.status === 'fulfilled' ? s.value : null;
                if (readingsRes === null) return null;
                return { readingsRes, goalRes, statsRes };
            }
        },
        weight: {
            feature: 'weight',
            tags: ['weight'],
            fetch: async () => {
                const [l, g] = await Promise.allSettled([
                    apiCall('/api/weight?days=0&limit=1000'),
                    apiCall('/api/weight/goal')
                ]);
                const logsRes = l.status === 'fulfilled' ? l.value : null;
                const goalRes = g.status === 'fulfilled' ? g.value : null;
                if (logsRes === null) return null;
                return { logsRes, goalRes };
            }
        },
        workout_next: {
            feature: 'workout',
            tags: ['workout'],
            // Use apiCallDirect (which throws on error) so a legitimate null
            // server response ("no next workout") is distinguishable from a
            // transient failure. Only the former is cached as `{session: null}`;
            // errors return null so fetchFresh leaves the existing cache alone
            // and Today retries on the next visit.
            fetch: async () => {
                if (!window.apiCallDirect) return null;
                try {
                    const res = await window.apiCallDirect('/api/workout/sessions/next');
                    return res === null ? { session: null } : res;
                } catch (_e) {
                    return null;
                }
            }
        },
        [healthOverviewCacheKey()]: {
            feature: 'health',
            tags: ['health'],
            fetch: () => {
                const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone;
                const tzOffset = new Date().getTimezoneOffset();
                const tzParams = tzName
                    ? `?tz=${encodeURIComponent(tzName)}`
                    : `?tz_offset=${tzOffset}`;
                return apiCall(`/api/health/overview${tzParams}`, 'GET');
            }
        },
        [foodKey]: {
            feature: 'food',
            tags: ['food'],
            fetch: async () => {
                const dateStr = foodKey.replace(/^food_/, '').replace(/_day$/, '');
                const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone;
                const tzOffset = new Date(`${dateStr}T00:00:00`).getTimezoneOffset();
                const tzParams = tzName
                    ? `&tz=${encodeURIComponent(tzName)}`
                    : `&tz_offset=${tzOffset}`;
                const groups = await apiCall(`/api/food/log?date=${dateStr}${tzParams}`, 'GET');
                // apiCall returns null on failure: return null so fetchFresh
                // keeps the cached day instead of caching an empty one.
                return Array.isArray(groups) ? { groups } : null;
            }
        },
        gamification_goal_line: {
            // No feature gate: with Journey off the route still answers
            // {enabled:false, ed_safe}, which Today's weight cells obey (med-njny).
            // Goal Line hero (med-8tur.2). Only gamificationmilestone syncs
            // under 'gamification' (sync.js RECORD_TAGS: weightgoal→weight,
            // workoutsession→workout, bp→bp, settings→settings), so the card
            // evicts on its source tags too (medications/history for the
            // missed-dose line) or a synced edit repaints a stale card.
            // Mirrors the cache-keys.js registry entry.
            tags: ['gamification', 'weight', 'workout', 'bp', 'settings', 'medications', 'history'],
            // apiCall returns null on failure so fetchFresh leaves the cache alone.
            fetch: () => apiCall('/api/gamification/goal-line', 'GET')
        }
    };
}

// Shared settings-bundle fetcher — used by Today's refetch loop so that
// invalidations of `settings_bundle` re-hydrate food_targets and cross-device
// feature flags even when the user never opens the Settings tab.
async function fetchSettingsBundle() {
    const [featureSettingsRes, foodTargetsRes, bpReminderStatus, weightReminderStatus, settingsRes] = await Promise.all([
        apiCall('/api/settings/features', 'GET'),
        apiCall('/api/food/settings/targets', 'GET'),
        apiCall('/api/bp/reminder/status', 'GET'),
        apiCall('/api/weight/reminder/status', 'GET'),
        apiCall('/api/settings', 'GET')
    ]);
    // apiCall returns null on any GET failure (network, 5xx, 4xx). Without
    // /api/settings the bundle has no zone, so signal failure (as Settings' own
    // fetcher does) and DataStore.fetchFresh keeps the valid cached bundle
    // rather than overwriting it with blanks (bd med-wi09.19).
    if (settingsRes === null) {
        return null;
    }
    // tab_order is delivered via /api/bootstrap (no standalone GET endpoint);
    // preserve it from the existing cache so SWR re-writes don't drop the
    // user's saved Today card order. Fall back to localStorage so invalidations
    // of settings_bundle (timezone update, feature toggle, change-stream
    // 'settings' events) don't wipe tabOrder before this fetch runs.
    let tabOrder = null;
    try {
        const existing = await window.DataStore.getCached('settings_bundle');
        if (existing && Array.isArray(existing.tabOrder)) tabOrder = existing.tabOrder;
    } catch (_) { /* no cache available — leave tabOrder null */ }
    if (!tabOrder) tabOrder = readPersistedTabOrder();
    return {
        featureSettings: featureSettingsRes || {},
        tabOrder,
        timezone: settingsRes?.timezone || '',
        timezoneSource: settingsRes?.timezone_source || '',
        serverTime: settingsRes?.server_time || '',
        serverTimezone: settingsRes?.server_timezone || '',
        dismissedTzSuggestion: settingsRes?.dismissed_tz_suggestion || '',
        weightUnitPreference: settingsRes?.weight_unit_preference || window.weightUnitPreference || 'kg',
        foodTargets: {
            calories: foodTargetsRes?.calories || 0,
            carbs: foodTargetsRes?.carbs || 0,
            protein: foodTargetsRes?.protein || 0,
            fat: foodTargetsRes?.fat || 0
        },
        bpReminderStatus: bpReminderStatus || { enabled: false },
        weightReminderStatus: weightReminderStatus || { enabled: false }
    };
}

async function _todayReadCaches(foodKey) {
    const bootstrap = { features: window.featureSettings || {} };
    const swrCaches = {};
    let cardOrder = null;
    // Tracks the *most recent* write among all caches we read. Null means no
    // cache entry of any kind exists yet (firstRun gate in _todayRender).
    let latestCacheTimestamp = null;
    const trackTs = (ts) => {
        if (!Number.isFinite(ts)) return;
        if (latestCacheTimestamp === null || ts > latestCacheTimestamp) {
            latestCacheTimestamp = ts;
        }
    };
    try {
        const cacheStore = window.MedTrackerDB?.ApiCache;
        const readMeta = cacheStore && typeof cacheStore.getWithMeta === 'function'
            ? (key) => cacheStore.getWithMeta(key).catch(() => null)
            : null;
        const hoKey = healthOverviewCacheKey();
        if (readMeta) {
            const keys = ['settings_bundle', 'next_intake', 'medications', 'bp', 'weight', 'workout_next', hoKey, foodKey, 'gamification_goal_line'];
            const metas = await Promise.all(keys.map(readMeta));
            const [bundleM, nextIntakeM, medsM, bpM, weightM, workoutM, healthM, foodM, gamM] = metas;
            if (bundleM?.data) {
                bootstrap.features = bundleM.data.featureSettings || bootstrap.features;
                bootstrap.settings = { food_targets: bundleM.data.foodTargets };
                if (Array.isArray(bundleM.data.tabOrder)) cardOrder = bundleM.data.tabOrder;
                // Hydrate the saved weight unit so cross-device/bot changes that
                // refreshed settings_bundle (without the user opening Settings)
                // are reflected in Today/Weight renderers, which read window
                // .weightUnitPreference synchronously.
                const cachedUnit = bundleM.data.weightUnitPreference;
                if (cachedUnit === 'kg' || cachedUnit === 'lb') {
                    if (window.weightUnitPreference !== cachedUnit) {
                        window.WeightUnitState.applyAuthoritative(cachedUnit);
                    }
                }
            }
            if (nextIntakeM?.data) {
                bootstrap.next_intake = nextIntakeM.data;
                if (Number.isFinite(nextIntakeM.timestamp)) {
                    bootstrap.__next_intake_meta = {
                        fetchedAt: nextIntakeM.timestamp,
                        isStale: (Date.now() - nextIntakeM.timestamp) > NEXT_INTAKE_STALE_AFTER_MS
                    };
                }
            }
            // Medications list — feeds the Today next-dose tile's offline
            // fallback when next_intake is missing or stale (the schedule
            // parser is fully client-side, so the tile can compute its own
            // upcoming dose from the cached list).
            if (Array.isArray(medsM?.data)) {
                bootstrap.medications = medsM.data;
                if (Number.isFinite(medsM.timestamp)) {
                    bootstrap.__medications_meta = {
                        fetchedAt: medsM.timestamp,
                        isStale: (Date.now() - medsM.timestamp) > NEXT_INTAKE_STALE_AFTER_MS
                    };
                }
            }
            if (bpM?.data) {
                bootstrap.bp = {
                    readings: bpM.data.readingsRes || [],
                    goal: bpM.data.goalRes || {},
                    stats: bpM.data.statsRes || {}
                };
            }
            if (weightM?.data) {
                bootstrap.weight = {
                    logs: weightM.data.logsRes || [],
                    goal: weightM.data.goalRes || {}
                };
            }
            if (workoutM?.data) swrCaches.workout_next = workoutM.data;
            if (healthM?.data) swrCaches.health_overview = healthM.data;
            if (foodM?.data) {
                const groups = Array.isArray(foodM.data.groups) ? foodM.data.groups : [];
                swrCaches.food_today = { groups };
            }
            if (gamM?.data) swrCaches.gamification_goal_line = gamM.data;
            const trackersM = await readMeta('trackers');
            if (Array.isArray(trackersM?.data)) swrCaches.trackers = trackersM.data;
            for (let i = 0; i < keys.length; i++) {
                const m = metas[i];
                if (!m) continue;
                trackTs(m.timestamp);
            }
        } else if (window.DataStore && typeof window.DataStore.getCached === 'function') {
            const keys = ['settings_bundle', 'next_intake', 'medications', 'bp', 'weight', 'workout_next', hoKey, foodKey, 'gamification_goal_line'];
            const [bundle, nextIntake, meds, bp, weight, workout, health, food, gam] = await Promise.all(
                keys.map((k) => window.DataStore.getCached(k).catch(() => null))
            );
            if (bundle) {
                bootstrap.features = bundle.featureSettings || bootstrap.features;
                bootstrap.settings = { food_targets: bundle.foodTargets };
                if (Array.isArray(bundle.tabOrder)) cardOrder = bundle.tabOrder;
                const cachedUnit = bundle.weightUnitPreference;
                if (cachedUnit === 'kg' || cachedUnit === 'lb') {
                    if (window.weightUnitPreference !== cachedUnit) {
                        window.WeightUnitState.applyAuthoritative(cachedUnit);
                    }
                }
            }
            if (nextIntake) bootstrap.next_intake = nextIntake;
            if (Array.isArray(meds)) bootstrap.medications = meds;
            if (bp) {
                bootstrap.bp = {
                    readings: bp.readingsRes || [],
                    goal: bp.goalRes || {},
                    stats: bp.statsRes || {}
                };
            }
            if (weight) {
                bootstrap.weight = {
                    logs: weight.logsRes || [],
                    goal: weight.goalRes || {}
                };
            }
            if (workout) swrCaches.workout_next = workout;
            if (health) swrCaches.health_overview = health;
            if (food) {
                const groups = Array.isArray(food.groups) ? food.groups : [];
                swrCaches.food_today = { groups };
            }
            if (gam) swrCaches.gamification_goal_line = gam;
            const trackers = await window.DataStore.getCached('trackers').catch(() => null);
            if (Array.isArray(trackers)) swrCaches.trackers = trackers;
        }
        // Next up's missed doses: the cached Meds pending set (bd med-ry7b.7).
        const pending = typeof readCachedPendingDoses === 'function' ? await readCachedPendingDoses() : null;
        if (Array.isArray(pending)) bootstrap.intake_history = pending;
    } catch (_) { /* best-effort — render whatever we have */ }
    // Register key→tag mappings for every Today cache we just read directly
    // from IndexedDB. CacheKeys.registerAll now wires the static keys at
    // boot, but this loop covers the dynamic-keyed entries built from
    // todayFetchSpecs (food/health-overview today keys) so a feature save's
    // invalidateTags(['food']) etc. evicts them even on cached-start /
    // reload paths. todayFetchSpecs owns the canonical key→tags map;
    // reusing it keeps registration in sync with fetcher tags in one place.
    if (window.DataStore && typeof window.DataStore.registerTags === 'function') {
        try {
            const specs = todayFetchSpecs(foodKey);
            for (const key of Object.keys(specs)) {
                window.DataStore.registerTags(key, specs[key].tags || []);
            }
        } catch (_) { /* best-effort — invalidation will fall back to a no-op */ }
    }
    // Fall back to localStorage so Today renders in the user's saved order
    // even if the settings_bundle cache was invalidated since last render.
    if (!cardOrder) {
        const persisted = readPersistedTabOrder();
        if (persisted) cardOrder = persisted;
    }
    return { bootstrap, swrCaches, latestCacheTimestamp, cardOrder };
}

// True when the cached Goal Line belongs to an earlier local day (its payload
// is day-relative). Compared on getGoalLine's own day key: payload.day is
// localDayString(now, timeZone) and payload.time_zone the zone it used (the
// pinned settings timezone, else the device's) — re-derived here the same way
// (en-CA → YYYY-MM-DD). A payload without a day key is treated as current.
function _todayGoalLineFromPastDay(swrCaches) {
    const gl = swrCaches && swrCaches.gamification_goal_line;
    if (!gl || typeof gl.day !== 'string') return false;
    let today;
    try {
        today = new Intl.DateTimeFormat('en-CA', {
            timeZone: gl.time_zone || undefined, year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date());
    } catch (_) { return false; } // unknown zone string — leave revalidation event-driven
    return gl.day !== today;
}

// Same idea for the trackers list: each item carries the account-local day
// (and zone) its progress/todayLogs describe. Never "past day" while Trackers
// is off (med-s93c): the list is not refetched then, so a stale one would ask
// for a loadToday on every repaint tick, forever.
function _todayTrackersFromPastDay(swrCaches) {
    if (window.featureSettings && window.featureSettings.trackers !== true) return false;
    const list = swrCaches && swrCaches.trackers;
    const t = Array.isArray(list) ? list.find((x) => x && typeof x.day === 'string' && x.timeZone) : null;
    if (!t) return false;
    try {
        return t.day !== new Intl.DateTimeFormat('en-CA', {
            timeZone: t.timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date());
    } catch (_) { return false; }
}

async function _todayRender(foodKey, settled) {
    // loadToday's post-await continuations and the repaint tick can outlive the
    // page (jsdom teardown removes `document`): bail instead of throwing.
    if (typeof document === 'undefined') return { rendered: false };
    const root = document.getElementById('today-content');
    const local = document.documentElement.classList.contains('wg-local-vault');
    if (!root || !window.TodayDashboard) return { rendered: false };
    const mine = ++_todayLoaderState.started;
    const { bootstrap, swrCaches, latestCacheTimestamp, cardOrder } = await _todayReadCaches(foodKey);
    const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
    const nowMs = Date.now();
    // Hand the schedule helpers to the aggregator so the meds tile can compute
    // its own fallback next-dose from bootstrap.medications when next_intake is
    // missing or stale (e.g. relaunch-while-offline). Helpers live on
    // features/medication-utils.js as window.MedicationUtils.* — pass explicitly
    // to keep today.js side-effect-free for tests.
    const state = window.TodayDashboard.aggregateToday(bootstrap, swrCaches, nowMs, {
        getNextScheduledDate: window.MedicationUtils.getNextScheduledDate,
        parseMedicationSchedule: window.MedicationUtils.parseMedicationSchedule
    });
    // Without an account (`local`) the caches start empty with each page (db.js)
    // and fill one by one: until the first refetch has settled, and when it could
    // not read what is due, a card with nothing in it would say that there are no
    // doses (bd med-4kmt.20). Its reads need no network.
    if (settled) _todayLoaderState.filled = true;
    if (latestCacheTimestamp === null || (local && (!_todayLoaderState.filled || _todayLoaderState.unread))) {
        // No cached entry of any kind means bootstrap has never loaded on this
        // device — renderToday shows the cold-start skeleton (T6), the offline
        // state, or (once the refetch has settled) an error with Retry, rather
        // than a grid of empty cards. Empty but cached bootstrap (new account
        // with no data yet) still renders the layout with its empty states.
        state.__firstRun = true;
    }
    // W3 "Start here" (bd med-ta2n.3): a local vault read on every render, so
    // a module's row goes the moment its first record lands. No cache: any
    // failure (no shim route) just means no block.
    state.startHere = await Promise.resolve()
        .then(() => apiCall('/api/today/start-here', 'GET'))
        .catch(() => null);
    // An older drawing never replaces a newer one: its caches were read before
    // (bd med-4g8q). Compared with what was drawn, not started: a newer one that
    // fails must not take the only drawing with it. The caller goes on as usual.
    if (mine > _todayLoaderState.drawn) {
        window.TodayDashboard.renderToday(state, root, { now: nowMs, cardOrder, offline: !online && !local, settled: settled === true });
        _todayLoaderState.drawn = mine;
    }
    return { rendered: true, local, bootstrap, swrCaches, online };
}

// Today is full of time-derived UI that no data change ever invalidates: the
// "in Xh Ym" next-dose kicker, the timezone-transition card past its last step,
// dose-boundary states. Nothing dispatches an event when the wall clock simply
// moves, so a tab left open keeps painting the past. One minute-ish tick
// re-renders from the caches already in hand via _todayRender. The one
// exception: a Goal Line payload fetched on an earlier local day makes the tick
// call loadToday once to refetch it (otherwise revalidation stays event-driven).
const TODAY_REPAINT_INTERVAL_MS = 60 * 1000;

async function loadToday() {
    const foodKey = todayFoodKey(new Date());
    const ctx = await _todayRender(foodKey);
    if (!ctx.rendered) return;

    if (!_todayLoaderState.unsubscribe && typeof window.TodayDashboard.subscribe === 'function') {
        _todayLoaderState.unsubscribe = window.TodayDashboard.subscribe({
            onRefresh: (payload) => {
                // 'bootstrap' and 'datastore' sources already trigger reloadCurrentTab
                // via the app-level BOOTSTRAP_UPDATED handler and DataStore's
                // window.requestTabRefresh call; re-invoking loadToday() here would
                // render twice and bypass the modal/editing deferral done by the
                // debounced app-level path. Keep 'online'/'offline' so the offline
                // banner updates without waiting for a data change.
                const source = payload && payload.source;
                if (source === 'bootstrap' || source === 'datastore') return;
                if (window.AppStore && window.AppStore.get('currentTab') === 'today') {
                    loadToday();
                }
            }
        });
    }

    // Wall-clock repaint tick — see TODAY_REPAINT_INTERVAL_MS above. Set up once
    // alongside the subscription and kept for the life of the page (the
    // subscription is never torn down either). Inert while the tab is hidden or
    // another tab is current; the visibilitychange re-render covers the ticks a
    // backgrounded tab's throttled timers slept through. The food key is
    // recomputed per tick so a repaint across midnight reads the new day.
    // `document` is gone when jsdom teardown lands during the awaits above
    // (med-i7v5): skip the tick setup instead of throwing an unhandled rejection.
    if (!_todayLoaderState.repaintTick && typeof document !== 'undefined') {
        const repaint = () => {
            if (typeof document !== 'undefined' && document.hidden) return;
            if (!window.AppStore || window.AppStore.get('currentTab') !== 'today') return;
            // Don't repaint under a live voice call. renderToday rebuilds the
            // call card; mountCard now reattaches live state for the whole
            // in-flight window ('connecting' included, med-k8m6), so this is
            // belt-and-braces — skipping the repaint also avoids churning the
            // card's DOM under an active session. Match the live states
            // explicitly: 'error' sticks until the next call, so a `!== 'idle'`
            // test left one failed call killing the repaint tick (and the
            // visibilitychange re-render) for the rest of the session.
            const call = window.WGCallAgent && typeof window.WGCallAgent.getState === 'function'
                ? window.WGCallAgent.getState()
                : null;
            if (call && (call.state === 'connecting' || call.state === 'in_call')) return;
            // Settled only once no refetch is in flight — a cold start keeps its
            // skeleton until the first refetch finishes, never error + Retry.
            _todayRender(todayFoodKey(new Date()), !_todayLoaderState.refreshInFlight).then((rctx) => {
                // The Goal Line payload is day-relative (weighed_today, cta, BP
                // recorded today, this week's workouts) and no tag fires at
                // midnight — a payload fetched on an earlier local day refetches.
                if (rctx && rctx.rendered && rctx.online
                    && (_todayGoalLineFromPastDay(rctx.swrCaches) || _todayTrackersFromPastDay(rctx.swrCaches))) loadToday();
            });
        };
        _todayLoaderState.repaintTick = setInterval(repaint, TODAY_REPAINT_INTERVAL_MS);
        document.addEventListener('visibilitychange', repaint);
    }

    // Refetch any cache that's missing — e.g. just evicted by a change poll.
    // Without this, a local mutation that clears next_intake would leave Today
    // showing "missing" until the user navigates away and back. fetchFresh
    // also registers tags so future invalidations work correctly.
    // With the apishim installed (account and local mode) every Today read is
    // answered from the local vault, so the pass runs offline too: a row the
    // boot eviction removed on another tab comes back with no network
    // (bd med-tebc; same test as cached-fetch.js isOnline). Without the shim,
    // offline stops here.
    const localReads = typeof window.offlineAwareApiCall === 'function';
    if ((!ctx.online && !localReads) || !window.DataStore) return;
    // A refresh asked for while a pass is in flight may follow an eviction the
    // pass's missing list predates: it reruns once after the pass, however
    // many calls arrived meanwhile (bd med-sjsa).
    if (_todayLoaderState.refreshInFlight) {
        _todayLoaderState.rerunPending = true;
        return;
    }
    const specs = todayFetchSpecs(foodKey);
    _todayLoaderState.refreshInFlight = true;
    let bootstrap = ctx.bootstrap;
    let swrCaches = ctx.swrCaches;
    try {
        // Phase 1: if the settings bundle was invalidated (e.g. a cross-device
        // feature flip just came through the change stream), refresh it first
        // so Phase 2 sees the freshly-enabled features. Without this, a
        // false→true flip renders the newly-visible card as empty until a
        // second loadToday() pass fetches its data.
        if (!bootstrap.settings) {
            await window.DataStore.fetchFresh(
                'settings_bundle',
                specs.settings_bundle.fetch,
                specs.settings_bundle.tags
            ).catch(() => {});
            const refreshed = await _todayReadCaches(foodKey);
            bootstrap = refreshed.bootstrap;
            swrCaches = refreshed.swrCaches;
            // Fresh flags reach the window.featureSettings readers too (the
            // doctor brief's Trackers row, med-s93c), not only Today's render.
            const fresh = await window.DataStore.getCached('settings_bundle').catch(() => null);
            if (fresh && fresh.featureSettings && window.SettingsState) {
                window.SettingsState.applyBootstrapFeatures(fresh.featureSettings);
            }
        }

        // Prefer the per-render features map (sourced from cached settings_bundle)
        // over the in-memory featureSettings global. On cached-start / offline
        // boot paths, featureSettingsLoaded is false but cached features still
        // tell us which cards Today will omit — without this, we'd refetch
        // disabled bp/food/workout/health caches even though their cards aren't
        // rendered.
        const renderFeatures = (bootstrap && bootstrap.features) || null;
        const isFeatureDisabled = (feature) => {
            if (!feature) return false;
            if (renderFeatures && Object.prototype.hasOwnProperty.call(renderFeatures, feature)) {
                return !renderFeatures[feature];
            }
            if (window.featureSettingsLoaded) {
                return !window.featureSettings[feature];
            }
            return false;
        };
        // Treat the `{ scheduled_at: null }` empty-state sentinel as "missing"
        // for presence. The endpoint's 12-hour window is wall-clock-based, so a
        // dose that started >12h away can drift into the window with no change
        // event firing — relying on cached sentinel presence alone would keep
        // the card hidden indefinitely until some unrelated invalidation ran.
        const hoKey = healthOverviewCacheKey();
        const presence = {
            bp: !!bootstrap.bp,
            weight: !!bootstrap.weight,
            workout_next: !!swrCaches.workout_next,
            [hoKey]: !!swrCaches.health_overview,
            [foodKey]: !!swrCaches.food_today,
            gamification_goal_line: !!swrCaches.gamification_goal_line && !_todayGoalLineFromPastDay(swrCaches)
        };
        const missing = Object.keys(presence).filter((k) => {
            if (presence[k]) return false;
            const spec = specs[k];
            if (!spec) return false;
            // Skip fetches for features the user has disabled — Today omits those
            // cards entirely, so hitting the endpoint would be wasted work.
            if (isFeatureDisabled(spec.feature)) return false;
            return true;
        });
        // Food can be written from outside this client (Telegram /food and /intake
        // commands), and bootstrap advances the change cursor without including
        // today's food log payload — so a bot write between sessions leaves a
        // stale `food_<date>_day` cache that the change-poll never invalidates.
        // Always refetch food while Today is mounted so calories stay in sync
        // with the Food section (which already does true SWR). Online only.
        if (ctx.online && !missing.includes(foodKey) && specs[foodKey] && !isFeatureDisabled(specs[foodKey].feature)) {
            missing.push(foodKey);
        }
        // next_intake goes through cachedFetch so the helper's SWR window
        // (5 min) handles wall-clock drift without forcing a network call on
        // every render. cachedFetch returns cached instantly when fresh and
        // background-revalidates; on offline / 5xx it keeps cached.
        const nextIntakePromise = isFeatureDisabled('medication')
            ? Promise.resolve(null)
            : loadNextIntakeCached().catch(() => null);
        // The pending set likewise: doses come due (and get confirmed from a
        // reminder) with no event on this device, so Next up's missed rows
        // refetch on every Today load.
        const pendingPromise = isFeatureDisabled('medication') || typeof readPendingDoses !== 'function'
            ? Promise.resolve(null)
            : readPendingDoses().catch(() => null);
        const otherFetches = missing.length > 0
            ? Promise.allSettled(missing.map((k) => window.DataStore.fetchFresh(k, specs[k].fetch, specs[k].tags)))
            : Promise.resolve([]);
        // A list from an earlier day refetches outright (cachedFetch would
        // repaint the stale one first and revalidate in the background).
        const trackersPromise = isFeatureDisabled('trackers')
            ? Promise.resolve(null)
            : _todayTrackersFromPastDay(swrCaches)
            ? window.DataStore.fetchFresh('trackers', () => apiCall('/api/trackers', 'GET'), ['trackers']).catch(() => null)
            : loadTrackersCached();
        const [intake, pending, others] = await Promise.all([nextIntakePromise, pendingPromise, otherFetches, trackersPromise]);
        // Nothing due is an answer; no data is a failed read with nothing cached, or
        // one an invalidation threw away: only a second read tells them apart.
        let unread = false;
        if (!ctx.local) {
            // With an account the caches outlive the page: they are shown.
        } else if (isFeatureDisabled('medication')) {
            const spec = specs.workout_next;
            unread = others[missing.indexOf('workout_next')]?.value === null
                && await window.DataStore.fetchFresh('workout_next', spec.fetch, spec.tags).catch(() => null) === null;
        } else {
            const none = (result) => result == null || result.data == null;
            // While a dose is being written every read is thrown away: that says
            // nothing, and the write's end loads Today again.
            const writing = () => !!window.DataStore.hasPendingOptimistic?.('next_intake');
            const held = writing();
            unread = pending === null || (none(intake) && none(await loadNextIntakeCached().catch(() => null)));
            if (held || writing()) unread = _todayLoaderState.unread;
        }
        _todayLoaderState.unread = unread;
    } finally {
        _todayLoaderState.refreshInFlight = false;
    }
    if (window.AppStore && window.AppStore.get('currentTab') === 'today') {
        await _todayRender(foodKey, true);
    }
    if (_todayLoaderState.rerunPending) {
        _todayLoaderState.rerunPending = false;
        await loadToday();
    }
}

// Public surface mirror for discoverability. The bare function names above are
// the live call path: app.js switchTab()/reloadCurrentTab() call loadToday();
// food/*.js + auth-bootstrap.js call todayFoodKey()/loadToday(); health.js +
// auth-bootstrap.js call window.healthOverviewCacheKey(); meds-history.js calls
// fetchNextIntakePayload(); tests reach fetchSettingsBundle() by name.
window.TodayLoader = {
    loadToday,
    fetchNextIntakePayload,
    loadNextIntakeCached,
    loadTrackersCached,
    fetchSettingsBundle,
    todayFetchSpecs,
    todayFoodKey,
    healthOverviewCacheKey,
    _todayRender,
    _todayReadCaches
};
