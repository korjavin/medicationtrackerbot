// local.state on the emulator (bd med-4kmt.5, docs/android.md → Local mode: the bundled app):
// 1. A fresh install answers none; bad values are refused and the old value stays.
// 2. The value survives am force-stop sent as soon as the set answered: TRIES tries, each read from
//    the prefs file on disk and again through the op after a new start.
// 3. A reminder and lost, then am force-stop: Android drops the alarm (asserted) and the rows stay.
//    Not opened: does it ring? Measured only (results.localState.notOpened). Opened: local-lost.
// 4. local.reset after lost: none, no alarm, no rows, and a later get brings nothing back.
// The bridge calls run on a plain document of the local origin (/qa/scenes.json), so no app code
// answers for the shell. Not in `all`: it starts with pm clear and takes ~10 min.
import { call, expect, makePhone } from '../local-state-lib.mjs';

const TRIES = 30;

export default async function localState(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.localState = {});
  const { open, stop, state, onDisk, now, alarms, rows, posted, remind, stopAndLoseAlarm, grant } = makePhone(ctx);

  await shell(`pm clear ${pkg}`);
  await grant();
  r.api = await shell('getprop ro.build.version.sdk');

  let page = await ctx.step('fresh install: listed in shell.ops, none; a bad value is refused', async () => {
    const p = await open();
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
      // The page's start check turns has-data over this empty store into lost, rightly (med-4kmt.2).
      expect(got === want || (want === 'has-data' && got === 'lost'), `try ${i}: ${want} answered, ${got} after the start`);
      r.survived++;
    }
  });

  await ctx.step('measured: am force-stop with a reminder set, the app not opened', async () => {
    const at = await remind(page, 'QA not opened', 60);
    await state(page, { set: 'lost' });
    await stopAndLoseAlarm(await rows());
    while ((await now()) < at + 45) await sleep(5000);
    r.notOpened = (await posted('QA not opened')) ? 'rings' : 'does not ring';
  });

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
