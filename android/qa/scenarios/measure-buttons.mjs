// Snooze 30 min + Skip on a BP / weight reminder (bd med-inf4.19, epic med-inf4), local mode,
// sibling of reminder-buttons.mjs (same shade, lock and clock handling):
// 1. a BP row (tag + slotUnix + actions ['snooze','skip'], no medIds) posts with exactly
//    "Snooze 30 min" and "Skip"; so does a weight row;
// 2. on a locked phone (PIN set) Skip on the BP reminder: no PIN ask (the keyguard stays up), the
//    notification goes, the skip is in the stored queue and the tag's later repeat never posts;
// 3. still locked, Snooze 30 min on the weight reminder: gone, queued, the alarm armed at press + 30 min;
// 4. unlocked: notifications.actions answers both presses with tag and medIds []; with the clock
//    advanced past press + 30 min the weight reminder is back with both buttons.
// The page's own schedules and drains are held off, as in reminder-buttons.mjs.
// results.measureButtons has the checks.

const BP = 'QA bp reminder';
const BP_REPEAT = 'QA bp repeat';
const WT = 'QA weight reminder';
const PIN = '1234';
const DE_PREFS = `/data/user_de/0/${process.env.QA_PKG || 'com.example.medtracker'}/shared_prefs/reminders.xml`;
/** A queued press of `action` in the prefs XML (a row's "actions":[…] is not one). */
const onDisk = (action) => `&quot;action&quot;:&quot;${action}&quot;`;

// No retry: the run moves the clock and the PIN.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

/** A raw bridge round trip from `page` (as reminder-buttons.mjs). */
const rawCall = (page, op, args) => Promise.race([new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'runner timeout' }), 20_000)), page.evaluate(([o, a]) => new Promise((resolve) => {
  const b = window.wgNative;
  if (!b) return resolve({ ok: false, error: 'no bridge' });
  const id = `qa-${Math.random()}`;
  const on = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id !== id) return;
    b.removeEventListener('message', on);
    resolve(m.error != null ? { ok: false, error: m.error } : { ok: true, result: m.result });
  };
  b.addEventListener('message', on);
  b.postMessage(JSON.stringify({ op: o, args: a || {}, id }));
  setTimeout(() => resolve({ ok: false, error: 'timeout' }), 10_000);
}), [op, args]).catch((e) => ({ ok: false, error: `page gone: ${String(e?.message).split('\n')[0]}` }))]);

export default async function measureButtons(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const r = (ctx.results.measureButtons = {});
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  const deviceNow = async () => Number(await shell('date +%s'));
  const active = async () => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .filter((k) => k[1] === pkg && k[3] !== 'ranker_group').map((k) => k[3]);
  const posted = async (tag) => (await active()).includes(tag);
  const prefs = () => shell(`run-as ${pkg} cat ${DE_PREFS}`).catch(() => '');
  /** The shade shows `label` on the reminder with text `card`: expand it when collapsed (reminder-buttons.mjs). */
  const showButton = async (label, card) => {
    for (let i = 0; i < 3; i++) {
      if (await device.wait({ text: label }, { timeout: 5000 }).then(() => true, () => false)) return;
      await shell('uiautomator dump /sdcard/qa-buttons.xml');
      const xml = await shell('cat /sdcard/qa-buttons.xml');
      const node = (attr) => xml.match(new RegExp(`${attr}[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
      const chevron = node('content-desc="Expand[^"]*"');
      const text = node(`text="${card}"`);
      const [w, h] = ((await shell('wm size')).match(/(\d+)x(\d+)/) || []).slice(1).map(Number);
      if (chevron) await shell(`input tap ${(+chevron[1] + +chevron[3]) >> 1} ${(+chevron[2] + +chevron[4]) >> 1}`);
      else if (text) await shell(`input swipe ${+text[1] + 40} ${text[2]} ${+text[1] + 40} ${+text[4] + 500} 300`);
      else if (i === 0) await shell(`input swipe ${w * 0.3 | 0} ${h * 0.29 | 0} ${w * 0.3 | 0} ${h * 0.6 | 0} 300`);
      else await shell(`input tap ${w * 0.893 | 0} ${h * 0.285 | 0}`);
      (r.expands ||= []).push(chevron ? 'chevron' : text ? 'swipe' : i === 0 ? 'blind-swipe' : 'blind-chevron');
      await sleep(1500);
    }
    await ctx.waitFor({ text: label }, 5000);
  };
  const buttons = async (tag) => (await shell('dumpsys notification --noredact')).split('NotificationRecord(')
    .filter((rec) => rec.includes(`pkg=${pkg}`) && new RegExp(`tag=${tag}[\\s)]`).test(rec))
    .map((rec) => [...rec.matchAll(/\[\d+\] "([^"]*)" ->/g)].map((m) => m[1]));
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Number((l.match(/origWhen (\d+)/) || [])[1]));
  const keyguardUp = async () => {
    r.keyguard = (await shell('dumpsys window policy').catch(() => '')).split('\n')
      .filter((l) => /keyguard|showing|occluded/i.test(l)).map((l) => l.trim()).slice(0, 12);
    return r.keyguard.some((l) => /showing=true|mShowing=true|KeyguardShowing=true/i.test(l));
  };
  const SNOOZE_BUTTONS = '["Snooze 30 min","Skip"]';

  const page = await ctx.step('local mode', () => ctx.launchLocal('today'));
  const call = (op, args) => rawCall(page, op, args);
  await page.evaluate(() => {
    const n = window.LocalNotifications.__native;
    const real = n.call.bind(n);
    const held = { 'notifications.schedule': 0, 'notifications.actions': [], 'notifications.ackActions': true };
    n.call = (op, args) => (op in held ? Promise.resolve(held[op]) : real(op, args));
  });

  const at = await deviceNow();
  const bpTag = `bp:${at}`;
  const wtTag = `wt:${at}`;
  const measure = { title: 'Med Tracker', url: '/?section=health', slotUnix: at, actions: ['snooze', 'skip'] };
  let pin = false;
  try {
    await ctx.step('a BP row posts with Snooze 30 min + Skip', async () => {
      const items = [
        { ...measure, tag: bpTag, fireAtUnix: at + 20, body: BP },
        { ...measure, tag: bpTag, fireAtUnix: at + 100, body: BP_REPEAT },
        { ...measure, tag: wtTag, fireAtUnix: at + 160, body: WT },
      ];
      r.scheduled = await call('notifications.schedule', { items, openTags: [bpTag, wtTag] });
      expect(r.scheduled.ok && r.scheduled.result === 3, `schedule ${JSON.stringify(r.scheduled)}`);
      await shell('input keyevent KEYCODE_HOME');
      for (const end = Date.now() + 90_000; !(await posted(bpTag)); await sleep(3000)) expect(Date.now() < end, 'the BP reminder never posted');
      r.bpButtons = await buttons(bpTag);
      expect(r.bpButtons.length > 0 && r.bpButtons.every((b) => JSON.stringify(b) === SNOOZE_BUTTONS), `BP buttons ${JSON.stringify(r.bpButtons)}`);
    });

    await ctx.step('locked: Skip without a PIN ask; gone, queued, the repeat never posts', async () => {
      r.setPin = await shell(`locksettings set-pin ${PIN}`);
      pin = true;
      r.lockAfter = await shell('settings get secure lock_screen_lock_after_timeout');
      await shell('settings put secure lock_screen_lock_after_timeout 0');
      await shell('input keyevent KEYCODE_POWER');
      await sleep(2000);
      await shell('input keyevent KEYCODE_WAKEUP');
      await sleep(1500);
      await shell('cmd statusbar expand-notifications');
      await showButton('Skip', BP);
      await ctx.shot('locked-bp-buttons');
      await device.tap({ text: 'Skip' });
      for (const end = Date.now() + 15_000; await posted(bpTag); await sleep(1000)) expect(Date.now() < end, 'the skipped notification stayed');
      await ctx.shot('locked-after-skip');
      expect(await keyguardUp(), `Skip unlocked the phone: ${JSON.stringify(r.keyguard)}`);
      expect((await prefs()).includes(onDisk('skip')), 'the Skip is not in the stored queue');
      while ((await deviceNow()) < at + 130) await sleep(5000);
      r.repeatPosted = await posted(bpTag);
      expect(!r.repeatPosted, 'a repeat of the skipped BP reminder posted');
    });

    let pressed = 0;
    await ctx.step('locked: Snooze 30 min on the weight reminder; gone, queued, alarm at +30 min', async () => {
      for (const end = Date.now() + 90_000; !(await posted(wtTag)); await sleep(3000)) expect(Date.now() < end, 'the weight reminder never posted');
      r.wtButtons = await buttons(wtTag);
      expect(r.wtButtons.length > 0 && r.wtButtons.every((b) => JSON.stringify(b) === SNOOZE_BUTTONS), `weight buttons ${JSON.stringify(r.wtButtons)}`);
      await shell('input keyevent KEYCODE_WAKEUP');
      await shell('cmd statusbar expand-notifications');
      await showButton('Snooze 30 min', WT);
      await ctx.shot('locked-weight-buttons');
      pressed = await deviceNow();
      await device.tap({ text: 'Snooze 30 min' });
      for (const end = Date.now() + 15_000; await posted(wtTag); await sleep(1000)) expect(Date.now() < end, 'the snoozed notification stayed');
      expect(await keyguardUp(), `Snooze unlocked the phone: ${JSON.stringify(r.keyguard)}`);
      expect((await prefs()).includes(onDisk('snooze')), 'the Snooze is not in the stored queue');
      r.alarms = await alarms();
      expect(r.alarms.some((t) => Math.abs(t - (pressed + 1800) * 1000) <= 12_000), `no alarm at press + 30 min: ${JSON.stringify(r.alarms)} vs ${pressed}`);
    });

    await ctx.step('unlocked: both presses carry tag and medIds []; the weight reminder is back at +30 min', async () => {
      await shell(`input text ${PIN}`);
      await shell('input keyevent KEYCODE_ENTER');
      await shell('wm dismiss-keyguard');
      await sleep(2000);
      r.queue = await call('notifications.actions');
      const q = r.queue.ok && r.queue.result;
      expect(Array.isArray(q) && q.length === 2, `queue ${JSON.stringify(r.queue)}`);
      for (const a of q) {
        expect(JSON.stringify(Object.keys(a).sort()) === '["action","atUnix","id","medIds","slotUnix","tag"]', `fields ${Object.keys(a)}`);
        expect(a.slotUnix === at && JSON.stringify(a.medIds) === '[]', `entry ${JSON.stringify(a)}`);
      }
      expect(q[0].action === 'skip' && q[0].tag === bpTag && q[1].action === 'snooze' && q[1].tag === wtTag, `order ${JSON.stringify(q)}`);
      const back = q[1].atUnix + 1800;
      r.clock = { before: await deviceNow(), autoTime: await shell('settings get global auto_time') };
      await shell('settings put global auto_time 0');
      await shell(`date @${back + 5}`).catch((e) => String(e?.message));
      r.clock.after = await deviceNow();
      expect(r.clock.after >= back, `clock not advanced: ${JSON.stringify(r.clock)}`);
      for (const end = Date.now() + 90_000; !(await posted(wtTag)); await sleep(3000)) expect(Date.now() < end, 'the snoozed weight reminder never came back');
      r.backButtons = await buttons(wtTag);
      expect(r.backButtons.some((b) => JSON.stringify(b) === SNOOZE_BUTTONS), `snoozed reminder buttons ${JSON.stringify(r.backButtons)}`);
      expect(!(await posted(bpTag)), 'the skipped BP reminder came back');
      await shell('cmd statusbar expand-notifications');
      await sleep(1500);
      await ctx.shot('shade-weight-back');
      await shell('cmd statusbar collapse');
    });
  } finally {
    if (pin) r.clearPin = await shell(`locksettings clear --old ${PIN}`).catch((e) => String(e?.message));
    if (r.lockAfter && r.lockAfter !== 'null') await shell(`settings put secure lock_screen_lock_after_timeout ${r.lockAfter}`);
    if (r.clock) {
      await shell(`date @${(await deviceNow()) - 1800}`).catch(() => '');
      await shell(`settings put global auto_time ${r.clock.autoTime === '0' ? 0 : 1}`);
    }
    ctx.log('measureButtons', JSON.stringify(r, null, 2));
  }
}
