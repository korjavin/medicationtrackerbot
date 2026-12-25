// bd med-7o4h: an app update empties the shade; the new version puts the open dose reminders back without
// being opened, once and without a sound. Real updates (`adb install -r` of a higher version) from the 1.0
// app, built from its own source, with real medicines, "Repeat until done" off:
// 1. 1.0 → 1.0 (the control, how it was): the reminder is gone after the update;
// 2. 1.0 → this version: it is back; a dose due later still rings; opening the app changes nothing;
// 3. this version → the next: an open one comes back again, not one taken, swiped away or snoozed.
// The clock is set to 12:00 and then forward to each dose. results.updateReminders has each shade.
import { execFileSync } from 'node:child_process';

export const retry = false; // moves the clock and replaces the app

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function updateReminders(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.updateReminders = { shades: [] });
  const [old1, old2, new1, new2] = (process.env.QA_UPDATE_APKS || '').split(' ');
  expect(new2, 'QA_UPDATE_APKS unset (dispatch android-qa.yml with scenario=update-reminders)');
  const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 300_000 });
  const until = async (what, fn, ms = 60_000) => {
    for (const end = Date.now() + ms; ; await sleep(1000)) {
      const got = await fn();
      if (got) return got;
      expect(Date.now() < end, `not within ${ms / 1000} s: ${what}`);
    }
  };
  const deviceNow = async () => Number(await shell('date +%s'));
  const setClock = async (t) => {
    await shell(`date @${t}`).catch(() => '');
    expect(Math.abs((await deviceNow()) - t) < 30, 'invalid setup: the clock did not move');
  };
  /** The dose tags in the shade. */
  const shade = async () => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .filter((k) => k[1] === pkg && k[3]?.startsWith('s:')).map((k) => k[3]).sort();
  const events = async (name, tag) => (await shell(`logcat -b events -d -s ${name}`)).split('\n').filter((l) => l.includes(pkg) && (!tag || l.includes(tag))).length;
  /** How often the tag was posted, and how often it made a sound or a buzz. */
  const counts = async (tag) => ({ posted: await events('notification_enqueue', tag), alerted: await events('notification_alert', tag) });
  const opened = () => events('wm_create_activity');
  const armed = async () => (await shell('logcat -d -s Notifications:I')).split('\n').filter((l) => / arm \w+ next=/.test(l)).length;
  const version = async () => Number((await shell(`dumpsys package ${pkg}`)).match(/versionCode=(\d+)/)?.[1]);
  const buttons = async (tag) => (await shell('dumpsys notification --noredact')).split('NotificationRecord(')
    .filter((n) => n.includes(`pkg=${pkg}`) && new RegExp(`tag=${tag}[\\s)]`).test(n))
    .map((n) => [...n.matchAll(/\[\d+\] "([^"]*)" ->/g)].map((m) => m[1]).join());
  const shot = async (name) => {
    await shell('cmd statusbar expand-notifications');
    await sleep(1500);
    await ctx.stableShot(name);
    await shell('cmd statusbar collapse');
    await sleep(1000);
  };
  const shadeIs = async (when, ...tags) => {
    const got = await shade();
    r.shades.push({ when, got, want: tags });
    expect(got.join() === [...tags].sort().join(), `${when}: in the shade ${JSON.stringify(got)}, not ${JSON.stringify(tags)}`);
  };
  /** Ends the process as the system does (a force-stop would drop the alarm and the shade). */
  const close = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}`).catch(() => '');
    if (pid) await shell(`kill -9 ${pid}`);
    await sleep(1000);
  };
  /** Opens the app without a force-stop and gives its page time to send its lists. */
  const open = async () => {
    await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
    const page = await ctx.localPage((p) => ctx.waitLocalReady(p));
    await sleep(10_000);
    return page;
  };
  /** The dose's time comes with the app closed. */
  const ring = async (slot) => {
    await setClock(slot - 8);
    await until(`the reminder of ${slot}`, async () => (await shade()).includes(`s:${slot}`), 90_000);
    await sleep(2000);
  };
  /** Installs over the running version and gives the new one time to act; nobody opens it. */
  const update = async (apk) => {
    const [views, arms, was] = [await opened(), await armed(), await version()];
    adb('install', '-r', apk);
    await until('the new version has set its alarm', async () => (await armed()) > arms, 90_000);
    await sleep(15_000);
    expect((await opened()) === views, 'the app was opened');
    return `${was} to ${await version()}`;
  };
  /** The app installed anew with three daily medicines, closed; the clock at 12:00. */
  const fresh = async (apk) => {
    adb('uninstall', pkg);
    const [now, h, m, s] = (await shell("date '+%s %H %M %S'")).split(' ').map(Number);
    const noon = now - (h * 3600 + m * 60 + s) + 12 * 3600;
    await setClock(noon);
    await shell('logcat -b events -c');
    adb('install', apk);
    await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
    await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
    const page = await ctx.launchLocal();
    await page.evaluate(async () => {
      await window.apiCall('/api/firstrun/complete', 'POST', {});
      await window.apiCall('/api/settings/reminder-delivery', 'PUT', { delivery: 'webpush', verbosity: 'detailed' });
      await window.apiCall('/api/reminders/repeat', 'POST', { med: 'off' });
      for (const h of [13, 14, 15]) {
        await window.apiCall('/api/medications', 'POST', { name: `QA pill ${h}`, schedule: JSON.stringify({ type: 'daily', times: [`${h}:00`] }) });
      }
    });
    const slots = [1, 2, 3].map((n) => noon + n * 3600);
    await until('the reminders in the shell', async () => {
      const xml = await shell(`cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml 2>/dev/null; true`);
      return slots.every((t) => xml.includes(`s:${t}`));
    });
    await close();
    return slots;
  };

  const auto = await shell('settings get global auto_time');
  await shell('logcat -G 16M');
  await shell('settings put global auto_time 0');
  try {
    await ctx.step('control: 1.0 updated to 1.0 loses the reminder', async () => {
      const [a] = await fresh(old1);
      await ring(a);
      await shadeIs('1.0, before', `s:${a}`);
      await shot('control-before');
      r.control = { versions: await update(old2), ...(await counts(`s:${a}`)) };
      await shadeIs('1.0 over 1.0, not opened');
      await shot('control-after');
      expect(r.control.posted === 1 && r.control.alerted === 1, `invalid setup: a ring is not one post with one alert: ${JSON.stringify(r.control)}`);
    });

    let slots;
    await ctx.step('1.0 updated to this version: the reminder is back, once, silent, with its buttons', async () => {
      slots = await fresh(old1);
      const tag = `s:${slots[0]}`;
      await ring(slots[0]);
      await shadeIs('1.0, before', tag);
      const had = await buttons(tag);
      await shot('first-before');
      const versions = await update(new1);
      await shadeIs('this version over 1.0, not opened', tag);
      await shot('first-after');
      r.first = { versions, had, has: await buttons(tag), ...(await counts(tag)) };
      expect(r.first.posted === 2 && r.first.alerted === 1, `posted and alerted ${JSON.stringify(r.first)}`);
      expect(had[0] && r.first.has.includes(had[0]), `buttons ${JSON.stringify(r.first)}`);
    });

    const [a, b, c] = slots;
    await ctx.step('still not opened: the next dose rings; opening the app then changes nothing', async () => {
      await ring(b);
      await shadeIs('a later dose', `s:${a}`, `s:${b}`);
      r.later = await counts(`s:${b}`);
      expect(r.later.posted === 1 && r.later.alerted === 1, `the later dose ${JSON.stringify(r.later)}`);
      await shot('later-dose');
      await open();
      await shadeIs('the app opened', `s:${a}`, `s:${b}`);
      expect((await counts(`s:${a}`)).posted === 2, 'posted again by opening the app');
      await close();
    });

    // The one case the update from 1.0 can't know (Miles 123163): it must work from this version on.
    await ctx.step('rang, the app opened without taking it, closed, the next update: it is back', async () => {
      const rows = (await shell(`cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml`)).match(/name="rows">([^<]*)</)[1];
      expect(!rows.includes(`s:${b}`), 'invalid setup: the page\'s list still has the row that rang');
      const versions = await update(new2);
      await shadeIs('opened without taking, then the next update', `s:${a}`, `s:${b}`);
      r.openedFirst = { versions, ...(await counts(`s:${b}`)) };
      expect(r.openedFirst.posted === 2 && r.openedFirst.alerted === 1, `posted and alerted ${JSON.stringify(r.openedFirst)}`);
      await shot('opened-first-after');
    });

    await ctx.step('one taken in the app, then an update: only the open one is back', async () => {
      const page = await open();
      await page.evaluate(async (slot) => {
        const med = (await window.apiCall('/api/medications', 'GET')).find((m) => m.name === 'QA pill 14');
        await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: new Date(slot * 1000).toISOString(), medication_ids: [med.id] });
      }, b);
      await until('the taken dose leaves the shade', async () => !(await shade()).includes(`s:${b}`));
      await close();
      await shadeIs('one taken in the app', `s:${a}`);
      await update(new2);
      await shadeIs('one taken, then an update', `s:${a}`);
      r.taken = await counts(`s:${a}`);
      expect(r.taken.posted === 4 && r.taken.alerted === 1, `posted and alerted ${JSON.stringify(r.taken)}`);
      await shot('taken-after');
    });

    await ctx.step('swiped away: it stays away', async () => {
      await shell('cmd statusbar expand-notifications');
      await sleep(2000);
      const { bounds: at } = await device.info({ text: /.*QA pill 13.*/ });
      const y = Math.round(at.y + at.height / 2);
      await shell(`input swipe 200 ${y} 1000 ${y} 500`);
      await sleep(3000);
      r.dismissed = (await shade()).length ? 'Clear all' : 'swipe'; // the software GPU can swallow the swipe
      if (r.dismissed !== 'swipe') await device.tap({ text: 'Clear all' });
      await until('the swiped reminder leaves the shade', async () => !(await shade()).length, 15_000);
      await shell('cmd statusbar collapse');
      await close();
      await update(new2);
      await shadeIs('swiped away, then an update');
    });

    await ctx.step('snoozed: it stays away, and comes back when the snooze ends', async () => {
      await ring(c);
      await shell('cmd statusbar expand-notifications');
      await sleep(2000);
      if (!(await device.wait({ text: 'Snooze 30 min' }, { timeout: 5000 }).then(() => true, () => false))) await device.tap({ desc: /Expand.*/ });
      await device.tap({ text: 'Snooze 30 min' });
      const pressed = await deviceNow();
      await until('the snoozed reminder leaves the shade', async () => !(await shade()).length, 15_000);
      await shell('cmd statusbar collapse');
      await update(new2);
      await shadeIs('snoozed, then an update');
      await setClock(pressed + 1800 - 8);
      await until('the snoozed reminder is back', async () => (await shade()).includes(`s:${c}`), 90_000);
      await shadeIs('the snooze over', `s:${c}`);
      await shot('snooze-over');
    });

    await ctx.step('tapped, then an update while the app is in front: it stays away', async () => {
      await shell('cmd statusbar expand-notifications');
      await sleep(2000);
      await device.tap({ text: /.*QA pill 15.*/ });
      await until('the app in front', () => ctx.inForeground());
      await until('the tapped reminder leaves the shade', async () => !(await shade()).length, 15_000);
      await update(new2);
      await shadeIs('tapped, then an update');
    });
  } finally {
    await shell(`date @${Math.floor(Date.now() / 1000)}`).catch(() => ''); // the runner's clock
    await shell(`settings put global auto_time ${auto === '0' ? 0 : 1}`);
    ctx.log('updateReminders', JSON.stringify(r, null, 2));
  }
}
