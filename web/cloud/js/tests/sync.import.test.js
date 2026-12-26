// bd med-y5xo: an import (a restore or a move) uploads this device's whole store
// as the account, and the server then deletes every change up to that point. So
// it uploads only a store that holds them all, and it says so when it can't.
// importAll itself and the notice: cloud-boot.test.js. For the person:
// testscenarios/common/restore-beside-another-device.yaml.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBDatabase, IDBObjectStore } from 'fake-indexeddb';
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

// Enough changes for an ordinary compaction (500), still to be sent, and none lately.
async function manyChanges(d, ctx) {
  d.use();
  for (let i = 0; i < 510; i += 1) {
    await d.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1751000000000 + i, deleted: false, weight: 70 }, undefined, { flush: false });
  }
  await meta(d, { lastSnapshotAt: 0 });
}
async function compact(d, ctx) {
  await manyChanges(d, ctx);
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

  // Nothing of the account comes in, nothing goes out, at every open. It may
  // lack what that build's cursor jumped over, so Try again must not upload it.
  it('refused by the server on a store marked incomplete, is left alone and pauses syncing', async () => {
    const { server, ctx, a, fresh } = await oldMarker({
      integrityErrors: 1, importRejected: true, snapshotError: { status: 413, at: 1 },
    });
    for (let i = 0; i < 2; i += 1) {
      expect(await open(a, ctx)).toEqual(['bp-1', 'bp-file']);
      expect(server.bumps).toBe(0);
      expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ importRejected: true, restoreBlocked: true, wedged: true });
      expect((await meta(a)).localLastSeq).toBe(0);
      expect(await a.sync.importWasOvertaken()).toBe(false);
    }
    await a.sync.writeRecord(ctx, 'bp', bp('bp-mine'));
    await open(a, ctx);
    await a.sync.retryStoppedSync(ctx);
    expect(server.bumps).toBe(0);
    expect((await a.sync.getSyncStatus(ctx)).pendingCount).toBe(1);
    expect(await fresh()).toEqual(['bp-1', 'bp-2']);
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

// bd med-pzc6, bd med-dnw6: the refused records are on this device only, so
// nothing may take their place unasked, and what the app says of them must hold.
// For the person: testscenarios/common/restore-refused.yaml.
describe('an import the server refused', () => {
  const HERE = ['bp-1', 'bp-file'];
  // Refused at its snapshot (its bump is in the account; no longer waits), or
  // already at the bump (waits, asked again at every open).
  const FORMS = [['at the snapshot', 'snapshot'], ['at the announcement', 'bump']];
  const refuse = (server, form, status = 413) => {
    server.snapshotStatus = form === 'snapshot' ? status : 0;
    server.appendStatus = form === 'bump' ? (post) => (post.ops.some((op) => op.record_type_tag.startsWith('importbump:')) ? status : 0) : null;
  };
  const accept = (server) => { server.snapshotStatus = 0; server.appendStatus = null; };
  const status = (d, ctx) => { d.use(); return d.sync.getSyncStatus(ctx); };
  const edit = async (d, ctx, id, type = 'bp') => { d.use(); await d.sync.writeRecord(ctx, type, typeof id === 'string' ? bp(id, 1751000000500) : id); };
  const row = async (d, ctx, id) => { d.use(); return (await d.sync.readAllRawRecords(ctx)).find((r) => r.recordId === id); };

  async function refused(form) {
    const all = await setup();
    refuse(all.server, form);
    expect(await restore(all.a, all.ctx, 'bp-file')).toBe('rejected');
    return all;
  }
  // The other device waits 2000 changes for the upload behind an announcement it
  // has seen (sync.js maybeSnapshot), then compacts: as if they were made.
  const compactPast = async ({ b, ctx }) => {
    await open(b, ctx);
    await meta(b, { importBumpSeq: null });
    await compact(b, ctx);
  };
  const PAST = [
    ['compacted', compactPast, ['bp-1', 'bp-2']],
    ['restored a backup', async ({ server, b, ctx }) => { accept(server); expect(await restore(b, ctx, 'bp-other')).toBe('synced'); }, ['bp-1', 'bp-2', 'bp-other']],
  ];
  // The other device's saved state is past this one's cursor.
  async function paused(form, past = PAST[0][1]) {
    const all = await refused(form);
    await save(all.b, all.ctx, 'bp-2');
    accept(all.server);
    if (form === 'bump') refuse(all.server, form);
    await past(all);
    expect(await open(all.a, all.ctx)).toEqual(HERE);
    expect(await status(all.a, all.ctx)).toMatchObject({ restoreBlocked: true, wedged: true, importRejected: true });
    accept(all.server);
    return all;
  }

  it.each(FORMS)('goes on syncing beside it (%s)', async (_what, form) => {
    const { server, ctx, a, b, fresh } = await refused(form);
    await save(b, ctx, 'bp-2');
    await save(a, ctx, 'bp-mine');
    expect(await open(a, ctx)).toEqual(['bp-1', 'bp-2', 'bp-file', 'bp-mine']);
    expect(await status(a, ctx)).toMatchObject({ importRejected: true, restoreBlocked: false, wedged: false, pendingCount: 0 });
    expect(await a.sync.describeSyncStatus(ctx)).toContain('The backup you restored is only on this device — open Backup & import in the app');
    expect(await a.sync.describeSyncStatus(ctx)).not.toContain('Vault too large');
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-mine']);
    expect(server.snapshots).toHaveLength(1);
  });

  describe.each(FORMS)('and another device\'s saved state is past this one (%s)', (_form, form) => {
    it.each(PAST)('keeps its records and pauses both ways (it %s)', async (_what, past, account) => {
      const { server, ctx, a, b, fresh } = await paused(form, past);
      const { localLastSeq } = await meta(a);
      const onServer = server.tags().length;
      await edit(a, ctx, 'bp-mine');
      expect(await a.sync.flushConfirmed(ctx)).toBe(false);
      await save(b, ctx, 'bp-3');
      for (const page of [a, await device(server, ctx, a.idb)]) {
        expect(await open(page, ctx)).toEqual([...HERE, 'bp-mine']); // no change comes in
        await page.sync.retryStoppedSync(ctx); // not offered, and does nothing
        expect(await status(page, ctx)).toMatchObject({ restoreBlocked: true, wedged: true, pendingCount: 1 });
        expect(await page.sync.isSyncWedged()).toBe(true); // the inbox waits
        expect(await page.sync.importWasOvertaken()).toBe(false);
      }
      expect((await meta(a)).localLastSeq).toBe(localLastSeq);
      expect(server.tags()).toHaveLength(onServer + 1); // bp-3
      expect(await a.sync.describeSyncStatus(ctx)).toContain('Sync has stopped — open Backup & import in the app');
      // What a backup made now is built from.
      expect((await a.sync.readAllRawRecords(ctx)).map((r) => r.recordId)).toEqual(expect.arrayContaining([...HERE, 'bp-mine']));
      expect(await fresh()).toEqual([...account, 'bp-3'].sort());
    });
  });

  it('an empty queue does not end the pause, for a tab of an older build either', async () => {
    const { server, ctx, a } = await paused('snapshot');
    expect(await a.sync.flushConfirmed(ctx)).toBe(false);
    expect((await meta(a)).syncWedged).toBe(true);
    const sent = count(server, 'POST ops');
    await edit(a, ctx, 'bp-mine');
    expect(await a.sync.flushConfirmed(ctx)).toBe(false);
    expect(count(server, 'POST ops')).toBe(sent);
  });

  it.each(FORMS)('once paused, the saved state is not fetched again (%s)', async (_what, form) => {
    const { server, ctx, a } = await paused(form);
    const looks = count(server, 'GET snapshot');
    for (let i = 0; i < 2; i += 1) await open(a, ctx);
    expect(count(server, 'GET snapshot')).toBe(looks);
  });

  it.each([
    ['the cursor moved', ({ localLastSeq }) => ({ localLastSeq: localLastSeq + 1 })],
    ['the store was replaced at the same cursor', () => ({ syncGen: 'another' })],
  ])('the pause is over once %s', async (_what, moved) => {
    const { ctx, a } = await paused('snapshot');
    await meta(a, moved(await meta(a)));
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: false, wedged: false });
  });

  it('a reset loads the account and ends the pause', async () => {
    const { server, ctx, a, fresh } = await paused('snapshot');
    await edit(a, ctx, 'bp-gone');
    await a.sync.resetLocalSync(ctx);
    expect(await a.ids(BP)).toEqual(['bp-1', 'bp-2']);
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: false, wedged: false, importRejected: false, pendingCount: 0 });
    await save(a, ctx, 'bp-mine');
    expect(server.tags().at(-1)).toBe('bp:bp-mine');
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-mine']);
  });

  // An older tab pulls all the same (known limit): it replaces the store under a
  // new generation, and leaves the refusal and the stop standing.
  it('a tab of an older build that loads the account over it ends the pause and the notice', async () => {
    const { server, ctx, a, fresh } = await paused('snapshot');
    await edit(a, ctx, 'bp-mine');
    const c = await device(server, ctx);
    await c.sync.pullOnOpen(ctx);
    const account = await c.sync.readAllRawRecords(ctx);
    const { localLastSeq } = await meta(c);
    a.use();
    const db = await openDb();
    const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
    const mine = tx.objectStore('records').get('bp-mine'); // its overlay of the queue
    mine.onsuccess = () => {
      tx.objectStore('records').clear();
      for (const r of [...account, mine.result]) tx.objectStore('records').put(r);
      for (const [key, value] of Object.entries({ localLastSeq, lastSnapshotSeq: localLastSeq, syncGen: 'older-tab' })) tx.objectStore('sync_meta').put(value, key);
    };
    await new Promise((resolve) => { tx.oncomplete = resolve; });
    db.close();
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: false, wedged: false, importRejected: false });
    await open(a, ctx);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-mine']);
    // A Try again still on screen: compacting now is no proof of the restore.
    await meta(a, { importBumpSeq: null });
    await manyChanges(a, ctx);
    const uploads = server.snapshots.length;
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importLanded: false });
    expect(server.snapshots).toHaveLength(uploads + 1);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-mine']);
  }, 30000);

  it.each(FORMS)('Try again uploads it, then what waits (%s)', async (_what, form) => {
    const { server, ctx, a, b, fresh } = await refused(form);
    await save(b, ctx, 'bp-2');
    server.opsDown = true;
    await edit(a, ctx, 'bp-mine');
    server.opsDown = false;
    accept(server);
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: false, importPending: false, pendingCount: 0, importRefusedAgain: false, importLanded: true, offline: false });
    const all = ['bp-1', 'bp-2', 'bp-file', 'bp-mine'];
    expect({ a: await open(a, ctx), b: await open(b, ctx), fresh: await fresh() }).toEqual({ a: all, b: all, fresh: all });
  });

  it.each(FORMS)('refused again, or not reached, are told apart; both keep it (%s)', async (_what, form) => {
    const { server, ctx, a } = await refused(form);
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: true, importRefusedAgain: true, offline: false });
    const down = server.fetch;
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: true, importRefusedAgain: false, offline: true });
    vi.stubGlobal('fetch', down);
    accept(server);
    server.snapshotStatus = 503;
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: true, importRefusedAgain: false, offline: true });
    expect(await a.ids(BP)).toEqual(HERE);
  });

  it('another device\'s saved state during Try again pauses, and does not take its place', async () => {
    const { server, ctx, a, b, fresh } = await refused('snapshot');
    server.beforeAppend = async (post) => {
      if (!post.ops.some((op) => op.record_type_tag.startsWith('importbump:'))) return;
      server.beforeAppend = null;
      accept(server);
      await compactPast({ b, ctx });
      a.use();
    };
    await a.sync.retryStoppedSync(ctx);
    expect(await a.ids(BP)).toEqual(HERE);
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, importRejected: true });
    expect(await a.sync.importWasOvertaken()).toBe(false);
    expect(await fresh()).toEqual(['bp-1']);
  }, 30000);

  // The server answers 204 to a snapshot it ignores too. What happens between two
  // requests of one device: `fn` runs once, around the next snapshot upload.
  const aroundUpload = (server, { before, after }) => {
    let done = false;
    vi.stubGlobal('fetch', async (url, init) => {
      const mine = !done && init?.method === 'POST' && String(url).endsWith('/snapshot');
      if (mine) { done = true; await before?.(); }
      const res = await server.fetch(url, init);
      if (mine) await after?.();
      return res;
    });
  };
  const OLD = [['this server', false], ['a server that does not say its floor', true]];

  describe('Try again whose upload is', () => {
    it.each(OLD)('ignored for another device\'s restore: it stays, and syncing pauses (%s)', async (_what, old) => {
      const { server, ctx, a, b, fresh } = await refused('snapshot');
      accept(server);
      server.old = old;
      aroundUpload(server, { before: async () => { expect(await restore(b, ctx, 'bp-other')).toBe('synced'); a.use(); } });
      await a.sync.retryStoppedSync(ctx);
      for (let i = 0; i < 2; i += 1) {
        expect(await open(a, ctx)).toEqual(HERE);
        expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, importRejected: true });
      }
      expect(await a.sync.importWasOvertaken()).toBe(false);
      expect(await fresh()).toEqual(['bp-1', 'bp-other']);
    }, 30000);

    it.each(OLD)('taken: every device has it and the refusal is over (%s)', async (_what, old) => {
      const { server, ctx, a, b, fresh } = await refused('snapshot');
      accept(server);
      server.old = old;
      // A device that loaded the account after the refused announcement was
      // compacted away: only an announced upload makes it load again.
      await open(b, ctx);
      await meta(b, { importBumpSeq: null });
      await a.sync.retryStoppedSync(ctx);
      expect(await status(a, ctx)).toMatchObject({ importRejected: false, importPending: false, restoreBlocked: false });
      expect({ a: await open(a, ctx), b: await open(b, ctx), fresh: await fresh() }).toEqual({ a: HERE, b: HERE, fresh: HERE });
    }, 30000);

    it('taken, loaded and compacted by another device before the check: found in the saved state, and said so', async () => {
      const { server, ctx, a, b, fresh } = await refused('snapshot');
      accept(server);
      aroundUpload(server, { after: async () => {
        expect(await open(b, ctx)).toEqual(HERE);
        await compact(b, ctx);
        a.use();
      } });
      expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: false, importLanded: true });
      expect(await open(a, ctx)).toEqual(HERE);
      expect(await status(a, ctx)).toMatchObject({ importRejected: false, importPending: false, restoreBlocked: false, wedged: false });
      expect(await a.sync.importWasOvertaken()).toBe(false);
      await save(a, ctx, 'bp-mine');
      expect(await fresh()).toEqual([...HERE, 'bp-mine']);
    }, 30000);

    it('taken, but the check fails or the app is closed before it: the refusal stands until the next look', async () => {
      const { server, ctx, a, fresh } = await refused('snapshot');
      accept(server);
      const last = async () => { const m = await meta(a); return [m.lastSnapshotSeq, m.lastSnapshotAt]; };
      const before = await last();
      aroundUpload(server, { after: () => vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); }) });
      await a.sync.retryStoppedSync(ctx);
      expect(await a.ids(BP)).toEqual(HERE);
      expect(await status(a, ctx)).toMatchObject({ importRejected: true, restoreBlocked: false });
      expect(await last()).toEqual(before);
      const again = await device(server, ctx, a.idb);
      expect(await open(again, ctx)).toEqual(HERE);
      expect(await status(again, ctx)).toMatchObject({ importRejected: false, importPending: false, restoreBlocked: false });
      expect(await fresh()).toEqual(HERE);
    }, 30000);
  });

  it('Try again uploads once when the saved state can\'t be fetched afterwards', async () => {
    const { server, ctx, a } = await refused('snapshot');
    accept(server);
    const uploads = count(server, 'POST snapshot');
    vi.stubGlobal('fetch', async (url, init) => (
      init?.method !== 'POST' && String(url).endsWith('/snapshot') ? new Response('', { status: 503 }) : server.fetch(url, init)));
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: true, importLanded: false });
    expect(count(server, 'POST snapshot')).toBe(uploads + 1);
    expect(await a.ids(BP)).toEqual(HERE);
  });

  it('Try again claims nothing for a store that was reset during the check', async () => {
    const { server, ctx, a } = await refused('snapshot');
    accept(server);
    let checked = false;
    vi.stubGlobal('fetch', async (url, init) => {
      const res = await server.fetch(url, init);
      if (!checked && init?.method !== 'POST' && String(url).endsWith('/snapshot')) {
        checked = true;
        await meta(a, { syncGen: 'reset-by-another-tab', importRejected: false, snapshotError: null, forceSnapshotPending: false });
      }
      return res;
    });
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importLanded: false });
    expect(checked).toBe(true);
  });

  // Another tab's upload of the same import is refused right after this one's
  // (ignored) was answered and found no refusal to check for.
  it('a refusal another tab notes just before this one notes its own result is not cleared', async () => {
    const { server, ctx, a, b } = await setup();
    aroundUpload(server, {
      before: async () => { expect(await restore(b, ctx, 'bp-other')).toBe('synced'); a.use(); },
      after: async () => {
        const { syncGen, importGen } = await meta(a);
        const real = IDBDatabase.prototype.transaction;
        const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function transaction(stores, mode, ...rest) {
          if (mode === 'readwrite') {
            spy.mockRestore();
            const store = real.call(this, 'sync_meta', 'readwrite').objectStore('sync_meta');
            for (const [key, value] of Object.entries({ importRejected: true, snapshotError: { status: 413, at: 1 }, importRefusedAt: { gen: syncGen, importGen } })) store.put(value, key);
          }
          return real.call(this, stores, mode, ...rest);
        });
      },
    });
    expect(await restore(a, ctx, 'bp-file')).toBe('rejected');
    expect(await open(a, ctx)).toEqual(HERE);
    expect(await status(a, ctx)).toMatchObject({ importRejected: true, restoreBlocked: true });
  });

  // The floor in the answer is then this upload's own seq, though it was ignored.
  it('ignored for another device\'s snapshot at the very same change: the refusal stays', async () => {
    const { server, ctx, a, b } = await refused('snapshot');
    accept(server);
    aroundUpload(server, { before: async () => {
      await compactPast({ b, ctx });
      a.use();
    } });
    vi.stubGlobal('fetch', ((inner) => async (url, init) => {
      const res = await inner(url, init);
      const sent = init?.method === 'POST' && String(url).endsWith('/snapshot') && JSON.parse(init.body).snapshot_seq;
      return sent ? new Response(null, { status: 204, headers: { 'X-Snapshot-Floor': String(sent) } }) : res;
    })(globalThis.fetch));
    await a.sync.retryStoppedSync(ctx);
    expect(await open(a, ctx)).toEqual(HERE);
    expect(await status(a, ctx)).toMatchObject({ importRejected: true });
  }, 30000);

  // An ordinary snapshot is not announced: a device whose cursor is already there
  // would not load it, and its own next one would drop the records again.
  it.each([
    ['at the snapshot', 'snapshot', {}], ['at the announcement', 'bump', {}],
    ['by an older build', 'snapshot', { importRejected: undefined, importRefusedAt: undefined }],
  ])('no ordinary compaction beside it, also when there is room again (refused %s)', async (_what, form, stored) => {
    const { server, ctx, a, b, fresh } = await refused(form);
    await meta(a, stored);
    accept(server);
    if (form === 'bump') refuse(server, form);
    const uploads = count(server, 'POST snapshot');
    await meta(b, { importBumpSeq: null }); // it compacted past the announcement
    await manyChanges(a, ctx);
    await open(a, ctx);
    await open(a, ctx);
    expect(count(server, 'POST snapshot')).toBe(uploads);
    expect(await status(a, ctx)).toMatchObject({ importRejected: true, restoreBlocked: false, wedged: false });
    // The other device, up to date, compacts: this one pauses, nothing is lost here.
    await save(b, ctx, 'bp-2');
    await compactPast({ b, ctx });
    expect(await fresh()).toEqual(['bp-1', 'bp-2']);
    expect(await open(a, ctx)).toEqual(HERE);
    expect(await status(a, ctx)).toMatchObject({ importRejected: true, restoreBlocked: true });
    expect(await a.sync.importWasOvertaken()).toBe(false);
  }, 30000);

  it('an ordinary "too large" is no refused import, and an ordinary upload downloads nothing', async () => {
    const { server, ctx, a } = await setup();
    server.snapshotStatus = 413;
    await manyChanges(a, ctx);
    await open(a, ctx);
    expect(count(server, 'POST snapshot')).toBe(1);
    expect(await status(a, ctx)).toMatchObject({ importRejected: false });
    accept(server);
    await compact(a, ctx);
    expect(count(server, 'POST snapshot')).toBe(2);
    expect(server.requests).not.toContain('GET snapshot');
  }, 30000);

  // This device already took in the other's announcement when that upload lands,
  // so its cursor is at the saved state, not below it.
  it.each(FORMS)('another device\'s restore announced before and uploaded later pauses too (%s)', async (_what, form) => {
    const { server, ctx, a, b, fresh } = await refused(form);
    accept(server);
    server.snapshotStatus = 503;
    expect(await restore(b, ctx, 'bp-other')).toBe('retrying');
    if (form === 'bump') refuse(server, form);
    expect(await open(a, ctx)).toEqual(HERE);
    const { localLastSeq, importBumpSeq } = await meta(a);
    expect(localLastSeq).toBeGreaterThanOrEqual(importBumpSeq);
    accept(server);
    await open(b, ctx);
    expect(server.snapshots).toHaveLength(2);
    if (form === 'bump') refuse(server, form);
    expect(await open(a, ctx)).toEqual(HERE);
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, wedged: true, importRejected: true });
    expect((await meta(a)).localLastSeq).toBe(localLastSeq);
    expect(await fresh()).toEqual(['bp-1', 'bp-other']);
  });

  // The one look at the saved state before a pause (RPZC6-5). Its outcomes:
  describe.each(FORMS)('the look at the saved state (%s)', (_form, form) => {
    // What GET /api/sync/snapshot answers instead; everything else is the server's.
    const answers = (server, fn) => vi.stubGlobal('fetch', async (url, init) => (
      init?.method !== 'POST' && String(url).includes('/snapshot') ? fn() : server.fetch(url, init)));
    async function pastIt() {
      const all = await refused(form);
      await edit(all.a, all.ctx, 'bp-mine');
      expect(await all.a.sync.flushConfirmed(all.ctx)).toBe(true);
      accept(all.server);
      await compactPast(all);
      if (form === 'bump') refuse(all.server, form);
      const { localLastSeq, syncGen } = await meta(all.a);
      return { ...all, before: { localLastSeq, syncGen } };
    }
    const MINE = [...HERE, 'bp-mine'].sort();

    it('holds another device\'s records: nothing replaced, the cursor stays, pause', async () => {
      const { ctx, a, before } = await pastIt();
      expect(await open(a, ctx)).toEqual(MINE);
      expect(await meta(a)).toMatchObject(before);
      expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, wedged: true, importRejected: true });
    }, 30000);

    it('there is none: nothing replaced, the cursor stays, pause', async () => {
      const { server, ctx, a, before } = await pastIt();
      answers(server, () => new Response(null, { status: 204 }));
      expect(await open(a, ctx)).toEqual(MINE);
      expect(await meta(a)).toMatchObject(before);
      expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, wedged: true, importRejected: true });
    }, 30000);

    it.each([
      ['offline', async () => { throw new TypeError('offline'); }],
      ['a server error', async () => new Response('', { status: 503 })],
      ['unreadable', null],
    ])('fails: nothing replaced, the cursor stays, no pause (%s)', async (_what, answer) => {
      const { server, ctx, a, before } = await pastIt();
      if (answer) answers(server, answer);
      else server.snapshotGarbled = true;
      expect(await open(a, ctx)).toEqual(MINE);
      expect(await meta(a)).toMatchObject(before);
      expect(await status(a, ctx)).toMatchObject({ restoreBlocked: false, wedged: false, importRejected: true });
      vi.stubGlobal('fetch', server.fetch);
      server.snapshotGarbled = false;
      expect(await open(a, ctx)).toEqual(MINE);
      expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, wedged: true });
    }, 30000);
  });

  // Two tabs: the refusal reaches the other one while this one is loading the
  // account over the import that still waited.
  it.each([
    ['this build', (syncGen, importGen) => ({ importRejected: true, snapshotError: { status: 413, at: 1 }, importRefusedAt: { gen: syncGen, importGen } })],
    ['an older build', () => ({ snapshotError: { status: 413, at: 1 } })],
  ])('refused while the account is being loaded over it, it stays (by a tab of %s)', async (_what, refusal) => {
    const { server, ctx, a, b } = await setup();
    server.snapshotStatus = 503;
    expect(await restore(a, ctx, 'bp-file')).toBe('retrying');
    accept(server);
    await compactPast({ b, ctx });
    vi.stubGlobal('fetch', async (url, init) => {
      const res = await server.fetch(url, init);
      if (init?.method !== 'POST' && String(url).includes('/snapshot')) {
        const { syncGen, importGen } = await meta(a);
        await meta(a, { forceSnapshotPending: false, ...refusal(syncGen, importGen) });
      }
      return res;
    });
    expect(await open(a, ctx)).toEqual(HERE);
    vi.stubGlobal('fetch', server.fetch);
    expect(await open(a, ctx)).toEqual(HERE);
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, importRejected: true });
    expect(await a.sync.importWasOvertaken()).toBe(false);
  }, 30000);

  it('a third refused entry that was under way does not end the pause', async () => {
    const { server, ctx, a, b } = await refused('snapshot');
    accept(server);
    await compactPast({ b, ctx });
    await meta(a, { writeErrorStreak: 2 });
    server.beforeAppend = async () => {
      server.beforeAppend = null;
      const { syncGen, localLastSeq } = await meta(a);
      await meta(a, { restoreBlocked: { gen: syncGen, cursor: localLastSeq }, syncWedged: true }); // another tab met it
    };
    server.appendStatus = () => 413;
    await edit(a, ctx, 'bp-mine');
    expect(await a.sync.flushConfirmed(ctx)).toBe(false);
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, wedged: true, writeError: { status: 413 } });
  }, 30000);

  it.each(FORMS)('arrived on Try again with the answer lost: it is in the account, no pause (%s)', async (_what, form) => {
    const { server, ctx, a, b, fresh } = await refused(form);
    accept(server);
    server.loseSnapshotAnswer = true;
    await a.sync.retryStoppedSync(ctx);
    server.loseSnapshotAnswer = false;
    await save(b, ctx, 'bp-2'); // after it, so the cursor is behind the end of the list
    a.use();
    await edit(a, ctx, 'bp-mine');
    expect(await open(a, ctx)).toEqual(['bp-1', 'bp-2', 'bp-file', 'bp-mine']);
    expect(await status(a, ctx)).toMatchObject({ restoreBlocked: false, wedged: false, importRejected: false, importPending: false, snapshotError: null, pendingCount: 0 });
    expect((await meta(a)).localLastSeq).toBeGreaterThan(server.snapshots.at(-1));
    expect(await a.sync.importWasOvertaken()).toBe(false);
    expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file', 'bp-mine']);
  });

  it('beside entries the server refused too, Try again sends both', async () => {
    const { server, ctx, a, fresh } = await refused('snapshot');
    server.appendStatus = () => 413;
    await edit(a, ctx, 'bp-mine');
    for (let i = 0; i < 3; i += 1) await a.sync.flushConfirmed(ctx);
    expect(await status(a, ctx)).toMatchObject({ wedged: true, restoreBlocked: false, importRejected: true, pendingCount: 1 });
    accept(server);
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, importRejected: false, pendingCount: 0 });
    expect(await fresh()).toEqual(['bp-1', 'bp-file', 'bp-mine']);
  });

  // "New entries since you restored it stay", after a Replace whose rows were
  // stamped when it began.
  describe('after a Replace, Try again', () => {
    const T0 = 1751000000000;
    async function replaced(rows) {
      const all = await setup();
      refuse(all.server, 'snapshot');
      all.a.use();
      await all.a.sync.replaceAllRecords(() => ({ records: rows }), { armImport: true });
      expect(await all.a.sync.forceSnapshot(all.ctx)).toBe('rejected');
      return all;
    }

    const send = async (d, ctx, ...args) => { await edit(d, ctx, ...args); expect(await d.sync.flushConfirmed(ctx)).toBe(true); };

    it('keeps other devices\' new entries, edits and deletions made since', async () => {
      const { server, ctx, a, b, fresh } = await replaced(['bp-1', 'bp-old', 'bp-del'].map((id) => ({ ...bp(id, T0 + 1000), recordType: 'bp' })));
      await send(b, ctx, { ...bp('bp-1', T0 + 5000), systolic: 199 });
      await send(b, ctx, { ...bp('bp-del', T0 + 5000), deleted: true });
      await save(b, ctx, 'bp-new');
      accept(server);
      a.use();
      expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: false });
      expect(await fresh()).toEqual(['bp-1', 'bp-new', 'bp-old']);
      expect((await row(a, ctx, 'bp-1')).systolic).toBe(199);
    });

    it('keeps an edit from a device whose clock is an hour slow, once that is measured', async () => {
      const { server, ctx, a, b } = await replaced([{ ...bp('bp-1', T0 + 1000), recordType: 'bp' }]);
      await meta(b, { clockSkewMs: -3600_000 });
      await send(b, ctx, { ...bp('bp-1', T0 + 5000 - 3600_000), systolic: 199 });
      accept(server);
      a.use();
      await a.sync.retryStoppedSync(ctx);
      expect((await row(a, ctx, 'bp-1')).systolic).toBe(199);
    });

    // Known limit 2 (RPZC6-4): a dose goes by its number of corrections first,
    // so a backup from another account, or from before a reset, can win.
    const dose = (extra) => ({
      recordId: 'intake-med-a-1', recordType: 'intake', clientTs: T0 + 1000, deleted: false, medication_id: 'med-a',
      scheduled_at: '2026-01-01T00:00:00.000Z', status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z', via: 'app', acted_at: '2026-01-01T00:10:00.000Z', ...extra,
    });
    it.each([
      ['stays', 1, 'UNTAKEN'],
      ['gives way to a backup in which it was corrected more often', 3, 'TAKEN'],
    ])('a dose corrected on another device since %s', async (_what, rev, want) => {
      const { server, ctx, a, b } = await replaced([dose({ rev })]);
      const { recordType, ...undone } = dose({ rev: 2, status: 'UNTAKEN', taken_at: null, clientTs: T0 + 5000, acted_at: '2026-01-01T01:00:00.000Z' });
      await send(b, ctx, undone, recordType);
      accept(server);
      a.use();
      await a.sync.retryStoppedSync(ctx);
      const c = await device(server, ctx);
      await c.sync.pullOnOpen(ctx);
      expect((await row(c, ctx, 'intake-med-a-1')).status).toBe(want);
    });

    // Known limit 1 (RPZC6-4): the merge goes by the time of the edit.
    it('loses an edit of an older record made with a clock set back while offline', async () => {
      const { server, ctx, a, b } = await replaced([{ ...bp('bp-1', T0 + 1000), recordType: 'bp' }]);
      await send(b, ctx, { ...bp('bp-1', T0 + 500), systolic: 199 });
      accept(server);
      a.use();
      await a.sync.retryStoppedSync(ctx);
      expect((await row(a, ctx, 'bp-1')).systolic).toBe(120);
    });
  });

  // An older build's cursor may have jumped past another device's changes.
  describe('by an older build', () => {
    async function oldRefusal(form, patch = {}) {
      const all = await setup();
      await save(all.b, all.ctx, 'bp-2');
      all.a.use();
      await all.a.sync.replaceAllRecords((here) => ({
        records: [...here, { ...bp('bp-file'), recordType: 'bp' }, { recordId: BUMP_ID, recordType: 'importbump', clientTs: 5, deleted: true }],
      }));
      const { localLastSeq } = await meta(all.a);
      await meta(all.a, { forceSnapshotPending: form === 'bump', importRejected: true, snapshotError: { status: 413, at: 1 }, localLastSeq: localLastSeq + 1, ...patch });
      refuse(all.server, form);
      return { ...all, floor: localLastSeq };
    }

    it.each(FORMS)('gets the skipped change back, once (%s)', async (_what, form) => {
      const { ctx, a, server, floor } = await oldRefusal(form);
      expect(await open(a, ctx)).toEqual(['bp-1', 'bp-2', 'bp-file']);
      expect(await status(a, ctx)).toMatchObject({ importRejected: true, restoreBlocked: false });
      const seqs = [];
      vi.stubGlobal('fetch', async (url, init) => {
        const since = /ops\?since=(\d+)/.exec(String(url));
        if (since) seqs.push(Number(since[1]));
        return server.fetch(url, init);
      });
      await open(a, ctx);
      expect(Math.min(...seqs)).toBeGreaterThan(floor);
    });

    it.each(FORMS)('goes back, meets a newer saved state and pauses; the pause holds (%s)', async (_what, form) => {
      const { server, ctx, a, b } = await oldRefusal(form);
      accept(server);
      await compactPast({ b, ctx });
      refuse(server, form);
      for (const page of [a, await device(server, ctx, a.idb)]) {
        expect(await open(page, ctx)).toEqual(HERE);
        expect(await status(page, ctx)).toMatchObject({ restoreBlocked: true, wedged: true, importRejected: true });
      }
    }, 30000);

    it('Try again before any pull still goes back first', async () => {
      const { server, ctx, a, fresh } = await oldRefusal('snapshot');
      accept(server);
      expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ importRejected: false });
      expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
    });

    it('a new import over it, offline, gets the skipped change back too', async () => {
      const { server, ctx, a, fresh } = await oldRefusal('snapshot');
      accept(server);
      vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
      await a.sync.replaceAllRecords((here) => ({ records: here }), { armImport: true });
      expect(await a.sync.forceSnapshot(ctx)).toBe('retrying');
      vi.stubGlobal('fetch', server.fetch);
      await open(a, ctx);
      expect(await fresh()).toEqual(['bp-1', 'bp-2', 'bp-file']);
    });

    it('a refusal known only by its error keeps everything too', async () => {
      const { server, ctx, a, b } = await oldRefusal('snapshot', { importRejected: undefined });
      accept(server);
      await compact(b, ctx);
      expect(await open(a, ctx)).toEqual(HERE);
      expect(await status(a, ctx)).toMatchObject({ restoreBlocked: true, importRejected: true });
    }, 30000);
  });
});

// bd med-9rr2: a fresh account, one device, whose records move in, said "changed
// on another device". The server announces every durable write to the writer's
// own page too (notifySync, internal/cloudserver/sync.go), and that page then
// pulls beside its own import (requestDrain wake).
describe('a claim that moves this device\'s records in, alone in the account', () => {
  const at = 1751000000000;
  const MOVED = [
    { recordId: 1, recordType: 'medication', clientTs: at, deleted: false, name: 'A', dosage: '100mg', inventory_count: 30 },
    { recordId: 'intake-1-1', recordType: 'intake', clientTs: at + 1, deleted: false, medication_id: 1, scheduled_at: '2026-07-02T08:00:00Z', status: 'TAKEN', rev: 2, via: 'user', acted_at: '2026-07-02T08:05:00Z', taken_at: '2026-07-02T08:05:00Z' },
    { recordId: 'intake-1-2', recordType: 'intake', clientTs: 0, deleted: false, medication_id: 1, scheduled_at: '2026-07-03T08:00:00Z', status: 'PENDING' },
    { ...bp('bp-1'), recordType: 'bp' },
    { recordId: 'w-1', recordType: 'weight', clientTs: at + 2, deleted: false, weight: 70.5 },
    { recordId: 'settings', recordType: 'settings', clientTs: at + 3, deleted: false, med_register: 'eu' },
    { recordId: 'bp-gone', recordType: 'bp', clientTs: at + 4, deleted: true },
    { recordId: 'sleep-hk-2026-07-01', recordType: 'sleep', clientTs: at + 5, deleted: false, light_minutes: 300 },
    { recordId: 'ws-1', recordType: 'workoutsession', clientTs: at + 6, deleted: false, status: 'pending' },
    { recordId: 'tzfloor', recordType: 'tzfloor', clientTs: 0, deleted: false, timezone: 'Europe/Berlin', at: at + 7 },
  ];
  // Beats the row above in a merge, however old: a fuller night, a finished workout, an earlier zone.
  const STRONGER = [
    { ...MOVED[7], light_minutes: 400 },
    { ...MOVED[8], status: 'completed', completed_at: '2026-07-02T09:00:00Z' },
    { ...MOVED[9], timezone: 'Asia/Tokyo', at },
  ];
  const KEY = { recordId: 'inboxkey', clientTs: 2, deleted: false, privateKey: 'AA==' }; // written by the page before the move
  // Every row with its whole content, tombstones too; only the bump is left out.
  const content = async (d, ctx) => {
    d.use();
    return (await d.sync.readAllRawRecords(ctx)).filter((r) => r.recordType !== 'importbump')
      .sort((x, y) => (String(x.recordId) < String(y.recordId) ? -1 : 1));
  };
  const sorted = (rows) => [...rows].sort((x, y) => (String(x.recordId) < String(y.recordId) ? -1 : 1));

  async function claimed(moved = MOVED) {
    const server = syncServer();
    const ctx = await fixtureAccount();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    await a.sync.writeRecord(ctx, 'inboxkey', KEY);
    expect(await a.sync.flushConfirmed(ctx)).toBe(true);
    server.requests.length = 0;
    const move = () => a.sync.replaceAllRecords((here) => ({ records: [...moved, ...here] }), { armImport: true }).then(() => a.sync.forceSnapshot(ctx));
    return { server, ctx, a, move, want: sorted([...moved, { ...KEY, recordType: 'inboxkey' }]) };
  }

  // The next two starts of the app, and a device that joins afterwards.
  async function after({ server, ctx, a }) {
    vi.stubGlobal('fetch', server.fetch);
    let told = await a.sync.importWasOvertaken();
    let page;
    for (let i = 0; i < 2; i += 1) {
      page = await device(server, ctx, a.idb);
      await page.sync.pullOnOpen(ctx);
      told ||= await page.sync.importWasOvertaken();
    }
    const waits = (await meta(page)).forceSnapshotPending;
    const here = await content(page, ctx);
    const joined = await device(server, ctx);
    await joined.sync.pullOnOpen(ctx);
    return { told, waits, here, there: await content(joined, ctx) };
  }

  const REQUESTS = ['GET ops', 'POST ops', 'POST snapshot'];
  const FAULTS = {
    'cancelled before the server': async () => { throw new TypeError('cancelled'); },
    'answer lost': async (send) => { await send(); throw new TypeError('connection lost'); },
    // The page is gone (a reload, a second start): nothing after it runs.
    'page gone before the server': (_send, gone) => { gone(); return new Promise(() => {}); },
    'page gone before the answer': async (send, gone) => { await send(); gone(); return new Promise(() => {}); },
  };
  it.each([
    ['no request', 'no fault'],
    ...REQUESTS.flatMap((request) => Object.keys(FAULTS).map((fault) => [request, fault])),
  ])('%s, %s: every record arrives unchanged and nothing is said', async (request, fault) => {
    const all = await claimed();
    const { server, a, move, want } = all;
    let hit = 0;
    let outcome;
    await new Promise((gone, failed) => {
      vi.stubGlobal('fetch', async (url, init) => {
        const name = `${init?.method === 'POST' ? 'POST' : 'GET'} ${new URL(String(url), 'https://account.example').pathname.split('/').pop()}`;
        if (hit || name !== request) return server.fetch(url, init);
        hit += 1;
        return FAULTS[fault](() => server.fetch(url, init), gone);
      });
      move().then((o) => { outcome = o; gone(); }, failed);
    });
    if (request === 'no request') expect({ outcome, requests: server.requests }).toEqual({ outcome: 'synced', requests: REQUESTS });
    else expect(hit).toBe(1);
    expect(await after(all)).toEqual({ told: false, waits: false, here: want, there: want });
    expect(await a.sync.importWasOvertaken()).toBe(false);
  });

  it('without any records of its own nothing is said either', async () => {
    const all = await claimed([]);
    expect(await all.move()).toBe('synced');
    expect(await after(all)).toEqual({ told: false, waits: false, here: all.want, there: all.want });
  });

  // The wake for the bump has read the store's bump row (none, or an older one)
  // when the import puts its own with the id; then it puts the op's, without one.
  // Two transactions, so only the order of these steps is forced here: the get's
  // result reaches the wake once the import's put was queued.
  function wakeDuringTheUpload({ server, ctx, a }, { race = true, wakeAgain = true } = {}) {
    let armed = race;
    let read;
    let release;
    const wasRead = new Promise((r) => { read = r; });
    const { get, put } = IDBObjectStore.prototype;
    let inWake = false;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function spied(key) {
      const req = get.call(this, key);
      if (!armed || !inWake || this.name !== 'records' || key !== BUMP_ID || this.transaction.mode !== 'readonly') return req;
      armed = false; // the old get; a get inside the write's own transaction needs no order
      const late = { get result() { return req.result; }, get error() { return req.error; } };
      release = () => late.onsuccess?.();
      read();
      return late;
    });
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function spied(value, ...rest) {
      const req = put.call(this, value, ...rest);
      if (this.name === 'records' && value?.recordId === BUMP_ID && value.id) { release?.(); release = null; }
      return req;
    });
    vi.stubGlobal('fetch', async (url, init) => {
      const res = await server.fetch(url, init);
      if (init?.method !== 'POST' || !res.ok) return res;
      if (String(url).endsWith('/ops')) {
        inWake = true;
        const wake = a.sync.requestDrain(ctx, { wake: true });
        await (race ? Promise.race([wasRead, wake]) : wake);
        setTimeout(() => { release?.(); release = null; }, 100); // a repair may make the import's put wait for the wake
      } else if (wakeAgain) { // the snapshot's own wake is quicker than its answer
        for (let i = 0; i < 2; i += 1) await a.sync.requestDrain(ctx, { wake: true });
      }
      return res;
    });
  }
  // RACE is bd med-9rr2: the row lost its id, and the import passed for another
  // device's. CONTROL is its twin without the overlap.
  const CONTROL = ['the wake is done before the answer', false];
  const RACE = ['the wake writes last', true];
  async function moveWithWake({ race, tab = false, loseAnswer = false }) {
    const all = await claimed();
    const waker = tab ? await device(all.server, all.ctx, all.a.idb) : all.a;
    wakeDuringTheUpload({ ...all, a: waker }, { race, wakeAgain: !loseAnswer });
    all.server.loseSnapshotAnswer = loseAnswer;
    await all.move();
    all.server.loseSnapshotAnswer = false;
    vi.restoreAllMocks();
    return { ...(await after(all)), want: all.want };
  }
  describe.each([
    ['this page', {}],
    ['a second tab', { tab: true }],
    ['this page, and the snapshot\'s answer is lost', { loseAnswer: true }],
  ])('a wake during the upload, in %s', (_where, how) => {
    it.each([CONTROL, RACE])('loses no record (%s)', async (_what, race) => {
      const { here, there, want } = await moveWithWake({ race, ...how });
      expect({ here, there }).toEqual({ here: want, there: want });
    });
    it('is no other device (control)', async () => {
      expect((await moveWithWake({ race: false, ...how })).told).toBe(false);
    });
    it('is no other device, also when it writes last', async () => {
      expect((await moveWithWake({ race: true, ...how })).told).toBe(false);
    });
  });

  const bumpRow = async (d, ctx) => (await d.sync.readAllRawRecords(ctx)).find((r) => r.recordId === BUMP_ID);

  // The other order: the wake's page of changes comes once the import's row is there.
  it('the op, read after the import put its own row, leaves that row as it is', async () => {
    const { server, ctx, a, move } = await claimed();
    let putDone;
    const own = new Promise((r) => { putDone = r; });
    const { put } = IDBObjectStore.prototype;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function spied(value, ...rest) {
      if (this.name === 'records' && value?.recordId === BUMP_ID && value.id) this.transaction.addEventListener('complete', putDone);
      return put.call(this, value, ...rest);
    });
    let asked;
    const wakeAsked = new Promise((r) => { asked = r; });
    let wake;
    let held;
    vi.stubGlobal('fetch', async (url, init) => {
      const res = await server.fetch(url, init);
      const what = `${init?.method || 'GET'} ${String(url).split('/').pop()}`;
      if (what === 'POST ops') {
        wake = a.sync.requestDrain(ctx, { wake: true });
        await wakeAsked; // from the cursor before the bump
      } else if (what === 'POST snapshot') {
        await wake;
      } else if (wake && !held) {
        held = (await res.clone().json()).ops.length;
        asked();
        await own;
      }
      return res;
    });
    await move();
    expect(held).toBe(1); // the wake did get the op
    expect((await bumpRow(a, ctx)).id).toBe((await meta(a)).importGen);
    expect(await a.sync.importWasOvertaken()).toBe(false);
  });

  // B's restore got as far as its bump: that op is all A can pull.
  async function bumpOfB() {
    const all = await claimed();
    const { server, ctx, a, move } = all;
    await move();
    const mine = await bumpRow(a, ctx);
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    server.snapshotStatus = 413;
    expect(await restore(b, ctx, 'bp-b')).toBe('rejected');
    a.use();
    return { ...all, mine };
  }
  it('a later import of another device still takes the row', async () => {
    const { ctx, a, mine } = await bumpOfB();
    expect(mine.id).toBeTruthy();
    await a.sync.pullOnOpen(ctx);
    const row = await bumpRow(a, ctx);
    expect(row.clientTs).toBeGreaterThan(mine.clientTs);
    expect(row.id).toBeUndefined();
  });
  // Another tab's reset: this page learns of it only inside its own transaction.
  it('a reset between the pull and the write leaves the emptied store empty', async () => {
    const { server, ctx, a } = await bumpOfB();
    let pulled = false;
    vi.stubGlobal('fetch', async (url, init) => {
      const res = await server.fetch(url, init);
      if (!pulled && init?.method !== 'POST' && new URL(String(url), 'https://account.example').pathname.endsWith('/ops')) {
        pulled = true;
        const db = await openDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['records', 'pending', 'sync_meta'], 'readwrite'); // as resetLocalSync wipes
          for (const name of tx.objectStoreNames) tx.objectStore(name).clear();
          tx.objectStore('sync_meta').put('reset-in-another-tab', 'syncGen');
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }
      return res;
    });
    await a.sync.requestDrain(ctx, { wake: true });
    expect(pulled).toBe(true);
    expect(await a.sync.readAllRawRecords(ctx)).toEqual([]);
  });

  // Settings > Restore, replace, on A. B was there already: since the file was
  // made it took a dose, undid another and changed the medicine, a night, a workout
  // and the zone (all sent), has a reading unsent, and pulled the import's bump
  // alone before its page closed.
  // `marked`: B met a saved state it could not decode, twice (integrityErrors), so
  // its next start loads the saved state again before it pulls, and tells by the
  // id that it never saw that import.
  async function restoreBesideB({ race, marked }) {
    const all = await claimed();
    const { server, ctx, a } = all;
    await all.move();
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    const send = async (...rows) => {
      for (const { recordType, ...r } of rows) await b.sync.writeRecord(ctx, recordType, { ...r, clientTs: Date.now() });
      expect(await b.sync.flushConfirmed(ctx)).toBe(true);
    };
    await send({ ...MOVED[1], recordId: 'intake-1-2', scheduled_at: MOVED[2].scheduled_at }, { ...MOVED[1], status: 'PENDING', taken_at: null, rev: 3 }, { ...MOVED[0], dosage: '200mg' }, ...STRONGER);
    a.use();
    await a.sync.pullOnOpen(ctx);
    if (marked) {
      expect(await uploadStore(a.sync, ctx)).toBe('synced');
      server.snapshotGarbled = true;
      b.use();
      await b.sync.pullOnOpen(ctx);
      await b.sync.pullOnOpen(ctx);
      expect((await b.sync.getSyncStatus(ctx)).integrityErrors).toBeGreaterThan(0);
    }
    b.use();
    await b.sync.writeRecord(ctx, 'bp', bp('bp-unsent', Date.now() + 5000), undefined, { flush: false });
    a.use();
    wakeDuringTheUpload(all, { race });
    const upload = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/snapshot')) {
        await a.sync.requestDrain(ctx, { wake: true }); // A's own wake is done
        b.use();
        await b.sync.requestDrain(ctx, { wake: true });
        a.use();
        server.snapshotGarbled = false; // A's replaces it
      }
      return upload(url, init);
    });
    const stamp = Date.now(); // as importAll stamps the file's rows
    await a.sync.replaceAllRecords((here) => ({
      records: [...MOVED.map((r) => ({ ...r, clientTs: stamp })), ...here.filter((r) => r.recordType === 'inboxkey')],
    }), { armImport: true });
    await a.sync.forceSnapshot(ctx);
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', server.fetch);
    const result = {};
    for (const [name, idb] of [['b', b.idb], ['a', a.idb], ['joined', undefined]]) {
      const d = await device(server, ctx, idb);
      await d.sync.pullOnOpen(ctx);
      const rows = await content(d, ctx);
      const row = (id) => rows.find((r) => r.recordId === id);
      result[name] = { ids: rows.map((r) => r.recordId), doses: [row('intake-1-1').status, row('intake-1-2').status], dosage: row(1).dosage, others: [row('sleep-hk-2026-07-01').light_minutes, row('ws-1').status, row('tzfloor').timezone] };
    }
    return result;
  }
  const IDS = [1, 'bp-1', 'bp-gone', 'bp-unsent', 'inboxkey', 'intake-1-1', 'intake-1-2', 'settings', 'sleep-hk-2026-07-01', 'tzfloor', 'w-1', 'ws-1'];
  const RESTORED = { ids: IDS, doses: ['TAKEN', 'PENDING'], dosage: '100mg', others: [300, 'pending', 'Europe/Berlin'] };
  const everywhere = { a: RESTORED, b: RESTORED, joined: RESTORED };
  it.each([[...CONTROL, false], [...RACE, false], [...CONTROL, true]])('a restore beside another device stands on both (%s, race %s, marked %s)', async (_what, race, marked) => {
    expect(await restoreBesideB({ race, marked })).toEqual(everywhere);
  });
  // Without the id, B's doses, night, workout and zone came back, on every device.
  it('a restore stands also when the wake writes last and the other device could not read the saved state before', async () => {
    expect(await restoreBesideB({ race: true, marked: true })).toEqual(everywhere);
  });

  // The server refused the import, then takes it at "Try again", which runs in
  // the drain slot: only another tab's wake can come in between.
  async function tryAgain(race) {
    const all = await claimed();
    const { server, ctx, a } = all;
    server.snapshotStatus = 413;
    expect(await all.move()).toBe('rejected');
    server.snapshotStatus = 0;
    const tab = await device(server, ctx, a.idb);
    wakeDuringTheUpload({ server, ctx, a: tab }, { race });
    await a.sync.retryStoppedSync(ctx);
    vi.restoreAllMocks();
    const { there } = await after(all);
    expect(there).toEqual(all.want);
    a.use();
    return (await a.sync.getSyncStatus(ctx)).restoreBlocked;
  }
  it('a refused import that lands at Try again does not pause syncing (control)', async () => {
    expect(await tryAgain(false)).toBe(false);
  });
  it('a refused import that lands at Try again does not pause syncing, also when another tab\'s wake writes last', async () => {
    expect(await tryAgain(true)).toBe(false);
  });
});
