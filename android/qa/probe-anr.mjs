// TEMPORARY (med-44c8), dropped before review: makes "<our app> isn't responding" appear on purpose.
export default async function probe(ctx) {
  const { shell, sleep, pkg, log } = ctx;
  const say = (...a) => log('PROBE', ...a);
  ctx.scenario = 'probe';
  const dialogs = async () => (await shell('dumpsys window windows')).split('\n').filter((l) => /Window #\d+ .*Application (Not Responding|Error):/.test(l)).map((l) => l.trim());
  const close = () => ctx.closeForeignDialogs().then((v) => `closed=${v}`, (e) => `threw: ${e.message}`);
  await sleep(15_000);
  await ctx.closeForeignDialogs();
  await ctx.launchLocal('today');
  await shell('settings put global hide_error_dialogs 0');
  await shell('logcat -c');
  const pid = (await shell(`pidof ${pkg}; true`)).split(/\s+/)[0];
  say('D pid', pid, await shell(`kill -STOP ${pid} 2>&1; echo rc=$?; grep State /proc/${pid}/status`));
  let shown = [];
  for (let i = 0; i < 30 && !shown.length; i++) {
    // A foreground broadcast that is never handled is Android's other "not responding", beside input.
    await shell(`(am broadcast --receiver-foreground -a qa.probe.NOOP -n '${pkg}/.Notifications$Act' >/dev/null 2>&1 &)`);
    await shell('(input tap 540 1200 >/dev/null 2>&1 &)');
    await sleep(3000);
    shown = await dialogs();
  }
  say('D dialogs', JSON.stringify(shown), 'logcat', await shell(`logcat -d -s ActivityManager:E | grep -A4 'ANR in ${pkg}' | head -5; true`));
  await ctx.shot('d-our-dialog');
  say('D', await close(), 'windows after', await dialogs());
  say('D waitFor', await ctx.waitFor({ text: 'no such text' }, 1).then(() => 'found', (e) => `threw: ${e.message.split('\n')[0]}`));
  await shell(`am force-stop ${pkg}`);
  await shell('logcat -c');
  await shell('settings put global hide_error_dialogs 1');
}
