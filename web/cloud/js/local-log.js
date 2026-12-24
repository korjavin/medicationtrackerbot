// The app's own log of the records (bd med-4kmt.14.3), outside the WebView,
// which can delete its database. Every local save goes into the log after its
// commit; the shell only appends. Contract: bd med-4kmt.14.1.
//
// The page's half lives in the store itself (sync.js, "The app's own log"):
// a generation that says which log belongs to this store, and one waiting key
// per saved record, written in the save's own transaction.
//
// The generation decides everything, once per page:
//   store none, log complete      this store lost its data: the log may be the
//                                 only good copy, so never begin, never append;
//                                 the page reloads into the loss screen, which
//                                 rebuilds from it (local-rebuild.js)
//   store none, any other log     mint one, commit it, begin, fill: from a log
//                                 that never got complete nothing is rebuilt
//   both the same, log complete   send what waits
//   both the same, not complete   a fill was cut short: begin and fill again;
//                                 or, marked in the store, it is through but
//                                 for refused rows: send what waits
//   different, log complete, no   begin and fill; the old log is kept: the engine
//   restore mark                  opened another database, and that log can be the
//                                 only copy of what the last one held (rule RA)
//   any other, or no log          begin and fill
//   older than a restore, by the  begin and fill, whatever the generations say
//   mark in local storage
//   log damaged, else             begin and fill; the old one is kept, or set
//                                 aside until then if it is this store's own
//   any, log unread               nothing is begun or appended in this page
// Every begin has a new generation, committed before it. A restore made after a
// loss, or over a store without a generation, marks the store, and so does its
// first generation: the begin keeps the old log and those set aside. A marked
// store is never the first line, also without a generation.
//
// A call with one row may be as large as the log's `max`, one with several
// `maxAppend`. A row over `max` keeps waiting and the log stays not complete:
// it must not pass for a whole copy.
//
// Nothing here is awaited by a save or by the start, and a failure shows
// nothing: one line in the diagnostic log.
import {
  onLogWaiting, readLogGen, mintLogGen, clearLogKeep, markLogFilled, clearLogFilled, readRowsForLog, countLogWaiting, confirmLogged,
} from './sync.js';
import { mayLog, foundLostLog, within, STATE_ANSWER_MS } from './local-state.js';
import { diagLine } from './passkey-diag.js';
import { VAULT_MANAGED_TYPES } from '../../domain/vault.js';

const OP = 'log.append';
// Past it a call counts as failed; sent again it is harmless (the log keeps the
// highest stamp per id).
export const LOG_ANSWER_MS = 15_000;
// The sender's log.info: at a start the shell may check and rewrite the whole
// log first (5 s for 50,000 entries on WebView 113). Only the sends wait for
// it; the reminders have their own limit (lossChecked).
export const LOG_INFO_ANSWER_MS = 60_000;
// Rows per read: a save waits for the read it meets, so it stays small.
const READ_ROWS = 500;
// What an entry costs beside its body, id and type.
const ENTRY_CHARS = 64;
// Refused for what is in the call: smaller calls may pass.
const REFUSED = new Set(['too large', 'invalid rows']);
// Only these reach the diagnostic log as they are.
const KINDS = new Set([...REFUSED, 'locked', 'no answer', 'odd answer', 'wrong generation', 'write failed', 'read failed', 'damaged', 'invalid gen', 'unsupported: old']);
// Nothing more is sent in this page: the shell also answers "read failed" and
// "write failed" for a log that is damaged in the middle, and leaves it as it is.
const FINAL = new Set(['wrong generation', 'unsupported: old', 'read failed', 'write failed', 'damaged']);

// The log's ids are text and the store's are text or numbers: as JSON, 1 and '1'
// stay two entries. The row's own id is in the body. `clean`: the next start
// removes what the entry held before, as for a deleted one (rule B14); an older
// shell ignores it.
const CLEAN_TYPES = new Set(['note']); // the diary (web/domain/notes.js)
const entryOf = (row) => ({
  id: JSON.stringify(row.recordId), type: row.recordType, ts: row.clientTs, del: row.deleted === true,
  ...(CLEAN_TYPES.has(row.recordType) && { clean: true }), body: JSON.stringify(row),
});
const costOf = (e) => e.body.length + e.id.length + e.type.length + ENTRY_CHARS;
const STOPPED = Symbol('stopped'); // the page is erasing or leaving: no failure

// "The log is older than a restore" (rule B12): over a lost store it must not
// pass for the records. In local storage, since the database is what gets lost;
// where that takes nothing the restore goes on without it (limit L12). Set
// before a replace, with the generation of the store it was set over; taken back
// by a begin that went through, or by a start that finds that same generation:
// every replace writes a new one, so nothing was replaced (rule B12b: a page
// stopped by the full phone cannot take it back itself). Set over a store
// without one it says so, and only a begin takes it back.
const OLD_KEY = 'wg-log-older-than-restore';
const oldOver = (win) => {
  try { return win.localStorage.getItem(OLD_KEY); } catch { return null; }
};
export const logIsOld = (win) => oldOver(win) !== null;
export function markLogOld(win, gen) {
  try { win.localStorage.setItem(OLD_KEY, gen ?? 'no generation'); } catch { /* L12 */ }
}
export function clearLogOld(win) {
  try { win.localStorage.removeItem(OLD_KEY); } catch { /* it took none */ }
}

// "Saves can be missing from the log": it did not take a row the store has, a
// new one was begun and is not complete yet, or the app restarted itself before
// the loss, as on a full phone, where the log lies too. A rebuild then says so
// (limit L16: not which save). Goes once the log has every row. In local
// storage; where that takes nothing, no word of it.
const BEHIND_KEY = 'wg-log-behind';
export const logIsBehind = (win) => {
  try { return win.localStorage.getItem(BEHIND_KEY) !== null; } catch { return false; }
};
export function markLogBehind(win) {
  try { win.localStorage.setItem(BEHIND_KEY, '1'); } catch { /* L16 */ }
}
function clearLogBehind(win) {
  try { win.localStorage.removeItem(BEHIND_KEY); } catch { /* it took none */ }
}

// Nothing is rebuilt from a log that never got complete, so it may go, whatever
// the store holds (rule P12): the lost records' and our own, cut short before
// the keep mark was removed. Nor from one without an entry.
const mayGo = (info) => info.gen === null || info.complete === false || (info.entries === 0 && info.damaged === false);

// The log for `next`, the generation the store already has; `own` and `keep`
// are the store's from before it.
async function begin(call, info, { win, own, keep, next }) {
  // Damaged: our own may go once the new one is complete ("aside"), and so may
  // a good one that is ours in spite of the mark above. Any other may be the
  // lost records', also one that says "not complete" because its first line
  // can't be read. That shows by its generation, not by ours being there: a
  // begin killed after the mint leaves one.
  // With the keep mark always "keep", also over a log not worth it: that keeps
  // the ones set aside too.
  const ours = own !== null && own === info.gen;
  let old = 'drop';
  if (keep) old = 'keep';
  else if (info.damaged) old = ours ? 'aside' : 'keep';
  else if (!mayGo(info) && ours) old = 'aside';
  else if (!mayGo(info) && !logIsOld(win)) old = 'keep'; // another store's, and no restore replaced that one
  // Before the call: a begin that fails or is never answered leaves the old log,
  // and what is saved from here on is not in it. Goes once the new one is complete.
  markLogBehind(win);
  await call('log.begin', { gen: next, old });
  clearLogOld(win);
  if (keep) await clearLogKeep(); // only now that the old log is safe
}

// One page of the app at a time from log.info to the answer to log.begin: a
// begin that comes late would put its empty log over the one another page began
// and filled since. The lock goes with its page. One that stands still in there
// holds the others up: after `ms` they give up, and their next save asks again.
const alone = (win, ms, fn) => {
  const locks = win.navigator?.locks;
  return locks ? locks.request('wg-app-log-begin', { signal: AbortSignal.timeout(ms) }, fn) : fn();
};

// Right after a replace of the whole store, in the page that did it: a begin
// left to the next start may never go through, and the log would stay the one
// from before. The next start fills it. Rejects when it did not work.
export async function beginLogAfterReplace(native, win) {
  const call = async (op, args) => {
    const reply = await within(native.call(op, args).then((value) => ({ value })), op === 'log.info' ? STATE_ANSWER_MS : LOG_ANSWER_MS);
    if (!reply) throw new Error('no answer');
    return reply.value;
  };
  await alone(win, STATE_ANSWER_MS, async () => {
    const info = await call('log.info');
    if (typeof info?.damaged !== 'boolean') throw new Error('odd answer');
    const { gen: own, keep } = await readLogGen();
    await begin(call, info, { win, own, keep, next: await mintLogGen() });
  });
}

// Resolves once it is known whether the store is a lost one whose records the
// log still has, at the latest LOG_ANSWER_MS after the start. Before that no
// reminders are set: a lost store has none, and setting none would stop those
// that still ring.
let checked = Promise.resolve();
let check = () => {};
export const lossChecked = () => checked;
// The log told of a loss, and the page may run on over it (a full phone cannot
// store that): until this store has reminders of its own to set, an empty list
// is not set, since the old ones are all the person has left.
let lostHere = false;
export function maySetReminders(items) {
  if (items.length) lostHere = false;
  return mayLog() && !lostHere;
}

// Once per page, after the start check let the app go and before anything
// writes. Neither the store nor the shell is waited for.
export function startLog({ win }) {
  check(); // a real page starts once; in the tests nobody waits on for the last one
  lostHere = false;
  const native = win.LocalNotifications?.__native;
  if (typeof native?.has !== 'function') return;

  checked = new Promise((resolve) => {
    check = resolve;
    setTimeout(resolve, LOG_ANSWER_MS);
  });
  let gen = null; // the log's and the store's, once they agreed
  let max = 0; // characters, of a call with one row
  let maxAppend = 0; // of one with several
  let complete = false;
  let marked = false; // the store says: filled but for what waits
  let filling = false;
  let filled; // the last id the fill sent
  let over = false; // nothing more is sent in this page
  let locked = false;
  let running = false;
  let again = false;
  const refused = new Map(); // id → stamp of rows the shell does not take, in this page
  const said = new Set();

  // Once per kind; `size` does not make another one.
  const say = async (kind, size = '') => {
    if (said.has(kind)) return;
    said.add(kind);
    const waiting = await countLogWaiting().catch(() => '?');
    diagLine(`app log: ${kind}${size}, ${waiting} waiting`);
  };

  const call = async (op, args) => {
    if (!mayLog()) throw STOPPED;
    let timer;
    try {
      return await Promise.race([
        native.call(op, args),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer')), op === 'log.info' ? LOG_INFO_ANSWER_MS : LOG_ANSWER_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const listed = async () => {
    try {
      const ops = await call('shell.ops');
      return Array.isArray(ops) && ops.includes(OP);
    } catch (e) {
      if (/^unsupported/.test(e?.message)) return false; // a shell older than the op list
      throw e;
    }
  };

  let first = true;
  // Resolves true when sends may follow.
  const handshake = async () => {
    const at = await readLogGen();
    if (at.gen || at.keep) check(); // no loss, whatever the log says
    // Rule B12b. Not when asked again after the lock: a restore may be running.
    if (first && at.gen && oldOver(win) === at.gen) clearLogOld(win);
    first = false;
    // The keep mark without the other one: stopped between a replace over a lost
    // store and its mark (rule B12a), or the begin already went through (below).
    const healed = at.keep && !logIsOld(win);
    if (healed) markLogOld(win);
    // has() says "no" for a refusal too: the app lock can close at that moment.
    // Asked anew, that is a failure like any other, and the round comes again.
    if (await native.has(OP) !== true && !(await listed())) {
      over = true;
      return false;
    }
    return alone(win, LOG_INFO_ANSWER_MS, () => agree(healed));
  };
  const agree = async (healed) => {
    let info;
    try {
      info = await call('log.info');
      const known = info && (info.gen === null || typeof info.gen === 'string') && info.maxAppend > 0;
      if (!known) throw new Error('odd answer');
    } catch (e) {
      // A log nobody could look at is not touched in this page ("read failed"
      // is one with records in it). Behind the lock it is asked for again.
      over = e !== STOPPED && e?.message !== 'locked';
      throw e;
    }
    let { gen: own, keep, filled: through } = await readLogGen();
    const { damaged } = info;
    if (damaged !== false) say('damaged');
    if (typeof damaged !== 'boolean') { // it does not say
      over = true;
      return false;
    }
    if (!own && !keep && !mayGo(info)) {
      over = true;
      say('store without a generation');
      lostHere = true;
      await foundLostLog();
      return false;
    }
    ({ max, maxAppend } = info);
    const ours = !!own && own === info.gen;
    if (healed && ours) clearLogOld(win); // the store's own begin made this log
    if (keep && ours && !damaged) { // and kept the old ones: left by a power cut
      await clearLogKeep();
      keep = false;
    }
    const same = ours && !damaged && !logIsOld(win);
    complete = same && info.complete === true;
    marked = same && through;
    if (!complete && !marked) {
      if (!mayLog()) throw STOPPED;
      const next = await mintLogGen(); // from here on every save waits, so the fill misses none
      check(); // no loss
      await begin(call, info, { win, own, keep: keep || own === null, next }); // as the mint wrote it
      filling = true;
      filled = undefined;
      gen = next;
    } else {
      gen = own;
    }
    return true;
  };

  const append = async (rows, entries, waiting) => {
    let reply;
    try {
      if (rows.length === 1 && entries[0].body.length > max) { // not even sent
        refused.set(rows[0].recordId, rows[0].clientTs);
        markLogBehind(win);
        // The one line that names a record type (rule P13a): no record should
        // get this large, so it is a bug to find. The type is one of the app's
        // fixed list, never text from the store; never an id or content.
        const { type, body } = entries[0];
        say(`one record too large (${VAULT_MANAGED_TYPES.has(type) ? type : 'unlisted type'}`, `, ${body.length} characters)`);
        return;
      }
      reply = await call(OP, { gen, rows: entries });
    } catch (e) {
      if (e !== STOPPED) markLogBehind(win);
      if (!REFUSED.has(e?.message)) throw e;
      if (rows.length > 1) { // one row must not hold up the others
        const half = rows.length >> 1;
        await append(rows.slice(0, half), entries.slice(0, half), waiting);
        await append(rows.slice(half), entries.slice(half), waiting);
        return;
      }
      refused.set(rows[0].recordId, rows[0].clientTs);
      say(e.message);
      return;
    }
    if (reply?.done !== rows.length) throw new Error('odd answer');
    for (const { recordId } of rows) refused.delete(recordId); // saved again, and taken now
    if (waiting) await confirmLogged(gen, rows);
  };

  const send = async (rows, waiting) => {
    const entries = rows.map(entryOf);
    for (let from = 0; from < rows.length;) {
      let to = from;
      let size = 0;
      do size += costOf(entries[to++]); while (to < rows.length && size + costOf(entries[to]) <= maxAppend);
      await append(rows.slice(from, to), entries.slice(from, to), waiting);
      from = to;
    }
  };

  const round = async () => {
    if (gen === null && !(await handshake().finally(check))) return;
    for (;;) {
      const waiting = !filling;
      const rows = await readRowsForLog(gen, waiting ? { except: refused, limit: READ_ROWS } : { after: filled, limit: READ_ROWS });
      if (!rows) { // the store was replaced: the next start begins its log
        over = true;
        return;
      }
      if (rows.length) {
        await send(rows, waiting);
        if (!waiting) filled = rows.at(-1).recordId;
      } else if (waiting) break;
      else filling = false;
    }
    if (!complete && refused.size === 0) {
      await call('log.complete', { gen });
      complete = true;
    }
    if (complete && refused.size === 0) clearLogBehind(win);
    if (complete && marked) await clearLogFilled();
    else if (!complete && !marked) await markLogFilled(gen, refused.keys());
    marked = !complete;
  };

  // One at a time; asked meanwhile, it goes round once more, after a failure too.
  async function pump() {
    again = true;
    if (running) return;
    running = true;
    while (again && !over) {
      again = false;
      try {
        await round();
      } catch (e) {
        if (e === STOPPED) {
          if (mayLog()) continue; // an erase failed meanwhile, and its sendWaiting came while we still ran
          break;
        }
        const kind = KINDS.has(e?.message) ? e.message : 'failed';
        if (FINAL.has(kind)) over = true;
        if (kind === 'locked') locked = true;
        say(kind);
      }
    }
    running = false;
  }

  win.document?.addEventListener('visibilitychange', () => {
    if (!locked || win.document.visibilityState !== 'visible') return;
    locked = false;
    pump();
  });
  sendWaiting = pump;
  onLogWaiting(pump);
  pump();
}

// Sends what waits. For an erase that failed: a save made while it ran was held
// back (mayLog), and until it is sent the log is complete without it (rule E4).
export let sendWaiting = () => {};
