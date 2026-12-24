import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadSyncEnv } from './helpers/sync-harness.js';

describe('Offline UI indicators', () => {
  let consoleLogSpy;
  let consoleErrorSpy;

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  describe('offline banner', () => {
    it('shows banner when going offline', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const banner = document.getElementById('offline-banner');
        expect(banner).toBeTruthy();

        // Initially online - banner should be hidden
        window.SyncManager.isOnline = true;
        window.SyncManager.updateOfflineBanner(false);
        expect(banner.classList.contains('hidden')).toBe(true);

        // Go offline
        window.SyncManager.updateOfflineBanner(true);
        expect(banner.classList.contains('hidden')).toBe(false);
      } finally {
        cleanup();
      }
    });

    it('hides banner when coming back online', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const banner = document.getElementById('offline-banner');

        // Start offline
        window.SyncManager.updateOfflineBanner(true);
        expect(banner.classList.contains('hidden')).toBe(false);

        // Come back online
        window.SyncManager.updateOfflineBanner(false);
        expect(banner.classList.contains('hidden')).toBe(true);
      } finally {
        cleanup();
      }
    });

    it('handleOffline shows banner', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const banner = document.getElementById('offline-banner');
        vi.spyOn(window.SyncManager, 'updateStatus').mockResolvedValue(undefined);

        window.SyncManager.handleOffline();

        expect(banner.classList.contains('hidden')).toBe(false);
        expect(window.SyncManager.isOnline).toBe(false);
      } finally {
        cleanup();
      }
    });

    it('handleOnline hides banner', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const banner = document.getElementById('offline-banner');
        vi.spyOn(window.SyncManager, 'updateStatus').mockResolvedValue(undefined);

        // First go offline
        window.SyncManager.handleOffline();
        expect(banner.classList.contains('hidden')).toBe(false);

        // Then come online
        window.SyncManager.handleOnline();
        expect(banner.classList.contains('hidden')).toBe(true);
      } finally {
        cleanup();
      }
    });

    // med-duj9: SyncManager runs in every mode, so local mode (nothing syncs)
    // stays quiet through CSS: the shipped banner carries .wg-cloud-only.
    describe('local mode (med-duj9)', () => {
      const STATIC = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
      const bannerClass = STATIC('../../index.html').match(/id="offline-banner" class="([^"]*)"/)[1];
      const css = STATIC('../../css/styles.css');
      const start = css.indexOf(':root.wg-local-vault .wg-cloud-only,');
      const localRule = css.slice(start, css.indexOf('}', start) + 1);

      function goOffline(local) {
        const env = loadSyncEnv();
        const { window, document } = env;
        const style = document.createElement('style');
        style.textContent = localRule;
        document.head.appendChild(style);
        if (local) document.documentElement.classList.add('wg-local-vault');
        const banner = document.getElementById('offline-banner');
        banner.className = bannerClass;
        vi.spyOn(window.SyncManager, 'updateStatus').mockResolvedValue(undefined);
        window.SyncManager.init(); // registers the online/offline listeners, as bootstrap does in every mode
        window.dispatchEvent(new window.Event('offline'));
        return { env, banner, window };
      }

      it('keeps the banner invisible when the device goes offline', () => {
        const { env, banner, window } = goOffline(true);
        try {
          expect(banner.classList.contains('hidden')).toBe(false);
          expect(window.getComputedStyle(banner).display).toBe('none');
        } finally {
          env.cleanup();
        }
      });

      it('still shows the banner in account mode', () => {
        const { env, banner, window } = goOffline(false);
        try {
          expect(banner.classList.contains('hidden')).toBe(false);
          expect(window.getComputedStyle(banner).display).not.toBe('none');
        } finally {
          env.cleanup();
        }
      });
    });
  });

  // med-mgvo: cloud writes are local-first, so going offline toggles ONLY the
  // banner — no button is disabled (the old sweep made Finish a silent no-op).
  describe('offline never disables buttons', () => {
    it('leaves write buttons (static ids and workout actions) enabled and untouched', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const container = document.createElement('div');
        container.innerHTML = '<button id="add-btn"></button>'
          + '<button id="food-modal-save-btn"></button>'
          + '<button id="session-add-exercise-save-btn"></button>'
          + '<button id="workout-session-finish-btn"></button>';
        document.body.appendChild(container);
        const before = container.innerHTML;

        window.SyncManager.handleOffline();

        expect(document.getElementById('offline-banner').classList.contains('hidden')).toBe(false);
        for (const btn of container.querySelectorAll('button')) {
          expect(btn.disabled).toBe(false);
        }
        expect(container.innerHTML).toBe(before);
        expect(document.querySelector('[data-offline-disabled], .offline-disabled, .offline-disabled-tooltip')).toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  describe('showToast', () => {
    it('renders a kit .wg-toast in the .wg-toasts stack, with the type modifier', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        window.SyncManager.showToast('hello', 'info');
        const toast = document.querySelector('body > .wg-toasts > .wg-toast');
        expect(toast).toBeTruthy();
        expect(toast.querySelector('.wg-toast__text').textContent).toBe('hello');
        expect(toast.className).toBe('wg-toast');

        window.SyncManager.showToast('saved', 'success');
        window.SyncManager.showToast('nope', 'error');
        const toasts = document.querySelectorAll('.wg-toasts > .wg-toast');
        expect(toasts).toHaveLength(3);
        expect(toasts[1].classList.contains('wg-toast--ok')).toBe(true);
        expect(toasts[2].classList.contains('wg-toast--danger')).toBe(true);
        expect(toasts[2].getAttribute('role')).toBe('alert');
      } finally {
        cleanup();
      }
    });

    it('safeToast-style action: the button runs onClick once and dismisses the toast', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const onClick = vi.fn();
        const onDismiss = vi.fn();
        const ctl = window.SyncManager.showToast('Reading deleted', 'info', {
          action: { label: 'Undo', onClick },
          onDismiss,
        });
        const btn = ctl.root.querySelector('.wg-toast__undo');
        expect(btn.textContent).toBe('Undo');
        btn.click();
        expect(onClick).toHaveBeenCalledOnce();
        expect(onDismiss).toHaveBeenCalledOnce();
        expect(document.querySelector('.wg-toast')).toBeNull();
        // The empty stack container goes with its last toast.
        expect(document.querySelector('.wg-toasts')).toBeNull();
      } finally {
        cleanup();
      }
    });

    // testscenarios/common/med-second-tap.yaml (bd med-jr5c)
    it('tapPause: the action is dead for 1.5 s and keeps the focus; the duration counts from the end of it', () => {
      const { window, document, cleanup } = loadSyncEnv();
      const timers = [];
      window.setTimeout = (fn, ms) => { timers.push([ms, fn]); return timers.length; };
      try {
        const onClick = vi.fn();
        const { root } = window.SyncManager.showToast('Aspirin taken', 'success', {
          action: { label: 'Undo', onClick }, duration: 8000, tapPause: true,
        });
        const btn = root.querySelector('.wg-toast__undo');
        expect(btn.getAttribute('aria-disabled')).toBe('true');
        btn.focus();
        btn.click();
        root.click();
        expect(onClick).not.toHaveBeenCalled();
        expect(document.querySelector('.wg-toast')).toBe(root);
        expect(timers.map(([ms]) => ms)).toEqual([1500, 9500]);
        timers[0][1]();
        expect(btn.hasAttribute('aria-disabled')).toBe(false);
        expect(document.activeElement).toBe(btn);
        expect(onClick).not.toHaveBeenCalled(); // no tap was kept
        btn.click();
        expect(onClick).toHaveBeenCalledOnce();
        // Without it, and for a toast with nothing to press, nothing waits.
        timers.length = 0;
        const other = window.SyncManager.showToast('Entry deleted', 'info', { action: { label: 'Undo', onClick } }).root;
        expect(other.querySelector('.wg-toast__undo').hasAttribute('aria-disabled')).toBe(false);
        window.SyncManager.showToast('Confirmed!', 'info', { tapPause: true });
        expect(timers.map(([ms]) => ms)).toEqual([5000, 3000]);
      } finally {
        cleanup();
      }
    });

    // A fake clock for setTimeout and performance.now together: run(ms) lets time pass.
    const fakeTime = (window) => {
      let now = 10000;
      let ids = 0;
      const due = new Map();
      window.setTimeout = (fn, ms) => { due.set(++ids, { fn, at: now + ms }); return ids; };
      window.clearTimeout = (id) => { due.delete(id); };
      vi.spyOn(window.performance, 'now').mockImplementation(() => now);
      return (ms) => {
        const end = now + ms;
        for (;;) {
          const next = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
          if (!next) break;
          due.delete(next[0]);
          now = next[1].at;
          next[1].fn();
        }
        now = end;
      };
    };

    it('tapPause: a new toast pushes the older dose toast up, whose Undo pauses again and stays usable as long as before', () => {
      const { window, cleanup } = loadSyncEnv();
      const run = fakeTime(window);
      try {
        const undoA = vi.fn();
        const undoB = vi.fn();
        const show = (text, onClick, tapPause = true) => window.SyncManager.showToast(text, 'success', { action: { label: 'Undo', onClick }, tapPause }).root;
        const a = show('A taken', undoA);
        const btnA = a.querySelector('.wg-toast__undo');
        const dead = () => btnA.hasAttribute('aria-disabled');
        run(2000); // A's pause is over, 4500 ms left
        expect(dead()).toBe(false);
        show('B taken', undoB);
        btnA.click(); // the second tap on Take B
        run(1000);
        btnA.click();
        expect(undoA).not.toHaveBeenCalled();
        expect(dead()).toBe(true);
        // A third toast in the pause: one pause from now, not two on top of each other.
        const food = show('Entry deleted', vi.fn(), false);
        expect(food.querySelector('.wg-toast__undo').hasAttribute('aria-disabled')).toBe(false);
        run(600); // B's pause would have ended here
        expect(dead()).toBe(true);
        run(900);
        expect(dead()).toBe(false);
        run(4499); // the 4500 ms it had left, all of them with a live Undo
        expect(a.isConnected).toBe(true);
        btnA.click();
        expect(undoA).toHaveBeenCalledOnce();
        expect(undoB).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    });

    it('tapPause: a new toast does not pause a row delete\'s Undo again: its time is fixed, so Undo keeps its 5 s (med-rnn7)', () => {
      const { window, cleanup } = loadSyncEnv();
      try {
        const run = fakeTime(window);
        const onClick = vi.fn();
        const btn = window.SyncManager.showToast('Entry deleted', 'info', { action: { label: 'Undo', onClick }, duration: 0, tapPause: true })
          .root.querySelector('.wg-toast__undo');
        run(1000);
        window.SyncManager.showToast('Aspirin taken', 'success', { action: { label: 'Undo', onClick: () => {} }, duration: 8000, tapPause: true });
        expect(btn.getAttribute('aria-disabled')).toBe('true');
        run(500);
        expect(btn.hasAttribute('aria-disabled')).toBe(false);
        run(2500);
        window.SyncManager.showToast('Another message', 'info');
        btn.click();
        expect(onClick).toHaveBeenCalledOnce();
      } finally {
        cleanup();
      }
    });

    it('tapPause: Undo on the newest dose toast drops the older one under the finger: a double tap undoes one dose', () => {
      const { window, cleanup } = loadSyncEnv();
      const run = fakeTime(window);
      try {
        const undoA = vi.fn();
        const undoB = vi.fn();
        const [btnA, btnB] = [undoA, undoB].map((onClick) => window.SyncManager
          .showToast('taken', 'success', { action: { label: 'Undo', onClick }, tapPause: true }).root.querySelector('.wg-toast__undo'));
        run(2000);
        btnB.click();
        btnA.click();
        expect(undoB).toHaveBeenCalledOnce();
        expect(undoA).not.toHaveBeenCalled();
        run(3100); // past the look-back too: a jsdom click's timeStamp is not on the fake clock
        btnA.click();
        expect(undoA).toHaveBeenCalledOnce();
        run(60000); // nothing left to fire on toasts that are gone
        expect(window.document.querySelector('.wg-toast')).toBeNull();
      } finally {
        cleanup();
      }
    });

    it('tapPause: Undo goes by the tap\'s own time: one made in the pause does nothing even when it arrives after it', () => {
      const { window, cleanup } = loadSyncEnv();
      const timers = [];
      window.setTimeout = (fn) => { timers.push(fn); return timers.length; };
      const clock = vi.spyOn(window.performance, 'now');
      try {
        const onClick = vi.fn();
        const btn = window.SyncManager.showToast('Aspirin taken', 'success', { action: { label: 'Undo', onClick }, tapPause: true })
          .root.querySelector('.wg-toast__undo');
        // timeStamp on performance.now()'s clock, as in a browser (jsdom's is not).
        const fire = (name, at, pointer = {}, target = btn) => {
          const e = Object.assign(new window.MouseEvent(name, { bubbles: true, detail: 1 }), { isPrimary: true, pointerType: 'touch', ...pointer });
          Object.defineProperty(e, 'timeStamp', { value: at });
          target.dispatchEvent(e);
        };
        clock.mockReturnValue(10000);
        timers[0]();
        clock.mockReturnValue(10200);
        fire('click', 9400);
        fire('pointerdown', 9950);
        // A second finger or a mouse click elsewhere while the first is down changes nothing.
        fire('pointerdown', 10050, { isPrimary: false });
        fire('pointercancel', 10060, { isPrimary: false });
        for (const name of ['pointerdown', 'pointerup', 'click']) fire(name, 10070, { pointerType: 'mouse' }, window.document.body);
        fire('pointerup', 10100);
        fire('click', 10100);
        expect(onClick).not.toHaveBeenCalled();
        // Down in the pause, held long after it.
        fire('pointerdown', 9950);
        clock.mockReturnValue(60000);
        fire('pointerup', 59980);
        fire('click', 59980);
        expect(onClick).not.toHaveBeenCalled();
        fire('pointerdown', 59990);
        fire('click', 59995);
        expect(onClick).toHaveBeenCalledOnce();
      } finally {
        cleanup();
      }
    });

    it('auto-dismisses after duration and caps the stack at three', async () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        for (let i = 0; i < 4; i++) window.SyncManager.showToast(`t${i}`, 'info', { duration: 20 });
        const texts = [...document.querySelectorAll('.wg-toast__text')].map((el) => el.textContent);
        expect(texts).toEqual(['t1', 't2', 't3']);
        await new Promise((r) => setTimeout(r, 80));
        expect(document.querySelector('.wg-toast')).toBeNull();
      } finally {
        cleanup();
      }
    });
  });

  describe('init sets offline banner based on initial state', () => {
    it('shows banner on init when offline', () => {
      const { window, document, cleanup } = loadSyncEnv();
      try {
        const banner = document.getElementById('offline-banner');
        // SyncManager.init is called during loadSyncEnv
        // The harness sets navigator.onLine based on JSDOM defaults (true)
        // So banner should be hidden initially
        // Let's test by simulating offline init
        window.SyncManager.isOnline = false;
        window.SyncManager.updateOfflineBanner(true);
        expect(banner.classList.contains('hidden')).toBe(false);
      } finally {
        cleanup();
      }
    });
  });
});
