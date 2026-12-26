// The phone's clock is set back after a reminder rang (bd med-wxc5), local mode, real medications.
// Each case starts at 14:00 of a new day. A = the dose that rings before the change, B = the next open dose after it.
// 1. app open, back by 10 minutes and by 5 hours: B, added after the change, rings at its time; A, when its time
//    comes again: quiet after 10 minutes, rings after 5 hours;
// 2. app closed, the clock 5 hours ahead for a while, then right again: B, passed over meanwhile, rings at its time;
// 3. back by 5 hours, the process killed right after it lowered its mark and the old mark on the disk again (a full
//    phone): the next start lowers it again and B rings;
// 4. a correction by 3 seconds right after the ring: A does not ring twice;
// 5. back by 5 hours: B snoozed in the app rings at the snooze end, its hourly repeat rings, and the next repeat,
//    silenced by a Take on the widget, rings right after Undo. After 10 minutes back, A's hourly repeat rings too.
// The clock is moved over the waits in between; each ring itself is reached by the running clock.
// results.clockSetBack has every case with the shell's own lines, and `gap`: seconds from the clock change to the
// moment the shell lowered its mark. Until then a dose that comes due would be missed; the shell allows for 5.

const DE_PREFS = `/data/user_de/0/${process.env.QA_PKG || 'com.example.medtracker'}/shared_prefs/reminders.xml`;
const HOUR = 3600;

// No retry: the run moves the clock, and a lost ring must stay red.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function clockSetBack(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.clockSetBack = { cases: [] });
  const deviceNow = async () => Number(await shell('date +%s'));
  const setClock = async (unix) => {
    await shell(`date @${unix}`).catch(() => '');
    expect(Math.abs((await deviceNow()) - unix) < 10, 'the clock did not move');
  };
  const until = (unix) => shell(`while [ $(date +%s) -lt ${unix} ]; do sleep 0.2; done`);
  const inShade = async (slot) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .some((k) => k[1] === pkg && k[3] === `s:${slot}`);
  const stored = async (key = 'rows') => JSON.parse((await shell(`run-as ${pkg} cat ${DE_PREFS}`)).match(new RegExp(`name="${key}">([^<]*)<`))[1]
    .replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  /** The shell's lines since the mark, in the order they were written: the clock says nothing about it here. */
  const mark = async (name) => { await shell(`log -t QACLOCK ${name}`); return name; };
  const lines = async (name) => (await shell('logcat -d -v epoch -s Notifications:I QACLOCK:I')).split(new RegExp(`QACLOCK *: ${name}\\b`)).pop()
    .split('\n').filter((l) => /: (fire|arm|schedule|clock) /.test(l)).map((l) => l.trim());
  const gap = (log, unix) => log.filter((l) => l.includes(': clock set back')).map((l) => +(parseFloat(l) - unix).toFixed(3))[0];
  const rings = (log, slot) => log.filter((l) => new RegExp(`: fire posted [1-9]\\d* of \\d+ due through=${slot} `).test(l)).length;
  const close = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}`).catch(() => '');
    if (pid) await shell(`kill -9 ${pid}`);
    await sleep(1000);
  };
  const open = async () => {
    await shell(`am start -n ${pkg}/com.example.medtracker.MainActivity`);
    const page = await ctx.attachPage();
    expect(page, 'no WebView page');
    await ctx.waitLocalReady(page);
    return page;
  };
  /** A new daily medication at `slot`; returns once its row is stored. */
  const newDose = async (page, slot) => {
    await page.evaluate(async (s) => {
      const d = new Date(s * 1000);
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      await window.apiCall('/api/medications', 'POST', { name: `QA clock ${s}`, dosage: '5mg', schedule: JSON.stringify({ type: 'daily', times: [hhmm] }) });
    }, slot);
    for (const end = Date.now() + 30_000; !(await stored().catch(() => [])).some((x) => x.tag === `s:${slot}` && x.fireAtUnix === slot); await sleep(500)) {
      expect(Date.now() < end, `no stored row for s:${slot}`);
    }
  };
  const nextMinute = async (spare = 45) => Math.ceil(((await deviceNow()) + spare) / 60) * 60;

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await shell('logcat -G 16M');
  await shell('settings put global auto_time 0');
  await shell(`appwidget grantbind --package ${pkg} --user 0`);
  await shell('settings put global heads_up_notifications_enabled 0'); // a reminder's own Take over the widget
  // The scene seeds a vault (no first run); then the plain app, whose clock is not pinned.
  await ctx.step('local mode', async () => {
    await ctx.launchLocal('today');
    await ctx.launchLocal(undefined, { extra: false });
  });
  const [h, m, s] = (await shell('date +%H:%M:%S')).split(':').map(Number);
  const twoPm = (await deviceNow()) - h * HOUR - m * 60 - s + 14 * HOUR;
  let day = 0;
  /** 14:00 of a new day, the app opened there. */
  const start = async () => {
    await close();
    await setClock(twoPm + ++day * 86_400);
    return open();
  };

  const failures = [];
  const done = (t, want) => {
    r.cases.push(t);
    ctx.log('clock-set-back', JSON.stringify(t));
    for (const [k, v] of Object.entries(want)) if (t[k] !== v) failures.push(`${t.name}: ${k}=${t[k]}, not ${v}`);
  };
  /**
   * The clock runs to `slot` again from 20 s before it; how often the dose then rings. `later`: as if the 5 hours had
   * really passed. Only the clock moves over them here, so the shell's note of when a dose rang is moved back by hand.
   */
  const comesAgain = async (slot, name, later = false) => {
    if (later) {
      await close();
      await shell(`run-as ${pkg} sed -i 's/\\(up&quot;:\\)[0-9]*/\\1-18000/g' ${DE_PREFS}`);
      expect((await shell(`run-as ${pkg} cat ${DE_PREFS}`)).includes('up&quot;:-18000'), 'no note of a ring to move back');
    }
    await mark(name);
    await setClock(slot - 20);
    await until(slot + 15);
    return rings(await lines(name), slot);
  };

  for (const [name, back, again] of [['open-10min', 600, 0], ['open-5h', 5 * HOUR, 1]]) {
    await ctx.step(`app open, the clock back: ${name}`, async () => {
      const page = await start();
      const a = await nextMinute();
      await mark(`${name}-a`);
      await newDose(page, a);
      await until(a + 10);
      const aRang = rings(await lines(`${name}-a`), a);
      await mark(`${name}-b`);
      const to = (await deviceNow()) - back;
      await setClock(to);
      await sleep(5000);
      const b = await nextMinute();
      await newDose(page, b);
      await until(b + 20);
      const log = await lines(`${name}-b`);
      const t = { name, a, back, b, gap: gap(log, to), aRang, bRang: rings(log, b), bInShade: await inShade(b), aAtOnce: rings(log, a), log };
      // The note of A's ring counts only with the phone's own boot counter, which a unit test can't show.
      t.boot = (await stored('heard')).find((n) => n.tag === `s:${a}`)?.boot;
      t.noted = t.boot > 0;
      await ctx.shot(name);
      t.aAgain = await comesAgain(a, `${name}-again`, !!again);
      t.aRepeat = await comesAgain(a + HOUR, `${name}-repeat`);
      done(t, { aRang: 1, bRang: 1, bInShade: true, aAtOnce: 0, noted: true, aAgain: again, aRepeat: 1 });
    });
  }

  await ctx.step('app closed, the clock 5 h ahead and right again', async () => {
    const name = 'closed-ahead-5h';
    const page = await start();
    const b = (await nextMinute()) + 180;
    const a = b + 5 * HOUR - 60;
    await newDose(page, b);
    await newDose(page, a);
    await close();
    await mark(`${name}-a`);
    await setClock(a - 20);
    await until(a + 10);
    const ahead = await lines(`${name}-a`);
    await mark(`${name}-b`);
    const to = (await deviceNow()) - 5 * HOUR;
    await setClock(to);
    await until(b + 20);
    const log = await lines(`${name}-b`);
    const t = { name, a, b, gap: gap(log, to), aRang: rings(ahead, a), bAhead: rings(ahead, b), bRang: rings(log, b), bInShade: await inShade(b), aAtOnce: rings(log, a), ahead, log };
    t.aAgain = await comesAgain(a, `${name}-again`, true);
    done(t, { aRang: 1, bRang: 1, bInShade: true, aAtOnce: 0, aAgain: 1 });
  });

  await ctx.step('the process killed right after the mark was lowered, the lowered mark not on the disk', async () => {
    const name = 'killed-5h';
    const page = await start();
    const b = (await nextMinute()) + 240;
    const a = b + 5 * HOUR - 180;
    await newDose(page, b);
    await newDose(page, a);
    await close();
    await mark(`${name}-a`);
    await setClock(a - 20);
    await until(a + 10);
    const aRang = rings(await lines(`${name}-a`), a);
    await mark(`${name}-kill`);
    await setClock((await deviceNow()) - 5 * HOUR);
    for (const end = Date.now() + 10_000; !(await lines(`${name}-kill`)).some((l) => l.includes(': clock set back')); await sleep(200)) {
      expect(Date.now() < end, 'the mark was not lowered');
    }
    await shell(`kill -9 $(pidof ${pkg})`);
    await sleep(1000);
    expect(!(await shell(`pidof ${pkg}`).catch(() => '')).trim(), 'the process still runs');
    // What a full phone's disk would still hold: the old mark, put back by hand.
    await shell(`run-as ${pkg} sed -i 's/\\(name="postedThrough" value="\\)[0-9]*/\\1${a}/' ${DE_PREFS}`);
    expect((await shell(`run-as ${pkg} cat ${DE_PREFS}`)).includes(`name="postedThrough" value="${a}"`), 'the old mark is not back');
    await mark(`${name}-b`);
    await open();
    expect((await deviceNow()) < b - 5, 'the app opened too late for B');
    await until(b + 20);
    const log = await lines(`${name}-b`);
    const lowered = log.filter((l) => l.includes(`: clock set back: mark ${a} lowered`) && parseFloat(l) < b - 5).length;
    done({ name, a, b, aRang, lowered, bRang: rings(log, b), bInShade: await inShade(b), aAtOnce: rings(log, a), log },
      { aRang: 1, lowered: 1, bRang: 1, bInShade: true, aAtOnce: 0 });
  });

  await ctx.step('a correction by 3 s right after the ring', async () => {
    const name = 'back-3s';
    const page = await start();
    const a = await nextMinute();
    await mark(name);
    await newDose(page, a);
    await shell(`while [ $(date +%s) -lt ${a + 1} ]; do sleep 0.05; done; date @${a - 2}`).catch(() => '');
    const clock = (await deviceNow()) - a;
    await until(a + 20);
    const log = await lines(name);
    done({ name, a, clock, aRang: rings(log, a), log }, { aRang: 1 });
  });

  await ctx.step('back by 5 h: a snooze, a repeat and an Undo on the widget', async () => {
    const name = 'snooze-repeat-undo';
    // As widget-take does it, without the launcher, which stops responding and covers the widget.
    const home = () => shell(`am force-stop com.google.android.apps.nexuslauncher; am start -W -f 0x10008000 -n ${pkg}/com.example.medtracker.QaWidgetHost`);
    await home(); // the shell keeps the page's widget list only once there is a widget
    await ctx.waitFor({ text: "Open the app to see today's doses" }, 30_000);
    const page = await start();
    // Only this case's doses, or the widget's Take could be another one's.
    await page.evaluate(async () => {
      const v = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
      v.data.medications.items = [];
      v.data.medications.intakes = [];
      return window.CloudVault.importAll(JSON.stringify(v), { mode: 'replace' });
    });
    const a = await nextMinute();
    await newDose(page, a);
    await until(a + 10);
    await setClock((await deviceNow()) - 5 * HOUR);
    await sleep(5000);
    const b = await nextMinute();
    await newDose(page, b);
    await until(b + 10);
    const next = async (from) => {
      const at = (await stored()).filter((x) => x.tag === `s:${b}` && x.fireAtUnix > from).map((x) => x.fireAtUnix).sort((x, y) => x - y)[0];
      expect(at && at < a, `no row before the old mark: ${at}`);
      return at;
    };
    const t = { name, a, b };
    t.snoozed = await page.evaluate(async (s) => {
      const med = (await window.apiCall('/api/medications')).find((x) => x.name === `QA clock ${s}`);
      return (await window.apiCall('/api/doses/act', 'POST', { occ_ids: [`intake-${med.id}-${s}`], action: 'snooze', minutes: 10 })).updated;
    }, b);
    await sleep(5000);
    t.end = await next(await deviceNow());
    expect(Math.abs(t.end - b - 600) < 60, `no row at the snooze end: ${t.end - b}`);
    t.snoozeRang = await comesAgain(t.end, `${name}-snooze`);
    t.repeat = await next(t.end);
    t.repeatRang = await comesAgain(t.repeat, `${name}-repeat`);
    const last = await next(t.repeat);

    const { device } = ctx;
    await close();
    await setClock(last - 45);
    await home();
    await ctx.waitFor({ text: 'Take' }, 30_000);
    await setClock(last - 20);
    await sleep(5000); // the widget draws itself again for the new time: a tap during that finds the old button
    await mark(`${name}-undo`);
    await device.tap({ text: 'Take' });
    await ctx.waitFor({ text: 'Undo' }, 15_000);
    await until(last + 5);
    const counts = async () => (await lines(`${name}-undo`)).map((l) => l.match(/fire posted (\d+) of [1-9]/)?.[1]).filter(Boolean).join();
    t.beforeUndo = await counts();
    await device.tap({ text: 'Undo' });
    await sleep(20_000);
    t.afterUndo = await counts();
    t.log = await lines(`${name}-undo`);
    await ctx.shot(name);
    done(t, { snoozed: 1, snoozeRang: 1, repeatRang: 1, beforeUndo: '0', afterUndo: '0,1' });
  });

  ctx.log('clockSetBack', JSON.stringify(r, null, 2));
  await ctx.step('every open dose rang at its new time, none twice within minutes', async () => expect(!failures.length, failures.join('; ')));
}
