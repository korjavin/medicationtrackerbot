// The parts local-state and the three local-lost scenarios share (bd med-4kmt.5): the raw bridge,
// the phone's own reminder list and alarms, losing the database, the loss screen of med-4kmt.2 and
// a restore through its real button and Android's file picker.
import { gunzipSync } from 'node:zlib';
import { backup, content } from './scenarios/file-backup.mjs';

/** A document of the local origin without app code: nothing answers for the shell there. */
export const PLAIN = '/qa/scenes.json';
export const expect = (cond, what) => { if (!cond) throw new Error(what); };
export const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

/** A raw bridge round trip; `at` is the page's clock when the answer arrived. */
export const call = (page, op, args, ms = 10_000) => page.evaluate(([o, a, limit]) => new Promise((resolve) => {
  const b = window.wgNative;
  if (!b) return resolve({ ok: false, error: 'no bridge' });
  const id = `qa-${Math.random()}`;
  const on = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id !== id) return;
    b.removeEventListener('message', on);
    resolve({ at: Date.now(), ...(m.error != null ? { ok: false, error: m.error } : { ok: true, result: m.result }) });
  };
  b.addEventListener('message', on);
  b.postMessage(JSON.stringify({ op: o, args: a, id }));
  setTimeout(() => resolve({ ok: false, error: 'timeout' }), limit);
}), [op, args, ms]);

export function makePhone(ctx) {
  const { shell, pkg, sleep, LOCAL_ORIGIN } = ctx;
  const idb = `/data/data/${pkg}/app_webview/Default/IndexedDB`;
  const phone = {
    leveldb: `${idb}/https_appassets.androidplatform.net_0.indexeddb.leveldb`,
    start: () => shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true`),
    /**
     * As after the third automatic restart in a row (AppRestart.kt): the app's page stops at "can't be opened"
     * before it opens the store, so it neither reads nor changes the app's log.
     */
    startHeld: () => shell(`read up rest < /proc/uptime; am start -W -n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true --ei wgRestarts 3 --el wgRestartAt $(echo $up | tr -d .)0`),
    stop: () => shell(`am force-stop ${pkg}`),
    /** The app started on the local home; with `plain`, moved on to the document without app code. */
    async open(plain = true) {
      await sleep(2000); // the dead process's devtools socket must go before attaching
      await phone.start();
      return ctx.localPage(async (p) => {
        await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 60_000 });
        if (plain) await p.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
      }, async () => { await phone.stop(); await sleep(2000); await phone.start(); });
    },
    async state(page, args) {
      const res = await call(page, 'local.state', args);
      expect(res.ok, `local.state ${JSON.stringify(args)}: ${JSON.stringify(res)}`);
      return res.result.state;
    },
    /** The state as stored. Asking the op instead would arm the reminders by itself when it is lost. */
    onDisk: async () => (/name="state">([^<]*)</.exec(await shell(`run-as ${pkg} cat shared_prefs/wg_local_state.xml 2>/dev/null; true`)) || [])[1],
    async waitDisk(want, ms = 15_000) {
      for (const end = Date.now() + ms; Date.now() < end && (await phone.onDisk()) !== want;) await sleep(500);
      expect((await phone.onDisk()) === want, `the stored state is ${await phone.onDisk()}, not ${want}`);
    },
    now: async () => Number(await shell('date +%s')),
    /** Our pending alarms' trigger times, s. */
    alarms: async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"; true`))
      .split('\n').filter(Boolean).map((l) => Math.round(Number((l.match(/origWhen (\d+)/) || [])[1]) / 1000)),
    /** The stored reminder rows, verbatim (device-protected prefs; adb root, run.sh). */
    rows: async () => (/name="rows">([^<]*)</.exec(await shell(`cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml; true`)) || [])[1] || '',
    posted: async (text) => (await shell('dumpsys notification --noredact')).includes(text),
    /** One reminder `inSec` from now, scheduled through the shell from the plain document. */
    async remind(page, body, inSec) {
      const at = (await phone.now()) + inSec;
      const res = await call(page, 'notifications.schedule', { items: [{ fireAtUnix: at, title: 'Med Tracker', body, url: '/?section=today' }] });
      expect(res.ok && res.result === 1, `schedule: ${JSON.stringify(res)}`);
      expect((await phone.alarms()).includes(at), `no alarm at ${at}: ${JSON.stringify(await phone.alarms())}`);
      return at;
    },
    /** Force-stop, then the premise: the alarm is gone and the rows are not. */
    async stopAndLoseAlarm(stored) {
      await phone.stop();
      await sleep(1000);
      const left = await phone.alarms();
      expect(left.length === 0, `am force-stop kept an alarm (the test would prove nothing): ${JSON.stringify(left)}`);
      expect((await phone.rows()) === stored, 'am force-stop changed the stored rows');
    },
    /** With the app stopped and has-data stored: the origin's database directory goes. */
    async lose({ keepLog = false } = {}) {
      expect((await phone.onDisk()) === 'has-data', `before the loss: ${await phone.onDisk()}`);
      const dirs = `${idb}/https_appassets.androidplatform.net_0.indexeddb.*`;
      expect((await shell(`ls -d ${dirs}`)).includes('.leveldb'), 'no database directory to delete');
      await shell(`rm -rf ${dirs}`);
      if (!keepLog) await phone.noLog();
    },
    /**
     * With the app stopped: the app's own log goes (bd med-4kmt.14.1), from which the page would bring the lost records
     * back by itself. `block`: and no new one can be begun.
     */
    noLog: ({ block = false } = {}) => shell(`run-as ${pkg} sh -c 'rm -rf no_backup/log${block ? ' && mkdir -p no_backup/log && chmod 500 no_backup/log' : ''}'`),
    /** What the start ended in: 'app' (its boot is done), else the title of the screen shown instead. Survives its reloads. */
    async outcome(page, timeout = 60_000) {
      const h = await page.waitForFunction(() => {
        const held = document.querySelector('.wg-held h1');
        if (held) return held.textContent;
        if (window.MedTrackerCloudReady && !window.__qaAsked) {
          window.__qaAsked = true;
          window.MedTrackerCloudReady.then(() => { window.__qaUp = true; });
        }
        return window.__qaUp && document.readyState === 'complete' ? 'app' : false;
      }, null, { timeout });
      return h.jsonValue();
    },
    isLost: (title) => title === 'Your records on this phone are gone',
    /** Open and hold the outcome against `want`: 'app' or 'lost'. */
    async openTo(want, where) {
      const page = await phone.open(false);
      const got = await phone.outcome(page);
      expect(want === 'app' ? got === 'app' : phone.isLost(got), `${where}: wanted ${want}, got "${got}"`);
      return page;
    },
    /** Rows in the record store, whatever their type; the app's own reads and writers are not asked. */
    stored: (page) => page.evaluate(async () => {
      if (!(await indexedDB.databases()).some((d) => d.name === 'medtracker-cloud')) return [];
      const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
      try {
        return await new Promise((ok, no) => { const q = db.transaction('records').objectStore('records').getAll(); q.onsuccess = () => ok(q.result.map((r) => JSON.stringify(r))); q.onerror = () => no(q.error); });
      } finally { db.close(); }
    }),
    /** The committed golden vault in the store, then a plain start: has-data, the app's writers settled. */
    async seed() {
      await shell(`pm clear ${pkg}`);
      await phone.grant();
      await ctx.launchLocal('today');
      await phone.stop();
      const page = await phone.openTo('app', 'after seeding');
      await phone.waitDisk('has-data');
      await sleep(4000);
      return page;
    },
    async grant() {
      await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
      await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
    },
    /** Settings → Export → Android's Save dialog. Returns the file's name and the vault read back from it. */
    async saveBackup(page) {
      await backup(page);
      await page.click('#importexport-export-btn');
      await page.click('#importexport-export-confirm');
      await page.click('.mt-confirm-modal__confirm');
      await page.locator('#importexport-ready-save').waitFor({ state: 'visible', timeout: 120_000 });
      await page.click('#importexport-ready-save');
      await ctx.waitFor({ text: /^(SAVE|Save)$/ });
      const cache = await shell(`run-as ${pkg} sh -c 'ls cache/downloads/*/*'`);
      const name = cache.slice(cache.lastIndexOf('/') + 1);
      await ctx.device.tap({ text: /^(SAVE|Save)$/ });
      await sleep(2500);
      const bytes = Buffer.from(await shell(`base64 -w 0 /sdcard/Download/${name}`), 'base64');
      return { name, vault: JSON.parse(gunzipSync(bytes).toString('utf8')) };
    },
    /** The loss screen's button and Android's picker, up to the tap on the file. Resolves once the page then reloaded itself. */
    async restore(page, name) {
      await page.locator('.wg-held button', { hasText: 'Restore from a backup file' }).click();
      await ctx.waitFor({ text: name }, 30_000);
      const reloaded = page.waitForEvent('framenavigated', { timeout: 120_000 });
      reloaded.catch(() => {}); // awaited by the caller, who may stop the app first
      await ctx.device.tap({ text: name });
      return { tappedAt: Date.now(), reloaded };
    },
    /** Every record of the backup against the store, one by one: { records, missing, extra }. */
    async compare(page, vault) {
      const now = JSON.parse(await page.evaluate(() => window.CloudVault.exportAll()));
      return compareVaults(vault, now);
    },
    async expectAllBack(page, vault, where) {
      const d = await phone.compare(page, vault);
      expect(d.records > 0 && !d.missing.length, `${where}: ${d.missing.length} of ${d.records} not back: ${d.missing.slice(0, 5).join(' | ')}`);
      return d;
    },
  };
  return phone;
}

/** Lists are compared as sets of whole rows, everything else value by value; `content` drops the ids a restore renews. */
export function compareVaults(want, got) {
  const out = { records: 0, missing: [], extra: [] };
  const flat = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  const walk = (a, b, at) => {
    if (Array.isArray(a)) {
      const left = (Array.isArray(b) ? b : []).map(flat);
      out.records += a.length;
      for (const row of a.map(flat)) {
        const i = left.indexOf(row);
        if (i < 0) out.missing.push(`${at} ${row.slice(0, 200)}`); else left.splice(i, 1);
      }
      out.extra.push(...left.map((row) => `${at} ${row.slice(0, 200)}`));
    } else if (a && typeof a === 'object') for (const k of Object.keys(a)) walk(a[k], b?.[k], at ? `${at}.${k}` : k);
    else if (a !== b) out.missing.push(`${at} ${a} → ${b}`);
  };
  walk(content(want).data, content(got).data, '');
  return out;
}
