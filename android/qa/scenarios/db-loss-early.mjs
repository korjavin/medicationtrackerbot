// med-4kmt.13, throwaway: Miles's cases (Zulip 108330) on a build with the write. Both arms run in one APK:
// the control refuses the scratch database only (debug extra dblNoWrite). Tries fixed here, arms alternating.
//   usual    a log that ends in a half record, two full starts
//   bad      the same, but two starts cut short early first
//   healthy  a healthy store, two starts cut short early, then two full starts
// An early stop comes at a moment spread evenly over the first 6 s (`spread`), or 0-250 ms after the page
// reaches the write (`aimed`): the second says how bad the worst moment is, only the first how often.
import { readdirSync } from 'node:fs';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const FIXTURES = new URL('../fixtures/db-loss-app/', import.meta.url).pathname; // real half records of the app
const PLAN = {
  // [case, source, how the early stops fall, tries per arm]
  cases: [['usual', 'hand', null, 20], ['usual', 'real', null, 20], ['bad', 'hand', 'spread', 30], ['bad', 'real', 'spread', 30], ['bad', 'hand', 'aimed', 10]],
  healthy: [['healthy', 'whole', 'spread', 200], ['healthy', 'whole', 'aimed', 30]],
  pilot: [['usual', 'hand', null, 1], ['usual', 'real', null, 4], ['bad', 'hand', 'spread', 1], ['bad', 'real', 'spread', 1], ['bad', 'hand', 'aimed', 1], ['healthy', 'whole', 'spread', 5], ['healthy', 'whole', 'aimed', 5]],
};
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
  const early = async (arm, how) => {
    const before = await look();
    const t = await lab.now();
    // `logcat -T 1` begins with the last old line: make sure that is not the one the stop waits for.
    await shell('log -t chromium dbl next');
    await sleep(800);
    const at = how === 'aimed' ? Math.random() * 0.25 : Math.random() * 6;
    const stop = `sleep ${at.toFixed(3)}; cmd activity force-stop ${pkg}`;
    const go = `am start -n ${pkg}/${app.activity} ${extra(arm)} > /dev/null`;
    await shell(how === 'aimed' ? `(${lab.onLine('*"dbl scratch open"*', stop, 15)}) & sleep 0.4; ${go}; wait` : `${go}; ${stop}`);
    if (await lab.alive()) await lab.stop();
    await lab.gone();
    const said = await shell(`logcat -d -v epoch -T ${t} | grep -oE 'dbl scratch (open|delete|gone)' | sort -u | tr '\\n' ' '`).catch(() => '');
    const after = await look();
    return { at: Math.round(at * 1000), reached: said.includes('gone') ? 'done' : said.includes('open') ? 'begun' : 'not reached', before: before.disk, disk: after.disk, oldLogGone: !had(after, before.log.split(':')[0]) };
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

  const plan = PLAN[part].flatMap(([kind, source, how, n]) => Array.from({ length: n }, (_, i) => ['with', 'without'].map((arm) => ({ kind, source, how, arm, i }))).flat());
  // Mixed, but both arms of a try stay together: a slow quarter of an hour on the emulator hits both.
  const pairs = [];
  for (let i = 0; i < plan.length; i += 2) pairs.push(plan.slice(i, i + 2));
  for (let i = pairs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pairs[i], pairs[j]] = [pairs[j], pairs[i]]; }
  let k = 0;
  for (const one of pairs.flat()) {
    k++;
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    const key = `${one.kind} | ${one.source} | ${one.how || 'no early stop'} | ${one.arm}`;
    const s = (r.sum[key] ||= { tries: 0, lost: 0, short: 0, halfAfter1: 0, damagedAfter2: 0, writeRan: 0, errors: 0 });
    const slot = one.source === 'real' ? reals[one.i % reals.length] : one.source;
    try {
      await place(slot);
      const row = { k, ...one, slot, early: [], full: [] };
      if (one.how) for (let j = 0; j < 2; j++) row.early.push(await early(one.arm, one.how));
      // A healthy store that is still fine after both stops: read it on every 10th try only.
      const needed = one.kind !== 'healthy' || row.early.some((x) => x.disk !== 'fine') || one.i % 10 === 0;
      if (needed) for (let j = 0; j < 2 && !row.full.some((x) => x.loss); j++) { const f = await full(one.arm, base[slot]); delete f.ids; row.full.push(f); }
      row.lost = row.full.some((x) => x.loss);
      row.short = !row.lost && row.full.some((x) => x.missing > 0);
      s.tries++;
      if (row.lost) s.lost++;
      if (row.short) s.short++;
      if (row.early[0]?.disk === 'half') s.halfAfter1++;
      if (row.early[1]?.disk === 'damaged') s.damagedAfter2++;
      if (row.full.length && row.full.every((x) => x.oldLogGone)) s.writeRan++;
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
