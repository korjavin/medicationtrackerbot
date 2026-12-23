// A throwaway write at each page load on Android (bd med-4kmt.13).
//
// A forced stop can cut the last record in the IndexedDB log in half. Chromium
// before FIXED_IN goes on writing behind that half record, and the start after
// that finds the damage and deletes every database of the origin. WRITE_MB
// written here fill the engine's 4 MB write buffer: it then stores what it
// holds in a new file and drops the old log, half record included.
//
// It never touches a database of the app. Fixed name and keys: a load killed
// halfway leaves at most one of these, and the next load overwrites and deletes
// it. A stop before the write is done is not covered, and one in the middle of
// it can itself leave a half record: the next load that gets through heals it.
const FIXED_IN = '160.0.8195.60';
const WRITE_MB = 5;

export const SCRATCH_DB = 'wg-scratch';

// A shortened version (Chrome/160.0.0.0) compares as older than FIXED_IN, so
// all of 160 counts as affected then: once too often, never once too few.
export function needsScratchWrite(ua) {
  const version = /Android/.test(ua) && /Chrome\/(\d[\d.]*)/.exec(ua)?.[1];
  if (!version) return false;
  const have = version.split('.').map(Number);
  const fixed = FIXED_IN.split('.').map(Number);
  const i = fixed.findIndex((n, k) => (have[k] || 0) !== n);
  return i >= 0 && (have[i] || 0) < fixed[i];
}

function deleteScratch() {
  return new Promise((res, rej) => {
    const q = indexedDB.deleteDatabase(SCRATCH_DB);
    q.onsuccess = () => res();
    q.onerror = () => rej(q.error);
  });
}

// Never rejects, and nothing waits for it. The sizes, keys and transactions are
// the ones measured on WebView 113 and 124; keep them.
export async function scratchWrite(ua) {
  if (!needsScratchWrite(ua)) return;
  let db;
  try {
    db = await new Promise((res, rej) => {
      const q = indexedDB.open(SCRATCH_DB, 1);
      q.onupgradeneeded = () => q.result.createObjectStore('s');
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    const part = 'x'.repeat(60000); // over 64 KB Chromium puts it into a blob file, past the log
    for (let i = 0; i < WRITE_MB; i++) {
      await new Promise((res, rej) => {
        const tx = db.transaction('s', 'readwrite');
        for (let k = 0; k < 18; k++) tx.objectStore('s').put(part, i * 18 + k);
        tx.oncomplete = res;
        tx.onabort = () => rej(tx.error);
      });
    }
    db.close();
    await deleteScratch();
  } catch (e) {
    try {
      db?.close();
      await deleteScratch();
    } catch { /* the next load deletes it */ }
    // The error's name only: its text is the engine's.
    import('./passkey-diag.js').then((m) => m.diagLine(`scratch write failed: ${e?.name || 'unknown'}`)).catch(() => {});
  }
}
