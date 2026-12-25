// bd med-3p2h.11: the test version (android-test-app.yml) next to the app. Installing, opening, stopping
// and uninstalling it leaves the app's records, alarms and reminders alone. The test version is a
// release build, so its page can't be driven: a reminder of its own is not checked here.
// results.testApp has what was read.
import { execFileSync } from 'node:child_process';

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function testApp(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.testApp = {});
  const test = `${pkg}.test`;
  const apk = process.env.QA_TEST_APK;
  expect(apk, 'QA_TEST_APK unset (dispatch android-qa.yml with scenario=test-app)');
  const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 120_000 });
  const installed = async () => (await shell('pm list packages')).split('\n').map((l) => l.trim().slice(8)).filter((p) => p === pkg || p === test).sort();
  const alarms = async (p) => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${p}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Number((l.match(/origWhen (\d+)/) || [])[1])).sort();
  const posted = async (p, body) => (await shell('dumpsys notification --noredact')).split('NotificationRecord(')
    .some((rec) => rec.includes(`pkg=${p} `) && rec.includes(body));
  const records = (page) => page.evaluate(async () => {
    const vault = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
    return JSON.stringify(vault.data.medications);
  });
  if ((await installed()).includes(test)) adb('uninstall', test); // a failed first attempt's

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  let before;
  let later;
  await ctx.step('the app: records, a reminder in 3 minutes and one in 5 hours', async () => {
    const page = await ctx.launchLocal('today');
    before = await records(page);
    const now = Number(await shell('date +%s'));
    later = (now + 5 * 3600) * 1000;
    // The page's own lists are held back, so only these two are armed.
    r.scheduled = await page.evaluate((now) => {
      const n = window.LocalNotifications.__native;
      const real = n.call.bind(n);
      n.call = (op, args) => (op === 'notifications.schedule' ? Promise.resolve(0) : real(op, args));
      const item = { title: 'Med Tracker', url: '/?section=today' };
      return real('notifications.schedule', { openTags: [], items: [
        { ...item, fireAtUnix: now + 180, body: 'QA real app soon', tag: 'qa:soon' },
        { ...item, fireAtUnix: now + 5 * 3600, body: 'QA real app later', tag: 'qa:later' }] });
    }, now);
    r.alarms = await alarms(pkg);
    expect(r.alarms.includes(later), `the later alarm is not armed: ${r.alarms}`);
  });

  await ctx.step('the test version is installed next to it and opens on its own', async () => {
    await shell('input keyevent KEYCODE_HOME');
    adb('install', apk); // without -r: it must be another app, not an update
    r.installed = await installed();
    expect(r.installed.length === 2, `installed: ${r.installed}`);
    await shell(`pm grant ${test} android.permission.POST_NOTIFICATIONS`);
    await shell(`am start -W -n ${test}/com.example.medtracker.MainActivity`);
    await sleep(20_000);
    const front = (await shell('dumpsys activity activities')).split('\n').find((l) => /ResumedActivity/.test(l)) || '';
    expect(front.includes(`${test}/`), `in front: ${front.trim()}`);
    await ctx.stableShot('test-version-open');
  });

  await ctx.step('the app\'s reminder comes, from the app, while the test version is open', async () => {
    for (const end = Date.now() + 300_000; !(await posted(pkg, 'QA real app soon')); await sleep(3000)) {
      expect(Date.now() < end, 'the app\'s reminder never came');
    }
    expect(!(await posted(test, 'QA real app soon')), 'the test version posted the app\'s reminder');
    await shell('cmd statusbar expand-notifications');
    await ctx.stableShot('reminder-of-the-app');
    await shell('cmd statusbar collapse');
  });

  await ctx.step('stopped and uninstalled: the app keeps its alarm and its records', async () => {
    await shell(`am force-stop ${test}`);
    expect((await alarms(pkg)).includes(later), 'stopping the test version took the app\'s alarm');
    adb('uninstall', test);
    r.after = { installed: await installed(), alarms: await alarms(pkg) };
    expect(r.after.installed.join() === pkg, `installed after: ${r.after.installed}`);
    expect(r.after.alarms.includes(later), `the app's alarm is gone: ${r.after.alarms}`);
    const page = await ctx.launchLocal('today');
    expect(await records(page) === before, 'the app\'s medicines or doses changed');
  });
}
