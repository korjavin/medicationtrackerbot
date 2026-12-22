// The Play listing graphics (bd med-nt9p.76, docs/android.md → Play graphics): local-visual's scene
// loop over the "demo" store-* scenes (tests/visual/demo-vault.json) on a 1080×1920 screen at 09:41
// with a demo-mode status bar, then the checked-in feature graphic beside them in play/. Device
// settings are put back at the end. Not in `all`.
import { execFileSync } from 'node:child_process';
import { readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import localVisual from './local-visual.mjs';

export const retry = false; // local-visual retries per scene

const here = dirname(fileURLToPath(import.meta.url));
const SIZE = '1080x1920';
const DEMO = 'am broadcast -a com.android.systemui.demo -e command';

export default async function storeShots(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const dir = join(ctx.out, 'play');
  mkdirSync(dir, { recursive: true });
  const was = { demo: await shell('settings get global sysui_demo_allowed'), autoTime: await shell('settings get global auto_time') };

  /** Today at 09:41 on the device: the page, the app's reminders and the status bar agree. */
  const morning = async () => {
    const [s, h, m, sec] = (await shell("date '+%s %H %M %S'")).split(' ').map(Number);
    await shell(`date @${s - (h * 3600 + m * 60 + sec) + 9 * 3600 + 41 * 60}`).catch(() => ''); // toybox may exit 1 after setting it
    const now = await shell('date +%H:%M');
    if (now !== '09:41') throw new Error(`device clock not set: ${now}`);
  };

  const store = {
    dir,
    async granted() {
      await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
      await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
    },
    async launch(scene) {
      await shell('cmd statusbar collapse');
      await morning();
      // Not launchLocal(scene): its page pins 23:00; clock=real reads the device's morning.
      const page = await ctx.launchLocal();
      await page.goto(`${ctx.LOCAL_ORIGIN}/?qa=${scene}&clock=real`, { waitUntil: 'load' });
      await ctx.waitLocalReady(page, scene);
      return page;
    },
    /** iOS's notification steps (scenes.json) on Android: the app's real reminder, open in the shade. */
    async nativeStep(step) {
      if (step.allowNotifications) return true; // granted above
      if (!step.notification) return false;
      const keys = async () => (await shell('cmd notification list')).split('\n').map((l) => l.trim()).filter(Boolean);
      const posted = async () => (await keys()).some((k) => k.split('|')[1] === pkg)
        && (await shell('dumpsys notification --noredact')).includes(step.notification);
      for (const end = Date.now() + 90_000; !(await posted()); await sleep(2000)) {
        if (Date.now() > end) throw new Error(`the reminder "${step.notification}…" never posted`);
      }
      // The emulator's own notices (USB debugging, setup…) leave the shade, ongoing ones too.
      for (const key of (await keys()).filter((k) => k.split('|')[1] !== pkg)) {
        await shell(`cmd notification snooze --for 3600000 '${key}'`);
      }
      await shell('cmd statusbar expand-notifications');
      if (!(await device.wait({ text: step.expand }, { timeout: 5000 }).then(() => true, () => false))) {
        await device.tap({ desc: /^Expand/ });
        await ctx.waitFor({ text: step.expand }, 10_000);
      }
      return true;
    },
  };

  try {
    await shell(`wm size ${SIZE}`);
    await shell('settings put global sysui_demo_allowed 1');
    await shell(`${DEMO} enter`);
    await shell(`${DEMO} clock -e hhmm 0941`);
    await shell(`${DEMO} battery -e level 100 -e plugged false`);
    await shell(`${DEMO} network -e wifi show -e level 4 -e fully true`);
    await shell(`${DEMO} network -e mobile hide`);
    await shell(`${DEMO} notifications -e visible false`);
    await shell('settings put global auto_time 0');
    await localVisual(ctx, store);
    await ctx.step('eight 1080×1920 screenshots and the feature graphic in play/', async () => {
      const doc = JSON.parse(readFileSync(join(here, '../../../tests/visual/scenes.json'), 'utf8'));
      const names = doc.scenes.filter((s) => s.demo).map((s) => s.name);
      if (names.length !== 8) throw new Error(`want 8 store scenes, got ${names}`);
      for (const name of names) {
        const file = join(dir, `${name}.png`);
        execFileSync('convert', [file, '-alpha', 'off', `PNG24:${file}`]); // Play refuses alpha; screencap writes it
        const png = readFileSync(file); // IHDR: width, height at 16, 20; colour type at 25 (2 = RGB)
        const got = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)} type ${png[25]}`;
        if (got !== `${SIZE} type 2`) throw new Error(`${name} is ${got}`);
      }
      copyFileSync(join(here, '../../../docs/design/store/feature-graphic.png'), join(dir, 'feature-graphic.png'));
    });
  } finally {
    await shell('cmd statusbar collapse').catch(() => {});
    await shell(`am force-stop ${pkg}`).catch(() => {}); // the reminder and its alarms go with it
    await shell(`${DEMO} exit`).catch(() => {});
    await shell(was.demo === 'null' ? 'settings delete global sysui_demo_allowed' : `settings put global sysui_demo_allowed ${was.demo}`).catch(() => {});
    await shell('wm size reset').catch(() => {});
    await shell(`date @${Math.floor(Date.now() / 1000)}`).catch(() => {}); // the runner's clock
    await shell(`settings put global auto_time ${was.autoTime === '0' ? 0 : 1}`).catch(() => {});
  }
}
