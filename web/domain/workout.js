// Runtime-agnostic workout domain module. Pure logic over an injected
// records port — no window/document/fetch/IndexedDB — so the same file can
// later run inside the Go server via goja (C6). Mirrors
// internal/store/workout/repo.go + internal/server/workout_handlers.go +
// workout_crud_handlers.go + internal/domain/workout/*.go.
//
// Record types (bodies use server JSON field names verbatim):
//   workoutgroup, workoutvariant, workoutexercise, exerciselibrary,
//   workoutsession, exerciselog, workoutrotation (one per group, deterministic
//   recordId `rotation-<groupId>`), miband.
//
// Numeric-id strategy (see docs/plans/2026-07-06-cloud-c2d-workouts.md,
// Decision 1): unlike medications.js (where recordId itself doubles as the
// numeric id), workout records carry a separate client-minted numeric `id`
// field in the body. This is because sessions need the sync identity
// (recordId) to be deterministic (`session-<groupId>-<date>`) for
// multi-device dedup, while the frontend's sentinels (sessions.js:559's
// `log.id > 0`, groups.js's `group_id == -1` / `variant_id == -1` ad-hoc
// markers) need a plain positive number. Every other workout record type
// also gets a body `id` for consistency, even though only sessions strictly
// require the split.
//
// LWW-merge id-self-heal property: two devices resolving "next" for the same
// group+date both write to the same deterministic recordId, so LWW keeps one
// body — one numeric id wins, the loser's id is simply never referenced again.
// A stale foreign-key lookup by numeric id (e.g. a rotation row pointing at a
// variant id from a losing write) self-heals on the next list() because
// lookups always re-resolve "record of type T whose body.id == n" against the
// live records port rather than caching the id mapping.
//
// ponytail: numeric ids exist solely for frontend sentinel compatibility
// (`id > 0`, `-1` ad-hoc) — revisit if a future migration wants stable ids
// instead of timestamp-derived ones.

// med-niix.2: progression snaps the load bump to the bound equipment's
// achievable rungs. equipment.js imports workout.js's id helpers back, so this
// is an ESM cycle — safe because both modules export hoisted function
// declarations and only touch the imports inside function bodies, never at
// module top-level.
import {
  snapLoad, minStep, EQUIPMENT_RECORD_TYPE, equipmentIdForExercise, equipmentForExercise, toEquipmentResponse,
  inventoryAt, liveLocations, activeLocation,
} from './equipment.js';
import { localDateParts, localWallToUtcMs } from './medschedule.js';
import { formatHHMM } from './reminders.js';
import { deleteHealthAlias } from './healthsource.js';
import {
  normalizeGoal, TRAINING_GOALS, defaultsForGoal, rirFromRpe, formatEffort,
  NEAR_FAILURE_RIR,
} from './workout-goals.js';
import { rankNextExercises } from './workout-suggest.js';
import { estimated1RM, est1RMLowConfidence } from './workout-analysis.js';
import { isUnweightedExercise, flagLogs, withoutFlagged, flagSets, setsOf } from './weight-sanity.js';

const WORKOUT_RECORD_TYPES = {
  GROUP: 'workoutgroup',
  VARIANT: 'workoutvariant',
  EXERCISE: 'workoutexercise',
  LIBRARY: 'exerciselibrary',
  SESSION: 'workoutsession',
  LOG: 'exerciselog',
  ROTATION: 'workoutrotation',
  MIBAND: 'miband',
};

// Ad-hoc sessions use this literal pair — kept as-is (never minted) so the
// frontend's `group_id == -1 / variant_id == -1` checks keep working verbatim.
const ADHOC_ID = -1;

// Caps one schedule request, mirroring maxScheduledExercises in
// internal/server/workout_schedule_handlers.go.
const MAX_SCHEDULED_EXERCISES = 50;

// mintNumericId ports the nextId technique used by medications.js/notes.js:
// stamp from the millisecond clock (time-ordered) plus low-order random
// digits for cross-device entropy, falling back to localMax+1 so a stalled
// clock or same-ms collision never reuses an id already present in
// `existing` (a list of records of any workout type — callers pass whatever
// scope collisions must be avoided within, e.g. all groups, or all variants
// across all groups).
// ponytail: nowMs*1000 stays under Number.MAX_SAFE_INTEGER until ~year 2255.
export function mintNumericId(existing, nowMs) {
  const localMax = existing.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
  const stamped = nowMs * 1000 + Math.floor(Math.random() * 1000);
  return Math.max(stamped, localMax + 1);
}

// genRecordId mints an opaque recordId for record types with no natural
// dedup slot (groups, variants, exercises, library entries, logs, ad-hoc
// sessions). Same shape as food.js/notes.js's genId.
export function genRecordId(prefix, nowMs) {
  return `${prefix}_${nowMs}_${Math.random().toString(36).slice(2, 10)}`;
}

// sessionRecordId is the deterministic slot a schedule-materialized session
// occupies: N devices resolving "next" for the same group on the same local
// date all write to this same recordId, so LWW converges on one session
// rather than creating duplicates. `date` is a "YYYY-MM-DD" local-date
// string. Ad-hoc sessions (group_id/variant_id == -1) have no such slot and
// get a random recordId via genRecordId instead.
function sessionRecordId(groupId, date) {
  return `session-${groupId}-${date}`;
}

// A body written into a deterministic recordId slot must be byte-identical on
// every device that derives it, numeric `id` included. mintNumericId reads
// now() + Math.random(), so two devices materializing `session-<g>-<date>`
// produced two different bodies; with med-9a87's clientTs: 0 floor BOTH sit at
// the floor and applyIncoming's strict `>` means neither displaces the other,
// so exercise logs can attach to both numeric ids and the loser's orphan on the
// first real transition (bd med-8j12).
//
// derivedNumericId hashes the recordId into a reserved band mintNumericId does
// not reach: mint stamps nowMs * 1000 (~1.8e15 in 2026, monotonically rising),
// ~50x above the band's [1e12, 1e12 + 2^45) ≈ [1e12, 3.6e13], comfortably
// safe-integer. 45 bits gives ~3.5e13 slots — birthday collision odds across
// even 1e5 sessions in one vault are ~1e-4.
// The one hole is mint's localMax + 1 fallback: a device whose clock reads
// before ~1973 stamps below 1e14 and falls back to localMax + 1, which on a
// vault holding derived ids lands inside the band. Bounded (a ~2^-45 chance of
// aliasing some other day's slot) and it needs a clock that broken, so it buys
// no guard here.
// ponytail: two 32-bit FNV-1a passes combined, not a real digest; a WebCrypto
// hash is async and this sits on a sync read path. Widen the combine if the
// band ever needs more than 45 bits.
const DERIVED_ID_BASE = 1e12;

function derivedNumericId(recordId) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < recordId.length; i++) {
    const c = recordId.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return DERIVED_ID_BASE + ((h1 >>> 0) * 8192 + ((h2 >>> 0) & 0x1fff));
}

// rotationRecordId is the deterministic one-row-per-group slot for rotation
// cursor state, mirroring the server's one-row-per-group table.
function rotationRecordId(groupId) {
  return `rotation-${groupId}`;
}

// findByNumericId resolves "record of type T whose body.id == n" through the
// records port — the id-self-heal lookup: always re-reads the live list
// rather than caching a recordId, so a foreign key pointing at a losing
// LWW write's id simply misses (caller treats as not-found) instead of
// resolving to stale data.
export async function findByNumericId(records, recordType, id) {
  const all = await records.list(recordType);
  return all.find((r) => !r.deleted && r.id === id) || null;
}

// Single-account cloud mode has exactly one user; the server's user_id
// column is preserved on record bodies for shape fidelity but no frontend
// code reads it (verified: no `.user_id` reference under
// web/static/js/features/workout/).
const CLOUD_USER_ID = 1;

function invalidRequest(message, code) {
  const err = new Error(message);
  err.code = code || 'invalid_request';
  return err;
}

// numOrNull ports the *int/*float64 optional-field pattern (nil in Go ==
// absent/blank in the form): empty string, null, and undefined all become
// null; isInt truncates (mirrors the target_reps_max / rotation_order
// columns being INTEGER, vs target_weight_kg's DECIMAL).
function numOrNull(v, isInt) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  // Reject non-finite (NaN and ±Infinity): a JSON literal like 1e999 parses to
  // Infinity, and `weightBase + Infinity` would poison target_weight_kg (which
  // then JSON.stringifies to null, corrupting the plan). Number.isFinite also
  // excludes NaN, preserving the prior blank/NaN→null behavior.
  if (!Number.isFinite(n)) return null;
  return isInt ? Math.trunc(n) : n;
}

function hasValue(v) {
  return v !== null && v !== undefined;
}

// -- Response shapes (mirror the Go structs' json tags, incl. omitempty) --

function toGroupResponse(record) {
  const resp = {
    id: record.id,
    name: record.name,
    is_rotating: !!record.is_rotating,
    user_id: record.user_id,
    days_of_week: record.days_of_week,
    scheduled_time: record.scheduled_time,
    notification_advance_minutes: record.notification_advance_minutes || 0,
    active: !!record.active,
    training_goal: normalizeGoal(record.training_goal),
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
  if (record.description) resp.description = record.description;
  return resp;
}

function toVariantResponse(record) {
  const resp = {
    id: record.id,
    group_id: record.group_id,
    name: record.name,
    created_at: record.created_at,
  };
  if (hasValue(record.rotation_order)) resp.rotation_order = record.rotation_order;
  if (record.description) resp.description = record.description;
  return resp;
}

// toExerciseResponse mirrors the Go read: the canonical name comes from the
// referenced library row (COALESCE(el.name, we.exercise_name)) so a library
// rename shows through in plans. (History logs snapshot exercise_name at log
// time and are intentionally unaffected.) libById is the id→library-record map
// for non-deleted library rows; omit it (or a dangling/null FK) to fall back to
// the cached exercise_name.
function toExerciseResponse(record, libById) {
  const libId = record.exercise_library_id;
  let name = record.exercise_name;
  if (hasValue(libId) && libById) {
    const lib = libById.get(libId);
    if (lib) name = lib.name;
  }
  const resp = {
    id: record.id,
    variant_id: record.variant_id,
    exercise_name: name,
    target_sets: record.target_sets,
    target_reps_min: record.target_reps_min,
    order_index: record.order_index,
  };
  if (hasValue(record.target_reps_max)) resp.target_reps_max = record.target_reps_max;
  if (hasValue(record.target_weight_kg)) resp.target_weight_kg = record.target_weight_kg;
  if (hasValue(libId)) resp.exercise_library_id = libId;
  // Optional per-plan-row equipment override (med-3gln): emitted only when
  // set. Absent means "inherit the library row's binding".
  if (hasValue(record.equipment_id)) resp.equipment_id = record.equipment_id;
  if (record.progression_rule && record.progression_rule.type !== 'none') {
    resp.progression_rule = record.progression_rule;
  }
  // training_goal is an optional per-exercise override; emit only when set —
  // absent means "inherit the routine's goal" (med-qj4.6.1).
  if (record.training_goal) resp.training_goal = record.training_goal;
  return resp;
}

function toLibraryResponse(record) {
  const resp = {
    id: record.id,
    user_id: record.user_id,
    name: record.name,
    default_sets: record.default_sets,
    default_reps_min: record.default_reps_min,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
  if (hasValue(record.default_reps_max)) resp.default_reps_max = record.default_reps_max;
  if (hasValue(record.default_weight_kg)) resp.default_weight_kg = record.default_weight_kg;
  // Optional equipment binding (med-niix.5, library-level only): emitted only
  // when set. A dangling id (equipment deleted — no cascade write) reads as
  // unbound; the UI hint resolves it against the inventory and shows nothing.
  if (hasValue(record.equipment_id)) resp.equipment_id = record.equipment_id;
  if (record.notes) resp.notes = record.notes;
  // Manual body-part override (med library tags). Omitted when unset, so rows
  // that never got one keep falling back to the static catalog's classifier.
  if (record.body_part) resp.body_part = record.body_part;
  // Other spellings this row answers to (med-l5yr.1); omitted when none.
  if (Array.isArray(record.aliases) && record.aliases.length) resp.aliases = [...record.aliases];
  return resp;
}

function toSessionResponse(record) {
  const resp = {
    id: record.id,
    group_id: record.group_id,
    variant_id: record.variant_id,
    user_id: record.user_id,
    scheduled_date: record.scheduled_date,
    scheduled_time: record.scheduled_time,
    status: record.status,
    snooze_count: record.snooze_count || 0,
  };
  if (record.started_at) resp.started_at = record.started_at;
  if (record.completed_at) resp.completed_at = record.completed_at;
  if (record.snoozed_until) resp.snoozed_until = record.snoozed_until;
  if (record.notification_message_id) resp.notification_message_id = record.notification_message_id;
  if (record.notes) resp.notes = record.notes;
  if (record.exercise_snapshot) resp.exercise_snapshot = record.exercise_snapshot;
  // med-8j5w.1: present (even null) once the session was stamped at its first
  // performance; location_name is the snapshot that survives rename/delete.
  if (isLocationStamped(record)) {
    resp.location_id = record.location_id;
    resp.location_name = record.location_name ?? null;
  }
  return resp;
}

// Stamp contract (med-8j5w.1): the location_id KEY being present (even null)
// means the session's gym was fixed at its first performance; absent means
// unstamped. Stamped only on the first real performance (ad-hoc creation, the
// actual target of the first Start, the first createLog, completion) and never
// on materialized placeholders or future planned sessions.
function isLocationStamped(session) {
  return !!session && Object.prototype.hasOwnProperty.call(session, 'location_id');
}

function toRotationResponse(record) {
  return {
    group_id: record.group_id,
    current_variant_id: record.current_variant_id,
    last_session_date: record.last_session_date || null,
    updated_at: record.updated_at,
  };
}

function toLogResponse(record) {
  const resp = {
    id: record.id,
    session_id: record.session_id,
    exercise_id: record.exercise_id,
    exercise_name: record.exercise_name,
    status: record.status,
    logged_at: record.logged_at,
    source: record.source,
  };
  if (hasValue(record.sets_completed)) resp.sets_completed = record.sets_completed;
  if (hasValue(record.reps_completed)) resp.reps_completed = record.reps_completed;
  if (hasValue(record.weight_kg)) resp.weight_kg = record.weight_kg;
  // Copies: the session page edits what it gets, and the record is sync's memo.
  if (Array.isArray(record.sets)) resp.sets = record.sets.map((s) => ({ ...s }));
  if (record.notes) resp.notes = record.notes;
  return resp;
}

// validateExerciseValues ports ValidateExerciseValues (exercise_logs.go:28):
// nil/undefined means "don't change" and is always allowed; only a present
// negative value is rejected.
function validateExerciseValues(sets, reps, weight) {
  if (hasValue(sets) && sets < 0) throw invalidRequest('sets must be non-negative');
  if (hasValue(reps) && reps < 0) throw invalidRequest('reps must be non-negative');
  if (hasValue(weight) && weight < 0) throw invalidRequest('weight must be non-negative');
}

const VALID_SET_TYPES = new Set(['normal', 'warmup', 'drop', 'failure']);

// normalizeSets validates + normalizes the optional per-set array on an
// exerciselog write (Phase 1, epic med-qj4). Absent (null/undefined) means
// "no per-set data" and preserves today's flat-scalar behavior. Each entry is
// {set_index, weight_kg>=0, reps>=0, rpe?(1-10), set_type∈normal/warmup/drop/
// failure}; set_index defaults to array position and set_type to 'normal'.
function normalizeSets(sets) {
  if (sets === null || sets === undefined) return null;
  if (!Array.isArray(sets)) throw invalidRequest('sets must be an array');
  // An empty array is "no per-set data", not "zero sets" — otherwise it would
  // zero the derived scalars and wipe any stored per-set breakdown. Collapse it
  // to the absent sentinel so create/update fall back to flat-scalar behavior.
  if (sets.length === 0) return null;
  // Cap length at the UI's add-set ceiling. This is the sole write-validation
  // seam for the cloud/MCP logs/create+update routes, so without a bound a
  // hostile/malformed write could persist a huge array that OOMs the tab when
  // toLogResponse emits it and the session card renders one row per set.
  if (sets.length > 20) throw invalidRequest('sets may not exceed 20 entries');
  return sets.map((s, i) => {
    const weight = numOrNull(s && s.weight_kg, false);
    const reps = numOrNull(s && s.reps, true);
    if (hasValue(weight) && weight < 0) throw invalidRequest('set weight_kg must be non-negative');
    if (hasValue(reps) && reps < 0) throw invalidRequest('set reps must be non-negative');
    const setType = (s && s.set_type) || 'normal';
    if (!VALID_SET_TYPES.has(setType)) {
      throw invalidRequest('set_type must be one of normal, warmup, drop, failure');
    }
    const out = {
      set_index: hasValue(s && s.set_index) ? Math.trunc(Number(s.set_index)) : i,
      weight_kg: hasValue(weight) ? weight : 0,
      reps: hasValue(reps) ? reps : 0,
      set_type: setType,
    };
    const rpe = numOrNull(s && s.rpe, false);
    if (hasValue(rpe)) {
      if (rpe < 1 || rpe > 10) throw invalidRequest('rpe must be between 1 and 10');
      out.rpe = rpe;
    }
    // The user's "It's right" on a weight-sanity flag (med-l5yr.5); only a
    // literal true is kept, absent otherwise.
    if (s && s.confirmed === true) out.confirmed = true;
    return out;
  });
}

const VALID_PROGRESSION_TYPES = new Set(['none', 'linear', 'double']);

// Load step used when a rule carries no explicit one. Same 2.5 kg the exercise
// editor sends for a blank increment field, and the step suggestExerciseTarget
// prices a goal preset's bump at for an exercise that has no saved rule yet.
const DEFAULT_INCREMENT_KG = 2.5;

// normalizeProgressionRule validates the optional opt-in progression rule on a
// workoutexercise record (Phase 4, epic med-qj4.4.1). Absent/null or
// {type:'none'} means "mirror last performance" (today's behavior) and returns
// null so nothing is persisted. Otherwise: {type:'linear'|'double',
// increment_kg>=0, min_reps?, max_reps?} — increment_kg defaults to 2.5;
// double-progression's rep window defaults are taken from the exercise's
// target reps at apply time, so min/max_reps are optional here.
function normalizeProgressionRule(input) {
  if (input === null || input === undefined) return null;
  const type = input.type || 'none';
  if (!VALID_PROGRESSION_TYPES.has(type)) {
    throw invalidRequest('progression type must be one of none, linear, double');
  }
  if (type === 'none') return null;
  const increment = numOrNull(input.increment_kg, false);
  // Cap at a physical ceiling: numOrNull already rejects non-finite, but a large
  // *finite* increment would overflow `weightBase + increment_kg` to Infinity at
  // apply time, which JSON.stringifies to null and permanently corrupts the plan.
  if (hasValue(increment) && (increment < 0 || increment > 1000)) {
    throw invalidRequest('increment_kg must be between 0 and 1000');
  }
  const out = { type, increment_kg: hasValue(increment) ? increment : DEFAULT_INCREMENT_KG };
  const minReps = numOrNull(input.min_reps, true);
  const maxReps = numOrNull(input.max_reps, true);
  if (hasValue(minReps)) {
    if (minReps < 0) throw invalidRequest('min_reps must be non-negative');
    out.min_reps = minReps;
  }
  if (hasValue(maxReps)) {
    if (maxReps < 0) throw invalidRequest('max_reps must be non-negative');
    out.max_reps = maxReps;
  }
  if (hasValue(out.min_reps) && hasValue(out.max_reps) && out.min_reps > out.max_reps) {
    throw invalidRequest('min_reps must not exceed max_reps');
  }
  return out;
}

// anchorDoubleWindow pins a double-progression rule's rep window to the
// exercise's current rep targets when the rule doesn't carry its own. Without
// this the window defaults live at apply time from `target_reps_min` — which
// progressionPatch *mutates* upward each session as prescribed reps climb — so
// the "reset to min" floor would drift up and the range collapse over
// successive sessions. The editor never sends min_reps/max_reps, so anchoring
// once at persist time keeps the window stable across automated progression.
function anchorDoubleWindow(rule, exercise) {
  if (!rule || rule.type !== 'double') return rule;
  const out = { ...rule };
  if (!hasValue(out.min_reps) && hasValue(exercise.target_reps_min)) {
    out.min_reps = exercise.target_reps_min;
  }
  const maxTarget = hasValue(exercise.target_reps_max) ? exercise.target_reps_max : exercise.target_reps_min;
  if (!hasValue(out.max_reps) && hasValue(maxTarget)) {
    out.max_reps = maxTarget;
  }
  // Re-run the ordering check normalizeProgressionRule can only enforce for an
  // explicit window: a window synthesized here from inverted exercise targets
  // (target_reps_max < target_reps_min — which validateExerciseValues doesn't
  // reject) would otherwise persist min > max and progress on the lower max.
  if (hasValue(out.min_reps) && hasValue(out.max_reps) && out.min_reps > out.max_reps) {
    throw invalidRequest('min_reps must not exceed max_reps');
  }
  return out;
}

// deriveSetScalars mirrors the Go mergePayloadValues contract
// (workout_resolver.go): sets_completed=len, reps_completed=max(reps),
// weight_kg=max(weight_kg) — so propagation, stats, and history keep working
// off the flat aggregates while the per-set array is stored alongside.
function deriveSetScalars(sets) {
  return {
    sets_completed: sets.length,
    reps_completed: sets.reduce((m, s) => Math.max(m, s.reps), 0),
    weight_kg: sets.reduce((m, s) => Math.max(m, s.weight_kg), 0),
  };
}

// holdsWork: done sets or a note, so a day change must not delete the log (bd
// med-k5eq). `sets` stores done sets only; 'completed' without a count is
// kept too, in doubt. A planned row (0 sets, no note) holds nothing.
function holdsWork(log) {
  return Number(log.sets_completed) > 0 || (Array.isArray(log.sets) && log.sets.length > 0)
    || log.status === 'completed' || !!log.notes;
}

// logWorkTotals reduces one completed log to its WORKING (non-warmup) load —
// the input to every stats aggregate added for the Load/Balance views
// (med-904.1). Warm-ups are a ramp, not work, so they contribute nothing to
// volume, hard sets or reps.
//
// Per-set logs (Phase 1, epic med-qj4) are the accurate path: Σ weight×reps
// over the working sets. Flat-scalar logs have no per-set breakdown, so they
// keep the historical sets×reps×weight math — where reps_completed is the
// per-set rep count, hence total reps = sets_completed × reps_completed.
//
// `sets` and `hard_sets` are two DIFFERENT questions and both ship:
//   sets      — coverage. Every working set, ungated. "Did I train legs at all?"
//   hard_sets — effort. Only the sets taken near enough to failure.
// Overloading one field on the effort meaning is a bug, not a simplification:
// the Balance view folds coverage and prints the body parts with zero sets
// under "Not Trained", so an effort-gated count would tell a user who squatted
// three honest RPE-5 sets that they never trained legs. Rating honestly must
// never produce falser data than not rating at all.
//
// `hard_sets` counts effort, not sets (med-vov). A working set only counts as
// HARD when it was taken near enough to failure — RIR <= NEAR_FAILURE_RIR, i.e.
// RPE >= 6 — because that is what the term means everywhere it is borrowed from
// (JEFIT's "hard set equivalents"), and a set left 5 reps in reserve is not the
// same stimulus as one taken to failure.
//   • An UNRATED work set STILL COUNTS as hard. rpe is optional per set and
//     rating only the top set is normal practice, so an unrated set means "no
//     opinion", never "too easy" — the same rule workSetStats applies to
//     unrated sets below. Anything else would silently zero this number for every
//     user who doesn't rate every single set (i.e. most of them).
//   • Flat-scalar logs carry no effort at all, so every set counts, unchanged.
// `easy_sets` is the honesty counter: the RATED-but-easy working sets this fold
// excluded, so the UI can say "42 hard · 3 easy" rather than quietly shrinking a
// number users already saw. Volume and reps are unaffected — an easy set is
// still work done, it just isn't a hard set.
//
// `flags` (weight-sanity.js flagSets, by set index, med-l5yr.5): an
// unconfirmed flagged working set still counts as coverage (`sets`) but adds
// nothing else — no volume, reps, hard/easy set or max weight.
function logWorkTotals(log, flags) {
  if (Array.isArray(log.sets) && log.sets.length > 0) {
    const work = log.sets.filter((s) => s && s.set_type !== 'warmup');
    const flagged = new Set(Array.isArray(flags) ? log.sets.filter((_, i) => flags[i]) : []);
    let volume = 0;
    let reps = 0;
    let maxWeight = 0;
    let hardSets = 0;
    let easySets = 0;
    for (const s of work) {
      if (flagged.has(s)) continue;
      const w = s.weight_kg || 0;
      const r = s.reps || 0;
      volume += w * r;
      reps += r;
      if (w > maxWeight) maxWeight = w;
      const rir = rirFromRpe(s.rpe);
      if (rir === null || rir <= NEAR_FAILURE_RIR) hardSets++;
      else easySets++;
    }
    return {
      volume_kg: volume,
      sets: work.length,
      hard_sets: hardSets,
      easy_sets: easySets,
      reps,
      max_weight_kg: maxWeight,
    };
  }
  const sets = hasValue(log.sets_completed) ? log.sets_completed : 0;
  const reps = hasValue(log.reps_completed) ? log.reps_completed : 0;
  const weight = hasValue(log.weight_kg) ? log.weight_kg : 0;
  // A flat log's flags (one per synthesized set, all one weight) are all-or-
  // nothing: flagged, it is coverage only.
  if (Array.isArray(flags) && flags.some(Boolean)) {
    return { volume_kg: 0, sets, hard_sets: 0, easy_sets: 0, reps: 0, max_weight_kg: 0 };
  }
  return {
    volume_kg: sets * reps * weight,
    sets,
    hard_sets: sets,
    easy_sets: 0,
    reps: sets * reps,
    max_weight_kg: weight,
  };
}

// workSetStats reduces a completed log to the two numbers the progression
// rules inspect: the count of work (non-warmup) sets and the *minimum* reps
// across them ("hit the target on ALL sets" ⟺ min >= target). Prefers the
// per-set array (Phase 1); when absent, falls back to the derived scalars —
// `sets`=sets_completed (count), `reps`=reps_completed (max). Returns null when
// there's nothing to judge (no reps logged), so the rule leaves the plan alone.
function workSetStats(sets, reps, perSet) {
  if (Array.isArray(perSet) && perSet.length > 0) {
    // Exclude warmup (sub-target ramp) AND drop sets (reduced load, done after
    // the work sets) from the rep-target gate: a drop set's lower reps at lighter
    // weight would otherwise drag minReps below target and suppress a legitimate
    // progression. `failure` stays — it's a work set taken to failure at working
    // weight, so its reps are a valid target judgment.
    const work = perSet.filter((s) => s.set_type !== 'warmup' && s.set_type !== 'drop');
    if (work.length === 0) return null;
    // topRpe is the RPE of the TOP (hardest-rated) work set (med-qj4.10) — the
    // same set the science table prescribes effort on ("RIR 0-2 on the top
    // set"). Unlike reps, effort is optional per set, and rating only the top
    // set is normal practice — so an unrated set means "no opinion", never
    // "easy". No work set rated at all → null → effort unknown.
    const rpes = work.map((s) => s.rpe).filter((v) => hasValue(v));
    return {
      count: work.length,
      minReps: Math.min(...work.map((s) => s.reps)),
      topRpe: rpes.length ? Math.max(...rpes) : null,
    };
  }
  if (!hasValue(reps)) return null;
  // Flat-scalar logs carry no effort at all (the scalars derive from the sets).
  return { count: hasValue(sets) ? sets : 0, minReps: reps, topRpe: null };
}

// mirrorPatch is today's "mirror last performance" write-back: best-effort
// COALESCE of the logged scalars onto the plan targets, widening
// target_reps_max→null when the log exceeds it. This is the `none` (and
// default) progression behavior.
function mirrorPatch(exercise, sets, reps, weight) {
  const targetRepsMax = (hasValue(reps) && hasValue(exercise.target_reps_max) && reps > exercise.target_reps_max)
    ? null : exercise.target_reps_max;
  return {
    target_sets: hasValue(sets) ? sets : exercise.target_sets,
    target_reps_min: hasValue(reps) ? reps : exercise.target_reps_min,
    target_reps_max: targetRepsMax,
    target_weight_kg: hasValue(weight) ? weight : exercise.target_weight_kg,
  };
}

// snapBump (med-niix.2) maps the classic `weightBase + increment_kg` proposal
// onto the bound equipment's achievable rungs. `loads` is null (or empty)
// when the exercise is unbound — the classic value passes through untouched,
// so the no-equipment path is byte-identical. Otherwise the winner is
// snapLoad's nearest rung strictly above the logged weight to
// logged+increment (tie → lower); null (already at max) holds the logged
// weight with reason 'at_max' — the caller still applies its rep rule, so a
// maxed-out double progression resets reps at the same load.
function snapBump(loads, weightBase, increment) {
  const raw = weightBase + increment;
  // A zero step is a validated "manage reps, never add weight" config
  // (normalizeProgressionRule accepts 0): hold the logged weight exactly as
  // the unbound path does, instead of snapping up a full rung.
  if (!(increment > 0)) return { raw_kg: raw, snapped_kg: weightBase, reason: null };
  if (!Array.isArray(loads) || loads.length === 0) return { raw_kg: raw, snapped_kg: raw, reason: null };
  const snapped = snapLoad(loads, weightBase, increment);
  if (snapped === null) return { raw_kg: raw, snapped_kg: weightBase, reason: 'at_max' };
  return { raw_kg: raw, snapped_kg: snapped, reason: null };
}

// progressionPatch computes the plan-target delta for a completed log under the
// exercise's opt-in progression rule (Phase 4, med-qj4.4.1). Returns a partial
// patch merged over the existing record; {} means "leave the plan unchanged"
// (condition not met — the rule holds the target steady rather than mirroring).
//   linear: all work sets hit target_reps_max (and set count >= target_sets)
//           → target_weight_kg += increment_kg; rep range stays fixed.
//   double: rep window [min,max] (defaults from the exercise's rep targets) —
//           all sets at max → weight += increment_kg and reps reset to min;
//           else all sets >= min → prescribed reps climb one toward max.
// `goal` (med-qj4.6.3, med-qj4.10) parameterizes both presets: its rep band fills
// in any target the user left unset. The LOAD BUMP itself is not effort-gated —
// hitting the rep target is enough. Nothing here changes for an exercise without
// an opt-in rule, and nothing changes for a log that carries no RPE.
// `loads` (med-niix.2) is the bound equipment's achievable rungs, resolved ONCE
// per propagate/preview/suggest pass via the exercise's row-or-library
// equipment_id (med-3gln) — null when unbound, and the load bump passes through
// untouched. Returns { patch, snap }: the plan delta plus the load proposal's
// snap detail for preview/suggest entries — raw_kg is the classic
// logged+increment where the bump fires (the held weight where it doesn't,
// null with no logged-weight anchor or under mirrorPatch, which never snaps),
// snapped_kg the proposed weight after snapping (null when the patch proposes
// none), reason 'at_max' only when bound and already on the top rung.
function progressionPatch(exercise, sets, reps, weight, perSet, goal, loads) {
  const rule = exercise.progression_rule;
  // mirrorPatch untouched (med-niix.2): none/absent rules never snap.
  if (!rule || rule.type === 'none') {
    const patch = mirrorPatch(exercise, sets, reps, weight);
    return { patch, snap: { raw_kg: null, snapped_kg: patch.target_weight_kg ?? null, reason: null } };
  }
  const stats = workSetStats(sets, reps, perSet);
  const setsOk = stats && (!hasValue(exercise.target_sets) || stats.count >= exercise.target_sets);
  // Set-count gate missed: same empty patch as before, paired with a null
  // snap (no load was proposed, snapped or otherwise). finish() is defined
  // below weightBase, so this shapes the pair inline.
  if (!setsOk) return { patch: {}, snap: { raw_kg: null, snapped_kg: null, reason: null } };
  // Anchor the bump to the LOGGED weight, not the live plan target. propagate
  // re-fires on every log write while the session is pending/in_progress (the
  // UI re-sends every existing log on each Save), so basing the increment on
  // the mutable target_weight_kg would compound it (62.5→65→67.5…) each save.
  // The logged weight is a stable input, so `logged + increment` is idempotent
  // — same seam the rep-climb already uses (stats.minReps + 1). When the log
  // carries no weight there is NO stable anchor (the plan target is the very
  // thing we mutate, so falling back to it re-compounds), so hold the weight
  // steady — double still resets reps, linear just holds the plan unchanged.
  // A bodyweight log arrives as weight_kg=0 (the UI/deriveSetScalars collapse
  // to 0, never null), so treat non-positive as "no anchor" too — otherwise a
  // bodyweight exercise on linear/double would bump its target to increment_kg.
  const weightBase = (hasValue(weight) && weight > 0) ? weight : null;
  // "Hold the plan": anchor to the stable logged weight so re-propagation is
  // idempotent. If an earlier same-session save qualified (weight += increment)
  // and a later edit no longer does, returning {} would leave that un-earned
  // bump stuck on the plan with no recovery path. No anchor → hold as-is.
  const hold = () => (hasValue(weightBase) ? { target_weight_kg: weightBase } : {});
  // `bump` records the snap mapping where the load bump fires; finish pairs
  // every patch with its snap detail so propagate (which only reads .patch)
  // stays byte-identical while preview/suggest can explain the proposal.
  let bump = null;
  const finish = (patch) => ({
    patch,
    snap: bump
      ? { raw_kg: bump.raw_kg, snapped_kg: bump.snapped_kg, reason: bump.reason }
      : { raw_kg: weightBase, snapped_kg: patch.target_weight_kg ?? null, reason: null },
  });

  // Goal-differentiated preset parameters (med-qj4.6.3). The band FILLS IN only
  // where the user left a rep target unset: an explicit target on the exercise
  // (or an anchored window on the rule) always wins. 0 is createExercise's
  // "unset" default for target_reps_min, not a real target — treated as absent
  // so the goal band can supply a meaningful gate instead of `reps >= 0`.
  const band = defaultsForGoal(goal);
  const pos = (v) => (hasValue(v) && v > 0 ? v : null);

  // No effort gate on the load bump (med-qj4.10): hitting the rep target with
  // reps still in reserve still earns the bump — that case is ALSO the effort
  // insight's (med-qj4.6.5) input, not a reason to hold the bar steady.
  // `target_rir` stays in GOAL_DEFAULTS (pinned by workout-goals.test.js), but
  // nothing in this rule reads it anymore.

  if (rule.type === 'linear') {
    const goalReps = pos(exercise.target_reps_max) ?? pos(exercise.target_reps_min) ?? band.reps_max;
    if (stats.minReps >= goalReps && hasValue(weightBase)) {
      bump = snapBump(loads, weightBase, rule.increment_kg);
      return finish({ target_weight_kg: bump.snapped_kg });
    }
    return finish(hold());
  }

  // double progression
  const minSet = pos(rule.min_reps) ?? pos(exercise.target_reps_min);
  const maxSet = pos(rule.max_reps) ?? pos(exercise.target_reps_max) ?? pos(exercise.target_reps_min);
  let min = minSet ?? band.reps_min;
  let max = maxSet ?? band.reps_max;
  // The two can cross when only ONE end was set and the goal band supplied the
  // other (e.g. an explicit 6-rep ceiling with no floor, on hypertrophy's floor
  // of 8). The band-derived end always yields — an explicit target must never be
  // rewritten by a default. Both explicit and crossed can't reach here
  // (anchorDoubleWindow rejects an inverted window at persist time); the else is
  // a defensive tie-break.
  if (min > max) {
    if (minSet === null) min = max;
    else max = min;
  }
  if (stats.minReps >= max) {
    // Reps maxed → load bump and rep reset to the floor (med-qj4.10: no effort
    // gate — the bump fires even with reps in reserve).
    const patch = { target_reps_min: min, target_reps_max: max };
    if (hasValue(weightBase)) {
      bump = snapBump(loads, weightBase, rule.increment_kg);
      patch.target_weight_kg = bump.snapped_kg;
    }
    return finish(patch);
  }
  if (stats.minReps >= min) {
    // Deliberately NOT effort-gated: reps in reserve is precisely the signal to
    // prescribe MORE REPS at the same load, which is what this branch does.
    // Track the logged weight here too. propagate merges partial patches over the
    // live (possibly already-bumped) plan, so if an earlier same-session save hit
    // max (reset → weight += increment) and a later edit drops to a mere climb,
    // omitting the weight key would leave the un-earned bump stuck on the plan.
    // weightBase is the stable logged weight, so this is idempotent.
    const patch = { target_reps_min: Math.min(stats.minReps + 1, max), target_reps_max: max };
    if (hasValue(weightBase)) patch.target_weight_kg = weightBase;
    return finish(patch);
  }
  // Below min: same idempotency anchor as the climb branch — an earlier
  // same-session save that hit max bumped the weight; without re-pinning to the
  // logged weight a later edit below min would leave that bump stuck.
  return finish(hold());
}

const VALID_LOG_STATUSES = new Set(['', 'completed', 'skipped']);

// assertNoDuplicateLibraryName ports the DB's
// `UNIQUE INDEX idx_exercise_library_user_name (user_id, name)` (migration
// 028) into an app-layer check, since the cloud records port has no SQL
// constraint to enforce it (err.code 'duplicate', mapped to 409 by the shim's
// withDuplicateStatus). Keyed by exerciseKey (med-l5yr.2): a name another live
// row answers to — its name in any case/spacing, or one of its aliases — is
// refused, the alias case naming the owning row so the user knows what to
// merge or rename. An edit that keeps the row's own key (`currentName`: a
// defaults edit, a case-only rename) is held only to the old exact-name rule,
// so a case-pair the old case-sensitive guard let in stays editable.
function assertNoDuplicateLibraryName(all, name, excludeRecordId, currentName) {
  const others = all.filter((item) => !item.deleted && item.recordId !== excludeRecordId);
  const k = exerciseKey(name);
  const keepsKey = currentName !== undefined && exerciseKey(currentName) === k;
  const nameTaken = keepsKey
    ? others.some((item) => item.name === name)
    : others.some((item) => exerciseKey(item.name) === k);
  if (nameTaken) throw invalidRequest('Exercise with this name already exists in your library', 'duplicate');
  if (keepsKey) return;
  const owner = others.find((item) => Array.isArray(item.aliases) && item.aliases.some((a) => exerciseKey(a) === k));
  if (owner) throw invalidRequest(`"${name}" is already an alias of ${owner.name}`, 'duplicate');
}

// findLibraryRowByName is THE ingestion lookup (med-l5yr.2): the live library
// row a free-form name lands on before anything new is created — an exact
// name first (keeps a pre-existing case-pair's links where they are), else the
// read-side resolver (key-equal name, else alias). Never fuzzy. null on a miss.
export function findLibraryRowByName(all, name) {
  const live = (all || []).filter((r) => r && !r.deleted);
  const exact = live.find((r) => r.name === String(name ?? '').trim());
  if (exact) return exact;
  const id = buildExerciseResolver(live)(name).libraryId;
  return id == null ? null : live.find((r) => r.id === id) || null;
}

// libraryRowAnswersTo: does `row` already answer to `name` — its own name in
// any case/spacing (a case twin included), or an alias the lookup gives it?
// A caller that already holds a row keeps it when this is true, so an edit or
// an explicit id never drifts to a lower-id twin.
function libraryRowAnswersTo(all, row, name) {
  if (exerciseKey(row.name) === exerciseKey(name)) return true;
  const hit = findLibraryRowByName(all, name);
  return Boolean(hit && hit.id === row.id);
}

// -- Exercise identity (med-l5yr.1) --
//
// exerciseKey is THE exercise-name identity: trim + lowercase + collapse inner
// whitespace. Every place that groups or matches exercises by name goes through
// it (stats, PRs, history, suggest-target, Up next, sheet scan-back), so
// spellings differing only by case or spacing are one exercise.
export function exerciseKey(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// buildExerciseResolver(libraryRows, logsNewestFirst) → resolve(name) =
// { key, name, libraryId } — the one read-side mapping from a logged name to
// the movement it belongs to. Logs are never rewritten; a library row's
// optional `aliases: string[]` folds other spellings into it on read.
//   1. key equals a live row's name key → that row (name = row.name);
//   2. else key equals one of a live row's alias keys → that row;
//   3. else unresolved: identity is the key itself, display name the spelling
//      of the newest log in `logsNewestFirst` (or the asked name).
// Exact key or alias only — never fuzzy. Ties a sync race can produce: a row's
// own name beats any alias; two rows claiming one key → the lower numeric id.
export function buildExerciseResolver(libraryRows, logsNewestFirst) {
  const rowByKey = new Map();
  const live = (libraryRows || [])
    .filter((r) => r && !r.deleted && exerciseKey(r.name))
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  for (const row of live) {
    const k = exerciseKey(row.name);
    if (!rowByKey.has(k)) rowByKey.set(k, row);
  }
  for (const row of live) {
    for (const alias of (Array.isArray(row.aliases) ? row.aliases : [])) {
      const k = exerciseKey(alias);
      if (k && !rowByKey.has(k)) rowByKey.set(k, row);
    }
  }
  const displayByKey = new Map();
  for (const log of logsNewestFirst || []) {
    const k = exerciseKey(log && log.exercise_name);
    if (k && !rowByKey.has(k) && !displayByKey.has(k)) displayByKey.set(k, String(log.exercise_name).trim());
  }
  return function resolve(name) {
    const k = exerciseKey(name);
    const hit = rowByKey.get(k);
    // An alias of a row whose name duplicates a lower-id row's (case variants
    // the old case-sensitive guard let in) answers to that winner, so one key
    // is always one row.
    const row = hit && rowByKey.get(exerciseKey(hit.name));
    if (row) return { key: exerciseKey(row.name), name: row.name, libraryId: row.id ?? null };
    return { key: k, name: displayByKey.get(k) || String(name ?? '').trim(), libraryId: null };
  };
}

// normalizeAliases cleans an `aliases` list for a library row named `ownName`:
// trimmed, non-empty, deduped by key, never the row's own name key. null /
// undefined → []; anything else that is not an array is a 400.
function normalizeAliases(list, ownName) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list)) throw invalidRequest('aliases must be a list of names');
  const seen = new Set([exerciseKey(ownName)]);
  const out = [];
  for (const raw of list) {
    const alias = String(raw ?? '').trim();
    const k = exerciseKey(alias);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(alias);
  }
  return out;
}

// takenExerciseKeys is every name + alias key of the live library rows other
// than `excludeRecordId` — an alias may not claim a key another row answers to.
function takenExerciseKeys(all, excludeRecordId) {
  const taken = new Set();
  for (const item of all) {
    if (item.deleted || item.recordId === excludeRecordId) continue;
    taken.add(exerciseKey(item.name));
    for (const a of (Array.isArray(item.aliases) ? item.aliases : [])) taken.add(exerciseKey(a));
  }
  return taken;
}

function assertAliasesFree(all, aliases, excludeRecordId) {
  const taken = takenExerciseKeys(all, excludeRecordId);
  const clash = aliases.find((a) => taken.has(exerciseKey(a)));
  if (clash) throw invalidRequest(`"${clash}" is already an exercise or alias in your library`, 'duplicate');
}

// createWorkoutDomain builds the groups/variants/exercises/library CRUD
// surface over the injected records port. Mirrors
// internal/store/workout/repo.go's group/variant/exercise/library methods +
// internal/server/workout_handlers.go's group handlers +
// internal/server/workout_crud_handlers.go's variant/exercise/library
// handlers. Session/rotation/log/stats/miband ops land in later tasks on
// this same factory.
export function createWorkoutDomain({ records, now, timeZone }) {
  async function activeRecords(type) {
    return (await records.list(type)).filter((r) => !r.deleted);
  }

  // localDateStr renders the "YYYY-MM-DD" local calendar day for `ms` in the
  // device timezone — used everywhere the Go side compares a stored
  // scheduled_date/checked date via string prefix, so day boundaries land on
  // the same instant the deterministic session recordId was minted from.
  function localDateStr(ms, tz) {
    const { year, month, day } = localDateParts(ms, tz);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // addLocalDays returns the {year, month, day} of the local calendar date
  // `daysAhead` days after `nowMs`'s local date — mirrors Go's
  // `now.AddDate(0, 0, daysAhead)` follow by Year()/Month()/Day(). Calendar-day
  // arithmetic only (no wall-clock instant involved), so plain UTC-based Date
  // math is safe here regardless of DST.
  function addLocalDays(nowMs, tz, daysAhead) {
    const { year, month, day } = localDateParts(nowMs, tz);
    const d = new Date(Date.UTC(year, month - 1, day + daysAhead));
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }

  // scheduledDateRFC renders "YYYY-MM-DD" local calendar day as an RFC3339
  // instant carrying the local offset — mirroring Go's time.Time JSON, where
  // scheduled_date is a local-zoned instant. The frontend reads only the date
  // prefix (`scheduled_date.split('T')[0]`) as the local calendar day
  // (next-card.js, history.js, sessions.js), so it MUST equal `dateStr`;
  // rendering via toISOString()/UTC would shift the day backward in
  // positive-offset zones. Value stays a parseable, correctly-ordered instant
  // for sortSessions' `new Date(...).getTime()`.
  function scheduledDateRFC(dateStr, tz) {
    const wallUtc = Date.UTC(+dateStr.slice(0, 4), +dateStr.slice(5, 7) - 1, +dateStr.slice(8, 10));
    let offMin = Math.round((wallUtc - localWallToUtcMs(wallUtc, tz)) / 60000);
    if (offMin === 0) return `${dateStr}T00:00:00Z`;
    const sign = offMin > 0 ? '+' : '-';
    offMin = Math.abs(offMin);
    const oh = String(Math.floor(offMin / 60)).padStart(2, '0');
    const om = String(offMin % 60).padStart(2, '0');
    return `${dateStr}T00:00:00${sign}${oh}:${om}`;
  }

  // parseHHMM ports fmt.Sscanf(s, "%d:%d", ...)'s leniency: digits, a colon,
  // more digits, trailing content ignored. Returns null on parse failure
  // (caller skips the group, matching the Go continue).
  function parseHHMM(s) {
    const m = /^(\d+):(\d+)/.exec(s || '');
    if (!m) return null;
    return { hour: Number(m[1]), minute: Number(m[2]) };
  }

  // -- Groups --

  async function createGroup(input) {
    const nowMs = now();
    const record = {
      recordId: genRecordId('group', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(await records.list(WORKOUT_RECORD_TYPES.GROUP), nowMs),
      user_id: CLOUD_USER_ID,
      name: (input && input.name) || '',
      description: (input && input.description) || '',
      is_rotating: !!(input && input.is_rotating),
      days_of_week: (input && input.days_of_week) || '[]',
      scheduled_time: (input && input.scheduled_time) || '',
      notification_advance_minutes: Number(input && input.notification_advance_minutes) || 0,
      training_goal: normalizeGoal(input && input.training_goal),
      // CreateGroup's INSERT omits the `active` column, so it always takes
      // the schema DEFAULT 1 regardless of what the create request sends.
      active: true,
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };
    await records.put(WORKOUT_RECORD_TYPES.GROUP, record);
    return toGroupResponse(record);
  }

  // list({activeOnly}) mirrors ListGroups(userID, activeOnly) — activeOnly
  // is only ever passed true by the (Task 3) next-workout engine; the HTTP
  // list route always passes false.
  async function listGroups({ activeOnly } = {}) {
    let all = await activeRecords(WORKOUT_RECORD_TYPES.GROUP);
    if (activeOnly) all = all.filter((g) => g.active);
    all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return all.map(toGroupResponse);
  }

  async function updateGroup(id, input) {
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, id);
    // UpdateGroup's `UPDATE ... WHERE id = ?` silently matches zero rows on
    // an unknown id — no error, so no-op here too.
    if (!group) return;
    const nowMs = now();
    await records.put(WORKOUT_RECORD_TYPES.GROUP, {
      ...group,
      name: (input && input.name) || '',
      description: (input && input.description) || '',
      is_rotating: !!(input && input.is_rotating),
      days_of_week: (input && input.days_of_week) || '[]',
      scheduled_time: (input && input.scheduled_time) || '',
      notification_advance_minutes: Number(input && input.notification_advance_minutes) || 0,
      // Key PRESENT → normalize (invalid/blank falls back to the default, as the
      // editor's select always sends a value). Key ABSENT (a non-editor writer
      // such as an MCP groups.update call built from the group list) → keep
      // the stored goal rather than silently resetting it (bd med-qj4.8).
      training_goal: input && 'training_goal' in input
        ? normalizeGoal(input.training_goal)
        : group.training_goal,
      active: !!(input && input.active),
      clientTs: nowMs,
      updated_at: new Date(nowMs).toISOString(),
    });
  }

  // deleteGroup ports DeleteGroup's precondition guards (repo.go:222) verbatim
  // — refuse while exercises remain in any of the group's variants, or while
  // sessions are still pending/active — then cascades rotation state +
  // schedule-snapshot-equivalent (none ported, see plan) + variants before
  // deleting the group itself.
  //
  // options.cancelSessions (bd med-qop3) opts into cancelling the group's
  // not-yet-completed sessions first: each goes through the existing
  // deleteSession path (tombstones logs + session), never `status: 'skipped'`
  // — a skipped session of a deleted plan would keep haunting stats/history.
  // Without the flag the precondition error stays byte-identical, and the
  // exercises-remaining guard is untouched either way. Completed/skipped
  // sessions always survive.
  async function deleteGroup(id, options) {
    const variants = (await activeRecords(WORKOUT_RECORD_TYPES.VARIANT)).filter((v) => v.group_id === id);
    const variantIds = new Set(variants.map((v) => v.id));
    const exerciseCount = (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE))
      .filter((e) => variantIds.has(e.variant_id)).length;
    if (exerciseCount > 0) {
      throw invalidRequest(`cannot delete group: remove all exercises from its variants first (${exerciseCount} remaining)`, 'precondition_failed');
    }
    const openSessions = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION))
      .filter((s) => s.group_id === id && s.status !== 'completed' && s.status !== 'skipped');
    if (openSessions.length > 0 && !(options && options.cancelSessions)) {
      const err = invalidRequest(`cannot delete group: it has ${openSessions.length} pending/active sessions`, 'precondition_failed');
      err.openSessionCount = openSessions.length;
      throw err;
    }
    for (const s of openSessions) await deleteSession(s.id);

    await records.del(WORKOUT_RECORD_TYPES.ROTATION, rotationRecordId(id));
    for (const v of variants) await records.del(WORKOUT_RECORD_TYPES.VARIANT, v.recordId);
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, id);
    if (group) await records.del(WORKOUT_RECORD_TYPES.GROUP, group.recordId);
  }

  // -- Variants --

  async function createVariant(input) {
    const nowMs = now();
    const record = {
      recordId: genRecordId('variant', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(await records.list(WORKOUT_RECORD_TYPES.VARIANT), nowMs),
      group_id: Number(input && input.group_id) || 0,
      name: (input && input.name) || '',
      rotation_order: numOrNull(input && input.rotation_order, true),
      description: (input && input.description) || '',
      created_at: new Date(nowMs).toISOString(),
    };
    await records.put(WORKOUT_RECORD_TYPES.VARIANT, record);
    return toVariantResponse(record);
  }

  // listVariants mirrors ListVariantsByGroup's
  // `ORDER BY COALESCE(rotation_order, 999), name ASC`.
  async function listVariants(groupId) {
    const all = (await activeRecords(WORKOUT_RECORD_TYPES.VARIANT)).filter((v) => v.group_id === groupId);
    all.sort((a, b) => {
      const ra = hasValue(a.rotation_order) ? a.rotation_order : 999;
      const rb = hasValue(b.rotation_order) ? b.rotation_order : 999;
      if (ra !== rb) return ra - rb;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    return all.map(toVariantResponse);
  }

  async function updateVariant(id, input) {
    const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, id);
    if (!variant) return;
    await records.put(WORKOUT_RECORD_TYPES.VARIANT, {
      ...variant,
      name: (input && input.name) || '',
      rotation_order: numOrNull(input && input.rotation_order, true),
      description: (input && input.description) || '',
      clientTs: now(),
    });
  }

  // deleteVariant cascades to its exercises first (DeleteVariant, repo.go:346).
  async function deleteVariant(id) {
    const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, id);
    if (!variant) return;
    const exercises = (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE)).filter((e) => e.variant_id === id);
    for (const e of exercises) await records.del(WORKOUT_RECORD_TYPES.EXERCISE, e.recordId);
    await records.del(WORKOUT_RECORD_TYPES.VARIANT, variant.recordId);
  }

  // -- Exercises --

  async function createExercise(input) {
    const nowMs = now();
    const record = {
      recordId: genRecordId('exercise', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(await records.list(WORKOUT_RECORD_TYPES.EXERCISE), nowMs),
      variant_id: Number(input && input.variant_id) || 0,
      exercise_name: ((input && input.exercise_name) || '').trim(),
      target_sets: Number(input && input.target_sets) || 0,
      target_reps_min: Number(input && input.target_reps_min) || 0,
      target_reps_max: numOrNull(input && input.target_reps_max, true),
      target_weight_kg: numOrNull(input && input.target_weight_kg),
      order_index: Number(input && input.order_index) || 0,
      equipment_id: numOrNull(input && input.equipment_id, true),
    };
    const rule = normalizeProgressionRule(input && input.progression_rule);
    if (rule) record.progression_rule = anchorDoubleWindow(rule, record);
    // Optional per-exercise goal override — store only a valid enum value;
    // absent/blank/invalid means inherit from the routine (med-qj4.6.1).
    const goal = input && input.training_goal;
    if (TRAINING_GOALS.includes(goal)) record.training_goal = goal;
    // med-spp / med-prk.2: promote the plan exercise into the library
    // (Exercises tab), deduped by name to match the Go (user_id, name) unique
    // index, and link back via exercise_library_id so a later library rename
    // shows through in this plan exercise. Mirrors CreateExerciseInVariant's
    // ON CONFLICT DO NOTHING upsert + FK write.
    const libId = await promoteExerciseToLibrary(record);
    if (libId) record.exercise_library_id = libId;
    await records.put(WORKOUT_RECORD_TYPES.EXERCISE, record);
    // On create the resolved name is just record.exercise_name (the trimmed name
    // we promoted from), so skip the extra libraryById() scan and match Go, which
    // trims and stores the same name in both columns.
    return toExerciseResponse(record);
  }

  // resolveEquipmentLoads (med-niix.2, med-3gln, med-x295) resolves one
  // exercise's equipment through equipmentForExercise (shared with the print
  // sheet and the session chip): the plan row's own equipment_id override,
  // else the library row's binding, else an inventory item auto-matched by
  // implement (from the name) + target_weight_kg. `exercise` is the plan row,
  // or { exercise_library_id } for a log with no plan row (its name comes from
  // the library row), or null. `kg` (the auto-match weight) defaults to the
  // row's target_weight_kg. Resolved ONCE per propagate/preview/suggest
  // pass, never per set. Unbound (nothing bound or matched, a dangling
  // explicit id, or gear with no computable loads) reads as
  // { equipment: null, loads: null }, and progression behaves exactly as
  // without equipment. An auto pick carries auto: true; explicit bindings keep
  // the { id, name, min_step_kg } shape.
  // `opts.kg` overrides the auto-match weight; `opts.locationId` is the gym to
  // resolve at (med-8j5w.1) — undefined means the ACTIVE gym, null means no
  // location (whole inventory). Propagate passes the session's stamped gym;
  // preview/suggest resolve at the active one (the destination).
  async function resolveEquipmentLoads(exercise, opts = {}) {
    if (!exercise) return { equipment: null, loads: null };
    const kg = opts.kg !== undefined ? opts.kg : exercise.target_weight_kg;
    const libraryId = exercise.exercise_library_id;
    const lib = hasValue(libraryId)
      ? await findByNumericId(records, WORKOUT_RECORD_TYPES.LIBRARY, libraryId)
      : null;
    const locations = await liveLocations(records);
    let locationId = opts.locationId;
    if (locationId === undefined) {
      const active = await activeLocation(records, locations);
      locationId = active ? active.id : null;
    }
    const location = { locationId, liveLocationIds: locations.map((l) => l.id) };
    // An explicit binding available at the location reads only its own record
    // (exactly the pre-auto path), so an unrelated malformed vault record can
    // never break it. Only an off-location binding falls through to the
    // location's auto-match candidates.
    const explicitId = equipmentIdForExercise(exercise, lib);
    const raw = (await records.list(EQUIPMENT_RECORD_TYPE)).filter((r) => !r.deleted);
    const scoped = inventoryAt(raw, location.locationId, location.liveLocationIds);
    let picked = scoped;
    if (explicitId !== null) {
      const bound = raw.find((r) => r.id === explicitId);
      picked = !bound || scoped.includes(bound) ? (bound ? [bound] : []) : [bound, ...scoped];
    }
    const inventory = picked.map(toEquipmentResponse);
    const hit = equipmentForExercise(exercise, lib, inventory, kg, location);
    if (!hit) return { equipment: null, loads: null };
    const loads = hit.item.loads_kg;
    if (!Array.isArray(loads) || loads.length === 0) return { equipment: null, loads: null };
    const equipment = { id: hit.item.id, name: hit.item.name, min_step_kg: minStep(loads) };
    if (hit.auto) equipment.auto = true;
    return { equipment, loads };
  }

  // libraryById maps id → non-deleted library record, for resolving the
  // canonical exercise name on read (the JS side of the Go LEFT JOIN).
  async function libraryById() {
    const m = new Map();
    for (const item of await activeRecords(WORKOUT_RECORD_TYPES.LIBRARY)) m.set(item.id, item);
    return m;
  }

  // promoteExerciseToLibrary upserts a library record from a plan exercise,
  // seeding defaults from its targets, and returns the library row's numeric id
  // (existing or newly minted). No-op returning null when the name is blank.
  // The upsert-by-name counterpart of the Go upsert; returning the existing id
  // makes "same name twice = one library row" hold on both create and update.
  async function promoteExerciseToLibrary(exercise, currentLibraryId) {
    const name = (exercise.exercise_name || '').trim();
    if (!name) return null;
    const all = await records.list(WORKOUT_RECORD_TYPES.LIBRARY);
    // An edit keeps its link while that row still answers to the name, so a
    // sets-only edit never re-points it to a lower-id case twin.
    const current = currentLibraryId != null && all.find((r) => !r.deleted && r.id === currentLibraryId);
    if (current && libraryRowAnswersTo(all, current, name)) return current.id;
    // Case/spacing variants and aliases link to the row they name (the plan
    // row keeps its typed exercise_name snapshot; reads go through the FK).
    const existing = findLibraryRowByName(all, name);
    if (existing) return existing.id;
    const nowMs = now();
    const id = mintNumericId(all, nowMs);
    await records.put(WORKOUT_RECORD_TYPES.LIBRARY, {
      recordId: genRecordId('library', nowMs),
      clientTs: nowMs,
      deleted: false,
      id,
      user_id: CLOUD_USER_ID,
      name,
      default_sets: exercise.target_sets,
      default_reps_min: exercise.target_reps_min,
      default_reps_max: exercise.target_reps_max,
      default_weight_kg: exercise.target_weight_kg,
      notes: '',
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    });
    return id;
  }

  async function listExercises(variantId) {
    const all = (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE)).filter((e) => e.variant_id === variantId);
    all.sort((a, b) => a.order_index - b.order_index);
    const libById = await libraryById();
    return all.map((e) => toExerciseResponse(e, libById));
  }

  async function updateExercise(id, input) {
    const exercise = await findByNumericId(records, WORKOUT_RECORD_TYPES.EXERCISE, id);
    if (!exercise) return;
    const updated = {
      ...exercise,
      exercise_name: ((input && input.exercise_name) || '').trim(),
      target_sets: Number(input && input.target_sets) || 0,
      target_reps_min: Number(input && input.target_reps_min) || 0,
      target_reps_max: numOrNull(input && input.target_reps_max, true),
      target_weight_kg: numOrNull(input && input.target_weight_kg),
      order_index: Number(input && input.order_index) || 0,
      clientTs: now(),
    };
    // Replace the rule from the incoming payload. normalize returns null for an
    // explicit `none`; only then (i.e. the key is PRESENT) do we clear a stored
    // rule. A payload that OMITS the key entirely (e.g. the MCP
    // workouts.exercises.update op, whose body schema has no progression_rule
    // field, or any non-editor writer) must PRESERVE the stored rule rather than
    // silently wipe the user's opt-in progression config. The web editor always
    // sends the key, so its "None clears the rule" behavior is unchanged.
    const rule = normalizeProgressionRule(input && input.progression_rule);
    if (rule) {
      // Preserve an already-anchored double window when the payload omits it —
      // the editor only round-trips {type, increment_kg}. anchorDoubleWindow
      // would otherwise re-derive min/max from target_reps_min, which
      // progressionPatch has already climbed, collapsing the range on any edit.
      // BUT only preserve when BOTH visible rep targets are unchanged from the
      // stored exercise. The editor loads target_reps_{min,max} and writes them
      // back verbatim (parseInt round-trip), so an untouched save re-sends the
      // stored — possibly climbed — values; a deliberate range change (either
      // floor OR ceiling, e.g. 8-12 → 6-12) moves at least one and must re-anchor
      // to the new targets rather than keep the stale hidden window. Comparing
      // the ceiling alone missed floor-only edits, keeping a stale reset floor.
      const prev = exercise.progression_rule;
      const targetsUnchanged =
        updated.target_reps_min === exercise.target_reps_min &&
        updated.target_reps_max === exercise.target_reps_max;
      if (rule.type === 'double' && prev && prev.type === 'double' && targetsUnchanged) {
        if (!hasValue(rule.min_reps) && hasValue(prev.min_reps)) rule.min_reps = prev.min_reps;
        if (!hasValue(rule.max_reps) && hasValue(prev.max_reps)) rule.max_reps = prev.max_reps;
      }
      updated.progression_rule = anchorDoubleWindow(rule, updated);
    } else if (input && 'progression_rule' in input) {
      delete updated.progression_rule;
    }
    // Per-plan-row equipment override (med-3gln): key PRESENT (even null)
    // replaces the stored override — null clears it back to "inherit the
    // library binding"; a payload that OMITS the key preserves the stored
    // value (same rule as progression_rule/training_goal above, and as
    // equipment_id on updateLibraryItem in #897).
    if (input && 'equipment_id' in input) updated.equipment_id = numOrNull(input.equipment_id, true);
    // Per-exercise goal override: a valid enum sets it; the editor sending a
    // blank value (key PRESENT) clears it back to "inherit"; a payload that
    // OMITS the key preserves the stored override (mirrors progression_rule).
    const goal = input && input.training_goal;
    if (TRAINING_GOALS.includes(goal)) updated.training_goal = goal;
    else if (input && 'training_goal' in input) delete updated.training_goal;
    // Mirror the Go UpdateExercise upsert-by-name: relink the FK to the library
    // row for the (possibly changed) name.
    // Clear the FK on a blank name (promote returns null) so the read falls back
    // to the cached exercise_name and no whitespace-only library row is created —
    // matching Go, which nulls the FK on a blank name (repo.go UpdateExercise).
    updated.exercise_library_id = (await promoteExerciseToLibrary(updated, exercise.exercise_library_id)) ?? null;
    await records.put(WORKOUT_RECORD_TYPES.EXERCISE, updated);
  }

  // linkExerciseLibrary is the boot backfill (med-prk.2, the JS mirror of
  // migration 076): every live plan exercise with a name but no
  // exercise_library_id gets linked to its by-name library row. A read-side
  // transition (docs/cloud-mode.md guard 3), so it is a link-only CAS on the
  // version it read, stamped exactly row.clientTs + 1 (repointSlot precedent,
  // bd med-qsq3), never updateExercise's six-field rewrite at now(): any real
  // edit, here or on another device, wins (bd med-czhv). Resolves the number
  // of rows attempted.
  async function linkExerciseLibrary() {
    const refless = (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE)).filter((r) => (
      (r.exercise_name || '').trim() && r.exercise_library_id == null
    ));
    for (const row of refless) {
      const libId = await promoteExerciseToLibrary(row, null);
      await records.putIfUnchanged(WORKOUT_RECORD_TYPES.EXERCISE, { ...row, exercise_library_id: libId, clientTs: 0 }, row);
    }
    return refless.length;
  }

  async function deleteExercise(id) {
    const exercise = await findByNumericId(records, WORKOUT_RECORD_TYPES.EXERCISE, id);
    if (exercise) await records.del(WORKOUT_RECORD_TYPES.EXERCISE, exercise.recordId);
  }

  // -- Exercise library --

  async function createLibraryItem(input) {
    const name = ((input && input.name) || '').trim();
    if (!name) throw invalidRequest('Name is required');
    const all = await records.list(WORKOUT_RECORD_TYPES.LIBRARY);
    assertNoDuplicateLibraryName(all, name, null);
    const aliases = normalizeAliases(input && input.aliases, name);
    assertAliasesFree(all, aliases, null);
    const nowMs = now();
    const record = {
      recordId: genRecordId('library', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(all, nowMs),
      user_id: CLOUD_USER_ID,
      name,
      default_sets: Number(input && input.default_sets) || 0,
      default_reps_min: Number(input && input.default_reps_min) || 0,
      default_reps_max: numOrNull(input && input.default_reps_max, true),
      default_weight_kg: numOrNull(input && input.default_weight_kg),
      notes: (input && input.notes) || '',
      body_part: ((input && input.body_part) || '').trim(),
      equipment_id: numOrNull(input && input.equipment_id, true),
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };
    if (aliases.length) record.aliases = aliases;
    await records.put(WORKOUT_RECORD_TYPES.LIBRARY, record);
    return toLibraryResponse(record);
  }

  // listUniqueExercises ports ListAllUniqueExercises (repo.go:448): the
  // exercise library when it has entries, else the highest-id row per distinct
  // exercise name across every variant, alphabetical. Shape is WorkoutExercise
  // either way.
  async function listUniqueExercises() {
    const lib = await listLibrary();
    if (lib.length > 0) {
      return lib.map((item) => toExerciseResponse({
        id: item.id,
        variant_id: 0,
        exercise_name: item.name,
        target_sets: item.default_sets,
        target_reps_min: item.default_reps_min,
        target_reps_max: item.default_reps_max,
        target_weight_kg: item.default_weight_kg,
        order_index: 0,
      }));
    }
    const latestByName = new Map();
    for (const e of await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE)) {
      const prev = latestByName.get(e.exercise_name);
      if (!prev || e.id > prev.id) latestByName.set(e.exercise_name, e);
    }
    return [...latestByName.values()]
      .sort((a, b) => a.exercise_name.localeCompare(b.exercise_name))
      .map((e) => toExerciseResponse(e));
  }

  async function listLibrary() {
    const all = await activeRecords(WORKOUT_RECORD_TYPES.LIBRARY);
    all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return all.map(toLibraryResponse);
  }

  async function updateLibraryItem(id, input) {
    const item = await findByNumericId(records, WORKOUT_RECORD_TYPES.LIBRARY, id);
    if (!item) return;
    const name = ((input && input.name) || '').trim();
    if (!name) throw invalidRequest('Name is required');
    const all = await records.list(WORKOUT_RECORD_TYPES.LIBRARY);
    assertNoDuplicateLibraryName(all, name, item.recordId, item.name);
    // aliases (med-l5yr.1): a payload that OMITS the key (the library editor,
    // the MCP update op) keeps the stored list; a present key replaces it.
    let aliases;
    if (input && 'aliases' in input) {
      aliases = normalizeAliases(input.aliases, name);
      assertAliasesFree(all, aliases, item.recordId);
    } else {
      aliases = Array.isArray(item.aliases) ? item.aliases : [];
    }
    // A rename keeps its history: the old name becomes an alias, so logs saved
    // under it still resolve to this row. A case/spacing-only rename keeps the
    // key and needs none; an old name another row already answers to is left
    // to that row.
    if (exerciseKey(item.name) !== exerciseKey(name)
      && !takenExerciseKeys(all, item.recordId).has(exerciseKey(item.name))) {
      aliases = [...aliases, item.name];
    }
    // Re-normalize: drops an alias equal to the new name (a rename back).
    aliases = normalizeAliases(aliases, name);
    const nowMs = now();
    const next = {
      ...item,
      name,
      default_sets: Number(input && input.default_sets) || 0,
      default_reps_min: Number(input && input.default_reps_min) || 0,
      default_reps_max: numOrNull(input && input.default_reps_max, true),
      default_weight_kg: numOrNull(input && input.default_weight_kg),
      notes: (input && input.notes) || '',
      body_part: ((input && input.body_part) || '').trim(),
      // A payload that OMITS the key (e.g. the MCP exercise_library.update
      // op, whose schema declares no equipment_id) preserves the stored
      // binding; only an explicit null clears it. Mirrors progression_rule
      // on updateExercise — and keeps a failed inventory read (which omits
      // the key, see library.js) from silently unbinding.
      equipment_id: (input && 'equipment_id' in input)
        ? numOrNull(input.equipment_id, true)
        : item.equipment_id ?? null,
      clientTs: nowMs,
      updated_at: new Date(nowMs).toISOString(),
    };
    if (aliases.length) next.aliases = aliases;
    else delete next.aliases;
    await records.put(WORKOUT_RECORD_TYPES.LIBRARY, next);
  }

  // An alias × is one intent against the current row, not a replacement of
  // the editor's older name/defaults/aliases snapshot. Unseen remote writes
  // still follow normal LWW; changes already present locally are preserved.
  async function removeLibraryAlias(id, alias) {
    const key = exerciseKey(alias);
    if (!key) throw invalidRequest('Alias is required');
    const item = await findByNumericId(records, WORKOUT_RECORD_TYPES.LIBRARY, id);
    if (!item) throw invalidRequest('Library exercise not found', 'not_found');
    const current = Array.isArray(item.aliases) ? item.aliases : [];
    const aliases = current.filter((name) => exerciseKey(name) !== key);
    if (key === exerciseKey(item.name) || aliases.length === current.length) return toLibraryResponse(item);
    const nowMs = now();
    const next = { ...item, clientTs: nowMs, updated_at: new Date(nowMs).toISOString() };
    if (aliases.length) next.aliases = aliases;
    else delete next.aliases;
    await records.put(WORKOUT_RECORD_TYPES.LIBRARY, next);
    return toLibraryResponse(next);
  }

  // setLibraryBodyPart tags the library row `name` resolves to (case-
  // insensitive, or an alias) and touches nothing else on it; a name with no
  // row yet — an exercise logged straight into a session — gets a bare row so
  // the tag has a home (listUniqueExercises already treats the library as the
  // user's exercise vocabulary, so a bare row is consistent, not noise).
  async function setLibraryBodyPart(name, bodyPart) {
    const cleanName = String(name || '').trim();
    const bp = String(bodyPart || '').trim();
    if (!cleanName) throw invalidRequest('Name is required');
    const existing = findLibraryRowByName(await records.list(WORKOUT_RECORD_TYPES.LIBRARY), cleanName);
    if (existing) {
      const nowMs = now();
      await records.put(WORKOUT_RECORD_TYPES.LIBRARY, {
        ...existing, body_part: bp, clientTs: nowMs, updated_at: new Date(nowMs).toISOString(),
      });
      return toLibraryResponse({ ...existing, body_part: bp });
    }
    return createLibraryItem({ name: cleanName, body_part: bp });
  }

  async function deleteLibraryItem(id) {
    const item = await findByNumericId(records, WORKOUT_RECORD_TYPES.LIBRARY, id);
    if (!item) return;
    // Mirror Go's DeleteExerciseLibraryItem: snapshot this library row's
    // (possibly renamed) name into every plan exercise that still references it
    // and clear the FK, so deleting a library item leaves plans showing its last
    // name instead of reverting to a stale cached exercise_name + dangling ref.
    const refless = (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE))
      .filter((e) => e.exercise_library_id === id);
    for (const ex of refless) {
      await records.put(WORKOUT_RECORD_TYPES.EXERCISE, {
        ...ex,
        exercise_name: item.name,
        exercise_library_id: null,
        clientTs: now(),
      });
    }
    await records.del(WORKOUT_RECORD_TYPES.LIBRARY, item.recordId);
  }

  // mergeLibraryItem (med-l5yr.3) folds a duplicate into the live row
  // `into_id`. Source = `id` (a live row) or `name` (a row it resolves to, else
  // a name only history carries — GET /api/workout/exercises/names). Its name
  // and aliases become aliases of the target, so its logs resolve there on
  // read (logs are never rewritten); the target's empty body_part /
  // equipment_id / notes are filled from it (defaults stay the target's);
  // plan rows linked to it re-point to the target; the source row is
  // tombstoned. A history-only source only adds the alias. Undo is manual:
  // remove the alias (and re-create the row).
  async function mergeLibraryItem(input) {
    const hasId = input && input.id !== undefined && input.id !== null;
    const name = String((input && input.name) ?? '').trim();
    if (hasId === Boolean(name)) throw invalidRequest('Pass exactly one of id or name');
    const all = await records.list(WORKOUT_RECORD_TYPES.LIBRARY);
    const live = all.filter((r) => !r.deleted);
    const into = live.find((r) => r.id === Number(input.into_id));
    if (!into) throw invalidRequest('into_id must be a library exercise');
    const source = hasId ? live.find((r) => r.id === Number(input.id)) : findLibraryRowByName(all, name);
    if (hasId && !source) throw invalidRequest('id must be a library exercise');
    if (source && source.id === into.id) throw invalidRequest('Cannot merge an exercise into itself');
    // A name that is only another row's alias names one spelling, not the row:
    // refuse rather than tombstone that row by accident.
    if (source && !hasId && exerciseKey(source.name) !== exerciseKey(name)) {
      throw invalidRequest(`"${name}" is an alias of ${source.name}; merge ${source.name} itself`);
    }
    if (!source) {
      const k = exerciseKey(name);
      const logs = await activeRecords(WORKOUT_RECORD_TYPES.LOG);
      if (!logs.some((l) => exerciseKey(l.exercise_name) === k)) {
        throw invalidRequest(`No exercise named "${name}" in your library or history`, 'not_found');
      }
    }
    // A spelling a third row already answers to (a case twin) stays with it,
    // reported back as skipped_aliases.
    const thirdRows = live.filter((r) => r.recordId !== into.recordId && (!source || r.recordId !== source.recordId));
    const added = source ? [source.name, ...(Array.isArray(source.aliases) ? source.aliases : [])] : [name];
    const kept = [];
    const skipped = [];
    for (const a of added) {
      const owner = findLibraryRowByName(thirdRows, a);
      if (owner) skipped.push({ name: a, owner: owner.name });
      else kept.push(a);
    }
    const aliases = normalizeAliases([...(Array.isArray(into.aliases) ? into.aliases : []), ...kept], into.name);
    const nowMs = now();
    const next = { ...into, clientTs: nowMs, updated_at: new Date(nowMs).toISOString() };
    if (aliases.length) next.aliases = aliases;
    if (source) {
      if (!into.body_part && source.body_part) next.body_part = source.body_part;
      if (!hasValue(into.equipment_id) && hasValue(source.equipment_id)) next.equipment_id = source.equipment_id;
      if (!into.notes && source.notes) next.notes = source.notes;
    }
    // Target first: a merge cut short still resolves the source's history.
    await records.put(WORKOUT_RECORD_TYPES.LIBRARY, next);
    if (source) {
      for (const ex of (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE)).filter((e) => e.exercise_library_id === source.id)) {
        await records.put(WORKOUT_RECORD_TYPES.EXERCISE, {
          ...ex, exercise_library_id: into.id, exercise_name: into.name, clientTs: now(),
        });
      }
      await records.del(WORKOUT_RECORD_TYPES.LIBRARY, source.recordId);
    }
    const resp = toLibraryResponse(next);
    if (skipped.length) resp.skipped_aliases = skipped;
    return resp;
  }

  // -- Rotation state --

  async function getRotationState(groupId) {
    const all = await activeRecords(WORKOUT_RECORD_TYPES.ROTATION);
    const rec = all.find((r) => r.recordId === rotationRecordId(groupId));
    return rec ? toRotationResponse(rec) : null;
  }

  async function initializeRotation(groupId, startingVariantId) {
    // Go's INSERT OR REPLACE happily writes a group_id=0 row from an empty
    // request body; refuse instead, so a malformed MCP call can't strand an
    // orphan rotation record in the vault (LWW never garbage-collects it).
    if (!groupId || !startingVariantId) {
      throw invalidRequest('group_id and starting_variant_id are required');
    }
    const nowMs = now();
    const record = {
      recordId: rotationRecordId(groupId),
      clientTs: nowMs,
      deleted: false,
      group_id: groupId,
      current_variant_id: startingVariantId,
      last_session_date: null,
      updated_at: new Date(nowMs).toISOString(),
    };
    await records.put(WORKOUT_RECORD_TYPES.ROTATION, record);
    return toRotationResponse(record);
  }

  // advanceRotation ports AdvanceRotation (repo.go:653): variants ordered by
  // rotation_order/name, circular next, reset-to-0 when the cursor no longer
  // matches a variant. Deviation from the Go source: Go errors when no
  // rotation state row exists yet, because the background scheduler
  // auto-initializes one (internal/scheduler/workout.go:198) on its first
  // tick for a rotating group — that scheduler loop is out of scope for
  // C2d (see plan Overview), so nothing else in this file would ever call
  // initializeRotation. Auto-initializing here (to the first variant) keeps
  // rotation actually advancing in cloud mode instead of silently never
  // starting. `by` goes to moveRotation: who moves it.
  async function advanceRotation(groupId, by) {
    const variants = await listVariants(groupId);
    if (variants.length === 0) throw invalidRequest(`no variants found for group ${groupId}`);

    let state = await getRotationState(groupId);
    if (!state) state = await initializeRotation(groupId, variants[0].id);

    let currentIndex = variants.findIndex((v) => v.id === state.current_variant_id);
    if (currentIndex === -1) currentIndex = 0;
    const nextVariantId = variants[(currentIndex + 1) % variants.length].id;
    await moveRotation(groupId, nextVariantId, by);
    return nextVariantId;
  }

  // The sessions whose skip or completion last moved the group's cursor, newest
  // first (bd med-909d). On the cursor's own record, so that a move and its mark
  // are stored and synced as one.
  async function movedBySessions(groupId) {
    const rec = (await activeRecords(WORKOUT_RECORD_TYPES.ROTATION)).find((r) => r.recordId === rotationRecordId(groupId));
    return (rec && Array.isArray(rec.moved_by_session_ids)) ? rec.moved_by_session_ids : [];
  }

  // moveRotation puts the group's cursor on variantId (a user action: now())
  // and re-points the untouched pendings from today on at the derived floor. Shared by
  // advanceRotation (circular next) and setVariant (a picked plan day).
  // `closed`: the session whose closing moves it, kept in moved_by_session_ids.
  // `replanned`: the session whose slot the user puts on another plan day; it
  // leaves the list, so closing it counts again.
  async function moveRotation(groupId, nextVariantId, { closed = null, replanned = null } = {}) {
    const movedBy = (await movedBySessions(groupId)).filter((id) => id !== closed && id !== replanned);
    if (closed) movedBy.unshift(closed);
    const nowMs = now();
    await records.put(WORKOUT_RECORD_TYPES.ROTATION, {
      recordId: rotationRecordId(groupId),
      clientTs: nowMs,
      deleted: false,
      group_id: groupId,
      current_variant_id: nextVariantId,
      last_session_date: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
      moved_by_session_ids: movedBy.slice(0, 10),
    });
    // A future day materialized off the OLD cursor keeps its stale variant_id.
    // getNext's PRIORITY 2 renders the LIVE cursor for that day, so the card and
    // the record disagree, and everything that reads the record instead of the
    // card — startSession, completeSession's exercise_snapshot, listSessions,
    // the session modal's plan prefill — uses the stale variant (bd med-my8f).
    // Re-point the sessions it is safe to move and only those: same group, today
    // or later, never acted on (pending/notified, no started_at/completed_at),
    // no per-session plan copy, no logs. A started, customized or logged session
    // keeps its variant — swapping it under an existing exercise_snapshot or logs
    // is exactly the corruption that reverted the first attempt at this fix.
    // Nothing to rebuild on the ones that do move: a session only grows an
    // exercise_snapshot at completion or on a planned-exercise removal, and both
    // are excluded here, so the moved session keeps falling back to the live
    // variant's exercises.
    // clientTs is the rule-12 DERIVED FLOOR (0), even though the rotation record
    // above is stamped now(): the user acted on the rotation, but this is a blind
    // read-modify-write of a DIFFERENT record they never touched, and LWW replaces
    // the whole body (sync.js applyIncoming), not the one field. Stamped now(),
    // this device's possibly-stale mirror of the session would win — resurrecting
    // a tombstone another device wrote (deleteSession; next-variant no longer
    // leaves one, bd med-qhpu), reverting a pre-skip, or dropping a snooze. The floor still propagates: writeRecord's
    // nextClientTs promotes it to `existing.clientTs + 1`, so it beats the
    // floor-stamped materialization it corrects while losing to any real,
    // wall-clock-stamped action on the same slot. Exactly its standing.
    // The rotation cursor is the source of truth either way — getNext, the card
    // and reminders.js all render from it — so a lost re-point is cosmetic drift
    // in the record, not a wrong workout.
    // A lost re-point is healed by getNext/listPlans (repointSlot below, bd
    // med-qsq3) the next time that slot is the card's, so it is drift only
    // until then.
    const todayStr = localDateStr(nowMs, timeZone);
    for (const s of await activeRecords(WORKOUT_RECORD_TYPES.SESSION)) {
      if (s.group_id !== groupId || s.variant_id === nextVariantId) continue;
      // Moved the plan, so it was done or skipped on the day it holds: the one
      // being closed now (closeSession stores it next) or one cut short there.
      if (movedBy.includes(s.id)) continue;
      // Date prefix as a STRING, never via UTC parts: scheduled_date is local
      // midnight stamped with the minting device's offset, so re-rendering it in
      // another zone shifts the day (same rule reminders.js documents).
      // Today's untouched row moves too (bd med-q6l3): minted early off the old
      // cursor, then a late Skip on yesterday advances it, and the card says Pull
      // while Start would start the row's Push. repointSlot's guards keep a
      // started or acted-on today's row in place.
      if (String(s.scheduled_date).slice(0, 10) < todayStr) continue;
      await repointSlot(s, nextVariantId);
    }
  }

  // repointSlot moves an untouched session onto variantId: never acted on
  // (pending/notified, no started_at/completed_at), no per-session plan copy,
  // no logs. Anything else keeps its variant (see moveRotation above).
  // Compare-and-swap on the version `s` the caller read (bd med-q6l3): a Start,
  // Finish or delete that landed since (another tab, a pulled op) keeps the
  // slot, instead of this stale body being promoted over it. putIfUnchanged
  // stamps exactly s.clientTs + 1 (bd med-qsq3), so the rewrite outranks only
  // the version it read.
  // ponytail: the no-logs check runs before the CAS and createLog never
  // rewrites the session row, so a log added in between, or a peer's log this
  // device has not pulled yet, does not stop the re-point (bd med-qsq3 C). The
  // result is a mislabel (variant_id disagrees with the logs), not data loss.
  // Closing it needs the session row to carry its log state, which is a new
  // real write per log; not worth it for this window.
  // Resolves the stored row, or null when the guards keep `s` as it is.
  async function repointSlot(s, variantId) {
    if (s.status !== 'pending' && s.status !== 'notified') return null;
    if (s.started_at || s.completed_at || s.exercise_snapshot) return null;
    if ((await countSessionExerciseLogs(s.id)) > 0) return null;
    return records.putIfUnchanged(WORKOUT_RECORD_TYPES.SESSION, { ...s, variant_id: variantId, clientTs: 0 }, s);
  }

  // healSlot re-points a session the card is about to show (getNext P0/P1/P2,
  // listPlans) when it disagrees with its rotation cursor (bd med-qsq3 A). Two
  // devices that moved the rotation concurrently offline both re-point the same
  // row to the same clientTs with different variant_ids, and strict-`>` LWW
  // never converges that tie. The rotation record does converge (it is stamped
  // now()), so re-pointing to it writes a row one above the tie that every
  // device then takes. A re-point that lost its CAS heals the same way. Same
  // reach as moveRotation: rotating groups only (a flat group's card shows its
  // first day, and setVariant's pick there must stand), today or later, and
  // repointSlot's guards. Returns the row to show.
  async function healSlot(s) {
    if (!(s.group_id > 0)) return s;
    if (String(s.scheduled_date).slice(0, 10) < localDateStr(now(), timeZone)) return s;
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, s.group_id);
    if (!group || !group.is_rotating) return s;
    // Its own day when it moved the plan and its closing is not stored or synced
    // yet: it keeps the day that was done (closeSession, bd med-909d).
    const variantId = await slotVariantId(group, s);
    if (!variantId || s.variant_id === variantId) return s;
    // deleteVariant leaves the cursor where it was, so the cursor can name a
    // dead day. Never move a row onto one.
    if (!(await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, variantId))) return s;
    const stored = await repointSlot(s, variantId);
    return stored && !stored.deleted ? stored : s;
  }

  // tryAdvanceRotation moves the plan on for a session being closed, unless it
  // did already. A session without a rotating plan, or whose plan has no days
  // left, closes all the same. A failed write propagates, unlike service.go's
  // best effort: closeSession then stores nothing, so the user's retry still
  // moves the plan (bd med-909d).
  async function tryAdvanceRotation(session) {
    if (!session) return;
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, session.group_id);
    if (!group || !group.is_rotating) return;
    if ((await movedBySessions(group.id)).includes(session.id)) return;
    if ((await listVariants(group.id)).length === 0) return;
    await advanceRotation(group.id, { closed: session.id });
  }

  // closeSession is the one write of a skip or completion: it moves the plan on,
  // once per workout, and stores the row (bd med-909d). A session is one workout
  // however often it is closed: skipped by button, then done after all by text;
  // started again and finished again. Closed before = the plan has moved; the
  // cursor's moved_by_session_ids remembers that across a re-open to in_progress.
  // The cursor goes first: cut short before the row is stored, the workout is
  // still open, and closing it again finds the mark and does not count twice.
  // ponytail: the list holds 10 sessions and is last-writer-wins with its
  // cursor. A session skipped, re-opened after 10 later ones (or after losing
  // its mark to a peer's concurrent move) and finished counts again.
  async function closeSession(session, fields) {
    const closedBefore = session.status === 'skipped' || session.status === 'completed' || !!session.completed_at;
    if (!closedBefore) await tryAdvanceRotation(session);
    await records.put(WORKOUT_RECORD_TYPES.SESSION, { ...session, ...fields });
  }

  // resolveVariantId ports next.go's resolveVariantID: the rotation cursor for
  // rotating groups (whatever it is, even if stale — matches Go, which does
  // not validate it here), else the first variant. Returns 0 (no variants).
  async function resolveVariantId(group) {
    if (group.is_rotating) {
      const state = await getRotationState(group.id);
      if (state) return state.current_variant_id;
    }
    const variants = await listVariants(group.id);
    return variants.length > 0 ? variants[0].id : 0;
  }

  // slotVariantId is the day an open slot stands for: the plan's position, or
  // the slot's own day when its skip or completion moved the plan and was cut
  // short before the row was stored (closeSession, bd med-ulqa). A day deleted
  // from the plan since does not count.
  async function slotVariantId(group, session) {
    const cursorId = await resolveVariantId(group);
    if (!session || !group.is_rotating || session.variant_id === cursorId) return cursorId;
    if (!(await movedBySessions(group.id)).includes(session.id)) return cursorId;
    return (await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, session.variant_id)) ? session.variant_id : cursorId;
  }

  // -- Sessions --

  async function findSession(id) {
    return findByNumericId(records, WORKOUT_RECORD_TYPES.SESSION, id);
  }

  // locationStamp is the active gym as session fields; {} when the session is
  // already stamped (a resume / repeated Start must never move the gym).
  async function locationStamp(session) {
    if (isLocationStamped(session)) return {};
    const loc = await activeLocation(records);
    return { location_id: loc ? loc.id : null, location_name: loc ? loc.name : null };
  }

  // stampSessionLocation writes the stamp onto an unstamped session as a
  // side annotation, not a transition: it takes the floor (existing.clientTs
  // + 1) instead of now(), so it outranks only the version it read and never a
  // concurrent real write from another device (a Start elsewhere must not be
  // reverted to 'pending' by this device logging a set). If such a write wins,
  // that writer stamped the session itself. Returns the session as stored.
  async function stampSessionLocation(session) {
    const stamp = await locationStamp(session);
    if (!('location_id' in stamp)) return session;
    const updated = { ...session, ...stamp, clientTs: (Number(session.clientTs) || 0) + 1 };
    await records.put(WORKOUT_RECORD_TYPES.SESSION, updated);
    return updated;
  }

  // setSessionLocation is the explicit session-header switch: changes the gym
  // future resolutions for this session use (no retroactive re-propagation).
  // null = no location; any other id must name a live location. Returns the
  // session response, or null when the session does not exist.
  async function setSessionLocation(id, locationId) {
    const session = await findSession(id);
    if (!session) return null;
    let loc = null;
    if (locationId !== null && locationId !== undefined) {
      const n = Number(locationId);
      loc = Number.isInteger(n) && n > 0 ? (await liveLocations(records)).find((l) => l.id === n) : null;
      if (!loc) throw invalidRequest('location_id does not name a location');
    }
    const updated = {
      ...session, location_id: loc ? loc.id : null, location_name: loc ? loc.name : null, clientTs: now(),
    };
    await records.put(WORKOUT_RECORD_TYPES.SESSION, updated);
    return toSessionResponse(updated);
  }

  async function countSessionExerciseLogs(sessionId) {
    const logs = await activeRecords(WORKOUT_RECORD_TYPES.LOG);
    return logs.filter((l) => l.session_id === sessionId).length;
  }

  // createAdHocSession ports CreateAdHocSession (repo.go:721): -1/-1 sentinel
  // group/variant, already in_progress, started_at=now. The HTTP handler
  // wraps this in `{session, group_name: "Ad-hoc Workout", variant_name: ""}`
  // — that wrapping is shim glue (Task 6), not a domain concern.
  //
  // Optional recordId/notes support the Telegram /workout drain (bd med-eas.29.5):
  // a deterministic recordId (tg-<eventId>) makes a re-drain overwrite the same
  // session instead of logging a second workout — the same idempotency the /bp
  // command path relies on — and notes carries the optional workout label.
  // `replace`: a session stored under that recordId goes first, with its logs
  // (a scanned sheet logged again after a failed save, bd med-e20g).
  async function createAdHocSession({ recordId, notes, replace = false } = {}) {
    const nowMs = now();
    if (replace) {
      const prior = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION)).find((s) => s.recordId === recordId);
      if (prior) await deleteSession(prior.id);
    }
    // At most one IN-FLIGHT session at a time: a second Start tap resumes the
    // session already running today instead of minting a duplicate (bd med-9tx).
    // Only `in_progress` counts — a `pre_skipped` session was explicitly
    // declined and a `notified` one merely had its reminder fire, so resuming
    // either would hand the user the scheduled variant's planned exercises in
    // what they asked to be a fresh ad-hoc (bd med-3q8.2: the session modal
    // pre-fills the plan for any session with variant_id > 0). This is
    // deliberately narrower than getNext's PRIORITY-0 filter, which is about
    // what to SURFACE next, not what an explicit Start should adopt.
    //
    // A caller-supplied recordId (the Telegram drain) skips the guard entirely:
    // that path is idempotent by recordId — a re-drain overwrites its own
    // record — and must not adopt, and then complete, the app's live session.
    if (!recordId) {
      const todayStr = localDateStr(nowMs, timeZone);
      const activeToday = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION))
        .filter((s) => s.status === 'in_progress'
          && localDateStr(new Date(s.scheduled_date).getTime(), timeZone) === todayStr)
        .sort((a, b) => (a.scheduled_time < b.scheduled_time ? -1 : a.scheduled_time > b.scheduled_time ? 1 : 0));
      if (activeToday.length > 0) {
        // Adopting a running session is a resume: a stamped one keeps its gym;
        // only a legacy unstamped one gets stamped now.
        return toSessionResponse(await stampSessionLocation(activeToday[0]));
      }
    }
    const record = {
      recordId: recordId || genRecordId('session', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(await records.list(WORKOUT_RECORD_TYPES.SESSION), nowMs),
      user_id: CLOUD_USER_ID,
      group_id: ADHOC_ID,
      variant_id: ADHOC_ID,
      scheduled_date: scheduledDateRFC(localDateStr(nowMs, timeZone), timeZone),
      scheduled_time: formatHHMM(nowMs, timeZone),
      status: 'in_progress',
      started_at: new Date(nowMs).toISOString(),
      completed_at: null,
      snoozed_until: null,
      snooze_count: 0,
      notification_message_id: null,
      notes: notes || '',
      ...(await locationStamp(null)),
    };
    await records.put(WORKOUT_RECORD_TYPES.SESSION, record);
    return toSessionResponse(record);
  }

  // schedulePlannedAdHocSession ports handleScheduleAdHocWorkoutSession's
  // validation (workout_schedule_handlers.go) plus SchedulePlannedAdHocSession
  // (service.go:202) — in cloud mode the domain module is the only validation
  // seam, so the handler's guards live here. Placeholders carry no
  // sets/reps/weight, matching the Go LogExerciseWithSource(nil, nil, nil)
  // call; the targets exist only to name the exercises up front.
  async function schedulePlannedAdHocSession(input) {
    const dateStr = (input && input.scheduled_date) || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw invalidRequest('scheduled_date must be YYYY-MM-DD');
    const timeStr = (input && input.scheduled_time) || '';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeStr)) throw invalidRequest('scheduled_time must be HH:MM');

    const requested = (input && input.exercises) || [];
    if (requested.length === 0) throw invalidRequest('exercises must not be empty');
    if (requested.length > MAX_SCHEDULED_EXERCISES) throw invalidRequest('too many exercises in a single request');

    const nowMs = now();
    const wallUtc = Date.UTC(
      +dateStr.slice(0, 4), +dateStr.slice(5, 7) - 1, +dateStr.slice(8, 10),
      +timeStr.slice(0, 2), +timeStr.slice(3, 5),
    );
    if (localWallToUtcMs(wallUtc, timeZone) <= nowMs) throw invalidRequest('scheduled time is in the past');

    // The unique index on workout_exercise_logs is (session_id, exercise_id,
    // source) WHERE exercise_id > 0, so it catches neither two free-form
    // entries with the same name nor a library entry colliding with one.
    const library = await listLibrary();
    const seenIds = new Set();
    const seenNames = new Set();
    const planned = [];
    for (const ex of requested) {
      let exerciseId = Number(ex && ex.exercise_id) || 0;
      if (exerciseId < 0) throw invalidRequest('exercises[].exercise_id must be >= 0');
      let name = String((ex && ex.exercise_name) || '').trim();
      if (!name && !exerciseId) throw invalidRequest('exercises[] requires exercise_id or exercise_name');
      // A free-form name the library already answers to (any case, or an
      // alias) is that row: a library log under its canonical name.
      const hit = exerciseId ? null : findLibraryRowByName(library, name);
      if (hit) {
        exerciseId = hit.id;
        name = hit.name;
      }
      const sets = Number(ex && ex.target_sets) || 0;
      const repsMin = Number(ex && ex.target_reps_min) || 0;
      if (sets < 1 || repsMin < 1) throw invalidRequest('exercises[].target_sets and target_reps_min must be >= 1');
      const repsMax = numOrNull(ex && ex.target_reps_max, true);
      if (repsMax !== null && repsMax < repsMin) {
        throw invalidRequest('exercises[].target_reps_max must be >= target_reps_min');
      }
      if (exerciseId > 0) {
        if (seenIds.has(exerciseId)) {
          throw invalidRequest('exercises[].exercise_id values must be unique within a request');
        }
        seenIds.add(exerciseId);
        const item = library.find((l) => l.id === exerciseId);
        if (!item) throw invalidRequest("exercises[].exercise_id not found in this user's library");
        if (!name) name = item.name;
      }
      const nameKey = exerciseKey(name);
      if (nameKey) {
        if (seenNames.has(nameKey)) throw invalidRequest('exercises[] names must be unique within a request');
        seenNames.add(nameKey);
      }
      planned.push({ exerciseId, name });
    }

    const session = {
      recordId: genRecordId('session', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(await records.list(WORKOUT_RECORD_TYPES.SESSION), nowMs),
      user_id: CLOUD_USER_ID,
      group_id: ADHOC_ID,
      variant_id: ADHOC_ID,
      scheduled_date: scheduledDateRFC(dateStr, timeZone),
      scheduled_time: timeStr,
      status: 'pending',
      started_at: null,
      completed_at: null,
      snoozed_until: null,
      snooze_count: 0,
      notification_message_id: null,
      notes: '',
    };
    await records.put(WORKOUT_RECORD_TYPES.SESSION, session);

    try {
      const logs = await records.list(WORKOUT_RECORD_TYPES.LOG);
      for (const ex of planned) {
        const record = {
          recordId: genRecordId('log', nowMs),
          clientTs: nowMs,
          deleted: false,
          id: mintNumericId(logs, nowMs),
          session_id: session.id,
          exercise_id: ex.exerciseId,
          exercise_name: ex.name,
          sets_completed: null,
          reps_completed: null,
          weight_kg: null,
          sets: [],
          status: '',
          notes: '',
          logged_at: new Date(nowMs).toISOString(),
          source: ex.exerciseId > 0 ? 'library' : 'schedule',
        };
        logs.push(record);
        await records.put(WORKOUT_RECORD_TYPES.LOG, record);
      }
    } catch (e) {
      // Roll back rather than leave a session whose placeholders are partial
      // (deleteSession also removes the ones already written).
      await deleteSession(session.id);
      throw e;
    }

    return { session: toSessionResponse(session), planned: planned.length };
  }

  // startSession ports StartSession + the service-level ClearSnooze that
  // always follows it (service.go:153) as one combined write — both are
  // plain SQL column UPDATEs in the Go source with no observable
  // intermediate state, so folding them is behavior-preserving. A missing
  // session no-ops (mirrors `UPDATE ... WHERE id = ?` matching zero rows).
  // Returns the id of the session actually running (the re-keyed slot or
  // ad-hoc session below, else `id`); undefined when nothing was found.
  async function startSession(id) {
    const session = await findSession(id);
    if (!session) return;
    const nowMs = now();
    // bd med-gmyf: starting a session scheduled for another day logs the workout
    // for TODAY, it does not consume the other day's slot. The card offers
    // "Start" on whatever occurrence getNext surfaces, which on a
    // rest day (or after today's slot is done) is a future one — starting it
    // marked Friday complete on a Wednesday, killing Friday's reminder and card.
    // Re-key onto today's deterministic slot for the same group, carrying the
    // started session's variant, and leave the original untouched (pending).
    // Ad-hoc sessions (group_id -1) have no per-day slot, so they start as-is.
    const todayStr = localDateStr(nowMs, timeZone);
    let target = session;
    if (session.group_id > 0
      && localDateStr(new Date(session.scheduled_date).getTime(), timeZone) !== todayStr) {
      const slot = await findOrCreateScheduledSession(session.group_id, todayStr, session.variant_id);
      // Starting used to clear the tapped session's snooze. Now that the tapped
      // session survives, an ALREADY-ELAPSED snooze on it would keep winning
      // getNext's PRIORITY 1 and re-prompt the workout the user just did — the
      // old day is done with, so drop it (a still-live snooze is left alone).
      if (session.snoozed_until && new Date(session.snoozed_until).getTime() <= nowMs) {
        await records.put(WORKOUT_RECORD_TYPES.SESSION, { ...session, snoozed_until: null, clientTs: nowMs });
      }
      // Today's own occurrence is already completed/skipped (that is one reason
      // getNext surfaced a future one at all): reopening it would rewrite a
      // finished workout — old completed_at, its logs, a second rotation
      // advance on re-completion. A second workout on a finished day IS an
      // ad-hoc session, so mint one instead (it also adopts a session already
      // running today rather than duplicating).
      // A null slot is today's day deleted on purpose (bd med-w0fe) — like a
      // finished one, it is not available to start, so today's workout is an
      // ad-hoc session.
      if (!slot || slot.status === 'completed' || slot.status === 'skipped') {
        return (await createAdHocSession()).id;
      }
      target = slot;
    }
    await records.put(WORKOUT_RECORD_TYPES.SESSION, {
      ...target,
      ...(await locationStamp(target)),
      status: 'in_progress',
      started_at: new Date(nowMs).toISOString(),
      snoozed_until: null,
      clientTs: nowMs,
    });
    return target.id;
  }

  async function snoozeSession(id, minutes) {
    const session = await findSession(id);
    if (!session) return;
    const nowMs = now();
    await records.put(WORKOUT_RECORD_TYPES.SESSION, {
      ...session,
      snoozed_until: new Date(nowMs + Number(minutes) * 60 * 1000).toISOString(),
      snooze_count: (session.snooze_count || 0) + 1,
      clientTs: nowMs,
    });
  }

  async function skipSession(id) {
    const session = await findSession(id);
    if (!session) return;
    await closeSession(session, { status: 'skipped', clientTs: now() });
  }

  // findOrCreateScheduledSession resolves the deterministic slot for a recurring
  // group reminder. A Telegram snooze/skip tap arrives BEFORE the session is
  // materialized (the reminder fires ahead of getNext's first run), so the drain
  // must find-or-create `session-<groupId>-<date>` rather than look up a numeric
  // id. A materialized session with this recordId also suppresses future primary
  // fires via reminders.js sessionStatusByKey.
  // `variantIdOverride` pins the created session's variant instead of resolving
  // the group's rotation cursor — startSession's re-key path carries the variant
  // the user tapped Start on, so re-dating the workout doesn't also swap it.
  // Returns null when the slot is TOMBSTONED (bd med-w0fe) — see the raw probe
  // below.
  async function findOrCreateScheduledSession(groupId, date, variantIdOverride) {
    const recordId = sessionRecordId(groupId, date);
    // The RAW slot decides, as it does for getNext's materialization: no LIVE
    // row means either an empty slot — mint the body below — or a TOMBSTONE
    // from a deliberate deleteSession, in which case the user removed that day
    // and a Telegram Snooze/Skip tap on the already-sent reminder must not
    // resurrect it (bd med-w0fe).
    // A raw READ, not getNext's putIfAbsent: the row this mints is a real
    // wall-clock user write, and it must reach the store through the caller's
    // plain put so guard 1's skew correction still applies. putIfAbsent stamps
    // clientTs VERBATIM — that contract exists for floored derived writes, and
    // pre-writing here would also leave the caller's put facing an `existing`
    // row, pushing it to existing.clientTs + 1 instead of the corrected stamp.
    const existing = (await records.listRaw(WORKOUT_RECORD_TYPES.SESSION))
      .find((s) => s.recordId === recordId);
    if (existing) return existing.deleted ? null : existing;
    const nowMs = now();
    // Resolve the group's current variant + scheduled time exactly like getNext's
    // PRIORITY-2 materialization: this session is the one getNext surfaces (P0
    // while still notified today, P1 once the snooze elapses) and buildSessionResponse
    // reads variant_id/scheduled_time straight off it, so leaving them at 0/''
    // would render the next-workout card as "Unknown" variant, 0 exercises, no time.
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, groupId);
    const variantId = variantIdOverride || (group ? await resolveVariantId(group) : 0);
    return {
      recordId,
      clientTs: nowMs,
      deleted: false,
      // Same deterministic slot as getNext's materialization, so the same
      // deterministic id — a Telegram drain and an app device that both
      // materialize this day must agree on the body, not just the recordId.
      id: derivedNumericId(recordId),
      user_id: CLOUD_USER_ID,
      group_id: groupId,
      variant_id: variantId || 0,
      scheduled_date: scheduledDateRFC(date, timeZone),
      scheduled_time: group ? group.scheduled_time : '',
      status: 'notified',
      started_at: null,
      completed_at: null,
      snoozed_until: null,
      snooze_count: 0,
      notification_message_id: null,
      notes: '',
    };
  }

  // snoozeScheduledSession / skipScheduledSession are the Telegram-drain twins of
  // snoozeSession/skipSession, resolving by (groupId, date) instead of numeric id
  // so a tap can land before the session exists. The caller pins now() to the
  // server tap time (like the med path), so these read now() like their twins.
  async function snoozeScheduledSession({ groupId, date, minutes }) {
    const session = await findOrCreateScheduledSession(groupId, date);
    // Day deleted on purpose — the reminder that carried this button was already
    // in flight (bd med-w0fe). Nothing to snooze.
    if (!session) return;
    const nowMs = now();
    const snoozedUntil = new Date(nowMs + Number(minutes) * 60 * 1000).toISOString();
    // The inbox drain is at-least-once (inbox.js drain rule 2): a crash between
    // flush and ack re-applies this event. now() is pinned to the server tap
    // time, so a redelivery yields the identical snoozedUntil — skip it so
    // snooze_count is not re-incremented. A genuine second tap arrives with a
    // different at_unix (hence a different snoozedUntil) and still applies.
    if (session.snoozed_until === snoozedUntil) return;
    await records.put(WORKOUT_RECORD_TYPES.SESSION, {
      ...session,
      snoozed_until: snoozedUntil,
      snooze_count: (session.snooze_count || 0) + 1,
      clientTs: nowMs,
    });
  }

  // Resolves whether the day is skipped now: false on a deleted or completed one,
  // where the Skip changed nothing (bd med-0499).
  async function skipScheduledSession({ groupId, date }) {
    const slot = await findOrCreateScheduledSession(groupId, date);
    // Deleted day: already "not happening", and re-creating it to mark it
    // skipped would also advance the rotation (bd med-w0fe).
    if (!slot) return false;
    // A day without a row is stored open first, as getNext would materialize it:
    // closeSession moves the plan on before it stores the skip, and cut short
    // there the row is what still knows which day this was (bd med-ulqa). The
    // raw slot decides, so a row or tombstone that landed meanwhile stays. At
    // the floor, so the skip below still gets its own corrected stamp.
    const session = await records.putIfAbsent(WORKOUT_RECORD_TYPES.SESSION, { ...slot, status: 'pending', clientTs: 0 });
    if (session.deleted) return false;
    // Same at-least-once re-apply guard. A redelivery — or a session already
    // terminal (skipped OR completed elsewhere) — must no-op: a stale/re-delivered
    // Skip must not overwrite a completed session to skipped.
    if (session.status === 'skipped' || session.status === 'completed') return session.status === 'skipped';
    await closeSession(session, { status: 'skipped', clientTs: now() });
    return true;
  }

  async function completeSession(id) {
    const session = await findSession(id);
    if (!session) return;
    // Already completed: no-op, mirroring skipSession's guard above. A second
    // completion is not cosmetic — it re-stamps completed_at with a fresh
    // clientTs (so the rewrite wins LWW across devices). Only `completed` bails;
    // pending / notified / pre_skipped / in_progress -> completed all stay live
    // transitions, and so does skipped -> completed (a genuine correction, which
    // closeSession does not count as a second workout).
    if (session.status === 'completed') return;
    const nowMs = now();
    const fields = {
      ...(await locationStamp(session)),
      status: 'completed',
      completed_at: await completionInstant(session, nowMs),
      // clientTs stays the wall clock even when completed_at is backdated:
      // this is a user write (not a derived materialization, rule 12), so it
      // must beat stale mirrors on other devices.
      clientTs: nowMs,
    };
    // Snapshot the planned exercises + targets so later edits to the variant,
    // library, or targets don't retroactively rewrite this completed session.
    // Ad-hoc sessions render exclusively from logs, so skip them. The snapshot
    // is immutable "plan as performed": once a session carries one (already
    // kept by closeSession), a repeat/retry completed-status call must not
    // rebuild it against a now-changed variant.
    if (session.variant_id !== ADHOC_ID && !session.exercise_snapshot) {
      fields.exercise_snapshot = await buildExerciseSnapshot(session.variant_id);
    }
    await closeSession(session, fields);
  }

  // completionInstant derives completed_at for completeSession. A session
  // finished on its own day gets now() (unchanged). A late Finish of a past-day
  // session (the History "unfinished" affordance, or an MCP status call) is
  // backdated to the session's day: the latest logged_at of its live logs,
  // else started_at, else local NOON of scheduled_date (noon, not 23:59, so the
  // UTC day gamification keys on still equals scheduled_date in any zone; it
  // also matches gamification's own missing-completed_at fallback). Clamped to
  // >= started_at. Known edge: an honest midnight-crossing workout (start 23:30,
  // Finish 00:10) counts as "past day" and gets its last log instant — still
  // within minutes of the real end.
  async function completionInstant(session, nowMs) {
    const sessionDay = String(session.scheduled_date || '').slice(0, 10);
    if (!sessionDay || sessionDay >= localDateStr(nowMs, timeZone)) {
      return new Date(nowMs).toISOString();
    }
    const startMs = session.started_at ? Date.parse(session.started_at) : NaN;
    const logMs = (await activeRecords(WORKOUT_RECORD_TYPES.LOG))
      .filter((l) => l.session_id === session.id && l.logged_at)
      .map((l) => Date.parse(l.logged_at))
      .filter(Number.isFinite);
    let ms;
    if (logMs.length) ms = Math.max(...logMs);
    else if (Number.isFinite(startMs)) ms = startMs;
    else {
      const wall = Date.UTC(+sessionDay.slice(0, 4), +sessionDay.slice(5, 7) - 1, +sessionDay.slice(8, 10), 12);
      ms = localWallToUtcMs(wall, timeZone);
    }
    if (Number.isFinite(startMs) && ms < startMs) ms = startMs;
    return new Date(ms).toISOString();
  }

  // buildExerciseSnapshot renders a variant's plan into the session's immutable
  // "plan as performed" shape. Two writers materialize it — completeSession and
  // removePlannedExercise — so the mapping lives here once; the modal prefill
  // reads these exact field names.
  async function buildExerciseSnapshot(variantId) {
    return (await listExercises(variantId)).map((e) => ({
      exercise_id: e.id,
      exercise_name: e.exercise_name,
      target_sets: e.target_sets,
      target_reps_min: e.target_reps_min,
      target_reps_max: e.target_reps_max ?? null,
      target_weight_kg: e.target_weight_kg ?? null,
      order_index: e.order_index,
    }));
  }

  // removePlannedExercise makes "drop this exercise from TODAY's workout"
  // durable. Deleting the exercise_log is not enough: the modal re-materializes
  // the plan on every open, so an un-logged planned row (which never had a log
  // at all) or a freshly de-logged one comes straight back as a placeholder.
  // The session's exercise_snapshot is the only per-session copy of the plan, so
  // the removal is recorded there. The variant is deliberately NOT touched —
  // that would drop the exercise from every future workout, which is a
  // different feature (/api/workout/exercises/delete).
  //
  // ponytail: materializing the snapshot on the first removal freezes this
  // session's plan, so later variant edits stop showing up in it. That is
  // already the rule once a session completes and is the whole point of the
  // field; it just starts earlier now. Upgrade path if that bites: store a
  // `removed_exercises` deny-list on the session and keep reading the live
  // variant through it.
  async function removePlannedExercise(input) {
    const session = await findSession(Number(input && input.session_id) || 0);
    // Ad-hoc sessions (and any session with no variant) render exclusively from
    // logs — no prefill, nothing to remember.
    if (!session || !(session.variant_id > 0)) return;

    const exerciseId = Number(input && input.exercise_id) || 0;
    const exerciseName = (input && input.exercise_name) || '';
    const snapshot = Array.isArray(session.exercise_snapshot)
      ? session.exercise_snapshot
      : await buildExerciseSnapshot(session.variant_id);

    // Mirror the prefill's own dedupe: match on exercise_id when both sides
    // carry one, else fall back to the name so legacy id-less snapshot rows
    // (and log rows saved before exercise_id was populated) still match.
    const next = snapshot.filter((ex) => (exerciseId && ex.exercise_id
      ? ex.exercise_id !== exerciseId
      : ex.exercise_name !== exerciseName));

    await records.put(WORKOUT_RECORD_TYPES.SESSION, {
      ...session,
      exercise_snapshot: next,
      clientTs: now(),
    });
  }

  async function preSkipSession(id) {
    const session = await findSession(id);
    if (!session) return;
    await records.put(WORKOUT_RECORD_TYPES.SESSION, { ...session, status: 'pre_skipped', clientTs: now() });
  }

  async function cancelPreSkipSession(id) {
    const session = await findSession(id);
    if (!session) return;
    await records.put(WORKOUT_RECORD_TYPES.SESSION, { ...session, status: 'pending', clientTs: now() });
  }

  // deleteSession ports DeleteSession (repo.go:1029): tombstone the session's
  // logs first, then the session itself — a missing session no-ops (mirrors
  // the Go store's `DELETE ... WHERE id = ?` affecting zero rows).
  async function deleteSession(id) {
    const session = await findSession(id);
    if (!session) return;
    const logs = (await activeRecords(WORKOUT_RECORD_TYPES.LOG)).filter((l) => l.session_id === id);
    for (const l of logs) await records.del(WORKOUT_RECORD_TYPES.LOG, l.recordId);
    await records.del(WORKOUT_RECORD_TYPES.SESSION, session.recordId);
  }

  const VALID_SESSION_STATUSES = new Set(['in_progress', 'completed', 'skipped']);

  // setSessionStatus ports transitions.go's SetSessionStatus. Returns null
  // when the session doesn't exist (caller/shim maps that to 404, mirroring
  // the Go handler); throws invalid_request for a status outside the allowed
  // set (mirrors the 400).
  async function setSessionStatus(id, status) {
    if (!VALID_SESSION_STATUSES.has(status)) {
      throw invalidRequest('invalid session status', 'invalid_request');
    }
    const session = await findSession(id);
    if (!session) return null;

    if (status === 'skipped') await skipSession(id);
    else if (status === 'completed') await completeSession(id);
    else {
      // Moving a session into in_progress is a Start: stamp it if unstamped.
      const stamp = status === 'in_progress' ? await locationStamp(session) : {};
      await records.put(WORKOUT_RECORD_TYPES.SESSION, { ...session, ...stamp, status, clientTs: now() });
    }

    return { session, terminal: status === 'skipped' || status === 'completed' };
  }

  // nextVariant ports transitions.go's NextVariant: advance the rotation and put
  // the day's slot on the new variant, so the card shows the swapped workout.
  // A plan without days is an error here (unlike tryAdvanceRotation).
  //
  // It is an explicit REPLACEMENT of the slot, not a delete (bd med-qhpu). The Go
  // original deleted the row and let the next resolution re-create it, and the
  // port inherited that: nextVariant tombstoned the session and getNext — whose
  // scan is live-only, so it cannot see tombstones — re-materialized it. That
  // made the rotation swap depend on a FLOORED derived write being promoted above
  // a tombstone by writeRecord's nextClientTs, i.e. on the very promotion that
  // lets a stale device's placeholder outrank a real write (bd med-9a87). Once
  // materialization became an honest put-if-absent the tombstone would have
  // suppressed the slot outright and the Next Day button would skip the day, so
  // the delete had to go: the user pressed a button, so this is a real,
  // wall-clock-stamped write and it should look like one.
  //
  // The slot keeps its recordId AND its numeric id, so a log ANOTHER device wrote
  // against the pre-swap session (the cascade below only takes the empty rows this
  // device can see) re-attaches to the replacement and shows under the advanced
  // variant — same outcome the delete-then-re-materialize path had since med-8j12,
  // and still better than orphaning onto an id naming no session at all.
  // Everything the old variant's plan produced is reset (status, timestamps,
  // snooze, notes, exercise_snapshot), matching the body the re-materialization
  // used to hand back.
  async function nextVariant(id) {
    const { session, group, logs } = await swappableSlot(id);
    const by = { replanned: session.id };
    const cursorId = await resolveVariantId(group);
    // A skip cut short left the slot on its own day and the plan past it: the
    // next day is where the plan stands, not one further.
    const planIsPast = (await slotVariantId(group, session)) !== cursorId;
    await replaceSlotVariant(session, group, logs, async () => {
      if (!planIsPast) return advanceRotation(group.id, by);
      await moveRotation(group.id, cursorId, by);
      return cursorId;
    });
  }

  // setVariant is nextVariant with a picked plan day instead of the circular
  // next (the "Other plan day" sheet, WN7): same guards, same cascade, same
  // in-place slot replacement; the cursor jumps to variantId.
  async function setVariant(id, variantId) {
    const vid = Number(variantId);
    const { session, group, logs, onIt } = await swappableSlot(id, vid);
    const variant = Number.isInteger(vid) && vid > 0
      ? await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, vid)
      : null;
    if (!variant || variant.group_id !== group.id) {
      throw invalidRequest('variant does not belong to the session\'s group', 'invalid_request');
    }
    if (onIt) return; // nothing to write
    await replaceSlotVariant(session, group, logs, async () => {
      await moveRotation(group.id, vid, { replanned: session.id });
      return vid;
    });
  }

  const notSwappable = () => invalidRequest('cannot change variant for an active or completed session', 'invalid_request');

  // A day change never deletes logged work (bd med-k5eq): a not-started session
  // can hold some (the assistant logs without Start, or another device did).
  // Own code: apiCall passes it on, so the app can show this text.
  // `logs`: the rows judged empty here, the only ones the swap may delete.
  // `vid`: the picked day, when there is one. `onIt`: the slot and the EFFECTIVE
  // cursor are both on it already (a fresh plan has no rotation row yet and
  // getNext falls back to the first day), so there is nothing to refuse.
  async function swappableSlot(id, vid) {
    const session = await findSession(id);
    if (!session) throw invalidRequest('session not found', 'not_found');
    // A finish time on an open row (pre-skipped, then undone): the swap would clear
    // it, and the store drops such a save (workoutsession.js) while the plan moves.
    if (session.status === 'in_progress' || session.status === 'completed' || session.status === 'skipped' || session.completed_at) {
      throw notSwappable();
    }
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, session.group_id);
    if (!group) throw invalidRequest('workout group not found', 'not_found');
    if (!group.is_rotating) throw invalidRequest('workout group does not use rotation', 'invalid_request');
    const onIt = session.variant_id === vid && (await resolveVariantId(group)) === vid;
    const logs = (await activeRecords(WORKOUT_RECORD_TYPES.LOG)).filter((l) => l.session_id === session.id);
    if (!onIt && logs.some(holdsWork)) {
      throw invalidRequest('Day not changed: your next workout already has sets or notes.', 'precondition_failed');
    }
    return { session, group, logs, onIt };
  }

  // moveCursor advances/moves the rotation and returns the slot's new variant.
  async function replaceSlotVariant(session, group, logs, moveCursor) {
    // Remove the empty rows swappableSlot judged: they were planned against the
    // variant being swapped out. Never list again, and only the version it read
    // (bd med-k5eq): a log or sets that land meanwhile stay.
    for (const l of logs) {
      await records.putIfUnchanged(WORKOUT_RECORD_TYPES.LOG, { recordId: l.recordId, clientTs: 0, deleted: true }, l);
    }
    // advanceRotation may itself re-point this session (it sweeps the group's
    // untouched future pendings at the derived floor); the explicit write below
    // lands after it and wins, so the order is safe either way. The doubled
    // local write costs no extra oplog op — 'pending' is keyed by recordId, so
    // the flush sends the final body once.
    const nextVariantId = await moveCursor();
    await records.put(WORKOUT_RECORD_TYPES.SESSION, {
      ...session,
      variant_id: nextVariantId,
      // The re-materialization this replaces read the LIVE group row, so a
      // scheduled_time edited since the slot was minted took effect here.
      scheduled_time: group.scheduled_time,
      status: 'pending',
      started_at: null,
      completed_at: null,
      snoozed_until: null,
      snooze_count: 0,
      notification_message_id: null,
      exercise_snapshot: null,
      notes: '',
      clientTs: now(),
    });
    // Another device's finish landed since the check: it stands, the save above
    // was dropped. The plan has moved one step by then (named limit, med-ds3k).
    const stored = await findSession(session.id);
    if (stored && stored.completed_at) throw notSwappable();
  }

  // -- Exercise logs --

  // effectiveGoal resolves the training goal that parameterizes progression
  // (med-qj4.6.3): the exercise's own override, else the owning routine's goal,
  // else the hypertrophy default — the same precedence the exercise editor's
  // cascade uses (med-qj4.6.1). The routine is reached exercise → variant →
  // group; a missing link just falls through to the default.
  async function effectiveGoal(exercise) {
    if (exercise && exercise.training_goal) return normalizeGoal(exercise.training_goal);
    const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, exercise.variant_id);
    const group = variant && await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, variant.group_id);
    return normalizeGoal(group && group.training_goal);
  }

  // propagateExerciseToSchedule ports PropagateExerciseToSchedule (repo.go:1330):
  // best-effort write-back of non-null sets/reps/weight onto the scheduled
  // exercise definition, guarded only if the session is still
  // pending/notified/in_progress with that exercise's variant — a mismatch is a
  // silent no-op, matching the SQL affecting zero rows. Go's WHERE also checks
  // exercise_name to defend against cross-table id collisions between
  // exercise_library and workout_exercises; that collision cannot occur here —
  // findByNumericId is scoped to the EXERCISE record type — so the name check is
  // dropped. Keeping it would make a rename (which leaves the log's cached
  // exercise_name stale) wrongly no-op the propagation for that exercise's own
  // pending session. `exerciseName` is retained in the signature for callers but
  // is intentionally not part of the guard.
  // acceptedPerformance (med-l5yr.5) is the performance a progression read
  // may see: a logged {sets, reps, weight, perSet} of `name` (the stored log
  // `stored` in `sessionId`) without its unconfirmed weight-sanity sets,
  // judged on the history before that log. A partial update passes no set
  // count; a flat log is then judged on the stored one. null = every set is
  // flagged, nothing to progress from.
  async function acceptedPerformance(name, sessionId, stored, perf) {
    const log = {
      sets: perf.perSet,
      sets_completed: hasValue(perf.sets) ? perf.sets : stored && stored.sets_completed,
      weight_kg: perf.weight,
    };
    const { flags } = flagSets(setsOf(log), await exerciseWeightBaseline(name, sessionId, stored && stored.id));
    if (!flags.some(Boolean)) return perf;
    const kept = withoutFlagged(log, flags);
    if (kept.sets.length === 0) return null;
    return { sets: kept.sets_completed, reps: kept.reps_completed, weight: kept.weight_kg, perSet: kept.sets };
  }

  // `prior` is the log as stored before this write; null for a new log.
  async function propagateExerciseToSchedule(sessionId, exerciseId, exerciseName, sets, reps, weight, perSet, prior = null) {
    const session = await findSession(sessionId);
    if (!session || !['pending', 'notified', 'in_progress'].includes(session.status)) return;
    const exercise = await findByNumericId(records, WORKOUT_RECORD_TYPES.EXERCISE, exerciseId);
    if (!exercise || exercise.variant_id !== session.variant_id) return;
    // An unconfirmed typo (a 255 kg slip among 50 kg sessions) never sets
    // the next target, under any rule — mirror included. All flagged → the
    // plan holds.
    // The log being propagated: (session, plan row) is unique for schedule
    // logs (createLog's guard).
    const own = (await activeRecords(WORKOUT_RECORD_TYPES.LOG))
      .find((l) => l.session_id === sessionId && l.exercise_id === exerciseId && l.source !== 'library');
    const perf = await acceptedPerformance(exerciseName, sessionId, own || null, { sets, reps, weight, perSet });
    if (!perf) return;
    ({ sets, reps, weight, perSet } = perf);

    // `none`/absent rule → mirror; linear/double → apply the opt-in rule. An
    // unmet rule returns {} (plan held steady), so the spread leaves it as-is.
    // The bound equipment's rungs resolve once here, never per set; only the
    // patch half of the result is written back — the snap detail is a
    // preview/suggest explanation, not plan state.
    // The session's stamped gym (unstamped legacy session: the active one).
    const bound = await resolveEquipmentLoads(exercise,
      { locationId: isLocationStamped(session) ? session.location_id : undefined });
    const { patch } = progressionPatch(exercise, sets, reps, weight, perSet, await effectiveGoal(exercise), bound.loads);
    // A workout never lowers the plan's number of sets, running or finished
    // (med-puzn): a partial save would drop the sets still to do. Only a write
    // that adds sets raises it: the session view re-sends every log on each
    // save, and that must not undo a plan lowered in the editor meanwhile.
    // "Adds" compares accepted counts, so confirming a flagged set adds it.
    // An unset plan (0 / null) takes any count.
    if (exercise.target_sets > 0) {
      const was = patch.target_sets > exercise.target_sets && prior
        ? await acceptedPerformance(exerciseName, sessionId, prior,
          { sets: prior.sets_completed, reps: prior.reps_completed, weight: prior.weight_kg, perSet: prior.sets })
        : null;
      const floor = Math.max(exercise.target_sets, (was && was.sets) || 0);
      if (!(patch.target_sets > floor)) delete patch.target_sets;
    }
    await records.put(WORKOUT_RECORD_TYPES.EXERCISE, {
      ...exercise,
      ...patch,
      clientTs: now(),
    });
  }

  // createLog ports AddExerciseToSession (exercise_logs.go:119) + the
  // handler's request validation (workout_handlers.go:485): required
  // session/exercise ids, non-negative target values, source defaulting to
  // "schedule", the session-exists guard, and the
  // (session_id, exercise_id, source) uniqueness the DB enforces via a
  // partial unique index (migration 052) for exercise_id > 0.
  async function createLog(input) {
    const sessionId = Number(input && input.session_id) || 0;
    let exerciseId = Number(input && input.exercise_id) || 0;
    if (!sessionId || !exerciseId) {
      throw invalidRequest('SessionID and ExerciseID are required');
    }

    const targetSets = Number(input && input.target_sets) || 0;
    const targetRepsMin = Number(input && input.target_reps_min) || 0;
    const targetWeightKg = numOrNull(input && input.target_weight_kg);
    validateExerciseValues(targetSets, targetRepsMin, targetWeightKg);

    const source = (input && input.source) || 'schedule';
    if (source !== 'schedule' && source !== 'library') {
      throw invalidRequest("source must be 'schedule' or 'library'");
    }

    let session = await findSession(sessionId);
    if (!session) throw invalidRequest('Session not found', 'not_found');

    let exerciseName = (input && input.exercise_name) || '';
    // A library log's id and name are settled together, before the uniqueness
    // check, so new history stops drifting and two spellings of one row are
    // one log:
    //   - the sent id is a live row that answers to the name → that row;
    //   - else the name resolves to a row, and the sent id is dead/0 or a case
    //     twin of it (the lower-id winner of the key) → the resolved row;
    //   - else (an id naming a different movement, an unresolved name) → as
    //     sent: a must-stay-distinct id is never moved by its free-text name.
    // Schedule logs keep the plan snapshot; existing logs are never rewritten.
    if (source === 'library') {
      const all = await records.list(WORKOUT_RECORD_TYPES.LIBRARY);
      const given = all.find((r) => !r.deleted && r.id === exerciseId);
      const hit = findLibraryRowByName(all, exerciseName);
      let row = null;
      if (given && libraryRowAnswersTo(all, given, exerciseName)) row = given;
      else if (hit && (!given || exerciseKey(hit.name) === exerciseKey(given.name))) row = hit;
      if (row) {
        exerciseId = row.id;
        exerciseName = row.name;
      }
    }

    if (exerciseId > 0) {
      const dup = (await activeRecords(WORKOUT_RECORD_TYPES.LOG))
        .some((l) => l.session_id === sessionId && l.exercise_id === exerciseId && l.source === source);
      if (dup) throw invalidRequest('exercise already logged for this session', 'conflict');
    }

    // Per-set array (Phase 1): when present, derive the flat scalars from it
    // so bot-compat consumers, propagation, and stats keep working; when
    // absent, fall back to the target_* aggregates as before.
    const perSet = normalizeSets(input && input.sets);
    const scalars = perSet ? deriveSetScalars(perSet) : null;
    const effSets = scalars ? scalars.sets_completed : targetSets;
    const effReps = scalars ? scalars.reps_completed : targetRepsMin;
    const effWeight = scalars ? scalars.weight_kg : targetWeightKg;

    const nowMs = now();
    const record = {
      recordId: genRecordId('log', nowMs),
      clientTs: nowMs,
      deleted: false,
      id: mintNumericId(await records.list(WORKOUT_RECORD_TYPES.LOG), nowMs),
      session_id: sessionId,
      exercise_id: exerciseId,
      exercise_name: exerciseName,
      sets_completed: effSets,
      reps_completed: effReps,
      weight_kg: effWeight,
      status: (input && input.status) || '',
      notes: (input && input.notes) || '',
      logged_at: new Date(nowMs).toISOString(),
      source,
    };
    if (perSet) record.sets = perSet;
    await records.put(WORKOUT_RECORD_TYPES.LOG, record);

    // The first log on an unstamped session is its first performance: stamp
    // the gym BEFORE propagate reads it. A finished session (adding a log to
    // history) is not performed now, so it is left alone.
    if (session.status !== 'completed' && session.status !== 'skipped') {
      session = await stampSessionLocation(session);
    }

    if (source !== 'library') {
      const propagateSets = effSets === 0 ? null : effSets;
      const propagateReps = effReps === 0 ? null : effReps;
      await propagateExerciseToSchedule(sessionId, exerciseId, exerciseName, propagateSets, propagateReps, effWeight, perSet);
    }

    return { id: record.id };
  }

  // updateLog ports UpdateExerciseLog (exercise_logs.go:47): validation,
  // the store write (sets/reps/weight/notes, logged_at bumped only while the
  // row is still a placeholder), best-effort schedule propagation skipped
  // for source="library", and auto-promotion of a placeholder to
  // "completed" once sets_completed >= 1. A missing log id no-ops, matching
  // the Go store's `UPDATE ... WHERE id = ?` affecting zero rows.
  async function updateLog(id, input) {
    // Per-set array (Phase 1): when present, the derived scalars override the
    // flat sets_completed/reps_completed/weight_kg fields (mirroring the Go
    // mergePayloadValues collapse); when absent, use the flat fields directly.
    const perSet = normalizeSets(input && input.sets);
    const derived = perSet ? deriveSetScalars(perSet) : null;
    const sets = derived ? derived.sets_completed : numOrNull(input && input.sets_completed, true);
    const reps = derived ? derived.reps_completed : numOrNull(input && input.reps_completed, true);
    const weight = derived ? derived.weight_kg : numOrNull(input && input.weight_kg, false);
    validateExerciseValues(sets, reps, weight);

    const status = (input && input.status) || '';
    if (!VALID_LOG_STATUSES.has(status)) {
      throw invalidRequest('status must be one of "", "completed", "skipped"');
    }

    const log = await findByNumericId(records, WORKOUT_RECORD_TYPES.LOG, id);
    if (!log) return;

    const wasPlaceholder = log.status === '';
    let newStatus = status;
    if (newStatus === '' && wasPlaceholder && hasValue(sets) && sets >= 1) newStatus = 'completed';
    // The reverse (med-okwf.6): a completed log whose last set was deleted (or
    // un-ticked) goes back to a placeholder, so history, 1RM and the session's
    // completed count stop counting an exercise with nothing logged.
    // Only a move from >0 sets to 0: a completed 0-set log (a notes-only
    // planned row, a legacy flat log) is resent on every save and must stay.
    const demote = status === '' && log.status === 'completed' && Number(log.sets_completed) > 0
      && hasValue(sets) && sets === 0;

    const effSets = hasValue(sets) ? sets : log.sets_completed;
    const effReps = hasValue(reps) ? reps : log.reps_completed;
    const effWeight = hasValue(weight) ? weight : log.weight_kg;

    // Reconcile the stored per-set array with a flat-only update. A caller that
    // changes the scalar aggregates without resending `sets` (the MCP/API
    // logs/update route) would otherwise leave a stale array that contradicts
    // the new flat values — and toLogResponse emits both, so reads (and the UI,
    // which prefers the array) would silently mask the flat change. When the
    // effective scalars diverge from what the stored sets derive, drop the now-
    // inconsistent array so reads fall back to the flat aggregate. A notes-only
    // resend keeps identical scalars, so real per-set data is preserved.
    let setsWrite = {};
    const stored = Array.isArray(log.sets) ? log.sets : [];
    if (perSet) {
      // A weight-sanity confirmation (med-l5yr.5) answers one weight: a stored
      // confirm echoed back with a changed weight is stale and dropped, from
      // any writer (the session view does the same; MCP agents too). A fresh
      // confirm arriving in the same save as its weight is kept, as in
      // createLog. A flat log's stored rows are its synthesized ones. A weight
      // confirmed at another place is no change: a set added or taken out above
      // it moves every set below by one (med-5rpf).
      const was = setsOf(log);
      const confirmedKg = new Set(was.filter((s) => s && s.confirmed === true).map((s) => Number(s.weight_kg)));
      for (const [i, s] of perSet.entries()) {
        if (s.confirmed && was[i] && was[i].confirmed === true && !confirmedKg.has(s.weight_kg)) delete s.confirmed;
      }
      setsWrite = { sets: perSet };
    } else if (stored.length > 0) {
      const d = deriveSetScalars(stored);
      if (effSets !== d.sets_completed || effReps !== d.reps_completed || effWeight !== d.weight_kg) {
        // The flat values win. A confirmation on a stored set that still
        // matches the new weight survives as the flat log's own sets (the same
        // rows the session view would draw for it); otherwise drop the array.
        const n = Math.min(20, Math.max(0, Math.round(Number(effSets) || 0)));
        const flat = Array.from({ length: n }, (_, i) => ({
          set_index: i, weight_kg: effWeight || 0, reps: effReps || 0, set_type: 'normal',
          ...(stored[i] && stored[i].confirmed === true && stored[i].weight_kg === effWeight ? { confirmed: true } : {}),
        }));
        setsWrite = { sets: flat.some((s) => s.confirmed) ? flat : [] };
      }
    }

    const nowMs = now();
    await records.put(WORKOUT_RECORD_TYPES.LOG, {
      ...log,
      sets_completed: effSets,
      reps_completed: effReps,
      weight_kg: effWeight,
      ...setsWrite,
      notes: (input && input.notes) || '',
      // Go's UpdateExerciseLog never writes status; UpdateExerciseLogStatus
      // fires only for a non-empty newStatus. So an omitted status preserves
      // the existing one — editing a completed log must not reset it to ''.
      status: demote ? '' : newStatus === '' ? log.status : newStatus,
      logged_at: wasPlaceholder ? new Date(nowMs).toISOString() : log.logged_at,
      clientTs: nowMs,
    });

    if (log.source !== 'library') {
      const propagateSets = sets === 0 ? null : sets;
      const propagateReps = reps === 0 ? null : reps;
      // Feed progression the EFFECTIVE stored per-set array, not the request-only
      // `perSet` (null when the update omits `sets` — e.g. a notes-only re-save).
      // Without this, workSetStats falls back to reps_completed (the MAX) as the
      // per-set min, so a heterogeneous log like [12,8] would falsely read "all
      // sets hit 12" and advance the plan on a benign edit. `setsWrite` already
      // holds the reconciled array: {sets:perSet} kept, {sets:[]} dropped, or {}
      // meaning the stored log.sets is preserved.
      const finalSets = perSet ? perSet : ('sets' in setsWrite ? setsWrite.sets : log.sets);
      const propagatePerSet = Array.isArray(finalSets) && finalSets.length > 0 ? finalSets : null;
      // Pass effWeight (the stored logged weight when the update omits weight_kg),
      // not the raw input weight: progressionPatch anchors its bump to this value,
      // so a re-save that changes reps but omits weight falls back to the stable
      // logged weight rather than the mutable plan target (which would compound
      // the increment on each save). Matches createLog, which passes effWeight.
      await propagateExerciseToSchedule(log.session_id, log.exercise_id, log.exercise_name, propagateSets, propagateReps, effWeight, propagatePerSet, log);
    }
  }

  async function deleteLog(id) {
    const log = await findByNumericId(records, WORKOUT_RECORD_TYPES.LOG, id);
    if (log) await records.del(WORKOUT_RECORD_TYPES.LOG, log.recordId);
  }

  // -- Next-workout engine --

  // buildSessionResponse ports next.go's buildSessionResponse for the
  // active-today (P0) and snoozed (P1) branches. snoozed_until is always
  // present (possibly null) here — the Go source's plain map always carries
  // the key too; the P2/pending branch below never had it, but no known
  // frontend caller distinguishes "absent" from "null" (verified: next-card.js
  // and modals.js only read `session.is_snoozed`), so this file always emits
  // the key for a simpler shape.
  async function buildSessionResponse(session, todayStr, isSnoozed) {
    const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, session.group_id);
    const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, session.variant_id);
    // Prefer the session's snapshot (same rule as listSessions) so the
    // next-workout card stops counting an exercise the user removed from this
    // session; fall back to the live variant for snapshot-less sessions.
    const exercises = session.exercise_snapshot || (await listExercises(session.variant_id));

    let exerciseCount = exercises.length;
    if (session.group_id === ADHOC_ID) {
      exerciseCount = await countSessionExerciseLogs(session.id);
    }

    return {
      session: {
        id: session.id,
        scheduled_date: session.scheduled_date,
        scheduled_time: session.scheduled_time,
        status: session.status,
        is_snoozed: isSnoozed,
        snoozed_until: session.snoozed_until || null,
        is_today: localDateStr(new Date(session.scheduled_date).getTime(), timeZone) === todayStr,
        // The Up next card's "In progress · N min" and an ad-hoc session's
        // title (med-soo0.2); present only when set.
        ...(session.started_at ? { started_at: session.started_at } : {}),
        ...(session.notes ? { notes: session.notes } : {}),
      },
      group_name: group ? group.name : 'Unknown',
      variant_name: variant ? variant.name : 'Unknown',
      exercises_count: exerciseCount,
      variant_id: session.variant_id,
      group_id: session.group_id,
      is_rotating: !!(group && group.is_rotating),
      ...(await nextCardPlan(group, session.variant_id, exercises)),
    };
  }

  // nextCardPlan adds what the Up next card renders beyond the legacy fields
  // (med-soo0.1): the first three planned exercise names and, for a rotating
  // group, where the shown day sits in the plan plus every day for the
  // "Other plan day" sheet (WN7). Days come in listVariants order.
  async function nextCardPlan(group, variantId, exercises) {
    const exercise_names = exercises.slice(0, 3).map((e) => e.exercise_name);
    if (!group || !group.is_rotating) return { plan: null, exercise_names };

    const days = await planDays(group.id);
    const idx = days.findIndex((v) => v.id === variantId);
    return {
      plan: {
        position: idx >= 0 ? idx + 1 : null,
        total: days.length,
        next_variant_name: idx >= 0 ? days[(idx + 1) % days.length].name : null,
        days: days.map((d) => ({
          id: d.id,
          name: d.name,
          exercises_count: d.exercises_count,
          last_completed_date: d.last_completed_date,
          is_current: d.id === variantId,
        })),
      },
      exercise_names,
    };
  }

  // planDays is every day of a group in listVariants order with its exercise
  // count and its newest completed session (local date + minutes). Shared by
  // nextCardPlan (WN7) and listPlans (PL1/PL2) so both read one formatter.
  async function planDays(groupId) {
    const days = await listVariants(groupId);
    const countByVariant = new Map();
    for (const e of await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE)) {
      countByVariant.set(e.variant_id, (countByVariant.get(e.variant_id) || 0) + 1);
    }
    const lastDone = new Map(); // variant_id -> { ms, session }
    for (const s of await activeRecords(WORKOUT_RECORD_TYPES.SESSION)) {
      if (s.status !== 'completed') continue;
      const ms = new Date(s.completed_at || s.scheduled_date).getTime();
      const prev = lastDone.get(s.variant_id);
      if (!prev || ms > prev.ms) lastDone.set(s.variant_id, { ms, session: s });
    }
    return days.map((v) => {
      const last = lastDone.get(v.id);
      const startMs = last && last.session.started_at ? new Date(last.session.started_at).getTime() : NaN;
      const endMs = last && last.session.completed_at ? new Date(last.session.completed_at).getTime() : NaN;
      const day = {
        id: v.id,
        name: v.name,
        exercises_count: countByVariant.get(v.id) || 0,
        last_completed_date: last ? localDateStr(last.ms, timeZone) : null,
        last_duration_min: endMs >= startMs ? Math.round((endMs - startMs) / 60000) : null,
      };
      if (v.description) day.description = v.description;
      return day;
    });
  }

  // getNext ports GetNext (next.go:60), the 3-priority scheduling engine:
  // P0 active session today, P1 earliest expired snooze, P2 a two-week scan
  // across active groups lazily materializing the pending session. Returns
  // null when nothing is upcoming (mirrors the Go (nil, nil)).
  async function getNext() {
    return resolveNext(new Set());
  }

  // `suppressed` holds the deterministic slots this resolution has already found
  // occupied in the RAW store (bd med-qhpu). records.list is live-only, so this
  // path learns a slot is spoken for from putIfAbsent's verdict — which is also
  // the write it wants when the slot IS free — and then re-runs the scan with
  // that slot excluded so the card falls through to the next occurrence. Each
  // round adds a slot and the candidate set is finite (14 days x active groups),
  // so it ends.
  // ponytail: a deliberately deleted day costs one extra full scan on EVERY
  // getNext from then on (round 1 always re-loses the same putIfAbsent). Two
  // passes over 14 days x a handful of groups; pre-filter with records.listRaw
  // (bd med-w0fe added it, and findOrCreateScheduledSession probes that way) if
  // it ever shows up in a profile.
  async function resolveNext(suppressed) {
    const nowMs = now();
    const todayStr = localDateStr(nowMs, timeZone);

    // PRIORITY 0: active sessions today (notified/in_progress/pre_skipped),
    // earliest first — except that a session actually IN PROGRESS outranks one
    // merely notified or declined, whatever the clock says. Since med-3q8.2 an
    // ad-hoc started after today's workout was pre-skipped coexists with that
    // declined row; ordering purely by scheduled_time would point the card at
    // the workout the user said no to instead of the one they are doing.
    const activeToday = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION))
      .filter((s) => (s.status === 'notified' || s.status === 'in_progress' || s.status === 'pre_skipped')
        && localDateStr(new Date(s.scheduled_date).getTime(), timeZone) === todayStr)
      .sort((a, b) => (a.status === 'in_progress' ? 0 : 1) - (b.status === 'in_progress' ? 0 : 1)
        || (a.scheduled_time < b.scheduled_time ? -1 : a.scheduled_time > b.scheduled_time ? 1 : 0));
    if (activeToday.length > 0) {
      const row = await healSlot(activeToday[0]);
      return buildSessionResponse(row, todayStr, !!row.snoozed_until);
    }

    // PRIORITY 1: earliest snoozed session whose snooze has elapsed.
    const snoozed = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION))
      .filter((s) => s.snoozed_until && new Date(s.snoozed_until).getTime() < nowMs
        && s.status !== 'completed' && s.status !== 'skipped');
    if (snoozed.length > 0) {
      let earliest = snoozed[0];
      for (const s of snoozed) {
        if (new Date(s.snoozed_until).getTime() < new Date(earliest.snoozed_until).getTime()) earliest = s;
      }
      return buildSessionResponse(await healSlot(earliest), todayStr, true);
    }

    // PRIORITY 2: earliest upcoming occurrence across the next two weeks; ties
    // go to the first group in listGroups (name) order.
    let best = null;
    for (const group of await listGroups({ activeOnly: true })) {
      const occ = await nextOccurrence(group, suppressed, nowMs);
      if (occ && (best === null || occ.scheduledMs < best.scheduledMs)) best = occ;
    }

    if (!best) return null;
    if (!(await ensureScheduledSession(best, suppressed))) return resolveNext(suppressed);

    return {
      session: {
        id: best.sessionId,
        scheduled_date: scheduledDateRFC(best.dateStr, timeZone),
        scheduled_time: best.scheduledTime,
        status: best.status,
        is_snoozed: false,
        is_today: best.dateStr === todayStr,
      },
      group_name: best.groupName,
      variant_name: best.variantName,
      exercises_count: best.exercisesCount,
      variant_id: best.variantId,
      group_id: best.groupId,
      is_rotating: best.isRotating,
      ...(await nextCardPlan(best.group, best.variantId, best.exercises)),
    };
  }

  // nextOccurrence is one active group's first open slot in the next two
  // weeks at its scheduled_time, on the day its rotation cursor points to
  // (slotVariantId), skipping slots that are completed, skipped or in
  // `suppressed`. sessionId is the existing live row's id, or null when the
  // slot is not materialized yet. Null when the group has no slot (bad
  // days_of_week / scheduled_time, no variant, every day taken). A pure read.
  //
  // Simplification vs. the Go source: resolveVariantId's result and the
  // scheduled_time parse don't vary per day within one group, so this port
  // hoists both above the 14-day loop — same observable outcome (a group with
  // no variants, or an unparseable scheduled_time, never produces a slot).
  async function nextOccurrence(group, suppressed, nowMs) {
    let daysOfWeek;
    try {
      daysOfWeek = JSON.parse(group.days_of_week);
    } catch {
      return null;
    }
    if (!Array.isArray(daysOfWeek)) return null;

    const variantId = await resolveVariantId(group);
    if (!variantId) return null;

    const hhmm = parseHHMM(group.scheduled_time);
    if (!hhmm) return null;

    const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, variantId);
    if (!variant) return null;

    for (let daysAhead = 0; daysAhead < 14; daysAhead++) {
      const parts = addLocalDays(nowMs, timeZone, daysAhead);
      const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
      if (!daysOfWeek.includes(weekday)) continue;

      const scheduledMs = localWallToUtcMs(
        Date.UTC(parts.year, parts.month - 1, parts.day, hhmm.hour, hhmm.minute),
        timeZone,
      );
      // No past-occurrence skip (Go's next.go:120 had one): today's slot stays
      // a candidate after its time passes. The Go scheduler flipped
      // pending->notified at fire time so P0 caught the day; cloud has no
      // scheduler, so skipping here dropped a workout the user never
      // completed or skipped. Completed/skipped days are still filtered below,
      // and a future daysAhead can never be in the past.

      const dateStr = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
      const existingRecordId = sessionRecordId(group.id, dateStr);
      if (suppressed.has(existingRecordId)) continue;
      const existing = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION))
        .find((s) => s.recordId === existingRecordId) || null;

      let status = 'pending';
      let sessionId = null;
      if (existing) {
        if (existing.status === 'completed' || existing.status === 'skipped') continue;
        status = existing.status;
        sessionId = existing.id;
      }

      const dayId = await slotVariantId(group, existing);
      const day = dayId === variantId ? variant : await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, dayId);
      const exercises = await listExercises(dayId);
      return {
        sessionId,
        groupId: group.id,
        groupName: group.name,
        variantId: dayId,
        variantName: day.name,
        scheduledMs,
        dateStr,
        scheduledTime: group.scheduled_time,
        exercisesCount: exercises.length,
        exercises,
        group,
        status,
        existing,
        isRotating: !!group.is_rotating,
      };
    }
    return null;
  }

  // ensureScheduledSession materializes an occurrence's slot when nextOccurrence
  // found no live row (sessionId null), filling occ.sessionId/status in place.
  // Returns false — and adds the slot to `suppressed` — when the raw slot is
  // already spoken for (see resolveNext above); the caller re-scans.
  async function ensureScheduledSession(occ, suppressed) {
    if (occ.sessionId) {
      if (occ.existing) await healSlot(occ.existing);
      return true;
    }
    const recordId = sessionRecordId(occ.groupId, occ.dateStr);
    const record = {
      recordId,
      // DERIVED state, so it takes the LOWEST possible LWW precedence — not
      // now() (same rule as medintake.js's dose materialization, bd med-d4w).
      // getNext is a READ that writes: every device re-derives this row from
      // the group's schedule, into the same deterministic recordId. A device
      // whose mirror predates today's workout (a second browser left open
      // since last week) sees no slot for today and re-creates it as PENDING.
      // Stamped with now() that stale re-creation is the NEWEST write, so LWW
      // erases the real COMPLETED session — the finished workout vanishes from
      // history, its exercise logs orphan onto a session id that no longer
      // exists, and the reminder un-suppresses (bd med-9a87). A floor clientTs
      // makes materialization lose every merge against a real write, which is
      // exactly its standing: it only ever needs to win against nothing at all.
      // The floor alone was not enough — writeRecord promoted it to
      // `existing.clientTs + 1` over any raw row already at the recordId — so
      // this goes in through putIfAbsent below (bd med-qhpu).
      clientTs: 0,
      deleted: false,
      // Derived from the slot, not now()/Math.random(): at the clientTs floor
      // two differing bodies never displace each other, so they must not
      // differ in the first place (bd med-8j12).
      id: derivedNumericId(recordId),
      user_id: CLOUD_USER_ID,
      group_id: occ.groupId,
      variant_id: occ.variantId,
      scheduled_date: scheduledDateRFC(occ.dateStr, timeZone),
      scheduled_time: occ.scheduledTime,
      status: 'pending',
      started_at: null,
      completed_at: null,
      snoozed_until: null,
      snooze_count: 0,
      notification_message_id: null,
      notes: '',
    };
    // put-if-absent, not put: the RAW slot decides. Two ways it can already be
    // taken, and neither is ours to overwrite:
    //   - a TOMBSTONE. Only a deliberate deleteSession leaves one now that
    //     nextVariant replaces the slot instead of deleting it, so the day was
    //     removed on purpose and must stay removed.
    //   - a REAL ROW that landed between the live-only scan above and this
    //     write (applyIncoming pulling the completed session in). It is the
    //     truth; the placeholder is not.
    // Either way, drop the day and let the scan surface the next occurrence.
    const stored = await records.putIfAbsent(WORKOUT_RECORD_TYPES.SESSION, record);
    if (stored.deleted || stored.status === 'completed' || stored.status === 'skipped') {
      suppressed.add(recordId);
      return false;
    }
    occ.sessionId = stored.id;
    occ.status = stored.status;
    return true;
  }

  // listPlans is the Plans tab read (med-jqrf.1, PL1/PL2/PL4): every group with
  // its days, an active group's own next slot (materialized like getNext's, so
  // "Start this day" has a session to set-variant on even for a plan that is
  // not the Timeline's), a flat group's exercises, and the in-progress session
  // id. Active plans come first by next slot, then the rest by name.
  async function listPlans() {
    const nowMs = now();
    // days_away: calendar days from today to the slot, both in the workout
    // timezone (like getNext's is_today), so the tab never compares the
    // slot's date with the device's own calendar (med-jqrf.2).
    const today = localDateParts(nowMs, timeZone);
    const todayDay = Date.UTC(today.year, today.month - 1, today.day) / 86400000;
    const daysAway = (dateStr) => {
      const [y, m, d] = dateStr.split('-').map(Number);
      return Date.UTC(y, m - 1, d) / 86400000 - todayDay;
    };
    const suppressed = new Set();
    const plans = [];
    for (const group of await listGroups()) {
      let occ = null;
      if (group.active) {
        for (;;) {
          occ = await nextOccurrence(group, suppressed, nowMs);
          if (!occ || (await ensureScheduledSession(occ, suppressed))) break;
        }
      }
      const next = occ
        ? {
          date: occ.dateStr, time: occ.scheduledTime, variant_id: occ.variantId, session_id: occ.sessionId,
          days_away: daysAway(occ.dateStr),
        }
        : null;
      const days = (await planDays(group.id)).map((d) => ({ ...d, is_next: !!next && d.id === next.variant_id }));
      const plan = {
        id: group.id,
        name: group.name,
        active: group.active,
        is_rotating: group.is_rotating,
        days_of_week: group.days_of_week,
        scheduled_time: group.scheduled_time,
        training_goal: group.training_goal,
        next,
        days,
        exercises: [],
      };
      if (group.description) plan.description = group.description;
      if (!group.is_rotating && days.length > 0) {
        plan.exercises = (await listExercises(days[0].id)).map((e) => {
          const ex = {
            id: e.id,
            exercise_name: e.exercise_name,
            target_sets: e.target_sets,
            target_reps_min: e.target_reps_min,
          };
          if (hasValue(e.target_reps_max)) ex.target_reps_max = e.target_reps_max;
          if (hasValue(e.target_weight_kg)) ex.target_weight_kg = e.target_weight_kg;
          return ex;
        });
      }
      plans.push({ plan, nextMs: occ ? occ.scheduledMs : null });
    }
    // listGroups is name-sorted and the sort is stable, so ties keep name order.
    plans.sort((a, b) => (a.nextMs === null) - (b.nextMs === null) || (a.nextMs || 0) - (b.nextMs || 0)
      || (a.plan.active === b.plan.active ? 0 : a.plan.active ? -1 : 1));
    const inProgress = (await activeRecords(WORKOUT_RECORD_TYPES.SESSION)).find((s) => s.status === 'in_progress');
    return { plans: plans.map((p) => p.plan), active_session_id: inProgress ? inProgress.id : null };
  }

  // -- Session views + stats --

  // sessionSortKey/sortSessions ports ListHistory's `ORDER BY scheduled_date
  // DESC, scheduled_time DESC`. scheduled_date already carries a full instant
  // here (local midnight rendered as UTC ISO), so same-day sessions tie-break
  // on the scheduled_time string, exactly like the SQL two-column ORDER BY.
  function sortSessions(sessions) {
    return [...sessions].sort((a, b) => {
      const da = new Date(a.scheduled_date).getTime();
      const db = new Date(b.scheduled_date).getTime();
      if (da !== db) return db - da;
      return a.scheduled_time < b.scheduled_time ? 1 : a.scheduled_time > b.scheduled_time ? -1 : 0;
    });
  }

  // weightPRFold (med-soo0.5) is THE weight-PR rule, shared by getStats and
  // listSessions so the Stats total is the sum of the per-session chips by
  // construction. Over completed logs oldest-first it returns
  // { flags: log -> weight-sanity flags, prs: Map log -> previous heaviest kg }
  // where `prs` holds the logs that first beat their resolved exercise's
  // running heaviest CONFIRMED weight (flagged outliers never count), at most
  // one per exercise per session: the session's heaviest log, with the
  // pre-session max as its previous kg.
  function weightPRFold(oldest, resolve) {
    const byKey = new Map();
    for (const log of oldest) {
      const k = resolve(log.exercise_name).key;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(log);
    }
    const flags = new Map();
    for (const [k, logs] of byKey) {
      flagLogs(logs, isUnweightedExercise(k)).forEach((f, i) => flags.set(logs[i], f));
    }
    const heaviest = new Map();
    const credited = new Map();
    const prs = new Map();
    for (const log of oldest) {
      const key = resolve(log.exercise_name).key;
      const previousKg = heaviest.get(key) || 0;
      const max = logWorkTotals(log, flags.get(log)).max_weight_kg;
      if (max <= previousKg) continue;
      heaviest.set(key, max);
      // The session's record is its heaviest log, measured from the pre-session max.
      const seen = `${log.session_id}:${key}`;
      const first = credited.get(seen);
      if (first) {
        prs.delete(first.log);
        prs.set(log, first.previousKg);
        first.log = log;
      } else {
        credited.set(seen, { log, previousKg });
        prs.set(log, previousKg);
      }
    }
    return { flags, prs };
  }

  async function sessionPRCounts() {
    const all = await completedLogsNewestFirst();
    const resolve = buildExerciseResolver(all.libraryRows, all.logs);
    const counts = new Map();
    for (const log of weightPRFold([...all.logs].reverse(), resolve).prs.keys()) {
      counts.set(log.session_id, (counts.get(log.session_id) || 0) + 1);
    }
    return counts;
  }

  // listExerciseRecords (med-u7er.1): per resolved lift, its record set — the
  // working set with the best est. 1RM over the whole history, the session's
  // local day it was done, and whether that log is also a weight PR. Pure
  // derived read (GET /api/workout/records, UI only). Candidate sets take
  // getStats' exclusions: no warm-ups, no unconfirmed weight-sanity flag (the
  // same weightPRFold call supplies flags and weight_pr). Tie → earliest set.
  // A lift with no weight > 0 × reps > 0 set has no row.
  async function listExerciseRecords() {
    const all = await completedLogsNewestFirst();
    const resolve = buildExerciseResolver(all.libraryRows, all.logs);
    const oldest = [...all.logs].reverse();
    const { flags, prs } = weightPRFold(oldest, resolve);
    const best = new Map();
    for (const log of oldest) {
      const clean = withoutFlagged(log, flags.get(log));
      // A flat log is one candidate only when a set was done: a completed
      // 0-set log (notes-only, legacy) keeps its weight/reps but lifted nothing.
      let sets = [];
      if (Array.isArray(clean.sets) && clean.sets.length > 0) sets = clean.sets.filter((s) => s && s.set_type !== 'warmup');
      else if (Number(clean.sets_completed) > 0) sets = [{ weight_kg: clean.weight_kg, reps: clean.reps_completed }];
      const ex = resolve(log.exercise_name);
      for (const s of sets) {
        const e1 = estimated1RM(s.weight_kg, s.reps);
        const cur = best.get(ex.key);
        if (e1 > 0 && (!cur || e1 > cur.est_1rm)) {
          best.set(ex.key, { log, exercise_name: ex.name, weight_kg: s.weight_kg, reps: s.reps, est_1rm: e1 });
        }
      }
    }
    const records = [...best.values()].map(({ log, ...r }) => ({
      ...r,
      date: String(all.dateById.get(log.session_id)).slice(0, 10),
      low_confidence: est1RMLowConfidence(r.reps),
      weight_pr: prs.has(log),
    }));
    records.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)
      || (b.est_1rm - a.est_1rm)
      || a.exercise_name.localeCompare(b.exercise_name));
    return { records };
  }

  // listSessions ports ListSessions (sessions.go:34): recent sessions newest
  // first, enriched with group/variant names, per-session exercise counts,
  // completed count, and total volume. Ad-hoc sessions (group_id == -1) are
  // labelled "Ad-hoc" and take their "variant" name from the biggest
  // completed exercise by volume (falling back to sets*reps for bodyweight
  // exercises); their exercise count comes from the logged exercises rather
  // than a variant.
  async function listSessions(limit) {
    const lim = limit || 30;
    const allLogs = await activeRecords(WORKOUT_RECORD_TYPES.LOG);
    // A never-started pending row is a planned slot, not a session: getNext and
    // listPlans mint one per plan ahead of time (rule-12 floor), so listing it
    // would show untouched plan days in workouts.sessions.list and count them
    // as missed in the fitness report (bd med-q6l3). Hidden only while nothing
    // happened on it: started, or carrying a log (logs.create needs no Start),
    // it lists again. Readers of planned slots (getNext, listPlans, reminders)
    // read the records directly, not this.
    const loggedIds = new Set(allLogs.map((l) => l.session_id));
    const sessions = sortSessions(await activeRecords(WORKOUT_RECORD_TYPES.SESSION))
      .filter((s) => s.status !== 'pending' || s.started_at || loggedIds.has(s.id))
      .slice(0, lim);
    const prCounts = await sessionPRCounts();

    const views = [];
    for (const session of sessions) {
      const logs = allLogs.filter((l) => l.session_id === session.id);
      // Prefer the completion snapshot so history counts stay stable across
      // later plan edits; fall back to the live variant for legacy sessions.
      const exercises = session.exercise_snapshot || (await listExercises(session.variant_id));

      let groupName = 'Unknown';
      let variantName = 'Unknown';
      if (session.group_id === ADHOC_ID) {
        groupName = 'Ad-hoc';
        let bestName = '';
        let bestVol = -1;
        for (const log of logs) {
          if (log.status !== 'completed') continue;
          let vol = 0;
          if (hasValue(log.sets_completed) && hasValue(log.reps_completed) && hasValue(log.weight_kg)) {
            vol = log.sets_completed * log.reps_completed * log.weight_kg;
          } else if (hasValue(log.sets_completed) && hasValue(log.reps_completed)) {
            vol = log.sets_completed * log.reps_completed;
          }
          if (vol > bestVol) {
            bestVol = vol;
            bestName = log.exercise_name;
          }
        }
        variantName = bestName;
      } else {
        const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, session.group_id);
        const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, session.variant_id);
        if (group) groupName = group.name;
        if (variant) variantName = variant.name;
      }

      let completed = 0;
      let totalVolume = 0;
      for (const log of logs) {
        if (log.status !== 'completed') continue;
        completed++;
        if (hasValue(log.sets_completed) && hasValue(log.reps_completed) && hasValue(log.weight_kg)) {
          totalVolume += log.sets_completed * log.reps_completed * log.weight_kg;
        }
      }

      views.push({
        session: toSessionResponse(session),
        group_name: groupName,
        variant_name: variantName,
        exercises_count: session.group_id === ADHOC_ID ? logs.length : exercises.length,
        exercises_completed: completed,
        total_volume: totalVolume,
        pr_count: prCounts.get(session.id) || 0,
      });
    }
    return views;
  }

  // suggestNextExercises (med-okwf.4) feeds the live session's "Up next" rows
  // (add sheet + Next › step): rankNextExercises over the vault's sessions,
  // logs and library. UI read only (no MCP op).
  async function suggestNextExercises(input) {
    return rankNextExercises({
      sessions: await activeRecords(WORKOUT_RECORD_TYPES.SESSION),
      logs: await activeRecords(WORKOUT_RECORD_TYPES.LOG),
      library: await listLibrary(),
      sessionId: Number(input && input.session_id) || 0,
      after: String((input && input.after) || ''),
      limit: 3,
    });
  }

  // getSessionDetails ports GetSessionDetails (sessions.go:113): returns
  // null when the session doesn't exist (caller/shim maps that to 404).
  async function getSessionDetails(id) {
    const session = await findSession(id);
    if (!session) return null;
    const logs = (await activeRecords(WORKOUT_RECORD_TYPES.LOG))
      .filter((l) => l.session_id === session.id)
      .sort((a, b) => a.id - b.id);
    // group_name/variant_name mirror listSessions so the session modal header
    // can badge the plan without a second round-trip.
    let groupName = 'Ad-hoc';
    let variantName = '';
    if (session.group_id !== ADHOC_ID) {
      const group = await findByNumericId(records, WORKOUT_RECORD_TYPES.GROUP, session.group_id);
      const variant = await findByNumericId(records, WORKOUT_RECORD_TYPES.VARIANT, session.variant_id);
      groupName = group ? group.name : 'Unknown';
      variantName = variant ? variant.name : '';
    }
    // An unconfirmed weight-sanity flag rides on its set (med-l5yr.5), as in
    // the exercise history read, so an MCP agent reading the session sees it.
    const flagsByLog = new Map();
    if (logs.some((l) => l.status === 'completed')) {
      const all = await completedLogsNewestFirst();
      const resolve = buildExerciseResolver(all.libraryRows);
      const keys = new Set(logs.map((l) => resolve(l.exercise_name).key).filter(Boolean));
      for (const key of keys) {
        const { flags } = weightFlagsFor(all.logs.filter((l) => resolve(l.exercise_name).key === key), key);
        for (const [l, f] of flags) if (l.session_id === session.id && f.some(Boolean)) flagsByLog.set(l.id, f);
      }
    }
    const withFlags = (r) => {
      const f = flagsByLog.get(r.id);
      if (!f) return r;
      // A flat log has no rows to carry it: its synthesized sets share one
      // weight, so the flag sits on the log itself.
      if (!Array.isArray(r.sets) || r.sets.length === 0) {
        const hit = f.find(Boolean);
        return { ...r, flag: hit.flag, reference_kg: hit.reference_kg };
      }
      return { ...r, sets: r.sets.map((s, i) => (f[i] ? { ...s, flag: f[i].flag, reference_kg: f[i].reference_kg } : s)) };
    };
    return {
      session: toSessionResponse(session),
      logs: logs.map(toLogResponse).map(withFlags),
      group_name: groupName,
      variant_name: variantName,
    };
  }

  // mondayOf ports stats.go's mondayOf, bucketing by the ISO Monday of the
  // session's LOCAL calendar day. scheduled_date is an offset-carrying instant
  // (scheduledDateRFC) whose date prefix IS the local day, so we bucket off
  // that prefix — matching Go walking `session.ScheduledDate.Weekday()` on the
  // offset-aware time. Reading getUTCDay() off the raw instant would shift the
  // bucket a UTC day (and possibly a whole week) earlier for positive-offset
  // zones, since local midnight maps to the previous UTC calendar day.
  function mondayOf(dateStr) {
    const y = +dateStr.slice(0, 4);
    const mo = +dateStr.slice(5, 7) - 1;
    const dd = +dateStr.slice(8, 10);
    const day = new Date(Date.UTC(y, mo, dd)).getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    const monday = new Date(Date.UTC(y, mo, dd + diff));
    return monday.toISOString().slice(0, 10);
  }

  // The Monday one week before `monday` ("YYYY-MM-DD" in, same out).
  function weekBefore(monday) {
    return new Date(new Date(`${monday}T00:00:00Z`).getTime() - 7 * 86400000)
      .toISOString().slice(0, 10);
  }

  // getStats ports GetStats (stats.go:44): session counts + completion rate,
  // a completed/skipped heatmap bucketed by ISO Monday, and top exercises by
  // aggregate volume. weekly_activity and top_exercises both stay `null`
  // (never `[]`) when nothing falls in their window — the Go source declares
  // both with `var` and only appends, so an empty result marshals to JSON
  // null; that's a real frontend contract (stats.js reads `Array.isArray(...)`
  // / truthiness), not an oversight.
  //
  // `range` ('7d' | '30d' | '90d' | 'all', default '30d' = the historical
  // window) scopes the counts AND top_exercises, so the Stats tab's range
  // pills move every number on screen instead of only the chart.
  // current_streak_weeks is deliberately range-independent: a streak is a
  // property of the whole history, not of the window you happen to be viewing.
  //
  // med-904.1 adds `totals`, `weekly_volume` and `exercise_totals` so ONE fetch
  // feeds all three Stats views (Consistency / Load / Balance) and switching
  // views is a client-side re-render, never a refetch.
  //
  // med-zte adds `daily_activity` — one entry per LOCAL calendar day inside the
  // active range that saw a completed or skipped session. Sparse by design (a
  // rest day is simply absent, exactly like an untrained week in
  // weekly_activity); the Consistency calendar fills the gaps itself.
  // med-nw6r widens it (and only it) back to the Monday of the range's first
  // day, because the calendar draws whole weeks.
  //
  // med-904.3 adds `hard_set_band` — the user's OWN trailing-3-window average
  // of hard sets and the ±20% band around it, so the Balance view can say "in
  // range / below / above" instead of an uncalibrated absolute. `null` until
  // there is enough history to have a baseline at all (see below).
  //
  // med-ouzf adds `today` — the current calendar day ("YYYY-MM-DD") in the
  // CONFIGURED timeZone, the same zone weekly_volume / daily_activity bucket
  // in. The Stats surfaces anchor their "today" on it instead of the
  // browser-local day, so around a Sunday midnight — when the two zones can
  // disagree about which week is current — the caption and the grid agree with
  // the buckets they annotate.
  async function getStats(opts) {
    // '180d' has no range pill in the Stats view — it exists because the
    // doctor-visit brief (brief.js) offers a 180-day window and folds its
    // workout counts out of this same op instead of re-deriving them.
    const rangeDays = {
      '7d': 7, '30d': 30, '90d': 90, '180d': 180,
    };
    const requested = opts && opts.range;
    const range = (requested === 'all' || rangeDays[requested]) ? requested : '30d';
    // The 500-cap mirrors Go's ListHistory(userID, 500).
    const allSessions = sortSessions(await activeRecords(WORKOUT_RECORD_TYPES.SESSION));
    const sessions = allSessions.slice(0, 500);
    const nowMs = now();
    // The view-facing "today" (med-ouzf) — the streak walk below reuses it so
    // there is exactly one "current week" in this function.
    const today = localDateStr(nowMs, timeZone);
    const since30 = range === 'all' ? -Infinity : nowMs - rangeDays[range] * 24 * 60 * 60 * 1000;
    // The heatmap covers at least 12 weeks (the chart filters down to the
    // active range itself), and everything we have when the range is 'all' —
    // otherwise the "All" pill would silently cap the trend at 12 weeks.
    const cutoff12w = Math.min(nowMs - 84 * 24 * 60 * 60 * 1000, since30);

    let totalSessions = 0;
    let completedSessions = 0;
    let skippedSessions = 0;
    const weekMap = new Map();
    // Local calendar day -> { date, completed, skipped }, scoped to the ACTIVE
    // range (not the wider 12-week heatmap span) widened back to that range's
    // first Monday (med-nw6r), so the calendar grid's whole weeks are real.
    const dayMap = new Map();
    // session id -> its heatmap week, for the log pass below. Only sessions
    // inside the heatmap span get one, so weekly_volume spans exactly the same
    // weeks as weekly_activity.
    const sessionWeek = new Map();

    // Weeks (ISO Monday) holding at least one completed session, over the whole
    // history rather than the active range — the streaks below walk it. Fed
    // from `allSessions`, NOT the 500-capped `sessions` the counts use: both
    // streaks promise whole-history, and a vault past the cap would otherwise
    // silently lose its oldest — possibly best — run (med-djsa.6 review).
    const completedWeeks = new Set();
    for (const session of allSessions) {
      if (session.status !== 'completed') continue;
      if (Number.isNaN(new Date(session.scheduled_date).getTime())) continue;
      completedWeeks.add(mondayOf(String(session.scheduled_date).slice(0, 10)));
    }

    // med-nw6r: the Consistency calendar pads the range out to whole Mon–Sun
    // weeks, so daily_activity reaches back to the Monday of the range's first
    // day — a padded leading day must show what really happened, not "empty".
    // Only daily_activity widens; every count keeps the exact `since30` window.
    // 'all' needs no widening (since30 is -Infinity).
    const calendarStart = range === 'all' ? '' : mondayOf(new Date(
      Date.parse(`${today}T00:00:00Z`) - (rangeDays[range] - 1) * 86400000,
    ).toISOString().slice(0, 10));

    for (const session of sessions) {
      const schedMs = new Date(session.scheduled_date).getTime();
      if (session.status === 'completed' || session.status === 'skipped') {
        const inRange = schedMs >= since30;
        // Same local-date-prefix rule as mondayOf: scheduled_date is an
        // offset-carrying instant whose "YYYY-MM-DD" prefix IS the local day.
        const day = String(session.scheduled_date).slice(0, 10);
        if (inRange || (calendarStart && day >= calendarStart)) {
          if (!dayMap.has(day)) dayMap.set(day, { date: day, completed: 0, skipped: 0 });
          dayMap.get(day)[session.status]++;
        }
        if (inRange) {
          totalSessions++;
          if (session.status === 'completed') completedSessions++;
          else skippedSessions++;
        }
      }
      if (schedMs >= cutoff12w) {
        const week = mondayOf(String(session.scheduled_date).slice(0, 10));
        if (!weekMap.has(week)) weekMap.set(week, { week, completed: 0, skipped: 0 });
        const entry = weekMap.get(week);
        if (session.status === 'completed') entry.completed++;
        else if (session.status === 'skipped') entry.skipped++;
        sessionWeek.set(session.id, week);
      }
    }

    const weekKeys = Array.from(weekMap.keys()).sort();
    let weeklyActivity = null;
    let activeWeeks = 0;
    for (const week of weekKeys) {
      if (!weeklyActivity) weeklyActivity = [];
      const entry = weekMap.get(week);
      weeklyActivity.push(entry);
      if (entry.completed > 0) activeWeeks++;
    }

    // Consecutive weeks with at least one completed session, counting back
    // from the current week. An untrained current week does not break the
    // streak (it isn't over yet) — we start the walk one week back instead.
    let cursor = mondayOf(today);
    if (!completedWeeks.has(cursor)) cursor = weekBefore(cursor);
    let currentStreakWeeks = 0;
    while (completedWeeks.has(cursor)) { currentStreakWeeks++; cursor = weekBefore(cursor); }

    // The longest such run anywhere in the history — what makes the current
    // streak worth protecting. >= currentStreakWeeks by construction (the
    // current streak is itself one of the runs walked here), 0 when nothing
    // was ever completed. Whole-history and range-independent, same as above.
    let longestStreakWeeks = 0;
    let runWeeks = 0;
    let prevWeek = null;
    for (const week of Array.from(completedWeeks).sort()) {
      runWeeks = prevWeek !== null && weekBefore(week) === prevWeek ? runWeeks + 1 : 1;
      prevWeek = week;
      if (runWeeks > longestStreakWeeks) longestStreakWeeks = runWeeks;
    }

    const sessionSchedule = new Map(allSessions.map((s) => [s.id, new Date(s.scheduled_date).getTime()]));
    // `day` follows the same local-date-prefix rule as mondayOf/dayMap — the PR
    // list below dates a record by the session's local day, not by the log's
    // logged_at instant. `time` is the canonical WITHIN-day key (sortSessions /
    // sortedLogsByName use it too): scheduled_date is day-granular, so two
    // sessions on one day tie on it, and the PR scan below has to walk them in
    // the order they were trained or `previous_kg` chains to the wrong lift.
    const sessionMeta = new Map(allSessions.map((s) => [s.id, {
      day: String(s.scheduled_date).slice(0, 10),
      time: s.scheduled_time || '',
    }]));

    // Completed logs, oldest session first. The PR pass below needs a running
    // heaviest-per-exercise over the WHOLE history (an in-range log only counts
    // as a PR if it also beats out-of-range history), so this list is NOT
    // windowed — the window tests happen per log inside the loop.
    const completedLogs = [];
    for (const log of await activeRecords(WORKOUT_RECORD_TYPES.LOG)) {
      const schedMs = sessionSchedule.get(log.session_id);
      if (log.status !== 'completed' || schedMs === undefined) continue;
      // A corrupt/unparseable scheduled_date sorts to the epoch rather than
      // poisoning the comparator; the window tests still use the raw value so
      // NaN keeps failing them exactly as it did before.
      completedLogs.push({
        log,
        schedMs,
        sortAt: Number.isFinite(schedMs) ? schedMs : 0,
        meta: sessionMeta.get(log.session_id) || { day: '', time: '' },
      });
    }
    // scheduled_date is day-granular, so same-day sessions tie on sortAt: break
    // on scheduled_time (the canonical within-day order, same as sortSessions /
    // sortedLogsByName) before falling back to ids. Log id alone is CREATION
    // order, so a backfilled morning session would otherwise walk after the
    // evening one it preceded and hand the PR chain the wrong predecessor.
    completedLogs.sort((a, b) => (a.sortAt - b.sortAt)
      || (a.meta.time < b.meta.time ? -1 : a.meta.time > b.meta.time ? 1 : 0)
      || (a.log.session_id - b.log.session_id)
      || (a.log.id - b.log.id));

    // weekly_volume mirrors weekly_activity's buckets exactly — a trained week
    // with no logged load is a real zero, not a gap in the trend line.
    const volumeWeeks = new Map();
    for (const week of weekKeys) volumeWeeks.set(week, { week, volume_kg: 0, hard_sets: 0, reps: 0 });

    // med-904.3 — the own-baseline band on weekly hard sets (JEFIT's Stimulus
    // Volume Engine / Strava's Relative Effort): the last 7 days' hard sets
    // against the average of the three 7-day windows before them, so the
    // headline is "in range / below / above" instead of an absolute number no
    // user can calibrate. windowHardSets[0] is the current window, [1..3] the
    // baseline ones.
    //
    // ROLLING 7-day windows, not the ISO weeks weekly_volume buckets by: a
    // calendar week is partial until Sunday, so an ISO-week comparison would
    // report "below" every Monday through Thursday for someone training
    // exactly as much as they always do.
    //
    // Range-independent, like current_streak_weeks — "am I training my usual
    // amount" is a property of recent history, not of the window the range
    // pills happen to show.
    const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
    const windowHardSets = [0, 0, 0, 0];
    let oldestLogMs = Infinity;

    // Every per-exercise fold below keys by the resolved movement (med-l5yr.1):
    // a library row's name and aliases, and case/spacing variants, are one row
    // and one PR chain. Display name: the library row's, else the newest log's.
    const libraryRows = await activeRecords(WORKOUT_RECORD_TYPES.LIBRARY);
    const resolve = buildExerciseResolver(libraryRows, completedLogs.map((c) => c.log).reverse());

    const agg = new Map();
    let rangeVolume = 0;
    let rangeHardSets = 0;
    let rangeEasySets = 0;
    let rangeReps = 0;
    let prCount = 0;
    // The named records behind pr_count (med-djsa.2) — WHICH lift was beaten,
    // which is the actual retention lever. Collected oldest-first here and
    // reversed below. Weight PRs only: est-1RM / rep records live in
    // web/domain/workout-analysis.js and the per-exercise detail view.
    const prRecords = [];

    // Unconfirmed weight-sanity flags (a 255 kg slip among 50 kg sessions)
    // count for coverage only — never a PR, max, volume or hard set. The PR
    // chain is the shared weightPRFold (med-soo0.5).
    const { flags: sanityFlags, prs: weightPRs } = weightPRFold(completedLogs.map((c) => c.log), resolve);

    for (const { log, schedMs, meta } of completedLogs) {
      // PR check runs before any window test: "beat every earlier set" spans
      // the full history, we only *count* the ones landing inside the range.
      // A zero-weight (bodyweight) log can never set a weight PR.
      const ex = resolve(log.exercise_name);
      const work = logWorkTotals(log, sanityFlags.get(log));
      if (weightPRs.has(log) && schedMs >= since30) {
        prCount++;
        prRecords.push({
          exercise_name: ex.name,
          date: meta.day,
          weight_kg: work.max_weight_kg,
          previous_kg: weightPRs.get(log),
        });
      }

      if (Number.isFinite(schedMs)) {
        if (schedMs < oldestLogMs) oldestLogMs = schedMs;
        // A future-dated session lands at a negative age and is excluded.
        const age = nowMs - schedMs;
        if (age >= 0 && age < 4 * WINDOW_MS) windowHardSets[Math.floor(age / WINDOW_MS)] += work.hard_sets;
      }

      const week = sessionWeek.get(log.session_id);
      const bucket = week !== undefined ? volumeWeeks.get(week) : undefined;
      if (bucket) {
        bucket.volume_kg += work.volume_kg;
        bucket.hard_sets += work.hard_sets;
        bucket.reps += work.reps;
      }

      if (schedMs < since30) continue;
      rangeVolume += work.volume_kg;
      rangeHardSets += work.hard_sets;
      rangeEasySets += work.easy_sets;
      rangeReps += work.reps;

      // A log carrying no WORKING sets is a ramp nobody trained on: it must not
      // open a row (the cosmetic "0 kg" line in Top Exercises, bd med-45u) and
      // must not add its session to one, or an exercise warmed up on Tuesday
      // and actually worked on Thursday would report two sessions. It adds
      // nothing to the range totals above either — volume, hard/easy sets and
      // reps are all 0 whenever `sets` is — so skipping here changes only the
      // per-exercise fold.
      //
      // The test is WORKING SETS and must never become a volume test: a
      // bodyweight push-up has real working sets at total_volume_kg 0, and
      // dropping it on volume would move a body part the user actually trained
      // into the Balance view's "Not Trained" chips.
      if (work.sets === 0) continue;

      let entry = agg.get(ex.key);
      if (!entry) {
        entry = {
          exercise_name: ex.name,
          sessionIds: new Set(),
          total_volume_kg: 0,
          sets: 0,
          hard_sets: 0,
          reps: 0,
          max_weight_kg: 0,
        };
        agg.set(ex.key, entry);
      }
      entry.sessionIds.add(log.session_id);
      entry.total_volume_kg += work.volume_kg;
      // `sets` is coverage (every working set) and stays ungated — the Balance
      // view's "Not Trained" list is built from it. `hard_sets` is the effort
      // twin, alongside rather than instead of it.
      entry.sets += work.sets;
      entry.hard_sets += work.hard_sets;
      entry.reps += work.reps;
      if (work.max_weight_kg > entry.max_weight_kg) entry.max_weight_kg = work.max_weight_kg;
    }

    // The user's manual body-part tags (library `body_part`), keyed by the
    // resolved exercise — the Balance view reads this BEFORE the static
    // catalog's name classifier, otherwise a custom-named exercise the user
    // already tagged still lands in "Uncategorized". Walked in id order, so the
    // winning row's tag is used, and an untagged winner falls back to the
    // first tagged case-duplicate row ("Goblet squat" untagged + "Goblet Squat"
    // tagged keeps its tag).
    const libraryBodyPart = new Map();
    for (const item of [...libraryRows].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0))) {
      const bp = String(item.body_part || '').trim();
      const k = resolve(item.name).key;
      if (bp && k && !libraryBodyPart.has(k)) libraryBodyPart.set(k, bp);
    }

    // Every exercise trained in range, which is what lets the Balance view fold
    // a COMPLETE body-part split instead of guessing from eight rows.
    const totalRows = Array.from(agg, ([key, entry]) => ({ key, entry }))
      .map(({ key, entry }) => {
        const row = {
          exercise_name: entry.exercise_name,
          session_count: entry.sessionIds.size,
          sets: entry.sets,
          hard_sets: entry.hard_sets,
          reps: entry.reps,
          total_volume_kg: entry.total_volume_kg,
          max_weight_kg: entry.max_weight_kg,
        };
        const bp = libraryBodyPart.get(key);
        if (bp) row.body_part = bp;
        return row;
      })
      .sort((a, b) => b.total_volume_kg - a.total_volume_kg);

    // top_exercises is now literally the top-8 slice of those same rows
    // (med-7pq). It used to carry its own pre-per-set math — sets_completed ×
    // reps_completed × weight_kg off the derived scalars, where reps/weight are
    // the MAX across the sets and warm-ups were counted as work — so a 40×10
    // warm-up plus 80×5 and 85×5 reported 3×10×85 = 2550 kg against a true 825.
    // The same exercise therefore showed two different volumes depending on
    // which Stats view you were on. One fold, one number.
    const exerciseTotals = totalRows.length ? totalRows : null;
    const topExercises = totalRows.length
      ? totalRows.slice(0, 8).map(({ exercise_name, session_count, total_volume_kg, max_weight_kg }) => ({
        exercise_name, session_count, total_volume_kg, max_weight_kg,
      }))
      : null;

    const weeklyVolume = weekKeys.length ? weekKeys.map((week) => volumeWeeks.get(week)) : null;

    // Ascending by date; `null` (never `[]`) on an empty window, matching the
    // weekly_activity / top_exercises contract the frontend reads with
    // Array.isArray(...).
    const dailyActivity = dayMap.size
      ? Array.from(dayMap.keys()).sort().map((day) => dayMap.get(day))
      : null;

    // A baseline needs three whole trailing windows of history behind it: a
    // two-week-old account has no "usual" yet, and averaging a partial history
    // would call every honest session "above". `null` (never a zero band) when
    // there isn't one — the UI says "keep logging" rather than judging.
    // ±20% around the average, floored/ceiled OUTWARD so a small baseline
    // (avg 2 → 1–3) still leaves a band rather than collapsing to a point.
    const baseline = (windowHardSets[1] + windowHardSets[2] + windowHardSets[3]) / 3;
    const bandLow = Math.floor(baseline * 0.8);
    const bandHigh = Math.ceil(baseline * 1.2);
    const hardSetBand = (baseline > 0 && nowMs - oldestLogMs >= 4 * WINDOW_MS)
      ? {
        current: windowHardSets[0],
        baseline: Math.round(baseline * 10) / 10,
        low: bandLow,
        high: bandHigh,
        status: windowHardSets[0] < bandLow ? 'below' : (windowHardSets[0] > bandHigh ? 'above' : 'in_range'),
      }
      : null;

    return {
      range,
      today,
      total_sessions: totalSessions,
      completed_sessions: completedSessions,
      skipped_sessions: skippedSessions,
      completion_rate: totalSessions > 0 ? (completedSessions / totalSessions) * 100 : 0,
      active_weeks: activeWeeks,
      current_streak_weeks: currentStreakWeeks,
      longest_streak_weeks: longestStreakWeeks,
      top_exercises: topExercises,
      weekly_activity: weeklyActivity,
      daily_activity: dailyActivity,
      totals: {
        volume_kg: rangeVolume,
        hard_sets: rangeHardSets,
        // Rated-but-easy working sets excluded from hard_sets — shipped so the
        // Load view can show the exclusion instead of hiding it (med-vov).
        easy_sets: rangeEasySets,
        reps: rangeReps,
        pr_count: prCount,
      },
      // Newest first; `null` (never `[]`) on an empty window, matching every
      // other list on this payload.
      prs: prRecords.length ? prRecords.reverse() : null,
      weekly_volume: weeklyVolume,
      exercise_totals: exerciseTotals,
      hard_set_band: hardSetBand,
    };
  }

  // progressionPreview (Phase 4, med-qj4.4.1) is the read-only, compute-only
  // dry run of propagateExerciseToSchedule: for every exercise carrying an
  // opt-in rule (type != none), it finds that exercise's most recent completed
  // log and runs the exact same progressionPatch math — but never writes. The
  // result lets an agent (or the UI) see the suggested next targets before a
  // session is completed. `none`/absent-rule exercises are skipped: their
  // "progression" is just mirroring, nothing to preview.
  async function progressionPreview() {
    const exercises = (await activeRecords(WORKOUT_RECORD_TYPES.EXERCISE))
      .filter((e) => e.progression_rule && e.progression_rule.type !== 'none');
    const logs = await activeRecords(WORKOUT_RECORD_TYPES.LOG);
    const out = [];
    for (const exercise of exercises) {
      // Latest completed log for this exercise, newest logged_at first.
      // Exclude source:'library' logs: their exercise_id lives in the
      // exercise_library id space, which can numerically collide with a
      // scheduled exercise's id — matching propagation, which never fires for
      // library logs (createLog/updateLog skip them). Schedule logs' exercise_id
      // maps 1:1 to one workout_exercises row, so no variant join is needed here.
      const latest = logs
        .filter((l) => l.exercise_id === exercise.id && l.status === 'completed' && l.source !== 'library')
        .sort((a, b) => (a.logged_at < b.logged_at ? 1 : a.logged_at > b.logged_at ? -1 : b.id - a.id))[0];
      if (!latest) continue;

      // Same effective-scalar collapse propagate does at write time, and the
      // same accepted-set view (med-l5yr.5): an unconfirmed typo proposes
      // nothing.
      const perf = await acceptedPerformance(latest.exercise_name, latest.session_id, latest, {
        sets: latest.sets_completed === 0 ? null : latest.sets_completed,
        reps: latest.reps_completed === 0 ? null : latest.reps_completed,
        weight: latest.weight_kg,
        perSet: latest.sets,
      });
      if (!perf) continue;
      const { sets, reps } = perf;
      const goal = await effectiveGoal(exercise);
      const bound = await resolveEquipmentLoads(exercise);
      const { patch, snap } = progressionPatch(exercise, sets, reps, perf.weight, perf.perSet, goal, bound.loads);
      // Effort of that log, in the goal's own terms: the TOP (hardest-rated)
      // work set, formatted — the evidence riding along with each entry.
      // null when the log carries no RPE.
      const stats = workSetStats(sets, reps, perf.perSet);
      const current = {
        target_sets: exercise.target_sets,
        target_reps_min: exercise.target_reps_min,
        target_reps_max: exercise.target_reps_max ?? null,
        target_weight_kg: exercise.target_weight_kg ?? null,
      };
      const proposed = { ...current, ...patch };
      out.push({
        exercise_id: exercise.id,
        exercise_name: exercise.exercise_name,
        variant_id: exercise.variant_id,
        rule: exercise.progression_rule,
        training_goal: goal,
        effort: stats ? formatEffort(stats.topRpe) : null,
        // med-niix.2: what the proposal snapped to (and from), so a value
        // that differs from logged+increment is explainable to the agent.
        equipment: bound.equipment,
        snap,
        current,
        proposed,
        changed: Object.keys(patch).some((k) => patch[k] !== current[k]),
      });
    }
    return { exercises: out };
  }

  // sortedLogsByName is THE per-exercise-name history scan: every completed LOG
  // record for one exercise_name whose session still exists, newest-first by the
  // session's scheduled_date. Two consumers share it so there is exactly one
  // definition of "the most recent log of this exercise" —
  // listExerciseLogsByName (the detail view's read) and suggestExerciseTarget
  // (the editor's weight suggestion).
  //
  // "One exercise" is the resolved movement (med-l5yr.1), so asking by any
  // spelling or alias returns the merged history.
  async function sortedLogsByName(name) {
    const all = await completedLogsNewestFirst();
    const resolve = buildExerciseResolver(all.libraryRows);
    const ex = resolve(name);
    const logs = ex.key ? all.logs.filter((l) => resolve(l.exercise_name).key === ex.key) : [];
    return { logs, dateById: all.dateById, timeById: all.timeById, exerciseName: ex.name, exerciseKey: ex.key };
  }

  // weightFlagsFor runs the weight-sanity pre-pass (weight-sanity.js
  // flagLogs, med-l5yr.5) over one exercise's newest-first logs. → Map log ->
  // per-set flags.
  function weightFlagsFor(logsNewestFirst, exerciseKey) {
    const oldest = [...logsNewestFirst].reverse();
    const flags = new Map();
    flagLogs(oldest, isUnweightedExercise(exerciseKey)).forEach((f, i) => flags.set(oldest[i], f));
    return { flags };
  }

  // exerciseWeightBaseline (med-l5yr.5) is the "before you save" read of the
  // weight-sanity rule: the context a set list of `name` is judged in —
  // { logs (every OTHER completed log of the exercise, oldest first, sets
  // only), index (where this log sits among them), unweighted } — so
  // weight-sanity.js flagSets runs the same pre-pass history does, heals from
  // later logs included. The log is `logId` when stored; else a new log in
  // session `sessionId`, after that session's stored logs; no session → the
  // end. The session view, propagation and progressionPreview read it. UI
  // read only (no MCP op).
  async function exerciseWeightBaseline(name, sessionId, logId) {
    const { logs, dateById, timeById, exerciseKey: key } = await sortedLogsByName(String(name || '').trim());
    const oldest = [...logs].reverse();
    const lid = Number(logId) || 0;
    const own = lid > 0 ? oldest.findIndex((l) => l.id === lid) : -1;
    let index = oldest.length;
    if (own >= 0) {
      index = own;
    } else {
      const sid = Number(sessionId) || 0;
      const session = sid > 0 ? await findSession(sid) : null;
      if (session) {
        // sortedLogsByName's order: date, then scheduled_time, then session id.
        const day = new Date(session.scheduled_date).getTime();
        const time = session.scheduled_time || '';
        const after = (l) => {
          if (l.session_id === session.id) return false;
          const d = new Date(dateById.get(l.session_id)).getTime();
          if (d !== day) return d > day;
          const t = timeById.get(l.session_id);
          if (t !== time) return t > time;
          return l.session_id > session.id;
        };
        const first = oldest.findIndex(after);
        if (first >= 0) index = first;
      }
    }
    const others = oldest.filter((_, i) => i !== own).map((l) => ({
      sets: setsOf(l).map((s) => ({
        weight_kg: s.weight_kg, set_type: s.set_type || 'normal', ...(s.confirmed === true ? { confirmed: true } : {}),
      })),
    }));
    return { logs: others, index, unweighted: isUnweightedExercise(key) };
  }

  // completedLogsNewestFirst: every completed log whose session still exists,
  // in sortedLogsByName's order, plus the live library rows to resolve them.
  async function completedLogsNewestFirst() {
    const sessions = await activeRecords(WORKOUT_RECORD_TYPES.SESSION);
    const dateById = new Map(sessions.map((s) => [s.id, s.scheduled_date]));
    const timeById = new Map(sessions.map((s) => [s.id, s.scheduled_time || '']));
    const logs = (await activeRecords(WORKOUT_RECORD_TYPES.LOG))
      .filter((l) => l.status === 'completed' && dateById.has(l.session_id))
      .sort((a, b) => {
        const byDate = new Date(dateById.get(b.session_id)).getTime()
          - new Date(dateById.get(a.session_id)).getTime();
        if (byDate) return byDate;
        // scheduled_date is day-granular, so two sessions on one day tie. Break
        // on scheduled_time like sortSessions does (the canonical within-day
        // order — two same-day sessions can be created in either order), then on
        // session id so the result is still total — otherwise "newest" is
        // whatever order the record store happened to return, which the goal
        // resolution below reads.
        const ta = timeById.get(a.session_id);
        const tb = timeById.get(b.session_id);
        if (ta !== tb) return ta < tb ? 1 : -1;
        // Then log id, so two logs of one exercise in one session run in the
        // same order here as in getStats' fold (med-l5yr.5).
        return (b.session_id - a.session_id) || (b.id - a.id);
      });
    return { logs, dateById, timeById, libraryRows: await activeRecords(WORKOUT_RECORD_TYPES.LIBRARY) };
  }

  // listExerciseNames (med-l5yr.1): every distinct resolved exercise across
  // completed logs — including names that live only in history, which the
  // library merge UI needs — with its log count and library row (null when
  // unresolved), sorted by name. UI read only (no MCP op). Each entry also
  // carries its newest log's date and `spellings` — the logged names folded
  // into it (one per exerciseKey, newest spelling shown), so the library
  // editor can show an alias's own log count (med-l5yr.4).
  async function listExerciseNames() {
    const { logs, dateById, libraryRows } = await completedLogsNewestFirst();
    const resolve = buildExerciseResolver(libraryRows, logs);
    const byKey = new Map();
    for (const l of logs) {
      const ex = resolve(l.exercise_name);
      if (!ex.key) continue;
      const date = dateById.get(l.session_id) || null;
      const entry = byKey.get(ex.key)
        || { name: ex.name, key: ex.key, log_count: 0, library_id: ex.libraryId, last_date: date, spellings: [] };
      entry.log_count++;
      const k = exerciseKey(l.exercise_name);
      let sp = entry.spellings.find((s) => s.key === k);
      if (!sp) {
        sp = { name: String(l.exercise_name).trim(), key: k, log_count: 0, last_date: date };
        entry.spellings.push(sp);
      }
      sp.log_count++;
      byKey.set(ex.key, entry);
    }
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // listExerciseLogsByName is the per-exercise history read (Phase 3, epic
  // med-qj4): all completed LOG records for one exercise_name, each joined to
  // its session's scheduled_date, newest-first. The per-set `sets` array rides
  // through untouched — web/domain/workout-analysis.js folds est-1RM/PRs/series
  // over it on the read side. No storage, no MCP catalog entry (UI read only).
  async function listExerciseLogsByName(name, opts) {
    const lim = opts && opts.limit > 0 ? opts.limit : 500;
    const { logs, dateById, timeById, exerciseKey: key } = await sortedLogsByName(name);
    // An unconfirmed weight-sanity flag rides on its set (med-l5yr.5), so
    // workout-analysis.js leaves it out of PRs/series like a warm-up.
    const { flags } = weightFlagsFor(logs, key);
    const flaggedSets = (l) => {
      const f = flags.get(l);
      if (!f || !f.some(Boolean) || !Array.isArray(l.sets)) return l.sets;
      return l.sets.map((s, i) => (f[i] ? { ...s, flag: f[i].flag, reference_kg: f[i].reference_kg } : s));
    };

    // The exercise's effective training goal rides along (med-qj4.6.4/.5): the
    // detail view's headline emphasis and near-failure advisory are goal-driven,
    // and an exercise *name* is the only handle the client has here — there is
    // no other route from a name to its workout_exercises row. Resolved from the
    // NEWEST scheduled log, because one name can have history under several
    // workout_exercises rows (two routines, or a rebuilt plan) with different
    // goals — picking whichever record happened to come back first would show a
    // retired routine's emphasis. Library logs live in a different id space and
    // carry no plan, so they're skipped; no scheduled log at all → null, and the
    // UI falls back to the hypertrophy default via normalizeGoal.
    const scheduled = logs.find((l) => l.source !== 'library' && l.exercise_id > 0);
    const exercise = scheduled
      ? await findByNumericId(records, WORKOUT_RECORD_TYPES.EXERCISE, scheduled.exercise_id)
      : null;
    const goal = exercise ? await effectiveGoal(exercise) : null;

    return logs
      .map((l) => ({
        date: dateById.get(l.session_id),
        // The session's within-day key: scheduled_date is day-granular, so the
        // graph series (exerciseSeries) needs this to order two same-day
        // sessions chronologically instead of by record-store luck (med-qj4.7).
        scheduled_time: timeById.get(l.session_id),
        sets: flaggedSets(l),
        session_id: l.session_id,
        training_goal: goal,
      }))
      .slice(0, lim);
  }

  // suggestExerciseTarget (med-73o) answers the exercise editor's one open
  // question when you add a lift you have trained for months: what weight?
  // The vault already holds every set of it you ever logged, with per-set RPE,
  // so the field has no business opening blank.
  //
  // It runs the SAME progression engine that advances a plan after a session —
  // progressionPatch, with the goal's rep band — over the most
  // recent completed log of that NAME. Reusing it is the whole point: a second
  // weight model that disagreed with the automatic progression would be worse
  // than no suggestion at all. The exercise does not exist yet at suggest time,
  // so the plan handed to the engine is synthesized from the goal defaults the
  // editor's cascade seeds into the very same form (rep band + progression
  // preset + the default load step), which makes the suggestion exactly "what
  // this plan would prescribe next".
  //
  // No history → null, and the editor leaves the field blank: a brand-new
  // exercise behaves precisely as it did before this existed. A bodyweight log
  // (weight 0 — there is no load to progress) is null for the same reason.
  //
  // The evidence rides along in `last`, because the number alone is unarguable
  // in the wrong direction: seeing "Last: 80 kg × 5 · RPE 8 · 2 RIR" is how a
  // user finds out their own effort ratings drive something. `effort` is null
  // when no work set of that log was rated — the caller then omits the clause
  // entirely rather than printing an empty or placeholder one.
  async function suggestExerciseTarget(input) {
    const name = String((input && input.exercise_name) || '').trim();
    if (!name) return null;
    // med-h5u3: the live session asks by plan row (exercise_id) instead of
    // goal — its snapshot carries no goal. A live row supplies the goal
    // (effectiveGoal, unless the caller passed one), the equipment binding, and
    // — when it has an opt-in rule — the plan itself, so the in-session chip
    // can never disagree with what propagate writes for that row. Unknown or
    // deleted row → the editor's name + goal path, unchanged.
    const exerciseId = Number(input && input.exercise_id) || 0;
    const row = exerciseId > 0
      ? await findByNumericId(records, WORKOUT_RECORD_TYPES.EXERCISE, exerciseId)
      : null;
    const goal = row && !(input && input.goal) ? await effectiveGoal(row) : normalizeGoal(input && input.goal);
    // The live session also passes its own id: its ticked sets are already
    // completed logs, and must not stand in for "last time" (a reload mid-
    // workout would otherwise suggest a bump over the set just lifted). Its
    // stamped gym is where the loads resolve, exactly as propagate does.
    const sessionId = Number(input && input.session_id) || 0;
    const session = sessionId > 0 ? await findSession(sessionId) : null;
    const { logs, exerciseKey: key } = await sortedLogsByName(name);
    const newest = sessionId > 0 ? logs.find((l) => l.session_id !== sessionId) : logs[0];
    if (!newest) return null;
    // An unconfirmed weight-sanity flag never drives the next target
    // (med-l5yr.5): judge the log without those sets.
    const latest = withoutFlagged(newest, weightFlagsFor(logs, key).flags.get(newest));

    // Same effective-scalar collapse propagate and progressionPreview do: a
    // stored 0 means "not logged", not "zero sets".
    const sets = latest.sets_completed === 0 ? null : latest.sets_completed;
    const reps = latest.reps_completed === 0 ? null : latest.reps_completed;
    const stats = workSetStats(sets, reps, latest.sets);
    if (!stats) return null;

    const band = defaultsForGoal(goal);
    const ruled = row && row.progression_rule && row.progression_rule.type !== 'none';
    const plan = ruled ? row : {
      // target_sets stays null so the set-count gate is open: the editor's sets
      // field is the user's *intent* for the next session, not a bar the last
      // log had to clear to earn a suggestion.
      target_sets: null,
      target_reps_min: band.reps_min,
      target_reps_max: band.reps_max,
      target_weight_kg: null,
      progression_rule: { type: band.progression, increment_kg: DEFAULT_INCREMENT_KG },
    };
    // `general` seeds the 'none' preset, whose patch is mirrorPatch — so an
    // ungated goal suggests the weight you last lifted. That is the correct
    // answer for a goal that prescribes no progression, not a missing feature.
    // An asked-for plan row binds the equipment itself. In the editor the
    // exercise does not exist yet at suggest time, so the binding resolves
    // through the latest log instead: a schedule log's exercise_id names a
    // workoutexercise row (follow the row itself — override included); a
    // library log's id already names the library row. Anything else → unbound.
    let exercise = row;
    if (!exercise && latest.source === 'library') {
      // An id merged away (med-l5yr.3) or deleted → the row the log's name
      // resolves to now, so the log keeps its equipment binding.
      const library = await records.list(WORKOUT_RECORD_TYPES.LIBRARY);
      const live = library.some((r) => !r.deleted && r.id === latest.exercise_id);
      const hit = live ? null : findLibraryRowByName(library, latest.exercise_name);
      exercise = { exercise_library_id: live ? latest.exercise_id : (hit ? hit.id : null) };
    } else if (!exercise && latest.exercise_id > 0) {
      exercise = await findByNumericId(records, WORKOUT_RECORD_TYPES.EXERCISE, latest.exercise_id);
    }
    // A library log carries no plan target: auto-match on the logged weight.
    const bound = await resolveEquipmentLoads(exercise,
      {
        kg: exercise && hasValue(exercise.target_weight_kg) ? exercise.target_weight_kg : latest.weight_kg,
        locationId: session && isLocationStamped(session) ? session.location_id : undefined,
      });
    const { patch, snap } = progressionPatch(plan, sets, reps, latest.weight_kg, latest.sets, goal, bound.loads);
    const lastWeight = hasValue(latest.weight_kg) && latest.weight_kg > 0 ? latest.weight_kg : null;
    // {} means the rule held the plan with no anchor to hold it at; fall back to
    // the logged weight so "hold" still beats a blank field.
    const target = hasValue(patch.target_weight_kg) ? patch.target_weight_kg : lastWeight;
    if (!hasValue(target) || target <= 0) return null;

    return {
      target_weight_kg: target,
      training_goal: goal,
      // med-niix.2: same equipment/snap explanation as progressionPreview, so
      // the suggestion and the preview can never disagree about the load.
      equipment: bound.equipment,
      snap,
      last: {
        weight_kg: lastWeight,
        // The MINIMUM reps across the work sets — the same number the engine
        // judged, not the best set. Showing the max would explain a suggestion
        // the engine did not make. Note `reps` and `effort` below can come from
        // different sets by design: reps are judged on ALL sets, effort is shown
        // where it was highest.
        reps: stats.minReps,
        effort: formatEffort(stats.topRpe),
        logged_at: latest.logged_at || null,
      },
    };
  }

  // -- Mi-Band (read/edit side only — see plan Task 5: ingestion has no
  // cloud path, records arrive via the C2e import) --

  // formatMiBandTime ports the handler's local-time rendering
  // (miband_handlers.go: `if wo.TzOffset != 0 { ... FixedZone ... }` then
  // `Format(time.RFC3339)`): a zero offset keeps the UTC `Z` suffix instead
  // of emitting `+00:00`, matching Go's `.UTC()` fallback path exactly.
  function formatMiBandTime(ms, offsetSeconds) {
    const local = new Date(ms + (offsetSeconds || 0) * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const base = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
      `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`;
    if (!offsetSeconds) return `${base}Z`;
    const sign = offsetSeconds < 0 ? '-' : '+';
    const abs = Math.abs(offsetSeconds);
    return `${base}${sign}${pad(Math.floor(abs / 3600))}:${pad(Math.floor((abs % 3600) / 60))}`;
  }

  // toMiBandResponse mirrors handleListMiBandWorkouts's `enriched` shape.
  function toMiBandResponse(record) {
    return {
      id: record.id,
      activity_type: record.activity_type,
      activity_name: record.activity_name,
      start_time: formatMiBandTime(record.source_start_ms, record.tz_offset),
      end_time: formatMiBandTime(record.source_end_ms, record.tz_offset),
      duration_sec: record.duration_sec,
      distance_m: record.distance_m,
      steps: record.steps,
      calories: record.calories,
      heart_rate_avg: record.heart_rate_avg,
      spo2_avg: record.spo2_avg,
      source_start_ms: record.source_start_ms,
      source_end_ms: record.source_end_ms,
      source: record.source,
    };
  }

  // createMiBand logs one manual mi-band activity (activity_type 0, source
  // 'manual'), mirroring internal/bot/activity_commands.go: start = now, end =
  // start + durationSec. recordId is deterministic (tg-<eventId>) so a re-drain
  // overwrites rather than duplicates; the numeric id is preserved from a prior
  // active record, else minted with cross-record entropy. The mint (not a bare
  // source_start_ms) matters here because the drain clock is second-precision
  // and the tg-<eventId> recordId namespace gives no same-instant dedup — two
  // /activity messages in one wall-clock second would otherwise share a numeric
  // id and collide the per-id edit/delete path. Re-drain still converges: the
  // recordId lookup below reuses the prior row's id.
  async function createMiBand({ recordId, activityName, durationSec, distanceM } = {}) {
    const startMs = now();
    const endMs = startMs + (durationSec || 0) * 1000;
    const existing = await records.list(WORKOUT_RECORD_TYPES.MIBAND);
    const prev = recordId
      ? existing.find((r) => !r.deleted && r.recordId === recordId)
      : null;
    const id = prev ? prev.id : mintNumericId(existing, startMs);
    const record = {
      recordId: recordId || genRecordId('miband', startMs),
      clientTs: startMs,
      deleted: false,
      id,
      activity_type: 0,
      activity_name: activityName || '',
      source_start_ms: startMs,
      source_end_ms: endMs,
      duration_sec: durationSec || 0,
      distance_m: distanceM || 0,
      steps: 0,
      calories: 0,
      heart_rate_avg: 0,
      spo2_avg: 0,
      pause_ms: 0,
      tz_offset: 0,
      source: 'manual',
      user_id: CLOUD_USER_ID,
    };
    await records.put(WORKOUT_RECORD_TYPES.MIBAND, record);
    return toMiBandResponse(record);
  }

  // listMiBand ports ListMiBand: last-90-days cutoff, source_start_ms DESC,
  // default limit 100 (the handler's default; the store's own default of 50
  // is unreachable from HTTP since the handler always passes a positive
  // limit).
  async function listMiBand(limit) {
    const lim = limit && limit > 0 ? limit : 100;
    const cutoffMs = now() - 90 * 24 * 60 * 60 * 1000;
    const all = (await activeRecords(WORKOUT_RECORD_TYPES.MIBAND))
      .filter((w) => w.source_start_ms >= cutoffMs)
      .sort((a, b) => b.source_start_ms - a.source_start_ms)
      .slice(0, lim);
    return all.map(toMiBandResponse);
  }

  // providedNum ports the *int/*float64 "absent means don't touch" pattern
  // of UpdateMiBandWorkoutFields — distinct from numOrNull, which treats an
  // absent field as "clear to null"; here absent/null means "leave alone"
  // (returns undefined, never null).
  function providedNum(input, key, isInt) {
    const v = input && input[key];
    if (v === null || v === undefined) return undefined;
    const n = Number(v);
    if (Number.isNaN(n)) return undefined;
    return isInt ? Math.trunc(n) : n;
  }

  // updateMiBand ports UpdateMiBand's diff semantics (miband.go:453): builds
  // the six optional fields first and no-ops (without checking existence,
  // matching the Go early-return-before-the-query order) when none are
  // present; only once there's something to write does a missing record
  // become a not_found error (mirrors the Go rowsAffected==0 -> sql.ErrNoRows).
  async function updateMiBand(id, input) {
    const steps = providedNum(input, 'steps', true);
    const distanceM = providedNum(input, 'distance_m', false);
    const durationSec = providedNum(input, 'duration_sec', true);
    const calories = providedNum(input, 'calories', true);
    const heartRateAvg = providedNum(input, 'heart_rate_avg', true);
    const spo2Avg = providedNum(input, 'spo2_avg', true);
    if ([steps, distanceM, durationSec, calories, heartRateAvg, spo2Avg].every((v) => v === undefined)) {
      return;
    }

    const rec = await findByNumericId(records, WORKOUT_RECORD_TYPES.MIBAND, id);
    if (!rec) throw invalidRequest('Workout not found', 'not_found');

    await records.put(WORKOUT_RECORD_TYPES.MIBAND, {
      ...rec,
      steps: steps === undefined ? rec.steps : steps,
      distance_m: distanceM === undefined ? rec.distance_m : distanceM,
      duration_sec: durationSec === undefined ? rec.duration_sec : durationSec,
      calories: calories === undefined ? rec.calories : calories,
      heart_rate_avg: heartRateAvg === undefined ? rec.heart_rate_avg : heartRateAvg,
      spo2_avg: spo2Avg === undefined ? rec.spo2_avg : spo2Avg,
      clientTs: now(),
    });
  }

  // deleteMiBand ports DeleteMiBand: missing record -> not_found (mirrors
  // the handler's sql.ErrNoRows -> 404 mapping); del() is the tombstone.
  async function deleteMiBand(id) {
    const rec = await findByNumericId(records, WORKOUT_RECORD_TYPES.MIBAND, id);
    if (!rec) throw invalidRequest('Workout not found', 'not_found');
    await records.del(WORKOUT_RECORD_TYPES.MIBAND, rec.recordId);
    // An Apple Health workout restored under a fresh id keeps its -hk- slot
    // tombstoned too, so a Health rescan does not bring it back (bd med-w6gx.7).
    await deleteHealthAlias(records, WORKOUT_RECORD_TYPES.MIBAND, rec);
  }

  return {
    createGroup,
    listGroups,
    listPlans,
    updateGroup,
    deleteGroup,
    createVariant,
    listVariants,
    updateVariant,
    deleteVariant,
    createExercise,
    listExercises,
    updateExercise,
    linkExerciseLibrary,
    deleteExercise,
    createLibraryItem,
    listLibrary,
    updateLibraryItem,
    removeLibraryAlias,
    setLibraryBodyPart,
    deleteLibraryItem,
    mergeLibraryItem,
    listUniqueExercises,
    getRotationState,
    initializeRotation,
    getNext,
    createAdHocSession,
    schedulePlannedAdHocSession,
    startSession,
    snoozeSession,
    skipSession,
    snoozeScheduledSession,
    skipScheduledSession,
    preSkipSession,
    cancelPreSkipSession,
    deleteSession,
    setSessionStatus,
    setSessionLocation,
    nextVariant,
    setVariant,
    createLog,
    updateLog,
    deleteLog,
    removePlannedExercise,
    listSessions,
    getSessionDetails,
    getStats,
    listExerciseRecords,
    progressionPreview,
    listExerciseLogsByName,
    listExerciseNames,
    exerciseWeightBaseline,
    suggestExerciseTarget,
    suggestNextExercises,
    createMiBand,
    listMiBand,
    updateMiBand,
    deleteMiBand,
  };
}
