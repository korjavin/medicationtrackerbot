// med-4kmt.1, throwaway: does saving a ticked set the moment the app is hidden (#1863) leave more half
// records? Tick, Home, then a real swipe out of the recents list at once; and the worst case, a force-stop
// up to 60 ms after the page learned it is hidden. Counted: half records right after the stop, not losses.
// Run on two branches: 690b07652's workout code, and master. Findings, never failures.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const PLAN = [['swipe', 60], ['stop at hidden', 120]];
const MAX_MS = 170 * 60_000;

export default async function dbLossHide(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossHide = { rows: {}, errors: 0, outOfTime: 0 });
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  let ids;
  await ctx.step('seed: a running session', async () => {
    const page = await ctx.launchLocal('flow-workout-swipe');
    r.savesOnHide = await page.evaluate(async () => /visibilitychange[^\n]*flushPendingAutosave/.test(await (await fetch(document.querySelector('script[src*="workout/sessions"]').src)).text()));
    ids = await page.evaluate(() => [window.WorkoutSessionsState.data.id, window.WorkoutSessionsState.logs[0].id]);
    await sleep(3000);
    await lab.stop(); await lab.gone(); await lab.keep(app, 'workout');
    log('SAVES ON HIDE', r.savesOnHide);
  });
  const plan = PLAN.flatMap(([row, n]) => { r.rows[row] = { planned: n, tries: 0, half: 0, stored: 0, notCounted: 0 }; return Array(n).fill(row); });
  for (let i = plan.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [plan[i], plan[j]] = [plan[j], plan[i]]; }

  let k = 0;
  for (const row of plan) {
    k++;
    const stats = r.rows[row];
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    try {
      await lab.putBack(app, 'workout');
      const page = await lab.start(app);
      await page.evaluate(async ([sid, id]) => {
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
          id, notes: '', sets_completed: 3, reps_completed: 8, weight_kg: 20,
          sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 20, reps: 8, set_type: 'normal' })),
        });
        const say = (what) => console.log(`zn77 ${what} ${(performance.timeOrigin + performance.now()).toFixed(1)}`);
        document.addEventListener('click', (e) => { if (e.target.closest('.wg-set__done')) say('tick'); }, true);
        document.addEventListener('visibilitychange', () => { if (document.hidden) say('hidden'); }, true);
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (rec, ...rest) {
          if (rec?.recordType === 'exerciselog' && rec.id === id) { say('put'); this.transaction.addEventListener('complete', () => say('stored')); }
          return put.call(this, rec, ...rest);
        };
        await window.showWorkoutSessionModal(sid);
        window._showSessionExercise(0);
        window.addLocalSet(0);
      }, ids);
      await sleep(1500);
      const p = await page.evaluate(() => {
        const el = document.querySelector('#exercise-log-0 .wg-set:not(.wg-set--done) .wg-set__done');
        el.scrollIntoView({ block: 'center' });
        const b = el.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: innerWidth };
      });
      const { bounds } = await ctx.device.info({ clazz: 'android.webkit.WebView' });
      const z = bounds.width / p.w;
      await sleep(500);
      const leave = `input tap ${Math.round(bounds.x + p.x * z)} ${Math.round(bounds.y + p.y * z)}; date +%s.%N; input keyevent KEYCODE_HOME`;
      const t = await lab.now();
      let home;
      let by;
      if (row === 'swipe') {
        home = Number((await shell(`${leave}; input keyevent KEYCODE_APP_SWITCH; sleep 1; input swipe 540 1300 540 100 200`)).slice(0, 14));
        by = 1;
        const listed = async () => (await shell('dumpsys activity recents')).split('\n').some((x) => /\* Recent #/.test(x) && new RegExp(`:${pkg.replaceAll('.', '\\.')}[ }]`).test(x));
        for (; by < 8 && (await listed()); by++) await shell(`sleep 1; input swipe 540 1300 540 100 ${200 + by * 60}; sleep 1`);
        if (await listed()) by = 0;
      } else {
        const wait = (Math.random() * 0.06).toFixed(3);
        const kill = lab.onLine('*"zn77 hidden"*', `sleep ${wait}; cmd activity force-stop ${pkg}`, 8);
        home = Number((/\d{10}\.\d{3}/.exec(await shell(`(${kill}) & sleep 0.5; ${leave}; wait`)) || [])[0]);
      }
      const ended = await lab.gone(10_000);
      const text = await shell(`logcat -d -b main,events -v epoch -T ${t} | grep -E "zn77|am_kill|am_proc_died"`);
      const at = (what) => Number((new RegExp(`zn77 ${what} ([\\d.]+)`).exec(text) || [])[1]) || null;
      const died = text.split('\n').find((x) => /am_kill|am_proc_died/.test(x) && x.includes(pkg) && !x.includes('sandboxed'));
      const ms = (v) => (v ? Math.round(v - home * 1000) : null); // from Home
      const line = { k, row, by, tick: ms(at('tick')), hidden: ms(at('hidden')), put: ms(at('put')), stored: ms(at('stored')), ended: died ? ms(Number(died.trim().split(/\s+/)[0]) * 1000) : null };
      if (!ended) { await lab.stop(); await lab.gone(); }
      line.counted = Boolean(ended && line.tick !== null && line.hidden !== null && by !== 0);
      const disk = await lab.inspect(app);
      line.half = disk.log?.tail === 'unfinished' || disk.manifest?.tail === 'unfinished';
      if (line.counted) {
        stats.tries++;
        if (line.half) stats.half++;
        if (line.stored !== null) stats.stored++;
      } else stats.notCounted++;
      if (line.half) { line.why = disk.log.why || disk.manifest.why; await lab.keep(app, `half${k}`); lab.pull(app, `half${k}`, `hide-${k}`); }
      lab.record(line);
      log('HIDE', JSON.stringify(line));
    } catch (e) {
      r.errors++;
      log('TRY ERROR', k, row, e?.stack || e);
      for (let i = 0; ; i++) { try { await lab.stop(); await lab.gone(); break; } catch (x) { if (i > 20) throw x; await sleep(5000); } }
    }
  }
  log('HIDE TOTAL', JSON.stringify({ savesOnHide: r.savesOnHide, rows: r.rows, errors: r.errors, outOfTime: r.outOfTime }));
}
