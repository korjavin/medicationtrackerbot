// Client sync engine: docs/cloud-mode.md "Sync protocol" + docs/cloud-crypto.md
// "Oplog record / snapshot". Pull-on-open + push-on-write against
// /api/sync/ops and /api/sync/snapshot, with a local IndexedDB mirror (via
// localdb.js) so the unlocked shell has something to render offline. Records
// are { recordId, clientTs, deleted, ...body }, merged by last-write-wins on
// clientTs; recordsPort() below exposes the generic list/put/del trio that
// web/domain/'s domain modules are built on.
import { encryptRecord, decryptRecord, encryptSnapshot, decryptSnapshot, toBase64, fromBase64, gzip, gunzip, isGzip } from './crypto.js';
import { cachedDb, dropCachedDb, onCachedDbDropped, onWriteRefused, abortFor, txFailed, TxError } from './localdb.js';
import { mergeGamificationJournal } from '../../domain/gamification.js';
import { mergeIntake, LEDGERCUT_RECORD_ID, LEDGERCUT_RECORD_TYPE } from '../../domain/medintake.js';
import { mergeSleep, sameBody, isLiveSleepDayRow } from '../../domain/healthsource.js';
import { mergeTzFloor } from '../../domain/settings.js';
import { deleteTie, finishStands, mergeWorkoutSession, tiedSessions } from '../../domain/workoutsession.js';

// Task 6: the NK (push notification key) is itself a vault record so every
// enrolled device converges on the same one via the ordinary oplog, exactly
// like a note (docs/cloud-crypto.md "The push key (NK)"). Fixed singleton id
// — an account has exactly one NK.
const NK_RECORD_TYPE = 'nk';
const NK_RECORD_ID = 'nk';
const OPS_PAGE_LIMIT = 200;
// docs/plans/2026-07-03-cloud-c0c-sync-push-relay.md Task 3: snapshot once the
// un-compacted oplog tail passes this many ops.
const SNAPSHOT_THRESHOLD = 500;
// ...and at most once per this interval per device (med-356i): each snapshot
// re-uploads the whole vault and the server then deletes the oplog below it, so
// a device that legitimately writes a lot (a Mi-Band history drain) would
// otherwise compact on every flush. The floor bounds full-vault uploads per day
// and keeps ~half a day of live oplog for forensics. forceSnapshot ignores it.
// Don't raise SNAPSHOT_THRESHOLD instead — a new device pages the whole oplog.
const MIN_SNAPSHOT_INTERVAL_MS = 12 * 60 * 60 * 1000;
// ...unless the tail grows past this many ops anyway: the server's account
// quota counts retained oplog bytes too, so an unbounded cooldown could 413 a
// heavy writer into a sync wedge that a compaction would have avoided. An ops
// 413 (quota) also clears lastSnapshotAt, covering a few fat ops the count misses.
// ponytail: op count, not bytes — switch to a byte budget if ops grow fat.
const SNAPSHOT_FORCE_OPS = SNAPSHOT_THRESHOLD * 4;

// flushPending drains 'pending' in successive chunks, each bounded to match the
// server's per-request caps (sync.go maxOpsPerBatch / maxSyncOpsBodyBytes). A
// bulk import (a Mi-Band .nxk drains hundreds of day-batch records; med-0ol) or
// a backlog that piled up while offline queues far more pending than one POST
// may carry — posting them all at once trips the server's 500-op / 1 MiB caps
// with a permanent 400 that blind retries can never clear (med-0ol.2/.5). The
// ordinary 1-2-record write still posts in a single chunk, unchanged.
const MAX_OPS_PER_BATCH = 500; // == sync.go maxOpsPerBatch
const FLUSH_MAX_BODY_BYTES = 900 * 1024; // stay under the server's 1 MiB body cap

// A bare fetch() has no timeout, so a half-open connection (captive portal,
// degraded network — NOT clean airplane mode, which rejects fast) hangs the
// awaited fetch forever. Every /api/sync/* call below therefore goes through
// timedFetch, which aborts after SYNC_FETCH_TIMEOUT_MS and rejects like any
// other network failure — landing in each call site's existing `catch { offline
// = true; ... }` degrade path, so pending rows/markers stay put and the next
// pullOnOpen retries. This is what keeps a stalled boot from wedging the mount
// (med-gvk.2). 10s mirrors rxnorm.js / aiclient.js's FETCH_TIMEOUT_MS.
const SYNC_FETCH_TIMEOUT_MS = 10000;
function timedFetch(url, opts) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SYNC_FETCH_TIMEOUT_MS);
  return fetch(url, { ...opts, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Consecutive permanent-error flush opens before syncing pauses (med-0ol.7).
// #613 stopped the tight loop but a doomed batch still re-POSTs once per open,
// forever. After this many permanent 4xx failures, flushPending gives up and
// sets syncWedged so it stops re-posting the un-acceptable batch. The app says
// so (cloud-boot syncStopped) and "Try again" sends the queue once more
// (retryStoppedSync). Transient errors (5xx/offline) never count.
const WRITE_ERROR_BUDGET = 3;

// record_type_tag is the only wire field the server stores unencrypted
// alongside the ciphertext (opWire.RecordTypeTag) — packing "<type>:<recordId>"
// into it lets the reading client recover record_type/record_id for the AAD
// binding without a schema change, and costs nothing: neither was ever
// confidential (docs/cloud-crypto.md AAD only binds already-visible metadata).
function makeTag(recordType, recordId) {
  return `${recordType}:${recordId}`;
}
function parseTag(tag) {
  const idx = tag.indexOf(':');
  return { recordType: tag.slice(0, idx), recordId: tag.slice(idx + 1) };
}

let offline = false;
// 401 = server session expired — distinct from network-offline. Pending ops are
// never dropped; the user re-runs the passkey ceremony to re-mint the session.
let authExpired = false;
// Why this device could not store what it pulled last (the error's name; a full
// disk, mostly), else null (bd med-w614). The cursor stays below the change, so
// nothing is pushed or compacted until a pull gets past it: a push would be
// predicted from a cursor known to be behind.
let storeFailed = null;
let healTried = false; // pullOnOpen's one reload of a marked store per page load
// 426 = the server's writer gate (med-wi09.5): this build is too old to write.
// Not a write error and not offline: pushes pause for the rest of this page
// load, pulls keep running, 'pending' is kept untouched (and so still exports),
// and nothing counts against WRITE_ERROR_BUDGET — a wedge's "reset local sync"
// would discard exactly the queued writes. In-memory on purpose: a reload loads
// the new build, which clears it and re-posts the queue unchanged.
let updateRequired = false;
let onUpdateRequired = null;
// Exported for push.js: a 426 on the schedule PUT (med-wi09.22) raises the
// same surface.
export function markUpdateRequired() {
  offline = false;
  if (updateRequired) return;
  updateRequired = true;
  if (onUpdateRequired) onUpdateRequired();
}
// Told when syncWedged is set (startReconnectAutoDrain): mostly a write's own
// inline push does that, which no drain reports.
let onSyncStopped = null;
function isUpdateRequiredStatus(status) {
  return status === 426;
}
// Every oplog push and snapshot POST declares the v2 dose ledger (bd
// med-wi09.12): once the account's ledger cut is set the server answers 426 to
// a writer without it (med-wi09.8). A header only — queued legacy payloads go
// up unchanged and the intake reducer still ranks them legacy. The reminder
// schedule PUT (push.js) sends the same headers and takes the same gate
// (med-wi09.22).
export const WRITE_HEADERS = { 'Content-Type': 'application/json', 'X-Ledger': '2' };
// The dose-ledger generation this bundle derives with — the X-Ledger number.
// The reminder horizon PUT carries it as `generation` (relay fencing, bd
// med-wi09.14): the relay compares based_on_seq only within one generation.
export const LEDGER_GENERATION = 2;

// The pull's ledger_cut_at is the account's cut; the local ledgercut singleton
// carries it as `at` for the projection (medintake.js loadCutMs). A local-only
// overwrite — the server already holds the cut, so nothing is queued.
async function adoptLedgerCut(cutAt, epoch) {
  if (typeof cutAt !== 'string') return false;
  return withRecordsLock(async () => {
    if (epochMoved(epoch)) return false;
    const existing = await getRecord(LEDGERCUT_RECORD_ID);
    if (existing && !existing.deleted && existing.at === cutAt) return false;
    return putRecordIfEpoch({
      ...(existing || {}), recordId: LEDGERCUT_RECORD_ID, recordType: LEDGERCUT_RECORD_TYPE, clientTs: 0, deleted: false, at: cutAt,
    }, epoch);
  });
}

// Serializes the record-store mutations that must not interleave:
// replaceAllRecords() reads the pending queue, then clears the whole store and
// re-lays a snapshot; a write landing between the read and the clear would be
// wiped and its 'pending' row orphaned (flushPending skips a row with no
// record). A single-slot promise queue makes the two regions mutually
// exclusive in this tab; across tabs, the write puts record and pending row in
// one transaction and the replace re-reads 'pending' inside its clearing one
// (bd med-hw4s).
//
// applyIncoming is held here too (bd med-qhpu): it is the OTHER get-then-put on
// the same rows, so unlocked it could interleave with writeRecord's — and
// writeRecord's put-if-absent mode (derived materialization) is only atomic if
// nothing can land a row between its absence check and its put.
//
// The locked regions never nest, so this can't deadlock: nothing inside one
// calls pullTail/flushPending/replaceAllRecords (writeRecord fires its flush
// AFTER the region closes; resetLocalSync calls pullOnOpen after its own).
// ponytail: module-global lock; fine for one device's serial sync.
let recordsLock = Promise.resolve();
function withRecordsLock(fn) {
  const run = recordsLock.then(fn, fn);
  recordsLock = run.then(() => {}, () => {}); // keep the queue alive past a failure
  return run;
}

// bd med-7jgk — bumped by resetLocalSync's wipe and by a DB drop that may have
// wiped the store (deleteDatabase, forced close; not a benign reopen). A
// bootstrap or tail pull that began before either lands neither its snapshot
// nor its cursor: they predate the wipe and would overwrite the re-bootstrap,
// or pair its records with a stale cursor. Writes check it inside their
// transaction callback, so withDb's reopen-and-retry rechecks it after a
// wiping drop, and a tx created before reset's bump runs before its wipe.
// Merges (applyIncoming, adoptLedgerCut) check it under the records lock,
// which reset's bump holds.
//
// bd med-0vdh — syncEpoch is per tab, so resetLocalSync also writes a fresh
// random generation (sync_meta 'syncGen') inside its wipe; another tab's flight
// sees it moved. A captured epoch is { mem, gen }; guarded writes compare gen
// inside their own transaction (inGen), so no other tab's wipe can slip between
// check and write. An older bundle's reset clears sync_meta, so gen drops to 0
// — a move too, unless it was 0 already (then unfenced, as before).
let syncEpoch = 0;
const SYNC_GEN_KEY = 'syncGen';
// Fresh per import replace (no epoch), written with its records: a snapshot
// clears importRejected only if it read the store under the current one.
const IMPORT_GEN_KEY = 'importGen';
export const readImportGen = () => withStore('sync_meta', 'readonly', (store) => reqToPromise(store.get(IMPORT_GEN_KEY)));
// bd med-yrq1 — the forceSnapshotPending marker's import identity is importGen
// too: a cloud import's replace (armImport) sets it in the tx that writes its
// importGen, and a flight clears the marker only if importGen still equals what
// its snapshot read.
// bd med-y5xo — IMPORT_MARK is the start of an import, whole: it takes the
// refusal or error of the one before away, a wedge too. Written by that
// replace and nowhere else. Written again on an import under way it would
// take away how that one ended.
// importOvertaken: the importGen of an import that did not reach the account and
// whose notice nobody has tapped away; a later merge leaves it (keepNotice).
const IMPORT_MARK = { forceSnapshotPending: true, snapshotError: null, snapshotErrorSeq: null, syncWedged: false, writeErrorStreak: 0, importRejected: false, importSent: null, restoreBlocked: null };
// bd med-y5xo — the importGen whose marker was armed by a build that moves the
// cursor only past changes it holds. A pending marker whose importGen is not
// this one comes from an older build, whose cursor may have jumped past another
// device's changes (rewindOldImport). NO_IMPORT_GEN: marked by an older build, never replaced.
const IMPORT_HONEST_KEY = 'importHonest';
const NO_IMPORT_GEN = 'none';
// importSent: the seq of the bump the cursor moved onto, whose snapshot upload
// got no usable answer yet. Whether a snapshot at or above it carries this
// import: importIdOf. An import that began in an older build and ended there
// can't be told, so that one counts as overtaken.
// bd med-pzc6 — an import the server refused stays on this device only, and
// syncing goes on beside it, until the account's saved state is past this
// device's cursor. Nothing can be pulled then without loading that over the
// refused records, so syncing pauses both ways (bootstrap, block):
// restoreBlocked: { gen, cursor }, the syncGen and localLastSeq at that moment.
// It counts only while both are
// unchanged: a reset, a new import, or an older tab that loaded the account
// anyway ends it. readMeta answers it as syncWedged too, so whatever stops on
// that stops here; syncWedged is stored with it for tabs of an older build.
// importRefusedAt: { gen, importGen } at the refusal. The same import under
// another syncGen = an older tab loaded the account over it: the refused records
// are gone. No stamp for this importGen = refused by an older build.
// importMerged: the importGen of an import that was a merge ("Keep both").
const isBlock = (block, gen, cursor) => !!block && block.gen === (gen ?? 0) && block.cursor === (cursor ?? null);
const refusal = (epoch, importGen, status) => ({ snapshotError: { status, at: Date.now() }, importRejected: true, importRefusedAt: { gen: epoch.gen, importGen } });
const IMPORT_ENDED = { forceSnapshotPending: false, importSent: null, importRejected: false, snapshotError: null, snapshotErrorSeq: null };
// An import the server refused for good, from the stored values (readMeta's
// importRefused also knows whether its records are still here). The seq-less
// snapshotError is a refusal from before importRejected existed.
const importRefused = (stored) => !!stored.importRejected || (!!stored.snapshotError && stored.snapshotErrorSeq == null);
const importIdOf = (rows) => rows.find((r) => r.recordId === IMPORT_BUMP_RECORD_ID)?.id;
const epochMoved = (epoch) => epoch !== undefined && epoch.mem !== syncEpoch;
async function captureEpoch() {
  const mem = syncEpoch;
  const gen = await withStore('sync_meta', 'readonly', (store) => reqToPromise(store.get(SYNC_GEN_KEY)));
  return { mem, gen: gen ?? 0 };
}
async function genMoved(epoch) {
  return epochMoved(epoch) || (await captureEpoch()).gen !== epoch.gen;
}
// Runs fn inside the caller's transaction (which must span sync_meta) once
// `epoch` still holds there; the returned holder's `ok` says whether it ran.
function inGen(meta, epoch, fn) {
  const held = { ok: !epochMoved(epoch) };
  if (!held.ok) return held;
  if (epoch === undefined) { fn(); return held; }
  const imported = meta.get(IMPORT_GEN_KEY);
  // Also as an older build stores a refusal (importRefused).
  const refusedNow = {};
  for (const key of ['importRejected', 'snapshotError', 'snapshotErrorSeq']) {
    const stored = meta.get(key);
    stored.onsuccess = () => { refusedNow[key] = stored.result; };
  }
  const req = meta.get(SYNC_GEN_KEY);
  req.onsuccess = () => {
    if ((req.result ?? 0) === epoch.gen && (!('refusedAsStored' in epoch) || importRefused(refusedNow) === epoch.refusedAsStored) && (!('importGen' in epoch) || (imported.result ?? NO_IMPORT_GEN) === (epoch.importGen ?? NO_IMPORT_GEN))) fn();
    else held.ok = false;
  };
  return held;
}
function writeMetaIfEpoch(epoch, patch) {
  return withStore('sync_meta', 'readwrite', (store) => inGen(store, epoch, () => {
    for (const [key, value] of Object.entries(patch)) store.put(value, key);
  })).then((held) => held.ok);
}
// The operational ctx is {accountId, kData, kMac}: non-extractable leaf keys
// from the warm-unlock cache (unlock.js warmUnlock); every record and snapshot
// path goes through here and never sees raw key bytes.
async function getKData(ctx) {
  if (!ctx.kData) throw new Error('sync: ctx carries no kData leaf key');
  return ctx.kData;
}

// --- local IDB mirror ---------------------------------------------------

// Run fn against the shared cached connection. If the handle was closed out from
// under us (versionchange, external close), db.transaction() throws
// InvalidStateError — drop the cache, reopen once, and retry. Local mode refuses
// the retry too (localStoreDropped, at the end): the reopened store may be empty.
async function withDb(fn, { probe = false } = {}) {
  if (localStoreGone && !probe) throw new LocalStoreGoneError(); // before anything is opened
  const use = (db) => {
    if (localStoreGone && !probe) throw new LocalStoreGoneError();
    return fn(db);
  };
  let db = await cachedDb();
  try {
    return await use(db);
  } catch (err) {
    if (err && err.name === 'InvalidStateError') {
      if (!probe) localStoreDropped();
      if (localStoreGone && !probe) throw new LocalStoreGoneError();
      dropCachedDb();
      db = await cachedDb();
      return await use(db);
    }
    // A bare failed request (reqToPromise): from here on it can't be mistaken
    // for a cancelled network call, which has the same name, AbortError.
    throw err instanceof DOMException ? new TxError({ error: err }) : err;
  }
}

// One readwrite transaction over `names`; resolves fn(tx)'s result on commit.
function withTx(names, fn, options) {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite', options);
    const result = fn(tx);
    // Handled by the caller only if the transaction completes.
    Promise.resolve(result).catch(() => {});
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
  }));
}

export async function withStore(storeName, mode, fn) {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const result = fn(store);
    Promise.resolve(result).catch(() => {}); // as in withTx
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
  }));
}

export function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readMeta() {
  return withDb(async (db) => {
    const tx = db.transaction('sync_meta', 'readonly');
    const store = tx.objectStore('sync_meta');
    const [localLastSeq, lastSnapshotSeq, lastSyncedAt, integrityErrors, forceSnapshotPending, snapshotError, snapshotErrorSeq, writeError, clockSkewMs, writeErrorStreak, syncWedged, lastSnapshotAt, importBumpSeq, importRejected, importGen, importHonest, importSent, importOvertaken, inboxKeyUnreadSeq, syncGen, block, refusedAt, importMerged] = await Promise.all([
      reqToPromise(store.get('localLastSeq')),
      reqToPromise(store.get('lastSnapshotSeq')),
      reqToPromise(store.get('lastSyncedAt')),
      reqToPromise(store.get('integrityErrors')),
      reqToPromise(store.get('forceSnapshotPending')),
      reqToPromise(store.get('snapshotError')),
      reqToPromise(store.get('snapshotErrorSeq')),
      reqToPromise(store.get('writeError')),
      reqToPromise(store.get('clockSkewMs')),
      reqToPromise(store.get('writeErrorStreak')),
      reqToPromise(store.get('syncWedged')),
      reqToPromise(store.get('lastSnapshotAt')),
      reqToPromise(store.get('importBumpSeq')),
      reqToPromise(store.get('importRejected')),
      reqToPromise(store.get(IMPORT_GEN_KEY)),
      reqToPromise(store.get(IMPORT_HONEST_KEY)),
      reqToPromise(store.get('importSent')),
      reqToPromise(store.get('importOvertaken')),
      reqToPromise(store.get('inboxKeyUnreadSeq')),
      reqToPromise(store.get(SYNC_GEN_KEY)),
      reqToPromise(store.get('restoreBlocked')),
      reqToPromise(store.get('importRefusedAt')),
      reqToPromise(store.get('importMerged')),
    ]);
    // A 426 error/streak/wedge in the shared sync_meta was written by a pre-v2
    // bundle's tab (this build never counts a 426: markUpdateRequired), which
    // wedges after three. This build sends X-Ledger: 2, so the server accepts
    // that same queue from it: ignore the gate wedge and keep flushing; if the
    // push is still refused, it raises "Update required", never the reset hint
    // that would discard the queue both tabs share (bd med-wi09.12 MED-3).
    const gateWedge = writeError != null && isUpdateRequiredStatus(writeError.status);
    const importId = importGen ?? NO_IMPORT_GEN;
    const refusedGone = refusedAt?.importGen === importId && refusedAt.gen !== (syncGen ?? 0);
    const refused = !refusedGone && importRefused({ importRejected, snapshotError, snapshotErrorSeq });
    const restoreBlocked = isBlock(block, syncGen, localLastSeq);
    // Stored by a block that is over, not by the refusals that stop syncing.
    const blockOver = !!block && !restoreBlocked && !((writeErrorStreak ?? 0) >= WRITE_ERROR_BUDGET);
    return {
      localLastSeq: localLastSeq ?? null,
      lastSnapshotSeq: lastSnapshotSeq ?? 0,
      lastSyncedAt: lastSyncedAt ?? null,
      integrityErrors: integrityErrors ?? 0,
      forceSnapshotPending: forceSnapshotPending ?? false,
      snapshotError: snapshotError ?? null,
      writeError: gateWedge ? null : (writeError ?? null),
      clockSkewMs: clockSkewMs ?? 0,
      snapshotErrorSeq: snapshotErrorSeq ?? null,
      writeErrorStreak: gateWedge ? 0 : (writeErrorStreak ?? 0),
      syncWedged: restoreBlocked || (!gateWedge && !blockOver && (syncWedged ?? false)),
      lastSnapshotAt: lastSnapshotAt ?? null,
      importBumpSeq: importBumpSeq ?? null,
      refusedAsStored: importRefused({ importRejected, snapshotError, snapshotErrorSeq }), // importRefused is the answer
      importRefused: refused,
      restoreBlocked,
      importMerged: importMerged != null && importMerged === importId,
      importGen: importId,
      importIsOld: (!!forceSnapshotPending || refused) && importHonest !== importId,
      importSent: importSent ?? null,
      importOvertaken: importOvertaken ?? false,
      inboxKeyUnreadSeq: inboxKeyUnreadSeq ?? 0,
    };
  });
}

async function writeMeta(patch) {
  await withStore('sync_meta', 'readwrite', (store) => {
    for (const [key, value] of Object.entries(patch)) store.put(value, key);
  });
}

async function getRecord(recordId) {
  return withStore('records', 'readonly', (store) => reqToPromise(store.get(recordId))).then((r) => r ?? null);
}

// --- plaintext records memo (med-90w.1) ----------------------------------
// listRecords is fired ~8+ times per section-open and each call re-opened IDB,
// getAll'd + structured-cloned + filtered + sorted a type's whole history. This
// module-level cache holds the canonical filtered+sorted array per type,
// invalidated PRECISELY at every physical write funnel (afterPut ←
// writeRecord+applyIncoming, replaceAllRecords, resetLocalSync). recordsChangeCount
// is a monotonic generation counter: it doubles as the race guard for uncached
// reads and as the getRecordsChangeCount() signal the gamification bead (med-90w.2)
// polls. A stale memo shows wrong health data — invalidation must be exhaustive.
const recordsMemo = new Map();
let recordsChangeCount = 0;
let bootstrapped = false;

export function getRecordsChangeCount() {
  return recordsChangeCount;
}

function invalidateRecords(type) {
  if (type) {
    recordsMemo.delete(type);
    rawMemo.delete(type);
  } else {
    recordsMemo.clear();
    rawMemo.clear();
    journalReset();
  }
  recordsChangeCount++;
}

// The raw (tombstones included) twin of recordsMemo, invalidated at the same
// funnels: medintake.js's projection reads raw intakes on every dose view.
const rawMemo = new Map();

// Write journal (bd med-wi09.12): the records each physical write touched,
// for readers that keep derived state across reads (medintake.js's projection
// cache). changesSince(type, token) → {token, ids}: the recordIds of `type`
// written since `token` — or ids null when that is unknown (a first ask, a
// store replace or reset, a dropped connection, more writes than the journal
// holds), and the reader must rebuild. Same coverage as recordsMemo: every
// write goes through afterPut, replaceAllRecords or resetLocalSync.
const JOURNAL_MAX = 2000;
let journalEpoch = 0;
let journalSeq = 0;
let journal = [];

function journalWrite(type, id) {
  journalSeq++;
  journal.push({ seq: journalSeq, type, id: String(id) });
  if (journal.length > JOURNAL_MAX) journal = journal.slice(-JOURNAL_MAX / 2);
}

function journalReset() {
  journalEpoch++;
  journal = [];
}

// Cross-tab (bd med-wi09.12 R3-1): every tab and window of this origin shares
// the IndexedDB store but keeps its own memos and journal, so each physical
// write is announced to the others, which journal it and drop their memo as if
// they had written it. A message lands a task later; a read racing it is fixed
// by the next read. Never re-announced, so no echo.
const recordsChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('medtracker-records') : null;
if (recordsChannel) {
  if (typeof recordsChannel.unref === 'function') recordsChannel.unref(); // Node (tests): don't hold the process open
  recordsChannel.onmessage = (event) => {
    const msg = event.data || {};
    if (msg.reset) {
      invalidateRecords();
    } else if (typeof msg.type === 'string') {
      journalWrite(msg.type, msg.id);
      invalidateRecords(msg.type);
    }
  };
}

// Not every writer announces: an old bundle's tab left open after a deploy, a
// message lost while this page sat frozen (bfcache), a browser without
// BroadcastChannel (Safari < 15.4). So the memos are also dropped whenever the
// page comes back into use — restored, shown, or focused (clicking into this
// window precedes the tap). The journal is kept: the intake projection catches
// an unnamed write by its fingerprint (medintake.js syncIndex), so this costs
// one store read per type, not a rebuild.
function dropMemos() {
  recordsMemo.clear();
  rawMemo.clear();
  recordsChangeCount++;
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pageshow', (event) => { if (event.persisted) dropMemos(); });
  window.addEventListener('focus', dropMemos);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') dropMemos(); });
  }
}

function announce(msg) {
  try {
    if (recordsChannel) recordsChannel.postMessage(msg);
  } catch {
    // A closed channel (page teardown) has no one left to tell.
  }
}

export function changesSince(recordType, token) {
  const current = `${journalEpoch}:${journalSeq}`;
  const [epoch, seq] = typeof token === 'string' ? token.split(':').map(Number) : [NaN, NaN];
  if (epoch !== journalEpoch || !(seq <= journalSeq)) return { token: current, ids: null };
  if (seq < journalSeq && (journal.length === 0 || journal[0].seq > seq + 1)) return { token: current, ids: null };
  const ids = [];
  for (let k = journal.length - 1; k >= 0 && journal[k].seq > seq; k--) {
    if (journal[k].type === recordType) ids.push(journal[k].id);
  }
  return { token: current, ids };
}

// A dropped cached connection (versionchange / deleteDatabase / account-delete)
// means the underlying store may have changed identity out from under the memo,
// so reset every derived cache. Also the reset hook that clears module state
// between tests (fake-indexeddb's deleteDatabase fires onversionchange).
onCachedDbDropped(({ wiped } = {}) => {
  if (wiped) {
    syncEpoch++;
    // As in resetLocalSync: the old flight is fenced off, so don't make reads wait on it.
    bootstrapInFlight = null;
  }
  recordsMemo.clear();
  rawMemo.clear();
  journalReset();
  recordsChangeCount++;
  bootstrapped = false;
  resetBootstrapBackoff();
  // Harmless to clear mid-session: the next push re-learns it with one 426.
  updateRequired = false;
});

// Puts the record unless `epoch` moved (bd med-0vdh): the check shares the put's tx,
// and so does the pending row when `queue` (a repair).
async function putRecordIfEpoch(record, epoch, queue = false) {
  const stores = queue ? ['records', 'pending', 'sync_meta'] : ['records', 'sync_meta'];
  const held = await withTx(stores, (tx) => inGen(tx.objectStore('sync_meta'), epoch, () => {
    tx.objectStore('records').put(record);
    if (queue) tx.objectStore('pending').put(pendingRow(record.recordId, record.recordType));
  }));
  if (held.ok) afterPut(record);
  return held.ok;
}

// The in-memory side of a physical write (journal, memo, announce), for writes
// that put inside their own transaction.
function afterPut(record) {
  journalWrite(record && record.recordType, record && record.recordId);
  invalidateRecords(record && record.recordType);
  announce({ type: record && record.recordType, id: String(record && record.recordId) });
}

async function readAllRecords() {
  return withStore('records', 'readonly', (store) => reqToPromise(store.getAll()));
}

// `input` is the record array, or (bd med-o7zq.38) a function of the current
// rows returning { records, dropPendingIds? }: a merge import computes its
// set inside the lock, so no write can land between its read and the clear.
// dropPendingIds (rows the merge rewrote) are not laid over the new set and leave
// the pending queue in the replace's own transaction.
// Derived (floored) writes stamp clientTs 0, or 1 for the reminder delivery
// pref's Generic default (med-5vy0). Real writes carry wall-clock ms.
const FLOOR_MAX_CLIENT_TS = 1;

// `reduceAcked` (bd med-0xad.9, snapshot bootstrap only): an acknowledged
// local row REPAIR_TYPES selects (sleep: a live sleep-hk-<day> row; intake:
// a live row, bd med-wi09.23) is
// reduced against its snapshot copy too,
// not only a pending one, so an older bundle's compacted snapshot cannot bury
// a fuller row this device already pushed; a local winner is re-stamped and
// queued as a repair. An import replace never sets it.
// `newerWins` (bd med-m7ts, snapshot bootstrap only): an unsent edit loses to a
// snapshot copy with a higher clientTs, as it would to that copy's op, also when
// the snapshot carries another device's import. Without it (this device's own
// import) it is laid over the new rows and stays queued.
// `epoch` (bootstrap only): replace nothing and return false when syncEpoch
// moved on since the caller captured it (bd med-7jgk), or, with importGen in it,
// when an import replaced the store since that was read (inGen).
// `armImport` (cloud import only): this replace IS the import. Its own tx is the
// only place one starts (IMPORT_MARK, bd med-y5xo): a page that dies before it
// leaves nothing to upload, one that dies after it a waiting import. It also
// starts a new syncGen, so a pull or push in flight in any tab can't move the
// cursor over the replaced store. Replaces nothing and returns false when the
// cursor or the store's generation moved since the rows were read (another tab
// pulled: its change would be cleared below a cursor that is past it), and when
// the store is marked incomplete by another saved state than `incompleteAt`, the
// one the caller's heal started from (getSyncStatus): what that holds is in
// neither this store nor the import. An earlier import that was overtaken is no
// longer worth telling after it, except with `keepNotice` (a merge).
// `afterLoss` (local mode's loss screen only): leave the mark that this restore
// is complete, in the replace's own tx (RESTORED_KEY, probeLocalRecords).
// `meta` (bootstrap only, bd med-w614): sync_meta values to put in the replace's
// own tx, so the cursor never claims a snapshot the store does not hold.
// `newLog` (local mode only; undefined = never look): to the app's own log these
// rows are a new store, so the generation changes in the replace's own tx:
// whenever the store had one, and with true also when it had none.
export async function replaceAllRecords(input, { reduceAcked = false, newerWins = false, epoch, armImport = false, afterLoss = false, newLog, meta = {}, incompleteAt = null, keepNotice = false } = {}) {
  // Preserve optimistic copies of not-yet-flushed writes: a snapshot bootstrap
  // (or a compaction re-bootstrap from pullTail) clears the whole store, but
  // pending writes are unsynced local truth the snapshot doesn't contain yet —
  // wiping them loses the user's note and orphans its 'pending' row forever.
  // Re-overlay them after the clear, except floored derived rows (med-z2dq):
  // a pending row stamped clientTs 0 (CLAUDE.md rule 12) that meets a snapshot
  // row with a HIGHER clientTs is stale by design — it loses every LWW merge —
  // so the snapshot row stands and the pending op is dropped instead of
  // resurrecting over e.g. an imported tombstone. The same holds for the one
  // floor above 0, the reminder delivery pref's Generic default at clientTs 1
  // (med-5vy0, web/domain/reminders.js FLOOR_BODIES): it loses to any newer
  // snapshot row (an explicit pref), and still beats the Detailed floor at 0.
  // A real pending edit (a wall-clock clientTs, never <= FLOOR_MAX_CLIENT_TS)
  // meets another device's snapshot (`newerWins`, bd med-m7ts): the higher
  // clientTs wins, as in applyIncoming. Laid over a newer copy it stayed on this
  // device alone, because its op, sent later, loses everywhere else. The same
  // under another device's import: its rows are stamped with the moment it
  // began, so an edit below them was typed before it and would have been
  // replaced with the rest, had it been sent in time.
  const replaced = await withRecordsLock(async () => {
    let records = input;
    let drop = new Set(); // leaves the queue in the replace's own tx, or not at all
    // Read together: another tab's write is in both, or in neither and settled below.
    const { rows, queued, readAt } = await withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(['records', 'pending', 'sync_meta'], 'readonly');
      const all = typeof input === 'function' ? tx.objectStore('records').getAll() : null;
      const queue = tx.objectStore('pending').getAll();
      const cursor = tx.objectStore('sync_meta').get('localLastSeq');
      const gen = tx.objectStore('sync_meta').get(SYNC_GEN_KEY);
      tx.oncomplete = () => resolve({ rows: all?.result, queued: queue.result, readAt: { cursor: cursor.result, gen: gen.result } });
      tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
    }));
    if (typeof input === 'function') {
      const computed = await input(rows);
      records = computed.records;
      drop = computed.dropPendingIds ?? drop;
    }
    const pending = queued.filter((p) => !drop.has(p.recordId));
    const snapshotById = new Map(records.map((r) => [r.recordId, r]));
    const overlay = [];
    const losingPending = queued.filter((p) => drop.has(p.recordId)).map((p) => p.recordId);
    const repairs = [];
    const pendingIds = new Set(pending.map((p) => p.recordId));
    const here = reduceAcked ? await readAllRecords() : [];
    // A snapshot whose import bump this store does not hold carries a peer's
    // full-vault import it never saw (its bump op is compacted away): replace.
    const bumpOf = (rows) => rows.find((r) => r.recordId === IMPORT_BUMP_RECORD_ID);
    const snapBump = bumpOf(records);
    // A store that pulled the bump op alone lacks the `id` the import's own
    // snapshot gives it (tryForceSnapshot): those rows were not loaded either.
    const bump = bumpOf(here) || {};
    const unseenImport = !!snapBump && (bump.clientTs !== snapBump.clientTs || (!!snapBump.id && bump.id !== snapBump.id));
    if (reduceAcked && !unseenImport) {
      for (const r of here) {
        const snap = snapshotById.get(r.recordId);
        const reducible = REPAIR_TYPES[r.recordType];
        if (!snap || pendingIds.has(r.recordId) || !reducible || !reducible(r)) continue;
        // The snapshot is what replace would keep (the floor's winner): a
        // reducer winner that differs from it in body is overlaid and repaired.
        // mergeIntake may return a merge of both rows (a snooze riding along).
        const won = MERGE_POLICY[r.recordType](snap, r);
        // A workout's snapshot row that wins without the later stamp is lifted
        // too: an old page keeps the other one (bd med-ds3k).
        // One that is above the snapshot already keeps its stamp, or every load
        // of the same snapshot would lift it again. A delete stays plain LWW, and
        // so do two untouched days at 0 (tiedSessions).
        const workout = r.recordType === 'workoutsession';
        const lift = workout && won === snap && !snap.deleted && r.clientTs > 0 && r.clientTs >= snap.clientTs && !sameBody(snap, r);
        if (lift || (won !== snap && !sameBody(snap, won))) {
          overlay.push({ ...won, clientTs: workout && won.clientTs > snap.clientTs ? won.clientTs : repairStamp(snap, r, r.recordType) });
          repairs.push(r);
        }
      }
    }
    const tokens = new Map(queued.map((p) => [p.recordId, p.token]));
    // A pending local row `r` against the snapshot: `row` is what to lay over
    // the snapshot (null: the snapshot copy stands), `lose` whether its pending
    // entry leaves the queue. Synchronous: it also runs inside the clearing tx.
    const settle = (r, derived) => {
      const snap = snapshotById.get(r.recordId);
      // A semantic-merge type (intake, med-wi09.11) is reduced, not overlaid: a
      // pending row the reducer rules stale leaves the queue like a floored one.
      // A workout only where a finish decides (bd med-ds3k) or a delete at the
      // same stamp (bd med-m7ts, never re-stamped); any other pair is as below.
      const tie = snap && r.recordType === 'workoutsession' && deleteTie(snap, r);
      const policy = snap && (r.recordType !== 'workoutsession' || tie || finishStands(snap, r) || finishStands(r, snap))
        ? MERGE_POLICY[r.recordType] : null;
      if (policy) {
        const won = policy(snap, r);
        if (won === snap) return { lose: true, row: null };
        // A repair type's pending winner must also out-stamp the snapshot.
        if (!tie && REPAIR_TYPES[r.recordType] && won.clientTs <= snap.clientTs) return { lose: false, row: { ...won, clientTs: repairStamp(snap, won, r.recordType) } };
        return { lose: false, row: won };
      }
      // Same grow-only fold as applyIncoming (med-ooeh): the op that carried a
      // field may already be compacted into this snapshot, so neither side may
      // simply replace the other.
      const merge = snap && !snap.deleted && !r.deleted ? APPLY_MERGE[r.recordType] : null;
      // A queued derived rewrite (putIfUnchanged, bd med-qsq3) is discardable
      // the same way at any stamp: it was stamped exactly one above the version
      // it read, with no clock in it, so a snapshot copy above it is a write it
      // never saw (a Start on another device), not clock noise. A notified row
      // re-pointed at its real clientTs + 1, or a row re-pointed twice, sits
      // above FLOOR_MAX_CLIENT_TS and used to be laid over that newer copy.
      // ponytail: an entry queued before the flag existed (or by an older
      // bundle) is unflagged and still overlays; it is indistinguishable from
      // a real edit, so it keeps that behavior until it flushes.
      if (snap && (r.clientTs <= FLOOR_MAX_CLIENT_TS || derived) && snap.clientTs > r.clientTs) {
        return { lose: true, row: merge ? merge(snap, r) : null };
      }
      // A user's edit below the snapshot copy (`newerWins`, bd med-m7ts). A
      // journal stays queued: its op carries the fields it added to the others.
      if (snap && newerWins && snap.clientTs > r.clientTs) {
        return merge ? { lose: false, row: merge(snap, r) } : { lose: true, row: null };
      }
      return { lose: false, row: merge ? merge(r, snap) : r };
    };
    for (const { recordId, derived } of pending) {
      const r = await getRecord(recordId);
      if (!r) continue;
      const { lose, row } = settle(r, derived);
      if (lose) losingPending.push(recordId);
      if (row) overlay.push(row);
    }
    // Pending changes share the records tx and its generation check (bd
    // med-0vdh); a losing row is cleared only if no newer write re-marked it.
    // Another tab's write may have committed since the reads above (bd
    // med-hw4s): a pending row that is new or re-marked (another token) is
    // re-read here, its record read before the clear, settled against the
    // snapshot like the rows above (a floored or derived copy loses to a
    // newer snapshot row and leaves the queue), and laid after the snapshot
    // and overlay.
    // A request (the clear on a full disk, say) throwing in those callbacks
    // aborts the tx; `thrown` keeps its error for the caller.
    let thrown;
    let refused = false;
    const guard = (tx, fn) => () => {
      try {
        fn();
      } catch (err) {
        thrown = err;
        abortFor(tx, err);
      }
    };
    const stores = ['records', 'pending', 'sync_meta'];
    if (newLog !== undefined) stores.push('device');
    const held = await withTx(stores, (tx) => inGen(tx.objectStore('sync_meta'), epoch, () => {
      const store = tx.objectStore('records');
      const queue = tx.objectStore('pending');
      const dropIfStill = (id, token) => {
        const row = queue.get(id);
        row.onsuccess = guard(tx, () => { if ((row.result || {}).token === token) queue.delete(id); });
      };
      const sm = tx.objectStore('sync_meta');
      const was = {};
      if (armImport) for (const key of ['integrityErrors', 'forceSnapshotPending', IMPORT_GEN_KEY, IMPORT_HONEST_KEY, 'localLastSeq', 'lastSnapshotSeq', SYNC_GEN_KEY, 'importRejected', 'snapshotError', 'snapshotErrorSeq']) {
        const req = sm.get(key);
        req.onsuccess = () => { was[key] = req.result; };
      }
      const oldBump = store.get(IMPORT_BUMP_RECORD_ID);
      const now = queue.getAll();
      now.onsuccess = guard(tx, () => {
        refused = armImport && (was.localLastSeq !== readAt.cursor || was[SYNC_GEN_KEY] !== readAt.gen
          || (was.integrityErrors > 0 && (was.lastSnapshotSeq ?? 0) !== incompleteAt));
        if (refused) return;
        for (const { recordId, token, derived } of now.result) {
          // has(): an older bundle's row carries no token, so get() alone
          // would read a brand-new tokenless row as "already read".
          if (tokens.has(recordId) && tokens.get(recordId) === token) continue;
          const kept = store.get(recordId); // queued before the clear, so it reads the pre-clear row
          kept.onsuccess = guard(tx, () => {
            if (!kept.result) return;
            const { lose, row } = settle(kept.result, derived);
            if (row) store.put(row);
            if (lose) dropIfStill(recordId, token);
          });
        }
        store.clear();
        for (const record of records) store.put(record);
        for (const record of overlay) store.put(record);
        for (const id of losingPending) dropIfStill(id, tokens.get(id));
        for (const r of repairs) queue.put(pendingRow(r.recordId, r.recordType));
        const newGen = crypto.randomUUID();
        if (epoch === undefined) sm.put(newGen, IMPORT_GEN_KEY);
        for (const [key, value] of Object.entries(meta)) sm.put(value, key);
        if (armImport) {
          for (const [key, value] of Object.entries({ ...IMPORT_MARK, [IMPORT_HONEST_KEY]: newGen, [SYNC_GEN_KEY]: crypto.randomUUID() })) sm.put(value, key);
          sm.put(keepNotice ? newGen : null, 'importMerged');
          if (!keepNotice) sm.put(false, 'importOvertaken');
          // Over an older build's marker or refusal still in place (rewindOldImport): only
          // the changes above the snapshot are pulled again, on top of this import.
          if ((was.forceSnapshotPending || importRefused(was)) && was[IMPORT_HONEST_KEY] !== (was[IMPORT_GEN_KEY] ?? NO_IMPORT_GEN) && typeof was.localLastSeq === 'number'
            && (oldBump.result || was.integrityErrors > 0)) sm.put(Math.min(was.localLastSeq, was.lastSnapshotSeq ?? 0), 'localLastSeq');
        }
        if (afterLoss) sm.put(true, RESTORED_KEY);
        if (newLog === undefined) return;
        const device = tx.objectStore('device');
        const had = device.get(LOG_GEN_KEY);
        had.onsuccess = guard(tx, () => {
          // A store without a generation may be one that lost its data and
          // started empty, so what log there is may be the lost records'. The
          // mark is written whether a generation is or not, and never taken
          // back here: that log may still be the active one.
          if (afterLoss || had.result === undefined) device.put(true, LOG_KEEP_KEY);
          if (!newLog && had.result === undefined) return;
          device.delete(logWaitRange());
          device.put(crypto.randomUUID(), LOG_GEN_KEY);
        });
      });
    })).catch((err) => { throw thrown || err; });
    return held.ok && !refused;
  });
  if (!replaced) return false;
  invalidateRecords();
  announce({ reset: true });
  return true;
}

// Rebuild this device from the server's compacted snapshot (med-0ol.7 recovery).
// DISCARDS un-synced local pending writes by design — it's the escape hatch a
// wedged device (WRITE_ERROR_BUDGET spent, syncWedged set) or a bloated-oplog
// device uses to recover without support. Clearing 'sync_meta' nulls
// localLastSeq (so the next bootstrap re-pulls the snapshot from the floor) plus
// syncWedged / writeError / writeErrorStreak / forceSnapshotPending, so syncing
// resumes clean. The 'device' store (NK / LDK / crypto state) is left intact.
//
// records + pending + sync_meta are wiped in ONE readwrite transaction under
// withRecordsLock, so a crash mid-reset can't leave records without their cursor
// — either all three clear or none do, and a null cursor the next bootstrap
// heals is the worst case. pullOnOpen then re-bootstraps from the server.
export async function resetLocalSync(ctx) {
  await withRecordsLock(async () => {
    syncEpoch++;
    await withTx(['records', 'pending', 'sync_meta'], (tx) => {
      tx.objectStore('records').clear();
      tx.objectStore('pending').clear();
      tx.objectStore('sync_meta').clear();
      // Fences other tabs (bd med-0vdh). Random, not a counter: an older
      // bundle's reset deletes the key, and a counter restarting from there
      // could hand a pre-reset flight its captured value back (ABA).
      tx.objectStore('sync_meta').put(crypto.randomUUID(), SYNC_GEN_KEY);
    });
  });
  invalidateRecords();
  announce({ reset: true });
  bootstrapped = false;
  // A flight that read the pre-wipe meta must not stand in for the re-bootstrap.
  bootstrapInFlight = null;
  storeFailed = null;
  resetBootstrapBackoff();
  offline = false;
  authExpired = false;
  await pullOnOpen(ctx);
  // pullOnOpen swallows a transient bootstrap failure (offline / 5xx behind the
  // proxy) and leaves localLastSeq null — the mirror is now WIPED and empty. If
  // the caller reloaded on a resolved promise it would drop the user into a blank
  // app with the reset framed as done. Throw so the UI (doResetSync) surfaces the
  // failure and skips the reload; the data is still on the server and the next
  // successful open re-bootstraps it. A fresh account bootstraps to seq 0 (not
  // null), so a legitimately-empty vault still resolves cleanly.
  if ((await readMeta()).localLastSeq === null) {
    throw new Error('Reset could not reach the server — reconnect and try again.');
  }
}

// `derived` marks a queued derived write (putIfAbsent, putIfUnchanged; bd med-qsq3) so
// replaceAllRecords can drop it like a floored row. Any later write of the
// record re-marks it without the flag, and a derived rewrite never flags an
// entry that is already queued plain: the rewrite copies that unsent real edit
// (a snooze, say) into its body, so dropping it would drop the edit too.
// Local bookkeeping only, never on the wire.
// `token` (bd med-0vdh) is fresh per write: the push ack clears a row only if
// it still holds the token that push read, so another tab's same-millisecond
// edit of the record (same clientTs) stays queued.
const pendingRow = (recordId, recordType) => ({ recordId, recordType, token: crypto.randomUUID() });
// Queues the row inside the caller's readwrite transaction on 'pending'.
function queuePending(store, recordId, recordType, derived) {
  if (!derived) {
    store.put(pendingRow(recordId, recordType));
    return;
  }
  const req = store.get(recordId);
  req.onsuccess = () => {
    if (!req.result) store.put({ ...pendingRow(recordId, recordType), derived });
  };
}

async function readPending() {
  return withStore('pending', 'readonly', (store) => reqToPromise(store.getAll()));
}

// A medicine's card and its history rows go in one request, never split (bd
// med-2cxg). The rows' ids name the medicine (`medsched-<medId>-…`).
const unitOf = ({ recordType, recordId }) => {
  if (recordType === 'medication') return `medicine ${recordId}`;
  const medId = recordType === 'medsched' && /^medsched-(.+?)-/.exec(recordId)?.[1];
  return medId ? `medicine ${medId}` : `${typeof recordId} ${recordId}`;
};

// The whole queue and the ops of the next request, read in one transaction: a
// save landing meanwhile is in both or in neither. Inside a request the ops keep
// the queue's order (a pull can stop after any of them). A full request ends
// before a card whose rows do not fit; what lies between the two goes first, and
// the card with its rows in a later one. Only when nothing else is left to send do
// whole medicines fill the request, and one bigger than a request goes in
// parts, its card in the first.
async function readBatch() {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['pending', 'records'], 'readonly');
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
    const queue = tx.objectStore('pending').getAll();
    queue.onsuccess = () => {
      const pending = queue.result;
      const rows = pending.map((row, n) => ({ ...row, n, unit: unitOf(row), tag: makeTag(row.recordType, row.recordId) }));
      // Reads bodies in the given order; done(what fits, the first row that does not).
      const fill = (order, done) => {
        const fits = [];
        let bodyBytes = 0;
        const next = (at) => {
          if (at === order.length) {
            done(fits);
            return;
          }
          const row = order[at];
          const add = () => {
            if (row.bytes) {
              // The op on the wire: base64 of the nonce and of the ciphertext with
              // its 16-byte tag; +48 covers its JSON scaffolding.
              const opBytes = 16 + 4 * Math.ceil((row.bytes.length + 16) / 3) + row.tag.length + 48;
              // Always send at least one op even if it alone exceeds the soft body
              // budget — the server's per-op cap (maxOpCTLen), not this budget, is the
              // real ceiling, and a lone large op still fits a 1 MiB request.
              if (fits.length >= MAX_OPS_PER_BATCH || (fits.length > 0 && bodyBytes + opBytes > FLUSH_MAX_BODY_BYTES)) {
                done(fits, row);
                return;
              }
              fits.push(row);
              bodyBytes += opBytes;
            }
            next(at + 1);
          };
          if (row.bytes) {
            add();
            return;
          }
          const req = tx.objectStore('records').get(row.recordId);
          req.onsuccess = () => {
            if (req.result) {
              // recordType is already carried by the wire tag (parseTag) — omit it from
              // the encrypted body so the local-only bookkeeping field never round-trips.
              const { recordType: _recordType, ...wireBody } = req.result;
              row.bytes = new TextEncoder().encode(JSON.stringify(wireBody));
              row.clientTs = req.result.clientTs;
            }
            add();
          };
        };
        next(0);
      };
      fill(rows, (fits, over) => {
        const later = new Set(over ? rows.slice(over.n).map((r) => r.unit) : []);
        const batch = fits.filter((r) => !later.has(r.unit));
        if (!over || batch.length) {
          resolve({ pending, batch });
          return;
        }
        const units = new Map();
        for (const row of rows) units.set(row.unit, [...(units.get(row.unit) || []), row]);
        const cardFirst = (a, b) => (b.recordType === 'medication') - (a.recordType === 'medication');
        fill([...units.values()].flatMap((unit) => unit.sort(cardFirst)), (some, cut) => {
          const whole = some.filter((r) => r.unit !== cut?.unit);
          resolve({ pending, batch: (whole.length ? whole : some).sort((a, b) => a.n - b.n) });
        });
      });
    };
  }));
}

// What a reminder horizon built now would be based on (relay fencing, bd
// med-wi09.14): the pulled cursor and the pending-queue size, read in one
// transaction so a flush cannot slip between them. seq is null before
// bootstrap. The horizon is fenced only when pending is 0: then every local
// write has a server seq at or below the cursor. skewMs is how far this device's
// clock is ahead of the server's, 0 when never measured (noteServerDate).
// caughtUp, for the widget list (bd med-3p2h.1): false = the bulk of the account
// may be missing here. Unlike hasCaughtUp() also after a first load whose saved
// state could not be read (integrityErrors, see bootstrap). A store that was
// whole once stays caught up when a later saved state cannot be read: it lacks
// some changes at most, and the mark may never go.
async function readHorizonBasis() {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['sync_meta', 'pending'], 'readonly');
    const seqReq = tx.objectStore('sync_meta').get('localLastSeq');
    const skewReq = tx.objectStore('sync_meta').get('clockSkewMs');
    const tailReq = tx.objectStore('sync_meta').get('tailCaughtUpAt');
    const wholeReq = tx.objectStore('sync_meta').get('wasWhole');
    const markReq = tx.objectStore('sync_meta').get('integrityErrors');
    const countReq = tx.objectStore('pending').count();
    tx.oncomplete = () => resolve({ seq: seqReq.result ?? null, pending: countReq.result, skewMs: skewReq.result ?? 0, caughtUp: tailReq.result != null && (!markReq.result || wholeReq.result === true) });
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
  }));
}

// --- device-local plaintext values (NK, demo reminders) -------------------
// Shares the 'device' object store with unlock.js's LDK cache (localdb.js),
// keyed by name — plain out-of-line values, no schema bump needed.

async function readDeviceValue(key) {
  return withStore('device', 'readonly', (store) => reqToPromise(store.get(key))).then((r) => r ?? null);
}

async function writeDeviceValue(key, value) {
  await withStore('device', 'readwrite', (store) => store.put(value, key));
}

// Port for other modules' device-local, never-synced values (aiclient's
// "no json_schema" memory, bd med-kl85).
export const deviceValues = { get: readDeviceValue, set: writeDeviceValue };

async function deleteDeviceValue(key) {
  await withStore('device', 'readwrite', (store) => store.delete(key));
}

// The ack of a push made at cursor `from`: clear the pushed pending rows and
// advance the cursor in one transaction, unless syncEpoch moved since `epoch`
// (bd med-w4nq; the check sits inside the tx for the same reason as
// writeMetaIfEpoch). `sent` maps
// recordId → { clientTs, token } pushed; a row edited during the POST (clientTs
// is strictly monotone per record, nextClientTs; a re-marked pending row has a
// new token, bd med-0vdh) keeps its pending entry so the newer version is pushed
// next, not dropped.
//
// bd med-y5xo — this is the ONLY place a push moves the cursor. The cursor says
// "this device holds every change up to here", so a push may move it only over
// its own ops: the server assigned them right after `from`, and the cursor is
// still there (a re-bootstrap in another flight may have lowered it meanwhile).
// Anything else must pull. Every caller must check first that
// assigned[0] === from + 1; `patch` is meta written with the cursor.
function ackPushIfEpoch(epoch, from, assigned, { sent = new Map(), patch = {} } = {}) {
  if (assigned[0] !== from + 1) throw new Error('sync: ack of a push that is not next to the cursor');
  return withTx(['records', 'pending', 'sync_meta'], (tx) => {
    const meta = tx.objectStore('sync_meta');
    const held = inGen(meta, epoch, () => {
      const records = tx.objectStore('records');
      const pending = tx.objectStore('pending');
      for (const [id, { clientTs, token }] of sent) {
        const rec = records.get(id);
        const row = pending.get(id); // answers after rec: same tx, in order
        row.onsuccess = () => {
          if ((row.result || {}).token === token && (!rec.result || rec.result.clientTs === clientTs)) pending.delete(id);
        };
      }
      const cursor = meta.get('localLastSeq');
      cursor.onsuccess = () => {
        if (cursor.result !== from) return;
        meta.put(assigned[assigned.length - 1], 'localLastSeq');
        for (const [key, value] of Object.entries(patch)) meta.put(value, key);
      };
    });
    return held;
  });
}

// --- repaint on write ----------------------------------------------------
//
// In cloud mode most writers are NOT the UI: the ElevenLabs voice agent's client
// tools, the Claude connector over the MCP relay, the sealed Telegram inbox
// drain, and incoming sync pulls all land records without any screen knowing.
// No change-feed repaint loop runs here, so before this emit those writes
// were durable but invisible until a reload.
//
// Every one of them funnels through writeRecord (via recordsPort) or
// applyIncoming, so one notification at each covers today's writers and whatever
// we add next. Sprinkling invalidateTags across the four call sites would be N
// edits now and silently wrong for writer N+1.
const RECORD_TAGS = {
  bp: ['bp'],
  bpgoal: ['bp'],
  weight: ['weight'],
  weightgoal: ['weight'],
  foodlog: ['food'],
  foodproduct: ['food'],
  fooddaystatus: ['food'],
  foodtargets: ['food', 'food_targets'],
  medication: ['medications'],
  restock: ['medications'],
  // bd med-wi09.13: the stock ledger moves the derived inventory_count.
  stock: ['medications'],
  intake: ['medications', 'history'],
  // bd med-wi09.12: the cut moves where the projection starts regenerating.
  ledgercut: ['medications', 'history'],
  note: ['notes', 'health-notes'],
  sleep: ['health'],
  hrsample: ['health'],
  spo2sample: ['health'],
  stresssample: ['health'],
  daystats: ['health'],
  workoutgroup: ['workout'],
  workoutvariant: ['workout'],
  workoutexercise: ['workout'],
  workoutsession: ['workout'],
  workoutrotation: ['workout'],
  exerciselog: ['workout'],
  exerciselibrary: ['workout', 'exercise_library'],
  miband: ['workout', 'health'],
  // med-8j5w.1: gear, gyms and the active-gym switch all feed the workout
  // screens (equipment list, plate chips, progression snaps).
  equipment: ['workout'],
  location: ['workout'],
  activelocation: ['workout'],
  settings: ['settings'],
  // A floor that lands from a peer can move the account zone, so the dose
  // projections (Today's next_intake, the timeline) repaint with Settings.
  tzfloor: ['settings', 'medications', 'history'],
  features: ['settings', 'feature_settings'],
  taborder: ['settings'],
  integrations: ['settings'],
  // med-8tur.5: an ack synced from another device retires the Today Goal Line
  // milestone line (gamification_goal_line carries the 'gamification' tag).
  gamificationmilestone: ['gamification'],
  // med-8tur.4: a weekly-plan pick synced from another device (Journey card +
  // the Today Goal Line plan line).
  gamificationweek: ['gamification'],
  // med-8tur.12: a mode switch (per-mechanic / ED-safe) synced from another
  // device re-renders Today's Goal Line and the Journey.
  gamificationmode: ['gamification'],
  // med-1vy5.2: a tracker tap or edit from another device (or the agent)
  // repaints the Today Trackers card. med-s93c: a tracker can also flip the
  // derived `trackers` feature on, so it evicts the settings bundle too.
  tracker: ['trackers', 'settings', 'feature_settings'],
  trackerlog: ['trackers'],
  // med-inf4.2: a repeat switch flipped on another device evicts the cached
  // Settings read. The device schedule follows at its next recompute (app
  // open, return to front, any write), as for every other reminder pref.
  reminderrepeatpref: ['settings'],
  // ponytail: unmapped types (nk, firstrun, tzplan, *reminderpref, voiceprovisioning)
  // back no tag-cached screen, so they emit nothing. Add a row when one does.
};

// Where a write came from. Only the UI's own writes are suppressed: the screen
// that issued them has already repainted, and telling the user "New data is
// available" about the setting they just changed is nonsense (med-dvr).
//
// Everything else — voice, the Claude connector, the Telegram inbox drain, the
// background materialization sweep, and incoming sync pulls — MUST repaint, so
// ORIGIN_EXTERNAL is the default. An untagged writer added later renders a
// stale screen at worst, never a silent one; the reverse default would make
// med-d5t.10 regress silently.
export const ORIGIN_UI = 'ui';
export const ORIGIN_EXTERNAL = 'external';

// The local-write seam (bd med-8f4s.1, Health write-back). One callback per
// page, called as fn(recordType, stamped) by stampAndPut for every put/del made
// on THIS device (both ports: UI, voice, MCP, the Telegram drain, local mode),
// inside the records lock, after the row is stamped and BEFORE its IndexedDB
// put, so a mark it makes is never later than the commit. Never for
// putIfAbsent (imports, derived floors), putIfUnchanged (derived rewrites),
// replaceAllRecords (restore) or
// applyIncoming (sync apply): those do not go through it. The callback must be
// synchronous; a throw is swallowed and never fails the write. Readers that
// must see the committed row wait on localWritesSettled() first.
let localWriteHook = null;
export function onLocalWrite(fn) {
  localWriteHook = typeof fn === 'function' ? fn : null;
}
function fireLocalWrite(recordType, stamped) {
  if (!localWriteHook) return;
  try {
    localWriteHook(recordType, stamped);
  } catch (e) {
    console.error('[sync] local write hook failed', e);
  }
}
// Resolves once every write queued on the records lock so far has committed.
export function localWritesSettled() {
  return withRecordsLock(() => {});
}

// Fire-and-forget: a repaint must never fail a durable write. Runs in the page
// (window.DataStore); a no-op in the service worker and in node tests that do
// not stub a DataStore.
//
// The previous guard was hasAnyPendingOptimistic(), which is only ever true for
// writes that go through DataStore.applyOptimistic. Settings writes do not —
// toggleFeatureSetting POSTs straight through apiCall — so the guard passed,
// the emit fired, and the user was told there was new data about the toggle
// they had just flipped. The origin is known at the call site; use it.
// Exported for apishim.js's dose clock: a dose coming due repaints like an
// external intake write, on the shim's own window (`win`).
export function notifyRecordsChanged(recordTypes, origin, win = typeof window !== 'undefined' ? window : undefined) {
  if (origin === ORIGIN_UI) return;
  const tags = [...new Set([...recordTypes].flatMap((t) => RECORD_TAGS[t] || []))];
  if (tags.length === 0) return;
  invalidateAndRefresh(tags, win);
}

// Every cache tag a record maps to: what a whole-mirror replace (an import, a
// re-bootstrap) evicts, since any type may have changed (bd med-sjsa).
export function allRecordTags() {
  return [...new Set(Object.values(RECORD_TAGS).flat())];
}

// Evicts the cached reads behind `tags` and asks for no refetch: for a restore,
// whose caller reloads the page next (bd med-1qds) — a refetch would re-cache
// before the restore is done. Never rejects, nor throws.
export function evictTags(tags, win = typeof window !== 'undefined' ? window : undefined) {
  return Promise.resolve()
    .then(() => {
      const ds = win && win.DataStore;
      if (ds && typeof ds.invalidateTags === 'function') return ds.invalidateTags(tags);
      return undefined;
    })
    .catch(() => {});
}

// Evicts the cached reads behind `tags`, then asks the current tab to refetch
// them. The only place the two calls live: an eviction nobody is told about
// leaves a tile on "—" until a tab switch (bd med-sjsa). cloud-boot.js's
// post-pull eviction comes through here too. Never rejects.
export function invalidateAndRefresh(tags, win = typeof window !== 'undefined' ? window : undefined) {
  const ds = win && win.DataStore;
  if (!ds || typeof ds.requestTabRefresh !== 'function') return Promise.resolve();
  return Promise.resolve(typeof ds.invalidateTags === 'function' ? ds.invalidateTags(tags) : undefined)
    .then(() => ds.requestTabRefresh(tags, 'cloud-write'))
    .catch(() => {});
}

// --- clock skew (med-d5t.6) ----------------------------------------------
//
// Convergence is last-writer-wins on clientTs, and clientTs was the WRITING
// DEVICE's Date.now(). No server timestamp, no Lamport counter, no monotonic
// guard. So, with no exotic assumptions:
//
//   A friend's phone clock runs 10 minutes fast. They edit a medication dose on
//   the phone (clientTs = T+10min). Ten minutes later, on a correctly-clocked
//   laptop, they fix a typo in the same record (clientTs = T+2min of real time,
//   which is LESS). applyIncoming sees the laptop write as older and silently
//   drops it. The wrong dose persists, with no warning and no trace.
//
// For a medication tracker that is the failure mode that matters most: silent,
// plausible, and about dosage. Two local fixes, neither touching the envelope
// format (whose versioning med-jb7.5 deferred), neither needing a server change:
//
//   1. SERVER-REFERENCED TIME. Every sync response carries a `Date` header — the
//      server's own clock, for free. Measure the offset and subtract it, so a
//      fast device stamps corrected times and every device's clientTs is
//      comparable on the same scale.
//   2. A PER-RECORD MONOTONIC GUARD. A write to a record you can already see
//      must beat the version you are overwriting, whatever either clock says.
//      This alone fixes the scenario above: the laptop is editing the record the
//      phone wrote, so it stamps phoneTs+1 and wins.
//
// (1) is the general correction, (2) is the guarantee. Neither orders two blind
// concurrent writes on skewed devices — that needs an HLC — but the user is
// warned when their clock is the reason.

// Beyond this the status line tells the user their clock is wrong. Small enough
// to ignore ordinary drift (the Date header is second-granular, and a phone that
// syncs NTP is within seconds), large enough that a real misconfiguration shows.
const CLOCK_SKEW_WARN_MS = 2 * 60 * 1000;

// skew > 0 means this device's clock is AHEAD of the server's.
function nextClientTs(existing, proposed, skewMs) {
  const base = typeof proposed === 'number' ? proposed : Date.now();
  const corrected = base - (skewMs || 0);
  // An edit of a record we hold must outrank the version it replaces, even if
  // that version came from a device whose clock is far in the future.
  if (existing && typeof existing.clientTs === 'number') {
    return Math.max(corrected, existing.clientTs + 1);
  }
  return corrected;
}

// Learn the server's clock from any sync response, at no cost: net/http sets a
// `Date` header on every one, and it is readable same-origin. The RTT is folded
// into the estimate, which is irrelevant against a minutes-scale threshold.
// A request that took longer than the fetch timeout, or less than no time, by
// the device's clock was slept through or had the clock set meanwhile: the jump
// would read as skew, so it measures nothing (bd med-zhrx). Date.now(), not
// performance.now(), which may stand still during sleep.
async function noteServerDate(res, startedAt) {
  const tookMs = Date.now() - startedAt;
  if (tookMs < 0 || tookMs >= SYNC_FETCH_TIMEOUT_MS) return;
  const header = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('Date') : null;
  if (!header) return;
  const serverMs = Date.parse(header);
  if (Number.isNaN(serverMs)) return;

  const skewMs = Date.now() - serverMs;
  const meta = await readMeta();
  // The header is second-granular, so persisting every jitter would rewrite meta
  // on every sync for no gain.
  if (Math.abs(skewMs - (meta.clockSkewMs || 0)) > 1000) {
    await writeMeta({ clockSkewMs: skewMs });
    // The last schedule upload was cut at the replaced value (bd med-zhrx).
    if (onSkewChange && Math.abs(uploadSkewMs(skewMs) - uploadSkewMs(meta.clockSkewMs)) > MIN_UPLOAD_SKEW_MS) onSkewChange();
  }
}

// The skew as the reminder schedule upload reads it (reminders.js, bd
// med-zhrx): a small one is network delay, not a wrong clock. Write stamps and
// the clock warning keep the raw value.
const MIN_UPLOAD_SKEW_MS = 10_000;
export function uploadSkewMs(skewMs) {
  return Math.abs(skewMs) >= MIN_UPLOAD_SKEW_MS ? skewMs : 0;
}
// Installed by startReconnectAutoDrain: the measured skew moved by more than that.
let onSkewChange = null;

// --- remote sync ---------------------------------------------------------

// Returns the recordType when the local row changed (the incoming record won
// LWW on clientTs, or a merge-aware type folded fields in), so the caller can
// batch one repaint per pulled page rather than one per record.
// Serialized against writeRecord (withRecordsLock): a derived put-if-absent
// checks the slot and writes it, and an op landing between those two steps would
// be silently overwritten by a placeholder (bd med-qhpu).
// Merge-aware types (bd med-ooeh): a singleton several devices derive different
// fields of gets the LWW loser's grow-only fields folded into the winner, so a
// tie (both stamped `existing.clientTs + 1`) or a newer blob that never saw the
// field cannot drop it. The merged row keeps the winner's clientTs and is not
// re-queued: peers fold the same ops themselves, and this device's next write of
// the record carries the union. replaceAllRecords applies the same fold when a
// pending row meets a snapshot row. Tombstones are never merged.
const APPLY_MERGE = { gamificationjournal: mergeGamificationJournal };

// Semantic-merge types (bd med-wi09.11): the reducer REPLACES clientTs LWW for
// the type, on every path a row meets another copy of itself — local writes
// (stampAndPut), incoming ops (applyIncoming) and pending-vs-snapshot
// (replaceAllRecords). policy(local, incoming) returns `local` itself when
// nothing changes, else the row to store. clientTs is still stamped and pushed:
// an older client keeps merging these rows by LWW.
// tzfloor (bd med-wi09.19): two devices' floored zones meet at the same
// clientTs 0, so the reducer (earliest `at`) picks one deterministically.
const MERGE_POLICY = { intake: mergeIntake, sleep: mergeSleep, tzfloor: mergeTzFloor, workoutsession: mergeWorkoutSession };

// Repair types (bd med-0xad.9 G): a MERGE_POLICY type whose reducer winner
// must also become the clientTs winner. Older bundles and the compaction
// floor still merge by clientTs, so when the reducer keeps a row that LWW
// would drop, this device re-stamps it above both copies and queues it as an
// ordinary op. After one repair the winner is also the newest, and an
// incoming copy with the same body is never repaired, so repairs stop. The
// value picks the acknowledged rows a snapshot bootstrap reduces (reduceAcked).
// Intake (bd med-wi09.23): live rows only. A local tombstone against a live
// snapshot copy has no legitimate source (v2 compacters keep tombstones), but
// an old tab's restore looks like one, so the snapshot stands there.
// tzfloor: an older bundle merges it by clientTs (a tie keeps whichever copy
// landed first), so the reducer's winner is re-stamped above it.
// workoutsession (bd med-ds3k): live rows only; a delete is plain LWW.
const REPAIR_TYPES = { sleep: isLiveSleepDayRow, intake: (r) => !r.deleted, tzfloor: (r) => !r.deleted, workoutsession: (r) => !r.deleted };

function lwwWinner(existing, record) {
  return !existing || record.clientTs > existing.clientTs ? record : existing;
}

// A workout's repair takes no clock (bd med-ds3k): it would beat a delete or a
// reopen made on a device that knew, before this one synced.
function repairStamp(a, b, recordType) {
  return Math.max((a.clientTs || 0) + 1, (b.clientTs || 0) + 1, recordType === 'workoutsession' ? 0 : Date.now());
}

// Lays `winner` re-stamped above `a` and `b` and queues it, inside the
// records lock (the caller holds it), without going through writeRecord.
async function putRepair(recordType, winner, a, b, epoch) {
  return putRecordIfEpoch({ ...winner, clientTs: repairStamp(a, b, recordType), recordType }, epoch, true);
}

// Returns EPOCH_MOVED, applying nothing, once `epoch` moved (bd med-7jgk).
const EPOCH_MOVED = Symbol('epochMoved');
async function applyIncoming(recordType, record, epoch) {
  return withRecordsLock(async () => {
    if (epochMoved(epoch)) return EPOCH_MOVED;
    const existing = await getRecord(record.recordId);
    const policy = MERGE_POLICY[recordType];
    if (policy) {
      const merged = policy(existing, record);
      const lww = lwwWinner(existing, record);
      // At one stamp an old page keeps the row it has, so the winner is lifted
      // above it here too, not only where it arrives (bd med-ds3k).
      // A delete that wins at one stamp is not (bd med-m7ts).
      const tied = recordType === 'workoutsession' && existing;
      const loser = tied && deleteTie(existing, record) ? merged
        : tied && tiedSessions(existing, record) ? (merged === existing ? record : existing) : lww;
      if (REPAIR_TYPES[recordType] && merged !== loser && !sameBody(merged, loser)) {
        return (await putRepair(recordType, merged, existing, record, epoch)) ? recordType : EPOCH_MOVED;
      }
      if (merged === existing) return null;
      return (await putRecordIfEpoch({ ...merged, recordType }, epoch)) ? recordType : EPOCH_MOVED;
    }
    const incomingWins = !existing || record.clientTs > existing.clientTs;
    const merge = APPLY_MERGE[recordType];
    if (merge && existing && !existing.deleted && !record.deleted) {
      const winner = incomingWins ? record : existing;
      const merged = merge(winner, incomingWins ? existing : record);
      if (!incomingWins && merged === existing) return null;
      return (await putRecordIfEpoch({ ...merged, recordType }, epoch)) ? recordType : EPOCH_MOVED;
    }
    if (incomingWins) {
      return (await putRecordIfEpoch({ ...record, recordType }, epoch)) ? recordType : EPOCH_MOVED;
    }
    return null;
  });
}

// Throws unless `record` has an id IndexedDB can store it under. Without one it
// can never be stored, on any device: it counts as unreadable (bd med-w614).
function requireStorableId(record) {
  indexedDB.cmp(record.recordId, record.recordId);
}

// The rows of a GET /api/sync/snapshot body; throws if it cannot be read.
async function readSnapshot(ctx, body) {
  const plaintext = await decryptSnapshot({
    kData: await getKData(ctx),
    accountId: ctx.accountId,
    snapshotSeq: body.snapshot_seq,
    nonce: fromBase64(body.nonce),
    ct: fromBase64(body.ct),
  });
  // Snapshots are gzip-then-encrypt (magic 0x1f 0x8b); legacy uncompressed
  // ones start with raw JSON, so sniff and gunzip only when compressed.
  const json = isGzip(plaintext) ? await gunzip(plaintext) : plaintext;
  const rows = JSON.parse(new TextDecoder().decode(json));
  rows.forEach(requireStorableId);
  return rows;
}

// The rule for every write of localLastSeq (bd med-w614): this store holds
// every op up to it. A snapshot is uploaded at the cursor and the server deletes
// every op below it, so a cursor past something this device does not hold
// deletes that for everybody. What fails to DECODE is junk or beyond reading;
// what fails to STORE must be pulled again, so there the cursor stays.
//
// The one exception is a snapshot that does not decode: the cursor passes it (a
// fetch loop otherwise), and integrityErrors > 0 marks the store as incomplete.
// A marked store uploads no snapshot (maybeSnapshot) and takes no Keep-both
// import (cloud-boot importAll). A stored snapshot or resetLocalSync clears it.
//
// Returns true once the local mirror is at a known cursor. False means "did not
// bootstrap" — callers that would otherwise proceed on a stale cursor must bail.
// null is a falsy "did not bootstrap" too, but without a fetch (stranded import):
// bootstrapIfNeeded backs off a failed fetch only (bd med-nqgd).
// `reduceAcked`: see replaceAllRecords. Off for a peer's full-vault import,
// which replaces by intent.
// `epoch`: the syncEpoch the caller started under (bd med-7jgk); a moved epoch
// lands nothing and returns null.
// `seen`: the readMeta the caller decided on. An import that landed since then,
// up to the replace below, wins the same way (bd med-w614).
// `overtaken` (pullTail only, bd med-y5xo): the server's floor passed this
// device's cursor. An import of its own that still waits can then no longer
// be uploaded without dropping changes this device never saw. The account is
// loaded over it; marker, notice and store change in one transaction, so a
// failed load keeps the import and tries again. One the server REFUSED is never
// loaded over (bd med-pzc6): unless the saved state turns out to hold it,
// syncing pauses here (restoreBlocked).
// `giveUp` (healMarkedStore only): load the account over an import all the same;
// the person is replacing everything with a backup.
async function bootstrap(ctx, { reduceAcked = true, epoch, seen, overtaken = false, giveUp = false } = {}) {
  epoch ??= await captureEpoch();
  // A stranded full-vault import (forceSnapshotPending) means the LOCAL store is
  // authoritative and has not been pushed yet. Replacing it with the server's
  // stale snapshot would destroy the import. pullOnOpen also guards this, but
  // bootstrap is reachable from pullTail's compaction branch — which flushPending
  // reaches on any write — so the guard has to live here, at the one place that
  // calls replaceAllRecords. An import that starts after this check moves
  // importGen, which the replace below compares.
  const pulled = await hasCaughtUp(); // before meta: another tab may mark the store, then pull
  const meta = await readMeta();
  const refused = meta.importRefused;
  const own = meta.forceSnapshotPending || refused;
  if (own && !giveUp && (!overtaken || meta.restoreBlocked)) return null;
  // refusedAsStored: another tab's upload of this import can be refused, or land,
  // during the fetch. Then neither the replace nor the block below may go on.
  epoch = { ...epoch, importGen: (seen ?? meta).importGen, refusedAsStored: meta.refusedAsStored };
  const block = async () => {
    if (await writeMetaIfEpoch(epoch, { restoreBlocked: { gen: epoch.gen, cursor: meta.localLastSeq }, syncWedged: true }) && onSyncStopped) onSyncStopped();
    return null;
  };
  await getKData(ctx); // no keys: fail before the fetch
  let snapRes;
  try {
    snapRes = await timedFetch('/api/sync/snapshot');
  } catch {
    offline = true;
    return false; // leave localLastSeq null so bootstrapIfNeeded retries next open
  }
  // 204 = fresh account with no snapshot (a legit cursor-0 bootstrap); anything
  // other than 200/204 (5xx behind a proxy, transient error) must NOT poison
  // the cursor to 0 — a device that then pulled ?since=0 after a later
  // compaction would silently skip all snapshotted state. Stay null → retry.
  if (snapRes.status !== 200 && snapRes.status !== 204) {
    if (isAuthExpiredStatus(snapRes.status)) {
      authExpired = true;
      offline = false;
    } else {
      offline = true;
    }
    return false;
  }
  offline = false;
  authExpired = false;
  // The pull was just told of a saved state and now there is none: nothing to
  // load over the import. Cursor 0 would send that pull round in a loop.
  if (own && snapRes.status === 204) return refused && !giveUp ? block() : null;
  // The cursor can move back (a heal, or another tab got further meanwhile), so
  // it starts a new generation: a pull or push still in flight, in any tab, must
  // not put its own cursor back over the replaced store.
  const cursorAt = (seq) => ({
    localLastSeq: seq, lastSnapshotSeq: seq, importBumpSeq: null, integrityErrors: 0, [SYNC_GEN_KEY]: crypto.randomUUID(),
  });
  let records = null;
  let cursor = cursorAt(0); // 204
  if (snapRes.status === 200) {
    const body = await snapRes.json();
    cursor = cursorAt(body.snapshot_seq);
    records = await readSnapshot(ctx, body).catch(() => null);
    if (records) {
      if (own) {
        // This import is in it: it did land and only the answer was lost, so
        // there is nothing to tell. In doubt, tell.
        const landed = meta.importGen !== NO_IMPORT_GEN && importIdOf(records) === meta.importGen;
        if (refused && !landed && !giveUp) return block();
        Object.assign(cursor, IMPORT_ENDED, giveUp ? WRITES_OK : landed ? {} : { importOvertaken: meta.importGen });
      }
    } else {
      // Under an import nothing moves: with the cursor at the floor, the
      // next upload would publish a store that lacks what this snapshot holds.
      // Nor does a refused one pause: it may be this very import.
      if (own && !giveUp) return null;
      // Unreadable snapshot (tampered ct or key mismatch): mark the store and
      // still advance the cursor past the compaction floor. Otherwise pullTail
      // sees snapshot_seq > localLastSeq(0), re-bootstraps, fails again, and
      // spins in a tight fetch loop that never resolves.
      cursor = {
        localLastSeq: Math.max(meta.localLastSeq ?? 0, body.snapshot_seq), lastSnapshotSeq: body.snapshot_seq,
        importBumpSeq: null, integrityErrors: meta.integrityErrors || 1,
      };
      // What the mark does not say: the bulk is here, from before (readHorizonBasis).
      if (pulled && !meta.integrityErrors) cursor.wasWhole = true;
      if (own) Object.assign(cursor, { forceSnapshotPending: false, importSent: null }); // giveUp: the backup goes over it
    }
  }
  try {
    const landed = records ? await replaceAllRecords(records, { reduceAcked: reduceAcked && !own, newerWins: true, epoch, meta: cursor }) : await writeMetaIfEpoch(epoch, cursor);
    if (!landed) return null;
    if (refused && records && cursor.importOvertaken === undefined && !giveUp) importProofs += 1;
  } catch (err) {
    storeFailed = err?.name || 'Error';
    return false; // nothing moved: retried on the bootstrap backoff
  }
  storeFailed = null;
  return true;
}

// bd med-nqgd — every read calls bootstrapIfNeeded, so an un-bootstrapped device
// whose snapshot GET keeps failing (5xx / offline) would refetch at the page's
// read rate. Single-flight the bootstrap, and after a failed fetch skip it for a
// backoff window (5 s doubling to 2 min); a skipped read behaves exactly like a
// failed one (cursor stays null). `force` (pullOnOpen: open, reconnect drains,
// reauth, resetLocalSync) ignores the window so a regained network retries now.
const BOOTSTRAP_BACKOFF_MIN_MS = 5_000;
const BOOTSTRAP_BACKOFF_MAX_MS = 120_000;
let bootstrapInFlight = null;
let bootstrapBackoffMs = 0;
let bootstrapRetryAt = 0;
function resetBootstrapBackoff() {
  if (storeFailed) return; // a full disk closes the store too: no reason to retry sooner
  bootstrapBackoffMs = 0;
  bootstrapRetryAt = 0;
}
// Shared with a pull that could not store a change (storeFailed, bd med-w614).
function backOffBootstrap() {
  bootstrapBackoffMs = Math.min(bootstrapBackoffMs * 2 || BOOTSTRAP_BACKOFF_MIN_MS, BOOTSTRAP_BACKOFF_MAX_MS);
  bootstrapRetryAt = Date.now() + bootstrapBackoffMs;
}

export async function bootstrapIfNeeded(ctx, { force = false } = {}) {
  // Once we know our cursor, skip the 11-key sync_meta read on every list call.
  // A dropped connection / resetLocalSync clears this flag so a re-bootstrap
  // still runs.
  if (bootstrapped) return;
  // A forced caller that joined an unforced flight (one that may have started
  // before connectivity returned) still gets its own attempt if that one failed
  // or rejected; other joiners share the flight's outcome, error included.
  for (let f = bootstrapInFlight; f; f = bootstrapInFlight) {
    try { await f; } catch (e) { if (!force || f.forced) throw e; }
    if (bootstrapped || !force || f.forced) return;
  }
  if (!force && Date.now() < bootstrapRetryAt) return;
  const flight = (async () => {
    const meta = await readMeta();
    if (meta.localLastSeq !== null) { bootstrapped = true; resetBootstrapBackoff(); return; }
    const ok = await bootstrap(ctx);
    if (ok) { bootstrapped = true; resetBootstrapBackoff(); return; }
    // Back off only this attempt's failed fetch: a forceSnapshotPending refusal (null) never left the device.
    if (ok === false) backOffBootstrap();
  })().finally(() => { if (bootstrapInFlight === flight) bootstrapInFlight = null; });
  flight.forced = force;
  bootstrapInFlight = flight;
  return flight;
}

// bd med-y5xo — a pending import marked by an older build: that build moved the
// cursor onto its bump without looking at what lay in between, so another
// device's changes may be missing here. Once per marker, before the first pull:
// back to the last snapshot this device loaded or landed, and pull from there.
// Changes a Replace had taken away and that are newer than that snapshot come
// back with it. No bump row in the store = the old build never got past its
// bump, so its cursor is right. A bump row proves nothing the other way: a merge
// keeps the one of an earlier import. So nothing here says that this import
// landed: a floor above that last snapshot counts as overtaken (with the notice),
// and otherwise it is uploaded.
// A new import in its place does the same in its own replace (armImport).
// Also once for one that build's upload was refused for (bd med-dnw6), whether
// it still waits or not. A floor above the rewound cursor then pauses syncing
// (restoreBlocked).
async function rewindOldImport() {
  await withTx(['records', 'sync_meta'], (tx) => {
    const meta = tx.objectStore('sync_meta');
    const pending = meta.get('forceSnapshotPending');
    const gen = meta.get(IMPORT_GEN_KEY);
    const honest = meta.get(IMPORT_HONEST_KEY);
    const cursor = meta.get('localLastSeq');
    const floor = meta.get('lastSnapshotSeq');
    const marked = meta.get('integrityErrors');
    const refused = ['importRejected', 'snapshotError', 'snapshotErrorSeq'].map((key) => [key, meta.get(key)]);
    const bump = tx.objectStore('records').get(IMPORT_BUMP_RECORD_ID);
    bump.onsuccess = () => {
      const importGen = gen.result ?? NO_IMPORT_GEN;
      const waits = pending.result || importRefused(Object.fromEntries(refused.map(([key, req]) => [key, req.result])));
      if (!waits || honest.result === importGen) return;
      meta.put(importGen, IMPORT_HONEST_KEY);
      if (typeof cursor.result !== 'number' || (!bump.result && !(marked.result > 0))) return;
      // That build also uploaded a "Keep both" from a store marked incomplete
      // (see bootstrap): cursor 0 is below the saved state it could not read, so
      // the pull loads that state in place of the import.
      meta.put(marked.result > 0 ? 0 : Math.min(cursor.result, floor.result ?? 0), 'localLastSeq');
      meta.put(crypto.randomUUID(), SYNC_GEN_KEY); // as in bootstrap: nothing in flight puts the old cursor back
    };
  });
}

// The number of the last pull request, and of the last that brought the end of
// the tail (requestFreshDrain).
let asked = 0;
let reachedTail = 0;

// Resolves true when the pull reached the end of the server's tail, false when
// anything stopped it earlier.
async function pullTail(ctx) {
  if ((await readMeta()).importIsOld) await rewindOldImport(); // before the epoch: it starts a new one
  let epoch = await captureEpoch();
  const kData = await getKData(ctx);
  for (;;) {
    const meta = await readMeta();
    // Not bootstrapped (bootstrap failed transiently, cursor still null): a
    // ?since=null request is a guaranteed 400, and pulling before we know our
    // floor is meaningless. Bail; the next open retries bootstrap first.
    if (meta.localLastSeq === null) return false;
    let res;
    const request = ++asked;
    const startedAt = Date.now();
    try {
      res = await timedFetch(`/api/sync/ops?since=${meta.localLastSeq}&limit=${OPS_PAGE_LIMIT}`);
    } catch {
      offline = true;
      return false;
    }
    // Cheapest possible clock reference: the response's own `Date` header.
    // Never worth failing a pull for: a disk this full fails below, where it counts.
    await noteServerDate(res, startedAt).catch(() => {});
    if (!res.ok) {
      if (isAuthExpiredStatus(res.status)) {
        authExpired = true;
        offline = false;
      } else {
        offline = true;
      }
      return false;
    }
    offline = false;
    authExpired = false;
    if (meta.restoreBlocked) return false; // asked for the connection and the sign-in only
    const body = await res.json();
    // The server compacted past our cursor (another device snapshotted while we
    // were away): ops between our cursor and body.snapshot_seq no longer exist,
    // so an incremental tail would silently skip them. Re-bootstrap from the
    // snapshot, then resume the tail above it.
    //
    // A peer's full-vault import posts its bump op BEFORE the snapshot at that
    // seq (tryForceSnapshot). A pull in between (a sync-ready wake makes that
    // likely, bd med-eas.9) moves our cursor past the bump, so the snapshot
    // would no longer read as "ahead". importBumpSeq remembers the bump: a
    // snapshot at/above it that we haven't loaded is the import — re-bootstrap.
    const importLanded = meta.importBumpSeq !== null && typeof body.snapshot_seq === 'number'
      && body.snapshot_seq >= meta.importBumpSeq && body.snapshot_seq > meta.lastSnapshotSeq;
    // bd med-y5xo — with this device's own import still waiting, the same three
    // signs end the wait: the floor passed the cursor, another device's import
    // landed, or there is a snapshot at or above our own bump, maybe ours.
    const ownLanded = meta.forceSnapshotPending && meta.importSent !== null && body.snapshot_seq >= meta.importSent;
    if (typeof body.snapshot_seq === 'number' && (body.snapshot_seq > meta.localLastSeq || importLanded || ownLanded)) {
      // Transient failure: the cursor didn't move, so looping would spin. Retry
      // next open.
      if (!(await bootstrap(ctx, { reduceAcked: !importLanded, epoch, overtaken: true }))) {
        if (storeFailed) backOffBootstrap();
        return false;
      }
      epoch = await captureEpoch(); // it started a new generation
      // The whole mirror was replaced (e.g. a peer's full-vault import), and
      // the tail above the snapshot is usually empty — so nothing below would
      // repaint. Every type may have changed.
      invalidateAndRefresh(allRecordTags());
      continue;
    }
    const applied = new Set();
    const caughtUp = !body.next && !meta.forceSnapshotPending;
    if (epochMoved(epoch)) return false; // pre-wipe page (bd med-7jgk)
    try {
      if (await adoptLedgerCut(body.ledger_cut_at, epoch)) applied.add(LEDGERCUT_RECORD_TYPE);
      for (const op of body.ops || []) {
        const { recordType, recordId } = parseTag(op.record_type_tag);
        let record;
        try {
          const plaintext = await decryptRecord({
            kData,
            accountId: ctx.accountId,
            recordType,
            recordId,
            seq: op.seq,
            nonce: fromBase64(op.nonce),
            ct: fromBase64(op.ct),
          });
          record = JSON.parse(new TextDecoder().decode(plaintext));
          requireStorableId(record);
        } catch {
          // Unreadable op — almost always the benign seq-in-AAD mis-prediction
          // junk a concurrent writer leaves behind (flushPending re-posts a good
          // copy under a fresh seq), not tampering. Counting these as
          // "integrity" warnings would fire on ordinary multi-device use, so
          // just skip the row and advance. Genuine tamper detection lives on the
          // snapshot decrypt path (bootstrap), which has no benign-failure case.
          // A mailbox key is remembered: a device without one must not take the
          // account for one without (inbox.js, bd med-rm4d).
          record = null;
          if (recordType === 'inboxkey' && !(await writeMetaIfEpoch(epoch, { inboxKeyUnreadSeq: op.seq }))) return false;
        }
        const won = record && await applyIncoming(recordType, record, epoch);
        if (won === EPOCH_MOVED) return false;
        if (won) applied.add(won);
        // A pre-wipe pull stops here (bd med-7jgk).
        if (!(await writeMetaIfEpoch(epoch, recordType === 'importbump'
          ? { localLastSeq: op.seq, importBumpSeq: op.seq }
          : { localLastSeq: op.seq }))) return false;
      }
      // tailCaughtUpAt: only here, on the last page of a successful pull — the
      // one moment the mirror provably holds the whole account. hasCaughtUp()
      // reads it (bd med-ejgf); lastSyncedAt is also stamped by a contiguous
      // push, so it cannot say that. resetLocalSync clears both with sync_meta.
      // Not while an import waits here (bd med-y5xo): the mirror is then the
      // account plus that import, and may still be dropped for the account.
      // lastSyncedAt too: a pull that stops on a later page did not sync.
      if (!body.next && !(await writeMetaIfEpoch(epoch, { lastSyncedAt: Date.now(), ...(caughtUp ? { tailCaughtUpAt: Date.now() } : {}) }))) return false;
    } catch (err) {
      // Read but not stored: the cursor stays below it and the pull ends here.
      storeFailed = err?.name || 'Error';
      backOffBootstrap();
      notifyRecordsChanged(applied, ORIGIN_EXTERNAL); // the rows before it did land
      return false;
    }
    if (!body.next) {
      if (caughtUp) { tailPulls += 1; reachedTail = Math.max(reachedTail, request); }
      if (storeFailed) { storeFailed = null; resetBootstrapBackoff(); }
    }
    notifyRecordsChanged(applied, ORIGIN_EXTERNAL);
    if (!body.next) return true;
  }
}

// snapshotAt encrypts the whole local record store and POSTs it as the
// compaction floor at `snapshotSeq`. Shared by the threshold-gated
// maybeSnapshot and the C2e forced snapshot after a full-vault import. Returns
// whether the snapshot landed; a rejected body (oversized, seq ahead of the
// server) is only "offline" for the forced path, where it strands the import —
// maybeSnapshot runs after a successful pull+flush, so failing it must not flip
// a healthy app to offline for good.
// Returns null, uploading nothing, when a reset or wipe moved `epoch` before
// the POST (bd med-0vdh): the store may be emptied, and an empty
// snapshot at a live seq would bury the account's data for every bootstrap.
async function snapshotAt(ctx, snapshotSeq, epoch) {
  const kData = await getKData(ctx);
  const { records, importGen } = await withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['records', 'sync_meta'], 'readonly');
    const all = tx.objectStore('records').getAll();
    const gen = tx.objectStore('sync_meta').get(IMPORT_GEN_KEY);
    tx.oncomplete = () => resolve({ records: all.result, importGen: gen.result });
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
  }));
  // gzip the JSON before encryption so the ciphertext (POST body) shrinks ~10x;
  // bootstrap sniffs the gzip magic bytes on decrypt. AAD/nonce unchanged.
  const plaintext = await gzip(new TextEncoder().encode(JSON.stringify(records)));
  const { nonce, ct } = await encryptSnapshot({ kData, accountId: ctx.accountId, snapshotSeq, plaintext });
  const sentNonce = toBase64(nonce);
  if (await genMoved(epoch)) return null; // right before the POST
  let res;
  try {
    res = await timedFetch('/api/sync/snapshot', {
      method: 'POST',
      headers: WRITE_HEADERS,
      body: JSON.stringify({ snapshot_seq: snapshotSeq, nonce: sentNonce, ct: toBase64(ct) }),
    });
  } catch {
    offline = true;
    return { ok: false, status: 0 }; // network error — retryable
  }
  if (isAuthExpiredStatus(res.status)) {
    authExpired = true;
    offline = false;
    return { ok: false, status: res.status };
  }
  if (isUpdateRequiredStatus(res.status)) {
    markUpdateRequired();
    return { ok: false, status: res.status };
  }
  if (!res.ok) return { ok: false, status: res.status, importGen }; // 4xx=won't-fit, 5xx=retryable; caller decides offline
  offline = false;
  authExpired = false;
  // The server ignores a snapshot at or below its floor and still answers 204
  // (bd med-y5xo): the floor in the answer says whether this one counted. 0 =
  // not said (an older server): only a pull can tell.
  let counted = Number(res.headers.get('X-Snapshot-Floor')) === snapshotSeq;
  // For an import the server refused before, "maybe" must not clear the refusal:
  // the next pull would load the account over it (bd med-pzc6). Another device's
  // snapshot at the same seq has the same floor, so the stored one is asked for:
  // the nonce is random per upload. Unproven, nothing is noted here, and the
  // pull after it decides by content (bootstrap).
  const { refusedAsStored, importRefused: stillHere } = await readMeta(); // not here: an older tab loaded the account over it
  if (refusedAsStored) {
    const stored = await timedFetch('/api/sync/snapshot').then((r) => (r.status === 200 ? r.json() : null)).catch(() => null);
    counted = stored?.nonce === sentNonce;
    if (!counted) return { ok: true, status: res.status, importGen, counted };
  }
  // A successful snapshot means the store now fits the server cap, so clear any
  // stale "too large" error a prior oversized snapshot recorded. Covers both the
  // forced path and the threshold-gated maybeSnapshot (e.g. the store shrank, or
  // a peer re-bootstrap healed this device) — otherwise the banner sticks forever.
  // snapshotErrorSeq goes with it, so the backoff floor drops back to lastSnapshotSeq.
  // Not if an import replaced the store since the read (bd med-0vdh: a snapshot
  // built before it does not carry it), nor if another tab noted or ended a
  // refusal since the check above: null then too, and a later pull decides.
  const noted = await writeMetaIfEpoch({ ...epoch, importGen, refusedAsStored }, { lastSnapshotSeq: snapshotSeq, lastSnapshotAt: Date.now(), snapshotError: null, snapshotErrorSeq: null, importRejected: false });
  if (!noted) return null;
  if (stillHere) importProofs += 1;
  return { ok: true, status: res.status, importGen, counted };
}

// maybeSnapshot compacts the oplog once it has grown SNAPSHOT_THRESHOLD ops past
// the last snapshot. Its failure mode is the quiet one that matters: a permanent
// 4xx (body over the server cap, account quota exhausted) means the snapshot will
// never land, so compaction STOPS and the oplog grows without bound — and every
// new device then pages the whole thing on first sync. snapshotAt's {ok,status}
// used to be discarded here, so that state was invisible and unbounded: each
// later flush re-read, re-gzipped and re-encrypted the entire vault into a body
// the server would refuse again.
//
// So: record the permanent failure durably (surfaced by describeSyncStatus, and
// cleared by any later successful snapshotAt), and back off to one retry per
// SNAPSHOT_THRESHOLD ops by holding snapshotErrorSeq as an additional floor. A
// vault that shrinks, or a server whose cap is raised, still heals on its own —
// it just doesn't re-attempt the oversized upload on every single flush.
//
// Transient failures (5xx, network) record nothing: snapshotAt has already set
// `offline` where appropriate, the floor stays put, and the next flush retries.
async function maybeSnapshot(ctx) {
  const epoch = await captureEpoch();
  const meta = await readMeta();
  if (meta.localLastSeq === null) return;
  // An incomplete store must not become the account (see bootstrap, bd med-w614).
  if (meta.integrityErrors > 0 || storeFailed) return;
  // A wedged device holds unsynced optimistic records in 'records' that the
  // server REFUSED as ops (flushPending early-returned without clearing them).
  // Snapshotting publishes the whole local store as the compaction floor, so it
  // would republish exactly the writes the wedge stopped pushing — undoing the
  // pause. pullOnOpen calls this right after a wedged flushPending, so guard it
  // here (the flushPending-internal callers already return before reaching it).
  // resetLocalSync clears syncWedged, so compaction resumes after recovery.
  if (meta.syncWedged) return;
  // A waiting import uploads its own snapshot, above a bump that tells the other
  // devices to load it; an ordinary one here would publish it without (bd med-y5xo).
  if (meta.forceSnapshotPending) return;
  // Nor beside an import the server refused (bd med-pzc6): a device whose cursor
  // is already here would never load that snapshot, and its own next one would
  // drop the import again. Only the announced upload publishes it (Try again).
  // ponytail: this device's ops then pile up until that lands or another device
  // compacts; start the announced upload here if that ever fills an account.
  if (meta.importRefused) return;
  // Same reason under the writer gate: the store holds writes the server would
  // not take as ops, and the gate refuses this build's snapshot POST anyway.
  if (updateRequired) return;
  // A peer's import bump was pulled but its snapshot hasn't landed here yet (bd
  // med-eas.9): compacting now would publish this device's PRE-import vault at
  // or above the bump seq, and the server keeps the first snapshot at a seq —
  // burying the import. Hold off. ponytail: bounded by SNAPSHOT_FORCE_OPS, after
  // which the importer is presumed gone and the oplog must not grow forever.
  if (meta.importBumpSeq !== null && meta.localLastSeq - meta.importBumpSeq < SNAPSHOT_FORCE_OPS) return;
  const floor = Math.max(meta.lastSnapshotSeq, meta.snapshotErrorSeq ?? 0);
  if (meta.localLastSeq - floor < SNAPSHOT_THRESHOLD) return;
  // The account's mailbox key was in a change this device could not read: its
  // store would become an account without one (bd med-rm4d). Bounded the same
  // way, or an account whose key is lost for good would never get another.
  if (meta.inboxKeyUnreadSeq > meta.lastSnapshotSeq && meta.localLastSeq - meta.inboxKeyUnreadSeq < SNAPSHOT_FORCE_OPS
    && !(await getRecord('inboxkey'))) return;
  // A negative age (clock stepped back) counts as elapsed, never a stall.
  const sinceLast = meta.lastSnapshotAt === null ? Infinity : Date.now() - meta.lastSnapshotAt;
  if (sinceLast >= 0 && sinceLast < MIN_SNAPSHOT_INTERVAL_MS
    && meta.localLastSeq - floor < SNAPSHOT_FORCE_OPS) return;
  const snap = await snapshotAt(ctx, meta.localLastSeq, epoch);
  if (snap && !snap.ok && isPermanentSyncStatus(snap.status)) {
    await writeMetaIfEpoch(epoch, {
      snapshotError: { status: snap.status, at: Date.now() },
      snapshotErrorSeq: meta.localLastSeq,
    });
  }
}

// A throwaway tombstone whose only purpose is to advance the account seq below.
// Not vault-managed, always deleted, so it never renders, exports, or survives.
const IMPORT_BUMP_RECORD_ID = '__vault_import_bump__';

// forceSnapshot propagates a C2e full-vault import to the account's other
// devices. The import lands its whole record set via replaceAllRecords (not the
// oplog), so last_seq hasn't moved — but the ONLY "re-bootstrap" signal a peer
// gets is snapshot_seq > its cursor (pullTail), and the server rejects
// snapshot_seq <= 0. Snapshotting at the unchanged cursor therefore reaches
// neither a fully-synced peer (same seq) nor a fresh account (seq 0), leaving
// the import stranded on this one browser. So append one throwaway tombstone op
// first: it advances last_seq by >=1, so the snapshot below lands strictly above
// every peer cursor (and above 0) and they re-bootstrap from it. That op is
// compacted away by the very snapshot that supersedes it. No-op if the device
// never bootstrapped.
//
// Both steps (bump post, snapshot upload) can fail transiently offline, and
// their swallow-and-return error handling would otherwise leave the import
// stranded on this device until the threshold-gated maybeSnapshot eventually
// fired (peers stuck on stale data for up to SNAPSHOT_THRESHOLD ops). So the
// import's replace sets a durable forceSnapshotPending marker (armImport) and
// tryForceSnapshot does the work, which pullOnOpen also re-runs every open until the
// snapshot lands. tryForceSnapshot swallows every failure, so the
// outcome is read back from the sync state (bd med-o7zq.6):
//   'synced'    the snapshot is on the server;
//   'rejected'  a permanent 4xx (too large, over quota): it never lands on
//               its own;
//   'auth'      the session expired: it lands after a passkey re-auth;
//   'retrying'  offline or a transient error: the next open retries;
//   'overtaken' another device's restore (or its compaction) got there first:
//               this device now holds the account without the import, and the
//               next page load says so (bd med-y5xo, importOvertaken).
// This only carries on with the import that waits, and starts none: a sync in
// between (any tab) may have ended it already, and its outcome stands.
export async function forceSnapshot(ctx) {
  await tryForceSnapshot(ctx);
  const meta = await readMeta();
  if (meta.importRefused) return 'rejected';
  if (!meta.forceSnapshotPending) return meta.importOvertaken && meta.importOvertaken === meta.importGen ? 'overtaken' : 'synced';
  return authExpired ? 'auth' : 'retrying';
}

// The notice an overtaken import leaves behind: durable until the person has
// tapped OK on it (cloud-boot.js).
export async function importWasOvertaken() {
  return !!(await readMeta()).importOvertaken;
}
export async function clearImportOvertaken() {
  await writeMeta({ importOvertaken: false });
}

// A permanent 4xx means the request reached a server that refused it and will
// keep refusing (oversized body → 400, quota exceeded → 413). Retrying wedges
// the app forever, so the force-snapshot path records a durable error instead.
// 401/403/408/429 are transient (auth expiry / proxy timeout / rate-limit — a
// reverse proxy in front of cmd/cloud can return these even though the Go server
// didn't); mirrors the former web/static/js/sync.js isPermanentSyncError policy.
// 426 is excluded too: the writer gate is cleared by a reload, never a reset.
function isPermanentSyncStatus(status) {
  return status >= 400 && status < 500 && ![401, 403, 408, 426, 429].includes(status);
}

// 401 routes to the distinct auth-expired state (never permanent, never
// offline): the non-sliding 30-day session lapsed and only a passkey re-auth
// can clear it. 403/408/429 stay transient-offline.
function isAuthExpiredStatus(status) {
  return status === 401;
}

// Drives (or retries) a pending forced snapshot to completion: pull the tail on
// top of the imported store, advance last_seq with one throwaway op (the bump),
// then upload the snapshot at the server-assigned seq. The marker clears only
// when that upload counted; a transient failure leaves it for the next
// pullOnOpen. No-op when nothing is pending.
//
// bd med-y5xo — the upload deletes every op up to its seq for the whole account,
// so the store must hold them all first. Hence the order, in every round:
//   - no bump without a pull that reached the tail just before it, so a device
//     that can't pull adds nothing to the account;
//   - no snapshot unless the bump is the very next op after that pull
//     (ackPushIfEpoch). Another device wrote in between: pull again.
// The rounds are bounded against a device that writes all the time; the marker
// then stays for the next open.
//
// The bump is posted DIRECTLY to /api/sync/ops, NOT through writeRecord/
// flushPending: the imported records are never in 'pending'.
// X-Import: 2 declares this order; the server answers 426 to a bump without it.
async function tryForceSnapshot(ctx) {
  for (let round = 0; round < FLUSH_MAX_ATTEMPTS; round++) {
    // Writer gate hit this page load: pushes are paused, the marker waits for
    // the reloaded build.
    if (updateRequired || !(await readMeta()).forceSnapshotPending) return;
    if (!(await pullTail(ctx))) return;
    if (!(await uploadImport(ctx))) return;
  }
}

let importRefusals = 0; // in this page: a try again asks whether its own upload was refused
let importProofs = 0; // ... or whether the account was seen to hold the refused import
// One round of tryForceSnapshot. True = the account moved on meanwhile, pull
// and try again; anything else is settled or waits for the next open.
async function uploadImport(ctx) {
  const epoch = await captureEpoch(); // bd med-w4nq: a reset/wipe mid-push fences the cursor write below
  const meta = await readMeta();
  if (!meta.forceSnapshotPending || meta.localLastSeq === null) return false; // the pull ended the wait
  const kData = await getKData(ctx);
  const bump = { recordId: IMPORT_BUMP_RECORD_ID, clientTs: Date.now(), deleted: true };
  const { nonce, ct } = await encryptRecord({
    kData,
    accountId: ctx.accountId,
    recordType: 'importbump',
    recordId: IMPORT_BUMP_RECORD_ID,
    seq: meta.localLastSeq + 1,
    plaintext: new TextEncoder().encode(JSON.stringify(bump)),
  });
  let res;
  try {
    res = await timedFetch('/api/sync/ops', {
      method: 'POST',
      headers: { ...WRITE_HEADERS, 'X-Import': '2' },
      body: JSON.stringify({ ops: [{ record_type_tag: makeTag('importbump', IMPORT_BUMP_RECORD_ID), nonce: toBase64(nonce), ct: toBase64(ct) }] }),
    });
  } catch {
    offline = true;
    return false; // couldn't reach the server — marker stays set, retried next open
  }
  if (!res.ok) {
    if (isAuthExpiredStatus(res.status)) {
      authExpired = true;
      offline = false;
      return false; // marker stays set — retried after re-auth
    }
    if (isUpdateRequiredStatus(res.status)) {
      markUpdateRequired();
      return false; // marker stays set — retried by the reloaded build
    }
    // A permanent 4xx on the bump (e.g. 413 quota exceeded) will keep failing.
    // Surface it, but KEEP the marker: the imported records exist only here, and
    // re-attempting the tiny bump each open is cheap (not the oversized-snapshot
    // re-encrypt wedge). The user must free account quota for the import to sync.
    if (isPermanentSyncStatus(res.status)) {
      await writeMetaIfEpoch(epoch, refusal(epoch, meta.importGen, res.status));
      importRefusals += 1;
      offline = false;
      return false;
    }
    offline = true;
    return false;
  }
  offline = false;
  authExpired = false;
  const { assigned } = await res.json();
  if (!Array.isArray(assigned) || assigned.length === 0) {
    offline = true; // malformed response — don't poison the cursor
    return false;
  }
  if (assigned[0] !== meta.localLastSeq + 1) return true; // another device's change lies in between
  const [snapshotSeq] = assigned;
  // Advance our cursor to the bump so a subsequent pull sees our own snapshot as
  // the floor (no re-bootstrap) once the marker clears. Dropped after a reset or
  // wiping drop (bd med-w4nq): the wipe took the import and its marker with it,
  // and a cursor in the emptied store would skip the re-bootstrap.
  const ack = await ackPushIfEpoch(epoch, meta.localLastSeq, assigned, { patch: { importSent: snapshotSeq } });
  // A flush of an entry made meanwhile may have pulled past the bump first. Then
  // importSent is not noted, and importBumpSeq from that pull does its work.
  if (!ack.ok) return false;
  // The bump tombstone rides in the snapshot (and every later one, as a peer
  // that pulled the op already holds it): a peer bootstrapping from it whose
  // store lacks this bump knows the snapshot carries an import it never saw,
  // and keeps replace semantics (replaceAllRecords reduceAcked, bd med-0xad.9).
  // `id` (importIdOf) names this import, and is only in the store and so in its
  // snapshot, never in the op: a device that holds the op alone and compacts
  // must not look like one that holds the import.
  if (!(await putRecordIfEpoch({ ...bump, id: meta.importGen, recordType: 'importbump' }, epoch))) return false;
  const snap = await snapshotAt(ctx, snapshotSeq, epoch);
  if (!snap) return false; // a reset (bd med-0vdh), another import or another tab's refusal meanwhile
  if (!snap.ok) {
    if (isAuthExpiredStatus(snap.status)) return false; // snapshotAt already flagged authExpired
    if (isUpdateRequiredStatus(snap.status)) return false; // snapshotAt flagged it; marker stays set
    // A permanent 4xx means the snapshot is larger than the server cap and will
    // NEVER fit, so re-encrypting it every open wedges the app forever. Record a
    // durable error, clear the pending marker so the queue resumes, and surface
    // it in the status line. A 5xx/offline failure is transient: leave the
    // marker set and retry next open.
    if (isPermanentSyncStatus(snap.status)) {
      // Another tab's import since the read (bd med-yrq1): its own flight decides.
      await writeMetaIfEpoch({ ...epoch, importGen: snap.importGen }, { forceSnapshotPending: false, importSent: null, ...refusal(epoch, snap.importGen ?? NO_IMPORT_GEN, snap.status) });
      importRefusals += 1;
      offline = false;
      return false;
    }
    offline = true;
    return false;
  }
  // Not taken (a newer one stands), or the server didn't say: the pull loads the
  // saved state, and importIdOf tells whose it is.
  if (!snap.counted) return true;
  await withStore('sync_meta', 'readwrite', (store) => inGen(store, { ...epoch, importGen: snap.importGen }, () => {
    for (const [key, value] of Object.entries({ forceSnapshotPending: false, importSent: null, snapshotError: null, snapshotErrorSeq: null })) store.put(value, key); // importRejected: snapshotAt
    // Our own earlier bumps (a round that had to pull again) wait for no other
    // snapshot. One above this seq is another device's import, still to come.
    const waits = store.get('importBumpSeq');
    waits.onsuccess = () => { if (waits.result <= snapshotSeq) store.put(null, 'importBumpSeq'); };
  }));
  return false;
}

// readAllLiveRecords returns every non-tombstoned record (with its recordType)
// — the flat input recordsToVault regroups for a full-vault export. Bootstraps
// first so a just-unlocked device exports the synced set, not an empty store.
export async function readAllLiveRecords(ctx) {
  await bootstrapIfNeeded(ctx);
  return (await readAllRecords()).filter((r) => !r.deleted);
}

// readAllRawRecords is readAllLiveRecords WITHOUT the tombstone filter — the
// flat input a full-vault export needs: derived-slot tombstones (intake /
// workoutsession) are suppression signals the vault must carry, or an
// export→import resurrects a deliberately deleted day and its reminder
// (bd med-jtaj). recordsToVault drops every other tombstone (delete-by-absence).
export async function readAllRawRecords(ctx) {
  await bootstrapIfNeeded(ctx);
  return readAllRecords();
}

// True once bootstrap has established the account cursor. A full-vault import
// MUST NOT wipe local records before this: with a null cursor forceSnapshot
// no-ops (nothing propagates, no durable retry marker), and the next open's
// bootstrap re-bootstraps the (stale) server snapshot straight over the just-
// imported records — silent data loss the UI reports as success. importAll
// guards on this and fails visibly instead.
export async function isBootstrapped() {
  return (await readMeta()).localLastSeq !== null;
}

// True once this device has pulled the server's whole tail at least once —
// i.e. the local mirror really is the account. Until then an empty mirror
// says nothing about the account, so the shim withholds the first-run wizard
// (bd med-ejgf). resetLocalSync clears it.
export async function hasCaughtUp() {
  return (await withStore('sync_meta', 'readonly', (store) => reqToPromise(store.get('tailCaughtUpAt')))) != null;
}

// True once a pull in THIS page load reached the end of the server's tail.
// hasCaughtUp stays set forever; a writer that must not run on a stale
// mirror (the legacy sleep conversion, bd med-0xad.4) asks this instead: an
// offline boot, or one held by a pending forced snapshot, never sets it.
// A count, so requestFreshDrain can tell whether ITS drain reached the tail.
let tailPulls = 0;
export function pulledThisSession() {
  return tailPulls > 0;
}

// Max re-post attempts when a concurrent writer keeps interleaving (below).
const FLUSH_MAX_ATTEMPTS = 5;

// Returns true only when every pending op is CONFIRMED persisted server-side
// (the contiguous-assignment branch below), and false when writes were left in
// 'pending' for a later retry — offline, un-bootstrapped, or a concurrent-writer
// collision we couldn't resolve within FLUSH_MAX_ATTEMPTS. The mailbox drain
// (bd med-76c.2) relies on this distinction: it may only ack an inbound event
// once the ops it produced are durably on the server. Every other caller
// ignores the value, exactly as before.
// Every flushPending entry point (pullOnOpen, writeRecord's inline push,
// flushConfirmed) serializes through this chain: two concurrent flushes read
// the same 'pending' set and predict the same seqs, so the loser's whole batch
// is AAD-mis-bound — undecryptable junk ops in the oplog plus a wasted
// re-pull/re-post cycle. The drainInFlight slot only covers drain-vs-drain;
// this covers writes and the inbox ack barrier too. Safe as a non-reentrant
// lock: nothing inside flushPendingUnlocked calls back into flushPending
// (pullTail and maybeSnapshot don't).
let flushChain = Promise.resolve();
function flushPending(ctx, opts) {
  const run = flushChain.then(() => flushPendingUnlocked(ctx, opts));
  flushChain = run.catch(() => {});
  return run;
}

const WRITES_OK = { writeError: null, writeErrorStreak: 0, syncWedged: false };
// Ends the pause (bd med-ggsf) unless the queue holds a row that is not in
// `seen`: one transaction, so an entry saved in the meantime, by another tab
// too, is sent first. Never under a refused restore (restoreBlocked). False =
// one of these, or the store was reset.
async function endPause(epoch, seen) {
  const tokens = new Map(seen.map((p) => [p.recordId, p.token]));
  const held = await withTx(['pending', 'sync_meta'], (tx) => {
    const meta = tx.objectStore('sync_meta');
    const out = inGen(meta, epoch, () => {
      const [block, gen, cursor] = ['restoreBlocked', SYNC_GEN_KEY, 'localLastSeq'].map((key) => meta.get(key));
      const rows = tx.objectStore('pending').getAll();
      rows.onsuccess = () => {
        out.more = isBlock(block.result, gen.result, cursor.result) || rows.result.some((p) => !tokens.has(p.recordId) || tokens.get(p.recordId) !== p.token);
        if (!out.more) for (const [key, value] of Object.entries(WRITES_OK)) meta.put(value, key);
      };
    });
    return out;
  });
  return held.ok && !held.more;
}
async function flushPendingUnlocked(ctx, { pastWedge = false } = {}) {
  // A wedged device stops re-posting the doomed batch (med-0ol.7): after
  // WRITE_ERROR_BUDGET consecutive permanent errors, syncing pauses until the
  // user taps Try again (pastWedge, retryStoppedSync), restores or resets.
  // Writes still queue durably to 'pending' — nothing is lost — but we no
  // longer re-POST a batch the server will keep refusing.
  let { syncWedged: wasWedged } = await readMeta();
  // With nothing waiting there is nothing to pause for: another tab sent the
  // rest, or the page died right after the last batch of a Try again.
  if (wasWedged && !pastWedge) {
    if (!(await endPause(await captureEpoch(), []))) return false;
    wasWedged = false;
  }
  // Writer gate hit earlier this page load: re-posting gets the same 426.
  if (updateRequired) return false;
  // The last pull could not store a change (bd med-w614): get past it first.
  if (storeFailed) {
    if (Date.now() < bootstrapRetryAt) return false;
    await pullTail(ctx);
    if (storeFailed) return false;
  }
  const kData = await getKData(ctx);
  // Convergence under concurrent writers. Each record's AAD binds account_seq
  // (docs' "Seq assignment vs AAD"), but the client can't know its assigned
  // seq until POST returns. The server assigns a batch a contiguous block in
  // one tx, so it's all-or-nothing: if another device appended between our
  // cursor read and our POST, our whole batch lands at a *higher* block than
  // we predicted and every op is AAD-bound to the wrong seq — undecryptable on
  // every device (including us on re-pull). So on a mis-predicted batch we
  // must re-pull past the interleaved peer ops (and our now-dead ones) and
  // re-encrypt+re-post the same records under freshly predicted seqs. Bounded
  // so a continuously-writing peer can't spin us forever; leftover 'pending'
  // is retried on the next open/write.
  // ponytail: each collision leaks its mis-bound ops as undecryptable oplog
  // junk (rare for the toy note set); snapshot compaction eventually drops them.
  //
  // 'pending' is drained in successive ≤MAX_OPS_PER_BATCH / ≤FLUSH_MAX_BODY_BYTES
  // chunks (med-0ol.2/.5): a bulk import queues thousands of records, and one
  // giant POST would trip the server caps with a permanent 400 no retry can
  // clear. Chunk progress is unbounded (a big import legitimately needs many
  // chunks); only a mis-predict (concurrent writer) that we can't resolve
  // consumes one of the FLUSH_MAX_ATTEMPTS retries.
  let flushedAny = false;
  let mispredicts = 0;
  for (;;) {
    // bd med-w4nq: per chunk, so a chunk read after a reset isn't fenced by it.
    const epoch = await captureEpoch();
    // Not even a try again gets past a refused restore (bd med-pzc6). Asked per
    // round: a pull in between, here or in another tab, may have met it.
    if ((await readMeta()).restoreBlocked) return false;
    const { pending, batch } = await readBatch();
    if (pending.length === 0) {
      // Compact once the whole backlog has landed, not per chunk — a per-chunk
      // snapshot would re-gzip+re-upload the entire (growing) store on every
      // 500-op boundary of a bulk import, the very amplification med-0ol.2 is about.
      if (wasWedged && !(await endPause(epoch, pending))) continue; // all sent: only now the pause ends
      if (flushedAny) await maybeSnapshot(ctx);
      return true; // nothing left to flush — confirmed
    }
    const meta = await readMeta();
    // Not bootstrapped yet (bootstrap failed transiently): localLastSeq is null,
    // so `seq += 1` would predict seqs from 1 and AAD-bind every op to the wrong
    // seq. Keep the writes safely in 'pending' until a real bootstrap sets the
    // cursor.
    if (meta.localLastSeq === null) return false;
    let seq = meta.localLastSeq;
    const ops = [];
    const sent = new Map(); // recordId → { clientTs, token } pushed
    for (const {
      recordId, recordType, token, tag, bytes, clientTs,
    } of batch) {
      seq += 1;
      const { nonce, ct } = await encryptRecord({
        kData, accountId: ctx.accountId, recordType, recordId, seq, plaintext: bytes,
      });
      ops.push({ record_type_tag: tag, nonce: toBase64(nonce), ct: toBase64(ct) });
      sent.set(recordId, { clientTs, token });
    }
    if (ops.length === 0) {
      // Every remaining 'pending' row referenced a deleted record — nothing to
      // send (matches the pre-chunk behaviour: vacuously confirmed).
      if (wasWedged && !(await endPause(epoch, pending))) continue;
      if (flushedAny) await maybeSnapshot(ctx);
      return true;
    }
    let res;
    const startedAt = Date.now();
    try {
      res = await timedFetch('/api/sync/ops', {
        method: 'POST',
        headers: WRITE_HEADERS,
        body: JSON.stringify({ ops }),
      });
    } catch {
      offline = true;
      return false; // left in 'pending' — retried on the next pullOnOpen/write
    }
    if (!res.ok) {
      // A permanent 4xx here is NOT offline. 413 means the account's storage
      // quota is exhausted: the server is reachable, healthy, and will refuse
      // this batch forever. Reporting it as "Offline" told the user to check
      // their wifi while their vault quietly stopped accepting writes, and the
      // pending queue grew without bound (med-d5t.4). A 400 (e.g. an
      // over-cap batch before chunking existed) is likewise permanent, so blind
      // retries can't clear it — surface it rather than spin (med-0ol.5).
      //
      // Records stay in 'pending' either way — nothing is lost, and the next
      // open retries — but the status line must name the real cause.
      if (isAuthExpiredStatus(res.status)) {
        authExpired = true;
        offline = false;
        return false; // pending kept intact — drained after re-auth
      }
      if (isUpdateRequiredStatus(res.status)) {
        markUpdateRequired();
        return false; // pending kept intact, no streak — re-posted after reload
      }
      if (isPermanentSyncStatus(res.status)) {
        // Count consecutive permanent failures against a budget: once it's spent
        // the batch is genuinely doomed, so wedge syncing rather than re-POST it
        // on every open forever (med-0ol.7). Transient (5xx/offline) failures
        // fall through below and never touch the streak.
        const streak = (meta.writeErrorStreak ?? 0) + 1;
        // One try, not a fresh budget: also when a first part of the queue landed.
        const stopped = wasWedged || streak >= WRITE_ERROR_BUDGET;
        await writeMetaIfEpoch(epoch, {
          writeError: { status: res.status, at: Date.now() },
          writeErrorStreak: streak,
          // Explicit both ways: an old tab's 426 wedge may still be stored
          // (readMeta ignored it and reset the streak), and one strike of this
          // build's own must not inherit it (bd med-wi09.12 r5).
          syncWedged: stopped,
          // Quota exhausted: drop the compaction cooldown so pullOnOpen's
          // maybeSnapshot can reclaim retained oplog bytes before the streak
          // wedges syncing (med-356i).
          ...(res.status === 413 ? { lastSnapshotAt: null } : {}),
        });
        offline = false;
        if (stopped && onSyncStopped) onSyncStopped();
        return false;
      }
      offline = true;
      return false;
    }
    offline = false;
    authExpired = false;
    await noteServerDate(res, startedAt);
    const { assigned } = await res.json();
    // Cleared on the first batch the server accepts: the quota was raised, or
    // the user freed space. Reset the permanent-error streak too — the server is
    // accepting writes again, so the budget starts fresh.
    // syncWedged too: a flush only gets here past a wedge when that wedge was an
    // old tab's 426 (readMeta ignores it), and the server now takes the queue.
    // On Try again it ends once the queue is empty: what was refused may be in a
    // later part, and until that is sent the device is still stopped.
    // A reset or wiping drop landed mid-POST (bd med-w4nq): it already wiped
    // these pending rows, and the ops sit in the server tail the re-bootstrap
    // pulls, so drop the ack and the cursor (nothing lost, nothing re-sent).
    // lastSyncedAt only if peers can read the batch; else the re-pull below sets it.
    const contiguous = assigned[0] === meta.localLastSeq + 1;
    if (!(await writeMetaIfEpoch(epoch, { ...(contiguous ? { lastSyncedAt: Date.now() } : {}), ...(wasWedged ? {} : WRITES_OK) }))) return false;
    if (contiguous) {
      // Assigned contiguously from our cursor — predicted seqs equal assigned
      // seqs, so every op's AAD is correct and other devices can decrypt them.
      // We already hold these records locally, so just clear and advance, then
      // loop to flush the next chunk (if any).
      if (!(await ackPushIfEpoch(epoch, meta.localLastSeq, assigned, { sent })).ok) return false;
      flushedAny = true;
      continue;
    }
    // Mis-predicted: a concurrent device interleaved. Re-pull to advance past
    // the peer ops (and our own now-dead ops — pullTail skips those unreadable
    // rows; our optimistic local copies survive since 'pending' is kept),
    // then loop to re-post these records under fresh seqs. Bounded so a
    // continuously-writing peer can't spin us forever.
    mispredicts++;
    if (mispredicts >= FLUSH_MAX_ATTEMPTS) return false;
    await pullTail(ctx);
    if (offline || authExpired || storeFailed) return false; // couldn't advance — retry next open / after re-auth
  }
}

// --- public API ------------------------------------------------------------

// This store holds a restore the server does not have yet, or refused: it is to
// replace the account's copy, so the account is not loaded over it. A pull that
// failed is not that. The mailbox drain asks at each round (inbox.js, bd
// med-gkfu): waiting for a full pull here could hold its messages for good.
const isAuthority = (meta) => meta.forceSnapshotPending;
export async function storeIsAuthority() {
  return isAuthority(await readMeta());
}

// Pull-on-open: bootstrap (snapshot + tail) on first run, incremental tail
// pull otherwise, then retry any writes a previous session couldn't push.
//
// retryForcedSnapshot=false (wake-triggered drains, bd med-eas.9) skips the
// stranded-import retry: that retry posts a bump op, whose own sync-ready echo
// would otherwise start the next retry — an unbounded upload loop while the
// snapshot keeps failing. Open/visibility/online/reauth drains still retry.
export async function pullOnOpen(ctx, { retryForcedSnapshot = true } = {}) {
  // A wake is no reason to think the disk has room again (bd med-w614).
  if (storeFailed && !retryForcedSnapshot && Date.now() < bootstrapRetryAt) return;
  await bootstrapIfNeeded(ctx, { force: true });
  // A pending forced snapshot (a C2e full-vault import a prior session couldn't
  // upload): the imported records live only in 'records', never in 'pending'.
  // The tail is pulled on top of them, like on any other device (bd med-y5xo),
  // then the import is uploaded; a wake only pulls. While it still waits, the
  // open ends here: the tail was just pulled, the heal and compaction don't run
  // over a waiting import, and what stopped it (offline, the quota, the writer
  // gate) mostly stops the queue too. A new entry is still sent when it is made
  // (writeRecord), below the bump to come, so the import's snapshot holds it.
  if ((await readMeta()).forceSnapshotPending) {
    if (retryForcedSnapshot) await tryForceSnapshot(ctx);
    else await pullTail(ctx);
  }
  const before = await readMeta();
  if (isAuthority(before)) return;
  // A store marked incomplete (see bootstrap) loads the saved state again, once
  // per page load: replaced, not merged, because a row that is only here may be
  // one a peer's import removed. The pull below brings back what is above it.
  // Not over an import the server refused: this store is its only copy.
  const heal = !healTried && before.integrityErrors > 0 && !before.importRefused
    && (retryForcedSnapshot || Date.now() >= bootstrapRetryAt); // a wake waits out the backoff
  if (heal) {
    healTried = true;
    const landed = await bootstrap(ctx, { seen: before }).catch(() => undefined); // the download broke off
    if (landed === null) return; // an import landed meanwhile: push that first
    if (landed) resetBootstrapBackoff();
    else if (landed === undefined || offline || authExpired) { // nothing was downloaded
      healTried = false;
      backOffBootstrap();
    }
  }
  await pullTail(ctx);
  if (heal) invalidateAndRefresh(allRecordTags());
  await flushPending(ctx);
  await maybeSnapshot(ctx);
}

// The same reload for an import on a marked store, tail included (bd med-w614):
// what a restore keeps because the file does not carry it (mailbox key, voice,
// secrets) is read from this store. False: the account could not be loaded, so
// refuse. True with the mark still set: the saved state is there and unreadable.
// An array: the store holds an import the server does not have, the only copy,
// so it was left alone; these are the account's rows it lacks.
// `replace`: the person is replacing everything here with a backup. Then a
// refused import that paused syncing (restoreBlocked, bd med-pzc6) gives way to
// the account first: the cursor is below the saved state, and the new import's
// own pull would take it for overtaken. A tail that can't be pulled is no
// reason to stop: that upload pulls it.
export async function healMarkedStore(ctx, { replace = false } = {}) {
  const meta = await readMeta();
  if (replace && meta.restoreBlocked) {
    if (!(await bootstrap(ctx, { giveUp: true }).catch(() => false))) return false;
    await pullTail(ctx).catch(() => {});
    return true;
  }
  if (!meta.integrityErrors) return true;
  if (meta.forceSnapshotPending || meta.importRefused) return rowsOnlyInSnapshot(ctx);
  healTried = true;
  const before = tailPulls;
  if (!(await bootstrap(ctx, { seen: meta }).catch(() => false))) return false; // a download that broke off too
  await pullTail(ctx);
  if (tailPulls !== before) return true;
  // Refused with the store reloaded: repaint, the next pull brings the tail.
  invalidateAndRefresh(allRecordTags());
  return false;
}

async function rowsOnlyInSnapshot(ctx) {
  const res = await timedFetch('/api/sync/snapshot').catch(() => null);
  if (res?.status === 204) return [];
  const body = res?.status === 200 && await res.json().catch(() => null);
  if (!body) return false;
  const rows = await readSnapshot(ctx, body).catch(() => []); // unreadable: nothing to add
  const here = new Set((await readAllRecords()).map((r) => r.recordId));
  return rows.filter((r) => !here.has(r.recordId));
}

// The refused import once more, through the ordinary drain (bd med-pzc6). It
// counts as refused until the upload succeeds: another device's saved state in
// between must pause syncing, not take its place. IMPORT_HONEST_KEY stays as it
// is, so one from an older build still goes back first (rewindOldImport).
async function resendRefusedImport(ctx) {
  while (drainInFlight) await drainInFlight.catch(() => {});
  const epoch = await captureEpoch();
  const meta = await readMeta();
  if (!meta.importRefused || meta.restoreBlocked) return;
  if (!meta.forceSnapshotPending) await writeMetaIfEpoch({ ...epoch, importGen: meta.importGen }, { forceSnapshotPending: true, importSent: null });
  await requestFreshDrain(ctx);
}

// "Try again" on a stopped sync (bd med-ggsf) or a refused import: the import
// first, then the queue. For the queue it is the ordinary flush, once, past
// the pause, which ends when the whole queue is sent. Until then the rest and the
// pause stay; `refused` says whether the server refused this try. The drain
// after it brings what else is due (pull, compaction, a waiting import, the
// strip for an expired sign-in); it sends nothing while the pause stays.
export async function retryStoppedSync(ctx) {
  const refusals = importRefusals;
  const proofs = importProofs;
  await resendRefusedImport(ctx);
  const unreached = offline; // the queue may have better luck
  const before = (await readMeta()).writeErrorStreak;
  await flushPending(ctx, { pastWedge: true });
  const status = await getSyncStatus(ctx);
  status.offline ||= unreached && status.importRejected;
  status.refused = (await readMeta()).writeErrorStreak > before; // each refusal counts one
  status.importRefusedAgain = importRefusals > refusals;
  status.importLanded = importProofs > proofs;
  if (!status.offline) requestDrain(ctx);
  return status;
}

// med-deq.2 — session-expiry recovery. Re-runs the passkey login (unlock.js
// renewSession — its /api/webauthn/login/finish re-mints the non-sliding
// 30-day session cookie), then immediately drains the queue the 401s stranded.
// Renewal only (med-5h1t.3): no PRF and no envelope unwrap, so it neither
// reintroduces the raw DEK nor fails on a passkey without PRF while the warm
// keys still work. Dynamic import because unlock.js already dynamic-imports
// sync.js — a static edge here would be a cycle.
export async function reauthenticate(ctx) {
  const { renewSession } = await import('./unlock.js');
  const { accountId } = await renewSession();
  if (accountId !== ctx.accountId) {
    throw new Error('That passkey belongs to a different account.');
  }
  authExpired = false;
  // Serialize with any reconnect auto-drain in flight — two concurrent
  // pullOnOpen runs would flush the same pending set under the same predicted
  // seqs (duplicate ops + a guaranteed mis-predict retry).
  while (drainInFlight) await drainInFlight;
  const tailBefore = tailPulls;
  // arrived as in requestDrain: what this re-auth pull brought reschedules the
  // phone too (bd med-inf4.11, cloud-boot recomputeOnArrival).
  const before = getRecordsChangeCount();
  drainInFlight = pullOnOpen(ctx).finally(() => {
    drainInFlight = null;
    const arrived = getRecordsChangeCount() !== before;
    drainSettled(ctx);
    if (onDrainSettled) onDrainSettled({ resumed: false, arrived, tail: tailPulls !== tailBefore });
  });
  await drainInFlight;
  return getSyncStatus(ctx);
}

// med-deq.2 — reconnect auto-drain. Without this, queued offline edits sit
// until the next write or a reload. On window 'online' and on the tab becoming
// visible while navigator.onLine, re-run the boot drain path (pullOnOpen). A
// short setTimeout debounce coalesces event bursts; a single-slot in-flight
// guard (same posture as recordsLock) prevents overlapping drains. Returns a
// teardown removing both listeners. No-op outside a DOM context.
let drainInFlight = null;
// A drain request that landed mid-drain: run once more after the current one
// settles. reauthenticate's .finally consumes it too, so a rerun queued while a
// reauth-owned drain held the slot is not leaked into a later drain. false, or
// 'wake' (only SSE wakes queued) / 'full' (any open/visibility/online request).
let drainRerun = false;
// Whether the queued rerun owes a return to the front (bd med-vjxz.1): the
// rerun, not the drain already in flight, is the return's pull.
let rerunResume = false;
// Installed by startReconnectAutoDrain: surfaces a mid-session auth expiry.
let onDrainAuthExpired = null;
function drainSettled(ctx) {
  // A wake-only rerun stays a wake, so a failed import retry's own bump echo
  // cannot chain another retry; a queued reconnect still gets its full retry.
  if (drainRerun) {
    const wake = drainRerun === 'wake';
    const resume = rerunResume;
    drainRerun = false;
    rerunResume = false;
    requestDrain(ctx, { wake, resume });
  }
}

// requestDrain runs the boot drain path (pullOnOpen) through the single-slot
// in-flight guard shared by the visibility/online auto-drain, reauthenticate,
// and the SSE sync-ready wake (bd med-eas.9): a wake never overlaps a drain,
// and a burst of wakes mid-drain coalesces into one follow-up run. Pass
// { wake: true } from the SSE path: it pulls but never retries a stranded
// import (see pullOnOpen). { resume: true } marks the pull of a return to the
// front; onSettled gets { resumed, arrived, failed, tail } for that drain alone.
export function requestDrain(ctx, { wake = false, resume = false } = {}) {
  // An event landing mid-drain coalesces into a run that may already have
  // missed it (a drain stuck on a dying fetch when connectivity returned, or a
  // peer write landing after this drain's GET) — remember it and run once more
  // after the current one settles.
  if (drainInFlight) {
    if (drainRerun !== 'full') drainRerun = wake ? 'wake' : 'full';
    if (resume) rerunResume = true;
    return drainInFlight;
  }
  // For onSettled (bd med-vjxz.1): whether records changed during this drain,
  // and how it failed — this drain's status class, else a rejected pull's
  // error name (never its message). Taken before the queued rerun starts and
  // can move the shared flags.
  const before = getRecordsChangeCount();
  const tailBefore = tailPulls;
  let rejected = null;
  drainInFlight = pullOnOpen(ctx, { retryForcedSnapshot: !wake })
    .catch((e) => { rejected = typeof e?.name === 'string' && /^\w{1,40}$/.test(e.name) ? e.name : 'Error'; }) // also lands in sync status; retried on the next event
    .finally(() => {
      drainInFlight = null;
      const failed = authExpired ? 'auth-expired' : updateRequired ? 'update-required' : offline ? 'offline' : storeFailed || rejected;
      const arrived = getRecordsChangeCount() !== before;
      drainSettled(ctx);
      // A mid-session expiry (the common case for a non-sliding 30-day
      // cookie in a long-lived PWA tab) is only ever detected by these
      // event-driven drains — the boot-time check already ran. Hand it to
      // the caller so the UI can surface it instead of queueing silently.
      if (authExpired && onDrainAuthExpired) onDrainAuthExpired();
      // tail: this drain reached the end of the server's tail (the mirror is current).
      if (onDrainSettled) onDrainSettled({ resumed: resume, arrived, failed, tail: tailPulls !== tailBefore });
    });
  return drainInFlight;
}

// A drain that starts at or after this call, awaited to the end (pull to
// refresh, bd med-y7b4.6). requestDrain alone hands back a drain already in
// flight, whose GET may predate the request; wait it out, then join the rerun
// it queued (or start one) through the same single slot. Resolves true when
// that drain reached the end of the server's tail (the mirror is current);
// false offline, on a failed pull, or with a forced snapshot still pending.
export async function requestFreshDrain(ctx) {
  const before = asked; // a pull asked earlier, a flush's too, does not count
  if (drainInFlight) await drainInFlight.catch(() => {});
  await requestDrain(ctx);
  return reachedTail > before;
}

// Installed by startReconnectAutoDrain: runs after every requestDrain settles.
let onDrainSettled = null;

export function startReconnectAutoDrain(ctx, { onAuthExpired, onUpdateRequired: onUpdate, onSettled, onSkewChange: onSkew, onSyncStopped: onStopped } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  let debounce = null;
  const surface = onAuthExpired ? () => onAuthExpired() : null;
  onDrainAuthExpired = surface;
  const settled = onSettled ? (info) => onSettled(info) : null;
  onDrainSettled = settled;
  // Fired once, the first time any push (drain or a write's inline flush) hits 426.
  const surfaceUpdate = onUpdate ? () => onUpdate() : null;
  onUpdateRequired = surfaceUpdate;
  const skewMoved = onSkew ? () => onSkew() : null;
  onSkewChange = skewMoved;
  const stopped = onStopped ? () => onStopped() : null;
  onSyncStopped = stopped;
  // A return coalesced with an 'online' inside the debounce still marks the drain.
  let resume = false;
  const trigger = (fromVisible = false) => {
    resume = resume || fromVisible === true;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const r = resume;
      resume = false;
      requestDrain(ctx, { resume: r });
    }, 250);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible' && navigator.onLine) trigger(true);
  };
  window.addEventListener('online', trigger);
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    // No queued rerun or expiry surface outlives the teardown.
    drainRerun = false;
    rerunResume = false;
    if (onDrainAuthExpired === surface) onDrainAuthExpired = null;
    if (onDrainSettled === settled) onDrainSettled = null;
    if (onUpdateRequired === surfaceUpdate) onUpdateRequired = null;
    if (onSkewChange === skewMoved) onSkewChange = null;
    if (onSyncStopped === stopped) onSyncStopped = null;
    clearTimeout(debounce);
    window.removeEventListener('online', trigger);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

// Generic record-store read: live (non-tombstoned) records of a type from the
// local mirror, newest-first by clientTs. Backs recordsPort() below
// (web/domain/'s storage port).
export async function listRecords(ctx, recordType) {
  await bootstrapIfNeeded(ctx);
  return listLocalRecords(recordType);
}

// The storage half of listRecords — no bootstrap, so the local-only port
// (localRecordsPort below) can share the memo without any sync network.
async function listLocalRecords(recordType) {
  const cached = recordsMemo.get(recordType);
  // Callers always get a .slice() (shallow copy): the domain layer sorts/reverses
  // its input in place, which would otherwise corrupt the cached array.
  if (cached) return cached.slice();
  // Miss: read the type via the 'recordType' index, not getAll()+filter — a
  // full-store scan structured-clones every record of every domain (a real vault
  // is hundreds of MiB of vitals samples), so the clone cost dwarfed the read.
  // Capture the generation BEFORE the async read: a write that invalidated this
  // type mid-read must not let us cache the now-stale result.
  const gen = recordsChangeCount;
  const records = await withStore('records', 'readonly', (store) => (
    reqToPromise(store.index('recordType').getAll(recordType))
  ));
  const result = records
    .filter((r) => !r.deleted)
    .sort((a, b) => b.clientTs - a.clientTs);
  if (recordsChangeCount === gen) recordsMemo.set(recordType, result);
  return result.slice();
}

// Bounded record-store read over the PRIMARY key, for types whose recordId
// embeds a lexicographically-chronological suffix (the vitals day-batches:
// 'hrsample-2026-07-08'). Reading a 30-day window then costs 30 clones instead
// of one per stored day — a multi-year account would otherwise re-expand every
// day of history on every overview() call. Bot mode never loads those rows
// either (SQL `date_time >=`, internal/store/vitals/repo.go).
//
// fromId/toId are INCLUSIVE. No index is needed: the store's keyPath is
// recordId, and IDBKeyRange.bound over it is the primary-key range.
export async function listRecordsInRange(ctx, recordType, fromId, toId) {
  await bootstrapIfNeeded(ctx);
  return listLocalRecordsInRange(recordType, fromId, toId);
}

async function listLocalRecordsInRange(recordType, fromId, toId) {
  const records = await withStore('records', 'readonly', (store) => (
    reqToPromise(store.getAll(IDBKeyRange.bound(fromId, toId)))
  ));
  return records
    .filter((r) => r.recordType === recordType && !r.deleted)
    .sort((a, b) => b.clientTs - a.clientTs);
}

// listRawRecords is listRecords WITHOUT the tombstone filter — the same raw view
// putIfAbsent's slot check sees. A reader needs it only when the ABSENCE of a
// row is itself state it must respect: the reminder horizon has to know that a
// workout day was deliberately deleted, because a tombstoned slot means "no
// workout that day", not "not materialized yet" (bd med-w0fe). Everything else
// wants listRecords. Memoized in rawMemo (the intake projection reads it on
// every dose view), invalidated with recordsMemo, and sorted the SAME way, newest first —
// a caller swapping list for listRaw must not silently pick up a different
// last-write-wins order in whatever loop it feeds.
export async function listRawRecords(ctx, recordType) {
  await bootstrapIfNeeded(ctx);
  return listLocalRawRecords(recordType);
}

async function listLocalRawRecords(recordType) {
  const cached = rawMemo.get(recordType);
  if (cached) return cached.slice();
  const gen = recordsChangeCount;
  const records = await withStore('records', 'readonly', (store) => (
    reqToPromise(store.index('recordType').getAll(recordType))
  ));
  records.sort((a, b) => b.clientTs - a.clientTs);
  if (recordsChangeCount === gen) rawMemo.set(recordType, records);
  return records.slice();
}

// flushConfirmed is the ack barrier for the inbound mailbox drain: it resolves
// true only once every locally-pending op is durably on the server. Callers that
// must not ack until their writes are safe (drainInbox) await this AFTER the
// domain write and only delete the mailbox event when it returns true.
export async function flushConfirmed(ctx) {
  return flushPending(ctx);
}

// watchReset answers, whenever asked, whether the local store was wiped since
// the call (resetLocalSync here or in another tab, a dropped database). After a
// wipe flushConfirmed is no proof: nothing is pending, so it resolves true.
export async function watchReset() {
  const epoch = await captureEpoch();
  return () => genMoved(epoch);
}

// isSyncWedged reports the same syncWedged meta flushPending gates on. The inbox
// drain (med-eas.51) reads it to skip the whole GET /api/inbox fetch while sync
// is wedged — a wedged flush can never ack, so re-fetching the (up to 160MB)
// backlog every poll is pure waste. Derived purely from meta, so resetLocalSync
// clearing syncWedged un-pauses the drain automatically. No bootstrap: a
// not-yet-bootstrapped account is not wedged.
export async function isSyncWedged() {
  return (await readMeta()).syncWedged === true;
}

// `flush` defaults true: a single write pushes its op inline, as every UI /
// voice / MCP / single-command writer expects. A BULK writer (the .nxk inbox
// import lands hundreds of records per event) passes flush:false so each write
// only queues to 'pending' — the drain's post-apply flushConfirmed then pushes
// the whole batch in chunks, turning ~1330 one-op POSTs into a handful of
// ≤500-op ones (med-0ol.2). Repaint still fires per write; the caller decides
// pushing, not painting.
//
// `ifAbsent` is the DERIVED-write mode (bd med-qhpu): put-if-absent, returning
// the stored winner untouched when any RAW row — tombstone included — already
// occupies the recordId. A read path that lazily materializes a row into a
// deterministic recordId must use it, because the clientTs floor alone is not
// enough: nextClientTs promotes a floored placeholder to `existing.clientTs + 1`
// whenever a raw row is there, which is exactly how a placeholder ends up
// outranking the real write it was supposed to lose to. The floored clientTs is
// also written VERBATIM in this mode — no skew correction — because derived
// bodies must be byte-identical on every device that derives them (bd med-8j12),
// and `0 - skewMs` is not.
//
// `ifMatchTs` is the derived REWRITE mode (bd med-q6l3): write only while the
// raw slot is still the live version the caller read (same clientTs), checked
// under the same lock as the put. A real write that landed after the read — a
// Start in another tab, a pulled op, a tombstone — keeps the slot; the stored
// row comes back either way.
//
// `update` is the compare-and-merge mode (bd med-yzag): a SYNCHRONOUS pure
// fn(existingRawRow | null) → body | null, run in the same single readwrite
// transaction as the put, on the very row it replaces. null writes nothing (no
// put, no pending row) and the call resolves null; a body is stamped and
// written like put.
// `rowsFor` (bd med-2cxg) saves rows with the record, all or none: a SYNCHRONOUS
// pure fn(stampedRecord) → [{ recordType, record, ifAbsent }], put in the
// record's own transaction. `ifAbsent` is putIfAbsent's. flushPending sends a
// medicine and its history rows in one request.
export async function writeRecord(ctx, recordType, record, origin = ORIGIN_EXTERNAL, { flush = true, ifAbsent = false, ifMatchTs, update = null, rowsFor = null } = {}) {
  // A write never skips a bootstrap on the backoff window (bd med-nqgd).
  await bootstrapIfNeeded(ctx, { force: !storeFailed });
  const meta = await readMeta();
  const { stamped, wrote, rows } = await stampAndPut(recordType, record, {
    ifAbsent, ifMatchTs, update, rowsFor, skewMs: meta.clockSkewMs, pending: true,
  });
  // Nothing changed — no op to push, nothing to repaint.
  if (!wrote) return stamped;
  // Local-first (med-eas.77): the write is already durable in 'pending'
  // (stampAndPut's queuePending) and apiCall returns the LOCAL stamped record, never a
  // server ack — so the eager oplog push must NOT be awaited or the confirm
  // flow perceives the /api/sync/ops round-trip as latency. Fire it in the
  // background: flushPending keeps the pending row on any transient failure and
  // it is retried on the next pullOnOpen/write, so nothing is lost. The .catch
  // only guards an unhandled rejection if flushPendingUnlocked *throws*
  // (crypto/IndexedDB) — a thrown flush also leaves 'pending' intact — mirroring
  // the flushChain swallow inside flushPending itself.
  if (flush) flushPending(ctx).catch(() => {});
  notifyRecordsChanged(new Set([recordType, ...rows.map((r) => r.recordType)]), origin);
  return stamped;
}

// What the person is told when the store itself failed a save, in whatever form
// (bd med-9h3o): a failed transaction ("Connection is closing.", a full disk, no
// error at all), a connection that is gone, a database that does not open. Any
// other error is returned as it is: a refusal by the domain layer or the server.
// Never "not saved, try again": a disk that fills up during the commit can leave
// the row in the browser's log, and one tap can be several saves, the first of
// them stored. `saveUnsure`: shown without "Error: " (core/api.js). A delete may
// say "again": the second one changes nothing (bd med-e20g).
const STORE_ERRORS = ['InvalidStateError', 'QuotaExceededError', 'UnknownError'];
export function saveFailure(err, { deleting = false } = {}) {
  const byStore = err instanceof TxError || err instanceof LocalStoreGoneError
    || (err instanceof DOMException && STORE_ERRORS.includes(err.name));
  if (!byStore) return err;
  const phoneFull = [err, err.cause].some((e) => e?.name === 'QuotaExceededError');
  const text = goneText ?? ((deleting ? "This may not have been deleted. If it's still there, delete it again."
    : "This may not have been saved. Check that it's there before you save it again.")
    + (phoneFull ? ' Your phone may be full.' : ''));
  return Object.assign(new Error(text, { cause: err }), { name: err.name, saveUnsure: true, phoneFull });
}

// So that "check that it's there" shows the store and not the memo from before
// the save. Only over `db`, the connection the save ran on: opening the database
// again on a full phone can lose it (bd med-4kmt.20), and another connection,
// opened after the browser closed this one, may show a new, empty store, which
// the memos would hand to the reminders. So on a closed one, once the store is
// gone, or without an answer in a second, nothing is read and nothing is
// dropped. The rows go into the memos, so the screen's own read needs no
// connection either. Of the day batches only the failed day is read: years of
// them take most of that second and tens of MB inside the lock. A day stored
// all the same must be in the memo, or the next import overwrites its samples.
const DAY_BATCHES = ['hrsample', 'spo2sample'];
async function rereadOpenStore(db, recordType, recordId) {
  if (localStoreGone) return;
  const gen = recordsChangeCount;
  const oneDay = DAY_BATCHES.includes(recordType);
  try {
    const store = db.transaction('records', 'readonly').objectStore('records');
    const found = await Promise.race([
      reqToPromise(oneDay ? store.get(recordId) : store.index('recordType').getAll(recordType)),
      new Promise((done) => { setTimeout(done, 1_000); }),
    ]);
    if (!found || localStoreGone || recordsChangeCount !== gen) return;
    // Without a memo the next read takes all the days from the store.
    const known = oneDay ? recordsMemo.get(recordType) : [];
    afterPut({ recordType, recordId });
    if (!known) return;
    const rows = oneDay ? [found, ...known.filter((r) => r.recordId !== recordId)] : found;
    rows.sort((a, b) => b.clientTs - a.clientTs);
    if (!oneDay) rawMemo.set(recordType, rows);
    recordsMemo.set(recordType, rows.filter((r) => !r.deleted));
  } catch { /* closed */ }
}

// The storage half of writeRecord, shared with localRecordsPort. Atomic w.r.t.
// replaceAllRecords' clear (see withRecordsLock): the record and its 'pending'
// row must both be visible, or neither, when a concurrent bootstrap snapshots
// what to preserve. The lock serializes this tab only; every mode's check,
// put and pending row are atomic across tabs because they share one readwrite
// transaction (bd med-ynmd, med-hw4s).
async function stampAndPut(recordType, record, { ifAbsent, ifMatchTs, update, rowsFor, skewMs, pending }) {
  let stamped = record;
  let rows = [];
  let wrote = true;
  // Sync: the verdict for the raw row in the slot. Returns the row to store, or
  // null to write nothing: `stamped` then names the stored winner, except for
  // an `update` fn refusal, where it stays null (the caller's "refused").
  const decide = (existing) => {
    if (update) {
      const body = update(existing);
      if (body && typeof body.then === 'function') throw new Error('records.update: fn must be synchronous');
      if (!body) {
        stamped = null;
        return null;
      }
      record = { ...body, recordId: record.recordId };
    }
    const stale = ifMatchTs !== undefined
      && (!existing || existing.deleted || existing.clientTs !== ifMatchTs);
    if ((ifAbsent && existing) || stale) {
      stamped = existing;
      return null;
    }
    // A derived rewrite (ifMatchTs) stamps exactly one above the version it
    // read (bd med-qsq3): no skew term, so it never jumps to a wall-clock-ish
    // stamp, and every device that rewrites the same version stamps the same.
    let clientTs;
    if (ifAbsent) clientTs = record.clientTs;
    else if (ifMatchTs !== undefined) clientTs = ifMatchTs + 1;
    else clientTs = nextClientTs(existing, record.clientTs, skewMs);
    stamped = { ...record, clientTs, recordType };
    const policy = existing && MERGE_POLICY[recordType];
    if (policy) {
      const merged = policy(existing, stamped);
      if (merged === existing) {
        stamped = existing;
        return null;
      }
      stamped = { ...merged, clientTs: stamped.clientTs, recordType };
    }
    // Derived writes (putIfAbsent, putIfUnchanged) are not local entries.
    if (!ifAbsent && ifMatchTs === undefined) fireLocalWrite(recordType, stamped);
    return stamped;
  };
  // Both derived modes queue discardable entries: a floored materialization
  // followed by two re-points is a derived row at clientTs 2 (bd med-qsq3).
  const derived = ifAbsent || ifMatchTs !== undefined;
  await withRecordsLock(async () => {
    // The other store: without an account it is the app's own log, below.
    const stores = ['records', pending ? 'pending' : 'device'];
    // Compare, put and pending row in ONE readwrite transaction (bd med-q6l3,
    // med-ynmd, med-hw4s): the module lock serializes this tab only, and
    // IndexedDB's readwrite transactions are what serialize tabs, so another
    // tab's write cannot land between the comparison and the put, and no
    // crash or other tab's replace can see the record without its pending row.
    // A put throwing in the callback aborts the tx; `thrown` keeps its error.
    let thrown;
    let db;
    const next = await withTx(stores, (tx) => new Promise((resolve, reject) => {
      db = tx.db;
      const store = tx.objectStore('records');
      const lay = (row, asDerived) => {
        store.put(row);
        if (pending) queuePending(tx.objectStore('pending'), row.recordId, row.recordType, asDerived);
        if (logGen?.result !== undefined) tx.objectStore('device').put(row.clientTs, logWaitKey(row.recordId));
      };
      // An error in a callback aborts the transaction; `thrown` keeps it.
      const guarded = (fn) => () => {
        try {
          fn();
        } catch (err) {
          thrown = err;
          abortFor(tx, err);
        }
      };
      // Read here, never remembered: another page may have begun the log since.
      // Asked for first, so it is answered when the row is.
      const logGen = pending ? null : tx.objectStore('device').get(LOG_GEN_KEY);
      const req = store.get(record.recordId);
      req.onsuccess = () => {
        let row;
        try {
          row = decide(req.result ?? null);
        } catch (err) {
          reject(err);
          return;
        }
        if (row) {
          guarded(() => {
            lay(row, derived);
            for (const extra of rowsFor ? rowsFor(row) : []) {
              const slot = store.get(extra.record.recordId);
              slot.onsuccess = guarded(() => {
                if (extra.ifAbsent && slot.result) return;
                const clientTs = extra.ifAbsent ? extra.record.clientTs : nextClientTs(slot.result, extra.record.clientTs, skewMs);
                const laid = { ...extra.record, clientTs, recordType: extra.recordType };
                lay(laid, extra.ifAbsent);
                rows.push(laid);
                if (!extra.ifAbsent) fireLocalWrite(laid.recordType, laid);
              });
            }
          })();
          if (thrown) return;
        }
        resolve(row);
      };
      req.onerror = () => reject(req.error);
    })).catch(async (err) => {
      if (!thrown && err instanceof TxError) {
        for (const r of [{ recordType, recordId: record.recordId }, ...rows]) await rereadOpenStore(db, r.recordType, r.recordId);
      }
      throw thrown || err;
    });
    wrote = Boolean(next);
    if (wrote) for (const r of [next, ...rows]) afterPut(r);
  });
  return { stamped, wrote, rows };
}

// Storage port handed to web/domain/'s createXDomain() factories: the generic
// list/listRange/put/del quartet, closed over ctx so domain code stays free of
// sync internals (crypto, seq prediction, IndexedDB). del writes a tombstone via
// writeRecord — same convergence semantics (LWW on clientTs) as every other
// write.
// `origin` is bound per port, not per call: the domain modules are pure and must
// stay ignorant of who is calling them. A port is therefore created once per
// writer (the UI's router, the voice/MCP router, the inbox applier), which is
// also why the background materialization sweep runs on the external port — it
// is a timer, not a user action, and its due doses must repaint Today.
// `deferFlush` makes put/del queue to 'pending' WITHOUT an inline oplog push —
// only bulk writers use it, each flushing once, chunked, via flushConfirmed: the
// inbox drain after each event, so a bulk .nxk import stops emitting one POST
// per record (med-0ol.2), and the Apple Health import after each run
// (health-import.js). Every other writer keeps the eager per-write push.
export function recordsPort(ctx, origin = ORIGIN_EXTERNAL, { deferFlush = false } = {}) {
  const flush = !deferFlush;
  return {
    list: (recordType) => listRecords(ctx, recordType),
    listRange: (recordType, fromId, toId) => listRecordsInRange(ctx, recordType, fromId, toId),
    // Tombstones included — only for readers that must respect a deliberate
    // delete (see listRawRecords).
    listRaw: (recordType) => listRawRecords(ctx, recordType),
    changesSince,
    // rowsFor: rows saved with it, all or none (see writeRecord).
    put: (recordType, record, rowsFor) => writeRecord(ctx, recordType, record, origin, { flush, rowsFor }),
    // Derived materialization (see writeRecord's `ifAbsent`): writes only into an
    // EMPTY raw slot and always resolves to the stored winner, so a read path can
    // never promote its placeholder over a tombstone or over a real row that
    // landed first. Callers decide what a losing verdict means for them — a
    // tombstoned slot is a deliberate delete, not something to re-fill.
    putIfAbsent: (recordType, record) => writeRecord(ctx, recordType, record, origin, { flush, ifAbsent: true }),
    // Derived rewrite (see writeRecord's `ifMatchTs`): lands only on the exact
    // live version `expected` the caller read.
    putIfUnchanged: (recordType, record, expected) => writeRecord(ctx, recordType, record, origin, { flush, ifMatchTs: expected.clientTs }),
    // Locked compare-and-merge (see writeRecord's `update`): resolves the
    // stamped committed row, or null when fn refused.
    update: (recordType, recordId, fn) => writeRecord(ctx, recordType, { recordId }, origin, { flush, update: fn }),
    del: (recordType, recordId) => writeRecord(ctx, recordType, { recordId, clientTs: Date.now(), deleted: true }, origin, { flush }),
    // { seq, pending, skewMs } for the relay PUT (bd med-wi09.14, med-zhrx,
    // reminders.js), caughtUp for the widget list.
    horizonBasis: async () => {
      await bootstrapIfNeeded(ctx);
      return readHorizonBasis();
    },
  };
}

// localRecordsPort is recordsPort for local-only mode (bd med-o7zq.2, the iOS
// "Only on this device" origin): the same IndexedDB store, memo, lock, clientTs
// ordering (no server clock, so no skew correction), putIfAbsent semantics and
// repaint notifications — but no account: no bootstrap, no 'pending' rows, no
// oplog flush, so nothing here ever touches the network.
export function localRecordsPort(origin = ORIGIN_EXTERNAL) {
  // Named modes, so `ifMatchTs` and `update` can never be passed in each other's slot.
  const write = async (recordType, record, { ifAbsent = false, ifMatchTs, update = null, rowsFor = null } = {}) => {
    const { stamped, wrote, rows } = await stampAndPut(recordType, record, { ifAbsent, ifMatchTs, update, rowsFor, skewMs: 0, pending: false });
    if (wrote) {
      notifyRecordsChanged(new Set([recordType, ...rows.map((r) => r.recordType)]), origin);
      if (localCommitHook) for (const r of [stamped, ...rows]) localCommitHook(r);
      if (logWaiting) logWaiting();
    }
    return stamped;
  };
  return {
    list: (recordType) => listLocalRecords(recordType),
    listRange: (recordType, fromId, toId) => listLocalRecordsInRange(recordType, fromId, toId),
    listRaw: (recordType) => listLocalRawRecords(recordType),
    changesSince,
    put: (recordType, record, rowsFor) => write(recordType, record, { rowsFor }),
    putIfAbsent: (recordType, record) => write(recordType, record, { ifAbsent: true }),
    putIfUnchanged: (recordType, record, expected) => write(recordType, record, { ifMatchTs: expected.clientTs }),
    update: (recordType, recordId, fn) => write(recordType, { recordId }, { update: fn }),
    del: (recordType, recordId) => write(recordType, { recordId, clientTs: Date.now(), deleted: true }),
  };
}

// Every record, tombstones included, with no bootstrap: readAllRawRecords for
// local-only mode, where there is no account to bootstrap (vault export,
// local-policy.js; bd med-o7zq.3).
export function readAllLocalRecords() {
  return readAllRecords();
}

// Local mode's start check (local-state.js, bd med-4kmt.2). One callback per
// page, called with every row a localRecordsPort write put, AFTER its commit
// (onLocalWrite above fires before it, and not for derived writes). It must be
// synchronous and must not throw.
let localCommitHook = null;
export function onLocalCommit(fn) {
  localCommitHook = fn;
}

// --- The app's own log, the store's half (bd med-4kmt.14.3; local-log.js) ---
// Keys in the 'device' store, local mode only:
//   'logGen'         which log belongs to this store. A new one before every
//                    begin and by every replace of the whole store, never
//                    removed. It does not say that the shell has that log.
//   'logKeep'        a restore from the loss screen, or over a store without a
//                    generation (true), or its first generation ('first',
//                    which is no sign of a restore, probeLocalRecords): the log there is may be the lost records' and
//                    is to be kept. Removed once the shell confirmed the new
//                    log. A store with it never counts as one that lost its
//                    data, also without a generation.
//   'logFilled'      a generation: its log holds every row that does not wait,
//                    but is not complete, as some row is refused. Removed
//                    before every begin and once the log is complete.
//   ['logWait', id]  row `id` is not known to be in the log. Written in the
//                    row's own transaction (stampAndPut) whenever the store
//                    has a generation, also in a page that sends nothing; its value is the
//                    row's stamp. An array: some ids are numbers (a medicine
//                    from a backup file), and 1 and '1' are two rows.
const LOG_GEN_KEY = 'logGen';
const LOG_KEEP_KEY = 'logKeep';
const LOG_FILLED_KEY = 'logFilled';
const logWaitKey = (id) => ['logWait', id];
const logWaitRange = () => IDBKeyRange.bound(['logWait'], ['logWait', []]); // an array sorts after every number and string

// `fn` is called after each local commit, to send what waits. It must be
// synchronous and must not throw. Whether a save waits does not depend on it.
let logWaiting = null;
export function onLogWaiting(fn) {
  logWaiting = fn;
}

export async function readLogGen() {
  const [gen, keep, filled] = await withStore('device', 'readonly', (store) => Promise.all([
    reqToPromise(store.get(LOG_GEN_KEY)), reqToPromise(store.get(LOG_KEEP_KEY)), reqToPromise(store.get(LOG_FILLED_KEY)),
  ]));
  return { gen: gen ?? null, keep: keep !== undefined, filled: gen !== undefined && filled === gen };
}

export function clearLogKeep() {
  return deleteDeviceValue(LOG_KEEP_KEY);
}

export function clearLogFilled() {
  return deleteDeviceValue(LOG_FILLED_KEY);
}

// The store's new generation, for the begin that follows. New at every begin:
// a second page that still fills the log before this one must not be able to
// go on in the new one and call it complete. Strict: a power cut that took it
// out of the store again would leave a log that belongs to no store.
export async function mintLogGen() {
  const gen = crypto.randomUUID();
  await withTx(['device'], (tx) => {
    const store = tx.objectStore('device');
    // The first one: the shell's log may be that of lost records. Here, since a
    // start after a stop before the begin finds a generation. Not `true`: this
    // store was not restored, and its loss is still to be told.
    const had = store.get(LOG_GEN_KEY);
    const keep = store.get(LOG_KEEP_KEY);
    keep.onsuccess = () => { if (had.result === undefined && keep.result === undefined) store.put('first', LOG_KEEP_KEY); };
    store.delete(LOG_FILLED_KEY);
    store.put(gen, LOG_GEN_KEY);
  }, { durability: 'strict' });
  return gen;
}

// Up to `limit` stored rows, tombstones included: those that wait (but for the
// ones in `except`, id → stamp, unless saved again since), or with `after` in the options every row past that id
// (undefined: from the first). null: the store carries another generation.
export function readRowsForLog(gen, { limit, except, ...walk }) {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['records', 'device'], 'readonly');
    const records = tx.objectStore('records');
    const device = tx.objectStore('device');
    let rows = null;
    const own = device.get(LOG_GEN_KEY);
    own.onsuccess = () => {
      if (own.result !== gen) return;
      rows = [];
      if ('after' in walk) {
        const all = records.getAll(walk.after === undefined ? undefined : IDBKeyRange.lowerBound(walk.after, true), limit);
        all.onsuccess = () => { rows = all.result; };
        return;
      }
      // Never the whole list: it can be as long as the store.
      const most = limit + except.size;
      const keys = device.getAllKeys(logWaitRange(), most);
      const stamps = device.getAll(logWaitRange(), most);
      stamps.onsuccess = () => {
        const ids = keys.result.map(([, id]) => id).filter((id, i) => except.get(id) !== stamps.result[i]);
        for (const id of ids.slice(0, limit)) {
          const row = records.get(id);
          row.onsuccess = () => { if (row.result) rows.push(row.result); };
        }
      };
    };
    tx.oncomplete = () => resolve(rows);
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
  }));
}

// The fill is through but for these ids. They wait from here on, so the next
// start sends them and not the whole store again.
export function markLogFilled(gen, ids) {
  return withTx(['records', 'device'], (tx) => {
    const device = tx.objectStore('device');
    const own = device.get(LOG_GEN_KEY);
    own.onsuccess = () => {
      if (own.result !== gen) return;
      device.put(gen, LOG_FILLED_KEY);
      for (const id of ids) {
        const row = tx.objectStore('records').get(id);
        row.onsuccess = () => { if (row.result) device.put(row.result.clientTs, logWaitKey(id)); };
      }
    };
  });
}

export function countLogWaiting() {
  return withStore('device', 'readonly', (store) => reqToPromise(store.count(logWaitRange())));
}

// These rows are in the log of `gen` now. Each stops waiting, unless it was
// saved again since: that left a newer stamp under the key. Nothing does when
// the store has moved on to another log.
export function confirmLogged(gen, rows) {
  return withTx(['device'], (tx) => {
    const store = tx.objectStore('device');
    const own = store.get(LOG_GEN_KEY);
    own.onsuccess = () => {
      if (own.result !== gen) return;
      for (const { recordId, clientTs } of rows) {
        const key = logWaitKey(recordId);
        const req = store.get(key);
        req.onsuccess = () => { if (req.result === clientTs) store.delete(key); };
      }
    };
  });
}

// The rebuild of a lost store from the app's log `gen` (bd med-4kmt.14.5): all
// of `rows` (one per id) or nothing, in one transaction. False, and nothing is
// written, over a store with a generation or the keep mark: it lost nothing, or
// was rebuilt or restored already, maybe by another page.
// A store without a generation began empty after the loss, so its row under an
// id of the log is a default or a setting changed since: the log's wins,
// whatever the stamps. A row the log does not know was entered since: it stays,
// and waits to be sent. Nothing is cleared, so a save of another page cannot
// get lost in between.
// From here on the store belongs to that log: no begin and no fill follows.
// note: false for an app nobody had entered anything in.
export function rebuildFromLog(gen, rows, { partial = false, behind = false, note = true } = {}) {
  return withRecordsLock(async () => {
    const byId = new Map(rows.map((r) => [r.recordId, r]));
    let done;
    let thrown;
    await withTx(['records', 'device', 'sync_meta'], (tx) => {
      done = false;
      const records = tx.objectStore('records');
      const device = tx.objectStore('device');
      const own = device.get(LOG_GEN_KEY);
      const keep = device.get(LOG_KEEP_KEY);
      const here = records.getAll();
      here.onsuccess = () => {
        if (own.result !== undefined || keep.result !== undefined) return;
        try {
          let changed = false;
          for (const r of here.result) {
            const kept = byId.get(r.recordId);
            if (!kept) device.put(r.clientTs, logWaitKey(r.recordId));
            else if (r.clientTs > FLOOR_MAX_CLIENT_TS && (!sameBody(r, kept) || !r.deleted !== !kept.deleted)) changed = true;
          }
          for (const r of rows) records.put(r);
          device.put(gen, LOG_GEN_KEY);
          if (note) device.put({ partial, ...(behind && { behind }), changed }, RECORDS_BACK_KEY);
          const meta = tx.objectStore('sync_meta');
          meta.put(true, RESTORED_KEY);
          meta.put(crypto.randomUUID(), IMPORT_GEN_KEY); // the store holds data, also without an entry (probeLocalRecords)
          done = true;
        } catch (err) { // a full phone can throw here
          thrown = err;
          abortFor(tx, err);
        }
      };
    }).catch((err) => { throw thrown || err; });
    if (done) {
      invalidateRecords();
      announce({ reset: true });
    }
    return done;
  });
}

// For Today's note after a rebuild, until the person closes it:
//   partial  the log was damaged
//   behind   the log can lack saves (local-log.js logIsBehind)
//   changed  a row the person saved over the empty store gave way to the log's
const RECORDS_BACK_KEY = 'recordsBack';
export const readRecordsBack = () => readDeviceValue(RECORDS_BACK_KEY);
export const clearRecordsBack = () => deleteDeviceValue(RECORDS_BACK_KEY);

// Set by the loss screen's restore and by a rebuild, in the transaction that
// wrote the records (rule S12): a store that carries it holds all of them,
// whatever the shell's state still says. Not a record, so never exported. A
// lost database takes it along.
const RESTORED_KEY = 'restoredAfterLoss';
export function clearRestoredMark() {
  return withStore('sync_meta', 'readwrite', (store) => { store.delete(RESTORED_KEY); });
}

// What the store holds, read-only, each stopping at the first hit: it runs at
// every start. It alone still reads once the store is gone (below).
//   any       a row at all
//   kept      the data this store once had was not wiped: a row of `types`,
//             tombstones included (an entry is never removed, only marked), or
//             rows next to a replace's importGen (its file may hold no entry).
//             Every start writes rows of its own, the ledger cut, so `any`
//             alone is also true over a store that lost everything.
//   content   a live row of `types`; not looked for when `live` is false
//   restored  the mark above, or 'logKeep' as true, which every replace over a
//             store without a generation leaves: that store is no loss either
// pageOpen: the app runs, so a closed connection is reported like any other
// read's, and the store is not reopened behind its back.
export function probeLocalRecords(types, { live = true, pageOpen = false } = {}) {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(['records', 'sync_meta', 'device'], 'readonly');
    const store = tx.objectStore('records');
    const found = { any: false, kept: false, content: false, restored: false };
    const mark = tx.objectStore('sync_meta').get(RESTORED_KEY);
    const keep = tx.objectStore('device').get(LOG_KEEP_KEY);
    keep.onsuccess = () => { found.restored = mark.result === true || keep.result === true; };
    const gen = tx.objectStore('sync_meta').get(IMPORT_GEN_KEY);
    const left = [...types];
    const nextType = () => {
      if (!left.length) return;
      const req = store.index('recordType').openCursor(left.shift());
      req.onsuccess = () => {
        const row = req.result;
        if (!row) { nextType(); return; }
        found.kept = true;
        if (!live) return;
        if (row.value.deleted) row.continue();
        else found.content = true;
      };
    };
    const first = store.openKeyCursor();
    first.onsuccess = () => {
      found.any = !!first.result;
      if (found.any) nextType();
    };
    tx.oncomplete = () => {
      if (found.any && gen.result !== undefined) found.kept = true;
      resolve(found);
    };
    tx.onerror = tx.onabort = (e) => reject(txFailed(tx, e));
  }), { probe: !pageOpen });
}

// The database went away under an open local-mode page (local-state.js, rule
// S10): deleted, or its connection closed by the browser. `fn` is asked
// synchronously, once; when it answers true, every read and write through this
// module is refused from that moment, for the rest of the page: a write would
// land in the new, empty store and hide the loss, a read would hand the phone
// an empty reminder list. Never set on an account page.
// A write can meet the closed handle (InvalidStateError in withDb) before the
// browser's close event arrives, and reopening would make that event an
// orphan's (localdb.js dropCache), so both report here.
let localGoneHook = null;
let localStoreGone = false;
let goneText = null; // what a refusal says instead, a save's too (saveFailure)
export class LocalStoreGoneError extends Error {
  constructor() {
    super(goneText ?? 'The app lost its connection to your records and is reloading. This was not saved.');
    this.name = 'LocalStoreGoneError';
  }
}
export function onLocalStoreGone(fn) {
  localGoneHook = fn;
  localStoreGone = false;
  goneText = null;
}
// The same refusal, asked for by local-state.js itself, or by an erase that did
// not finish, with its own message (local-policy.js eraseDevice).
export function refuseLocalStore(text = null) {
  localStoreGone = true;
  goneText = text;
}
function localStoreDropped(how) {
  if (localGoneHook && !localStoreGone) localStoreGone = localGoneHook(how) === true;
}
onCachedDbDropped(({ wiped } = {}) => { if (wiped) localStoreDropped(); });
onWriteRefused((full) => localStoreDropped({ refused: true, full }));

// --- NK (push notification key) provisioning (Task 6, docs/cloud-crypto.md
// "The push key (NK)") -------------------------------------------------

// True once this device holds a plaintext NK copy (SW-reachable IndexedDB) —
// i.e. "rich notifications" mode is on for this device.
export async function hasRichNotifications() {
  return (await readDeviceValue('nk')) !== null;
}

// Deletes only this device's plaintext NK copy — the vault record (and other
// devices' copies) are untouched, matching the spec's per-device toggle.
export async function disableRichNotifications() {
  await deleteDeviceValue('nk');
}

// Returns this device's NK, provisioning one if the account doesn't have one
// yet: check the local plaintext cache, then the synced vault record (another
// device may already have created it), and only generate+upload a new one if
// neither exists.
export async function getOrCreateNK(ctx) {
  const cached = await readDeviceValue('nk');
  if (cached) return cached;
  await pullOnOpen(ctx);
  const existing = await getRecord(NK_RECORD_ID);
  if (existing && existing.recordType === NK_RECORD_TYPE && !existing.deleted) {
    const nk = fromBase64(existing.nk);
    await writeDeviceValue('nk', nk);
    return nk;
  }
  const nk = crypto.getRandomValues(new Uint8Array(32));
  await writeRecord(ctx, NK_RECORD_TYPE, { recordId: NK_RECORD_ID, clientTs: Date.now(), nk: toBase64(nk), deleted: false });
  // A peer device may have created a *different* NK concurrently. writeRecord's
  // flush re-pulls the tail on a seq collision, so the vault record now holds
  // the LWW-converged NK — adopt that, not our just-generated one, or this
  // device would cache an orphan key and its push payloads would decrypt
  // nowhere but here. ponytail: exactly-equal clientTs across two devices
  // (strict-`>` LWW tie) leaves a residual divergence window; rare enough to
  // accept for the C0 toy path, where rich-notification decrypt failures
  // degrade gracefully to a generic notification.
  const converged = await getRecord(NK_RECORD_ID);
  const finalNk = converged && converged.recordType === NK_RECORD_TYPE && !converged.deleted ? fromBase64(converged.nk) : nk;
  await writeDeviceValue('nk', finalNk);
  return finalNk;
}

// Sync-status indicator (Task 3): derived entirely from local sync-engine
// state, no dedicated status API.
export async function getSyncStatus(ctx) {
  await bootstrapIfNeeded(ctx);
  const meta = await readMeta();
  const pendingCount = (await readPending()).length;
  return {
    lastSyncedAt: meta.lastSyncedAt,
    pendingCount,
    // A full-vault import still stranded on this device (its records are not
    // in 'pending'): the delete flow warns on it too (bd med-kraa).
    importPending: meta.forceSnapshotPending,
    // ...or one the server refused for good (the forced snapshot or its bump
    // got a permanent 4xx): those records exist only here and never upload.
    // Its own meta key, so a later maybeSnapshot error can't mask it; cleared
    // when any snapshot lands or a new import starts. The seq-less
    // snapshotError fallback catches a rejection from before the key existed.
    importRejected: meta.importRefused,
    restoreBlocked: meta.restoreBlocked, // ...and syncing pauses because of it
    importMerged: meta.importMerged,
    offline,
    authExpired,
    updateRequired,
    integrityErrors: meta.integrityErrors,
    incompleteAt: meta.integrityErrors > 0 ? meta.lastSnapshotSeq : null, // the saved state that could not be read
    storeFailed,
    snapshotError: meta.snapshotError || null,
    writeError: meta.writeError || null,
    clockSkewMs: meta.clockSkewMs || 0,
    // A change with a mailbox key that could not be read, until a saved state replaces it.
    inboxKeyUnread: meta.inboxKeyUnreadSeq > meta.lastSnapshotSeq,
    wedged: meta.syncWedged,
  };
}

export async function describeSyncStatus(ctx) {
  const status = await getSyncStatus(ctx);
  const parts = [];
  // auth-expired leads: an expired session is the actionable root cause, and
  // "Offline" for it is exactly the red herring this state exists to replace.
  parts.push(status.authExpired ? 'Session expired — re-authenticate' : status.offline ? 'Offline' : status.lastSyncedAt ? `Synced ${new Date(status.lastSyncedAt).toLocaleTimeString()}` : 'Not yet synced');
  if (status.pendingCount > 0) parts.push(`${status.pendingCount} pending`);
  if (status.storeFailed) parts.push('Couldn\'t save changes from your other devices — this device may be full, free up some space');
  // Not over a refused import: reopening loads nothing then (pullOnOpen).
  if (status.integrityErrors > 0 && !status.importRejected) parts.push('Some of your account\'s records couldn\'t be loaded on this device — close the app and open it again');
  // 413 is the quota; any other permanent 4xx is a refusal we can't name, so
  // say the honest general thing rather than guessing "full".
  if (status.writeError) {
    parts.push(status.writeError.status === 413 ? 'Vault is full — new entries are not syncing' : 'Server refused this device\'s writes');
  }
  if (status.importRejected && !status.wedged) parts.push('The backup you restored is only on this device — open Backup & import in the app');
  else if (status.snapshotError && !status.importRejected) parts.push('Vault too large to sync');
  // A reload is the fix under the writer gate; the reset hint would discard
  // the very writes the reload re-posts, so it is never shown alongside.
  if (status.updateRequired) parts.push('Update required — reload to keep syncing');
  else if (status.wedged) parts.push('Sync has stopped — open Backup & import in the app');
  // A skewed clock silently reorders edits across devices. Say so: the merge
  // guards below keep the common case correct, but the user should fix the clock.
  if (Math.abs(status.clockSkewMs) > CLOCK_SKEW_WARN_MS) {
    const minutes = Math.round(Math.abs(status.clockSkewMs) / 60000);
    parts.push(`This device's clock is ${minutes} min ${status.clockSkewMs > 0 ? 'fast' : 'slow'} — fix it to avoid losing edits`);
  }
  return parts.join(' · ');
}
