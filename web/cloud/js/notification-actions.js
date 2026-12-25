// The page half of a phone notification's Take / Snooze 30 min (bd med-inf4.5,
// epic med-inf4 G). The vault key lives in page memory, so the shell only
// queues a press; the unlocked page replays it here into the vault the way it
// replays a Telegram tap: one applyIntakeSlotAction per press (exact occId,
// taken_at = the press, stale_callback for a dose acted on in the app after
// it), then notifications.ackActions. reminders.js recomputeAndPush calls
// drainNotificationActions first, behind the shell gate (supportsActions), so
// the schedule built right after reads the replayed doses.
//
// The queue is the shell's: a trust boundary. A press with an id but outside
// the grammar below is acked and dropped; one with no id (or a non-object) is
// skipped, the shell drops those on read (Archie's ruling, med-inf4.6 / .8).
// The warning names only a reason code.
//
// BP / weight (bd med-inf4.18): a press whose tag is `bp:<slotUnix>` /
// `wt:<slotUnix>` (MEASURE_TAG_RE, digits equal to slotUnix) is a measure
// press: Snooze 30 min or Skip, medIds ignored. It mutes the reminder pref
// (snoozed_until = press + 30 min; Skip: dont_remind_until = slot + 12 h,
// domain skipMeasureSlot) instead of a dose; the schedule built after it
// brings a snoozed reminder back (domain snoozeEnds). Every other press keeps
// the dose grammar exactly.
import { createInboxApplier, INTAKE_SLOT_ACTION } from './inbox-apply.js';
import { reconcileMedChains } from './apishim.js';
import { cancelMedRefire, rearmMedRefire, cancelReminderRefire, MEASURE_TAG_RE } from './reminders.js';
import { recordsPort, requestFreshDrain } from './sync.js';
import { createRemindersDomain } from '../../domain/reminders.js';

const SNOOZE_MINUTES = 30; // the button reads "Snooze 30 min"
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MED_IDS = 50;

// The measure tag of a press ([, 'bp' | 'wt', digits]), or null.
const measureTag = (a) => (typeof a.tag === 'string' ? MEASURE_TAG_RE.exec(a.tag) : null);

// The reason a queued press is refused, or '' when it is well formed. nowUnix:
// the drain's clock, the bound of a press time (a clock ahead is clamped).
// The rules of a Take stand once more in the Android shell (Notifications.isTake: what its
// widget counts as taken); both read tests/fixtures/queued-takes.json. Change them together.
export function refuseReason(a, nowUnix = Infinity) {
  if (!a || typeof a !== 'object') return 'not_object';
  if (typeof a.id !== 'string' || !ID_RE.test(a.id)) return 'bad_id';
  const measure = measureTag(a);
  if (measure) {
    if (a.action !== 'snooze' && a.action !== 'skip') return 'measure_bad_action';
    if (!Number.isInteger(a.slotUnix) || a.slotUnix <= 0) return 'bad_slot';
    if (Number(measure[2]) !== a.slotUnix) return 'measure_slot_mismatch';
    if (!Number.isInteger(a.atUnix) || a.atUnix <= 0) return 'bad_at';
    // A reminder is pressed after its slot fired: a later slot (than the
    // press, or than now) would let a Skip mute reminders far ahead.
    if (a.slotUnix > Math.min(a.atUnix, nowUnix)) return 'measure_slot_ahead';
    return '';
  }
  if (a.action !== 'take' && a.action !== 'snooze') return 'bad_action';
  if (!Number.isInteger(a.slotUnix) || a.slotUnix <= 0) return 'bad_slot';
  if (!Number.isInteger(a.atUnix) || a.atUnix <= 0) return 'bad_at';
  if (!Array.isArray(a.medIds) || a.medIds.length < 1 || a.medIds.length > MAX_MED_IDS) return 'bad_med_ids';
  if (!a.medIds.every((m) => typeof m === 'string' && m.length >= 1 && m.length <= 64)) return 'bad_med_ids';
  return '';
}

// Single-flight per page: a call while a drain runs joins it and makes it run
// once more, so a press queued mid-drain is not left for the next open.
let running = null;
let again = false;

// True while the last drain kept its presses queued for want of a fresh pull;
// cloud-boot replays them after the next pull that reaches the tail.
let held = false;
export const heldForPull = () => held;

// Press ids whose failed Take this page has already shown. After a lost ack
// only the ack is retried: no second dialog (a reload may show it once more),
// and no replay, which could log a dose the user has since logged by hand.
const reported = new Set();

// opts: { local } the LocalNotifications capability (already gated), { records }
// the port (local mode passes its own; an account uses its sync port), relay
// (false in local mode: no relay chain to reconcile), now (tests), fresh (an
// account's pull gate, below; tests pass their own).
export function drainNotificationActions(ctx, opts) {
  if (running) {
    again = true;
    return running;
  }
  // Resolves to the number of dose writes the presses made (inbox-apply's
  // wrote; a no-op replay is 0). bd med-inf4.11: a device-only recompute that
  // wrote any still PUTs the relay.
  running = (async () => {
    let wrote = 0;
    do {
      again = false;
      wrote += (await drainOnce(ctx, opts)) || 0;
    } while (again);
    return wrote;
  })().finally(() => { running = null; });
  return running;
}

async function drainOnce(ctx, { local, records, relay = true, now = Date.now, fresh = relay ? () => requestFreshDrain(ctx) : null }) {
  held = false;
  let queued;
  try {
    queued = await local.actions();
  } catch (e) {
    console.warn('[notifications] reading queued actions failed', e);
    return;
  }
  if (!Array.isArray(queued) || !queued.length) return;
  // An account writes only on a current mirror (the pulledThisSession rule,
  // docs/cloud-mode.md): a Take on a stale copy would rewrite the medication
  // record over another device's edit (stock mirror) and cancel the relay
  // chain of a dose another device undid. The drain runs on resume, on a
  // live press and on an offline boot, before any pull lands, so it pulls
  // first. No tail reached (offline, failed, forced snapshot pending): the
  // presses stay queued, unacked, for the next drain. Local mode has no
  // server to pull from.
  if (fresh && !(await fresh())) {
    held = true;
    console.warn('[notifications] no fresh pull; queued actions kept for the next drain');
    return;
  }

  const port = records || recordsPort(ctx);
  const apply = createInboxApplier(ctx, {
    records: port,
    now,
    editReply: async () => {}, // no Telegram message behind a phone press
    // No Telegram re-fire from a phone press (telegram.go RescheduleRelayRefire
    // inserts one where no chain exists): the slot is reconciled like an
    // in-app action instead, and only where there is a relay.
    rearmRefire: () => {},
    cancelRefire: () => {},
    // The MT6 toast speaks of Telegram; a phone Take gets the WD17 dialog
    // below instead, a phone Snooze nothing.
    onOutOfDate: () => {},
    reconcileChains: relay
      ? ({ intake, reminders }, slots) => reconcileMedChains({ intake, reminders, cancelMedRefire, rearmMedRefire }, slots)
      : null,
    // Never used for an intake slot action; set so none is built per drain.
    foodAI: {}, activityAI: {}, agent: {},
  });

  const ack = [];
  const taken = [];
  // slot:med → a dose a Take did not log (WD17). Keyed by dose, so two presses
  // for one dose count once and a press that lands clears an earlier miss.
  const missed = new Map();
  const missedPresses = [];
  let wrote = 0;
  for (const a of queued) {
    const reason = refuseReason(a, Math.floor(now() / 1000));
    if (reason) {
      console.warn('[notifications] queued action refused:', reason);
      // Any string or numeric id goes back as the shell sent it (never logged).
      // No id → no handle under the v1 ack contract (removal by id); it stays,
      // and the warning surfaces it on each drain.
      if (a && typeof a === 'object' && (typeof a.id === 'string' || Number.isFinite(a.id))) ack.push(a.id);
      continue;
    }
    if (reported.has(a.id)) {
      ack.push(a.id);
      continue;
    }
    // Never a taken_at in the future: a clock ahead at the press is clamped
    // to this drain's now (confirm() refuses a dose already TAKEN, so a
    // re-drain cannot move it).
    const atUnix = Math.min(a.atUnix, Math.floor(now() / 1000));
    const measure = measureTag(a);
    if (measure) {
      try {
        wrote += await applyMeasurePress(measure[1] === 'bp' ? 'bp' : 'weight', a, atUnix * 1000, { records: port, now, relay });
        ack.push(a.id);
      } catch (e) {
        // Left queued: a replay writes the same values.
        console.warn('[notifications] queued action not applied, kept for the next drain', e && e.code);
      }
      continue;
    }
    try {
      const res = await apply({
        kind: INTAKE_SLOT_ACTION,
        action: a.action === 'take' ? 'confirm' : 'snooze',
        slot_unix: a.slotUnix,
        medication_ids: a.medIds,
        at_unix: atUnix,
        snooze_minutes: SNOOZE_MINUTES,
      });
      // Only this attempt's writes: a re-drain of a press that already landed
      // (a lost ack, a reload) writes nothing and shows nothing.
      for (const t of (res && res.taken) || []) {
        taken.push({ ...t, atMs: atUnix * 1000 });
        missed.delete(`${a.slotUnix}:${t.medId}`);
      }
      const notLogged = (res && res.notLogged) || []; // empty for a Snooze
      if (notLogged.length) {
        for (const m of notLogged) missed.set(`${a.slotUnix}:${m.medId}`, { ...m, slotMs: a.slotUnix * 1000, atMs: atUnix * 1000 });
        missedPresses.push(a.id);
      } else ack.push(a.id);
      wrote += (res && res.wrote) || 0;
    } catch (e) {
      // Left queued: the next drain applies it again (idempotent by occId).
      // Doses this attempt took before the throw stand, so they get their
      // receipt now; the retry finds them settled and never lists them again.
      wrote += (e && e.wrote) || 0;
      for (const t of (e && Array.isArray(e.taken) ? e.taken : [])) taken.push({ ...t, atMs: atUnix * 1000 });
      console.warn('[notifications] queued action not applied, kept for the next drain', e && e.code);
    }
  }
  // Shown before the ack: a page that dies in between shows it again instead of
  // losing it. While it cannot be shown the presses stay queued, unacked.
  if (!missed.size || await reportNotLogged([...missed.values()], port, now())) {
    for (const id of missedPresses) {
      reported.add(id);
      ack.push(id);
    }
  }
  if (ack.length) {
    try {
      await local.ackActions(ack);
    } catch (e) {
      console.warn('[notifications] ack failed; the next drain re-applies (no-op)', e);
    }
  }
  if (taken.length) showReceipt(taken);
  return wrote;
}

// One measure press on the reminders domain built on the press time (as
// inbox-apply does for a Telegram tap), so a replay writes the same values.
// Resolves to 1 when it wrote, else 0. A Snooze whose end has already passed
// at the drain writes nothing. No receipt:
// the next reminder shows what it did. Skip also ends the slot's Telegram
// chain where there is a relay (the call an in-app reading makes).
async function applyMeasurePress(kind, a, atMs, { records, now, relay }) {
  const reminders = createRemindersDomain({ records, now: () => atMs });
  const before = await (kind === 'bp' ? reminders.getBPStatus() : reminders.getWeightStatus());
  if (a.action === 'snooze') {
    const until = atMs + SNOOZE_MINUTES * 60000;
    if (until <= now() || before.snoozed_until === until) return 0;
    await (kind === 'bp' ? reminders.snoozeBPReminder(until - atMs) : reminders.snoozeWeightReminder(until - atMs));
    return 1;
  }
  // Written however late (bead acceptance 3/4: max(stored, slot + 12 h)).
  const after = await reminders.skipMeasureSlot(kind, a.slotUnix * 1000);
  if (relay) cancelReminderRefire(a.tag);
  return after.dont_remind_until !== before.dont_remind_until ? 1 : 0;
}

const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// Kit RT1 / RT2 (screens-repeat-reminders.html): the TD2 toast shape. One dose
// names it (the app is unlocked); several read "N doses taken". The small line
// is the press time; presses at different minutes read "From notifications".
// Undo is the timeline's own write (meds.js _tlAct: POST /api/doses/act undo
// through the UI router, optimistic), on exactly the doses this drain took.
export function receiptCopy(taken) {
  const n = taken.length;
  const title = n === 1 ? `${taken[0].name || 'Medication'} taken` : `${n} doses taken`;
  const times = new Set(taken.map((t) => hhmm(t.atMs)));
  const detail = times.size === 1 ? `From the notification · ${[...times][0]}` : 'From notifications';
  return { title, detail };
}

// Kit WD17 (screens-meds-widget.html): the doses a phone Take did not log.
// The queued press does not say whether it came from the widget or a
// notification, so the text does not either. It speaks of the press and sends
// the user to look first: a dose logged by hand names no slot, so it cannot be
// told apart from a missing one. A time off today carries its weekday, from 7
// days on its date. `note` ({ lead, text }) stands over the timeline after
// Open Meds, when the dialog and its list are gone.
export function notLoggedCopy(items, nowMs) {
  const midnight = (ms) => new Date(ms).setHours(0, 0, 0, 0);
  const day = (ms) => {
    const days = Math.abs(Math.round((midnight(nowMs) - midnight(ms)) / 86400000)); // rounded over a DST change
    const d = new Date(ms);
    if (!days) return '';
    return days < 7 ? d.toLocaleDateString('en-US', { weekday: 'short' })
      : `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'short' })}`;
  };
  const dose = (m) => [m.name || 'Medication', day(m.slotMs), hhmm(m.slotMs)].filter(Boolean).join(' ');
  const presses = new Set(items.map((m) => `${day(m.atMs) && ` on ${day(m.atMs)}`} at ${hhmm(m.atMs)}`));
  const pressed = `You pressed Take${presses.size === 1 ? [...presses][0] : ''}, but`;
  const reason = new Set(items.map((m) => m.reason)).size === 1 ? items[0].reason : 'open';
  if (items.length === 1) {
    const why = {
      unresolved: 'this dose is no longer in your schedule',
      stale: 'this dose was changed in the app after that and is still open',
      open: 'it could not be logged',
    }[reason];
    const title = `Take not logged for ${dose(items[0])}`;
    return {
      title,
      body: `${pressed} ${why}. Look in Meds first: if you took it and it is not marked taken, log it.`,
      note: { lead: `${title}.`, text: 'If the dose is not marked taken below, log it.' },
    };
  }
  const why = {
    unresolved: 'these doses are no longer in your schedule',
    stale: 'these doses were changed in the app after that and are still open',
    open: 'these doses could not be logged',
  }[reason];
  const list = items.slice(0, 4).map(dose).join(', ') + (items.length > 4 ? ` and ${items.length - 4} more` : '');
  const title = `Take not logged for ${items.length} doses`;
  return {
    title,
    body: `${pressed} ${why}: ${list}. Look in Meds first: if you took any that are not marked taken, log them.`,
    note: { lead: `${title}:`, text: `${list}. Log any you took that are not marked taken below.` },
  };
}

// Shows WD17 once for the whole drain. False when it cannot be shown now: no
// dialog on this page, the first-run screen is up, or the page is hidden (the
// OS may kill it unseen; the visibilitychange recompute in cloud-boot.js and
// local-policy.js drains again when it is shown). Never logs a dose.
async function reportNotLogged(items, records, nowMs) {
  const win = globalThis;
  // From the records, not the projection: an archived med has no dose there.
  const meds = await records.list('medication').catch(() => []);
  if (typeof win.safeConfirm !== 'function' || win.WGFirstRun?.isActive?.() || win.document?.visibilityState === 'hidden') return false;
  const nameOf = new Map(meds.map((m) => [String(m.recordId), m.name]));
  const { title, body, note } = notLoggedCopy(items.map((m) => ({ ...m, name: nameOf.get(m.medId) })), nowMs);
  const { medId, slotMs } = items[0];
  win.safeConfirm(body, (open) => {
    if (open) win.showMedsReminderOutOfDate({ medId, scheduled: new Date(slotMs).toISOString(), note });
  // focusCancel: it can open over a form being typed in; Enter must not leave it for Meds.
  }, { title, icon: 'pill', tone: 'danger', destructive: false, focusCancel: true, cancelLabel: 'Close', confirmLabel: 'Open Meds' });
  return true;
}

function showReceipt(taken) {
  const win = globalThis;
  if (typeof win.safeToast !== 'function') return;
  const { title, detail } = receiptCopy(taken);
  const occIds = taken.map((t) => t.occId);
  const opts = { detail, duration: 8000, tapPause: true };
  if (typeof win._tlAct === 'function') opts.action = { label: 'Undo', onClick: () => win._tlAct('undo', [{ occIds }]) };
  win.safeToast(title, 'success', opts);
}
