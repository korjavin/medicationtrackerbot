// med-4kmt.13, acceptance 5, throwaway: the time the check adds, in the debug build and in the release build (not
// debuggable, no test hooks, signed with the same test key so that it replaces the debug one and keeps the data).
//   debug              what every other row uses; Android runs a debuggable app's code slowly
//   release installed  as adb installs it: nothing compiled ahead
//   release compiled   after Android's own full compile, the best case
// The app is started as a person starts it. `ms` are the cut's own words. Every arm gets the same folders.
//   healthy 4 MB  the limit's row, ordinary and slowed storage, file cache dropped
//   what for      a small log = the fixed part; 4 MB still in memory = fixed part + computing; dropped = + reading
//   first start   the first start after an install, 4 MB
import { execFileSync } from 'node:child_process';
import { makeLab } from '../db-loss-lib.mjs';
import { growLog, parseLog, repairSize } from '../leveldb-log.mjs';
export const retry = false;
const REAL = 3_997_132; // the largest log the app itself produced (run 51481883095)
const MB = 1 << 20;
const PLAN = { healthy: 50, cut: 20, parts: 20, first: 10 };
const APK = { debug: 'android/app/build/outputs/apk/debug/app-debug.apk', release: 'android/app/build/outputs/apk/release/app-release.apk' };
const BUILDS = ['debug', 'release installed', 'release compiled'];
const at = (x, q) => [...x].sort((a, b) => a - b)[Math.max(0, Math.ceil(x.length * q) - 1)];

export default (ctx) => run(ctx, PLAN);
export async function run(ctx, TRIES) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const root = `/data/data/${pkg}`;
  let errors = 0; const rows = {};
  const halt = async () => { await lab.stop(); await lab.gone(); };
  log('PART', 'rtime', await shell('dumpsys webviewupdate | grep -i "current webview package"'));

  // Stores from a saved folder of the app, not through its page: the stock WebView of Android 12 is too old for that.
  await lab.wake(20_000).catch((e) => log('first wake', e.message)); await halt(); // makes shared_prefs
  await lab.load(app, new URL('../fixtures/db-loss-app/real-124-29', import.meta.url).pathname);
  const name = lab.newest(await lab.files(app), /\.log$/); const saved = lab.readFile(app, name);
  const clean = saved.subarray(0, repairSize(saved) ?? saved.length);
  if (repairSize(clean) !== null) throw new Error('the healthy store is not healthy');
  await lab.putFile(app, name, clean); await lab.keepAll(app, 'whole');
  const half = clean.subarray(parseLog(clean).last.off).subarray(0, 27);
  const big = growLog(clean, REAL);
  await lab.putFile(app, name, big); await lab.keep(app, 'big');
  await lab.putFile(app, name, Buffer.concat([big, half])); await lab.keep(app, 'big_half');
  log('SIZES', JSON.stringify({ small: clean.length, big: big.length, manifest: lab.readFile(app, lab.readFile(app, 'CURRENT').toString().trim()).length }));
  if (!(await lab.hasCut())) throw new Error('this build has no cut');

  // run-as refuses a release build, so everything from here on is root's copy that keeps owner and label.
  const place = async (slot) => {
    await halt();
    await shell(`rm -rf ${app.dir} ${root}/shared_prefs; cp -r --preserve=a ${root}/dbl/app-${slot} ${app.dir}; cp -r --preserve=a ${root}/dbl/prefs-whole ${root}/shared_prefs; rm -f ${root}/shared_prefs/diag.xml; sync`);
  };
  let now = '';
  const use = async (build, warm = true) => {
    if (now === build) return;
    await halt();
    const apk = APK[build.split(' ')[0]];
    execFileSync('adb', ['install', '-r', '-d', apk]);
    if (build === 'release compiled') await shell(`cmd package compile -m speed -f ${pkg}`);
    now = build;
    const flags = await shell(`dumpsys package ${pkg} | grep -E "pkgFlags|status="; true`);
    if (/DEBUGGABLE/.test(flags) !== (build === 'debug')) throw new Error(`not the build it should be: ${flags}`);
    log('BUILD', build, flags.replace(/\s+/g, ' ').slice(0, 400));
    await sleep(3000);
    // The start right after an install is a row of its own, so one goes uncounted here.
    if (warm) { await place('big'); await shell(`am start -W -n ${pkg}/${app.activity}`); await sleep(5000); await halt(); }
  };
  const dev = parseInt((await shell('stat -c %D /data')).trim(), 16);
  const throttle = (bps) => shell(`echo "${dev >> 8}:${dev & 255} ${bps}" > /dev/blkio/blkio.throttle.read_bps_device 2>&1; true`);
  const drop = () => shell('sync; echo 3 > /proc/sys/vm/drop_caches; sleep 1');
  const speed = async () => {
    const f = '/data/local/tmp/dbl-speed'; await shell(`[ -f ${f} ] || dd if=/dev/urandom of=${f} bs=1048576 count=32 2>/dev/null`); await drop();
    const [a, b] = (await shell(`echo $EPOCHREALTIME; dd if=${f} of=/dev/null bs=32768 2>/dev/null; echo $EPOCHREALTIME`)).split(/\s+/).map(Number);
    return Math.round(32 / (b - a));
  };

  const once = async (row, build, slot, { cached = false } = {}) => {
    const key = `${row} | ${build}`;
    const go = async () => {
      await place(slot); await drop();
      if (cached) await shell(`cat ${app.dir}/* > /dev/null`);
      const load = Number((await shell('cat /proc/loadavg')).split(' ')[0]);
      const start = Number(/TotalTime: (\d+)/.exec(await shell(`am start -W -n ${pkg}/${app.activity}`))?.[1]);
      const l = await lab.linesSoon();
      // What else ran, when the check was slow: read before the stop.
      const busy = (l.at(-1)?.allMs ?? 0) > 400 ? await shell('dumpsys cpuinfo | head -8 | cut -c1-100') : '';
      await halt();
      const want = slot === 'big_half' ? 'cut' : 'clean';
      if (!lab.both(l) || l[0].kind !== want || l[0].manifest?.kind !== 'clean') throw new Error(`not the expected lines: ${JSON.stringify(l)}`);
      const o = (rows[key] ||= { all: [], log: [], manifest: [], start: [], load: [] });
      o.all.push(l[0].allMs); o.log.push(l[0].ms); o.manifest.push(l[0].manifest.ms); o.start.push(start); o.load.push(load);
      log('RTIME TRY', key, JSON.stringify({ all: l[0].allMs, log: l[0].ms, manifest: l[0].manifest.ms, start, load }), busy);
    };
    try { await go(); } catch (e) { errors++; log('TRY ERROR', key, e?.stack || e); await sleep(3000); await halt(); }
  };

  // Blocks of ten per build, the builds in turns: an install per try would measure the install.
  const turns = async (n, fn) => { for (let from = 0; from < n; from += 10) for (const b of BUILDS) { await use(b); for (let i = from; i < Math.min(n, from + 10); i++) await fn(b, i); } };
  const total = (key) => {
    const o = rows[key];
    log('RTIME', key, JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { n: v.length, median: at(v, 0.5), p95: at(v, 0.95), max: Math.max(...v), ...(k === 'all' ? { over500: v.filter((x) => x > 500).length, over1000: v.filter((x) => x > 1000).length } : {}) }]))));
  };
  const show = (part) => Object.keys(rows).filter((k) => k.startsWith(part)).forEach(total);

  let notSlowed = '';
  for (const storage of ['ordinary', 'slowed']) {
    const said = storage === 'slowed' ? await throttle(20 * MB) : ''; const mbs = await speed();
    log('STORAGE', storage, `${mbs} MB/s`, said);
    if (storage === 'slowed' && mbs > 40) { notSlowed = `storage could not be slowed: ${mbs} MB/s ${said}`; break; }
    await turns(TRIES.healthy, (b) => once(`healthy 4 MB, ${storage}`, b, 'big')); show(`healthy 4 MB, ${storage}`);
    await turns(TRIES.cut, (b) => once(`cut 4 MB, ${storage}`, b, 'big_half')); show(`cut 4 MB, ${storage}`);
  }
  await throttle(0);
  await turns(TRIES.parts, async (b) => {
    await once('what for: small log, in memory', b, 'whole', { cached: true });
    await once('what for: 4 MB, in memory', b, 'big', { cached: true });
  });
  show('what for');
  for (let i = 0; i < TRIES.first; i++) for (const b of ['debug', 'release installed']) { now = ''; await use(b, false); await once('first start after install', b, 'big'); }
  show('first start');
  const anr = (await shell(`logcat -d -b all | grep -E "ANR in ${pkg}|am_anr.*${pkg}"; true`)).trim();
  log('NOT RESPONDING', anr || 'never');
  await use('debug'); // run.sh reads diag.xml with run-as
  if (errors || notSlowed || anr) throw new Error(`NOT COMPLETE: ${errors} failed tries; ${notSlowed}; ${anr}`);
}
