// Take / Snooze 30 min on a dose reminder (bd med-inf4.6, epic med-inf4 G), local mode:
// 1. a dose row (tag + slotUnix + medIds + actions) posts with exactly "Take" and "Snooze 30 min";
//    a BP row and an old page's dose row (no actions) post with none;
// 2. Snooze from the shade: the notification goes, the queue holds one snooze (contract fields),
//    the live page gets wg:notification-action, the tag's repeat before +30 min never posts, the
//    alarm is armed at press + 30 min, and with the clock advanced past it the reminder is back;
// 3. Take on a locked device: the press asks for the PIN first (nothing queued, still in the
//    shade); after the PIN the notification goes, the queue holds the take, and no alarm is left.
// In 1-3 the page's own schedules and drains are held off (its replace-all would wipe the QA rows,
// its med-inf4.5 drain would ack the synthetic presses); calls go through the saved bridge call.
// 4. End to end with the real page: a med due in ~90 s, the app killed, Take on its reminder, the
//    app reopened → the dose is TAKEN at the press time and the queue is empty (med-inf4.5 drain).
// 5. A queued press, then a mode switch (local.leave to the run's invite): the reminders file keeps
//    no queue and notifications.actions answers [] on the new vault's page.
// results.reminderButtons has the checks.

const MED = 'QA dose reminder';
const REPEAT = 'QA dose repeat';
const BP = 'QA bp reminder';
const OLD = 'QA old page dose';
const TAG = 'qa:inf46';
const PIN = '1234';
/** A queued Take in the prefs XML (a row's "actions":["take",…] is not one: run 50122316239). */
const TAKE_ON_DISK = '&quot;action&quot;:&quot;take&quot;';
const DE_PREFS =`/data/user_de/0/${process.env.QA_PKG || 'com.example.medtracker'}/shared_prefs/reminders.xml`;

// No retry: the run moves the clock and the PIN, and opens the run's invite.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

/** A raw bridge round trip from `page` (as invite-link.mjs): works on any page of the open vault. */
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
  /** The shade shows `label` on the dose reminder: expand its card (text `card`) when collapsed or grouped. */
  const showButton = async (label, card = MED) => {
    for (let i = 0; i < 3; i++) {
      if (await device.wait({ text: label }, { timeout: 5000 }).then(() => true, () => false)) return;
      // The lock screen shows it collapsed: its expand chevron (desc "Expand…"), else a swipe down on its text.
      await shell('uiautomator dump /sdcard/qa-buttons.xml');
      const xml = await shell('cat /sdcard/qa-buttons.xml');
      const node = (attr) => xml.match(new RegExp(`${attr}[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
      const chevron = node('content-desc="Expand[^"]*"');
      const text = node(`text="${card}"`);
      // The keyguard often dumps without our nodes: then the first card's place on this screen (pixel_6,
      // run 50085375687's shot: card y 0.24-0.33, chevron x 0.89) — a swipe down on it, then its chevron.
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
  /** The button titles of the records posted under `tag` (dumpsys: actions={ [0] "Take" -> … }). */
  const buttons = async (tag) => (await shell('dumpsys notification --noredact')).split('NotificationRecord(')
    .filter((rec) => rec.includes(`pkg=${pkg}`) && new RegExp(`tag=${tag}[\\s)]`).test(rec))
    .map((rec) => [...rec.matchAll(/\[\d+\] "([^"]*)" ->/g)].map((m) => m[1]));
  /** Our pending alarms' trigger times, ms. */
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Number((l.match(/origWhen (\d+)/) || [])[1]));

  let page = await ctx.step('local mode', () => ctx.launchLocal('today'));
  /** A bridge call from the scenario itself, never held. */
  const call = (op, args) => rawCall(page, op, args);
  /** The page's own schedule / drain calls answer without reaching the shell; counts wg:notification-action. */
  const hold = (p) => p.evaluate(() => {
    const n = window.LocalNotifications.__native;
    const real = n.call.bind(n);
    const held = { 'notifications.schedule': 0, 'notifications.actions': [], 'notifications.ackActions': true };
    n.call = (op, args) => (op in held ? Promise.resolve(held[op]) : real(op, args));
    window.__qaActionEvents = 0;
    document.addEventListener('wg:notification-action', () => { window.__qaActionEvents += 1; });
  });
  await hold(page);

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

  async function restoreClock() {
    if (!r.clock || r.clock.restored) return;
    await shell(`date @${(await deviceNow()) - 1800}`).catch(() => '');
    await shell(`settings put global auto_time ${r.clock.autoTime === '0' ? 0 : 1}`);
    r.clock.restored = await deviceNow();
  }

  try {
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
      expect(JSON.stringify(Object.keys(q[0]).sort()) === '["action","atUnix","id","medIds","slotUnix","tag"]', `fields ${Object.keys(q[0])}`);
      expect(q[0].action === 'snooze' && q[0].tag === TAG && q[0].slotUnix === at &&JSON.stringify(q[0].medIds) === '["qa-m1"]', 'snooze entry');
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
      await shell('cmd statusbar expand-notifications');
      await sleep(1500);
      await ctx.shot('shade-snooze-back');
      await shell('cmd statusbar collapse');
    });
  } catch (e) {
    await restoreClock();
    throw e;
  }
  // The clock stays advanced until the end: the shell's postedThrough mark sits at the snoozed post,
  // and a clock moved back under it never posts the e2e step's dose (run 50124222834).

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
      // The stored queue itself, not the page: run 50115182044 hung 26 min on a page call while locked.
      r.beforeUnlock = { posted: await posted(TAG), takeOnDisk: (await shell(`run-as ${pkg} cat ${DE_PREFS}`).catch(() => '')).includes(TAKE_ON_DISK) };
      expect(r.beforeUnlock.posted, 'Take ran without the unlock: the notification is gone');
      expect(!r.beforeUnlock.takeOnDisk, 'Take queued without the unlock');
      await shell(`input text ${PIN}`);
      await shell('input keyevent KEYCODE_ENTER');
      for (const end = Date.now() + 20_000; await posted(TAG); await sleep(1000)) expect(Date.now() < end, 'the taken notification stayed');
      const listed = await call('notifications.actions');
      expect(listed.ok, `notifications.actions after the unlock: ${JSON.stringify(listed)}`);
      r.afterTake = listed.result;
      const take = r.afterTake.filter((a) => a.action === 'take');
      expect(take.length === 1 && take[0].slotUnix === at && JSON.stringify(take[0].medIds) === '["qa-m1"]', `take entry ${JSON.stringify(r.afterTake)}`);
      r.alarmsAfterTake = await alarms();
      expect(r.alarmsAfterTake.length === 0, `an alarm is still armed after Take: ${JSON.stringify(r.alarmsAfterTake)}`);
      r.ack = await call('notifications.ackActions', { ids: r.afterTake.map((a) => a.id) });
      expect(r.ack.ok && (await call('notifications.actions')).result.length === 0, 'ack left the queue non-empty');
      await ctx.shot('after-take');
    });
  } finally {
    r.clearPin = await shell(`locksettings clear --old ${PIN}`).catch((e) => String(e?.message));
    if (r.lockAfter && r.lockAfter !== 'null') await shell(`settings put secure lock_screen_lock_after_timeout ${r.lockAfter}`);
    if (!r.ack) await restoreClock(); // the step failed: no later step restores it
  }

  try {
    await ctx.step('real page: Take with the app closed → on the next open the dose is TAKEN at the press time', async () => {
      const e = (r.e2e = {});
      await shell('input keyevent KEYCODE_WAKEUP');
      await shell('wm dismiss-keyguard');
      // A fresh, unheld page on the plain home (the scene may pin the page clock).
      page = await ctx.launchLocal(undefined, { extra: false });
      await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
      await ctx.waitLocalReady(page);
      expect(!(await page.evaluate(() => !!window.Date.wgQAPinned)), 'the page clock is still pinned');
      e.name = `QA Take ${Date.now() % 1_000_000}`;
      Object.assign(e, await page.evaluate(async (n) => {
        const slot = Math.ceil((Date.now() + 90_000) / 60_000) * 60_000;
        const d = new Date(slot);
        const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        await window.apiCall('/api/medications', 'POST', { name: n, dosage: '5mg', schedule: JSON.stringify({ type: 'daily', times: [hhmm] }) });
        return { slotUnix: slot / 1000, hhmm };
      }, e.name));
      const tag = `s:${e.slotUnix}`;
      // The page's debounced recompute stores the dose row with its buttons.
      for (const end = Date.now() + 30_000; ; await sleep(1000)) {
        const xml = await shell(`run-as ${pkg} cat ${DE_PREFS}`).catch(() => '');
        if (xml.includes(tag) && xml.includes('snooze')) break;
        expect(Date.now() < end, `no stored dose row with buttons for ${tag}`);
      }
      // The app closed the way the system or a swipe closes it (force-stop would drop the alarm).
      await shell('input keyevent KEYCODE_HOME');
      await sleep(2000);
      await shell(`am kill ${pkg}`);
      const pid = await shell(`pidof ${pkg}`).catch(() => '');
      if (pid) await shell(`kill -9 ${pid}`);
      await sleep(1000);
      for (const end = (e.slotUnix + 180) * 1000; !(await posted(tag)); await sleep(3000)) {
        expect((await deviceNow()) * 1000 < end, `the ${e.hhmm} reminder never posted`);
      }
      e.buttons = await buttons(tag);
      await shell('cmd statusbar expand-notifications');
      await showButton('Take', 'Medication time');
      await ctx.shot('e2e-shade-take');
      e.pressedAt = await deviceNow();
      await device.tap({ text: 'Take' });
      for (const end = Date.now() + 15_000; await posted(tag); await sleep(1000)) expect(Date.now() < end, 'the taken notification stayed');
      await shell('cmd statusbar collapse');
      e.processAfterPress = (await shell(`pidof ${pkg}`).catch(() => '')) ? 'alive (receiver)' : 'none';
      e.queuedOnDisk = (await shell(`run-as ${pkg} cat ${DE_PREFS}`).catch(() => '')).includes(TAKE_ON_DISK);
      expect(e.queuedOnDisk, 'the Take is not in the stored queue');
      page = await ctx.launchLocal(undefined, { extra: false });
      for (const end = Date.now() + 60_000; ; await sleep(2000)) {
        const got = await page.evaluate(async (n) => {
          const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications;
          const med = v.items.find((m) => m.name === n);
          return { med: med && med.id, intakes: v.intakes.filter((i) => med && String(i.medication_id) === String(med.id)).map((i) => ({ status: i.status, taken_at: i.taken_at, scheduled_at: i.scheduled_at })) };
        }, e.name);
        e.intakes = got.intakes;
        if (got.intakes.some((i) => i.status === 'TAKEN')) break;
        expect(Date.now() < end, `the dose was not taken on open: ${JSON.stringify(got)}`);
      }
      const taken = e.intakes.find((i) => i.status === 'TAKEN');
      e.takenLagS = Math.round(Date.parse(taken.taken_at) / 1000 - e.pressedAt);
      expect(Math.abs(e.takenLagS) <= 10, `taken_at ${taken.taken_at} is not the press time (${e.takenLagS} s off)`);
      e.queueAfter = (await call('notifications.actions')).result;
      expect(Array.isArray(e.queueAfter) && e.queueAfter.length === 0, `queue after the drain ${JSON.stringify(e.queueAfter)}`);
      await ctx.stableShot('e2e-reopened-receipt');
    });

    await ctx.step('a mode switch drops the queue: notifications.actions answers [] on the new vault', async () => {
      const s = (r.switch = {});
      if (!ctx.claimUrl) throw new Error('QA_CLAIM_URL unset (no local cloud)');
      await hold(page);
      const at2 = await deviceNow();
      const tag = 'qa:inf46sw';
      s.scheduled = await call('notifications.schedule', { items: [{ fireAtUnix: at2 + 15, title: 'Med Tracker', body: MED, url: '/?section=today', tag, slotUnix: at2, medIds: ['qa-m3'], actions: ['take', 'snooze'] }] });
      expect(s.scheduled.ok && s.scheduled.result === 1, `schedule ${JSON.stringify(s.scheduled)}`);
      for (const end = Date.now() + 90_000; !(await posted(tag)); await sleep(3000)) expect(Date.now() < end, 'the switch reminder never posted');
      await shell('cmd statusbar expand-notifications');
      await showButton('Snooze 30 min');
      await device.tap({ text: 'Snooze 30 min' });
      for (const end = Date.now() + 15_000; await posted(tag); await sleep(1000)) expect(Date.now() < end, 'the snoozed notification stayed');
      await shell('cmd statusbar collapse');
      s.before = (await call('notifications.actions')).result;
      expect(Array.isArray(s.before) && s.before.length === 1, `nothing queued before the switch: ${JSON.stringify(s.before)}`);
      await call('local.leave', { url: ctx.claimUrl }); // the page goes away right after the reply
      const host = new URL(ctx.claimUrl).host;
      await sleep(2000);
      page = await ctx.attachPage();
      expect(page, 'no WebView page after the switch');
      await page.waitForURL((u) => u.host === host, { timeout: 60_000 });
      s.prefs = await shell(`run-as ${pkg} cat ${DE_PREFS}`).catch(() => '');
      expect(!/name="actions@/.test(s.prefs), 'the reminders file still holds a queue after the switch');
      for (let i = 0; i < 5; i++) {
        s.after = await call('notifications.actions');
        if (s.after.ok) break;
        await sleep(2000);
      }
      expect(s.after.ok && Array.isArray(s.after.result) && s.after.result.length === 0, `notifications.actions after the switch: ${JSON.stringify(s.after)}`);
      await ctx.shot('after-switch');
    });
  } finally {
    await restoreClock();
    ctx.log('reminderButtons', JSON.stringify(r, null, 2));
  }
}
