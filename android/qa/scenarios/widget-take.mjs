// Take, Undo and Log on the Today widget (bd med-3p2h.3), local mode, the page's own lists (bd med-3p2h.1), no stubs:
// 1. Take with the app closed and no network, then Undo: the dose is open again, nothing is queued;
//    1b. a reminder that comes due in the Undo minute is silent, and after Undo it rings once (bd med-3p2h.9);
// 2. Take again: after its minute it is in the reminder queue on the disk, still without the app;
// 3. the app opens (offline): one TAKEN record at the time of the tap, the stock down by one;
// 4. a dose taken in the app, tapped again on the widget (an older list): still one record, the stock unchanged;
//    then 50 presses of other buttons fill the queue in a Take's minute: it waits, and is stored with its own time;
//    and the same dose taken on the widget and on the reminder, in both orders: one record;
// 5. four hours late: Log opens the app and records nothing;
// 6. erase, 7. switch to an account: a list accepted right before the clearing and a Take still in its minute.
//    No name in the file or on the home screen, and the Take never reaches the queue or the next vault.
// Claims the run's one invite. The home screen is the debug-only QaWidgetHost. results.widgetTake has the checks.

import { claimAccount } from './smoke.mjs';

// No retry: the run moves the clock and claims the invite.
export const retry = false;

const DAY = 86_400;
const START_STOCK = 30;
const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function widgetTake(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.widgetTake = {});
  if (!ctx.claimUrl) throw new Error('QA_CLAIM_URL unset (no local cloud)');
  const claimHost = new URL(ctx.claimUrl).host;
  const raw = (path) => shell(`run-as ${pkg} cat ${path} ${path}.bak 2>/dev/null; true`);
  const presses = () => raw(`/data/data/${pkg}/shared_prefs/widget-presses.xml`);
  const widget = () => raw(`/data/data/${pkg}/shared_prefs/widget.xml`);
  const queue = () => raw(`/data/user_de/0/${pkg}/shared_prefs/reminders.xml`);
  const TAKE = '&quot;action&quot;:&quot;take&quot;';
  const deviceNow = async () => Number(await shell('date +%s'));
  const setClock = async (unix) => { await shell(`date @${unix}`).catch(() => ''); expect(Math.abs((await deviceNow()) - unix) < 30, 'the clock did not move'); };
  // The emulator's launcher stops responding, and its dialog covers the widgets.
  const home = () => shell(`am force-stop com.google.android.apps.nexuslauncher; am start -W -f 0x10008000 -n ${pkg}/com.example.medtracker.QaWidgetHost`);
  const shows = (text, timeout = 5000) => device.wait({ text }, { timeout }).then(() => true, () => false);
  const until = async (what, fn, timeout = 60_000) => {
    for (const end = Date.now() + timeout; ; await sleep(1000)) {
      const got = await fn();
      if (got) return got;
      expect(Date.now() < end, `timed out: ${what}; ${(await shell('logcat -d -s TodayWidget:I')).split('\n').slice(-4).join(' | ')}`);
    }
  };
  const inFront = async () => (await shell('dumpsys activity activities')).split('\n').some((l) => /ResumedActivity/.test(l) && l.includes('.MainActivity'));
  /** Closed as the system or a swipe closes it; the widgets come back in a process without the page. */
  const closeApp = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}`).catch(() => '');
    if (pid) await shell(`kill -9 ${pid}`);
    await home();
  };
  const open = async () => {
    const page = await ctx.launchLocal(undefined, { extra: false, softAuthn: true });
    expect(!(await page.evaluate(() => !!window.Date.wgQAPinned)), 'the page clock is pinned');
    return page;
  };
  /**
   * Setup only: the emulator's Play services crash now and then, and Android kills the app with them (it reads their
   * fonts). Then `fn` runs again, twice at most. Never around a dose step: a phone can do that too, and there a dose
   * must still be logged once.
   */
  const pastPlayServicesCrash = async (fn) => {
    const lastKill = async () => (await shell('logcat -d -s ActivityManager:I')).split('\n')
      .filter((l) => l.includes(`:${pkg}/`) && /Killing .*depends on provider .* in dying proc com\.google\.android\.gms/.test(l)).pop();
    for (let left = 2; ; left--) {
      const before = await lastKill();
      try { return await fn(); } catch (e) {
        await sleep(1000);
        const kill = await lastKill();
        if (!left || !kill || kill === before) throw e;
        (r.playServicesKills ||= []).push(kill);
        ctx.log(`::warning::SETUP REPEATED: Play services crashed and Android killed the app with them: ${kill}`);
      }
    }
  };
  const addMed = (page, name, hhmm) => page.evaluate(([n, t, c]) => window.apiCall('/api/medications', 'POST',
    { name: n, dosage: '5 mg', inventory_count: c, schedule: JSON.stringify({ type: 'daily', times: [t] }) }), [name, hhmm, START_STOCK]);
  /** The TAKEN records and the stock of `name`, as the app has them. */
  const state = (page, name) => page.evaluate(async (n) => {
    const med = (await window.apiCall('/api/medications')).find((m) => m.name === n);
    const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications;
    return { stock: med.inventory_count, taken: v.intakes.filter((i) => String(i.medication_id) === String(med.id) && i.status === 'TAKEN').map((i) => Date.parse(i.taken_at) / 1000) };
  }, name);
  const listHas = (name) => until(`${name} in the stored list`, async () => (await widget()).includes(name));

  /** `name` due and taken on the widget, still in its minute; then a new list, accepted, and `op` right behind it. */
  const clearBehindAList = async (page, name, op, args) => {
    const slot = (Math.floor((await deviceNow()) / 60) + 2) * 60;
    await addMed(page, name, await shell(`date -d @${slot} +%H:%M`));
    await listHas(name);
    await setClock(slot + 60);
    await home(); // the page lives on behind it: in front it would take the press over at once
    await ctx.waitFor({ text: 'Take' }, 30_000);
    await device.tap({ text: 'Take' });
    await ctx.waitFor({ text: 'Undo' }, 15_000);
    const list = JSON.parse(/<string name="list">([\s\S]*?)<\/string>/.exec(await widget())[1]
      .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
    list.generatedAtUnix = await deviceNow();
    expect((await presses()).includes(name) && JSON.stringify(list).includes(name), 'nothing there to be lost');
    const set = await page.evaluate(async ([l, o, a]) => {
      const n = window.LocalNotifications.__native;
      const answer = await n.call('widget.set', l);
      n.call(o, a).catch(() => {});
      return answer;
    }, [list, op, args]);
    expect(set?.stored === true, `the list before the clearing was not accepted: ${JSON.stringify(set)}`);
    await until('the clearing', async () => !(await presses()).includes('atMs'), 20_000);
    // Longer than the minute: the redraw that would have handed the Take over is due in between.
    for (const end = Date.now() + 80_000; Date.now() < end; await sleep(1000)) {
      expect(!(await widget()).includes(name) && !(await presses()).includes(name), `"${name}" is on the phone after ${op}`);
      expect(!(await queue()).includes(TAKE), `the Take reached the queue after ${op}`);
    }
    await home();
    await sleep(2000);
    expect(!(await shows(new RegExp(`.*${name}.*`), 2000)), `"${name}" is on the home screen after ${op}`);
    await ctx.shot(op.replace('.', '-'));
  };
  /** Every dose record of the open vault that says TAKEN. */
  const takenAnywhere = (page) => page.evaluate(async () => JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications.intakes.filter((i) => i.status === 'TAKEN').length);

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await shell(`appwidget grantbind --package ${pkg} --user 0`);
  await shell('svc power stayon true');
  const autoTime = await shell('settings get global auto_time');
  const started = { device: await deviceNow(), host: Date.now() };

  const realClock = () => shell(`date @${started.device + Math.round((Date.now() - started.host) / 1000)}`).catch(() => '');

  try {
    await shell('settings put global auto_time 0');
    await shell('settings put global heads_up_notifications_enabled 0'); // a reminder's own Take over the widgets
    // Tomorrow: the seeded vault's dose history starts today (the scene's clock).
    const day = await shell(`date -d @${started.device + DAY} +%Y-%m-%d`);
    const [t1000, t1200] = await Promise.all(['10:00', '12:00'].map(async (t) => Number(await shell(`date -d '${day} ${t}' +%s`))));

    let page = await ctx.step('a vault with two medicines, and the widgets', async () => {
      const empty = async (p) => p.evaluate(async () => {
        const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        v.data.medications.items = [];
        v.data.medications.intakes = [];
        return window.CloudVault.importAll(JSON.stringify(v), { mode: 'replace' });
      });
      await pastPlayServicesCrash(async () => empty(await ctx.launchLocal('today')));
      await setClock(t1000 - 600);
      await home();
      await ctx.waitFor({ text: "Open the app to see today's doses" }, 30_000);
      return pastPlayServicesCrash(async () => {
        const p = await open();
        await empty(p); // a repeat: none of them twice
        await addMed(p, 'Candecor', '10:00');
        await addMed(p, 'Magnesium', '12:00');
        await listHas('Magnesium');
        await state(p, 'Magnesium'); // the page is still there
        return p;
      });
    });

    await ctx.step('1. the app closed, no network: Take, then Undo', async () => {
      await shell('svc wifi disable');
      await shell('svc data disable');
      await closeApp();
      await setClock(t1000 + 60);
      await home();
      await ctx.waitFor({ text: 'Take' }, 30_000);
      await ctx.shot('take');
      await device.tap({ text: 'Take' });
      await ctx.waitFor({ text: 'Undo' }, 15_000);
      expect(await shows('1 of 2 doses'), 'the Take does not count');
      expect(await shows(/Taken 10:0\d/), 'no "Taken 10:0x"');
      expect((await presses()).includes('atMs'), 'the press is not on the disk');
      await ctx.shot('undo');
      await sleep(1500);
      await device.tap({ text: 'Undo' });
      await ctx.waitFor({ text: 'Take' }, 15_000);
      expect(await shows('0 of 2 doses'), 'the dose still counts after Undo');
      expect(!(await presses()).includes('atMs'), 'the press is still on the disk after Undo');
      expect(!(await queue()).includes(TAKE), 'Undo left a Take in the queue');
    });

    await ctx.step('1b. a reminder due in the Undo minute: silent, after Undo it rings once', async () => {
      const fires = async () => [...(await shell('logcat -d -s Notifications:I')).matchAll(/fire posted (\d+) of \d+/g)].map((m) => Number(m[1]));
      const before = (await fires()).length;
      const since = async () => (await fires()).slice(before);
      await setClock(t1000 + 3600 - 25); // the dose's repeat after an hour
      await device.tap({ text: 'Take' });
      await ctx.waitFor({ text: 'Undo' }, 15_000);
      expect((await since()).length === 0, 'the reminder came before the Take');
      await until('the reminder due', async () => (await since()).length, 45_000);
      expect((await since()).join() === '0', `rang in the minute: ${await since()}`);
      await device.tap({ text: 'Undo' });
      await until('the reminder after Undo', async () => (await since()).length > 1, 30_000);
      await sleep(10_000);
      r.ringsAroundUndo = await since();
      expect(r.ringsAroundUndo.join() === '0,1', `rings ${r.ringsAroundUndo}, not one after Undo`);
      expect(!(await presses()).includes('atMs') && !(await queue()).includes(TAKE), 'Undo left a Take');
      await ctx.shot('undo-rang');
    });

    await ctx.step('2. Take again: in the queue after its minute, without the app', async () => {
      r.pressedAt = await deviceNow();
      await device.tap({ text: 'Take' });
      await ctx.waitFor({ text: 'Undo' }, 15_000);
      expect(!(await queue()).includes(TAKE), 'queued while Undo is still there');
      await until('the Take in the queue', async () => (await queue()).includes(TAKE), 240_000);
      r.queuedAfterS = (await deviceNow()) - r.pressedAt;
      expect(r.queuedAfterS >= 58, `queued after ${r.queuedAfterS} s, Undo had less than its minute`);
      expect(!(await presses()).includes('atMs'), 'the press is still saved after the hand-over');
      expect(!(await shows('Undo', 1000)) && !(await shows(/Candecor.*/, 500)), 'the row stayed after the minute');
      expect(await shows('1 of 2 doses'), 'the queued Take does not count');
      await ctx.shot('queued');
    });

    await ctx.step('3. the app opens: one dose at the time of the tap, the stock down by one', async () => {
      page = await open();
      await until('the dose taken in the app', async () => (await state(page, 'Candecor')).taken.length);
      await until('an empty queue', async () => !(await queue()).includes(TAKE)); // the stock is written after the dose
      const got = r.candecor = await state(page, 'Candecor');
      expect(got.taken.length === 1 && Math.abs(got.taken[0] - r.pressedAt) <= 10, `taken ${JSON.stringify(got)}, pressed ${r.pressedAt}`);
      expect(got.stock === START_STOCK - 1, `stock ${got.stock}`);
      await closeApp();
      page = await open();
      r.candecorRestarted = await state(page, 'Candecor');
      expect(JSON.stringify(r.candecorRestarted) === JSON.stringify(got), `after a restart ${JSON.stringify(r.candecorRestarted)}`);
    });

    await ctx.step('4. taken in the app, then tapped on a widget with an older list: one dose', async () => {
      await setClock(t1200 + 60);
      page = await open();
      await listHas('Magnesium');
      await sleep(5000); // the start's own lists are through
      // From here on no list reaches the phone: the widget keeps offering the dose.
      await page.evaluate(() => {
        const n = window.LocalNotifications.__native;
        const call = n.call.bind(n);
        n.call = (op, args) => (op === 'widget.set' ? Promise.resolve({ stored: true }) : call(op, args));
      });
      await page.evaluate(async (u) => {
        const med = (await window.apiCall('/api/medications')).find((m) => m.name === 'Magnesium');
        await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: new Date(u * 1000).toISOString(), medication_ids: [med.id] });
      }, t1200);
      r.takenInApp = await state(page, 'Magnesium');
      expect(r.takenInApp.taken.length === 1 && r.takenInApp.stock === START_STOCK - 1, `in the app ${JSON.stringify(r.takenInApp)}`);
      await sleep(5000);
      await closeApp();
      await ctx.waitFor({ text: 'Take' }, 30_000);
      await device.tap({ text: 'Take' });
      await ctx.waitFor({ text: 'Undo' }, 15_000);
      await until('the second Take in the queue', async () => (await queue()).includes(TAKE), 240_000);
      page = await open();
      await until('the second Take replayed', async () => !(await queue()).includes(TAKE));
      r.magnesium = await state(page, 'Magnesium');
      expect(JSON.stringify(r.magnesium) === JSON.stringify(r.takenInApp), `after the widget's Take ${JSON.stringify(r.magnesium)}`);
    });

    await ctx.step('4b. the queue is full at the end of the minute: the Take waits and the app stores it', async () => {
      await addMed(page, 'Lisinopril', '12:20');
      await listHas('Lisinopril');
      await setClock(t1200 + 1260);
      await closeApp();
      await ctx.waitFor({ text: 'Take' }, 30_000);
      const pressedAt = await deviceNow();
      await device.tap({ text: 'Take' });
      await ctx.waitFor({ text: 'Undo' }, 15_000);
      // Long expired snoozes: the page replays them without a write.
      const others = JSON.stringify(Array.from({ length: 50 }, (_, i) => (
        { id: `qa-${i}`, action: 'snooze', tag: `s:${i + 1}`, slotUnix: i + 1, medIds: ['qa'], atUnix: pressedAt - 7200 }))).replaceAll('"', '&quot;');
      const file = `/data/user_de/0/${pkg}/shared_prefs/reminders.xml`;
      const xml = await shell(`run-as ${pkg} cat ${file}`);
      const full = xml.replace(/(<string name="actions@[^"]*">)[^<]*/, `$1${others}`);
      expect(full.includes('qa-49'), 'no queue in the file to fill');
      await shell('input keyevent KEYCODE_HOME');
      await sleep(1000);
      await shell(`kill -9 $(pidof ${pkg}); echo ${Buffer.from(full).toString('base64')} | base64 -d | run-as ${pkg} sh -c 'cat > ${file}'`);
      await home();
      const waits = /.*[Oo]pen the app to save it/;
      await until('the waiting row', () => shows(waits, 1000), 240_000);
      const both = async () => (await presses()).includes('atMs') && !(await queue()).includes(TAKE) && (await queue()).includes('qa-0&quot;');
      expect(await both(), 'the Take or the oldest press is gone');
      await ctx.shot('queue-full');
      const scale = await shell('settings get system font_scale');
      await shell('settings put system font_scale 2.0');
      await closeApp();
      const drawn = async () => (await shell('logcat -d -s TodayWidget:I')).split(' drew ').length;
      const before = await drawn();
      await setClock((await deviceNow()) + 5); // redraws: the layout is chosen by the text size at drawing; Android tells apps only of a change above 1 s
      await until('the redraw in large text', async () => (await drawn()) > before);
      expect(await shows(waits, 15_000), 'no waiting row in large text');
      await sleep(2000);
      await ctx.shot('queue-full-large');
      await shell(`settings put system font_scale ${scale}`);
      expect(await both(), 'the Take or the oldest press is gone after a restart');
      page = await open();
      await until('the waiting Take stored', async () => (await state(page, 'Lisinopril')).taken.length);
      await until('an empty queue', async () => !/&quot;id&quot;/.test((/<string name="actions@[^"]*">([^<]*)/.exec(await queue()) || [])[1] || '') && !(await presses()).includes('atMs'));
      r.lisinopril = await state(page, 'Lisinopril');
      expect(r.lisinopril.taken.length === 1 && Math.abs(r.lisinopril.taken[0] - pressedAt) <= 10 && r.lisinopril.stock === START_STOCK - 1,
        `pressed ${pressedAt}, stored ${JSON.stringify(r.lisinopril)}`);
    });

    await ctx.step('4c. the same dose on the widget and on the reminder, in both orders: one dose', async () => {
      const takes = async () => (await queue()).split(TAKE).length - 1;
      const posted = async (tag) => (await shell('dumpsys notification --noredact')).split('NotificationRecord(')
        .some((n) => n.includes(`pkg=${pkg}`) && new RegExp(`tag=${tag}[\\s)]`).test(n));
      const takeOnTheReminder = async (tag) => {
        await shell('am start -W -a android.settings.SETTINGS'); // no widget behind the shade
        await shell('cmd statusbar expand-notifications');
        await sleep(1500);
        if (!(await shows('Take', 3000))) await device.tap({ desc: /Expand.*/ });
        await ctx.shot(`reminder-${tag.replace(':', '-')}`);
        await device.tap({ text: 'Take' });
        await until('the reminder gone', async () => !(await posted(tag)), 20_000);
        await shell('cmd statusbar collapse');
      };
      const once = async (name, pressedAt) => {
        page = await open();
        await until(`${name} stored`, async () => (await state(page, name)).taken.length);
        await until('an empty queue', async () => !(await takes()));
        const got = await state(page, name);
        expect(got.taken.length === 1 && Math.abs(got.taken[0] - pressedAt) <= 10 && got.stock === START_STOCK - 1, `${name}: pressed ${pressedAt}, stored ${JSON.stringify(got)}`);
        return got;
      };

      // The widget first: its press is still in its minute when the reminder's button queues one.
      await addMed(page, 'Bisoprolol', '12:30');
      await listHas('Bisoprolol');
      await closeApp();
      await setClock(t1200 + 1800 + 5);
      await home();
      await ctx.waitFor({ text: 'Take' }, 30_000);
      await until('the reminder', () => posted(`s:${t1200 + 1800}`), 90_000); // a saved Take would hold it back
      const widgetAt = await deviceNow();
      await device.tap({ text: 'Take' });
      await ctx.waitFor({ text: 'Undo' }, 15_000);
      await takeOnTheReminder(`s:${t1200 + 1800}`);
      expect((await takes()) === 1 && (await presses()).includes('atMs'), 'not both presses there');
      await home();
      await until('the end of the minute', async () => !(await presses()).includes('atMs'), 240_000);
      expect((await takes()) === 1, `${await takes()} Takes queued for one dose`);
      r.widgetThenReminder = await once('Bisoprolol', widgetAt);

      // The reminder first: the widget no longer offers the dose.
      await addMed(page, 'Ramipril', '12:45');
      await listHas('Ramipril');
      await closeApp();
      await setClock(t1200 + 2700 + 5);
      await home();
      await ctx.waitFor({ text: 'Take' }, 30_000);
      await until('the reminder', () => posted(`s:${t1200 + 2700}`), 90_000);
      const reminderAt = await deviceNow();
      await takeOnTheReminder(`s:${t1200 + 2700}`);
      expect((await takes()) === 1 && !(await presses()).includes('atMs'), 'the reminder\'s Take is not the one in the queue');
      await home();
      expect(await shows('All done today', 15_000), 'the widget does not count the reminder\'s Take');
      expect(!(await shows('Take', 1000)), 'the widget still offers the dose');
      r.reminderThenWidget = await once('Ramipril', reminderAt);
    });

    await ctx.step('5. four hours late: Log opens the app and records nothing', async () => {
      await shell('svc wifi enable'); // the account of step 7 needs it
      await shell('svc data enable');
      await addMed(page, 'Metformin', '13:00');
      await listHas('Metformin');
      await setClock(t1200 + 3600 + 4 * 3600 + 60);
      await closeApp();
      await ctx.waitFor({ text: 'Log' }, 30_000);
      expect(!(await shows('Take', 500)), 'Take after four hours');
      await ctx.shot('log');
      await device.tap({ text: 'Log' });
      await until('the app in front', inFront, 20_000);
      expect(!(await presses()).includes('atMs') && !(await queue()).includes(TAKE), 'Log saved a Take');
      page = await ctx.attachPage();
      await ctx.waitLocalReady(page);
      await sleep(3000);
      await ctx.shot('log-opened');
      r.metformin = await state(page, 'Metformin');
      expect(r.metformin.taken.length === 0 && r.metformin.stock === START_STOCK, `Log recorded ${JSON.stringify(r.metformin)}`);
    });

    await ctx.step('6. erase right behind an accepted list, a Take in its minute', async () => {
      const before = await takenAnywhere(page);
      await clearBehindAList(page, 'Erasemed', 'local.reset', {});
      // Only the shell's half of an erase ran: the page's vault is still there, and a Take that survived would be in it.
      page = await open();
      await sleep(5000);
      r.takenAfterErase = await takenAnywhere(page);
      expect(r.takenAfterErase === before, `${r.takenAfterErase} taken after the erase, ${before} before it`);
    });

    await ctx.step('7. account switch right behind an accepted list, a Take in its minute', async () => {
      await realClock();
      page = await open();
      await clearBehindAList(page, 'Phonemed', 'local.leave', { url: ctx.claimUrl });
      await realClock();
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      page = await ctx.attachPage();
      expect(page, 'no WebView page after the switch');
      await page.waitForURL((u) => u.host === claimHost, { timeout: 60_000 });
      await page.locator('#create-passkey').waitFor({ timeout: 30_000 });
    });
    await claimAccount(ctx, page);
    await ctx.step('the account knows nothing of the Take', async () => {
      await sleep(5000);
      r.takenInAccount = await takenAnywhere(page);
      expect(r.takenInAccount === 0, `${r.takenInAccount} taken in the account`);
      expect(!(await queue()).includes(TAKE) && !(await widget()).includes('Phonemed'), 'something of the phone\'s vault is left');
    });
  } finally {
    await shell('svc wifi enable').catch(() => '');
    await shell('svc data enable').catch(() => '');
    await realClock();
    await shell('settings put global heads_up_notifications_enabled 1').catch(() => '');
    await shell(`settings put global auto_time ${autoTime === '0' ? 0 : 1}`).catch(() => '');
    ctx.log('widgetTake', JSON.stringify(r, null, 2));
  }
}
