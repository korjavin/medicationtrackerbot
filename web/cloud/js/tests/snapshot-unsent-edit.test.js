// bd med-m7ts: an unsent edit meets a newer copy of its record in another
// device's compaction snapshot. The newer one wins, as it does op by op: real
// sync.js, one store per device, and a compaction that really ran.
// For the person: testscenarios/common/unsent-edit-older-than-snapshot.yaml.
import { IDBObjectStore } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { device, fixtureAccount, medicineOnTwoDevices, STOCK_SLOT, syncServer, uploadStore } from './helpers/two-devices.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); });

const T = Date.now() - 3600e3;
const put = (d, ctx, type, body, ts) => { d.use(); return d.sync.writeRecord(ctx, type, { deleted: false, ...body, clientTs: T + ts }, undefined, { flush: false }); };
const sync1 = async (d, ctx) => { d.use(); await d.sync.pullOnOpen(ctx); return d.sync.flushConfirmed(ctx); };
const settle = async (ctx, ...ds) => { for (let i = 0; i < 3; i += 1) for (const d of ds) await sync1(d, ctx); };
const start = async (server, ctx) => { const d = await device(server, ctx); await sync1(d, ctx); return d; };
const raw = async (d, store) => {
  d.use();
  const { openDb } = await import('../localdb.js');
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
};
const row = async (d, id) => (await raw(d, 'records')).find((r) => r.recordId === id);
const queued = async (d) => (await raw(d, 'pending')).map((p) => p.recordId);
// `d` sends what it has and, past 500 changes, compacts: an ordinary snapshot.
async function compact(server, ctx, d) {
  const before = server.snapshots.length;
  for (let i = 0; i < 500; i += 1) await put(d, ctx, 'filler', { recordId: `fill-${i}` }, 0);
  await sync1(d, ctx);
  expect(server.snapshots.length).toBe(before + 1);
}

const PLAIN = ['medication', 'medsched', 'stock', 'settings', 'features', 'foodlog', 'foodproduct', 'foodtargets', 'note', 'bp', 'weight', 'workoutgroup', 'exerciselog', 'medreminderpref', 'tracker', 'trackerlog'];

describe('records of every type', () => {
  it.each(['op', 'snapshot'])('by %s: the newer copy ends on every device', async (way) => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const a = await start(server, ctx);
    const all = async (d, v, ts, group) => { for (const t of PLAIN) await put(d, ctx, t, { recordId: `${t}-${group}`, v }, ts); };
    for (const g of ['older', 'newer']) await all(a, 'base', 100, g);
    await put(a, ctx, 'workoutsession', { recordId: 'session-1-2026-07-08', id: 7, status: 'pending', completed_at: null }, 100);
    await sync1(a, ctx);
    const b = await start(server, ctx);
    await all(a, 'unsent', 150, 'older');
    await all(a, 'unsent', 250, 'newer');
    await put(a, ctx, 'workoutsession', { recordId: 'session-1-2026-07-08', id: 7, status: 'skipped', completed_at: null }, 150);
    for (const g of ['older', 'newer']) await all(b, 'theirs', 200, g);
    await put(b, ctx, 'workoutsession', { recordId: 'session-1-2026-07-08', id: 7, status: 'in_progress', completed_at: null }, 200);
    if (way === 'snapshot') await compact(server, ctx, b);
    else await sync1(b, ctx);
    server.appendStatus = () => 503; // what the load leaves in the queue is seen before it is sent
    await sync1(a, ctx);
    const left = await queued(a);
    server.appendStatus = null;
    if (way === 'snapshot') expect(left.sort()).toEqual(PLAIN.map((t) => `${t}-newer`).sort());
    await settle(ctx, a, b);
    for (const d of [a, b, await start(server, ctx)]) {
      const got = Object.fromEntries((await raw(d, 'records')).map((r) => [r.recordId, `${r.v ?? r.status}@${r.clientTs - T}`]));
      expect(got).toMatchObject({
        ...Object.fromEntries(PLAIN.flatMap((t) => [[`${t}-older`, 'theirs@200'], [`${t}-newer`, 'unsent@250']])),
        'session-1-2026-07-08': 'in_progress@200',
      });
      expect(await queued(d)).toEqual([]);
    }
  }, 60000);

  it('at one stamp the unsent edit stays, as before', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const a = await start(server, ctx); const b = await start(server, ctx);
    await put(a, ctx, 'note', { recordId: 'note-1', v: 'unsent' }, 200);
    await put(b, ctx, 'note', { recordId: 'note-1', v: 'theirs' }, 200);
    await compact(server, ctx, b);
    server.appendStatus = () => 503;
    await sync1(a, ctx);
    expect(await row(a, 'note-1')).toMatchObject({ v: 'unsent' });
    expect(await queued(a)).toEqual(['note-1']);
  }, 60000);

  it('a journal edit below the snapshot copy keeps what it added, on every device', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const a = await start(server, ctx); const b = await start(server, ctx);
    const J = 'gamificationjournal';
    await put(a, ctx, J, { recordId: J, seen_discoveries: ['mine'], chapter: 1 }, 150);
    await put(b, ctx, J, { recordId: J, seen_discoveries: ['theirs'], chapter: 2 }, 200);
    await compact(server, ctx, b);
    await settle(ctx, a, b);
    for (const d of [a, b, await start(server, ctx)]) {
      const r = await row(d, J);
      expect([...r.seen_discoveries].sort()).toEqual(['mine', 'theirs']);
      expect(r.chapter).toBe(2);
    }
  }, 60000);
});

// Imports made meanwhile are of a build before the bump's `id` (med-y5xo).
let closing = false; // the app is closed before it can move its cursor
function withoutId() {
  const real = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (v, ...key) {
    const req = real.call(this, v?.recordId === '__vault_import_bump__' ? { ...v, id: undefined } : v, ...key);
    if (closing && key[0] === 'localLastSeq') this.transaction._abort('QuotaExceededError');
    return req;
  });
}

describe('a snapshot that carries an import', () => {
  // The importer's rows replace: an unsent edit is laid over them and is sent.
  it.each([
    ['whose bump was never seen', false],
    ['whose bump was pulled before it', true],
    ['whose bump was pulled before it, unreadable at first', true, true],
    ['of a build before the id (med-y5xo), bump pulled before it, unreadable at first', true, true, true],
    ['of such a build, the app closed while it stored the bump', true, false, true, true],
  ])('%s: the unsent edit stays and is sent', async (_what, bumpFirst, garbled, noId, closed) => {
    const server = syncServer(); const ctx = await fixtureAccount();
    let a = await start(server, ctx); const b = await start(server, ctx);
    await put(a, ctx, 'note', { recordId: 'note-1', v: 'unsent' }, 150);
    await put(b, ctx, 'note', { recordId: 'note-1', v: 'imported' }, 200);
    const pullOnly = async () => { server.appendStatus = () => 503; await sync1(a, ctx); server.appendStatus = null; };
    b.use();
    if (bumpFirst) { // a pulls after the bump is posted and before its snapshot is
      vi.stubGlobal('fetch', async (url, init) => {
        if (String(url).endsWith('/snapshot') && init?.method === 'POST') {
          vi.stubGlobal('fetch', server.fetch);
          closing = closed; // the bump's row is stored, the cursor after it is not
          await pullOnly();
          closing = false;
          if (closed) a = await device(server, ctx, a.idb);
          expect(await row(a, '__vault_import_bump__')).toBeTruthy();
          b.use();
        }
        return server.fetch(url, init);
      });
    }
    const spy = noId && withoutId();
    await uploadStore(b.sync, ctx);
    if (spy) spy.mockRestore();
    expect(server.bumps).toBe(1);
    expect(server.snapshots.length).toBe(1);
    if (garbled) { // the store is marked, and loads it again after a page reload
      server.snapshotGarbled = true;
      await pullOnly();
      server.snapshotGarbled = false;
      a = await device(server, ctx, a.idb);
    }
    await pullOnly();
    expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(0); // the import is loaded
    expect((await row(a, '__vault_import_bump__')).id === undefined).toBe(!!noId);
    expect(await row(a, 'note-1')).toMatchObject({ v: 'unsent', clientTs: T + 150 });
    expect(await queued(a)).toEqual(['note-1']);
    await sync1(a, ctx);
    expect(await queued(a)).toEqual([]);
    expect(server.tags().some((t) => t.startsWith('note:'))).toBe(true);
  }, 60000);

  it('another tab stores its bump while this one decrypts it: the unsent edit stays', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const a = await start(server, ctx); const b = await start(server, ctx);
    const tab = await device(server, ctx, a.idb);
    await put(a, ctx, 'note', { recordId: 'note-1', v: 'unsent' }, 150);
    await put(b, ctx, 'note', { recordId: 'note-1', v: 'imported' }, 200);
    await put(b, ctx, 'note', { recordId: 'note-2', v: 'imported' }, 200);
    const gate = () => { let open; const p = new Promise((res) => { open = res; }); return { p, open }; };
    const answered = gate(); const applies = gate(); const replaced = gate();
    let tabPull;
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).endsWith('/snapshot') && init?.method === 'POST') {
        server.appendStatus = () => 503;
        vi.stubGlobal('fetch', async (...req) => { // the tab: told of the bump alone, then slow
          const res = await server.fetch(...req);
          if (String(req[0]).includes('/ops') && req[1]?.method !== 'POST') { answered.open(); await applies.p; }
          return res;
        });
        tab.use();
        tabPull = tab.sync.pullOnOpen(ctx);
        await answered.p;
        vi.stubGlobal('fetch', server.fetch);
        b.use();
      }
      return server.fetch(url, init);
    });
    const spy = withoutId();
    await uploadStore(b.sync, ctx);
    spy.mockRestore();
    expect(server.snapshots.length).toBe(1);
    const until = async (id) => { while (!(await row(a, id))) await new Promise((res) => { setTimeout(res, 1); }); };
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let raced = false;
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
      if (!raced && args[2].byteLength > 0 && server.requests.at(-1) === 'GET snapshot') {
        raced = true;
        vi.stubGlobal('fetch', async (...req) => { await replaced.p; return server.fetch(...req); });
        applies.open();
        await until('__vault_import_bump__');
        until('note-2').then(replaced.open);
      }
      return decrypt(...args);
    });
    a.use();
    await a.sync.pullOnOpen(ctx);
    await tabPull;
    expect(raced).toBe(true);
    expect(await row(a, 'note-1')).toMatchObject({ v: 'unsent', clientTs: T + 150 });
    expect(await queued(a)).toEqual(['note-1']);
  }, 60000);
});

it('another tab saves the record while the snapshot is being laid down: the same rule', async () => {
  const server = syncServer(); const ctx = await fixtureAccount();
  const a = await start(server, ctx);
  const tab = await device(server, ctx, a.idb);
  const snap = (id) => ({ recordId: id, recordType: 'note', v: 'theirs', clientTs: T + 200, deleted: false });
  a.use();
  await a.sync.replaceAllRecords(async () => { // runs between the read of the queue and the clear
    await put(tab, ctx, 'note', { recordId: 'note-older', v: 'tab' }, 150);
    await put(tab, ctx, 'note', { recordId: 'note-newer', v: 'tab' }, 250);
    return { records: [snap('note-older'), snap('note-newer')] };
  }, { newerWins: true });
  expect(await row(a, 'note-older')).toMatchObject({ v: 'theirs', clientTs: T + 200 });
  expect(await row(a, 'note-newer')).toMatchObject({ v: 'tab', clientTs: T + 250 });
  expect(await queued(a)).toEqual(['note-newer']);
}, 60000);

describe('a medicine, through the app', () => {
  const TIMES = (...times) => JSON.stringify({ type: 'daily', times });
  // What this device rings itself and what it uploads for the pushes, per dose.
  async function reminders(d, ctx, server) {
    d.use();
    let local = null; let pushed = null;
    vi.stubGlobal('LocalNotifications', { isSupported: () => true, schedule: async (items) => { local = items; return items.length; } });
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).includes('/api/sync/')) return server.fetch(url, init);
      if (String(url) === '/api/push/schedule') pushed = JSON.parse(init.body);
      return new Response('{}');
    });
    const { recomputeAndPush } = await import('../reminders.js');
    await recomputeAndPush(ctx, { records: d.sync.recordsPort(ctx), timeZone: 'UTC' });
    vi.stubGlobal('fetch', server.fetch);
    const time = (unix) => new Date(unix * 1000).toISOString().slice(11, 16);
    // The pushed text is sealed; its times are not.
    return { local: local.filter((i) => i.body.includes('Time to take')).map((i) => `${time(i.fireAtUnix)} ${i.body}`), pushed: pushed.entries.map((e) => time(e.fire_at_unix)) };
  }
  const offline = async (server, d, act) => { server.appendStatus = () => 503; await act(); await d.flush().catch(() => {}); server.appendStatus = null; };

  it('an unsent dose change loses to a later one: same dose, times, history and reminders', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const { phone, laptop, settle: both } = await medicineOnTwoDevices(server, ctx);
    await offline(server, phone, async () => phone.api('/api/medications/1', 'POST', { ...(await phone.med()), dosage: '50mg' }));
    expect(await queued(phone)).toContain(1);
    await new Promise((r) => { setTimeout(r, 5); });
    await laptop.edit({ dosage: '200mg', schedule: TIMES('06:00', '18:00') });
    await compact(server, ctx, laptop);
    const shown = await both();
    const rem = [await reminders(phone, ctx, server), await reminders(laptop, ctx, server)];
    expect(shown[0]).toEqual({ dosage: '200mg', times: 2, stock: 30, dose: 'PENDING' });
    expect(shown[0]).toEqual(shown[1]);
    const history = async (d) => (await raw(d, 'records')).filter((r) => r.recordType === 'medsched').sort((x, y) => (x.recordId < y.recordId ? -1 : 1));
    expect(await history(phone)).toEqual(await history(laptop));
    for (const { local, pushed } of rem) {
      expect([...new Set(local)].sort()).toEqual(['06:00 💊 Time to take: A (200mg)', '18:00 💊 Time to take: A (200mg)']);
      expect([...new Set(pushed)].sort()).toEqual(['06:00', '18:00']);
    }
  }, 60000);

  it('deleted on the laptop after the unsent change: gone everywhere, its unsent dose stays stored', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const { phone, laptop, settle: both } = await medicineOnTwoDevices(server, ctx);
    await offline(server, phone, async () => {
      await phone.api('/api/medications/1', 'POST', { ...(await phone.med()), dosage: '50mg' });
      await phone.take();
    });
    await new Promise((r) => { setTimeout(r, 5); });
    await laptop.api('/api/medications/1', 'POST', { ...(await laptop.med()), archived: true });
    await laptop.api('/api/medications/1', 'DELETE');
    await compact(server, ctx, laptop);
    await both(false);
    for (const d of [phone, laptop, await start(server, ctx)]) {
      expect(await row(d, 1)).toMatchObject({ deleted: true });
      expect(await row(d, `intake-1-${STOCK_SLOT}`)).toMatchObject({ deleted: false, status: 'TAKEN' });
    }
  }, 60000);

  it('an extra dose removed on the laptop, its time changed unsent on the phone: gone on every device', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const { phone, laptop, settle: both } = await medicineOnTwoDevices(server, ctx);
    const dose = { recordId: 'intake-manual-1', medication_id: 1, scheduled_at: '2026-01-01T09:00:00.000Z', source: 'manual', status: 'TAKEN', taken_at: '2026-01-01T09:00:00.000Z', rev: 1, via: 'app' };
    await put(phone, ctx, 'intake', dose, 100);
    await phone.flush(); await laptop.pull();
    await offline(server, phone, () => put(phone, ctx, 'intake', { ...dose, rev: 2, taken_at: '2026-01-01T07:00:00.000Z' }, 150));
    await put(laptop, ctx, 'intake', { recordId: dose.recordId, medication_id: 1, deleted: true }, 200);
    await compact(server, ctx, laptop);
    await both(false);
    for (const d of [phone, laptop, await start(server, ctx)]) expect(await row(d, dose.recordId)).toMatchObject({ deleted: true });
  }, 60000);
});
