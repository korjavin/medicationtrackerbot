// The Play listing graphics (bd med-nt9p.76, docs/android.md → Play graphics): local-visual's scene
// loop over the "demo" store-* scenes (tests/visual/demo-vault.json) on a 1080×1920 screen at 09:41
// with a demo-mode status bar, then the checked-in feature graphic beside them in play/. Device
// settings are put back at the end. Not in `all`.
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync, deflateSync } from 'node:zlib';
import localVisual from './local-visual.mjs';

export const retry = false; // local-visual retries per scene

const here = dirname(fileURLToPath(import.meta.url));
const SIZE = '1080x1920';
const DEMO = 'am broadcast -a com.android.systemui.demo -e command';

const crc32 = (buf) => {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
};

/** Play refuses alpha and screencap writes it: an 8-bit RGBA PNG (all opaque) re-encoded as RGB. */
export function dropAlpha(png) {
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) throw new Error(`not an 8-bit RGBA PNG: ${png[24]}/${png[25]}/${png[28]}`);
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  const idat = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(idat));
  const row = w * 4;
  const px = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (row + 1)];
    for (let x = 0; x < row; x++) {
      const i = y * row + x;
      const a = x < 4 ? 0 : px[i - 4]; // left, up, up-left
      const b = y ? px[i - row] : 0;
      const c = x < 4 || !y ? 0 : px[i - row - 4];
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      px[i] = raw[y * (row + 1) + 1 + x] + [0, a, b, (a + b) >> 1, paeth][filter];
    }
  }
  const out = Buffer.alloc((w * 3 + 1) * h); // filter 0 on every row
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) px.copy(out, y * (w * 3 + 1) + 1 + x * 3, y * row + x * 4, y * row + x * 4 + 3);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const word = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
    return Buffer.concat([word(data.length), body, word(crc32(body))]);
  };
  const ihdr = Buffer.from(png.subarray(16, 29));
  ihdr[9] = 2; // colour type RGB
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(out)), chunk('IEND', Buffer.alloc(0))]);
}

export default async function storeShots(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const dir = join(ctx.out, 'play');
  mkdirSync(dir, { recursive: true });
  const was = {
    demo: await shell('settings get global sysui_demo_allowed'),
    autoTime: await shell('settings get global auto_time'),
    night: (await shell('cmd uimode night')).split(': ')[1], // "Night mode: no"
  };

  /** Today at 09:41 on the device: the page, the app's reminders and the status bar agree. */
  const morning = async () => {
    const [s, h, m, sec] = (await shell("date '+%s %H %M %S'")).split(' ').map(Number);
    await shell(`date @${s - (h * 3600 + m * 60 + sec) + 9 * 3600 + 41 * 60}`).catch(() => ''); // toybox may exit 1 after setting it
    const now = await shell('date +%H:%M');
    if (now !== '09:41') throw new Error(`device clock not set: ${now}`);
  };

  /** Sent before every shot: SystemUI drops it when it rebuilds (the theme change does). */
  const statusBar = async () => {
    await shell(`${DEMO} enter`);
    await shell(`${DEMO} clock -e hhmm 0941`);
    await shell(`${DEMO} battery -e level 100 -e plugged false`);
    await shell(`${DEMO} network -e wifi show -e level 4 -e fully true`);
    await shell(`${DEMO} network -e mobile hide`);
    await shell(`${DEMO} notifications -e visible false`);
  };

  const store = {
    dir,
    async granted() {
      await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
      await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
    },
    async launch(scene) {
      await shell('cmd statusbar collapse');
      await shell('svc wifi disable'); // else the real icon can show beside the demo one; the app needs no network
      await morning();
      await statusBar();
      // Not launchLocal(scene): its page pins 23:00; clock=real reads the device's morning.
      const page = await ctx.launchLocal();
      await page.goto(`${ctx.LOCAL_ORIGIN}/?qa=${scene}&clock=real`, { waitUntil: 'load' });
      await ctx.waitLocalReady(page, scene);
      if (scene === 'store-1-today') {
        // The Fuel bar spans the tile's inner width (bd med-imo8), API 34's WebView 113 included,
        // whose default `button { align-items: flex-start }` once shrank it to nothing.
        const bar = await page.evaluate(() => {
          const tile = document.querySelector('.wg-tile[data-section="fuel"]');
          const meter = tile.querySelector('.wg-meter');
          return {
            webView: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1],
            tileAlignItems: getComputedStyle(tile).alignItems,
            tileWidth: tile.offsetWidth,
            innerWidth: tile.clientWidth - parseFloat(getComputedStyle(tile).paddingLeft) - parseFloat(getComputedStyle(tile).paddingRight),
            meterWidth: meter.offsetWidth,
            meterHeight: meter.offsetHeight,
            fillWidth: meter.firstElementChild.offsetWidth,
          };
        });
        ctx.results.fuelBar = bar;
        if (Math.abs(bar.meterWidth - bar.innerWidth) > 1) throw new Error(`Fuel bar in WebView ${bar.webView}: ${bar.meterWidth} of ${bar.innerWidth}px`);
      }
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
      // The shade's Internet tile shows the real network: without Wi-Fi it can carry a "!".
      await shell('svc wifi enable');
      for (const end = Date.now() + 60_000; !(await shell('cmd wifi status')).includes('Wifi is connected'); await sleep(2000)) {
        if (Date.now() > end) throw new Error('Wi-Fi did not reconnect');
      }
      await sleep(5000); // and be checked for internet
      await statusBar();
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
    await shell('cmd uimode night yes'); // a dark shade behind the reminder, like the app
    await shell('settings put global sysui_demo_allowed 1');
    await shell('settings put global auto_time 0');
    await localVisual(ctx, store);
    await ctx.step('eight 1080×1920 screenshots and the feature graphic in play/', async () => {
      const doc = JSON.parse(readFileSync(join(here, '../../../tests/visual/scenes.json'), 'utf8'));
      const names = doc.scenes.filter((s) => s.demo).map((s) => s.name);
      if (names.length !== 8) throw new Error(`want 8 store scenes, got ${names}`);
      for (const name of names) {
        const file = join(dir, `${name}.png`);
        const png = dropAlpha(readFileSync(file));
        writeFileSync(file, png); // IHDR: width, height at 16, 20; colour type at 25 (2 = RGB)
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
    await shell('svc wifi enable').catch(() => {});
    await shell(`cmd uimode night ${was.night}`).catch(() => {});
    await shell(`date @${Math.floor(Date.now() / 1000)}`).catch(() => {}); // the runner's clock
    await shell(`settings put global auto_time ${was.autoTime === '0' ? 0 : 1}`).catch(() => {});
  }
}
