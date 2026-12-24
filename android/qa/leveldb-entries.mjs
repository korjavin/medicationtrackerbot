// The last entries of a LevelDB log of Chromium's IndexedDB, in order, with store and key; also what stands behind a bad place.
// node entries.mjs <log file> [how many before]   |   --demo
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { decide, parseLog, crc32c, mask } from './leveldb-log.mjs';
const BLOCK = 32768;
const varint = (b, p) => { let v = 0, s = 0, x; do { if (p.at >= b.length) throw new Error('too short'); x = b[p.at++]; v += (x & 127) * 2 ** s; s += 7; } while (x & 128); return v; };
const int = (b, p, n) => { let v = 0; for (let i = 0; i < n; i++) v += b[p.at++] * 2 ** (8 * i); return v; };
const u16 = (b, p, n) => { let s = ''; for (let i = 0; i < n; i++) { s += String.fromCharCode(b.readUInt16BE(p.at)); p.at += 2; } return s; };
const idbKey = (b, p) => { const t = b[p.at++]; if (t === 1) return `"${u16(b, p, varint(b, p))}"`; if (t === 2 || t === 3) { const v = b.readDoubleLE(p.at); p.at += 8; return String(v); } if (t === 4) return `[${Array.from({ length: varint(b, p) }, () => idbKey(b, p)).join(', ')}]`; if (t === 6) { const n = varint(b, p); p.at += n; return `<${n} bytes>`; } return `type ${t}`; };
const stores = {}; const dbs = {};
const name = (k, v) => { // key -> readable; learns store and database names on the way
  try {
    const p = { at: 0 }; const h = k[p.at++]; const db = int(k, p, (h >> 5) + 1); const st = int(k, p, ((h >> 2) & 7) + 1); const ix = int(k, p, (h & 3) + 1);
    if (!db) { const t = k[p.at++]; if (t === 201 && v) { u16(k, p, varint(k, p)); const d = u16(k, p, varint(k, p)); dbs[int(v, { at: 0 }, v.length)] = d; return `global: name of database ${d}`; } return `global, type ${t}`; }
    const d = dbs[db] || `db${db}`;
    if (!st) { const t = k[p.at++]; if (t === 50) { const id = varint(k, p); const m = k[p.at++]; if (m === 0 && v) stores[`${db}/${id}`] = u16(v, { at: 0 }, v.length / 2); return `${d}: meta of store ${stores[`${db}/${id}`] || id}, field ${m}`; } return `${d}: meta, type ${t}`; }
    const s = `${d}/${stores[`${db}/${st}`] || `store ${st}`}`;
    if (ix === 1) return `${s} ${idbKey(k, p)}`; if (ix === 2) return `${s} exists-entry ${idbKey(k, p)}`; if (ix === 3) return `${s} blob-entry`;
    return `${s} index ${ix} ${idbKey(k, p)}`;
  } catch (e) { return `? ${k.toString('hex').slice(0, 60)} (${e.message})`; }
};
const batch = (b) => { const p = { at: 0 }; const seq = int(b, p, 8); const n = int(b, p, 4); const ops = [];
  for (let i = 0; i < n; i++) { const t = b[p.at++]; const kl = varint(b, p); const k = b.subarray(p.at, p.at += kl); let v = null; if (t === 1) { const vl = varint(b, p); v = b.subarray(p.at, p.at += vl); } if (p.at > b.length) throw new Error('too short'); ops.push(`${t === 1 ? 'put' : 'del'} ${name(k, v)}${v ? ` (${v.length} B${/dbl-(\d+)-/.exec(v.toString('latin1').replace(/\0/g, '')) ? `, save ${/dbl-(\d+)-/.exec(v.toString('latin1').replace(/\0/g, ''))[1]}` : ''})` : ''}`); }
  return { seq, ops }; };
const pieceAt = (b, off) => { if (off + 7 > b.length) return null; const len = b.readUInt16LE(off + 4); const type = b[off + 6]; const end = off + 7 + len; return type >= 1 && type <= 4 && end <= b.length && mask(crc32c(b, off + 6, end)) === b.readUInt32LE(off) ? { off, len, type, end } : null; };
export function report(b, before = 12) {
  const r = parseLog(b); const lines = []; let off = 0; let parts = []; let from = 0;
  const say = (o, buf, len) => { let t; try { const x = batch(buf); t = `seq ${x.seq}: ${x.ops.join(' + ') || 'no ops'}`; } catch (e) { t = `not a batch: ${e.message}`; } lines.push(`${o} len ${len} | ${t}`); };
  while (off < r.good) { if (BLOCK - (off % BLOCK) < 7) { off += BLOCK - (off % BLOCK); continue; } const x = pieceAt(b, off); if (!x) { off += BLOCK - (off % BLOCK); continue; } if (x.type <= 2) { parts = []; from = off; } parts.push(b.subarray(off + 7, x.end)); if (x.type === 1 || x.type === 4) { const a = Buffer.concat(parts); say(from, a, a.length); } off = x.end; }
  const head = [`size ${b.length}, block ${Math.floor(r.good / BLOCK)}, good up to ${r.good} (${r.good % 4096} after a 4096 border), end ${b.length % 4096} after one, ${lines.length} whole entries, ${r.bad ? `bad at ${r.bad.off}: ${r.bad.why}` : `${r.tail} ${r.why || ''}`}`];
  const out = [...head, `--- last ${before} whole entries`, ...lines.slice(-before)];
  if (r.good < b.length) {
    const w = b.length - r.good >= 7 ? { len: b.readUInt16LE(r.good + 4), type: b[r.good + 6] } : null; out.push(`--- half entry at ${r.good}: ${w ? `wants ${w.len}, type ${w.type}` : 'header cut'}; next 4096 border at ${Math.ceil(r.good / 4096) * 4096}`);
    if (w) { try { const p = { at: 12 }; const o = b.subarray(r.good + 7, Math.min(b.length, r.good + 7 + w.len)); const t = o[p.at++]; const kl = varint(o, p); out.push(`    its first operation: ${t === 1 ? 'put' : 'del'} ${name(o.subarray(p.at, p.at + kl), null)}, seq ${int(o, { at: 0 }, 8)}, ${int(o, { at: 8 }, 4)} operations`); } catch (e) { out.push(`    not read: ${e.message}`); } }
    out.push('--- whole pieces behind it, searched byte by byte');
    for (let o = r.good + 1; o < b.length - 7;) { const x = pieceAt(b, o); if (!x || !x.len) { o++; continue; } const k = lines.length; say(o, b.subarray(o + 7, x.end), x.len); out.push(`${lines[k]} (type ${x.type}, ${o % 4096} after a border)`); o = x.end; }
  }
  return out;
}
const raw = (b) => { const p = { at: 0 }; const seq = int(b, p, 8); const n = int(b, p, 4); const ops = []; for (let i = 0; i < n; i++) { const t = b[p.at++]; if (t > 1) throw new Error('operation type'); const kl = varint(b, p); const k = b.subarray(p.at, p.at += kl); let v = null; if (t === 1) { const vl = varint(b, p); v = b.subarray(p.at, p.at += vl); } if (p.at > b.length) throw new Error('too short'); ops.push({ seq: seq + i, put: t === 1, k, v }); } if (p.at !== b.length) throw new Error('not as many operations as it says'); return ops; };
// Snappy, as LevelDB's tables use it.
const unsnap = (b) => { const p = { at: 0 }; const size = varint(b, p); const out = Buffer.alloc(size); let o = 0;
  while (p.at < b.length) { const t = b[p.at++]; const kind = t & 3; let len, back;
    if (!kind) { len = t >> 2; if (len > 59) len = int(b, p, len - 59); len++; b.copy(out, o, p.at, p.at + len); p.at += len; o += len; continue; }
    if (kind === 1) { len = 4 + ((t >> 2) & 7); back = ((t >> 5) << 8) | b[p.at++]; } else { len = 1 + (t >> 2); back = int(b, p, kind === 2 ? 2 : 4); }
    if (!back || back > o) throw new Error('snappy: bad copy'); for (let i = 0; i < len; i++) out[o] = out[o++ - back]; }
  if (o !== size) throw new Error('snappy: size'); return out; };
const block = (b, off, size) => { const type = b[off + size]; if (mask(crc32c(b, off, off + size + 1)) !== b.readUInt32LE(off + size + 1)) throw new Error(`table block at ${off}: check number`); const d = b.subarray(off, off + size); if (type > 1) throw new Error(`table block type ${type}`); return type ? unsnap(d) : d; };
const rows = function* (d) { const end = d.length - 4 * (d.readUInt32LE(d.length - 4) + 1); const p = { at: 0 }; let key = Buffer.alloc(0); while (p.at < end) { const same = varint(d, p); const more = varint(d, p); const vl = varint(d, p); key = Buffer.concat([key.subarray(0, same), d.subarray(p.at, p.at += more)]); yield [key, d.subarray(p.at, p.at += vl)]; } };
export function table(b) { // every entry of a .ldb file; throws when a block isn't whole
  if (b.length < 48 || b.readBigUInt64LE(b.length - 8) !== 0xdb4775248b80fb57n) throw new Error('no table end'); const out = [];
  const p = { at: b.length - 48 }; varint(b, p); varint(b, p); const at = varint(b, p); const size = varint(b, p);
  for (const [, h] of rows(block(b, at, size))) { const q = { at: 0 }; const o = varint(h, q); const s = varint(h, q); for (const [k, v] of rows(block(b, o, s))) { const tag = k.readBigUInt64LE(k.length - 8); out.push({ seq: Number(tag >> 8n), put: (tag & 255n) === 1n, k: Buffer.from(k.subarray(0, -8)), v }); } }
  return out; }
// Whole batches of a log, found byte by byte without the block grid and without the cut's rule.
export function batches(b) {
  const out = []; let parts = null; let from = 0; let last = -1;
  for (let o = 0; o <= b.length - 7;) {
    const x = pieceAt(b, o); if (!x || (!x.len && x.type !== 2)) { o++; continue; }
    if (x.type <= 2) { parts = []; from = o; } else if (!parts || o - last > 6) { parts = null; o = x.end; continue; } // a later piece must follow at once (a block's end leaves up to 6 zeros)
    parts.push(b.subarray(o + 7, x.end)); last = x.end; o = x.end; if (x.type !== 1 && x.type !== 4) continue;
    try { out.push({ from, end: last, ops: raw(Buffer.concat(parts)) }); } catch { /* not a batch */ } parts = null;
  }
  return out;
}
// A record's key and its exists-entry's key differ only in the index number (1 and 2). The record is written first, the
// exists-entry with the commit; so a save is complete when both are there and neither was deleted later.
const part = (k) => { const h = k[0]; if (h === undefined) return null; const at = (h >> 5) + 1 + ((h >> 2) & 7) + 1 + 1; if ((h & 3) || (k[at] !== 1 && k[at] !== 2)) return null; return { exists: k[at] === 2, id: `${k.subarray(0, at).toString('hex')}/${k.subarray(at + 1).toString('hex')}` }; };
const marker = (v) => { const m = /dbl-(\d+)-/.exec(v.toString('latin1').replace(/\0/g, '')); return m ? Number(m[1]) : null; };
const NOTES = '0000000032'; // Chromium's scopes: 01 <id> = a big save's state, 02 <id> <number> = one undo note
/** Undo notes still waiting in these entries, newest first as the engine takes them. A save that was completed (state empty) has none to apply. */
export function undoNotes(all) {
  const last = new Map(); for (const op of all) { const h = op.k.subarray(0, 6).toString('hex'); if (h !== `${NOTES}01` && h !== `${NOTES}02`) continue; const id = op.k.toString('hex'); if (!(last.get(id)?.seq > op.seq)) last.set(id, op); }
  const ops = []; const unread = []; const scopes = {};
  for (const id of [...last.keys()].filter((x) => x.startsWith(`${NOTES}02`) && last.get(x).put).sort()) {
    const { k, v } = last.get(id); const p = { at: 6 }; varint(k, p); const no = k.subarray(6, p.at).toString('hex'); const state = last.get(`${NOTES}01${no}`);
    if (state?.put && !state.v.length) continue;
    const s = (scopes[no] ||= { notes: 0, state: state?.put ? (state.v.toString('hex') === '1001' ? 'undo finished' : 'open') : 'none' }); s.notes++;
    const q = { at: 0 }; const kind = v[q.at++]; const size = varint(v, q); const f = {}; const end = q.at + size;
    while (q.at < end) { const tag = v[q.at++]; const n = varint(v, q); f[tag >> 3] = v.subarray(q.at, q.at += n); }
    if (end !== v.length || (kind !== 10 && kind !== 18) || !f[1]) { unread.push(`undo note of kind ${kind} in ${no}`); continue; } // a range (26) is not taken apart here
    ops.push({ put: kind === 10, k: f[1], v: kind === 10 ? f[2] || Buffer.alloc(0) : null });
  }
  return { ops, unread, scopes };
}
/** A log's whole entries from `from` on, one letter each: I a piece of a big save (with undo notes), K its last piece (completed), U undo writes, X undo writes with the mark, M the mark alone, C clean-up, S anything else. */
export function forms(b, from = 0) {
  return batches(b).filter((x) => x.from >= from).map((x) => {
    const at = (o, n) => o.k.subarray(0, 6).toString('hex') === `${NOTES}${n}`; const note = x.ops.some((o) => o.put && at(o, '02')); const done = x.ops.some((o) => !o.put && at(o, '02'));
    const state = x.ops.find((o) => o.put && at(o, '01')); const mark = state?.v.toString('hex') === '1001'; const person = x.ops.some((o) => !o.k.subarray(0, 5).equals(Buffer.from(NOTES, 'hex')));
    const form = state && !state.v.length ? 'K' : mark ? (person || done ? 'X' : 'M') : note ? 'I' : done && person ? 'U' : !person && x.ops.every((o) => !o.put) ? 'C' : 'S';
    const sc = x.ops.find((o) => at(o, '01') || at(o, '02')); const q = { at: 6 }; if (sc) varint(sc.k, q);
    return { form, scope: sc ? sc.k.subarray(6, q.at).toString('hex') : null, from: x.from, bytes: x.end - x.from, imported: x.ops.filter((o) => o.put && marker(o.v) >= 9e6).length };
  });
}
// files: { name: bytes } of one database folder. Which confirmed saves are whole in it, and where?
export function folder(files, confirmed = [], store = '') { // `store`: only that store's records (the hex their keys begin with)
  const rec = new Map(); const ex = new Map(); const unread = []; const damage = {};
  const all = [];
  const take = (op, where) => { const x = part(op.k); if (!x || !x.id.startsWith(store)) return; const m = x.exists ? ex : rec; const old = m.get(x.id); if (!old || op.seq >= old.seq) m.set(x.id, { seq: op.seq, put: op.put, where, n: op.put && !x.exists ? marker(op.v) : null, hash: op.put && !x.exists ? createHash('sha1').update(op.v).digest('hex') : null }); };
  for (const [name, b] of Object.entries(files)) {
    if (/\.ldb$/.test(name)) { try { for (const op of table(b)) { all.push(op); take(op, 'table'); } } catch (e) { unread.push(`${name}: ${e.message}`); } }
    if (/\.log$/.test(name)) { const r = parseLog(b); if (r.bad || r.tail === 'unfinished') damage[name] = `${r.bad ? `bad: ${r.bad.why}` : 'unfinished'} at ${r.good} of ${b.length}`; for (const x of batches(b)) for (const op of x.ops) { all.push(op); take(op, r.bad && x.end > r.good ? 'behind' : 'log'); } }
  }
  // A big save written in pieces and not finished: its undo notes, applied as the engine does at its next start.
  const undo = undoNotes(all); unread.push(...undo.unread); undo.ops.forEach((op, i) => take({ ...op, seq: 1e15 + i }, 'undo'));
  const whole = new Map(); for (const [id, x] of rec) if (x.put && ex.get(id)?.put) whole.set(id, { n: x.n, hash: x.hash }); // every whole record with its content
  const found = new Map(); const uncommitted = []; const ids = new Set(); // ids: every whole record's key, also without a number
  for (const [id, x] of rec) { if (!x.put) continue; const e = ex.get(id); if (e?.put) { try { ids.add(String(JSON.parse(idbKey(Buffer.from(id.split('/')[1], 'hex'), { at: 0 })))); } catch { /* not a text key */ } } if (x.n === null) continue; if (e?.put) found.set(x.n, [x.where, e.where].includes('behind') ? 'behind' : x.where); else uncommitted.push(x.n); }
  const count = {}; for (const w of found.values()) count[w] = (count[w] || 0) + 1;
  const absent = confirmed.filter((n) => !found.has(n)); const behind = confirmed.filter((n) => found.get(n) === 'behind');
  return { found, ids, whole, count, undone: undo.scopes, confirmed: confirmed.length, absent, behind, uncommitted, unread, damage, verdict: !absent.length ? 'set aside: complete' : unread.length ? 'unknown: a table could not be read' : 'FAILED: a confirmed save is nowhere' };
}
/** Two states of one database, record by record: a save (it has a number) that is gone, changed or new; `confirmed` ones the first state lacks. */
export function compare(a, b, confirmed = []) {
  const out = { savesBefore: 0, savesAfter: 0, same: 0, gone: [], changed: [], added: [], othersGone: 0, othersChanged: 0, othersAdded: 0, confirmedMissing: confirmed.filter((n) => !a.found.has(n)), unread: [...a.unread, ...b.unread], damage: { ...a.damage, ...b.damage } };
  for (const [id, x] of a.whole) { const y = b.whole.get(id); if (x.n !== null) out.savesBefore++;
    if (y?.hash === x.hash) { if (x.n !== null) out.same++; } else if (x.n !== null) (y ? out.changed : out.gone).push(x.n); else out[y ? 'othersChanged' : 'othersGone']++; }
  for (const [id, y] of b.whole) { if (y.n !== null) out.savesAfter++; if (!a.whole.has(id)) { if (y.n !== null) out.added.push(y.n); else out.othersAdded++; } }
  out.ok = out.savesBefore > 0 && out.savesAfter === out.savesBefore && !out.gone.length && !out.changed.length && !out.added.length && !out.confirmedMissing.length && !out.unread.length && !Object.keys(out.damage).length;
  return out;
}
// The whole entries of a log, as the engine reads them: up to the first bad or unfinished place.
const entries = (b) => { const { good } = parseLog(b); const out = []; let parts = []; for (let o = 0; o < good;) { const left = BLOCK - (o % BLOCK); const x = left < 7 ? null : pieceAt(b, o); if (!x) { if (left >= 7 && (b[o + 6] || b.readUInt16LE(o + 4))) throw new Error(`a piece at ${o} that is not read`); o += left; continue; } if (x.type <= 2) parts = []; parts.push(b.subarray(o + 7, x.end)); if (x.type === 1 || x.type === 4) out.push(Buffer.concat(parts)); o = x.end; } return out; };
const piece = (type, p) => { const x = Buffer.alloc(7 + p.length); p.copy(x, 7); x.writeUInt16LE(p.length, 4); x[6] = type; x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); return x; };
/** One entry as LevelDB's writer splits it, for a log that is `start` bytes long. */
const split = (start, p) => {
  const out = []; const add = (x) => { out.push(x); start += x.length; };
  for (let at = 0, first = true, done = false; !done; first = false) {
    const left = BLOCK - (start % BLOCK); if (left < 7) add(Buffer.alloc(left)); const room = left < 7 ? BLOCK : left;
    const n = Math.min(room - 7, p.length - at); done = at + n === p.length;
    add(piece(first ? (done ? 1 : 2) : done ? 4 : 3, p.subarray(at, at + n))); at += n;
  }
  return out;
};
/** The files the engine would open: what CURRENT and its MANIFEST name. A file it needs and that isn't there, or has another length, throws. */
export function living(files) {
  const name = files.CURRENT?.toString().trim(); const b = files[name]; if (!b) throw new Error(`no MANIFEST: CURRENT says ${name}`);
  const r = parseLog(b); if (r.bad) throw new Error(`MANIFEST bad at ${r.bad.off}: ${r.bad.why}`);
  let log; let next; let seq; let prev = 0; const tables = new Map();
  for (const e of entries(b)) {
    const p = { at: 0 }; const skip = () => { const n = varint(e, p); p.at += n; };
    while (p.at < e.length) {
      const tag = varint(e, p);
      if (tag === 1) { const n = varint(e, p); const c = e.subarray(p.at, p.at += n).toString(); if (c !== 'idb_cmp1') throw new Error(`MANIFEST: made for ${c}`); } else if (tag === 2) log = varint(e, p); else if (tag === 3) next = varint(e, p); else if (tag === 4) seq = varint(e, p); else if (tag === 5) { varint(e, p); skip(); } else if (tag === 6) { varint(e, p); tables.delete(varint(e, p)); } else if (tag === 7) { varint(e, p); const n = varint(e, p); tables.set(n, varint(e, p)); skip(); skip(); } else if (tag === 9) prev = varint(e, p); else throw new Error(`MANIFEST: tag ${tag}`);
    }
    if (p.at !== e.length) throw new Error('MANIFEST: an entry is too short');
  }
  if ([log, next, seq].includes(undefined)) throw new Error('MANIFEST: a number the engine needs is missing'); // an unfinished end is dropped, as the engine does
  const out = {};
  for (const [n, size] of tables) { const f = ['ldb', 'sst'].map((x) => `${String(n).padStart(6, '0')}.${x}`).find((x) => files[x]); if (!f) throw new Error(`table ${n} is missing`); if (files[f].length !== size) throw new Error(`${f}: ${files[f].length} B, MANIFEST says ${size}`); out[f.replace(/sst$/, 'ldb')] = files[f]; }
  for (const f of Object.keys(files)) if (/^\d+\.log$/.test(f) && (parseInt(f, 10) >= log || (prev && parseInt(f, 10) === prev))) out[f] = files[f];
  if (!Object.keys(out).some((f) => /\.log$/.test(f))) throw new Error(`no log from ${log} on`);
  return out;
}
/** How the keys of the app's `records` begin, by the names the database keeps itself: a key like it in another store is not the record. */
function recordsStore(ops) {
  const db = new Map(); const st = new Map(); const learn = (m, id, op) => { if (!(m.get(id)?.seq > op.seq)) m.set(id, op); };
  for (const op of ops) {
    const p = { at: 1 }; const h = op.k[0]; if (h & 31) continue; const d = int(op.k, p, (h >> 5) + 1); p.at += 2; const t = op.k[p.at++]; // a key about databases (d = 0) or about one of them
    if (!d && t === 201) { u16(op.k, p, varint(op.k, p)); if (u16(op.k, p, varint(op.k, p)) === 'medtracker-cloud') learn(db, 'id', op); }
    if (d && t === 50) { const id = varint(op.k, p); if (op.k[p.at] === 0) learn(st, `${d}/${id}`, op); }
  }
  const n = db.get('id')?.put && int(db.get('id').v, { at: 0 }, db.get('id').v.length);
  const ids = [...st].filter(([k, op]) => op.put && k.startsWith(`${n}/`) && u16(op.v, { at: 0 }, op.v.length / 2) === 'records').map(([k]) => Number(k.split('/')[1]));
  if (!n || ids.length !== 1) throw new Error(`the records store has no one name: database ${n}, stores ${ids}`);
  const le = (x) => { const o = []; do { o.push(x % 256); x = Math.floor(x / 256); } while (x); return o; }; const [a, b] = [le(n), le(ids[0])];
  return `${Buffer.from([((a.length - 1) << 5) | ((b.length - 1) << 2), ...a, ...b]).toString('hex')}/`;
}
/** Miles 116277: every confirmed save and starting record one by one in copied files, as the engine would read them. Only "passed" is a pass. */
export function countFiles(files, confirmed, seed) {
  const none = { found: new Map(), ids: new Set(), absent: confirmed, seedAbsent: seed };
  let use; try { use = living(files); } catch (e) { return { ...none, gate: `unknown: ${e.message}` }; }
  const ends = {};
  for (const [f, b] of Object.entries(use)) if (/\.log$/.test(f)) { const r = parseLog(b); if (r.bad) return { ...none, gate: `unknown: ${f} is bad at ${r.bad.off}: ${r.bad.why}` }; if (r.good < b.length) ends[f] = b.length - r.good; use[f] = b.subarray(0, r.good); } // the engine drops an unfinished end
  let store; try { store = recordsStore(Object.entries(use).flatMap(([f, b]) => (/\.log$/.test(f) ? entries(b).flatMap(raw) : table(b)))); } catch (e) { return { ...none, gate: `unknown: ${e.message}` }; } // an entry or a table that can't be read ends here too
  const f = folder(use, confirmed, store); const seedAbsent = seed.filter((id) => !f.ids.has(id));
  return { found: f.found, ids: f.ids, count: f.count, used: Object.keys(use), ends, absent: f.absent, seedAbsent, uncommitted: f.uncommitted, gate: f.unread.length ? `unknown: ${f.unread.join(', ')}` : f.absent.length || seedAbsent.length ? 'FAILED: a confirmed save or a starting record is not in the files' : 'passed' };
}
const le = (x) => { const o = []; do { o.push((x % 128) | (x > 127 ? 128 : 0)); x = Math.floor(x / 128); } while (x); return Buffer.from(o); };
/** A table with these entries, not packed: the opposite of `table`. */
function writeTable(ops) {
  const out = []; let at = 0;
  const add = (list) => { const d = Buffer.concat([...list.flatMap(([k, v]) => [Buffer.from([0]), le(k.length), le(v.length), k, v]), Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]), Buffer.alloc(5)]); const n = d.length - 5; d.writeUInt32LE(mask(crc32c(d, 0, n + 1)), n + 1); out.push(d); const h = Buffer.concat([le(at), le(n)]); at += d.length; return h; };
  const all = ops.map((o) => { const t = Buffer.alloc(8); t.writeBigUInt64LE((BigInt(o.seq) << 8n) | (o.put ? 1n : 0n)); return [Buffer.concat([o.k, t]), o.v]; });
  const index = []; for (let i = 0; i < all.length; i += 20) { const x = all.slice(i, i + 20); index.push([x.at(-1)[0], add(x)]); }
  const meta = add([]); const end = Buffer.concat([meta, add(index), Buffer.alloc(40)]).subarray(0, 40); const magic = Buffer.alloc(8); magic.writeBigUInt64LE(0xdb4775248b80fb57n); return Buffer.concat([...out, end, magic]);
}
/** The same, for a save that stands in a table (WebView 161 moves the log into one at every start): the table without it, and its new length in the MANIFEST. */
export function takenOutOfTable(files, n) {
  const use = living(files); const out = { ...files }; const ids = new Set();
  for (const [f, b] of Object.entries(use)) if (/\.ldb$/.test(f)) for (const o of table(b)) { const x = part(o.k); if (o.put && x && !x.exists && marker(o.v) === n) ids.add(x.id); }
  if (ids.size !== 1) throw new Error(`save ${n} is in ${ids.size} records of the tables`);
  const its = (o) => ids.has(part(o.k)?.id); const name = files.CURRENT.toString().trim(); let m = files[name].subarray(0, parseLog(files[name]).good);
  for (const [f, b] of Object.entries(use)) {
    if (/\.log$/.test(f)) { if (entries(b).flatMap(raw).some(its)) throw new Error(`save ${n} is in a log too`); continue; }
    const all = table(b); const kept = all.filter((o) => !its(o)); if (kept.length === all.length) continue;
    out[f] = writeTable(kept); const no = le(parseInt(f, 10));
    // ponytail: level 0 and empty key ranges, enough for `living`, which goes by the number; the engine would want the real ones
    m = Buffer.concat([m, ...split(m.length, Buffer.concat([Buffer.from([6, 0]), no, Buffer.from([7, 0]), no, le(out[f].length), Buffer.from([0, 0])]))]);
  }
  out[name] = m; return out;
}
/** The same files with one save taken out of its log, everything else whole: the count must turn red for exactly that one. */
export function takenOut(files, n) {
  const out = { ...files }; let gone = 0;
  for (const f of Object.keys(living(files))) if (/\.log$/.test(f)) {
    const kept = []; let size = 0; let here = 0;
    for (const e of entries(files[f])) { if (raw(e).some((o) => o.put && marker(o.v) === n)) { here++; continue; } for (const x of split(size, e)) { kept.push(x); size += x.length; } }
    if (here) { gone += here; out[f] = Buffer.concat(kept); }
  }
  if (!gone) throw new Error(`save ${n} is in no living log`);
  return out;
}
/** What a try counts as when the app is empty: the names of the set-aside folders, what is in none of them, what could not be read. */
export const gate = (names, absent, seedAbsent, unread) => (!names.length ? 'FAILED: nothing set aside' : !absent.length && !seedAbsent.length ? 'set aside' : unread.length ? 'unknown' : 'FAILED: a confirmed save is nowhere');
/** This log with a refused write behind it, as a full phone leaves one: half an entry up to a multiple of 4,096, then the engine's clean-up. */
export function refusedShape(b, like = b) { // `like`: the log a save and a clean-up are taken from; a new engine starts each run with an empty one
  const of = (x) => like.subarray(x.from + 7, x.end); const one = batches(like).filter((x) => like[x.from + 6] === 1);
  const clean = one.findLast((x) => x.ops.length && x.ops.every((o) => !o.put && o.k.subarray(0, 5).equals(Buffer.from([0, 0, 0, 0, 50])))); const save = one.findLast((x) => x.end - x.from > 300 && x.ops.some((o) => o.put));
  if (!clean || !save || parseLog(b).tail !== 'clean' || parseLog(b).bad) throw new Error('not counted: no clean log with a save and a clean-up');
  const last = batches(b).at(-1); let seq = last?.ops.at(-1) ? BigInt(last.ops.at(-1).seq) + 1n : 0n; let out = b;
  const fresh = () => { const p = Buffer.from(of(clean)); p.writeBigUInt64LE(seq); seq += BigInt(clean.ops.length); return p; };
  const append = (p) => { out = Buffer.concat([out, ...split(out.length, p)]); };
  // Whole clean-ups until half of a save ends at such a multiple, inside one block.
  const room = () => { const to = (Math.floor(out.length / 4096) + 1) * 4096 - out.length; const end = BLOCK - (out.length % BLOCK); return to > 100 && to < 7 + of(save).length - 20 && to < end && 7 + of(save).length <= end ? to : 0; };
  for (let k = 0; k < 5000; k++, append(fresh())) {
    if (!room()) continue;
    // Clean-ups past the length the half entry claims: before that the engine's reader only sees an unfinished end.
    const good = out; const wants = out.length + 7 + of(save).length; const was = seq;
    out = Buffer.concat([out, piece(1, of(save)).subarray(0, room())]); do append(fresh()); while (out.length < wants);
    const d = decide(out); if (d.kind === 'repaired' && d.keep === good.length) return out;
    out = good; seq = was; // not that shape after all
  }
  throw new Error('not counted: no place for the half entry');
}
const main = /leveldb-entries\.mjs$/.test(process.argv[1] || '');
if (main && process.argv[2] === '--demo') {
  const rec = (p) => { const x = Buffer.alloc(7 + p.length); p.copy(x, 7); x.writeUInt16LE(p.length, 4); x[6] = 1; x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); return x; };
  const put = (n) => { const k = Buffer.from([0, 1, 5, 1, 1, 1, 0, 65]); const h = Buffer.alloc(12); h[0] = n; h[8] = 1; return Buffer.concat([h, Buffer.from([1, k.length]), k, Buffer.from([3]), Buffer.from('abc')]); };
  const t = report(Buffer.concat([rec(put(1)), rec(put(2)).subarray(0, 20), rec(put(3))])).join('\n');
  assert.match(t, /1 whole entries, bad at 33|bad at/); assert.match(t, /seq 3: put db1\/store 5 "A" \(3 B\)/);
  // saves: record entry + commit entry; 1 whole, 2 whole but without its commit, 3 behind half an entry, 4 never there
  const key = (ix, n) => Buffer.from([0, 1, 5, ix, 1, 1, 0, 64 + n]); const op = (k, v) => Buffer.concat([Buffer.from([1, k.length]), k, Buffer.from([v.length]), v]); const many = (...o) => { const h = Buffer.alloc(12); h[8] = o.length; return Buffer.concat([h, ...o]); };
  const first = (n) => rec(many(op(key(1, n), Buffer.from(`dbl-${n}-`)))); const commit = (n) => rec(many(op(key(2, n), Buffer.from('1')), op(Buffer.from([0, 0, 0, 0, 50, 1]), Buffer.alloc(0))));
  const b = Buffer.concat([first(1), commit(1), first(2), commit(2).subarray(0, 12), first(3), commit(3)]);
  const c = folder({ '3.log': b }, [1, 2, 3, 4]); assert.deepEqual([c.count, c.behind, c.absent, c.uncommitted], [{ log: 1, behind: 1 }, [3], [2, 4], [2]]); assert.match(c.verdict, /^FAILED/);
  assert.equal(folder({ '3.log': b }, [1, 3]).verdict, 'set aside: complete'); assert.match(folder({ '3.log': b, '4.ldb': Buffer.alloc(60) }, [2]).verdict, /^unknown/);
  // A big save's first piece deletes record 1 and keeps it in two undo notes: still there while the save is open, gone once it is completed.
  const del = (k) => Buffer.concat([Buffer.from([0, k.length]), k]); const f1 = (n, v) => Buffer.concat([Buffer.from([n, v.length]), v]); const seqd = (n, e) => { e.writeUInt32LE(n, 0); return e; };
  const note = (i, k, v) => op(Buffer.from([0, 0, 0, 0, 50, 2, 9, 0, i]), f1(10, Buffer.concat([f1(10, k), f1(18, v)]))); const state = (v) => op(Buffer.from([0, 0, 0, 0, 50, 1, 9]), v);
  const big = rec(seqd(10, many(state(Buffer.from([10, 0])), note(1, key(2, 1), Buffer.from('1')), note(2, key(1, 1), Buffer.from('dbl-1-')), del(key(1, 1)), del(key(2, 1)))));
  const open = Buffer.concat([first(1), commit(1), big]); assert.deepEqual(folder({ '3.log': open }, [1]).absent, []); assert.deepEqual(folder({ '3.log': open }).undone, { '09': { notes: 2, state: 'open' } });
  assert.deepEqual(folder({ '3.log': Buffer.concat([open, rec(seqd(20, many(state(Buffer.alloc(0)))))]) }, [1]).absent, [1]); assert.deepEqual(forms(open, first(1).length + commit(1).length).map((x) => x.form), ['I']);
  assert.equal(unsnap(Buffer.from([9, 8, 97, 98, 99, 0x16, 3, 0])).toString(), 'abcabcabc');
  console.log('demo ok');
} else if (main && process.argv[2] === '--saves') { // --saves <database folder> [confirmed numbers as a JSON file]
  const dir = process.argv[3]; const files = Object.fromEntries(readdirSync(dir).filter((f) => /\.(log|ldb)$/.test(f)).map((f) => [f, readFileSync(join(dir, f))]));
  const { found, ids, ...c } = folder(files, process.argv[4] ? JSON.parse(readFileSync(process.argv[4], 'utf8')) : []); console.log({ saves: found.size, records: ids.size, ...c });
} else if (main) console.log(report(readFileSync(process.argv[2]), Number(process.argv[3]) || 12).join('\n'));
