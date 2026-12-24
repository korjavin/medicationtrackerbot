// C3a Task 5: the Telegram onboarding module drives the real DOM off
// GET /api/telegram/status. These tests exercise the branching that manual
// checking can't cheaply guarantee: the wizard self-gate when Telegram is
// disabled, the Skip consent path, and rendering the linked/test state.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { mountTelegram } from '../telegram.js';
import { limitReturnUploads, recomputeOnReturn } from '../reminders.js';
import { createInMemoryRecordsPort } from '../../../static/js/tests/helpers/cloud-shim-harness.js';
import { createApiRouter } from '../apishim.js';
import { allowConsoleNoise } from '../../../static/js/tests/helpers/setup.js';
import { installDialogs, answerDialog } from './helpers/dialogs.js';

const { recomputeAndPush } = vi.hoisted(() => ({ recomputeAndPush: vi.fn(async () => {}) }));
vi.mock('../reminders.js', async (importOriginal) => ({ ...(await importOriginal()), recomputeAndPush }));

let dom;
let app;

function fetchStub(routes) {
  return vi.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const handler = routes[`${method} ${url}`] ?? routes[url];
    if (!handler) return { ok: false, status: 404, json: async () => ({}) };
    return typeof handler === 'function' ? handler(opts) : handler;
  });
}

// Records port over an in-memory map, keyed by recordId within each type —
// mirrors inbox-apply.test.js's fakeRecords so the real createApiRouter can
// run against it without IndexedDB/crypto.
function fakeRecords(seed = {}) {
  const store = JSON.parse(JSON.stringify(seed));
  return {
    list: async (type) => (store[type] || []).map((r) => ({ ...r })),
    put: async (type, record) => {
      store[type] = (store[type] || []).filter((r) => r.recordId !== record.recordId);
      store[type].push({ ...record });
      return record;
    },
    putIfAbsent: async (type, record) => {
      const existing = (store[type] || []).find((r) => r.recordId === record.recordId);
      if (existing) return existing;
      (store[type] = store[type] || []).push({ ...record });
      return record;
    },
    del: async (type, id) => {
      store[type] = (store[type] || []).filter((r) => r.recordId !== id);
    },
  };
}

beforeEach(() => {
  dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'https://acct.example.test/', runScripts: 'outside-only' });
  global.document = dom.window.document;
  app = dom.window.document.getElementById('app');
  // DEFAULT_PREFS_PORT reads window.apiCall (the seam apishim.js installs in
  // production). Tests that don't care about the glossary never override
  // prefsPort, so give window.apiCall a harmless default here rather than
  // letting DEFAULT_PREFS_PORT's real load throw ReferenceError: window is
  // not defined on every unrelated linked-state render.
  global.window = dom.window;
  dom.window.apiCall = vi.fn(async () => ({ note: '' }));
  installDialogs(dom.window);
});

afterEach(() => {
  dom.window.close();
  delete global.document;
  delete global.fetch;
  delete global.window;
  vi.useRealTimers();
});

describe('telegram.js onboarding module', () => {
  it.each(['status', 'status-error', 'glossary', 'diagnostics', 'poll', 'teardown'])('does not paint a pending %s read after provider reload commits or the mount leaves', async (stage) => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const linked = { enabled: true, state: 'linked', bot_username: 'tracker_bot' };
    let statusCalls = 0;
    global.fetch = vi.fn(async (url) => {
      if (url === '/api/telegram/status') {
        statusCalls++;
        if (stage.startsWith('status') || stage === 'teardown' || (stage === 'poll' && statusCalls > 1)) return pending;
        return { ok: true, json: async () => stage === 'poll' ? { enabled: true, state: 'pending' } : linked };
      }
      if (stage === 'diagnostics') return pending;
      return { ok: true, json: async () => ({}) };
    });
    const prefsPort = { get: vi.fn(() => stage === 'glossary' ? pending : Promise.resolve('')), set: vi.fn() };
    if (stage === 'poll') vi.useFakeTimers();
    const mounting = mountTelegram(app, { prefsPort });
    if (!stage.startsWith('status') && stage !== 'teardown') await mounting;
    if (stage === 'poll') await vi.advanceTimersByTimeAsync(2500);
    const before = app.innerHTML;
    const beforeValue = app.querySelector('textarea')?.value;
    if (stage === 'teardown') app.remove();
    else dom.window.document.documentElement.setAttribute('data-provider-reload-committed', '');
    release(stage === 'glossary' ? 'late glossary' : stage === 'status-error' ? { ok: false, status: 401 } : {
      ok: true, json: async () => stage === 'diagnostics' ? { last_error: 'late error' } : linked,
    });
    await mounting;
    if (stage === 'poll') await vi.advanceTimersByTimeAsync(0);
    else await new Promise((resolve) => setTimeout(resolve, 0));
    expect(app.innerHTML).toBe(before);
    expect(app.querySelector('textarea')?.value).toBe(beforeValue);
    if (stage.startsWith('status')) {
      expect(prefsPort.get).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('self-hides in the wizard when Telegram is disabled (calls onDone, renders nothing)', async () => {
    // Disabled => routes unregistered => status 404 => module treats as disabled.
    global.fetch = fetchStub({});
    const onDone = vi.fn();
    await mountTelegram(app, { onDone });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(app.querySelector('section')).toBeNull();
  });

  it('renders the consent screen with a Skip button in wizard mode and posts skip', async () => {
    const fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
      'POST /api/telegram/skip': { ok: true, json: async () => ({ skipped: true }) },
    });
    global.fetch = fetch;
    const onDone = vi.fn();
    await mountTelegram(app, { onDone });

    expect(app.querySelector('#tg-accept').className).toBe('wg-btn wg-btn--primary');
    const skip = app.querySelector('#tg-skip');
    expect(skip).not.toBeNull();
    expect(skip.className).toBe('wg-btn wg-btn--ghost');

    skip.dispatchEvent(new dom.window.Event('click'));
    await vi.waitFor(() => {
      if (onDone.mock.calls.length === 0) throw new Error('skip not resolved yet');
    });
    expect(fetch).toHaveBeenCalledWith('/api/telegram/skip', { method: 'POST' });
  });

  // med-x988: the consent step must fit one phone screen — a short summary and
  // the actions up top, the long relay/privacy explanation collapsed below them.
  it('keeps the long Telegram explanation collapsed below the actions', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
    });
    await mountTelegram(app, { onDone: vi.fn() });

    const details = app.querySelector('#tg-privacy');
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    expect(details.querySelector('summary').textContent).toBe('What the server and Telegram see');
    expect(details.textContent).toContain('What the server sees:');
    expect(details.textContent).toContain('Messages you send transit the relay.');
    // Nothing but the one-line summary paragraph sits outside the fold.
    const section = app.querySelector('section');
    expect(section.querySelectorAll(':scope > p')).toHaveLength(1);
    expect(section.querySelector(':scope > p').textContent.replace(/\s+/g, ' ')).toContain("pass through this server unencrypted. The text of a coming Telegram reminder is stored on our server in a form we can read until it is sent or you unlink Telegram; with detailed reminders it includes medication names.");
    // The primary action comes before the fold, so it is on screen without scrolling.
    const accept = app.querySelector('#tg-accept');
    expect(accept.compareDocumentPosition(details) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('omits the Skip button in settings mode (no onDone)', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
    });
    await mountTelegram(app, {});
    expect(app.querySelector('#tg-accept')).not.toBeNull();
    expect(app.querySelector('#tg-skip')).toBeNull();
  });

  // med-vb7: in the wizard the section is the page and owns the <h1>; mounted
  // in Settings it sits under the page's own <h1> next to <h2> siblings, so a
  // second <h1> there would both look wrong and break the heading outline.
  it('titles itself <h1> in the wizard but <h2> in settings mode', async () => {
    const status = {
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
    };

    global.fetch = fetchStub(status);
    await mountTelegram(app, { onDone: () => {} });
    expect(app.querySelector('h1')).not.toBeNull();
    expect(app.querySelector('h2')).toBeNull();

    app.innerHTML = '';
    global.fetch = fetchStub(status);
    await mountTelegram(app, {});
    expect(app.querySelector('h1')).toBeNull();
    expect(app.querySelector('h2').textContent).toBe('Chat with your tracker on Telegram');
  });

  it('pending state renders the deep-link button, not a linkless waiting page', async () => {
    // Regression (med-eas.31): the poll on the 'pending' state used to clobber
    // the create-bot page with a linkless "waiting" page. Status now carries the
    // deep link so the button persists (and survives a reload).
    const deepLink = 'https://t.me/newbot/mt_manager/mt_vzv3ih3d_bot?name=Med+Tracker';
    global.fetch = fetchStub({
      '/api/telegram/status': {
        ok: true,
        json: async () => ({ enabled: true, state: 'pending', suggested_username: 'mt_vzv3ih3d_bot', deep_link: deepLink }),
      },
    });
    await mountTelegram(app, {});
    const link = app.querySelector('#tg-deep-link');
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe(deepLink);
    expect(app.querySelector('#tg-suggested').textContent).toBe('mt_vzv3ih3d_bot');
  });

  it('pending state surfaces the BYO form and Start-over alongside the deep link (med-eas.32)', async () => {
    // The always-works fallbacks must be reachable while pending — a lost
    // managed_bot_created webhook update otherwise strands the account until
    // the 1h TTL expires.
    global.fetch = fetchStub({
      '/api/telegram/status': {
        ok: true,
        json: async () => ({ enabled: true, state: 'pending', suggested_username: 'mt_x_bot', deep_link: 'https://t.me/newbot/mt_manager/mt_x_bot' }),
      },
    });
    await mountTelegram(app, {});
    expect(app.querySelector('#tg-deep-link')).not.toBeNull();
    expect(app.querySelector('#tg-byo-token')).not.toBeNull();
    expect(app.querySelector('#tg-byo-submit')).not.toBeNull();
    expect(app.querySelector('#tg-reset')).not.toBeNull();
  });

  it('Start-over posts /api/telegram/reset and returns to the consent screen', async () => {
    let state = 'pending';
    const fetch = fetchStub({
      '/api/telegram/status': () => ({
        ok: true,
        json: async () => ({ enabled: true, state, suggested_username: 'mt_x_bot', deep_link: 'https://t.me/newbot/mt_manager/mt_x_bot' }),
      }),
      'POST /api/telegram/reset': () => {
        state = 'none';
        return { ok: true, json: async () => ({ reset: true }) };
      },
    });
    global.fetch = fetch;
    await mountTelegram(app, {});

    app.querySelector('#tg-reset').dispatchEvent(new dom.window.Event('click'));
    await vi.waitFor(() => {
      if (!app.querySelector('#tg-accept')) throw new Error('consent screen not rendered yet');
    });
    expect(fetch).toHaveBeenCalledWith('/api/telegram/reset', { method: 'POST' });
    expect(app.querySelector('#tg-deep-link')).toBeNull();
  });

  it('Start-over renders the actual server state when the webhook won the race (bot_created, not consent)', async () => {
    // Reset only deletes the pending row; if the managed_bot_created webhook
    // completed just before the click, reset still succeeds while the bot row
    // exists. The client must show the created bot, not paint consent over it.
    const fetch = fetchStub({
      '/api/telegram/status': (() => {
        let calls = 0;
        return () => ({
          ok: true,
          json: async () => (++calls === 1
            ? { enabled: true, state: 'pending', suggested_username: 'mt_x_bot', deep_link: 'https://t.me/newbot/mt_manager/mt_x_bot' }
            : { enabled: true, state: 'bot_created', bot_username: 'mt_x_bot' }),
        });
      })(),
      'POST /api/telegram/reset': { ok: true, json: async () => ({ reset: true }) },
    });
    global.fetch = fetch;
    await mountTelegram(app, {});

    app.querySelector('#tg-reset').dispatchEvent(new dom.window.Event('click'));
    await vi.waitFor(() => {
      if (!app.querySelector('#tg-bot-link')) throw new Error('open-bot page not rendered yet');
    });
    expect(app.querySelector('#tg-accept')).toBeNull();
    expect(app.querySelector('#tg-bot-link').textContent).toBe('Open @mt_x_bot');
  });

  it('a stale in-flight status poll cannot repaint the pending page after reset', async () => {
    // Race: a poll tick's GET /status is in flight when Start-over completes.
    // The stale response (still 'pending') must not repaint the create-bot
    // page over the consent screen or restart the stopped interval.
    vi.useFakeTimers();
    let state = 'pending';
    let releaseStale;
    const stale = new Promise((r) => { releaseStale = r; });
    let statusCalls = 0;
    const pendingBody = { enabled: true, state: 'pending', suggested_username: 'mt_x_bot', deep_link: 'https://t.me/newbot/mt_manager/mt_x_bot' };
    global.fetch = fetchStub({
      '/api/telegram/status': () => {
        statusCalls++;
        if (statusCalls === 2) {
          // first poll tick — hold it in flight across the reset
          return stale.then(() => ({ ok: true, json: async () => pendingBody }));
        }
        return { ok: true, json: async () => ({ ...pendingBody, state }) };
      },
      'POST /api/telegram/reset': () => {
        state = 'none';
        return { ok: true, json: async () => ({ reset: true }) };
      },
    });
    await mountTelegram(app, {});
    expect(app.querySelector('#tg-deep-link')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2500); // poll tick fires, status held in flight
    app.querySelector('#tg-reset').dispatchEvent(new dom.window.Event('click'));
    await vi.advanceTimersByTimeAsync(0); // flush reset POST + renderConsent
    expect(app.querySelector('#tg-accept')).not.toBeNull();

    releaseStale();
    await vi.advanceTimersByTimeAsync(0); // stale response lands — must be dropped
    expect(app.querySelector('#tg-accept')).not.toBeNull();
    expect(app.querySelector('#tg-deep-link')).toBeNull();

    const before = statusCalls;
    await vi.advanceTimersByTimeAsync(5000); // interval must not have restarted
    expect(statusCalls).toBe(before);
  });

  it('accept -> provision lands on the deep-link create-bot page', async () => {
    const deepLink = 'https://t.me/newbot/mt_manager/mt_new_bot?name=Med+Tracker';
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
      'POST /api/telegram/provision': { ok: true, json: async () => ({ deep_link: deepLink, suggested_username: 'mt_new_bot' }) },
    });
    await mountTelegram(app, {});
    app.querySelector('#tg-accept').dispatchEvent(new dom.window.Event('click'));
    await vi.waitFor(() => {
      if (!app.querySelector('#tg-deep-link')) throw new Error('deep-link page not rendered yet');
    });
    expect(app.querySelector('#tg-deep-link').getAttribute('href')).toBe(deepLink);
  });

  it('renders the linked state with a working test-notification button', async () => {
    const fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      'POST /api/telegram/test': { ok: true, json: async () => ({ sent: true }) },
    });
    global.fetch = fetch;
    await mountTelegram(app, {});

    expect(app.querySelector('#tg-bot-username').textContent).toBe('@mt_abc_bot');

    // bd med-tgop: steady-state way back into the bot chat — plain t.me link,
    // new tab, no ?start= payload.
    const openBot = app.querySelector('#tg-open-bot');
    expect(openBot.getAttribute('href')).toBe('https://t.me/mt_abc_bot');
    expect(openBot.getAttribute('target')).toBe('_blank');
    expect(openBot.getAttribute('rel')).toBe('noopener noreferrer');
    expect(openBot.textContent).toBe('Open your bot in Telegram');

    app.querySelector('#tg-test').dispatchEvent(new dom.window.Event('click'));
    await vi.waitFor(() => {
      if (!app.querySelector('#tg-test-result').textContent.includes('Sent')) throw new Error('not sent yet');
    });
    expect(fetch).toHaveBeenCalledWith('/api/telegram/test', { method: 'POST' });
  });

  it('a failed test notification names Start first, then Unlink', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      // TelegramAPI.Test answers 502 when Telegram refuses the send
      // (internal/cloudserver/telegram.go:1963).
      'POST /api/telegram/test': { ok: false, status: 502, json: async () => ({}) },
    });
    await mountTelegram(app, {});
    app.querySelector('#tg-test').dispatchEvent(new dom.window.Event('click'));
    await vi.waitFor(() => {
      expect(app.querySelector('#tg-test-result').textContent)
        .toBe('Could not send. Open your bot and tap Start, then retry. If it still fails, tap Unlink and set up your bot again.');
    });
    expect(app.querySelector('#tg-unlink').textContent.trim()).toBe('Unlink');
  });

  // med-v83g: Unlink asks through the app's styled in-page dialog — the same
  // safeConfirm in the account app and the passkey shell — never a native
  // confirm(). Declining keeps the bot; accepting DELETEs it.
  it('unlink asks via the in-page dialog and only DELETEs on confirm', async () => {
    const fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      'DELETE /api/telegram': { ok: true, json: async () => ({}) },
    });
    global.fetch = fetch;
    await mountTelegram(app, {});

    app.querySelector('#tg-unlink').dispatchEvent(new dom.window.Event('click'));
    const declined = await answerDialog(dom.window.document, false);
    expect(declined.querySelector('.wg-dialog__title').textContent).toBe('Unlink your Telegram bot?');
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalledWith('/api/telegram', { method: 'DELETE' });

    app.querySelector('#tg-unlink').dispatchEvent(new dom.window.Event('click'));
    await answerDialog(dom.window.document, true);
    await vi.waitFor(() => {
      if (!fetch.mock.calls.some(([u, o]) => u === '/api/telegram' && o && o.method === 'DELETE')) throw new Error('not unlinked yet');
    });
  });

  // med-w6gx.58: the server erased the reminder text at the unlink, so linking
  // the same bot again repaints the page and uploads the schedule once.
  it('unlink then relink of the same bot uploads the schedule again', async () => {
    recomputeAndPush.mockClear();
    const ctx = { accountId: 'a' };
    dom.window.MedTrackerCloud = { ctx };
    let state = 'linked';
    global.fetch = fetchStub({
      '/api/telegram/status': () => ({ ok: true, json: async () => ({ enabled: true, state, bot_username: 'mt_abc_bot' }) }),
      'DELETE /api/telegram': { ok: true, json: async () => ({}) },
      'POST /api/telegram/byo': { ok: true, json: async () => ({ bot_username: 'mt_abc_bot' }) },
    });
    await mountTelegram(app, {});
    app.querySelector('#tg-unlink').dispatchEvent(new dom.window.Event('click'));
    await answerDialog(dom.window.document, true);
    await vi.waitFor(() => expect(app.querySelector('#tg-byo-submit')).not.toBeNull());
    expect(recomputeAndPush).not.toHaveBeenCalled(); // a page opened linked, and the unlink, upload nothing

    vi.useFakeTimers();
    app.querySelector('#tg-byo-token').value = '1:token';
    app.querySelector('#tg-byo-submit').dispatchEvent(new dom.window.Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.dataset.tgState).toBe('bot_created');
    await vi.advanceTimersByTimeAsync(2500); // Start was tapped before the first poll
    vi.useRealTimers();
    expect(app.dataset.tgState).toBe('linked');
    await vi.waitFor(() => expect(recomputeAndPush).toHaveBeenCalledTimes(1));
    expect(recomputeAndPush).toHaveBeenCalledWith(ctx);
  });

  // The unlink blanks the server's rows without a write here, so the return
  // upload's 10-minute limit must not swallow the repair, also when Start is
  // pressed with this page closed. Real recomputeOnReturn and pushSchedule.
  function returnUploads(accountId, state) {
    const ctx = { accountId };
    dom.window.MedTrackerCloud = { ctx };
    const records = createInMemoryRecordsPort({
      reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'telegram', verbosity: 'detailed' }],
    });
    const seen = { puts: 0 };
    global.fetch = fetchStub({
      '/api/telegram/status': () => (typeof state() === 'number'
        ? { ok: false, status: state(), json: async () => ({}) }
        : { ok: true, json: async () => ({ enabled: true, state: state(), bot_username: 'mt_abc_bot' }) }),
      'DELETE /api/telegram': { ok: true, json: async () => ({}) },
      'PUT /api/push/schedule': () => { seen.puts += 1; return { ok: true, status: 204 }; },
    });
    return { seen, records, back:() => recomputeOnReturn(ctx, { records, timeZone: 'UTC' }) };
  }

  it('opening Settings without a bot keeps the 10-minute limit', async () => {
    limitReturnUploads(true); // module state, as a fresh page has it
    const { seen, back } = returnUploads('acct-no-bot', () => 'none');
    await back();
    for (let visit = 0; visit < 2; visit += 1) {
      delete app.dataset.tgState; // Settings builds a new container per visit
      await mountTelegram(app, {});
      expect(app.dataset.tgState).toBe('none');
      await new Promise((r) => setTimeout(r, 20)); // a wrong lift comes after an import
      await back();
    }
    expect(seen.puts).toBe(1);
  });

  it('a link change between two Settings visits lifts the limit, a 5xx does not', async () => {
    limitReturnUploads(true);
    recomputeAndPush.mockClear();
    let state = 'linked';
    const { seen, back, records } = returnUploads('acct-elsewhere', () => state);
    const visit = async () => { delete app.dataset.tgState; await mountTelegram(app, {}); };
    await visit();
    await back();
    state = 503;
    await visit();
    await new Promise((r) => setTimeout(r, 20));
    await back();
    expect(seen.puts).toBe(1);

    state = 'none'; // unlinked on another device
    await visit();
    await vi.waitFor(async () => { await back(); expect(seen.puts).toBe(2); });
    expect(recomputeAndPush).not.toHaveBeenCalled();
    const real = await vi.importActual('../reminders.js');
    recomputeAndPush.mockImplementationOnce((ctx) => real.recomputeAndPush(ctx, { records, timeZone: 'UTC' }));
    state = 'linked';
    await visit();
    await vi.waitFor(() => expect(seen.puts).toBe(3));
    await new Promise((r) => setTimeout(r, 20));
    await back(); // the upload after the link counts: the limit is back
    expect(seen.puts).toBe(3);
  });

  it('upload, unlink, relink: a return within 10 minutes uploads again', async () => {
    limitReturnUploads(true);
    const { seen, back } = returnUploads('acct-limit', () => 'linked');
    await back();
    await back();
    expect(seen.puts).toBe(1); // the limit

    await mountTelegram(app, {});
    app.querySelector('#tg-unlink').dispatchEvent(new dom.window.Event('click'));
    await answerDialog(dom.window.document, true);
    await vi.waitFor(() => expect(app.dataset.tgState).toBe('none'));
    await vi.waitFor(async () => { await back(); expect(seen.puts).toBe(2); }); // unlinked: blank rows
    app.replaceChildren();
    app.remove(); // left Settings; the bot is linked again in Telegram, unseen
    await back();
    expect(seen.puts).toBe(3);
  });

  // A page waiting for Start, driven poll by poll: each entry of polls is one
  // /status answer, the last one repeats.
  async function waitForStart(polls) {
    recomputeAndPush.mockClear();
    dom.window.MedTrackerCloud = { ctx: { accountId: 'a' } };
    const bot = (state) => ({ ok: true, json: async () => ({ enabled: true, state, bot_username: 'mt_abc_bot' }) });
    const answers = [bot('bot_created'), ...polls.map((p) => (typeof p === 'number' ? { ok: false, status: p, json: async () => ({}) } : bot(p)))];
    global.fetch = fetchStub({ '/api/telegram/status': () => (answers.length > 1 ? answers.shift() : answers[0]) });
    vi.useFakeTimers();
    await mountTelegram(app, {});
  }

  it('a 5xx from /status while waiting for Start keeps waiting, then uploads once', async () => {
    allowConsoleNoise();
    await waitForStart([503, 'linked']);
    await vi.advanceTimersByTimeAsync(2500);
    expect(app.dataset.tgState).toBe('bot_created');
    await vi.advanceTimersByTimeAsync(2500);
    expect(app.dataset.tgState).toBe('linked');
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(recomputeAndPush).toHaveBeenCalledTimes(1));
  });

  it('a rejected upload after linking is tried once more, never in a loop', async () => {
    allowConsoleNoise();
    await waitForStart(['linked']);
    recomputeAndPush.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(recomputeAndPush).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(recomputeAndPush).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    expect(recomputeAndPush).toHaveBeenCalledTimes(2);
  });

  it('omits the open-bot link when linked without a bot_username (bd med-tgop)', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked' }) },
    });
    await mountTelegram(app, {});

    expect(app.querySelector('#tg-test')).not.toBeNull(); // linked pane did render
    expect(app.querySelector('#tg-open-bot')).toBeNull();
  });

  // med-xso6.26 (kit S3): Settings renders kit sections with a three-step
  // indicator and stamps the mount with its state for the Settings row; the
  // wizard keeps its cloud.css wizard-* markup and shows no indicator.
  it('settings mode shows the kit step indicator and stamps the state', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
    });
    await mountTelegram(app, {});
    expect(app.querySelector('section').classList.contains('wg-section')).toBe(true);
    const steps = app.querySelectorAll('.wg-steps i');
    expect(steps.length).toBe(3);
    expect(steps[0].className).toBe('is-now');
    expect(app.dataset.tgState).toBe('none');

    app.innerHTML = '';
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'none' }) },
    });
    await mountTelegram(app, { onDone: () => {} });
    expect(app.querySelector('section').classList.contains('wizard-step')).toBe(true);
    expect(app.querySelector('.wg-steps')).toBeNull();
  });

  it('stamps linked with a Linked chip, and disabled when Telegram is off', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      '/api/telegram/diag': { ok: true, json: async () => ({ bot_username: 'mt_abc_bot', last_error: '' }) },
    });
    await mountTelegram(app, {});
    expect(app.dataset.tgState).toBe('linked');
    expect(app.querySelector('.wg-chip--ok').textContent).toBe('Linked');

    app.innerHTML = '';
    global.fetch = fetchStub({});
    await mountTelegram(app, {});
    expect(app.dataset.tgState).toBe('disabled');
  });

  it('surfaces a failing webhook last_error in the linked state (bd med-eas.48)', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      '/api/telegram/diag': { ok: true, json: async () => ({
        bot_username: 'mt_abc_bot',
        last_error: 'Wrong response from the webhook: 502 Bad Gateway',
        webhook_info: { last_error_date: 1_700_000_000 },
      }) },
    });
    await mountTelegram(app, {});
    await vi.waitFor(() => {
      const el = app.querySelector('#tg-webhook-health');
      if (!el || !el.textContent.includes('502 Bad Gateway')) throw new Error('not yet');
    });
    const el = app.querySelector('#tg-webhook-health');
    expect(el.className).toContain('wg-tg__error');
    expect(el.textContent).toContain('Webhook delivery error');
  });

  it('shows webhook OK when diag reports no last_error (bd med-eas.48)', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      '/api/telegram/diag': { ok: true, json: async () => ({ bot_username: 'mt_abc_bot', last_error: '' }) },
    });
    await mountTelegram(app, {});
    await vi.waitFor(() => {
      const el = app.querySelector('#tg-webhook-health');
      if (!el || !el.textContent.includes('OK')) throw new Error('not yet');
    });
    expect(app.querySelector('#tg-webhook-health').className).not.toContain('wg-tg__error');
  });

  it('flags unknown health (not OK) when diag returns getWebhookInfo_error (bd med-eas.48)', async () => {
    global.fetch = fetchStub({
      '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      '/api/telegram/diag': { ok: true, json: async () => ({ bot_username: 'mt_abc_bot', getWebhookInfo_error: 'Unauthorized' }) },
    });
    await mountTelegram(app, {});
    await vi.waitFor(() => {
      const el = app.querySelector('#tg-webhook-health');
      if (!el || !el.textContent.includes('Could not check webhook status')) throw new Error('not yet');
    });
    const el = app.querySelector('#tg-webhook-health');
    expect(el.className).toContain('wg-tg__error');
    expect(el.textContent).not.toContain('OK');
  });

  // bd med-vcv.4 — the chat agent glossary editor, Settings-only.
  describe('tgprefs glossary editor (med-vcv.4)', () => {
    function statusFetchStub() {
      return fetchStub({
        '/api/telegram/status': { ok: true, json: async () => ({ enabled: true, state: 'linked', bot_username: 'mt_abc_bot' }) },
      });
    }

    it('is present in settings mode but absent in the wizard', async () => {
      global.fetch = statusFetchStub();
      const prefsPort = { get: vi.fn(async () => ''), set: vi.fn() };
      await mountTelegram(app, { prefsPort });
      expect(app.querySelector('#tg-prefs-note')).not.toBeNull();
      expect(prefsPort.get).toHaveBeenCalledTimes(1);

      app.innerHTML = '';
      global.fetch = statusFetchStub();
      await mountTelegram(app, { onDone: () => {}, prefsPort });
      expect(app.querySelector('#tg-prefs-note')).toBeNull();
      expect(app.querySelector('#tg-continue')).not.toBeNull();
    });

    it('loads the stored note into the textarea', async () => {
      global.fetch = statusFetchStub();
      const prefsPort = { get: vi.fn(async () => '"my usual" = 2 eggs + toast'), set: vi.fn() };
      await mountTelegram(app, { prefsPort });
      await vi.waitFor(() => {
        if (app.querySelector('#tg-prefs-note').value !== '"my usual" = 2 eggs + toast') throw new Error('not loaded yet');
      });
    });

    it('saves a FULL-REPLACE of the note, not an append', async () => {
      global.fetch = statusFetchStub();
      const prefsPort = { get: vi.fn(async () => 'old line'), set: vi.fn(async (note) => note) };
      await mountTelegram(app, { prefsPort });
      await vi.waitFor(() => {
        if (app.querySelector('#tg-prefs-note').value !== 'old line') throw new Error('not loaded yet');
      });

      const textarea = app.querySelector('#tg-prefs-note');
      textarea.value = 'brand new note';
      app.querySelector('#tg-prefs-save').dispatchEvent(new dom.window.Event('click'));

      await vi.waitFor(() => {
        if (!app.querySelector('#tg-prefs-result').textContent.includes('Saved')) throw new Error('not saved yet');
      });
      expect(prefsPort.set).toHaveBeenCalledWith('brand new note');
      expect(prefsPort.set).not.toHaveBeenCalledWith(expect.stringContaining('old line'));
    });

    it('an emptied textarea saves as a clear, not a no-op', async () => {
      global.fetch = statusFetchStub();
      const prefsPort = { get: vi.fn(async () => 'some note'), set: vi.fn(async (note) => note) };
      await mountTelegram(app, { prefsPort });
      await vi.waitFor(() => {
        if (app.querySelector('#tg-prefs-note').value !== 'some note') throw new Error('not loaded yet');
      });

      app.querySelector('#tg-prefs-note').value = '';
      app.querySelector('#tg-prefs-save').dispatchEvent(new dom.window.Event('click'));

      await vi.waitFor(() => {
        if (!app.querySelector('#tg-prefs-result').textContent.includes('Saved')) throw new Error('not saved yet');
      });
      expect(prefsPort.set).toHaveBeenCalledWith('');
      expect(app.querySelector('#tg-prefs-note').value).toBe('');
    });

    it('surfaces a load failure without breaking the rest of the linked screen', async () => {
      allowConsoleNoise(); // deliberately triggers the load-failure console.error path
      global.fetch = statusFetchStub();
      const prefsPort = { get: vi.fn(async () => { throw new Error('boom'); }), set: vi.fn() };
      await mountTelegram(app, { prefsPort });
      await vi.waitFor(() => {
        if (!app.querySelector('#tg-prefs-result').textContent.includes('Could not load')) throw new Error('not surfaced yet');
      });
      expect(app.querySelector('#tg-bot-username').textContent).toBe('@mt_abc_bot');
    });

    // End-to-end through the REAL cloud shim (no prefsPort stub): DEFAULT_PREFS_PORT
    // calls window.apiCall, which apishim.js's createApiRouter serves from
    // web/domain/settings.js's getTGPrefsNote/setTGPrefsNote — the same vault
    // singleton (TG_PREFS_TYPE 'tgprefs') the free-text agent reads/appends to
    // (inbox-apply.js, bd med-vcv.3). Proves the wiring, not just the port shape.
    it('DEFAULT_PREFS_PORT round-trips a full-replace save through the real shim', async () => {
      const records = fakeRecords({
        tgprefs: [{ recordId: 'tgprefs', deleted: false, note: 'old line', clientTs: 1 }],
      });
      global.window = { apiCall: createApiRouter(null, { records, now: () => 2 }) };
      global.fetch = statusFetchStub();
      await mountTelegram(app, {});

      await vi.waitFor(() => {
        if (app.querySelector('#tg-prefs-note').value !== 'old line') throw new Error('not loaded yet');
      });

      app.querySelector('#tg-prefs-note').value = 'new note';
      app.querySelector('#tg-prefs-save').dispatchEvent(new dom.window.Event('click'));
      await vi.waitFor(() => {
        if (!app.querySelector('#tg-prefs-result').textContent.includes('Saved')) throw new Error('not saved yet');
      });

      const rec = (await records.list('tgprefs')).find((r) => r.recordId === 'tgprefs' && !r.deleted);
      expect(rec.note).toBe('new note'); // full-replace, not "old line\nnew note"
    });
  });
});
