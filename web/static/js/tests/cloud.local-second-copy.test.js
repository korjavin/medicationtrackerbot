// bd med-4kmt.9 — the page writes the second copy of the records
// (web/cloud/js/local-copy.js), over the REAL local-boot.js body, a
// fake-indexeddb store and a fake of the shell's half (the CONTRACT of bd
// med-4kmt.8). Next to cloud.local-database-lost.test.js, not in it: each boot
// loads the whole app, and one file for both would pass Node's heap limit.
import 'fake-indexeddb/auto';
import { forceCloseDatabase } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    afterEach, beforeEach, describe, expect, it, vi
} from 'vitest';
import { loadFrontendEnv, createMockResponse } from './helpers/frontend-harness.js';
import { installApiCache } from './helpers/cloud-shim-harness.js';
import { localRecordsPort,onLocalStoreGone, readAllLocalRecords } from '../../../cloud/js/sync.js';
import { cancelReminderRecompute } from '../../../cloud/js/reminders.js';
import { materializationSettled } from '../../../cloud/js/apishim.js';
import { cachedDb } from '../../../cloud/js/localdb.js';
import { STORE_ANSWER_MS } from '../../../cloud/js/local-state.js';
import { copyTooLarge, PUT_ANSWER_MS } from '../../../cloud/js/local-copy.js';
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

async function deleteDb() {
    await materializationSettled();
    return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('medtracker-cloud');
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
    });
}

describe('local-only mode second copy (med-4kmt.9)', () => {
    let env;
    let shell; // outlives a page
    let verdict;
    let reload;
    let releases; // of whatever a test holds; a page never closes over a held read

    function newShell() {
        const s = {
            state: undefined, locked: false, on: {}, puts: [], loads: [], calls: [], running: 0, overlapped: false,
            max: 64 * 1024 * 1024, latest: null, older: null, promotedFor: null, tooLarge: false,
            ops: ['shell.ops', 'local.state', 'local.reset', 'copy.put', 'copy.info', 'copy.take'],
        };
        s.call = vi.fn(async (op, args) => {
            s.calls.push(op);
            if (s.locked) throw new Error('locked');
            if (op.startsWith('copy.') && !s.ops.includes(op)) throw new Error('unsupported');
            const noData = () => { if ((s.state ?? 'none') !== 'has-data') throw new Error('no data'); };
            if (op === 'copy.put' && args.tooLarge === true) {
                noData();
                s.tooLarge = true;
                s.calls.push('too large');
                return {};
            }
            if (op === 'copy.put') {
                // Every put that reached the shell, taken or not: a guard of the page
                // that fails must not hide behind the shell's own "no data".
                s.puts.push(args.vault);
                s.loads.push(args.load);
                s.overlapped ||= s.running > 0;
                s.running += 1;
                try {
                    if (typeof args.vault !== 'string' || !args.vault) throw new Error('invalid vault');
                    if (args.vault.length > s.max) { s.tooLarge = true; throw new Error('too large'); }
                    noData();
                    if (s.on[op]) await s.on[op](args);
                    noData(); // again right before the rename
                    if (/^[\w-]{8,64}$/.test(args.load) && args.load !== s.promotedFor) {
                        s.promotedFor = args.load; // also with nothing to promote
                        if (s.latest) s.older = s.latest;
                    }
                    s.latest = { vault: args.vault, at: Date.now() };
                    s.tooLarge = false;
                    if (s.loseAnswer) return await new Promise(() => {});
                    return { at: s.latest.at };
                } finally {
                    s.running -= 1;
                }
            }
            if (s.on[op]) {
                const answer = await s.on[op](args);
                if (answer !== undefined) return answer;
            }
            if (op === 'shell.ops') return s.ops;
            if (op === 'setEgressHosts') return { changed: false };
            if (op === 'copy.info') return { latest: s.latest && { at: s.latest.at }, older: s.older && { at: s.older.at }, tooLarge: s.tooLarge, max: s.max };
            const setState = (state) => {
                if (state === 'none') { s.latest = null; s.older = null; s.tooLarge = false; }
                s.state = state;
            };
            if (op === 'local.reset') { setState('none'); return true; }
            if (op === 'local.state') {
                if (args?.set) setState(args.set);
                return { state: s.state ?? 'none' };
            }
            return true;
        });
        return s;
    }

    beforeEach(async () => {
        allowConsoleNoise();
        releases = [];
        await deleteDb();
        vi.stubGlobal('fetch', vi.fn(async () => createMockResponse({ status: 503, json: {} })));
        shell = newShell();
    });

    afterEach(async () => {
        releases.forEach((release) => release());
        await wait(20);
        closePage();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function closePage() {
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
        shell.puts.length = 0;
        shell.loads.length = 0;
        shell.calls.length = 0;
        const { schedule, permission, ...mocks } = pageMocks();
        reload = mocks.reload;
        env = loadFrontendEnv();
        const { window } = env;
        window.fetch = globalThis.fetch;
        vi.stubGlobal('window', window);
        let listed = null;
        const notifications = {
            isSupported: () => true, copy: { device: 'phone' }, schedule, permission, onAction() {},
            __native: { platform: 'android', call: shell.call, has: async (op) => (await (listed ??= shell.call('shell.ops').catch(() => []))).includes(op) },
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
        await vi.waitFor(() => expect(shell.call).toHaveBeenCalledWith('setEgressHosts', expect.anything()));
        await (await policy()).egressIdle();
        await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
        await materializationSettled();
    }

    const put = (weight) => localRecordsPort().put('weight', { recordId: `w-${weight}`, clientTs: Date.now(), deleted: false, weight, measured_at: '2026-12-20T08:00:00Z' });
    const hide = () => setVisible('hidden');
    function setVisible(state) {
        const { window } = env;
        Object.defineProperty(window.document, 'visibilityState', { configurable: true, value: state });
        window.document.dispatchEvent(new window.Event('visibilitychange'));
    }
    const weightsIn = (vault) => JSON.parse(vault).data.weight.logs.map((r) => r.weight).sort();
    const putsReach = (n) => vi.waitFor(() => expect(shell.puts).toHaveLength(n));
    // Nothing more comes: past every read and answer the fake can have open.
    const putsStay = async (n) => { await wait(); expect(shell.puts).toHaveLength(n); };

    // A store with one weight, copied, and nothing written since.
    async function copied() {
        await boot();
        await put(80);
        await putsReach(1);
        await wait();
        await boot();
        await putsReach(1);
        await wait();
    }
    const eraseWin = (more) => ({
        localStorage: env.window.localStorage, sessionStorage: env.window.sessionStorage,
        LocalNotifications: env.window.LocalNotifications, location: { replace() {} }, ...more,
    });
    // One of the page's two time limits runs out after 30 ms. Only the one a test
    // is about: a real read can take longer than that on a busy machine.
    function shortLimit(limit) {
        const real = globalThis.setTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...rest) => real(fn, ms === limit ? 30 : ms, ...rest));
    }

    // The export's read (the only getAll over the whole records store) delivers
    // when the test says so. Resolves `reading` once it was asked for.
    function holdExport({ fail = false } = {}) {
        let release;
        let asked;
        const gate = new Promise((resolve) => { release = resolve; });
        const reading = new Promise((resolve) => { asked = resolve; });
        releases.push(() => release());
        const real = globalThis.IDBObjectStore.prototype.getAll;
        const spy = vi.spyOn(globalThis.IDBObjectStore.prototype, 'getAll').mockImplementation(function held(...args) {
            const req = real.apply(this, args);
            if (this.name !== 'records' || args.length) return req;
            spy.mockRestore();
            const out = { error: new DOMException('Internal error', 'UnknownError') };
            req.onsuccess = async () => {
                out.result = req.result;
                asked();
                await gate;
                if (fail) out.onerror(); else out.onsuccess();
            };
            return out;
        });
        return { reading, release };
    }
    // One shell op answers when the test says so.
    function holdOp(op, when = () => true) {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        releases.push(() => release());
        shell.on[op] = (args) => (when(args) ? gate : undefined);
        return release;
    }

    describe('at the start', () => {
        it('one put with every record; neither its read nor its put holds the app up', async () => {
            await copied();
            await put(81);
            const { reading, release } = holdExport();
            const answer = holdOp('copy.put');
            await boot(); // resolves with the read still open
            await reading;
            expect(shell.puts).toEqual([]);
            release();
            await putsReach(1); // and is open itself
            expect((await env.window.apiCall('/api/weight?days=0&limit=10')).map((r) => r.weight).sort()).toEqual([80, 81]);
            expect(weightsIn(shell.puts[0])).toEqual([80, 81]);
            const { window } = env;
            const cache = installApiCache(window);
            window.MedTrackerDB.ApiCache.getWithMeta = async (k) => (cache.has(k) ? { data: cache.get(k), timestamp: Date.now() } : null);
            window.eval(read('../features/today.js')); // the harness leaves it out
            window.featureSettings = { medication: false, bp: false, weight: false, food: true, workout: false, health: false, gamification: false };
            window.featureSettingsLoaded = true;
            const now = new Date();
            const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
            await window.apiCall('/api/food/log', 'POST', { // saved while the put is open
                eaten_at: `${day}T00:01:00`, weight: 100, carbs: 20, protein: 5, fat: 2, calories: 130, name: 'Toast', barcode: '', per_100g: false,
            });
            window.AppStore.set('currentTab', 'today');
            await window.loadToday();
            await vi.waitFor(() => expect(window.document.querySelector('#today-content [data-section="fuel"] .wg-stat__value')?.textContent).toBe('130'));
            expect(shell.running).toBe(1); // still not answered
            answer();
            await putsStay(1);
        });

        it('it is the vault of the move stash, not a backup: secrets and the last backup kept, no new one marked', async () => {
            await boot();
            await env.window.CloudVault.importAll(VAULT_FIXTURE);
            await boot();
            await putsReach(1);
            const before = await readAllLocalRecords();
            const { recordsToVault } = await import('../../../domain/vault.js');
            const vault = JSON.parse(shell.puts[0]);
            expect(shell.puts[0]).toBe(JSON.stringify(vault)); // no indentation
            const same = (v) => ({ ...v, exported_at: null });
            expect(same(vault)).toEqual(same(JSON.parse(JSON.stringify(recordsToVault(before, { now: Date.now(), includeSecrets: true })))));
            const { data } = JSON.parse(VAULT_FIXTURE);
            expect(vault.data.protection).toEqual(data.protection);
            expect(vault.data.integrations).toEqual(data.integrations);
            expect(env.window.localStorage.getItem('wg.backup.last')).toBeNull();
        });

        it('fed to importAll on an empty store it gives back every record', async () => {
            await boot();
            await env.window.CloudVault.importAll(VAULT_FIXTURE);
            await boot();
            await putsReach(1);
            const [vault] = shell.puts;
            const live = async () => Object.groupBy((await readAllLocalRecords()).filter((r) => !r.deleted), (r) => r.recordType);
            const count = (byType) => Object.fromEntries(Object.entries(byType).map(([t, list]) => [t, list.length]).sort());
            const before = await live();
            closePage();
            await deleteDb();
            shell.state = 'none';
            await boot();
            expect((await readAllLocalRecords()).some((r) => r.recordType === 'weight')).toBe(false);
            await env.window.CloudVault.importAll(vault);
            expect(count(await live())).toEqual(count(before));
        });

        it('the first start after the update, state none over records: one put, once the shell confirmed has-data', async () => {
            await copied();
            shell.state = undefined;
            const confirm = holdOp('local.state', (args) => args?.set === 'has-data');
            await boot();
            await putsStay(0);
            confirm();
            await putsReach(1);
            expect(weightsIn(shell.puts[0])).toEqual([80]);
            expect(shell.loads[0]).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
            await putsStay(1);
        });

        it('the first entry on a new phone: one put', async () => {
            await boot();
            await putsStay(0);
            await put(80);
            await putsReach(1);
            expect(weightsIn(shell.puts[0])).toEqual([80]);
            await putsStay(1);
        });

        it('longer than the shell\'s max: no vault is sent, "too large" once, also after more writes', async () => {
            await copied();
            shell.max = shell.puts[0].length - 1;
            await boot();
            await vi.waitFor(() => expect(shell.tooLarge).toBe(true));
            expect(copyTooLarge()).toBe(true);
            await put(81);
            hide();
            await putsStay(0);
            expect(shell.calls.filter((c) => c === 'too large')).toHaveLength(1);
            shell.max += 1;
            await localRecordsPort().del('weight', 'w-81');
            await boot();
            await putsReach(1); // exactly max is sent
            await wait();
            expect(copyTooLarge()).toBe(false);
        });

        it.each([
            ['refuses', () => { throw new Error('unsupported'); }],
            ['never answers', () => new Promise(() => {})],
            ['names no max', () => ({ latest: null, older: null, tooLarge: false })],
        ])('copy.info %s: no put in this page, the app works', async (_, info) => {
            await copied();
            shell.on['copy.info'] = info;
            await boot();
            await put(81);
            hide();
            await putsStay(0);
            expect(shell.calls).not.toContain('copy.put');
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(2);
        });

        it('a shell without copy.put: none of the three ops is called, at the start or on leaving', async () => {
            shell.ops = ['shell.ops', 'local.state', 'local.reset'];
            await boot();
            await put(80);
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            await boot();
            await put(81);
            hide();
            await wait();
            expect(shell.calls.filter((op) => op.startsWith('copy.'))).toEqual([]);
        });
    });

    describe('no put', () => {
        it.each(['lost', 'locked'])('a start that is %s', async (kind) => {
            await copied();
            if (kind === 'lost') shell.state = 'lost'; else shell.locked = true;
            await boot();
            expect(verdict).toBe(kind);
            hide();
            await putsStay(0);
        });

        it('a new install: no state, no records', async () => {
            await boot();
            hide();
            await putsStay(0);
        });

        // Guard b. The state says has-data: every entry was deleted by hand.
        it('a store with settings rows only', async () => {
            await copied();
            await localRecordsPort().del('weight', 'w-80');
            await localRecordsPort().put('settings', { recordId: 'settings', clientTs: Date.now(), deleted: false });
            hide();
            await putsStay(1);
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            await putsStay(0);
        });

        // Guard a.
        it('a start whose state the shell did not answer', async () => {
            await copied();
            shell.on['local.state'] = () => { throw new Error('busy'); };
            await boot();
            expect(verdict).toBe('start');
            hide();
            await putsStay(0);
        });

        // The guards again, each made false only after the export was read.
        async function readThen(change, { fail, limit } = {}) {
            await copied();
            if (limit) shortLimit(limit);
            const { reading, release } = holdExport({ fail });
            await put(81);
            hide();
            await reading;
            await change();
            release();
            await putsStay(1);
        }

        it('guard a: the state becomes none while the export is read', async () => {
            await readThen(async () => {
                await env.window.CloudVault.importAll({ format: 'medtracker-vault', version: 1, data: {} });
                expect(shell.state).toBe('none');
            });
        });

        it('guard c: an erase began while the export was read, its none not answered yet', async () => {
            let erase;
            let answer;
            await readThen(async () => {
                answer = holdOp('local.state', (args) => args?.set === 'none');
                erase = env.window.CloudVault.eraseDevice({ win: eraseWin() });
                await vi.waitFor(() => expect(shell.calls.at(-1)).toBe('local.state'));
            });
            answer();
            await erase;
            hide();
            await putsStay(1);
        });

        it('guard c: the connection closed while the export was read, the rows intact', async () => {
            await readThen(async () => {
                forceCloseDatabase(await cachedDb());
                await vi.waitFor(() => expect(reload).toHaveBeenCalled());
                expect(shell.state).toBe('has-data');
            });
        });

        it('guard d: the read fails', async () => {
            // The wait: a real failed read rejects with its transaction, not before it.
            await readThen(() => wait(), { fail: true });
        });

        it('guard d: the read takes longer than the store may; its late rows are not put', async () => {
            await readThen(() => wait(), { limit: STORE_ANSWER_MS });
        });

        it('the store was wiped under the open page', async () => {
            await copied();
            await deleteDb();
            hide();
            await putsStay(1);
            await vi.waitFor(() => expect(shell.state).toBe('lost'));
            hide();
            await putsStay(1);
        });
    });

    describe('on leaving', () => {
        it('only after a write, and once for it', async () => {
            await copied();
            hide();
            await putsStay(1);
            await put(81);
            setVisible('visible');
            await putsStay(1);
            hide();
            await putsReach(2);
            expect(weightsIn(shell.puts[1])).toEqual([80, 81]);
            await wait();
            hide();
            await putsStay(2);
        });

        it('a write that commits while the export is read: the next leaving puts again', async () => {
            await copied();
            await put(81);
            const { reading, release } = holdExport();
            hide();
            await reading;
            await put(82);
            release();
            await putsReach(2);
            expect(weightsIn(shell.puts[1])).toEqual([80, 81]);
            await putsStay(2);
            hide();
            await putsReach(3);
            expect(weightsIn(shell.puts[2])).toEqual([80, 81, 82]);
        });

        it('while the start\'s put runs: they do not overlap, and the last one holds the latest write', async () => {
            await copied();
            const answer = holdOp('copy.put');
            await boot();
            await putsReach(1);
            await put(81);
            hide();
            hide();
            await putsStay(1);
            answer();
            await putsReach(2);
            expect(weightsIn(shell.puts[1])).toEqual([80, 81]);
            await putsStay(2);
            expect(shell.overlapped).toBe(false);
        });
    });

    // Acceptance 14: the shell promotes once per load id, so the id must be the
    // same for the whole page, whatever became of the puts before.
    describe('the load id', () => {
        const kept = () => [shell.older, shell.latest].map((f) => f && weightsIn(f.vault));

        it('one per page load, on every put of it; a reload has another', async () => {
            await copied();
            const [first] = shell.loads;
            for (const weight of [81, 82]) {
                await put(weight);
                hide();
                await putsReach(weight - 79);
                await wait();
            }
            expect(shell.loads).toEqual([first, first, first]);
            expect(kept()).toEqual([[80], [80, 81, 82]]);
            await boot();
            await putsReach(1);
            await wait();
            expect(shell.loads[0]).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
            expect(shell.loads[0]).not.toBe(first);
            expect(kept()).toEqual([[80, 81, 82], [80, 81, 82]]);
        });

        it('killed between the two renames (older there, no latest): two puts of the next page leave the older one', async () => {
            await copied();
            shell.older = shell.latest;
            shell.latest = null;
            await put(81);
            await boot();
            await putsReach(1);
            await put(82);
            await wait();
            hide();
            await putsReach(2);
            await wait();
            expect(new Set(shell.loads).size).toBe(1);
            expect(kept()).toEqual([[80], [80, 81, 82]]);
        });

        it('a copy is written but its answer is lost: the next one has the same id and pushes no good copy out', async () => {
            await copied();
            await put(81);
            hide();
            await putsReach(2);
            await wait();
            closePage();
            shell.loseAnswer = true;
            shortLimit(PUT_ANSWER_MS);
            await boot(); // its first put promotes [80, 81]; the page never hears of it
            await putsReach(1);
            await put(82);
            await wait(100);
            shell.loseAnswer = false;
            hide();
            await putsReach(2);
            await wait();
            expect(new Set(shell.loads).size).toBe(1);
            expect(kept()).toEqual([[80, 81], [80, 81, 82]]);
        });
    });

    describe('an erase', () => {
        it('called off (the server step failed, Cancel): the copies went with "none", so one put with every record', async () => {
            await copied();
            const win = eraseWin({
                Attest: { isSupported: () => true, status: async () => ({ supported: true, attested: true, base: 'https://base.example.test' }), assert: async () => { throw new Error('network'); } },
                safeConfirm: vi.fn(async () => { expect(shell.puts.length).toBeLessThanOrEqual(2); return false; }),
            });
            expect(await env.window.CloudVault.eraseDevice({ win })).toEqual({ erased: false, installRecord: 'failed' });
            await putsReach(2);
            await putsStay(2);
            expect(shell.state).toBe('has-data');
            expect(weightsIn(shell.latest.vault)).toEqual([80]);
        });

        it('while a put is being written: the shell drops it, and nothing is written after', async () => {
            await copied();
            const answer = holdOp('copy.put');
            await put(81);
            hide();
            await putsReach(2);
            await env.window.CloudVault.eraseDevice({ win: eraseWin() }); // does not wait for the put
            answer();
            await putsStay(2);
            expect([shell.state, shell.latest, shell.older]).toEqual(['none', null, null]);
        });
    });

    it.each(['locked', 'no data', 'write failed', 'too large', 'no answer'])('refused with "%s": nothing on screen, the app works, the next leaving and the next start put', async (why) => {
        await copied();
        const [load] = shell.loads;
        shortLimit(PUT_ANSWER_MS);
        shell.on['copy.put'] = () => { if (why === 'no answer') return new Promise(() => {}); throw new Error(why); };
        await put(81);
        const { window } = env;
        window.safeToast = vi.fn();
        window.safeAlert = vi.fn();
        const screen = window.document.body.innerHTML;
        hide();
        await putsReach(2);
        await wait();
        expect(window.document.body.innerHTML).toBe(screen);
        expect(window.safeToast).not.toHaveBeenCalled();
        expect(window.safeAlert).not.toHaveBeenCalled();
        expect(copyTooLarge()).toBe(why === 'too large');
        expect(await window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(2);
        delete shell.on['copy.put'];
        hide();
        await putsReach(3);
        expect(shell.loads).toEqual([load, load, load]);
        await wait();
        expect(copyTooLarge()).toBe(false);
        await boot();
        await putsReach(1);
        expect(weightsIn(shell.puts[0])).toEqual([80, 81]);
    });
});
