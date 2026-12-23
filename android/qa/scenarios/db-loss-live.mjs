// med-4kmt.1, throwaway: the files are damaged while the app runs. Does the open page notice, does its
// connection get close / versionchange, does it carry on with an empty store? Findings, never failures.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const TRIES = 3; // per damage and action
const DAMAGE = [null, 'byte flipped in the last log record', 'first half of every table zeroed'];
const ACTIONS = ['write on', 'background and back', 'page process killed', 'reload'];

export default async function dbLossLive(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossLive = { tries: [], errors: [] });
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  const renderers = async () => (await shell('ps -A -o PID,NAME | grep webview:sandboxed')
    .catch(() => '')).split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean);

  await ctx.step('seed, with table files', async () => {
    r.seed = Object.keys((await lab.seedApp()).seed).length;
    const page = await lab.start(app);
    await lab.fillApp(page);
    await sleep(3000);
    await lab.stop(); await lab.gone();
    await lab.keep(app, 'tables');
    r.files = (await lab.inspect(app)).files;
  });

  let n = 7000;
  /** Read everything over a new connection, save one entry by hand, read again. */
  const use = async (page) => {
    const out = {};
    const read = async () => {
      try { const st = await lab.state(app, page); return { seed: Object.keys(st.seed).length, ours: st.ns, firstRun: st.firstRun }; } catch (e) { return { error: String(e?.message || e).split('\n')[0].slice(0, 200) }; }
    };
    out.read = await read();
    const t = await lab.now();
    const id = ++n;
    try { await lab.saveByHand(app, page, id); await lab.waitSaved(t, id, 8000); out.saved = id; } catch (e) { out.saveError = String(e?.message || e).split('\n')[0].slice(0, 200); }
    await sleep(1500);
    out.readAfter = await read();
    return out;
  };

  for (let i = 0; i < TRIES; i++) {
    for (const damage of DAMAGE) {
      for (const action of ACTIONS) {
        const row = { damage: damage || 'none', action, i };
        try {
          await lab.stop(); await lab.gone();
          await lab.putBack(app, 'tables');
          let page = await lab.start(app);
          await sleep(4000); // boot's own writers
          await page.evaluate(() => { window.__qaSamePage = true; });
          const pid = await lab.alive();
          const kids = await renderers();
          const t = await lab.now();
          if (damage) await lab.damage[damage](app);
          if (action === 'background and back') {
            await shell('input keyevent KEYCODE_HOME');
            await sleep(10_000);
            await shell(`am start -W -n ${pkg}/${app.activity}`);
            await sleep(3000);
          } else if (action === 'page process killed') {
            await shell(`kill -9 ${kids.join(' ')}`);
            // The driver keeps the dead page of this app process, so the new one is judged from the log only.
            await sleep(15_000);
            page = null;
            row.newPageProcess = (await renderers()).some((p) => !kids.includes(p));
          } else if (action === 'reload') {
            await page.reload();
            await ctx.waitLocalReady(page);
            await sleep(3000);
          }
          const between = await lab.logs(t); // before our own reads and saves
          row.byItself = between.lossLine;
          if (page) {
            Object.assign(row, await use(page));
            row.samePage = await page.evaluate(() => window.__qaSamePage === true);
          }
          row.sameProcess = (await lab.alive()) === pid;
          const l = await lab.logs(t);
          row.lossLine = l.lossLine;
          row.chromium = l.chromium.slice(0, 6);
          row.events = l.opens.map((o) => [o.at, o.n, o.db, o.ev, o.old ?? o.to ?? o.error, o.dataLoss]);
          if (l.lossLine && i === 0) await ctx.shot(`db-loss-live-${DAMAGE.indexOf(damage)}-${ACTIONS.indexOf(action)}`).catch(() => {});
          // Then a normal next start.
          await lab.stop(); await lab.gone();
          const t2 = await lab.now();
          page = await lab.start(app);
          await sleep(3000);
          const st = await lab.state(app, page).catch((e) => ({ error: String(e?.message || e).split('\n')[0] }));
          row.nextStart = { lossLine: (await lab.logs(t2)).lossLine, seed: Object.keys(st.seed || {}).length, ours: st.ns, firstRun: st.firstRun, error: st.error };
        } catch (e) {
          row.failed = String(e?.stack || e).slice(0, 500);
          r.errors.push(row);
          await lab.stop(); await lab.gone();
        }
        r.tries.push(row);
        lab.record({ live: row });
        log('LIVE', JSON.stringify(row));
      }
    }
  }
}
