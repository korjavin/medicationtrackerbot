// Battery use "Restricted" stops reminders, and the shell says so (bd med-nt9p.78,
// testscenarios/android/reminder-battery-restricted.yaml):
// 1. notifications.restriction answers false at the default and true once restricted, read live;
// 2. restricted and the app closed, a due reminder is held; lifting the restriction posts it;
// 3. notifications.openRestriction opens a Settings screen for this app and Back returns to the app;
// 4. the same status on the account host's page (the run's invite is opened, never claimed).
// The restriction is the app op the battery page's "Restricted" sets. The full measurement (bucket
// RESTRICTED, both alarm grants, API levels) ran once from this file's first versions; see the bead.
// AOSP only: an emulator says nothing about phone makers' own battery managers.
// results.reminderRestricted has the checks.

export const retry = false; // opens the run's invite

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
  const r = (ctx.results.reminderRestricted = { api: await shell('getprop ro.build.version.sdk') });
  const restrict = (on) => shell(`cmd appops set ${pkg} RUN_ANY_IN_BACKGROUND ${on ? 'ignore' : 'allow'}`);
  const status = async (page, restricted, where) => {
    const got = await rawCall(page, 'notifications.restriction');
    (r.status ||= {})[where] = got;
    expect(got.ok && got.result.restricted === restricted && got.result.canOpenSettings === true, `${where}: ${JSON.stringify(got)}`);
  };
  const now = async () => Number(await shell('date +%s'));
  const fired = async (due) => (await shell('logcat -d -s Notifications:I')).includes(`through=${due} `);

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await restrict(false);
  try {
    let page = await ctx.step('the status follows the battery setting, without a restart', async () => {
      const p = await ctx.launchLocal();
      await status(p, false, 'local, unrestricted');
      await restrict(true);
      await status(p, true, 'local, restricted');
      return p;
    });

    await ctx.step('restricted and closed: the reminder is held, and posts once lifted', async () => {
      await sleep(5000); // past the page's own replace-all
      const due = (await now()) + 30;
      const sent = await rawCall(page, 'notifications.schedule', { items: [{ fireAtUnix: due, title: 'Med Tracker', body: 'QA restricted', url: '/?section=today' }] });
      expect(sent.ok && sent.result === 1, `schedule ${JSON.stringify(sent)}`);
      await shell('input keyevent KEYCODE_HOME');
      await sleep(1500);
      await shell(`am kill ${pkg}`);
      const pid = await shell(`pidof ${pkg}`).catch(() => '');
      if (pid) await shell(`kill -9 ${pid}`);
      while ((await now()) < due + 45) await sleep(3000);
      r.firedWhileRestricted = await fired(due);
      expect(!r.firedWhileRestricted, 'the reminder posted while restricted: the hint\'s premise no longer holds');
      await restrict(false);
      for (const end = Date.now() + 20_000; !(await fired(due)); await sleep(1000)) expect(Date.now() < end, 'the held reminder did not post after the lift');
      r.firedAfterLift = true;
    });

    await ctx.step('openRestriction opens this app\'s battery screen; Back returns', async () => {
      await restrict(true);
      page = await ctx.launchLocal();
      r.opened = await rawCall(page, 'notifications.openRestriction');
      expect(r.opened.ok && r.opened.result === true, `openRestriction ${JSON.stringify(r.opened)}`);
      await ctx.waitFor({ pkg: 'com.android.settings', text: 'Med Tracker' }, 30_000);
      r.screen = (await shell('dumpsys activity activities')).split('\n').find((l) => /ResumedActivity/.test(l))?.trim();
      await ctx.stableShot('system-screen');
      await shell('input keyevent KEYCODE_BACK');
      for (const end = Date.now() + 15_000; !(await ctx.inForeground()); await sleep(500)) expect(Date.now() < end, 'Back did not return to the app');
      await restrict(false);
      await status(page, false, 'local, back and lifted');
    });

    await ctx.step('the same status on an account page', async () => {
      page = await ctx.openClaim();
      await status(page, false, 'account, unrestricted');
      await restrict(true);
      await status(page, true, 'account, restricted');
    });
  } finally {
    await restrict(false).catch(() => {});
    ctx.log('reminderRestricted', JSON.stringify(r, null, 2));
  }
}
