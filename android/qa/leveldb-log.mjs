// med-4kmt.1, throwaway: read a LevelDB log or MANIFEST the way db/log_reader.cc does.
// tail 'unfinished' = a half record at the end, which the reader takes for a normal end of file;
// bad = what it reports as corruption, which makes Chromium delete the whole database.
const TABLE = Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c >>> 0;
});
const crc32c = (b, from, to) => {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const mask = (c) => ((((c >>> 15) | (c << 17)) >>> 0) + 0xa282ead8) >>> 0;
const BLOCK = 32768;

export function parseLog(b) {
  const r = { size: b.length, records: 0, tail: 'clean', why: null, last: null, bad: null };
  let inRecord = false;
  for (let off = 0; off < b.length;) {
    const left = BLOCK - (off % BLOCK);
    if (left < 7) { off += left; continue; }
    if (b.length - off < 7) { r.tail = 'unfinished'; r.why = `header cut at ${off}`; return r; }
    const len = b.readUInt16LE(off + 4);
    const type = b[off + 6];
    if (type === 0 && len === 0) { off += left; continue; }
    const end = off + 7 + len;
    if (end > off - (off % BLOCK) + BLOCK) { r.bad = { off, why: 'bad record length' }; return r; }
    if (end > b.length) { r.tail = 'unfinished'; r.why = `payload cut: record at ${off} wants ${len}, has ${b.length - off - 7}`; return r; }
    if (mask(crc32c(b, off + 6, end)) !== b.readUInt32LE(off)) { r.bad = { off, why: 'checksum mismatch' }; return r; }
    if (type <= 2 && inRecord) { r.bad = { off, why: 'partial record without end' }; return r; }
    if (type > 2 && !inRecord) { r.bad = { off, why: 'missing start of fragmented record' }; return r; }
    inRecord = type === 2 || type === 3;
    r.records++;
    r.last = { off, len };
    off = end;
  }
  if (inRecord) { r.tail = 'unfinished'; r.why = 'fragmented record without its last part'; }
  return r;
}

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
  console.log('ok');
}
