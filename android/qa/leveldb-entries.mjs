// The last entries of a LevelDB log of Chromium's IndexedDB, in order, with store and key; also what stands behind a bad place.
// node entries.mjs <log file> [how many before]   |   --demo
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
import { parseLog, crc32c, mask } from './leveldb-log.mjs';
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
// The saves in a log, found byte by byte without the block grid and without the cut's rule: a save counts when its record and,
// later, the commit for the same key are both whole. `n` = the number the test put into the record.
export function saves(b) {
  const found = new Map(); const open = new Map(); let parts = null; let last = -1; let whole = 0;
  for (let o = 0; o <= b.length - 7;) {
    const x = pieceAt(b, o); if (!x || (!x.len && x.type !== 2)) { o++; continue; }
    if (x.type <= 2) parts = []; else if (!parts || o - last > 6) { parts = null; o = x.end; continue; } // a later piece must follow at once (a block's end leaves up to 6 zeros)
    const from = x.type <= 2 ? o : parts.from; parts.push(b.subarray(o + 7, x.end)); parts.from = from; last = x.end; o = x.end;
    if (x.type !== 1 && x.type !== 4) continue;
    let ops; try { ops = batch(Buffer.concat(parts)).ops; } catch { parts = null; continue; } parts = null; whole++;
    const commit = ops.some((s) => /^put global, type 50 \(0 B\)$/.test(s));
    for (const s of ops) {
      const rec = /^put (\S+\/.*) ("[^"]*") \(\d+ B, save (\d+)\)$/.exec(s); if (rec) open.set(`${rec[1]} ${rec[2]}`, { n: Number(rec[3]), at: from });
      const ex = commit && /^put (\S+\/.*) exists-entry ("[^"]*") /.exec(s); const r = ex && open.get(`${ex[1]} ${ex[2]}`); if (r) { found.set(r.n, { at: r.at, end: x.end }); open.delete(`${ex[1]} ${ex[2]}`); }
    }
  }
  return { found, uncommitted: [...open.values()].map((x) => x.n), whole };
}
// Confirmed saves against the files: before the damage, behind it, not there at all. Tables are not read: then the answer is "unknown", never "complete".
export function compare(b, confirmed, tables = 0) {
  const r = parseLog(b); const { found, uncommitted } = saves(b); const limit = r.good; const before = [], behind = [], absent = [];
  for (const n of confirmed) { const x = found.get(n); (!x ? absent : x.end <= limit ? before : behind).push(n); }
  return { confirmed: confirmed.length, before: before.length, behind, absent, uncommitted, unconfirmed: [...found.keys()].filter((n) => !confirmed.includes(n)), goodUpTo: limit, tail: r.bad ? `bad: ${r.bad.why}` : r.tail, verdict: absent.length ? (tables ? 'unknown: table files not read' : 'INCOMPLETE') : 'complete' };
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
  const c = compare(b, [1, 2, 3, 4]); assert.deepEqual([c.before, c.behind, c.absent, c.uncommitted, c.verdict], [1, [3], [2, 4], [2], 'INCOMPLETE']); assert.equal(compare(b, [1, 3]).verdict, 'complete'); assert.match(compare(b, [2], 1).verdict, /^unknown/);
  console.log('demo ok');
} else if (main && process.argv[2] === '--saves') { // --saves <log> [confirmed numbers as a JSON file]
  const b = readFileSync(process.argv[3]); const s = saves(b); const all = [...s.found.keys()];
  console.log(process.argv[4] ? compare(b, JSON.parse(readFileSync(process.argv[4], 'utf8'))) : { whole: s.whole, committed: all.length, first: all[0], last: all.at(-1), behindTheDamage: compare(b, all).behind.length, uncommitted: s.uncommitted });
} else if (main) console.log(report(readFileSync(process.argv[2]), Number(process.argv[3]) || 12).join('\n'));
