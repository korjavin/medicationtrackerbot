// The database lost while the app was stopped, on the real loss screen (bd med-4kmt.5 acceptance 5
// and 6; testscenarios/common/local-database-lost.yaml). Dispatch alone, on API 34 (WebView 113) and
// 35 (WebView 124):
// 1. Controls: a new install, one with only settings changed, one whose every entry was deleted by hand,
//    and a start over records (also filmed) never show the screen.
//    Then the database deleted with the app's own log still there: every record comes back by itself.
//    From here on the log is deleted too, else there is no loss screen.
// 2. A reminder set, am force-stop (alarm asserted gone), the database directory deleted, opened: the
//    screen, the alarm is back and rings at its time, the stored rows unchanged, nothing written.
// 3. How long the empty app is visible before the screen, over STARTS starts (results.localLost.emptyMs).
// 4. Restore through the button and Android's picker, from the file Settings saved: every record back.
// 5. Lost again, Start new: Cancel changes nothing; confirmed, a first run without the reminders.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { USER_CONTENT_TYPES } from '../../../web/domain/vault.js';
import { PLAIN, expect, makePhone, median } from '../local-state-lib.mjs';

export const retry = false;
const STARTS = 10;

export default async function localLost(ctx) {
  const { shell, pkg, sleep, LOCAL_ORIGIN } = ctx;
  const phone = makePhone(ctx);
  const r = (ctx.results.localLost = { api: await shell('getprop ro.build.version.sdk') });
  let page;
  let file;
  /** One start of the stopped app as a person sees it: frames/<name>/<ms>.png. */
  const film = async (name) => {
    await phone.stop();
    await sleep(2000);
    await shell(`rm -rf /sdcard/${name}; mkdir /sdcard/${name}`);
    await Promise.all([
      shell(`i=0; while [ $i -lt 40 ]; do screencap -p /sdcard/${name}/$(date +%s%3N).png; i=$((i+1)); done`),
      shell(`am start -n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true`),
    ]);
    mkdirSync(join(ctx.out, 'frames'), { recursive: true });
    execFileSync('adb', ['pull', `/sdcard/${name}`, join(ctx.out, 'frames')]);
    await shell(`rm -rf /sdcard/${name}`);
  };
  try {
    await ctx.step('control: a new install, started three times, shows no loss screen', async () => {
      await shell(`pm clear ${pkg}`);
      await phone.grant();
      for (let i = 0; i < 3; i++) {
        page = await phone.openTo('app', `new install, start ${i}`);
        await sleep(2000);
        const state = await phone.onDisk();
        expect(!state || state === 'none', `new install, start ${i}: ${state}`);
        if (!i) r.webview = await page.evaluate(() => navigator.userAgent.match(/Chrome\/\S+/)?.[0]);
        await phone.stop();
      }
    });

    /** A new install past its first run, opened from the stopped app. */
    const newInstall = async () => {
      await shell(`pm clear ${pkg}`);
      await phone.grant();
      page = await phone.openTo('app', 'new install');
      await page.locator('[data-firstrun-action="skip-all"]').click();
      await page.waitForFunction(() => !document.getElementById('wg-firstrun-overlay') || !!document.querySelector('[data-firstrun-action="not-now"]'), null, { timeout: 15_000 });
      if (await page.locator('[data-firstrun-action="not-now"]').isVisible()) await page.locator('[data-firstrun-action="not-now"]').click();
      await page.locator('#wg-firstrun-overlay').waitFor({ state: 'hidden' });
    };
    const rows = async () => (await phone.stored(page)).map((s) => JSON.parse(s));
    const content = (list) => list.filter((x) => USER_CONTENT_TYPES.has(x.recordType));
    r.noAlarm = {};
    /** Two stops and starts, neither shows the screen. */
    const startsNormally = async (name) => {
      const seen = (r.noAlarm[name] = { before: await phone.onDisk(), rows: (await rows()).map((x) => `${x.recordType}${x.deleted ? ' (deleted)' : ''}`), after: [] });
      for (let i = 0; i < 2; i++) {
        await phone.stop();
        page = await phone.openTo('app', `${name}, start ${i}`);
        await sleep(2000);
        seen.after.push(await phone.onDisk());
      }
      ctx.log('NO ALARM', name, JSON.stringify(seen));
      expect(!seen.after.includes('lost'), `${name}: ${JSON.stringify(seen)}`);
      await phone.stop();
    };

    await ctx.step('control: a new install with only settings changed shows no loss screen', async () => {
      await newInstall();
      await page.locator('[data-nav-to="settings"]:visible').first().click();
      await page.locator('[data-settings-open="features"]:visible').click();
      await page.locator('#med-register-choose').click();
      await page.locator('.mt-confirm-modal__choice').filter({ hasText: 'EU register' }).click();
      await page.waitForFunction(async () => JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.settings.med_register === 'eu', null, { timeout: 30_000 });
      const now = await rows();
      expect(now.some((x) => x.recordType === 'settings') && !content(now).length, `not only settings: ${now.map((x) => x.recordType)}`);
      await startsNormally('only settings changed');
    });

    await ctx.step('control: every entry deleted by hand shows no loss screen', async () => {
      await newInstall();
      const go = async (tab) => {
        await page.evaluate((t) => window.switchTab(t), tab);
        await page.locator(`#${tab}-view`).waitFor({ state: 'visible' });
      };
      const remove = async (list, attr) => {
        const row = page.locator(`${list} [${attr}]`).first();
        await row.locator('.wg-swipe__more').click();
        await row.getByRole('menuitem', { name: 'Delete' }).click();
        await page.waitForFunction((s) => !document.querySelector(s), `${list} [${attr}]`);
        await page.evaluate(() => window.flushPendingDelete());
      };
      await go('bp');
      await page.click('#add-bp-btn');
      await page.fill('#bp-systolic', '128');
      await page.fill('#bp-diastolic', '82');
      await page.click('#bp-modal-save-btn');
      await page.locator('#bp-modal').waitFor({ state: 'hidden' });
      await go('weight');
      await page.click('#add-weight-btn');
      await page.fill('#weight-value', '81.2');
      await page.click('#weight-modal-save-btn');
      await page.locator('#weight-modal').waitFor({ state: 'hidden' });
      await phone.waitDisk('has-data');
      expect(content(await rows()).filter((x) => !x.deleted).length >= 2, 'the entries were not stored');
      await remove('#weight-list', 'data-weight-id');
      await go('bp');
      await remove('#bp-list', 'data-reading-id');
      await sleep(3000);
      const now = await rows();
      expect(content(now).length && content(now).every((x) => x.deleted), `entries left: ${now.map((x) => `${x.recordType} ${!!x.deleted}`)}`);
      expect((await phone.onDisk()) === 'has-data', `the state before the start is ${await phone.onDisk()} (the test would prove nothing)`);
      await startsNormally('every entry deleted by hand');
    });

    await ctx.step('seed,Settings → Export → Android\'s Save dialog', async () => {
      page = await phone.seed();
      file = await phone.saveBackup(page);
      r.backup = { name: file.name, records: (await phone.expectAllBack(page, file.vault, 'the file against the store it came from')).records };
    });

    await ctx.step('control: three starts over the records show no loss screen', async () => {
      for (let i = 0; i < 3; i++) {
        await phone.stop();
        page = await phone.openTo('app', `with records, start ${i}`);
        await phone.expectAllBack(page, file.vault, `with records, start ${i}`);
        expect((await phone.onDisk()) === 'has-data', 'not has-data');
      }
      await film('qa-normal-start');
      await phone.stop();
      page = await phone.openTo('app', 'after the filmed start');
    });

    await ctx.step('database deleted, the app\'s own log still there: every record comes back without a tap', async () => {
      await phone.stop();
      await phone.lose({ keepLog: true });
      page = await phone.open(false);
      // The screen may be over before Playwright is there. The database was deleted: what is compared below came from the log.
      const first = (r.rebuildSeen = await phone.outcome(page));
      expect(['Bringing your records back', 'app'].includes(first), `after the loss: "${first}"`);
      await page.waitForFunction(() => !document.querySelector('.wg-held') && window.MedTrackerCloudReady, null, { timeout: 60_000 }); // it reloads itself
      for (const where of ['after the rebuild', 'the start after the rebuild']) {
        expect((await phone.outcome(page)) === 'app', `${where}: no app`);
        const d = await phone.expectAllBack(page, file.vault, where);
        r.rebuilt = { records: d.records, missing: d.missing.length, extra: d.extra };
        await phone.waitDisk('has-data');
        await phone.stop();
        page = await phone.open(false);
      }
      expect((await phone.outcome(page)) === 'app', 'the second start after the rebuild: no app');
    });

    await ctx.step('reminder set, force-stopped, database deleted, opened: the loss screen; it rings, the rows are unchanged', async () => {
      await page.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
      const at = await phone.remind(page, 'QA opened to lost', 180);
      const stored = await phone.rows();
      await phone.stopAndLoseAlarm(stored);
      await phone.lose();
      const from = await phone.now();
      page = await phone.openTo('lost', 'after the loss'); // no op call from here: a get would arm by itself
      expect((await phone.onDisk()) === 'lost', `after the start: ${await phone.onDisk()}`);
      const armed = await phone.alarms();
      expect(armed.length === 1 && armed[0] === at, `not armed for ${at} after the start: ${JSON.stringify(armed)}`);
      r.armLines = (await shell(`logcat -d -T ${from}.000 -s Notifications:I; true`)).split('\n').filter((l) => / arm /.test(l));
      await ctx.stableShot('loss-screen');
      r.screen = await page.evaluate(() => {
        const probe = document.createElement('div');
        probe.className = 'wg-held';
        document.body.append(probe);
        const inset = { top: getComputedStyle(probe).paddingTop };
        probe.remove();
        const box = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
        const buttons = [...document.querySelectorAll('.wg-held .wg-shell__foot button')];
        return { inset, height: innerHeight, dpr: devicePixelRatio, title: box(document.querySelector('.wg-held h1')),
          buttons: buttons.map((b) => ({ text: b.textContent, ...box(b) })) };
      });
      r.webViewBounds = (await ctx.device.info({ clazz: 'android.webkit.WebView' })).bounds;
      expect((await phone.stored(page)).length === 0, 'something was written behind the loss screen');
      await shell('input keyevent KEYCODE_HOME');
      while (!(await phone.posted('QA opened to lost'))) {
        expect((await phone.now()) < at + 60, 'the reminder did not ring');
        await sleep(2000);
      }
      r.rangAfterDueSec = (await phone.now()) - at;
      expect(r.rangAfterDueSec >= -5, `rang early: ${r.rangAfterDueSec}`);
      expect((await phone.rows()) === stored, `the stored rows changed: ${await phone.rows()}`);
    });

    await ctx.step(`${STARTS} more starts hold the screen; measured: how long the empty app shows before it`, async () => {
      r.starts = [];
      for (let i = 0; i < STARTS; i++) {
        await phone.stop();
        page = await phone.openTo('lost', `start ${i}`);
        await sleep(3000); // painted, and its timing entries delivered
        r.starts.push(await page.evaluate(() => new Promise((resolve) => {
          const out = { firstPaint: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
            screenLoaded: performance.getEntriesByType('resource').find((e) => e.name.endsWith('/js/local-lost.js'))?.responseEnd };
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) if (out.screenPainted === undefined && e.element?.closest('.wg-held')) out.screenPainted = e.renderTime || e.startTime;
          }).observe({ type: 'largest-contentful-paint', buffered: true });
          setTimeout(() => resolve(out), 500);
        })));
        expect((await phone.onDisk()) === 'lost', `start ${i}: ${await phone.onDisk()}`);
        expect((await phone.stored(page)).length === 0, `start ${i}: something was written`);
      }
      const ms = r.starts.map((s) => Math.round((s.screenPainted ?? s.screenLoaded) - s.firstPaint)).filter(Number.isFinite);
      r.emptyMs = { starts: ms.length, median: median(ms), longest: Math.max(...ms), all: ms };
      expect(ms.length === STARTS, `measured ${ms.length} of ${STARTS} starts: ${JSON.stringify(r.starts)}`);
    });

    await ctx.step('what one such start looks like, frame by frame', () => film('qa-lost-start'));

    await ctx.step('Restore through the button and Android\'s picker: every record back, also after a new start', async () => {
      await phone.stop();
      page = await phone.openTo('lost', 'before the restore');
      const { tappedAt, reloaded } = await phone.restore(page, file.name);
      await reloaded;
      r.restoreMs = Date.now() - tappedAt;
      const first = await phone.outcome(page);
      expect(first === 'app', `after the restore: ${first}`);
      await phone.expectAllBack(page, file.vault, 'after the restore');
      await ctx.stableShot('restored');
      await phone.waitDisk('has-data');
      await phone.stop();
      page = await phone.openTo('app', 'the start after the restore');
      const d = await phone.expectAllBack(page, file.vault, 'the start after the restore');
      r.restored = { records: d.records, missing: d.missing.length, extra: d.extra };
      await ctx.shot('start-after-restore');
    });

    await ctx.step('lost again → Start new: Cancel keeps the screen, confirmed gives a first run without reminders', async () => {
      await sleep(3000); // its reminder list is sent
      expect((await phone.rows()) !== '', 'no reminders before Start new (the test would prove nothing)');
      await phone.stop();
      await phone.lose();
      page = await phone.openTo('lost', 'the second loss');
      const startNew = page.locator('.wg-held button', { hasText: 'Start new' });
      await startNew.click();
      const cancel = page.locator('.mt-confirm-modal__cancel');
      await cancel.waitFor({ state: 'visible' });
      r.cancelFocused = await cancel.evaluate((el) => el === document.activeElement);
      await ctx.shot('start-new-confirm');
      await cancel.click();
      await cancel.waitFor({ state: 'hidden' });
      expect((await phone.onDisk()) === 'lost' && (await phone.rows()) !== '', 'Cancel changed something');
      await startNew.click();
      const loaded = page.waitForEvent('framenavigated', { timeout: 30_000 });
      await page.locator('.mt-confirm-modal__confirm').click();
      await loaded;
      expect((await phone.outcome(page)) === 'app', 'no app after Start new');
      await page.locator('[data-firstrun-action]').first().waitFor({ state: 'visible', timeout: 30_000 });
      await ctx.shot('started-new');
      const left = { state: await phone.onDisk(), alarms: await phone.alarms(), rows: await phone.rows() };
      expect(left.state === 'none' && !left.alarms.length && !JSON.parse((left.rows || '[]').replace(/&quot;/g, '"')).length, `after Start new: ${JSON.stringify(left)}`);
      for (let i = 0; i < 2; i++) {
        await phone.stop();
        page = await phone.openTo('app', `after Start new, start ${i}`);
      }
      r.ok = true;
    });
  } finally {
    if (file) await shell(`rm -f /sdcard/Download/${file.name}`);
  }
}
