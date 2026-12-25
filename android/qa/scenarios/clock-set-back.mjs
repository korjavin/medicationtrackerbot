// The phone's clock is set back after a reminder rang (bd med-wxc5), local mode, real medications.
// Each case starts at 14:00 of a new day. A = the dose that rings before the change, B = the next open dose after it.
// 1. app open, back by 10 minutes and by 5 hours: B, added after the change, rings at its time; A, when its time
//    comes again: quiet after 10 minutes, rings after 5 hours;
// 2. app closed, the clock 5 hours ahead for a while, then right again: B, passed over meanwhile, rings at its time;
// 3. a correction by 3 seconds right after the ring: A does not ring twice.
// The clock is moved over the waits in between; each ring itself is reached by the running clock.
// results.clockSetBack has every case with the shell's own lines.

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
  const stored = async () => JSON.parse((await shell(`run-as ${pkg} cat ${DE_PREFS}`)).match(/name="rows">([^<]*)</)[1]
    .replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  /** The shell's lines since the mark, in the order they were written: the clock says nothing about it here. */
  const mark = async (name) => { await shell(`log -t QACLOCK ${name}`); return name; };
  const lines = async (name) => (await shell('logcat -d -v epoch -s Notifications:I QACLOCK:I')).split(new RegExp(`QACLOCK *: ${name}\\b`)).pop()
    .split('\n').filter((l) => /: (fire|arm|schedule) /.test(l)).map((l) => l.trim());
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
  /** The clock runs to `slot` again from 20 s before it; how often the dose then rings. */
  const comesAgain = async (slot, name) => {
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
      const from = await deviceNow();
      await setClock(from - back);
      await sleep(5000);
      const b = await nextMinute();
      await newDose(page, b);
      await until(b + 20);
      const log = await lines(`${name}-b`);
      const t = { name, a, back, b, aRang, bRang: rings(log, b), bInShade: await inShade(b), aAtOnce: rings(log, a), log };
      await ctx.shot(name);
      t.aAgain = await comesAgain(a, `${name}-again`);
      done(t, { aRang: 1, bRang: 1, bInShade: true, aAtOnce: 0, aAgain: again });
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
    await setClock((await deviceNow()) - 5 * HOUR);
    await until(b + 20);
    const log = await lines(`${name}-b`);
    const t = { name, a, b, aRang: rings(ahead, a), bAhead: rings(ahead, b), bRang: rings(log, b), bInShade: await inShade(b), aAtOnce: rings(log, a), ahead, log };
    t.aAgain = await comesAgain(a, `${name}-again`);
    done(t, { aRang: 1, bRang: 1, bInShade: true, aAtOnce: 0, aAgain: 1 });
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

  ctx.log('clockSetBack', JSON.stringify(r, null, 2));
  await ctx.step('every open dose rang at its new time, none twice within minutes', async () => expect(!failures.length, failures.join('; ')));
}
