// Sealed inbound mailbox — client half of the foundation (bd med-76c.2).
//
// The relay receives Telegram events it cannot apply (it can't write ciphertext
// it can't produce). It seals each one to this account's X25519 inbox public key
// and queues it. This module owns that keypair and the raw mailbox transport;
// the drain that *applies* events lands with the Telegram surface (part 2).
//
// Key placement matters: the private key is an ordinary vault record, so it
// syncs to every device and any unlocked client can drain. It is generated once,
// when a complete copy of the account holds none, and the public half is
// (re)published on every unlock — PUT /api/inbox/key is last-write-wins, and
// republishing the key we just read from the vault is idempotent.
import {
  generateInboxKeypair,
  inboxCryptoSupported,
  inboxPublicFromPrivate,
  openInboxEvent,
  toBase64,
  fromBase64,
} from './crypto.js';
import { recordsPort, flushConfirmed, getSyncStatus, hasCaughtUp, isSyncWedged, pulledThisSession, requestDrain, requestFreshDrain, storeIsAuthority, watchReset } from './sync.js';

const INBOXKEY_RECORD_TYPE = 'inboxkey';
const INBOXKEY_RECORD_ID = 'inboxkey';

// Every mailbox request carries a deadline (bd med-2yl). Without one, a fetch
// that never settles — a phone handing off between networks, a captive portal —
// parks drainInbox's per-account lock for the LIFE OF THE PAGE: the lock is only
// released in a `finally` that the hung await never reaches, so every later poll
// tick and every wake drain silently returns {skipped:true} and "⏳ Queued"
// stays queued until a reload.
//
// This is a stuck-forever guard, not a latency knob — 15s is well past any
// healthy mailbox call, and the poller retries every 5s anyway. `apply` is
// deliberately NOT bounded: the tg_text path runs an OpenAI tool loop that
// legitimately takes tens of seconds.
const INBOX_FETCH_TIMEOUT_MS = 15000;

// Options for one mailbox fetch, or for a relay call an applier waits for (the
// Telegram reply, a photo). The signal rides in the ordinary options object
// the real fetch takes, so an injected test fake is free to ignore it.
export const deadline = (opts = {}) => ({ ...opts, signal: AbortSignal.timeout(INBOX_FETCH_TIMEOUT_MS) });

function findSingleton(all, recordId) {
  return all.find((r) => r.recordId === recordId && !r.deleted) || null;
}

// readInboxKey returns the vault's PKCS#8 private key, or null when this account
// has never generated one.
export async function readInboxKey(ctx, { records: recordsOverride } = {}) {
  const records = recordsOverride || recordsPort(ctx);
  const rec = findSingleton(await records.list(INBOXKEY_RECORD_TYPE), INBOXKEY_RECORD_ID);
  return rec && rec.privateKey ? fromBase64(rec.privateKey) : null;
}

// Whether "no key here" means that the account has none (bd med-rm4d): the last
// pull of this page load reached the end, and nothing in it was unreadable. After
// a server refusal the upload below waits too, so it adds no strike to the
// write-error budget. Null, or how far the clock is ahead and whether a change
// with a mailbox key was unreadable.
async function accountIsHere(ctx) {
  if (!pulledThisSession() || !(await hasCaughtUp())) return null;
  const { integrityErrors, writeError, clockSkewMs, inboxKeyUnread } = await getSyncStatus(ctx);
  return integrityErrors || writeError ? null : { skewMs: clockSkewMs, keyUnread: inboxKeyUnread };
}

// ensureInboxKey generates the account's inbox keypair if the account has none,
// then publishes the public half so the server can start sealing.
//
// A second key is a loss: the server seals to the newest published one, and what
// waits under another cannot be opened any more. So (bd med-rm4d):
//   - nothing is minted or published until the whole account is here. Until then
//     the key is "not known yet": null, and the caller asks again after a sync;
//   - two devices can still mint at once; the later key then wins on both. The
//     stamp is the real time, not the floor of derived rows (docs/cloud-mode.md
//     guard 3): the bodies differ, so on a tie each device would keep its own.
//     Hence the fraction of a millisecond, k/2048 with k from 1 to 2047, which a
//     double of this size holds exactly: no tie with an older build's whole
//     number, and 1 in 2047 between two new keys of the same millisecond;
//     A key that never got uploaded loses to the one in use since;
//   - the key is uploaded and read again BEFORE its public half is published:
//     the upload may have brought another device's key, and a key that only this
//     device holds could be lost with it, and every event sealed to it.
//
// Once a key is published, this page does nothing more until the key changes.
// Returns the PKCS#8 private key; null when it is not known or not uploaded yet,
// or when this browser cannot do X25519. Throws when publishing fails.
let ensuring = Promise.resolve(); // one at a time: an older key must not be published last
export function ensureInboxKey(ctx, opts) {
  const run = ensuring.then(() => ensureKey(ctx, opts));
  ensuring = run.catch(() => {});
  return run;
}

const published = new Map(); // accountId → private key (base64) of the last publish
let saidUnsupported = false;
async function ensureKey(ctx, {
  records: recordsOverride, fetchImpl = fetch,
  account = recordsOverride ? async () => ({ skewMs: 0 }) : accountIsHere,
  flush = recordsOverride ? async () => true : flushConfirmed,
} = {}) {
  if (!(await inboxCryptoSupported())) {
    if (!saidUnsupported) console.warn('[inbox] this browser has no WebCrypto X25519 — inbound Telegram events cannot be received');
    saidUnsupported = true;
    return null;
  }
  const records = recordsOverride || recordsPort(ctx);

  const known = await readInboxKey(ctx, { records });
  if (known && published.get(ctx.accountId) === toBase64(known)) return known;
  // Made before the check, so nothing slow lies between the check and the write.
  const fresh = known ? null : (await generateInboxKeypair()).privateKey;
  const here = await account(ctx);
  if (!here || (fresh && here.keyUnread)) return null;
  if (fresh) { // if absent: another tab may have been quicker
    await records.putIfAbsent(INBOXKEY_RECORD_TYPE, {
      recordId: INBOXKEY_RECORD_ID, clientTs: Date.now() - here.skewMs + (1 + Math.floor(Math.random() * 2047)) / 2048, deleted: false, privateKey: toBase64(fresh),
    });
  }
  if (!(await flush(ctx))) return null;
  const privateKey = await readInboxKey(ctx, { records });
  if (!privateKey) return null; // the store was reset meanwhile

  const res = await fetchImpl('/api/inbox/key', deadline({
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ public_key: toBase64(await inboxPublicFromPrivate(privateKey)) }),
  }));
  if (!res.ok) throw new Error(`could not publish the inbox key (${res.status})`);
  published.set(ctx.accountId, toBase64(privateKey));
  return privateKey;
}

// listInboxEvents returns the pending sealed events, oldest first. Each entry is
// either `{id, event}` (opened into its plaintext object) or `{id, error}` when
// this device cannot open it. `createdAtUnix` comes from the sealed payload —
// never from the clear-text column, which the server could lie about.
//
// An event that fails to open is SURFACED PER EVENT, never silently dropped
// (that would lose a Confirm the user actually tapped) and never thrown out of
// here (bd med-3q8.3). Throwing aborted the whole page: one permanently
// un-openable seal — e.g. sealed to an inbox public key a concurrent device's
// last-write-wins PUT /api/inbox/key superseded — made every later Telegram
// command sit at "⏳ Queued" forever, because the drain died before it ever
// reached the events it COULD apply. The caller leaves an un-openable event
// queued (never acks it), so a device that still holds the matching private key
// can drain it.
export async function listInboxEvents(ctx, privateKey, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl('/api/inbox', deadline());
  if (!res.ok) throw new Error(`could not read the inbox (${res.status})`);
  const { events = [] } = await res.json();

  const out = [];
  for (const e of events) out.push(await openSealed(ctx, privateKey, e));
  return out;
}

async function openSealed(ctx, privateKey, { id, ct }) {
  try {
    const plaintext = await openInboxEvent(privateKey, ctx.accountId, fromBase64(ct));
    return { id, event: JSON.parse(new TextDecoder().decode(plaintext)) };
  } catch (error) {
    return { id, error, ct };
  }
}

// ackInboxEvent deletes one event. Only ever call this once the ops the event
// produced are CONFIRMED flushed (sync.js flushConfirmed) — acking earlier is
// exactly the failure this design exists to prevent: an event marked processed
// that never reached the vault.
export async function ackInboxEvent(id, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`/api/inbox/${id}`, deadline({ method: 'DELETE' }));
  if (!res.ok) throw new Error(`could not ack inbox event ${id} (${res.status})`);
}

// How long the server keeps a claim without a renew: inboxClaimTTL in
// internal/cloudserver/inbox.go. The page stops trusting its claim one request
// deadline earlier.
export const INBOX_CLAIM_TTL_MS = 150000;
export const INBOX_CLAIM_TRUST_MS = INBOX_CLAIM_TTL_MS - INBOX_FETCH_TIMEOUT_MS;

// Random per page load: tells two open pages apart, names no account or device.
const PAGE_HOLDER = crypto.randomUUID();
const CLAIM_STATES = ['mine', 'held', 'abandoned', 'gone'];

// claimInboxEvent claims or renews one free-text message for this page (bd
// med-w6gx.62), so two open pages do not both run it. `closed` says that the run
// is about to save something or to answer. Returns the server's state: 'mine';
// 'held' by another page; 'abandoned' (its page closed it and went away: never
// run it again); 'gone' (acked). 'unsupported' is a server without this route
// (an older version, during a deploy or after a rollback): its 404 or 405 names
// no state. The proxy answers such a 404 too while the server restarts, so it
// counts only when our server is up (/api/version) and then says it again.
// Throws when there is no usable answer.
export async function claimInboxEvent(id, { closed = false, holder = PAGE_HOLDER, fetchImpl = fetch } = {}) {
  for (const last of [false, true]) {
    const res = await fetchImpl(`/api/inbox/${id}/claim`, deadline({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ holder, ...(closed ? { closed } : {}) }),
    }));
    const { state } = (await res.json().catch(() => null)) || {};
    if (CLAIM_STATES.includes(state)) return state;
    const noRoute = res.status === 404 || res.status === 405;
    if (noRoute && last) return 'unsupported';
    if (!noRoute || !(await serverIsUp(fetchImpl))) throw new Error(`could not claim inbox event ${id} (${res.status})`);
  }
}

// Only the version route's own JSON counts, not a page the proxy answers with.
async function serverIsUp(fetchImpl) {
  const res = await fetchImpl('/api/version', deadline({ cache: 'no-store' }));
  const body = res.ok ? await res.json().catch(() => null) : null;
  return !!body && typeof body.build_id === 'string';
}

// Thrown by `apply` for a message another page is working on: drainInbox leaves
// it queued, and with it every later event that may refer to it. `paused`: this
// page failed on it and leaves it to another one, so its poller backs off.
export const INBOX_HELD = 'inbox_held';
export const inboxHeldError = ({ paused = false } = {}) => Object.assign(new Error(paused ? 'this page leaves the message to another one' : 'another page is working on this message'), { code: INBOX_HELD, paused });

// The kinds that don't wait behind a held message: a tap on a dose, measurement
// or workout reminder names its own slot, time or day, an import's records have
// ids of their own, so none refers to an earlier text. A workout closed by both
// a tap and a text moves the plan on once (closeSession in web/domain/workout.js).
// Everything else waits. So does a kind this version does not know. The
// constants live in inbox-apply.js, which imports this file.
const PASSES_HELD = new Set(['intake_slot_action', 'measure_reminder_action', 'workout_session_action', 'vitals_import']);

// One drain at a time per account. Two overlapping drains in the SAME tab would
// both apply every event and race on the ack; across tabs/devices that is fine
// (deletes are idempotent, applies converge) but within a tab it is pure waste.
// deleteUnopenable takes the same place, so it never sees a message that a drain
// is applying, and no older listing overwrites a newer one. Account → a promise
// that settles when the place is free.
const draining = new Map();
function holdMailbox(key) {
  let done;
  draining.set(key, new Promise((resolve) => { done = resolve; }));
  return () => { draining.delete(key); done(); };
}
const mailboxOf = (ctx) => (ctx && ctx.accountId) || ctx;

// Ids of the sealed events this device could not open (med-0tp), as of the last
// listing. Settings reads them so a "Queued" command stuck on a superseded
// device key is visible instead of silent, and repaints on INBOX_UNOPENABLE
// (sent on document, only when they change). A drain that never lists (wedged,
// skipped, no key) leaves them untouched — unknown, not none.
export const INBOX_UNOPENABLE = 'inbox:unopenable';
let unopenableIds = [];
export function getUnopenableIds() {
  return unopenableIds.slice();
}
function noteListing(pending) {
  setUnopenable(pending.filter((p) => p.error).map((p) => p.id));
}
function setUnopenable(ids) {
  if (ids.join() === unopenableIds.join()) return;
  unopenableIds = ids;
  globalThis.document?.dispatchEvent?.(new CustomEvent(INBOX_UNOPENABLE));
}

// deleteUnopenable deletes the given events for good, on the user's word
// (Settings, bd med-rxhu), and returns how many it deleted. It waits for a
// running drain and lists the mailbox again: an event that was handled meanwhile
// is skipped, and so is one this device can open now. The key is read again
// before each delete, because it can arrive at any time. Throws at the first one
// the server does not delete; getUnopenableIds then says what is left.
export async function deleteUnopenable(ctx, ids, { records, fetchImpl = fetch } = {}) {
  const key = mailboxOf(ctx);
  while (draining.has(key)) await draining.get(key);
  const release = holdMailbox(key);
  try {
    const currentKey = async () => {
      const privateKey = await readInboxKey(ctx, { records });
      if (!privateKey) throw new Error('no inbox key on this device yet');
      return privateKey;
    };
    const pending = await listInboxEvents(ctx, await currentKey(), { fetchImpl });
    noteListing(pending);
    let deleted = 0;
    for (const p of pending) {
      if (!p.error || !ids.includes(p.id)) continue;
      if ((await openSealed(ctx, await currentKey(), p)).error) {
        await ackInboxEvent(p.id, { fetchImpl });
        deleted++;
      }
      setUnopenable(unopenableIds.filter((id) => id !== p.id));
    }
    return deleted;
  } finally {
    release();
  }
}

// drainInbox applies every pending event, then acks it. The binding rules
// (docs/cloud-mode.md → "Drain protocol") in the order they appear here:
//
//   4. Apply in sealed-`at_unix` order. The mailbox returns rows in arrival
//      order; `at_unix` is the sealed instant the event actually happened — the
//      relay's clock for a callback-query tap, the message's own Telegram date
//      for an inbound message. Either can differ from arrival order (a retried
//      webhook, an out-of-order queue), so we sort.
//   1. Ack strictly AFTER flush. `apply` writes through the domain layer, then
//      flushConfirmed() must resolve true — meaning the ops reached the sync
//      log — before the event is deleted. A crash anywhere earlier leaves the
//      event queued for the next drain, which is the whole point. So does a
//      "Reset local sync" in between, in any tab: it wipes the pending ops, and
//      a flush with nothing pending says true (bd med-rxhu).
//   2. At-least-once + idempotent. Re-draining an applied event must converge,
//      not duplicate; `apply` is responsible for that (deterministic ids).
//   3. Concurrent drainers are expected. A second drainer deleting an event we
//      already deleted is a no-op, so nothing here locks across devices. The
//      one kind whose apply does not converge, a free-text message, is claimed
//      on the server by its applier (claimInboxEvent). When another page holds
//      it (`held`), the texts, commands and photos behind it wait: they may
//      refer to it ("make that two"), so rule 4 holds for them across devices
//      too. Taps on reminders and imports go on (PASSES_HELD).
//
// One event's failure must not strand the rest: we log it, skip its ack (so it
// is retried next drain) and continue. That holds for an event this device
// cannot even OPEN too (bd med-3q8.3) — it is counted in `unopenable`, left
// queued, and stepped over, never allowed to abort the page. Returns a small
// report for tests/logs.
export async function drainInbox(ctx, { apply, records, fetchImpl = fetch, flush = flushConfirmed, wedged = isSyncWedged, watch = watchReset, caughtUp = records ? async () => true : hasCaughtUp, fresh = records ? async () => true : async () => (await storeIsAuthority()) || requestFreshDrain(ctx) } = {}) {
  const key = mailboxOf(ctx);
  if (draining.has(key)) return { applied: 0, failed: 0, skipped: true };
  const release = holdMailbox(key);
  let failed = 0;
  let stalled = false;
  try {
    // Sync wedged (med-eas.51): flushConfirmed can never resolve true, so no
    // event could ever ack. Skip the fetch entirely — the backlog can be ~160MB
    // and re-fetching it every poll is the self-DoS this guard exists to stop.
    // Derived from the same syncWedged meta, so resetLocalSync un-pauses us.
    if (await wedged(ctx)) return { applied: 0, failed: 0, wedged: true };

    // Before the key is read: a vault wiped after this line ends the drain.
    const wiped = await watch();
    const stopAfterReset = async (id) => {
      if (!(await wiped())) return false;
      failed++;
      stalled = true;
      console.warn('[inbox] local sync was reset during the drain; leaving the rest queued', id);
      return true;
    };
    // A store still being rebuilt may lack the mark of a message that was
    // handled already, and an assistant message would run a second time.
    // Its first pull broke off, and nothing else may start another one: pull here
    // (bd med-rm4d). Still behind is a stall, so the poller backs off.
    if (!(await caughtUp())) {
      await requestDrain(ctx, { wake: true });
      if (!(await caughtUp())) return { applied: 0, failed: 0, stalled: true };
    }

    const privateKey = await readInboxKey(ctx, { records });
    if (!privateKey) return { applied: 0, failed: 0 };

    const pending = await listInboxEvents(ctx, privateKey, { fetchImpl });
    // Before anything is applied: Settings must not offer to delete an event
    // this drain is about to handle.
    noteListing(pending);
    if (pending.length === 0) return { applied: 0, failed: 0 };
    // Only on a mirror a pull started for this drain brought to the tail, like the
    // phone's presses (notification-actions.js): another device may have moved the
    // dose (bd med-gkfu). Not for messages this device cannot open: they stay.
    if (pending.some((p) => !p.error) && !(await fresh())) return { applied: 0, failed: 0, stalled: true };

    // Rule 4. Ties (same second) fall back to arrival order. An un-openable
    // event carries no sealed instant, so it sorts LAST: the events we can
    // actually apply go first and a poison seal never delays them (nor trips the
    // leading-flush-false abort below on their behalf).
    const atUnix = (p) => (p.event ? p.event.at_unix : Number.MAX_SAFE_INTEGER);
    pending.sort((a, b) => (atUnix(a) - atUnix(b)) || (a.id - b.id));

    let applied = 0;
    let unopenable = 0;
    let held = false;
    let waiting = false; // behind a held message
    for (const { id, event, error } of pending) {
      if (error) {
        // Left QUEUED (no ack) — another device may still hold the private key
        // this was sealed to. Counted separately from an apply failure because
        // it is cheap and permanent for THIS device: the poller must not treat
        // it as the bricked-mailbox signal (see startInboxPolling).
        unopenable++;
        failed++;
        console.error('[inbox] could not open event, leaving it queued', id, error);
        continue;
      }
      if (waiting && !PASSES_HELD.has(event?.kind)) continue;
      if (await stopAfterReset(id)) break; // the one before may have run for a minute
      // Paused since the check above, by another tab too: the rest waits (bd med-pzc6).
      if (await wedged(ctx)) { stalled = true; break; }
      try {
        // The event id is passed so appliers can derive a DETERMINISTIC record
        // id from it (drain rule 2): a crash between flush and ack re-applies
        // this event, and the write must overwrite its own row, not add one.
        await apply(event, id);
        // Rule 1: the barrier. `false` means ops are still pending — leave the
        // event queued rather than ack something that may never land.
        const flushed = await flush(ctx);
        if (await stopAfterReset(id)) break;
        if (!flushed) {
          failed++;
          console.warn('[inbox] ops not confirmed flushed; leaving event queued', id);
          // A LEADING flush-false (nothing acked yet this drain) means sync
          // can't confirm anything — almost always a wedge just forming. Abort
          // the whole drain instead of apply+fail every remaining event, and
          // signal the poller to back off (med-eas.51). Once we've made
          // progress, a later flush-false is just that event's ops still
          // settling, so keep the existing leave-queued-and-continue behaviour.
          if (applied === 0) { stalled = true; break; }
          continue;
        }
        await ackInboxEvent(id, { fetchImpl });
        applied++;
      } catch (e) {
        // Held is not a failure: the next 5s poll looks again. A message this
        // page itself failed on counts as a stall, with the backoff.
        if (e && e.code === INBOX_HELD) {
          if (e.paused) stalled = true; else held = true;
          waiting = true;
          continue;
        }
        failed++;
        console.error('[inbox] event failed, leaving it queued', id, e);
      }
    }
    // `unopenable`/`stalled`/`held` only appear when they happened — the report
    // is read by the poller's backoff gate and asserted verbatim by its tests.
    const report = { applied, failed };
    if (unopenable) report.unopenable = unopenable;
    if (stalled) report.stalled = true;
    if (held) report.held = true;
    return report;
  } finally {
    release();
  }
}

// How often a tab checks the mailbox — visible or hidden (med-d15). The relay
// answers a Telegram command with "⏳ Queued" and only an unlocked client can
// turn that into "✅ Recorded", so this interval is the latency the user
// actually feels — and while they are typing in Telegram, this tab is by
// definition hidden. A hidden tab that skipped the timer was a permanently
// silent mailbox until the user looked at the app.
//
// The cost of keeping it running in the background is small because we do not
// pay this interval there: browsers clamp timers in a backgrounded tab to
// roughly one fire per minute on their own, so a backgrounded tab is about one
// empty GET /api/inbox per minute, not one per 5s.
//
// This is the FALLBACK, not the only signal: the server fans every append out
// as a content-free SSE wake the instant it seals an event, which
// startInboxEventStream (below) turns into an immediate drain (bd med-j0tc) —
// no permission or subscription prerequisite — and a Web Push inbox-wake covers
// tabs with no live stream (bd med-5fo). The poll still matters for when the
// stream is down, and GET /api/inbox on an empty mailbox is one indexed lookup
// returning `{"events":[]}`.
const INBOX_POLL_MS = 5000;

// Backoff ceiling for a wedged/stalled mailbox (med-eas.51). Consecutive
// no-progress drains skip an exponentially growing number of scheduled ticks so
// a bricked account stops hammering GET /api/inbox every 5s; capped so recovery
// (a reset that un-wedges) is still noticed within ~a minute at the 5s interval.
const MAX_INBOX_BACKOFF_TICKS = 12;

// startInboxPolling drains the mailbox on a timer, and immediately whenever the
// tab becomes visible again. It is the fallback under the SSE wake
// (startInboxEventStream): without it a Confirm tapped in Telegram sits
// unapplied whenever the stream is down, until the next full page load.
//
// Hidden tabs DO poll (med-d15). Skipping them looked like battery thrift but
// was the bug: the user is in Telegram exactly when this tab is hidden, so the
// mailbox was silent for the whole time it mattered and the ✅ only ever landed
// the instant they switched back. Browsers already throttle background timers to
// roughly one fire per minute, so the real cost is one empty GET /api/inbox per
// minute per backgrounded tab.
//
// The visibilitychange tick below stays: it is the instant-on-focus path and it
// deliberately bypasses the backoff gate. Returns a stop() for tests and
// teardown.
export function startInboxPolling(ctx, {
  apply,
  intervalMs = INBOX_POLL_MS,
  doc = typeof document === 'undefined' ? null : document,
  onApplied = () => {},
  // `drain` defaults to the real drainInbox; tests inject a deterministic fake so
  // the backoff-gate assertions don't race real WebCrypto event-opening against
  // fake timers (that async slop leaks logs across tests and skews GET counts).
  drain = drainInbox,
  ...drainOpts
} = {}) {
  let stopped = false;
  // Backoff state (med-eas.51): after consecutive no-progress drains (wedged or
  // stalled), skip `skipTicks` scheduled fires so a bricked account stops
  // re-fetching the backlog every interval. A manual visibility trigger bypasses
  // the gate once — the user opened the tab expecting fresh data.
  let noProgress = 0;
  let skipTicks = 0;

  const tick = async ({ force = false } = {}) => {
    if (stopped || !apply) return;
    // drainInbox already no-ops when another drain is in flight for this
    // account, so a slow drain cannot pile up behind the timer.
    if (!force && skipTicks > 0) { skipTicks--; return; }
    try {
      const result = await drain(ctx, { apply, ...drainOpts });
      if (!result || result.skipped) {
        // Another drain held the lock — leave the backoff window untouched.
      } else if (result.applied > 0) {
        noProgress = 0;
        skipTicks = 0;
        // Awaited (bd med-9y9): onApplied is the reminder-horizon recompute,
        // and a floating promise here left the drain and the recompute
        // unordered — the tab could be frozen between them. Its own rejection
        // is swallowed rather than falling into the catch below: the drain DID
        // make progress, so a failed recompute must not arm the poll backoff.
        await Promise.resolve(onApplied(result)).catch((e) => console.error('[inbox] onApplied failed', e));
      } else if (result.wedged || result.stalled || result.failed > (result.unopenable || 0)) {
        // No progress this tick: wedged, a leading flush-false stall, or every
        // event failed to APPLY (a poison event that throws in apply). Back off
        // on ANY such no-progress drain, not just the flush-false one — the byte
        // cap already bounds each fetch, but a poison event that never applies
        // would otherwise re-fetch its chunk every interval (med-eas.51).
        noProgress++;
        skipTicks = Math.min(2 ** noProgress, MAX_INBOX_BACKOFF_TICKS);
      } else {
        // Healthy idle: empty mailbox, no key, a message another page is working
        // on (it frees up within minutes) — or a mailbox holding nothing but
        // seals THIS device can never open (a superseded inbox key). Those are
        // deliberately not the bricked-mailbox signal (bd med-3q8.3): they are
        // skipped client-side after a fetch the byte cap already bounds, so they
        // cost exactly what an empty poll costs, and throttling on them left the
        // NEXT real command sitting at "⏳ Queued" for up to a minute. Drop any
        // backoff so a fresh event is picked up at the normal interval.
        noProgress = 0;
        skipTicks = 0;
      }
    } catch (e) {
      // A thrown drain (poison event that fails to decrypt, or a network error)
      // is also no-progress — back off rather than retry at full cadence.
      console.error('[inbox] poll drain failed', e);
      noProgress++;
      skipTicks = Math.min(2 ** noProgress, MAX_INBOX_BACKOFF_TICKS);
    }
  };

  const timer = setInterval(tick, intervalMs);
  const onVisible = () => { if (doc.visibilityState === 'visible') tick({ force: true }); };
  if (doc) doc.addEventListener('visibilitychange', onVisible);

  return function stop() {
    stopped = true;
    clearInterval(timer);
    if (doc) doc.removeEventListener('visibilitychange', onVisible);
  };
}

// startInboxEventStream subscribes this tab to the server's content-free SSE
// wake (GET /api/inbox/events, bd med-j0tc): after sealAndQueue's durable
// append the server fans an `inbox-ready` nudge to every open unlocked tab, so
// a queued event drains within ~1s instead of at the poller's next tick —
// throttled to ~1/min in a hidden tab, frozen outright in a discarded one — and
// with no notification-permission/subscription prerequisite like the Web Push
// wake (bd med-5fo).
//
// The stream carries no content and no event ids (zero-knowledge unchanged);
// every wake drains through the same per-account lock as the poller, so an
// overlapping poll tick is a no-op. The 5s poll stays as the fallback: when the
// stream errors it reconnects with exponential backoff (1s doubling to 30s,
// ±50% jitter so tabs never reconnect in lockstep after a restart),
// and a tab that cannot stream at all still polls. Returns a stop() for tests
// and teardown; navigating away (including to /unlock on logout) ends the
// stream server-side via the dropped request.
export function startInboxEventStream(ctx, {
  apply,
  // `drain` defaults to the real drainInbox; tests inject a deterministic fake
  // (same seam as startInboxPolling).
  drain = drainInbox,
  EventSourceImpl = typeof EventSource === 'undefined' ? null : EventSource,
  baseDelayMs = 1000,
  maxDelayMs = 30000,
  // `random` defaults to Math.random; tests inject a fixed value so the
  // jittered delays below are deterministic.
  random = Math.random,
  onApplied = () => {},
  // bd med-eas.9: the same stream carries a content-free `sync-ready` after any
  // oplog/snapshot write on the account (another device's — or this tab's own,
  // an echo that costs one empty GET). cloud-boot wires it to sync.js
  // requestDrain, which shares the single-slot drain guard.
  onSyncReady = () => {},
  ...drainOpts
} = {}) {
  let stopped = false;
  let source = null;
  let retryTimer = null;
  let delayMs = baseDelayMs;

  const close = () => {
    if (source) {
      source.close();
      source = null;
    }
  };

  const drainNow = async () => {
    if (stopped || !apply) return;
    try {
      const result = await drain(ctx, { apply, ...drainOpts });
      // Same hook as the poller: the reminder-horizon recompute, awaited so a
      // drain and its recompute can't straddle a tab freeze (bd med-9y9). A
      // failed recompute is not a failed drain — it must not affect cadence.
      if (result && result.applied > 0) {
        await Promise.resolve(onApplied(result)).catch((e) => console.error('[inbox] onApplied failed', e));
      }
    } catch (e) {
      console.error('[inbox] event-stream drain failed', e);
    }
  };

  const syncNow = () => {
    if (stopped) return;
    try {
      // Fire-and-forget: requestDrain coalesces and swallows its own failures.
      Promise.resolve(onSyncReady()).catch((e) => console.error('[inbox] sync wake failed', e));
    } catch (e) {
      console.error('[inbox] sync wake failed', e);
    }
  };

  const connect = () => {
    if (stopped || !EventSourceImpl) return;
    const es = new EventSourceImpl('/api/inbox/events');
    source = es;
    es.addEventListener('open', () => {
      delayMs = baseDelayMs; // a healthy connect resets the backoff
      // Drain immediately after subscribing: an event may have been appended
      // (and fanned out) between our last poll and this subscribe — without
      // this the wake for it is already gone and we'd wait for the next one.
      drainNow();
      // Same reason for the oplog: a reconnect (e.g. after a deploy) may have
      // missed sync wakes, so pull whatever landed meanwhile.
      syncNow();
    });
    es.addEventListener('inbox-ready', () => {
      drainNow();
    });
    es.addEventListener('sync-ready', () => {
      syncNow();
    });
    es.addEventListener('error', () => {
      // Manual reconnect with backoff: close first so the native
      // auto-reconnect doesn't stack a second stream under ours. The delay is
      // jittered ±50% around the backoff step — without it every tab errors at
      // the same instant on a restart and reconnects (and drains) in lockstep.
      if (source === es) source = null;
      es.close();
      if (stopped) return;
      const wait = Math.round(delayMs * (0.5 + random()));
      delayMs = Math.min(delayMs * 2, maxDelayMs);
      retryTimer = setTimeout(connect, wait);
    });
  };

  connect();

  return function stop() {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    close();
  };
}
