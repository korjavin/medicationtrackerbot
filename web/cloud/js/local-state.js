// Local mode's lost-database check (bd med-4kmt.2). In local mode the phone
// holds the only copy of the records, and a WebView that finds its database
// damaged deletes it and opens an empty one: to the page that looks like a new
// install. The one witness outside the database is the shell, which keeps one
// of none / has-data / lost for this origin (bridge op local.state, bd
// med-4kmt.5, iOS med-4kmt.6: no args → { state }, { set } → { state }, stored
// before it answers). The page decides every change; the shell also resets it to none on
// its own wipes (local.reset, local.erase).
//
// Where the shell has no such op (the web, an older shell), or does not
// answer it at the start, nothing here blocks the app. "locked" is neither:
// while the app lock holds, both shells refuse every op with it, before they
// look at the op (MainActivity.kt onBridge, Shell.swift), and a page that
// reloads itself then loads behind the lock (rule S11).
//
// Every answer to the start's question, and what follows. "In time" is within
// STATE_ANSWER_MS; later the app already runs. "Held" = nothing of it runs.
//
//   answer    in time                             late
//   none      starts; content → has-data          runs on (the next start sets it)
//   has-data  empty → sets lost, held;            empty at the start → refuses,
//             else starts                         sets lost, reloads → held;
//                                                 else runs on
//   lost      held; a finished restore's          refuses, reloads → held
//             mark (S12) → starts
//   locked    held, reloads after the unlock      refuses, reloads after the unlock
//   error     starts, state unknown               runs on
//   nothing   -                                   runs on
//
// "Empty" = not `kept` (probeLocalRecords): the rows a start writes by itself
// do not count, so a loss an app ran over for a while is still found.
// With any of the three states, a store that cannot be opened is held as that.
// An unknown state is asked for again at the first content write (noteWrite).
// One loss no state tells of is found later, by the app's log (foundLostLog).
import { probeLocalRecords, clearRestoredMark, onLocalCommit, onLocalStoreGone, onLogWaiting, refuseLocalStore } from './sync.js';
import { dropCachedDb } from './localdb.js';
import { USER_CONTENT_TYPES, hasUserContent } from '../../domain/vault.js';

const OP = 'local.state';
const STATES = new Set(['none', 'has-data', 'lost']);
const LOCKED = 'locked';
// How long a start waits for the shell, op probe included. Past it the state is
// unknown and the app starts as if the op did not exist.
export const STATE_ANSWER_MS = 3_000;
// How long a start waits for the store, both tries together. Only with a state
// from the shell; past it the store counts as one that cannot be opened.
export const STORE_ANSWER_MS = 15_000;
// Behind the lock: how often the wait asks without the page becoming visible.
const LOCK_RETRY_MS = 5_000;
// A store that keeps closing under the page: after this many reloads for it
// within the window, the next start says it cannot be opened instead of
// running into the same again. sessionStorage: a fresh app open starts at zero.
const RELOADS_KEY = 'wg-store-gone-reloads';
export const MAX_RELOADS = 3;
export const RELOADS_WINDOW_MS = 60_000;
// Set before a reload for a store that was not found empty: the next start that
// runs says that the app had to reload (local-policy.js showReloadNoteOnce).
export const RELOAD_NOTE_KEY = 'wg-store-gone-note';

// module-state: one page = one origin = one shell; checkLocalStore resets it.
let page = null; // the window
let shell = null; // the bridge, once it listed the op
let known = null; // the last state the shell returned, null = unknown
let marked = false; // this page session's one has-data call was made (S3)
let erasing = false; // the page's own erase runs: its wipe is not a loss
let gone = null; // set when nothing may run on: () => reload into the start check
let emptyAtStart = false; // the app started without a state, over an empty store

// A promise's value, or null once `ms` passed or it rejected.
export function within(promise, ms) {
  let timer;
  return Promise.race([
    promise.catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const isLocked = (e) => String(e?.message ?? e) === LOCKED;

// The state the shell answers, LOCKED, or null when it refused or said
// something else. Never rejects.
async function ask(native, args) {
  try {
    const reply = args ? await native.call(OP, args) : await native.call(OP);
    return STATES.has(reply?.state) ? reply.state : null;
  } catch (e) {
    return isLocked(e) ? LOCKED : null;
  }
}

// Resolves to what the shell answered: `state` when it is stored.
async function setState(state) {
  const stored = await within(ask(shell, { set: state }), STATE_ANSWER_MS);
  known = STATES.has(stored) ? stored : null;
  return stored;
}

// Opening fails once on a half-cut table file and works the second time, so
// one failure is tried again. null = it cannot be read.
function readStore({ live = false } = {}) {
  const probe = () => probeLocalRecords(USER_CONTENT_TYPES, { live });
  const twice = async () => {
    try {
      return await probe();
    } catch {
      dropCachedDb();
      return probe();
    }
  };
  return within(twice(), STORE_ANSWER_MS);
}

function recentReloads() {
  try {
    const at = JSON.parse(page.sessionStorage.getItem(RELOADS_KEY)) || [];
    return at.filter((t) => Math.abs(Date.now() - t) < RELOADS_WINDOW_MS);
  } catch {
    return []; // storage blocked
  }
}

function writeReloads(at) {
  try { page.sessionStorage.setItem(RELOADS_KEY, JSON.stringify(at)); } catch { /* storage blocked */ }
}

// The start check, before anything may write to the store. Never throws.
//   'start'       run the app
//   'lost'        the database held data and is gone: nothing may run
//   'unreadable'  the store cannot be opened, the records may still be there:
//                 nothing may run, nothing is deleted, the state stays
//   'locked'      the app lock holds: nothing may run; the page reloads itself
//                 after the unlock
//   'leaving'     the store went away during the check: nothing may run; the
//                 page reloads itself
export async function checkLocalStore(native, win) {
  page = win;
  shell = null;
  known = null;
  marked = false;
  erasing = false;
  gone = null;
  emptyAtStart = false;
  onLocalCommit(null);
  onLogWaiting(null);
  onLocalStoreGone(null);
  if (typeof native?.has !== 'function') return 'start';
  // After a reload of our own a slow shell gets more time, so that a late
  // answer (learn) does not end in the same reload again.
  const asked = ask(native).then((state) => ({ state }));
  const reply = await within(asked, recentReloads().length ? STORE_ANSWER_MS : STATE_ANSWER_MS);
  const state = reply?.state;
  if (state === LOCKED) {
    reloadAfterUnlock(native, win);
    return 'locked';
  }
  // Asked only now: has() takes a "locked" refusal for an empty op list, and
  // keeps that for the life of the page.
  if (state) shell = native;
  else if (reply && await within(native.has(OP), STATE_ANSWER_MS) !== true) return 'start';
  known = state ?? null;
  const store = await readStore({ live: state === 'none' || state === 'lost' });
  if (state && !store) return 'unreadable'; // under `lost` too: a finished restore may be in it
  if (state === 'lost') {
    // S12: the loss screen's restore finished, only the state did not follow (a
    // full phone, a kill in between). The app runs, whether the shell stores it
    // now or not; the mark stays until it did. A replace always leaves rows.
    if (!store.restored || !store.any) return 'lost';
    const now = store.content ? 'has-data' : 'none';
    watch(native); // from here on the start waits with a store it has read
    if (await setState(now) === now) clearRestoredMark().catch(() => {});
    known = now;
  } else if (state) {
    // Before any state is set: next to a later `lost` it would be a lie.
    if (store.restored) {
      watch(native);
      await within(clearRestoredMark(), STATE_ANSWER_MS);
    }
    if (state === 'has-data' && !store.kept) {
      // Held even if the shell cannot store it: nothing is added to the store,
      // so the next start finds the same and tries again.
      await setState('lost');
      known = 'lost';
      return 'lost';
    }
    // Also the first start after the update that brought the state. Not awaited:
    // a start does not wait for it, and a failed one is made up for at the next.
    if (store.content && state === 'none') {
      marked = true;
      setState('has-data');
    }
  } else {
    emptyAtStart = store?.kept === false;
  }
  if (gone) return 'leaving';
  if (recentReloads().length >= MAX_RELOADS) {
    writeReloads([]); // its Try again is a real try
    return 'unreadable';
  }
  if (reply) watch(native);
  else {
    native.has(OP).then((listed) => { if (listed === true) watch(native); }).catch(() => {});
    asked.then((late) => learn(native, late.state));
  }
  return 'start';
}

function watch(native) {
  shell = native;
  onLocalCommit(noteWrite);
  onLocalStoreGone(storeGone);
}

// A reload, not a start in this page: every has() answer in it is wrong by now.
// It comes once, at the first answer that is not "locked", asked when the page
// becomes visible (the unlock puts it back into the window) and every 5 s.
// Not asked with local.state: answering `lost` makes the shell arm its
// reminders again. No answer has a time limit: a slow one still ends the wait.
export function reloadAfterUnlock(native, win) {
  let done = false;
  const tryNow = async () => {
    const open = await native.call('shell.ops').then(() => true, (e) => !isLocked(e));
    if (!open || done) return;
    done = true;
    clearInterval(timer);
    win.document?.removeEventListener('visibilitychange', onVisible);
    win.location.reload();
  };
  const onVisible = () => { if (win.document.visibilityState === 'visible') tryNow(); };
  const timer = setInterval(tryNow, LOCK_RETRY_MS);
  win.document?.addEventListener('visibilitychange', onVisible);
}

// Nothing in this page runs on: `before`, then the reload into the start check.
function leave(before) {
  gone = async () => {
    await before();
    // An erase begun meanwhile ends in its own reload, after local.reset.
    if (erasing) return;
    writeReloads([...recentReloads(), Date.now()]);
    page.location.reload();
  };
  gone();
}

// The database went away under the open page. Returns, synchronously, whether
// sync.js must refuse everything from here on: always, but for the page's own
// erase. Then the rows of the reopened store are counted, because the browser
// also closes a connection that lost nothing: only an empty store under
// has-data is a loss, and it is stored before the reload. Every case reloads
// into the start check, which also finds what a locked shell did not store.
function storeGone() {
  if (erasing) return false;
  leave(async () => {
    const store = await readStore();
    if (erasing) return;
    if (!store || store.kept) {
      try { page.sessionStorage.setItem(RELOAD_NOTE_KEY, '1'); } catch { /* storage blocked */ }
      return;
    }
    if (await within(ask(shell), STATE_ANSWER_MS) === 'has-data' && !erasing) await setState('lost');
  });
  return true;
}

// The state, answered after the start check had let the app go without it: the
// table's last column. The app stops and reloads into the held page.
function learn(native, state) {
  if (known || erasing || gone) return;
  if (state === LOCKED) {
    gone = () => {}; // the wait below reloads
    refuseLocalStore();
    reloadAfterUnlock(native, page);
    return;
  }
  const lost = state === 'lost' || (state === 'has-data' && emptyAtStart);
  if (!lost) return;
  shell = native;
  refuseLocalStore();
  leave(async () => { if (state !== 'lost') await setState('lost'); });
}

// sync.js calls this after each committed local write. The first one with user
// content says has-data, once per page session. A state the start check could
// not read is read first: only the person's choice takes it out of lost.
function noteWrite(record) {
  if (marked || erasing || gone || known === 'has-data' || !hasUserContent([record])) return;
  marked = true;
  (async () => {
    const state = known ?? await within(ask(shell), STATE_ANSWER_MS);
    if (state === LOCKED) marked = false; // the app runs behind its lock: asked again at the next write
    else if (state === 'none' && !erasing && !gone && known !== 'lost') {
      emptyAtStart = false; // from here a has-data is this page's own
      await setState('has-data');
    } else learn(shell, state);
  })();
}

// Whether the app's own log may be written (local-log.js): not while the page
// erases, and not once the store went away.
export const mayLog = () => !erasing && !gone;

// local-log.js found the complete log of another store beside this one, which
// has no generation: it lost its data and the shell's state did not say so. The
// app stops and reloads into the held page, but only once `lost` is stored:
// else the reload would end here again. Without that it runs on over the empty
// store, the log untouched, and the next start tries again; what is saved
// meanwhile stays (rebuildFromLog). Resolves true when it reloads.
export async function foundLostLog() {
  if (!shell || !mayLog()) return false;
  const wasMarked = marked;
  marked = true; // no has-data of this page may follow the lost
  if (await setState('lost') !== 'lost' || !mayLog()) {
    marked = wasMarked;
    return false;
  }
  refuseLocalStore();
  leave(async () => {});
  return true;
}

// After every replace of the whole store, and after an erase that did not
// happen: the state is what the store holds now. Resolves false when that is
// not known or the shell did not confirm it. A replace always leaves rows, so
// an empty store is one that went away since. The app is open, so a failed read
// is not tried on a reopened store: that one takes the next write.
export async function recomputeState() {
  emptyAtStart = false; // from here a has-data is this page's own
  if (!shell) return true;
  const store = await within(probeLocalRecords(USER_CONTENT_TYPES, { pageOpen: true }), STORE_ANSWER_MS);
  if (!store?.kept || erasing || gone) return false;
  const state = store.content ? 'has-data' : 'none';
  return await setState(state) === state;
}

// How long a failed read waits for the connection's `close`, which comes 7 to
// 12 ms after it when the read found damage (bd med-4kmt.1, WebView 124).
const CLOSE_AFTER_ERROR_MS = 1_000;

// The API router, with one difference: once the store is gone, a GET does not
// answer any more. core/api.js turns a failed one into null, which the sections
// paint as "no entries" until the reload is there.
export function holdReads(call) {
  return new Proxy(call, {
    async apply(target, self, args) {
      const read = (args[1] ?? 'GET') === 'GET';
      let answer;
      try {
        answer = await Reflect.apply(target, self, args);
      } catch (e) {
        // null: a failed read in withTx/withStore, whose tx.error is not set yet.
        const byStore = !e || e.name === 'UnknownError' || e.name === 'AbortError';
        if (read && shell && !gone && byStore) await new Promise((done) => { setTimeout(done, CLOSE_AFTER_ERROR_MS); });
        if (!read || !gone) throw e;
      }
      return read && gone ? new Promise(() => {}) : answer;
    },
  });
}

// An erase says none BEFORE it clears the store: killed in between, the next
// start must not call a deliberate erase a loss. Killed before the clear, the
// next start sees the records and says has-data again. It also marks the wipe
// as the page's own, so nothing reloads before the shell's reset. The returned
// function takes that back, the state included, when the clear failed or the
// person kept everything. Throws, and nothing may be
// cleared, unless the shell confirmed none (a full phone cannot store it, a
// locked one refuses): has-data over the cleared store would be a loss, and
// local.reset would fail the same way.
export async function beginErase() {
  erasing = true;
  const undo = () => {
    erasing = false;
    marked = false;
    if (gone) gone(); // the store went away before the erase: its reload is still due
    else recomputeState(); // not awaited: a delete still waiting for another tab holds the read up
  };
  // The second question: none was stored already, and only the write failed.
  if (shell && await setState('none') !== 'none' && await within(ask(shell), STATE_ANSWER_MS) !== 'none') {
    undo();
    throw new Error('nothing was erased, because the phone did not confirm it.'); // settings.js wraps it
  }
  return undo;
}
