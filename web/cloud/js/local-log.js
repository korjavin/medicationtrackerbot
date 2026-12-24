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
//   different, or no log          begin and fill (a restore from a file)
//   log damaged, else             begin and fill; the old one is kept, or set
//                                 aside until then if it is this store's own
//   any, log unread               nothing is begun or appended in this page
// Every begin has a new generation, committed before it. A restore made after a
// loss, or over a store without a generation, marks the store: its begin keeps
// the old log aside, and it is never the first line, also without a generation.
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
import { mayLog, foundLostLog } from './local-state.js';
import { diagLine } from './passkey-diag.js';
import { VAULT_MANAGED_TYPES } from '../../domain/vault.js';

const OP = 'log.append';
// Past it a call counts as failed; sent again it is harmless (the log keeps the
// highest stamp per id).
export const LOG_ANSWER_MS = 15_000;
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
// stay two entries. The row's own id is in the body.
const entryOf = (row) => ({ id: JSON.stringify(row.recordId), type: row.recordType, ts: row.clientTs, del: row.deleted === true, body: JSON.stringify(row) });
const costOf = (e) => e.body.length + e.id.length + e.type.length + ENTRY_CHARS;
const STOPPED = Symbol('stopped'); // the page is erasing or leaving: no failure

// Once per page, after the start check let the app go and before anything
// writes. Neither the store nor the shell is waited for.
export function startLog({ win }) {
  const native = win.LocalNotifications?.__native;
  if (typeof native?.has !== 'function') return;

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
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer')), LOG_ANSWER_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // Resolves true when sends may follow.
  const handshake = async () => {
    if (await native.has(OP) !== true) {
      over = true;
      return false;
    }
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
    const { gen: own, keep, filled: through } = await readLogGen();
    const { damaged } = info;
    if (damaged !== false) say('damaged');
    if (typeof damaged !== 'boolean') { // it does not say
      over = true;
      return false;
    }
    // Nothing is rebuilt from a log that never got complete, so it may go,
    // whatever the store holds (rule P12): the lost records' and our own, cut
    // short before the keep mark was removed.
    const mayGo = info.gen === null || info.complete === false;
    if (!own && !keep && !mayGo) {
      over = true;
      say('store without a generation');
      await foundLostLog();
      return false;
    }
    ({ max, maxAppend } = info);
    const same = !!own && own === info.gen && !damaged;
    complete = same && info.complete === true;
    marked = same && through;
    if (!complete && !marked) {
      if (!mayLog()) throw STOPPED;
      const next = await mintLogGen(); // from here on every save waits, so the fill misses none
      // Damaged: our own may go once the new one is complete ("aside"). Any other
      // may be the lost records', also one that says "not complete" because its
      // first line can't be read. That shows by its generation, not by ours being
      // there: a begin killed after the mint above leaves one.
      let old = 'drop';
      if (damaged) old = own && own === info.gen && !keep ? 'aside' : 'keep';
      else if (keep && !mayGo) old = 'keep';
      await call('log.begin', { gen: next, old });
      if (keep) await clearLogKeep(); // only now that the old log is safe
      filling = true;
      filled = undefined;
      gen = next;
    } else {
      gen = own;
      // Our log is begun, so the old one is safe: left by a power cut.
      if (keep) await clearLogKeep();
    }
    return true;
  };

  const append = async (rows, entries, waiting) => {
    let reply;
    try {
      if (rows.length === 1 && entries[0].body.length > max) { // not even sent
        refused.set(rows[0].recordId, rows[0].clientTs);
        // The one line that names a record type (rule P13a): no record should
        // get this large, so it is a bug to find. The type is one of the app's
        // fixed list, never text from the store; never an id or content.
        const { type, body } = entries[0];
        say(`one record too large (${VAULT_MANAGED_TYPES.has(type) ? type : 'unlisted type'}`, `, ${body.length} characters)`);
        return;
      }
      reply = await call(OP, { gen, rows: entries });
    } catch (e) {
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
    if (gen === null && !(await handshake())) return;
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
        if (e === STOPPED) break;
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
  onLogWaiting(pump);
  pump();
}
