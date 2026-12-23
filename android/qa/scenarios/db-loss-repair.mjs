// med-4kmt.1, throwaway: can the start right after the stop still save the database? A half record at the
// log's end (cut by hand, and real ones from stops), then: nothing / the end cut off / an empty next log /
// throwaway data from the page until LevelDB changes logs. Then three starts, the log read after each.
// By script only: nothing of this is in the app. Findings, never failures. Tries are fixed here.
// Three parts, one run each: hand (this name), db-loss-harvest, db-loss-cost.
import { readdirSync } from 'node:fs';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const HAND = 10; // tries per arm and subject on logs cut by hand
const REAL = 3; // tries per arm on each real half record
const HARVEST = 400; // stops at most to get real half records on this WebView
const WANT = 6;
const HARVEST_MS = 95 * 60_000;
const KILLED = 20; // throwaway writes that are stopped on the way
const HALFWAY = 200; // repairs shot on the way
const RISK = 5; // tries per arm and risk
const COST = 10; // tries per size
const FIXTURES = new URL('../fixtures/db-loss/', import.meta.url).pathname; // real ones from 113, run 51407170190
const ARMS = ['left as it is', 'end cut off', 'empty next log', 'throwaway write'];
const MAIN = [ARMS[0], ARMS[1], ARMS[3]];
const SAVE_FIRST = 'one save, then throwaway write';
/** Is the scratch database there? */
const scratch = (page) => page.evaluate(async () => (await indexedDB.databases()).some((d) => ['dbl-scratch', 'wg-scratch'].includes(d.name)));

export default (ctx) => run(ctx, 'hand');
export async function run(ctx, part) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossRepair = { part, harvest: {}, errors: [] });
  const lab = await makeLab(ctx);
  const { app, bare } = lab.subjects;
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  log('PART', part, r.webview);
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const guard = async (name, fn) => {
    try { await fn(); } catch (e) {
      r.errors.push({ name, error: String(e?.stack || e).slice(0, 600) }); log('CASE ERROR', name, e?.stack || e);
      await shell('rm -f /data/local/tmp/dbl-full').catch(() => {});
      for (let i = 0; ; i++) { try { await halt(); break; } catch (x) { if (i > 20) throw x; await sleep(5000); } }
    }
  };
  const save = (kind, row) => { (r[kind] ||= []).push(row); lab.record({ [kind]: row }); log(kind.toUpperCase(), JSON.stringify(row)); };
  const seen = (st) => ({ ids: Object.keys(st.seed || {}), ns: st.ns || [] });
  const count = (st) => seen(st).ids.length + seen(st).ns.length;
  // The empty page keeps one entry per slot (n % 500): there, a later entry in the slot is no loss.
  const lacks = (st, b) => {
    const h = seen(st);
    const ids = new Set(h.ids);
    const ns = new Set(h.ns);
    const slot = new Map(h.ns.map((x) => [x % 500, x]));
    const there = b.ids.length ? (x) => ns.has(x) : (x) => slot.get(x % 500) >= x;
    return b.ids.filter((x) => !ids.has(x)).length + b.ns.filter((x) => !there(x)).length;
  };
  const lossOf = (l) => l.lossLine || l.opens.some((o) => o.dataLoss === 'total');
  let n = 900_000;

  await ctx.step('seed both', async () => {
    await lab.seedApp(); await lab.keep(app, 'whole');
    const page = await lab.start(bare);
    for (let i = 0; i < 200; i++) await page.evaluate((x) => window.bare.save(x), i);
    await halt(); await lab.keep(bare, 'whole');
  });
  // An undamaged store: the repair changes no byte. On the seeded ones, and after every clean stop.
  const untouched = async (s) => {
    const a = await lab.sums(s); const did = await lab.repair(s); const b = await lab.sums(s);
    return !did.length && a === b;
  };
  r.untouched = { yes: 0, no: 0 };
  const note = (ok) => { r.untouched[ok ? 'yes' : 'no']++; };

  const base = {}; // what the first start shows when nothing was done: every complete record
  const logBefore = async (s) => {
    const l = (await lab.inspect(s)).log;
    return { ...l, sum: await lab.head(`${s.dir}/${l.name}`, l.size) };
  };
  /** What a start did to the log: is the old part still there byte for byte, and what came behind it? */
  const logNow = async (s, old) => {
    const files = await lab.files(s);
    const still = files.find((x) => x.name === old.name);
    const { log: l } = await lab.inspect(s);
    return {
      newest: l && { name: l.name, size: l.size, records: l.records, tail: l.tail, bad: l.bad },
      oldLog: still ? `${old.size} -> ${still.size}` : 'gone',
      oldBytesSame: still && still.size >= old.size ? (await lab.head(`${s.dir}/${old.name}`, old.size)) === old.sum : null,
    };
  };
  /** One damaged copy (in the ring as `slot`) through one arm and three starts. */
  const go = async (s, slot, arm, source, i, { against = `${s.name}-${slot}`, full = false, leaveKB = 3072, real = false } = {}) => {
    await halt();
    await lab.putBack(s, slot);
    const old = await logBefore(s);
    const f = `${s.dir}/${old.name}`;
    const row = { source, subject: s.name, arm, i, log: { name: old.name, size: old.size, good: old.good, records: old.records, tail: old.tail, why: old.why, bad: old.bad } };
    if (full) {
      // Leave a few MB: less than the throwaway data, enough for Android to start an app.
      // The size is worked out here: the device's shell counts in 32 bits and left exactly 4 GB free (run 51446160267).
      const free = async () => Number(await shell('sync; df -k /data | tail -1 | awk \'{print $4}\''));
      await shell(`fallocate -l ${((await free()) - leaveKB) * 1024} /data/local/tmp/dbl-full`);
      row.freeKB = await free();
      if (!(row.freeKB < leaveKB * 2)) throw new Error(`the disk is not full: ${row.freeKB} KB free`);
    }
    if (arm === ARMS[1]) {
      const sums = await lab.sums(s);
      const headBefore = await lab.head(f, old.good);
      row.did = await lab.repair(s);
      const after = (await lab.inspect(s)).log;
      row.sameStart = after.size === old.good && (await lab.head(f, old.good)) === headBefore;
      row.recordsAfter = after.records;
      row.changedNothing = sums === (await lab.sums(s));
      row.secondRepairDoesNothing = await untouched(s);
    }
    if (arm === ARMS[2]) await lab.nextLog(s);
    row.starts = [];
    for (let k = 0; k < 3; k++) {
      if (full && k === 1) await shell('rm -f /data/local/tmp/dbl-full');
      const t = await lab.now();
      let page; let st;
      try {
        page = real ? await lab.start(s, `--ez dblNoWrite ${arm === ARMS[0]}`) : await lab.start(s);
        await sleep(2500);
        st = await lab.state(s, page);
      } catch (e) {
        // After a loss Webb's build shows the loss screen and no tab bar: that is the loss, no error.
        if (!real || !lossOf(await lab.logs(t))) throw e;
        await halt(); row.starts.push({ loss: true, shown: 0, missing: base[against]?.ids.length ?? null });
        break;
      }
      const one = { shown: count(st), scratch: await scratch(page) };
      if (k === 0 && arm === SAVE_FIRST) { const id = ++n; await lab.saveByHand(s, page, id); await lab.waitSaved(t, id); }
      if (!real && (k === 0 || part === 'after') && (arm === ARMS[3] || arm === SAVE_FIRST)) { // in `after`: at every start, as the app would
        const did = await Promise.race([lab.throwaway(page), sleep(60_000).then(() => ({ error: 'no answer in 60 s' }))]).catch((e) => ({ error: String(e?.message || e).slice(0, 200) }));
        await sleep(1000);
        one.throwaway = did; one.scratchAfter = await scratch(page);
        if (k === 0) { row.throwaway = did; row.damagedLogGone = !(await lab.files(s)).some((x) => x.name === old.name); }
      }
      const id = ++n;
      // With the disk full a save may be refused: that is an answer here, not an error.
      try { await lab.saveByHand(s, page, id); await lab.waitSaved(t, id); } catch (e) { if (!full || k) throw e; row.saveRefused = true; }
      const l = await lab.logs(t);
      await halt();
      if (k === 0 && arm === ARMS[0] && !base[against]) base[against] = seen(st);
      one.missing = base[against] ? lacks(st, base[against]) : null;
      row.starts.push({ ...one, loss: lossOf(l), log: await logNow(s, old) });
    }
    row.lost = row.starts.some((x) => x.loss);
    row.silentlyShort = !row.lost && row.starts.some((x) => x.missing > 0);
    save('tries', row);
  };
  const cutBoth = async () => {
    for (const s of [app, bare]) {
      await halt(); await lab.putBack(s, 'whole');
      await lab.damage['last log record cut in half'](s);
      await lab.keep(s, 'hand');
    }
  };

  if (part === 'hand') {
    await guard('untouched', async () => { for (const s of [app, bare]) { await lab.putBack(s, 'whole'); note(await untouched(s)); } });
    // When does the app's process first hold the database files? Shell code runs before that or not.
    for (let i = 0; i < 5; i++) await guard(`first held ${i}`, async () => {
      await halt(); await lab.putBack(app, 'whole');
      const t = await lab.now();
      const out = await shell(`am start -n ${pkg}/${app.activity} >/dev/null; for i in $(seq 1 400); do p=$(pidof ${pkg}); if [ -n "$p" ] && ls -l /proc/$p/fd 2>/dev/null | grep -q indexeddb.leveldb; then date +%s.%N; break; fi; sleep 0.02; done`);
      const lines = (await shell(`logcat -d -v epoch -T ${t}`)).split('\n');
      const at = (re) => Number((lines.find((l) => re.test(l)) || '').trim().slice(0, 14)) || null;
      const start = at(new RegExp(`Start proc \\d+:${pkg}/`));
      save('held', { webviewLoadsAfterMs: Math.round((at(/WebViewFactory: Loading/) - start) * 1000), heldAfterMs: Math.round((Number(out.trim().slice(0, 14)) - start) * 1000) });
    });
    await guard('cut', cutBoth);
    // A repair shot on the way: the file must have the old or the new size, never another.
    await guard('repair shot on the way', async () => {
      await lab.putBack(app, 'hand');
      const { log: l } = await lab.inspect(app);
      const f = `${app.dir}/${l.name}`;
      const want = await lab.head(f, l.good);
      const out = await shell(`cp ${f} /data/local/tmp/half.log; cd /data/local/tmp; for i in $(seq 1 ${HALFWAY}); do cp half.log x.log; truncate -s ${l.good} x.log & p=$!; usleep $((RANDOM % 6000)); kill -9 $p 2>/dev/null; wait $p 2>/dev/null; echo "$(stat -c %s x.log) $(head -c ${l.good} x.log | sha256sum | cut -d" " -f1)"; done | sort | uniq -c`);
      save('halfway', { from: l.size, to: l.good, sameStart: out.split('\n').every((x) => x.includes(want)), sizes: out.split('\n').map((x) => x.trim().split(/\s+/).slice(0, 2)) });
    });
    for (let i = 0; i < HAND; i++) for (const s of [app, bare]) for (const arm of ARMS) await guard(`hand ${s.name} ${arm} ${i}`, () => go(s, 'hand', arm, 'by hand', i));
    for (const d of readdirSync(FIXTURES)) {
      const s = d.startsWith('app') ? app : bare;
      await guard(`load ${d}`, async () => { await halt(); await lab.load(s, FIXTURES + d); await lab.keep(s, d); });
    }
    for (let i = 0; i < REAL; i++) for (const d of readdirSync(FIXTURES)) for (const arm of MAIN) await guard(`${d} ${arm} ${i}`, () => go(d.startsWith('app') ? app : bare, d, arm, `real, ${d}`, i));
    await killedOnTheWay();
  }
  /** The throwaway write itself stopped on the way; from the next start on it runs again, as in the app. */
  async function killedOnTheWay() {
    // The whole write takes ~35 ms, less than a stop needs to arrive: 14 kills at a held step, twice each,
    // then 6 at full speed, sent by the device itself when the page says it has begun.
    for (let i = 0; i < KILLED; i++) await guard(`throwaway stopped ${i}`, async () => {
      await halt(); await lab.putBack(app, 'hand');
      const old = (await lab.inspect(app)).log.name;
      const page = await lab.start(app);
      await sleep(1500);
      const hold = i < 14 ? i % 7 : null;
      const t0 = await lab.now();
      const kill = shell(lab.onLine(`*"dbl throwaway step ${hold ?? 0}."*`, 'kill -9 $pid'));
      await sleep(800);
      lab.throwaway(page, { hold }).catch(() => {});
      const hit = /HIT/.test(await kill);
      if (!(await lab.gone())) throw new Error('the kill did not land');
      const steps = (await shell(`logcat -d -v epoch -T ${t0}`)).match(/dbl throwaway step \d/g) || [];
      const row = { i, hold, hit, lastStep: steps.length ? Number(steps.at(-1).slice(-1)) : null,damagedLogGone: !(await lab.files(app)).some((x) => x.name === old), starts: [] };
      for (let k = 0; k < 2; k++) {
        const t = await lab.now();
        const p = await lab.start(app);
        await sleep(2500);
        const st = await lab.state(app, p);
        const left = await scratch(p);
        await lab.throwaway(p);
        const leftAfter = await scratch(p);
        const l = await lab.logs(t);
        await halt();
        row.starts.push({ missing: base['app-hand'] ? lacks(st, base['app-hand']) : null, loss: lossOf(l), scratch: left, scratchAfter: leftAfter, filesKB: Math.round((await lab.files(app)).reduce((a, x) => a + x.size, 0) / 1024) });
      }
      row.lost = row.starts.some((x) => x.loss);
      save('killed', row);
    });
  }

  if (part === 'after') {
    // Miles's conditions 1 and 2 (Zulip 108022), the throwaway write at every start.
    await guard('user agent', async () => {
      await halt(); const page = await lab.start(app);
      log('USER AGENT', JSON.stringify(await page.evaluate(async () => ({ ua: navigator.userAgent, data: navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion']) : null }))));
    });
    await guard('cut', cutBoth);
    for (let i = 0; i < HAND; i++) for (const s of [app, bare]) for (const arm of [ARMS[0], SAVE_FIRST]) await guard(`after ${s.name} ${arm} ${i}`, () => go(s, 'hand', arm, 'by hand', i));
    for (const d of readdirSync(FIXTURES)) {
      const s = d.startsWith('app') ? app : bare;
      await guard(`load ${d}`, async () => { await halt(); await lab.load(s, FIXTURES + d); await lab.keep(s, d); });
      for (let i = 0; i < REAL; i++) for (const arm of [ARMS[0], SAVE_FIRST]) await guard(`${d} ${arm} ${i}`, () => go(s, d, arm, `real, ${d}`, i));
    }
    await killedOnTheWay();
    for (const leaveKB of [1024, 3072, 5120]) {
      for (let i = 0; i < RISK; i++) for (const arm of [ARMS[0], ARMS[3]]) await guard(`disk full ${leaveKB} ${arm} ${i}`, () => go(app, 'hand', arm, `disk full, ${leaveKB / 1024} MB left`, i, { full: true, leaveKB }));
    }
  }

  if (part === 'full') {
    // Only on Webb's build: the app's own write on a full disk, against the same start without it.
    await guard('cut', cutBoth);
    for (const slot of ['hand', 'whole']) for (const leaveKB of [1024, 3072, 5120]) {
      for (let i = 0; i < RISK; i++) for (const arm of [ARMS[0], ARMS[3]]) await guard(`disk full ${slot} ${leaveKB} ${arm} ${i}`, () => go(app, slot, arm, `disk full, ${leaveKB / 1024} MB left, ${slot}`, i, { full: true, leaveKB, real: true }));
    }
  }

  if (part === 'harvest') {
    // Saves until a force-stop, as the count does; the disk read right after.
    const t0 = Date.now();
    const h = (r.harvest = { stops: 0, half: 0 });
    await halt(); await lab.putBack(app, 'whole');
    for (let i = 0; i < HARVEST && h.half < WANT && Date.now() - t0 < HARVEST_MS; i++) {
      await guard(`harvest ${i}`, async () => {
        const page = await lab.start(app);
        await lab.stream(app, page, 1_000_000 + i * 1000);
        await shell(`sleep ${(0.3 + Math.random() * 1.2).toFixed(2)}; am force-stop ${pkg}`);
        await lab.gone();
        const d = await lab.inspect(app);
        h.stops++;
        if (d.log?.tail === 'unfinished' || d.manifest?.tail === 'unfinished') {
          const slot = `real${++h.half}`;
          log('HALF', slot, JSON.stringify(d));
          await lab.keep(app, slot); lab.pull(app, slot, `app-${slot}`);
          for (let j = 0; j < REAL; j++) for (const arm of MAIN) await guard(`${slot} ${arm} ${j}`, () => go(app, slot, arm, 'real, this WebView', j));
          await halt(); await lab.putBack(app, 'whole');
        } else note(await untouched(app));
      });
    }
    log('HARVEST', JSON.stringify(h));
  }

  if (part === 'cost') {
    // Which start destroys the log? The empty page can open and write nothing; the app writes by itself at boot.
    await cutBoth();
    for (let i = 0; i < RISK; i++) {
      for (const [s, name, saves] of [[bare, 'opens only', [0, 0, 0]], [bare, 'one save at the 1st start', [1, 0, 0]], [bare, 'one save at the 2nd start', [0, 1, 0]], [app, 'opens only', [0, 0, 0]]]) {
        await guard(`openings ${s.name} ${name} ${i}`, async () => {
          await halt(); await lab.putBack(s, 'hand');
          const old = await logBefore(s);
          const row = { subject: s.name, name, i, before: { name: old.name, size: old.size, good: old.good, records: old.records }, starts: [] };
          for (const w of saves) {
            const t = await lab.now();
            const page = await lab.start(s);
            await sleep(2500);
            const st = await lab.state(s, page);
            if (w) { const id = ++n; await lab.saveByHand(s, page, id); await lab.waitSaved(t, id); }
            const l = await lab.logs(t);
            await halt();
            row.starts.push({ shown: count(st), loss: lossOf(l), log: await logNow(s, old) });
          }
          save('openings', row);
        });
      }
    }
    // What each costs at a start: time, and bytes written by the app's process.
    const io = async () => Number(/^write_bytes: (\d+)/m.exec(await shell(`cat /proc/${(await lab.alive()).split(' ')[0]}/io`))[1]);
    // From the disk, not from memory.
    const ms = async (cmd) => {
      const [a, b] = (await shell(`sync; echo 3 > /proc/sys/vm/drop_caches; date +%s%N; ${cmd}; date +%s%N`)).split('\n').filter((x) => /^\d{19}$/.test(x));
      return Math.round((Number(b) - Number(a)) / 1e5) / 10;
    };
    for (const [size, rows] of [['small', 0], ['large', 1000]]) {
      await guard(`fill ${size}`, async () => {
        await halt(); await lab.putBack(app, 'whole');
        if (rows) { const page = await lab.start(app); await lab.fillApp(page, rows); await sleep(5000); await halt(); }
        await lab.keep(app, size);
      });
      for (let i = 0; i < COST; i++) await guard(`cost ${size} ${i}`, async () => {
        await halt(); await lab.putBack(app, size);
        const files = await lab.files(app);
        const p = await lab.path(app, /\.log$/);
        const row = { size, i, dbKB: Math.round(files.reduce((a, x) => a + x.size, 0) / 1024), logKB: Math.round((await lab.size(p)) / 1024) };
        // The repair on a healthy log only reads it.
        row.readLogMs = await ms(`cat ${p} > /dev/null`);
        row.emptyCommandMs = await ms('cat /dev/null > /dev/null');
        const page = await lab.start(app);
        await sleep(6000); // boot's own writers
        const a = await io(); await sleep(5000); const b = await io();
        row.throwaway = await lab.throwaway(page);
        await sleep(5000);
        const c = await io();
        row.idleWroteKB = Math.round((b - a) / 1024); row.throwawayWroteKB = Math.round((c - b) / 1024);
        save('cost', row);
      });
    }
    // What can go wrong.
    await guard('the whole list', async () => {
      await halt(); await lab.putBack(app, 'whole');
      const page = await lab.start(app); await sleep(2500);
      base['app-whole'] = seen(await lab.state(app, page));
    });
    const flip = lab.damage['byte flipped in the log'];
    const both = async (s) => { await lab.damage['last log record cut in half'](s); await flip(s); };
    for (const [slot, damage] of [['flipped', flip], ['flipped-and-half-record', both], ['cut-to-half', lab.damage['log cut to half']]]) {
      await guard(`make ${slot}`, async () => { await halt(); await lab.putBack(app, 'whole'); await damage(app); await lab.keep(app, slot); });
      for (let i = 0; i < RISK; i++) for (const arm of MAIN) await guard(`${slot} ${arm} ${i}`, () => go(app, slot, arm, `middle: ${slot}`, i, { against: 'app-whole' }));
    }
    // Judged against the full list: one cut record may be missing in every arm.
    for (let i = 0; i < RISK; i++) for (const arm of MAIN) await guard(`disk full ${arm} ${i}`, () => go(app, 'hand', arm, 'disk full at the 1st start', i, { against: 'app-whole', full: true }));
  }
  log('UNTOUCHED', JSON.stringify(r.untouched));
}
