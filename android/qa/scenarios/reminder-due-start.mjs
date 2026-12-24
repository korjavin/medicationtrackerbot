// A dose reminder that falls due while the app starts, restarts or gets a new list (bd med-9chj), local mode, a real
// medication. A start sends up to three lists, each sets the alarm again and Android lets that go off 5 s later at the
// earliest, or the alarm waits for the app's busy main thread: a list can then come between the dose's time and its ring.
// Every try is written as one line of events in the order of the phone's clock (events()), and ORDERS says which order a
// case needs. A try in another order proves nothing and is made again; a case that never gets its order is red.
// results.reminderDueStart has every try with its line.
// The workflow runs this in three jobs (QA_PART): 1 = the app opened, 2 = app.restart, 3 = taken and snoozed.

const PART = process.env.QA_PART || '1';
const DE_PREFS = `/data/user_de/0/${process.env.QA_PKG || 'com.example.medtracker'}/shared_prefs/reminders.xml`;
/**
 * Seconds from the opening to the dose, less the usual time to the first list: one per try. The list has to come within
 * about a second after the dose's time, before the alarm that is still set for it.
 */
const SHIFTS = [-0.5, -0.7, -0.3, -0.9, -0.5, -0.7, -0.3, -1.1];
const NEAR = [0, 0.3, -0.3, 0.5, -0.5];
/** Seconds from app.restart to the dose: the new process sets the alarm again after about 1 s, its first list comes after 4 to 5 s. */
const LEADS = [2, 2.5, 3, 1.7, 2.2, 3.5, 2, 2.5];
/**
 * The events of a try: start (the app is opened), take (stored), snooze (asked for), restart (app.restart ends the process),
 * slot (the dose's time), list (the page's list reaches the shell; list+ = it kept a due row that has not rung),
 * new (a list that has the take or the snooze in it: it no longer names the dose, or has its row at the snooze end;
 * read from what the open page sent, so not known, just "list", for a page that starts), ring.
 * No try counts while another reminder is due from 5 minutes before to 15 s after the dose: a "+" is this dose's row.
 * What stands between two events of an order did not happen there: no ring, no other list.
 * rings: how often the dose has to ring in a try with this order; always: in every other try too.
 */
const ORDERS = {
  'repeats on': { order: /start (list )*slot list\+ /, rings: 1, always: true, want: 2 },
  'repeats off': { order: /start (list )*slot list\+ /, rings: 1, always: true, want: 2 },
  restart: { order: /restart slot list\+ /, rings: 1, always: true, want: 2 },
  'taken, then restart': { order: /take restart slot list /, rings: 0, want: 1 },
  'taken, new list before the time': { order: /take (list )*new (new )*slot /, rings: 0, want: 1 },
  'taken before the time, new list after it': { order: /take (list )*slot (list\+? )*new /, rings: 0, want: 1 },
  'taken after the time, before the ring': { order: /slot (list\+ )*take (list\+? )*new /, rings: 0, want: 1 },
  'snoozed after the time, before the ring': { order: /slot (list\+ )*snooze (list\+ )*new\+ /, rings: 1, want: 1 },
  // By the clock set forward, the app closed.
  'the repeat, one hour later': { order: /^slot ring $/, rings: 1 },
  'the end of the snooze': { order: /^slot ring $/, rings: 1 },
};

// No retry: a run that lost a ring must stay red.
export const retry = false;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function reminderDueStart(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.reminderDueStart = { tries: [] });
  const main = `am start -n ${pkg}/com.example.medtracker.MainActivity`;
  const start = `log -t QADUE go; ${main}`;
  const deviceNow = async () => Number(await shell('date +%s'));
  const posted = async (tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .some((k) => k[1] === pkg && k[3] === tag);
  /** The shell's lines since `from` (epoch s): { t, arm: next } or { t, fire: through, due }; { t, list, carried } is a list the page sent, { t, restart } the end by app.restart, { t, go } this script's own mark. */
  const lines = async (from) => (await shell('logcat -d -v epoch -s Notifications:I AppRestart:I QADUE:I')).split('\n').map((l) => {
    const t = Number((l.match(/^\s*(\d+\.\d+)/) || [])[1]);
    const arm = l.match(/: arm \w+ next=(\d+)/);
    const fire = l.match(/: fire posted \d+ of (\d+) due through=(\d+)/);
    const list = l.match(/: schedule items=(\d+) openTags=(\w+) carried=(\d+)/);
    if (l.includes('QADUE')) return { t, go: true };
    if (l.includes('AppRestart')) return l.includes('reminders ms=') ? { t, restart: true } : null;
    if (list) return { t, list: +list[1], tags: list[2], carried: +list[3] };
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
    const tag = `s:${slot}`;
    let rows = [];
    for (const end = Date.now() + 30_000; !rows.some((x) => x.tag === tag); await sleep(500)) {
      expect(Date.now() < end, `no stored row for ${tag}`);
      rows = await stored().catch(() => []);
    }
    others = rows.filter((x) => x.tag !== tag && x.fireAtUnix >= slot - 300 && x.fireAtUnix <= slot + 15).map((x) => x.fireAtUnix - slot);
    // From here on this page notes for each list it sends whether the dose is in it, and with which rows.
    await page.evaluate((t) => {
      const ln = window.LocalNotifications;
      const send = (ln.qaSend ||= ln.schedule);
      window.qaLists = [];
      ln.schedule = (items, openTags) => {
        const note = { at: Date.now() / 1000, items: items.length, open: !!openTags?.includes(t), rows: items.filter((x) => x.tag === t).map((x) => x.fireAtUnix) };
        window.qaLists.push(note);
        return send.call(ln, items, openTags).then((x) => { note.answered = Date.now() / 1000; return x; });
      };
    }, tag);
    return { slot, id, tag };
  };
  let others = [];
  /** The stored rows. */
  const stored = async () => JSON.parse((await shell(`run-as ${pkg} cat ${DE_PREFS}`)).match(/name="rows">([^<]*)</)[1]
    .replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  const timesOf = async (tag) => (await stored()).filter((x) => x.tag === tag).map((x) => x.fireAtUnix).sort((x, y) => x - y);
  /**
   * The line of events around `time`, with this script's own `marks` ({ take: epoch s }), and how often it rang.
   * `sent`: the open page's notes. A log line is the receipt of a note when it lies between its sending and its
   * answer with the same number of items, and neither fits another one; any other line stays "list".
   */
  const events = async (time, marks = {}, sent = []) => {
    const log = (await lines(time - 15)).filter((x) => x.t < time + 60);
    const fits = (n, x) => x.list === n.items && x.t >= n.at - 0.002 && x.t <= n.answered + 0.002; // both clocks in ms
    const isNew = (x) => {
      const [note, more] = sent.filter((n) => fits(n, x));
      if (!note || more || log.filter((y) => fits(note, y)).length > 1) return false;
      return marks.snooze ? note.rows.some((at) => at > time + 300) : !!marks.take && !note.open && !note.rows.length;
    };
    const all = [{ t: time, e: 'slot' }, ...Object.entries(marks).map(([e, t]) => ({ t, e }))];
    for (const x of log) {
      if (x.go) all.push({ t: x.t, e: 'start' });
      if (x.restart) all.push({ t: x.t, e: 'restart' });
      if (x.list !== undefined) all.push({ t: x.t, e: `${isNew(x) ? 'new' : 'list'}${x.carried ? '+' : ''}` });
      if (x.fire === time && x.due > 0) all.push({ t: x.t, e: 'ring' });
    }
    all.sort((a, b) => a.t - b.t);
    const began = all.find((x) => x.e === 'start')?.t;
    const first = all.find((x) => x.t > began && x.e.startsWith('list'))?.t;
    return {
      took: first && +(first - began).toFixed(2), // from the opening to the first list
      line: all.map((x) => `${x.e} `).join(''),
      times: all.map((x) => `${x.e} ${(x.t - time).toFixed(3)}`).join(', '), // seconds from the dose's time
      rings: all.filter((x) => x.e === 'ring').length,
    };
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
  const took = [];
  const usual = () => [...took].sort((a, b) => a - b)[Math.floor(took.length / 2)];
  await ctx.step('how soon a start sends its lists', async () => {
    await newDose(page);
    r.starts = [];
    for (let i = 0; i < 3; i++) {
      await close();
      const from = await deviceNow();
      await shell(start);
      await sleep(12_000);
      const l = await lines(from);
      const go = l.find((x) => x.go);
      expect(go, `no mark in the log: ${JSON.stringify(l)}`);
      r.starts.push(l.filter((x) => x.list !== undefined && x.t > go.t).map((x) => +(x.t - go.t).toFixed(2)));
    }
    took.push(...r.starts.map((s) => s[0]).filter(Boolean));
    expect(took.length, `no list after a start: ${JSON.stringify(r.starts)}`);
  });

  const failures = [];
  /** The one check of a try against ORDERS: whether it had its order; a wrong number of rings is a failure. */
  const judge = (name, t) => {
    const { order, rings, always } = ORDERS[name];
    t.others = others;
    t.forced = order.test(t.line) && !others.length;
    r.tries.push(Object.assign(t, { name }));
    ctx.log('due-start', JSON.stringify(t));
    if ((t.forced || always) && (t.rings !== rings || t.inShade !== rings > 0)) failures.push(`${name}: rang ${t.rings} times, in the shade: ${t.inShade}, ${t.line}`);
    return t.forced;
  };
  /** Tries until the order of the case came about as often as it has to. */
  async function until(name, one, shifts = SHIFTS) {
    const { want } = ORDERS[name];
    let n = 0;
    for (const shift of shifts) if (judge(name, await one(shift)) && ++n === want) return;
    failures.push(`${name}: the order came about ${n} times in ${shifts.length} tries, not ${want}`);
  }

  const opened = async (shift) => {
    page = await open();
    const { slot, tag } = await newDose(page);
    await close();
    const lead = Math.max(usual() + shift, 0.5);
    const go = slot - lead;
    await at(Math.floor(go), (go % 1) * 1000, start);
    await sleep((lead + 15) * 1000);
    const inShade = await posted(tag);
    await openedAgain();
    last = slot;
    const e = await events(slot);
    if (e.took) took.push(e.took); // the next try aims better
    return { slot, lead: +lead.toFixed(2), ...e, inShade };
  };
  /** Opened again: what has rung stays silent. */
  const openedAgain = async () => {
    await close();
    page = await open();
    await sleep(10_000);
  };
  let last = 0;
  const take = (slot, id) => page.evaluate(([s, m]) => window.apiCall('/api/medications/confirm-schedule', 'POST', {
    scheduled_at: new Date(s * 1000).toISOString(), medication_ids: [m],
  }).then(() => Date.now() / 1000), [slot, id]);

  const repeats = async (med) => {
    page = await open();
    r.repeatPref = await page.evaluate((m) => window.apiCall('/api/reminders/repeat', 'POST', { med: m }), med);
    await sleep(3000);
  };

  if (PART === '1') {
    await ctx.step('opened just before the dose is due, repeats on', async () => {
      await repeats('default');
      await until('repeats on', opened);
    });
    await ctx.shot('after-repeats-on');
  }

  /**
   * What happens to `tag` at `time`, reached by the phone's clock: it jumps to half a minute before and then runs on,
   * so the alarm itself goes off as usual. The clock stays ahead for the rest: moved back, the dose times would
   * lie before the last ring and stay silent.
   */
  const ringsAt = async (time, tag) => {
    await close();
    await shell('settings put global auto_time 0');
    await shell(`date @${time - 30}`).catch(() => '');
    const clock = (await deviceNow()) - time;
    expect(Math.abs(clock + 30) < 10, `the clock did not move: ${clock}`);
    await sleep(60_000);
    return { clock, ...(await events(time)), inShade: await posted(tag) };
  };
  if (PART === '1') {
    await ctx.step('the repeat of the last dose, one hour later: rings once', async () => {
      const tag = `s:${last}`;
      const rows = (await timesOf(tag)).map((x) => x - last);
      if (JSON.stringify(rows) !== '[3600,7200,10800,14400]') failures.push(`the dose's later rows: ${rows}`);
      const name = 'the repeat, one hour later';
      if (!judge(name, { slot: last, rows, ...(await ringsAt(last + 3600, tag)) })) failures.push(`${name}: not in order`);
    });
    await ctx.shot('after-repeat');

    await ctx.step('the same with repeats off', async () => {
      await repeats('off');
      await until('repeats off', opened);
    });
    await ctx.shot('after-repeats-off');
  }

  /**
   * app.restart of the open page so shortly before the dose that its time comes after the old process's end and before
   * the new page's first list. `taken`: the dose is taken right before it; its new list (2 s later) is never sent.
   */
  const restarted = (taken) => async (lead) => {
    page = await open();
    const { slot, id, tag } = await newDose(page);
    const go = slot - lead;
    await at(Math.floor(go), (go % 1) * 1000, 'true');
    const marks = taken ? { take: await take(slot, id) } : {};
    await page.evaluate(() => window.wgNative.postMessage(JSON.stringify({ op: 'app.restart', args: { fresh: true }, id: 'qa' }))).catch(() => {});
    await sleep(20_000);
    const inShade = await posted(tag);
    await openedAgain();
    const status = await page.evaluate(async (m) => (JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false })).data.medications.intakes)
      .filter((i) => String(i.medication_id) === String(m)).map((i) => i.status), id);
    if (!status.includes('TAKEN')) delete marks.take; // not stored: not the case's order
    return { slot, lead, status, ...(await events(slot, marks)), inShade };
  };
  if (PART === '2') {
    await ctx.step('repeats off', () => repeats('off'));
    await ctx.step('the dose due during app.restart, repeats off: rings', () => until('restart', restarted(false), LEADS));
    await ctx.shot('after-restart');
    await ctx.step('taken, then due during app.restart: quiet', () => until('taken, then restart', restarted(true), LEADS));
  }

  /** The page sends its list now (the repeat setting saved unchanged does that): the alarm is set again and goes off 5 s later at the earliest. */
  const listAt = async (time) => {
    await at(Math.floor(time), (time % 1) * 1000, 'true');
    await page.evaluate(() => window.apiCall('/api/reminders/repeat', 'POST', { med: 'off' }));
  };
  /** A list `back` s after the dose's time (negative: before); the dose is taken at `when`, and the page's next list follows 2 s later. */
  const taken = (back, when) => async (shift) => {
    page = await open();
    const { slot, id, tag } = await newDose(page);
    await listAt(slot + back + shift);
    const got = slot + when;
    await at(Math.floor(got), (got % 1) * 1000, 'true');
    const marks = { take: await take(slot, id) };
    await sleep(20_000);
    return { slot, ...(await events(slot, marks, await page.evaluate(() => window.qaLists))), inShade: await posted(tag) };
  };
  if (PART === '3') {
    await ctx.step('repeats off', () => repeats('off'));
    for (const [name, back, when] of [
      ['taken, new list before the time', -9, -5],
      ['taken before the time, new list after it', -2, -1],
      ['taken after the time, before the ring', -1, 0.3],
    ]) {
      await ctx.step(name, () => until(name, taken(back, when), NEAR));
    }
    await ctx.shot('after-taken');

    // The late ring that waits still comes (it may, Miles 2026-12-24); the snoozed one comes after the 10 minutes.
    await ctx.step('snoozed for 10 minutes after its time, before the ring: rings at the snooze end, once', async () => {
      let t;
      await until('snoozed after the time, before the ring', async (shift) => {
        page = await open();
        const { slot, id, tag } = await newDose(page);
        await listAt(slot - 2 + shift);
        await at(slot, 300, 'true');
        const res = await page.evaluate(([s, m]) => {
          const asked = Date.now() / 1000; // stored by the time a list has it: `new`
          return window.apiCall('/api/doses/act', 'POST', { occ_ids: [`intake-${m}-${s}`], action: 'snooze', minutes: 10 })
            .then((x) => ({ updated: x.updated, asked }));
        }, [slot, id]);
        expect(res.updated === 1, `not snoozed: ${JSON.stringify(res)}`);
        await sleep(15_000);
        t = { slot, end: (await timesOf(tag)).at(-1), ...(await events(slot, { snooze: res.asked }, await page.evaluate(() => window.qaLists))), inShade: await posted(tag) };
        return t;
      }, NEAR);
      expect(Math.abs(t.end - t.slot - 600) < 30, `no row at the snooze end: ${t.end - t.slot}`);
      const name = 'the end of the snooze';
      if (!judge(name, { slot: t.slot, ...(await ringsAt(t.end, `s:${t.slot}`)) })) failures.push(`${name}: not in order`);
    });
    await ctx.shot('after-snooze-end');
  }
  ctx.log('reminderDueStart', JSON.stringify(r, null, 2));
  await ctx.step('every open dose rang once, a taken one not', async () => expect(!failures.length, failures.join('; ')));
}
