// bd med-m7ts: an unsent edit meets a newer copy of its record in another
// device's snapshot, of a compaction or of an import. The newer one wins, as it
// does op by op: real sync.js, one store per device, and a compaction that really ran.
// For the person: testscenarios/common/unsent-edit-older-than-snapshot.yaml.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { device, fixtureAccount, medicineOnTwoDevices, STOCK_SLOT, syncServer, uploadStore } from './helpers/two-devices.js';
import { managedTypesForImport, mergeRecords, recordsToVault, vaultToRecords } from '../../../domain/vault.js';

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
async function compact(server, ctx, d, changes = 500) {
  const before = server.snapshots.length;
  for (let i = 0; i < changes; i += 1) await put(d, ctx, 'filler', { recordId: `fill-${i}` }, 0);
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

// An import on `d`, as importAll does it (cloud-boot.js): a Replace leaves the
// file's rows, stamped with the moment it began, and what is newer than that; a
// Merge ("Keep both") puts the file's rows to those of this device.
async function importRows(d, ctx, mode, rows, stamp, managed = new Set(rows.map((r) => r.recordType))) {
  d.use();
  const mine = (r) => managed.has(r.recordType);
  await d.sync.replaceAllRecords((here) => (mode === 'merge'
    ? { records: mergeRecords(here, rows, { now: stamp }) }
    : { records: [...rows, ...here.filter((r) => (mine(r) ? r.clientTs > stamp : !r.deleted))], dropPendingIds: new Set(here.filter(mine).map((r) => r.recordId)) }
  ), { armImport: true });
  return d.sync.forceSnapshot(ctx);
}
const fileNote = (id, v = 'file') => ({ recordId: id, recordType: 'note', v, deleted: false, clientTs: T + 200 });

describe('a snapshot that carries an import', () => {
  it.each(['replace', 'merge'].flatMap((mode) => [
    [mode, 'whose bump was never seen', false, false],
    [mode, 'whose bump was pulled before it', true, false],
    [mode, 'whose bump was pulled before it, unreadable at first', true, true],
  ]))('of a %s, %s: the newer copy ends on every device', async (mode, _what, bumpFirst, garbled) => {
    const server = syncServer(); const ctx = await fixtureAccount();
    let a = await start(server, ctx);
    const dose = { recordId: 'intake-9-1767225600', medication_id: 9, scheduled_at: '2026-01-01T00:00:00.000Z', source: 'schedule' };
    await put(a, ctx, 'intake', { ...dose, status: 'TAKEN', taken_at: dose.scheduled_at, rev: 1, via: 'app', acted_at: dose.scheduled_at }, 100);
    await sync1(a, ctx); // sent: what the whole account had, the file replaces
    const b = await start(server, ctx);
    const J = 'gamificationjournal';
    await put(a, ctx, 'note', { recordId: 'note-older', v: 'unsent' }, 150);
    await put(a, ctx, 'note', { recordId: 'note-newer', v: 'unsent' }, 250);
    await put(a, ctx, 'note', { recordId: 'note-added', v: 'unsent' }, 150);
    await put(a, ctx, J, { recordId: J, seen_discoveries: ['mine'], chapter: 1 }, 150);
    const journal = { recordId: J, seen_discoveries: ['theirs'], chapter: 2 };
    if (mode === 'merge') { // the account's own rows stand
      for (const id of ['note-older', 'note-newer']) await put(b, ctx, 'note', { recordId: id, v: 'file' }, 200);
      await put(b, ctx, J, journal, 200);
      await sync1(b, ctx);
    }
    const pullOnly = async () => { server.appendStatus = () => 503; await sync1(a, ctx); server.appendStatus = null; };
    if (bumpFirst) { // a pulls after the bump is posted and before its snapshot is
      vi.stubGlobal('fetch', async (url, init) => {
        if (String(url).endsWith('/snapshot') && init?.method === 'POST') {
          vi.stubGlobal('fetch', server.fetch);
          await pullOnly();
          expect(await row(a, '__vault_import_bump__')).toBeTruthy();
          b.use();
        }
        return server.fetch(url, init);
      });
    }
    const rows = mode === 'merge' ? [fileNote('note-file')]
      : [fileNote('note-older'), fileNote('note-newer'), fileNote('note-file'), { ...journal, recordType: J, deleted: false, clientTs: T + 200 },
        { ...dose, recordType: 'intake', status: 'PENDING', taken_at: null, deleted: false, clientTs: T + 200 }];
    expect(await importRows(b, ctx, mode, rows, T + 200)).toBe('synced');
    if (garbled) { // the store is marked, and loads it again after a page reload
      server.snapshotGarbled = true;
      await pullOnly();
      server.snapshotGarbled = false;
      a = await device(server, ctx, a.idb);
    }
    await pullOnly();
    expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(0); // the import is loaded
    // What is older left the queue, except what the journal added.
    const left = await queued(a);
    expect(left).toEqual(expect.arrayContaining(['note-newer', 'note-added', J]));
    expect(await row(a, 'note-older')).toMatchObject({ v: 'file' });
    // Under the merge the pull before had brought the newer one as an op, which leaves the entry.
    if (mode === 'replace' || !bumpFirst) expect(left).not.toContain('note-older');
    await settle(ctx, a, b);
    for (const d of [a, b, await start(server, ctx)]) {
      const got = Object.fromEntries((await raw(d, 'records')).filter((r) => r.recordType === 'note').map((r) => [r.recordId, `${r.v}@${r.clientTs - T}`]));
      expect(got).toEqual({ 'note-older': 'file@200', 'note-newer': 'unsent@250', 'note-added': 'unsent@150', 'note-file': 'file@200' });
      expect((await row(d, dose.recordId)).status).toBe(mode === 'merge' ? 'TAKEN' : 'PENDING');
      const j = await row(d, J);
      expect([j.chapter, ...[...j.seen_discoveries].sort()]).toEqual([2, 'mine', 'theirs']);
      expect(await queued(d)).toEqual([]);
    }
  }, 60000);

  it('announced and never uploaded, then a compaction above its bump: the newer copy wins', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const a = await start(server, ctx); const b = await start(server, ctx);
    await put(a, ctx, 'note', { recordId: 'note-1', v: 'unsent' }, 150);
    server.snapshotStatus = 503;
    expect(await importRows(b, ctx, 'replace', [fileNote('note-1')], T + 200)).toBe('retrying'); // and b is not opened again
    server.snapshotStatus = 0;
    expect(server.bumps).toBe(1);
    const c = await start(server, ctx);
    await put(c, ctx, 'note', { recordId: 'note-1', v: 'theirs' }, 220);
    await compact(server, ctx, c, 2000); // past a bump it waits this long for the import
    await settle(ctx, a, c);
    for (const d of [a, c, await start(server, ctx)]) expect(await row(d, 'note-1')).toMatchObject({ v: 'theirs', clientTs: T + 220 });
    expect(await queued(a)).toEqual([]);
  }, 60000);

  it('that overtook this device\'s own import: what was edited after that import follows the same rule', async () => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const a = await start(server, ctx); const b = await start(server, ctx);
    server.opsDown = true;
    expect(await importRows(a, ctx, 'replace', ['note-older', 'note-newer'].map((id) => ({ ...fileNote(id, 'own file'), clientTs: T + 100 })), T + 100)).toBe('retrying');
    server.opsDown = false;
    await put(a, ctx, 'note', { recordId: 'note-older', v: 'unsent' }, 150);
    await put(a, ctx, 'note', { recordId: 'note-newer', v: 'unsent' }, 250);
    expect(await importRows(b, ctx, 'replace', [fileNote('note-older'), fileNote('note-newer')], T + 200)).toBe('synced');
    await settle(ctx, a, b);
    expect(await a.sync.importWasOvertaken()).toBe(true);
    for (const d of [a, b, await start(server, ctx)]) {
      expect(await row(d, 'note-older')).toMatchObject({ v: 'file', clientTs: T + 200 });
      expect(await row(d, 'note-newer')).toMatchObject({ v: 'unsent', clientTs: T + 250 });
      expect(await queued(d)).toEqual([]);
    }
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

  // A backup made on the laptop, changed by `edit`, and restored there with Replace.
  const backup = async (d, ctx) => { d.use(); return JSON.parse(JSON.stringify(recordsToVault(await d.sync.readAllLiveRecords(ctx), { now: Date.now() }))); };
  const tick = () => new Promise((r) => { setTimeout(r, 5); });
  const restore = async (d, ctx, vault) => {
    await tick();
    const stamp = Date.now();
    expect(await importRows(d, ctx, 'replace', vaultToRecords(vault, { now: stamp }), stamp, managedTypesForImport(vault))).toBe('synced');
    await tick();
  };

  it.each([['before', '200mg'], ['after', '50mg']])('an unsent dose change made %s a Replace on the laptop: %s on every device, in the reminders too', async (when, dosage) => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const { phone, laptop, settle: both } = await medicineOnTwoDevices(server, ctx);
    const vault = await backup(laptop, ctx);
    vault.data.medications.items[0].dosage = '200mg';
    const change = () => offline(server, phone, async () => {
      await phone.api('/api/medications/1', 'POST', { ...(await phone.med()), dosage: '50mg' });
      await phone.api('/api/medications', 'POST', { name: 'B', dosage: '1mg', schedule: TIMES('09:00') }); // not in the file
    });
    if (when === 'before') await change();
    await restore(laptop, ctx, vault);
    if (when === 'after') await change();
    await both(false);
    const third = await start(server, ctx);
    for (const d of [phone, laptop, third]) {
      const meds = (await raw(d, 'records')).filter((r) => r.recordType === 'medication');
      expect(meds.map((m) => `${m.name} ${m.dosage}`).sort()).toEqual([`A ${dosage}`, 'B 1mg']);
      expect(await queued(d)).toEqual([]);
      const { local } = await reminders(d, ctx, server);
      expect([...new Set(local)].sort()).toEqual([`00:00 💊 Time to take: A (${dosage})`, '09:00 💊 Time to take: B (1mg)']);
    }
  }, 60000);

  // Doses follow mergeIntake (web/domain/medintake.js), not the stamps.
  const LATER = (Math.floor(Date.now() / 86400e3) + 2) * 86400; // still to ring
  const EARLIER = '2026-01-01T00:00:01.000Z';
  const now = () => new Date().toISOString();
  it.each([
    ['does not have', null, 'TAKEN'],
    ['has open', () => ({ status: 'PENDING' }), 'TAKEN'],
    ['has as missed', () => ({ status: 'MISSED', rev: 1, via: 'mcp', acted_at: EARLIER }), 'TAKEN'],
    ['has as missed, without a revision', () => ({ status: 'MISSED' }), 'TAKEN'],
    ['has as skipped before that', () => ({ status: 'SKIPPED', rev: 1, via: 'app', acted_at: EARLIER }), 'TAKEN'],
    // These two are the dose rule's answer, not this change's: the same without
    // an import. The second loses a take made after the undo (rev 2 beats rev 1).
    ['has as skipped after that', () => ({ status: 'SKIPPED', rev: 1, via: 'app', acted_at: now() }), 'SKIPPED'],
    ['has as taken and undone elsewhere, unseen here', () => ({ status: 'UNTAKEN', rev: 2, via: 'app', acted_at: EARLIER }), 'UNTAKEN'],
  ])('a dose taken offline before a Replace whose file %s', async (_what, inFile, status) => {
    const server = syncServer(); const ctx = await fixtureAccount();
    const { phone, laptop, settle: both } = await medicineOnTwoDevices(server, ctx);
    const vault = await backup(laptop, ctx);
    const slots = [STOCK_SLOT, LATER];
    await offline(server, phone, async () => {
      for (const s of slots) await phone.api('/api/doses/act', 'POST', { occ_ids: [`intake-1-${s}`], action: 'take' });
    });
    await tick();
    vault.data.medications.intakes = inFile ? slots.map((s) => ({
      record_id: `intake-1-${s}`, medication_id: 1, scheduled_at: new Date(s * 1000).toISOString(), taken_at: null, snoozed_until: null, source: 'schedule', ...inFile(),
    })) : [];
    await restore(laptop, ctx, vault);
    await both(false);
    const third = await start(server, ctx);
    for (const d of [phone, laptop, third]) {
      for (const s of slots) expect(await row(d, `intake-1-${s}`)).toMatchObject({ status, deleted: false });
      expect(await queued(d)).toEqual([]);
      const { openMedSlots } = await import('../reminders.js');
      const records = d.sync.recordsPort(ctx);
      const open = await openMedSlots(ctx, slots.map((s) => s * 1000), { records, timeZone: 'UTC' });
      expect([...open]).toEqual(status === 'UNTAKEN' ? expect.arrayContaining(slots.map((s) => s * 1000)) : []);
      const { createApiRouter } = await import('../apishim.js');
      const api = createApiRouter(ctx, { origin: 'ui', timeZone: 'UTC', win: {}, rxnorm: null });
      expect((await api('/api/medications', 'GET'))[0].inventory_count).toBe(status === 'TAKEN' ? 28 : 30);
    }
  }, 60000);
});
