// Test files for the rule in leveldb-log.mjs and its Kotlin copy (bd med-4kmt.13, K4), test data only.
//   node android/qa/leveldb-log-cases.mjs <folder with real LevelDB directories>   writes them again
// cases.json: [{ file, bytes, kind, keep, note }]. kind: unfinished (cut to `keep` bytes), clean or bad (never
// touched, keep = bytes). For hand-made files the answer below is written by hand, not taken from the rule.
// every-cut.json: { file: [[from, to, keep], ...] }: the file cut to n bytes, from <= n <= to; keep null = untouched.
import assert from 'node:assert';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { crc32c, mask, parseLog, repairSize } from './leveldb-log.mjs';

const OUT = new URL('../app/src/test/resources/leveldb-log/', import.meta.url).pathname;
const BLOCK = 32768;
const [FULL, FIRST, MIDDLE, LAST] = [1, 2, 3, 4];
const cases = [];
const files = {};
const put = (name, bytes, kind, keep, note) => {
  const file = `${name}.bin`;
  assert.ok(!files[file], file);
  files[file] = bytes;
  const p = parseLog(bytes); const got = p.bad ? 'bad' : p.tail;
  assert.equal(got, kind, `${name}: ${got} (${JSON.stringify(p)})`);
  assert.equal(repairSize(bytes) ?? bytes.length, keep, name);
  if (kind !== 'unfinished') assert.equal(keep, bytes.length, name);
  cases.push({ file, bytes: bytes.length, kind, keep, note });
};

// ---- by hand ----
const piece = (len, type, fill = 0x61) => {
  const b = Buffer.alloc(7 + len, fill);
  b.writeUInt16LE(len, 4); b[6] = type;
  b.writeUInt32LE(mask(crc32c(b, 6, b.length)), 0);
  return b;
};
const cat = (...x) => Buffer.concat(x);
const a = piece(100, FULL); // 107 bytes
const b = piece(50, FULL, 0x62); // 57 bytes, so a+b ends at 164
const ab = cat(a, b);
const toEdge = (left) => piece(BLOCK - 7 - left, FULL, 0x63); // one record, `left` bytes before the block's end
const broken = (x, at) => { const y = Buffer.from(x); y[at] ^= 0xff; return y; };

put('hand-empty', Buffer.alloc(0), 'clean', 0, 'an empty log, as right after a change of logs');
put('hand-clean', ab, 'clean', 164, 'two whole records');
put('hand-clean-block-end', piece(BLOCK - 7, FULL), 'clean', BLOCK, 'ends exactly at the end of a block');
put('hand-clean-padding', cat(toEdge(5), Buffer.alloc(5)), 'clean', BLOCK, 'ends with the 5 zero bytes that fill a block');
put('hand-clean-padding-short', cat(toEdge(5), Buffer.alloc(2)), 'clean', BLOCK - 3, 'ends inside those zero bytes');
put('hand-clean-empty-first', cat(toEdge(7), piece(0, FIRST), piece(20, LAST)), 'clean', BLOCK + 27, '7 bytes left in the block: a first piece without content is normal');
for (const n of [1, 6]) put(`hand-header-${n}`, cat(ab, a.subarray(0, n)), 'unfinished', 164, `${n} of the 7 header bytes`);
put('hand-header-only', cat(ab, a.subarray(0, 7)), 'unfinished', 164, 'the header there, no content');
put('hand-content-half', cat(ab, a.subarray(0, 60)), 'unfinished', 164, 'half of the content');
put('hand-content-one-short', cat(ab, a.subarray(0, 106)), 'unfinished', 164, 'one byte missing');
put('hand-only-half', a.subarray(0, 60), 'unfinished', 0, 'the very first record is unfinished: cut to an empty file');
put('hand-first-alone', cat(a, piece(30, FIRST)), 'unfinished', 107, 'a whole first piece, no last one');
put('hand-first-middle', cat(a, piece(BLOCK - 107 - 7, FIRST), piece(BLOCK - 7, MIDDLE)), 'unfinished', 107, 'first and middle piece whole, ends at a block end: goes back over two blocks');
put('hand-last-half', cat(a, piece(BLOCK - 107 - 7, FIRST), piece(200, LAST).subarray(0, 90)), 'unfinished', 107, 'the last piece cut: goes back to before the first one');
put('hand-last-header', cat(a, piece(BLOCK - 107 - 7, FIRST), piece(200, LAST).subarray(0, 3)), 'unfinished', 107, 'the last piece\'s header cut');
put('hand-after-padding', cat(toEdge(5), Buffer.alloc(5), a.subarray(0, 40)), 'unfinished', BLOCK - 5, 'unfinished right behind a block\'s padding: the padding goes too, the writer fills it again');
put('hand-padding-kept', cat(toEdge(5), Buffer.alloc(5), a, b.subarray(0, 20)), 'unfinished', BLOCK + 107, 'padding in the middle stays');
const leave = (name, x, kind, note) => put(name, x, kind, x.length, note);
leave('hand-bad-first', cat(broken(a, 50), b), 'bad', 'a changed byte in the first record');
leave('hand-bad-middle', cat(a, broken(b, 20), a), 'bad', 'a changed byte in the middle');
leave('hand-bad-last', cat(a, broken(b, 20)), 'bad', 'a changed byte in the last whole record: not unfinished');
leave('hand-bad-then-half', cat(broken(a, 50), b, a.subarray(0, 60)), 'bad', 'a bad record AND an unfinished end: leave it alone');
leave('hand-bad-second-block-then-half', cat(toEdge(0), broken(a, 50), b, a.subarray(0, 60)), 'bad', 'the same with the bad record in the second block');
leave('hand-half-then-records', cat(a, b.subarray(0, 30), a, a), 'bad', 'an old half record with new ones behind it: too late (limit C1)');
leave('hand-first-then-full', cat(piece(30, FIRST), a), 'bad', 'a first piece, then a whole record');
leave('hand-middle-alone', cat(a, piece(30, MIDDLE)), 'bad', 'a middle piece without a first');
leave('hand-last-alone', cat(a, piece(30, LAST)), 'bad', 'a last piece without a first');
put('hand-type-5', cat(a, piece(30, 5)), 'unfinished', 107, 'type 5 with a right check number: the engine\'s own number for the end of the file');
put('hand-type-5-then-blocks', cat(a, piece(30, 5), toEdge(144), a, b, toEdge(0), a), 'unfinished', 107, 'the same with whole records and two blocks behind it, none of which the engine reads');
leave('hand-type-6', cat(a, piece(30, 6), b), 'clean', 'type 6 with a right check number, outside a record: the engine passes over it');
leave('hand-type-6-in-record', cat(a, piece(30, FIRST), piece(30, 6), b), 'bad', 'the same inside a record: reported');
leave('hand-type-7', cat(a, piece(30, 7)), 'bad', 'a type that does not exist, its check number right');
put('hand-A-type-5-then-half', cat(a, piece(30, FIRST), piece(30, 5), a.subarray(0, 60)), 'unfinished', 107, 'K4a, shape A: inside a record type 5 with a right check number, then half a piece');
leave('hand-A-type-0-with-length', cat(a, piece(30, 0), a.subarray(0, 60)), 'bad', 'K4a, shape A: type 0 with a length, then half a piece');
put('hand-type-9-short', cat(a, piece(200, 9).subarray(0, 50)), 'unfinished', 107, 'a type that does not exist, content cut: the file ends inside it, which is all the engine sees');
const long = piece(200, FULL); long.writeUInt16LE(40000, 4);
put('hand-length-over-block', cat(a, long), 'unfinished', 107, 'a length that runs over the block\'s end, in the last block: the same');
const overEdge = cat(toEdge(107), a); overEdge.writeUInt16LE(40000, BLOCK - 107 + 4);
leave('hand-length-over-full-block', overEdge, 'bad', 'the same in a block that is full: the engine reports it');
leave('hand-empty-first-then-full', cat(a, toEdge(107 + 7), piece(0, FIRST), a), 'clean', 'a first piece without content at the block\'s end, then the record from its start: an old writer\'s, fine');
leave('hand-empty-first-then-first', cat(a, piece(0, FIRST), piece(30, FIRST), a), 'bad', 'the record that starts anew has content, and a whole record cuts it off');
leave('hand-zeros-end', cat(ab, Buffer.alloc(500)), 'clean', 'zeros behind a complete record: a clean end');
leave('hand-zeros-blocks', cat(ab, Buffer.alloc(2 * BLOCK)), 'clean', 'the same over more than one block');
leave('hand-zeros-only', Buffer.alloc(4096), 'clean', 'nothing but zeros');
leave('hand-B1-first-zeros', cat(a, piece(30, FIRST), Buffer.alloc(500)), 'bad', 'K4a, shape B1: a first piece, then zeros to the end');
leave('hand-B2-first-zeros-last', cat(piece(30, FIRST), Buffer.alloc(BLOCK - 37), piece(30, LAST), a.subarray(0, 60)), 'bad', 'K4a, shape B2: a first piece, zeros to the block\'s end, a last piece, then half a piece');
put('hand-zeros-then-half', cat(a, Buffer.alloc(BLOCK - 107), b, a.subarray(0, 60)), 'unfinished', BLOCK + 57, 'zeros behind a complete record in the middle: passed over; the unfinished end is cut');
leave('hand-half-zeroed', cat(ab, a.subarray(0, 60), Buffer.alloc(47)), 'bad', 'a whole record\'s length, its second half zeros');

// ---- real ones, from the emulator runs ----
const dirs = [];
const walk = (d) => {
  const names = readdirSync(d);
  if (names.includes('CURRENT')) { dirs.push(d); return; }
  for (const n of names) if (statSync(join(d, n)).isDirectory()) walk(join(d, n));
};
process.argv.slice(2).forEach(walk);
const seen = new Set();
const count = {};
/**
 * Whole blocks from the end (or up to the damage). A block that starts with a record's last piece: that piece is
 * marked as a whole record, with its new check number. Every other byte is the real one.
 */
const tail = (x, blocks, until = x.length) => {
  for (let from = Math.max(0, Math.ceil(until / BLOCK) - blocks) * BLOCK; from > 0; from -= BLOCK) {
    if ([FULL, FIRST].includes(x[from + 6])) return x.subarray(from);
    if (x[from + 6] !== LAST) continue;
    const y = Buffer.from(x.subarray(from)); y[6] = FULL;
    y.writeUInt32LE(mask(crc32c(y, 6, 7 + y.readUInt16LE(4))), 0);
    return y;
  }
  return x;
};
for (const d of dirs.sort()) for (const n of readdirSync(d).filter((x) => /^\d+\.log$|^MANIFEST/.test(x))) {
  const whole = readFileSync(join(d, n)); const p = parseLog(whole);
  const kind = p.bad ? 'bad' : p.tail;
  let x = tail(whole, 1, p.bad ? p.bad.off : p.good);
  if (p.bad) x = x.subarray(0, Math.min(x.length, 2 * BLOCK));
  const id = createHash('sha256').update(p.bad ? x.subarray(-4096) : x).digest('hex');
  const what = `${/MANIFEST/.test(n) ? 'manifest' : 'log'}-${kind}`;
  if (seen.has(id) || x.length > 4 * BLOCK || (count[what] || 0) >= 8) continue;
  // The end of the real file, and with it the answer, must survive the shortening.
  const q = parseLog(x);
  if ((q.bad ? 'bad' : q.tail) !== kind) continue;
  if (kind === 'unfinished') assert.equal(whole.length - p.good, x.length - q.good);
  seen.add(id); count[what] = (count[what] || 0) + 1;
  put(`real-${what}-${count[what]}`, x, kind, kind === 'unfinished' ? q.good : x.length, x.length === whole.length ? 'the whole file' : 'its last blocks (the first piece may be marked as a whole record)');
}
console.log(count);

// ---- cut at every byte ----
const everyCut = {};
const ends = (x) => { const e = [0]; let from = 0; for (let off = 0; off < x.length;) { const left = BLOCK - (off % BLOCK); if (left < 7) { off += left; continue; } const type = x[off + 6]; off += 7 + x.readUInt16LE(off + 4); if (type === FULL || type === LAST) { e.push(off); from = off; } } assert.ok(from <= x.length); return e; };
for (const c of cases.filter((x) => /^real-(log|manifest)-clean-[12]\.bin$/.test(x.file) && x.bytes < 3 * BLOCK)) {
  const x = files[c.file]; const e = ends(x); const rows = [];
  // Worked out from the records' ends alone: at an end, and in the padding behind it, there is nothing to cut.
  e.forEach((at, i) => {
    const next = (e[i + 1] ?? x.length + 1) - 1; const left = (BLOCK - (at % BLOCK)) % BLOCK;
    const quiet = Math.min(next, x.length, left < 7 ? at + left : at);
    rows.push([at, quiet, null]);
    if (quiet < Math.min(next, x.length)) rows.push([quiet + 1, Math.min(next, x.length), at]);
  });
  assert.equal(rows.at(-1)[1], x.length);
  let checked = 0;
  for (const [from, to, keep] of rows) for (let n = from; n <= to; n++) {
    if (x.length - n > 6000 && n !== from && n !== to) continue; // the rule itself: all of the last 6,000, and every edge
    assert.equal(repairSize(x.subarray(0, n)), keep, `${c.file} at ${n}`); checked++;
  }
  everyCut[c.file] = rows;
  console.log('every cut', c.file, x.length, 'bytes', rows.length, 'ranges,', checked, 'checked by the rule');
}
assert.ok(Object.keys(everyCut).length >= 2);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const [f, x] of Object.entries(files)) writeFileSync(join(OUT, f), x);
writeFileSync(join(OUT, 'cases.json'), `[\n${cases.map((c) => `  ${JSON.stringify(c)}`).join(',\n')}\n]\n`);
writeFileSync(join(OUT, 'every-cut.json'), `${JSON.stringify(everyCut)}\n`);
console.log(cases.length, 'files,', Object.values(files).reduce((s, x) => s + x.length, 0), 'bytes');
