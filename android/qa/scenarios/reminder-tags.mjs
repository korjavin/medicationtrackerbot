// Reminder tags in the shade (bd med-inf4.4, bridge contract v1 of epic med-inf4), local mode:
// shell.ops lists notifications.actions / notifications.ackActions and actions answers [];
// two rows with one tag ~1 min apart leave ONE notification (the second replaced the first);
// a schedule with the tag only in openTags keeps it; one with the tag in neither rows nor
// openTags removes it; an untagged row's notification is never cancelled.
// The page's own schedules are held off (its replace-all would wipe the QA rows); the QA calls
// go through the saved bridge call. results.reminderTags has the checks.

const FIRST = 'QA tag first';
const SECOND = 'QA tag second';
const PLAIN = 'QA plain row';
const TAG = 'qa:inf44';

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function reminderTags(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.reminderTags = {});
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  // Posted text (dumpsys) only for positive checks; absence reads the active keys
  // (`cmd notification list`: user|pkg|id|tag|uid, tag "null" when none), never an archive.
  const has = async (text) => (await shell('dumpsys notification --noredact')).includes(text);
  const active = async () => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .filter((k) => k[1] === pkg).map((k) => k[3]);
  const count = async () => {
    const tags = await active();
    return { tagged: tags.filter((t) => t === TAG).length, untagged: tags.filter((t) => t === 'null').length };
  };
  /** The emulator's clock (the alarm fires on it; a ?qa scene may pin the page's). */
  const deviceNow = async () => Number(await shell('date +%s'));

  const page = await ctx.step('local mode', () => ctx.launchLocal('today'));
  const call = (op, args) => page.evaluate(([o, a]) => window.__qaCall(o, a)
    .then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: String(e && e.message) })), [op, args]);
  await page.evaluate(() => {
    const n = window.LocalNotifications.__native;
    window.__qaCall = n.call.bind(n);
    n.call = (op, args) => (op === 'notifications.schedule' ? Promise.resolve(0) : window.__qaCall(op, args));
  });

  await ctx.step('shell.ops lists the queue ops; notifications.actions answers []', async () => {
    const ops = await call('shell.ops');
    r.ops = ops.ok && ops.result.filter((o) => o.startsWith('notifications.'));
    expect(ops.ok && ops.result.includes('notifications.actions') && ops.result.includes('notifications.ackActions'), `shell.ops ${JSON.stringify(ops)}`);
    r.actions = await call('notifications.actions');
    expect(r.actions.ok && Array.isArray(r.actions.result) && r.actions.result.length === 0, `actions ${JSON.stringify(r.actions)}`);
    r.ack = await call('notifications.ackActions', { ids: ['none'] });
    expect(r.ack.ok, `ackActions ${JSON.stringify(r.ack)}`);
  });

  await ctx.step('two rows with one tag 1 min apart → one notification, the later one', async () => {
    const at = await deviceNow();
    const items = [
      { fireAtUnix: at + 20, title: 'Med Tracker', body: FIRST, url: '/?section=today', tag: TAG, slotUnix: at, medIds: ['m1'], actions: ['take', 'snooze'] },
      { fireAtUnix: at + 20, title: 'Med Tracker', body: PLAIN, url: '/?section=today' },
      { fireAtUnix: at + 80, title: 'Med Tracker', body: SECOND, url: '/?section=today', tag: TAG, slotUnix: at, medIds: ['m1'] },
    ];
    r.scheduled = await call('notifications.schedule', { items, openTags: [TAG] });
    expect(r.scheduled.ok && r.scheduled.result === 3, `schedule ${JSON.stringify(r.scheduled)}`);
    await shell('input keyevent KEYCODE_HOME');
    for (const end = Date.now() + 120_000; !(await has(FIRST)); await sleep(3000)) expect(Date.now() < end, 'the first tagged row never posted');
    r.firstPlain = await has(PLAIN);
    for (const end = Date.now() + 150_000; !(await has(SECOND)); await sleep(3000)) expect(Date.now() < end, 'the second tagged row never posted');
    await sleep(1500);
    r.afterBoth = await count();
    expect(r.afterBoth.tagged === 1, `${r.afterBoth.tagged} notifications under the tag, not 1`);
    expect(r.afterBoth.untagged >= 1 && r.firstPlain, 'the untagged row did not post');
  });
  await shell('cmd statusbar expand-notifications');
  await sleep(1500);
  await ctx.shot('shade-one-tagged');
  await shell('cmd statusbar collapse');

  await ctx.step('the tag only in openTags → the notification stays', async () => {
    r.openOnly = await call('notifications.schedule', { items: [], openTags: [TAG] });
    expect(r.openOnly.ok, `schedule ${JSON.stringify(r.openOnly)}`);
    await sleep(2000);
    r.afterOpenOnly = await count();
    expect(r.afterOpenOnly.tagged === 1, 'a tag still in openTags was cancelled');
  });
  await shell('cmd statusbar expand-notifications');
  await sleep(1500);
  await ctx.shot('shade-open-tag-kept');
  await shell('cmd statusbar collapse');

  await ctx.step('the tag in neither rows nor openTags → gone; the untagged one stays', async () => {
    r.done = await call('notifications.schedule', { items: [], openTags: [] });
    expect(r.done.ok, `schedule ${JSON.stringify(r.done)}`);
    await sleep(2000);
    r.afterDone = await count();
    expect(r.afterDone.tagged === 0, 'a done tag stayed in the shade');
    expect(r.afterDone.untagged >= 1, 'the untagged notification was cancelled');
  });
  await shell('cmd statusbar expand-notifications');
  await sleep(1500);
  await ctx.shot('shade-done-tag-gone');
  await shell('cmd statusbar collapse');
  ctx.log('reminderTags', JSON.stringify(r, null, 2));
}
