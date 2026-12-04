// core/cache-keys.js
// Centralized registry of every key that lives in the `api_cache` Dexie store.
// The registry is the single source of truth for:
//   - what cache keys exist
//   - which invalidation tag each key belongs to
//   - what freshness windows (freshAfterMs / staleAfterMs) it should use
// Loaded before data-store.js; `CacheKeys.registerAll(window.DataStore)` is
// called once at boot so tag-based invalidation works regardless of which
// feature has already executed its first loader.

(function () {
    const HOUR_MS = 60 * 60 * 1000;
    const DAY_MS = 24 * HOUR_MS;

    // Static (literal-keyed) cache entries. One entry per concrete key.
    const STATIC_KEYS = {
        medications: {
            key: 'medications',
            tag: 'medications',
            staleAfterMs: DAY_MS,
            description: 'Medications list (food-targets-aware).'
        },
        next_intake: {
            key: 'next_intake',
            tag: 'medications',
            freshAfterMs: 5 * 60 * 1000,
            staleAfterMs: 12 * HOUR_MS,
            description: 'Today screen next-medication tile.'
        },
        bp: {
            key: 'bp',
            tag: 'bp',
            staleAfterMs: 3 * DAY_MS,
            description: 'Bundled BP readings + goal + stats.'
        },
        weight: {
            key: 'weight',
            tag: 'weight',
            staleAfterMs: 3 * DAY_MS,
            description: 'Bundled weight logs + goal.'
        },
        workout_next: {
            key: 'workout_next',
            tag: 'workout',
            description: 'Next planned workout payload.'
        },
        workout_history: {
            key: 'workout_history',
            tag: 'workout',
            description: 'Workout history list.'
        },
        workout_groups: {
            key: 'workout_groups',
            tag: 'workout',
            description: 'Workout groups + variants.'
        },
        workout_plans: {
            key: 'workout_plans',
            tag: 'workout',
            description: 'Plans tab read (GET /api/workout/plans): every plan with its days, next slot and last-done.'
        },
        workout_stats: {
            key: 'workout_stats',
            tag: 'workout',
            description: 'Workout stats sub-tab payload.'
        },
        workout_records: {
            key: 'workout_records',
            tag: 'workout',
            description: 'Progress Records read (GET /api/workout/records): record set per lift, newest first; range-free.'
        },
        exercise_library: {
            key: 'exercise_library',
            tag: 'exercise_library',
            description: 'Exercise library list. Tagged separately from workout-session caches so a workout-log mutation does not evict the library.'
        },
        food_products_cache: {
            key: 'food_products_cache',
            tag: 'food',
            staleAfterMs: 7 * DAY_MS,
            description: 'Food products lookup cache.'
        },
        food_targets: {
            key: 'food_targets',
            tag: null,
            description: 'Food macro targets (calories/carbs/protein/fat). Invalidated indirectly via settings_bundle tagged with food_targets; the row itself is overwritten on each save.'
        },
        diary_notes: {
            key: 'diary_notes',
            // Dual-tag registration: the backend's diary_notes triggers (migration
            // 041) emit change_events with tag='notes', so the change-poll loop
            // invalidates via 'notes'. The Vitals UI separately invalidates
            // 'health-notes' on note create/delete (features/health.js). Both
            // tags must evict this key, or a cookie-only auth path that skips
            // hydrateSectionsFromDexie leaves the row registered under only one
            // side and stale notes survive the other invalidation.
            tag: ['notes', 'health-notes'],
            description: 'Vitals diary notes.'
        },
        settings_bundle: {
            key: 'settings_bundle',
            tag: null,
            description: 'Settings bundle. Never invalidated, only replaced.'
        },
        gamification: {
            key: 'gamification',
            tag: 'gamification',
            staleAfterMs: 6 * HOUR_MS,
            description: 'Gamification Journey read model (GET /api/gamification/journey): only its enabled gate is rendered (the substrate fields stay for the registry shape). Shared cache key reused by the Settings targets editor optimistic write.'
        },
        gamification_goal_line: {
            key: 'gamification_goal_line',
            // Only goal milestones carry the 'gamification' tag in sync.js
            // RECORD_TAGS (a synced ack, med-8tur.5), so the Today Goal Line
            // also evicts on its source tags: a synced
            // goal edit / weigh-in / session / BP reading / dose (missed-dose line) or a
            // feature flip.
            tag: ['gamification', 'weight', 'workout', 'bp', 'settings', 'medications', 'history'],
            description: 'Goal Line read model (GET /api/gamification/goal-line): weight goal on the trend + workout/BP facts + one CTA. Today hero + Journey goal-context card. Bootstrap-warmed from res.gamification_goal_line so the Today card renders on a cold-start/offline relaunch.'
        },
        protection_status: {
            key: 'protection_status',
            tag: 'protection',
            description: 'W4 protect-your-data status (GET /api/protection/status, local mode only): the Today card; revalidated on every Today render, written optimistically by its × / Later (bd med-ta2n.4).'
        },
        kit_nudge_status: {
            key: 'kit_nudge_status',
            tag: 'protection',
            description: 'Emergency Kit nudge status (GET /api/protection/kit-nudge, cloud mode only): the Today card; revalidated on every Today render, written optimistically by its × and "Don\'t remind me again" (bd med-ta2n.15).'
        },
        trackers: {
            key: 'trackers',
            tag: 'trackers',
            description: 'Active trackers with current-period progress and today\'s logs (GET /api/trackers). Today Trackers card; optimistic write target for tile taps, undo and log-sheet deletes (med-1vy5.2).'
        },
        gamification_gauges: {
            key: 'gamification_gauges',
            tag: 'gamification',
            staleAfterMs: 6 * HOUR_MS,
            description: 'Gauge-trend read model (GET /api/gamification/gauges): weight EMA velocity/acceleration, BP rolling in-range share, resting HR vs baseline. Journey Gauges panel.'
        },
        gamification_weekly: {
            key: 'gamification_weekly',
            tag: 'gamification',
            staleAfterMs: 6 * HOUR_MS,
            description: 'Weekly review read model (GET /api/gamification/weekly-review): the most recently completed week — weight / workouts / BP fact rows, best day, and the next-week plan choice (intention, cadence, pause). Journey "Your week" card; optimistic write target for POST /api/gamification/week-plan.'
        }
    };

    // Dynamic key families. Each family expands to many concrete keys at
    // runtime; invalidating the family's tag must evict every concrete key
    // whose id starts with the family's prefix.
    const FAMILIES = [
        {
            name: 'history',
            prefix: 'history_',
            tag: 'history',
            factory: (days, medId) => `history_${days}_${medId == null ? '' : medId}`,
            description: 'Per-medication history (history_<days>_<medId>).'
        },
        {
            name: 'dayFood',
            prefix: 'food_',
            tag: 'food',
            factory: (date) => `food_${date}_day`,
            description: 'Per-day food log (food_<YYYY-MM-DD>_day).'
        },
        {
            name: 'healthOverview',
            prefix: 'health_overview_',
            tag: 'health',
            factory: (tz) => `health_overview_${tz}`,
            description: 'Per-timezone health overview (health_overview_<tz>).'
        }
    ];

    function lookup(name) {
        if (typeof name !== 'string' || !name) {
            throw new Error(`[CacheKeys] lookup requires a non-empty string, got ${String(name)}`);
        }
        if (!Object.prototype.hasOwnProperty.call(STATIC_KEYS, name)) {
            throw new Error(`[CacheKeys] unknown cache key: "${name}". Add it to web/static/js/core/cache-keys.js.`);
        }
        return STATIC_KEYS[name];
    }

    // Returns the primary invalidation tag for `keyOrName` (string) or null.
    // For entries that declare multiple tags (array), the first one is the
    // primary — it's the tag the backend emits via change_events, so it's
    // the right default for `cachedFetch.resolveTags`. Registration via
    // `registerAll` still wires every tag, so DataStore invalidates the
    // key whichever tag is dispatched.
    function tagFor(keyOrName) {
        if (Object.prototype.hasOwnProperty.call(STATIC_KEYS, keyOrName)) {
            const t = STATIC_KEYS[keyOrName].tag;
            return Array.isArray(t) ? (t[0] || null) : t;
        }
        for (const fam of FAMILIES) {
            if (typeof keyOrName === 'string' && keyOrName.startsWith(fam.prefix)) {
                return fam.tag;
            }
        }
        return null;
    }

    function registerAll(dataStore) {
        if (!dataStore || typeof dataStore.registerTags !== 'function') return;
        Object.values(STATIC_KEYS).forEach(({ key, tag }) => {
            if (Array.isArray(tag)) {
                if (tag.length > 0) dataStore.registerTags(key, tag);
            } else if (tag) {
                dataStore.registerTags(key, [tag]);
            }
        });
        if (typeof dataStore.registerTagFamily === 'function') {
            FAMILIES.forEach(({ prefix, tag }) => dataStore.registerTagFamily(prefix, tag));
        }
    }

    const CacheKeys = {
        static: STATIC_KEYS,
        families: FAMILIES,
        lookup,
        tagFor,
        history: FAMILIES[0].factory,
        dayFoodKey: FAMILIES[1].factory,
        healthOverviewKey: FAMILIES[2].factory,
        registerAll
    };

    if (typeof window !== 'undefined') {
        window.CacheKeys = CacheKeys;
    }
})();
