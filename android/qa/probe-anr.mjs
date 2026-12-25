// TEMPORARY (med-44c8), dropped before review: makes "isn't responding" appear on purpose by stopping a process.
const LAUNCHER = 'com.google.android.apps.nexuslauncher';

export default async function probe(ctx) {
  const { shell, sleep, device, pkg, log } = ctx;
  const say = (...a) => log('PROBE', ...a);
  ctx.scenario = 'probe';
  const dialogs = async () => (await shell('dumpsys window windows')).split('\n').filter((l) => /Window #\d+ .*Application (Not Responding|Error):/.test(l)).map((l) => l.trim());
  const seen = async () => ({
    text: await device.wait({ text: /.*isn['’]t responding.*/ }, { timeout: 5000 }).then(() => true, () => false),
    wait: await device.wait({ text: 'Wait' }, { timeout: 2000 }).then(() => true, () => false),
  });
  const setting = async (v) => {
    if (v !== undefined) await shell(`settings put global hide_error_dialogs ${v}`);
    return shell('settings get global hide_error_dialogs');
  };
  /** Stops `proc` and taps until Android calls it not responding (a dialog, or the logcat line). */
  const hang = async (proc) => {
    await shell('logcat -c');
    const pid = (await shell(`pidof ${proc}; true`)).split(/\s+/)[0];
    say('stop', proc, 'pid', pid, await shell(`kill -STOP ${pid} 2>&1; echo rc=$?`));
    for (let i = 0; i < 30; i++) {
      await shell('(input tap 540 1200 >/dev/null 2>&1 &)');
      await sleep(2000);
      const d = await dialogs();
      const anr = await shell(`logcat -d -s ActivityManager:E | grep 'ANR in ${proc}' | head -1; true`);
      if (d.length || (anr && i > 3)) { await sleep(3000); return { s: i * 2, anr, dialogs: await dialogs(), pidAfter: await shell(`pidof ${proc}; true`) }; }
    }
    return { never: true };
  };
  const close = () => ctx.closeForeignDialogs().then((v) => `closed=${v}`, (e) => `threw: ${e.message}`);

  await sleep(15_000);
  say('A: boot-like, dialog before the tool starts. setting', await setting(0), 'windows before', await dialogs());
  await shell('input keyevent KEYCODE_HOME');
  say('A hang', JSON.stringify(await hang(LAUNCHER)));
  await ctx.shot('a-dialog');
  say('A set to 1 with the dialog up: setting', await setting(1), 'windows', await dialogs());
  say('A the tool sees', JSON.stringify(await seen()));
  say('A a11y', (await shell('dumpsys accessibility | grep -iE "A11yWindow|AccessibilityWindowInfo|title=" | head -20; true')));
  say('A', await close(), 'windows after', await dialogs());
  await sleep(5000);

  say('B: setting 1 before the hang. setting', await setting(1));
  await shell('input keyevent KEYCODE_HOME');
  await sleep(5000);
  say('B hang', JSON.stringify(await hang(LAUNCHER)));
  await shell(`am force-stop ${LAUNCHER}`);
  await sleep(5000);

  say('C: dialog opened while the tool runs. setting', await setting(0));
  await shell('input keyevent KEYCODE_HOME');
  await sleep(5000);
  say('C hang', JSON.stringify(await hang(LAUNCHER)));
  say('C the tool sees', JSON.stringify(await seen()));
  await ctx.shot('c-dialog');
  say('C waitFor', await ctx.waitFor({ text: 'no such text' }, 1).then(() => 'found', (e) => `threw: ${e.message.split('\n')[0]}`), 'windows after', await dialogs());

  await ctx.launchLocal('today');
  say('D: our own app, dialogs shown. setting', await setting(0));
  say('D hang', JSON.stringify(await hang(pkg)));
  await ctx.shot('d-our-dialog');
  say('D', await close(), 'windows after', await dialogs());
  say('D waitFor', await ctx.waitFor({ text: 'no such text' }, 1).then(() => 'found', (e) => `threw: ${e.message.split('\n')[0]}`));
  await shell(`am force-stop ${pkg}`);
  await sleep(3000);

  await ctx.launchLocal('today');
  say('E: our own app, setting 1. setting', await setting(1));
  say('E hang', JSON.stringify(await hang(pkg)));
  await shell(`am force-stop ${pkg}`);
  await shell('logcat -c');
  say('done. setting', await setting(1), 'windows', await dialogs());
}
