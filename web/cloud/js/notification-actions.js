// The page half of a phone notification's Take / Snooze 30 min (bd med-inf4.5,
// epic med-inf4 G). The vault key lives in page memory, so the shell only
// queues a press; the unlocked page replays it here into the vault the way it
// replays a Telegram tap: one applyIntakeSlotAction per press (exact occId,
// taken_at = the press, stale_callback for a dose acted on in the app after
// it), then notifications.ackActions. reminders.js recomputeAndPush calls
// drainNotificationActions first, behind the shell gate (supportsActions), so
// the schedule built right after reads the replayed doses.
//
// The queue is the shell's: a trust boundary. A press outside the grammar
// below is acked and dropped, and the warning names only a reason code.
import { createInboxApplier, INTAKE_SLOT_ACTION } from './inbox-apply.js';
import { reconcileMedChains } from './apishim.js';
import { cancelMedRefire, rearmMedRefire } from './reminders.js';
import { recordsPort } from './sync.js';

const SNOOZE_MINUTES = 30; // the button reads "Snooze 30 min"
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MED_IDS = 50;

// The reason a queued press is refused, or '' when it is well formed.
export function refuseReason(a) {
  if (!a || typeof a !== 'object') return 'not_object';
  if (typeof a.id !== 'string' || !ID_RE.test(a.id)) return 'bad_id';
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
// Press ids this page already showed a receipt for, per shell queue (the page
// has one). ponytail: grows by one id per press for the page's life; a reload
// clears it.
const receiptedBy = new WeakMap();

// opts: { local } the LocalNotifications capability (already gated; a wrapper
// names the real one as local.queue), { records }
// the port (local mode passes its own; an account uses its sync port), relay
// (false in local mode: no relay chain to reconcile), now (tests).
export function drainNotificationActions(ctx, opts) {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await drainOnce(ctx, opts);
    } while (again);
  })().finally(() => { running = null; });
  return running;
}

async function drainOnce(ctx, { local, records, relay = true, now = Date.now }) {
  let queued;
  try {
    queued = await local.actions();
  } catch (e) {
    console.warn('[notifications] reading queued actions failed', e);
    return;
  }
  if (!Array.isArray(queued) || !queued.length) return;

  const apply = createInboxApplier(ctx, {
    records: records || recordsPort(ctx),
    now,
    editReply: async () => {}, // no Telegram message behind a phone press
    // No Telegram re-fire from a phone press (telegram.go RescheduleRelayRefire
    // inserts one where no chain exists): the slot is reconciled like an
    // in-app action instead, and only where there is a relay.
    rearmRefire: () => {},
    cancelRefire: () => {},
    reconcileChains: relay
      ? ({ intake, reminders }, slots) => reconcileMedChains({ intake, reminders, cancelMedRefire, rearmMedRefire }, slots)
      : null,
    // Never used for an intake slot action; set so none is built per drain.
    foodAI: {}, activityAI: {}, agent: {},
  });

  const queueKey = local.queue || local; // reminders.js wraps the capability per call
  if (!receiptedBy.has(queueKey)) receiptedBy.set(queueKey, new Set());
  const receipted = receiptedBy.get(queueKey);
  const ack = [];
  const taken = [];
  for (const a of queued) {
    const reason = refuseReason(a);
    if (reason) {
      console.warn('[notifications] queued action refused:', reason);
      // Any string id goes back as the shell minted it (never logged). No string
      // id → no handle to ack: the shell mints every id, so that is a shell bug
      // that the warning surfaces on each drain.
      if (a && typeof a === 'object' && typeof a.id === 'string') ack.push(a.id);
      continue;
    }
    // Never a taken_at in the future: a clock ahead at the press is clamped
    // to this drain's now (confirm() refuses a dose already TAKEN, so a
    // re-drain cannot move it).
    const atUnix = Math.min(a.atUnix, Math.floor(now() / 1000));
    try {
      const res = await apply({
        kind: INTAKE_SLOT_ACTION,
        action: a.action === 'take' ? 'confirm' : 'snooze',
        slot_unix: a.slotUnix,
        medication_ids: a.medIds,
        at_unix: atUnix,
        snooze_minutes: SNOOZE_MINUTES,
      });
      // res.taken is every named dose TAKEN at this press's instant, so a retry
      // after a partial throw still lists the doses an earlier attempt wrote;
      // receipted keeps a lost ack from showing them twice on this page.
      if (!receipted.has(a.id)) {
        for (const t of (res && res.taken) || []) taken.push({ ...t, atMs: atUnix * 1000 });
        receipted.add(a.id);
      }
      ack.push(a.id);
    } catch (e) {
      // Left queued: the next drain applies it again (idempotent by occId).
      console.warn('[notifications] queued action not applied, kept for the next drain', e && e.code);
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

function showReceipt(taken) {
  const win = globalThis;
  if (typeof win.safeToast !== 'function') return;
  const { title, detail } = receiptCopy(taken);
  const occIds = taken.map((t) => t.occId);
  const opts = { detail, duration: 8000 };
  if (typeof win._tlAct === 'function') opts.action = { label: 'Undo', onClick: () => win._tlAct('undo', [{ occIds }]) };
  win.safeToast(title, 'success', opts);
}
