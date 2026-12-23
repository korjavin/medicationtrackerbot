// local.state on the emulator (bd med-4kmt.5, docs/android.md → Local mode: the bundled app):
// 1. A fresh install answers none; bad values are refused and the old value stays.
// 2. The value survives am force-stop sent as soon as the set answered: TRIES tries, each read from
//    the prefs file on disk and again through the op after a new start.
// 3. A reminder and lost, then am force-stop: Android drops the alarm (asserted) and the rows stay.
//    a. Not opened: does it ring? Measured only (results.localState.notOpened).
//    b. A real loss: a saved reading (the page says has-data), the database directory deleted, opened:
//       the page says lost and holds, the shell arms the alarm again and it rings, the stored rows
//       unchanged; a restore brings the reading back. Needs the start check of med-4kmt.2
//       (/js/local-state.js); a bundle without it sends its own list at every start, so 3b is
//       reported as not run.
// 4. local.reset after lost: none, no alarm, no rows, and a later get brings nothing back.
// The bridge calls run on a plain document of the local origin (/qa/scenes.json), so no app code
// answers for the shell. Not in `all`: it starts with pm clear and takes ~15 min.

const TRIES = 30;
const PLAIN = '/qa/scenes.json';
const STATE_FILE = 'shared_prefs/wg_local_state.xml';

/** A raw bridge round trip; `at` is the page's clock when the answer arrived. */
const call = (page, op, args) => page.evaluate(([o, a]) => new Promise((resolve) => {
  const b = window.wgNative;
  if (!b) return resolve({ ok: false, error: 'no bridge' });
  const id = `qa-${Math.random()}`;
  const on = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id !== id) return;
    b.removeEventListener('message', on);
    resolve({ at: Date.now(), ...(m.error != null ? { ok: false, error: m.error } : { ok: true, result: m.result }) });
  };
  b.addEventListener('message', on);
  b.postMessage(JSON.stringify({ op: o, args: a, id }));
  setTimeout(() => resolve({ ok: false, error: 'timeout' }), 10_000);
}), [op, args]);

const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function localState(ctx) {
  const { shell, pkg, sleep, LOCAL_ORIGIN } = ctx;
  const r = (ctx.results.localState = {});
  const start = () => shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true`);
  const stop = () => shell(`am force-stop ${pkg}`);
  /** The app started on the local home; with `plain`, moved on to the document without app code. */
  const open = async (plain = true) => {
    await sleep(2000); // the dead process's devtools socket must go before attaching
    await start();
    return ctx.localPage(async (p) => {
      await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 60_000 });
      if (plain) await p.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
    }, async () => { await stop(); await sleep(2000); await start(); });
  };
  const state = async (page, args) => {
    const res = await call(page, 'local.state', args);
    expect(res.ok, `local.state ${JSON.stringify(args)}: ${JSON.stringify(res)}`);
    return res.result.state;
  };
  const onDisk = async () => (/name="state">([^<]*)</.exec(await shell(`run-as ${pkg} cat ${STATE_FILE} 2>/dev/null; true`)) || [])[1];
  const deviceNow = async () => Number(await shell('date +%s'));
  /** Our pending alarms' trigger times, s. */
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"; true`))
    .split('\n').filter(Boolean).map((l) => Math.round(Number((l.match(/origWhen (\d+)/) || [])[1]) / 1000));
  /** The stored reminder rows, verbatim (device-protected prefs; adb root, run.sh). */
  const rows = async () => (/name="rows">([^<]*)</.exec(await shell(`cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml; true`)) || [])[1] || '';
  const posted = async (text) => (await shell('dumpsys notification --noredact')).includes(text);
  /** One reminder `inSec` from now, scheduled through the shell from the plain document. */
  const remind = async (page, body, inSec) => {
    const at = (await deviceNow()) + inSec;
    const res = await call(page, 'notifications.schedule', { items: [{ fireAtUnix: at, title: 'Med Tracker', body, url: '/?section=today' }] });
    expect(res.ok && res.result === 1, `schedule: ${JSON.stringify(res)}`);
    expect((await alarms()).includes(at), `no alarm at ${at}: ${JSON.stringify(await alarms())}`);
    return at;
  };
  /** Force-stop, then the premise: the alarm is gone and the rows are not. */
  const stopAndLoseAlarm = async (stored) => {
    await stop();
    await sleep(1000);
    const left = await alarms();
    expect(left.length === 0, `am force-stop kept an alarm (the test would prove nothing): ${JSON.stringify(left)}`);
    expect((await rows()) === stored, 'am force-stop changed the stored rows');
  };

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  r.api = await shell('getprop ro.build.version.sdk');

  let page = await ctx.step('fresh install: listed in shell.ops, none; a bad value is refused', async () => {
    const p = await open();
    r.pageAsks = await p.evaluate(async () => (await (await fetch('/js/local-state.js')).text()).includes('local.state'));
    const ops = await call(p, 'shell.ops');
    expect(ops.ok && ops.result.includes('local.state'), `shell.ops: ${JSON.stringify(ops)}`);
    expect((await state(p)) === 'none' && (await state(p, {})) === 'none', 'a fresh install is not none');
    expect((await state(p, { set: 'has-data' })) === 'has-data', 'set has-data');
    for (const set of ['', null, 1, 'LOST', 'gone', ['lost']]) {
      const bad = await call(p, 'local.state', { set });
      expect(!bad.ok && bad.error === 'invalid state', `set ${JSON.stringify(set)}: ${JSON.stringify(bad)}`);
    }
    expect((await state(p)) === 'has-data' && (await onDisk()) === 'has-data', 'a refused value changed the state');
    return p;
  });

  await ctx.step(`the value survives am force-stop right after the answer (${TRIES} tries)`, async () => {
    r.survived = 0;
    r.gapMs = []; // the answer → the force-stop done, upper bound, one clock (the device's)
    for (let i = 0; i < TRIES; i++) {
      const want = ['lost', 'none', 'has-data'][i % 3];
      const res = await call(page, 'local.state', { set: want });
      const dead = Number(await shell(`am force-stop ${pkg}; date +%s%3N`));
      expect(res.ok && res.result.state === want, `try ${i}: ${JSON.stringify(res)}`);
      r.gapMs.push(dead - res.at);
      expect(!(await shell(`pidof ${pkg}; true`)), `try ${i}: still running`);
      const disk = await onDisk();
      expect(disk === want, `try ${i}: ${want} answered, ${disk} on disk`);
      page = await open();
      const got = await state(page);
      // med-4kmt.2's start check turns has-data over this empty store into lost, rightly.
      expect(got === want || (r.pageAsks && want === 'has-data' && got === 'lost'), `try ${i}: ${want} answered, ${got} after the start`);
      r.survived++;
    }
  });

  await ctx.step('measured: am force-stop with a reminder set, the app not opened', async () => {
    const at = await remind(page, 'QA not opened', 60);
    await state(page, { set: 'lost' });
    await stopAndLoseAlarm(await rows());
    while ((await deviceNow()) < at + 45) await sleep(5000);
    r.notOpened = (await posted('QA not opened')) ? 'rings' : 'does not ring';
  });

  if (r.pageAsks) {
    let vault;
    let count;
    const appReady = async (p) => {
      await p.waitForFunction(() => window.MedTrackerCloudReady, null, { timeout: 60_000 });
      await p.evaluate(() => window.MedTrackerCloudReady);
    };
    await ctx.step('a saved reading: the page itself says has-data', async () => {
      page = await open(); // the row above is past due by now: posted here, late, as after a reboot
      await state(page, { set: 'none' });
      await stop();
      page = await open(false);
      await appReady(page);
      await page.evaluate(() => window.apiCall('/api/bp', 'POST', {
        measured_at: new Date(Date.now() - 86_400_000).toISOString(),
        systolic: 121, diastolic: 81, pulse: 61, site: 'right_arm', position: 'seated', notes: 'QA local-state',
      }));
      for (let i = 0; i < 20 && (await onDisk()) !== 'has-data'; i++) await sleep(500);
      expect((await onDisk()) === 'has-data', `after a saved reading: ${await onDisk()}`);
      ({ vault, count } = await page.evaluate(async () => ({
        vault: await window.CloudVault.exportAll({ includeSecrets: false }), count: await window.CloudVault.userContentCount(),
      })));
      expect(count > 0, 'the reading is not in the store');
    });
    await ctx.step('database deleted while stopped, opened: lost, the alarm is back, it rings, the rows are unchanged', async () => {
      await page.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
      const at = await remind(page, 'QA opened to lost', 150);
      const stored = await rows();
      await stopAndLoseAlarm(stored);
      const idb = `/data/data/${pkg}/app_webview/Default/IndexedDB`;
      const dirs = `${idb}/https_appassets.androidplatform.net_0.indexeddb.*`;
      expect((await shell(`ls -d ${dirs}`)).includes('.leveldb'), 'no database directory to delete');
      await shell(`rm -rf ${dirs}`);
      expect((await onDisk()) === 'has-data', 'the state changed before the start');
      const from = await deviceNow();
      page = await open(false); // the page finds the loss and holds. No op call from here: a get would arm by itself
      await sleep(5000);
      expect((await onDisk()) === 'lost', `after the start: ${await onDisk()}`);
      const armed = await alarms();
      expect(armed.length === 1 && armed[0] === at, `not armed for ${at} after the start: ${JSON.stringify(armed)}`);
      r.armLines = (await shell(`logcat -d -T ${from}.000 -s Notifications:I; true`)).split('\n').filter((l) => / arm /.test(l));
      await ctx.shot('opened-to-lost');
      await shell('input keyevent KEYCODE_HOME');
      while (!(await posted('QA opened to lost'))) {
        expect((await deviceNow()) < at + 60, 'the reminder did not ring');
        await sleep(2000);
      }
      r.rangAfterDueSec = (await deviceNow()) - at;
      expect(r.rangAfterDueSec >= -5, `rang early: ${r.rangAfterDueSec}`);
      expect((await rows()) === stored, `the stored rows changed: ${await rows()}`);
      r.opened = 'rings';
    });
    // ponytail: the page's restore function, not its button and the file picker; tap those once med-4kmt.2 has its screen.
    await ctx.step('restore from the exported vault: the records are back, has-data', async () => {
      await stop();
      page = await open(false);
      await sleep(3000);
      expect((await onDisk()) === 'lost', 'lost did not hold over a second start');
      // It reloads when done, which ends this evaluate; what counts is checked after the next start.
      const failed = await page.evaluate(async (json) => (await import('/js/local-policy.js')).restoreLost(json).then(() => null, (e) => String(e)), vault).catch(() => null);
      expect(!failed, `restore: ${failed}`);
      for (let i = 0; i < 20 && (await onDisk()) !== 'has-data'; i++) await sleep(500);
      await stop();
      page = await open(false);
      await appReady(page);
      const back = await page.evaluate(() => window.CloudVault.userContentCount());
      expect(back === count && (await onDisk()) === 'has-data', `${back} of ${count} records, ${await onDisk()}`);
      r.restored = back;
    });
  } else {
    r.opened = 'NOT RUN: this bundle has no start check (med-4kmt.2)';
  }

  await ctx.step('local.reset after lost: none, the reminder dropped, nothing brings it back', async () => {
    await stop();
    page = await open();
    const at = await remind(page, 'QA reset', 600);
    await state(page, { set: 'lost' });
    expect((await alarms()).includes(at), 'lost dropped the alarm');
    // Both sent before either answers: the bridge runs them in order on one thread.
    const [get, reset, after] = await Promise.all([call(page, 'local.state'), call(page, 'local.reset'), call(page, 'local.state')]);
    expect(get.ok && get.result.state === 'lost', `get: ${JSON.stringify(get)}`);
    expect(reset.ok && reset.result === true, `local.reset: ${JSON.stringify(reset)}`);
    expect(after.ok && after.result.state === 'none', `after local.reset: ${JSON.stringify(after)}`);
    expect((await onDisk()) === 'none', 'none is not on disk');
    await state(page, { set: 'lost' }); // arms from the stored rows: there are none
    expect((await alarms()).length === 0 && (await rows()) === '', `back after local.reset: ${JSON.stringify(await alarms())} ${await rows()}`);
    await state(page, { set: 'none' });
    r.ok = true;
  });
}
