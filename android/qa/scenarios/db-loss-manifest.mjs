// med-4kmt.13 acceptance 10, throwaway: does an unfinished end of the MANIFEST lose the database, and does the cut help?
// Made by hand: a stop in the middle of a MANIFEST write leaves everything as before plus the first part of one more
// entry. So half a copy of its own last entry is appended; no valid entry is touched.
// The engine writes the MANIFEST only when it sorts its files, so two kinds of use: a save per start, and one start
// that also writes about 5 MB. Tries fixed here, arms alternating.
import { execFileSync } from 'node:child_process';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const TRIES = 10;
const STARTS = 3; // the engine appends in the first, so a loss shows at the second

export default async function dbLossManifest(ctx) {
  const { shell, sleep, log } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossManifest = { sum: {}, errors: 0 });
  log('PART', 'manifest', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const read = (name) => execFileSync('adb', ['exec-out', `cat ${app.dir}/${name}`], { maxBuffer: 1 << 28 });
  const current = () => read('CURRENT').toString().trim();
  const halfEntry = async () => {
    const name = current(); const m = (await lab.inspect(app)).manifest;
    if (m.name !== name || m.tail !== 'clean' || m.bad) throw new Error(`not a clean MANIFEST: ${JSON.stringify(m)}`);
    const bytes = 7 + Math.floor(m.last.len / 2);
    const p = `${app.dir}/${name}`;
    await shell(`dd if=${p} of=/data/local/tmp/dbl-half bs=1 skip=${m.last.off} count=${bytes} 2>/dev/null; cat /data/local/tmp/dbl-half >> ${p}`);
    const after = (await lab.inspect(app)).manifest;
    if (after.tail !== 'unfinished' || after.size !== m.size + bytes) throw new Error(`no half entry: ${JSON.stringify(after)}`);
    return { before: m.size, added: bytes, entries: m.records };
  };
  const base = {};
  await ctx.step('stores', async () => {
    await lab.seedApp();
    await lab.keepAll(app, 'small');
    await lab.fullStart(app, { act: (page) => lab.fillApp(page, 160) });
    await lab.keepAll(app, 'sorted');
    for (const slot of ['small', 'sorted']) {
      await lab.place(app, slot);
      base[slot] = (await lab.fullStart(app)).ids;
      await lab.place(app, slot);
      log('STORE', slot, base[slot].length, JSON.stringify(await lab.inspect(app)));
    }
  });
  let n = 0;
  for (let i = 0; i < TRIES; i++) for (const slot of ['small', 'sorted']) for (const use of ['a save per start', '5 MB in the first start']) for (const arm of ['nothing', 'cut', 'cut on a clean MANIFEST']) {
    const key = `${slot} | ${use} | ${arm}`;
    const s = (r.sum[key] ||= { tries: 0, lost: 0, lostAt: [], short: 0, saveMissing: 0, cutOk: 0, cutWrong: 0, errors: 0 });
    const row = { slot, use, arm, i, starts: [] };
    try {
      await lab.place(app, slot);
      if (arm !== 'cut on a clean MANIFEST') row.made = await halfEntry();
      const saved = [];
      for (let k = 0; k < STARTS; k++) {
        const one = {};
        if (arm !== 'nothing') one.cut = await lab.cut(app, { manifest: true });
        const id = ++n;
        const f = await lab.fullStart(app, { act: async (page, t) => {
          if (k === 0 && use !== 'a save per start') await lab.fillApp(page, 90);
          await lab.saveByHand(app, page, id); await lab.waitSaved(t, id); await sleep(1500);
        } });
        const m = (await lab.inspect(app)).manifest;
        if (!f.loss) saved.push(id);
        Object.assign(one, { loss: f.loss, missing: base[slot].filter((x) => !f.ids.includes(x)).length, saveMissing: saved.filter((x) => !f.ns.includes(x)).length, manifest: m && `${m.name}:${m.size} ${m.bad ? `bad at ${m.bad.off}` : m.tail}` });
        row.starts.push(one);
        if (f.loss) break;
      }
      s.tries++;
      const at = row.starts.findIndex((x) => x.loss) + 1;
      if (at) { s.lost++; s.lostAt.push(at); }
      else if (row.starts.some((x) => x.missing)) s.short++;
      if (!at && row.starts.some((x) => x.saveMissing)) s.saveMissing++;
      const cuts = row.starts.flatMap((x) => (x.cut ? [x.cut.log, x.cut.manifest] : [])).filter(Boolean);
      if (cuts.length) s[cuts.every((c) => c.ok) ? 'cutOk' : 'cutWrong']++;
      lab.record(row);
      log('MANIFEST', JSON.stringify(row));
    } catch (e) {
      r.errors++; s.errors++;
      log('TRY ERROR', key, i, e?.stack || e, JSON.stringify(row));
      for (let j = 0; ; j++) { try { await lab.stop(); await lab.gone(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  }
  log('MANIFEST TOTAL', JSON.stringify(r));
}
