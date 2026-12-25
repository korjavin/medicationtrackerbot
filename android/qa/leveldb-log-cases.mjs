// Test files for the rule in leveldb-log.mjs and its Kotlin copy (bd med-4kmt.13, K4), test data only.
//   node android/qa/leveldb-log-cases.mjs [folder with real LevelDB directories]   writes them again; the real ones
// already there stay, the folder's are added
// cases.json: [{ file, bytes, kind, keep, note }]. kind: unfinished (cut to `keep` bytes), clean or bad (never
// touched, keep = bytes), and as the newest log (bd med-4kmt.24) repaired (cut to `keep`, `cleanUps` entries dropped) and
// behind (never touched); a bad one with `why` was almost repaired. For hand-made files the answer below is written by hand, not taken from the rule.
// every-cut.json: { file: [[from, to, keep], ...] }: the file cut to n bytes, from <= n <= to; keep null = untouched.
import assert from 'node:assert';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { batch, crc32c, decide, markKey, mask, noteKey, parseLog, repairSize, UNDONE } from './leveldb-log.mjs';

const OUT = new URL('../app/src/test/resources/leveldb-log/', import.meta.url).pathname;
const BLOCK = 32768;
const [FULL, FIRST, MIDDLE, LAST] = [1, 2, 3, 4];
const cases = [];
const files = {};
const put = (name, bytes, kind, keep, note, { why, cleanUps } = {}) => {
  const file = `${name}.bin`;
  assert.ok(!files[file], file);
  files[file] = bytes;
  const d = decide(bytes);
  assert.equal(d.kind, kind, `${name}: ${JSON.stringify(d)} (${JSON.stringify(parseLog(bytes))})`);
  assert.equal(d.keep, keep, name);
  assert.equal(d.why ?? undefined, why, name);
  if (kind === 'repaired') assert.equal(d.cleanUps, cleanUps, name);
  // The plain reading, which is all a MANIFEST gets.
  const p = parseLog(bytes);
  assert.equal(p.bad ? 'bad' : p.tail, { repaired: 'bad', behind: 'unfinished' }[kind] ?? kind, name);
  if (kind !== 'repaired' && kind !== 'behind') assert.equal(repairSize(bytes) ?? bytes.length, keep, name);
  if (kind !== 'unfinished' && kind !== 'repaired') assert.equal(keep, bytes.length, name);
  cases.push({ file, bytes: bytes.length, kind, keep, ...(why && { why }), ...(cleanUps && { cleanUps }), note });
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

// ---- a write refused on a full phone, and whole entries behind it (bd med-4kmt.24) ----
const entry = (payload) => { const x = Buffer.concat([piece(0, FULL), payload]); x.writeUInt16LE(payload.length, 4); x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); return x; };
const cleans = (n) => entry(batch(...Array.from({ length: n }, (_, i) => [noteKey(9, i)])));
const saved = (n) => entry(batch([Buffer.from([0, 1, 1, 1, 5]), Buffer.alloc(n, 0x64)]));
/** A record up to `at`, then an entry that claims `wants` bytes, refused at `stop`. */
const refused = (at, wants, stop) => cat(piece(at - 7, FULL), piece(wants - 7, FULL, 0x62).subarray(0, stop - at));
const half371 = refused(3729, 371, 4096); // the lengths of lost-26
put('refused-clean-ups', cat(half371, cleans(5), cleans(3)), 'repaired', 3729, 'only the engine\'s own clean-ups behind the half entry', { cleanUps: 2 });
put('refused-empty-clean-up', cat(half371, cleans(0)), 'repaired', 3729, 'an entry without an operation is one too', { cleanUps: 1 });
put('refused-bare-header', cat(refused(4089, 371, 4096), cleans(9), cleans(9), cleans(9)), 'repaired', 4089, 'nothing but the half entry\'s header, up to the mark', { cleanUps: 3 });
{
  const first = piece(BLOCK - 3000 - 7, FIRST, 0x62); const last = piece(4200, LAST, 0x62).subarray(0, 4096);
  put('refused-over-two-blocks', cat(piece(3000 - 7, FULL), first, last, cleans(5), cleans(3)), 'repaired', 3000, 'the half entry\'s first piece is whole: it goes too', { cleanUps: 2 });
}
{
  const first = piece(BLOCK - 3000 - 7, FIRST, 0x62); const before = cat(piece(3000 - 7, FULL), first);
  for (const n of [1, 2]) put(`refused-second-part-${n}`, cat(before, cleans(5), n > 1 ? cleans(3) : a.subarray(0, 0)), 'repaired', 3000, 'refused exactly at the border between two blocks: the first piece whole, the second missing', { cleanUps: n });
  put('almost-other-second-part', cat(before, saved(300), cleans(5)), 'bad', BLOCK + saved(300).length + cleans(5).length, 'the same with a save behind the border', { why: 'other' });
  const early = cat(piece(3000 - 7, FULL), piece(500, FIRST, 0x62), cleans(5));
  put('almost-grid-second-part', early, 'bad', early.length, 'a first piece that ends before the border, a clean-up right behind it', { why: 'grid' });
}
const almost = (why, name, x, note) => put(name, x, 'bad', x.length, note, { why });
{ // An entry of clean-ups larger than a block, at a border: the reader reports its length, not a missing second part.
  const large = cleans(1900); const edge = piece(BLOCK - 7, FULL);
  almost('header', 'almost-second-part-at-start', cat(large, cleans(5)), 'at the very start of the file: nothing before it, nothing to cut to');
  almost('header', 'almost-second-part-none-open', cat(edge, large, cleans(5)), 'a whole record up to the border: none is open');
  almost('header', 'almost-second-part-other-reason', cat(piece(3000 - 7, FULL), piece(BLOCK - 3000 - 7, FIRST, 0x62), large, cleans(5)), 'a record is open at the border, but the damage reported there is another');
  const x = cat(piece(3000 - 7, FULL), piece(4096 - 3000 - 7, FIRST, 0x62), cleans(5));
  almost('grid', 'almost-grid-second-part-at-mark', x, 'a first piece that ends at a multiple of 4,096 that is no border, a clean-up right behind it');
}
almost('header', 'almost-header', cat(refused(4090, 371, 4096), cleans(9), cleans(9), cleans(9)), '6 of the half entry\'s 7 header bytes');
almost('grid', 'almost-grid', cat(refused(3700, 371, 4000), cleans(5)), 'the half entry does not end at a multiple of 4,096');
almost('grid', 'almost-grid-bare-header', cat(refused(4000, 371, 4007), cleans(9), cleans(9), cleans(9)), 'the same with its header alone, as a forced stop leaves it');
almost('whole', 'almost-whole', cat(piece(3700 - 7, FULL), broken(piece(396 - 7, FULL), 50), cleans(5)), 'the damaged entry is not cut short, it ends at the mark');
{
  const x = cat(refused(3700, 371, 4000), saved(300), saved(200));
  almost('between', 'almost-between', cat(x, saved(8192 - x.length - saved(4000).length + 4000), cleans(5), cleans(3)), 'whole saves behind the half entry; the last one ends at a multiple of 4,096, then only clean-ups');
}
almost('gap', 'almost-gap', cat(half371, cleans(5), a.subarray(0, 40)), 'the clean-ups do not run to the last byte');
almost('other', 'almost-other-save', cat(half371, cleans(5), saved(100)), 'a save behind them');
almost('other', 'almost-other-key', cat(half371, entry(batch([noteKey(9, 1)], [Buffer.from([0, 1, 1, 1, 5])]))), 'an entry that also deletes a key of the person\'s');
{ // L2r (bd med-4kmt.28): the engine's "this save is undone", alone in its entry. The same with anything else is none.
  const mark = markKey(1887); const undone = entry(batch([mark, UNDONE])); const gone = entry(batch([mark]));
  const key = Buffer.from([0, 1, 1, 1, 5]); const undo = [[key, Buffer.from('before')], [noteKey(9, 1)], [noteKey(9, 2)]];
  put('refused-undone', cat(half371, undone, gone), 'repaired', 3729, 'the mark that a save is undone, then its delete', { cleanUps: 2 });
  put('refused-undone-last', cat(half371, undone), 'repaired', 3729, 'the mark is the last entry, its delete never came', { cleanUps: 1 });
  {
    const before = cat(entry(batch(...undo)), piece(500, FULL)); const x = cat(before, refused(3729 - before.length, 371, 4096 - before.length), undone);
    put('refused-undone-undo-before', x, 'repaired', 3729, 'the undo itself went through whole before the half entry', { cleanUps: 1 });
  }
  const mixed = entry(batch(...undo, [mark, UNDONE]));
  for (const [name, x, note] of [
    ['empty', entry(batch([mark, Buffer.alloc(0)])), 'the mark with an empty value, as a commit writes it'],
    ['zero', entry(batch([mark, Buffer.from([0x10, 0])])), 'the mark with the value 10 00'],
    ['longer', entry(batch([mark, Buffer.from([0x10, 1, 0])])), 'the mark with one more byte in the value'],
    ['second', entry(batch([mark, UNDONE], [noteKey(9, 1)])), 'a second operation in the mark\'s entry'],
    ['note', entry(batch([noteKey(9, 1), UNDONE])), 'the mark\'s value under a note\'s key'],
    ['key', entry(batch([cat(mark, Buffer.from([0])), UNDONE])), 'one more byte behind the mark\'s number'],
    ['undo', mixed, 'the mark in one entry with the undo writes: not this rule, set aside'],
  ]) almost('other', `almost-other-mark-${name}`, cat(half371, x, gone), note);
  const half = refused(3729, 2000, 4096); // claims more than the file has, as the real one does
  put('behind-undone', cat(half, undone, gone), 'unfinished', 3729, 'the mark and its delete behind an unfinished end: cut as any');
  leave('behind-undone-commit', cat(half, entry(batch([mark, Buffer.alloc(0)])), gone), 'behind', 'a commit\'s mark there');
  leave('behind-undone-undo', cat(half, mixed, gone), 'behind', 'the mark in one entry with the undo writes there');
}
leave('behind-save', cat(refused(3729, 2000, 4096), saved(300), cleans(5)), 'behind', 'the half entry claims more than the file has, so the engine would open it, without the save behind');
put('behind-clean-ups', cat(refused(3729, 2000, 4096), cleans(5), cleans(3)), 'unfinished', 3729, 'the same with only clean-ups behind: cut as any unfinished end');
{ // The writer counts the refused bytes as written, so its blocks end earlier than the file's: an entry behind can be split anywhere.
  const pieces = (x, at) => { const p = x.subarray(7); return [[p.subarray(0, at), FIRST], [p.subarray(at), LAST]].map(([y, type]) => { const z = cat(piece(0, type), y); z.writeUInt16LE(y.length, 4); z.writeUInt32LE(mask(crc32c(z, 6, z.length)), 0); return z; }); };
  const half = refused(24500, 5500, 24576);
  const split = pieces(saved(4096 - 14 - (saved(4000).length - 7 - 4000)), 2769); // its first piece ends where the writer's block does
  const chain = (n) => cat(...Array.from({ length: n }, () => cleans(5)));
  assert.equal(half.length + cat(...split).length, 28672);
  almost('between', 'almost-between-split-save', cat(half, ...split, chain(15)), 'a save in two pieces between the half entry and the clean-ups');
  almost('between', 'almost-between-one-piece', cat(half, split[0], piece(28672 - 24576 - split[0].length - 7, MIDDLE), chain(15)), 'pieces there that make no whole entry');
  put('behind-split-save', cat(half, ...split, cleans(5)), 'unfinished', 24500, 'the end only unfinished, the save behind it in two pieces: not seen, a named limit');
  // With the mark there (bd med-4kmt.28) such a piece counts: 1.0 kept these too, taking the mark itself for a save.
  const undone = entry(batch([markKey(1887), UNDONE]));
  leave('behind-undone-split-save', cat(half, ...split, undone), 'behind', 'the same save in two pieces, then the mark that another one is undone');
  leave('behind-undone-last-piece', cat(half, split[1], undone), 'behind', 'only the last piece of a save, its start lost in the half entry, then the mark');
  const type = Buffer.from(half371); type[3729 + 6] = 9;
  almost('header', 'almost-header-type', cat(type, cleans(5)), 'the half entry has a type that LevelDB never writes');
  const long = cat(refused(3729, 371, 4096), ...Array.from({ length: 300 }, () => cleans(5))); long.writeUInt16LE(BLOCK - 3729 - 6, 3729 + 4);
  almost('header', 'almost-header-length', long, 'the half entry claims one byte more than its block has');
}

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
const idOf = (x, bad) => createHash('sha256').update(bad ? x.subarray(-4096) : x).digest('hex');
for (const c of JSON.parse(readFileSync(join(OUT, 'cases.json'))).filter((x) => x.file.startsWith('real-'))) {
  const x = readFileSync(join(OUT, c.file)); const what = c.file.match(/^real-(.*)-\d+\.bin$/)[1];
  seen.add(idOf(x, parseLog(x).bad)); count[what] = (count[what] || 0) + 1;
  const d = decide(x);
  put(c.file.replace('.bin', ''), x, c.kind, c.keep, c.note, { why: d.why ?? undefined, cleanUps: c.cleanUps });
}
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
  const { kind, cleanUps } = /MANIFEST/.test(n) ? { kind: p.bad ? 'bad' : p.tail } : decide(whole);
  let x = tail(whole, 1, p.bad ? p.bad.off : p.good);
  if (p.bad) x = x.subarray(0, Math.min(x.length, 2 * BLOCK));
  const id = idOf(x, p.bad);
  const what = `${/MANIFEST/.test(n) ? 'manifest' : 'log'}-${kind}${kind === 'unfinished' && cleanUps ? '-clean-ups' : ''}`;
  if (seen.has(id) || x.length > 4 * BLOCK || (count[what] || 0) >= 8) continue;
  // The end of the real file, and with it the answer, must survive the shortening.
  const q = parseLog(x); const now = decide(x);
  if (now.kind !== kind) continue;
  if (kind === 'unfinished') assert.equal(whole.length - p.good, x.length - q.good);
  seen.add(id); count[what] = (count[what] || 0) + 1;
  put(`real-${what}-${count[what]}`, x, kind, now.keep, x.length === whole.length ? 'the whole file' : 'its last blocks (the first piece may be marked as a whole record)', { why: now.why ?? undefined, cleanUps: kind === 'repaired' ? now.cleanUps : undefined });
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
