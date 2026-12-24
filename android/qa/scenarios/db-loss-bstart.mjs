// med-4kmt.13, throwaway, on the build with the cut: the app opened as Android's backup starts. That process never runs
// App.onCreate, so the cut hangs on its second call, right before the WebView. Half an entry stands in the log.
// A try counts only when its first WebView ran in Android's plain Application class. Then the cut must have run in THAT
// process: its line says "cut", or (a line can die with the process) the file is whole although no other process followed.
// After that two full starts: the database lives and every record is there.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const TRIES = 60;
const ENOUGH = 20;
const MAX_MS = 150 * 60_000;

export default async function dbLossBstart(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const sum = { tries: 0, withoutApp: 0, lineSaysCut: 0, onlyTheFileSaysCut: 0, HOLE: 0, unclear: 0, lost: 0, recordsMissing: 0, errors: 0 };
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const disk = async () => { const { log: l } = await lab.inspect(app); return !l ? 'none' : l.bad ? 'damaged' : l.tail === 'unfinished' ? 'half' : 'whole'; };
  log('PART', 'bstart', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  await shell('bmgr enable true');
  await shell('bmgr transport com.android.localtransport/.LocalTransport');
  await shell("settings put secure backup_local_transport_parameters 'is_encrypted=true'");
  if (!(await lab.hasCut())) throw new Error('this build has no cut');
  // Big, so that the backup's process lives long enough to be met; still under the backup's 25 MB.
  await lab.seedApp();
  await lab.fullStart(app, { act: (p) => lab.fillApp(p, 250) });
  await lab.keepAll(app, 'whole');
  const base = (await lab.fullStart(app)).ids;
  await lab.place(app, 'whole'); await lab.damage['last log record cut in half'](app); await lab.keep(app, 'hand');

  let bad = null;
  for (let i = 0; i < TRIES && sum.withoutApp < ENOUGH && !bad && Date.now() - t0 < MAX_MS; i++) {
    try {
      await lab.place(app, 'whole');
      // Opened and left as a person does, then ended by the system: after a force-stop there is no backup.
      await lab.start(app); await sleep(1500);
      await shell('input keyevent KEYCODE_HOME'); await sleep(1500);
      for (let j = 0; j < 20 && (await lab.alive()); j++) { await shell(`am kill ${pkg}`); await sleep(500); }
      if (await lab.alive()) throw new Error('the app did not end');
      await lab.putBack(app, 'hand'); await lab.clearLines();
      if ((await disk()) !== 'half') throw new Error('no half entry to begin with');
      const t = await lab.now();
      const wait = (i % 6) * 0.04;
      // The app is opened as soon as the backup's process is there.
      await shell(`setsid bmgr backupnow ${pkg} < /dev/null > /data/local/tmp/dbl-bmgr 2>&1 & for k in $(seq 1 400); do [ -n "$(pidof ${pkg})" ] && break; sleep 0.01; done; sleep ${wait}; cmd activity start-activity -n ${pkg}/${app.activity} > /dev/null`);
      await sleep(7000);
      const text = (await shell(`logcat -d -v epoch -T ${t} | grep -E "Start proc [0-9]+:${pkg}/|webview in|Sending signal. PID|Killing [0-9]+:${pkg}|pid [0-9]+\\) has died"; true`)).split('\n').map((x) => x.trim().slice(0, 200)).filter(Boolean);
      const views = text.map((x) => /^([\d.]+)\s+(\d+)\s.*webview in (\S+)/.exec(x)).filter(Boolean).map((m) => ({ at: Number(m[1]), pid: m[2], cls: m[3] }));
      const first = views[0]; const other = views.find((v) => v.pid !== first.pid);
      // Another process of ours runs the cut in App.onCreate, long before its WebView: count from its birth.
      const born = text.map((x) => /^([\d.]+)\s.*Start proc (\d+):/.exec(x)).filter((m) => m && first && Number(m[1]) > first.at).map((m) => Number(m[1]))[0] || Infinity;
      const lines = await lab.cutLines(); const now = await disk();
      sum.tries++;
      const row = { i, wait, views, anotherProcess: Boolean(other) || born < Infinity, lines: lines.flatMap((l) => [l.line, l.manifest?.line]), disk: now, text };
      if (first?.cls === 'android.app.Application') {
        sum.withoutApp++;
        const own = lines.find((l) => l.kind === 'cut' && l.at < born);
        row.verdict = own ? 'lineSaysCut' : now !== 'whole' ? 'HOLE' : born === Infinity ? 'onlyTheFileSaysCut' : 'unclear';
        sum[row.verdict]++;
        // Written before the WebView, by the two clocks of the same device.
        if (own) row.cutBeforeWebViewMs = Math.round((first.at - own.at) * 1000);
        await halt();
        const f = await lab.fullStart(app); const g = f.loss ? f : await lab.fullStart(app);
        row.lost = f.loss || g.loss; row.missing = base.filter((x) => !g.ids.includes(x)).length;
        if (row.lost) sum.lost++; if (row.missing) sum.recordsMissing++;
        if (row.verdict === 'HOLE' || row.lost || row.missing) bad = row;
      }
      lab.record(row); log('BSTART', JSON.stringify(row));
    } catch (e) {
      sum.errors++; log('TRY ERROR', i, e?.stack || e);
      if (sum.errors > 15) break;
    }
    for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
  }
  log('BSTART TOTAL', JSON.stringify(sum));
  if (bad) throw new Error(`THE CUT DID NOT RUN, OR SOMETHING IS GONE: ${JSON.stringify(bad)}`);
  if (sum.withoutApp < 10) throw new Error(`NOT COMPLETE: only ${sum.withoutApp} starts without App.onCreate in ${sum.tries} tries`);
}
