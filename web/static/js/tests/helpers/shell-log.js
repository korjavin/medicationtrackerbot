// The one fake of the app's own log in the Android shell (bd med-4kmt.14), and
// the check that the log equals the store (bd med-4kmt.14.4).
//
// createShellLog(): the CONTRACT of bd med-4kmt.14.1 with the answers of
// LocalLog.kt, in its order of checks, and of med-4kmt.14.2 what the page uses
// of it (log.begin's `old`, a damaged log, local.reset's `keepLog`, the number
// of kept logs). It outlives a page, as the shell's file does.
//
//   const log = createShellLog();
//   if (log.ops.includes(op)) return log.answer(op, args);   // in a fake shell
//   if (op === 'local.reset') log.reset(args);
//
// A disk that fails is the test's to throw ("write failed", "erase failed").
// The app lock is the shell's: while it holds, only log.append is answered.
import { afterEach, beforeEach, expect, vi } from 'vitest';
import {
    countLogWaiting, getRecordsChangeCount, onLocalCommit,onLocalStoreGone, onLogWaiting, readAllLocalRecords, readLogGen,
} from '../../../../cloud/js/sync.js';
import { checkLocalStore } from '../../../../cloud/js/local-state.js';
import { startLog } from '../../../../cloud/js/local-log.js';
import { materializationSettled } from '../../../../cloud/js/apishim.js';

const GEN = /^[A-Za-z0-9_-]{8,64}$/;
const isEntry = (e) => !!e && typeof e.id === 'string' && typeof e.type === 'string' && typeof e.ts === 'number'
    && typeof e.del === 'boolean' && typeof e.body === 'string' && [undefined, true, false].includes(e.clean);
// UTF-8 has no half a surrogate pair.
const isText = (e) => [e.id, e.type, e.body].every((s) => !/[\ud800-\udfff]/u.test(s));
// Both ways over the bridge everything is JSON.
const overBridge = (value) => JSON.parse(JSON.stringify(value));
// An entry's key: its type and its id, both as text.
const keyOf = (e) => JSON.stringify([e.type, e.id]);

export function createShellLog({ max = 5_000_000, maxAppend = 500_000 } = {}) {
    const refuse = (error) => { throw new Error(error); };
    const log = {
        ops: ['log.info', 'log.begin', 'log.append', 'log.complete', 'log.read', 'log.erase'],
        max,
        maxAppend, // of a call with several rows; one row alone may be `max`
        keeps: true, // false: a shell before bd med-4kmt.14.2
        damaged: false, // damage in the middle: the entries still in `file` can be read (med-4kmt.14.2). Once answered it stays so after a restart (S11)
        broken: false, // the same before med-4kmt.14.2, or a file that cannot be read at all
        active: null, // { gen, complete, file: [entry, ...] }, as appended
        aside: [], // set aside with old: "aside", until the new one is complete
        kept: [], // with old: "keep" or keepLog, never replaced
        keepFails: null, // "erase failed" or "write failed": the disk fails once those set aside are kept
        // The shell's start, after a stop of the app: a delete entry, or one sent
        // with `clean`, that replaced an older one has the whole log rewritten,
        // one entry per key (S12).
        // ponytail: not the other reason, more than half of the file replaced.
        restart() {
            const { file } = log.active ?? {};
            if (!file || log.damaged) return;
            const replaced = (e) => file.filter((f) => keyOf(f) === keyOf(e)).length > 1;
            if (log.entries().some((e) => (e.del || e.clean) && replaced(e))) log.active.file = log.entries();
        },
        // Whatever keeps the active log keeps those set aside too, and first.
        keep() {
            log.kept.push(...log.aside);
            log.aside = [];
            if (log.keepFails) refuse(log.keepFails);
            if (log.active) log.kept.push(log.active);
        },
        // One entry per type and id, the highest stamp; the same stamp: the later one.
        entries(of = log.active) {
            const newest = new Map();
            for (const e of of?.file ?? []) if (!(newest.get(keyOf(e))?.ts > e.ts)) newest.set(keyOf(e), e);
            return [...newest.values()];
        },
        // The log's part of local.reset. An erase: before anything else is reset.
        // With keepLog the shell stores "none" first (MainActivity.kt since b9245de95,
        // bd med-4kmt.14.2): "write failed" then means that nothing has changed.
        reset(args) {
            if (![undefined, false, ...(log.keeps ? [true] : [])].includes(args?.keepLog)) refuse('unsupported: keepLog');
            if (args?.keepLog !== true) return void log.answer('log.erase');
            log.keep();
            log.active = null;
            log.damaged = false;
        },
        answer(op, sent) {
            const args = overBridge(sent ?? {});
            // Damage in the middle: the file stays as it is, whatever is asked.
            const whole = (error) => { if (log.broken) refuse(error); };
            const own = () => {
                whole('write failed');
                if (log.damaged) refuse('damaged');
                if (!log.active || args.gen !== log.active.gen) refuse('wrong generation');
            };
            const chars = () => log.entries().reduce((sum, e) => sum + e.body.length, 0);
            switch (op) {
            case 'log.info':
                whole('read failed');
                return overBridge({
                    gen: log.active?.gen ?? null, complete: log.active?.complete ?? false, entries: log.entries().length, chars: chars(),
                    max: log.max, maxAppend: log.maxAppend, damaged: log.damaged, kept: log.keeps ? log.kept.length : false,
                });
            case 'log.begin':
                if (![undefined, 'drop', ...(log.keeps ? ['keep', 'aside'] : [])].includes(args.old)) refuse('unsupported: old');
                if (typeof args.gen !== 'string' || !GEN.test(args.gen)) refuse('invalid gen');
                whole('write failed');
                if (log.damaged && [undefined, 'drop'].includes(args.old)) refuse('damaged');
                if (args.old === 'keep') log.keep();
                if (log.active && args.old === 'aside') log.aside.push(log.active);
                log.active = { gen: args.gen, complete: false, file: [] };
                log.damaged = false;
                return {};
            case 'log.append':
                own();
                if (!Array.isArray(args.rows) || !args.rows.every(isEntry)) refuse('invalid rows');
                if (args.rows.reduce((sum, e) => sum + e.body.length, 0) > (args.rows.length === 1 ? log.max : log.maxAppend)) refuse('too large');
                if (!args.rows.every(isText)) refuse('invalid rows');
                log.active.file.push(...args.rows);
                return { done: args.rows.length };
            case 'log.complete':
                own();
                log.active.complete = true;
                log.aside = [];
                return {};
            case 'log.read':
                if (![undefined, false, ...(log.keeps ? [true] : [])].includes(args.damaged)) refuse('unsupported: damaged');
                whole('read failed');
                if (log.damaged && args.damaged !== true) refuse('damaged');
                if (!log.active) refuse('no log');
                if (!log.active.complete) refuse('not complete');
                if (chars() > log.max) refuse('too large');
                return { gen: log.active.gen, rows: log.entries().map((e) => e.body) };
            case 'log.erase': // a damaged log goes the same way
                log.active = null;
                log.aside = [];
                log.kept = [];
                log.damaged = false;
                log.broken = false;
                return {};
            default:
                return refuse(`unsupported: ${op}`);
            }
        },
    };
    return log;
}

// Rule E1: every stored row, tombstones included and read raw, is in the log
// with its stamp and body, and the log has nothing else.
// Only a complete log of this store with nothing waiting must hold every row;
// until then a difference is looked at again, for 5 s. A start may still write a
// derived row (ledgercut), and one that found the page before it still filling
// begins the log anew, just after that page completed it: no row of a first fill
// is marked as waiting.
export async function expectLogEqualsStore(log, tries = 250) {
    const { rows, waiting, gen } = await storeAtOnce();
    const settled = waiting === 0 && log.active?.complete === true && log.active.gen === gen;
    const byKey = (list) => Object.fromEntries(list.map((e) => [keyOf(e), e]));
    try {
        expect(byKey(log.entries().map(({ body, ...e }) => ({ ...e, body: JSON.parse(body) }))), 'the log equals the store').toEqual(
            byKey(rows.map(overBridge).map((r) => ({ id: JSON.stringify(r.recordId), type: r.recordType, ts: r.clientTs, del: r.deleted === true, ...(r.recordType === 'note' && { clean: true }), body: r }))),
        );
    } catch (err) {
        if (settled || tries === 0) throw err;
        await new Promise((done) => { setTimeout(done, 20); });
        await expectLogEqualsStore(log, tries - 1);
    }
}

// The rows, how many of them wait and whose log it is, in one transaction.
const storeAtOnce = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('medtracker-cloud');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['records', 'device']);
        const rows = tx.objectStore('records').getAll();
        const waiting = tx.objectStore('device').count(IDBKeyRange.bound(['logWait'], ['logWait', []]));
        const gen = tx.objectStore('device').get('logGen');
        tx.oncomplete = () => { db.close(); resolve({ rows: rows.result, waiting: waiting.result, gen: gen.result }); };
        tx.onabort = () => { db.close(); reject(tx.error); };
    };
});

// Runs a local-mode suite with the log switched on (rule E2): call it once, at
// the top of the file or of its describe. After each test in which the app
// started, the next start sends what still waits, and then the log must equal
// the store.
//   modules(MODULES)  the boot's import map: its startLog gets the log
//   start()           for tests without a boot, once their store is empty
//   lost()            the test deleted the database: the log goes with it, as on
//                     a phone where nothing can be rebuilt (what can be is
//                     cloud.local-log.test.js)
export function useShellLog() {
    let log;
    let started;
    let changes;
    beforeEach(() => {
        log = createShellLog();
        started = false;
        changes = getRecordsChangeCount();
    });
    afterEach(async ({ task }) => {
        if (task.result?.state === 'fail') return;
        if (started) await checkAfterNextStart(log);
        // No test gets past the check by leaving the log off.
        else if (getRecordsChangeCount() !== changes) expect(await readAllLocalRecords(), 'rows saved without the log').toEqual([]);
    });
    const run = (win, start) => {
        started = true;
        const notifications = win.LocalNotifications ??= {};
        attach(log, notifications.__native ??= {});
        return start({ win });
    };
    return {
        get log() { return log; },
        start: () => run({}, startLog),
        lost: () => { log.answer('log.erase'); },
        sent: () => sent(log), // this page has nothing left to write about it
        attach: (native) => attach(log, native), // before the boot does, for a page the start check may hold
        modules: (map) => ({
            ...map,
            '/js/local-policy.js': async () => {
                const policy = await map['/js/local-policy.js']();
                return { ...policy, startLog: ({ win }) => run(win, policy.startLog) };
            },
        }),
    };
}

// The log's ops go to the log, every other one where it went before.
const attached = new WeakSet();
function attach(log, native) {
    if (attached.has(native)) return;
    attached.add(native);
    const { call, has } = native;
    native.has = async (op) => (log.ops.includes(op) ? true : (await has?.call(native, op)) ?? false);
    native.call = async (op, ...args) => {
        if (log.ops.includes(op)) return log.answer(op, ...args);
        const keepsLog = op === 'local.reset' && args[0]?.keepLog === true && log.keeps;
        if (op === 'local.reset' && !keepsLog) log.reset(...args);
        const reply = await call?.call(native, op, ...args);
        if (keepsLog) log.reset(...args); // ponytail: a refusal here leaves "none"; the shell puts the old state back
        return op === 'shell.ops' && Array.isArray(reply) ? [...reply, ...log.ops] : reply;
    };
}

const sent = (log) => vi.waitFor(async () => {
    // The store's own log: after a replace the old one is complete too.
    const { gen } = await readLogGen();
    expect(gen, 'the store has a generation').toBeTruthy();
    expect(log.active, 'the log is complete').toMatchObject({ gen, complete: true });
    expect(await countLogWaiting(), 'rows that wait').toBe(0);
}, { timeout: 5000 });

async function checkAfterNextStart(log) {
    await materializationSettled();
    const native = { platform: 'android' };
    attach(log, native);
    const win = { LocalNotifications: { __native: native }, location: { reload() {} } };
    try {
        await checkLocalStore(native, win);
        startLog({ win });
        await sent(log);
        await expectLogEqualsStore(log);
    } finally {
        onLocalCommit(null);
        onLogWaiting(null);
        onLocalStoreGone(null);
    }
}
