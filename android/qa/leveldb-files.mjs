// Throwaway (med-4kmt.7): reads a LevelDB folder without its MANIFEST and writes a new MANIFEST for the files that are
// there, as LevelDB's own RepairDB does (every table in level 0). Self-check: node leveldb-files.mjs <folder with a MANIFEST>
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { crc32c, mask } from './leveldb-log.mjs';

const BLOCK = 32768;
const varint = (b, at) => { let n = 0; let k = 1; for (let i = at; ; i++) { n += (b[i] & 127) * k; k *= 128; if (b[i] < 128) return [n, i + 1]; } };
const enc = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128); return Buffer.from([...out, n]); };
const sized = (x) => Buffer.concat([enc(x.length), x]);

function unsnappy(b) {
  let [size, p] = varint(b, 0);
  const out = Buffer.alloc(size); let o = 0;
  while (p < b.length) {
    const t = b[p++]; const kind = t & 3;
    if (kind === 0) {
      let n = t >> 2;
      if (n >= 60) { const w = n - 59; n = b.readUIntLE(p, w); p += w; }
      n++; b.copy(out, o, p, p + n); p += n; o += n;
    } else {
      let n; let back;
      if (kind === 1) { n = ((t >> 2) & 7) + 4; back = ((t >> 5) << 8) | b[p]; p++; }
      else if (kind === 2) { n = (t >> 2) + 1; back = b.readUInt16LE(p); p += 2; }
      else { n = (t >> 2) + 1; back = b.readUInt32LE(p); p += 4; }
      for (; n > 0; n--, o++) out[o] = out[o - back];
    }
  }
  if (o !== size) throw new Error('snappy: wrong size');
  return out;
}

function block(b, offset, size) {
  const kind = b[offset + size];
  if (mask(crc32c(b, offset, offset + size + 1)) !== b.readUInt32LE(offset + size + 1)) throw new Error('table block: wrong check number');
  const raw = b.subarray(offset, offset + size);
  const x = kind === 0 ? raw : kind === 1 ? unsnappy(raw) : (() => { throw new Error(`table block: compression ${kind}`); })();
  const end = x.length - 4 - 4 * x.readUInt32LE(x.length - 4);
  const out = []; let key = Buffer.alloc(0);
  for (let p = 0; p < end;) {
    let shared; let own; let len;
    [shared, p] = varint(x, p); [own, p] = varint(x, p); [len, p] = varint(x, p);
    key = Buffer.concat([key.subarray(0, shared), x.subarray(p, p + own)]); p += own;
    out.push([key, x.subarray(p, p + len)]); p += len;
  }
  return out;
}

/** Internal key → user key, sequence, live. */
const split = (k) => ({ key: k.subarray(0, -8), seq: Number(k.readBigUInt64LE(k.length - 8) >> 8n), live: k[k.length - 8] === 1 });

function table(b) {
  if (b.readBigUInt64LE(b.length - 8) !== 0xdb4775248b80fb57n) throw new Error('no table');
  let p = b.length - 48; let at; let size;
  [, p] = varint(b, p); [, p] = varint(b, p); [at, p] = varint(b, p); [size, p] = varint(b, p);
  const rows = block(b, at, size).flatMap(([, h]) => { const [o, q] = varint(h, 0); return block(b, o, varint(h, q)[0]); });
  return { smallest: rows[0][0], largest: rows.at(-1)[0], rows: rows.map(([k, value]) => ({ ...split(k), value })) };
}

/** The payloads of a healthy log or MANIFEST. */
export function payloads(b) {
  const out = []; let part = [];
  for (let p = 0; p + 7 <= b.length;) {
    if (BLOCK - (p % BLOCK) < 7) { p += BLOCK - (p % BLOCK); continue; }
    const len = b.readUInt16LE(p + 4); const type = b[p + 6];
    if (type === 0 || p + 7 + len > b.length) break;
    if (mask(crc32c(b, p + 6, p + 7 + len)) !== b.readUInt32LE(p)) throw new Error('log: wrong check number');
    const x = b.subarray(p + 7, p + 7 + len); p += 7 + len;
    if (type === 1) out.push(x); else { part = type === 2 ? [x] : [...part, x]; if (type === 4) out.push(Buffer.concat(part)); }
  }
  return out;
}

function logRows(b) {
  const rows = [];
  for (const x of payloads(b)) {
    const seq = Number(x.readBigUInt64LE(0)); const count = x.readUInt32LE(8);
    for (let i = 0, p = 12; i < count; i++) {
      const live = x[p++] === 1; let n; let key; let value = null;
      [n, p] = varint(x, p); key = x.subarray(p, p + n); p += n;
      if (live) { [n, p] = varint(x, p); value = x.subarray(p, p + n); p += n; }
      rows.push({ key, seq: seq + i, live, value });
    }
  }
  return rows;
}

/** What the files hold, no MANIFEST or CURRENT looked at: { rows: the newest of every key, tables, logs, errors }. */
export function readFolder(dir) {
  const got = { rows: new Map(), tables: [], logs: [], errors: [] };
  const add = (rows) => { for (const r of rows) { const k = r.key.toString('latin1'); if (!(got.rows.get(k)?.seq > r.seq)) got.rows.set(k, r); } };
  for (const name of readdirSync(dir).sort()) {
    const n = Number(name.match(/^(\d+)\.(?:ldb|log)$/)?.[1]);
    if (!n) continue;
    try {
      const b = readFileSync(join(dir, name));
      if (name.endsWith('.log')) { add(logRows(b)); got.logs.push(n); } else {
        const t = table(b); add(t.rows);
        got.tables.push({ n, size: b.length, smallest: t.smallest, largest: t.largest, seq: t.rows.reduce((m, r) => Math.max(m, r.seq), 0) });
      }
    } catch (e) { got.errors.push(`${name}: ${e.message}`); }
  }
  return got;
}

/** How many of the record ids have a live row in an object store's own data (index id 1). */
export function countIds(rows, ids) {
  const live = new Set();
  for (const { key, live: on } of rows.values()) {
    // Prefix: one byte with the three widths, then database, store and index id.
    const w = key[0]; const a = (w >> 5) + 1; const s = ((w >> 2) & 7) + 1; const i = (w & 3) + 1;
    if (on && i === 1 && key[1 + a + s] === 1 && key[2 + a + s] === 1) live.add(key.subarray(3 + a + s).toString('latin1'));
  }
  return ids.filter((id) => live.has(Buffer.concat([enc(id.length), Buffer.from(id, 'utf16le').swap16()]).toString('latin1'))).length;
}

export function newManifest({ tables, logs }, { number = 1, comparator = 'idb_cmp1' } = {}) {
  const x = Buffer.concat([
    enc(1), sized(Buffer.from(comparator)), enc(2), enc(logs.length ? Math.min(...logs) : 0), enc(9), enc(0),
    enc(3), enc(Math.max(number, ...logs, ...tables.map((t) => t.n)) + 1), enc(4), enc(Math.max(0, ...tables.map((t) => t.seq))),
    ...tables.flatMap((t) => [enc(7), enc(0), enc(t.n), enc(t.size), sized(t.smallest), sized(t.largest)]),
  ]);
  const out = Buffer.concat([Buffer.alloc(7), x]);
  out.writeUInt16LE(x.length, 4); out[6] = 1; out.writeUInt32LE(mask(crc32c(out, 6, out.length)), 0);
  if (out.length > BLOCK) throw new Error('MANIFEST over one block');
  return out;
}

if (process.argv[1]?.endsWith('leveldb-files.mjs')) {
  const got = readFolder(process.argv[2]);
  console.log('rows', got.rows.size, 'logs', got.logs, 'tables', got.tables.map((t) => [t.n, t.size, t.seq, t.smallest.toString('hex').slice(0, 60), t.largest.toString('hex').slice(0, 60)]), got.errors);
  if (process.argv[3]) console.log('ids', countIds(got.rows, JSON.parse(readFileSync(process.argv[3], 'utf8').split('\n')[0]).base));
  const real = readdirSync(process.argv[2]).find((n) => n.startsWith('MANIFEST'));
  if (real) console.log('real', payloads(readFileSync(join(process.argv[2], real))).map((x) => x.toString('hex')));
  console.log('new ', payloads(newManifest(got)).map((x) => x.toString('hex')));
}
