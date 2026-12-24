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

export default (ctx) => run(ctx, TRIES);
export async function run(ctx, tries) {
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
  // The app's own code: on the build with the cut its two rows, on the base build the control. Two stores: 20 per use.
  const has = await lab.hasCut();
  const plan = [];
  for (let i = 0; i < tries; i++) for (const slot of ['small', 'sorted']) for (const use of ['a save per start', '5 MB in the first start']) for (const arm of has ? ['cut', 'cut on a clean MANIFEST'] : ['nothing']) plan.push({ i, slot, use, arm });
  for (const one of plan) {
    const { i, slot, use, arm } = one;
    const key = `${slot} | ${use} | ${arm}`;
    const s = (r.sum[key] ||= { tries: 0, lost: 0, lostAt: [], short: 0, saveMissing: 0, cutOk: 0, cutOther: 0, errors: 0 });
    const row = { slot, use, arm, i, starts: [] };
    try {
      await lab.place(app, slot);
      if (arm !== 'cut on a clean MANIFEST') row.made = await halfEntry();
      const saved = [];
      for (let k = 0; k < STARTS; k++) {
        const one = {};
        await lab.clearLines();
        const id = ++n;
        const f = await lab.fullStart(app, { act: async (page, t) => {
          if (k === 0 && use !== 'a save per start') await lab.fillApp(page, 90);
          await lab.saveByHand(app, page, id); await lab.waitSaved(t, id); await sleep(1500);
        } });
        const l = await lab.cutLines();
        if (has ? !lab.both(l) : l.length) throw new Error(`not counted: the lines were ${JSON.stringify(l)}`);
        if (has) {
          one.lines = [l[0].line, l[0].manifest.line];
          // Its first start must take exactly the added bytes off; nothing else is ever cut here.
          const want = k === 0 && arm === 'cut' ? ['cut', row.made.added] : ['clean', 0];
          one.cutOk = l[0].kind === 'clean' && l[0].manifest.kind === want[0] && l[0].manifest.bytes === want[1];
        }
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
      // Not "wrong" by itself: a start's own forced stop can leave a half record too. The lines are in the row.
      if (has) s[row.starts.every((x) => x.cutOk) ? 'cutOk' : 'cutOther']++;
      lab.record(row);
      log('MANIFEST', JSON.stringify(row));
    } catch (e) {
      const again = !one.again && /no page/.test(e?.message); // the harness could not attach: once more at the end
      if (again) { plan.push({ ...one, again: true }); r.again = (r.again || 0) + 1; } else { r.errors++; s.errors++; }
      log(again ? 'TRY AGAIN' : 'TRY ERROR', key, i, e?.stack || e, JSON.stringify(row));
      for (let j = 0; ; j++) { try { await lab.stop(); await lab.gone(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  }
  log('MANIFEST TOTAL', JSON.stringify(r));
  if (r.errors) throw new Error(`NOT COMPLETE: ${r.errors} failed tries`);
}
