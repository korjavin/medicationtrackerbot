// What the app's own log (local-log.js) is good for after a loss (bd
// med-4kmt.14.5): read here, written into the store by sync.js rebuildFromLog,
// put together in local-policy.js rebuildLost. Only the page the start check
// holds as lost calls it. Contract: bd med-4kmt.14.1 and .14.2.
//
// Nothing here changes the log. A shell that cannot do what is asked says
// "unsupported", and then nothing happens.
import { readLogGen, probeLocalRecords } from './sync.js';
import { STORE_ANSWER_MS, reloadAfterUnlock } from './local-state.js';
import { diagLine } from './passkey-diag.js';

// The answer, or a rejection: the shell's, or 'no answer'.
export function answered(native, op, ...args) {
  let timer;
  return Promise.race([
    native.call(op, ...args),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer')), STORE_ANSWER_MS); }),
  ]).finally(() => clearTimeout(timer));
}

// Whether the shell has the log op `op`. Asked anew: native.has() takes one failed
// shell.ops for "no ops" as long as the page lives, and an erase or a Start new
// that believed it would leave, or delete, the log of the records. Rejects when
// it is not known.
async function lists(native, op) {
  try {
    const ops = await answered(native, 'shell.ops');
    return Array.isArray(ops) && ops.includes(op);
  } catch (e) {
    if (/^unsupported/.test(e?.message)) return false; // a shell older than the op list
    throw e;
  }
}

// What can be brought back over the lost store:
//   none      no log, or one that never got complete, or not a lost store
//   ready     everything
//   damaged   a part, and entries can be old: only after the person was told
//   tooLarge  this version cannot read that much; the log stays
//   failed    not known
//   locked    behind the app lock; the page reloads itself after the unlock
//   done      another page brought the records back meanwhile: reload
export async function lostLog({ win }) {
  const native = win.LocalNotifications?.__native;
  try {
    if (!native || !(await lists(native, 'log.read'))) return 'none';
    const info = await answered(native, 'log.info');
    // Damaged, it can be complete without a readable generation.
    if (info?.complete === false || (info?.gen === null && info.damaged === false)) return 'none';
    if (info?.complete !== true || typeof info.damaged !== 'boolean' || !(info.max > 0)) return 'failed';
    const { gen, keep } = await readLogGen();
    // Not without the mark: the reload would end here again.
    if (gen || keep) return (await probeLocalRecords([])).restored ? 'done' : 'none';
    if (!(info.chars <= info.max)) return 'tooLarge';
    return info.damaged ? 'damaged' : 'ready';
  } catch (e) {
    return refused(e, native, win);
  }
}

function refused(e, native, win) {
  if (e?.message === 'locked') {
    reloadAfterUnlock(native, win);
    return 'locked';
  }
  console.error('[local] the log cannot be read', e?.name);
  return e?.message === 'too large' ? 'tooLarge' : 'failed';
}

// { gen, rows }, or why not (as above).
export async function readLostLog({ win, damaged }) {
  const native = win.LocalNotifications.__native;
  try {
    const reply = await (damaged ? answered(native, 'log.read', { damaged: true }) : answered(native, 'log.read'));
    const { rows } = reply;
    // Of a damaged log that has lost its own: any will do, the next start begins a new log.
    const gen = reply.gen || (damaged ? crypto.randomUUID() : null);
    if (typeof gen !== 'string' || !Array.isArray(rows)) return 'failed';
    const picked = rowsFromLog(rows, { damaged });
    return picked.length ? { gen, rows: picked } : 'failed';
  } catch (e) {
    return refused(e, native, win);
  }
}

// One row per id. The log keeps one entry per type AND id, the store knows the
// id alone: the highest stamp wins, whatever its type. The same stamp under two
// types: a delete wins, else the lower type text, so that every run agrees.
// A body that is no row throws; of a damaged log it is left out.
export function rowsFromLog(bodies, { damaged = false } = {}) {
  const byId = new Map(); // a Map tells 1 from '1', as the store does
  let tied = false;
  for (const body of bodies) {
    let row = null;
    try { row = JSON.parse(body); } catch { /* below */ }
    const id = typeof row?.recordId;
    if (!['string', 'number'].includes(id) || typeof row.recordType !== 'string' || !Number.isFinite(row.clientTs)) {
      if (damaged) continue;
      throw new Error('a body in the log is no row');
    }
    const had = byId.get(row.recordId);
    if (had && had.clientTs === row.clientTs) {
      tied = true;
      if (!had.deleted !== !row.deleted ? had.deleted : had.recordType <= row.recordType) continue;
    } else if (had && had.clientTs > row.clientTs) continue;
    byId.set(row.recordId, row);
  }
  if (tied) diagLine('app log: one id under two types with the same stamp');
  return [...byId.values()];
}

// Start new keeps the log: it holds the only good records, and a later version
// may bring them back. Only one that never got complete goes. Resolves to the
// argument of local.reset; rejects when it is not known whether the shell has a
// log. A log it cannot describe is kept.
export async function resetArgs(native) {
  if (!(await lists(native, 'log.info'))) return [];
  const info = await answered(native, 'log.info').catch(() => null);
  const nothing = info && info.damaged === false && (info.gen === null || info.complete === false);
  return nothing ? [] : [{ keepLog: true }];
}

// An erase, before the store is cleared: left over an emptied store, the log
// would count as a loss and bring the erased records back.
export async function eraseLog(native) {
  if (await lists(native, 'log.erase')) await answered(native, 'log.erase');
}
