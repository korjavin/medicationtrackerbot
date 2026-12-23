// med-4kmt.1, throwaway: how often is the database gone after a stop? The tries per row are fixed here,
// shuffled, and chained: nothing is reset between tries except after a loss, because a stop may do its
// damage two starts before the loss shows. Every stop is followed by a read of the files on disk.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
// Tries per run; two runs per WebView.
const PLAN = [
  ['app', 'save', 100], ['app', 'after', 50], ['app', 'idle', 25], ['app', 'swipe', 50], ['app', 'amkill', 50], ['app', 'home', 75],
  ['bare', 'save', 100], ['bare', 'save-strict', 100], ['bare', 'after', 25], ['bare', 'swipe', 25], ['bare', 'amkill', 25],
];
let swipes = 0;
const PILOT = false; // two tries per row, to see that the script itself works; never part of the numbers
const MAX_MS = 175 * 60_000;

export default async function dbLossRate(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const r = (ctx.results.dbLossRate = { rows: {}, losses: [], errors: 0, outOfTime: 0 });
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  const plan = (ctx.dbLossPlan || PLAN).flatMap(([s, row, full]) => {
    const n = PILOT ? 2 : full;
    r.rows[`${s} ${row}`] = { planned: n, tries: 0, losses: 0, lastSaveLost: 0, savesMissing: 0, seedMissing: 0, unfinished: 0, badOnDisk: 0, notCounted: 0 };
    return Array(n).fill([s, row]);
  });
  for (let i = plan.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [plan[i], plan[j]] = [plan[j], plan[i]]; }

  const mem = { app: { history: [], shown: new Set() }, bare: { history: [], shown: new Set() } };
  await ctx.step('seed', async () => { mem.app.seed = (await lab.seedApp()).seed; });
  const HOME = 'input keyevent KEYCODE_HOME';
  const STOP = `cmd activity force-stop ${pkg}`;

  const stopIt = async (row, s, page, t, from) => {
    const rnd = (a, b) => (a + Math.random() * (b - a)).toFixed(2);
    if (row === 'save' || row === 'save-strict' || row === 'home') {
      await lab.stream(s, page, from, row === 'save-strict' ? 'strict' : undefined);
      await shell(row === 'home' ? `sleep 0.3; ${HOME}; sleep ${rnd(0, 1.2)}; ${STOP}` : `sleep ${rnd(0.3, 1.5)}; ${STOP}`);
      return {};
    }
    if (row === 'after') {
      // Half of them at once, half up to a second later. The device's own shell watches for the "saved".
      const wait = Math.random() < 0.5 ? 0 : rnd(0, 0.9);
      await lab.saveByHand(s, page, from, 1500);
      const out = await shell(lab.onLine(`*"dbl saved ${from}"*`, `sleep ${wait}; ${STOP}`));
      return { wait, notCounted: /HIT/.test(out) ? undefined : 'save never shown' };
    }
    await lab.saveByHand(s, page, from);
    await lab.waitSaved(t, from);
    if (row === 'idle') { await sleep(60_000); await shell(STOP); return {}; }
    if (row === 'swipe') {
      await sleep(Math.random() * 1000);
      const affinity = s.name === 'bare' ? `${pkg}.baredb` : pkg;
      const task = async () => {
        const l = (await shell('dumpsys activity recents')).split('\n').find((x) => /\* Recent #/.test(x) && new RegExp(`:${affinity.replaceAll('.', '\\.')}[ }]`).test(x));
        return Boolean(l);
      };
      const first = swipes++ < 2;
      await shell('input keyevent KEYCODE_APP_SWITCH; sleep 2.5');
      if (first) await ctx.shot(`recents-${swipes}`);
      // The slow launcher often misses the finger: again, a little slower each time, until the task is gone.
      // No `am stack remove` instead: it leaves the process alive, a real swipe does not (run 51408709870).
      let by;
      for (let i = 0; i < 8 && (await task()); i++) {
        await shell(`input swipe 540 1300 540 100 ${200 + i * 60}; sleep 2`);
        by = `swipe ${i + 1}`;
      }
      if (first) await ctx.shot(`recents-${swipes}-after`);
      if (await task()) return { by, notCounted: 'still in recents' };
      return { by, notCounted: (await lab.gone(10_000)) ? undefined : 'Android kept the process' };
    }
    await shell(`${HOME}; sleep ${rnd(1, 2)}`);
    for (let i = 0; i < 20 && (await lab.alive()); i++) { await shell(`am kill ${pkg}`); await sleep(500); }
    return { notCounted: (await lab.alive()) ? 'am kill did not take it' : undefined };
  };

  /** Start, compare with what must be there, before any new save. Returns the page. */
  const check = async (s, last) => {
    const m = mem[s.name];
    const t = await lab.now();
    const page = await lab.start(s);
    const l = await lab.logs(t);
    const st = await lab.state(s, page);
    if (s.name === 'app') m.seed ||= st.seed;
    const have = new Set(st.ns);
    let missingSaves;
    if (s.name === 'bare') {
      // The page keeps the newest 500 by slot: a save counts as there if its slot holds it or a later one.
      const slot = new Map(st.ns.map((n) => [n % 500, n]));
      missingSaves = [...m.shown].filter((n) => !(slot.get(n % 500) >= n));
    } else missingSaves = [...m.shown].filter((n) => !have.has(n));
    const missingSeed = s.name === 'app' ? Object.keys(m.seed).filter((id) => !(id in st.seed)) : [];
    const changedSeed = s.name === 'app' ? Object.keys(m.seed).filter((id) => id in st.seed && st.seed[id] !== m.seed[id]) : [];
    const lost = l.lossLine || (m.shown.size > 0 && !st.ns.length) || (s.name === 'app' && missingSeed.length === Object.keys(m.seed).length);
    const res = { lost, missingSaves: missingSaves.length, missingSeed: missingSeed.length, broken: st.broken?.length || 0, changedSeed: changedSeed.map((id) => m.seed[id].split(':')[0]) };
    if (last) {
      const row = r.rows[`${s.name} ${last.row}`];
      if (!lost) {
        row.savesMissing += missingSaves.length;
        row.seedMissing += missingSeed.length;
        if (last.lastShown !== undefined && missingSaves.includes(last.lastShown)) row.lastSaveLost++;
      } else {
        row.losses++;
        const id = `${s.name}-loss-${r.losses.length + 1}`;
        await ctx.stableShot(id);
        const loss = { id, subject: s.name, row: last.row, stopsBefore: m.history.slice(-5), disk: last.disk, chromium: l.chromium, opens: l.opens.map((o) => [o.db, o.ev, o.old, o.dataLoss, o.dataLossMessage]), res };
        r.losses.push(loss);
        log('LOSS', JSON.stringify(loss));
        for (const k of [0, 1, 2]) if (m.history.length > k) { try { lab.pull(s, `ring${(m.history.length - 1 - k) % 3}`, `${id}-stop-minus-${k}`); } catch (e) { log('pull failed', String(e).slice(0, 200)); } }
      }
    }
    if (lost) {
      // Start over: only here, and only this subject.
      await lab.stop(); await lab.gone();
      m.shown = new Set(); m.history = []; m.logName = null; m.half = false;
      m.seed = null; // a refill that throws must not leave the last store's list behind (run 51407165002, tries 463-522)
      if (s.name === 'app') m.seed = (await lab.seedApp()).seed;
      return { res, page: await lab.start(s) };
    }
    if (s.name === 'bare') m.shown = new Set([...m.shown].slice(-500));
    // A record the app itself rewrote is the new baseline.
    if (s.name === 'app') for (const id of changedSeed) m.seed[id] = st.seed[id];
    // Each missing save is counted once.
    for (const n of missingSaves) m.shown.delete(n);
    return { res, page };
  };

  let k = 0;
  const last = { app: null, bare: null };
  for (const [name, row] of plan) {
    k++;
    const s = lab.subjects[name];
    const m = mem[name];
    const stats = r.rows[`${name} ${row}`];
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    try {
      const { res, page } = await check(s, last[name]);
      last[name] = null;
      const from = k * 1000;
      const t = await lab.now();
      const how = await stopIt(row, s, page, t, from);
      if (await lab.alive()) await lab.stop();
      if (!(await lab.gone())) throw new Error('the process survived the stop');
      const { saved } = await lab.logs(t);
      const mine = saved.filter((n) => n >= from && n < from + 1000);
      for (const n of mine) m.shown.add(n);
      const disk = await lab.inspect(s);
      const unfinished = disk.log?.tail === 'unfinished' || disk.manifest?.tail === 'unfinished';
      const bad = Boolean(disk.log?.bad || disk.manifest?.bad);
      // Did LevelDB drop the log this start found? That is what the throwaway write is for (med-4kmt.13).
      const oldLogGone = m.logName ? !disk.files.includes(`${m.logName}:`) : null;
      const cameHalf = m.half || false; // the start stood on a half record
      m.logName = disk.log?.name; m.half = unfinished;
      if (oldLogGone !== null) {
        const g = (r.oldLog ||= { gone: 0, there: 0, half: 0, halfGone: 0 });
        g[oldLogGone ? 'gone' : 'there']++;
        if (cameHalf) { g.half++; if (oldLogGone) g.halfGone++; }
      }
      await lab.keep(s, `ring${m.history.length % 3}`);
      m.history.push({ k, row, saves: mine.length, unfinished, bad, why: disk.log?.why || disk.log?.bad || disk.manifest?.why || disk.manifest?.bad || null });
      if (how.notCounted) stats.notCounted++;
      else {
        stats.tries++;
        if (unfinished) stats.unfinished++;
        if (bad) stats.badOnDisk++;
        if (['save', 'save-strict', 'home'].includes(row) && !mine.length) stats.noSaveShown = (stats.noSaveShown || 0) + 1;
      }
      last[name] = { row, disk, lastShown: mine.at(-1) };
      const line = { k, name, row, oldLogGone, cameHalf, before: res, saves: mine.length, how, disk, min: Math.round((Date.now() - t0) / 60000) };
      lab.record(line);
      log('try', JSON.stringify({ ...line, disk: { log: disk.log, manifest: disk.manifest && { tail: disk.manifest.tail, bad: disk.manifest.bad } } }));
    } catch (e) {
      r.errors++;
      last[name] ||= { row }; // a loss found next is still recorded, against this row
      lab.record({ k, name, row, error: String(e?.stack || e).slice(0, 600) });
      log('TRY ERROR', k, name, row, e?.stack || e);
      // The device connection can drop for a moment (run 51408709870 ended on it): wait, don't give up.
      for (let i = 0; ; i++) {
        try { await lab.stop(); await lab.gone(); break; } catch (x) { if (i > 20) throw x; await sleep(5000); }
      }
    }
  }
  // The last stop of each subject still needs its start, and the one after that.
  for (const name of ['app', 'bare']) {
    for (let i = 0; i < 2; i++) {
      await check(lab.subjects[name], last[name] || undefined).catch((e) => log('final check failed', String(e)));
      last[name] = null;
      await lab.stop(); await lab.gone();
    }
  }
  log('RATE', JSON.stringify({ rows: r.rows, oldLog: r.oldLog, losses: r.losses.length, errors: r.errors, outOfTime: r.outOfTime }));
}
