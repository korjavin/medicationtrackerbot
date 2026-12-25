// Runtime-agnostic medication schedule engine. Pure logic, no records port —
// callers (web/domain/medications.js, the shim's materialization timer) pass
// medication objects straight in and get dose targets / stock math back.
// Mirrors internal/domain/medplan/medplan.go (PlanDoses) and the low-stock
// math in internal/store/medication/repo.go:345-434.
//
// Medication objects use server field names: schedule, archived, start_date,
// end_date, created_at (ISO strings or null/undefined), inventory_count
// (number or null = not tracked).

import { offsetMsAt } from './bp.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOW_STOCK_THRESHOLD_DAYS = 7;

// History records (bd med-wi09.9): what the planner needs to regenerate the
// past — `tztransition` (written by tzplan.js) and `medsched` (written by
// medications.js). One immutable record per change, never an array on a
// singleton: LWW on a singleton keeps one device's copy and drops the other's
// entries. The id carries the effective second plus a random suffix, so two
// devices changing the same thing in the same second both persist.
export function historyRecordId(prefix, fromMs, suffix) {
  const tail = suffix || Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  return `${prefix}-${Math.floor(fromMs / 1000)}-${tail}`;
}

// What links a medicine's record and its history rows (bd med-2cxg). Written and
// not read yet: med-bg91 finds the row of a lost change by it. On the record,
// `sched_row`: the id of the last row its own save wrote. On a row, `card_ts`: the
// clientTs its record was saved with; `of`: the row that save names, the same on
// each row of the save; `prev`: the row the record named before it, if that one said
// the record; `named`: that row's id when it did not, or is not here. A row has
// `prev` or `named`, never both. They name rows of this vault, so no backup carries
// them.
export const SAVE_LINK_FIELDS = ['card_ts', 'sched_row', 'of', 'prev', 'named'];

// The id of the row a medicine without history gets with its first new times
// (medications.js). Every device computes the same one.
const baseRowId = (med) => historyRecordId(`medsched-${med.recordId}`, Date.parse(med.created_at) || 0, 'base');

// Whether history row `row` says what the medicine's record says. The archive
// state is the one its history had at that row; a history that names none
// counts as not archived.
function rowSaysMedicine(row, med, rows) {
  const state = sortByEffective(rows, 'from')
    .filter((r) => typeof r.archived === 'boolean' && Date.parse(r.from) <= Date.parse(row.from)).pop();
  return (row.schedule || '') === (med.schedule || '')
    && (row.tz_shift_policy || 'flexible') === (med.tz_shift_policy || 'flexible')
    && !!(typeof row.archived === 'boolean' ? row.archived : state?.archived) === !!med.archived;
}

const rowsOfMedicine = (med, scheds) => scheds
  .filter((r) => !r.deleted && String(r.medication_id) === String(med.recordId));

// `prev` for the rows of a save over `med` as the saver saw it, or `named` when the
// row it names is not here or says something else (an older page saved over it
// and carried the name on). A record that names none counts as naming its newest row.
export function prevLink(med, scheds) {
  const rows = rowsOfMedicine(med, scheds);
  const name = med.sched_row || newestRowLink(med, scheds).sched_row;
  if (!name) return {};
  // The base row to come has the record's times and policy and no archive state.
  if (!rows.length && name === baseRowId(med)) return med.archived ? { named: name } : { prev: name };
  const row = rows.find((r) => r.recordId === name);
  return row && rowSaysMedicine(row, med, rows) ? { prev: row.recordId } : { named: name };
}

// `sched_row` for a save that writes no row, of a record that names none: the
// newest row if it says the record. Without any history the backfilled row to come.
export function newestRowLink(med, scheds) {
  const rows = rowsOfMedicine(med, scheds);
  if (!rows.length) return { sched_row: baseRowId(med) };
  const newest = sortByEffective(rows, 'from').pop();
  return newest && rowSaysMedicine(newest, med, rows) ? { sched_row: newest.recordId } : {};
}

// Effective order of history rows: (instant of row[key], recordId). Every
// device sorts the same set the same way, same-second edits included. Live
// rows only.
export function sortByEffective(rows, key) {
  return rows.filter((r) => r && !r.deleted).sort((a, b) => {
    const d = Date.parse(a[key]) - Date.parse(b[key]);
    if (d) return d;
    const ia = String(a.recordId);
    const ib = String(b.recordId);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });
}

// Ported from internal/store/medication/repo.go:73 (ValidSchedule). Legacy
// "HH:MM" strings are daily with one dose; anything else must be the JSON
// ScheduleConfig shape. Returns null on parse failure (caller skips the med).
export function parseSchedule(schedule) {
  if (typeof schedule !== 'string') return null;
  if (schedule.length === 5 && schedule[2] === ':') {
    return { type: 'daily', days: [], times: [schedule] };
  }
  try {
    const parsed = JSON.parse(schedule);
    return {
      type: parsed.type || '',
      days: Array.isArray(parsed.days) ? parsed.days : [],
      times: Array.isArray(parsed.times) ? parsed.times : [],
    };
  } catch {
    return null;
  }
}

// Exported for workout.js's GetNext port (Task 3) — the two-week scheduling
// scan needs the identical local-calendar-day + wall-clock-to-UTC conversion
// this file already uses for dose targets.
export function localDateParts(ms, timeZone) {
  const { year, month, day } = localDateTimeParts(ms, timeZone);
  return { year, month, day };
}

// localDateParts plus the wall-clock hour/minute (h23). tzplan.js's step math
// and medintake.js's upcoming-dose forecast both need the full wall-clock
// breakdown in the tracked zone, so it lives here with the rest of the
// zone-conversion helpers instead of being redeclared per module.
// The wall clock is the instant shifted by the zone's offset there (bp.js's
// offsetMsAt, cached per zone and quarter hour), read back in UTC: the same
// answer Intl formatting gives, without a formatter call per instant.
export function localDateTimeParts(ms, timeZone) {
  const wall = new Date(ms + offsetMsAt(ms, timeZone));
  if (Number.isNaN(wall.getTime())) throw new RangeError('Invalid time value');
  return {
    year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate(),
    hour: wall.getUTCHours(), minute: wall.getUTCMinutes(),
  };
}

// Wall clock in `timeZone` -> UTC instant, with a NAMED DST policy (bd
// med-wi09.10): a wall time inside a spring-forward gap moves forward by the
// gap (Berlin 2026-03-29 02:30 -> 03:30 CEST); a wall time inside a fall-back
// fold takes the EARLIER instant (Berlin 2026-10-25 02:30 -> 00:30Z, CEST).
// The offsets a day either side are the two candidates around any transition;
// a candidate is valid when the zone really shows that offset at it.
export function localWallToUtcMs(wallAsUtc, timeZone) {
  const before = offsetMsAt(wallAsUtc - DAY_MS, timeZone);
  const after = offsetMsAt(wallAsUtc + DAY_MS, timeZone);
  const valid = [before, after].filter((o) => offsetMsAt(wallAsUtc - o, timeZone) === o);
  // No valid candidate = the gap: the pre-gap offset lands past it.
  return wallAsUtc - (valid.length ? Math.max(...valid) : before);
}

// "2026-12-31T23:59" with the offset `timeZone` has then: "2026-12-31T23:59+01:00".
// The text keeps the said day and time, the instant is localWallToUtcMs's.
export function wallWithOffset(wall, timeZone) {
  const wallMs = Date.parse(`${wall}Z`);
  const offset = Math.round((wallMs - localWallToUtcMs(wallMs, timeZone)) / 60000);
  const hhmm = new Date(Math.abs(offset) * 60000).toISOString().slice(11, 16);
  return `${wall}${offset < 0 ? '-' : '+'}${hhmm}`;
}

function weekdayAllowed(weekday, days) {
  return Array.isArray(days) && days.includes(weekday);
}

// "HH:MM" -> {hour, minute}, or null for anything candidateNormalTargets would
// skip. Shared with scheduleYieldsDoses so the two cannot disagree about what
// counts as a usable time entry.
export function parseTimeOfDay(ts) {
  if (typeof ts !== 'string' || ts.length !== 5) return null;
  const hour = parseInt(ts.slice(0, 2), 10);
  const minute = parseInt(ts.slice(3, 5), 10);
  if (Number.isNaN(hour) || Number.isNaN(minute)) return null;
  return { hour, minute };
}

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

// window === 0 → fire mode: include only targets at-or-before now.
// window  > 0 → forecast mode: include only targets in (now, now+window].
// Exported so tzplan.js's forecast union (Task 4) applies the identical
// fire/forecast rule to transition-plan steps.
export function targetInWindow(target, now, window) {
  if (window === 0) return target <= now;
  return target > now && target - now <= window;
}

// Ported from internal/domain/medplan/medplan.go:138 (candidateNormalTargets).
function candidateNormalTargets(cfg, timeZone, now, window) {
  if (!cfg || cfg.times.length === 0) return [];
  const { year, month, day } = localDateParts(now, timeZone);
  const endOffset = window > 0 ? 1 : 0;

  const out = [];
  for (let d = 0; d <= endOffset; d++) {
    const dayUtc = new Date(Date.UTC(year, month - 1, day + d));
    if (cfg.type === 'weekly' && !weekdayAllowed(dayUtc.getUTCDay(), cfg.days)) continue;

    for (const ts of cfg.times) {
      const hm = parseTimeOfDay(ts);
      if (!hm) continue;
      const { hour, minute } = hm;

      const wallAsUtc = Date.UTC(dayUtc.getUTCFullYear(), dayUtc.getUTCMonth(), dayUtc.getUTCDate(), hour, minute);
      const target = localWallToUtcMs(wallAsUtc, timeZone);
      if (!targetInWindow(target, now, window)) continue;
      out.push(target);
    }
  }
  return out;
}

// Ported from internal/domain/medplan/medplan.go:75 (PlanDoses).
// medications: array of medication records (server field names).
// timeZone: IANA zone string. now: ms epoch. window: ms, 0 = fire mode.
// Returns dose targets sorted by (scheduledAtMs, medicationId).
export function planDoses({ medications = [], timeZone, now, window = 0 }) {
  const out = [];

  for (const med of medications) {
    if (med.archived) continue;

    const cfg = parseSchedule(med.schedule);
    if (!cfg || cfg.type === 'as_needed') continue;

    const startMs = med.start_date ? Date.parse(med.start_date) : null;
    const endMs = med.end_date ? Date.parse(med.end_date) : null;
    const createdMs = med.created_at ? Date.parse(med.created_at) : 0;

    if (endMs !== null && endMs <= now) continue;
    // The medication-level start gate has to admit a course that begins
    // INSIDE the forecast window, not just one already running: with
    // `startMs > now` a med starting tomorrow morning was skipped outright
    // by the window that contains its first dose, and the next window began
    // after that dose — so it silently vanished from the forecast. The
    // per-target `target < startMs` guard below is what actually enforces the
    // course start. In fire mode (window === 0) this is `startMs > now`,
    // exactly as before.
    if (startMs !== null && startMs > now + window) continue;

    for (const target of candidateNormalTargets(cfg, timeZone, now, window)) {
      if (startMs !== null && target < startMs) continue;
      if (endMs !== null && target > endMs) continue;
      if (target < createdMs) continue;
      out.push({
        medicationId: med.id,
        medName: med.name,
        scheduledAtMs: target,
        source: 'normal_schedule',
      });
    }
  }

  out.sort((a, b) => (a.scheduledAtMs !== b.scheduledAtMs
    ? a.scheduledAtMs - b.scheduledAtMs
    : a.medicationId - b.medicationId));
  return out;
}

// Can this schedule ever produce a dose on some day? Exactly the conditions
// planDoses + candidateNormalTargets apply, over the same parseTimeOfDay and
// weekdayAllowed predicates so the two cannot drift: a schedule that never
// yields a target is one planDoses silently skips forever.
//
// Nothing validates a schedule on the way in — medications.js stores the string
// verbatim — so this has to reject more than just `as_needed`: unparseable
// strings, slotless configs ({"type":"daily","times":[]}), junk time entries
// ({"times":["bad"]}) and weekly configs whose days are all out of range. Note
// an UNKNOWN type is scheduled: candidateNormalTargets only special-cases
// 'weekly', so anything else materializes on the daily path.
//
// Used by medintake.js's adherence fold: a med planDoses skips has no doses to
// miss, so counting its manual logs as adherence invents compliance (med-29gh.1).
// Deliberately independent of start_date/end_date/archived — a finished course's
// past doses were still real scheduled doses.
export function scheduleYieldsDoses(schedule) {
  const cfg = parseSchedule(schedule);
  if (!cfg || cfg.type === 'as_needed') return false;
  if (!cfg.times.some((ts) => parseTimeOfDay(ts) !== null)) return false;
  if (cfg.type === 'weekly') return WEEKDAYS.some((d) => weekdayAllowed(d, cfg.days));
  return true;
}

// "9:00" and "09:00:00" are as clear as "09:00"; null for anything else.
function clearTime(ts) {
  const m = typeof ts === 'string' ? /^(\d{1,2}):(\d\d)(:00)?$/.exec(ts) : null;
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}

// The text to store for a new or changed schedule, or null when it does not
// say plainly when to ring (bd med-8tj5). Stricter than the readers above: they
// have to live with what is stored, skip a "9pm" beside a good time, ring
// "25:00" at 01:00 and a daily one with days on every day.
export function checkedSchedule(schedule) {
  const bare = clearTime(schedule);
  if (bare) return bare;
  let cfg;
  try { cfg = typeof schedule === 'string' ? JSON.parse(schedule) : null; } catch { return null; }
  if (!cfg) return null;
  const sent = cfg.times ?? [];
  const days = cfg.days ?? [];
  if (!Array.isArray(sent) || !Array.isArray(days) || !days.every((d) => WEEKDAYS.includes(d))) return null;
  // Times on it were meant to ring, and it never does.
  if (cfg.type === 'as_needed') return sent.length ? null : schedule;
  const times = sent.map(clearTime);
  const picked = new Set(days).size;
  if (!times.length || times.includes(null) || (cfg.type === 'daily' ? picked % 7 !== 0 : cfg.type !== 'weekly' || !picked)) return null;
  return times.every((t, i) => t === sent[i]) ? schedule : JSON.stringify({ ...cfg, times });
}

// What is wrong with a stored schedule: 'no_reminders' when nothing is ever
// planned from it, 'check_schedule' when it rings but does not say so plainly;
// null when it is fine, or as needed.
export function scheduleWarning(schedule) {
  if ((schedule && checkedSchedule(schedule) === schedule) ||parseSchedule(schedule)?.type === 'as_needed') return null;
  return scheduleYieldsDoses(schedule) ? 'check_schedule' : 'no_reminders';
}

// Ported from internal/store/medication/repo.go:394 (calculateDailyUsage).
export function calculateDailyUsage(med) {
  const cfg = parseSchedule(med.schedule);
  if (!cfg || cfg.type === 'as_needed') return 0;

  const timesPerDay = cfg.times.length;
  if (cfg.type === 'daily') return timesPerDay;
  if (cfg.type === 'weekly') return (cfg.days.length / 7) * timesPerDay;
  return 0;
}

// Ported from internal/store/medication/repo.go:418 (GetDaysOfStockRemaining).
export function getDaysOfStockRemaining(med) {
  if (med.inventory_count === null || med.inventory_count === undefined) return null;
  const dailyUsage = calculateDailyUsage(med);
  if (dailyUsage === 0) return null;
  return med.inventory_count / dailyUsage;
}

// Ported from internal/store/medication/repo.go:375 (hasEnoughStock).
function hasEnoughStock(med, dailyUsage, daysThreshold, now) {
  if (med.inventory_count === null || med.inventory_count === undefined) return true;
  const daysOfStock = med.inventory_count / dailyUsage;

  if (med.end_date) {
    const daysUntilEnd = (Date.parse(med.end_date) - now) / DAY_MS;
    if (daysUntilEnd <= 0) return true;
    return daysOfStock >= daysUntilEnd;
  }
  return daysOfStock >= daysThreshold;
}

// Ported from internal/store/medication/repo.go:434 (IsLowOnStock).
export function isLowOnStock(med, now, daysThreshold = DEFAULT_LOW_STOCK_THRESHOLD_DAYS) {
  if (med.inventory_count === null || med.inventory_count === undefined) return false;
  const dailyUsage = calculateDailyUsage(med);
  if (dailyUsage === 0) return false;
  return !hasEnoughStock(med, dailyUsage, daysThreshold, now);
}

// Ported from internal/store/medication/repo.go:345 (ListLowOnStock).
export function listLowOnStock(medications, now, daysThreshold = DEFAULT_LOW_STOCK_THRESHOLD_DAYS) {
  return medications.filter((med) => !med.archived && isLowOnStock(med, now, daysThreshold));
}

// Ported from internal/domain/tzreschedule/engine.go:305 (nominalIntervalHours).
// Exported so tzplan.js's step-shift math (Task 4) can share this definition.
export function nominalIntervalHours(cfg) {
  if (!cfg || !Array.isArray(cfg.times) || cfg.times.length === 0) return 24;
  if (cfg.type === 'weekly') {
    const dosesPerWeek = cfg.days.length > 0 ? cfg.days.length * cfg.times.length : cfg.times.length;
    const interval = 168 / dosesPerWeek;
    return interval < 1 ? 1 : interval;
  }
  return 24 / cfg.times.length;
}

// Ported from internal/domain/tzreschedule/policy.go:44 (MinDoseInterval),
// used by medintake.js's due-dose materialization as the ±band dedup replacing
// the server's HasIntakeNearScheduledTime SQL query, and by tzplan.js's step
// generation (Task 4) as the hard minimum gap between transition steps.
// tzShiftPolicy defaults to "flexible" for empty/unknown values, matching
// NormalizePolicy.
const MIN_DOSE_INTERVAL_FACTOR = { strict: 0.70, medium: 0.65, flexible: 0.60 };

export function minDoseIntervalMs(schedule, tzShiftPolicy) {
  const cfg = parseSchedule(schedule);
  if (!cfg || cfg.type === 'as_needed') return 0;
  const hours = nominalIntervalHours(cfg);
  const factor = MIN_DOSE_INTERVAL_FACTOR[tzShiftPolicy] || MIN_DOSE_INTERVAL_FACTOR.flexible;
  return hours * 60 * 60 * 1000 * factor;
}

// Ported from internal/domain/tzreschedule/policy.go:59 (MaxDoseInterval) —
// tzplan.js's step generation (Task 4) hard maximum gap between steps.
const MAX_DOSE_INTERVAL_FACTOR = { strict: 1.50, medium: 1.75, flexible: 2.00 };

export function maxDoseIntervalMs(schedule, tzShiftPolicy) {
  const cfg = parseSchedule(schedule);
  if (!cfg || cfg.type === 'as_needed') return 0;
  const hours = nominalIntervalHours(cfg);
  const factor = MAX_DOSE_INTERVAL_FACTOR[tzShiftPolicy] || MAX_DOSE_INTERVAL_FACTOR.flexible;
  return hours * 60 * 60 * 1000 * factor;
}
