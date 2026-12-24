// Single shared per-device IndexedDB handle for the cloud shell. unlock.js
// (LDK warm-unlock cache) and sync.js (local record mirror) both open this
// same database — centralizing name/version here means adding a sync.js
// object store can never collide with unlock.js opening an older version.
const DB_NAME = 'medtracker-cloud';
// v3: 'recordType' index on records. Without it every records.list(type) was a
// full-store getAll() + JS filter, structured-cloning every record of every
// domain (sync.js listRecords).
// v4: 'feedback_outbox' store (med-dni.3) — durable age-ciphertext submit queue,
// keyed by client_id. Independent of the sync oplog stores.
const DB_VERSION = 4;

// Shared store/index creation, used by both openDb (fresh handle) and cachedDb
// (shared handle). Keep this the single source of truth for the schema.
function applyUpgrade(req) {
  const db = req.result;
  if (!db.objectStoreNames.contains('device')) db.createObjectStore('device');
  if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'recordId' });
  if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending', { keyPath: 'recordId' });
  if (!db.objectStoreNames.contains('sync_meta')) db.createObjectStore('sync_meta');
  if (!db.objectStoreNames.contains('feedback_outbox')) db.createObjectStore('feedback_outbox', { keyPath: 'client_id' });
  // Existing v2 rows already carry recordType (putRecord always writes it),
  // so createIndex backfills the index from them — no data migration.
  const records = req.transaction.objectStore('records');
  if (!records.indexNames.contains('recordType')) records.createIndex('recordType', 'recordType');
}

// While the shell is about to end the app (local-state.js restart), no database
// of the origin may be opened, listed or deleted (each opens the engine's
// files) and none may be written to, whoever asks: on a
// full phone that is what deletes the records (bd med-4kmt.20). On the browser's
// own objects, because Dexie's MedTrackerDB (web/static/js/db.js) is in the same
// file of the engine. Every caller gets a throw, as from blocked storage.
// Not IDBDatabase.transaction: Dexie binds it when it opens.
const OPENERS = ['open', 'databases', 'deleteDatabase'];
const WRITES = ['put', 'add', 'delete', 'clear'];
let blocked = null; // the browser's own of WRITES
export function blockStores() {
  if (blocked) return;
  const refuse = () => { throw new DOMException('The app is restarting', 'InvalidStateError'); };
  for (const name of OPENERS) indexedDB[name] = refuse;
  const store = IDBObjectStore.prototype;
  blocked = WRITES.map((name) => store[name]);
  for (const name of WRITES) store[name] = refuse;
}
export function allowStores() {
  if (!blocked) return;
  for (const name of OPENERS) delete indexedDB[name]; // the browser's own are on the prototype
  WRITES.forEach((name, i) => { IDBObjectStore.prototype[name] = blocked[i]; });
  blocked = null;
}

// Where the shell can restart the app (local-state.js), a page asks for the
// records' database once, whoever asks: the engine's close can come right after
// a second request, and that opening is then still carried out after it, which
// can lose the records on a full phone (bd med-4kmt.20 W15).
let onlyOne = false;
let asked = false;
export function oneOpening(on) {
  onlyOne = on;
  if (!on) asked = false;
}
function requestOpen() {
  if (onlyOne && asked) throw new DOMException('The database was opened already', 'InvalidStateError');
  asked = true;
  return indexedDB.open(DB_NAME, DB_VERSION);
}

export function openDb() {
  return new Promise((resolve, reject) => {
    const req = requestOpen();
    req.onupgradeneeded = () => applyUpgrade(req);
    req.onsuccess = () => {
      // Auto-close on versionchange so a live handle never blocks
      // account-delete's deleteDatabase() (or a future version upgrade).
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

// --- Cached connection (sync.js only) -------------------------------------
// sync.js opens/closes this DB many times per section-open. openDb stays
// fresh-handle-per-call for push/feedback/mcp-responder/unlock; sync.js reuses
// one shared connection via cachedDb() to skip the open/close churn. Two
// concurrent connections at the same DB_VERSION are safe; the only hazard is a
// version upgrade, handled by onversionchange dropping the cache.
let dbPromise = null;
const dropListeners = new Set();

// `owner` is the cachedDb() promise the handle firing this belongs to. A drop
// that lands while an open is in flight leaves that open resolving an ORPHAN
// handle — never cached, but still wired to onversionchange/onclose. Without
// this guard the orphan's eventual close would clear the NEWER cached promise
// and spuriously fire the drop listeners (blowing sync.js's records memo and
// resetting `bootstrapped`). Explicit dropCachedDb() passes no owner and always
// drops. Mirrors the p.catch identity guard on the reject side.
// `wiped` (bd med-7jgk): the store's contents may be gone — a deleteDatabase
// (versionchange with newVersion null) or a forced close (the browser fires
// onclose only for abnormal closes, e.g. site data cleared). A version upgrade,
// our own close() or a withDb reopen keeps the data.
function dropCache(owner, wiped = false) {
  if (owner && dbPromise !== owner) return;
  dbPromise = null;
  for (const cb of dropListeners) {
    try { cb({ wiped }); } catch { /* one bad listener can't break the rest */ }
  }
}

// Register a callback fired whenever the cached connection is dropped
// (versionchange, onclose, or explicit dropCachedDb) with { wiped } (see
// dropCache). Returns an unsubscribe.
export function onCachedDbDropped(cb) {
  dropListeners.add(cb);
  return () => dropListeners.delete(cb);
}

// Shared connection accessor: opens one if none is cached, otherwise reuses.
export function cachedDb() {
  if (dbPromise) return dbPromise;
  const p = new Promise((resolve, reject) => {
    // indexedDB.open can throw SYNCHRONOUSLY (storage denied / SecurityError,
    // document unloading) — that path never reaches onerror. The executor turns
    // the throw into a rejection; the p.catch below is what keeps it from being
    // cached forever.
    const req = requestOpen();
    req.onupgradeneeded = () => applyUpgrade(req);
    req.onsuccess = () => {
      const db = req.result;
      // An orphaned handle still closes on versionchange (so it can never block
      // deleteDatabase), it just no longer touches the cache — see dropCache.
      db.onversionchange = (e) => { db.close(); dropCache(p, e.newVersion === null); };
      db.onclose = () => dropCache(p, true);
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  dbPromise = p;
  // ANY failure (async onerror or a synchronous throw above) uncaches, so the
  // next caller retries the open instead of inheriting a permanently rejected
  // promise — withDb (sync.js) awaits cachedDb() outside its try, so a cached
  // rejection would wedge every DB access for the page's lifetime. The identity
  // guard keeps a late rejection from clearing a NEWER promise after a
  // drop+reopen interleave.
  p.catch(() => { if (dbPromise === p) dbPromise = null; });
  return p;
}

// What a failed transaction rejects with. tx.error is null in tx.onerror (it is
// set after that event) and may be null in onabort, when the browser closed the
// connection (bd med-9h3o), so never reject with it directly. `cause` is the
// browser's own error, the failed request's if the transaction has none.
export class TxError extends Error {
  constructor(tx, event) {
    const cause = tx.error || event?.target?.error || null;
    super(cause?.message || 'The connection to the app\'s storage was closed.', { cause });
    this.name = tx.error?.name || 'UnknownError';
  }
}

// What a failed transaction rejects with, for every onerror and onabort of ours.
// A write that failed for lack of room, or with no error object at all, comes
// right before the engine closes the store, and what it left behind must not be
// written over: `onWriteRefused` hears of it at once (sync.js, bd med-4kmt.20),
// and whether it was for lack of room.
// abortFor: a transaction the caller ends itself, because a request threw, has
// no error object either.
let writeRefused = null;
export function onWriteRefused(fn) { writeRefused = fn; }
const isFull = (err) => err?.name === 'QuotaExceededError';
const ownAborts = new WeakMap();
export function abortFor(tx, err) {
  ownAborts.set(tx, err);
  tx.abort();
}
export function txFailed(tx, event) {
  const err = new TxError(tx, event);
  const why = err.cause ?? ownAborts.get(tx);
  if (tx.mode === 'readwrite' && (!why || isFull(why))) writeRefused?.(isFull(why));
  return err;
}

// Force the next cachedDb() to reopen (sync.js's InvalidStateError reopen guard).
export function dropCachedDb() {
  dropCache();
}
