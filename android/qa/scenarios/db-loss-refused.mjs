// med-4kmt.13 limit C5, throwaway (Webb's desktop control, Zulip 108573), on a really full disk with today's app:
// the app's own saves run until the disk refuses one, one more by hand on the full disk (what does the person
// see?), 0.5 MB is freed, one more save, stop, two starts, room again, one last start.
//   same run          everything up to the stop in one run of the app, at 0.2, 1 and 5 MB free
//   ordinary close    the same, but left with Home and ended by the system instead of a forced stop (med-4kmt.16 b)
//   restarted, today  the app is stopped and started after the refused save, before the next one
//   restarted, cut    the same with the shell's cut (by script) before every start
// Tries fixed here, arms alternating. `left`: all / some / none of the records and of the saves shown as done.
// The free room is made by other files before the app starts; the app's own saves use it up. What refuses the
// save, Chromium's quota or the disk, shows in the error's name, the free room then and the log's end (16 a, c).
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const PLAN = 12;
const ARMS = [['same run', 200], ['same run', 1024], ['same run', 5120], ['ordinary close', 200], ['restarted, today', 200], ['restarted, cut', 200]];
const FREED_KB = 512;
const FILL = '/data/local/tmp/dbl-full';

export default (ctx) => run(ctx, PLAN);
export async function run(ctx, TRIES) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossRefused = { sum: {}, errors: 0 });
  log('PART', 'refused', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const free = async () => Number(await shell('sync; df -k /data | tail -1 | awk \'{print $4}\''));
  const empty = () => shell(`rm -f ${FILL}; sync`);
  const fill = async (leaveKB) => {
    let size = Number(await shell(`stat -c %s ${FILL} 2>/dev/null || echo 0`)) / 1024;
    for (let i = 0; i < 8; i++) {
      const now = await free();
      if (Math.abs(now - leaveKB) <= 60) return now;
      size = Math.floor(size + now - leaveKB);
      await shell(`rm -f ${FILL}; sync; fallocate -l ${size * 1024} ${FILL}`);
    }
    throw new Error(`the disk cannot be filled to ${leaveKB} KB: ${await free()} KB free`);
  };
  const look = async () => { const d = await lab.inspect(app); const of = (x) => (!x ? 'none' : x.bad ? 'damaged' : x.tail === 'unfinished' ? 'half' : 'clean'); return { log: of(d.log), manifest: of(d.manifest), files: d.files }; };
  /** The engine's own words for every write it gave up (dbl-spy.js): database, name and message. */
  const txErrors = async (t) => [...new Set([...(await shell(`logcat -d -v epoch -T ${t} | grep "dbl abort"; true`)).matchAll(/dbl abort (.*?)", source/g)].map((m) => m[1]))].slice(0, 6);
  const page = async () => { for (let i = 0; i < 4; i++) { const p = await ctx.attachPage(); if (p) return p; } throw new Error('no page'); };
  const lossOf = (l) => l.opens.some((o) => o.dataLoss === 'total') || l.chromium.some((x) => /corrupted \(and deleted\)/.test(x));
  const outcome = async (t) => {
    const said = async () => [...(await shell(`logcat -d -v epoch -T ${t} | grep "dbl shown"; true`)).matchAll(/dbl shown (\w+)/g)].map((m) => m[1]);
    for (const end = Date.now() + 45_000; Date.now() < end && !(await said()).length;) await sleep(700);
    await sleep(3000);
    const l = await lab.logs(t);
    return { shown: (await said()).at(-1) || 'nothing', loss: lossOf(l), engine: l.chromium.slice(0, 3).map((x) => x.slice(0, 200)) };
  };
  const go = async () => {
    if (await lab.alive()) throw new Error('the last process is still there');
    await sleep(1200);
    const t = await lab.now();
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}`);
    return outcome(t);
  };
  /** The text of everything that lies over the page: message, dialog, open sheet. */
  const overlays = (p) => p.evaluate(() => [...document.querySelectorAll('[class*="toast"], [role="alert"], [role="status"], [role="dialog"], [class*="modal"], .wg-held')]
    .filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && e.innerText?.trim()).map((e) => e.innerText.replace(/\s+/g, ' ').trim().slice(0, 160)).filter((x, i, a) => a.indexOf(x) === i).slice(0, 6)).catch((e) => [`page: ${String(e).slice(0, 100)}`]);
  let base;
  await ctx.step('store', async () => {
    await empty(); await lab.seedApp();
    base = (await lab.fullStart(app, { act: async (p, t) => { await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1); await sleep(1500); } })).ids;
    await lab.keepAll(app, 'whole');
    log('STORE', base.length, await free(), 'KB free');
  });
  let n = 100;
  for (let i = 0; i < TRIES; i++) for (const [arm, level] of ARMS) {
    const again = arm.startsWith('restarted');
    const s = (r.sum[`${arm}, ${level} KB`] ||= { tries: 0, all: 0, some: 0, none: 0, lossSeen: 0, halfAfterRefusal: 0, damagedAfterNextSave: 0, nextSaveWorked: 0, savedShownWhenRefused: 0, doneMissing: 0, notRefused: 0, errors: 0 });
    const label = `${arm.replace(/\W+/g, '-')}-${level}-${i}`;
    const row = { arm, level, i, starts: [], cuts: [] };
    const done = [];
    const cut = async () => { if (arm === 'restarted, cut') row.cuts.push(await lab.cut(app)); };
    const save = async (name) => {
      const id = ++n; const t = await lab.now(); const p = await page();
      await lab.saveByHand(app, p, id);
      const seen = [];
      await sleep(800); seen.push(await overlays(p));
      if (i < 2 && name) await ctx.shot(`${label}-${name}`);
      await sleep(3000); seen.push(await overlays(p));
      if (i < 2 && name) await ctx.shot(`${label}-${name}-later`);
      const ok = (await lab.logs(t)).saved.includes(id);
      if (ok) done.push(id);
      return { id, shownAsSaved: ok, seen };
    };
    try {
      await empty(); await lab.place(app, 'whole');
      row.freeBefore = await fill(level);
      row.starts.push(await go());
      if (row.starts[0].shown !== 'today') throw new Error(`no Today on the full disk: ${JSON.stringify(row.starts[0])}`);
      const t = await lab.now(); const from = (n += 100_000);
      await lab.stream(app, await page(), from + 1);
      let end = '';
      for (let j = 0; j < 240 && !end; j++) { await sleep(1000); end = (await shell(`logcat -d -v epoch -T ${t} | grep "dbl error" | head -1; true`)).trim(); }
      const burst = (await lab.logs(t)).saved; done.push(...burst); n += 50_000;
      if (!end) s.notRefused++;
      row.refused = { end: end.slice(0, 260), savesBefore: burst.length, free: await free(), disk: await look(), aborts: await txErrors(t), estimate: await (await page()).evaluate(async () => { const e = await navigator.storage.estimate(); return { usageKB: Math.round(e.usage / 1024), quotaKB: Math.round(e.quota / 1024) }; }).catch(String) };
      row.onFull = await save('save-on-full-disk');
      row.afterOnFull = await look();
      if (row.onFull.shownAsSaved) s.savedShownWhenRefused++;
      if (again) await halt();
      row.freed = await fill(FREED_KB);
      if (again) { await cut(); row.starts.push(await go()); }
      row.next = await save('save-with-room');
      if (!row.next.shownAsSaved) { // as a person would: the app's screen again, the process stays
        const t2 = await lab.now();
        await (await page()).evaluate(() => location.reload()).catch(() => {});
        row.reload = await outcome(t2);
        if (row.reload.shown === 'today') row.nextAfterReload = await save('save-after-reload');
      }
      if (row.next.shownAsSaved || row.nextAfterReload?.shownAsSaved) s.nextSaveWorked++;
      if (arm === 'ordinary close') {
        await shell('input keyevent KEYCODE_HOME'); await sleep(8000);
        for (let j = 0; j < 40 && (await lab.alive()); j++) { await shell(`am kill ${pkg}`); await sleep(1000); }
        if (await lab.alive()) throw new Error('the system did not end the app');
      } else await halt();
      row.freeAfter = await free(); row.disk = await look();
      for (let k = 0; k < 2; k++) { await cut(); row.starts.push(await go()); if (k === 1 && i < 2) await ctx.shot(`${label}-second-start`); await halt(); }
      await empty(); await cut();
      const last = await go();
      let st = { seed: {}, ns: [] };
      if (last.shown === 'today') st = await lab.state(app, await page());
      await halt(); row.starts.push(last);
      const have = base.filter((x) => x in st.seed).length; const haveDone = done.filter((x) => st.ns.includes(x)).length;
      row.records = `${have} of ${base.length}`; row.doneSaves = `${haveDone} of ${done.length}`;
      row.left = have === 0 && haveDone === 0 ? 'none' : have === base.length && haveDone === done.length ? 'all' : 'some';
      // A save shown as done that is not there is told apart from records lost by the damage.
      row.missingDone = done.filter((x) => !st.ns.includes(x)).slice(0, 5);
      s.tries++; s[row.left]++;
      if ([...row.starts, ...(row.reload ? [row.reload] : [])].some((x) => x.loss || x.shown === 'lost')) s.lossSeen++;
      if (row.refused.disk.log === 'half' || row.afterOnFull.log === 'half') s.halfAfterRefusal++;
      if (row.disk.log === 'damaged') s.damagedAfterNextSave++;
      if (row.left !== 'none' && haveDone < done.length) s.doneMissing++;
      lab.record(row);
      log('REFUSED', JSON.stringify(row));
    } catch (e) {
      r.errors++; s.errors++;
      log('TRY ERROR', arm, i, e?.stack || e, JSON.stringify(row));
      for (let j = 0; ; j++) { try { await empty(); await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  }
  await empty();
  log('REFUSED TOTAL', JSON.stringify(r));
}
