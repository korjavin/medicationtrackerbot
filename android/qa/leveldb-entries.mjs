// The last entries of a LevelDB log of Chromium's IndexedDB, in order, with store and key; also what stands behind a bad place.
// node entries.mjs <log file> [how many before]   |   --demo
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { decide, parseLog, crc32c, mask } from './leveldb-log.mjs';
const BLOCK = 32768;
const varint = (b, p) => { let v = 0, s = 0, x; do { x = b[p.at++]; v += (x & 127) * 2 ** s; s += 7; } while (x & 128); return v; };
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
const raw = (b) => { const p = { at: 0 }; const seq = int(b, p, 8); const n = int(b, p, 4); const ops = []; for (let i = 0; i < n; i++) { const t = b[p.at++]; if (t > 1) throw new Error('operation type'); const kl = varint(b, p); const k = b.subarray(p.at, p.at += kl); let v = null; if (t === 1) { const vl = varint(b, p); v = b.subarray(p.at, p.at += vl); } if (p.at > b.length) throw new Error('too short'); ops.push({ seq: seq + i, put: t === 1, k, v }); } return ops; };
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
// files: { name: bytes } of one database folder. Which confirmed saves are whole in it, and where?
export function folder(files, confirmed = []) {
  const rec = new Map(); const ex = new Map(); const unread = []; const damage = {};
  const take = (op, where) => { const x = part(op.k); if (!x) return; const m = x.exists ? ex : rec; const old = m.get(x.id); if (!old || op.seq >= old.seq) m.set(x.id, { seq: op.seq, put: op.put, where, n: op.put && !x.exists ? marker(op.v) : null, hash: op.put && !x.exists ? createHash('sha1').update(op.v).digest('hex') : null }); };
  for (const [name, b] of Object.entries(files)) {
    if (/\.ldb$/.test(name)) { try { for (const op of table(b)) take(op, 'table'); } catch (e) { unread.push(`${name}: ${e.message}`); } }
    if (/\.log$/.test(name)) { const r = parseLog(b); if (r.bad || r.tail === 'unfinished') damage[name] = `${r.bad ? `bad: ${r.bad.why}` : 'unfinished'} at ${r.good} of ${b.length}`; for (const x of batches(b)) for (const op of x.ops) take(op, r.bad && x.end > r.good ? 'behind' : 'log'); }
  }
  const whole = new Map(); for (const [id, x] of rec) if (x.put && ex.get(id)?.put) whole.set(id, { n: x.n, hash: x.hash }); // every whole record with its content
  const found = new Map(); const uncommitted = []; const ids = new Set(); // ids: every whole record's key, also without a number
  for (const [id, x] of rec) { if (!x.put) continue; const e = ex.get(id); if (e?.put) { try { ids.add(String(JSON.parse(idbKey(Buffer.from(id.split('/')[1], 'hex'), { at: 0 })))); } catch { /* not a text key */ } } if (x.n === null) continue; if (e?.put) found.set(x.n, [x.where, e.where].includes('behind') ? 'behind' : x.where); else uncommitted.push(x.n); }
  const count = {}; for (const w of found.values()) count[w] = (count[w] || 0) + 1;
  const absent = confirmed.filter((n) => !found.has(n)); const behind = confirmed.filter((n) => found.get(n) === 'behind');
  return { found, ids, whole, count, confirmed: confirmed.length, absent, behind, uncommitted, unread, damage, verdict: !absent.length ? 'set aside: complete' : unread.length ? 'unknown: a table could not be read' : 'FAILED: a confirmed save is nowhere' };
}
/** Two states of one database, record by record: a save (it has a number) that is gone, changed or new; `confirmed` ones the first state lacks. */
export function compare(a, b, confirmed = []) {
  const out = { savesBefore: 0, savesAfter: 0, same: 0, gone: [], changed: [], added: [], othersGone: 0, othersChanged: 0, othersAdded: 0, confirmedMissing: confirmed.filter((n) => !a.found.has(n)), unread: [...a.unread, ...b.unread], damage: { ...a.damage, ...b.damage } };
  for (const [id, x] of a.whole) { const y = b.whole.get(id); if (x.n !== null) out.savesBefore++;
    if (y?.hash === x.hash) { if (x.n !== null) out.same++; } else if (x.n !== null) (y ? out.changed : out.gone).push(x.n); else out[y ? 'othersChanged' : 'othersGone']++; }
  for (const [id, y] of b.whole) { if (y.n !== null) out.savesAfter++; if (!a.whole.has(id)) { if (y.n !== null) out.added.push(y.n); else out.othersAdded++; } }
  out.ok = out.savesBefore > 0 && !out.gone.length && !out.changed.length && !out.added.length && !out.confirmedMissing.length && !out.unread.length && !Object.keys(out.damage).length;
  return out;
}
/** What a try counts as when the app is empty: the names of the set-aside folders, what is in none of them, what could not be read. */
export const gate = (names, absent, seedAbsent, unread) => (!names.length ? 'FAILED: nothing set aside' : !absent.length && !seedAbsent.length ? 'set aside' : unread.length ? 'unknown' : 'FAILED: a confirmed save is nowhere');
/** This log with a refused write behind it, as a full phone leaves one: half an entry up to a multiple of 4,096, then the engine's clean-up. */
export function refusedShape(b) {
  const of = (x) => b.subarray(x.from + 7, x.end); const one = batches(b).filter((x) => b[x.from + 6] === 1);
  const clean = one.findLast((x) => x.ops.length && x.ops.every((o) => !o.put && o.k.subarray(0, 5).equals(Buffer.from([0, 0, 0, 0, 50])))); const save = one.findLast((x) => x.end - x.from > 300 && x.ops.some((o) => o.put));
  if (!clean || !save || parseLog(b).tail !== 'clean' || parseLog(b).bad) throw new Error('not counted: no clean log with a save and a clean-up');
  const last = batches(b).at(-1); let seq = last.ops.at(-1) ? BigInt(last.ops.at(-1).seq) + 1n : 0n; let out = b;
  const piece = (type, p) => { const x = Buffer.alloc(7 + p.length); p.copy(x, 7); x.writeUInt16LE(p.length, 4); x[6] = type; x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); return x; };
  const fresh = () => { const p = Buffer.from(of(clean)); p.writeBigUInt64LE(seq); seq += BigInt(clean.ops.length); return p; };
  const append = (p) => { // as LevelDB's writer splits an entry
    for (let at = 0, done = false; !done;) {
      const left = BLOCK - (out.length % BLOCK); if (left < 7) { out = Buffer.concat([out, Buffer.alloc(left)]); continue; }
      const n = Math.min(left - 7, p.length - at); done = at + n === p.length;
      out = Buffer.concat([out, piece(at || (!n && !done) ? (done ? 4 : 3) : done ? 1 : 2, p.subarray(at, at + n))]); at += n;
    }
  };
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
  assert.equal(unsnap(Buffer.from([9, 8, 97, 98, 99, 0x16, 3, 0])).toString(), 'abcabcabc');
  console.log('demo ok');
} else if (main && process.argv[2] === '--saves') { // --saves <database folder> [confirmed numbers as a JSON file]
  const dir = process.argv[3]; const files = Object.fromEntries(readdirSync(dir).filter((f) => /\.(log|ldb)$/.test(f)).map((f) => [f, readFileSync(join(dir, f))]));
  const { found, ids, ...c } = folder(files, process.argv[4] ? JSON.parse(readFileSync(process.argv[4], 'utf8')) : []); console.log({ saves: found.size, records: ids.size, ...c });
} else if (main) console.log(report(readFileSync(process.argv[2]), Number(process.argv[3]) || 12).join('\n'));
