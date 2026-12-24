// A reminder press on a completely full disk (bd med-5zu8, testscenarios/android/reminder-press-full-phone.yaml).
// Three rounds: Take on a real medicine's dose, Skip and Snooze 30 min on a BP and a weight row. Each time:
// the app closed, the reminder in the shade, the disk filled, the button pressed → the reminder stays and nothing
// is on the disk, also after the process ended; room made, the same button pressed again → the reminder goes and
// the press is on the disk once. Snooze: one alarm, 30 minutes after the second press, and none from the first.
// Take, on the next open: the dose taken once, at the second press; the stock down by one; still so one open later.
// results.reminderPressFull has the checks.
import { makeDisk } from '../full-disk.mjs';
import { call, expect } from '../local-state-lib.mjs';

export const retry = false;

export default async function reminderPressFull(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.reminderPressFull = { api: await shell('getprop ro.build.version.sdk') });
  const disk = makeDisk(ctx);
  const FILE = `/data/user_de/0/${pkg}/shared_prefs/reminders.xml`;
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  const now = async () => Number(await shell('date +%s'));
  // As Android reads it: a failed write leaves the old list in the .bak and no file beside it.
  const prefs = () => shell(`cat ${FILE}.bak 2>/dev/null || cat ${FILE}`);
  const pressesOnDisk = async (action) => (await prefs()).split(`&quot;action&quot;:&quot;${action}&quot;`).length - 1;
  const posted = async (tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|')).some((k) => k[1] === pkg && k[3] === tag);
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"; true`))
    .split('\n').filter(Boolean).map((l) => Math.round(Number((l.match(/origWhen (\d+)/) || [])[1]) / 1000));
  /** Our receiver's own lines: what each press came to. */
  const said = async (action) => [...(await shell('logcat -d -s Notifications; true')).matchAll(/button (\w+) queued=(\w+)/g)].filter((m) => m[1] === action).map((m) => m[2]);
  const until = async (fn, what, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) if (await fn()) return;
    throw new Error(what);
  };
  const kill = async () => {
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}; true`);
    if (pid) await shell(`kill -9 ${pid}; true`);
    await until(async () => !(await shell(`pidof ${pkg}; true`)), 'the app still runs');
  };
  /**
   * The button's middle in the open shade; a collapsed card is expanded by a swipe on its text, else by its chevron.
   * From uiautomator's dump, not Playwright's driver: that one finds nothing on a full disk (run 51544082724).
   */
  const show = async (label, card) => {
    await shell('cmd statusbar expand-notifications');
    for (let i = 0; i < 6; i++) {
      await sleep(2000);
      const xml = await shell('rm -f /data/local/tmp/qa-press.xml; uiautomator dump /data/local/tmp/qa-press.xml >/dev/null 2>&1; cat /data/local/tmp/qa-press.xml; true');
      const at = (attr) => xml.match(new RegExp(`${attr}[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`))?.slice(1).map(Number);
      const middle = ([x1, y1, x2, y2]) => `${(x1 + x2) >> 1} ${(y1 + y2) >> 1}`;
      const button = at(`text="${label}"`);
      if (button) return middle(button);
      const text = at(`text="[^"]*${card}"`);
      const chevron = at('content-desc="Expand[^"]*"');
      if (text) await shell(`input swipe ${text[0] + 40} ${text[1]} ${text[0] + 40} ${text[3] + 500} 300`);
      else if (chevron) await shell(`input tap ${middle(chevron)}`);
    }
    await ctx.shot(`no-button-${label.split(' ')[0]}`);
    throw new Error(`no "${label}" in the shade`);
  };

  /** From a stored row to the second press. Returns when that press was made. */
  const round = async (label, action, tag, card) => {
    const s = (r[action] = {});
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    await kill();
    await until(() => posted(tag), `${label}: the reminder never came`, 240_000);
    await kill(); // the alarm's own process
    try {
      await disk.fill();
      const button = await show(label, card);
      await disk.topUp();
      const before = { file: await prefs(), alarms: await alarms() };
      await shell(`input tap ${button}`);
      await until(async () => (await said(action)).length === 1, `${label}: the press did not arrive`);
      await sleep(2000);
      s.full = { said: await said(action), posted: await posted(tag), onDisk: await pressesOnDisk(action) };
      expect(s.full.said[0] === 'false', `${label}: stored on a full disk, so the disk was not full`);
      expect(s.full.posted, `${label}: the reminder went although nothing was stored`);
      expect((await prefs()) === before.file, `${label}: the stored list changed`);
      expect(JSON.stringify(await alarms()) === JSON.stringify(before.alarms), `${label}: the alarms changed`);
      await ctx.shot(`${action}-full`);
      await kill();
      expect((await posted(tag)) && (await pressesOnDisk(action)) === 0, `${label}: after the process ended`);
    } finally {
      await disk.room();
    }
    await sleep(3000);
    expect((await posted(tag)) && (await pressesOnDisk(action)) === 0, `${label}: with room, before the second press`);
    const again = await show(label, card);
    const pressed = await now();
    await shell(`input tap ${again}`);
    await until(async () => !(await posted(tag)), `${label}: the reminder stayed with room`);
    s.room = { said: await said(action), onDisk: await pressesOnDisk(action) };
    expect(JSON.stringify(s.room.said) === '["false","true"]' && s.room.onDisk === 1, `${label}: ${JSON.stringify(s.room)}`);
    await shell('cmd statusbar collapse');
    return pressed;
  };

  await ctx.launchLocal('today');
  let page = await ctx.launchLocal(undefined, { extra: false });
  const name = `QA full ${Date.now() % 1_000_000}`;

  await ctx.step('Take: full disk, nothing happens; with room the dose counts once, the stock drops by one', async () => {
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' }); // the scene may pin the page's clock
    await ctx.waitLocalReady(page);
    const slot = await page.evaluate(async (n) => {
      const at = Math.ceil((Date.now() + 90_000) / 60_000) * 60_000;
      const d = new Date(at);
      const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      await window.apiCall('/api/medications', 'POST', { name: n, dosage: '5mg', inventory_count: 10, schedule: JSON.stringify({ type: 'daily', times: [time] }) });
      return at / 1000;
    }, name);
    const tag = `s:${slot}`;
    await until(async () => (await prefs()).includes(tag), `no stored row for ${tag}`, 30_000);
    const pressed = await round('Take', 'take', tag, 'Medication time');
    const seen = () => page.evaluate(async (n) => {
      const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications;
      const id = v.items.find((m) => m.name === n)?.id;
      const stock = (await window.apiCall('/api/medications')).find((m) => m.name === n)?.inventory_count;
      return { stock, taken: v.intakes.filter((i) => String(i.medication_id) === String(id) && i.status === 'TAKEN').map((i) => Date.parse(i.taken_at) / 1000) };
    }, name);
    for (const where of ['open', 'reopened']) {
      page = await ctx.launchLocal(undefined, { extra: false });
      await until(async () => (await seen()).taken.length > 0, `${where}: the dose was not taken`, 60_000);
      await sleep(5000); // a second one would come now
      const got = (r.take[where] = await seen());
      expect(got.taken.length === 1 && got.stock === 9, `${where}: ${JSON.stringify(got)}`);
      expect(Math.abs(got.taken[0] - pressed) <= 15, `${where}: taken at ${got.taken[0]}, pressed at ${pressed}`);
    }
    expect((await pressesOnDisk('take')) === 0, 'the press is still queued after the app took it');
  });

  /** A synthetic row; the page's own lists and drains are held off, they would take it away. */
  const row = async (tag, body) => {
    page = await ctx.launchLocal(undefined, { extra: false });
    await page.evaluate(() => {
      const n = window.LocalNotifications.__native;
      const real = n.call.bind(n);
      const held = { 'notifications.schedule': 0, 'notifications.actions': [], 'notifications.ackActions': true };
      n.call = (op, args) => (op in held ? Promise.resolve(held[op]) : real(op, args));
    });
    await sleep(3000);
    const at = await now();
    const res = await call(page, 'notifications.schedule', { openTags: [tag], items: [{ title: 'Med Tracker', url: '/?section=health', tag, slotUnix: at, actions: ['snooze', 'skip'], fireAtUnix: at + 25, body }] });
    expect(res.ok && res.result === 1, `schedule: ${JSON.stringify(res)}`);
  };

  await ctx.step('Skip: the same, no alarm left', async () => {
    await row('bp:55001', 'QA full bp');
    await round('Skip', 'skip', 'bp:55001', 'QA full bp');
    expect((await alarms()).length === 0, `an alarm is left: ${await alarms()}`);
  });

  await ctx.step('Snooze 30 min: the same, one alarm 30 minutes after the second press', async () => {
    await row('wt:55002', 'QA full weight');
    const pressed = await round('Snooze 30 min', 'snooze', 'wt:55002', 'QA full weight');
    const set = await alarms();
    expect(set.length === 1 && set[0] - pressed >= 1800 && set[0] - pressed <= 1815, `alarms ${set}, pressed ${pressed}`);
  });
  r.ok = true;
  ctx.log('REMINDER PRESS FULL', JSON.stringify(r));
}
