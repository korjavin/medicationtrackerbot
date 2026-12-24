// A dose reminder that falls due while the app starts (bd med-9chj), local mode, a real medication:
// 1. repeats on, 2. repeats off: the closed app is opened some seconds before the dose is due, nothing else. The
//    page's list then comes after the dose's time and before its alarm: a start sends up to three lists, each sets
//    the alarm again and Android lets that go off 5 s later at the earliest, or the alarm waits for the app's busy
//    main thread. The reminder rings, once, and opening the app again does not ring it a second time.
// 3. the same dose's repeat, one hour later by the phone's clock set forward: it rings too, once.
// 4. the open app ends and starts itself (app.restart) some seconds before the dose is due: it rings, once.
// 5. the dose taken and app.restart right after it, before its new list: it stays quiet.
// 6. the page open, the dose taken: before its time with the new list before it too; before its time with the new
//    list after it; after its time and before the ring. It stays quiet.
// The order is read from the shell's own log lines (Notifications: schedule = a page's list, arm, fire); a try in which it did not come
// about proves nothing and is made again. results.reminderDueStart has every try.

const DE_PREFS = `/data/user_de/0/${process.env.QA_PKG || 'com.example.medtracker'}/shared_prefs/reminders.xml`;
/** Seconds from the opening to the dose, less the usual time to the first list: one per try. */
const SHIFTS = [1.5, 0, 2, -1, 1, -2, 2.5, 0.5];
const WANT = 2;

// No retry: a run that lost a ring must stay red.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function reminderDueStart(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.reminderDueStart = { tries: [] });
  const main = `am start -n ${pkg}/com.example.medtracker.MainActivity`;
  const deviceNow = async () => Number(await shell('date +%s'));
  const posted = async (tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .some((k) => k[1] === pkg && k[3] === tag);
  /** The shell's lines since `from` (epoch s): { t, arm: next } or { t, fire: through, due }; { t, list, carried } is a list the page sent, { t, restart } the end by app.restart, { t, go } this script's own mark. */
  const lines = async (from) => (await shell('logcat -d -v epoch -s Notifications:I AppRestart:I QADUE:I')).split('\n').map((l) => {
    const t = Number((l.match(/^\s*(\d+\.\d+)/) || [])[1]);
    const arm = l.match(/: arm \w+ next=(\d+)/);
    const fire = l.match(/: fire posted \d+ of (\d+) due through=(\d+)/);
    const list = l.match(/: schedule items=(\d+) carried=(\d+)/);
    if (l.includes('QADUE')) return { t, go: true };
    if (l.includes('AppRestart')) return l.includes('reminders ms=') ? { t, restart: true } : null;
    if (list) return { t, list: +list[1], carried: +list[2] };
    return arm ? { t, arm: +arm[1] } : fire ? { t, fire: +fire[2], due: +fire[1] } : null;
  }).filter((l) => l && l.t >= from);
  /** On the device itself: at `sec` (its clock) plus `ms`, run `cmd`. */
  const at = (sec, ms, cmd) => shell(`while [ $(date +%s) -lt ${sec} ]; do sleep 0.05; done; sleep ${(ms / 1000).toFixed(2)}; ${cmd}`);
  /** Ends the process the way the system does (a force-stop would drop the alarm). */
  const close = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}`).catch(() => '');
    if (pid) await shell(`kill -9 ${pid}`);
    await sleep(1000);
  };
  const open = async () => {
    await shell(main);
    const page = await ctx.attachPage();
    expect(page, 'no WebView page');
    await ctx.waitLocalReady(page);
    return page;
  };
  /** A new daily medication, due at the next full minute at least 60 s away; returns once its row is stored. */
  const newDose = async (page) => {
    const slot = Math.ceil(((await deviceNow()) + 60) / 60) * 60;
    const id = await page.evaluate(async ([name, s]) => {
      const d = new Date(s * 1000);
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      await window.apiCall('/api/medications', 'POST', { name, dosage: '5mg', schedule: JSON.stringify({ type: 'daily', times: [hhmm] }) });
      return (await window.apiCall('/api/medications', 'GET')).find((m) => m.name === name).id;
    }, [`QA due ${slot}`, slot]);
    for (const end = Date.now() + 30_000; !(await shell(`run-as ${pkg} cat ${DE_PREFS}`).catch(() => '')).includes(`s:${slot}&quot;`); await sleep(500)) {
      expect(Date.now() < end, `no stored row for s:${slot}`);
    }
    return { slot, id, tag: `s:${slot}` };
  };
  /** What the log says of the dose: `forced` = a page's list came after its time and before the reminder had rung. */
  const verdict = async (slot, from) => {
    const log = (await lines(from)).map((x) => ({ ...x, t: +(x.t - slot).toFixed(2) })).filter((x) => x.t > -15 && x.t < 60);
    const rings = log.filter((x) => x.fire === slot && x.due > 0);
    const list = log.find((x) => x.list !== undefined && x.t >= 0);
    return { forced: !!list && !(rings[0]?.t < list.t), rings: rings.length, ringAt: rings[0]?.t, listAt: list?.t, carried: list?.carried, log };
  };

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await shell('logcat -G 16M');
  // The scene seeds a vault (no first run); then the plain app, whose clock is not pinned.
  let page = await ctx.step('local mode', async () => {
    await ctx.launchLocal('today');
    return ctx.launchLocal(undefined, { extra: false });
  });

  // How long this device's starts take from the tap to the first list.
  let usual = 0;
  await ctx.step('how soon a start sends its lists', async () => {
    await newDose(page);
    r.starts = [];
    for (let i = 0; i < 3; i++) {
      await close();
      const from = await deviceNow();
      await shell(`log -t QADUE go; ${main}`);
      await sleep(12_000);
      const l = await lines(from);
      const go = l.find((x) => x.go);
      expect(go, `no mark in the log: ${JSON.stringify(l)}`);
      r.starts.push(l.filter((x) => x.list !== undefined && x.t > go.t).map((x) => +(x.t - go.t).toFixed(2)));
    }
    const first = r.starts.map((s) => s[0]).sort((a, b) => a - b)[1];
    expect(first > 0, `no list after a start: ${JSON.stringify(r.starts)}`);
    usual = first;
  });

  const failures = [];
  /** Tries until the order came about WANT times; `check` judges a try, `always`: one without the order too. */
  async function until(name, check, one, { always = false, want = WANT, shifts = SHIFTS } = {}) {
    let n = 0;
    for (const [i, shift] of shifts.entries()) {
      const t = { name, try: i + 1, ...(await one(shift)) };
      r.tries.push(t);
      ctx.log('due-start', JSON.stringify(t));
      if ((t.forced || always) && !check(t)) failures.push(`${name}, try ${t.try}: rang ${t.rings} times, in the shade: ${t.inShade}`);
      if (t.forced && ++n === want) return;
    }
    failures.push(`${name}: the order came about ${n} times in ${shifts.length} tries, not ${want}`);
  }
  const once = (t) => t.rings === 1 && t.inShade;
  const quiet = (t) => !t.rings && !t.inShade;

  /** `start` is called `lead` seconds before the dose of a page just closed, or of the page still open (`stay`). */
  const due = (start, stay) => async (shift) => {
    page = await open();
    const { slot, tag } = await newDose(page);
    if (!stay) await close();
    const lead = Math.max(usual + shift, stay ? 1.5 : 0.5);
    const go = slot - lead;
    await start(Math.floor(go), (go % 1) * 1000);
    await sleep((lead + 15) * 1000);
    const inShade = await posted(tag);
    // Opened again: what has rung stays silent.
    await close();
    await open();
    await sleep(10_000);
    last = slot;
    return { slot, lead: +lead.toFixed(2), ...(await verdict(slot, slot - 15)), inShade };
  };
  let last = 0;
  const opened = due((sec, ms) => at(sec, ms, main));

  await ctx.step('opened just before the dose is due, repeats on', async () => {
    page = await open();
    r.repeatPref = await page.evaluate(() => window.apiCall('/api/reminders/repeat', 'POST', { med: 'default' }));
    await sleep(3000);
    await until('repeats on', once, opened, { always: true });
  });
  await ctx.shot('after-repeats-on');

  // The clock jumps to half a minute before the repeat and then runs on, so the alarm itself goes off as usual.
  // It stays ahead for the rest: moved back, the dose times would lie before the last ring and stay silent.
  await ctx.step('the repeat of the last dose, one hour later: rings once', async () => {
    const repeat = last + 3600;
    const rows = JSON.parse((await shell(`run-as ${pkg} cat ${DE_PREFS}`)).match(/name="rows">([^<]*)</)[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    const t = (r.repeat = { slot: last, stored: rows.filter((x) => x.tag === `s:${last}`).map((x) => x.fireAtUnix - last) });
    await close();
    await shell('settings put global auto_time 0');
    await shell(`date @${repeat - 30}`).catch(() => '');
    t.clock = (await deviceNow()) - repeat;
    expect(Math.abs(t.clock + 30) < 10, `the clock did not move: ${t.clock}`);
    await sleep(60_000);
    const l = await lines(repeat - 40);
    t.log = l.map((x) => ({ ...x, t: +(x.t - repeat).toFixed(2) }));
    t.rings = l.filter((x) => x.fire === repeat && x.due > 0).length;
    t.inShade = await posted(`s:${last}`);
    ctx.log('due-start repeat', JSON.stringify(t));
    if (!once(t)) failures.push(`the repeat rang ${t.rings} times, in the shade: ${t.inShade}`);
    if (JSON.stringify(t.stored) !== '[3600,7200,10800,14400]') failures.push(`the dose's later rows: ${t.stored}`);
  });
  await ctx.shot('after-repeat');

  await ctx.step('the same with repeats off', async () => {
    page = await open();
    await page.evaluate(() => window.apiCall('/api/reminders/repeat', 'POST', { med: 'off' }));
    await sleep(3000);
    await until('repeats off', once, opened, { always: true });
  });
  await ctx.shot('after-repeats-off');

  await ctx.step('app.restart just before the dose is due, repeats off', () => until('restart', once, due(async (sec, ms) => {
    await at(sec, ms, 'true');
    await page.evaluate(() => window.wgNative.postMessage(JSON.stringify({ op: 'app.restart', args: { fresh: true }, id: 'qa' }))).catch(() => {});
  }, true), { always: true }));
  await ctx.shot('after-restart');

  // The take is stored, the page's new list (2 s later) is not sent any more: the started page's first list has to
  // take the reminder out, and it comes after the dose's time.
  await ctx.step('taken, then app.restart before the new list: quiet', () => until('taken and restarted', quiet, async (shift) => {
    page = await open();
    const { slot, id, tag } = await newDose(page);
    const go = slot - Math.max(usual + shift, 0.2);
    await at(Math.floor(go), (go % 1) * 1000, 'true');
    await page.evaluate(([s, m]) => window.apiCall('/api/medications/confirm-schedule', 'POST', {
      scheduled_at: new Date(s * 1000).toISOString(), medication_ids: [m],
    }).then(() => window.wgNative.postMessage(JSON.stringify({ op: 'app.restart', args: { fresh: true }, id: 'qa' }))), [slot, id]).catch(() => {});
    await sleep(20_000);
    const inShade = await posted(tag);
    const v = await verdict(slot, slot - 15);
    const end = v.log.find((x) => x.restart)?.t;
    const list = v.log.find((x) => x.list !== undefined && x.t > end)?.t;
    page = await open();
    const status = await page.evaluate(async (m) => (JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications.intakes)
      .filter((i) => String(i.medication_id) === String(m)).map((i) => i.status), id);
    return { ...v, slot, restartAt: end, list, status, forced: end !== undefined && status.includes('TAKEN') && list > 0 && !(v.ringAt < list), inShade };
  }, { want: 1, shifts: [0, 0.4, -0.4, 0.8, -1, 1.2, -1.5, 0.2] }));

  /**
   * The app comes back to the front `back` s after the dose's time (negative: before), which sends a list and
   * sets the alarm again; the dose is taken at `take`, and the page's next list follows 2 s later.
   */
  const taken = (back, take, right) => async (shift) => {
    page = await open();
    const { slot, id, tag } = await newDose(page);
    const go = slot + back + shift - 2;
    await at(Math.floor(go), (go % 1) * 1000, `input keyevent KEYCODE_HOME; sleep 2; ${main}`);
    const got = slot + take;
    await at(Math.floor(got), (got % 1) * 1000, 'true');
    const t = await page.evaluate(([s, m]) => window.apiCall('/api/medications/confirm-schedule', 'POST', {
      scheduled_at: new Date(s * 1000).toISOString(), medication_ids: [m],
    }).then(() => Date.now() / 1000), [slot, id]);
    await sleep(20_000);
    const v = await verdict(slot, slot - 15);
    const rel = +(t - slot).toFixed(2);
    const list = v.log.find((x) => x.list !== undefined && x.t > rel + 1.5)?.t;
    return { ...v, slot, takenAt: rel, list, forced: list !== undefined && right(rel, list) && !(v.ringAt < list), inShade: await posted(tag) };
  };
  for (const [name, back, take, right] of [
    ['taken, new list before the time', -9, -5, (t, list) => list < 0],
    ['taken before the time, new list after it', -3, -1, (t, list) => t < 0 && list > 0],
    ['taken after the time, before the ring', -1.5, 0.3, (t, list) => t > 0 && list > 0],
  ]) {
    await ctx.step(name, () => until(name, quiet, taken(back, take, right), { want: 1, shifts: [0, 0.5, -0.5, 1, -1] }));
  }
  await ctx.shot('after-taken');
  ctx.log('reminderDueStart', JSON.stringify(r, null, 2));
  await ctx.step('every open dose rang once, a taken one not', async () => expect(!failures.length, failures.join('; ')));
}
