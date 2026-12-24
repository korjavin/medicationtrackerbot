// A refused write simulated: writer as log_writer.cc (counts the refused entry as fully written), file stops at a 4096 border,
// then 1 to 3 entries go through. What does the engine's reader (log_reader.cc, transcribed) say, and what our rule (parseLog)?
import assert from 'node:assert';
import { parseLog, crc32c, mask } from './leveldb-log.mjs';
const B = 32768; let a = 7; const rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
export function engine(b) { // reports and whole records, as the reader gives them
  const reports = []; const recs = []; let pos = 0, buf = Buffer.alloc(0), eof = false;
  const phys = () => { for (;;) {
    if (buf.length < 7) { if (eof) return ['eof']; buf = b.subarray(pos, pos + B); pos += buf.length; if (buf.length < B) eof = true; continue; }
    const len = buf.readUInt16LE(4); const type = buf[6];
    if (7 + len > buf.length) { buf = Buffer.alloc(0); if (!eof) { reports.push('bad record length'); return ['badrec']; } return ['eof']; }
    if (type === 0 && len === 0) { buf = Buffer.alloc(0); return ['badrec']; }
    if (mask(crc32c(buf, 6, 7 + len)) !== buf.readUInt32LE(0)) { reports.push('checksum mismatch'); buf = Buffer.alloc(0); return ['badrec']; }
    const f = buf.subarray(7, 7 + len); buf = buf.subarray(7 + len); return [type, f];
  } };
  let inF = false; let scratch = [];
  for (;;) { const [t, f] = phys(); const some = scratch.some((x) => x.length);
    if (t === 'eof') return { reports, recs };
    if (t === 1) { if (inF && some) reports.push('partial(1)'); recs.push(f); inF = false; scratch = []; }
    else if (t === 2) { if (inF && some) reports.push('partial(2)'); scratch = [f]; inF = true; }
    else if (t === 3) { if (!inF) reports.push('missing start(1)'); else scratch.push(f); }
    else if (t === 4) { if (!inF) reports.push('missing start(2)'); else { recs.push(Buffer.concat([...scratch, f])); inF = false; scratch = []; } }
    else if (t === 'badrec') { if (inF) { reports.push('error in middle'); inF = false; scratch = []; } }
    else { reports.push(`unknown type ${t}`); inF = false; scratch = []; }
  }
}
const writer = (offset0) => { let bo = offset0; return (payload) => { const out = []; let p = 0; let begin = true; do { const left = B - bo; if (left < 7) { out.push(Buffer.alloc(left)); bo = 0; } const n = Math.min(payload.length - p, B - bo - 7); const end = n === payload.length - p; const x = Buffer.alloc(7 + n); payload.copy(x, 7, p, p + n); x.writeUInt16LE(n, 4); x[6] = begin && end ? 1 : begin ? 2 : end ? 4 : 3; x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); out.push(x); bo += x.length; p += n; begin = false; } while (p < payload.length); return Buffer.concat(out); }; };
const bytes = (n) => { const x = Buffer.alloc(n); for (let i = 0; i < n; i++) x[i] = rnd() * 256; return x; };
const sizes = [562, 371, 98]; const res = {}; const examples = {};
{ const w = writer(0); const all = Buffer.concat([98, 40000, 5].map((n) => w(bytes(n)))); const e = engine(all); assert.deepEqual([e.reports.length, e.recs.length, parseLog(all).bad, parseLog(all).tail], [0, 3, null, 'clean']); }
// Fixed shapes the engine opens without a word. `rule` must not be "bad" for them once the rule is changed.
{
  const rec = (type, payload) => { const x = Buffer.alloc(7 + payload.length); payload.copy(x, 7); x.writeUInt16LE(payload.length, 4); x[6] = type; x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0); return x; };
  const full = rec(1, bytes(B - 14)); const none = Buffer.alloc(0); const claims = rec(1, bytes(50)); claims.writeUInt16LE(60000, 4);
  const shapes = {
    'empty first piece at the end of a block, then a whole record': [full, rec(2, none), rec(1, bytes(100))],
    'empty first piece at the end of a block, then a first and a last piece': [full, rec(2, none), rec(2, bytes(B - 7)), rec(4, bytes(100))],
    'last block: a header that claims more bytes than the file has': [rec(1, bytes(100)), claims],
    'the same with an unknown type': [rec(1, bytes(100)), Buffer.concat([bytes(4), Buffer.from([0x60, 0xea, 115]), bytes(40)])],
  };
  for (const [name, parts] of Object.entries(shapes)) {
    const b = Buffer.concat(parts); const e = engine(b); const r = parseLog(b);
    assert.deepEqual(e.reports, [], name);
    console.log(`${name}: engine opens silently with ${e.recs.length} records | rule: ${r.bad ? `bad (${r.bad.why})` : r.tail}`);
  }
}
const N = Number(process.argv[2]) || 200000;
for (let i = 0; i < N; i++) {
  const w = writer(0); const parts = []; let len = 0; let k = Math.floor(rnd() * 3); const stop = 4096 * (1 + Math.floor(rnd() * 24)); let hit = null; const head = rnd() < 0.5 ? bytes(1 + Math.floor(rnd() * 3000)) : null; if (head) { const x = w(head); parts.push(x); len += x.length; }
  while (hit === null) { const x = w(bytes(sizes[k % 3] + (rnd() < 0.2 ? 1 : 0))); if (len + x.length > stop) { parts.push(x.subarray(0, Math.max(0, stop - len))); hit = k % 3; } else { parts.push(x); len += x.length; } k++; }
  const before = Buffer.concat(parts); const whole = engine(before).recs.length; const behind = 1 + Math.floor(rnd() * 3); const later = []; for (let j = 0; j < behind; j++) { later.push(w(bytes(sizes[k % 3]))); k++; }
  const b = Buffer.concat([before, ...later]); const e = engine(b); const r = parseLog(b);
  const ours = r.bad ? 'bad' : r.tail === 'unfinished' ? 'cut' : 'clean'; const said = e.reports.length ? 'reports damage' : 'opens silently'; const key = `${behind} behind | rule: ${ours} | engine: ${said}${ours === 'bad' && !e.reports.length ? ` (${r.bad.why})` : ''}`;
  res[key] = (res[key] || 0) + 1;
  if (ours === 'bad' && !e.reports.length) examples[r.bad.why] ||= { stop, size: b.length, badAt: r.bad.off, wholeBefore: whole, engineReads: e.recs.length, behind };
  if (ours === 'clean' && e.reports.length) examples.cleanButDamage = { size: b.length };
}
const total = (f) => Object.entries(res).filter(([k]) => f(k)).reduce((s, [, v]) => s + v, 0);
console.log(N, res, examples, { badAndDamage: total((k) => /rule: bad/.test(k) && /reports/.test(k)), badButOpens: total((k) => /rule: bad/.test(k) && /silently/.test(k)), notBadButDamage: total((k) => !/rule: bad/.test(k) && /reports/.test(k)) });
