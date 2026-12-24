// Counts what a change of the dose lineage (web/domain/lineage.js) does to the
// dose list: the same random days of trips, schedule edits and taken doses run
// through two versions of web/domain, and every planned dose that only one of
// them lists is judged by a model that shares no code with the app (bd med-is5q).
// Missed doses count by dose, not by row: only here the app's own lineage says
// which row a dose moved to.
// Not a test: vitest does not pick it up, it is run by hand.
//
//   git archive <old commit> web/domain | tar -x -C <empty dir>
//   node web/static/js/tests/lineage-trip-count.mjs --before <empty dir>/web/domain --shape back --log most --from 1 --runs 500
//
//   --after   the other version (default: this checkout)
//   --shape   none | there | back | more       trips; edits: 2-3 without a trip, else 1-2
//   --log     ontime | early | most | nolog    one dose on time, one ahead of time, most doses, none
//   --zones   normal | far                     far = around the date line
//   --times   hour | off                       off = 07:30, 08:15 ... and half-hour zones
//   --show    prints the steps of every run that loses a dose
//   --self-check   the model against hand-made cases, no run
//
// Limits: one medicine, daily, one device, July, no skip, no undo. Edits lie
// closer together than in real life: compare the numbers, they are not rates.
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
    before: { type: 'string' }, after: { type: 'string', default: fileURLToPath(new URL('../../../domain', import.meta.url)) },
    shape: { type: 'string', default: 'back' }, log: { type: 'string', default: 'ontime' },
    zones: { type: 'string', default: 'normal' }, times: { type: 'string', default: 'hour' },
    from: { type: 'string', default: '1' }, runs: { type: 'string', default: '500' },
    show: { type: 'boolean', default: false }, 'self-check': { type: 'boolean', default: false },
} });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = '2026-06-28T00:00:00Z';
const iso = (ms) => new Date(ms).toISOString();
const short = (at) => at.slice(5, 16);

// ---- the model: which date and time a taken dose stands for ----------------
// history: every zone + plan so far, [{ at, zone, plan }]. log: { p, at, n } =
// the instant tapped, when, and how many history rows existed then.
const formats = {};
const local = (p, zone) => {
    formats[zone] ??= new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' });
    const [day, time] = formats[zone].format(typeof p === 'number' ? p : Date.parse(p)).split(' ');
    return { day, time };
};
const inForce = (history, ms) => history.filter((h) => h.at <= ms).at(-1);
const isSlot = (p, { zone, plan }) => plan.includes(local(p, zone).time);

// Its date and time are read in the latest zone + plan, in force at the tap,
// that has a slot at that instant. A zone change keeps both. An edit keeps the
// time if the new plan has it; else the removed times pair with the new ones in
// order. `own`: the instant is itself another slot of the last plan, so the dose
// answers that one and the date and time below stay open.
function standsFor(log, history) {
    let i = history.findLastIndex((h, k) => k < log.n && isSlot(log.p, h));
    if (i < 0) return null;
    let { day, time } = local(log.p, history[i].zone);
    for (i += 1; i < history.length; i += 1) {
        const old = history[i - 1].plan;
        const next = history[i].plan;
        if (next.includes(time)) continue;
        const removed = [...new Set([...old, time])].filter((x) => !next.includes(x)).sort();
        time = next.filter((x) => !old.includes(x)).sort()[removed.indexOf(time)] ?? time;
    }
    const last = history.at(-1);
    const now = local(log.p, last.zone);
    return { day, time, own: isSlot(log.p, last) && !(now.day === day && now.time === time) };
}

const covered = ({ day, time }, logs, history) => logs.some((log) => {
    const s = standsFor(log, history);
    return s && !s.own && s.day === day && s.time === time;
});

// The missed doses that still have a due row: their own, or the one the app
// moved them to, if that is no planned dose itself and no other dose has it.
// Two rows for one dose that become one are no loss.
function standing(missed, planned, due, movedTo) {
    const taken = new Set();
    return new Set(missed.filter((p) => {
        if (due.has(p)) return true;
        const row = movedTo(p);
        if (!due.has(row) || planned.has(row) || taken.has(row)) return false;
        taken.add(row);
        return true;
    }));
}

function selfCheck() {
    const h = (at, zone, plan) => ({ at: Date.parse(at) || 0, zone, plan: plan.split(' ') });
    const check = (name, p, tapped, history, want) => {
        const log = { p: tapped, n: 1 };
        const got = covered(local(p, history.at(-1).zone), [log], history);
        if (got !== want) throw new Error(`${name}: covered ${got}, should be ${want}`);
    };
    const [BERLIN, NY] = ['Europe/Berlin', 'America/New_York'];
    const trip = [h('', BERLIN, '08:00'), h('2026-07-01T07:00Z', NY, '08:00')];
    check('same date after a flight', '2026-07-01T12:00Z', '2026-07-01T06:00Z', trip, true);
    check('the next day', '2026-07-02T12:00Z', '2026-07-01T06:00Z', trip, false);
    const edits = (...plans) => plans.map((plan, i) => h(i ? `2026-07-01T08:2${i}Z` : '', 'UTC', plan));
    check('moved twice', '2026-07-01T10:00Z', '2026-07-01T08:00Z', edits('08:00', '09:00', '10:00 20:00'), true);
    check('the second time added', '2026-07-01T20:00Z', '2026-07-01T08:00Z', edits('08:00', '09:00', '10:00 20:00'), false);
    check('the other dose', '2026-07-01T20:00Z', '2026-07-01T08:00Z', edits('08:00 20:00', '20:00'), false);
    // 09:00 in Tokyo is 20:00 the evening before in New York: it answers that one.
    check('the instant is another slot', '2026-07-02T12:00Z', '2026-07-02T00:00Z',
        [h('', 'Asia/Tokyo', '09:00 21:00'), h('2026-07-02T02:00Z', NY, '08:00 20:00')], false);
    const rows = (name, missed, due, movedTo, want) => {
        const got = [...standing(missed, new Set(missed), new Set(due), (p) => movedTo[p])].join();
        if (got !== want) throw new Error(`${name}: standing ${got}, should be ${want}`);
    };
    rows('listed twice, then once under the other time', ['22:00'], ['21:00'], { '22:00': '21:00' }, '22:00');
    rows('two doses on one row', ['14:00', '22:00'], ['14:00'], { '22:00': '14:00' }, '14:00');
    rows('two doses moved to one row', ['14:00', '22:00'], ['21:00'], { '14:00': '21:00', '22:00': '21:00' }, '14:00');
    rows('no row left', ['22:00'], ['21:00'], {}, '');
    console.log('model ok');
}

// ---- one version of the app over an in-memory store ------------------------
async function version(dir) {
    const from = (file) => import(pathToFileURL(resolve(dir, file)).href);
    const [{ createMedicationsDomain }, { createIntakeDomain }, { createTzPlanDomain }, { computeReminderHorizon }, { lineageTable, canonical }] = await Promise.all(
        ['medications.js', 'medintake.js', 'tzplan.js', 'reminders.js', 'lineage.js'].map(from));
    const CUT = '2026-06-01T00:00:00Z';
    return async (zone, plan) => {
        const types = new Map();
        const of = (t) => types.get(t) ?? types.set(t, new Map()).get(t);
        const live = (t) => [...of(t).values()].filter((r) => !r.deleted);
        const records = {
            list: async (t) => live(t),
            listRaw: async (t) => [...of(t).values()],
            listRange: async (t, a, z) => live(t).filter((r) => r.recordId >= a && r.recordId <= z),
            get: async (t, id) => of(t).get(id) || null,
            put: async (t, r) => { of(t).set(r.recordId, { ...r, recordType: t }); return r; },
            putIfAbsent: async (t, r) => of(t).get(r.recordId) ?? records.put(t, r),
            del: async (t, id) => { of(t).set(id, { ...of(t).get(id), recordId: id, deleted: true }); },
        };
        await records.put('ledgercut', { recordId: 'ledgercut', clientTs: 0, deleted: false, at: CUT });
        await records.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: zone });
        const daily = (times) => JSON.stringify({ type: 'daily', times });
        const meds = (z, now) => createMedicationsDomain({ records, now: () => now, timeZone: z, rxnorm: null });
        const intake = (z, now) => createIntakeDomain({ records, now: () => now, timeZone: z });
        await meds(zone, Date.parse(START)).create({ name: 'M', dosage: '1', schedule: daily(plan), tz_shift_policy: 'flexible' });
        return {
            doses: (z, now, fromMs, toMs) => intake(z, now).occurrences({ fromMs, toMs }),
            take: (z, now, occId) => intake(z, now).act({ occIds: [occId], action: 'take' }),
            move: (z, now, to) => createTzPlanDomain({ records, now: () => now, timeZone: z }).proposeTimezoneChange(to),
            edit: async (z, now, times) => {
                const [m] = await records.list('medication');
                await meds(z, now).update(m.recordId, { ...m, schedule: daily(times) });
            },
            reminders: async (z, now) => new Set(computeReminderHorizon({
                medications: await records.list('medication'), intakes: await records.listRaw('intake'), scheds: await records.list('medsched'),
                transitions: await records.list('tztransition'), cutMs: Date.parse(CUT), timeZone: z, now, bps: [], weights: [],
            }).map((e) => e.fireAtUnix * 1000)),
            // The instant of the row the stored lineage moved each instant to.
            moves: async () => {
                const table = lineageTable([...await records.list('tztransition'), ...await records.list('medsched')]);
                const at = (id) => iso(Number(String(id).split('-').at(-1)) * 1000);
                return new Map([...table.keys()].map((id) => [at(id), canonical(table, id)]).filter(([, to]) => to).map(([p, to]) => [p, at(to)]));
            },
            // Stored intakes and stock: a change of zone or schedule must leave them alone.
            stored: () => JSON.stringify(['intake', 'stock'].map((t) => [...of(t).values()])),
            taken: () => JSON.stringify([...of('intake').values()].map((r) => [r.scheduled_at, r.status, r.taken_at, !!r.deleted]).sort()),
        };
    };
}

// ---- the random runs -------------------------------------------------------
const CITIES = ['Europe/Berlin', 'America/New_York', 'Asia/Tokyo', 'Europe/London', 'America/Los_Angeles'];
const DATE_LINE = ['Pacific/Kiritimati', 'Pacific/Apia', 'Pacific/Pago_Pago', 'Pacific/Honolulu', 'America/New_York', 'Asia/Tokyo'];
const OFF = opt.times === 'off';
const ZONES = opt.zones === 'far' ? DATE_LINE : OFF ? [...CITIES, 'Asia/Kolkata', 'Australia/Adelaide'] : CITIES;
const PLANS = (OFF
    ? ['07:30', '21:15', '08:15 20:00', '07:30 22:00', '09:00 21:45', '08:00 14:30 20:15', '06:45 14:00 22:30', '13:00']
    : ['08:00', '21:00', '08:00 20:00', '07:00 22:00', '09:00 21:00', '08:00 14:00 20:00', '06:00 14:00 22:00', '13:00']
).map((x) => x.split(' '));

// Seeds are quoted in beads: a changed draw order makes them other runs.
const random = (s) => {
    let seed = Math.imul(s, 2654435761) | 0;
    return (k) => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * k);
    };
};

function planEvents(rnd, home, t) {
    const long = rnd(2) === 1;
    const stay = long ? (24 + rnd(144)) * HOUR + rnd(60) * MIN : (3 + rnd(21)) * HOUR + rnd(60) * MIN;
    const other = (zone) => { const c = ZONES.filter((x) => x !== zone); return c[rnd(c.length)]; };
    const t0 = t + DAY;
    const events = [];
    let end = t0 + DAY;
    if (opt.shape === 'back') {
        events.push([t0, 'zone', other(home)], [t0 + stay, 'zone', home]);
        end = t0 + stay;
    }
    if (opt.shape === 'there' || opt.shape === 'more') {
        const stops = opt.shape === 'there' ? 1 : 3 + rnd(2);
        let at = t0;
        let here = home;
        for (let i = 0; i < stops; i += 1) {
            here = i === stops - 1 && stops > 1 && here !== home ? home : other(here);
            events.push([at, 'zone', here]);
            end = at;
            at += (3 + rnd(70)) * HOUR + rnd(60) * MIN;
        }
    }
    const within = (from, length) => from + rnd(Math.round(length / MIN)) * MIN;
    for (let i = 0, n = 1 + rnd(2) + (opt.shape === 'back' ? 0 : 1); i < n; i += 1) events.push([within(t0 - 20 * HOUR, end - t0 + 30 * HOUR), 'edit']);
    if (opt.log === 'ontime' || opt.log === 'early') events.push([within(t0 - DAY, end - t0 + DAY), 'take']);
    return events.sort((a, b) => a[0] - b[0]);
}

const NAMES = ['before', 'after'];
const isOpen = (d) => d.state === 'due' || d.state === 'upcoming';

async function run(seed, make, count) {
    const rnd = random(seed);
    const home = ZONES[rnd(ZONES.length)];
    let zone = home;
    let plan = PLANS[rnd(PLANS.length)];
    let t = Date.parse('2026-07-01T00:00Z') + rnd(1440) * MIN;
    const app = {};
    for (const v of NAMES) app[v] = await make[v](zone, plan);
    const history = [{ at: 0, zone, plan }];
    const logs = [];
    const steps = [`${zone} ${plan}`];
    const counted = new Set();
    const both = async (from, to) => {
        const [a, b] = await Promise.all(NAMES.map(async (v) => (await app[v].doses(zone, t, from, to)).filter(isOpen).map((d) => d.plannedAt)));
        return a.filter((p) => b.includes(p));
    };
    const take = async (p) => {
        const doses = await Promise.all(NAMES.map(async (v) => (await app[v].doses(zone, t, Date.parse(p), Date.parse(p)))[0]));
        if (!doses.every((d) => d && isOpen(d))) return;
        for (const [i, v] of NAMES.entries()) await app[v].take(zone, t, doses[i].occId);
        logs.push({ p, at: t, n: history.length });
        steps.push(`${short(iso(t))} take ${short(p)}`);
    };
    const change = async (what, arg) => {
        for (const v of NAMES) {
            const stored = app[v].stored();
            await app[v][what === 'zone' ? 'move' : 'edit'](zone, t, arg);
            if (app[v].stored() !== stored) count('stored intake or stock changed', seed);
        }
        if (what === 'zone') zone = arg; else plan = arg;
        history.push({ at: t, zone, plan });
        steps.push(`${short(iso(t))} ${what === 'zone' ? `-> ${zone}` : plan}`);
    };
    // A dose is counted once per direction, under what it was when first seen.
    const report = (key, p, show, once = key) => {
        const id = `${once}|${p}`;
        if (counted.has(id)) return;
        counted.add(id);
        count(key, seed);
        const at = inForce(history, Math.min(Date.parse(p), t));
        const { day, time } = local(p, at.zone);
        if (opt.show && show) console.log(`${seed} ${key}: ${short(p)}Z = ${day} ${time} ${at.zone} | ${steps.join('; ')}`);
    };

    // What only one version lists, right after a change. `edited`: its local
    // date, when it was a schedule edit.
    const look = async (edited) => {
        const list = {};
        for (const v of NAMES) list[v] = await app[v].doses(zone, t, t - 6 * DAY, t + 2 * DAY);
        const has = (v, p, state) => list[v].some((d) => d.plannedAt === p && (!state || d.state === state));
        const now = { zone, plan };
        // Every slot of the zone + plan in force at its own instant, tapped ones left out.
        const planned = new Set();
        for (let p = Math.max(Date.parse(START), Math.ceil((t - 6 * DAY) / HOUR) * HOUR); p < t; p += 15 * MIN) {
            if (isSlot(p, inForce(history, p)) && !logs.some((l) => Date.parse(l.p) === p)) planned.add(iso(p));
        }
        const coveredThen = (p) => {
            const ms = Date.parse(p);
            return logs.some((log) => covered(local(p, inForce(history, ms).zone), [log], history.filter((h) => h.at <= Math.max(ms, log.at))));
        };
        const coveredNow = (p) => covered(local(p, zone), logs, history);
        for (const v of NAMES) {
            for (const { plannedAt: p, state } of list[v].filter(isOpen)) {
                if (state === 'due' ? planned.has(p) && coveredThen(p) : isSlot(p, now) && coveredNow(p)) report(`taken dose asked again, ${v}`, p);
            }
        }
        const missed = [...planned].filter((p) => !coveredThen(p));
        const stands = {};
        for (const v of NAMES) {
            const moves = await app[v].moves();
            stands[v] = standing(missed, planned, new Set(list[v].filter((d) => d.state === 'due').map((d) => d.plannedAt)), (p) => moves.get(p));
        }
        const reminders = {};
        for (const v of NAMES) reminders[v] = await app[v].reminders(zone, t);
        for (const [word, lists, lacks] of [['hidden', 'before', 'after'], ['brought back', 'after', 'before']]) {
            const lost = word === 'hidden';
            for (const { plannedAt: p, state } of list[lists]) {
                if (state === 'upcoming' && isSlot(p, now) && !has(lacks, p)) {
                    const rightly = coveredNow(p);
                    report(`ahead, ${word}: ${rightly ? 'a taken dose covers it' : 'had to be taken'}`, p, lost && !rightly, `ahead ${word}`);
                    if (reminders[lacks].has(Date.parse(p))) report('ahead: the reminder differs from the list', p, true);
                }
                if (state !== 'due' || has(lacks, p, 'due')) continue;
                if (!planned.has(p)) report(`past, ${word}: never in the schedule`, p, false, `past ${word}`);
                else if (coveredThen(p)) report(`past, ${word}: a taken dose covers it`, p, false, `past ${word}`);
                else if (stands[lacks].has(p)) report(`past, ${word}: missed, but listed under another time`, p);
            }
            for (const p of missed) {
                if (!stands[lists].has(p) || stands[lacks].has(p)) continue;
                // Removing a time withdraws that day's dose, missed or not: the known rule.
                const at = inForce(history, Date.parse(p));
                const { day, time } = local(p, at.zone);
                const removed = history.some((h, i) => i && h.at > Date.parse(p) && h.zone === history[i - 1].zone
                    && local(h.at, h.zone).day === day && !h.plan.includes(time));
                const when = !edited || day > edited ? 'other' : day < edited ? 'earlier day' : 'day of the edit';
                report(`past, ${word}: missed, ${when}${removed ? ', its time was removed that day' : ''}`, p, lost, `missed ${word}`);
            }
        }
    };

    let last = t;
    let changed = t;
    let edited = null;
    const tried = new Set();
    for (const [planTime, what, arg] of planEvents(rnd, home, t)) {
        const at = Math.max(planTime, changed + MIN); // two changes in one minute have no order
        if (opt.log === 'most') {
            t = at;
            for (const p of await both(last, at - 5 * MIN)) {
                if (tried.has(p)) continue;
                tried.add(p);
                if (!rnd(4)) continue;
                t = Math.max(Date.parse(p) + 5 * MIN, last);
                await take(p);
            }
        }
        t = at;
        if (what === 'take') {
            const late = opt.log === 'ontime';
            const open = late ? await both(at - DAY, at) : await both(at + MIN, at + 12 * HOUR);
            if (!open.length) continue;
            const p = late ? open.at(-1) : open[0];
            if (late) t = Math.max(Date.parse(p) + 5 * MIN, last + MIN);
            await take(p);
        } else {
            changed = at;
            const plans = PLANS.filter((p) => String(p) !== String(plan));
            await change(what, what === 'zone' ? arg : plans[rnd(plans.length)]);
            edited = what === 'edit' ? local(t, zone).day : null;
            await look(edited);
        }
        last = t;
    }
    t = changed + 30 * HOUR;
    await look(edited);
    if (app.before.taken() !== app.after.taken()) count('stored intakes differ between the versions', seed);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    selfCheck();
    if (!opt['self-check']) {
        if (!opt.before) throw new Error('--before <web/domain of the other version> is missing');
        const make = { before: await version(opt.before), after: await version(opt.after) };
        const totals = new Map();
        const count = (key, seed) => {
            const c = totals.get(key) ?? totals.set(key, { doses: 0, runs: new Set() }).get(key);
            c.doses += 1;
            c.runs.add(seed);
        };
        const first = Number(opt.from);
        for (let s = first; s < first + Number(opt.runs); s += 1) await run(s, make, count);
        console.log(`${opt.runs} runs from seed ${first}: ${opt.shape}, ${opt.log}, ${opt.zones}, ${opt.times}`);
        for (const [key, c] of [...totals].sort(([a], [b]) => (a < b ? -1 : 1))) console.log(`  ${key}: ${c.doses} doses in ${c.runs.size} runs`);
    }
}
