// A dose reminder that falls due while the app starts (bd med-9chj), local mode, a real medication:
// 1. repeats on, 2. repeats off: the closed app is opened some seconds before the dose is due, nothing else. The
//    page's list then comes after the dose's time and before its alarm: a start sends up to three lists, each sets
//    the alarm again and Android lets that go off 5 s later at the earliest, or the alarm waits for the app's busy
//    main thread. The reminder rings, once, and opening the app again does not ring it a second time.
// 3. the page open, its list 2-3 s before the time, the dose taken after it: it stays quiet.
// The order is read from the shell's own log lines (Notifications: arm / fire); a try in which it did not come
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
  /** The shell's lines since `from` (epoch s): { t, arm: next } or { t, fire: through, due }; { t, go } is this script's own mark. */
  const lines = async (from) => (await shell('logcat -d -v epoch -s Notifications:I QADUE:I')).split('\n').map((l) => {
    const t = Number((l.match(/^\s*(\d+\.\d+)/) || [])[1]);
    const arm = l.match(/: arm \w+ next=(\d+)/);
    const fire = l.match(/: fire posted \d+ of (\d+) due through=(\d+)/);
    if (l.includes('QADUE')) return { t, go: true };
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
  /** What the log says of the dose: `forced` = a list came after its time and before the reminder had rung. */
  const verdict = async (slot, from) => {
    const l = await lines(from);
    const rings = l.filter((x) => x.fire === slot && x.due > 0);
    const after = l.find((x) => x.arm && x.t >= slot);
    const forced = !!after && !(rings[0]?.t < after.t);
    return { forced, rings: rings.length, ringAt: rings[0] && +(rings[0].t - slot).toFixed(2),
      log: l.map((x) => ({ ...x, t: +(x.t - slot).toFixed(2) })).filter((x) => x.t > -15 && x.t < 60) };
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
      r.starts.push(l.filter((x) => x.arm && x.t > go.t).map((x) => +(x.t - go.t).toFixed(2)));
    }
    const first = r.starts.map((s) => s[0]).sort((a, b) => a - b)[1];
    expect(first > 0, `no list after a start: ${JSON.stringify(r.starts)}`);
    usual = first;
  });

  const failures = [];
  /** Tries until the order came about WANT times; `check` judges a try, `always`: one without the order too. */
  async function until(name, check, one, always) {
    let n = 0;
    for (const [i, shift] of SHIFTS.entries()) {
      const t = { name, try: i + 1, ...(await one(shift)) };
      r.tries.push(t);
      ctx.log('due-start', JSON.stringify(t));
      if ((t.forced || always) && !check(t)) failures.push(`${name}, try ${t.try}: rang ${t.rings} times, in the shade: ${t.inShade}`);
      if (t.forced && ++n === WANT) return;
    }
    failures.push(`${name}: the order came about ${n} times in ${SHIFTS.length} tries, not ${WANT}`);
  }
  const once = (t) => t.rings === 1 && t.inShade;
  const quiet = (t) => !t.rings && !t.inShade;

  const opened = async (shift) => {
    page = await open();
    const { slot, tag } = await newDose(page);
    await close();
    const lead = Math.max(usual + shift, 0.5);
    const go = slot - lead;
    await at(Math.floor(go), (go % 1) * 1000, main);
    await sleep((lead + 15) * 1000);
    const inShade = await posted(tag);
    // Opened again: what has rung stays silent.
    await close();
    await open();
    await sleep(10_000);
    return { lead: +lead.toFixed(2), ...(await verdict(slot, slot - 15)), inShade };
  };

  await ctx.step('opened just before the dose is due, repeats on', () => until('repeats on', once, opened, true));
  await ctx.shot('after-repeats-on');
  await ctx.step('the same with repeats off', async () => {
    page = await open();
    r.repeatPref = await page.evaluate(() => window.apiCall('/api/reminders/repeat', 'POST', { med: 'off' }));
    await sleep(3000);
    await until('repeats off', once, opened, true);
  });
  await ctx.shot('after-repeats-off');

  await ctx.step('taken just before its time: quiet', async () => {
    await until('taken', quiet, async () => {
      page = await open();
      const { slot, id, tag } = await newDose(page);
      // The return to the front sends a list 2-3 s before the time; taking the dose sends the next one 2 s later.
      await at(slot - 5, 0, `input keyevent KEYCODE_HOME; sleep 2; ${main}`);
      await at(slot - 1, 0, 'true');
      const taken = await page.evaluate(([s, m]) => window.apiCall('/api/medications/confirm-schedule', 'POST', {
        scheduled_at: new Date(s * 1000).toISOString(), medication_ids: [m],
      }).then(() => Date.now() / 1000), [slot, id]);
      await sleep(25_000);
      return { ...(await verdict(slot, slot - 15)), takenAt: +(taken - slot).toFixed(2), inShade: await posted(tag) };
    });
  });
  await ctx.shot('after-taken');
  ctx.log('reminderDueStart', JSON.stringify(r, null, 2));
  await ctx.step('every open dose rang once, the taken one not', async () => expect(!failures.length, failures.join('; ')));
}
