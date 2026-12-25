// own-log's parts with the real page (bd med-4kmt.14.3, web/cloud/js/local-log.js) on the real shell
// (bd med-4kmt.14.1): the records are saved through the app's own API, never sent to the log by the test.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, expect, makePhone } from './local-state-lib.mjs';

const MARK = 'QA-PAIR'; // in the notes of every reading the test saves
const MANY = 12_000; // some 300 characters each: below the log's max
const FILL_KILLS = 3;

/** Log against store, row by row as text: { same, why, rows, waiting, marked, gen }. Any page of the local origin. */
const inspect = (page) => page.evaluate(async (mark) => {
  const raw = (op) => new Promise((resolve) => {
    const id = `qa-${Math.random()}`;
    const on = (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== id) return;
      window.wgNative.removeEventListener('message', on);
      resolve(m);
    };
    window.wgNative.addEventListener('message', on);
    window.wgNative.postMessage(JSON.stringify({ op, id }));
    setTimeout(() => resolve({ error: 'timeout' }), 30_000);
  });
  const log = await raw('log.read');
  const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
  const get = (q) => new Promise((ok, no) => { q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
  let rows, gen, waiting, filled;
  try {
    const tx = db.transaction(['records', 'device']);
    [rows, gen, waiting, filled] = await Promise.all([
      get(tx.objectStore('records').getAll()), get(tx.objectStore('device').get('logGen')),
      get(tx.objectStore('device').count(IDBKeyRange.bound(['logWait'], ['logWait', []]))),
      get(tx.objectStore('device').get('logFilled')),
    ]);
  } finally { db.close(); }
  const store = new Set(rows.map((r) => JSON.stringify(r)));
  const out = { rows: rows.length, waiting, gen, filled: filled === gen, marked: rows.filter((r) => !r.deleted && String(r.notes).includes(mark)).map((r) => r.notes) };
  if (log.error != null) return { ...out, same: false, why: log.error };
  const inLog = new Set(log.result.rows);
  const missing = [...store].filter((b) => !inLog.has(b)).length;
  const extra = [...inLog].filter((b) => !store.has(b)).length;
  out.markedInLog = log.result.rows.filter((b) => b.includes(mark)).length;
  const same = !missing && !extra && !waiting && log.result.gen === gen && log.result.rows.length === rows.length;
  return { ...out, same, why: `missing ${missing}, extra ${extra}, in the log ${log.result.rows.length}, same generation ${log.result.gen === gen}` };
}, MARK);

export function makePair(ctx) {
  const { shell, pkg, sleep, log } = ctx;
  const phone = makePhone(ctx);
  const root = `/data/data/${pkg}/no_backup/log`;
  const dir = `${root}/appassets.androidplatform.net`;
  const file = `${dir}/active`;
  const diag = () => shell(`cat /data/data/${pkg}/shared_prefs/diag.xml 2>/dev/null; true`);
  /** How often `text` stands in the store's files. IndexedDB keeps keys as UTF-16. */
  const inStoreFiles = async (text) => Number(await shell(`cat ${phone.leveldb}/* 2>/dev/null | tr -d '\\000' | grep -ac ${text}; true`));

  /** How often the mark stands in the log's files. Split at the zero bytes: own-log.mjs, `has`. */
  const inLogFiles = async () => Number(await shell(`cat ${root}/*/* 2>/dev/null | tr '\\000' '\\n' | grep -ac ${MARK}; true`));

  /** The page has sent everything: log and store hold the same. The app still writes at a start, so it is asked until then. */
  const settled = async (page, where, ms = 90_000) => {
    const from = Date.now();
    let got;
    do {
      got = await inspect(page);
      if (got.same) return { ...got, ms: Date.now() - from };
      await sleep(500);
    } while (Date.now() - from < ms);
    throw new Error(`${where}: log and store differ: ${JSON.stringify({ ...got, marked: got.marked.length })}`);
  };
  const api = (page, path, method, body) => page.evaluate(([p, m, b]) => window.apiCall(p, m, b), [path, method, body]);
  const save = (page, note) => api(page, '/api/bp', 'POST', { measured_at: new Date().toISOString(), systolic: 121, diastolic: 79, pulse: 60, notes: `${MARK} ${note}` });
  /** Counts the page's log calls from here on. */
  const watch = (page) => page.evaluate(() => {
    const n = window.LocalNotifications.__native;
    const real = n.call.bind(n);
    window.__qaLogCalls = [];
    n.call = (op, args) => { if (op.startsWith('log.')) window.__qaLogCalls.push(op); return real(op, args); };
  });
  const calls = (page) => page.evaluate(() => window.__qaLogCalls);
  const start = async (where) => { await phone.stop(); return phone.openTo('app', where); };
  /**
   * The store's generation, read with the app's page held at its start; the app is stopped again. `next`: that
   * generation is written over it. `large`: true puts a row in the store that is over the log's max, so a new log
   * never gets complete (local-log.js); false makes the same row small, and the log can.
   */
  const heldStore = async ({ next, large } = {}) => {
    const held = makePhone(ctx);
    held.start = held.startHeld;
    await phone.stop();
    const page = await held.open();
    const gen = await page.evaluate(async ([to, size]) => {
      const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
      try {
        return await new Promise((ok, no) => {
          const tx = db.transaction(['records', 'device'], 'readwrite');
          const had = tx.objectStore('device').get('logGen');
          if (to) tx.objectStore('device').put(to, 'logGen');
          if (size) tx.objectStore('records').put({ recordId: 'qa-large', recordType: 'qa-large', clientTs: 1_700_000_000_000, deleted: false, text: 'x'.repeat(size) });
          tx.oncomplete = () => ok(had.result);
          tx.onabort = () => no(tx.error);
        });
      } finally { db.close(); }
    }, [next, large === undefined ? 0 : large ? 5_000_001 : 10]);
    await phone.stop();
    return gen;
  };
  const kill = async () => shell(`kill -9 $(pidof ${pkg})`);

  async function pair() {
    const r = (ctx.results.ownLogPair = {});
    await shell(`pm clear ${pkg}`);
    await phone.grant();

    let page = await ctx.step('page and shell: a new install; saves, edits, deletes; the same in log and store after each start', async () => {
      let p = await phone.openTo('app', 'a new install');
      r.fresh = [await settled(p, 'a new install')];
      await watch(p);
      const ids = [];
      for (let i = 0; i < 6; i++) ids.push((await save(p, `r${i}`)).id);
      await api(p, `/api/bp/${ids[1]}`, 'PUT', { measured_at: new Date().toISOString(), systolic: 131, diastolic: 81, pulse: 61, notes: `${MARK} r1 edited` });
      await api(p, `/api/bp/${ids[2]}`, 'DELETE');
      const now = await settled(p, 'after the saves');
      const want = ['r0', 'r1 edited', 'r3', 'r4', 'r5'].map((n) => `${MARK} ${n}`).join();
      expect([...now.marked].sort().join() === want, `the store after a save, an edit and a delete: ${now.marked}`);
      expect((await calls(p)).includes('log.append'), 'the page sent no log.append (nothing was tested)');
      expect((await inStoreFiles('logGen')) > 0, 'the store\'s files do not show logGen (the release check would prove nothing)');
      for (let i = 0; i < 4; i++) {
        await save(p, `k${i}`);
        await (i % 2 ? kill() : phone.stop()); // right after the save's answer: it may still wait
        p = await start(`start ${i}`);
        const got = await settled(p, `start ${i}`);
        expect(got.gen === now.gen, `start ${i}: a new log was begun`);
        expect(got.marked.includes(`${MARK} k${i}`), `start ${i}: the last save is not in the store`);
        r.fresh.push(got);
      }
      r.fresh = r.fresh.map(({ rows, ms }) => ({ rows, ms }));
      return p;
    });

    page = await ctx.step(`page and shell: a store of ${MANY} from before, the fill killed ${FILL_KILLS} times`, async () => {
      await phone.stop();
      let p = await phone.open(); // the document without app code
      await p.evaluate(async ([n, mark]) => {
        const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
        await new Promise((ok, no) => {
          const tx = db.transaction(['records', 'device'], 'readwrite');
          tx.oncomplete = ok;
          tx.onabort = () => no(tx.error);
          const device = tx.objectStore('device');
          for (const key of ['logGen', 'logKeep', 'logFilled', IDBKeyRange.bound(['logWait'], ['logWait', []])]) device.delete(key);
          const store = tx.objectStore('records');
          store.getAll().onsuccess = (e) => {
            const one = e.target.result.find((x) => !x.deleted && String(x.notes).includes(mark));
            for (let i = 0; i < n; i++) store.put({ ...one, recordId: `qa-old-${i}`, clientTs: one.clientTs - i, measured_at: new Date(Date.now() - i * 3_600_000).toISOString(), notes: `${mark} old ${i}` });
          };
        });
        db.close();
      }, [MANY, MARK]);
      const erased = await call(p, 'log.erase');
      expect(erased.ok, `log.erase: ${JSON.stringify(erased)}`);
      await phone.stop();
      r.fillKills = [];
      for (let i = 0; i < FILL_KILLS; i++) {
        await sleep(2000);
        // On the phone, so it is quick enough: a new file (its inode), some of the fill in it, then the kill.
        const killed = shell(`old=$(stat -c %i ${file} 2>/dev/null); for i in $(seq 1200); do set -- $(stat -c '%i %s' ${file} 2>/dev/null); if [ -n "$2" ] && [ "$1" != "$old" ] && [ "$2" -gt ${300_000 * (i + 1)} ]; then kill -9 $(pidof ${pkg}); echo "$2" $(ls ${dir}); exit; fi; sleep 0.05; done; echo timeout`);
        await Promise.all([killed, phone.start().catch(() => {})]);
        r.fillKills.push(await killed);
      }
      expect(r.fillKills.some((k) => /^\d/.test(k) && !k.includes('complete-')), `no kill met an unfinished fill: ${r.fillKills}`);
      p = await start('after the killed fills');
      await save(p, 'during the fill');
      const got = await settled(p, 'after the killed fills', 180_000);
      expect(got.rows > MANY && got.marked.includes(`${MARK} during the fill`), `rows ${got.rows}`);
      p = await start('after the fill');
      const again = await settled(p, 'after the fill');
      expect(again.gen === got.gen, 'a complete log was begun again');
      r.fill = { rows: got.rows, ms: got.ms, nextStartMs: again.ms };
      return p;
    });

    const sha = async (name) => (await shell(`sha256sum ${dir}/${name}`)).split(' ')[0];
    const names = async (start) => (await shell(`ls ${dir}`)).split(/\s+/).filter((n) => n.startsWith(start));
    /** Eight zero bytes in the middle of the log, the app stopped. Resolves to what the file is now. */
    const damage = async () => {
      await phone.stop();
      const half = Math.floor(Number(await shell(`stat -c %s ${file}`)) / 2);
      const whole = await sha('active');
      await shell(`dd if=/dev/zero of=${file} bs=1 seek=${half} count=8 conv=notrunc 2>/dev/null`);
      const now = await sha('active');
      expect(now !== whole, 'the log was not damaged (nothing would be tested)');
      return now;
    };

    /** With the large row in the store: the new log has as many entries as the store has other rows, and stays not complete. What is in them: `settled`, later. */
    const allButLarge = async (where) => {
      let got, info;
      for (const end = Date.now() + 180_000; Date.now() < end; await sleep(500)) {
        got = await inspect(page);
        info = (await call(page, 'log.info')).result;
        if (got.filled && got.waiting === 1 && info?.gen === got.gen && !info.complete && !info.damaged && info.entries === got.rows - 1) return got;
      }
      throw new Error(`${where}: not filled but for the large row: ${JSON.stringify({ ...got, marked: got.marked.length, info })}`);
    };

    await ctx.step('page and shell: the store\'s own log, damaged: set aside whole until the new one is complete', async () => {
      const before = await damage();
      const gen = await heldStore({ large: true });
      const whole = async (where) => {
        const [aside, ...more] = await names('aside-');
        expect(aside && !more.length && (await sha(aside)) === before, `${where}: the damaged log is not set aside byte for byte: ${await shell(`ls ${dir}`)}`);
      };
      await sleep(2000);
      // Killed in the new log's fill: a live process, some of the rows there, not all.
      // The set-aside file is looked for first: from then on `active` is the new log, not the old one just before its rename (run 51700337874).
      const killed = shell(`for i in $(seq 1200); do if ls ${dir} | grep -q '^aside-' && n=$(stat -c %s ${file} 2>/dev/null) && [ "\${n:-0}" -gt 300000 ]; then p=$(pidof ${pkg}) && kill -9 $p && echo killed; exit; fi; sleep 0.05; done; echo timeout`);
      await Promise.all([killed, phone.start().catch(() => {})]);
      expect((await killed) === 'killed', `not killed in the fill: ${await killed}`);
      const [filled, old] = (await shell(`stat -c %s ${file} ${dir}/aside-*`)).split(/\s+/).map(Number);
      expect(filled > 300_000 && filled < old / 2, `the fill was not under way at the kill: ${filled} of ${old}`);
      await whole('after the kill');
      page = await start('after the kill');
      // Meanwhile a save must reach the store and the new log.
      const { id } = await save(page, 'damaged');
      await api(page, `/api/bp/${id}`, 'PUT', { measured_at: new Date().toISOString(), systolic: 141, diastolic: 91, pulse: 61, notes: `${MARK} damaged edited` });
      for (const where of ['filled but for one row', 'the same after another start']) {
        const got = await allButLarge(where);
        expect(got.gen !== gen && got.rows > MANY && got.marked.includes(`${MARK} damaged edited`), `${where}: rows ${got.rows}, the same generation ${got.gen === gen}`);
        await whole(where);
        page = await start(where);
      }
      await allButLarge('before the last row');
      await whole('before the last row');
      await heldStore({ large: false });
      page = await start('the last row fits');
      await settled(page, 'the last row fits', 180_000);
      expect(!(await names('aside-')).length && !(await names('keep-')).length && !(await names('damaged-')).length, `left beside the complete log: ${await shell(`ls ${dir}`)}`);
    });

    await ctx.step('page and shell: another store\'s log, damaged: kept whole beside the new one, for good', async () => {
      const before = await damage();
      await heldStore({ next: 'qa-another-store' });
      page = await start('another store\'s damaged log');
      for (let i = 0; i < 2; i++) {
        const got = await settled(page, `beside a kept log, start ${i}`, 180_000);
        expect(got.rows > MANY && got.marked.includes(`${MARK} damaged edited`), `rows ${got.rows}`);
        const [kept, ...more] = await names('keep-');
        expect(kept && !more.length && (await sha(kept)) === before, `start ${i}: the damaged log is not kept as it was: ${kept} ${more}`);
        page = await start('beside a kept log');
      }
      expect((await diag()).includes('app log: damaged'), 'no line in the diagnostic log');
    });

    const nothingBack = async (where) => {
      expect((await inLogFiles()) === 0,`${where}: old records in the log's files`);
      for (let i = 0; i < 2; i++) {
        page = await start(`${where}, start ${i}`);
        const got = await settled(page, `${where}, start ${i}`);
        expect(!got.marked.length && !got.markedInLog, `${where}, start ${i}: records are back: ${got.marked.length} in the store, ${got.markedInLog} in the log`);
      }
    };

    await ctx.step('page and shell: Erase data on this phone, over a kept log and one set aside, and over a whole one: nothing comes back', async () => {
      for (const what of ['damaged', 'whole']) {
        if (what === 'damaged') {
          await damage();
          await heldStore({ large: true });
          page = await start('to be erased');
          await allButLarge('to be erased'); // so nothing but the erase can take the one set aside away
          expect((await names('aside-')).length === 1 && (await names('keep-')).length === 1, `the erase would not meet both: ${await shell(`ls ${dir}`)}`);
        } else {
          await save(page, 'to be erased');
          await settled(page, 'before the erase');
        }
        await page.evaluate(() => { window.CloudVault.eraseDevice(); }); // ends in its own reload
        for (let i = 0; i < 40 && (await inLogFiles()) > 0; i++) await sleep(1000);
        await sleep(5000); // the rest of the erase and its reload
        await nothingBack(`erased over a ${what} log`);
      }
    });

    await ctx.step('page and shell: Join and erase: an account page has no log op; the log goes, nothing comes back', async () => {
      if (!ctx.claimUrl) throw new Error('QA_CLAIM_URL unset (no local cloud)');
      const { host } = new URL(ctx.claimUrl);
      const on = async (test) => {
        await sleep(2000);
        const p = await ctx.attachPage();
        if (!p) throw new Error('no WebView page');
        await p.waitForURL(test, { timeout: 60_000 });
        await sleep(3000); // / → /unlock may still be redirecting
        return p;
      };
      await save(page, 'before joining');
      await settled(page, 'before joining');
      await phone.stop();
      page = await phone.open();
      await call(page, 'local.leave', { url: `https://${host}/claim#QaSlot_1-x.QaTk_2-y`, erase: true });
      let p = await on((u) => u.host === host);
      expect((await inLogFiles()) > 0,'leaving local mode deleted the log');
      const ops = await call(p, 'shell.ops');
      expect(ops.ok && !ops.result.some((o) => o.startsWith('log.')), `an account page lists a log op: ${JSON.stringify(ops)}`);
      for (const op of ['log.append', 'log.begin', 'log.complete', 'log.erase', 'log.info', 'log.read']) {
        const res = await call(p, op, { gen: 'qa-generation-1', rows: [] });
        expect(res.error === `unsupported: ${op}`, `${op} from an account page: ${JSON.stringify(res)}`);
      }
      const erased = await call(p, 'local.erase', { enrolled: true });
      expect(erased.result === true, `local.erase: ${JSON.stringify(erased)}`);
      expect((await shell(`find ${root} -type f 2>/dev/null; true`)) === '', 'Join and erase left a file of the log');
      await call(p, 'account.leave', { then: 'local', forget: true });
      p = await on((u) => u.href.startsWith(`${ctx.LOCAL_ORIGIN}/`));
      await nothingBack('Join and erase');
      r.ok = true;
    });
    log('pair', JSON.stringify(r));
  }

  /** The workflow's own release build, signed with a throwaway key: no op, no directory, and the page keeps no list. Replaces the app. */
  const release = () => ctx.step('the release build: the page starts and saves as before, no log, no directory, no waiting list', async () => {
    writeFileSync(join(ctx.out, 'diag-debug-build.xml'), await diag());
    const apks = 'android/app/build/outputs/apk/release';
    const tools = join(process.env.ANDROID_HOME, 'build-tools');
    const tmp = mkdtempSync(join(tmpdir(), 'own-log-'));
    const [key, signed] = [join(tmp, 'key'), join(tmp, 'release.apk')];
    execFileSync('keytool', ['-genkeypair', '-keystore', key, '-storepass', 'android', '-keypass', 'android', '-alias', 'qa', '-keyalg', 'RSA', '-validity', '2', '-dname', 'CN=qa']);
    execFileSync(join(tools, readdirSync(tools).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1), 'apksigner'), ['sign', '--ks', key, '--ks-pass', 'pass:android',
      '--out', signed, join(apks, readdirSync(apks).find((f) => f.endsWith('.apk')))]);
    execFileSync('adb', ['uninstall', pkg]);
    execFileSync('adb', ['install', signed]);
    await phone.grant();
    for (let i = 0; i < 2; i++) {
      await phone.stop();
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      for (let n = 0; n < 60 && !(await inStoreFiles('ledgercut')); n++) await sleep(1000);
      await sleep(8000);
      await ctx.shot(`release-build-${i}`);
    }
    // Not debuggable: nothing can ask its page, so its files tell.
    expect(!(await shell(`dumpsys package ${pkg} | grep -m1 flags=; true`)).includes('DEBUGGABLE'), 'this is not the release build');
    expect((await inStoreFiles('ledgercut')) > 0, 'the page wrote no record (nothing was tested)');
    expect((await inStoreFiles('logGen')) === 0 && (await inStoreFiles('logWait')) === 0, 'the page keeps a list for the log');
    expect((await shell(`ls -d ${root} 2>/dev/null; true`)) === '', 'a directory of the log');
    expect(!(await diag()).includes('app log'), 'a diagnostic line about the log');
  });

  return { pair, release };
}
