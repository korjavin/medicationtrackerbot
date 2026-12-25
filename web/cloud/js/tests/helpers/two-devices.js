// Several devices of one account against one stand-in sync server: real sync.js,
// real crypto, an IndexedDB per device (bd med-y5xo, bd med-w614).
//
// The caller's afterEach undoes the globals: vi.unstubAllGlobals(),
// vi.resetModules() and, after failRecordPut(Once), vi.restoreAllMocks().
import { vi } from 'vitest';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { deriveDataKeys, generateDEK } from '../../crypto.js';

export async function fixtureAccount() {
  return { accountId: 'fixture-account', ...(await deriveDataKeys(generateDEK())) };
}

// GET/POST /api/sync/{ops,snapshot} as internal/cloudstore/sync.go answers them:
// PutSnapshot refuses only a seq ahead of last_seq, ignores one at or below the
// floor, and deletes every op up to its seq.
export function syncServer() {
  let lastSeq = 0;
  let ops = [];
  let snapshot = null;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const s = {
    appendStatus: null, // (post) => status: POST /api/sync/ops is refused with a non-zero one
    opsDown: false, // GET /api/sync/ops answers 503
    snapshotStatus: 0, // non-zero: POST /api/sync/snapshot is refused with it
    snapshotGarbled: false, // GET /api/sync/snapshot answers a ciphertext nobody can decrypt
    old: false, // the build before bd med-y5xo: no X-Import gate, no X-Snapshot-Floor
    loseSnapshotAnswer: false, // POST /api/sync/snapshot is stored, its answer never arrives
    beforeAppend: null, // async (post) => …, runs right before POST /api/sync/ops stores
    bumps: 0, // import bumps accepted
    requests: [], // 'GET ops', 'POST snapshot', … in order
    snapshots: [], // the seqs of the snapshots that landed
    tags: () => ops.map((o) => o.record_type_tag),
    fetch: async (url, init) => {
      const u = new URL(String(url), 'https://account.example');
      const post = init?.method === 'POST' ? JSON.parse(init.body) : null;
      s.requests.push(`${post ? 'POST' : 'GET'} ${u.pathname.split('/').pop()}`);
      if (u.pathname === '/api/sync/ops' && post) {
        const bump = post.ops.some((op) => op.record_type_tag.startsWith('importbump:'));
        if (bump && !s.old && new Headers(init.headers).get('X-Import') !== '2') return json({ error: 'update_required' }, 426);
        if (bump) s.bumps += 1;
        await s.beforeAppend?.(post);
        const refused = s.appendStatus?.(post);
        if (refused) return new Response('', { status: refused });
        const assigned = post.ops.map((op) => { lastSeq += 1; ops.push({ ...op, seq: lastSeq }); return lastSeq; });
        return json({ assigned });
      }
      if (u.pathname === '/api/sync/ops') {
        if (s.opsDown) return new Response('', { status: 503 });
        const limit = Number(u.searchParams.get('limit'));
        const page = ops.filter((o) => o.seq > Number(u.searchParams.get('since'))).slice(0, limit);
        return json({ ops: page, next: page.length === limit ? page.at(-1).seq : null, snapshot_seq: snapshot?.snapshot_seq ?? 0, ledger_cut_seq: null, ledger_cut_at: null });
      }
      if (u.pathname === '/api/sync/snapshot' && post) {
        if (s.snapshotStatus) return new Response('', { status: s.snapshotStatus });
        if (post.snapshot_seq > lastSeq) return new Response('', { status: 400 });
        if (!snapshot || post.snapshot_seq > snapshot.snapshot_seq) {
          snapshot = post;
          s.snapshots.push(post.snapshot_seq);
          ops = ops.filter((o) => o.seq > post.snapshot_seq);
        }
        if (s.loseSnapshotAnswer) throw new TypeError('connection lost'); // stored, never answered
        return new Response(null, { status: 204, headers: s.old ? {} : { 'X-Snapshot-Floor': String(snapshot.snapshot_seq) } });
      }
      if (u.pathname === '/api/sync/snapshot') return snapshot ? json(s.snapshotGarbled ? { ...snapshot, ct: btoa('garbled ciphertext') } : snapshot) : new Response(null, { status: 204 });
      throw new Error(`unexpected fetch ${url}`);
    },
  };
  return s;
}

// One device: its own IndexedDB and its own sync.js instance. Devices are used
// in turn: call use() before going back to one. With the `idb` of an earlier
// one it is that device after a page reload.
export async function device(server, ctx, idb = new IDBFactory()) {
  vi.resetModules();
  vi.stubGlobal('indexedDB', idb);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('BroadcastChannel', undefined); // tabs of one device only
  vi.stubGlobal('fetch', server.fetch);
  const sync = await import('../../sync.js');
  return {
    sync,
    idb,
    use:() => vi.stubGlobal('indexedDB', idb),
    // The live record ids that match `pattern`, sorted.
    ids: async (pattern) => (await sync.readAllLiveRecords(ctx)).map((r) => r.recordId).filter((id) => pattern.test(id)).sort(),
  };
}

// The next `times` writes of record `id` into any device's `records` store fail
// and abort their transaction, as IndexedDB does on a full disk; later ones work,
// as do all after vi.restoreAllMocks().
export const failRecordPutOnce = (id) => failRecordPut(id, 1);
export function failRecordPut(id, times = Infinity) {
  const realPut = IDBObjectStore.prototype.put;
  let left = times;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function put(value, ...rest) {
    const req = realPut.call(this, value, ...rest);
    if (left && this.name === 'records' && value?.recordId === id) {
      left -= 1;
      this.transaction._abort('QuotaExceededError'); // sets tx.error, which abort() does not
    }
    return req;
  });
}

// Uploads this device's store as the account: an import that adds nothing.
export async function uploadStore(sync, ctx) {
  await sync.replaceAllRecords((here) => ({ records: here }), { armImport: true });
  return sync.forceSnapshot(ctx);
}

// Two devices with one medicine on both (bd med-vd9k): 100mg at 00:00, stock 30
// unless `count` says otherwise, one dose due at STOCK_SLOT. `phone` is the one
// that has not pulled what `laptop` edits.
export const STOCK_SLOT = 1767225600; // 2026-01-01T00:00:00Z
const STOCK_DOSE = `intake-1-${STOCK_SLOT}`;
const TIMES = (...times) => JSON.stringify({ type: 'daily', times });
export async function medicineOnTwoDevices(server, ctx, { count = 30 } = {}) {
  // The reminder upload that follows a write is delayed: it would run in a later test.
  vi.doMock('../../reminders.js', async (original) => ({
    ...(await original()), scheduleReminderRecompute: () => {}, cancelMedRefire: async () => {}, rearmMedRefire: async () => {},
  }));
  const load = async () => {
    const d = await device(server, ctx);
    const { createApiRouter } = await import('../../apishim.js');
    const router = createApiRouter(ctx, { origin: 'ui', timeZone: 'UTC', win: {}, rxnorm: null });
    const api = (path, method, body) => { d.use(); return router(path, method, body); };
    const med = async () => (await api('/api/medications?archived=true', 'GET'))[0];
    return Object.assign(d, {
      api,
      med,
      pull: () => { d.use(); return d.sync.pullOnOpen(ctx); },
      flush: () => { d.use(); return d.sync.flushConfirmed(ctx); },
      take: () => api('/api/doses/act', 'POST', { occ_ids: [STOCK_DOSE], action: 'take' }),
      edit: async (over = { dosage: '200mg', schedule: TIMES('00:00', '12:00') }) => {
        await api('/api/medications/1', 'POST', { ...(await med()), ...over });
        await d.sync.flushConfirmed(ctx);
        await new Promise((r) => { setTimeout(r, 5); }); // what the phone writes next is later
      },
      stored: async () => (await d.sync.recordsPort(ctx).list('medication')).find((r) => r.recordId === 1),
      shows: async () => {
        const m = await med();
        const [dose] = (await d.sync.recordsPort(ctx).list('intake')).filter((r) => r.recordId === STOCK_DOSE);
        return { dosage: m.dosage, times: JSON.parse(m.schedule).times.length, stock: m.inventory_count, dose: dose.status };
      },
    });
  };
  const phone = await load();
  await phone.pull();
  const put = (type, body) => phone.sync.writeRecord(ctx, type, { clientTs: Date.now() - 1e6, deleted: false, ...body }, undefined, { flush: false });
  await put('medication', {
    recordId: 1, name: 'A', dosage: '100mg', schedule: TIMES('00:00'), archived: false, supplement: false, start_date: null, end_date: null,
    inventory_count: count, tz_shift_policy: 'flexible', created_at: '2025-12-01T00:00:00.000Z',
  });
  await put('intake', {
    recordId: STOCK_DOSE, medication_id: 1, scheduled_at: new Date(STOCK_SLOT * 1000).toISOString(), status: 'PENDING',
    taken_at: null, snoozed_until: null, source: 'schedule',
  });
  await phone.flush();
  const laptop = await load();
  await laptop.pull();
  vi.doUnmock('../../reminders.js');
  // Both sync until neither has news for the other.
  const settle = async (show = true) => {
    for (let i = 0; i < 2; i += 1) for (const d of [phone, laptop]) { await d.pull(); await d.flush(); }
    return show ? [await phone.shows(), await laptop.shows()] : null;
  };
  return { phone, laptop, settle };
}
