// Shim-layer glue for the medication reminder horizon (C2b Task 5): reads
// raw medication/intake/tzplan records off the injected records port,
// computes the horizon via web/domain/reminders.js, and uploads it through
// the existing blind push relay (pushSchedule, reused as-is). Debounced so a
// burst of mutations (e.g. confirm-schedule touching several intakes) only
// triggers one upload.
//
// apishim.js calls scheduleReminderRecompute after the medreminderpref
// toggle (wired now) and cloud-boot.js calls it once on unlock; the
// per-mutation call sites for intake/medication/tzplan writes are added in
// Task 7 alongside the route table that wires those domains into the shim in
// the first place — this module only ships the reusable recompute+upload
// primitive.
import {
  createRemindersDomain, formatWeeklyDigest, nextWeeklyDigestFireUnix, formatWeighInPushText, OPEN_APP_TEXT,
} from '../../domain/reminders.js';
import { createSettingsDomain } from '../../domain/settings.js';
import { createGamificationDomain } from '../../domain/gamification.js';
import { withDerivedStock } from '../../domain/stock.js';
import { recordsPort, localRecordsPort, requestFreshDrain, changesSince, uploadSkewMs, LEDGER_GENERATION } from './sync.js';
import { pushSchedule, sendTestPush } from './push.js';
import { KIND_SECTION, reminderDeeplink } from './reminder-deeplink.js';

export { sendTestPush };

const MEDICATION_RECORD_TYPE = 'medication';
const INTAKE_RECORD_TYPE = 'intake';
const TZPLAN_RECORD_TYPE = 'tzplan';
const TZPLAN_RECORD_ID = 'tzplan-current';
const BP_RECORD_TYPE = 'bp';
const WEIGHT_RECORD_TYPE = 'weight';
const WORKOUT_GROUP_RECORD_TYPE = 'workoutgroup';
const WORKOUT_VARIANT_RECORD_TYPE = 'workoutvariant';
const WORKOUT_EXERCISE_RECORD_TYPE = 'workoutexercise';
const WORKOUT_ROTATION_RECORD_TYPE = 'workoutrotation';
const WORKOUT_SESSION_RECORD_TYPE = 'workoutsession';
const WEIGHT_UNIT_RECORD_TYPE = 'weightunitpref';
const WEEK_PLAN_RECORD_TYPE = 'gamificationweek';
const TRACKER_RECORD_TYPE = 'tracker';
const TRACKER_LOG_RECORD_TYPE = 'trackerlog';
const DEBOUNCE_MS = 2000;

const timers = new Map();
const askPending = new Set(); // keys whose coalesced calls include a UI-origin askPermission

function defaultTimeZone() {
  return (typeof Intl !== 'undefined' && Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
}

export async function computeReminderEntries(ctx, opts = {}) {
  return (await computeReminders(ctx, opts)).entries;
}

// The horizon entries, plus `repeats`: the device-only repeat rows and
// openTags for the same records (domain prepareReminders), computed only when a
// shell can take them. build(pref) reads nothing; readPref() is a record read.
async function computeReminders(ctx, { records: recordsOverride, timeZone: tzOverride } = {}) {
  const records = recordsOverride || recordsPort(ctx);
  const now = () => Date.now();
  // Both before the first read: the widget list is never newer than its records.
  const readAt = now();
  const run = ++widgetRuns;
  const remindersDomain = createRemindersDomain({ records, now });
  // A manually pinned settings.timezone beats both the caller's zone and the
  // device's — same precedence apishim's router applies (bd med-7ujt). This is
  // resolved HERE rather than trusted from opts because cloud-boot.js and the
  // inbox drain both call recomputeAndPush(ctx) with no zone at all, and the
  // horizon they push is exactly the wall-clock-sensitive output. An account
  // that never stored one gets the caller's zone.
  const settingsDomain = createSettingsDomain({ records, now, timeZone: null });
  const [features, general] = await Promise.all([
    settingsDomain.getFeatures(),
    settingsDomain.getGeneral(),
  ]);
  // null: neither a pin nor a floor this engine can read, so the caller's zone.
  const timeZone = general.timezone || tzOverride || defaultTimeZone();

  const [
    medications, intakes, tzplans, bps, weights,
    workoutGroups, workoutVariants, workoutExercises, workoutRotations, workoutSessions,
    weekPlans, trackers, trackerLogs, stock, restocks,
  ] = await Promise.all([
    records.list(MEDICATION_RECORD_TYPE),
    // RAW, tombstones included: a dose slot deleted on purpose must suppress
    // its "Time to take" push, and a tombstone is the only trace it leaves
    // (bd med-x7x2, the intake twin of the workout case below).
    // computeReminderHorizon filters the live rows itself.
    records.listRaw(INTAKE_RECORD_TYPE),
    records.list(TZPLAN_RECORD_TYPE),
    records.list(BP_RECORD_TYPE),
    records.list(WEIGHT_RECORD_TYPE),
    records.list(WORKOUT_GROUP_RECORD_TYPE),
    records.list(WORKOUT_VARIANT_RECORD_TYPE),
    records.list(WORKOUT_EXERCISE_RECORD_TYPE),
    records.list(WORKOUT_ROTATION_RECORD_TYPE),
    // RAW, tombstones included: a deleted workout day must suppress its
    // recurring reminder, and a tombstone is the only trace it leaves
    // (bd med-w0fe). buildHorizon filters the live rows itself.
    records.listRaw(WORKOUT_SESSION_RECORD_TYPE),
    // A week paused in the weekly review sends no weigh-in nudges (med-8tur.4).
    records.list(WEEK_PLAN_RECORD_TYPE),
    records.list(TRACKER_RECORD_TYPE),
    records.list(TRACKER_LOG_RECORD_TYPE),
    records.list('stock'),
    records.list('restock'),
  ]);
  const tzPlan = tzplans.find((r) => r.recordId === TZPLAN_RECORD_ID && !r.deleted) || null;
  const weighInPushText = await computeWeighInPushText(records, remindersDomain, timeZone, now, features);

  const input = {
    // Low-stock math reads the derived stock (bd med-wi09.13), never the
    // inventory_count mirror.
    medications: withDerivedStock(medications.filter((m) => !m.deleted), { stock, restocks, intakes }),
    intakes,
    bps: bps.filter((b) => !b.deleted),
    weights: weights.filter((w) => !w.deleted),
    workoutGroups: workoutGroups.filter((r) => !r.deleted),
    workoutVariants: workoutVariants.filter((r) => !r.deleted),
    workoutExercises: workoutExercises.filter((r) => !r.deleted),
    workoutRotations: workoutRotations.filter((r) => !r.deleted),
    workoutSessions,
    workoutEnabled: features.workout,
    timeZone,
    tzPlan,
    weighInPushText,
    weighInPausedWeeks: weekPlans.filter((w) => !w.deleted && w.paused).map((w) => w.week),
    // Trackers switched off (med-s93c): a hidden feature must not push.
    trackers: features.trackers ? trackers.filter((r) => !r.deleted) : [],
    trackerLogs: trackerLogs.filter((r) => !r.deleted),
  };
  const withDigest = async (list, clock) => {
    const digest = await computeDigestEntry(records, timeZone, clock(), features);
    if (digest) list.push(digest);
    return list;
  };
  const plan = await remindersDomain.prepareReminders(input);
  const entries = await withDigest(plan.horizon(), now);
  return {
    entries,
    // The repeat pref (med-inf4.2) is read only when a shell asks for repeats.
    repeats: { readPref: () => remindersDomain.getRepeatPref(), build: plan.repeats },
    // The home-screen widget's list, built only for a shell that takes one.
    widget: {
      run,
      // No day at all: there is no medicine (archived ones count, as in My meds'
      // "No medications yet"). Not said when `unread` records may hold one.
      build: (unread) => ({
        ...plan.widget({
          readAt,
          fixedZone: !!general.timezone,
          doseUrl: ({ slotUnix, medicationIds }) => reminderDeeplink({ kind: 'medication', slotUnix, fireAtUnix: slotUnix, medicationIds }),
        }),
        ...(input.medications.length || unread ? {} : { days: [] }),
      }),
    },
    // What a fenced relay PUT carries: the horizon and the med slots still due
    // (med-acmu). The relay drops and sends by its own clock, so both are cut at
    // the server's time (med-zhrx): on a fast device clock a slot the relay
    // still counts as ahead would be left out and lost, on a slow one a slot
    // already sent would be planned again. Fire times are not shifted.
    upload: async (measuredMs) => {
      const skewMs = uploadSkewMs(measuredMs);
      if (!skewMs) return { entries, dueSlots: await remindersDomain.buildDueSlots(input) };
      const serverNow = () => Date.now() - skewMs;
      const domain = createRemindersDomain({ records, now: serverNow });
      return { entries: await withDigest(await domain.buildHorizon(input), serverNow), dueSlots: await domain.buildDueSlots(input) };
    },
  };
}

// The slots of slotList that still hold an open dose as the horizon reads it
// (domain buildOpenSlots): reconcileMedChains sends no cancel-refire for them
// (med-acmu). Same records and zone precedence as computeReminders.
export async function openMedSlots(ctx, slotList, { records: recordsOverride, timeZone: tzOverride } = {}) {
  const records = recordsOverride || recordsPort(ctx);
  const now = () => Date.now();
  const settingsDomain = createSettingsDomain({ records, now, timeZone: tzOverride || defaultTimeZone() });
  const [general, medications, intakes, tzplans] = await Promise.all([
    settingsDomain.getGeneral(),
    records.list(MEDICATION_RECORD_TYPE),
    records.listRaw(INTAKE_RECORD_TYPE), // RAW, as computeReminders reads it
    records.list(TZPLAN_RECORD_TYPE),
  ]);
  return createRemindersDomain({ records, now }).buildOpenSlots({
    medications: medications.filter((m) => !m.deleted),
    intakes,
    timeZone: general.timezone,
    tzPlan: tzplans.find((r) => r.recordId === TZPLAN_RECORD_ID && !r.deleted) || null,
  }, slotList);
}

// Read inside each failure-isolated helper below, never in the shared
// Promise.all: a unit-read failure must not strand the whole horizon.
async function weightUnit(records) {
  const u = (await records.list(WEIGHT_UNIT_RECORD_TYPE)).filter((r) => !r.deleted).sort((a, b) => b.clientTs - a.clientTs)[0];
  return u && u.unit === 'lb' ? 'lb' : 'kg';
}

// Weekly-digest horizon entry (med-eas.58): gated on both the weekly_digest
// feature flag and gamification being on (mirrors the bot's both-on gate,
// weekly_digest.go). The review reads as of the Monday after the fire instant,
// so its "most recently completed week" (med-8tur.4) is the week the Sunday
// digest closes — with the data known at recompute time; a mid-week recompute
// forward-schedules a snapshot that can miss the rest of the week — an
// accepted blind-relay limitation, self-healing for active users. Forward-dated + replace-all means the next Sunday 19:00 is
// re-derived on each recompute — no last-sent state. Both-on gate + failure
// isolation live here: a digest-compute error must NOT reject computeReminderEntries
// (that would strand the already-built medication/BP/weight/workout horizon and
// stop replace-all propagation). The bot isolates weekly_digest as a best-effort
// checker for the same reason — its failure never affects other reminders.
async function computeDigestEntry(records, timeZone, now, features) {
  if (!features.weekly_digest || !features.gamification) return null;

  try {
    const fireAtUnix = nextWeeklyDigestFireUnix(now, timeZone);
    const gamification = createGamificationDomain({ records, now: () => fireAtUnix * 1000 + 86400000, timeZone });
    const [review, unit] = await Promise.all([gamification.getWeeklyReview({ features }), weightUnit(records)]);

    return {
      fireAtUnix,
      kind: 'digest',
      // Goal reading on the Web Push body only (push.js pushText); the
      // Telegram text stays goal-free like the weigh-in push (med-8tur.6).
      text: formatWeeklyDigest(review, unit, { goalFree: true }),
      pushText: formatWeeklyDigest(review, unit),
      genericText: 'Your weekly summary is ready',
    };
  } catch (e) {
    console.error('[reminders] digest compute failed', e);
    return null;
  }
}

// Goal-aware weigh-in body (med-8tur.6, docs/gamification.md §0.3.3): the Goal
// Line read on the same getGoalLine the Today hero uses, so the push and the
// card never disagree. Gated on weight + gamification and on the weight reminder
// being on (no point reading the Goal Line for a reminder that never fires).
// Failure-isolated like computeDigestEntry: a throw falls back to the goal-free
// text instead of stranding the whole horizon.
async function computeWeighInPushText(records, remindersDomain, timeZone, now, features) {
  if (!features.weight || !features.gamification) return null;
  try {
    if (!(await remindersDomain.getWeightStatus()).enabled) return null;
    const gamification = createGamificationDomain({ records, now, timeZone });
    // Only the goal block is used: switch the lever rows + adherence read off.
    const [line, unit] = await Promise.all([
      gamification.getGoalLine({ features: { weight: true } }), weightUnit(records),
    ]);
    return formatWeighInPushText(line.goal, unit);
  } catch (e) {
    console.error('[reminders] weigh-in goal text failed', e);
    return null;
  }
}

// getDeliveryPref/setDeliveryPref back the cloud notification settings' channel
// + verbosity controls (bd med-76c.1); apishim.js routes the settings writes here.
export function remindersDomain(ctx, { records: recordsOverride } = {}) {
  return createRemindersDomain({ records: recordsOverride || recordsPort(ctx), now: () => Date.now() });
}

// opts.relay === false is local-only mode (bd med-o7zq.3, local-policy.js):
// there is no relay, so nothing is uploaded and the device's own scheduler is
// the only delivery. The delivery channel is ignored there (an imported cloud
// vault may say "telegram only", which would schedule nothing), and the bodies
// follow the verbosity pref, because the lock screen is the only place they
// show: generic (the default) carries no medication or tracker names.
//
// Account mode: the lock-screen pref governs web push and the shell rows too
// (med-5vy0). An account with medications and no stored pref is floored to
// Detailed first, so an upgrade changes nothing silently.
//
// Relay fencing (bd med-wi09.14): the relay PUT is built only from
// acknowledged state. The pulled cursor is captured BEFORE the async build (a
// pull during it must not inflate based_on_seq); with writes still pending or
// no cursor yet the PUT is deferred, and a 409 (a horizon from a newer seq is
// stored) means the same: pull, rebuild, PUT once (fenced, pending or not). The device's own scheduler
// (app shells) is per device and unfenced. A records port without
// horizonBasis (local mode, test fakes) sends the legacy unfenced body.
//
// opts.deviceOnly (bd med-inf4.11, a pull's arrivals): this device's own
// schedule only, no relay PUT — the writing device PUTs its horizon, and every
// accepted PUT replaces the account's rows that are not due yet. Unlike
// relay: false it keeps the delivery pref. A run that replayed a notification
// press is this device's write, so it PUTs as usual.
export async function recomputeAndPush(ctx, opts = {}) {
  const wrote = await drainQueuedActions(ctx, opts);
  // A press that wrote is this device's write: the run goes full, and so does
  // its deferred rebuild (rebuildAfterPull passes these opts on).
  if (wrote && opts.deviceOnly) opts = { ...opts, deviceOnly: false };
  const domain = remindersDomain(ctx, opts);
  if (opts.relay !== false) await floorExistingAccountPref(ctx, opts, domain);
  const records = opts.records || recordsPort(ctx);
  widgetHeld = opts.relay !== false; // a pull that ends during the read below must not be missed
  const basis = opts.relay !== false && typeof records.horizonBasis === 'function'
    ? await records.horizonBasis()
    : null;
  // Read before the records: until the first pull is through they may be none or
  // only some, and the widget would say "nothing planned" over real doses.
  widgetHeld = basis?.caughtUp === false;
  const held = widgetHeld;
  const written = writtenToken(); // before the build: a write during it counts as newer
  const [{ entries, repeats, widget, upload }, pref] = await Promise.all([
    computeReminders(ctx, opts),
    domain.getDeliveryPref(),
  ]);
  if (opts.askPermission) askPermissionIfNeeded(ctx, opts, entries, pref);
  // For readRepeatPref: this device's schedule once more, through the debounce.
  const { askPermission, afterPull, ...rest } = opts;
  repeats.again = !!opts.prefAgain;
  repeats.replan = () => recomputeOnArrival(ctx, { arrived: true }, { ...rest, prefAgain: true });
  if (opts.relay === false) {
    await scheduleLocalNotifications(entries, { delivery: 'webpush' }, { generic: pref.lockscreen === 'generic' }, repeats, widget);
    return;
  }
  // The relay upload is started first and never waits on the device: a slow
  // or hung bridge call must not delay Telegram or the other devices.
  // Asked again before the list goes: a reset during the build empties the store,
  // and a saved state that arrived meanwhile may be unreadable.
  widget.unread = basis?.unread === true;
  if (basis?.caughtUp) widget.basisNow = () => records.horizonBasis();
  const local = scheduleLocalNotifications(entries, pref, { generic: pref.lockscreen === 'generic' }, repeats, held ? null : widget);
  if (opts.deviceOnly) {
    await local;
    return;
  }
  // After the one drain, writes that still cannot flush (quota, wedged, 426,
  // stranded import) no longer block the PUT (Archie 5808): it goes fenced
  // with the cursor captured above, which never claims more than was pulled,
  // so a stale stuck device still gets 409 while a single device keeps its
  // reminders. Its horizon then carries its own unflushed writes.
  if (basis && (basis.seq === null || (basis.pending > 0 && !opts.afterPull))) {
    // Awaited: a caller that reports the outcome (Settings' "Reminder delivery
    // updated.") must see the deferred PUT's success or failure, not resolve
    // before it ran.
    await local;
    await rebuildAfterPull(ctx, opts);
    return;
  }
  const fence = basis ? { based_on_seq: basis.seq, generation: LEDGER_GENERATION } : null;
  // The due med slots ride every fenced PUT (med-acmu): the relay sets its
  // re-fire chains from them, repairing a lost or reordered cancel/rearm post.
  const relay = basis ? await upload(basis.skewMs) : { entries, dueSlots: null };
  const res = await pushSchedule(ctx, relay.entries, pref, fence, relay.dueSlots);
  // A 409, or 200 {"chains":"stale"} (horizon stored, chains not applied):
  // one pull and one rebuild, never a loop (rebuildAfterPull's afterPull).
  if (res && res.stale) {
    rebuildAfterPull(ctx, opts)?.catch((e) => console.error('[reminders] rebuild after pull failed', e));
  } else {
    lastUpload = { key: (ctx && ctx.accountId) || ctx, at: Date.now(), written };
  }
  await local; // never rejects, bounded by LOCAL_SCHEDULE_TIMEOUT_MS
}

// A phone notification's Take / Snooze presses (bd med-inf4.5), replayed into
// the vault before the schedule is built from it — only from a shell that
// lists notifications.actions; any other never has actions() called. Never
// throws: a failed drain leaves the presses queued and the schedule goes on.
// Resolves to the number of dose writes the presses made (0 when none ran).
// Local mode replays into an external-origin local port; an account into its
// sync port (never the caller's, which may be the UI router's: that write is
// not the user's tap here, and the tab must repaint — med-inf4.13).
async function drainQueuedActions(ctx, opts) {
  try {
    const local = globalThis.LocalNotifications;
    if (local?.isSupported?.() !== true || typeof local.supportsActions !== 'function' || typeof local.actions !== 'function') return 0;
    if ((await withTimeout(Promise.resolve(local.supportsActions()), GATE_TIMEOUT_MS)) !== true) return 0;
    const { drainNotificationActions } = await import('./notification-actions.js');
    const relay = opts.relay !== false;
    // A bridge call that never answers must not wedge the schedule.
    const bounded = {
      actions: () => withTimeout(Promise.resolve(local.actions()), LOCAL_SCHEDULE_TIMEOUT_MS),
      ackActions: (ids) => withTimeout(Promise.resolve(local.ackActions(ids)), LOCAL_SCHEDULE_TIMEOUT_MS),
    };
    return (await drainNotificationActions(ctx, { local: bounded, relay, records: relay ? undefined : localRecordsPort() })) || 0;
  } catch (e) {
    console.error('[reminders] notification action drain failed', e);
    return 0;
  }
}

// One pull (which also flushes the pending queue) and one rebuild. The rebuild
// PUTs even with writes still pending; a 409 on it, or a cursor still null,
// stops there: the next write, unlock or drain-triggered recompute builds
// again, so this never loops.
function rebuildAfterPull(ctx, opts) {
  if (opts.afterPull) return undefined;
  const { askPermission, ...rest } = opts;
  return requestFreshDrain(ctx)
    .then(() => recomputeAndPush(ctx, { ...rest, afterPull: true }));
}

// Never sinks the schedule: a failed floor leaves the read default in place.
async function floorExistingAccountPref(ctx, opts, domain) {
  try {
    const meds = await (opts.records || recordsPort(ctx)).list(MEDICATION_RECORD_TYPE);
    if (meds.some((m) => !m.deleted)) await domain.floorDeliveryPref('detailed');
  } catch (e) {
    console.error('[reminders] delivery pref floor failed', e);
  }
}

// bd med-ckm5.4 (kit O3): a schedule after the user's own write that would
// notify this device asks for the permission in context
// (features/notify-permission.js: once per device, only while it is
// 'default'). askPermission comes only from the UI-origin apishim router (any
// UI write, Settings toggles included); boot, sync drains, agents and
// Settings' direct recomputes never pass it, so the app never asks at launch.
// A new grant re-runs the schedule now. Fire-and-forget: the sheet waits on
// the user.
function askPermissionIfNeeded(ctx, opts, entries, pref) {
  const asker = globalThis.NotifyPermission;
  if (typeof asker?.maybeAsk !== 'function') return;
  let shell = false;
  try { shell = globalThis.LocalNotifications?.isSupported?.() === true; } catch { /* native/ stub */ }
  // Local-only mode has no relay, so only the app shell's own scheduler delivers.
  if (opts.relay === false && !shell) return;
  if (!localNotificationItems(entries, opts.relay === false ? {} : pref).length) return;
  const { askPermission, ...rest } = opts;
  Promise.resolve(asker.maybeAsk())
    .then((granted) => {
      if (granted === true) scheduleReminderRecompute(ctx, rest, 0);
      // Kit RB1 (bd med-nt9p.78.1): once per device, only while the phone's
      // battery setting stops reminders. After the ask, never over it.
      return asker.restrictionHint?.();
    })
    .catch((e) => console.error('[reminders] permission ask failed', e));
}

// iOS app shell only (bd med-w6gx.5): WKWebView has no Web Push, so the same
// horizon is also handed to the device's own scheduler. On the web
// LocalNotifications reports unsupported (or is absent) and this returns before
// doing anything. Runs alongside pushSchedule and never throws: an offline PUT
// must not cost the device its reminders. The relay upload is unchanged — it
// still serves Telegram and the account's other devices.
const LOCAL_NOTIFICATION_CAP = 64; // iOS keeps at most 64 pending local notifications
// A BP / weight reminder's tag, `bp:<slotUnix>` / `wt:<slotUnix>` (the relay
// stem): the rows' and the queued presses' grammar (bd med-inf4.18).
export const MEASURE_TAG_RE = /^(bp|wt):([0-9]{1,12})$/;

// The earliest reminders that fit the cap, the last slot kept for a lapse notice
// right after them: the device-side twin of the relay's dry-queue warning
// (same lapse semantics — the next open refreshes all of it); none when the
// horizon's own 'open_app' notice (bd med-37tf) is among them. Telegram-only
// delivery schedules nothing on the device, as it sends no Web Push on the web.
// generic: bodies are the entries' name-free genericText (the lock-screen
// privacy pref, both modes since med-5vy0); otherwise the full text.
//
// device (epic med-inf4, a shell with notifications.actions only): null keeps
// today's list exactly. Otherwise { repeats, adhocTags, cap } from the domain's
// computeReminderRepeats and the shell: every row carries `tag` (the callback
// stem; an ad-hoc workout's from adhocTags; none for low stock, digest, lapse),
// primaries fill first up to cap − 1, the repeats take the room left, nearest
// first. Only a dose whose slot is more than 7 days ahead (the 8th day, bd
// med-qlvo) comes after the repeats — so a heavy schedule never loses any other
// first reminder to a repeat, and the 8th day takes no room from the repeats.
export function localNotificationItems(entries, pref = {}, nowUnix = Math.floor(Date.now() / 1000), { generic = false, device = null } = {}) {
  if (pref.delivery === 'telegram') return [];
  const cap = device ? device.cap : LOCAL_NOTIFICATION_CAP;
  // Ad-hoc primaries at one minute take that minute's session tags in turn.
  const adhocUsed = {};
  const adhocTag = (e) => {
    const tags = device.adhocTags[e.fireAtUnix] || [];
    const i = adhocUsed[e.fireAtUnix] || 0;
    adhocUsed[e.fireAtUnix] = i + 1;
    return tags[i];
  };
  const toItem = (e) => {
    const item = {
      fireAtUnix: e.fireAtUnix,
      title: 'Med Tracker',
      body: ((generic ? e.genericText : e.pushText) || e.text || '').replace(/\*\*/g, ''),
      section: KIND_SECTION[e.kind] || 'today', // for shells before bd med-w6gx.20, which ignore url
      url: reminderDeeplink(e), // the tap target: the take sheet for a dose, else the section
    };
    const tag = device && (e.tag || e.callback || (e.kind === 'workout' && adhocTag(e)));
    if (tag) item.tag = tag;
    // Take / Snooze 30 min on a dose reminder (bd med-inf4.5): the slot and
    // its meds ride the row, so the shell's queued press names them.
    if (device && e.kind === 'medication' && Number.isInteger(e.slotUnix) && Array.isArray(e.medicationIds) && e.medicationIds.length) {
      item.slotUnix = e.slotUnix;
      item.medIds = e.medicationIds.map(String);
      item.actions = ['take', 'snooze'];
    }
    // Snooze 30 min / Skip on a BP / weight reminder (bd med-inf4.18): the slot
    // rides the row from its tag, no medIds. Shells before med-inf4.19/.20
    // give buttons only to a row with medIds, so this row stays plain there.
    const measure = device && (e.kind === 'bp' || e.kind === 'weight') && MEASURE_TAG_RE.exec(tag || '');
    if (measure && measure[1] === (e.kind === 'bp' ? 'bp' : 'wt')) {
      item.slotUnix = Number(measure[2]);
      item.actions = ['snooze', 'skip'];
    }
    return item;
  };
  const future = (list) => list.filter((e) => e.fireAtUnix > nowUnix).sort((a, b) => a.fireAtUnix - b.fireAtUnix);
  const primaries = future(entries);
  const far = (e) => e.kind === 'medication' && e.slotUnix > nowUnix + 7 * 86400;
  // A snooze end (bd med-inf4.18) is the reminder the user asked back: it
  // takes the room left before any repeat.
  const repeats = device ? [...future(device.snoozeEnds || []), ...future(device.repeats)] : [];
  const picked = [...primaries.filter((e) => !far(e)), ...repeats, ...primaries.filter(far)].slice(0, cap - 1).sort((a, b) => a.fireAtUnix - b.fireAtUnix);
  const items = picked.map(toItem);
  if (items.length && !picked.some((e) => e.kind === 'open_app')) {
    items.push({ fireAtUnix: items[items.length - 1].fireAtUnix + 60, title: 'Med Tracker', body: OPEN_APP_TEXT, section: 'today', url: '/?tab=today' });
  }
  return items;
}

// The device half of the schedule, or null for today's list: only a shell that
// lists notifications.actions (LocalNotifications.supportsActions) gets tags,
// openTags and repeats (epic med-inf4 D). Repeats only where the phone is the
// sole channel (rule H): local mode (passed in as delivery 'webpush') or an
// account on Web Push only; 'both' gets tags + openTags and no repeats. Never
// throws and never hangs: any failure falls back to today's list.
//
// A repeat pref that cannot be read, or not within 10 s (a record read has no
// limit of its own, and every later schedule waits for this one), costs nothing
// else (bd med-pr8w): the list replaces the device's, so without repeats an open
// dose would not ring again, and without openTags one due this moment is not
// kept. The pref this page read last counts, else the default (repeats on).
//
// Once it can be read again the reminders are planned anew: a late answer
// starts one run, a failed read one more try after a minute; a write or a
// return to the app reads it anyway. The run started here (`again`) starts
// another only when its own late answer changes the pref, so this never loops.
const REPEAT_PREF_RETRY_MS = 60_000;
let lastRepeatPref = {};
let prefReads = 0; // reads started
let prefAnswered = 0; // the newest read that answered
let prefRetry = null;
// A choice just saved in Settings (apishim.js) counts as the newest read.
export function noteRepeatPref(pref) {
  prefAnswered = ++prefReads;
  lastRepeatPref = pref;
}
async function readRepeatPref({ readPref, again, replan }) {
  const nr = ++prefReads;
  const read = readPref().then((pref) => {
    if (nr < prefAnswered) return; // a newer read has answered
    prefAnswered = nr;
    lastRepeatPref = pref;
  });
  try {
    await withTimeout(read, LOCAL_SCHEDULE_TIMEOUT_MS);
  } catch (e) {
    console.error('[reminders] repeat pref not read, using the last known', e);
    const used = JSON.stringify(lastRepeatPref);
    read.then(() => {
      if (nr === prefAnswered && (!again || JSON.stringify(lastRepeatPref) !== used)) replan();
    }, () => {
      if (again || prefRetry || nr < prefAnswered) return;
      prefRetry = setTimeout(() => {
        prefRetry = null;
        if (prefAnswered < prefReads) replan();
      }, REPEAT_PREF_RETRY_MS);
    });
  }
  return lastRepeatPref;
}
const GATE_TIMEOUT_MS = 3000;
async function deviceSchedule(local, pref, repeats) {
  try {
    if (typeof local.supportsActions !== 'function' || !repeats) return null;
    if ((await withTimeout(Promise.resolve(local.supportsActions()), GATE_TIMEOUT_MS)) !== true) return null;
    const d = repeats.build(await readRepeatPref(repeats));
    return {
      cap: Number.isInteger(local.cap) && local.cap > 1 ? local.cap : LOCAL_NOTIFICATION_CAP,
      repeats: pref.delivery === 'webpush' ? d.repeats : [],
      // Not a repeat: every delivery that schedules on the device, repeat pref
      // or not (bd med-inf4.18).
      snoozeEnds: d.snoozeEnds || [],
      adhocTags: d.adhocTags,
      openTags: d.openTags,
    };
  } catch (e) {
    console.error('[reminders] device repeats failed, scheduling primaries only', e);
    return null;
  }
}

// Serialized like push.js pushChains: each schedule is a replace-all, so two in
// flight could interleave (Swift removes, then adds one by one) or let an older
// horizon land last. One chain is enough — the device has one schedule.
let localChain = Promise.resolve();
// A bridge call that never answers must not wedge every later schedule.
const LOCAL_SCHEDULE_TIMEOUT_MS = 10000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`local notification schedule timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let widgetChain = Promise.resolve(); // apart from localChain: no schedule ever waits for the widget
let widgetRuns = 0;
let widgetHeld = false; // a run kept its list back (or is finding out): the first pull was not through
let widgetSent = 0; // generatedAtUnix is whole seconds: of two runs in one second only this tells the older

// The home-screen widget's list (epic med-3p2h), after the schedule of the same
// records: the one place every run reaches, whatever the delivery and the
// reminder switches. Nothing is built for a shell without widget.set. Never
// rejects, and says nothing about the schedule.
async function sendWidgetList({ run, build, basisNow, unread }) {
  try {
    const native = globalThis.HomeWidget;
    if (typeof native?.isSupported !== 'function') return;
    if ((await withTimeout(Promise.resolve(native.isSupported()), GATE_TIMEOUT_MS)) !== true) return;
    const now = basisNow && await withTimeout(basisNow(), GATE_TIMEOUT_MS);
    if (basisNow && now?.caughtUp !== true) {
      widgetHeld = true;
      return;
    }
    if (run < widgetSent) return;
    widgetSent = run;
    await withTimeout(Promise.resolve(native.set(build(unread || now?.unread === true))), LOCAL_SCHEDULE_TIMEOUT_MS);
  } catch (e) {
    console.error('[reminders] widget list not handed over', e);
  }
}

function scheduleLocalNotifications(entries, pref, opts, repeats, widget) {
  const local = globalThis.LocalNotifications;
  let supported = false;
  try { supported = local?.isSupported?.() === true; } catch { /* native/ stub: not registered */ }
  if (!supported) return Promise.resolve();
  let items = [];
  let refused = false;
  const scheduling = localChain
    .then(async () => {
      // Read before the gate waits and before openTags is built: a dose that falls due in between is then still
      // among the items, else no list names it and the Android shell drops it before it rang (bd med-9chj).
      const nowUnix = Math.floor(Date.now() / 1000);
      const allowed = await localScheduleGate?.(); // may wait: what is open now is read after it
      const device = await deviceSchedule(local, pref, repeats);
      items = localNotificationItems(entries, pref, nowUnix, { ...opts, device });
      if (allowed && !allowed(items)) {
        refused = true;
        return;
      }
      // An old shell gets exactly today's call: schedule(items).
      const scheduled = await withTimeout(device ? local.schedule(items, device.openTags) : local.schedule(items), LOCAL_SCHEDULE_TIMEOUT_MS);
      recordLocalSchedule({ ok: true, items: items.length, scheduled });
    })
    .catch((e) => {
      recordLocalSchedule({ ok: false, items: items.length, error: (e && e.message) || String(e) });
      console.error('[reminders] local notification schedule failed', e);
    });
  // A refused list means these records may be all that is left of a lost
  // database: the widget must not say "nothing planned" from them either.
  widgetChain = Promise.all([widgetChain, scheduling]).then(() => (refused || !widget ? undefined : sendWidgetList(widget)));
  localChain = scheduling;
  return scheduling;
}

// The outcome of the last device schedule, for local mode's Settings card
// (bd med-o7zq.9): { ok: true, items, scheduled } (scheduled = the count the
// shell replied, ios/App/Notifications.swift schedule) or { ok: false, items,
// error }. One listener (local-policy.js); the cloud sets none.
let localScheduleListener = null;
function recordLocalSchedule(result) {
  try { localScheduleListener?.({ ...result, at: Date.now() }); } catch { /* a UI listener never fails the schedule */ }
}
export function onLocalScheduleResult(fn) {
  localScheduleListener = fn;
}

// Awaited before each device schedule; resolves to a function of the list,
// asked right before it goes: false = leave the device's alone. Never hangs or
// rejects. Local mode's (local-policy.js); the cloud sets none.
let localScheduleGate = null;
export function gateLocalSchedule(fn) {
  localScheduleGate = fn;
}

// scheduleReminderRecompute debounces recomputeAndPush per ctx (keyed by
// ctx.accountId, falling back to ctx itself — same identity assumption
// sync.js's other per-account caches already make).
export function scheduleReminderRecompute(ctx, opts = {}, debounceMs = DEBOUNCE_MS) {
  const key = (ctx && ctx.accountId) || ctx;
  clearTimeout(timers.get(key));
  // askPermission is sticky across coalesced calls: a later non-UI recompute
  // must not drop an earlier UI save's in-context notification ask.
  if (opts.askPermission) askPending.add(key);
  const timer = setTimeout(() => {
    timers.delete(key);
    const ask = askPending.delete(key);
    recomputeAndPush(ctx, ask ? { ...opts, askPermission: true } : opts).catch((e) => console.error('[reminders] recompute/push failed', e));
  }, debounceMs);
  timers.set(key, timer);
}

// A drain that brought records (bd med-inf4.11, cloud-boot onSettled's
// { arrived }): a pref changed or a dose taken on another device reaches this
// device's own schedule now, not at the next return to the front. Any record
// type, through the debounce. App shells only, and device-only: the relay
// horizon is the writing device's to PUT (opts.deviceOnly above). A pending
// recompute is never reset or replaced: it reads the arrived records when it
// runs, so a stream of arrivals neither delays a take's recompute nor turns a
// UI write's full one into device-only. A later write replaces this one.
// A pull that reached the tail and brought nothing counts too while the widget's
// list is held back for it (bd med-3p2h.1).
export function recomputeOnArrival(ctx, info, opts = {}) {
  if (!info?.arrived && !(info?.tail && widgetHeld)) return;
  let supported = false;
  try { supported = globalThis.LocalNotifications?.isSupported?.() === true; } catch { /* native/ stub: not registered */ }
  if (!supported || timers.has((ctx && ctx.accountId) || ctx)) return;
  scheduleReminderRecompute(ctx, { ...opts, deviceOnly: true });
}

// recomputeOnReturn is a web page coming back to the front (cloud-boot.js; the
// app shells recompute on every return). The relay's rows may have lost their
// Telegram text to an unlink (med-w6gx.58), and the relay's neutral message
// sends the person here; it also repairs a failed upload. Only with Telegram as
// a channel: a push-only row has no Telegram text to lose, so there is nothing
// to repair. Skipped when this page uploaded in
// the last RETURN_UPLOAD_MS and nothing was written since; returns during one
// upload share it.
const RETURN_UPLOAD_MS = 10 * 60_000;
let lastUpload = null; // { key, at, written } of this page's last accepted PUT
let returnLimit = true;
let returnUpload = null; // the return upload in flight
export function recomputeOnReturn(ctx, opts = {}) {
  if (returnUpload) return returnUpload;
  const fresh = returnLimit && lastUpload && lastUpload.key === ((ctx && ctx.accountId) || ctx)
    && Date.now() - lastUpload.at < RETURN_UPLOAD_MS && lastUpload.written === writtenToken();
  if (fresh) return Promise.resolve();
  const run = (async () => {
    const { delivery } = await remindersDomain(ctx, opts).getDeliveryPref();
    if (delivery === 'telegram' || delivery === 'both') await recomputeAndPush(ctx, opts);
  })().finally(() => { if (returnUpload === run) returnUpload = null; });
  returnUpload = run;
  return run;
}

// The write journal's position: moves on every record write, here or in
// another tab. Not getRecordsChangeCount, which also moves on every focus.
function writtenToken() {
  return changesSince(null).token;
}

// The Telegram page (telegram.js) reports each link change it sees. An unlink
// blanks the server's rows and an upload without a bot stores blank ones, all
// without a write here, so the limit is off until the upload after a new link.
export function limitReturnUploads(linked) {
  returnLimit = linked;
  if (linked) return; // lastUpload is the accepted upload after the link
  lastUpload = null;
  returnUpload = null; // one in flight may have been stored before the change
}

// postRefire is the one request shape both re-fire controls make: a med slot
// stem, session-authed, 204 on success.
//
// A miss is NOT cheap, which is why the response is checked rather than only the
// rejection: the relay's chain re-fires hourly until its 6h cap, so one
// swallowed 5xx on an evening slot is ~6 overnight Telegram nags. A rejected
// fetch or a non-2xx is retried ONCE — the realistic failure is a reverse-proxy
// blip (the same 502/503/504-as-offline case the SW and auth paths already
// assume), and a 404 (no Telegram configured) or a 4xx is not going to change on
// a second attempt, so the retry is bounded at one and a final failure only
// warns. Fire-and-forget: the vault write is already durable, so a failure here
// never blocks the confirm.
// ponytail: one retry, no backoff queue. Persist + replay on next unlock if
// stray nags survive this.
function postRefire(path, callback, extra, fetchImpl) {
  if (!callback) return;
  // Resolved HERE, not as a `fetchImpl = fetch` default parameter: that default
  // is evaluated synchronously at call time, so an environment with no global
  // fetch threw a ReferenceError straight through this fire-and-forget helper
  // and into the caller's already-durable vault write. `f` being undefined
  // instead lands in the try below, which is what fire-and-forget means.
  const f = fetchImpl || globalThis.fetch;
  const post = () => f(`/api/telegram/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback, ...extra }),
  }).then((res) => {
    if (!res || !res.ok) throw new Error(`${path} HTTP ${res && res.status}`);
  });
  const warn = (e) => console.warn(`[reminders] ${path} failed, the relay may keep nagging`, callback, e);
  // The try guards a fetch that throws SYNCHRONOUSLY (an environment with no
  // global fetch at all) — this is fire-and-forget and must never escape into
  // the caller, which is in the middle of an already-durable vault write.
  // Known limit (bd med-inf4.14, shared with every refire post): posts are
  // unordered, so a take's cancel that reaches the relay after its undo's
  // rearm (ensure) deletes the chain the undo restored. A fix needs relay-side
  // per-slot ordering.
  try {
    post().catch(() => post()).catch(warn);
  } catch (e) {
    warn(e);
  }
}

// medStem builds the "s:<slotUnix>" callback stem for a dose slot instant in ms,
// or "" when the instant is not a usable slot.
function medStem(slotMs) {
  const slotUnix = Math.floor(slotMs / 1000);
  return Number.isFinite(slotUnix) && slotUnix > 0 ? `s:${slotUnix}` : '';
}

// cancelMedRefire tells the relay to drop its server-owned re-fire chain for a
// med dose slot the user just confirmed IN THE APP. A PWA confirm produces no
// Telegram tap, so the relay would otherwise keep nagging hourly (med-eas.74).
// A Telegram tap needs no call: the relay cancels that chain itself (med-kbpf).
// slotMs is the dose slot instant (scheduled_at) in ms; the relay keys re-fires
// by the "s:<slotUnix>" callback stem.
export function cancelMedRefire(slotMs, { fetchImpl } = {}) {
  cancelReminderRefire(medStem(slotMs), { fetchImpl });
}

// cancelReminderRefire is the general form: it ends the reminder chain for ANY
// stem the relay knows — med "s:<slotUnix>", workout "w:<groupId>:<YYYYMMDD>",
// measure "bp:|wt:<slotUnix>". The server drops the pending re-fire and deletes
// the message still live in the chat, so an in-app workout complete/skip/start no
// longer leaves its reminder sitting there with buttons (med-r3dm). Empty stem =
// no chain to cancel (an ad-hoc session carries no callback), so it no-ops.
export function cancelReminderRefire(stem, { fetchImpl } = {}) {
  postRefire('cancel-refire', stem, {}, fetchImpl);
}

// rearmMedRefire puts ONE re-fire back for a slot whose Telegram Confirm the
// drain could only partly apply — a named dose that is still PENDING after the
// tap (med-kbpf). medIds names those doses so a tap on the re-fired message
// still resolves by identity. The relay no-ops it past its 6h cap.
// keepFireAt (an in-app snooze of some of the slot's doses, bd med-4j49)
// narrows the pending re-fire to medIds at its own fire time instead; a relay
// that predates it re-arms ~1h out.
// text (bd med-lmd6) is the client-composed body at the user's Telegram
// verbosity (domain doseRefireText); omitted, the relay uses its generic
// "Medication reminder", as does a relay that predates the field.
// ensure (bd med-inf4.14, an undo of a taken dose, with keepFireAt): when the
// take already ended the chain, the relay starts one ~1h out instead of
// no-oping; a relay that predates it ignores the field and no-ops as before.
export function rearmMedRefire(slotMs, medIds = [], { fetchImpl, keepFireAt = false, ensure = false, text } = {}) {
  const extra = { med_ids: (medIds || []).join(',') };
  if (keepFireAt) extra.keep_fire_at = true;
  if (ensure) extra.ensure = true;
  if (text) extra.text = text;
  postRefire('rearm-refire', medStem(slotMs), extra, fetchImpl);
}

// Drops a pending debounced recompute for `ctx` without running it. A live page
// never needs this — the timer is short and a reload kills it — but anything
// that tears an account context down while a write is still settling does: the
// timer would otherwise fire against a context nobody is using any more. The
// cloud shim test harness calls it on env teardown, where a stray 2s timer from
// one test fires into the next test's mocks (bd med-tc1.3).
export function cancelReminderRecompute(ctx) {
  const key = (ctx && ctx.accountId) || ctx;
  clearTimeout(timers.get(key));
  timers.delete(key);
  askPending.delete(key);
  clearTimeout(prefRetry);
  prefRetry = null;
}
