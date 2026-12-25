// Throwaway (med-4kmt.7), evidence only: the local database cannot be opened and nothing was deleted. All damage is made
// by hand with the app stopped. QA_PART: 1 what is shown, several starts, a reboot, a WebView update; 2 deleting from the
// page, the shell's wipe, the folder moved away, reading the files; 3 and 4 other kinds of damage. 5 to 7 = 2 to 4 on the
// newer WebView (run.sh installs it before the app for those).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { countIds, newManifest, readFolder } from '../leveldb-files.mjs';
import { call, expect, makePhone, PLAIN } from '../local-state-lib.mjs';

export const retry = false;
const TMP = process.env.RUNNER_TEMP || '/tmp';

export default async function cannotOpen(ctx) {
  const { shell, pkg, sleep, log, LOCAL_ORIGIN } = ctx;
  const part = Number(process.env.QA_PART || 1);
  const phone = makePhone(ctx);
  const dir = phone.leveldb;
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`);
  const adb = (...args) => execFileSync('adb', args, { timeout: 90_000, maxBuffer: 1 << 28 });
  const r = (ctx.results.cannotOpen = { part, api: await shell('getprop ro.build.version.sdk'), rows: [] });
  const row = (o) => { r.rows.push(o); log('ROW', JSON.stringify(o)); return o; };
  const guard = async (what, fn) => { try { return await fn(); } catch (e) { row({ what, testError: String(e?.message || e).split('\n')[0] }); return null; } };
  const files = async () => (await shell(`cd ${dir} 2>/dev/null && stat -c %n:%s * ; true`)).split(/\s+/).filter((x) => x && !/^LOG/.test(x)).join(' ') || 'no files';
  const others = () => shell(`ls /data/data/${pkg}/app_webview/Default/IndexedDB /data/data/${pkg}/no_backup 2>&1; true`);
  const engine = async () => [...new Set((adb('logcat', '-d', '-s', 'chromium').toString()).split('\n').filter((l) => /leveldb|indexed_?db/i.test(l)).slice(-40)
    .map((l) => l.replace(/^.*?(chromium|cr_\w+)\s*: /, '').replace(/^\[\d+:\d+:[\d/.:]+/, '[').trim().slice(0, 260)).filter(Boolean))];

  /** The first process and any the page asks for itself, up to a screen that stays. `begin` null: the app is already starting. */
  async function land(begin = phone.start) {
    if (begin) { await phone.stop(); await sleep(2000); await shell('logcat -c'); await begin(); }
    let title = 'nothing in 120 s'; let page = null; const t0 = Date.now();
    while (Date.now() - t0 < 120_000) {
      try {
        page = await ctx.attachPage();
        if (!page) throw new Error('no page');
        const got = await phone.outcome(page, 45_000);
        await sleep(1500);
        const again = await phone.outcome(page, 10_000);
        if (got === again && !/^Bringing/.test(got)) { title = got; break; }
      } catch (e) { log('land:', String(e?.message).split('\n')[0]); await sleep(1500); }
    }
    return { page, title, ms: Date.now() - t0 };
  }
  const cutLines = async () => (await shell(`run-as ${pkg} cat shared_prefs/diag.xml; true`)).replace(/&#10;/g, '\n').split('\n').filter((l) => /shell (log|manifest) cut|shell engine|can.t|unreadable/.test(l)).slice(-3).map((l) => l.replace(/^.*?shell/, 'shell').slice(0, 200));
  /** One start of the app: what is shown, how many records are there, what is on the disk after it. */
  async function start(where, begin, shot) {
    const { page, title, ms } = await land(begin);
    const o = { where, title, ms };
    if (title === 'app') o.records = await phone.stored(page).then((x) => x.filter((y) => base.has(y)).length).catch((e) => String(e.message).slice(0, 100));
    o.of = base.size;
    if (shot) await ctx.stableShot(`${part}-${shot}`);
    o.engine = await engine();
    o.files = await files();
    o.shell = await cutLines();
    o.state = await phone.onDisk();
    return { page, o };
  }
  /** The local origin without app code, in a process that has opened no database. */
  async function plain() {
    await phone.stop(); await sleep(2000); await shell('logcat -c');
    await phone.startHeld();
    return ctx.localPage(async (p) => {
      await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 60_000 });
      await p.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
    });
  }
  /** One call of the browser's own database interface: how it ended, 25 s at most. */
  const idb = (page, op, name) => page.evaluate(([o, n]) => new Promise((resolve) => {
    const t = performance.now(); const seen = [];
    const end = (x) => resolve(`${[...seen, x].join(' > ')} after ${Math.round(performance.now() - t)} ms`);
    setTimeout(() => end('no answer in 25 s'), 25_000);
    try {
      const q = indexedDB[o](...(n ? [n] : []));
      if (o === 'databases') q.then((l) => end(`list: ${l.map((d) => d.name).join() || 'empty'}`), (e) => end(`error ${e.name}: ${e.message}`));
      else {
        q.onblocked = () => seen.push('blocked');
        q.onsuccess = () => { if (o === 'open') q.result.close(); end('success'); };
        q.onerror = () => end(`error ${q.error?.name}: ${q.error?.message}`);
      }
    } catch (e) { end(`threw ${e.name}: ${e.message}`); }
  }), [op, name]);

  // The app with its records, as a normal life leaves it. Kept twice: as it is, and with 9 MB more so that there are tables.
  let page = await phone.seed();
  r.webview = await shell('dumpsys webviewupdate | grep "Current WebView package"');
  await phone.stop(); await sleep(1000);
  const KEEP = 'app_webview/Default/IndexedDB shared_prefs no_backup/log';
  await as(`mkdir -p files && tar cf files/qa-small.tar ${KEEP}`);
  page = await plain();
  await page.evaluate(async () => {
    const db = await new Promise((ok, no) => { const q = indexedDB.open('qa-filler'); q.onupgradeneeded = () => q.result.createObjectStore('x'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
    for (let i = 0; i < 400; i++) { // from 64 KB on a value goes to a file of its own
      const x = crypto.getRandomValues(new Uint8Array(32 * 1024));
      await new Promise((ok, no) => { const t = db.transaction('x', 'readwrite'); t.objectStore('x').put(x, i); t.oncomplete = ok; t.onerror = () => no(t.error); });
    }
    db.close();
  });
  await sleep(4000);
  const filled = await land();
  expect(filled.title === 'app', `with the filler: ${filled.title}`);
  await sleep(4000);
  await phone.stop(); await sleep(1000);
  await as(`tar cf files/qa-tables.tar ${KEEP}`);

  let base = new Set();
  let ids = [];
  const names = async () => (await shell(`ls ${dir}`)).split(/\s+/);
  /** The stopped app with its records again. */
  async function place(which = 'small', { log: ownLog = false } = {}) {
    await phone.stop(); await sleep(800);
    const root = `/data/data/${pkg}`;
    await shell(`rm -rf ${root}/app_webview/Default/IndexedDB ${root}/shared_prefs ${root}/no_backup/wg-aside-* ${root}/no_backup/log`);
    await as(`tar xf files/qa-${which}.tar`);
    if (!ownLog) await phone.noLog();
    const n = await names();
    const num = (ext) => n.filter((x) => x.endsWith(ext)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    return { manifest: n.find((x) => /^MANIFEST/.test(x)), log: num('.log').at(-1), tables: num('.ldb') };
  }
  const pull = (name) => {
    const to = join(TMP, `folder-${name}`); mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'x.tar'), adb('exec-out', `run-as ${pkg} tar cf - -C ${dir} .`));
    execFileSync('tar', ['xf', 'x.tar'], { cwd: to });
    return to;
  };
  const put = async (bytes, name) => {
    const local = join(TMP, 'put.bin'); writeFileSync(local, bytes);
    adb('push', local, '/data/local/tmp/put.bin');
    await shell(`cat /data/local/tmp/put.bin | run-as ${pkg} sh -c 'cat > ${dir}/${name}'`);
    expect((await shell(`stat -c %s ${dir}/${name}`)) === String(bytes.length), `${name} did not land`);
  };
  const gone = (name) => shell(`rm ${dir}/${name}`);

  await ctx.step('healthy: both sets open with every record', async () => {
    for (const which of ['small', 'tables']) {
      const { tables } = await place(which);
      expect(which === 'small' || tables.length > 1, `tables: ${await files()}`);
      const { page: p, title } = await land();
      expect(title === 'app', title);
      const now = await phone.stored(p);
      if (which === 'small') {
        base = new Set(now);
        ids = await p.evaluate(async () => { const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = no; }); const k = await new Promise((ok, no) => { const q = db.transaction('records').objectStore('records').getAllKeys(); q.onsuccess = () => ok(q.result); q.onerror = no; }); db.close(); return k.filter((x) => typeof x === 'string'); });
      }
      row({ what: `healthy ${which}`, records: now.filter((x) => base.has(x)).length, of: base.size, files: await files(), engine: await engine() });
    }
    expect(base.size > 0, 'no records');
  });

  const kind = part >= 5 ? part - 3 : part;
  if (kind === 1) await shownAndStarts();
  if (kind === 2) await waysOut();
  if (kind === 3) await kinds(['manifest-missing', 'manifest-empty', 'manifest-zeros', 'manifest-half', 'manifest-other-comparator', 'manifest-no-read', 'manifest-folder', 'current-missing', 'current-empty']);
  if (kind === 4) await kinds(['current-no-newline', 'current-letters', 'current-no-read', 'log-missing', 'log-no-read', 'lock-no-read', 'folder-no-write', 'folder-no-read', 'table-newest-missing', 'table-oldest-missing', 'table-no-read', 'table-empty']);

  async function shownAndStarts() {
    const f = await place('small', { log: true });
    await gone(f.manifest);
    row({ what: 'MANIFEST missing, the app\'s own log there', files: await files() });
    let last;
    for (let i = 1; i <= 4; i++) await guard(`start ${i}`, async () => { last = await start(`start ${i}`, undefined, i === 1 || i === 4 ? `start-${i}` : null); row(last.o); });
    for (let i = 1; i <= 2; i++) await guard(`Try again ${i}`, async () => {
      last.page = await ctx.attachPage(); // on WebView 113 the picture ends the older connection
      await last.page.locator('.wg-held button', { hasText: 'Try again' }).click();
      await sleep(4000);
      last = await start(`Try again ${i}`, null, i === 1 ? 'try-again' : null);
      row(last.o);
    });
    // A tapped reminder or link names a page of the app: is Today, or anything else, reachable?
    await guard('second screen part', async () => {
      last.page = await ctx.attachPage();
      await last.page.evaluate(() => document.querySelector('.wg-held')?.scrollTo(0, 1e6));
      await last.page.evaluate(() => window.scrollTo(0, 1e6));
      await ctx.stableShot(`${part}-bottom`);
      row({ what: 'Today behind the screen', today: await last.page.evaluate(() => ({ hash: location.href.replace(location.origin, ''), inert: [...document.body.children].filter((n) => n.inert).length, tabbar: !!document.querySelector('.wg-tabbar')?.closest('[inert]') })) });
    });
    await phone.stop();
    // From here the adb CLI: the reboot closes Playwright's device.
    const sh = (cmd) => { try { return execFileSync('adb', ['shell', cmd], { timeout: 60_000 }).toString().trim(); } catch { return ''; } };
    const screen = (name) => { const p = join(ctx.out, 'screenshots', `cannot-open-${part}-${name}.png`); writeFileSync(p, execFileSync('adb', ['exec-out', 'screencap', '-p'], { timeout: 60_000, maxBuffer: 1 << 26 })); };
    const cold = async (name) => {
      sh(`am force-stop ${pkg}`); await sleep(2000); sh('logcat -c');
      sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
      sh(`am start -W -n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true`);
      await sleep(45_000);
      screen(name);
      sh('uiautomator dump /sdcard/ui.xml');
      const texts = [...sh('cat /sdcard/ui.xml').matchAll(/ text="([^"]{4,})"/g)].map((m) => m[1]).slice(0, 8);
      const errors = [...new Set(sh('logcat -d | grep -iE "leveldb|indexed_db" | tail -n 20').split('\n').map((l) => l.replace(/^.*?chromium\s*: /, '').slice(0, 240)))];
      row({ where: name, texts, errors, files: sh(`cd ${dir} && stat -c %n:%s * | grep -v ^LOG`).split(/\s+/).join(' ') });
    };
    await guard('reboot', async () => {
      const uptime = sh('cut -d. -f1 /proc/uptime');
      execFileSync('adb', ['reboot'], { timeout: 60_000 });
      await sleep(20_000);
      for (const end = Date.now() + 240_000; sh('getprop sys.boot_completed') !== '1'; await sleep(3000)) expect(Date.now() < end, 'no boot');
      await sleep(20_000);
      try { execFileSync('adb', ['root'], { timeout: 30_000 }); } catch { /* seen below: no files listed */ }
      await sleep(5000);
      row({ what: 'rebooted', uptimeBefore: uptime, uptimeAfter: sh('cut -d. -f1 /proc/uptime') });
      await cold('after-reboot');
    });
    await guard('WebView update', async () => {
      expect(process.env.QA_WEBVIEW_APK, 'no newer WebView to install');
      const version = () => sh('dumpsys webviewupdate | grep "Current WebView package"');
      const before = version();
      execFileSync('adb', ['install', '-r', process.env.QA_WEBVIEW_APK], { timeout: 300_000 });
      sh('cmd webviewupdate set-webview-implementation com.android.webview'); await sleep(5000);
      row({ what: 'WebView updated', before, after: version() });
      await cold('after-update-1');
      await cold('after-update-2');
      // Control: the same newer WebView opens the undamaged folder.
      sh(`am force-stop ${pkg}`);
      const root = `/data/data/${pkg}`;
      sh(`rm -rf ${root}/app_webview/Default/IndexedDB ${root}/shared_prefs ${root}/no_backup/wg-aside-*`);
      sh(`run-as ${pkg} sh -c 'tar xf files/qa-small.tar'`);
      await cold('after-update-undamaged');
    });
  }

  async function deleteFromPage(what) {
    await guard(`${what}: delete from the page`, async () => {
      const p = await plain();
      const o = { what: `${what}: delete from the page` };
      o.records = await idb(p, 'deleteDatabase', 'medtracker-cloud');
      o.cache = await idb(p, 'deleteDatabase', 'MedTrackerDB');
      o.filesAfter = await files();
      o.open = await idb(p, 'open', 'qa-probe');
      o.databases = await idb(p, 'databases');
      o.recordsAgain = await idb(p, 'deleteDatabase', 'medtracker-cloud');
      o.engine = await engine();
      row(o);
      row((await start(`${what}: the app after it`)).o);
    });
  }

  async function waysOut() {
    const damage = async (o) => gone((await place('small', o)).manifest);
    await damage();
    await deleteFromPage('MANIFEST missing');
    // Healthy, as a control: the same calls work there.
    await place('small');
    await deleteFromPage('control, undamaged');

    // The shell's own wipe, through its real op: "Join and erase", asked for with the healthy app, the damage in between.
    const host = new URL(ctx.claimUrl).host;
    for (const damaged of [false, true]) await guard(`LocalWipe damaged=${damaged}`, async () => {
      await place('small', { log: true });
      const p = await plain();
      const left = await call(p, 'local.leave', { url: `https://${host}/claim#x=1`, erase: true }).catch((e) => ({ thrown: String(e.message).split('\n')[0] }));
      await sleep(6000);
      await phone.stop(); await sleep(1500);
      if (damaged) await gone((await names()).find((x) => /^MANIFEST/.test(x)));
      await shell('logcat -c');
      const o = { what: `LocalWipe.run, ${damaged ? 'MANIFEST missing' : 'control, undamaged'}`, left, before: await files() };
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      const q = await ctx.attachPage(); expect(q, 'no account page');
      await q.waitForURL((u) => u.host === host, { timeout: 30_000 });
      await q.waitForFunction(() => !!window.wgNative, null, { timeout: 30_000 });
      const erase = () => q.evaluate(() => new Promise((resolve) => {
        const t = performance.now(); const id = `qa-${Math.random()}`;
        window.wgNative.addEventListener('message', (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } if (m.id === id) resolve({ result: m.result, error: m.error, ms: Math.round(performance.now() - t) }); });
        window.wgNative.postMessage(JSON.stringify({ op: 'local.erase', args: { enrolled: true }, id }));
        setTimeout(() => resolve({ error: 'no answer in 40 s' }), 40_000);
      }));
      o.first = await erase(); o.afterFirst = await files(); o.engine = await engine();
      o.ownLog = await shell(`ls /data/data/${pkg}/no_backup/log 2>&1; true`);
      o.stateAfter = await phone.onDisk();
      if (damaged) { o.second = await erase(); o.afterSecond = await files(); }
      o.diag = (await shell(`run-as ${pkg} cat shared_prefs/diag.xml; true`)).replace(/&#10;/g, '\n').split('\n').filter((l) => /shell local erase|set aside/.test(l)).slice(-3).map((l) => l.slice(-60));
      row(o);
      row((await start(`LocalWipe ${damaged ? 'damaged' : 'control'}: the app without an account after it`, undefined, damaged ? 'after-wipe' : null)).o);
    });

    // The engine's own removal of an origin's storage, asked from outside the page (the shell has the like in WebStorage).
    await guard('engine clears the origin', async () => {
      await damage();
      const p = await plain();
      const cdp = await p.context().newCDPSession(p);
      const o = { what: 'Storage.clearDataForOrigin (DevTools), MANIFEST missing', before: await files() };
      o.answer = await Promise.race([cdp.send('Storage.clearDataForOrigin', { origin: LOCAL_ORIGIN, storageTypes: 'indexeddb' }).then(() => 'done'), sleep(25_000).then(() => 'no answer')]).catch((e) => `error ${e.message}`);
      await sleep(2000);
      o.after = await files();
      o.open = await idb(p, 'open', 'qa-probe');
      row(o);
      row((await start('engine cleared: the app after it')).o);
    });

    // What the shell does with a bad MANIFEST, done by hand here: the whole folder moved to no_backup.
    for (const ownLog of [true, false]) await guard(`moved away, own log ${ownLog}`, async () => {
      await damage({ log: ownLog });
      await as(`mv ${dir} no_backup/wg-aside-1.leveldb`);
      row((await start(`folder moved away by hand, the app's own log ${ownLog ? 'there' : 'not there'}`, undefined, `moved-${ownLog ? 'log' : 'no-log'}`)).o);
      row({ what: 'folders after it', others: await others() });
    });

    // What can be read: the files without the MANIFEST, then a new MANIFEST for them and the engine itself.
    for (const which of ['small', 'tables']) await guard(`read ${which}`, async () => {
      const f = await place(which);
      await gone(f.manifest);
      const to = pull(which);
      const got = readFolder(to);
      const o = { what: `files read without the MANIFEST, ${which}`, records: countIds(got.rows, ids), of: ids.length, keys: got.rows.size, tables: got.tables.length, logs: got.logs.length, errors: got.errors };
      row(o);
      await put(newManifest(got, { number: parseInt(f.manifest.split('-')[1], 10) }), f.manifest);
      row((await start(`a new MANIFEST made from the files, ${which}`, undefined, `rebuilt-${which}`)).o);
      row((await start(`the same, second start, ${which}`)).o);
    });
  }

  async function kinds(list) {
    for (const name of list) await guard(name, async () => {
      const f = await place(/^table|half|comparator/.test(name) ? 'tables' : 'small');
      const M = `${dir}/${f.manifest}`; const C = `${dir}/CURRENT`; const L = `${dir}/${f.log}`; const T = `${dir}/${f.tables.at(-1)}`;
      const size = Number(await shell(`stat -c %s ${M}`));
      await ({
        'manifest-missing': () => shell(`rm ${M}`),
        'manifest-empty': () => shell(`truncate -s 0 ${M}`),
        'manifest-zeros': () => put(Buffer.alloc(size), f.manifest),
        'manifest-half': () => shell(`truncate -s ${size >> 1} ${M}`),
        'manifest-other-comparator': () => put(newManifest(readFolder(pull('cmp')), { comparator: 'idb_cmp2' }), f.manifest),
        'manifest-no-read': () => shell(`chmod 000 ${M}`),
        'manifest-folder': async () => { await shell(`rm ${M}`); await as(`mkdir ${dir}/${f.manifest}`); },
        'current-missing': () => shell(`rm ${C}`),
        'current-empty': () => shell(`truncate -s 0 ${C}`),
        'current-no-newline': () => shell(`truncate -s -1 ${C}`),
        'current-letters': () => put(Buffer.from('xxxxxxxxxxxxxxx\n'), 'CURRENT'),
        'current-no-read': () => shell(`chmod 000 ${C}`),
        'log-missing': () => shell(`rm ${L}`),
        'log-no-read': () => shell(`chmod 000 ${L}`),
        'lock-no-read': () => shell(`chmod 000 ${dir}/LOCK`),
        'folder-no-write': () => shell(`chmod 500 ${dir}`),
        'folder-no-read': () => shell(`chmod 000 ${dir}`),
        'table-newest-missing': () => shell(`rm ${T}`),
        'table-oldest-missing': () => shell(`rm ${dir}/${f.tables[0]}`),
        'table-no-read': () => shell(`chmod 000 ${dir}/${f.tables[0]}`),
        'table-empty': () => shell(`truncate -s 0 ${dir}/${f.tables[0]}`),
      })[name]();
      row({ what: `${name}: made`, files: await files() });
      let o;
      for (let i = 1; i <= 2; i++) {
        ({ o } = await start(`${name}: start ${i}`, undefined, i === 1 ? name : null)); row(o);
        if (i === 1 && o.title === 'app') break;
      }
      if (/opened right now/.test(o.title)) await deleteFromPage(name);
    });
  }

  const broken = r.rows.filter((x) => x.testError);
  writeFileSync(join(ctx.out, 'cannot-open.jsonl'), r.rows.map((x) => JSON.stringify(x)).join('\n'));
  expect(!broken.length, `not complete: ${broken.map((x) => `${x.what}: ${x.testError}`).join(' | ').slice(0, 600)}`);
}
