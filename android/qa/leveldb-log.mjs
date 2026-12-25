// The rule behind the cut (bd med-4kmt.13; LogCut.kt is its Kotlin copy): read a LevelDB log or MANIFEST the way db/log_reader.cc does.
// tail 'unfinished' = a half record at the end, which the reader takes for a normal end of file;
// bad = what it reports as corruption, which makes Chromium delete the whole database (leveldb-refused.mjs checks that).
const TABLE = Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c >>> 0;
});
export const crc32c = (b, from, to) => {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
export const mask = (c) => ((((c >>> 15) | (c << 17)) >>> 0) + 0xa282ead8) >>> 0;
const BLOCK = 32768;

export function parseLog(b) {
  // good: where the last complete record ends (all its fragments there), the place a repair would cut at.
  // at: where the piece starts that ended the reading, for bad the first damaged one.
  const r = { size: b.length, records: 0, tail: 'clean', why: null, last: null, bad: null, good: 0, at: 0 };
  let inRecord = false;
  let held = 0; // content of the record's pieces so far
  for (let off = 0; off < b.length;) {
    const left = BLOCK - (off % BLOCK);
    r.at = off;
    if (left < 7) { off += left; continue; }
    if (b.length - off < 7) { r.tail = 'unfinished'; r.why = `header cut at ${off}`; return r; }
    const len = b.readUInt16LE(off + 4);
    const type = b[off + 6];
    // K4a (med-4kmt.13): a zero piece inside a record and a type other than 1 to 4 are damage, never ours to cut.
    // Zeros behind a complete record are passed over to the block's end, as the engine's reader does.
    if (type === 0 && len === 0) {
      if (inRecord) { r.bad = { off, why: 'zeros inside a record' }; return r; }
      off += left; continue;
    }
    const end = off + 7 + len;
    // S5a (med-4kmt.22): in the last, partly filled block a piece that claims more than the file has is where the reader
    // sees the file end, whatever its type and length say. In a full block it reports damage.
    if (end > b.length && b.length - (off - (off % BLOCK)) < BLOCK) { r.tail = 'unfinished'; r.why = `payload cut: record at ${off} wants ${len}, has ${b.length - off - 7}`; return r; }
    if (end > off - (off % BLOCK) + BLOCK) { r.bad = { off, why: 'bad record length' }; return r; }
    if (mask(crc32c(b, off + 6, end)) !== b.readUInt32LE(off)) { r.bad = { off, why: 'checksum mismatch' }; return r; }
    // S5d: the reader's own numbers. A 5 is its end of file, wherever it stands: it reads nothing behind it. A 6 outside a
    // record is passed over. LevelDB never writes either.
    if (type === 5) { r.tail = 'unfinished'; r.why = `type 5 at ${off}`; return r; }
    if (type === 6 && !inRecord) { off = end; continue; }
    if (type < 1 || type > 4) { r.bad = { off, why: `unknown type ${type}` }; return r; }
    // S5b: behind a first piece without content a new record is fine, as an old writer left it.
    if (type <= 2 && held) { r.bad = { off, why: 'partial record without end' }; return r; }
    if (type > 2 && !inRecord) { r.bad = { off, why: 'missing start of fragmented record' }; return r; }
    inRecord = type === 2 || type === 3;
    held = inRecord ? (type === 2 ? len : held + len) : 0;
    r.records++;
    r.last = { off, len };
    off = end;
    if (!inRecord) r.good = end;
  }
  r.at = b.length;
  if (inRecord) { r.tail = 'unfinished'; r.why = 'fragmented record without its last part'; }
  return r;
}

/** The size to cut an unfinished log to, or null: leave it alone (clean, or damaged in another way). */
export function repairSize(b) {
  const r = parseLog(b);
  return !r.bad && r.tail === 'unfinished' && r.good < b.length ? r.good : null;
}

/**
 * A write batch, whole and with nothing left over: does it only delete, and only under the engine's own prefix (IndexedDB's
 * notes for undoing a save, 00 00 00 00 32)? Then it is a clean-up: it confirms nothing, and the engine does it again. null: no batch.
 * L2r (med-4kmt.28): so is the one put that says an undo is over, alone in its entry: key 00 00 00 00 32 01 and the save's number
 * (one varint), value 10 01. A commit's mark has an empty value; with undo writes in the same entry it is none.
 */
function cleanUp(p) {
  if (p.length < 12) return null;
  let i = 12; let ops = 0; let only = true; let undone = false;
  const bytes = () => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      if (i >= p.length || shift > 28) return null;
      const x = p[i++];
      n = (n | ((x & 127) << shift)) >>> 0;
      if (x < 128) break;
    }
    return n > p.length - i ? null : p.subarray(i, i += n);
  };
  for (; i < p.length; ops++) {
    const tag = p[i++];
    if (tag > 1) return null;
    const key = bytes();
    const value = tag === 1 ? bytes() : null;
    if (!key || (tag === 1 && !value)) return null;
    const own = key.length >= 5 && key.readUInt32BE(0) === 0 && key[4] === 0x32;
    only &&= tag === 0 && own;
    undone = own && key[5] === 1 && oneVarint(key.subarray(6)) && value?.length === 2 && value[0] === 0x10 && value[1] === 1;
  }
  return ops === p.readUInt32LE(8) ? only || (ops === 1 && undone) : null;
}
/** One varint and nothing more: at most 10 bytes, only the last without the high bit. */
const oneVarint = (x) => x.length > 0 && x.length <= 10 && x.every((y, i) => (y < 128) === (i === x.length - 1));

/** Where the piece at `q` ends, 0 if there is none: type 1 to 4, all of it before `to`, its check number right. A piece cut short is none. */
function pieceEnd(b, q, to = b.length) {
  if (q + 7 > to || b[q + 6] < 1 || b[q + 6] > 4) return 0;
  const end = q + 7 + b.readUInt16LE(q + 4);
  return end <= to && mask(crc32c(b, q + 6, end)) === b.readUInt32LE(q) ? end : 0;
}

/** Every whole entry of type 1 from the piece at `at` on, found byte by byte (med-4kmt.24, L1): where it starts and ends, whether it is a clean-up, and that by L2r (the only clean-up that puts). */
export function entriesBehind(b, at) {
  const found = [];
  for (let q = at; q + 7 <= b.length;) {
    const end = q + 7 + b.readUInt16LE(q + 4);
    // The content first: it costs a few bytes, the check number the whole length.
    const only = b[q + 6] === 1 && end <= b.length ? cleanUp(b.subarray(q + 7, end)) : null;
    if (only === null || !pieceEnd(b, q)) { q++; continue; }
    found.push({ start: q, end, cleanUp: only, undone: only && end > q + 19 && b[q + 19] === 1 });
    q = end;
  }
  return found;
}

/** Whether a whole piece that is none of the entries `found` stands behind the one at `at`: a part of a split entry, perhaps a confirmed save. */
function pieceBehind(b, at, found) {
  for (let q = at + 1, i = 0; q + 7 <= b.length;) {
    if (q === found[i]?.start) q = found[i++].end;
    else if (pieceEnd(b, q)) return true;
    else q++;
  }
  return false;
}

const GRID = 4096; // a full phone refuses a write at a multiple of this
/**
 * What the shell does with the newest log (med-4kmt.24): { kind, keep, why, cleanUps }.
 * repaired: the engine would report damage, but only its own clean-ups stand behind a half entry: cut to `keep`, the rest kept.
 * behind: the engine would open it, but without a whole entry that is no clean-up, or perhaps without a split one: set aside, like bad.
 * bad with `why`: whole entries behind it, but not the one shape that is repaired. Else parseLog's answer.
 */
export function decide(b, manifestBad = false) {
  const r = parseLog(b);
  const kind = r.bad ? 'bad' : r.tail;
  const found = kind === 'clean' ? [] : entriesBehind(b, r.at);
  const as = (k, why = null, keep = b.length) => ({ kind: k, keep, why, cleanUps: found.length });
  // The mark that an undo is over is a clean-up here only if no part of a split entry stands there too. With deletes alone
  // such a part is not seen (a named limit, med-4kmt.31).
  if (kind === 'unfinished') return found.some((e) => !e.cleanUp) || (found.some((e) => e.undone) && pieceBehind(b, r.at, found)) ? as('behind') : as(kind, null, r.good);
  if (kind === 'clean' || !found.length) return as(kind);
  const toTheEnd = (from) => from.every((e, i) => e.end === (from[i + 1]?.start ?? b.length));
  const p = found[0].start;
  if (manifestBad) return as('bad', 'manifest');
  // Right at `at`: a whole entry where an open record should go on. The refused entry lay across a block's border: its first
  // part is whole up to there, the second is missing altogether (L3x). Anywhere else that is not the shape.
  const secondPart = p === r.at && r.bad.why === 'partial record without end' && r.good < r.at;
  // The half entry's header is whole and one that LevelDB writes: type 1 to 4, a length that ends inside the block.
  const wants = r.at + 7 <= b.length ? r.at + 7 + b.readUInt16LE(r.at + 4) : 0;
  if (!secondPart && (p < r.at + 7 || b[r.at + 6] < 1 || b[r.at + 6] > 4 || wants > r.at - (r.at % BLOCK) + BLOCK)) return as('bad', 'header');
  if (p % (secondPart ? BLOCK : GRID)) {
    // A chain that starts right further on: what stands before it is not the half entry alone.
    const later = found.some((e, i) => i > 0 && e.start % GRID === 0 && toTheEnd(found.slice(i)) && found.slice(i).every((x) => x.cleanUp));
    return as('bad', later ? 'between' : 'grid');
  }
  if (!secondPart && p >= wants) return as('bad', 'whole');
  // Any whole piece before the first entry: part of a split one, perhaps a confirmed save.
  for (let q = r.at + 1; q < p; q++) if (pieceEnd(b, q, p)) return as('bad', 'between');
  if (!toTheEnd(found)) return as('bad', 'gap');
  if (!found.every((e) => e.cleanUp)) return as('bad', 'other');
  return as('repaired', null, r.good);
}

/** For tests: a write batch of [key] (a delete) and [key, value] (a put). */
export const batch = (...ops) => {
  const sized = (x) => {
    const out = [];
    let n = x.length;
    for (; n > 127; n >>>= 7) out.push((n & 127) | 128);
    return Buffer.concat([Buffer.from([...out, n]), x]);
  };
  const head = Buffer.alloc(12); head[0] = 1; head.writeUInt32LE(ops.length, 8);
  return Buffer.concat([head, ...ops.map(([k, v]) => (v ? Buffer.concat([Buffer.from([1]), sized(k), sized(v)]) : Buffer.concat([Buffer.from([0]), sized(k)])))]);
};
/** The key of one of the engine's notes for undoing save number `scope`. */
export const noteKey = (scope, n) => Buffer.from([0, 0, 0, 0, 0x32, 2, scope & 127, 0, 0, 0, 0, 0, 0, 0, n >> 8, n & 255]);
/** The engine's mark for save number `scope` (128 to 16383: two bytes), and its value once that save is undone. */
export const markKey = (scope) => Buffer.from([0, 0, 0, 0, 0x32, 1, (scope & 127) | 128, scope >> 7]);
export const UNDONE = Buffer.from([0x10, 1]);

// Self-check: node leveldb-log.mjs
if (process.argv[1]?.endsWith('leveldb-log.mjs')) {
  const { default: assert } = await import('node:assert');
  assert.equal(crc32c(Buffer.from('123456789'), 0, 9), 0xe3069283);
  const rec = (text, type = 1) => {
    const b = Buffer.alloc(7 + text.length);
    b.writeUInt16LE(text.length, 4); b[6] = type; b.write(text, 7);
    b.writeUInt32LE(mask(crc32c(b, 6, b.length)), 0);
    return b;
  };
  const two = Buffer.concat([rec('hello'), rec('world')]);
  assert.deepEqual([parseLog(two).records, parseLog(two).tail, parseLog(two).bad], [2, 'clean', null]);
  assert.equal(parseLog(two.subarray(0, 15)).tail, 'unfinished');
  assert.equal(parseLog(two.subarray(0, 21)).tail, 'unfinished');
  assert.equal(parseLog(Buffer.concat([two.subarray(0, 21), rec('more'), rec('more')])).bad.why, 'checksum mismatch');
  assert.equal(parseLog(rec('a', 2)).tail, 'unfinished');
  assert.equal(parseLog(Buffer.concat([rec('a', 2), rec('b')])).bad.why, 'partial record without end');
  assert.equal(repairSize(two), null);
  assert.equal(repairSize(two.subarray(0, 15)), 12);
  assert.equal(repairSize(two.subarray(0, 19)), 12); // the header there, the payload not: every real case so far
  assert.equal(repairSize(Buffer.concat([rec('hello'), rec('a', 2)])), 12); // a first part alone goes too
  assert.equal(repairSize(Buffer.concat([two.subarray(0, 21), rec('more'), rec('more')])), null); // too late: not ours
  assert.equal(repairSize(Buffer.concat([two, Buffer.alloc(100)])), null); // zeros at the end
  assert.equal(parseLog(Buffer.concat([two, Buffer.alloc(100)])).tail, 'clean');
  // S5d, then K4a, shapes B1 and B2: bad, whatever stands behind them.
  assert.equal(repairSize(Buffer.concat([two, rec('a', 2), rec('b', 5), two, rec('c').subarray(0, 4)])), 24);
  assert.equal(parseLog(Buffer.concat([rec('a', 2), rec('b', 7)])).bad.why, 'unknown type 7');
  assert.equal(parseLog(Buffer.concat([rec('a', 2), Buffer.alloc(100)])).bad.why, 'zeros inside a record');
  assert.equal(parseLog(Buffer.concat([rec('a', 2), Buffer.alloc(BLOCK - 8), rec('b', 4), rec('c').subarray(0, 4)])).bad.why, 'zeros inside a record');
  // What counts as a clean-up: only deletes, only under the prefix, nothing left over.
  const full = (payload) => { const x = Buffer.concat([Buffer.alloc(7), payload]); x.writeUInt16LE(payload.length, 4); x[6] = 1; x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); return x; };
  const seen = (payload) => entriesBehind(Buffer.concat([Buffer.alloc(3, 97), full(payload)]), 0).map((e) => e.cleanUp);
  assert.deepEqual(seen(batch([noteKey(1, 1)], [noteKey(1, 2)])), [true]);
  assert.deepEqual(seen(batch()), [true]);
  assert.deepEqual(seen(batch([noteKey(1, 1)], [noteKey(1, 2), Buffer.from('v')])), [false]);
  assert.deepEqual(seen(batch([noteKey(1, 1)], [Buffer.from([0, 0, 0, 0, 0x33])])), [false]);
  assert.deepEqual(seen(batch([Buffer.from([0, 0, 0, 0])])), [false]);
  assert.deepEqual(seen(Buffer.concat([batch([noteKey(1, 1)]), Buffer.from([0])])), []);
  assert.deepEqual(seen(Buffer.from('hello world, no batch')), []);
  // L2r: the engine's "this save is undone", alone in its entry and exactly so.
  const mark = markKey(1887);
  assert.deepEqual(mark, Buffer.from([0, 0, 0, 0, 0x32, 1, 0xdf, 0x0e])); // the kept folder's
  assert.deepEqual(seen(batch([mark, UNDONE])), [true]);
  assert.deepEqual(seen(batch([mark.subarray(0, 6), UNDONE])), [false]); // no number
  assert.deepEqual(seen(batch([mark.subarray(0, 7), UNDONE])), [false]); // half a number
  assert.deepEqual(seen(batch([Buffer.concat([mark, Buffer.from([0])]), UNDONE])), [false]);
  for (const v of [[], [0x10], [0x10, 0], [0x10, 1, 0], [0x0a, 1]]) assert.deepEqual(seen(batch([mark, Buffer.from(v)])), [false], `${v}`);
  assert.deepEqual(seen(batch([noteKey(1, 1), UNDONE])), [false]);
  assert.deepEqual(seen(batch([mark, UNDONE], [mark])), [false]);
  assert.deepEqual(seen(batch([Buffer.from([0, 1, 1, 1, 5]), Buffer.from('v')], [mark, UNDONE])), [false]);
  // Behind an unfinished end it is none next to any whole piece of a split entry, in front of it or behind it.
  const half = rec('x'.repeat(5000)).subarray(0, 100); const undone = full(batch([mark, UNDONE])); const gone = full(batch([mark]));
  const kindOf = (...x) => decide(Buffer.concat([two, half, ...x])).kind;
  assert.deepEqual([kindOf(undone), kindOf(gone, undone, gone), kindOf(full(batch()), undone)], ['unfinished', 'unfinished', 'unfinished']);
  for (const type of [2, 3, 4]) {
    assert.deepEqual([kindOf(rec('part', type), undone), kindOf(undone, rec('part', type)), kindOf(undone, rec('', type), gone)], ['behind', 'behind', 'behind'], `type ${type}`);
    assert.equal(kindOf(rec('part', type), gone), 'unfinished'); // deletes alone: as before
  }
  // Real logs, node leveldb-log.mjs <file>...: cut at every byte of the last 200 records' span (at most 60 KB).
  const { readFileSync } = await import('node:fs');
  for (const f of process.argv.slice(2)) {
    const all = readFileSync(f);
    const p = parseLog(all);
    const b = all.subarray(0, p.good);
    if (p.tail === 'clean' && !p.bad) assert.equal(repairSize(all), null);
    const ends = [];
    for (let n = b.length; n >= Math.max(1, b.length - 60_000);) { const g = parseLog(b.subarray(0, n)).good; ends.unshift(g); n = g - 1; }
    let cuts = 0;
    for (let n = Math.max(ends[0], b.length - 4000); n < b.length; n++) {
      const want = ends.filter((e) => e <= n).at(-1);
      const got = repairSize(b.subarray(0, n)) ?? n;
      // At a record's end nothing is unfinished; in the zero padding of a block's end neither.
      assert.ok(got === want || (got === n && parseLog(b.subarray(0, n)).tail === 'clean'), `${f} cut at ${n}: ${got}, wanted ${want}`);
      cuts++;
    }
    console.log(f.split('/').slice(-2).join('/'), 'size', all.length, 'tail', p.tail, 'bad', Boolean(p.bad), 'cuts checked', cuts);
  }
  console.log('ok');
}
