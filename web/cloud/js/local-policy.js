// Local-only mode's side-effect and egress policy (bd med-o7zq.3, epic
// med-o7zq): what local-boot.js injects into installApiShim in place of the
// cloud's server-backed effects. In local mode nothing leaves the device except
// calls to the providers the user configured with their own key (BYOK AI,
// their own food DB) and, only if the user turns it on, the free trial (AI and
// food database). The iOS shell enforces that with its CSP (connect-src
// 'self' + the hosts registered here, ios/App/LocalOrigin.swift); this module
// makes the app stop asking for anything else:
//
//   reminders   computed on the device and handed to the iOS scheduler only,
//               on every write, open and return to the front; no relay
//               upload, no Telegram re-fire calls.
//   RxNav       off (the lookup is the operator's proxy) — installApiShim gets
//               rxnorm: null and a med save simply carries no rxcui.
//   egress      BYOK hosts go to the shell (bridge op setEgressHosts), never
//               to a server.
//   trial AI    off unless the user turns on the anonymous trial (bd
//               med-o7zq.16): then, and only then, our server's base domain
//               joins the shell's host list and local-trial.js signs each
//               request with App Attest. The account trial's meta flag stays
//               out of the bundle (ios/bundle-web.sh).
//   food DB     no food-DB meta in the bundle. The operator's DB rides the
//               same trial switch (bd med-o7zq.20): LOCAL_FOOD_DB below sends
//               fooddb.js's lookups through local-trial.js to the attest
//               routes while it is on; off, it is unavailable and says why.
//   voice       the call trigger only while the same trial switch is on (bd
//               med-o7zq.23): window.CloudVoiceLLM becomes a responder whose
//               start() mints the call through local-trial.js, and
//               api.elevenlabs.io joins the host list with the base domain.
//   UI          features that need our server carry .wg-cloud-only and hide
//               under :root.wg-local-vault (styles.css), which local-boot.js
//               sets before the body parses.
//   feedback    the cloud's Send feedback row, sealed to the developer's age
//               key and POSTed to the attested /api/attest/feedback, only
//               when the user taps Send (mountLocalFeedback below, bd
//               med-ta2n.20). The shell POSTs it (bridge op base.post,
//               shellPost below), so the CSP never lists our base domain for it.
//
// Privacy disclosure: the local-* rows in privacy-manifest.js.
import {
  scheduleReminderRecompute, recomputeAndPush, onLocalScheduleResult, gateLocalSchedule,
} from './reminders.js';
import { hostsFromIntegrations } from './egress-hosts.js';
import { readAllLocalRecords, replaceAllRecords, refuseLocalStore, probeLocalRecords, localRecordsPort, evictTags, allRecordTags, rebuildFromLog, readLogGen, readImportGen, readRecordsBack, clearRecordsBack, ORIGIN_UI } from './sync.js';
import { withMaterializationStopped } from './apishim.js';
import { createSettingsDomain, PROTECTION_RECORD_TYPE } from '../../domain/settings.js';
import { createVitalsDomain } from '../../domain/vitals.js';
import { bodyKey } from '../../domain/healthsource.js';
import { recordsToVault, vaultToRecords, managedTypesForImport, hasUserContent, userContentCount, mergeRecords } from '../../domain/vault.js';
import { startHealthImport, runHealthImport, resetHealthAnchors } from './health-import.js';
import { clearLocalVault } from './account-delete.js';
import { setTrialTransport, refuseOutdatedLocalYes } from './aiclient.js';
import { createLocalTrial, createAttestClient, trialKeyGranted } from './local-trial.js';
import { createVoiceLLMResponder } from './voice-llm-responder.js';
import { RELOAD_NOTE_KEY, restart, restartNoteFull, restartNoteOwed, restartNoteShown, wasRestarted, restartOver, checkLocalStore, recomputeState, beginErase, holdReads, within, STATE_ANSWER_MS } from './local-state.js';
import { logIsOld, markLogOld, clearLogOld, logIsBehind, markLogBehind, beginLogAfterReplace, lossChecked, maySetReminders, sendWaiting } from './local-log.js';
import { lostLog, readLostLog, resetArgs, eraseLog, answered } from './local-rebuild.js';
// Lifecycle lines for the shell's log (bd med-vjxz.1), started by local-boot.js.
export { startLifecycleDiag } from './passkey-diag.js';

// Settings → Notifications fires this on the document once iOS permission is
// granted, so the schedule lands now instead of on the next open. settings.js
// is a classic script and spells the name out; the integration test pins both.
const RESCHEDULE_EVENT = 'wg:local-reminders-reschedule';
// Fired on the document after every device schedule attempt (detail: the
// result, as lastReminderSchedule returns it); settings.js spells it out too.
const SCHEDULED_EVENT = 'wg:local-reminders-scheduled';
let lastSchedule = null;

// The app shell's bridge foundation (native/index.js) when this document runs
// in the iOS or Android app, else null — an unknown platform is refused too.
function shellNative(win) {
  const native = win && win.LocalNotifications && win.LocalNotifications.__native;
  return native && (native.platform === 'ios' || native.platform === 'android') ? native : null;
}

// The device the copy names, off the capability (native/local-notifications.js:
// 'iPhone' or 'phone'); the fallback is the iOS copy, so fixtures without
// `copy` read as before.
export function deviceName(win = globalThis) {
  return win?.LocalNotifications?.copy?.device || 'iPhone';
}

function localNotifications() {
  const local = globalThis.LocalNotifications;
  try {
    return local?.isSupported?.() === true ? local : null;
  } catch {
    return null; // native/ stub: not registered
  }
}

export const LOCAL_EFFECTS = {
  scheduleReminderRecompute(ctx, opts = {}, debounceMs) {
    scheduleReminderRecompute(ctx, { ...opts, relay: false }, debounceMs);
  },
  // The re-fire chains live in the relay; there is none.
  cancelMedRefire() {},
  cancelReminderRefire() {},
  rearmMedRefire() {},
  async sendTestPush() {
    const local = localNotifications();
    if (!local) throw new Error('Notifications are not available on this device.');
    await local.test();
  },
};

// Whether the reminders set on the phone still ring, for the loss screen: null
// = as far as we know, 'yes' = the last schedule cleared them, 'maybe' = that
// schedule never told how it ended.
const REMINDERS_GONE_KEY = 'wg-reminders-gone';
export const remindersGone = (win) => {
  try { return win.localStorage.getItem(REMINDERS_GONE_KEY); } catch { return null; }
};
function noteRemindersGone(win, gone) {
  try {
    if (gone) win.localStorage.setItem(REMINDERS_GONE_KEY, gone);
    else win.localStorage.removeItem(REMINDERS_GONE_KEY);
  } catch { /* storage blocked */ }
}

// The phone holds at most 64 reminders, and their last one ("Open the app to
// keep reminders running") is the only refill, so every open and every return
// to the front reschedules, as cloud-boot.js does. Not the debounced
// scheduler: a quick close would drop its timer (bd med-9y9). Never on the web.
//
// Every outcome — each device schedule (reminders.js), or a recompute that
// failed before reaching it — is kept for Settings → Notifications
// (LOCAL_VAULT.lastReminderSchedule) and announced as SCHEDULED_EVENT, so a
// failure is on screen, not only in the console.
export function keepLocalRemindersFresh({ ctx, records, win }) {
  if (!localNotifications()) return;
  const publish = (result) => {
    lastSchedule = result;
    win.document.dispatchEvent(new win.CustomEvent(SCHEDULED_EVENT, { detail: result }));
  };
  // A store without a generation beside a shell with a log can be a lost one
  // (the shell did not answer in time): what is set there replaces the lost
  // records' reminders.
  let maybeLost = false;
  gateLocalSchedule(async () => {
    await lossChecked();
    const native = shellNative(win);
    // With a limit: the next schedules wait behind this one.
    const own = (await within(readLogGen(), STATE_ANSWER_MS))?.gen != null;
    // No answer in time counts as a log.
    maybeLost = !own && typeof native?.has === 'function' && await within(native.has('log.append'), STATE_ANSWER_MS) !== false;
    return (items) => {
      if (!maySetReminders(items)) return false;
      noteRemindersGone(win, 'maybe');
      return true;
    };
  });
  onLocalScheduleResult((result) => {
    publish(result);
    if (result.ok) noteRemindersGone(win, maybeLost || !result.items || result.scheduled === 0 ? 'yes' : null);
  });
  const run = () => recomputeAndPush(ctx, { records, relay: false })
    .catch((e) => {
      publish({ ok: false, error: (e && e.message) || String(e), at: Date.now() });
      console.error('[local] reminder reschedule failed', e);
    });
  run();
  win.document.addEventListener('visibilitychange', () => {
    if (win.document.visibilityState === 'visible') run();
  });
  // A Take / Snooze pressed on a notification while this page is live (bd
  // med-inf4.5): the recompute replays it first.
  localNotifications().onAction?.(run);
  // Permission just granted: the outcome from before it no longer says
  // anything, so Settings shows "Scheduling…" until this one lands.
  rearmReminders = () => {
    lastSchedule = null;
    run();
  };
  win.document.addEventListener(RESCHEDULE_EVENT, rearmReminders);
}

// Set by keepLocalRemindersFresh, for an erase that failed after the shell had
// dropped the reminders.
let rearmReminders = () => {};

// Set by startLocalHealthImport. LOCAL_VAULT.eraseDevice awaits the stop;
// importAll stops around its replace and resumes when the replace fails (on
// success the page reloads and a fresh importer starts).
let stopHealthImport = async () => {};
let resumeHealthImport = () => {};
// eraseDevice's installRecord, once the records are erased and only the shell's
// part is missing. One page's: the next start clears it.
let unfinished = null;
// Our server deleted the install record for an erase the phone then did not
// confirm. The app ran on and may have enrolled again, so the next try asks
// again; "unknown" is then our own delete, and the key still goes. One page's.
let recordDeleted = false;

const ANCHORS_OF_KEY = 'wg.health.anchorsOf';
// The Health bookmarks lie in local storage and the records in the database: a
// stop right after a replace can keep the old bookmarks over the new records.
// So they say which replace they belong to, and any other starts them anew.
// Asked before each Health run, and before a replace: the first one after an
// update, on the loss screen, can come before any run. Bookmarks from before
// this note are taken as they are: read again from the start, Health can bring
// back another app's copy of a deleted workout (healthimport.js pickFree).
async function ownHealthAnchors(storage) {
  const gen = await readImportGen() ?? 'no replace';
  try {
    const of = storage.getItem(ANCHORS_OF_KEY);
    if (of === gen) return;
    if (of !== null) resetHealthAnchors(storage);
    storage.setItem(ANCHORS_OF_KEY, gen);
  } catch { /* storage blocked: no bookmark is kept there either */ }
}

// Apple Health import (bd med-o7zq.9): the cloud's Settings row and run loop,
// writing into the on-device store with nothing to flush, then rescheduling
// the device's reminders. Only inside the iOS shell (window.Health).
export function startLocalHealthImport({ ctx, records, win }) {
  const health = win.Health;
  try {
    if (health?.isSupported?.() !== true) return null;
  } catch {
    return null; // native/ stub: not registered
  }
  let current = null;
  let stopped = false;
  // Erase stops the importer before it wipes: a run still in flight would
  // write records and anchors back after it, and none may start after.
  stopHealthImport = async () => {
    stopped = true;
    await current;
  };
  resumeHealthImport = () => { stopped = false; };
  return startHealthImport(ctx, {
    health,
    storage: win.localStorage,
    doc: win.document,
    records,
    run: (opts) => {
      if (stopped) return Promise.resolve(null);
      // Local mode has no other device to pull from: the mirror is the store.
      const pass = ownHealthAnchors(win.localStorage)
        .then(() => runHealthImport(ctx, { ...opts, records, flush: async () => {}, pulled: () => true }));
      current = pass.catch(() => null); // its failure is startHealthImport's to log
      return pass;
    },
    afterImport: async () => {
      if (!stopped) await recomputeAndPush(ctx, { records, relay: false });
    },
  });
}

// Settings → App lock (bd med-nt9p.32.9, iOS med-o7zq.39): the shell's optional
// lock (android/.../LocalLock.kt, ios/App/LocalLock.swift; iOS also keeps its
// iPhone Settings toggle, same key). The web has none, so only a phone shell is
// asked; an older iOS shell rejects the op and gets no row. The row mounts when it
// answers lock.status { on, available } and the phone has a screen lock (or
// the lock is already on, so it can be turned off). lock.set { on } shows the
// phone's own check and resolves true once the choice applied, false when
// cancelled; it rejects with "not stored" when the phone could not keep it.
export async function mountLocalLockRow({ win }) {
  const native = shellNative(win);
  if (!native) return null;
  let status = null;
  try { status = await native.call('lock.status'); } catch { return null; }
  if (!status || (!status.on && !status.available)) return null;
  const doc = win.document;
  const home = doc.querySelector('#settings-view .wg-settings-home');
  if (!home || doc.getElementById('settings-local-lock')) return null;

  const group = doc.createElement('div');
  group.className = 'wg-list wg-local-only';
  const row = doc.createElement('div');
  row.id = 'settings-local-lock';
  row.className = 'wg-setting';
  const lead = doc.createElement('span');
  lead.className = 'wg-row__lead';
  const ico = doc.createElement('i');
  ico.className = 'wg-ico';
  ico.dataset.icon = 'lock';
  lead.appendChild(ico);
  const body = doc.createElement('span');
  body.className = 'wg-setting__body';
  const title = doc.createElement('span');
  title.className = 'wg-setting__title';
  title.textContent = 'App lock';
  const desc = doc.createElement('span');
  desc.className = 'wg-setting__desc';
  const check = native.platform === 'ios' ? 'Face ID, Touch ID or passcode' : 'fingerprint, face or screen lock';
  desc.textContent = `Asks for your ${check} each time you open Med Tracker. It hides the app; it does not encrypt your records, and reminders on the lock screen still show.`;
  body.append(title, desc);
  const toggle = doc.createElement('label');
  toggle.className = 'wg-toggle';
  const input = doc.createElement('input');
  input.type = 'checkbox';
  input.id = 'settings-local-lock-toggle';
  input.className = 'wg-toggle__input';
  input.setAttribute('role', 'switch');
  input.setAttribute('aria-label', 'App lock');
  input.checked = status.on === true;
  input.addEventListener('change', async () => {
    const want = input.checked;
    let error = null;
    input.disabled = true;
    try {
      const applied = await native.call('lock.set', { on: want }).catch((e) => { error = String(e?.message ?? e); });
      if (applied !== true) input.checked = !want;
    } finally {
      input.disabled = false;
    }
    // Only a choice the phone could not keep says so (bd med-o7zq.50, Android
    // med-frxn); a cancel (false) and "locked" just put the switch back.
    if (error === 'not stored') {
      win.safeAlert(
        `The app lock couldn't be turned ${want ? 'on' : 'off'}. Your phone may be full. Free some space, then try again.`,
        { title: 'App lock' },
      );
    }
  });
  // The lock can change outside the page (iPhone Settings → Lock, applied on
  // return): re-read it whenever the page comes back, which is after any unlock.
  doc.addEventListener('visibilitychange', async () => {
    if (doc.visibilityState !== 'visible' || input.disabled) return;
    try {
      const now = await native.call('lock.status');
      if (now && !input.disabled) input.checked = now.on === true;
    } catch { /* locked again or gone: keep what it shows */ }
  });
  toggle.appendChild(input);
  row.append(lead, body, toggle);
  group.appendChild(row);
  // Kit S6 slot ② (bd med-ckm5.6), right under the mode card.
  (home.querySelector('[data-settings-slot="mode-actions"]') || home).prepend(group);
  if (win.WGIcons && typeof win.WGIcons.hydrate === 'function') win.WGIcons.hydrate(group);
  return group;
}

// The shell's App Attest support (window.Attest, ios/App/Attest.swift):
// { supported, base, attested }, or null where there is none (the web, the
// Simulator, a stub, a locked shell).
async function attestStatus(win) {
  try {
    if (win.Attest?.isSupported?.() !== true) return null;
    const status = await win.Attest.status();
    return status && status.supported === true && status.base ? status : null;
  } catch {
    return null;
  }
}

// The anonymous trial (bd med-o7zq.16: AI; med-o7zq.20: food) this document's
// CSP admits: the local-trial.js transport while it is on, else null. Set by
// registerLocalEgress, read by LOCAL_VAULT.trial and LOCAL_FOOD_DB.
let localTrial = null;
let lastEgress = null;
// apishim's window.CloudVoiceLLM (the account relay, whose device leg is this
// origin's /api/voice-llm/device — nothing answers it here), put back when the
// trial goes off.
let defaultVoice = null;

// The operator's ElevenLabs host: the voice SDK talks to it phone-direct
// (https + wss) once our server minted the call's signed URL.
const ELEVENLABS_HOST = 'api.elevenlabs.io';
// elevenlabs-call.js (a classic script) spells the name out.
const VOICE_CHANGED_EVENT = 'wg:voice-llm-changed';

// Anonymous calls' turns are answered by our server (voice_llm_relay.go
// anonTurn), so no request frame should reach this leg; one that does fails
// like a missing key.
const NO_AI = {
  chatStream: () => Promise.reject(Object.assign(new Error('no AI key in on-device mode'), { code: 'no_api_key' })),
  usesTrial: () => true,
};

// One attest client per document and base for every attest-gated route (the
// trial, local feedback): one challenge cache and one single-flight
// enrollment, so the two never mint two keys. Responses go to the trial's memo
// and the feedback one. The base.post paths (challenge, enroll, feedback) go
// through the shell when it has the op (bd med-ta2n.24 §B1); the trial's
// chat/food/voice keep window.fetch under the trial-on CSP.
let attestClient = null; // { base, win, attest, client }
function sharedAttestClient(base, win) {
  if (!attestClient || attestClient.base !== base || attestClient.win !== win || attestClient.attest !== win.Attest) {
    const native = shellNative(win);
    const fetchImpl = async (url, init) => {
      if (native && BASE_POST_PATHS.includes(new URL(url).pathname) && (await hasBasePost(native))) {
        return shellPost(native)(url, init);
      }
      return win.fetch(url, init);
    };
    attestClient = {
      base,
      win,
      attest: win.Attest,
      client: createAttestClient({
        attest: win.Attest,
        base,
        fetchImpl,
        // A trial grant only while the trial is installed and was not refused
        // on this device; else a feedback-only key (trial: false, bd
        // med-ta2n.25), which never spends the trial.
        enrollTrial: () => !!localTrial && localTrial.state()?.used !== true,
        async onResponse(res, pathAndQuery) {
          if (pathAndQuery === '/api/attest/enroll' && res.ok) {
            const body = await res.clone().json().catch(() => null);
            // A server from before `granted` granted every key it enrolled.
            writeFeedbackMemo(win, { keyed: true, granted: body?.granted !== false });
          }
          await localTrial?.onResponse(res, pathAndQuery);
        },
      }),
    };
  }
  return attestClient.client;
}

const hasBasePost = (native) => Promise.resolve()
  .then(() => native.has?.('base.post'))
  .then((has) => has === true, () => false);

// base null = off. offered: the trial exists on this device. askAgain (the
// settings domain, off only): the yes was given to an older consent text, so
// the call trigger stays and its tap asks (bd med-w6gx.50).
function useLocalTrial(base, attest, win, { offered = !!base, askAgain = null } = {}) {
  if (!win.CloudVoiceLLM?.localTrial) defaultVoice = win.CloudVoiceLLM;
  // styles.css shows the call trigger under :root.wg-local-trial.
  win.document.documentElement.classList.toggle('wg-local-trial', !!base || !!askAgain);
  if (!base) {
    localTrial = null;
    foodParked = null;
    setTrialTransport(null, { offered });
    if (win.CloudVoiceLLM?.localTrial) {
      win.CloudVoiceLLM.stop();
      win.CloudVoiceLLM = defaultVoice;
    }
    if (askAgain) {
      // elevenlabs-call.js runs askFirst before a call; Allow swaps in the
      // real responder below.
      win.CloudVoiceLLM = { localTrial: true, stop() {}, askFirst: () => refuseOutdatedLocalYes(askAgain) };
      win.document.dispatchEvent(new win.CustomEvent(VOICE_CHANGED_EVENT));
    }
    return;
  }
  if (localTrial && localTrial.base === base) return;
  foodParked = null;
  const trial = createLocalTrial({
    attest, base, fetchImpl: win.fetch.bind(win), storage: win.localStorage, client: sharedAttestClient(base, win),
  });
  localTrial = trial;
  setTrialTransport(trial);
  win.CloudVoiceLLM?.stop?.();
  // elevenlabs-call.js takes the signed URL from start() when localTrial is set.
  win.CloudVoiceLLM = Object.assign(createVoiceLLMResponder({
    aiClient: NO_AI,
    url: `wss://${base}/api/attest/voice/device`,
    mint: () => trial.voiceStart(),
  }), { localTrial: true });
  // The call bar may have mounted (and read "Set up voice agent") before this
  // ran: elevenlabs-call.js re-reads its readiness on this event.
  win.document.dispatchEvent(new win.CustomEvent(VOICE_CHANGED_EVENT));
}

// The operator food-DB port (fooddb.js) for local mode: the trial transport
// while it is on, else unavailable — no request at all — with the reason as
// hint(). Answers that say "not now" park it in memory: today's lookups spent
// (429 install-day) until resets_at, the operator having no food DB or no
// trial at all (503 food_not_configured / trial_not_configured) for an hour.
export const FOOD_OFF_COPY = 'No food database in device-only mode. Turn on the free trial in Settings → AI & integrations to use it.';
export const FOOD_PAUSED_COPY = 'Food lookups paused until tomorrow.';
const foodUsedCopy = () => `The free trial was already used on this ${deviceName()}. The food database is not available in device-only mode.`;
let foodParked = null; // { hint, until }

export const LOCAL_FOOD_DB = {
  hint() {
    if (!localTrial) return FOOD_OFF_COPY;
    if (localTrial.state()?.used) return foodUsedCopy();
    if (foodParked && Date.now() < foodParked.until) return foodParked.hint;
    return '';
  },
  available() {
    return LOCAL_FOOD_DB.hint() === '';
  },
  askFirst: refuseOutdatedLocalYes,
  async get(pathAndQuery, signal) {
    if (!LOCAL_FOOD_DB.available()) return null;
    const res = await localTrial.foodGet(pathAndQuery, signal);
    if (res.status === 429 || res.status === 503) {
      const body = await res.clone().json().catch(() => ({}));
      const now = Date.now();
      if (body.error === 'trial_budget_exhausted' && body.scope === 'install-day') {
        foodParked = { hint: FOOD_PAUSED_COPY, until: Date.parse(body.resets_at) || now + 24 * 3600e3 };
      } else if (body.error === 'food_not_configured' || body.error === 'trial_not_configured') {
        foodParked = { hint: FOOD_OFF_COPY, until: now + 3600e3 };
      }
    }
    return res;
  },
};

// Feedback in local mode (bd med-ta2n.20; server: attest.go submitFeedback).
// The cloud's launcher and outbox, with feedback-submit.js's transport swapped:
// the age recipient comes from the attest challenge JSON and the drain POSTs
// /api/attest/feedback signed with this install's key, all through the shell
// (base.post). Only a Send asks our server anything: the recipient is learned
// on each document's first one and kept for a Send while offline. An install
// without a key enrolls a feedback-only one (trial: false): the app check
// alone, it neither uses nor spends the free trial.
const FEEDBACK_KEY = 'wg:local-feedback';
export const FEEDBACK_OFFLINE_COPY = 'Could not reach the server to send feedback. Check your connection and try again.';
export const FEEDBACK_UNAVAILABLE_COPY = 'Feedback is not available from device-only mode right now. Your message was not sent.';
const feedbackDroppedCopy = () => `Earlier feedback from this ${deviceName()} could not be delivered: our server did not accept it. Please send it again.`;

// { keyed, granted, recipient, dropped }: keyed = the server enrolled a key for
// this install; granted = that key carries the trial (the enroll reply's
// `granted`, bd med-ta2n.25).
function readFeedbackMemo(win) {
  try {
    return JSON.parse(win.localStorage.getItem(FEEDBACK_KEY)) || {};
  } catch {
    return {};
  }
}

function writeFeedbackMemo(win, patch) {
  try {
    win.localStorage.setItem(FEEDBACK_KEY, JSON.stringify({ ...readFeedbackMemo(win), ...patch }));
  } catch { /* storage blocked: the next Send asks again */ }
}

const feedbackError = (userMessage) => Object.assign(new Error(userMessage), { userMessage });
// Each network step of a Send or a drain is bounded: the attest client's
// challenge and enroll requests carry no signal, and a stalled one must neither
// hold the sheet nor feedback-submit.js's single-slot drain. A late answer still
// lands in the client (challenge, enrollment); only this wait gives up.
const FEEDBACK_STEP_MS = 30_000;
const bounded = (promise) => Promise.race([promise, new Promise((_, reject) => {
  setTimeout(() => reject(new Error('feedback request timed out')), FEEDBACK_STEP_MS);
})]);

async function errorOf(res) {
  try {
    return (await res.clone().json())?.error || '';
  } catch {
    return '';
  }
}

function localFeedbackTransport(win) {
  async function client() {
    const attest = await attestStatus(win);
    if (!attest) throw feedbackError(FEEDBACK_UNAVAILABLE_COPY);
    return sharedAttestClient(attest.base, win);
  }
  return {
    async recipient() {
      const c = await client();
      let recipient;
      try {
        recipient = await bounded(c.feedbackRecipient());
      } catch {
        recipient = undefined; // offline or stalled
      }
      const memo = readFeedbackMemo(win);
      if (typeof recipient === 'string') writeFeedbackMemo(win, { recipient });
      else if (typeof memo.recipient === 'string') recipient = memo.recipient;
      if (recipient === undefined) throw feedbackError(FEEDBACK_OFFLINE_COPY);
      if (!recipient) throw feedbackError(FEEDBACK_UNAVAILABLE_COPY);
      // A key the server enrolled signs it; else enroll one now. Enrolling
      // sends nothing about the user (it is not the trial consent). The
      // shell's `attested` is no proof: it turns true before the server
      // answers.
      if (memo.keyed !== true && !trialKeyGranted(win.localStorage)) {
        let res;
        try {
          res = await bounded(c.enroll());
          // The trial's grant refused on this device (the trial memo now says
          // so): the next enroll asks for a feedback-only key.
          if (!res.ok && (await errorOf(res)) === 'trial_already_used') res = await bounded(c.enroll());
        } catch {
          throw feedbackError(FEEDBACK_OFFLINE_COPY);
        }
        if (!res.ok) throw feedbackError(FEEDBACK_UNAVAILABLE_COPY);
      }
      return recipient;
    },
    async send(body, signal) {
      // A throw (timeout, the op's "network") is feedback-submit.js's retryable
      // status 0. The shell's "body too large" (> 5 MiB, the server's cap too)
      // never succeeds: a 413, refused for good, like the cloud route's.
      try {
        return await bounded((await client()).post('/api/attest/feedback', body, signal));
      } catch (e) {
        if (/body too large/.test(String(e && e.message))) return new Response(null, { status: 413 });
        throw e;
      }
    },
    // A queued item the server refused for good (a key it lost: 403) after
    // its sheet closed: the next sheet says so, once, and the next Send
    // enrolls again. Its text is sealed to the developer, so it cannot be
    // shown back.
    onDropped() {
      writeFeedbackMemo(win, { dropped: (readFeedbackMemo(win).dropped || 0) + 1, keyed: false });
    },
    notice() {
      if (!readFeedbackMemo(win).dropped) return '';
      writeFeedbackMemo(win, { dropped: 0 });
      return feedbackDroppedCopy();
    },
  };
}

// local-boot.js: the Settings "Send feedback" row and the outbox drain, where
// the shell has App Attest and base.post; nothing at all elsewhere (the web,
// the Simulator, an old shell). Mounting asks no server: whether the operator
// has feedback on is learned on the first Send, which says so when it is off.
export async function mountLocalFeedback({ win }) {
  const native = shellNative(win);
  if (!native || !(await attestStatus(win)) || !(await hasBasePost(native))) return false;
  const submit = await import('./feedback-submit.js');
  submit.setFeedbackTransport(localFeedbackTransport(win));
  const { mountFeedbackLauncher } = await import('./feedback-ui.js');
  await mountFeedbackLauncher(null, win);
  submit.startFeedbackAutoDrain();
  submit.drainFeedbackOutbox().catch(() => {});
  return true;
}

// registerLocalEgress is installApiShim's registerEgress in local mode: the
// same BYOK hostnames the cloud PUTs to /api/egress-hosts, handed to the app
// shell (iOS or Android) instead. The shell's reply says whether the stored
// list changed; the new CSP applies on the next document load (local-boot.js
// reloads). Resolves to { hosts, changed },
// or null where there is no shell to tell (the web, tests).
//
// The trial AI's host — our server's base domain — joins the list only while
// the user has it on (the `anon` trial consent: one switch in Settings → AI &
// integrations for the AI and the food database, bd med-o7zq.20) and
// the shell supports App Attest. Off, the CSP admits no server of ours and
// nothing here talks to one. The transport is installed
// only once this document's CSP carries the host (no change pending a
// reload), and a first enrollment runs then, so Settings can show the count.
// Settled by the first registerLocalEgress, whatever its outcome: until then
// LOCAL_VAULT.trial cannot tell "no App Attest" from "not told yet", so its
// readers wait for it (the first-run screen renders right after boot).
let firstEgressSettled;
const firstEgress = new Promise((resolve) => { firstEgressSettled = resolve; });

// Registrations still running. firstEgress is one-shot; this lets a caller
// (the test harness, before it drops the window) wait for the current ones.
const egressInFlight = new Set();
export async function egressIdle() {
  while (egressInFlight.size) await Promise.allSettled([...egressInFlight]);
}

export async function registerLocalEgress(args) {
  const run = registerLocalEgressNow(args);
  egressInFlight.add(run);
  try {
    return await run;
  } finally {
    egressInFlight.delete(run);
    firstEgressSettled();
  }
}

async function registerLocalEgressNow({ settings, win }) {
  const native = shellNative(win);
  if (!native) return null;
  lastEgress = { settings, win };
  const hosts = hostsFromIntegrations(await settings.readIntegrationsUnmasked());
  const attest = await attestStatus(win);
  const consent = attest ? await settings.getTrialConsent() : null;
  const trialOn = consent?.anon === true;
  // A yes to an older consent text, not answered yet (bd med-w6gx.50): off like
  // any other, hosts included, but its features ask again at their next use.
  const askAgain = !!consent?.outdated?.includes('anon');
  if (trialOn) {
    for (const host of [attest.base, ELEVENLABS_HOST]) if (!hosts.includes(host)) hosts.push(host);
  }
  const reply = await native.call('setEgressHosts', { hosts });
  const changed = !!(reply && reply.changed);
  // A full Android phone (bd med-vy29; the iPhone and older shells don't say): this process has the list,
  // the next one the older list until this runs again, as at every start. So nothing for the person to do.
  if (reply?.saved === false) console.warn('[local] AI hosts not stored, sent again at the next start');
  if (!changed) {
    // The call bar's "turn on the free trial" hint, where the trial exists.
    win.document.documentElement.classList.toggle('wg-local-trial-off', !!attest && !trialOn && !askAgain);
    useLocalTrial(trialOn ? attest.base : null, win.Attest, win, { offered: !!attest, askAgain: askAgain ? settings : null });
    // Enroll for the trial where this install holds no trial key yet: a fresh
    // install, or one whose only key is feedback-only (granted false), which
    // the server upgrades (bd med-ta2n.25; on iOS the shell attests a new
    // key). Never again after a trial_already_used.
    const state = localTrial?.state();
    const memo = readFeedbackMemo(win);
    // The last enroll's own answer wins over the older trial memo (a key lost
    // and replaced by a feedback-only one leaves that memo's used: false).
    const hasTrialKey = typeof memo.granted === 'boolean' ? memo.granted : trialKeyGranted(win.localStorage);
    if (trialOn && !hasTrialKey && state?.used !== true && (memo.keyed === true || (!attest.attested && !state))) {
      localTrial.enroll().catch((e) => console.warn('[local] trial enrollment failed', e));
    }
  }
  return { hosts, changed };
}

// The account → local move, local side (bd med-o7zq.36.4; contract in
// docs/ios.md and docs/android.md "leave stash"). Settings → Account "Use this
// <device> without an account" stashed the account's vault (leave.stash);
// this boot picks it up through the same restoreVault as Settings → Restore,
// so Merge / Replace / Cancel guards records already here. The shells keep
// the page from loading while a local app lock is up (a 'locked' rejection is
// just "no stash"), so the pickup only runs after an unlock.
// - Inert on the web and on shells whose shell.ops lacks leave.take; every
//   bridge call is time-boxed (same 5 s as cloud-boot.js's move pickup).
// - A rejected or empty leave.take clears nothing: the next boot asks again.
// - Once a vault was taken, leave.clear runs whatever restoreVault answers;
//   on a Cancel with {back: true}, so the shell reopens the account.
const LEAVE_NOTICE_KEY = 'wg-leave-picked-up';
const LEAVE_PROBE_MS = 5000;
function withinMs(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => { setTimeout(() => resolve(null), ms); })]);
}

// The reload after a pickup lands here once more: say where the records went.
// Returns whether it did (pickupLeaveStash's `justPicked`).
export function showLeaveToastOnce({ win }) {
  let picked = false;
  try {
    picked = win.sessionStorage.getItem(LEAVE_NOTICE_KEY) === '1';
    if (picked) win.sessionStorage.removeItem(LEAVE_NOTICE_KEY);
  } catch { /* storage blocked */ }
  if (picked) win.safeToast(`Your records from your account are on this ${deviceName(win)}.`, 'success');
  return picked;
}

// The start after a reload because the database connection closed under the page
// (bd med-4kmt.18): a save that was reported as failed may be stored, so say it
// before the person enters it again. `store` is checkStore's answer: a loss has
// its own screen and drops the message, any other held start leaves it to the
// next one. Never throws: the boot goes on without it.
export function showReloadNoteOnce(store, { win }) {
  if (restartNoteOwed()) dropFreshSaveStamp(win);
  if (store !== 'start' && store !== 'lost') return;
  let due = false;
  try {
    due = win.sessionStorage.getItem(RELOAD_NOTE_KEY) === '1';
    if (due) win.sessionStorage.removeItem(RELOAD_NOTE_KEY);
  } catch { /* storage blocked */ }
  if (store === 'lost') {
    // Kept for the rebuild, which may come at a later start.
    if (restartNoteOwed() || wasRestarted()) markLogBehind(win);
    restartNoteShown();
  }
  if (!(due || restartNoteOwed()) || store === 'lost') return;
  try {
    const doc = win.document;
    const icon = (name, className) => {
      const ico = doc.createElement('i');
      ico.className = className;
      ico.appendChild(win.WGIcons.iconSvg(name));
      return ico;
    };
    const banner = doc.createElement('div');
    banner.id = 'store-reload-banner';
    banner.className = 'wg-banner wg-banner--info';
    banner.setAttribute('role', 'status');
    const text = doc.createElement('span');
    text.className = 'wg-banner__text';
    text.textContent = "The app had to reload. If you were saving something, check that it's there before you save it again."
      + (restartNoteFull() ? ' Your phone may be full. Free some space.' : '');
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'wg-btn wg-btn--ghost wg-btn--icon';
    close.setAttribute('aria-label', 'Close');
    close.append(icon('close', 'wg-ico'));
    close.addEventListener('click', () => banner.remove());
    banner.append(icon('info', 'wg-ico wg-ico--sm'), text, close);
    doc.getElementById('app-banners').appendChild(banner);
    restartNoteShown();
  } catch (e) {
    console.error('[local] reload message failed', e);
  }
}

// The date of the last backup is stamped at the tap on Save, before the phone
// saved anything. A restart in between leaves a date for a file that is not
// there, so a date this new does not outlive one (bd med-4kmt.20, W12).
function dropFreshSaveStamp(win) {
  try {
    if (Date.now() - readStamp(win, LAST_SAVE_KEY) < 3_600_000) win.localStorage.removeItem(LAST_SAVE_KEY);
  } catch { /* storage blocked */ }
}

// Whether this is the first start in a process the shell restarted. The shell's
// number stays for the life of the process, and an account left hours later is
// no loop; the mark is in sessionStorage, which begins anew with each process.
const AFTER_RESTART_KEY = 'wg-after-restart-seen';
function firstAfterRestart(win) {
  if (!wasRestarted()) return false;
  try {
    if (win.sessionStorage.getItem(AFTER_RESTART_KEY)) return false;
    win.sessionStorage.setItem(AFTER_RESTART_KEY, '1');
  } catch { /* storage blocked */ }
  return true;
}

// Whether the store already holds what a leave stash brings: its import was
// done and only the clear was lost with the process. A tombstone counts, the
// conversion after an import leaves some. Compared by content: an import makes
// up new ids for what the file has none for.
async function holdsStash(vault) {
  try {
    const content = ({ id, episode_id, ...r }) => `${r.recordType} ${bodyKey(r)}`;
    const here = await readAllLocalRecords();
    const has = new Set(here.map(content));
    const gone = new Set(here.filter((r) => r.deleted).map((r) => r.recordId));
    return vaultToRecords(JSON.parse(vault), { now: Date.now() }).filter((r) => hasUserContent([r]))
      .every((r) => gone.has(r.recordId) || has.has(content(r)));
  } catch {
    return false;
  }
}

export async function pickupLeaveStash({ win, justPicked = false }) {
  const native = shellNative(win);
  const restarted = firstAfterRestart(win);
  // nativeHas: features/settings.js, the one memoised shell.ops probe per page.
  if (!native || typeof win.nativeHas !== 'function') return;
  if ((await withinMs(win.nativeHas('leave.take').catch(() => false), LEAVE_PROBE_MS)) !== true) return;
  const clear = () => withinMs(native.call('leave.clear').catch(() => null), LEAVE_PROBE_MS);
  // The reload right after a pickup: a stash still here is the one just
  // imported, its leave.clear lost to the time box on a slow bridge. Taking
  // it again would ask Merge / Replace over its own records (iOS flow QA,
  // bd med-w6gx.23.8).
  if (justPicked) { await clear(); return; }
  const stash = await withinMs(native.call('leave.take').catch(() => null), LEAVE_PROBE_MS);
  const vault = stash && stash.vault;
  const restore = win.SettingsImportExport && win.SettingsImportExport.restoreVault;
  if (typeof vault !== 'string' || !vault || typeof restore !== 'function') return;
  // After a restart by the shell nothing fills the store by itself: an import
  // the full phone refused would end in the next restart, three times over, and
  // take the way back to the account along (bd med-4kmt.20, W11).
  if (restarted && await holdsStash(vault)) { await clear(); return; }
  const r = !restarted && await restore(vault, {
    source: 'leave',
    beforeReload: async () => {
      try { win.sessionStorage.setItem(LEAVE_NOTICE_KEY, '1'); } catch { /* storage blocked */ }
      await clear();
    },
  });
  if (r && r.imported) return;
  if (r && r.cancelled) {
    // Cancel = nothing happened (bd med-o7zq.42): no dialog, back to the
    // account this leave came from. A shell that does not know it (older
    // builds ignore `back`) only clears: local mode stays, records untouched.
    await withinMs(native.call('leave.clear', { back: true }).catch(() => null), LEAVE_PROBE_MS);
    return;
  }
  // The database went away under the import (local-state.js): the page reloads,
  // and the next start picks the same stash up again.
  try { await LOCAL_VAULT.hasUserContent(); } catch { return; }
  // ponytail: one-shot pickup; the account copy is the retry. restoreVault's
  // busy answer lands here too, so a pickup racing a manual restore is
  // dropped — add a busy flag to restoreVault if that ever matters.
  await clear();
  const device = deviceName(win);
  await win.safeAlert(
    `Your account's records were not copied to this ${device}. Your account is unchanged: open it again and choose Use this ${device} without an account to retry, or restore a backup file.`,
    { title: 'Records not copied' },
  );
}

// backupAt: the file is a backup and says so (vault.js data.protection), so a
// restore remembers it. Nothing is written here: the record is marked when the
// file confirmably leaves the device (LOCAL_VAULT.markBackup). withProtection
// false: no data.protection block at all (the move stash, below).
async function exportJSON(includeSecrets, backupAt, { withProtection = true } = {}) {
  let records = await readAllLocalRecords();
  if (!withProtection) records = records.filter((r) => r.recordType !== PROTECTION_RECORD_TYPE);
  return JSON.stringify(recordsToVault(records, { now: Date.now(), includeSecrets, backupAt }), null, 2);
}

// The W4 nudge's local half (bd med-ta2n.4), injected into the router as
// `protection` (apishim GET /api/protection/status): only local mode nudges.
// The weekly toast's stamp (bd med-o7zq.5, retired) is read as a free 14-day
// snooze for existing users (owner decision), never written, and removed
// once the protection record is. wg.backup.last (importexport.js, every Save
// or Share, med-ckm5.7) is read the same way — a 14-day snooze, since a Save
// cannot tell a cancelled picker — and never written or removed here (the
// Backup page's "last N days ago" owns it).
const LEGACY_BACKUP_NUDGE_KEY = 'wg:local-backup-nudge-at';
const LAST_SAVE_KEY = 'wg.backup.last';
const readStamp = (win, key) => {
  try { return Number(win.localStorage.getItem(key)) || null; } catch { return null; }
};
export const LOCAL_PROTECTION = {
  legacyDismissedAt(win) { return readStamp(win, LEGACY_BACKUP_NUDGE_KEY); },
  savedAt(win) { return readStamp(win, LAST_SAVE_KEY); },
  recordWritten(win) {
    try { win.localStorage.removeItem(LEGACY_BACKUP_NUDGE_KEY); } catch { /* storage blocked */ }
  },
};

// Settings → Backup (importexport.js reads window.CloudVault): the same
// recordsToVault / vaultToRecords conversion as cloud-boot.js, over the
// on-device store. Moving to a cloud account is moveToCloud: this export,
// handed to the shell, which the new account picks up. This origin keeps
// its data.
export const LOCAL_VAULT = {
  // The W5 "Request an invite" sheet (features/invite.js, a classic script)
  // posts through this when the shell has base.post.
  shellPost,
  async hasUserContent() {
    return hasUserContent(await readAllLocalRecords());
  },
  // The P3 "Turn on sync?" sheet's "Your N records" (features/invite.js).
  async userContentCount() {
    return userContentCount(await readAllLocalRecords());
  },
  async exportAll({ includeSecrets = true } = {}) {
    return exportJSON(includeSecrets, Date.now());
  },
  // The backup file confirmably left the device (Backup ready's Share
  // resolved, importexport.js): the W4 nudge retires (bd med-ta2n.4). Save,
  // a cancelled Share, a dismissed Backup ready or a failed export never
  // gets here.
  async markBackup({ win = globalThis.window } = {}) {
    await createSettingsDomain({ records: localRecordsPort(), now: Date.now, timeZone: 'UTC' }).markBackup();
    LOCAL_PROTECTION.recordWritten(win);
  },
  // Replace-only, like the cloud's importAll: everything the file manages is
  // replaced, records it does not (the secrets of a secrets-free file) stay.
  // No account cursor, pending queue or snapshot here. vaultToRecords throws on
  // a foreign or unknown-version file before anything is touched. The Health
  // import stops right before the replace (the page reloads after) so none of
  // its writes or anchors land around it — and resumes if the replace fails;
  // the anchors are then reset, since they describe the replaced records.
  // mode 'merge' (bd med-o7zq.38) keeps every record here and adds the file's
  // absent ones (vault.js mergeRecords: the receiver's row stands, except a dose
  // the file answered later).
  // afterLoss: restoreLost's, sync.js replaceAllRecords.
  async importAll(json, { win = globalThis.window, mode, afterLoss = false } = {}) {
    const vault = typeof json === 'string' ? JSON.parse(json) : json;
    const guessed = new Set();
    const records = vaultToRecords(vault, { now: Date.now(), guessed });
    const managed = managedTypesForImport(vault);
    await stopHealthImport();
    // No answer counts as no: an iPhone or an older shell would get waiting keys
    // nobody ever sends. The replace leaves its keep mark either way, and with
    // it the next start that has the op begins a log.
    const native = shellNative(win);
    const newLog = typeof native?.has === 'function' && await within(native.has('log.append'), STATE_ANSWER_MS) === true;
    let own = null;
    let marked = false;
    try {
      // The mark (rule B12) goes before the replace: a stop in between is a loss
      // screen too many, never old records. But over a store without a
      // generation the log can hold the lost records: it only gets old by a
      // replace that went through.
      // Limit L13: killed between that replace and the mark, and lost again before the next start (which sets it) = the old records come back.
      // Whatever the shell lists: a failed shell.ops reads as a shell without a log.
      own = (await readLogGen()).gen;
      await ownHealthAnchors(win.localStorage);
      if (own !== null && !logIsOld(win)) {
        marked = true;
        markLogOld(win, own);
      }
      // Computed inside replaceAllRecords' records lock: a write (the
      // background Health import) cannot land between the read and the clear.
      // runs inside withRecordsLock (non-reentrant): no record reads/writes through the locked ports here.
      await withMaterializationStopped(() => replaceAllRecords((here) => ({
        records: mode === 'merge'
          ? mergeRecords(here, records, { now: Date.now(), deviceTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', guessed })
          : [...records, ...here.filter((r) => !r.deleted && !managed.has(r.recordType))],
      }), { afterLoss, newLog }));
      if (own === null) markLogOld(win);
    } catch (e) {
      // Nothing was replaced (the store still has its generation): the log is
      // as good as before.
      if (marked && (await readLogGen().catch(() => null))?.gen === own) clearLogOld(win);
      resumeHealthImport();
      throw e;
    }
    // Refused or not answered: the mark stays, and the next start begins it.
    if (newLog) await beginLogAfterReplace(native, win).catch((e) => console.warn('[local] no new log after the restore', e?.message));
    await afterReplace(win);
  },
  // After a rebuild from the app's own log, for the note on Today (bd
  // med-4kmt.14.6): null, or { partial, behind, changed } (sync.js readRecordsBack)
  // until the person closed it, over restarts too.
  recordsBack: readRecordsBack,
  closeRecordsBack: clearRecordsBack,
  // The move to an account (bd med-nt9p.32.16; since med-ta2n.5 only the P3
  // sheets call it — "Turn on sync" and "Your invite is here" → Sign in —
  // always with a url): the shell
  // carries the vault across origins (move.stash, docs/android.md "move
  // stash"); the new account picks it up with move.take. A rejected stash
  // ('invalid vault', 'too large', an old shell) throws before the leave.
  // url (bd med-ta2n.6, contract med-ta2n.7 §7): the claim URL the shell opens
  // directly (local.leave {url}); it rejects "invalid url" with nothing
  // changed. Only a v3 shell (invite.pending listed) honours it — callers gate.
  // Always stashes, records or not (bd med-ta2n.7): local.leave {url} KEEPS the
  // move stash (contract A1), so skipping it would leave an older, abandoned
  // stash for the new account to import. An account with records drops a
  // stash with no user content (cloud-boot.js pickUpMovedVault), so it is
  // never offered an empty vault to replace its own.
  async moveToCloud({ win = globalThis.window, url } = {}) {
    const native = shellNative(win);
    if (!native) throw new Error(`Open the app on your ${deviceName(win)} to use an invite.`);
    // The W4 nudge is local-only (an account is synced and never reads it):
    // the stash carries no data.protection, so the account keeps none.
    const vault = await exportJSON(true, undefined, { withProtection: false });
    await native.call('move.stash', { vault });
    if (url === undefined) await native.call('local.leave');
    else await native.call('local.leave', { url });
  },
  // Settings → AI & integrations → the free trial row (bd med-o7zq.16).
  trial: {
    // null where there is no App Attest (the web, the Simulator, old
    // devices) or before the shell was told anything: the row stays hidden.
    // Else { on, remaining?, daily?, used? }. The window is the one
    // registerLocalEgress ran for.
    async status() {
      await firstEgress;
      if (!lastEgress || !(await attestStatus(lastEgress.win))) return null;
      return { on: !!localTrial, ...(localTrial ? localTrial.state() : {}) };
    },
    // After Settings changed the `anon` trial consent: hand the shell the new
    // host list, and reload when the CSP has to change with it. Resolves true
    // when it reloads.
    async apply() {
      const res = lastEgress ? await registerLocalEgress(lastEgress) : null;
      if (res && res.changed) lastEgress.win.location.reload();
      return !!(res && res.changed);
    },
    // First run W2's "Try it free" (bd med-o7zq.29, med-ta2n.2), once the
    // trial is on: the grant or rejoin this device needs — the boot-time
    // enrollment's, joined while in flight (local-trial.js single-flight), or
    // one more when that one failed. Resolves { ok: true }, or { ok: false,
    // code } with the server's error (trial_already_used,
    // trial_not_configured, …), 'network', or 'trial_off'.
    async enroll() {
      await firstEgress;
      const attest = lastEgress && await attestStatus(lastEgress.win);
      if (!localTrial || !attest) return { ok: false, code: 'trial_off' };
      // The memo is the proof of a grant: the shell's `attested` turns true
      // before the server answers, so it says nothing about one. With no memo
      // the enroll runs (the shell's pass rejoins a bucket granted before).
      if (!localTrial.state()) {
        let res;
        try {
          res = await localTrial.enroll();
        } catch {
          return { ok: false, code: 'network' };
        }
        if (!res.ok) {
          const body = await res.clone().json().catch(() => null);
          return { ok: false, code: (typeof body?.error === 'string' && body.error) || 'network' };
        }
      }
      const st = localTrial.state();
      return st?.used || st?.remaining === 0 ? { ok: false, code: 'trial_already_used' } : { ok: true };
    },
  },
  // The last device schedule outcome (keepLocalRemindersFresh), null before
  // the first: Settings → Notifications reads it with the iOS permission.
  lastReminderSchedule() {
    return lastSchedule;
  },
  // Settings → Backup → Erase data on this device (bd med-o7zq.9). Everything
  // here is this origin's own storage — the records, the frontend caches,
  // localStorage (Health anchors, UI state) — so no other origin, and no cloud
  // account on this phone, is touched. Before that the shell drops this vault's
  // pending and delivered reminders and the BYOK host mirror (local.reset):
  // after the clear a failure would leave old reminders ringing over an empty
  // app, with no way back. The page sets none and logs nothing from beginErase
  // on (mayLog). Killed in between, the next start has the records
  // and sets their reminders again. Throws, before anything is reported done,
  // when the phone did not confirm or the records could not be erased.
  // First (bd med-egb3, contract points 3-4 in its topic), while the shell
  // still holds the attest key: our server deletes this device's anonymous
  // install record and trial budget. Best effort, never retried: when that
  // fails the user is asked whether to erase anyway (Cancel keeps
  // everything); only a 204 lets the shell drop the key and trial pass
  // (local.reset {dropAttest: true}) — after a failed delete or an
  // install_unknown (erased silently, Archie's ruling) they stay, so the pass
  // to a bucket that may still be live is never thrown away.
  // Before even that the phone confirms the erase (beginErase, bd med-4kmt.2):
  // one it refuses must not have cost the trial budget. While the question is
  // open nothing is begun: a database lost meanwhile is a loss.
  // Resolves { erased, installRecord } with installRecord 'deleted' |
  // 'unknown' | 'none' (no shell key, nothing sent) | 'failed'.
  // A next try in this page after the shell's part failed does only that part
  // again: the records are gone, the state is none and our server was asked.
  async eraseDevice({ win = globalThis.window } = {}) {
    await stopHealthImport();
    const native = shellNative(win);
    let installRecord = unfinished;
    const resetShell = () => answered(native, 'local.reset', ...(installRecord === 'deleted' ? [{ dropAttest: true }] : []));
    let missing = null; // what the shell's part failed with, once the records go
    if (installRecord !== null) {
      await resetShell().catch((e) => { missing = e; });
    } else {
      let reset = false;
      let keepEverything = () => {};
      try {
        keepEverything = await beginErase();
        installRecord = await eraseInstallRecord(win);
        if (recordDeleted && installRecord === 'unknown') installRecord = 'deleted';
        recordDeleted ||= installRecord === 'deleted';
        if (installRecord === 'failed') {
          keepEverything();
          sendWaiting();
          const anyway = typeof win.safeConfirm === 'function' && await win.safeConfirm(ERASE_RECORD_FAILED_COPY, null, {
            title: 'Erase anyway?', icon: 'trash', confirmLabel: 'Erase anyway', destructive: true,
          });
          if (!anyway) {
            resumeHealthImport();
            return { erased: false, installRecord };
          }
          keepEverything = () => {};
          keepEverything = await beginErase();
        }
        if (native) {
          // The phone's part before the store's: whoever chose Cancel above still
          // has all of it, and what it does not confirm leaves the records here.
          // The log may be gone even then; the next start fills a new one.
          try {
            await eraseLog(native);
            reset = true;
            await resetShell().catch((e) => {
              // "write failed" is its last answer, once all the rest is cleared: only the state (none already,
              // beginErase) or a damaged database set aside is left. So the records go too, which also frees room.
              if (e?.message === 'write failed') missing = e;
              // An old shell without the op: erased as far as it can be.
              else if (!/^unsupported/.test(e?.message ?? e)) throw e;
            });
          } catch (e) {
            // An answer after the limit: the shell did it after all, and the
            // records are here without their reminders and their state.
            const again = () => { recomputeState(); rearmReminders(); };
            e?.late?.then(again, again);
            throw Object.assign(new Error(ERASE_NOT_CONFIRMED_COPY, { cause: e }), { whole: true });
          }
        }
        await clearLocalVault(); // holds the dose writers off itself
      } catch (e) {
        keepEverything();
        sendWaiting(); // to a log that went already: refused, and the next start fills a new one
        resumeHealthImport();
        if (reset) rearmReminders(); // the records stay, so they ring on
        throw e;
      }
    }
    try { win.localStorage.clear(); } catch { /* storage blocked: nothing kept there */ }
    try { win.sessionStorage.clear(); } catch { /* same */ }
    if (missing) {
      // Not erased (bd med-4kmt.22): the next try, or one after a restart, ends it. Until then this page writes
      // nothing into the emptied store: still "erasing", the health import stopped, the store refused.
      unfinished = installRecord;
      refuseLocalStore(ERASE_NOT_FINISHED_COPY); // a save, a restore and an export say the same
      throw Object.assign(new Error(ERASE_NOT_FINISHED_COPY, { cause: missing }), { whole: true });
    }
    win.location.replace('/');
    return { erased: true, installRecord };
  },
};

// The lost-database check (bd med-4kmt.2, local-state.js), before anything
// else in local-boot.js: 'start' | 'lost' | 'unreadable' | 'locked' |
// 'leaving'. Its screen is local-lost.js.
export const checkStore = ({ win, onSlow }) => {
  unfinished = null;
  recordDeleted = false;
  return checkLocalStore(shellNative(win), win, onSlow);
};
// The app's own log of every save (bd med-4kmt.14.3).
export { startLog } from './local-log.js';
export { holdReads, restart };

// What follows a replace of the whole store, before the caller's reload.
async function afterReplace(win) {
  // Stopped before this, the next start does it (ownHealthAnchors).
  resetHealthAnchors(win.localStorage);
  await recomputeState(); // refused: the next start makes up for it
  // Every cached read predates the replace; evicted before the caller's
  // reload, as the cloud importAll does (bd med-sjsa). No tab refresh: the
  // caller reloads (bd med-1qds).
  await evictTags(allRecordTags(), win);
  // One sleep model, no stress (bd med-0xad.4), as the cloud importAll.
  try {
    // ORIGIN_UI: its writes ask the tab for no refetch, which could re-cache
    // after the eviction below (bd med-1qds).
    await createVitalsDomain({ records: localRecordsPort(ORIGIN_UI), now: Date.now, timeZone: 'UTC' }).unifyLegacy();
  } catch (e) {
    console.warn('[local] legacy sleep/stress conversion deferred to the next boot', e);
  }
  // A read cached while the conversion ran is from the unconverted store:
  // evict again, converted or deferred (bd med-1qds).
  await evictTags(allRecordTags(), win);
  await restartOver(); // a write since the replace was refused: the caller's reload would open the store before the restart
}

// The third way out of 'lost', without a file: the app's own log (bd
// med-4kmt.14.5; what can be brought back: local-rebuild.js lostLog). Never
// rejects. Resolves to
//   done    the records are in and the caller reloads; the next start arms the
//           reminders from them (keepLocalRemindersFresh)
//   tried   `auto` only: it ran in this app session already
//   or what lostLog says; then nothing was written.
// A damaged log needs `damagedOk`: the person was told that entries may be
// missing or old.
// `auto`, without a tap, is once per app session: a store that is lost again
// right after must not go round forever. The mark is in sessionStorage, set
// before the run; one that cannot be set counts as set. An app that was stopped
// starts without it, so the screen asks wasRestarted() first (rule B1b): a full
// phone refuses the rebuild and restarts the app.
export { lostLog, wasRestarted };
const REBUILD_TRIED_KEY = 'wg-rebuild-tried';
export async function rebuildLost({ win = globalThis.window, auto = false, damagedOk = false } = {}) {
  const kind = await lostLog({ win });
  if (kind !== 'ready' && !(kind === 'damaged' && damagedOk)) return kind;
  if (auto) {
    try {
      if (win.sessionStorage.getItem(REBUILD_TRIED_KEY)) return 'tried';
      win.sessionStorage.setItem(REBUILD_TRIED_KEY, '1');
    } catch {
      return 'tried';
    }
  }
  const partial = kind === 'damaged';
  const behind = logIsBehind(win) || wasRestarted(); // the second also where local storage took no mark
  const read = await readLostLog({ win, damaged: partial });
  if (typeof read === 'string') {
    // Locked in between: no try. The page reloads after the unlock.
    if (auto && read === 'locked') win.sessionStorage.removeItem(REBUILD_TRIED_KEY);
    return read;
  }
  try {
    await ownHealthAnchors(win.localStorage);
    if (await withMaterializationStopped(() => rebuildFromLog(read.gen, read.rows, { partial, behind, note: partial || behind || hasUserContent(read.rows) }))) await afterReplace(win);
  } catch (e) {
    console.error('[local] rebuild failed', e?.name);
  }
  await restartOver(); // the probe opens the store
  // As in restoreLost: once the records are in, by this page or another one,
  // nothing is an error any more.
  return (await probeLocalRecords([]).catch(() => null))?.restored ? 'done' : 'failed';
}

// The other two, each the person's own choice on that screen. Both reload when
// done and reject, the state still lost, when they could not. Both keep the log.
//
// Restore: the backup file's vault JSON, already decrypted. A file that cannot
// be read rejects before anything is written. Once its records are in, nothing
// is an error any more: the next start sees the replace's own mark and runs,
// even when the shell could not store the state (rule S12).
export async function restoreLost(json, { win = globalThis.window } = {}) {
  try {
    await LOCAL_VAULT.importAll(json, { win, afterLoss: true });
  } catch (e) {
    await restartOver(); // the probe opens the store
    if (!(await probeLocalRecords([]).catch(() => null))?.restored) throw e;
  }
  win.location.reload();
}

// Start new: the shell's part of an erase (local.reset: its reminders, queued
// notification taps and the state, which it sets to none). The store itself is
// not touched: it is empty, or holds what a restore cut short brought back.
// A shell that cannot keep the log yet refuses, and nothing is reset.
// keep: a damaged database the shell set aside stays (bd med-4kmt.22); every
// other local.reset deletes it.
// The Health bookmarks go first: they describe the lost records, and a stop
// after the reset would leave them. The rest of local storage only once the
// shell has answered: after a failed reset its marks still hold.
// Rejected with "no answer" the shell can still do it: `openLater` on the error
// resolves then, to what is left to do here.
export async function startNewAfterLoss({ win = globalThis.window } = {}) {
  const native = shellNative(win);
  const args = { keep: true, ...await resetArgs(native) };
  try { resetHealthAnchors(win.localStorage); } catch { /* storage blocked: nothing kept there */ }
  const open = () => {
    try { win.localStorage.clear(); } catch { /* same */ }
    try { win.sessionStorage.clear(); } catch { /* same */ }
    win.location.replace('/');
  };
  try {
    await answered(native, 'local.reset', args);
  } catch (e) {
    throw e?.late ? Object.assign(e, { openLater: e.late.then(() => open) }) : e;
  }
  open();
}

// `whole` on their errors: settings.js shows them as they are. A phone that
// refuses the first step, before anything is deleted: beginErase's own text.
const ERASE_NOT_CONFIRMED_COPY = "The erase did not finish. Your records are still on this phone, but some of the app's other data may already be gone. Try again.";
const ERASE_NOT_FINISHED_COPY = 'The erase did not finish: some of your data may still be on this phone. If the phone is full, free up some space. Try again.';
export const ERASE_RECORD_FAILED_COPY = 'The anonymous install record on the server could not be deleted (offline, or the app needs an update). Erase this device anyway?';

// eraseDevice's server step (bd med-egb3; server: attest.go eraseInstall):
// 'deleted' (204), 'unknown' (install_unknown: no server record for this key —
// nothing to delete or retry, but the Keychain/backup pass may still name a
// live bucket, e.g. an iOS reinstall whose enroll failed), 'none' (no shell
// attest, or the shell has no key: nothing to delete) or 'failed' (an old
// shell's `invalid path`, offline, 5xx, ERASE_RECORD_MS passed).
// Not `bounded`: a request that outlived a race could still delete after the
// user chose Cancel. The signal stops any further request instead, and the
// one in flight is awaited (the shell bounds each base.post at 30 s), so the
// answer is what the server did. Only a page fetch (an old shell, trial on)
// aborted in flight leaves it unknown: then the record may be gone while the
// key stays, and the next erase answers install_unknown.
const ERASE_RECORD_MS = 45_000;
async function eraseInstallRecord(win) {
  const attest = await attestStatus(win);
  // No attested key: nothing the shell could sign with (assert would answer
  // no_key), so no challenge is fetched — offline, no false failure.
  if (!attest || attest.attested !== true) return 'none';
  const out = await sharedAttestClient(attest.base, win).erase(AbortSignal.timeout(ERASE_RECORD_MS));
  if (out === 'deleted' || out === 'unknown') return out;
  return out === 'no_key' ? 'none' : 'failed';
}

// The base-host routes the shell POSTs for the page (bridge op base.post, bd
// med-ta2n.24 §A: an invite request, feedback, the attest enroll they need,
// and the erase's install-record delete, bd med-egb3). The local CSP never lists our base domain for these; the trial's
// chat/food/voice keep window.fetch under the trial-on CSP. One list, the
// shells' basePostPaths / BASE_POST_PATHS.
export const BASE_POST_PATHS = Object.freeze([
  '/api/attest/challenge',
  '/api/attest/delete',
  '/api/attest/enroll',
  '/api/attest/feedback',
  '/api/invite-requests',
]);
const BASE_POST_HEADERS = ['X-Attest-Key-Id', 'X-Attest-Challenge', 'X-Attest-Assertion'];

// shellPost(native) → a fetch-shaped (url, init) => Response over base.post:
// the path comes from the url (its host is the shell's own, never ours to
// pick), the body string and the X-Attest-* headers go verbatim. An op error
// ("network", "invalid path", …) rejects with a TypeError, as fetch does on a
// network failure; every HTTP status — 429, 404, 5xx — is a Response.
export function shellPost(native) {
  return async (url, init = {}) => {
    // Drop any scheme://host, then the query and fragment.
    const path = String(url).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split(/[?#]/)[0];
    const given = new Headers(init.headers || {});
    const headers = {};
    for (const name of BASE_POST_HEADERS) if (given.has(name)) headers[name] = given.get(name);
    // The op cannot be cancelled once sent; an aborted signal stops it being sent at all, as fetch does.
    if (init.signal && init.signal.aborted) throw new TypeError('aborted');
    let reply;
    try {
      reply = await native.call('base.post', { path, body: typeof init.body === 'string' ? init.body : '', headers });
    } catch (e) {
      throw new TypeError(String((e && e.message) || e));
    }
    const status = reply && reply.status;
    return new Response([204, 205, 304].includes(status) ? null : (reply.body || ''), { status, headers: reply.headers || {} });
  };
}
