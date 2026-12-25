// The cut's rule (leveldb-log.mjs) against the engine's reader (bd med-4kmt.22, acceptance 1a): bad exactly where the
// reader reports damage, which makes Chromium delete the database. node android/qa/leveldb-refused.mjs [number of logs]
// 1. The test files. 2. Refused writes: the writer as in LevelDB's log_writer.cc counts the refused record as written, the
// file stops at a 4096 border, then 1 to 3 records go through. 3. The same with what the app and the engine write, saves and
// clean-ups, stopped at a 4096 border or anywhere: what the shell then does with them (decide, med-4kmt.24). 4. Logs of random pieces.
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { batch, crc32c, decide, entriesBehind, markKey, mask, noteKey, parseLog, repairSize, UNDONE } from './leveldb-log.mjs';

const BLOCK = 32768;
let seed = 7;
const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const below = (n) => Math.floor(random() * n);
const bytes = (n) => { const x = Buffer.alloc(n); for (let i = 0; i < n; i++) x[i] = below(256); return x; };
const piece = (payload, type) => {
  const x = Buffer.concat([Buffer.alloc(7), payload]);
  x.writeUInt16LE(payload.length, 4); x[6] = type;
  x.writeUInt32LE(mask(crc32c(x, 6, x.length)), 0);
  return x;
};

/** ReadRecord and ReadPhysicalRecord of db/log_reader.cc, copied branch by branch: what it reports, and how many records it gives. */
export function engine(file) {
  const reports = [];
  let records = 0; let pos = 0; let buf = Buffer.alloc(0); let eof = false; let length = 0;
  const physical = () => {
    for (;;) {
      if (buf.length < 7) {
        if (eof) return 'eof';
        buf = file.subarray(pos, pos + BLOCK);
        pos += buf.length;
        eof = buf.length < BLOCK;
        continue;
      }
      const all = buf;
      buf = Buffer.alloc(0);
      length = all.readUInt16LE(4);
      if (7 + length > all.length) {
        if (eof) return 'eof';
        reports.push('bad record length');
        return 'bad';
      }
      if (all[6] === 0 && length === 0) return 'bad'; // zeros: nothing reported here
      if (mask(crc32c(all, 6, 7 + length)) !== all.readUInt32LE(0)) { reports.push('checksum mismatch'); return 'bad'; }
      buf = all.subarray(7 + length);
      // log_reader.h: kEof is 5 and kBadRecord 6, and the file's own type byte is returned as it is.
      return { 5: 'eof', 6: 'bad' }[all[6]] ?? all[6];
    }
  };
  let inRecord = false; let scratch = 0;
  for (;;) {
    const type = physical();
    if (type === 'eof') return { reports, records };
    if (type === 1 || type === 2) {
      if (inRecord && scratch) reports.push('partial record without end');
      inRecord = type === 2;
      scratch = inRecord ? length : 0;
      if (!inRecord) records++;
    } else if (type === 3 || type === 4) {
      if (!inRecord) reports.push('missing start of fragmented record');
      else { scratch += length; if (type === 4) { inRecord = false; records++; } }
    } else {
      if (type !== 'bad') reports.push(`unknown record type ${type}`);
      else if (inRecord) reports.push('error in middle of record');
      inRecord = false; scratch = 0;
    }
  }
}

if (process.argv[1]?.endsWith('leveldb-refused.mjs')) {
  /** db/log_writer.cc: every call gives the bytes of one record, whatever became of those before. */
  const writer = () => {
    let at = 0;
    return (payload) => {
      const out = [];
      let done = 0;
      do {
        if (BLOCK - at < 7) { if (at < BLOCK) out.push(Buffer.alloc(BLOCK - at)); at = 0; }
        const n = Math.min(payload.length - done, BLOCK - at - 7);
        const last = n === payload.length - done;
        out.push(piece(payload.subarray(done, done + n), done || out.at(-1)?.[6] === 2 ? (last ? 4 : 3) : (last ? 1 : 2)));
        at += 7 + n; done += n;
      } while (done < payload.length);
      return Buffer.concat(out);
    };
  };

  const seen = new Set();
  let badAndReports = 0; let badButOpens = 0; let notBadButReports = 0; let neither = 0;
  const check = (log, name) => {
    const { bad } = parseLog(log); const { reports, records } = engine(log);
    const keep = repairSize(log); // what the cut leaves gives the reader every record it gave before
    if (keep !== null) assert.deepEqual(engine(log.subarray(0, keep)), { reports: [], records }, name);
    seen.add(createHash('md5').update(log).digest('base64'));
    if (bad && reports.length) badAndReports++; else if (bad) badButOpens++; else if (reports.length) notBadButReports++; else neither++;
    if (Boolean(bad) !== reports.length > 0) console.log(name ?? 'a random log', log.length, bad, reports);
  };
  const say = (what) => {
    console.log(what, { different: seen.size, badAndReports, neither, badButOpens, notBadButDamage: notBadButReports });
    assert.deepEqual([badButOpens, notBadButReports], [0, 0]);
    assert.ok(badAndReports && neither);
    seen.clear(); badAndReports = neither = 0;
  };

  const dir = new URL('../app/src/test/resources/leveldb-log/', import.meta.url);
  for (const { file, kind, keep, why } of JSON.parse(readFileSync(new URL('cases.json', dir)))) {
    const x = readFileSync(new URL(file, dir)); const d = decide(x);
    check(x, file);
    assert.deepEqual([d.kind, d.keep, d.why], [kind, keep, why ?? null], file);
  }
  say('test files');

  const N = Number(process.argv[2]) || 40_000;
  const SIZES = [562, 371, 98]; // one save of the app: the record, its index and commit, the engine's clean-up
  {
    const write = writer();
    assert.deepEqual(engine(Buffer.concat([98, 40000, 0, 5].map((n) => write(bytes(n))))), { reports: [], records: 4 });
  }
  for (let i = 0; i < N; i++) {
    const write = writer(); const parts = []; const stop = 4096 * (1 + below(24));
    let size = 0; let k = below(3); let refused = false;
    if (below(2)) { parts.push(write(bytes(1 + below(3000)))); size = parts[0].length; }
    while (!refused) {
      const x = write(bytes(SIZES[k++ % 3] + (below(5) ? 0 : 1)));
      refused = size + x.length > stop;
      parts.push(refused ? x.subarray(0, Math.max(0, stop - size)) : x);
      size += x.length;
    }
    for (let j = 1 + below(3); j; j--) parts.push(write(bytes(SIZES[k++ % 3])));
    check(Buffer.concat(parts));
  }
  say('refused writes');

  {
    const done = { repaired: 0, behind: 0, unfinished: 0, clean: 0, bad: 0 }; const almost = {}; let secondParts = 0; let splitOnly = 0;
    // Also the mark that a save is undone (L2r, med-4kmt.28), and what only looks like it: a commit's mark, or with an undo write.
    const mark = () => markKey(128 + below(16_000));
    const clean = () => (below(6) ? batch(...Array.from({ length: below(30) ? below(7) : below(200) }, (_, i) => [noteKey(below(128), i)])) : batch([mark(), UNDONE]));
    const save = () => (below(6) ? null : [batch([mark(), Buffer.alloc(0)]), batch([bytes(9), bytes(30)], [mark(), UNDONE])][below(2)]) ?? batch(...Array.from({ length: 1 + below(3) }, () => [bytes(5 + below(30)), bytes(below(12) ? below(400) : below(9000))]));
    /** The zeros a block's end needs before an entry that is in one piece; null when it is split. */
    const pad = (x) => [0, 1, 2, 3, 4, 5, 6].find((k) => x.subarray(0, k).every((y) => !y) && x[k + 6] === 1 && k + 7 + x.readUInt16LE(k + 4) === x.length) ?? null;
    for (let i = 0; i < N; i++) {
      const write = writer(); const parts = []; let size = 0;
      const start = 1 + below(70_000);
      while (size < start) { const x = write(below(3) ? save() : clean()); parts.push(x); size += x.length; }
      const before = parts.length;
      const refused = write(below(2) ? save() : clean());
      const next = Math.ceil((size + 1) / 4096) * 4096;
      const stop = below(4) && next < size + refused.length ? next : size + below(refused.length);
      parts.push(refused.subarray(0, stop - size));
      const onlyClean = below(2); const kinds = [];
      for (let j = below(5); j; j--) {
        const cleanUp = Boolean(onlyClean || below(2));
        const what = cleanUp ? clean() : save(); const x = write(what);
        parts.push(x); kinds.push({ cleanUp, undone: cleanUp && what[12] === 1, whole: pad(x) !== null, close: pad(x) === 0 });
      }
      const log = Buffer.concat(parts);
      check(log);
      const d = decide(log); const { bad, at } = parseLog(log);
      done[d.kind]++;
      if (d.why) almost[d.why] = (almost[d.why] || 0) + 1;
      // A half entry's own bytes never look like a whole one here: what is found is what was put there, in one piece each.
      const whole = kinds.filter((k) => k.whole);
      const allClean = kinds.length > 0 && kinds.every((k) => k.cleanUp && k.close);
      const say = `${i}: ${JSON.stringify(d)} ${JSON.stringify({ size, stop, at, kinds, bad })}`;
      if (at < stop) assert.equal(entriesBehind(log, at).length, whole.length, say);
      if (d.kind === 'repaired') {
        assert.ok(bad && allClean && stop % 4096 === 0 && d.cleanUps === kinds.length, say);
        assert.ok(at < stop ? stop - at >= 7 : stop % BLOCK === 0 && d.keep < at && bad.why === 'partial record without end', say);
        const left = log.subarray(0, d.keep);
        assert.equal(d.keep, parts.slice(0, before).reduce((n, x) => n + x.length, 0), say); // the refused entry gone, all of it
        assert.deepEqual(engine(left), { reports: [], records: before }, say);
        assert.equal(decide(left).kind, 'clean', say);
      } else if (bad && allClean && stop % 4096 === 0 && pad(refused) !== null && stop - size >= 7 + pad(refused)) assert.fail(`not repaired: ${say}`);
      else if (bad && allClean && pad(refused) === null && stop % BLOCK === 0 && stop < size + refused.length) assert.fail(`the second part missing, not repaired: ${say}`);
      if (d.kind === 'repaired' && at === stop) secondParts++;
      // No whole save behind the half entry is ever cut off, nor a split entry next to the mark that a save is undone.
      const save1 = whole.some((k) => !k.cleanUp); const split = whole.some((k) => k.undone) && whole.length < kinds.length;
      if (d.kind === 'behind') { assert.ok(!bad && (save1 || split), say); if (!save1) splitOnly++; }
      if ((save1 || split) && at <= stop) assert.ok(d.kind === 'behind' || d.kind === 'bad', say);
    }
    say('refused saves and clean-ups');
    console.log('what the shell does with them', done, 'of the repaired, second part missing:', secondParts, 'behind for a split entry next to the mark:', splitOnly, 'almost', almost);
    assert.ok(done.repaired && done.behind && done.unfinished && done.bad && splitOnly);
  }

  const TYPES = [1, 1, 1, 2, 2, 3, 4, 4, 0, 5, 6, 7, 200];
  for (let i = 0; i < N; i++) {
    const parts = []; let size = 0;
    for (let k = 1 + below(6); k; k--) {
      let left = BLOCK - (size % BLOCK);
      if (left < 7) { parts.push(Buffer.alloc(left)); size += left; left = BLOCK; }
      const what = below(20); const type = TYPES[below(TYPES.length)];
      let p = piece(bytes(Math.min(left - 7, [0, 0, 1, 20, 50][below(5)])), type);
      if (what < 4) p = piece(Buffer.alloc(Math.max(0, left - 7 - [0, 3, 6, 7, 8][below(5)]), 97), type); // up to the block's end
      else if (what === 4) p = Buffer.alloc(below(3) ? left : Math.min(left, 1 + below(60)));
      else if (what === 5) p.writeUInt16LE(below(65536), 4);
      if (what > 5 && !below(12)) p[0] ^= 1;
      parts.push(p); size += p.length;
    }
    const log = Buffer.concat(parts);
    check(below(3) ? log : log.subarray(0, log.length - below(Math.min(log.length, 60))));
  }
  say('random pieces');
}
