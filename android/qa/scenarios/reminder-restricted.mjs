// Does Android's own background restriction delay a reminder with the app closed (bd med-nt9p.78)?
// States: control (unrestricted), bg (RUN_ANY_IN_BACKGROUND ignore: "Restricted" battery use), bucket
// (standby bucket RESTRICTED). Each with and without the exact-alarm grant, REPEATS times, unplugged
// (charging lifts bucket limits). A trial: open the app, schedule one row over the bridge, close and
// kill the app, set the state, read it back before and at the due time, then take the fire time from
// the shell's own "fire posted … through=<due>" logcat line. Not fired: `dumpsys alarm` names the
// time the system moved it to, and the state is lifted to see the held alarm go.
// It measures AOSP only: an emulator says nothing about phone makers' own battery managers.
// results.reminderRestricted has every trial; a trial that could not be set up fails the run.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const retry = false;

const REPEATS = 3;
const LEAD = 40;
/** Seconds after the due time a trial waits for the alarm; the first restricted trial of a case waits longer. */
const WAIT = 90;
const LONG_WAIT = 240;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

const rawCall = (page, op, args) => page.evaluate(([o, a]) => new Promise((resolve) => {
  const b = window.wgNative;
  if (!b) return resolve({ ok: false, error: 'no bridge' });
  const id = `qa-${Math.random()}`;
  b.addEventListener('message', (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id === id) resolve(m.error != null ? { ok: false, error: m.error } : { ok: true, result: m.result });
  });
  b.postMessage(JSON.stringify({ op: o, args: a || {}, id }));
  setTimeout(() => resolve({ ok: false, error: 'timeout' }), 10_000);
}), [op, args]);

export default async function reminderRestricted(ctx) {
  const { shell, pkg, sleep } = ctx;
  const quiet = (cmd) => shell(cmd).catch((e) => `error ${String(e?.message).split('\n')[0]}`);
  const now = async () => Number(await shell('date +%s'));
  const r = (ctx.results.reminderRestricted = {
    api: await shell('getprop ro.build.version.sdk'),
    image: await shell('getprop ro.build.fingerprint'),
    trials: [],
  });
  const lift = async () => {
    await shell(`cmd appops set ${pkg} RUN_ANY_IN_BACKGROUND allow`);
    await shell(`am set-standby-bucket ${pkg} active`);
  };
  const apply = {
    control: lift,
    bg: async () => { await lift(); await shell(`cmd appops set ${pkg} RUN_ANY_IN_BACKGROUND ignore`); },
    bucket: async () => { await lift(); await shell(`am set-standby-bucket ${pkg} restricted`); },
  };
  /** The state the system reports now; bucket 45 is RESTRICTED. */
  const state = async () => ({
    runAny: ((await quiet(`cmd appops get ${pkg} RUN_ANY_IN_BACKGROUND`)).match(/RUN_ANY_IN_BACKGROUND: (\w+)/) || [])[1] || 'default',
    bucket: await quiet(`am get-standby-bucket ${pkg}`),
    level: await quiet(`am get-bg-restriction-level ${pkg}`), // API 33+
    pid: await shell(`pidof ${pkg}`).catch(() => ''),
    powered: /(AC|USB|Wireless|Dock) powered: true/.test(await quiet('dumpsys battery')),
    parole: (await quiet('dumpsys alarm | grep -i parole')).trim(),
  });
  const inState = (name, s) => !s.powered && (name === 'bg' ? s.runAny === 'ignore'
    : name === 'bucket' ? s.bucket === '45' : s.runAny !== 'ignore' && s.bucket !== '45');
  /** Our pending alarm in dumpsys alarm, with the lines that say when and why it is deferred. */
  const alarm = async () => (await quiet(`dumpsys alarm | grep -A 7 "Alarm{.* origWhen .* ${pkg}}"`)).split('\n').map((l) => l.trim());
  const firedAt = async (due) => {
    const line = (await quiet('logcat -d -v epoch -s Notifications:I')).split('\n').find((l) => l.includes(`through=${due} `));
    return line ? Number(line.trim().split(/\s+/)[0]) : 0;
  };

  async function trial(name, exact, n) {
    const t = { state: name, grant: exact, n };
    r.trials.push(t);
    await lift();
    await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM ${exact ? 'allow' : 'deny'}`);
    await ctx.coldStart(`-n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true`);
    // The bridge only: the app itself need not boot (API 31's WebView is too old for the bundle).
    const page = await ctx.attachPage() || await ctx.attachPage();
    expect(page, 'no WebView page');
    await sleep(6000); // past the page's own first replace-all
    if (n === 1 && name !== 'control') {
      // What the app would read about itself while it is open.
      await apply[name]();
      await shell('input keyevent KEYCODE_HOME');
      await sleep(1500);
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      await sleep(1500);
      t.whileOpen = await state();
    }
    const due = (await now()) + LEAD;
    const sent = await rawCall(page, 'notifications.schedule', { items: [{ fireAtUnix: due, title: 'Med Tracker', body: `QA ${name} ${n}`, url: '/?section=today' }] });
    expect(sent.ok, `schedule ${JSON.stringify(sent)}`);
    await shell('input keyevent KEYCODE_HOME');
    await sleep(1500);
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}`).catch(() => '');
    if (pid) await shell(`kill -9 ${pid}`);
    await sleep(1000);
    await apply[name]();
    t.due = due;
    t.set = await state();
    t.alarm = await alarm();
    expect(!t.set.pid && inState(name, t.set), `state not set: ${JSON.stringify(t.set)}`);
    expect(t.alarm.some((l) => l.includes(`origWhen ${due}000`)), `no alarm at ${due}: ${JSON.stringify(t.alarm)}`);
    while ((await now()) < due - 10) await sleep(1000);
    t.atDue = await state();
    expect(!t.atDue.pid && inState(name, t.atDue), `state lost before the due time: ${JSON.stringify(t.atDue)}`);
    const wait = n === 1 ? LONG_WAIT : WAIT;
    let at = 0;
    while (!(at = await firedAt(due)) && (await now()) < due + wait) await sleep(2000);
    if (at) t.lateS = Math.round((at - due) * 10) / 10;
    else {
      t.notFiredWithinS = wait;
      t.after = await state();
      t.alarmAfter = await alarm();
      writeFileSync(join(ctx.out, `alarm-${name}-${exact ? 'exact' : 'inexact'}-${n}.txt`), await quiet('dumpsys alarm'));
      await lift();
      const lifted = await now();
      while (!(at = await firedAt(due)) && (await now()) < lifted + 20) await sleep(2000);
      t.firedAfterLiftS = at ? Math.round((at - lifted) * 10) / 10 : null;
    }
    ctx.log('trial', JSON.stringify(t));
  }

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => {}); // API 33+
  await shell('dumpsys battery unplug');
  try {
    for (const exact of [true, false]) {
      for (const name of ['control', 'bg', 'bucket']) {
        for (let n = 1; n <= REPEATS; n++) {
          // A trial that breaks (emulator flake) does not cost the others: recorded, thrown at the end.
          await ctx.step(`${name}, ${exact ? 'exact' : 'no'} grant, ${n}`, () => trial(name, exact, n)).catch((e) => {
            r.trials[r.trials.length - 1].error = String(e?.message).split('\n')[0];
            ctx.log('trial broken', JSON.stringify(r.trials[r.trials.length - 1]));
          });
        }
      }
    }
    const broken = r.trials.filter((t) => t.error).length;
    expect(!broken, `${broken} trial(s) broken, see results.reminderRestricted`);
  } finally {
    await quiet('dumpsys battery reset');
    await lift().catch(() => {});
  }
}
