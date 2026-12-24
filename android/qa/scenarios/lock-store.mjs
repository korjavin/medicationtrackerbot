// The app lock's switch is on or off only once it is stored (bd med-frxn). The preferences directory made
// read-only stands for a full phone: every write fails. After a refusal the page's message, the switch, a return
// from Home, a new activity in the same process (each start believes the stored value) and a restart must agree.
// Then the PIN cancelled or left, a yes handled after the return, and once each way a really full disk, then room.
import { CREDENTIAL_FIELD } from './local-lock.mjs';
import { makeDisk } from '../full-disk.mjs';

export const retry = false;
const PIN = '1234';

export default async function lockStore(ctx) {
  const { shell, pkg, device, sleep } = ctx;
  const main = `${pkg}/com.example.medtracker.MainActivity`;
  const disk = makeDisk(ctx);
  const prefs = `/data/data/${pkg}/shared_prefs`;
  const r = (ctx.results.lockStore = { api: await shell('getprop ro.build.version.sdk'), tries: [] });
  const has = (sel, timeout) => device.wait(sel, { timeout }).then(() => true, () => false);
  const calm = async () => { if (await has({ text: /.*isn['’]t responding.*/ }, 500)) await device.tap({ text: 'Wait' }).catch(() => {}); };
  const type = async () => { await device.fill(CREDENTIAL_FIELD, PIN); await shell('input keyevent KEYCODE_ENTER'); };
  let page;
  const status = () => page.evaluate(() => window.LocalNotifications.__native.call('lock.status'));
  const attach = async () => {
    page = await ctx.attachPage();
    await ctx.waitLocalReady(page);
    await page.evaluate(() => document.querySelector('[data-nav-to="settings"]').click());
    await page.locator('#settings-local-lock-toggle').waitFor({ state: 'attached', timeout: 20_000 });
  };
  const shown = () => page.evaluate(() => document.querySelector('#settings-local-lock-toggle').checked);

  /** Starts the app: whether it asked; unlocked after. */
  const start = async (flags = '') => {
    await shell(`am start -W ${flags} -n ${main}`);
    await sleep(3000);
    await calm();
    const asked = await has(CREDENTIAL_FIELD, 6000);
    if (asked) { await type(); await sleep(3000); }
    return asked;
  };
  /** Ends the process and starts the app; `op`: through the shell's own app.restart (bd med-4kmt.19) where the build has it. */
  const restart = async (op = false) => {
    const pid = await shell(`pidof ${pkg}`);
    if (op && await page.evaluate(() => window.LocalNotifications.__native.call('shell.ops').then((o) => JSON.stringify(o).includes('app.restart'), () => false))) {
      r.appRestart = (r.appRestart || 0) + 1;
      await page.evaluate(() => { window.LocalNotifications.__native.call('app.restart', {}).catch(() => {}); }).catch(() => {}); // the page may be gone before this returns
      for (let i = 0; i < 40 && (await shell(`pidof ${pkg} || true`)).split(' ').includes(pid); i++) await sleep(250);
      if ((await shell(`pidof ${pkg} || true`)).split(' ').includes(pid)) throw new Error('app.restart did not end the process');
    } else await shell(`kill -9 ${pid}`);
    await sleep(1500);
    const asked = await start();
    await attach();
    if ((await shown()) !== (await status()).on) throw new Error('after a restart the switch and the lock disagree');
    return asked;
  };

  /** lock.set through the real prompt; `broken`: no write succeeds; `full`: the disk is, and stays so up to the PIN. Settings' own click, or the bridge for its exact answer. */
  const set = async (on, { broken = false, full = false, click = false } = {}) => {
    if (broken) await shell(`chmod 500 ${prefs}`);
    try {
      await page.evaluate(({ on, click }) => {
        const native = window.LocalNotifications.__native;
        window.__qaLockSet = undefined;
        if (click) document.querySelector('#settings-local-lock-toggle').click();
        else native.call('lock.set', { on }).then((v) => { window.__qaLockSet = `${v}`; }, (e) => { window.__qaLockSet = `error ${e?.message || e}`; });
      }, { on, click });
      await ctx.waitFor(CREDENTIAL_FIELD, 20_000);
      await sleep(1000);
      if (full) await disk.topUp();
      await type();
      if (click) { await page.waitForFunction(() => !document.querySelector('#settings-local-lock-toggle').disabled, null, { timeout: 20_000 }); return 'clicked'; }
      await page.waitForFunction(() => window.__qaLockSet !== undefined, null, { timeout: 20_000, polling: 50 });
      return page.evaluate(() => window.__qaLockSet);
    } finally { if (broken) r.onDisk = await shell(`grep -c 'wgLocalLock" value="true' ${prefs}/shell.xml || true`); }
  };
  /** The lock on or off for the next try. By the switch: the page doesn't see a change made through the bridge. */
  const put = async (on) => { if ((await status()).on !== on) await set(on, { click: true }); };
  const check = async (name, want, run) => {
    const row = { name, want };
    r.tries.push(row);
    try { Object.assign(row, await run()); } catch (e) { row.error = String(e.message).split('\n')[0]; } finally { await shell(`chmod 771 ${prefs}`); }
    row.ok = !row.error && Object.entries(want).every(([k, v]) => row[k] === v);
    ctx.log('STORE', JSON.stringify(row));
  };

  await shell('settings put global hide_error_dialogs 1');
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await calm();
  await shell(`locksettings set-pin ${PIN}`);
  try {
    page = await ctx.launchLocal('today');
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
    await attach();
    await ctx.step('the switch and the lock agree, before and after a restart', async () => {
      for (const on of [true, false]) {
        const before = !on;
        for (const click of [false, true]) {
          await check(`turn ${on ? 'on' : 'off'}, write fails, ${click ? 'the switch' : 'the bridge'}`, {
            answer: click ? 'clicked' : 'error not stored', on: before, askedAfterHome: before, onAfterHome: before, askedAfterRestart: before, onAfterRestart: before,
            ...(click && { shown: before, shownAfterHome: before, askedNewActivity: before, text: `The app lock couldn't be turned ${on ? 'on' : 'off'}. Your phone may be full. Free some space, then try again.` }),
          }, async () => {
            const answer = await set(on, { broken: true, click });
            const row = { answer, on: (await status()).on, ...(click && { shown: await shown() }) };
            if (click) {
              const dialog = page.locator('.mt-confirm-modal');
              row.text = await dialog.locator('.mt-confirm-modal__message').innerText({ timeout: 5000 }).then((t) => t.trim(), () => 'no message');
              await ctx.shot(`turn-${on ? 'on' : 'off'}-refused`);
              if (row.text !== 'no message') await dialog.locator('button').click();
            }
            await shell('input keyevent KEYCODE_HOME');
            await sleep(3000);
            row.askedAfterHome = await start();
            await sleep(1500);
            row.onAfterHome = (await status()).on;
            if (click) row.shownAfterHome = await shown();
            // The bridge's try restarts from the page, the switch's from a new activity: its page can't be attached.
            if (click) row.askedNewActivity = await start('--activity-clear-task');
            row.askedAfterRestart = await restart(!click);
            row.onAfterRestart = (await status()).on;
            return row;
          });
          // An unfixed build may be on the wrong side now: back to where the next try starts.
          await put(before);
        }
        await check(`turn ${on ? 'on' : 'off'}, killed right after`, { answer: 'true', askedAfterRestart: on, onAfterRestart: on }, async () => {
          const answer = await set(on);
          const row = { answer, askedAfterRestart: await restart() };
          row.onAfterRestart = (await status()).on;
          return row;
        });
        await put(on);
      }
    });
    await ctx.step('the PIN cancelled, or the app left during it: no message, nothing changed', async () => {
      for (const on of [true, false]) {
        const before = !on;
        await put(before);
        for (const how of ['cancelled', 'left']) {
          await check(`turn ${on ? 'on' : 'off'}, ${how}`, { asked: how === 'left' && before, message: false, shown: before, on: before }, async () => {
            await page.evaluate(() => document.querySelector('#settings-local-lock-toggle').click());
            await ctx.waitFor(CREDENTIAL_FIELD, 20_000);
            await sleep(1000);
            const row = {};
            if (how === 'left') {
              await shell('input keyevent KEYCODE_HOME');
              await sleep(3000);
              row.asked = await start();
            } else {
              // A prompt that closed by itself fails here: Back must reach the prompt, not the app.
              await ctx.waitFor(CREDENTIAL_FIELD, 10_000);
              // The first Back may only close the keyboard.
              for (let i = 0; i < 3 && (!i || await has(CREDENTIAL_FIELD, 2000)); i++) { await shell('input keyevent KEYCODE_BACK'); await sleep(1500); }
              row.asked = await has(CREDENTIAL_FIELD, 2000);
            }
            await page.waitForFunction(() => !document.querySelector('#settings-local-lock-toggle').disabled, null, { timeout: 20_000 });
            await sleep(1500);
            return { ...row, message: await page.locator('.mt-confirm-modal').count() > 0, shown: await shown(), on: (await status()).on };
          });
        }
      }
    });
    await ctx.step('turned on by a yes handled after the return: asked without pressing Unlock', async () => {
      await put(false);
      const fresh = async (extras) => { await shell(`am force-stop ${pkg}`); await sleep(1500); const asked = await start(extras); await attach(); return asked; };
      // Both hooks: the yes arrives 0.5 s after the stop and is handled 6 s later, long after the return got the focus.
      await fresh('--ez wgQALateAnswer true --ez wgQALateHandling true');
      await check('turn on, handled after the return', { handledAfterFocus: true, focusSeen: true, focusAgain: 0, askedByItself: true, askedAfterRestart: true }, async () => {
        await page.evaluate(() => document.querySelector('#settings-local-lock-toggle').click());
        await ctx.waitFor(CREDENTIAL_FIELD, 20_000);
        await sleep(1000);
        await type();
        await sleep(1200);
        await shell('input keyevent KEYCODE_HOME');
        await sleep(2500);
        await shell(`am start -W -n ${main}`);
        // In front with the focus, and no prompt. Without a new stop or focus after this only setLock's own call can bring one.
        const row = {};
        for (let i = 0; i < 20 && !row.focusAt; i++) {
          if ((await shell('dumpsys window displays | grep mCurrentFocus || true')).includes(main)) row.focusAt = Number(await shell('date +%s'));
          else await sleep(100);
        }
        row.askedByItself = await has(CREDENTIAL_FIELD, 12_000);
        // Android's own log of the window focus: the return's is there (so the log is readable), and no later one.
        const focused = (await shell("logcat -b events -d -v epoch | grep 'Focus entering' | tail -20 || true")).split('\n').filter((l) => l.includes(main)).map((l) => Number(l.trim().split(/\s+/)[0]));
        row.focusSeen = focused.some((t) => t < row.focusAt + 1);
        row.focusAgain = focused.filter((t) => t >= row.focusAt + 1).length;
        row.unlockButton = await has({ text: 'Unlock' }, 500);
        await ctx.shot('handled-after-return');
        // "waiting": no stop came between the return and the handling, the hook's 6 s ran out. focusAt is in whole seconds.
        row.answers = (await shell('logcat -d -v epoch -s WGLOCK:I | grep answer | tail -2')).trim().split('\n').map((l) => [Number(l.trim().split(/\s+/)[0]), l.replace(/.*answer after /, '').trim()]);
        const [arrived, handled] = row.answers;
        row.handledAfterFocus = arrived?.[1] === 'onStop' && handled?.[1] === 'waiting' && row.focusAt + 1 < handled[0];
        row.askedAfterRestart = await fresh('');
        return row;
      });
      await put(false);
    });
    await ctx.step('a really full disk, then room again', async () => {
      for (const on of [true, false]) {
        await check(`turn ${on ? 'on' : 'off'}, full disk`, { message: true, agree: true, withRoom: true }, async () => {
          const row = {};
          try {
            await disk.fill();
            await set(on, { full: true, click: true });
            row.shown = await shown();
            row.on = (await status()).on;
            row.refused = row.on !== on; // false: so small a write went through all the same; then no message, and everything must agree on the new state
            const dialog = page.locator('.mt-confirm-modal');
            row.text = await dialog.locator('.mt-confirm-modal__message').innerText({ timeout: 5000 }).then((t) => t.trim(), () => 'no message');
            row.message = row.refused ? row.text.startsWith(`The app lock couldn't be turned ${on ? 'on' : 'off'}.`) : row.text === 'no message';
            await ctx.shot(`full-disk-${on ? 'on' : 'off'}`);
            if (row.text !== 'no message') await dialog.locator('button').click();
            await disk.topUp();
            await shell('input keyevent KEYCODE_HOME');
            await sleep(3000);
            row.askedAfterHome = await start();
            await sleep(1500);
            row.shownAfterHome = await shown();
            await shell(`kill -9 $(pidof ${pkg})`);
            await sleep(1500);
            row.askedAfterRestart = await start();
            // Whether the page opens at all on a full disk is not this scenario's; if it does, its switch counts.
            row.shownAfterRestart = await attach().then(shown).catch(() => 'the page did not open');
          } finally { await disk.room(); }
          row.askedWithRoom = await restart();
          row.agree = [row.shown, row.askedAfterHome, row.shownAfterHome, row.askedAfterRestart, row.askedWithRoom, (await status()).on].every((v) => v === row.on)
            && [row.on, 'the page did not open'].includes(row.shownAfterRestart);
          if (row.refused) await set(on, { click: true });
          row.withRoom = (await status()).on === on && (await shown()) === on && (await restart()) === on;
          return row;
        });
        await put(on);
      }
    });
    const wrong = r.tries.filter((t) => !t.ok).length;
    if (wrong) throw new Error(`${wrong} of ${r.tries.length} tries wrong, see results.lockStore.tries`);
  } finally {
    await disk.room();
    await shell(`chmod 771 ${prefs}`);
    await shell(`locksettings clear --old ${PIN}`);
  }
}
