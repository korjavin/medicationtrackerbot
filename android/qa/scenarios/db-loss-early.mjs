// med-4kmt.13, throwaway: Miles's cases (Zulip 108330) on a build with the write. Both arms run in one APK:
// the control refuses the scratch database only (debug extra dblNoWrite). Tries fixed here, arms alternating.
//   usual    a log that ends in a half record, two full starts
//   bad      the same, but two starts cut short early first
//   healthy  a healthy store, two starts cut short early, then two full starts
//   five     the same with five starts cut short, for information
// The moment of an early stop is counted from `am start` and never from the write: drawn at random from
// the first SPAN seconds, the same draws for both arms (Archie and Miles, Zulip 108353, 108355).
import { readdirSync } from 'node:fs';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const FIXTURES = new URL('../fixtures/db-loss-app/', import.meta.url).pathname; // real half records of the app
const PLAN = {
  // [case, source, how the early stops fall, tries per arm]
  cases: [['usual', 'hand', null, 20], ['usual', 'real', null, 20], ['bad', 'hand', 'spread', 35], ['bad', 'real', 'spread', 35]],
  healthy: [['healthy', 'whole', 'spread', 200]],
  five: [['five', 'whole', 'spread', 50], ['five', 'whole', 'aimed', 50]],
  aimed: [['healthy', 'whole', 'aimed', 200]],
  badaimed: [['bad', 'hand', 'aimed', 35], ['bad', 'real', 'aimed', 35]],
  pilot:[['usual', 'hand', null, 1], ['usual', 'real', null, 4], ['bad', 'hand', 'spread', 2], ['bad', 'real', 'spread', 1], ['healthy', 'whole', 'spread', 10], ['five', 'whole', 'spread', 2]],
};
const SPAN = 6;
// `aimed` (Archie, Zulip 108374): the same draw, but from the short span in which the write runs on this very
// emulator, measured first. Both arms get it; it says how bad the worst moment is, never how often.
const MARGIN = 0.1;
const CALIBRATE = 12;
/** One try's early stops, in seconds after `am start` came back. */
const times = (kind, [from, to]) => Array.from({ length: kind === 'five' ? 5 : 2 }, () => from + Math.random() * (to - from));
const MAX_MS = 185 * 60_000;

export default (ctx) => run(ctx, 'cases');
export async function run(ctx, part) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossEarly = { part, sum: {}, errors: 0, outOfTime: 0 });
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  log('PART', part, r.webview);
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const lossOf = (l) => l.lossLine || l.opens.some((o) => o.dataLoss === 'total');
  const extra = (arm) => (arm === 'without' ? '--ez dblNoWrite true' : '');
  const reals = readdirSync(FIXTURES);
  const prefs = `/data/data/${pkg}/shared_prefs`;
  const place = async (slot) => { await halt(); await lab.putBack(app, slot); await lab.as(`rm -rf ${prefs}; cp -r ${prefs}-kept ${prefs}`); };
  await ctx.step('stores', async () => {
    await lab.seedApp();
    // One save without the write, so that the log holds a person's record at its end and not the write's leftovers.
    const page = await lab.start(app, extra('without'));
    const t = await lab.now();
    await lab.saveByHand(app, page, 1); await lab.waitSaved(t, 1);
    await sleep(1500);
    await halt(); await lab.keep(app, 'whole');
    // The shell remembers "has data" / "lost" (med-4kmt.5): every try starts from the same memory.
    await lab.as(`rm -rf ${prefs}-kept; cp -r ${prefs} ${prefs}-kept`);
    await lab.damage['last log record cut in half'](app); await lab.keep(app, 'hand');
    for (const d of reals) { await lab.load(app, FIXTURES + d); await lab.keep(app, d); }
  });

  /** The files as LevelDB will read them next: fine, half a record at the end, or damaged further up. */
  const look = async () => {
    const d = await lab.inspect(app);
    const all = [d.log, d.manifest].filter(Boolean);
    return { disk: all.some((x) => x.bad) ? 'damaged' : all.some((x) => x.tail === 'unfinished') ? 'half' : 'fine', log: d.log && `${d.log.name}:${d.log.size}`, files: d.files };
  };
  const had = (l, name) => l.files.split(' ').some((x) => x.startsWith(`${name}:`));
  const early = async (arm, at) => {
    const before = await look();
    const t = await lab.now();
    await sleep(800);
    await shell(`am start -n ${pkg}/${app.activity} ${extra(arm)} > /dev/null; sleep ${at.toFixed(3)}; cmd activity force-stop ${pkg}`);
    if (await lab.alive()) await lab.stop();
    await lab.gone();
    // Times in ms after Android's own "START" line, all from the device's clock.
    const lines = (await shell(`logcat -d -v epoch -T ${t}`)).split('\n');
    const when = (re) => Number(lines.find((l) => re.test(l))?.trim().split(/\s+/)[0]) || null;
    const t0 = when(new RegExp(`START u0 .*${pkg}/`));
    const ms = (re) => { const x = when(re); return x && t0 ? Math.round((x - t0) * 1000) : null; };
    const open = ms(/dbl scratch open/); const gone = ms(/dbl scratch gone/);
    const killed = ms(new RegExp(`Force stopping ${pkg}|Killing \\d+:${pkg}`));
    const after = await look();
    const oldLogGone = !had(after, before.log.split(':')[0]);
    // `during`: the write had begun and the old log is still there. In the control: the same moment, no write.
    return { at: Math.round(at * 1000), open, gone, killed, reached: gone ? 'done' : open ? 'begun' : 'not reached', before: before.disk, disk: after.disk, oldLogGone, during: arm === 'with' && !!open && !oldLogGone };
  };
  const full = async (arm, base) => {
    const before = await look();
    const t = await lab.now();
    let st;
    try {
      const page = await lab.start(app, extra(arm));
      await sleep(4000);
      st = await lab.state(app, page);
    } catch (e) {
      // After a loss the app shows the loss screen (#1870) and never its tab bar: that is the loss, no error.
      if (!lossOf(await lab.logs(t))) throw e;
      st = { seed: {}, ns: [] };
    }
    const l = await lab.logs(t);
    await halt();
    const after = await look();
    const missing = base ? base.filter((x) => !(x in st.seed)).length : null;
    return { shown: Object.keys(st.seed).length + st.ns.length, ids: Object.keys(st.seed), missing, loss: lossOf(l), disk: after.disk, oldLogGone: !had(after, before.log.split(':')[0]) };
  };
  // What a whole read of each store shows; half records have never cost more than the last one.
  const base = {};
  for (const slot of ['whole', 'hand', ...reals]) {
    await place(slot);
    const f = await full('without');
    base[slot] = f.ids;
    log('BASE', slot, f.shown, f.loss, f.disk);
    if (f.loss) throw new Error(`${slot}: lost at its first start`);
  }

  const span = { spread: [0, SPAN] };
  if (PLAN[part].some((x) => x[2] === 'aimed')) {
    const c = [];
    for (let i = 0; i < CALIBRATE; i++) { await place('whole'); c.push(await early('with', 5)); }
    log('CALIBRATE', JSON.stringify(c));
    const ok = c.filter((x) => x.open && x.gone && x.killed).slice(2); // the first two are slower
    if (ok.length < 6) throw new Error('the span of the write cannot be measured');
    const lag = ok.map((x) => x.killed - x.at).sort((a, b) => a - b)[ok.length >> 1];
    span.aimed = [Math.max(0, (Math.min(...ok.map((x) => x.open)) - lag) / 1000 - MARGIN), (Math.max(...ok.map((x) => x.gone)) - lag) / 1000 + MARGIN];
    r.span = { ...span, lag };
    log('SPAN', JSON.stringify(r.span));
  }
  const plan = PLAN[part].flatMap(([kind, source, how, n]) => Array.from({ length: n }, (_, i) => { const stops = how ? times(kind, span[how]) : []; return ['with', 'without'].map((arm) => ({ kind, source, how, arm, i, stops })); }).flat());
  // Mixed, but both arms of a try stay together: a slow quarter of an hour on the emulator hits both.
  const pairs = [];
  for (let i = 0; i < plan.length; i += 2) pairs.push(plan.slice(i, i + 2));
  for (let i = pairs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pairs[i], pairs[j]] = [pairs[j], pairs[i]]; }
  let k = 0;
  for (const one of pairs.flat()) {
    k++;
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    const key = `${one.kind} | ${one.source} | ${one.how || 'no early stop'} | ${one.arm}`;
    const s = (r.sum[key] ||= { tries: 0, lost: 0, short: 0, halfAfter1: 0, writeRan: 0, fullyRead: 0, errors: 0 });
    const slot = one.source === 'real' ? reals[one.i % reals.length] : one.source;
    try {
      await place(slot);
      const row = { k, ...one, slot, early: [], full: [] };
      for (const at of one.stops) row.early.push(await early(one.arm, at));
      // A healthy store that is still fine after both stops: read it on every 10th try only.
      const needed = !['healthy', 'five'].includes(one.kind) || row.early.some((x) => x.disk !== 'fine') || one.i % 10 === 0;
      if (needed) for (let j = 0; j < 2 && !row.full.some((x) => x.loss); j++) { const f = await full(one.arm, base[slot]); delete f.ids; row.full.push(f); }
      row.lost = row.full.some((x) => x.loss);
      row.short = !row.lost && row.full.some((x) => x.missing > 0);
      s.tries++;
      if (row.lost) s.lost++;
      if (row.short) s.short++;
      if (row.early[0]?.disk === 'half') s.halfAfter1++;
      if (row.early.at(-1)?.disk === 'damaged') s.damagedAfterLast = (s.damagedAfterLast || 0) + 1;
      if (row.early.some((x) => x.during)) s.triesHit = (s.triesHit || 0) + 1;
      for (const x of row.early) { const c = (s.stopsBy ||= {}); const k2 = `${x.before} -> ${x.disk}, write ${x.reached}`; c[k2] = (c[k2] || 0) + 1; }
      if (row.full.length) { s.fullyRead++; if (row.full.every((x) => x.oldLogGone)) s.writeRan++; }
      lab.record(row);
      log('EARLY', JSON.stringify(row));
    } catch (e) {
      r.errors++; s.errors++;
      log('TRY ERROR', k, key, e?.stack || e);
      for (let i = 0; ; i++) { try { await halt(); break; } catch (x) { if (i > 20) throw x; await sleep(5000); } }
    }
  }
  log('EARLY TOTAL', JSON.stringify(r));
}
