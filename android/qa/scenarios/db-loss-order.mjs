// med-4kmt.13, throwaway, for Archie's rule K1 (Zulip 108486): is there a start in which a WebView exists or the
// database folder is open before App.onCreate has finished? Findings, never failures. Tries fixed here.
//   providers  what starts before App.onCreate, read from the installed app
//   overlap    a stop and an immediate new start: is the old process still alive when the new one begins?
//   backup     the app is opened while Android backs it up: which Application class is behind the WebView?
import { makeLab } from '../db-loss-lib.mjs';
import { run as looks } from './db-loss-inbackup.mjs';
export const retry = false;
const OVERLAP = 25; // per way to stop
const BACKUP = 30;

export default async function dbLossOrder(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const guard = async (name, fn) => {
    try { await fn(); } catch (e) {
      log('CASE ERROR', name, e?.stack || e);
      for (let i = 0; ; i++) { try { await halt(); break; } catch (x) { if (i > 20) throw x; await sleep(5000); } }
    }
  };
  log('PART', 'order', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  await ctx.step('store', async () => { await lab.seedApp(); await lab.keep(app, 'whole'); });

  await guard('providers', async () => {
    const out = await shell(`dumpsys package ${pkg}`);
    const from = out.indexOf('Registered ContentProviders:');
    log('PROVIDERS', JSON.stringify(out.slice(from, from + 1500).split('\n').map((x) => x.trim()).filter((x) => x.includes(pkg) || /Provider/.test(x)).slice(0, 20)));
    log('COMPONENTS', JSON.stringify([...new Set(out.match(new RegExp(`${pkg}/[\\w.$]+`, 'g')) || [])]));
  });

  const start = `am start -n ${pkg}/${app.activity} > /dev/null`;
  // Every way ends the process while it is saving, and the next start is sent at once, all on the device.
  const ways = {
    'force-stop': `cmd activity force-stop ${pkg}`,
    'kill -9': 'kill -9 $old',
    // No `am crash`: the crashed process lives on behind Android's dialog, and the wait for its end never came back.
  };
  for (const [way, stop] of Object.entries(ways)) for (let i = 0; i < OVERLAP; i++) await guard(`overlap ${way} ${i}`, async () => {
    await halt(); await lab.putBack(app, 'whole');
    const page = await lab.start(app, '--ez dblNoWrite true');
    await lab.stream(app, page, 1_000_000 + i * 10_000);
    await sleep(1000 + Math.random() * 1000);
    const t = await lab.now();
    // The process counts as ended once it is a zombie or gone: a zombie has no open files and runs no code.
    const out = await shell(`old=$(pidof ${pkg}); (while read -r s < /proc/$old/stat; do case "$s" in *") Z "*|*") X "*) break;; esac; done 2>/dev/null; echo ENDED $EPOCHREALTIME) & w=$!; echo STOP $EPOCHREALTIME; ${stop}; ${start}; echo SENT $EPOCHREALTIME; wait $w; echo OLD $old`);
    const num = (k) => Number(new RegExp(`${k} ([\\d.]+)`).exec(out)?.[1]);
    await sleep(3000);
    const lines = (await shell(`logcat -d -v epoch -T ${t} | grep -E "Start proc [0-9]+:${pkg}/|webview in"`)).split('\n');
    const at = (re) => Number(lines.find((l) => re.test(l))?.trim().split(/\s+/)[0]) || null;
    const born = at(new RegExp(`Start proc \\d+:${pkg}/`));
    log('OVERLAP', JSON.stringify({ way, i, endedAfterStopMs: Math.round((num('ENDED') - num('STOP')) * 1000), newBornAfterOldEndedMs: born && Math.round((born - num('ENDED')) * 1000), webviewAfterOldEndedMs: at(/webview in/) && Math.round((at(/webview in/) - num('ENDED')) * 1000), alive: Boolean(await lab.alive()) }));
  });

  // A store big enough that the backup takes a moment.
  await guard('backup setup', async () => {
    await halt(); await lab.putBack(app, 'whole');
    const page = await lab.start(app, '--ez dblNoWrite true');
    await lab.fillApp(page, 160); await sleep(3000); await halt(); await lab.keepAll(app, 'whole');
    await shell('bmgr enable true');
    await shell('bmgr transport com.android.localtransport/.LocalTransport');
    await shell("settings put secure backup_local_transport_parameters 'is_encrypted=true'");
  });
  // The direct look for limit C6: does a backup, reading LOCK inside the app's process, free the engine's lock?
  await guard('looks', () => looks(ctx, lab));
  await halt();
  for (let i = 0; i < BACKUP; i++) await guard(`backup ${i}`, async () => {
    // In the background as a person leaves it, then ended by the system: never a force-stop, that blocks backups.
    await halt(); // the last try's app; the start below takes the package out of the stopped state again
    await lab.start(app, '--ez dblNoWrite true'); await sleep(1500);
    await shell('input keyevent KEYCODE_HOME'); await sleep(1500);
    for (let j = 0; j < 20 && (await lab.alive()); j++) { await shell(`am kill ${pkg}`); await sleep(500); }
    await lab.clearLines();
    const t = await lab.now();
    const wait = (i * 100) / 1000; // 0 to 2.9 s after the backup was asked for
    const out = await shell(`(bmgr backupnow ${pkg} > /data/local/tmp/dbl-bmgr 2>&1) & b=$!; sleep ${wait}; ${start}; wait $b; tail -3 /data/local/tmp/dbl-bmgr`);
    await sleep(5000);
    const lines = (await shell(`logcat -d -v epoch -T ${t} | grep -E "Start proc [0-9]+:${pkg}/|webview in|FATAL|Killing [0-9]+:${pkg}|ClassCast|bound to restricted|restricted mode"; true`)).split('\n').map((x) => x.trim().slice(0, 230)).filter(Boolean);
    log('BACKUP', JSON.stringify({ i, wait, alive: Boolean(await lab.alive()), cut: (await lab.cutLines()).flatMap((x) => [x.line, x.manifest?.line]), said: out.split('\n').slice(-3).join(' | ').slice(0, 200), classes: lines.filter((l) => /webview in/.test(l)).map((l) => l.split('webview in ')[1]), lines }));
  });
}
