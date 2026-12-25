// Shim-mode harness (Plan 2026-07-05 cloud-c1, Task 7): loads the same
// window/document as loadFrontendEnv, then installs the cloud apiCall shim
// (web/cloud/js/apishim.js) onto window.offlineAwareApiCall with an
// in-memory records port instead of the crypto/IndexedDB-backed one from
// web/cloud/js/sync.js. The real BP/weight feature code drives window.apiCall
// exactly as in production (core/api.js:203 delegates to
// window.offlineAwareApiCall) — this is the Go↔JS domain-contract boundary.
import { installApiShim, stopDoseClock } from '../../../../cloud/js/apishim.js';
import { loadFrontendEnv } from './frontend-harness.js';
import { cancelReminderRecompute } from '../../../../cloud/js/reminders.js';

// In-memory stand-in for web/cloud/js/sync.js's recordsPort(ctx): same
// list/listRange/put/del contract (list returns only live/non-tombstoned
// records), no crypto or IndexedDB involved. Every stored row carries its
// recordType, as sync.js stampAndPut / applyIncoming stamp it on the real store
// (bd med-ta2n.22): readers that count across types (userContentCount) see the
// same shape here as in production.
export function createInMemoryRecordsPort(seed = {}) {
    const store = new Map(); // recordType -> Map<recordId, record>

    function bucket(recordType) {
        let byId = store.get(recordType);
        if (!byId) {
            byId = new Map();
            store.set(recordType, byId);
        }
        return byId;
    }

    for (const [recordType, records] of Object.entries(seed)) {
        const byId = bucket(recordType);
        records.forEach((r) => byId.set(r.recordId, { ...r, recordType }));
    }

    // Mirrors sync.js changesSince (bd med-wi09.12): every write is journaled,
    // so the intake projection cache runs here exactly as in the app — a write
    // it failed to re-check would show up as a stale dose in these suites.
    const journal = [];
    const set = (recordType, record) => {
        bucket(recordType).set(record.recordId, record);
        journal.push({ type: recordType, id: String(record.recordId) });
        return record;
    };

    return {
        changesSince(recordType, token) {
            const current = String(journal.length);
            if (typeof token !== 'string') return { token: current, ids: null };
            return { token: current, ids: journal.slice(Number(token)).filter((j) => j.type === recordType).map((j) => j.id) };
        },
        async list(recordType) {
            return [...bucket(recordType).values()].filter((r) => !r.deleted);
        },
        // Mirrors listRecordsInRange: an INCLUSIVE range over the primary key
        // (recordId), which is what IDBKeyRange.bound gives on the real store.
        async listRange(recordType, fromId, toId) {
            return [...bucket(recordType).values()]
                .filter((r) => !r.deleted && r.recordId >= fromId && r.recordId <= toId);
        },
        // Mirrors sync.js recordsPort.listRaw: tombstones included, for the
        // readers whose state includes "this row was deliberately deleted"
        // (the reminder horizon, bd med-w0fe).
        async listRaw(recordType) {
            return [...bucket(recordType).values()];
        },
        // rowsFor mirrors sync.js writeRecord: rows saved in the record's own
        // transaction (bd med-2cxg); ifAbsent is putIfAbsent's.
        async put(recordType, record, rowsFor) {
            const stored = set(recordType, { ...record, recordType });
            for (const { recordType: type, record: row, ifAbsent } of rowsFor ? rowsFor(stored) : []) {
                if (!ifAbsent || !bucket(type).has(row.recordId)) set(type, { ...row, recordType: type });
            }
            return stored;
        },
        // Mirrors sync.js recordsPort.putIfAbsent (bd med-qhpu): the RAW slot
        // decides — a tombstone counts as occupied — and the stored winner comes
        // back either way.
        async putIfAbsent(recordType, record) {
            const byId = bucket(recordType);
            const existing = byId.get(record.recordId);
            if (existing) return existing;
            return set(recordType, { ...record, recordType });
        },
        // Mirrors sync.js recordsPort.update (bd med-yzag): fn sees the RAW row
        // (tombstone included) or null and returns the new body or null; null
        // writes nothing and resolves null, a body resolves the stored row.
        async update(recordType, recordId, fn) {
            const body = fn(bucket(recordType).get(recordId) || null);
            if (!body) return null;
            return this.put(recordType, { ...body, recordId });
        },
        // Mirrors sync.js recordsPort.putIfUnchanged (bd med-q6l3): writes only
        // while the raw slot is the live version the caller read. Stored raw,
        // like put (createStampingRecordsPort adds the clientTs promotion).
        async putIfUnchanged(recordType, record, expected) {
            const existing = bucket(recordType).get(record.recordId);
            if (!existing || existing.deleted || existing.clientTs !== expected.clientTs) return existing;
            return this.put(recordType, record);
        },
        // Bodyless, like sync.js recordsPort.del (which writes via writeRecord):
        // a tombstone is { recordId, clientTs, deleted, recordType } — no reader may need a
        // body off it (the reminder horizon reads the day off the slot id, bd
        // med-jtaj). Keeping the body here let suites pass against shapes the
        // real store never holds.
        async del(recordType, recordId) {
            set(recordType, { recordId, clientTs: Date.now(), deleted: true, recordType });
        }
    };
}

// createStampingRecordsPort — createInMemoryRecordsPort plus the ONE write-path
// rule the derived-state floor leans on: sync.js's nextClientTs promotes a
// write to `max(proposed, existing.clientTs + 1)`, which turns a proposed 0
// into "beats exactly the version this device read, and nothing newer" (bd
// med-9a87 / med-y4ue). Use it with `applyIncomingReplica` for two-device
// convergence suites; the plain port is right for everything else.
// Deliberately narrower than the real thing: no clock-skew correction, and
// `existing` is looked up among live rows rather than the raw store (real
// writeRecord's getRecord sees tombstones too — the med-qhpu nuance). Neither
// is reachable for the singletons these suites drive, which never tombstone.
export function createStampingRecordsPort(seed = {}) {
    const port = createInMemoryRecordsPort(seed);
    const rawPut = port.put;
    port.put = async (recordType, record, rowsFor) => {
        const existing = (await port.list(recordType)).find((r) => r.recordId === record.recordId);
        const clientTs = existing ? Math.max(record.clientTs, existing.clientTs + 1) : record.clientTs;
        return rawPut(recordType, { ...record, clientTs }, rowsFor);
    };
    return port;
}

// The comparison applyIncoming makes on every pulled record: strict `>` on
// clientTs, so equal stamps leave the existing row in place (sync.js:479).
// ponytail: strict LWW only — real applyIncoming also folds gamificationjournal's
// grow-only fields (keystones/seen_discoveries/traits, med-ooeh; covered in
// web/cloud/js/tests/sync.test.js). Suites using this must not assert on those.
export const applyIncomingReplica = (existing, incoming) => (
    !existing || incoming.clientTs > existing.clientTs ? incoming : existing
);

export function loadCloudShimFrontendEnv(opts = {}) {
    const {
        seedRecords, records: reuseRecords, wrapApiCallDirect, now, timeZone, realRecompute = false, ...frontendOpts
    } = opts;
    const env = loadFrontendEnv(frontendOpts);
    // Exposed on env so a suite can assert HOW the domain layer read (e.g. that
    // vitals bounds its window via listRange rather than listing every batch).
    // opts.records hands a previous env's store to a fresh page: a reload.
    const records = reuseRecords || createInMemoryRecordsPort(seedRecords);
    env.records = records;
    // Every mutating route schedules a reminder recompute + push on a real 2s
    // timer. A slow test outlives it, and the recompute then fires mid-test with
    // no IndexedDB behind it (bd med-dj1w). So it is off here; a suite that
    // asserts the push passes realRecompute: true and runs on fake timers. Its
    // timers are keyed by this ctx: cleanup cancels them, or they would fire
    // inside a later test (bd med-tc1.3).
    const ctx = {};
    // opts.now/opts.timeZone pin the router's wall clock (see createApiRouter),
    // which is what lets a suite assert a schedule instant — a reminder slot, a
    // date boundary — without depending on when CI happens to run.
    const shimCall = installApiShim(ctx, {
        records, win: env.window, now, timeZone,
        effects: realRecompute ? undefined : { scheduleReminderRecompute() {} },
    });
    const innerCleanup = env.cleanup;
    env.cleanup = () => {
        cancelReminderRecompute(ctx);
        stopDoseClock();
        if (innerCleanup) innerCleanup();
    };
    if (wrapApiCallDirect) {
        // Workout's groups.js/next-card.js/stats.js call window.apiCallDirect
        // directly, bypassing offlineAwareApiCall (Decision 3, C2d plan) —
        // mirror cloud-boot.js's wrapper here so those bypasses are shim-served
        // too. Opt-in only: other suites' background pollers also call
        // apiCallDirect and aren't expecting the shim's unmapped-route warn.
        const realApiCallDirect = env.window.apiCallDirect;
        env.window.apiCallDirect = (endpoint, method, body, callOpts) => (
            endpoint.startsWith('/api/')
                ? shimCall(endpoint, method, body, callOpts)
                : realApiCallDirect(endpoint, method, body, callOpts)
        );
    }
    return env;
}

// Minimal in-memory stand-in for window.MedTrackerDB.ApiCache (get/set/clear),
// enough for DataStore.loadSWR/applyOptimistic — the read/write surface every
// shim-contract suite needs to drive real feature code (health.js, settings.js)
// without a real Dexie/IndexedDB backing.
export function installApiCache(window, seed = {}) {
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
        }
    };
    return map;
}
