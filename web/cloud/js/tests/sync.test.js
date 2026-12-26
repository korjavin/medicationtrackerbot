import 'fake-indexeddb/auto';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { deriveDataKeys, encryptRecord, decryptRecord, encryptSnapshot, decryptSnapshot, generateDEK, toBase64, fromBase64 } from '../crypto.js';
import { listRecords, listRecordsInRange, readAllLiveRecords, readAllRawRecords, pullOnOpen, writeRecord, flushConfirmed, describeSyncStatus, getSyncStatus, recordsPort, resetLocalSync, forceSnapshot, replaceAllRecords, reauthenticate, startReconnectAutoDrain, requestDrain, requestFreshDrain, getRecordsChangeCount, hasCaughtUp, ORIGIN_UI, ORIGIN_EXTERNAL, onLocalWrite, localRecordsPort } from '../sync.js';
import { recomputeAndPush, scheduleReminderRecompute } from '../reminders.js';
import { openDb, cachedDb, dropCachedDb, onCachedDbDropped } from '../localdb.js';
import { mergeSleep } from '../../../domain/healthsource.js';
import { device, failRecordPut, failRecordPutOnce, fixtureAccount, medicineOnTwoDevices, STOCK_SLOT, syncServer, uploadStore } from './helpers/two-devices.js';

// reauthenticate() dynamic-imports unlock.js for the passkey ceremony; the real
// module drives navigator.credentials, which doesn't exist in jsdom.
vi.mock('../unlock.js', () => ({
  renewSession: vi.fn(async () => ({ accountId: 'amber-falcon-8k3q9x' })),
}));

const accountId = 'amber-falcon-8k3q9x';
const kDataFor = async (dek) => (await deriveDataKeys(dek)).kData;

describe('sync record/snapshot AAD binding (docs/cloud-crypto.md "Oplog record / snapshot")', () => {
  it('round-trips a record through encrypt -> "server assigns seq" -> decrypt', async () => {
    const kData = await kDataFor(generateDEK());
    const plaintext = new TextEncoder().encode(JSON.stringify({ recordId: 'note-1', clientTs: 1, text: 'hello', deleted: false }));

    // Client predicts seq before the server assigns one (docs' "Seq assignment
    // vs AAD" note) — here the prediction happens to be correct.
    const { nonce, ct } = await encryptRecord({ kData, accountId, recordType: 'note', recordId: 'note-1', seq: 7, plaintext });
    const assignedSeq = 7;
    const recovered = await decryptRecord({ kData, accountId, recordType: 'note', recordId: 'note-1', seq: assignedSeq, nonce, ct });
    expect(new TextDecoder().decode(recovered)).toBe(new TextDecoder().decode(plaintext));
  });

  it('throws when the server-claimed seq differs from the one encrypted under (reorder/replay detection)', async () => {
    const kData = await kDataFor(generateDEK());
    const plaintext = new TextEncoder().encode('secret note');
    const { nonce, ct } = await encryptRecord({ kData, accountId, recordType: 'note', recordId: 'note-1', seq: 7, plaintext });
    await expect(
      decryptRecord({ kData, accountId, recordType: 'note', recordId: 'note-1', seq: 8, nonce, ct })
    ).rejects.toThrow();
  });

  it('throws when the record_type/record_id used at decrypt differ from encryption (tampered tag)', async () => {
    const kData = await kDataFor(generateDEK());
    const plaintext = new TextEncoder().encode('secret note');
    const { nonce, ct } = await encryptRecord({ kData, accountId, recordType: 'note', recordId: 'note-1', seq: 7, plaintext });
    await expect(
      decryptRecord({ kData, accountId, recordType: 'note', recordId: 'note-2', seq: 7, nonce, ct })
    ).rejects.toThrow();
  });

  it('round-trips a snapshot through encrypt -> decrypt', async () => {
    const kData = await kDataFor(generateDEK());
    const records = [{ recordId: 'note-1', clientTs: 1, text: 'hello', deleted: false }];
    const plaintext = new TextEncoder().encode(JSON.stringify(records));
    const { nonce, ct } = await encryptSnapshot({ kData, accountId, snapshotSeq: 500, plaintext });
    const recovered = await decryptSnapshot({ kData, accountId, snapshotSeq: 500, nonce, ct });
    expect(JSON.parse(new TextDecoder().decode(recovered))).toEqual(records);
  });

  it('throws when the snapshot_seq used at decrypt differs from encryption', async () => {
    const kData = await kDataFor(generateDEK());
    const plaintext = new TextEncoder().encode('[]');
    const { nonce, ct } = await encryptSnapshot({ kData, accountId, snapshotSeq: 500, plaintext });
    await expect(decryptSnapshot({ kData, accountId, snapshotSeq: 501, nonce, ct })).rejects.toThrow();
  });
});

// med-9z3.4 — listRecords must read through the 'recordType' index. A full-store
// getAll() structured-clones every record of every domain; on a real vault the
// vitals samples alone make that hundreds of MiB per call, so a bp read paid for
// the heart-rate history. ctx is unused by the read path (bootstrapIfNeeded only
// consults sync_meta), so {} suffices once the cursor is seeded.
describe('listRecords reads via the recordType index (med-9z3.4)', () => {
  const seed = async (records, meta = { localLastSeq: 5 }) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        const store = tx.objectStore('records');
        for (const r of records) store.put(r);
        const metaStore = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) metaStore.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  });

  it('returns only the requested type, newest-first, skipping tombstones', async () => {
    await seed([
      { recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 },
      { recordId: 'bp-2', recordType: 'bp', clientTs: 300, deleted: false, systolic: 130 },
      { recordId: 'bp-3', recordType: 'bp', clientTs: 200, deleted: true },
      { recordId: 'hr-1', recordType: 'hrsample', clientTs: 400, deleted: false, samples: [1, 2, 3] },
    ]);
    const bp = await listRecords({}, 'bp');
    expect(bp.map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
  });

  it('never full-scans the records store — the fat other-type records are not cloned', async () => {
    await seed([
      { recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 },
      { recordId: 'hr-1', recordType: 'hrsample', clientTs: 400, deleted: false, samples: [1, 2, 3] },
    ]);
    const storeGetAll = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const indexGetAll = vi.spyOn(IDBIndex.prototype, 'getAll');

    const bp = await listRecords({}, 'bp');

    expect(bp).toHaveLength(1);
    expect(indexGetAll).toHaveBeenCalledWith('bp');
    expect(storeGetAll).not.toHaveBeenCalled();
  });

  it('readAllLiveRecords keeps full-store semantics (snapshotAt must see every type)', async () => {
    await seed([
      { recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false },
      { recordId: 'hr-1', recordType: 'hrsample', clientTs: 400, deleted: false },
      { recordId: 'note-1', recordType: 'note', clientTs: 50, deleted: true },
    ]);
    const all = await readAllLiveRecords({});
    expect(all.map((r) => r.recordId).sort()).toEqual(['bp-1', 'hr-1']);
  });

  // med-9z3.3 — the vitals day-batch recordIds ('hrsample-2026-07-08') are
  // lexicographically chronological, so a 30d window is a primary-key range. No
  // index needed; the store's keyPath IS recordId.
  it('listRecordsInRange returns only the requested type inside an inclusive key range', async () => {
    await seed([
      { recordId: 'hrsample-2026-06-30', recordType: 'hrsample', clientTs: 1, deleted: false },
      { recordId: 'hrsample-2026-07-01', recordType: 'hrsample', clientTs: 2, deleted: false },
      { recordId: 'hrsample-2026-07-05', recordType: 'hrsample', clientTs: 3, deleted: false },
      { recordId: 'hrsample-2026-07-06', recordType: 'hrsample', clientTs: 4, deleted: true },
      { recordId: 'hrsample-2026-07-09', recordType: 'hrsample', clientTs: 5, deleted: false },
    ]);
    const got = await listRecordsInRange({}, 'hrsample', 'hrsample-2026-07-01', 'hrsample-2026-07-06');
    // Bounds inclusive; 06-30 and 07-09 fall outside; the 07-06 tombstone is dropped.
    expect(got.map((r) => r.recordId)).toEqual(['hrsample-2026-07-05', 'hrsample-2026-07-01']);
  });

  it('listRecordsInRange never reads a whole day-batch stream (that is the point)', async () => {
    const days = Array.from({ length: 400 }, (_, i) => {
      const d = new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10);
      return { recordId: `hrsample-${d}`, recordType: 'hrsample', clientTs: i, deleted: false };
    });
    await seed(days);
    const got = await listRecordsInRange({}, 'hrsample', 'hrsample-2025-03-01', 'hrsample-2025-03-30');
    expect(got).toHaveLength(30);
  });

  it('a key range that spans into another type still returns only the requested type', async () => {
    // 'intake-...' sorts after 'hrsample-...', but a caller passing a sloppy
    // upper bound must not get foreign records back.
    await seed([
      { recordId: 'hrsample-2026-07-01', recordType: 'hrsample', clientTs: 1, deleted: false },
      { recordId: 'intake-1-1751000000', recordType: 'intake', clientTs: 2, deleted: false },
    ]);
    const got = await listRecordsInRange({}, 'hrsample', 'hrsample-2026-07-01', 'zzz');
    expect(got.map((r) => r.recordId)).toEqual(['hrsample-2026-07-01']);
  });

  it('upgrading a v2 database backfills the index from existing rows (no data migration)', async () => {
    // Open at the OLD version/schema — no recordType index — and write a row the
    // way v2 did. The v3 upgrade must make it findable through the index.
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('medtracker-cloud', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('device');
        db.createObjectStore('records', { keyPath: 'recordId' });
        db.createObjectStore('pending', { keyPath: 'recordId' });
        db.createObjectStore('sync_meta');
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        tx.objectStore('records').put({ recordId: 'bp-old', recordType: 'bp', clientTs: 1, deleted: false });
        tx.objectStore('sync_meta').put(5, 'localLastSeq');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const bp = await listRecords({}, 'bp'); // openDb() triggers the v2 -> v3 upgrade
    expect(bp.map((r) => r.recordId)).toEqual(['bp-old']);
  });
});

// med-9z3.5 — a permanent 4xx on the threshold-gated snapshot means compaction
// has STOPPED: the oplog grows without bound and every new device pages the
// whole thing on first sync. It used to be discarded silently. Drive the real
// pullOnOpen path (maybeSnapshot is private, and going through the public entry
// point is what actually regressed).
describe('maybeSnapshot surfaces a permanent snapshot failure instead of failing silently (med-9z3.5)', () => {
  const SNAPSHOT_THRESHOLD = 500;
  let ctx;
  let snapshotPosts;
  let snapshotStatus;
  let opsPostStatus;

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const readMetaKey = async (key) => {
    const db = await openDb();
    try {
      const tx = db.transaction('sync_meta', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('sync_meta').get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    snapshotPosts = 0;
    snapshotStatus = 413; // account storage quota exceeded — permanent

    opsPostStatus = 200;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops')) {
        if (init?.method === 'POST' && opsPostStatus !== 200) {
          return new Response('account storage quota exceeded', { status: opsPostStatus });
        }
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') {
        snapshotPosts++;
        if (snapshotStatus === 200) return new Response('{}', { status: 200 });
        return new Response('account storage quota exceeded', { status: snapshotStatus });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });

  it('records a durable error and surfaces it in the status line on a permanent 4xx', async () => {
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD, lastSnapshotSeq: 0 });

    await pullOnOpen(ctx);

    expect(snapshotPosts).toBe(1);
    const status = await getSyncStatus(ctx);
    expect(status.snapshotError).toMatchObject({ status: 413 });
    expect(await describeSyncStatus(ctx)).toContain('Vault too large to sync');
    // The compaction floor did NOT advance — the snapshot never landed.
    expect(await readMetaKey('lastSnapshotSeq')).toBeFalsy();
    expect(await readMetaKey('snapshotErrorSeq')).toBe(SNAPSHOT_THRESHOLD);
  });

  it('backs off: does not re-upload the oversized snapshot on every later flush', async () => {
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD, lastSnapshotSeq: 0 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1);

    // A few more ops land, still short of another full threshold past the failure.
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD + 10 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1); // no re-gzip + re-encrypt of the whole vault
  });

  it('retries once the oplog grows another threshold past the failed attempt, and heals on success', async () => {
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD, lastSnapshotSeq: 0 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1);

    // Cap raised / vault shrank: the retry lands.
    snapshotStatus = 200;
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD * 2 });
    await pullOnOpen(ctx);

    expect(snapshotPosts).toBe(2);
    expect(await readMetaKey('lastSnapshotSeq')).toBe(SNAPSHOT_THRESHOLD * 2);
    expect(await readMetaKey('snapshotError')).toBeNull();
    expect(await readMetaKey('snapshotErrorSeq')).toBeNull();
    expect(await describeSyncStatus(ctx)).not.toContain('Vault too large to sync');
  });

  it('leaves a transient 5xx unrecorded so the next flush retries immediately', async () => {
    snapshotStatus = 503;
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD, lastSnapshotSeq: 0 });

    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1);
    expect(await readMetaKey('snapshotError')).toBeNull();
    expect(await readMetaKey('snapshotErrorSeq')).toBeNull();

    await pullOnOpen(ctx); // no backoff floor was set — retried at once
    expect(snapshotPosts).toBe(2);
  });

  // med-356i — a heavy writer (Mi-Band history drain) crossed the op threshold
  // on every flush and re-uploaded the whole vault each time. The time floor
  // caps it at one compaction per MIN_SNAPSHOT_INTERVAL_MS.
  it('compacts at most once per interval even when the threshold is crossed again', async () => {
    snapshotStatus = 200;
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD, lastSnapshotSeq: 0 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1);
    expect(await readMetaKey('lastSnapshotAt')).toBeGreaterThan(0);

    // Another 500+ ops within the interval: no second full-vault upload.
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD * 3 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1);
    expect(await readMetaKey('lastSnapshotSeq')).toBe(SNAPSHOT_THRESHOLD);

    // Interval elapsed: the next flush compacts.
    await seedMeta({ lastSnapshotAt: Date.now() - 13 * 60 * 60 * 1000 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(2);
    expect(await readMetaKey('lastSnapshotSeq')).toBe(SNAPSHOT_THRESHOLD * 3);

    // Quota escape: a tail of 4x the threshold compacts inside the interval.
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD * 7 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(3);
  });

  it('a quota 413 on ops lifts the cooldown so compaction can free space', async () => {
    snapshotStatus = 200;
    opsPostStatus = 413;
    await seedMeta({ localLastSeq: SNAPSHOT_THRESHOLD, lastSnapshotSeq: 0, lastSnapshotAt: Date.now() });
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending'], 'readwrite');
        tx.objectStore('records').put({ recordId: 'note-1', recordType: 'note', clientTs: 1, deleted: false, text: 'hi' });
        tx.objectStore('pending').put({ recordId: 'note-1', recordType: 'note' });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1);
    expect(await readMetaKey('lastSnapshotSeq')).toBe(SNAPSHOT_THRESHOLD);
  });
});

// med-d5t.10 — the voice agent, the Claude connector, the sealed Telegram inbox
// drain and incoming sync pulls all write through writeRecord/applyIncoming and
// none of them repainted the screen. These assert the notification at both choke
// points, and that a UI write (already repainting via applyOptimistic) does not
// paint twice.
describe('non-UI writes repaint the open tab (med-d5t.10)', () => {
  let ctx;
  let ds;

  const stubDataStore = (overrides = {}) => {
    ds = {
      invalidateTags: vi.fn(async () => {}),
      requestTabRefresh: vi.fn(),
      hasAnyPendingOptimistic: vi.fn(() => false),
      ...overrides,
    };
    vi.stubGlobal('window', { DataStore: ds });
    return ds;
  };

  // Fresh account: 204 snapshot (cursor-0 bootstrap), empty tail, ops POST
  // assigns contiguously from our cursor. `pulledOps` seeds the tail.
  const stubSync = (pulledOps = []) => {
    let assignNext = 1;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        const ops = pulledOps.splice(0, pulledOps.length);
        return new Response(JSON.stringify({ ops, next: false }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        const assigned = ops.map(() => assignNext++);
        return new Response(JSON.stringify({ assigned }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  it('a food log written outside the UI (voice agent / MCP relay) invalidates and repaints', async () => {
    stubDataStore();
    stubSync();

    await writeRecord(ctx, 'foodlog', { recordId: 'foodlog-1', clientTs: 1, deleted: false, name: 'oats' });

    expect(ds.invalidateTags).toHaveBeenCalledWith(['food']);
    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['food'], 'cloud-write');
  });

  it('a Telegram-drained /bp repaints the BP screen', async () => {
    stubDataStore();
    stubSync();

    await writeRecord(ctx, 'bp', { recordId: 'bp-1', clientTs: 1, deleted: false, systolic: 120, diastolic: 80 });

    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['bp'], 'cloud-write');
  });

  // med-8j5w.1: equipment had no tag row, so a remote gear edit never refreshed
  // the workout UI; gyms and the active-gym switch ride the same tag.
  it.each(['equipment', 'location', 'activelocation'])('a remote %s write repaints the workout screens', async (type) => {
    stubDataStore();
    stubSync();

    await writeRecord(ctx, type, { recordId: `${type}-1`, clientTs: 1, deleted: false });

    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['workout'], 'cloud-write');
  });

  // bd med-wi09.19: a floor landing can move the account zone, so the dose
  // projections (Today's next_intake, the timeline) repaint with Settings.
  it('a tzfloor write repaints Settings and the dose projections', async () => {
    stubDataStore();
    stubSync();

    await writeRecord(ctx, 'tzfloor', { recordId: 'tzfloor', clientTs: 0, deleted: false, timezone: 'Europe/Berlin', at: 1 });

    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['settings', 'medications', 'history'], 'cloud-write');
  });

  // med-dvr: the original guard here was hasAnyPendingOptimistic(), which is only
  // ever true for writes that go through DataStore.applyOptimistic. Settings
  // writes do not — toggleFeatureSetting POSTs straight through apiCall — so the
  // guard passed, the emit fired, and the user was told "New data is available"
  // about the setting they had just changed. The origin is the real signal.
  it("does not repaint over the UI's own write", async () => {
    stubDataStore();
    stubSync();

    await writeRecord(ctx, 'foodlog', { recordId: 'foodlog-1', clientTs: 1, deleted: false, name: 'oats' }, ORIGIN_UI);

    expect(ds.invalidateTags).not.toHaveBeenCalled();
    expect(ds.requestTabRefresh).not.toHaveBeenCalled();
  });

  // The exact reported bug: a settings toggle has no applyOptimistic anywhere in
  // its path, so the old guard could never have suppressed it.
  it("does not repaint a UI settings write, which never touches applyOptimistic", async () => {
    stubDataStore({ hasAnyPendingOptimistic: vi.fn(() => false) });
    stubSync();

    await writeRecord(ctx, 'features', { recordId: 'features', clientTs: 1, deleted: false, food_enabled: true }, ORIGIN_UI);

    expect(ds.requestTabRefresh).not.toHaveBeenCalled();
  });

  it('suppression does not consult a timing window or the optimistic queue', async () => {
    // No hasAnyPendingOptimistic, no lastOwnWriteAt: origin alone decides.
    stubDataStore({ hasAnyPendingOptimistic: undefined, lastOwnWriteAt: Date.now() });
    stubSync();

    await writeRecord(ctx, 'bp', { recordId: 'bp-1', clientTs: 1, deleted: false, systolic: 120 }, ORIGIN_UI);
    expect(ds.requestTabRefresh).not.toHaveBeenCalled();

    await writeRecord(ctx, 'bp', { recordId: 'bp-2', clientTs: 1, deleted: false, systolic: 121 }, ORIGIN_EXTERNAL);
    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['bp'], 'cloud-write');
  });

  it('an untagged writer repaints — a stale screen beats a silent one', async () => {
    stubDataStore();
    stubSync();

    // No origin argument at all, as a writer added later might call it.
    await writeRecord(ctx, 'bp', { recordId: 'bp-1', clientTs: 1, deleted: false, systolic: 120 });

    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['bp'], 'cloud-write');
  });

  it('recordsPort carries its origin into both put and del', async () => {
    stubDataStore();
    stubSync();

    const uiPort = recordsPort(ctx, ORIGIN_UI);
    await uiPort.put('bp', { recordId: 'bp-1', clientTs: 1, deleted: false, systolic: 120 });
    expect(ds.requestTabRefresh).not.toHaveBeenCalled();
    await uiPort.del('bp', 'bp-1');
    expect(ds.requestTabRefresh).not.toHaveBeenCalled();

    const bgPort = recordsPort(ctx);
    await bgPort.put('bp', { recordId: 'bp-2', clientTs: 1, deleted: false, systolic: 121 });
    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['bp'], 'cloud-write');
  });

  it('a record type no tag-cached screen reads (nk) emits nothing', async () => {
    stubDataStore();
    stubSync();

    await writeRecord(ctx, 'nk', { recordId: 'nk', clientTs: 1, deleted: false, nk: 'AAAA' });

    expect(ds.requestTabRefresh).not.toHaveBeenCalled();
  });

  it('an incoming sync pull repaints once per page, with the union of the pulled types', async () => {
    stubDataStore();
    const kData = ctx.kData;
    const seal = async (recordType, recordId, seq, record) => {
      const { nonce, ct } = await encryptRecord({
        kData, accountId, recordType, recordId, seq,
        plaintext: new TextEncoder().encode(JSON.stringify(record)),
      });
      return { seq, record_type_tag: `${recordType}:${recordId}`, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
    };
    stubSync([
      await seal('bp', 'bp-1', 1, { recordId: 'bp-1', clientTs: 10, deleted: false, systolic: 120 }),
      await seal('weight', 'w-1', 2, { recordId: 'w-1', clientTs: 10, deleted: false, weight: 80 }),
    ]);

    await pullOnOpen(ctx);

    expect(ds.requestTabRefresh).toHaveBeenCalledTimes(1);
    expect(ds.requestTabRefresh).toHaveBeenCalledWith(['bp', 'weight'], 'cloud-write');
  });
});

// bd med-d5t.4 — the account storage quota. Enforcement was already correct
// (sync.go returns a clean 413 on both the ops and snapshot paths), but the
// everyday WRITE path reported that 413 as `offline`. So a user whose vault was
// full saw "Offline", was told in effect to check their wifi, and watched the
// pending queue grow forever against a server that was healthy and would refuse
// them every single time.
describe('a full vault reads as full, not as offline (med-d5t.4)', () => {
  let ctx;
  let opsStatus;
  let opsPosts;

  const readMetaKey = async (key) => {
    const db = await openDb();
    try {
      const tx = db.transaction('sync_meta', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('sync_meta').get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  // A non-null localLastSeq is what marks the device bootstrapped; without it
  // flushPending returns early and never reaches the POST under test.
  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    opsStatus = 200;
    opsPosts = 0;

    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/ops') {
        opsPosts++;
        if (opsStatus !== 200) return new Response('account storage quota exceeded', { status: opsStatus });
        return new Response(JSON.stringify({ assigned: [opsPosts] }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });

  it('names the quota rather than blaming the network on a 413', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 413;

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    const status = await getSyncStatus(ctx);
    expect(status.writeError).toMatchObject({ status: 413 });
    // The crux: the server answered. We are not offline.
    expect(status.offline).toBe(false);

    const line = await describeSyncStatus(ctx);
    expect(line).toContain('Vault is full');
    expect(line).not.toContain('Offline');
  });

  it('keeps the record pending, so a full vault never loses a write', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 413;

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    expect((await getSyncStatus(ctx)).pendingCount).toBe(1);
    // And it is readable locally — the user's data is on their device.
    const notes = await listRecords(ctx, 'note');
    expect(notes.map((n) => n.recordId)).toContain('note-1');
  });

  // bd med-wi09.14: the relay fence reads the pulled cursor and the pending
  // count together; an unflushed write must show, so the horizon PUT defers.
  it('recordsPort.horizonBasis reports the cursor and the unflushed writes', async () => {
    await seedMeta({ localLastSeq: 4, lastSnapshotSeq: 0 });
    const port = recordsPort(ctx);
    expect(await port.horizonBasis()).toEqual({ seq: 4, pending: 0, skewMs: 0, caughtUp: false, unread: false });

    opsStatus = 413;
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx);

    expect(await port.horizonBasis()).toEqual({ seq: 4, pending: 1, skewMs: 0, caughtUp: false, unread: false });
  });

  // bd med-zhrx: the upload's "already past" cutoff runs on the server's clock.
  it('recordsPort.horizonBasis carries the measured clock skew and whether the whole account was pulled once', async () => {
    await seedMeta({ localLastSeq: 4, lastSnapshotSeq: 0, clockSkewMs: -90_000, tailCaughtUpAt: 1 });
    expect(await recordsPort(ctx).horizonBasis()).toEqual({ seq: 4, pending: 0, skewMs: -90_000, caughtUp: true, unread: false });
  });

  it('clears the error once the server accepts a batch again', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 413;
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result
    expect(await readMetaKey('writeError')).toMatchObject({ status: 413 });

    // Quota raised, or space freed.
    opsStatus = 200;
    await writeRecord(ctx, 'note', { recordId: 'note-2', text: 'world' });
    await flushConfirmed(ctx); // med-eas.77: await the now-background push

    expect(await readMetaKey('writeError')).toBeNull();
    expect(await describeSyncStatus(ctx)).not.toContain('Vault is full');
  });

  it('still treats a 5xx as offline — that one really is a network/server fault', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 503;

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    const status = await getSyncStatus(ctx);
    expect(status.offline).toBe(true);
    expect(status.authExpired).toBe(false);
    expect(status.writeError).toBeNull();
  });

  it('treats a thrown fetch (genuine network failure) as offline, not auth-expired', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') throw new TypeError('network down');
      return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
    }));

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    const status = await getSyncStatus(ctx);
    expect(status.offline).toBe(true);
    expect(status.authExpired).toBe(false);
  });

  it('still treats 403/408/429 as transient, not as a full vault', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    for (const transient of [403, 408, 429]) {
      opsStatus = transient; // a reverse proxy can return these even though cmd/cloud did not

      await writeRecord(ctx, 'note', { recordId: `note-${transient}`, text: 'hello' });
      await flushConfirmed(ctx); // med-eas.77: await the now-background push

      const status = await getSyncStatus(ctx);
      expect(status.offline).toBe(true);
      expect(status.authExpired).toBe(false);
      expect(status.writeError).toBeNull();
    }
  });

  // med-deq.2 — an expired 30-day session returns 401 forever; bucketing it as
  // "Offline" stranded the pending queue with no recovery path.
  it('reports a 401 as auth-expired, not offline, and keeps the write pending', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 401;

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    const status = await getSyncStatus(ctx);
    expect(status.authExpired).toBe(true);
    expect(status.offline).toBe(false);
    expect(status.writeError).toBeNull();
    // The queue is preserved — nothing dropped, drained after re-auth.
    expect(status.pendingCount).toBe(1);
    const notes = await listRecords(ctx, 'note');
    expect(notes.map((n) => n.recordId)).toContain('note-1');
  });

  it('leads the status line with the re-authenticate wording when auth-expired', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 401;

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    const line = await describeSyncStatus(ctx);
    expect(line).toContain('Session expired — re-authenticate');
    expect(line).not.toContain('Offline');

    // A successful batch (session re-minted) clears the state again.
    opsStatus = 200;
    await writeRecord(ctx, 'note', { recordId: 'note-2', text: 'world' });
    await flushConfirmed(ctx); // med-eas.77: await the now-background push
    const status = await getSyncStatus(ctx);
    expect(status.authExpired).toBe(false);
    expect(await describeSyncStatus(ctx)).not.toContain('Session expired');
  });

  it('reauthenticate re-runs the passkey ceremony, clears auth-expired, and drains the queue', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 401;
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result
    expect(await getSyncStatus(ctx)).toMatchObject({ authExpired: true, pendingCount: 1 });

    // The ceremony re-mints the session cookie server-side; the server accepts
    // again. Re-stub with contiguous seq assignment (the shared counter already
    // burned a seq on the 401 POST, which would mis-predict every retry).
    let nextSeq = 1;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map(() => nextSeq++) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const status = await reauthenticate(ctx);

    const { renewSession } = await import('../unlock.js');
    expect(renewSession).toHaveBeenCalled();
    expect(status.authExpired).toBe(false);
    expect(status.pendingCount).toBe(0);
  });

  // med-5h1t.3: renewal is login-only (no PRF, no unwrap) but still refuses a
  // session for another account — nothing drains, the flag stays up.
  it('reauthenticate rejects a renewal that lands on a different account and does not drain', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 401;
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx);
    const { renewSession } = await import('../unlock.js');
    renewSession.mockResolvedValueOnce({ accountId: 'someone-else' });
    const fetchSpy = vi.fn(async () => { throw new Error('must not drain'); });
    vi.stubGlobal('fetch', fetchSpy);

    await expect(reauthenticate(ctx)).rejects.toThrow(/different account/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await getSyncStatus(ctx)).toMatchObject({ authExpired: true, pendingCount: 1 });
  });

  it('reports an unnameable permanent refusal honestly, without guessing "full"', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsStatus = 400;

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // med-eas.77: the eager push is now background — await it to observe its result

    const line = await describeSyncStatus(ctx);
    expect(line).toContain('refused');
    expect(line).not.toContain('Vault is full');
  });
});

// med-eas.77 — local-first write: writeRecord's eager oplog push is now
// fire-and-forget. The write must resolve as soon as the local IndexedDB put +
// markPending complete (apiCall returns the LOCAL stamped record, never a server
// ack), while the /api/sync/ops push runs in the background — durably retried
// from 'pending', and never surfacing an unhandled rejection to the caller.
describe('writeRecord does not await the background oplog push (med-eas.77)', () => {
  let ctx;

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  it('resolves the write before the /api/sync/ops push settles', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    let releasePush;
    const pushGate = new Promise((r) => { releasePush = r; });
    const order = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        order.push('push-start');
        await pushGate; // hold the push open so a synchronous await would deadlock the test
        order.push('push-done');
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => i + 1) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const stamped = await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    order.push('write-resolved');

    // The write resolved while the push was still gated — it never awaited it.
    expect(order).not.toContain('push-done');
    expect(stamped.recordId).toBe('note-1');
    // Durable locally and still queued (the push is in flight, not lost).
    expect((await listRecords(ctx, 'note')).map((n) => n.recordId)).toContain('note-1');
    expect((await getSyncStatus(ctx)).pendingCount).toBe(1);

    // Release the gate and drain so the module-global flushChain settles (else a
    // pending flush would leak into the next test).
    releasePush();
    await flushConfirmed(ctx);
    expect((await getSyncStatus(ctx)).pendingCount).toBe(0);
  });

  it('pushes the pending row via the background flush once the network settles', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        posts++;
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => i + 1) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx); // await the background push's settle point

    expect(posts).toBeGreaterThanOrEqual(1);
    expect((await getSyncStatus(ctx)).pendingCount).toBe(0); // reached the cloud & cleared
  });

  it('keeps the pending row and never rejects to the caller when the background push fails', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    const rejections = [];
    const onRej = (e) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (String(url) === '/api/sync/ops' && init?.method === 'POST') throw new TypeError('network down');
        if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
        if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
        throw new Error(`unexpected fetch: ${url}`);
      }));

      // The write resolves normally even though its background push will fail.
      await expect(writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' }))
        .resolves.toMatchObject({ recordId: 'note-1' });
      await flushConfirmed(ctx); // let the failing flush settle
      await new Promise((r) => setTimeout(r, 0)); // flush the microtask/task queue for any stray rejection

      // Retained for retry, and no unhandled rejection escaped the fire-and-forget catch.
      expect((await getSyncStatus(ctx)).pendingCount).toBe(1);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  });

  // bd med-ejgf: hasCaughtUp gates first-run W1. Only the last page of a
  // successful pull may mark the mirror caught up. Nor is a push that a peer
  // interleaved "Synced" while its re-pull fails (bd med-w614).
  it('a failed pull plus an accepted mispredicted push is not caught up; a full pull is', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    let pullOk = false;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        // Before: a peer took seqs 1-4. After: contiguous from our cursor.
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => i + (pullOk ? 1 : 5)) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) {
        return pullOk ? new Response(JSON.stringify({ ops: [], next: false }), { status: 200 }) : new Response('', { status: 503 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await pullOnOpen(ctx);
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await flushConfirmed(ctx);
    expect((await getSyncStatus(ctx)).lastSyncedAt).toBeNull(); // accepted, but no peer can read it yet
    expect(await hasCaughtUp()).toBe(false);

    pullOk = true;
    await pullOnOpen(ctx);
    expect(await hasCaughtUp()).toBe(true);
  });

  // bd med-3p2h.1: a fresh sign-in whose medicines arrive on two pages, with a
  // recompute before the first pull and one between the pages.
  it('the home-screen widget gets no list before the last page of the first pull, then the whole one', async () => {
    const med = async (seq, recordId, name) => {
      const record = { recordId, clientTs: 1000, deleted: false, name, created_at: '2026-01-01T00:00:00Z', schedule: '{"type":"daily","times":["12:00"]}' };
      const { nonce, ct } = await encryptRecord({
        kData: ctx.kData, accountId, recordType: 'medication', recordId, seq, plaintext: new TextEncoder().encode(JSON.stringify(record)),
      });
      return { seq, record_type_tag: `medication:${recordId}`, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
    };
    const ops = [await med(1, 'med-1', 'A'), await med(2, 'med-2', 'B')];
    const schedule = vi.fn(async () => 0);
    const set = vi.fn(async () => ({ stored: true }));
    vi.stubGlobal('LocalNotifications', { isSupported: () => true, schedule });
    vi.stubGlobal('HomeWidget', { isSupported: async () => true, set });
    const recompute = async () => {
      await recomputeAndPush(ctx, { deviceOnly: true, timeZone: 'UTC' });
      await new Promise((r) => setTimeout(r, 20)); // the widget's own queue
    };
    let online = false;
    let between = null;
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (!online) throw new TypeError('offline');
      if (String(url) === '/api/sync/snapshot') return new Response(null, { status: 204 });
      if (String(url).startsWith('/api/sync/ops?since=0')) return new Response(JSON.stringify({ ops: [ops[0]], next: true }), { status: 200 });
      if (String(url).startsWith('/api/sync/ops?since=1')) {
        await recompute();
        between = { meds: (await listRecords(ctx, 'medication')).map((m) => m.name), sent: set.mock.calls.length };
        return new Response(JSON.stringify({ ops: [ops[1]], next: false }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await recompute(); // nothing pulled, the store is empty
    expect([schedule.mock.calls.length, set.mock.calls.length]).toEqual([1, 0]);
    online = true;
    await pullOnOpen(ctx);
    expect(between).toEqual({ meds: ['A'], sent: 0 });
    await recompute();
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][0].days[1].items.map((i) => i.doses.map((d) => d.name))).toEqual([['A', 'B']]);
  });

  it('an edit made while its push is in flight stays queued and is pushed next (med-w4nq)', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    let releasePush;
    const pushGate = new Promise((r) => { releasePush = r; });
    let entered;
    const pushEntered = new Promise((r) => { entered = r; });
    const pushed = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        pushed.push(ops.length);
        if (pushed.length === 1) { entered(); await pushGate; }
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => pushed.length + i) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'first' });
    await pushEntered;
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'second' }); // its flush queues behind the held one
    releasePush();
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    await vi.waitFor(async () => expect((await getSyncStatus(ctx)).pendingCount).toBe(0));
  });
});

// med-gvk.2 — a half-open connection (captive portal / hung TCP) leaves a bare
// fetch pending forever, which is what hung the boot's awaited pullOnOpen. Every
// /api/sync/* fetch now goes through timedFetch, aborting after
// SYNC_FETCH_TIMEOUT_MS (10s) and landing in the same `catch { offline = true }`
// degrade path as any network failure — so the pull resolves, pending data is
// kept, and the account is not permanently wedged (retried next open).
describe('sync fetches abort on a half-open connection (med-gvk.2)', () => {
  let ctx;

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  // Seed a durable record + its 'pending' row directly, so pullOnOpen's flush
  // leg has something to (fail to) push without going through writeRecord's own
  // background flush.
  const seedPending = async (record) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending'], 'readwrite');
        tx.objectStore('records').put(record);
        tx.objectStore('pending').put({ recordId: record.recordId, recordType: record.recordType });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Wiring guard: a bare fetch() carries no signal and can never be aborted, so
  // asserting every /api/sync/* fetch is passed an AbortSignal is what proves the
  // half-open stall is now bounded. (The 10s countdown itself is a plain
  // AbortController + setTimeout; the fired-abort behaviour is exercised below.)
  it('passes an AbortSignal into every /api/sync fetch (bare fetch could never time out)', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    await seedPending({ recordId: 'note-1', recordType: 'note', clientTs: Date.now(), text: 'hi' });

    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => i + 1) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    await pullOnOpen(ctx);

    expect(globalThis.fetch).toHaveBeenCalled();
    expect(globalThis.fetch.mock.calls.every(([, init]) => init && init.signal instanceof AbortSignal)).toBe(true);
  });

  it('degrades like offline when the timeout fires (AbortError): keeps pending, does not wedge, no unhandled rejection', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    await seedPending({ recordId: 'note-1', recordType: 'note', clientTs: Date.now(), text: 'hi' });

    // Exactly what timedFetch's AbortController produces when the 10s elapses —
    // fetch rejects with an AbortError. No fake timers / no 10s wait needed to
    // exercise the degrade path the timeout lands in.
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }));

    const rejections = [];
    const onRej = (e) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      await pullOnOpen(ctx); // resolves — a bare fetch on a half-open socket would hang here forever
      await new Promise((r) => setTimeout(r, 0)); // flush any stray microtask/rejection

      const status = await getSyncStatus(ctx);
      expect(status.offline).toBe(true);   // degraded like offline
      expect(status.pendingCount).toBe(1); // no data lost — retried next open
      expect(status.wedged).toBe(false);   // transient, not permanently wedged
      expect(rejections).toEqual([]);      // aborts caught, nothing escaped
    } finally {
      process.off('unhandledRejection', onRej);
    }
  });
});

// med-deq.2 — reconnect auto-drain: queued offline edits must sync when the
// browser comes back online (or the tab regains visibility while online)
// without waiting for the next user write or a reload. The vitest env is node,
// so window/document are stubbed with bare EventTargets — exactly the surface
// startReconnectAutoDrain touches.
describe('reconnect auto-drain (med-deq.2)', () => {
  let ctx;
  let teardown;
  let doc;
  let opsGets;

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  // med-tc1.9 — no wall-clock sleep is a synchronization point in here. The old
  // `settle()` slept 400ms hoping the 250ms debounce had fired AND pullOnOpen
  // had reached its fetch; 150ms of slack over a real timer is exactly the
  // margin a loaded runner eats (same flake class as med-tc1.8 / #716). Three
  // progress-bounded barriers replace it:
  //
  //   fireDebounce() — DRIVES the debounce with fake timers instead of
  //     out-waiting it, so "the debounce has fired" is a fact, not a guess.
  //     Only setTimeout/clearTimeout are faked: fake-indexeddb dispatches its
  //     requests on setImmediate, which must stay real for the store to run.
  //   nextOpsGet() — resolves from inside the fetch mock the moment the drain's
  //     ops GET is entered (the #716 pattern: the mock reports progress).
  //   idle() — a run of real IndexedDB round-trips, for the negative assertions
  //     ("no second drain started"). Each round yields to the macrotask queue
  //     the store's requests run on, so anything that *could* have progressed
  //     has. The round count is a unit of WORK, not of time: a pullOnOpen needs
  //     ~12-14 round-trips to reach its ops GET (measured by mutation — 10
  //     rounds let an uncoalesced drain survive, 15 killed it), and that number
  //     is a property of the code path, not of how loaded the machine is. 60 is
  //     ~4x margin that a slow runner cannot erode, which is exactly what the
  //     400ms-over-a-250ms-debounce sleep could not promise.
  const fireDebounce = () => vi.advanceTimersByTimeAsync(250);

  let notifyOpsGet = () => {};
  const nextOpsGet = () => new Promise((r) => { notifyOpsGet = r; });
  const countOpsGet = () => { opsGets++; notifyOpsGet(); };

  const idbRoundTrip = async () => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const req = db.transaction('pending', 'readonly').objectStore('pending').getAll();
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  const idle = async (rounds = 60) => { for (let i = 0; i < rounds; i++) await idbRoundTrip(); };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    opsGets = 0;
    notifyOpsGet = () => {};
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    vi.stubGlobal('window', new EventTarget());
    doc = new EventTarget();
    doc.visibilityState = 'visible';
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });

  afterEach(async () => {
    teardown?.();
    teardown = null;
    // `await nextOpsGet()` proves a drain *entered* its fetch, not that it
    // finished — pullOnOpen still has flushPending + maybeSnapshot to go. A
    // drain left running past afterEach is module-global state: the next test's
    // startReconnectAutoDrain would coalesce into the stale `drainInFlight` and
    // never fire its own ops GET, and the leaked run would hit unstubbed
    // globals. reauthenticate() is the one exported barrier that provably waits
    // the slot empty (`while (drainInFlight) await drainInFlight`) and leaves it
    // empty; teardown() above already cleared any queued rerun, so nothing can
    // re-fill it. (Tests that drive requestDrain without startReconnectAutoDrain
    // never queue a rerun past their own assertions.)
    await reauthenticate(ctx).catch(() => {});
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('an online event triggers a drain with no user write', async () => {
    teardown = startReconnectAutoDrain(ctx);
    expect(opsGets).toBe(0); // starting the listeners alone must not drain
    const entered = nextOpsGet();
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await entered;
    expect(opsGets).toBeGreaterThan(0); // pullTail's ops GET fired — no writeRecord involved
  });

  // bd med-ejgf: cloud-boot re-asks first run from onSettled; a boot 401
  // recovered by Re-authenticate must reach it with no further wake.
  // It reports tail too, so notification presses held by the expiry replay
  // (bd med-inf4.5, cloud-boot retryHeldPresses).
  it('a reauthenticate drain runs the onSettled hook too', async () => {
    const settled = [];
    teardown = startReconnectAutoDrain(ctx, { onSettled: (info) => { settled.push(info); } });
    await reauthenticate(ctx);
    expect(settled).toEqual([{ resumed: false, arrived: false, tail: true }]);
    expect(await hasCaughtUp()).toBe(true);
  });

  // bd med-inf4.11: a peer change the re-auth pull applies reports arrived,
  // so cloud-boot reschedules the phone's notifications from it.
  it('a reauthenticate drain that applies a peer change reports arrived', async () => {
    const pref = { recordId: 'reminderrepeatpref', clientTs: 5000, deleted: false, med: 'off' };
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType: 'reminderrepeatpref', recordId: 'reminderrepeatpref', seq: 1,
      plaintext: new TextEncoder().encode(JSON.stringify(pref)),
    });
    const op = { seq: 1, record_type_tag: 'reminderrepeatpref:reminderrepeatpref', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
    // The ops GET as the server answers it (internal/cloudserver sync ops page): one peer op, last page.
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        return new Response(JSON.stringify({ ops: opsGets === 1 ? [op] : [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const settled = [];
    teardown = startReconnectAutoDrain(ctx, { onSettled: (info) => { settled.push(info); } });
    await reauthenticate(ctx);
    expect(settled).toEqual([{ resumed: false, arrived: true, tail: true }]);
    expect((await listRecords('reminderrepeatpref'))[0].med).toBe('off');
  });

  it('a visibility regain while online triggers the same drain', async () => {
    teardown = startReconnectAutoDrain(ctx);
    const entered = nextOpsGet();
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce();
    await entered;
    expect(opsGets).toBeGreaterThan(0);
  });

  it('rapid online events coalesce into a single in-flight drain, then one follow-up run', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        await gate; // hold the first drain in flight
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    teardown = startReconnectAutoDrain(ctx);
    const first = nextOpsGet();
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await first; // first drain is now in flight, blocked on the gate
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    await fireDebounce(); // the re-trigger's debounce fires while the drain holds the slot
    await idle(); // …and nothing it could have started gets to start
    expect(opsGets).toBe(1); // the in-flight guard coalesced the re-triggers
    const followUp = nextOpsGet();
    release();
    await followUp; // the mid-drain events must not be swallowed: the in-flight
    // run may have already missed the reconnect they signalled (e.g. it was
    // stuck on a dying fetch), so exactly one follow-up drain runs after it.
    expect(opsGets).toBe(2);
    await idle(); // `rerun` is a single boolean — the follow-up must not chain another
    expect(opsGets).toBe(2);
  });

  // bd med-vjxz.1: the shell diag log reports the pull a return to the front
  // started. A drain already in flight then settles { resumed: false }; the
  // rerun it queued is the return's pull and settles { resumed: true }.
  it('onSettled marks the return\'s own drain, not the one in flight at the return', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        if (opsGets === 1) await gate; // hold the first drain in flight
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const settled = [];
    teardown = startReconnectAutoDrain(ctx, { onSettled: (info) => settled.push(info) });
    const first = nextOpsGet();
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await first; // an online drain is in flight
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce(); // the return coalesces into a queued rerun
    const rerun = nextOpsGet();
    release();
    await rerun;
    await vi.waitFor(() => expect(settled).toHaveLength(2));
    expect(settled.map((s) => s.resumed)).toEqual([false, true]);

    // A return with no drain in flight: its own drain is marked.
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce();
    await vi.waitFor(() => expect(settled).toHaveLength(3));
    expect(settled[2]).toEqual({ resumed: true, arrived: false, failed: null, tail: true });
  });

  // Two returns overlapping (return, Home, return while the first pull runs):
  // each pull reports its own outcome, and a rejected pull its error class
  // (never its message), even when the sync status reads normal.
  it('each return\'s drain reports its own arrived / failure class', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        if (opsGets === 1) { await gate; return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 }); }
        return new Response('not json: weight 80 kg', { status: 200 }); // the second pull rejects after a 200
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const settled = [];
    teardown = startReconnectAutoDrain(ctx, { onSettled: (info) => settled.push(info) });
    const first = nextOpsGet();
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce();
    await first; // the first return's pull is in flight
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce(); // the second return queues its own rerun
    release();
    await vi.waitFor(() => expect(settled).toHaveLength(2));
    expect(settled[0]).toEqual({ resumed: true, arrived: false, failed: null, tail: true });
    expect(settled[1].resumed).toBe(true);
    expect(settled[1].failed).toMatch(/^\w+$/);
    expect(settled[1].tail).toBe(false); // the rejected pull never reached the tail
    expect(JSON.stringify(settled)).not.toMatch(/weight|kg|json/i);
  });

  // A pull rejecting with a non-Error (null, a string) must not throw out of
  // the drain's catch: the promise resolves and the failure class is 'Error'.
  it.each([null, 'boom'])('a pull rejecting with %j settles as failed Error', async (reason) => {
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => { throw reason; }, text: async () => { throw reason; } };
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const settled = [];
    teardown = startReconnectAutoDrain(ctx, { onSettled: (info) => settled.push(info) });
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce();
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(settled[0].failed).toBe('Error');
    await expect(requestDrain(ctx)).resolves.toBeUndefined();
  });

  // The status class is this drain's: taken before its queued rerun can clear
  // (or set) the shared offline flag.
  it('a return\'s pull that went offline reports offline even when the next return\'s pull succeeds', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        if (opsGets === 1) { await gate; throw new TypeError('Failed to fetch'); }
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const settled = [];
    teardown = startReconnectAutoDrain(ctx, { onSettled: (info) => settled.push(info) });
    const first = nextOpsGet();
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce();
    await first;
    document.dispatchEvent(new Event('visibilitychange'));
    await fireDebounce();
    release();
    await vi.waitFor(() => expect(settled).toHaveLength(2));
    expect(settled.map((s) => s.failed)).toEqual(['offline', null]);
  });

  it('reauthenticate serializes with an in-flight auto-drain instead of overlapping it', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        await gate; // hold the auto-drain in flight
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    teardown = startReconnectAutoDrain(ctx);
    const first = nextOpsGet();
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await first; // auto-drain in flight, blocked on the gate

    // Two concurrent pullOnOpen runs would double-flush the same pending set;
    // reauthenticate must wait for the in-flight drain before draining itself.
    const reauth = reauthenticate(ctx);
    await idle(); // an unserialized reauth reaches its own ops GET well inside this
    expect(opsGets).toBe(1); // reauthenticate's drain has not started yet
    release();
    await reauth;
    expect(opsGets).toBe(2); // it ran after the auto-drain finished
  });

  it('an online event during a reauthenticate-owned drain still gets its follow-up run', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        await gate; // hold the reauth-owned drain in flight
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    teardown = startReconnectAutoDrain(ctx);
    const first = nextOpsGet();
    const reauth = reauthenticate(ctx); // owns the drain slot, blocked on the gate
    await first;
    expect(opsGets).toBe(1);

    window.dispatchEvent(new Event('online'));
    await fireDebounce(); // debounce fired mid-reauth-drain: coalesced, not dropped
    await idle();
    expect(opsGets).toBe(1);
    const followUp = nextOpsGet();
    release();
    await reauth;
    await followUp; // the queued follow-up must run after the reauth drain settles
    expect(opsGets).toBe(2);
  });

  it('a concurrent flush entry point serializes behind an in-flight flush instead of double-posting', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let postsInFlight = 0;
    let maxPostsInFlight = 0;
    let opsPosted = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') {
        postsInFlight++;
        maxPostsInFlight = Math.max(maxPostsInFlight, postsInFlight);
        const { ops } = JSON.parse(init.body);
        opsPosted += ops.length;
        await gate; // hold the first flush mid-POST
        postsInFlight--;
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => i + 1) }), { status: 200 });
      }
      if (String(url).startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    // writeRecord's inline flush blocks mid-POST on the gate…
    const write = writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hello' });
    await vi.waitFor(() => expect(postsInFlight).toBe(1));
    // …while the inbox ack barrier enters flushPending through its own door.
    // Unserialized, it would re-read the same 'pending' set and re-POST note-1
    // under the same predicted seq — a guaranteed mis-predict.
    const confirmed = flushConfirmed(ctx);
    await idle(); // an unserialized flushConfirmed re-reads 'pending' and re-POSTs inside this
    release();
    await write;
    await expect(confirmed).resolves.toBe(true);
    expect(maxPostsInFlight).toBe(1); // never two flushes in flight at once
    expect(opsPosted).toBe(1); // note-1 posted exactly once
  });

  it('a drain that settles auth-expired invokes onAuthExpired (mid-session expiry surface)', async () => {
    // The boot-time banner check runs exactly once; a session expiring under a
    // long-lived tab is only ever detected by these event-driven drains, so
    // the drain must hand the state to the caller instead of queueing silently.
    let surfaced = 0;
    let sessionValid = false;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        if (!sessionValid) return new Response('unauthorized', { status: 401 });
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    // The callback itself is the settle point — it runs in the drain's .finally,
    // after a full pullOnOpen tail (pullTail + flushPending + maybeSnapshot).
    let notifyExpiry = () => {};
    const expired = new Promise((r) => { notifyExpiry = r; });
    teardown = startReconnectAutoDrain(ctx, { onAuthExpired: () => { surfaced++; notifyExpiry(); } });
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await expired;
    expect(opsGets).toBe(1);
    expect(surfaced).toBe(1); // the 401 drain surfaced the expiry

    // Session restored (e.g. re-auth completed): a successful drain must not
    // re-fire the callback (this also clears the module auth-expired state).
    sessionValid = true;
    const second = nextOpsGet();
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await second;
    // Proving a NEGATIVE needs the drain's .finally to have run. Re-trigger
    // mid-drain: the event coalesces into `rerun`, and the follow-up drain is
    // launched from onDrainSettled() — the same .finally, one line above the
    // onAuthExpired check. Its ops GET is therefore proof the check ran.
    const followUp = nextOpsGet();
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await followUp;
    expect(surfaced).toBe(1);
  });

  it('SSE sync-ready wakes (requestDrain) pull at once, share the slot, and coalesce mid-drain (bd med-eas.9)', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        await gate; // hold the first wake's drain in flight
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    teardown = startReconnectAutoDrain(ctx);
    const first = nextOpsGet();
    requestDrain(ctx); // a wake: no debounce, the pull starts now
    await first;
    expect(opsGets).toBe(1);

    // A burst of wakes plus an online event while the drain is in flight:
    // all share the one slot and fold into a single follow-up run.
    requestDrain(ctx);
    requestDrain(ctx);
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await idle();
    expect(opsGets).toBe(1);
    const followUp = nextOpsGet();
    release();
    await followUp; // the peer write that woke us mid-drain is not swallowed
    expect(opsGets).toBe(2);
    await idle();
    expect(opsGets).toBe(2); // exactly one follow-up
  });

  it('requestFreshDrain (pull to refresh) resolves only after a GET that started after it, sharing the slot (bd med-y7b4.6)', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let held = true;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        countOpsGet();
        if (held) { held = false; await gate; } // hold the drain already running
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    const first = nextOpsGet();
    requestDrain(ctx); // a visibility / SSE drain, its GET already sent
    await first;
    let done = false;
    const fresh = requestFreshDrain(ctx).then(() => { done = true; });
    await idle();
    expect(done).toBe(false);
    expect(opsGets).toBe(1); // still one drain at a time
    release();
    await fresh;
    expect(opsGets).toBe(2); // the pull the refresh asked for ran before it resolved
    await idle();
    expect(opsGets).toBe(2); // and no extra one after
  });

  // The notification-press drain's gate (bd med-inf4.5): write only after a
  // pull that reached the tail.
  it('requestFreshDrain resolves true when its pull reached the tail, false offline', async () => {
    let online = true;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!online) throw new TypeError('offline');
      if (String(url).startsWith('/api/sync/ops') && (!init || init.method !== 'POST')) {
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    expect(await requestFreshDrain(ctx)).toBe(true);
    online = false;
    expect(await requestFreshDrain(ctx)).toBe(false);
  });

  it('a post-teardown online event no longer drains', async () => {
    teardown = startReconnectAutoDrain(ctx);
    teardown();
    teardown = null;
    window.dispatchEvent(new Event('online'));
    await fireDebounce();
    await idle();
    expect(opsGets).toBe(0);
  });
});

// bd med-d5t.6 — convergence is last-writer-wins on clientTs, and clientTs was
// the writing device's raw Date.now(). No server timestamp, no Lamport counter,
// no monotonic guard.
//
// The failure needs no exotic assumptions: a friend's phone clock runs 10
// minutes fast. They edit a medication dose on the phone. Ten minutes later, on
// a correctly-clocked laptop, they fix a typo in the same record — and that edit
// carries an EARLIER clientTs, so applyIncoming drops it. The wrong dose
// persists, silently.
describe('clock skew must not silently drop the newer edit (med-d5t.6)', () => {
  let ctx;
  let serverDate;

  const readMetaKey = async (key) => {
    const db = await openDb();
    try {
      const tx = db.transaction('sync_meta', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('sync_meta').get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  // A record already in the local mirror, as a pull from the fast phone left it.
  const seedRecord = async (record) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put(record);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const getRecordRaw = async (recordId) => {
    const db = await openDb();
    try {
      const tx = db.transaction('records', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('records').get(recordId);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    serverDate = null;

    let posted = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const headers = new Headers();
      if (serverDate) headers.set('Date', serverDate);
      const method = (init && init.method) || 'GET';
      if (String(url).startsWith('/api/sync/ops') && method !== 'POST') {
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200, headers });
      }
      if (String(url) === '/api/sync/ops') {
        posted++;
        return new Response(JSON.stringify({ assigned: [posted] }), { status: 200, headers });
      }
      if (String(url) === '/api/sync/snapshot') return new Response('{}', { status: 200, headers });
      throw new Error(`unexpected fetch: ${url}`);
    }));
  });

  it('a fresh edit outranks the record it overwrites, even from a slow clock', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    // The fast phone's write, already merged into this laptop's mirror.
    const phoneTs = Date.now() + 10 * 60 * 1000;
    await seedRecord({ recordId: 'med-1', recordType: 'medication', clientTs: phoneTs, deleted: false, dose: 'WRONG' });

    // The laptop, whose clock is correct, fixes the typo. Its raw Date.now() is
    // ten minutes BEHIND the value the phone stamped.
    await writeRecord(ctx, 'medication', { recordId: 'med-1', clientTs: Date.now(), deleted: false, dose: 'RIGHT' });

    const stored = await getRecordRaw('med-1');
    expect(stored.dose).toBe('RIGHT');
    // And it must beat the phone's stamp, or the next pull would resurrect it.
    expect(stored.clientTs).toBeGreaterThan(phoneTs);
  });

  it('the corrected write survives a pull of the older record it replaced', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    const phoneTs = Date.now() + 10 * 60 * 1000;
    await seedRecord({ recordId: 'med-1', recordType: 'medication', clientTs: phoneTs, deleted: false, dose: 'WRONG' });

    const written = await writeRecord(ctx, 'medication', { recordId: 'med-1', clientTs: Date.now(), deleted: false, dose: 'RIGHT' });

    // Simulate the phone's op arriving again on a later pull: LWW must keep ours.
    expect(written.clientTs).toBeGreaterThan(phoneTs);
    expect(await listRecords(ctx, 'medication')).toEqual([expect.objectContaining({ dose: 'RIGHT' })]);
  });

  it('leaves a first write of a brand-new record alone when the clock is right', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    const t = Date.now();

    const written = await writeRecord(ctx, 'note', { recordId: 'note-1', clientTs: t, deleted: false, text: 'hi' });

    expect(written.clientTs).toBe(t);
  });

  it("learns the server's clock from the Date header and corrects new writes", async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    // Server says it is 10 minutes earlier than this device believes.
    const skewMs = 10 * 60 * 1000;
    serverDate = new Date(Date.now() - skewMs).toUTCString();

    await pullOnOpen(ctx);

    const learned = await readMetaKey('clockSkewMs');
    expect(learned).toBeGreaterThan(skewMs - 5000);
    expect(learned).toBeLessThan(skewMs + 5000);

    // A new record on this fast device is stamped on the SERVER's scale, so a
    // correctly-clocked peer's later edit still reads as later.
    const before = Date.now();
    const written = await writeRecord(ctx, 'note', { recordId: 'note-1', clientTs: Date.now(), deleted: false, text: 'hi' });
    expect(written.clientTs).toBeLessThan(before - skewMs + 5000);
  });

  it('tells the user their clock is wrong instead of losing edits quietly', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    serverDate = new Date(Date.now() - 10 * 60 * 1000).toUTCString();

    await pullOnOpen(ctx);

    const line = await describeSyncStatus(ctx);
    expect(line).toMatch(/clock is 10 min fast/);
    expect(line).toMatch(/losing edits/);
  });

  it('reports a slow clock as slow', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    serverDate = new Date(Date.now() + 10 * 60 * 1000).toUTCString();

    await pullOnOpen(ctx);

    expect(await describeSyncStatus(ctx)).toMatch(/clock is 10 min slow/);
  });

  it('says nothing about ordinary sub-threshold drift', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    serverDate = new Date(Date.now() - 3000).toUTCString(); // 3 seconds

    await pullOnOpen(ctx);

    expect(await describeSyncStatus(ctx)).not.toMatch(/clock/);
  });

  it('survives a response with no usable Date header', async () => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0 });
    serverDate = 'not a date';

    await pullOnOpen(ctx);

    expect(await readMetaKey('clockSkewMs')).toBeNull();
    expect(await describeSyncStatus(ctx)).not.toMatch(/clock/);
  });

  // bd med-zhrx: a device that sleeps between the server's answer and its
  // handling would count the sleep as a fast clock; one whose clock is set back
  // meanwhile took less than no time.
  const HOUR = 60 * 60 * 1000;
  const pull = () => pullOnOpen(ctx);
  const flush = () => writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hi' }).then(() => flushConfirmed(ctx));
  it.each([
    ['pull', 'jumped 9 h ahead', '?since=', pull, 9 * HOUR],
    ['flush', 'jumped 9 h ahead', '/api/sync/ops', flush, 9 * HOUR],
    ['pull', 'was set back', '?since=', pull, -HOUR],
  ])('a %s during which the clock %s measures nothing and keeps the last offset', async (_name, _how, part, run, jump) => {
    await seedMeta({ localLastSeq: 0, lastSnapshotSeq: 0, clockSkewMs: 90_000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const answer = globalThis.fetch;
      let slept = 0;
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        serverDate = new Date(Date.now() - 90_000).toUTCString();
        const res = await answer(url, init);
        if (!slept && String(url).includes(part)) {
          slept++;
          vi.setSystemTime(Date.now() + jump);
        }
        return res;
      }));

      await run();

      expect(slept).toBe(1);
      expect(Math.abs(await readMetaKey('clockSkewMs') - 90_000)).toBeLessThan(5000);
      expect(await describeSyncStatus(ctx)).not.toMatch(/clock/);
    } finally {
      vi.useRealTimers();
    }
  });

  // bd med-zhrx: the upload on a return to the front may run before that
  // return's pull, on the offset measured before the clock was corrected.
  describe('a sync that finds another offset uploads the reminders once more', () => {
    const NOON = Date.UTC(2026, 0, 14, 12, 0);
    let puts;
    let teardown;
    // The wiring of cloud-boot.js: startReconnectAutoDrain's onSkewChange
    // schedules the debounced full recompute.
    const drainAt = async (skewMs) => {
      serverDate = new Date(Date.now() - skewMs).toUTCString();
      await requestDrain(ctx);
      await vi.advanceTimersByTimeAsync(2500);
      // Real store round-trips: past anything a second upload would need.
      for (let i = 0; i < 120; i++) await readMetaKey('clockSkewMs');
    };

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOON });
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', new EventTarget());
      vi.stubGlobal('navigator', { onLine: true });
      const sync = globalThis.fetch;
      puts = [];
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url !== '/api/push/schedule') return sync(url, init);
        puts.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }));
      await seedRecord({ recordType: 'medication', recordId: 2, clientTs: 1, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["12:02"]}', created_at: '2025-06-01T00:00:00Z' });
      await seedRecord({ recordType: 'reminderdeliverypref', recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery: 'telegram', verbosity: 'detailed' });
      teardown = startReconnectAutoDrain(ctx, { onSkewChange: () => scheduleReminderRecompute(ctx, { timeZone: 'UTC' }) });
    });
    afterEach(() => {
      teardown();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('a slow clock was corrected: exactly one more, with the dose two minutes ahead', async () => {
      await seedMeta({ localLastSeq: 4, lastSnapshotSeq: 0, clockSkewMs: -300_000 });
      const dose = NOON / 1000 + 120;
      await recomputeAndPush(ctx, { timeZone: 'UTC' });
      expect(puts[0].entries.map((e) => e.fire_at_unix)).not.toContain(dose);

      await drainAt(0);
      await vi.waitFor(() => expect(puts).toHaveLength(2));
      expect(puts[1].entries.map((e) => e.fire_at_unix)).toContain(dose);

      await drainAt(0);
      expect(puts).toHaveLength(2);
    });

    it.each([[0, 2_000], [0, 9_000], [-300_000, -302_000]])('from %i to %i ms: none', async (from, to) => {
      await seedMeta({ localLastSeq: 4, lastSnapshotSeq: 0, clockSkewMs: from });
      await drainAt(to);
      expect(puts).toEqual([]);
    });
  });
});

// med-0ol.2/.3/.5 — a bulk import (a Mi-Band .nxk drains hundreds of day-batch
// records) queues far more 'pending' than one POST may carry. flushPending must
// drain it in ≤500-op chunks, not one giant body the server 400s and blind
// retries can never clear; a transient failure must retry without losing a
// record; a permanent 4xx must surface once, not storm.
describe('flushPending drains a bulk backlog in bounded batches (med-0ol.2/.3/.5)', () => {
  let ctx;

  const seedPending = async (records, meta = { localLastSeq: 0 }) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending', 'sync_meta'], 'readwrite');
        const rs = tx.objectStore('records');
        const ps = tx.objectStore('pending');
        for (const r of records) {
          rs.put(r);
          ps.put({ recordId: r.recordId, recordType: r.recordType });
        }
        const ms = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) ms.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const readPendingCount = async () => {
    const db = await openDb();
    try {
      const tx = db.transaction('pending', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('pending').getAll();
        req.onsuccess = () => resolve((req.result || []).length);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  const makeRecords = (n, type = 'hrsample') => Array.from({ length: n }, (_, i) => ({
    recordId: `${type}-${i}`, recordType: type, clientTs: i + 1, deleted: false, samples: [{ date_time: '2026-01-01T00:00:00Z', value: i }],
  }));

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  it('posts a 1200-record backlog in three ≤500-op batches, never one giant body', async () => {
    await seedPending(makeRecords(1200));
    const batches = [];
    let assignNext = 1;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        batches.push(ops.length);
        const assigned = ops.map(() => assignNext++);
        return new Response(JSON.stringify({ assigned }), { status: 200 });
      }
      if (u === '/api/sync/snapshot' && init?.method === 'POST') return new Response('{}', { status: 200 });
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot') return new Response(null, { status: 204 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    const ok = await flushConfirmed(ctx);

    expect(ok).toBe(true);
    expect(batches.length).toBe(3);
    expect(Math.max(...batches)).toBeLessThanOrEqual(500);
    expect(batches.reduce((a, b) => a + b, 0)).toBe(1200);
    expect(await readPendingCount()).toBe(0);
  });

  it('a transient 5xx leaves the backlog pending; a later flush lands every record (retry, no loss)', async () => {
    await seedPending(makeRecords(600));
    let failNext = true;
    const posted = [];
    let assignNext = 1;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        if (failNext) { failNext = false; return new Response('busy', { status: 503 }); }
        const { ops } = JSON.parse(init.body);
        posted.push(...ops.map((o) => o.record_type_tag));
        const assigned = ops.map(() => assignNext++);
        return new Response(JSON.stringify({ assigned }), { status: 200 });
      }
      if (u === '/api/sync/snapshot' && init?.method === 'POST') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    const first = await flushConfirmed(ctx);
    expect(first).toBe(false); // transient — reported not-confirmed, nothing acked
    expect(await readPendingCount()).toBe(600); // no record dropped

    const second = await flushConfirmed(ctx);
    expect(second).toBe(true);
    expect(await readPendingCount()).toBe(0);
    expect(new Set(posted).size).toBe(600); // every record landed exactly once
  });

  it('a permanent 400 does exactly one POST, surfaces the error, and keeps the records (no retry storm)', async () => {
    await seedPending(makeRecords(700));
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        posts++;
        return new Response('batch size out of range', { status: 400 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    const ok = await flushConfirmed(ctx);

    expect(ok).toBe(false);
    expect(posts).toBe(1); // a 4xx is not blindly retried in a tight loop
    expect(await readPendingCount()).toBe(700); // nothing lost
    const status = await getSyncStatus(ctx);
    expect(status.writeError).toMatchObject({ status: 400 });
  });
});

// med-0ol.7 — #613 stopped the *tight loop* on a permanent 4xx but the doomed
// batch still re-POSTed once per open, forever, and a bloated oplog re-downloaded
// every open. A failed bulk import could brick a real account with no recovery.
// The self-heal is a write-error retry budget (pause after N permanent-error
// opens) plus resetLocalSync (rebuild this device cheaply from the server snapshot).
describe('write-error retry budget wedges a doomed batch, resetLocalSync un-wedges it (med-0ol.7)', () => {
  const WRITE_ERROR_BUDGET = 3;
  let ctx;

  const seedPending = async (records, meta = { localLastSeq: 0 }) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending', 'sync_meta'], 'readwrite');
        const rs = tx.objectStore('records');
        const ps = tx.objectStore('pending');
        for (const r of records) {
          rs.put(r);
          ps.put({ recordId: r.recordId, recordType: r.recordType });
        }
        const ms = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) ms.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  it('pauses syncing after the budget is spent and stops re-posting the doomed batch', async () => {
    await seedPending([{ recordId: 'note-1', recordType: 'note', clientTs: 1, deleted: false, text: 'x' }]);
    let opsPosts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        opsPosts++;
        return new Response('account storage quota exceeded', { status: 413 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    // Each permanent-error flush spends one of the budget; the batch stays pending.
    for (let i = 0; i < WRITE_ERROR_BUDGET; i++) {
      expect(await flushConfirmed(ctx)).toBe(false);
    }
    expect(opsPosts).toBe(WRITE_ERROR_BUDGET);

    // Budget spent → syncing is wedged and the way out is named (never a
    // reset: that would delete what is only here).
    expect((await getSyncStatus(ctx)).wedged).toBe(true);
    expect(await describeSyncStatus(ctx)).toContain('Sync has stopped — open Backup & import in the app');

    // A subsequent open no longer re-POSTs the un-acceptable batch (nothing lost —
    // the record is still queued in 'pending').
    expect(await flushConfirmed(ctx)).toBe(false);
    expect(opsPosts).toBe(WRITE_ERROR_BUDGET); // no further POST
    expect((await getSyncStatus(ctx)).pendingCount).toBe(1);
  });

  it('a transient 5xx never spends the budget, so a flaky network cannot wedge the device', async () => {
    await seedPending([{ recordId: 'note-1', recordType: 'note', clientTs: 1, deleted: false, text: 'x' }]);
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') return new Response('busy', { status: 503 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    for (let i = 0; i < WRITE_ERROR_BUDGET + 2; i++) await flushConfirmed(ctx);

    expect((await getSyncStatus(ctx)).wedged).toBe(false);
  });

  it('resetLocalSync clears local pending + records and rebuilds this device from the server snapshot', async () => {
    // A wedged device with an unsynced pending write and a stale local record.
    await seedPending(
      [{ recordId: 'note-stale', recordType: 'note', clientTs: 1, deleted: false, text: 'unsynced' }],
      { localLastSeq: 7, syncWedged: true, writeError: { status: 413, at: 1 }, writeErrorStreak: 3 },
    );

    // The server's compacted snapshot holds a different, canonical record set.
    const kData = ctx.kData;
    const snapshotSeq = 42;
    const snapRecords = [{ recordId: 'bp-1', recordType: 'bp', clientTs: 10, deleted: false, systolic: 120 }];
    const snapPlain = new TextEncoder().encode(JSON.stringify(snapRecords));
    const { nonce, ct } = await encryptSnapshot({ kData, accountId, snapshotSeq, plaintext: snapPlain });
    const snapshotBody = JSON.stringify({ snapshot_seq: snapshotSeq, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });

    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(snapshotBody, { status: 200 });
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot' && init?.method === 'POST') return new Response('{}', { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    // The warm-unlock cache (v2 leaf keys, med-5h1t.4) lives in 'device' and
    // must survive the reset, or the device locks itself out.
    const deviceStore = async (fn) => {
      const db = await openDb();
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction('device', 'readwrite');
          const req = fn(tx.objectStore('device'));
          tx.oncomplete = () => resolve(req.result);
          tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    };
    await deviceStore((s) => s.put({ v: 2, accountId, kData: ctx.kData, kMac: ctx.kMac }, 'ldk2'));

    await resetLocalSync(ctx);

    const ldk = await deviceStore((s) => s.get('ldk2'));
    expect(ldk.v).toBe(2);
    expect(ldk.kData.algorithm.name).toBe('AES-GCM');

    const status = await getSyncStatus(ctx);
    expect(status.wedged).toBe(false); // sync_meta was wiped — the wedge is cleared
    expect(status.writeError).toBeNull();
    expect(status.pendingCount).toBe(0); // the unsynced local write was discarded by design
    // The local mirror now matches the server snapshot, not the pre-reset state.
    expect((await listRecords(ctx, 'note')).map((r) => r.recordId)).toEqual([]);
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-1']);
  });
});

// med-wi09.5 — the server's writer gate answers 426 to a too-old build. That is
// "reload", not "reset": pushes pause, pulls continue, the queue is kept (and
// exports), nothing spends the write-error budget, and the reloaded build
// re-posts the queued write unchanged.
describe('a 426 from the writer gate asks for a reload, never wedges (med-wi09.5)', () => {
  let ctx;

  const seed = async ({ records = [], meta = { localLastSeq: 0 } } = {}) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending', 'sync_meta'], 'readwrite');
        for (const r of records) {
          tx.objectStore('records').put(r);
          tx.objectStore('pending').put({ recordId: r.recordId, recordType: r.recordType });
        }
        for (const [k, v] of Object.entries(meta)) tx.objectStore('sync_meta').put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const queued = { recordId: 'note-q', recordType: 'note', clientTs: 5, deleted: false, text: 'queued offline' };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pauses pushes, keeps pulling, keeps + exports the queue, shows the reload hint; the reload re-posts it unchanged', async () => {
    await seed({ records: [queued] });
    let opsPosts = 0;
    let opsGets = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        opsPosts++;
        return new Response('update required', { status: 426 });
      }
      if (u.startsWith('/api/sync/ops?')) {
        opsGets++;
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    // More opens than the write-error budget: a 426 must never wedge.
    for (let i = 0; i < 5; i++) await pullOnOpen(ctx);

    expect(opsPosts).toBe(1); // paused after the first refusal this page load
    expect(opsGets).toBe(5); // pulls keep running
    const status = await getSyncStatus(ctx);
    expect(status.updateRequired).toBe(true);
    expect(status.wedged).toBe(false);
    expect(status.writeError).toBeNull();
    expect(status.offline).toBe(false);
    expect(status.pendingCount).toBe(1);
    const line = await describeSyncStatus(ctx);
    expect(line).toContain('Update required — reload to keep syncing');
    expect(line).not.toMatch(/Sync has stopped/);
    // Settings → Export reads the raw store, which still holds the queued row.
    expect((await readAllRawRecords(ctx)).map((r) => r.recordId)).toContain('note-q');

    // Reload: a fresh module (the new build) re-posts the queue as-is.
    vi.resetModules();
    const reloaded = await import('../sync.js');
    let posted = null;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        posted = JSON.parse(init.body).ops;
        return new Response(JSON.stringify({ assigned: [1] }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    await reloaded.pullOnOpen(ctx);
    expect(posted).toHaveLength(1);
    expect(posted[0].record_type_tag).toBe('note:note-q');
    const plain = await decryptRecord({
      kData: ctx.kData, accountId, recordType: 'note', recordId: 'note-q', seq: 1,
      nonce: fromBase64(posted[0].nonce), ct: fromBase64(posted[0].ct),
    });
    const { recordType: _t, ...wire } = queued;
    expect(JSON.parse(new TextDecoder().decode(plain))).toEqual(wire);
    const after = await reloaded.getSyncStatus(ctx);
    expect(after.pendingCount).toBe(0);
    expect(after.updateRequired).toBe(false);
  });

  // MED-3 (bd med-wi09.12, Archie 4126): an eb4b97ea tab queued a stock adjust
  // and a TAKEN, got three 426s and wrote syncWedged + writeError 426 into the
  // shared sync_meta. A v2 tab opening next to it must not inherit that wedge:
  // it flushes the same queue under X-Ledger: 2, the server takes both ops, the
  // stock moves once — and the reset hint, which would discard the queue both
  // tabs share, is never shown.
  const oldTabQueue = [
    { recordId: 7, recordType: 'medication', clientTs: 9, deleted: false, name: 'Metformin', inventory_count: 29 },
    { recordId: 'intake-7-1767225600', recordType: 'intake', clientTs: 9, deleted: false, medication_id: 7, scheduled_at: '2026-01-01T00:00:00.000Z', status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', snoozed_until: null, source: 'schedule' },
  ];
  const wedgedByOldTab = { localLastSeq: 0, syncWedged: true, writeError: { status: 426, at: 1 }, writeErrorStreak: 3 };

  it('a v2 tab clears an old tab\'s 426 wedge and flushes its queue under X-Ledger: 2', async () => {
    await seed({ records: oldTabQueue, meta: wedgedByOldTab });
    expect((await describeSyncStatus(ctx))).not.toMatch(/reset local sync|refused/i);
    let posted = null;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        expect(init.headers['X-Ledger']).toBe('2');
        posted = JSON.parse(init.body).ops;
        return new Response(JSON.stringify({ assigned: posted.map((_, i) => i + 1) }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot') return new Response(null, { status: 204 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    await pullOnOpen(ctx);

    expect(posted.map((o) => o.record_type_tag)).toEqual(['medication:7', 'intake:intake-7-1767225600']);
    const stock = JSON.parse(new TextDecoder().decode(await decryptRecord({
      kData: ctx.kData, accountId, recordType: 'medication', recordId: '7', seq: 1,
      nonce: fromBase64(posted[0].nonce), ct: fromBase64(posted[0].ct),
    })));
    expect(stock.inventory_count).toBe(29); // one decrement, posted once
    const status = await getSyncStatus(ctx);
    expect(status).toMatchObject({ pendingCount: 0, wedged: false, writeError: null, updateRequired: false });
    const records = await readAllRawRecords(ctx);
    expect(records.find((r) => r.recordId === 'intake-7-1767225600').status).toBe('TAKEN');
    expect(records.find((r) => r.recordId === 7).inventory_count).toBe(29);
    expect(await describeSyncStatus(ctx)).not.toMatch(/Sync has stopped/);
  });

  it('if the v2 flush of an old tab\'s queue is still refused, it says Update required, never reset', async () => {
    await seed({ records: oldTabQueue, meta: wedgedByOldTab });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') return new Response('', { status: 426 });
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot') return new Response(null, { status: 204 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    await pullOnOpen(ctx);
    const line = await describeSyncStatus(ctx);
    expect(line).toContain('Update required — reload to keep syncing');
    expect(line).not.toMatch(/Sync has stopped/);
    expect((await getSyncStatus(ctx)).pendingCount).toBe(2);
  });

  // Round 5: the old tab's syncWedged: true is still stored when v2's own
  // flush gets a permanent 4xx. That is strike one of three, not a wedge.
  it('one v2 400 after an old tab\'s 426 wedge does not wedge', async () => {
    await seed({ records: oldTabQueue, meta: wedgedByOldTab });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') return new Response('', { status: 400 });
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot') return new Response(null, { status: 204 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    await pullOnOpen(ctx);
    const status = await getSyncStatus(ctx);
    expect(status.wedged).toBe(false);
    expect(status.writeError).toMatchObject({ status: 400 });
    expect(await describeSyncStatus(ctx)).not.toMatch(/Sync has stopped/);
  });

  it('a write that hits 426 fires the update-required surface once', async () => {
    await seed();
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') return new Response('', { status: 426 });
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    let surfaced = 0;
    const teardown = startReconnectAutoDrain(ctx, { onUpdateRequired: () => { surfaced++; } });
    try {
      await writeRecord(ctx, 'note', { recordId: 'note-w', clientTs: 1, deleted: false, text: 'x' });
      expect(await flushConfirmed(ctx)).toBe(false);
      await writeRecord(ctx, 'note', { recordId: 'note-w2', clientTs: 2, deleted: false, text: 'y' });
      await flushConfirmed(ctx);
      expect(surfaced).toBe(1);
      expect((await getSyncStatus(ctx)).pendingCount).toBe(2);
    } finally {
      teardown();
    }
  });

  it('a forced import snapshot waits for the reload once the gate answered, keeping its marker', async () => {
    await seed({ records: [queued] });
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST') {
        posts++;
        return new Response('', { status: 426 });
      }
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    await flushConfirmed(ctx); // the ordinary op push learns the gate
    expect(posts).toBe(1);
    expect(await uploadStore({ replaceAllRecords, forceSnapshot }, ctx)).toBe('retrying');
    await pullOnOpen(ctx); // a reconnect drain must not re-post the bump either
    expect(posts).toBe(1);
    const status = await getSyncStatus(ctx);
    expect(status.snapshotError).toBeNull();
    expect(status.updateRequired).toBe(true);
  });

  it('a 426 on the snapshot POST records no snapshot error', async () => {
    await seed({ meta: { localLastSeq: 500, lastSnapshotSeq: 0 } });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot' && init?.method === 'POST') return new Response('', { status: 426 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    await pullOnOpen(ctx);
    const status = await getSyncStatus(ctx);
    expect(status.updateRequired).toBe(true);
    expect(status.snapshotError).toBeNull();
    expect(await describeSyncStatus(ctx)).not.toContain('Vault too large to sync');
  });

  it('other permanent 4xx keep today\'s write-error behaviour', async () => {
    await seed({ records: [queued] });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/ops' && init?.method === 'POST') return new Response('', { status: 400 });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    for (let i = 0; i < 3; i++) await flushConfirmed(ctx);
    const status = await getSyncStatus(ctx);
    expect(status.updateRequired).toBe(false);
    expect(status.wedged).toBe(true);
    expect(await describeSyncStatus(ctx)).toContain('Sync has stopped — open Backup & import in the app');
  });
});

// med-0ol.8 — the full-vault CloudVault import must land as a SINGLE snapshot
// (replaceAllRecords + forceSnapshot), never as per-record oplog ops. forceSnapshot
// posts exactly one throwaway bump op to advance last_seq, then one gzip'd snapshot
// — a CONSTANT 2 requests regardless of vault size. A regression to per-op writes
// (thousands of POSTs) is exactly what would re-introduce the med-0ol import storm.
describe('full-vault import snapshots in a constant 3 requests, not per-record ops (med-0ol.8)', () => {
  let ctx;
  const emptyTail = () => new Response(JSON.stringify({ ops: [], next: null, snapshot_seq: 0 }), { status: 200 });

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        const store = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) store.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  it('a 1500-record import issues exactly 1 ops POST (bump) + 1 snapshot POST', async () => {
    // The import lands its whole record set locally, zero ops — exactly what
    // CloudVault.importAll does via replaceAllRecords before forceSnapshot.
    const records = Array.from({ length: 1500 }, (_, i) => ({
      recordId: `hrsample-${i}`, recordType: 'hrsample', clientTs: i + 1, deleted: false, v: i,
    }));
    // A wedged device (repeated permanent write errors) that recovers via import:
    // forceSnapshot must clear the wedge, or later writeRecords stay blocked (med-0ol.7).
    await seedMeta({ localLastSeq: 10, syncWedged: true, writeErrorStreak: 3 }); // bootstrapped device (import runs post-unlock)
    await replaceAllRecords(records, { armImport: true });

    let opsGets = 0;
    let opsPosts = 0;
    let snapshotPosts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith('/api/sync/ops?since=10')) { opsGets++; return emptyTail(); }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        opsPosts++;
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map((_, i) => 11 + i) }), { status: 200 });
      }
      if (u === '/api/sync/snapshot' && init?.method === 'POST') {
        snapshotPosts++;
        return new Response(null, { status: 204, headers: { 'X-Snapshot-Floor': String(JSON.parse(init.body).snapshot_seq) } });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    expect(await forceSnapshot(ctx)).toBe('synced');

    // Constant, NOT proportional to the 1500 records — proves no per-op fallback.
    expect(opsGets).toBe(1); // the pull before the upload (bd med-y5xo)
    expect(opsPosts).toBe(1);
    expect(snapshotPosts).toBe(1);
    // Import recovered the device: the wedge is cleared so writes sync again.
    expect((await getSyncStatus(ctx)).wedged).toBe(false);
  });

  // bd med-o7zq.6: importAll reports whether the import reached the account,
  // and if not whether it retries by itself — every failure here resolves.
  it('says why the import is not on the server: offline retries, 401 waits for re-auth, a 413 never lands', async () => {
    await seedMeta({ localLastSeq: 10 });
    await replaceAllRecords([{ recordId: 'bp-1', recordType: 'bp', clientTs: 1, deleted: false, systolic: 118 }], { armImport: true });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await forceSnapshot(ctx)).toBe('retrying');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
    expect(await forceSnapshot(ctx)).toBe('retrying');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    expect(await forceSnapshot(ctx)).toBe('auth');
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith('/api/sync/ops?')) return emptyTail();
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        return new Response(JSON.stringify({ assigned: [11] }), { status: 200 });
      }
      return new Response('{}', { status: 413 });
    }));
    expect(await forceSnapshot(ctx)).toBe('rejected');
    // bd med-kraa: the delete flow reads this; a later maybeSnapshot error
    // (which stamps snapshotErrorSeq) must not mask the local-only import.
    expect((await getSyncStatus(ctx)).importRejected).toBe(true);
    await seedMeta({ snapshotError: { status: 413, at: 1 }, snapshotErrorSeq: 40 });
    expect((await getSyncStatus(ctx)).importRejected).toBe(true);
  });

  // bd med-eas.9 — a sync-ready wake lets a peer pull the importer's bump op
  // BEFORE the snapshot at that seq lands. Its cursor then sits at the bump, so
  // `snapshot_seq > localLastSeq` alone would never fire and the peer would keep
  // its pre-import vault. The remembered bump seq must still trigger the
  // re-bootstrap once the snapshot appears.
  it('a peer that pulled the bump before the snapshot still re-bootstraps onto the import', async () => {
    await replaceAllRecords([{ recordId: 'note-old', recordType: 'note', clientTs: 1, deleted: false, text: 'pre-import' }]);
    await seedMeta({ localLastSeq: 10, lastSnapshotSeq: 5 });
    const kData = ctx.kData;
    const bumpId = '__vault_import_bump__';
    const bump = await encryptRecord({
      kData, accountId, recordType: 'importbump', recordId: bumpId, seq: 11,
      plaintext: new TextEncoder().encode(JSON.stringify({ recordId: bumpId, clientTs: 2, deleted: true })),
    });
    const bumpOp = { seq: 11, record_type_tag: `importbump:${bumpId}`, nonce: toBase64(bump.nonce), ct: toBase64(new Uint8Array(bump.ct)) };
    const imported = [{ recordId: 'bp-imported', recordType: 'bp', clientTs: 3, deleted: false, systolic: 118 }];
    const snap = await encryptSnapshot({ kData, accountId, snapshotSeq: 11, plaintext: new TextEncoder().encode(JSON.stringify(imported)) });
    const snapshotBody = JSON.stringify({ snapshot_seq: 11, nonce: toBase64(snap.nonce), ct: toBase64(new Uint8Array(snap.ct)) });

    let snapshotLanded = false;
    const fetchStub = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith('/api/sync/ops?since=10')) {
        return new Response(JSON.stringify({ ops: [bumpOp], next: false, snapshot_seq: 5 }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops?since=11')) {
        return new Response(JSON.stringify({ ops: [], next: false, snapshot_seq: snapshotLanded ? 11 : 5 }), { status: 200 });
      }
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(snapshotBody, { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    });
    vi.stubGlobal('fetch', fetchStub);

    await pullOnOpen(ctx); // the wake that raced the importer: pulls the bump only
    expect((await listRecords(ctx, 'note')).map((r) => r.recordId)).toEqual(['note-old']);

    snapshotLanded = true;
    const ds = { invalidateTags: vi.fn(async () => {}), requestTabRefresh: vi.fn() };
    vi.stubGlobal('window', { DataStore: ds });
    await pullOnOpen(ctx); // the snapshot's own wake
    expect((await listRecords(ctx, 'note')).map((r) => r.recordId)).toEqual([]);
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-imported']);
    // The re-bootstrap repaints even though the tail above the snapshot is empty.
    await vi.waitFor(() => expect(ds.requestTabRefresh).toHaveBeenCalled());
    expect(ds.requestTabRefresh.mock.calls[0][0]).toContain('bp');
    expect(ds.requestTabRefresh.mock.calls[0][1]).toBe('cloud-write');
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', fetchStub);

    await pullOnOpen(ctx); // the bump is consumed: no second re-bootstrap
    expect(fetchStub.mock.calls.filter(([u, i]) => String(u) === '/api/sync/snapshot' && !i?.method)).toHaveLength(1);
  });

  // bd med-eas.9 — between a peer's bump and its snapshot, this device's own
  // compaction would publish its pre-import vault at/above the bump seq, and the
  // server keeps the first snapshot at a seq. Hold compaction until it lands.
  it('holds threshold compaction while a pulled import bump awaits its snapshot', async () => {
    await replaceAllRecords([{ recordId: 'bp-1', recordType: 'bp', clientTs: 1, deleted: false, systolic: 120 }]);
    let snapshotPosts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/snapshot' && init?.method === 'POST') { snapshotPosts++; return new Response('{}', { status: 200 }); }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    await seedMeta({ localLastSeq: 600, lastSnapshotSeq: 0, importBumpSeq: 590 });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(0); // held: the import's snapshot has not landed

    await seedMeta({ importBumpSeq: null });
    await pullOnOpen(ctx);
    expect(snapshotPosts).toBe(1); // same tail, no pending import: compacts
    vi.unstubAllGlobals();
  });

  // bd med-eas.9 — a stranded import's retry posts a bump op, and that op's
  // sync-ready echo comes straight back to this tab. If a wake retried the
  // import, a snapshot that keeps failing (503) would loop bump → echo → bump.
  it('a wake-triggered drain never retries a stranded import; an open/visibility drain still does', async () => {
    await replaceAllRecords([{ recordId: 'bp-1', recordType: 'bp', clientTs: 1, deleted: false, systolic: 120 }]);
    await seedMeta({ localLastSeq: 10, forceSnapshotPending: true });
    let bumps = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith('/api/sync/ops?')) return emptyTail();
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        bumps++;
        return new Response(JSON.stringify({ assigned: [10 + bumps] }), { status: 200 });
      }
      if (u === '/api/sync/snapshot' && init?.method === 'POST') return new Response('unavailable', { status: 503 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    await requestDrain(ctx, { wake: true });
    expect(bumps).toBe(0); // the wake pulls (bd med-y5xo) but never uploads

    await requestDrain(ctx);
    expect(bumps).toBe(1); // the ordinary drain retried once (snapshot 503 → still stranded)

    await requestDrain(ctx, { wake: true }); // the bump's echo
    expect(bumps).toBe(1); // ...does not chain another retry
    vi.unstubAllGlobals();
  });
});

// med-yor.3 — a live openDb() handle must not block account-delete's verified
// deleteDatabase(): openDb registers onversionchange to auto-close itself.
describe('openDb auto-closes on versionchange (med-yor.3)', () => {
  it('a live connection does not block deleteDatabase', async () => {
    const db = await openDb();
    expect(typeof db.onversionchange).toBe('function');
    let blocked = false;
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onblocked = () => { blocked = true; };
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    expect(blocked).toBe(false);
  });
});

// med-90w.1 Task 1 — sync.js reuses one shared IndexedDB connection via
// cachedDb() instead of open/close per call; a dropped connection resets the
// cache and fires listeners.
describe('cachedDb shared handle + drop-listener (med-90w.1)', () => {
  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  });

  it('returns the same handle identity across calls', async () => {
    const a = await cachedDb();
    const b = await cachedDb();
    expect(a).toBe(b);
  });

  it('returns a NEW handle after dropCachedDb()', async () => {
    const a = await cachedDb();
    dropCachedDb();
    const b = await cachedDb();
    expect(b).not.toBe(a);
  });

  it('fires onCachedDbDropped listeners on drop, and unsubscribe stops them', async () => {
    let fired = 0;
    const unsub = onCachedDbDropped(() => { fired += 1; });
    await cachedDb();
    dropCachedDb();
    expect(fired).toBe(1);
    unsub();
    await cachedDb();
    dropCachedDb();
    expect(fired).toBe(1);
  });

  it('drops the cache on versionchange so deleteDatabase is not blocked', async () => {
    let fired = 0;
    const unsub = onCachedDbDropped(() => { fired += 1; });
    await cachedDb();
    let blocked = false;
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onblocked = () => { blocked = true; };
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    expect(blocked).toBe(false);
    expect(fired).toBe(1);
    unsub();
  });

  // med-4jf — a failed open must never stay cached: withDb awaits cachedDb()
  // OUTSIDE its try, so a cached rejection wedges every DB access for the page.
  it('retries the open after indexedDB.open throws SYNCHRONOUSLY', async () => {
    const spy = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      throw new DOMException('storage denied', 'SecurityError');
    });
    await expect(cachedDb()).rejects.toThrow('storage denied');
    spy.mockRestore();
    // Second call must re-open, not hand back the cached rejection.
    expect(await cachedDb()).toBeTruthy();
  });

  it('retries the open after the request fires onerror', async () => {
    const spy = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      const req = { error: new Error('open failed'), onupgradeneeded: null, onsuccess: null, onerror: null };
      setTimeout(() => req.onerror(), 0);
      return req;
    });
    await expect(cachedDb()).rejects.toThrow('open failed');
    spy.mockRestore();
    expect(await cachedDb()).toBeTruthy();
  });

  // med-2ros — a drop landing while an open is IN FLIGHT leaves that open
  // resolving an orphan handle that is never cached. Its onclose/onversionchange
  // must not clear the NEWER cached promise or fire the drop listeners (which
  // would blow sync.js's records memo and reset `bootstrapped`).
  it('an orphaned in-flight open never drops the newer cached handle', async () => {
    let resolveOpen;
    const orphan = { onversionchange: null, onclose: null, close: vi.fn() };
    const spy = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
      const req = { result: orphan, onupgradeneeded: null, onsuccess: null, onerror: null };
      resolveOpen = () => req.onsuccess();
      return req;
    });
    const pending = cachedDb(); // open in flight, not yet resolved
    spy.mockRestore();
    dropCachedDb(); // drop lands mid-open
    const fresh = await cachedDb(); // real open, now the cached one
    resolveOpen(); // the stale open finally resolves the orphan
    expect(await pending).toBe(orphan);

    let fired = 0;
    const unsub = onCachedDbDropped(() => { fired += 1; });
    // The orphan still closes itself on versionchange (never blocks
    // deleteDatabase) but must not touch the cache.
    orphan.onversionchange({ newVersion: null });
    expect(orphan.close).toHaveBeenCalled();
    orphan.onclose();
    expect(fired).toBe(0);
    expect(await cachedDb()).toBe(fresh);
    unsub();
  });
});

// med-90w.1 Task 2 — sync.js routes every DB access through withDb, which reuses
// the cached handle and reopens once on InvalidStateError. A read must survive
// the handle being closed out from under it.
describe('withDb reopens the cached handle after an external close (med-90w.1)', () => {
  const seed = async (records, meta = { localLastSeq: 5 }) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        const store = tx.objectStore('records');
        for (const r of records) store.put(r);
        const metaStore = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) metaStore.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  });

  it('listRecords still succeeds after the cached handle is externally closed', async () => {
    await seed([
      { recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 },
      { recordId: 'w-1', recordType: 'weight', clientTs: 100, deleted: false, kg: 70 },
    ]);
    // First read opens and caches the shared handle (and memoizes 'bp').
    expect((await listRecords({}, 'bp')).map((r) => r.recordId)).toEqual(['bp-1']);
    // Close it out from under sync.js without going through dropCachedDb — the
    // cache still points at a now-dead connection, so the next transaction()
    // throws InvalidStateError and withDb must transparently reopen.
    (await cachedDb()).close();
    // Read a type that was NEVER listed, so this is a memo MISS that actually
    // reaches withDb and drives the closed handle into the reopen guard — a
    // 'bp' re-read would be served from the memo and never touch the DB.
    expect((await listRecords({}, 'weight')).map((r) => r.recordId)).toEqual(['w-1']);
  });
});

// med-90w.1 Task 3 — the plaintext records memo. listRecords fires ~8+ times per
// section-open; each used to re-open IDB and getAll+clone+filter+sort a type's
// whole history. A module-level Map serves repeat reads from memory, invalidated
// PRECISELY at every physical write funnel. A stale memo shows wrong health data,
// so invalidation completeness is the whole ballgame.
describe('plaintext records memo (med-90w.1)', () => {
  const accountId = 'acct-memo';

  const seed = async (records, meta = { localLastSeq: 5 }) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        const store = tx.objectStore('records');
        for (const r of records) store.put(r);
        const metaStore = tx.objectStore('sync_meta');
        for (const [k, v] of Object.entries(meta)) metaStore.put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  // Bootstrapped device: an empty snapshot GET is never reached (cursor already
  // known); the tail GET replays `pulledOps`, and any flush POST assigns seqs.
  const stubSync = (pulledOps = []) => {
    let assignNext = 100;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        const ops = pulledOps.splice(0, pulledOps.length);
        return new Response(JSON.stringify({ ops, next: false }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map(() => assignNext++) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  };

  let ctx;
  beforeEach(async () => {
    // dropCachedDb() fires onCachedDbDropped → clears the module-level memo +
    // bootstrapped flag, so no state leaks between tests.
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('repeat list(type) hits memory: only ONE index getAll, identical result', async () => {
    stubSync();
    await seed([
      { recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 },
      { recordId: 'bp-2', recordType: 'bp', clientTs: 300, deleted: false, systolic: 130 },
    ]);
    const indexGetAll = vi.spyOn(IDBIndex.prototype, 'getAll');

    const first = await listRecords(ctx, 'bp');
    const second = await listRecords(ctx, 'bp');
    const third = await listRecords(ctx, 'bp');

    expect(indexGetAll).toHaveBeenCalledTimes(1);
    expect(first.map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
    expect(second.map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
    expect(third.map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
    // Each caller gets its own array — mutating one must not corrupt the cache.
    expect(second).not.toBe(first);
  });

  it('(a) a same-type write invalidates the memo', async () => {
    stubSync();
    await seed([{ recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 }]);
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-1']);

    await writeRecord(ctx, 'bp', { recordId: 'bp-2', clientTs: 200, deleted: false, systolic: 130 });

    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
  });

  it('(b) an inbound sync apply of a previously-listed type is reflected', async () => {
    await seed([{ recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 }]);
    // List first so 'bp' is memoized before the inbound op lands.
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-1']);

    const kData = ctx.kData;
    const seal = async (recordType, recordId, seq, record) => {
      const { nonce, ct } = await encryptRecord({
        kData, accountId, recordType, recordId, seq,
        plaintext: new TextEncoder().encode(JSON.stringify(record)),
      });
      return { seq, record_type_tag: `${recordType}:${recordId}`, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
    };
    stubSync([await seal('bp', 'bp-2', 6, { recordId: 'bp-2', clientTs: 200, deleted: false, systolic: 140 })]);

    await pullOnOpen(ctx);

    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
  });

  it('(c) replaceAllRecords import supersedes the pre-import memo', async () => {
    stubSync();
    await seed([{ recordId: 'note-1', recordType: 'note', clientTs: 100, deleted: false, text: 'old' }]);
    expect((await listRecords(ctx, 'note')).map((r) => r.text)).toEqual(['old']);

    await replaceAllRecords([{ recordId: 'note-9', recordType: 'note', clientTs: 500, deleted: false, text: 'imported' }]);

    expect((await listRecords(ctx, 'note')).map((r) => r.text)).toEqual(['imported']);
  });

  it('(d) cross-type isolation: writing weight neither serves stale bp nor evicts bp', async () => {
    stubSync();
    await seed([
      { recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 },
      { recordId: 'w-1', recordType: 'weight', clientTs: 100, deleted: false, weight: 80 },
    ]);
    await listRecords(ctx, 'bp'); // memoize bp
    const indexGetAll = vi.spyOn(IDBIndex.prototype, 'getAll');

    await writeRecord(ctx, 'weight', { recordId: 'w-2', clientTs: 200, deleted: false, weight: 81 });

    // bp memo untouched by the weight write — second bp list is a pure hit.
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-1']);
    expect(indexGetAll).not.toHaveBeenCalled();
    // weight reflects the new row (its own memo was invalidated).
    expect((await listRecords(ctx, 'weight')).map((r) => r.recordId)).toEqual(['w-2', 'w-1']);
  });

  it('(e) resetLocalSync clears every type; re-bootstrap reflects the server snapshot', async () => {
    await seed([{ recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 }]);
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-1']);

    // Reset wipes local + re-bootstraps from a snapshot carrying a different row.
    const kData = ctx.kData;
    const snapRecords = [{ recordId: 'bp-server', recordType: 'bp', clientTs: 900, deleted: false, systolic: 111 }];
    const { nonce, ct } = await encryptSnapshot({
      kData, accountId, snapshotSeq: 10,
      plaintext: new TextEncoder().encode(JSON.stringify(snapRecords)),
    });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) {
        return new Response(JSON.stringify({ snapshot_seq: 10, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));

    await resetLocalSync(ctx);

    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-server']);
  });

  it('getRecordsChangeCount is monotonic: bumps on each write path, unchanged by a pure read', async () => {
    stubSync();
    await seed([{ recordId: 'bp-1', recordType: 'bp', clientTs: 100, deleted: false, systolic: 120 }]);

    await listRecords(ctx, 'bp'); // pure read
    const afterRead = getRecordsChangeCount();
    await listRecords(ctx, 'bp'); // pure read (memo hit)
    expect(getRecordsChangeCount()).toBe(afterRead);

    await writeRecord(ctx, 'bp', { recordId: 'bp-2', clientTs: 200, deleted: false, systolic: 130 });
    const afterPut = getRecordsChangeCount();
    expect(afterPut).toBeGreaterThan(afterRead);

    await replaceAllRecords([{ recordId: 'bp-3', recordType: 'bp', clientTs: 300, deleted: false, systolic: 140 }]);
    expect(getRecordsChangeCount()).toBeGreaterThan(afterPut);
  });
});

// med-qhpu — a derived row (a read path materializing into a deterministic
// recordId) is stamped clientTs: 0 so it loses every LWW merge against a real
// write. That floor was NOT enough on the local write path: writeRecord's
// nextClientTs promotes any write to `existing.clientTs + 1` when a raw row —
// tombstone included — already occupies the slot, which is exactly how a stale
// device's placeholder ends up outranking the completed workout it should have
// lost to (bd med-9a87). recordsPort.putIfAbsent is the fix: write only into an
// EMPTY raw slot, stamp verbatim, and hand back the stored winner.
describe('derived writes are put-if-absent, not floor-then-hope (med-qhpu)', () => {
  const accountId = 'acct-qhpu';
  const SLOT = 'session-7-2026-08-31';

  const seed = async (records, meta = { localLastSeq: 5, lastSnapshotSeq: 0 }) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        for (const r of records) tx.objectStore('records').put(r);
        for (const [k, v] of Object.entries(meta)) tx.objectStore('sync_meta').put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const getRaw = async (recordId) => {
    const db = await openDb();
    try {
      const tx = db.transaction('records', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('records').get(recordId);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  let ctx;
  let posted;
  let pulledOps;

  const derived = (extra = {}) => ({
    recordId: SLOT, clientTs: 0, deleted: false, id: 1000000000001, status: 'pending', ...extra,
  });

  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    posted = [];
    pulledOps = [];
    let assignNext = 100;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        const ops = pulledOps.splice(0, pulledOps.length);
        return new Response(JSON.stringify({ ops, next: false }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        posted.push(...ops.map((o) => o.record_type_tag));
        return new Response(JSON.stringify({ assigned: ops.map(() => assignNext++) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  });

  afterEach(async () => {
    // med-51ow: writeRecord's oplog push is fire-and-forget (med-eas.77), and
    // this describe's stub assigns non-contiguous seqs, so each background
    // flush burns 5 mispredict POST attempts. Without a barrier those POSTs
    // can land after the next test's beforeEach reassigns `posted` — the
    // `expect(posted).toEqual([])` flake. flushConfirmed serializes behind
    // every prior flush in flushChain, so awaiting it settles each test's
    // pushes into its own `posted` while its own fetch stub is still live.
    // Barrier only (cf. the reconnect describe's reauthenticate barrier):
    // assertions live in the tests, so a flush failure must not fail them.
    await flushConfirmed(ctx).catch(() => {});
    vi.unstubAllGlobals();
  });

  // The app's own log is the local app's (bd med-4kmt.14.3): an account has its
  // server. Also not where a generation got into its store somehow.
  it.each([['', null], [', even next to a generation', 'left-behind']])('an account\'s store never gets a key of the app\'s log%s', async (_, gen) => {
    await seed([]);
    const device = async (run) => {
      const db = await openDb();
      try {
        const tx = db.transaction('device', 'readwrite');
        const req = run(tx.objectStore('device'));
        await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
        return req.result;
      } finally {
        db.close();
      }
    };
    if (gen) await device((store) => store.put(gen, 'logGen'));
    const port = recordsPort(ctx, ORIGIN_UI);
    const saved = await port.put('weight', { recordId: 'w-1', clientTs: Date.now(), deleted: false, weight: 80 });
    await port.put('weight', { ...saved, clientTs: saved.clientTs + 1, weight: 81 });
    await port.del('weight', 'w-1');
    const slot = await port.putIfAbsent('workoutsession', derived());
    await port.putIfUnchanged('workoutsession', { ...slot, variant_id: 2 }, slot);
    pulledOps = [];
    await pullOnOpen(ctx);
    await replaceAllRecords([{ recordId: 'w-2', recordType: 'weight', clientTs: 5, deleted: false, weight: 70 }]); // a restore
    await port.put('weight', { recordId: 'w-3', clientTs: Date.now(), deleted: false, weight: 71 });
    expect(await getRaw('w-3')).toMatchObject({ weight: 71 });

    const keys = (await device((store) => store.getAllKeys())).filter((k) => String(k).startsWith('log'));
    expect(keys).toEqual(gen ? ['logGen'] : []);
    if (gen) expect(await device((store) => store.get('logGen'))).toBe(gen);
  });

  it('writes an empty slot verbatim — the floor survives, un-skewed', async () => {
    // A learned clock skew must NOT shift a derived stamp: two devices deriving
    // the same slot have to produce byte-identical bodies (bd med-8j12), and
    // `0 - skewMs` is not.
    await seed([], { localLastSeq: 5, lastSnapshotSeq: 0, clockSkewMs: 10 * 60 * 1000 });

    const stored = await recordsPort(ctx).putIfAbsent('workoutsession', derived());

    expect(stored.clientTs).toBe(0);
    expect((await getRaw(SLOT)).clientTs).toBe(0);
    expect((await getRaw(SLOT)).status).toBe('pending');
  });

  it('a TOMBSTONE counts as occupied: no write, no promotion, no oplog op', async () => {
    await seed([{ recordId: SLOT, recordType: 'workoutsession', clientTs: 7000, deleted: true }]);

    const stored = await recordsPort(ctx).putIfAbsent('workoutsession', derived());

    // Pre-fix this came back at 7001 — promoted above the tombstone and above
    // every real write a peer had made since.
    expect(stored.deleted).toBe(true);
    expect(stored.clientTs).toBe(7000);
    const raw = await getRaw(SLOT);
    expect(raw.deleted).toBe(true);
    expect(raw.clientTs).toBe(7000);
    expect(posted).toEqual([]); // nothing changed, so nothing to push
  });

  it('a real row already in the slot is returned untouched', async () => {
    await seed([{
      recordId: SLOT, recordType: 'workoutsession', clientTs: 9000, deleted: false,
      id: 42, status: 'completed',
    }]);

    const stored = await recordsPort(ctx).putIfAbsent('workoutsession', derived());

    expect(stored.status).toBe('completed');
    expect(stored.id).toBe(42);
    expect((await getRaw(SLOT)).status).toBe('completed');
    expect(posted).toEqual([]);
  });

  it('a plain put of the same body IS still promoted — that is the contrast', async () => {
    await seed([{ recordId: SLOT, recordType: 'workoutsession', clientTs: 7000, deleted: true }]);

    // Guard 2 is intact for REAL writes: an edit of a record you can see must
    // outrank the version it replaces. Only derived writes opt out.
    const stored = await recordsPort(ctx).put('workoutsession', derived());

    expect(stored.clientTs).toBe(7001);
    expect((await getRaw(SLOT)).status).toBe('pending');
  });

  // bd med-q6l3 — moveRotation re-points an untouched pending slot it READ.
  // A Start (or delete) that lands between that read and the write must keep
  // the slot: the stale body would otherwise be promoted above it.
  it('putIfUnchanged rewrites the version it read, promoted one above it', async () => {
    const read = { recordId: SLOT, recordType: 'workoutsession', clientTs: 3, deleted: false, id: 1, status: 'pending', variant_id: 1 };
    await seed([read]);

    const stored = await recordsPort(ctx).putIfUnchanged('workoutsession', { ...read, variant_id: 2, clientTs: 0 }, read);

    expect(stored).toMatchObject({ variant_id: 2, clientTs: 4 });
    expect((await getRaw(SLOT)).variant_id).toBe(2);
  });

  // bd med-qsq3 B: the rewrite stamps exactly one above the read version — no
  // skew term — and its queued op is discardable on a snapshot bootstrap like a
  // floored row, so it is never laid over a newer Start compacted into the snapshot.
  it('putIfUnchanged stamps read+1 under skew, and a re-bootstrap drops it under a newer snapshot row', async () => {
    const read = { recordId: SLOT, recordType: 'workoutsession', clientTs: 3, deleted: false, id: 1, status: 'pending', variant_id: 1 };
    // Device clock 60s behind the server: guard 1 would stamp 0 - skew = 60000.
    await seed([read], { localLastSeq: 5, lastSnapshotSeq: 0, clockSkewMs: -60000 });

    const stored = await recordsPort(ctx).putIfUnchanged('workoutsession', { ...read, variant_id: 2, clientTs: 0 }, read);
    expect(stored.clientTs).toBe(4);
    await flushConfirmed(ctx).catch(() => {}); // mispredicts: the op stays queued

    const startedElsewhere = { ...read, clientTs: 9000, status: 'in_progress', started_at: '2026-08-31T18:00:00Z' };
    await replaceAllRecords([startedElsewhere]);
    expect(await getRaw(SLOT)).toMatchObject({ status: 'in_progress', variant_id: 1, clientTs: 9000 });

    // A real write of the record afterwards is an ordinary pending edit again.
    await recordsPort(ctx).put('workoutsession', { ...startedElsewhere, notes: 'mine' });
    await flushConfirmed(ctx).catch(() => {});
    await replaceAllRecords([{ ...startedElsewhere, clientTs: Date.now() + 1e9 }]);
    expect((await getRaw(SLOT)).notes).toBe('mine');
  });

  // Argus round 2: an offline materialization moved twice sits at clientTs 2,
  // above the floor band; it is still all derived, so a newer Start wins.
  it('a fresh floor re-pointed twice offline loses to a newer snapshot Start', async () => {
    await seed([]);
    const port = recordsPort(ctx, ORIGIN_EXTERNAL, { deferFlush: true });
    let row = await port.putIfAbsent('workoutsession', derived({ variant_id: 1 }));
    row = await port.putIfUnchanged('workoutsession', { ...row, variant_id: 2, clientTs: 0 }, row);
    row = await port.putIfUnchanged('workoutsession', { ...row, variant_id: 3, clientTs: 0 }, row);
    expect(row.clientTs).toBe(2);

    await replaceAllRecords([{ ...row, recordType: 'workoutsession', clientTs: 9000, status: 'in_progress', variant_id: 1 }]);
    expect(await getRaw(SLOT)).toMatchObject({ status: 'in_progress', variant_id: 1 });
  });

  // Argus round 1: a re-point over an UNSENT real edit (an offline snooze)
  // carries that edit in its body, so the queue entry must stay a real edit.
  it('putIfUnchanged over a queued real edit keeps it a real pending edit on re-bootstrap', async () => {
    const base = { recordId: SLOT, recordType: 'workoutsession', clientTs: 3, deleted: false, id: 1, status: 'pending', variant_id: 1 };
    await seed([base]);
    const snoozed = await recordsPort(ctx).put('workoutsession', { ...base, snoozed_until: '2026-08-31T19:00:00Z' });
    await recordsPort(ctx).putIfUnchanged('workoutsession', { ...snoozed, variant_id: 2, clientTs: 0 }, snoozed);
    await flushConfirmed(ctx).catch(() => {});

    await replaceAllRecords([{ ...base, clientTs: Date.now() + 1e9, status: 'notified' }]);
    expect(await getRaw(SLOT)).toMatchObject({ snoozed_until: '2026-08-31T19:00:00Z', variant_id: 2 });
  });

  it('putIfUnchanged leaves a slot that moved on since the read (a Start, a tombstone)', async () => {
    const read = { recordId: SLOT, recordType: 'workoutsession', clientTs: 3, deleted: false, id: 1, status: 'pending', variant_id: 1 };
    const started = { ...read, clientTs: 9000, status: 'in_progress', started_at: '2026-08-31T18:00:00Z' };
    await seed([started]);

    const kept = await recordsPort(ctx).putIfUnchanged('workoutsession', { ...read, variant_id: 2, clientTs: 0 }, read);

    expect(kept).toMatchObject({ status: 'in_progress', clientTs: 9000, variant_id: 1 });
    expect(await getRaw(SLOT)).toMatchObject({ status: 'in_progress', started_at: started.started_at });

    await seed([{ recordId: SLOT, recordType: 'workoutsession', clientTs: 9001, deleted: true }]);
    await recordsPort(ctx).putIfUnchanged('workoutsession', { ...read, variant_id: 2, clientTs: 0 }, read);
    expect((await getRaw(SLOT)).deleted).toBe(true);
    expect(posted).toEqual([]);
  });

  // Argus round 2: the module lock serializes one tab only. Another tab's write
  // (its own IndexedDB connection) racing the CAS must never be overwritten:
  // the comparison and the put share one readwrite transaction, so whichever
  // order IndexedDB picks, the Start survives.
  it('putIfUnchanged racing another tab\'s Start keeps the Start', async () => {
    const read = { recordId: SLOT, recordType: 'workoutsession', clientTs: 3, deleted: false, id: 1, status: 'pending', variant_id: 1 };
    const started = { ...read, clientTs: 9000, status: 'in_progress', started_at: '2026-08-31T18:00:00Z' };
    await seed([read]);
    await recordsPort(ctx).list('workoutsession'); // bootstrap done before the race

    // The other tab: its own connection, whose Start is queued the moment this
    // tab reads the slot — the exact gap a read-then-put CAS leaves open.
    const tabB = await openDb();
    let otherTab = null;
    const realGet = IDBObjectStore.prototype.get;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (key) {
      const req = realGet.call(this, key);
      if (key === SLOT && !otherTab) {
        const tx = tabB.transaction('records', 'readwrite');
        tx.objectStore('records').put(started);
        otherTab = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      }
      return req;
    });
    try {
      await recordsPort(ctx).putIfUnchanged('workoutsession', { ...read, variant_id: 2, clientTs: 0 }, read);
      await otherTab;
    } finally {
      spy.mockRestore();
      tabB.close();
    }

    expect(await getRaw(SLOT)).toMatchObject({ status: 'in_progress', started_at: started.started_at, clientTs: 9000 });
  });

  // bd med-ynmd — putIfAbsent's absence check and its put must share one
  // readwrite transaction too. Another tab's real write is queued on its own
  // connection the moment this tab opens its write transaction on 'records':
  // after the check when check and put are two transactions, so the floor
  // overwrote it; before the check when they are one, so the check sees it.
  it('putIfAbsent racing another tab\'s real write keeps the real row and queues nothing', async () => {
    await seed([]);
    await recordsPort(ctx).list('workoutsession'); // bootstrap done before the race
    const real = { recordId: SLOT, recordType: 'workoutsession', clientTs: 9000, deleted: false, id: 42, status: 'completed' };

    const tabB = await openDb();
    let otherTab = null;
    // Real IDBDatabase.transaction (fake-indexeddb implements the W3C
    // IndexedDB API: readwrite transactions with overlapping scope run in
    // creation order), only observed to inject tabB's put first.
    const realTx = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (names, mode) {
      if (this !== tabB && mode === 'readwrite' && [].concat(names).includes('records') && !otherTab) {
        const tx = realTx.call(tabB, 'records', 'readwrite');
        tx.objectStore('records').put(real);
        otherTab = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      }
      return realTx.call(this, names, mode);
    });
    let stored;
    try {
      stored = await recordsPort(ctx).putIfAbsent('workoutsession', derived());
      await otherTab;
    } finally {
      spy.mockRestore();
      tabB.close();
    }

    expect(otherTab).not.toBeNull();
    expect(await getRaw(SLOT)).toMatchObject({ status: 'completed', clientTs: 9000, id: 42 });
    expect(stored).toMatchObject({ status: 'completed', clientTs: 9000, id: 42 });
    const db = await openDb();
    try {
      const pending = await new Promise((resolve, reject) => {
        const req = db.transaction('pending', 'readonly').objectStore('pending').get(SLOT);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
      expect(pending).toBeNull();
    } finally {
      db.close();
    }
  });

  // bd med-w0fe — putIfAbsent is not the only reader that must see a tombstone:
  // the reminder horizon has to know the day was deliberately deleted, and
  // listRecords filters tombstones out. listRaw is that view.
  it('listRaw returns tombstones; list does not', async () => {
    await seed([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 7000, deleted: true },
      { recordId: 'session-1-2026-06-16', recordType: 'workoutsession', clientTs: 8000, deleted: false, id: 43 },
    ]);

    const port = recordsPort(ctx);
    expect((await port.list('workoutsession')).map((r) => r.recordId)).toEqual(['session-1-2026-06-16']);
    const raw = await port.listRaw('workoutsession');
    expect(raw.map((r) => r.recordId).sort()).toEqual([SLOT, 'session-1-2026-06-16'].sort());
    expect(raw.find((r) => r.recordId === SLOT).deleted).toBe(true);
  });

  it('a materialization racing an incoming completed row keeps the completed row', async () => {
    await seed([]);
    const kData = ctx.kData;
    const completed = { recordId: SLOT, clientTs: 9000, deleted: false, id: 42, status: 'completed' };
    const { nonce, ct } = await encryptRecord({
      kData, accountId, recordType: 'workoutsession', recordId: SLOT, seq: 6,
      plaintext: new TextEncoder().encode(JSON.stringify(completed)),
    });
    pulledOps.push({
      seq: 6, record_type_tag: `workoutsession:${SLOT}`,
      nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)),
    });

    // applyIncoming and writeRecord share withRecordsLock, so the two get/put
    // pairs cannot interleave. Whichever wins the lock, the completed row is the
    // survivor: it either blocks the put-if-absent outright, or lands on top of a
    // floored placeholder that cannot outrank it.
    await Promise.all([
      pullOnOpen(ctx),
      recordsPort(ctx).putIfAbsent('workoutsession', derived()),
    ]);

    const raw = await getRaw(SLOT);
    expect(raw.status).toBe('completed');
    expect(raw.clientTs).toBe(9000);
    expect(raw.id).toBe(42);
  });
});

// bd med-8f4s.1 — the local-write seam the Health write-back hangs off: every
// put/del made on this device, with the stamped row, before its IndexedDB put;
// never an import floor, a restore or a sync apply.
describe('onLocalWrite reports local writes only (med-8f4s.1)', () => {
  const accountId = 'acct-8f4s';
  let ctx;
  let pulledOps;
  let calls;

  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sync_meta', 'readwrite');
      tx.objectStore('sync_meta').put(5, 'localLastSeq');
      tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    pulledOps = [];
    let assignNext = 6;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        return new Response(JSON.stringify({ ops: pulledOps.splice(0), next: false }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map(() => assignNext++) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
    calls = [];
    onLocalWrite((type, row) => calls.push({ type, row, changes: getRecordsChangeCount() }));
  });

  afterEach(async () => {
    onLocalWrite(null);
    await flushConfirmed(ctx).catch(() => {});
    vi.unstubAllGlobals();
  });

  it('fires once per put and del with the stored stamp, before the put', async () => {
    const port = recordsPort(ctx);
    const before = getRecordsChangeCount();
    const stored = await port.put('bp', { recordId: 'bp-1', clientTs: 1000, deleted: false, systolic: 120 });
    expect(calls).toHaveLength(1);
    expect(calls[0].type).toBe('bp');
    expect(calls[0].row).toEqual(stored);
    expect(calls[0].changes).toBe(before); // the store had not changed yet
    await port.del('bp', 'bp-1');
    expect(calls).toHaveLength(2);
    const raw = (await port.listRaw('bp')).find((r) => r.recordId === 'bp-1');
    expect(calls[1].row).toEqual(raw);
    expect(raw.deleted).toBe(true);
    expect(raw.clientTs).toBeGreaterThan(stored.clientTs);
  });

  it('never fires for putIfAbsent, putIfUnchanged, replaceAllRecords or an incoming sync op', async () => {
    const floored = await recordsPort(ctx).putIfAbsent('bp', { recordId: 'bp-hk-1', clientTs: 0, deleted: false, systolic: 120 });
    await recordsPort(ctx).putIfUnchanged('bp', { ...floored, systolic: 121 }, floored);
    expect((await recordsPort(ctx).list('bp'))[0].systolic).toBe(121);
    await replaceAllRecords([{ recordId: 'bp-2', recordType: 'bp', clientTs: 1, deleted: false, systolic: 118 }]);
    const body = { recordId: 'bp-3', clientTs: 9000, deleted: false, systolic: 130 };
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType: 'bp', recordId: 'bp-3', seq: 6,
      plaintext: new TextEncoder().encode(JSON.stringify(body)),
    });
    pulledOps.push({ seq: 6, record_type_tag: 'bp:bp-3', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });
    await pullOnOpen(ctx);
    expect((await recordsPort(ctx).list('bp')).map((r) => r.recordId)).toContain('bp-3');
    expect(calls).toEqual([]);
  });

  it('a throwing hook does not fail the write', async () => {
    onLocalWrite(() => { throw new Error('boom'); });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await recordsPort(ctx).put('weight', { recordId: 'weight-1', clientTs: 1000, deleted: false, weight: 80 });
    expect((await recordsPort(ctx).list('weight')).map((r) => r.recordId)).toEqual(['weight-1']);
    err.mockRestore();
  });

  // Not with the app's log (helpers/shell-log.js): this file is the account's
  // store, and only this test uses the local port.
  it('localRecordsPort fires it too, and not for its putIfAbsent', async () => {
    const port = localRecordsPort();
    await port.putIfAbsent('weight', { recordId: 'weight-hk-1', clientTs: 0, deleted: false, weight: 80 });
    const stored = await port.put('weight', { recordId: 'weight-2', clientTs: 1000, deleted: false, weight: 81 });
    expect(calls.map((c) => c.row)).toEqual([stored]);
  });
});

// med-z2dq — pending overlay on a re-bootstrapped snapshot must apply LWW per
// recordId. A stale derived row (clientTs 0) queued offline must not overwrite
// a newer imported tombstone when the snapshot lands; the losing pending op is
// dropped so it never flushes the resurrection back.
describe('pending overlay on a re-bootstrapped snapshot applies LWW (med-z2dq)', () => {
  const SLOT = 'session-7-2026-08-31';

  const seedPending = async (records) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending'], 'readwrite');
        for (const r of records) {
          tx.objectStore('records').put(r);
          tx.objectStore('pending').put({ recordId: r.recordId, recordType: r.recordType });
        }
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const getRaw = async (recordId) => {
    const db = await openDb();
    try {
      const tx = db.transaction('records', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('records').get(recordId);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  const readPendingIds = async () => {
    const db = await openDb();
    try {
      const tx = db.transaction('pending', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('pending').getAll();
        req.onsuccess = () => resolve((req.result || []).map((r) => r.recordId));
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('a clientTs-0 pending row loses to an imported tombstone; the stale pending op is dropped', async () => {
    await seedPending([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 0, deleted: false, status: 'pending' },
    ]);

    await replaceAllRecords([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 7000, deleted: true },
    ]);

    const raw = await getRaw(SLOT);
    expect(raw.deleted).toBe(true);
    expect(raw.clientTs).toBe(7000);
    expect(await readPendingIds()).toEqual([]);
  });

  // med-5vy0: the reminder delivery pref's Generic default is floored at
  // clientTs 1. Queued offline, it loses to a newer explicit pref compacted
  // into the snapshot and its op is dropped; it still beats the Detailed floor.
  it('a pending clientTs-1 Generic default loses to a newer explicit pref in the snapshot; its op is dropped', async () => {
    const PREF = 'reminderdeliverypref';
    const generic = { recordId: PREF, recordType: PREF, clientTs: 1, deleted: false, delivery: 'webpush', verbosity: 'generic' };
    await seedPending([generic]);
    const explicit = { recordId: PREF, recordType: PREF, clientTs: 8000, deleted: false, delivery: 'telegram', verbosity: 'detailed' };
    await replaceAllRecords([explicit]);
    expect(await getRaw(PREF)).toEqual(explicit);
    expect(await readPendingIds()).toEqual([]);

    // Against the Detailed floor (clientTs 0) the Generic default stands and stays queued.
    await seedPending([generic]);
    await replaceAllRecords([{ recordId: PREF, recordType: PREF, clientTs: 0, deleted: false, delivery: 'webpush', lockscreen_default: 'detailed' }]);
    expect(await getRaw(PREF)).toEqual(generic);
    expect(await readPendingIds()).toEqual([PREF]);
  });

  it('a newer pending row still overlays the snapshot and stays queued', async () => {
    await seedPending([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 9000, deleted: false, status: 'completed' },
    ]);

    await replaceAllRecords([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 7000, deleted: true },
    ]);

    const raw = await getRaw(SLOT);
    expect(raw.deleted).toBe(false);
    expect(raw.clientTs).toBe(9000);
    expect((await getRaw(SLOT)).status).toBe('completed');
    expect(await readPendingIds()).toEqual([SLOT]);
  });

  it('a real pending edit with a LOWER clientTs than the snapshot row is kept and stays queued', async () => {
    // Clock skew / blind concurrent writes leave real timestamps unordered, so
    // a comparison alone can't prove an unsent user edit stale — only the
    // clientTs-0 floor is discardable.
    await seedPending([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 1000, deleted: false, status: 'completed' },
    ]);

    await replaceAllRecords([
      { recordId: SLOT, recordType: 'workoutsession', clientTs: 7000, deleted: true },
    ]);

    const raw = await getRaw(SLOT);
    expect(raw.deleted).toBe(false);
    expect(raw.clientTs).toBe(1000);
    expect(await readPendingIds()).toEqual([SLOT]);
  });
});

// med-ooeh — two devices deriving DIFFERENT fields of the gamificationjournal
// singleton both stamp `existing.clientTs + 1`. Strict-`>` LWW kept neither op,
// and the next real write dropped whatever only the loser derived. The journal's
// grow-only fields (keystones, seen_discoveries, traits) now merge on apply.
describe('gamificationjournal merges grow-only fields on apply (med-ooeh)', () => {
  const accountId = 'acct-ooeh';
  let ctx;
  let pulledOps;

  const seed = async (records) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        for (const r of records) tx.objectStore('records').put(r);
        tx.objectStore('sync_meta').put(5, 'localLastSeq');
        tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const getRaw = async (recordId) => {
    const db = await openDb();
    try {
      const tx = db.transaction('records', 'readonly');
      return await new Promise((resolve, reject) => {
        const req = tx.objectStore('records').get(recordId);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  const pull = async (recordType, record) => {
    const kData = ctx.kData;
    const { nonce, ct } = await encryptRecord({
      kData, accountId, recordType, recordId: record.recordId, seq: 6,
      plaintext: new TextEncoder().encode(JSON.stringify(record)),
    });
    pulledOps.push({
      seq: 6, record_type_tag: `${recordType}:${record.recordId}`,
      nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)),
    });
    await pullOnOpen(ctx);
  };

  const KEYSTONE = { id: 'exp-1', kind: 'experiment', earned_at: 111 };
  const TRAIT = { steady: { earned_at: 222 } };

  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    pulledOps = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        const ops = pulledOps.splice(0, pulledOps.length);
        return new Response(JSON.stringify({ ops, next: false }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a TIE keeps both devices\' derived fields instead of neither', async () => {
    // This device appended a keystone at base+1; the peer stamped a trait at base+1.
    await seed([{
      recordId: 'journal', recordType: 'gamificationjournal', clientTs: 5001, deleted: false,
      keystones: [KEYSTONE], traits: {}, seen_discoveries: ['d1'],
    }]);

    await pull('gamificationjournal', {
      recordId: 'journal', clientTs: 5001, deleted: false,
      keystones: [], traits: TRAIT, seen_discoveries: ['d1', 'd2'],
    });

    const raw = await getRaw('journal');
    expect(raw.clientTs).toBe(5001);
    expect(raw.keystones).toEqual([KEYSTONE]);
    expect(raw.traits).toEqual(TRAIT);
    expect(raw.seen_discoveries).toEqual(['d1', 'd2']);
  });

  it('a NEWER blob that never saw a keystone wins its fields but keeps the keystone', async () => {
    await seed([{
      recordId: 'journal', recordType: 'gamificationjournal', clientTs: 5001, deleted: false,
      keystones: [KEYSTONE], chapter: { theme_id: 'old', started_at: 1 },
    }]);

    await pull('gamificationjournal', {
      recordId: 'journal', clientTs: 9000, deleted: false,
      keystones: [], chapter: null, closed_chapters: [{ theme_id: 'old' }], traits: TRAIT,
    });

    const raw = await getRaw('journal');
    expect(raw.clientTs).toBe(9000);
    expect(raw.chapter).toBeNull(); // scalar fields stay plain LWW
    expect(raw.closed_chapters).toEqual([{ theme_id: 'old' }]);
    expect(raw.traits).toEqual(TRAIT);
    expect(raw.keystones).toEqual([KEYSTONE]);
  });

  const seedPendingJournal = async (record) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'pending'], 'readwrite');
        tx.objectStore('records').put(record);
        tx.objectStore('pending').put({ recordId: record.recordId, recordType: record.recordType });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  it('a compaction re-bootstrap folds the snapshot\'s keystone under a pending journal overlay', async () => {
    // The op that carried the keystone was compacted, so the snapshot is the
    // only place it still exists.
    await seedPendingJournal({
      recordId: 'journal', recordType: 'gamificationjournal', clientTs: 5001, deleted: false,
      keystones: [], traits: TRAIT, chapter: null,
    });

    await replaceAllRecords([{
      recordId: 'journal', recordType: 'gamificationjournal', clientTs: 5001, deleted: false,
      keystones: [KEYSTONE], traits: {}, chapter: { theme_id: 'snap', started_at: 1 },
    }]);

    const raw = await getRaw('journal');
    expect(raw.clientTs).toBe(5001);
    expect(raw.chapter).toBeNull(); // the pending overlay's scalars stand
    expect(raw.traits).toEqual(TRAIT);
    expect(raw.keystones).toEqual([KEYSTONE]);
  });

  it('a floored pending journal still loses to the snapshot, but its grow-only fields survive', async () => {
    await seedPendingJournal({
      recordId: 'journal', recordType: 'gamificationjournal', clientTs: 0, deleted: false,
      keystones: [KEYSTONE],
    });

    await replaceAllRecords([{
      recordId: 'journal', recordType: 'gamificationjournal', clientTs: 7000, deleted: false,
      keystones: [], traits: TRAIT,
    }]);

    const raw = await getRaw('journal');
    expect(raw.clientTs).toBe(7000);
    expect(raw.traits).toEqual(TRAIT);
    expect(raw.keystones).toEqual([KEYSTONE]);
  });

  it('other record types keep strict LWW: a tie still applies nothing', async () => {
    await seed([{ recordId: 'note-1', recordType: 'note', clientTs: 5001, deleted: false, text: 'mine' }]);

    await pull('note', { recordId: 'note-1', clientTs: 5001, deleted: false, text: 'theirs' });

    expect((await getRaw('note-1')).text).toBe('mine');
  });
});

// med-wi09.11 — intake rows merge by the semantic reducer (mergeIntake), not by
// clientTs, on local writes, pulled ops and pending-vs-snapshot alike.
describe('intake rows merge by rev / via / acted_at, not clientTs (med-wi09.11)', () => {
  const id = 'intake-1-1767225600';
  const base = {
    recordId: id, recordType: 'intake', deleted: false, medication_id: 1,
    scheduled_at: '2026-01-01T00:00:00.000Z', snoozed_until: null, source: 'schedule',
  };
  const row = (fields) => ({ ...base, ...fields });
  const TAP = row({ clientTs: 9000, status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z', rev: 1, via: 'telegram', acted_at: '2026-01-01T04:00:00.000Z' });
  const UNDO = row({ clientTs: 2000, status: 'UNTAKEN', taken_at: null, rev: 2, via: 'app', acted_at: '2026-01-01T01:00:00.000Z' });
  const SKIP = row({ clientTs: 1000, status: 'SKIPPED', taken_at: null, rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z' });

  let ctx;
  let pulledOps;
  let seq;

  const seed = async (records, pending = []) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta', 'pending'], 'readwrite');
        for (const r of records) tx.objectStore('records').put(r);
        for (const r of pending) tx.objectStore('pending').put({ recordId: r.recordId, recordType: r.recordType });
        tx.objectStore('sync_meta').put(5, 'localLastSeq');
        tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  const getRaw = async (store = 'records', op = (s) => s.get(id)) => {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const req = op(db.transaction(store, 'readonly').objectStore(store));
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  // aadSeq: the seq the writing client predicted (the AAD binds it), when the
  // server assigned a different one.
  const pull = async (record, { aadSeq } = {}) => {
    seq += 1;
    const { recordType, ...body } = record;
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType, recordId: record.recordId, seq: aadSeq ?? seq,
      plaintext: new TextEncoder().encode(JSON.stringify(body)),
    });
    pulledOps.push({
      seq, record_type_tag: `${recordType}:${record.recordId}`,
      nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)),
    });
    await pullOnOpen(ctx);
  };

  // Device-independent: what one device ends with after holding `local` and
  // pulling `incoming`.
  const converge = async (local, incoming) => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    seq = 5;
    await seed([local]);
    await pull(incoming);
    const out = await getRaw();
    delete out.clientTs;
    return out;
  };

  beforeEach(async () => {
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    pulledOps = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        const ops = pulledOps.splice(0, pulledOps.length);
        return new Response(JSON.stringify({ ops, next: false }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        return new Response(JSON.stringify({ assigned: ops.map(() => (seq += 1)) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a stale tap drained after a correction loses on both devices', async () => {
    // Device A holds the undo and pulls the tap (newer clientTs, lower rev).
    const a = await converge(UNDO, TAP);
    // Device B drained the tap and pulls the undo (older clientTs).
    const b = await converge(TAP, UNDO);
    expect(a).toMatchObject({ status: 'UNTAKEN', rev: 2, via: 'app' });
    expect(b).toEqual(a);
  });

  it('an equal-rev reminder callback vs an in-app Skip: Skip wins, whatever the order', async () => {
    const tap = { ...TAP, clientTs: 500 };
    const a = await converge(SKIP, tap);
    const b = await converge(tap, SKIP);
    expect(a.status).toBe('SKIPPED');
    expect(b).toEqual(a);
  });

  it('two explicit equal-rev edits tie deterministically and the row is flagged', async () => {
    const early = row({ clientTs: 7000, status: 'SKIPPED', taken_at: null, rev: 2, via: 'app', acted_at: '2026-01-01T02:00:00.000Z' });
    const late = row({ clientTs: 3000, status: 'TAKEN', taken_at: '2026-01-01T00:20:00.000Z', rev: 2, via: 'mcp', acted_at: '2026-01-01T03:00:00.000Z' });
    const a = await converge(early, late);
    const b = await converge(late, early);
    expect(a).toMatchObject({ status: 'TAKEN', via: 'mcp', conflict: { status: 'SKIPPED', via: 'app' } });
    expect(b).toEqual(a);
  });

  it('two devices taking the same dose at equal rev converge with no conflict flag', async () => {
    const take = (via, at) => row({ clientTs: 1, status: 'TAKEN', taken_at: `2026-01-01T0${at}:00:00.000Z`, rev: 1, via, acted_at: `2026-01-01T0${at}:00:00.000Z` });
    const [phone, laptop] = [take('app', 1), take('mcp', 2)];
    const a = await converge(phone, laptop);
    expect(a).toMatchObject({ status: 'TAKEN', via: 'mcp' });
    expect(a.conflict).toBeUndefined();
    expect(await converge(laptop, phone)).toEqual(a);
  });

  it('three tied explicit edits converge on one flag whatever the arrival order', async () => {
    const e = (status, via, at) => row({ clientTs: 1, status, taken_at: null, rev: 2, via, acted_at: `2026-01-01T0${at}:00:00.000Z` });
    const [A, B, C] = [e('SKIPPED', 'app', 1), e('TAKEN', 'app', 2), e('UNTAKEN', 'mcp', 3)];
    const abc = await converge(A, B);
    await pull(C);
    const one = await getRaw();
    await converge(C, B);
    await pull(A);
    const two = await getRaw();
    delete one.clientTs;
    delete two.clientTs;
    expect(abc.conflict.status).toBe('SKIPPED');
    expect(one).toMatchObject({ status: 'UNTAKEN', conflict: { status: 'TAKEN' } });
    expect(two).toEqual(one);
  });

  it('a snooze merges on its own snoozed_at branch and never changes status', async () => {
    const snoozed = row({ clientTs: 9500, status: 'PENDING', taken_at: null, snoozed_until: '2026-01-01T00:20:00.000Z', snoozed_at: '2026-01-01T00:10:00.000Z' });
    const a = await converge(SKIP, snoozed);
    expect(a).toMatchObject({ status: 'SKIPPED', rev: 1, snoozed_until: '2026-01-01T00:20:00.000Z' });
    expect(await converge(snoozed, SKIP)).toEqual(a);
  });

  // bd med-4j49: the act snooze on a never-acted dose (rev 0, newer clientTs)
  // racing a take on another device — the take wins on both, the snooze rides along.
  it('a concurrent act snooze and take converge to taken on both devices', async () => {
    const snoozed = row({ clientTs: 9500, status: 'PENDING', taken_at: null, rev: 0, via: 'app', tz: 'UTC', snoozed_until: '2026-01-01T00:20:00.000Z', snoozed_at: '2026-01-01T00:10:00.000Z' });
    const a = await converge(snoozed, TAP);
    expect(a).toMatchObject({ status: 'TAKEN', rev: 1, taken_at: TAP.taken_at, snoozed_until: '2026-01-01T00:20:00.000Z' });
    expect(await converge(TAP, snoozed)).toEqual(a);
  });

  it('a tombstone never resurrects — not by a pulled op, not by a local write', async () => {
    const tomb = { recordId: id, recordType: 'intake', clientTs: 100, deleted: true };
    expect((await converge(tomb, { ...UNDO, rev: 9, clientTs: 99999 })).deleted).toBe(true);

    await recordsPort(ctx).put('intake', row({ clientTs: 1, status: 'TAKEN', rev: 5, via: 'app' }));
    expect((await getRaw()).deleted).toBe(true);
  });

  it('a local write the reducer rules stale is not written or queued', async () => {
    await converge(UNDO, UNDO);
    const stored = await writeRecord(ctx, 'intake', { ...TAP, clientTs: 1 });
    expect(stored).toMatchObject({ status: 'UNTAKEN', rev: 2 });
    expect((await getRaw()).status).toBe('UNTAKEN');
  });

  // Recovery acceptance (epic med-wi09, Socrates 3511): an old tab's queued
  // write has no rev. Re-posted after reload it is legacy and never beats a v2
  // correction — not as a pulled op, not as a pending row meeting a snapshot.
  it('a legacy payload (no rev) re-posted after reload never beats a v2 correction', async () => {
    const legacy = row({ clientTs: 99999, status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z' });
    const pulled = await converge(UNDO, legacy);
    expect(pulled).toMatchObject({ status: 'UNTAKEN', rev: 2 });
    expect(await converge(legacy, UNDO)).toEqual(pulled);
    // A legacy TAKEN also loses to an equal-rev v2 action (rank) …
    expect((await converge(SKIP, legacy)).status).toBe('SKIPPED');

    // … and as a pending row under a snapshot that carries the correction, it
    // leaves the queue instead of overlaying it.
    await seed([legacy], [legacy]);
    await replaceAllRecords([UNDO]);
    expect(await getRaw()).toMatchObject({ status: 'UNTAKEN', rev: 2 });
    expect(await getRaw('pending', (s) => s.getAll())).toEqual([]);
  });

  // HIGH-1 (bd med-wi09.12): intake is out of the 426 gate, so an old bundle
  // keeps streaming its PENDING placeholders (no rev → rev 0) and its own
  // TAKENs (no rev → rev 1) next to a v2 device's actions. A placeholder never
  // un-takes or un-skips anything, in either arrival order; a legacy TAKEN
  // beats a placeholder and a v2 snooze-only row (rev 0) alike.
  it('an old bundle\'s PENDING placeholders never un-take a v2 action, and its TAKEN beats them', async () => {
    const placeholder = row({ clientTs: 99999, status: 'PENDING', taken_at: null });
    const v2Take = row({ clientTs: 10, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z' });
    const a = await converge(v2Take, placeholder);
    expect(a).toMatchObject({ status: 'TAKEN', rev: 1, via: 'app' });
    expect(await converge(placeholder, v2Take)).toEqual(a);
    expect((await converge(SKIP, placeholder)).status).toBe('SKIPPED');
    expect((await converge(UNDO, placeholder)).status).toBe('UNTAKEN');

    const legacyTake = row({ clientTs: 5, status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z' });
    const b = await converge(placeholder, legacyTake);
    expect(b).toMatchObject({ status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z' });
    expect(b.rev).toBeUndefined(); // the reducer never writes rev into a legacy row
    expect(await converge(legacyTake, placeholder)).toEqual(b);
    const v2Snooze = row({ clientTs: 50, status: 'PENDING', taken_at: null, rev: 0, via: 'app', snoozed_until: '2026-01-01T00:20:00.000Z', snoozed_at: '2026-01-01T00:10:00.000Z' });
    expect((await converge(v2Snooze, legacyTake)).status).toBe('TAKEN');
    expect((await converge(legacyTake, v2Snooze)).status).toBe('TAKEN');
  });

  // bd med-wi09.23 (Socrates 5626, intake twin of med-0xad.9 H): an
  // acknowledged TAKEN, an empty queue, a reconnect that bootstraps from an old
  // bundle's compacted snapshot holding its newer PENDING placeholder.
  it('an acknowledged TAKEN survives an old-compaction bootstrap and is queued once as a repair', async () => {
    const v2Take = row({ clientTs: 10, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z' });
    const placeholder = row({ clientTs: 99999, status: 'PENDING', taken_at: null, rev: 0 });
    await converge(v2Take, v2Take);
    await replaceAllRecords([placeholder], { reduceAcked: true });
    const kept = await getRaw();
    expect(kept).toMatchObject({ status: 'TAKEN', rev: 1, via: 'app' });
    expect(kept.clientTs).toBeGreaterThan(99999);
    expect((await getRaw('pending', (s) => s.getAll())).map((p) => p.recordId)).toEqual([id]);
  });

  // mergeIntake can return a merge of both rows: the snapshot's TAKEN wins,
  // the acknowledged local snooze rides along, and the merge is repaired.
  it('a bootstrap keeps an acknowledged snooze riding on the snapshot\'s TAKEN and repairs the merge', async () => {
    const snoozed = row({ clientTs: 50, status: 'PENDING', taken_at: null, rev: 0, via: 'app', snoozed_until: '2026-01-01T00:20:00.000Z', snoozed_at: '2026-01-01T00:10:00.000Z' });
    const v2Take = row({ clientTs: 500, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z' });
    await converge(snoozed, snoozed);
    await replaceAllRecords([v2Take], { reduceAcked: true });
    const kept = await getRaw();
    expect(kept).toMatchObject({ status: 'TAKEN', rev: 1, snoozed_until: '2026-01-01T00:20:00.000Z' });
    expect(kept.clientTs).toBeGreaterThan(500);
    expect((await getRaw('pending', (s) => s.getAll())).map((p) => p.recordId)).toEqual([id]);
  });

  // Only live acknowledged intake rows are reduced (breakage F1): a local
  // tombstone against a live snapshot copy is what an old tab's restore looks
  // like, so the snapshot stands; a snapshot tombstone still wins.
  it('a bootstrap replaces an acknowledged tombstone with a live snapshot row, and takes a snapshot tombstone', async () => {
    const tomb = { recordId: id, recordType: 'intake', clientTs: 100, deleted: true };
    const live = row({ clientTs: 500, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z' });
    await converge(tomb, tomb);
    await replaceAllRecords([live], { reduceAcked: true });
    expect(await getRaw()).toMatchObject({ deleted: false, status: 'TAKEN', clientTs: 500 });
    expect(await getRaw('pending', (s) => s.getAll())).toEqual([]);

    await converge(live, live);
    await replaceAllRecords([tomb], { reduceAcked: true });
    expect(await getRaw()).toMatchObject({ deleted: true, clientTs: 100 });
    expect(await getRaw('pending', (s) => s.getAll())).toEqual([]);
  });

  it('no repair when the reducer and clientTs agree, on bootstrap or on a pull', async () => {
    const placeholder = row({ clientTs: 10, status: 'PENDING', taken_at: null, rev: 0 });
    const v2Take = row({ clientTs: 500, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z' });
    await converge(placeholder, placeholder);
    await replaceAllRecords([v2Take], { reduceAcked: true });
    expect(await getRaw()).toMatchObject({ status: 'TAKEN', clientTs: 500 });
    expect(await getRaw('pending', (s) => s.getAll())).toEqual([]);

    await converge(v2Take, v2Take);
    const posts = () => fetch.mock.calls.filter(([u, init]) => String(u) === '/api/sync/ops' && init?.method === 'POST').length;
    const before = posts();
    await pull({ ...UNDO, clientTs: 900 });
    expect(await getRaw()).toMatchObject({ status: 'UNTAKEN', rev: 2, clientTs: 900 });
    expect(posts()).toBe(before);
    // Contrast: a newer stale tap pulled over the undo is repaired and posted.
    await pull({ ...TAP, clientTs: 5000 });
    expect(await getRaw()).toMatchObject({ status: 'UNTAKEN', rev: 2 });
    expect((await getRaw()).clientTs).toBeGreaterThan(5000);
    expect(posts()).toBe(before + 1);
  });

  // HIGH-3 (Archie 4100): an op's AAD binds the seq the old client PREDICTED.
  // For [medication@6, intake@7] a server that stored only the intake would
  // put it at 6, and no device could read it — which is why a gated batch is
  // refused whole (TestSyncAPI_LedgerCutAndWriterGate pins the server side).
  // An intake-only batch lands at its predicted seqs; posted twice, a v2 device
  // reads one row, taken.
  it('an old bundle\'s intake op reads only at its predicted seq; an intake-only repost is one taken row', async () => {
    const legacyTake = row({ clientTs: 5, status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z' });
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    seq = 5;
    await seed([]);
    // A partial append: predicted 7, assigned 6 — unreadable, skipped.
    await pull(legacyTake, { aadSeq: 7 });
    expect(await getRaw()).toBeNull();
    // The intake-only retry, assigned what it predicted, twice.
    await pull(legacyTake);
    await pull({ ...legacyTake, clientTs: 6 });
    const rows = (await getRaw('records', (s) => s.getAll())).filter((r) => r.recordId === id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'TAKEN', taken_at: '2026-01-01T00:10:00.000Z', deleted: false });
  });
});

describe('replaceAllRecords(fn) computes its set inside the records lock (med-o7zq.38)', () => {
  // A merge import reads the store, merges, and replaces. A write landing
  // between the read and the clear would be in neither the merged set nor the
  // pending overlay, so it would be reverted. With the read inside the lock,
  // the write queues behind the replace instead.
  const readStore = async (name) => {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction(name, 'readonly').objectStore(name).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('a write issued during the merge survives it, and only the pending rows read are dropped', async () => {
    const ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    await writeRecord(ctx, 'weight', { recordId: 'weight-1', weight: 80 });
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'hi' });
    let late;
    await replaceAllRecords((here) => {
      late = writeRecord(ctx, 'weight', { recordId: 'weight-late', weight: 55 });
      return { records: [...here, { recordType: 'weight', recordId: 'weight-0', clientTs: 9, deleted: false, weight: 90 }], dropPendingIds: new Set(['weight-1']) };
    });
    await late;
    const ids = (await readStore('records')).map((r) => r.recordId).sort();
    expect(ids).toEqual(['note-1', 'weight-0', 'weight-1', 'weight-late']);
    expect((await readStore('pending')).map((p) => p.recordId).sort()).toEqual(['note-1', 'weight-late']);
  });

  // bd med-y5xo: another tab marked the store incomplete meanwhile.
  it('a merge that replaces nothing leaves the queue whole', async () => {
    const ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    await writeRecord(ctx, 'weight', { recordId: 'weight-1', weight: 80 });
    const db = await openDb();
    const tx = db.transaction('sync_meta', 'readwrite');
    tx.objectStore('sync_meta').put(1, 'integrityErrors');
    tx.objectStore('sync_meta').put(7, 'lastSnapshotSeq');
    await new Promise((resolve) => { tx.oncomplete = resolve; });
    db.close();
    expect(await replaceAllRecords((here) => ({ records: here, dropPendingIds: new Set(['weight-1']) }), { armImport: true })).toBe(false);
    expect((await readStore('pending')).map((p) => p.recordId)).toEqual(['weight-1']);
  });

  it('a row another tab writes right before the rows are read keeps what the merge adds to it', async () => {
    const real = IDBDatabase.prototype.transaction;
    let written = false;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function transaction(stores, mode, ...rest) {
      if (!written && mode === 'readonly' && [stores].flat().includes('records')) {
        written = true;
        const tx = real.call(this, ['records', 'pending'], 'readwrite');
        tx.objectStore('records').put({ recordType: 'vitalsday', recordId: 'day-1', clientTs: 1751000000000, deleted: false, samples: ['tab'] });
        tx.objectStore('pending').put({ recordId: 'day-1', recordType: 'vitalsday', token: 'tab-b' });
      }
      return real.call(this, stores, mode, ...rest);
    });
    try {
      await replaceAllRecords((here) => ({
        records: here.map((r) => ({ ...r, samples: [...r.samples, 'file'] })), dropPendingIds: new Set(['day-1']),
      }));
    } finally {
      spy.mockRestore();
    }
    expect(written).toBe(true);
    expect((await readStore('records')).map((r) => r.samples)).toEqual([['tab', 'file']]);
    expect(await readStore('pending')).toEqual([]);
  });
});

// bd med-wi09.12 R3-1: two tabs share one IndexedDB store but each keeps its own
// memo and write journal. A take written in the other tab (another window, the
// MCP/voice responder, a Telegram drain) must reach this tab's raw memo and
// journal, or the projection cache keeps showing the dose due here. Two
// sync.js instances over one store stand in for the two tabs.
describe('a write in another tab reaches this tab\'s memo and journal (med-wi09.12 R3-1)', () => {
  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('the other tab\'s take shows up in listRaw and changesSince without a reload', async () => {
    const ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    const id = 'intake-1-1767225600';
    const base = { recordId: id, deleted: false, medication_id: 1, scheduled_at: '2026-01-01T00:00:00.000Z', snoozed_until: null, source: 'schedule' };
    await writeRecord(ctx, 'intake', { ...base, clientTs: 1, status: 'PENDING', taken_at: null });
    const here = recordsPort(ctx);
    const { token } = here.changesSince('intake');
    expect((await here.listRaw('intake')).map((r) => r.status)).toEqual(['PENDING']); // now memoized

    vi.resetModules();
    const otherTab = await import('../sync.js');
    await otherTab.writeRecord(ctx, 'intake', {
      ...base, clientTs: 2, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z', rev: 1, via: 'app', acted_at: '2026-01-01T00:05:00.000Z',
    });
    await new Promise((resolve) => setTimeout(resolve, 0)); // the announcement lands a task later

    expect(here.changesSince('intake', token).ids).toEqual([id]);
    expect((await here.listRaw('intake')).map((r) => r.status)).toEqual(['TAKEN']);
  });
});

// Round 4 (LOW-7): an eb4b97ea tab next to a v2 tab writes straight into the
// shared records store and announces nothing (its pulled echo writes nothing
// here either). The memos drop when this page comes back into use, and the
// intake projection's fingerprint then rebuilds (cloud.shim-contract.meds).
describe('an old tab\'s unannounced write shows once the page is back in use (med-wi09.12 LOW-7)', () => {
  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['focus', 'visibilitychange', 'pageshow'])('%s drops the raw memo', async (type) => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.resetModules();
    const tab = await import('../sync.js');
    const ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    const id = 'intake-1-1767225600';
    const base = { recordId: id, deleted: false, medication_id: 1, scheduled_at: '2026-01-01T00:00:00.000Z', snoozed_until: null, source: 'schedule', taken_at: null };
    await tab.writeRecord(ctx, 'intake', { ...base, clientTs: 1, status: 'PENDING' });
    const port = tab.recordsPort(ctx);
    expect((await port.listRaw('intake')).map((r) => r.status)).toEqual(['PENDING']);

    // The old tab's TAKEN, straight into the shared records store.
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('records', 'readwrite');
      tx.objectStore('records').put({ ...base, recordType: 'intake', clientTs: 2, status: 'TAKEN', taken_at: '2026-01-01T00:05:00.000Z' });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    expect((await port.listRaw('intake')).map((r) => r.status)).toEqual(['PENDING']); // memo, until …

    const event = new Event(type);
    if (type === 'pageshow') Object.defineProperty(event, 'persisted', { value: true });
    (type === 'visibilitychange' ? doc : win).dispatchEvent(event);
    expect((await port.listRaw('intake')).map((r) => r.status)).toEqual(['TAKEN']);
  });
});

// bd med-0xad.9 F/G: a sleep day row (sleep-hk-<day>) merges by fullness, not
// clientTs, and the merging device repairs the clientTs order so older
// bundles and the compaction floor agree. Ledger rows stay LWW; a tombstone
// wins either side.
describe('sleep day rows merge by fullness and repair the clientTs order (med-0xad.9)', () => {
  const DAY = 'sleep-hk-2026-10-02';
  const day = (total, clientTs, extra = {}) => ({
    recordId: DAY, recordType: 'sleep', clientTs, deleted: false, start_time: '2026-10-01T21:00:00Z',
    end_time: '2026-10-02T05:00:00Z', timezone_offset: -120, day: '2026-10-02', total_minutes: total,
    source: 'miband', source_id: '2026-10-02', ...extra,
  });
  const session = (id, total, clientTs) => ({
    recordId: id, recordType: 'sleep', clientTs, deleted: false, start_time: '2026-10-01T21:00:00Z',
    end_time: '2026-10-02T05:00:00Z', timezone_offset: -120, day: '2026-10-02', total_minutes: total,
  });
  const tomb = (id, clientTs) => ({ recordId: id, recordType: 'sleep', clientTs, deleted: true });

  let ctx;
  let pulledOps;
  let posted;
  let seq;
  let snapshotBody;

  const wipe = async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  };
  const seed = async (records, pending = []) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta', 'pending'], 'readwrite');
        for (const r of records) tx.objectStore('records').put(r);
        for (const r of pending) tx.objectStore('pending').put({ recordId: r.recordId, recordType: r.recordType });
        tx.objectStore('sync_meta').put(5, 'localLastSeq');
        tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  const getAll = async (store) => {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  const row = async (id) => (await getAll('records')).find((r) => r.recordId === id);
  const pull = async (...records) => {
    for (const record of records) {
      seq += 1;
      const { recordType, ...body } = record;
      const { nonce, ct } = await encryptRecord({
        kData: ctx.kData, accountId, recordType, recordId: record.recordId, seq,
        plaintext: new TextEncoder().encode(JSON.stringify(body)),
      });
      pulledOps.push({ seq, record_type_tag: `${recordType}:${record.recordId}`, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });
    }
    await pullOnOpen(ctx);
  };

  beforeEach(async () => {
    await wipe();
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    pulledOps = [];
    posted = [];
    seq = 5;
    snapshotBody = null;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return snapshotBody ? new Response(snapshotBody, { status: 200 }) : new Response(null, { status: 204 });
      if (u === '/api/sync/snapshot' && init?.method === 'POST') return new Response('{}', { status: 200 });
      if (u.startsWith('/api/sync/ops?')) {
        const ops = pulledOps.splice(0, pulledOps.length);
        const snap = snapshotBody ? { snapshot_seq: JSON.parse(snapshotBody).snapshot_seq } : {};
        return new Response(JSON.stringify({ ops, next: false, ...snap }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        posted.push(...ops.map((o) => o.record_type_tag));
        return new Response(JSON.stringify({ assigned: ops.map(() => (seq += 1)) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('mergeSleep folds to the same row, body and clientTs, in every arrival order', () => {
    const days = [
      day(450, 100, { notes: 'X' }), day(450, 300, { notes: 'X' }), day(450, 200, { notes: 'Y' }), // Argus' repro
      day(40, 400), day(450, 200, { notes: 'Z' }), tomb(DAY, 50), tomb(DAY, 60),
    ];
    const sessions = [session('sleep-1', 450, 10), session('sleep-1', 470, 5), session('sleep-1', 460, 5), session('sleep-1', 450, 30), tomb('sleep-1', 1)];
    const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    const triples = (xs) => xs.flatMap((a, i) => xs.slice(i + 1).flatMap((b, j) => xs.slice(i + j + 2).map((c) => [a, b, c])));
    for (const set of [days, sessions]) {
      for (const t of [...triples(set), set]) {
        const results = new Set(perms(t).map((p) => JSON.stringify(p.reduce((acc, r) => mergeSleep(acc, r), null))));
        expect(results.size, JSON.stringify(t)).toBe(1);
      }
    }
    expect(mergeSleep(day(40, 200), day(450, 100)).total_minutes).toBe(450); // fuller beats newer
    expect(mergeSleep(session('sleep-1', 470, 5), session('sleep-1', 450, 10)).total_minutes).toBe(450); // a ledger row is LWW
  });

  // (f) Socrates 5624: A (#1413) imported S1=450, wrote day=450 at t=100 and
  // tombstoned S1; B (.9) imported S2=40, wrote day=40 at t=200. Both orders.
  it('the five-step mixed-version interleaving ends at 450 on both devices, with one repair', async () => {
    // B holds its own state and pulls A's.
    await seed([session('sleep-2', 40, 150), day(40, 200)]);
    await pull(session('sleep-1', 450, 90), day(450, 100), tomb('sleep-1', 101));
    const b = await row(DAY);
    expect(b.total_minutes).toBe(450);
    expect(b.clientTs).toBeGreaterThan(200); // out-stamps 40 for LWW clients and the floor
    expect(posted).toEqual([`sleep:${DAY}`]);
    expect((await row('sleep-2')).deleted).toBe(false);
    expect((await row('sleep-1')).deleted).toBe(true);
    // The repair echoing back (or a peer's identical repair) writes nothing.
    await pull({ ...b, clientTs: b.clientTs + 7 });
    expect(posted).toEqual([`sleep:${DAY}`]);
    expect((await row(DAY)).total_minutes).toBe(450);

    // A (as a .9 device) holds its state and pulls B's.
    await wipe();
    posted = [];
    seq = 5;
    await seed([tomb('sleep-1', 101), day(450, 100)]);
    await pull(session('sleep-2', 40, 150), day(40, 200));
    const a = await row(DAY);
    expect(a.total_minutes).toBe(450);
    expect(a.clientTs).toBeGreaterThan(200);
    expect(posted).toEqual([`sleep:${DAY}`]);
    const strip = ({ clientTs, ...r }) => r;
    expect(strip(a)).toEqual(strip(b));
  });

  // (h)
  it('a day-row tombstone beats a fuller, newer live incoming row', async () => {
    await seed([tomb(DAY, 100)]);
    await pull(day(480, 900));
    expect((await row(DAY)).deleted).toBe(true);
  });

  // (g)
  it('a fuller pending day row keeps winning over a snapshot copy and out-stamps it', async () => {
    const mine = day(450, 100);
    await seed([mine], [mine]);
    await replaceAllRecords([day(40, 200)]);
    const kept = await row(DAY);
    expect(kept.total_minutes).toBe(450);
    expect(kept.clientTs).toBeGreaterThan(200);
    expect((await getAll('pending')).map((p) => p.recordId)).toEqual([DAY]);
  });

  // (g') Socrates 5626: an acknowledged 450, an empty queue, a reconnect that
  // bootstraps from an old client's compacted snapshot holding 40 and S1's tombstone.
  it('an acknowledged fuller day row survives a compaction bootstrap and is queued once as a repair', async () => {
    await seed([session('sleep-1', 450, 90), day(450, 100)]);
    const snap = [day(40, 200), tomb('sleep-1', 101)];
    const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId, snapshotSeq: 10, plaintext: new TextEncoder().encode(JSON.stringify(snap)) });
    snapshotBody = JSON.stringify({ snapshot_seq: 10, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });
    seq = 10; // the server's head is the snapshot
    await pullOnOpen(ctx);
    const kept = await row(DAY);
    expect(kept.total_minutes).toBe(450);
    expect(kept.clientTs).toBeGreaterThan(200);
    expect((await row('sleep-1')).deleted).toBe(true);
    expect(posted).toEqual([`sleep:${DAY}`]);
  });

  // Breakage review F2: a ledger row is plain LWW, tombstones included, on both repair paths.
  it('a newer live ledger row over a local ledger tombstone is stored, with no repair', async () => {
    await seed([tomb('sleep-1', 100)]);
    await pull(session('sleep-1', 450, 300));
    expect(await row('sleep-1')).toMatchObject({ deleted: false, clientTs: 300, total_minutes: 450 });
    expect(posted).toEqual([]);
    expect(await getAll('pending')).toEqual([]);
  });

  it('a snapshot holding a live ledger row against an acknowledged local ledger tombstone takes the snapshot, no repair', async () => {
    await seed([tomb('sleep-1', 100)]);
    const snap = [session('sleep-1', 450, 90)];
    const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId, snapshotSeq: 10, plaintext: new TextEncoder().encode(JSON.stringify(snap)) });
    snapshotBody = JSON.stringify({ snapshot_seq: 10, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });
    seq = 10;
    await pullOnOpen(ctx);
    expect(await row('sleep-1')).toMatchObject({ deleted: false, total_minutes: 450 });
    expect(posted).toEqual([]);
  });

  it('a peer\'s full-vault import this device never saw (bump compacted away) replaces, no repair', async () => {
    await seed([day(450, 100), tomb('sleep-2', 50)]);
    const bump = { recordId: '__vault_import_bump__', recordType: 'importbump', clientTs: 300, deleted: true };
    const snap = [day(40, 200), session('sleep-2', 40, 150), bump];
    const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId, snapshotSeq: 10, plaintext: new TextEncoder().encode(JSON.stringify(snap)) });
    snapshotBody = JSON.stringify({ snapshot_seq: 10, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });
    seq = 10;
    await pullOnOpen(ctx);
    expect((await row(DAY)).total_minutes).toBe(40);
    expect((await row('sleep-2')).deleted).toBe(false);
    expect(posted).toEqual([]);
    // Once the bump is seen, a later compaction carrying it reduces as usual:
    // a fuller acknowledged day row is kept and queued once as a repair.
    await seed([day(450, 250)]);
    await replaceAllRecords([day(40, 200), bump], { reduceAcked: true });
    const kept = await row(DAY);
    expect(kept.total_minutes).toBe(450);
    expect(kept.clientTs).toBeGreaterThan(250);
    expect((await getAll('pending')).map((p) => p.recordId)).toEqual([DAY]);
  });

  it('an import replace keeps replace semantics for sleep', async () => {
    await seed([day(450, 100)]);
    await replaceAllRecords([day(40, 200)]);
    expect((await row(DAY)).total_minutes).toBe(40);
    expect(await getAll('pending')).toEqual([]);
  });
});

// bd med-wi09.19: two devices that floor the account zone before seeing each
// other hold two tzfloor bodies at clientTs 0, which strict-> LWW never
// converges. The reducer keeps the earliest `at` (then the smaller zone name)
// on every path, and re-stamps a winner LWW would drop so older bundles agree.
describe('tzfloor rows converge on the earliest floor (med-wi09.19)', () => {
  const floor = (timezone, at, clientTs = 0) => ({
    recordId: 'tzfloor', recordType: 'tzfloor', clientTs, deleted: false, timezone, at,
  });
  let ctx;
  let pulledOps;
  let posted;
  let seq;

  const getAll = async (store) => {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  const seed = async (records, pending = []) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta', 'pending'], 'readwrite');
        for (const r of records) tx.objectStore('records').put(r);
        for (const r of pending) tx.objectStore('pending').put({ recordId: r.recordId, recordType: r.recordType });
        tx.objectStore('sync_meta').put(5, 'localLastSeq');
        tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  const row = async () => (await getAll('records')).find((r) => r.recordId === 'tzfloor');
  const pull = async (record) => {
    seq += 1;
    const { recordType, ...body } = record;
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType, recordId: record.recordId, seq,
      plaintext: new TextEncoder().encode(JSON.stringify(body)),
    });
    pulledOps.push({ seq, record_type_tag: `${recordType}:${record.recordId}`, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) });
    await pullOnOpen(ctx);
  };

  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    pulledOps = [];
    posted = [];
    seq = 5;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) {
        return new Response(JSON.stringify({ ops: pulledOps.splice(0, pulledOps.length), next: false }), { status: 200 });
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        posted.push(...ops.map((o) => o.record_type_tag));
        return new Response(JSON.stringify({ assigned: ops.map(() => (seq += 1)) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('an earlier incoming floor replaces the local one and is re-stamped; a later one is ignored', async () => {
    await seed([floor('Europe/Berlin', 200)]);
    await pull(floor('America/New_York', 100));
    const won = await row();
    expect(won.timezone).toBe('America/New_York');
    expect(won.clientTs).toBeGreaterThan(0); // out-stamps the tie for LWW clients
    expect(posted).toEqual(['tzfloor:tzfloor']);

    await pull(floor('Europe/Berlin', 200));
    expect((await row()).timezone).toBe('America/New_York');
    expect(posted).toEqual(['tzfloor:tzfloor']);
  });

  it('the repaired copy coming back to the device that floored first is a no-op, nothing queued', async () => {
    await seed([floor('Europe/Berlin', 100)]);
    await pull(floor('Europe/Berlin', 100, 5000));
    expect(await row()).toMatchObject({ timezone: 'Europe/Berlin', clientTs: 0 });
    expect(await getAll('pending')).toEqual([]);
    expect(posted).toEqual([]);
  });

  // Argus r1 (3): the default gate on the real store is a pull in THIS page
  // load (pulledThisSession), not the persistent caught-up marker, so an
  // offline boot of a synced device never floors against a stale mirror.
  it('an offline boot of a synced device does not floor; the first pull of the session does', async () => {
    vi.resetModules();
    const fresh = await import('../sync.js');
    const { createApiRouter } = await import('../apishim.js');
    await seed([]);
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction('sync_meta', 'readwrite');
      tx.objectStore('sync_meta').put(1, 'tailCaughtUpAt'); // caught up in an earlier session
      tx.oncomplete = resolve;
    });
    db.close();
    expect(await fresh.hasCaughtUp()).toBe(true);
    let online = false;
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (!online) throw new TypeError('Failed to fetch');
      return realFetch(url, init);
    }));
    await fresh.pullOnOpen(ctx);
    const call = createApiRouter(ctx, { win: {}, timeZone: 'Europe/Berlin', effects: { scheduleReminderRecompute() {} } });
    expect(await call.floorTimeZone()).toBe(false);
    expect((await call('/api/settings')).timezone_source).toBe('device');
    expect(await row()).toBeUndefined();

    online = true;
    await fresh.pullOnOpen(ctx);
    expect(fresh.pulledThisSession()).toBe(true);
    // A local → cloud move pickup still pending (the shim's caughtUp false)
    // blocks the floor too (Argus r2).
    const moving = createApiRouter(ctx, {
      win: {}, timeZone: 'Europe/Berlin', effects: { scheduleReminderRecompute() {} }, caughtUp: async () => false,
    });
    expect(await moving.floorTimeZone()).toBe(false);
    expect(await row()).toBeUndefined();
    expect(await call.floorTimeZone()).toBe(true);
    expect((await call('/api/settings')).timezone_source).toBe('floor');
    expect(await row()).toMatchObject({ timezone: 'Europe/Berlin', clientTs: 0 });
  });

  it('equal `at` goes to the smaller zone name, whichever side holds it', async () => {
    await seed([floor('Europe/Berlin', 100)]);
    await pull(floor('America/New_York', 100));
    expect((await row()).timezone).toBe('America/New_York');
  });

  it('a pending floor meets a snapshot floor: the earlier one stands', async () => {
    await seed([floor('Europe/Berlin', 200)], [floor('Europe/Berlin', 200)]);
    await replaceAllRecords([floor('America/New_York', 100)]);
    expect((await row()).timezone).toBe('America/New_York');
    expect(await getAll('pending')).toEqual([]);

    await seed([floor('Europe/Berlin', 50)], [floor('Europe/Berlin', 50)]);
    await replaceAllRecords([floor('America/New_York', 100)]);
    const kept = await row();
    expect(kept.timezone).toBe('Europe/Berlin');
    expect(kept.clientTs).toBeGreaterThan(0);
  });
});

// bd med-yzag — records.update is the locked compare-and-merge the masked
// integrations PATCH writes through: fn runs on the raw row INSIDE
// withRecordsLock, so the row it checks is the row it replaces.
describe('records.update: locked compare-and-merge on the raw row (med-yzag)', () => {
  const accountId = 'acct-yzag';
  const ID = 'integrations';
  // Fixture credentials only.
  const rowA = { recordId: ID, recordType: 'integrations', clientTs: 5000, deleted: false,
    openai: { api_key: 'fixture-key-a', url: 'https://a.example/v1', model: 'm' } };
  const rowB = { ...rowA, openai: { api_key: 'fixture-key-b', url: 'https://b.example/v1', model: 'm' } };

  const seed = async (records) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'sync_meta'], 'readwrite');
        for (const r of records) tx.objectStore('records').put(r);
        for (const [k, v] of Object.entries({ localLastSeq: 5, lastSnapshotSeq: 0 })) tx.objectStore('sync_meta').put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  const readStore = async (name, key) => {
    const db = await openDb();
    try {
      const tx = db.transaction(name, 'readonly');
      return await new Promise((resolve, reject) => {
        const req = key === undefined ? tx.objectStore(name).getAll() : tx.objectStore(name).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  let ctx;
  let posted;
  beforeEach(async () => {
    dropCachedDb();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    posted = [];
    let assignNext = 6;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && !init?.method) return new Response(null, { status: 204 });
      if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        const { ops } = JSON.parse(init.body);
        posted.push(...ops.map((o) => o.record_type_tag));
        return new Response(JSON.stringify({ assigned: ops.map(() => assignNext++) }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${u} ${init?.method || 'GET'}`);
    }));
  });
  afterEach(async () => {
    await flushConfirmed(ctx).catch(() => {});
    vi.unstubAllGlobals();
  });

  it('fn sees a row that landed after the caller read, and resolves the stamped committed row', async () => {
    await seed([rowA]);
    const port = recordsPort(ctx);
    expect((await port.list('integrations'))[0].openai.url).toBe('https://a.example/v1');
    let seen = null;
    // Both queue on the records lock; the put lands first.
    const [, committed] = await Promise.all([
      port.put('integrations', { ...rowB, clientTs: 6000 }),
      port.update('integrations', ID, (existing) => {
        seen = existing;
        return { recordId: ID, clientTs: 1, deleted: false, openai: { ...existing.openai, model: 'edited' } };
      }),
    ]);
    expect(seen.openai.url).toBe('https://b.example/v1');
    // Stamped like put: above the row it replaced.
    expect(committed.clientTs).toBe(6001);
    expect(committed.recordType).toBe('integrations');
    expect(committed.openai).toEqual({ api_key: 'fixture-key-b', url: 'https://b.example/v1', model: 'edited' });
    expect(await readStore('records', ID)).toEqual(committed);
  });

  it('fn returning null writes nothing: no put, no pending row, no oplog op', async () => {
    await seed([rowA]);
    expect(await recordsPort(ctx).update('integrations', ID, () => null)).toBeNull();
    expect(await readStore('records', ID)).toEqual(rowA);
    expect(await readStore('pending')).toEqual([]);
    await flushConfirmed(ctx);
    expect(posted).toEqual([]);
  });

  it('a snapshot re-laying the row at the SAME clientTs with a different body makes the next masked save conflict', async () => {
    const { createSettingsDomain } = await import('../../../domain/settings.js');
    await seed([rowA]);
    const settings = createSettingsDomain({ records: recordsPort(ctx), now: () => 7000, timeZone: 'UTC' });
    const viewA = await settings.getIntegrations();
    await replaceAllRecords([rowB]);
    const res = await settings.patchIntegrations({ openai: { api_key: '***', url: 'https://a.example/v1', model: 'm' }, ifMatch: viewA });
    expect(res.conflict).toBe(true);
    expect(res.current.openai.url).toBe('https://b.example/v1');
    expect(JSON.stringify(res)).not.toContain('fixture-');
    expect(await readStore('records', ID)).toEqual(rowB);
    expect((await settings.readIntegrationsUnmasked()).openai).toMatchObject({ api_key: 'fixture-key-b', url: 'https://b.example/v1' });
  });
});

// bd med-nqgd — every read calls bootstrapIfNeeded; with no cursor and a failing
// snapshot GET, each read used to refetch (hundreds of GETs per render on a 5xx).
describe('an un-bootstrapped device backs off a failing snapshot read (med-nqgd)', () => {
  let ctx;
  let snapGets;
  let snapStatus;
  let now;

  beforeEach(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase('medtracker-cloud');
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    snapGets = 0;
    snapStatus = 503;
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) {
        snapGets++;
        if (snapStatus === 200) {
          const records = [{ recordId: 'bp-1', recordType: 'bp', clientTs: 1, deleted: false, systolic: 121 }];
          const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId, snapshotSeq: 7, plaintext: new TextEncoder().encode(JSON.stringify(records)) });
          return new Response(JSON.stringify({ snapshot_seq: 7, nonce: toBase64(nonce), ct: toBase64(ct) }), { status: 200 });
        }
        return new Response(null, { status: snapStatus });
      }
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const burst = (n = 20) => Promise.all(Array.from({ length: n }, () => listRecords(ctx, 'bp')));

  it('single-flights concurrent reads, skips inside the window, retries after it, and clears on success', async () => {
    await burst();
    expect(snapGets).toBe(1);
    await burst();
    expect(snapGets).toBe(1); // inside the 5 s window: no fetch
    now += 5_000;
    await burst();
    expect(snapGets).toBe(2); // window elapsed: one retry, window doubles to 10 s
    now += 5_000;
    await burst();
    expect(snapGets).toBe(2);
    now += 5_000;
    snapStatus = 200; // the server is back with the account's data
    const [bp] = await burst();
    expect(snapGets).toBe(3);
    expect(bp.map((r) => r.systolic)).toEqual([121]);
    expect((await getSyncStatus(ctx)).offline).toBe(false);
    await burst();
    expect(snapGets).toBe(3); // bootstrapped: no further snapshot GETs
  });

  it('pullOnOpen and a reconnect drain retry at once inside the window', async () => {
    await burst();
    expect(snapGets).toBe(1);
    await pullOnOpen(ctx);
    expect(snapGets).toBe(2);
    await requestDrain(ctx);
    expect(snapGets).toBe(3);
    snapStatus = 204;
    await requestDrain(ctx);
    expect(snapGets).toBe(4);
    await burst();
    expect(snapGets).toBe(4);
  });

  it('a forced open that joins a failing read-started bootstrap still makes its own attempt', async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    let entered;
    const fetchEntered = new Promise((r) => { entered = r; });
    const base = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/snapshot' && snapGets === 0) { snapGets++; entered(); await held; return new Response(null, { status: 503 }); }
      return base(url, init);
    }));
    const read = listRecords(ctx, 'bp');
    await fetchEntered;
    const open = pullOnOpen(ctx);
    snapStatus = 204; // the server recovered while the read's GET hung
    release();
    await Promise.all([read, open]);
    expect(snapGets).toBe(2);
    await burst();
    expect(snapGets).toBe(2); // the forced retry bootstrapped
  });

  const seedMeta = async (meta) => {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite');
        for (const [k, v] of Object.entries(meta)) tx.objectStore('sync_meta').put(v, k);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };

  it('a write inside the window bootstraps first once the server is back', async () => {
    await burst();
    expect(snapGets).toBe(1);
    snapStatus = 200;
    await writeRecord(ctx, 'bp', { recordId: 'bp-2', clientTs: 2, deleted: false, systolic: 130 }, ORIGIN_UI, { flush: false });
    expect(snapGets).toBe(2);
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-2', 'bp-1']);
  });

  it('a forced open that joins a rejected read-started bootstrap still makes its own attempt', async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    let entered;
    const fetchEntered = new Promise((r) => { entered = r; });
    const base = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url) === '/api/sync/snapshot' && snapGets === 0) {
        snapGets++; entered(); await held;
        return new Response('not json', { status: 200 }); // bootstrap's body parse rejects
      }
      return base(url, init);
    }));
    const read = listRecords(ctx, 'bp');
    await fetchEntered;
    const open = pullOnOpen(ctx);
    snapStatus = 204;
    release();
    await expect(read).rejects.toThrow();
    await open;
    expect(snapGets).toBe(2);
    await burst();
    expect(snapGets).toBe(2);
  });

  it('a stranded-import refusal does not extend the window, even with a stale offline flag', async () => {
    await burst(); // 503: offline set, 5 s window
    expect(snapGets).toBe(1);
    now += 5_000;
    await seedMeta({ forceSnapshotPending: true });
    await burst(); // refused without a fetch; offline still set from the 503
    expect(snapGets).toBe(1);
    await seedMeta({ forceSnapshotPending: false });
    now += 1;
    await burst(); // the window was not doubled to 10 s by the refusal
    expect(snapGets).toBe(2);
  });
});

describe('a bootstrap begun before a reset or DB drop lands nothing (med-7jgk)', () => {
  let ctx;
  let snapGets;
  let releaseOld;
  let oldEntered;

  const snapshot = async (seq, recordId) => {
    const records = [{ recordId, recordType: 'bp', clientTs: 1, deleted: false, systolic: seq }];
    const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId, snapshotSeq: seq, plaintext: new TextEncoder().encode(JSON.stringify(records)) });
    return new Response(JSON.stringify({ snapshot_seq: seq, nonce: toBase64(nonce), ct: toBase64(ct) }), { status: 200 });
  };

  const deleteDb = () => new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('medtracker-cloud');
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });

  const cursor = async () => {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction('sync_meta', 'readonly').objectStore('sync_meta').get('localLastSeq');
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    await deleteDb();
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    snapGets = 0;
    const held = new Promise((r) => { releaseOld = r; });
    let entered;
    oldEntered = new Promise((r) => { entered = r; });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) {
        snapGets++;
        // The first GET is the pre-wipe one: it hangs, then answers the older snapshot.
        if (snapGets === 1) { entered(); await held; return snapshot(7, 'bp-old'); }
        return snapshot(9, 'bp-new');
      }
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resetLocalSync: the re-bootstrap snapshot and cursor win over the old GET resolved last', async () => {
    const oldRead = listRecords(ctx, 'bp');
    await oldEntered;
    await resetLocalSync(ctx);
    expect(snapGets).toBe(2);
    releaseOld();
    await oldRead;
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-new']);
    expect(await cursor()).toBe(9);
  });

  it('a dropped DB: the next bootstrap wins over the old GET resolved last', async () => {
    const oldRead = listRecords(ctx, 'bp');
    await oldEntered;
    await deleteDb(); // versionchange drops the cached handle (e.g. another tab's account delete)
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-new']);
    releaseOld();
    await oldRead;
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-new']);
    expect(await cursor()).toBe(9);
  });

  it('resetLocalSync: an ops page fetched before the wipe applies nothing after it', async () => {
    let snaps = 0;
    let opsGets = 0;
    let release;
    const held = new Promise((r) => { release = r; });
    let entered;
    const opsEntered = new Promise((r) => { entered = r; });
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType: 'bp', recordId: 'bp-ghost', seq: 8,
      plaintext: new TextEncoder().encode(JSON.stringify({ recordId: 'bp-ghost', clientTs: 5, deleted: false, systolic: 1 })),
    });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) {
        snaps++;
        return snaps === 1 ? snapshot(7, 'bp-old') : snapshot(9, 'bp-new');
      }
      if (u.startsWith('/api/sync/ops')) {
        opsGets++;
        if (opsGets === 1) {
          entered(); await held;
          const op = { seq: 8, record_type_tag: 'bp:bp-ghost', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
          return new Response(JSON.stringify({ ops: [op], next: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    const oldPull = pullOnOpen(ctx);
    await opsEntered;
    await resetLocalSync(ctx); // the new snapshot (seq 9) has no bp-ghost
    release();
    await oldPull;
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-new']);
    expect(await cursor()).toBe(9);
  });

  it('a benign close and reopen during a pull keeps the page and the cursor', async () => {
    let opsGets = 0;
    let release;
    const held = new Promise((r) => { release = r; });
    let entered;
    const opsEntered = new Promise((r) => { entered = r; });
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType: 'bp', recordId: 'bp-tail', seq: 8,
      plaintext: new TextEncoder().encode(JSON.stringify({ recordId: 'bp-tail', clientTs: 5, deleted: false, systolic: 1 })),
    });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) return snapshot(7, 'bp-old');
      if (u.startsWith('/api/sync/ops')) {
        opsGets++;
        if (opsGets === 1) {
          entered(); await held;
          const op = { seq: 8, record_type_tag: 'bp:bp-tail', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
          return new Response(JSON.stringify({ ops: [op], next: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    const pull = pullOnOpen(ctx);
    await opsEntered;
    (await cachedDb()).close(); // no event: the next write hits InvalidStateError and withDb reopens
    release();
    await pull;
    expect((await listRecords(ctx, 'bp')).map((r) => r.recordId).sort()).toEqual(['bp-old', 'bp-tail']);
    expect(await cursor()).toBe(8);
  });

  describe('a push begun before a reset lands no cursor (med-w4nq)', () => {
    // Snapshot GETs: the initial bootstrap (seq 7), reset's re-bootstrap fails
    // (503, cursor stays null), then the next read gets seq 9. The first ops
    // POST hangs until released, then reports the seq it would have assigned.
    let releasePost;
    let postEntered;
    let snaps;
    beforeEach(() => {
      snaps = 0;
      const held = new Promise((r) => { releasePost = r; });
      let entered;
      postEntered = new Promise((r) => { entered = r; });
      let posts = 0;
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const u = String(url);
        if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) {
          snaps++;
          if (snaps === 1) return snapshot(7, 'bp-old');
          if (snaps === 2) return new Response('busy', { status: 503 });
          return snapshot(9, 'bp-new');
        }
        if (u === '/api/sync/ops' && init?.method === 'POST') {
          posts++;
          if (posts === 1) { entered(); await held; }
          return new Response(JSON.stringify({ assigned: [8] }), { status: 200 });
        }
        if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
        return new Response('{}', { status: 200 });
      }));
    });

    const resetThenRelease = async () => {
      await postEntered;
      const reset = resetLocalSync(ctx).catch((e) => e);
      // reset's own flush queues behind the hung one, so release it before awaiting reset.
      await vi.waitFor(() => expect(snaps).toBe(2));
      releasePost();
      expect(await reset).toBeInstanceOf(Error); // re-bootstrap failed: cursor null
    };

    it('flushPending: the ack after the wipe writes no cursor; the next read bootstraps', async () => {
      await writeRecord(ctx, 'bp', { recordId: 'bp-mine', clientTs: 2, deleted: false, systolic: 1 });
      await resetThenRelease();
      expect(await cursor()).toBe(null);
      await pullOnOpen(ctx);
      expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-new']);
      expect(await cursor()).toBe(9);
    });

    it('forceSnapshot: the bump answered after the wipe writes no cursor; the next read bootstraps', async () => {
      await listRecords(ctx, 'bp');
      const forced = uploadStore({ replaceAllRecords, forceSnapshot }, ctx);
      await resetThenRelease();
      await forced;
      expect(await cursor()).toBe(null);
      await pullOnOpen(ctx);
      expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-new']);
      expect(await cursor()).toBe(9);
    });
  });
});

// bd med-0vdh — the other tab is a second connection to the same DB: its reset
// is the new bundle's wipe (clear + bump sync_meta 'syncGen'), its write a raw put.
describe('another tab\'s reset or same-millisecond edit (med-0vdh)', () => {
  let ctx;
  let other;

  const deleteDb = () => new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('medtracker-cloud');
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
  const txDone = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  // Creates its transaction synchronously, so it is ordered before any later
  // one. `older`: an older bundle's reset, which knows no syncGen.
  const otherTabReset = ({ older = false } = {}) => {
    const tx = other.transaction(['records', 'pending', 'sync_meta'], 'readwrite');
    tx.objectStore('records').clear();
    tx.objectStore('pending').clear();
    tx.objectStore('sync_meta').clear();
    if (!older) tx.objectStore('sync_meta').put(crypto.randomUUID(), 'syncGen');
    return txDone(tx);
  };
  const getAll = async (store) => {
    const tx = other.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    await txDone(tx);
    return req.result;
  };
  const cursor = async () => {
    const tx = other.transaction('sync_meta', 'readonly');
    const req = tx.objectStore('sync_meta').get('localLastSeq');
    await txDone(tx);
    return req.result ?? null;
  };
  const snapshot = async (seq, recordId) => {
    const records = [{ recordId, recordType: 'bp', clientTs: 1, deleted: false, systolic: seq }];
    const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId, snapshotSeq: seq, plaintext: new TextEncoder().encode(JSON.stringify(records)) });
    return new Response(JSON.stringify({ snapshot_seq: seq, nonce: toBase64(nonce), ct: toBase64(ct) }), { status: 200 });
  };
  const gate = () => {
    let release;
    let entered;
    const held = new Promise((r) => { release = r; });
    const reached = new Promise((r) => { entered = r; });
    return { release, reached, hold: async () => { entered(); await held; } };
  };

  beforeEach(async () => {
    await deleteDb();
    ctx = { accountId, ...(await deriveDataKeys(generateDEK())) };
    other = await openDb();
  });

  afterEach(() => {
    other.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('a pull whose ops page answers after the reset applies nothing and writes no cursor', async () => {
    const page = gate();
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType: 'bp', recordId: 'bp-ghost', seq: 8,
      plaintext: new TextEncoder().encode(JSON.stringify({ recordId: 'bp-ghost', clientTs: 5, deleted: false, systolic: 1 })),
    });
    let opsGets = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) return snapshot(7, 'bp-old');
      if (u.startsWith('/api/sync/ops')) {
        if (++opsGets === 1) {
          await page.hold();
          const op = { seq: 8, record_type_tag: 'bp:bp-ghost', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
          return new Response(JSON.stringify({ ops: [op], next: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    const pull = pullOnOpen(ctx);
    await page.reached;
    await otherTabReset();
    page.release();
    await pull;
    expect(await getAll('records')).toEqual([]);
    expect(await cursor()).toBe(null);
  });

  it('an older bundle\'s reset between two current ones still fences a pull', async () => {
    const page = gate();
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId, recordType: 'bp', recordId: 'bp-ghost', seq: 8,
      plaintext: new TextEncoder().encode(JSON.stringify({ recordId: 'bp-ghost', clientTs: 5, deleted: false, systolic: 1 })),
    });
    let holdOps = false;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) return snapshot(7, 'bp-old');
      if (u.startsWith('/api/sync/ops')) {
        if (holdOps) {
          holdOps = false;
          await page.hold();
          const op = { seq: 8, record_type_tag: 'bp:bp-ghost', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
          return new Response(JSON.stringify({ ops: [op], next: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    // Tab B: the real resetLocalSync from a second module instance (its own
    // syncEpoch and cached connection). Its first reset sets the generation.
    vi.resetModules();
    const tabB = await import('../sync.js');
    await tabB.resetLocalSync(ctx);
    holdOps = true;
    const pull = pullOnOpen(ctx); // captures B's generation
    await page.reached;
    await otherTabReset({ older: true });
    await tabB.resetLocalSync(ctx); // re-bootstraps to seq 7
    page.release();
    await pull;
    expect((await getAll('records')).map((r) => r.recordId)).toEqual(['bp-old']);
    expect(await cursor()).toBe(7);
  });

  it('a push acked after the reset writes no cursor', async () => {
    const post = gate();
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) return snapshot(7, 'bp-old');
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        await post.hold();
        return new Response(JSON.stringify({ assigned: [8] }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    await listRecords(ctx, 'bp');
    await writeRecord(ctx, 'bp', { recordId: 'bp-mine', clientTs: 2, deleted: false, systolic: 1 });
    await post.reached;
    await otherTabReset();
    post.release();
    await flushConfirmed(ctx); // queues behind the held push
    expect(await cursor()).toBe(null);
  });

  it('a push refused after the reset writes no error streak into the reset store', async () => {
    const post = gate();
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot' && (!init || init.method !== 'POST')) return snapshot(7, 'bp-old');
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        await post.hold();
        return new Response('too big', { status: 400 });
      }
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    await listRecords(ctx, 'bp');
    await writeRecord(ctx, 'bp', { recordId: 'bp-mine', clientTs: 2, deleted: false, systolic: 1 });
    await post.reached;
    await otherTabReset();
    post.release();
    await flushConfirmed(ctx);
    const tx = other.transaction('sync_meta', 'readonly');
    const streak = tx.objectStore('sync_meta').get('writeErrorStreak');
    await txDone(tx);
    expect(streak.result).toBe(undefined);
  });

  it('forceSnapshot: a reset landing before the records read uploads no snapshot', async () => {
    let bumped = false;
    let snapshotPosts = 0;
    let reset = null;
    const tab = {
      accountId,
      kMac: ctx.kMac,
      // snapshotAt reads the key right before it reads the records.
      get kData() {
        if (bumped && !reset) reset = otherTabReset();
        return ctx.kData;
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot') {
        if (init?.method === 'POST') { snapshotPosts++; return new Response('{}', { status: 200 }); }
        return snapshot(7, 'bp-old');
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        bumped = true;
        return new Response(JSON.stringify({ assigned: [8] }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    await listRecords(tab, 'bp');
    await uploadStore({ replaceAllRecords, forceSnapshot }, tab);
    await reset;
    expect(reset).not.toBe(null);
    expect(snapshotPosts).toBe(0);
  });

  it('a snapshot read before another tab\'s import does not clear that import\'s rejection', async () => {
    const post = gate();
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/snapshot') {
        if (init?.method === 'POST') { await post.hold(); return new Response('{}', { status: 200 }); }
        return snapshot(7, 'bp-old');
      }
      if (u === '/api/sync/ops' && init?.method === 'POST') return new Response(JSON.stringify({ assigned: [8] }), { status: 200 });
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    await listRecords(ctx, 'bp');
    const forced = uploadStore({ replaceAllRecords, forceSnapshot }, ctx);
    await post.reached;
    // Another tab imports (its replace writes a new importGen) and that import is rejected.
    const tx = other.transaction('sync_meta', 'readwrite');
    tx.objectStore('sync_meta').put('their-import', 'importGen');
    tx.objectStore('sync_meta').put(true, 'importRejected');
    await txDone(tx);
    post.release();
    await forced;
    const rtx = other.transaction('sync_meta', 'readonly');
    const rejected = rtx.objectStore('sync_meta').get('importRejected');
    await txDone(rtx);
    expect(rejected.result).toBe(true);
  });

  // bd med-yrq1 — tab B is a second module instance running the real import
  // call (cloud-boot importAll: the replace).
  describe('a forced snapshot read before another tab\'s import keeps that import pending (med-yrq1)', () => {
    const marker = async () => {
      const tx = other.transaction('sync_meta', 'readonly');
      const req = tx.objectStore('sync_meta').get('forceSnapshotPending');
      await txDone(tx);
      return req.result;
    };
    const imported = [{ recordId: 'bp-imported', recordType: 'bp', clientTs: 3, deleted: false, systolic: 140 }];
    let post;
    let tabB;
    beforeEach(async () => {
      post = gate();
      let seq = 7;
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const u = String(url);
        if (u === '/api/sync/snapshot') {
          if (init?.method === 'POST') { await post.hold(); return new Response(null, { status: 204, headers: { 'X-Snapshot-Floor': String(JSON.parse(init.body).snapshot_seq) } }); }
          return snapshot(7, 'bp-old');
        }
        if (u === '/api/sync/ops' && init?.method === 'POST') { seq += 1; return new Response(JSON.stringify({ assigned: [seq] }), { status: 200 }); }
        if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
        return new Response('{}', { status: 200 });
      }));
      await listRecords(ctx, 'bp');
      vi.resetModules();
      tabB = await import('../sync.js');
    });

    it('A\'s held flight landing after B\'s replace leaves B\'s marker set', async () => {
      const forced = uploadStore({ replaceAllRecords, forceSnapshot }, ctx);
      await post.reached;
      await tabB.replaceAllRecords(imported, { armImport: true });
      post.release();
      await forced;
      expect(await marker()).toBe(true);
      // B closed here: a later open (any tab) still reads the import as waiting...
      expect((await getSyncStatus(ctx)).importPending).toBe(true);
      // ...until that open's retry uploads it.
      await pullOnOpen(ctx);
      expect((await getSyncStatus(ctx)).importPending).toBe(false);
      expect((await listRecords(ctx, 'bp')).map((r) => r.recordId)).toEqual(['bp-imported']);
    });

    it('two overlapping imports: A\'s landed upload does not leave B\'s later replace unmarked', async () => {
      await replaceAllRecords([{ ...imported[0], recordId: 'bp-a' }], { armImport: true });
      const forced = forceSnapshot(ctx);
      await post.reached;
      post.release();
      expect(await forced).toBe('synced');
      await tabB.replaceAllRecords(imported, { armImport: true });
      expect(await marker()).toBe(true);
    });
  });

  it('the push ack keeps another tab\'s same-millisecond edit queued', async () => {
    const tx = other.transaction('sync_meta', 'readwrite');
    tx.objectStore('sync_meta').put(0, 'localLastSeq');
    tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
    await txDone(tx);
    const post = gate();
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url);
      if (u === '/api/sync/ops' && init?.method === 'POST') {
        if (++posts === 1) await post.hold();
        return new Response(JSON.stringify({ assigned: [posts] }), { status: 200 });
      }
      if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
      return new Response('{}', { status: 200 });
    }));
    await writeRecord(ctx, 'note', { recordId: 'note-1', text: 'tab A' });
    await post.reached;
    // Tab B stamped the same clientTs (same millisecond) and queued its own row.
    const [mine] = await getAll('records');
    const wtx = other.transaction(['records', 'pending'], 'readwrite');
    wtx.objectStore('records').put({ ...mine, text: 'tab B' });
    wtx.objectStore('pending').put({ recordId: 'note-1', recordType: 'note', token: 'tab-b' });
    await txDone(wtx);
    post.release();
    await vi.waitFor(() => expect(posts).toBe(2));
    await vi.waitFor(async () => expect(await getAll('pending')).toEqual([]));
  });

  // bd med-hw4s — a write and another tab's whole-mirror replace.
  describe('a write racing another tab\'s replace keeps its record (med-hw4s)', () => {
    let pushed;
    beforeEach(async () => {
      const tx = other.transaction('sync_meta', 'readwrite');
      tx.objectStore('sync_meta').put(0, 'localLastSeq');
      tx.objectStore('sync_meta').put(0, 'lastSnapshotSeq');
      await txDone(tx);
      pushed = [];
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const u = String(url);
        if (u === '/api/sync/ops' && init?.method === 'POST') {
          const ops = JSON.parse(init.body).ops;
          pushed.push(...ops.map((op) => op.record_type_tag));
          return new Response(JSON.stringify({ assigned: ops.map((_, i) => pushed.length - ops.length + i + 1) }), { status: 200 });
        }
        if (u.startsWith('/api/sync/ops')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
        return new Response('{}', { status: 200 });
      }));
    });

    // Real IDBDatabase.transaction (fake-indexeddb implements the W3C
    // IndexedDB API: readwrite transactions with overlapping scope run in
    // creation order), only observed: the other tab's atomic write (record +
    // pending row in one transaction, as the fixed writer does) is created
    // right before this tab's clearing transaction, so it commits after the
    // replace read the pending queue and before the clear.
    // `row`: the pending row the other tab queues; an older bundle's has no token.
    const BP_OLD = { recordId: 'bp-old', recordType: 'bp', clientTs: 1, deleted: false, systolic: 120 };
    const replaceRacing = async (mine, row = { recordId: mine.recordId, recordType: mine.recordType, token: 'tab-b' }, snapshot = [BP_OLD]) => {
      let otherTab = null;
      const realTx = IDBDatabase.prototype.transaction;
      vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (names, mode) {
        const scope = [].concat(names);
        if (this !== other && mode === 'readwrite' && scope.includes('records') && scope.includes('pending') && !otherTab) {
          const tx = realTx.call(other, ['records', 'pending'], 'readwrite');
          tx.objectStore('records').put(mine);
          tx.objectStore('pending').put(row);
          otherTab = txDone(tx);
        }
        return realTx.call(this, names, mode);
      });
      await replaceAllRecords(snapshot);
      await otherTab;
      vi.mocked(IDBDatabase.prototype.transaction).mockRestore();
      expect(otherTab).not.toBe(null);
    };

    it.each([
      ['a current', 'tab-b'],
      ['an older bundle\'s tokenless', undefined],
    ])('%s record + pending row committed between the replace\'s reads and its clear survives and is pushed', async (_, token) => {
      const mine = { recordId: 'note-b', recordType: 'note', clientTs: Date.now(), deleted: false, text: 'tab B' };
      await replaceRacing(mine, token ? { recordId: 'note-b', recordType: 'note', token } : { recordId: 'note-b', recordType: 'note' });
      expect((await getAll('records')).map((r) => r.recordId).sort()).toEqual(['bp-old', 'note-b']);
      expect((await getAll('pending')).map((p) => p.recordId)).toEqual(['note-b']);
      expect(await flushConfirmed(ctx)).toBe(true);
      expect(pushed).toEqual(['note:note-b']);
      expect(await getAll('pending')).toEqual([]);
    });

    // A row the replace read and overlays, re-marked by the other tab before
    // the clear: the newer record is the one kept, not the overlaid copy.
    it('a pending row re-marked between the replace\'s reads and its clear keeps the newer record', async () => {
      const first = await writeRecord(ctx, 'note', { recordId: 'note-b', text: 'v1' }, ORIGIN_UI, { flush: false });
      await replaceRacing({ ...first, clientTs: first.clientTs + 1, text: 'v2' });
      expect((await getAll('records')).find((r) => r.recordId === 'note-b')).toMatchObject({ text: 'v2' });
      expect(await getAll('pending')).toEqual([{ recordId: 'note-b', recordType: 'note', token: 'tab-b' }]);
      expect(await flushConfirmed(ctx)).toBe(true);
      expect(pushed).toEqual(['note:note-b']);
    });

    // The late row is settled against the snapshot like the rows read first
    // (CLAUDE.md rule 12): a floor or a flagged derived write the other tab's
    // read path materialized loses to the snapshot's real row, and its pending
    // entry leaves the queue.
    it.each([
      ['a derived (putIfAbsent) write', 0, { derived: true }],
      ['an unflagged floored write', 0, {}],
      ['a derived rewrite above the floor', 5, { derived: true }],
    ])('%s racing the replace loses to the snapshot\'s newer row and leaves the queue', async (_, clientTs, flag) => {
      const real = { recordId: 'note-x', recordType: 'note', clientTs: 9000, deleted: false, text: 'real' };
      await replaceRacing(
        { recordId: 'note-x', recordType: 'note', clientTs, deleted: false, text: 'default' },
        { recordId: 'note-x', recordType: 'note', token: 'tab-b', ...flag },
        [BP_OLD, real],
      );
      expect((await getAll('records')).find((r) => r.recordId === 'note-x')).toEqual(real);
      expect(await getAll('pending')).toEqual([]);
    });

    // ...and a grow-only type folds both sides as the first pass does.
    it('a late pending journal folds the snapshot\'s keystone under it', async () => {
      const KEYSTONE = { id: 'exp-1', kind: 'experiment', earned_at: 111 };
      const TRAIT = { steady: { earned_at: 222 } };
      await replaceRacing(
        { recordId: 'journal', recordType: 'gamificationjournal', clientTs: 5001, deleted: false, keystones: [], traits: TRAIT, chapter: null },
        undefined,
        [{ recordId: 'journal', recordType: 'gamificationjournal', clientTs: 5001, deleted: false, keystones: [KEYSTONE], traits: {}, chapter: { theme_id: 'snap', started_at: 1 } }],
      );
      const raw = (await getAll('records')).find((r) => r.recordId === 'journal');
      expect(raw).toMatchObject({ clientTs: 5001, chapter: null, traits: TRAIT, keystones: [KEYSTONE] });
      expect((await getAll('pending')).map((p) => p.recordId)).toEqual(['journal']);
    });

    // A crash between the record put and the pending put: the pending put
    // aborts the transaction instead of landing, so a split writer has already
    // committed its record and a single-transaction one commits neither.
    it('aborting the write\'s transaction at its pending put stores neither row', async () => {
      const realPut = IDBObjectStore.prototype.put;
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (...args) {
        if (this.name === 'pending') {
          this.transaction.abort();
          return undefined;
        }
        return realPut.apply(this, args);
      });
      await writeRecord(ctx, 'note', { recordId: 'note-crash', text: 'lost?' }, ORIGIN_UI, { flush: false }).catch(() => {});
      vi.mocked(IDBObjectStore.prototype.put).mockRestore();
      expect(await getAll('records')).toEqual([]);
      expect(await getAll('pending')).toEqual([]);
    });
  });
});

// bd med-w614: a snapshot claims every change up to the cursor, and the server
// deletes those. A device whose cursor passed a change it never stored would
// drop that change for the whole account at its next ordinary compaction.
describe('ordinary compaction claims only what this device holds', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); });

  const bp = (id) => ({ recordId: id, clientTs: 1751000000000, deleted: false, systolic: 120, diastolic: 80, measured_at: '2026-07-02T08:00:00Z' });

  // The account's saved state holds bp-1; saveOnB adds bp-2 as a change.
  async function setup() {
    const server = syncServer();
    const ctx = await fixtureAccount();
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    await b.sync.writeRecord(ctx, 'bp', bp('bp-1'));
    expect(await b.sync.flushConfirmed(ctx)).toBe(true);
    expect(await uploadStore(b.sync, ctx)).toBe('synced');
    return {
      server,
      ctx,
      saveOnB: async (id = 'bp-2') => {
        b.use();
        await b.sync.writeRecord(ctx, 'bp', bp(id));
        expect(await b.sync.flushConfirmed(ctx)).toBe(true);
      },
      // What B and a new device hold once A has compacted.
      expectNothingLost: async () => {
        expect(server.snapshots).toHaveLength(2);
        b.use();
        await b.sync.pullOnOpen(ctx);
        const onB = await b.ids(/^bp-/);
        const c = await device(server, ctx);
        await c.sync.pullOnOpen(ctx);
        expect({ onB, onServer: await c.ids(/^bp-/) }).toEqual({ onB: ['bp-1', 'bp-2'], onServer: ['bp-1', 'bp-2'] });
      },
    };
  }

  // Past SNAPSHOT_THRESHOLD, each write pushed at once.
  async function writeUntilCompaction(a, ctx) {
    for (let i = 0; i < 510; i += 1) {
      await a.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1751000000000 + i, deleted: false, weight: 70 });
      await a.sync.flushConfirmed(ctx);
    }
  }

  it('another device saves after this one pulled', async () => {
    const { server, ctx, saveOnB, expectNothingLost } = await setup();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    await saveOnB();
    a.use();
    await writeUntilCompaction(a, ctx);
    await expectNothingLost();
  }, 30000);

  it('the pull of the changes fails, this device writes, a later pull works', async () => {
    const { server, ctx, saveOnB, expectNothingLost } = await setup();
    await saveOnB();
    const a = await device(server, ctx);
    server.opsDown = true;
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1']);
    for (let i = 0; i < 510; i += 1) {
      await a.sync.writeRecord(ctx, 'bpgoal', { recordId: `early-${i}`, clientTs: 1 + i, deleted: false }, undefined, { flush: false });
    }
    expect(await a.sync.flushConfirmed(ctx)).toBe(false);
    expect(server.snapshots).toHaveLength(1); // only B's: this device lacks bp-2
    server.opsDown = false;
    await a.sync.pullOnOpen(ctx);
    await writeUntilCompaction(a, ctx);
    await expectNothingLost();
  }, 30000);

  it.each([
    ['one pulled change', 'bp-2'],
    ['the saved state', 'bp-1'],
  ])('this device could not store %s once', async (_what, id) => {
    const { server, ctx, saveOnB, expectNothingLost } = await setup();
    await saveOnB();
    const a = await device(server, ctx);
    failRecordPutOnce(id);
    await a.sync.pullOnOpen(ctx).catch(() => {}); // refusing out loud is fine too
    expect(await a.ids(/^bp-/)).not.toContain(id);
    await a.sync.pullOnOpen(ctx);
    await writeUntilCompaction(a, ctx);
    await expectNothingLost();
  }, 30000);

  const count = (server, what) => server.requests.filter((r) => r === what).length;
  const writeWeights = async (a, ctx, n, from = 0) => {
    for (let i = from; i < from + n; i += 1) {
      await a.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1751000000000 + i, deleted: false, weight: 70 });
      await a.sync.flushConfirmed(ctx);
    }
  };

  // `body` posted as a change of record `id`, encrypted for the seq it gets.
  async function postChange(server, ctx, seq, id, body) {
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId: ctx.accountId, recordType: 'bp', recordId: id, seq, plaintext: new TextEncoder().encode(body),
    });
    const res = await server.fetch('/api/sync/ops', {
      method: 'POST', body: JSON.stringify({ ops: [{ record_type_tag: `bp:${id}`, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) }] }),
    });
    expect((await res.json()).assigned).toEqual([seq]);
  }

  it.each([
    ['cannot be decrypted', 99, '{}'],
    ['is not JSON', 0, 'not json'],
    ['is null', 0, 'null'],
    ['has no id', 0, '{"systolic":120}'],
  ])('a change that %s is passed over, what follows it lands', async (_what, wrongBy, body) => {
    const { server, ctx } = await setup(); // seqs 1 (bp-1) and 2 (the snapshot's bump)
    const { nonce, ct } = await encryptRecord({
      kData: ctx.kData, accountId: ctx.accountId, recordType: 'bp', recordId: 'bp-bad', seq: 3 + wrongBy, plaintext: new TextEncoder().encode(body),
    });
    await server.fetch('/api/sync/ops', { method: 'POST', body: JSON.stringify({ ops: [{ record_type_tag: 'bp:bp-bad', nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) }] }) });
    await postChange(server, ctx, 4, 'bp-2', JSON.stringify(bp('bp-2')));
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2']);
    expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ storeFailed: null, integrityErrors: 0 });
    expect(await a.sync.describeSyncStatus(ctx)).toMatch(/^Synced [^·]*$/); // junk is not worth a warning
    expect((await a.sync.recordsPort(ctx).horizonBasis()).caughtUp).toBe(true); // nor worth holding the widget's list
  });

  it.each([
    ['a pulled change', 'bp-2', 'GET ops'],
    ['the saved state', 'bp-1', 'GET snapshot'],
  ])('while the disk stays too full for %s: own entries kept, nothing uploaded, few requests, then it recovers', async (_what, id, asked) => {
    const { server, ctx, saveOnB } = await setup();
    await saveOnB();
    const a = await device(server, ctx);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    failRecordPut(id);
    await a.sync.pullOnOpen(ctx);
    const { lastSyncedAt } = await a.sync.getSyncStatus(ctx);
    server.requests.length = 0;
    for (let i = 0; i < 30; i += 1) {
      await a.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: now, deleted: false, weight: 70 });
      expect(await a.sync.flushConfirmed(ctx)).toBe(false);
      await a.sync.requestDrain(ctx, { wake: true });
      await a.sync.listRecords(ctx, 'weight');
    }
    expect(server.requests).toEqual([]); // inside the 5 s window
    for (let i = 0; i < 600; i += 1) { // ten minutes, one try a second
      now += 1000;
      await a.sync.flushConfirmed(ctx);
      await a.sync.requestDrain(ctx, { wake: true });
    }
    expect(count(server, asked)).toBeGreaterThan(3);
    expect(server.requests.length).toBeLessThan(20);
    expect(server.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
    const st = await a.sync.getSyncStatus(ctx);
    expect(st).toMatchObject({ pendingCount: 30, integrityErrors: 0, lastSyncedAt });
    expect(st.storeFailed).toBeTruthy();
    expect(await a.sync.describeSyncStatus(ctx)).toContain('Couldn\'t save changes from your other devices — this device may be full, free up some space');
    expect(await a.ids(/^w-/)).toHaveLength(30);

    vi.mocked(IDBObjectStore.prototype.put).mockRestore(); // room again
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2']);
    expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ pendingCount: 0, storeFailed: null });
    const c = await device(server, ctx);
    await c.sync.pullOnOpen(ctx);
    expect(await c.ids(/^(bp|w)-/)).toHaveLength(32);
  }, 30000);

  // A pages through B's saved state it cannot read, with enough own changes to compact.
  async function markedDevice() {
    const t = await setup();
    await t.saveOnB();
    t.server.snapshotGarbled = true;
    const a = await device(t.server, t.ctx);
    await a.sync.pullOnOpen(t.ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-2']);
    return { ...t, a };
  }
  // The same store after an app restart: a fresh sync.js over the same database.
  async function reopen(server, ctx) {
    const idb = indexedDB;
    const d = await device(server, ctx);
    vi.stubGlobal('indexedDB', idb);
    return { ...d, use: () => vi.stubGlobal('indexedDB', idb) };
  }

  it('a saved state it cannot read: no snapshot of the rest, one more try per start, whole again once readable', async () => {
    const { server, ctx, a } = await markedDevice();
    expect(await a.sync.describeSyncStatus(ctx)).toContain('Some of your account\'s records couldn\'t be loaded on this device — close the app and open it again');
    await writeWeights(a, ctx, 510);
    await a.sync.pullOnOpen(ctx);
    expect(server.snapshots).toHaveLength(1); // B's

    let again = await reopen(server, ctx);
    server.requests.length = 0;
    await again.sync.pullOnOpen(ctx);
    await again.sync.pullOnOpen(ctx);
    await again.sync.requestDrain(ctx);
    expect(count(server, 'GET snapshot')).toBe(1);
    expect(count(server, 'POST snapshot')).toBe(0);
    expect((await again.sync.getSyncStatus(ctx)).integrityErrors).toBe(1);
    expect(await again.ids(/^(bp|w)-/)).toHaveLength(511);

    server.snapshotGarbled = false;
    // B removes bp-2 meanwhile, and A has an entry B never saw.
    const aIdb = indexedDB;
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    await b.sync.writeRecord(ctx, 'bp', { ...bp('bp-2'), clientTs: 1751000009999, deleted: true });
    expect(await b.sync.flushConfirmed(ctx)).toBe(true);
    vi.stubGlobal('indexedDB', aIdb);
    again = await reopen(server, ctx);
    await again.sync.writeRecord(ctx, 'bp', bp('bp-3'), undefined, { flush: false });
    await again.sync.pullOnOpen(ctx);
    expect(await again.ids(/^bp-/)).toEqual(['bp-1', 'bp-3']);
    expect(await again.ids(/^w-/)).toHaveLength(510);
    expect(await again.sync.getSyncStatus(ctx)).toMatchObject({ integrityErrors: 0, pendingCount: 0 });
    expect(server.snapshots.length).toBeGreaterThan(1); // compaction is back
    const c = await device(server, ctx);
    await c.sync.pullOnOpen(ctx);
    expect(await c.ids(/^bp-/)).toEqual(['bp-1', 'bp-3']);
    expect(await c.ids(/^w-/)).toHaveLength(510);
  }, 60000);

  // bd med-3p2h.1: the widget's list waits for caughtUp.
  it('a new phone that cannot read the saved state is not caught up for the widget until it can; one that was whole before stays so', async () => {
    const { server, ctx, a, saveOnB } = await markedDevice();
    const basis = (d) => d.sync.recordsPort(ctx).horizonBasis();
    const caughtUp = async (d) => (await basis(d)).caughtUp;
    const errors = async (d) => (await d.sync.getSyncStatus(ctx)).integrityErrors;
    expect([await a.sync.hasCaughtUp(), await caughtUp(a)]).toEqual([true, false]);
    const retried = await reopen(server, ctx); // the next start cannot read it either
    await retried.sync.pullOnOpen(ctx);
    expect([await errors(retried), await caughtUp(retried)]).toEqual([1, false]);
    server.snapshotGarbled = false;
    const healed = await reopen(server, ctx);
    await healed.sync.pullOnOpen(ctx);
    expect([await errors(healed), await caughtUp(healed)]).toEqual([0, true]);
    expect((await basis(healed)).unread).toBe(false);

    // B compacts again, and this phone, behind that, cannot read the new saved state.
    const idb = indexedDB;
    await saveOnB('bp-3');
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    expect(await uploadStore(b.sync, ctx)).toBe('synced');
    vi.stubGlobal('indexedDB', idb);
    server.snapshotGarbled = true;
    await healed.sync.pullOnOpen(ctx);
    const again = await reopen(server, ctx); // the one more try fails too
    await again.sync.pullOnOpen(ctx);
    expect([await errors(again), await caughtUp(again)]).toEqual([1, true]);
    expect((await basis(again)).unread).toBe(true); // "no medicines" is not said over it (bd med-3p2h.12)
    expect(await again.ids(/^bp-/)).toEqual(['bp-1', 'bp-2']);
  }, 30000);

  it('two tabs of a new phone that cannot read the saved state: the slower one does not take it for whole', async () => {
    const { server, ctx } = await setup();
    server.snapshotGarbled = true;
    const slow = await device(server, ctx);
    const quick = await reopen(server, ctx);
    let first = true;
    vi.stubGlobal('fetch', async (url, init) => {
      if (first && String(url).endsWith('/snapshot')) {
        first = false;
        await quick.sync.pullOnOpen(ctx);
        expect(await quick.sync.hasCaughtUp()).toBe(true);
      }
      return server.fetch(url, init);
    });
    await slow.sync.pullOnOpen(ctx);
    expect(first).toBe(false);
    expect((await slow.sync.recordsPort(ctx).horizonBasis()).caughtUp).toBe(false);
  });

  it('the reload of a marked store fails half way: nothing moved, the next start does it', async () => {
    const { server, ctx } = await markedDevice();
    server.snapshotGarbled = false;
    let a = await reopen(server, ctx);
    failRecordPutOnce('bp-1');
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-2']);
    expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(1);
    a = await reopen(server, ctx);
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2']);
    expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(0);
  }, 30000);

  it('a push in flight while the store is reloaded cannot put the old cursor back', async () => {
    const { server, ctx } = await markedDevice();
    server.snapshotGarbled = false;
    const a = await reopen(server, ctx);
    const real = server.fetch;
    let release;
    let posted;
    const inPost = new Promise((r) => { posted = r; });
    vi.stubGlobal('fetch', async (url, init) => {
      const res = await real(url, init);
      if (init?.method === 'POST' && String(url).endsWith('/ops') && !release) {
        await new Promise((r) => { release = r; posted(); });
      }
      return res;
    });
    await a.sync.writeRecord(ctx, 'bp', bp('bp-3'), undefined, { flush: false });
    const push = a.sync.flushConfirmed(ctx);
    await inPost;
    server.opsDown = true; // the reload lands, the pull after it does not
    const open = a.sync.pullOnOpen(ctx);
    await vi.waitFor(async () => expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(0));
    release();
    await Promise.all([push, open]);
    server.opsDown = false;
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3']);
  }, 30000);

  it('"Synced" keeps its time when the pull stops on a later page or after a push', async () => {
    const { server, ctx } = await setup();
    const a = await device(server, ctx);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await a.sync.pullOnOpen(ctx);
    const aIdb = indexedDB;
    const { lastSyncedAt } = await a.sync.getSyncStatus(ctx);
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    await writeWeights(b, ctx, 210); // more than one page
    vi.stubGlobal('indexedDB', aIdb);
    failRecordPut('w-205');
    now += 60_000;
    await a.sync.writeRecord(ctx, 'bp', bp('bp-3'), undefined, { flush: false });
    expect(await a.sync.flushConfirmed(ctx)).toBe(false); // the push collides, then the pull stops
    expect(await a.ids(/^w-/)).toHaveLength(205);
    expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ lastSyncedAt, pendingCount: 1 });
    expect(count(server, 'POST ops')).toBe(1 + 1 + 210 + 1); // bp-1, B's bump, B's weights, one try of A's
  }, 30000);

  it('another tab got further while this one was loading the saved state', async () => {
    const { server, ctx, saveOnB } = await setup();
    await saveOnB();
    const one = await device(server, ctx);
    const real = server.fetch;
    let release;
    const loading = new Promise((asked) => {
      vi.stubGlobal('fetch', async (url, init) => {
        const res = await real(url, init);
        if (String(url).endsWith('/snapshot') && !release) await new Promise((r) => { release = r; asked(); });
        return res;
      });
    });
    const first = one.sync.pullOnOpen(ctx);
    await loading;
    const two = await reopen(server, ctx); // same store, another sync.js
    let releaseTwo;
    const pushing = new Promise((asked) => {
      vi.stubGlobal('fetch', async (url, init) => {
        const res = await real(url, init);
        if (init?.method === 'POST' && !releaseTwo) await new Promise((r) => { releaseTwo = r; asked(); });
        return res;
      });
    });
    await two.sync.pullOnOpen(ctx);
    await two.sync.writeRecord(ctx, 'bp', bp('bp-3'), undefined, { flush: false });
    const push = two.sync.flushConfirmed(ctx);
    await pushing;
    server.opsDown = true; // tab one replaces the store, its pull fails
    release();
    await first;
    releaseTwo();
    await push;
    server.opsDown = false;
    await two.sync.pullOnOpen(ctx);
    expect(await two.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3']);
  }, 30000);

  it('a pull in flight while the store is reloaded cannot put the old cursor back', async () => {
    const { server, ctx } = await markedDevice();
    await postChange(server, ctx, 4, 'bp-3', JSON.stringify(bp('bp-3')));
    const one = await reopen(server, ctx);
    const real = server.fetch;
    let release;
    const pulling = new Promise((asked) => {
      vi.stubGlobal('fetch', async (url, init) => {
        const res = await real(url, init);
        if (String(url).includes('/ops?') && !release) await new Promise((r) => { release = r; asked(); });
        return res;
      });
    });
    const pull = one.sync.pullOnOpen(ctx); // its own reload meets the garbled state, then it pulls bp-3
    await pulling;
    server.snapshotGarbled = false;
    server.opsDown = true;
    const two = await reopen(server, ctx); // another tab reloads the store, its pull fails
    await two.sync.pullOnOpen(ctx);
    expect(await two.ids(/^bp-/)).toEqual(['bp-1']);
    release();
    await pull;
    server.opsDown = false;
    await two.sync.pullOnOpen(ctx);
    expect(await two.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3']);
  }, 30000);

  it.each([
    ['answers 503', () => new Response('', { status: 503 })],
    ['breaks off', () => new Response('{"snapshot_seq":')],
  ])('only the saved state %s: pull and push go on, wakes do not ask for it each time, it still heals', async (_what, answer) => {
    const { server, ctx, saveOnB } = await markedDevice();
    const mine = indexedDB;
    await saveOnB('bp-4');
    vi.stubGlobal('indexedDB', mine);
    const again = await reopen(server, ctx);
    let down = true;
    let asked = 0;
    vi.stubGlobal('fetch', async (url, init) => {
      if (!down || init?.method === 'POST' || !String(url).endsWith('/snapshot')) return server.fetch(url, init);
      asked += 1;
      return answer();
    });
    await again.sync.writeRecord(ctx, 'bp', bp('bp-3'), undefined, { flush: false });
    await again.sync.pullOnOpen(ctx);
    expect(await again.sync.getSyncStatus(ctx)).toMatchObject({ pendingCount: 0, offline: false, integrityErrors: 1 });
    expect(await again.ids(/^bp-/)).toEqual(['bp-2', 'bp-3', 'bp-4']);
    for (let i = 0; i < 20; i += 1) await again.sync.pullOnOpen(ctx, { retryForcedSnapshot: false });
    expect(asked).toBe(1);
    down = false;
    server.snapshotGarbled = false;
    const later = Date.now() + 3600_000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    await again.sync.pullOnOpen(ctx, { retryForcedSnapshot: false });
    expect(await again.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3', 'bp-4']);
  }, 30000);

  const putMeta = async (patch) => {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction('sync_meta', 'readwrite');
      for (const [key, value] of Object.entries(patch)) tx.objectStore('sync_meta').put(value, key);
      tx.oncomplete = resolve;
    });
    db.close();
  };

  it('the reload before an import: refused while the newest changes cannot be pulled', async () => {
    const { server, ctx, a } = await markedDevice();
    server.snapshotGarbled = false;
    server.opsDown = true;
    expect(await a.sync.healMarkedStore(ctx)).toBe(false); // the store lacks bp-2 now
    server.opsDown = false;
    expect(await a.sync.healMarkedStore(ctx)).toBe(true);
    await a.sync.pullOnOpen(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2']);
  });

  it('the reload before an import leaves a store alone whose import an older build saw refused', async () => {
    const { server, ctx, a } = await markedDevice();
    server.snapshotGarbled = false;
    await putMeta({ snapshotError: { status: 413, at: 1 } }); // no snapshotErrorSeq, no importRejected
    expect((await a.sync.healMarkedStore(ctx)).map((r) => r.recordId)).toContain('bp-1'); // the rows it lacks
    expect(await a.ids(/^bp-/)).toEqual(['bp-2']);
  });

  it('the reload before an import does not replace one another tab landed right after it looked', async () => {
    const { server, ctx, a } = await markedDevice();
    server.snapshotGarbled = false;
    const real = IDBDatabase.prototype.transaction;
    let armed = true;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function transaction(...args) {
      const tx = real.apply(this, args);
      if (armed) { armed = false; real.call(this, 'sync_meta', 'readwrite').objectStore('sync_meta').put('other-tab', 'importGen'); }
      return tx;
    });
    expect(await a.sync.healMarkedStore(ctx)).toBe(false);
    expect(await a.ids(/^bp-/)).toEqual(['bp-2']);
  });

  it('a full disk that also closes the store: the next wake still waits', async () => {
    const { server, ctx, saveOnB } = await setup();
    await saveOnB();
    const a = await device(server, ctx);
    failRecordPut('bp-2');
    await a.sync.pullOnOpen(ctx);
    expect((await a.sync.getSyncStatus(ctx)).storeFailed).toBeTruthy();
    server.requests.length = 0;
    (await import('../localdb.js')).dropCachedDb();
    await a.sync.pullOnOpen(ctx, { retryForcedSnapshot: false });
    expect(server.requests).toEqual([]);
  });

  it('a change it could not store: no saved state is uploaded, however due', async () => {
    const { server, ctx, saveOnB } = await setup();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    server.snapshotStatus = 503;
    await writeWeights(a, ctx, 510);
    server.snapshotStatus = 0;
    await saveOnB();
    a.use();
    failRecordPut('bp-2');
    server.requests.length = 0;
    await a.sync.pullOnOpen(ctx);
    expect((await a.sync.getSyncStatus(ctx)).storeFailed).toBeTruthy();
    expect(count(server, 'POST snapshot')).toBe(0);
  }, 30000);

  it('while an import waits for its upload, opening the app does not send the queue', async () => {
    const { server, ctx } = await setup();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    server.snapshotStatus = 503;
    expect(await uploadStore(a.sync, ctx)).not.toBe('synced');
    await a.sync.writeRecord(ctx, 'bp', bp('bp-3'), undefined, { flush: false });
    await a.sync.pullOnOpen(ctx);
    expect(server.tags()).not.toContain('bp:bp-3');
    server.snapshotStatus = 0;
    await a.sync.pullOnOpen(ctx);
    const c = await device(server, ctx);
    await c.sync.pullOnOpen(ctx);
    expect(await c.ids(/^bp-/)).toEqual(['bp-1', 'bp-3']);
  });

  it('a saved state with a row nobody can store counts as unreadable, not as a full disk', async () => {
    const { server, ctx } = await setup();
    const { nonce, ct } = await encryptSnapshot({ kData: ctx.kData, accountId: ctx.accountId, snapshotSeq: 2, plaintext: new TextEncoder().encode(JSON.stringify([{ systolic: 120 }])) });
    const a = await device({
      ...server,
      fetch: async (url, init) => (String(url).endsWith('/snapshot') && !init?.body
        ? new Response(JSON.stringify({ snapshot_seq: 2, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) }))
        : server.fetch(url, init)),
    }, ctx);
    await a.sync.pullOnOpen(ctx);
    expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ integrityErrors: 1, storeFailed: null });
  });

  it('Reset sync clears the mark', async () => {
    const { server, ctx, a } = await markedDevice();
    server.snapshotGarbled = false;
    await a.sync.resetLocalSync(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2']);
    expect((await a.sync.getSyncStatus(ctx)).integrityErrors).toBe(0);
  });
});

// Every stock move also writes the medicine record. Before med-vd9k it wrote the
// whole local copy as the newest edit, and a dosage changed elsewhere was undone
// on every device.
describe('a stock move keeps a medicine edit made on another device (med-vd9k)', () => {
  let ctx;
  let server;
  let offline;
  let hold;
  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    ctx = await fixtureAccount();
    server = syncServer();
    offline = false;
    hold = null;
    const base = server.fetch;
    server.fetch = async (url, init) => {
      if (offline) throw new TypeError('offline');
      if (!String(url).startsWith('/api/sync/')) return new Response('{}');
      if (hold && !init?.method && String(url).startsWith('/api/sync/ops')) { const h = hold; hold = null; await h; }
      return base(url, init);
    };
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); vi.restoreAllMocks(); });

  const EDITED = { dosage: '200mg', times: 2 };
  const MOVES = [
    ['Take', (d) => d.take(), { stock: 29, dose: 'TAKEN' }],
    ['Confirm of the whole time', (d) => d.api('/api/medications/confirm-schedule', 'POST', { scheduled_at: new Date(STOCK_SLOT * 1000).toISOString(), medication_ids: [1] }), { stock: 29, dose: 'TAKEN' }],
    ['a logged extra dose', (d) => d.api('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: new Date(Date.now() - 6e4).toISOString() }), { stock: 29, dose: 'PENDING' }],
    ['a restock', (d) => d.api('/api/medications/1/restock', 'POST', { quantity: 20 }), { stock: 50, dose: 'PENDING' }],
    ['a count', (d) => d.api('/api/medications/1/stock-audit', 'POST', { count: 12 }), { stock: 12, dose: 'PENDING' }],
  ];

  it.each(MOVES)('%s on a phone that is offline', async (_what, move, after) => {
    const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
    await laptop.edit();
    offline = true;
    await move(phone);
    expect(await phone.shows()).toEqual({ dosage: '100mg', times: 1, ...after });
    offline = false;
    expect(await settle()).toEqual([{ ...EDITED, ...after }, { ...EDITED, ...after }]);
  }, 30000);

  it.each(MOVES)('%s while the edit is still being pulled', async (_what, move, after) => {
    const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
    await laptop.edit();
    phone.use();
    let go;
    let asked;
    const waiting = new Promise((r) => { asked = r; });
    hold = { then: (done) => { go = done; asked(); } };
    const pull = phone.pull();
    await waiting;
    await move(phone);
    go();
    await pull;
    expect(await settle()).toEqual([{ ...EDITED, ...after }, { ...EDITED, ...after }]);
  }, 30000);

  it.each(MOVES)('%s first, then an edit that has not seen it', async (_what, move, after) => {
    const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
    offline = true;
    await move(phone);
    offline = false;
    await laptop.edit();
    expect(await settle()).toEqual([{ ...EDITED, ...after }, { ...EDITED, ...after }]);
  }, 30000);

  // bd med-kjl9: the assistant "removes" a coming dose that the phone, not yet
  // synced, marked taken early. A tombstone would beat the Take on every device.
  it.each([
    ['taken, then removed; the removal is sent first', 'take', 'laptop'],
    ['taken, then removed; the take is sent first', 'take', 'phone'],
    ['removed, then taken; the removal is sent first', 'remove', 'laptop'],
    ['removed, then taken; the take is sent first', 'remove', 'phone'],
  ])('a coming dose taken on one device and removed by the assistant on another stays taken: %s', async (_what, acts, sends) => {
    const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
    const id = `intake-1-${Math.floor(Date.now() / 864e5) * 86400 + 2 * 86400}`; // 00:00 the day after tomorrow
    let takenAt;
    const take = async () => {
      const res = await phone.api('/api/doses/act', 'POST', { occ_ids: [id], action: 'take' });
      expect(res).toMatchObject({ updated: 1, doses: [{ status: 'TAKEN' }] });
      takenAt = res.doses[0].taken_at;
    };
    const remove = async () => {
      expect(await laptop.api('/api/medications/delete-intake', 'POST', { intake_ids: [id] })).toMatchObject({ skipped_count: 1 });
    };
    offline = true;
    for (const step of acts === 'take' ? [take, remove] : [remove, take]) {
      await step();
      await new Promise((r) => { setTimeout(r, 5); });
    }
    for (const d of [phone, laptop]) await d.flush(); // nothing is on its way when the network is back
    offline = false;
    await (sends === 'phone' ? phone : laptop).flush();
    await settle(false);
    for (const d of [phone, laptop]) {
      d.use();
      const row = (await d.sync.recordsPort(ctx).listRaw('intake')).find((r) => r.recordId === id);
      expect(row).toMatchObject({ deleted: false, status: 'TAKEN', taken_at: takenAt });
      expect((await d.med()).inventory_count).toBe(29);
    }
  }, 30000);

  // What the other device did stays done; the phone only took a dose or refilled.
  it.each([
    ['archived, then Take', 0, { archived: true }, (m) => m.archived === true],
    ['no longer tracked, then Take', 0, { inventory_count: null }, (m) => m.inventory_count === null],
    ['deleted, then a restock', 3, { archived: true }, (m) => m === undefined],
  ])('a medicine %s on a phone that is offline', async (_what, move, over, holds) => {
    const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
    const gone = move === 3;
    if (gone) { laptop.use(); await laptop.sync.recordsPort(ctx).del('intake', `intake-1-${STOCK_SLOT}`); }
    await laptop.edit(over);
    if (gone) { await laptop.api('/api/medications/1', 'DELETE'); await laptop.flush(); }
    offline = true;
    await MOVES[move][1](phone);
    offline = false;
    await settle(false);
    for (const d of [phone, laptop]) expect(holds(await d.stored())).toBe(true);
  }, 30000);

  // Accepted limits (Archie's ruling on med-vd9k). A change here is a decision,
  // not a repair of the test.
  describe('known limits', () => {
    const counts = async (...devices) => Promise.all(devices.map(async (d) => (await d.stored()).inventory_count));

    it('two offline phones move the stock: each stores its own number until the next stock write, both show the right one', async () => {
      const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
      offline = true;
      await phone.take();
      await laptop.api('/api/medications/1/restock', 'POST', { quantity: 20 });
      offline = false;
      const all = { dosage: '100mg', times: 1, stock: 49, dose: 'TAKEN' };
      expect(await settle()).toEqual([all, all]);
      expect(await counts(phone, laptop)).toEqual([29, 50]);
      await phone.api('/api/medications/1/restock', 'POST', { quantity: 1 });
      expect((await settle()).map((s) => s.stock)).toEqual([50, 50]);
    }, 30000);

    it('a restock that starts tracking loses that to an edit made elsewhere without it', async () => {
      const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx, { count: null });
      await laptop.edit();
      offline = true;
      await phone.api('/api/medications/1/restock', 'POST', { quantity: 20 });
      expect((await phone.shows()).stock).toBe(20);
      offline = false;
      const all = { ...EDITED, stock: undefined, dose: 'PENDING' };
      expect(await settle()).toEqual([all, all]);
      expect(await phone.sync.recordsPort(ctx).list('stock')).not.toEqual([]); // the refill itself is kept
    }, 30000);

    it('an edit on a device whose clock is set back ties with a stock write: each keeps its own until the next edit', async () => {
      const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
      const read = (await laptop.stored()).clientTs;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => read - 1e6);
      await laptop.edit();
      clock.mockRestore();
      offline = true;
      await phone.take();
      offline = false;
      const [onPhone, onLaptop] = await settle();
      expect([(await phone.stored()).clientTs, (await laptop.stored()).clientTs]).toEqual([read + 1, read + 1]);
      expect(onPhone).toEqual({ dosage: '100mg', times: 1, stock: 29, dose: 'TAKEN' });
      expect(onLaptop).toEqual({ ...EDITED, stock: 29, dose: 'TAKEN' });
      await laptop.edit();
      expect((await settle()).map((s) => s.dosage)).toEqual(['200mg', '200mg']);
    }, 30000);
  });
});

// bd med-ggsf: after three refusals a device sends nothing by itself any more.
describe('Try again on a stopped sync', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); });

  const bp = (id, clientTs, systolic = 120) => ({ recordId: id, clientTs, deleted: false, systolic, diastolic: 80, measured_at: '2026-07-02T08:00:00Z' });
  const posts = (server) => server.requests.filter((r) => r === 'POST ops').length;
  const queue = (d, ctx, type, rec) => d.sync.writeRecord(ctx, type, rec, undefined, { flush: false });
  const refuse3 = async (d, ctx) => { for (let i = 0; i < 3; i += 1) expect(await d.sync.flushConfirmed(ctx)).toBe(false); };

  // Device A with bp-1..3 waiting, stopped by three refusals.
  async function stopped(status = 413) {
    const server = syncServer();
    const ctx = await fixtureAccount();
    const a = await device(server, ctx);
    await a.sync.pullOnOpen(ctx);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    const told = vi.fn();
    a.sync.startReconnectAutoDrain(ctx, { onSyncStopped: told });
    for (let i = 1; i <= 3; i += 1) await queue(a, ctx, 'bp', bp(`bp-${i}`, 1000 + i));
    server.appendStatus = () => status;
    await a.sync.flushConfirmed(ctx);
    await a.sync.flushConfirmed(ctx);
    expect((await a.sync.getSyncStatus(ctx)).wedged).toBe(false); // one or two refusals are not a stop
    expect(told).not.toHaveBeenCalled();
    await a.sync.flushConfirmed(ctx);
    expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ wedged: true, pendingCount: 3, writeError: { status } });
    expect(told).toHaveBeenCalledTimes(1);
    server.requests.length = 0;
    return { server, ctx, a };
  }

  it.each([413, 400])('refused again (%i): one request, every entry kept, still stopped', async (status) => {
    const { server, ctx, a } = await stopped(status);
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: true, refused: true, pendingCount: 3, offline: false, writeError: { status } });
    await a.sync.requestFreshDrain(ctx);
    expect(posts(server)).toBe(1);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3']);
  });

  it('once there is room every entry arrives once, in its last version, and sync goes on by itself', async () => {
    const { server, ctx, a } = await stopped();
    await a.sync.writeRecord(ctx, 'bp', bp('bp-1', 2000, 130));
    await a.sync.writeRecord(ctx, 'bp', bp('bp-1', 3000, 140));
    server.appendStatus = null;
    await a.sync.pullOnOpen(ctx);
    expect(posts(server)).toBe(0); // room alone does not start it again
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    await queue(b, ctx, 'bp', bp('bp-b', 2500)); // another device wrote right before
    expect(await b.sync.flushConfirmed(ctx)).toBe(true);
    a.use();
    vi.stubGlobal('fetch', server.fetch);
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, writeError: null, pendingCount: 0 });
    // In the queue's own order; twice, as after any write of another device: the
    // first copies were encrypted for the seqs bp-b took, nobody can read them.
    expect(server.tags()).toEqual(['bp:bp-b', 'bp:bp-1', 'bp:bp-2', 'bp:bp-3', 'bp:bp-1', 'bp:bp-2', 'bp:bp-3']);
    await a.sync.requestFreshDrain(ctx);
    expect(await a.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3', 'bp-b']);
    await queue(a, ctx, 'bp', bp('bp-4', 4000));
    expect(await a.sync.flushConfirmed(ctx)).toBe(true);
    b.use();
    await b.sync.pullOnOpen(ctx);
    expect(await b.ids(/^bp-/)).toEqual(['bp-1', 'bp-2', 'bp-3', 'bp-4', 'bp-b']);
    expect((await b.sync.readAllLiveRecords(ctx)).find((r) => r.recordId === 'bp-1').systolic).toBe(140);
  });

  it('an entry made while the retry is on its way is sent too', async () => {
    const { server, ctx, a } = await stopped();
    server.appendStatus = null;
    let once = true;
    server.beforeAppend = async () => { if (once) { once = false; await queue(a, ctx, 'bp', bp('bp-1', 5000, 150)); } };
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, pendingCount: 0 });
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    expect((await b.sync.readAllLiveRecords(ctx)).find((r) => r.recordId === 'bp-1').systolic).toBe(150);
  });

  it('a first part lands and the rest is refused: still stopped, only the rest waits', async () => {
    const { server, ctx, a } = await stopped();
    for (let i = 0; i < 520; i += 1) await queue(a, ctx, 'weight', { recordId: `w-${i}`, clientTs: 5000 + i, deleted: false, weight: 70 });
    let n = 0;
    server.appendStatus = () => { n += 1; return n > 1 ? 413 : 0; };
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: true, pendingCount: 23 });
    server.appendStatus = null;
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, pendingCount: 0 });
    const b = await device(server, ctx); // compacted meanwhile: what a new device gets counts
    await b.sync.pullOnOpen(ctx);
    expect(await b.ids(/^(bp|w)-/)).toHaveLength(523);
  }, 30000);

  it.each([
    ['the connection breaks', () => { throw new TypeError('offline'); }],
    ['the server answers 503', () => new Response('', { status: 503 })],
  ])('a first part lands, then %s: still stopped for the same reason, no other drain sends the rest', async (_what, broken) => {
    const { server, ctx, a } = await stopped();
    for (let i = 0; i < 520; i += 1) await queue(a, ctx, 'weight', { recordId: `w-${i}`, clientTs: 5000 + i, deleted: false, weight: 70 });
    server.appendStatus = null;
    let n = 0;
    vi.stubGlobal('fetch', async (url, init) => {
      if (init?.method !== 'POST') return server.fetch(url, init);
      n += 1;
      return n > 1 ? broken() : server.fetch(url, init);
    });
    const trying = a.sync.retryStoppedSync(ctx);
    const drained = a.sync.requestFreshDrain(ctx);
    expect(await trying).toMatchObject({ wedged: true, refused: false, offline: true, pendingCount: 23, writeError: { status: 413 } });
    await drained;
    vi.stubGlobal('fetch', server.fetch);
    server.requests.length = 0;
    await a.sync.pullOnOpen(ctx);
    expect(server.requests.filter((r) => r.startsWith('POST'))).toEqual([]); // nor a saved state with the unsent rest
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, writeError: null, pendingCount: 0 });
    const b = await device(server, ctx);
    await b.sync.pullOnOpen(ctx);
    expect(await b.ids(/^(bp|w)-/)).toHaveLength(523);
  }, 30000);

  // Another tab saves an entry right after the retry has read its queue as sent.
  it.each([
    ['accepted: sent before sync goes on', false, null, { wedged: false, refused: false, pendingCount: 0 }],
    ['refused: still stopped', false, 413, { wedged: true, refused: true, pendingCount: 1 }],
    ['refused, and the queue held only a row without its record', true, 413, { wedged: true, refused: true }],
  ])('an entry saved at the very end of the retry, %s', async (_what, orphan, answer, want) => {
    const { server, ctx, a } = await stopped();
    const tab = await openDb();
    if (orphan) {
      await new Promise((resolve) => {
        const tx = tab.transaction('records', 'readwrite');
        for (let i = 1; i <= 3; i += 1) tx.objectStore('records').delete(`bp-${i}`);
        tx.oncomplete = resolve;
      });
    }
    server.appendStatus = null;
    const real = IDBDatabase.prototype.transaction;
    let late = 0;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (names, ...rest) {
      const tx = real.call(this, names, ...rest);
      if (this !== tab && String(names) === 'pending,records' && !late && posts(server) === (orphan ? 0 : 1)) {
        late += 1;
        const other = real.call(tab, ['records', 'pending'], 'readwrite'); // next in line after this read
        other.objectStore('records').put({ ...bp('bp-late', 9000), recordType: 'bp' });
        other.objectStore('pending').put({ recordId: 'bp-late', recordType: 'bp', token: 'late' });
        server.appendStatus = answer && (() => answer);
      }
      return tx;
    });
    const status = await a.sync.retryStoppedSync(ctx);
    expect(late).toBe(1);
    expect(status).toMatchObject(want);
    expect(server.tags().includes('bp:bp-late')).toBe(!answer);
    tab.close();
  });

  it('another device keeps writing in between: still stopped, but not said to be refused', async () => {
    const { server, ctx, a } = await stopped();
    server.appendStatus = null;
    let seq = 0;
    server.beforeAppend = async (post) => {
      if (post.peer) return;
      seq += 1;
      await server.fetch('/api/sync/ops', { method: 'POST', body: JSON.stringify({ peer: true, ops: [{ record_type_tag: `bp:p-${seq}`, nonce: '', ct: '' }] }) });
    };
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: true, refused: false, offline: false, pendingCount: 3 });
    server.beforeAppend = null;
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, pendingCount: 0 });
  });

  it('offline while trying: nothing changes, the next try works', async () => {
    const { server, ctx, a } = await stopped();
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: true, offline: true, pendingCount: 3 });
    vi.stubGlobal('fetch', server.fetch);
    server.appendStatus = null;
    expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, offline: false, pendingCount: 0 });
  });

  it.each([
    ['on Try again', (a, ctx) => a.sync.retryStoppedSync(ctx)],
    ['by itself at the next open', (a, ctx) => a.sync.pullOnOpen(ctx)],
  ])('nothing left to send: sync just goes on, %s', async (_what, go) => {
    const { server, ctx, a } = await stopped();
    const db = await openDb();
    await new Promise((resolve) => { const tx = db.transaction('pending', 'readwrite'); tx.objectStore('pending').clear(); tx.oncomplete = resolve; });
    db.close();
    await go(a, ctx);
    expect(await a.sync.getSyncStatus(ctx)).toMatchObject({ wedged: false, writeError: null });
    expect(posts(server)).toBe(0);
  });

  // The note's sentence about reminders: the relay keeps the last schedule it
  // got, for Telegram and for every device it wakes.
  it('a dose taken on the stopped device is due in the schedule another device uploads, until Try again', async () => {
    const now = Date.parse('2026-07-02T08:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const dose = Date.parse('2026-07-02T09:00:00Z') / 1000;
    const { server, ctx, a } = await stopped();
    let relay = null; // as cloudstore ReplaceScheduleFenced: a lower based_on_seq is refused
    const fetchAll = async (url, init) => {
      if (!String(url).startsWith('/api/push/')) return server.fetch(url, init);
      if (init?.method !== 'PUT') return new Response('{}');
      const body = JSON.parse(init.body);
      if (relay && body.based_on_seq < relay.based_on_seq) return new Response('', { status: 409 });
      relay = body;
      return new Response(null, { status: 204 });
    };
    const due = () => relay.entries.some((e) => e.fire_at_unix === dose);
    const upload = async (d) => {
      d.use();
      relay = relay && { ...relay, entries: null };
      const { recomputeAndPush } = await import('../reminders.js');
      await recomputeAndPush(ctx, { records: d.sync.recordsPort(ctx), timeZone: 'UTC' });
    };
    server.appendStatus = null;
    await queue(a, ctx, 'medication', { recordId: 2, clientTs: 1, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["09:00"]}' });
    await queue(a, ctx, 'reminderdeliverypref', { recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery: 'telegram', verbosity: 'detailed' });
    await a.sync.retryStoppedSync(ctx);
    server.appendStatus = () => 413;
    vi.stubGlobal('fetch', fetchAll);
    await upload(a);
    expect(due()).toBe(true);

    await queue(a, ctx, 'intake', { recordId: `intake-2-${dose}`, clientTs: now, deleted: false, medication_id: 2, scheduled_at: '2026-07-02T09:00:00Z', status: 'TAKEN', taken_at: '2026-07-02T08:00:00Z', source: 'schedule' });
    await refuse3(a, ctx);
    await upload(a);
    expect(due()).toBe(false); // the stopped device's own schedule knows

    const b = await device({ ...server, fetch: fetchAll }, ctx);
    await b.sync.pullOnOpen(ctx);
    await upload(b);
    expect(due()).toBe(true);

    a.use();
    server.appendStatus = null;
    await a.sync.retryStoppedSync(ctx);
    b.use();
    await b.sync.pullOnOpen(ctx);
    await upload(b);
    expect(due()).toBe(false);
  });
});
