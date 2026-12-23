// bd med-4kmt.2 — the lost-database check (web/cloud/js/local-state.js), over the
// REAL local-boot.js body and a fake-indexeddb store. Its own file, not
// cloud.local-mode.test.js: each boot loads the whole app, and both together
// pass Node's 2 GB heap limit.
import 'fake-indexeddb/auto';
import { forceCloseDatabase } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
    afterEach, beforeEach, describe, expect, it, vi
} from 'vitest';
import { loadFrontendEnv, createMockResponse } from './helpers/frontend-harness.js';
import { localRecordsPort, onLocalStoreGone, readAllLocalRecords } from '../../../cloud/js/sync.js';
import { cancelReminderRecompute } from '../../../cloud/js/reminders.js';
import { materializationSettled } from '../../../cloud/js/apishim.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { vaultToRecords } from '../../../domain/vault.js';

const LOCAL_BOOT_SRC = readFileSync(
    fileURLToPath(new URL('../../../cloud/js/local-boot.js', import.meta.url)),
    'utf8',
).replace(/\bimport\(/g, '__imp(');

// The shared golden vault (docs/vault-format.md): what every runtime's
// importer pins, so a backup from the local bundle is the same format.
const VAULT_FIXTURE = JSON.parse(readFileSync(
    fileURLToPath(new URL('../../../../tests/fixtures/vault-v1.json', import.meta.url)),
    'utf8',
));

const MODULES = {
    '/js/apishim.js': () => import('../../../cloud/js/apishim.js'),
    '/js/sync.js': () => import('../../../cloud/js/sync.js'),
    '/js/local-policy.js': () => import('../../../cloud/js/local-policy.js'),
};

// The last test's install-time ledger-cut write may still be running; let it
// settle so it never lands in the fresh store (bd med-o7zq.40).
async function deleteDb() {
    await materializationSettled();
    return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('medtracker-cloud');
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
    });
}

// The boot's egress registration (local-policy registerLocalEgress) reads
// window.document after the shell's setEgressHosts reply; let it finish before
// a test can end and afterEach unstubs the window (bd med-umqb). The call
// must have started first: egressIdle only waits for registrations in flight.
async function egressSettled(bridge) {
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledWith('setEgressHosts', expect.anything()));
    const { egressIdle } = await import('../../../cloud/js/local-policy.js');
    await egressIdle();
}

// The WebView deletes a damaged database and opens an empty
// one. fake-indexeddb cannot damage a store, so the seam is "delete the
// database with the page closed, the shell's state left as it was".
describe('local-only mode lost database (med-4kmt.2)', () => {
    let env;
    let shell; // outlives a page, as the shell's prefs file does
    let writes; // every write request on the record database, while a page runs
    let verdict;
    let session; // sessionStorage: outlives a reload
    let reload; // of the page the start check watches

    // The shell's half (bd med-4kmt.5): local.state no args → { state }, 'none'
    // when nothing is stored; { set } stores before it answers; anything else in
    // set is an error and stores nothing; local.reset sets none in the same step.
    function newShell() {
        const s = { state: undefined, locked: false, ops: ['shell.ops', 'local.state', 'local.reset'], calls: [], on: {} };
        s.call = vi.fn(async (op, args) => {
            s.calls.push(args?.set ? `${op}:${args.set}` : op);
            if (s.locked) throw new Error('locked'); // before any op is looked at (MainActivity.kt onBridge, Shell.swift)
            if (s.on[op]) {
                const answer = await s.on[op](args);
                if (answer !== undefined) return answer;
            }
            if (op === 'shell.ops') return s.ops;
            if (op === 'setEgressHosts') return { changed: false };
            if (op === 'local.reset') { s.state = 'none'; return true; }
            if (op === 'local.state') {
                if (!s.ops.includes(op)) throw new Error('unsupported');
                if (args && 'set' in args) {
                    if (!['none', 'has-data', 'lost'].includes(args.set)) throw new Error('invalid state');
                    s.state = args.set;
                }
                return { state: s.state ?? 'none' };
            }
            return true;
        });
        return s;
    }

    beforeEach(async () => {
        allowConsoleNoise(); // location.reload is a jsdom "not implemented" error
        await deleteDb();
        vi.stubGlobal('fetch', vi.fn(async () => createMockResponse({ status: 503, json: {} })));
        shell = newShell();
        session = new Map();
        writes = [];
        for (const method of ['put', 'add', 'delete', 'clear']) {
            const real = globalThis.IDBObjectStore.prototype[method];
            vi.spyOn(globalThis.IDBObjectStore.prototype, method).mockImplementation(function spied(...args) {
                if (this.transaction.db.name === 'medtracker-cloud') writes.push(`${method} ${this.name}`);
                return real.apply(this, args);
            });
        }
    });

    afterEach(() => {
        closePage();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function closePage() {
        onLocalStoreGone(null); // the module outlives the page here; a real page's dies with it
        cancelReminderRecompute({ accountId: 'local' });
        env?.cleanup();
        env = null;
    }

    // One app open. Resolves once the start check has its verdict and, for a
    // normal start, the app is ready.
    async function boot() {
        closePage();
        writes.length = 0;
        shell.calls.length = 0;
        reload = vi.fn(() => { shell.calls.push('reload'); });
        env = loadFrontendEnv();
        const { window } = env;
        window.fetch = globalThis.fetch;
        vi.stubGlobal('window', window);
        let listed = null; // native/index.js has(): one answer per page, a refusal is an empty list
        const schedule = vi.fn(async (items) => { shell.calls.push('notifications.schedule'); return items.length; });
        const notifications = {
            isSupported: () => true,
            schedule,
            permission: vi.fn(async () => 'granted'),
            onAction: (fn) => window.document.addEventListener('wg:notification-action', () => fn()),
            __native: { platform: 'android', call: shell.call, has: async (op) => (await (listed ??= shell.call('shell.ops').catch(() => []))).includes(op) },
        };
        window.LocalNotifications = notifications;
        vi.stubGlobal('LocalNotifications', notifications);
        window.safeToast = vi.fn();
        const checked = new Promise((resolve) => {
            const load = async (spec) => {
                const mod = await MODULES[spec]();
                if (spec !== '/js/local-policy.js') return mod;
                const win = {
                    LocalNotifications: notifications, location: { reload }, document: window.document,
                    sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); } },
                };
                return { ...mod, checkStore: async () => { const v = await mod.checkStore({ win }); resolve(v); return v; } };
            };
            new Function('window', '__imp', LOCAL_BOOT_SRC)(window, load); // eslint-disable-line no-new-func
        });
        verdict = await checked;
        if (verdict === 'start') {
            await window.MedTrackerCloudReady;
            await egressSettled(shell.call);
            await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
            await materializationSettled();
        }
        return window;
    }
    const policy = () => import('../../../cloud/js/local-policy.js');
    const rows = async () => (await readAllLocalRecords());
    const addWeight = (weight = 80) => env.window.apiCall('/api/weight', 'POST', { weight });
    const sets = () => shell.calls.filter((c) => c.startsWith('local.state:'));
    async function withRecords() {
        await boot();
        await addWeight();
        await vi.waitFor(() => expect(shell.state).toBe('has-data'));
    }
    async function loseDatabase() {
        closePage();
        await deleteDb();
    }
    // Held: the app never becomes ready and has no API, whatever wakes the page.
    async function expectHeld(kind) {
        expect(verdict).toBe(kind);
        const { window } = env;
        let ready = false;
        window.MedTrackerCloudReady.then(() => { ready = true; });
        window.document.dispatchEvent(new window.CustomEvent('wg:notification-action'));
        window.document.dispatchEvent(new window.CustomEvent('wg:local-reminders-reschedule'));
        window.document.dispatchEvent(new window.Event('visibilitychange'));
        window.dispatchEvent(new window.Event('focus'));
        window.dispatchEvent(new window.Event('online'));
        await window.apiCall('/api/weight', 'POST', { weight: 71 }).catch(() => {});
        await new Promise((r) => { setTimeout(r, 50); });
        expect(ready).toBe(false);
        expect(window.CloudVault).toBeUndefined();
        expect(writes).toEqual([]);
        expect(shell.calls).not.toContain('notifications.schedule');
        expect(shell.calls).not.toContain('local.reset');
    }

    it('a lost database is reported at the next start and stays reported; nothing is written or scheduled', async () => {
        await withRecords();
        await loseDatabase();
        for (let start = 0; start < 4; start++) {
            await boot();
            await expectHeld('lost');
            expect(shell.state).toBe('lost');
            expect(sets()).toEqual(start === 0 ? ['local.state:lost'] : []);
            expect(await rows()).toEqual([]);
        }
    });

    it('a second page of the origin is held too', async () => {
        await withRecords();
        await loseDatabase();
        await boot();
        const first = env;
        env = null;
        await boot();
        await expectHeld('lost');
        first.cleanup();
    });

    it('a lost database holds the page even when the shell cannot store "lost"', async () => {
        await withRecords();
        await loseDatabase();
        shell.on['local.state'] = (args) => { if (args) throw new Error('not saved'); };
        await boot();
        await expectHeld('lost');
        delete shell.on['local.state'];
        await boot();
        await expectHeld('lost');
        expect(shell.state).toBe('lost');
    });

    it('restore brings every record of the file back; a bad file leaves the store empty and the state lost', async () => {
        await withRecords();
        const file = JSON.stringify(VAULT_FIXTURE);
        await loseDatabase();
        const window = await boot();
        const { restoreLost } = await policy();
        const reload = vi.fn();
        const win = { localStorage: window.localStorage, DataStore: window.DataStore, location: { reload } };
        await expect(restoreLost('{"format":"something else"}', { win })).rejects.toThrow();
        await expect(restoreLost('not json', { win })).rejects.toThrow();
        expect(reload).not.toHaveBeenCalled();
        expect(shell.state).toBe('lost');
        expect(await rows()).toEqual([]);

        await restoreLost(file, { win });
        expect(reload).toHaveBeenCalledTimes(1);
        expect(shell.state).toBe('has-data');
        // By type: rows without an id of their own in the file get a fresh one
        // per import, and unifyLegacy converts the file's old sleep and stress rows.
        const perType = (list) => {
            const n = {};
            for (const r of list) if (!['sleep', 'daystats'].includes(r.recordType)) n[r.recordType] = (n[r.recordType] || 0) + 1;
            return n;
        };
        expect(perType(await rows())).toEqual(perType(vaultToRecords(JSON.parse(file), { now: Date.now() })));

        await boot();
        expect(verdict).toBe('start');
        expect((await env.window.apiCall('/api/weight?days=0&limit=1000')).map((r) => r.weight).sort())
            .toEqual(VAULT_FIXTURE.data.weight.logs.map((r) => r.weight).sort());
    });

    it('a restore killed before the state changed shows the loss again; start new then keeps what came back', async () => {
        await withRecords();
        await loseDatabase();
        const window = await boot();
        const { restoreLost, startNewAfterLoss } = await policy();
        shell.on['local.state'] = (args) => { if (args) throw new Error('not saved'); };
        const reload = vi.fn();
        await expect(restoreLost(JSON.stringify(VAULT_FIXTURE), { win: { localStorage: window.localStorage, location: { reload } } }))
            .rejects.toThrow('The restore did not finish');
        expect(reload).not.toHaveBeenCalled();
        delete shell.on['local.state'];
        await boot();
        await expectHeld('lost');
        const count = (await rows()).length;
        expect(count).toBeGreaterThan(0);
        await startNewAfterLoss({ win: { ...env.window, LocalNotifications: env.window.LocalNotifications, localStorage: env.window.localStorage, sessionStorage: env.window.sessionStorage, location: { replace: vi.fn() } } });
        await boot();
        expect(verdict).toBe('start');
        expect((await rows()).length).toBeGreaterThanOrEqual(count);
    });

    it('a full phone after a good restore: held with the records back; restoring again once there is space opens the app', async () => {
        await withRecords();
        await loseDatabase();
        const { restoreLost } = await policy();
        const file = JSON.stringify(VAULT_FIXTURE);
        const winOf = (reloaded) => ({ localStorage: env.window.localStorage, location: { reload: reloaded } });
        await boot();
        shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
        await expect(restoreLost(file, { win: winOf(vi.fn()) })).rejects.toThrow('Try again');
        await boot();
        await expectHeld('lost');
        const back = (await rows()).filter((r) => r.recordType === 'weight').length;
        expect(back).toBe(VAULT_FIXTURE.data.weight.logs.length);
        delete shell.on['local.state'];
        const reloaded = vi.fn();
        await restoreLost(file, { win: winOf(reloaded) });
        expect(reloaded).toHaveBeenCalledTimes(1);
        await boot();
        expect(verdict).toBe('start');
        expect((await rows()).filter((r) => r.recordType === 'weight')).toHaveLength(back);
    });

    it('start new resets the shell, then first run as a new install; no loss at later starts', async () => {
        await withRecords();
        await loseDatabase();
        const window = await boot();
        window.localStorage.setItem('wg.health.anchors', JSON.stringify({ bp: 'a1' }));
        const { startNewAfterLoss } = await policy();
        const replace = vi.fn();
        const win = { LocalNotifications: window.LocalNotifications, localStorage: window.localStorage, sessionStorage: window.sessionStorage, location: { replace } };
        shell.on['local.reset'] = () => { throw new Error('failed'); };
        await expect(startNewAfterLoss({ win })).rejects.toThrow('failed');
        expect(replace).not.toHaveBeenCalled();
        expect(shell.state).toBe('lost');
        delete shell.on['local.reset'];

        await startNewAfterLoss({ win });
        expect(shell.calls.filter((c) => c === 'local.reset')).toHaveLength(2);
        expect(shell.call).not.toHaveBeenCalledWith('local.reset', expect.anything());
        expect(shell.state).toBe('none');
        expect(replace).toHaveBeenCalledWith('/');
        expect(window.localStorage.getItem('wg.health.anchors')).toBeNull();
        for (let start = 0; start < 2; start++) {
            await boot();
            expect(verdict).toBe('start');
            expect((await env.window.apiCall('/api/bootstrap')).needs_first_run).toBe(true);
        }
        expect(shell.state).toBe('none');
    });

    it('new install: no loss, no state; the first entry says has-data once, after its commit', async () => {
        await boot();
        expect(verdict).toBe('start');
        expect(sets()).toEqual([]);
        let stored;
        shell.on['local.state'] = async (args) => { if (args?.set === 'has-data') stored = (await rows()).some((r) => r.recordType === 'weight'); };
        await addWeight();
        await vi.waitFor(() => expect(shell.state).toBe('has-data'));
        expect(stored).toBe(true);
        await addWeight(81);
        await addWeight(82);
        expect(sets()).toEqual(['local.state:has-data']);
    });

    it('settings alone never say has-data', async () => {
        await boot();
        await localRecordsPort().put('settings', { recordId: 'settings', clientTs: Date.now() });
        await boot();
        expect(verdict).toBe('start');
        expect(sets()).toEqual([]);
    });

    it('records from before the state existed: no loss, the state becomes has-data at the first start', async () => {
        await withRecords();
        shell.state = undefined;
        await boot();
        expect(verdict).toBe('start');
        expect(sets()).toEqual(['local.state:has-data']);
        expect(shell.state).toBe('has-data');
    });

    it('every entry deleted by hand: no loss', async () => {
        await withRecords();
        for (const r of await rows()) await localRecordsPort().del(r.recordType, r.recordId);
        await boot();
        expect(verdict).toBe('start');
        expect(shell.state).toBe('has-data');
    });

    describe('erase from Settings', () => {
        const eraseWin = () => ({
            localStorage: env.window.localStorage, sessionStorage: env.window.sessionStorage,
            LocalNotifications: env.window.LocalNotifications, location: { replace: vi.fn() },
        });

        it('says none before the store is cleared; no loss at the next start', async () => {
            await withRecords();
            let left = null;
            shell.on['local.state'] = async (args) => { if (args?.set === 'none') left = (await rows()).length; };
            await env.window.CloudVault.eraseDevice({ win: eraseWin() });
            expect(left).toBeGreaterThan(0);
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        });

        it('killed between the clear and local.reset: no loss', async () => {
            await withRecords();
            const killed = new Promise((resolve) => {
                shell.on['local.reset'] = () => { resolve(); return new Promise(() => {}); };
            });
            env.window.CloudVault.eraseDevice({ win: eraseWin() });
            await killed;
            delete shell.on['local.reset'];
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        });

        // A full phone (MainActivity.kt, LocalState.set: commit() fails): every
        // write of the state is refused, local.reset's too, and the old one stays.
        const phoneFull = () => {
            shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
            shell.on['local.reset'] = () => { throw new Error('write failed'); };
        };
        const phoneHasSpace = () => { delete shell.on['local.state']; delete shell.on['local.reset']; };

        it.each([
            ['cannot store none', phoneFull],
            ['does not answer', () => { shell.on['local.state'] = () => new Promise(() => {}); }],
        ])('a phone that %s: nothing is erased, no loss at the next start, a later try erases', async (_, prepare) => {
            await withRecords();
            const before = (await rows()).length;
            prepare();
            const drop = vi.spyOn(indexedDB, 'deleteDatabase');
            const win = eraseWin();
            await expect(env.window.CloudVault.eraseDevice({ win })).rejects.toThrow('nothing was erased');
            expect(drop).not.toHaveBeenCalled();
            expect(shell.calls).not.toContain('local.reset');
            expect(win.location.replace).not.toHaveBeenCalled();
            expect((await rows()).length).toBe(before);
            phoneHasSpace();
            await boot();
            expect(verdict).toBe('start');
            await env.window.CloudVault.eraseDevice({ win: eraseWin() });
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        }, 15000);

        it('a full phone whose state is none already: erases', async () => {
            await boot();
            phoneFull();
            const win = eraseWin();
            await env.window.CloudVault.eraseDevice({ win });
            expect(win.location.replace).toHaveBeenCalledWith('/');
        });

        it('a shell without the op erases as before', async () => {
            shell.ops = ['shell.ops', 'local.reset'];
            await boot();
            await addWeight();
            await env.window.CloudVault.eraseDevice({ win: eraseWin() });
            expect(shell.calls).toContain('local.reset');
            await boot();
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toEqual([]);
        });

        it('a clear that fails keeps the records, and the next start says has-data again', async () => {
            await withRecords();
            const real = indexedDB.deleteDatabase;
            indexedDB.deleteDatabase = () => { const req = {}; queueMicrotask(() => req.onblocked()); return req; };
            try {
                await expect(env.window.CloudVault.eraseDevice({ win: eraseWin() })).rejects.toThrow('Close other open tabs');
            } finally {
                indexedDB.deleteDatabase = real;
            }
            expect(shell.state).toBe('none');
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
        });
    });

    // S10. Chromium that meets damage under an open page force-closes every
    // connection of the origin (the close event) and deletes the database.
    describe('the database goes away while the app is open', () => {
        const GONE = 'LocalStoreGoneError';
        const put = (weight) => localRecordsPort().put('weight', { recordId: `w-${weight}`, clientTs: Date.now(), deleted: false, weight });
        const outcome = (promise) => promise.then(() => 'saved', (e) => e.name);
        const handle = async () => (await import('../../../cloud/js/localdb.js')).cachedDb();
        // Past sync.js, which refuses reads by now.
        const rawCount = () => new Promise((resolve, reject) => {
            const req = indexedDB.open('medtracker-cloud');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                const db = req.result;
                const count = db.transaction('records').objectStore('records').count();
                count.onsuccess = () => { db.close(); resolve(count.result); };
            };
        });
        const deleteRaw = (name = 'medtracker-cloud') => new Promise((resolve, reject) => {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = resolve;
            req.onerror = () => reject(req.error);
        });
        const reloaded = () => vi.waitFor(() => expect(reload).toHaveBeenCalled());

        it('deleted: a write in flight, one in the same tick and later ones leave no row; lost is stored before the reload', async () => {
            await withRecords();
            shell.calls.length = 0;
            const inFlight = outcome(put(81));
            const gone = deleteRaw();
            const sameTick = outcome(put(82));
            await gone;
            expect(await outcome(put(83))).toBe(GONE);
            await reloaded();
            expect(await outcome(put(84))).toBe(GONE);
            await addWeight(85).catch(() => {});
            await Promise.all([inFlight, sameTick]);
            expect(await rawCount()).toBe(0);
            expect(shell.state).toBe('lost');
            const order = shell.calls.filter((c) => c === 'reload' || c.startsWith('local.state:'));
            expect(order).toEqual(['local.state:lost', 'reload']);
            await boot();
            await expectHeld('lost');
        });

        it('a write that meets the closed connection before its close event is not retried on the new store', async () => {
            await withRecords();
            const db = await handle();
            db.close(); // what a write sees until the event arrives
            db.onversionchange = null;
            const gone = deleteRaw();
            expect(await outcome(put(81))).toBe(GONE);
            await gone;
            await reloaded();
            expect(await rawCount()).toBe(0);
            await boot();
            await expectHeld('lost');
        });

        it('the other database of the origin goes too and is reopened first: the loss is still seen', async () => {
            await withRecords();
            await deleteRaw('MedTrackerDB-probe');
            const db = await handle();
            const gone = deleteRaw();
            await new Promise((resolve, reject) => {
                const req = indexedDB.open('MedTrackerDB-probe', 1);
                req.onupgradeneeded = () => req.result.createObjectStore('cache').put(1, 'k');
                req.onsuccess = () => { req.result.close(); resolve(); };
                req.onerror = () => reject(req.error);
            });
            forceCloseDatabase(db);
            await gone;
            await reloaded();
            expect(shell.state).toBe('lost');
            await deleteRaw('MedTrackerDB-probe');
        });

        it('the connection closed with the rows intact: a plain reload, a normal start, the state as it was', async () => {
            await withRecords();
            const count = await rawCount();
            shell.calls.length = 0;
            forceCloseDatabase(await handle());
            expect(await outcome(put(81))).toBe(GONE);
            await reloaded();
            expect(sets()).toEqual([]);
            expect(await rawCount()).toBe(count);
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            expect(await outcome(put(82))).toBe('saved');
        });

        it('two open pages: both stop, the store stays empty, both starts are held', async () => {
            await withRecords();
            const other = await new Promise((resolve) => {
                const req = indexedDB.open('medtracker-cloud');
                req.onsuccess = () => resolve(req.result);
            });
            let told = false;
            other.onversionchange = (e) => { told = e.newVersion === null; other.close(); };
            await deleteRaw();
            await reloaded();
            expect(told).toBe(true); // the event reaches every page's connection
            await boot();
            await expectHeld('lost');
            await boot();
            await expectHeld('lost');
        });

        it('the shell stops answering: reloaded all the same, and the next start finds the loss', async () => {
            await withRecords();
            shell.on['local.state'] = () => { throw new Error('busy'); };
            await deleteRaw();
            await reloaded();
            expect(shell.state).toBe('has-data');
            delete shell.on['local.state'];
            await boot();
            await expectHeld('lost');
        });

        it('a store that keeps closing: three reloads, then held as one that cannot be opened; Try again starts over', async () => {
            await withRecords();
            for (let n = 0; n < 3; n++) {
                forceCloseDatabase(await handle());
                await reloaded();
                await boot();
                expect(verdict).toBe(n < 2 ? 'start' : 'unreadable');
            }
            await expectHeld('unreadable');
            expect(shell.state).toBe('has-data');
            await boot();
            expect(verdict).toBe('start');
        });

        it('the page\'s own erase never reloads before local.reset has answered', async () => {
            await withRecords();
            let atReset = null;
            shell.on['local.reset'] = async () => {
                await new Promise((r) => { setTimeout(r, 50); });
                atReset = reload.mock.calls.length;
            };
            const replace = vi.fn();
            await env.window.CloudVault.eraseDevice({ win: {
                localStorage: env.window.localStorage, sessionStorage: env.window.sessionStorage,
                LocalNotifications: env.window.LocalNotifications, location: { replace },
            } });
            expect(atReset).toBe(0);
            expect(replace).toHaveBeenCalledWith('/');
            await new Promise((r) => { setTimeout(r, 50); });
            expect(reload).not.toHaveBeenCalled();
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        });

        it('a shell without the op (iPhone): no reload, the app goes on as before', async () => {
            shell.ops = ['shell.ops', 'local.reset'];
            await boot();
            await addWeight();
            await deleteRaw();
            expect(await outcome(put(81))).toBe('saved');
            forceCloseDatabase(await handle());
            expect(await outcome(put(82))).toBe('saved');
            expect(reload).not.toHaveBeenCalled();
        });
    });

    // Every op is refused while the app lock holds; the page runs on behind it,
    // out of the window, so hidden. The unlock puts it back (MainActivity.kt applyLock).
    describe('the app lock holds', () => {
        const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
        const put = (weight) => localRecordsPort().put('weight', { recordId: `w-${weight}`, clientTs: Date.now(), deleted: false, weight })
            .then(() => 'saved', (e) => e.name);
        const setVisible = (visible) => {
            const doc = env.window.document;
            Object.defineProperty(doc, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' });
            doc.dispatchEvent(new env.window.Event('visibilitychange'));
        };

        async function expectWaiting() {
            expect(verdict).toBe('locked');
            for (const visible of [false, true, false]) setVisible(visible);
            await expectHeld('locked'); // no write, no list, no app
            expect(reload).not.toHaveBeenCalled();
        }
        async function unlock() {
            shell.locked = false;
            setVisible(true);
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
        }

        it('the database is deleted behind the lock: no row and no reminder list until the unlock, then lost', async () => {
            await withRecords();
            shell.locked = true;
            shell.calls.length = 0;
            await deleteDb();
            expect(await put(81)).toBe('LocalStoreGoneError');
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            expect(shell.state).toBe('has-data');
            expect(shell.calls).not.toContain('notifications.schedule');
            await boot();
            await expectWaiting();
            await unlock();
            expect(shell.state).toBe('has-data');
            await boot();
            await expectHeld('lost');
            expect(shell.state).toBe('lost');
        });

        it('the connection closes behind the lock with the rows intact: a normal start after the unlock, state unchanged', async () => {
            await withRecords();
            shell.locked = true;
            forceCloseDatabase(await (await import('../../../cloud/js/localdb.js')).cachedDb());
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            await boot();
            await expectWaiting();
            await unlock();
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(1);
        });

        it('no reload while it stays locked, one after an unlock no event told of', async () => {
            await withRecords();
            shell.locked = true;
            await boot();
            await wait(10500); // two tries of the slow timer
            expect(reload).not.toHaveBeenCalled();
            expect(shell.calls.filter((c) => c === 'shell.ops').length).toBeLessThanOrEqual(3);
            shell.locked = false;
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 6000 });
            await wait(5500);
            setVisible(true);
            await wait(50);
            expect(reload).toHaveBeenCalledTimes(1);
        }, 30000);

        it('an unlock over a running app never reloads it', async () => {
            await withRecords();
            shell.locked = true;
            setVisible(false);
            await wait(50);
            shell.locked = false;
            setVisible(true);
            await wait(5500);
            expect(reload).not.toHaveBeenCalled();
        }, 15000);

        it('a shell without the op (iPhone): waits for the unlock, then starts as before', async () => {
            shell.ops = ['shell.ops', 'local.reset'];
            await boot();
            await addWeight();
            shell.locked = true;
            await boot();
            await expectWaiting();
            await unlock();
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBeUndefined();
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(1);
        });

        it('an erase that meets the lock erases nothing', async () => {
            await withRecords();
            const { window } = env;
            shell.locked = true;
            await expect(window.CloudVault.eraseDevice({ win: {
                localStorage: window.localStorage, sessionStorage: window.sessionStorage,
                LocalNotifications: window.LocalNotifications, location: { replace: vi.fn() },
            } })).rejects.toThrow('nothing was erased');
            shell.locked = false;
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(1);
        });
    });

    // The start gave up after 3 s and runs the app; the answer comes then.
    describe('the shell answers the state too late for the start', () => {
        async function bootLate(state, { lose = true } = {}) {
            await withRecords();
            if (lose) await loseDatabase();
            shell.state = state;
            let answer;
            const slow = new Promise((resolve) => { answer = resolve; });
            let first = true;
            shell.on['local.state'] = () => { if (!first) return undefined; first = false; return slow; };
            await boot();
            expect(verdict).toBe('start');
            return () => answer(undefined); // undefined: the fake answers with its state
        }

        it.each(['lost', 'has-data'])('%s over a store that was empty at the start: stops, reloads, is held', async (state) => {
            const answer = await bootLate(state);
            answer();
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            await expect(localRecordsPort().put('weight', { recordId: 'late', clientTs: 1, weight: 1 })).rejects.toThrow('not saved');
            expect(shell.state).toBe('lost');
            await boot();
            await expectHeld('lost');
        }, 15000);

        it('has-data over records: goes on', async () => {
            const answer = await bootLate('has-data', { lose: false });
            answer();
            await new Promise((done) => { setTimeout(done, 100); });
            expect(reload).not.toHaveBeenCalled();
            expect(shell.state).toBe('has-data');
        }, 15000);

        it('a new install whose first entry was saved meanwhile: goes on', async () => {
            await boot();
            let answer;
            let first = true;
            shell.on['local.state'] = () => {
                if (!first) return undefined;
                first = false;
                return new Promise((resolve) => { answer = resolve; });
            };
            await loseDatabase();
            await boot();
            await addWeight();
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            answer(undefined);
            await new Promise((done) => { setTimeout(done, 100); });
            expect(reload).not.toHaveBeenCalled();
        }, 15000);

        it('a shell this slow at every start: the next one waits longer and is held', async () => {
            const answer = await bootLate('lost');
            answer();
            await vi.waitFor(() => expect(reload).toHaveBeenCalled());
            shell.on['local.state'] = () => new Promise((resolve) => { setTimeout(() => resolve(undefined), 3500); });
            await boot();
            await expectHeld('lost');
        }, 20000);
    });

    it('the leave stash survives a pickup whose import failed because the store went away; any other failure clears it', async () => {
        const { pickupLeaveStash } = await policy();
        const pickup = async (fail) => {
            await withRecords();
            shell.calls.length = 0;
            shell.on['leave.take'] = () => ({ vault: '{}' });
            const { window } = env;
            await pickupLeaveStash({ win: {
                LocalNotifications: window.LocalNotifications, nativeHas: async () => true, sessionStorage: window.sessionStorage,
                safeAlert: vi.fn(async () => {}),
                SettingsImportExport: { restoreVault: async () => { await fail(); return { imported: false }; } },
            } });
            return shell.calls.filter((c) => c === 'leave.clear');
        };
        expect(await pickup(async () => {})).toEqual(['leave.clear']);
        expect(await pickup(async () => {
            forceCloseDatabase(await (await import('../../../cloud/js/localdb.js')).cachedDb());
        })).toEqual([]);
    });

    // The shim is installed after the start check, so later than before the
    // check existed: whatever wakes the page until then must not ask the server.
    it.each([true, false])('a slow shell: nothing asks /api before the shim is there (op listed: %s)', async (listed) => {
        if (!listed) shell.ops = ['shell.ops', 'local.reset'];
        let answer;
        const slow = new Promise((resolve) => { answer = resolve; });
        shell.on['shell.ops'] = shell.on['local.state'] = () => slow;
        const booting = boot();
        await vi.waitFor(() => expect(shell.calls).toContain('local.state'));
        const { window } = env;
        let auth;
        const { checkAuth } = window;
        window.checkAuth = () => { auth = checkAuth(); return auth; };
        window.eval(readFileSync(fileURLToPath(new URL('../features/bootstrap.js', import.meta.url)), 'utf8'));
        const asked = () => globalThis.fetch.mock.calls.map(([u]) => String(u?.url ?? u)).filter((u) => u.includes('/api/'));
        for (const type of ['visibilitychange', 'wg:notification-action', 'resume']) window.document.dispatchEvent(new window.Event(type));
        for (const type of ['focus', 'online', 'pageshow', 'hashchange', 'popstate']) window.dispatchEvent(new window.Event(type));
        await new Promise((r) => { setTimeout(r, 500); });
        expect(window.CloudVault).toBeUndefined();
        expect(asked()).toEqual([]);
        answer();
        await booting;
        expect(verdict).toBe('start');
        await auth;
        expect(asked()).toEqual([]);
    });

    it('a replace with a file that holds no records: state none, no loss at the next start', async () => {
        await withRecords();
        await env.window.CloudVault.importAll({ format: VAULT_FIXTURE.format, version: VAULT_FIXTURE.version, data: {} });
        expect(shell.state).toBe('none');
        await boot();
        expect(verdict).toBe('start');
        await env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE));
        expect(shell.state).toBe('has-data');
    });

    it('back in local mode after a while on an account: no loss', async () => {
        await withRecords();
        await env.window.CloudVault.moveToCloud({ url: 'https://a.example.test/claim' });
        const before = (await rows()).length;
        await boot();
        expect(verdict).toBe('start');
        expect((await rows()).length).toBeGreaterThanOrEqual(before);
    });

    // A failed open as the browser reports it: the request's onerror, later.
    function failOpens(times) {
        const real = indexedDB.open;
        let failed = 0;
        vi.spyOn(indexedDB, 'open').mockImplementation((name, ...rest) => {
            if (name !== 'medtracker-cloud' || failed >= times) return real.call(indexedDB, name, ...rest);
            failed += 1;
            const req = { error: new DOMException('Internal error opening backing store', 'UnknownError') };
            setTimeout(() => req.onerror(), 0);
            return req;
        });
        return () => failed;
    }
    async function reopenStore() {
        const { dropCachedDb } = await import('../../../cloud/js/localdb.js');
        closePage();
        dropCachedDb();
    }

    it.each(['has-data', 'none'])('the store opens on the second try (state %s): evaluated as usual', async (state) => {
        await withRecords();
        await reopenStore();
        shell.state = state;
        const failed = failOpens(1);
        await boot();
        expect(failed()).toBe(1);
        expect(verdict).toBe('start');
        expect(shell.state).toBe('has-data');
    });

    it.each(['has-data', 'none'])('the store cannot be opened (state %s): held, nothing deleted, the state stays; it works again later', async (state) => {
        await withRecords();
        await reopenStore();
        shell.state = state;
        const drop = vi.spyOn(indexedDB, 'deleteDatabase');
        const failed = failOpens(2);
        await boot();
        expect(failed()).toBe(2);
        await expectHeld('unreadable');
        expect(drop).not.toHaveBeenCalled();
        expect(sets()).toEqual([]);
        expect(shell.state).toBe(state);
        await boot();
        expect(verdict).toBe('start');
        expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(1);
    });

    describe('a shell that does not answer: the app starts as before', () => {
        it.each([
            ['has no such op', () => { shell.ops = ['shell.ops', 'local.reset']; }],
            ['rejects both', () => { shell.on['shell.ops'] = shell.on['local.state'] = () => { throw new Error('unsupported'); }; }],
            ['rejects the op', () => { shell.on['local.state'] = () => { throw new Error('write failed'); }; }],
            ['answers something else', () => { shell.on['local.state'] = () => ({ state: 'gone' }); }],
        ])('%s', async (_, prepare) => {
            await withRecords();
            await loseDatabase();
            prepare();
            await boot();
            expect(verdict).toBe('start');
            expect((await env.window.apiCall('/api/bootstrap')).needs_first_run).toBe(true);
            await addWeight();
            await env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE));
            expect(shell.state).toBe('has-data'); // as it was left
        });

        it('answers never: normal start after 3 s', async () => {
            await withRecords();
            const { STATE_ANSWER_MS } = await import('../../../cloud/js/local-state.js');
            expect(STATE_ANSWER_MS).toBe(3000);
            shell.on['local.state'] = () => new Promise(() => {});
            const from = Date.now();
            await boot();
            expect(verdict).toBe('start');
            expect(Date.now() - from).toBeGreaterThanOrEqual(2900);
        }, 15000);

        it('a write in such a start never takes the state out of lost', async () => {
            await boot();
            shell.state = 'lost';
            let asked = 0;
            shell.on['local.state'] = () => { asked += 1; if (asked === 1) throw new Error('busy'); };
            await boot();
            expect(verdict).toBe('start');
            await addWeight();
            await vi.waitFor(() => expect(asked).toBe(2));
            await new Promise((r) => { setTimeout(r, 20); });
            expect(shell.state).toBe('lost');
        });
    });
});
