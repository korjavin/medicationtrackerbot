// med-4kmt.13, throwaway: a really full disk, today's app against the same with the shell's cut (by script).
// One try: the store put back, the disk filled to the level, a start, a save, two starts; then room again and one
// more start. `half`: the store already ends in half a record. `burst`: the app's own saves until the disk refuses
// one. (Going on in the same run after that, limit C5: db-loss-refused.) Between tries the store, the shell's memory
// and the filler are put back. Tries fixed here. `product`: acceptance 4, run on
// the build with LogCut.kt (its rows: "cut") and on its base (its rows: "today"); a cut has run when its line says so.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const LEVELS = [0, 200, 3584, 5120]; // KB the app can still write; 0 came out of run 51523564674
const ROOM = 100 * 1024; // KB, "there is room again"
const CASES = {
  'one save | today': {}, 'one save | cut': { cut: true },
  'half record | today': { half: true }, 'half record | cut': { half: true, cut: true },
  'saves until refused, then stopped | today': { burst: true }, 'saves until refused, then stopped | cut': { burst: true, cut: true },
};
const names = Object.keys(CASES);
const PLAN = { pilot: { tries: 1, cases: names }, main: { tries: 15, cases: names.slice(0, 4) }, more: { tries: 15, cases: names.slice(4) }, product: { tries: 15,cases: names } };
const MAX_MS = 180 * 60_000;
const FILL = '/data/local/tmp/dbl-full';

export default (ctx) => run(ctx, 'main');
export async function run(ctx, part, product = false) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossFull = { part, sum: {}, errors: 0, outOfTime: 0 });
  log('PART', `full ${part}`, await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const free = async () => Number(await shell('sync; df -k /data | tail -1 | awk \'{print $4}\''));
  const REST = `/data/data/${pkg}/dbl-rest`;
  const empty = () => shell(`rm -f ${FILL} ${REST}; sync`);
  let reserve = 0; // KB that df calls free although no write gets them
  /** The sizes are worked out here: the device's shell counts in 32 bits. */
  const fill = async (leaveKB) => {
    // ext4 keeps 16 MB that df calls free and nobody can write (run 51522541230), and Android more that only root can
    // (run 51523564674: 5 MB "free" and the app could write nothing). So the last part is written as the app's own user
    // until a write is refused, that is the floor, then exactly `leaveKB` are given back: room the app can really use.
    const said = [];
    await shell(`rm -f ${REST} ${FILL}; sync`);
    const [a, size1] = (await lab.as('stat -f -c "%a %S" .')).trim().split(/\s+/).map(Number);
    said.push(`${(a * size1) / 1024} KB for the app`, await shell(`fallocate -l ${a * size1 - 96 * 1024 * 1024} ${FILL} 2>&1; true`));
    for (let i = 0; i < 6; i++) {
      const end = await lab.as(`rm -f ${REST}; sync; dd if=/dev/zero of=${REST} bs=4096 2>&1; sync; dd if=/dev/zero bs=4096 2>&1 >> ${REST}; sync; true`);
      const floor = await free(); const size = await lab.size(REST);
      if (!/No space left/.test(end) || size < (leaveKB + 1024) * 1024) { said.push(`${floor} KB, rest ${size}: ${end}`); continue; }
      if (leaveKB) await shell(`truncate -s ${size - leaveKB * 1024} ${REST}`);
      const now = await free();
      if (Math.abs(now - floor - leaveKB) <= Math.max(60, leaveKB * 0.04)) { reserve = floor; return now - floor; }
      said.push(`floor ${floor} KB, then ${now} KB`);
    }
    throw new Error(`the disk cannot be filled to ${leaveKB} KB: ${await free()} KB free; ${said.join(' | ')}; ${await shell('mount | grep " /data "; df -k /data; true')}`);
  };
  const look = async () => {
    const d = await lab.inspect(app);
    const of = (x) => (!x ? 'none' : x.bad ? 'damaged' : x.tail === 'unfinished' ? 'half' : 'clean');
    return { log: of(d.log), manifest: of(d.manifest), files: d.files, why: d.log?.why };
  };
  /** Wait for what the person sees (dbl-spy.js), then say it with what the engine said. */
  const outcome = async (t, ms = 45_000) => {
    const said = async () => [...(await shell(`logcat -d -v epoch -T ${t} | grep "dbl shown"; true`)).matchAll(/dbl shown (\w+)/g)].map((m) => m[1]);
    for (const end = Date.now() + ms; Date.now() < end && !(await said()).length;) await sleep(700);
    await sleep(3000);
    const l = await lab.logs(t);
    return {
      shown: (await said()).at(-1) || 'nothing',
      // Not lab's lossLine: "Failed to open" can be the full disk alone.
      loss: l.opens.some((o) => o.dataLoss === 'total') || l.chromium.some((x) => /corrupted \(and deleted\)/.test(x)),
      openErrors: [...new Set(l.opens.filter((o) => o.ev === 'error').map((o) => `${o.db}: ${o.error}`))],
      // The engine found damage, with or without an app start in between.
      damageFound: l.chromium.some((x) => /Corruption/.test(x)),
      engine: [...new Set(l.chromium.map((x) => x.replace(/^.*?chromium: /, '').replace(/\/data\/user\S+leveldb,/, '').slice(0, 240)))].slice(0, 6),
    };
  };
  const page = async () => { for (let i = 0; i < 4; i++) { const p = await ctx.attachPage(); if (p) return p; } throw new Error('no page'); };
  const read = async (one, base) => {
    if (one.shown !== 'today') return one;
    let st;
    try { st = await lab.state(app, await page()); } catch (e) { if (/no page/.test(e?.message)) throw e; return { ...one, unread: String(e?.message).split('\n')[0] }; } // the disk is full for a reader too
    return { ...one, records: Object.keys(st.seed).length, missing: base.filter((x) => !(x in st.seed)).length, ns: st.ns };
  };
  const estimate = (p) => p.evaluate(async () => { const e = await navigator.storage.estimate(); return { usageKB: Math.round(e.usage / 1024), quotaKB: Math.round(e.quota / 1024) }; }).catch((e) => String(e).slice(0, 120));
  const go = async () => {
    if (await lab.alive()) throw new Error('the last process is still there');
    await sleep(1200);
    const t = await lab.now();
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}`);
    return outcome(t);
  };

  let base;
  await ctx.step('store', async () => {
    await empty();
    await lab.seedApp();
    base = (await lab.fullStart(app, { act: async (p, t) => { await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1); await sleep(1500); } })).ids;
    await lab.keepAll(app, 'whole');
    await lab.damage['last log record cut in half'](app); await lab.keepAll(app, 'hand');
    log('STORE', base.length, await free(), 'KB free');
  });

  // The free room by three clocks: df, what StatFs reads (statvfs, as the app's own user), and the page.
  // stat -f: %a = blocks for apps (StatFs.getAvailableBytes, File.getUsableSpace), %f = all free ones.
  if (part === 'main' && !product) for (const level of [...LEVELS, 20 * 1024, ROOM]) for (let i = 0; i < 2; i++) {
    try {
      await empty(); await lab.place(app, 'whole'); await fill(level);
      const one = await go();
      const [a, f, , size] = (await lab.as(`stat -f -c "%a %f %b %S" ${app.dir}`)).trim().split(/\s+/).map(Number);
      log('ROOM', JSON.stringify({ level, dfKB: await free(), statfsAppKB: (a * size) / 1024, statfsAllKB: (f * size) / 1024, estimate: await estimate(await page()), shown: one.shown }));
    } catch (e) { log('ROOM ERROR', level, e?.stack || e); await empty(); await halt(); }
  }

  let n = 100;
  const has = product && (await lab.hasCut());
  const { tries } = PLAN[part];
  const cases = PLAN[part].cases.filter((x) => !product || x.endsWith(has ? '| cut' : '| today'));
  for (let i = 0; i < tries; i++) for (const level of LEVELS) for (const name of cases) {
    if (!lab.mine(i)) continue;
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    const c = CASES[name];
    const key = `${level} KB | ${name}`;
    const s = (r.sum[key] ||= { tries: 0, lost: 0, notOpened: 0, halfAfterSaves: 0, damagedAfterSaves: 0, refused: 0, doneMissing: 0, cut: 0, cutWrong: 0, errors: 0 });
    const row = { level, name, i, cuts: [], starts: [] };
    const done = [];
    try {
      await empty(); await lab.place(app, c.half ? 'hand' : 'whole');
      row.freeBefore = await fill(level); row.dfReserveKB = reserve; // df's own numbers below are higher by this
      const open = async () => {
        if (c.cut && !product) row.cuts.push(await lab.cut(app));
        if (product) await lab.clearLines();
        const o = await go();
        // On a full disk the lines themselves may not be kept.
        if (product) { const l = (await lab.cutLines()).at(-1); o.line = l?.line; o.manifestLine = l?.manifest?.line; }
        return o;
      };
      const saveOne = async () => {
        const id = ++n; const t = await lab.now();
        await lab.saveByHand(app, await page(), id);
        const ok = await lab.waitSaved(t, id, 8000).then(() => true, () => false);
        if (ok) done.push(id);
        await sleep(1500);
        return ok ? 'done' : 'refused';
      };
      const told = (m) => { const k = m === 'none' ? 'refusedWithoutMessage' : m.startsWith('not read') ? 'refusedMessageNotRead' : 'refusedWithMessage'; s[k] = (s[k] || 0) + 1; };
      // What the person sees on the full disk, once per level and case (med-4kmt.16, med-4kmt.14.12).
      const picture = async (when) => { if (i < 2) await ctx.shot(`${level}KB-${name.replace(/\W+/g, '-')}-${when}-${i}`); };
      row.starts.push(await open());
      await picture('start');
      if (row.starts[0].shown === 'today') {
        if (c.burst) {
          const t = await lab.now(); const from = (n += 100_000);
          await lab.stream(app, await page(), from + 1);
          let end = '';
          for (let j = 0; j < 60 && !end; j++) { await sleep(1000); end = (await shell(`logcat -d -v epoch -T ${t} | grep "dbl error" | head -1; true`)).trim(); }
          n += 50_000;
          row.burst = { end: end.slice(0, 260) || 'none refused in 60 s', saves: 0, free: await free(), disk: await look() };
          const ok = (await lab.logs(t)).saved; row.burst.saves = ok.length; done.push(...ok);
          if (end) {
            s.refused++; await sleep(1500);
            row.burst.message = /dbl message (.*?)\."/.exec(await shell(`logcat -d -v epoch -T ${t} | grep "dbl message"; true`))?.[1] || 'not read: no line';
            told(row.burst.message);
          }
        } else { 
          row.save = await saveOne();
          if (row.save === 'refused') { s.refused++; row.message = await (await page()).evaluate(() => document.querySelector('.mt-confirm-modal')?.textContent.replace(/\s+/g, ' ').trim().slice(0, 160) || 'none').catch((e) => `not read: ${String(e).slice(0, 80)}`); told(row.message); }
        }
        await picture('saved');
      }
      await halt();
      row.freeAfter = await free();
      row.disk = await look();
      const before = await lab.topLog(app);
      for (let k = 0; k < 2; k++) { row.starts.push(await read(await open(), base)); await halt(); }
      await empty();
      const end = await read(await open(), base); await halt();
      row.starts.push(end);
      if (end.shown !== 'lost' && !end.ns) throw new Error(`not counted: with room again the store was not read: ${JSON.stringify(end)}`);
      row.lost = row.starts.some((x) => x.loss || x.shown === 'lost') || end.missing > 0;
      // Lost inside one running app, with no app start (so no cut) between the refused write and the loss: limit C5.
      row.damageFoundAtStart = row.starts.findIndex((x) => x.damageFound) + 1 || null;
      // Every save the app had shown as done must be there at the end.
      row.done = done.length; row.doneMissing = end.ns ? done.filter((x) => !end.ns.includes(x)).length : null;
      if (!row.lost && row.doneMissing) { // by cause: on a full disk an entry can stand behind an earlier refused save
        row.causes = lab.causes(before, done.filter((x) => !end.ns.includes(x)));
        for (const [why, ids] of Object.entries(row.causes)) s[`gone, ${why}`] = (s[`gone, ${why}`] || 0) + ids.length;
      }
      for (const x of row.starts) if (x.ns) x.ns = x.ns.length;
      if (has) { const without = row.starts.filter((x) => !x.line || !x.manifestLine).length; s.startsWithoutLine = (s.startsWithoutLine || 0) + without; if (without === row.starts.length) throw new Error('not counted: the cut never said that it ran'); }
      s.tries++;
      if (row.lost) s.lost++;
      if (row.starts.slice(0, 3).some((x) => x.shown !== 'today' && !x.loss && x.shown !== 'lost')) s.notOpened++;
      if (row.disk.log === 'half') s.halfAfterSaves++;
      if (row.disk.log === 'damaged') s.damagedAfterSaves++;
      if (!row.lost && row.doneMissing) s.doneMissing++;
      if (row.cuts.some((x) => x.log?.cut) || row.starts.some((x) => /^cut /.test(x.line || '') || /^cut /.test(x.manifestLine || ''))) s.cut++;
      if (row.cuts.some((x) => !x.log?.ok)) s.cutWrong++;
      lab.record(row);
      log('FULL', JSON.stringify(row));
    } catch (e) {
      r.errors++; s.errors++;
      log('TRY ERROR', key, i, e?.stack || e, JSON.stringify(row));
      for (let j = 0; ; j++) { try { await empty(); await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  }
  await empty();
  log('FULL TOTAL', JSON.stringify(r));
  if (r.errors || r.outOfTime) throw new Error(`NOT COMPLETE: ${r.errors} failed tries, ${r.outOfTime} not run`);
}
