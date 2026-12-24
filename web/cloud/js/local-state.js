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
import { allowStores, blockStores, dropCachedDb, oneOpening } from './localdb.js';
import { diagLine } from './passkey-diag.js';
import { USER_CONTENT_TYPES, hasUserContent } from '../../domain/vault.js';

const OP = 'local.state';
const STATES = new Set(['none', 'has-data', 'lost']);
const LOCKED = 'locked';
// Ends the app's process and starts the app again (Android, bd med-4kmt.19). On
// a full phone the engine closes the database after a write it could not store,
// and opening it again in the same process deletes it; only a new process
// repairs it first. So where the shell lists the op, nothing here opens a store
// that was closed (bd med-4kmt.20). Elsewhere the page reloads.
const RESTART = 'app.restart';
// No answer for this long: one diag line, and saves fail with their message.
// Never a reason to go on: the process may be ending at that moment.
export const RESTART_MS = 2_000;
// local.state's `restarts`: automatic restarts in a row, 0 when the person
// opened the app. From here on the store is not opened. The shell counts "Try
// again" as one below it: one tap, one try.
const MAX_RESTARTS = 3;
// How long a start waits for the shell, op probe included. Past it the state is
// unknown and the app starts as if the op did not exist: a failed first read is
// then tried again in the same process. An emulator took 2.3 s (Zulip 111777).
export const STATE_ANSWER_MS = 5_000;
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
let bridge = null; // the bridge, whatever it lists
let known = null; // the last state the shell returned, null = unknown
let marked = false; // this page session's one has-data call was made (S3)
let erasing = false; // the page's own erase runs: its wipe is not a loss
let gone = null; // set when nothing may run on: () => reload into the start check
let emptyAtStart = false; // the app started without a state, over an empty store
let restarts = 0; // the shell's count, see MAX_RESTARTS
let noteOwed = false; // the shell keeps the message after a restart as not shown yet
let noteFull = false; // that restart was asked for with { full: true }
let check = null; // the start check under way, or the last one
let listed = null; // promise: does the shell list app.restart?
let canRestart = false; // its answer, once it is there
let restarting = null; // set by restart()
let savesFail = null; // from when a save the restart met is told to have failed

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
    if (!args) {
      restarts = Number(reply?.restarts) || 0;
      noteOwed = reply?.note === true;
      noteFull = reply?.full === true;
    }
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

// null = it cannot be read. A read that failed is tried once more. That does not
// rescue a half-cut table file: the first opening already makes the engine
// delete the database, and a second one, in this process or a new one, finds it
// empty (WebView 113 and 124, 30 of 30 each; Zulip 111585, 111599). At the
// start the second try is a new process where the shell has one (localdb.js
// oneOpening says why), and none at all if this process is such a try itself.
// A read that is only slow is no failure: it is never tried again. After 15 s
// "can't be opened" shows (`onSlow`), and the start goes on by itself when the
// answer comes, because a new try would begin at zero.
async function readStore({ live = false, atStart = false, onSlow } = {}) {
  const probe = () => probeLocalRecords(USER_CONTENT_TYPES, { live });
  let failed = false;
  const first = probe().catch(() => { failed = true; return null; });
  const store = await within(first, STORE_ANSWER_MS);
  if (!failed) {
    if (store || !onSlow) return store;
    onSlow();
    return first; // failed after all: the screen stays
  }
  if (atStart && canRestart) {
    if (restarts > 0) return null;
    await restart({ quiet: true }); // resolves only if the shell refused
  }
  dropCachedDb();
  return within(probe(), STORE_ANSWER_MS);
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
export async function checkLocalStore(native, win, onSlow) {
  const mine = check = {};
  page = win;
  shell = null;
  bridge = native;
  known = null;
  marked = false;
  erasing = false;
  gone = null;
  emptyAtStart = false;
  restarts = 0;
  noteOwed = false;
  noteFull = false;
  listed = null;
  canRestart = false;
  restarting = null;
  savesFail = null;
  oneOpening(false);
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
  // Before the first opening: whether a failed one may be tried again.
  if (reply) await within(askRestart(native), STATE_ANSWER_MS);
  if (restarts >= MAX_RESTARTS) return 'unreadable'; // before the store is opened
  const store = await readStore({
    live: state === 'none' || state === 'lost',
    atStart: true,
    onSlow: (state || canRestart) && onSlow ? () => { onSlow(held('unreadable')); } : null,
  });
  if (mine !== check) return new Promise(() => {}); // Try again asked anew meanwhile, and answers
  if ((state || canRestart) && !store) return held('unreadable'); // under `lost` too: a finished restore may be in it
  if (state === 'lost') {
    // S12: the loss screen's restore finished, only the state did not follow (a
    // full phone, a kill in between). The app runs, whether the shell stores it
    // now or not; the mark stays until it did. A replace always leaves rows.
    if (!store.restored || !store.any) return held('lost');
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
      return held('lost');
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
    return held('unreadable');
  }
  if (reply) watch(native);
  else {
    native.has(OP).then((listed) => { if (listed === true) watch(native); }).catch(() => {});
    asked.then((late) => learn(native, late.state));
  }
  return 'start';
}

// Not while the lock holds: has() keeps a refusal as "not listed" for the page.
function askRestart(native) {
  listed ??= native.has(RESTART).then((yes) => {
    canRestart = yes === true;
    if (canRestart) oneOpening(true);
    return canRestart;
  }, () => false);
  return listed;
}

// A held screen writes too (a restore after a loss): a store that closes under
// it, or refuses the write, ends in a restart as well, and the screen is shown
// again. "Can't be opened" writes nothing: there a close, often right after the
// failed read, only makes sure that nothing is opened, and Try again restarts.
// Without the op the write is tried on a reopened store, as before.
function held(verdict) {
  onLocalStoreGone(({ full } = {}) => {
    if (!canRestart) return false;
    if (verdict === 'unreadable') blockStores();
    else leave(() => restart({ full }));
    return true;
  });
  return verdict;
}

// Asks the shell for a new process. Resolves only when the page has to go on by
// itself: the shell does not have the op, or answered it with an error, which
// it does before it stops anything. No answer is a restart under way, however
// long it takes: the store opened meanwhile would be the one that gets lost. So
// the page stands still: a tap does nothing at first, and once the restart is
// late every save fails at once, with its message, so that none looks stored.
// `fresh`: the person's own Try again. `full`: the phone itself said that it has
// no room; the message after the restart repeats it. `quiet`: nothing was being
// saved, so no message, but one still owed stays. Only a tap may ask for
// `fresh`: it takes the count back, so by itself it could go on forever.
export function restart({ fresh = false, full = false, quiet = false } = {}) {
  const args = (fresh && { fresh }) || (full && { full }) || (quiet && { quiet }) || undefined;
  let late;
  savesFail = new Promise((resolve) => { late = resolve; });
  restarting = (async () => {
    // Once the answer is there, no wait: the guard is up in the very step in
    // which the store went away.
    if (!canRestart && await within(listed ?? Promise.resolve(false), STATE_ANSWER_MS) !== true) return;
    if (erasing) return;
    const { body } = page.document;
    body.inert = true;
    blockStores(); // before the call: page code can still run for a moment after the shell accepted
    const slow = setTimeout(() => {
      body.inert = false;
      late();
      diagLine(`local-state: ${RESTART} has no answer yet`);
    }, RESTART_MS);
    try {
      await bridge.call(RESTART, args);
      await new Promise(() => {});
    } catch {
      clearTimeout(slow);
      allowStores();
      oneOpening(false);
      body.inert = false;
      diagLine(`local-state: ${RESTART} refused, the page goes on`); // not its message: the log can be sent to us
    }
  })();
  restarting.then(late);
  return restarting;
}

// For whoever would open the store next: pending while a restart is under way.
export const restartOver = () => restarting;

// The message after a restart (local-policy.js showReloadNoteOnce): owed until
// it was shown, so the shell keeps it, not this page.
export const restartNoteOwed = () => noteOwed;
export const restartNoteFull = () => noteOwed && noteFull;
// Whether the shell, not the person, opened the app this time.
export const wasRestarted = () => restarts > 0;
export function restartNoteShown() {
  if (!noteOwed) return;
  noteOwed = false;
  shell.call(OP, { noted: true }).catch(() => {}); // not stored: said once more at the next start
}

function watch(native) {
  shell = native;
  askRestart(native);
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
// Where the shell can restart the app, it does that instead, and nothing is
// counted: that would open the store again. `refused`: it is still open, but
// did not take a write for lack of room, and the engine is about to close it.
function storeGone({ refused = false, full = false } = {}) {
  if (erasing || (refused && !canRestart)) return false;
  leave(async () => {
    await restart({ full });
    if (erasing) return;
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
        // UnknownError also stands for a read without an error object (TxError, localdb.js).
        const byStore = e?.name === 'UnknownError' || e?.name === 'AbortError';
        if (read && shell && !gone && byStore) await new Promise((done) => { setTimeout(done, CLOSE_AFTER_ERROR_MS); });
        if (!read) await savesFail; // the message after the restart says it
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
  oneOpening(false);
  const undo = () => {
    erasing = false;
    oneOpening(canRestart);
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
