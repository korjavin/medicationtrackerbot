import { describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv, createMockResponse, pullToRefresh } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { macrotask, signal } from './helpers/settle.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const BOOTSTRAP_JS = path.join(REPO_ROOT, 'web/static/js/features/bootstrap.js');

function stubFetch(window, payload) {
    vi.spyOn(window, 'fetch').mockImplementation(async (url) => {
        if (url === '/api/bootstrap') return createMockResponse({ json: payload });
        return createMockResponse({ json: {} });
    });
}

function stubBootstrapGlobals(window, switchTabSpy) {
    window.switchTab = switchTabSpy;
    window.handleDeepLinks = vi.fn();
}

// med-tc1.10 — the settle point IS the call under test. Every case here asserts
// which section bootstrap lands on, and bootstrap reaches that decision through
// checkAuth().then → mountCanonicalBottomNav → switchTab(readSavedActiveTab()).
// The old `setTimeout(r, 50)` bet that the whole chain fits in 50ms of wall
// clock; resolving from inside the spy (the #716 pattern) makes "switchTab has
// been called" a fact instead. bootstrap calls switchTab exactly once — the
// deep-link router is stubbed out and the nav's onChange only fires on a tap —
// so this same barrier also settles the `not.toHaveBeenCalledWith(...)` half:
// after it, the one and only call has already happened.
function spySwitchTab() {
    const called = signal();
    return { spy: vi.fn(() => called.fire()), called };
}

// bd med-h3eh, seen once in CI: app.js threw at an unguarded lookup and the page
// stayed empty with no word about it. Which element was missing is unknown; the
// settings switches here are a guess that takes the same path.
describe('a start-up that breaks', () => {
    const NOTE = "The app didn't start. Reload to try again. If it happens again, don't delete the app or its data: your records may be only on this device.";
    const start = async (window) => {
        const logged = signal();
        const error = vi.spyOn(console, 'error').mockImplementation((...args) => {
            if (args[0] === '[bootstrap] start-up failed') logged.fire();
        });
        window.eval(fs.readFileSync(BOOTSTRAP_JS, 'utf8'));
        await logged.wait;
        return error.mock.calls.filter((c) => c[0] === '[bootstrap] start-up failed');
    };

    it.each([['with', true], ['without', false]])('app.js stopped at its first switch: Today says so and offers Reload, %s the icon script', async (_, icons) => {
        allowConsoleNoise();
        const { window, document, appError, cleanup } = loadFrontendEnv({ withoutElements: true });
        try {
            expect(appError.message).toMatch(/null.*addEventListener/);
            if (!icons) delete window.WGIcons;
            stubFetch(window, { features: { bp: true, weight: true, medication: true } });
            const lines = await start(window);

            const note = document.querySelector('#today-content > .wg-note--warn[role="alert"]');
            expect(note.querySelector('span').textContent).toBe(NOTE);
            expect(!!note.querySelector('.wg-ico svg')).toBe(icons);
            expect([...note.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Reload']);
            expect(lines).toHaveLength(1);
            if (icons) { // as in CI; without them the tab bar already fails, one step earlier
                expect(lines[0][1]).toBe('ReferenceError');
                expect(lines[0][2]).toMatch(/^\/static\/js\/app\.js:\d+/);
            }
        } finally {
            cleanup();
        }
    });

    it('app.js never loaded: the note still shows', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.checkAuth = undefined;
            await start(window);
            expect(document.getElementById('startup-failed-note')).not.toBeNull();
        } finally {
            cleanup();
        }
    });

    it('switchTab marks Today open, then throws before drawing it: the note shows', async () => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, { features: { bp: true, weight: true, medication: true } });
            window.AppKernel.register('broken', { onTabSwitch() { throw new Error('broken'); } });
            await start(window);
            expect(window.AppStore.get('currentTab')).toBe('today');
            expect(document.querySelectorAll('#today-content > #startup-failed-note')).toHaveLength(1);
        } finally {
            cleanup();
        }
    });

    // cloud-boot.js sends a signed-out browser to /unlock and resolves, so this
    // page starts without a vault while it is being left.
    it.each([
        ['signed out', async () => ({ ok: false, status: 401, text: async () => '' })],
        ['no network', async () => { throw new TypeError('Failed to fetch'); }],
    ])('%s: the reads fail, no note flashes up', async (_, fetch) => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            window.MedTrackerCloudReady = Promise.resolve();
            window.fetch = fetch;
            const opened = signal();
            const ready = window.AppBack.ready;
            window.AppBack.ready = () => { ready(); opened.fire(); }; // the last step of the start
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            window.eval(fs.readFileSync(BOOTSTRAP_JS, 'utf8'));
            await opened.wait;
            await macrotask();
            expect(document.getElementById('startup-failed-note')).toBeNull();
            expect(error.mock.calls.some((c) => c[0] === '[bootstrap] start-up failed')).toBe(false);
        } finally {
            cleanup();
        }
    });

    it.each([
        ['Error', 'Error'],
        ['RangeError', 'RangeError'],
        ['Ramipril /js/ramipril.js:8', 'Error'],
    ])('a failure after a section opened is logged only, without the error\'s own text (name %s)', async (name, loggedName) => {
        allowConsoleNoise();
        const { window, document, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, { features: { bp: true, weight: true, medication: true } });
            const message = 'Metformin\n    at https://acct.example.test/js/metformin.js:7';
            // The stack as Chromium writes it, name and message first.
            window.handleDeepLinks = () => {
                throw Object.assign(new Error(message), { name, stack: `${name}: ${message}\n    at f (https://acct.example.test/static/js/app.js:12:3)` });
            };
            const lines = await start(window);
            expect(window.AppStore.get('currentTab')).toBe('today');
            expect(document.getElementById('startup-failed-note')).toBeNull();
            expect(lines).toHaveLength(1);
            expect(lines[0].slice(1)).toEqual([loggedName, '/static/js/app.js:12']);
        } finally {
            cleanup();
        }
    });
});

describe('bootstrap.js initial-section restore', () => {
    it('calls switchTab("today") for a fresh user (no saved active tab)', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, {
                features: { bp: true, weight: true, medication: true }
            });

            const { spy: switchTabSpy, called } = spySwitchTab();
            stubBootstrapGlobals(window, switchTabSpy);

            const bootstrapSource = fs.readFileSync(BOOTSTRAP_JS, 'utf8');
            window.eval(bootstrapSource);

            await called.wait;

            expect(switchTabSpy).toHaveBeenCalledWith('today');
        } finally {
            cleanup();
        }
    });

    it('restores switchTab("bp") when mt-active-tab="bp" and bp feature is enabled', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, {
                features: { bp: true, weight: true, medication: true }
            });
            window.featureSettings = { bp: true, weight: true, medication: true };
            window.localStorage.setItem('mt-active-tab', 'bp');
            window.localStorage.setItem('mt-active-tab-at', String(Date.now()));

            const { spy: switchTabSpy, called } = spySwitchTab();
            stubBootstrapGlobals(window, switchTabSpy);

            const bootstrapSource = fs.readFileSync(BOOTSTRAP_JS, 'utf8');
            window.eval(bootstrapSource);

            await called.wait;

            expect(switchTabSpy).toHaveBeenCalledWith('bp');
        } finally {
            cleanup();
        }
    });

    it('falls back to switchTab("today") when the saved section is older than 30 min', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, {
                features: { bp: true, weight: true, medication: true }
            });
            window.featureSettings = { bp: true, weight: true, medication: true };
            window.localStorage.setItem('mt-active-tab', 'bp');
            // Last activity 31 minutes ago — past the 30-min restore window.
            window.localStorage.setItem('mt-active-tab-at', String(Date.now() - 31 * 60 * 1000));

            const { spy: switchTabSpy, called } = spySwitchTab();
            stubBootstrapGlobals(window, switchTabSpy);

            const bootstrapSource = fs.readFileSync(BOOTSTRAP_JS, 'utf8');
            window.eval(bootstrapSource);

            await called.wait;

            expect(switchTabSpy).toHaveBeenCalledWith('today');
            expect(switchTabSpy).not.toHaveBeenCalledWith('bp');
        } finally {
            cleanup();
        }
    });

    it('falls back to switchTab("today") when the saved section has no activity timestamp', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, {
                features: { bp: true, weight: true, medication: true }
            });
            window.featureSettings = { bp: true, weight: true, medication: true };
            // Legacy state: section saved before timestamps were introduced.
            window.localStorage.setItem('mt-active-tab', 'bp');

            const { spy: switchTabSpy, called } = spySwitchTab();
            stubBootstrapGlobals(window, switchTabSpy);

            const bootstrapSource = fs.readFileSync(BOOTSTRAP_JS, 'utf8');
            window.eval(bootstrapSource);

            await called.wait;

            expect(switchTabSpy).toHaveBeenCalledWith('today');
            expect(switchTabSpy).not.toHaveBeenCalledWith('bp');
        } finally {
            cleanup();
        }
    });

    it('falls back to switchTab("today") when mt-active-tab points to a disabled feature', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, {
                features: { bp: false, weight: true, medication: true }
            });
            window.featureSettings = { bp: false, weight: true, medication: true };
            window.localStorage.setItem('mt-active-tab', 'bp');
            window.localStorage.setItem('mt-active-tab-at', String(Date.now()));

            const { spy: switchTabSpy, called } = spySwitchTab();
            stubBootstrapGlobals(window, switchTabSpy);

            const bootstrapSource = fs.readFileSync(BOOTSTRAP_JS, 'utf8');
            window.eval(bootstrapSource);

            await called.wait;

            expect(switchTabSpy).toHaveBeenCalledWith('today');
            expect(switchTabSpy).not.toHaveBeenCalledWith('bp');
        } finally {
            cleanup();
        }
    });

    it('falls back to switchTab("today") when mt-active-tab is an unknown id', async () => {
        allowConsoleNoise();
        const { window, cleanup } = loadFrontendEnv();
        try {
            stubFetch(window, {
                features: { bp: true, weight: true, medication: true }
            });
            window.featureSettings = { bp: true, weight: true, medication: true };
            window.localStorage.setItem('mt-active-tab', 'unknown-id');
            window.localStorage.setItem('mt-active-tab-at', String(Date.now()));

            const { spy: switchTabSpy, called } = spySwitchTab();
            stubBootstrapGlobals(window, switchTabSpy);

            const bootstrapSource = fs.readFileSync(BOOTSTRAP_JS, 'utf8');
            window.eval(bootstrapSource);

            await called.wait;

            expect(switchTabSpy).toHaveBeenCalledWith('today');
            expect(switchTabSpy).not.toHaveBeenCalledWith('unknown-id');
        } finally {
            cleanup();
        }
    });
});

// Pull to refresh on Today (bd med-y7b4.6): the sync pull only — so with no
// account (local mode) there is nothing to pull and no gesture.
describe('Today pull to refresh (med-y7b4.6)', () => {
    function today() {
        const env = loadFrontendEnv();
        env.window.AppStore.set('currentTab', 'today');
        env.window.safeToast = vi.fn();
        return env;
    }

    it('runs the sync pull only, never the Health import; new entries show an ok toast', async () => {
        const { window, cleanup } = today();
        try {
            const calls = [];
            window.AppRefresh.setImport(async () => { calls.push('import'); return { added: 3 }; }, 'Apple Health', () => true);
            window.AppRefresh.setSync(async () => { calls.push('pull'); return { arrived: true }; });
            pullToRefresh(window);
            const pill = window.document.querySelector('#today-view .wg-ptr');
            expect(pill.textContent).toBe('Syncing…');
            expect(pill.previousElementSibling.classList.contains('wg-appbar')).toBe(true);
            await window.AppRefresh.run();
            expect(calls).toEqual(['pull']);
            expect(window.safeToast).toHaveBeenCalledWith('Synced · new entries', 'success');
        } finally {
            cleanup();
        }
    });

    it('nothing new: the pill just goes, no toast', async () => {
        const { window, cleanup } = today();
        try {
            window.AppRefresh.setSync(async () => ({ arrived: false }));
            pullToRefresh(window);
            await window.AppRefresh.run();
            await macrotask();
            expect(window.document.querySelector('.wg-ptr')).toBeNull();
            expect(window.safeToast).not.toHaveBeenCalled();
        } finally {
            cleanup();
        }
    });

    // med-nh65: Today re-renders the card under the finger mid-gesture; the
    // touch's later events land on the detached card, not document.
    it('a card re-rendered under the finger still ends the pull: past the threshold it syncs once, below it cancels', async () => {
        const { window, cleanup } = today();
        try {
            const doc = window.document;
            const syncer = vi.fn(async () => ({ arrived: false }));
            window.AppRefresh.setSync(syncer);
            const gesture = (dy) => {
                const card = doc.createElement('div');
                doc.getElementById('today-view').appendChild(card);
                pullToRefresh(window, dy, { release: false, target: card });
                expect(doc.querySelector('#today-view .wg-ptr')).not.toBeNull();
                card.remove();
                card.dispatchEvent(new window.Event('touchend', { bubbles: true }));
            };

            gesture(30);
            expect(doc.querySelector('.wg-ptr')).toBeNull();
            expect(syncer).not.toHaveBeenCalled();

            gesture(100);
            await window.AppRefresh.run();
            await macrotask();
            expect(syncer).toHaveBeenCalledTimes(1);
            expect(doc.querySelector('.wg-ptr')).toBeNull();
        } finally {
            cleanup();
        }
    });

    it('local mode: no sync registered, so no gesture and no pull', async () => {
        const { window, cleanup } = today();
        try {
            const importer = vi.fn(async () => ({ added: 1 }));
            window.AppRefresh.setImport(importer, 'Apple Health', () => true);
            pullToRefresh(window, 100, { release: false });
            expect(window.document.querySelector('.wg-ptr')).toBeNull();
            window.document.body.dispatchEvent(new window.Event('touchend'));
            await window.AppRefresh.run('today');
            expect(importer).not.toHaveBeenCalled();
            expect(window.safeToast).not.toHaveBeenCalled();
        } finally {
            cleanup();
        }
    });
});
