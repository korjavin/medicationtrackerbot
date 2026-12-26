// Runtime-agnostic reminder-horizon computation. Pure logic, no records port
// for the computation itself (callers pass medication/intake arrays straight
// in, same style as medschedule.js) — plus a small records-port-backed
// enable/disable preference, so the same file can later run inside the Go
// server via goja (C6). Mirrors internal/scheduler/medication.go (fire
// targets, batched-by-slot text) and medication_reminder.go (re-remind
// rules), simplified per the C2b plan: rather than firing notifications on a
// live server tick, the client computes a bounded horizon of
// {fireAtUnix, text} entries and uploads them to the blind push relay
// (web/cloud/js/push.js's pushSchedule) after every mutation and on unlock.
//
// Record type: medreminderpref — a singleton {enabled} toggle (default true,
// matching the server always reminding while the medication feature is on)
// gating whether the med portion of the horizon is computed at all.
import { DUE_SLOT_WINDOW_MS, MAX_FORECAST_DAYS, projectOccurrences } from './medintake.js';
import { lineageTable, regenerateWindow, regenerationStartMs } from './lineage.js';
import {
  localWallToUtcMs, localDateParts,
  listLowOnStock, getDaysOfStockRemaining, scheduleYieldsDoses,
} from './medschedule.js';
import { trackerDayTotals } from './trackers.js';

const REMINDERPREF_RECORD_TYPE = 'medreminderpref';
const REMINDERPREF_RECORD_ID = 'medreminderpref';
const BP_REMINDERPREF_RECORD_TYPE = 'bpreminderpref';
const BP_REMINDERPREF_RECORD_ID = 'bpreminderpref';
const WEIGHT_REMINDERPREF_RECORD_TYPE = 'weightreminderpref';
const WEIGHT_REMINDERPREF_RECORD_ID = 'weightreminderpref';
export const DELIVERYPREF_RECORD_TYPE = 'reminderdeliverypref';
const DELIVERYPREF_RECORD_ID = 'reminderdeliverypref';
// Device repeats per reminder kind (epic med-inf4 F): a singleton of its own,
// never a field on the prefs above (their writers rebuild the record from
// known fields, so an older bundle would erase it). v1 values are 'off' and
// 'default'; absent or anything else reads as 'default'.
export const REPEATPREF_RECORD_TYPE = 'reminderrepeatpref';
const REPEATPREF_RECORD_ID = 'reminderrepeatpref';
export const REPEAT_KINDS = ['med', 'workout', 'bp', 'weight'];
export const REPEAT_VALUES = ['off', 'default'];

export const DELIVERY_CHANNELS = ['webpush', 'telegram', 'both'];
// Weigh-in reminder cadence (docs/gamification.md §0.3.3): 'weekly' (default)
// fires once the last reading is a week old; 'daily' fires each day at the
// preferred hour unless that local day already has a reading.
export const WEIGHT_CADENCES = ['weekly', 'daily'];
export const VERBOSITIES = ['detailed', 'generic'];

// isoWeekKey names the ISO-8601 week (Monday–Sunday) holding a 'YYYY-MM-DD'
// calendar day as '<isoWeekYear>-W<ww>' — the week identity of the weekly
// plan record (gamification.js gamificationweek-<key>, docs/gamification.md
// §0.3.4). The week-year comes from the week's Thursday, so 2027-01-01 (a
// Friday) is '2026-W53', never '2027-W53'. Pure calendar maths: a timezone
// edit changes which local DAY "now" is, never the key of a stored day.
export function isoWeekKey(day) {
  const DAY = 86400000;
  const d = Date.parse(`${day}T00:00:00Z`);
  const thursday = d + (3 - ((new Date(d).getUTCDay() + 6) % 7)) * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const jan4 = Date.UTC(year, 0, 4);
  const firstThursday = jan4 + (3 - ((new Date(jan4).getUTCDay() + 6) % 7)) * DAY;
  const week = 1 + Math.round((thursday - firstThursday) / (7 * DAY));
  return `${year}-W${String(week).padStart(2, '0')}`;
}

const FORECAST_DAYS = 7;
// One day more for doses (bd med-qlvo): the next weekly dose is over 7 x 24 h
// away when this one is taken early or the clocks go back in between.
const MED_FORECAST_DAYS = FORECAST_DAYS + 1;

// trackerPeriodKey: the day/ISO-week/month a 'YYYY-MM-DD' falls in.
function trackerPeriodKey(day, period) {
  if (period === 'week') return isoWeekKey(day);
  if (period === 'month') return day.slice(0, 7);
  return day;
}
// ponytail: hard cap far under the relay's 2000-entry/4KB limit; unrealistic
// to hit with real schedules, guards a pathological edge case only.
const MAX_HORIZON_ENTRIES = 500;


function medDisplayName(med) {
  return med.dosage ? `${med.name} (${med.dosage})` : med.name;
}

// Exported for workout.js's ad-hoc session creation (Task 3), which needs the
// same device-local HH:MM stamp the server derives from `time.Now().Format("15:04")`.
export function formatHHMM(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.hour}:${map.minute}`;
}

// Ported from the batched text in internal/scheduler/medication.go's Check
// (grouped by exact slot) and the singular body in
// internal/webpush/webpush.go's SendMedicationNotification.
function doseSlotText(names) {
  return names.length === 1
    ? `\u{1F48A} Time to take: ${names[0]}`
    : `\u{1F48A} Time to take (${names.length} medications): ${names.join(', ')}`;
}

// Mute windows, ported from internal/store/{bp,weight}/reminders.go's
// SnoozeReminder (2h) and DontBugMeReminder (24h). Both are "mute until"
// instants, not flags: `enabled` stays true and the schedule resumes on its own.
export const SNOOZE_MS = 2 * 60 * 60 * 1000;
export const DONT_BUG_MS = 24 * 60 * 60 * 1000;
// A phone Skip on a BP / weight reminder (bd med-inf4.18) mutes its SLOT, not
// the tap: until slot + 12 h. Longer than every repeat of the slot (+ 2 h),
// shorter than the shortest gap to the next slot (23 h on a DST day), so a
// Skip pressed the next morning cannot mute that evening's slot.
export const SKIP_SLOT_MS = 12 * 60 * 60 * 1000;

// mutedUntil collapses a pref record's two independent mute instants into the
// later of the two — the same OR-gate the Go scheduler applies
// (internal/scheduler/bp_reminders.go: skip while now < snoozed_until OR
// now < dont_remind_until).
function mutedUntil(status) {
  return Math.max(muteMs(status.snoozed_until), muteMs(status.dont_remind_until));
}

// muteMs reads one mute instant as epoch ms. Cloud writers store numbers, but a
// vault import keeps the bot's RFC3339 strings verbatim (med-g00w); NaN there
// would mute every slot forever, so anything unreadable fails open to 0.
function muteMs(v) {
  const ms = typeof v === 'string' ? Date.parse(v) : v;
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : 0;
}

// Every entry carries a name-free twin of its `text`. Cloud mode forwards
// Telegram reminders to the relay in plaintext, so a user who doesn't want
// medication names leaving the vault picks `generic` verbosity and we send
// these instead (see docs/cloud-mode.md, bd med-76c.1).
const GENERIC_DOSE_TEXT = '\u{1F48A} Medication time';

// The Telegram body for a narrowed/re-armed dose chain (bd med-lmd6): the same
// pick push.js makes for the schedule upload's tg_text — generic carries no
// names. No names, or an unknown one (a short list would misstate what is
// due), falls back to the generic text.
export function doseRefireText(names, verbosity) {
  return verbosity === 'generic' || !names || !names.length || !names.every(Boolean)
    ? GENERIC_DOSE_TEXT : doseSlotText(names);
}
const GENERIC_BP_TEXT = '\u{1F4CA} Time for a scheduled measurement';
const GENERIC_WEIGHT_TEXT = '\u{2696}\u{FE0F} Time for a scheduled measurement';
const GENERIC_LOW_STOCK_TEXT = '\u{26A0}\u{FE0F} Some medications are running low';
const GENERIC_WORKOUT_TEXT = '\u{1F3CB}\u{FE0F} Time for your workout';
// Tracker names are user-chosen and can say anything — the generic twin must
// never carry one (bd med-1vy5.5).
const GENERIC_TRACKER_TEXT = '\u{1F4CB} A tracker goal is still open';
const TRACKER_PERIOD_WORDS = { day: 'today', week: 'this week', month: 'this month' };

// sw.js STALE_SYNC_WARNING's words: the server's and the phone's notice too.
export const OPEN_APP_TEXT = 'Open the app to keep reminders running';
const OPEN_APP_HOUR = 10;
const LOW_STOCK_HOUR = 11; // bot fires the daily low-stock warning at 11:00 local (low_stock.go)

const WORKOUT_ADHOC_GROUP_ID = -1;
// Ad-hoc sessions have no group/variant/exercise list threaded (see the plan's
// record-type list); mirror the bot's header-only body for a planned one-off.
const WORKOUT_ADHOC_TEXT = '\u{1F3CB}\u{FE0F} **Workout starting now**';

function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})/.exec(s || '');
  return m ? { hour: +m[1], minute: +m[2] } : null;
}

// Ported from sendWorkoutNotification (internal/scheduler/workout.go:539): the
// "starting in N minutes" header, the "Group - Variant" line, and one bullet
// per exercise `N. **name**: sets × reps[ @ Wkg]` (reps as `min-max` when a
// distinct max is set).
function workoutRecurringText(advanceMinutes, groupName, variantName, exercises) {
  const lines = [
    `\u{1F3CB}\u{FE0F} **Workout starting in ${advanceMinutes} minutes**`,
    '',
    `**${groupName} - ${variantName}**`,
  ];
  if (exercises.length > 0) {
    lines.push('', 'Exercises:');
    exercises.forEach((ex, i) => {
      const max = ex.target_reps_max;
      const reps = max !== null && max !== undefined && max !== ex.target_reps_min
        ? `${ex.target_reps_min}-${max}` : `${ex.target_reps_min}`;
      let line = `${i + 1}. **${ex.exercise_name}**: ${ex.target_sets} \u{00D7} ${reps}`;
      if (ex.target_weight_kg !== null && ex.target_weight_kg !== undefined) {
        line += ` @ ${Math.round(ex.target_weight_kg)}kg`;
      }
      lines.push(line);
    });
  }
  return lines.join('\n');
}

// Ported from internal/scheduler/low_stock.go's Check text builder: a header
// plus one bullet per low med `• **<Name>**: <N> units (~<D> days left)`.
function lowStockText(lowMeds) {
  const lines = [
    '\u{26A0}\u{FE0F} **Low Stock Warning**',
    '',
    'The following medications are running low (< 7 days):',
    '',
  ];
  for (const med of lowMeds) {
    const days = getDaysOfStockRemaining(med);
    const daysStr = days !== null && days !== undefined ? ` (~${Math.round(days)} days left)` : '';
    lines.push(`\u{2022} **${med.name}**: ${med.inventory_count} units${daysStr}`);
  }
  lines.push('');
  lines.push('Please restock soon!');
  return lines.join('\n');
}

// ---- Weekly digest (med-eas.58, re-anchored on the goal by med-8tur.4) ----
// Renders getWeeklyReview()'s three fact rows (docs/gamification.md §0.3.4) —
// weight, workouts, BP — for the most recently completed week, the best day,
// and the nudge to pick next week's intention in the app. No composite score
// (the Health Score is hidden), no ring lines; a missing row reads as unknown.
// Kept pure so the same file runs in goja server-side later. Wired into the
// horizon by web/cloud/js/reminders.js. `unit` is the weight display unit.
// `goalFree` drops the goal reading (distance / at-goal / milestone) — the
// Telegram text reaches the relay in plaintext, so like the weigh-in push the
// goal rides only the Web Push body (push.js `pushText`).
const DIGEST_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function digestKg(kg, unit) {
  const lb = unit === 'lb';
  return `${(Math.round((lb ? kg / KG_PER_LB : kg) * 10) / 10).toFixed(1)} ${lb ? 'lb' : 'kg'}`;
}

function digestWeightRow(w, unit, goalFree) {
  if (!w || w.feature_on === false) return '';
  const n = Number(w.weigh_in_days) || 0;
  const days = `${n} weigh-in${n === 1 ? '' : 's'}`;
  if (w.status !== 'ok') return `Weight: ${days} \u{00B7} not enough for a trend yet`;
  const parts = [];
  if (Number.isFinite(w.trend_change_kg)) {
    const c = w.trend_change_kg;
    parts.push(`trend ${c > 0 ? '+' : c < 0 ? '\u2212' : '\u00B1'}${digestKg(Math.abs(c), unit)}`);
  } else if (Number.isFinite(w.trend_weight)) {
    parts.push(`trend ${digestKg(w.trend_weight, unit)}`);
  }
  if (!goalFree) {
    if (w.goal_status === 'at_goal' || w.goal_status === 'maintaining') parts.push('at your goal');
    else if (Number.isFinite(w.distance_to_goal)) parts.push(`${digestKg(w.distance_to_goal, unit)} to go`);
  }
  parts.push(days);
  if (!goalFree && Array.isArray(w.milestones_reached) && w.milestones_reached.length) parts.push('milestone reached');
  return `Weight: ${parts.join(' \u{00B7} ')}`;
}

function digestWorkoutRow(wo) {
  if (!wo || wo.feature_on === false) return '';
  const done = Number(wo.completed) || 0;
  return Number.isFinite(wo.scheduled)
    ? `Workouts: ${done} of ${wo.scheduled} scheduled`
    : `Workouts: ${done} session${done === 1 ? '' : 's'}`;
}

function digestBPRow(bp) {
  if (!bp || bp.feature_on === false) return '';
  if (!bp.mean) return 'BP: no readings this week';
  let text = `BP: avg ${Math.round(bp.mean.systolic)}/${Math.round(bp.mean.diastolic)}`;
  if (bp.target && (Number.isFinite(bp.target.systolic) || Number.isFinite(bp.target.diastolic))) {
    const t = (x) => (Number.isFinite(x) ? String(x) : '\u2014');
    text += ` vs ${t(bp.target.systolic)}/${t(bp.target.diastolic)}`;
  }
  const n = Number(bp.days_measured) || 0;
  return `${text} \u{00B7} ${n} day${n === 1 ? '' : 's'} measured`;
}

function digestBestDayLine(bd) {
  if (!bd) return '';
  return `Best day: ${DIGEST_WEEKDAYS[new Date(bd.day_unix * 1000).getUTCDay()]}`;
}

export function formatWeeklyDigest(review, unit = 'kg', { goalFree = false } = {}) {
  if (!review || !review.enabled) return '\u{1F3AE} Gamification is turned off in Settings.';
  if (review.quiet) {
    return '\u{1F5D3} Your week\nA quiet week \u{2014} everything picks up where you left off.';
  }
  const rows = review.rows || {};
  const lines = ['\u{1F5D3} Your week'];
  for (const line of [
    digestWeightRow(rows.weight, unit, goalFree),
    digestWorkoutRow(rows.workouts),
    digestBPRow(rows.bp),
    digestBestDayLine(review.best_day),
  ]) {
    if (line !== '') lines.push(line);
  }
  lines.push("Pick next week's intention in the app.");
  return lines.join('\n');
}

// Next Sunday 19:00 in the given IANA zone, as unix seconds. Mirrors the bot's
// fire gate (weekly_digest.go: now.Weekday()==Sunday && now.Hour()==19). If the
// current Sunday's 19:00 has already passed, rolls to next week.
export const WEEKLY_DIGEST_HOUR = 19;
export function nextWeeklyDigestFireUnix(now, timeZone) {
  const { year, month, day } = localDateParts(now, timeZone);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const daysUntilSunday = (7 - weekday) % 7; // 0 when today is Sunday
  let fireMs = localWallToUtcMs(Date.UTC(year, month - 1, day + daysUntilSunday, WEEKLY_DIGEST_HOUR, 0), timeZone);
  if (fireMs <= now) fireMs = localWallToUtcMs(Date.UTC(year, month - 1, day + daysUntilSunday + 7, WEEKLY_DIGEST_HOUR, 0), timeZone);
  return Math.floor(fireMs / 1000);
}

// measureSlotMs is the instant of a daily measure-reminder slot: the local day
// `dayOffset` days after `now`, at `preferredHour` local wall time. Sole home of
// the measure schedule maths — the BP/weight horizon loops below walk it forward
// over FORECAST_DAYS, and the in-app cancel path asks for day 0 (via
// measureReminderStem) so both agree on the instant a stem names.
export function measureSlotMs(now, timeZone, preferredHour, dayOffset = 0) {
  const { year, month, day } = localDateParts(now, timeZone);
  return localWallToUtcMs(Date.UTC(year, month - 1, day + dayOffset, preferredHour, 0), timeZone);
}

// lastMeasureSlotMs is the newest measure slot at or before `ms`: the slot a
// snooze end or a Telegram Skip tapped at `ms` belongs to (bd med-inf4.21).
export function lastMeasureSlotMs(ms, timeZone, preferredHour) {
  const today = measureSlotMs(ms, timeZone, preferredHour, 0);
  return today <= ms ? today : measureSlotMs(ms, timeZone, preferredHour, -1);
}

// How recent a reading has to be for a measure slot to count as satisfied. The
// horizon fires a target only when the last reading is OLDER than this, so a
// reading inside the window is exactly the one that answers the reminder. Keyed
// by callback prefix; the horizon loops below read the same constants. `wt` is
// the WEEKLY cadence; a daily weigh-in slot is satisfied only by a reading on
// its own local day (localDayKey).
const MEASURE_SATISFIED_MS = {
  bp: 12 * 60 * 60 * 1000,
  wt: 7 * 24 * 60 * 60 * 1000,
};

// localDayKey is the local calendar day of `ms` — the unit a DAILY weigh-in slot
// is satisfied on (any reading that local day, before or after the slot).
function localDayKey(ms, timeZone) {
  const { year, month, day } = localDateParts(ms, timeZone);
  return `${year}-${month}-${day}`;
}

const KG_PER_LB = 0.45359237;

// formatWeighInPushText is the goal-aware weigh-in body (docs/gamification.md
// §0.3.3) — "⚖️ Weigh in — trend 82.4 kg, 4.4 to go". `goal` is getGoalLine()'s
// `goal` block (kg); `unit` is the display unit. Returns null when there is no
// goal or nothing to read it against, so the caller keeps the goal-free text.
// WEB PUSH ONLY: this rides the NK-encrypted payload; Telegram's tg_text reaches
// the relay in plaintext and must never carry it (push.js reads `pushText` only
// for the ciphertext).
export function formatWeighInPushText(goal, unit = 'kg') {
  if (!goal || goal.status === 'no_goal' || !Number.isFinite(goal.distance_to_goal)) return null;
  const isTrend = Number.isFinite(goal.trend_weight);
  const current = isTrend ? goal.trend_weight : (goal.latest_reading && goal.latest_reading.weight);
  if (!Number.isFinite(current)) return null;
  const lb = unit === 'lb';
  const fmt = (kg) => (Math.round((lb ? kg / KG_PER_LB : kg) * 10) / 10).toFixed(1);
  const u = lb ? 'lb' : 'kg';
  // A preliminary reading already past the target is reached too (progress
  // clamps to 1) — never "0.6 to go" for an overshoot.
  const reached = goal.status === 'at_goal' || goal.status === 'maintaining'
    || (goal.progress && goal.progress.fraction === 1);
  const where = reached
    ? 'at your goal'
    : `${fmt(goal.distance_to_goal)} to go`;
  return `\u{2696}\u{FE0F} Weigh in \u2014 ${isTrend ? 'trend' : 'latest'} ${fmt(current)} ${u}, ${where}`;
}

// measureReminderStem rebuilds the Telegram callback stem the horizon put on
// TODAY's measure reminder — `bp:<slotUnix>` / `wt:<slotUnix>` — so a reading
// logged in the app can end that chain (med-9bmb). `prefix` is 'bp' or 'wt';
// `status` is a get{BP,Weight}Status() result; `measuredAtMs` is when the new
// reading was actually taken, which is NOT `now` — both forms accept a
// backdated `measured_at`.
//
// Returns '' when there is nothing to cancel:
//   - reminders off;
//   - today's slot is still in the future, so the relay has not sent it yet;
//   - the reading is too old to satisfy that slot (a BP backdated past 12h, a
//     weekly weight past 7d, a daily weight not on the slot's local day). The horizon would still fire the target for such a
//     reading, and cancelling deletes a message no recompute can put back.
// Deliberately ignores the horizon's mute gate: a Snooze tapped in Telegram
// mutes the pref precisely BECAUSE a message is live, so gating on it would skip
// the case this exists for.
export function measureReminderStem(prefix, status, timeZone, now, measuredAtMs = now) {
  if (!status || !status.enabled) return '';
  const hour = status.preferred_reminder_hour;
  if (!Number.isFinite(hour)) return '';
  const slotMs = measureSlotMs(now, timeZone, hour);
  if (slotMs > now) return '';
  // Daily weigh-in: only a reading on the slot's own local day satisfies it.
  if (prefix === 'wt' && status.cadence === 'daily') {
    return Number.isFinite(measuredAtMs) && localDayKey(measuredAtMs, timeZone) === localDayKey(slotMs, timeZone)
      ? `${prefix}:${Math.floor(slotMs / 1000)}` : '';
  }
  // Negative when the reading came after the slot — the ordinary case.
  if (!(slotMs - measuredAtMs <= MEASURE_SATISFIED_MS[prefix])) return '';
  return `${prefix}:${Math.floor(slotMs / 1000)}`;
}

// workoutScheduleOccurrences is the schedule walk the workout reminders fire
// from, shared with the gamification Goal Line (next_scheduled /
// scheduled_this_week) so the two can never disagree about what is scheduled.
// Pure over the record arrays; workoutSessions must be RAW (tombstones
// included) — a deleted day's tombstone surfaces as status 'deleted'.
//   groupOccurrences — every matching-weekday occurrence of an ACTIVE group with
//     a parseable days_of_week + scheduled_time and a resolvable variant, for the
//     local days today+fromDay … today+fromDay+days-1, each carrying the
//     materialized session's status (undefined when not materialized yet).
//   adhoc — planned ad-hoc sessions (status pending, parseable date + time).
//   scheduleGroups — how many groups produced a schedule (0 = no weekly plan).
export function workoutScheduleOccurrences({
  workoutGroups = [], workoutVariants = [], workoutRotations = [], workoutSessions = [],
  timeZone, now, fromDay = 0, days = FORECAST_DAYS,
} = {}) {
  const variants = workoutVariants.filter((v) => !v.deleted);
  const variantById = new Map(variants.map((v) => [v.id, v]));

  const variantsByGroup = new Map();
  for (const v of variants) {
    const list = variantsByGroup.get(v.group_id) || [];
    list.push(v);
    variantsByGroup.set(v.group_id, list);
  }
  // listVariants order: rotation_order asc (999 default), then name — the
  // first variant is the non-rotating group's picked variant.
  for (const list of variantsByGroup.values()) {
    list.sort((a, b) => {
      const ra = a.rotation_order !== null && a.rotation_order !== undefined ? a.rotation_order : 999;
      const rb = b.rotation_order !== null && b.rotation_order !== undefined ? b.rotation_order : 999;
      if (ra !== rb) return ra - rb;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }

  const rotationByGroup = new Map();
  const movedPlan = new Set(); // sessions whose skip or completion moved their plan
  for (const r of workoutRotations.filter((r) => !r.deleted)) {
    rotationByGroup.set(r.group_id, r.current_variant_id);
    for (const id of r.moved_by_session_ids || []) movedPlan.add(id);
  }

  // resolveVariantId ports next.go's resolveVariantID: rotation cursor for a
  // rotating group (if present), else the first variant; 0 when none.
  const resolveVariantId = (group) => {
    if (group.is_rotating && rotationByGroup.has(group.id)) return rotationByGroup.get(group.id);
    const vs = variantsByGroup.get(group.id) || [];
    return vs.length > 0 ? vs[0].id : 0;
  };

  // Schedule-materialized sessions (real group_id, keyed by local day) suppress
  // the primary fire once the user has acted: the bot only notifies a 'pending'
  // session (workout.go step 9), and getNext skips completed/skipped ones. Key
  // by `group_id|YYYY-MM-DD` — the scheduled_date prefix IS the local day.
  const sessionStatusByKey = new Map();
  // Its skip was cut short after the plan moved: the slot is open and keeps its
  // own day, as on the card (workout.js slotVariantId, bd med-ulqa).
  const ownDayByKey = new Map();
  for (const s of workoutSessions.filter((x) => !x.deleted && x.group_id !== WORKOUT_ADHOC_GROUP_ID)) {
    const p = /^(\d{4}-\d{2}-\d{2})/.exec(String(s.scheduled_date));
    if (!p) continue;
    sessionStatusByKey.set(`${s.group_id}|${p[1]}`, s.status);
    if (movedPlan.has(s.id)) ownDayByKey.set(`${s.group_id}|${p[1]}`, variantById.get(s.variant_id));
  }
  // A day deleted via deleteSession leaves a TOMBSTONE at the deterministic
  // slot, and getNext treats that as occupied — the card skips the day. This
  // horizon used to see only live rows, so it read the day as "never
  // materialized" and kept firing its recurring reminder: Telegram asked about
  // a workout the app no longer offered, and the Snooze/Skip buttons on that
  // push re-materialized the slot (bd med-w0fe). A tombstone carries no body
  // (records.del writes {recordId, clientTs, deleted}), so the day comes off
  // the slot id. Ad-hoc sessions have random recordIds and group_id -1, so
  // neither shape matches — they are left alone.
  for (const s of workoutSessions) {
    if (!s.deleted) continue;
    const m = /^session-(\d+)-(\d{4}-\d{2}-\d{2})$/.exec(String(s.recordId));
    // 'deleted' is a SENTINEL, not a session status — the only thing read off
    // this map is "not pending", i.e. do not fire. Never override a live row:
    // a legacy session at a random recordId can hold the same day, and it is
    // the one that decides.
    if (m && !sessionStatusByKey.has(`${m[1]}|${m[2]}`)) {
      sessionStatusByKey.set(`${m[1]}|${m[2]}`, 'deleted');
    }
  }

  const { year, month, day } = localDateParts(now, timeZone);
  const groupOccurrences = [];
  let scheduleGroups = 0;
  for (const group of workoutGroups.filter((g) => !g.deleted && g.active)) {
    let daysOfWeek;
    try { daysOfWeek = JSON.parse(group.days_of_week); } catch { continue; }
    // An active plan with no weekdays schedules nothing — not a denominator.
    if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0) continue;
    const variantId = resolveVariantId(group);
    if (!variantId) continue;
    const variant = variantById.get(variantId);
    if (!variant) continue;
    const hhmm = parseHHMM(group.scheduled_time);
    if (!hhmm) continue;
    scheduleGroups++;
    for (let d = fromDay; d < fromDay + days; d++) {
      const occ = new Date(Date.UTC(year, month - 1, day + d));
      if (!daysOfWeek.includes(occ.getUTCDay())) continue;
      const dateStr = `${occ.getUTCFullYear()}-${String(occ.getUTCMonth() + 1).padStart(2, '0')}-${String(occ.getUTCDate()).padStart(2, '0')}`;
      const scheduledMs = localWallToUtcMs(Date.UTC(year, month - 1, day + d, hhmm.hour, hhmm.minute), timeZone);
      const planDay = (group.is_rotating && ownDayByKey.get(`${group.id}|${dateStr}`)) || variant;
      groupOccurrences.push({
        group, variant: planDay, variantId: planDay.id, dateStr, scheduledMs, hhmm,
        status: sessionStatusByKey.get(`${group.id}|${dateStr}`),
      });
    }
  }

  // Planned ad-hoc sessions (group_id === -1, status 'pending'): a concrete
  // scheduled_date (local midnight rendered as an offset-stamped instant) +
  // scheduled_time. The date prefix IS the local calendar day (scheduledDateRFC,
  // workout.js) — read it as a string, never via UTC parts, which shift the day
  // backward in positive-offset zones. Re-anchor HH:MM to the local wall.
  const adhoc = [];
  for (const s of workoutSessions.filter((s) => !s.deleted && s.group_id === WORKOUT_ADHOC_GROUP_ID && s.status === 'pending')) {
    const hhmm = parseHHMM(s.scheduled_time);
    if (!hhmm) continue;
    const datePrefix = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s.scheduled_date));
    if (!datePrefix) continue;
    const scheduledMs = localWallToUtcMs(
      Date.UTC(+datePrefix[1], +datePrefix[2] - 1, +datePrefix[3], hhmm.hour, hhmm.minute),
      timeZone,
    );
    adhoc.push({ session: s, dateStr: datePrefix[0], scheduledMs, hhmm });
  }
  return { groupOccurrences, adhoc, scheduleGroups };
}

const BP_TEXT = '\u{1F4CA} **Time to measure your blood pressure**\n\nPlease take a moment to measure and record your BP.';
const WEIGHT_DAILY_TEXT = '\u{2696}\u{FE0F} **Time to weigh in**\n\nA quick daily weigh-in keeps your trend current.';
const WEIGHT_WEEKLY_TEXT = "\u{2696}\u{FE0F} **Time to track your weight**\n\nIt's been about a week since your last measurement. Regular tracking helps you stay on top of your goals!";

function liveMeds(medications) {
  return medications.filter((m) => !m.deleted && !m.archived);
}

function medsById(meds) {
  return new Map(meds.map((m) => [String(m.recordId ?? m.id), m])); // String keys: med-wi09.16
}

// openDoseRows is the one reading of "which doses still want a reminder":
// the occurrence projection's upcoming / snoozed / due rows over
// [fromMs, toMs] (bd med-wi09.1) — the same rows Home's next-intake, the
// Schedule tab and GET /api/doses read, so a reminder can never name a dose the
// app does not show. The projection already hides a tombstoned slot (a dose
// deleted on purpose before bd med-kjl9 — bd med-x7x2), which is why
// `intakes` must arrive RAW, and a stored open row an archive cancelled (bd
// med-2ss1). History (`scheds` / `transitions`, bd
// med-wi09.12) adds the old-generation doses a boundary kept past a switch —
// no stored row carries them any more — and hides the slots it cancelled.
// medById holds live, unarchived meds only: a stored future row of a deleted
// or archived med is history, not a nag. A dose already handled (taken early,
// skipped) has its evidence at its own id, so the projection lists it as
// taken/skipped, not open: the projection is the only rule here — no ±band
// (bd med-wi09.12).
function openDoseRows(args) {
  return doseRows(args).filter((r) => ['upcoming', 'snoozed', 'due'].includes(r.state));
}

// The projection's rows of [fromMs, toMs] for the meds of medById, any state.
function doseRows({ meds, medById, intakes, scheds, transitions, tzPlan, timeZone, cutMs, now, fromMs, toMs }) {
  const { occurrences: regenerated } = regenerateWindow({
    medications: meds, scheds, transitions, intakes, tzPlan, timeZone, cutMs, fromMs, toMs, nowMs: now,
  });
  return projectOccurrences({
    medications: meds, intakes, tzPlan, timeZone, nowMs: now, fromMs, toMs,
    lineage: lineageTable([...transitions, ...scheds]),
    regenerated,
    cutMs,
    scheds,
    regenFromMs: regenerationStartMs({ transitions, intakes, timeZone, cutMs, nowMs: now }),
  }).filter((r) => medById.has(String(r.medId)));
}

// computeMedSlots: the open doses (openDoseRows, the horizon's own reading of
// "which doses still want a reminder") of [fromMs, toMs] whose state is in
// `states`, one item per slot { slotMs, medicationIds, names }, newest slot
// first. Same gates as the horizon: callers pass horizonInputs, so med
// reminders turned off reads as no slots; archived and deleted meds and
// tombstoned slots never appear.
export function computeMedSlots({
  medications = [], intakes = [], scheds = [], transitions = [], tzPlan, timeZone, cutMs = null, now, fromMs, toMs, states,
} = {}) {
  const meds = liveMeds(medications);
  const medById = medsById(meds);
  const bySlot = new Map();
  for (const r of openDoseRows({ meds, medById, intakes, scheds, transitions, tzPlan, timeZone, cutMs, now, fromMs, toMs })) {
    const slotMs = Date.parse(r.plannedAt);
    if (!states.includes(r.state) || !(slotMs >= fromMs && slotMs <= toMs)) continue;
    if (!bySlot.has(slotMs)) bySlot.set(slotMs, { slotMs, medicationIds: [], names: [] });
    const slot = bySlot.get(slotMs);
    if (slot.medicationIds.includes(r.medId)) continue;
    const med = medById.get(String(r.medId));
    slot.medicationIds.push(r.medId);
    slot.names.push(med ? medDisplayName(med) : r.name);
  }
  return [...bySlot.values()].sort((a, b) => b.slotMs - a.slotMs);
}

function latestReadingMs(readings) {
  const last = [...readings].sort((a, b) => new Date(b.measured_at || b.measuredAt) - new Date(a.measured_at || a.measuredAt))[0];
  return last ? new Date(last.measured_at || last.measuredAt).getTime() : 0;
}

// measureSlotRules: the BP and weight slot rules the horizon fires by, and the
// device repeats re-ask by — one per enabled kind, in that order. A slot at
// `hour` local is satisfied by a recent enough reading (MEASURE_SATISFIED_MS;
// a daily weigh-in: any reading on the slot's local day), muted while inside
// the pref's snooze / don't-bug window, and a weigh-in is paused in a week the
// user paused in the weekly review (docs/gamification.md §0.3.4).
function measureSlotRules({ bps = [], weights = [], bpStatus, weightStatus, timeZone, weighInPushText = null, weighInPausedWeeks = [] }) {
  const rules = [];
  if (bpStatus.enabled) {
    const lastMs = latestReadingMs(bps);
    rules.push({
      kind: 'bp',
      prefix: 'bp',
      hour: bpStatus.preferred_reminder_hour !== undefined ? bpStatus.preferred_reminder_hour : 20,
      mutedUntil: mutedUntil(bpStatus),
      snoozedUntil: muteMs(bpStatus.snoozed_until),
      dontUntil: muteMs(bpStatus.dont_remind_until),
      // No reading within 12h before the slot (one after it counts too).
      satisfied: (ms) => !(ms - lastMs > MEASURE_SATISFIED_MS.bp),
      paused: () => false,
      entry: (fireAtUnix, extra) => ({ fireAtUnix, kind: 'bp', text: BP_TEXT, genericText: GENERIC_BP_TEXT, ...extra }),
    });
  }
  if (weightStatus.enabled) {
    const lastMs = latestReadingMs(weights);
    const daily = weightStatus.cadence === 'daily';
    const weighedDays = daily
      ? new Set(weights.map((w) => new Date(w.measured_at || w.measuredAt).getTime())
        .filter(Number.isFinite).map((ms) => localDayKey(ms, timeZone)))
      : null;
    rules.push({
      kind: 'weight',
      prefix: 'wt',
      hour: weightStatus.preferred_reminder_hour !== undefined ? weightStatus.preferred_reminder_hour : 9,
      mutedUntil: mutedUntil(weightStatus),
      snoozedUntil: muteMs(weightStatus.snoozed_until),
      dontUntil: muteMs(weightStatus.dont_remind_until),
      // weekly: a reading within 7 days before the slot; daily: any reading on
      // the slot's local day.
      satisfied: (ms) => (daily ? weighedDays.has(localDayKey(ms, timeZone)) : ms - lastMs <= MEASURE_SATISFIED_MS.wt),
      paused: (ms) => {
        const { year, month, day } = localDateParts(ms, timeZone);
        return weighInPausedWeeks.includes(isoWeekKey(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`));
      },
      entry: (fireAtUnix, extra) => {
        const e = { fireAtUnix, kind: 'weight', text: daily ? WEIGHT_DAILY_TEXT : WEIGHT_WEEKLY_TEXT, genericText: GENERIC_WEIGHT_TEXT, ...extra };
        // Web-Push-only body (push.js); `text`/`genericText` stay goal-free for Telegram.
        if (weighInPushText) e.pushText = weighInPushText;
        return e;
      },
    });
  }
  return rules;
}

function groupExercisesByVariant(workoutExercises) {
  const byVariant = new Map();
  for (const e of workoutExercises.filter((x) => !x.deleted)) {
    const list = byVariant.get(e.variant_id) || [];
    list.push(e);
    byVariant.set(e.variant_id, list);
  }
  for (const list of byVariant.values()) {
    list.sort((a, b) => (a.order_index || 0) - (b.order_index || 0));
  }
  return byVariant;
}

// A recurring workout day still wants its reminder: not materialized yet, or
// materialized and still pending (the bot only notifies a 'pending' session,
// workout.go step 9; a tombstoned day reads 'deleted', bd med-w0fe).
function workoutOccurrenceOpen(o) {
  return o.status === undefined || o.status === 'pending';
}

function workoutStem(o) {
  return `w:${o.group.id}:${o.dateStr.replaceAll('-', '')}`;
}

// computeReminderHorizon is pure: medications/intakes are raw records
// (server field names), timeZone is an IANA string, now is ms epoch, tzPlan
// is the optional active tzplan record (a passthrough, see tzplan.js).
// `intakes` and `workoutSessions` are the two inputs that WANT tombstones —
// pass them raw (recordsPort.listRaw); everything else is filtered live.
export function computeReminderHorizon({
  medications = [], intakes = [], bps = [], weights = [],
  workoutGroups = [], workoutVariants = [], workoutExercises = [],
  workoutRotations = [], workoutSessions = [],
  timeZone, now, tzPlan, bpStatus = { enabled: false }, weightStatus = { enabled: false },
  workoutStatus = { enabled: false }, weighInPushText = null, weighInPausedWeeks = [],
  trackers = [], trackerLogs = [], scheds = [], transitions = [], cutMs = null,
} = {}) {
  const meds = liveMeds(medications);
  const medById = medsById(meds);
  const entries = [];

  // The med rows are the open doses (openDoseRows) over the next
  // MED_FORECAST_DAYS. A snoozed dose (bd med-4j49) fires at its snooze end with its own slot's
  // callback, however long ago the slot was planned: the window reaches back
  // to the oldest slot whose snooze is still ahead.
  const fromMs = intakes.reduce((min, i) => (!i.deleted && Date.parse(i.snoozed_until) > now
    ? Math.min(min, Date.parse(i.scheduled_at)) : min), now);
  const targets = openDoseRows({
    meds, medById, intakes, scheds, transitions, tzPlan, timeZone, cutMs, now, fromMs, toMs: now + MED_FORECAST_DAYS * 86400000,
  }).map((r) => ({
      medicationId: r.medId,
      medName: r.name,
      scheduledAtMs: Date.parse(r.plannedAt),
      // null: a due dose never fires on its own here (the relay's chain nags it).
      fireAtMs: r.state === 'due' ? null : Date.parse(r.state === 'snoozed' ? r.snoozedUntil : r.plannedAt),
    }));
  // One reminder per upcoming slot, and one per (slot, snooze end) (bd
  // med-4j49): each snoozed dose fires at its own snoozed_until, with its
  // slot's callback. A Telegram tap resolves its doses by the tapped
  // message's own row (MedIDsForMessage), so rows sharing a callback stay apart.
  const bySlot = new Map();
  const add = (slot, t) => {
    // Carry the identity of every med the reminder names for this slot so
    // Confirm can act by identity, not by re-deriving from a time band. Dedupe
    // within a slot (a med can't be named twice for one instant).
    if (t.medicationId != null && slot.medicationIds.includes(t.medicationId)) return;
    const med = medById.get(String(t.medicationId));
    slot.names.push(med ? medDisplayName(med) : t.medName);
    if (t.medicationId != null) slot.medicationIds.push(t.medicationId);
  };
  for (const t of targets) {
    if (t.fireAtMs === null) continue;
    const key = `${t.scheduledAtMs}|${t.fireAtMs}`;
    if (!bySlot.has(key)) {
      bySlot.set(key, { slotMs: t.scheduledAtMs, fireAtMs: t.fireAtMs, snoozed: t.fireAtMs !== t.scheduledAtMs, names: [], medicationIds: [] });
    }
  }
  // A snooze-end reminder names the slot's doses open at that instant: the
  // still-due ones and those whose snooze has ended by then — never a mate
  // still snoozed past it.
  for (const slot of bySlot.values()) {
    for (const t of targets) {
      if (t.scheduledAtMs !== slot.slotMs) continue;
      if (slot.snoozed ? (t.fireAtMs === null || (t.fireAtMs !== t.scheduledAtMs && t.fireAtMs <= slot.fireAtMs)) : t.fireAtMs === slot.slotMs) add(slot, t);
    }
  }
  for (const slot of bySlot.values()) {
    const slotUnix = Math.floor(slot.slotMs / 1000);
    // callback carries the SLOT, not a medication: one Telegram message covers
    // every med due at this instant, so one Confirm tap covers all of them.
    // The relay appends ":confirm"/":snooze" to build the two buttons.
    // slotUnix: the planned instant, which a snooze-end fire no longer equals —
    // the deeplink's take sheet targets the dose by it.
    entries.push({ fireAtUnix: Math.floor(slot.fireAtMs / 1000), slotUnix, kind: 'medication', text: doseSlotText(slot.names), genericText: GENERIC_DOSE_TEXT, callback: `s:${slotUnix}`, medicationIds: slot.medicationIds });
  }

  // No dose planned, but one is still to come (bd med-37tf): a notice at 10:00
  // on the 7th day, before that dose. Each med is asked for its upcoming doses
  // as seen from the horizon's end, or from just before its start date. The
  // search goes MAX_FORECAST_DAYS on: no dose further ahead than that can be
  // taken or skipped yet, so the first open one after them is still in reach.
  const horizonMs = MED_FORECAST_DAYS * 86400000;
  if (!bySlot.size && meds.some((m) => {
    const from = Math.max(now + horizonMs, (Date.parse(m.start_date) || 0) - 1);
    return computeMedSlots({
      medications, intakes, scheds, transitions, tzPlan, timeZone, cutMs, now: from, fromMs: from, toMs: from + MAX_FORECAST_DAYS * 86400000, states: ['upcoming'],
    }).length;
  })) {
    entries.push({ fireAtUnix: Math.floor(measureSlotMs(now, timeZone, OPEN_APP_HOUR, 7) / 1000), kind: 'open_app', text: OPEN_APP_TEXT, genericText: OPEN_APP_TEXT });
  }

  // Re-reminders for still-PENDING doses are no longer client-pre-computed. For
  // Telegram delivery the relay owns them server-side (med-eas.74): a med send
  // schedules the next hourly re-fire until ~6h past the slot, so an unconfirmed
  // dose keeps nagging even when the PWA never reopens, and a Confirm/Snooze tap
  // supersedes the chain. Web-push-only delivery has no server-side re-fire —
  // it gets the primary per-slot fire only (the old client loop, which the app
  // rarely rebuilt in practice, is gone). The primary per-slot fire above is all
  // the client emits.

  // BP and weight reminders: one slot a day at the preferred hour, fired
  // unless satisfied, muted or (weight) in a paused week — measureSlotRules.
  for (const m of measureSlotRules({ bps, weights, bpStatus, weightStatus, timeZone, weighInPushText, weighInPausedWeeks })) {
    for (let d = 0; d < FORECAST_DAYS; d++) {
      const targetMs = measureSlotMs(now, timeZone, m.hour, d);
      if (targetMs > now && targetMs > m.mutedUntil && !m.satisfied(targetMs) && !m.paused(targetMs)) {
        const fireAtUnix = Math.floor(targetMs / 1000);
        entries.push(m.entry(fireAtUnix, { callback: `${m.prefix}:${fireAtUnix}` }));
      }
    }
  }

  // Low-stock warnings (med-eas.57), ported from internal/scheduler/low_stock.go:
  // the bot fires a daily 11:00-local warning when any med is < 7 days of supply.
  // Gated on the med-reminder enable flag upstream (buildHorizon blanks
  // `medications` when disabled, so `meds` is empty here). No callback (bot has
  // no buttons on this notification).
  {
    const { year, month, day } = localDateParts(now, timeZone);
    for (let d = 0; d < FORECAST_DAYS; d++) {
      const wallAsUtc = Date.UTC(year, month - 1, day + d, LOW_STOCK_HOUR, 0);
      const targetMs = localWallToUtcMs(wallAsUtc, timeZone);
      if (targetMs <= now) continue;
      // listLowOnStock keys off `now` (via end_date proximity), so evaluate at
      // the fire instant rather than the current time.
      const lowMeds = listLowOnStock(meds, targetMs);
      if (lowMeds.length === 0) continue;
      entries.push({
        fireAtUnix: Math.floor(targetMs / 1000),
        kind: 'low_stock',
        text: lowStockText(lowMeds),
        genericText: GENERIC_LOW_STOCK_TEXT,
      });
    }
  }

  // Workout-session reminders (med-eas.59), ported from internal/scheduler/workout.go.
  // Gated on the workout feature flag (workoutStatus.enabled), mirroring the bot's
  // GetWorkoutEnabled gate — the bot has no separate workout-reminder pref.
  // PRIMARY FIRE ONLY: the bot's interactive re-notify(+3h)/auto-skip(+6h)/snooze/
  // stale-90min state machine needs server-observed session state a blind relay
  // can't see, so we emit only the single "workout starting" push — the same
  // accepted limitation as the medication re-reminders above (see the plan).
  if (workoutStatus.enabled) {
    const exercisesByVariant = groupExercisesByVariant(workoutExercises);

    const pushWorkout = (fireMs, text, callback) => {
      if (fireMs <= now) return;
      const entry = { fireAtUnix: Math.floor(fireMs / 1000), kind: 'workout', text, genericText: GENERIC_WORKOUT_TEXT };
      // Only recurring group reminders carry a callback stem (`w:<groupId>:<YYYYMMDD>`);
      // ad-hoc reminders stay button-less (non-unique (groupId,date), documented ceiling).
      if (callback) entry.callback = callback;
      entries.push(entry);
    };

    const { groupOccurrences, adhoc } = workoutScheduleOccurrences({
      workoutGroups, workoutVariants, workoutRotations, workoutSessions, timeZone, now,
    });
    // Recurring groups: every matching-weekday occurrence within the horizon,
    // fired at scheduledInstant - notification_advance_minutes. Schedule-
    // materialized sessions suppress the primary fire once the user has acted
    // (the bot only notifies a 'pending' session, workout.go step 9) — and a
    // tombstoned day ('deleted') never fires (bd med-w0fe).
    for (const o of groupOccurrences) {
      if (!workoutOccurrenceOpen(o)) continue;
      const advance = o.group.notification_advance_minutes || 0;
      const text = workoutRecurringText(advance, o.group.name, o.variant.name, exercisesByVariant.get(o.variantId) || []);
      pushWorkout(o.scheduledMs - advance * 60 * 1000, text, workoutStem(o));
    }
    for (const a of adhoc) pushWorkout(a.scheduledMs, WORKOUT_ADHOC_TEXT);
  }

  // User-tracker reminders (med-1vy5.5): at reminder.time local, only while
  // the period's atLeast target is unmet. atMost limits get none in v1. The
  // total is as of recompute time — every tracker write recomputes, so a slot
  // in a later period simply reads that period's (usually empty) total.
  for (const t of trackers) {
    if (t.deleted || t.archived || !t.target || t.target.op !== 'atLeast') continue;
    const at = parseHHMM(t.reminder && t.reminder.time);
    if (!at) continue;
    const totals = trackerDayTotals(t, trackerLogs.filter((l) => !l.deleted), timeZone);
    const { year, month, day } = localDateParts(now, timeZone);
    for (let d = 0; d < FORECAST_DAYS; d++) {
      const targetMs = localWallToUtcMs(Date.UTC(year, month - 1, day + d, at.hour, at.minute), timeZone);
      if (targetMs <= now) continue;
      const p = localDateParts(targetMs, timeZone);
      const slotDay = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
      const key = trackerPeriodKey(slotDay, t.target.period);
      let total = 0;
      for (const [k, n] of totals) if (trackerPeriodKey(k, t.target.period) === key) total += n;
      if (total >= t.target.value) continue;
      const fireAtUnix = Math.floor(targetMs / 1000);
      const label = [t.emoji, t.name].filter(Boolean).join(' ');
      entries.push({
        fireAtUnix,
        kind: 'tracker',
        text: `${label}: ${total}/${t.target.value} ${TRACKER_PERIOD_WORDS[t.target.period] || ''}`.trim(),
        genericText: GENERIC_TRACKER_TEXT,
        callback: `tr:${fireAtUnix}`,
      });
    }
  }

  entries.sort((a, b) => a.fireAtUnix - b.fireAtUnix);
  return entries.slice(0, MAX_HORIZON_ENTRIES);
}

// Device repeat schedule (epic med-inf4): every interval and window of the
// repeat rows, in minutes. Per kind the user picks off / default
// (reminderrepeatpref, absent = default); v1 has no 'more often' tier.
export const REPEAT_LEVELS = ['off', 'default'];
export const REPEAT_SCHEDULE = {
  medStrict: 30, // a slot with an open tz_shift_policy 'strict' dose
  med: 60, // any other slot
  workout: 30,
  measureAfter: [120], // BP / weight: once more 2 h after the slot
  medWindow: 4 * 60, // a dose repeats until slot + 4 h
  workoutWindow: 2 * 60, // a workout until its scheduled start + 2 h
  ahead: 24 * 60, // repeats only for reminders already open or firing within 24 h
  // openTags look back as far as the device keeps a reminder worth keeping:
  open: 7 * 24 * 60, // due / snoozed doses and open workouts of the last 7 days
};

// computeReminderRepeats is the device-only companion of computeReminderHorizon
// (epic med-inf4 A–C): same inputs plus `repeatPref` ({ med, workout, bp,
// weight }), never part of the horizon, so the relay (Telegram, Web Push) never
// sees a repeat. Returns
//   repeats   — rows shaped like horizon entries (text, genericText, pushText,
//               kind, deeplink fields) plus `tag`, the reminder's callback stem;
//   snoozeEnds — BP / weight only (bd med-inf4.18): the row that brings a
//               snoozed measure reminder back at its snoozed_until, tagged with
//               the slot it snoozed. A Snooze the user pressed is not a repeat:
//               the caller schedules these whatever the delivery and the
//               repeat pref. The horizon has no such entry (the relay never
//               sees it; Telegram's Snooze comes back by the relay's re-fire);
//   openTags  — the tag of every reminder still unsatisfied now, with or
//               without rows left: the shell keeps those notifications posted;
//   adhocTags — { [fireAtUnix]: [tag, …] } for ad-hoc workout primaries, whose
//               horizon entries carry no callback stem: one tag per session,
//               in the horizon's order (identical entries at one minute take
//               them in turn).
// Pure, writes nothing. Medication repeats read their OWN projection, over
// [now − 7 d, now + 24 h]; the horizon's projection window is not touched.
export function computeReminderRepeats({
  medications = [], intakes = [], bps = [], weights = [],
  workoutGroups = [], workoutVariants = [], workoutExercises = [],
  workoutRotations = [], workoutSessions = [],
  timeZone, now, tzPlan, bpStatus = { enabled: false }, weightStatus = { enabled: false },
  workoutStatus = { enabled: false }, weighInPushText = null, weighInPausedWeeks = [],
  scheds = [], transitions = [], cutMs = null, repeatPref = {},
} = {}) {
  const MIN = 60000;
  const S = REPEAT_SCHEDULE;
  const off = (kind) => repeatPref && repeatPref[kind] === 'off';
  const ahead = now + S.ahead * MIN;
  const unix = (ms) => Math.floor(ms / 1000);
  const repeats = [];
  const snoozeEnds = [];
  const openTags = new Set();
  const adhocTags = {};

  // Medication: per slot, every N min (30 when an open dose is strict, else
  // 60) after the slot — or, when every open dose is snoozed, after the
  // earliest snooze end — until slot + 4 h. A row names the slot's doses open
  // at its instant: not taken / skipped now, and not snoozed past it.
  const meds = liveMeds(medications);
  const medById = medsById(meds);
  const bySlot = new Map();
  for (const r of openDoseRows({
    meds, medById, intakes, scheds, transitions, tzPlan, timeZone, cutMs, now, fromMs: now - S.open * MIN, toMs: ahead,
  })) {
    const slotMs = Date.parse(r.plannedAt);
    if (!bySlot.has(slotMs)) bySlot.set(slotMs, []);
    bySlot.get(slotMs).push(r);
  }
  for (const [slotMs, rows] of bySlot) {
    const tag = `s:${unix(slotMs)}`;
    if (rows.some((r) => r.state !== 'upcoming')) openTags.add(tag);
    if (off('med')) continue;
    const strict = rows.some((r) => medById.get(String(r.medId)).tz_shift_policy === 'strict');
    const step = (strict ? S.medStrict : S.med) * MIN;
    // A dose's snooze end, kept after it passes so the grid stays put.
    const ends = rows.map((r) => {
      const ms = Date.parse(r.snoozedUntil);
      return ms > slotMs ? ms : null;
    });
    const base = ends.includes(null) ? slotMs : Math.min(...ends);
    for (let t = base + step; t <= slotMs + S.medWindow * MIN; t += step) {
      // A snooze end fires as its own horizon entry (bd med-4j49).
      if (t <= now || ends.includes(t)) continue;
      const ids = [];
      const names = [];
      rows.forEach((r, i) => {
        if (ends[i] !== null && ends[i] >= t) return;
        if (ids.some((id) => String(id) === String(r.medId))) return;
        ids.push(r.medId);
        names.push(medDisplayName(medById.get(String(r.medId))));
      });
      if (!ids.length) continue;
      repeats.push({
        fireAtUnix: unix(t), slotUnix: unix(slotMs), kind: 'medication',
        text: doseSlotText(names), genericText: GENERIC_DOSE_TEXT, medicationIds: ids, tag,
      });
    }
  }

  // Workout: every 30 min after the primary's fire instant until the scheduled
  // start + 2 h, while the session is open by the primary's own predicate.
  if (workoutStatus.enabled) {
    const step = off('workout') ? 0 : S.workout * MIN;
    const exercisesByVariant = groupExercisesByVariant(workoutExercises);
    const repeatWorkout = (fireMs, startMs, text, tag) => {
      if (fireMs > ahead || fireMs <= now - S.open * MIN) return;
      if (fireMs <= now) openTags.add(tag);
      if (!step) return;
      for (let t = fireMs + step; t <= startMs + S.workoutWindow * MIN; t += step) {
        if (t > now) repeats.push({ fireAtUnix: unix(t), kind: 'workout', text, genericText: GENERIC_WORKOUT_TEXT, tag });
      }
    };
    // Local days from a week back through tomorrow cover every fire inside
    // [now − 7 d, now + 24 h].
    const backDays = Math.ceil(S.open / (24 * 60)) + 1;
    const { groupOccurrences, adhoc } = workoutScheduleOccurrences({
      workoutGroups, workoutVariants, workoutRotations, workoutSessions, timeZone, now, fromDay: -backDays, days: backDays + 2,
    });
    for (const o of groupOccurrences) {
      if (!workoutOccurrenceOpen(o)) continue;
      const advance = o.group.notification_advance_minutes || 0;
      const text = workoutRecurringText(advance, o.group.name, o.variant.name, exercisesByVariant.get(o.variantId) || []);
      repeatWorkout(o.scheduledMs - advance * MIN, o.scheduledMs, text, workoutStem(o));
    }
    for (const a of adhoc) {
      const tag = `w:adhoc:${a.session.recordId ?? a.session.id}`;
      (adhocTags[unix(a.scheduledMs)] ||= []).push(tag);
      repeatWorkout(a.scheduledMs, a.scheduledMs, WORKOUT_ADHOC_TEXT, tag);
    }
  }

  // BP / weight: re-ask after the slot (once, at +2 h) while it is
  // unsatisfied, on the slot's own local day, past any mute, never in a
  // paused week. Today's slot and tomorrow's (firing within 24 h). A slot
  // inside a don't-remind window (a Skip) is not open: its notification
  // leaves the shade (bd med-inf4.18).
  for (const m of measureSlotRules({ bps, weights, bpStatus, weightStatus, timeZone, weighInPushText, weighInPausedWeeks })) {
    // The snooze end speaks for the newest slot at or before IT, not now (bd
    // med-inf4.18, med-inf4.22): a snooze crossing today's slot comes back as
    // today's reminder. Its tag is open only once that slot has fired.
    const t = m.snoozedUntil;
    const last = lastMeasureSlotMs(t, timeZone, m.hour);
    if (t > now && t > m.dontUntil && last > m.dontUntil && !m.satisfied(last) && !m.paused(last)) {
      const tag = `${m.prefix}:${unix(last)}`;
      snoozeEnds.push(m.entry(unix(t), { tag }));
      if (last <= now) openTags.add(tag);
    }
    for (const d of [0, 1]) {
      const slotMs = measureSlotMs(now, timeZone, m.hour, d);
      if (m.satisfied(slotMs)) continue;
      const tag = `${m.prefix}:${unix(slotMs)}`;
      if (slotMs <= now && slotMs > m.dontUntil) openTags.add(tag);
      if (off(m.kind) || slotMs > ahead || m.paused(slotMs)) continue;
      for (const after of S.measureAfter) {
        const t = slotMs + after * MIN;
        if (t > now && t > m.mutedUntil && localDayKey(t, timeZone) === localDayKey(slotMs, timeZone)) {
          repeats.push(m.entry(unix(t), { tag }));
        }
      }
    }
  }

  repeats.sort((a, b) => a.fireAtUnix - b.fireAtUnix);
  return { repeats, snoozeEnds, openTags: [...openTags], adhocTags };
}

function findSingleton(all, recordId) {
  return all.find((r) => r.recordId === recordId && !r.deleted);
}

// The home-screen widget's list (epic med-3p2h; bridge op widget.set, contract
// v1 in docs/cloud-mode.md). The shell draws the widget from it with the app
// closed, by these limits (seconds from an item's time).
export const WIDGET_DAYS = 7;
export const WIDGET_RULES = {
  showBeforeSec: 2 * 3600, // an item appears this long before its time
  missedAfterSec: 5 * 60, // "Missed": Today's limit (features/today.js OVERDUE_GRACE_MS, pinned by a test)
  logAfterSec: REPEAT_SCHEDULE.medWindow * 60, // from here Log instead of Take
  keepAfterSec: 2 * 3600, // a workout or measurement leaves this long after its time
};
// What the shell takes (WidgetList.kt parse); one breach refuses the whole list.
const WIDGET_NAME_MAX = 120; // UTF-16 units
const WIDGET_MAX_DOSES = 20; // per item
const WIDGET_MAX_ITEMS = 64; // per day

// The first `max` of a list in its own order, settled ones left out first: with
// a dose still open the widget never says "All done", and a dose left out here
// comes back in the next list once others are logged.
function capOpenFirst(list, max, isOpen) {
  if (list.length <= max) return list;
  const kept = new Set([...list.filter(isOpen), ...list.filter((x) => !isOpen(x))].slice(0, max));
  return list.filter((x) => kept.has(x));
}

const isOpenDose = (d) => d.state === 'open';

function widgetName(med) {
  const name = medDisplayName(med);
  if (name.length <= WIDGET_NAME_MAX) return name.trim() ? name : 'Medication';
  // Never half a surrogate pair at the cut.
  return `${name.slice(0, WIDGET_NAME_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

// computeWidgetDays: the planned doses of today and the next 6 local days as
// [{ date, items: [{ kind: 'dose', slotUnix, url, doses: [{ medId, name, state }] }] }],
// one item per planned instant. Every day is listed, an empty one too: a day
// that is missing reads "open the app" on the widget, an empty one "nothing
// planned". A dose is open (snoozed and due too), taken or skipped, also one
// logged ahead of its day. Yesterday is there only for its open doses planned in
// the last logAfterSec (WD16: a 23:30 dose is still to take at 00:30). Extra
// doses, as-needed, archived and deleted meds are never listed.
// `medications` and `intakes` are the raw records whatever the reminder
// switches say; doseUrl({ slotUnix, medicationIds }) is the caller's take-sheet
// link. Pure.
// ponytail: over 20 doses at one time or 64 times a day the rest is DROPPED
// (capOpenFirst), silently on the widget; the app shows them all. A "+N more"
// needs a field in the contract.
export function computeWidgetDays({
  medications = [], intakes = [], scheds = [], transitions = [], tzPlan, timeZone, cutMs = null, now, doseUrl,
} = {}) {
  const meds = liveMeds(medications);
  const medById = medsById(meds.filter((m) => scheduleYieldsDoses(m.schedule)));
  const { year, month, day } = localDateParts(now, timeZone);
  const midnight = (i) => localWallToUtcMs(Date.UTC(year, month - 1, day + i), timeZone);
  const dateKey = (i) => new Date(Date.UTC(year, month - 1, day + i)).toISOString().slice(0, 10);
  const tailFrom = now - WIDGET_RULES.logAfterSec * 1000;
  const today = dateKey(0);
  const days = new Map();
  for (let i = -1; i < WIDGET_DAYS; i += 1) days.set(dateKey(i), new Map());

  for (const r of doseRows({
    meds, medById, intakes, scheds, transitions, tzPlan, timeZone, cutMs, now,
    fromMs: Math.min(midnight(0), tailFrom), toMs: midnight(WIDGET_DAYS) - 1,
  })) {
    const slots = days.get(r.localDate);
    if (!slots || r.source === 'manual') continue;
    const state = ['taken', 'skipped'].includes(r.state) ? r.state : 'open';
    const ms = Date.parse(r.plannedAt);
    if (r.localDate < today && (state !== 'open' || ms < tailFrom)) continue;
    const slotUnix = Math.floor(ms / 1000);
    if (!slots.has(slotUnix)) slots.set(slotUnix, new Map());
    const doses = slots.get(slotUnix);
    const twin = doses.get(String(r.medId));
    // Two rows of one med at one time: open wins, as in the reminders.
    if (twin && (twin.state === 'open' || state !== 'open')) continue;
    doses.set(String(r.medId), { id: r.medId, name: widgetName(medById.get(String(r.medId))), state });
  }

  return [...days].filter(([date, slots]) => date >= today || slots.size).map(([date, slots]) => ({
    date,
    items: capOpenFirst(
      [...slots].sort((a, b) => a[0] - b[0])
        .map(([slotUnix, byMed]) => ({ slotUnix, doses: capOpenFirst([...byMed.values()], WIDGET_MAX_DOSES, isOpenDose) })),
      WIDGET_MAX_ITEMS,
      (i) => i.doses.some(isOpenDose),
    ).map(({ slotUnix, doses }) => ({
      kind: 'dose',
      slotUnix,
      url: doseUrl({ slotUnix, medicationIds: doses.filter(isOpenDose).map((d) => d.id) }),
      doses: doses.map(({ id, name, state }) => ({ medId: String(id), name, state })),
    })),
  }));
}

// createRemindersDomain builds the enable/disable preference + horizon-build
// API over the injected ports:
//   records — { list(type), put(type, record), putIfAbsent(type, record), del(type, id) }
//   now()   — current time in ms epoch
// The shim layer reads medication/intake/tzplan records itself and calls
// buildHorizon with them, then uploads the result via web/cloud/js/push.js's
// pushSchedule (see web/cloud/js/reminders.js).
export function createRemindersDomain({ records, now }) {
  async function getStatus() {
    const all = await records.list(REMINDERPREF_RECORD_TYPE);
    const rec = findSingleton(all, REMINDERPREF_RECORD_ID);
    return { enabled: rec ? !!rec.enabled : true };
  }

  async function setEnabled(enabled) {
    await records.put(REMINDERPREF_RECORD_TYPE, {
      recordId: REMINDERPREF_RECORD_ID, clientTs: now(), deleted: false, enabled: !!enabled,
    });
    return getStatus();
  }

  async function getBPStatus() {
    const all = await records.list(BP_REMINDERPREF_RECORD_TYPE);
    const rec = findSingleton(all, BP_REMINDERPREF_RECORD_ID);
    return {
      enabled: rec ? !!rec.enabled : false,
      preferred_reminder_hour: rec && rec.preferred_reminder_hour !== undefined ? rec.preferred_reminder_hour : 20,
      snoozed_until: muteMs(rec && rec.snoozed_until),
      dont_remind_until: muteMs(rec && rec.dont_remind_until),
      // The user has answered (any value): the one-time offer (med-inf4.9)
      // shows only while this is false. Read-only, never stored.
      pref_set: !!rec,
    };
  }

  // Writing a pref always carries the mute instants forward — a toggle must not
  // silently clear an active snooze, and a snooze must not clear `enabled`.
  async function putBPPref(patch) {
    const { pref_set, ...current } = await getBPStatus();
    await records.put(BP_REMINDERPREF_RECORD_TYPE, {
      recordId: BP_REMINDERPREF_RECORD_ID, clientTs: now(), deleted: false, ...current, ...patch,
    });
    return getBPStatus();
  }

  // `enabled` / `preferred_reminder_hour` undefined keep the stored value.
  async function setBPEnabled(enabled, preferred_reminder_hour) {
    const patch = {};
    if (enabled !== undefined) patch.enabled = !!enabled;
    if (preferred_reminder_hour !== undefined) patch.preferred_reminder_hour = preferred_reminder_hour;
    return putBPPref(patch);
  }

  // Mirrors bp.SnoozeReminder / bp.DontBugMeReminder: mute until an instant,
  // leaving `enabled` alone. computeReminderHorizon then drops every target
  // inside the window, and the caller re-uploads the shortened horizon.
  async function snoozeBPReminder(durationMs = SNOOZE_MS) {
    return putBPPref({ snoozed_until: now() + durationMs });
  }

  async function dontBugBPReminder() {
    return putBPPref({ dont_remind_until: now() + DONT_BUG_MS });
  }

  async function getWeightStatus() {
    const all = await records.list(WEIGHT_REMINDERPREF_RECORD_TYPE);
    const rec = findSingleton(all, WEIGHT_REMINDERPREF_RECORD_ID);
    return {
      enabled: rec ? !!rec.enabled : false,
      preferred_reminder_hour: rec && rec.preferred_reminder_hour !== undefined ? rec.preferred_reminder_hour : 9,
      cadence: rec && WEIGHT_CADENCES.includes(rec.cadence) ? rec.cadence : 'weekly',
      snoozed_until: muteMs(rec && rec.snoozed_until),
      dont_remind_until: muteMs(rec && rec.dont_remind_until),
      pref_set: !!rec, // see getBPStatus
    };
  }

  async function putWeightPref(patch) {
    const { pref_set, ...current } = await getWeightStatus();
    await records.put(WEIGHT_REMINDERPREF_RECORD_TYPE, {
      recordId: WEIGHT_REMINDERPREF_RECORD_ID, clientTs: now(), deleted: false, ...current, ...patch,
    });
    return getWeightStatus();
  }

  // setWeightCadence is the weigh-in cadence contract the weekly review picks
  // (med-8tur.4); the caller recomputes the horizon. An explicit pick — daily
  // or weekly — is an opt-in to the reminder, so cadence and enabled land in
  // one user write (med-zzqb); putWeightPref carries the mute instants forward.
  async function setWeightCadence(cadence) {
    if (!WEIGHT_CADENCES.includes(cadence)) return getWeightStatus();
    return putWeightPref({ cadence, enabled: true });
  }

  async function setWeightEnabled(enabled, preferred_reminder_hour) {
    const patch = {};
    if (enabled !== undefined) patch.enabled = !!enabled;
    if (preferred_reminder_hour !== undefined) patch.preferred_reminder_hour = preferred_reminder_hour;
    return putWeightPref(patch);
  }

  // The reminder offer's Not now / dismiss (med-inf4.16): not a choice but the
  // default state plus "asked", so a FLOOR (CLAUDE.md rule 12): putIfAbsent at
  // clientTs 0 holding only enabled false. No hour, cadence or mutes: the
  // getters default them, and two devices declining write the same bytes. Any
  // real write on any device wins, and a stale mirror cannot switch off a
  // reminder another device set. A lost race changes nothing.
  async function declineMeasureReminder(kind) {
    const [type, getStatus] = kind === 'bp'
      ? [BP_REMINDERPREF_RECORD_TYPE, getBPStatus] : [WEIGHT_REMINDERPREF_RECORD_TYPE, getWeightStatus];
    await records.putIfAbsent(type, { recordId: type, deleted: false, clientTs: 0, enabled: false });
    return getStatus();
  }

  async function snoozeWeightReminder(durationMs = SNOOZE_MS) {
    return putWeightPref({ snoozed_until: now() + durationMs });
  }

  async function dontBugWeightReminder() {
    return putWeightPref({ dont_remind_until: now() + DONT_BUG_MS });
  }

  // A phone Skip on a BP / weight reminder (bd med-inf4.18): mutes the slot it
  // was pressed on, never a later one (SKIP_SLOT_MS), and never shortens a
  // stored later mute. kind 'bp' | 'weight'; slotMs from the press, so the
  // write is the same however late it is replayed. No write when nothing
  // changes (a replayed press). The Telegram Skip takes the same rule, on the
  // slot its tap falls in (bd med-inf4.21). Unlike dontBug* (the in-app / MCP
  // "don't bug me"), which mutes tap + 24 h.
  async function skipMeasureSlot(kind, slotMs) {
    const [getStatus, put] = kind === 'bp' ? [getBPStatus, putBPPref] : [getWeightStatus, putWeightPref];
    const status = await getStatus();
    const until = slotMs + SKIP_SLOT_MS;
    return until > status.dont_remind_until ? put({ dont_remind_until: until }) : status;
  }

  // Where reminders are delivered, and how much they say. Telegram reminders
  // transit the relay as plaintext, so `verbosity` is the user's control over
  // what leaves the vault: 'generic' (default) sends only "Medication time",
  // 'detailed' is an explicit opt-in that sends medication names. Defaulting to
  // generic keeps names in the vault unless the user chooses otherwise (bd
  // med-yor.13). Telegram reads `verbosity` ONLY.
  //
  // `lockscreen` (med-5vy0) is what web push bodies and the shells' local
  // notifications show: the explicit verbosity, else the record's
  // `lockscreen_default` (the Detailed floor below), else 'generic'.
  async function getDeliveryPref() {
    const all = await records.list(DELIVERYPREF_RECORD_TYPE);
    const rec = findSingleton(all, DELIVERYPREF_RECORD_ID);
    const delivery = rec && DELIVERY_CHANNELS.includes(rec.delivery) ? rec.delivery : 'webpush';
    const explicit = rec && VERBOSITIES.includes(rec.verbosity) ? rec.verbosity : null;
    const lockscreen = explicit || (rec && VERBOSITIES.includes(rec.lockscreen_default) ? rec.lockscreen_default : 'generic');
    return { delivery, verbosity: explicit || 'generic', lockscreen };
  }

  // Writes an explicit verbosity, which replaces any lockscreen_default. Not
  // passing one keeps the Telegram verbosity, 'generic' over a Detailed
  // floor: a floored account that switches to Telegram/Both stores generic,
  // and its lock screen follows from then on (one field, one visible
  // setting). A Settings UI resending the shown lock-screen value unchanged
  // on a channel switch counts as not passing one.
  async function setDeliveryPref({ delivery, verbosity } = {}) {
    const current = await getDeliveryPref();
    const nextDelivery = DELIVERY_CHANNELS.includes(delivery) ? delivery : current.delivery;
    const channelOnly = nextDelivery !== current.delivery && verbosity === current.lockscreen;
    const next = {
      delivery: nextDelivery,
      verbosity: VERBOSITIES.includes(verbosity) && !channelOnly ? verbosity : current.verbosity,
    };
    await records.put(DELIVERYPREF_RECORD_TYPE, {
      recordId: DELIVERYPREF_RECORD_ID, clientTs: now(), deleted: false, ...next,
    });
    return getDeliveryPref();
  }

  // Defaults, not choices (med-5vy0): DERIVED writes, putIfAbsent at a fixed
  // clientTs below any real write (CLAUDE.md rule 12), so a real choice on
  // any device wins and a stored pref (a Telegram user's 'generic' included)
  // is never touched.
  //   'detailed': an account holding medications but no pref keeps the names
  //     its reminders always showed. Carried as lockscreen_default with
  //     verbosity ABSENT: clients from before med-5vy0 read verbosity as the
  //     Telegram opt-in, and absent means generic to them.
  //   'generic': a new account's first run, a sheet closed untouched.
  //     clientTs 1, the one exception to the floor-0 rule: two devices that
  //     derived different defaults converge under strict-> LWW, and privacy
  //     wins the tie.
  const FLOOR_BODIES = {
    detailed: { clientTs: 0, delivery: 'webpush', lockscreen_default: 'detailed' },
    generic: { clientTs: 1, delivery: 'webpush', verbosity: 'generic' },
  };
  async function floorDeliveryPref(verbosity = 'detailed') {
    const body = FLOOR_BODIES[verbosity];
    if (body && !findSingleton(await records.list(DELIVERYPREF_RECORD_TYPE), DELIVERYPREF_RECORD_ID)) {
      await records.putIfAbsent(DELIVERYPREF_RECORD_TYPE, { recordId: DELIVERYPREF_RECORD_ID, deleted: false, ...body });
    }
    return getDeliveryPref();
  }

  // Repeat pref (epic med-inf4 F): { med, workout, bp, weight }, each 'off' |
  // 'default'. No floor and no default write: absent means 'default'.
  async function getRepeatPref() {
    const rec = findSingleton(await records.list(REPEATPREF_RECORD_TYPE), REPEATPREF_RECORD_ID);
    return Object.fromEntries(REPEAT_KINDS.map((k) => [k, rec && rec[k] === 'off' ? 'off' : 'default']));
  }

  // A user write at now(): patches only the kinds named and carries the rest
  // of the stored body forward verbatim, so a field or value a newer client
  // stored survives. A value outside REPEAT_VALUES throws bad_request and
  // writes nothing; naming no kind writes nothing.
  async function setRepeatPref(patch = {}) {
    const named = REPEAT_KINDS.filter((k) => patch && patch[k] !== undefined);
    const bad = named.find((k) => !REPEAT_VALUES.includes(patch[k]));
    if (bad) throw Object.assign(new Error(`invalid repeat value for ${bad}`), { code: 'bad_request' });
    if (named.length) {
      const rec = findSingleton(await records.list(REPEATPREF_RECORD_TYPE), REPEATPREF_RECORD_ID);
      const { recordType, ...prev } = rec || {};
      await records.put(REPEATPREF_RECORD_TYPE, {
        ...prev, recordId: REPEATPREF_RECORD_ID, clientTs: now(), deleted: false,
        ...Object.fromEntries(named.map((k) => [k, patch[k]])),
      });
    }
    return getRepeatPref();
  }

  // horizonInputs: the shared input of buildHorizon and buildRepeats. Med
  // inputs are blanked when med reminders are off — the caller uploads that
  // empty med portion via a replace-all pushSchedule, per the plan's
  // "disabled -> upload empty med portion" rule.
  async function horizonInputs({
    medications, intakes, bps, weights, timeZone, tzPlan,
    workoutGroups = [], workoutVariants = [], workoutExercises = [],
    workoutRotations = [], workoutSessions = [], workoutEnabled = false,
    weighInPushText = null, weighInPausedWeeks = [], trackers = [], trackerLogs = [],
  }) {
    const [{ enabled }, bpStatus, weightStatus, scheds, transitions, cuts] = await Promise.all([
      getStatus(),
      getBPStatus(),
      getWeightStatus(),
      records.list('medsched'),
      records.list('tztransition'),
      records.list('ledgercut'),
    ]);
    // The ledger cut (medintake.js LEDGERCUT_RECORD_*): the same cut the app's
    // projection reads, so a post-cut orphan PENDING row hides here too.
    const cut = cuts.find((r) => !r.deleted && r.recordId === 'ledgercut');
    const cutMs = cut && Number.isFinite(Date.parse(cut.at)) ? Date.parse(cut.at) : null;
    const workoutStatus = { enabled: !!workoutEnabled };

    // We compute the horizon for everything enabled. If medication reminders are disabled,
    // we still need to compute BP/Weight reminders if they are enabled.
    // If all are disabled, computeReminderHorizon returns empty arrays anyway based on the statuses.
    let medsToPass = medications;
    let intakesToPass = intakes;
    if (!enabled) {
      medsToPass = [];
      intakesToPass = [];
    }

    return {
      medications: medsToPass,
      intakes: intakesToPass,
      scheds,
      transitions,
      cutMs,
      bps,
      weights,
      workoutGroups,
      workoutVariants,
      workoutExercises,
      workoutRotations,
      workoutSessions,
      timeZone,
      tzPlan,
      bpStatus,
      weightStatus,
      workoutStatus,
      weighInPushText,
      weighInPausedWeeks,
      trackers,
      trackerLogs,
    };
  }

  // One read of the inputs for all three: horizon(), repeats(repeatPref) and
  // widget() read nothing. The first two compute for the moment they are
  // called. The widget list is of the moment `readAt` its records were read
  // (the shell refuses a list older than its own by it), and of the input's own
  // medications and intakes: horizonInputs empties them when med reminders are off.
  async function prepareReminders(input) {
    const inputs = await horizonInputs(input);
    return {
      horizon: () => computeReminderHorizon({ ...inputs, now: now() }),
      repeats: (repeatPref = {}) => computeReminderRepeats({ ...inputs, now: now(), repeatPref }),
      widget: ({ readAt, fixedZone, doseUrl }) => ({
        v: 1,
        generatedAtUnix: Math.floor(readAt / 1000),
        timeZone: inputs.timeZone,
        // The vault's own zone: the widget goes by it even where the phone's differs.
        ...(fixedZone ? { fixedZone: true } : {}),
        rules: { ...WIDGET_RULES },
        days: computeWidgetDays({
          ...inputs, medications: input.medications, intakes: input.intakes, now: readAt, doseUrl,
        }),
      }),
    };
  }

  async function buildHorizon(input) {
    return (await prepareReminders(input)).horizon();
  }

  // The device-only repeat rows + openTags (computeReminderRepeats) for the
  // same input; repeatPref { med, workout, bp, weight }, absent = 'default'.
  async function buildRepeats(input, repeatPref = {}) {
    return (await prepareReminders(input)).repeats(repeatPref);
  }

  // The med slots still due, [now - DUE_SLOT_WINDOW_MS, now], newest first:
  // the schedule upload's chains (med-acmu). A snoozed dose is not due (its
  // snooze-end entry is in the horizon); a future slot is not listed.
  async function buildDueSlots(input) {
    const t = now();
    return computeMedSlots({ ...(await horizonInputs(input)), now: t, fromMs: t - DUE_SLOT_WINDOW_MS, toMs: t, states: ['due'] });
  }

  // The slots of slotList that still hold an open dose, upcoming or due (a
  // snoozed one restarts its chain at its snooze end): an in-app action
  // sends no cancel-refire for them (med-acmu, from med-dmd9's review).
  async function buildOpenSlots(input, slotList) {
    const slots = slotList.filter(Number.isFinite);
    if (!slots.length) return new Set();
    const open = computeMedSlots({
      ...(await horizonInputs(input)), now: now(), fromMs: Math.min(...slots), toMs: Math.max(...slots), states: ['upcoming', 'due'],
    });
    return new Set(open.map((s) => s.slotMs).filter((ms) => slots.includes(ms)));
  }

  return {
    getStatus, setEnabled, getBPStatus, setBPEnabled, getWeightStatus, setWeightEnabled, setWeightCadence,
    snoozeBPReminder, dontBugBPReminder, snoozeWeightReminder, dontBugWeightReminder, declineMeasureReminder, skipMeasureSlot,
    getDeliveryPref, setDeliveryPref, floorDeliveryPref, getRepeatPref, setRepeatPref, buildHorizon, buildRepeats, prepareReminders,
    buildDueSlots, buildOpenSlots,
  };
}
