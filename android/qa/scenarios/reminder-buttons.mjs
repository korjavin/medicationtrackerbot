// Take / Snooze 30 min on a dose reminder (bd med-inf4.6, epic med-inf4 G), local mode:
// 1. a dose row (tag + slotUnix + medIds + actions) posts with exactly "Take" and "Snooze 30 min";
//    a BP row and an old page's dose row (no actions) post with none;
// 2. Snooze from the shade: the notification goes, the queue holds one snooze (contract fields),
//    the live page gets wg:notification-action, the tag's repeat before +30 min never posts, the
//    alarm is armed at press + 30 min, and with the clock advanced past it the reminder is back;
// 3. Take on a locked device: the press asks for the PIN first (nothing queued, still in the
//    shade); after the PIN the notification goes, the queue holds the take, and no alarm is left.
// The page's own schedules are held off (as in reminder-tags); calls go through the saved bridge
// call. results.reminderButtons has the checks. Replay into the vault is med-inf4.5's (web).

const MED = 'QA dose reminder';
const REPEAT = 'QA dose repeat';
const BP = 'QA bp reminder';
const OLD = 'QA old page dose';
const TAG = 'qa:inf46';
const PIN = '1234';

// No retry: the run moves the clock and the PIN.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function reminderButtons(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.reminderButtons = {});
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  const deviceNow = async () => Number(await shell('date +%s'));
  const has = async (text) => (await shell('dumpsys notification --noredact')).includes(text);
  /**
   * Active tags of our package (`cmd notification list`: user|pkg|id|tag|uid), never an archive;
   * without the system's own auto-group summary (tag ranker_group), which is not the app's.
   */
  const active = async () => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .filter((k) => k[1] === pkg && k[3] !== 'ranker_group').map((k) => k[3]);
  const posted = async (tag) => (await active()).includes(tag);
  /** The shade shows `label` on the dose reminder: expand it (a swipe down on its text) when collapsed or grouped. */
  const showButton = async (label) => {
    for (let i = 0; i < 3; i++) {
      if (await device.wait({ text: label }, { timeout: 5000 }).then(() => true, () => false)) return;
      // The lock screen shows it collapsed: its expand chevron (desc "Expand…"), else a swipe down on its text.
      await shell('uiautomator dump /sdcard/qa-buttons.xml');
      const xml = await shell('cat /sdcard/qa-buttons.xml');
      const node = (attr) => xml.match(new RegExp(`${attr}[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
      const chevron = node('content-desc="Expand[^"]*"');
      const text = node(`text="${MED}"`);
      // The keyguard often dumps without our nodes: then the first card's place on this screen (pixel_6,
      // run 50085375687's shot: card y 0.24-0.33, chevron x 0.89) — a swipe down on it, then its chevron.
      const [w, h] = ((await shell('wm size')).match(/(\d+)x(\d+)/) || []).slice(1).map(Number);
      if (chevron) await shell(`input tap ${(+chevron[1] + +chevron[3]) >> 1} ${(+chevron[2] + +chevron[4]) >> 1}`);
      else if (text) await shell(`input swipe ${+text[1] + 40} ${text[2]} ${+text[1] + 40} ${+text[4] + 500} 300`);
      else if (i === 0) await shell(`input swipe ${w * 0.3 | 0} ${h * 0.29 | 0} ${w * 0.3 | 0} ${h * 0.6 | 0} 300`);
      else await shell(`input tap ${w * 0.893 | 0} ${h * 0.285 | 0}`);
      (r.expands ||= []).push(chevron ? 'chevron' : text ? 'swipe' : i === 0 ? 'blind-swipe' : 'blind-chevron');
      (r.dumpSizes ||= []).push(xml.length);
      await sleep(1500);
    }
    await ctx.waitFor({ text: label }, 5000);
  };
  /** The button titles of the records posted under `tag` (dumpsys: actions={ [0] "Take" -> … }). */
  const buttons = async (tag) => (await shell('dumpsys notification --noredact')).split('NotificationRecord(')
    .filter((rec) => rec.includes(`pkg=${pkg}`) && new RegExp(`tag=${tag}[\\s)]`).test(rec))
    .map((rec) => [...rec.matchAll(/\[\d+\] "([^"]*)" ->/g)].map((m) => m[1]));
  /** Our pending alarms' trigger times, ms. */
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Number((l.match(/origWhen (\d+)/) || [])[1]));

  const page = await ctx.step('local mode', () => ctx.launchLocal('today'));
  const call = (op, args) => page.evaluate(([o, a]) => window.__qaCall(o, a)
    .then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: String(e && e.message) })), [op, args]);
  await page.evaluate(() => {
    const n = window.LocalNotifications.__native;
    window.__qaCall = n.call.bind(n);
    n.call = (op, args) => (op === 'notifications.schedule' ? Promise.resolve(0) : window.__qaCall(op, args));
    window.__qaActionEvents = 0;
    document.addEventListener('wg:notification-action', () => { window.__qaActionEvents += 1; });
  });

  let at = 0;
  let repeatAt = 0;
  await ctx.step('a dose row gets Take + Snooze 30 min; BP and an old page row get none', async () => {
    at = await deviceNow();
    repeatAt = at + 120;
    const dose = { title: 'Med Tracker', url: '/?section=today', tag: TAG, slotUnix: at, medIds: ['qa-m1'], actions: ['take', 'snooze'] };
    const items = [
      { ...dose, fireAtUnix: at + 25, body: MED },
      { ...dose, fireAtUnix: repeatAt, body: REPEAT },
      { fireAtUnix: at + 20, title: 'Med Tracker', body: BP, url: '/?section=health', tag: 'bp:qa46' },
      { fireAtUnix: at + 20, title: 'Med Tracker', body: OLD, url: '/?section=today', tag: 'qa:old46', slotUnix: at, medIds: ['qa-m2'] },
    ];
    r.scheduled = await call('notifications.schedule', { items, openTags: [TAG] });
    expect(r.scheduled.ok && r.scheduled.result === 4, `schedule ${JSON.stringify(r.scheduled)}`);
    await shell('input keyevent KEYCODE_HOME');
    for (const end = Date.now() + 150_000; !(await has(MED) && await has(BP) && await has(OLD)); await sleep(3000)) {
      expect(Date.now() < end, 'the three reminders never posted');
    }
    r.buttons = { med: await buttons(TAG), bp: await buttons('bp:qa46'), old: await buttons('qa:old46') };
    expect(r.buttons.med.length > 0 && r.buttons.med.every((b) => JSON.stringify(b) === '["Take","Snooze 30 min"]'), `dose buttons ${JSON.stringify(r.buttons.med)}`);
    expect(r.buttons.bp.length > 0 && r.buttons.bp.every((b) => b.length === 0), `BP buttons ${JSON.stringify(r.buttons.bp)}`);
    expect(r.buttons.old.length > 0 && r.buttons.old.every((b) => b.length === 0), `old-page buttons ${JSON.stringify(r.buttons.old)}`);
  });
  await shell('cmd statusbar expand-notifications');
  await sleep(1500);
  await ctx.shot('shade-three-reminders');
  await shell('cmd statusbar collapse');

  await ctx.step('Snooze 30 min: gone, queued, page told, the earlier repeat never posts, back at +30 min', async () => {
    // The next app open: BP and the old row are done (out of openTags), the dose repeat stays scheduled.
    const dose = { title: 'Med Tracker', url: '/?section=today', tag: TAG, slotUnix: at, medIds: ['qa-m1'], actions: ['take', 'snooze'] };
    r.rescheduled = await call('notifications.schedule', { items: [{ ...dose, fireAtUnix: repeatAt, body: REPEAT }], openTags: [TAG] });
    expect(r.rescheduled.ok && r.rescheduled.result === 1, `reschedule ${JSON.stringify(r.rescheduled)}`);
    await sleep(1500);
    expect(JSON.stringify(await active()) === JSON.stringify([TAG]), `shade before the press: ${JSON.stringify(await active())}`);
    await shell('cmd statusbar expand-notifications');
    await showButton('Snooze 30 min');
    await ctx.shot('shade-dose-buttons');
    const pressed = await deviceNow();
    await device.tap({ text: 'Snooze 30 min' });
    for (const end = Date.now() + 15_000; await posted(TAG); await sleep(1000)) expect(Date.now() < end, 'the snoozed notification stayed');
    await shell('cmd statusbar collapse');
    r.queue = await call('notifications.actions');
    const q = r.queue.ok && r.queue.result;
    expect(Array.isArray(q) && q.length === 1, `queue ${JSON.stringify(r.queue)}`);
    expect(JSON.stringify(Object.keys(q[0]).sort()) === '["action","atUnix","id","medIds","slotUnix"]', `fields ${Object.keys(q[0])}`);
    expect(q[0].action === 'snooze' && q[0].slotUnix === at && JSON.stringify(q[0].medIds) === '["qa-m1"]', 'snooze entry');
    expect(Math.abs(q[0].atUnix - pressed) <= 10 && /^[A-Za-z0-9_-]{1,64}$/.test(q[0].id), `atUnix ${q[0].atUnix} vs ${pressed}`);
    r.events = await page.evaluate(() => window.__qaActionEvents);
    expect(r.events === 1, `wg:notification-action fired ${r.events} times`);
    r.alarms = await alarms();
    const back = (q[0].atUnix + 1800) * 1000;
    expect(r.alarms.some((t) => Math.abs(t - back) <= 2000), `no alarm at press + 30 min: ${JSON.stringify(r.alarms)} vs ${back}`);
    // The repeat at +120 s lies before press + 30 min: it must not post.
    while ((await deviceNow()) < repeatAt + 30) await sleep(5000);
    r.repeatPosted = await posted(TAG);
    expect(!r.repeatPosted, 'a repeat before the snooze end posted');
    // Advance the clock past press + 30 min (root adbd, run.sh): the snoozed reminder comes back.
    r.clock = { before: await deviceNow(), autoTime: await shell('settings get global auto_time') };
    await shell('settings put global auto_time 0');
    await shell(`date @${q[0].atUnix + 1800 + 5}`).catch((e) => String(e?.message));
    r.clock.after = await deviceNow();
    expect(r.clock.after >= q[0].atUnix + 1800, `clock not advanced: ${JSON.stringify(r.clock)}`);
    for (const end = Date.now() + 90_000; !(await posted(TAG)); await sleep(3000)) expect(Date.now() < end, 'the snoozed reminder never came back');
    r.backButtons = await buttons(TAG);
    expect(r.backButtons.some((b) => JSON.stringify(b) === '["Take","Snooze 30 min"]'), `snoozed reminder buttons ${JSON.stringify(r.backButtons)}`);
  });
  await shell('cmd statusbar expand-notifications');
  await sleep(1500);
  await ctx.shot('shade-snooze-back');
  await shell('cmd statusbar collapse');

  try {
    await ctx.step('Take on a locked phone asks for the PIN; then gone, queued, no alarm left', async () => {
      r.setPin = await shell(`locksettings set-pin ${PIN}`);
      // Lock at once (run 50085375687's keyguard still showed the open padlock: KEYCODE_SLEEP is not the
      // power button, and the lock-after-timeout grace kept it unlocked).
      r.lockAfter = await shell('settings get secure lock_screen_lock_after_timeout');
      await shell('settings put secure lock_screen_lock_after_timeout 0');
      await shell('input keyevent KEYCODE_POWER');
      await sleep(2000);
      await shell('input keyevent KEYCODE_WAKEUP');
      await sleep(1500);
      await shell('cmd statusbar expand-notifications');
      await showButton('Take');
      await ctx.shot('locked-shade-take');
      await device.tap({ text: 'Take' });
      // The keyguard bouncer ("Enter your PIN", run 50087476178's shot) is up; uiautomator cannot read the
      // keyguard, so the proof is the window policy's keyguard state plus nothing done before the unlock.
      await sleep(3000);
      await ctx.shot('locked-take-asks-pin');
      r.keyguard = (await shell('dumpsys window policy').catch(() => '')).split('\n')
        .filter((l) => /keyguard|showing|occluded/i.test(l)).map((l) => l.trim()).slice(0, 12);
      expect(r.keyguard.some((l) => /showing=true|mShowing=true|KeyguardShowing=true/i.test(l)), `keyguard not showing: ${JSON.stringify(r.keyguard)}`);
      r.beforeUnlock = { posted: await posted(TAG), queue: (await call('notifications.actions')).result };
      expect(r.beforeUnlock.posted, 'Take ran without the unlock: the notification is gone');
      expect(!r.beforeUnlock.queue.some((a) => a.action === 'take'), 'Take queued without the unlock');
      await shell(`input text ${PIN}`);
      await shell('input keyevent KEYCODE_ENTER');
      for (const end = Date.now() + 20_000; await posted(TAG); await sleep(1000)) expect(Date.now() < end, 'the taken notification stayed');
      r.afterTake = (await call('notifications.actions')).result;
      const take = r.afterTake.filter((a) => a.action === 'take');
      expect(take.length === 1 && take[0].slotUnix === at && JSON.stringify(take[0].medIds) === '["qa-m1"]', `take entry ${JSON.stringify(r.afterTake)}`);
      r.alarmsAfterTake = await alarms();
      expect(r.alarmsAfterTake.length === 0, `an alarm is still armed after Take: ${JSON.stringify(r.alarmsAfterTake)}`);
      r.ack = await call('notifications.ackActions', { ids: r.afterTake.map((a) => a.id) });
      expect(r.ack.ok && (await call('notifications.actions')).result.length === 0, 'ack left the queue non-empty');
    });
    await ctx.shot('after-take');
  } finally {
    r.clearPin = await shell(`locksettings clear --old ${PIN}`).catch((e) => String(e?.message));
    if (r.lockAfter && r.lockAfter !== 'null') await shell(`settings put secure lock_screen_lock_after_timeout ${r.lockAfter}`);
    if (r.clock) {
      await shell(`date @${(await deviceNow()) - 1800}`).catch(() => '');
      await shell(`settings put global auto_time ${r.clock.autoTime === '0' ? 0 : 1}`);
    }
    ctx.log('reminderButtons', JSON.stringify(r, null, 2));
  }
}
