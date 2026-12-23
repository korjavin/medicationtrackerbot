// med-4kmt.13, throwaway: the app's own scratch write on a really full disk (Archie, Zulip 108467).
// One try: healthy store, disk filled to the level, start (the write runs or is refused), the log's end read;
// one reload without the write; then a save and two starts, with room again or without. At the end, with room,
// one more start. Between tries the store, the shell's memory and the filler are put back.
// The write is skipped by test means only: the debug extra dblNoWrite, or sessionStorage.dblNoWrite for a reload.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeLab } from '../db-loss-lib.mjs';
import { parseLog, repairSize } from '../leveldb-log.mjs';
export const retry = false;
const LEVELS = [200, 3584, 5120]; // KB free
const ROOM = 100 * 1024; // KB, "there is room again"
// first/later: does the write run at the first start and at the two after the save? room: 100 MB freed before the
// save. half: the store already ends in half a record. burst: the app's own saves until the disk refuses one.
// cut: before every start the shell's cut as in Archie's K3-K6 (newest .log only, only a clearly unfinished end).
const W = 'with'; const N = 'without';
const CASES = {
  'write, no room freed, then skipped': { first: W, later: N },
  'write, room freed, then running': { first: W, later: W, room: true },
  'write, room freed, then skipped': { first: W, later: N, room: true },
  'nothing, no room freed': { first: N, later: N },
  'nothing, room freed': { first: N, later: N, room: true },
  'cut, no room freed': { first: N, later: N, cut: true },
  'half record: nothing': { first: N, later: N, half: true },
  'half record: cut': { first: N, later: N, half: true, cut: true },
  'half record: write': { first: W, later: W, half: true },
  'saves until refused: nothing': { first: N, later: N, burst: true },
  'saves until refused: cut': { first: N, later: N, burst: true, cut: true },
};
const names = Object.keys(CASES);
const PLAN = {
  first: { tries: 2, cases: names },
  main: { tries: 10, cases: [names[0], names[1], names[3], names[5]] },
  more: { tries: 10, cases: names.slice(6) },
};
const MAX_MS = 180 * 60_000;
const FILL = '/data/local/tmp/dbl-full';

export default (ctx) => run(ctx, 'main');
export async function run(ctx, part) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossFull = { part, sum: {}, errors: 0, outOfTime: 0 });
  log('PART', part, await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const extra = (arm) => (arm === 'without' ? '--ez dblNoWrite true' : '');
  const prefs = `/data/data/${pkg}/shared_prefs`;
  const free = async () => Number(await shell('sync; df -k /data | tail -1 | awk \'{print $4}\''));
  const empty = () => shell(`rm -f ${FILL}; sync`);
  /** The sizes are worked out here: the device's shell counts in 32 bits. */
  const fill = async (leaveKB) => {
    let size = Number(await shell(`stat -c %s ${FILL} 2>/dev/null || echo 0`)) / 1024;
    for (let i = 0; i < 8; i++) {
      const now = await free();
      if (Math.abs(now - leaveKB) <= Math.max(60, leaveKB * 0.04)) return now;
      size = Math.floor(size + now - leaveKB);
      await shell(`rm -f ${FILL}; sync; fallocate -l ${size * 1024} ${FILL}`);
    }
    throw new Error(`the disk cannot be filled to ${leaveKB} KB: ${await free()} KB free`);
  };
  /** Every log file, read as LevelDB will at the next open. */
  const look = async () => {
    const files = await lab.files(app);
    const logs = files.filter((x) => /\.log$|^MANIFEST/.test(x.name)).map((x) => {
      const p = parseLog(execFileSync('adb', ['exec-out', `cat ${app.dir}/${x.name}`], { maxBuffer: 1 << 28 }));
      return { name: x.name, size: p.size, records: p.records, tail: p.tail, why: p.why, bad: p.bad };
    });
    return { end: logs.some((x) => x.bad) ? 'damaged' : logs.some((x) => x.tail === 'unfinished') ? 'half' : 'clean', logs, files: files.map((x) => `${x.name}:${x.size}`).join(' ') };
  };
  const said = async (t) => (await shell(`logcat -d -v epoch -T ${t}`)).split('\n').filter((l) => /dbl (shown|scratch)/.test(l)).map((l) => /dbl ((?:shown|scratch).*?)", source/.exec(l)?.[1] || l);
  /** Wait for what the person sees, give the write time to end, then say it all. */
  const outcome = async (t, ms = 45_000) => {
    let lines = [];
    for (const end = Date.now() + ms; Date.now() < end; await sleep(700)) { lines = await said(t); if (lines.some((l) => l.startsWith('shown'))) break; }
    await sleep(4000);
    lines = await said(t);
    const l = await lab.logs(t);
    return {
      shown: lines.filter((x) => x.startsWith('shown')).at(-1)?.slice(6) || 'nothing',
      write: [...new Set(lines.filter((x) => x.startsWith('scratch')))].map((x) => x.slice(8)),
      // Not lab's lossLine: "Failed to open" can be the full disk alone.
      loss: l.opens.some((o) => o.dataLoss === 'total') || l.chromium.some((x) => /corrupted \(and deleted\)/.test(x)),
      openErrors: [...new Set(l.opens.filter((o) => o.ev === 'error').map((o) => `${o.db}: ${o.error}`))],
      engine: l.chromium.slice(0, 6).map((x) => x.slice(0, 260)),
    };
  };
  const go = async (arm) => {
    if (await lab.alive()) throw new Error('the last process is still there');
    await sleep(1200);
    const t = await lab.now();
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity} ${extra(arm)}`);
    return outcome(t);
  };
  const page = async () => { for (let i = 0; i < 3; i++) { const p = await ctx.attachPage(); if (p) return p; } throw new Error('no page'); };
  const estimate = (p) => p.evaluate(async () => { const e = await navigator.storage.estimate(); return { usageKB: Math.round(e.usage / 1024), quotaKB: Math.round(e.quota / 1024) }; }).catch((e) => String(e).slice(0, 120));
  const read = async (one, base) => {
    if (one.shown !== 'today') return one;
    const st = await lab.state(app, await page());
    one.records = Object.keys(st.seed).length;
    one.missing = base.filter((x) => !(x in st.seed)).length;
    one.saves = st.ns;
    return one;
  };

  let base;
  await ctx.step('store', async () => {
    await empty();
    await lab.seedApp();
    const p = await lab.start(app, extra('without'));
    const t = await lab.now();
    await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1);
    await sleep(1500);
    base = Object.keys((await lab.state(app, p)).seed);
    await halt(); await lab.keep(app, 'whole');
    await lab.as(`rm -rf ${prefs}-kept; cp -r ${prefs} ${prefs}-kept`);
    await lab.damage['last log record cut in half'](app); await lab.keep(app, 'hand');
    log('STORE', base.length, await free(), 'KB free');
  });
  /** The shell's cut, by script: what it did, and that every other byte of the folder stayed the same. */
  const cut = async () => {
    const name = lab.newest(await lab.files(app), /\.log$/);
    const path = `${app.dir}/${name}`;
    const bytes = () => execFileSync('adb', ['exec-out', `cat ${path}`], { maxBuffer: 1 << 28 });
    const old = bytes(); const to = repairSize(old); const sums = await lab.sums(app);
    if (to === null) return { cut: 0, untouched: sums === (await lab.sums(app)) };
    const said = await shell(`truncate -s ${to} ${path} 2>&1; sync`);
    const now = bytes();
    const others = (x) => x.split('\n').filter((l) => !l.endsWith(name)).join('\n');
    return { cut: old.length - to, ok: now.length === to && old.subarray(0, to).equals(now), othersSame: others(sums) === others(await lab.sums(app)), said };
  };
  const place = async (slot = 'whole') => { await halt(); await empty(); await lab.putBack(app, slot); await lab.as(`rm -rf ${prefs}; cp -r ${prefs}-kept ${prefs}`); };

  let n = 100;
  let pulled = 0;
  const { tries, cases } = PLAN[part];
  const roomy = await (async () => { await place(); await fill(ROOM); const one = await go('with'); one.estimate = await estimate(await page()); one.free = await free(); await halt(); return one; })();
  log('ROOMY', JSON.stringify(roomy)); // estimate() and the write with 100 MB free
  // The free room by three clocks: df, what StatFs reads (statvfs, as the app's own user), and the page.
  // toybox stat -f: %a = blocks for apps (StatFs.getAvailableBytes, File.getUsableSpace), %f = all free ones.
  for (const level of [...LEVELS, 20 * 1024, ROOM]) for (let i = 0; i < 2; i++) {
    try {
      await place(); await fill(level);
      const one = await go('without');
      const [a, f, , size] = (await lab.as(`stat -f -c "%a %f %b %S" ${app.dir}`)).trim().split(/\s+/).map(Number);
      log('ROOM', JSON.stringify({ level, dfKB: await free(), statfsAppKB: (a * size) / 1024, statfsAllKB: (f * size) / 1024, estimate: await estimate(await page()), shown: one.shown }));
    } catch (e) { log('ROOM ERROR', level, e?.stack || e); await empty(); }
  }
  for (let i = 0; i < tries; i++) for (const level of LEVELS) for (const name of cases) {
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    const { first, room, later, half, burst, cut: cuts } = CASES[name];
    const key = `${level} KB | ${name}`;
    const s = (r.sum[key] ||= { tries: 0, writeFailed: 0, half: 0, notOpened: 0, notOpenedAfterReload: 0, lost: 0, saveRefused: 0, errors: 0 });
    const row = { level, name, i };
    try {
      await place(half ? 'hand' : 'whole');
      row.freeBefore = await fill(level);
      row.cuts = [];
      const open = async (arm) => { if (cuts) row.cuts.push(await cut()); return go(arm); };
      row.start = await open(first);
      if (row.start.shown !== 'today' && !r.shot) { r.shot = true; await ctx.shot('not-opened').catch(() => {}); }
      row.freeAfter = await free();
      row.disk = await look();
      if (row.disk.end !== 'clean' && pulled < 12) {
        const to = join(ctx.out, 'damaged'); mkdirSync(to, { recursive: true });
        execFileSync('adb', ['pull', app.dir, join(to, `full-${level}-${first}-${i}-${++pulled}`)]);
      }
      let p = await page();
      row.estimate = await estimate(p); row.freeAtEstimate = await free();
      const t = await lab.now();
      if (burst) {
        const from = (n += 100_000);
        await lab.stream(app, p, from + 1).catch((e) => { row.burstError = String(e).slice(0, 160); });
        let lines = '';
        for (let j = 0; j < 60 && !/dbl error/.test(lines); j++) { await sleep(1000); lines = await shell(`logcat -d -v epoch -T ${t} | grep -E "dbl error" | head -2; true`); }
        row.burstEnd = lines.trim().slice(0, 300) || 'no save was refused in 60 s';
        row.acknowledged = (await lab.logs(t)).saved;
        row.freeAfterBurst = await free();
      } else await p.evaluate(() => { sessionStorage.setItem('dblNoWrite', '1'); location.reload(); }).catch(() => {});
      row.reload = burst ? { shown: 'none', write: [] } : await outcome(t);
      row.diskReload = (await look()).end;
      if (room) row.freeRoom = await fill(ROOM);
      if (row.reload.shown === 'today') {
        p = await page();
        if (room) row.estimateRoom = await estimate(p);
        const id = ++n;
        const t2 = await lab.now();
        await lab.saveByHand(app, p, id);
        row.saved = await lab.waitSaved(t2, id, 8000).then(() => id, () => 'refused');
        await sleep(1500);
      }
      const d = await look();
      row.diskSave = d.end; if (d.end !== 'clean') row.diskSaveLogs = d.logs;
      await halt();
      row.after = [];
      for (let k = 0; k < 2; k++) { const one = await read(await open(later), base); one.free = await free(); await halt(); one.disk = (await look()).end; row.after.push(one); }
      await empty();
      row.end = await read(await open('without'), base); await halt();
      // Every save the app had shown as done must be there at the end.
      const done = [...(row.acknowledged || []), ...(typeof row.saved === 'number' ? [row.saved] : [])];
      row.doneMissing = row.end.saves ? done.filter((x) => !row.end.saves.includes(x)).length : null;
      if (row.acknowledged) row.acknowledged = row.acknowledged.length;
      if (row.end.saves) row.end.saves = row.end.saves.length;
      for (const x of row.after) if (x.saves) x.saves = x.saves.length;
      row.lost = [row.start, row.reload, ...row.after, row.end].some((x) => x.loss) || row.end.missing > 0 || row.end.shown === 'lost';
      row.savedGone = !row.lost && row.doneMissing > 0;
      if (row.cuts.some((x) => x.cut)) s.cut = (s.cut || 0) + 1;
      if (row.cuts.some((x) => x.cut ? !x.ok || !x.othersSame : !x.untouched)) s.cutWrong = (s.cutWrong || 0) + 1;
      if (row.diskSave !== 'clean') s.notCleanAfterSave = (s.notCleanAfterSave || 0) + 1;
      if (row.after.some((x) => x.shown !== 'today')) s.notOpenedLater = (s.notOpenedLater || 0) + 1;
      s.tries++;
      if (row.start.write.some((x) => /abort|error/.test(x))) s.writeFailed++;
      if (row.disk.end !== 'clean') s.half++;
      if (row.start.shown !== 'today') s.notOpened++;
      if (!burst && row.reload.shown !== 'today') s.notOpenedAfterReload++;
      if (row.lost) s.lost++;
      if (row.savedGone) s.savedGone = (s.savedGone || 0) + 1;
      if (row.saved === 'refused') s.saveRefused++;
      lab.record(row);
      log('FULL', JSON.stringify(row));
    } catch (e) {
      r.errors++; s.errors++;
      log('TRY ERROR', key, i, e?.stack || e, JSON.stringify(row));
      for (let j = 0; ; j++) { try { await empty(); await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  }
  await empty();
  log('FULL TOTAL', JSON.stringify(r));
}
