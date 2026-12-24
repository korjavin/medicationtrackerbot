// Leaving the app with one of the app lock's prompts open (bd med-ntfw). Android may stop the app before
// that prompt's answer; wgQALateAnswer forces it, wgQALateHandling a busy app that handles it late. Then the
// 10 s of a late yes (the clock moved, the process ended), the activity recreated under the prompt, and
// wgQAPinScreen: a phone whose PIN is a screen of its own.
// Every try is recorded before the scenario fails, so an unfixed build shows all its forms in one run.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CREDENTIAL_FIELD } from './local-lock.mjs';

export const retry = false;
const PIN = '1234';
const TIMES = 3;
const AWAY = 13_000; // longer than LocalLock.AWAY_MS

export default async function lockRace(ctx) {
  const { shell, pkg, device, sleep } = ctx;
  const main = `${pkg}/com.example.medtracker.MainActivity`;
  const api = Number(await shell('getprop ro.build.version.sdk'));
  const web = api > 31; // API 31's stock WebView can't run the app: no Settings there
  const r = (ctx.results.lockRace = { api, tries: [] });
  const QA = { text: 'QA confirm' };
  let prompt = CREDENTIAL_FIELD;
  let page;
  const has = (sel, timeout) => device.wait(sel, { timeout }).then(() => true, () => false);
  /** The launcher's "isn't responding" dialog takes the focus, and the app's prompt waits for that. */
  const calm = async () => { if (await has({ text: /.*isn['’]t responding.*/ }, 300)) { r.dialogs = (r.dialogs || 0) + 1; await device.tap({ text: 'Wait' }).catch(() => {}); } };
  const pageIn = async () => /^\s*android\.webkit\.WebView\{/m.test(await shell(`dumpsys activity ${main}`));
  const answers = async () => (await shell('logcat -d -s WGLOCK:I | grep "answer after onStop" || true')).split('\n').filter(Boolean).length;
  const yes = async () => {
    if (prompt === QA) return device.tap(QA);
    await device.fill(CREDENTIAL_FIELD, PIN);
    await shell('input keyevent KEYCODE_ENTER');
  };
  const start = () => shell(`am start -W -n ${main}`);
  /** Opens a locked app; how many confirmations that took. */
  const open = async () => {
    let n = 0;
    for (let i = 0; i < 6; i++) {
      await calm();
      if (await has(prompt, 4000)) { await yes(); n++; await sleep(prompt === QA ? 2000 : 8000); }
      if (await pageIn()) return n;
      if (!(await has(prompt, 500))) await device.tap({ text: 'Unlock' }, { timeout: 2000 }).catch(() => {});
    }
    throw new Error('the app stays locked');
  };
  const launch = async (extra) => {
    await shell(`am force-stop ${pkg}`);
    await sleep(1500);
    await shell(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${main}${extra}`);
  };
  const attach = async () => { if (web) { page = await ctx.attachPage(); await ctx.waitLocalReady(page); } };
  const status = () => page.evaluate(() => window.LocalNotifications.__native.call('lock.status'));
  const toggle = async () => {
    await page.evaluate(() => document.querySelector('[data-nav-to="settings"]').click());
    await page.locator('#settings-local-lock-toggle').waitFor({ state: 'attached', timeout: 20_000 });
    await page.evaluate(() => document.querySelector('#settings-local-lock-toggle').click());
    if (!(await has(prompt, 20_000))) throw new Error('no prompt for the switch');
    await sleep(1500);
  };
  const setting = async () => {
    await sleep(1500);
    return { on: (await status()).on, shown: await page.evaluate(() => { const t = document.querySelector('#settings-local-lock-toggle'); return t.disabled ? 'waiting' : t.checked; }) };
  };
  const look = async () => await pageIn() ? 'RECORDS OPEN, not asked' : await has(prompt, 4000) ? 'asked' : await has({ text: 'Unlock' }, 1000) ? 'only Unlock' : 'nothing known';
  /** Which window and process shows the prompt, and what the phone could check besides the PIN. */
  const whoAsks = async () => {
    const windows = await shell('dumpsys window windows');
    const focus = (await shell('dumpsys window displays')).match(/mCurrentFocus=(.*)/)?.[1] || (windows.match(/mCurrentFocus=(.*)/) || [])[1];
    const id = focus?.match(/Window\{(\w+)/)?.[1];
    const pid = id && windows.split(/\n(?=\s*Window #)/).find((w) => w.includes(`Window{${id} `))?.match(/mSession=Session\{\w+ (\d+):/)?.[1];
    return {
      field: await device.info(CREDENTIAL_FIELD),
      focus,
      process: pid && (await shell(`ps -o PID,USER,NAME -p ${pid}`)).trim().split('\n').pop(),
      resumedActivity: (await shell('dumpsys activity activities')).match(/ResumedActivity[:=] ?(.*)/)?.[1],
      app: (await shell(`dumpsys activity ${main}`)).match(/mResumed=\w+ mStopped=\w+/)?.[0],
      features: (await shell('pm list features')).split('\n').filter((f) => /fingerprint|face|iris|biometric/.test(f)),
      sensors: (await shell('dumpsys biometric')).split('\n').filter((l) => /ID\(|Sensor/i.test(l)).slice(0, 8).map((l) => l.trim()),
    };
  };
  const record = async (form, i, want, run) => {
    const row = { form, i, want };
    r.tries.push(row);
    try { await run(row); } catch (e) { row.error = String(e.message).split('\n')[0]; }
    row.ok = !row.error && Object.entries(want).every(([k, v]) => row[k] === v);
    ctx.log('RACE', JSON.stringify(row));
  };

  await shell('logcat -G 16M');
  await shell('settings put global hide_error_dialogs 1');
  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await sleep(2000);
  await calm();
  await shell(`locksettings set-pin ${PIN}`);
  try {
    await ctx.step('app lock on', async () => {
      if (!web) {
        await launch(' --ez wgLocalMode true');
        await sleep(5000);
        await shell(`am force-stop ${pkg}`);
        await shell(`run-as ${pkg} sed -i 's#</map>#<boolean name="wgLocalLock" value="true" /></map>#' shared_prefs/shell.xml`);
        return;
      }
      page = await ctx.launchLocal('today');
      await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
      await ctx.waitLocalReady(page);
      for (let i = 0; i < 20 && !(await status()).available; i++) await sleep(500);
      await page.reload({ waitUntil: 'load' });
      await ctx.waitLocalReady(page);
      await toggle();
      await yes();
      await sleep(2500);
      if (!(await status()).on) throw new Error('the app lock is not on');
    });

    await ctx.step('the answer after the stop', async () => {
      await launch(' --ez wgQALateAnswer true');
      await sleep(3000);
      await calm();
      if (await has(CREDENTIAL_FIELD, 10_000)) {
        r.prompt = await whoAsks();
        ctx.log('PROMPT', JSON.stringify(r.prompt, null, 1));
      }
      await open();
      await attach();
      /** Home over the open prompt, back after AWAY. */
      const leave = async (row, answer) => {
        const n = await answers();
        if (answer === 'yes') { await yes(); await sleep(1200); }
        await shell('input keyevent KEYCODE_HOME');
        await sleep(AWAY);
        row.late = (await answers()) - n === 1;
        await start();
        await sleep(2500);
        await calm();
        await sleep(500);
        row.got = await look();
        if (row.i === 0) await ctx.shot(row.form.replace(/\W+/g, '-'));
        await open();
        if (web) Object.assign(row, await setting());
      };
      for (let i = 0; i < TIMES; i++) for (const answer of ['cancel', 'yes']) {
        const want = { late: true, got: 'asked', ...(web && { on: true, shown: true }) };
        await record(`unlock, ${answer}`, i, want, async (row) => {
          await shell('input keyevent KEYCODE_HOME');
          await sleep(AWAY);
          await start();
          await calm();
          if (!(await has(prompt, 8000))) throw new Error('no prompt to leave');
          await sleep(1500);
          await leave(row, answer);
        });
        if (!web) continue;
        await record(`off, ${answer}`, i, want, async (row) => { await toggle(); await leave(row, answer); });
        await record(`on, ${answer}`, i, answer === 'yes' ? want : { late: true, got: 'RECORDS OPEN, not asked', on: false, shown: false }, async (row) => {
          if ((await status()).on) { await toggle(); await yes(); await sleep(8000); }
          if ((await status()).on) throw new Error('the lock did not switch off');
          await toggle();
          await leave(row, answer);
        });
        if (!(await status()).on) { await toggle(); await yes(); await sleep(8000); }
      }
    });

    // The 10 s of a late yes to unlocking (LocalLock.AWAY_MS), on a clock of their own.
    const OPEN = 'RECORDS OPEN, not asked';
    const limit = async (cases) => {
      for (const [form, wait, got, meanwhile] of cases) await record(`unlock, yes: ${form}`, 0, { got }, async (row) => {
        await shell('input keyevent KEYCODE_HOME');
        await sleep(AWAY);
        await start();
        await calm();
        if (!(await has(prompt, 8000))) throw new Error('no prompt to leave');
        await sleep(1500);
        const n = await answers();
        await yes();
        await sleep(1200);
        await shell('input keyevent KEYCODE_HOME');
        for (let i = 0; i < 40 && await answers() === n; i++) await sleep(100);
        if (await answers() === n) throw new Error('the answer did not come after the stop');
        const at = Date.now();
        await meanwhile();
        await sleep(Math.max(0, wait - (Date.now() - at)));
        await shell(`am start -n ${main}`);
        row.backAfterMs = Date.now() - at;
        await sleep(5000);
        await calm();
        row.got = await look();
        await open();
      });
    };
    await ctx.step('the time limit of a late yes', async () => {
      await shell('settings put global auto_time 0');
      await limit([
        ['back in 8 s, clock an hour on', 7000, OPEN, () => shell('date @$(($(date +%s)+3600))')],
        ['back after 12 s, clock an hour back', 12_000, 'asked', () => shell('date @$(($(date +%s)-3600))')],
        ['back in 3 s, process ended', 2000, 'asked', () => shell(`kill -9 $(pidof ${pkg})`)],
      ]);
    });

    await ctx.step('the yes came in time, a busy app handled it late', async () => {
      await launch(' --ez wgQALateHandling true');
      await open();
      // About 3 s from the PIN to the handling, 8.5 s more to the return: over 10 s from the PIN, under 10 s from the handling.
      await limit([['handled late, back over 10 s after the PIN', 8500, 'asked', () => {}]]);
    });

    if (web) await ctx.step('the activity recreated with the switch-on prompt open', async () => {
      await launch('');
      await open();
      await attach();
      await toggle(); await yes(); await sleep(3000); // off
      const scale = (await shell('settings get system font_scale')).trim();
      try {
        await record('recreated: on, yes', 0, { before: false, promptKept: true, stored: false, agree: true }, async (row) => {
          row.before = (await status()).on;
          await toggle();
          await shell('settings put system font_scale 1.15'); // not in configChanges
          await sleep(4000);
          row.promptKept = await has(prompt, 2000);
          if (row.promptKept) await yes();
          await sleep(3000);
          await open();
          await ctx.shot('recreated-switch'); // same process, new WebView: the tool can't attach to it, so no page from here
          row.stored = (await shell(`grep -c 'wgLocalLock" value="true' /data/data/${pkg}/shared_prefs/shell.xml || true`)).trim() === '1';
          await shell('input keyevent KEYCODE_HOME');
          await sleep(AWAY);
          await start();
          await sleep(2500);
          await calm();
          row.got = await look();
          row.agree = (row.got === 'asked') === row.stored;
        });
      } finally { await shell(`settings put system font_scale ${Number(scale) || 1}`); }
      await launch(''); // a new process for the next step's page
      await sleep(3000);
      await open();
    });

    await ctx.step('a PIN screen of its own', async () => {
      if (web) { // off, to turn it on below; a new page since the last step
        await attach();
        if ((await status()).on) { await toggle(); await yes(); await sleep(8000); }
      }
      prompt = QA;
      await launch(' --ez wgQAPinScreen true');
      if (web) {
        await sleep(3000);
        await attach();
        await record('own screen: on, yes', 0, { asks: 1, on: true, shown: true }, async (row) => {
          await toggle(); await yes(); await sleep(2500);
          row.asks = await open();
          Object.assign(row, await setting());
        });
        await record('own screen: off, yes', 0, { asks: 1, on: true, shown: true }, async (row) => {
          await toggle(); await yes(); await sleep(2500);
          row.asks = await open();
          Object.assign(row, await setting());
        });
      } else await open();
      for (let i = 0; i < TIMES; i++) {
        await record('own screen: unlock, yes', i, { asks: 1 }, async (row) => {
          await shell('input keyevent KEYCODE_HOME');
          await sleep(AWAY);
          await start();
          await calm();
          row.asks = await open();
        });
        await record('own screen: unlock, cancel', i, { got: 'only Unlock' }, async (row) => {
          await shell('input keyevent KEYCODE_HOME');
          await sleep(AWAY);
          await start();
          await calm();
          await device.wait(QA, { timeout: 8000 });
          await device.tap({ text: 'QA cancel' });
          await sleep(4000);
          row.got = await look();
          await open();
        });
      }
    });

    r.count = {};
    for (const t of r.tries) {
      const k = `${t.form}: ${t.error ? `error ${t.error}` : Object.keys(t.want).map((w) => `${w} ${t[w]}`).join(', ')}${t.ok ? '' : ' — WRONG'}`;
      r.count[k] = (r.count[k] || 0) + 1;
    }
    ctx.log('COUNT', JSON.stringify(r.count, null, 1));
    const wrong = r.tries.filter((t) => !t.ok).length;
    if (wrong) throw new Error(`${wrong} of ${r.tries.length} tries wrong, see results.lockRace.count`);
  } finally {
    writeFileSync(join(ctx.out, 'lock-race-events.txt'), await shell("logcat -d -v time | grep -E 'WGLOCK|AuthController|Killing [0-9]*:com.example.medtracker' || true"));
    await shell(`locksettings clear --old ${PIN}`);
  }
}
