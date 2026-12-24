// Push setup + demo scheduler screen (Task 6). Stands in for the C1 reminder
// engine: a "remind me in N minutes" button encrypts a payload under NK and
// PUT /api/push/schedule with the exact replace-all contract a real reminder
// engine will use. SW registration + the permission prompt are user-gesture
// gated (the "Enable notifications" button); on iOS, push only works inside
// an installed PWA, so the prompt is gated behind installed state per
// docs/cloud-mode.md Onboarding ("install first, then enable push").
import { encryptPushPayload, toBase64 } from './crypto.js';
import { getOrCreateNK, hasRichNotifications, disableRichNotifications, WRITE_HEADERS, markUpdateRequired } from './sync.js';
import { openDb, TxError } from './localdb.js';
import { reminderDeeplink } from './reminder-deeplink.js';
import { doseRefireText } from '../../domain/reminders.js';
import { isIOS, isMobile } from './platform.js';

const REMINDERS_KEY = 'demoReminders';

// Exported so the signup wizard's install step (web/cloud/js/signup.js) derives
// the same shown/skipped/iOS state from display-mode instead of duplicating the
// platform probe — docs/cloud-mode.md Onboarding ("derive steps from
// display-mode: standalone").
export function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
    // The iOS app shell is an installed app too: there is nothing to add to
    // the Home Screen. native/ says so through its capability (false on web,
    // and absent where native/ is not loaded).
    || hasLocalNotifications();
}

// The device schedules reminders itself (the iOS app shell, docs/ios.md).
// False without a window, without native/, or before its impl registered (the
// foundation stub throws).
function hasLocalNotifications() {
  try {
    return globalThis.LocalNotifications?.isSupported?.() === true;
  } catch {
    return false;
  }
}

// isIOS / isMobile live in the leaf platform.js (the invite landing needs them
// without this module's sync.js graph); re-exported so callers keep one import.
export { isIOS, isMobile };

// The two load-bearing iOS install instructions, shared by the post-onboarding
// Reminders gate (renderInstallFirst) and the signup wizard's install step so
// the Share → "Add to Home Screen" wording can't drift between them. `lastStep`
// closes the list with the context-appropriate "what next" line. Callers only
// ever pass hardcoded copy — never user input — so this is safe to inject.
export function iosInstallStepsHtml(lastStep) {
  return `
      <ol>
        <li>Tap the Share button in Safari.</li>
        <li>Choose "Add to Home Screen".</li>
        <li>${lastStep}</li>
      </ol>`;
}

// Local mirror of this device's not-yet-fired demo reminders — needed because
// PUT /api/push/schedule is replace-all (docs' "Replace-all schedule" note),
// so adding one more means re-sending the whole still-pending batch.
async function readReminders() {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('device', 'readonly');
      const req = tx.objectStore('device').get(REMINDERS_KEY);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function writeReminders(list) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('device', 'readwrite');
      tx.objectStore('device').put(list, REMINDERS_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = (e) => reject(new TxError(tx, e));
    });
  } finally {
    db.close();
  }
}

function urlBase64ToUint8Array(base64) {
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('Service workers are not supported in this browser.');
  return navigator.serviceWorker.register('/sw.js');
}

export async function getSubscription() {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

// DOM-free counterpart to subscribe() — Settings' Disable button calls this
// directly, no renderPushScreen involved.
export async function unsubscribe() {
  const sub = await getSubscription();
  if (!sub) return;
  // Drop the server row before the browser subscription — mirrors subscribe()'s
  // res.ok guard. If the server delete fails, keep the browser subscription so
  // the UI still reports enabled rather than leaving a stale server row.
  const res = await fetch('/api/push/subscriptions', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: sub.endpoint }),
  });
  if (!res.ok) throw new Error('Could not remove this device from push.');
  await sub.unsubscribe();
}

// The app shells' APNs/FCM token (bd med-erq1.3, native/push-token.js). Null on
// the web, before the OS granted notifications, and on a shell without the op.
async function nativePushToken() {
  try {
    if (globalThis.NativePush?.isSupported?.() !== true) return null;
  } catch {
    return null; // native/ stub
  }
  return globalThis.NativePush.token();
}

async function nativeTokenRequest(method, t) {
  const res = await fetch('/api/push/native-tokens', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: t.platform, token: t.token }),
  });
  // Never put the token in the message: it is a stable per-install identifier.
  if (!res.ok) throw new Error(`native push token ${method} failed: ${res.status}`);
}

// POST is an upsert that refreshes last_seen and clears `disabled`, so cloud-boot
// calls this on every unlock and again whenever the shell reports a new token.
// Returns whether a token was registered.
export async function registerNativePushToken() {
  const t = await nativePushToken();
  if (!t) return false;
  await nativeTokenRequest('POST', t);
  return true;
}

// Failed POST (offline, 401): retry once on the next `online` or the page
// becoming visible, whichever fires first. Not a retry loop; unlock and the
// shell's 'token' event still re-register on their own.
let retryArmed = false;
export async function registerNativePushTokenWithRetry() {
  try {
    return await registerNativePushToken();
  } catch (e) {
    if (!retryArmed) {
      retryArmed = true;
      const go = () => {
        if (globalThis.document?.visibilityState === 'hidden') return;
        globalThis.removeEventListener('online', go);
        globalThis.document?.removeEventListener('visibilitychange', go);
        retryArmed = false;
        registerNativePushToken().catch((err) => console.warn('[push] native token retry failed', err));
      };
      globalThis.addEventListener('online', go);
      globalThis.document?.addEventListener('visibilitychange', go);
    }
    throw e;
  }
}

// Leaving the account on this device: the relay must stop waking it for this
// account. Best-effort: the caller leaves either way.
export async function dropNativePushToken() {
  const t = await nativePushToken();
  if (t) await nativeTokenRequest('DELETE', t);
}

// Safari/WebKit (including iOS) still implement the LEGACY callback form of
// Notification.requestPermission(): it returns undefined and delivers the
// result to a callback instead of resolving a promise. `await`ing it yields
// undefined, so a plain `=== 'granted'` check reports "not granted" even after
// the user taps Allow (med-eas.19). Normalize both forms. The requestPermission
// call happens synchronously inside the Promise executor, so callers that invoke
// this before any other await keep the click's transient activation.
//
// med-1n6: normalizing the two SHAPES was not enough. Resolve with
// `Notification.permission` — read after the request settles — rather than with
// whatever the callback or the promise handed us. WebKit has been observed
// invoking the legacy callback with no argument at all, and that `undefined`
// won the race against the promise, so the app told a user who had just tapped
// Allow that they had denied permission.
//
// And never call requestPermission() when the choice is already made: on that
// path WebKit may settle neither the callback nor a promise, hanging every
// caller forever — which is why the user's second tap on "Enable" did nothing
// at all. A decided permission needs no prompt anyway.
const PERMISSIONS = ['granted', 'denied', 'default'];

// Take the reported value only when it is a real permission string; otherwise
// fall back to Notification.permission, which is authoritative. WebKit's
// no-argument callback lands in the fallback; a spec-compliant browser (whose
// permission property might in principle lag its resolution) lands in the
// first branch. Either way the caller never sees `undefined`.
function normalizePermission(value) {
  if (PERMISSIONS.includes(value)) return value;
  return typeof Notification === 'undefined' ? 'denied' : Notification.permission;
}

export function requestNotificationPermission() {
  if (typeof Notification === 'undefined') return Promise.resolve('denied');
  if (Notification.permission !== 'default') return Promise.resolve(Notification.permission);
  return new Promise((resolve) => {
    const settle = (value) => resolve(normalizePermission(value));
    const maybe = Notification.requestPermission(settle);
    // Reject → settle too: the browser refused to ask (no gesture, insecure
    // context). Leaving the promise pending would re-hang the caller.
    if (maybe && typeof maybe.then === 'function') maybe.then(settle, () => settle(undefined));
  });
}

async function subscribeWithVapid(reg) {
  const keyRes = await fetch('/api/push/vapid-public-key');
  if (!keyRes.ok) throw new Error('Push is not configured on this server.');
  const { public_key: publicKey } = await keyRes.json();
  try {
    return await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
  } catch (e) {
    // Permission was granted and the browser still refused (Safari outside a
    // gesture, a bad applicationServerKey, a push service that is down). Say
    // that, rather than letting the caller report "permission denied" for a
    // permission the user just granted (med-1n6).
    throw new Error(`Subscription failed: ${e.message || e.name || e}`);
  }
}

// POST is an upsert server-side, and it resets `disabled = 0`. So re-uploading
// an endpoint the relay disabled after a 410 is exactly how a subscription
// comes back to life — not a redundant write.
async function uploadSubscription(sub) {
  const json = sub.toJSON();
  const res = await fetch('/api/push/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth }),
  });
  if (!res.ok) throw new Error('Could not register this device for push.');
}

export async function subscribe() {
  // Request permission first, before any await — Safari/iOS drop the click's
  // transient activation across an await (the VAPID fetch / SW activation) and
  // would reject the prompt without showing it.
  const permission = await requestNotificationPermission();
  if (permission !== 'granted') throw new Error('Notification permission was not granted.');
  await registerServiceWorker();
  // register() resolves once the registration is recorded, not once the worker
  // is active; pushManager.subscribe() on an inactive registration throws
  // InvalidStateError on first enable. serviceWorker.ready waits for an active
  // worker and returns its registration.
  const reg = await navigator.serviceWorker.ready;
  const sub = await subscribeWithVapid(reg);
  await uploadSubscription(sub);
  return sub;
}

// ensurePushSubscription reconciles this device's push subscription on every
// app boot. It is the load-bearing half of med-d5t.3.
//
// Safari evicts the push subscription of a PWA that goes unopened for a few
// days. Before this existed, nothing noticed: the app kept rendering as though
// reminders were armed, the SW's `pushsubscriptionchange` event was unhandled,
// and the documented countermeasure — the server's stale-sync warning — is
// itself a web push, so it could never arrive through the very subscription
// that had just died. Medication reminders simply stopped, forever, silently.
//
// The subscribe() call needs no user gesture once permission is granted, so
// this can run unattended at boot. Returns a state rather than throwing: the
// caller is a best-effort boot step, and Settings renders the state.
export async function ensurePushSubscription() {
  if (!('serviceWorker' in navigator)) return { state: 'unsupported' };
  // Register before any push gate: the SW also serves the offline app shell
  // (med-deq.1), which must exist for users who never granted notification
  // permission. Only the push arming below is permission-gated.
  try {
    await registerServiceWorker();
  } catch (e) {
    console.error('[push] could not register the service worker', e);
    return { state: 'failed', error: e };
  }
  if (typeof PushManager === 'undefined') return { state: 'unsupported' };
  // The iOS app shell delivers reminders as local notifications
  // (reminders.js scheduleLocalNotifications), never through a Web Push
  // subscription (bd med-w6gx.5). False on the web.
  if (hasLocalNotifications()) return { state: 'unsupported' };
  // Permission is the user's standing intent to be reminded. Without it there
  // is nothing to repair — enabling push is a deliberate, gestured act.
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return { state: 'not-granted' };
  }

  try {
    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      // The browser still has it, but the server may have disabled the row on a
      // 410 from a transient push-service failure. Re-upload to heal that.
      await uploadSubscription(existing);
      return { state: 'ok', subscription: existing };
    }
    const sub = await subscribeWithVapid(reg);
    await uploadSubscription(sub);
    return { state: 'resubscribed', subscription: sub };
  } catch (e) {
    // Offline, or the push service refused. Reminders are NOT armed; say so
    // rather than letting the UI imply otherwise.
    console.error('[push] could not restore the push subscription', e);
    return { state: 'failed', error: e };
  }
}

// sendTestPush sends an immediate, this-device-only test notification: no
// schedule round-trip, no relay ticker wait, and no risk of clobbering the
// real reminder schedule (see docs/cloud-mode.md — replaces the old
// append-to-schedule test path).
export async function sendTestPush(ctx) {
  const sub = await getSubscription();
  if (!sub) throw new Error('Enable push notifications on this device first.');
  const nk = await getOrCreateNK(ctx);
  const plaintext = new TextEncoder().encode(JSON.stringify({ title: 'Med Tracker', body: 'Test notification' }));
  const ct = await encryptPushPayload(nk, plaintext);
  const res = await fetch('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: sub.endpoint, ct: toBase64(ct) }),
  });
  if (!res.ok) {
    if (res.status === 410 || res.status === 404) {
      throw new Error("This device's subscription expired — re-enable push notifications.");
    }
    throw new Error("Couldn't send the test push — try again in a moment.");
  }
}

// Serialize pushSchedule per account (bd med-eas.67). The debounce in
// scheduleReminderRecompute only orders the SCHEDULING of recomputes, not their
// execution — a timer fires and deletes itself regardless of whether the prior
// recompute's push is still in flight — so two replace-all PUTs can be in flight
// at once and the relay may settle on whichever it happens to process last,
// which need not be the one built from the freshest vault state. Chaining makes
// the last-run recompute the last schedule served.
const pushChains = new Map();

// fence ({ based_on_seq, generation }, bd med-wi09.14) rides in the body when
// the caller built the horizon from acknowledged state; without it the PUT is
// the legacy unfenced replace. Resolves { stale: true } on the relay's 409 (a
// newer horizon is stored — pull and rebuild), undefined on success.
// dueSlots (med-acmu, domain buildDueSlots, newest first) rides a fenced body
// only, as `chains`: the relay sets its med re-fire chains from it. A 200
// {"chains":"stale"} (horizon stored, chains not applied) resolves
// { stale: true } like the 409.
export function pushSchedule(ctx, reminders, pref = {}, fence = null, dueSlots = null) {
  const key = (ctx && ctx.accountId) || ctx;
  const run = (pushChains.get(key) || Promise.resolve())
    .catch(() => {})
    .then(() => pushScheduleInner(ctx, reminders, pref, fence, dueSlots));
  // Store a settled-swallowing tail so a rejected push can't wedge the chain,
  // but return the real promise so callers still see the failure.
  pushChains.set(key, run.catch(() => {}));
  return run;
}

// pushScheduleInner uploads the reminder horizon to the blind relay. pref picks
// the delivery channel and how much each message says (the lock screen and
// Telegram alike, med-5vy0) — a Telegram
// entry hands the relay PLAINTEXT (it cannot decrypt the vault), so 'generic'
// verbosity is what keeps medication names out of the relay's reach.
// Mirrors maxScheduleTGMedIDsLen in internal/cloudserver/push.go: a list the
// relay would 400 must never sink the whole replace-all schedule.
const MAX_TG_MED_IDS_LEN = 2048;
// Mirrors maxScheduleChains in internal/cloudserver/push.go: a longer list
// gets the whole upload a 400, so only the newest slots are sent.
const MAX_SCHEDULE_CHAINS = 64;
// Mirrors maxScheduleTGTextLen (bytes) in internal/cloudserver/push.go: a
// longer chain text gets the whole upload a 400, so it falls back to generic.
const MAX_CHAIN_TEXT_BYTES = 1024;

function chainText(names, verbosity) {
  const text = doseRefireText(names, verbosity);
  return new TextEncoder().encode(text).length <= MAX_CHAIN_TEXT_BYTES ? text : doseRefireText(names, 'generic');
}

// The all-or-nothing med id rule of a Telegram row (see tg_med_ids below):
// the joined list, or '' when the relay would reject it.
function tgMedIds(medicationIds) {
  const ids = medicationIds.map(String);
  const joined = ids.join(',');
  return ids.every((id) => /^\d+$/.test(id)) && joined.length <= MAX_TG_MED_IDS_LEN ? joined : '';
}

// The body's `chains` (med-acmu): the due slots at the Telegram verbosity
// under a Telegram channel; [] for webpush (ends a chain left from before a
// delivery switch: no names, no ids). A slot whose ids fail the rule is sent
// with med_ids '' rather than dropped, which would read as "not due" and end
// its chain.
function scheduleChains(dueSlots, delivery, verbosity) {
  if (delivery === 'webpush') return [];
  return [...dueSlots].sort((a, b) => b.slotMs - a.slotMs).slice(0, MAX_SCHEDULE_CHAINS).map((s) => ({
    callback: `s:${Math.floor(s.slotMs / 1000)}`,
    med_ids: tgMedIds(s.medicationIds),
    text: chainText(s.names, verbosity),
  }));
}

async function pushScheduleInner(ctx, reminders, pref = {}, fence = null, dueSlots = null) {
  const delivery = ['webpush', 'telegram', 'both'].includes(pref.delivery) ? pref.delivery : 'webpush';
  const verbosity = pref.verbosity === 'generic' ? 'generic' : 'detailed';
  // The sealed body follows the lock-screen value (getDeliveryPref's
  // `lockscreen`, med-5vy0); Telegram reads `verbosity` only.
  const lockscreen = (pref.lockscreen || verbosity) === 'generic' ? 'generic' : 'detailed';
  const needsCT = delivery === 'webpush' || delivery === 'both';
  const needsText = delivery === 'telegram' || delivery === 'both';

  // A telegram-only schedule never touches the NK, so don't mint one for it.
  const nk = needsCT ? await getOrCreateNK(ctx) : null;
  const entries = [];
  for (const r of reminders) {
    const entry = { fire_at_unix: r.fireAtUnix, delivery };
    if (needsCT) {
      // `kind` rides inside the NK ciphertext (never on the wire in clear) so
      // the service worker can attach the right Snooze / Don't-bug action
      // buttons without the relay learning what sort of reminder this is.
      // `pushText` (goal-aware weigh-in body) exists ONLY here, inside the NK
      // ciphertext — never on tg_text, which reaches the relay in plaintext.
      // `url` (the tap target, med-9d1a) is sealed here too, so the relay never
      // sees which meds or section a reminder points at. An older SW picks only
      // title/body/kind and ignores it. The body follows the lock-screen pref
      // (med-5vy0): 'generic' shows only "Medication time".
      const body = lockscreen === 'generic' ? (r.genericText || r.text) : (r.pushText || r.text);
      const plaintext = new TextEncoder().encode(JSON.stringify({ title: 'Med Tracker', body, kind: r.kind, url: reminderDeeplink(r) }));
      entry.ct = toBase64(await encryptPushPayload(nk, plaintext));
    }
    if (needsText) {
      entry.tg_text = verbosity === 'generic' ? (r.genericText || r.text) : r.text;
      // Medication entries carry an "s:<slotUnix>" stem; the relay turns it into
      // Confirm/Snooze buttons. BP/weight ("bp:"/"wt:"), tracker ("tr:") and
      // recurring workout ("w:") reminders carry their own stem and buttons; low
      // stock, digest and ad-hoc workouts have none. Under 'webpush' no row has one.
      // Safe at either verbosity: the slot instant is already fire_at_unix.
      if (r.callback) entry.tg_callback = r.callback;
      // The med identity the message names, carried ON THE ROW so a Confirm tap
      // seals it and the drain confirms exactly these doses (med-kbpf). The relay
      // learns opaque numeric ids per slot — strictly less than the medication
      // NAMES tg_text already hands it at 'detailed' verbosity, and sent at
      // 'generic' too so a tap resolves either way. All or nothing: a partial
      // list would let one tap confirm SOME named meds and still cancel the
      // slot's chain, leaving the rest pending and silent. An id the server
      // would reject (non-numeric, or a list over its cap) drops the whole
      // list; the tap then applies nothing and the user confirms in the app.
      if (r.callback && Array.isArray(r.medicationIds) && r.medicationIds.length) {
        const joined = tgMedIds(r.medicationIds);
        if (joined) entry.tg_med_ids = joined;
      }
    }
    entries.push(entry);
  }
  // X-Ledger: 2 (WRITE_HEADERS): the schedule encodes the dose engine's view,
  // so it takes the sync writer gate (med-wi09.22); a 426 raises the same
  // "Update required — reload" surface as a sync write.
  const body = fence ? { entries, ...fence } : { entries };
  if (fence && dueSlots) body.chains = scheduleChains(dueSlots, delivery, verbosity);
  const res = await fetch('/api/push/schedule', {
    method: 'PUT',
    headers: WRITE_HEADERS,
    body: JSON.stringify(body),
  });
  if (res.status === 409) return { stale: true };
  // Only the server's own gate body: a 426 from a proxy must not pause every
  // upload for the page's lifetime.
  if (res.status === 426 && (await res.json().catch(() => null))?.error === 'update_required') {
    markUpdateRequired();
    throw new Error('Update required — reload to keep syncing');
  }
  if (!res.ok) throw new Error('Could not schedule the reminder.');
  // 204 otherwise; 200 {"chains":"stale"} (internal/cloudserver/push.go PutSchedule).
  if (res.status === 200 && (await res.json?.().catch(() => null))?.chains === 'stale') return { stale: true };
}

async function addDemoReminder(ctx, minutes, text) {
  const now = Math.floor(Date.now() / 1000);
  const reminders = (await readReminders()).filter((r) => r.fireAtUnix > now);
  reminders.push({ fireAtUnix: now + Math.round(minutes * 60), text });
  await writeReminders(reminders);
  await pushSchedule(ctx, reminders);
  return reminders;
}

export function renderPush(app, ctx, onExit) {
  if (hasLocalNotifications()) {
    renderLocalNotificationsNote(app, onExit);
    return;
  }
  if (isIOS() && !isStandalone()) {
    renderInstallFirst(app, onExit);
    return;
  }
  renderPushScreen(app, ctx, onExit);
}

function renderInstallFirst(app, onExit) {
  app.innerHTML = `
    <section class="wizard-step">
      <h1>Reminders</h1>
      <p>Install this app to your Home Screen before enabling notifications —
         iOS only delivers push to an installed app.</p>
      ${iosInstallStepsHtml('Open Med Tracker from your Home Screen and come back here.')}
      <button id="push-back" class="wg-btn">Back</button>
    </section>`;
  app.querySelector('#push-back').addEventListener('click', onExit);
}

// The iOS app has no Web Push to set up here: reminders are scheduled on the
// phone whenever the account opens (bd med-w6gx.5).
function renderLocalNotificationsNote(app, onExit) {
  app.innerHTML = `
    <section class="wizard-step">
      <h1>Reminders</h1>
      <p>${window.LocalNotifications?.copy?.pushNote || 'This app sends reminders as iPhone notifications once your account is open. Turn them on in Settings → Notifications, or allow Med Tracker in iOS Settings.'}</p>
      <button id="push-back" class="wg-btn">Back</button>
    </section>`;
  app.querySelector('#push-back').addEventListener('click', onExit);
}

function renderPushScreen(app, ctx, onExit) {
  app.innerHTML = `
    <section class="wizard-step">
      <h1>Reminders <small>(sync demo)</small></h1>
      <p class="wizard-error" id="push-error"></p>
      <p id="push-status" class="sync-status">Checking subscription&hellip;</p>
      <button id="push-enable" class="wg-btn wg-btn--primary">Enable notifications</button>
      <form id="reminder-form" class="note-form" hidden>
        <input id="reminder-text" placeholder="Reminder text" autocomplete="off" />
        <input id="reminder-minutes" type="number" inputmode="numeric" min="1" value="1" />
        <button type="submit" class="wg-btn">Remind me</button>
      </form>
      <label id="rich-toggle-row" hidden>
        <input type="checkbox" id="rich-toggle" /> Rich notifications
      </label>
      <ul id="reminder-list" class="note-list"></ul>
      <button id="push-back" class="wg-btn">Back</button>
    </section>`;

  app.querySelector('#push-back').addEventListener('click', onExit);
  app.querySelector('#push-enable').addEventListener('click', () => {
    subscribe()
      .then(() => refresh(app, ctx))
      .catch((err) => showError(app, err));
  });
  app.querySelector('#reminder-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const textInput = app.querySelector('#reminder-text');
    const text = textInput.value.trim();
    const minutes = Number(app.querySelector('#reminder-minutes').value) || 1;
    if (!text) return;
    textInput.value = '';
    addDemoReminder(ctx, minutes, text)
      .then((reminders) => renderReminderList(app, reminders))
      .catch((err) => showError(app, err));
  });
  app.querySelector('#rich-toggle').addEventListener('change', (ev) => {
    (ev.target.checked ? getOrCreateNK(ctx) : disableRichNotifications()).catch((err) => showError(app, err));
  });

  refresh(app, ctx).catch((err) => showError(app, err));
}

async function refresh(app, ctx) {
  const [sub, rich, reminders] = await Promise.all([getSubscription(), hasRichNotifications(), readReminders()]);
  const statusEl = app.querySelector('#push-status');
  const enableBtn = app.querySelector('#push-enable');
  const form = app.querySelector('#reminder-form');
  const toggleRow = app.querySelector('#rich-toggle-row');
  const toggle = app.querySelector('#rich-toggle');
  if (!statusEl) return;
  if (sub) {
    statusEl.textContent = 'Notifications enabled on this device.';
    enableBtn.hidden = true;
    form.hidden = false;
    toggleRow.hidden = false;
    toggle.checked = rich;
  } else {
    statusEl.textContent = 'Notifications are off on this device.';
    enableBtn.hidden = false;
    form.hidden = true;
    toggleRow.hidden = true;
  }
  const now = Math.floor(Date.now() / 1000);
  renderReminderList(app, reminders.filter((r) => r.fireAtUnix > now));
}

function renderReminderList(app, reminders) {
  const list = app.querySelector('#reminder-list');
  if (!list) return;
  list.replaceChildren();
  for (const r of reminders) {
    const li = document.createElement('li');
    li.className = 'note-row';
    const span = document.createElement('span');
    // r.text is this account's own plaintext demo reminder — still textContent
    // as a matter of course on this DEK-holding page.
    span.textContent = `${r.text} — ${new Date(r.fireAtUnix * 1000).toLocaleTimeString()}`;
    li.appendChild(span);
    list.appendChild(li);
  }
}

function showError(app, err) {
  const el = app.querySelector('#push-error');
  if (el) el.textContent = err.message || String(err);
}
