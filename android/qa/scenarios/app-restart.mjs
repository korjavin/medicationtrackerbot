// app.restart on the emulator (bd med-4kmt.19, docs/android.md → The restart on a full phone). Dispatch
// alone, on API 34 (WebView 113) and 35 (WebView 124). The disk is not full: only the restart itself.
// 1. In front: a new process, the cut before its first WebView line, never "in-use"; 1, 2, 3 in a row,
//    also with quiet (which sets no message, but keeps an owed one), 2 with fresh; neither the call nor a message right behind it is answered.
// 2. At 3 within a minute: ended, not started, Android's own message on the screen, also without the permission
//    to send notifications.
// 3. In the background: the process ends, nothing starts; opened by hand 0, the message owed until {noted}.
// 4. With 30 reminders stored, one due while the app restarts: measured (results.appRestart.dueInRestart), it never rings
//    twice. The app's page sends its own list at the start and drops one that is due and has not rung yet (bd med-9chj).
// 5. After a restart the process ended by hand, opened from the launcher and from Recents: 0.
// 6. Only measured (results.appRestart.permission): the op under Android's permission window. What is in front
//    then, and after the window is answered?
import { PLAIN, call, expect, makePhone } from '../local-state-lib.mjs';

export const retry = false;

export default async function appRestart(ctx) {
  const { shell, pkg, sleep, LOCAL_ORIGIN } = ctx;
  const phone = makePhone(ctx);
  const r = (ctx.results.appRestart = { api: await shell('getprop ro.build.version.sdk'), restarts: [] });
  const pid = async () => (await shell(`pidof ${pkg}; true`)).split(/\s+/)[0];
  const until = async (fn, what, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) if (await fn()) return;
    throw new Error(what);
  };
  // The app's own page starts first and says the owed message as soon as it can (bd med-4kmt.20); then the shell owes it no more.
  let said = ''; // the message, where the page said it before we left it
  let owed = false; // whether the shell still had one at the last look, or was asked for one since
  const attach = () => (said = '') || ctx.localPage(async (p) => {
    await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 60_000 });
    said ||= await p.evaluate(() => {
      // The page shows the same banner after its own reload; that one is not the shell's (see restart for a stored one).
      const reloaded = performance.getEntriesByType('navigation')[0]?.type === 'reload';
      const text = (!reloaded && document.getElementById('store-reload-banner')?.textContent) || '';
      document.getElementById('app-banners')?.remove(); // on the way out it can't say it any more
      return text;
    });
    await p.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
  });
  const state = async (page, args) => {
    const res = await call(page, 'local.state', args);
    expect(res.ok, `local.state: ${JSON.stringify(res)}`);
    return res.result;
  };
  const is = (got, restarts, note, where) => {
    const want = note && owed;
    expect(got.restarts === restarts && (got.note === want || (want && said)), `${where}: wanted ${restarts} ${want}, got ${JSON.stringify(got)}, the page said "${said}"`);
    owed = got.note;
  };
  /** The op and a ping right behind it: no answer to either, the old process gone. */
  const restart = async (page, args) => {
    const old = await pid();
    if (!args.fresh && !args.quiet) owed = true;
    const answered = await Promise.race([
      page.evaluate((a) => new Promise((resolve) => {
        sessionStorage.clear(); // no message of a page's own reload may pass for the shell's
        window.wgNative.addEventListener('message', (e) => resolve(e.data));
        window.wgNative.postMessage(JSON.stringify({ op: 'app.restart', args: a, id: 'r' }));
        window.wgNative.postMessage(JSON.stringify({ op: 'ping', id: 'p' }));
      }), args).catch(() => null),
      sleep(10_000).then(() => null),
    ]);
    expect(!answered, `answered: ${answered}`);
    await until(async () => (await pid()) !== old, `process ${old} still runs`);
    return old;
  };
  /** The new process: when its cut ran (after [since], so not the old one's line) and when it loaded the WebView, on the device's clock. */
  const cutFirst = async (now, since) => {
    let cut = [];
    let web;
    await until(async () => {
      const log = await shell(`logcat -d -v epoch --pid=${now} | grep -E "WebViewFactory|chromium|cr_"; true`);
      web = Number((log.split('\n').find((l) => /^\s*\d+\.\d+/.test(l)) || '').trim().split(/\s+/)[0]);
      cut = (await shell(`cat /data/data/${pkg}/shared_prefs/diag.xml`)).split(/\n|&#10;/)
        .map((l) => l.match(/([\dT:.-]+Z) shell (?:log|manifest) cut (.*)/)).filter((l) => l && Date.parse(l[1]) >= since);
      return web && cut.length;
    }, 'no cut line or no WebView line');
    const last = cut.at(-1);
    expect(!last[2].startsWith('in-use'), `the old process still held the lock: ${last[0]}`);
    const ahead = Math.round(web * 1000 - Date.parse(last[1]));
    expect(ahead >= 0 && ahead < 30_000, `the cut ${last[1]}, the first WebView line ${web}`);
    return { cut: last[2], aheadMs: ahead };
  };
  const inFront = async (page, args, want, note) => {
    const since = Number(await shell('date +%s%3N'));
    const old = await restart(page, args);
    await until(async () => (await pid()) && (await ctx.inForeground()), 'not started again');
    const now = await pid();
    expect(now !== old, 'the same process');
    const next = await attach();
    expect((note && owed) || !said, `a message although none is owed: ${said}`);
    const before = owed;
    is(await state(next), want, note, `after ${JSON.stringify(args)}`);
    expect((await pid()) === now, 'the process changed on the way');
    r.restarts.push({ args, want, message: said ? 'said by the page' : owed ? 'owed' : 'none', kept: Boolean((args.fresh || args.quiet) && before && owed), ...(await cutFirst(now, since)) });
    return next;
  };
  const byHand = () => shell(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${pkg}/com.example.medtracker.MainActivity`);

  const freshInstall = async () => {
    await shell(`pm clear ${pkg}`);
    await phone.grant();
    return phone.open();
  };
  let page = await freshInstall();

  await ctx.step('quiet: 1, 2, 3 in a row, no message', async () => {
    for (const n of [1, 2, 3]) page = await inFront(page, { quiet: true }, n, false);
  });
  page = await freshInstall();

  await ctx.step('in front: 1, 2, 3 in a row, 2 with fresh, the cut first, no answer', async () => {
    is(await state(page), 0, false, 'a fresh install');
    for (const n of [1, 2, 3]) page = await inFront(page, {}, n, true);
    // An owed message stays through these, unless the page has said it (`kept` in the results tells).
    page = await inFront(page, { fresh: true }, 2, true);
    page = await inFront(page, { quiet: true }, 3, true);
    page = await inFront(page, { fresh: true }, 2, true);
    is(await state(page, { noted: true }), 2, false, 'noted');
    page = await inFront(page, { fresh: true }, 2, false);
  });

  /** At 3: ended, not started again, Android's own message on the screen. */
  const endsAtThree = async (page, name) => {
    await restart(page, {});
    await sleep(700);
    const toast = await shell('dumpsys window windows | grep -iE "Window\\{.*Toast|ty=TOAST"; true');
    await ctx.device.screenshot({ path: `${ctx.out}/${name}.png` });
    r[name] = { window: toast.slice(0, 400), pid: (await pid()) || 'none' };
    await sleep(5000);
    expect(!(await ctx.inForeground()), 'started a fourth time');
    expect(/toast/i.test(toast), 'no system message on the screen');
  };
  // By hand within a minute, so the row goes on from the 2 above: 3, then the end with Android's own message.
  await ctx.step('a fourth within a minute: ended, not started, the system message is still shown', async () => {
    page = await inFront(page, { full: true }, 3, true);
    expect(said ? /may be full/.test(said) : (await state(page)).full === true, `full did not come back, the page said "${said}"`);
    await endsAtThree(page, 'toast');
    await byHand();
    page = await attach();
    is(await state(page), 0, true, 'opened by hand after the end at 3');
  });

  await ctx.step('in the background: ended, nothing started; opened by hand 0 and the message owed', async () => {
    await shell('input keyevent KEYCODE_HOME');
    await until(async () => !(await ctx.inForeground()), 'still in front');
    await sleep(1000);
    await restart(page, {});
    await sleep(5000);
    expect(!(await ctx.inForeground()), 'started from the background');
    await byHand();
    page = await attach();
    is(await state(page), 0, true, 'opened by hand');
  });

  await ctx.step('measured: 30 reminders stored, one due while the app restarts; never twice', async () => {
    const now = async () => Number(await shell('date +%s%3N'));
    r.dueInRestart = [];
    for (const before of [900, 600, 300]) { // ms ahead of the due second; adb takes some of it, the log lines tell where the end fell
      const at = Math.ceil((await now()) / 1000) + 6;
      const tag = `s:${at}`;
      const row = (fireAtUnix, t) => ({ title: 'Med Tracker', url: '/?section=meds', tag: t, slotUnix: at, medIds: ['m1', 'm2'], actions: ['take', 'snooze'], fireAtUnix, body: `QA ${t}` });
      const items = [row(at, tag), ...Array.from({ length: 29 }, (_, i) => row(at + 1200 * (i + 1), `s:${at + 1200 * (i + 1)}`))];
      const res = await call(page, 'notifications.schedule', { openTags: [tag], items });
      expect(res.ok && res.result === 30, `schedule: ${JSON.stringify(res)}`);
      await page.waitForFunction((t) => Date.now() >= t, at * 1000 - before, { polling: 10 });
      const old = await pid();
      page = await inFront(page, { fresh: true }, 2, true);
      // Android runs an alarm set again 5 s later at the earliest; the rest is for a second ring.
      while (await now() < at * 1000 + 20_000) await sleep(500);
      const lines = (await shell('logcat -d -v epoch -s Notifications:I ActivityManager:I')).split('\n')
        .filter((l) => l.includes(`through=${at} `) || l.includes(`next=${at} `) || l.includes(`Process ${pkg} (pid ${old}) has died`)).map((l) => l.trim());
      const time = (l) => Math.round(parseFloat(l) * 1000);
      const died = lines.findLastIndex((l) => l.includes('has died'));
      const [ended, armed] = died < 0 ? [] : [lines[died], lines.slice(died).find((l) => l.includes('arm '))].map((l) => l && time(l) - at * 1000);
      const whileEnded = ended === undefined || armed === undefined ? 'unknown' : ended <= 0 && armed >= 0;
      const rang = lines.filter((l) => /fire posted 1 of/.test(l)).length;
      const listed = (await phone.rows()).includes(tag);
      // ended, armed: ms from the due second to the old process's death, as Android logs it, and to the new one's alarm; before it: negative.
      r.dueInRestart.push({ before, at, ended, armed, whileEnded, rang, listed, lines: lines.slice(-4) });
      expect(rang <= 1, `${tag} rang ${rang} times: ${lines.join(' | ')}`);
      expect(rang || !listed, `${tag} did not ring although it is still in the list: ${lines.join(' | ')}`);
    }
    const none = await call(page, 'notifications.schedule', { openTags: [], items: [] });
    expect(none.ok, `cleared: ${JSON.stringify(none)}`);
  });

  /** What storing and setting the reminders adds to the end. */
  const reminders = async () => {
    r.remindersMs = [...(await shell('logcat -d -s AppRestart:I')).matchAll(/reminders ms=(\d+)/g)].map((m) => Number(m[1]));
    expect(r.remindersMs.length && Math.max(...r.remindersMs) < 1000, `reminders before the end: ${r.remindersMs} ms`);
  };
  await ctx.step('the reminders hold up the end by less than a second', reminders);

  await ctx.step('ended by hand after a restart: 0 from the launcher and from Recents', async () => {
    for (const [how, open] of [['launcher', byHand], ['Recents', async () => {
      await shell('input keyevent KEYCODE_APP_SWITCH');
      await sleep(2500);
      const [w, h] = (await shell('wm size')).match(/(\d+)x(\d+)\s*$/).slice(1).map(Number);
      await shell(`input tap ${w / 2} ${h / 2}`);
    }]]) {
      page = await inFront(page, { fresh: true }, 2, true);
      await shell('input keyevent KEYCODE_HOME');
      await sleep(12_000); // past the stamp's 10 s
      await shell(`kill -9 ${await pid()}; true`);
      await sleep(2000);
      await open();
      await until(() => ctx.inForeground(), `${how}: not opened`);
      page = await attach();
      is(await state(page), 0, true, how);
    }
  });
  await ctx.step('the same without the notification permission', async () => {
    await shell(`pm revoke ${pkg} android.permission.POST_NOTIFICATIONS`); // ends the app
    page = await phone.open();
    is(await state(page, { noted: true }), 0, false, 'opened without the permission');
    for (const n of [1, 2, 3]) page = await inFront(page, {}, n, true);
    await endsAtThree(page, 'toast-denied');
  });

  await ctx.step('measured: under a permission window', async () => {
    const p = (r.permission = {});
    const top = async () => (await shell('dumpsys activity activities')).split('\n').filter((l) => /ResumedActivity/.test(l)).map((l) => l.trim().slice(0, 160));
    await shell(`pm revoke ${pkg} android.permission.POST_NOTIFICATIONS`); // ends the app
    await shell(`pm clear-permission-flags ${pkg} android.permission.POST_NOTIFICATIONS user-set user-fixed`);
    page = await phone.open();
    call(page, 'notifications.requestPermission').catch(() => {});
    await sleep(4000);
    p.window = await top();
    p.askedOnTop = p.window.some((l) => /permission/i.test(l));
    const old = await restart(page, {});
    await sleep(4000);
    p.after = { top: await top(), pid: (await pid()) || 'none', old };
    await ctx.shot('permission-after-restart');
    await shell('input keyevent KEYCODE_BACK');
    await sleep(4000);
    p.answered = { top: await top(), pid: (await pid()) || 'none', inFront: await ctx.inForeground() };
    await ctx.shot('permission-answered');
  });
  r.ok = true;
  ctx.log('APP RESTART', JSON.stringify(r));
}
