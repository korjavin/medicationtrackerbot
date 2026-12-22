// Dose lineage across a timezone change or a schedule edit (bd med-wi09.10,
// epic med-wi09 Phase 2 (b)). Pure: no records port except loadLineage.
//
// boundary({oldGen, newGen, switchAt, evidence}) pairs the two generations'
// occurrences over ±36 h around the switch (wide enough for UTC+14 ↔ UTC−12).
// A logical slot is (med, HH:MM, old-epoch local date); its old instant pairs
// with the new generation's occurrence at the same HH:MM on the same local
// date (in the new zone). Per slot, in order:
//   1. the old instant has evidence (TAKEN / SKIPPED / tombstone) → keep it,
//      no replacement (the partner is cancelled, aliased to the kept dose);
//   2. old instant before the switch → keep old (it was real);
//   3. new instant after the switch → old cancelled, replacement = new;
//   4. else (old after, new before) → keep old.
// On the switch's own local date, the slots with no same-time partner pair by
// order (k-th old ↔ k-th new by time): logged, the old dose stays and its
// partner is cancelled into it; untaken, the old one is cancelled and its
// partner replaces it, even at an instant already past; an unpartnered old
// slot is cancelled unless logged. On a later date an old slot with no
// same-time partner is cancelled; its replacement is the first new occurrence
// after it on the same old-zone local date, else none.
// An old slot that an earlier stored boundary (`lineage`, its alias table)
// already cancelled into a dose with evidence is that dose's alias (bd
// med-sogi): it pairs like a logged one, but it and its partner are both
// cancelled into the dose, never kept: a `kept` id leaves the table
// (lineageTable), which would open it. When the new generation has the dose's
// own instant on the alias's local date, that is its partner, whatever the time
// order. Back in the zone the dose was logged in, the dose's date there counts
// for it and for the slot linked to it last (bd med-is5q). A link between two
// slots of the old schedule is stale (an older app left it) and makes no alias.
// Every new slot that stands while the table still says it is another dose, or
// none, is stored as `kept`, unless it is a replacement (freed as such) (bd
// med-mvvg). One exception: a logged dose answers one slot, so when nothing
// else in this change answers it, the slot at its alias stays that alias.
// A time put back the day it was removed is the same dose again, also when it
// is already past (undoneToday).
// Output per med: {medId, kept, cancelled, replacement} — `replacement` maps
// every cancelled occId to its canonical occId (null = no replacement). It is
// stored on the tztransition / medsched record at approve/edit time; the
// projection resolves evidence through it (applyLineage), never by nearness.
//
// ponytail: an APPROVED plan still in progress when the zone changes again is
// not part of oldGen (its steps are not paired); the newer plan's steps are.
import {
  parseSchedule, parseTimeOfDay, localDateParts, localDateTimeParts, localWallToUtcMs, sortByEffective,
} from './medschedule.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const LINEAGE_WINDOW_MS = 36 * HOUR_MS;
const PREVIEW_AHEAD_MS = 48 * HOUR_MS;

const sameMed = (a, b) => String(a) === String(b);
const pad2 = (n) => String(n).padStart(2, '0');
// Same id as medintake.js's slotId — the deterministic intake id.
const slotId = (medId, ms) => `intake-${medId}-${Math.floor(ms / 1000)}`;
const SLOT_RE = /^intake-(.+)-(\d+)(?:-tz_step)?$/;

// Stored intake rows (RAW, tombstones included) → slot id → evidence. Keyed by
// (med, scheduled second), not recordId: an imported tz_step row carries a
// `-tz_step` suffix. Manual logs are not slots.
export function evidenceMap(intakes = []) {
  const ev = new Map();
  for (const i of intakes) {
    if (!i || i.deleted || (i.status !== 'TAKEN' && i.status !== 'SKIPPED')) continue;
    if (String(i.recordId).startsWith('intake-manual-')) continue;
    const ms = Date.parse(i.scheduled_at);
    if (Number.isFinite(ms)) ev.set(slotId(i.medication_id, ms), i.status === 'TAKEN' ? 'taken' : 'skipped');
  }
  for (const i of intakes) {
    if (!i || !i.deleted || String(i.recordId).startsWith('intake-manual-')) continue;
    const m = SLOT_RE.exec(String(i.recordId));
    if (m && !ev.has(`intake-${m[1]}-${m[2]}`)) ev.set(`intake-${m[1]}-${m[2]}`, 'tombstone');
  }
  return ev;
}

// A generation's occurrences in [fromMs, toMs]: normal slots in gen.timeZone
// (wall clock via localWallToUtcMs — the planner's own DST policy, so the ids
// match the materializer's), and gen.steps (a tz plan) in place of a med's
// normal slots up to its last step, as planDosesWithTzPlan does.
function occurrences(gen, fromMs, toMs) {
  const tz = gen.timeZone;
  const steps = Array.isArray(gen.steps) ? gen.steps : [];
  const start = localDateParts(fromMs - DAY_MS, tz);
  const days = Math.ceil((toMs - fromMs) / DAY_MS) + 3;
  const out = [];
  for (const med of gen.medications || []) {
    if (!med || med.deleted || med.archived) continue;
    const cfg = parseSchedule(med.schedule);
    if (!cfg || cfg.type === 'as_needed') continue;
    const medId = med.recordId ?? med.id;
    const startMs = med.start_date ? Date.parse(med.start_date) : -Infinity;
    const endMs = med.end_date ? Date.parse(med.end_date) : Infinity;
    const inRange = (at) => at >= fromMs && at <= toMs && at >= startMs && at <= endMs;
    const own = steps.filter((s) => sameMed(s.medicationId, medId));
    const lastStep = own.reduce((m, s) => Math.max(m, s.scheduledAtMs), -Infinity);
    for (let d = 0; d < days; d++) {
      const day = new Date(Date.UTC(start.year, start.month - 1, start.day + d));
      if (cfg.type === 'weekly' && !cfg.days.includes(day.getUTCDay())) continue;
      for (const t of cfg.times) {
        const hm = parseTimeOfDay(t);
        if (!hm) continue;
        const at = localWallToUtcMs(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hm.hour, hm.minute), tz);
        if (!inRange(at) || at <= lastStep) continue;
        out.push({
          occId: slotId(medId, at), medId, at, tz, localDate: day.toISOString().slice(0, 10), localTime: t, source: 'schedule',
        });
      }
    }
    for (const s of own) {
      if (!inRange(s.scheduledAtMs)) continue;
      const p = localDateTimeParts(s.scheduledAtMs, tz);
      out.push({
        occId: slotId(medId, s.scheduledAtMs),
        medId,
        at: s.scheduledAtMs,
        tz,
        localDate: `${p.year}-${pad2(p.month)}-${pad2(p.day)}`,
        localTime: `${pad2(p.hour)}:${pad2(p.minute)}`,
        source: 'tz_step',
        stepNumber: s.stepNumber,
        totalSteps: s.totalSteps,
        ...(s.note ? { note: s.note } : {}),
      });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

function localDateIn(ms, tz) {
  const p = localDateParts(ms, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

// The past slots a schedule edit brings back (bd med-mvvg): real doses, still
// open when the edit's local day began, that a change made since cancelled with
// no replacement. A time that was never asked for, or was removed on an earlier
// day, is not one.
// Only the edit passes `history`; a zone change puts no time back.
function undoneToday(history, lineage, switchAt, { timeZone, medications }) {
  if (!history) return new Set();
  const day = localDateIn(switchAt, timeZone);
  const { scheds, transitions } = history;
  const before = lineageTable([...transitions, ...scheds].filter((r) => localDateIn(Date.parse(r.switch_at ?? r.from), timeZone) !== day));
  const gone = (table, id) => table.has(id) && canonical(table, id) === null;
  return new Set(regenerate({
    medications, scheds, transitions, timeZone, fromMs: switchAt - LINEAGE_WINDOW_MS, toMs: switchAt, nowMs: switchAt,
  }).map((o) => o.occId).filter((id) => gone(lineage, id) && !gone(before, id)));
}

// Decides every slot; marks olds/news in place.
function resolve({
  oldGen, newGen, switchAt, evidence = [], lineage = new Map(), history = null,
  fromMs = switchAt - LINEAGE_WINDOW_MS, toMs = switchAt + LINEAGE_WINDOW_MS,
}) {
  const ev = evidenceMap(evidence);
  // The logged dose an open slot id already stands for, or null.
  const loggedAs = (id) => {
    const k = ev.has(id) ? null : canonical(lineage, id);
    return k && ev.has(k) ? k : null;
  };
  // Past the window only two kinds count: a logged dose's alias (one logged
  // early and then moved across the date line sits there), so `added` can tell
  // every slot that stands from one that is still an alias; and an earlier
  // boundary's replacement, which this one must settle too: left out, its
  // cancelled slot would come back in its place.
  const replacements = new Set(lineage.values());
  const oldAll = occurrences(oldGen, fromMs, toMs + 2 * DAY_MS);
  const olds = oldAll.filter((o) => o.at <= toMs || loggedAs(o.occId) || replacements.has(o.occId));
  // Two days of slack each side: the same wall time on the same local date can
  // sit up to 26 h away in the other zone (UTC+14 ↔ UTC−12), and a fallback
  // replacement may lie past the window's edge.
  const news = occurrences(newGen, fromMs - 2 * DAY_MS, toMs + 2 * DAY_MS);
  const used = new Set();
  // Back in the zone a dose was logged in (its row's tz), the dose and the slot
  // linked to it last pair by the dose's date there. In the zone left
  // behind its instant can be the next date (Apia, for a dose of Pago Pago), and
  // the next date's dose at home would be cancelled into it (bd med-is5q).
  const homeDates = new Map(oldGen.timeZone === newGen.timeZone ? [] : evidence
    .filter((i) => i && i.tz === newGen.timeZone && Number.isFinite(Date.parse(i.scheduled_at)) && !String(i.recordId).startsWith('intake-manual-'))
    .map((i) => [slotId(i.medication_id, Date.parse(i.scheduled_at)), localDateIn(Date.parse(i.scheduled_at), i.tz)]));
  const dateOf = (o) => o.homeDate || o.localDate;
  const key = (o) => `${o.medId}|${o.localTime}|${dateOf(o)}`;
  const byKey = new Map(news.map((n) => [key(n), n]));
  const cancelNew = (n, keptOld) => {
    n.state = 'cancelled';
    n.replacement = keptOld.alias || keptOld.occId;
    keptOld.partnerAt = n.at;
  };
  // Two slots of one schedule are two doses: when the logged dose is itself an
  // old slot, the link to it is a stale one (an older app wrote it).
  const oldIds = new Set(oldAll.map((o) => o.occId));
  // One logged dose answers one slot: of several old slots linked to it, the
  // one linked last.
  const linked = new Map([...lineage.keys()].filter((id) => oldIds.has(id)).map((id) => [loggedAs(id), id]));
  for (const o of olds) {
    o.evidence = ev.get(o.occId) || null;
    o.alias = loggedAs(o.occId);
    if (oldIds.has(o.alias)) o.alias = null;
    const home = (o.evidence || o.alias) && homeDates.get(o.alias || o.occId);
    if (home && o.alias && linked.get(o.alias) !== o.occId) {
      o.state = 'alias';
      continue;
    }
    if (home && home !== o.localDate) o.homeDate = home;
    const own = o.alias && !used.has(o.alias) && news.find((n) => n.occId === o.alias && n.localDate === dateOf(o));
    if (!own) continue;
    used.add(own.occId);
    own.state = 'alias';
    o.state = 'alias';
    o.partnerAt = own.at;
  }

  const switchDate = localDateIn(switchAt, oldGen.timeZone);
  const editDay = [];
  // Those with a home date first: an untaken slot must not take their partner.
  for (const o of [...olds.filter((x) => x.homeDate), ...olds.filter((x) => !x.homeDate)]) {
    if (o.state) continue;
    let n = byKey.get(key(o));
    if (n && used.has(n.occId)) n = null;
    if (!n && !o.homeDate && o.localDate === switchDate) {
      editDay.push(o);
      continue;
    }
    if (n) used.add(n.occId);
    if (o.alias) {
      o.state = 'alias';
      if (n) cancelNew(n, o);
    } else if (n && n.occId === o.occId) {
      o.state = 'kept';
      n.state = 'kept';
    } else if (o.evidence || o.at < switchAt) {
      o.state = 'kept';
      if (n) cancelNew(n, o);
    } else if (n && n.at >= switchAt) {
      o.state = 'cancelled';
      o.replacement = n.occId;
      n.state = 'kept';
      n.replaces = o.occId;
    } else if (n) {
      o.state = 'kept';
      cancelNew(n, o);
    }
  }
  // The switch's own local date (bd med-wi09.12 N1): the slots left without a
  // same-time partner pair by order — the k-th old with the k-th new of that
  // date, both by time (08:00/20:00 → 09:00/21:00: 08↔09, 20↔21). Logged, the
  // old dose stands and its partner is cancelled into it; untaken, the old one
  // is cancelled and its partner is the dose, even when its instant is already
  // past (a forgotten dose stays due). An old slot with no partner is
  // cancelled unless logged; a new one with none exists from the switch on.
  const editMeds = new Map();
  for (const o of editDay) {
    const k = String(o.medId);
    if (!editMeds.has(k)) editMeds.set(k, []);
    editMeds.get(k).push(o);
  }
  for (const group of editMeds.values()) {
    const partners = news.filter((x) => !used.has(x.occId) && sameMed(x.medId, group[0].medId)
      && localDateIn(x.at, oldGen.timeZone) === switchDate);
    group.forEach((o, k) => {
      const n = partners[k];
      o.paired = true;
      if (n) used.add(n.occId);
      if (o.evidence || o.alias) {
        o.state = o.alias ? 'alias' : 'kept';
        if (n) cancelNew(n, o);
      } else {
        o.state = 'cancelled';
        o.replacement = n ? n.occId : null;
        if (n) {
          n.state = 'kept';
          n.replaces = o.occId;
        }
      }
    });
  }
  for (const o of olds) {
    if (o.state) continue;
    const n = news.find((x) => !used.has(x.occId) && sameMed(x.medId, o.medId) && x.at > o.at && x.at >= switchAt
      && localDateIn(x.at, oldGen.timeZone) === o.localDate);
    o.state = 'cancelled';
    o.replacement = n ? n.occId : null;
    if (n) {
      used.add(n.occId);
      n.state = 'kept';
      n.replaces = o.occId;
    }
  }
  // A new-only occurrence exists from the switch on; before it, it never did.
  // One put back the day it was removed did.
  const undone = undoneToday(history, lineage, switchAt, newGen);
  for (const n of news) if (!n.state && (n.at >= switchAt || undone.has(n.occId))) n.state = 'kept';
  // One id is one instant (intake-<med>-<sec>), so two slots can't share one.
  // Times 08:00 + 11:00 moving UTC → UTC+3 put the new 11:00 on the kept old
  // 08:00's instant: the 11:00 slot keeps its old instant instead of folding
  // into the 08:00 dose. And an instant standing on either side is never
  // cancelled by the other.
  const keptOld = new Set(olds.filter((o) => o.state === 'kept').map((o) => o.occId));
  for (const o of olds) {
    if (o.state !== 'cancelled' || !keptOld.has(o.replacement)) continue;
    o.state = 'kept';
    delete o.replacement;
  }
  const standing = new Set([...olds, ...news].filter((o) => o.state === 'kept').map((o) => o.occId));
  for (const o of [...olds, ...news]) if (o.state === 'cancelled' && standing.has(o.occId)) o.state = 'kept';
  // A logged dose answers exactly one slot: its own, else one cancelled into
  // it, else the first that stands at an alias of it.
  const answered = new Set([...oldIds, ...news.map((n) => n.occId), ...news.filter((n) => n.state === 'cancelled').map((n) => n.replacement)]);
  for (const n of news) {
    if (n.replaces && !olds.some((o) => o.occId === n.replaces && o.state === 'cancelled')) delete n.replaces;
    if (n.state !== 'kept' || !lineage.has(n.occId) || ev.has(n.occId) || (n.at < switchAt && !undone.has(n.occId))) continue;
    const dose = !n.replaces && loggedAs(n.occId);
    if (dose && !answered.has(dose)) {
      answered.add(dose);
      n.state = 'alias';
    } else n.added = true; // stands, but the table still says it is another dose, or none
  }
  // The row names an alias this change decided, unless its id stands.
  for (const o of olds) {
    if (o.state !== 'alias' || o.partnerAt === undefined || standing.has(o.occId)) continue;
    o.state = 'cancelled';
    o.replacement = o.alias;
  }
  // Worth listing: what stands from the switch on, or what cancels a twin
  // that would have stood from it.
  for (const o of olds) o.shown = !o.alias && (o.at >= switchAt || (o.partnerAt ?? -Infinity) >= switchAt || !!o.paired);
  return { olds, news };
}

export function boundary(args) {
  const { olds, news } = resolve(args);
  const meds = new Map();
  const entry = (medId) => {
    const k = String(medId);
    if (!meds.has(k)) meds.set(k, { medId, kept: [], cancelled: [], replacement: {} });
    return meds.get(k);
  };
  for (const o of olds) {
    if (o.state === 'kept' && o.shown) entry(o.medId).kept.push(o.occId);
  }
  for (const o of [...olds, ...news]) {
    if (o.state !== 'cancelled') continue;
    entry(o.medId).cancelled.push(o.occId);
    entry(o.medId).replacement[o.occId] = o.replacement;
  }
  // The row as written, not n.replaces: an id cancelled on both sides (an old
  // slot and a new one at one instant) keeps one replacement of the two.
  const named = new Set([...meds.values()].flatMap((e) => [...e.kept, ...Object.values(e.replacement)]));
  const added = news.filter((n) => n.added);
  for (const n of added) if (!named.has(n.occId)) entry(n.medId).kept.push(n.occId);
  return [...meds.values()].filter((e) => e.cancelled.length > 0 || added.some((n) => sameMed(n.medId, e.medId)));
}

// MT7 preview: Before (current zone/schedule) and After (if applied) for the
// next 48 h from the switch. Before marks `moves` (same wall time, new
// instant), `cancelled`, or `kept` (has evidence); After marks `moved` /
// `replaces` (naming the cancelled occId) or `kept`. An old dose already
// logged that cancels its new twin shows in both lists even though it is in
// the past — "Taken · kept", no replacement.
export function transitionPreview(args) {
  const toMs = args.switchAt + PREVIEW_AHEAD_MS;
  const { olds, news } = resolve({ ...args, toMs });
  const byId = new Map(olds.map((o) => [o.occId, o]));
  const newById = new Map(news.map((n) => [n.occId, n]));
  const row = (o, mark, extra) => {
    const out = {
      occId: o.occId,
      medId: o.medId,
      plannedAt: new Date(o.at).toISOString(),
      tz: o.tz,
      localDate: o.localDate,
      localTime: o.localTime,
      source: o.source,
      mark,
      ...extra,
    };
    if (o.evidence) out.evidence = o.evidence;
    if (o.stepNumber) Object.assign(out, { stepNumber: o.stepNumber, totalSteps: o.totalSteps });
    if (o.note) out.stepNote = o.note;
    return out;
  };
  const before = olds.filter((o) => o.shown).map((o) => {
    if (o.state === 'cancelled') {
      const r = o.replacement && newById.get(o.replacement);
      return row(o, r && r.localTime === o.localTime ? 'moves' : 'cancelled', { replacement: o.replacement });
    }
    return row(o, o.evidence ? 'kept' : null);
  });
  const keptOlds = olds.filter((o) => o.state === 'kept' && o.shown);
  const keptIds = new Set(keptOlds.map((o) => o.occId));
  const after = keptOlds.map((o) => row(o, o.evidence ? 'kept' : null))
    .concat(news.filter((n) => n.state === 'kept' && (n.at >= args.switchAt || n.replaces) && n.at <= toMs && !keptIds.has(n.occId)).map((n) => {
      if (!n.replaces) return row(n, null);
      const was = byId.get(n.replaces);
      return row(n, was && was.localTime === n.localTime ? 'moved' : 'replaces', { replaces: n.replaces });
    }))
    .sort((a, b) => Date.parse(a.plannedAt) - Date.parse(b.plannedAt));
  return { before, after };
}

// Every stored boundary, in effective order, folded into one alias table
// cancelledOccId → canonical occId | null. A later boundary that keeps or
// replaces INTO an id revives it (back-and-forth zone changes), so a newer
// decision always wins over an older one.
export function lineageTable(historyRows = []) {
  const rows = historyRows
    .filter((r) => r && !r.deleted && Array.isArray(r.boundary))
    .map((r) => ({ t: Date.parse(r.switch_at ?? r.from), r }))
    .sort((a, b) => (a.t - b.t) || (String(a.r.recordId) < String(b.r.recordId) ? -1 : 1));
  const table = new Map();
  for (const { r } of rows) {
    for (const e of r.boundary) {
      for (const id of e.kept || []) table.delete(id);
      for (const [c, k] of Object.entries(e.replacement || {})) {
        if (k) table.delete(k);
        table.set(c, k ?? null);
      }
    }
  }
  return table;
}

// The stored rows and their table, as boundary() takes them.
export async function loadHistory(records) {
  const [transitions, scheds] = await Promise.all([records.list('tztransition'), records.list('medsched')]);
  return { history: { transitions, scheds }, lineage: lineageTable([...transitions, ...scheds]) };
}

export async function loadLineage(records) {
  return (await loadHistory(records)).lineage;
}

// Regenerated occurrences (bd med-wi09.12): the doses the schedule in force at
// each instant produced over [fromMs, toMs]. History (tztransition + medsched)
// cuts the range into segments at every change; a segment is planned with the
// zone, each med's schedule and the tz-plan steps in force at its start. An
// old-generation instant a boundary KEPT past its switch (rule 4: old after the
// switch, new before it) is regenerated as well — the segment split alone would
// drop it. Past instants only, plus those kept ones (they can sit up to the
// window ahead of a switch); the forecast owns the rest of the future. A med
// regenerates nothing before its created_at. Tombstones and evidence are the
// projection's business, not this function's.
// ponytail: cost grows with days since the ledger cut (one Intl pass per slot);
// memoize on the records change count if a long-lived vault makes it show.
//
// `tzPlan` (the current APPROVED plan, or null) adds its steps from its
// approval on: a plan approved before history existed has no tztransition
// carrying them.
export function regenerate({
  medications = [], scheds = [], transitions = [], timeZone, fromMs, toMs, nowMs, tzPlan = null,
}) {
  const plan = tzPlan && tzPlan.status === 'APPROVED' && Array.isArray(tzPlan.steps) ? tzPlan : null;
  const planFrom = plan ? (Date.parse(plan.approved_at || plan.created_at) || 0) : Infinity;
  const end = Math.min(toMs, nowMs + LINEAGE_WINDOW_MS);
  if (!(Number.isFinite(fromMs) && end >= fromMs)) return [];
  const tr = sortByEffective(transitions, 'switch_at');
  // A medicine a Merge across zones added (vault.js mergeAcrossZones, bd
  // med-1kro) has no slots before the regen_floor of its newest such row, and from
  // there on that row's schedule: it counts from its floor, in its place by `from`.
  const sc = sortByEffective(scheds, 'from').map((h) => (h.regen_floor ? { ...h, from: h.regen_floor } : h));
  // `kept`: old instants a boundary kept past its switch; `targets`: new
  // instants a boundary named as a replacement — on the edit day one can lie
  // before the switch (an untaken 08:00 replaced by 09:00 at 10:00), where the
  // segment split alone would never plan it.
  const kept = new Map(); // id → the switches that kept it
  const targets = new Set();
  for (const r of [...tr, ...sc]) {
    for (const e of Array.isArray(r.boundary) ? r.boundary : []) {
      for (const id of e.kept || []) kept.set(id, (kept.get(id) || new Set()).add(Date.parse(r.switch_at ?? r.from)));
      for (const id of Object.values(e.replacement || {})) if (id) targets.add(id);
    }
  }
  // Segments start one window early: a kept old-generation instant inside
  // [fromMs, end] can come from a switch up to the window before fromMs, and
  // only the pre-switch generation enumerates it.
  // They also run one window past `end`: a switch just after the range can
  // name a replacement inside it (the edit-day pairing, before the switch).
  const start = fromMs - LINEAGE_WINDOW_MS;
  const reach = end + LINEAGE_WINDOW_MS;
  // planFrom bounds a segment too (Archie 4934): a plan approved before
  // tztransition rows carried steps has no transition at its approval, and a
  // segment straddling it would drop the steps and plan the normal doses.
  const changes = [...tr.map((r) => Date.parse(r.switch_at)), ...sc.map((r) => Date.parse(r.from)), planFrom]
    .filter((t) => t > start && t <= reach);
  const bounds = [start, ...[...new Set(changes)].sort((a, b) => a - b), reach + 1];
  const lastAt = (rows, key, at) => rows.filter((r) => Date.parse(r[key]) <= at).pop();
  const floorMs = new Map(medications.map((m) => {
    const id = m.recordId ?? m.id;
    const merged = sc.filter((h) => h.regen_floor && sameMed(h.medication_id, id)).pop(); // the newest row, not the latest floor
    return [String(id), Math.max(m.created_at ? Date.parse(m.created_at) : -Infinity, merged ? Date.parse(merged.regen_floor) : -Infinity)];
  }));
  // Archiving (medications.js writes a medsched row with `archived` at each
  // flip) cancels every open dose of the med, as the old archive path
  // tombstoned every PENDING row, and nothing is due while archived. A
  // regenerated occurrence is open by definition (a stored row would occupy
  // its id), so: dropped when the med is archived at its instant or archived
  // again later. A med archived before these rows existed has none: all of
  // its occurrences go while it stays archived.
  const archiveRows = new Map(medications.map((m) => [String(m.recordId ?? m.id),
    sc.filter((h) => sameMed(h.medication_id, m.recordId ?? m.id) && typeof h.archived === 'boolean')]));
  const archivedFor = new Map(medications.map((m) => [String(m.recordId ?? m.id), !!m.archived]));
  const cancelledByArchive = (o) => {
    const rows = archiveRows.get(String(o.medId)) || [];
    if (rows.length === 0) return archivedFor.get(String(o.medId)) === true;
    const at = lastAt(rows, 'from', o.at);
    return (at && at.archived) || rows.some((h) => h.archived && Date.parse(h.from) > o.at);
  };
  const out = new Map();
  const planned = [];
  for (let s = 0; s < bounds.length - 1; s++) {
    const [a, b] = [bounds[s], bounds[s + 1]];
    const t = lastAt(tr, 'switch_at', a);
    const steps = new Map();
    for (const st of [...(t && Array.isArray(t.steps) ? t.steps : []), ...(a >= planFrom ? plan.steps : [])]) {
      steps.set(`${st.medicationId}-${st.scheduledAtMs}`, st);
    }
    const gen = {
      timeZone: t ? t.new_tz : (tr[0] ? tr[0].old_tz : timeZone),
      steps: [...steps.values()],
      medications: medications.map((m) => {
        const own = sc.filter((h) => sameMed(h.medication_id, m.recordId ?? m.id));
        const h = lastAt(own, 'from', a) || own[0];
        return h ? { ...m, schedule: h.schedule, tz_shift_policy: h.tz_shift_policy } : m;
      }),
    };
    const occ = occurrences(gen, a - LINEAGE_WINDOW_MS, Math.min(b - 1 + LINEAGE_WINDOW_MS, end));
    // A slot of the switch's own new schedule needs no name: that schedule lists
    // it while it is in force. Named, it would outlive a later change that never
    // judged it (another device's edit, an archive) (bd med-mvvg).
    for (const o of occ) if (o.at >= a) kept.get(o.occId)?.delete(a);
    planned.push([a, b, occ]);
  }
  for (const [a, b, occ] of planned) {
    for (const o of occ) {
      const inSegment = o.at >= a && o.at < b && o.at <= nowMs;
      const named = kept.get(o.occId)?.size > 0 || (targets.has(o.occId) && o.at <= nowMs);
      if (o.at < fromMs || o.at > end || !(inSegment || named) || out.has(o.occId)) continue;
      if (o.at < (floorMs.get(String(o.medId)) ?? -Infinity) || cancelledByArchive(o)) continue;
      out.set(o.occId, o);
    }
  }
  return [...out.values()].sort((x, y) => x.at - y.at);
}

// The zone of each past local day, for an account with no tztransition
// history (bd med-wi09.12, Archie's rule): never the device clock. A day with
// tz-stamped evidence (acted() stamps `tz`) is that zone — the newest row wins;
// a day without carries the zone of the nearest earlier evidence row; before
// any, `timeZone` (the pinned zone, else the tracked one). Rows without `tz`
// (an old client's) name no zone. Returned as in-memory pseudo-transitions at
// local midnight wherever the zone changes — no boundary, no steps, never
// written. `nextAt`: the first tz-stamped instant still ahead of nowMs — the
// answer holds until then (or the next write). `items` are intake rows, or a
// caller's cache entries read through `rowOf` / `msOf` / `localDateOf`.
export function evidenceTransitions(intakes, timeZone, fromMs, nowMs, {
  rowOf = (x) => x, msOf = (x) => Date.parse(x.scheduled_at), localDateOf = (x, ms) => localDateIn(ms, rowOf(x).tz),
} = {}) {
  const days = new Map();
  let before = null;
  let nextAt = Infinity;
  for (const x of intakes) {
    const i = rowOf(x);
    if (!i || i.deleted || !i.tz || String(i.recordId).startsWith('intake-manual-')) continue;
    const ms = msOf(x);
    if (!Number.isFinite(ms)) continue;
    if (ms > nowMs) {
      if (ms < nextAt) nextAt = ms;
      continue;
    }
    const ts = i.clientTs || 0;
    if (ms < fromMs) {
      if (!before || ms > before.ms) before = { ms, tz: i.tz };
      continue;
    }
    const date = localDateOf(x, ms);
    const cur = days.get(date);
    if (!cur || ts > cur.ts) days.set(date, { tz: i.tz, ts, date });
  }
  const transitions = [];
  let zone = before ? before.tz : timeZone;
  for (const d of [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    if (d.tz === zone) continue;
    const [y, m, day] = d.date.split('-').map(Number);
    transitions.push({ switch_at: new Date(localWallToUtcMs(Date.UTC(y, m - 1, day), d.tz)).toISOString(), old_tz: zone, new_tz: d.tz });
    zone = d.tz;
  }
  return { transitions, initialZone: before ? before.tz : timeZone, nextAt };
}

// The zone in force at `ms` under a transition list (regenerate's own rule).
function zoneAt(tr, timeZone, ms) {
  let z = tr[0] ? tr[0].old_tz : timeZone;
  for (const t of tr) if (Date.parse(t.switch_at) <= ms) z = t.new_tz;
  return z;
}

// regenerate() over [fromMs, toMs] the way every reader asks for it (bd
// med-wi09.12): each past day in its evidence zone when there is no
// tztransition history, and from local midnight of the cut day on (N2: the
// old client wrote a day's rows only while it was open, so the cut day's
// earlier doses may have none). Before the cut instant a slot is covered when
// a stored row has the same medication and the same instant — the stored row
// wins; an uncovered one is due. Before the cut day, stored rows are the whole
// truth. `evidence` ({transitions, initialZone}) is a caller's cached
// evidenceTransitions over `intakes`.
function cutDayStartMs(tr, timeZone, cut) {
  const z = zoneAt(tr, timeZone, cut);
  const p = localDateParts(cut, z);
  return localWallToUtcMs(Date.UTC(p.year, p.month - 1, p.day), z);
}

// Where regenerateWindow starts listing doses: local midnight of the cut day
// (null cut = nowMs, as there). applyLineage's `regenFromMs`.
export function regenerationStartMs({ transitions = [], intakes = [], timeZone, cutMs = null, nowMs, evidence = null }) {
  const cut = cutMs ?? nowMs;
  let tr = transitions.filter((t) => t && !t.deleted);
  if (tr.length === 0) {
    const ev = evidence || evidenceTransitions(intakes, timeZone, cut, nowMs);
    tr = ev.transitions;
    timeZone = ev.initialZone;
  }
  return cutDayStartMs(tr, timeZone, cut);
}

// The boundary entry of one medicine whose doses a Merge brings in from another
// zone (bd med-1kro, Archie 86391): the slots this vault lists for `med` that
// those doses settle, each cancelled into its dose. Not boundary(): its rules 2
// and 4 keep old instants that no segment of this vault lists.
// `doses` {ms, tz, foreign, guessed} are the medicine's doses the Merge adds, by
// time. A guessed one (its file named no record id, so it may be a hand log)
// settles only a slot at or before nowMs, the merge instant (bd med-9j4d).
// Per foreign one, on its local date in its own zone: the slot at the same
// HH:MM; else, once all of those are taken, the free slot nearest by wall clock
// (tie: the earlier). Nearness decides here only, once, and is stored; the
// projection still never does. A slot is used once; one that is itself an
// added dose, or already cancelled by a stored row, gets no entry. `row` is the
// medsched row that will carry the entry; `vault` this vault's regenerateWindow
// inputs, `scheds` including the ones the Merge adds. Null: nothing to cancel.
export function mergedBoundary({ med, doses, row, vault }) {
  const { scheds, transitions, tzPlan, cutMs, nowMs } = vault;
  let { timeZone } = vault;
  let tr = transitions.filter((t) => t && !t.deleted);
  const cut = cutMs ?? nowMs;
  if (tr.length === 0) {
    const ev = evidenceTransitions(vault.intakes, timeZone, cut, nowMs);
    tr = ev.transitions;
    timeZone = ev.initialZone;
  }
  const medId = med.recordId;
  const startMs = cutDayStartMs(tr, timeZone, cut);
  // regenerate() with its clock at the range's end: today's later slots too.
  const plan = (rows, fromMs, toMs) => regenerate({
    medications: [med], scheds: rows, transitions: tr, tzPlan, timeZone, fromMs, toMs, nowMs: toMs,
  });
  // The slots before row.regen_floor as well: an old tab does not know the floor.
  // An earlier Merge's floor that this row moves back does not hide them either:
  // with no slot to cancel there would be no row, and that floor would stand.
  const floor = Math.max(startMs, row.regen_floor ? Date.parse(row.regen_floor) : startMs);
  const before = scheds.map((h) => (Date.parse(h.regen_floor) > floor ? { ...h, regen_floor: undefined } : h));
  const slots = [
    ...plan(before, startMs, floor - 1),
    ...plan([...scheds, row], floor, doses[doses.length - 1].ms + 2 * DAY_MS),
  ];
  const table = lineageTable([...transitions, ...scheds]);
  const settled = new Set(slots.filter((s) => table.has(s.occId)).map((s) => canonical(table, s.occId)));
  const logged = new Set(doses.map((d) => slotId(medId, d.ms)));
  const free = new Set(slots.filter((s) => !table.has(s.occId)));
  const replacement = {};
  const take = (s, d) => {
    free.delete(s);
    if (!logged.has(s.occId)) replacement[s.occId] = slotId(medId, d.ms);
  };
  const minutes = (hm) => hm.hour * 60 + hm.minute;
  const slotMinutes = (s) => minutes(parseTimeOfDay(s.localTime));
  const open = (d) => [...free].filter((s) => !d.guessed || s.at <= nowMs);
  const rest = [];
  for (const d of doses.filter((x) => x.foreign && !settled.has(slotId(medId, x.ms)))) {
    const date = localDateIn(d.ms, d.tz);
    // The slot's wall time read in the dose's zone, so a DST gap still matches.
    const same = open(d).find((s) => s.localDate === date && localWallToUtcMs(Date.parse(s.localDate) + slotMinutes(s) * 60_000, d.tz) === d.ms);
    if (same) take(same, d);
    else if (!slots.some((s) => s.occId === slotId(medId, d.ms))) rest.push(d);
  }
  for (const d of rest) {
    const date = localDateIn(d.ms, d.tz);
    const off = (s) => Math.abs(slotMinutes(s) - minutes(localDateTimeParts(d.ms, d.tz)));
    const [near] = open(d).filter((s) => s.localDate === date && !logged.has(s.occId)).sort((a, b) => off(a) - off(b) || a.at - b.at);
    if (near) take(near, d);
  }
  const cancelled = Object.keys(replacement);
  return cancelled.length ? { medId, kept: [], cancelled, replacement } : null;
}

export function regenerateWindow({
  medications = [], scheds = [], transitions = [], intakes = [], tzPlan = null, timeZone, cutMs = null, fromMs, toMs, nowMs,
  evidence = null,
}) {
  const cut = cutMs ?? nowMs;
  let tr = transitions.filter((t) => t && !t.deleted);
  if (tr.length === 0) {
    const ev = evidence || evidenceTransitions(intakes, timeZone, cut, nowMs);
    tr = ev.transitions;
    timeZone = ev.initialZone;
  }
  const cutDayStart = cutDayStartMs(tr, timeZone, cut);
  const from = Math.max(fromMs, cutDayStart);
  if (!(from <= toMs)) return { occurrences: [] };
  let occurrences = regenerate({ medications, scheds, transitions: tr, tzPlan, timeZone, fromMs: from, toMs, nowMs });
  if (from < cut) {
    const covered = new Set();
    for (const i of intakes) {
      const ms = Date.parse(i && i.scheduled_at);
      if (ms >= from && ms < cut) covered.add(`${i.medication_id}|${ms}`);
    }
    occurrences = occurrences.filter((o) => o.at >= cut || !covered.has(`${o.medId}|${o.at}`));
  }
  return { occurrences };
}

export function canonical(table, id) {
  let k = table.get(id);
  const seen = new Set([id]);
  while (k && table.has(k) && !seen.has(k)) {
    seen.add(k);
    k = table.get(k);
  }
  return k && seen.has(k) ? null : (k ?? null);
}

// True when the logical dose of slot `id` is settled at any instant it was
// moved to or from: an id whose replacements end at the same slot has
// evidence. Not canonical(): that is null for a chain whose last slot was
// itself dropped (A → B → none), which would lose B's evidence and could not
// tell two dropped chains apart. `intakes` RAW.
export function settledInLineage(table, id, intakes) {
  const ev = evidenceMap(intakes);
  const end = (slot) => {
    const seen = new Set([slot]);
    let last = slot;
    for (let k = table.get(slot); k && !seen.has(k); k = table.get(k)) {
      seen.add(k);
      last = k;
    }
    return last;
  };
  const last = end(id);
  return ev.has(last) || [...table.keys()].some((c) => ev.has(c) && end(c) === last);
}

// Projection pass over projectOccurrences' rows. Per cancelled id C with
// canonical K: no evidence at C → C's row is hidden (when K is listed or
// there is no K); evidence at C and at K →
// both rows stay, flagged `loggedTwice` (the partner's occId), never settled;
// evidence at C only → C's row is the dose and K's row is hidden (one row, one
// consumption). `intakes` RAW, so a tombstone counts as evidence.
//
// `fromMs`/`toMs` is the read window the rows came from (bd med-wi09.4). A
// canonical K outside it that some read DOES list — at or after the
// regeneration start (`regenFromMs`, regenerationStartMs: local midnight of
// the cut day; null = −Infinity), or with a live stored row — belongs to K's
// own read, so its cancelled ids are hidden here too. A K that no read lists
// (before regeneration, never stored) keeps them as stand-ins, inside the
// window or out (Archie 5078, Argus 5086).
export function applyLineage(rows, table, intakes = [], { fromMs = -Infinity, toMs = Infinity, regenFromMs = null } = {}) {
  if (!table || table.size === 0) return rows;
  const cut = regenFromMs ?? -Infinity;
  const storedSlots = new Set();
  for (const i of intakes) {
    const ms = Date.parse(i && i.scheduled_at);
    if (i && !i.deleted && Number.isFinite(ms) && !String(i.recordId).startsWith('intake-manual-')) storedSlots.add(slotId(i.medication_id, ms));
  }
  const outsideRead = (k) => {
    const m = SLOT_RE.exec(String(k));
    const ms = m ? Number(m[2]) * 1000 : NaN;
    if (!Number.isFinite(ms) || (ms >= fromMs && ms <= toMs)) return false;
    return ms >= cut || storedSlots.has(`intake-${m[1]}-${m[2]}`);
  };
  const ev = evidenceMap(intakes);
  const keyOf = (r) => (r.source === 'manual' ? null : slotId(r.medId, Date.parse(r.plannedAt)));
  const occOf = new Map();
  for (const r of rows) { const k = keyOf(r); if (k) occOf.set(k, r.occId); }
  // One group per logical dose: the canonical K plus every cancelled id that
  // resolves to it (a whole A → B → C chain). No K → each id stands alone.
  const groups = new Map();
  for (const c of table.keys()) {
    const k = canonical(table, c);
    const g = k ? `k:${k}` : `c:${c}`;
    if (!groups.has(g)) groups.set(g, { k, members: k ? [k] : [] });
    groups.get(g).members.push(c);
  }
  const hidden = new Set();
  const twice = new Map();
  for (const { k, members } of groups.values()) {
    const logged = members.filter((m) => ev.has(m));
    if (logged.length > 1) {
      // Logged more than once: every logged row stays, flagged, unsettled.
      for (const m of logged) {
        const other = logged.find((x) => x !== m);
        twice.set(m, occOf.get(other) ?? other);
      }
      for (const m of members) if (!ev.has(m)) hidden.add(m);
    } else if (logged.length === 1) {
      for (const m of members) if (m !== logged[0]) hidden.add(m);
    } else {
      // A canonical inside the read that the projection doesn't list (a switch
      // before the ledger cut, where nothing is regenerated) would leave the
      // slot empty — so the cancelled rows stay as stand-ins. A canonical
      // outside the read is that read's dose, never a stand-in's here.
      if (!k || occOf.has(k) || outsideRead(k)) for (const m of members) if (m !== k) hidden.add(m);
    }
  }
  return rows.filter((r) => !hidden.has(keyOf(r))).map((r) => {
    const partner = twice.get(keyOf(r));
    return partner ? { ...r, loggedTwice: partner } : r;
  });
}
