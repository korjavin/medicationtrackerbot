/**
 * PR1 – Stabilization + Guardrails
 *
 * Tests for handleDeepLinks() covering:
 *   - Path deep links:  /bp_add, /weight_add
 *   - Query deep links: ?tab=bp&action=add, ?tab=weight&action=add
 *   - Push actions:     ?action=medication_confirm, ?action=workout_start
 *   - URL cleanup after every deep-link or push-action flow
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv, setPageClock } from './helpers/frontend-harness.js';

describe('handleDeepLinks – path deep links', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('/bp_add switches to bp tab and opens BP modal after 100 ms', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/bp_add' });

    try {
      // Mock switchTab to prevent real data-loader calls (loadBPReadings etc.)
      // which would fire against the default {} fetch mock and produce noisy errors.
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showBPSpy = vi.spyOn(window, 'showBPRecordModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      // switchTab happens synchronously
      expect(switchTabSpy).toHaveBeenCalledWith('bp');
      expect(showBPSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(110);

      expect(showBPSpy).toHaveBeenCalledTimes(1);
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('/weight_add switches to weight tab and opens weight modal after 100 ms', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/weight_add' });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showWeightSpy = vi.spyOn(window, 'showWeightModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('weight');
      expect(showWeightSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(110);

      expect(showWeightSpy).toHaveBeenCalledTimes(1);
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('/bp_add does not also invoke the push-action path', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/bp_add' });

    try {
      const pushActionSpy = vi.spyOn(window, 'handlePushAction').mockImplementation(() => {});
      vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      vi.spyOn(window, 'showBPRecordModal').mockImplementation(() => {});

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(200);

      expect(pushActionSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});

describe('handleDeepLinks – query-param deep links (?tab=…&action=add)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('?tab=bp&action=add switches to bp tab and opens BP modal after 100 ms', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://example.test/?tab=bp&action=add'
    });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showBPSpy = vi.spyOn(window, 'showBPRecordModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('bp');
      expect(showBPSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(110);

      expect(showBPSpy).toHaveBeenCalledTimes(1);
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('?tab=weight&action=add switches to weight tab and opens weight modal after 100 ms', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://example.test/?tab=weight&action=add'
    });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showWeightSpy = vi.spyOn(window, 'showWeightModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('weight');
      expect(showWeightSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(110);

      expect(showWeightSpy).toHaveBeenCalledTimes(1);
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('?tab=bp&action=add with BP feature disabled redirects to Today and does NOT open the BP modal', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=bp&action=add' });

    try {
      window.featureSettings = { ...(window.featureSettings || {}), bp: false };
      window.featureSettingsLoaded = true;
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showBPSpy = vi.spyOn(window, 'showBPRecordModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(200);

      expect(switchTabSpy).toHaveBeenCalledWith('today');
      expect(switchTabSpy).not.toHaveBeenCalledWith('bp');
      expect(showBPSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('/weight_add with weight feature disabled redirects to Today and does NOT open the weight modal', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/weight_add' });

    try {
      window.featureSettings = { ...(window.featureSettings || {}), weight: false };
      window.featureSettingsLoaded = true;
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showWeightSpy = vi.spyOn(window, 'showWeightModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(200);

      expect(switchTabSpy).toHaveBeenCalledWith('today');
      expect(switchTabSpy).not.toHaveBeenCalledWith('weight');
      expect(showWeightSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('?tab=unknown&action=add does NOT call switchTab and still cleans the URL', async () => {
    // Unknown tabs have no registered modal, so deeplink-router must skip switchTab
    // entirely to prevent activateTabGroup from blanking the page by deactivating all
    // views before discovering the target tab does not exist.
    const { window, document, cleanup } = loadFrontendEnv({
      url: 'https://example.test/?tab=unknown&action=add'
    });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab');
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      // Record which view is active before the deep-link runs (there is no
      // persistent tab strip post-Today-as-primary-nav; views carry .active).
      const activeBefore = document.querySelector('.view.active')?.id;

      window.handleDeepLinks();

      // switchTab must NOT be called for an unrecognised tab value
      expect(switchTabSpy).not.toHaveBeenCalled();
      // URL must still be cleaned up
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
      // The previously-active view must remain active (no blank-page regression)
      expect(document.querySelector('.view.active')?.id).toBe(activeBefore);
    } finally {
      cleanup();
    }
  });
});

describe('handleDeepLinks – bare ?tab=<section> (Telegram reminder Open button)', () => {
  it('?tab=workouts switches to workouts tab and cleans the URL', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=workouts' });
    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('workouts');
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('?tab=today (tracker reminder Open, med-1vy5.5) switches to Today', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=today' });
    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      window.handleDeepLinks();
      expect(switchTabSpy).toHaveBeenCalledWith('today');
    } finally {
      cleanup();
    }
  });

  it('?tab=bp switches to bp tab (no modal, no action)', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=bp' });
    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const showBPSpy = vi.spyOn(window, 'showBPRecordModal').mockImplementation(() => {});

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('bp');
      expect(showBPSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('?tab=bp with BP feature disabled redirects to Today', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=bp' });
    try {
      window.featureSettingsLoaded = true;
      window.featureSettings = { bp: false };
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('today');
      expect(switchTabSpy).not.toHaveBeenCalledWith('bp');
    } finally {
      cleanup();
    }
  });

  // bd med-w6gx.5: ?tab=meds is the iOS app's notification-tap cold start; the
  // web allowlist stays as it was.
  it('?tab=meds is ignored on the web', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=meds' });
    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      window.handleDeepLinks();
      expect(switchTabSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('?tab=meds opens Meds inside the iOS app (LocalNotifications supported)', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=meds' });
    try {
      window.LocalNotifications = { isSupported: () => true };
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      window.handleDeepLinks();
      expect(switchTabSpy).toHaveBeenCalledWith('meds');
    } finally {
      cleanup();
    }
  });

  it('?tab=unknown does NOT call switchTab but still cleans the URL', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/?tab=unknown' });
    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab');
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(switchTabSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });
});

describe('handleDeepLinks – feature flag visibility in production', () => {
  // app.js owns featureSettings/featureSettingsLoaded and must mirror them
  // onto window so deeplink-router's isDeepLinkFeatureEnabled() can read them.
  // Regression: if app.js stops writing window.featureSettings,
  // the disabled-feature guard silently becomes a no-op.
  it('loading app.js initialises window.featureSettings and window.featureSettingsLoaded', () => {
    const { window, cleanup } = loadFrontendEnv();
    try {
      expect(window.featureSettings).toBeDefined();
      // The default object declared in app.js includes bp/weight/medication etc.
      expect(window.featureSettings.bp).toBeDefined();
      expect(window.featureSettings.weight).toBeDefined();
      // The flag starts false until bootstrap/loadSettings resolves, but the
      // property itself must be present so deeplink-router doesn't see
      // `undefined` and fall through to its default-on branch.
      expect('featureSettingsLoaded' in window).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe('handleDeepLinks – push-action query params', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('?action=medication_confirm routes to handlePushAction and cleans URL', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://example.test/?action=medication_confirm&ids=1,2&names=Aspirin,Mag&scheduled=2026-03-01T08:00:00Z'
    });

    try {
      const pushActionSpy = vi.spyOn(window, 'handlePushAction').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(pushActionSpy).toHaveBeenCalledTimes(1);
      expect(pushActionSpy.mock.calls[0][0]).toBe('medication_confirm');
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  // bd med-9d1a — the cloud reminder deeplink carries ids + slot only (names
  // are PII); the page resolves them from the vault before opening the sheet.
  const DOSE_URL = 'https://example.test/?action=medication_confirm&ids=2%2C9%2C5&scheduled=2026-03-01T08%3A00%3A00.000Z';

  it('a names-less dose link opens the take sheet with the live meds named', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: DOSE_URL });

    try {
      const apiSpy = vi.spyOn(window, 'apiCall').mockImplementation(async (url) => (url.startsWith('/api/doses')
        ? [
          { occId: 'intake-2-1772352000', medId: 2, plannedAt: '2026-03-01T08:00:00.000Z', state: 'due' },
          { occId: 'intake-9-1772352000', medId: 9, plannedAt: '2026-03-01T08:00:00.000Z', state: 'due' },
        ]
        : [
          { id: 2, name: 'Aspirin' },
          { id: 9, name: 'Magnesium' },
          { id: 5, name: 'Old', archived: true },
        ]));
      const modalSpy = vi.spyOn(window, 'showMedicationConfirmModal').mockImplementation(() => {});
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(510);

      expect(apiSpy).toHaveBeenCalledWith('/api/medications?archived=true');
      expect(modalSpy).toHaveBeenCalledWith(
        [2, 9], ['Aspirin', 'Magnesium'], '2026-03-01T08:00:00.000Z', 'confirm', [],
      );
      expect(switchTabSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('a dose link whose meds were all deleted lands on Meds with a toast', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: DOSE_URL });

    try {
      vi.spyOn(window, 'apiCall').mockResolvedValue([{ id: 7, name: 'Other' }]);
      const modalSpy = vi.spyOn(window, 'showMedicationConfirmModal').mockImplementation(() => {});
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const toastSpy = vi.spyOn(window, 'safeToast').mockImplementation(() => null);

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(510);

      expect(modalSpy).not.toHaveBeenCalled();
      expect(switchTabSpy).toHaveBeenCalledWith('meds');
      expect(toastSpy).toHaveBeenCalledWith('That medication is no longer in your list.', 'info');
    } finally {
      cleanup();
    }
  });

  // bd med-cnez — the "Already logged" answer just read the projection, so it
  // recounts the Meds badge off the same local data. No known product writer
  // skips the data event; the trigger seen was a QA harness write without one.
  it('a stale dose link on an already-taken dose refreshes the Meds badge', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: DOSE_URL });

    try {
      let taken = false;
      vi.spyOn(window, 'apiCall').mockImplementation(async (url) => {
        const state = taken ? 'taken' : 'due';
        if (url.startsWith('/api/doses?status=')) {
          return taken ? [] : [{ occId: 'intake-2-1772352000', medId: 2, plannedAt: '2026-03-01T08:00:00.000Z', state: 'due' }];
        }
        if (url.startsWith('/api/doses')) {
          return [{ occId: 'intake-2-1772352000', medId: 2, plannedAt: '2026-03-01T08:00:00.000Z', state }];
        }
        return [{ id: 2, name: 'Aspirin' }];
      });
      vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      vi.spyOn(window, 'showMedicationConfirmModal').mockImplementation(() => {});
      const setBadge = vi.spyOn(window.WGBottomNav, 'setBadge').mockImplementation(() => {});
      const bar = window.document.createElement('div');
      bar.className = 'wg-tabbar';
      bar.innerHTML = '<a data-nav-id="meds"></a>';
      window.document.body.appendChild(bar);

      await window.AppNav.refreshMedsBadge();
      expect(setBadge).toHaveBeenLastCalledWith('meds', 1);

      taken = true; // written without a datastore event (QA harness style)
      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(510);

      await vi.advanceTimersByTimeAsync(100); // the words follow the sheet
      expect(window.document.getElementById('med-confirm-note').textContent).toBe('Aspirin was already taken.');
      expect(setBadge).toHaveBeenLastCalledWith('meds', 0);
    } finally {
      cleanup();
    }
  });

  // bd med-wi09.4 — cold start: the med was added on another device and this
  // mirror is still empty. The link asks the account first (bd med-mjlb) and reads
  // the mirror after it instead of calling the med gone.
  it('a dose link on an empty mirror resolves after the pull', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: DOSE_URL });

    try {
      let synced = false;
      let landPull;
      window.MedTrackerCloud = { pullFresh: () => new Promise((r) => { landPull = () => { synced = true; r(true); }; }) };
      vi.spyOn(window, 'apiCall').mockImplementation(async (url) => {
        if (!synced) return [];
        return url.startsWith('/api/doses')
          ? [{ occId: 'intake-2-1772352000', medId: 2, plannedAt: '2026-03-01T08:00:00.000Z', state: 'due' }]
          : [{ id: 2, name: 'Aspirin' }];
      });
      const modalSpy = vi.spyOn(window, 'showMedicationConfirmModal').mockImplementation(() => {});
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(510);
      expect(modalSpy).not.toHaveBeenCalled();
      landPull();
      await vi.advanceTimersByTimeAsync(10);

      expect(modalSpy).toHaveBeenCalledWith([2], ['Aspirin'], '2026-03-01T08:00:00.000Z', 'confirm', []);
      expect(switchTabSpy).not.toHaveBeenCalled();
    } finally {
      delete window.MedTrackerCloud;
      cleanup();
    }
  });

  // bd med-mjlb: the check of a tapped reminder and its answers, in the take
  // sheet. Two real devices: web/cloud/js/tests/cloud-boot.test.js.
  describe('a tapped reminder asks the account first', () => {
    const SLOT = '2026-03-01T08:00:00.000Z';
    const MEDS = [{ id: 1, name: 'Candecor' }, { id: 2, name: 'Magnesium' }, { id: 3, name: 'Iron' }];
    let env;
    let doses; // medId -> the dose's row in the projection
    let land; // answers the last pull

    beforeEach(() => {
      env = loadFrontendEnv();
      setPageClock(env.window, new Date(2026, 2, 1, 12, 0));
      doses = {};
      vi.spyOn(env.window, 'apiCall').mockImplementation(async (url) => {
        if (url.startsWith('/api/medications')) return MEDS;
        if (url.startsWith('/api/doses?at=')) return Object.entries(doses).map(([medId, d]) => ({ medId, plannedAt: SLOT, ...d }));
        return [];
      });
      vi.spyOn(env.window, 'safeToast').mockImplementation(() => null);
      env.window.MedTrackerCloud = { pullFresh: vi.fn(() => new Promise((r) => { land = r; })) };
    });
    afterEach(() => env.cleanup());

    const el = (id) => env.window.document.getElementById(id);
    const shown = (id) => !el(id).classList.contains('hidden');
    const note = () => [...el('med-confirm-note').children].map((n) => n.textContent);
    const offered = () => [...el('med-confirm-list').children].map((n) => n.textContent);
    const tap = (ids, scheduled = SLOT) => env.window.handlePushAction('medication_confirm', new URLSearchParams({ ids, scheduled }));
    const time = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const taken = (at) => ({ state: 'taken', takenAt: at.toISOString() });
    const TODAY = new Date(2026, 2, 1, 8, 5);
    const SATURDAY = new Date(2026, 1, 28, 8, 5);

    it('opens at once with the time and a checking line, no doses and no buttons', async () => {
      doses = { 1: { state: 'due' } };
      tap('1');
      expect(shown('med-confirm-modal')).toBe(true);
      expect(el('med-confirm-eyebrow').textContent).toBe('Time for meds');
      expect(el('med-confirm-title').textContent).toBe(time(new Date(SLOT)));
      await vi.advanceTimersByTimeAsync(100);
      expect(note()).toEqual(['Checking if this is already logged…']);
      expect(['med-confirm-foot', 'med-confirm-close-foot', 'med-confirm-time-edit', 'med-confirm-list'].filter(shown)).toEqual([]);

      await vi.advanceTimersByTimeAsync(1000);
      expect(note()).toEqual(['Checking if this is already logged…']);
      land(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(note()).toEqual([]);
      expect(offered()).toEqual(['Candecor']);
      expect(['med-confirm-foot', 'med-confirm-time-edit'].every(shown)).toBe(true);
    });

    it.each([
      ['taken today', '1', { 1: taken(TODAY) }, [`Candecor was already taken at ${time(TODAY)}.`]],
      ['taken on another day', '1', { 1: taken(SATURDAY) }, [`Candecor was already taken Sat at ${time(SATURDAY)}.`]],
      ['skipped', '1', { 1: { state: 'skipped', takenAt: null } }, ['Candecor was already skipped. You can change that in Meds.']],
      ['several', '1,2,3', { 1: taken(TODAY), 2: { state: 'skipped' }, 3: taken(SATURDAY) },
        ['All doses for this reminder are already logged:', `Candecor · taken ${time(TODAY)}`, 'Magnesium · skipped', `Iron · taken Sat ${time(SATURDAY)}`]],
    ])('already logged, %s: the answer stays in the sheet with Close, with and without an account', async (_, ids, rows, lines) => {
      doses = rows;
      for (const account of [true, false]) {
        if (!account) delete env.window.MedTrackerCloud;
        tap(ids);
        expect(shown('med-confirm-modal')).toBe(account); // nothing to check without one
        land(true);
        await vi.advanceTimersByTimeAsync(600);
        expect(note()).toEqual(lines);
        expect(el('med-confirm-eyebrow').textContent).toBe('Already logged');
        expect(offered()).toEqual([]);
        expect(shown('med-confirm-foot')).toBe(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(shown('med-confirm-modal')).toBe(true);
        el('med-confirm-close-btn').click();
        expect(shown('med-confirm-modal')).toBe(false);
      }
      expect(env.window.safeToast).not.toHaveBeenCalled();
    });

    it('no answer in 3 seconds: Take with a line that nothing was checked; a later answer changes nothing', async () => {
      doses = { 1: taken(TODAY), 2: { state: 'due' }, 3: { state: 'due' } };
      tap('1,2,3');
      await vi.advanceTimersByTimeAsync(2990);
      expect(note()).toEqual(['Checking if this is already logged…']);
      await vi.advanceTimersByTimeAsync(20);
      const lines = [`Already logged: Candecor (taken ${time(TODAY)}).`, "Couldn't check your other devices. These doses may already be logged there."];
      expect(note()).toEqual(lines);
      expect(offered()).toEqual(['Magnesium', 'Iron']);
      land(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(note()).toEqual(lines);
    });

    it('without an account: no check, no wait and no line about other devices', async () => {
      delete env.window.MedTrackerCloud;
      // As on the phone: local-boot.js marks the document and has its own boot.
      env.window.document.documentElement.classList.add('wg-local-vault');
      env.window.MedTrackerCloudReady = Promise.resolve();
      doses = { 1: taken(TODAY), 2: { state: 'due' } };
      tap('1,2');
      expect(shown('med-confirm-modal')).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(note()).toEqual([`Already logged: Candecor (taken ${time(TODAY)}).`]);
      expect(offered()).toEqual(['Magnesium']);
    });

    it('closed during the check, it stays closed', async () => {
      doses = { 1: { state: 'due' } };
      tap('1');
      await vi.advanceTimersByTimeAsync(600);
      el('med-confirm-dismiss-btn').click();
      land(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(shown('med-confirm-modal')).toBe(false);
    });

    it('a second tap takes over: the first one never answers', async () => {
      doses = { 1: { state: 'due' }, 2: { state: 'due' } };
      const open = vi.spyOn(env.window, 'showMedicationConfirmModal');
      tap('1');
      const landFirst = land;
      await vi.advanceTimersByTimeAsync(600);
      tap('2');
      landFirst(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(open).not.toHaveBeenCalled();
      land(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(open).toHaveBeenCalledTimes(1);
      expect(offered()).toEqual(['Magnesium']);
    });

    it('another sheet opened over the check is not covered by the answer', async () => {
      doses = { 1: { state: 'due' } };
      tap('1');
      await vi.advanceTimersByTimeAsync(600);
      env.window.showWeightModal();
      land(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(shown('med-confirm-modal')).toBe(false);
      expect(shown('weight-modal')).toBe(true);
    });

    it('a workout sheet under the answer keeps its session', async () => {
      doses = { 1: { state: 'taken', takenAt: new Date(2026, 2, 1, 8, 5).toISOString() } };
      env.window.PushModalState.openWorkoutStart({ sessionId: 7 });
      tap('1');
      land(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(shown('med-confirm-modal')).toBe(true);
      expect(env.window.PushModalState.getWorkoutSessionId()).toBe(7);
    });

    it('the words come after the sheet is open, so a screen reader reads them out', async () => {
      doses = { 1: taken(TODAY) };
      const region = el('med-confirm-note');
      expect(region.getAttribute('role')).toBe('status');
      tap('1');
      expect([shown('med-confirm-modal'), region.textContent]).toEqual([true, '']);
      await vi.advanceTimersByTimeAsync(100);
      expect(note()).toEqual(['Checking if this is already logged…']);
      el('med-confirm-dismiss-btn').click();

      delete env.window.MedTrackerCloud;
      tap('1');
      await vi.advanceTimersByTimeAsync(500);
      expect([shown('med-confirm-modal'), region.textContent]).toEqual([true, '']);
      await vi.advanceTimersByTimeAsync(100);
      expect(region.textContent).toMatch(/^Candecor was already taken/);
    });

    it('tapped while the app starts: the check waits for the boot, and its last call without a link leaves it alone', async () => {
      doses = { 1: { state: 'due' } };
      const { pullFresh } = env.window.MedTrackerCloud;
      delete env.window.MedTrackerCloud.pullFresh;
      let booted;
      env.window.MedTrackerCloudReady = new Promise((r) => { booted = r; });
      env.window.history.replaceState({}, '', `/?action=medication_confirm&ids=1&scheduled=${encodeURIComponent(SLOT)}`);
      env.window.handleDeepLinks(); // the shell hands over the tap
      await vi.advanceTimersByTimeAsync(300);
      env.window.MedTrackerCloud.pullFresh = pullFresh;
      booted();
      env.window.handleDeepLinks(); // features/bootstrap.js, at the end of the boot
      expect(shown('med-confirm-modal')).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(pullFresh).toHaveBeenCalledTimes(1);
      expect(note()).toEqual(['Checking if this is already logged…']);
      land(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(note()).toEqual([]);
      expect(offered()).toEqual(['Candecor']);
    });

    it('a start longer than the wait: no Take until the records can be read, then with the line', async () => {
      doses = { 1: { state: 'due' } };
      delete env.window.MedTrackerCloud;
      let booted;
      env.window.MedTrackerCloudReady = new Promise((r) => { booted = r; });
      tap('1');
      await vi.advanceTimersByTimeAsync(5000);
      expect(note()).toEqual(['Checking if this is already logged…']);
      expect(offered()).toEqual([]);
      booted();
      await vi.advanceTimersByTimeAsync(0);
      expect(offered()).toEqual(['Candecor']);
      expect(note()).toEqual(["Couldn't check your other devices. This dose may already be logged there."]);
    });

    it('another link during the check ends it: no take sheet over that page', async () => {
      doses = { 1: { state: 'due' } };
      tap('1');
      await vi.advanceTimersByTimeAsync(600);
      env.window.history.replaceState({}, '', '/?tab=weight&action=add');
      env.window.handleDeepLinks();
      expect(shown('med-confirm-modal')).toBe(false);
      land(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(shown('med-confirm-modal')).toBe(false);
      expect(shown('weight-modal')).toBe(true);
    });
  });

  // bd med-mt0l (kit RD3; both modes since med-5vy0): the take sheet opened
  // from a reminder shows the one-time "medication name on the lock screen?"
  // line while the pref is Generic. Once per device; never with Detailed.
  describe('RD3 lock-screen hint', () => {
    const DELIVERY = '/api/settings/reminder-delivery';
    const SLOT = 'ids=2&scheduled=2026-03-01T08%3A00%3A00.000Z';

    function setup({ local = true, verbosity = 'generic' } = {}) {
      const env = loadFrontendEnv();
      const { window } = env;
      window.localStorage.clear();
      if (local) window.document.documentElement.classList.add('wg-local-vault');
      const api = vi.spyOn(window, 'apiCall').mockImplementation(async (url, method, body) => {
        if (url === DELIVERY) return method === 'PUT' ? body : { verbosity };
        if (url.startsWith('/api/medications')) return [{ id: 2, name: 'Aspirin' }];
        if (url.startsWith('/api/doses')) return [{ occId: 'intake-2-1772352000', medId: 2, plannedAt: '2026-03-01T08:00:00.000Z', state: 'due' }];
        return [];
      });
      return { ...env, api };
    }

    async function openFromReminder(window) {
      window.handlePushAction('medication_confirm', new URLSearchParams(SLOT));
      await vi.advanceTimersByTimeAsync(520);
      return window.document.querySelector('#med-confirm-hint [data-reminder-hint]');
    }

    it('shows once, after a Generic reminder; Show details sets Detailed with an Undo toast', async () => {
      const { window, cleanup, api } = setup();
      try {
        const toast = vi.spyOn(window, 'safeToast').mockImplementation(() => null);
        const hint = await openFromReminder(window);
        expect(hint).not.toBeNull();
        expect(hint.textContent).toContain('Want the medication name on the lock screen?');
        // Below the take sheet's time row, never between the user and Take.
        expect(hint.closest('.wg-sheet__body')).not.toBeNull();

        // A failed save (apiCall answers null after its own alert) puts the line back.
        api.mockImplementationOnce(async () => null);
        hint.querySelector('[data-reminder-hint-action="details"]').click();
        expect(window.document.querySelector('[data-reminder-hint]')).toBeNull();
        await vi.advanceTimersByTimeAsync(10);
        expect(window.document.querySelector('#med-confirm-hint [data-reminder-hint]')).not.toBeNull();
        expect(toast.mock.calls.some((c) => c[0] === 'Lock screen now shows medication names')).toBe(false);

        hint.querySelector('[data-reminder-hint-action="details"]').click();
        expect(window.document.querySelector('[data-reminder-hint]')).toBeNull();
        await vi.advanceTimersByTimeAsync(10);
        expect(api).toHaveBeenCalledWith(DELIVERY, 'PUT', { verbosity: 'detailed' });
        expect(window.document.querySelector('[data-reminder-hint]')).toBeNull();
        const [msg, type, opts] = toast.mock.calls.at(-1);
        expect([msg, type, opts.detail, opts.action.label])
          .toEqual(['Lock screen now shows medication names', 'success', 'Change in Settings → Reminders', 'Undo']);
        opts.action.onClick();
        expect(api).toHaveBeenCalledWith(DELIVERY, 'PUT', { verbosity: 'generic' });

        // Once per device: the next reminder-opened sheet has no hint.
        expect(await openFromReminder(window)).toBeNull();
      } finally {
        cleanup();
      }
    });

    it('× retires it for good; a non-reminder open never shows it', async () => {
      const { window, cleanup } = setup();
      try {
        window.showMedicationConfirmModal([2], ['Aspirin'], '2026-03-01T08:00:00.000Z', 'confirm', []);
        await vi.advanceTimersByTimeAsync(20);
        expect(window.document.querySelector('[data-reminder-hint]')).toBeNull();

        const hint = await openFromReminder(window);
        hint.querySelector('[data-reminder-hint-action="dismiss"]').click();
        expect(window.document.querySelector('[data-reminder-hint]')).toBeNull();
        expect(await openFromReminder(window)).toBeNull();
      } finally {
        cleanup();
      }
    });

    it('never with Detailed already set (either mode)', async () => {
      for (const local of [true, false]) {
        const detailed = setup({ local, verbosity: 'detailed' });
        try {
          expect(await openFromReminder(detailed.window)).toBeNull();
          expect(detailed.window.localStorage.getItem('wg.reminderDetailHint.shown')).toBeNull();
        } finally {
          detailed.cleanup();
        }
      }
    });

    // med-5vy0: an account keeping a stored Generic (a Telegram user's, say)
    // gets the same one-time hint after its first Generic reminder.
    it('account mode, stored Generic: shows once, Show details sets Detailed', async () => {
      const { window, cleanup, api } = setup({ local: false });
      try {
        vi.spyOn(window, 'safeToast').mockImplementation(() => null);
        const hint = await openFromReminder(window);
        expect(hint).not.toBeNull();
        hint.querySelector('[data-reminder-hint-action="details"]').click();
        await vi.advanceTimersByTimeAsync(10);
        expect(api).toHaveBeenCalledWith(DELIVERY, 'PUT', { verbosity: 'detailed' });
        expect(await openFromReminder(window)).toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  it('?action=workout_start routes to handlePushAction and cleans URL', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://example.test/?action=workout_start&session_id=42'
    });

    try {
      const pushActionSpy = vi.spyOn(window, 'handlePushAction').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(pushActionSpy).toHaveBeenCalledTimes(1);
      expect(pushActionSpy.mock.calls[0][0]).toBe('workout_start');
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('no action params → no modal opened, URL unchanged', () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/' });

    try {
      const pushActionSpy = vi.spyOn(window, 'handlePushAction').mockImplementation(() => {});
      const showBPSpy = vi.spyOn(window, 'showBPRecordModal').mockImplementation(() => {});
      const showWeightSpy = vi.spyOn(window, 'showWeightModal').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(pushActionSpy).not.toHaveBeenCalled();
      expect(showBPSpy).not.toHaveBeenCalled();
      expect(showWeightSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  // Regression for the messenger-adapter plan: deeplink-router.js reads the
  // start param through window.MessengerAdapter.startParam() so the
  // start_param='bp_add' handshake works via the URL ?start=/#start=
  // fallback. Spy on the adapter to lock in that the read goes through it.
  it('reads the start_param via MessengerAdapter.startParam', () => {
    const { window, cleanup } = loadFrontendEnv();
    try {
      const startParamSpy = vi.spyOn(window.MessengerAdapter, 'startParam');
      // Re-evaluating the deeplink-router source triggers its top-level
      // maybeRunStartParamDeepLink() probe — the same guard the production
      // load order runs.
      const path = require('path');
      const fs = require('fs');
      const ROUTER = path.resolve(__dirname, '../features/deeplink-router.js');
      window.eval(fs.readFileSync(ROUTER, 'utf8'));
      expect(startParamSpy).toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});

// The cloud bot's "🔓 Allow trial AI" button (bd med-eas.61). Trial consent is
// a vault write, so the link can only NAVIGATE — it lands on Settings and opens
// the existing disclosure dialog, where allowing is still the user's own tap.
describe('handleDeepLinks – ?action=trial_consent (Telegram Allow trial AI button)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('opens the consent dialog for the scope and refreshes the Integrations rows', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://acct.example.test/?tab=settings&action=trial_consent&scope=tg'
    });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const request = vi.fn().mockResolvedValue(true);
      const load = vi.fn();
      window.TrialConsent = { request };
      window.SettingsIntegrations = { load };
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

      window.handleDeepLinks();

      expect(switchTabSpy).toHaveBeenCalledWith('settings');
      expect(request).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(110);

      expect(request).toHaveBeenCalledWith('tg');
      expect(load).toHaveBeenCalledTimes(1);
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    } finally {
      cleanup();
    }
  });

  it('ignores an unknown scope — the link can never widen consent on its own', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://acct.example.test/?tab=settings&action=trial_consent&scope=everything'
    });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const request = vi.fn();
      window.TrialConsent = { request };

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(110);

      expect(switchTabSpy).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('a declined dialog leaves the Integrations rows untouched', async () => {
    const { window, cleanup } = loadFrontendEnv({
      url: 'https://acct.example.test/?tab=settings&action=trial_consent&scope=ai'
    });

    try {
      vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const load = vi.fn();
      window.TrialConsent = { request: vi.fn().mockResolvedValue(false) };
      window.SettingsIntegrations = { load };

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(110);

      expect(load).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});

// The passkey shell's old /devices and /connectors pages redirect to
// ?tab=settings&page=devices|connectors (bd med-xso6.25).
describe('handleDeepLinks – ?tab=settings&page= (Devices & connectors)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  for (const page of ['devices', 'connectors', 'add-device']) {
    it(`page=${page} lands on Settings and opens that page`, async () => {
      const { window, cleanup } = loadFrontendEnv({ url: `https://acct.example.test/?tab=settings&page=${page}` });
      try {
        const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
        const open = vi.spyOn(window.SettingsView, 'openDevicesDeeplink').mockImplementation(() => {});
        const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

        window.handleDeepLinks();

        expect(switchTabSpy).toHaveBeenCalledWith('settings');
        expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
        await vi.advanceTimersByTimeAsync(110);
        expect(open).toHaveBeenCalledWith(page);
      } finally {
        cleanup();
      }
    });
  }

  it('an unknown page only lands on Settings', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://acct.example.test/?tab=settings&page=account' });
    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const open = vi.spyOn(window.SettingsView, 'openDevicesDeeplink').mockImplementation(() => {});

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(110);

      expect(switchTabSpy).toHaveBeenCalledWith('settings');
      expect(open).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});

describe('handleDeepLinks – #share-plan= (plan import deeplink, med-uo64.3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('strips the fragment BEFORE importing, switches to workouts, and receives the token after 100 ms', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/#share-plan=p1.abc' });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
      const receiveSpy = vi.fn();
      window.WorkoutShare = { receive: receiveSpy };

      window.handleDeepLinks();

      // Fragment stripped synchronously first — a reload must not re-import.
      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
      expect(switchTabSpy).toHaveBeenCalledWith('workouts');
      expect(receiveSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(110);

      expect(receiveSpy).toHaveBeenCalledTimes(1);
      expect(receiveSpy).toHaveBeenCalledWith('p1.abc');
    } finally {
      cleanup();
    }
  });

  it('a #share-gym= link takes the same strip → workouts → receive() path (med-8j5w.3)', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/#share-gym=g1.abc' });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
      const receiveSpy = vi.fn();
      window.WorkoutShare = { receive: receiveSpy };

      window.handleDeepLinks();

      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
      expect(switchTabSpy).toHaveBeenCalledWith('workouts');
      await vi.advanceTimersByTimeAsync(110);
      expect(receiveSpy).toHaveBeenCalledWith('g1.abc');
    } finally {
      cleanup();
    }
  });

  it('with Workouts disabled the share-plan link bounces to Today and never calls receive() (med-uo64.5)', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/#share-plan=p1.abc' });

    try {
      window.featureSettings = { ...(window.featureSettings || {}), workout: false };
      window.featureSettingsLoaded = true;
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
      const receiveSpy = vi.fn();
      window.WorkoutShare = { receive: receiveSpy };

      window.handleDeepLinks();

      expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
      expect(switchTabSpy).toHaveBeenCalledWith('today');
      expect(switchTabSpy).not.toHaveBeenCalledWith('workouts');

      await vi.advanceTimersByTimeAsync(200);

      expect(receiveSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('a #claim= fragment is untouched by the share-plan branch', async () => {
    const { window, cleanup } = loadFrontendEnv({ url: 'https://example.test/#claim=tok123' });

    try {
      const switchTabSpy = vi.spyOn(window, 'switchTab').mockImplementation(() => {});
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
      const receiveSpy = vi.fn();
      window.WorkoutShare = { receive: receiveSpy };

      window.handleDeepLinks();
      await vi.advanceTimersByTimeAsync(200);

      expect(switchTabSpy).not.toHaveBeenCalled();
      expect(replaceStateSpy).not.toHaveBeenCalled();
      expect(receiveSpy).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#claim=tok123');
    } finally {
      cleanup();
    }
  });
});
