// med-4kmt.13, throwaway: saves per second, the build with the cut against its base, in turns on ONE emulator.
// Both APKs carry the same web bundle and are built in the same job. Every start begins with the same store.
import { execFileSync } from 'node:child_process';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const TRIES = 10; // counted starts per build
const MS = 10_000;

export default async function dbLossSpeed(ctx) {
  const { shell, sleep, log } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const apks = { cut: process.env.QA_APK_CUT, control: process.env.QA_APK_BASE };
  if (!apks.cut || !apks.control) throw new Error('two APKs are needed');
  const install = (arm) => execFileSync('adb', ['install', '-r', apks[arm]], { timeout: 300_000 });
  const r = (ctx.results.dbLossSpeed = { rows: [], sum: {}, again: 0 });
  log('PART', 'speed', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  await lab.seedApp();
  const base = (await lab.fullStart(app)).ids.length;
  await lab.keepAll(app, 'whole');
  let n = 1_000_000;
  const one = async (arm) => {
    await lab.place(app, 'whole'); await lab.clearLines();
    const page = await lab.start(app); await sleep(2000); // as in the rows with real stops
    const from = (n += 100_000);
    // The same save as lab.stream, counted in the page: at 1.5 s, about where those rows stop, and at the end.
    const got = await page.evaluate(async ([first, ms]) => {
      const t0 = performance.now(); let k = 0; let early = 0;
      for (; performance.now() - t0 < ms; k++) {
        await window.apiCall('/api/bp', 'POST', {
          measured_at: new Date(Date.now() - 86400000 - ((first + k) % 1000000) * 1000).toISOString(),
          systolic: 120, diastolic: 80, pulse: 60, site: 'right_arm', position: 'seated', notes: `dbl-${first + k}-`,
        });
        console.log(`dbl saved ${first + k}`);
        if (performance.now() - t0 < 1500) early = k + 1;
      }
      return { saves: k, early, ms: performance.now() - t0 };
    }, [from, MS]);
    const lines = await lab.cutLines();
    await lab.stop(); await lab.gone();
    if ((arm === 'cut') !== (lines.length > 0)) throw new Error(`the build is not what it says: ${arm} ${JSON.stringify(lines)}`);
    return { perSecond: Math.round((got.saves / got.ms) * 1000), first1500ms: got.early, line: lines[0]?.line };
  };
  const twice = async (arm) => { try { return await one(arm); } catch (e) { if (!/no page/.test(e?.message)) throw e; r.again++; log('TRY AGAIN', arm); await lab.stop(); await lab.gone(); return one(arm); } };
  for (let i = 0; i < TRIES; i++) for (const arm of ['cut', 'control']) {
    install(arm);
    await twice(arm); // the first start after an install does more work: not counted
    const row = { i, arm, records: base, load: (await shell('cat /proc/loadavg')).split(' ')[0], ...(await twice(arm)) };
    r.rows.push(row); lab.record(row); log('SPEED', JSON.stringify(row));
  }
  const spread = (v) => { const s = [...v].sort((a, b) => a - b); return { n: s.length, min: s[0], median: (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2, max: s.at(-1) }; };
  for (const arm of ['cut', 'control']) for (const k of ['perSecond', 'first1500ms']) r.sum[`${arm} ${k}`] = spread(r.rows.filter((x) => x.arm === arm).map((x) => x[k]));
  log('SPEED TOTAL', JSON.stringify(r.sum), 'again', r.again);
}
