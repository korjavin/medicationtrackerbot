// THROWAWAY (bd med-4kmt.13): one fault at a time in the log cut, the unit tests, undo. Never merge.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
const dir = 'app/src/main/java/com/example/medtracker/';
const CUT = `${dir}LogCut.kt`, DIAG = `${dir}Diag.kt`;
const exists = `        if (file.exists()) cut(file) else "no-file"`;
const held = `            if (held == null) return "in-use"\n`;
const both = `said(c, "log", t0, guarded { DebugHooks.logCut(c); cutIn(dir) }) to cutManifest(dir)`;
const close = `try { ch.close() } catch (_: Throwable) {}`;
const FAULTS = [
  ['none', CUT, '', ''],
  ['1 a MANIFEST that CURRENT does not name is cut too', CUT, exists, `        dir.list()!!.filter { it.startsWith("MANIFEST-0") && it != name }.forEach { cut(File(dir, it)) }\n${exists}`],
  ['2 a path in CURRENT is accepted', CUT, `Regex("(MANIFEST-[0-9]+)\\n")`, `Regex("((?:.*/)?MANIFEST-[0-9]+)\\n")`],
  ['3 the cut goes on although another process has the lock', CUT, held, ''],
  ['4 LOCK is made when it is missing', CUT, `        if (!lock.exists()) return "no-lock" // no engine has opened this database\n`, `        lock.createNewFile()\n`],
  ['5 LOCK is not released', CUT, `        } finally {\n            ${close}\n`, `        } finally {\n`],
  ['6 an error at the log stops the MANIFEST', CUT, both, `guarded { DebugHooks.logCut(c); cutIn(dir) }.let { k -> if (k.startsWith("error")) return k; said(c, "log", t0, k) to cutManifest(dir) }`],
  ['7 an error at the MANIFEST is not caught at its place', CUT, `fun cutManifest(dir: File): String = guarded {`, `fun cutManifest(dir: File): String = plain {`, `    private fun guarded(f`, `    private fun plain(f: () -> String) = f()\n    private fun guarded(f`, 'return@guarded', 'return@plain'],
  ['8 the lock is let go between the two cuts', CUT, both, both.replace('to cutManifest(dir)', 'to run { ch.close(); cutManifest(dir) }')],
  ['9 opening LOCK empties it', CUT, `FileChannel.open(lock.toPath(), StandardOpenOption.WRITE)`, `FileChannel.open(lock.toPath(), StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING)`],
  ['10 a later call opens and closes LOCK', CUT, `        if (done) return\n`, `        if (done) { runCatching { FileChannel.open(File(File(c.dataDir, DIR), "LOCK").toPath(), StandardOpenOption.WRITE).close() }; return }\n`],
  ['11 other code names LOCK', DIAG, `    const val CAP = 200\n`, `    const val CAP = 200\n    fun peek(d: java.io.File) = java.io.File(d, "LOCK").exists()\n`],
  ['12 a failed shortening is reported as a cut', CUT, `            ch.truncate(s.good)\n`, `            runCatching { ch.truncate(s.good) }\n`],
  ['13 the clock starts behind the lock', CUT, both, both.replace('t0,', 'SystemClock.elapsedRealtime(),')],
  ['14 every no-folder line is kept', DIAG, `(?:not-needed|no-folder)`, `(?:not-needed)`],
  ['15 a clean MANIFEST replaces the clean line of the log', DIAG, `((?:log|manifest) cut clean|`, `(?:log|manifest) (cut clean|`],
  ['16 an error before the log is read is not caught at its place', CUT, both, both.replace('guarded {', 'run {')],
];
const results = 'app/build/test-results/testDebugUnitTest';
const said = [];
for (const [name, file, ...pairs] of FAULTS) {
  const was = readFileSync(file, 'utf8');
  let s = was;
  for (let i = 0; i < pairs.length; i += 2) {
    if (!pairs[i]) continue;
    if (!s.includes(pairs[i])) throw new Error(`${name}: not found: ${pairs[i]}`);
    s = s.replaceAll(pairs[i], () => pairs[i + 1]);
  }
  if (name !== 'none' && s === was) throw new Error(`${name}: nothing changed`);
  if (process.argv[2] === 'dry') continue;
  writeFileSync(file, s);
  rmSync(results, { recursive: true, force: true });
  const r = spawnSync('gradle', ['testDebugUnitTest', '--tests', '*LogCutTest', '--tests', '*DiagTest'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  writeFileSync(file, was);
  let ran = 0;
  const failed = [];
  if (existsSync(results)) for (const f of readdirSync(results).filter((x) => x.endsWith('.xml'))) {
    for (const c of readFileSync(`${results}/${f}`, 'utf8').split('<testcase ').slice(1)) {
      ran++;
      const m = c.match(/<failure message="([^"]*)"/);
      if (/<failure/.test(c)) failed.push(`${c.match(/name="([^"]*)"/)[1]}: ${(m?.[1] ?? '').replace(/\s+/g, ' ').slice(0, 170)}`);
    }
  }
  if (!ran) console.log((r.stdout + r.stderr).split('\n').filter((l) => /^e: |went wrong|error:/.test(l)).slice(0, 8).join('\n'));
  said.push(`FAULT ${name}: ${ran ? `${failed.length} of ${ran} failed` : 'NOT BUILT'}`, ...failed.map((x) => `FAULT    - ${x}`));
  console.log(said.slice(-1 - failed.length).join('\n'));
}
console.log(`FAULT done, source back: ${execFileSync('git', ['status', '--short', 'app/src'], { encoding: 'utf8' }).trim() || 'yes'}`);
process.exit(process.argv[2] === 'dry' ? 0 : 1); // red on purpose: this branch must never be merged
