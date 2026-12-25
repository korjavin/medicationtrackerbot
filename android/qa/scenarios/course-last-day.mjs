// bd med-69lj: a course whose End is TODAY still has today's dose. Entered through the real form (only the
// system's date picker is not opened, the day goes into the field), on a phone in Berlin and then in New York:
// the phone's alarm is set and the reminder comes at its time, nothing is planned after today, My meds says
// "until <today>", and Edit + Save without a change moves neither day nor the alarm.
// "QA old" has its End stored the way the form did it before (00:00 UTC of today): no dose today, until Edit +
// Save without a change heals it (rule R69LJ-2).
// Take on the reminder stores today's dose of both once, also after a restart.
// The control, Start today and no End, shows that a dose of tomorrow would be seen.
// The phone's clock starts at 12:00 local time: neither the local nor the UTC day changes while this runs.
// Red without the fix, in both zones: End is stored as 00:00 UTC of today, so today's dose is not planned.
// results.courseLastDay[zone] has what was read; one zone's failure does not keep the other from running.
export const retry = false;

const ZONES = ['Europe/Berlin', 'America/New_York'];
const NAMES = { course: 'QA course', old: 'QA old', ongoing: 'QA ongoing' };
const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function courseLastDay(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const all = (ctx.results.courseLastDay = {});
  const deviceNow = async () => Number(await shell('date +%s'));
  const setClock = async (unix) => {
    await shell(`date @${unix}`).catch(() => ''); // toybox may exit 1 after setting it
    expect(Math.abs((await deviceNow()) - unix) < 30, 'invalid setup: the clock did not move');
  };
  const setZone = async (zone) => {
    await shell(`cmd alarm set-timezone ${zone}`);
    expect((await shell('getprop persist.sys.timezone')) === zone, `invalid setup: the phone is not in ${zone}`);
  };
  /** The shell's stored rows, and the times (epoch s) of the alarms Android holds for the app. */
  const rows = async () => JSON.parse(((await shell(`run-as ${pkg} cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml 2>/dev/null; true`))
    .match(/name="rows">([^<]*)</)?.[1] || '[]').replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Number((l.match(/origWhen (\d+)/) || [])[1]) / 1000);
  const posted = async (tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .filter((k) => k[1] === pkg && k[3] === tag).length;

  const inZone = async (zone) => {
    const r = (all[zone] = {});
    const step = (name, fn) => ctx.step(`${zone}: ${name}`, fn);
    let page;
    let today;
    let tomorrow; // its 00:00, epoch s
    let slot;
    let ids;

    const meds = async () => {
      const list = await page.evaluate(() => window.apiCall('/api/medications'));
      return Object.fromEntries(Object.entries(NAMES).map(([key, name]) => {
        const found = list.filter((m) => m.name === name);
        expect(found.length <= 1, `${found.length} medicines named ${name}`);
        return [key, found[0] && { id: String(found[0].id), start: found[0].start_date, end: found[0].end_date }];
      }));
    };
    const myMeds = async () => {
      await page.evaluate(() => window.switchTab('meds'));
      await page.locator('.med-tab[data-tab="schedule"]').click();
    };
    const save = async () => {
      await page.locator('#med-modal-save-btn').click();
      await page.locator('#med-modal').waitFor({ state: 'hidden', timeout: 30_000 });
    };
    const enter = async ({ name, time, start, end }) => {
      await myMeds();
      await page.getByRole('button', { name: 'Add medication' }).first().click();
      await page.locator('#med-name').fill(name);
      await page.locator('#med-modal [data-schedule-type="daily"]').click();
      await page.locator('.med-time-input').first().fill(time);
      for (const [id, day] of [['med-start-date', start], ['med-end-date', end]]) {
        if (!day) continue;
        await page.locator(`#${id}`).fill(day);
        const shown = await page.locator(`#${id}-value`).textContent();
        expect(shown === day, `the form shows ${shown} for ${day}`);
      }
      await save();
    };
    /** The app's plan for the next days and the phone's rows and alarms, by medicine. */
    const planned = async () => {
      const now = await deviceNow();
      const plan = await page.evaluate((s) => window.apiCall(`/api/doses?from=${new Date(s * 1000).toISOString()}&to=${new Date((s + 3 * 86_400) * 1000).toISOString()}`), now);
      const stored = await rows();
      const of = (id) => ({
        plan: plan.filter((d) => String(d.medId) === id).map((d) => Date.parse(d.plannedAt) / 1000),
        rows: stored.filter((x) => (x.medIds || []).map(String).includes(id)).map((x) => ({ at: x.fireAtUnix, slot: x.slotUnix })),
      });
      return { course: of(ids.course), old: of(ids.old), ongoing: of(ids.ongoing), alarms: await alarms() };
    };
    const assertPlanned = (p, oldHealed) => {
      // The control: what the checks below look for is there for a medicine without an End.
      expect(p.ongoing.plan.some((t) => t >= tomorrow) && p.ongoing.rows.some((x) => x.at >= tomorrow), `invalid setup: no dose of tomorrow for ${NAMES.ongoing}: ${JSON.stringify(p)}`);
      for (const key of oldHealed ? ['course', 'old'] : ['course']) {
        const { plan, rows: own } = p[key];
        expect(plan.join() === String(slot), `the plan has ${plan.length} doses of ${NAMES[key]}, not just today's ${slot}: ${plan}`);
        expect(own.filter((x) => x.at === slot).length === 1, `not one reminder row of ${NAMES[key]} at the dose's time: ${JSON.stringify(own)}`);
        expect(own.every((x) => x.slot === slot && x.at < tomorrow), `the phone has rows of ${NAMES[key]} after today: ${JSON.stringify(own)}`);
      }
      if (!oldHealed) expect(!p.old.plan.length && !p.old.rows.length, `invalid setup: ${NAMES.old} has a dose before it was saved again: ${JSON.stringify(p.old)}`);
      expect(p.alarms.filter((t) => t === slot).length === 1, `not one alarm at ${slot}: ${p.alarms}`);
    };

    await step('fresh local app, 12:00 on the phone', async () => {
      await shell(`pm clear ${pkg}`);
      await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
      await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
      await setZone(zone);
      const [s, h, m, sec] = (await shell("date '+%s %H %M %S'")).split(' ').map(Number);
      await setClock(s - (h * 3600 + m * 60 + sec) + 12 * 3600);
      page = await ctx.launchLocal();
      await page.evaluate(async () => {
        window.localStorage.setItem('wg.notifyPermission.asked', '1');
        await window.apiCall('/api/firstrun/complete', 'POST', {});
      });
      await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' }); // without the first-run screen
      await ctx.waitLocalReady(page);
      r.clock = await page.evaluate(() => {
        const d = new Date();
        const p = (n) => String(n).padStart(2, '0');
        return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: d.toISOString(), hour: d.getHours(),
          today: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, tomorrow: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() / 1000 };
      });
      ({ today, tomorrow } = r.clock);
      expect(r.clock.zone === zone && r.clock.hour === 12 && r.clock.now.startsWith(today) && today === (await shell('date +%Y-%m-%d')), `invalid setup: ${JSON.stringify(r.clock)}`);
      expect((await page.evaluate(() => window.apiCall('/api/medications'))).length === 0, 'invalid setup: there are medicines');
    });

    await step('the form: End today with a dose in some minutes; a second medicine from today on', async () => {
      // Room for the second form, the reading and the three edits on a slow emulator.
      slot = Math.ceil(((await deviceNow()) + 300) / 60) * 60;
      const time = new Date(slot * 1000).toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
      await enter({ name: NAMES.course, time, end: today });
      // Same time as the course, so one wait and one reminder for both. A value with a time is stored as sent.
      const oldEnd = `${today}T00:00:00.000Z`;
      await page.evaluate(([name, at, end]) => window.apiCall('/api/medications', 'POST', { name, schedule: JSON.stringify({ type: 'daily', times: [at] }), end_date: end }), [NAMES.old, time, oldEnd]);
      await enter({ name: NAMES.ongoing, time: '18:00', start: today });
      r.saved = await meds();
      expect(r.saved.old?.end === oldEnd, `invalid setup: ${NAMES.old} is stored as ${JSON.stringify(r.saved.old)}`);
      expect(r.saved.course && r.saved.ongoing, `not saved: ${JSON.stringify(r.saved)}`);
      ids = { course: r.saved.course.id, old: r.saved.old.id, ongoing: r.saved.ongoing.id };
      // Entered last: once its rows are on the phone, that list was built with the course in it.
      for (const end = Date.now() + 60_000; !(await rows()).some((x) => (x.medIds || []).map(String).includes(ids.ongoing)); await sleep(1000)) {
        expect(Date.now() < end, `invalid setup: no reminder rows of ${NAMES.ongoing}`);
      }
    });

    await step('planned: today\'s dose, one alarm, nothing after today', async () => {
      r.planned = await planned();
      assertPlanned(r.planned);
    });

    const checkUntil = async () => {
      await myMeds();
      const want = await page.evaluate((day) => {
        const [y, m, d] = day.split('-').map(Number);
        return `until ${new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
      }, today);
      for (const key of ['course', 'old']) {
        const dates = page.locator(`.med-item[data-med-id="${ids[key]}"] .wg-meds-row__dates`);
        await dates.waitFor({ timeout: 15_000 });
        const shown = await dates.textContent();
        expect(shown === want, `My meds says ${JSON.stringify(shown)} for ${NAMES[key]}, not ${JSON.stringify(want)}`);
      }
      return want;
    };
    await step('My meds says "until <today>"', async () => {
      r.until = await checkUntil();
      await ctx.stableShot(`my-meds-${zone.split('/')[1]}`);
    });

    await step('Edit and Save without a change: the same days, one alarm, and the old End gets its dose', async () => {
      r.form = {};
      for (const [key, start, end] of [['course', '', today], ['old', '', today], ['ongoing', today, '']]) {
        await myMeds();
        await page.locator(`.med-item[data-med-id="${ids[key]}"] .wg-meds-row__name`).click();
        await page.locator('#med-name').waitFor({ timeout: 15_000 });
        const form = (r.form[key] = await page.evaluate(() => ['med-name', 'med-start-date', 'med-end-date'].map((id) => document.getElementById(id).value)));
        expect(form.join('|') === [NAMES[key], start, end].join('|'), `Edit shows ${form.join('|')}`);
        await save();
      }
      r.savedAgain = await meds();
      for (const key of ['course', 'ongoing']) { // byte for byte
        expect(JSON.stringify(r.savedAgain[key]) === JSON.stringify(r.saved[key]), `a day of ${NAMES[key]} was rewritten: ${JSON.stringify(r.saved[key])} → ${JSON.stringify(r.savedAgain[key])}`);
      }
      const { id, start, end } = r.savedAgain.old; // the last minute of today, with today as its text
      expect(id === ids.old && !start && end?.startsWith(`${today}T`) && Date.parse(end) / 1000 === tomorrow - 60, `${NAMES.old} is now ${JSON.stringify(r.savedAgain.old)}`);
      await sleep(10_000); // the new list goes to the phone 2 s after the save
      r.plannedAgain = await planned();
      assertPlanned(r.plannedAgain, true);
      await checkUntil();
    });

    await step('the reminder comes, at its time', async () => {
      const tag = `s:${slot}`;
      const before = { now: await deviceNow(), posted: await posted(tag) };
      expect(before.now < slot - 5, `invalid setup: too slow, ${before.now - slot} s from the dose`);
      expect(before.posted === 0, 'the reminder is there before its time');
      await shell('input keyevent KEYCODE_HOME');
      let now;
      do {
        await sleep(2000);
        now = await deviceNow();
        r.ring = { posted: await posted(tag), after: now - slot };
      } while (!r.ring.posted && now < slot + 60);
      expect(r.ring.posted === 1 && r.ring.after >= 0, `the reminder at ${slot}: ${JSON.stringify(r.ring)}`);
      await shell('cmd statusbar expand-notifications');
      await ctx.stableShot(`reminder-${zone.split('/')[1]}`);
    });

    await step('Take on the reminder: today\'s dose of both, once each, also after a restart', async () => {
      const tag = `s:${slot}`;
      const doses = () => page.evaluate(async () => (await (await import('/js/sync.js')).localRecordsPort().list('intake'))
        .filter((i) => !i.deleted && i.status !== 'PENDING')
        .map((i) => ({ id: i.recordId, med: String(i.medication_id), status: i.status, scheduled_at: i.scheduled_at, taken_at: i.taken_at })));
      expect(!(await doses()).length, 'invalid setup: a dose is stored before the press');
      if (!(await device.wait({ text: 'Take' }, { timeout: 5000 }).then(() => true, () => false))) await device.tap({ desc: /Expand.*/ }, { timeout: 5000 });
      const pressed = await deviceNow();
      await device.tap({ text: 'Take' }, { timeout: 15_000 });
      for (const end = Date.now() + 15_000; await posted(tag); await sleep(1000)) expect(Date.now() < end, 'the taken reminder stayed');
      await shell('cmd statusbar collapse');
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      for (const end = Date.now() + 30_000; (await doses()).length < 2 && Date.now() < end;) await sleep(1000);
      await sleep(5000); // a second write would come now
      const once = (list) => {
        expect(list.map((d) => d.med).sort().join() === [ids.course, ids.old].sort().join(), `not one dose of each: ${JSON.stringify(list)}`);
        for (const d of list) {
          expect(d.status === 'TAKEN' && Date.parse(d.scheduled_at) === slot * 1000 && Math.abs(Date.parse(d.taken_at) / 1000 - pressed) <= 20, `pressed at ${pressed}: ${JSON.stringify(d)}`);
        }
      };
      r.taken = await doses();
      once(r.taken);
      page = await ctx.launchLocal(undefined, { extra: false });
      await sleep(5000);
      r.takenAfterRestart = await doses();
      once(r.takenAfterRestart);
      const left = (await rows()).filter((x) => x.tag === tag);
      expect(!left.length && !(await posted(tag)), `the taken dose still has reminders: ${JSON.stringify(left)}`);
      await ctx.stableShot(`taken-${zone.split('/')[1]}`);
    });
  };

  const started = { device: await deviceNow(), host: Date.now() };
  const was = { zone: await shell('getprop persist.sys.timezone'), autoTime: await shell('settings get global auto_time'), autoZone: await shell('settings get global auto_time_zone') };
  const failures = [];
  try {
    await shell('settings put global auto_time 0');
    await shell('settings put global auto_time_zone 0');
    for (const zone of ZONES) await inZone(zone).catch((e) => failures.push(`${zone}: ${String(e?.message || e).split('\n')[0]}`));
  } finally {
    await shell(`cmd alarm set-timezone ${was.zone || 'GMT'}`).catch(() => '');
    await shell(`date @${started.device + Math.round((Date.now() - started.host) / 1000)}`).catch(() => '');
    await shell(`settings put global auto_time ${was.autoTime === '0' ? 0 : 1}`);
    await shell(`settings put global auto_time_zone ${was.autoZone === '0' ? 0 : 1}`);
  }
  expect(!failures.length, failures.join(' ;; '));
}
