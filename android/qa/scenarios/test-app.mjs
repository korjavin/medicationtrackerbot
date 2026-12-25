// bd med-3p2h.11: the test version (android-test-app.yml) next to the app. Each has a medicine for the same
// minute: each rings once, under its own name, and a tap opens the app it came from. A second test version
// goes over the first and keeps its records. After the test version is removed the app still has its
// records, alarm and widget.
// The test version is a release build: its page can't be driven or read. Its medicine is entered in the QA
// app, and the database files are copied over as root, the ones Android's own backup would restore. From
// there it is the test version's own work; what it knows is read from the reminder rows its page writes.
// The clock starts at 12:00: no midnight in the run. results.testApp has what was read.
import { execFileSync } from 'node:child_process';

export const retry = false; // moves the clock

const expect = (cond, what) => { if (!cond) throw new Error(what); };
const REAL = 'QA real pill';
const TEST = 'QA test pill';
const STASH = '/data/local/tmp/qa-test-app';

export default async function testApp(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.testApp = {});
  const test = `${pkg}.test`;
  const [first, second] = [process.env.QA_TEST_APK, process.env.QA_TEST_APK_2];
  expect(first && second, 'QA_TEST_APK unset (dispatch android-qa.yml with scenario=test-app)');
  const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 120_000 });
  const until = async (what, fn, ms = 60_000) => {
    for (const end = Date.now() + ms; ; await sleep(1000)) {
      const got = await fn();
      if (got) return got;
      expect(Date.now() < end, `not within ${ms / 1000} s: ${what}`);
    }
  };
  const deviceNow = async () => Number(await shell('date +%s'));
  const installed = async () => (await shell('pm list packages')).split('\n').map((l) => l.trim().slice(8)).filter((p) => p === pkg || p === test).sort();
  const version = async () => Number((await shell(`dumpsys package ${test}`)).match(/versionCode=(\d+)/)?.[1]);
  const alarms = async (p) => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${p}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Number((l.match(/origWhen (\d+)/) || [])[1]) / 1000).sort();
  const prefs = (p) => `/data/user_de/0/${p}/shared_prefs/reminders.xml`;
  /** The reminder rows the app's page last handed over, as text. */
  const rows = async (p) => (await shell(`cat ${prefs(p)} 2>/dev/null; true`)).match(/name="rows">([^<]*)</)?.[1] || '';
  const posted = async (p, tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|')).filter((k) => k[1] === p && k[3] === tag).length;
  /** How often the app has posted under the tag: a second ring replaces the first in the shade, not here. */
  const rings = async (p, tag) => (await shell('logcat -b events -d -s notification_enqueue')).split('\n').filter((l) => l.includes(`,${p},`) && l.includes(`,${tag},`)).length;
  const front = async () => (await shell('dumpsys activity activities')).split('\n').find((l) => /ResumedActivity/.test(l)) || '';
  const shows = (text, timeout = 10_000) => device.wait({ text }, { timeout }).then(() => true, () => false);
  const home = () => shell(`am start -W -f 0x10008000 -n ${pkg}/com.example.medtracker.QaWidgetHost`);
  const allow = async (p) => {
    await shell(`pm grant ${p} android.permission.POST_NOTIFICATIONS`);
    await shell(`appops set ${p} SCHEDULE_EXACT_ALARM allow`);
  };
  const openTest = async () => {
    await shell(`am start -W -n ${test}/com.example.medtracker.MainActivity`);
    await until('the test version in front', async () => (await front()).includes(`${test}/`));
  };
  const records = (page) => page.evaluate(async () => JSON.stringify(JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications));
  /** A cleared QA app with one daily medicine; `widget`: on the QA home screen before the medicine is there. */
  const enter = async (name, time, widget) => {
    await shell(`pm clear ${pkg}`);
    await allow(pkg);
    if (widget) await shell(`appwidget grantbind --package ${pkg} --user 0`);
    let page = await ctx.launchLocal();
    if (widget) {
      await home();
      await sleep(3000);
      page = await ctx.launchLocal();
    }
    await page.evaluate(async ([name, time]) => {
      await window.apiCall('/api/firstrun/complete', 'POST', {});
      await window.apiCall('/api/settings/reminder-delivery', 'PUT', { delivery: 'webpush', verbosity: 'detailed' }); // the name in the reminder
      await window.apiCall('/api/medications', 'POST', { name, schedule: JSON.stringify({ type: 'daily', times: [time] }) });
    }, [name, time]);
    await until(`${name} in the app's reminders`, async () => (await rows(pkg)).includes(name));
    return page;
  };

  const auto = await shell('settings get global auto_time');
  if ((await installed()).includes(test)) adb('uninstall', test);
  try {
    let slot;
    let tag;
    let before;

    await ctx.step('12:00; the test version\'s medicine, then the app\'s own with a widget, for the same minute', async () => {
      await shell('logcat -G 16M');
      await shell('settings put global auto_time 0');
      const [now, h, m, s] = (await shell("date '+%s %H %M %S'")).split(' ').map(Number);
      const noon = now - (h * 3600 + m * 60 + s) + 12 * 3600;
      await shell(`date @${noon}`).catch(() => '');
      expect(Math.abs((await deviceNow()) - noon) < 30, 'invalid setup: the clock did not move');
      slot = noon + 12 * 60; // room for four cold starts and three installs on a slow emulator
      tag = `s:${slot}`;
      await enter(TEST, '12:12');
      await shell(`am force-stop ${pkg}`);
      await shell(`rm -rf ${STASH} && cp -r /data/data/${pkg}/app_webview/Default/IndexedDB ${STASH}`);
      before = await records(await enter(REAL, '12:12', true));
      expect(!before.includes(TEST), 'invalid setup: the app still has the other medicine');
      r.alarms = await alarms(pkg);
      expect(r.alarms.includes(slot), `the app's alarm is not armed: ${r.alarms}`);
    });

    await ctx.step('the test version is installed next to it, opens and sets its own reminder', async () => {
      await shell('input keyevent KEYCODE_HOME');
      adb('install', first); // without -r: it must be another app, not an update
      r.installed = await installed();
      expect(r.installed.length === 2, `installed: ${r.installed}`);
      const dir = `/data/data/${test}`;
      await shell(`mkdir -p ${dir}/app_webview/Default && cp -r ${STASH} ${dir}/app_webview/Default/IndexedDB && chown -R $(stat -c %u:%g ${dir}) ${dir}/app_webview && restorecon -RF ${dir}/app_webview`);
      await allow(test);
      await openTest();
      await until('its medicine in its reminders', async () => (await rows(test)).includes(TEST), 120_000);
      expect((await alarms(test)).includes(slot), `its alarm is not armed: ${await alarms(test)}`);
      await ctx.stableShot('test-version-open');
    });

    await ctx.step('a second test version over the first: its records stay', async () => {
      r.versions = [await version()];
      adb('install', '-r', second);
      r.versions.push(await version());
      expect(r.versions[1] > r.versions[0], `versions ${r.versions}`);
      // Without its stored reminders: only its records can bring the medicine back.
      await shell(`am force-stop ${test}`);
      await shell(`rm ${prefs(test)}`);
      expect(!(await rows(test)), 'invalid setup: the reminder rows are still there');
      await openTest();
      await until('its medicine again after the update', async () => (await rows(test)).includes(TEST), 120_000);
      expect((await alarms(test)).includes(slot), `its alarm after the update: ${await alarms(test)}`);
      expect((await alarms(pkg)).includes(slot), `the app's alarm meanwhile: ${await alarms(pkg)}`);
      await ctx.stableShot('test-version-updated');
    });

    await ctx.step('each rings once, for its own medicine', async () => {
      const now = await deviceNow();
      expect(now < slot - 5, `invalid setup: too slow, ${now - slot} s from the dose`);
      expect(!(await posted(pkg, tag)) && !(await posted(test, tag)), 'a reminder is there before its time');
      await shell('input keyevent KEYCODE_HOME');
      await until('both reminders', async () => (await posted(pkg, tag)) && (await posted(test, tag)), (slot - now + 90) * 1000);
      await sleep(30_000); // a second ring would come now
      r.rings = { app: await rings(pkg, tag), test: await rings(test, tag) };
      expect(r.rings.app === 1 && r.rings.test === 1, `rings: ${JSON.stringify(r.rings)}`);
    });

    await ctx.step('under its own name, and a tap opens the right app', async () => {
      await shell('cmd statusbar expand-notifications');
      await sleep(2000);
      await ctx.stableShot('both-reminders'); // at least one is collapsed: only its title names the app
      expect(await shows('TEST Med Tracker', 3000), 'no "TEST Med Tracker" on the reminders');
      const titles = (await shell('dumpsys notification --noredact')).split('NotificationRecord(').filter((n) => n.includes(`tag=${tag}`) && n.includes('android.title=String'))
        .map((n) => `${n.match(/pkg=(\S+)/)?.[1]} ${n.match(/android\.title=String \(([^)]*)\)/)?.[1]}`);
      r.titles = [...new Set(titles)].sort();
      expect(r.titles.join() === `${pkg} Med Tracker,${test} TEST Med Tracker`, `titles: ${r.titles}`);
      r.opened = {};
      for (const [p, name] of [[test, TEST], [pkg, REAL]]) {
        await shell('input keyevent KEYCODE_HOME');
        await sleep(2000); // HOME closes an open shade; opened while it closes, it stays shut
        await shell('cmd statusbar expand-notifications');
        await sleep(2000);
        await device.tap({ text: new RegExp(`.*${name}.*`) }, { timeout: 15_000 });
        r.opened[name] = await until(`an app after the tap on ${name}`, async () => (await front()).match(new RegExp(`(${pkg}(?:\\.test)?)/`))?.[1]);
        expect(r.opened[name] === p, `the reminder for ${name} opened ${r.opened[name]}`);
        await ctx.stableShot(`opened-by-${name.split(' ')[1]}`);
      }
    });

    await ctx.step('the test version removed: the app keeps its records, alarm and widget', async () => {
      const armed = await alarms(pkg);
      expect(armed.some((t) => t > slot), `invalid setup: the app has no next alarm: ${armed}`);
      adb('uninstall', test);
      r.after = { installed: await installed(), alarms: await alarms(pkg), widget: (await shell(`cat /data/data/${pkg}/shared_prefs/widget.xml`)).includes(REAL) };
      expect(r.after.installed.join() === pkg, `installed after: ${r.after.installed}`);
      expect(r.after.alarms.join() === armed.join(), `the app's alarms: ${armed} → ${r.after.alarms}`);
      expect(r.after.widget, 'the widget\'s list is gone');
      await home();
      expect(await shows(REAL, 30_000), `the widget does not show ${REAL}`);
      await ctx.stableShot('widget-after');
      expect(await records(await ctx.launchLocal()) === before, 'the app\'s medicines or doses changed');
    });
  } finally {
    await shell(`rm -rf ${STASH}`).catch(() => '');
    await shell(`date @${Math.floor(Date.now() / 1000)}`).catch(() => ''); // the runner's clock
    await shell(`settings put global auto_time ${auto === '0' ? 0 : 1}`);
  }
}
