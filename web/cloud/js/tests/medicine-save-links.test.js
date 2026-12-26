// What a save of a medicine leaves in the store (bd med-2cxg): the record and its
// history rows in one piece, linked by card_ts, sched_row, of, prev and named
// (medschedule.js SAVE_LINK_FIELDS). Nothing reads the links yet, so each writer
// is pinned here. Real sync.js, router and crypto on simulated devices.
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import { IDBObjectStore } from 'fake-indexeddb';
import { device, failRecordPutOnce, fixtureAccount, syncServer } from './helpers/two-devices.js';

const T = (s) => Date.parse(`2026-12-${s}:00Z`);
const at = (s) => vi.setSystemTime(T(s));
const daily = (...times) => JSON.stringify({ type: 'daily', times });
const LINKS = ['card_ts', 'sched_row', 'of', 'prev', 'named'];
const links = (r) => Object.fromEntries(LINKS.filter((k) => k in r).map((k) => [k, r[k]]));
const isBase = (r) => r.recordId.endsWith('-base');

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at('20T07:00'); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock('../reminders.js');
});

async function open(server, ctx, { local = false } = {}) {
  vi.doMock('../reminders.js', async (o) => ({
    ...(await o()), scheduleReminderRecompute: () => {}, cancelMedRefire: async () => {}, rearmMedRefire: async () => {},
  }));
  const d = await device(server, ctx);
  const { createApiRouter } = await import('../apishim.js');
  const port = local ? d.sync.localRecordsPort() : d.sync.recordsPort(ctx, undefined, { deferFlush: true });
  const router = createApiRouter(ctx, { origin: 'ui', timeZone: 'UTC', win: {}, rxnorm: null, recordsPort: () => port });
  const api = (path, method, body) => { d.use(); return router(path, method, body); };
  const card = async () => { d.use(); return (await port.list('medication'))[0]; };
  return Object.assign(d, {
    port, api, card,
    create: (over) => api('/api/medications', 'POST', { name: 'Testol', dosage: '5 mg', schedule: daily('08:00'), ...over }),
    save: async (over) => api(`/api/medications/${(await card()).recordId}`, 'POST', over),
    // Oldest first; in one second the row the record names comes last.
    rows: async () => {
      d.use();
      const { sched_row: named } = await card();
      return (await port.list('medsched')).sort((a, b) => Date.parse(a.from) - Date.parse(b.from) || (a.recordId === named) - (b.recordId === named));
    },
    // As a page from before the links saves it: every field it does not know is kept.
    oldPageSaves: async (over) => { const c = await card(); return port.put('medication', { ...c, ...over, clientTs: Date.now() }); },
    pull: () => { d.use(); return d.sync.pullOnOpen(ctx); },
    flush: () => { d.use(); return d.sync.flushConfirmed(ctx); },
  });
}

async function phone(opts) {
  const server = syncServer();
  const ctx = await fixtureAccount();
  const d = await open(server, ctx, opts);
  if (!opts?.local) await d.pull();
  return { server, ctx, d };
}

// A medicine from before its history was kept (bd med-wi09.9).
const OLD_MED = {
  recordId: 7, clientTs: T('01T09:00'), deleted: false, name: 'Testol', dosage: '5 mg', schedule: daily('08:00'), archived: false,
  supplement: false, start_date: null, end_date: null, inventory_count: null, tz_shift_policy: 'flexible', created_at: '2026-12-01T09:00:00.000Z',
};

describe.each([['with an account', {}], ['on this device only', { local: true }]])('each writer, %s', (_where, opts) => {
  it('a new medicine names its first row', async () => {
    const { d } = await phone(opts);
    await d.create({ inventory_count: 30 });
    const [row] = await d.rows();
    const card = await d.card();
    expect(links(card)).toEqual({ sched_row: row.recordId });
    expect(links(row)).toEqual({ card_ts: T('20T07:00'), of: row.recordId });
  });

  it('new times: the row has the stamp its record really got, and the row before it', async () => {
    const { d } = await phone(opts);
    await d.create();
    const [base] = await d.rows();
    // A device whose clock is ahead saved the record last.
    await d.port.put('medication', { ...(await d.card()), clientTs: T('24T07:00') });
    at('21T09:00');
    await d.save({ schedule: daily('20:00') });
    const [, row] = await d.rows();
    const card = await d.card();
    expect(card.clientTs).toBe(T('24T07:00') + 1);
    expect(links(card)).toEqual({ sched_row: row.recordId });
    expect(links(row)).toEqual({ card_ts: card.clientTs, of: row.recordId, prev: base.recordId });
  });

  it('new times of a medicine without history: the backfilled first row has no link, the new one names it', async () => {
    const { d } = await phone(opts);
    await d.port.put('medication', OLD_MED);
    await d.save({ schedule: daily('20:00') });
    const [base, row] = await d.rows();
    expect(isBase(base)).toBe(true);
    expect(base).toEqual({
      recordId: base.recordId, recordType: 'medsched', clientTs: 0, deleted: false, medication_id: 7,
      schedule: daily('08:00'), tz_shift_policy: 'flexible', from: OLD_MED.created_at,
    });
    expect(links(await d.card())).toEqual({ sched_row: row.recordId });
    expect(links(row)).toEqual({ card_ts: (await d.card()).clientTs, of: row.recordId, prev: base.recordId });
  });

  it('a rename of a medicine without history names the row to come, and the next new times too', async () => {
    const { d } = await phone(opts);
    await d.port.put('medication', OLD_MED);
    await d.save({ name: 'Testol forte' });
    expect(await d.rows()).toEqual([]);
    const { sched_row: named } = await d.card();
    at('21T09:00');
    await d.save({ schedule: daily('20:00') });
    const [base, row] = await d.rows();
    expect([base.recordId, links(base)]).toEqual([named, {}]);
    expect(links(row)).toEqual({ card_ts: T('21T09:00'), of: row.recordId, prev: named });
  });

  it('the first new times on this version of a medicine with history: prev is the newest row', async () => {
    const { d } = await phone(opts);
    await d.create();
    at('21T09:00');
    await d.save({ schedule: daily('12:00') });
    const newest = (await d.rows()).at(-1);
    const { sched_row: _gone, ...without } = await d.card();
    await d.port.put('medication', without);
    at('22T09:00');
    await d.save({ schedule: daily('20:00') });
    const row = (await d.rows()).at(-1);
    expect(links(row)).toEqual({ card_ts: T('22T09:00'), of: row.recordId, prev: newest.recordId });
  });

  it('archive, and new times with the restore: one save, one name', async () => {
    const { d } = await phone(opts);
    await d.create();
    const [base] = await d.rows();
    at('21T09:00');
    await d.save({ archived: true });
    const archive = (await d.rows()).at(-1);
    expect(archive.archived).toBe(true);
    expect(links(archive)).toEqual({ card_ts: T('21T09:00'), of: archive.recordId, prev: base.recordId });
    at('22T09:00');
    await d.save({ archived: false, schedule: daily('20:00') });
    const [times, back] = (await d.rows()).slice(-2);
    expect([times.archived, back.archived]).toEqual([undefined, false]);
    expect((await d.card()).sched_row).toBe(back.recordId);
    for (const r of [times, back]) expect(links(r)).toEqual({ card_ts: T('22T09:00'), of: back.recordId, prev: archive.recordId });
  });

  it('back from an archive the history does not have: its "was archived" row belongs to the save', async () => {
    const { d } = await phone(opts);
    await d.port.put('medication', { ...OLD_MED, archived: true });
    await d.save({ archived: false });
    const [was, back] = await d.rows();
    expect([was.archived, back.archived]).toEqual([true, false]);
    const base = `medsched-7-${T('01T09:00') / 1000}-base`;
    for (const r of [was, back]) expect(links(r)).toEqual({ card_ts: (await d.card()).clientTs, of: back.recordId, named: base });
  });

  it('a rename and a restock carry the name on; a record without one gets the newest row from a rename only', async () => {
    const { d } = await phone(opts);
    await d.create({ inventory_count: 30 });
    const [row] = await d.rows();
    const { recordId } = await d.card();
    at('21T09:00');
    await d.save({ name: 'Testol forte' });
    await d.api(`/api/medications/${recordId}/restock`, 'POST', { quantity: 5 });
    expect(await d.card()).toMatchObject({ name: 'Testol forte', inventory_count: 35, sched_row: row.recordId });
    const { sched_row: _gone, ...without } = await d.card();
    await d.port.put('medication', without);
    await d.api(`/api/medications/${recordId}/restock`, 'POST', { quantity: 5 });
    expect(await d.card()).toMatchObject({ inventory_count: 40 });
    expect(links(await d.card())).toEqual({}); // derived: the same body on each device
    await d.save({ name: 'Testol' });
    expect(links(await d.card())).toEqual({ sched_row: row.recordId });
    expect(await d.rows()).toHaveLength(1);
  });

  it('new times after an archive that had no history: the first row filled in has no link though the record names a row', async () => {
    const { d } = await phone(opts);
    await d.port.put('medication', OLD_MED);
    await d.save({ archived: true });
    const [archive] = await d.rows();
    at('21T09:00');
    await d.save({ schedule: daily('12:00') });
    const rows = await d.rows();
    expect(rows).toHaveLength(3);
    const base = rows.find(isBase);
    expect(base.clientTs).toBe(0);
    expect(links(base)).toEqual({});
    expect(links(rows.at(-1))).toEqual({ card_ts: T('21T09:00'), of: rows.at(-1).recordId, prev: archive.recordId });
  });

  it('a rename carries the name on though a newer row, as a Merge writes one, says the record too', async () => {
    const { d } = await phone(opts);
    await d.create();
    const [row] = await d.rows();
    await d.port.put('medsched', { ...row, recordId: `medsched-${row.medication_id}-${T('21T09:00') / 1000}-merge`, clientTs: T('21T09:00'), from: '2026-12-21T09:00:00.000Z' });
    at('22T09:00');
    await d.save({ name: 'Testol forte' });
    expect(await d.card()).toMatchObject({ name: 'Testol forte', sched_row: row.recordId });
  });

  it.each([
    ['other times', { schedule: daily('12:00') }],
    ['another policy', { tz_shift_policy: 'strict' }],
    ['the archive', { archived: true }],
  ])('an older page saved %s and carried the name on: named, no prev, and a rename names no row', async (_what, over) => {
    const { d } = await phone(opts);
    await d.create();
    const [row] = await d.rows();
    at('21T09:00');
    await d.oldPageSaves(over);
    expect((await d.card()).sched_row).toBe(row.recordId);
    const { sched_row: _gone, ...without } = await d.card();
    at('22T09:00');
    await d.save({ schedule: daily('20:00') });
    const next = (await d.rows()).at(-1);
    expect(links(next)).toEqual({ card_ts: T('22T09:00'), of: next.recordId, named: row.recordId });
    await d.port.del('medsched', next.recordId);
    await d.port.put('medication', { ...without, clientTs: T('23T09:00') });
    await d.save({ name: 'Testol forte' });
    expect(links(await d.card())).toEqual({});
  });

  it('new times when the record names no row and its newest one says something else: no prev, no named, and the new row is named', async () => {
    const { d } = await phone(opts);
    await d.create();
    const { sched_row: _gone, ...without } = await d.card();
    await d.port.put('medication', { ...without, clientTs: T('21T09:00'), schedule: daily('12:00') });
    at('22T09:00');
    await d.save({ schedule: daily('20:00') });
    const next = (await d.rows()).at(-1);
    expect(links(next)).toEqual({ card_ts: T('22T09:00'), of: next.recordId });
    expect((await d.card()).sched_row).toBe(next.recordId);
  });

  it('archive, and the restore with new times, after an older page\'s new times: each row of the save has named', async () => {
    const { d } = await phone(opts);
    await d.create();
    const [row] = await d.rows();
    at('21T09:00');
    await d.oldPageSaves({ schedule: daily('12:00') });
    at('22T09:00');
    await d.save({ archived: true });
    const archive = (await d.rows()).at(-1);
    expect(links(archive)).toEqual({ card_ts: T('22T09:00'), of: archive.recordId, named: row.recordId });
    at('23T09:00');
    await d.oldPageSaves({ schedule: daily('13:00') });
    at('24T09:00');
    await d.save({ archived: false, schedule: daily('20:00') });
    const [times, back] = (await d.rows()).slice(-2);
    for (const r of [times, back]) expect(links(r)).toEqual({ card_ts: T('24T09:00'), of: back.recordId, named: archive.recordId });
  });

  it('back from an older page\'s archive: the "was archived" row has named too', async () => {
    const { d } = await phone(opts);
    await d.create();
    const [row] = await d.rows();
    at('21T09:00');
    await d.oldPageSaves({ archived: true });
    at('22T09:00');
    await d.save({ archived: false });
    const [, was, back] = await d.rows();
    expect([was.archived, back.archived]).toEqual([true, false]);
    for (const r of [was, back]) expect(links(r)).toEqual({ card_ts: T('22T09:00'), of: back.recordId, named: row.recordId });
  });

  it('new times before the row the record names has arrived: named, and the row changes nothing later', async () => {
    const { d } = await phone(opts);
    await d.create();
    const card = await d.card();
    const [base] = await d.rows();
    // The pull stopped after the record: the row of its new times is not here yet.
    const late = { ...base, recordId: `medsched-${card.recordId}-${T('21T09:00') / 1000}-late`, clientTs: T('21T09:00'), schedule: daily('12:00'), from: '2026-12-21T09:00:00.000Z' };
    await d.port.put('medication', { ...card, clientTs: T('21T09:00'), schedule: daily('12:00'), sched_row: late.recordId });
    at('21T10:00');
    await d.save({ schedule: daily('20:00') });
    const row = (await d.rows()).at(-1);
    const own = { card_ts: T('21T10:00'), of: row.recordId, named: late.recordId };
    expect(links(row)).toEqual(own);
    await d.port.put('medsched', late);
    expect(links((await d.rows()).at(-1))).toEqual(own);
    expect((await d.card()).sched_row).toBe(row.recordId);
  });

  it('a save the store refuses half-way stores nothing of it', async () => {
    const { d } = await phone(opts);
    await d.create();
    const before = [await d.card(), await d.rows()];
    at('21T09:00');
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    failRecordPutOnce(`medsched-${before[0].recordId}-${T('21T09:00') / 1000}-i0000000`);
    await expect(d.save({ schedule: daily('20:00') })).rejects.toThrow();
    expect([await d.card(), await d.rows()]).toEqual(before);
    await d.save({ schedule: daily('20:00') });
    expect(await d.rows()).toHaveLength(2);
  });
});

describe('sending a save', () => {
  const posts = (server) => {
    const sent = [];
    server.beforeAppend = async (post) => { sent.push(post.ops.map((o) => o.record_type_tag)); };
    return sent;
  };

  it('two devices without the first row backfill the same one', async () => {
    const { server, ctx, d } = await phone();
    await d.port.put('medication', OLD_MED);
    await d.flush();
    const other = await open(server, ctx);
    await other.pull();
    await d.save({ schedule: daily('20:00') });
    at('20T09:00');
    await other.save({ schedule: daily('21:00') });
    // Before either has the other's row.
    const [mine, theirs] = [await d.rows(), await other.rows()].map((rows) => rows.find(isBase));
    expect(mine).toMatchObject({ clientTs: 0, schedule: OLD_MED.schedule });
    expect(theirs).toEqual(mine);
    for (const x of [d, other, d]) { await x.pull(); await x.flush(); }
    for (const x of [d, other]) expect((await x.rows()).filter(isBase)).toEqual([mine]);
  });

  it('the record and then its history rows, in one request', async () => {
    const { server, d } = await phone();
    const sent = posts(server);
    await d.create();
    await d.flush();
    at('21T09:00');
    await d.save({ schedule: daily('20:00'), archived: true });
    await d.flush();
    const { recordId } = await d.card();
    expect(sent.map((tags) => tags.map((t) => t.split(':')[0]))).toEqual([['medication', 'medsched'], ['medication', 'medsched', 'medsched']]);
    expect(sent[0]).toEqual([`medication:${recordId}`, `medsched:medsched-${recordId}-${T('20T07:00') / 1000}-base`]);
  });

  // A pull can stop after any entry, so requests keep the queue's id order: the
  // medicine, the doses taken, its history row (med-2cxg, RH2CX-19). A full one is
  // cut where it is full, even inside a save (RH2CX-20).
  it.each([[3, [5]], [498, [500]], [499, [500, 1]], [700, [500, 202]]])('%i doses taken and new times: the medicine first, the history row last, requests of %j', async (doses, sizes) => {
    const { server, d } = await phone();
    const sent = posts(server);
    await d.port.put('medication', { recordId: 7, clientTs: 5, deleted: false, name: 'Testol' });
    for (let i = 0; i < doses; i += 1) await d.port.put('intake', { recordId: `intake-7-${1000 + i}`, clientTs: 5, deleted: false, status: 'TAKEN' });
    await d.port.put('medsched', { recordId: 'medsched-7-1000-x', clientTs: 5, deleted: false, medication_id: 7 });
    expect(await d.flush()).toBe(true);
    expect(sent.map((tags) => tags.length)).toEqual(sizes);
    const taken = Array.from({ length: doses }, (_, i) => `intake:intake-7-${1000 + i}`);
    expect(sent.flat()).toEqual(['medication:7', ...taken, 'medsched:medsched-7-1000-x']);
  }, 60000);

  // The medicine sent a request later, to stay with its rows, would lose the new
  // times to the rename for good.
  it('new times with 60 days of heart rate waiting, cut off after the first request, survive a rename on the other device', async () => {
    const { server, ctx, d } = await phone();
    await d.port.put('medication', OLD_MED);
    await d.flush();
    const other = await open(server, ctx);
    await other.pull();
    await d.save({ schedule: daily('20:00') });
    for (let i = 0; i < 60; i += 1) {
      const day = new Date(T('20T07:00') - i * 864e5).toISOString().slice(0, 10);
      await d.port.put('hrsample', {
        recordId: `hrsample-${day}`, clientTs: 5, deleted: false, day, samples: Array.from({ length: 288 }, (_, n) => ({ time: `${day}T00:00:00.000Z`, value: 60 + (n % 40) })),
      });
    }
    const sent = [];
    server.beforeAppend = async (post) => { sent.push({ types: post.ops.map((o) => o.record_type_tag.split(':')[0]), bytes: JSON.stringify(post).length, first: JSON.stringify(post.ops[0]).length }); };
    server.appendStatus = () => (sent.length > 1 ? 503 : 0);
    await d.flush().catch(() => {});
    expect(sent[0].types[0]).toBe('medication');
    expect(sent[0].types).not.toContain('medsched');
    // 900 KiB, sync.js FLUSH_MAX_BODY_BYTES: the server refuses a body over 1 MiB.
    // Filled up to it: the next entry waiting would not have fitted.
    expect(sent[0].bytes).toBeLessThanOrEqual(900 * 1024);
    expect(sent[0].bytes + sent[1].first).toBeGreaterThan(900 * 1024);
    server.appendStatus = null;
    at('20T09:00');
    await other.pull();
    await other.save({ name: 'Renamed' });
    await other.flush();
    for (const x of [d, other, d]) { await x.pull(); await x.flush(); }
    for (const x of [d, other]) expect(await x.card()).toMatchObject({ name: 'Renamed', schedule: daily('20:00') });
    expect(await d.rows()).toEqual(await other.rows());
  }, 60000);

  // Two bytes a letter: counted in letters, a request would be cut at another entry.
  it('long notes in Cyrillic: every request is filled up to the size limit, in bytes', async () => {
    const { server, d } = await phone();
    const sent = [];
    server.beforeAppend = async (post) => { sent.push({ tags: post.ops.map((o) => o.record_type_tag), bytes: JSON.stringify(post).length, first: JSON.stringify(post.ops[0]).length }); };
    await d.port.put('medication', { recordId: 7, clientTs: 5, deleted: false, name: 'Testol' });
    const notes = Array.from({ length: 80 }, (_, i) => ({ recordId: `note-${1000 + i}`, clientTs: 5, deleted: false, text: 'я'.repeat(8000) }));
    for (const note of notes) await d.port.put('note', note);
    const read = vi.spyOn(IDBObjectStore.prototype, 'get');
    expect(await d.flush()).toBe(true);
    expect(sent.flatMap((post) => post.tags)).toEqual(['medication:7', ...notes.map((n) => `note:${n.recordId}`)]);
    expect(sent.length).toBeGreaterThan(1);
    for (const [i, post] of sent.entries()) {
      expect(post.bytes).toBeLessThanOrEqual(900 * 1024);
      if (sent[i + 1]) expect(post.bytes + sent[i + 1].first).toBeGreaterThan(900 * 1024);
    }
    // The first request read as many bodies as pass the limit unencrypted, not all 81.
    const reads = read.mock.contexts.filter((store) => store.name === 'records' && store.transaction.mode === 'readonly'
      && [...store.transaction.objectStoreNames].includes('pending'));
    const noteBytes = new TextEncoder().encode(JSON.stringify(notes[0])).length;
    expect(reads.filter((store) => store.transaction === reads[0].transaction)).toHaveLength(1 + Math.ceil((900 * 1024) / noteBytes));
  }, 60000);

  it('a history bigger than a request goes in parts, and no part reads it all', async () => {
    const { server, d } = await phone();
    const sent = posts(server);
    const NEW = { recordId: 7, clientTs: 5, deleted: false, name: 'Testol' };
    await d.port.put('medication', NEW);
    for (let i = 0; i < 1100; i += 1) await d.port.put('medsched', { recordId: `medsched-7-${1000 + i}-x`, clientTs: 5, deleted: false, medication_id: 7 });
    const read = vi.spyOn(IDBObjectStore.prototype, 'get');
    expect(await d.flush()).toBe(true);
    expect(sent.map((tags) => tags.length)).toEqual([500, 500, 101]);
    expect(sent[0][0]).toBe('medication:7');
    // The queue's bodies are read in a transaction over both stores.
    const reads = read.mock.contexts.filter((store) => store.name === 'records' && store.transaction.mode === 'readonly'
      && [...store.transaction.objectStoreNames].includes('pending'));
    const perRequest = [...new Set(reads.map((store) => store.transaction))].map((tx) => reads.filter((store) => store.transaction === tx).length);
    expect(perRequest).toEqual([500, 500, 101]);
  }, 60000);
});
