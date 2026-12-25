import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';
import { device, failRecordPut, fixtureAccount, syncServer, uploadStore } from './helpers/two-devices.js';
import * as realVault from '../../../domain/vault.js';
import { loadFrontendEnv } from '../../../static/js/tests/helpers/frontend-harness.js';
import { allowConsoleNoise } from '../../../static/js/tests/helpers/setup.js';
import { reloadProviderDocument } from '../update-check.js';
import { invalidateAndRefresh, evictTags, allRecordTags, notifyRecordsChanged, ORIGIN_UI } from '../sync.js';

// cloud-boot.js is a self-executing classic script (not an ES module) that
// assigns window.MedTrackerCloudReady and issues dynamic import('/js/*.js')
// against absolute URLs — neither loadable as-is under environment:'node'. So
// we run the REAL file body (no reimplementation) against a fake window/location
// with the dynamic imports rewritten to a test-injected resolver. This pins the
// med-eas.16 fix: only the warm-unlock decision may redirect to /unlock; a
// post-unlock boot failure must NOT (or / <-> /unlock loops forever).
const SRC = readFileSync(
  fileURLToPath(new URL('../cloud-boot.js', import.meta.url)),
  'utf8',
).replace(/\bimport\(/g, '__imp(');

async function runBoot({ hash = '', modules, setupWindow, console = { error() {}, warn() {} } }) {
  // A page's document and CustomEvent are of one realm.
  if (globalThis.document?.defaultView) vi.stubGlobal('CustomEvent', document.defaultView.CustomEvent);
  const location = { hash, href: '' };
  const window = {};
  if (setupWindow) setupWindow(window);
  const __imp = (spec) => {
    const key = spec.replace('/js/', '');
    if (!(key in modules)) throw new Error(`unexpected import(${spec})`);
    const mod = modules[key];
    return typeof mod === 'function' ? mod() : Promise.resolve(mod);
  };
  // eslint-disable-next-line no-new-func
  const fn = new Function('window', 'location', 'console', 'URLSearchParams', '__imp', SRC);
  fn(window, location, console, URLSearchParams, __imp);
  await window.MedTrackerCloudReady;
  return { location, window };
}

describe('cloud-boot warm-unlock redirect gate (med-eas.16)', () => {
  it('captures exact document origins before async unlock, not later DOM or settings state', async () => {
    const dom = new JSDOM('<head><meta name="medtracker-connect-origins" content=\'["https://a.example"]\'></head>');
    let unlock;
    let captured;
    const replaceState = vi.fn();
    const warming = new Promise((resolve) => { unlock = resolve; });
    const running = runBoot({
      setupWindow(win) {
        win.document = dom.window.document;
        win.location = { origin: 'https://account.example', href: 'https://account.example/?__wg_provider_reload=1&keep=1', search: '?__wg_provider_reload=1&keep=1' };
        win.history = { state: null, replaceState };
      },
      modules: {
        'unlock.js': { warmUnlock: () => warming },
        'apishim.js': { installApiShim: (_ctx, options) => { captured = options.documentPolicy; return () => Promise.resolve(null); } },
        'sync.js': { pullOnOpen: () => new Promise(() => {}) },
      },
    });
    dom.window.document.querySelector('meta').content = '["https://b.example"]';
    unlock({ accountId: 'fixture-account', kData: {}, kMac: {} });
    await running;
    expect(captured).toEqual({ origins: '["https://a.example"]', origin: 'https://account.example' });
    expect(Object.isFrozen(captured)).toBe(true);
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, '', 'https://account.example/?keep=1');
    dom.window.close();
  });

  it('redirects to /unlock when there is no cached LDK record (warmUnlock -> null)', async () => {
    const { location } = await runBoot({
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    expect(location.href).toBe('/unlock');
  });

  it('does NOT redirect to /unlock when the vault is unlocked but a post-unlock boot step throws', async () => {
    // Valid LDK -> ctx resolves; but the downstream sync import fails. Pre-fix,
    // the single catch sent us to /unlock, which bounces straight back to / on
    // the still-valid record -> endless loop. Post-fix: log and boot degraded.
    const { location } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => {} },
        'sync.js': () => Promise.reject(new Error('sync module failed to load')),
      },
    });
    expect(location.href).toBe('');
  });

  it('does NOT redirect to /unlock when pullOnOpen rejects after a successful unlock', async () => {
    const { location } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => {} },
        'sync.js': { pullOnOpen: async () => { throw new Error('pull failed'); } },
      },
    });
    expect(location.href).toBe('');
  });

  it('resolves MedTrackerCloudReady and mounts even when a sync fetch NEVER resolves (med-gvk.2)', async () => {
    // The headline: on a degraded network (captive portal / hung TCP) pullOnOpen's
    // bare fetch used to hang forever, so — because it was awaited on the boot
    // critical path — MedTrackerCloudReady never resolved and app.js painted cache
    // but never mounted. The pull is now detached: boot resolves once the LOCAL
    // state (unlock + API shim) is ready. runBoot awaits MedTrackerCloudReady, so
    // if this regressed the test would hang and time out.
    let shimInstalled = false;
    const { location } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => { shimInstalled = true; return () => Promise.resolve(null); } },
        // A half-open sync: pullOnOpen never settles. Nothing after it in the
        // background block runs, so no other module import is needed.
        'sync.js': { pullOnOpen: () => new Promise(() => {}) },
      },
    });
    expect(shimInstalled).toBe(true); // local state was installed → the UI can mount
    expect(location.href).toBe('');   // and boot did NOT bounce to /unlock
  });

  it('installs the apiCallDirect shim wrapper when window.apiCallDirect is NON-configurable (med-1iv)', async () => {
    // core/api.js declares `apiCallDirect` as a top-level function, so
    // window.apiCallDirect is a non-configurable (but writable) global. The old
    // accessor form (Object.defineProperty) threw "Cannot redefine property"
    // there, aborting the whole post-unlock boot — so workout reads
    // (groups/next-card/stats/today, which call window.apiCallDirect directly)
    // escaped to the network → 404. Reproduce that exact property shape and pin
    // that boot completes AND the wrapper routes /api/* to the shim.
    const realCalls = [];
    const setupWindow = (window) => {
      // Non-configurable + writable, exactly like a classic-script top-level
      // `function apiCallDirect(){}` global.
      Object.defineProperty(window, 'apiCallDirect', {
        value: (endpoint) => { realCalls.push(endpoint); return Promise.resolve('real'); },
        writable: true,
        configurable: false,
        enumerable: true,
      });
    };
    const shimCalls = [];
    const shimCall = (endpoint) => { shimCalls.push(endpoint); return Promise.resolve([]); };
    // pullOnOpen runs AFTER the wrapper install; if the install threw (the bug),
    // this spy would never be called — so it also guards "boot didn't abort".
    let pullOnOpenCalled = false;
    let autoDrainStarted = false;
    const { window } = await runBoot({
      setupWindow,
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => shimCall },
        'sync.js': {
          pullOnOpen: async () => { pullOnOpenCalled = true; },
          startReconnectAutoDrain: () => { autoDrainStarted = true; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });

    // Boot ran past the wrapper install (pre-fix it threw here and aborted).
    expect(pullOnOpenCalled).toBe(true);
    // med-deq.2: the reconnect listeners are wired unconditionally on boot.
    expect(autoDrainStarted).toBe(true);
    // A workout read now routes to the shim, not the network...
    await window.apiCallDirect('/api/workout/groups');
    expect(shimCalls).toContain('/api/workout/groups');
    // ...and non-/api/ still falls through to the real fn.
    await window.apiCallDirect('/not-api/thing');
    expect(realCalls).toContain('/not-api/thing');
  });

  it('wires the auth-expired surface into the reconnect auto-drain (med-deq.2 mid-session expiry)', async () => {
    // The boot-time banner check alone misses the common case: a non-sliding
    // 30-day session expiring under a long-lived PWA tab. The same surface
    // function must be handed to startReconnectAutoDrain so a 401'd drain
    // re-runs it (the banner id dedupes repeat mounts).
    let statusChecks = 0;
    let drainOpts;
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
        'sync.js': {
          pullOnOpen: async () => {},
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => { statusChecks++; return { authExpired: false }; },
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    expect(typeof drainOpts?.onAuthExpired).toBe('function');
    // med-wi09.5: the update-required surface is wired the same way.
    expect(typeof drainOpts?.onUpdateRequired).toBe('function');
    expect(statusChecks).toBe(2); // both boot-time checks ran
    await drainOpts.onAuthExpired(); // a 401'd drain re-checks status and (if expired) mounts the banner
    expect(statusChecks).toBe(3);
    await drainOpts.onUpdateRequired(); // a 426'd push re-checks status and (if gated) mounts the banner
    expect(statusChecks).toBe(4);
  });

  // bd med-ejgf: the shim withholds W1 until the mirror has caught up, so the
  // boot re-asks /api/bootstrap after the boot pull and after each drain —
  // once caught up, exactly once.
  it('re-asks first run once the mirror has caught up, on the boot pull or a later drain', async () => {
    for (const caughtAtBoot of [true, false]) {
      let caughtUp = caughtAtBoot;
      let drainOpts;
      const asked = [];
      const mounted = [];
      await runBoot({
        setupWindow: (w) => { w.AuthBootstrap = { mountFirstRun: (needs) => mounted.push(needs) }; },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': {
            installApiShim: () => async (endpoint, method) => {
              asked.push(`${method} ${endpoint}`);
              return endpoint === '/api/bootstrap' ? { needs_first_run: true } : null;
            },
          },
          'sync.js': {
            pullOnOpen: async () => {},
            hasCaughtUp: async () => caughtUp,
            startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
            getSyncStatus: async () => ({ authExpired: false }),
          },
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(mounted).toEqual(caughtAtBoot ? [true] : []);
      caughtUp = true;
      await drainOpts.onSettled();
      await drainOpts.onSettled();
      await new Promise((r) => setTimeout(r, 0));
      expect(mounted).toEqual([true]);
      expect(asked.filter((a) => a === 'GET /api/bootstrap')).toHaveLength(1);
    }
  });

  // bd med-0xad.4: the legacy sleep/stress conversion writes at now(), so it
  // never runs on a mirror no pull of this page load brought to the tail.
  it('converts legacy sleep only after a pull in this page load reached the tail, once', async () => {
    let pulled = false;
    let drainOpts;
    let runs = 0;
    const shimCall = async () => null;
    shimCall.unifyLegacy = async () => { runs++; };
    shimCall.repairHistory = async () => 0;
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => shimCall },
        'sync.js': {
          pullOnOpen: async () => {}, // offline: returns without reaching the tail
          pulledThisSession: () => pulled,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(0); // offline boot: no writes
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(0); // a drain that still did not reach the tail
    pulled = true;
    await drainOpts.onSettled();
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(1);
  });

  // bd med-inf4.5: notification presses held queued for want of a fresh pull
  // (offline) are replayed by a recompute after the next drain that reached
  // the tail, e.g. reconnecting with the page open; never otherwise.
  it('replays held notification presses after a tail pull, only when the last drain held them', async () => {
    let drainOpts;
    let held = false;
    let recomputes = 0;
    await runBoot({
      // LocalNotifications as the shell impl exposes it (web/static/js/native/local-notifications.js);
      // isSupported false keeps the boot's own resume wiring out of this test.
      setupWindow(win) { win.LocalNotifications = { isSupported: () => false }; },
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => async () => null },
        'sync.js': {
          pullOnOpen: async () => {},
          pulledThisSession: () => false,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'notification-actions.js': { heldForPull: () => held },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => { recomputes++; } },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    const flush = () => new Promise((r) => setTimeout(r, 0));
    await flush();
    const base = recomputes; // the boot's own recompute
    await drainOpts.onSettled({ resumed: false, arrived: false, failed: null, tail: true });
    await flush();
    expect(recomputes).toBe(base); // nothing held
    held = true;
    await drainOpts.onSettled({ resumed: false, arrived: false, failed: 'offline', tail: false });
    await flush();
    expect(recomputes).toBe(base); // still offline
    await drainOpts.onSettled({ resumed: false, arrived: false, failed: null, tail: true });
    await flush();
    expect(recomputes).toBe(base + 1);
  });

  // bd med-inf4.11: a drain that brought records hands them to the reminder
  // recompute (reminders.js gates it to the app shells and debounces it).
  it('hands a drain that brought records or reached the tail, and only that, to the reminder recompute', async () => {
    let drainOpts;
    const seen = [];
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => async () => null },
        'sync.js': {
          pullOnOpen: async () => {},
          pulledThisSession: () => false,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { recomputeOnArrival: (ctx, info) => seen.push([ctx.accountId, info.arrived, info.tail]), recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    const flush = () => new Promise((r) => setTimeout(r, 0));
    await drainOpts.onSettled({ resumed: true, arrived: false, failed: 'offline', tail: false });
    await flush();
    expect(seen).toEqual([]);
    await drainOpts.onSettled({ resumed: false, arrived: true, failed: null, tail: true });
    await flush();
    expect(seen).toEqual([['a', true, true]]);
    // A finished pull that brought nothing: reminders.js runs only if the widget's list waits for it (bd med-3p2h.1).
    await drainOpts.onSettled({ resumed: true, arrived: false, failed: null, tail: true });
    await flush();
    expect(seen.slice(1)).toEqual([['a', false, true]]);
  });

  // bd med-zhrx: a sync that found another clock offset uploads the reminders
  // once more, debounced (sync.js noteServerDate decides when).
  it('schedules one full reminder recompute when a sync finds another clock offset', async () => {
    let drainOpts;
    const scheduled = [];
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => async () => null },
        'sync.js': {
          pullOnOpen: async () => {},
          pulledThisSession: () => false,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: (...args) => scheduled.push(args), recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    const flush = () => new Promise((r) => setTimeout(r, 0));
    await flush();
    const base = scheduled.length;
    drainOpts.onSkewChange();
    await flush();
    expect(scheduled.slice(base)).toEqual([[expect.objectContaining({ accountId: 'a' })]]);
  });

  // bd med-3p2h.4: a phone Take drained while the page is hidden keeps its
  // "not logged" report for the drain this recompute starts.
  // med-w6gx.58: a web page returns through recomputeOnReturn, the same upload
  // with a 10-minute limit. Both upload at the cold open (the waitFor below).
  it.each([
    ['in a shell with local notifications', true, 1, 0],
    ['on the web', false, 0, 1],
  ])('%s, the page becoming visible recomputes; becoming hidden does not', async (_where, shell, full, onReturn) => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
    const doc = dom.window.document;
    let state = 'visible';
    Object.defineProperty(doc, 'visibilityState', { get: () => state, configurable: true });
    vi.stubGlobal('document', doc);
    try {
      const recomputeAndPush = vi.fn(async () => {});
      const recomputeOnReturn = vi.fn(async () => {});
      await runBoot({
        // Mirrors native/local-notifications.js isSupported() / onAction(fn) (:24, :80).
        setupWindow(win) { win.LocalNotifications = { isSupported: () => shell, onAction() {} }; },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => async () => null },
          'sync.js': {
            pullOnOpen: async () => {},
            pulledThisSession: () => false,
            hasCaughtUp: async () => true,
            startReconnectAutoDrain: () => () => {},
            getSyncStatus: async () => ({}),
          },
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush, recomputeOnReturn },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      const turn = async (to) => {
        state = to;
        doc.dispatchEvent(new dom.window.Event('visibilitychange'));
        await new Promise((r) => setTimeout(r, 0));
      };
      await vi.waitFor(() => expect(recomputeAndPush).toHaveBeenCalled());
      recomputeAndPush.mockClear();
      await turn('hidden');
      expect(recomputeAndPush).not.toHaveBeenCalled();
      expect(recomputeOnReturn).not.toHaveBeenCalled();
      await turn('visible');
      expect(recomputeAndPush).toHaveBeenCalledTimes(full);
      expect(recomputeOnReturn).toHaveBeenCalledTimes(onReturn);
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  // bd med-vjxz.1: in the app shells, the first drain to settle after a return
  // to the front logs its outcome as words, never record ids or error text.
  it('logs the resume pull outcome to the shell diagnostic log, words only', async () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
    const doc = dom.window.document;
    let state = 'hidden';
    Object.defineProperty(doc, 'visibilityState', { get: () => state, configurable: true });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { onLine: true });
    try {
      let drainOpts;
      let status = {};
      const lines = [];
      await runBoot({
        setupWindow(win) { win.webkit = { messageHandlers: { wgNative: { postMessage() {} } } }; },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => async () => null },
          'sync.js': {
            pullOnOpen: async () => {},
            pulledThisSession: () => false,
            hasCaughtUp: async () => true,
            startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
            getSyncStatus: async () => status,
          },
          'passkey-diag.js': { diagLine: (l) => lines.push(l) },
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      const flush = () => new Promise((r) => setTimeout(r, 0));
      // sync.js reports each drain itself: only a return's own drain
      // ({ resumed: true }) is logged, with its own arrived / failure class.
      const settle = async (info) => { await drainOpts.onSettled(info); await flush(); };
      await settle({ resumed: false, arrived: true, failed: null }); // not a return's pull: nothing logged
      expect(lines).toEqual([]);
      await settle({ resumed: true, arrived: true, failed: null });
      await settle({ resumed: true, arrived: false, failed: null });
      await settle({ resumed: true, arrived: false, failed: 'SyntaxError' }); // a rejected pull
      status = { offline: false }; // the shared status now is not what that drain saw
      await settle({ resumed: true, arrived: false, failed: 'offline' }); // the drain's own snapshot is logged
      // A return while the device is offline starts no drain: logged at once.
      vi.stubGlobal('navigator', { onLine: false });
      state = 'visible';
      doc.dispatchEvent(new dom.window.Event('visibilitychange'));
      await flush();
      expect(lines).toEqual([
        'sync pull arrived=true',
        'sync pull arrived=false',
        'sync pull failed SyntaxError',
        'sync pull failed offline',
        'sync pull skipped offline',
      ]);
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  // bd med-kk1q.1: the boot eviction of the shim-served tags runs only after a
  // pull in this page load landed; an offline boot keeps the ApiCache rows and
  // evicts after the first drain that lands, once. bd med-sjsa: each eviction
  // then asks the tab to refetch (sync.js invalidateAndRefresh, 'cloud-write'),
  // or Today keeps "—" on the evicted tiles until a tab switch. bd med-0nnf:
  // every record tag (sync.js allRecordTags, from the real RECORD_TAGS map) —
  // a boot whose first snapshot GET failed cached Settings' bundle, Trackers,
  // health, food and notes from the empty mirror, and five tags left those
  // stale until a reload.
  it('evicts every record tag only once a pull lands, on the boot pull or a later drain, then requests a tab refresh', async () => {
    for (const pulledAtBoot of [true, false]) {
      let pulled = pulledAtBoot;
      let drainOpts;
      const evicted = [];
      const shimCall = async () => null;
      shimCall.unifyLegacy = async () => {};
      shimCall.repairHistory = async () => 0;
      shimCall.floorTimeZone = async () => true;
      await runBoot({
        setupWindow: (w) => {
          // Mirrors data-store.js: invalidateTags(tags) evicts the ApiCache rows
          // behind the tags; requestTabRefresh(tags, source) asks the open tab
          // to refetch them (what sync.js invalidateAndRefresh calls).
          w.DataStore = {
            invalidateTags: async (tags) => { evicted.push(['evict', tags]); },
            requestTabRefresh: (tags, source) => { evicted.push(['refresh', tags, source]); },
          };
        },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => shimCall },
          'sync.js': {
            pullOnOpen: async () => {},
            pulledThisSession: () => pulled,
            hasCaughtUp: async () => false,
            startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
            getSyncStatus: async () => ({ authExpired: false }),
            readAllLiveRecords: async () => [],
            invalidateAndRefresh,
            allRecordTags,
          },
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      const tags = allRecordTags();
      expect(tags).toEqual(expect.arrayContaining(['settings', 'feature_settings', 'food_targets', 'trackers', 'health', 'food', 'notes', 'gamification']));
      const once = [['evict', tags], ['refresh', tags, 'cloud-write']];
      await new Promise((r) => setTimeout(r, 0));
      expect(evicted).toEqual(pulledAtBoot ? once : []);
      await drainOpts.onSettled(); // still offline: nothing to evict
      pulled = true;
      await drainOpts.onSettled();
      await drainOpts.onSettled();
      await new Promise((r) => setTimeout(r, 0));
      expect(evicted).toEqual(once);
    }
  });

  // bd med-0nnf: Re-authenticate's drain may pull peer changes, so it evicts
  // every record tag AND asks the tab to refetch, as the boot eviction does —
  // a bare invalidateTags left Today on "—" (the med-sjsa defect).
  it('Re-authenticate evicts every record tag and requests a tab refresh', async () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app-banners"></div></body></html>');
    vi.stubGlobal('document', dom.window.document);
    try {
      const calls = [];
      let authExpired = true;
      const shimCall = async () => null;
      shimCall.unifyLegacy = async () => {};
      shimCall.repairHistory = async () => 0;
      shimCall.floorTimeZone = async () => true;
      await runBoot({
        setupWindow: (w) => {
          // Mirrors data-store.js invalidateTags / requestTabRefresh (see above).
          w.DataStore = {
            invalidateTags: async (tags) => { calls.push(['evict', tags]); },
            requestTabRefresh: (tags, source) => { calls.push(['refresh', tags, source]); },
          };
        },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => shimCall },
          'sync.js': {
            pullOnOpen: async () => {},
            // An expired session: the boot pull never reached the tail.
            pulledThisSession: () => false,
            hasCaughtUp: async () => false,
            startReconnectAutoDrain: () => () => {},
            // sync.js getSyncStatus: authExpired until reauthenticate succeeds.
            getSyncStatus: async () => ({ authExpired }),
            // sync.js reauthenticate: the ceremony, then a drain; resolves the new status.
            reauthenticate: async () => { authExpired = false; return { authExpired: false }; },
            invalidateAndRefresh,
            allRecordTags,
          },
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      const flush = () => new Promise((r) => setTimeout(r, 0));
      for (let i = 0; i < 5 && !dom.window.document.querySelector('#auth-expired-banner button'); i++) await flush();
      expect(calls).toEqual([]); // no pull landed: nothing evicted at boot
      dom.window.document.querySelector('#auth-expired-banner button').click();
      for (let i = 0; i < 5; i++) await flush();
      const tags = allRecordTags();
      expect(calls).toEqual([['evict', tags], ['refresh', tags, 'cloud-write']]);
      expect(dom.window.document.getElementById('auth-expired-banner')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  // bd med-cabs: the med-prk.2 exercise-library backfill runs the domain op,
  // never the UI-origin route — that route's recompute asks for notification
  // permission, and boot must never ask (med-ckm5.4). Only after a pull in
  // this page load reached the tail, once. bd med-czhv: the op is the
  // link-only CAS workout.linkExerciseLibrary, never updateExercise's rewrite.
  it('backfills ref-less plan exercises through domains.workout.linkExerciseLibrary, never the route', async () => {
    let pulled = false;
    let drainOpts;
    const calls = [];
    const shimCall = async (endpoint, method) => { calls.push(`${method} ${String(endpoint).split('?')[0]}`); return null; };
    shimCall.unifyLegacy = vi.fn(async () => {});
    shimCall.repairHistory = async () => 0;
    shimCall.floorTimeZone = async () => false;
    let importPending = false;
    const updateExercise = vi.fn(async () => {});
    const linkExerciseLibrary = vi.fn(async () => 1);
    shimCall.domains = { workout: { updateExercise, linkExerciseLibrary } };
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => shimCall },
        'sync.js': {
          pullOnOpen: async () => {},
          pulledThisSession: () => pulled,
          hasCaughtUp: async () => false,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false, importPending }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
      console: { error() {}, warn() {}, info() {} },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(linkExerciseLibrary).not.toHaveBeenCalled(); // offline boot: no derivation from a stale mirror
    pulled = true;
    importPending = true; // bd med-y5xo: nor from an import the account may never get
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    expect(linkExerciseLibrary).not.toHaveBeenCalled();
    expect(shimCall.unifyLegacy).not.toHaveBeenCalled();
    importPending = false;
    await drainOpts.onSettled();
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    expect(linkExerciseLibrary).toHaveBeenCalledExactlyOnceWith();
    expect(updateExercise).not.toHaveBeenCalled();
    expect(calls).not.toContain('PUT /api/workout/exercises/update');
  });

  // bd med-2cxg: a drain that did not reach the tail may hold a medicine without
  // its history row; the seam asks for the rest itself (mirrorSteady, sync.js).
  it('lets the medicine history be repaired after the boot pull and after each drain that reached the tail', async () => {
    let drainOpts;
    const order = [];
    const shimCall = async () => null;
    shimCall.unifyLegacy = async () => {};
    shimCall.floorTimeZone = async () => true;
    shimCall.repairHistory = async () => { order.push('repair'); return 0; };
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => shimCall },
        'sync.js': {
          pullOnOpen: async () => { order.push('pull'); },
          pulledThisSession: () => true,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['pull', 'repair']);
    await drainOpts.onSettled({ tail: false });
    expect(order).toEqual(['pull', 'repair']);
    await drainOpts.onSettled({ tail: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['pull', 'repair', 'repair']);
  });

  // bd med-wi09.19: the account-zone floor runs from the boot, never from a
  // request; tried after the boot pull and each drain until a pull in this
  // page load has let it run, then never again.
  it('tries the account-zone floor after the boot pull and each drain until a pull this session, once', async () => {
    let pulled = false;
    let drainOpts;
    let tries = 0;
    const shimCall = async () => null;
    shimCall.unifyLegacy = async () => {};
    shimCall.repairHistory = async () => 0;
    shimCall.floorTimeZone = async () => { tries++; return pulled; };
    await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => shimCall },
        'sync.js': {
          pullOnOpen: async () => {},
          pulledThisSession: () => pulled,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(tries).toBe(1); // offline boot: tried, nothing written
    pulled = true;
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    expect(tries).toBe(2);
  });

  // Argus r4 item 7: a drain that settles while the move pickup is pending
  // (canFloor says no) must not end the tries for the session.
  it('still floors once after the move pickup settles when a drain settled while it was pending', async () => {
    let settlePickup;
    const probe = new Promise((r) => { settlePickup = r; });
    let pickupDone = false;
    let drainOpts;
    let wrote = 0;
    const shimCall = async () => null;
    shimCall.unifyLegacy = async () => {};
    shimCall.repairHistory = async () => 0;
    shimCall.floorTimeZone = async () => { if (!pickupDone) return false; wrote++; return true; };
    await runBoot({
      setupWindow: (w) => {
        w.LocalNotifications = { __native: { platform: 'ios', call: async () => null } };
        w.nativeHas = () => probe; // the pickup's move.take probe, held open
      },
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => shimCall },
        'sync.js': {
          pullOnOpen: async () => {},
          pulledThisSession: () => true,
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    drainOpts.onSettled(); // pulled this session, pickup still pending
    await new Promise((r) => setTimeout(r, 0));
    expect(wrote).toBe(0);
    pickupDone = true;
    settlePickup(false); // no stash: the pickup settles without a reload
    await new Promise((r) => setTimeout(r, 0));
    await drainOpts.onSettled();
    await new Promise((r) => setTimeout(r, 0));
    expect(wrote).toBe(1);
  });

  it('a failed first-run re-ask is retried on the next drain', async () => {
    let drainOpts;
    let calls = 0;
    const mounted = [];
    await runBoot({
      setupWindow: (w) => { w.AuthBootstrap = { mountFirstRun: (needs) => mounted.push(needs) }; },
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': {
          installApiShim: () => async (endpoint) => {
            if (endpoint !== '/api/bootstrap') return null;
            calls++;
            if (calls === 1) throw new Error('shim read failed');
            return calls === 2 ? {} : { needs_first_run: true };
          },
        },
        'sync.js': {
          pullOnOpen: async () => {},
          hasCaughtUp: async () => true,
          startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
          getSyncStatus: async () => ({ authExpired: false }),
        },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(mounted).toEqual([]); // boot re-ask threw
    await drainOpts.onSettled(); // no flag in the answer
    expect(mounted).toEqual([]);
    await drainOpts.onSettled();
    await drainOpts.onSettled();
    expect(mounted).toEqual([true]);
    expect(calls).toBe(3);
  });

  // bd med-ggsf: what Today and Backup & import are told about a stopped sync.
  it('syncStopped names only the lasting stop; Try again answers with what stopped it, and sends the reminders on success', async () => {
    const ok = { wedged: false, writeError: null, offline: false, authExpired: false, updateRequired: false, storeFailed: null };
    const full = { ...ok, wedged: true, writeError: { status: 413 } };
    let status = ok;
    let drainOpts;
    const recompute = vi.fn();
    const moved = vi.fn();
    const dom = new JSDOM('<!doctype html><body></body>');
    vi.stubGlobal('document', dom.window.document);
    dom.window.document.addEventListener('sync:status', moved);
    try {
      const { window } = await runBoot({
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
          'sync.js': {
            pullOnOpen: async () => {},
            startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
            getSyncStatus: async () => status,
            retryStoppedSync: async () => status,
            requestDrain: async () => {},
          },
          'reminders.js': { scheduleReminderRecompute: recompute, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      await vi.waitFor(() => expect(moved).toHaveBeenCalled()); // boot
      moved.mockClear();
      drainOpts.onSyncStopped();
      expect(moved).toHaveBeenCalledTimes(1);
      for (const [now, cause] of [
        [ok, null], [full, 'full'], [{ ...full, writeError: { status: 400 } }, 'refused'],
        [{ ...ok, offline: true, writeError: { status: 413 }, snapshotError: { status: 413 } }, null],
        [{ ...full, authExpired: true }, null], [{ ...full, updateRequired: true }, null],
      ]) {
        status = now;
        expect(await window.CloudVault.syncStopped()).toBe(cause);
      }
      status = { ...full, authExpired: true, updateRequired: true };
      expect(await window.CloudVault.syncStopped({ behindStrip: true })).toBe('full');
      // A restore the server refused (bd med-pzc6).
      const restored = { ...ok, importRejected: true, snapshotError: { status: 413 } };
      expect(await window.CloudVault.restoreRefused()).toBeNull(); // only entries were
      for (const [now, answer] of [
        [restored, { paused: false, full: true, merged: false }],
        [{ ...restored, snapshotError: { status: 400 }, importMerged: true }, { paused: false, full: false, merged: true }],
        [{ ...restored, wedged: true, restoreBlocked: true }, { paused: true, full: true, merged: false }],
        [{ ...restored, authExpired: true }, null], [ok, null],
      ]) {
        status = now;
        expect(await window.CloudVault.restoreRefused()).toEqual(answer);
      }
      status = { ...restored, updateRequired: true };
      expect(await window.CloudVault.restoreRefused({ behindStrip: true })).toMatchObject({ full: true });
      for (const [now, answer] of [
        [{ ...restored, importRefusedAgain: true }, 'restore-full'], [{ ...restored, importRefusedAgain: true, snapshotError: { status: 400 } }, 'restore-refused'],
        [{ ...restored, offline: true }, 'offline'], [restored, null],
        [{ ...restored, wedged: true, restoreBlocked: true, importRefusedAgain: true }, null],
      ]) {
        status = now;
        expect(await window.CloudVault.retrySync()).toBe(answer);
      }
      status = ok;
      expect(await window.CloudVault.syncStopped({ behindStrip: true })).toBeNull();
      await new Promise((r) => setTimeout(r, 0));
      recompute.mockClear();
      for (const [now, answer] of [
        [{ ...full, refused: true }, 'full'], [{ ...full, refused: true, writeError: { status: 400 } }, 'refused'], [full, null],
        [{ ...full, offline: true }, 'offline'], [{ ...full, storeFailed: 'QuotaExceededError' }, 'device-full'],
        [{ ...full, authExpired: true }, null],
      ]) {
        status = now;
        expect(await window.CloudVault.retrySync()).toBe(answer);
      }
      await new Promise((r) => setTimeout(r, 0));
      expect(recompute).not.toHaveBeenCalled();
      for (const [now, answer] of [
        [{ ...ok, importLanded: true }, 'restored'], [{ ...full, importLanded: true }, 'restored'],
        [{ ...full, refused: true, importLanded: true }, 'full'], [{ ...restored, importLanded: true }, null],
      ]) {
        status = now;
        expect(await window.CloudVault.retrySync()).toBe(answer);
      }
      await new Promise((r) => setTimeout(r, 0));
      recompute.mockClear();
      status = ok;
      expect(await window.CloudVault.retrySync()).toBeNull();
      await vi.waitFor(() => expect(recompute).toHaveBeenCalledTimes(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a 426-gated sync mounts the "Update required" banner whose Reload loads the current build (med-wi09.5)', async () => {
    const dom = new JSDOM('<!doctype html><body></body>');
    vi.stubGlobal('document', dom.window.document);
    let drainOpts;
    let reloads = 0;
    let fetched = 0;
    try {
      await runBoot({
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
          'sync.js': {
            pullOnOpen: async () => {},
            startReconnectAutoDrain: (_ctx, opts) => { drainOpts = opts; return () => {}; },
            getSyncStatus: async () => ({ authExpired: false, updateRequired: true, wedged: false }),
          },
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
          'update-check.js': { reloadToLatest: async () => { reloads++; }, fetchLatest: async () => { fetched++; } },
        },
      });
      await drainOpts.onUpdateRequired();
      await drainOpts.onUpdateRequired(); // the banner id dedupes repeat surfaces
      const banners = dom.window.document.querySelectorAll('#update-required-banner');
      expect(banners).toHaveLength(1);
      // bd med-wi09.12: the SW is asked for the current build (registration.update())
      // as the banner goes up — once, not per surface — before Reload is offered.
      await vi.waitFor(() => expect(fetched).toBe(1));
      expect(banners[0].textContent).toContain('Update required — reload to keep syncing.');
      expect(banners[0].textContent).not.toMatch(/reset/i);
      const btn = banners[0].querySelector('button');
      expect(btn.textContent).toBe('Reload');
      btn.click();
      await vi.waitFor(() => expect(reloads).toBe(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // bd med-kk1q.4: a post-unlock module load failure leaves a flagged,
  // bannered page instead of a silent network-only one. No in-page retry: a
  // rejected module-map entry is permanent for the document, Reload recovers.
  it('a rejected boot import flags the page, logs the specifier and shows one Reload banner wired to reloadToLatest (med-kk1q.4)', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="app-banners"></div></body>');
    vi.stubGlobal('document', dom.window.document);
    const doc = dom.window.document;
    const errors = [];
    let attempts = 0;
    let installs = 0;
    let reloads = 0;
    try {
      const { window, location } = await runBoot({
        console: { error: (...a) => errors.push(a), warn() {} },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': () => { attempts++; return Promise.reject(new TypeError('Failed to fetch dynamically imported module')); },
          'sync.js': { pullOnOpen: () => { installs++; return new Promise(() => {}); } },
          'update-check.js': { reloadToLatest: async () => { reloads++; } },
        },
      });
      expect(attempts).toBe(1); // no retry
      expect(installs).toBe(0); // sync never started
      expect(location.href).toBe(''); // mounts degraded, never bounces to /unlock
      expect(window.MedTrackerCloud.degraded.error.message).toContain('Failed to fetch');
      expect(typeof window.MedTrackerCloud.degraded.at).toBe('number');
      const logged = errors.find((a) => a[0] === '[cloud-boot] post-unlock boot failed');
      expect(logged[1]).toMatchObject({ specifier: '/js/apishim.js', message: 'Failed to fetch dynamically imported module' });
      expect(logged[1].stack).toEqual(expect.any(String));
      await vi.waitFor(() => expect(doc.querySelectorAll('#app-banners #boot-degraded-banner')).toHaveLength(1));
      const banner = doc.getElementById('boot-degraded-banner');
      expect(banner.className).toBe('wg-banner wg-banner--warn');
      expect(banner.textContent).toContain('Some saved data did not load. Reload to fix.');
      const btn = banner.querySelector('button');
      expect(btn.textContent).toBe('Reload');
      btn.click();
      await vi.waitFor(() => expect(reloads).toBe(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // bd med-kk1q.6: one banner, degraded wins.
  it('a degraded boot removes an update banner already up and leaves exactly one banner', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="app-banners"><div id="cloud-update-banner"></div></div></body>');
    vi.stubGlobal('document', dom.window.document);
    const doc = dom.window.document;
    try {
      await runBoot({
        console: { error() {}, warn() {} },
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': () => Promise.reject(new TypeError('Failed to fetch dynamically imported module')),
          'sync.js': { pullOnOpen: () => new Promise(() => {}) },
        },
      });
      await vi.waitFor(() => expect(doc.getElementById('boot-degraded-banner')).not.toBeNull());
      expect(doc.getElementById('cloud-update-banner')).toBeNull();
      const { showUpdateBanner } = await import('../update-check.js');
      showUpdateBanner({ doc, win: { location: { reload() {} } }, registration: { waiting: {} } });
      expect(doc.querySelectorAll('#app-banners > *')).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hands a #claim= link to the /unlock shell before touching the warm-unlock cache', async () => {
    const { location } = await runBoot({ hash: '#claim=tok123', modules: {} });
    expect(location.href).toBe('/unlock#claim=tok123');
  });
});

describe('cloud-boot feedback launcher mount gate (med-dni.2 Task 3)', () => {
  // The launcher mounts only when the operator configured a recipient
  // (getFeedbackRecipient() non-empty). No recipient → feedback-ui.js is never
  // imported and mountFeedbackLauncher never runs (feature fully absent).
  const flush = () => new Promise((r) => setTimeout(r, 0));

  // These tests are the first to boot past installReminderActionHandler (existing
  // tests abort earlier on an unprovided push.js import). That handler reads
  // navigator.serviceWorker — always present in a browser, absent in this node
  // env — so provide a stub navigator or boot throws before the feedback block.
  let priorNavigator;
  beforeEach(() => { priorNavigator = globalThis.navigator; Object.defineProperty(globalThis, 'navigator', {value: {}, configurable: true, writable: true}) });
  afterEach(() => { Object.defineProperty(globalThis, 'navigator', {value: priorNavigator, configurable: true, writable: true}) });

  // Everything imported in the post-unlock try before the feedback block must be
  // provided, or the harness's __imp throws and aborts before we reach it.
  function baseModules(extra) {
    return {
      'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
      'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
      'sync.js': {
        pullOnOpen: async () => {},
        startReconnectAutoDrain: () => () => {},
        getSyncStatus: async () => ({ authExpired: false }),
        readAllLiveRecords: async () => [],
      },
      'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
      'push.js': { ensurePushSubscription: async () => ({}) },
      'mcp-responder.js': { refreshResponder: () => {} },
      'inbox.js': { ensureInboxKey: async () => {}, drainInbox: async () => ({ applied: 0 }), startInboxPolling: () => {}, startInboxEventStream: () => {} },
      ...extra,
    };
  }

  it('imports feedback-ui and mounts the launcher when a recipient is configured', async () => {
    let mounted = 0;
    let uiImported = false;
    let autoDrainStarted = 0;
    let drained = 0;
    await runBoot({
      modules: baseModules({
        'feedback-config.js': { getFeedbackRecipient: () => 'age1recipient' },
        'feedback-ui.js': () => { uiImported = true; return Promise.resolve({ mountFeedbackLauncher: async () => { mounted += 1; } }); },
        'feedback-submit.js': {
          startFeedbackAutoDrain: () => { autoDrainStarted += 1; return () => {}; },
          drainFeedbackOutbox: () => { drained += 1; return Promise.resolve(0); },
        },
      }),
    });
    await flush();
    expect(uiImported).toBe(true);
    expect(mounted).toBe(1);
    // med-dni.3: the launcher mount also installs the autodrain and kicks one
    // drain so a queued-offline item from a prior session delivers on open.
    expect(autoDrainStarted).toBe(1);
    expect(drained).toBe(1);
  });

  // bd med-kk1q.5: the ring buffer the sheet's "Attach recent app error lines"
  // reads. Driven through the console object the real file wraps.
  async function bootWithErrorLines() {
    let opts;
    const written = [];
    const console = { error: (...a) => written.push(a), warn: (...a) => written.push(a), log: (...a) => written.push(a) };
    await runBoot({
      console,
      modules: baseModules({
        'feedback-config.js': { getFeedbackRecipient: () => 'age1recipient' },
        'feedback-ui.js': { mountFeedbackLauncher: async (_ctx, _win, o) => { opts = o; } },
        'feedback-submit.js': { startFeedbackAutoDrain: () => () => {}, drainFeedbackOutbox: () => Promise.resolve(0) },
      }),
    });
    await flush();
    return { console, written, lines: () => opts.errorLines() };
  }

  it('keeps only prefixed lines, filtered: no message text, record id, body, typed text, query or host', async () => {
    const { console, written, lines } = await bootWithErrorLines();
    const RECORD = 'rec_8f3a2c';
    // A real V8 stack with an account-subdomain host, a build query and an
    // error message that carries a value (what a domain error could hold).
    const boom = new TypeError(`Aspirin 100mg not found for ${RECORD}`);
    boom.specifier = '/js/apishim.js';
    boom.stack = `TypeError: Aspirin 100mg not found for ${RECORD}\n    second message line /api/x:1:2\n`
      + '    at boot (https://anna.app.example.com/js/cloud-boot.js?v=abc123:604:13)\n'
      + '    at async Promise.all (index 0)';
    console.error('[cloud-boot] post-unlock boot failed', { specifier: '/js/apishim.js', message: boom.message, stack: boom.stack }, boom);
    console.warn(`[cloud shim] unmapped route (C2 discovery): POST /api/medications/${RECORD}/notes?q=my%20secret%20note`);
    // A word in the resource position and a non-method before the path
    // (Argus 57059): the route keeps only its shape.
    console.warn('[cloud shim] unmapped route (C2 discovery): GET /api/aspirin');
    console.warn('[cloud shim] unmapped route (C2 discovery): Ibuprofen /api/x');
    // A space inside the endpoint (Argus 57065): off the grammar, no tail.
    console.warn('[cloud shim] unmapped route (C2 discovery): GET /api/aspirin my secret note');
    console.error('[cloud shim] ledger cut write failed', { body: '{"name":"Aspirin"}', recordId: RECORD }, 'typed: my secret note');
    // Firefox/Safari frame shape, no message header.
    const ff = new Error('Weight 80 kg');
    ff.stack = 'flush@https://anna.app.example.com/js/sync.js?v=1:12:5\nmodule code@https://anna.app.example.com/js/cloud-boot.js:1:1';
    console.error('[cloud-boot] background sync failed', ff);
    // A frame in a document path carrying a token: not a /js/ module, no frame.
    const doc = new Error('x');
    doc.stack = 'Error: x\n    at open (https://anna.app.example.com/s/tok9secret/page:3:4)';
    console.error('[cloud-boot] reminder action failed', doc);
    // Firefox-style stack whose "message" line ends like a frame: no frame.
    const fake = new Error('y');
    fake.stack = 'note typed by user@/x:1:2';
    console.error('[cloud-boot] join erase failed', fake);
    // A forged frame naming a real module with typed digits as line:col
    // (Argus 57125): the module may stay, the digits never do.
    const digits = new Error('w');
    digits.stack = 'user@/js/sync.js:123456789:987654321';
    console.error('[cloud-boot] move pickup failed', digits);
    // ...even when the fake frame names a /js/ file (Argus 57122), or walks
    // out of /js/ (traversal): only a real module of the app passes.
    for (const stack of ['note typed by user@/js/aspirin.js:1:2',
      'x@https://anna.app.example.com/js/../s/tok9secret/sync.js:1:2',
      'x@https://anna.app.example.com/js/%2e%2e/sync.js:1:2']) {
      const e = new Error('z');
      e.stack = stack;
      e.specifier = '/js/aspirin.js';
      console.error('[cloud-boot] move pickup failed', e);
    }
    console.error(`unrelated ${RECORD} Aspirin`);
    console.error('[health] write bp failed 142');
    console.log('[cloud-boot] linked 3 plan exercise(s) to the library');

    // The 13 prefixed lines above, newest last (the buffer may have shifted
    // older boot lines out).
    const got = lines().slice(-13).map((l) => l.replace(/^\S+ /, ''));
    expect(got).toEqual([
      '[cloud-boot] post-unlock boot failed (TypeError /js/apishim.js at /js/cloud-boot.js)',
      '[cloud shim] unmapped route (C2 discovery): POST /api/:id/:id/:id',
      '[cloud shim] unmapped route (C2 discovery): GET /api/:id',
      '[cloud shim] unmapped route (C2 discovery):',
      '[cloud shim] unmapped route (C2 discovery):',
      '[cloud shim] ledger cut write failed',
      '[cloud-boot] background sync failed (Error at /js/sync.js)',
      '[cloud-boot] reminder action failed (Error)',
      '[cloud-boot] join erase failed (Error)',
      '[cloud-boot] move pickup failed (Error at /js/sync.js)',
      '[cloud-boot] move pickup failed (Error)',
      '[cloud-boot] move pickup failed (Error)',
      '[cloud-boot] move pickup failed (Error)',
    ]);
    // Without each line's own time, which can hold '142' or ':12:5' (bd med-i1yf).
    const all = JSON.stringify(lines().map((l) => l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, '')));
    for (const leak of [RECORD, 'Aspirin', 'aspirin', 'Ibuprofen', 'medications', '100mg', 'secret', 'q=', 'anna', 'example.com', '?v=', 'Weight', '80 kg', '142', 'tok9secret', '/s/', 'typed', '/x:1:2', 'aspirin.js', '..', '%2e', '123456789', '987654321', ':604', ':12:5']) {
      expect(all).not.toContain(leak);
    }
    // Every line is still written to the real console, unchanged.
    expect(written.at(-1)).toEqual(['[cloud-boot] linked 3 plan exercise(s) to the library']);
    expect(written.find((a) => a[2] === boom)).toBeTruthy();
    // Each line starts with an ISO time.
    expect(lines().at(-1)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[cloud-boot\] /);
  });

  it('caps the buffer at the last 20 lines and hands out a copy', async () => {
    const { console, lines } = await bootWithErrorLines();
    for (let i = 0; i < 24; i++) console.error('[cloud-boot] move pickup failed');
    console.error('[cloud-boot] join erase failed');
    const got = lines();
    expect(got).toHaveLength(20);
    expect(got.at(-1)).toMatch(/\[cloud-boot\] join erase failed$/);
    got.length = 0;
    expect(lines()).toHaveLength(20);
  });

  it('the frame allowlist names exactly the modules in web/cloud/js', () => {
    const dir = fileURLToPath(new URL('../', import.meta.url));
    const onDisk = readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort();
    const m = /new Set\(\(([\s\S]*?)\)\.split\(' '\)/.exec(readFileSync(`${dir}cloud-boot.js`, 'utf8'));
    // eslint-disable-next-line no-new-func
    const listed = new Function(`return ${m[1]};`)().split(' ').sort();
    expect(listed).toEqual(onDisk);
  });

  // bd med-kk1q.7: the table is the guard, not a source scan. Each of these
  // carries a record id and typed text past the prefix; none of it may land.
  it('captures a message not in the table as its prefix plus a fixed marker, whatever built it', async () => {
    const { console, lines } = await bootWithErrorLines();
    const RECORD = 'rec_8f3a2c';
    const e = new Error(`gone ${RECORD}`);
    e.stack = 'flush@https://anna.app.example.com/js/sync.js:12:5';
    // A message built in a variable.
    const msg = `[cloud-boot] save failed for ${RECORD}: my secret note`;
    console.error(msg, e);
    // An apostrophe before the interpolation.
    console.warn(`[cloud shim] couldn't apply ${RECORD} my secret note`);
    // Through .apply, and an aliased console method.
    console.error.apply(console, [`[cloud-boot] ${RECORD} my secret note`]);
    const warn = console.warn;
    warn(`[cloud shim] ledger cut write failed ${RECORD} my secret note`);
    // A listed message with typed text on a second line keeps only line one.
    console.error(`[cloud-boot] move pickup failed\n${RECORD} my secret note`);
    expect(lines().slice(-5).map((l) => l.replace(/^\S+ /, ''))).toEqual([
      '[cloud-boot] (unlisted message) (Error at /js/sync.js)',
      '[cloud shim] (unlisted message)',
      '[cloud-boot] (unlisted message)',
      '[cloud shim] (unlisted message)',
      '[cloud-boot] move pickup failed',
    ]);
    const all = JSON.stringify(lines());
    for (const leak of [RECORD, 'secret', 'save', 'couldn', 'gone']) expect(all).not.toContain(leak);
  });

  it('says "at" only for the first stack frame and "via" for a later app module', async () => {
    const { console, lines } = await bootWithErrorLines();
    const H = 'https://anna.app.example.com';
    const cases = [
      // V8: first frame is the module → at.
      ['TypeError: x\n    at run (' + H + '/js/sync.js:1:2)\n    at go (' + H + '/js/cloud-boot.js:3:4)', 'at /js/sync.js'],
      // V8: thrown in a /domain/ module, a vendor file or a native frame → via.
      ['TypeError: x\n    at f (' + H + '/domain/meds.js:1:2)\n    at run (' + H + '/js/sync.js:1:2)', 'via /js/sync.js'],
      ['TypeError: x\n    at g (' + H + '/vendor/dexie.mjs:1:2)\n    at run (' + H + '/js/apishim.js:1:2)', 'via /js/apishim.js'],
      ['TypeError: x\n    at Array.map (<anonymous>)\n    at run (' + H + '/js/sync.js:1:2)', 'via /js/sync.js'],
      // Firefox/Safari: same rule on fn@url:line:col frames.
      ['flush@' + H + '/js/sync.js:1:2\nboot@' + H + '/js/cloud-boot.js:3:4', 'at /js/sync.js'],
      ['f@' + H + '/domain/meds.js:1:2\nflush@' + H + '/js/sync.js:3:4', 'via /js/sync.js'],
      // No app module anywhere → no location.
      ['TypeError: x\n    at f (' + H + '/domain/meds.js:1:2)', ''],
      ['f@' + H + '/domain/meds.js:1:2', ''],
    ];
    for (const [stack] of cases) {
      const e = new TypeError('x');
      e.stack = stack;
      console.error('[cloud-boot] move pickup failed', e);
    }
    expect(lines().slice(-cases.length).map((l) => l.replace(/^\S+ /, '')))
      .toEqual(cases.map(([, where]) => `[cloud-boot] move pickup failed (TypeError${where ? ` ${where}` : ''})`));
  });

  // Tagged literal first arguments in a source text: each quote form with its
  // own delimiter and escapes (Argus 58883), the value read by evaluating the
  // matched literal. A template with ${ is not a literal (the interpolation
  // test below owns those).
  const taggedLiterals = (src) => [...src.matchAll(/console\.(?:error|warn)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\[\s\S]|\$(?!\{))*`)\s*[,)]/g)]
    // eslint-disable-next-line no-new-func
    .map((m) => new Function(`return ${m[1]};`)()).filter((s) => /^\[cloud(?:-boot| shim)\] /.test(s));
  const webRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const webSources = () => {
    const files = [];
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = `${dir}/${ent.name}`;
        if (ent.isDirectory()) { if (!['tests', 'vendor', 'node_modules'].includes(ent.name)) walk(p); } else if (ent.name.endsWith('.js')) files.push(p);
      }
    };
    walk(webRoot.replace(/\/$/, ''));
    return files.map((f) => ({ file: f.slice(webRoot.length), src: readFileSync(f, 'utf8') }));
  };

  it('the message table holds exactly the literal messages of the tagged call sites, each captured unchanged', async () => {
    const found = [...new Set(webSources().flatMap(({ src }) => taggedLiterals(src)))].sort();
    const m = /const ERROR_LINE_MESSAGES = new Set\((\[[\s\S]*?\])\);/.exec(readFileSync(`${webRoot}cloud/js/cloud-boot.js`, 'utf8'));
    // eslint-disable-next-line no-new-func
    const table = new Function(`return ${m[1]};`)().sort();
    // Fails on a call site missing from the table and on a table entry no
    // call site logs.
    expect(found).toEqual(table);
    expect(found.length).toBeGreaterThan(30);
    // The scan sees a new tagged call in each quote style and with a later
    // argument, so a new unlisted call site fails the equality above.
    expect(taggedLiterals("console.warn('[cloud shim] a', e);\nconsole.error(\"[cloud-boot] b\");\nconsole.error(\n  `[cloud-boot] c`, x)"))
      .toEqual(['[cloud shim] a', '[cloud-boot] b', '[cloud-boot] c']);
    // ...including a literal that holds another quote character or an escape.
    expect(taggedLiterals("console.warn(\"[cloud-boot] couldn't save\", e);\nconsole.error('[cloud-boot] say \"hi\"');\n"
      + "console.error('[cloud shim] it\\'s gone');\nconsole.error(`[cloud-boot] a 'b' \"c\"`);\nconsole.error(`[cloud-boot] ${x}`);"))
      .toEqual(['[cloud-boot] couldn\'t save', '[cloud-boot] say "hi"', '[cloud shim] it\'s gone', '[cloud-boot] a \'b\' "c"']);
    const { console, lines } = await bootWithErrorLines();
    for (const msg of found) {
      console.error(msg, new Error('x'));
      expect(lines().at(-1).replace(/^\S+ /, '')).toBe(`${msg} (Error)`);
    }
  });

  it('only the unmapped-route line interpolates into a captured prefix', () => {
    // Any other tagged error/warn passes a literal first argument; values go
    // in later arguments, which the buffer never keeps. (A miss here is an
    // unlisted line, not data: the table above is the guard.)
    const hits = [];
    for (const { file, src } of webSources()) {
      const re = /console\.(?:error|warn)\(\s*(`|'|")\[cloud(?:-boot| shim)\][^`'"\n]*?(?:\$\{|\1\s*\+)/g;
      for (const m of src.matchAll(re)) hits.push(`${file}: ${m[0]}`);
    }
    expect(hits).toEqual(['cloud/js/apishim.js: console.warn(`[cloud shim] unmapped route (C2 discovery): ${']);
    // ...and it is exactly the shape cloud-boot.js's grammar parses.
    expect(readFileSync(`${webRoot}cloud/js/apishim.js`, 'utf8'))
      .toContain('console.warn(`[cloud shim] unmapped route (C2 discovery): ${method} ${path}`);');
  });

  it('never imports feedback-ui when no recipient is configured', async () => {
    let uiImported = false;
    await runBoot({
      modules: baseModules({
        'feedback-config.js': { getFeedbackRecipient: () => '' },
        'feedback-ui.js': () => { uiImported = true; return Promise.resolve({ mountFeedbackLauncher: async () => {} }); },
      }),
    });
    await flush();
    expect(uiImported).toBe(false);
  });
});

describe('cloud-boot inbox wake (med-5fo)', () => {
  // The server pushes a content-free inbox-wake the instant it seals a Telegram
  // event; the SW relays it to every window. This is the page half: drain NOW
  // rather than at the poller's next tick (throttled to ~1/min in a hidden tab).
  const flush = () => new Promise((r) => setTimeout(r, 0));

  let priorNavigator;
  afterEach(() => { Object.defineProperty(globalThis, 'navigator', { value: priorNavigator, configurable: true, writable: true }); });

  function fakeServiceWorker(handlers) {
    priorNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        serviceWorker: {
          controller: null,
          register: () => new Promise(() => {}),
          // Both cloud-boot listeners (reminder-action + inbox-wake) land here,
          // so a dispatch fans out to all of them exactly as the browser would.
          addEventListener: (type, fn) => { if (type === 'message') handlers.push(fn); },
        },
      },
      configurable: true,
      writable: true,
    });
  }

  // Boot far enough to reach the post-unlock inbox block, with a fake SW
  // collecting every `message` listener. `inbox` overrides the inbox.js surface.
  async function bootInbox(inbox = {}, setupWindow, sync = {}) {
    const handlers = [];
    fakeServiceWorker(handlers);
    let pollersStarted = 0;
    let pollerOpts = null;
    let streamsStarted = 0;
    let streamCtx = null;
    let streamOpts = null;
    const syncDrains = [];
    let settled = null;
    // Reminder-horizon bookkeeping (med-9y9): recomputes counts the UN-debounced
    // recomputeAndPush calls, debounced counts anything still going through the
    // 2s scheduler — which, on the boot + drain paths, must stay at zero.
    let recomputes = 0;
    const recomputeOpts = [];
    let debounced = 0;
    let tokenRegisters = 0;
    await runBoot({
      setupWindow,
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
        'sync.js': {
          pullOnOpen: async () => {},
          startReconnectAutoDrain: (_c, opts) => { settled = opts.onSettled; return () => {}; },
          requestDrain: (c, opts) => { syncDrains.push({ c, opts }); },
          getSyncStatus: async () => ({ authExpired: false }),
          readAllLiveRecords: async () => [],
          ...sync,
        },
        'reminders.js': {
          scheduleReminderRecompute: () => { debounced += 1; },
          recomputeAndPush: async (_c, opts) => { recomputes += 1; recomputeOpts.push(opts); },
        },
        'push.js': {
          ensurePushSubscription: async () => ({}),
          registerNativePushTokenWithRetry: async () => { tokenRegisters += 1; return true; },
        },
        'mcp-responder.js': { refreshResponder: () => {} },
        'inbox.js': {
          ensureInboxKey: async () => {},
          drainInbox: async () => ({ applied: 0 }),
          startInboxPolling: (_ctx, opts) => { pollersStarted += 1; pollerOpts = opts; },
          startInboxEventStream: (c, opts) => { streamsStarted += 1; streamCtx = c; streamOpts = opts; },
          ...inbox,
        },
        'inbox-apply.js': { createInboxApplier: () => async () => {} },
        'feedback-config.js': { getFeedbackRecipient: () => '' },
      },
    });
    await flush();
    const acks = [];
    const port = { postMessage: (m) => acks.push(m) };
    return {
      acks,
      handlers,
      pollers: () => pollersStarted,
      pollerOpts: () => pollerOpts,
      streams: () => streamsStarted,
      streamCtx: () => streamCtx,
      streamOpts: () => streamOpts,
      syncDrains,
      settle: (info) => settled(info),
      recomputes: () => recomputes,
      recomputeOpts,
      debounced: () => debounced,
      tokenRegisters: () => tokenRegisters,
      dispatch: (data) => handlers.forEach((h) => h({ data, ports: [port] })),
    };
  }

  it('acks on receipt, drains on an inbox-wake message, and ignores every other SW message', async () => {
    let drains = 0;
    // The wake drain hangs from the second call on, so the ack assertion below
    // can only pass if the ack goes out on RECEIPT — acking after the drain
    // resolved would let a slow drain earn the user a duplicate notification.
    let drainHangs = false;

    const { acks, dispatch, handlers } = await bootInbox({
      drainInbox: () => {
        drains += 1;
        return drainHangs ? new Promise(() => {}) : Promise.resolve({ applied: 1 });
      },
    });

    expect(drains).toBe(1); // the boot-time drain
    expect(handlers.length).toBeGreaterThan(0);

    drainHangs = true;
    dispatch({ type: 'inbox-wake' });
    await flush();
    expect(drains).toBe(2);
    expect(acks).toEqual(['ack']); // answered while the drain is still running

    dispatch({ type: 'reminder-action', route: '/api/bp/reminder/snooze' });
    dispatch({ type: 'inbox_wake' });
    await flush();
    expect(drains).toBe(2);
    expect(acks).toEqual(['ack']); // no other SW message may ack or drain
  });

  // bd med-ggsf: a stopped sync leaves doses confirmed in Telegram waiting.
  it('Try again pulls and collects the waiting Telegram messages, but not while sync stays stopped', async () => {
    let win;
    let wedged = true;
    const drainInbox = vi.fn(async () => ({ applied: 0 }));
    const requestDrain = vi.fn(async () => {});
    await bootInbox({ drainInbox }, (w) => { win = w; }, {
      retryStoppedSync: async () => ({ wedged, refused: wedged, writeError: wedged ? { status: 413 } : null }),
      requestDrain,
    });
    drainInbox.mockClear();
    requestDrain.mockClear();
    for (const [answer, calls] of [['full', 0], [null, 1]]) {
      expect(await win.CloudVault.retrySync()).toBe(answer);
      await flush();
      expect([requestDrain.mock.calls.length, drainInbox.mock.calls.length]).toEqual([calls, calls]);
      wedged = false;
    }
  });

  // bd med-9d1a — a warm notification body tap: the SW hands over the reminder
  // deeplink and the (unlocked) page routes it exactly like a cold-start URL.
  it('routes a reminder-open deeplink through handleDeepLinks, ignoring off-shape urls', async () => {
    const replaced = [];
    let routed = 0;
    const { dispatch } = await bootInbox({}, (window) => {
      window.history = { replaceState: (_s, _t, url) => replaced.push(url) };
      window.handleDeepLinks = () => { routed += 1; };
    });

    dispatch({ type: 'reminder-open', url: 'https://evil.example/?tab=bp' });
    dispatch({ type: 'reminder-open', url: 42 });
    expect(replaced).toEqual([]);
    expect(routed).toBe(0);

    dispatch({ type: 'reminder-open', url: '/?action=medication_confirm&ids=2&scheduled=2026-01-01T09%3A00%3A00.000Z' });
    expect(replaced).toEqual(['/?action=medication_confirm&ids=2&scheduled=2026-01-01T09%3A00%3A00.000Z']);
    expect(routed).toBe(1);
  });

  // med-2yl: both network steps used to be awaited AHEAD of the poller and the
  // wake-listener installs, under one shared catch. So a single throw — a key
  // PUT that 500s, a drain fetch on a radio that just came back — cost the page
  // BOTH for as long as that page lived, and every Telegram command after it sat
  // at "⏳ Queued" until a reload. Neither install may depend on either step.
  it('still installs the poller and the wake listener when ensureInboxKey rejects', async () => {
    let drains = 0;
    const { acks, dispatch, pollers } = await bootInbox({
      ensureInboxKey: async () => { throw new Error('key publish 500'); },
      drainInbox: async () => { drains += 1; return { applied: 0 }; },
    });

    expect(pollers()).toBe(1); // the 5s poller went in before the failing PUT
    expect(drains).toBe(1);    // ...and the initial drain still ran after it

    dispatch({ type: 'inbox-wake' });
    await flush();
    expect(acks).toEqual(['ack']); // the wake listener is live too
    expect(drains).toBe(2);
  });

  // bd med-rm4d: the key waits for a complete copy of the account and for its
  // own upload, so the boot's try can come too early.
  it('asks for the mailbox key again after every later sync', async () => {
    let asked = 0;
    const { settle } = await bootInbox({ ensureInboxKey: async () => { asked += 1; if (asked < 3) throw new Error('key publish 500'); return null; } });
    expect(asked).toBe(1);
    await settle({ arrived: false, tail: false });
    await settle({ arrived: false, tail: true });
    await flush();
    expect(asked).toBe(3);
  });

  // med-9y9 — the horizon is computed HERE and nowhere else, so a recompute the
  // browser drops is reminders stopping forever, silently. The post-drain
  // recompute used to be a fire-and-forget 2s debounce, in a tab the browser is
  // free to freeze or discard mid-timer (this path is normally reached from an
  // inbox-wake push into a BACKGROUNDED tab), and a burst of acks re-armed that
  // timer on every one. It must run immediately and be awaited.
  it('recomputes the reminder horizon immediately after an applied drain, never on a debounce', async () => {
    let applied = 0;
    const boot = await bootInbox({ drainInbox: async () => ({ applied }) });

    // Nothing applied: only the on-unlock self-heal recompute ran.
    expect(boot.recomputes()).toBe(1);

    applied = 1;
    boot.dispatch({ type: 'inbox-wake' });
    await flush();
    expect(boot.recomputes()).toBe(2); // the wake drain extended the horizon...

    // ...and so does the poller's own applied drain (afterApply is its onApplied).
    await boot.pollerOpts().onApplied({ applied: 1 });
    expect(boot.recomputes()).toBe(3);

    // No path here may leave the horizon sitting behind a droppable timer.
    expect(boot.debounced()).toBe(0);
    // A Telegram tap is this account's write: every one of these is a full
    // recompute that PUTs the relay, never device-only (bd med-inf4.11).
    expect(boot.recomputeOpts).toEqual([undefined, undefined, undefined]);
  });

  it('still installs the poller and the wake listener when the initial drain rejects', async () => {
    let drains = 0;
    const { acks, dispatch, pollers } = await bootInbox({
      drainInbox: async () => { drains += 1; throw new Error('radio just came back'); },
    });

    expect(pollers()).toBe(1);
    expect(drains).toBe(1); // the boot drain threw...

    dispatch({ type: 'inbox-wake' });
    await flush();
    expect(acks).toEqual(['ack']); // ...and the page still takes the next wake
    expect(drains).toBe(2);
  });

  // med-j0tc: alongside the poller and the SW wake listener, boot subscribes
  // this tab to the server's content-free SSE wake — the same instant drain,
  // with no permission/subscription prerequisite. Its applied drains extend the
  // reminder horizon through the same afterApply as the other two paths.
  it('subscribes to the SSE wake on boot and recomputes the horizon after its applied drains', async () => {
    const boot = await bootInbox({ drainInbox: async () => ({ applied: 0 }) });

    expect(boot.streams()).toBe(1);
    expect(boot.streamCtx()).toMatchObject({ accountId: 'a' });
    expect(typeof boot.streamOpts().onApplied).toBe('function');

    expect(boot.recomputes()).toBe(1); // only the on-unlock self-heal ran
    await boot.streamOpts().onApplied({ applied: 1 });
    expect(boot.recomputes()).toBe(2); // the SSE path extends the horizon too
    expect(boot.debounced()).toBe(0);
  });

  // bd med-eas.9: the same stream's sync-ready wake routes into sync.js
  // requestDrain (the shared single-slot drain guard) for this vault's ctx.
  it('wires the SSE sync-ready wake to requestDrain', async () => {
    const boot = await bootInbox({ drainInbox: async () => ({ applied: 0 }) });
    expect(boot.syncDrains).toHaveLength(0);
    boot.streamOpts().onSyncReady();
    expect(boot.syncDrains).toHaveLength(1);
    expect(boot.syncDrains[0].c).toBe(boot.streamCtx());
    expect(boot.syncDrains[0].opts).toEqual({ wake: true }); // never retries a stranded import
    expect(boot.recomputes()).toBe(1); // a sync wake is not an inbox drain
  });

  // bd med-erq1.3: the app shells' APNs/FCM wake channel. A shell-like
  // NativePush (registered impl) gets its token registered on unlock, and its
  // wakes take the same paths as the SW's: inbox-wake drains (no ack port),
  // dry-queue refills the horizon, token re-registers.
  function nativePush() {
    const wakes = [];
    return {
      wakes,
      // Whether some listener took the kind: native/push-token.js turns that
      // into the event's preventDefault, the shell's receipt (bd med-erq1.4).
      fire: (kind) => wakes.map((fn) => fn(kind)).includes(true),
      install: (window) => {
        window.NativePush = { isSupported: () => true, token: async () => ({ platform: 'android', token: 't' }), onWake: (fn) => wakes.push(fn) };
      },
    };
  }

  it('native shell: registers the token once on unlock and routes each wake kind', async () => {
    const np = nativePush();
    let drains = 0;
    const boot = await bootInbox({ drainInbox: async () => { drains += 1; return { applied: 1 }; } }, np.install);
    await flush();
    expect(boot.tokenRegisters()).toBe(1);
    expect(drains).toBe(1); // the boot-time drain
    const base = boot.recomputes();

    expect(np.fire('inbox-wake')).toBe(true);
    await flush();
    expect(drains).toBe(2);
    expect(boot.recomputes()).toBe(base + 1); // afterApply, as for the SW wake
    expect(boot.acks).toEqual([]); // no ack port on the native path

    expect(np.fire('dry-queue')).toBe(true);
    await flush();
    expect(drains).toBe(2); // a refill nudge is not a drain
    expect(boot.recomputes()).toBe(base + 2);

    expect(np.fire('token')).toBe(true);
    await flush();
    expect(boot.tokenRegisters()).toBe(2);

    expect(np.fire('something-else')).toBe(false); // not taken: the shell's fallback shows
    await flush();
    expect(drains).toBe(2);
    expect(boot.recomputes()).toBe(base + 2);
    expect(boot.tokenRegisters()).toBe(2);
  });

  // The plain web page: the native/ stub (throws before/without an impl), the
  // web impl (false), or no native/ at all. onWake is absent, so subscribing
  // to it would throw the boot block.
  it.each([
    ['stub', { isSupported: () => { throw new Error('NotImplementedError'); } }],
    ['web impl', { isSupported: () => false }],
    ['absent', undefined],
  ])('web (%s): no token request and no native wake listener', async (_name, np) => {
    let drains = 0;
    const boot = await bootInbox({ drainInbox: async () => { drains += 1; return { applied: 0 }; } }, (window) => { window.NativePush = np; });
    expect(boot.tokenRegisters()).toBe(0);
    expect(drains).toBe(1); // the inbox block still ran to its initial drain
  });

  it('still subscribes to the SSE wake when ensureInboxKey rejects', async () => {
    const { streams } = await bootInbox({
      ensureInboxKey: async () => { throw new Error('key publish 500'); },
    });
    expect(streams()).toBe(1); // the subscribe, like the poller, precedes the network steps
  });
});

describe('CloudVault: Reset local sync and the waiting messages (med-rxhu)', () => {
  // The reset is local: it sends the server nothing about the mailbox. Only the
  // messages this device can't open are deleted, by id, when the user asks.
  it('resets without touching the inbox, and hands the un-openable messages to inbox.js', async () => {
    const calls = [];
    const { window } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
        'sync.js': {
          pullOnOpen: async () => {},
          startReconnectAutoDrain: () => () => {},
          getSyncStatus: async () => ({ authExpired: false }),
          resetLocalSync: async () => { calls.push('reset'); },
        },
        'inbox.js': { getUnopenableIds: () => [3, 5], deleteUnopenable: async (_ctx, ids) => { calls.push(ids); return ids.length; } },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await window.CloudVault.resetLocalSync();
    expect(calls).toEqual(['reset']);
    await expect(window.CloudVault.getInboxUnopenableIds()).resolves.toEqual([3, 5]);
    await expect(window.CloudVault.deleteInboxUnopenable([3])).resolves.toBe(1);
    expect(calls).toEqual(['reset', [3]]);
  });
});

// bd med-y5xo: a restore uploads the whole local store as the account's
// snapshot. Real cloud-boot, sync.js, IndexedDB and vault module, two devices.
// The upload itself, retries and overtaken imports: sync.import.test.js.
describe('CloudVault.importAll on a store that lacks another device\'s changes', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  const IDS = /^(bp-|inboxkey)/;
  const boot = async (d, ctx, safeAlert, modules = {}) => (await runBoot({
    setupWindow: safeAlert && ((win) => { win.safeAlert = safeAlert; vi.stubGlobal('document', { readyState: 'complete' }); }),
    modules: {
      'unlock.js': { warmUnlock: async () => ctx },
      'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
      'sync.js': d.sync,
      '/domain/vault.js': realVault,
      ...modules,
    },
  })).window;

  const bp = (id, day, systolic) => ({
    recordId: id, clientTs: Date.parse(day), deleted: false, systolic, diastolic: 80, measured_at: `${day}T08:00:00Z`,
  });
  const backup = (...rows) => JSON.stringify(realVault.recordsToVault(rows.map((r) => ({ ...r, recordType: 'bp' })), { now: Date.now() }));
  const FILE = backup(bp('bp-0', '2026-06-01', 120));

  // The account's saved state holds bp-1, saved by B.
  async function setup() {
    const server = syncServer();
    const ctx = await fixtureAccount();
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    await b.sync.writeRecord(ctx, 'bp', bp('bp-1', '2026-07-01', 121));
    expect(await b.sync.flushConfirmed(ctx)).toBe(true);
    expect(await uploadStore(b.sync, ctx)).toBe('synced');
    const saveOnB = async () => {
      b.use();
      await b.sync.writeRecord(ctx, 'bp', bp('bp-2', '2026-07-02', 122));
      await b.sync.writeRecord(ctx, 'inboxkey', { recordId: 'inboxkey', clientTs: 2, deleted: false, privateKey: 'AA==' });
      expect(await b.sync.flushConfirmed(ctx)).toBe(true);
      expect(server.tags()).toEqual(expect.arrayContaining(['bp:bp-2', 'inboxkey:inboxkey'])); // on the server, acknowledged
    };
    // What a new device sees: what the server holds.
    const fresh = async () => {
      const c = await device(server, ctx);
      await c.sync.pullOnOpen(ctx);
      return c;
    };
    return { server, ctx, b, saveOnB, fresh };
  }

  // When B's changes reach the server, and what A knows of them. A restore
  // pulls once before its dialog (importexport.js runRestore → hasUserContent).
  //   control          that pull works
  //   pull-fails       A has the snapshot, the changes never load
  //   during-dialog    that pull works, B saves while A's dialog is open
  //   cannot-store     A reads the changes, but its disk is too full for them
  const INCOMPLETE = ['pull-fails', 'cannot-store'];
  async function restoreOnA(scenario, mode) {
    const all = await setup();
    const { server, ctx, b, saveOnB, fresh } = all;
    if (scenario !== 'during-dialog') await saveOnB();

    const a = await device(server, ctx);
    server.opsDown = scenario === 'pull-fails';
    if (scenario === 'cannot-store') failRecordPut('bp-2');
    const window = await boot(a, ctx);
    const probe = await window.CloudVault.hasUserContent();
    expect(probe).toBe(scenario === 'pull-fails' ? undefined : true);
    if (scenario === 'during-dialog') await saveOnB();
    a.use();
    expect(await a.ids(IDS)).toEqual(scenario === 'control' ? ['bp-1', 'bp-2', 'inboxkey'] : ['bp-1']);
    const outcome = await window.CloudVault.importAll(FILE, { mode }).catch((e) => e);
    if (scenario === 'cannot-store') {
      expect((await a.sync.getSyncStatus(ctx))).toMatchObject({ storeFailed: expect.any(String),integrityErrors: 0 }); // stopped, not marked
      vi.mocked(IDBObjectStore.prototype.put).mockRestore(); // room again
    }
    server.opsDown = false;

    b.use();
    await b.sync.pullOnOpen(ctx);
    const onB = await b.ids(IDS);
    return { ...all, a, outcome, onB, onServer: await (await fresh()).ids(IDS) };
  }

  const missing = (ids, wanted) => wanted.filter((id) => !ids.includes(id));
  it.each(['control', 'pull-fails', 'during-dialog', 'cannot-store'])('merge loses no reading and no mailbox key of another device (%s)', async (scenario) => {
    const { server, ctx, a, outcome, onB, onServer } = await restoreOnA(scenario, 'merge');
    const wanted = ['bp-1', 'bp-2', 'inboxkey'];
    expect({ missingOnB: missing(onB, wanted), missingOnServer: missing(onServer, wanted) }).toEqual({ missingOnB: [], missingOnServer: [] });
    if (!INCOMPLETE.includes(scenario)) {
      expect(outcome).toEqual({ upload: 'synced' });
      expect(onServer).toHaveLength(4);
      return;
    }
    // Without that pull a merge does not start: nothing changed, here either.
    expect(outcome.message).toBe(scenario === 'cannot-store'
      ? 'Nothing was merged. This device doesn\'t have enough free space for the latest records from your account.'
      : 'Nothing was merged. The latest records from your account couldn\'t be loaded. Check your internet connection.');
    a.use();
    expect((await a.sync.getSyncStatus(ctx)).importPending).toBe(false);
    expect(await a.ids(IDS)).toEqual(['bp-1']);
    expect(server.bumps).toBe(1); // B's, in setup
  });

  // A replace drops the readings on purpose, as its dialog says. The mailbox
  // key is not in a backup and has to stay.
  it.each(['control', 'pull-fails', 'during-dialog', 'cannot-store'])('replace keeps the mailbox key (%s)', async (scenario) => {
    const { server, ctx, a, outcome, onB, onServer, fresh } = await restoreOnA(scenario, undefined);
    expect({ missingOnB: missing(onB, ['inboxkey']), missingOnServer: missing(onServer, ['inboxkey']) }).toEqual({ missingOnB: [], missingOnServer: [] });
    expect(outcome).toEqual({ upload: INCOMPLETE.includes(scenario) ? 'retrying' : 'synced' });
    if (!INCOMPLETE.includes(scenario)) return;
    // It may start without that pull, uploads nothing, and lands at the next
    // open that has one.
    expect(server.bumps).toBe(1); // B's, in setup
    a.use();
    await a.sync.pullOnOpen(ctx);
    expect((await a.sync.getSyncStatus(ctx)).importPending).toBe(false);
    expect(await (await fresh()).ids(IDS)).toContain('inboxkey');
  });

  // The import's rows are stamped before its pull: a change another device
  // saves from there on is newer than the file's row of the same record.
  it.each([undefined, 'merge'])('an edit on another device while the restore uploads wins over the file (%s)', async (mode) => {
    const { server, ctx, b, fresh } = await setup();
    const a = await device(server, ctx);
    const window = await boot(a, ctx);
    server.beforeAppend = async () => {
      server.beforeAppend = null;
      b.use();
      const [mine] = (await b.sync.readAllLiveRecords(ctx)).filter((r) => r.recordId === 'bp-1');
      await b.sync.writeRecord(ctx, 'bp', { ...mine, systolic: 199, clientTs: Date.now() });
      expect(await b.sync.flushConfirmed(ctx)).toBe(true);
      a.use();
    };
    expect(await window.CloudVault.importAll(backup(bp('bp-1', '2026-07-01', 121)), { mode })).toEqual({ upload: 'synced' });
    const rows = await (await fresh()).sync.readAllLiveRecords(ctx);
    expect(rows.filter((r) => r.recordId === 'bp-1').map((r) => r.systolic)).toEqual([199]);
  });

  // A merge needs a pull that counts, and none does while an earlier import
  // waits. The refusal names what is known, and the connection only when that failed.
  it.each([
    ['the account is full', async (server) => {
      vi.stubGlobal('fetch', async (url, init) => (init?.body?.includes('importbump:') ? new Response('', { status: 413 }) : server.fetch(url, init)));
    }, 'An earlier restore may not be in your account yet because your account is full.'],
    ['the server refuses it for another reason', async (server) => {
      vi.stubGlobal('fetch', async (url, init) => (init?.body?.includes('importbump:') ? new Response('', { status: 400 }) : server.fetch(url, init)));
    }, 'An earlier restore may not be in your account yet.'],
    ['the session ended', async (server) => {
      vi.stubGlobal('fetch', async (url, init) => (init?.body?.includes('importbump:') ? new Response('', { status: 401 }) : server.fetch(url, init)));
    }, 'An earlier restore may not be in your account yet.'],
    ['its upload arrived, the answer was lost and the connection is gone', async (server) => {
      server.loseSnapshotAnswer = true;
      server.afterRestore = () => vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
    }, 'An earlier restore may not be in your account yet. Check your internet connection.'],
    ['the account was full before that', async (server) => {
      let full = true;
      vi.stubGlobal('fetch', async (url, init) => (full && init?.body?.includes('importbump:') ? new Response('', { status: 413 }) : server.fetch(url, init)));
      server.afterRestore = async (a, ctx) => {
        expect((await a.sync.getSyncStatus(ctx)).importRejected).toBe(true);
        full = false;
        server.loseSnapshotAnswer = true;
        await a.sync.pullOnOpen(ctx); // uploaded, and nobody told
        vi.stubGlobal('fetch', async () => new Response('', { status: 401 }));
      };
    }, 'An earlier restore may not be in your account yet.'],
    ['there is no connection', async () => { vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); }); }, 'An earlier restore may not be in your account yet. Check your internet connection.'],
  ])('a merge after a restore that waits is refused and says why (%s)', async (_what, block, why) => {
    const { server, ctx } = await setup();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    const window = await boot(a, ctx);
    await block(server);
    await window.CloudVault.importAll(FILE, {});
    await server.afterRestore?.(a, ctx);
    const before = await a.ids(IDS);
    await expect(window.CloudVault.importAll(FILE, { mode: 'merge' })).rejects.toThrow(new Error(`Nothing was merged. ${why}`));
    expect(await a.ids(IDS)).toEqual(before);
  });

  // bd med-pzc6: the server refused A's restore, then B compacted past A's cursor,
  // so A keeps the restored records and syncing pauses there.
  describe('while a refused restore has paused syncing', () => {
    // By their values: an import gives the file's records new ids.
    const values = async (d, ctx) => (await d.sync.readAllLiveRecords(ctx)).filter((r) => r.recordType === 'bp').map((r) => r.systolic).sort();

    async function pausedOnA() {
      const all = await setup();
      const { server, ctx, b, saveOnB } = all;
      const a = await device(server, ctx);
      const window = await boot(a, ctx);
      server.snapshotStatus = 413;
      expect(await window.CloudVault.importAll(FILE, {})).toEqual({ upload: 'rejected' });
      expect(await window.CloudVault.restoreRefused()).toEqual({ paused: false, full: true, merged: false });
      server.snapshotStatus = 0;
      await saveOnB();
      await b.sync.pullOnOpen(ctx);
      expect(await uploadStore(b.sync, ctx)).toBe('synced');
      a.use();
      await a.sync.pullOnOpen(ctx);
      expect(await window.CloudVault.restoreRefused()).toEqual({ paused: true, full: true, merged: false });
      await a.sync.writeRecord(ctx, 'bp', bp('bp-mine', '2026-07-03', 124));
      return { ...all, a, window };
    }

    it('a backup saved now holds the restored records and what waits, and restoring it lands at once', async () => {
      const { ctx, a, b, window, fresh } = await pausedOnA();
      const saved = await window.CloudVault.exportAll();
      expect(saved.match(/"systolic": ?\d+/g).map((m) => Number(m.slice(-3))).sort()).toEqual([120, 124]);
      expect(await window.CloudVault.importAll(saved, {})).toEqual({ upload: 'synced' });
      expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ restoreBlocked: false, wedged: false, importRejected: false, pendingCount: 0 });
      expect(await a.sync.importWasOvertaken()).toBe(false);
      const c = await fresh();
      expect(await values(c, ctx)).toEqual([120, 124]);
      expect(await c.ids(/^inboxkey$/)).toEqual(['inboxkey']); // no backup carries it: it came from the account
      b.use();
      await b.sync.pullOnOpen(ctx);
      expect(await values(b, ctx)).toEqual([120, 124]);
    });

    it('refused again, it stays on this device and syncing goes on', async () => {
      const { server, ctx, a, window } = await pausedOnA();
      server.snapshotStatus = 413;
      expect(await window.CloudVault.importAll(FILE, {})).toEqual({ upload: 'rejected' });
      expect(await window.CloudVault.restoreRefused()).toEqual({ paused: false, full: true, merged: false });
      expect(await values(a, ctx)).toEqual([120]);
      expect(await a.ids(/^inboxkey$/)).toEqual(['inboxkey']); // the account was loaded first
      expect((await a.sync.getSyncStatus(ctx)).wedged).toBe(false);
    });

    it.each(['merge', 'offline'])('nothing is replaced (%s)', async (why) => {
      const { ctx, a, window } = await pausedOnA();
      if (why === 'offline') vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
      const mode = why === 'merge' ? why : undefined;
      await expect(window.CloudVault.importAll(FILE, { mode })).rejects.toThrow(why === 'merge' ? 'Nothing was merged. An earlier restore may not be in your account yet.' : /^Nothing was replaced\./);
      expect(await values(a, ctx)).toEqual([120, 124]);
      expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ restoreBlocked: true, pendingCount: 1 });
    });
  });

  it('a refused "Keep both" is told apart from a replace', async () => {
    const { server, ctx } = await setup();
    const a = await device(server, ctx);
    const window = await boot(a, ctx);
    server.snapshotStatus = 400;
    expect(await window.CloudVault.importAll(FILE, { mode: 'merge' })).toEqual({ upload: 'rejected' });
    expect(await window.CloudVault.restoreRefused()).toEqual({ paused: false, full: false, merged: true });
  });

  // The session ended: no pull, and it isn't the connection.
  it('a merge that can\'t load the account for another reason names no cause', async () => {
    const { server, ctx } = await setup();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    const window = await boot(a, ctx);
    vi.stubGlobal('fetch', async () => new Response('', { status: 401 }));
    await expect(window.CloudVault.importAll(FILE, { mode: 'merge' })).rejects.toThrow(new Error('Nothing was merged. The latest records from your account couldn\'t be loaded.'));
  });

  // A replace drops what was here before it began, also a row stamped by a fast
  // clock, and keeps what another device saves from then on.
  it('a replace keeps what another device saved after it began, not what was here before', async () => {
    const { server, ctx, b, fresh } = await setup();
    b.use();
    await b.sync.writeRecord(ctx, 'bp', { ...bp('bp-fast', '2026-07-02', 122), clientTs: Date.now() + 3600_000 });
    expect(await b.sync.flushConfirmed(ctx)).toBe(true);
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(IDS)).toEqual(['bp-1', 'bp-fast']);
    const window = await boot({ sync: { ...a.sync, requestFreshDrain: async (...args) => {
      b.use();
      await b.sync.writeRecord(ctx, 'bp', { ...bp('bp-new', '2026-07-03', 123), clientTs: Date.now() + 1000 });
      expect(await b.sync.flushConfirmed(ctx)).toBe(true);
      a.use();
      return a.sync.requestFreshDrain(...args);
    } } }, ctx);
    expect(await window.CloudVault.importAll(FILE, {})).toEqual({ upload: 'synced' });
    const ids = await (await fresh()).ids(IDS);
    expect(ids).toHaveLength(2); // and the file's
    expect(ids).toContain('bp-new');
  });

  // The conversion's rows go out as ordinary ops, which would reach the account
  // even if the import never does.
  it.each([[503, 'retrying', 0], [401, 'auth', 0], [0, 'synced', 1]])('converts legacy sleep only once the import is uploaded (%s → %s)', async (status, upload, times) => {
    const { server, ctx } = await setup();
    const a = await device(server, ctx);
    const unifyLegacy = vi.fn(async () => {});
    const window = await boot(a, ctx, undefined, { '/domain/vitals.js': { createVitalsDomain: () => ({ unifyLegacy }) } });
    server.snapshotStatus = status;
    expect(await window.CloudVault.importAll(FILE, {})).toEqual({ upload });
    expect(unifyLegacy).toHaveBeenCalledTimes(times);
  });

  // The page syncs while importAll waits between its replace and the upload (a
  // wake) and finds another device's restore there.
  it.each([['a restore', {}], ['a move', { source: 'move' }], ['a merge', { mode: 'merge' }]])('%s that a sync right after the replace finds overtaken says so', async (_what, opts) => {
    const { server, ctx, b, fresh } = await setup();
    const a = await device(server, ctx);
    let first = true;
    const window = await boot({ sync: { ...a.sync, evictTags: async () => {
      if (!first) return;
      first = false;
      b.use();
      expect(await uploadStore(b.sync, ctx)).toBe('synced');
      a.use();
      await a.sync.pullOnOpen(ctx);
    } } }, ctx);
    expect(await window.CloudVault.importAll(FILE, opts)).toEqual({ upload: 'overtaken' });
    expect(await a.sync.importWasOvertaken()).toBe(true);
    expect(await a.ids(IDS)).toEqual(await (await fresh()).ids(IDS));
  });

  // An older version's restore waits, and B compacted before it: this version
  // can't tell what A missed and loads the account. A new one starts clean.
  it.each([['restore', {}, ['bp-0', 'inboxkey'], false], ['merge', { mode: 'merge' }, ['bp-0', 'bp-1', 'bp-2', 'inboxkey'], true]])('a new %s over an older version\'s overtaken one uploads', async (_what, opts, left, told) => {
    const { server, ctx, b, saveOnB, fresh } = await setup();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    await saveOnB();
    expect(await uploadStore(b.sync, ctx)).toBe('synced');
    a.use();
    await a.sync.replaceAllRecords((here) => ({ records: [...here, { ...bp('bp-old', '2026-05-01', 119), recordType: 'bp' }] }));
    const db = await new Promise((resolve) => { const r = indexedDB.open('medtracker-cloud'); r.onsuccess = () => resolve(r.result); });
    const tx = db.transaction('sync_meta', 'readwrite');
    tx.objectStore('sync_meta').put(true, 'forceSnapshotPending');
    await new Promise((resolve) => { tx.oncomplete = resolve; });
    db.close();
    const window = await boot({ sync: { ...a.sync, startReconnectAutoDrain: () => () => {}, pullOnOpen: async () => {} } }, ctx);
    expect(await window.CloudVault.importAll(FILE, opts)).toEqual({ upload: 'synced' });
    expect((await (await fresh()).ids(IDS)).map((id) => (/^bp-\d{6,}$/.test(id) ? 'bp-0' : id)).sort()).toEqual(left); // the file's row gets an id of its own
    a.use();
    expect(await a.sync.importWasOvertaken()).toBe(told); // bp-old is in neither
  });

  // Another tab of this device pulls B's entry between importAll's last look at
  // the store and its replace: it was saved after the restore began and stands.
  it.each([['a restore', {}, ['bp-0', 'bp-2', 'inboxkey']], ['a merge', { mode: 'merge' }, ['bp-0', 'bp-1', 'bp-2', 'inboxkey']]])('%s starts over when another tab pulled just before the replace', async (_what, opts, left) => {
    const { server, ctx, b, fresh } = await setup();
    const a = await device(server, ctx);
    let calls = 0;
    const window = await boot({ sync: { ...a.sync, replaceAllRecords: async (input, options) => a.sync.replaceAllRecords(async (here) => {
      const out = await input(here);
      if (++calls === 1) {
        b.use();
        await b.sync.writeRecord(ctx, 'bp', { ...bp('bp-2', '2026-07-02', 122), clientTs: Date.now() + 1000 });
        await b.sync.writeRecord(ctx, 'inboxkey', { recordId: 'inboxkey', clientTs: 2, deleted: false, privateKey: 'AA==' });
        expect(await b.sync.flushConfirmed(ctx)).toBe(true);
        await (await device(server, ctx, a.idb)).sync.pullOnOpen(ctx);
        a.use();
      }
      return out;
    }, options) } }, ctx);
    expect(await window.CloudVault.importAll(FILE, opts)).toEqual({ upload: 'synced' });
    expect(calls).toBe(2);
    expect((await (await fresh()).ids(IDS)).map((id) => (/^bp-\d{6,}$/.test(id) ? 'bp-0' : id)).sort()).toEqual(left); // the file's row gets an id of its own
  });

  // Another device's restore landed first: the next open loads the account and
  // says so, until OK is tapped.
  it('says that the restored records were not uploaded, again at every open until OK', async () => {
    const { server, ctx, b } = await setup();
    const a = await device(server, ctx);
    const window = await boot(a, ctx);
    server.snapshotStatus = 503;
    expect(await window.CloudVault.importAll(FILE, {})).toEqual({ upload: 'retrying' });
    server.snapshotStatus = 0;
    b.use();
    await b.sync.pullOnOpen(ctx);
    expect(await uploadStore(b.sync, ctx)).toBe('synced');

    // The account can't load: no notice yet.
    let safeAlert = vi.fn(() => new Promise(() => {})); // open, never tapped
    server.opsDown = true;
    let next = await device(server, ctx, a.idb);
    await boot(next, ctx, safeAlert);
    await next.sync.pullOnOpen(ctx);
    await new Promise((r) => setTimeout(r, 50));
    expect(safeAlert).not.toHaveBeenCalled();
    server.opsDown = false;

    next = await device(server, ctx, a.idb);
    await boot(next, ctx, safeAlert);
    await vi.waitFor(() => expect(safeAlert).toHaveBeenCalledTimes(1));
    expect(await next.ids(IDS)).toEqual(['bp-1']);
    expect(safeAlert).toHaveBeenCalledWith(
      'Your account was changed on another device. This device now shows it as it is there, and the records you restored or moved here may not be in it.\n\n'
      + 'Check your records first. If something is missing, the backup file or copy they came from was not changed.',
      { title: 'Records may be missing', tone: 'info' },
    );

    safeAlert = vi.fn(async () => {}); // OK
    next = await device(server, ctx, a.idb);
    await boot(next, ctx, safeAlert);
    await vi.waitFor(async () => expect(await next.sync.importWasOvertaken()).toBe(false));
    expect(safeAlert).toHaveBeenCalledTimes(1);

    next = await device(server, ctx, a.idb);
    await boot(next, ctx, safeAlert);
    await next.sync.pullOnOpen(ctx);
    await new Promise((r) => setTimeout(r, 50));
    expect(safeAlert).toHaveBeenCalledTimes(1);
  });
});

describe('CloudVault.importAll data-loss guard (null cursor)', () => {
  // A full-vault import wipes the local store then re-inserts. If bootstrap
  // never reached the server (localLastSeq null), forceSnapshot no-ops (no
  // propagation, no retry marker) and the next open re-bootstraps the stale
  // server snapshot over the import. importAll must refuse to wipe until the
  // account cursor exists — throwing so importexport.js skips the reload.
  function syncModule(overrides) {
    const calls = { replaceAllRecords: 0, forceSnapshot: 0, order: [] };
    const mod = {
        pullOnOpen: async () => {},
        startReconnectAutoDrain: () => () => {},
        getSyncStatus: async () => ({ authExpired: false }),
        readAllLiveRecords: async () => [],
        readAllRawRecords: async () => [],
        healMarkedStore: async () => true,
        requestFreshDrain: async () => true, // the pull reached the end
        importWasOvertaken: async () => false,
        // importAll passes a function of the current rows (read inside the
        // records lock); readAllRawRecords stands in for those rows here.
        replaceAllRecords: async (input, opts) => {
          calls.replaceAllRecords += 1;
          calls.replaceOpts = opts;
          if (typeof input === 'function') {
            calls.computed = await input(await mod.readAllRawRecords());
            calls.replaced = calls.computed.records;
          } else {
            calls.replaced = input;
          }
          calls.order.push('replace');
        },
        forceSnapshot: async () => { calls.forceSnapshot += 1; calls.order.push('snapshot'); },
        allRecordTags,
        // The real sync.js evictTags (window.DataStore.invalidateTags, never
        // rejects), with its place in the order recorded.
        evictTags: async (tags, win) => { calls.order.push('evict'); return evictTags(tags, win); },
        ...overrides,
    };
    return { calls, mod };
  }
  const MANAGED = new Set(['note', 'bp']);
  const VAULT_MOD = { vaultToRecords: () => [], managedTypesForImport: () => MANAGED, mergeRecords: realVault.mergeRecords };
  const VAULT_JSON = '{"format":"medtracker-vault","version":1,"data":{}}';

  async function bootWithSync(sync) {
    const { window } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
        'sync.js': sync.mod,
        '/domain/vault.js': VAULT_MOD,
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    return window;
  }

  it('throws and never wipes when the device is not bootstrapped', async () => {
    const sync = syncModule({ isBootstrapped: async () => false });
    const window = await bootWithSync(sync);
    await expect(window.CloudVault.importAll(VAULT_JSON)).rejects.toThrow(/Sync not ready/);
    expect(sync.calls.replaceAllRecords).toBe(0);
    expect(sync.calls.forceSnapshot).toBe(0);
  });

  // bd med-w614: a store marked incomplete. Against the real sync.js:
  // sync.test.js "a restore on a marked store".
  it.each([
    ['the server cannot be reached: a merge is refused', false, 'merge', 'This device couldn\'t load all of your account\'s records yet, so nothing was merged. Your account is not changed.'],
    ['the server cannot be reached: a replace is refused', false, 'replace', /^Nothing was replaced\. This device must first load/],
    ['the saved state stays unreadable: a merge is refused', true, 'merge', /so nothing was merged/],
    ['the saved state stays unreadable: a replace goes through', true, 'replace', null],
  ])('a store marked incomplete, %s', async (_what, healed, mode, refused) => {
    const sync = syncModule({
      isBootstrapped: async () => true,
      healMarkedStore: async () => healed,
      getSyncStatus: async () => ({ authExpired: false, integrityErrors: 1 }),
    });
    const window = await bootWithSync(sync);
    const run = window.CloudVault.importAll(VAULT_JSON, { mode });
    if (refused) await expect(run).rejects.toThrow(refused); else await run;
    expect(sync.calls.order).toEqual(refused ? [] : ['replace', 'evict', 'snapshot', 'evict']);
  });

  // The same with the real sync.js: B's saved state holds the mailbox key, which
  // no backup file carries, and this device could not read that saved state.
  describe('a replace on a device that could not read the saved state', () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); });

    async function markedDevice({ opened = true, stub = {} } = {}) {
      const server = syncServer();
      const ctx = await fixtureAccount();
      const b = await device(server, ctx);
      await b.sync.pullOnOpen(ctx);
      await b.sync.writeRecord(ctx, 'inboxkey', { recordId: 'inboxkey', clientTs: 1, deleted: false, key: 'k' });
      await b.sync.writeRecord(ctx, 'bp', { recordId: 'bp-1', clientTs: 1, deleted: false, systolic: 120, diastolic: 80 });
      expect(await b.sync.flushConfirmed(ctx)).toBe(true);
      expect(await uploadStore(b.sync, ctx)).toBe('synced');
      server.snapshotGarbled = true;
      const a = await device(server, ctx);
      if (!opened) vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); }); // the app starts offline
      const { window } = await runBoot({
        modules: {
          'unlock.js': { warmUnlock: async () => ctx },
          'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
          'sync.js': { ...a.sync, startReconnectAutoDrain: () => () => {}, ...stub },
          '/domain/vault.js': realVault,
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      if (opened) await a.sync.pullOnOpen(ctx);
      else await vi.waitFor(async () => expect((await a.sync.getSyncStatus(ctx)).offline).toBe(true));
      expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(opened ? 1 : 0);
      vi.stubGlobal('fetch', server.fetch);
      const idb = indexedDB;
      return { server, ctx, a: { ...a, use: () => vi.stubGlobal('indexedDB', idb) }, b, importAll: (opts, file = VAULT_JSON) => window.CloudVault.importAll(file, opts) };
    }

    it('readable by now: loaded first, so the mailbox key stays on the server and on B', async () => {
      const { server, ctx, b, importAll } = await markedDevice();
      server.snapshotGarbled = false;
      expect((await importAll()).upload).toBe('synced');
      b.use();
      await b.sync.pullOnOpen(ctx);
      expect(await b.ids(/^(inboxkey|bp-1)$/)).toEqual(['inboxkey']);
      const c = await device(server, ctx);
      await c.sync.pullOnOpen(ctx);
      expect(await c.ids(/^(inboxkey|bp-1)$/)).toEqual(['inboxkey']);
    });

    it('offline: refused, nothing changed', async () => {
      const { server, ctx, a, importAll } = await markedDevice();
      await a.sync.writeRecord(ctx, 'bp', { recordId: 'bp-2', clientTs: 2, deleted: false, systolic: 120, diastolic: 80 });
      const before = [...server.snapshots];
      vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
      await expect(importAll()).rejects.toMatchObject({ alertTitle: 'Backup not restored' });
      vi.stubGlobal('fetch', async () => new Response('{"snapshot_seq":')); // breaks off
      await expect(importAll()).rejects.toMatchObject({ alertTitle: 'Backup not restored' });
      expect(await a.ids(/^bp-/)).toEqual(['bp-2']);
      expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ integrityErrors: 1, importPending: false });
      expect(server.snapshots).toEqual(before);
    });

    describe('the import is the first to load the account, unreadable', () => {
      async function first() {
        const m = await markedDevice({ opened: false });
        m.server.requests.length = 0;
        const later = Date.now() + 3600_000; // past the bootstrap backoff
        vi.spyOn(Date, 'now').mockImplementation(() => later);
        return m;
      }

      it('a merge is refused', async () => {
        const { server, ctx, a, importAll } = await first();
        const before = [...server.snapshots];
        await expect(importAll({ mode: 'merge' })).rejects.toThrow(/so nothing was merged/);
        expect(server.requests).toContain('GET snapshot');
        expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(1);
        expect(server.snapshots).toEqual(before);
      });

      it('a replace keeps what the readable changes above it hold', async () => {
        const { server, ctx, a, b, importAll } = await first();
        b.use();
        await b.sync.writeRecord(ctx, 'voiceprovisioning', { recordId: 'voiceprovisioning', clientTs: 1, deleted: false, token: 't' });
        expect(await b.sync.flushConfirmed(ctx)).toBe(true);
        a.use();
        expect((await importAll()).upload).toBe('synced');
        server.snapshotGarbled = false;
        const c = await device(server, ctx);
        await c.sync.pullOnOpen(ctx);
        expect(await c.ids(/^voiceprovisioning$/)).toEqual(['voiceprovisioning']);
      });
    });

    // Restored here and refused by the server for good: this device has the only copy.
    describe('a restore the server refused', () => {
      const BACKUP = JSON.stringify({ format: 'medtracker-vault', version: 1, data: { diary: { notes: [{ content: 'only here', created_at: '2026-07-01T10:00:00Z' }] } } });
      const texts = async (d, ctx) => (await d.sync.readAllLiveRecords(ctx)).filter((r) => r.recordType === 'note').map((r) => r.content);

      async function refused() {
        const m = await markedDevice();
        m.server.snapshotStatus = 400; // too large: PostSnapshot, internal/cloudserver/sync.go
        expect((await m.importAll({}, BACKUP)).upload).toBe('rejected');
        expect(await texts(m.a, m.ctx)).toEqual(['only here']);
        m.server.snapshotGarbled = false; // a reload would succeed now
        return m;
      }
      async function restart(m) {
        m.a.use();
        const idb = indexedDB;
        const again = await device(m.server, m.ctx);
        vi.stubGlobal('indexedDB', idb);
        return again;
      }

      it('stays at the next start, and is still called local-only', async () => {
        const m = await refused();
        const again = await restart(m);
        await again.sync.pullOnOpen(m.ctx);
        expect(await texts(again, m.ctx)).toEqual(['only here']);
        expect(await again.sync.getSyncStatus(m.ctx)).toMatchObject({ importRejected: true });
        expect(await again.sync.describeSyncStatus(m.ctx)).not.toContain('close the app and open it again'); // it would not help
      });

      it('stays when a second replace is refused offline', async () => {
        const m = await refused();
        vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
        await expect(m.importAll()).rejects.toMatchObject({ alertTitle: 'Backup not restored' });
        vi.stubGlobal('fetch', async () => new Response('{"snapshot_seq":')); // breaks off
        await expect(m.importAll()).rejects.toMatchObject({ alertTitle: 'Backup not restored' });
        expect(await texts(m.a, m.ctx)).toEqual(['only here']);
        expect(await m.a.sync.getSyncStatus(m.ctx)).toMatchObject({ importRejected: true });
      });

      it('stays when a merge is refused', async () => {
        const m = await refused();
        await expect(m.importAll({ mode: 'merge' })).rejects.toThrow(/so nothing was merged/);
        expect(await texts(m.a, m.ctx)).toEqual(['only here']);
      });

      it('a second replace that lands keeps the mailbox key', async () => {
        const m = await refused();
        m.server.snapshotStatus = 0;
        expect((await m.importAll()).upload).toBe('synced');
        const c = await device(m.server, m.ctx);
        await c.sync.pullOnOpen(m.ctx);
        expect(await c.ids(/^(inboxkey|bp-1)$/)).toEqual(['inboxkey']);
        expect(await texts(c, m.ctx)).toEqual([]);
      });

      // Another tab loads a newer saved state while the import runs, and the
      // answer arrives damaged: the store is incomplete after all.
      const KEYS = ['inboxkey', 'inboxkey-2'];
      it.each([
        ['replace', 'healMarkedStore', false, 'synced', KEYS],
        ['replace', 'replaceAllRecords', false, 'synced', KEYS],
        ['replace', 'replaceAllRecords', false, 'synced', KEYS, true],
        ['merge', 'replaceAllRecords', false, 'synced', ['bp-1', ...KEYS]],
        ['merge', 'replaceAllRecords', true, /so nothing was merged/, ['bp-1', ...KEYS]],
      ])('a %s loses nothing when another tab marks the store incomplete around %s (still unreadable: %s) → %s', async (mode, step, stays, outcome, left, before = false) => {
        let real;
        let hook = null;
        const wrapped = (name) => async (...args) => {
          const run = hook;
          if (name !== step || !run) return real[name](...args);
          hook = null;
          if (name !== 'healMarkedStore') { await run(); return real[name](...args); }
          const healed = await real[name](...args); // right after it
          await run();
          return healed;
        };
        const stub = Object.fromEntries(['healMarkedStore', 'replaceAllRecords'].map((n) => [n, wrapped(n)]));
        const m = await markedDevice({ stub });
        real = m.a.sync;
        const idb = indexedDB;
        m.server.snapshotGarbled = before; // was marked already, by the older saved state
        hook = async () => {
          m.b.use();
          await m.b.sync.writeRecord(m.ctx, 'inboxkey', { recordId: 'inboxkey-2', clientTs: 1, deleted: false, key: 'k2' });
          expect(await uploadStore(m.b.sync, m.ctx)).toBe('synced');
          m.server.snapshotGarbled = true;
          await (await device(m.server, m.ctx, idb)).sync.pullOnOpen(m.ctx);
          m.server.snapshotGarbled = stays;
        };
        const run = m.importAll({ mode });
        if (stays) await expect(run).rejects.toThrow(outcome); else expect((await run).upload).toBe(outcome);
        expect(hook).toBe(null);
        m.server.snapshotGarbled = false;
        const c = await device(m.server, m.ctx);
        await c.sync.pullOnOpen(m.ctx);
        expect(await c.ids(/^(inboxkey.*|bp-1)$/)).toEqual(left);
      });

      // A marker as an older version left it: no importHonest.
      const oldMarker = async (patch = {}) => {
        const db = await new Promise((resolve) => { const r = indexedDB.open('medtracker-cloud'); r.onsuccess = () => resolve(r.result); });
        const tx = db.transaction('sync_meta', 'readwrite');
        for (const [key, value] of Object.entries({ forceSnapshotPending: true, ...patch })) tx.objectStore('sync_meta').put(value, key);
        await new Promise((resolve) => { tx.oncomplete = resolve; });
        db.close();
      };
      const REFUSED = { importRejected: true, snapshotError: { status: 413, at: 1 } }; // its bump: the vault was full

      it.each([
        ['still waits', {}],
        ['the server refused', REFUSED],
      ])('a replace over an import that %s keeps the mailbox key', async (_what, marker) => {
        const m = await markedDevice();
        m.a.use();
        await oldMarker(marker);
        m.server.snapshotGarbled = false;
        expect((await m.importAll()).upload).toBe('synced');
        const c = await device(m.server, m.ctx);
        await c.sync.pullOnOpen(m.ctx);
        expect(await c.ids(/^(inboxkey|bp-1)$/)).toEqual(['inboxkey']);
      });

      it('made in one tab while another starts, whichever status read it lands after: stays', async () => {
        const get = IDBObjectStore.prototype.get;
        for (let nth = 1; nth <= 6; nth += 1) {
          const m = await markedDevice();
          const again = await restart(m);
          m.server.snapshotGarbled = false;
          let reads = 0;
          IDBObjectStore.prototype.get = function patched(key) {
            const req = get.call(this, key);
            if (key === 'importRejected' && ++reads === nth) { // readMeta's last key
              const tx = this.transaction.db.transaction(['records', 'sync_meta'], 'readwrite'); // queued right behind that read
              tx.objectStore('records').clear();
              tx.objectStore('records').put({ recordId: 'note-1', recordType: 'note', clientTs: 1, deleted: false, content: 'only here' });
              tx.objectStore('sync_meta').put('another-import', 'importGen');
              tx.objectStore('sync_meta').put(true, 'importRejected');
            }
            return req;
          };
          try { await again.sync.pullOnOpen(m.ctx); } finally { IDBObjectStore.prototype.get = get; }
          expect(reads).toBeGreaterThanOrEqual(nth);
          expect(await texts(again, m.ctx), `after read ${nth}`).toEqual(['only here']);
        }
      });

      it('made in one tab while another is reloading the store: stays', async () => {
        const m = await markedDevice();
        const again = await restart(m);
        let release;
        const asked = new Promise((resolve) => {
          vi.stubGlobal('fetch', async (url, init) => {
            const res = await m.server.fetch(url, init);
            if (String(url).endsWith('/snapshot') && !init?.method && !release) await new Promise((r) => { release = r; resolve(); });
            return res;
          });
        });
        m.server.snapshotGarbled = false;
        const reload = again.sync.pullOnOpen(m.ctx);
        await asked;
        m.server.snapshotGarbled = true;
        m.server.snapshotStatus = 400;
        expect((await m.importAll({}, BACKUP)).upload).toBe('rejected');
        m.server.requests.length = 0;
        release();
        await reload;
        expect(m.server.requests).toEqual([]); // no pull over it either
        expect(await texts(again, m.ctx)).toEqual(['only here']);
      });
    });

    it('still unreadable: goes through, as the way out', async () => {
      const { server, ctx, importAll } = await markedDevice();
      expect((await importAll()).upload).toBe('synced');
      server.snapshotGarbled = false;
      const c = await device(server, ctx);
      await c.sync.pullOnOpen(ctx);
      expect((await c.sync.getSyncStatus(ctx)).integrityErrors).toBe(0);
    });
  });

  it('wipes and forces a snapshot once bootstrapped', async () => {
    const sync = syncModule({ isBootstrapped: async () => true });
    const window = await bootWithSync(sync);
    await window.CloudVault.importAll(VAULT_JSON);
    expect(sync.calls.replaceAllRecords).toBe(1);
    expect(sync.calls.forceSnapshot).toBe(1);
    // The durable retry marker must land BEFORE the destructive replace: a crash
    // in between would otherwise let the next open re-bootstrap the stale server
    // snapshot over the freshly imported records.
    expect(sync.calls.order.indexOf('mark')).toBeLessThan(sync.calls.order.indexOf('replace'));
    // ...and the replace re-arms it in its own tx (bd med-yrq1).
    expect(sync.calls.replaceOpts).toEqual({ armImport: true, incompleteAt: null });
  });

  it('a corrupt backup aborts inside the real vaultToRecords, wiping nothing (med-deq.3)', async () => {
    // No-destruction invariant with the REAL vault module: importAll calls
    // vaultToRecords BEFORE any destructive op, so a corrupt-natural-key vault
    // (unparseable sleep start_time / missing miband source_start_ms) must throw
    // there and leave every existing record untouched — no replace, no marker,
    // no pending-drop, no snapshot.
    const corrupt = [
      '{"format":"medtracker-vault","version":1,"data":{"vitals":{"sleep":[{"start_time":"not-a-date","duration_min":400}]}}}',
      '{"format":"medtracker-vault","version":1,"data":{"workouts":{"miband":[{"steps":100}]}}}',
    ];
    for (const json of corrupt) {
      const sync = syncModule({ isBootstrapped: async () => true });
      const { window } = await runBoot({
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => () => Promise.resolve(null) },
          'sync.js': sync.mod,
          '/domain/vault.js': realVault,
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      await expect(window.CloudVault.importAll(json)).rejects.toThrow(/Corrupt backup/);
      expect(sync.calls.replaceAllRecords).toBe(0);
      expect(sync.calls.forceSnapshot).toBe(0);
    }
  });

  // bd med-w6gx.37: a move that replaces the store puts the account on the EU
  // register in that same replace; no other import adds the field.
  it('a move stores med_register "eu" unless the file holds a pick or it merges; a file restore adds nothing', async () => {
    const file = (settings) => JSON.stringify({
      format: 'medtracker-vault', version: 1,
      data: { settings, medications: { items: [{ id: 1, name: 'Lipitor', dosage: '10mg', schedule: '{"type":"as_needed"}' }] } },
    });
    const register = async (settings, opts, here = []) => {
      const sync = syncModule({ isBootstrapped: async () => true, readAllRawRecords: async () => here });
      const { window } = await runBoot({
        modules: {
          'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
          'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
          'sync.js': sync.mod,
          '/domain/vault.js': realVault,
          'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
          'mcp-responder.js': { refreshResponder: () => {} },
        },
      });
      await window.CloudVault.importAll(file(settings), opts);
      expect(sync.calls.replaceAllRecords).toBe(1);
      expect(sync.calls.replaced.some((r) => r.recordType === 'medication')).toBe(true);
      return sync.calls.replaced.find((r) => r.recordType === 'settings').med_register;
    };
    const move = { source: 'move' };
    expect(await register({}, move)).toBe('eu');
    expect(await register(undefined, move)).toBe('eu');
    expect(await register({ med_register: 'uk' }, move)).toBe('eu'); // not a valid pick
    expect(await register({}, { ...move, mode: 'replace' })).toBe('eu');
    expect(await register({ med_register: 'us' }, move)).toBe('us');
    expect(await register({ med_register: 'us' }, { ...move, mode: 'replace' })).toBe('us');
    // Merge: absent stays absent, with and without a settings record here.
    const settingsHere = { recordType: 'settings', recordId: 'settings', clientTs: 5, deleted: false, timezone: 'UTC' };
    expect(await register({}, { ...move, mode: 'merge' }, [settingsHere])).toBeUndefined();
    expect(await register({}, { ...move, mode: 'merge' })).toBeUndefined();
    // ...and a pick made on the phone does not come in.
    for (const med_register of ['us', 'eu']) {
      expect(await register({ med_register }, { ...move, mode: 'merge' }, [settingsHere])).toBeUndefined();
      expect(await register({ med_register }, { ...move, mode: 'merge' })).toBeUndefined();
    }
    expect(await register({ med_register: 'us' }, { ...move, mode: 'merge' }, [{ ...settingsHere, med_register: 'eu' }])).toBe('eu');
    // Settings → Restore: a backup without the field means US, also over an
    // account that was on EU (privacy policy 3e says so).
    expect(await register({}, undefined, [{ ...settingsHere, med_register: 'eu' }])).toBeUndefined();
    expect(await register({})).toBeUndefined();
    expect(await register({}, {})).toBeUndefined();
  });

  it('takes pending managed writes out of the queue inside the replace, and no others', async () => {
    // One not flushed yet would be laid over the imported backup and later
    // flush over it. In the replace itself: one that replaces nothing keeps it.
    const row = (recordType, recordId) => ({ recordType, recordId, clientTs: 1, deleted: false });
    const sync = syncModule({ isBootstrapped: async () => true, readAllRawRecords: async () => [row('note', 'n-1'), row('nk', 'nk'), row('bp', 'bp-1')] });
    const window = await bootWithSync(sync);
    await window.CloudVault.importAll(VAULT_JSON);
    expect(sync.calls.computed.dropPendingIds).toEqual(new Set(['n-1', 'bp-1']));
    expect(sync.calls.order).toEqual(['replace', 'evict', 'snapshot', 'evict']);
  });

  // bd med-sjsa: a row cached before the import (Today's Sleep tile read an
  // empty health overview) outlived the replace and the caller's reload. Both
  // modes evict every record tag's cached read before importAll returns.
  // Boots with a fake window.DataStore over a cache map. It mirrors the real
  // DataStore.invalidateTags (data-store.js: async, drops every cached row
  // carrying one of the tags) and requestTabRefresh (refetches the visible tab;
  // here only counted). `unifyLegacy` stands in for the vitals domain's
  // conversion, which writes through the records port. The fake port mirrors
  // sync.js recordsPort's repaint contract: each put notifies through the real
  // notifyRecordsChanged with the origin the port was bound to.
  async function bootWithCache({ mode, unifyLegacy, invalidateTags } = {}) {
    let win;
    const sync = syncModule({
      isBootstrapped: async () => true,
      pulledThisSession: () => true,
      ORIGIN_UI,
      recordsPort: (_ctx, origin) => ({ put: async (type) => notifyRecordsChanged([type], origin, win) }),
    });
    const cached = new Map(allRecordTags().map((t) => [`row_${t}`, t]));
    cached.set('unrelated', 'not-a-record-tag');
    const refreshed = [];
    const { window } = await runBoot({
      setupWindow: (w) => {
        win = w;
        w.DataStore = {
          invalidateTags: invalidateTags || (async (tags) => {
            // Slow eviction: importAll must wait for it, not fire and forget.
            await new Promise((r) => setTimeout(r, 5));
            for (const [k, t] of cached) if (tags.includes(t)) cached.delete(k);
          }),
          requestTabRefresh: (tags, source) => refreshed.push(source),
        };
      },
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
        'sync.js': sync.mod,
        '/domain/vault.js': VAULT_MOD,
        '/domain/vitals.js': { createVitalsDomain: ({ records }) => ({ unifyLegacy: () => unifyLegacy(cached, records) }) },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    const result = await window.CloudVault.importAll(VAULT_JSON, { mode });
    return { cached, refreshed, sync, result };
  }

  it('leaves no cached read of any record tag behind when it returns, replace or merge, and asks for no tab refresh', async () => {
    // The tags the restore must reach, Today's Sleep/Steps ('health') included.
    expect(allRecordTags()).toEqual(expect.arrayContaining(['bp', 'weight', 'medications', 'history', 'food', 'workout', 'health', 'notes', 'settings', 'food_targets', 'feature_settings']));
    for (const mode of ['replace', 'merge']) {
      // A legacy sleep row converted: a write through the conversion's port.
      const { cached, refreshed } = await bootWithCache({ mode, unifyLegacy: async (_c, records) => { await records.put('sleep', {}); } });
      await new Promise((r) => setTimeout(r, 20)); // a fire-and-forget repaint would land by now
      expect([...cached.keys()]).toEqual(['unrelated']);
      // The caller reloads next (bd med-1qds): a refetch now would re-cache
      // during the upload, or after the last eviction.
      expect(refreshed).toEqual([]);
    }
  });

  // bd med-1qds: a read cached while the legacy conversion runs (after the
  // first eviction) is from the unconverted store; the second eviction drops
  // it, whether the conversion finished or was deferred.
  it.each([
    ['converted', async () => {}],
    ['deferred', async () => { throw new Error('conversion failed'); }],
  ])('evicts again after the legacy conversion (%s)', async (_name, outcome) => {
    for (const mode of ['replace', 'merge']) {
      const { cached, sync, result } = await bootWithCache({
        mode,
        unifyLegacy: async (c) => {
          for (const t of allRecordTags()) c.set(`recached_${t}`, t);
          await outcome();
        },
      });
      expect([...cached.keys()]).toEqual(['unrelated']);
      expect(sync.calls.order.filter((s) => s === 'evict')).toHaveLength(2);
      expect(result).toHaveProperty('upload');
    }
  });

  it('a DataStore whose invalidateTags rejects or throws does not fail the import', async () => {
    for (const invalidateTags of [async () => { throw new Error('idb gone'); }, () => { throw new Error('sync throw'); }]) {
      const { sync, result } = await bootWithCache({ unifyLegacy: async () => {}, invalidateTags });
      expect(sync.calls.forceSnapshot).toBe(1);
      expect(result).toHaveProperty('upload');
    }
  });

  // Merge (bd med-o7zq.38): the receiver keeps every row (tombstones too) and
  // gains the file's absent ones; its pending writes stay queued.
  const MINE = [
    { recordType: 'weight', recordId: 'weight-1', clientTs: 5, deleted: false, weight: 80 },
    { recordType: 'intake', recordId: 'intake-7-1', clientTs: 5, deleted: true },
  ];
  const THEIRS = [
    { recordType: 'weight', recordId: 'weight-1', clientTs: 9, deleted: false, weight: 99 },
    { recordType: 'intake', recordId: 'intake-7-1', clientTs: 9, deleted: false },
    { recordType: 'note', recordId: 'n-2', clientTs: 9, deleted: false },
  ];
  const mergeVault = { ...VAULT_MOD, vaultToRecords: () => THEIRS };

  it('merge replaces with the receiver rows plus the absent incoming ones, keeping pending', async () => {
    const sync = syncModule({ isBootstrapped: async () => true, readAllRawRecords: async () => MINE });
    const { window } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
        'sync.js': sync.mod,
        '/domain/vault.js': mergeVault,
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await window.CloudVault.importAll(VAULT_JSON, { mode: 'merge' });
    expect(sync.calls.replaced).toEqual([...MINE, THEIRS[2]]);
    expect(sync.calls.computed.dropPendingIds).toEqual(new Set());
    expect(sync.calls.order).toEqual(['replace', 'evict', 'snapshot', 'evict']);
  });

  // bd med-1kro: mergeRecords needs the merge instant and this device's zone.
  // bd med-9j4d: and which doses the file names no record id for. At 06:00
  // medicine 8's dose is one, so it settles nothing that is still ahead.
  it('merge plans a medicine from another zone from today, in this device\'s zone', async () => {
    const today = new Date().toLocaleDateString('en-CA');
    const theirs = [7, 8].flatMap((id) => [
      {
        recordType: 'medication', recordId: id, clientTs: 9, deleted: false, name: 'M', created_at: '2026-01-01T00:00:00Z',
        schedule: '{"type":"daily","times":["09:00"]}',
      },
      {
        recordType: 'intake', recordId: `intake-${id}-1`, clientTs: 9, deleted: false, medication_id: id, status: 'TAKEN',
        scheduled_at: new Date(`${today}T09:00:00+14:00`).toISOString(), tz: 'Pacific/Kiritimati',
      },
    ]);
    const sync = syncModule({ isBootstrapped: async () => true, readAllRawRecords: async () => [] });
    const { window } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
        'sync.js': sync.mod,
        '/domain/vault.js': { ...VAULT_MOD, vaultToRecords: (_, { guessed }) => { guessed.add('intake-8-1'); return theirs; } },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T06:00:00`) });
    try {
      await window.CloudVault.importAll(VAULT_JSON, { mode: 'merge' });
    } finally {
      vi.useRealTimers();
    }
    const rows = sync.calls.replaced.filter((r) => r.recordType === 'medsched');
    const planned = (id) => expect.objectContaining({ medication_id: id, merged: true, regen_floor: new Date(`${today}T00:00:00`).toISOString() });
    expect(rows).toEqual([planned(7), planned(8)]);
    expect(rows.filter((r) => r.boundary).map((r) => r.medication_id)).toEqual([7]);
  });

  // bd med-yhhj: one dose on both sides. The account's row that stands keeps its
  // queued write; the one the file's later answer replaces loses it.
  it('merge drops the pending write of a dose the file answered later, and of no other', async () => {
    const dose = (id, status, at) => ({
      recordType: 'intake', recordId: `intake-7-${id}`, clientTs: 5, deleted: false, medication_id: 7, status, rev: 1, via: 'app', acted_at: `2026-07-08T${at}:00Z`,
    });
    const mine = [dose(1, 'UNTAKEN', '08:00'), dose(2, 'UNTAKEN', '12:00')];
    const theirs = [dose(1, 'TAKEN', '10:00'), dose(2, 'TAKEN', '10:00')];
    const sync = syncModule({ isBootstrapped: async () => true, readAllRawRecords: async () => mine });
    const { window } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
        'sync.js': sync.mod,
        '/domain/vault.js': { ...VAULT_MOD, vaultToRecords: () => theirs },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await window.CloudVault.importAll(VAULT_JSON, { mode: 'merge' });
    expect(sync.calls.computed.dropPendingIds).toEqual(new Set(['intake-7-1']));
    expect(sync.calls.replaced.map((r) => [r.recordId, r.status, r.rev]).sort()).toEqual([['intake-7-1', 'TAKEN', 2], ['intake-7-2', 'UNTAKEN', 1]]);
  });

  it('merge also refuses to touch anything before the account cursor exists', async () => {
    const sync = syncModule({ isBootstrapped: async () => false, readAllRawRecords: async () => MINE });
    const window = await bootWithSync(sync);
    await expect(window.CloudVault.importAll(VAULT_JSON, { mode: 'merge' })).rejects.toThrow(/Sync not ready/);
    expect(sync.calls.order).toEqual([]);
  });

  it('a merge that adds a weight row drops pending weight writes inside the replace, so the overlay keeps the rewalked trend', async () => {
    const pendingWeight = { recordType: 'weight', recordId: 'weight-1', clientTs: 5, deleted: false, weight: 80, measured_at: '2026-07-02T08:00:00Z', weight_trend: 80 };
    const earlier = { recordType: 'weight', recordId: 'weight-0', clientTs: 9, deleted: false, weight: 100, measured_at: '2026-07-01T08:00:00Z', weight_trend: 100 };
    const sync = syncModule({ isBootstrapped: async () => true, readAllRawRecords: async () => [pendingWeight] });
    const { window } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => ({ accountId: 'a', kData: {}, kMac: {} }) },
        'apishim.js': { installApiShim: () => () => Promise.resolve(null), withMaterializationStopped: (fn) => fn() },
        'sync.js': sync.mod,
        '/domain/vault.js': { ...VAULT_MOD, vaultToRecords: () => [earlier] },
        'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
        'mcp-responder.js': { refreshResponder: () => {} },
      },
    });
    await window.CloudVault.importAll(VAULT_JSON, { mode: 'merge' });
    // Dropped inside the replace's records lock, not by a separate call.
    expect(sync.calls.computed.dropPendingIds).toEqual(new Set(['weight-1']));
    expect(sync.calls.order).toEqual(['replace', 'evict', 'snapshot', 'evict']);
    expect(sync.calls.replaced.find((r) => r.recordId === 'weight-1').weight_trend).toBe(98);
  });
});

describe('cloud-boot early service worker registration (med-gvk.1)', () => {
  // The SW warms + serves the offline app shell with zero network on the
  // critical path. Registering it at module top — before the unlock/sync gates
  // and OUTSIDE med-gvk.2's detached background sync — establishes the cache on
  // first paint, not only after a fully successful boot. It must never gate the
  // mount (MedTrackerCloudReady).
  let priorNavigator;
  afterEach(() => { Object.defineProperty(globalThis, 'navigator', {value: priorNavigator, configurable: true, writable: true}) });

  it('registers /sw.js before the unlock gate and does not block MedTrackerCloudReady', async () => {
    priorNavigator = globalThis.navigator;
    const order = [];
    const register = (url) => {
      order.push('register:' + url);
      // A promise that NEVER resolves: if boot awaited it, MedTrackerCloudReady
      // would hang and this test would time out. It resolving here proves the
      // registration is off the critical path.
      return new Promise(() => {});
    };
    Object.defineProperty(globalThis, 'navigator', {value: { serviceWorker: { register, controller: null, addEventListener() {} } }, configurable: true, writable: true})

    const { location } = await runBoot({
      modules: {
        'unlock.js': { warmUnlock: async () => { order.push('warmUnlock'); return null; } },
      },
    });

    // Fired at module eval, BEFORE the warm-unlock gate ran.
    expect(order[0]).toBe('register:/sw.js');
    expect(order.indexOf('register:/sw.js')).toBeLessThan(order.indexOf('warmUnlock'));
    // Boot completed (redirect resolved) even though register() never settled.
    expect(location.href).toBe('/unlock');
  });

  it('reloads on controllerchange only when an existing controller was replaced (med-7gw)', async () => {
    // First install: no prior controller. activate's clients.claim() fires
    // controllerchange, but the page must NOT reload (it is already showing the
    // fresh version).
    priorNavigator = globalThis.navigator;
    let firstHandler;
    globalThis.navigator = {
      serviceWorker: {
        controller: null, // first-ever install
        register: () => Promise.resolve({ waiting: null }),
        addEventListener: (type, fn) => { if (type === 'controllerchange') firstHandler = fn; },
      },
    };
    const first = await runBoot({ modules: { 'unlock.js': { warmUnlock: async () => null } } });
    first.location.reload = () => { first.location.href = 'RELOADED'; };
    firstHandler();
    expect(first.location.href).toBe('/unlock'); // no reload on first install

    // med-s8q0: the update banner's Reload marked this page (claimed after
    // boot) before SKIP_WAITING: that change is the banner's, reload once.
    let reloadsAfterMark = 0;
    first.location.reload = () => { reloadsAfterMark++; };
    first.window.document = { documentElement: { hasAttribute: (name) => name === 'data-cloud-update-requested' } };
    firstHandler();
    firstHandler();
    expect(reloadsAfterMark).toBe(1);

    // Update: a controller already ran this page. controllerchange (post
    // SKIP_WAITING) reloads exactly once, even if it fires twice.
    let updateHandler;
    globalThis.navigator = {
      serviceWorker: {
        controller: {}, // an existing SW controls the page
        register: () => Promise.resolve({ waiting: null }),
        addEventListener: (type, fn) => { if (type === 'controllerchange') updateHandler = fn; },
      },
    };
    const upd = await runBoot({ modules: { 'unlock.js': { warmUnlock: async () => null } } });
    let reloads = 0;
    upd.location.reload = () => { reloads++; };
    updateHandler();
    updateHandler();
    expect(reloads).toBe(1); // guarded against a double reload
  });

  it('skips registration when serviceWorker is unavailable, and boot still proceeds', async () => {
    priorNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {value: {}, configurable: true, writable: true}) // no serviceWorker
    const { location } = await runBoot({
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    expect(location.href).toBe('/unlock');
  });

  it('coordinates the REAL boot controllerchange handler with provider handoff before activation', async () => {
    priorNavigator = globalThis.navigator;
    const dom = new JSDOM('<html></html>');
    const sw = new dom.window.EventTarget();
    const old = { postMessage() {} }; // deployed older worker has no capability reply
    sw.controller = old;
    let next;
    next = { state: 'installed', postMessage(message, ports) {
      if (message.type === 'PROVIDER_RELOAD_CAPABILITY') ports[0].postMessage({ type: message.type, version: 1 });
      if (message.type === 'SKIP_WAITING') {
        sw.controller = next;
        sw.dispatchEvent(new dom.window.Event('controllerchange'));
      }
    } };
    const registration = { waiting: null, update: vi.fn(async () => { registration.waiting = next; }) };
    sw.register = async () => registration;
    sw.getRegistration = async () => registration;
    globalThis.navigator = { serviceWorker: sw };
    const replace = vi.fn();
    const booted = await runBoot({
      setupWindow(win) {
        win.document = dom.window.document; win.CustomEvent = dom.window.CustomEvent;
        win.navigator = globalThis.navigator;
        win.location = { origin: 'https://account.example', href: 'https://account.example/', replace };
      },
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    booted.location.reload = vi.fn();
    const commit = vi.fn(() => true);
    expect(await reloadProviderDocument({ win: booted.window, onCommit: commit })).toBe(true);
    expect(commit).toHaveBeenCalledOnce();
    expect(sw.controller).toBe(next);
    expect(registration.update).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledExactlyOnceWith('https://account.example/?__wg_provider_reload=1');
    expect(booted.location.reload).not.toHaveBeenCalled();
    dom.window.close();
  });

  it('an edit during real preparation aborts before skip and keeps unrelated update policy', async () => {
    priorNavigator = globalThis.navigator;
    const dom = new JSDOM('<html></html>');
    const sw = new dom.window.EventTarget();
    sw.controller = { postMessage() {} };
    let dirty = false;
    const next = new dom.window.EventTarget(); next.state = 'installed';
    next.postMessage = vi.fn((message, ports) => {
      if (message.type === 'PROVIDER_RELOAD_CAPABILITY') {
        dirty = true;
        ports[0].postMessage({ type: message.type, version: 1 });
      }
    });
    const registration = { waiting: next, update: async () => {} };
    sw.register = async () => registration; sw.getRegistration = async () => registration;
    globalThis.navigator = { serviceWorker: sw };
    const replace = vi.fn();
    const booted = await runBoot({ setupWindow(win) {
      win.document = dom.window.document; win.CustomEvent = dom.window.CustomEvent; win.navigator = globalThis.navigator;
      win.location = { origin: 'https://account.example', href: 'https://account.example/', replace };
    }, modules: { 'unlock.js': { warmUnlock: async () => null } } });
    booted.location.reload = vi.fn();
    const commit = vi.fn(() => true);
    expect(await reloadProviderDocument({ win: booted.window, isCurrent: () => !dirty, onCommit: commit })).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(next.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(replace).not.toHaveBeenCalled();
    sw.controller = {}; sw.dispatchEvent(new dom.window.Event('controllerchange'));
    expect(booted.location.reload).toHaveBeenCalledOnce();
    dom.window.close();
  });

  it('keeps late activation committed, coalesces Retry and immediately marks exactly one navigation on claim', async () => {
    priorNavigator = globalThis.navigator;
    const env = loadFrontendEnv();
    const domWindow = env.window;
    const sw = new domWindow.EventTarget();
    const old = new domWindow.EventTarget(); old.state = 'activated'; old.postMessage = () => {};
    const next = new domWindow.EventTarget(); next.state = 'installed';
    const skipWaiting = vi.fn();
    next.postMessage = (message, ports) => {
      if (message.type === 'PROVIDER_RELOAD_CAPABILITY') ports[0].postMessage({ type: message.type, version: 1 });
      if (message.type === 'SKIP_WAITING') skipWaiting(); // activation finishes after the helper times out
    };
    const registration = { waiting: null, update: async () => { registration.waiting = next; } };
    sw.controller = old; sw.register = async () => registration; sw.getRegistration = async () => registration;
    globalThis.navigator = { serviceWorker: sw };
    const replace = vi.fn();
    const flush = vi.fn();
    const booted = await runBoot({
      setupWindow(win) {
        win.document = env.document; win.CustomEvent = domWindow.CustomEvent;
        win.navigator = globalThis.navigator; win.flushPendingDelete = flush;
        win.location = { origin: 'https://account.example', href: 'https://account.example/', replace };
      }, modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    booted.location.reload = vi.fn();
    const realTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => realTimeout(fn, ms === 500 ? 10 : ms === 20000 ? 300 : ms, ...args));
    try {
      const commit = vi.fn(() => true);
      const pending = vi.fn();
      expect(await reloadProviderDocument({ win: booted.window, onCommit: commit, onPending: pending })).toMatchObject({ state: 'committed' });
      expect(skipWaiting).toHaveBeenCalledOnce();
      // The same still-pending actual worker belongs to the first activation;
      // a subsequent explicit retry may join it but must not stack activation.
      expect(await reloadProviderDocument({ win: booted.window })).toMatchObject({ state: 'committed' });
      expect(skipWaiting).toHaveBeenCalledOnce();
      expect(commit).toHaveBeenCalledOnce();
      expect(pending).toHaveBeenCalledTimes(2);
      const probes = next.postMessage;
      const beforeClaim = skipWaiting.mock.calls.length;
      sw.controller = next; next.state = 'activated';
      sw.dispatchEvent(new domWindow.Event('controllerchange'));
      expect(booted.location.reload).not.toHaveBeenCalled();
      // Synchronous assertion: no additional await/probe before replacement.
      expect(replace).toHaveBeenCalledExactlyOnceWith('https://account.example/?__wg_provider_reload=1');
      expect(flush).not.toHaveBeenCalled();
      expect(skipWaiting.mock.calls.length).toBe(beforeClaim);
      expect(next.postMessage).toBe(probes);
      sw.dispatchEvent(new domWindow.Event('controllerchange'));
      expect(replace).toHaveBeenCalledOnce();
      // This page is already leaving. No second ordinary navigation races it.
      sw.controller = {};
      sw.dispatchEvent(new domWindow.Event('controllerchange'));
      expect(flush).not.toHaveBeenCalled();
      expect(booted.location.reload).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); env.cleanup(); }
  });

  it('definitive redundancy wakes the owned wait so the first Retry prepares a real replacement immediately', async () => {
    priorNavigator = globalThis.navigator;
    const dom = new JSDOM('<html></html>');
    const sw = new dom.window.EventTarget();
    sw.controller = { postMessage() {} };
    const skipped = vi.fn(), replacementSkipped = vi.fn();
    const first = new dom.window.EventTarget(); first.state = 'installed';
    const next = new dom.window.EventTarget(); next.state = 'installed';
    first.postMessage = (message, ports) => {
      if (message.type === 'PROVIDER_RELOAD_CAPABILITY') ports[0].postMessage({ type: message.type, version: 1 });
      if (message.type === 'SKIP_WAITING') skipped();
    };
    next.postMessage = (message, ports) => {
      if (message.type === 'PROVIDER_RELOAD_CAPABILITY') ports[0].postMessage({ type: message.type, version: 1 });
      if (message.type === 'SKIP_WAITING') {
        replacementSkipped(); sw.controller = next; next.state = 'activated';
        sw.dispatchEvent(new dom.window.Event('controllerchange'));
      }
    };
    const registration = { waiting: first, update: vi.fn(async () => {
      if (first.state === 'redundant') registration.waiting = next;
    }) };
    sw.register = async () => registration; sw.getRegistration = async () => registration;
    globalThis.navigator = { serviceWorker: sw };
    const replace = vi.fn();
    const booted = await runBoot({ setupWindow(win) {
      win.document = dom.window.document; win.CustomEvent = dom.window.CustomEvent; win.navigator = globalThis.navigator;
      win.location = { origin: 'https://account.example', href: 'https://account.example/', replace };
    }, modules: { 'unlock.js': { warmUnlock: async () => null } } });
    booted.location.reload = vi.fn();
    const commit = vi.fn(() => true), pending = vi.fn();
    let settled = false;
    const running = reloadProviderDocument({ win: booted.window, onCommit: commit, onPending: pending });
    running.then(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(skipped).toHaveBeenCalledOnce(), { timeout: 2500 });
      expect(settled).toBe(false);
      first.state = 'redundant'; first.dispatchEvent(new dom.window.Event('statechange'));
      // This is well before the real twenty-second progress deadline.
      await vi.waitFor(() => expect(settled).toBe(true));
      const result = await running;
      expect(result.state).toBe('committed');
      expect(pending).toHaveBeenCalledOnce();
      expect(await result.retry()).toBe(true);
      expect(registration.update).toHaveBeenCalledTimes(2);
      expect(skipped).toHaveBeenCalledOnce();
      expect(replacementSkipped).toHaveBeenCalledOnce();
      expect(commit).toHaveBeenCalledOnce();
      expect(replace).toHaveBeenCalledExactlyOnceWith('https://account.example/?__wg_provider_reload=1');
      expect(booted.location.reload).not.toHaveBeenCalled();
    } finally {
      sw.controller = {}; sw.dispatchEvent(new dom.window.Event('controllerchange'));
      dom.window.close();
    }
  });

  it('retires redundant activation guards and ignores cleanup from an older UI attempt', async () => {
    priorNavigator = globalThis.navigator;
    const dom = new JSDOM('<html></html>');
    const sw = new dom.window.EventTarget();
    sw.controller = {}; sw.register = async () => ({ waiting: null });
    globalThis.navigator = { serviceWorker: sw };
    const booted = await runBoot({ setupWindow(win) { win.document = dom.window.document; }, modules: { 'unlock.js': { warmUnlock: async () => null } } });
    booted.location.reload = vi.fn();
    const first = { claim: vi.fn(), redundant: vi.fn(), supersede: vi.fn() }, second = { claim: vi.fn(), redundant: vi.fn(), supersede: vi.fn() };
    const candidate = new dom.window.EventTarget(); candidate.state = 'installed';
    first.worker = candidate; second.worker = candidate;
    const activation = { operation: first, accepted: false };
    dom.window.document.dispatchEvent(new dom.window.CustomEvent('wg:provider-reload-activation', { detail: activation }));
    const retry = { operation: second, accepted: false };
    dom.window.document.dispatchEvent(new dom.window.CustomEvent('wg:provider-reload-activation', { detail: retry }));
    expect(activation.accepted).toBe(true);
    expect(retry.accepted).toBe(false);
    candidate.state = 'redundant'; candidate.dispatchEvent(new dom.window.Event('statechange'));
    expect(first.redundant).toHaveBeenCalledOnce();
    const retired = { operation: second, accepted: false };
    dom.window.document.dispatchEvent(new dom.window.CustomEvent('wg:provider-reload-activation', { detail: retired }));
    expect(retired.accepted).toBe(true);
    dom.window.document.dispatchEvent(new dom.window.CustomEvent('wg:provider-reload-abort', { detail: { operation: first } }));
    sw.controller = {}; sw.dispatchEvent(new dom.window.Event('controllerchange'));
    expect(booted.location.reload).toHaveBeenCalledOnce();
    expect(second.supersede).toHaveBeenCalledOnce();
    dom.window.close();
  });
});

describe('cloud-boot share-plan fragment across unlock (med-uo64.3)', () => {
  it('forwards #share-plan= to /unlock when there is no cached LDK record', async () => {
    const { location } = await runBoot({
      hash: '#share-plan=p1.abc',
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    expect(location.href).toBe('/unlock#share-plan=p1.abc');
  });

  it('forwards a shared-gym #share-gym= fragment the same way (med-8j5w.3)', async () => {
    const { location } = await runBoot({
      hash: '#share-gym=g1.abc',
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    expect(location.href).toBe('/unlock#share-gym=g1.abc');
  });

  it('forwards #share-plan= to /unlock when the warm-unlock read itself throws', async () => {
    const { location } = await runBoot({
      hash: '#share-plan=p1.abc',
      modules: { 'unlock.js': () => Promise.reject(new Error('idb broken')) },
    });
    expect(location.href).toBe('/unlock#share-plan=p1.abc');
  });

  it('plain /unlock redirect carries no fragment when none was present', async () => {
    const { location } = await runBoot({
      hash: '',
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    expect(location.href).toBe('/unlock');
  });

  it('never forwards an arbitrary fragment via the share branch', async () => {
    const { location } = await runBoot({
      hash: '#other=x',
      modules: { 'unlock.js': { warmUnlock: async () => null } },
    });
    expect(location.href).toBe('/unlock');
  });
});

// bd med-nt9p.32.18: the local → cloud move pickup. The REAL cloud-boot.js body
// runs in the frontend harness window, so the pickup goes through the real
// settings.js nativeHas probe and the real importexport.js restoreVault; only
// the bridge, the dialogs and CloudVault's probe/import are stubbed.
describe('cloud-boot local → cloud move pickup (med-nt9p.32.18)', () => {
  // The golden vault (docs/vault-format.md): a stash that carries records.
  const VAULT = readFileSync(fileURLToPath(new URL('../../../../tests/fixtures/vault-v1.json', import.meta.url)), 'utf8');
  const MOVED = realVault.userContentCount(realVault.vaultToRecords(JSON.parse(VAULT), { now: Date.now() }));
  // What moveToCloud {url} stashes from a device with nothing logged (bd med-ta2n.7).
  const EMPTY_VAULT = JSON.stringify(realVault.recordsToVault([], { now: Date.now() }));
  const UNLOCKED = async () => ({ accountId: 'a', kData: {}, kMac: {} });
  let env;

  beforeEach(() => {
    allowConsoleNoise(); // location.reload is a jsdom "not implemented" error
    env = loadFrontendEnv();
  });
  afterEach(() => env.cleanup());

  async function boot({
    platform = 'android', ops = ['shell.ops', 'move.take', 'move.clear'], stash = { vault: VAULT },
    content = false, choice = 'replace', confirm = true, importAll, warmUnlock = UNLOCKED, live, pull, erase,
  } = {}) {
    const { window } = env;
    const log = [];
    const call = vi.fn(async (op) => {
      log.push(op);
      if (op === 'shell.ops') { if (!ops) throw new Error('unsupported: shell.ops'); return ops; }
      if (op === 'move.take') return stash;
      if (op === 'local.erase' && erase) return erase();
      return true;
    });
    if (platform) window.LocalNotifications = { ...window.LocalNotifications, __native: { platform, call }, copy: { device: 'phone' } };
    window.safeChoose = vi.fn(async () => { log.push('choose'); return choice; });
    window.safeConfirm = vi.fn(async () => { log.push('confirm'); return confirm; });
    window.safeAlert = vi.fn(async () => { log.push('alert'); });
    window.safeToast = vi.fn();
    let release;
    const pulled = new Promise((r) => { release = r; });
    const modules = {
      'unlock.js': { warmUnlock },
      'apishim.js': { installApiShim: () => async () => null },
      'sync.js': {
        pullOnOpen: pull || (() => pulled),
        startReconnectAutoDrain() {},
        getSyncStatus: async () => ({}),
        readAllLiveRecords: async () => live || [],
      },
      '/domain/vault.js': realVault,
    };
    const __imp = (spec) => {
      const key = spec.replace('/js/', '');
      return key in modules ? Promise.resolve(modules[key]) : Promise.reject(new Error(`unexpected import(${spec})`));
    };
    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'location', 'navigator', '__imp', SRC)(
      window, window.document, window.location, window.navigator, __imp,
    );
    await window.MedTrackerCloudReady;
    // CloudVault is cloud-boot's own; swap the two calls restoreVault makes.
    if (window.CloudVault) {
      // `live` set: the real probe over those account records instead.
      if (!live) window.CloudVault.hasUserContent = vi.fn(async () => {
        log.push('probe');
        if (content instanceof Error) throw content;
        return content;
      });
      window.CloudVault.importAll = vi.fn(async (json) => {
        log.push('importAll');
        return importAll ? importAll(json) : { upload: 'synced' };
      });
    }
    release();
    return { window, call, log };
  }
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('stash + empty account: imports with no dialog, then move.clear, then reload with a one-time toast', async () => {
    const { window, log } = await boot();
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'importAll', 'move.clear']);
    expect(window.CloudVault.importAll).toHaveBeenCalledWith(VAULT, { source: 'move' });
    expect(window.safeConfirm).not.toHaveBeenCalled();
    expect(MOVED).toBeGreaterThan(1);
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBe(String(MOVED));
    const at = Number(window.sessionStorage.getItem('wg-move-picked-at'));
    expect(Date.now() - at).toBeGreaterThanOrEqual(0);
    expect(Date.now() - at).toBeLessThan(60_000);
  });

  // bd med-ta2n.23 (twin of #1264's leave fix): the pickup's move.clear lost to
  // the 5 s box on a slow bridge, so the reloaded page found the stash again
  // and asked Merge / Replace over the records it had just imported.
  it('the reload right after a pickup clears a stash still there instead of taking it again', async () => {
    env.window.sessionStorage.setItem('wg-move-picked-up', String(MOVED));
    env.window.sessionStorage.setItem('wg-move-picked-at', String(Date.now()));
    const { window, log } = await boot({ content: true });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    await settle();
    expect(log).toEqual(['shell.ops', 'move.clear']);
    expect(window.safeChoose).not.toHaveBeenCalled();
    expect(window.safeConfirm).not.toHaveBeenCalled();
    expect(window.safeToast).toHaveBeenCalledWith(`Sync is on · ${MOVED} records are on your account`, 'success');
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBeNull();
    expect(window.sessionStorage.getItem('wg-move-picked-at')).toBeNull();
  });

  // bd med-y5xo: the account loaded without the moved records. The next page
  // says so (tellOvertaken); a copy its move.clear left behind is not offered.
  it('an overtaken pickup shows no "Sync is on" and is not offered again after the reload', async () => {
    const first = await boot({ importAll: () => ({ upload: 'overtaken' }) });
    await vi.waitFor(() => expect(first.log).toContain('move.clear'));
    expect(first.window.sessionStorage.getItem('wg-move-picked-up')).toBeNull();
    const at = first.window.sessionStorage.getItem('wg-move-picked-at');
    env.cleanup();
    env = loadFrontendEnv();
    env.window.sessionStorage.setItem('wg-move-picked-at', at);
    const { window, log } = await boot({ content: true });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    await settle();
    expect(log).toEqual(['shell.ops', 'move.clear']);
    expect(window.safeToast).not.toHaveBeenCalled();
  });

  it('a notice flag without a fresh pickup stamp still takes the stash (asks, never drops it)', async () => {
    for (const at of [null, String(Date.now() - 10 * 60 * 1000)]) {
      env.cleanup();
      env = loadFrontendEnv();
      env.window.sessionStorage.setItem('wg-move-picked-up', '3');
      if (at !== null) env.window.sessionStorage.setItem('wg-move-picked-at', at);
      const { window, log } = await boot({ content: true, choice: 'merge' });
      await vi.waitFor(() => expect(log).toContain('move.clear'));
      expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'choose', 'importAll', 'move.clear']);
      expect(window.safeChoose).toHaveBeenCalledTimes(1);
    }
  });

  // P3 · done (bd med-ta2n.7): the count the pickup moved.
  it('after the reload: "Sync is on · N records" shows once and nothing is imported again', async () => {
    env.window.sessionStorage.setItem('wg-move-picked-up', '43');
    const { window, log } = await boot({ stash: null });
    await vi.waitFor(() => expect(log).toContain('move.take'));
    await settle();
    expect(window.safeToast).toHaveBeenCalledWith('Sync is on · 43 records are on your account', 'success');
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBeNull();
    expect(log).not.toContain('importAll');
    expect(log).not.toContain('move.clear');
  });

  it('the toast says "record is" for one', async () => {
    env.window.sessionStorage.setItem('wg-move-picked-up', '1');
    const { window, log } = await boot({ stash: null });
    await vi.waitFor(() => expect(log).toContain('move.take'));
    await settle();
    expect(window.safeToast).toHaveBeenCalledWith('Sync is on · 1 record is on your account', 'success');
  });

  // #1244 breakage review: moveToCloud {url} always stashes, so a device with
  // nothing logged stashes an empty vault. It moves nothing: dropped, never
  // offered as a Merge/Replace to an account with records.
  it('a stash with no user content + an account with records: move.clear, no dialog, no import', async () => {
    const { window, log } = await boot({ stash: { vault: EMPTY_VAULT }, content: true });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    await settle();
    expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'move.clear']);
    expect(window.safeChoose).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBeNull();
  });

  // #1248 breakage review: an unknown account (offline / failed pull →
  // undefined, or a throw) must not drop the stash's settings and keys.
  it.each([
    // null: boot()'s default would turn undefined into false; the pickup
    // treats both the same (only true / false act).
    ['an unknown answer (offline)', null],
    ['a throwing probe', new Error('pull failed')],
  ])('a stash with no user content + %s: the stash is kept, nothing imported', async (_, content) => {
    const { window, log } = await boot({ stash: { vault: EMPTY_VAULT }, content });
    await vi.waitFor(() => expect(log).toContain('probe'));
    await settle();
    expect(log).toEqual(['shell.ops', 'move.take', 'probe']);
    expect(window.safeChoose).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBeNull();
  });

  // Settings, features and keys still move into an empty account, silently.
  it('a stash with no user content + an empty account: imported with no dialog, then "Sync is on"', async () => {
    const { window, log } = await boot({ stash: { vault: EMPTY_VAULT } });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'probe', 'importAll', 'move.clear']);
    expect(window.safeChoose).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBe('0');
  });

  it('after the reload of a records-free move: the toast says "Sync is on"', async () => {
    env.window.sessionStorage.setItem('wg-move-picked-up', '0');
    const { window, log } = await boot({ stash: null });
    await vi.waitFor(() => expect(log).toContain('move.take'));
    await settle();
    expect(window.safeToast).toHaveBeenCalledWith('Sync is on', 'success');
  });

  // A fresh account holds only what signup and the first run wrote (bd
  // med-o7zq.37): the real probe finds nothing at stake, so no confirm.
  it('stash + fresh account with only settings and onboarding records: no dialog', async () => {
    const rec = (recordType) => ({ recordType, recordId: recordType, clientTs: 1, deleted: false });
    const live = ['settings', 'features', 'integrations', 'taborder', 'firstrun'].map(rec);
    const { window, log } = await boot({ live });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    expect(log).toEqual(['shell.ops', 'move.take', 'importAll', 'move.clear']);
    expect(window.safeConfirm).not.toHaveBeenCalled();
  });

  it('works the same on an iOS shell that lists move.take', async () => {
    const { log } = await boot({ platform: 'ios' });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
  });

  // bd med-o7zq.38: an account with content offers Merge / Replace / Cancel.
  it('stash + account with content: Replace, confirmed with typed REPLACE, replaces the account', async () => {
    const { window, log } = await boot({ content: true });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'choose', 'confirm', 'importAll', 'move.clear']);
    expect(window.safeChoose.mock.calls[0][2]).toMatchObject({ title: 'Records already in your account', confirmLabel: 'Continue', selected: 'merge' });
    expect(window.safeConfirm.mock.calls[0][2]).toMatchObject({ destructive: true, confirmLabel: 'Replace', typedConfirm: 'REPLACE' });
    expect(window.CloudVault.importAll).toHaveBeenCalledWith(VAULT, { mode: 'replace', source: 'move' });
  });

  it('stash + account with content: Merge imports with no confirm', async () => {
    const { window, log } = await boot({ content: true, choice: 'merge' });
    await vi.waitFor(() => expect(log).toContain('move.clear'));
    expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'choose', 'importAll', 'move.clear']);
    expect(window.CloudVault.importAll).toHaveBeenCalledWith(VAULT, { mode: 'merge', source: 'move' });
  });

  it.each([
    ['choice cancelled', { choice: null }],
    ['Replace declined', { confirm: false }],
  ])('%s: nothing imported, stash kept, no dialog after it (med-o7zq.42)', async (_, opts) => {
    const { window, log } = await boot({ content: true, ...opts });
    await vi.waitFor(() => expect(log).toContain(opts.confirm === false ? 'confirm' : 'choose'));
    await settle();
    expect(log).not.toContain('importAll');
    expect(log).not.toContain('move.clear');
    expect(window.safeAlert).not.toHaveBeenCalled();
  });

  it('importAll rejects: never move.clear, the error is shown', async () => {
    const { window, log } = await boot({ importAll: async () => { throw new Error('Sync not ready.'); } });
    await vi.waitFor(() => expect(log).toContain('alert'));
    await settle();
    expect(log).not.toContain('move.clear');
    expect(window.safeAlert.mock.calls[0][0]).toMatch(/Sync not ready\..*tries again/);
    expect(window.sessionStorage.getItem('wg-move-picked-up')).toBeNull();
  });

  // bd med-3u28.6 (a): the register choice is vault data, so it rides the
  // pickup. The stash comes from a real local router; the file importAll is
  // handed becomes the account's records as importAll does (vaultToRecords,
  // then Replace = those rows, Merge = mergeRecords, receiver wins).
  describe('the "Check names in" choice (med-3u28.6)', () => {
    const OPTS = { now: () => Date.parse('2026-10-30T12:00:00Z'), timeZone: () => 'UTC', effects: { scheduleReminderRecompute: () => {} } };
    const MED = (name) => ({ name, dosage: '10mg', schedule: '{"type":"as_needed"}' });
    async function localStash() {
      const { createApiRouter } = await import('../apishim.js');
      const { createInMemoryRecordsPort } = await import('../../../static/js/tests/helpers/cloud-shim-harness.js');
      const local = createInMemoryRecordsPort();
      const router = createApiRouter({}, { ...OPTS, records: local, rxnorm: null });
      await router('/api/settings/body', 'PATCH', { med_register: 'eu' });
      await router('/api/medications', 'POST', MED('Candecor'));
      return JSON.stringify(realVault.recordsToVault([...await local.list('settings'), ...await local.list('medication')], { now: Date.now() }));
    }
    async function accountRouter(rows) {
      const { createApiRouter } = await import('../apishim.js');
      const { createInMemoryRecordsPort } = await import('../../../static/js/tests/helpers/cloud-shim-harness.js');
      const byType = {};
      for (const r of rows) (byType[r.recordType] = byType[r.recordType] || []).push(r);
      const rxnav = vi.fn(async () => ({ rxcui: '', normalizedName: '' }));
      const router = createApiRouter({}, { ...OPTS, records: createInMemoryRecordsPort(byType), rxnorm: { searchRxNorm: rxnav } });
      return { router, rxnav };
    }

    it('EU + one med in local mode → an empty account shows EU and its first save sends nothing', async () => {
      let file = null;
      const { log } = await boot({ stash: { vault: await localStash() }, importAll: (json) => { file = json; return { upload: 'synced' }; } });
      await vi.waitFor(() => expect(log).toContain('move.clear'));
      expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'importAll', 'move.clear']);
      const { router, rxnav } = await accountRouter(realVault.vaultToRecords(JSON.parse(file), { now: Date.now() }));
      expect((await router('/api/settings')).med_register).toBe('eu');
      await router('/api/medications', 'POST', MED('Lipitor'));
      expect(rxnav).not.toHaveBeenCalled();
    });

    // testscenarios local-to-cloud: Replace carries the local EU choice over.
    it('Replace (typed REPLACE) into an account with content: the account shows EU and its first save sends nothing', async () => {
      let file = null;
      const { window, log } = await boot({ content: true, choice: 'replace', stash: { vault: await localStash() }, importAll: (json) => { file = json; return { upload: 'synced' }; } });
      await vi.waitFor(() => expect(log).toContain('move.clear'));
      expect(log).toEqual(['shell.ops', 'move.take', 'probe', 'choose', 'confirm', 'importAll', 'move.clear']);
      expect(window.safeConfirm.mock.calls[0][2]).toMatchObject({ typedConfirm: 'REPLACE' });
      expect(window.CloudVault.importAll).toHaveBeenCalledWith(file, { mode: 'replace', source: 'move' });
      // Replace = the file's rows only; the account's own US settings are gone.
      const { router, rxnav } = await accountRouter(realVault.vaultToRecords(JSON.parse(file), { now: Date.now() }));
      expect((await router('/api/settings')).med_register).toBe('eu');
      await router('/api/medications', 'POST', MED('Lipitor'));
      expect(rxnav).not.toHaveBeenCalled();
    });

    it('Merge into an account with its own settings keeps the account\'s choice (disclosed)', async () => {
      let file = null;
      const { log } = await boot({ content: true, choice: 'merge', stash: { vault: await localStash() }, importAll: (json) => { file = json; return { upload: 'synced' }; } });
      await vi.waitFor(() => expect(log).toContain('move.clear'));
      const here = [{ recordType: 'settings', recordId: 'settings', clientTs: 5, deleted: false, timezone: 'UTC' }];
      const { router, rxnav } = await accountRouter(realVault.mergeRecords(here, realVault.vaultToRecords(JSON.parse(file), { now: Date.now() }), { keepRegister: true }));
      expect((await router('/api/settings')).med_register).toBe('us');
      await router('/api/medications', 'POST', MED('Lipitor'));
      expect(rxnav).toHaveBeenCalled();
    });
  });

  it('no stash: nothing else happens', async () => {
    const { log } = await boot({ stash: null });
    await vi.waitFor(() => expect(log).toContain('move.take'));
    await settle();
    expect(log).toEqual(['shell.ops', 'move.take']);
  });

  it('no shell (the web): no bridge call, no probe', async () => {
    const { window, call } = await boot({ platform: null });
    await settle();
    expect(call).not.toHaveBeenCalled();
    expect(window.CloudVault.hasUserContent).not.toHaveBeenCalled();
  });

  it('a shell without move.take, or one that rejects shell.ops: never asks for the stash', async () => {
    for (const ops of [['shell.ops', 'account.leave'], null]) {
      env.cleanup();
      env = loadFrontendEnv();
      const { log } = await boot({ ops });
      await vi.waitFor(() => expect(log).toContain('shell.ops'));
      await settle();
      expect(log).toEqual(['shell.ops']);
    }
  });

  // Owner invariant: only a passkey-unlocked account may take the stash.
  it('locked vault or a failed unlock: move.take is never called', async () => {
    for (const warmUnlock of [async () => null, async () => { throw new Error('ldk read failed'); }]) {
      env.cleanup();
      env = loadFrontendEnv();
      const { call, log } = await boot({ warmUnlock, ops: ['shell.ops', 'move.take', 'move.clear', 'local.erase'] });
      await settle();
      expect(call).not.toHaveBeenCalledWith('move.take');
      expect(call).not.toHaveBeenCalledWith('move.clear');
      expect(log).not.toContain('local.erase'); // AD9: no erase before the account is unlocked
    }
  });

  // bd med-r1j2.4 (AD9 "Join and erase"): the local page erased nothing; the
  // joined account's unlocked boot tells the shell to finish, once.
  it('join and erase: an unlocked boot on a shell with local.erase asks it once; no move import', async () => {
    env.window.sessionStorage.setItem('wg-join-enrolled', '1'); // claim.js, right after this tab enrolled
    const { window, call, log } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null });
    await vi.waitFor(() => expect(log).toContain('local.erase'));
    await settle();
    // {enrolled: true}: the shell ignores a bare local.erase (an older cached cloud-boot.js).
    expect(call.mock.calls.filter(([op]) => op === 'local.erase')).toEqual([['local.erase', { enrolled: true }]]);
    expect(window.safeConfirm).not.toHaveBeenCalled();
    expect(log).not.toContain('move.take');
    expect(window.sessionStorage.getItem('wg-join-enrolled')).toBeNull(); // one-shot
  });

  // bd med-r1j2.7: a failed join's Close lands on '/', where an older session
  // can boot unlocked — without this tab's enrollment marker nothing is erased.
  it('join and erase: an unlocked boot without the enrollment marker never asks', async () => {
    const { log } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null });
    await vi.waitFor(() => expect(log).toContain('shell.ops'));
    await settle();
    expect(log).not.toContain('local.erase');
  });

  // The marker belongs to the boot right after the enroll: one that fails
  // before finishJoinErase (pullOnOpen rejects) still drops it, so a later
  // unrelated boot erases nothing.
  it('join and erase: a boot whose pull fails consumes the marker and erases nothing', async () => {
    env.window.sessionStorage.setItem('wg-join-enrolled', '1');
    const { window, log } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null, pull: async () => { throw new Error('pull failed'); } });
    await settle();
    expect(window.sessionStorage.getItem('wg-join-enrolled')).toBeNull();
    expect(log).not.toContain('local.erase');
  });

  // Argus #1: a wipe that did not finish keeps the shell's intent and says so;
  // Try again asks once more, Not now stops.
  it('join and erase: a failed wipe is reported and Try again retries it', async () => {
    env.window.sessionStorage.setItem('wg-join-enrolled', '1');
    let fails = 1;
    const erase = async () => { if (fails-- > 0) throw new Error('erase failed'); return true; };
    const { window, call } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null, erase });
    await vi.waitFor(() => expect(call.mock.calls.filter(([op]) => op === 'local.erase')).toHaveLength(2));
    await settle();
    expect(window.safeConfirm).toHaveBeenCalledTimes(1);
    expect(window.safeConfirm.mock.calls[0][0]).toBe('The records that were on this phone before could not be erased.');
    expect(window.safeConfirm.mock.calls[0][2]).toMatchObject({ title: "Erase didn't finish", confirmLabel: 'Try again' });
  });

  // bd med-4kmt.25/.26: out of time the shell erases nothing and says so, at every Try again.
  it('join and erase: an erase that expired is reported at each try, never closed as done', async () => {
    env.window.sessionStorage.setItem('wg-join-enrolled', '1');
    let tries = 0;
    const erase = async () => { if (++tries < 3) throw new Error('erase expired'); return true; };
    const { window, call } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null, erase });
    await vi.waitFor(() => expect(call.mock.calls.filter(([op]) => op === 'local.erase')).toHaveLength(3));
    await settle();
    expect(window.safeConfirm).toHaveBeenCalledTimes(2);
    for (const [, , opts] of window.safeConfirm.mock.calls) expect(opts).toMatchObject({ title: "Erase didn't finish", confirmLabel: 'Try again' });
  });

  // A wipe that never answers (hung WebKit) is reported too, never silent.
  it('join and erase: no answer within the time box is reported as not finished', async () => {
    // The 60 s time box (JOIN_ERASE_MS) runs out at once here.
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...rest) => real(fn, ms === 60000 ? 0 : ms, ...rest));
    try {
      env.window.sessionStorage.setItem('wg-join-enrolled', '1');
      const erase = () => new Promise(() => {});
      const { window, log } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null, erase, confirm: false });
      await vi.waitFor(() => expect(window.safeConfirm).toHaveBeenCalledTimes(1));
      expect(log.filter((op) => op === 'local.erase')).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('join and erase: Not now after a failed wipe stops asking', async () => {
    env.window.sessionStorage.setItem('wg-join-enrolled', '1');
    const erase = async () => { throw new Error('erase failed'); };
    const { window, call } = await boot({ ops: ['shell.ops', 'local.erase'], stash: null, erase, confirm: false });
    await vi.waitFor(() => expect(window.safeConfirm).toHaveBeenCalledTimes(1));
    await settle();
    expect(call.mock.calls.filter(([op]) => op === 'local.erase')).toHaveLength(1);
  });
});

// bd med-mjlb: a dose reminder tapped on the phone asks the account first. The
// real cloud-boot, sync.js, apishim and page on this device; the dose is
// answered on another device this one has not heard from yet.
describe('a reminder tap for a dose answered on another device (med-mjlb)', () => {
  const SLOT = Math.floor((Date.now() - 60 * 60 * 1000) / 60000) * 60;
  const slotIso = new Date(SLOT * 1000).toISOString();
  const link = (ids) => `/?action=medication_confirm&ids=${encodeURIComponent(ids)}&scheduled=${encodeURIComponent(slotIso)}`;
  let server;
  let ctx;
  let env;

  beforeEach(async () => {
    allowConsoleNoise();
    server = syncServer();
    ctx = await fixtureAccount();
  });
  afterEach(async () => {
    env?.cleanup();
    env = null;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const router = async (dev) => {
    dev.use();
    return (await import('../apishim.js')).createApiRouter(ctx, { rxnorm: null });
  };
  // This phone, synced once with both doses due, then closed.
  async function phoneWithDueDoses(names = ['Candecor']) {
    const phone = await device(server, ctx);
    const now = Date.now();
    for (const [i, name] of names.entries()) {
      await phone.sync.writeRecord(ctx, 'medication', { recordId: i + 1, clientTs: now, deleted: false, name, dosage: '5mg', schedule: JSON.stringify({ type: 'as_needed' }), archived: false, supplement: false, start_date: null, end_date: null, created_at: slotIso });
      await phone.sync.writeRecord(ctx, 'intake', { recordId: `intake-${i + 1}-${SLOT}`, clientTs: now, deleted: false, medication_id: i + 1, scheduled_at: slotIso, status: 'PENDING', taken_at: null });
    }
    await phone.sync.pullOnOpen(ctx);
    return phone;
  }
  async function elsewhere(...acts) {
    const other = await device(server, ctx);
    await other.sync.pullOnOpen(ctx);
    const call = await router(other);
    for (const [action, ...ids] of acts) {
      await call('/api/doses/act', 'POST', { action, occ_ids: ids.map((id) => `intake-${id}-${SLOT}`) });
    }
    await other.sync.pullOnOpen(ctx);
  }
  // The app opened on `phone` by a tap on the reminder; each pull takes pullMs.
  // unlockMs: the shell hands the tap over while the vault still opens that long.
  async function open(phone, { pullMs = 800, ids = '1', unlockMs = 0 } = {}) {
    const answer = server.fetch;
    const slow = async (u, init) => {
      if (String(u).includes('/api/sync/ops') && init?.method !== 'POST') await new Promise((r) => setTimeout(r, pullMs));
      return answer(u, init);
    };
    const { sync, use } = await device({ fetch: slow }, ctx, phone.idb);
    const shim = await import('../apishim.js');
    env = loadFrontendEnv({ url: `https://acct.example.test${link(ids)}` });
    const { window } = env;
    const modules = {
      'unlock.js': { warmUnlock: async () => { if (unlockMs) await new Promise((r) => setTimeout(r, unlockMs)); return ctx; } },
      'apishim.js': { ...shim, installApiShim: (c, opts) => shim.installApiShim(c, { ...opts, win: window, rxnorm: null, registerEgress: async () => null }) },
      'sync.js': sync,
      '/domain/vault.js': realVault,
    };
    const __imp = (spec) => {
      const key = spec.replace('/js/', '');
      return key in modules ? Promise.resolve(modules[key]) : Promise.reject(new Error(`not in this test: ${spec}`));
    };
    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'location', 'navigator', '__imp', SRC)(window, window.document, window.location, window.navigator, __imp);
    if (unlockMs) window.handleDeepLinks();
    await window.MedTrackerCloudReady;
    return { window, sync, use, sheet: window.document.getElementById('med-confirm-modal') };
  }
  const offered = (sheet) => [...sheet.querySelectorAll('.med-confirm-check')].map((c) => c.textContent);

  const answered = /Candecor was already taken at \d/;
  const settled = (sheet, text) => vi.waitFor(() => expect(sheet.textContent).toMatch(text), { timeout: 6000 });
  const isOpen = (sheet) => !sheet.classList.contains('hidden');

  it('taken elsewhere, this phone cold and not synced: says so and offers no Take', async () => {
    const phone = await phoneWithDueDoses();
    await elsewhere(['take', 1]);
    const { window, sheet } = await open(phone);
    window.handleDeepLinks();
    expect(isOpen(sheet)).toBe(true);
    await settled(sheet, 'Checking if this is already logged…');
    await settled(sheet, answered);
    expect(offered(sheet)).toEqual([]);
    expect(isOpen(sheet)).toBe(true);
  });

  it('tapped before the account is open in the page: checked all the same, no Take', async () => {
    const phone = await phoneWithDueDoses();
    await elsewhere(['take', 1]);
    const { sheet } = await open(phone, { unlockMs: 200 });
    await vi.waitFor(() => expect(sheet.querySelector('.med-confirm-check, .wg-med-confirm-modal__answer')).not.toBeNull(), { timeout: 6000 });
    expect(offered(sheet)).toEqual([]);
    await settled(sheet, answered);
  });

  it('the account opens later than the wait: the dose is offered with the line, never bare', async () => {
    const phone = await phoneWithDueDoses();
    await elsewhere(['take', 1]);
    const { sheet } = await open(phone, { unlockMs: 4500 });
    await settled(sheet, /Couldn't check your other devices\. This dose may already be logged there\./);
  }, 15000);

  it('taken elsewhere while this app was in the background: the same answer on a warm tap', async () => {
    const phone = await phoneWithDueDoses();
    const { window, sync, use, sheet } = await open(phone, { pullMs: 0 });
    await vi.waitFor(() => expect(sync.pulledThisSession()).toBe(true));
    await elsewhere(['take', 1]);
    use();
    window.handleDeepLinks();
    await settled(sheet, answered);
    expect(offered(sheet)).toEqual([]);
  });

  it('one taken, one skipped elsewhere: both named, no Take; only one logged: the other is offered below it', async () => {
    const phone = await phoneWithDueDoses(['Candecor', 'Magnesium', 'Iron']);
    await elsewhere(['take', 1], ['skip', 2]);
    const { window, sheet } = await open(phone, { ids: '1,2', pullMs: 50 });
    window.handleDeepLinks();
    await settled(sheet, /All doses for this reminder are already logged:Candecor · taken [\d:]+.*Magnesium · skipped/);
    expect(offered(sheet)).toEqual([]);

    window.history.replaceState({}, '', link('1,2,3'));
    window.handleDeepLinks();
    await settled(sheet, /Already logged: Candecor \(taken [^)]+\), Magnesium \(skipped\)\./);
    expect(offered(sheet)).toEqual([expect.stringContaining('Iron')]);
    expect(sheet.textContent).not.toContain("Couldn't check");
  });

  it('moved elsewhere: the out-of-date note, no sheet', async () => {
    const phone = await phoneWithDueDoses();
    const other = await device(server, ctx);
    await other.sync.pullOnOpen(ctx);
    await other.sync.recordsPort(ctx).del('intake', `intake-1-${SLOT}`);
    await other.sync.pullOnOpen(ctx);
    const { window, sheet } = await open(phone);
    const outOfDate = vi.spyOn(window, 'showMedsReminderOutOfDate').mockImplementation(() => {});
    window.handleDeepLinks();
    await vi.waitFor(() => expect(outOfDate).toHaveBeenCalledWith({ medId: 1, scheduled: slotIso }), { timeout: 6000 });
    expect(isOpen(sheet)).toBe(false);
  });

  it('no answer from the server: Take as before, with a line that the other devices were not checked', async () => {
    const phone = await phoneWithDueDoses();
    await elsewhere(['take', 1]);
    server.opsDown = true;
    const { window, sheet } = await open(phone, { pullMs: 0 });
    window.handleDeepLinks();
    await settled(sheet, /Couldn't check your other devices\. This dose may already be logged there\./);
    expect(offered(sheet)).toEqual([expect.stringContaining('Candecor')]);
  });
});
