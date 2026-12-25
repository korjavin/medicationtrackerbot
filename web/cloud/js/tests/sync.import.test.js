// bd med-y5xo: an import (a restore or a move) uploads this device's whole store
// as the account, and the server then deletes every change up to that point. So
// it uploads only a store that holds them all, and it says so when it can't.
// importAll itself and the notice: cloud-boot.test.js. For the person:
// testscenarios/common/restore-beside-another-device.yaml.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../localdb.js';
import { device, fixtureAccount, syncServer, uploadStore } from './helpers/two-devices.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); });

const BP = /^bp-/;
const BUMP_ID = '__vault_import_bump__';
const bp = (id, clientTs = 1751000000000) => ({ recordId: id, clientTs, deleted: false, systolic: 120, diastolic: 80, measured_at: '2026-07-02T08:00:00Z' });
const count = (server, what) => server.requests.filter((r) => r === what).length;

async function save(d, ctx, id) {
  d.use();
  await d.sync.writeRecord(ctx, 'bp', bp(id));
  expect(await d.sync.flushConfirmed(ctx)).toBe(true);
}

// "Keep both" as importAll does it: every row here plus the file's.
async function restore(d, ctx, id) {
  d.use();
  await d.sync.replaceAllRecords((here) => ({ records: [...here, { ...bp(id), recordType: 'bp' }] }), { armImport: true });
  return d.sync.forceSnapshot(ctx);
}

async function open(d, ctx) {
  d.use();
  await d.sync.pullOnOpen(ctx);
  return d.ids(BP);
}

// Ordinary compaction, which needs 500 changes; those go out first.
async function compact(d, ctx) {
  d.use();
  for (let i = 0; i < 510; i += 1) {
    await d.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1751000000000 + i, deleted: false, weight: 70 }, undefined, { flush: false });
  }
  await meta(d, { lastSnapshotAt: 0 });
  const { lastSnapshotSeq } = await meta(d);
  await open(d, ctx);
  await open(d, ctx);
  expect((await meta(d)).lastSnapshotSeq).toBeGreaterThan(lastSnapshotSeq);
}

async function meta(d, patch = {}) {
  d.use();
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('sync_meta', 'readwrite');
      const store = tx.objectStore('sync_meta');
      for (const [key, value] of Object.entries(patch)) store.put(value, key);
      const keys = store.getAllKeys();
      const values = store.getAll();
      tx.oncomplete = () => resolve(Object.fromEntries(keys.result.map((k, i) => [k, values.result[i]])));
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// The account's saved state holds bp-1. A and B both have it.
async function setup() {
  const server = syncServer();
  const ctx = await fixtureAccount();
  const b = await device(server, ctx);
  await b.sync.pullOnOpen(ctx);
  await save(b, ctx, 'bp-1');
  expect(await uploadStore(b.sync, ctx)).toBe('synced');
  const a = await device(server, ctx);
  expect(await open(a, ctx)).toEqual(['bp-1']);
  server.requests.length = 0;
  server.bumps = 0;
  return { server, ctx, a, b, fresh: async () => open(await device(server, ctx), ctx) };
}

describe('an import that can upload', () => {
  it.each([['this server', false], ['the server before this change', true]])('pulls what another device saved first (%s)', async (_what, old) => {
    const { server, ctx, a, b, fresh } = await setup();
    server.old = old;
    await save(b, ctx, 'bp-2');
    expect(await restore(a, ctx, 'bp-file')).toBe('synced');
    const all = ['bp-1', 'bp-2', 'bp-file'];
    expect({ a: await a.ids(BP), b: await open(b, ctx), fresh: await fresh() }).toEqual({ a: all, b: all, fresh: all });
    expect(server.bumps).toBe(1);
  });

  it('pulls again when another device saves between the pull and the upload', async () => {
    const { server, ctx, a, b, fresh } = await setup();
    server.beforeAppend = async () => {
      server.beforeAppend = null;
      await save(b, ctx, 'bp-2');
      a.use();
    };
    expect(await restore(a, ctx, 'bp-file')).toBe('synced');
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
    expect(server.bumps).toBe(2);
  });

  it('gives up after five changes in a row, and the next open uploads', async () => {
    const { server, ctx, a, b, fresh } = await setup();
    let n = 0;
    const busy = async () => {
      server.beforeAppend = null;
      n += 1;
      await save(b, ctx, `bp-b${n}`);
      a.use();
      server.beforeAppend = busy;
    };
    server.beforeAppend = busy;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    server.beforeAppend = null;
    expect(server.bumps).toBe(5);
    const before = ['bp-1', 'bp-b1', 'bp-b2', 'bp-b3', 'bp-b4', 'bp-b5'];
    expect(await fresh()).toEqual(before); // nothing uploaded, nothing deleted
    await open(a, ctx);
    expect(await fresh()).toEqual([...before, 'bp-file']);
  });

  it('retried at a later open, it takes the changes made in between', async () => {
    const { server, ctx, a, b, fresh } = await setup();
    server.snapshotStatus = 503;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    server.snapshotStatus = 0;
    await save(b, ctx, 'bp-2');
    const reloaded = await device(server, ctx, a.idb);
    await open(reloaded, ctx);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
  });

  // The refusal ends the wait, so this device goes on compacting: with what
  // the other device saved, and with the import, which then fits.
  it('refused for good, the next ordinary compaction still drops nothing', async () => {
    const { server, ctx, a, b, fresh } = await setup();
    await save(b, ctx, 'bp-2');
    server.snapshotStatus = 413;
    expect(await restore(a, ctx, 'bp-file')).toBe('rejected');
    server.snapshotStatus = 0;
    await save(b, ctx, 'bp-3');
    const had = server.snapshots.length;
    await meta(a, { lastSnapshotAt: 0 });
    for (let i = 0; i < 510; i += 1) {
      await a.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1751000000000 + i, deleted: false, weight: 70 }, undefined, { flush: false });
    }
    await open(a, ctx);
    await open(a, ctx);
    expect(server.snapshots.length).toBe(had + 1);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-3', 'bp-file']);
  }, 30000);
});

describe('an import that cannot pull', () => {
  it('posts nothing, however often the app is opened', async () => {
    const { server, ctx, a, b, fresh } = await setup();
    await save(b, ctx, 'bp-2');
    server.opsDown = true;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    await open(a, ctx);
    await open(a, ctx);
    expect(count(server, 'POST snapshot')).toBe(0);
    expect(server.bumps).toBe(0);
    server.opsDown = false;
    await open(a, ctx);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
  });

  it('waits when the saved state it would load cannot be read', async () => {
    const { server, ctx, a, b } = await setup();
    server.opsDown = true;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    server.opsDown = false;
    expect(await restore(b, ctx, 'bp-b')).toBe('synced');
    server.snapshotGarbled = true;
    server.bumps = 0;
    expect(await open(a, ctx)).toEqual(['bp-1', 'bp-file']);
    expect(server.bumps).toBe(0);
    expect((await meta(a)).forceSnapshotPending).toBe(true);
  });
});

// While it waits, its upload answers 503.
describe('while an import waits', () => {
  async function waiting() {
    const all = await setup();
    all.server.snapshotStatus = 503;
    expect(await restore(all.a, all.ctx, 'bp-file')).toBe('retrying');
    return all;
  }

  // The entry goes out at once, without the import.
  it.each([
    ['lands', async ({ server, ctx, a }) => { server.snapshotStatus = 0; await open(a, ctx); }, ['bp-1', 'bp-file', 'bp-mine'], false],
    ['is overtaken', async ({ server, ctx, a, b }) => { server.snapshotStatus = 0; await restore(b, ctx, 'bp-b'); await open(a, ctx); }, ['bp-1', 'bp-b', 'bp-mine'], true],
  ])('an entry made here is on the other devices at once, and stays when the import %s', async (_what, end, want, told) => {
    const all = await waiting();
    const { ctx, a, b, fresh } = all;
    await save(a, ctx, 'bp-mine');
    expect(await open(b, ctx)).toEqual(['bp-1', 'bp-mine']);
    await end(all);
    expect({ a: await open(a, ctx), fresh: await fresh() }).toEqual({ a: want, fresh: want });
    expect(await a.sync.importWasOvertaken()).toBe(told);
  });

  // It would be a saved state above the bump, without the announcement.
  it('ordinary compaction does not upload it', async () => {
    const { server, ctx, a } = await waiting();
    server.snapshotStatus = 0;
    const had = [...server.snapshots];
    await meta(a, { lastSnapshotAt: 0 });
    for (let i = 0; i < 510; i += 1) {
      await a.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1751000000000 + i, deleted: false, weight: 70 }, undefined, { flush: false });
    }
    expect(await a.sync.flushConfirmed(ctx)).toBe(true);
    expect(server.snapshots).toEqual(had);
    expect((await meta(a)).forceSnapshotPending).toBe(true);
  });

  it('its pulls do not count as having caught up', async () => {
    const { server, ctx, a } = await waiting();
    await meta(a, { tailCaughtUpAt: null });
    const caughtUp = async () => {
      const page = await device(server, ctx, a.idb);
      await open(page, ctx);
      return [await page.sync.hasCaughtUp(), page.sync.pulledThisSession()];
    };
    expect(await caughtUp()).toEqual([false, false]);
    server.snapshotStatus = 0;
    expect(await caughtUp()).toEqual([true, true]);
  });
});

describe('an import that another device\'s import overtook', () => {
  it.each([
    ['the pull', async ({ server, ctx, a, b }) => {
      server.opsDown = true;
      expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
      server.opsDown = false;
      expect(await restore(b, ctx, 'bp-b')).toBe('synced');
      server.bumps = 0;
      await open(a, ctx);
      expect(server.bumps).toBe(0); // nothing left to upload
    }],
    // B's import lands after A's bump, so the server ignores A's upload. The
    // server before this change doesn't say so: the pull after it finds out,
    // also when both devices bumped in the same millisecond.
    ...[['the ignored upload', false], ['the ignored upload, on the server before this change', true]].map(([how, old]) => [how, async ({ server, ctx, a, b }) => {
      server.old = old;
      vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const post = server.fetch;
      let first = true;
      vi.stubGlobal('fetch', async (url, init) => {
        if (first && init?.method === 'POST' && String(url).endsWith('/snapshot')) {
          first = false;
          expect(await restore(b, ctx, 'bp-b')).toBe('synced');
          a.use();
        }
        return post(url, init);
      });
      expect(await restore(a, ctx, 'bp-file')).toBe('overtaken');
      Date.now.mockRestore();
    }]),
    // A sync of its own (a wake, the same tab) runs between the replace and the
    // upload, and finds B's import there: that is the outcome, not a new start.
    ['a sync just before the upload', async ({ ctx, a, b }) => {
      a.use();
      await a.sync.replaceAllRecords((here) => ({ records: [...here, { ...bp('bp-file'), recordType: 'bp' }] }), { armImport: true });
      expect(await restore(b, ctx, 'bp-b')).toBe('synced');
      await open(a, ctx);
      expect(await a.sync.forceSnapshot(ctx)).toBe('overtaken');
    }],
  ])('loads the account and remembers to say so (%s)', async (_how, overtake) => {
    const all = await setup();
    const { server, ctx, a, fresh } = all;
    await overtake(all);
    a.use();
    expect(await a.sync.importWasOvertaken()).toBe(true);
    expect(await a.ids(BP)).not.toContain('bp-file');
    expect(await a.ids(BP)).toEqual(await fresh());
    // Ordinary sync goes on.
    await save(a, ctx, 'bp-later');
    expect(await fresh()).toContain('bp-later');
    // Durable until it was tapped away.
    const reloaded = await device(server, ctx, a.idb);
    expect(await reloaded.sync.importWasOvertaken()).toBe(true);
    await reloaded.sync.clearImportOvertaken();
    expect(await reloaded.sync.importWasOvertaken()).toBe(false);
  });

  it('keeps what was entered here after the restore and not sent yet', async () => {
    const { server, ctx, a, b, fresh } = await setup();
    server.opsDown = true;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'));
    server.opsDown = false;
    expect(await restore(b, ctx, 'bp-b')).toBe('synced');
    expect(await open(a, ctx)).toEqual(['bp-1', 'bp-b', 'bp-mine']);
    expect(await a.sync.importWasOvertaken()).toBe(true);
    expect(await fresh()).toEqual(['bp-1', 'bp-b', 'bp-mine']);
  });
});

// Dose rows are otherwise merged with the saved state row by row, which would
// carry a piece of the dropped import into the account.
it('leaves nothing of itself behind when an ordinary saved state overtakes it', async () => {
  const { server, ctx, a, b } = await setup();
  const dose = (patch) => ({ recordId: 'intake-1-1', recordType: 'intake', clientTs: 1751000000000, deleted: false, medication_id: 1, scheduled_at: '2026-07-02T08:00:00Z', status: 'PENDING', rev: 1, ...patch });
  await b.sync.pullOnOpen(ctx);
  b.use();
  await b.sync.writeRecord(ctx, 'intake', dose());
  expect(await b.sync.flushConfirmed(ctx)).toBe(true);
  await open(a, ctx);
  server.opsDown = true;
  await a.sync.replaceAllRecords((here) => ({
    records: [...here.filter((r) => r.recordType !== 'intake'), dose({ status: 'TAKEN', rev: 2, via: 'user', acted_at: '2026-07-02T08:05:00Z', taken_at: '2026-07-02T08:05:00Z' })],
  }), { armImport: true });
  expect(await a.sync.forceSnapshot(ctx)).toBe('retrying');
  server.opsDown = false;
  await compact(b, ctx);
  await open(a, ctx);
  expect(await a.sync.importWasOvertaken()).toBe(true);
  const status = async (d) => (await d.sync.readAllLiveRecords(ctx)).filter((r) => r.recordType === 'intake').map((r) => r.status);
  expect(await status(a)).toEqual(['PENDING']);
  const c = await device(server, ctx);
  await open(c, ctx);
  expect(await status(c)).toEqual(['PENDING']);
});

// The upload was stored and its answer never arrived.
describe('an import whose upload answer was lost', () => {
  it.each([
    ['nothing else happened', () => {},['bp-1', 'bp-file']],
    ['another device compacted on top of it', async (server, ctx, b) => {
      await open(b, ctx);
      await b.sync.writeRecord(ctx, 'bp', bp('bp-b'), undefined, { flush: false });
      await compact(b, ctx);
    }, ['bp-1', 'bp-b', 'bp-file']],
  ])('did land: no notice, nothing lost (%s)', async (_what, meanwhile, want) => {
    const { server, ctx, a, b, fresh } = await setup();
    server.loseSnapshotAnswer = true;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    server.loseSnapshotAnswer = false;
    await meanwhile(server, ctx, b);
    server.bumps = 0;
    expect(await open(await device(server, ctx, a.idb), ctx)).toEqual(want);
    expect(await fresh()).toEqual(want);
    expect(server.bumps).toBe(0);
    expect(await a.sync.importWasOvertaken()).toBe(false);
  });
});

// B pulled A's bump, whose snapshot never came, and compacts in the end: its
// saved state holds the bump, not the import.
it('says so when another device compacted on top of the bump alone', async () => {
  const { server, ctx, a, b, fresh } = await setup();
  server.snapshotStatus = 503;
  expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
  server.snapshotStatus = 0;
  await open(b, ctx);
  expect(server.bumps).toBe(1);
  await b.sync.writeRecord(ctx, 'bp', bp('bp-b'), undefined, { flush: false });
  await meta(b, { importBumpSeq: null }); // it has waited SNAPSHOT_FORCE_OPS for the import
  await compact(b, ctx);
  expect(await open(a, ctx)).toEqual(['bp-1', 'bp-b']);
  expect(await a.sync.importWasOvertaken()).toBe(true);
  expect(await fresh()).toEqual(['bp-1', 'bp-b']);
});

// The build before this one set the cursor to its bump's seq whatever lay in
// between, then left the import waiting. Its state on disk, by hand.
describe('an import left waiting by the build before this one', () => {
  async function oldMarker(patch = {}) {
    const all = await setup();
    const { server, ctx, a, b } = all;
    await save(b, ctx, 'bp-2'); // what A's cursor will jump over
    a.use();
    await a.sync.replaceAllRecords((here) => ({
      records: [...here, { ...bp('bp-file'), recordType: 'bp' }, { recordId: BUMP_ID, recordType: 'importbump', clientTs: 5, deleted: true }],
    }));
    const { localLastSeq } = await meta(a);
    await meta(a, { forceSnapshotPending: true, localLastSeq: localLastSeq + 1, ...patch });
    server.requests.length = 0;
    return { ...all, jumped: localLastSeq + 1 };
  }

  it('gets the skipped change back, here and on the server, and goes back only once', async () => {
    const { server, ctx, a, jumped, fresh } = await oldMarker();
    server.snapshotStatus = 503; // still waiting after this open
    expect(await open(a, ctx)).toEqual(['bp-1', 'bp-2', 'bp-file']);
    const seqs = [];
    const real = server.fetch;
    vi.stubGlobal('fetch', async (url, init) => {
      const since = /ops\?since=(\d+)/.exec(String(url));
      if (since) seqs.push(Number(since[1]));
      return real(url, init);
    });
    server.snapshotStatus = 0;
    await open(a, ctx);
    expect(Math.min(...seqs)).toBeGreaterThan(jumped); // not from the saved state again
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
  });

  // "Keep both" kept the bump row of the account's earlier import, and its own
  // never got out (offline, or a 426): that row says nothing about this import.
  it.each([
    ['nothing else happened', async () => {}, ['bp-1', 'bp-file'], false],
    ['another device saved', ({ b, ctx }) => save(b, ctx, 'bp-2'), ['bp-1', 'bp-2', 'bp-file'], false],
    ['another device uploaded a newer saved state', async ({ b, ctx }) => {
      await save(b, ctx, 'bp-2');
      await compact(b, ctx); // the earlier bump is still in it
    }, ['bp-1', 'bp-2'], true],
  ])('a merge over an earlier import\'s bump is uploaded, or the notice says so (%s)', async (_what, meanwhile, want, told) => {
    const all = await setup();
    const { ctx, a, fresh } = all;
    expect((await a.sync.readAllRawRecords(ctx)).some((r) => r.recordId === BUMP_ID)).toBe(true);
    await a.sync.replaceAllRecords((here) => ({ records: [...here, { ...bp('bp-file'), recordType: 'bp' }] }));
    const { localLastSeq, lastSnapshotSeq } = await meta(a, { forceSnapshotPending: true });
    expect(localLastSeq).toBe(lastSnapshotSeq);
    await meanwhile(all);
    const reloaded = await device(all.server, ctx, a.idb);
    expect(await open(reloaded, ctx)).toEqual(want);
    expect(await reloaded.sync.importWasOvertaken()).toBe(told);
    expect((await meta(a)).forceSnapshotPending).toBe(false);
    expect(await fresh()).toEqual(want);
  });

  // In doubt it is uploaded: once, whatever the answer.
  it.each([
    ['refused for good', (server) => { server.snapshotStatus = 413; }, ['bp-1'], true],
    ['lost', (server) => { server.loseSnapshotAnswer = true; }, ['bp-1', 'bp-file'], false],
  ])('its upload\'s answer is %s: no loop, no second upload, no notice', async (_what, answer, onServer, rejected) => {
    const { server, ctx, a, fresh } = await setup();
    await a.sync.replaceAllRecords((here) => ({ records: [...here, { ...bp('bp-file'), recordType: 'bp' }] }));
    await meta(a, { forceSnapshotPending: true });
    answer(server);
    for (let i = 0; i < 3; i += 1) {
      const page = await device(server, ctx, a.idb);
      expect(await open(page, ctx)).toEqual(['bp-1', 'bp-file']);
      expect(await page.sync.importWasOvertaken()).toBe(false);
      expect((await page.sync.getSyncStatus(ctx)).importRejected).toBe(rejected);
    }
    expect(server.bumps).toBe(1);
    expect(count(server, 'POST snapshot')).toBe(1);
    expect((await meta(a)).forceSnapshotPending).toBe(false);
    expect(await fresh()).toEqual(onServer);
  });

  // The person restores again, offline, before that import was ever uploaded:
  // the change A's cursor jumped over is still missing under the new one.
  it('a new import over it gets the skipped change back too', async () => {
    const { ctx, a, fresh } = await oldMarker();
    await a.sync.replaceAllRecords((here) => ({ records: here }), { armImport: true });
    await open(a, ctx);
    expect(await a.sync.importWasOvertaken()).toBe(false);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
  });

  it('on a store marked incomplete, loads the account in its place', async () => {
    const { server, ctx, a, fresh } = await oldMarker({ integrityErrors: 1 });
    expect(await open(a, ctx)).toEqual(['bp-1', 'bp-2']);
    expect(server.bumps).toBe(0);
    expect(await a.sync.importWasOvertaken()).toBe(true);
    expect(await fresh()).toEqual(['bp-1', 'bp-2']);
  });

  it('refused by the server on a store marked incomplete, is left alone', async () => {
    const { server, ctx, a, jumped, fresh } = await oldMarker({
      integrityErrors: 1, importRejected: true, snapshotError: { status: 413, at: 1 },
    });
    // Nothing of the account comes in, nothing goes out, and it is still named
    // as held on this device only: at every open.
    for (let i = 0; i < 2; i += 1) {
      expect(await open(a, ctx)).toEqual(['bp-1', 'bp-file']);
      expect(server.bumps).toBe(0);
      expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ importPending: true, importRejected: true });
      expect((await meta(a)).localLastSeq).toBe(jumped);
      expect(await a.sync.importWasOvertaken()).toBe(false);
    }
    // An entry made meanwhile goes out as itself; the import doesn't, and no
    // snapshot claims what this store lacks.
    await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'));
    await open(a, ctx);
    expect(server.bumps).toBe(0);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-mine']);
  });
});

// How a refusal for an outdated page looks from the page: it waits, whole, for
// the reload. The server side: TestSyncAPI_ImportBumpNeedsHeader.
it('a 426 is asked once per page load and loses nothing; the reloaded page uploads', async () => {
  const { server, ctx, a, fresh } = await setup();
  let bumps = 0;
  const real = server.fetch;
  vi.stubGlobal('fetch', async (url, init) => {
    if (init?.method === 'POST' && init.body.includes('importbump:')) {
      bumps += 1;
      return new Response('{"error":"update_required"}', { status: 426 });
    }
    return real(url, init);
  });
  expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
  await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'));
  await open(a, ctx);
  await open(a, ctx);
  expect(bumps).toBe(1);
  const reloaded = await device(server, ctx, a.idb);
  expect(await open(reloaded, ctx)).toEqual(['bp-1', 'bp-file', 'bp-mine']);
  expect(await fresh()).toEqual(['bp-1', 'bp-file', 'bp-mine']);
});

// Two tabs upload the same import. Tab 1's saved state is refused for good while
// tab 2's announcement is on its way; tab 2 then can't upload either.
it('keeps the refusal of an import when another tab announces it again', async () => {
  const { server, ctx, a } = await setup();
  await a.sync.pullOnOpen(ctx);
  const tab2 = await device(server, ctx, a.idb);
  let second;
  let release;
  let announced;
  const isAnnounced = new Promise((resolve) => { announced = resolve; });
  const refused = new Promise((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', async (url, init) => {
    const post = init?.method === 'POST';
    if (post && String(url).endsWith('/snapshot')) {
      if (second) throw new TypeError('connection lost');
      second = tab2.sync.forceSnapshot(ctx);
      await isAnnounced;
      return new Response('', { status: 413 });
    }
    const res = await server.fetch(url, init);
    if (post && second) { announced(); await refused; }
    return res;
  });
  expect(await restore(a, ctx, 'bp-file')).toBe('rejected');
  release();
  expect(await second).toBe('rejected');
  expect(server.bumps).toBe(2); // one per tab
  expect(server.snapshots).toHaveLength(1); // setup's
  expect((await a.sync.getSyncStatus(ctx)).importRejected).toBe(true);
});

// bd med-thb4: the answer to an entry's push arrives after the import was
// announced and stored. It must not pull the cursor back below that saved state.
it('reports an upload that arrived when an entry was sent at the same moment', async () => {
  const { server, ctx, a } = await setup();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let stored;
  const isStored = new Promise((resolve) => { stored = resolve; });
  let flush;
  vi.stubGlobal('fetch', async (url, init) => {
    const res = await server.fetch(url, init);
    if (init?.method !== 'POST') return res;
    if (String(url).endsWith('/snapshot')) {
      release();
      await flush;
    } else if (!init.body.includes('importbump:')) {
      stored();
      await held;
    }
    return res;
  });
  await a.sync.replaceAllRecords((here) => ({ records: [...here, { ...bp('bp-file'), recordType: 'bp' }] }), { armImport: true });
  await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'), undefined, { flush: false });
  flush = a.sync.flushConfirmed(ctx);
  await isStored;
  await a.sync.writeRecord(ctx, 'bp', bp('bp-next'), undefined, { flush: false });
  expect(await a.sync.forceSnapshot(ctx)).toBe('synced');
  expect(await flush).toBe(true);
  expect(await open(a, ctx)).toEqual(['bp-1', 'bp-file', 'bp-mine', 'bp-next']);
});

// The bump is stored, and before its answer an entry's push pulls past it.
it('knows its own import again when an entry went past the announcement and the answer was lost', async () => {
  const { server, ctx, a, fresh } = await setup();
  let first = true;
  vi.stubGlobal('fetch', async (url, init) => {
    const res = await server.fetch(url, init);
    if (first && init?.method === 'POST' && init.body.includes('importbump:')) {
      first = false;
      await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'), undefined, { flush: false });
      await a.sync.flushConfirmed(ctx);
    }
    return res;
  });
  server.loseSnapshotAnswer = true;
  expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
  server.loseSnapshotAnswer = false;
  expect(await open(a, ctx)).toEqual(['bp-1', 'bp-file', 'bp-mine']);
  expect(await fresh()).toEqual(['bp-1', 'bp-file', 'bp-mine']);
  a.use();
  expect(server.bumps).toBe(1); // nor uploaded twice
  expect(await a.sync.importWasOvertaken()).toBe(false);
});

it('the late answer to a push does not take back what another tab pulled meanwhile', async () => {
  const { server, ctx, a, b } = await setup();
  const tab2 = await device(server, ctx, a.idb);
  let pulled = 0;
  vi.stubGlobal('fetch', async (url, init) => {
    const res = await server.fetch(url, init);
    if (!pulled && init?.method === 'POST') {
      pulled = 1;
      await save(b, ctx, 'bp-2');
      await open(tab2, ctx);
      pulled = (await meta(tab2)).localLastSeq;
      server.opsDown = true; // nothing pulls again afterwards
    }
    return res;
  });
  await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'), undefined, { flush: false });
  await a.sync.flushConfirmed(ctx);
  expect(pulled).toBeGreaterThan(1);
  expect((await meta(a)).localLastSeq).toBeGreaterThanOrEqual(pulled);
});

it('an import that waits stays when the saved state it was told of is gone', async () => {
  const { server, ctx, a, b } = await setup();
  server.opsDown = true;
  expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
  server.opsDown = false;
  expect(await restore(b, ctx, 'bp-b')).toBe('synced');
  let loads = 0;
  vi.stubGlobal('fetch', async (url, init) => {
    if (!String(url).endsWith('/snapshot') || init?.method === 'POST') return server.fetch(url, init);
    loads += 1;
    if (loads > 5) throw new Error('pull goes round in a loop');
    return new Response(null, { status: 204 });
  });
  expect(await open(a, ctx)).toEqual(['bp-1', 'bp-file']);
  expect((await meta(a)).forceSnapshotPending).toBe(true);
  expect(loads).toBe(1);
});
