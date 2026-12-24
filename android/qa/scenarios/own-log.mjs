// The app's own log of the records on the emulator (bd med-4kmt.14.1, docs/android.md → Local mode:
// the bundled app). Three parts in one job; each starts clean and runs also when another one failed.
// A. The real page with the real shell, and C. the release build: ../own-log-pair.mjs.
// B. The six log ops from a page without app code, everything checked on disk too:
// 1. Listed; no log, no directory; the ops and a restart.
// 2. Measured (results.ownLog): what an append's sync costs with 1 and 50 rows; reading and checking
//    the whole file and log.read at 50,000 entries / 5,000,000 characters, and whether the main
//    thread stays free meanwhile; one row of 5,000,000 characters in one message, with the app's memory.
// 3. kill -9 during appends, KILLS times: every answered append is there, whole; the next one works.
// 4. A full phone: an append that has no room leaves the log as it was, the next one works.
// 5. Behind the real app lock: append is answered, nothing else is.
// 6. log.erase and local.reset leave no file.
// Opens the run's invite, never claims it. Not in `all`: it starts with pm clear and sets a PIN.
import { expect, makePhone, median } from '../local-state-lib.mjs';
import { makePair } from '../own-log-pair.mjs';
import { CREDENTIAL_FIELD } from './local-lock.mjs';

export const retry = false;

const OPS = ['log.append', 'log.begin', 'log.complete', 'log.erase', 'log.info', 'log.read'];
const KILLS = 25;
const GEN = 'qa-generation-1';

/**
 * A raw bridge round trip timed in the page. args.make = [tag, rows, chars, fill] builds the rows there;
 * log.read comes back as { gen, count, tags: {tag: rows}, chars }.
 */
const call = (page, op, args, timeout = 60_000) => page.evaluate(([o, a, ms]) => new Promise((resolve) => {
  const b = window.wgNative;
  if (!b) return resolve({ ok: false, error: 'no bridge' });
  if (a?.make) {
    const [tag, n, chars, fill = 'x'] = a.make;
    a = { gen: a.gen, rows: Array.from({ length: n }, (_, i) => ({ id: `${tag}/${i}`, type: 'qa', ts: 1, del: false, body: `${tag}:`.padEnd(chars, fill) })) };
  }
  const id = Math.floor(Math.random() * 1e12);
  const msg = JSON.stringify({ op: o, args: a, id });
  const from = performance.now();
  const on = (e) => {
    const took = performance.now() - from;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id !== id) return;
    b.removeEventListener('message', on);
    if (o === 'log.read' && m.result) {
      const tags = {};
      for (const body of m.result.rows) { const t = body.split(':')[0]; tags[t] = (tags[t] || 0) + 1; }
      m.result = { gen: m.result.gen, count: m.result.rows.length, tags, chars: m.result.rows.reduce((n, x) => n + x.length, 0) };
    }
    resolve({ ms: Math.round(took * 10) / 10, ...(m.error != null ? { ok: false, error: m.error } : { ok: true, result: m.result }) });
  };
  b.addEventListener('message', on);
  b.postMessage(msg);
  setTimeout(() => resolve({ ok: false, error: 'timeout' }), ms);
}), [op, args, timeout]);

export default async function ownLog(ctx) {
  const { pair, release } = makePair(ctx);
  const failed = [];
  for (const part of [pair, () => shellAlone(ctx), release]) {
    for (let attempt = 1; ; attempt++) {
      const from = await ctx.shell("date '+%m-%d %H:%M:%S.000'");
      try { await part(); break; } catch (e) {
        ctx.log('own-log part failed:', e?.stack || e);
        // Play services died and Android killed the app with it (run.mjs, `retry`): the part runs once more.
        // Only when that is the last thing that happened to the app's process and the error is its lost page.
        // A failed check or a crash counts at once, also after such a kill.
        const last = await ctx.shell(`logcat -d -b all -T '${from}' | grep -E '(Start proc|Killing) [0-9]+:${ctx.pkg}/|Process ${ctx.pkg} .*has died' | tail -1`);
        const killed = /Killing .*depends on provider com\.google\.android\.gms/.test(last) && last;
        if (attempt > 1 || !killed || !(await ctx.pageLost(e, 'own-log part', 'run again'))) { failed.push(e); break; }
        ctx.log('own-log part runs again:', killed);
        (ctx.results.ownLogRetried ||= []).push(killed);
      }
    }
  }
  if (failed.length) throw failed[0];
}

async function shellAlone(ctx) {
  const { shell, pkg, sleep, log, device } = ctx;
  const phone = makePhone(ctx);
  const root = `/data/data/${pkg}/no_backup/log`;
  const file = `${root}/appassets.androidplatform.net/active`;
  const r = (ctx.results.ownLog = { api: await shell('getprop ro.build.version.sdk'), webView: (await shell('dumpsys webviewupdate | grep -m1 "Current WebView package"; true')).trim() });
  const size = async () => Number(await shell(`stat -c %s ${file} 2>/dev/null; true`));
  const nothingLeft = async (why) => {
    const left = await shell(`find ${root} -type f 2>/dev/null; true`);
    expect(left === '', `${why}: left on disk: ${left}`);
  };
  /** Whether a file of the log holds `text`. Split at the zero bytes: in the whole file (7 MB) API 34's grep does not find text that is there (run 51513787517). */
  const has = async (text) => Number(await shell(`cat ${root}/*/* 2>/dev/null | tr '\\000' '\\n' | grep -ac ${text}; true`)) > 0;
  const must = async (page, op, args) => {
    const res = await call(page, op, args);
    expect(res.ok, `${op}: ${JSON.stringify(res)}`);
    return res.result;
  };
  const refused = async (page, op, args, error) => {
    const res = await call(page, op, args);
    expect(!res.ok && res.error === error, `${op}, not "${error}": ${JSON.stringify(res)}`);
    return res;
  };
  const append = (page, tag, n, chars) => call(page, 'log.append', { gen: GEN, make: [tag, n, chars] });
  const begin = async (page) => {
    await must(page, 'log.begin', { gen: GEN });
    await must(page, 'log.complete', { gen: GEN });
  };
  const restart = async () => { await phone.stop(); return phone.open(); };

  await shell(`pm clear ${pkg}`);

  let page = await ctx.step('the ops are listed, no log, no directory; the ops, a restart', async () => {
    await phone.openTo('app', 'a new install'); // the app has made its database
    await phone.stop();
    let p = await phone.open();
    // Every start runs the app's page first, which would begin its own log over the test's. It leaves a
    // complete log alone when its store has no generation (local-log.js): so that is taken away, once.
    await must(p, 'log.erase');
    await p.evaluate(async () => {
      const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
      await new Promise((ok, no) => { const tx = db.transaction('device', 'readwrite'); tx.objectStore('device').delete('logGen'); tx.oncomplete = ok; tx.onabort = () => no(tx.error); });
      db.close();
    });
    const ops = await must(p, 'shell.ops');
    expect(ops.filter((o) => o.startsWith('log.')).join() === OPS.join(), `shell.ops: ${ops}`);
    const info = await must(p, 'log.info');
    expect(info.gen === null && !info.complete && info.entries === 0 && info.max === 5_000_000, `log.info: ${JSON.stringify(info)}`);
    r.maxAppend = info.maxAppend;
    await refused(p, 'log.read', undefined, 'no log');
    await refused(p, 'log.append', { gen: GEN, make: ['a', 1, 10] }, 'wrong generation');
    expect((await shell(`ls ${root} 2>/dev/null; true`)) === '', 'a directory without a log');
    await must(p, 'log.begin', { gen: GEN });
    expect((await append(p, 'a', 3, 100)).result?.done === 3, 'append');
    await refused(p, 'log.read', undefined, 'not complete');
    await must(p, 'log.complete', { gen: GEN });
    p = await restart();
    const got = await must(p, 'log.read');
    expect(got.gen === GEN && got.tags.a === 3 && got.chars === 300, `after a restart: ${JSON.stringify(got)}`);
    return p;
  });

  await ctx.step('measured: the sync of an append, 1 and 50 rows', async () => {
    await begin(page);
    for (const n of [1, 50]) {
      const synced = [];
      const refusedMs = []; // the same message with another generation: all but the write and the sync
      for (let i = 0; i < 40; i++) {
        const a = await append(page, `m${n}-${i}`, n, 300);
        expect(a.ok, `append: ${JSON.stringify(a)}`);
        synced.push(a.ms);
        refusedMs.push((await refused(page, 'log.append', { gen: 'another-generation', make: ['x', n, 300] }, 'wrong generation')).ms);
      }
      const sorted = [...synced].sort((a, b) => a - b);
      r[`append${n}`] = { medianMs: median(synced), p95Ms: sorted[37], maxMs: sorted[39], withoutWriteMedianMs: median(refusedMs) };
    }
    log('appends', JSON.stringify([r.append1, r.append50]));
  });

  await ctx.step('measured: 50,000 entries, 5,000,000 characters', async () => {
    await begin(page);
    const per = Math.floor(r.maxAppend / 100);
    const fill = [];
    for (let i = 0; i * per < 50_000; i++) {
      const a = await append(page, `f${i}`, Math.min(per, 50_000 - i * per), 100);
      expect(a.ok, `fill ${i}: ${JSON.stringify(a)}`);
      fill.push(a.ms);
    }
    r.big = { bytes: await size(), fullAppendMs: fill, openAndCheckMs: [], pingMeanwhileMs: [], infoAgainMs: [], readMs: [] };
    page = await restart();
    for (let i = 0; i < 5; i++) {
      // The app's page has asked at the start already. After an append log.info reads and checks the whole
      // file again, as at a start: here an entry that is there already, and nothing of the file in memory.
      await must(page, 'log.append', { gen: GEN, make: ['f0', 1, 100] });
      await shell('sync; echo 3 > /proc/sys/vm/drop_caches');
      const [info, ping] = await Promise.all([call(page, 'log.info'), sleep(20).then(() => call(page, 'ping'))]);
      expect(info.ok && info.result.entries === 50_000 && info.result.chars === 5_000_000, `info: ${JSON.stringify(info)}`);
      r.big.openAndCheckMs.push(info.ms);
      r.big.pingMeanwhileMs.push(ping.ms);
      r.big.infoAgainMs.push((await call(page, 'log.info')).ms);
      const read = await call(page, 'log.read');
      expect(read.ok && read.result.count === 50_000 && read.result.chars === 5_000_000, `read: ${JSON.stringify(read).slice(0, 300)}`);
      r.big.readMs.push(read.ms);
    }
    await must(page, 'log.append', { gen: GEN, make: ['over', 1, 10] });
    await refused(page, 'log.read', undefined, 'too large');
    log('big', JSON.stringify(r.big));
  });

  await ctx.step('the rewrite at a start, measured with 50,000 entries: a deleted entry\'s content is gone, once', async () => {
    const one = (ts, del, body) => ({ gen: GEN, rows: [{ id: 'gone', type: 'qa', ts, del, body }] });
    r.rewrite = { ms: [] };
    for (let i = 0; i < 3; i++) {
      await must(page, 'log.append', one(2 * i + 1, false, `QA-SECRET-${i}`));
      await must(page, 'log.append', one(2 * i + 2, true, `tombstone-${i}`));
      const entries = (await must(page, 'log.info')).entries;
      expect(await has(`QA-SECRET-${i}`),'the content was never in the file (nothing was tested)');
      await phone.stop();
      await shell('sync; echo 3 > /proc/sys/vm/drop_caches');
      // On the phone: how long the new file is being written. The check of the old one comes before (openAndCheckMs).
      const took = shell(`t=${file}.tmp; for i in $(seq 3000); do [ -e $t ] && break; sleep 0.01; done; a=$(date +%s%N); while [ -e $t ]; do sleep 0.01; done; echo $((($(date +%s%N) - a) / 1000000))`);
      page = await phone.open();
      const info = await must(page, 'log.info');
      r.rewrite.ms.push(Number(await took));
      expect(info.entries === entries && info.complete && !info.damaged && info.gen === GEN, `after the rewrite: ${JSON.stringify(info)}`);
      expect(!(await has('QA-SECRET')), 'the content of a deleted entry is still there');
      expect(await has(`tombstone-${i}`), 'the delete entry is gone');
    }
    // What the person notices meanwhile. The app's page asks for the log at every start, so the rewrite would be
    // over before this page is here; only on the loss screen it does not ask, so the database goes first.
    await must(page, 'log.append', one(7, false, 'QA-SECRET-3'));
    await must(page, 'log.append', one(8, true, 'tombstone-3'));
    await phone.state(page, { set: 'has-data' });
    await phone.stop();
    await phone.lose();
    await shell('sync; echo 3 > /proc/sys/vm/drop_caches');
    page = await phone.open();
    expect(await has('QA-SECRET-3'), 'the rewrite was over before it could be watched');
    await page.evaluate(() => new Promise((ok, no) => {
      const q = indexedDB.open('qa-save');
      q.onupgradeneeded = () => q.result.createObjectStore('s');
      q.onsuccess = () => { window.__qaSave = q.result; ok(); };
      q.onerror = () => no(q.error);
    }));
    /** One committed write to a database of the page, as every save in the app is one; ms. */
    const save = () => page.evaluate(() => new Promise((ok, no) => {
      const from = performance.now();
      const tx = window.__qaSave.transaction('s', 'readwrite');
      tx.objectStore('s').put('x'.repeat(500), 'k');
      tx.oncomplete = () => ok(Math.round((performance.now() - from) * 10) / 10);
      tx.onabort = () => no(tx.error);
    }));
    let over = false;
    const asked = call(page, 'log.info').finally(() => { over = true; });
    const queued = call(page, 'log.append', { gen: GEN, make: ['f0', 1, 100] });
    const pings = [], saves = [];
    while (!over) {
      pings.push((await call(page, 'ping')).ms);
      saves.push(await save());
    }
    const info = await asked;
    expect(info.ok && info.result.complete && !(await has('QA-SECRET-3')), `not rewritten: ${JSON.stringify(info)}`);
    expect((await queued).result?.done === 1, `the append meanwhile: ${JSON.stringify(await queued)}`);
    r.rewrite.watched = { checkAndRewriteMs: info.ms, appendMeanwhileMs: (await queued).ms, rounds: pings.length, pingMaxMs: Math.max(...pings), saveMaxMs: Math.max(...saves) };
    log('rewrite watched', JSON.stringify(r.rewrite.watched));
    expect(pings.length > 2 && r.rewrite.watched.pingMaxMs < 500 && r.rewrite.watched.saveMaxMs < 1000, 'the app stood still during the rewrite');
    await page.evaluate(() => { window.__qaSave.close(); indexedDB.deleteDatabase('qa-save'); });
    await phone.state(page, { set: 'none' });

    const inode = () => shell(`stat -c %i ${file}`);
    const before = await inode();
    page = await restart();
    await must(page, 'log.info');
    expect((await inode()) === before, 'a second rewrite');
    log('rewrite', JSON.stringify(r.rewrite));
  });

  // One row of the largest size in one message, there and back: plain text, and text that JSON escapes
  // and that is not Latin. Memory: the app process (not the page's), its peak reset before each message.
  await ctx.step('measured: one row of 5,000,000 characters in one message', async () => {
    r.one = { ram: (await shell('grep MemTotal /proc/meminfo')).trim(), heap: await shell('getprop dalvik.vm.heapgrowthlimit') };
    for (const [name, fill] of [['plain', 'x'], ['escaped', '"я']]) {
      const m = (r.one[name] = { appendMs: [], pingMeanwhileMs: [], appendPeakMb: [], readMs: [], readPingMs: [], readPeakMb: [] });
      for (let i = 0; i < 3; i++) {
        page = await restart();
        await begin(page);
        const pid = await shell(`pidof ${pkg}`);
        /** [the answer, a ping sent right behind it, how far the app's memory rose] */
        const watched = async (op, args) => {
          await shell(`echo 5 > /proc/${pid}/clear_refs`);
          const mb = async (key) => Number(/(\d+)/.exec(await shell(`grep ${key} /proc/${pid}/status`))[1]) / 1024;
          const from = await mb('VmRSS');
          const [a, ping] = await Promise.all([call(page, op, args), call(page, 'ping')]);
          return [a, ping, Math.round((await mb('VmHWM')) - from)];
        };
        const [a, ping, peak] = await watched('log.append', { gen: GEN, make: ['one', 1, 5_000_000, fill] });
        expect(a.ok && a.result.done === 1, `${name}: ${JSON.stringify(a)}`);
        m.appendMs.push(a.ms);
        m.pingMeanwhileMs.push(ping.ms);
        m.appendPeakMb.push(peak);
        const [read, readPing, readPeak] = await watched('log.read');
        expect(read.ok && read.result.count === 1 && read.result.chars === 5_000_000, `${name}: read: ${JSON.stringify(read).slice(0, 300)}`);
        m.readMs.push(read.ms);
        m.readPingMs.push(readPing.ms);
        m.readPeakMb.push(readPeak);
        expect((await shell(`pidof ${pkg}`)) === pid, `${name}: the app was restarted`);
        page = await restart();
        const info = await call(page, 'log.info');
        expect(info.ok && info.result.chars === 5_000_000, `${name}: info: ${JSON.stringify(info)}`);      }
    }
    log('one', JSON.stringify(r.one));
    await begin(page);
    const before = await size();
    await refused(page, 'log.append', { gen: GEN, make: ['one', 1, 5_000_001] }, 'too large');
    await refused(page, 'log.append', { gen: GEN, make: ['two', 2, r.maxAppend / 2 + 1] }, 'too large');
    expect((await size()) === before, 'a refused append changed the file');
  });

  await ctx.step(`kill -9 during appends, ${KILLS} times`, async () => {
    r.kills = { appends: 0, unanswered: 0, cut: 0 };
    for (let i = 0; i < KILLS; i++) {
      await begin(page); // each round its own log: a second of appends stays far below max
      const pid = await shell(`pidof ${pkg}`);
      // Appends one after the other, the answered ones told to the test as they come.
      const answered = [];
      const name = `qaDone${i}`;
      await page.exposeFunction(name, (n) => { answered.push(n); });
      const running = page.evaluate(([gen, tell]) => {
        const b = window.wgNative;
        let n = 0;
        const send = () => b.postMessage(JSON.stringify({ op: 'log.append', args: { gen, rows: Array.from({ length: 50 }, (_, k) => ({ id: `${n}/${k}`, type: 'qa', ts: 1, del: false, body: `${n}:`.padEnd(100, 'x') })) }, id: n }));
        b.addEventListener('message', (e) => {
          const m = JSON.parse(e.data);
          if (m.id === n && m.result?.done === 50) { window[tell](n); n++; send(); }
        });
        send();
        return new Promise(() => {});
      }, [GEN, name]).catch(() => {});
      await sleep(400 + Math.random() * 600);
      await shell(`kill -9 ${pid}`);
      await running;
      const before = await size();
      page = await phone.open();
      const got = await must(page, 'log.read');
      const tags = Object.keys(got.tags).map(Number);
      expect(Object.values(got.tags).every((n) => n === 50), `kill ${i}: an append in parts: ${JSON.stringify(got.tags)}`);
      const lost = answered.filter((n) => !tags.includes(n));
      expect(answered.length && !lost.length, `kill ${i}: answered ${answered.length}, missing ${lost}`);
      r.kills.appends += answered.length;
      r.kills.unanswered += Math.max(...tags) - Math.max(...answered);
      expect((await append(page, 'next', 50, 100)).ok, `kill ${i}: the next append`);
      if ((await size()) - before < 50 * 100) r.kills.cut++;
      expect((await must(page, 'log.read')).count === got.count + 50, `kill ${i}: the next append is not all there`);
    }
    log('kills', JSON.stringify(r.kills));
  });

  await ctx.step('a full phone: the append fails, the log is as before, the next one works', async () => {
    const full = '/data/local/tmp/qa-fill';
    await begin(page);
    await must(page, 'log.append', { gen: GEN, make: ['kept', 2, 100] });
    const before = await size();
    try {
      const freeKb = Number((await shell('df -k /data | tail -1')).split(/\s+/)[3]);
      await shell(`fallocate -l ${Math.max(freeKb - 4096, 1) * 1024} ${full}; dd if=/dev/zero of=${full}.2 bs=65536 2>/dev/null; dd if=/dev/zero of=${full}.3 bs=4096 2>/dev/null; true`);
      r.full = [];
      for (let i = 0; i < 12 && !r.full.includes('write failed'); i++) {
        const a = await append(page, `full${i}`, 50, Math.floor(r.maxAppend / 50));
        r.full.push(a.ok ? 'done' : a.error);
      }
      expect(r.full.at(-1) === 'write failed', `no append failed on a full phone: ${r.full}`);
      const done = r.full.length - 1;
      const got = await must(page, 'log.read');
      expect(got.count === 2 + done * 50 && got.tags.kept === 2, `after the failed append: ${JSON.stringify(got)}`);
      if (!done) expect((await size()) === before, `the old length: ${before}, now ${await size()}`);
    } finally {
      await shell(`rm -f ${full} ${full}.2 ${full}.3`);
    }
    await must(page, 'log.append', { gen: GEN, make: ['next', 2, 100] });
    page = await restart();
    const got = await must(page, 'log.read');
    expect(got.tags.kept === 2 && got.tags.next === 2, `after a restart: ${JSON.stringify(got)}`);
  });

  await ctx.step('behind the app lock: append is answered, nothing else is', async () => {
    r.unlockPressed = 0;
    const pin = async () => {
      for (let i = 1; ; i++) {
        const typed = await ctx.waitFor(CREDENTIAL_FIELD, 5000).then(() => device.fill(CREDENTIAL_FIELD, '1234')).then(() => true, async (e) => {
          if (i < 4) return false;
          // The field was not found although the prompt was up (51516823192): what the phone shows, and which windows the tool can see.
          await ctx.shot('own-log-no-pin-field').catch(() => {});
          log('no PIN field:', await shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'; dumpsys accessibility | grep -iE 'window|title|service' | head -60; true").catch(String));
          throw e;
        });
        if (typed) {
          await shell('input keyevent KEYCODE_ENTER');
          await sleep(2000);
        }
        // med-5yht, a fault of the app: Android closes the prompt after a return from Home. Not this
        // scenario's subject, so it presses Unlock as the person would; each press is counted and shown.
        const still = await device.wait({ text: 'Unlock' }, { timeout: 1500 }).then(() => true, () => false);
        if (typed && !still) return;
        expect(i < 4, 'the app stays locked after the right PIN');
        if (still) {
          console.log(`\n::warning title=med-5yht::own-log had to press Unlock (${++r.unlockPressed})`);
          await device.tap({ text: 'Unlock' }).catch(() => {}); // the prompt may have come meanwhile
        }
      }
    };
    // The first use of the phone's UI installs and starts Playwright's driver: before the prompt, not while it opens.
    await device.wait({ clazz: 'android.webkit.WebView' }, { timeout: 10_000 }).catch((e) => log('no WebView seen before the prompt:', e.message));
    await begin(page);
    await shell('locksettings set-pin 1234');
    try {
      for (let i = 0; i < 20 && !(await must(page, 'lock.status')).available; i++) await sleep(500);
      const on = call(page, 'lock.set', { on: true });
      on.catch(() => {}); // without the PIN it ends with the app, and must not end the run (51516823192)
      await pin();
      expect((await on).result === true, `lock.set: ${JSON.stringify(await on)}`);
      await shell('input keyevent KEYCODE_HOME');
      await sleep(3000);
      const a = await append(page, 'locked', 2, 100);
      expect(a.ok && JSON.stringify(a.result) === '{"done":2}', `append behind the lock: ${JSON.stringify(a)}`);
      for (const op of OPS.filter((o) => o !== 'log.append')) await refused(page, op, { gen: GEN }, 'locked');
      await refused(page, 'local.reset', undefined, 'locked');
      await phone.start();
      await pin();
      const got = await must(page, 'log.read');
      expect(got.tags.locked === 2, `after the unlock: ${JSON.stringify(got)}`);
      const off = call(page, 'lock.set', { on: false });
      off.catch(() => {});
      await pin();
      expect((await off).ok, `lock off: ${JSON.stringify(await off)}`);
    } finally {
      await shell('locksettings clear --old 1234');
    }
  });

  await ctx.step('log.erase, local.reset (also with appends in the queue): no file; kept logs stay until then', async () => {
    await begin(page);
    await must(page, 'log.erase');
    await nothingLeft('log.erase');
    for (let i = 0; i < 10; i++) {
      await begin(page);
      const all = await Promise.all([append(page, 'q1', 50, 5000), append(page, 'q2', 50, 5000), call(page, 'local.reset'), append(page, 'late', 1, 10)]);
      expect(all[2].ok && all[3].error === 'wrong generation', `queued: ${JSON.stringify(all)}`);
      await nothingLeft('local.reset with appends in the queue');
    }
    await begin(page);
    await must(page, 'log.append', { gen: GEN, make: ['first-kept', 1, 100] });
    await must(page, 'log.begin', { gen: GEN, old: 'keep' });
    await must(page, 'log.append', { gen: GEN, make: ['second-kept', 1, 100] });
    expect((await call(page, 'local.reset', { keepLog: true })).ok, 'local.reset {keepLog}');
    await must(page, 'log.begin', { gen: GEN });
    await must(page, 'log.append', { gen: GEN, make: ['set-aside', 1, 100] });
    await must(page, 'log.begin', { gen: GEN, old: 'aside' });
    expect(await has('set-aside:'), 'the log set aside is gone before the new one is complete');
    await must(page, 'log.complete', { gen: GEN });
    expect(!(await has('set-aside:')), 'the log set aside is still there');
    expect((await must(page, 'log.info')).kept === 2 && (await has('first-kept:')) && (await has('second-kept:')), 'two kept logs');
    expect((await call(page, 'local.reset')).ok, 'local.reset');
    await nothingLeft('local.reset over kept logs');
    r.ok = true;
  });
}
