// med-4kmt.13, limit C6 (Zulip 110087), throwaway, on the build with the cut. Android 15's backup reads LOCK inside the
// app's own process, and closing it there would drop the engine's lock, so the cut could take it beside a live engine.
//   look   the app is open, a backup runs, another process asks for the lock every 25 ms: does it suddenly get it?
//   tries  the app saves, a backup runs, forced stop and reopen at once, some saves, another stop, a start: every save there?
// Tries fixed here. The backup goes to the emulator's local transport.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const LOOKS = 10;
const TRIES = 50;

export default (ctx) => run(ctx);
/** `looksOnly`: the direct look alone, on the caller's lab, whose store "whole" is already kept. */
export async function run(ctx, looksOnly = null) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = looksOnly || await makeLab(ctx);
  const { app } = lab.subjects;
  const sum = { looks: 0, released: 0, tries: 0, backupRunningAtStart: 0, lockFreeAtStop: 0, oldAliveAtCut: 0, inUse: 0, cut: 0, clean: 0, lost: 0, savesMissing: 0, errors: 0 };
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const catching = async (what, i, fn) => {
    for (let go = 0; go < 2; go++) {
      try { await fn(); return; } catch (e) {
        const again = go === 0 && /no page/.test(e?.message); if (!again) sum.errors++;
        log(again ? 'TRY AGAIN' : 'TRY ERROR', what, i, e?.stack || e);
        for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
        if (!again) return;
      }
    }
  };
  log('PART', 'inbackup', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  await shell('bmgr enable true');
  await shell('bmgr transport com.android.localtransport/.LocalTransport');
  await shell("settings put secure backup_local_transport_parameters 'is_encrypted=true'");
  let base = [];
  if (!looksOnly) {
    if (!(await lab.hasCut())) throw new Error('this build has no cut');
    // A store big enough that reading it takes a moment, still under the backup's 25 MB.
    await lab.seedApp();
    await lab.fullStart(app, { act: (p) => lab.fillApp(p, 250) });
    await lab.keepAll(app, 'whole');
    base = (await lab.fullStart(app)).ids;
  }

  const watch = (ms) => shell(`setsid am broadcast --include-stopped-packages -n ${pkg}/com.example.medtracker.DblLock --ei watch ${ms} < /dev/null > /dev/null 2>&1 & sleep 0.3`);
  const backup = `setsid sh -c 'bmgr backupnow ${pkg} > /data/local/tmp/dbl-bmgr 2>&1; echo $EPOCHREALTIME > /data/local/tmp/dbl-bmgr-end' < /dev/null > /dev/null 2>&1 &`;
  const said = async (t) => (await shell(`logcat -d -v epoch -T ${t} -s dbl; true`)).split('\n').filter((l) => /watch /.test(l)).map((l) => ({ at: Number(l.trim().split(/\s+/)[0]), is: /watch (.*?) pid/.exec(l)[1] }));
  const trace = async (t) => (await shell(`logcat -d -b all -v epoch -T ${t} | grep -iE "Start proc [0-9]+:${pkg}|Killing [0-9]+:${pkg}|Force stopping ${pkg}|PFTBT|FullBackup|BackupManagerService|agent proc|full_backup|bindBackupAgent" | cut -c1-200 | tail -40; true`)).split('\n').map((x) => x.trim());

  const spans = []; // how long after the command the lock goes, and the backup ends
  for (let i = 0; i < LOOKS; i++) await catching('look', i, async () => {
    await lab.place(app, 'whole');
    await lab.start(app); await sleep(1500);
    // Half of them with the app in the background, as a phone's own nightly backup finds it.
    if (i % 2) { await shell('input keyevent KEYCODE_HOME'); await sleep(1500); }
    const pid = await lab.alive(); const t = await lab.now();
    await watch(40_000); await sleep(1500);
    const from = Number(await shell(`echo $EPOCHREALTIME; rm -f /data/local/tmp/dbl-bmgr-end; ${backup} sleep 0.01`));
    let end = 0; for (let j = 0; j < 100 && !end; j++) { await sleep(300); end = Number(await shell('cat /data/local/tmp/dbl-bmgr-end 2>/dev/null; true')); }
    await sleep(500);
    const w = await said(t); const free = w.find((x) => x.is === 'free' && x.at > from);
    const after = await lab.alive();
    sum.looks++; if (free) sum.released++;
    // The lock may only have gone with the process: when did the backup open LOCK, when was the process told to die?
    const text = (await shell(`logcat -d -b all -v epoch -T ${t} | grep -E "file_backup_helper.*indexeddb.leveldb/LOCK$|Sending signal. PID: ${pid} |Killing ${pid}:|watch free"; true`)).split('\n');
    const when = (re) => Number(text.find((x) => re.test(x))?.trim().split(/\s+/)[0]) || null;
    const [read, die, got] = [when(/leveldb\/LOCK$/), when(/Sending signal|Killing/), when(/watch free/)];
    const ms = (a, b) => (a && b ? Math.round((a - b) * 1000) : null);
    if (got && (!die || got < die)) sum.releasedWhileAlive = (sum.releasedWhileAlive || 0) + 1;
    const row = { i, freeAfterLockReadMs: ms(got, read), diedAfterFreeMs: ms(die, got), background: Boolean(i % 2), firstAnswer: w[0]?.is, freeAfterMs: free ? Math.round((free.at - from) * 1000) : null, backupMs: end ? Math.round((end - from) * 1000) : null, samePid: pid === after, pid, after, backupSaid: (await shell('tail -3 /data/local/tmp/dbl-bmgr; true')).replace(/\n/g, ' | ') };
    // Free while the app's own process still ran, or only because Android ended it?
    row.trace = (await trace(t)).slice(-12);
    if (row.backupMs) spans.push(row.backupMs);
    log('LOOK', JSON.stringify(row));
    await halt();
  });
  if (looksOnly) { log('LOOK TOTAL', JSON.stringify(sum)); return; }
  const longest = Math.max(1500, ...spans);

  let n = 2_000_000; let bad = null;
  for (let i = 0; i < TRIES && !bad; i++) await catching('try', i, async () => {
    await lab.place(app, 'whole'); await lab.clearLines();
    const page = await lab.start(app); await sleep(1500);
    const t = await lab.now();
    const first = (n += 100_000); await lab.stream(app, page, first); await sleep(700);
    await watch(40_000); await sleep(1200); await lab.clearLines(); // the helper's own start has spoken too
    const wait = (Math.random() * longest) / 1000;
    // All on the device: the stop falls somewhere into the backup, the new start is sent at once.
    const out = await shell(`rm -f /data/local/tmp/dbl-bmgr-end; old=$(pidof ${pkg}); echo BACKUP $EPOCHREALTIME; ${backup} sleep ${wait.toFixed(3)}; (while read -r s < /proc/$old/stat; do case "$s" in *") Z "*|*") X "*) break;; esac; done 2>/dev/null; echo ENDED $EPOCHREALTIME) & w=$!; echo STOP $EPOCHREALTIME; cmd activity force-stop ${pkg}; am start -n ${pkg}/${app.activity} > /dev/null; echo SENT $EPOCHREALTIME; wait $w; echo OLD $old`);
    const num = (k) => Number(new RegExp(`${k} ([\\d.]+)`).exec(out)?.[1]);
    const lines = await lab.linesSoon(20_000);
    let p; for (let j = 0; j < 3 && !p; j++) p = await ctx.attachPage();
    if (!p) throw new Error('no page');
    await ctx.waitLocalReady(p); await sleep(1500);
    const before = (await lab.logs(t)).saved.filter((x) => x >= first && x < first + 50_000);
    await lab.stream(app, p, first + 50_000); await sleep(1500);
    await halt();
    const saved = (await lab.logs(t)).saved.filter((x) => x >= first);
    const bend = Number(await shell('cat /data/local/tmp/dbl-bmgr-end 2>/dev/null; true')) || null;
    await lab.clearLines();
    const f = await lab.fullStart(app); const g = f.loss ? f : await lab.fullStart(app);
    const w = (await said(t)).filter((x) => x.at < num('STOP'));
    const l = lines[0]; const cutFrom = l ? l.at - l.ms / 1000 : null;
    const missing = saved.filter((x) => !f.ns.includes(x) || !g.ns.includes(x));
    const row = {
      i, wait, backupRunningAtStart: !bend || bend > num('SENT'), lockAtStop: w.at(-1)?.is, oldEndedAfterStopMs: Math.round((num('ENDED') - num('STOP')) * 1000),
      oldAliveAtCut: cutFrom ? num('ENDED') > cutFrom : null, line: l?.line, manifestLine: l?.manifest?.line,
      savedBefore: before.length, savedAfter: saved.length - before.length, loss: f.loss || g.loss, missing: missing.length, missingIds: missing.slice(0, 20),
      recordsMissing: base.filter((x) => !g.ids.includes(x)).length, trace: (await trace(t)).slice(-14),
    };
    if (!l) throw new Error(`the cut wrote no line: ${JSON.stringify(row)}`);
    sum.tries++;
    if (row.backupRunningAtStart) sum.backupRunningAtStart++; if (row.lockAtStop === 'free') sum.lockFreeAtStop++; if (row.oldAliveAtCut) sum.oldAliveAtCut++;
    if (l.kind === 'in-use') sum.inUse++; else if (l.kind === 'cut' || l.manifest?.kind === 'cut') sum.cut++; else if (l.kind === 'clean') sum.clean++;
    if (row.loss) sum.lost++; if (missing.length || row.recordsMissing) sum.savesMissing++;
    lab.record(row); log('INBACKUP', JSON.stringify(row));
    if (row.loss || missing.length || row.recordsMissing) { bad = row; await lab.keep(app, 'bad'); lab.pull(app, 'bad', `inbackup-${i}`); }
  });
  log('INBACKUP TOTAL', JSON.stringify({ ...sum, longestBackupMs: longest }));
  if (bad) throw new Error(`A SAVE OR THE DATABASE IS GONE: try ${bad.i}, line ${bad.line}`);
  if (sum.errors) throw new Error(`NOT COMPLETE: ${sum.errors} tries not counted`);
}
