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
    opsDown: false, // GET /api/sync/ops answers 503
    snapshotStatus: 0, // non-zero: POST /api/sync/snapshot is refused with it
    snapshotGarbled: false, // GET /api/sync/snapshot answers a ciphertext nobody can decrypt
    requests: [], // 'GET ops', 'POST snapshot', … in order
    snapshots: [], // the seqs of the snapshots that landed
    tags: () => ops.map((o) => o.record_type_tag),
    fetch: async (url, init) => {
      const u = new URL(String(url), 'https://account.example');
      const post = init?.method === 'POST' ? JSON.parse(init.body) : null;
      s.requests.push(`${post ? 'POST' : 'GET'} ${u.pathname.split('/').pop()}`);
      if (u.pathname === '/api/sync/ops' && post) {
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
        return new Response(null, { status: 204 });
      }
      if (u.pathname === '/api/sync/snapshot') return snapshot ? json(s.snapshotGarbled ? { ...snapshot, ct: btoa('garbled ciphertext') } : snapshot) : new Response(null, { status: 204 });
      throw new Error(`unexpected fetch ${url}`);
    },
  };
  return s;
}

// One device: its own IndexedDB and its own sync.js instance. Devices are used
// in turn: call use() before going back to one.
export async function device(server, ctx) {
  vi.resetModules();
  const idb = new IDBFactory();
  vi.stubGlobal('indexedDB', idb);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('BroadcastChannel', undefined); // tabs of one device only
  vi.stubGlobal('fetch', server.fetch);
  const sync = await import('../../sync.js');
  return {
    sync,
    use: () => vi.stubGlobal('indexedDB', idb),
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
      this.transaction.abort();
    }
    return req;
  });
}
