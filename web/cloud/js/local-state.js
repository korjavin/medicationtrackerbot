// Local mode's lost-database check (bd med-4kmt.2). In local mode the phone
// holds the only copy of the records, and a WebView that finds its database
// damaged deletes it and opens an empty one: to the page that looks like a new
// install. The one witness outside the database is the shell, which keeps one
// of none / has-data / lost for this origin (bridge op local.state, bd
// med-4kmt.5: no args → { state }, { set } → { state }, stored before it
// answers). The page decides every change; the shell also resets it to none on
// its own wipes (local.reset, local.erase).
//
// Where the shell has no such op (the web, iOS, an older shell), or does not
// answer it at the start, nothing here blocks the app.
import { probeLocalRecords, onLocalCommit, onLocalStoreGone } from './sync.js';
import { dropCachedDb } from './localdb.js';
import { USER_CONTENT_TYPES, hasUserContent } from '../../domain/vault.js';

const OP = 'local.state';
const STATES = new Set(['none', 'has-data', 'lost']);
// How long a start waits for the shell, op probe included. Past it the state is
// unknown and the app starts as if the op did not exist.
export const STATE_ANSWER_MS = 3_000;
// How long a start waits for the store, both tries together. Only with a state
// from the shell; past it the store counts as one that cannot be opened.
export const STORE_ANSWER_MS = 15_000;
// A store that keeps closing under the page: after this many reloads for it
// within the window, the next start says it cannot be opened instead of
// running into the same again. sessionStorage: a fresh app open starts at zero.
const RELOADS_KEY = 'wg-store-gone-reloads';
export const MAX_RELOADS = 3;
export const RELOADS_WINDOW_MS = 60_000;

// module-state: one page = one origin = one shell; checkLocalStore resets it.
let shell = null; // the bridge, once it listed the op
let known = null; // the last state the shell returned, null = unknown
let marked = false; // this page session's one has-data call was made (S3)
let erasing = false; // the page's own erase runs: its wipe is not a loss
let gone = null; // set when the database went away: () => reload into the start check

// A promise's value, or null once `ms` passed or it rejected.
function within(promise, ms) {
  let timer;
  return Promise.race([
    promise.catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function ask(native, args) {
  const reply = args ? await native.call(OP, args) : await native.call(OP);
  return STATES.has(reply?.state) ? reply.state : null;
}

// Resolves whether the shell confirmed it.
async function setState(state) {
  const stored = await within(ask(shell, { set: state }), STATE_ANSWER_MS);
  known = stored;
  return stored === state;
}

// Opening fails once on a half-cut table file and works the second time, so
// one failure is tried again. null = it cannot be read.
function readStore(types) {
  const twice = async () => {
    try {
      return await probeLocalRecords(types);
    } catch {
      dropCachedDb();
      return probeLocalRecords(types);
    }
  };
  return within(twice(), STORE_ANSWER_MS);
}

function recentReloads(win) {
  try {
    const at = JSON.parse(win.sessionStorage.getItem(RELOADS_KEY)) || [];
    return at.filter((t) => Math.abs(Date.now() - t) < RELOADS_WINDOW_MS);
  } catch {
    return []; // storage blocked
  }
}

function writeReloads(win, at) {
  try { win.sessionStorage.setItem(RELOADS_KEY, JSON.stringify(at)); } catch { /* storage blocked */ }
}

// The start check, before anything may write to the store. Never throws.
//   'start'       run the app
//   'lost'        the database held data and is gone: nothing may run
//   'unreadable'  the store cannot be opened, the records may still be there:
//                 nothing may run, nothing is deleted, the state stays
export async function checkLocalStore(native, win) {
  shell = null;
  known = null;
  marked = false;
  erasing = false;
  gone = null;
  onLocalCommit(null);
  onLocalStoreGone(null);
  if (typeof native?.has !== 'function') return 'start';
  const state = await within((async () => {
    if ((await native.has(OP)) !== true) return null;
    shell = native;
    onLocalCommit(noteWrite);
    return ask(native);
  })(), STATE_ANSWER_MS);
  known = state;
  if (state === 'lost') return 'lost';
  if (state) {
    const store = await readStore(state === 'none' ? USER_CONTENT_TYPES : []);
    if (!store) return 'unreadable';
    if (state === 'has-data' && !store.any) {
      // Held even if the shell cannot store it: the store stays empty, so the
      // next start finds the same and tries again.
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
  }
  if (!shell) return 'start';
  if (recentReloads(win).length >= MAX_RELOADS) {
    writeReloads(win, []); // its Try again is a real try
    return 'unreadable';
  }
  onLocalStoreGone(() => storeGone(win));
  return 'start';
}

// The database went away under the open page. Returns, synchronously, whether
// sync.js must refuse everything from here on: always, but for the page's own
// erase. Then the rows of the reopened store are counted, because the browser
// also closes a connection that lost nothing: only an empty store under
// has-data is a loss, and it is stored before the reload. Every case reloads
// into the start check.
function storeGone(win) {
  if (erasing) return false;
  gone = async () => {
    const store = await readStore([]);
    if (erasing) return;
    if (store && !store.any && await within(ask(shell), STATE_ANSWER_MS) === 'has-data' && !erasing) await setState('lost');
    // An erase begun meanwhile ends in its own reload, after local.reset.
    if (erasing) return;
    writeReloads(win, [...recentReloads(win), Date.now()]);
    win.location.reload();
  };
  gone();
  return true;
}

// sync.js calls this after each committed local write. The first one with user
// content says has-data, once per page session. A state the start check could
// not read is read first: only the person's choice takes it out of lost.
function noteWrite(record) {
  if (marked || erasing || gone || known === 'has-data' || !hasUserContent([record])) return;
  marked = true;
  (async () => {
    const state = known ?? await within(ask(shell), STATE_ANSWER_MS);
    if (state === 'none' && !erasing && !gone) await setState('has-data');
  })();
}

// After every replace of the whole store: the state is what the store holds
// now. Resolves false when that is not known or the shell did not confirm it.
// A replace always leaves rows, so an empty store is one that went away since.
export async function recomputeState() {
  if (!shell) return true;
  const store = await readStore(USER_CONTENT_TYPES);
  return !!store?.any && setState(store.content ? 'has-data' : 'none');
}

// An erase says none BEFORE it clears the store: killed in between, the next
// start must not call a deliberate erase a loss. Killed before the clear, the
// next start sees the records and says has-data again. It also marks the wipe
// as the page's own, so nothing reloads before the shell's reset. The returned
// function takes that back when the clear failed.
export async function beginErase() {
  erasing = true;
  if (shell) await setState('none');
  return () => {
    erasing = false;
    marked = false;
    if (gone) gone(); // the store went away before the erase: its reload is still due
  };
}
