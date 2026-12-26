// bd med-78aw: Android backup when the WebView keeps the local origin's database in SQLite (docs/android.md → Local mode
// backup). Save, back up (local transport), wipe, restore, open: the records must be in the app, and the shell's line must
// name the engine's folder. Needs the workflow's `webview_snapshot` (161), whose test config has the trial on; not in `all`.
import { call, expect, makePhone } from '../local-state-lib.mjs';
import { backup as backupPage, equal } from './file-backup.mjs';

export const retry = false;
const HOST = 'https_appassets.androidplatform.net_0';
const TRIAL = { on: '', off: '--disable-field-trial-config --disable-features=IdbSqliteOnDiskRollout,IdbSqliteBackingStore' };
const PARAMS = { cloud: 'is_encrypted=true', transfer: 'is_device_transfer=true' };
const FOLDER = { sqlite: HOST, leveldb: `${HOST}.indexeddb.leveldb` };

export default async function sqliteBackup(ctx) {
  const { shell, pkg, sleep, log } = ctx;
  const phone = makePhone(ctx);
  const r = (ctx.results.sqliteBackup = {});
  const flags = await shell('cat /data/local/tmp/webview-command-line');
  const trial = (mode) => shell(`echo '${flags} ${TRIAL[mode]}' > /data/local/tmp/webview-command-line`);
  const webView = async (p) => {
    await shell(`cmd webviewupdate set-webview-implementation ${p}`);
    await sleep(3000);
    const now = await shell('dumpsys webviewupdate | grep "Current WebView package"');
    expect(now.includes(p), `the WebView is ${now}`);
  };
  const vault = (page) => page.evaluate(async () => { await window.MedTrackerCloudReady; return window.CloudVault.exportAll(); }).then(JSON.parse);
  const folders = async () => (await shell(`ls /data/data/${pkg}/app_webview/Default/IndexedDB 2>/dev/null; true`)).split(/\s+/).filter(Boolean);
  /** What the app itself shows and holds, and the engine the shell found at this start. */
  const look = async (name) => {
    const page = await phone.open(false);
    let res;
    for (let i = 1; !res; i++) {
      try {
        const outcome = await phone.outcome(page);
        const rows = await phone.stored(page);
        const meds = await page.evaluate(async () => JSON.stringify(await window.apiCall('/api/medications')));
        const content = await vault(page);
        res = { ua: (await page.evaluate(() => navigator.userAgent)).match(/Chrome\/[\d.]+/)[0], outcome, rows: rows.length, inApp: meds.includes(name) };
        Object.defineProperty(res, 'content', { value: content }); // not in the log
      } catch (e) {
        // The first start of an installation reloads itself once.
        if (i >= 4 || !/context was destroyed/.test(String(e?.message))) throw e;
        await sleep(1000);
      }
    }
    await sleep(1000);
    await phone.stop();
    const diag = await shell(`cat /data/data/${pkg}/shared_prefs/diag.xml`);
    return Object.assign(res, { folders: await folders(), engine: (diag.match(/shell engine \w+ webview=[\w.]+/g) || []).at(-1) });
  };
  /** A new store with the golden vault and one medicine of our own, backed up while the app is open. */
  const saveAndBackUp = async (name, engine, how) => {
    const page = await phone.seed();
    await page.evaluate((n) => window.apiCall('/api/medications', 'POST', { name: n, dosage: '5mg', schedule: JSON.stringify({ type: 'as_needed' }) }), name);
    await sleep(2000);
    const rows = (await phone.stored(page)).length;
    const content = await vault(page);
    const now = await folders();
    expect(now.join() === FOLDER[engine], `the new store is in ${now}`);
    await shell(`settings put secure backup_local_transport_parameters '${PARAMS[how]}'`);
    const said = await shell(`timeout 150 bmgr backupnow ${pkg}`);
    expect(/Package \S+ with result: Success/.test(said.replace('@pm@ with result: Success', '')), `backupnow: ${said}`);
    return { name, rows, content };
  };
  const restore = async () => {
    await shell(`pm clear ${pkg}`);
    expect((await folders()).length === 0, 'the wipe left a database');
    const said = await shell(`timeout 150 bmgr restore 1 ${pkg}`);
    expect(/restoreFinished: 0/.test(said), `restore: ${said}`);
    await phone.grant();
  };
  const row = (name, fn) => ctx.step(name, async () => {
    try { r[name] = await fn(); } catch (e) { await ctx.shot('failed').catch(() => {}); throw e; } // before the finally below ends the app
    log(`ROW ${name}`, JSON.stringify(r[name]));
    return r[name];
  });
  const back = async (set, engine) => {
    await restore();
    const res = await look(set.name);
    const ok = res.outcome === 'app' && res.inApp && res.rows >= set.rows && res.ua.startsWith('Chrome/161.')
      && res.folders.join() === FOLDER[engine] && (res.engine || '').startsWith(`shell engine ${engine} webview=161.`);
    expect(ok, `wanted ${set.rows} rows from ${engine}: ${JSON.stringify(res)}`);
    equal(res.content, set.content, 'after the restore');
    return { saved: set.rows, ...res };
  };

  await shell('bmgr enable true');
  await shell('bmgr transport com.android.localtransport/.LocalTransport');
  try {
    await webView('com.android.webview');
    let set;
    await trial('on');
    await row('SQLite, transfer → trial on', async () => back(await saveAndBackUp('QA transfer', 'sqlite', 'transfer'), 'sqlite'));
    await row('SQLite, cloud → trial on', async () => back(set = await saveAndBackUp('QA cloud', 'sqlite', 'cloud'), 'sqlite'));
    await trial('off');
    await row('SQLite, cloud → trial off', () => back(set, 'sqlite'));
    // The accepted limit: a WebView that does not know the SQLite folder starts empty, and the shell's line shows it.
    await row('SQLite, cloud → the image\'s WebView (API 34: 113)', async () => {
      await webView('com.google.android.webview');
      await restore();
      const first = await look(set.name);
      expect(first.outcome === 'app' && !first.inApp && / sqlite webview=1[123]\d\./.test(first.engine), `first start: ${JSON.stringify(first)}`);
      const second = await look(set.name);
      expect(second.outcome === 'app' && / both webview=1[123]\d\./.test(second.engine), `second start: ${JSON.stringify(second)}`);
      await webView('com.android.webview');
      const updated = await look(set.name);
      expect(updated.outcome === 'app' && !updated.inApp && updated.folders.join() === FOLDER.leveldb, `after the update to 161: ${JSON.stringify(updated)}`);
      return { first, second, updated };
    });
    // Records this WebView never showed go with an erase, and are in no later backup.
    const unread = async () => {
      await webView('com.google.android.webview');
      await restore();
      const seen = await look(set.name);
      expect(!seen.inApp && seen.folders.includes(HOST), `before the erase: ${JSON.stringify(seen)}`);
      const page = await phone.open(false);
      await phone.outcome(page);
      return page;
    };
    const goneAndNotBackedUp = async (kept = [FOLDER.leveldb]) => {
      const left = await folders();
      expect(left.join() === kept.join(), `after the erase: ${left}`);
      const said = await shell(`timeout 150 bmgr backupnow ${pkg}`);
      expect(new RegExp(`Package ${pkg} with result: Success`).test(said), `backupnow: ${said}`);
      const files = (await shell(`find /data /cache -path '*${pkg}*' -type f 2>/dev/null | grep -i -e localtransport -e /backup/; true`)).split('\n').filter(Boolean);
      expect(files.length > 0, 'no backup file');
      let entries;
      for (const f of files) { // the same one under /data/data and /data/user/0
        entries = (await shell(`tar -tf '${f}'`)).split('\n').filter(Boolean);
        // The LevelDB folder is new since the restore, so this is the backup made just now. Without one the older backup still had the SQLite folder.
        expect(entries.some((e) => e.endsWith(`/${FOLDER.leveldb}/CURRENT`)) === kept.includes(FOLDER.leveldb), `${f}: not the new backup: ${entries}`);
        expect(!entries.some((e) => new RegExp(`/${HOST}(/|$)`).test(e)), `${f}: in the next backup: ${entries}`);
      }
      return { left, files, entries };
    };
    await row('unread SQLite, Erase', async () => {
      const page = await unread();
      // An app that found no records starts with its first-run screens.
      const over = page.locator('#wg-firstrun-overlay');
      const firstRun = await over.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
      if (firstRun) {
        await page.locator('[data-firstrun-action="skip-all"]').click();
        await page.waitForFunction(() => !document.getElementById('wg-firstrun-overlay') || !!document.querySelector('[data-firstrun-action="not-now"]'), null, { timeout: 15_000 });
        if (await page.locator('[data-firstrun-action="not-now"]').isVisible()) await page.locator('[data-firstrun-action="not-now"]').click();
        await over.waitFor({ state: 'hidden' });
      }
      await backupPage(page);
      await page.click('#importexport-local-erase-btn');
      await page.locator('.mt-confirm-modal__input').fill('ERASE');
      const before = await folders();
      expect(before.includes(HOST), `gone before the erase: ${before}`);
      const again = page.waitForEvent('load', { timeout: 120_000 });
      await page.click('.mt-confirm-modal__confirm');
      await again;
      await sleep(5000);
      return { firstRun, before, ...(await goneAndNotBackedUp()) };
    });
    await webView('com.android.webview');
    await trial('on');
    set = await saveAndBackUp('QA join', 'sqlite', 'cloud');
    // Through the ops: this WebView has no passkeys to join an account with. The dialog itself: invite-link.mjs.
    await row('unread SQLite, Join and erase', async () => {
      const page = await unread();
      const host = new URL(ctx.claimUrl).host;
      await call(page, 'local.leave', { url: `https://${host}/claim#QaSlot_1-x.QaTk_2-y`, erase: true }).catch(() => {}); // the page goes away
      await sleep(4000);
      const account = await ctx.attachPage();
      await account.waitForURL((u) => u.host === host, { timeout: 30_000 });
      await account.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 30_000 });
      const before = await folders();
      expect(before.includes(HOST), `gone before the erase: ${before}`);
      const res = await call(account, 'local.erase', { enrolled: true });
      expect(res.ok && res.result === true, `local.erase: ${JSON.stringify(res)}`);
      // No database at all, only an empty folder: without anything to back up the old backup would stay (bd med-4kmt.34).
      return { before, ...(await goneAndNotBackedUp([`${HOST}.indexeddb.blob`])) };
    });
    await webView('com.android.webview');
    await trial('off');
    await row('LevelDB, transfer → trial off', async () => back(await saveAndBackUp('QA leveldb transfer', 'leveldb', 'transfer'), 'leveldb'));
    await row('LevelDB, cloud → trial off', async () => back(set = await saveAndBackUp('QA leveldb', 'leveldb', 'cloud'), 'leveldb'));
    await trial('on');
    await row('LevelDB, cloud → trial on', () => back(set, 'leveldb'));
  } finally {
    await shell(`echo '${flags}' > /data/local/tmp/webview-command-line`);
    await shell('cmd webviewupdate set-webview-implementation com.android.webview; true');
  }
}
