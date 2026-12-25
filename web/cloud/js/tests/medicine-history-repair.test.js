// A medicine whose newest history row says other times than its card (bd
// med-2cxg): the reminders follow the card and the due doses the history, so a
// dose vanishes when it is due. repairHistory (apishim.js, medications.js)
// appends one row that says the card. Real sync.js, router, planner and reminder
// builder on simulated devices; the clock is moved past each dose. UTC unless a
// test says otherwise. 25 Dec 2026 is a Friday.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import { IDBObjectStore } from 'fake-indexeddb';
import { historyRepairs } from '../../../domain/medications.js';
import { device, fixtureAccount, syncServer } from './helpers/two-devices.js';

const HOUR = 36e5;
const at = (s) => vi.setSystemTime(new Date(`2026-12-${s}:00Z`));
const ms = (s) => Date.parse(`2026-12-${s}:00Z`);
const short = (x) => new Date(x).toISOString().slice(8, 16);
const daily = (...times) => JSON.stringify({ type: 'daily', times });
const weekly = (days, ...times) => JSON.stringify({ type: 'weekly', days, times });
const SAT = weekly([6], '08:00');
const SUN = weekly([0], '08:00');

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at('20T07:00'); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock('../reminders.js');
});

// What a device shows, asks and will ring: the timeline from the start of
// yesterday to a day ahead, the slots a repeat would ask for, the reminders of
// the next 24 hours.
async function look(d) {
  const now = Date.now();
  const from = now - (now % (24 * HOUR)) - 24 * HOUR;
  const doses = await d.api(`/api/doses?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(now + 24 * HOUR).toISOString())}`, 'GET');
  d.use();
  const slots = Array.from({ length: 48 }, (_, h) => from + h * HOUR).filter((u) => u <= now);
  const opts = { timeZone: 'UTC', records: d.records() };
  const repeats = [...await d.rem.openMedSlots(d.ctx, slots, opts)].map(Number);
  const rings = (await d.rem.computeReminderEntries(d.ctx, opts)).filter((e) => e.kind === 'medication').map((e) => e.fireAtUnix * 1000);
  return {
    doses: doses.map((x) => `${short(x.plannedAt)} ${x.state}`),
    repeats: repeats.map(short).sort(),
    rings: rings.filter((u) => u <= now + 24 * HOUR).map(short).sort(),
  };
}

async function open(server, ctx, { zone = 'UTC', local = false } = {}) {
  vi.doMock('../reminders.js', async (o) => ({
    ...(await o()), scheduleReminderRecompute: () => {}, cancelMedRefire: async () => {}, rearmMedRefire: async () => {},
  }));
  const d = await device(server, ctx);
  // Two accounts in one test: each device has its own server too.
  const { use } = d;
  d.use = () => { use(); vi.stubGlobal('fetch', server.fetch); };
  const { createApiRouter } = await import('../apishim.js');
  const rem = await import('../reminders.js');
  const records = () => (local ? d.sync.localRecordsPort() : d.sync.recordsPort(ctx));
  const router = createApiRouter(ctx, {
    origin: 'ui', timeZone: zone, win: {}, rxnorm: null, ...(local ? { recordsPort: d.sync.localRecordsPort } : {}),
  });
  const api = (path, method, body) => { d.use(); return router(path, method, body); };
  const med = async () => (await api('/api/medications?archived=true', 'GET'))[0];
  return Object.assign(d, {
    ctx, rem, records, router, api, med,
    repair: () => { d.use(); return router.repairHistory(); },
    save: async (over) => { const m = await med(); return api(`/api/medications/${m.id}`, 'POST', { ...m, ...over }); },
    rows: async (type) => { d.use(); return records().listRaw(type); },
    // As the page does it: pull to the tail, look at the history, send.
    sync1: async ({ repair = true } = {}) => {
      d.use();
      await d.sync.pullOnOpen(ctx);
      const wrote = repair ? await router.repairHistory() : 0;
      await d.sync.flushConfirmed(ctx);
      return wrote;
    },
    act: async (when, action = 'take') => {
      const list = await api('/api/doses?from=2026-12-01T00:00:00Z&to=2027-01-05T00:00:00Z', 'GET');
      const dose = list.find((x) => short(x.plannedAt) === when);
      if (!dose) throw new Error(`${when} is not listed`);
      return api('/api/doses/act', 'POST', { occ_ids: [dose.occId], action, ...(action === 'snooze' ? { minutes: 60 } : {}) });
    },
  });
}

const repairRows = (rows) => rows.filter((h) => String(h.recordId).includes('-repair'));

// One account, medicine since 20 Dec, on a phone and a laptop. The ledger cut
// is the server's (sync.go answers ledger_cut_at): without it a doubled dose hides.
async function account({ schedule = daily('08:00'), zone, policy } = {}) {
  at('20T07:00');
  const server = syncServer();
  const inner = server.fetch;
  server.puts = [];
  server.fetch = async (u, i) => {
    if (server.down) throw new TypeError('offline');
    if (!String(u).includes('/api/sync/')) {
      server.puts.push([String(u), i?.body && JSON.parse(i.body)]);
      return new Response(null, { status: 204 });
    }
    const r = await inner(u, i);
    if (!String(u).includes('/ops') || i?.method === 'POST') return r;
    return new Response(JSON.stringify({ ...(await r.json()), ledger_cut_seq: 1, ledger_cut_at: '2026-12-20T07:00:00.000Z' }));
  };
  const ctx = await fixtureAccount();
  const phone = await open(server, ctx, { zone });
  await phone.sync1();
  await phone.api('/api/medications', 'POST', { name: 'Testol', dosage: '5 mg', schedule, inventory_count: 30, ...(policy ? { tz_shift_policy: policy } : {}) });
  await phone.sync1();
  const laptop = await open(server, ctx, { zone });
  await laptop.sync1();
  return { server, ctx, phone, laptop, open: () => open(server, ctx, { zone }) };
}

async function offline(w, d, ...edits) {
  w.server.down = true;
  for (const e of edits) {
    await d.save(e);
    expect(await d.sync.flushConfirmed(w.ctx)).toBe(false);
    vi.setSystemTime(Date.now() + 6e4);
  }
  w.server.down = false;
}

// The phone changes the medicine offline at 09:00, the laptop renames it at
// 10:00; the later card wins, the phone's history row stays.
async function lose(w, ...edits) {
  at('25T09:00');
  await offline(w, w.phone, ...edits);
  at('25T10:00');
  await w.laptop.sync1();
  await w.laptop.save({ name: 'Testol forte' });
  await w.laptop.sync1();
}

async function meet(w, when = '25T11:00') {
  at(when);
  const third = await w.open();
  const all = [w.phone, w.laptop, third];
  let wrote = 0;
  for (let i = 0; i < 2; i += 1) for (const d of all) wrote += await d.sync1();
  return { all, wrote };
}

// All devices synced at `when` and the same on each.
async function same(all, when) {
  at(when);
  for (let i = 0; i < 2; i += 1) for (const d of all) await d.sync1();
  const seen = [];
  for (const d of all) seen.push(await look(d));
  for (const s of seen) expect(s).toEqual(seen[0]);
  return seen[0];
}

// The page's CloudVault on a device: cloud-boot.js itself, its modules handed in.
async function vaultOf(d) {
  d.use();
  const win = {};
  const src = readFileSync(fileURLToPath(new URL('../cloud-boot.js', import.meta.url)), 'utf8').replace(/\bimport\(/g, 'load(');
  const mods = {
    '/js/unlock.js': { warmUnlock: async () => d.ctx },
    '/js/apishim.js': { installApiShim: () => Object.assign(async () => null, { repairHistory: async () => 0 }), withMaterializationStopped: (fn) => fn() },
    '/js/sync.js': d.sync,
    '/domain/vault.js': await import('../../../domain/vault.js'),
  };
  // eslint-disable-next-line no-new-func
  new Function('window', 'location', 'console', 'load', src)(win, { hash: '', href: '' }, { error() {}, warn() {}, info() {} }, async (m) => {
    if (!mods[m]) throw new Error(`not here: ${m}`);
    return mods[m];
  });
  await win.MedTrackerCloudReady;
  return win.CloudVault;
}

describe('a time change that lost to a later copy of the medicine', () => {
  it.each([
    ['daily', daily('08:00'), daily('20:00')],
    ['twice a day', daily('08:00', '20:00'), daily('09:00', '21:00')],
    ['weekly', SAT, SUN],
  ])('%s: list, repeats and reminders name the card\'s times on every device, minutes later and on the days after', async (_n, kept, lost) => {
    const w = await account({ schedule: kept });
    const control = await account({ schedule: kept });
    await lose(w, { schedule: lost });
    const { all, wrote } = await meet(w);
    expect(wrote).toBe(1);
    expect(JSON.parse((await w.phone.med()).schedule)).toEqual(JSON.parse(kept));
    for (const t of ['25T11:05', '25T20:30', '26T07:55', '26T08:30', '26T20:30', '27T08:30', '27T21:30']) {
      const seen = await same(all, t);
      expect([t, seen]).toEqual([t, await same([control.phone, control.laptop], t)]);
    }
    expect(repairRows(await w.phone.rows('medsched'))).toHaveLength(1);
  });

  it('Take works on the dose that had vanished', async () => {
    const w = await account();
    await lose(w, { schedule: daily('20:00') });
    const { all } = await meet(w);
    await same(all, '26T08:30');
    await w.laptop.act('26T08:00');
    const seen = await same(all, '26T09:00');
    expect(seen.doses).toContain('26T08:00 taken');
    expect(seen.repeats).not.toContain('26T08:00');
    expect((await w.phone.med()).inventory_count).toBe(29);
  });

  // f, m: a dose of the wrong time, taken while nothing had repaired it yet.
  it('a dose taken before the repair keeps its entry and its stock, and counts as that day\'s dose', async () => {
    const w = await account();
    await lose(w, { schedule: daily('20:00') });
    at('26T20:20');
    for (const d of [w.phone, w.laptop, w.phone]) await d.sync1({ repair: false });
    await w.laptop.act('26T20:00');
    await w.laptop.sync1({ repair: false });
    const intakes = await w.laptop.rows('intake');
    const { all, wrote } = await meet(w, '26T20:30');
    expect(wrote).toBe(1);
    const seen = await same(all, '26T20:35');
    expect(seen.doses.filter((x) => x.startsWith('26T'))).toEqual(['26T20:00 taken']);
    expect(seen.repeats).not.toContain('26T08:00');
    expect(seen.rings).toContain('27T08:00');
    expect(await w.laptop.rows('intake')).toEqual(intakes);
    expect((await w.laptop.med()).inventory_count).toBe(29);
  });

  // e: nobody saves anything.
  it('a medicine apart since before the update is repaired by the first sync', async () => {
    const w = await account();
    await lose(w, { schedule: daily('20:00') });
    for (const t of ['25T11:00', '26T12:00', '27T09:00']) {
      at(t);
      for (const d of [w.phone, w.laptop]) await d.sync1({ repair: false });
    }
    expect((await look(w.laptop)).doses).not.toContain('27T08:00 due');
    const { all, wrote } = await meet(w, '27T09:30');
    expect(wrote).toBe(1);
    const seen = await same(all, '27T09:35');
    expect(seen.doses).toContain('27T08:00 due');
    expect(seen.repeats).toContain('27T08:00');
    expect(seen.rings).toContain('28T08:00');
  });

  // p
  it('several lost edits in a row need one row', async () => {
    const w = await account();
    const control = await account();
    await lose(w, { schedule: daily('20:00') }, { schedule: daily('09:30', '21:00') }, { schedule: SUN });
    const { all, wrote } = await meet(w);
    expect(wrote).toBe(1);
    for (const t of ['25T11:05', '26T07:55', '26T08:30', '27T08:30']) {
      expect([t, await same(all, t)]).toEqual([t, await same([control.phone, control.laptop], t)]);
    }
  });

  // g: at one moment, and a second apart.
  it.each([0, 1000])('two devices that repair %i ms apart show the same doses as a third that syncs last', async (apart) => {
    const w = await account();
    const control = await account();
    await lose(w, { schedule: daily('20:00') });
    at('25T11:00');
    for (const d of [w.phone, w.laptop, w.phone, w.laptop]) await d.sync1({ repair: false });
    w.server.down = true;
    expect(await w.phone.repair()).toBe(1);
    vi.setSystemTime(Date.now() + apart);
    expect(await w.laptop.repair()).toBe(1);
    w.server.down = false;
    const { all, wrote } = await meet(w, '25T11:10');
    expect(wrote).toBe(0);
    expect(repairRows(await w.phone.rows('medsched')).length).toBeLessThanOrEqual(2);
    for (const t of ['25T11:15', '26T07:55', '26T08:30', '27T08:30']) {
      expect([t, await same(all, t)]).toEqual([t, await same([control.phone, control.laptop], t)]);
    }
  });

  // n: the zone changes just before the repair or just after it, at once or by a plan.
  it.each([
    ['25T10:30', 'flexible', 'America/New_York'], ['25T11:30', 'flexible', 'America/New_York'],
    ['25T10:30', 'medium', 'America/New_York'], ['25T11:30', 'medium', 'America/New_York'],
    ['25T10:30', 'flexible', 'Asia/Tokyo'], ['25T11:30', 'flexible', 'Asia/Tokyo'],
    ['25T10:30', 'strict', 'Asia/Tokyo'], ['25T11:30', 'strict', 'Asia/Tokyo'],
  ])('a zone change at %s (%s, to %s) near the repair: the doses of an account without the lost edit', async (when, policy, zone) => {
    const run = async (lost) => {
      const w = await account({ policy });
      if (lost) await lose(w, { schedule: daily('20:00') });
      const move = async () => {
        at(when);
        await w.laptop.sync1();
        const r = await w.laptop.api('/api/settings', 'POST', { timezone: zone });
        if (r.planCreated) await w.laptop.api('/api/tz-plan/current/approve', 'POST', {});
        await w.laptop.sync1();
        return r.planCreated;
      };
      let planned;
      if (when < '25T11:00') planned = await move();
      const { all } = await meet(w);
      if (when > '25T11:00') planned = await move();
      expect(planned).toBe(policy !== 'flexible');
      const seen = [];
      for (const t of ['25T11:40', '26T02:30', '26T09:30', '26T16:30', '27T09:30', '28T16:30', '30T16:30']) seen.push([t, await same(all, t)]);
      return seen;
    };
    expect(await run(true)).toEqual(await run(false));
  });

  // What leaves the page: the server's list with its repeat chains, and the
  // phone app's own alarms (PUT /api/push/schedule; LocalNotifications.schedule).
  it('the server upload and the phone\'s own alarms ring at the card\'s time, and the repeat chain starts there', async () => {
    const run = async (lost) => {
      const w = await account();
      await w.phone.rem.remindersDomain(w.ctx).setDeliveryPref({ delivery: 'both', verbosity: 'detailed' });
      await w.phone.sync1();
      await w.laptop.sync1();
      if (lost) await lose(w, { schedule: daily('20:00') });
      await meet(w);
      const seen = [];
      for (const t of ['25T11:05', '25T20:05', '26T07:55', '26T08:05', '26T20:05']) {
        at(t);
        await w.phone.sync1();
        w.server.puts.length = 0;
        let device1 = null;
        vi.stubGlobal('LocalNotifications', {
          isSupported: () => true, supportsActions: () => true, cap: 256, actions: async () => [], ackActions: async () => {},
          schedule: async (items) => { device1 = items; return items.length; },
        });
        w.phone.use();
        await w.phone.rem.recomputeAndPush(w.ctx, { timeZone: 'UTC' });
        const up = w.server.puts.filter(([u, b]) => u === '/api/push/schedule' && b).at(-1)[1];
        const soon = (u) => u * 1000 < Date.now() + 24 * HOUR;
        seen.push([t, {
          server: up.entries.map((e) => e.fire_at_unix).filter(soon).map((u) => short(u * 1000)),
          chains: up.chains.map((c) => short(Number(c.callback.slice(2)) * 1000)),
          phone: device1.map((i) => i.fireAtUnix).filter(soon).map((u) => short(u * 1000)),
        }]);
      }
      return seen;
    };
    const lost = await run(true);
    expect(lost).toEqual(await run(false));
    const byTime = Object.fromEntries(lost);
    expect(byTime['26T07:55'].server).toContain('26T08:00');
    expect(byTime['26T07:55'].phone).toContain('26T08:00');
    expect(byTime['26T08:05'].chains).toContain('26T08:00');
  });
});

describe('an archive that lost', () => {
  // b, o. The dose snoozed before it stays hidden: the known limit.
  it('doses are due again from the repair on; one snoozed before stays hidden', async () => {
    const w = await account({ schedule: daily('08:00', '20:00') });
    at('25T08:30');
    await w.phone.sync1();
    await w.phone.act('25T08:00', 'snooze');
    await w.phone.sync1();
    await lose(w, { archived: true });
    const { all, wrote } = await meet(w);
    expect(wrote).toBe(1);
    const [row] = repairRows(await w.phone.rows('medsched'));
    expect(row).toMatchObject({ archived: false, clientTs: 0 });
    expect(row.boundary).toBeUndefined();
    const evening = await same(all, '25T20:30');
    expect(evening.doses).toContain('25T20:00 due');
    expect(evening.doses.some((x) => x.startsWith('25T08:00'))).toBe(false);
    expect(evening.repeats).toContain('25T20:00');
    expect((await same(all, '26T08:30')).doses).toContain('26T08:00 due');
  });

  it('an un-archive that lost: nothing is due or rings', async () => {
    const w = await account();
    at('24T07:00');
    await w.phone.save({ archived: true });
    await w.phone.sync1();
    await w.laptop.sync1();
    await lose(w, { archived: false });
    const { all, wrote } = await meet(w);
    expect(wrote).toBe(1);
    const seen = await same(all, '26T08:30');
    expect(seen.doses.filter((x) => x.startsWith('26T'))).toEqual([]);
    expect(seen.rings).toEqual([]);
  });
});

describe('rows that arrive in parts', () => {
  // i: the medicine row in one page of a pull, its history row in a later one.
  it('a pull that has only the first of a save\'s two rows writes nothing', async () => {
    const w = await account();
    at('25T09:00');
    await w.laptop.sync1({ repair: false });
    await w.laptop.save({ schedule: daily('20:00') });
    const put = (type, body) => w.laptop.sync.writeRecord(w.ctx, type, body, undefined, { flush: false });
    const history = (await w.laptop.rows('medsched')).at(-1);
    await w.laptop.sync.flushConfirmed(w.ctx);
    // On the server: the medicine op, 300 notes, the history op a week later.
    const inner = w.server.fetch;
    let held = null;
    let during = null;
    w.server.fetch = async (u, i) => {
      const url = new URL(String(u), 'https://account.example');
      if (url.pathname !== '/api/sync/ops' || i?.method === 'POST') return inner(u, i);
      url.searchParams.set('limit', '100');
      if (held && Number(url.searchParams.get('since')) >= held) during = await w.phone.router.repairHistory();
      return inner(url, i);
    };
    at('26T09:00');
    for (let n = 0; n < 300; n += 1) await put('note', { recordId: `n${n}`, clientTs: Date.now(), deleted: false, content: 'x' });
    await w.laptop.sync.flushConfirmed(w.ctx);
    await put('medication', { ...(await w.laptop.rows('medication'))[0], clientTs: Date.now(), schedule: daily('21:00') });
    for (let n = 300; n < 420; n += 1) await put('note', { recordId: `n${n}`, clientTs: Date.now(), deleted: false, content: 'x' });
    await w.laptop.sync.flushConfirmed(w.ctx);
    await put('medsched', { ...history, recordId: `${history.recordId}x`, clientTs: Date.now(), from: new Date().toISOString(), schedule: daily('21:00') });
    await w.laptop.sync.flushConfirmed(w.ctx);
    held = 300;
    expect(await w.phone.sync1()).toBe(0);
    expect(during).toBe(0);
    expect(JSON.parse((await w.phone.med()).schedule).times).toEqual(['21:00']);
    expect(repairRows(await w.phone.rows('medsched'))).toEqual([]);
  });

  it('nothing is written offline, nor before the first pull of a page load', async () => {
    const w = await account();
    await lose(w, { schedule: daily('20:00') });
    at('25T11:00');
    for (const d of [w.phone, w.laptop]) await d.sync1({ repair: false });
    const reloaded = await device(w.server, w.ctx, w.phone.idb);
    const { createApiRouter } = await import('../apishim.js');
    const router = createApiRouter(w.ctx, { origin: 'ui', timeZone: 'UTC', win: {}, rxnorm: null });
    expect(await router.repairHistory()).toBe(0);
    w.server.down = true;
    await reloaded.sync.pullOnOpen(w.ctx).catch(() => {});
    expect(await router.repairHistory()).toBe(0);
    w.server.down = false;
    await reloaded.sync.pullOnOpen(w.ctx);
    expect(await router.repairHistory()).toBe(1);
  });

  // j: a page without the repair keeps saving and losing.
  it('an old page adds at most one repair row per edit, and no loop', async () => {
    const w = await account();
    const times = ['20:00', '21:00', '22:00'];
    const edits = times.length;
    for (const [n, t] of times.entries()) {
      at(`${25 + n}T09:00`);
      await offline(w, w.phone, { schedule: daily(t) });
      at(`${25 + n}T10:00`);
      await w.laptop.sync1();
      await w.laptop.save({ name: `Testol ${n}` });
      await w.laptop.sync1();
      for (let i = 0; i < 4; i += 1) { await w.phone.sync1({ repair: false }); await w.laptop.sync1(); }
    }
    expect(repairRows(await w.laptop.rows('medsched')).length).toBe(edits);
    const ops = w.server.tags().length;
    for (let i = 0; i < 3; i += 1) { await w.phone.sync1({ repair: false }); expect(await w.laptop.sync1()).toBe(0); }
    expect(w.server.tags()).toHaveLength(ops);
  });
});

describe('two devices that keep different copies of the medicine', () => {
  // r and t, on devices: both saved in one millisecond, so neither copy beats the
  // other (sync.js: only a higher stamp wins) and each device keeps its own.
  it('settle after one repair, and the server gets nothing more', async () => {
    const w = await account();
    at('25T09:00');
    w.server.down = true;
    await w.phone.save({ schedule: daily('20:00') });
    await w.laptop.save({ schedule: daily('21:00') });
    w.server.down = false;
    at('25T10:00');
    for (let i = 0; i < 2; i += 1) for (const d of [w.phone, w.laptop]) await d.sync1();
    expect((await w.phone.med()).schedule).not.toBe((await w.laptop.med()).schedule);
    const count = async () => repairRows(await w.laptop.rows('medsched')).length;
    const rows = await count();
    expect(rows).toBeLessThanOrEqual(1);
    const ops = w.server.tags().length;
    for (let i = 1; i < 9; i += 1) { at(`2${5 + (i >> 1)}T1${i}:00`); expect(await w.phone.sync1()).toBe(0); expect(await w.laptop.sync1()).toBe(0); }
    expect(await count()).toBe(rows);
    expect(w.server.tags()).toHaveLength(ops);
  });
});

// A device that reloads the account while an edit of its own waits keeps its
// older copy. The stamps are far ahead of the clock (the laptop's ran an hour
// fast once), so the newest row, 08:20, is below every copy of the medicine.
// Compared with an account where nothing is ever repaired.
describe('a device with an older copy of the medicine writes nothing', () => {
  async function play({ repair, doses, old }) {
    const w = await account({ schedule: daily('09:30') });
    at('25T09:00');
    await w.laptop.save({ name: 'Testol neu' });
    at('25T08:01');
    for (const d of [w.laptop, w.phone]) await d.sync1({ repair });
    at('25T08:10');
    await offline(w, w.phone, { schedule: daily('20:00') });
    at('25T08:20');
    await w.laptop.save({ name: 'Testol forte' });
    await w.laptop.save({ schedule: daily('21:00') });
    if (old) { // the row as a page from before card_ts wrote it
      const { recordType, card_ts, ...row } = (await w.laptop.rows('medsched')).find((h) => h.schedule === daily('21:00'));
      await w.laptop.sync.writeRecord(w.ctx, 'medsched', { ...row, clientTs: row.clientTs + 1 }, undefined, { flush: false });
    }
    await w.laptop.sync1({ repair });
    at('25T08:30');
    const vault = await vaultOf(w.laptop);
    const file = JSON.parse(await vault.exportAll());
    if (doses) {
      const { intakes, items } = file.data.medications;
      const iso = '2026-12-24T00:30:00.000Z';
      intakes.push({ record_id: `intake-${items[0].id}-${Date.parse(iso) / 1000}`, medication_id: items[0].id, scheduled_at: iso, taken_at: iso, status: 'TAKEN', snoozed_until: null, source: 'schedule', tz: 'Asia/Tokyo' });
    }
    expect((await vault.importAll(JSON.stringify(file), { mode: 'merge' })).upload).toBe('synced');
    const seen = [];
    // The laptop is away until the next morning.
    for (const when of ['25T11:00', '25T21:30', '26T10:00', '26T21:30']) {
      at(when);
      await w.phone.sync1({ repair });
      if (when > '26') for (const d of [w.laptop, w.phone]) await d.sync1({ repair });
      seen.push([when, await look(w.phone), await look(w.laptop)]);
    }
    expect((await w.phone.med()).schedule).toBe(daily('20:00'));
    expect(repairRows(await w.laptop.rows('medsched')).filter((h) => h.clientTs === 0)).toEqual([]);
    return seen;
  }

  it.each([
    ['', false, false],
    [', the Merge writes a row of its own', true, false],
    [', the newest row has no card_ts', false, true],
    [', the older row has none, the Merge\'s has', true, true],
  ])('whatever the clocks say%s', async (_name, doses, old) => {
    const seen = await play({ repair: true, doses, old });
    expect(seen).toEqual(await play({ repair: false, doses, old }));
    expect(seen.at(-1)[1].doses).toContain('25T21:00 due');
    expect(seen.at(-1)[2].doses).toContain('25T21:00 due');
  });
});

describe('without an account', () => {
  const NONE = { fetch: async (u) => { throw new Error(`network used: ${u}`); } };
  const localPhone = async () => open(NONE, { accountId: 'local' }, { local: true });
  // The history row of a save cannot be stored; with `floor` the repair's neither.
  const failHistory = (floor) => {
    const real = IDBObjectStore.prototype.put;
    return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function put(v, ...r) {
      const q = real.call(this, v, ...r);
      if (this.name === 'records' && v?.recordType === 'medsched' && (floor || v.clientTs !== 0)) this.transaction._abort('QuotaExceededError');
      return q;
    });
  };
  const started = async () => {
    at('20T07:00');
    const p = await localPhone();
    await p.api('/api/medications', 'POST', { name: 'Testol', dosage: '5 mg', schedule: daily('08:00') });
    at('25T09:00');
    return p;
  };
  const views = async (p) => {
    const seen = [];
    for (const t of ['25T20:30', '26T07:55', '26T08:30', '26T20:30']) { at(t); seen.push([t, await look(p)]); }
    return seen;
  };
  const control = async () => {
    const p = await started();
    await p.save({ schedule: daily('20:00') });
    return views(p);
  };

  // c
  it('a save that stops after the medicine is repaired at once', async () => {
    const p = await started();
    const put = failHistory(false);
    await expect(p.save({ schedule: daily('20:00') })).rejects.toThrow();
    put.mockRestore();
    expect(repairRows(await p.rows('medsched'))).toHaveLength(1);
    expect(await p.repair()).toBe(0);
    expect(await views(p)).toEqual(await control());
  });

  it('or by the next start, when the disk took no history row at all', async () => {
    const noise = vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = await started();
    const put = failHistory(true);
    await expect(p.save({ schedule: daily('20:00') })).rejects.toThrow();
    put.mockRestore();
    expect(noise.mock.calls.flat()).toContain('[cloud shim] medicine history repair failed');
    noise.mockRestore();
    expect(repairRows(await p.rows('medsched'))).toEqual([]);
    at('25T09:10');
    expect(await p.repair()).toBe(1);
    expect(await p.repair()).toBe(0);
    expect(await views(p)).toEqual(await control());
  });

  // d
  // Known limit (bd med-2cxg, RH2CX-7): a backup carries no card_ts, as an import
  // stamps its rows anew, and a newest row without it is not answered. The fault
  // comes back with the backup and stays until the times are changed again.
  it('a restored backup brings the fault back, and no start repairs it', async () => {
    const noise = vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = await started();
    const put = failHistory(true);
    await expect(p.save({ schedule: daily('20:00') })).rejects.toThrow();
    put.mockRestore();
    noise.mockRestore();
    const vault = async () => (await import('../local-policy.js')).LOCAL_VAULT;
    p.use();
    const file = await (await vault()).exportAll();
    const q = await localPhone();
    const kv = new Map();
    const storage = { getItem: (k) => kv.get(k) ?? null, setItem: (k, v) => kv.set(k, String(v)), removeItem: (k) => kv.delete(k) };
    at('25T10:00');
    await (await vault()).importAll(file, { win: { localStorage: storage, sessionStorage: storage, location: { reload() {} } } });
    for (const t of ['25T10:10', '26T10:00']) { at(t); expect(await q.repair()).toBe(0); }
    expect((await q.med()).schedule).toBe(daily('20:00'));
    expect((await q.rows('medsched')).map((h) => h.schedule)).toEqual([daily('08:00')]);
  });
});

// k. Whoever has nothing to repair gets no row and no upload.
describe('an account whose history says what the cards say', () => {
  it('no row and no op on any start or sync, whatever its rows look like', async () => {
    const w = await account({ policy: 'medium' });
    const post = (body) => w.phone.api('/api/medications', 'POST', { dosage: '1 mg', schedule: daily('08:00'), ...body });
    const meds = async () => w.phone.api('/api/medications?archived=true', 'GET');
    const save = async (name, over) => {
      vi.setSystemTime(Date.now() + 6e4);
      const m = (await meds()).find((x) => x.name === name);
      await w.phone.api(`/api/medications/${m.id}`, 'POST', { ...m, ...over });
    };
    at('21T09:00');
    await post({ name: 'Edited' });
    await save('Edited', { schedule: daily('09:00', '21:00') });
    await save('Edited', { schedule: SAT });
    await post({ name: 'Archived twice' });
    for (const archived of [true, false, true]) await save('Archived twice', { archived });
    await post({ name: 'Back again' });
    for (const archived of [true, false]) await save('Back again', { archived });
    await post({ name: 'As needed', schedule: JSON.stringify({ type: 'as_needed' }) });
    await post({ name: 'Gone' });
    await save('Gone', { archived: true });
    const gone = (await meds()).find((x) => x.name === 'Gone');
    await w.phone.api(`/api/medications/${gone.id}`, 'DELETE');
    // Old shapes, as earlier builds and a Merge across zones wrote them.
    const raw = (type, body) => w.phone.sync.writeRecord(w.ctx, type, { deleted: false, clientTs: Date.now(), ...body }, undefined, { flush: false });
    const card = (id, over) => raw('medication', {
      recordId: id, name: `Old ${id}`, dosage: '1 mg', schedule: daily('08:00'), archived: false, supplement: false,
      start_date: null, end_date: null, inventory_count: null, created_at: '2026-11-01T00:00:00.000Z', ...over,
    });
    const hist = (id, n, over) => raw('medsched', {
      recordId: `medsched-${id}-${n}`, medication_id: id, schedule: daily('08:00'), tz_shift_policy: 'flexible', from: '2026-11-01T00:00:00.000Z', ...over,
    });
    await card(11, {}); // no history at all, no policy
    await card(12, { archived: true }); await hist(12, 1, {}); // archived before flips were kept
    await card(13, {}); await hist(13, 1, { schedule: daily('07:00') });
    await hist(13, 2, { from: '2026-12-10T00:00:00.000Z', regen_floor: '2026-12-26T00:00:00.000Z', merged: true });
    await card(14, { schedule: daily('10:00') }); await hist(14, 1, {});
    await hist(14, 2, { from: '2026-12-29T00:00:00.000Z', schedule: daily('10:00') }); // a clock that ran ahead
    await card(15, { schedule: '08:00' }); await hist(15, 1, { schedule: '08:00' });
    await card(16, { schedule: '' }); await hist(16, 1, { schedule: '' });
    await w.phone.sync1();
    // A zone plan under way.
    at('24T09:00');
    expect((await w.phone.api('/api/settings', 'POST', { timezone: 'Asia/Tokyo' })).planCreated).toBe(true);
    await w.phone.api('/api/tz-plan/current/approve', 'POST', {});
    await w.phone.sync1();
    await w.laptop.sync1();
    const rows = await w.phone.rows('medsched');
    const ops = w.server.tags().length;
    for (const t of ['24T09:10', '24T20:30', '25T08:30', '26T12:00', '30T12:00']) {
      at(t);
      for (const d of [w.phone, w.laptop, await w.open()]) {
        expect(await d.sync1()).toBe(0);
        expect((await d.sync.getSyncStatus(w.ctx)).pendingCount).toBe(0);
      }
    }
    expect(await w.phone.rows('medsched')).toEqual(rows);
    expect(w.server.tags()).toHaveLength(ops);
  });
});

describe('historyRepairs', () => {
  const med = (over = {}) => ({ recordId: 1, clientTs: 5000, schedule: daily('08:00'), tz_shift_policy: 'flexible', archived: false, created_at: '2026-12-01T00:00:00.000Z', ...over });
  const row = (over = {}) => ({ recordId: 'medsched-1-1-base', clientTs: 1, card_ts: 1, medication_id: 1, schedule: daily('08:00'), tz_shift_policy: 'flexible', from: '2026-12-01T00:00:00.000Z', ...over });
  const run = (m, scheds, when = '25T11:00') => historyRepairs({ medications: [m], scheds, timeZone: 'UTC', nowMs: ms(when) });

  // h
  it('a history row ahead of the clock gets one row after it, and no second', () => {
    const scheds = [row(), row({ recordId: 'medsched-1-2-x', from: '2026-12-28T09:00:00.000Z', schedule: daily('20:00') })];
    const [fix, ...more] = run(med(), scheds);
    expect(more).toEqual([]);
    expect(fix).toMatchObject({ from: '2026-12-28T09:00:00.001Z', schedule: daily('08:00'), clientTs: 0 });
    expect(run(med(), [...scheds, fix])).toEqual([]);
    expect(run(med(), [...scheds, fix], '30T11:00')).toEqual([]);
  });

  it('a Merge\'s floor ahead of the clock: the row starts after the floor', () => {
    const scheds = [row({ regen_floor: '2026-12-26T00:00:00.000Z', schedule: daily('20:00') })];
    expect(run(med(), scheds)[0].from).toBe('2026-12-26T00:00:00.001Z');
  });

  it('the zone policy alone, or archived alone, is a mismatch too, without a dose decided', () => {
    const [policy] = run(med({ tz_shift_policy: 'strict' }), [row()]);
    expect(policy).toMatchObject({ tz_shift_policy: 'strict' });
    expect(policy).not.toHaveProperty('archived');
    expect(policy).not.toHaveProperty('boundary');
    const [flip] = run(med(), [row({ archived: true }), row({ recordId: 'medsched-1-9', from: '2026-12-02T00:00:00.000Z' })]);
    expect(flip.archived).toBe(false);
    expect(flip).not.toHaveProperty('boundary');
  });

  it('the same repair made twice has one id; at another moment another', () => {
    const scheds = [row({ schedule: daily('20:00') })];
    expect(run(med(), scheds)).toEqual(run(med(), scheds));
    expect(run(med(), scheds)[0].recordId).not.toBe(run(med(), scheds, '25T11:01')[0].recordId);
  });

  it('keeps no time of the old schedule', () => {
    const [fix] = run(med(), [row({ schedule: daily('20:00') })]);
    const hours = fix.boundary[0].kept.map((id) => new Date(Number(id.split('-').at(-1)) * 1000).getUTCHours());
    expect(hours.every((h) => h === 8)).toBe(true);
  });

  // r: one stamp, two bodies; the higher body answers the other's repair, once.
  it('two copies with one stamp settle', () => {
    let scheds = [row({ schedule: daily('12:00') })];
    const cards = [med(), med({ schedule: daily('20:00') })];
    const counts = [];
    for (let i = 0; i < 6; i += 1) { for (const m of cards) scheds = [...scheds, ...run(m, scheds, `25T1${i}:00`)]; counts.push(scheds.length); }
    expect(counts.at(-1)).toBe(counts[1]);
    expect(scheds.at(-1).schedule).toBe(daily('20:00'));
    expect(scheds.length).toBeLessThanOrEqual(3);
  });

  // s: nor is a repair row from a backup, which carries no card_ts.
  it('a newest row without card_ts is not answered, whatever its own stamp', () => {
    for (const clientTs of [1, 9000]) {
      const old = row({ clientTs, card_ts: undefined, from: '2026-12-25T09:00:00.000Z', schedule: daily('20:00') });
      expect(run(med(), [row(), old])).toEqual([]);
      expect(run(med(), [row(), { ...old, card_ts: 1 }])).toHaveLength(1);
    }
  });

  it('nor is anything written while any row was made with a higher copy', () => {
    const newest = row({ recordId: 'medsched-1-9', from: '2026-12-25T09:00:00.000Z', schedule: daily('20:00') });
    expect(run(med(), [row({ card_ts: 5001 }), newest])).toEqual([]);
    expect(run(med(), [row({ card_ts: 5000 }), newest])).toHaveLength(1);
  });

  // t: the state of med-6ml3, a device that keeps the lower copy.
  it('the device with the lower copy writes nothing, also at one stamp', () => {
    const lost = [row({ schedule: daily('12:00') })];
    for (const [high, low] of [[med(), med({ clientTs: 3000, schedule: daily('20:00') })], [med({ schedule: daily('20:00') }), med()]]) {
      const scheds = [...lost, ...run(high, lost)];
      expect(scheds).toHaveLength(2);
      for (let i = 2; i < 8; i += 1) { expect(run(low, scheds, `25T1${i}:00`)).toEqual([]); expect(run(high, scheds, `25T1${i}:00`)).toEqual([]); }
    }
  });

  it('two devices that keep different copies of one medicine do not answer each other for ever', () => {
    let scheds = [row({ schedule: daily('12:00') })];
    const cards = [med(), med({ clientTs: 3000, schedule: daily('20:00') })];
    for (let i = 0; i < 6; i += 1) for (const m of cards) scheds = [...scheds, ...run(m, scheds, `25T1${i}:00`)];
    expect(scheds.length).toBeLessThanOrEqual(3);
  });
});

// q: random accounts. Each seed plays the same days twice, with lost edits and
// the repair and without either; from the start of the repair's local day on both
// show the same doses, ask the same repeats, ring at the same times and answer
// Take alike. `CXG_SEED=<first> CXG_SEEDS=<count>` runs others.
// Two shapes may differ (bd med-2cxg, RH2CX-4); their seeds carry the name, nobody
// takes a dose in them, and what may differ is all that is let through:
//   - LATE: a zone change made before the repair on a device that syncs after it
//     (bd med-3vh5). From 48 hours after the repair on nothing differs.
//   - OLD: rows without `boundary`, the times changed this morning, the zone
//     after that. The control then lists a dose from before that change as due,
//     which was never asked for; the repaired account does not.
describe('random accounts against the same ones that never lost an edit', () => {
  const TIMES = [
    daily('08:00'), daily('20:00'), daily('09:30'), daily('08:00', '20:00'), daily('08:00', '21:00'), daily('09:00', '21:00'), daily('07:00', '13:00', '22:00'),
    SAT, SUN, weekly([5, 6], '08:00', '18:00'), weekly([1, 3, 5], '21:00'),
  ];
  const VIEWS = ['25T10:20', '25T11:10', '25T20:30', '26T00:30', '26T07:55', '26T10:30', '26T22:30', '27T10:30', '28T10:30', '30T10:30'];
  const HOURS_BEHIND = { 'America/New_York': 5, 'Asia/Tokyo': -9, 'Europe/Berlin': -1 };

  const LATE = 'late zone change';
  const OLD = 'old rows, changed this morning, then the zone';

  function caseOf(seed) {
    let x = (seed * 2654435761) >>> 0;
    const next = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
    for (let i = 0; i < 5; i += 1) next();
    const pick = (a) => a[Math.floor(next() * a.length)];
    const c = { seed, kept: pick(TIMES) };
    c.other = pick(TIMES.filter((t) => t !== c.kept));
    // The times really changed before: there and back the day before, or on the
    // morning itself after a dose was taken. `old`: rows from before `boundary`.
    c.honest = pick(['none', 'none', 'there and back', 'same day']);
    c.old = next() < 0.2;
    c.lost = [pick(TIMES.filter((t) => t !== c.kept)), ...(next() < 0.3 ? [c.other] : [])];
    c.policy = pick(['flexible', 'flexible', 'medium', 'strict']);
    c.zone = pick([null, null, ...Object.keys(HOURS_BEHIND)]);
    c.moveAt = c.zone && pick(['23T12:00', '25T10:30', '25T21:30', '26T12:30']);
    c.meetAt = pick(['25T10:10', '25T11:00', '25T20:10', '26T07:50', '26T10:00']);
    c.merge = next() < 0.2;
    c.late = c.moveAt === '25T10:30' && c.meetAt > c.moveAt && next() < 0.5;
    if (c.late) c.known = LATE;
    else if (c.old && c.honest === 'same day' && c.zone && c.moveAt > '25T08:40') c.known = OLD;
    return c;
  }

  // A Merge of a file whose last two doses were taken in Tokyo, as cloud-boot.js
  // CloudVault.importAll does it (web/domain/vault.js).
  async function mergeFromTokyo(d) {
    const vault = await vaultOf(d);
    const file = JSON.parse(await vault.exportAll());
    const { items, intakes } = file.data.medications;
    for (const when of ['23T00:30', '24T00:30']) {
      const iso = new Date(ms(when)).toISOString();
      intakes.push({ record_id: `intake-${items[0].id}-${ms(when) / 1000}`, medication_id: items[0].id, scheduled_at: iso, taken_at: iso, status: 'TAKEN', snoozed_until: null, source: 'schedule', tz: 'Asia/Tokyo' });
    }
    expect((await vault.importAll(JSON.stringify(file), { mode: 'merge' })).upload).toBe('synced');
  }

  async function play(c, faulty) {
    const w = await account({ schedule: c.honest === 'same day' ? c.other : c.kept, policy: c.policy });
    const both = async () => { for (const d of [w.laptop, w.phone, w.laptop]) await d.sync1(); };
    let moved = false;
    const setZone = async (d) => {
      if ((await d.api('/api/settings', 'POST', { timezone: c.zone })).planCreated) await d.api('/api/tz-plan/current/approve', 'POST', {});
      moved = true;
    };
    const moveZone = async () => {
      at(c.moveAt);
      await w.laptop.sync1();
      await setZone(w.laptop);
      await w.laptop.sync1();
    };
    if (c.zone && c.moveAt < '24') { await moveZone(); await both(); }
    if (c.honest === 'there and back') {
      at('24T09:00'); await w.laptop.save({ schedule: c.other });
      at('24T15:00'); await w.laptop.save({ schedule: c.kept });
      await both();
    }
    if (c.merge) { at('24T18:00'); await both(); await mergeFromTokyo(w.laptop); await both(); }
    const take = async (d, from) => {
      const list = await d.api(`/api/doses?from=${new Date(from).toISOString()}&to=${new Date(Date.now()).toISOString()}`, 'GET');
      const dose = list.find((x) => x.state === 'due');
      if (dose) await d.api('/api/doses/act', 'POST', { occ_ids: [dose.occId], action: 'take' });
      return [dose ? short(dose.plannedAt) : 'none', (await d.med()).inventory_count];
    };
    if (c.honest === 'same day') {
      at('25T08:30'); await both(); await take(w.laptop, ms('25T00:00'));
      at('25T08:40'); await w.laptop.save({ schedule: c.kept }); await both();
    }
    if (c.old) {
      for (const { boundary, recordType, ...row } of await w.laptop.rows('medsched')) await w.laptop.sync.writeRecord(w.ctx, 'medsched', { ...row, clientTs: row.clientTs + 1 }, undefined, { flush: false });
      await both();
    }
    at('25T08:55');
    await both();
    if (faulty) await lose(w, ...c.lost.map((schedule) => ({ schedule })));
    let tablet;
    if (c.late) {
      at('25T10:20');
      tablet = await w.open();
      await tablet.sync1({ repair: false });
      at(c.moveAt);
      w.server.down = true;
      await setZone(tablet);
      await tablet.sync.flushConfirmed(w.ctx);
      w.server.down = false;
    } else if (c.zone && !moved && c.moveAt < c.meetAt) await moveZone();
    const { all, wrote } = await meet(w, c.meetAt);
    if (tablet) { vi.setSystemTime(Date.now() + 3e5); await tablet.sync1(); all.push(tablet); }
    if (faulty) expect(wrote).toBeLessThanOrEqual(1);

    const behind = moved && !c.late ? HOURS_BEHIND[c.zone] * HOUR : 0;
    const start = Math.floor((ms(c.meetAt) - behind) / (24 * HOUR)) * 24 * HOUR + behind;
    const seen = [];
    for (const [n, when] of VIEWS.entries()) {
      if (when <= c.meetAt) continue;
      if (c.zone && !moved && when > c.moveAt) await moveZone();
      const s = await same(all, when);
      seen.push([when, { ...s, doses: s.doses.filter((x) => x >= short(start)), repeats: s.repeats.filter((x) => x >= short(start)) }]);
      // By hand: every time of the card in the next 24 hours is listed and rings.
      if (!c.zone && !c.merge) {
        const { times, days } = JSON.parse(c.kept);
        const ahead = [0, 24 * HOUR].flatMap((d) => times.map((t) => Date.parse(`${new Date(Date.now() + d).toISOString().slice(0, 10)}T${t}:00Z`)))
          .filter((u) => u > Date.now() && u < Date.now() + 24 * HOUR && (!days || days.includes(new Date(u).getUTCDay()))).map(short);
        expect(s.rings).toEqual(expect.arrayContaining(ahead));
        expect(s.doses.map((x) => x.split(' ')[0])).toEqual(expect.arrayContaining(ahead));
      }
      if (!c.known && (c.seed + n) % 3 === 0) { seen.push(['Take', ...await take(all[1], start)]); await all[1].sync1(); }
    }
    return seen;
  }

  const first = Number(process.env.CXG_SEED || 1);
  const cases = Array.from({ length: Number(process.env.CXG_SEEDS || 12) }, (_, i) => caseOf(first + i));
  // What may differ in a known shape, taken out of both.
  const judged = (seen, c) => {
    if (!c.known) return seen;
    const from = c.known === LATE ? short(ms(c.meetAt) + 48 * HOUR) : '25T08:40';
    const keep = (x) => x >= from;
    return seen.map(([when, s]) => [when, { doses: s.doses.filter(keep), repeats: s.repeats.filter(keep), rings: s.rings.filter(keep) }]);
  };
  it.each(cases.map((c) => [`seed ${c.seed}${c.known ? ` (${c.known})` : ''}`, c]))('%s', async (_name, c) => {
    const got = judged(await play(c, true), c);
    expect(got, JSON.stringify(c)).toEqual(judged(await play(c, false), c));
  }, 60000);

  // The dose too many of a late zone change is an ordinary one: answered once, it
  // is gone on every device, and the real dose of that day stays open.
  it.each([['skip', 'skipped', 30], ['take', 'taken', 29]])('late zone change: %s closes a dose too many for good', async (action, state, stock) => {
    const play2 = async (faulty) => {
      const w = await account({ schedule: daily('08:00'), policy: 'flexible' });
      at('25T08:55');
      for (const d of [w.laptop, w.phone]) await d.sync1();
      if (faulty) await lose(w, { schedule: daily('20:00') });
      at('25T10:20');
      const tablet = await w.open();
      await tablet.sync1({ repair: false });
      at('25T10:30');
      w.server.down = true;
      if ((await tablet.api('/api/settings', 'POST', { timezone: 'Asia/Tokyo' })).planCreated) await tablet.api('/api/tz-plan/current/approve', 'POST', {});
      await tablet.sync.flushConfirmed(w.ctx);
      w.server.down = false;
      const { all } = await meet(w);
      at('25T11:05');
      await tablet.sync1();
      return { w, all: [...all, tablet] };
    };
    const good = await play2(false);
    const want = (await same(good.all, '26T10:00')).doses;
    const { w, all } = await play2(true);
    const got = (await same(all, '26T10:00')).doses;
    const extra = got.filter((x) => !want.includes(x));
    expect(extra).toEqual(['26T08:00 due']);
    await w.laptop.act('26T08:00', action);
    await w.laptop.sync1();
    const closed = got.map((x) => (x === extra[0] ? `26T08:00 ${state}` : x));
    const after = await same([...all, await w.open()], '26T10:05');
    expect(after.doses).toEqual(closed);
    expect(after.repeats).not.toContain('26T08:00');
    for (const when of ['27T10:00', '28T10:00']) {
      const { doses, repeats, rings } = await same(all, when);
      const control = await same(good.all, when);
      expect(doses.filter((x) => !x.startsWith('26T08:00'))).toEqual(control.doses);
      expect({ repeats, rings }).toEqual({ repeats: control.repeats, rings: control.rings });
    }
    for (const d of all) expect((await d.med()).inventory_count).toBe(stock);
  }, 60000);

  // The first seed of each shape, whatever part of the list runs.
  it.each([LATE, OLD])('%s: only what is known differs', async (known) => {
    const c = Array.from({ length: 400 }, (_, i) => caseOf(i + 1)).find((x) => x.known === known);
    expect(judged(await play(c, true), c)).toEqual(judged(await play(c, false), c));
  }, 60000);
});
