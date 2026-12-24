// The cut of the database log (bd med-4kmt.13, docs/android.md → The cut of the database log;
// testscenarios/android/records-survive-force-stop.yaml). Dispatch alone, on API 34 (WebView 113) and
// 35 (WebView 124). A broadcast to our boot receiver starts the process, and with it the cut, but no
// WebView: what the cut does to the folder is seen before the engine touches it.
// 1. A log with a clean end: no byte in the folder changes.
// 2. Half a piece behind it and behind the MANIFEST, by hand: gone, the rest unchanged; a save and two more starts keep every record.
// 3. The forced throw and out-of-memory (files/wgQALogCut): the app starts, one line each.
// 4. results.logCut.ms: how long the cut took over a log of 4 and of 32 MB, the disk cache dropped.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32c, mask } from '../leveldb-log.mjs';
import { expect, makePhone, median } from '../local-state-lib.mjs';

export const retry = false;
const TRIES = 5;

export default async function logCut(ctx) {
  const { shell, pkg, sleep } = ctx;
  const phone = makePhone(ctx);
  const r = (ctx.results.logCut = { api: await shell('getprop ro.build.version.sdk'), lines: [], ms: {} });
  /** With their times: a clean line replaces the one before it, so a new line is one with a new time. */
  const lines = async (file = 'log') => (await shell(`cat /data/data/${pkg}/shared_prefs/diag.xml 2>/dev/null; true`)).split(/\n|&#10;/).map((l) => l.match(/[\dT:.-]+Z shell (log|manifest) cut [^<]*/)?.[0].trim()).filter((l) => l?.includes(`shell ${file} cut `));
  /** The MANIFEST's part of the last start; its line is written after the log's. */
  const manifestLine = async (want) => {
    let line;
    for (let i = 0; i < 20 && !want.test(line); i++) { if (i) await sleep(500); line = (await lines('manifest')).at(-1) ?? ''; }
    expect(want.test(line), `MANIFEST: ${line}`);
    r.lines.push(line.replace(/^\S+ /, ''));
  };
  const folder = () => shell(`cd ${phone.leveldb} && md5sum * && stat -c '%n %s %Y' *`);
  /** `fn` starts the process: exactly one new line, and that line. */
  const oneLine = async (fn) => {
    await phone.stop();
    await sleep(1000);
    const before = await lines();
    const added = async () => (await lines()).filter((l) => !before.includes(l));
    await fn();
    for (let i = 0; i < 40 && !(await added()).length; i++) await sleep(500);
    const now = await added();
    expect(now.length === 1, `${now.length} lines from one start: ${JSON.stringify(now)}`);
    const line = now[0].replace(/^\S+ /, '');
    r.lines.push(line);
    ctx.log(line);
    return line;
  };
  const cutOnly = () => oneLine(() => shell(`am broadcast --include-stopped-packages -n '${pkg}/com.example.medtracker.Notifications$Rearm'`));
  const newest = async () => (await shell(`ls ${phone.leveldb}`)).split(/\s+/).filter((n) => /^\d+\.log$/.test(n)).sort((a, b) => a - b).at(-1);
  const manifest = async () => (await shell(`cat ${phone.leveldb}/CURRENT`)).trim();
  const size = async (n) => Number(await shell(`stat -c %s ${phone.leveldb}/${n}`));
  /** A header that wants 100 bytes and 3 of them, as a stop leaves it. */
  const half = async () => {
    for (const n of [await newest(), await manifest()]) await shell(`printf '\\001\\002\\003\\004\\144\\000\\001abc' | run-as ${pkg} sh -c 'cat >> ${phone.leveldb}/${n}'`);
  };

  let page = await phone.seed();
  r.webview = await page.evaluate(() => navigator.userAgent.match(/Chrome\/\S+/)?.[0]);
  let kept = await phone.stored(page);
  expect(kept.length > 0, 'no records to keep');
  const allThere = async (where) => {
    const now = new Set(await phone.stored(page));
    const gone = kept.filter((x) => !now.has(x));
    expect(!gone.length, `${where}: ${gone.length} of ${kept.length} records gone or changed: ${gone[0]?.slice(0, 200)}`);
  };

  await ctx.step('a clean end: no byte in the folder changes', async () => {
    await cutOnly(); // the stop above may have left a half record of its own
    const before = await folder();
    const line = await cutOnly();
    expect(/cut clean size=\d+ ms=\d+$/.test(line), line);
    await manifestLine(/ cut clean size=\d+ ms=\d+$/);
    expect((await folder()) === before, 'the folder changed');
  });

  await ctx.step('half a piece at the end: cut, and nothing else', async () => {
    const log = await newest();
    const was = await size(log);
    const manifestWas = await size(await manifest());
    const before = (await shell(`cd ${phone.leveldb} && md5sum *`));
    await half();
    expect((await size(log)) === was + 10 && (await size(await manifest())) === manifestWas + 10, 'the half pieces did not land');
    const line = await cutOnly();
    expect(line.includes(`cut cut bytes=10 size=${was + 10} `), line);
    await manifestLine(new RegExp(` cut cut bytes=10 size=${manifestWas + 10} `));
    expect((await shell(`cd ${phone.leveldb} && md5sum *`)) === before, 'the folder is not what it was before the half piece');
  });

  await ctx.step('half a piece, then a start with a save and two more starts: every record is there', async () => {
    await phone.stop();
    await half();
    page = undefined;
    const line = await oneLine(async () => { page = await phone.openTo('app', 'the start after the half piece'); });
    expect(line.includes('cut cut bytes='), line);
    await manifestLine(/ cut cut bytes=/);
    await allThere('first start');
    await page.evaluate(() => window.apiCall('/api/medications', 'POST', { name: 'QA log cut', dosage: '1 mg', schedule: '{"type":"as_needed"}' }));
    await sleep(3000);
    kept = [...new Set([...kept, ...(await phone.stored(page))])].filter((x) => x.includes('QA log cut') || kept.includes(x));
    for (const n of ['second', 'third']) {
      await phone.stop();
      page = await phone.openTo('app', `${n} start`);
      await allThere(`${n} start`);
    }
    r.records = kept.length;
  });

  await ctx.step('a throw and an out-of-memory inside the cut: the app starts, one line each', async () => {
    try {
      for (const [how, name] of [['throw', 'IllegalStateException'], ['oom', 'OutOfMemoryError']]) {
        await phone.stop();
        await shell(`run-as ${pkg} sh -c 'mkdir -p files && echo ${how} > files/wgQALogCut'`);
        const line = await oneLine(async () => { page = await phone.openTo('app', how); });
        expect(line.includes(`cut error ${name} `), line);
        await manifestLine(/ cut (clean|cut) /); // still checked
        await allThere(how);
      }
    } finally {
      await shell(`run-as ${pkg} rm -f files/wgQALogCut`);
    }
  });

  await ctx.step('measured: a log of 4 and of 32 MB', async () => {
    // One whole record per 32 KB block, half a record at the end. A log of our own: the app's data goes after this.
    const block = Buffer.alloc(32768, 97);
    block.writeUInt16LE(block.length - 7, 4);
    block[6] = 1;
    block.writeUInt32LE(mask(crc32c(block, 6, block.length)), 0);
    for (const mb of [4, 32]) {
      const file = join(ctx.out, 'big.log');
      writeFileSync(file, Buffer.concat([...Array(mb * 32).fill(block), block.subarray(0, 20)]));
      execFileSync('adb', ['push', file, '/data/local/tmp/big.log']);
      const ms = [];
      for (let i = 0; i < TRIES; i++) {
        await phone.stop();
        await shell(`cat /data/local/tmp/big.log | run-as ${pkg} sh -c 'cat > ${phone.leveldb}/999999.log'`);
        await shell('sync; echo 3 > /proc/sys/vm/drop_caches');
        const line = await cutOnly();
        expect(line.includes(`cut cut bytes=20 size=${mb * 1048576 + 20} `), line);
        ms.push(Number(line.match(/ms=(\d+)/)[1]));
      }
      r.ms[`${mb}MB`] = { all: ms, median: median(ms) };
    }
    writeFileSync(join(ctx.out, 'big.log'), '');
    ctx.log('LOG CUT', JSON.stringify(r));
    await shell(`rm -f /data/local/tmp/big.log; pm clear ${pkg}`);
  });
}
