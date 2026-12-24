// med-4kmt.13, throwaway, for rule K8: do Java's file lock and the engine's lock on LOCK respect each other? On the
// BASE build, with a debug helper (DblLock.kt), so no cut takes part. Tries fixed here.
// On a build with the cut the helper's process runs App.onCreate too, so there the shipped code itself meets the lock:
// its own line must say in-use, and "let go" is 200 plain starts, the cut's own lock in each.
//   engine first   the app is open (and saving in every second try), another process tries the lock: must be "in-use"
//   java first     another process holds the lock, then the app starts: does the engine wait, fail, or delete?
//   let go         the app's own process takes the lock and lets go before any WebView, start after start, a save each
//   odd            LOCK missing, not readable, a folder: what Java says, what the engine does
import { makeLab } from '../db-loss-lib.mjs';
import { parseLog } from '../leveldb-log.mjs';
export const retry = false;
const FIRST = 20;
const ODD = 5;

export default (ctx) => run(ctx);
/** `heldOnly`: only the two rows in which another process holds the lock (their first runs held it too briefly). */
export async function run(ctx, heldOnly = false) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const counts = {}; let errors = 0; let wrong = 0;
  const count = (k, v) => { (counts[k] ||= {})[v] = (counts[k][v] || 0) + 1; };
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const attempt = async (key, i, fn, second = false) => {
    let again = false;
    try { await fn(); count(key, 'tries'); } catch (e) {
      again = !second && /no page/.test(e?.message);
      count(key, again ? 'again' : 'errors'); if (!again) errors++;
      log(again ? 'TRY AGAIN' : 'TRY ERROR', key, i, e?.stack || e);
      await halt();
    }
    if (again) await attempt(key, i, fn, true);
  };
  const said = async (t, re, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
      const m = re.exec(await shell(`logcat -d -v epoch -T ${t} -s dbl; true`));
      if (m) return m;
    }
    throw new Error(`the helper never said ${re}`);
  };
  // In the background: `am broadcast` comes back only when the receiver has finished, so after the lock was let go.
  // A session of its own with no stdin: a plain `&` dies with the shell or keeps the shell open, by chance.
  const send = (hold = 0) => shell(`setsid am broadcast --include-stopped-packages -n ${pkg}/com.example.medtracker.DblLock --ei hold ${hold} < /dev/null > /dev/null 2>&1 & sleep 0.3`);
  /** Android 15 starts the app's own process by itself after the helper's (its late boot message): end only that one. */
  const endMain = async () => { await sleep(2000); const p = await lab.alive(); if (p) { await shell(`kill -9 ${p}`); await lab.gone(); } };
  const stillHeldSince = async (t) => !/lock (free|in-use|error)/.test(await shell(`logcat -d -v epoch -T ${t} -s dbl; true`)) && Boolean(await shell(`pidof ${pkg}:qalock; true`));
  const tryLock = async () => { const t = await lab.now(); await sleep(20); await send(); return (await said(t, /lock (in-use|free|error \S+) pid=/))[1]; };
  const expect = (key, ok, ...more) => { count(key, ok ? 'ok' : 'WRONG'); if (!ok) wrong++; log(ok ? 'LOCK' : 'LOCK WRONG', key, ...more); };
  /** Starts the app without asking anything of the page; what it shows and what the engine says. */
  const look = async (ms) => {
    const t = await lab.now(); await sleep(1200);
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}`);
    let shown = '';
    for (const end = Date.now() + ms; Date.now() < end && !shown; await sleep(500)) shown = /dbl shown (\w+)/.exec(await shell(`logcat -d -v epoch -T ${t} | grep "dbl shown" | tail -1; true`))?.[1] || '';
    await sleep(2000);
    const l = await lab.logs(t);
    return { shown: shown || 'nothing', alive: Boolean(await lab.alive()), deleted: l.chromium.some((x) => /corrupted \(and deleted\)|Got corruption/.test(x)) || l.opens.some((o) => o.dataLoss === 'total'), opens: l.opens.map((o) => `${o.db}:${o.ev}${o.error ? ` ${o.error}` : ''}`).slice(0, 8), engine: l.chromium.slice(0, 4).map((x) => x.slice(0, 220)) };
  };

  log('PART', 'lock', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const has = await lab.hasCut();
  const STARTS = heldOnly ? 0 : has ? 200 : 25;
  /** The cut's own words now, all of them: the main process and the helper's write into the same list. */
  const kinds = async () => (await lab.cutLines()).map((l) => l.kind);
  await lab.seedApp(); await lab.keepAll(app, 'whole');
  await lab.place(app, 'whole'); const base = (await lab.fullStart(app)).ids;
  const kept = (f) => !f.loss && base.every((x) => f.ids.includes(x));

  if (!heldOnly) for (let i = 0; i < FIRST; i++) await attempt('engine first', i, async () => {
    await lab.place(app, 'whole');
    const page = await lab.start(app); await sleep(1500);
    if (i % 2) { await lab.stream(app, page, 1_000_000 + i * 10_000); await sleep(800); }
    const open = await tryLock();
    let own = 'no cut in this build';
    if (has) for (let j = 0; j < 20 && own !== 'in-use'; j++) { await sleep(200); own = (await kinds()).includes('in-use') ? 'in-use' : 'NOT in-use'; }
    const main = await lab.alive();
    // Both processes, so that the answer is about two of them and not one.
    const two = await shell(`ps -A -o PID,NAME | grep ${pkg}; true`);
    // A save after the try: the engine still works.
    const t = await lab.now();
    if (!(i % 2)) { await lab.saveByHand(app, page, 7_000_000 + i); await lab.waitSaved(t, 7_000_000 + i); } else await sleep(800);
    // The app dies at once, the helper's process stays: how soon is the lock free?
    await shell(`kill -9 ${main}`);
    const after = await tryLock();
    const restarted = Boolean(await lab.alive()); // Android may bring the app back by itself; then its engine has the lock
    await halt();
    const f = await lab.fullStart(app);
    const saveKept = i % 2 ? f.ns.length > 0 : f.ns.includes(7_000_000 + i);
    expect(`engine first${i % 2 ? ', saving' : ''}`, open === 'in-use' && own !== 'NOT in-use' && (after === 'free' || restarted) && kept(f) && saveKept, i, JSON.stringify({ open, own, after, restarted, kept: kept(f), saveKept, two: two.replace(/\s+/g, ' ') }));
  });

  for (let i = 0; i < FIRST; i++) await attempt('java first', i, async () => {
    await lab.place(app, 'whole'); const before = await lab.whole(app);
    const t = await lab.now(); await sleep(20); await send(55_000);
    const holder = (await said(t, /lock holding pid=(\d+)/))[1]; await endMain();
    const held = await look(12_000);
    const stillHeld = (await stillHeldSince(t)) ? 'yes' : 'no';
    const during = await lab.whole(app);
    await halt();
    const f = await lab.fullStart(app);
    expect('java first', stillHeld === 'yes' && !held.deleted && kept(f), i, JSON.stringify({ holder, stillHeld, sameFiles: before === during, kept: kept(f), ...held }));
  });

  // The cut finds the lock taken and half a record in the log: nothing may change. Healed by the next start.
  if (has) for (let i = 0; i < FIRST; i++) await attempt('in use, half a record', i, async () => {
    await lab.place(app, 'whole');
    const t = await lab.now(); await sleep(20); await send(45_000); await said(t, /lock holding pid=(\d+)/); await endMain();
    const name = lab.newest(await lab.files(app), /\.log$/);
    const b = lab.readFile(app, name); const p = parseLog(b);
    await lab.putFile(app, name, Buffer.concat([b, b.subarray(p.last.off, p.last.off + 7 + Math.floor(p.last.len / 2))]));
    await lab.clearLines(); const before = await lab.whole(app);
    const first = await lab.wake(); const same = before === (await lab.whole(app));
    if (!(await stillHeldSince(t))) throw new Error('the helper let go too early: not a try');
    await halt(); await lab.clearLines();
    const next = await lab.wake(); await halt();
    const f = await lab.fullStart(app);
    expect('in use, half a record', first[0].kind === 'in-use' && same && next[0].kind === 'cut' && kept(f), i, JSON.stringify({ first: first[0].line, same, next: next[0].line, kept: kept(f) }));
  });

  await attempt('let go', -1, async () => {
    await lab.place(app, 'whole'); if (!has) await lab.as('mkdir -p files; touch files/dblLockAtStart');
  });
  const saves = [];
  for (let i = 0; i < STARTS; i++) await attempt('let go', i, async () => {
    await lab.clearLines(); const t = await lab.now(); const n = 8_000_000 + i;
    const f = await lab.fullStart(app, { act: async (page) => { const s = await lab.now(); await lab.saveByHand(app, page, n); await lab.waitSaved(s, n); } });
    const own = has ? await lab.cutLines() : [];
    const line = !has ? (await said(t, /lock (in-use|free|error \S+) pid=/, 1000))[1]
      : lab.both(own) && [own[0], own[0].manifest].every((l) => l && /^(clean|cut)$/.test(l.kind)) ? 'free' : JSON.stringify(own);
    // The state is read right after the save, so this start's own save is in it too.
    saves.push(n);
    const missing = saves.filter((x) => !f.ns.includes(x));
    expect('let go', line === 'free' && kept(f) && !missing.length, i, JSON.stringify({ line, kept: kept(f), missing }));
  });
  await lab.as('rm -f files/dblLockAtStart');

  const odd = {
    missing: [(l) => `rm ${l}`, null],
    'not readable': [(l) => `chmod 000 ${l}`, (l) => `chmod 600 ${l}`],
    folder: [(l) => `rm ${l}; mkdir ${l}`, (l) => `rmdir ${l}; touch ${l}`],
  };
  if (!has && !heldOnly) for (let i = 0; i < ODD; i++) for (const [name, [spoil, mend]] of Object.entries(odd)) await attempt(`odd | ${name}`, i, async () => {
    const lock = `${app.dir}/LOCK`;
    await lab.place(app, 'whole'); await lab.as(spoil(lock));
    const java = await tryLock(); await halt();
    const made = await shell(`ls -ld ${lock} 2>&1; true`); // the try must not create it
    const engine = await look(12_000); await halt();
    if (mend) await lab.as(mend(lock));
    const f = await lab.fullStart(app);
    count(`odd | ${name}`, `java: ${java}; engine shows ${engine.shown}; ${engine.deleted ? 'DELETED' : 'not deleted'}; records after mending ${kept(f) ? 'all there' : 'MISSING'}`);
    log('ODD', name, i, JSON.stringify({ java, made, kept: kept(f), ...engine }));
  });

  log('LOCK TOTAL', JSON.stringify(counts));
  if (errors || wrong) throw new Error(`lock: ${wrong} wrong, ${errors} tries not counted`);
}
