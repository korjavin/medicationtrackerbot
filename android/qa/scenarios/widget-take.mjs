// Take, Undo and Log on the Today widget (bd med-3p2h.3), local mode, the page's own lists, no stubs:
// 1. Take with the app closed and no network, then Undo: the dose is open again, nothing is queued;
// 2. Take again: after its minute it is in the reminder queue on the disk, still without the app;
// 3. the app opens (offline): one TAKEN record at the time of the tap, the stock down by one;
// 4. a dose taken in the app, tapped again on the widget (an older list): still one record, the stock unchanged;
// 5. four hours late: Log opens the app and records nothing.
// The home screen is the debug-only QaWidgetHost. results.widgetTake has the checks.

// No retry: the run moves the clock.
export const retry = false;

const DAY = 86_400;
const START_STOCK = 30;
const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function widgetTake(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.widgetTake = {});
  const raw = (path) => shell(`run-as ${pkg} cat ${path} ${path}.bak 2>/dev/null; true`);
  const presses = () => raw(`/data/data/${pkg}/shared_prefs/widget-presses.xml`);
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
    const page = await ctx.launchLocal(undefined, { extra: false });
    expect(!(await page.evaluate(() => !!window.Date.wgQAPinned)), 'the page clock is pinned');
    return page;
  };
  const addMed = (page, name, hhmm) => page.evaluate(([n, t, c]) => window.apiCall('/api/medications', 'POST',
    { name: n, dosage: '5 mg', inventory_count: c, schedule: JSON.stringify({ type: 'daily', times: [t] }) }), [name, hhmm, START_STOCK]);
  /** The TAKEN records and the stock of `name`, as the app has them. */
  const state = (page, name) => page.evaluate(async (n) => {
    const med = (await window.apiCall('/api/medications')).find((m) => m.name === n);
    const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications;
    return { stock: med.inventory_count, taken: v.intakes.filter((i) => String(i.medication_id) === String(med.id) && i.status === 'TAKEN').map((i) => Date.parse(i.taken_at) / 1000) };
  }, name);
  const listHas = (name) => until(`${name} in the stored list`, async () => (await raw(`/data/data/${pkg}/shared_prefs/widget.xml`)).includes(name));

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await shell(`appwidget grantbind --package ${pkg} --user 0`);
  await shell('svc power stayon true');
  const autoTime = await shell('settings get global auto_time');
  const started = { device: await deviceNow(), host: Date.now() };

  try {
    await shell('settings put global auto_time 0');
    // Tomorrow: the seeded vault's dose history starts today (the scene's clock).
    const day = await shell(`date -d @${started.device + DAY} +%Y-%m-%d`);
    const [t1000, t1200] = await Promise.all(['10:00', '12:00'].map(async (t) => Number(await shell(`date -d '${day} ${t}' +%s`))));

    let page = await ctx.step('a vault with two medicines, and the widgets', async () => {
      const p = await ctx.launchLocal('today');
      await p.evaluate(async () => {
        const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        v.data.medications.items = [];
        v.data.medications.intakes = [];
        return window.CloudVault.importAll(JSON.stringify(v), { mode: 'replace' });
      });
      await setClock(t1000 - 600);
      await home();
      await ctx.waitFor({ text: "Open the app to see today's doses" }, 30_000);
      const p2 = await open();
      await addMed(p2, 'Candecor', '10:00');
      await addMed(p2, 'Magnesium', '12:00');
      await listHas('Magnesium');
      return p2;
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
      const got = await until('the dose taken in the app', async () => { const s = await state(page, 'Candecor'); return s.taken.length && s; });
      r.candecor = got;
      expect(got.taken.length === 1 && Math.abs(got.taken[0] - r.pressedAt) <= 10, `taken ${JSON.stringify(got)}, pressed ${r.pressedAt}`);
      expect(got.stock === START_STOCK - 1, `stock ${got.stock}`);
      await until('an empty queue', async () => !(await queue()).includes(TAKE));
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

    await ctx.step('5. four hours late: Log opens the app and records nothing', async () => {
      await addMed(page, 'Metformin', '12:30');
      await listHas('Metformin');
      await setClock(t1200 + 1800 + 4 * 3600 + 60);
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
  } finally {
    await shell('svc wifi enable').catch(() => '');
    await shell('svc data enable').catch(() => '');
    await shell(`date @${started.device + Math.round((Date.now() - started.host) / 1000)}`).catch(() => '');
    await shell(`settings put global auto_time ${autoTime === '0' ? 0 : 1}`).catch(() => '');
    ctx.log('widgetTake', JSON.stringify(r, null, 2));
  }
}
