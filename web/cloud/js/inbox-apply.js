// Applies sealed inbound Telegram events through the normal JS domain layer
// (bd med-76c.2, part 2). The relay could not apply these itself — it cannot
// write ciphertext it cannot produce — so it sealed the user's intent and an
// unlocked client replays it here.
//
// Two event kinds:
//
//   intake_slot_action — a Confirm/Snooze tap. Its callback_data is slot-scoped
//     ("s:<slotUnix>"), because a cloud dose reminder bundles every medication
//     due at one instant into a single message (web/domain/reminders.js groups
//     targets bySlot). So "Confirm" means "I took the meds due at 08:00", and
//     expanding the slot to its intakes happens HERE, on an unlocked client
//     that can actually see which meds those are.
//
//   tg_command — the RAW text of a data command (/bp 120 80), sealed unparsed
//     because the relay is forbidden from understanding it (bd med-eas.29.2).
//     Parsing happens here via web/domain/tgcommand.js, and the write goes
//     through the same domain modules the UI calls. Once the write is in the
//     vault we ask the relay to edit its "⏳ Queued" placeholder into a
//     confirmation WE composed — the relay forwards that string verbatim, the
//     same contract it already has for outbound reminder text.
import { EARLY_DOSE, EARLY_QUESTION, PLANNED_MEDICINE, createIntakeDomain, doseSlot, dosesAtInstant, earlyDoseQuestion, earlyDoseText, isMarked, namedDoses } from '../../domain/medintake.js';
import { localDateTimeParts } from '../../domain/medschedule.js';
import { isUndoneManual, loadLineage, settledInLineage } from '../../domain/lineage.js';
import { createBPDomain } from '../../domain/bp.js';
import { createWeightDomain } from '../../domain/weight.js';
import { createNotesDomain } from '../../domain/notes.js';
import { createRemindersDomain, doseRefireText, lastMeasureSlotMs } from '../../domain/reminders.js';
import { createSettingsDomain } from '../../domain/settings.js';
import { createFoodDomain } from '../../domain/food.js';
import { createFoodAIDomain } from '../../domain/foodai.js';
import { createActivityAIDomain } from '../../domain/activityai.js';
import { createVitalsDomain } from '../../domain/vitals.js';
import { createWorkoutDomain } from '../../domain/workout.js';
import { parseCommand } from '../../domain/tgcommand.js';
import { createAIClient } from './aiclient.js';
import { createFoodDbClient } from './fooddb.js';
import { createApiRouter, DRY_RUN_REFUSED } from './apishim.js';
import { materializing } from './materialize-gate.js';
import { cancelMedRefire, rearmMedRefire } from './reminders.js';
import { CATALOG, createDispatcher } from './mcp-responder.js';
import { createTGAgent } from './tg-agent.js';
import { claimInboxEvent, deadline, inboxHeldError, INBOX_CLAIM_TRUST_MS, INBOX_CLAIM_TTL_MS, INBOX_HELD, listInboxEvents, readInboxKey } from './inbox.js';
import { recordsPort, ORIGIN_EXTERNAL, deviceValues, flushConfirmed, watchReset } from './sync.js';

export const INTAKE_SLOT_ACTION = 'intake_slot_action';
export const TG_COMMAND = 'tg_command';
export const TG_PHOTO = 'tg_photo';
export const TG_TEXT = 'tg_text';
export const VITALS_IMPORT = 'vitals_import';
export const WORKOUT_SESSION_ACTION = 'workout_session_action';
export const MEASURE_REMINDER_ACTION = 'measure_reminder_action';

// A once-marker per free-text event. Unlike /bp or /food, the agent's tool
// writes get fresh (non-deterministic) record ids, so a re-drain — the barrier
// re-runs apply() whenever the ops flush failed (offline, quota, seq clash) —
// would double-write AND re-bill the provider. A deterministic marker written
// before the agent runs makes that re-drain skip instead. ponytail: markers
// accumulate one per message; add a sweep only if that ever matters.
const TG_AGENT_MARKER_TYPE = 'tgagentrun';

// A marker without a reply younger than this may belong to a run still going in
// another tab of this device (drain rule 3 allows concurrent drainers), so the
// event stays queued instead of being retried under it (bd med-ramv).
const TG_AGENT_LEASE_MS = 2 * 60 * 1000;

// The free-text run in flight on this page — drains are serial per page, so
// one slot is enough. The agent router's records port reads it to flag the
// marker `wrote` before the first tool write (see createInboxRouter), and the
// agent's onEvent collects the run's write calls on it (noteTGEvent).
let currentTGRun = null;

// A single user-scoped freeform note the free-text agent reads into its prompt
// and appends durable phrasing mappings to (bd med-vcv.3). Singleton vault
// record, same shape as reminderdeliverypref. Cap on char count (not bytes) to
// stay browser-global-free — no TextEncoder/Buffer; oldest whole lines drop
// first. ponytail: bounded text note, no compaction/embeddings — revisit only
// if 4096 chars ever proves too tight.
const TG_PREFS_TYPE = 'tgprefs';
const TG_PREFS_RECORD_ID = 'tgprefs';
const TG_PREFS_MAX_CHARS = 4096;

async function readTGPrefs(records) {
  const all = await records.list(TG_PREFS_TYPE);
  const rec = all.find((r) => r.recordId === TG_PREFS_RECORD_ID && !r.deleted);
  return (rec && rec.note) || '';
}

async function appendTGPref(records, line, now) {
  const clean = String(line || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return;
  const prev = await readTGPrefs(records);
  if (prev.split('\n').includes(clean)) return; // also a message run again by another page (bd med-w6gx.62)
  let note = prev ? `${prev}\n${clean}` : clean;
  // Drop WHOLE oldest lines from the front until under the cap.
  while (note.length > TG_PREFS_MAX_CHARS) {
    const nl = note.indexOf('\n');
    if (nl < 0) { note = note.slice(note.length - TG_PREFS_MAX_CHARS); break; }
    note = note.slice(nl + 1);
  }
  await records.put(TG_PREFS_TYPE, { recordId: TG_PREFS_RECORD_ID, clientTs: now(), deleted: false, note });
}

// makeTGPrefsPort is the `prefs` port createTGAgent consumes: get() reads the
// note into the prompt, append(line) records a durable phrasing mapping. One
// factory so the applier and its integration test share the real vault boundary.
export function makeTGPrefsPort(records, now) {
  return {
    get: () => readTGPrefs(records),
    append: (line) => appendTGPref(records, line, now),
  };
}

// A rolling conversation window for the free-text agent (bd med-48x). Each
// Telegram message is its own sealed event drained by applyTGText, so without a
// durable transcript the agent is amnesiac — "and last week?" refers to nothing.
// Singleton vault record, same shape as tgprefs: one row holding the last few
// turns, pruned by count and age on read (tabs sit idle for hours) AND on write.
// The prompt gets no turn sent after its message: not "the past hour" (med-alco).
//
// Only the FINAL plain-text (user, assistant) pair is stored, never the
// tool-call rounds: an assistant message carrying tool_calls must be immediately
// followed by its matching role:'tool' replies or the provider 400s the request.
const TG_CHAT_TYPE = 'tgchat';
const TG_CHAT_RECORD_ID = 'tgchat';
const TG_CHAT_MAX_TURNS = 5;
const TG_CHAT_MAX_AGE_MS = 60 * 60 * 1000;

// Sorted by ts rather than by append order: each turn is aged by its message's
// OWN send time, so a backlog drain can append a turn older than one already
// stored. Without the sort that turn reads last in the prompt and the count
// prune would drop the wrong end.
function pruneTurns(turns, nowMs) {
  return turns
    .filter((t) => t && typeof t.ts === 'number' && t.ts >= nowMs - TG_CHAT_MAX_AGE_MS)
    .sort((a, b) => a.ts - b.ts)
    .slice(-TG_CHAT_MAX_TURNS);
}

async function readTGChat(records, atMs, upToMs = atMs) {
  const all = await records.list(TG_CHAT_TYPE);
  const rec = all.find((r) => r.recordId === TG_CHAT_RECORD_ID && !r.deleted);
  return pruneTurns(((rec && Array.isArray(rec.turns)) ? rec.turns : []).filter((t) => t?.ts <= upToMs), atMs);
}

async function appendTGChatTurn(records, user, assistant, atMs) {
  const turns = pruneTurns([...await readTGChat(records, atMs, Infinity), { ts: atMs, user: String(user || ''), assistant: String(assistant || '') }], atMs);
  await records.put(TG_CHAT_TYPE, { recordId: TG_CHAT_RECORD_ID, clientTs: atMs, deleted: false, turns });
}

// makeTGHistoryPort is the `history` port createTGAgent consumes: get(atMs)
// returns the surviving turns oldest-first for the prompt, append(user,
// assistant, atMs) records one completed exchange. atMs is the SENT time of the
// message being handled (the drain clock only stands in when a caller has none),
// so a backlog drain ages each turn by when it was written, not by when the tab
// happened to open.
export function makeTGHistoryPort(records, now) {
  return {
    get: (atMs) => readTGChat(records, atMs || now()),
    append: (user, assistant, atMs) => appendTGChatTurn(records, user, assistant, atMs || now()),
  };
}

// Telegram's editMessageText caps at 4096; the relay's EditReply rejects >1000
// runes (and empty). Keep a margin so an agent answer never trips it.
const MAX_REPLY_RUNES = 900;

function truncateRunes(s, n) {
  const runes = [...s];
  if (runes.length <= n) return s;
  return `${runes.slice(0, n - 1).join('')}…`;
}

const INTAKE_RECORD_TYPE = 'intake';


// Mirrors DEFAULT_SNOOZE_MINUTES in web/domain/medintake.js (and the server's
// own default). Not imported because that module does not export it.
const DEFAULT_SNOOZE_MINUTES = 10;

function defaultTimeZone() {
  return (typeof Intl !== 'undefined' && Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
}

// A re-drained event finds its intakes already TAKEN, and the domain's confirm()
// throws rather than double-decrement inventory. That throw is the idempotency
// guard doing its job, not a failure — swallow it so the event still gets acked,
// but only when the dose really IS settled (TAKEN/SKIPPED) at that id (bd
// med-944k): a not_pending on a dose still open is a bug, and swallowing it is
// how a tap used to vanish. Anything else propagates and leaves the event
// queued for the next drain.
//
// Keyed on the domain's structured `code`, not its message text.
async function isAlreadyApplied(err, intake, intakeId) {
  if (!err || err.code !== 'not_pending') return false;
  const row = await intake.getIntake(intakeId);
  return !!row && (row.status === 'TAKEN' || row.status === 'SKIPPED');
}

// The domain refused a tap older than the dose's last explicit action (bd
// med-944k): the reminder is out of date, never silently dropped.
function isStaleCallback(err) {
  return !!err && err.code === 'stale_callback';
}

// The receipt for a tap that names a dose the vault no longer has at that
// instant (bd med-wi09.4): a tz change or schedule edit moved it, or the med is
// gone. Nothing is guessed — the app shows the timeline at that med (MT6). A
// Confirm says NO_MATCH_TEXT instead (bd med-0499); this one is a Snooze's.
export const OUT_OF_DATE_TEXT = 'This reminder is out of date — open the app to log it.';

// A Confirm's words for the same, and for a dose that was moved and is already
// settled at its other time (bd med-0499, approved by Miles): never "log it",
// which could get a dose logged twice.
const NO_MATCH_TEXT = 'This reminder no longer matches your schedule. Check your log in the app.';
const SETTLED_ELSEWHERE_TEXT = 'ℹ️ Nothing added: this dose is already marked in the app.';
const ALL_MARKED_TEXT = 'ℹ️ Nothing added. These doses are already marked in the app.';
// Generic verbosity, several doses with different results: no counts.
const REST_MARKED_TEXT = 'ℹ️ The rest was already marked in the app.';
const SOME_MARKED_TEXT = 'ℹ️ Some doses were already marked in the app.';
const REST_NO_MATCH_TEXT = `⚠️ The rest was not recorded. ${NO_MATCH_TEXT}`;

// The receipt lines for a Confirm tap's settled doses (bd med-944k). A tap that
// records nothing must say so on the message — the relay's static "⏳ Not
// recorded yet" is otherwise left standing for good. Only a dose already TAKEN reads as done; one marked skipped in the
// app says why it was not recorded; anything else still open after the tap
// (no write landed) is plainly "not recorded", and so is a tap older than the
// dose's last in-app action, saying why. Generic verbosity carries no counts.
// elsewhere: moved and settled there; noMatch: no longer in the schedule.
function intakeReceiptLines({ confirmed, already, skipped, stale, notRecorded, elsewhere, noMatch }, verbosity) {
  const generic = verbosity === 'generic';
  const meds = (n) => `${n} medication${n === 1 ? '' : 's'}`;
  const marked = already + elsewhere;
  const refusedInApp = skipped || stale;
  const refused = refusedInApp || notRecorded || noMatch;
  if (generic && confirmed && refused) {
    // One line, never "Recorded." above a warning.
    return [`⚠️ Only part of your response was recorded.${noMatch ? ' Your schedule has changed.' : ''}${refusedInApp ? ' Some doses were skipped or changed in the app.' : ''} Check your log in the app.`];
  }
  const lines = [];
  if (confirmed) lines.push(confirmationText({ kind: 'intake' }, { confirmed }, verbosity));
  if (elsewhere && !confirmed && !refused) {
    lines.push(marked === 1 ? SETTLED_ELSEWHERE_TEXT : ALL_MARKED_TEXT);
  } else if (!generic) {
    if (already) lines.push(`✅ Already taken: ${meds(already)}.`);
    if (elsewhere) lines.push(`ℹ️ ${meds(elsewhere)} ${elsewhere === 1 ? 'was' : 'were'} already marked in the app.`);
  } else if (marked) {
    if (confirmed) lines.push(REST_MARKED_TEXT);
    else lines.push(refused ? SOME_MARKED_TEXT : '✅ Already recorded.');
    if (noMatch && !refusedInApp && !notRecorded) return [...lines, REST_NO_MATCH_TEXT];
  }
  if (skipped) lines.push(generic ? '⚠️ Not recorded: marked skipped in the app.' : `⚠️ Not recorded: ${meds(skipped)} marked skipped in the app.`);
  if (stale) lines.push(generic ? '⚠️ Not recorded: changed in the app after this tap.' : `⚠️ Not recorded: ${meds(stale)} changed in the app after this tap.`);
  if (notRecorded) lines.push('⚠️ Not recorded — open the app to mark it taken.');
  if (noMatch) lines.push(`⚠️ ${lines.length && !generic ? `${meds(noMatch)} not recorded.` : 'Not recorded.'} ${NO_MATCH_TEXT}`);
  return lines;
}

// applyIntakeSlotAction confirms (or snoozes) the meds a slot reminder named.
//
// Identity rides on the EVENT (med-kbpf): the relay stores the medication ids
// the client uploaded with the reminder row and seals them into the tap, so this
// no longer reconstructs "which meds did that message name" from a vault
// side-table (the deleted `slotmeds` records — every reconstruction failure used
// to mean 6h of hourly nags for doses already taken).
//
// Per named med it resolves the dose EXACTLY (bd med-wi09.4): the stored row
// with the `intake-<medId>-<slotUnix>` id, else the projection's dose of that
// med at that very second (the regenerated/forecast dose with no row yet, or a
// stored row under another id — legacy/imported). Never a
// neighbouring dose: there is no band fallback. A tombstoned slot id is the
// user's deletion, so the tap is a silent no-op for that med. A med that
// resolves to nothing gets nothing applied: the reminder message becomes "out
// of date" and onOutOfDate queues the app's MT6 landing (that med, the
// reminder's own time, nothing preselected, nothing logged).
//
// atUnix is the SERVER's timestamp for the tap, so a Confirm tapped at 09:00
// records taken_at 09:00 even when the app first opens at noon — the backdating
// rule (docs/cloud-mode.md → drain protocol, rule 4).
//
// rearmRefire is injected by createInboxApplier (the only production caller),
// which passes the real rearmMedRefire. It defaults to a no-op rather than to
// rearmMedRefire so a direct call — every test in this module's suite — never
// reaches for an ambient fetch. There is no cancel here any more: the relay
// cancels the chain the instant the Confirm is tapped, and this only puts ONE
// re-fire back when a named dose is somehow still due afterwards.
//
// A Snooze lasts event.snooze_minutes when it is an integer 1-720 (a phone
// notification's "Snooze 30 min", bd med-inf4.5), else the default; Telegram
// sends none. Resolves { taken: [{ occId, medId, name }] }: the doses THIS call
// confirmed (the phone's receipt and its Undo), empty when it wrote none. A
// throw after some confirms carries them as e.taken: those writes stand, and a
// retry, finding them settled, never lists them again. wrote (bd med-inf4.11)
// counts this call's dose writes, confirms and snoozes, carried as e.wrote on
// a throw too: a replay that wrote nothing is 0. notLogged (bd med-3p2h.4):
// [{ medId, reason }], the named doses a confirm did NOT log: 'unresolved' (no
// such dose any more), 'stale' (a newer action in the app won) or 'open'. A
// tombstoned, already taken or skipped dose is not listed (also when it was
// moved and settled at its other time), nor any snooze. A throw carries none: the retry settles every dose again.
export async function applyIntakeSlotAction(event, opts) {
  const taken = [];
  const notLogged = [];
  const count = { wrote: 0 };
  try {
    await applySlot(event, opts, taken, count, notLogged);
    return { taken, wrote: count.wrote, notLogged };
  } catch (e) {
    if (e && typeof e === 'object') {
      if (taken.length) e.taken = taken;
      if (count.wrote) e.wrote = count.wrote;
    }
    throw e;
  }
}

async function applySlot(event, { intake, records, now = Date.now, verbosity = 'detailed', delivery = 'telegram', editReply = editTelegramReply, rearmRefire = () => {}, cancelRefire = () => {}, onOutOfDate = () => {} }, taken, count, notLogged) {
  const snoozeMinutes = Number.isInteger(event.snooze_minutes) && event.snooze_minutes >= 1 && event.snooze_minutes <= 720
    ? event.snooze_minutes : DEFAULT_SNOOZE_MINUTES;
  const slotUnix = event.slot_unix;
  const slotMs = slotUnix * 1000;
  const atMs = event.at_unix * 1000;
  // confirm() backdates taken_at to atMs deterministically, so this instant is
  // stable across an at-least-once redelivery of the same tap — the receipt
  // recount below relies on it.
  const atIso = new Date(atMs).toISOString();

  // Compared as strings throughout: the relay round-trips the ids through a
  // decimal column, so a numeric recordId comes back as a number while an
  // imported vault could hold it as a string. One normalisation, no coercion.
  const named = (Array.isArray(event.medication_ids) ? event.medication_ids : [])
    .filter((id) => id !== null && id !== undefined && id !== '');

  // medId → the dose this slot names: the row the domain's own resolver
  // (intake.getIntake, the lookup confirm()/snooze() act through) returns for
  // the stored row with the exact slot id ('gone' when it is tombstoned), else
  // for the projection's dose of that med at this very second, else null.
  // Nothing stores a PENDING prediction (bd med-wi09.12), so the dose usually
  // has no row yet and getIntake hands back a virtual open row: confirm()/
  // snooze() write the evidence at that exact occId. The +999 covers a tz-plan
  // step that keeps its anchor's milliseconds (the occId floors).
  // dosesAtInstant reads lineage-safe (a cancelled dose never stands in for
  // its replacement) and narrows to the instant. Asking getIntake (bd
  // med-944k) keeps ONE verdict on "actionable": an id confirm() could not
  // resolve is unresolved here (out of date), never a swallowed not_pending,
  // and a stored PENDING prediction the projection no longer lists is null.
  // nameOf: medId → the projection's med name at this instant, from the last
  // resolveNamed read — the re-armed re-fire's text (bd med-lmd6).
  const nameOf = new Map();
  const rawIntakes = () => (records.listRaw ? records.listRaw(INTAKE_RECORD_TYPE) : records.list(INTAKE_RECORD_TYPE));
  const resolveNamed = async () => {
    const raw = await rawIntakes();
    const rows = await dosesAtInstant(intake, slotMs);
    for (const r of rows) if (r.name) nameOf.set(String(r.medId), r.name);
    const out = new Map();
    for (const medId of named) {
      const exactId = `intake-${medId}-${slotUnix}`;
      const stored = raw.find((i) => String(i.recordId) === exactId);
      if (stored && stored.deleted) { out.set(medId, 'gone'); continue; }
      const row = stored ? null : rows.find((r) => String(r.occId) === exactId)
        || rows.find((r) => String(r.medId) === String(medId));
      const id = stored ? exactId : row && String(row.occId);
      out.set(medId, (id && await intake.getIntake(id)) || null);
    }
    return out;
  };
  const isPending = (dose) => !!dose && dose !== 'gone' && dose.status === 'PENDING';
  // A Confirm acts on any open dose — UNTAKEN after an undo too (bd
  // med-944k); confirm() itself refuses a tap older than the undo. Snooze keeps
  // to PENDING as before.
  const isOpen = (dose) => isPending(dose) || (!!dose && dose !== 'gone' && dose.status === 'UNTAKEN');
  const actionable = event.action === 'confirm' ? isOpen : isPending;

  // Read through the replace gate, so a tap during a store replace fails and
  // stays queued.
  const before = await materializing(() => resolveNamed());

  // No identity: a tap an older relay queued without the medications of its
  // reminder. The relay answers such a tap itself now and queues nothing (bd
  // med-w6gx.61), so only an event from before that gets here. Apply NOTHING
  // rather than guess a band-wide set — the tap already stopped the nagging
  // server-side, so the cost is "confirm it in the app", not six overnight
  // nags. Still answer the message so the user is not left looking at a
  // "not recorded yet" that never changes.
  if (!named.length) {
    console.warn('[inbox] intake slot tap carries no medication identity, nothing applied', slotUnix);
    try {
      await editReply(event.message_id, confirmationText({ kind: 'intake' }, { confirmed: 0 }, verbosity));
    } catch (e) {
      console.warn('[inbox] could not update the Telegram reply', e);
    }
    return;
  }

  let unresolved = named.filter((medId) => before.get(medId) === null);

  const stale = new Set();
  let applied = 0;
  for (const medId of named) {
    const dose = before.get(medId);
    if (!actionable(dose)) continue;
    try {
      if (event.action === 'confirm') {
        // The reminder callback: confirm-or-create at the exact occId, rev
        // seen+1, only when the tap is newer than the dose's last explicit
        // action (else stale_callback → out of date below).
        await intake.confirm(dose.recordId, atMs);
        taken.push({ occId: String(dose.recordId), medId: String(medId), name: nameOf.get(String(medId)) || null });
      } else {
        // Snooze from the TAP, not from the drain. If that window already
        // elapsed while the app was closed, snoozing is meaningless — the
        // re-reminders it would have suppressed have already fired. atMs
        // stamps snoozed_at at the tap, so a newer snooze stands (med-inf4.13).
        const minutes = (atMs + snoozeMinutes * 60_000 - now()) / 60_000;
        if (minutes <= 0) continue;
        await intake.snooze(dose.recordId, minutes, atMs);
      }
      applied += 1;
      count.wrote += 1;
    } catch (e) {
      // A tap older than the last in-app action on that dose: not the newest
      // intent, so no write — the receipt says why.
      if (isStaleCallback(e)) { stale.add(medId); continue; }
      // A concurrent drainer settled it first; the receipt counts it.
      if (!(await isAlreadyApplied(e, intake, dose.recordId))) throw e;
    }
  }

  // The relay already cancelled this slot's re-fire chain when the button was
  // tapped (med-kbpf). Put ONE re-fire back only if a med the message NAMED
  // still has its dose open at this slot after all of the above. Snooze never
  // re-arms: the relay rescheduled the chain +1h itself, which is the point of
  // the tap. An unresolved med is not due at this slot — re-arming would only
  // repeat the stale reminder.
  //
  // When nothing is left due, cancel AGAIN from here. The tap-time cancel is
  // primary, but a tap that lands in the gap between the relay sending a
  // message and inserting its successor row finds nothing to cancel, and the
  // successor then carries the chain on. This idempotent backstop closes that
  // gap at drain latency. ponytail: a durable "confirmed" marker on the stem
  // would close it at tap time; add if the gap is ever hit in practice.
  const lines = [];
  if (event.action === 'confirm') {
    const after = await resolveNamed();
    // A dose the user re-opened in the app after this tap is theirs to act on,
    // not this reminder's chain to re-arm.
    const stillDue = named.filter((medId) => !stale.has(medId) && isOpen(after.get(medId)));
    if (stillDue.length) {
      // Text only while a Telegram channel is on (apishim's reconcile gate):
      // a tap drained after a switch to webpush must not upload names.
      const names = stillDue.map((medId) => nameOf.get(String(medId)));
      const telegram = delivery === 'telegram' || delivery === 'both';
      rearmRefire(slotMs, stillDue, telegram ? { text: doseRefireText(names, verbosity) } : {});
    }
    else cancelRefire(slotMs);
    // Settle every resolved named med from the vault as it now stands, not
    // from this attempt's writes: an at-least-once redelivery after a partial
    // success re-runs with the earlier meds already TAKEN, so `applied` alone
    // would undercount. taken_at === atIso is exactly this tap's set; any
    // other TAKEN was taken before the tap; SKIPPED was skipped in the app; a
    // stale tap lost to a later in-app action; anything else still open
    // recorded nothing. A tombstoned slot is the user's deletion and stays
    // silent.
    const settled = { confirmed: 0, already: 0, skipped: 0, stale: 0, notRecorded: 0 };
    // Only a dose that is gone from the schedule or still open is notLogged:
    // said over a taken, skipped or deleted one it could get it logged twice.
    // A vanished slot may be a moved dose (a schedule edit, a zone change)
    // already settled at its other time.
    const vanished = named.filter((medId) => after.get(medId) === null);
    const [lineage, raw] = vanished.length ? await Promise.all([loadLineage(records), rawIntakes()]) : [];
    const elsewhere = new Set(vanished.filter((medId) => settledInLineage(lineage, `intake-${medId}-${slotUnix}`, raw)));
    for (const medId of vanished) {
      if (!elsewhere.has(medId)) notLogged.push({ medId: String(medId), reason: 'unresolved' });
    }
    unresolved = unresolved.filter((medId) => !elsewhere.has(medId));
    for (const medId of named) {
      if (elsewhere.has(medId)) continue;
      const dose = after.get(medId);
      if (isOpen(dose)) notLogged.push({ medId: String(medId), reason: stale.has(medId) ? 'stale' : 'open' });
      if (unresolved.includes(medId) || dose === 'gone') continue;
      if (dose && dose.status === 'TAKEN') settled[dose.taken_at === atIso ? 'confirmed' : 'already'] += 1;
      else if (stale.has(medId)) settled.stale += 1;
      else if (dose && dose.status === 'SKIPPED') settled.skipped += 1;
      else settled.notRecorded += 1;
    }
    // Edit the original reminder message to a receipt — whenever the drain
    // recorded nothing, too (bd med-944k: never a silent ack), and on a
    // redelivery or double-tap that finds everything recorded: that tap put
    // "not recorded yet" on the message again (bd med-0499), and the receipt is
    // read from the vault, so it is the same one. message_id is absent when
    // Telegram omitted cq.Message for an old message → editReply is a safe no-op.
    lines.push(...intakeReceiptLines({ ...settled, elsewhere: elsewhere.size, noMatch: unresolved.length }, verbosity));
    // Every named slot tombstoned: still answer the message.
    if (!lines.length) lines.push(confirmationText({ kind: 'intake' }, { confirmed: 0 }, verbosity));
  } else if (applied > 0) {
    lines.push(verbosity === 'generic' ? '⏰ Snoozed.' : '⏰ Snoozed — will remind you again shortly.');
  }
  if (unresolved.length && event.action !== 'confirm') lines.push(OUT_OF_DATE_TEXT);
  if (lines.length) {
    try {
      await editReply(event.message_id, lines.join('\n'));
    } catch (e) {
      console.warn('[inbox] could not update the Telegram reply', e);
    }
  }
  if (unresolved.length) onOutOfDate({ medId: String(unresolved[0]), scheduled: new Date(slotMs).toISOString(), count: unresolved.length });
}

// SNOOZE_MINUTES_BY_ACTION maps a workout Snooze button to its duration. Skip
// carries no duration.
const SNOOZE_MINUTES_BY_ACTION = { snooze1h: 60, snooze2h: 120 };

// A workout Skip that changed nothing (bd med-0499, approved by Miles).
const NOT_SKIPPED_TEXT = '⚠️ Skip not recorded. This workout is already completed or no longer in your plan. Check it in the app.';

// applyWorkoutSessionAction drains a Telegram workout Snooze/Skip tap onto the
// deterministic session-<groupId>-<date> slot (find-or-create — the tap can land
// before the session is materialized). It reconciles local state; the relay's
// own re-fire (server side) handles re-delivering the snoozed reminder.
export async function applyWorkoutSessionAction(event, { workout, editReply = editTelegramReply }) {
  const groupId = event.group_id;
  const date = event.date;
  let text;
  if (event.action === 'skip') {
    text = await workout.skipScheduledSession({ groupId, date }) ? '⏭️ Skipped.' : NOT_SKIPPED_TEXT;
  } else {
    const minutes = SNOOZE_MINUTES_BY_ACTION[event.action];
    if (!minutes) {
      console.warn('[inbox] ignoring unknown workout action', event.action);
      return;
    }
    await workout.snoozeScheduledSession({ groupId, date, minutes });
    text = '⏰ Snoozed.';
  }
  try {
    await editReply(event.message_id, text);
  } catch (e) {
    console.warn('[inbox] could not update the Telegram reply', e);
  }
}

// applyMeasureReminderAction drains a Telegram BP/weight reminder Snooze/Skip
// tap onto the SAME reminder-pref mute the app's own Snooze/Mute buttons write —
// there is one implementation of "muted until". BP and weight share this one
// handler; event.measure picks the setter. The reminders domain is built on the
// tap time (now pinned to at_unix), so the mute instant is deterministic across
// an at-least-once redelivery. Snooze → snoozed_until (+1h, matching the
// "Snooze 1h" button label and the server relay re-fire — NOT the in-app
// button's default 2h); Skip → skipMeasureSlot on the slot of the tapped
// message: the event's slot_unix (the button's callback stem, bd med-inf4.23)
// when it is a positive integer <= at_unix, else — an event from an older
// server — the slot the tap falls in (the newest one at or before at_unix, in
// the account's zone, the horizon's). Today's reminder only, never tomorrow's —
// the phone Skip's rule (bd med-inf4.21). The relay's own re-fire/cancel
// (server side) keeps its horizon in step; this just reconciles local pref state.
const MEASURE_SNOOZE_MS = 60 * 60 * 1000; // "Snooze 1h" button
export async function applyMeasureReminderAction(event, { reminders, timeZone, editReply = editTelegramReply }) {
  const bp = event.measure === 'bp';
  let text;
  if (event.action === 'skip') {
    const slot = event.slot_unix;
    let slotMs;
    if (Number.isInteger(slot) && slot > 0 && slot <= event.at_unix) {
      slotMs = slot * 1000;
    } else {
      const { preferred_reminder_hour: hour } = await (bp ? reminders.getBPStatus() : reminders.getWeightStatus());
      slotMs = lastMeasureSlotMs(event.at_unix * 1000, timeZone, hour);
    }
    await reminders.skipMeasureSlot(bp ? 'bp' : 'weight', slotMs);
    text = '⏭️ Skipped.';
  } else if (event.action === 'snooze') {
    await (bp ? reminders.snoozeBPReminder(MEASURE_SNOOZE_MS) : reminders.snoozeWeightReminder(MEASURE_SNOOZE_MS));
    text = '⏰ Snoozed.';
  } else {
    console.warn('[inbox] ignoring unknown measure action', event.action);
    return;
  }
  try {
    await editReply(event.message_id, text);
  } catch (e) {
    console.warn('[inbox] could not update the Telegram reply', e);
  }
}

// editTelegramReply asks the relay to rewrite the "⏳ Queued" placeholder into
// `text`. This adds no trust: WE composed `text` from vault data the relay
// cannot read, and it forwards the string verbatim — the same contract as the
// outbound reminder text it already relays (docs/cloud-mode.md → Inbound
// plaintext). Best-effort: a failed edit must never fail the drain, because the
// record is already in the vault and the receipt is cosmetic.
// trialConsentScope asks the relay to hang an "Allow trial AI" button off the
// edited message, deep-linking to the in-app consent dialog for that scope
// (med-eas.61). The relay only builds the link; the grant is a vault write the
// user makes in the app, so the one tap stays an explicit affirmative act.
async function editTelegramReply(messageId, text, { fetchImpl = fetch, trialConsentScope = '' } = {}) {
  if (!messageId || !text) return;
  try {
    // The deadline: the drain, and with it the mailbox, waits for this call.
    const res = await fetchImpl('/api/telegram/reply-edit', deadline({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: messageId, text, trial_consent_scope: trialConsentScope }),
    }));
    if (!res.ok) console.warn('[inbox] could not update the Telegram reply', res.status);
  } catch (e) {
    console.warn('[inbox] could not update the Telegram reply', e);
  }
}

// The trial gate refused (aiclient.js): the user has no key of their own, the
// operator's trial IS available, they simply never allowed the scope. Every
// drain path answers the same way — one short line plus the relay's "Allow
// trial AI" button, which deep-links to the in-app consent dialog — so nobody
// is sent hunting through Settings at first use (med-eas.61). `no_api_key` gets
// no button: there is no trial to allow. A refused message is never replayed
// after Allow, so the text asks to send it again — unless an earlier part of it
// was `wrote`, which sending again would log twice (bd med-w6gx.55).
function replyTrialConsent(reply, err, { wrote = false } = {}) {
  return reply(wrote ? TG_PARTLY_SAVED_TEXT : TG_CONSENT_TEXT, { trialConsentScope: err.scope });
}

// What the free-text assistant answers about saving (bd med-w6gx.55; Miles's
// wording). Chosen from facts the run collected, never from the model's words;
// none names a record, a value or an error, so they fit generic verbosity too.
const TG_DONE_TEXT = '✅ Done.';
// Under detailed the app adds this line to the model's answer (bd med-w6gx.57).
const TG_SAVED_LINE = '✅ Updated in the app.';
// Added to either when the run saved a dose and named it twice: the model may
// have meant another one, "morning and evening" (bd med-w6gx.60).
const TG_ONCE = ' One dose came up twice and was recorded once. If you meant another dose, log it in the app.';
// Every dose the run acted on was already recorded as asked (bd med-w6gx.60).
const TG_ALREADY_TEXT = 'Already recorded. Nothing was changed. If you meant another dose, log it in the app.';
const TG_NO_RECORD_LINE = 'No health record was changed.';
const TG_NOTED_TEXT = `Noted. ${TG_NO_RECORD_LINE}`;
// Under detailed below every answer of a run that stored nothing for sure, also
// below a question's: the model may have claimed a save (bd med-wedn; Iris's words).
const TG_NOTHING_LINE = 'ℹ️ Your message didn\'t change anything in the app.';
const TG_NOT_SAVED_TEXT = 'Not saved. Try again, or log it in the app.';
const TG_PARTLY_SAVED_TEXT = 'Not everything was saved. Check the app before you send it again.';
const TG_UNSURE_TEXT = 'This may not have been saved. Check the app before you send it again.';
const TG_CONSENT_TEXT = 'Not saved yet. Tap Allow, then send your message again.';
// Never "try again": the dose may be there already and the run only read it.
const TG_NOTHING_SAVED_TEXT = 'Nothing new was saved. It may already be recorded: check the app before you log or take anything again. If you asked a question, open the app: answers aren\'t shown here while notifications are private.';

// The model's answer without the app's own lines: only the app may say them (bd
// med-wedn). Also with other spaces, markdown, or without the emoji; then only as
// a sentence of its own, or "can be updated in the app" would lose its end. The
// gap before the first word is bounded, or a long run of "_" would take quadratic
// time; longer runs of spaces are cut first.
const APP_LINES = [TG_ALREADY_TEXT, TG_ONCE, TG_SAVED_LINE, TG_NOTHING_LINE, TG_NO_RECORD_LINE, TG_NOT_SAVED_TEXT, TG_PARTLY_SAVED_TEXT, TG_UNSURE_TEXT, TG_NOTHING_SAVED_TEXT].map((line) => {
  const gap = '[\\s\\u200B\\u200D\\u2060*_`~#]';
  const words = line.replace(/[✅ℹ\uFE0F]/gu, '').trim().replace(/\.$/, '').split(' ')
    .map((w) => w.replace(/[.]/g, '\\.').replace("'", "['’]")).join(`${gap}+`);
  const end = '[.!*_`~]*';
  return new RegExp(`[✅ℹ]\\uFE0F?${gap}*${words}(?![\\p{L}\\p{N}])${end}|(^|[\\n.!?…:;)\\]*_\`~#>•—–✔☑👍\\uFE0F-])${gap}{0,30}${words}(?:[.!]${end}|[*_\`~]*(?=\\s*(?:\\n|$|\\p{Extended_Pictographic})))`, 'giu');
});
// "✅ Done." only as the whole answer or, with its full stop, as the first words:
// anywhere else it can be the real answer, "Morning pill: ✅ Done".
APP_LINES.push(/^[\s*_]*✅[\s\u200B*_]*Done(?:[*_]*[.!][.!*_]*(?![.!*_])|[*_\s]*$)/giu);
function withoutAppLines(answer) {
  // Quoted right after the mark it stays: the answer may be about that text.
  const cut = (match, ...args) => {
    const [at, whole] = args.slice(-2);
    if (/["“„«'‘]/.test(whole.charAt(at - 1))) return match;
    return typeof args[0] === 'string' ? args[0] : '';
  };
  let text = answer.replace(/(?:[^\S\n]|\u200B){9,}/g, ' ').trim();
  // Again while it changes: a line can stand inside another one.
  for (let before = null, n = 0; before !== text && n < 5; n += 1) {
    before = text;
    text = APP_LINES.reduce((t, re) => t.replace(re, cut), text).trim();
  }
  return text.replace(/\n{3,}/g, '\n\n');
}

const OP_RISK = new Map(CATALOG.map((op) => [op.id, op.risk]));
// The last words only read operations end in (list, read, stats…): a guessed
// operation that ends in one was a question, not a lost request.
const lastWord = (op) => op.slice(op.lastIndexOf('.') + 1);
const READ_WORDS = new Set(CATALOG.filter((op) => op.risk === 'read').map((op) => lastWord(op.id)));
for (const op of CATALOG) if (op.risk !== 'read') READ_WORDS.delete(lastWord(op.id));

// A call's arguments as JSON with sorted keys, without the dry_run switch (mode
// and intent are not arguments).
const canonicalArgs = (args) => JSON.stringify(args, (key, v) => {
  if (key === 'dry_run') return undefined;
  return v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v;
});

// Call `o`'s arguments, but each time that call `c` was refused for (it was still
// ahead) is only a clock time in the person's zone, without its day. No time is
// "now"; with `allNow` every one of them is.
function argsButDay(o, c, allNow) {
  const [input, ...updates] = [o.input, ...(Array.isArray(o.input.updates) ? o.input.updates : [])].map((row, i) => {
    const out = { ...row };
    for (const { name } of c.ahead.filter((a) => a.row === i)) {
      const ms = Date.parse(out[name]);
      if (allNow || !out[name] || String(out[name]).trim().toLowerCase() === 'now') out[name] = 'now';
      else if (!Number.isNaN(ms)) {
        const { hour, minute } = localDateTimeParts(ms, c.timeZone);
        out[name] = `${hour}:${minute}:${ms % 60000}`;
      }
    }
    return out;
  });
  return canonicalArgs([o.pathParams, updates.length ? { ...input, updates } : input]);
}

// noteTGEvent files one agent event on the running message. Reads are ignored;
// a write call ends up as
//   saved  — it resolved, stored something and reported no failed item
//   failed — it threw, or resolved with `failed` items (doses/act and a meal
//            parse report a refused dose or food that way instead of throwing)
//   already — it asked to take or skip doses that all were in that state (never
//            concluded from a read: that cannot tell which dose was meant), or
//            to remove doses that were all taken: the model says which and when
//   unsure — it resolved but stored nothing or fewer rows than it was asked
//            for, it was a refused meal dry run (an estimate, not a lost save),
//            its arguments were unreadable, or it guessed an operation without
//            saying that it is a write
// `conflict` marks a failed call whose refused doses are all recorded already,
// as something else (skipped when it said taken, or the reverse; the single
// medications.skip has one refusal for taken, skipped and unknown doses, so it
// gets the same text, which sends the person to the app).
function noteTGEvent(event) {
  const run = currentTGRun;
  if (!run) return;
  if (event.exhausted) { run.exhausted = true; return; }
  if (event.preference) { run.preference = true; return; }
  run.called = true;
  const { round, request, response, error } = event;
  const op = String(request.operation_id || '');
  const stored = run.writes > run.seenWrites;
  run.seenWrites = run.writes;
  const guessed = !OP_RISK.has(op) && request.mode !== 'write';
  if (OP_RISK.get(op) === 'read' || (op && guessed && READ_WORDS.has(lastWord(op)))) return;
  const result = (response && response.result) || {};
  const input = { ...request.params, ...request.body };
  const named = Math.max(0, ...[input.occ_ids, input.intake_ids, input.medication_ids, input.updates].map((l) => (l ? l.length : 0)));
  const takeOrSkip = op === 'medications.confirm_schedule'
    || (op === 'medications.doses.act' && ['take', 'skip'].includes(input.action));
  const already = (takeOrSkip && result.unchanged > 0)
    || (op === 'medications.intake.delete' && !!result.requested_count && (result.doses || []).length === result.requested_count);
  const conflict = (takeOrSkip && result.failed > 0 && (result.failures || []).every((f) => f.reason === 'not_pending'))
    || (op === 'medications.skip' && !!error && error.code === 'not_pending');
  let outcome = 'saved';
  if (!op || guessed || (error && error.message === DRY_RUN_REFUSED)) outcome = 'unsure';
  else if (error || result.failed > 0) outcome = 'failed';
  else if (!stored) outcome = already ? 'already' : 'unsure';
  else if (result.requested_count > (result.cancelled_count ?? result.skipped_count)) outcome = 'unsure';
  // A medication call that resolved with fewer failed doses than it named: the
  // others are in the app, taken now or before, whether or not this call wrote.
  const inApp = !error && OP_RISK.has(op) && op.startsWith('medications.') && (result.failed || 0) < Math.max(1, named);
  // Resolved and found nothing to store, not because it was a dry run.
  const idle = outcome === 'unsure' && !stored && !input.dry_run;
  const refused = new Set((result.failures || []).map((f) => String(f.id)));
  const doses = error ? [] : namedDoses(op, input).filter((d) => !refused.has(d.name));
  run.calls.push({
    round, op, outcome, conflict, idle, named, doses, args: canonicalArgs([request.path_params, input]), inApp,
    takes: op === LOG_PAST || (takeOrSkip && input.action !== 'skip'), medId: String(input.medication_id), takenAt: input.taken_at, sentMs: run.sentMs,
    extraId: op === LOG_PAST && result.id ? String(result.id) : null,
    refused: !!error && error.code === PLANNED_MEDICINE, early: (error && error.code === EARLY_DOSE && error.doses) || null, due: !!(error && error.due),
    ahead: error ? error.ahead : undefined, pathParams: request.path_params, input, timeZone: request.timeZone,
  });
}

// repeatedDoses: did the calls name a dose more than once that this run saved?
// '' no, 'once' one dose twice, 'more' anything the sentence for that would not
// fit, also a dose that a later call reverted. A name is resolved like the
// domain does it: the row with that id, else the row of that medication and time.
// It keeps that row on the dose, for takenAfter.
// A refused log_past or early take counts as well: with fewer doses saved for its
// medicine than were refused, a dose that was there already (or one save for two
// calls) stood in for another, and the person may have meant one more. An extra
// dose that was stored for it is one of them; then a call refused twice is one
// dose (bd med-8mv2).
async function repeatedDoses(run, records) {
  const named = run.calls.flatMap((c) => c.doses);
  const refused = run.calls.filter((c) => c.refused || c.early);
  if (!named.length && !refused.length) return '';
  const rows = await records.list('intake');
  const times = new Map();
  for (const c of run.calls) c.extraTaken = rows.some((r) => String(r.recordId) === c.extraId && !r.deleted && r.status === 'TAKEN');
  for (const dose of named) {
    const { id, slot } = dose;
    const row = rows.find((r) => String(r.recordId) === id)
      || rows.find((r) => !isUndoneManual(r) && doseSlot(r.medication_id, r.scheduled_at) === slot);
    dose.row = row;
    const key = row ? String(row.recordId) : id;
    if (run.savedDoses.has(key)) times.set(key, { n: (times.get(key)?.n || 0) + 1, row });
  }
  const repeats = [...times.values()].filter((t) => t.n > 1);
  let missing = 0;
  for (const medId of new Set(refused.flatMap(refusedMeds))) {
    const calls = refused.filter((c) => refusedMeds(c).includes(medId));
    const { round } = calls[0];
    const { planned, extra } = takenAfter(run.calls, medId, round);
    const wanted = Math.max(extra ? 0 : calls.filter((c) => c.refused).length, refusedDoses(run.calls, medId).length);
    missing += Math.max(0, wanted - extra - [...planned].filter((id) => run.savedDoses.has(id)).length);
  }
  if (!repeats.length && !missing) return '';
  return repeats.length + missing === 1 && repeats.every((t) => t.n === 2 && isMarked(t.row)) ? 'once' : 'more';
}

const inPlace = (c) => c.outcome === 'saved' || c.outcome === 'already';

// takenAfter: the doses of a medicine that calls after `round` took, new or
// there already: the ids of the planned ones, and how many `extra` ones. Only those
// still taken at the end of the run (repeatedDoses looked).
function takenAfter(calls, medId, round) {
  const later = calls.filter((o) => inPlace(o) && o.takes && o.round > round);
  return {
    planned: new Set(later.flatMap((o) => o.doses).map((d) => d.row)
      .filter((row) => row && row.status === 'TAKEN' && String(row.medication_id) === medId).map((row) => String(row.recordId))),
    extra: later.filter((o) => o.extraTaken && o.medId === medId).length,
  };
}

// The medicines a refused call (refuseUnclearDose) was about.
const refusedMeds = (c) => (c.early ? c.early.map((d) => d.medId) : [c.medId]);

// refusedDoses: the doses of a medicine that the refused calls meant, each with the
// last call that was refused for it. The same time (and planned dose) refused again
// in a later round is one dose; twice in one round it is two. An early take refused
// in another round than a log_past, for the same minute (none given: when the
// message was sent), is that dose again, now by its planned time: one log for one
// planned dose.
function refusedDoses(calls, medId) {
  const refused = calls.filter((c) => (c.refused || c.early) && refusedMeds(c).includes(medId));
  const logs = refused.filter((c) => c.refused);
  const inRound = new Map();
  const minute = (c) => Math.floor((c.takenAt ? Date.parse(c.takenAt) : c.sentMs) / 60_000);
  // `apart`: refused next to a log in one round, so no log is the same dose, also
  // when it is refused again on its own.
  const add = (doses, call, slot, apart = false) => {
    const name = `${slot} ${minute(call)}`;
    const n = (inRound.get(`${call.round} ${name}`) || 0) + 1;
    inRound.set(`${call.round} ${name}`, n);
    const before = doses.get(`${name} ${n}`);
    doses.set(`${name} ${n}`, { medId, call, min: minute(call), apart: apart || !!(before && before.apart) });
  };
  const logged = new Map();
  for (const l of logs) add(logged, l, '');
  const planned = new Map();
  for (const c of refused.filter((r) => r.early)) {
    const apart = logs.some((l) => l.round === c.round);
    for (const d of c.early) if (d.medId === medId) add(planned, c, d.slot, apart);
  }
  const free = [...logged.values()];
  const doses = [...free];
  for (const dose of planned.values()) {
    const i = dose.apart ? -1 : free.findIndex((l) => l.min === dose.min);
    if (i < 0) doses.push(dose);
    else {
      const [log] = free.splice(i, 1);
      if (dose.call.round > log.call.round) log.call = dose.call;
    }
  }
  return doses;
}

// madeGoodBy: can call `o` be the correction of what was not saved, `need`? Always
// from a later round. For a dose the domain refused (refuseUnclearDose, `medId`):
// any dose of that medicine, a planned one (`row`) or an extra one. Not matched by
// time: "took my morning pill", sent in the evening, is refused with the evening's
// time and then names the morning's dose. Which dose was meant is the model's
// choice, as in every doses.act. For any other call: the same operation with the
// same arguments; any difference could be another request, except that a time
// refused as still ahead ("today 23:00" sent at 00:30) may have become the same
// clock time on another day, or "now", which the refusal asks for.
function madeGoodBy({ call: c, medId }, o, row) {
  if (o.round <= c.round) return false;
  if (medId) return row ? row.status === 'TAKEN' && String(row.medication_id) === medId : !!o.extraTaken && o.medId === medId;
  if (o.outcome !== 'saved' || o.op !== c.op) return false;
  return o.args === c.args || (!!c.ahead && [argsButDay(c, c), argsButDay(c, c, true)].includes(argsButDay(o, c)));
}

// unsavedCalls returns the write calls that failed or saved nothing for sure and
// were not made good. One rule (bd med-6t8a): each needs a save of its own, and each
// save counts once; a call that took several doses is one save for each of them,
// but a failed call that is sent again uses up all the doses it names.
function unsavedCalls({ calls, savedDoses }) {
  const failed = calls.filter((c) => {
    if (inPlace(c) || c.refused || c.early) return false;
    const same = calls.filter((o) => o.op === c.op && o.args === c.args);
    // A repeat of a call that had saved found nothing left to store (the same
    // workout status twice). One that failed may be a second entry, lost.
    if (c.idle && same.some((o) => o.outcome === 'saved' && o.round < c.round)) return false;
    // Sent again as it was in a later round and failed again: one request.
    const nth = (o) => same.filter((x) => x.round === o.round && !inPlace(x)).indexOf(o);
    return c.ahead || !same.some((o) => o.round > c.round && !inPlace(o) && !o.input.dry_run && nth(o) === nth(c));
  }).map((call) => ({ call }));
  const refused = calls.filter((c) => c.refused || c.early);
  const doses = [];
  for (const medId of new Set(refused.flatMap(refusedMeds))) doses.push(...refusedDoses(calls, medId));

  // A save: one row for all the calls that took it, else one call.
  const saves = [];
  const byRow = new Map();
  for (const call of calls.filter(inPlace)) {
    const rows = call.takes ? [...new Set(call.doses.map((d) => d.row).filter(Boolean))] : [];
    if (!rows.length) saves.push({ calls: [call] });
    rows.forEach((row, i) => {
      if (!byRow.has(row)) { byRow.set(row, { row, calls: [], named: [] }); saves.push(byRow.get(row)); }
      byRow.get(row).calls.push(call);
      if (i === 0) byRow.get(row).named.push(call); // for the same call again, all its doses are one save
    });
  }
  const usedUp = new Set(); // by the failed calls: no longer there for a refused dose
  // A dose that was there already may stand in for a refused one (repeatedDoses
  // says so), but not when what this run saved of that medicine made good a
  // failed call: repeatedDoses counts that save for the refused dose.
  const isNew = (save, medId) => (save.row
    ? savedDoses.has(String(save.row.recordId)) && String(save.row.medication_id) === medId
    : save.calls.some((o) => o.extraTaken && o.medId === medId));
  const goodFor = (need, save) => {
    if (!need.medId) return (save.row ? save.named : save.calls).find((o) => madeGoodBy(need, o));
    if (usedUp.has(save) || (!isNew(save, need.medId) && [...usedUp].some((u) => isNew(u, need.medId)))) return undefined;
    return save.calls.find((o) => madeGoodBy(need, o, save.row));
  };
  // Each need gets a save; one that is taken moves on when its need fits another.
  const usedFor = new Map();
  const place = (need, seen = new Set()) => saves.some((save) => {
    if (seen.has(save) || !goodFor(need, save)) return false;
    seen.add(save);
    if (usedFor.has(save) && !place(usedFor.get(save), seen)) return false;
    usedFor.set(save, need);
    return true;
  });
  const lost = failed.filter((need) => !place(need));
  for (const [save, need] of usedFor) {
    const again = goodFor(need, save);
    for (const s of saves) if (s.calls.includes(again)) usedUp.add(s);
  }
  usedFor.clear();
  const open = [...lost, ...doses.filter((need) => !place(need))].map((need) => need.call);
  // A refused intake.update is never made good: it may also have held a skip, or a
  // time per dose, and nothing here knows whether those were stored later.
  return [...open, ...refused.filter((c) => c.op === 'medications.intake.update')];
}

// mayBeSaved: could something from the message be in the app, so that sending
// it again might log it twice? A write was started, or a named dose was there.
const mayBeSaved = (run) => !!run.wroteFlag || run.calls.some((c) => c.inApp);

// savedVerdict: the fixed text a finished run must answer with, or '' when it
// saved nothing and failed at nothing (a question, or a request the model did
// not act on). `fixed`: that text replaces the model's own answer as well — a
// call failed, or something may be in the app already, where the model's "try
// again" would log it twice. A meal dry run keeps the model's answer: that is
// how "how many calories in 2 eggs?" is answered. `nothing`: certainly nothing was
// stored, so the app may say so below that answer (bd med-wedn). A run that used up
// its rounds never got to its own answer: what it says then is not passed on.
function savedVerdict(run, verbosity, repeated) {
  const open = unsavedCalls(run);
  // A dose was refused, and one that was there already stood in for it: the
  // model's "logged your extra dose" would be wrong, so only the app speaks.
  const refused = run.calls.some((c) => c.refused || c.early);
  // Only taken against skipped, no write started and no other dose there as
  // asked: certainly nothing new. The fixed text speaks of private
  // notifications, so detailed gets the other one.
  if (!mayBeSaved(run) && open.length && open.every((c) => c.conflict)) {
    return { fixed: true, text: verbosity === 'generic' ? TG_NOTHING_SAVED_TEXT : TG_UNSURE_TEXT };
  }
  if (open.some((c) => c.outcome === 'failed')) {
    return { fixed: true, text: mayBeSaved(run) ? TG_UNSURE_TEXT : TG_NOT_SAVED_TEXT };
  }
  if (run.calls.some((c) => c.outcome === 'saved')) {
    // The sentence fits one dose named twice; more than that is rare and sends
    // the person to the app (Miles).
    // Out of rounds: the model may have had more to save.
    if (open.length > 0 || run.exhausted || repeated === 'more') return { fixed: true, text: TG_UNSURE_TEXT };
    return repeated === 'once' ? { fixed: refused, text: TG_DONE_TEXT + TG_ONCE } : { fixed: false, text: TG_DONE_TEXT };
  }
  if (!run.wroteFlag && !open.length && !run.exhausted && run.calls.some((c) => c.outcome === 'already')) {
    return { fixed: refused, text: TG_ALREADY_TEXT };
  }
  const written = mayBeSaved(run);
  const known = open.filter((c) => OP_RISK.has(c.op));
  if (written || known.some((c) => !c.input.dry_run)) return { fixed: written || run.exhausted, text: TG_UNSURE_TEXT };
  if (run.exhausted) return { fixed: true, text: verbosity === 'generic' ? TG_NOTHING_SAVED_TEXT : TG_NOT_SAVED_TEXT };
  return { fixed: false, nothing: true, text: known.length ? TG_UNSURE_TEXT : '' };
}

// plannedDoseTaken: was a planned dose taken in another way (a button, the app)
// since the message was sent? Then "Not saved. Try again" could be about that
// dose and would log it twice (bd med-r30u). `event.at_unix` is the server's
// time, a dose marked in the app carries the device's: hence the few minutes.
// For a medicine whose log_past or early take was refused, a dose from up to an hour before the
// time the call named (or the message, if that is earlier: nobody reports a dose
// from the future) counts too: that is "tap Take, then write that I took it".
// A button counts by its tap, not by the later drain, a dose an earlier message
// saved by when that was. `taps` reads the mailbox: this page handles its buttons
// after the text. A mailbox that cannot be read may hold one, so it counts.
const CLOCK_SLACK_MS = 5 * 60 * 1000;
const SAME_DOSE_MS = 60 * 60 * 1000;
// ponytail: the doses the assistant saved since this page loaded. The row does not
// tell them from a button's, so after a reload they count by the time taken.
// With acted_at in the key, a button that marks the same dose later is no match.
const assistantDoses = new Set();
const actKey = (r) => `${r.recordId} ${r.acted_at}`;
const markedAt = (r) => (r.via === 'telegram' && !assistantDoses.has(actKey(r)) ? r.taken_at : r.acted_at || r.taken_at);
async function plannedDoseTaken({ sentMs, calls }, { records, taps }) {
  const counts = (atMs, medIds) => atMs >= sentMs - CLOCK_SLACK_MS || calls.some((c) => (c.refused || c.early)
    && medIds.some((id) => refusedMeds(c).includes(String(id))) && atMs >= Math.min(sentMs, Date.parse(c.takenAt) || sentMs) - SAME_DOSE_MS);
  const rows = await records.list('intake');
  if (rows.some((r) => !r.deleted && r.status === 'TAKEN' && !String(r.recordId).startsWith('intake-manual-')
    && counts(Date.parse(markedAt(r)), [r.medication_id]))) return true;
  const queued = await taps().catch((e) => { console.warn('[inbox] could not look for waiting buttons', e); return null; });
  return !queued || queued.some((e) => e && e.kind === INTAKE_SLOT_ACTION && e.action === 'confirm' && counts(e.at_unix * 1000, e.medication_ids || []));
}

// earlyLines: Iris's lines for the planned doses this run marked as taken before
// their time (web/domain/medintake.js earlyDoseText), '' for none. After
// repeatedDoses, which finds the rows. Too long for a Telegram edit: without the
// names, which joins the doses of one time.
async function earlyLines(run, { records, verbosity, nowMs, timeZone }) {
  const rows = new Map(run.calls.flatMap((c) => c.doses).map((d) => d.row)
    .filter((r) => r && r.status === 'TAKEN' && run.savedDoses.has(String(r.recordId)) && !String(r.recordId).startsWith('intake-manual-'))
    .map((r) => [String(r.recordId), r]));
  return namedText([...rows.values()].map((r) => ({ medId: r.medication_id, plannedMs: Date.parse(r.scheduled_at) })),
    (doses) => earlyDoseText(doses, { atMs: run.sentMs, nowMs, timeZone }), { records, verbosity });
}

// The text with the medicines' names when the reminders show them and it fits
// into a Telegram edit, else without; '' when neither fits.
async function namedText(doses, text, { records, verbosity }) {
  if (!doses.length) return '';
  const meds = verbosity === 'detailed' ? await records.list('medication') : [];
  const named = doses.map((d) => ({ ...d, name: (meds.find((m) => String(m.recordId) === String(d.medId)) || {}).name || '' }));
  return [named, named.map((d) => ({ ...d, name: '' }))].map(text).find((t) => [...t].length <= MAX_REPLY_RUNES - TG_ONCE.length) || '';
}

// earlyQuestion: the text in place of "Not saved. Try again", which would only
// be refused again, when nothing but the refusal of doses still ahead stopped the
// run (bd med-8mv2); '' when anything else may be missing. Every refused call has
// to be about those doses only (`named`: the refusal leaves out one that is taken,
// skipped or unknown), each of them told once (refusedDoses), and none while an
// earlier dose of the medicine is due and open: that may be the one. A call that
// failed for its form and came back the same is that refused call. An
// intake.update can hold more than doses taken.
async function earlyQuestion(run, { records, verbosity, nowMs, timeZone }) {
  const { calls } = run;
  const told = (c) => c.refused || (c.early && c.op !== 'medications.intake.update'
    && c.early.length === (c.named || c.early.length) && c.early.every((d) => d.early));
  const cameBack = (c) => {
    const same = calls.filter((o) => o.op === c.op && o.args === c.args);
    return same.some((o) => told(o) && o.round > c.round) && same.filter((o) => !told(o)).length === 1; // two may be two doses
  };
  if (run.exhausted || calls.some((c) => c.due) || !calls.every((c) => told(c) || cameBack(c))) return '';
  const doses = new Map(calls.filter((c) => c.early).flatMap((c) => c.early
    .map((d) => [d.slot, { medId: d.medId, plannedMs: d.plannedMs, takenMs: Date.parse(c.takenAt) || run.sentMs }])));
  const once = (medId) => refusedDoses(calls, medId).length === [...doses.values()].filter((d) => d.medId === medId).length;
  if (!calls.filter(told).flatMap(refusedMeds).every(once)) return '';
  return namedText([...doses.values()], (d) => earlyDoseQuestion(d, { nowMs, timeZone }), { records, verbosity });
}

// Confirmations respect the SAME verbosity the user picked for outbound
// reminders (web/domain/reminders.js getDeliveryPref). "generic" exists so no
// health value ever crosses Telegram — honouring it here too, or a user who
// chose generic reminders would still get "Recorded BP 120/80" echoed back.
function confirmationText(intent, result, verbosity) {
  // A write that recorded nothing never reads as success, generic or not (bd
  // med-944k, Argus 6065); these texts carry no health value.
  if (intent.kind === 'intake' && !(result && result.confirmed)) return 'ℹ️ Nothing was due — no medications to confirm.';
  if (intent.kind === 'food' && !(result && result.items && result.items.length)) return 'ℹ️ Could not log any food from that.';
  if (verbosity === 'generic') return '✅ Recorded.';
  switch (intent.kind) {
    case 'bp': {
      const pulse = intent.pulse ? `, pulse ${intent.pulse}` : '';
      return `✅ Recorded BP ${intent.systolic}/${intent.diastolic}${pulse}.`;
    }
    case 'weight':
      return `✅ Recorded weight ${intent.weight} kg.`;
    case 'note':
      return '✅ Note saved.';
    case 'food': {
      const n = result.items.length;
      return `✅ Logged ${n} food item${n === 1 ? '' : 's'}.`;
    }
    case 'intake': {
      const n = result.confirmed;
      return `✅ Confirmed ${n} medication${n === 1 ? '' : 's'}.`;
    }
    case 'workout':
      return intent.name ? `✅ Logged workout: ${intent.name}.` : '✅ Workout logged.';
    case 'activity': {
      if (!result || !result.activity_name) return '✅ Cardio logged.';
      const dist = result.distance_m > 0 ? ` — ${(result.distance_m / 1000).toFixed(1)}km` : '';
      return `✅ Logged cardio: ${result.activity_name}${dist}.`;
    }
    default:
      return '✅ Recorded.';
  }
}

// The message the bot shows when it cannot act on a command. Composed HERE, not
// on the relay: the relay is forbidden from telling /bp apart from /bogus, so
// only the client knows which of these applies.
function refusalText(intent) {
  switch (intent.kind) {
    case 'invalid': return `⚠️ ${intent.hint}`;
    case 'unsupported': return `🚧 ${intent.command} isn't available over chat yet — open the app for that.`;
    case 'unknown': return `❓ I don't understand ${intent.command}. Send /help for the list.`;
    default: return '❓ I don\'t understand that. Send /help for the list.';
  }
}

// applyTGCommand parses the sealed raw text and writes it through the ordinary
// JS domain layer — the same modules the UI calls, so there is exactly one
// implementation of "what logging a BP means" (CLAUDE.md's no-duplicate-logic
// rule; med-07y's unification constraint).
//
// eventId makes the write idempotent. Re-draining after a crash between flush
// and ack must overwrite the same record, not append a second one — so the id
// is derived from the mailbox event, which is stable across retries. The intake
// path needs no id: its own PENDING check is the idempotency guard.
export async function applyTGCommand(event, eventId, { bp, weight, notes, intake, foodAI, activityAI, workout, records, verbosity = 'detailed', now = Date.now, editReply = editTelegramReply }) {
  // The receipt is cosmetic; the record is not. A Telegram outage must never
  // strand an event that already reached the vault, so the edit can never
  // reject out of here — not even an injected one.
  // ...rest, not (text, opts): a plain confirmation must call editReply with
  // exactly two arguments, the shape every other caller and stub expects.
  const reply = async (text, ...rest) => {
    try {
      await editReply(event.reply_message_id, text, ...rest);
    } catch (e) {
      console.warn('[inbox] could not update the Telegram reply', e);
    }
  };
  const intent = parseCommand(event.text);
  const recordId = `tg-${eventId}`;
  // at_unix is the message's OWN Telegram date (tgclient.Message.AtUnix — relay
  // clock only as a fallback, +5min skew cap), so a /bp sent at 09:00 is recorded
  // as measured at 09:00 whether it drains at noon or the webhook was retried
  // after relay downtime. Same backdating rule as a Confirm/Snooze tap (drain
  // rule 4), except a tap's at_unix IS the relay clock.
  const atIso = new Date(event.at_unix * 1000).toISOString();

  let result = null;
  switch (intent.kind) {
    case 'bp':
      await bp.create({ measured_at: atIso, systolic: intent.systolic, diastolic: intent.diastolic, pulse: intent.pulse }, { recordId });
      break;
    case 'weight':
      await weight.create({ measured_at: atIso, weight: intent.weight }, { recordId });
      break;
    case 'note':
      await notes.create({ content: intent.content }, { recordId });
      break;
    case 'food':
      // The NL parse runs HERE (unlocked client, user's own key), never on the
      // relay — the relay only ever sealed the raw text. Per-item ids derived
      // from the event id keep a re-drain idempotent (overwrite, not append).
      try {
        result = await foodAI.parseMealFromDescription(intent.text, {
          eatenAt: atIso,
          recordIdFor: (i) => `${recordId}-${i}`,
        });
      } catch (e) {
        // No key (and no trial) or ungranted trial consent is a permanent
        // condition for THIS message — reply and ack rather than re-queue
        // forever. Anything else (a provider hiccup, a transient write
        // failure) propagates so the next drain retries.
        if (e && e.code === 'no_api_key') {
          await reply('🔑 To log food by message, add an OpenAI key in Settings → AI & integrations (or the trial AI is unavailable right now).');
          return;
        }
        if (e && e.code === 'trial_consent_required') {
          await replyTrialConsent(reply, e);
          return;
        }
        throw e;
      }
      break;
    case 'activity':
      // Same shape as /food: the NL parse runs HERE (unlocked client, user's own
      // key), never on the relay. createMiBand's deterministic recordId keeps a
      // re-drain overwriting the same mi-band row instead of appending.
      try {
        const parsed = await activityAI.parseActivityFromDescription(intent.text);
        result = await workout.createMiBand({ recordId, activityName: parsed.name, durationSec: parsed.durationSec, distanceM: parsed.distanceM });
      } catch (e) {
        if (e && e.code === 'no_api_key') {
          await reply('🔑 To log cardio by message, add an OpenAI key in Settings → AI & integrations (or the trial AI is unavailable right now).');
          return;
        }
        if (e && e.code === 'trial_consent_required') {
          await replyTrialConsent(reply, e);
          return;
        }
        throw e;
      }
      break;
    case 'intake':
      result = await confirmDueIntakes({ intake, records, atMs: event.at_unix * 1000, now });
      break;
    case 'workout': {
      // "I did a workout" log: create a completed ad-hoc session through the
      // shared workout domain — the same path the app's ad-hoc button uses, so
      // there is one implementation of what logging a workout means. The
      // deterministic recordId keeps a re-drain overwriting the same session
      // instead of appending a second workout (drain idempotency, like /bp).
      // The domain is built on the message's SENT time (see createInboxApplier),
      // so the session lands on the day the message was sent (drain rule 4).
      const session = await workout.createAdHocSession({ recordId, notes: intent.name });
      await workout.setSessionStatus(session.id, 'completed');
      break;
    }
    default:
      // Nothing to write — but the user still gets an answer. The event is
      // acked either way; re-queuing a message we will never understand would
      // stall the mailbox forever.
      await reply(refusalText(intent));
      return;
  }

  await reply(confirmationText(intent, result, verbosity));
}

// fetchTelegramPhoto pulls the sealed photo's bytes through the account-scoped
// relay proxy (bd med-vcv.1). Only the file_id crosses — the relay resolves it
// with this account's bot token and streams the image back; it never sees the
// AI parse. Ambient same-origin session cookie authenticates, like every other
// drain-time relay call. Returns a Blob tagged with an image/* type so the
// aiClient's data-URL path accepts it.
async function fetchTelegramPhoto(fileId, mime, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`/api/telegram/photo?file_id=${encodeURIComponent(fileId)}`, deadline()); // as in editTelegramReply; covers the body too
  if (!res.ok) throw new Error(`photo fetch failed: ${res.status}`);
  const blob = await res.blob();
  if (blob && typeof blob.type === 'string' && blob.type.startsWith('image/')) return blob;
  return new Blob([blob], { type: mime || 'image/jpeg' });
}

// applyTGPhoto fetches a sealed photo and logs the meal the AI reads from it,
// through the SAME food-AI path the app's photo upload uses (no duplicate logic).
// Per the med-vcv design, every failure — an expired file_id, a missing key, a
// photo with no food — is answered and ACKED, never retried forever: a re-drain
// would re-pull the bytes and re-bill the provider for a result that will not
// improve. Idempotent on the happy path via per-item `tg-<eventId>-<i>` ids.
export async function applyTGPhoto(event, eventId, { foodAI, verbosity = 'detailed', now = Date.now, editReply = editTelegramReply, fetchPhoto = fetchTelegramPhoto }) {
  // ...rest, not (text, opts): a plain confirmation must call editReply with
  // exactly two arguments, the shape every other caller and stub expects.
  const reply = async (text, ...rest) => {
    try {
      await editReply(event.reply_message_id, text, ...rest);
    } catch (e) {
      console.warn('[inbox] could not update the Telegram reply', e);
    }
  };
  // Backdated to when the photo was SENT — at_unix is the message's own Telegram
  // date, not webhook arrival (drain rule 4) — like every other command.
  const atIso = new Date(event.at_unix * 1000).toISOString();

  let blob;
  try {
    blob = await fetchPhoto(event.file_id, event.mime);
  } catch (e) {
    // Do not log the file_id — it is message-derived. Ack (return) rather than
    // stall the mailbox on an expired handle.
    console.warn('[inbox] could not fetch the Telegram photo', e && e.message);
    await reply('📷 Couldn\'t fetch that photo — try sending it again.');
    return;
  }

  let result;
  try {
    result = await foodAI.parseMealFromPhoto(blob, {
      eatenAt: atIso,
      caption: event.caption,
      recordIdFor: (i) => `tg-${eventId}-${i}`,
    });
  } catch (e) {
    if (e && e.code === 'no_api_key') {
      await reply('🔑 To log food from a photo, add an OpenAI key in Settings → AI & integrations (or the trial AI is unavailable right now).');
      return;
    }
    if (e && e.code === 'trial_consent_required') {
      await replyTrialConsent(reply, e);
      return;
    }
    console.warn('[inbox] could not parse the Telegram photo', e && e.code);
    await reply('📷 I couldn\'t spot any food in that photo.');
    return;
  }

  await reply(confirmationText({ kind: 'food' }, result, verbosity));
}

const CLAIM_RETRY_MS = 5000;

// A page that failed on a claimed message (storage full) leaves it alone for
// this long, or its next polls would renew the claim and no other device would
// ever get the message. The claim's time plus one look of a hidden page, whose
// timers fire about once a minute.
const CLAIM_PAUSE_MS = INBOX_CLAIM_TTL_MS + 75000;
const claimPausedUntil = new Map(); // eventId -> performance.now()

// Answers of runs whose saves could not be uploaded yet: eventId -> sends it.
const unsent = new Map();

// stopIfReset ends the run once "Reset local sync" wiped the store under it, in
// any tab (bd med-rxhu): what it saved is gone, so it must not answer "Done", nor
// save a second reading that the next pass would save again. The message stays
// queued and the next pass runs it from the start. Asked again after a write with
// `mayHaveLanded`: a write that crossed the wipe may be in the new store, which
// lost the run's mark. The mark is put back then, and the next pass answers "may
// not have been saved" instead of saving twice.
async function stopIfReset(run, mayHaveLanded) {
  if (!run || !(await run.wiped())) return;
  if (mayHaveLanded) await mayHaveLanded();
  throw inboxHeldError();
}

const markWrote = (records, run, now) => records.put(TG_AGENT_MARKER_TYPE, {
  recordId: run.markerId, clientTs: now(), deleted: false, startedAt: run.startedAt, wrote: true, ...(run.attempts ? { attempts: run.attempts } : {}),
});

// keepClaim renews the running message's claim (bd med-w6gx.62), or throws and
// ends the run when another page may have it, or after a reset. With `closed` it is the fence in
// front of the first tool write, or of the reply when there was none. Without an
// answer it asks again until the last one is too old to trust. Past the fence
// nobody can take the run over, so it goes on whatever the answer.
async function keepClaim(run, { closed = false } = {}) {
  await stopIfReset(run);
  if (!run || !run.claim) return;
  if (run.closed) {
    await run.claim(run.eventId).catch(() => {});
    return;
  }
  while (!run.lost) {
    const askedAt = performance.now();
    // A claimed message whose route is missing now is a deploy, not an answer.
    const state = await run.claim(run.eventId, { closed }).catch(() => 'unsupported');
    if (state === 'mine') {
      run.claimedAt = askedAt;
      run.closed = closed;
      return;
    }
    if (state !== 'unsupported' || performance.now() - run.claimedAt >= INBOX_CLAIM_TRUST_MS) run.lost = true;
    else await new Promise((resolve) => { setTimeout(resolve, CLAIM_RETRY_MS); });
  }
  throw inboxHeldError();
}

// applyTGText hands a free-text message to the drain-time AI agent (bd
// med-vcv.2): the agent runs an OpenAI tool-loop over the MCP catalog with the
// user's own key and returns a plain-text answer, which becomes the edited
// reply. A failed run is answered and acked, never re-run; only a run that was
// INTERRUPTED (no reply on its marker) before any tool write gets one retry —
// see the marker rule below (bd med-ramv).
export async function applyTGText(event, eventId, { agent, records, verbosity = 'detailed', now = Date.now, editReply = editTelegramReply, claim = claimInboxEvent, taps = async () => [], watch = async () => async () => false, flush = async () => true, timeZone = defaultTimeZone() }) {
  const sendUnsent = unsent.get(eventId);
  if (sendUnsent) {
    unsent.delete(eventId);
    return sendUnsent(); // throws after a reset; the pass after that starts anew
  }
  const wiped = await watch(); // before the marker is read
  // ...rest, not (text, opts): a plain confirmation must call editReply with
  // exactly two arguments, the shape every other caller and stub expects.
  const reply = async (text, ...rest) => {
    try {
      await editReply(event.reply_message_id, text, ...rest);
    } catch (e) {
      console.warn('[inbox] could not update the Telegram reply', e);
    }
  };

  const markerId = `tgtext-${eventId}`;
  const sentMs = event.at_unix ? event.at_unix * 1000 : now();
  // "Not saved. Try again" must not be about a dose that is there by now.
  const checked = async (text, calls) => ((text === TG_NOT_SAVED_TEXT || text.startsWith(EARLY_QUESTION)) && await plannedDoseTaken({ sentMs, calls }, { records, taps }) ? TG_UNSURE_TEXT : text);

  // At-most-once: if a prior drain already ran the agent for this event (even
  // one whose ops flush then failed and re-queued the event), do not run it
  // again — re-running a non-idempotent, billed loop is strictly worse than
  // trusting the pending ops to flush on their own. The marker is
  // deterministic, so writing it is itself idempotent, and it rides the same
  // pending batch as the agent's writes.
  //
  // But the marker is written BEFORE the agent runs, so this branch must still
  // ANSWER (bd med-3q8.3). Returning silently is what left "⏳ Queued" dangling
  // forever whenever a run was cut short between the marker and its reply — a
  // closed tab, a reload, a throw in the drain: the event then acked on the next
  // drain having said nothing. `marker.reply` is the text the completed run
  // sent; re-issuing it is a no-op server-side (Telegram's "message is not
  // modified", telegram.go EditReply). No text means the run never finished.
  const marker = (await records.list(TG_AGENT_MARKER_TYPE)).find((r) => !r.deleted && r.recordId === markerId);

  let attempts = 0;
  let remember = null; // set once the assistant has answered
  // Every terminal answer goes through here so the marker remembers it. Same
  // ...rest passthrough as `reply` — the trial-consent path carries a scope.
  // A run that saved nothing closes the claim first, like a save does: from here
  // on nobody runs the message again, however long this page sleeps before the
  // edit below, so its answer cannot land on another page's "Done". When the
  // claim is lost this throws: no reply, and no ack either.
  // The same after a reset.
  // What the run saved is uploaded before the answer is stored or sent: a reset
  // could still wipe it, and the stored answer can reach the server in an earlier
  // batch than the saves. Not uploaded: the page keeps the answer for its next
  // pass (`unsent`); if it goes away, the marker still says `wrote` only.
  // The one place every "Not saved" passes, so also the one that checks it, last:
  // the look at the mailbox takes time, so a reset is asked for again after it.
  const finalReply = async (answered, ...rest) => {
    await stopIfReset(run);
    if (!run.closed) await keepClaim(run, { closed: true });
    if (run.wroteFlag) {
      const flushed = await flush();
      await stopIfReset(run);
      if (!flushed) {
        unsent.set(eventId, () => finalReply(answered, ...rest));
        throw inboxHeldError({ paused: true });
      }
    }
    const text = await checked(answered, run.calls);
    await stopIfReset(run);
    await records.put(TG_AGENT_MARKER_TYPE, {
      recordId: markerId,
      clientTs: now(),
      deleted: false,
      reply: text,
      replyScope: (rest[0] && rest[0].trialConsentScope) || '',
      ...(attempts ? { attempts } : {}),
    });
    // After the marker: a page that dies here loses a memory, not its answer.
    if (remember) await remember(text).catch((e) => console.warn('[inbox] could not store the conversation', e));
    await stopIfReset(run);
    await reply(text, ...rest);
  };

  if (marker) {
    if (marker.reply) {
      // replyScope rides along so a replayed trial-consent refusal keeps its
      // "Allow trial AI" button — the text says "Tap Allow", so re-issuing it
      // button-less would point at nothing. Absent for every other answer,
      // which must stay a two-argument edit.
      // A stored "Not saved" may be from hours ago, so it is checked again (bd
      // med-8mv2). ponytail: the marker does not keep which medicine was refused,
      // so only a dose marked since the message counts, not one from just before.
      // A question names "today's" dose: on another day the plain text stands in.
      const day = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone });
      const old = marker.reply.startsWith(EARLY_QUESTION) && day(marker.clientTs) !== day(now());
      await reply(await checked(old ? TG_NOT_SAVED_TEXT : marker.reply, []), ...(marker.replyScope ? [{ trialConsentScope: marker.replyScope }] : []));
      return;
    }
    // No reply: the run died before answering (iOS suspended the page, a reload,
    // a throw) — or it is still going in another tab.
    // 1. Lease (still needed next to the claim below: a tab of an older version
    //    does not claim): startedAt is the (re)start time on THIS clock — not
    //    clientTs, which the sync port skew-corrects to server time and bumps
    //    past the previous version, so it would mis-age the lease on a skewed
    //    device. A startedAt further in the future than the lease (the clock jumped
    //    back) is stale too, or the event would wait skew + 2 min. Throwing
    //    leaves the event queued and un-acked for a later drain (drain rule 1).
    const age = now() - marker.startedAt;
    if (typeof marker.startedAt === 'number' && age < TG_AGENT_LEASE_MS && age >= -TG_AGENT_LEASE_MS) throw inboxHeldError();
  }

  // The claim (bd med-w6gx.62): before anything is written or answered, also
  // before the rules below, whose texts are wrong while another page still runs
  // this message. No usable answer counts as "not mine"; the next poll asks again.
  const run = { eventId, sentMs, claim, wiped, claimedAt: performance.now(), closed: false, lost: false, markerId, attempts, startedAt: 0, wroteFlag: null, writes: 0, seenWrites: 0, savedDoses: new Set(), calls: [], called: false, preference: false, exhausted: false };
  const state = await claim(eventId).catch((e) => { console.warn('[inbox] could not claim the message', e); return 'held'; });
  if (state === 'gone') return; // acked by the page that answered it
  if (state === 'abandoned') { // rule 2 below, for a run of another page
    run.claim = null;
    await finalReply(TG_UNSURE_TEXT);
    return;
  }
  // An older server has no claims: run as this app did before them, or the
  // message would wait for the next deploy.
  if (state === 'unsupported') run.claim = null;
  else if (state !== 'mine') throw inboxHeldError();

  if (marker) {
    // 0. Legacy: an older bundle's marker has no startedAt and never tracked
    //    wrote, so its run may already have logged something — a retry could
    //    duplicate a row. Terminal, never retried, and no "not saved".
    if (typeof marker.startedAt !== 'number') {
      await finalReply(TG_UNSURE_TEXT);
      return;
    }
    // 2. Wrote: its tool writes are already pending and flush with this drain;
    //    a second run would double-write and re-bill. Nobody knows whether it
    //    got to everything, so never "Done". ponytail: a mixed "log X and tell
    //    me Y" loses Y — a read-only re-run is the upgrade if asked.
    if (marker.wrote === true) {
      await finalReply(TG_UNSURE_TEXT);
      return;
    }
    // 4. Exhausted, and no write was ever started: certainly not saved.
    if ((marker.attempts || 0) >= 1) {
      await finalReply(TG_NOT_SAVED_TEXT);
      return;
    }
    // 3. Retry once, exactly as a first run.
    attempts = 1;
  }
  // Telegram counts in seconds, and the stock is the last count minus the doses
  // after it: this message goes after the messages stored from the same second.
  // Those lie in its first 100 ms (saidAt below), so a later count in the app stays
  // the newest and the day does not change.
  run.saidMs = [...await records.list('intake'), ...await records.list('stock')]
    .map((r) => Date.parse(r.taken_at || r.at))
    .reduce((last, ms) => (ms >= last && ms < sentMs + 100 ? ms + 1 : last), sentMs);
  Object.assign(run, { attempts, startedAt: now() });
  await records.put(TG_AGENT_MARKER_TYPE, { recordId: markerId, clientTs: run.startedAt, deleted: false, startedAt: run.startedAt, ...(attempts ? { attempts } : {}) });
  let answer;
  currentTGRun = run;
  try {
    answer = await agent.run(event.text, run.sentMs);
  } catch (e) {
    // The page that has the message now also has its reply.
    if (e && e.code === INBOX_HELD) throw e;
    const wrote = mayBeSaved(run);
    if (e && e.code === 'no_api_key' && !wrote) {
      await finalReply('🔑 To chat with the assistant, add an OpenAI key in Settings → AI & integrations (or the trial AI is unavailable right now).');
      return;
    }
    if (e && e.code === 'trial_consent_required') {
      await replyTrialConsent(finalReply, e, { wrote });
      return;
    }
    console.warn('[inbox] free-text agent failed', e && e.code);
    await finalReply(wrote ? TG_UNSURE_TEXT : TG_NOT_SAVED_TEXT);
    return;
  } finally {
    currentTGRun = null;
  }

  const verdict = savedVerdict(run, verbosity, await repeatedDoses(run, records));
  const own = verdict.fixed ? '' : withoutAppLines(answer || '');
  const nothing = verdict.nothing ? (run.preference && TG_NO_RECORD_LINE) || TG_NOTHING_LINE : '';
  // The app, not the model, says whether something was stored. An empty answer to
  // nothing stored is "Not saved".
  const said = verdict.text.startsWith(TG_DONE_TEXT) || verdict.fixed ? ''
    : ((answer || '').trim() || run.preference ? nothing : '') || (nothing ? '' : verdict.text);
  // What the next message's model reads: its own words also under generic, where
  // the sent text says too little to understand "the evening one", with the app's
  // line below them, or a made-up "logged" would be the truth an hour long (bd
  // med-wedn). The app's text instead where that overruled them. No line for a
  // save: the turns have no tool calls, so it would teach the model to claim one.
  remember = async (sent) => agent.remember?.(event.text, own ? own + (said && `\n\n${said}`) : sent, run.sentMs);
  const question = verdict.text === TG_NOT_SAVED_TEXT && await earlyQuestion(run, { records, verbosity, nowMs: now(), timeZone });
  if (question) {
    await finalReply(question);
    return;
  }
  // Doses marked before their time are named, in place of "Done" (bd med-8mv2).
  const early = verdict.text.startsWith(TG_DONE_TEXT) ? await earlyLines(run, { records, verbosity, nowMs: now(), timeZone }) : '';
  const once = verdict.text.endsWith(TG_ONCE) ? `\n${TG_ONCE.trim()}` : '';
  // Generic verbosity means no health value may cross Telegram (the same rule
  // reminders and command confirmations honour). A free-text answer can contain
  // readings the user asked to keep off chat, and we cannot reliably tell, so
  // fall back to a content-free text.
  // ponytail: blanket-suppress under generic rather than scrubbing the answer —
  // safe over clever; a greeting gets the "Nothing new was saved" text.
  if (verbosity === 'generic') {
    // Only a preference: with any data call the "may already be recorded" text
    // stays, because the run may have looked at a dose that is there.
    await finalReply((early && early + once) || verdict.text || (run.preference && !run.called ? TG_NOTED_TEXT : TG_NOTHING_SAVED_TEXT));
    return;
  }

  // The answer is cut first, the app's line never.
  const line = (early && early + once) || {
    [TG_DONE_TEXT]: TG_SAVED_LINE,
    [TG_DONE_TEXT + TG_ONCE]: TG_SAVED_LINE + TG_ONCE,
    [TG_ALREADY_TEXT]: TG_ALREADY_TEXT,
  }[verdict.text] || said;
  if (line) {
    const tail = `\n\n${line}`;
    const room = MAX_REPLY_RUNES - [...tail].length;
    await finalReply(own && room > 0 ? truncateRunes(own, room) + tail : line);
    return;
  }
  await finalReply((verdict.fixed && verdict.text) || TG_NOT_SAVED_TEXT);
}

// confirmDueIntakes confirms every PENDING dose due today up to `atMs` — the
// chat equivalent of tapping Confirm on the most recent reminder. Doses due
// later stay pending; confirming a dose you have not taken yet would be a lie
// the inventory count then inherits.
async function confirmDueIntakes({ intake, atMs }) {
  // Today's due doses only (intake.dueToday): an earlier day's missed dose is
  // not "my meds" now, and a later one has not been taken.
  const due = await materializing(() => intake.dueToday(atMs));

  let confirmed = 0;
  for (const i of due) {
    try {
      await intake.confirm(i.recordId, atMs);
      confirmed++;
    } catch (e) {
      // A dose acted on in the app after this message is not its to change.
      if (isStaleCallback(e)) continue;
      if (!(await isAlreadyApplied(e, intake, i.recordId))) throw e;
    }
  }
  return { confirmed };
}

// createInboxApplier returns the `apply` callback drainInbox expects: one
// decrypted event in, a domain write out. Unknown kinds are ignored rather than
// thrown — a newer relay may queue kinds this client predates, and stalling the
// whole drain on one of them would block the events it does understand.
//
// onOutOfDate defaults to the meds timeline's queued MT6 landing
// (features/meds.js, a classic-script global) when the app page has it: the
// drain often runs in the background, so it only queues the note and offers
// it in a toast — it never switches the open app away from what the user does.
const queueMedsOutOfDate = (info) => {
  if (typeof globalThis.queueMedsReminderOutOfDate === 'function') globalThis.queueMedsReminderOutOfDate(info);
};
// The free-text agent's router. canFloor false: the inbox drain may run before
// this page's first pull, so it never floors the account zone (bd
// med-wi09.19); the page's own router does once it has pulled.
//
// Its writes flag the running free-text marker `wrote` first (bd med-ramv):
// the marker put is awaited before the tool write, so it is durable in the
// local store first and any later local read sees `wrote`. Flag before write: a death between the two reads as
// "may not have been saved" on the next drain; flag after would double-write on the retry.
// putIfAbsent does not flag: it is the read paths' derived materialization
// (CLAUDE.md rule 12), idempotent by construction, so a retry cannot double it
// — flagging it would turn an interrupted question into "may not have been saved".
// The same first write tells the server (keepClaim): refused, nothing is written.
export function createInboxRouter(ctx, { records, now, timeZone }) {
  const flagWrote = () => {
    const run = currentTGRun;
    if (!run) return undefined;
    run.writes += 1;
    run.wroteFlag = run.wroteFlag || keepClaim(run, { closed: true }).then(() => markWrote(records, run, now));
    return run.wroteFlag;
  };
  const writing = (fn) => async (...args) => {
    const run = currentTGRun;
    await flagWrote();
    await stopIfReset(run);
    const res = await fn(...args);
    await stopIfReset(run, () => markWrote(records, run, now));
    return res;
  };
  // Which doses the run really recorded (repeatedDoses).
  const put = async (type, record, ...rest) => {
    const run = currentTGRun;
    const res = await records.put(type, record, ...rest);
    if (run && type === 'intake' && isMarked(record)) {
      run.savedDoses.add(String(record.recordId));
      assistantDoses.add(actKey(record));
    }
    return res;
  };
  // The stock number a dose or a restock changes on its medicine (stock.js, bd
  // med-vd9k). The other putIfUnchanged writes are like putIfAbsent above: a
  // read of the workouts re-points a session that way.
  const mirrorStock = writing((...args) => records.putIfUnchanged(...args));
  return createApiRouter(ctx, {
    records: {
      ...records, put: writing(put), del: writing(records.del),
      ...(records.update ? { update: writing(records.update) } : {}),
      putIfUnchanged: (type, ...rest) => (type === 'medication' ? mirrorStock : records.putIfUnchanged)(type, ...rest),
    },
    now, timeZone, origin: ORIGIN_EXTERNAL, via: 'telegram', canFloor: async () => false,
  });
}

const LOG_PAST = 'medications.log_past';

// reconcileChains (a phone notification's Take / Snooze, bd med-inf4.5): called
// as reconcileChains({ intake, reminders }, [slotMs]) after the slot action,
// in place of the Telegram tap's own relay chain calls (pass no-op
// rearmRefire / cancelRefire with it) — apishim's reconcileMedChains, the
// in-app action's. A Telegram tap passes none.
export function createInboxApplier(ctx, { records: recordsOverride, now = Date.now, editReply = editTelegramReply, rearmRefire = rearmMedRefire, cancelRefire = cancelMedRefire, onOutOfDate = queueMedsOutOfDate, reconcileChains = null, foodAI: foodAIOverride, activityAI: activityAIOverride, agent: agentOverride, prefs: prefsOverride, history: historyOverride, claim = claimInboxEvent, watch = recordsOverride ? undefined : watchReset, flush = recordsOverride ? undefined : () => flushConfirmed(ctx) } = {}) {
  // A Telegram-drained /bp must repaint an open BP screen (med-d5t.10), so this
  // is explicitly external even though that is already the default. deferFlush:
  // an applied event's writes only queue to 'pending'; drainInbox pushes them
  // once (chunked) via its post-apply flushConfirmed barrier, so a bulk .nxk
  // vitals_import stops emitting one /api/sync/ops POST per record (med-0ol.2).
  const records = recordsOverride || recordsPort(ctx, ORIGIN_EXTERNAL, { deferFlush: true });
  const timeZone = defaultTimeZone();
  // via telegram: confirm() here is the reminder callback (an open dose, only
  // when the tap is newer than its last explicit action).
  // Built on the account's zone — the pinned settings.timezone, which a tz-plan
  // approval also moves (the tracked zone) — never the device clock: acted()
  // stamps it on every confirm, and that stamp is the day's evidence zone (bd
  // med-wi09.12 N3). Read per event; one domain per zone.
  let intakeFor = null;
  async function accountTimeZone() {
    const general = await createSettingsDomain({ records, now, timeZone }).getGeneral().catch(() => null);
    return (general && general.timezone) || timeZone;
  }
  async function intakeDomain() {
    const tz = await accountTimeZone();
    if (!intakeFor || intakeFor.tz !== tz) intakeFor = { tz, domain: createIntakeDomain({ records, now, timeZone: tz, via: 'telegram' }) };
    return intakeFor.domain;
  }

  // The /food chain mirrors apishim's createApiRouter: settings → foodDb → food →
  // aiClient → foodAI. All are pure over the ports the applier already has, so
  // the NL parse reuses exactly the UI's meal-logging path (no duplicate logic).
  // Tests inject foodAIOverride to stub the provider call.
  const foodAI = foodAIOverride || (() => {
    const settings = createSettingsDomain({ records, now, timeZone });
    const foodDb = createFoodDbClient({ settingsDomain: settings });
    const food = createFoodDomain({ records, now, timeZone, foodDb });
    return createFoodAIDomain({ aiClient: createAIClient({ settingsDomain: settings, deviceStore: deviceValues }), foodDomain: food, now });
  })();

  // The /activity chain: settings → aiClient → activityAI. The parsed activity
  // logs a manual mi-band row via the workout domain — the same createMiBand the
  // command bundle wires below. Tests inject activityAIOverride to stub the parse.
  const activityAI = activityAIOverride || (() => {
    const settings = createSettingsDomain({ records, now, timeZone });
    return createActivityAIDomain({ aiClient: createAIClient({ settingsDomain: settings, deviceStore: deviceValues }) });
  })();

  // The self-refining note port: the agent reads it into its prompt each turn
  // and appends durable phrasing mappings via remember_preference (med-vcv.3).
  // Tests inject prefsOverride to stub the vault boundary.
  const prefs = prefsOverride || makeTGPrefsPort(records, now);

  // The rolling transcript port: the agent reads the recent turns into its
  // prompt and appends each completed exchange (med-48x). Tests inject
  // historyOverride to stub the vault boundary.
  const history = historyOverride || makeTGHistoryPort(records, now);

  // The free-text agent routes through the SAME apishim router + MCP responder
  // the cloud UI and MCP connector use, so a message-driven write is one code
  // path with the app (med-vcv.2). Tests inject agentOverride to stub the loop.
  const agent = agentOverride || (() => {
    const settings = createSettingsDomain({ records, now, timeZone });
    const router = createInboxRouter(ctx, { records, now, timeZone });
    // The time is the message's, not a late drain's; also on a device whose clock
    // is behind, where the smaller of the two would refuse "today 19:10" as ahead.
    // Each write call is two milliseconds after the one before, so that a count and a
    // dose told after it keep their order; a first refill stores two rows (stock.js).
    const saidAt = () => (currentTGRun ? currentTGRun.saidMs + 2 * currentTGRun.calls.length : now());
    const dispatcher = createDispatcher({ router, now, saidAt });
    const aiClient = createAIClient({ settingsDomain: settings });
    return createTGAgent({ chat: (a) => aiClient.chat(a), dispatcher, prefs, history, onEvent: noteTGEvent, checkIn: () => keepClaim(currentTGRun) });
  })();

  return async function apply(event, eventId) {
    if (!event) return;
    if (event.kind === VITALS_IMPORT) {
      // Server-parsed NXK streams sealed as one event (upload or Telegram .nxk).
      // Every stream upserts by a deterministic natural key, so the barrier's
      // replay-on-failed-flush is a no-op — no per-event marker needed. The
      // server already sent any user-facing ack (bot path), so there is no reply.
      const vitals = createVitalsDomain({ records, now, timeZone });
      await vitals.importSamples({
        sleep: event.sleep,
        hr: event.hr,
        spo2: event.spo2,
        stress: event.stress,
        daystats: event.daystats,
        workouts: event.workouts,
      });
      return;
    }
    if (event.kind === TG_COMMAND) {
      const reminders = createRemindersDomain({ records, now });
      const { verbosity } = await reminders.getDeliveryPref();
      // The workout domain stamps its ad-hoc session from its own clock, so
      // build it on the message's SENT time (drain rule 4) — a /workout texted at
      // 11pm and drained after midnight still lands on the day it was sent,
      // matching how /bp backdates via atIso.
      const sentMs = event.at_unix * 1000;
      await applyTGCommand(event, eventId, {
        bp: createBPDomain({ records, now, timeZone }),
        weight: createWeightDomain({ records, now, timeZone }),
        notes: createNotesDomain({ records, now }),
        intake: await intakeDomain(),
        foodAI,
        activityAI,
        workout: createWorkoutDomain({ records, now: () => sentMs, timeZone }),
        records,
        verbosity,
        now,
        editReply,
      });
      return;
    }
    if (event.kind === TG_PHOTO) {
      const reminders = createRemindersDomain({ records, now });
      const { verbosity } = await reminders.getDeliveryPref();
      await applyTGPhoto(event, eventId, { foodAI, verbosity, now, editReply });
      return;
    }
    if (event.kind === TG_TEXT) {
      const reminders = createRemindersDomain({ records, now });
      const { verbosity } = await reminders.getDeliveryPref();
      if (performance.now() < claimPausedUntil.get(eventId)) throw inboxHeldError({ paused: true });
      try {
        const taps = async () => {
          const key = await readInboxKey(ctx, { records });
          return key ? (await listInboxEvents(ctx, key)).map((e) => e.event) : [];
        };
        await applyTGText(event, eventId, { agent, records, verbosity, now, editReply, claim, taps, watch, flush, timeZone: await accountTimeZone() });
      } catch (e) {
        if (e && e.code === INBOX_HELD) throw e;
        console.error('[inbox] free-text message failed, leaving it to another page', eventId, e);
        claimPausedUntil.set(eventId, performance.now() + CLAIM_PAUSE_MS);
        throw inboxHeldError({ paused: true }); // later texts wait too: they may refer to this one
      }
      return;
    }
    if (event.kind === WORKOUT_SESSION_ACTION) {
      // The tap acts on the deterministic session-<groupId>-<date> slot; the
      // workout domain stamps snoozed_until from the server tap time (like meds),
      // so build it on that instant.
      const atMs = event.at_unix * 1000;
      await applyWorkoutSessionAction(event, {
        workout: createWorkoutDomain({ records, now: () => atMs, timeZone }),
        editReply,
      });
      return;
    }
    if (event.kind === MEASURE_REMINDER_ACTION) {
      // The tap mutes the shared BP/weight reminder pref; the reminders domain
      // stamps snoozed_until from the server tap time (like meds), so build it
      // on that instant. A Skip's slot is read in the account's zone, the one
      // the horizon (cloud/js/reminders.js) lays the slots out in.
      const atMs = event.at_unix * 1000;
      await applyMeasureReminderAction(event, {
        reminders: createRemindersDomain({ records, now: () => atMs }),
        timeZone: await accountTimeZone(),
        editReply,
      });
      return;
    }
    if (event.kind !== INTAKE_SLOT_ACTION) {
      console.warn('[inbox] ignoring unknown event kind', event && event.kind);
      return;
    }
    if (event.action !== 'confirm' && event.action !== 'snooze') {
      console.warn('[inbox] ignoring unknown action', event.action);
      return;
    }
    const reminders = createRemindersDomain({ records, now });
    // verbosity only affects the cosmetic receipt text — never gate the confirm
    // data-write on this read: a rejected pref read falls back to generic.
    const { verbosity, delivery } = await reminders.getDeliveryPref().catch(() => ({ verbosity: 'generic', delivery: 'webpush' }));
    const intake = await intakeDomain();
    const result = await applyIntakeSlotAction(event, { intake, records, now, verbosity, delivery, editReply, rearmRefire, cancelRefire, onOutOfDate });
    if (reconcileChains) {
      try {
        await reconcileChains({ intake, reminders }, [event.slot_unix * 1000]);
      } catch (e) {
        // The writes stand; the retry only reconciles again (applyIntakeSlotAction's e.taken).
        if (e && typeof e === 'object') {
          if (result.taken.length) e.taken = result.taken;
          if (result.wrote) e.wrote = result.wrote;
        }
        throw e;
      }
    }
    return result;
  };
}
