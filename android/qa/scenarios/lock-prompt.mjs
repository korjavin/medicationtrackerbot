// The app lock's PIN prompt after a return (bd med-5yht): it opens by itself once and stays; a cancel is
// final; nothing of the app is in the window before the unlock. Dispatch alone, on API 34 and 35 (~30 min).
// RETURNS from Home by the app's icon and as many by `am start`, then the other ways back, TIMES each.
// lock-prompt-events.txt: when each return resumed, got the focus and was asked, from the device's log.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CREDENTIAL_FIELD } from './local-lock.mjs';

export const retry = false;
const RETURNS = 30;
const TIMES = 3;
const PIN = '1234';
const HOLD = 4000; // the prompt must still be up after this long
const expect = (cond, what) => { if (!cond) throw new Error(what); };
// What the lock did wrong: a try that saw one of these fails, killed or not. A dead app draws nothing, so
// a kill by itself reads as "neither prompt nor lock screen", never as "no prompt" or a page on screen.
const PROMPT_ERROR = /^(no prompt|asked |the prompt closed|the page |a cancel was followed|a rotation asked)/;
export const madeAgain = (error, killed) => killed && !PROMPT_ERROR.test(error);

export default async function lockPrompt(ctx) {
  const { shell, pkg, device, sleep } = ctx;
  const main = `${pkg}/com.example.medtracker.MainActivity`;
  const r = (ctx.results.lockPrompt = { api: await shell('getprop ro.build.version.sdk'), count: {}, failed: [], killed: [] });
  const has = (sel, timeout) => device.wait(sel, { timeout }).then(() => true, () => false);
  /** Prompts Android has shown so far; a refused one is not among them. */
  const asks = async () => Number(await shell('logcat -d -s AuthController:D | grep -c showAuthenticationDialog'));
  const promptWindow = async () => /Window\{[^}]*BiometricPrompt/.test(await shell('dumpsys window windows'));
  /** The page is in the app's window, from its own view tree: UiAutomator can miss a WebView that was just put back. */
  const pageIn = async () => {
    const dump = await shell(`dumpsys activity ${main}`);
    expect(/View Hierarchy/.test(dump), `no view tree from the app: ${dump.slice(0, 200)}`);
    return /^\s*android\.webkit\.WebView\{/m.test(dump);
  };
  const inFront = async () => (await shell('dumpsys activity activities')).split('\n')
    .some((l) => /topResumedActivity=/.test(l) && l.includes(`${pkg}/`));
  /** Only `displays`: the whole dump repeats the focus saved at the last "not responding". */
  const focused = async () => {
    const lines = (await shell('dumpsys window displays')).split('\n').filter((l) => /mCurrentFocus=/.test(l));
    expect(lines.length, 'no focus in the window dump');
    return lines.some((l) => l.includes(`${pkg}/`));
  };
  const opened = async (ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (await pageIn()) return true;
    return false;
  };

  /** The prompt opens by itself within 8 s, once since `before`, is still up HOLD later, and no page shows behind it. */
  const held = async (before) => {
    expect(await has(CREDENTIAL_FIELD, 8000), (await has({ text: 'Unlock' }, 1500)) ? 'no prompt, only Unlock' : 'neither prompt nor lock screen');
    await sleep(HOLD);
    expect(await promptWindow() && await has(CREDENTIAL_FIELD, 1500), 'the prompt closed by itself');
    const n = (await asks()) - before;
    expect(n === 1, `asked ${n} times`);
    expect(!(await pageIn()), 'the page is in the window behind the prompt');
  };
  const type = async () => {
    await device.fill(CREDENTIAL_FIELD, PIN);
    await shell('input keyevent KEYCODE_ENTER');
    expect(await opened(10_000), 'the right PIN did not open the app');
  };
  const keyguardUp = async () => /^\s*(mIs|m)?showing=true/im.test(await shell('dumpsys window policy'));
  const passKeyguard = async () => {
    await shell('wm dismiss-keyguard');
    await sleep(1500);
    await shell(`input text ${PIN}`);
    await shell('input keyevent KEYCODE_ENTER');
  };
  /** Open and unlocked, whatever state the last try left. */
  const recover = async () => {
    await shell('input keyevent KEYCODE_WAKEUP');
    await sleep(1000);
    if (await keyguardUp()) await passKeyguard();
    await shell('cmd statusbar collapse');
    await shell(`am start -W -n ${main}`);
    for (let i = 0; i < 4; i++) {
      if (await has(CREDENTIAL_FIELD, 3000)) await type().catch(() => {});
      if (await inFront() && await pageIn()) return;
      await device.tap({ text: 'Unlock' }, { timeout: 3000 }).catch(() => {});
    }
    throw new Error('the app stays locked');
  };
  const cancel = async () => {
    // The first Back can close only the keyboard.
    for (let i = 0; i < 3 && await promptWindow(); i++) { await shell('input keyevent KEYCODE_BACK'); await sleep(1500); }
    expect(!(await promptWindow()) && await has({ text: 'Unlock' }, 5000), 'Back did not cancel the prompt');
  };
  const home = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await sleep(3000);
    expect(!(await inFront()), 'Home did not leave the app');
  };
  /** Starts by a tap on the app's icon: only the launcher passes the icon's bounds. */
  const iconStarts = async () => Number(await shell("logcat -d -s ActivityTaskManager:I | grep 'START u0' | grep MainActivity | grep -c bnds="));
  const back = {
    icon: async () => {
      const n = await iconStarts();
      const icon = { text: 'Med Tracker', pkg: /.*launcher.*/ }; // the pattern must match the whole name
      let shown = false; // the drawer does not open on every swipe
      for (let i = 0; i < 4 && !shown; i++) { await shell('input swipe 540 1350 540 300 250'); shown = await has(icon, 2500); }
      expect(shown, 'the app drawer did not open: no return was made');
      await device.tap(icon);
      await sleep(500);
      expect((await iconStarts()) === n + 1, 'the tap on the icon did not start the app');
    },
    command: () => shell(`am start -W -n ${main}`),
  };
  /** Times Android killed the app as not responding: this emulator's software GPU can need 6 s for one page frame. */
  const kills = async () => Number(await shell(`logcat -d -s ActivityManager:I | grep 'Killing [0-9]*:${pkg}/' | grep -cE 'after error|bg anr'`));
  /**
   * `times` tries of `fn(i)`, each from the open, unlocked app; a failed one is counted and the next goes on.
   * A try in which Android killed the app is no return: it is listed in `killed` and made again, at most 5 in all.
   * Not one with a prompt error (PROMPT_ERROR): that one fails, marked `killed`.
   */
  const tries = (name, times, fn) => ctx.step(`${name}: ${times} of ${times}`, async () => {
    let ok = 0;
    for (let i = 0; i < times; i++) {
      const before = await kills();
      const wasKilled = async () => (await kills()) > before;
      const voided = async (error, killed) => {
        if (!madeAgain(error, killed) || r.killed.length >= 5) return false;
        r.killed.push({ name, i, error, at: await shell('date +%T') });
        ctx.log('LOCK-PROMPT', name, i, 'made again, Android killed the app as not responding:', error);
        i--;
        await recover();
        return true;
      };
      try {
        expect(await inFront() && await pageIn(), 'the app was not open in front before the try');
        if (!(await fn(i))) await type(); // true: fn unlocked by itself
        if (await voided('passed', await wasKilled())) continue;
        ok++;
      } catch (e) {
        const error = String(e.message).split('\n')[0];
        const killed = await wasKilled();
        if (await voided(error, killed)) continue;
        r.failed.push({ name, i, error, killed, at: await shell('date +%T') });
        ctx.log('LOCK-PROMPT', name, i, error);
        if (r.failed.filter((f) => f.name === name).length === 1) await ctx.shot(`failed-${name.replace(/\W+/g, '-')}`);
        await recover();
      }
    }
    r.count[name] = `${ok}/${times}`;
    ctx.log('LOCK-PROMPT', name, r.count[name]);
  });
  /** Screen off, on, and past the keyguard with the PIN. */
  const screenOffOn = async () => {
    await shell('input keyevent KEYCODE_POWER');
    await sleep(2500);
    await shell('input keyevent KEYCODE_WAKEUP');
    await sleep(1000);
    expect(await keyguardUp(), 'the phone did not lock');
    await passKeyguard();
  };

  await shell('logcat -G 16M');
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  // The booting launcher's "isn't responding" dialog would keep the focus from the app for the whole run.
  if (await has({ text: /.*isn['’]t responding.*/ }, 2000)) await device.tap({ text: 'Wait' });
  let page = await ctx.launchLocal('today');
  await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
  await ctx.waitLocalReady(page);
  const lockAfter = await shell('settings get secure lock_screen_lock_after_timeout');
  let pinSet = false;
  try {
    await ctx.step('app lock on; the task started as the launcher starts it', async () => {
      const status = () => page.evaluate(() => window.LocalNotifications.__native.call('lock.status'));
      pinSet = true;
      await shell(`locksettings set-pin ${PIN}`);
      await shell('settings put secure lock_screen_lock_after_timeout 0');
      for (let i = 0; i < 20 && !(await status()).available; i++) await sleep(500);
      await page.reload({ waitUntil: 'load' });
      await ctx.waitLocalReady(page);
      await page.locator('[data-nav-to="settings"]:visible').first().click();
      await page.locator('#settings-local-lock .wg-toggle').click();
      await ctx.waitFor(CREDENTIAL_FIELD, 20_000);
      await type();
      await sleep(1500);
      expect((await status()).on, 'the app lock is not on');
      await shell(`am force-stop ${pkg}`);
      await sleep(1500);
      await shell(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${main}`);
      await recover();
    });

    for (const by of ['icon', 'command']) {
      await tries(`return by ${by}`, RETURNS, async () => {
        const n = await asks();
        await home();
        await back[by]();
        await held(n);
      });
    }

    // The pictures are for a person to look at: no page in them; the prompt itself comes out black.
    await ctx.step('at Home the page is already out of the window; pictures of the first moments of a return', async () => {
      await home();
      r.pageAtHome = await pageIn();
      const starting = shell(`am start -n ${main}`);
      for (let i = 0; i < 4; i++) writeFileSync(join(ctx.out, 'screenshots', `lock-prompt-moment-${i}.png`), await device.screenshot());
      await starting;
      expect(!r.pageAtHome, 'the page is still attached at Home');
      await recover();
    });

    await tries('cancel is final, Unlock asks', TIMES, async () => {
      const n = await asks();
      await home();
      await back.command();
      await held(n);
      await cancel();
      // The focus goes and comes back: the shade over the lock screen.
      await shell('cmd statusbar expand-notifications');
      await sleep(1500);
      await shell('cmd statusbar collapse');
      await sleep(HOLD);
      expect((await asks()) === n + 1, 'a cancel was followed by another prompt');
      expect(!(await pageIn()), 'the page shows after a cancel');
      await device.tap({ text: 'Unlock' });
      await held(n + 1);
    });

    await tries('the focus comes late: the shade over the return', TIMES, async () => {
      const n = await asks();
      await home();
      await shell('cmd statusbar expand-notifications');
      await sleep(1500);
      await back.command();
      await sleep(HOLD);
      expect(await inFront() && !(await focused()), 'the shade did not keep the focus from the app');
      expect((await asks()) === n, 'asked without the focus');
      expect(!(await pageIn()), 'the page shows while the prompt waits');
      await shell('cmd statusbar collapse');
      await held(n);
    });

    await tries('split screen: a cancel is final, Unlock works without the focus', TIMES, async () => {
      const task = (await shell('dumpsys activity activities')).match(new RegExp(`Task\\{[^\\n]*#(\\d+)[^\\n]*${pkg}`))?.[1];
      expect(task, 'no task id');
      const split = (cmd) => shell(`dumpsys activity service SystemUIService WMShell splitscreen ${cmd}`);
      const n = await asks();
      await home();
      try {
        await shell('am start -W -a android.settings.SETTINGS');
        await split(`moveToSideStage ${task} 1`);
        await held(n); // the half that was just put there has the focus
        await cancel();
        await shell('input swipe 540 900 540 800'); // the upper half, the other app, takes the focus
        await sleep(HOLD);
        r.split = { focused: await focused(), unlock: await has({ text: 'Unlock' }, 3000), page: await pageIn(), asked: (await asks()) - n };
        await ctx.shot('split');
        expect(!r.split.page, 'the page is in the window beside the other app');
        expect(r.split.asked <= 1, `asked ${r.split.asked} times`);
        expect(!r.split.focused && r.split.unlock && !r.split.page && r.split.asked === 1, `not locked beside the other app without the focus: ${JSON.stringify(r.split)}`);
        await device.tap({ text: 'Unlock' });
        await held(n + 1);
        await type();
      } finally { await split('exitSplitScreen -1'); }
      await recover();
      return true;
    });

    await tries('Home with the prompt open', TIMES * 2, async (i) => {
      let n = await asks();
      await home();
      await back.command();
      await held(n);
      n = await asks();
      await home();
      expect(!(await promptWindow()), 'the prompt stayed over the launcher');
      await back[i % 2 ? 'command' : 'icon']();
      await held(n);
    });

    await tries('screen off and on', TIMES, async () => {
      const n = await asks();
      await screenOffOn();
      await held(n);
    });

    await tries('screen off and on with the prompt open', TIMES, async () => {
      let n = await asks();
      await home();
      await back.command();
      await held(n);
      n = await asks();
      await screenOffOn();
      await held(n);
    });

    await tries('screen off and on, phone not locked', TIMES, async () => {
      const n = await asks();
      const asleep = async () => !/mWakefulness=Awake/.test(await shell('dumpsys power'));
      const timeout = await shell('settings get system screen_off_timeout');
      // Only a screen that times out leaves the phone unlocked; the power and sleep keys lock it at once.
      await shell('settings put secure lock_screen_lock_after_timeout 600000');
      await shell('svc power stayon false');
      await shell('settings put system screen_off_timeout 5000');
      try {
        for (let i = 0; i < 40 && !(await asleep()); i++) await sleep(1000);
        expect(await asleep(), 'the screen did not time out');
        await sleep(2500);
        await shell('settings put system screen_off_timeout 600000');
        await shell('input keyevent KEYCODE_WAKEUP');
        await sleep(500);
        expect(!(await keyguardUp()), 'the phone locked');
        await held(n);
      } finally {
        await shell(`settings put system screen_off_timeout ${timeout}`);
        await shell('settings put secure lock_screen_lock_after_timeout 0');
      }
    });

    await tries('rotation with the prompt open and after a cancel', TIMES, async () => {
      const n = await asks();
      // The app is portrait only: without this the display would not turn at all.
      await shell('wm set-ignore-orientation-request true');
      const turn = async (to) => { await shell(`settings put system user_rotation ${to}`); await sleep(2500); };
      // In the results: Android 14 kept the display upright all the same (run 51468433191), 15 turned it.
      const turned = async () => (await shell('dumpsys window displays')).match(/mCurrentRotation=\w+/)?.[0];
      try {
        await home();
        await back.command();
        await held(n);
        await turn(1);
        r.rotated = { prompt: await turned() };
        expect(await promptWindow(), 'the prompt closed on rotation');
        await turn(0);
        expect(await promptWindow(), 'the prompt closed on rotation back');
        await cancel();
        await turn(1);
        r.rotated.afterCancel = await turned();
        await turn(0);
        expect((await asks()) === n + 1, 'a rotation asked again');
        expect(!(await pageIn()), 'the page shows after a rotation');
      } finally {
        await shell('settings put system user_rotation 0');
        await shell('wm set-ignore-orientation-request false');
      }
      await device.tap({ text: 'Unlock' });
      await held(n + 1);
    });

    await tries('cold start', TIMES, async () => {
      const n = await asks();
      await shell(`am force-stop ${pkg}`);
      await sleep(1500);
      await shell(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${main}`);
      await held(n);
    });

    page = await ctx.attachPage();
    await tries('return by a notification tap', TIMES, async () => {
      if (!page || page.isClosed()) page = await ctx.attachPage(); // Android killed the app in the last try
      expect(page, 'no page to post the notification from');
      await page.evaluate(() => window.LocalNotifications.__native.call('notifications.test'));
      const n = await asks();
      await home();
      await shell('cmd statusbar expand-notifications');
      await sleep(1500);
      await device.tap({ text: 'Test notification' });
      await held(n);
    });

    expect(!r.failed.length, `${r.failed.length} tries failed: ${JSON.stringify(r.count)}`);
  } finally {
    writeFileSync(join(ctx.out, 'lock-prompt-events.txt'), await shell("logcat -d -b events,system,main | grep -E 'wm_on_(resume|stop)_called|input_focus|showAuthenticationDialog|onDialogDismissed|Evicting|not foreground|START u0'"));
    if (pinSet) await shell(`locksettings clear --old ${PIN}`);
    if (lockAfter && lockAfter !== 'null') await shell(`settings put secure lock_screen_lock_after_timeout ${lockAfter}`);
    else await shell('settings delete secure lock_screen_lock_after_timeout');
  }
}
