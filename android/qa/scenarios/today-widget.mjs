// The Today widget (bd med-3p2h.2), local mode, on the debug-only QaWidgetHost "home screen" with a
// 4 x 2 and a 2 x 2 widget. Lists are fixtures of the epic's contract v1, sent over the real bridge.
// The page's own schedule / widget.set calls are held off, so none replaces a fixture.
// 1. no widget → widget.set answers stored: false and no file exists;
// 2. WD9 (a list from last week), WD6 (14:10), WD1 (20:04): texts, no name where none may show, light + dark;
// 3. without the app: process killed at 20:04, the widget's own alarm redraws it as Missed at 20:05;
// 4. another time zone → WD9, but a fixedZone list stays as it is; a tap opens the app;
// 5. local.reset (Notifications.clear) → WD10 on both widgets and the file is gone; still WD10 once the
//    restarted page has said there are no medicines, days: [] (bd med-3p2h.12);
// 6. a real erase in Settings, no stub: the page's own list before it has names, after it WD10 and no name;
// 7. the last widget removed → the file is gone.
// results.todayWidget has the checks.

import { backup as backupPage } from './file-backup.mjs';

// No retry: the run moves the clock and the time zone.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };
const NAMES = ['Candecor', 'Magnesium', 'Metformin'];

export default async function todayWidget(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.todayWidget = {});
  const file = `/data/data/${pkg}/shared_prefs/widget.xml`;
  const stored = async () => (await shell(`run-as ${pkg} ls ${file} 2>/dev/null`).catch(() => '')).includes('widget.xml');
  const xml = () => shell(`run-as ${pkg} cat ${file}`).catch(() => '');
  const deviceNow = async () => Number(await shell('date +%s'));
  const home = (extra = '') => shell(`am start -W -f 0x10008000 -n ${pkg}/com.example.medtracker.QaWidgetHost${extra}`);
  // Not `uiautomator dump`: it dies once Playwright's own driver is connected (run 50922396861).
  const shows = (text, timeout) => device.wait({ text }, { timeout }).then(() => true, () => false);
  const lastDraw = async () => (await shell('logcat -d -s TodayWidget:I')).split('\n').filter((l) => l.includes('drew ')).pop() || '';

  await shell(`pm clear ${pkg}`);
  await shell(`appwidget grantbind --package ${pkg} --user 0`);
  const page = await ctx.step('local mode', () => ctx.launchLocal('today'));
  const call = (op, args) => page.evaluate(([o, a]) => window.LocalNotifications.__native.__qaReal(o, a)
    .then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: String(e?.message || e) })), [op, args]);
  await page.evaluate(() => {
    const n = window.LocalNotifications.__native;
    n.__qaReal = n.call.bind(n);
    n.call = (op, args) => (op === 'notifications.schedule' || op === 'widget.set' ? Promise.resolve(0) : n.__qaReal(op, args));
  });

  const timeZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const deviceZone = await shell('getprop persist.sys.timezone');
  const autoTime = await shell('settings get global auto_time');
  const started = { device: await deviceNow(), host: Date.now() };
  const [h, m, s] = (await shell('date +%H:%M:%S')).split(':').map(Number);
  const midnight = started.device - h * 3600 - m * 60 - s;
  const at = (hh, mm = 0) => midnight + hh * 3600 + mm * 60;
  const date = async (unix) => shell(`date -d @${unix} +%Y-%m-%d`);
  const setClock = async (unix) => { await shell(`date @${unix}`).catch(() => ''); expect(Math.abs((await deviceNow()) - unix) < 30, 'the clock did not move'); };
  const dose = (slotUnix, ...doses) => ({ kind: 'dose', slotUnix, url: '/?section=today', doses: doses.map(([name, state]) => ({ medId: `qa-${name}`, name, state })) });
  const list = (generatedAtUnix, ...days) => ({ v: 1, generatedAtUnix, timeZone, rules: { showBeforeSec: 7200, missedAfterSec: 300, logAfterSec: 14400, keepAfterSec: 7200 }, days });
  const morning = [dose(at(8), ['Metformin', 'taken']), dose(at(9), ['Vitamin D', 'taken']), dose(at(12), ['Omega 3', 'taken'])];
  const today = { date: await date(at(12)), items: [...morning, dose(at(20), ['Candecor', 'open']), dose(at(22), ['Magnesium', 'open'])] };
  const put = async (l) => {
    const got = await call('widget.set', l);
    expect(got.ok && got.result.stored === true, `widget.set ${JSON.stringify(got)}`);
  };
  /** Both widgets, light and dark: `want` on screen, no `not`; `before` runs ahead of each shot. */
  const frames = async (name, want, not, before = async () => {}) => {
    for (const night of ['no', 'yes']) {
      await shell(`cmd uimode night ${night}`);
      await before();
      await home();
      await ctx.waitFor({ text: want[0] }, 30_000);
      await ctx.shot(`${name}-${night === 'yes' ? 'dark' : 'light'}`);
    }
    await before();
    for (const t of want) expect(await shows(t, 5000), `${name}: no "${t}"`);
    for (const t of not) expect(!(await shows(new RegExp(`.*${t}.*`), 500)), `${name}: "${t}" shows`);
    (r.frames ||= []).push(name);
  };

  try {
    await shell('settings put global auto_time 0');
    await ctx.step('no widget: nothing is stored', async () => {
      await call('notifications.schedule', { items: [], openTags: [] });
      r.noWidget = await call('widget.set', list(started.device, today));
      expect(r.noWidget.ok && r.noWidget.result.stored === false && !(await stored()), `without a widget: ${JSON.stringify(r.noWidget)}`);
    });
    await ctx.step('WD9 out of date', async () => {
      await home();
      await ctx.waitFor({ text: "Open the app to see today's doses" }, 30_000); // set up, no list yet
      expect(!(await shows('No doses on this phone', 500)), '"No doses" on a phone that is set up');
      const week = 7 * 86_400;
      await setClock(at(20, 4));
      await put(list(at(20, 4) - week, { date: await date(at(12) - week), items: [dose(at(20) - week, ['Candecor', 'open'])] }));
      await frames('wd9', ["Open the app to see today's doses", 'This list is out of date', 'List is out of date'], NAMES);
      r.stored = await stored();
      expect(r.stored, 'no widget.xml with a widget placed');
    });
    await ctx.step('WD6 nothing within 2 hours', async () => {
      await setClock(at(14, 10));
      await put(list(at(14, 10), today));
      await frames('wd6', ['Nothing until 20:00', '3 of 5 doses taken', 'Updated 14:10'], NAMES);
    });
    await ctx.step('WD1 a dose is due', async () => {
      await setClock(at(20, 4));
      await put(list(at(20, 4), today));
      const bad = await call('widget.set', { ...list(at(20, 4), today), v: 2 });
      expect(!bad.ok, `a breach was accepted: ${JSON.stringify(bad)}`);
      await frames('wd1', ['Candecor', '3 of 5 doses', 'Due 20:00', 'Magnesium', 'Next 22:00', '+1', 'Updated 20:04', 'Take'], ['Metformin', 'Undo', 'Log'], () => setClock(at(20, 4)));
    });
    await ctx.step('a tap opens the app', async () => {
      await device.tap({ text: 'Candecor' });
      for (const end = Date.now() + 20_000; !(await shell('dumpsys activity activities')).split('\n').some((l) => /ResumedActivity/.test(l) && l.includes('.MainActivity')); await sleep(1000)) {
        expect(Date.now() < end, 'the tap did not open the app');
      }
    });
    await ctx.step('another time zone: WD9', async () => {
      await shell(`cmd alarm set-timezone ${deviceZone === 'Asia/Tokyo' ? 'Europe/Berlin' : 'Asia/Tokyo'}`);
      for (const end = Date.now() + 30_000; !(await lastDraw()).includes('STALE'); await sleep(1000)) expect(Date.now() < end, `not redrawn: ${await lastDraw()}`);
      await shell(`cmd alarm set-timezone ${deviceZone}`);
      for (const end = Date.now() + 30_000; !(await lastDraw()).includes('ROWS'); await sleep(1000)) expect(Date.now() < end, `not redrawn back: ${await lastDraw()}`);
    });
    await ctx.step('another time zone, a fixedZone list: unchanged', async () => {
      await setClock(at(20, 4));
      await put({ ...list(at(20, 4), today), fixedZone: true });
      const before = await lastDraw();
      await shell(`cmd alarm set-timezone ${deviceZone === 'Asia/Tokyo' ? 'Europe/Berlin' : 'Asia/Tokyo'}`);
      for (const end = Date.now() + 30_000; (await lastDraw()) === before; await sleep(1000)) expect(Date.now() < end, 'not redrawn');
      expect((await lastDraw()).includes('ROWS'), `fixedZone: ${await lastDraw()}`);
      await home();
      await ctx.waitFor({ text: 'Updated 20:04' }, 30_000);
      expect(await shows('Next 22:00', 5000), 'fixedZone: no "Next 22:00"');
      await ctx.shot('fixed-zone-away');
      await shell(`cmd alarm set-timezone ${deviceZone}`);
    });
    await ctx.step('local.reset: WD10 and no file', async () => {
      const reset = await call('local.reset', {});
      expect(reset.ok, `local.reset ${JSON.stringify(reset)}`);
      expect(!(await stored()), 'widget.xml survived Notifications.clear');
      await frames('wd10', ['Open Med Tracker', 'No doses on this phone'], [...NAMES, 'Updated']);
    });
    await ctx.step('no medicines after the restart: still WD10, a day without a dose is not', async () => {
      await setClock(at(20, 4));
      await call('notifications.schedule', { items: [], openTags: [] });
      await put(list(at(20, 4)));
      await frames('no-medicines', ['Open Med Tracker', 'No doses on this phone'], [...NAMES, 'Updated', 'Nothing planned']);
      await put(list(at(20, 4), { ...today, items: [] }));
      await frames('wd8', ['Nothing planned today'], [...NAMES, 'No doses on this phone']);
      await put(list(at(20, 4), today));
      expect((await xml()).includes('Candecor'), 'the list has no name');
      await put(list(at(20, 4)));
      expect(!(await xml()).includes('Candecor'), 'a name stayed after the last medicine was deleted');
    });
    await ctx.step('without the app: its own alarm turns Due into Missed', async () => {
      await call('notifications.schedule', { items: [], openTags: [] });
      await setClock(at(20, 4));
      await put(list(at(20, 4), today));
      await shell('input keyevent KEYCODE_HOME');
      await sleep(2000);
      await shell(`am kill ${pkg}`);
      const pid = await shell(`pidof ${pkg}`).catch(() => '');
      if (pid) await shell(`kill -9 ${pid}`);
      const next = `next=${at(22)}`; // the 20:05 frame's boundary
      for (const end = Date.now() + 240_000; !(await lastDraw()).includes(next); await sleep(3000)) expect(Date.now() < end, `not redrawn at 20:05: ${await lastDraw()}`);
      r.missedAt = { drew: await lastDraw(), device: await shell('date +%H:%M:%S') };
      await home();
      await ctx.waitFor({ text: 'Missed 20:00' }, 30_000);
      await ctx.shot('missed-without-app');
    });
    await ctx.step('erased in Settings: WD10 stays when the page has started again', async () => {
      const own = await ctx.launchLocal();
      const ownList = async () => { const x = await xml(); return x.includes('medId') && !x.includes('qa-Candecor'); };
      for (const end = Date.now() + 60_000; !(await ownList()); await sleep(1000)) expect(Date.now() < end, 'the page sent no list of its own with a medicine');
      await backupPage(own);
      await own.click('#importexport-local-erase-btn');
      await own.locator('.mt-confirm-modal__input').fill('ERASE');
      const again = own.waitForEvent('load', { timeout: 120_000 });
      await own.click('.mt-confirm-modal__confirm');
      await again;
      for (const end = Date.now() + 60_000; !/days&quot;:\[\]/.test(await xml()); await sleep(1000)) expect(Date.now() < end, `the restarted page said nothing: ${await lastDraw()}`);
      await sleep(5000);
      r.erased = { drew: await lastDraw(), names: (await xml()).includes('medId') };
      expect(r.erased.drew.includes('SIGNED_OUT') && !r.erased.names, JSON.stringify(r.erased));
      await frames('erased', ['Open Med Tracker', 'No doses on this phone'], ['Updated', 'Nothing planned']);
    });
    await ctx.step('the last widget removed: no file', async () => {
      expect(await stored(), 'no list before the removal');
      await home(' --ez remove true');
      for (const end = Date.now() + 20_000; await stored(); await sleep(1000)) expect(Date.now() < end, 'widget.xml survived the last widget');
    });
  } finally {
    await shell(`cmd alarm set-timezone ${deviceZone}`).catch(() => '');
    await shell(`date @${started.device + Math.round((Date.now() - started.host) / 1000)}`).catch(() => '');
    await shell(`settings put global auto_time ${autoTime === '0' ? 0 : 1}`);
    ctx.log('todayWidget', JSON.stringify(r, null, 2));
  }
}
