// bd med-4kmt.14.3 — every local save reaches the app's own log
// (web/cloud/js/local-log.js, the store's half in sync.js), over the REAL
// local-boot.js body, a fake-indexeddb store and the fake log of
// helpers/shell-log.js. Next to cloud.local-database-lost.test.js, not in it:
// each boot loads the whole app, and one file for both would pass Node's heap
// limit.
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    afterEach, beforeEach, describe, expect, it, vi
} from 'vitest';
import { loadFrontendEnv, createMockResponse } from './helpers/frontend-harness.js';
import { createShellLog, expectLogEqualsStore as expectEqual } from './helpers/shell-log.js';
import { localRecordsPort, mintLogGen, onLocalStoreGone, onLogWaiting, readAllLocalRecords, replaceAllRecords } from '../../../cloud/js/sync.js';
import { cancelReminderRecompute } from '../../../cloud/js/reminders.js';
import { materializationSettled } from '../../../cloud/js/apishim.js';
import { LOG_ANSWER_MS, LOG_INFO_ANSWER_MS, beginLogAfterReplace, startLog } from '../../../cloud/js/local-log.js';
import { STATE_ANSWER_MS } from '../../../cloud/js/local-state.js';
import { allowConsoleNoise } from './helpers/setup.js';

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const LOCAL_BOOT_SRC = read('../../../cloud/js/local-boot.js').replace(/\bimport\(/g, '__imp(');
const VAULT_FIXTURE = read('../../../../tests/fixtures/vault-v1.json');

const policy = () => import('../../../cloud/js/local-policy.js');
const MODULES = {
    '/js/apishim.js': () => import('../../../cloud/js/apishim.js'),
    '/js/sync.js': () => import('../../../cloud/js/sync.js'),
    '/js/local-policy.js': policy,
    '/js/local-lost.js': async () => ({ showHeldScreen() {} }),
};
const wait = (ms = 60) => new Promise((done) => { setTimeout(done, ms); });
const never = () => new Promise(() => {});

async function deleteDb() {
    await materializationSettled();
    return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('medtracker-cloud');
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
    });
}

describe("local-only mode, the app's own log (med-4kmt.14.3)", () => {
    let env;
    let shell; // outlives a page
    let verdict;
    let lines; // of the diagnostic log, about the app's log
    let page = 0; // a call of a page that is gone is never answered

    // on[op](args) runs before the op: throw, wait, or return DEAD to kill the
    // page there. after[op] the same, once the op was done but not answered.
    const DEAD = Symbol('dead');
    function newShell({ logOps = true } = {}) {
        const s = { state: undefined, locked: false, on: {}, after: {}, calls: [], log: createShellLog() };
        s.ops = ['shell.ops', 'local.state', 'local.reset', ...(logOps ? s.log.ops : [])];
        const answer = async (op, args) => {
            if (s.locked && op !== 'log.append') throw new Error('locked');
            if (op === 'shell.ops') return s.ops;
            if (op === 'setEgressHosts') return { changed: false };
            if (s.log.ops.includes(op)) {
                if (!s.ops.includes(op)) throw new Error(`unsupported: ${op}`);
                return s.log.answer(op, args);
            }
            if (op === 'local.reset') { s.log.reset(args); s.state = 'none'; return true; }
            if (op === 'local.state') {
                if (args?.set) s.state = args.set;
                return { state: s.state ?? 'none' };
            }
            return true;
        };
        s.callFrom = (from) => async (op, args) => {
            if (from !== page) return never();
            s.calls.push({ op, args });
            if (await s.on[op]?.(args) === DEAD) { page += 1; return never(); }
            const reply = await answer(op, args);
            if (await s.after[op]?.(args) === DEAD) { page += 1; return never(); }
            return from === page ? reply : never();
        };
        return s;
    }
    const logCalls = (op = 'log.') => shell.calls.filter((c) => c.op.startsWith(op));
    // The page asked `op` by now, however slow the host; a fixed wait does not say so.
    const asked = (op, times = 1) => vi.waitFor(() => expect(logCalls(op).length).toBeGreaterThanOrEqual(times), { timeout: 5000 });

    beforeEach(async () => {
        allowConsoleNoise();
        await deleteDb();
        vi.stubGlobal('fetch', vi.fn(async () => createMockResponse({ status: 503, json: {} })));
        shell = newShell();
        localStorageKept = null;
        hasLocks = true;
    });

    afterEach(async () => {
        await wait(20);
        closePage();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function closePage() {
        page += 1;
        onLocalStoreGone(null);
        cancelReminderRecompute({ accountId: 'local' });
        if (env && localStorageKept) localStorageKept = { ...env.window.localStorage };
        env?.cleanup();
        env = null;
        locks = newLocks(); // a dead page holds none
    }
    // Web Locks, shared by the pages of the app; jsdom has none.
    const newLocks = () => {
        let last = Promise.resolve();
        return {
            request: (_, { signal }, fn) => {
                const waited = new Promise((resolve, reject) => { last.then(resolve); signal.addEventListener('abort', () => reject(signal.reason)); });
                const run = waited.then(fn);
                last = Promise.all([last, run.catch(() => {})]);
                return run;
            },
        };
    };
    let locks = newLocks();
    let hasLocks = true;
    // Set to {}: local storage outlives the pages of this test, as on a phone.
    let localStorageKept = null;

    // Outside boot(), see cloud.local-database-lost.test.js.
    const pageMocks = () => ({ reload: vi.fn(), schedule: vi.fn(async (items) => items.length), permission: vi.fn(async () => 'granted') });

    // One app open; resolves once it is ready, or held by the start check.
    // quiet: the page sets no reminders. Patience: an overloaded core has stopped
    // the whole test process for 2 s at a time.
    async function boot({ patience = 5000, quiet = false, health } = {}) {
        closePage();
        shell.calls.length = 0;
        const { schedule, permission, reload } = pageMocks();
        env = loadFrontendEnv();
        const { window } = env;
        for (const [key, value] of Object.entries(localStorageKept ?? {})) window.localStorage.setItem(key, value);
        window.fetch = globalThis.fetch;
        window.Health = health;
        Object.defineProperty(window.navigator, 'locks', { value: hasLocks ? locks : undefined });
        lines = [];
        const written = lines;
        window.wgNative = { // the diagnostic log (passkey-diag.js)
            addEventListener() {},
            // "no answer" comes from a page killed 15 s ago, in an earlier test.
            postMessage(m) { const { line } = JSON.parse(JSON.parse(m).args.entry); if (line?.startsWith('app log') && !line.includes('no answer')) written.push(line); },
        };
        vi.stubGlobal('window', window);
        const mine = page;
        const call = shell.callFrom(mine);
        let listed = null;
        const notifications = {
            isSupported: () => true, copy: { device: 'phone' }, schedule, permission, onAction() {},
            __native: { platform: 'android', call, has: async (op) => (await (listed ??= call('shell.ops').catch(() => { listed = null; return []; }))).includes(op) }, // native/index.js has()
        };
        window.LocalNotifications = notifications;
        vi.stubGlobal('LocalNotifications', notifications);
        checking = true;
        verdict = await new Promise((resolve) => {
            const load = async (spec) => {
                const mod = await MODULES[spec]();
                if (spec !== '/js/local-policy.js') return mod;
                const win = { LocalNotifications: notifications, location: { reload }, document: window.document, sessionStorage: { getItem: () => null, setItem() {} } };
                return { ...mod, checkStore: async () => { const v = await mod.checkStore({ win }); checking = false; resolve(v); return v; } };
            };
            new Function('window', '__imp', LOCAL_BOOT_SRC)(window, load); // eslint-disable-line no-new-func
        });
        if (verdict !== 'start') return;
        await window.MedTrackerCloudReady;
        // Reminders set, or the page left: the log told of a loss, or a test killed it.
        if (!quiet) await vi.waitFor(() => expect(schedule.mock.calls.length + reload.mock.calls.length > 0 || page !== mine).toBe(true), { timeout: patience });
        if (reload.mock.calls.length === 0) await materializationSettled();
    }

    // Past sync.js: every key of this bead in the device store.
    const logKeys = () => new Promise((resolve, reject) => {
        const req = indexedDB.open('medtracker-cloud');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const db = req.result;
            const out = {};
            const cursor = db.transaction('device').objectStore('device').openCursor();
            cursor.onsuccess = () => {
                const at = cursor.result;
                if (!at) { db.close(); resolve(out); return; }
                if (String(at.key).startsWith('log')) out[at.key] = at.value;
                at.continue();
            };
        };
    });
    const waitingIds = async () => Object.keys(await logKeys()).filter((k) => k.startsWith('logWait,')).map((k) => k.slice(8)).sort();

    // Called where a test needs it, not after each one as in the other local-mode
    // suites (useShellLog): many tests here end with a log that must differ.
    const expectLogEqualsStore = () => expectEqual(shell.log);
    async function settled() {
        await vi.waitFor(async () => {
            expect(shell.log.active?.complete).toBe(true);
            expect(await waitingIds()).toEqual([]);
        }, { timeout: 5000 });
    }
    async function logged() {
        await boot();
        await settled();
    }

    const port = () => localRecordsPort();
    const put = (weight, id = `w-${weight}`) => port().put('weight', { recordId: id, clientTs: Date.now(), deleted: false, weight, measured_at: '2026-12-20T08:00:00Z' });
    const entry = (id, of) => shell.log.entries(of).find((e) => e.id === JSON.stringify(id));
    const bodyOf = (id) => { const e = entry(id); return e && JSON.parse(e.body); };
    const sentIds = () => logCalls('log.append').flatMap((c) => c.args.rows.map((r) => JSON.parse(r.id)));
    // The answer limit of a log call runs out after 30 ms. Not while the start
    // check runs: its limit for the store is 15 s too, and a busy host needs more
    // than 30 ms to open it.
    let checking = false;
    function shortLimit(limits = [LOG_ANSWER_MS, LOG_INFO_ANSWER_MS]) {
        const real = globalThis.setTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...rest) => real(fn, !checking && limits.includes(ms) ? 30 : ms, ...rest));
    }
    async function loseDatabase() {
        closePage();
        await deleteDb();
    }

    describe('a save', () => {
        it('a save, an edit and a delete are in the log with the stored stamp, and nothing waits', async () => {
            await logged();
            const saved = await put(80, 'w');
            await vi.waitFor(() => expect(entry('w')).toMatchObject({ type: 'weight', ts: saved.clientTs, del: false }));
            const edited = await put(81, 'w');
            await vi.waitFor(() => expect(entry('w').ts).toBe(edited.clientTs));
            expect(bodyOf('w').weight).toBe(81);
            const deleted = await port().del('weight', 'w');
            await vi.waitFor(() => expect(entry('w')).toMatchObject({ ts: deleted.clientTs, del: true }));
            await settled();
            await expectLogEqualsStore();
        });

        it("a row whose id is a number (a medicine from a backup file), next to the same digits as text", async () => {
            await logged();
            await put(80, 1);
            await put(81, '1');
            await settled();
            expect([bodyOf(1).weight, bodyOf('1').weight]).toEqual([80, 81]);
            await expectLogEqualsStore();
        });

        it('the waiting key is written in the transaction of the row, with its stamp', async () => {
            await logged();
            shell.on['log.append'] = never;
            const seen = [];
            const real = globalThis.IDBObjectStore.prototype.put;
            vi.spyOn(globalThis.IDBObjectStore.prototype, 'put').mockImplementation(function spied(...args) {
                seen.push({ store: this.name, tx: this.transaction, args });
                return real.apply(this, args);
            });
            const saved = await put(80);
            const row = seen.find((p) => p.store === 'records' && p.args[0].recordId === 'w-80');
            const key = seen.find((p) => String(p.args[1]) === 'logWait,w-80');
            expect(key.tx).toBe(row.tx);
            expect(key.args[0]).toBe(saved.clientTs);
        });

        it('does not wait for the shell, and a derived write is logged too', async () => {
            await logged();
            shell.on['log.append'] = never;
            await put(80);
            await port().putIfAbsent('weight', { recordId: 'floor', clientTs: 0, deleted: false, weight: 1 });
            expect(await waitingIds()).toEqual(expect.arrayContaining(['floor', 'w-80']));
        });

        it('a refused send stays waiting; saved again meanwhile, it is sent once, with the newest stamp', async () => {
            await logged();
            shell.on['log.append'] = () => { throw new Error('bridge'); };
            await put(80, 'w');
            await put(81, 'w');
            await asked('log.append');
            await wait();
            expect(await waitingIds()).toEqual(['w']);
            shell.on = {};
            shell.calls.length = 0;
            await put(90, 'other');
            await settled();
            expect(sentIds().filter((id) => id === 'w')).toHaveLength(1);
            expect(bodyOf('w').weight).toBe(81);
            await expectLogEqualsStore();
        });

        it('saved again while its send is open: the older confirm does not end the wait', async () => {
            await logged();
            let release;
            shell.on['log.append'] = () => new Promise((resolve) => { release = resolve; });
            await put(80, 'w');
            await vi.waitFor(() => expect(release).toBeTypeOf('function'));
            shell.on = {};
            await put(81, 'w');
            release();
            await settled();
            expect(bodyOf('w').weight).toBe(81);
            expect(sentIds().filter((id) => id === 'w')).toHaveLength(2);
        });

        // A derived row is written by a start, often just as the sender finishes.
        describe('a derived row (putIfAbsent, stamp 0) does not stay out of the log', () => {
            const floored = (id) => port().putIfAbsent('weight', { recordId: id, clientTs: 0, deleted: false, weight: 70 });

            it.each([['a first fill', true], ['a log that is complete', false]])('written right behind each of the sender\'s reads, also the one that finds nothing waiting: %s', async (_, fill) => {
                if (!fill) await logged();
                const written = [];
                const { transaction } = globalThis.IDBDatabase.prototype;
                vi.spyOn(globalThis.IDBDatabase.prototype, 'transaction').mockImplementation(function (names, mode, ...rest) {
                    const tx = transaction.call(this, names, mode, ...rest);
                    if (mode === 'readonly' && String(names) === 'records,device' && written.length < 8) written.push(floored(`derived-${written.length}`));
                    return tx;
                });
                await boot();
                await vi.waitFor(() => expect(written).toHaveLength(8), { timeout: 5000 });
                await Promise.all(written);
                await expectLogEqualsStore(); // not settled(): the check itself waits for a row on its way
                for (let i = 0; i < 8; i += 1) expect(bodyOf(`derived-${i}`)).toMatchObject({ clientTs: 0, weight: 70 });
            });

            it('the page ends before it is told: the row waits, and the next start sends it', async () => {
                await logged();
                onLogWaiting(null);
                await floored('derived');
                expect(await waitingIds()).toEqual(['derived']);
                expect(entry('derived')).toBeUndefined();
                await logged();
                expect(bodyOf('derived')).toMatchObject({ clientTs: 0, weight: 70 });
                await expectLogEqualsStore();
            });
        });

        it('the check itself: it waits for a log begun anew, and a row missing from a settled one fails it at once', async () => {
            await logged();
            await put(80);
            await settled();
            const { file } = shell.log.active;
            const gen = await mintLogGen();
            shell.log.answer('log.begin', { gen, old: 'drop' });
            const checked = expectLogEqualsStore();
            await wait(100);
            shell.log.answer('log.append', { gen, rows: file });
            shell.log.answer('log.complete', { gen });
            await checked;
            shell.log.active.file = [];
            const from = Date.now();
            await expect(expectLogEqualsStore()).rejects.toThrow('the log equals the store');
            expect(Date.now() - from).toBeLessThan(2000);
        });

        it('no answer in time counts as failed; the next save sends both', async () => {
            await logged();
            shortLimit();
            shell.on['log.append'] = never;
            shell.calls.length = 0;
            await put(80);
            await asked('log.append');
            await wait(100);
            expect(await waitingIds()).toEqual(['w-80']);
            shell.on = {};
            await put(81);
            await settled();
            await expectLogEqualsStore();
        });

        it('killed between commit and send: the next start sends it', async () => {
            await logged();
            const before = shell.log.active;
            shell.on['log.append'] = () => DEAD;
            await put(80);
            await vi.waitFor(() => expect(logCalls('log.append')).toHaveLength(1));
            shell.on = {};
            await logged();
            expect(shell.log.active).toBe(before); // no new log for that
            expect(logCalls('log.begin')).toEqual([]);
            await expectLogEqualsStore();
        });

        const putLong = (id, chars) => port().put('weight', { recordId: id, clientTs: Date.now(), deleted: false, weight: 1, notes: 'x'.repeat(chars) });

        it('a row over maxAppend goes alone, and the log takes it', async () => {
            await logged();
            shell.log.maxAppend = 2000;
            await logged();
            await Promise.all([put(80), putLong('long', 3000), put(81)]);
            await settled();
            for (const { args } of logCalls('log.append')) if (args.rows.some((r) => r.body.length > 2000)) expect(args.rows).toHaveLength(1);
            await expectLogEqualsStore();
        });

        it('a row over max is not sent and waits; it holds up no other', async () => {
            await logged();
            shell.log.max = 3000;
            shell.log.maxAppend = 2000;
            await logged();
            await putLong('huge', 4000);
            await vi.waitFor(() => expect(lines).toHaveLength(1));
            await put(80);
            await put(81);
            await vi.waitFor(async () => expect(await waitingIds()).toEqual(['huge']));
            expect(sentIds()).not.toContain('huge');
            expect(bodyOf('w-81').weight).toBe(81);
            const row = (await readAllLocalRecords()).find((r) => r.recordId === 'huge');
            expect(lines).toEqual([`app log: one record too large (weight, ${JSON.stringify(row).length} characters), 1 waiting`]);
        });

        it('a row over max, saved again and again: one line per type, whatever its size', async () => {
            await logged();
            shell.log.max = 3000;
            shell.log.maxAppend = 2000;
            await logged();
            for (const chars of [4000, 4100, 4200]) {
                await putLong('huge', chars);
                await wait();
            }
            expect(lines).toHaveLength(1);
            await port().put('bp', { recordId: 'huge-bp', clientTs: Date.now(), deleted: false, notes: 'x'.repeat(4000) });
            await vi.waitFor(() => expect(lines).toHaveLength(2));
            expect(lines[1]).toContain('(bp, ');
        });

        it('a row over max of a type the app does not know: the line does not repeat the type', async () => {
            await logged();
            shell.log.max = 3000;
            shell.log.maxAppend = 2000;
            await logged();
            await port().put('text from a file', { recordId: 'huge', clientTs: Date.now(), deleted: false, notes: 'x'.repeat(4000) });
            await vi.waitFor(() => expect(lines).toHaveLength(1));
            expect(lines[0]).toMatch(/^app log: one record too large \(unlisted type, \d+ characters\), 1 waiting$/);
        });

        // Refused by the page's own measure, and by the shell.
        it.each([
            ['over max', () => { shell.log.max = 3000; shell.log.maxAppend = 2000; }],
            ['refused by the shell', () => { shell.on['log.append'] = ({ rows }) => { if (rows.some((r) => r.id === '"huge"')) throw new Error('invalid rows'); }; }],
        ])('a fill with a row %s: never complete, but filled once only; complete when the row can go', async (_, refuse) => {
            await boot();
            await settled();
            await putLong('huge', 4000);
            await put(80);
            await settled();
            shell.log.active = null;
            refuse();
            await boot();
            await vi.waitFor(async () => expect(await waitingIds()).toEqual(['huge']));
            await wait();
            expect(shell.log.active.complete).toBe(false);
            const { gen } = shell.log.active;
            expect((await logKeys()).logFilled).toBe(gen);
            await boot();
            await put(81);
            await vi.waitFor(() => expect(bodyOf('w-81')?.weight).toBe(81));
            await wait();
            expect(logCalls('log.begin')).toEqual([]);
            expect(sentIds()).not.toContain('w-80'); // not filled again
            expect(logCalls('log.complete')).toEqual([]);
            expect(shell.log.active.complete).toBe(false); // a rebuild would miss the row
            shell.on = {};
            await port().del('weight', 'huge');
            shell.after['log.complete'] = () => DEAD;
            await boot();
            await vi.waitFor(() => expect(shell.log.active.complete).toBe(true));
            await wait();
            shell.after = {};
            await logged();
            // Left behind it would let a later cut-short fill pass for a whole one.
            await vi.waitFor(async () => expect((await logKeys()).logFilled).toBeUndefined());
            expect(shell.log.active.gen).toBe(gen);
            await expectLogEqualsStore();
        });

        it('a refused row that became small again goes in the same page, and the log gets complete', async () => {
            await logged();
            shell.log.active = null;
            shell.log.max = 3000;
            shell.log.maxAppend = 2000;
            await putLong('huge', 4000);
            await boot();
            await vi.waitFor(async () => expect((await logKeys()).logFilled).toBeTruthy());
            await putLong('huge', 4100); // still too large: refused again, not for ever
            await put(80);
            await vi.waitFor(async () => expect(await waitingIds()).toEqual(['huge']));
            await putLong('huge', 10);
            await settled();
            await vi.waitFor(async () => expect((await logKeys()).logFilled).toBeUndefined());
            await expectLogEqualsStore();
        });

        it('a long waiting list is read in parts, past refused rows too', async () => {
            await logged();
            shell.on['shell.ops'] = () => { throw new Error('bridge'); };
            await boot();
            for (let i = 0; i < 3; i += 1) await putLong(`a-${i}`, 4000);
            await Promise.all(Array.from({ length: 1100 }, (_, i) => put(i, `row-${i}`)));
            shell.on = {};
            shell.log.max = 3000;
            shell.log.maxAppend = 2000;
            const read = [];
            for (const name of ['getAllKeys', 'getAll']) {
                const real = globalThis.IDBObjectStore.prototype[name];
                vi.spyOn(globalThis.IDBObjectStore.prototype, name).mockImplementation(function spied(...args) {
                    const req = real.apply(this, args);
                    if (this.name === 'device') req.addEventListener('success', () => read.push(req.result.length));
                    return req;
                });
            }
            await boot();
            await vi.waitFor(async () => expect(await waitingIds()).toEqual(['a-0', 'a-1', 'a-2']), { timeout: 8000 });
            expect(Math.max(...read)).toBeLessThanOrEqual(503);
        }, 20_000);

        it('filled but for one row, then the log is gone and its fill is killed: the next start fills again', async () => {
            await boot();
            await settled();
            for (let i = 0; i < 20; i += 1) await put(i, `row-${i}`);
            await putLong('huge', 4000);
            await settled();
            shell.log.active = null;
            shell.log.max = 3000;
            shell.log.maxAppend = 1500;
            await boot();
            await vi.waitFor(async () => expect(await waitingIds()).toEqual(['huge']));
            await wait();
            shell.log.active = null;
            shell.after['log.append'] = () => DEAD;
            await boot();
            await asked('log.append');
            await wait();
            shell.after = {};
            shell.log.max = 5_000_000;
            await logged();
            await expectLogEqualsStore();
        });
    });

    describe('which log belongs to the store', () => {
        it('no log yet: the generation is committed before the begin, then everything is copied', async () => {
            let atBegin;
            shell.on['log.begin'] = async ({ gen }) => { atBegin = [gen, (await logKeys()).logGen]; };
            await boot();
            await settled();
            expect(atBegin[0]).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
            expect(atBegin[1]).toBe(atBegin[0]);
            expect(shell.log.entries().length).toBeGreaterThan(0); // the start's own rows
            await expectLogEqualsStore();
        });

        it('the same log, complete: neither begun nor filled again', async () => {
            await logged();
            await logged();
            expect(logCalls('log.begin')).toEqual([]);
            expect(logCalls('log.complete')).toEqual([]);
        });

        // Rule B14: the old text of an edited note goes at the next start.
        it('a note, new, edited or deleted, is sent as one to clean up after; nothing else is', async () => {
            await logged();
            const save = (type, id, content, deleted = false) => port().put(type, { recordId: id, clientTs: Date.now(), deleted, ...(deleted ? {} : { content, weight: 80, measured_at: '2026-12-20T08:00:00Z', created_at: '2026-12-20T08:00:00Z' }) });
            const holds = (text) => JSON.stringify(shell.log.active.file).includes(text);
            await save('weight', 'w', 'old weight');
            await wait(5);
            await save('weight', 'w', 'new weight');
            await settled();
            shell.log.restart();
            expect(holds('old weight')).toBe(true);
            await save('note', 7, 'old text');
            await wait(5);
            await save('note', 7, 'new text');
            await settled();
            expect(holds('old text')).toBe(true);
            shell.log.restart();
            expect(holds('old text')).toBe(false);
            expect(holds('new text')).toBe(true);
            await save('note', 7, null, true);
            await settled();
            expect(shell.log.active.file.filter((e) => e.type === 'note').every((e) => e.clean === true)).toBe(true);
            expect(shell.log.active.file.filter((e) => e.type !== 'note').some((e) => 'clean' in e)).toBe(false);
            await logged();
            await expectLogEqualsStore();
        });

        // A damaged log set aside may be the only good copy. The mint in between
        // leaves a generation, so the next begin no longer sees that there was none.
        it.each([
            ['', false],
            [', stopped before the first begin', true],
        ])('a store that came back empty without a word, beside a log cut short and one set aside%s: both are kept', async (_, stopped) => {
            await logged();
            await put(80);
            await settled();
            const damaged = shell.log.active;
            shell.log.damaged = true;
            shell.on['log.append'] = () => DEAD;
            await boot();
            await vi.waitFor(() => expect(logCalls('log.append')).toHaveLength(1));
            shell.on = {};
            const cut = shell.log.active;
            expect(shell.log.aside).toEqual([damaged]);
            await loseDatabase();
            shell.state = 'none';
            if (stopped) {
                shell.on['log.begin'] = () => DEAD;
                await boot();
                await vi.waitFor(() => expect(logCalls('log.begin')).toHaveLength(1));
                shell.on = {};
            }
            await logged();
            expect(shell.log.kept).toEqual([damaged, cut]);
            expect((await logKeys()).logKeep).toBeUndefined();
            await expectLogEqualsStore();
        });

        it('a store without a generation beside a log that never got complete: a new one, the old one is kept', async () => {
            await logged();
            await put(80);
            await settled();
            shell.log.active.complete = false;
            const { gen } = shell.log.active;
            await loseDatabase();
            shell.state = 'none';
            await logged();
            expect(shell.log.active.gen).not.toBe(gen);
            expect(shell.log.kept.map((l) => l.gen)).toEqual([gen]);
            await expectLogEqualsStore();
        });

        it.each([['complete', true], ['not complete', false]])('a start held as a loss (log %s): no log call at all', async (_, complete) => {
            await logged();
            await put(80);
            await settled();
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            shell.log.active.complete = complete;
            await loseDatabase();
            await boot();
            await wait();
            expect(verdict).toBe('lost');
            expect(logCalls()).toEqual([]);
        });

        it.each([
            ['cannot be read', () => { throw new Error('read failed'); }],
            ['does not answer', never],
        ])('a log that %s is left alone in this page, whatever is saved; the next start looks again', async (_, info) => {
            await logged();
            shell.log.active.gen = 'somebody-elses'; // the page would begin if it knew
            const before = structuredClone(shell.log.active);
            shortLimit();
            shell.on['log.info'] = info;
            await boot();
            await asked('log.info');
            await wait(100);
            shell.on = {};
            await put(80);
            await wait();
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(shell.log.active).toEqual(before);
            expect(await waitingIds()).toContain('w-80');
            await logged();
            await expectLogEqualsStore();
        });

        it.each([
            ['of this store, not complete', 'aside', async () => { shell.log.active.complete = false; }],
            ['of this store, complete', 'aside', async () => {}],
            ['of another store, not complete', 'keep', async () => { shell.log.active.complete = false; shell.log.active.gen = 'somebody-elses'; }],
            ['beside a store without a generation, not complete', 'keep', async () => { shell.log.active.complete = false; await loseDatabase(); shell.state = 'none'; }],
            ['beside a store without a generation, its first line unreadable', 'keep', async () => { shell.log.active.complete = false; shell.log.active.gen = null; await loseDatabase(); shell.state = 'none'; }],
            ['of this store, its first line unreadable', 'keep', async () => { shell.log.active.complete = false; shell.log.active.gen = null; }],
        ])('a damaged log %s: a new one is filled, the old one goes "%s"', async (_, old, change) => {
            await logged();
            await put(80);
            await settled();
            await change();
            shell.log.damaged = true;
            const before = structuredClone(shell.log.active);
            shell.on['log.complete'] = () => DEAD;
            await boot();
            await vi.waitFor(() => expect(logCalls('log.complete')).toHaveLength(1));
            expect(logCalls('log.begin').map((c) => c.args.old)).toEqual([old]);
            expect(shell.log[old === 'aside' ? 'aside' : 'kept']).toEqual([before]);
            shell.on = {};
            await logged();
            await put(81);
            await settled();
            expect(shell.log.aside).toEqual([]);
            expect(shell.log.kept).toEqual(old === 'aside' ? [] : [before]);
            await expectLogEqualsStore();
        });

        it('damage found while the page runs: one refused append, no log call after it, and the next start fills a new log', async () => {
            await logged();
            shell.log.damaged = true;
            await put(80);
            await vi.waitFor(() => expect(lines).toEqual(['app log: damaged, 1 waiting']));
            await put(81);
            await wait();
            expect(logCalls('log.append').filter((c) => c.args.rows.some((r) => r.id.startsWith('"w-')))).toHaveLength(1);
            await logged();
            expect(logCalls('log.begin').map((c) => c.args.old)).toEqual(['aside']);
            await expectLogEqualsStore();
        });

        it('a shell that does not say whether the log is damaged: no begin, no append', async () => {
            await logged();
            await put(80);
            await settled();
            shell.log.damaged = undefined;
            const before = structuredClone(shell.log.active);
            await boot();
            await put(81);
            await wait();
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(shell.log.active).toEqual(before);
        });

        // A second page of the same app (Android can open a second activity).
        const secondPageBegins = async () => {
            const gen = await mintLogGen();
            shell.log.answer('log.begin', { gen, old: 'drop' });
        };

        it('a second page begins while the first one fills: the first cannot complete the log', async () => {
            for (let i = 0; i < 40; i += 1) await put(i, `row-${i}`);
            shell.log.maxAppend = 1500;
            let n = 0;
            shell.on['log.append'] = async () => { n += 1; if (n === 3) await secondPageBegins(); };
            await boot();
            await vi.waitFor(() => expect(n).toBeGreaterThanOrEqual(3));
            await wait(150);
            expect(shell.log.active.complete).toBe(false);
            shell.on = {};
            await logged();
            await expectLogEqualsStore();
        });

        it.each([
            ['at its start', (holds) => { holds(); return boot({ quiet: true }); }],
            ['after a restore', async (holds) => {
                await logged();
                shell.calls.length = 0;
                holds();
                await replaceAllRecords((here) => ({ records: here }), { newLog: true });
                beginLogAfterReplace(env.window.LocalNotifications.__native, env.window);
            }],
        ])('a page stands still before its begin (%s) while a second one starts: the late begin takes no filled log away', async (_, first) => {
            await put(80);
            let goOn;
            const still = new Promise((resolve) => { goOn = resolve; });
            await first(() => { shell.on['log.begin'] = () => { shell.on = {}; return still; }; });
            await asked('log.begin');
            startLog({ win: env.window }); // the second page: same store, same shell, same locks
            await wait(300);
            goOn();
            await settled();
            await put(81);
            await settled();
            expect(bodyOf('w-81')).toMatchObject({ weight: 81 });
            await expectLogEqualsStore();
        });

        it('a page without navigator.locks (not a secure context, an old WebView) begins and fills all the same', async () => {
            hasLocks = false;
            await put(80);
            await logged();
            expect(env.window.navigator.locks).toBeUndefined();
            await replaceAllRecords((here) => ({ records: here }), { newLog: true });
            await beginLogAfterReplace(env.window.LocalNotifications.__native, env.window);
            await logged();
            await expectLogEqualsStore();
        });

        it('an append under the old generation, confirmed after a second page began: the row keeps waiting', async () => {
            await logged();
            shell.after['log.append'] = secondPageBegins;
            await put(80);
            await vi.waitFor(() => expect(shell.log.active.file).toEqual([]));
            await wait();
            expect(await waitingIds()).toEqual(['w-80']);
            shell.after = {};
            await put(81); // late, into a page whose generation is gone
            await wait();
            expect(await waitingIds()).toEqual(['w-80', 'w-81']);
            await logged();
            await expectLogEqualsStore();
        });

        it('a second page creates the generation and fills the log, after shell.ops failed in the first: a save in the first waits', async () => {
            shell.on['shell.ops'] = () => { throw new Error('bridge'); };
            await boot();
            await wait();
            expect(await logKeys()).toEqual({});
            const gen = await mintLogGen();
            shell.log.answer('log.begin', { gen, old: 'drop' });
            const rows = (await readAllLocalRecords()).map((r) => ({ id: JSON.stringify(r.recordId), type: r.recordType, ts: r.clientTs, del: r.deleted === true, body: JSON.stringify(r) }));
            shell.log.answer('log.append', { gen, rows });
            shell.log.answer('log.complete', { gen });
            await put(80);
            expect(await waitingIds()).toEqual(['w-80']);
            shell.on = {};
            await logged();
            expect(logCalls('log.begin')).toEqual([]);
            await expectLogEqualsStore();
        });

        it('every begin has a generation of its own, also over a fill that was cut short', async () => {
            shell.on['log.append'] = () => DEAD;
            await boot();
            await vi.waitFor(() => expect(logCalls('log.append')).toHaveLength(1));
            await wait();
            const { gen } = shell.log.active;
            shell.on = {};
            await logged();
            expect(shell.log.active.gen).not.toBe(gen);
            expect(shell.log.active.gen).toBe((await logKeys()).logGen);
        });

        // Rule RA (bd med-4kmt.14.13): the engine can open another database than
        // the last time; the complete log is then the only copy of that one.
        it.each([
            ['complete: it is kept', 'keep', () => {}],
            ['complete, and the page stops before its begin: the next start keeps it', 'keep', async () => {
                shell.on['log.begin'] = () => DEAD;
                const { logGen } = await logKeys();
                await boot();
                await vi.waitFor(() => expect(logCalls('log.begin')).toHaveLength(1));
                expect((await logKeys()).logGen).not.toBe(logGen);
                shell.on = {};
            }],
            ['older than a restore: it goes', 'drop', () => { env.window.localStorage.setItem('wg-log-older-than-restore', 'before-the-restore'); }],
            ['not complete: it goes', 'drop', () => { shell.log.active.complete = false; }],
            ['without an entry: it goes', 'drop', () => { shell.log.active.file = []; }],
        ])('the log of another store, %s, and a new one is filled', async (_, old, change) => {
            localStorageKept = {};
            await logged();
            await put(80);
            await settled();
            shell.log.active.gen = 'somebody-elses';
            const other = structuredClone(shell.log.active);
            await change();
            await logged();
            expect(logCalls('log.begin').map((c) => c.args)).toEqual([{ gen: (await logKeys()).logGen, old }]);
            expect(shell.log.kept).toEqual(old === 'keep' ? [other] : []);
            await put(81);
            await settled();
            await expectLogEqualsStore();
        });

        it('"wrong generation": nothing more is sent in this page, and the next start begins again', async () => {
            await logged();
            shell.log.active = null;
            await put(80);
            await vi.waitFor(() => expect(sentIds().at(-1)).toBe('w-80'));
            await wait();
            shell.calls.length = 0;
            await put(81);
            await wait();
            expect(logCalls()).toEqual([]);
            expect(await waitingIds()).toEqual(['w-80', 'w-81']);
            await logged();
            await expectLogEqualsStore();
        });

        // Killed before the op reached the shell, and after it was done there.
        const stops = ['log.begin', 'log.append', 'log.complete'].flatMap((op) => [[op, 'on'], [op, 'after']]);
        it.each(stops)('the first fill is killed at %s (%s): the next start copies every row, not only what waits', async (op, when) => {
            shell[when][op] = () => DEAD;
            await boot().catch(() => {});
            await vi.waitFor(() => expect(logCalls(op).length).toBeGreaterThan(0));
            await wait();
            await put(80); // into a page whose shell is gone
            shell[when] = {};
            await logged();
            expect(shell.log.active.gen).toBe((await logKeys()).logGen);
            await expectLogEqualsStore();
        });

        it('a begin the shell refuses leaves a generation without a log: the next start fills, not only what waits', async () => {
            await boot(); // rows of the start itself, no key for them
            await settled();
            await loseDatabase();
            shell = newShell();
            shell.on['log.begin'] = () => { throw new Error('write failed'); };
            await boot();
            await vi.waitFor(async () => expect((await logKeys()).logGen).toBeTruthy());
            await put(80);
            expect(await waitingIds()).toContain('w-80');
            expect(logCalls('log.append')).toEqual([]);
            shell.on = {};
            await logged();
            expect(shell.log.entries().length).toBeGreaterThan(1);
            await expectLogEqualsStore();
        });

        it('a save that commits around the mint of the generation is in the log', async () => {
            const saves = [];
            const save = (n) => { saves.push(put(n)); }; // not awaited: it races
            shell.on['log.info'] = () => save(1);
            shell.after['log.info'] = () => save(2);
            shell.on['log.begin'] = () => save(3);
            shell.after['log.begin'] = () => save(4);
            const real = globalThis.IDBObjectStore.prototype.put;
            vi.spyOn(globalThis.IDBObjectStore.prototype, 'put').mockImplementation(function spied(...args) {
                if (args[1] === 'logGen') { save(5); queueMicrotask(() => save(6)); }
                return real.apply(this, args);
            });
            await boot();
            await Promise.all(saves);
            expect(saves).toHaveLength(6);
            await settled();
            await expectLogEqualsStore();
        });

        it('a page whose shell.ops failed still keeps the list; the next start sends it', async () => {
            await logged();
            let failed = false;
            shell.on['shell.ops'] = () => { failed = true; throw new Error('bridge'); };
            await boot();
            await put(80);
            await port().del('weight', 'w-80');
            await put(81);
            // As the screens save: rows of several types, one of them edited, one deleted.
            const { apiCall } = env.window;
            const bp = await apiCall('/api/bp', 'POST', { systolic: 118, diastolic: 76, pulse: 64, measured_at: new Date().toISOString() });
            await apiCall(`/api/bp/${bp.id}`, 'PUT', { systolic: 150, diastolic: 95, pulse: 64 });
            const weight = await apiCall('/api/weight', 'POST', { weight: 80 });
            await apiCall(`/api/weight/${weight.id}`, 'DELETE');
            const med = await apiCall('/api/medications', 'POST', { name: 'Metformin', dosage: '500mg', schedule: JSON.stringify({ type: 'as_needed' }), inventory_count: 5 });
            await apiCall('/api/medications/log-past', 'POST', { medication_id: med.id, taken_at: new Date(Date.now() - 3_600_000).toISOString() });
            await wait();
            expect(failed).toBe(true);
            expect(logCalls()).toEqual([]);
            const waiting = await waitingIds();
            for (const id of ['w-80', 'w-81', bp.id, weight.id]) expect(waiting).toContain(String(id));
            expect(waiting.length).toBeGreaterThanOrEqual(6); // and the medicine and its intake
            shell.on = {};
            await logged();
            expect(logCalls('log.begin')).toEqual([]);
            await expectLogEqualsStore();
        });

        it('a handshake behind the app lock is made up for when the page is visible again', async () => {
            shell.on['log.info'] = () => { shell.locked = true; };
            await boot();
            await asked('log.info');
            await wait();
            expect(shell.log.active).toBeNull();
            shell.on = {};
            shell.locked = false;
            await put(80);
            env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
            await settled();
            await expectLogEqualsStore();
        });

        // LocalLock.kt refuses every op but log.append with "locked", shell.ops too.
        it.each(['locked', 'bridge'])('shell.ops refused with "%s" as the log starts: asked again, and no save is missing', async (refusal) => {
            shell.on['shell.ops'] = () => { throw new Error(checking ? 'bridge' : refusal); };
            await boot();
            await put(80);
            await wait();
            expect(logCalls()).toEqual([]);
            shell.on = {};
            if (refusal === 'locked') env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
            else await put(81); // the next save asks
            await settled();
            await expectLogEqualsStore();
        });

        it('a shell older than shell.ops has no log: it is not asked again with every save', async () => {
            shell.on['shell.ops'] = () => { throw new Error('unsupported: shell.ops'); };
            await boot();
            await put(80);
            await wait();
            const asks = () => shell.calls.filter((c) => c.op === 'shell.ops').length;
            const before = asks();
            expect(before).toBeGreaterThan(0);
            await put(81);
            await put(82);
            await wait();
            expect(asks()).toBe(before);
            expect(logCalls()).toEqual([]);
            expect(lines).toEqual([]);
        });

        it('behind the lock a save still reaches the log', async () => {
            await logged();
            shell.locked = true;
            await put(80);
            await settled();
            expect(bodyOf('w-80').weight).toBe(80);
        });
    });

    describe('the fill', () => {
        it('goes in calls no larger than maxAppend; a save meanwhile is in the log before it is complete', async () => {
            await boot();
            await settled();
            await put(80, 'seed');
            for (let i = 0; i < 40; i += 1) await put(i, `row-${i}`);
            await settled();
            shell.log.active = null;
            shell.log.maxAppend = 1500;
            let first = true;
            let atComplete;
            shell.on['log.append'] = async () => { if (first) { first = false; await put(99, 'a-before-the-walk'); } };
            shell.on['log.complete'] = () => { atComplete = !!entry('a-before-the-walk'); };
            await logged();
            expect(atComplete).toBe(true);
            expect(logCalls('log.append').length).toBeGreaterThan(3);
            for (const { args } of logCalls('log.append')) expect(args.rows.reduce((n, r) => n + r.body.length, 0)).toBeLessThanOrEqual(1500);
            await expectLogEqualsStore();
        });

        it('30,000 rows, years of heart rate: all of them, in calls the shell takes, with a save in the middle', async () => {
            const start = Date.parse('2024-01-01T00:00:00Z');
            await replaceAllRecords(Array.from({ length: 30_000 }, (_, i) => ({
                recordId: `hrsample-${start + i * 1_800_000}`, recordType: 'hrsample', clientTs: start + i * 1_800_000, deleted: i % 100 === 0,
                measured_at: new Date(start + i * 1_800_000).toISOString(), bpm: 50 + (i % 90), source: 'import',
            })));
            await boot();
            await vi.waitFor(() => expect(shell.log.entries().length).toBeGreaterThan(0), { timeout: 20_000 });
            expect(shell.log.active.complete).toBe(false); // the save lands in the fill
            await put(80);
            await vi.waitFor(() => expect(shell.log.active.complete).toBe(true), { timeout: 60_000 });
            await settled();
            expect(shell.log.entries().length).toBeGreaterThan(30_000);
            expect(logCalls('log.begin')).toHaveLength(1);
            for (const { args } of logCalls('log.append')) expect(args.rows.reduce((n, r) => n + r.body.length, 0)).toBeLessThanOrEqual(shell.log.maxAppend);
            await expectLogEqualsStore();
        }, 120_000);

        it('a send that failed in the middle goes on at the next save', async () => {
            for (let i = 0; i < 40; i += 1) await put(i, `row-${i}`);
            shell.log.maxAppend = 1500;
            let n = 0;
            shell.on['log.append'] = () => { n += 1; if (n > 2) throw new Error('bridge'); };
            await boot();
            await asked('log.append', 3);
            await wait();
            expect(shell.log.entries().length).toBeGreaterThan(0);
            expect(shell.log.active.complete).toBe(false);
            shell.on = {};
            await put(80);
            await settled();
            expect(logCalls('log.begin')).toHaveLength(1);
            await expectLogEqualsStore();
        });
    });

    describe('a replace of the whole store', () => {
        it.each([['replace', undefined], ['merge', 'merge']])('from a file in Settings (%s): a new generation, and the next start begins and fills its log', async (_, mode) => {
            await logged();
            await put(80);
            await settled();
            const before = (await logKeys()).logGen;
            await env.window.CloudVault.importAll(VAULT_FIXTURE, { mode });
            const after = await logKeys();
            expect(after.logGen).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
            expect(after.logGen).not.toBe(before);
            expect(after.logKeep).toBeUndefined();
            await logged();
            expect(shell.log.active.gen).toBe((await logKeys()).logGen);
            expect(shell.log.active.gen).not.toBe(before);
            expect(shell.log.kept).toEqual([]);
            await expectLogEqualsStore();
        });

        it('the generation and the waiting keys change in the transaction of the rows', async () => {
            await logged();
            shell.on['log.append'] = never;
            await put(80);
            const before = await logKeys();
            const row = { recordId: 'new', recordType: 'weight', clientTs: 5, deleted: false, weight: 1 };
            const real = globalThis.IDBObjectStore.prototype.put;
            const spy = vi.spyOn(globalThis.IDBObjectStore.prototype, 'put').mockImplementation(function spied(...args) {
                if (args[1] === 'logGen') throw new DOMException('full', 'QuotaExceededError');
                return real.apply(this, args);
            });
            await expect(replaceAllRecords([row], { newLog: true })).rejects.toThrow('full');
            expect(await logKeys()).toEqual(before); // and the rows with it
            expect((await readAllLocalRecords()).some((r) => r.recordId === 'w-80')).toBe(true);
            spy.mockRestore();
            await replaceAllRecords([row], { newLog: false }); // the op is gone, the generation is not
            const after = await logKeys();
            expect(Object.keys(after)).toEqual(['logGen']);
            expect(after.logGen).not.toBe(before.logGen);
        });

        // The loss screen's restore. The log of the lost records is the only good
        // copy of what the file does not hold.
        // Its own begin is refused, so that the next start has to make it.
        async function restoredAfterLoss({ opsFail = false, begins = false } = {}) {
            await logged();
            await put(80, 'only-in-the-log');
            await settled();
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            await loseDatabase();
            if (opsFail) shell.on['shell.ops'] = () => { throw new Error('bridge'); };
            await boot();
            expect(verdict).toBe('lost');
            if (!begins) shell.on['log.begin'] = () => { throw new Error('write failed'); };
            await (await policy()).restoreLost(VAULT_FIXTURE, { win: { LocalNotifications: env.window.LocalNotifications, localStorage: env.window.localStorage, location: { reload() {} } } });
            const { logGen, logKeep } = await logKeys();
            expect(logKeep).toBe(begins ? undefined : true);
            expect(typeof logGen).toBe(opsFail ? 'undefined' : 'string');
            shell.on = {};
        }
        function expectOldLogKept() {
            expect(shell.log.kept).toHaveLength(1);
            expect(entry('only-in-the-log', shell.log.kept[0])).toBeTruthy();
        }

        it('after a loss: the page that restores sets the old log aside itself; the next start fills the new one', async () => {
            await restoredAfterLoss({ begins: true });
            expectOldLogKept();
            await logged();
            expectOldLogKept();
            await expectLogEqualsStore();
        });

        it('after a loss while the log after a damaged one is filled: a restore keeps both', async () => {
            await logged();
            await put(80, 'only-in-the-log');
            await settled();
            shell.log.damaged = true;
            const damaged = structuredClone(shell.log.active);
            shell.on['log.append'] = () => DEAD;
            await boot();
            await vi.waitFor(() => expect(logCalls('log.append')).toHaveLength(1));
            shell.on = {};
            expect(shell.log.aside).toEqual([damaged]);
            const cut = structuredClone(shell.log.active);
            await loseDatabase();
            await boot();
            expect(verdict).toBe('lost');
            await (await policy()).restoreLost(VAULT_FIXTURE, { win: { LocalNotifications: env.window.LocalNotifications, localStorage: env.window.localStorage, location: { reload() {} } } });
            await logged();
            expect(shell.log.kept).toEqual([damaged, cut]);
            await expectLogEqualsStore();
        });

        it('after a loss: the old log is kept, and the mark goes after the shell confirmed that', async () => {
            await restoredAfterLoss();
            let atBegin;
            shell.after['log.begin'] = async () => { atBegin = (await logKeys()).logKeep; };
            await logged();
            expect(atBegin).toBe(true);
            expect(logCalls('log.begin')[0].args.old).toBe('keep');
            expect((await logKeys()).logKeep).toBeUndefined();
            expectOldLogKept();
            await expectLogEqualsStore();
            await logged();
            expectOldLogKept();
        });

        it('after a loss, a power cut brings the removed mark back: the next start removes it, and a Settings restore keeps no log', async () => {
            await restoredAfterLoss();
            await logged();
            closePage();
            await new Promise((resolve, reject) => {
                const req = indexedDB.open('medtracker-cloud');
                req.onerror = () => reject(req.error);
                req.onsuccess = () => {
                    const tx = req.result.transaction('device', 'readwrite');
                    tx.objectStore('device').put(true, 'logKeep');
                    tx.oncomplete = () => { req.result.close(); resolve(); };
                };
            });
            await boot();
            await vi.waitFor(async () => expect((await logKeys()).logKeep).toBeUndefined());
            expect(logCalls('log.begin')).toEqual([]);
            expect(env.window.localStorage.getItem('wg-log-older-than-restore')).toBeNull();
            await env.window.CloudVault.importAll(VAULT_FIXTURE);
            await logged();
            expectOldLogKept(); // that one only, not our own beside it
            await expectLogEqualsStore();
        });

        it('after a loss with a failed shell.ops, and again at the next start: the start after that keeps the old log', async () => {
            await restoredAfterLoss({ opsFail: true });
            const restored = await readAllLocalRecords();
            shell.on['shell.ops'] = () => { throw new Error('bridge'); };
            await boot();
            await put(81);
            await wait();
            expect(logCalls()).toEqual([]);
            expect((await logKeys()).logKeep).toBe(true);
            shell.on = {};
            await logged();
            expectOldLogKept();
            expect((await logKeys()).logKeep).toBeUndefined();
            expect((await readAllLocalRecords()).length).toBeGreaterThanOrEqual(restored.length);
            await expectLogEqualsStore();
        });

        it('after a loss, a shell that cannot keep a log yet: the old one stays the active one until it can', async () => {
            await restoredAfterLoss();
            shell.log.keeps = false;
            await boot();
            await put(81);
            await asked('log.begin');
            await wait();
            expect(entry('only-in-the-log')).toBeTruthy();
            expect(shell.log.active.complete).toBe(true);
            expect((await logKeys()).logKeep).toBe(true);
            expect(await waitingIds()).toContain('w-81');
            shell.log.keeps = true;
            await logged();
            expectOldLogKept();
            await expectLogEqualsStore();
        });

        const kills = [['log.info', 'on'], ...stops()].flatMap((stop) => [[...stop, 'answered', false], [...stop, 'failed', true]]);
        it.each(kills)('after a loss, killed at %s (%s), shell.ops %s on the loss screen: the old log is kept, once', async (op, when, _, opsFail) => {
            await restoredAfterLoss({ opsFail });
            shell[when][op] = () => DEAD;
            await boot();
            await vi.waitFor(() => expect(logCalls(op).length).toBeGreaterThan(0));
            await wait();
            shell[when] = {};
            await logged();
            expectOldLogKept();
            expect((await logKeys()).logKeep).toBeUndefined();
            await expectLogEqualsStore();
        });
        function stops() {
            return ['log.begin', 'log.append', 'log.complete'].flatMap((op) => [[op, 'on'], [op, 'after']]);
        }

        it.each([
            ['refused', () => { throw new Error('write failed'); }],
            ['not answered', never],
        ])('after a loss, the begin is %s: the mark stays', async (_, begin) => {
            await restoredAfterLoss();
            shortLimit();
            shell.on['log.begin'] = begin;
            await boot();
            await asked('log.begin');
            await wait(100);
            expect((await logKeys()).logKeep).toBe(true);
            shell.on = {};
            await logged();
            expectOldLogKept();
        });

        it('after a loss, the old log is reported damaged: it is kept all the same', async () => {
            await restoredAfterLoss();
            shell.log.damaged = true;
            await logged();
            expectOldLogKept();
            expect((await logKeys()).logKeep).toBeUndefined();
            await expectLogEqualsStore();
        });

        // Damage in the middle of the log, found by the first of these calls.
        it.each(['log.info', 'log.begin', 'log.append', 'log.complete'])('a broken log, noticed at %s: no log call after it in this page, nothing is lost, and the next start asks again', async (op) => {
            await restoredAfterLoss();
            shell.on[op] = () => { shell.log.broken = true; };
            await boot();
            await vi.waitFor(() => expect(shell.log.broken).toBe(true));
            await wait();
            const before = structuredClone(shell.log.active);
            await put(81);
            await put(82);
            env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
            await wait();
            expect(logCalls().at(-1).op).toBe(op);
            expect(logCalls(op)).toHaveLength(1);
            expect(lines).toHaveLength(1);
            shell.on = {};
            await boot(); // still broken
            await put(83);
            await wait();
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(shell.log.active).toEqual(before);
            const keys = await logKeys();
            for (const n of [81, 82, 83]) expect(keys).toHaveProperty([`logWait,w-${n}`]);
            expect(keys.logKeep).toBe(['log.info', 'log.begin'].includes(op) ? true : undefined);
            shell.log.broken = false;
            await logged();
            expectOldLogKept();
            await expectLogEqualsStore();
        });

        // Stopped before the generation is committed, after it, and after the
        // begin; then once more, right before the next begin.
        const twice = ['nothing', 'a loss-screen restore', 'a Settings restore'].flatMap((from) => [['log.info', 'after'], ['log.begin', 'on'], ['log.begin', 'after']].map((stop) => [...stop, from]));
        it.each(twice)('killed at %s (%s) and again before the next begin, after %s: begun again, the old log kept once', async (op, when, from) => {
            if (from === 'a loss-screen restore') await restoredAfterLoss();
            if (from === 'a Settings restore') await restoredOverEmptyStart();
            for (const [at, order] of [[op, when], ['log.begin', 'on']]) {
                shell[order][at] = () => DEAD;
                await boot();
                await vi.waitFor(() => expect(logCalls(at).length).toBeGreaterThan(0));
                await wait();
                shell[order] = {};
            }
            await logged();
            if (from === 'nothing') expect(shell.log.kept).toEqual([]);
            else expectOldLogKept();
            expect((await logKeys()).logKeep).toBeUndefined();
            expect(shell.log.active.gen).toBe((await logKeys()).logGen);
            await expectLogEqualsStore();
        });

        // The database is gone, the shell's state says nothing of it and cannot be
        // set: the app runs empty, and the person restores their file in Settings.
        async function restoredOverEmptyStart(has) {
            await logged();
            await put(80, 'only-in-the-log');
            await settled();
            await loseDatabase();
            shell.state = 'none';
            shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
            await boot({ quiet: true });
            expect(verdict).toBe('start');
            await asked('log.info');
            await wait();
            if (has) env.window.LocalNotifications.__native.has = has;
            shell.on['log.begin'] = () => { throw new Error('write failed'); }; // left to the next start
            await env.window.CloudVault.importAll(VAULT_FIXTURE);
            shell.on = {};
            const { logKeep, logGen } = await logKeys();
            expect(logKeep).toBe(true);
            // Only a shell that says it has the op: an unanswered one may be an iPhone.
            expect(typeof logGen).toBe(has ? 'undefined' : 'string');
        }

        it('a first generation leaves the keep mark of a restore as it is', async () => {
            await restoredOverEmptyStart(async () => false);
            await mintLogGen();
            expect((await logKeys()).logKeep).toBe(true);
        });

        it.each([
            ['lists the op', undefined],
            ['does not answer which ops it has', never],
            ['fails to answer that', async () => { throw new Error('bridge'); }],
        ])('from a file in Settings over a store without a generation, a shell that %s: the old log is kept', async (_, has) => {
            await restoredOverEmptyStart(has);
            await logged();
            expectOldLogKept();
            expect((await logKeys()).logKeep).toBeUndefined();
            await expectLogEqualsStore();
        }, 15_000);

        it('after a loss, a second restore in Settings before the log was begun: the mark stays', async () => {
            await restoredAfterLoss();
            shell.on['log.info'] = never;
            await boot();
            await env.window.CloudVault.importAll(VAULT_FIXTURE);
            shell.on = {};
            await logged();
            expectOldLogKept();
            await expectLogEqualsStore();
        });
    });

    // bd med-4kmt.14.5. `session` outlives a reload, not a stop of the app.
    describe('the records come back from the log', () => {
        let session;
        let reload;
        beforeEach(() => { session = new Map(); });
        const lostWin = () => {
            reload = vi.fn();
            return {
                LocalNotifications: env.window.LocalNotifications, localStorage: env.window.localStorage, document: env.window.document,
                sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: (k) => { session.delete(k); }, clear: () => session.clear() },
                location: { reload, replace: vi.fn() },
            };
        };
        const rebuild = async (options) => (await policy()).rebuildLost({ win: lostWin(), ...options });
        const lostLog = async () => (await policy()).lostLog({ win: lostWin() });
        const stored = async () => (await readAllLocalRecords()).sort((a, b) => (String(a.recordId) < String(b.recordId) ? -1 : 1));
        const back = async () => (await policy()).LOCAL_VAULT.recordsBack();
        async function withLog() {
            await logged();
            await put(80);
            await put(81, 1); // a number as id
            await put(82, '1');
            await put(83, 'gone');
            await port().del('weight', 'gone');
            await settled();
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            return stored();
        }
        async function lost() {
            const before = await withLog();
            await loseDatabase();
            await boot();
            expect(verdict).toBe('lost');
            return before;
        }
        // The next start goes on in the same log and it equals the store.
        async function expectBack(before) {
            await boot();
            expect(verdict).toBe('start');
            expect(await stored()).toEqual(expect.arrayContaining(before));
            await settled();
            expect(logCalls('log.begin')).toEqual([]);
            await expectLogEqualsStore();
        }

        it('every row, stamp and tombstone is back; nothing is begun, and the note stays until it is closed', async () => {
            const before = await lost();
            expect(await lostLog()).toBe('ready');
            expect(await rebuild({ auto: true })).toBe('done');
            expect(await stored()).toEqual(before);
            await expectLogEqualsStore();
            expect(shell.state).toBe('has-data');
            await expectBack(before);
            expect(await back()).toEqual({ partial: false, changed: false });
            await boot();
            expect(await back()).toEqual({ partial: false, changed: false });
            await (await policy()).LOCAL_VAULT.closeRecordsBack();
            await boot();
            expect(await back()).toBeNull();
        });

        it('the state says nothing of the loss: the start finds the log, stores the loss and reloads; then the records come back', async () => {
            const before = await withLog();
            await loseDatabase();
            shell.state = 'none';
            await boot();
            expect(verdict).toBe('start');
            await vi.waitFor(() => expect(shell.state).toBe('lost'));
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            await boot();
            expect(verdict).toBe('lost');
            expect(await rebuild({ auto: true })).toBe('done');
            await expectBack(before);
        });

        it('the phone cannot store that loss: the app runs on empty and touches no log; what is saved meanwhile stays', async () => {
            const before = await withLog();
            await loseDatabase();
            shell.state = 'none';
            shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
            const log = structuredClone(shell.log.active);
            await boot({ quiet: true });
            await wait();
            await put(90);
            await put(91, 'w-80'); // a row of the log
            await asked('log.info');
            await wait();
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(shell.log.active).toEqual(log);
            expect(await logKeys()).toEqual({});
            shell.on = {};
            await boot();
            await vi.waitFor(() => expect(shell.state).toBe('lost'));
            await boot();
            expect(await rebuild({ auto: true })).toBe('done');
            expect(await waitingIds()).toContain('w-90');
            expect(await waitingIds()).not.toContain('w-80');
            expect(await back()).toEqual({ partial: false, changed: true });
            await expectBack(before);
            expect(bodyOf('w-90').weight).toBe(90);
        });

        it('a second page saves between the read and the write: its row is in the store and waits', async () => {
            const before = await lost();
            shell.after['log.read'] = () => put(90);
            expect(await rebuild({ auto: true })).toBe('done');
            expect(await waitingIds()).toEqual(['w-90']);
            shell.after = {};
            await expectBack(before);
            expect(bodyOf('w-90').weight).toBe(90);
        });

        it('two pages at once, and again after it: one rebuild', async () => {
            const before = await lost();
            expect(await Promise.all([rebuild(), rebuild()])).toEqual(['done', 'done']);
            const gen = (await logKeys()).logGen;
            await put(90);
            expect(await rebuild()).toBe('done');
            expect((await stored()).map((r) => r.recordId)).toContain('w-90');
            expect((await logKeys()).logGen).toBe(gen);
            await expectBack(before);
        });

        it.each([
            ['rebuilds and edits a row', async () => { await rebuild(); await put(99, 'w-80'); }],
            ['restores a file, with no answer to which ops there are', async () => {
                await replaceAllRecords([{ recordId: 'w-80', recordType: 'weight', clientTs: 5, deleted: false, weight: 99 }], { afterLoss: true, newLog: false });
            }],
        ])('between the read and the write a second page %s: that stays', async (_, other) => {
            await lost();
            shell.after['log.read'] = async () => { shell.after = {}; await other(); };
            expect(await rebuild({ auto: true })).toBe('done');
            expect((await stored()).find((r) => r.recordId === 'w-80').weight).toBe(99);
        });

        it('a store that lost nothing is not rebuilt', async () => {
            await withLog();
            await put(90, 'w-80');
            await settled();
            const before = await stored();
            await boot();
            expect(await rebuild()).toBe('none');
            expect(await stored()).toEqual(before);
            expect(logCalls('log.read')).toEqual([]);
        });

        it.each([['log.info', 'on'], ['log.read', 'on'], ['log.read', 'after'], ['local.state', 'on'], ['local.state', 'after']])('killed at %s (%s): the next app session has every record', async (op, when) => {
            const before = await lost();
            shell[when][op] = () => DEAD;
            rebuild({ auto: true });
            await vi.waitFor(() => expect(shell.calls.at(-1).op).toBe(op));
            await wait();
            shell[when] = {};
            session.clear();
            await boot();
            if (op === 'local.state') expect(verdict).toBe('start'); // the records were in already
            else expect(await rebuild({ auto: true })).toBe('done');
            await expectBack(before);
        });

        it('a full phone: nothing is written, not a second time by itself in this session, but by a tap', async () => {
            const before = await lost();
            const real = globalThis.IDBObjectStore.prototype.put;
            let puts = 0;
            const full = vi.spyOn(globalThis.IDBObjectStore.prototype, 'put').mockImplementation(function spied(...args) {
                if (this.name === 'records' && (puts += 1) > 2) throw new DOMException('full', 'QuotaExceededError');
                return real.apply(this, args);
            });
            expect(await rebuild({ auto: true })).toBe('failed');
            full.mockRestore();
            expect(await stored()).toEqual([]);
            expect(await logKeys()).toEqual({});
            expect(await back()).toBeNull();
            expect(shell.state).toBe('lost');
            await boot();
            expect(await rebuild({ auto: true })).toBe('tried');
            expect(await rebuild()).toBe('done');
            await expectBack(before);
        });

        it('lost again in the same session: not again by itself', async () => {
            await lost();
            expect(await rebuild({ auto: true })).toBe('done');
            await logged();
            await loseDatabase();
            await boot();
            expect(await rebuild({ auto: true })).toBe('tried');
            expect(await rebuild()).toBe('done');
        });

        it('a session store that is blocked: never by itself', async () => {
            await lost();
            const win = lostWin();
            win.sessionStorage.setItem = () => { throw new Error('blocked'); };
            expect(await rebuild({ win, auto: true })).toBe('tried');
            expect(await stored()).toEqual([]);
        });

        it.each(['log.info', 'log.read'])('locked at %s: that is no try, and the page reloads after the unlock', async (op) => {
            const before = await lost();
            shell.on[op] = () => { shell.locked = true; };
            expect(await rebuild({ auto: true })).toBe('locked');
            shell.on = {};
            shell.locked = false;
            const after = reload;
            env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
            await vi.waitFor(() => expect(after).toHaveBeenCalledTimes(1), { timeout: 6000 });
            await boot();
            expect(await rebuild({ auto: true })).toBe('done');
            await expectBack(before);
        }, 15_000);

        it('damaged: only after the person was told; a part comes back, and the next start fills a new log', async () => {
            const before = await lost();
            shell.log.damaged = true;
            shell.log.active.file = shell.log.active.file.filter((e) => e.id !== '"w-80"');
            shell.log.active.file.push({ id: '"cut"', type: 'weight', ts: 5, del: false, body: '{"recordId":"cut"' });
            expect(await rebuild({ auto: true })).toBe('damaged');
            expect(logCalls('log.read')).toEqual([]);
            expect(await rebuild({ damagedOk: true })).toBe('done');
            expect(await stored()).toEqual(before.filter((r) => r.recordId !== 'w-80'));
            expect(await back()).toEqual({ partial: true, changed: false });
            await logged();
            expect(logCalls('log.begin').map((c) => c.args.old)).toEqual(['aside']);
            expect(shell.log.aside).toEqual([]);
            await expectLogEqualsStore();
        });

        it.each([
            ['too large', 'tooLarge', () => { shell.log.max = 10; }],
            ['not complete', 'none', () => { shell.log.active.complete = false; }],
            ['damaged and not complete', 'none', () => { shell.log.damaged = true; shell.log.active.complete = false; }],
            ['missing', 'none', () => { shell.log.active = null; }],
            ['broken in a shell that cannot read around it', 'failed', () => { shell.log.broken = true; }],
            ['with a body that is no row', 'failed', () => { shell.log.active.file.push({ id: '"x"', type: 'weight', ts: 5, del: false, body: '7' }); }],
            ['unknown, as shell.ops fails', 'failed', () => { shell.on['shell.ops'] = () => { throw new Error('bridge'); }; }],
            ['in a shell without the ops', 'none', () => { shell.ops = shell.ops.filter((op) => !op.startsWith('log.')); }],
        ])('a log that is %s: "%s", and nothing changes', async (_, kind, change) => {
            await lost();
            change();
            const log = structuredClone(shell.log.active);
            expect(await rebuild({ auto: true, damagedOk: true })).toBe(kind);
            expect(await stored()).toEqual([]);
            expect(await logKeys()).toEqual({});
            expect(shell.log.active).toEqual(log);
            expect(shell.state).toBe('lost');
        });

        it.each(['the log', 'a backup file'])('from %s: medicines, a ticked dose and the reminders are what they were, with nothing more to do', async (from) => {
            await logged();
            const { window } = env;
            const times = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);
            const med = await window.apiCall('/api/medications', 'POST', { name: 'Metformin', dosage: '500mg', schedule: JSON.stringify({ type: 'daily', times }) });
            const soon = new Date(Math.ceil((Date.now() + 1) / 3600_000) * 3600_000).toISOString();
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: soon, medication_ids: [med.id] });
            const range = `from=${soon}&to=${new Date(Date.parse(soon) + 24 * 3600_000).toISOString()}`;
            const doses = async () => (await env.window.apiCall(`/api/doses?${range}`)).map((d) => [d.occId ?? d.occ_id, d.state]);
            const reminders = () => env.window.LocalNotifications.schedule.mock.calls.at(-1)[0];
            await boot();
            const [dosesBefore, remindersBefore] = [await doses(), reminders()];
            expect(new Set(dosesBefore.map(([, state]) => state)).size).toBeGreaterThan(1);
            expect(remindersBefore.length).toBeGreaterThan(0);
            await settled();
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            const file = await env.window.CloudVault.exportAll({ win: env.window });
            await loseDatabase();
            await boot();
            expect(verdict).toBe('lost');
            if (from === 'the log') expect(await rebuild({ auto: true })).toBe('done');
            else await (await policy()).restoreLost(file, { win: lostWin() });
            await boot();
            expect(await doses()).toEqual(dosesBefore);
            expect(reminders()).toEqual(remindersBefore);
            await settled();
            await expectLogEqualsStore();
        });

        it.each([['kept', { 'wg.health.enabled': 'true', 'wg.health.anchors': '{"weight":"a1"}' }], ['empty', {}]])('Health, local storage %s: the bookmarks go, the switch stays as it is', async (_, values) => {
            await lost();
            const win = lostWin();
            for (const [key, value] of Object.entries(values)) win.localStorage.setItem(key, value);
            expect(await rebuild({ win, auto: true })).toBe('done');
            expect(win.localStorage.getItem('wg.health.enabled')).toBe(values['wg.health.enabled'] ?? null);
            expect(JSON.parse(win.localStorage.getItem('wg.health.anchors'))).toEqual({});
        });

        // The bookmarks lie in local storage, the records in the database.
        describe('Health bookmarks after a page that stopped right after the replace', () => {
            const OLD = { 'wg.health.enabled': 'true', 'wg.health.asked': '["bp","weight","sleep","workout","steps","hr","spo2"]', 'wg.health.anchors': '{"weight":"old"}' };
            // `of`: which replace they belong to, as an earlier start noted; null = from before the app did.
            const keepOld = (of = 'no replace') => {
                localStorageKept = {};
                env.window.localStorage.removeItem('wg.health.anchorsOf'); // a restore before this noted it
                for (const [key, value] of Object.entries({ ...OLD, ...(of && { 'wg.health.anchorsOf': of }) })) env.window.localStorage.setItem(key, value);
            };
            // The bookmark the next start asks Health for weights with.
            async function weightsFrom() {
                const query = vi.fn(async ({ type, anchor }) => {
                    const samples = type === 'weight' && anchor !== 'new' ? [{ uuid: 'A1B2C3D4-0000-4000-8000-000000000001', start: Date.now() - 3_600_000, kg: 80.5 }] : [];
                    return { samples, anchor: 'new', returned: samples.length, more: false };
                });
                await boot({ health: { isSupported: () => true, requestAuthorization: async () => true, query } });
                const asks = () => query.mock.calls.map(([q]) => q).filter((q) => q.type === 'weight');
                await vi.waitFor(() => expect(asks()).not.toEqual([]), { timeout: 5000 });
                await vi.waitFor(() => expect(JSON.parse(env.window.localStorage.getItem('wg.health.anchors')).weight).toBe('new'), { timeout: 5000 });
                return asks()[0].anchor ?? null;
            }

            it.each(['log.info', 'log.begin'])('a restore, stopped at %s: Health is read from the start, once', async (op) => {
                await logged();
                keepOld();
                shell.calls.length = 0;
                shell.on[op] = () => DEAD;
                env.window.CloudVault.importAll(VAULT_FIXTURE, { win: lostWin() });
                await asked(op);
                expect(env.window.localStorage.getItem('wg.health.anchors')).toBe(OLD['wg.health.anchors']);
                shell.on = {};
                expect(await weightsFrom()).toBeNull();
                expect(await weightsFrom()).toBe('new');
            });

            it('a rebuild, stopped before local storage kept the reset: Health is read from the start, once', async () => {
                await lost();
                expect(await rebuild({ win: lostWin(), auto: true })).toBe('done');
                keepOld(); // what the phone still has
                expect(await weightsFrom()).toBeNull();
                expect(await weightsFrom()).toBe('new');
            });

            it.each([
                ['a restore', async () => {
                    shell.on['log.info'] = () => DEAD;
                    shell.calls.length = 0;
                    (await policy()).restoreLost(VAULT_FIXTURE, { win: lostWin() });
                    await asked('log.info');
                    shell.on = {};
                }],
                ['a rebuild', async () => {
                    // Stopped before the reset, which is the next step after the commit.
                    const { setItem } = env.window.Storage.prototype;
                    vi.spyOn(env.window.Storage.prototype, 'setItem').mockImplementation(function set(key, value) {
                        if (key !== 'wg.health.anchors') setItem.call(this, key, value);
                    });
                    expect(await rebuild({ auto: true })).toBe('done');
                }],
            ])('the first start after the update is a loss, and %s stops before the reset: Health is read from the start', async (_, replace) => {
                await lost();
                keepOld(null);
                await replace();
                expect(env.window.localStorage.getItem('wg.health.anchors')).toBe(OLD['wg.health.anchors']);
                expect(await weightsFrom()).toBeNull();
            });

            it.each([['never restored', false], ['restored once', true]])('bookmarks from before the app noted that, a store %s: they stay, and the next restore is noticed', async (_, restored) => {
                await logged();
                if (restored) await env.window.CloudVault.importAll(VAULT_FIXTURE, { win: lostWin() });
                keepOld(null);
                expect(await weightsFrom()).toBe('old');
                env.window.CloudVault.importAll(VAULT_FIXTURE, { win: lostWin() });
                shell.on['log.info'] = () => DEAD;
                shell.calls.length = 0;
                await asked('log.info');
                shell.on = {};
                expect(await weightsFrom()).toBeNull();
            });
        });

        // Rule B12, acceptance 14: the log from before a restore never passes for
        // the records of the store.
        describe('a restore from a file in Settings, then a loss', () => {
            const MARK = 'wg-log-older-than-restore';
            const restore = () => env.window.CloudVault.importAll(VAULT_FIXTURE, { win: lostWin() });
            const marked = () => env.window.localStorage.getItem(MARK) !== null;
            async function loseAndStart() {
                await loseDatabase();
                await boot();
                if (verdict === 'start') { // no state told of it: the log does
                    await vi.waitFor(() => expect(shell.state).toBe('lost'));
                    await boot();
                }
                expect(verdict).toBe('lost');
            }
            async function expectNeverRebuilt(gen) {
                expect(await lostLog()).toBe('old');
                expect(await rebuild({ auto: true })).toBe('old');
                expect(await rebuild({ damagedOk: true })).toBe('old');
                expect(await stored()).toEqual([]);
                expect(shell.log.active).toMatchObject({ gen, complete: true });
                await (await policy()).startNewAfterLoss({ win: lostWin() });
                expect(shell.log.kept.map((l) => l.gen)).toEqual([gen]);
                expect(marked()).toBe(false);
            }
            beforeEach(() => { localStorageKept = {}; });

            it('every begin refused: no rebuild, by itself or by a tap; Start new keeps the log', async () => {
                await withLog();
                const { gen } = shell.log.active;
                shell.on['log.begin'] = () => { throw new Error('write failed'); };
                await restore();
                await boot();
                await put(71, 'after');
                await asked('log.begin');
                await wait();
                await loseAndStart();
                await expectNeverRebuilt(gen);
            });

            it('shell.ops failed in the page that restored, then every begin is refused: no rebuild either', async () => {
                await withLog();
                const { gen } = shell.log.active;
                shell.on['shell.ops'] = () => { throw new Error('bridge'); };
                await boot();
                await restore();
                shell.on = { 'log.begin': () => { throw new Error('write failed'); } };
                await boot();
                await asked('log.begin');
                await wait();
                await loseAndStart();
                await expectNeverRebuilt(gen);
            });

            it('the page begins the new log itself; once it is filled a loss brings the restored records back', async () => {
                await withLog();
                const { gen } = shell.log.active;
                await restore();
                expect(shell.log.active).toMatchObject({ complete: false });
                expect(shell.log.active.gen).not.toBe(gen);
                expect(marked()).toBe(false);
                await logged();
                const before = await stored();
                await loseAndStart();
                expect(await rebuild({ auto: true })).toBe('done');
                await expectBack(before);
                expect(bodyOf('w-80')).toBeUndefined();
            });

            it('a restore that failed takes its mark back: a loss is rebuilt; one from before stays', async () => {
                const before = await withLog();
                const full = () => vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear').mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError'); });
                full();
                await expect(restore()).rejects.toThrow('full');
                expect(marked()).toBe(false);
                env.window.localStorage.setItem(MARK, '1');
                full();
                await expect(restore()).rejects.toThrow('full');
                expect(marked()).toBe(true);
                env.window.localStorage.removeItem(MARK);
                await loseAndStart();
                expect(await rebuild({ auto: true })).toBe('done');
                await expectBack(before);
            });

            it('a Start new that failed leaves the mark: the old records do not come back by themselves', async () => {
                await withLog();
                const { gen } = shell.log.active;
                shell.on['log.begin'] = () => { throw new Error('write failed'); };
                await restore();
                await loseAndStart();
                shell.on['local.reset'] = () => { throw new Error('erase failed'); };
                await expect((await policy()).startNewAfterLoss({ win: lostWin() })).rejects.toThrow('erase failed');
                expect(marked()).toBe(true);
                await boot();
                expect(verdict).toBe('lost');
                delete shell.on['local.reset'];
                await expectNeverRebuilt(gen);
            });

            // Rule B12b, acceptance 15: a full phone refuses the replace and the
            // app restarts, or it is killed there.
            it('stopped at the replace, nothing replaced: the next start takes the mark back and goes on in the same log, and a later loss is rebuilt; lost right there it is not (L15)', async () => {
                const before = await withLog();
                const { gen } = shell.log.active;
                // Nothing of the page runs on, so the mark stays as it was set.
                const stop = async () => {
                    let atReplace;
                    vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear').mockImplementationOnce(() => { atReplace = env.window.localStorage.getItem(MARK); throw new Error('stopped'); });
                    await expect(restore()).rejects.toThrow('stopped');
                    env.window.localStorage.setItem(MARK, atReplace);
                };
                await stop();
                expect(await stored()).toEqual(before);
                await logged();
                expect(marked()).toBe(false);
                expect(logCalls('log.begin')).toEqual([]);
                expect(shell.log.active.gen).toBe(gen);
                await expectLogEqualsStore();
                await loseAndStart();
                expect(await rebuild({ auto: true })).toBe('done');
                await expectBack(before);
                await stop();
                await loseAndStart();
                await expectNeverRebuilt(gen);
            });

            it.each([['log.info', 'on'], ['log.begin', 'on']])('stopped between the replace and the begin (%s): a loss is not rebuilt; without one the next start begins it', async (op, when) => {
                await withLog();
                const { gen } = shell.log.active;
                const stopThere = async () => {
                    const stopped = new Promise((resolve) => { shell[when][op] = () => { resolve(); return DEAD; }; });
                    restore().catch(() => {});
                    await stopped;
                    shell[when] = {};
                };
                await stopThere();
                expect(marked()).toBe(true);
                const log = structuredClone({ active: shell.log.active, kept: shell.log.kept });
                await logged();
                expect(marked()).toBe(false);
                await expectLogEqualsStore();
                Object.assign(shell.log, log); // the same stop, and the loss at once
                env.window.localStorage.setItem(MARK, '1');
                await loseAndStart();
                await expectNeverRebuilt(gen);
            });

            // There the log is not this store's: it holds the lost records.
            it.each(['fails', 'is stopped'])('over a lost store, a restore that %s hides nothing: the records still come back from the log', async (how) => {
                const before = await withLog();
                await loseAndStart();
                if (how === 'fails') {
                    vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear').mockImplementationOnce(() => { throw new Error('full'); });
                    await expect((await policy()).restoreLost(VAULT_FIXTURE, { win: lostWin() })).rejects.toThrow('full');
                } else {
                    let atReplace;
                    vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear').mockImplementationOnce(() => { atReplace = marked(); throw new Error('stopped'); });
                    await (await policy()).restoreLost(VAULT_FIXTURE, { win: lostWin() }).catch(() => {});
                    expect(atReplace).toBe(false);
                }
                expect(marked()).toBe(false);
                expect(await lostLog()).toBe('ready');
                expect(await rebuild({ auto: true })).toBe('done');
                await expectBack(before);
            });

            it('over a lost store, every begin refused after it: the next loss is not rebuilt from the first log', async () => {
                await withLog();
                const { gen } = shell.log.active;
                await loseAndStart();
                shell.on['log.begin'] = () => { throw new Error('write failed'); };
                await (await policy()).restoreLost(VAULT_FIXTURE, { win: lostWin() });
                expect(marked()).toBe(true);
                await boot();
                await asked('log.begin');
                await wait();
                await loseAndStart();
                await expectNeverRebuilt(gen);
            });

            it('over a lost store, stopped between the replace and the mark: the next start sets it, also when every begin is refused', async () => {
                await withLog();
                const { gen } = shell.log.active;
                await loseAndStart();
                shell.on['log.begin'] = () => { throw new Error('write failed'); };
                await (await policy()).restoreLost(VAULT_FIXTURE, { win: lostWin() });
                env.window.localStorage.removeItem(MARK);
                let atInfo;
                shell.on['log.info'] = () => { atInfo = marked(); };
                await boot();
                await asked('log.begin');
                await wait();
                expect(atInfo).toBe(true);
                delete shell.on['log.info'];
                await loseAndStart();
                await expectNeverRebuilt(gen);
            });

            it('local storage takes no mark: the restore goes on', async () => {
                await withLog();
                const win = lostWin();
                win.localStorage = { getItem: () => null, setItem() { throw new Error('full'); }, removeItem() { throw new Error('full'); } };
                await env.window.CloudVault.importAll(VAULT_FIXTURE, { win });
                await logged();
                expect(bodyOf('w-80')).toBeUndefined();
                await expectLogEqualsStore();
            });
        });

        it('the phone cannot store the loss: the old reminders ring on until the person has added a medicine', async () => {
            await withLog();
            await loseDatabase();
            shell.state = 'none';
            shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
            await boot({ quiet: true });
            const { schedule } = env.window.LocalNotifications;
            const front = () => env.window.document.dispatchEvent(new env.window.CustomEvent('wg:local-reminders-reschedule'));
            const gone = () => env.window.localStorage.getItem('wg-reminders-gone');
            front();
            await wait(200);
            expect(schedule).not.toHaveBeenCalled();
            expect(gone()).toBeNull(); // the loss screen: the ones already set still ring
            const med = await env.window.apiCall('/api/medications', 'POST', { name: 'Metformin', dosage: '500mg', schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) });
            front();
            await vi.waitFor(() => expect(schedule.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0));
            await vi.waitFor(() => expect(gone()).toBe('yes'));
            // From here on they are this store's: the last one goes as usual.
            await env.window.apiCall(`/api/medications/${med.id}`, 'POST', { name: med.name, dosage: med.dosage, schedule: med.schedule, archived: true });
            front();
            await vi.waitFor(() => expect(schedule.mock.calls.at(-1)[0]).toEqual([]));
        });

        it('a shell that never says which ops it has: a healthy store sets its reminders at once', async () => {
            await withLog();
            shell.on['shell.ops'] = never;
            await boot({ patience: STATE_ANSWER_MS - 1000 }); // before the wait for the ops ends
            const { schedule } = env.window.LocalNotifications;
            expect(schedule).toHaveBeenCalled();
            schedule.mockClear();
            env.window.document.dispatchEvent(new env.window.CustomEvent('wg:local-reminders-reschedule'));
            await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
        });

        // Rule B13: the shell remembers the damage it told of, the page needs no
        // mark. The bad entry was answered, so nothing here waits for it.
        it.each([
            ['the database is whole: a new log with every row', false],
            ['the database is lost at the next start: what can be read, after the tap and with the note', true],
        ])('an answered entry goes bad while the app runs; %s', async (_, gone) => {
            const before = await withLog();
            await put(90);
            await settled();
            shell.log.active.file.pop();
            shell.log.damaged = true;
            shell.calls.length = 0;
            await put(91);
            await vi.waitFor(() => expect(logCalls('log.append')).toHaveLength(1));
            await put(92);
            await wait();
            expect(logCalls()).toHaveLength(1);
            expect(await waitingIds()).toEqual(['w-91', 'w-92']);
            if (gone) {
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                expect(await rebuild({ auto: true })).toBe('damaged');
                expect(await stored()).toEqual([]);
                expect(await rebuild({ damagedOk: true })).toBe('done');
                expect(await stored()).toEqual(expect.arrayContaining(before));
                expect(await back()).toMatchObject({ partial: true });
                return;
            }
            await logged();
            expect(logCalls('log.begin').map((c) => c.args.old)).toEqual(['aside']);
            expect(bodyOf('w-90')).toBeDefined();
            await expectLogEqualsStore();
        });

        it('a slow shell: no reminder is touched before the log told of the loss', async () => {
            await withLog();
            await loseDatabase();
            shell.state = 'none';
            shell.on['log.info'] = () => wait(600);
            await boot();
            expect(verdict).toBe('start');
            await vi.waitFor(() => expect(shell.state).toBe('lost'));
            await wait();
            expect(env.window.LocalNotifications.schedule).not.toHaveBeenCalled();
        });

        it('a shell that needs 20 s for its first answer: reminders are set at once, saves wait, then all is sent', async () => {
            await withLog();
            shell.on['log.info'] = () => wait(20000);
            await boot();
            expect(env.window.LocalNotifications.schedule).toHaveBeenCalled();
            await put(90);
            await wait(16000);
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(await waitingIds()).toContain('w-90');
            await vi.waitFor(() => expect(bodyOf('w-90')).toBeDefined(), { timeout: 10000 });
            await settled();
            await expectLogEqualsStore();
        }, 40000);

        it('a shell that tells of the loss after the limit of the reminders: the same as in time, and what was saved meanwhile stays', async () => {
            const before = await withLog();
            await loseDatabase();
            shell.state = 'none';
            shortLimit([LOG_ANSWER_MS]);
            let answer;
            shell.on['log.info'] = () => new Promise((resolve) => { answer = resolve; });
            await boot();
            expect(env.window.LocalNotifications.schedule).toHaveBeenCalled();
            const added = await put(90);
            shell.on = {};
            answer();
            await vi.waitFor(() => expect(shell.state).toBe('lost'));
            vi.restoreAllMocks();
            await boot();
            expect(verdict).toBe('lost');
            expect(await rebuild({ auto: true })).toBe('done');
            expect(await stored()).toEqual(expect.arrayContaining([...before, expect.objectContaining({ recordId: added.recordId })]));
        });

        it('a silent shell stops the reminders of an empty app for 15 s only, and the loss screen will not say that the old ones ring', async () => {
            await withLog();
            await loseDatabase();
            shell.state = 'none';
            shell.on['log.info'] = () => new Promise(() => {});
            const from = Date.now();
            await boot({ patience: 20000 });
            expect(env.window.LocalNotifications.schedule).toHaveBeenCalled();
            expect(Date.now() - from).toBeGreaterThan(14000);
            await vi.waitFor(() => expect(env.window.localStorage.getItem('wg-reminders-gone')).toBe('yes'));
        }, 40000);

        it('the store does not answer the reminders\' look at the log\'s generation: the next run sets them all the same', async () => {
            await logged();
            await env.window.apiCall('/api/medications', 'POST', { name: 'Aspirin', dosage: '100mg', schedule: '{"type":"daily","times":["09:00"]}' });
            await settled();
            const { schedule } = env.window.LocalNotifications;
            schedule.mockClear();
            shortLimit([STATE_ANSWER_MS]);
            const { transaction } = globalThis.IDBDatabase.prototype;
            const reads = vi.spyOn(globalThis.IDBDatabase.prototype, 'transaction').mockImplementation(function (names, mode, ...rest) {
                if (names === 'device' && mode === 'readonly') return { objectStore: () => ({ get: () => ({}) }) };
                return transaction.call(this, names, mode, ...rest);
            });
            const again = () => env.window.document.dispatchEvent(new env.window.CustomEvent('wg:local-reminders-reschedule'));
            again();
            await vi.waitFor(() => expect(reads.mock.calls.some(([names]) => names === 'device')).toBe(true));
            reads.mockRestore();
            again();
            await vi.waitFor(() => expect(schedule.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0), { timeout: 5000 });
        }, 15000);

        // Of the sender's 60 s for log.info the reminders wait 15 at most (here 30 ms).
        it('a new store, log.info is not answered: a medicine sets its reminders all the same, and with the last one deleted they are cleared', async () => {
            shortLimit([LOG_ANSWER_MS]);
            shell.on['log.info'] = never;
            await boot();
            const { schedule } = env.window.LocalNotifications;
            const medicine = { name: 'Aspirin', dosage: '100mg', schedule: '{"type":"daily","times":["09:00"]}' };
            const { id } = await env.window.apiCall('/api/medications', 'POST', medicine);
            await vi.waitFor(() => expect(schedule.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0), { timeout: 5000 });
            await env.window.apiCall(`/api/medications/${id}`, 'POST', { ...medicine, archived: true });
            await vi.waitFor(() => expect(schedule.mock.calls.at(-1)[0]).toEqual([]), { timeout: 5000 });
        }, 15000);

        // The first generation's keep mark is no sign of a restore (S12).
        it.each([
            ['fails', () => { throw new Error('write failed'); }],
            ['is not answered', never],
            ['ends the page', () => DEAD],
        ])('no log, the state comes late, and the first begin %s: the loss screen still comes, at every start', async (how, begin) => {
            await withLog();
            shell.log.answer('log.erase');
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            await loseDatabase();
            let first = true;
            shell.on['local.state'] = async (args) => { if (!args?.set && first) { first = false; await wait(STATE_ANSWER_MS + 300); } };
            shell.on['log.begin'] = begin;
            await boot();
            expect(verdict).toBe('start');
            await vi.waitFor(() => expect(logCalls('log.begin')).toHaveLength(1));
            await wait(1000);
            if (how !== 'ends the page') expect(shell.state).toBe('lost');
            for (let start = 0; start < 2; start += 1) {
                await boot();
                expect(verdict).toBe('lost');
            }
        }, 15000);
        it('killed right after the records are in: the Health bookmarks are gone already', async () => {
            await lost();
            const win = lostWin();
            win.localStorage.setItem('wg.health.anchors', '{"weight":"a1"}');
            shell.on['local.state'] = () => DEAD;
            rebuild({ win, auto: true });
            await vi.waitFor(() => expect(shell.calls.at(-1)).toEqual({ op: 'local.state', args: { set: 'has-data' } }));
            expect(JSON.parse(win.localStorage.getItem('wg.health.anchors'))).toEqual({});
        });

        // bd med-20x1: what is saved from a begin on is not in the log a loss would bring back.
        describe('the mark "saves can be missing", from a begin until the new log is complete', () => {
            const marked = () => env.window.localStorage.getItem('wg-log-behind') !== null;
            async function besideAnotherLog() {
                localStorageKept = {};
                const before = await withLog();
                expect(marked()).toBe(false);
                shell.log.active.gen = 'somebody-elses';
                return before;
            }

            it.each([
                ['fails', () => { throw new Error('write failed'); }],
                ['is not answered', never],
                ['ends the page', () => DEAD],
            ])('the begin %s, a save, then a loss: the note says that entries can be missing', async (_, begin) => {
                await besideAnotherLog();
                shell.on['log.begin'] = begin;
                await boot({ quiet: true });
                await asked('log.begin');
                await put(90);
                await wait();
                shell.on = {};
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                expect(await rebuild({ auto: true })).toBe('done');
                await boot();
                expect(bodyOf('w-80')).toBeTruthy();
                expect(bodyOf('w-90')).toBeUndefined();
                expect(await back()).toMatchObject({ behind: true });
            });

            it('goes once the new log is complete, not before', async () => {
                await besideAnotherLog();
                shell.on['log.complete'] = () => DEAD;
                await boot({ quiet: true });
                await asked('log.complete');
                expect(marked()).toBe(true);
                shell.on = {};
                await logged();
                await vi.waitFor(() => expect(marked()).toBe(false));
            });

            it('a shell without the log ops: never set', async () => {
                localStorageKept = {};
                shell = newShell({ logOps: false });
                await boot();
                await put(80);
                await wait();
                expect(marked()).toBe(false);
            });
        });

        it('an app nobody used loses its database: no note about records', async () => {
            await logged();
            await loseDatabase();
            await boot();
            await vi.waitFor(() => expect(shell.state).toBe('lost'));
            await boot();
            expect(verdict).toBe('lost');
            expect(await rebuild({ auto: true })).toBe('done');
            await boot();
            expect(verdict).toBe('start');
            expect(await back()).toBeNull();
        });

        it('a complete log with no entry is no loss: the app runs on with a new one', async () => {
            await logged();
            shell.log.active.file = [];
            const { gen } = shell.log.active;
            await loseDatabase();
            await logged();
            expect(verdict).toBe('start');
            expect(shell.state).not.toBe('lost');
            expect(shell.log.active.gen).not.toBe(gen);
            await expectLogEqualsStore();
            // Known as lost: nothing to bring back either.
            shell.log.active.file = [];
            await loseDatabase();
            shell.state = 'lost';
            await boot();
            expect(await lostLog()).toBe('none');
        });

        describe('Start new', () => {
            const startNew = async () => (await policy()).startNewAfterLoss({ win: lostWin() });

            it('keeps the log, and it never comes back by itself', async () => {
                await lost();
                const { gen } = shell.log.active;
                await startNew();
                expect(shell.log.kept.map((l) => l.gen)).toEqual([gen]);
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
                await expectLogEqualsStore();
            });

            it.each([['never got complete', () => { shell.log.active.complete = false; }], ['is gone', () => { shell.log.active = null; }]])('two losses, the second with a log that %s: the first log is still kept', async (_, second) => {
                await lost();
                await startNew();
                const first = structuredClone(shell.log.kept[0]);
                expect(entry('w-80', first)).toBeTruthy();
                await logged();
                await put(85);
                await settled();
                await vi.waitFor(() => expect(shell.state).toBe('has-data'));
                second();
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                await startNew();
                expect(shell.calls.at(-1)).toEqual({ op: 'local.reset', args: { keep: true, keepLog: true } });
                expect(shell.log.kept[0]).toEqual(first);
                expect(shell.state).toBe('none');
            });

            it.each([[null], ['erase failed']])('a loss while the log after a damaged one is filled: both are kept, also after the next one is complete (the first try: %s)', async (fails) => {
                await withLog();
                shell.log.damaged = true;
                const damaged = structuredClone(shell.log.active);
                shell.on['log.append'] = () => DEAD;
                await boot();
                await vi.waitFor(() => expect(logCalls('log.append')).toHaveLength(1));
                shell.on = {};
                expect(shell.log.aside).toEqual([damaged]);
                const cut = structuredClone(shell.log.active);
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                if (fails) {
                    shell.log.keepFails = fails;
                    await expect(startNew()).rejects.toThrow(fails);
                    expect(shell.log.kept).toEqual([damaged]);
                    expect(shell.log.active).toEqual(cut);
                    expect(shell.state).toBe('lost');
                    shell.log.keepFails = null;
                }
                await startNew();
                await logged();
                expect((await shell.log.answer('log.info')).kept).toBe(2);
                expect(shell.log.kept).toEqual([damaged, cut]);
                await expectLogEqualsStore();
            });

            it('a shell without the log ops: the reset says nothing of a log', async () => {
                shell = newShell({ logOps: false });
                await boot();
                await put(80);
                await vi.waitFor(() => expect(shell.state).toBe('has-data'));
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                await startNew();
                expect(shell.calls.at(-1)).toEqual({ op: 'local.reset', args: { keep: true } });
            });

            it.each([
                ['has no such argument yet', 'unsupported: keepLog', () => { shell.log.keeps = false; }],
                ['cannot keep it', 'erase failed', () => { shell.on['local.reset'] = () => { throw new Error('erase failed'); }; }],
                ['does not say whether it has one', 'bridge', () => { shell.on['shell.ops'] = () => { throw new Error('bridge'); }; }],
            ])('a shell that %s: nothing is reset', async (_, error, change) => {
                await lost();
                change();
                env.window.localStorage.setItem('kept', '1');
                await expect(startNew()).rejects.toThrow(error);
                expect(shell.log.active.complete).toBe(true);
                expect(shell.state).toBe('lost');
            });
        });

        describe('an erase', () => {
            const NOT_CONFIRMED = "The erase did not finish. Your records are still on this phone, but some of the app's other data may already be gone. Try again.";
            const erase = () => env.window.CloudVault.eraseDevice({ win: lostWin() });

            it.each([
                ['log.erase is refused', () => { shell.on['log.erase'] = () => { throw new Error('erase failed'); }; }],
                ['shell.ops fails', () => { shell.on['shell.ops'] = () => { throw new Error('bridge'); }; }],
            ])('%s: nothing on the phone is erased, and a second try goes through', async (_, fail) => {
                const before = await withLog();
                fail();
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                expect(await stored()).toEqual(before);
                expect(shell.calls.map((c) => c.op)).not.toContain('local.reset');
                await vi.waitFor(() => expect(shell.state).toBe('has-data'));
                shell.on = {};
                expect((await erase()).erased).toBe(true);
                expect(shell.log.active).toBeNull();
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
            });

            // Rule E4: a log is never complete without a record of the store.
            it('fails before the log went: a save made meanwhile is sent, without another save or start', async () => {
                await withLog();
                shell.on['log.erase'] = async () => {
                    await put(90);
                    throw new Error('erase failed');
                };
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                await settled();
                expect(bodyOf('w-90')).toMatchObject({ weight: 90 });
                await expectLogEqualsStore();
            });

            it.each([
                ['locked', () => { throw new Error('locked'); }],
                ['no answer', never],
            ])('fails once the log went (%s): nothing more is sent, and the next start fills a new log with all records', async (_, answer) => {
                await withLog();
                shortLimit();
                shell.on['local.reset'] = answer;
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                await put(90);
                await wait(100);
                expect(shell.log.active).toBeNull();
                await vi.waitFor(() => expect(shell.state).toBe('has-data'));
                shell.on = {};
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toMatchObject({ weight: 80 });
                expect(bodyOf('w-90')).toMatchObject({ weight: 90 });
                await expectLogEqualsStore();
            });

            it.each(['log.erase', 'local.reset'])('the app lock closes at %s: the records stay; after the unlock the reminders are set again and a second try goes through', async (op) => {
                const before = await withLog();
                shell.on[op] = () => { shell.locked = true; };
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                expect(await stored()).toEqual(before);
                shell.on = {};
                shell.locked = false;
                const schedule = vi.spyOn(env.window.LocalNotifications, 'schedule');
                env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
                await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
                expect((await erase()).erased).toBe(true);
                expect(await stored()).toEqual([]);
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
            });

            it('killed right after the log went: the records are still there, in a new log', async () => {
                const before = await withLog();
                shell.after['log.erase'] = () => DEAD;
                erase().catch(() => {}); // the dead page's own time limit
                await vi.waitFor(() => expect(logCalls('log.erase')).toHaveLength(1));
                await wait();
                shell.after = {};
                await logged();
                expect(verdict).toBe('start');
                expect(await stored()).toEqual(expect.arrayContaining(before));
                await expectLogEqualsStore();
            });

            // The shell's part (its reminders, the invite, the state) comes
            // before the clear: "erase failed" means it did none of it.
            it.each([
                ['fails', () => { throw new Error('erase failed'); }],
                ['is not answered', () => new Promise(() => {})],
            ])('local.reset %s: the records stay, the reminders are set again, a second try goes through', async (_, answer) => {
                const before = await withLog();
                shell.on['local.reset'] = answer;
                const schedule = vi.spyOn(env.window.LocalNotifications, 'schedule');
                const win = lostWin();
                env.window.localStorage.setItem('kept', '1');
                const erased = env.window.CloudVault.eraseDevice({ win });
                await expect(erased).rejects.toThrow(NOT_CONFIRMED);
                expect(win.location.replace).not.toHaveBeenCalled();
                expect(await stored()).toEqual(before);
                expect(env.window.localStorage.getItem('kept')).toBe('1');
                await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
                await vi.waitFor(() => expect(shell.state).toBe('has-data'));
                shell.on = {};
                expect((await erase()).erased).toBe(true);
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
            }, 30000);

            it('local.reset is answered after the limit: the records stay, and so do their reminders; the next start fills a new log with all of them', async () => {
                const before = await withLog();
                shortLimit();
                let answer;
                shell.after['local.reset'] = () => new Promise((resolve) => { answer = resolve; });
                const schedule = vi.spyOn(env.window.LocalNotifications, 'schedule');
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
                await wait();
                schedule.mockClear(); // the shell has dropped those by now
                shell.state = 'none';
                answer();
                await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
                await vi.waitFor(() => expect(shell.state).toBe('has-data'));
                expect(await stored()).toEqual(before); // and they stay
                await put(90);
                shell.after = {};
                await logged();
                expect(verdict).toBe('start');
                expect(await stored()).toEqual(expect.arrayContaining(before));
                expect(bodyOf('w-90')).toMatchObject({ weight: 90 });
                await expectLogEqualsStore();
            });

            it.each([['while the second try runs', true], ['after the second try', false]])('local.reset of the first try is answered %s: nothing comes back, no reminder is set', async (_, during) => {
                await withLog();
                shortLimit();
                let answer;
                shell.after['local.reset'] = () => new Promise((resolve) => { answer = resolve; });
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                await vi.waitFor(() => expect(shell.state).toBe('has-data')); // of the failed one
                await wait();
                shell.after = {};
                const schedule = vi.spyOn(env.window.LocalNotifications, 'schedule');
                // From here on: runs of the failed try may still end before it.
                shell.on['log.erase'] = () => { schedule.mockClear(); if (during) answer(); };
                expect((await erase()).erased).toBe(true);
                if (!during) answer();
                await wait(200);
                expect(schedule).not.toHaveBeenCalled();
                expect(shell.state).toBe('none');
                expect(shell.log.active).toBeNull();
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
            });

            // Bd med-3p2h.13: names in the reminders and in the home-screen widget's list. The phone's half is
            // mirrored from Notifications.kt schedule / clear and TodayWidget.kt set: a list is kept only for the
            // vault that set reminders since the last clear. Either way the app ends before the reload: with the records
            // erased the next start has no name, with the erase unfinished it has them all, and sets them again.
            describe.each([['erased, then the app ends', false], ['the app ends at the reset', true]])('%s', (_ending, dies) => it.each([
                ['before the reminders are handed over', 'supportsActions'],
                ['on the answer to the reminders', 'schedule'],
                ['on the way to the widget', 'isSupported'],
                ['on its last list to the widget', 'set'],
            ])('a run still waiting %s when the phone is reset: no medicine name comes back', async (_, at) => {
                await withLog();
                await port().put('medication', { recordId: 'm1', clientTs: Date.now(), deleted: false, name: 'Candecor', dosage: '8mg', schedule: '{"type":"daily","times":["09:00","21:00"]}', created_at: '2025-12-01T00:00:00Z' });
                const phone = { vault: false, rows: [], list: null };
                const names = () => JSON.stringify(phone).includes('Candecor');
                const after = []; // what reached the phone once it was reset
                let hold = false;
                let release;
                let waits = false;
                const held = new Promise((resolve) => { release = resolve; });
                const step = async (name) => { if (hold && name === at) { waits = true; await held; } };
                const plug = () => Object.assign(env.window.LocalNotifications, {
                    supportsActions: async () => { await step('supportsActions'); return true; },
                    schedule: async (items) => {
                        after.push('schedule');
                        Object.assign(phone, { vault: true, rows: items });
                        await step('schedule');
                        return items.length;
                    },
                });
                plug();
                vi.stubGlobal('HomeWidget', {
                    isSupported: async () => { await step('isSupported'); return true; },
                    set: async (list) => {
                        after.push('widget');
                        phone.list = phone.vault ? list : null;
                        await step('set');
                        return { stored: phone.vault };
                    },
                });
                shell.on['local.reset'] = () => { after.length = 0; Object.assign(phone, { vault: false, rows: [], list: null }); };
                if (dies) shell.after['local.reset'] = () => DEAD;
                const show = () => env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
                show();
                await vi.waitFor(() => expect(JSON.stringify(phone.list)).toContain('Candecor'));
                hold = true;
                show();
                show(); // and one queued behind it
                await vi.waitFor(() => expect(waits).toBe(true));
                expect(names()).toBe(true);
                const erased = erase();
                if (dies) {
                    erased.catch(() => {}); // the dead page's own time limit
                    await vi.waitFor(() => expect(shell.calls.at(-1).op).toBe('local.reset'));
                    await wait();
                } else expect((await erased).erased).toBe(true);
                expect(names()).toBe(false);
                release();
                show(); // the page lives on until the reload
                await wait(200);
                expect(after).not.toContain('schedule');
                expect(phone).toEqual({ vault: false, rows: [], list: null });

                hold = false;
                shell.after = {};
                await logged();
                expect((await stored()).some((row) => row.recordId === 'm1')).toBe(dies);
                plug();
                show();
                await vi.waitFor(() => expect(phone.list).not.toBeNull());
                expect(phone.rows.length > 0).toBe(dies);
                expect(JSON.stringify(phone.list).includes('Candecor')).toBe(dies);
            }));

            // The sender is stopped by the erase, and the erase fails before the
            // sender is through with that: at one of these steps, whichever it is.
            it('fails while the stopped sender still winds up: what waits is sent all the same', async () => {
                await withLog();
                const native = env.window.LocalNotifications.__native;
                const { has } = native;
                const steps = async (n) => { for (let i = 0; i < n; i += 1) await null; };
                for (let step = -40; step <= 40; step += 1) {
                    let goOn;
                    const still = new Promise((resolve) => { goOn = resolve; });
                    let held = false;
                    native.has = async (op) => {
                        if (op === 'log.append') { held = true; await still; }
                        return has(op);
                    };
                    startLog({ win: env.window }); // a sender in its handshake
                    await vi.waitFor(() => expect(held).toBe(true));
                    shell.on['log.erase'] = async () => {
                        await put(200 + step);
                        steps(-step).then(goOn);
                        await steps(step);
                        throw new Error('erase failed');
                    };
                    await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                    native.has = has;
                    shell.on = {};
                    await vi.waitFor(async () => expect(await waitingIds(), `step ${step}`).toEqual([]), { timeout: 1000 });
                }
                await expectLogEqualsStore();
            }, 60_000);

            it('the second try goes through although the phone has nothing left to erase', async () => {
                await withLog();
                shortLimit();
                shell.after['local.reset'] = never; // done, but not answered
                await expect(erase()).rejects.toThrow(NOT_CONFIRMED);
                expect(shell.log.active).toBeNull();
                shell.after = {};
                expect((await erase()).erased).toBe(true);
                expect(await stored()).toEqual([]);
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
            });

            it('killed right after the reset: the records are still there, in a new log, with their reminders', async () => {
                const before = await withLog();
                shell.after['local.reset'] = () => DEAD;
                erase().catch(() => {});
                await vi.waitFor(() => expect(shell.calls.at(-1).op).toBe('local.reset'));
                await wait();
                shell.after = {};
                await logged();
                expect(verdict).toBe('start');
                expect(shell.state).toBe('has-data');
                expect(await stored()).toEqual(expect.arrayContaining(before));
                await expectLogEqualsStore();
            });

            it('the store cannot be cleared after the reset: said so, the reminders are set again', async () => {
                const before = await withLog();
                const schedule = vi.spyOn(env.window.LocalNotifications, 'schedule');
                const real = indexedDB.deleteDatabase;
                indexedDB.deleteDatabase = () => { const req = {}; queueMicrotask(() => req.onblocked()); return req; };
                try {
                    await expect(erase()).rejects.toThrow('Close other open tabs');
                } finally {
                    indexedDB.deleteDatabase = real;
                }
                expect(await stored()).toEqual(before);
                await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
            });

            it('between the reset and the clear the page sets no reminder', async () => {
                await withLog();
                const schedule = vi.spyOn(env.window.LocalNotifications, 'schedule');
                shell.after['local.reset'] = async () => {
                    schedule.mockClear();
                    env.window.document.dispatchEvent(new env.window.CustomEvent('wg:local-reminders-reschedule'));
                    await wait(200);
                };
                expect((await erase()).erased).toBe(true);
                expect(schedule).not.toHaveBeenCalled();
            });

            // "write failed" comes last, when all the rest is cleared (MainActivity.kt):
            // a full phone, or a damaged database set aside that it could not delete.
            it.each([
                ['the next try', false],
                ['a try after a restart', true],
            ])('the reset ends with "write failed": the records go, but it says "did not finish"; %s ends it, nothing comes back', async (_, restarts) => {
                await withLog();
                shell.on['local.reset'] = () => { throw new Error('write failed'); };
                await expect(erase()).rejects.toThrow('The erase did not finish: some of your data may still be on this phone.');
                expect((await indexedDB.databases()).map((d) => d.name)).not.toContain('medtracker-cloud');
                expect(shell.log.active).toBeNull();
                if (restarts) {
                    await logged();
                    expect(verdict).toBe('start');
                    expect((await stored()).filter((r) => r.recordType === 'weight')).toEqual([]);
                }
                shell.on = {};
                expect((await erase()).erased).toBe(true);
                await logged();
                expect(verdict).toBe('start');
                expect(bodyOf('w-80')).toBeUndefined();
            });
        });
    });

    it('one row per id: the highest stamp whatever its type; at the same stamp the delete, else the lower type', async () => {
        const { rowsFromLog } = await import('../../../cloud/js/local-rebuild.js');
        await logged(); // for the diagnostic line
        const row =(recordId, recordType, clientTs, deleted = false) => ({ recordId, recordType, clientTs, deleted });
        const pick = (...rows) => rowsFromLog(rows.map((r) => JSON.stringify(r)));
        expect(pick(row('a', 'bp', 5), row('a', 'weight', 6), row(1, 'bp', 1), row('1', 'bp', 2))).toEqual([row('a', 'weight', 6), row(1, 'bp', 1), row('1', 'bp', 2)]);
        expect(lines).toEqual([]);
        for(const [won, other] of [[row('a', 'weight', 5, true), row('a', 'bp', 5)], [row('a', 'bp', 5), row('a', 'weight', 5)], [row('a', 'bp', 5, true), row('a', 'weight', 5, true)]]) {
            expect(pick(won, other)).toEqual([won]);
            expect(pick(other, won)).toEqual([won]);
        }
        expect(new Set(lines)).toEqual(new Set(['app log: one id under two types with the same stamp']));
    });

    // The check the local-mode suites run after each test must be able to fail
    // (bd med-4kmt.14.4). Past sync.js: a writer that goes around stampAndPut.
    it.each([
        ['adds a row', (rows) => rows.put({ recordId: 'around', recordType: 'weight', clientTs: 5, deleted: false, weight: 1 })],
        ['changes a body under the same stamp', (rows, row) => rows.put({ ...row, weight: 99 })],
        ['changes a stamp', (rows, row) => rows.put({ ...row, clientTs: row.clientTs + 1 })],
        ['changes the type', (rows, row) => rows.put({ ...row, recordType: 'bp' })],
        ['removes a row', (rows, row) => rows.delete(row.recordId)],
    ])('a writer that goes around the waiting list and %s: the check fails', async (_, write) => {
        await logged();
        const row = await put(80);
        await settled();
        await expectLogEqualsStore();
        await new Promise((resolve, reject) => {
            const req = indexedDB.open('medtracker-cloud');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                const tx = req.result.transaction('records', 'readwrite');
                write(tx.objectStore('records'), row);
                tx.oncomplete = () => { req.result.close(); resolve(); };
            };
        });
        await expect(expectLogEqualsStore()).rejects.toThrow('the log equals the store');
        await logged(); // nor does the next start hide it
        await expect(expectLogEqualsStore()).rejects.toThrow('the log equals the store');
    });

    // Rule P7: a row the app writes by itself over an empty store with the current
    // time would beat the one in a good log. A new one belongs on the list of
    // the rebuild (bd med-4kmt.14.5, B2).
    it('a fresh start and every read stamp no row with the current time',async () => {
        await boot();
        const { window } = env;
        // Every read the router knows: reads materialize rows too.
        const reads = [...read('../../../cloud/js/apishim.js').matchAll(/path === '(\/api\/[^']*)' && method === 'GET'/g)].map((m) => m[1]);
        expect(reads.length).toBeGreaterThan(40);
        for (const path of ['/api/bootstrap', '/api/settings', '/api/medications', ...reads]) await window.apiCall(path).catch(() => {});
        await materializationSettled();
        const rows = await readAllLocalRecords();
        expect(rows.map((r) => r.recordType)).toContain('ledgercut');
        expect(rows.filter((r) => r.clientTs > 1).map((r) => `${r.recordType} ${r.recordId}`).sort()).toEqual([]);
    });

    it('an erase: no log call once it began but its own, and the next start has a new log', async () => {
        await logged();
        await put(80);
        await settled();
        shell.calls.length = 0;
        const { window } = env;
        const { erased } = await window.CloudVault.eraseDevice({
            win: { localStorage: window.localStorage, sessionStorage: window.sessionStorage, LocalNotifications: window.LocalNotifications, location: { replace() {} } },
        });
        expect(erased).toBe(true);
        expect(logCalls().map((c) => c.op)).toEqual(['log.erase']);
        expect(shell.log.active).toBeNull();
        await logged();
        expect(entry('w-80')).toBeUndefined();
        await expectLogEqualsStore();
    });

    it('a failing log: one diagnostic line per kind, with the count and nothing of the person', async () => {
        await logged();
        shell.on['log.append'] = ({ rows }) => { throw new Error(`cannot store ${rows[0].id}`); };
        await put(80);
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        await put(81);
        await wait();
        shell.on['log.append'] = () => { throw new Error('write failed'); };
        await put(82);
        await vi.waitFor(() => expect(lines).toHaveLength(2));
        expect(lines).toEqual(['app log: failed, 1 waiting', 'app log: write failed, 3 waiting']);
    });

    it('a shell without the op: no call and no waiting key, over saves, a restore and a second start; a restore leaves its mark', async () => {
        shell = newShell({ logOps: false });
        await boot();
        await put(80);
        await port().del('weight', 'w-80');
        expect(await logKeys()).toEqual({});
        await env.window.CloudVault.importAll(VAULT_FIXTURE);
        await boot();
        await put(81);
        await wait();
        expect(await logKeys()).toEqual({ logKeep: true });
        expect(logCalls()).toEqual([]);
    });
});
