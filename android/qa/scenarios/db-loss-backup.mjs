// med-4kmt.1 point 7, throwaway: which copy does Android bring back after a loss? The emulator's local
// backup transport, not Google's cloud. bmgr steps as local-backup.mjs. Findings, never failures.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const ROUNDS = 3; // per order, fixed in advance

export default async function dbLossBackup(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossBackup = { rounds: [], errors: [] });
  let lab = await makeLab(ctx);
  const { app } = lab.subjects;
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  await shell('bmgr enable true');
  await shell('bmgr transport com.android.localtransport/.LocalTransport');
  await shell("settings put secure backup_local_transport_parameters 'is_encrypted=true'");

  const backup = async () => (await shell(`bmgr backupnow ${pkg}`)).split('\n').filter((l) => /Package|finished/i.test(l)).join(' | ');
  /** The app out of the way but not in Android's "stopped" state, which backup refuses. */
  const leave = async () => {
    await shell('input keyevent KEYCODE_HOME'); await sleep(1500);
    for (let i = 0; i < 20 && (await lab.alive()); i++) { await shell(`am kill ${pkg}`); await sleep(500); }
    if (await lab.alive()) throw new Error('still running');
  };
  const open = async () => {
    const t = await lab.now();
    const page = await lab.start(app);
    await sleep(3000);
    const st = await lab.state(app, page);
    const l = await lab.logs(t);
    return { content: st.content, records: Object.keys(st.seed).length, saves: st.ns, firstRun: st.firstRun, chromium: l.chromium, upgrades: l.opens.filter((o) => o.ev === 'upgrade').map((o) => [o.db, o.dataLoss]) };
  };
  const logPath = async () => `${app.dir}/${lab.newest(await lab.files(app), /\.log$/)}`;
  const flip = async () => { const p = await logPath(); await lab.flip(p, Math.floor(Number(await shell(`stat -c %s ${p}`)) / 2)); };
  const cut = async () => {
    const { log: l } = await lab.inspect(app);
    await shell(`truncate -s ${l.last.off + 7 + Math.floor(l.last.len / 2)} ${app.dir}/${l.name}`);
  };
  const orders = {
    'loss, app started once, backup': async (one) => { await flip(); one.afterLoss = await open(); await leave(); one.second = await backup(); },
    'loss, backup before any start': async (one) => { await flip(); one.second = await backup(); },
    'half record at the end, backup before any start': async (one) => { await cut(); one.second = await backup(); },
    // The window: a doomed database that looks healthy for one whole start.
    'half record, one start that looks fine, backup': async (one) => { await cut(); one.afterLoss = await open(); await leave(); one.diskAtBackup = await lab.inspect(app); one.second = await backup(); },
    'app force-stopped, so the second backup is refused': async (one) => { await flip(); one.afterLoss = await open(); await lab.stop(); await lab.gone(); one.second = await backup(); },
    'no loss (control)': async (one) => { one.second = await backup(); },
  };
  for (let i = 0; i < ROUNDS; i++) {
    for (const [name, middle] of Object.entries(orders)) {
      const one = { name, i };
      try {
        await shell(`pm clear ${pkg}`);
        lab = await makeLab(ctx); // the grants again
        await lab.seedApp();
        one.good = await open();
        await leave();
        one.first = await backup();
        await middle(one);
        await shell(`pm clear ${pkg}`);
        lab = await makeLab(ctx);
        one.restore = (await shell(`bmgr restore 1 ${pkg}`)).split('\n').slice(-3).join(' | ');
        await shell(`settings put secure backup_local_transport_parameters 'is_encrypted=true'`);
        one.disk = await lab.inspect(app).catch((e) => String(e).slice(0, 100));
        // A wiped app has forgotten its mode; the debug extra enters it again, as a reinstall's first tap would.
        await sleep(1200);
        const t = await lab.now();
        await shell(`am start -W -n ${pkg}/${app.activity} --ez wgLocalMode true`);
        const page = await ctx.attachPage();
        await ctx.waitLocalReady(page);
        await sleep(3000);
        const st = await lab.state(app, page);
        const l = await lab.logs(t);
        one.restored = { content: st.content, records: Object.keys(st.seed).length, firstRun: st.firstRun, chromium: l.chromium, upgrades: l.opens.filter((o) => o.ev === 'upgrade').map((o) => [o.db, o.dataLoss]) };
        if (i === 0) await ctx.stableShot(name.replace(/[^a-z]+/g, '-'));
        await lab.stop(); await lab.gone();
        one.startAfter = await open();
        await lab.stop(); await lab.gone();
        one.startAfter2 = await open();
      } catch (e) { one.error = String(e?.stack || e).slice(0, 500); }
      await lab.stop(); await lab.gone();
      r.rounds.push(one); lab.record({ kind: 'backup', ...one });
      log('backup', JSON.stringify(one));
    }
  }
}
