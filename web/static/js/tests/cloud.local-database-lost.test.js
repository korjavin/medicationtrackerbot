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
import {
    localRecordsPort, onLocalStoreGone, readAllLocalRecords, saveFailure
} from '../../../cloud/js/sync.js';
import { allowStores, cachedDb, dropCachedDb, openDb } from '../../../cloud/js/localdb.js';
import { cancelReminderRecompute } from '../../../cloud/js/reminders.js';
import { materializationSettled } from '../../../cloud/js/apishim.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { useShellLog } from './helpers/shell-log.js';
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

// Every boot runs with the app's own log, checked after each test; its calls
// are not in shell.calls.
const appLog = useShellLog();
const MODULES = appLog.modules({
    '/js/apishim.js': () => import('../../../cloud/js/apishim.js'),
    '/js/sync.js': () => import('../../../cloud/js/sync.js'),
    '/js/local-policy.js': () => import('../../../cloud/js/local-policy.js'),
    '/js/local-lost.js': () => import('../../../cloud/js/local-lost.js'),
});

// The last test's install-time ledger-cut write may still be running; let it
// settle so it never lands in the fresh store (bd med-o7zq.40).
async function deleteDb({ before = false } = {}) {
    await materializationSettled();
    if (!before) appLog.lost(); // by the test, not before it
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
    await vi.waitFor(() => expect(bridge).toHaveBeenCalledWith('setEgressHosts', expect.anything()), { timeout: 5000 });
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
            if (s.locked && op !== 'app.restart') throw new Error('locked'); // before any op is looked at (MainActivity.kt onBridge, Shell.swift)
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
                if (args?.noted === true) s.note = false;
                return { state: s.state ?? 'none', ...(s.ops.includes('app.restart') && { restarts: s.restarts, note: s.note, ...(s.full && { full: true }) }) };
            }
            if (op === 'app.restart') {
                if (!s.ops.includes(op)) throw new Error('unsupported: app.restart');
                if (!args?.fresh && !args?.quiet) { s.note = true; s.nextFull = args?.full === true; } // quiet keeps what is owed
                s.next = args?.fresh ? 2 : Math.min(s.restarts + 1, 3);
                return new Promise(() => {});
            }
            return true;
        });
        return s;
    }

    // The shell of bd med-4kmt.19 (AppRestart.kt, LocalState.kt, MainActivity.kt;
    // contract in Zulip post 111201; the process's age is left out): accepted,
    // app.restart never answers and stops the page; refused, it answers with an
    // error before that and changes nothing. local.state's `restarts` belongs to
    // the process, `note` is on the phone's disk until { noted: true }.
    function canRestart() {
        Object.assign(shell, { restarts: 0, note: false, next: 0 });
        shell.ops.push('app.restart');
    }
    const restarts = () => shell.call.mock.calls.filter(([op]) => op === 'app.restart').map(([, args]) => args);
    const noted = () => shell.call.mock.calls.filter(([op, args]) => op === 'local.state' && args?.noted).length;
    // The new process: sessionStorage ended with the old one.
    async function bootRestarted(left) {
        shell.restarts = shell.next;
        shell.full = shell.nextFull;
        session.clear();
        await boot(left);
    }
    // Every opening of the record database from here on.
    function countOpens() {
        const opened = vi.spyOn(Object.getPrototypeOf(indexedDB), 'open'); // the browser's own, under the page's guard
        return () => opened.mock.calls.filter(([name]) => name === 'medtracker-cloud').length;
    }
    const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

    beforeEach(async () => {
        allowConsoleNoise(); // location.reload is a jsdom "not implemented" error
        await deleteDb({ before: true });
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

    afterEach(async () => {
        vi.useRealTimers(); // a test that failed under fake ones must not hang the rest
        try {
            await closePage();
        } finally {
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        }
    });

    // The screen of a loss draws only once it knows what the app's log can bring
    // back, and again after a try that failed. A closed page has nothing to draw
    // on, so it closes after that, or once the page is about to go (bd med-g3t9).
    const drawn = () => {
        const title = env.window.document.querySelector('.wg-held h1')?.textContent;
        return (!!title && title !== 'Bringing your records back') || shell.locked || reload.mock.calls.length + restarts().length > 0;
    };
    async function closePage() {
        try {
            if (env && verdict === 'lost') await vi.waitFor(() => expect(drawn(), 'the loss screen is drawn').toBe(true), { timeout: 5000 });
        } finally {
            onLocalStoreGone(null); // the module outlives the page here; a real page's dies with it
            allowStores(); // so does the factory
            cancelReminderRecompute({ accountId: 'local' });
            env?.cleanup();
            env = null;
        }
    }

    // Outside boot(): vitest never lets go of a vi.fn, and one made there would
    // keep its page's whole window (about 20 MB a boot, over Node's heap limit).
    function pageMocks() {
        return {
            reload: vi.fn(() => { shell.calls.push('reload'); }),
            replace: vi.fn(() => { shell.calls.push('replace'); }),
            schedule: vi.fn(async (items) => { shell.calls.push('notifications.schedule'); return items.length; }),
            permission: vi.fn(async () => 'granted'),
            safeToast: vi.fn(),
        };
    }

    // One app open. Resolves once the start check has its verdict and, for a
    // normal start, the app is ready.
    // left: in local storage, by an earlier page.
    async function boot(left = {}) {
        await closePage();
        verdict = null;
        writes.length = 0;
        shell.calls.length = 0;
        const { replace, schedule, permission, safeToast, ...mocks } = pageMocks();
        reload = mocks.reload;
        env = loadFrontendEnv();
        const { window } = env;
        for (const [key, value] of Object.entries(left)) window.localStorage.setItem(key, value);
        window.fetch = globalThis.fetch;
        vi.stubGlobal('window', window);
        let listed = null; // native/index.js has(): one answer per page; a refusal is a "no" and is not kept
        const notifications = {
            isSupported: () => true,
            copy: { device: 'phone' }, // native/local-notifications.js, Android
            schedule,
            permission,
            onAction: (fn) => window.document.addEventListener('wg:notification-action', () => fn()),
            __native: { platform: 'android', call: shell.call, has: async (op) => (await (listed ??= shell.call('shell.ops').catch(() => { listed = null; return []; }))).includes(op) },
        };
        appLog.attach(notifications.__native);
        window.LocalNotifications = notifications;
        vi.stubGlobal('LocalNotifications', notifications);
        window.safeToast = safeToast;
        const checked = new Promise((resolve) => {
            const load = async (spec) => {
                const mod = await MODULES[spec]();
                if (spec === '/js/local-lost.js') {
                    const { WGIcons, safeConfirm, SettingsImportExport, localStorage, DataStore, document } = window;
                    const win = {
                        LocalNotifications: notifications, WGIcons, safeConfirm, SettingsImportExport, localStorage, DataStore, document,
                        sessionStorage: window.sessionStorage, history: window.history, location: { reload, replace },
                        set handleDeepLinks(fn) { window.handleDeepLinks = fn; },
                    };
                    return { showHeldScreen: (kind) => mod.showHeldScreen(kind, { win }) };
                }
                if (spec !== '/js/local-policy.js') return mod;
                const win = {
                    LocalNotifications: notifications, location: { reload }, document: window.document, localStorage: window.localStorage,
                    sessionStorage: {
                        getItem: (k) => session.get(k) ?? null, setItem: (k, v) => { session.set(k, v); }, removeItem: (k) => { session.delete(k); },
                    },
                    WGIcons: window.WGIcons,
                };
                return {
                    ...mod,
                    checkStore: async ({ onSlow }) => { const v = await mod.checkStore({ win, onSlow }); resolve(v); return v; },
                    showReloadNoteOnce: (store) => mod.showReloadNoteOnce(store, { win }),
                };
            };
            new Function('window', '__imp', LOCAL_BOOT_SRC)(window, load); // eslint-disable-line no-new-func
        });
        verdict = await checked;
        if (verdict === 'start') {
            await window.MedTrackerCloudReady;
            await egressSettled(shell.call);
            // Reminders set, or the app's log told of a loss and the page leaves.
            await vi.waitFor(() => expect(schedule.mock.calls.length + (shell.state === 'lost' ? reload.mock.calls.length : 0)).toBeGreaterThan(0));
            if (schedule.mock.calls.length) await materializationSettled();
        }
        return window;
    }
    // Past sync.js, which refuses reads once the store is gone.
    const raw = (store, read) => new Promise((resolve, reject) => {
        const req = indexedDB.open('medtracker-cloud');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const db = req.result;
            const got = read(db.transaction(store).objectStore(store));
            got.onsuccess = () => { db.close(); resolve(got.result); };
        };
    });
    // Not opened when it is not there: that would create one without stores.
    const rawRows = async () => ((await indexedDB.databases()).some((d) => d.name === 'medtracker-cloud') ? raw('records', (s) => s.getAll()) : []);
    const restoreMark = () => raw('sync_meta', (s) => s.get('restoredAfterLoss'));
    const policy = () => import('../../../cloud/js/local-policy.js');
    const rows = async () => (await readAllLocalRecords());
    const addWeight = (weight = 80) => env.window.apiCall('/api/weight', 'POST', { weight });
    const sets = () => shell.calls.filter((c) => c.startsWith('local.state:'));
    async function withRecords() {
        await boot();
        await addWeight();
        await vi.waitFor(() => expect(shell.state).toBe('has-data'));
        await appLog.sent(); // a write of this page must not land in the next one's `writes`
    }
    async function loseDatabase() {
        await closePage();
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
        await closePage();
        env = first; // closed after the test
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

    // S12: a finished restore leaves a mark in its own transaction.
    describe('the restore finished, the state did not follow', () => {
        const FILE = JSON.stringify(VAULT_FIXTURE);
        const NO_CONTENT = JSON.stringify({ format: VAULT_FIXTURE.format, version: VAULT_FIXTURE.version, data: {} });
        const phoneFull = () => { shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); }; };
        const weights = async () => (await env.window.apiCall('/api/weight?days=0&limit=1000')).map((r) => r.weight).sort();
        const fileWeights = VAULT_FIXTURE.data.weight.logs.map((r) => r.weight).sort();
        async function restore(file) {
            const { restoreLost } = await policy();
            const reloaded = vi.fn();
            await restoreLost(file, { win: { localStorage: env.window.localStorage, location: { reload: reloaded } } });
            return reloaded;
        }
        async function lost() {
            await withRecords();
            await loseDatabase();
            await boot();
            expect(verdict).toBe('lost');
        }

        it('a full phone: no error, normal starts with every record, new entries kept; has-data and no mark once there is space', async () => {
            await lost();
            phoneFull();
            expect(await restore(FILE)).toHaveBeenCalledTimes(1);
            expect(shell.state).toBe('lost');
            for (let start = 0; start < 2; start++) {
                await boot();
                expect(verdict).toBe('start');
                expect(await weights()).toHaveLength(fileWeights.length + start);
                expect(await restoreMark()).toBe(true);
                await addWeight(90 + start);
                await new Promise((r) => { setTimeout(r, 50); });
                expect(reload).not.toHaveBeenCalled();
            }
            delete shell.on['local.state'];
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            await vi.waitFor(async () => expect(await restoreMark()).toBeUndefined());
            expect(await weights()).toHaveLength(fileWeights.length + 2);
        });

        it('killed between the commit and the state: a normal start with every record', async () => {
            await lost();
            const killed = new Promise((resolve) => {
                shell.on['local.state'] = (args) => { if (!args) return undefined; resolve(); return new Promise(() => {}); };
            });
            const running = restore(FILE);
            await killed;
            delete shell.on['local.state'];
            await boot();
            expect(verdict).toBe('start');
            expect(await weights()).toEqual(fileWeights);
            expect(shell.state).toBe('has-data');
            await running;
        });

        it('a real loss after it takes the mark along: the loss screen', async () => {
            await lost();
            phoneFull();
            await restore(FILE);
            await loseDatabase();
            delete shell.on['local.state'];
            await boot();
            await expectHeld('lost');
        });

        it('the store goes away under the start that follows it: refused, the loss screen', async () => {
            await lost();
            phoneFull();
            await restore(FILE);
            await boot();
            await deleteDb();
            await expect(localRecordsPort().put('weight', { recordId: 'w', clientTs: 1, weight: 1 })).rejects.toThrow('not saved');
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            await boot();
            await expectHeld('lost');
        });

        // The start waits here for the phone, with a store it has already read.
        it.each([
            ['deleted', () => deleteDb(), 'lost'],
            ['closed with the records intact', async () => forceCloseDatabase(await (await import('../../../cloud/js/localdb.js')).cachedDb()), 'start'],
        ])('the store is %s while that start waits for the phone: nothing runs, reload', async (_how, goAway, next) => {
            await lost();
            phoneFull();
            await restore(FILE);
            let first = true;
            shell.on['local.state'] = async (args) => {
                if (!args || !first) return undefined;
                first = false;
                await goAway();
                await new Promise((r) => { setTimeout(r, 50); });
                return undefined; // stored
            };
            await boot();
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            await expectHeld('leaving');
            await boot();
            if (next === 'lost') await expectHeld('lost');
            else {
                expect(verdict).toBe('start');
                expect(await weights()).toEqual(fileWeights);
            }
        });

        it('the store goes away while the restore writes: all of the file or the loss screen, never a part', async () => {
            await lost();
            const { cachedDb } = await import('../../../cloud/js/localdb.js');
            // The forced close aborts the running transaction (AbortError), then
            // the store is a new one.
            vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear')
                .mockImplementationOnce(() => { throw new DOMException('connection closed', 'AbortError'); });
            await expect(restore(FILE)).rejects.toBeTruthy();
            forceCloseDatabase(await cachedDb());
            await deleteDb();
            await boot();
            await expectHeld('lost');
            expect(await restoreMark()).toBeUndefined();
            // Closed before the replace began: the reopened store takes all of it.
            forceCloseDatabase(await cachedDb());
            await restore(FILE);
            await boot();
            expect(verdict).toBe('start');
            expect(await weights()).toEqual(fileWeights);
        });

        it('a restore that could not write: rejects, no mark, still lost', async () => {
            await lost();
            vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear')
                .mockImplementationOnce(() => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
            await expect(restore(FILE)).rejects.toThrow('Quota');
            expect(await restoreMark()).toBeUndefined();
            expect(shell.state).toBe('lost');
            await boot();
            await expectHeld('lost');
        });

        it('the state is stored, the mark is still there: removed, nothing else', async () => {
            await lost();
            await restore(FILE);
            expect(shell.state).toBe('has-data');
            expect(await restoreMark()).toBe(true);
            await boot();
            expect(verdict).toBe('start');
            expect(sets()).toEqual([]);
            await vi.waitFor(async () => expect(await restoreMark()).toBeUndefined());
        });

        it('a file without entries: a normal start, state none once it is stored', async () => {
            await lost();
            phoneFull();
            await restore(NO_CONTENT);
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('lost');
            delete shell.on['local.state'];
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        });

        it('Settings → Restore leaves no mark; entries in a late-lost start are no restore either', async () => {
            await withRecords();
            await env.window.CloudVault.importAll(FILE);
            expect(await restoreMark()).toBeUndefined();
            shell.state = 'lost';
            await boot();
            await expectHeld('lost');
        });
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
        // Only here: the log and the damaged database the shell set aside stay (bd med-4kmt.22).
        const both = ['local.reset', { keep: true, keepLog: true }];
        expect(shell.call.mock.calls.filter(([op]) => op === 'local.reset')).toEqual([both, both]);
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
        // Nor after a start the shell answered too late to count.
        shell.on['local.state'] = () => { throw new Error('busy'); };
        await boot();
        delete shell.on['local.state'];
        await boot();
        expect(verdict).toBe('start');
        expect(reload).not.toHaveBeenCalled();
    });

    // The replace leaves neither an entry nor a tombstone.
    it('Settings → Restore of a file without entries, and the phone cannot store none: no loss', async () => {
        await withRecords();
        shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
        await env.window.CloudVault.importAll(JSON.stringify({ format: VAULT_FIXTURE.format, version: VAULT_FIXTURE.version, data: {} })).catch(() => {});
        await vi.waitFor(async () => expect((await rows()).some((r) => r.recordType === 'weight')).toBe(false));
        delete shell.on['local.state'];
        expect(shell.state).toBe('has-data');
        await boot();
        expect(verdict).toBe('start');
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

        it('killed after the clear: no loss', async () => {
            await withRecords();
            const killed = new Promise((resolve) => {
                env.window.CloudVault.eraseDevice({ win: { ...eraseWin(), location: { replace: resolve } } });
            });
            await killed;
            expect(await rows()).toEqual([]);
            delete shell.on['local.reset'];
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        });

        // bd med-4kmt.22: the shell could not store the state, or delete a damaged database it had set aside.
        const NOT_FINISHED = 'The erase did not finish: some of your data may still be on this phone. If the phone is full, free up some space. Try again.';
        const eraseFromSettings = async () => {
            const { window } = env;
            window.safeConfirm = vi.fn(async () => true);
            await window.loadSettings();
            window.document.getElementById('importexport-local-erase-btn').click();
        };

        it.each([
            ['is locked', () => { throw new Error('locked'); }],
            ['does not answer', () => new Promise(() => {})],
        ])('a phone that %s in the middle: Settings says that it did not finish, the records stay, and a second tap erases', async (_, answer) => {
            await withRecords();
            const before = await rawRows();
            shell.on['local.reset'] = answer;
            await eraseFromSettings();
            const error = env.document.getElementById('importexport-local-erase-error');
            await vi.waitFor(() => expect(error.hidden).toBe(false), { timeout: 20000 });
            expect(error.textContent).toBe("The erase did not finish. Your records are still on this phone, but some of the app's other data may already be gone. Try again.");
            expect(await rawRows()).toEqual(before);
            delete shell.on['local.reset'];
            env.document.getElementById('importexport-local-erase-btn').click();
            await vi.waitFor(async () => expect(await rawRows()).toEqual([]), { timeout: 5000 });
            expect(error.hidden).toBe(true);
        }, 40000);

        it('a shell that fails its part: Settings says it did not finish, and nothing writes until a later try ends it', async () => {
            await withRecords();
            shell.on['local.reset'] = () => { throw new Error('write failed'); };
            await eraseFromSettings();
            const error = env.document.getElementById('importexport-local-erase-error');
            await vi.waitFor(() => expect(error.hidden).toBe(false));
            expect(error.textContent).toBe(NOT_FINISHED);
            expect(await rawRows()).toEqual([]);

            writes.length = 0;
            shell.calls.length = 0;
            env.window.safeAlert = vi.fn();
            env.window.safeToast.mockClear();
            await addWeight();
            expect([...env.window.safeAlert.mock.calls, ...env.window.safeToast.mock.calls].map(([text]) => text)).toEqual([NOT_FINISHED]);
            // A save or delete the full disk refused while the erase failed: this text, nothing added.
            const full = new DOMException('Quota exceeded', 'QuotaExceededError');
            for (const opts of [{}, { deleting: true }]) {
                expect(saveFailure(full, opts)).toMatchObject({ message: NOT_FINISHED, saveUnsure: true, phoneFull: true });
            }
            env.document.dispatchEvent(new env.window.Event('visibilitychange')); // reminders and the dose writers behind them
            env.document.dispatchEvent(new env.window.CustomEvent('wg:local-reminders-reschedule'));
            await new Promise((r) => { setTimeout(r, 50); });
            expect(writes).toEqual([]);
            expect(await rawRows()).toEqual([]);
            expect(shell.calls.filter((c) => c === 'notifications.schedule' || c.startsWith('local.state:') || c.startsWith('log.'))).toEqual([]);

            await expect(env.window.CloudVault.exportAll()).rejects.toThrow(NOT_FINISHED);
            await expect(env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE))).rejects.toThrow(NOT_FINISHED);
            expect(await rawRows()).toEqual([]);

            // Also when the phone takes no state either: "nothing was erased" would be false by now.
            shell.on['local.state'] = () => { throw new Error('locked'); };
            shell.on['local.reset'] = () => { throw new Error('locked'); };
            await expect(env.window.CloudVault.eraseDevice({ win: eraseWin() })).rejects.toThrow(NOT_FINISHED);
            expect(await rawRows()).toEqual([]);

            delete shell.on['local.state'];
            delete shell.on['local.reset'];
            const win = eraseWin();
            expect((await env.window.CloudVault.eraseDevice({ win })).erased).toBe(true);
            expect(win.location.replace).toHaveBeenCalledWith('/');
            for (const [, args] of shell.call.mock.calls.filter(([op]) => op === 'local.reset')) expect(args?.keep).toBeUndefined();
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
        });

        it('closed after that message: Settings of the empty app erases what was left', async () => {
            await withRecords();
            shell.on['local.reset'] = () => { throw new Error('write failed'); };
            await expect(env.window.CloudVault.eraseDevice({ win: eraseWin() })).rejects.toThrow(NOT_FINISHED);
            delete shell.on['local.reset'];
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
            expect(shell.calls).not.toContain('local.reset'); // never by itself
            await eraseFromSettings();
            await vi.waitFor(() => expect(shell.calls).toContain('local.reset'));
            expect(env.document.getElementById('importexport-local-erase-error').hidden).toBe(true);
        });

        it('a shell without local.reset erases as before', async () => {
            await withRecords();
            shell.on['local.reset'] = () => { throw new Error('unsupported: local.reset'); };
            const win = eraseWin();
            expect((await env.window.CloudVault.eraseDevice({ win })).erased).toBe(true);
            expect(win.location.replace).toHaveBeenCalledWith('/');
            await boot();
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toEqual([]);
        });

        it('no shell (a browser) erases as before', async () => {
            await withRecords();
            const win = { ...eraseWin(), LocalNotifications: undefined };
            appLog.lost(); // the shell of this suite, which a browser does not have, keeps its log
            shell.calls.length = 0;
            expect((await env.window.CloudVault.eraseDevice({ win })).erased).toBe(true);
            expect(win.location.replace).toHaveBeenCalledWith('/');
            expect(shell.calls).not.toContain('local.reset');
            await boot();
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toEqual([]);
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

        // P3-5: our server's install record goes with the erase, so only once
        // the phone said none; Cancel and a failure put everything back.
        it('the phone says none before the server is asked; a refusal asks it nothing', async () => {
            await withRecords();
            const asked = [];
            const win = () => ({ ...eraseWin(), Attest: { isSupported: () => true, status: async () => { asked.push(shell.state); return null; } } });
            phoneFull();
            await expect(env.window.CloudVault.eraseDevice({ win: win() })).rejects.toThrow('nothing was erased');
            expect(asked).toEqual([]);
            phoneHasSpace();
            await env.window.CloudVault.eraseDevice({ win: win() });
            expect(asked).toEqual(['none']);
        });

        it('the server fails and the person cancels: records and state as before, a loss is still seen', async () => {
            await withRecords();
            const before = (await rows()).length;
            const win = {
                ...eraseWin(),
                Attest: { isSupported: () => true, status: async () => ({ supported: true, attested: true, base: 'https://base.example.test' }), assert: async () => { throw new Error('network'); } },
                safeConfirm: vi.fn(async () => false),
            };
            expect(await env.window.CloudVault.eraseDevice({ win })).toEqual({ erased: false, installRecord: 'failed' });
            expect(win.safeConfirm).toHaveBeenCalledTimes(1);
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            expect((await rows()).length).toBe(before);
            await deleteDb();
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            expect(shell.state).toBe('lost');
        });

        it('a full phone whose state is none already: the shell\'s part fails, so not erased; with space it is', async () => {
            await boot();
            phoneFull();
            const win = eraseWin();
            await expect(env.window.CloudVault.eraseDevice({ win })).rejects.toThrow(NOT_FINISHED);
            expect(win.location.replace).not.toHaveBeenCalled();
            phoneHasSpace();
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
            await vi.waitFor(() => expect(shell.state).toBe('has-data'));
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
        });
    });

    // Kit screens-records-lost.html, DL1-DL6.
    describe('the screen', () => {
        const screen = () => env.window.document.querySelector('.wg-held');
        const text = () => screen().textContent;
        const buttons = () => [...screen().querySelectorAll('button')].map((b) => b.textContent);
        const press = (label) => {
            const btn = [...env.window.document.querySelectorAll('.wg-held button, .mt-confirm-modal button')].findLast((b) => b.textContent === label);
            btn.click();
        };
        const focused = () => env.window.document.activeElement;
        // The OS picker's answer; bytes are what the file holds.
        const pick = (bytes, size) => {
            const input = screen().querySelector('input[type=file]');
            const file = new env.window.File([bytes], 'backup.json');
            if (size) Object.defineProperty(file, 'size', { value: size });
            Object.defineProperty(input, 'files', { configurable: true, value: [file] });
            input.dispatchEvent(new env.window.Event('change'));
        };
        const DL1 = ['Restore from a backup file', 'Start new'];
        const UNREADABLE = 'That didn’t work. Check the passphrase, or try another backup file.';
        const UNUSABLE = 'This file can’t be used. Choose a Med Tracker backup file, up to 64 MB.';
        const alert = () => screen().querySelector('[role=alert]')?.textContent;
        async function lost() {
            await withRecords();
            await loseDatabase();
            await boot();
            await vi.waitFor(() => expect(screen()).not.toBeNull());
        }

        it('DL1: says the records are gone, offers both ways, nothing else is reachable, Back has nothing to do here', async () => {
            await lost();
            const { document, AppBack } = env.window;
            expect(screen().querySelector('h1').textContent).toBe('Your records on this phone are gone');
            expect(text()).not.toContain('iPhone');
            expect(focused()).toBe(screen().querySelector('h1'));
            expect(buttons()).toEqual(DL1);
            expect(document.getElementById('app').inert).toBe(true);
            expect(document.querySelectorAll('.wg-held')).toHaveLength(1);
            expect(AppBack.canStep()).toBe(false);
            await expectHeld('lost');
        });

        it('a normal start and a wait behind the lock show no screen', async () => {
            await withRecords();
            expect(screen()).toBeNull();
            shell.locked = true;
            await boot();
            await new Promise((r) => { setTimeout(r, 50); });
            expect(verdict).toBe('locked');
            expect(screen()).toBeNull();
        });

        it('restore from a plain file: Restoring…, the app opens with the records', async () => {
            await lost();
            const chosen = vi.fn();
            screen().querySelector('input[type=file]').addEventListener('click', chosen);
            press('Restore from a backup file');
            expect(chosen).toHaveBeenCalledTimes(1);
            pick(JSON.stringify(VAULT_FIXTURE));
            await vi.waitFor(() => expect(buttons()).toEqual(['Restoring…']));
            expect(screen().querySelector('button').disabled).toBe(true);
            expect(text()).toContain('Keep the app open until it finishes.');
            expect(text()).not.toContain('decide later');
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            expect(buttons()).toEqual(['Restoring…']);
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            expect((await env.window.apiCall('/api/weight?days=0&limit=1000')).length).toBe(VAULT_FIXTURE.data.weight.logs.length);
        });

        it('an encrypted file asks its passphrase: closing it or Back returns to DL1, a wrong one says so, the right one restores', async () => {
            await lost();
            const { document, BackupCrypto, AppBack } = env.window;
            const sheet = document.getElementById('importexport-import-sheet');
            const asked = () => vi.waitFor(() => expect(sheet.classList.contains('hidden')).toBe(false));
            const enter = async (passphrase) => {
                pick('sealed');
                await asked();
                document.getElementById('importexport-import-passphrase').value = passphrase;
                document.getElementById('importexport-import-decrypt').click();
            };
            BackupCrypto.isAgeFile = () => true;
            BackupCrypto.isGzipFile = () => false;
            BackupCrypto.bytesToString = async () => JSON.stringify(VAULT_FIXTURE);
            BackupCrypto.decryptBackup = vi.fn(async (bytes, passphrase) => {
                if (passphrase !== 'right') throw new Error('no identity matched');
                return bytes;
            });
            for (const close of [() => sheet.querySelector('[data-sheet-close]').click(), () => AppBack.step()]) {
                pick('sealed');
                await asked();
                close();
                await vi.waitFor(() => expect(focused().textContent).toBe('Restore from a backup file'));
                expect(sheet.classList.contains('hidden')).toBe(true);
                expect(buttons()).toEqual(DL1);
                expect(alert()).toBeUndefined();
            }
            await enter('wrong');
            await vi.waitFor(() => expect(alert()).toBe(UNREADABLE));
            expect(buttons()).toEqual(DL1);
            expect(shell.state).toBe('lost');
            expect(await rows()).toEqual([]);
            await enter('right');
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            expect(shell.state).toBe('has-data');
        });

        it.each([
            ['another app\'s JSON', '{"format":"other"}', 0, UNUSABLE],
            ['a file that is no JSON', 'hello', 0, UNUSABLE],
            ['a file over the limit', '{}', 64 * 1024 * 1024 + 1, UNUSABLE],
        ])('%s: the message stays on the screen, nothing written, the next try can work', async (_, bytes, size, message) => {
            await lost();
            pick(bytes, size);
            await vi.waitFor(() => expect(alert()).toBe(message));
            expect(focused().textContent).toBe('Restore from a backup file');
            await expectHeld('lost');
            expect(shell.state).toBe('lost');
            pick(JSON.stringify(VAULT_FIXTURE));
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
        });

        it('a phone that cannot write the records: not the file\'s fault', async () => {
            await lost();
            vi.spyOn(globalThis.IDBObjectStore.prototype, 'clear')
                .mockImplementationOnce(() => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); });
            pick(JSON.stringify(VAULT_FIXTURE));
            await vi.waitFor(() => expect(alert()).toBe('That didn’t work. Try again. If it keeps failing, restart the phone or free up some space on it.'));
            expect(buttons()).toEqual(DL1);
            expect(reload).not.toHaveBeenCalled();
        });

        it('a full phone after a good restore: no message, the app opens', async () => {
            await lost();
            shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
            pick(JSON.stringify(VAULT_FIXTURE));
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
            expect(alert()).toBeUndefined();
            await boot();
            expect(verdict).toBe('start');
            expect(screen()).toBeNull();
        });

        // DL12-DL16: the app's own log outlived the loss (bd med-4kmt.14.6).
        // Every way through the rebuild itself: cloud.local-log.test.js.
        describe('the app kept the records', () => {
            const title = () => screen()?.querySelector('h1').textContent;
            const DL12 = 'Bringing your records back';
            const DL13 = 'Your records aren’t back yet';
            const DL14 = 'Your records are still on this phone';
            const DL15 = 'Some of your records can be brought back';
            const comes = (heading) => vi.waitFor(() => expect(title()).toBe(heading), { timeout: 3000 });
            // As the person sees it; the drawn titles, in their order.
            let seen;
            async function lostWithLog(change = () => {}, left) {
                await withRecords();
                await closePage();
                await deleteDb({ before: true }); // the log stays
                change(appLog.log);
                await boot(left);
                expect(verdict).toBe('lost');
                seen = [];
                const note = () => { if (env && title() && seen.at(-1) !== title()) seen.push(title()); };
                note();
                new env.window.MutationObserver(note).observe(env.window.document.body, { childList: true, subtree: true, characterData: true });
            }
            // log[op] fails until the returned function is called.
            function failing(op, error = 'read failed') {
                const { log } = appLog;
                const real = log.answer;
                log.answer = (asked, args) => { if (asked === op) throw new Error(error); return real(asked, args); };
                return () => { log.answer = real; };
            }
            // How often the log was read; shell.calls does not see the log's ops.
            function reads() {
                const { log } = appLog;
                const real = log.answer;
                let count = 0;
                log.answer = (asked, args) => { if (asked === 'log.read') count += 1; return real(asked, args); };
                return () => count;
            }
            const weights = async () => (await env.window.apiCall('/api/weight?days=0&limit=10')).map((r) => r.weight);
            async function expectBack() {
                await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 5000 });
                expect(shell.state).toBe('has-data');
                await boot();
                expect(verdict).toBe('start');
                expect(await weights()).toEqual([80]);
            }
            const plain = () => { // never how the app does it
                expect(text()).not.toMatch(/\b(log|logs|copy|copies)\b/i);
                expect(text()).toContain('on this phone');
            };

            it('DL12: no question and no button, at least 0.6 s, then Today', async () => {
                await lostWithLog();
                await comes(DL12);
                const from = Date.now();
                expect(text()).toContain('The app’s storage on this phone was emptied, but the app kept your records. You didn’t do anything wrong.');
                expect(text()).toContain('Keep the app open until it finishes.');
                plain();
                expect(buttons()).toEqual(['Bringing them back…']);
                expect(screen().querySelector('button').disabled).toBe(true);
                expect(screen().querySelectorAll('li, .wg-facts')).toHaveLength(0);
                expect(focused()).toBe(screen().querySelector('h1'));
                await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 5000 });
                expect(Date.now() - from).toBeGreaterThan(500);
                expect(seen).toEqual([DL12]);
                await expectBack();
            });

            it('DL13: it failed; a restart fails again; Try again shows DL12 and brings them back', async () => {
                let works;
                await lostWithLog(() => { works = failing('log.read'); });
                await comes(DL13);
                expect(seen).toEqual([DL12, DL13]);
                plain();
                expect(buttons()).toEqual(['Try again', ...DL1]);
                expect([...screen().querySelectorAll('.wg-btn--primary')].map((b) => b.textContent)).toEqual(['Try again']);
                expect(text()).toContain('You can close the app. It tries again the next time you open it.');
                expect(await rows()).toEqual([]);
                expect(shell.state).toBe('lost');
                press('Try again');
                expect(title()).toBe(DL12);
                await comes(DL13);
                works();
                press('Try again');
                await expectBack();
            });

            // Rule B1b, acceptance 16.
            it('the app restarted itself before the loss: DL13, nothing by itself; Try again brings them back', async () => {
                canRestart();
                shell.restarts = 1;
                let read;
                await lostWithLog(() => { read = reads(); });
                await comes(DL13);
                expect(seen).toEqual([DL13]);
                expect(read()).toBe(0);
                expect(await rows()).toEqual([]);
                press('Try again');
                await expectBack();
            });

            it('refused by itself once, then the app restarts itself again and again: no second try without a tap', async () => {
                canRestart();
                let read;
                await lostWithLog(() => { failing('log.read'); read = reads(); });
                await comes(DL13);
                expect(read()).toBe(1);
                for (shell.restarts = 1; shell.restarts <= 2; shell.restarts += 1) { // the third is held before the store is opened
                    await boot();
                    await comes(DL13);
                    expect(read()).toBe(1);
                }
                appLog.lost(); // still held: nothing to compare after the test
            });

            it('the phone does not say what it has: DL13, never "gone"', async () => {
                let works;
                await lostWithLog(() => { works = failing('log.info'); });
                await comes(DL13);
                expect(seen).toEqual([DL13]);
                works();
                appLog.lost(); // still held: nothing to compare after the test
            });

            it('what the app kept is from before a restore: DL1, no try, by itself or by a tap', async () => {
                let read;
                await lostWithLog(() => { read = reads(); }, { 'wg-log-older-than-restore': '1' });
                await comes('Your records on this phone are gone');
                expect(seen).toEqual(['Your records on this phone are gone']);
                expect(buttons()).toEqual(DL1);
                expect(read()).toBe(0);
                expect(reload).not.toHaveBeenCalled();
                appLog.lost(); // still held: nothing to compare after the test
            });

            it.each([
                [undefined, 'Reminders stop within a week', 'The ones already set still ring until then. After that, none ring until your records are back or you set them up again.'],
                ['yes', 'Reminders have stopped', 'None ring until your records are back or you set them up again.'],
                ['maybe', 'Reminders may have stopped', 'None ring until your records are back or you set them up again.'],
            ])('reminders gone: %s → "%s"', async (gone, title, line) => {
                let works;
                await lostWithLog(() => { works = failing('log.read'); }, gone && { 'wg-reminders-gone': gone });
                await comes(DL13);
                expect(text()).toContain(title);
                expect(text()).toContain(line);
                expect(text().match(/Reminders (stop|have|may)/g)).toHaveLength(1);
                works();
                press('Try again');
                await expectBack();
            });

            it.each([
                [undefined, 'The reminders already set stop now'],
                ['maybe', 'Any reminders still set stop now'],
                ['yes', null],
            ])('DL16, reminders gone: %s → "%s"', async (gone, line) => {
                await lostWithLog((log) => { log.damaged = true; }, gone && { 'wg-reminders-gone': gone });
                await comes(DL15);
                press('Start new');
                const lines = [...env.window.document.querySelectorAll('.mt-confirm-modal .wg-dialog__facts li')].map((li) => li.textContent.trim());
                expect(lines).toEqual([...(line ? [line] : []), expect.stringContaining('The records the app kept stay on this phone')]);
                press('Cancel');
                appLog.lost(); // still held: nothing to compare after the test
            });

            it('DL15 alone scrolls as a whole, its buttons after the text', async () => {
                await lostWithLog((log) => { log.damaged = true; });
                await comes(DL15);
                expect(screen().classList.contains('wg-held--flow')).toBe(true);
                press('Bring back what’s left');
                await vi.waitFor(() => expect(title()).toBe(DL12));
                expect(screen().classList.contains('wg-held--flow')).toBe(false);
                await expectBack();
            });

            it('DL13: a file that cannot be used leaves the screen; a good one restores, and the app keeps what it had', async () => {
                await lostWithLog(() => { failing('log.read'); });
                await comes(DL13);
                pick('hello');
                await vi.waitFor(() => expect(alert()).toBe(UNUSABLE));
                expect(title()).toBe(DL13);
                expect(buttons()).toEqual(['Try again', ...DL1]);
                expect(focused().textContent).toBe('Restore from a backup file');
                const { gen } = appLog.log.active;
                pick(JSON.stringify(VAULT_FIXTURE));
                await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
                await boot();
                expect((await env.window.apiCall('/api/weight?days=0&limit=1000')).length).toBe(VAULT_FIXTURE.data.weight.logs.length);
                await appLog.sent();
                expect(appLog.log.kept.map((l) => l.gen)).toEqual([gen]);
            });

            it('DL14: too many records; Restore is the sun control', async () => {
                await lostWithLog((log) => { log.max = 10; });
                await comes(DL14);
                expect(seen).toEqual([DL14]);
                plain();
                expect(text()).toContain('This version can’t bring back that many records. We’re working on it. Removing the app or clearing its storage would delete them.');
                expect(text()).toContain('Restore a backup file or start new. The records the app kept stay on this phone.');
                expect(buttons()).toEqual(DL1);
                expect(screen().querySelector('.wg-btn--primary').textContent).toBe('Restore from a backup file');
                appLog.log.max = 5_000_000;
                appLog.lost(); // still held: nothing to compare after the test
            });

            it('DL15: damaged. The warning first, nothing happens without the tap; then DL12 and the note', async () => {
                await lostWithLog((log) => { log.damaged = true; });
                await comes(DL15);
                expect(seen).toEqual([DL15]);
                plain();
                expect(text()).toContain('Entries can be missing or oldCheck your medicines, doses and stock before you rely on them.');
                expect(text()).toContain('You can close the app and decide later. Nothing changes until you choose below.');
                expect(buttons()).toEqual(['Bring back what’s left', ...DL1]);
                await new Promise((r) => { setTimeout(r, 700); });
                expect(reload).not.toHaveBeenCalled();
                expect(await rows()).toEqual([]);
                press('Bring back what’s left');
                expect(title()).toBe(DL12);
                await expectBack();
                expect(await env.window.CloudVault.recordsBack()).toEqual({ partial: true, changed: false });
            });

            // local.reset {keepLog} stores "none" before it touches the log (MainActivity.kt since b9245de95).
            it('Start new, "none" cannot be stored: nothing has changed, and the records still come back', async () => {
                await lostWithLog((log) => { log.damaged = true; });
                await comes(DL15);
                shell.on['local.reset'] = () => { throw new Error('write failed'); };
                press('Start new');
                press('Start new');
                await vi.waitFor(() => expect(alert()).toContain('That didn’t work.'));
                expect(shell.state).toBe('lost');
                expect(appLog.log.kept).toEqual([]);
                press('Bring back what’s left');
                await expectBack();
            });

            it('Start new, the app stops after "none" was stored: the loss screen comes again and offers the records', async () => {
                await lostWithLog((log) => { log.damaged = true; });
                await comes(DL15);
                // An error here, not a dead page: its 15 s limit would run out in a later test.
                shell.on['local.reset'] = () => { shell.state = 'none'; throw new Error('stopped'); };
                press('Start new');
                press('Start new');
                await vi.waitFor(() => expect(alert()).toContain('That didn’t work.'));
                expect(shell.state).toBe('none');
                delete shell.on['local.reset'];
                await boot();
                expect(shell.state).toBe('lost');
                expect(reload).toHaveBeenCalled();
                await boot();
                expect(verdict).toBe('lost');
                await comes(DL15);
                press('Bring back what’s left');
                await expectBack();
            });

            it.each([
                [DL13, () => { failing('log.read'); }],
                [DL14, (log) => { log.max = 10; }],
                [DL15, (log) => { log.damaged = true; }],
            ])('DL16 from "%s": says that the records stay and how to delete them; Cancel has the focus; then an empty app', async (heading, change) => {
                await lostWithLog(change);
                await comes(heading);
                const { gen } = appLog.log.active;
                press('Start new');
                const dialog = env.window.document.querySelector('.mt-confirm-modal');
                expect(dialog.textContent).toContain('Start with an empty app?');
                expect([...dialog.querySelectorAll('.wg-dialog__facts li')].map((li) => li.textContent.trim())).toEqual([
                    'The reminders already set stop now',
                    'The records the app kept stay on this phone, but this version can’t bring them back after you start new. “Erase data on this phone” in Settings deletes them.',
                ]);
                expect(focused().textContent).toBe('Cancel');
                press('Cancel');
                await vi.waitFor(() => expect(focused().textContent).toBe('Start new'));
                expect(title()).toBe(heading);
                shell.on['local.reset'] = () => { throw new Error('erase failed'); };
                press('Start new');
                press('Start new');
                await vi.waitFor(() => expect(alert()).toContain('That didn’t work.'));
                expect([...screen().querySelectorAll('button')].some((b) => b.disabled)).toBe(false);
                delete shell.on['local.reset'];
                press('Start new');
                press('Start new');
                await vi.waitFor(() => expect(shell.calls).toContain('replace'));
                expect(appLog.log.kept.map((l) => l.gen)).toContain(gen);
                appLog.log.max = 5_000_000;
                await boot();
                expect(verdict).toBe('start');
                expect((await env.window.apiCall('/api/bootstrap')).needs_first_run).toBe(true);
                expect(await weights()).toEqual([]);
            });
        });

        it.each([
                ['the app opens empty', () => {}, 'opens'],
                ['the file picker is open: it stays', () => { press('Restore from a backup file'); }, 'waits'],
                ['the question is open again: it stays', () => { press('Start new'); }, 'waits'],
                ['a restore began meanwhile: that goes on', () => { press('Restore from a backup file'); pick(JSON.stringify(VAULT_FIXTURE)); }, 'restores'],
                ['a second try began meanwhile: its own answer counts', () => { press('Start new'); press('Start new'); }, 'tries'],
            ])('Start new, the phone answers after 16 s: %s', async (_, meanwhile, then) => {
            const opens = then === 'opens';
            await lost();
            const answers = [];
            shell.on['local.reset'] = () => new Promise((resolve) => { answers.push(resolve); });
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            press('Start new');
            press('Start new');
            await vi.waitFor(() => expect(answers).toHaveLength(1));
            await vi.advanceTimersByTimeAsync(16_000);
            vi.useRealTimers();
            await vi.waitFor(() => expect(alert()).toContain('That didn’t work.'));
            expect(shell.calls).not.toContain('replace');
            env.window.localStorage.setItem('wg-probe', '1');
            meanwhile();
            if (then === 'restores' || then === 'tries') await vi.waitFor(() => expect(alert()).toBeUndefined());
            answers[0]();
            if (opens) await vi.waitFor(() => expect(shell.calls).toContain('replace'));
            else await new Promise((r) => { setTimeout(r, 50); });
            expect(shell.calls.includes('replace')).toBe(opens);
            expect(env.window.localStorage.getItem('wg-probe')).toBe(opens ? null : '1');
            if (then === 'tries') {
                await vi.waitFor(() => expect(answers).toHaveLength(2));
                answers[1]();
                await vi.waitFor(() => expect(shell.calls).toContain('replace'));
            }
            if (then !== 'restores') return;
            await vi.waitFor(() => expect(reload).toHaveBeenCalled());
            await boot();
            expect((await env.window.apiCall('/api/weight?days=0&limit=1000')).length).toBe(VAULT_FIXTURE.data.weight.logs.length);
            await appLog.sent();
        });

        it('DL5: Start new asks once more with the focus on Cancel; Cancel and Back change nothing; then a new install', async () => {
            await lost();
            const { document, AppBack } = env.window;
            const dialog = () => document.querySelector('.mt-confirm-modal');
            for (const no of [() => press('Cancel'), () => AppBack.step()]) {
                press('Start new');
                expect(dialog().textContent).toContain('Start with an empty app?');
                expect(dialog().textContent).toContain('It replaces what you’ve added by then.');
                expect(focused().textContent).toBe('Cancel');
                no();
                await vi.waitFor(() => expect(dialog()).toBeNull());
                expect(shell.calls).not.toContain('local.reset');
            }
            shell.on['local.reset'] = () => { throw new Error('write failed'); };
            press('Start new');
            press('Start new');
            await vi.waitFor(() => expect(alert()).toBe('That didn’t work. Try again. If it keeps failing, restart the phone or free up some space on it.'));
            expect([...screen().querySelectorAll('button')].some((b) => b.disabled)).toBe(false);
            let answer;
            shell.on['local.reset'] = () => new Promise((resolve) => { answer = resolve; });
            press('Start new');
            press('Start new');
            await vi.waitFor(() => expect(buttons()).toEqual(['Restore from a backup file', 'Starting…']));
            expect(alert()).toBeUndefined();
            expect([...screen().querySelectorAll('button')].every((b) => b.disabled)).toBe(true);
            await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
            answer(undefined);
            await vi.waitFor(() => expect(shell.calls).toContain('replace'));
            delete shell.on['local.reset'];
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('none');
            expect((await env.window.apiCall('/api/bootstrap')).needs_first_run).toBe(true);
        });

        // MainActivity.openPath: replaceState, then window.handleDeepLinks().
        const tap = async (path) => {
            env.window.history.replaceState({}, '', path);
            env.window.handleDeepLinks();
            await new Promise((r) => { setTimeout(r, 250); }); // the router opens its forms after 100 ms
        };
        const here = () => env.window.location.pathname + env.window.location.search;
        const openForms = () => env.window.document.querySelectorAll('mt-modal:not(.hidden):not([hidden]), .modal-overlay:not(.hidden)').length;

        it('a tap on a notification or a link opens nothing behind it, and the restored app opens on Today', async () => {
            await lost();
            const forms = openForms();
            const focus = focused();
            for (const path of ['/bp_add', '/?tab=bp&action=add']) {
                await tap(path);
                expect(openForms()).toBe(forms);
                expect(focused()).toBe(focus);
                expect(here()).toBe('/');
            }
        });

        it('a tap while the store cannot be opened, or behind the lock: nothing opens now, the reload still finds the target', async () => {
            await withRecords();
            await reopenStore();
            failOpens(2);
            await boot();
            await vi.waitFor(() => expect(screen()).not.toBeNull());
            const forms = openForms();
            await tap('/?tab=bp&action=add');
            expect(openForms()).toBe(forms);
            expect(here()).toBe('/?tab=bp&action=add');
            shell.locked = true;
            await boot();
            expect(verdict).toBe('locked');
            await new Promise((r) => { setTimeout(r, 50); });
            const calls = openForms();
            await tap('/bp_add');
            expect(openForms()).toBe(calls);
            expect(here()).toBe('/bp_add');
        });

        it('DL6: cannot be opened. Only Try again, a failed try is seen, nothing is deleted; it opens when the store does', async () => {
            await withRecords();
            await reopenStore();
            const drop = vi.spyOn(indexedDB, 'deleteDatabase');
            failOpens(4);
            await boot();
            await vi.waitFor(() => expect(screen()).not.toBeNull());
            expect(screen().querySelector('h1').textContent).toBe('Your records can’t be opened right now');
            expect(text()).not.toContain('are gone');
            expect(buttons()).toEqual(['Try again']);
            press('Try again');
            expect(buttons()).toEqual(['Trying…']);
            expect(screen().querySelector('button').disabled).toBe(true);
            await vi.waitFor(() => expect(buttons()).toEqual(['Try again']));
            expect(focused().textContent).toBe('Try again');
            expect(reload).not.toHaveBeenCalled();
            expect(shell.state).toBe('has-data');
            press('Try again');
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 2000 });
            expect(drop).not.toHaveBeenCalled();
            expect(buttons()).toEqual(['Trying…']);
            await boot();
            expect(verdict).toBe('start');
        });
    });

    // S10. Chromium that meets damage under an open page force-closes every
    // connection of the origin (the close event) and deletes the database.
    describe('the database goes away while the app is open', () => {
        const GONE = 'LocalStoreGoneError';
        const put = (weight) => localRecordsPort().put('weight', { recordId: `w-${weight}`, clientTs: Date.now(), deleted: false, weight });
        const outcome = (promise) => promise.then(() => 'saved', (e) => e?.name);
        const handle = async () => (await import('../../../cloud/js/localdb.js')).cachedDb();
        const rawCount = async () => (await rawRows()).length;
        const deleteRaw = (name = 'medtracker-cloud') => new Promise((resolve, reject) => {
            if (name === 'medtracker-cloud') appLog.lost();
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
            expect(await addWeight(83)).toBeNull(); // from the screen: bd med-9h3o's text
            expect([...env.window.document.querySelectorAll('.mt-confirm-modal__message')].map((m) => m.textContent))
                .toEqual(["This may not have been saved. Check that it's there before you save it again."]);
            await reloaded();
            expect(sets()).toEqual([]);
            expect(await rawCount()).toBe(count);
            await boot();
            expect(verdict).toBe('start');
            expect(shell.state).toBe('has-data');
            expect(await outcome(put(82))).toBe('saved');
        });

        // bd med-9h3o: the failed save's own read must not take the new, empty
        // store for the old one; from the memo it would reach the reminders.
        it('closed and deleted before the save under way ends: no read of the new store, nobody gets an empty list', async () => {
            await withRecords();
            const db = await handle();
            const { put: realPut } = globalThis.IDBObjectStore.prototype;
            let abort;
            globalThis.IDBObjectStore.prototype.put = function (...args) {
                const req = realPut.apply(this, args);
                if (args[0]?.recordType !== 'weight') return req;
                globalThis.IDBObjectStore.prototype.put = realPut;
                const tx = this.transaction;
                tx.oncomplete = () => { abort = () => tx.onabort({ target: tx }); }; // the browser's abort comes late
                return req;
            };
            const save = outcome(put(81));
            await vi.waitFor(() => expect(abort).toBeTruthy());
            forceCloseDatabase(db);
            await deleteRaw();
            const reads = [];
            const { transaction } = globalThis.IDBDatabase.prototype;
            vi.spyOn(globalThis.IDBDatabase.prototype, 'transaction').mockImplementation(function (names, ...rest) {
                if ([].concat(names).includes('records')) reads.push(this === db ? 'old' : 'new');
                return transaction.call(this, names, ...rest);
            });
            await handle(); // the new, empty store is open
            await reloaded(); // storeGone's own look at it is over
            reads.length = 0;
            shell.calls.length = 0;
            abort();
            expect(await save).toBe('UnknownError');
            expect(reads).toEqual([]);
            expect(await outcome(localRecordsPort().list('weight'))).toBe(GONE);
            expect(await outcome(localRecordsPort().listRaw('weight'))).toBe(GONE);
            expect(shell.calls).toEqual([]); // no new reminder list for the phone
        });

        // bd med-4kmt.18: the save that was reported as failed may be stored.
        describe('the message after the reload', () => {
            const notes = () => [...env.window.document.querySelectorAll('#app-banners #store-reload-banner')];
            const TEXT = "The app had to reload. If you were saving something, check that it's there before you save it again.";
            async function closed() {
                forceCloseDatabase(await handle());
                await reloaded();
            }

            it('the connection closed, the rows are there: said once, until closed; the next start says nothing', async () => {
                await withRecords();
                expect(notes()).toEqual([]);
                await closed();
                await boot();
                expect(notes()).toHaveLength(1);
                const [note] = notes();
                expect(note.className).toBe('wg-banner wg-banner--info');
                expect(note.getAttribute('role')).toBe('status');
                expect(note.querySelector('.wg-banner__text').textContent).toBe(TEXT);
                const close = note.querySelector('button[aria-label="Close"]');
                expect(close.querySelector('svg')).toBeTruthy();
                close.click();
                expect(notes()).toEqual([]);
                await boot();
                expect(notes()).toEqual([]);
                // Not closed by the person: still once per reload.
                await closed();
                await boot();
                expect(notes()).toHaveLength(1);
                await boot();
                expect(notes()).toEqual([]);
            });

            it('the store was lost: the loss screen, no message there or after Start new', async () => {
                await withRecords();
                await closed(); // its message is due when the next start finds the loss
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                expect(notes()).toEqual([]);
                shell.state = 'none'; // Start new
                await boot();
                expect(verdict).toBe('start');
                expect(notes()).toEqual([]);
            });

            it('deleted while open: no message at the loss screen or after it', async () => {
                await withRecords();
                await deleteRaw();
                await reloaded();
                await boot();
                expect(verdict).toBe('lost');
                expect(notes()).toEqual([]);
                shell.state = 'none';
                await boot();
                expect(notes()).toEqual([]);
            });

            it('held as one that cannot be opened: said by the start that runs', async () => {
                await withRecords();
                for (let n = 0; n < 3; n++) {
                    await closed();
                    await boot();
                }
                expect(verdict).toBe('unreadable');
                expect(notes()).toEqual([]);
                await boot();
                expect(verdict).toBe('start');
                expect(notes()).toHaveLength(1);
            });

            it('an erase and the reload after an unlock say nothing', async () => {
                await withRecords();
                shell.locked = true;
                await boot();
                expect(verdict).toBe('locked');
                shell.locked = false;
                env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
                await reloaded();
                await boot();
                expect(verdict).toBe('start');
                expect(notes()).toEqual([]);
                await env.window.CloudVault.eraseDevice({ win: {
                    localStorage: env.window.localStorage, sessionStorage: env.window.sessionStorage,
                    LocalNotifications: env.window.LocalNotifications, location: { replace: vi.fn() },
                } });
                await boot();
                expect(verdict).toBe('start');
                expect(notes()).toEqual([]);
            });
        });

        // As WebView 124 does it when a read meets a damaged table (bd med-4kmt.1,
        // android-qa run 51417828015, 3 of 3 tries): the read fails with an
        // UnknownError ("Corruption detected"), 7 to 12 ms later the connection
        // gets `close` (no versionchange), and only then does the store open
        // anew from version 0. Until `close` the page still holds the old
        // connection, on which nothing works any more.
        async function damage() {
            const db = await handle();
            db.onversionchange = null;
            // Queued behind the old connection, and any new open behind it.
            let gone;
            const drop = () => { gone ??= deleteRaw(); return gone; };
            const failing = (name, proto) => {
                const real = proto[name];
                vi.spyOn(proto, name).mockImplementation(function read(...args) {
                    const { transaction: tx } = this.objectStore ?? this;
                    if (tx.db !== db) return real.apply(this, args);
                    const req = { error: new DOMException('Corruption detected, unable to continue', 'UnknownError') };
                    real.apply(this, args).addEventListener('success', () => { // keeps the transaction open until then
                        tx.onerror?.({ target: req }); // the request's error bubbles, tx.error still null
                        tx.abort();
                        drop();
                    });
                    return req;
                });
            };
            for (const name of ['get', 'getAll', 'openCursor', 'openKeyCursor']) {
                failing(name, globalThis.IDBObjectStore.prototype);
                failing(name, globalThis.IDBIndex.prototype);
            }
            return async () => { drop(); forceCloseDatabase(db); await gone; };
        }

        it.each(['error', 'close'])('a read finds the damage, the %s comes first: no row in the new store, no empty list, lost', async (first) => {
            await withRecords();
            shell.calls.length = 0;
            const recreate = await damage();
            // A read that fails here never answers: apiCall turns a failed GET
            // into null, which the sections paint as "no entries".
            const shown = [];
            const show = () => { env.window.apiCall('/api/weight?days=0&limit=10').then((v) => shown.push(v), (e) => shown.push(e)); };
            show();
            const failed = localRecordsPort().list('weight').then((list) => list, () => 'failed');
            const inFlight = put(81).then(() => 'saved', () => 'refused');
            const inGap = [];
            if (first === 'error') {
                expect(await failed).toBe('failed');
                env.window.document.dispatchEvent(new env.window.CustomEvent('wg:local-reminders-reschedule'));
                inGap.push(put(82).then(() => 'saved', () => 'refused'), addWeight(83).catch(() => {}));
                await new Promise((r) => { setTimeout(r, 10); });
            }
            await recreate();
            expect(await put(84).then(() => 'saved', () => 'refused')).toBe('refused');
            expect(await inFlight).toBe('refused');
            expect(await failed).toBe('failed');
            if (inGap.length) expect((await Promise.all(inGap))[0]).toBe('refused');
            show();
            await reloaded();
            await new Promise((r) => { setTimeout(r, 1500); }); // past the reminder debounce and the wait for close
            expect(shown).toEqual([]);
            expect(await rawCount()).toBe(0);
            expect(shell.calls).not.toContain('notifications.schedule');
            expect(shell.state).toBe('lost');
            await boot();
            await expectHeld('lost');
        });

        it('the count after an import meets the damage: the reopened store takes no write', async () => {
            await withRecords();
            const { recomputeState } = await import('../../../cloud/js/local-state.js');
            const recreate = await damage();
            const counted = recomputeState();
            await new Promise((r) => { setTimeout(r, 5); });
            await recreate();
            expect(await counted).toBe(false);
            expect(await outcome(put(81))).toBe(GONE);
            await reloaded();
            expect(await rawCount()).toBe(0);
            expect(shell.state).toBe('lost');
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

        // bd med-4kmt.20: on a full phone, opening the store again in the same
        // process deletes it.
        describe('a shell that can restart the app', () => {
            const notes = () => env.window.document.querySelectorAll('#app-banners #store-reload-banner').length;
            const held = () => env.window.document.querySelector('.wg-held');
            const press = (label) => [...held().querySelectorAll('button')].find((b) => b.textContent === label).click();
            // passkey-diag.js posts straight to the Android bridge.
            function diag() {
                const post = vi.fn();
                env.window.wgNative = { postMessage: post, addEventListener() {} };
                return () => post.mock.calls.map(([m]) => m).filter((m) => m.includes('app.restart'));
            }
            async function running() {
                canRestart();
                await withRecords();
                const db = await handle();
                shell.call.mockClear();
                return { db, opens: countOpens() };
            }
            async function expectRestart(opens, args) {
                await vi.waitFor(() => expect(restarts()).toHaveLength(1));
                await pause(100);
                expect(restarts()).toEqual([args]);
                expect(opens()).toBe(0);
                expect(reload).not.toHaveBeenCalled();
                expect(session.size).toBe(0);
            }
            // How the browser fails a write: the error on the request, or none at all.
            const quota = () => new DOMException('Quota exceeded', 'QuotaExceededError');
            const failPut = (error) => globalThis.IDBObjectStore.prototype.put.mockImplementationOnce(function refused() {
                queueMicrotask(() => { // past the callback, which goes on
                    if (error) {
                        this.transaction.onerror({ target: { error } });
                        Object.defineProperty(this.transaction, 'error', { value: error }); // set after that event
                    }
                    this.transaction.abort();
                });
                return {};
            });

            it('the connection closed: nothing is opened or reloaded, one restart; then the message, once', async () => {
                const { db, opens } = await running();
                forceCloseDatabase(db);
                expect(await outcome(put(81))).toBe(GONE);
                await expect(readAllLocalRecords()).rejects.toThrow();
                await expectRestart(opens, undefined);
                expect(env.window.document.body.inert).toBe(true);
                let seen = null;
                shell.on['local.state'] = (args) => { if (args?.noted) seen = notes(); };
                await bootRestarted();
                expect(verdict).toBe('start');
                expect(notes()).toBe(1);
                expect(seen).toBe(1); // told to the shell with the banner in the page
                expect(shell.note).toBe(false);
                await bootRestarted();
                expect(notes()).toBe(0);
            });

            // An opening asked for before the engine's close can be carried out after
            // it, and the page can't take it back: so there is one, at the start.
            it('a page opens one database, once: start, saves, feedback, its retry, online and back in front', async () => {
                canRestart();
                await withRecords();
                await closePage();
                dropCachedDb();
                const factory = Object.getPrototypeOf(indexedDB);
                const opened = vi.spyOn(factory, 'open');
                const others = ['databases', 'deleteDatabase'].map((name) => vi.spyOn(factory, name));
                await boot();
                expect(verdict).toBe('start');
                // db.js with the real Dexie: what the page can reach is not one.
                const dexie = { exports: {} };
                new Function('module', 'exports', readFileSync(fileURLToPath(new URL('../../vendor/dexie.min.js', import.meta.url)), 'utf8'))(dexie, dexie.exports); // eslint-disable-line no-new-func
                env.window.Dexie = dexie.exports;
                env.window.eval(readFileSync(fileURLToPath(new URL('../db.js', import.meta.url)), 'utf8'));
                expect(env.window.MedTrackerDB.db.api_cache).toBeDefined();
                expect(env.window.MedTrackerDB.db).not.toBeInstanceOf(dexie.exports);
                await env.window.MedTrackerDB.ApiCache.set('bp', 1);
                expect(await env.window.MedTrackerDB.ApiCache.get('bp')).toBe(1);
                await put(82);
                const feedback = await import('../../../cloud/js/feedback-submit.js');
                const send = vi.fn(async () => { throw new Error('network'); });
                vi.stubGlobal('document', env.window.document);
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                feedback.setFeedbackTransport({ send });
                const stopDrain = feedback.startFeedbackAutoDrain();
                // Asked again until it runs: one that meets a drain still under way is dropped.
                const tried = (n, step) => vi.waitFor(async () => {
                    step();
                    await vi.advanceTimersByTimeAsync(300);
                    expect(send.mock.calls.length).toBeGreaterThanOrEqual(n);
                });
                await feedback.putFeedbackItem({ client_id: 'a', ciphertext: 'x' });
                await tried(1, () => { feedback.drainFeedbackOutbox().catch(() => {}); });
                await tried(2, () => { env.window.dispatchEvent(new env.window.Event('online')); });
                await tried(3, () => { env.window.document.dispatchEvent(new env.window.Event('visibilitychange')); });
                await vi.advanceTimersByTimeAsync(0);
                await tried(4, () => vi.advanceTimersByTimeAsync(10 * 60_000)); // the retry timer
                stopDrain();
                vi.useRealTimers();
                expect(opened.mock.calls.map(([name]) => name)).toEqual(['medtracker-cloud']);
                for (const other of others) expect(other).not.toHaveBeenCalled();
                feedback.__resetDrainForTest();
            });

            // The engine's close can come right after a failed read, and carries out
            // an opening asked for before it (W15).
            describe('the first read of a start fails', () => {
                const failures = [
                    ['the opening', () => vi.spyOn(Object.getPrototypeOf(indexedDB), 'open').mockImplementationOnce(() => { throw new DOMException('Internal error', 'UnknownError'); })],
                    ['the transaction, on a closed connection', () => {
                        const real = globalThis.IDBDatabase.prototype.transaction;
                        vi.spyOn(globalThis.IDBDatabase.prototype, 'transaction').mockImplementationOnce(function closing() { this.close(); return real.call(this, 'records'); });
                    }],
                ];
                async function firstFails(fail) {
                    await withRecords();
                    await closePage();
                    dropCachedDb();
                    fail();
                    const opened = vi.spyOn(Object.getPrototypeOf(indexedDB), 'open');
                    return () => opened.mock.calls.length;
                }

                it.each(failures)('%s: one opening, one quiet restart, and the start after it says nothing', async (_, fail) => {
                    canRestart();
                    const opens = await firstFails(fail);
                    boot(); // never has a verdict
                    await vi.waitFor(() => expect(restarts()).toEqual([{ quiet: true }]));
                    await pause(2_300);
                    expect(opens()).toBe(1);
                    expect(restarts()).toHaveLength(1);
                    expect(env.window.document.querySelector('.wg-held')).toBeNull();
                    dropCachedDb(); // the connection ended with the process
                    await bootRestarted();
                    expect(verdict).toBe('start');
                    expect(notes()).toBe(0);
                    expect((await rows()).length).toBeGreaterThan(0);
                });

                it('already restarted once, the read fails and the engine closes the database after it: still held, no restart by itself', async () => {
                    canRestart();
                    await firstFails(() => {
                        vi.spyOn(globalThis.IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('Internal error', 'UnknownError'); });
                    });
                    shell.restarts = 1;
                    await boot();
                    await expectHeld('unreadable');
                    forceCloseDatabase(await handle());
                    await pause(50);
                    expect(restarts()).toEqual([]);
                    expect(() => indexedDB.open('medtracker-cloud')).toThrow('restarting');
                    [...env.window.document.querySelectorAll('.wg-held button')].find((b) => b.textContent === 'Try again').click();
                    await vi.waitFor(() => expect(restarts()).toEqual([{ fresh: true }]));
                });

                it.each([1, 2].flatMap((n) => failures.map(([name, fail]) => [name, n, fail])))('%s, already restarted (%i): held at once, not opened again, no restart by itself', async (_, before, fail) => {
                    canRestart();
                    const opens = await firstFails(fail);
                    shell.restarts = before;
                    await boot();
                    await expectHeld('unreadable');
                    expect(opens()).toBe(1);
                    expect(restarts()).toEqual([]);
                    [...env.window.document.querySelectorAll('.wg-held button')].find((b) => b.textContent === 'Try again').click();
                    await vi.waitFor(() => expect(restarts()).toEqual([{ fresh: true }]));
                    expect(opens()).toBe(1);
                });

                it('behind the app lock nothing is opened; after the unlock a failed first read restarts as ever', async () => {
                    canRestart();
                    const opens = await firstFails(failures[0][1]);
                    shell.locked = true;
                    await boot();
                    expect(verdict).toBe('locked');
                    expect(opens()).toBe(0);
                    expect(restarts()).toEqual([]);
                    shell.locked = false;
                    env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
                    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
                    boot(); // the reload
                    await vi.waitFor(() => expect(restarts()).toEqual([{ quiet: true }]));
                    expect(opens()).toBe(1);
                });

                it('a slow read is waited for: no restart, no second opening', async () => {
                    canRestart();
                    const real = Object.getPrototypeOf(indexedDB).open;
                    const opens = await firstFails(() => {});
                    Object.getPrototypeOf(indexedDB).open.mockImplementationOnce(function slow(...args) {
                        const req = real.apply(this, args);
                        const wrap = {};
                        req.onupgradeneeded = () => {};
                        req.onsuccess = () => setTimeout(() => { wrap.result = req.result; wrap.onsuccess(); }, 1_500);
                        return wrap;
                    });
                    await boot();
                    expect(verdict).toBe('start');
                    expect(opens()).toBe(1);
                    expect(restarts()).toEqual([]);
                });

                // The opening answers when the returned function is called.
                async function opensSlowly() {
                    const { open } = Object.getPrototypeOf(indexedDB);
                    const opens = await firstFails(() => {});
                    let answer = null;
                    Object.getPrototypeOf(indexedDB).open.mockImplementationOnce(function slow(...args) {
                        const req = open.apply(this, args);
                        const wrap = {};
                        req.onsuccess = () => { answer = () => { wrap.result = req.result; wrap.onsuccess(); }; };
                        return wrap;
                    });
                    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                    const booted = boot();
                    await vi.waitFor(() => expect(answer).not.toBeNull());
                    await vi.advanceTimersByTimeAsync(15_100);
                    await vi.waitFor(() => expect(env.window.document.querySelector('.wg-held h1').textContent).toBe('Your records can’t be opened right now'));
                    vi.useRealTimers();
                    return { opens, answer, booted };
                }

                it.each(['the shell can restart', 'no app.restart'])('the opening takes longer than 15 s, %s: the screen shows, then goes by itself, with one opening', async (shellKind) => {
                    if (shellKind === 'the shell can restart') canRestart();
                    const { opens, answer, booted } = await opensSlowly();
                    const under = [...env.window.document.body.children].filter((node) => node.inert);
                    expect(under.length).toBeGreaterThan(0);
                    answer();
                    await booted;
                    expect(verdict).toBe('start');
                    expect(env.window.document.querySelector('.wg-held')).toBeNull();
                    expect(under.filter((node) => node.inert)).toEqual([]);
                    expect(opens()).toBe(1);
                    expect(restarts()).toEqual([]);
                    expect(reload).not.toHaveBeenCalled();
                    expect((await rows()).length).toBeGreaterThan(0);
                });

                it('Try again under that screen, no app.restart: the same opening is waited for, then a reload', async () => {
                    const { opens, answer } = await opensSlowly();
                    [...env.window.document.querySelectorAll('.wg-held button')].find((b) => b.textContent === 'Try again').click();
                    await pause(100);
                    answer();
                    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 3_000 });
                    expect(opens()).toBe(1);
                    expect(shell.state).toBe('has-data');
                });

                it.each(failures)('%s, the restart refused: the second try, as before', async (_, fail) => {
                    canRestart();
                    shell.on['app.restart'] = () => { throw new Error('forbidden'); };
                    const opens = await firstFails(fail);
                    await boot();
                    expect(verdict).toBe('start');
                    expect(opens()).toBe(2);
                });

                it.each(failures)('%s, no app.restart: the second try, as before', async (_, fail) => {
                    const opens = await firstFails(fail);
                    await boot();
                    expect(verdict).toBe('start');
                    expect(opens()).toBe(2);
                });
            });

            // The real Today over the real caches (db.js, today.js): what the frames say.
            async function today() {
                const { window } = env;
                window.Dexie = class { version() { return { stores() {} }; } }; // db.js has no tables but its own
                for (const file of ['db.js', 'cached-fetch.js', 'components/wg-sparkline.js', 'features/today.js']) {
                    window.eval(readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8').replace('let db =', 'var db ='));
                }
                const root = window.document.getElementById('today-content');
                window.AppStore.set('currentTab', 'today');
                const said = [];
                new window.MutationObserver(() => said.push(root.textContent)).observe(root, { childList: true, subtree: true });
                return { root, said, loading: window.loadToday() };
            }

            it('Today loads its doses through caches in memory', async () => {
                await withRecords();
                const { root, said, loading } = await today();
                await loading;
                expect(root.querySelector('.wg-skel')).toBeNull();
                expect(root.querySelector('.wg-error')).toBeNull();
                expect(root.querySelector('[data-section="next-up"]')).not.toBeNull();
                expect(said.length).toBeGreaterThan(1);
            });

            it('the store closes while Today is still loading: it goes on loading, and never says that nothing is there', async () => {
                const { db, opens } = await running();
                const { root, said } = await today();
                forceCloseDatabase(db);
                await expectRestart(opens, undefined);
                await pause(2_300); // the shell never answers: the page can be used again
                expect(root.querySelector('.wg-error')).toBeNull();
                for (const text of [...said, root.textContent]) expect(text).not.toMatch(/Nothing scheduled|Couldn/);
                await expect(put(81)).rejects.toThrow();
            });

            it('after the call nothing in the page opens a database of the origin, whoever asks; after a refusal it can again', async () => {
                const { db } = await running();
                const opened = vi.spyOn(Object.getPrototypeOf(indexedDB), 'open');
                const module = { exports: {} };
                new Function('module', 'exports', readFileSync(fileURLToPath(new URL('../../vendor/dexie.min.js', import.meta.url)), 'utf8'))(module, module.exports); // eslint-disable-line no-new-func
                const cacheDb = () => { // db.js's MedTrackerDB
                    const dexie = new module.exports('MedTrackerDB-probe', { indexedDB, IDBKeyRange });
                    dexie.version(1).stores({ cache: 'id' });
                    return dexie;
                };
                const caches = () => { const d = cacheDb(); return d.table('cache').count().finally(() => d.close()); };
                expect(await caches()).toBe(0);
                const open = cacheDb();
                expect(await open.table('cache').count()).toBe(0); // stays connected
                // Feedback: something waits, its last try failed, the next is on a timer.
                const feedback = await import('../../../cloud/js/feedback-submit.js');
                const send = vi.fn(async () => { throw new Error('network'); });
                vi.stubGlobal('document', env.window.document);
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                feedback.setFeedbackTransport({ send });
                const item = (id) => ({ client_id: id, ciphertext: 'x' });
                await feedback.putFeedbackItem(item('a'));
                const stopDrain = feedback.startFeedbackAutoDrain();
                await feedback.drainFeedbackOutbox().catch(() => {});
                const tried = send.mock.calls.length;
                expect(tried).toBeGreaterThan(0);
                opened.mockClear();
                forceCloseDatabase(db);
                expect(() => indexedDB.open('any')).toThrow(); // in the same step
                expect(() => indexedDB.databases()).toThrow();
                expect(() => indexedDB.deleteDatabase('any')).toThrow();
                await vi.waitFor(() => expect(restarts()).toHaveLength(1));
                env.window.dispatchEvent(new env.window.Event('online'));
                env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
                await vi.advanceTimersByTimeAsync(60 * 60_000);
                expect(send).toHaveBeenCalledTimes(tried);
                await expect(feedback.putFeedbackItem(item('b'))).rejects.toThrow(); // Send
                stopDrain();
                vi.useRealTimers();
                const { recomputeState } = await import('../../../cloud/js/local-state.js');
                // openDb is what push.js goes through.
                for (const way of [cachedDb, openDb, caches, readAllLocalRecords, () => put(81)]) {
                    await expect(way(), way.name).rejects.toThrow();
                }
                await expect(open.table('cache').put({ id: 1 })).rejects.toThrow();
                open.close();
                expect(await recomputeState()).toBe(false);
                expect(opened).not.toHaveBeenCalled();
                feedback.__resetDrainForTest();
                await closePage();
                shell.on['app.restart'] = () => { throw new Error('forbidden'); };
                await boot();
                forceCloseDatabase(await handle());
                await reloaded();
                expect(await caches()).toBe(0);
            });

            it('a write meets the closed connection before its close event: the same', async () => {
                const { db, opens } = await running();
                db.close();
                expect(await outcome(put(81))).toBe(GONE);
                await expectRestart(opens, undefined);
            });

            it('behind the app lock too, which the shell lets through', async () => {
                const { db, opens } = await running();
                shell.locked = true;
                forceCloseDatabase(db);
                await expectRestart(opens, undefined);
            });

            it('the shell refuses: counted, message and reload as before, and a line in the log', async () => {
                const { db } = await running();
                const lines = diag();
                shell.on['app.restart'] = () => { throw new Error('forbidden'); };
                forceCloseDatabase(db);
                await reloaded();
                expect(lines()).toHaveLength(1);
                expect(lines()[0]).toContain('refused');
                await boot();
                expect(verdict).toBe('start');
                expect(notes()).toBe(1);
                expect(noted()).toBe(0); // the shell owes none
            });

            it('no answer: still nothing opened after 2 s, one line in the log; a save under way fails', async () => {
                const { db, opens } = await running();
                const lines = diag();
                forceCloseDatabase(db);
                let saved = 'pending';
                const port = (await import('../../../cloud/js/local-state.js')).holdReads(async () => put(81));
                port('/api/weight', 'POST').then(() => { saved = 'saved'; }, (e) => { saved = e.name; });
                await pause(1000);
                expect(saved).toBe('pending');
                await vi.waitFor(() => expect(saved).toBe(GONE), { timeout: 2500 });
                await pause(500);
                expect(lines().at(-1)).toContain('no answer yet');
                expect(env.window.document.body.inert).toBe(false); // the message can be read and closed
                expect(await outcome(port('/api/weight', 'POST'))).toBe(GONE); // at once
                await expectRestart(opens, undefined);
            });

            it('no answer for a minute: nothing opened, no reload, one line in the log', async () => {
                const { db, opens } = await running();
                const lines = diag();
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                forceCloseDatabase(db);
                await vi.waitFor(() => expect(restarts()).toHaveLength(1));
                await vi.advanceTimersByTimeAsync(60_000);
                vi.useRealTimers();
                expect(lines()).toHaveLength(1);
                expect(lines()[0]).toContain('no answer yet');
                await expectRestart(opens, undefined); // no opening, no reload
            });

            it.each([['no room', quota, { full: true }], ['no error object', () => null, undefined]])('a refused write, %s: a restart before any close', async (_, error, args) => {
                const { opens } = await running();
                failPut(error());
                expect(await outcome(put(81))).not.toBe('saved');
                expect(await outcome(put(82))).toBe(GONE);
                await expectRestart(opens, args);
                await bootRestarted();
                const text = env.window.document.querySelector('#store-reload-banner .wg-banner__text').textContent;
                expect(text.endsWith(' Your phone may be full. Free some space.')).toBe(Boolean(args));
            });

            // bd med-e20g: after the message the open tab reads again. The close comes
            // at the first read after the refused save, before the browser's event.
            it.each([
                ['the shell can restart', true, 0],
                ['no app.restart: only the guard opens it, once, to count the rows', false, 1],
            ])('a refused save, and the connection closes as the store is read back; %s', async (_, restartable, opened) => {
                if (restartable) canRestart();
                await withRecords();
                const db = await handle();
                const opens = countOpens();
                const real = db.transaction.bind(db);
                let wrote = false;
                let closed = 0;
                db.transaction = (names, mode, ...rest) => {
                    if (mode === 'readwrite') wrote = true;
                    else if (wrote) { closed += 1; db.close(); }
                    return real(names, mode, ...rest);
                };
                const { window } = env;
                const refresh = vi.spyOn(window.DataStore, 'requestTabRefresh');
                failPut(quota());
                const err = await window.apiCall('/api/weight', 'POST', { weight: 81 }, { throwUnsure: true }).catch((e) => e);
                expect(err.saveUnsure).toBe(true);
                expect(closed).toBe(restartable ? 0 : 1); // the guard is there before the store is read back
                window.tellWriteFailed(err, () => { throw new Error('the own text'); });
                expect(refresh).toHaveBeenCalled();
                for (const type of ['weight', 'bp', 'intake']) await outcome(localRecordsPort().list(type));
                expect(await outcome(localRecordsPort().list('sleep'))).toBe(GONE); // no memo
                expect(await outcome(put(82))).toBe(GONE);
                if (restartable) await expectRestart(opens, { full: true });
                else await reloaded();
                await pause(100);
                expect(opens()).toBe(opened);
            });

            it.each([
                ['a setting', async () => (await import('../../../cloud/js/sync.js')).deviceValues.set('k', 1)],
                ['the feedback outbox', async () => (await import('../../../cloud/js/feedback-submit.js')).putFeedbackItem({ client_id: 'a' })],
            ])('%s is refused: the same', async (_, write) => {
                const { opens } = await running();
                const before = opens();
                failPut(quota());
                await expect(write()).rejects.toThrow();
                const own = opens() - before; // the outbox opens for each call
                await vi.waitFor(() => expect(restarts()).toHaveLength(1));
                expect(await outcome(put(81))).toBe(GONE);
                expect(opens() - before).toBe(own);
            });

            it('a failed read, a refusal of the domain layer, a row that cannot be stored, another error: no restart', async () => {
                await running();
                const port = localRecordsPort();
                vi.spyOn(globalThis.IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function failed() {
                    this.transaction.onerror({ target: { error: quota() } });
                    this.transaction.abort();
                    return {};
                });
                await expect(readAllLocalRecords()).rejects.toThrow();
                await put(81);
                await expect(port.update('weight', 'w-81', () => { throw new Error('no'); })).rejects.toThrow('no');
                await expect(port.update('weight', 'w-81', (r) => ({ ...r, note: () => {} }))).rejects.toThrow();
                failPut(new DOMException('exists', 'ConstraintError'));
                expect(await outcome(put(82))).not.toBe('saved');
                expect(await outcome(put(83))).toBe('saved');
                expect(restarts()).toEqual([]);
                expect(reload).not.toHaveBeenCalled();
            });

            it('without the op a refused write is only a failed save', async () => {
                await withRecords();
                failPut(quota());
                expect(await outcome(put(81))).not.toBe('saved');
                expect(await outcome(put(82))).toBe('saved');
                expect(reload).not.toHaveBeenCalled();
            });

            it('three restarts in a row: cannot be opened, the store not touched, the message still owed; Try again restarts', async () => {
                const { db } = await running();
                shell.restarts = 2;
                forceCloseDatabase(db);
                await vi.waitFor(() => expect(restarts()).toHaveLength(1));
                await closePage();
                dropCachedDb(); // a new process has none
                shell.call.mockClear();
                const opens = countOpens();
                const before = opens();
                await bootRestarted();
                expect(shell.restarts).toBe(3);
                await expectHeld('unreadable');
                expect(opens() - before).toBe(0);
                expect(notes()).toBe(0);
                expect(noted()).toBe(0);
                expect([...held().querySelectorAll('.wg-facts li')].map((li) => li.textContent)[0])
                    .toBe('Your phone may be fullFree up some space first, for example by deleting videos.');
                press('Try again');
                await vi.waitFor(() => expect(restarts()).toEqual([{ fresh: true }]));
                await pause(800);
                expect(opens() - before).toBe(0);
                expect(reload).not.toHaveBeenCalled();
                expect(held().querySelector('button').textContent).toBe('Trying…');
                await bootRestarted();
                expect(verdict).toBe('start');
                expect(notes()).toBe(1);
                expect(shell.note).toBe(false);
            });

            it('Try again refused by the shell: tries as before', async () => {
                canRestart();
                await withRecords();
                shell.restarts = 3;
                await boot();
                await vi.waitFor(() => expect(held()).not.toBeNull());
                shell.on['app.restart'] = () => { throw new Error('forbidden'); };
                shell.restarts = 0;
                press('Try again');
                await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 2000 });
                expect(env.window.document.body.inert).toBe(false);
            });

            it('the message stays owed behind the lock, and a loss drops it', async () => {
                canRestart();
                await withRecords();
                shell.note = true;
                shell.locked = true;
                await boot();
                expect(verdict).toBe('locked');
                shell.locked = false;
                expect(shell.note).toBe(true);
                await loseDatabase();
                await boot();
                expect(verdict).toBe('lost');
                expect(notes()).toBe(0);
                expect(shell.note).toBe(false);
            });

            it('a restore the full phone refuses on the loss screen: a restart, not a second try; the screen again', async () => {
                canRestart();
                await withRecords();
                await loseDatabase();
                await boot();
                await vi.waitFor(() => expect(held()).not.toBeNull());
                expect(held().textContent).toContain('If your phone is nearly full, free up some space first, but keep that file.');
                await handle();
                shell.call.mockClear();
                const opens = countOpens();
                failPut(quota());
                const input = held().querySelector('input[type=file]');
                Object.defineProperty(input, 'files', { configurable: true, value: [new env.window.File([JSON.stringify(VAULT_FIXTURE)], 'b.json')] });
                input.dispatchEvent(new env.window.Event('change'));
                await expectRestart(opens, { full: true });
                expect(held().querySelector('[role=alert]')).toBeNull();
                await bootRestarted();
                await expectHeld('lost');
            });

            it('a restore in Settings the full phone refuses: a restart, the old records are all there', async () => {
                const { opens } = await running();
                const before = (await rows()).map((r) => r.recordId).sort();
                failPut(quota());
                env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE)).catch(() => {});
                await expectRestart(opens, { full: true });
                await bootRestarted();
                expect(verdict).toBe('start');
                expect(notes()).toBe(1);
                expect((await rows()).map((r) => r.recordId).sort()).toEqual(before);
            });

            it('the connection closes under the screen that says it cannot be opened: no restart by itself, nothing opened', async () => {
                canRestart();
                await withRecords();
                session.set('wg-store-gone-reloads', JSON.stringify([Date.now(), Date.now(), Date.now()]));
                await boot();
                expect(verdict).toBe('unreadable');
                const db = await handle();
                const opens = countOpens();
                forceCloseDatabase(db);
                await pause(50);
                expect(restarts()).toEqual([]);
                expect(opens()).toBe(0);
                expect(() => indexedDB.open('medtracker-cloud')).toThrow('restarting');
            });

            // The import is in, only the conversion after it did not fit: whoever
            // reloads after importAll would open the store before the restart.
            it('a restore whose conversion is refused: the restart, and no answer to reload on', async () => {
                canRestart();
                await withRecords();
                const spied = globalThis.IDBObjectStore.prototype.put; // beforeEach's
                const real = spied.getMockImplementation();
                let refused = 0;
                spied.mockImplementation(function some(row, ...rest) {
                    if (refused || !String(row?.recordId).startsWith('sleep-hk-')) return real.call(this, row, ...rest);
                    refused += 1;
                    failPut(quota());
                    return this.put(row, ...rest);
                });
                const opens = countOpens();
                let answered = false;
                env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE)).then(() => { answered = true; }, () => { answered = true; });
                await vi.waitFor(() => expect(restarts()).toEqual([{ full: true }]), { timeout: 5_000 });
                await pause(200);
                expect(refused).toBe(1);
                expect(answered).toBe(false);
                expect(opens()).toBe(0);
            });

            // W11: an import the full phone refuses must not start again by itself.
            it.each([
                ['not copied: said, and the copy is cleared', false, 1],
                ['copied already, only the clear was lost: cleared without a word', true, 0],
            ])('records from an account, first start after a restart, %s', async (_, copied, alerts) => {
                const { pickupLeaveStash } = await policy();
                canRestart();
                await withRecords();
                if (copied) await env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE));
                shell.restarts = 1;
                await boot();
                shell.on['leave.take'] = () => ({ vault: JSON.stringify(VAULT_FIXTURE) });
                const seen = new Map();
                const restoreVault = vi.fn(async () => ({ imported: true }));
                const pageWin = {
                    LocalNotifications: env.window.LocalNotifications, nativeHas: async () => true, safeAlert: vi.fn(async () => {}),
                    sessionStorage: { getItem: (k) => seen.get(k) ?? null, setItem: (k, v) => seen.set(k, v) },
                    SettingsImportExport: { restoreVault },
                };
                shell.calls.length = 0;
                await pickupLeaveStash({ win: pageWin });
                expect(restoreVault).not.toHaveBeenCalled();
                expect(pageWin.safeAlert).toHaveBeenCalledTimes(alerts);
                expect(shell.calls.filter((c) => c === 'leave.clear')).toHaveLength(1);
                // An account left later in the same process is copied as ever.
                await pickupLeaveStash({ win: pageWin });
                expect(restoreVault).toHaveBeenCalledTimes(1);
            });

            it.each([[10 * 60_000, null], [2 * 3_600_000, 'kept']])('a backup date %i ms old at a start that owes the message', async (age, kept) => {
                canRestart();
                await withRecords();
                const { showReloadNoteOnce } = await policy();
                shell.note = true;
                await boot();
                shell.note = true;
                const { checkLocalStore } = await import('../../../cloud/js/local-state.js');
                const { window } = env;
                const at = String(Date.now() - age);
                window.localStorage.setItem('wg.backup.last', at);
                await checkLocalStore(window.LocalNotifications.__native, window);
                showReloadNoteOnce('unreadable', { win: window });
                expect(window.localStorage.getItem('wg.backup.last')).toBe(kept && at);
            });

            // The app's own log on a full phone (bd med-4kmt.14.5).
            describe('with the app\'s own log', () => {
                const OLD = 'wg-log-older-than-restore';
                const BEHIND = 'wg-log-behind';
                const missing = async () => (await env.window.CloudVault.recordsBack()).behind; // "some may be missing or old"
                const DL13 = 'Your records aren’t back yet';
                const comes = (heading) => vi.waitFor(() => expect(held()?.querySelector('h1').textContent).toBe(heading), { timeout: 3000 });
                const weights = async () => (await env.window.apiCall('/api/weight?days=0&limit=10')).map((r) => r.weight);
                function reads() {
                    const { log } = appLog;
                    const real = log.answer;
                    let count = 0;
                    log.answer = (asked, args) => { if (asked === 'log.read') count += 1; return real(asked, args); };
                    return () => count;
                }
                async function lose() { // the log stays
                    await closePage();
                    dropCachedDb();
                    await deleteDb({ before: true });
                }
                async function tryAgainBringsBack() {
                    press('Try again');
                    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 5000 });
                    await boot();
                    expect(verdict).toBe('start');
                    expect(await weights()).toEqual([80]);
                }
                // The first write `match` accepts is refused for lack of room.
                function refuseFirst(method, match) {
                    const spied = globalThis.IDBObjectStore.prototype[method];
                    const real = spied.getMockImplementation();
                    let refused = 0;
                    spied.mockImplementation(function some(...args) {
                        if (refused || !match(this, args)) return real.apply(this, args);
                        refused += 1;
                        queueMicrotask(() => {
                            this.transaction.onerror({ target: { error: quota() } });
                            Object.defineProperty(this.transaction, 'error', { value: quota() });
                            this.transaction.abort();
                        });
                        return {};
                    });
                    return () => refused;
                }

                // bd med-4kmt.22: behind a refused commit the engine writes its own
                // clean-up, and the next start deletes the database.
                it('a refused save, and the database deleted at the next start: every confirmed save comes back by a tap, the refused one was never confirmed', async () => {
                    const { opens } = await running();
                    failPut(quota());
                    expect(await outcome(put(81))).not.toBe('saved');
                    await expectRestart(opens, { full: true });
                    await lose();
                    const read = reads();
                    await bootRestarted();
                    await expectHeld('lost');
                    await comes(DL13);
                    expect(read()).toBe(0); // rule B1b
                    expect(held().textContent).toContain('free up some space on it');
                    await tryAgainBringsBack();
                    expect(await missing()).toBe(true); // nothing is, but the app can't know
                });

                it('killed instead of restarted, or opened again before the tap: the note says it all the same', async () => {
                    const { opens } = await running();
                    failPut(quota());
                    await outcome(put(81));
                    await expectRestart(opens, { full: true });
                    await lose();
                    shell.next = 0; // the person opened the app
                    await bootRestarted();
                    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 5000 });
                    await boot();
                    expect(await weights()).toEqual([80]);
                    expect(await missing()).toBe(true);
                });

                it('no restart, only the log refused a save: the next start remembers; once the log has every row it forgets', async () => {
                    await withRecords();
                    const { log } = appLog;
                    const real = log.answer;
                    log.answer = (op, args) => { if (op === 'log.append') throw new Error('write failed'); return real(op, args); };
                    expect(await outcome(put(81))).toBe('saved');
                    await vi.waitFor(() => expect(env.window.localStorage.getItem(BEHIND)).toBe('1'));
                    log.answer = real;
                    await boot({ [BEHIND]: '1' }); // sends it
                    await vi.waitFor(() => expect(env.window.localStorage.getItem(BEHIND)).toBeNull());
                    await lose();
                    await boot({ [BEHIND]: '1' }); // as if the loss had come before that
                    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 5000 });
                    await boot();
                    expect(await missing()).toBe(true);
                });

                // Limit L16: the log lies on the same full phone. The app says that
                // something can be missing, not what.
                it('the full phone took a save into the store but not into the log, then deleted the store: that save is missing, and the note says so', async () => {
                    const { opens } = await running();
                    const { log } = appLog;
                    const real = log.answer;
                    log.answer = (op, args) => { if (op === 'log.append') throw new Error('write failed'); return real(op, args); };
                    expect(await outcome(put(81))).toBe('saved');
                    await pause(50);
                    failPut(quota());
                    expect(await outcome(put(82))).not.toBe('saved');
                    await expectRestart(opens, { full: true });
                    log.answer = real;
                    await lose();
                    await bootRestarted();
                    await comes(DL13);
                    await tryAgainBringsBack(); // 80 alone
                    expect(await missing()).toBe(true);
                });

                it('a rebuild the full phone refuses: one restart, then DL13 and no second one by itself', async () => {
                    canRestart();
                    await withRecords();
                    await lose();
                    shell.call.mockClear();
                    const opens = countOpens();
                    const refused = refuseFirst('put', () => true); // a held start writes nothing before it
                    await boot();
                    await vi.waitFor(() => expect(restarts()).toEqual([{ full: true }]));
                    await pause(800);
                    expect(restarts()).toHaveLength(1);
                    expect(refused()).toBe(1);
                    expect(opens()).toBe(1); // the start's own
                    expect(reload).not.toHaveBeenCalled();
                    expect(held().querySelector('h1').textContent).toBe('Bringing your records back');
                    await closePage();
                    shell.call.mockClear();
                    dropCachedDb();
                    await bootRestarted();
                    await expectHeld('lost');
                    await comes(DL13);
                    expect(restarts()).toEqual([]);
                    expect(await rows()).toEqual([]);
                    await tryAgainBringsBack();
                });

                it('a rebuild that throws on a phone with room: DL13, no restart', async () => {
                    canRestart();
                    await withRecords();
                    await lose();
                    shell.call.mockClear();
                    globalThis.IDBObjectStore.prototype.put.mockImplementationOnce(() => { throw new DOMException('no', 'DataError'); });
                    await boot();
                    await comes(DL13);
                    expect(restarts()).toEqual([]);
                    expect(reload).not.toHaveBeenCalled();
                    expect(await rows()).toEqual([]);
                    await tryAgainBringsBack();
                });

                // Rule B12b along the real way: the page is stopped before it could
                // take the mark back itself.
                it('a restore in Settings the full phone refuses: the next start takes the mark back, and a later loss brings the records back', async () => {
                    const { opens } = await running();
                    failPut(quota());
                    env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE), { win: env.window }).catch(() => {});
                    await expectRestart(opens, { full: true });
                    const mark = env.window.localStorage.getItem(OLD);
                    expect(mark).toBeTruthy();
                    await bootRestarted({ [OLD]: mark });
                    expect(verdict).toBe('start');
                    await vi.waitFor(() => expect(env.window.localStorage.getItem(OLD)).toBeNull());
                    await lose();
                    await boot();
                    await comes(DL13);
                    await tryAgainBringsBack();
                });

                it('the confirmation of a sent row is refused: a restart, nothing opened; the next start sends it again', async () => {
                    const { opens } = await running();
                    const refused = refuseFirst('delete', (store, [key]) => store.name === 'device' && Array.isArray(key));
                    expect(await outcome(put(81))).toBe('saved');
                    await expectRestart(opens, { full: true });
                    expect(refused()).toBe(1);
                    await bootRestarted();
                    expect(verdict).toBe('start');
                    await appLog.sent();
                });

                it('the new log after a restore cannot be begun: a restart, and no answer to reload on; the next start begins it', async () => {
                    const { opens } = await running();
                    const refused = refuseFirst('put', (store, [, key]) => key === 'logGen' && store.transaction.objectStoreNames.length === 1);
                    let answered = false;
                    env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE), { win: env.window }).then(() => { answered = true; }, () => { answered = true; });
                    await expectRestart(opens, { full: true });
                    expect(refused()).toBe(1);
                    expect(answered).toBe(false);
                    const mark = env.window.localStorage.getItem(OLD);
                    expect(mark).toBeTruthy();
                    await bootRestarted({ [OLD]: mark });
                    expect(verdict).toBe('start');
                    await appLog.sent();
                    expect(env.window.localStorage.getItem(OLD)).toBeNull();
                });
            });

            it('an erase is never answered with a restart', async () => {
                const { db } = await running();
                const { beginErase } = await import('../../../cloud/js/local-state.js');
                await beginErase();
                forceCloseDatabase(db);
                await pause(50);
                expect(restarts()).toEqual([]);
            });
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
            // The reload message (bd med-4kmt.18) waits for the unlocked app.
            const notes = () => env.window.document.querySelectorAll('#store-reload-banner').length;
            await boot();
            await expectWaiting();
            expect(notes()).toBe(0);
            await unlock();
            await boot();
            expect(verdict).toBe('start');
            expect(notes()).toBe(1);
            expect(shell.state).toBe('has-data');
            expect(await env.window.apiCall('/api/weight?days=0&limit=10')).toHaveLength(1);
            await boot();
            expect(notes()).toBe(0);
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

        it('a shell slower than 5 s after the unlock: one reload, at its first answer', async () => {
            await withRecords();
            shell.locked = true;
            await boot();
            shell.locked = false;
            shell.on['shell.ops'] = () => new Promise((resolve) => { setTimeout(() => resolve(shell.ops), 5500); });
            setVisible(true);
            await wait(5300);
            expect(reload).not.toHaveBeenCalled();
            await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 2000 });
            await wait(5500);
            expect(reload).toHaveBeenCalledTimes(1);
        }, 20000);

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
            await appLog.sent(); // as in withRecords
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

    // The start gave up after 5 s and runs the app; the answer comes then.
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

        // P3-6: the state is unknown at an empty start, a restore from Settings
        // lands, and its has-data is stored but not answered in time.
        it('has-data that a restore in this page stored: goes on', async () => {
            const answer = await bootLate('none');
            shell.on['local.state'] = (args) => { shell.state = args.set; return new Promise(() => {}); };
            await env.window.CloudVault.importAll(JSON.stringify(VAULT_FIXTURE));
            expect(shell.state).toBe('has-data');
            answer();
            await new Promise((done) => { setTimeout(done, 100); });
            expect(reload).not.toHaveBeenCalled();
            expect(shell.state).toBe('has-data');
        }, 20000);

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
        }, 20000);

        it('a shell this slow at every start: the next one waits longer and is held', async () => {
            const answer = await bootLate('lost');
            answer();
            await vi.waitFor(() => expect(reload).toHaveBeenCalled());
            shell.on['local.state'] = () => new Promise((resolve) => { setTimeout(() => resolve(undefined), 5500); });
            await boot();
            await expectHeld('lost');
        }, 20000);
    });

    // The table in local-state.js, cell by cell. verdict: the start check's.
    // then: 'runs' = the app goes on, no reload; 'lost' = it refuses, reloads
    // once and the next start is held; 'waits' = it refuses and reloads after
    // the unlock.
    describe('every answer of the shell, in time and late', () => {
        it.each([
            // answer, when, store, verdict, then, state afterwards (the shell's was the answer, else has-data)
            ['none', 'in time', 'empty', 'start', 'runs', 'none'],
            ['none', 'in time', 'records', 'start', 'runs', 'has-data'],
            ['has-data', 'in time', 'empty', 'lost', 'held', 'lost'],
            ['has-data', 'in time', 'records', 'start', 'runs', 'has-data'],
            ['lost', 'in time', 'empty', 'lost', 'held', 'lost'],
            ['lost', 'in time', 'records', 'lost', 'held', 'lost'],
            ['locked', 'in time', 'empty', 'locked', 'waits', 'has-data'],
            ['locked', 'in time', 'records', 'locked', 'waits', 'has-data'],
            ['error', 'in time', 'empty', 'start', 'runs', 'has-data'],
            ['error', 'in time', 'records', 'start', 'runs', 'has-data'],
            ['none', 'late', 'empty', 'start', 'runs', 'none'],
            ['none', 'late', 'records', 'start', 'runs', 'none'],
            ['has-data', 'late', 'empty', 'start', 'lost', 'lost'],
            ['has-data', 'late', 'records', 'start', 'runs', 'has-data'],
            ['lost', 'late', 'empty', 'start', 'lost', 'lost'],
            ['lost', 'late', 'records', 'start', 'lost', 'lost'],
            ['locked', 'late', 'empty', 'start', 'waits', 'has-data'],
            ['locked', 'late', 'records', 'start', 'waits', 'has-data'],
            ['error', 'late', 'empty', 'start', 'runs', 'has-data'],
            ['error', 'late', 'records', 'start', 'runs', 'has-data'],
            ['nothing', 'late', 'empty', 'start', 'runs', 'has-data'],
            ['nothing', 'late', 'records', 'start', 'runs', 'has-data'],
        ])('%s, %s, store %s: %s, %s', async (answer, when, store, expected, then, after) => {
            await withRecords();
            if (store === 'empty') await loseDatabase(); else await closePage();
            const isState = ['none', 'has-data', 'lost'].includes(answer);
            shell.state = isState ? answer : 'has-data';
            let send;
            const wait = when === 'late' ? new Promise((resolve) => { send = resolve; }) : Promise.resolve();
            let first = true;
            shell.on['local.state'] = async () => {
                if (!first) return undefined;
                first = false;
                if (answer === 'nothing') return new Promise(() => {});
                await wait;
                if (!isState) throw new Error(answer === 'locked' ? 'locked' : 'unsupported');
                return { state: answer };
            };
            if (when === 'in time') shell.locked = answer === 'locked';
            await boot();
            expect(verdict).toBe(expected);
            if (when === 'late') {
                shell.locked = answer === 'locked';
                send();
                await new Promise((done) => { setTimeout(done, 100); });
            }
            const write = () => localRecordsPort().put('settings', { recordId: 'after', clientTs: 1 }).then(() => 'saved', (e) => e.name);
            if (then === 'held') await expectHeld('lost');
            if (then === 'runs') {
                expect(await write()).toBe('saved');
                expect(reload).not.toHaveBeenCalled();
            }
            if (then === 'lost') {
                expect(await write()).toBe('LocalStoreGoneError');
                await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
                await boot();
                await expectHeld('lost');
            }
            if (then === 'waits') {
                if (when === 'late') expect(await write()).toBe('LocalStoreGoneError');
                const rowsThen = (await rawRows()).length;
                await new Promise((done) => { setTimeout(done, 5500); });
                expect(reload).not.toHaveBeenCalled();
                shell.locked = false;
                delete shell.on['local.state'];
                env.window.document.dispatchEvent(new env.window.Event('visibilitychange'));
                await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 6000 });
                expect((await rawRows()).length).toBe(rowsThen);
                expect(shell.state).toBe('has-data');
            }
            expect(shell.state).toBe(after);
            // The start after it, with a shell that answers. The one that ran
            // left its ledger cut and the settings row above: not the data.
            if (shell.state !== 'has-data') return;
            delete shell.on['local.state'];
            if (then === 'runs') await appLog.sent(); // as in withRecords
            await boot();
            if (store === 'empty') await expectHeld('lost');
            else expect(verdict).toBe('start');
        }, 30000);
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
        await closePage();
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

    // Under `lost` it may hold a finished restore (S12): "gone" would be a guess.
    it('the store cannot be opened (state lost, over a finished restore): cannot be opened, not gone; it works again later', async () => {
        await withRecords();
        await loseDatabase();
        await boot();
        shell.on['local.state'] = (args) => { if (args) throw new Error('write failed'); };
        const { restoreLost } = await policy();
        await restoreLost(JSON.stringify(VAULT_FIXTURE), { win: { localStorage: env.window.localStorage, location: { reload() {} } } });
        delete shell.on['local.state'];
        await reopenStore();
        const failed = failOpens(2);
        await boot();
        expect(failed()).toBe(2);
        await expectHeld('unreadable');
        expect(sets()).toEqual([]);
        expect(shell.state).toBe('lost');
        await boot();
        expect(verdict).toBe('start');
        expect(await env.window.apiCall('/api/weight?days=0&limit=1000')).toHaveLength(VAULT_FIXTURE.data.weight.logs.length);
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

        it('answers never: normal start after 5 s', async () => {
            await withRecords();
            const { STATE_ANSWER_MS } = await import('../../../cloud/js/local-state.js');
            expect(STATE_ANSWER_MS).toBe(5000);
            shell.on['local.state'] = () => new Promise(() => {});
            const from = Date.now();
            await boot();
            expect(verdict).toBe('start');
            expect(Date.now() - from).toBeGreaterThanOrEqual(4900);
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
