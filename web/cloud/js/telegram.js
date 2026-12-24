// Telegram onboarding module (C3a Task 5): consent screen + managed-bot
// deep-link flow + BYO fallback + test-notification button. Reused by the
// signup wizard (step 5) and — later — the settings screen; both mount the
// same renderer, which drives itself off GET /api/telegram/status.
//
// The wizard's derived-state rule (docs plan): render only when the server
// reports Telegram enabled AND state === 'none'. mountTelegram enforces that by
// calling opts.onDone() immediately when Telegram is disabled or already
// resolved (skipped) in the wizard context, so the wizard advances without a
// dead step.
//
// XSS note: this page holds the DEK (see signup.js). Server-supplied values
// (bot_username, deep_link) are written via textContent / .href, never
// interpolated into innerHTML.

const POLL_MS = 2500;

// BYO fallback shared by the consent and create-bot pages. Static string —
// no server-supplied values — so innerHTML interpolation is XSS-safe.
const BYO_DETAILS_HTML = `
        <details id="tg-advanced">
          <summary>Advanced: use your own bot token</summary>
          <p>Create a bot with <a href="https://t.me/BotFather" target="_blank"
             rel="noopener">@BotFather</a> and paste its token:</p>
          <input id="tg-byo-token" type="text" autocomplete="off" class="wg-input"
                 placeholder="123456:ABC-DEF..." />
          <button id="tg-byo-submit" class="wg-btn">Link this bot</button>
        </details>`;

// Cap mirrors TG_PREFS_MAX_CHARS in web/domain/settings.js (the vault
// record's actual enforcement point); this is just the textarea's client-side
// hint.
const TG_PREFS_MAX_CHARS = 4096;

// Static shell for the Settings-only glossary editor — no server-supplied
// values interpolated here either; the note itself is set via .value, never
// innerHTML, once fetched through wireTGPrefs().
const TG_PREFS_SECTION_HTML = `
        <h3 class="wg-settings-section__title">Chat agent glossary</h3>
        <p class="muted wg-settings-section__desc">Phrasing the chat assistant
           has learned from your messages (e.g. "by 'my usual' I mean 2 eggs
           and toast"). Edit or clear it below — saving replaces the whole
           note.</p>
        <textarea id="tg-prefs-note" class="wg-input wg-textarea" maxlength="${TG_PREFS_MAX_CHARS}"
                  placeholder="No glossary yet — the assistant fills this in as you chat."></textarea>
        <div class="wg-hstack wg-tg__acts">
          <button id="tg-prefs-save" class="wg-btn wg-btn--primary">Save glossary</button>
        </div>
        <p id="tg-prefs-result" class="muted wg-settings-section__desc"></p>`;

async function apiJSON(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) {
    const err = new Error(`telegram api ${url}: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// tgprefs is vault data (the free-text agent's self-refining glossary,
// web/cloud/js/inbox-apply.js, bd med-vcv.3) — unlike everything else on this
// page it must never cross the network, so it does NOT go through apiJSON's
// raw fetch(). It goes through window.apiCall, the seam the cloud shim
// (apishim.js) intercepts locally to read/write the vault record in-browser.
const DEFAULT_PREFS_PORT = {
  async get() {
    const res = await window.apiCall('/api/settings/tgprefs', 'GET');
    return (res && res.note) || '';
  },
  async set(note) {
    const res = await window.apiCall('/api/settings/tgprefs', 'PATCH', { note });
    return (res && res.note) || '';
  },
};

// getStatus returns the parsed status object, or { enabled: false } when the
// endpoint is absent (Telegram disabled → routes not registered → non-2xx).
// polling: a page already waiting on Telegram takes a 5xx as a blip and asks
// again, instead of ending the wait (med-w6gx.58).
export async function getStatus({ polling = false } = {}) {
  try {
    return await apiJSON('/api/telegram/status');
  } catch (e) {
    if (e.status && e.status !== 401 && !(polling && e.status >= 500)) return { enabled: false, state: 'none' };
    throw e;
  }
}

// The server keeps no reminder text for an account without a bot
// (med-w6gx.58), so rows uploaded before the link are blank: upload the
// schedule again once this page sees the bot linked. The signup wizard has no
// app context yet; the app's own boot uploads after it. A failed upload gets
// one more try here; after that the next return to the app uploads
// (cloud-boot.js).
function refillReminderText(ctx, retry = true) {
  import('./reminders.js')
    .then(async ({ limitReturnUploads, recomputeAndPush }) => {
      limitReturnUploads(false); // until this upload is accepted
      await recomputeAndPush(ctx);
      if (linkSeen.get(ctx)) limitReturnUploads(true);
    })
    .catch((e) => {
      console.error('[telegram] reminder upload after linking failed', e);
      if (retry) setTimeout(() => refillReminderText(ctx, false), POLL_MS);
    });
}

// Whether this page last saw a chat linked, kept across Settings visits. Only
// a change counts: opening Settings without a bot is none. After an unlink
// Start may be pressed with Settings closed, so every return to the app
// uploads until a link is seen (reminders.js recomputeOnReturn).
const linkSeen = new WeakMap(); // app ctx -> boolean
function noteLink(linked) {
  const ctx = window.MedTrackerCloud?.ctx;
  if (!ctx) return;
  const before = linkSeen.get(ctx);
  linkSeen.set(ctx, linked);
  if (before === undefined || before === linked) return;
  if (linked) {
    refillReminderText(ctx);
    return;
  }
  import('./reminders.js')
    .then(({ limitReturnUploads }) => { if (!linkSeen.get(ctx)) limitReturnUploads(false); })
    .catch((e) => console.error('[telegram] could not lift the upload limit', e));
}

// mountTelegram renders the Telegram setup UI into container, driven by the
// account's current status. opts.onDone (optional) is a "step complete"
// callback the wizard passes to advance past the step (used by Skip and the
// post-link Continue button); settings omits it and shows an idle done state.
// opts.prefsPort (optional) overrides the tgprefs glossary read/write port —
// tests inject a stub; production defaults to DEFAULT_PREFS_PORT (real vault).
export async function mountTelegram(container, opts = {}) {
  const renderBlocked = () => !container.isConnected || !container.ownerDocument?.documentElement
    || container.ownerDocument.documentElement.hasAttribute('data-provider-reload-committed');
  if (renderBlocked()) return;
  const onDone = opts.onDone;
  const inWizard = typeof onDone === 'function';
  const prefsPort = opts.prefsPort || DEFAULT_PREFS_PORT;
  // In the wizard this section is the whole page, so it owns the <h1>. In
  // Settings it is one block under the page's own <h1>, alongside <h2>
  // siblings like "Claude connector".
  const h = inWizard ? 'h1' : 'h2';
  // The signup wizard is a cloud-shell page styled by cloud.css (wizard-*);
  // Settings is an app page in the UI kit (med-xso6.26): kit sections, a
  // .wg-steps indicator over the three setup steps, and a linked summary.
  const C = inWizard
    ? { step: 'wizard-step', acts: 'wizard-actions', err: 'wizard-error' }
    : { step: 'wg-section wg-tg', acts: 'wg-hstack wg-tg__acts', err: 'wg-hint wg-tg__error' };
  const steps = (n) => (inWizard ? '' : `<div class="wg-steps" role="img" aria-label="Step ${n} of 3">${
    [1, 2, 3].map((i) => `<i class="${i < n ? 'is-done' : i === n ? 'is-now' : ''}"></i>`).join('')}</div>`);
  // Settings reads this stamp for its Telegram row (integrations.js).
  const stamp = (state) => {
    container.dataset.tgState = state;
    if (state !== 'disabled' && state !== 'error') noteLink(state === 'linked'); // those two say nothing about the link
  };
  let timer = null;

  const stopPolling = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  const poll = () => {
    stopPolling();
    timer = setInterval(async () => {
      // Self-terminate once the mount is torn down (settings Back / navigation
      // rewrites app.innerHTML, detaching container). Without this the interval
      // would fetch /api/telegram/status forever and accumulate a new timer on
      // every re-entry to the Devices screen.
      if (!container.isConnected || renderBlocked()) {
        stopPolling();
        return;
      }
      const myTimer = timer;
      try {
        const s = await getStatus({ polling: true });
        // While this fetch was in flight another path (reset, unlink, a state
        // transition) may have repainted and stopped/replaced polling; the
        // response is stale — rendering it would repaint a dead page and
        // restart the interval.
        if (timer !== myTimer) return;
        render(s);
      } catch (e) {
        console.error('[telegram] status poll failed', e);
      }
    }, POLL_MS);
  };

  // Signature of what's currently painted. While polling, an unchanged
  // signature means "nothing to repaint" — critically, this stops the pending
  // poll from clobbering the create-bot page (with its deep-link button) every
  // 2.5s. We only repaint on a real state transition.
  let shown = null;

  function render(status) {
    if (renderBlocked()) { stopPolling(); return; }
    if (!status.enabled) {
      stopPolling();
      stamp('disabled');
      if (inWizard) onDone();
      else container.replaceChildren();
      return;
    }
    const sig = `${status.state}:${status.bot_username || status.suggested_username || ''}`;
    if (sig === shown) return; // same state already on screen; keep polling
    shown = sig;
    switch (status.state) {
      case 'linked':
        renderLinked(status);
        break;
      case 'bot_created':
        renderOpenBot(status);
        break;
      case 'pending':
        renderCreateBot(status.deep_link, status.suggested_username);
        break;
      default: // 'none' | 'skipped'
        if (status.state === 'skipped' && inWizard) {
          stopPolling();
          onDone();
          return;
        }
        renderConsent();
    }
  }

  function showError(err) {
    if (renderBlocked()) return;
    const p = document.createElement('p');
    p.className = C.err;
    p.textContent = err.message || String(err);
    const section = container.querySelector('section');
    (section || container).appendChild(p);
  }

  // --- Consent + provisioning entry -------------------------------------

  function renderConsent() {
    if (renderBlocked()) { stopPolling(); return; }
    stopPolling();
    stamp('none');
    container.innerHTML = `
      <section class="${C.step}">
        <${h} class="wg-settings-section__title">Chat with your tracker on Telegram</${h}>${steps(1)}
        <p>Optional. Link a personal Telegram bot to log food, readings,
           medications and workouts by chat, ask about your data, and get your
           reminders there. Reminder text and the messages you send pass
           through this server unencrypted. The text of a coming Telegram
           reminder is stored on our server in a form we can read until the
           reminder's time has passed; with detailed reminders it includes
           medication names.</p>
        <div class="${C.acts}">
          <button id="tg-accept" class="wg-btn wg-btn--primary">Set up my bot</button>
          <button id="tg-skip" class="wg-btn wg-btn--ghost">Skip</button>
        </div>
        <details id="tg-privacy">
          <summary>What the server and Telegram see</summary>
          <p><strong>What the server sees:</strong> to send messages, the server
             stores <em>one</em> credential — your bot's token — which it can read.
             With it, and only it, the server can send and receive messages as
             that bot.</p>
          <p><strong>Reminders it sends carry text.</strong> Telegram messages
             cannot be end-to-end encrypted through a bot, so your device hands
             the server the exact reminder words to forward. With
             <em>Detailed</em>, that text names the medication ("Time to take:
             Lisinopril 10 mg"). With <em>Generic</em> it says "Medication
             time". You choose in Settings → Reminders &amp; notifications.</p>
          <p><strong>Messages you send transit the relay.</strong> Telegram sees
             them, and because a bot cannot be end-to-end encrypted they pass
             through this server in the clear — but the server seals each one the
             moment it arrives. It reads only a command at the start, such as /help,
             runs no AI on the text and doesn't log it. If your app then uses the
             free trial's AI, the text goes through our server to the AI. A Mi Band backup (.nxk) is the exception: the server opens
             it, then seals the result. Only your unlocked app opens and acts on
             your messages, which is why
             the bot replies "Queued" first and fills in the result once your app
             records it. Photos are fetched through the server but never stored
             there.</p>
          <p>Your vault stays encrypted on our server. What crosses this
             channel: the reminder text, the messages you send to the bot, and the
             answers of the bot and the assistant with any health data in them. The text of a coming
             reminder is stored on our server in a form we can read until its time
             has passed or you unlink Telegram.</p>
        </details>${BYO_DETAILS_HTML}
      </section>`;

    container.querySelector('#tg-accept').addEventListener('click', () => {
      provision().catch(showError);
    });
    if (inWizard) {
      container.querySelector('#tg-skip').addEventListener('click', () => {
        const btn = container.querySelector('#tg-skip');
        btn.disabled = true;
        fetch('/api/telegram/skip', { method: 'POST' })
          .then((res) => {
            if (!res.ok) throw new Error('Could not save your choice.');
            onDone();
          })
          .catch((err) => {
            btn.disabled = false;
            showError(err);
          });
      });
    } else {
      container.querySelector('#tg-skip').remove();
    }
    wireBYO();
  }

  function wireBYO() {
    container.querySelector('#tg-byo-submit').addEventListener('click', () => {
      submitBYO().catch(showError);
    });
  }

  async function provision() {
    const { deep_link, suggested_username } = await apiJSON('/api/telegram/provision', { method: 'POST' });
    // Route through render() (state 'pending') so the create-bot page is drawn
    // in exactly one place — the same page the poll keeps showing until the
    // child bot is created, so the deep-link button never disappears.
    render({ enabled: true, state: 'pending', deep_link, suggested_username });
  }

  // renderCreateBot draws the deep-link page for the whole 'pending' phase.
  // Shown both right after provision() and on any later status poll / reload
  // (status carries deep_link while pending), so the "Open Telegram" button
  // stays put until Telegram reports the bot created.
  function renderCreateBot(deepLink, suggested) {
    if (renderBlocked()) { stopPolling(); return; }
    stamp('pending');
    container.innerHTML = `
      <section class="${C.step}">
        <${h} class="wg-settings-section__title">Create your bot</${h}>${steps(2)}
        <p>Tap below to open Telegram. It pre-fills a new bot named
           <strong>Med Tracker</strong> — <em>keep the suggested bot username</em>
           (<code id="tg-suggested"></code>) so we can link it automatically.</p>
        <a id="tg-deep-link" class="wg-btn wg-btn--primary" target="_blank" rel="noopener">Open Telegram to create the bot</a>
        <p class="muted wg-settings-section__desc">Waiting for the bot to be created…</p>
        <p class="muted wg-settings-section__desc">Didn't finish linking automatically? Paste the bot's
           token below, or start over — no need to wait.</p>${BYO_DETAILS_HTML}
        <button id="tg-reset" class="wg-btn wg-btn--ghost">Start over</button>
      </section>`;
    container.querySelector('#tg-suggested').textContent = suggested || '';
    if (deepLink) container.querySelector('#tg-deep-link').href = deepLink;
    wireBYO();
    container.querySelector('#tg-reset').addEventListener('click', () => {
      const btn = container.querySelector('#tg-reset');
      btn.disabled = true;
      resetPending().catch((err) => {
        if (renderBlocked()) return;
        btn.disabled = false;
        showError(err);
      });
    });
    poll();
  }

  // resetPending clears the stuck pending row server-side — the escape hatch
  // when the managed_bot_created webhook update was lost and the bind will
  // never arrive. Reset only deletes the pending row, so the webhook may have
  // created the bot while the click was in flight: re-fetch status and render
  // the server's actual state (usually 'none' → consent, but 'bot_created'
  // after a lost race) instead of assuming none. Polling is left running until
  // the POST succeeds so a failed reset keeps the page live; the resulting
  // render stops or replaces it.
  async function resetPending() {
    await apiJSON('/api/telegram/reset', { method: 'POST' });
    render(await getStatus());
  }

  async function submitBYO() {
    const input = container.querySelector('#tg-byo-token');
    const token = (input.value || '').trim();
    if (!token) return;
    const btn = container.querySelector('#tg-byo-submit');
    btn.disabled = true;
    try {
      const { bot_username } = await apiJSON('/api/telegram/byo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      renderOpenBot({ enabled: true, state: 'bot_created', bot_username });
    } catch (e) {
      if (renderBlocked()) return;
      btn.disabled = false;
      throw e.status === 400 ? new Error('That bot token was rejected by Telegram.') : e;
    }
  }

  // --- Post-provision states --------------------------------------------

  function renderOpenBot(status) {
    if (renderBlocked()) { stopPolling(); return; }
    stamp('bot_created');
    container.innerHTML = `
      <section class="${C.step}">
        <${h} class="wg-settings-section__title">Open your bot</${h}>${steps(3)}
        <p>Your bot is ready. Open it and tap <strong>Start</strong> to connect
           it to your account.</p>
        <a id="tg-bot-link" class="wg-btn wg-btn--primary" target="_blank" rel="noopener noreferrer"></a>
        <p class="muted wg-settings-section__desc">Waiting for you to tap Start…</p>
      </section>`;
    const link = container.querySelector('#tg-bot-link');
    link.textContent = `Open @${status.bot_username}`;
    link.href = `https://t.me/${encodeURIComponent(status.bot_username)}`;
    poll();
  }

  function renderLinked(status) {
    if (renderBlocked()) { stopPolling(); return; }
    stopPolling();
    stamp('linked');
    container.innerHTML = `
      <section class="${C.step}">
        <${h} class="wg-settings-section__title">Telegram connected</${h}>${inWizard ? '' : '<span class="wg-chip wg-chip--ok wg-chip--sm">Linked</span>'}
        <p>Your bot <code id="tg-bot-username"></code> is linked. Send yourself
           a test notification to confirm it works.</p>
        <a id="tg-open-bot" class="wg-btn wg-btn--ghost" target="_blank" rel="noopener noreferrer">Open your bot in Telegram</a>
        <div class="${C.acts}">
          <button id="tg-test" class="wg-btn wg-btn--ghost">Send test notification</button>
          <button id="tg-unlink" class="wg-btn wg-btn--danger-ghost">Unlink</button>
        </div>
        <p id="tg-test-result" class="muted wg-settings-section__desc"></p>
        <p id="tg-webhook-health" class="muted wg-settings-section__desc" aria-live="polite"></p>
        ${inWizard ? '<button id="tg-continue" class="wg-btn wg-btn--primary">Continue</button>' : TG_PREFS_SECTION_HTML}
      </section>`;
    container.querySelector('#tg-bot-username').textContent = `@${status.bot_username}`;

    // Steady-state way back into the chat (bd med-tgop): same contract as the
    // transient bot_created anchor — plain t.me link, no ?start= payload, href
    // assigned (never innerHTML). No username → no dead link.
    const openBot = container.querySelector('#tg-open-bot');
    if (status.bot_username) {
      openBot.href = `https://t.me/${encodeURIComponent(status.bot_username)}`;
    } else {
      openBot.remove();
    }

    // Surface a failing webhook (getWebhookInfo last_error from
    // GET /api/telegram/diag, bd med-eas.46/.48) so a broken delivery path is
    // visible in Settings without server logs — /status alone never shows it.
    // Best-effort: a diag failure must not break the connected pane.
    apiJSON('/api/telegram/diag').then((d) => {
      if (renderBlocked()) return;
      const el = container.querySelector('#tg-webhook-health');
      if (!el) return;
      if (!d) return;
      if (d.last_error) {
        el.className = C.err;
        const ts = d.webhook_info && d.webhook_info.last_error_date;
        const when = ts ? ` (${new Date(ts * 1000).toLocaleString()})` : '';
        el.textContent = `Webhook delivery error: ${d.last_error}${when}`;
      } else if (d.getWebhookInfo_error) {
        // Diag reached the server but Telegram's getWebhookInfo call failed —
        // health is unknown, not OK. Surface it rather than a false all-clear.
        el.className = C.err;
        el.textContent = `Could not check webhook status: ${d.getWebhookInfo_error}`;
      } else {
        el.textContent = 'Webhook delivery OK.';
      }
    }).catch(() => { /* diag unavailable — leave the health line blank */ });

    container.querySelector('#tg-test').addEventListener('click', () => {
      const btn = container.querySelector('#tg-test');
      const result = container.querySelector('#tg-test-result');
      btn.disabled = true;
      result.textContent = 'Sending…';
      fetch('/api/telegram/test', { method: 'POST' })
        .then((res) => {
          if (renderBlocked()) return;
          btn.disabled = false;
          result.textContent = res.ok
            ? 'Sent — check your Telegram chat.'
            : 'Could not send. Open your bot and tap Start, then retry. If it still fails, tap Unlink and set up your bot again.';
        })
        .catch(() => {
          if (renderBlocked()) return;
          btn.disabled = false;
          result.textContent = 'Could not send. Try again.';
        });
    });

    container.querySelector('#tg-unlink').addEventListener('click', async () => {
      const ok = await window.safeConfirm(
        'A managed bot stays yours — delete it in BotFather if you no longer want it.',
        null,
        { title: 'Unlink your Telegram bot?', confirmLabel: 'Unlink' },
      );
      if (!ok) return;
      fetch('/api/telegram', { method: 'DELETE' })
        .then((res) => {
          if (!res.ok) throw new Error('Could not unlink.');
          shown = null; // the same bot linked again must repaint
          renderConsent();
        })
        .catch(showError);
    });

    if (inWizard) {
      container.querySelector('#tg-continue').addEventListener('click', () => onDone());
    } else {
      wireTGPrefs();
    }
  }

  // --- Chat agent glossary (bd med-vcv.4) --------------------------------
  //
  // The glossary is only meaningful once Telegram is linked (only then can
  // the free-text agent run), and only in Settings — the wizard's job is
  // linking the bot, not curating a note the agent hasn't written anything
  // into yet. FULL-REPLACE on save, never append: an emptied textarea clears
  // the note (prefsPort.set('') writes '' verbatim), which is the deliberate
  // "clear" affordance, distinct from the agent's own append-only writes.
  function wireTGPrefs() {
    const textarea = container.querySelector('#tg-prefs-note');
    const btn = container.querySelector('#tg-prefs-save');
    const result = container.querySelector('#tg-prefs-result');
    if (!textarea || !btn || !result) return;

    prefsPort.get()
      .then((note) => { if (!renderBlocked()) textarea.value = note; })
      .catch((e) => {
        if (renderBlocked()) return;
        result.textContent = 'Could not load — try again.';
        console.error('[telegram] prefs load failed', e);
      });

    btn.addEventListener('click', () => {
      btn.disabled = true;
      result.textContent = 'Saving…';
      prefsPort.set(textarea.value)
        .then((saved) => {
          if (renderBlocked()) return;
          textarea.value = saved;
          btn.disabled = false;
          result.textContent = 'Saved.';
        })
        .catch((e) => {
          if (renderBlocked()) return;
          btn.disabled = false;
          result.textContent = 'Could not save — try again.';
          console.error('[telegram] prefs save failed', e);
        });
    });
  }

  // Kick off from the current server state.
  try {
    render(await getStatus());
  } catch (e) {
    if (renderBlocked()) return;
    stamp('error'); // keep the Settings row reachable so the error is visible
    showError(e);
  }
}
