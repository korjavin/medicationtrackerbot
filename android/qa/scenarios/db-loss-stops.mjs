// med-4kmt.13, throwaway: acceptance 1, 3 and 6. Run on the build with the cut (LogCut.kt) and, as the control, on
// its base on master: same plan, same number of tries, same drawn moments. The cut has run when its own line says so
// (K6), never inferred: on the build with it a try whose full starts lack that line is an error and does not count.
//   real     1, 6: saves going on, a stop at a random moment, two full starts: records, and every save shown as done
//   half     1, 6: the same from logs that already end in half a record (by hand, and four from real stops)
//   healthy  3: a healthy store, two starts cut short early, then two full starts; `five` with five of them
//   bad      3: a log that ends in half a record, two starts cut short early, then two full starts
// An early stop is drawn from the first 6 s after `am start`, or (`aimed`) from the span between the process's birth
// and its first WebView, where the cut runs, measured first on this very emulator, on both builds alike.
import { readdirSync } from 'node:fs';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const FIXTURES = new URL('../fixtures/db-loss-app/', import.meta.url).pathname;
const PLAN = { // [kind, store, how the early stops fall, how many of them, tries per arm]
  pilot: [['real', 'whole', null, 0, 1], ['half', 'real', null, 0, 1], ['healthy', 'whole', 'aimed', 5, 1], ['bad', 'hand', 'aimed', 2, 2]],
  real: [['real', 'whole', null, 0, 150], ['half', 'hand', null, 0, 20], ['half', 'real', null, 0, 20]],
  early: [['healthy', 'whole', 'spread', 2, 60], ['healthy', 'whole', 'aimed', 2, 100], ['healthy', 'whole', 'aimed', 5, 40]],
  bad: [['bad', 'hand', 'spread', 2, 35], ['bad', 'real', 'spread', 2, 35], ['bad', 'hand', 'aimed', 2, 35], ['bad', 'real', 'aimed', 2, 35], ['bad', 'hand', 'aimed', 5, 20]],
};
const SPAN = 6;
const MAX_MS = 185 * 60_000;

export default (ctx) => run(ctx, 'real');
export async function run(ctx, part) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossStops = { part, sum: {}, errors: 0, outOfTime: 0 });
  log('PART', `stops ${part}`, await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const reals = readdirSync(FIXTURES);
  const place = async (slot) => { await lab.place(app, slot, 'whole'); await lab.clearLines(); };
  await ctx.step('stores', async () => {
    await lab.seedApp();
    await lab.fullStart(app, { act: async (p, t) => { await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1); await sleep(1500); } });
    await lab.keepAll(app, 'whole');
    await lab.damage['last log record cut in half'](app); await lab.keep(app, 'hand');
    for (const d of reals) { await lab.load(app, FIXTURES + d); await lab.keep(app, d); }
  });
  const arm = (await lab.hasCut()) ? 'with' : 'without';
  r.localStorage = lab.local = {}; // read and written at every start from here on
  const base = {}; const slotLogs = {};
  for (const slot of ['whole', 'hand', ...reals]) {
    await place(slot); slotLogs[slot] = await lab.topLog(app);
    const f = await lab.fullStart(app); if (f.loss) throw new Error(`${slot}: lost at its first start`);
    base[slot] = f; log('BASE', slot, f.ids.length, f.ns.length);
  }
  const look = async () => { const d = await lab.inspect(app); const of = (x) => (!x ? 'none' : x.bad ? 'damaged' : x.tail === 'unfinished' ? 'half' : 'clean'); return `${of(d.log)}${d.manifest && of(d.manifest) !== 'clean' ? `, MANIFEST ${of(d.manifest)}` : ''}`; };
  /** The lines since the last call: which starts the cut really ran in. */
  const lines = async () => { const l = await lab.cutLines(); await lab.clearLines(); return spoken(l); };
  const spoken = (l) => l.flatMap((x) => [x.line, ...(x.manifest ? [`manifest ${x.manifest.line}`] : [])]);
  const early = async (at) => {
    const before = await look(); const t = await lab.now(); await sleep(800);
    await shell(`am start -n ${pkg}/${app.activity} > /dev/null; sleep ${at.toFixed(3)}; cmd activity force-stop ${pkg}`);
    await halt();
    const text = (await shell(`logcat -d -v epoch -T ${t}`)).split('\n');
    const when = (re) => Number(text.find((l) => re.test(l))?.trim().split(/\s+/)[0]) || null;
    const from = when(new RegExp(`START u0 .*${pkg}/`)); const killed = when(new RegExp(`Force stopping ${pkg}|Killing \\d+:${pkg}`));
    const l = await lab.cutLines(); await lab.clearLines();
    const since = (re) => { const x = when(re); return x && from ? Math.round((x - from) * 1000) : null; };
    const bornMs = since(new RegExp(`Start proc \\d+:${pkg}/`)); const webviewMs = since(/webview in/);
    // The line is written after the cut and may die with the process: no line = the cut may still have run.
    return { at: Math.round(at * 1000), bornMs, webviewMs, killedMs: killed && from && Math.round((killed - from) * 1000), cutFromMs: l[0] && from && Math.round((l[0].at - from) * 1000 - l[0].ms), cutToMs: l[0] && from && Math.round(((l[0].manifest || l[0]).at - from) * 1000), line: spoken(l), before, after: await look() };
  };

  const span = { spread: [0, SPAN] };
  if (PLAN[part].some((x) => x[2] === 'aimed')) {
    const c = [];
    for (let i = 0; i < 12; i++) { await place('hand'); c.push(await early(4)); }
    const ok = c.filter((x) => x.bornMs && x.webviewMs && x.killedMs).slice(2);
    if (ok.length < 6) throw new Error(`the cut's moment cannot be measured: ${JSON.stringify(c)}`);
    const lag = ok.map((x) => x.killedMs - x.at).sort((a, b) => a - b)[ok.length >> 1];
    // `am start` itself takes a while to come back: what lies before that cannot be hit by a stop after it.
    span.aimed = [Math.max(0, (Math.min(...ok.map((x) => x.bornMs)) - lag) / 1000), Math.max(0.05, (Math.max(...ok.map((x) => x.webviewMs)) - lag) / 1000 + 0.05)];
    r.span = { ...span, lag }; log('SPAN', JSON.stringify(r.span), JSON.stringify(c));
  }
  const draw = lab.draws(20261224);
  const plan = PLAN[part].flatMap(([kind, store, how, stops, tries]) => Array.from({ length: tries }, (_, i) => {
    const at = Array.from({ length: stops }, () => span[how][0] + draw() * (span[how][1] - span[how][0]));
    return { kind, store, how, stops, i, arm, at, saving: 500 + draw() * 1500 };
  }));
  for (let i = plan.length - 1; i > 0; i--) { const j = Math.floor(draw() * (i + 1)); [plan[i], plan[j]] = [plan[j], plan[i]]; }
  let n = 1_000_000; let failed = null;
  for (const [k, one] of plan.entries()) {
    if (!one.again && !lab.mine(k)) continue;
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    {
      const key = `${one.kind}${one.stops ? `, ${one.stops} early stops ${one.how}` : ''} | ${one.store} | ${one.arm} the cut`;
      const s = (r.sum[key] ||= { tries: 0, lost: 0, short: 0, saveMissing: 0, halfAtStop: 0, cutRan: 0, errors: 0 });
      const slot = one.store === 'real' ? reals[one.i % reals.length] : one.store;
      const row = { k, ...one, slot, early: [], full: [] };
      try {
        await place(slot);
        let must = base[slot].ns;
        if (one.kind === 'real') {
          const page = await lab.start(app); await sleep(2000);
          const t = await lab.now(); const from = (n += 100_000);
          await lab.stream(app, page, from); await sleep(one.saving);
          await lab.stop(); await lab.gone();
          must = [...must, ...(await lab.logs(t)).saved]; row.saved = must.length;
          row.atStop = await look(); if (/half/.test(row.atStop)) s.halfAtStop++;
          await lab.clearLines();
        }
        for (const at of one.at) row.early.push(await early(at));
        const seen = [];
        // For whatever goes missing: the log as the stop left it, before any cut, and the folder with it.
        if (!one.stops) await lab.keep(app, 'atstop');
        const before = one.stops ? slotLogs[slot] : await lab.topLog(app);
        // A healthy store whose files are still clean after every early stop cannot be lost: read every 10th of those.
        const needed = one.kind !== 'healthy' || row.early.some((x) => x.after !== 'clean') || one.i % 10 === 0;
        if (needed) s.fullyRead = (s.fullyRead || 0) + 1;
        if (needed) for (let j = 0; j < 2 && !row.full.some((x) => x.loss); j++) {
          const f = await lab.fullStart(app); const l = await lines(); seen.push(...l);
          (row.goneIds ||= []).push(...must.filter((x) => !f.ns.includes(x)));
          row.full.push({ loss: f.loss, missing: base[slot].ids.filter((x) => !f.ids.includes(x)).length, saveMissing: must.filter((x) => !f.ns.includes(x)).length, lines: l, disk: await look() });
          if (l.length !== (arm === 'with' ? 2 : 0) || l.some((x) => /^(manifest )?error/.test(x))) throw new Error(`not counted: the cut's lines at a full start were ${JSON.stringify(l)}`);
        }
        s.tries++;
        if ([...seen, ...row.early.flatMap((x) => x.line)].some((l) => /^(manifest )?cut /.test(l))) s.cutRan++;
        row.lost = row.full.some((x) => x.loss); if (row.lost) s.lost++;
        if (!row.lost && row.full.some((x) => x.missing)) s.short++;
        const gone = row.lost ? [] : [...new Set(row.goneIds)];
        if (gone.length) {
          s.saveMissing++;
          row.causes = lab.causes(before, gone);
          for (const [why, ids] of Object.entries(row.causes)) s[`gone, ${why}`] = (s[`gone, ${why}`] || 0) + ids.length;
          if (!one.stops) lab.pull(app, 'atstop', `gone-${part}-${k}`);
        }
        lab.record(row); log('STOPS', JSON.stringify(row));
        // Condition 6: with the cut, an entry shown as saved into a log that was whole may never be missing.
        if (arm === 'with' && gone.length && Object.keys(row.causes).some((x) => x !== 'older damage')) { failed = `CONDITION 6: ${JSON.stringify(row.causes)}`; break; }
      } catch (e) {
        // The harness could not attach to the page: that try once more at the end, and both are in the log.
        const again = !one.again && /no page/.test(e?.message);
        if (again) { plan.push({ ...one, again: true }); r.again = (r.again || 0) + 1; } else { r.errors++; s.errors++; }
        log(again ? 'TRY AGAIN' : 'TRY ERROR', k, key, e?.stack || e, JSON.stringify(row));
        for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
      }
    }
  }
  log('STOPS TOTAL', JSON.stringify(r));
  if (failed) throw new Error(failed); // first: a real failure must not hide behind an unfinished row
  if (r.errors || r.outOfTime) throw new Error(`NOT COMPLETE: ${r.errors} failed tries, ${r.outOfTime} not run`);
}
