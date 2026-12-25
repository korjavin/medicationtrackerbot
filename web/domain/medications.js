// Runtime-agnostic medication CRUD + inventory domain module. Pure logic
// over an injected records port and an injected rxnorm port — no
// window/document/fetch/IndexedDB — so the same file can later run inside
// the Go server via goja (C6). Mirrors internal/store/medication/repo.go
// (Create/List/Get/Update/Delete/CreateRestock/ListRestocks/ListLowOnStock)
// and internal/server/medication_handlers.go + server.go's restock/low-stock
// handlers.
//
// Record types:
//   medication — server field names: name, dosage, schedule, supplement,
//     archived, start_date, end_date, rxcui, normalized_name,
//     inventory_count, tz_shift_policy, created_at. recordId is a
//     client-minted number (see nextId), mirroring the server's int64 id —
//     internal/domain/medplan/medplan.go's PlanDoses output sort compares
//     medicationId with numeric subtraction, and intake records (Task 3)
//     reference medication_id by this same number.
//   restock — medication_id, quantity, note, restocked_at. Written by older
//     clients only; still counted as refills (stock.js).
//   stock — the stock ledger (stock.js, bd med-wi09.13). A med's stock is
//     derived from it; inventory_count on the record is a mirror for older
//     clients (null = untracked) and pack_size an optional pack size.
//
// Intake records (owned by web/domain's Task 3 intake state machine) are
// only *read* here, to compute last_taken_at and to cancel pending intakes
// on archive — this module never writes intake status.
import {
  checkedSchedule, getDaysOfStockRemaining, listLowOnStock, historyRecordId, localDateParts, localDateTimeParts, localWallToUtcMs, scheduleWarning,
  sortByEffective, wallWithOffset,
} from './medschedule.js';
import {
  boundary, lineageTable, LINEAGE_WINDOW_MS, loadHistory, regenerate,
} from './lineage.js';
import { derivedNumericId } from './workout.js';
import {
  createStockDomain, deriveStock, withDerivedStock, STOCK_RECORD_TYPE,
} from './stock.js';

const MEDICATION_RECORD_TYPE = 'medication';
const INTAKE_RECORD_TYPE = 'intake';
// History (bd med-wi09.9): one immutable medsched-<medId>-<fromSec>-<rand> per
// schedule/policy change — medication_id, schedule, tz_shift_policy, from
// (ISO). The generation a med was created with lives at the `base` suffix
// (from = created_at): written on create, and backfilled at the clientTs floor
// on the first edit of a med that predates history (CLAUDE.md rule 12), so
// the edit's old generation is never lost. An edit row also carries
// `boundary` (lineage.js, bd med-wi09.10): the old→new slot lineage decided
// at the edit; the base row has none.
export const MEDSCHED_RECORD_TYPE = 'medsched';

function medschedRecord(medId, { schedule, tz_shift_policy: policy }, fromIso, clientTs, suffix, lineage) {
  const fromMs = Date.parse(fromIso);
  return {
    ...(lineage ? { boundary: lineage } : {}),
    recordId: historyRecordId(`${MEDSCHED_RECORD_TYPE}-${medId}`, Number.isFinite(fromMs) ? fromMs : 0, suffix),
    clientTs,
    deleted: false,
    medication_id: medId,
    schedule: schedule || '',
    tz_shift_policy: policy || 'flexible',
    from: Number.isFinite(fromMs) ? fromIso : new Date(0).toISOString(),
  };
}

// The history says what the card says (bd med-2cxg, Archie's RH2CX). A save
// writes the medicine and then its history row, two records: the medicine can
// lose to a newer copy of another device, or the second write can fail. Then the
// newest history row says other times than the card, the reminders follow the
// card and the due doses the history, so a dose vanishes when it is due.
// historyRepairs() returns one new history row per live medicine whose newest
// row (of all, those still ahead too) differs from the card; none for a
// medicine without history, which is planned from the card. Nothing else is
// changed: not the card, no older row. repairHistory below is the only caller.
//
// `archived` is compared with the newest row that has it.
//
// Two devices can keep different copies of one medicine; the one with the older
// copy must not repair the history to it. So every row names the stamp of the
// medicine row it was made with (`card_ts`; a Merge's and a repair's too), and
// only a higher copy writes a repair: by stamp, then by what is compared, which
// is all of the medicine the row carries. The row's own stamp does not tell: a
// row is new and gets the clock's time, the medicine at least 1 ms more than the
// copy it replaces, which a fast clock may have stamped far ahead. So a newest
// row without the field (older than this change, an old page, a backup) is not
// answered at all: a repair to an outdated copy takes a right dose away for good.
const saysOf = (r) => JSON.stringify([r.schedule || '', r.tz_shift_policy || 'flexible']);
const flipOf = (r) => String(!!r.archived);

// Whether `med` has to say it again: `rows` are its history rows, oldest first,
// `says` what is compared of a row.
function differs(med, rows, says) {
  const last = rows.at(-1);
  if (!last || last.card_ts === undefined || says(last) === says(med)) return false;
  const above = (h) => med.clientTs > h.card_ts || (med.clientTs === h.card_ts && says(med) > says(h));
  const same = (h) => med.clientTs === h.card_ts && says(med) === says(h);
  return rows.every((h) => h.card_ts === undefined || above(h) || (same(h) && h !== last));
}

export function historyRepairs({ medications, scheds, transitions = [], evidence = [], timeZone, nowMs }) {
  const out = [];
  // A row with a floor counts from it, in its place by `from` (lineage.js regenerate).
  const all = sortByEffective(scheds, 'from').filter((h) => Number.isFinite(Date.parse(h.from)));
  for (const med of medications) {
    if (!med || med.deleted) continue;
    const own = all.filter((h) => String(h.medication_id) === String(med.recordId));
    const archived = differs(med, own.filter((h) => typeof h.archived === 'boolean'), flipOf);
    if (!archived && !differs(med, own, saysOf)) continue;
    const last = own.at(-1);
    const after = Math.max(...own.flatMap((h) => [Date.parse(h.from), Date.parse(h.regen_floor)]).filter(Number.isFinite));
    const from = Math.max(nowMs, after + 1);
    const { recordId, ...body } = {
      ...medschedRecord(med.recordId, med, new Date(from).toISOString(), 0, 'repair'),
      card_ts: med.clientTs,
      ...(archived ? { archived: !!med.archived } : {}),
    };
    // Only archived differs, or the card is archived: no single dose to decide,
    // an active medicine is due again from this row on.
    const lineage = med.archived || (last.schedule || '') === body.schedule
      ? null : repairBoundary({ med, last, body, scheds: own, transitions, evidence, timeZone, from });
    if (lineage) body.boundary = [lineage];
    // The same repair made twice is one row.
    out.push({ ...body, recordId: `${recordId}${derivedNumericId(JSON.stringify(body)).toString(36)}` });
  }
  return out;
}

// What the repair decides about single doses. The rows after the newest one that
// says the card are the lost ones; what the rows up to there and the zone
// changes give (`has`, `moved`) is what the person has. No such row: as if
// the card had never been otherwise. The pairs an edit from the history's times
// to the card's would write at that moment, and
//   - a pair never takes a dose the person has, nor gives one they do not have;
//   - `kept` names only the card's own times ahead that the lost edit cancels; a
//     time of the old schedule must not stay;
//   - the doses of that local day up to now which are neither listed nor paired
//     are named too, as the replacement of an id no planner makes: the dose that
//     vanished this morning is due again;
//   - an open dose of that day or ahead that only the lost rows give goes: the
//     zone changed after the lost edit, so the pairs do not reach it.
// What an earlier edit, a zone change or a Merge moved stays moved.
function repairBoundary({ med, last, body, scheds, transitions, evidence, timeZone, from }) {
  const now = lineageTable([...transitions, ...scheds]);
  const [entry = { kept: [], replacement: {} }] = boundary({
    oldGen: { timeZone, medications: [{ ...med, schedule: last.schedule }] },
    newGen: { timeZone, medications: [med] },
    switchAt: from,
    evidence,
    history: { transitions, scheds },
    lineage: now,
  });
  const reach = from + LINEAGE_WINDOW_MS;
  const atOf = (id) => Number(id.split('-').at(-1)) * 1000;
  const ids = (rows, tr, fromMs, toMs) => regenerate({
    medications: [med], scheds: rows, transitions: tr, timeZone, fromMs, toMs, nowMs: toMs,
  }).map((o) => o.occId);
  const { year, month, day } = localDateParts(from, timeZone);
  const today = localWallToUtcMs(Date.UTC(year, month - 1, day), timeZone);
  const good = scheds.slice(0, scheds.map(saysOf).lastIndexOf(saysOf(med)) + 1);
  const own = good.length ? good : [{ ...body, from: new Date(from - 3 * LINEAGE_WINDOW_MS).toISOString() }];
  const moved = lineageTable([...transitions, ...own]);
  const plain = new Set(ids([], [], from - LINEAGE_WINDOW_MS, reach));

  const logged = new Set(evidence.filter((r) => !r.deleted && r.status !== 'PENDING').map((r) => r.recordId));
  const has = new Set([...logged, ...ids(own, transitions, today, reach)]);
  const target = (to) => (moved.has(to) ? moved.get(to) : has.has(to) ? to : null);
  const mine = (id) => has.has(id) && !moved.has(id);
  const pairs = Object.entries(entry.replacement).filter(([id, to]) => !mine(id) || logged.has(to)).map(([id, to]) => [id, target(to)]);
  const named = pairs.flat();
  const settled = new Set([...ids(scheds, transitions, today, from).filter((id) => !now.has(id)), ...named, ...moved.keys()]);
  const kept = [...has].filter((id) => mine(id) && now.has(id) && !logged.has(now.get(id)) && atOf(id) > from && !named.includes(id));
  const back = ids(own, transitions, today, from).filter((id) => !settled.has(id));
  const stands = new Set([...plain, ...has, ...named]);
  const left = [
    ...ids(scheds, transitions, today, from),
    ...scheds.flatMap((h) => h.boundary || []).filter((e) => String(e.medId) === String(med.recordId))
      .flatMap((e) => [...(e.kept || []), ...Object.values(e.replacement || {})])
      .filter((id) => id && atOf(id) >= today),
  ].filter((id) => !stands.has(id));

  const replacement = Object.fromEntries([...left.map((id) => [id, null]), ...pairs, ...back.map((id) => [`repair-${id}`, id])]);
  const cancelled = Object.keys(replacement);
  return cancelled.length || kept.length ? { medId: med.recordId, kept, cancelled, replacement } : null;
}

// What update's answer reports on; matches the body of medications.update.
const UPDATE_FIELDS = ['name', 'dosage', 'schedule', 'archived', 'supplement', 'start_date', 'end_date', 'inventory_count', 'pack_size', 'tz_shift_policy'];
const VALID_TZ_POLICIES = new Set(['flexible', 'medium', 'strict']);
const DEFAULT_LOW_STOCK_THRESHOLD_DAYS = 7;

// Same technique as notes.js's nextId: stamp from the millisecond clock (time
// -ordered) plus low-order random digits for cross-device entropy, falling
// back to localMax+1 so a stalled clock or same-ms collision never reuses a
// local id. Returned as a Number (not String) so medschedule.js's
// `medicationId - medicationId` tie-break sort and the `intake-<medId>-...`
// id template both work without coercion surprises.
// ponytail: nowMs*1000 stays under Number.MAX_SAFE_INTEGER until ~year 2255.
function nextId(existing, nowMs) {
  const localMax = existing.reduce((m, r) => Math.max(m, Number(r.recordId) || 0), 0);
  const stamped = nowMs * 1000 + Math.floor(Math.random() * 1000);
  return Math.max(stamped, localMax + 1);
}

function toISOStringOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return new Date(v).toISOString();
  return v;
}

// A course's start or end. A bare day ("2026-12-31") is that whole day in the
// planner's zone: it is stored as its first or last minute with that minute's
// offset, "2026-12-31T00:00+01:00" / "2026-12-31T23:59+01:00" (bd med-69lj). The
// planner reads the instant, the screens the day before the "T". Anything else,
// a value with a time above all, is stored as sent.
const BARE_DAY = /^\d{4}-\d{2}-\d{2}$/;

function courseEdge(v, time, timeZone) {
  const midnight = BARE_DAY.test(v) ? Date.parse(`${v}T00:00Z`) : NaN;
  if (Number.isNaN(midnight)) return toISOStringOrNull(v);
  if (time !== '00:00') return wallWithOffset(`${v}T${time}`, timeZone);
  // Where the clocks skip midnight that day, the first minute is 01:00.
  const { hour, minute } = localDateTimeParts(localWallToUtcMs(midnight, timeZone), timeZone);
  return wallWithOffset(`${v}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`, timeZone);
}

// An assistant fills the fields it does not use with "" (bd med-6479): left out.
// Not the dosage: the editor may clear that one.
const sentFields = (body) => Object.fromEntries(Object.entries(body || {}).filter(([field, v]) => v !== '' || field === 'dosage'));

// A schedule the app cannot plan is a medicine that never rings, or rings at
// another time (bd med-8tj5). The operation's schema only warns.
function scheduleToStore(schedule) {
  const text = checkedSchedule(schedule);
  if (text === null) {
    throw Object.assign(new Error('Nothing was saved: schedule must be a JSON-encoded string the app can plan, for example '
      + '{"type":"daily","times":["09:00","21:00"]} for every day, or {"type":"weekly","days":[1,4],"times":["09:00"]} for some days of the week '
      + '(0=Sunday to 6=Saturday); {"type":"as_needed"} only for a medicine without set times, it never reminds. '
      + 'Every time is HH:MM from 00:00 to 23:59. Correct it and call again.'), { code: 'bad_request', status: 400 });
  }
  return text;
}

// Ported from handleCreate/handleUpdateMedication's inline tz_shift_policy
// validation. Empty defaults to "flexible" (matches repo.go's Create/Update).
function normalizeTzPolicy(raw) {
  const p = raw || '';
  if (p !== '' && !VALID_TZ_POLICIES.has(p)) {
    const err = new Error('Invalid tz_shift_policy: must be one of flexible, medium, strict');
    err.code = 'invalid_tz_shift_policy';
    throw err;
  }
  return p || 'flexible';
}

// Ported from handleCreate/handleUpdateMedication's duplicate check: same
// name (case-insensitive) + same dosage, checked against ALL medications
// including archived ones.
function assertNoDuplicate(all, name, dosage, excludeId) {
  const dup = all.some((m) => !m.deleted && m.recordId !== excludeId
    && String(m.name).toLowerCase() === String(name).toLowerCase()
    && m.dosage === dosage);
  if (dup) {
    const err = new Error('Medication with this name and dosage already exists');
    err.code = 'duplicate';
    throw err;
  }
}

function lastTakenAtFor(medId, intakes) {
  let max = null;
  for (const i of intakes) {
    if (i.deleted || String(i.medication_id) !== String(medId) || i.status !== 'TAKEN' || !i.taken_at) continue;
    if (max === null || Date.parse(i.taken_at) > Date.parse(max)) max = i.taken_at;
  }
  return max;
}

// Ported from the Medication struct's JSON tags (repo.go:54-69) — last_taken_at
// has no omitempty (always present, null if never taken); rxcui/
// normalized_name/inventory_count do. inventory_count is the DERIVED stock
// (stock.js), never the record's mirror; `stock` carries the ledger behind it
// for the Update stock sheet (ST3): the starting count and when, refills since
// (newest first), doses taken since.
function toResponse(record, intakes = [], sources = null) {
  const resp = {
    id: record.recordId,
    name: record.name,
    dosage: record.dosage,
    schedule: record.schedule,
    archived: !!record.archived,
    supplement: !!record.supplement,
    start_date: record.start_date ?? null,
    end_date: record.end_date ?? null,
    last_taken_at: lastTakenAtFor(record.recordId, intakes),
    created_at: record.created_at,
    tz_shift_policy: record.tz_shift_policy || 'flexible',
  };
  // My meds marks such a row (bd med-8tj5); derived, never stored.
  const warning = scheduleWarning(record.schedule);
  if (warning) resp.schedule_warning = warning;
  if (record.rxcui) resp.rxcui = record.rxcui;
  if (record.normalized_name) resp.normalized_name = record.normalized_name;
  if (record.pack_size) resp.pack_size = record.pack_size;
  if (validEma(record.ema)) {
    resp.ema = Object.fromEntries(EMA_FIELDS.map((f) => [f, record.ema[f]]));
  }
  const s = deriveStock(record, sources || { intakes });
  if (s) {
    resp.inventory_count = s.count;
    resp.stock = s.audit
      ? { counted: s.audit.count, counted_at: s.audit.at, seed: s.audit.seed, refills: s.refills, taken: s.taken }
      : { counted: s.count, counted_at: null, seed: true, refills: [], taken: 0 };
  }
  return resp;
}

// The saved EU register reference (bd med-3u28.10): medication.ema =
// { for_name, substances, revision, data_date, sha256 }. for_name is the
// medication name it was saved for; substances the picked card's substance
// text as the register writes it; the triple is the register's source at
// save time. A dated reference, never revalidated and never proof of the
// product. Readers use it only when it validates (a malformed or foreign
// row is ignored, kept on the row, never thrown on) and only while
// for_name equals the row's name.
const EMA_FIELDS = ['for_name', 'substances', 'revision', 'data_date', 'sha256'];

export function validEma(ema) {
  return !!ema && typeof ema === 'object' && !Array.isArray(ema)
    && EMA_FIELDS.every((f) => typeof ema[f] === 'string' && ema[f].trim() !== '')
    && /^[a-f0-9]{64}$/.test(ema.sha256);
}

// One entry per substance text as the register writes it (the card the
// editor shows and "Use this" picks): its routes with every country
// (alphabetical); "|" separates distinct products (kit ER9). `substances`
// is the exact key a pick sends back.
export function groupEmaCandidates(candidates) {
  const bySubstance = new Map();
  for (const c of candidates || []) {
    if (!bySubstance.has(c.substances)) bySubstance.set(c.substances, { rows: 0, routes: new Map() });
    const entry = bySubstance.get(c.substances);
    entry.rows++;
    if (!entry.routes.has(c.route)) entry.routes.set(c.route, new Set());
    entry.routes.get(c.route).add(c.jurisdiction);
  }
  return [...bySubstance].map(([substances, entry]) => ({
    substances,
    products: substances.split('|').map((s) => s.trim()).filter(Boolean),
    rows: entry.rows,
    routes: [...entry.routes].map(([route, countries]) => ({ route, countries: [...countries].sort((a, b) => a.localeCompare(b)) }))
      .sort((a, b) => b.countries.length - a.countries.length || a.route.localeCompare(b.route)),
  })).sort((a, b) => b.rows - a.rows || a.products.join(' + ').localeCompare(b.products.join(' + ')));
}

// An optional positive whole pack size, else null.
function normalizePackSize(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function toRestockResponse(record) {
  const resp = {
    id: record.recordId,
    medication_id: record.medication_id,
    quantity: record.quantity,
    restocked_at: record.restocked_at,
  };
  if (record.note) resp.note = record.note;
  return resp;
}

function notFound(message) {
  const err = new Error(message);
  err.code = 'not_found';
  return err;
}

// createMedicationsDomain builds the medications domain API over the
// injected ports:
//   records — { list(type), put(type, record), del(type, id) }
//   now()   — current time in ms epoch
//   timeZone — IANA zone string the doses are planned in; a course's bare
//               start or end day is that day there (courseEdge)
//   rxnorm  — { searchRxNorm(name) -> {rxcui, normalizedName} } — browser impl
//               does real RxNav fetches (Task 6), tests inject a fake. It
//               resolves null when no lookup was performed (failed, or EU
//               register picked) and {rxcui:''} when it ran with no match.
//               Failures never block a med save.
//   ema     — { register({ start }) -> { status: 'off'|'idle'|'loading'|'ready'|
//               'unavailable', catalogue?, progress? } } — the on-device EU
//               register (web/cloud/js/ema.js, bd med-3u28.2); 'off' unless
//               the EU register is picked; 'idle' = this page has not loaded
//               it (start: false never starts it). create/update only poll it
//               (start: false) to fill or apply a saved reference (emaFor).
export function createMedicationsDomain({
  records, now, timeZone, rxnorm, ema,
}) {
  const noopRxnorm = {
    async searchRxNorm() { return null; },
  };
  const rx = rxnorm || noopRxnorm;
  const eu = ema || { async register() { return { status: 'off' }; } };
  const stock = createStockDomain({ records, now });

  // performed: false when no lookup ran (no port, EU register picked: the
  // port resolves null) or it failed (throws, or null on timeout/non-2xx/
  // malformed). A lookup that ran and matched nothing is performed.
  async function searchRxNorm(name) {
    try {
      const res = await rx.searchRxNorm(name);
      if (!res) return { rxcui: '', normalizedName: '', performed: false };
      return { rxcui: res.rxcui || '', normalizedName: res.normalizedName || '', performed: true };
    } catch {
      return { rxcui: '', normalizedName: '', performed: false };
    }
  }

  // rxCheck backs the editor's Rx chip: the same match create/update store,
  // answered before Save. A saved rxcui is not identity proof: always recheck
  // the current name through the port.
  async function rxCheck({ name = '' } = {}) {
    const term = String(name || '').trim();
    const match = term ? await searchRxNorm(term) : { rxcui: '', normalizedName: '' };
    if (!match.rxcui) return { rxcui: '', normalized_name: '' };
    return { rxcui: match.rxcui, normalized_name: match.normalizedName };
  }

  // emaCheck backs the editor's EU chip (bd med-3u28.2): an exact,
  // case-insensitive name match over every jurisdiction of the register.
  // While the register downloads it answers 'loading' with the progress so
  // far; the caller asks again with poll set, which only reads where the
  // load is, so a failed load stays 'unavailable' until a new check retries.
  // The editor's own checks (open, name commit) always poll and get 'idle'
  // while nothing asked for the register yet: only the user's "Check name" or
  // Retry calls without poll and starts the load (bd med-w6gx.37).
  async function emaCheck({ name = '', poll = false } = {}) {
    let reg;
    try { reg = await eu.register({ start: !poll }); } catch { reg = { status: 'unavailable' }; }
    if (!reg || reg.status !== 'ready') {
      const status = (reg && reg.status) || 'unavailable';
      const res = { status, candidates: [], ambiguous: false, source: null };
      if (status === 'loading') res.progress = typeof reg.progress === 'number' ? reg.progress : null;
      return res;
    }
    const match = reg.catalogue.exact(String(name || '').trim());
    return {
      status: 'ready', candidates: match.candidates, ambiguous: match.ambiguous, source: match.source,
      groups: groupEmaCandidates(match.candidates),
    };
  }

  // The saved EU register reference a Save writes (bd med-3u28.10). A saved
  // reference for this name is never revalidated: it keeps its own triple
  // whatever the register says now, ready or not, unless this Save carries
  // a selection (`selection`, the card key the editor's "Use this" sent).
  // The register is polled, never loaded (start: false: a Save never waits),
  // and consulted only to fill an absent reference (exactly one card) or to
  // apply a selection; a selection naming no card keeps what was there. US
  // register ('off'), not ready, several cards or none: what was there for
  // this name, else absent. A rename drops it (for_name is the old name).
  // A malformed value (an import, another client) is opaque: kept untouched
  // while the row's name holds; only a rename or a resolved pick replaces it.
  async function emaFor(existing, name, selection) {
    const raw = existing ? existing.ema : undefined;
    let prior;
    if (raw !== undefined && !validEma(raw)) {
      prior = existing.name === name ? raw : undefined;
    } else if (raw && raw.for_name === name) prior = raw;
    const pick = typeof selection === 'string' ? selection : '';
    if (!pick && prior !== undefined) return prior;
    let reg;
    try { reg = await eu.register({ start: false }); } catch { reg = null; }
    if (!name || !reg || reg.status !== 'ready') return prior;
    const groups = groupEmaCandidates(reg.catalogue.exact(name).candidates);
    const group = pick ? groups.find((g) => g.substances === pick) : (groups.length === 1 ? groups[0] : null);
    if (!group) return prior;
    const { revision, data_date: dataDate, sha256 } = reg.catalogue.source;
    return { for_name: name, substances: group.substances, revision, data_date: dataDate, sha256 };
  }

  async function create(body) {
    const input = sentFields(body);
    const schedule = scheduleToStore(input.schedule);
    const name = (input && input.name ? String(input.name) : '').trim();
    const dosage = input && input.dosage ? String(input.dosage) : '';
    const tzShiftPolicy = normalizeTzPolicy(input && input.tz_shift_policy);

    const all = await records.list(MEDICATION_RECORD_TYPE);
    assertNoDuplicate(all, name, dosage, null);
    const startCount = input && input.inventory_count !== undefined && input.inventory_count !== null
      ? Number(input.inventory_count) : null;
    if (startCount !== null && !(Number.isInteger(startCount) && startCount >= 0)) {
      throw Object.assign(new Error('inventory_count must be a whole number, 0 or more'), { code: 'invalid_count' });
    }

    const { rxcui, normalizedName } = await searchRxNorm(name);
    const ema = await emaFor(null, name, input && input.ema_substances);

    const nowMs = now();
    const record = {
      recordId: nextId(all, nowMs),
      clientTs: nowMs,
      deleted: false,
      name,
      dosage,
      schedule,
      archived: false,
      supplement: !!(input && input.supplement),
      start_date: courseEdge(input && input.start_date, '00:00', timeZone),
      end_date: courseEdge(input && input.end_date, '23:59', timeZone),
      rxcui: rxcui || '',
      normalized_name: normalizedName || '',
      inventory_count: startCount,
      pack_size: normalizePackSize(input && input.pack_size),
      tz_shift_policy: tzShiftPolicy,
      created_at: new Date(nowMs).toISOString(),
    };
    if (ema) record.ema = ema;
    const card_ts = (await records.put(MEDICATION_RECORD_TYPE, record))?.clientTs ?? nowMs;
    // Starting stock is the med's first count.
    if (record.inventory_count !== null) await stock.audit(record.recordId, record.inventory_count);
    await records.put(MEDSCHED_RECORD_TYPE, { ...medschedRecord(record.recordId, record, record.created_at, nowMs, 'base'), card_ts });

    return { id: record.recordId, status: 'created' };
  }

  // update changes only the fields the input names (bd med-f840: "raise the dose"
  // must not end a course's end date). null clears start_date, end_date and
  // pack_size; for the other fields it is the same as left out, and so is an
  // empty text in any field (bd med-6479: an assistant fills what it does not
  // use), but for dosage: the editor may clear that one.
  // The answer names what changed, from the stored row to the new one, and has
  // the stock (null = not tracked).
  // inventory_count is tracking, not a count (bd med-wi09.13): null
  // stops tracking; a number on an untracked med starts it at that count (an
  // audit); on a tracked med the number is ignored — the stock moves only
  // through the ledger (restock / stock-audit), so an editor that read the
  // count before a dose landed cannot set it back.
  async function update(id, body) {
    const input = sentFields(body);
    const all = await records.list(MEDICATION_RECORD_TYPE);
    const existing = all.find((m) => String(m.recordId) === String(id) && !m.deleted);
    if (!existing) throw notFound('medication not found');

    const name = String(input.name || '').trim() || existing.name || '';
    const dosage = String(input.dosage ?? existing.dosage ?? '');
    // Sent back as it is stored, it is not checked: archive and the editor send every field.
    const sentSchedule = input.schedule ?? existing.schedule;
    const schedule = sentSchedule === existing.schedule ? String(existing.schedule || '') : scheduleToStore(sentSchedule);
    const archived = !!(input.archived ?? existing.archived);
    // A kept policy is not checked: an odd imported one must not stop a new dosage.
    const tzShiftPolicy = (input.tz_shift_policy ?? null) === null ? existing.tz_shift_policy || 'flexible' : normalizeTzPolicy(input.tz_shift_policy);
    const start = input.start_date === undefined ? existing.start_date ?? null : courseEdge(input.start_date, '00:00', timeZone);
    const end = input.end_date === undefined ? existing.end_date ?? null : courseEdge(input.end_date, '23:59', timeZone);

    assertNoDuplicate(all, name, dosage, id);
    // One date sent has to fit the one that is kept. The editor sends both, and
    // stores them as entered.
    if ((input.start_date === undefined) !== (input.end_date === undefined) && start && end && Date.parse(end) < Date.parse(start)) {
      throw Object.assign(new Error(`Nothing was saved: the end date (${end}) would be before the start date (${start}). Send both dates.`), { code: 'bad_request', status: 400 });
    }

    const { rxcui, normalizedName, performed } = await searchRxNorm(name);
    const ema = await emaFor(existing, name, input.ema_substances);

    // An unchanged name keeps its saved US match only when no lookup ran (EU
    // register picked, no port) or it failed. A lookup that ran and found no
    // unique exact match clears it, so a wrong legacy approximate match heals
    // on an ordinary Save (5382c9aca); a changed name always takes the result
    // (bd med-3u28.2 ruling R1).
    const keepMatch = !performed && name.toLowerCase() === String(existing.name || '').trim().toLowerCase();

    const nowMs = now();
    // The end as stored, of a course that is over, stays as stored: widened to
    // the whole day it would bring that day's past doses back as due.
    const over = !!end && input.end_date === existing.end_date && Date.parse(end) < nowMs;
    const updated = {
      ...existing,
      clientTs: nowMs,
      name,
      dosage,
      schedule,
      archived,
      start_date: start,
      end_date: over ? existing.end_date : end,
      rxcui: keepMatch ? (existing.rxcui || '') : rxcui || '',
      normalized_name: keepMatch ? (existing.normalized_name || '') : normalizedName || '',
      tz_shift_policy: tzShiftPolicy,
    };
    if (ema !== undefined) updated.ema = ema; // a malformed falsy value stays as it was
    else delete updated.ema;
    const wantCount = Number(input.inventory_count);
    const wasTracked = existing.inventory_count !== null && existing.inventory_count !== undefined;
    const startTracking = input.inventory_count !== undefined && input.inventory_count !== null && !wasTracked;
    if (input.inventory_count === null) updated.inventory_count = null;
    else if (startTracking) {
      if (!Number.isInteger(wantCount) || wantCount < 0) {
        throw Object.assign(new Error('inventory_count must be a whole number, 0 or more'), { code: 'invalid_count' });
      }
      updated.inventory_count = wantCount;
    }
    if (input.supplement !== undefined && input.supplement !== null) {
      updated.supplement = !!input.supplement;
    }
    if (input.pack_size !== undefined) updated.pack_size = normalizePackSize(input.pack_size);
    const src = await stock.sources();
    const [was, is] = [existing, updated].map((m) => toResponse(m, src.intakes, src));
    // The stamp the card is stored with: not nowMs, nor that of its history row
    // (sync.js nextClientTs). The row names it (`card_ts`, historyRepairs above).
    const card_ts = (await records.put(MEDICATION_RECORD_TYPE, updated))?.clientTs ?? nowMs;
    if (startTracking) is.inventory_count = (await stock.audit(existing.recordId, wantCount)).inventory_count;
    const said = (v) => (v === '' ? null : v ?? null); // an empty text and a missing one are the same
    const changed = UPDATE_FIELDS.map((field) => ({ field, old: said(was[field]), new: said(is[field]) }))
      .filter((c) => c.old !== c.new);
    if ((existing.schedule || '') !== schedule || (existing.tz_shift_policy || 'flexible') !== tzShiftPolicy) {
      // Floored backfill of the pre-history generation (no-op when the base
      // row already exists), then the edit itself at a real stamp.
      await records.putIfAbsent(MEDSCHED_RECORD_TYPE, { ...medschedRecord(existing.recordId, existing, existing.created_at, 0, 'base'), card_ts: existing.clientTs });
      const evidence = records.listRaw ? await records.listRaw(INTAKE_RECORD_TYPE) : await records.list(INTAKE_RECORD_TYPE);
      const entries = boundary({
        oldGen: { timeZone, medications: [existing] },
        newGen: { timeZone, medications: [updated] },
        switchAt: nowMs,
        evidence,
        ...(await loadHistory(records)),
      });
      await records.put(MEDSCHED_RECORD_TYPE, { ...medschedRecord(existing.recordId, updated, new Date(nowMs).toISOString(), nowMs, undefined, entries), card_ts });
    }
    if (archived !== !!existing.archived) {
      // The archive flip is history too (bd med-wi09.12): doses are derived,
      // so this row is what cancels the open ones and keeps the archived days
      // empty (lineage.js regenerate; stored open rows: medintake.js
      // projectOccurrences). Never a tombstone per stored dose: that would also
      // delete a Take another device has not synced yet (bd med-2ss1).
      // Un-archiving a med archived before these rows existed first records
      // that archive, at the med's last write.
      const own = (await records.list(MEDSCHED_RECORD_TYPE)).filter((h) => String(h.medication_id) === String(existing.recordId));
      if (!archived && !own.some((h) => h.archived === true)) {
        const atMs = Number.isFinite(existing.clientTs) && existing.clientTs > 0 ? Math.min(existing.clientTs, nowMs - 1) : 0;
        await records.put(MEDSCHED_RECORD_TYPE, { ...medschedRecord(existing.recordId, existing, new Date(atMs).toISOString(), nowMs, undefined), archived: true, card_ts: existing.clientTs });
      }
      await records.put(MEDSCHED_RECORD_TYPE, { ...medschedRecord(existing.recordId, updated, new Date(nowMs).toISOString(), nowMs, undefined), archived, card_ts });
    }

    return { status: 'updated', changed, inventory_count: is.inventory_count ?? null };
  }

  // Writes what historyRepairs finds and returns how many rows. `steady` is
  // asked right before the write, whether the rows it was found in still stand;
  // a no writes nothing. Never called from a read (apishim.js repairHistory).
  async function repairHistory(steady = async () => true) {
    const [medications, scheds, transitions] = await Promise.all(
      [MEDICATION_RECORD_TYPE, MEDSCHED_RECORD_TYPE, 'tztransition'].map((type) => records.list(type)),
    );
    const found = { medications, scheds, transitions, timeZone, nowMs: now() };
    if (historyRepairs(found).length === 0) return 0; // the usual answer, without the doses
    const rows = historyRepairs({ ...found, evidence: await records.listRaw(INTAKE_RECORD_TYPE) });
    if (!(await steady())) return 0;
    // Derived, so at the floor (CLAUDE.md rule 12).
    for (const row of rows) await records.putIfAbsent(MEDSCHED_RECORD_TYPE, row);
    return rows.length;
  }

  // remove mirrors handleDeleteMedication: only archived medications can be
  // hard-deleted, and only if no answered dose (taken, skipped, a manual log)
  // references them. Open rows stay stored, hidden by the projection: a
  // tombstone would delete another device's Take too (bd med-2ss1).
  async function remove(id) {
    const all = await records.list(MEDICATION_RECORD_TYPE);
    const med = all.find((m) => String(m.recordId) === String(id) && !m.deleted);
    if (!med) throw notFound('medication not found');
    if (!med.archived) {
      const err = new Error('Cannot delete active medication. Archive it first.');
      err.code = 'not_archived';
      throw err;
    }

    const intakes = await records.list(INTAKE_RECORD_TYPE);
    const hasHistory = intakes.some((i) => !i.deleted && String(i.medication_id) === String(id)
      && (i.status === 'TAKEN' || i.status === 'SKIPPED' || String(i.recordId).startsWith('intake-manual-')));
    if (hasHistory) {
      const err = new Error('Cannot delete medication with intake history');
      err.code = 'has_intake_history';
      throw err;
    }

    await records.del(MEDICATION_RECORD_TYPE, id);
    // Its schedule history goes with it: nothing dangles in an export.
    for (const type of [MEDSCHED_RECORD_TYPE, STOCK_RECORD_TYPE]) {
      for (const h of await records.list(type)) {
        if (!h.deleted && String(h.medication_id) === String(id)) await records.del(type, h.recordId);
      }
    }
  }

  // list mirrors handleList's `?archived=true` query flag and
  // repo.go's List's `ORDER BY m.name ASC` (binary/ordinal, not locale-aware).
  async function list({ archived = false } = {}) {
    const all = await records.list(MEDICATION_RECORD_TYPE);
    const src = await stock.sources();
    return all
      .filter((m) => !m.deleted && (archived || !m.archived))
      .slice()
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((m) => toResponse(m, src.intakes, src));
  }

  async function get(id) {
    const all = await records.list(MEDICATION_RECORD_TYPE);
    const med = all.find((m) => String(m.recordId) === String(id) && !m.deleted);
    if (!med) return null;
    const src = await stock.sources();
    return toResponse(med, src.intakes, src);
  }

  // POST /restock — a refill row in the stock ledger (stock.js). An untracked
  // med starts tracking at that amount, like the old COALESCE-to-0 restock.
  async function restock(medId, quantity, note, saidAt) {
    return stock.refill(medId, quantity, note, saidAt);
  }

  // POST /stock-audit — a count: the new starting point for the stock.
  async function stockAudit(medId, count, saidAt) {
    return stock.audit(medId, count, saidAt);
  }

  // listRestocks mirrors handleListRestocks: newest-first for one medication —
  // the ledger's refills plus older clients' restock rows, in the restock shape.
  async function listRestocks(medId) {
    const { stock: rows, restocks } = await stock.sources();
    const refills = rows
      .filter((r) => !r.deleted && r.kind === 'refill' && String(r.medication_id) === String(medId))
      .map((r) => ({
        recordId: r.recordId, medication_id: r.medication_id, quantity: r.n, note: r.note, restocked_at: r.at,
      }));
    return restocks
      .filter((r) => !r.deleted && String(r.medication_id) === String(medId))
      .concat(refills)
      .sort((a, b) => Date.parse(b.restocked_at) - Date.parse(a.restocked_at))
      .map(toRestockResponse);
  }

  // listLowStock mirrors handleGetLowStock: ListLowOnStock + days_remaining
  // enrichment, both ported to medschedule.js.
  async function listLowStock(daysThreshold = DEFAULT_LOW_STOCK_THRESHOLD_DAYS) {
    const all = await records.list(MEDICATION_RECORD_TYPE);
    const src = await stock.sources();
    const meds = withDerivedStock(all.filter((m) => !m.deleted), src);
    const nowMs = now();
    const low = listLowOnStock(meds, nowMs, daysThreshold);
    const byId = new Map(all.map((m) => [String(m.recordId), m]));
    return low.map((m) => {
      const resp = toResponse(byId.get(String(m.recordId)), src.intakes, src);
      const daysRemaining = getDaysOfStockRemaining(m);
      if (daysRemaining !== null && daysRemaining !== undefined) resp.days_remaining = daysRemaining;
      return resp;
    });
  }

  return {
    create, update, repairHistory, remove, list, get, restock, stockAudit, listRestocks, listLowStock, rxCheck, emaCheck,
  };
}
