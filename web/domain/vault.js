// Runtime-agnostic full-vault export/import for cloud mode (C2e Task 5). Pure
// transforms over the cloud record set — no window/document/fetch/IndexedDB —
// so the same source can later run inside the Go server via goja (C6). The
// cloud shell wires these to window.CloudVault (web/cloud/js/cloud-boot.js):
// exportAll reads every live record and calls recordsToVault; importAll calls
// vaultToRecords then replaceAllRecords + one forced snapshot upload.
//
// The canonical format is docs/vault-format.md — the same golden fixture
// (tests/fixtures/vault-v1.json) the Go exporter/importer target. This module
// is the inverse pair recordsToVault(records) <-> vaultToRecords(vault):
// round-tripping the fixture through both is identity on `data` (the Task 5
// contract, cloud.vault-roundtrip.test.js).
//
// Record-identity conventions encoded here (see docs/cloud-mode.md record
// inventory + the web/domain/*.js modules they mirror):
//   - medication: recordId IS the numeric id (medications.js reads
//     `id: record.recordId`); intake/tzplan FK refs use that number.
//   - foodproduct: recordId is a namespaced string (`foodproduct-<int>` on
//     import, `foodproduct_<ts>_<rand>` native) so a small bot id can't collide
//     with a numeric medication recordId in the shared `records` store; export
//     recovers the numeric id the vault format needs and foodlog.product_id
//     references the namespaced recordId.
//   - restock: the bare number older apps minted (a medication's id has the same
//     form) lands as `restock-<number>`, see restockIdFromFile.
//   - workout group/variant/exercise/library/session/miband/exerciselog: a
//     separate numeric body `id` (workout.js mintNumericId); recordId is a
//     distinct string. Scheduled sessions re-mint `session-<groupId>-<date>`
//     and derive their numeric id from that recordId (workout.js
//     derivedNumericId, bd med-8j12) so every device mints the same body;
//     rotation is one-per-group `rotation-<groupId>`.
//   - intake: scheduled slots re-mint `intake-<medId>-<slotUnixSeconds>`;
//     hand logs keep the `intake-manual-...` id the file names in `record_id`
//     (absent in older files: taken_at == scheduled_at mints a new one).
//   - vitals hr/spo2 are day-batched ({day, samples:[...]}); the vault
//     flattens them to per-sample arrays and this packs/unpacks by UTC day.
//     Stress is gone (bd med-0xad.4): an older file's vitals.stress is
//     accepted and ignored, never written.
//   - weightgoal is append-only history (many rows), not a singleton — the
//     vault carries `weight.goals[]` oldest-first; only the newest is current.
//   - singletons: bpgoal, weight-unit, settings, features, activelocation,
//     taborder, foodtargets, integrations, medreminderpref, bpreminderpref,
//     weightreminderpref, reminderdeliverypref, reminderrepeatpref, gamification, apitokens,
//     tzplan-current.
//   - the active/pending tz plan stays at `tzplan-current` (what tzplan.js and
//     medintake.js look up by exact recordId); every older plan lands on a
//     `tzplanhistory-<idx>` recordId of the same `tzplan` type, ignored by
//     those readers and re-merged on export.
//   - history (bd med-wi09.9): `tztransition-<sec>-<rand>` rides in
//     tz.transitions, `medsched-<medId>-<sec>-<rand>` in medications.schedules,
//     both keeping their recordId as `id` (append-only, no singleton) and
//     exported in effective order (instant, recordId). Older files omit both
//     keys; older clients ignore them.
//   - the stock ledger (bd med-wi09.13): `stock-<medId>-<ms>-<rand>` rows ride
//     in medications.stock keeping their recordId as `id`, ordered by (at,
//     id); a seed keeps its content-addressed id. Omitted when empty.
//   - intake + workoutsession (and Apple Health bp/weight/miband/sleep -hk-) tombstones at
//     deterministic slot ids are suppression signals (bd med-jtaj): recordsToVault carries them as
//     data.tombstones and vaultToRecords re-materializes them as bodyless
//     deleted rows. All other tombstones are delete-by-absence (dropped).
//   - gamificationmilestone (goal milestones) rides in data.gamification.milestones
//     keyed by goal_set_at; import re-attaches each to the re-minted weightgoal
//     with that set_at (its episode), rebuilding the deterministic recordId.
//   - gamificationweek (weekly plans, med-8tur.4) rides in data.gamification.weeks;
//     the recordId is rebuilt from `week`, episode_id re-attached by goal_set_at.
//   - the live gamification state (med-8tur.11) rides in data.gamification too:
//     the `journal` singleton body, the `target_overrides` list (body of the
//     `gamificationtargets` singleton), and `experiments` / `modes` lists that
//     keep their recordId as `id` (keystones reference `experiment-<recordId>`).
//   - timezone_history, gamification and api_tokens have no cloud consumer, so
//     imported entries land in passthrough `tzhistory` / `gamification` /
//     `apitokens` stores purely for backup fidelity. The reminder-pref bodies
//     likewise carry the bot-only snoozed_until / dont_remind_until fields
//     verbatim so a cloud round-trip doesn't drop them.
// The `nk` push key + device/voice plumbing are NOT vault-managed (see
// VAULT_MANAGED_TYPES); importAll preserves them across the replace. The two
// secret-bearing types (integrations, apitokens) are managed only when the
// vault actually carries them — see managedTypesForImport.

import { calculateBPCategory } from './bp.js';
import { compareChain, isHealthWeight, weightTrendChain } from './weight.js';
import { healthImportRecordId, healthNumericId } from './healthsource.js';
import {
  FIRSTRUN_RECORD_TYPE, FIRSTRUN_RECORD_ID, normalizeDismissedTzList, readableZone, storedBodySettings, zoneInForce,
} from './settings.js';
import { historyRecordId, localDateParts, localWallToUtcMs, sortByEffective } from './medschedule.js';
import { mergedBoundary } from './lineage.js';
import { intakeRev, skipCorrects } from './medintake.js';
import {
  DELIVERYPREF_RECORD_TYPE, DELIVERY_CHANNELS, VERBOSITIES, REPEATPREF_RECORD_TYPE, REPEAT_KINDS,
} from './reminders.js';

export const VAULT_FORMAT = 'medtracker-vault';
export const VAULT_VERSION = 1;

// Every recordType this module reads on export / writes on import. importAll
// preserves records whose type is NOT here (nk, voiceprovisioning) so a replace
// never drops device or crypto state.
export const VAULT_MANAGED_TYPES = new Set([
  'medication', 'intake', 'restock', 'stock',
  'bp', 'bpgoal',
  'weight', 'weightgoal', 'weightunitpref',
  'foodlog', 'foodproduct', 'fooddaystatus',
  'workoutgroup', 'workoutvariant', 'workoutexercise', 'exerciselibrary',
  'workoutrotation', 'workoutsession', 'exerciselog', 'miband', 'equipment',
  'location', 'activelocation',
  'sleep', 'daystats', 'hrsample', 'spo2sample',
  'note',
  'tracker', 'trackerlog',
  'tzplan', 'tzhistory', 'tztransition', 'medsched',
  'settings', 'features', 'taborder', 'foodtargets', 'integrations', 'medreminderpref',
  'bpreminderpref', 'weightreminderpref', 'gamification', 'apitokens',
  'gamificationmilestone', 'gamificationweek',
  'gamificationjournal', 'gamificationexperiment', 'gamificationtargets', 'gamificationmode',
  'protection', DELIVERYPREF_RECORD_TYPE, REPEATPREF_RECORD_TYPE,
]);

// Settings / preference / catalog types: present on a vault that holds no user
// content (first-run wizard choices, toggles, seeded catalogs).
const NON_CONTENT_TYPES = new Set([
  'settings', 'features', 'taborder', 'foodtargets', 'integrations', 'apitokens',
  'medreminderpref', 'bpreminderpref', 'weightreminderpref', 'weightunitpref',
  // History rows (bd med-wi09.9) are bookkeeping of a medication / zone, not
  // something the user logged: they never count as content.
  'tzplan', 'tzhistory', 'tztransition', 'medsched', 'activelocation',
  'gamificationtargets', 'gamificationmode', 'protection', DELIVERYPREF_RECORD_TYPE,
  REPEATPREF_RECORD_TYPE,
]);
export const USER_CONTENT_TYPES = new Set([...VAULT_MANAGED_TYPES].filter((t) => !NON_CONTENT_TYPES.has(t)));

// True when any LIVE record is user content. Tombstones never count. Callers
// that skip a destructive confirm on `false` must fail closed on errors.
export function hasUserContent(records) {
  return records.some((r) => !r.deleted && USER_CONTENT_TYPES.has(r.recordType));
}

// How many LIVE user-content records (the "N records" of the P3 sheet and the
// move pickup's "Sync is on" toast, bd med-ta2n.7). The `gamification`
// singleton is a state container every vault round trip re-creates (its
// content lives in the gamification* types), so it is not one of the N.
export function userContentCount(records) {
  return records.filter((r) => !r.deleted && r.recordType !== 'gamification' && USER_CONTENT_TYPES.has(r.recordType)).length;
}

const ZONE_RECORD_TYPES = new Set(['tztransition', 'tzplan', 'tzhistory']);

// mergeRecords (bd med-o7zq.38): the record set a merge import lands — the
// union by recordId, receiver (`existing`) wins, i.e. putIfAbsent semantics.
// Two exceptions: a live floored placeholder (clientTs 0, CLAUDE.md rule 12)
// yields to an incoming row, as it loses every LWW merge anyway, and a dose both
// sides hold keeps the later answer (fileDoseWins, bd med-yhhj). A receiver
// tombstone holds its slot; an incoming tombstone lands only in an empty one.
// A dose of a time zone plan meets the receiver's under either of its two ids
// (alignPlanDoses). Apple Health rows also hold their canonical hk id (an older client restored
// them under a fresh id), as healthimport.js importSamples does. Rows with
// different ids are all kept, so the same item created on both sides doubles;
// a restock is also compared by its body (heldRestocks, bd med-zpkl).
// When it adds a weight row, every manual weight trend is rewalked; a vitals
// day batch both sides hold gets the file's samples unioned in, and the general
// settings record gets the fields it lacks (unionGeneralSettings).
// keepRegister (a merge into an account): the receiver's med_register stands,
// absent included, since absent means US there. The account → phone pickup does
// not ask for it: the pick follows the user (bd med-w6gx.37, Archie 86046).
// now (the merge instant) and deviceTimeZone are for doses logged in another
// zone, see mergeAcrossZones; so is guessed, the Set vaultToRecords filled for
// this file (bd med-9j4d).
export function mergeRecords(existing, rawIncoming, { keepRegister = false, now = 0, deviceTimeZone = 'UTC', guessed = new Set() } = {}) {
  // General settings this merge does not take, neither to fill a gap nor with a
  // whole row the receiver lacks: the register, if asked, and, when the receiver
  // holds a live medication, the time zone with its dismissed prompts. A filled
  // zone is a pin, which beats the account's tzfloor and would move its dose
  // times with no plan and no approval.
  const refused = new Set(keepRegister ? ['med_register'] : []);
  const heldMeds = new Set(existing.filter((r) => r.recordType === 'medication' && !r.deleted).map((r) => String(r.recordId)));
  const holdsMedication = heldMeds.size > 0;
  if (holdsMedication) {
    for (const k of ['timezone', 'dismissed_tz_suggestion', 'dismissed_tz_suggestions']) refused.add(k);
  }
  // The file's zone records come in only together with its zone (Archie 86087):
  // lineage.js reads every tztransition as a change of this vault's zone, so in
  // a vault that keeps its own they plan doses that never were. A receiver's
  // own zone (null, '' and a tombstoned row hold it too) keeps the file's out,
  // see unionGeneralSettings; so does a file that names no zone (an unpinned
  // phone; its tzfloor is never exported).
  const settingsRow = (rows) => rows.find((r) => r.recordType === 'settings' && r.recordId === 'settings');
  const mine = settingsRow(existing);
  const theirs = settingsRow(rawIncoming);
  const takesZone = !holdsMedication && !(mine && (mine.deleted || mine.timezone !== undefined))
    && !!theirs && !theirs.deleted && readableZone(theirs.timezone);
  const { rows: aligned, guessed: unsure } = alignPlanDoses(existing, renumberCollisions(existing, rawIncoming), guessed);
  const incoming = aligned
    .filter((r) => takesZone || !ZONE_RECORD_TYPES.has(r.recordType))
    .map((r) => (r.recordType === 'settings'
      ? Object.fromEntries(Object.entries(r).filter(([k]) => !refused.has(k))) : r));
  const taken = new Map();
  for (const r of existing) {
    taken.set(r.recordId, r);
    const hk = healthImportRecordId(r.recordType, r);
    if (hk && !taken.has(hk)) taken.set(hk, r);
    // A restock under an older app's bare number holds its file id too.
    const rs = r.recordType === 'restock' && restockIdFromFile(r.recordId);
    if (rs && !taken.has(rs)) taken.set(rs, r);
  }
  const held = heldRestocks(existing, incoming, taken);
  const yields = (r, inc) => r.recordId === inc.recordId && !r.deleted && !inc.deleted
    && (r.clientTs === 0 || (r.recordType === 'intake' && inc.recordType === 'intake' && fileDoseWins(r, inc)));
  const absent = incoming.filter((r) => !held.has(r) && (!taken.has(r.recordId) || yields(taken.get(r.recordId), r)))
    .map((r) => (taken.has(r.recordId) || heldMeds.has(String(r.medication_id)) ? countedHere(r, taken.get(r.recordId)) : r));
  const added = takesZone ? absent : mergeAcrossZones(existing, absent, { now, deviceTimeZone, guessed: unsure });
  const replaced = new Set(added.map((r) => r.recordId));
  const unions = unionDayBatches(existing, incoming, taken);
  const general = unionGeneralSettings(existing, incoming);
  if (general) unions.set(general.recordId, general);
  const out = [...existing.filter((r) => !replaced.has(r.recordId)).map((r) => unions.get(r.recordId) || r), ...added];
  if (!added.some((r) => r.recordType === 'weight' && !r.deleted)) return out;
  // Each side's stored weight_trend is an EMA over its own history only: walk
  // the merged manual chain once more (weight.js weightTrendChain, the order its
  // readers use). Health rows stay trend-less, as healthimport writes them.
  const chain = out.filter((r) => r.recordType === 'weight' && !r.deleted).sort(compareChain);
  const trends = new Map(weightTrendChain(chain).map((t, i) => [chain[i], t]));
  return out.map((r) => (trends.has(r) && !isHealthWeight(r) ? { ...r, weight_trend: trends.get(r) } : r));
}

// A restock's id in the store, from the file's `record_id` or from a store's own
// id: `restock-<number>`, so it can never be a medication's bare number. null =
// not an id any app writes. The optional tail is push()'s, for an id twice in
// one file.
function restockIdFromFile(id) {
  if (Number.isSafeInteger(id) && id > 0) return `restock-${id}`;
  return typeof id === 'string' && /^restock-\d+(-\d+)?$/.test(id) ? id : null;
}

// Its id is the one it was entered with: the app made it from the same clock
// reading as restocked_at. An import made its ids from the import's clock.
function hasOwnRestockId(r) {
  const n = Number(/^(?:restock-)?(\d+)$/.exec(String(r.recordId))?.[1]);
  return Math.floor(n / 1000) === Date.parse(r.restocked_at);
}

// The file's restocks the receiver holds under another id (bd med-zpkl): an
// older app's file names no id, and an older app's Merge gave the row a new one.
// The whole body must be equal, restocked_at included (the clock at entry: to the
// millisecond in the app, whole seconds in the old bot), and one receiver row
// stands for one of the file's. Two rows that
// both have the id they were entered with are two entries, however equal.
function heldRestocks(existing, incoming, taken) {
  const body = (r) => JSON.stringify(Object.entries(stripMeta(r, ['record_id'])).sort(([a], [b]) => (a < b ? -1 : 1)));
  const restocks = incoming.filter((r) => r.recordType === 'restock');
  const matched = new Set(restocks.map((r) => taken.get(r.recordId)));
  const free = existing.filter((r) => r.recordType === 'restock' && !r.deleted && !matched.has(r))
    .map((r) => ({ body: body(r), own: hasOwnRestockId(r) }));
  const held = new Set();
  // Own ids first: they match a copy only, so a copy must not use it up.
  for (const r of sortBy(restocks.filter((x) => !taken.has(x.recordId)), (x) => (hasOwnRestockId(x) ? 0 : 1))) {
    const b = body(r);
    const fits = (own) => free.findIndex((f) => f.body === b && f.own === own);
    const at = hasOwnRestockId(r) || fits(true) < 0 ? fits(false) : fits(true);
    if (at < 0) continue;
    free.splice(at, 1);
    held.add(r);
  }
  return held;
}

// A dose of a time zone plan has two ids (bd med-i81p): the slot id where the app
// stored it, and that id + `-tz_step` where an import did. The file's row takes
// the form under which the receiver holds the plan dose live, so it meets that
// row below; when either side holds both forms, each pairs by its own id.
// A slot id that the receiver holds for something else, a schedule row (another
// dose) or a deleted one, does not take the file's plan dose: it gets the
// suffixed id an import always gave it, numbered as push() does if that is used.
// `guessed` follows a changed id.
function alignPlanDoses(existing, incoming, guessed) {
  const isPlan = (r) => !!r && r.recordType === 'intake' && !r.deleted && r.source === 'tz_step';
  if (!incoming.some(isPlan)) return { rows: incoming, guessed };
  const mine = new Map(existing.map((r) => [r.recordId, r]));
  const inFile = new Set(incoming.filter((r) => !r.deleted).map((r) => r.recordId));
  const unsure = new Set(guessed);
  const alignedId = (r) => {
    const slot = `intake-${r.medication_id}-${Math.floor(Date.parse(r.scheduled_at) / 1000)}`;
    const suffixed = `${slot}-tz_step`;
    if ((r.recordId !== slot && r.recordId !== suffixed) || isPlan(mine.get(r.recordId))) return r.recordId;
    const other = r.recordId === slot ? suffixed : slot;
    if (isPlan(mine.get(other)) && !inFile.has(other)) return other;
    if (r.recordId === suffixed || !mine.has(slot)) return r.recordId;
    let free = suffixed;
    for (let n = 2; inFile.has(free); n += 1) free = `${suffixed}-${n}`;
    return free;
  };
  const rows = incoming.map((r) => {
    const recordId = isPlan(r) ? alignedId(r) : r.recordId;
    if (recordId === r.recordId) return r;
    inFile.add(recordId);
    if (unsure.has(r.recordId)) unsure.add(recordId);
    return { ...r, recordId };
  });
  return { rows, guessed: unsure };
}

// Two live rows of one dose (bd med-yhhj): true when the file's replaces the
// receiver's. A dose somebody answered beats one nobody did (planned, snoozed);
// taken beats skipped (Skip is offered on an open dose only, so that side did not
// know of the take) unless the skip corrects that take; of two other answers the
// later one; if the order can't be told, a taken one. Not medintake.js
// mergeIntake: it compares rev first, and two stores that went their own ways
// counted their actions separately.
function fileDoseWins(mine, theirs) {
  if (!answered(theirs)) return false;
  if (!answered(mine)) return true;
  const [here, there] = [answeredAtMs(mine), answeredAtMs(theirs)];
  if (mine.status === 'TAKEN' && theirs.status === 'SKIPPED') return skipCorrects(theirs, mine, here);
  if (mine.status === 'SKIPPED' && theirs.status === 'TAKEN') return !skipCorrects(mine, theirs, there);
  if (here !== there) return there > here;
  return theirs.status === 'TAKEN' && mine.status !== 'TAKEN';
}

// Somebody took, skipped or undid it. An undo that a Merge brought in has rev 0
// (countedHere) and still its action time.
function answered(row) {
  return intakeRev(row) > 0 || !!row.acted_at;
}

// When a dose got its answer. A reminder's Take is stamped with the time the app
// applied it, so its taken_at, the tap, counts if earlier. A row from before
// October 2026 or of the old bot has no action time: a take counts from its
// taken_at, anything else as earlier than any other.
function answeredAtMs(row) {
  const acted = Date.parse(row.acted_at);
  const tap = row.status === 'TAKEN' && (!row.acted_at || (row.via !== 'app' && row.via !== 'mcp')) ? Date.parse(row.taken_at) : NaN;
  if (!Number.isFinite(acted)) return Number.isFinite(tap) ? tap : -Infinity;
  return tap < acted ? tap : acted;
}

// An answered dose from the file, of a medicine the receiver has, counts as one
// action on top of the receiver's own row (`mine`; none for a planned dose nobody
// touched): rev counts actions inside one store. With the file's rev, an old
// action in it would beat a newer one of the account's other device. An undone
// dose counts as none where nobody here acted: it was open and stays open, so it
// must not beat a Take on the other device.
function countedHere(row, mine) {
  if (row.recordType !== 'intake' || row.deleted || !answered(row)) return row;
  const seen = mine ? intakeRev(mine) : 0;
  const open = row.status === 'UNTAKEN' || row.status === 'PENDING';
  const rev = seen === 0 && open ? 0 : seen + 1;
  return intakeRev(row) === rev ? row : { ...row, rev };
}

// The rows a Merge adds to a vault that keeps its own zone, when they hold doses
// logged in another one (bd med-1kro). Past doses are regenerated in this
// vault's zone, so such a dose covers no slot and its day would show it as due
// again; and with no tztransition its `tz` stamp would name the zone of that
// day for every medicine (lineage.js evidenceTransitions). So:
//   - the stamp moves to `merged_tz`, which names no zone for a day; a later
//     Merge reads it as the dose's zone;
//   - each of its medicines gets one medsched row (`merged: true`, schedule
//     unchanged) whose boundary cancels the slots of this vault those doses
//     settle (lineage.js mergedBoundary); nothing to cancel → no row;
//   - a medicine the Merge itself adds regenerates from local midnight of the
//     merge day only (`regen_floor`): its unlogged days before that are unknown.
//     The earlier of the two local dates, so tonight's dose stays when only this
//     vault is past midnight.
// A `merged` row of the file goes with the medicine it came for: its slots and
// floor are the file's, so a medicine this vault holds does not take it.
// A `guessed` dose (no record_id in the file, so maybe a hand log read as a
// planned dose) settles no slot still ahead of the merge (bd med-9j4d); a row
// with a floor is written even when that leaves nothing to cancel.
// No dose from another zone → the rows come back as they are.
function mergeAcrossZones(existing, incoming, { now, deviceTimeZone, guessed }) {
  const medIn = (rows, id) => rows.find((r) => r.recordType === 'medication' && !r.deleted && String(r.recordId) === String(id));
  const added = incoming.filter((r) => !(r.recordType === 'medsched' && r.merged && medIn(existing, r.medication_id)));
  const only = (recordType, recordId) => existing.find((r) => r.recordType === recordType && r.recordId === recordId && !r.deleted) || null;
  const timeZone = zoneInForce(only('settings', 'settings'), only('tzfloor', 'tzfloor'), deviceTimeZone);
  const isDose = (r) => r.recordType === 'intake' && !r.deleted && !String(r.recordId).startsWith('intake-manual-');
  const zoneOf = (r) => r.tz || r.merged_tz;
  const foreign = (r) => isDose(r) && !!zoneOf(r) && zoneOf(r) !== timeZone;
  if (!added.some(foreign)) return added;
  const out = added.map((r) => {
    if (!foreign(r) || !r.tz) return r;
    const { tz, ...rest } = r;
    return { ...rest, merged_tz: tz };
  });
  const landing = new Set(added.map((r) => r.recordId));
  const cut = only('ledgercut', 'ledgercut');
  const cutMs = cut ? Date.parse(cut.at) : NaN;
  const vault = {
    scheds: [...existing, ...added].filter((r) => r.recordType === 'medsched'),
    transitions: existing.filter((r) => r.recordType === 'tztransition'),
    // Without the receiver's rows an incoming one replaces.
    intakes: [...existing.filter((r) => !landing.has(r.recordId)), ...out].filter((r) => r.recordType === 'intake'),
    tzPlan: only('tzplan', 'tzplan-current'),
    timeZone,
    cutMs: Number.isFinite(cutMs) ? cutMs : null,
    nowMs: now,
  };
  const today = (tz) => {
    const { year, month, day } = localDateParts(now, tz);
    return Date.UTC(year, month - 1, day);
  };
  for (const id of new Set(added.filter(foreign).map((r) => String(r.medication_id)))) {
    const mine = medIn(existing, id);
    const med = mine || medIn(added, id);
    // Logged or undone; a stored PENDING row off this vault's slots is hidden
    // anyway. A zone this engine's Intl does not know names no slot.
    const doses = added
      .filter((r) => isDose(r) && String(r.medication_id) === id && ['TAKEN', 'SKIPPED', 'UNTAKEN'].includes(r.status))
      .map((r) => ({ ms: Date.parse(r.scheduled_at), tz: zoneOf(r), foreign: foreign(r), guessed: guessed.has(r.recordId) }))
      .filter((d) => Number.isFinite(d.ms) && readableZone(d.tz))
      .sort((a, b) => a.ms - b.ms);
    if (!med || doses.length === 0) continue;
    const row = {
      recordType: 'medsched',
      recordId: historyRecordId(`medsched-${med.recordId}`, now, 'merge'),
      clientTs: now,
      deleted: false,
      medication_id: med.recordId,
      schedule: med.schedule || '',
      tz_shift_policy: med.tz_shift_policy || 'flexible',
      from: new Date(now).toISOString(),
      merged: true,
    };
    if (!mine) {
      const date = Math.min(today(timeZone), today(doses[doses.length - 1].tz));
      row.regen_floor = new Date(localWallToUtcMs(date, timeZone)).toISOString();
    }
    const entry = mergedBoundary({ med, doses, row, vault });
    if (entry) out.push({ ...row, boundary: [entry] });
    // Only slots still ahead, which guessed doses leave alone: the floor is due all the same.
    else if (row.regen_floor && mergedBoundary({ med, doses: doses.map((d) => ({ ...d, guessed: false })), row, vault })) out.push(row);
  }
  return out;
}

// Day-batched vitals ({day, samples}, recordId '<type>-<day>', overflow parts
// '<type>-<day>#<k>', vitals.js importDayBatched) hold many readings in one row:
// when both sides hold a live row for a day, the receiver's row gains the
// file's samples at instants it has in none of that day's parts (receiver wins
// a shared instant), sorted as the writer sorts them. Returns receiver
// recordId -> unioned row.
// ponytail: the unioned base row is not re-split at vitals.js
// MAX_SAMPLES_PER_RECORD; it lands via the snapshot, and the next
// importDayBatched of that day re-partitions it.
const DAY_BATCH_TYPES = new Set(['hrsample', 'spo2sample']);

function unionDayBatches(existing, incoming, taken) {
  const unions = new Map();
  if (!incoming.some((r) => DAY_BATCH_TYPES.has(r.recordType))) return unions;
  const have = new Map(); // base recordId -> sample instants across its parts
  for (const r of existing) {
    if (!DAY_BATCH_TYPES.has(r.recordType) || r.deleted || !Array.isArray(r.samples)) continue;
    const base = String(r.recordId).split('#')[0];
    if (!have.has(base)) have.set(base, new Set());
    for (const s of r.samples) have.get(base).add(Date.parse(s.date_time));
  }
  for (const inc of incoming) {
    if (!DAY_BATCH_TYPES.has(inc.recordType) || inc.deleted || !Array.isArray(inc.samples)) continue;
    const mine = taken.get(inc.recordId);
    if (!mine || mine.recordId !== inc.recordId || mine.deleted || !Array.isArray(mine.samples)) continue;
    const known = have.get(inc.recordId);
    const extra = inc.samples.filter((smp) => !known.has(Date.parse(smp.date_time)));
    if (extra.length === 0) continue;
    for (const smp of extra) known.add(Date.parse(smp.date_time));
    const prev = unions.get(inc.recordId) || mine;
    unions.set(inc.recordId, { ...prev, samples: sortBy([...prev.samples, ...extra.map((smp) => ({ ...smp }))], (smp) => smp.date_time) });
  }
  return unions;
}

// The general settings singleton, live on both sides: the receiver's fields win
// (one held as null counts), the file fills the ones it lacks, and the row keeps
// the receiver's clientTs, as a day batch union does. Without this a record that
// holds one field (first run's 'eu') would drop the file's time zone and height.
// The caller already dropped the fields this merge does not take (bd
// med-w6gx.37). Returns null when nothing is added.
function unionGeneralSettings(existing, incoming) {
  const live = (r) => r.recordType === 'settings' && r.recordId === 'settings' && !r.deleted;
  const mine = existing.find(live);
  const theirs = incoming.find(live);
  if (!mine || !theirs) return null;
  const extra = Object.entries(theirs).filter(([k, v]) => v !== undefined && mine[k] === undefined);
  return extra.length ? { ...mine, ...Object.fromEntries(extra) } : null;
}

// Ids the vault does not carry, so vaultToRecords numbers them 1..n per file
// (a native foodproduct exports as a synthetic 1..n): the same id in two
// separate histories is two different things. An incoming one that meets a
// receiver row with another body (or a tombstone) moves to the next free
// number, and the file's food logs follow their product. An equal body is the
// same row: it keeps its id and the receiver's copy wins.
const RENUMBERED_ID = /^(foodproduct|tzhistory|tzplanhistory)-(\d+)$/;

function sameBody(a, b) {
  if (!!a.deleted !== !!b.deleted) return false;
  const ka = Object.keys(a).filter((k) => !META_FIELDS.has(k));
  const kb = Object.keys(b).filter((k) => !META_FIELDS.has(k));
  return ka.length === kb.length && ka.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

function renumberCollisions(existing, incoming) {
  const mine = new Map(existing.map((r) => [r.recordId, r]));
  const top = {};
  for (const r of [...existing, ...incoming]) {
    const m = RENUMBERED_ID.exec(String(r.recordId));
    if (m) top[m[1]] = Math.max(top[m[1]] || 0, Number(m[2]));
  }
  const moved = new Map();
  const out = incoming.map((r) => {
    const m = RENUMBERED_ID.exec(String(r.recordId));
    const here = m && mine.get(r.recordId);
    if (!here || sameBody(here, r)) return r;
    const recordId = `${m[1]}-${top[m[1]] += 1}`;
    moved.set(r.recordId, recordId);
    return { ...r, recordId };
  });
  if (moved.size === 0) return out;
  return out.map((r) => (r.recordType === 'foodlog' && moved.has(r.product_id) ? { ...r, product_id: moved.get(r.product_id) } : r));
}

// Record types whose rows are lazily materialized into deterministic recordIds
// (intake-<medId>-<slot>, session-<groupId>-<date>) via putIfAbsent: for these,
// a tombstone is a suppression signal ("deliberately deleted, do not
// re-materialize"), not just the absence of a row — so the vault must carry it.
// Every other type is delete-by-absence: a missing row stays missing after a
// replace-only import, and its tombstones are correctly dropped on export.
// Apple Health imports (bp-hk-<uuid>, weight-hk-<uuid>, miband-hk-<uuid>, sleep-hk-<day>,
// healthimport.js) are slots of the same kind: a deleted one must stay deleted
// across a restore and a full Health rescan. Older clients skip these tombstone
// types on import. Ordinary `sleep-<start>` rows stay delete-by-absence.
export const TOMBSTONED_SLOT_TYPES = new Set(['intake', 'workoutsession', 'bp', 'weight', 'miband', 'sleep']);

// Derived-slot id shapes, mirroring the canonical builders — medintake.js
// slotId(medId, scheduledAtMs), workout.js sessionRecordId(groupId, date) and
// healthsource.js healthRecordId(kind, uuid) (lowercased UUID — change both
// together); the session shape is identical to the tombstone probe in reminders.js.
// Only tombstones at these ids suppress re-materialization. Manually-keyed
// rows (`intake-manual-…`, `session-adhoc-…`) and suffixed import ids
// (`intake-<m>-<s>-tz_step`, which nothing looks up) delete-by-absence, so
// their tombstones are never carried.
const SLOT_ID_SHAPE = {
  intake: /^intake-\d+-\d+$/,
  workoutsession: /^session-\d+-\d{4}-\d{2}-\d{2}$/,
  bp: /^bp-hk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  miband: /^miband-hk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  weight: /^weight-hk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  sleep: /^sleep-hk-\d{4}-\d{2}-\d{2}$/,
};

function isSlotTombstone(recordType, recordId) {
  const shape = SLOT_ID_SHAPE[recordType];
  return !!shape && typeof recordId === 'string' && shape.test(recordId);
}

// The tz-plan statuses bot mode treats as the single live plan
// (tz.GetLatestActiveOrPendingTransitionPlan). NOTIFIED is a real persistent
// state the scheduler writes and can sit in for up to 48h before auto-approve,
// so it must map back to the `tzplan-current` recordId that tzplan.js and
// medintake.js look up by exact id.
const ACTIVE_PLAN_STATUSES = new Set(['PENDING_APPROVAL', 'NOTIFIED', 'APPROVED']);

// managedTypesForImport narrows VAULT_MANAGED_TYPES for one vault file: the two
// secret-bearing blocks (settings.integrations, api_tokens) import with
// asymmetric semantics — absent means "the export was taken with
// include_secrets=0, leave the destination's values alone", so their record
// types must NOT be wiped by the replace. Mirrors importAPITokens /
// importSettings in internal/server/vault_import.go.
export function managedTypesForImport(vault) {
  const types = new Set(VAULT_MANAGED_TYPES);
  const data = (vault && vault.data) || {};
  if (!(data.settings && data.settings.integrations)) types.delete('integrations');
  if (!data.api_tokens) types.delete('apitokens');
  // A file without the W4 protection block (any backup older than bd
  // med-ta2n.4) leaves this device's backup/dismissal state alone — and so
  // does an empty one (an older client exporting a kitNudge-only record,
  // bd med-ta2n.15): it carries nothing to restore.
  if (!protectionBlockHasW4(data.protection)) types.delete('protection');
  // A file without a valid reminder_delivery (any backup older than
  // med-5vy0.4, or one whose source held only the Detailed floor) leaves this
  // device's delivery pref alone.
  if (!deliveryPrefFromVault(data.settings)) types.delete(DELIVERYPREF_RECORD_TYPE);
  // A file without a reminder_repeat object (any backup older than
  // med-inf4.2) leaves this device's repeat pref alone (med-inf4.12).
  if (!hasRepeatPrefBlock(data.settings)) types.delete(REPEATPREF_RECORD_TYPE);
  return types;
}

function hasRepeatPrefBlock(settings) {
  return !!(settings && settings.reminder_repeat && typeof settings.reminder_repeat === 'object');
}

// settings.reminder_delivery -> the record body, or null when absent or not
// a valid {delivery, verbosity} pair (ignored, never fatal). 'telegram'
// lands as 'both': the target may have no linked chat, and Telegram-only
// would then silently stop every reminder (no web push, relay drops them).
function deliveryPrefFromVault(settings) {
  const p = settings && settings.reminder_delivery;
  if (!p || !DELIVERY_CHANNELS.includes(p.delivery) || !VERBOSITIES.includes(p.verbosity)) return null;
  return { delivery: p.delivery === 'telegram' ? 'both' : p.delivery, verbosity: p.verbosity };
}

// The repeat pref's kinds whose value is a string; anything else is dropped.
function repeatPrefBody(src) {
  return Object.fromEntries(REPEAT_KINDS.filter((k) => typeof src[k] === 'string').map((k) => [k, src[k]]));
}

// A protection block with a backup stamp or a dismissal; anything else
// (absent, null/[] — what an older client exports for a kitNudge-only
// record) is treated as absent on import.
function protectionBlockHasW4(p) {
  if (!p || typeof p !== 'object') return false;
  const ok = (s) => typeof s === 'string' && Number.isFinite(Date.parse(s));
  return ok(p.last_backup_at) || (Array.isArray(p.nudge_dismissed_at) && p.nudge_dismissed_at.some(ok));
}

const META_FIELDS = new Set(['recordType', 'recordId', 'clientTs', 'deleted']);

// stripMeta returns the record body (everything except the sync bookkeeping
// fields). Optionally drops extra derived/minted fields not part of the vault.
function stripMeta(rec, drop = []) {
  const dropSet = new Set(drop);
  const out = {};
  for (const k of Object.keys(rec)) {
    if (META_FIELDS.has(k) || dropSet.has(k)) continue;
    out[k] = rec[k];
  }
  return out;
}

// A row whose recordId the import cannot rebuild from its body carries it as
// `record_id` (bd med-9j4d). Written last: an older app that imported such a
// file stores the field in the body, and the store's own id must win. The
// import reads it on intakes and restocks; the other kinds carry it for med-zpkl.
function withRecordId(rec, drop) {
  return { ...stripMeta(rec, drop), record_id: rec.recordId };
}

// toRFC3339 renders a ms epoch as second-precision UTC (dropping the .000 the
// bare toISOString() appends) so a tz-plan step round-trips byte-identical to
// the "2026-07-10T07:00:00Z" wire form. The tz-plan body stores ms (what
// planDosesWithTzPlan reads); the vault wants the string.
function toRFC3339(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// utcDay renders the UTC calendar day of an RFC3339 timestamp — the day-batch
// key for vitals samples (a fixed grid regardless of tz_offset, matching the
// fixture's 07-07/07-08 boundary split of Z-form sample times).
function utcDay(dateTime) {
  return new Date(Date.parse(dateTime)).toISOString().slice(0, 10);
}

function sortBy(arr, keyFn) {
  return [...arr].sort((a, b) => {
    const ka = keyFn(a);
    const kb = keyFn(b);
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return 0;
  });
}

// ---------------------------------------------------------------------------
// Export: records -> vault
// ---------------------------------------------------------------------------

export function recordsToVault(records, { now, includeSecrets = true, backupAt } = {}) {
  const byType = new Map();
  const tombstones = [];
  for (const rec of records) {
    if (rec.deleted) {
      // Only exact derived-slot shapes survive the round-trip (bd med-jtaj):
      // manual/ad-hoc rows are randomly keyed and delete-by-absence, so their
      // tombstones stay dropped with every other non-slot type.
      if (isSlotTombstone(rec.recordType, rec.recordId)) {
        tombstones.push({ recordType: rec.recordType, recordId: rec.recordId });
      }
      continue;
    }
    const list = byType.get(rec.recordType);
    if (list) list.push(rec);
    else byType.set(rec.recordType, [rec]);
  }
  const pick = (type) => byType.get(type) || [];
  const singleton = (type, recordId) => pick(type).find((r) => r.recordId === recordId) || null;

  // --- medications ---
  const medications = {
    items: sortBy(pick('medication'), (r) => Number(r.recordId))
      .map((r) => ({ id: r.recordId, ...stripMeta(r) })),
    intakes: sortBy(pick('intake'), (r) => `${r.scheduled_at}-${r.medication_id}`)
      .map((r) => withRecordId(r)),
    restocks: sortBy(pick('restock'), (r) => r.restocked_at)
      .map((r) => withRecordId(r)),
  };
  // Schedule history (bd med-wi09.9), effective order. Omitted when empty so a
  // history-free store exports byte-identical to an older client.
  const medscheds = sortByEffective(pick('medsched'), 'from');
  if (medscheds.length > 0) medications.schedules = medscheds.map((r) => ({ id: r.recordId, ...stripMeta(r) }));
  // Stock ledger (bd med-wi09.13), (at, id) order; omitted when empty.
  const stock = sortByEffective(pick('stock'), 'at');
  if (stock.length > 0) medications.stock = stock.map((r) => ({ id: r.recordId, ...stripMeta(r) }));

  // --- bp ---
  const bpGoal = singleton('bpgoal', 'bpgoal');
  const bp = {
    readings: sortBy(pick('bp'), (r) => r.measured_at)
      .map((r) => withRecordId(r, ['category'])),
    goal: bpGoal ? stripMeta(bpGoal) : null,
  };

  // --- weight ---
  const unitRec = singleton('weightunitpref', 'weight-unit');
  const weight = {
    logs: sortBy(pick('weight'), (r) => r.measured_at)
      .map((r) => withRecordId(r, ['weight_trend'])),
    // Append-only goal history, oldest first — not just the current goal.
    goals: sortBy(pick('weightgoal'), (r) => r.set_at).map((r) => withRecordId(r)),
    unit_pref: unitRec ? (unitRec.unit === 'lb' ? 'lb' : 'kg') : null,
  };

  // --- food ---
  // foodproduct recordIds are namespaced strings, so recover the plain number
  // the vault format (and bot mode's int64 id/product_id columns) require: parse
  // the `foodproduct-<int>` form, else assign a fresh id past the highest parsed
  // one (legacy native `foodproduct_<ts>_<rand>` products). foodlog.product_id is
  // remapped through the same map so references stay intact.
  const productList = pick('foodproduct');
  const productNumericId = new Map();
  let synthProductId = productList.reduce((m, r) => {
    const parsed = /^foodproduct-(\d+)$/.exec(String(r.recordId));
    return parsed ? Math.max(m, Number(parsed[1])) : m;
  }, 0);
  for (const r of productList) {
    const parsed = /^foodproduct-(\d+)$/.exec(String(r.recordId));
    productNumericId.set(r.recordId, parsed ? Number(parsed[1]) : (synthProductId += 1));
  }
  const productsByRecordId = new Map(productList.map((r) => [r.recordId, r]));
  const food = {
    logs: sortBy(pick('foodlog'), (r) => r.eaten_at).map((r) => {
      const body = stripMeta(r);
      const product = body.product_id != null ? productsByRecordId.get(body.product_id) : null;
      const out = {
        eaten_at: body.eaten_at,
        weight: body.weight,
        carbs: body.carbs,
        protein: body.protein,
        fat: body.fat,
        calories: body.calories,
        is_meal: !!(product && product.is_meal),
      };
      if (body.name) out.name = body.name;
      if (body.product_id != null) {
        const mapped = productNumericId.get(body.product_id);
        if (mapped != null) out.product_id = mapped;
      }
      out.record_id = r.recordId;
      return out;
    }),
    products: sortBy(productList, (r) => productNumericId.get(r.recordId))
      .map((r) => ({ id: productNumericId.get(r.recordId), ...stripMeta(r) })),
  };
  // Cloud-only (med-0sgs): flagged days only; an unflagged row is
  // delete-by-absence. Omitted when empty so older exports stay byte-identical.
  const incompleteDays = pick('fooddaystatus').filter((r) => r.incomplete === true).map((r) => r.date).sort();
  if (incompleteDays.length > 0) food.incomplete_days = incompleteDays;

  // --- workouts ---
  const workoutFK = (type, keyFn) => sortBy(pick(type), keyFn).map((r) => stripMeta(r));
  const workouts = {
    groups: workoutFK('workoutgroup', (r) => r.id),
    variants: workoutFK('workoutvariant', (r) => r.id),
    exercises: workoutFK('workoutexercise', (r) => r.id),
    library: workoutFK('exerciselibrary', (r) => r.id),
    rotations: sortBy(pick('workoutrotation'), (r) => r.group_id).map((r) => stripMeta(r)),
    sessions: workoutFK('workoutsession', (r) => r.id),
    exercise_logs: sortBy(pick('exerciselog'), (r) => `${r.session_id}-${r.logged_at}`)
      .map((r) => withRecordId(r, ['id'])),
    miband: sortBy(pick('miband'), (r) => r.source_start_ms)
      .map((r) => stripMeta(r, ['id'])),
    equipment: workoutFK('equipment', (r) => r.id),
    // med-8j5w.1: gyms. equipment.location_id / session.location_id ride their
    // bodies verbatim — dangling FKs included (legit after a gym delete).
    locations: workoutFK('location', (r) => r.id),
  };
  // The active-gym singleton: key present only when the record exists (its
  // location_id may be null); absent on import clears it on replace.
  const activeLocationRec = singleton('activelocation', 'activelocation');
  if (activeLocationRec) workouts.active_location_id = activeLocationRec.location_id ?? null;

  // --- vitals ---
  const unpackSamples = (type) => {
    const out = [];
    for (const rec of pick(type)) {
      if (!Array.isArray(rec.samples)) continue;
      for (const s of rec.samples) out.push(s);
    }
    return sortBy(out, (s) => s.date_time);
  };
  const vitals = {
    sleep: sortBy(pick('sleep'), (r) => r.start_time).map((r) => stripMeta(r)),
    day_stats: sortBy(pick('daystats'), (r) => r.day).map((r) => stripMeta(r)),
    heart: unpackSamples('hrsample'),
    spo2: unpackSamples('spo2sample'),
  };

  // --- diary ---
  const diary = {
    notes: sortBy(pick('note'), (r) => r.created_at).map((r) => withRecordId(r)),
  };

  // --- tz (current plan + tzplanhistory-* merged back into one oldest-first list) ---
  const general = singleton('settings', 'settings');
  const tz = {
    current: general ? (general.timezone || null) : null,
    history: sortBy(pick('tzhistory'), (r) => r.changed_at).map((r) => stripMeta(r)),
    transition_plans: sortBy(pick('tzplan'), (r) => r.created_at).map(planToVault),
  };
  // Zone-change history (bd med-wi09.9), effective order; omitted when empty.
  const transitions = sortByEffective(pick('tztransition'), 'switch_at');
  if (transitions.length > 0) {
    tz.transitions = transitions.map((r) => ({ id: r.recordId, ...stripMeta(r), steps: stepsToVault(r.steps) }));
  }

  // --- settings ---
  const featuresRec = singleton('features', 'features');
  const taborderRec = singleton('taborder', 'taborder');
  const foodtargetsRec = singleton('foodtargets', 'foodtargets');
  const integrationsRec = singleton('integrations', 'integrations');
  const medreminderRec = singleton('medreminderpref', 'medreminderpref');
  const settings = {
    timezone: general ? (general.timezone || '') : '',
    dismissed_tz_suggestion: general ? (general.dismissed_tz_suggestion || '') : '',
    features: featuresRec ? { ...featuresRec.flags } : {},
    tab_order: taborderRec ? taborderRec.order : null,
    food_targets: foodtargetsRec
      ? {
        calories: foodtargetsRec.calories,
        carbs: foodtargetsRec.carbs,
        protein: foodtargetsRec.protein,
        fat: foodtargetsRec.fat,
      }
      : null,
    // Present-but-empty (not null) when there are no keys: `absent` is the only
    // value meaning "leave the destination alone". Mirrors bot mode, which
    // always emits the block under include_secrets=1.
    integrations: integrationsRec ? stripMeta(integrationsRec) : {},
    med_reminder_pref: medreminderRec ? { enabled: !!medreminderRec.enabled } : null,
  };
  const bpReminderRec = singleton('bpreminderpref', 'bpreminderpref');
  const weightReminderRec = singleton('weightreminderpref', 'weightreminderpref');
  // bd med-wi09.26: absent when empty, so older files and exports stay byte-identical.
  const dismissedTzs = normalizeDismissedTzList(general && general.dismissed_tz_suggestions);
  if (dismissedTzs.length) settings.dismissed_tz_suggestions = dismissedTzs;
  // Body settings (epic med-a6fb: height_cm, height_unit, show_bmi): carried
  // when present, omitted when absent, never null.
  Object.assign(settings, storedBodySettings(general, { vault: true }));
  if (bpReminderRec) settings.bp_reminder = reminderToVault(bpReminderRec);
  if (weightReminderRec) settings.weight_reminder = reminderToVault(weightReminderRec);
  // Reminder delivery pref (med-5vy0.4): only a stored verbosity (a choice or
  // the generic default) is carried. The Detailed floor (lockscreen_default,
  // verbosity absent) is derived and recomputed on the target, so it exports
  // nothing, as does an absent record.
  const deliveryRec = singleton(DELIVERYPREF_RECORD_TYPE, DELIVERYPREF_RECORD_TYPE);
  if (deliveryRec && VERBOSITIES.includes(deliveryRec.verbosity)) {
    settings.reminder_delivery = {
      delivery: DELIVERY_CHANNELS.includes(deliveryRec.delivery) ? deliveryRec.delivery : 'webpush',
      verbosity: deliveryRec.verbosity,
    };
  }
  // Repeat pref (med-inf4.2): the four kinds' stored strings, verbatim (a
  // value a newer client stored rides along; readers map it to 'default').
  // Absent when there is no record, so older exports stay byte-identical.
  const repeatRec = singleton(REPEATPREF_RECORD_TYPE, REPEATPREF_RECORD_TYPE);
  if (repeatRec) settings.reminder_repeat = repeatPrefBody(repeatRec);
  // include_secrets=0: omit the block entirely (absent, not `null`/`{}` — only
  // absent means "leave the destination's provider keys alone" on import).
  if (!includeSecrets) delete settings.integrations;

  // --- gamification / api_tokens (passthrough; no cloud reader — except the
  // milestones below, read by the Goal Line) ---
  const gamRec = singleton('gamification', 'gamification');
  const gamification = {
    targets: (gamRec && gamRec.targets) || [],
    ledger: (gamRec && gamRec.ledger) || [],
    state: (gamRec && gamRec.state) || null,
  };
  // Goal milestones (med-8tur.5): keyed to their goal by goal_set_at, not by the
  // weightgoal recordId — import re-mints goal ids. Omitted when empty so a
  // milestone-free store exports byte-identical to a pre-milestone client.
  // One row per natural key (goal_set_at, ordinal): a twin left by an old
  // client's import collapses, the acknowledged copy winning.
  const msByKey = new Map();
  for (const m of pick('gamificationmilestone')) {
    const key = `${m.goal_set_at}|${m.ordinal}`;
    if (!msByKey.has(key) || (m.acknowledged && !msByKey.get(key).acknowledged)) msByKey.set(key, m);
  }
  const milestones = [...msByKey.values()];
  if (milestones.length > 0) {
    gamification.milestones = sortBy(milestones, (r) => `${r.goal_set_at}|${String(r.ordinal).padStart(6, '0')}`)
      .map((r) => stripMeta(r, ['episode_id']));
  }
  // Weekly plans (med-8tur.4): user choices, one per ISO week. Same goal_set_at
  // keying as milestones; omitted when empty (byte-identical older exports).
  const weeks = pick('gamificationweek');
  if (weeks.length > 0) {
    gamification.weeks = sortBy(weeks, (r) => String(r.week)).map((r) => stripMeta(r, ['episode_id']));
  }
  // Live gamification state (med-8tur.11): chapter/seen/traits/keystones, band
  // overrides, trials, recovery flags. Each key omitted when empty, like weeks.
  const journalRec = singleton('gamificationjournal', 'journal');
  if (journalRec) gamification.journal = stripMeta(journalRec);
  const targetsRec = singleton('gamificationtargets', 'targets');
  if (targetsRec && Array.isArray(targetsRec.targets) && targetsRec.targets.length > 0) {
    gamification.target_overrides = sortBy(targetsRec.targets, (t) => String(t.metric_key));
  }
  for (const [key, type] of [['experiments', 'gamificationexperiment'], ['modes', 'gamificationmode']]) {
    const rows = pick(type);
    if (rows.length > 0) {
      gamification[key] = sortBy(rows, (r) => String(r.recordId)).map((r) => ({ id: r.recordId, ...stripMeta(r) }));
    }
  }
  const tokensRec = singleton('apitokens', 'apitokens');

  const data = {
    medications, bp, weight, food, workouts, vitals, diary, tz, settings, gamification,
  };
  // User trackers (med-1vy5), cloud-only. A tracker keeps its recordId as `id`
  // (logs reference it); logs are leaves. Omitted when empty so a tracker-free
  // store exports byte-identical to an older client.
  const trackerRows = pick('tracker');
  const trackerLogs = pick('trackerlog');
  if (trackerRows.length > 0 || trackerLogs.length > 0) {
    data.trackers = {
      items: sortBy(trackerRows, (r) => String(r.recordId)).map((r) => ({ id: r.recordId, ...stripMeta(r) })),
      logs: sortBy(trackerLogs, (r) => `${r.trackerId}|${r.date || r.at}|${r.amount ?? ''}`).map((r) => withRecordId(r)),
    };
  }
  // Same rule as `integrations`: emit `[]` (not absent) so a restore can clear
  // stale tokens on the destination.
  if (includeSecrets) data.api_tokens = (tokensRec && tokensRec.tokens) || [];
  // W4 nudge state (bd med-ta2n.4). backupAt: this file IS a backup (local
  // mode's export), so it says so — restored, it remembers being one. Omitted
  // when there is neither, so a store that never had it exports as before.
  // kitNudge (bd med-ta2n.15) is the account's kit reminder and stays out of
  // the file, like the emergencykit record: a record holding only it exports
  // no block, so a cloud backup still leaves a destination's W4 state alone.
  const protectionRec = singleton('protection', 'protection');
  const hasW4 = !!protectionRec && (Number.isFinite(protectionRec.lastBackupAt)
    || (Array.isArray(protectionRec.nudgeDismissedAt) && protectionRec.nudgeDismissedAt.length > 0));
  if (hasW4 || Number.isFinite(backupAt)) {
    const last = Number.isFinite(backupAt) ? backupAt : protectionRec.lastBackupAt;
    data.protection = {
      last_backup_at: Number.isFinite(last) ? toRFC3339(last) : null,
      nudge_dismissed_at: ((protectionRec && Array.isArray(protectionRec.nudgeDismissedAt)) ? protectionRec.nudgeDismissedAt : [])
        .filter(Number.isFinite).map(toRFC3339),
    };
  }
  // Omitted (not `[]`) when empty: absent and empty compare equal, and an
  // empty store must export byte-identical to a pre-tombstone client.
  if (tombstones.length > 0) {
    data.tombstones = sortBy(tombstones, (t) => `${t.recordType}:${t.recordId}`);
  }

  return {
    format: VAULT_FORMAT,
    version: VAULT_VERSION,
    exported_at: toRFC3339(now ?? 0),
    data,
  };
}

// reminderToVault emits the four vault fields from a bp/weight reminder-pref
// record. The format types snoozed_until / dont_remind_until as RFC3339|null:
// cloud snooze writers store ms numbers, an imported bot record keeps its
// string verbatim (med-g00w), so a number is rendered and 0 means "no mute".
function muteToVault(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? toRFC3339(v) : null;
  return v ?? null;
}

function reminderToVault(rec) {
  return {
    enabled: !!rec.enabled,
    preferred_reminder_hour: rec.preferred_reminder_hour,
    snoozed_until: muteToVault(rec.snoozed_until),
    dont_remind_until: muteToVault(rec.dont_remind_until),
    // weight only (med-8tur.6): weekly | daily; absent = weekly.
    ...(rec.cadence ? { cadence: rec.cadence } : {}),
  };
}

function planToVault(rec) {
  const out = {};
  // Bot-mode plan id — carried verbatim so intake_log.tz_plan_id keeps
  // resolving after a cloud round-trip. Cloud-native plans have none.
  if (rec.id) out.id = rec.id;
  Object.assign(out, {
    old_tz: rec.old_tz,
    new_tz: rec.new_tz,
    status: rec.status,
    created_at: rec.created_at,
  });
  if (rec.approved_at) out.approved_at = rec.approved_at;
  // Passthrough bot-only plan metadata — no cloud reader, carried for fidelity.
  if (rec.notified_at) out.notified_at = rec.notified_at;
  out.plan_hash = rec.plan_hash || '';
  out.inputs_json = rec.inputs_json || '';
  if (rec.user_action) out.user_action = rec.user_action;
  out.steps = stepsToVault(rec.steps);
  return out;
}

// Plan steps (tzplan and tztransition bodies): camelCase + ms in the record,
// the snake_case RFC3339 wire form in the file.
function stepsToVault(steps) {
  return (Array.isArray(steps) ? steps : []).map((s) => ({
    medication_id: s.medicationId,
    med_name: s.medName,
    step_number: s.stepNumber,
    total_steps: s.totalSteps,
    scheduled_at: toRFC3339(s.scheduledAtMs),
    note: s.note,
  }));
}

function stepsFromVault(steps) {
  return (Array.isArray(steps) ? steps : []).map((s) => ({
    medicationId: s.medication_id,
    medName: s.med_name,
    stepNumber: s.step_number,
    totalSteps: s.total_steps,
    scheduledAtMs: Date.parse(s.scheduled_at),
    note: s.note,
  }));
}

// History rows (bd med-wi09.9) keep their recordId as `id`. The record store
// is keyed by recordId alone, so a file id outside the type's prefix (e.g.
// `settings`) would overwrite another type's row — fail before the wipe.
function historyFromVault(type, row, push) {
  const { id, ...body } = row || {};
  if (typeof id !== 'string' || !id.startsWith(`${type}-`)) {
    throw new Error(`Corrupt backup: ${type} entry has no usable id ${JSON.stringify(id)}`);
  }
  push(type, id, body);
}

// ---------------------------------------------------------------------------
// Import: vault -> records
// ---------------------------------------------------------------------------

// `guessed` (a Set, optional) receives the recordIds of the intakes whose file
// entry had no record_id, for mergeRecords.
export function vaultToRecords(vault, { now, guessed } = {}) {
  // Guard the destructive replace: importAll wipes the whole record store, so a
  // wrong/foreign/future file must be rejected BEFORE that (mirrors bot mode's
  // validateVault 400 in internal/server/vault_import.go). Without this, any
  // parseable JSON (an empty {}, another app's export, a v2 backup) silently
  // wipes every record and replaces it with nothing.
  if (!vault || vault.format !== VAULT_FORMAT || vault.version !== VAULT_VERSION) {
    throw new Error(
      `Not a ${VAULT_FORMAT} v${VAULT_VERSION} backup (got format ${JSON.stringify(vault && vault.format)}, version ${JSON.stringify(vault && vault.version)})`
    );
  }
  const nowMs = now ?? 0;
  const data = (vault && vault.data) || {};
  const out = [];
  let seq = 0;
  const mintNum = () => nowMs * 1000 + (seq += 1);
  const base = () => ({ clientTs: nowMs, deleted: false });
  // Meta fields are spread LAST: `body` comes verbatim from the file, and a
  // hand-edited or truncated vault must not be able to set recordId/recordType/
  // deleted from inside a domain object. A bad recordId is fatal downstream —
  // importAll's replaceAllRecords clears the store before put()ing, and an
  // undefined out-of-line key throws mid-transaction, leaving zero records — so
  // validate here, before anything destructive runs.
  const usedIds = new Set();
  const push = (recordType, recordId, body) => {
    const ok = (typeof recordId === 'string' && recordId !== '') || Number.isFinite(recordId);
    if (!ok) throw new Error(`Corrupt backup: ${recordType} entry has no usable id`);
    // Bot schemas allow rows that mint the same recordId (two workout_sessions
    // for one group+day). Suffix rather than silently overwrite.
    let unique = recordId;
    for (let n = 2; usedIds.has(`${recordType}:${unique}`); n += 1) unique = `${recordId}-${n}`;
    usedIds.add(`${recordType}:${unique}`);
    // record_id (withRecordId) belongs to the file, never to a stored body.
    const { record_id, ...rest } = body;
    out.push({ ...rest, recordType, recordId: unique, ...base() });
    return unique;
  };

  // --- medications (recordId IS the numeric id) ---
  const meds = data.medications || {};
  for (const item of meds.items || []) {
    const { id, ...body } = item;
    push('medication', id, body);
  }
  const slotOf = (it) => `intake-${it.medication_id}-${Math.floor(Date.parse(it.scheduled_at) / 1000)}`;
  const scheduleSlots = new Set();
  for (const it of meds.intakes || []) if (!it.source || it.source === 'schedule') scheduleSlots.add(slotOf(it));
  for (const it of meds.intakes || []) {
    // Hand log or planned dose (bd med-9j4d): the id in the file says which, by
    // its prefix alone. An older file has none: equal times mean a hand log,
    // which misreads a dose stamped with its planned time ("Mark all taken").
    // Not a string: no app writes that, it reads as none (bd med-yhhj).
    const fileId = typeof it.record_id === 'string' ? it.record_id : null;
    const manual = fileId !== null
      ? fileId.startsWith('intake-manual-')
      : it.taken_at != null && it.taken_at === it.scheduled_at;
    // A tz_step dose and its shadowed 'schedule' sibling legitimately share
    // (medication_id, scheduled_at) in bot mode, so the source must be part of
    // the id. 'schedule' keeps the bare form the live cloud readers look up, and
    // so does a tz_step dose the app itself stored there: its record_id is
    // exactly that id (bd med-i81p) and no schedule row of the file needs it.
    const scheduledMs = Date.parse(it.scheduled_at);
    // A missing/garbage scheduled_at would mint `intake-<med>-NaN`, which push()
    // accepts (non-empty string) and the live readers can never look up — the
    // dose silently disappears after the destructive replace. Fail the import.
    if (!Number.isFinite(scheduledMs)) {
      throw new Error(`Corrupt backup: intake has unparseable scheduled_at ${JSON.stringify(it.scheduled_at)}`);
    }
    const slot = slotOf(it);
    const bare = !it.source || it.source === 'schedule' || (fileId === slot && !scheduleSlots.has(slot));
    // Only a hand log's id of the exact shape (medintake.js genManualId, the mint
    // below) is taken from the file, so a second Merge finds the row. Any other
    // tail, such as push()'s `-2`, gets a new one.
    let recordId = bare ? slot : `${slot}-${it.source}`;
    if (manual) recordId = /^intake-manual-\d+-\d+$/.test(fileId) ? fileId : `intake-manual-${nowMs}-${seq += 1}`;
    const landed = push('intake', recordId, { ...it });
    if (guessed && fileId === null) guessed.add(landed);
  }
  for (const r of meds.restocks || []) push('restock', restockIdFromFile(r.record_id) || `restock-${mintNum()}`, { ...r });
  for (const s of meds.schedules || []) historyFromVault('medsched', s, push);
  for (const s of meds.stock || []) historyFromVault('stock', s, push);

  // --- bp ---
  const bp = data.bp || {};
  for (const r of bp.readings || []) {
    const category = r.ignore_calc ? '' : calculateBPCategory(r.systolic, r.diastolic);
    // An Apple Health reading keeps its source-derived id, so the next
    // HealthKit scan finds it instead of importing it a second time.
    push('bp', healthImportRecordId('bp', r) || `bp-${mintNum()}`, { ...r, category });
  }
  if (bp.goal) push('bpgoal', 'bpgoal', { ...bp.goal });

  // --- weight (rebuild every trend with weight.js weightTrendChain, the walk its readers use) ---
  const weight = data.weight || {};
  // A backup holding Apple Health rows walks the readers' chain order, so the
  // manual rows' stored trends equal what was shown (and still hold once the
  // last Health row is deleted). Manual-only backups keep the original order.
  const logs = weight.logs || [];
  const ascLogs = logs.some(isHealthWeight)
    ? [...logs].sort(compareChain)
    : sortBy(logs, (r) => r.measured_at);
  const trends = weightTrendChain(ascLogs);
  ascLogs.forEach((log, i) => {
    // An Apple Health row stays trend-less (null), as healthimport writes it,
    // so readers keep recomputing the chain exactly as before the restore.
    push('weight', healthImportRecordId('weight', log) || `weight-${mintNum()}`, {
      ...log, weight_trend: isHealthWeight(log) ? null : trends[i],
    });
  });
  for (const g of weight.goals || []) push('weightgoal', `weightgoal-${mintNum()}`, { ...g });
  if (weight.unit_pref) push('weightunitpref', 'weight-unit', { unit: weight.unit_pref === 'lb' ? 'lb' : 'kg' });

  // --- food (products get a namespaced recordId so their small bot ids can't
  // collide with a numeric medication recordId in the shared `records` store;
  // logs reference that namespaced recordId) ---
  const food = data.food || {};
  for (const p of food.products || []) {
    const { id, ...body } = p;
    push('foodproduct', `foodproduct-${id}`, body);
  }
  for (const l of food.logs || []) {
    const { is_meal, ...body } = l; // is_meal is derived from the product on read
    const productId = body.product_id != null ? `foodproduct-${body.product_id}` : null;
    push('foodlog', `foodlog-${mintNum()}`, { ...body, product_id: productId });
  }
  for (const date of new Set(food.incomplete_days || [])) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`Corrupt backup: food.incomplete_days has a bad date ${JSON.stringify(date)}`);
    }
    push('fooddaystatus', `fooddaystatus:${date}`, { date, incomplete: true });
  }

  // --- workouts (separate numeric body id + a distinct recordId) ---
  const workouts = data.workouts || {};
  for (const g of workouts.groups || []) push('workoutgroup', `group-${g.id}`, { ...g });
  for (const v of workouts.variants || []) push('workoutvariant', `variant-${v.id}`, { ...v });
  for (const e of workouts.exercises || []) push('workoutexercise', `exercise-${e.id}`, { ...e });
  for (const li of workouts.library || []) push('exerciselibrary', `library-${li.id}`, { ...li });
  for (const eq of workouts.equipment || []) push('equipment', `equipment-${eq.id}`, { ...eq });
  for (const loc of workouts.locations || []) push('location', `location-${loc.id}`, { ...loc });
  if (Object.prototype.hasOwnProperty.call(workouts, 'active_location_id')) {
    push('activelocation', 'activelocation', { location_id: workouts.active_location_id ?? null });
  }
  for (const rot of workouts.rotations || []) push('workoutrotation', `rotation-${rot.group_id}`, { ...rot });
  for (const s of workouts.sessions || []) {
    const recordId = s.group_id === -1
      ? `session-adhoc-${s.id}`
      : `session-${s.group_id}-${String(s.scheduled_date).slice(0, 10)}`;
    push('workoutsession', recordId, { ...s });
  }
  for (const el of workouts.exercise_logs || []) push('exerciselog', `log-${mintNum()}`, { ...el, id: mintNum() });
  for (const w of workouts.miband || []) {
    // gps is 44% of a real vault (~77 MiB) and nothing renders it in either
    // mode, yet it rides in every snapshot and is structured-cloned on every
    // records.list(). Drop it at the door; bot mode's DB keeps the tracks.
    const { gps, ...rest } = w;
    // Deterministic natural key (source instant), matching the .nxk migration
    // path in vitals.js importSamples (`miband-${w.source_start_ms}`, id derived
    // from source_start_ms) so both cloud import paths converge on ONE record
    // per session instead of double-inserting — the client mirror of bot mode's
    // UNIQUE(source_start_ms). Was mintNum() (import-wall-clock). See med-1tj.
    // A missing source_start_ms would mint 'miband-undefined' (push() accepts
    // any non-empty string) with an undefined body id the edit path keys on —
    // fail before the destructive replace, like the intake guard above.
    if (!Number.isFinite(w.source_start_ms)) {
      throw new Error(`Corrupt backup: miband workout has no source_start_ms ${JSON.stringify(w.source_start_ms)}`);
    }
    // An Apple Health workout keeps its source-derived id and body id (bd
    // med-w6gx.7), so the next Health scan finds it.
    const hk = healthImportRecordId('miband', w);
    if (hk) push('miband', hk, { ...rest, id: healthNumericId(w.source_id) });
    else push('miband', `miband-${w.source_start_ms}`, { ...rest, id: w.source_start_ms });
  }

  // --- vitals (pack the flat sample arrays back into day-batches) ---
  // With no clock (nowMs 0) the cutoff goes negative and every sample counts as
  // fresh — a caller that can't say when "now" is gets no downsampling rather
  // than a silently-collapsed history.
  const sampleCutoffMs = nowMs - DOWNSAMPLE_AFTER_MS;
  const vitals = data.vitals || {};
  for (const sl of vitals.sleep || []) {
    // Deterministic natural key (sleep-onset instant), matching the .nxk
    // migration path in vitals.js importSamples (start_time ms, day fallback for
    // an unparseable stamp) so both cloud import paths converge on ONE record
    // per night instead of double-inserting — the client mirror of bot mode's
    // UNIQUE(user_id, start_time). Was mintNum() (import-wall-clock). See med-1tj.
    const startMs = Date.parse(sl.start_time);
    const key = Number.isNaN(startMs) ? sl.day : startMs;
    // Both key sources absent would mint 'sleep-undefined' — reject like intake.
    if (key == null || key === '') {
      throw new Error(`Corrupt backup: sleep entry has unparseable start_time ${JSON.stringify(sl.start_time)} and no day`);
    }
    // An Apple Health night keeps its source-derived id (bd med-w6gx.7).
    push('sleep', healthImportRecordId('sleep', sl) || `sleep-${key}`, { ...sl });
  }
  for (const ds of vitals.day_stats || []) push('daystats', `daystats-${ds.day}`, { ...ds });
  packSamples('hrsample', vitals.heart || [], push, sampleCutoffMs);
  packSamples('spo2sample', vitals.spo2 || [], push, sampleCutoffMs);
  // vitals.stress (older files) is ignored (bd med-0xad.4).

  // --- diary (numeric-string recordId, as notes.js mints) ---
  for (const n of (data.diary || {}).notes || []) push('note', String(mintNum()), { ...n });

  // --- trackers (med-1vy5): trackers keep their id; a check log re-mints its
  // deterministic trackerlog:<trackerId>:<date> id, a count log a fresh one ---
  const trackers = data.trackers || {};
  for (const { id, ...body } of trackers.items || []) push('tracker', id, body);
  for (const l of trackers.logs || []) {
    if (l.date !== undefined) {
      if (typeof l.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(l.date)) {
        throw new Error(`Corrupt backup: tracker log has a bad date ${JSON.stringify(l.date)}`);
      }
      push('trackerlog', `trackerlog:${l.trackerId}:${l.date}`, { ...l });
    } else {
      push('trackerlog', `trackerlog-${mintNum()}`, { ...l });
    }
  }

  // --- tz ---
  const tz = data.tz || {};
  let historyIdx = 0;
  for (const h of tz.history || []) push('tzhistory', `tzhistory-${historyIdx += 1}`, { ...h });
  // The newest active/pending plan keeps the `tzplan-current` recordId the live
  // readers look up (tzplan.js, medintake.js); older/finished plans are carried
  // as tzplanhistory-<idx> of the same type, invisible to those exact-id reads.
  const plans = sortBy(tz.transition_plans || [], (p) => p.created_at);
  let currentIdx = -1;
  plans.forEach((p, i) => {
    // Same active set as bot mode's GetLatestActiveOrPendingTransitionPlan.
    if (ACTIVE_PLAN_STATUSES.has(p.status)) currentIdx = i;
  });
  let planIdx = 0;
  plans.forEach((p, i) => {
    const recordId = i === currentIdx ? 'tzplan-current' : `tzplanhistory-${planIdx += 1}`;
    push('tzplan', recordId, planFromVault(p));
  });
  for (const t of tz.transitions || []) {
    historyFromVault('tztransition', { ...t, steps: stepsFromVault(t && t.steps) }, push);
  }

  // --- settings ---
  const settings = data.settings || {};
  const generalBody = {};
  if (settings.timezone !== undefined || tz.current) generalBody.timezone = settings.timezone || tz.current || '';
  generalBody.dismissed_tz_suggestion = settings.dismissed_tz_suggestion || '';
  const dismissedTzs = normalizeDismissedTzList(settings.dismissed_tz_suggestions);
  if (dismissedTzs.length) generalBody.dismissed_tz_suggestions = dismissedTzs;
  // Body settings: legacy files omit them; an invalid (e.g. non-numeric) value is ignored.
  Object.assign(generalBody, storedBodySettings(settings, { vault: true }));
  push('settings', 'settings', generalBody);
  if (settings.features) push('features', 'features', { flags: { ...settings.features } });
  if (settings.tab_order) push('taborder', 'taborder', { order: [...settings.tab_order] });
  if (settings.food_targets) push('foodtargets', 'foodtargets', { ...settings.food_targets });
  if (settings.integrations) push('integrations', 'integrations', { ...settings.integrations });
  if (settings.med_reminder_pref) push('medreminderpref', 'medreminderpref', { enabled: !!settings.med_reminder_pref.enabled });
  if (settings.bp_reminder) push('bpreminderpref', 'bpreminderpref', reminderFromVault(settings.bp_reminder));
  if (settings.weight_reminder) push('weightreminderpref', 'weightreminderpref', reminderFromVault(settings.weight_reminder));
  // At now(), so it beats any Detailed floor (clientTs 0) on any device.
  const deliveryPref = deliveryPrefFromVault(settings);
  if (deliveryPref) push(DELIVERYPREF_RECORD_TYPE, DELIVERYPREF_RECORD_TYPE, deliveryPref);
  // A file without it (any backup before med-inf4.2) writes no record and
  // keeps the device's (managedTypesForImport, med-inf4.12).
  if (hasRepeatPrefBlock(settings)) {
    push(REPEATPREF_RECORD_TYPE, REPEATPREF_RECORD_TYPE, repeatPrefBody(settings.reminder_repeat));
  }

  // --- gamification / api_tokens (passthrough singletons; absent api_tokens
  // leaves the destination's tokens alone — see managedTypesForImport) ---
  const gam = data.gamification;
  if (gam) {
    push('gamification', 'gamification', {
      targets: gam.targets || [], ledger: gam.ledger || [], state: gam.state || null,
    });
  }
  if (data.api_tokens) push('apitokens', 'apitokens', { tokens: [...data.api_tokens] });
  // W4 nudge state (bd med-ta2n.4). A bad timestamp is dropped, never fatal:
  // losing it only shows the nudge again.
  if (protectionBlockHasW4(data.protection)) {
    const ms = (s) => (typeof s === 'string' ? Date.parse(s) : NaN);
    const last = ms(data.protection.last_backup_at);
    push('protection', 'protection', {
      lastBackupAt: Number.isFinite(last) ? last : null,
      nudgeDismissedAt: (Array.isArray(data.protection.nudge_dismissed_at) ? data.protection.nudge_dismissed_at : [])
        .map(ms).filter(Number.isFinite),
    });
  }
  // Goal milestones re-attach to the goal re-minted above with the same set_at
  // (the episode id); one whose goal is not in the file keeps a stable orphan
  // episode so it still lands in the Journey timeline.
  for (const m of (gam && gam.milestones) || []) {
    if (!Number.isInteger(m && m.ordinal) || m.ordinal < 1) {
      throw new Error(`Corrupt backup: goal milestone has no usable ordinal ${JSON.stringify(m)}`);
    }
    const goal = out.find((r) => r.recordType === 'weightgoal' && r.set_at === m.goal_set_at);
    const episode = goal ? goal.recordId : `weightgoal-orphan-${m.goal_set_at}`;
    push('gamificationmilestone', `gamificationmilestone-${episode}-${m.ordinal}`, { ...m, episode_id: episode });
  }
  for (const w of (gam && gam.weeks) || []) {
    if (!w || !/^\d{4}-W\d{2}$/.test(w.week)) {
      throw new Error(`Corrupt backup: weekly plan has no usable week ${JSON.stringify(w)}`);
    }
    const goal = w.goal_set_at ? out.find((r) => r.recordType === 'weightgoal' && r.set_at === w.goal_set_at) : null;
    push('gamificationweek', `gamificationweek-${w.week}`, { ...w, episode_id: goal ? goal.recordId : null });
  }
  // Live gamification state (med-8tur.11) back onto the recordIds gamification.js
  // reads. Older files omit these keys and import none of them.
  if (gam && gam.journal) push('gamificationjournal', 'journal', { ...gam.journal });
  if (gam && Array.isArray(gam.target_overrides) && gam.target_overrides.length > 0) {
    push('gamificationtargets', 'targets', { targets: gam.target_overrides.map((t) => ({ ...t })) });
  }
  for (const [key, type] of [['experiments', 'gamificationexperiment'], ['modes', 'gamificationmode']]) {
    for (const { id, ...body } of (gam && gam[key]) || []) push(type, id, body);
  }

  // --- tombstones (derived-slot suppression signals, bd med-jtaj) ---
  // Old files predate the key and import exactly as before (no tombstones).
  // Unknown types are skipped for forward-compat — an older app importing a
  // newer backup must not choke on slot types it doesn't know yet. A KNOWN
  // slot type with a non-matching id shape fails the import before the wipe.
  for (const t of data.tombstones || []) {
    if (!t || !SLOT_ID_SHAPE[t.recordType]) continue;
    if (!isSlotTombstone(t.recordType, t.recordId)) {
      throw new Error(`Corrupt backup: tombstone is not a derived-slot id ${JSON.stringify(t)}`);
    }
    // The record store is keyed by recordId alone: a tombstone sharing its id
    // with a live row of ANOTHER type would overwrite that row. A same-type
    // share is the live row winning (skip); a cross-type share is corrupt.
    const sameId = out.filter((r) => r.recordId === t.recordId);
    if (sameId.some((r) => r.recordType !== t.recordType)) {
      throw new Error(`Corrupt backup: tombstone ${t.recordType}:${t.recordId} collides with a live ${sameId[0].recordType} record`);
    }
    if (sameId.length > 0) continue;
    usedIds.add(`${t.recordType}:${t.recordId}`);
    // Bodyless, like records.del writes: no reader may need a body off these
    // (the reminder horizon reads the day off the slot id).
    out.push({ recordType: t.recordType, recordId: t.recordId, clientTs: nowMs, deleted: true });
  }

  // --- onboarding (bd med-suu2) ---
  // A restored vault is an onboarded user: the `firstrun` singleton is not
  // carried by the export, so without this a restore into a new account or a
  // fresh device-only install re-opens WGFirstRun. Only a vault with user
  // content counts — a blank/settings-only file leaves onboarding as it was.
  // `firstrun` stays out of VAULT_MANAGED_TYPES on purpose: the replace keeps
  // a destination's existing flag, so a blank import can never clear it.
  // Derived row into a deterministic id → floored clientTs (CLAUDE.md rule
  // 12): it never outranks a real write, and the flag is write-once `true`.
  if (hasUserContent(out)) {
    out.push({ recordType: FIRSTRUN_RECORD_TYPE, recordId: FIRSTRUN_RECORD_ID, clientTs: 0, deleted: false, first_run_complete: true });
  }

  return out;
}

// reminderFromVault keeps snoozed_until / dont_remind_until verbatim (RFC3339
// strings) so the next export round-trips. getBPStatus / getWeightStatus read
// them as mute instants and parse the strings (med-g00w); the next pref write
// stores them back as ms numbers.
function reminderFromVault(st) {
  return {
    enabled: !!st.enabled,
    preferred_reminder_hour: st.preferred_reminder_hour,
    snoozed_until: st.snoozed_until ?? null,
    dont_remind_until: st.dont_remind_until ?? null,
    // weight only (med-8tur.6): weekly | daily; absent = weekly.
    ...(st.cadence ? { cadence: st.cadence } : {}),
  };
}

function planFromVault(plan) {
  const body = {
    ...(plan.id ? { id: plan.id } : {}),
    old_tz: plan.old_tz,
    new_tz: plan.new_tz,
    status: plan.status,
    created_at: plan.created_at,
    steps: stepsFromVault(plan.steps),
  };
  if (plan.approved_at) body.approved_at = plan.approved_at;
  if (plan.notified_at) body.notified_at = plan.notified_at;
  if (plan.plan_hash) body.plan_hash = plan.plan_hash;
  if (plan.inputs_json) body.inputs_json = plan.inputs_json;
  if (plan.user_action) body.user_action = plan.user_action;
  return body;
}

// Beyond this age, per-sample resolution is carried only to be discarded:
// vitals.js renders HOURLY buckets (bucketVitals) over a 7d/30d window, and
// avg7d/avg30d are means over that window. The UI window starts at
// todayStart - 29*DAY_MS, so 60d leaves a full month of margin as time passes.
const DOWNSAMPLE_AFTER_MS = 60 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// hourlyAverages collapses samples to one per UTC hour, value = round(mean).
// UTC-hour alignment matches bucketVitals (Go's time.Truncate(time.Hour)
// truncates the absolute instant, not the local wall clock), so bucketVitals
// over the downsampled samples reproduces exactly the same buckets it would
// have produced over the raw ones.
//
// The shape is unchanged — {date_time, tz_offset, value} — so vitals.js needs
// no change, no new record type, no vault-format bump. One deliberate loss,
// invisible: a bucket's min/max collapse to its mean (bucketVitals only
// ever surfaces min/max inside the 30d window, which stays raw).
//
// Idempotent: re-importing a cloud export re-buckets already-hourly samples to
// themselves — one sample per hour, mean of one value, date_time already at the
// hour start. A fixed point, so repeated import/export never drifts.
function hourlyAverages(samples) {
  const byHour = new Map();
  for (const s of samples) {
    const hour = Math.floor(Date.parse(s.date_time) / HOUR_MS) * HOUR_MS;
    const b = byHour.get(hour);
    if (b) {
      b.sum += s.value;
      b.count += 1;
    } else {
      byHour.set(hour, { sum: s.value, count: 1, tz_offset: s.tz_offset });
    }
  }
  return [...byHour.entries()].map(([hour, b]) => ({
    // Match the wire form of the samples we pass through untouched (no millis).
    date_time: new Date(hour).toISOString().replace('.000Z', 'Z'),
    tz_offset: b.tz_offset,
    value: Math.round(b.sum / b.count),
  }));
}

// packSamples groups the vault's flat per-sample array into one day-batched
// record per UTC calendar day ({day, samples:[...]}), the storage shape
// vitals.js readSamples expects. Samples within a batch stay ascending.
//
// Samples older than cutoffMs are hourly-averaged first: on a real 3-year
// archive the raw heart/spo2 streams are 105 MiB (57% of the vault) that
// the UI can never display. cutoffMs is relative to import time, not to the
// vault's exported_at.
function packSamples(recordType, samples, push, cutoffMs) {
  const fresh = [];
  const old = [];
  for (const s of samples) (Date.parse(s.date_time) >= cutoffMs ? fresh : old).push(s);

  const byDay = new Map();
  for (const s of [...hourlyAverages(old), ...fresh]) {
    const day = utcDay(s.date_time);
    const bucket = byDay.get(day);
    if (bucket) bucket.push(s);
    else byDay.set(day, [s]);
  }
  for (const [day, daySamples] of byDay) {
    push(recordType, `${recordType}-${day}`, {
      day,
      samples: sortBy(daySamples, (s) => s.date_time).map((s) => ({ ...s })),
    });
  }
}
