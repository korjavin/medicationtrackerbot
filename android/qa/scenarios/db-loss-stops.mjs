// med-4kmt.13 on a build with the cut (LogCut.kt), throwaway: acceptance 1, 3 and 6. Both arms are one APK: the
// arm without a cut makes it fail at once (debug hook). It has run when its own line says so (K6), never inferred.
//   real     1, 6: saves going on, a stop at a random moment, two full starts: records, and every save shown as done
//   half     1, 6: the same from logs that already end in half a record (by hand, and four from real stops)
//   healthy  3: a healthy store, two starts cut short early, then two full starts; `five` with five of them
//   bad      3: a log that ends in half a record, two starts cut short early, then two full starts
// An early stop is drawn from the first 6 s after `am start`, or (`aimed`) from the span in which the cut runs on
// this very emulator, measured first. Both arms of a try get the same draws. Tries fixed here.
import { readdirSync } from 'node:fs';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const FIXTURES = new URL('../fixtures/db-loss-app/', import.meta.url).pathname;
const PLAN = { // [kind, store, how the early stops fall, how many of them, tries per arm]
  pilot: [['real', 'whole', null, 0, 1], ['half', 'real', null, 0, 1], ['healthy', 'whole', 'aimed', 5, 1], ['bad', 'hand', 'aimed', 2, 2]],
  real: [['real', 'whole', null, 0, 100], ['half', 'hand', null, 0, 20], ['half', 'real', null, 0, 20]],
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
  const place = async (slot, arm) => { await lab.place(app, slot, 'whole'); await lab.clearLines(); await lab.useCut(arm === 'with' ? 'cut' : 'throw'); };
  await ctx.step('stores', async () => {
    await lab.seedApp();
    await lab.fullStart(app, { act: async (p, t) => { await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1); await sleep(1500); } });
    await lab.keepAll(app, 'whole');
    await lab.damage['last log record cut in half'](app); await lab.keep(app, 'hand');
    for (const d of reals) { await lab.load(app, FIXTURES + d); await lab.keep(app, d); }
  });
  const base = {};
  for (const slot of ['whole', 'hand', ...reals]) {
    await place(slot, 'without');
    const f = await lab.fullStart(app); if (f.loss) throw new Error(`${slot}: lost at its first start`);
    base[slot] = f; log('BASE', slot, f.ids.length, f.ns.length);
  }
  const look = async () => { const d = await lab.inspect(app); const of = (x) => (!x ? 'none' : x.bad ? 'damaged' : x.tail === 'unfinished' ? 'half' : 'clean'); return `${of(d.log)}${d.manifest && of(d.manifest) !== 'clean' ? `, MANIFEST ${of(d.manifest)}` : ''}`; };
  /** The lines since the last call: which starts the cut really ran in. */
  const lines = async () => { const l = await lab.cutLines(); await lab.clearLines(); return l.map((x) => x.line); };
  const early = async (at) => {
    const before = await look(); const t = await lab.now(); await sleep(800);
    await shell(`am start -n ${pkg}/${app.activity} > /dev/null; sleep ${at.toFixed(3)}; cmd activity force-stop ${pkg}`);
    await halt();
    const text = (await shell(`logcat -d -v epoch -T ${t}`)).split('\n');
    const when = (re) => Number(text.find((l) => re.test(l))?.trim().split(/\s+/)[0]) || null;
    const from = when(new RegExp(`START u0 .*${pkg}/`)); const killed = when(new RegExp(`Force stopping ${pkg}|Killing \\d+:${pkg}`));
    const l = await lab.cutLines(); await lab.clearLines();
    // The line is written after the cut and may die with the process: no line = the cut may still have run.
    return { at: Math.round(at * 1000), killedMs: killed && from && Math.round((killed - from) * 1000), cutFromMs: l[0] && from && Math.round((l[0].at - from) * 1000 - l[0].ms), cutToMs: l[0] && from && Math.round((l[0].at - from) * 1000), line: l.map((x) => x.line), before, after: await look() };
  };

  const span = { spread: [0, SPAN] };
  if (PLAN[part].some((x) => x[2] === 'aimed')) {
    const c = [];
    for (let i = 0; i < 12; i++) { await place('hand', 'with'); c.push(await early(4)); }
    const ok = c.filter((x) => x.line.length && x.killedMs).slice(2);
    if (ok.length < 6) throw new Error(`the cut's moment cannot be measured: ${JSON.stringify(c)}`);
    const lag = ok.map((x) => x.killedMs - x.at).sort((a, b) => a - b)[ok.length >> 1];
    span.aimed = [Math.max(0, (Math.min(...ok.map((x) => x.cutFromMs)) - lag) / 1000 - 0.1), Math.max(0.05, (Math.max(...ok.map((x) => x.cutToMs)) - lag) / 1000 + 0.15)];
    r.span = { ...span, lag }; log('SPAN', JSON.stringify(r.span), JSON.stringify(c));
  }
  const pairs = PLAN[part].flatMap(([kind, store, how, stops, tries]) => Array.from({ length: tries }, (_, i) => {
    const at = Array.from({ length: stops }, () => span[how][0] + Math.random() * (span[how][1] - span[how][0]));
    const saving = 500 + Math.random() * 1500;
    return (i % 2 ? ['with', 'without'] : ['without', 'with']).map((arm) => ({ kind, store, how, stops, i, arm, at, saving }));
  }));
  // Mixed, but both arms of a try stay together: a slow quarter of an hour on the emulator hits both.
  for (let i = pairs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pairs[i], pairs[j]] = [pairs[j], pairs[i]]; }
  let n = 1_000_000;
  for (const [k, pair] of pairs.entries()) {
    if (Date.now() - t0 > MAX_MS) { r.outOfTime += 2; continue; } // both arms or neither
    for (const one of pair) {
      const key = `${one.kind}${one.stops ? `, ${one.stops} early stops ${one.how}` : ''} | ${one.store} | ${one.arm} the cut`;
      const s = (r.sum[key] ||= { tries: 0, lost: 0, short: 0, saveMissing: 0, halfAtStop: 0, cutRan: 0, noLine: 0, wrongArm: 0, errors: 0 });
      const slot = one.store === 'real' ? reals[one.i % reals.length] : one.store;
      const row = { k, ...one, slot, early: [], full: [] };
      try {
        await place(slot, one.arm);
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
        for (let j = 0; j < 2 && !row.full.some((x) => x.loss); j++) {
          const f = await lab.fullStart(app); const l = await lines(); seen.push(...l);
          row.full.push({ loss: f.loss, missing: base[slot].ids.filter((x) => !f.ids.includes(x)).length, saveMissing: must.filter((x) => !f.ns.includes(x)).length, lines: l, disk: await look() });
          if (l.length !== 1) s.noLine++;
        }
        const wrong = seen.some((l) => l.startsWith('error') !== (one.arm === 'without'));
        s.tries++;
        if (wrong) s.wrongArm++;
        if ([...seen, ...row.early.flatMap((x) => x.line)].some((l) => /^cut /.test(l))) s.cutRan++;
        row.lost = row.full.some((x) => x.loss); if (row.lost) s.lost++;
        if (!row.lost && row.full.some((x) => x.missing)) s.short++;
        if (!row.lost && row.full.some((x) => x.saveMissing)) s.saveMissing++;
        lab.record(row); log('STOPS', JSON.stringify(row));
      } catch (e) {
        r.errors++; s.errors++;
        log('TRY ERROR', k, key, e?.stack || e, JSON.stringify(row));
        for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
      }
    }
  }
  log('STOPS TOTAL', JSON.stringify(r));
}
