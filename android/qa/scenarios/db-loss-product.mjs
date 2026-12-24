// med-4kmt.13 on a build with the cut (LogCut.kt), throwaway: acceptance 2, 5, 8 and 11. Tries fixed here.
// The cut has run when its own line says so (K6). Most rows need no WebView at all: a broadcast to the alarm
// receiver starts the process, App.onCreate cuts, and the folder is read before any engine could touch it.
//   untouched  2: a clean log and the other kinds that must be left alone: no byte, size or time differs
//   exact      an unfinished end: exactly the unfinished bytes go, every other file as it was
//   forced     11: a throw and an out-of-memory inside the cut: the app opens as without it, one line
//   kills      8: 200 kills around the cut: the old length or the new one, never else
//   time       5: how much later the app starts, small / 4 MB / 32 MB log, ordinary and slowed storage; peak memory
import { readdirSync } from 'node:fs';
import { makeLab } from '../db-loss-lib.mjs';
import { growLog, parseLog, repairSize } from '../leveldb-log.mjs';
export const retry = false;
// This file: 2, 11 and the race. db-loss-pkills: 8. db-loss-ptime: 5, which also runs on the base build (the control).
const PLAN = { untouched: 25, exact: 10, forced: 10, errors: 10, race: 40 };
const FIXTURES = new URL('../fixtures/db-loss-app/', import.meta.url).pathname;
const MB = 1 << 20;
const REAL = 3_997_132; // the largest newest log the app itself produced (db-loss-restore, run 51481883095, WebView 124)
const median = (x) => [...x].sort((a, b) => a - b)[x.length >> 1];

export default (ctx) => run(ctx, PLAN);
export async function run(ctx, TRIES) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossProduct = { rows: {}, errors: 0 });
  log('PART', 'product', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const count = (key, what) => { const s = (r.rows[key] ||= { tries: 0 }); s[what] = (s[what] || 0) + 1; if (what !== 'tries') log('TRY', key, what); };
  const attempt = async (key, i, fn, second = false) => {
    let again = false;
    try { await fn(); count(key, 'tries'); } catch (e) {
      again = !second && /no page/.test(e?.message); // the harness could not attach: once more, both are in the log
      count(key, again ? 'again' : 'errors'); if (!again) r.errors++;
      log(again ? 'TRY AGAIN' : 'TRY ERROR', key, i, e?.stack || e);
      for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
    if (again) await attempt(key, i, fn, true);
  };
  const place = async (slot, how = 'cut', noCurrent = false) => { await lab.place(app, slot, 'whole', noCurrent); await lab.clearLines(); await lab.useCut(how); };
  const topLog = async () => (await lab.files(app)).map((f) => f.name).filter((x) => /^\d+\.log$/.test(x)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).at(-1);
  const others = (x, names) => x.split('\n').filter((l) => !names.some((n) => l.includes(`/${n} `))).join('\n');
  const manifestName = () => lab.readFile(app, 'CURRENT').toString().trim();
  const at = (name) => `${app.dir}/${name}`;
  /** Half of the file's own last record behind it, as a stop in the middle of a write leaves it. */
  const halfBehind = async (name) => { const b = lab.readFile(app, name); const p = parseLog(b); await lab.putFile(app, name, Buffer.concat([b, b.subarray(p.last.off, p.last.off + 7 + Math.floor(p.last.len / 2))])); };

  const reals = readdirSync(FIXTURES);
  await ctx.step('stores', async () => {
    await lab.seedApp();
    await lab.fullStart(app, { act: async (p, t) => { await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1); await sleep(1500); } });
    await lab.keepAll(app, 'whole');
    if (repairSize(lab.readFile(app, await topLog())) !== null) throw new Error('the healthy store is not healthy');
    const name = await topLog(); const clean = lab.readFile(app, name); const half = clean.subarray(parseLog(clean).last.off).subarray(0, 7 + 20);
    const make = async (slot, bytes) => { await lab.putFile(app, name, bytes); await lab.keep(app, slot); };
    await make('half', Buffer.concat([clean, half]));
    await make('too late', Buffer.concat([clean, half, clean.subarray(parseLog(clean).last.off)]));
    await make('zeros', Buffer.concat([clean, Buffer.alloc(500)]));
    await make('empty log', Buffer.alloc(0));
    for (const [slot, size] of [['4 MB', 4 * MB], ['real', REAL || 5 * MB], ['32 MB', 32 * MB]]) { const b = growLog(clean, size); await make(slot, b); await make(`${slot} half`, Buffer.concat([b, half])); }
    await shell(`rm ${app.dir}/${name}`); await lab.keep(app, 'no log');
    for (const d of reals) { await lab.load(app, FIXTURES + d); await lab.keep(app, d); }
    // The MANIFEST and CURRENT. "both": half a record behind the log and behind the MANIFEST.
    const change = async (slot, from, fn) => { await place(from); await fn(manifestName()); await lab.keep(app, slot); };
    for (const from of ['whole', '4 MB', 'real', '32 MB']) await change(`${from} both half`, from === 'whole' ? 'half' : `${from} half`, halfBehind);
    await change('manifest half', 'whole', halfBehind);
    await change('manifest bad', 'whole', async (m) => lab.flip(at(m), parseLog(lab.readFile(app, m)).last.off + 9));
    await change('manifest zeros', 'whole', async (m) => lab.putFile(app, m, Buffer.concat([lab.readFile(app, m), Buffer.alloc(500)])));
    await change('manifest missing', 'whole', (m) => shell(`rm ${at(m)}`));
    // One that CURRENT does not name, with an unfinished end and a higher number: must stay as it is.
    await change('second manifest', 'whole', async (m) => { const b = lab.readFile(app, m); await lab.putFile(app, 'MANIFEST-999999', Buffer.concat([b, b.subarray(0, 9)])); });
    for (const [slot, text] of [['current empty', ''], ['current without line end', manifestName()], ['current with a path', `../${manifestName()}\n`]]) await change(slot, 'whole', () => lab.putFile(app, 'CURRENT', Buffer.from(text)));
    await place('whole'); await shell(`rm ${at('CURRENT')}`); await lab.keep(app, 'current missing');
    // LOCK (K8), each with half a record behind the log: there would be something to cut, and it must stay.
    for (const [slot, cmd] of [['lock missing', `rm ${at('LOCK')}`], ['lock a folder', `rm ${at('LOCK')}; mkdir ${at('LOCK')}`]]) { await place('half'); await lab.as(cmd); await lab.keep(app, slot); }
    await place('whole'); await lab.fullStart(app, { act: (p) => lab.fillApp(p, 160) }); await lab.keep(app, 'tables');
    if (repairSize(lab.readFile(app, await topLog())) !== null) throw new Error('the store with tables is not healthy');
  });
  const has = await lab.hasCut();
  if (TRIES.time > 1 && !REAL) throw new Error('the real size is not set');
  if (!has && !TRIES.time && !TRIES.errors) throw new Error('this build has no cut');

  // 2: left alone, every byte. A copy keeps no times, so the folder is read after it is placed.
  const alone = { // [the log's kind, the MANIFEST's]
    whole: ['clean', 'clean'], tables: ['clean', 'clean'], '4 MB': ['clean', 'clean'], zeros: ['clean', 'clean'], 'empty log': ['clean', 'clean'], 'too late': ['bad', 'clean'], 'no log': ['no-log', 'clean'],
    'manifest bad': ['clean', 'bad'], 'manifest zeros': ['clean', 'clean'], 'manifest missing': ['clean', 'no-file'], 'second manifest': ['clean', 'clean'],
    'current missing': ['clean', 'no-current'], 'current empty': ['clean', 'no-name'], 'current without line end': ['clean', 'no-name'], 'current with a path': ['clean', 'no-name'],
    'lock missing': ['no-lock', undefined], 'lock a folder': ['error', undefined], half: ['error', undefined], // half: LOCK without the right to open it
  };
  for (let i = 0; i < TRIES.untouched; i++) for (const [slot, want] of Object.entries(alone)) await attempt(`untouched | ${slot}`, i, async () => {
    await place(slot, 'cut', slot === 'current missing'); await lab.blob(app);
    if (slot === 'half') await lab.as(`chmod 000 ${at('LOCK')}`);
    const before = await lab.whole(app);
    const lines = await lab.wake(20_000, lab.wakeCommand, want[1] === undefined); const after = await lab.whole(app); await halt();
    // CURRENT and the MANIFEST are in the comparison, by name.
    const seen = (slot === 'current missing' || /\/CURRENT /.test(before)) && (slot === 'manifest missing' || /\/MANIFEST-\d+ /.test(before)) && (slot === 'lock missing' || /\/LOCK /.test(before));
    const ok = before === after && /\.blob\/1\/00\/1 /.test(before) && seen && lines[0].kind === want[0] && lines[0].manifest?.kind === want[1];
    count(`untouched | ${slot}`, ok ? 'ok' : 'WRONG');
    if (!ok || i === 0) log('UNTOUCHED', slot, ok, JSON.stringify(lines), ok ? '' : `${before}\n---\n${after}`);
  });
  for (let i = 0; i < TRIES.exact; i++) await attempt('untouched | no folder', i, async () => {
    await place('whole'); await shell(`rm -rf ${app.dir}`);
    const lines = await lab.wake(); const there = await shell(`ls -d ${app.dir} 2>/dev/null; true`); await halt();
    count('untouched | no folder', lines.length === 1 && lines[0].kind === 'no-folder' && !there ? 'ok' : 'WRONG');
  });
  if (TRIES.untouched) {
    log('UNTOUCHED TOTAL', JSON.stringify(r.rows));
    if (Object.values(r.rows).some((x) => x.WRONG)) throw new Error('ACCEPTANCE 2 FAILED: a healthy folder was changed');
  }

  // [is the log cut, is the MANIFEST]; the script's rule says to which length, and a file it leaves alone keeps its bytes.
  const cuts = { half: [1, 0], '4 MB half': [1, 0], '32 MB half': [1, 0], 'manifest half': [0, 1], 'whole both half': [1, 1], '4 MB both half': [1, 1], ...Object.fromEntries(reals.map((x) => [x, [1, 0]])) };
  for (let i = 0; i < TRIES.exact; i++) for (const [slot, want] of Object.entries(cuts)) await attempt(`exact | ${slot}`, i, async () => {
    await place(slot); const names = [await topLog(), manifestName()]; const old = names.map((x) => lab.readFile(app, x)); const to = old.map(repairSize); const before = await lab.whole(app);
    const lines = await lab.wake(); const now = names.map((x) => lab.readFile(app, x)); const after = await lab.whole(app); await halt();
    const right = [lines[0], lines[0].manifest].every((l, k) => (want[k]
      ? to[k] !== null && l.kind === 'cut' && l.bytes === old[k].length - to[k] && now[k].equals(old[k].subarray(0, to[k]))
      : to[k] === null && l.kind === 'clean' && now[k].equals(old[k])));
    const cut = names.filter((_, k) => want[k]);
    const ok = right && others(before, cut) === others(after, cut);
    count(`exact | ${slot}`, ok ? 'ok' : 'WRONG');
    if (!ok || i === 0) log('EXACT', slot, ok, JSON.stringify(lines), old.map((x) => x.length), to, now.map((x) => x.length));
  });

  // 11: the app must open and show every record; the store is healthy, so this row is about the start alone.
  const base = TRIES.forced && await (async () => { await place('whole', 'throw'); return (await lab.fullStart(app)).ids; })();
  for (let i = 0; i < TRIES.forced; i++) for (const how of ['throw', 'oom', 'cut']) await attempt(`forced | ${how}`, i, async () => {
    await place('whole', how);
    const f = await lab.fullStart(app); const lines = await lab.cutLines();
    // The hook fails at the log; the MANIFEST must be checked all the same.
    const ok = !f.loss && base.every((x) => f.ids.includes(x)) && lab.both(lines) && lines[0].kind === (how === 'cut' ? 'clean' : 'error') && lines[0].manifest.kind === 'clean';
    count(`forced | ${how}`, ok ? 'ok' : 'WRONG');
    if (!ok || i === 0) log('FORCED', how, ok, JSON.stringify(lines));
  });

  // 11 at the MANIFEST and at CURRENT: a folder in the file's place, or no right to read it. What the engine then does
  // is its own affair, so the same runs on the base build, and what the person sees is compared between the two.
  const breaks = {
    'a folder for the MANIFEST': async () => { const m = at(manifestName()); await lab.as(`rm ${m}; mkdir ${m}`); },
    'no right to the MANIFEST': () => lab.as(`chmod 000 ${at(manifestName())}`),
    'a folder for CURRENT': () => lab.as(`rm ${at('CURRENT')}; mkdir ${at('CURRENT')}`),
    'no right to CURRENT': () => lab.as(`chmod 000 ${at('CURRENT')}`),
  };
  for (let i = 0; i < (TRIES.errors || 0); i++) for (const [name, fn] of Object.entries(breaks)) await attempt(`error | ${name}`, i, async () => {
    await place('whole'); await fn();
    const t = await lab.now(); await sleep(1200);
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}`);
    let shown = '';
    for (const end = Date.now() + 45_000; Date.now() < end && !shown; await sleep(700)) shown = /dbl shown (\w+)/.exec(await shell(`logcat -d -v epoch -T ${t} | grep "dbl shown" | tail -1; true`))?.[1] || '';
    await sleep(3000);
    const alive = Boolean(await lab.alive()); const crash = await shell(`logcat -d -b crash -v epoch -T ${t} | grep -c "${pkg}"; true`);
    const l = await lab.logs(t); const lines = await lab.cutLines(); await halt();
    const ok = alive && Number(crash) === 0 && (has ? lab.both(lines) && lines[0].kind === 'clean' && lines[0].manifest.kind === 'error' : !lines.length);
    count(`error | ${name}`, ok ? `started, shown ${shown || 'nothing'}` : 'WRONG');
    log('ERROR ROW', name, i, JSON.stringify({ alive, crash, shown, lines, engine: l.chromium.slice(0, 3).map((x) => x.slice(0, 200)) }));
  });

  // The branch no unit test covers: the file grows between the cut's reading and its cutting. The unfinished piece
  // wants 30,000 bytes more, so every byte written meanwhile stays part of it and the end stays "unfinished".
  if (TRIES.race) await ctx.step('race', async () => {
    await place('whole'); const name = await topLog(); const clean = growLog(lab.readFile(app, name), 32 * MB - 20_000);
    const room = 32768 - (clean.length % 32768); if (room < 8000) throw new Error(`race: only ${room} bytes left in the block`);
    const head = Buffer.alloc(27); head.writeUInt16LE(room - 7, 4); head[6] = 1;
    await lab.putFile(app, name, Buffer.concat([clean, head])); await lab.keep(app, 'race');
    const born = `${lab.wakeCommand} & while ! pidof ${pkg} > /dev/null; do :; done`;
    const ends = [];
    for (let i = 0; i < 6; i++) {
      await place('race');
      const at = Number(/BORN ([\d.]+)/.exec(await shell(`${born}; echo BORN $EPOCHREALTIME; wait`))[1]);
      const l = await lab.linesSoon();
      if (l.length) ends.push(l[0].at - at);
      await halt();
    }
    log('RACE SPAN', JSON.stringify(ends));
    for (let i = 0; i < TRIES.race; i++) await attempt('race', i, async () => {
      await place('race');
      // One byte at a time around the measured end of the cut; never more than the piece has room for.
      const wait = Math.max(0, median(ends) - 0.12 + Math.random() * 0.1);
      await shell(`${born}; sleep ${wait.toFixed(3)}; i=0; while [ $i -lt 7000 ]; do echo -n x; i=$((i+1)); done >> ${app.dir}/${name}; wait`);
      const l = await lab.linesSoon();
      const now = lab.readFile(app, name); await halt();
      const kind = l[0]?.kind || 'no line';
      // "changed" must have left the file alone; after a cut the writer's later bytes stand behind the clean end.
      const ok = clean.equals(now.subarray(0, clean.length)) && (kind !== 'changed' || now.length === clean.length + head.length + 7000);
      const behind = kind === 'cut' ? now.length - clean.length : 0; // what the other writer put behind the cut
      count('race', `${kind}${behind ? ', written behind it' : ''}${ok ? '' : ' WRONG'}`); log('RACE', i, JSON.stringify(l), clean.length, now.length, 'behind the cut', behind);
    });
    log('RACE TOTAL', JSON.stringify(r.rows.race));
  });

  // 8: where the cut falls after the process is born, measured first; the kills are drawn from that span.
  if (TRIES.kills) await ctx.step('kills', async () => {
    await place('4 MB both half');
    const names = [await topLog(), manifestName()]; const old = names.map((x) => lab.readFile(app, x)); const to = old.map(repairSize);
    if (to.includes(null)) throw new Error('the store for the kills has no two unfinished ends');
    const born = `${lab.wakeCommand} & while ! p=$(pidof ${pkg}); do :; done; b=$EPOCHREALTIME`;
    const spans = [];
    for (let i = 0; i < 12; i++) {
      await place('4 MB both half');
      const b = Number(/BORN ([\d.]+)/.exec(await shell(`${born}; echo BORN $b; wait`))[1]);
      const l = await lab.linesSoon();
      if (lab.both(l)) spans.push({ from: l[0].at - l[0].ms / 1000 - b, log: l[0].at - b, to: l[0].manifest.at - b });
    }
    const use = spans.slice(2); // the first ones are slower
    if (use.length < 6) throw new Error(`the cut's moment cannot be measured: ${JSON.stringify(spans)}`);
    const from = Math.max(0, Math.min(...use.map((x) => x.from)) - 0.03); const until = Math.max(...use.map((x) => x.to)) + 0.05;
    r.killSpan = { from, until, spans };
    log('KILL SPAN', JSON.stringify(r.killSpan));
    for (let i = 0; i < TRIES.kills; i++) await attempt('kills', i, async () => {
      await place('4 MB both half');
      const wait = from + Math.random() * (until - from);
      // The sizes are read in the same breath: Android may start the process again by itself.
      const out = await shell(`${born}; sleep ${wait.toFixed(4)}; kill -9 $p; s=$(stat -c %s ${names.map(at).join(' ')}); cmd activity force-stop ${pkg}; echo SIZE $s; wait`);
      await lab.gone();
      const size = (/SIZE (\d+) (\d+)/.exec(out) || []).slice(1).map(Number); const now = names.map((x) => lab.readFile(app, x));
      const kind = ['log', 'MANIFEST'].map((x, k) => `${x} ${size[k] === old[k].length ? 'old' : size[k] === to[k] ? 'new' : 'ELSE'}`).join(', ');
      count('kills', kind);
      if (now.some((b, k) => !b.equals(old[k].subarray(0, b.length)) || ![old[k].length, to[k]].includes(b.length))) count('kills', 'OTHER BYTES');
      log('KILL', i, wait.toFixed(4), size, now.map((x) => x.length), 'old', old.map((x) => x.length), 'new', to);
    });
    log('KILLS', JSON.stringify(r.rows.kills));
  });

  // 5: file cache dropped before every start, arms alternating. `ms` is the cut's own word, the rest Android's.
  const drop = () => shell('sync; echo 3 > /proc/sys/vm/drop_caches; sleep 1');
  const speed = async () => { // MB/s reading 32 MB, nothing cached
    const f = '/data/local/tmp/dbl-speed'; await shell(`[ -f ${f} ] || dd if=/dev/urandom of=${f} bs=1048576 count=32 2>/dev/null`); await drop();
    const [a, b] = (await shell(`echo $EPOCHREALTIME; dd if=${f} of=/dev/null bs=32768 2>/dev/null; echo $EPOCHREALTIME`)).split(/\s+/).map(Number);
    return Math.round(32 / (b - a));
  };
  const throttle = async (bps) => { // the app's reads go through the disk's own limit, when the kernel has one
    const dev = (await shell('stat -c %D /data')).trim(); const n = parseInt(dev, 16);
    return shell(`echo "${n >> 8}:${n & 255} ${bps}" > /dev/blkio/blkio.throttle.read_bps_device 2>&1; true`);
  };
  const p95 = (x) => [...x].sort((a, b) => a - b)[Math.ceil(x.length * 0.95) - 1];
  // half = something to cut; the other three are healthy logs, as at nearly every start. Slowed storage: a row of its own.
  const notResponding = async () => (await shell(`logcat -d -b all | grep -E "ANR in ${pkg}|am_anr.*${pkg}|Input dispatching timed out.*${pkg}"; true`)).trim();
  if (TRIES.time) for (const storage of ['ordinary', 'slowed to 20 MB/s']) await ctx.step(`time ${storage}`, async () => {
    const said = storage === 'ordinary' ? '' : await throttle(20 * MB);
    const mbs = await speed();
    log('STORAGE', storage, `${mbs} MB/s`, said);
    if (storage !== 'ordinary' && mbs > 40) { r.slowed = `not possible here: ${mbs} MB/s ${said}`; return; }
    const rows = {};
    for (let i = 0; i < TRIES.time; i++) if (lab.mine(i)) for (const slot of ['whole both half', 'real both half', '32 MB both half', 'whole', 'real', '32 MB'].filter((x) => i < TRIES.extreme || !x.startsWith('32'))) await attempt(`time | ${storage}`, i, async () => {
      await place(slot); await drop();
      const key = `${slot} | ${has ? 'cut' : 'base'}`; const o = (rows[key] ||= { cutMs: [], logMs: [], manifestMs: [], startMs: [], webviewMs: [], load: [], peakKB: [] });
      const t = await lab.now(); await sleep(800); const load = Number((await shell('cat /proc/loadavg')).split(' ')[0]);
      const total = Number(/TotalTime: (\d+)/.exec(await shell(`am start -W -n ${pkg}/${app.activity}`))?.[1]);
      await sleep(4000);
      const lines = (await shell(`logcat -d -v epoch -T ${t} | grep -E "START u0 .*${pkg}/|webview in"; true`)).split('\n');
      const when = (re) => Number(lines.find((l) => re.test(l))?.trim().split(/\s+/)[0]);
      const said2 = await lab.cutLines(); const busy = said2.some((x) => x.allMs > 500) ? await shell(`logcat -d -v epoch -T ${t} | grep -E "Slow|GC freed|dex2oat|ActivityManager: Start proc|Choreographer" | cut -c1-160 | head -25; dumpsys cpuinfo | head -12`) : ''; await halt();
      const want = / half$/.test(slot) ? 'cut' : 'clean';
      if (has ? !lab.both(said2) || said2[0].kind !== want || said2[0].manifest.kind !== want : said2.length) throw new Error(`the arm is not what it says: ${JSON.stringify(said2)}`);
      o.startMs.push(total); o.webviewMs.push(Math.round((when(/webview in/) - when(/START u0/)) * 1000)); o.load.push(load);
      if (has) { o.cutMs.push(said2[0].allMs); o.logMs.push(said2[0].ms); o.manifestMs.push(said2[0].manifest.ms); } // cutMs: both files
      log('TIME TRY', storage, key, i, JSON.stringify({ ms: said2[0]?.allMs, start: total, webview: o.webviewMs.at(-1), load, line: said2[0]?.line, manifest: said2[0]?.manifest.line }), busy);
      // Peak memory of a process that has done nothing but the cut.
      if (i < 5) { await place(slot); if (has) await lab.wake(); else { await shell(lab.wakeCommand); await sleep(2000); } o.peakKB.push(Number(/VmHWM:\s+(\d+)/.exec(await shell(`cat /proc/$(pidof ${pkg})/status`))[1])); await halt(); }
    });
    for (const [key, o] of Object.entries(rows)) log('TIME', storage, key, JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, !v.length ? { n: 0 } : { n: v.length, median: median(v), p95: p95(v), max: Math.max(...v), ...(k === 'cutMs' ? { over500: v.filter((x) => x > 500).length, over1000: v.filter((x) => x > 1000).length } : {}) }]))));
    // A reminder that starts the app: the alarm's own receiver, no page. Its time and "isn't responding" for the largest logs.
    const fired = {};
    if (has) for (let i = 0; i < TRIES.extreme; i++) if (lab.mine(i)) for (const slot of ['real both half', '32 MB both half', 'real', '32 MB']) await attempt(`reminder | ${storage}`, i, async () => {
      await place(slot); await drop();
      const l = await lab.wake(20_000, lab.reminderCommand); await sleep(1500); await halt();
      (fired[slot] ||= []).push(l[0].allMs); log('REMINDER TRY', storage, slot, i, l[0].allMs, l[0].line, l[0].manifest?.line);
    });
    for (const [slot, v] of Object.entries(fired)) log('REMINDER', storage, slot, JSON.stringify({ n: v.length, median: median(v), max: Math.max(...v) }));
    const anr = await notResponding(); log('NOT RESPONDING', storage, anr || 'never');
    if (anr) count('not responding', 'WRONG');
    (r.time ||= {})[storage] = { mbs, rows, fired, anr };
  });
  await throttle(0);
  log('PRODUCT TOTAL', JSON.stringify(r));
  // Never green with a part that failed or did not run.
  const wrong = Object.entries(r.rows).filter(([, v]) => Object.keys(v).some((k) => /WRONG|ELSE|OTHER/.test(k))).map(([k]) => k);
  if (r.errors || wrong.length || r.slowed) throw new Error(`NOT COMPLETE: ${r.errors} failed tries; wrong: ${wrong.join(', ') || 'none'}; ${r.slowed || ''}`);
}
