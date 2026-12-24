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
import { LOG_ANSWER_MS } from '../../../cloud/js/local-log.js';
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
        env?.cleanup();
        env = null;
    }

    // Outside boot(), see cloud.local-database-lost.test.js.
    const pageMocks = () => ({ reload: vi.fn(), schedule: vi.fn(async (items) => items.length), permission: vi.fn(async () => 'granted') });

    // One app open; resolves once it is ready, or held by the start check.
    async function boot() {
        closePage();
        shell.calls.length = 0;
        const { schedule, permission, reload } = pageMocks();
        env = loadFrontendEnv();
        const { window } = env;
        window.fetch = globalThis.fetch;
        lines = [];
        const written = lines;
        window.wgNative = { // the diagnostic log (passkey-diag.js)
            addEventListener() {},
            // "no answer" comes from a page killed 15 s ago, in an earlier test.
            postMessage(m) { const { line } = JSON.parse(JSON.parse(m).args.entry); if (line?.startsWith('app log') && !line.includes('no answer')) written.push(line); },
        };
        vi.stubGlobal('window', window);
        const call = shell.callFrom(page);
        let listed = null;
        const notifications = {
            isSupported: () => true, copy: { device: 'phone' }, schedule, permission, onAction() {},
            __native: { platform: 'android', call, has: async (op) => (await (listed ??= call('shell.ops').catch(() => []))).includes(op) },
        };
        window.LocalNotifications = notifications;
        vi.stubGlobal('LocalNotifications', notifications);
        verdict = await new Promise((resolve) => {
            const load = async (spec) => {
                const mod = await MODULES[spec]();
                if (spec !== '/js/local-policy.js') return mod;
                const win = { LocalNotifications: notifications, location: { reload }, document: window.document, sessionStorage: { getItem: () => null, setItem() {} } };
                return { ...mod, checkStore: async () => { const v = await mod.checkStore({ win }); resolve(v); return v; } };
            };
            new Function('window', '__imp', LOCAL_BOOT_SRC)(window, load); // eslint-disable-line no-new-func
        });
        if (verdict !== 'start') return;
        await window.MedTrackerCloudReady;
        await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
        await materializationSettled();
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
    // The answer limit of a log call runs out after 30 ms.
    function shortLimit() {
        const real = globalThis.setTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...rest) => real(fn, ms === LOG_ANSWER_MS ? 30 : ms, ...rest));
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

        it('a store without a generation beside a log that never got complete: a new one, the old one dropped', async () => {
            await logged();
            await put(80);
            await settled();
            shell.log.active.complete = false;
            const { gen } = shell.log.active;
            await loseDatabase();
            shell.state = 'none';
            await logged();
            expect(shell.log.active.gen).not.toBe(gen);
            expect(shell.log.kept).toEqual([]);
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

        it('a store without a generation beside a complete log: nothing is written to the log', async () => {
            await logged();
            await put(80);
            await settled();
            const before = structuredClone(shell.log.active);
            await loseDatabase();
            shell.state = 'none';
            await boot();
            await put(81);
            await wait();
            expect(verdict).toBe('start');
            expect(lines).toEqual(['app log: store without a generation, 0 waiting']);
            expect(shell.log.active).toEqual(before);
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(await logKeys()).toEqual({});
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
            ['of this store, not complete', false, async () => { shell.log.active.complete = false; }],
            ['of this store, complete', true, async () => {}],
            ['of another store, not complete', false, async () => { shell.log.active.complete = false; shell.log.active.gen = 'somebody-elses'; }],
            ['beside a store without a generation, not complete', false, async () => { shell.log.active.complete = false; await loseDatabase(); shell.state = 'none'; }],
        ])('a damaged log %s: no begin, no append', async (_, complete, change) => {
            for (const damaged of [true, undefined]) { // undefined: the shell does not say
                shell = newShell();
                await logged();
                await put(80);
                await settled();
                await change();
                shell.log.damaged = damaged;
                const before = structuredClone(shell.log.active);
                await boot();
                await put(81);
                await wait();
                expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
                expect(shell.log.active).toEqual(before);
                expect(before.complete).toBe(complete);
            }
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

        it('another generation than the log has: a new log, filled',async () => {
            await logged();
            await put(80);
            await settled();
            shell.log.active.gen = 'somebody-elses';
            await logged();
            expect(logCalls('log.begin').map((c) => c.args)).toEqual([{ gen: (await logKeys()).logGen, old: 'drop' }]);
            expect(shell.log.kept).toEqual([]);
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
        async function restoredAfterLoss({ opsFail = false } = {}) {
            await logged();
            await put(80, 'only-in-the-log');
            await settled();
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            await loseDatabase();
            if (opsFail) shell.on['shell.ops'] = () => { throw new Error('bridge'); };
            await boot();
            expect(verdict).toBe('lost');
            await (await policy()).restoreLost(VAULT_FIXTURE, { win: { LocalNotifications: env.window.LocalNotifications, localStorage: env.window.localStorage, location: { reload() {} } } });
            const { logGen, logKeep } = await logKeys();
            expect(logKeep).toBe(true);
            expect(typeof logGen).toBe(opsFail ? 'undefined' : 'string');
            shell.on = {};
        }
        function expectOldLogKept() {
            expect(shell.log.kept).toHaveLength(1);
            expect(entry('only-in-the-log', shell.log.kept[0])).toBeTruthy();
        }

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

        it('after a loss, the old log is reported damaged: no begin, the mark and the list stay', async () => {
            await restoredAfterLoss();
            shell.log.damaged = true;
            await boot();
            await put(81);
            await wait();
            expect(logCalls().map((c) => c.op)).toEqual(['log.info']);
            expect(entry('only-in-the-log')).toBeTruthy();
            expect((await logKeys()).logKeep).toBe(true);
            expect(await waitingIds()).toContain('w-81');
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

        // The database is gone and the shell's state says nothing of it: the app
        // runs empty, and the person restores their file in Settings.
        async function restoredOverEmptyStart(has) {
            await logged();
            await put(80, 'only-in-the-log');
            await settled();
            await loseDatabase();
            shell.state = 'none';
            await boot();
            expect(verdict).toBe('start');
            await wait();
            if (has) env.window.LocalNotifications.__native.has = has;
            await env.window.CloudVault.importAll(VAULT_FIXTURE);
            const { logKeep, logGen } = await logKeys();
            expect(logKeep).toBe(true);
            // Only a shell that says it has the op: an unanswered one may be an iPhone.
            expect(typeof logGen).toBe(has ? 'undefined' : 'string');
        }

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

    it('an erase: no log call once it began, and the next start has a new log', async () => {
        await logged();
        await put(80);
        await settled();
        shell.calls.length = 0;
        const { window } = env;
        const { erased } = await window.CloudVault.eraseDevice({
            win: { localStorage: window.localStorage, sessionStorage: window.sessionStorage, LocalNotifications: window.LocalNotifications, location: { replace() {} } },
        });
        expect(erased).toBe(true);
        expect(logCalls()).toEqual([]);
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
