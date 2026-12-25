// What TalkBack says for a toggle that is on and off (bd med-mgbv). Dispatch alone.
// The proof is the SPEECH: QaVoice (src/debug, QaSpeech.kt) is the phone's voice and logs each sentence it is told to say.
// Playwright's Android driver (device.tap/wait/info) starts UiAutomator, which switches every accessibility service off:
// nothing here may use it. Touches are `input tap`, which go through TalkBack's touch exploration like a finger.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const retry = false;
const TALKBACK = 'com.google.android.marvin.talkback';
const PIN = '1234';

// The kinds of markup the app uses, side by side; the app's own classes, so its CSS applies.
const PANEL = [
  ['qa-cb', 'Alpha', '<input type="checkbox" id="qa-cb" aria-label="Alpha">'],
  ['qa-cbswitch', 'Bravo', '<input type="checkbox" role="switch" id="qa-cbswitch" aria-label="Bravo">'],
  ['qa-wg', 'Charlie', '<label class="wg-toggle"><input type="checkbox" class="wg-toggle__input" id="qa-wg" aria-label="Charlie"></label>'],
  ['qa-wgswitch', 'Delta', '<label class="wg-toggle"><input type="checkbox" role="switch" class="wg-toggle__input" id="qa-wgswitch" aria-label="Delta"></label>'],
  ['qa-btnswitch', 'Echo', '<button type="button" role="switch" aria-checked="false" class="wg-toggle" id="qa-btnswitch" aria-label="Echo"></button>'],
  ['qa-pressed', 'Foxtrot', '<button type="button" class="wg-choice wg-choice--check" aria-pressed="false" id="qa-pressed"><span>Foxtrot</span></button>'],
];

export default async function talkback(ctx) {
  const { shell, pkg, sleep, log } = ctx;
  const r = (ctx.results.talkback = { said: {}, activated: {} });
  const lines = [];
  const note = (s) => { lines.push(s); log(s); writeFileSync(join(ctx.out, 'talkback.txt'), lines.join('\n')); };
  const read = async (tag) => (await shell(`logcat -d -v raw -s ${tag}:I`)).split('\n').filter((l) => l && !l.startsWith('---------'));
  /** What was logged under `tag` while `fn` ran and `ms` after it. */
  const during = async (tag, fn, ms = 5000) => {
    const n = (await read(tag)).length;
    await fn();
    await sleep(ms);
    return (await read(tag)).slice(n);
  };
  const services = async (list) => {
    await shell(`settings put secure enabled_accessibility_services ${list.length ? list.join(':') : '""'}`);
    await shell(`settings put secure accessibility_enabled ${list.length ? 1 : 0}`);
    await sleep(6000);
    note(`services: ${list.join(' ') || 'none'} → ${(await shell("dumpsys accessibility | grep -iE 'Bound services|touchExplorationEnabled|Enabled services'")).replace(/\s+/g, ' ')}`);
  };
  const PROBE = `${pkg}/com.example.medtracker.QaA11y`;
  let page;
  let origin; // where CSS (0, 0) is on the screen, in pixels, and the pixels of one CSS pixel
  const calibrate = async () => {
    await page.evaluate(() => {
      const v = document.createElement('div');
      v.id = 'qa-veil';
      v.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff';
      v.addEventListener('pointerdown', (e) => { v.dataset.at = JSON.stringify([e.clientX, e.clientY, devicePixelRatio]); });
      document.documentElement.appendChild(v);
    });
    await sleep(2500);
    await shell('input tap 540 1200');
    await page.waitForFunction(() => document.getElementById('qa-veil').dataset.at, null, { timeout: 10_000 });
    const [x, y, k] = JSON.parse(await page.evaluate(() => { const v = document.getElementById('qa-veil'); const { at } = v.dataset; v.remove(); return at; }));
    origin = { x: 540 - x * k, y: 1200 - y * k, k };
    note(`origin ${JSON.stringify(origin)}`);
  };
  const at = async (sel) => {
    const c = await page.evaluate((s) => { const b = document.querySelector(s).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; }, sel);
    return `${Math.round(origin.x + c[0] * origin.k)} ${Math.round(origin.y + c[1] * origin.k)}`;
  };
  const state = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return String(e.checked ?? e.getAttribute('aria-checked') ?? e.getAttribute('aria-pressed')); }, sel);
  const panel = async () => {
    await page.evaluate((items) => {
      const p = document.createElement('div');
      p.id = 'qa-panel';
      p.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;padding:90px 24px;display:grid;grid-auto-rows:80px';
      p.innerHTML = items.map(([, , h]) => `<div>${h}</div>`).join('');
      p.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        for (const a of ['aria-checked', 'aria-pressed']) if (b?.hasAttribute(a)) b.setAttribute(a, String(b.getAttribute(a) !== 'true'));
      });
      document.body.appendChild(p);
    }, PANEL);
    await sleep(3000);
  };
  const home = () => page.evaluate(() => document.getElementById('qa-panel')?.remove());

  /** A finger on the toggle, a double tap, a finger elsewhere and back: the sentences of each. `after` runs behind the double tap. */
  const listen = async (name, sel, elsewhere = '540 150', after) => {
    const s = (r.said[name] = {});
    const xy = await at(sel);
    const say = async (what, fn, ms) => { const st0 = await state(sel); s[what] = await during('QaTts', fn, ms); note(`${name} | ${what} | page: ${st0} → ${await state(sel)} | said: ${JSON.stringify(s[what])}`); };
    await say('touch', () => shell(`input tap ${xy}`));
    const was = await state(sel);
    await say('double tap', async () => { await shell(`input tap ${xy}; input tap ${xy}`); if (after) await after(); });
    r.activated[name] = 'double tap';
    if ((await state(sel)) === was) {
      r.activated[name] = 'page click';
      await say('page click', async () => { await page.evaluate((q) => document.querySelector(q).click(), sel); if (after) await after(); });
    }
    await say('away', () => shell(`input tap ${elsewhere}`), 3000);
    await say('touch again', () => shell(`input tap ${xy}`));
  };
  const dump = async (what) => {
    const got = await during('QaA11y', () => shell(`am broadcast -a ${pkg}.QA_A11Y -p ${pkg}`), 6000);
    note(`--- nodes, ${what}`);
    got.filter((l) => /^(NODE|DUMP)/.test(l)).forEach((l) => note(l));
  };

  await shell('logcat -G 16M');
  r.webview = (await shell('dumpsys webviewupdate')).match(/Current WebView package[^\n]*/)?.[0];
  note(r.webview);
  r.packages = await shell("pm list packages -f | grep -iE 'talkback|accessib|marvin|tts'; true");
  note(`packages: ${r.packages}`);
  await ctx.step('the image has TalkBack', async () => {
    if (!r.packages.includes(TALKBACK)) throw new Error('no TalkBack in this image');
    note((await shell(`dumpsys package ${TALKBACK} | grep versionName`)));
  });
  const services0 = await shell(`dumpsys package ${TALKBACK} | grep -oE '${TALKBACK}/[A-Za-z0-9_.]*TalkBackService' | sort -u`);
  note(`talkback service: ${services0}`);
  const TB = services0.split(/\s+/)[0] || `${TALKBACK}/.TalkBackService`;

  await shell(`pm clear ${pkg}`);
  for (const p of [pkg, TALKBACK]) await shell(`pm grant ${p} android.permission.POST_NOTIFICATIONS`);
  await ctx.step('first run is open; TalkBack on, with the voice that logs', async () => {
    page = await ctx.launchLocal();
    await page.locator('[data-firstrun-feature]').first().waitFor({ state: 'visible', timeout: 30_000 });
    await calibrate();
    await shell(`settings put secure tts_default_synth ${pkg}`);
    const said = await during('QaTts', () => services([TB]), 10_000);
    note(`at start: ${JSON.stringify(said)}`);
    await ctx.shot('talkback-on');
    // Its tutorial may have opened over the app.
    await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
    await sleep(5000);
    await ctx.shot('back-in-app');
    note(`in front: ${await ctx.inForeground()}`);
    if (!(await read('QaTts')).length) throw new Error('TalkBack said nothing');
  });
  const each = async (name, fn) => { try { await ctx.step(name, fn); } catch (e) { note(`FAILED ${name}: ${e.message}`); await ctx.shot(`failed-${name.replace(/\W+/g, '-')}`); r.failed = true; } };

  await each('first-run tick (aria-pressed)', async () => { await listen('first-run tick', '[data-firstrun-feature]'); await ctx.shot('firstrun'); });
  await each('the kinds of markup, TalkBack alone', async () => {
    await panel();
    for (const [id, name] of PANEL) await listen(name, `#${id}`, '540 2100');
    await ctx.shot('panel');
  });
  await each('Track stock', async () => {
    await page.goto(`${ctx.LOCAL_ORIGIN}/?qa=today`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page, 'today');
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page);
    await page.evaluate(() => { window.switchTab('meds'); window.showAddModal(); });
    await page.locator('#med-modal').waitFor({ state: 'visible' });
    await page.evaluate(() => document.getElementById('med-track-inventory').scrollIntoView({ block: 'center' }));
    await sleep(4000);
    await ctx.shot('track-stock');
    await listen('Track stock', '#med-track-inventory');
  });
  await each('App lock', async () => {
    await shell(`locksettings set-pin ${PIN}`);
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page);
    await page.locator('[data-nav-to="settings"]:visible').first().click();
    await page.locator('#settings-local-lock-toggle').waitFor({ state: 'attached', timeout: 20_000 });
    await page.evaluate(() => document.getElementById('settings-local-lock').scrollIntoView({ block: 'center' }));
    await sleep(4000);
    await ctx.shot('app-lock-off');
    const credential = async () => { await sleep(4000); await ctx.shot('app-lock-pin'); await shell(`input text ${PIN}`); await shell('input keyevent KEYCODE_ENTER'); await sleep(4000); };
    await listen('App lock', '#settings-local-lock-toggle', '540 150', credential);
    r.lock = await page.evaluate(() => window.LocalNotifications.__native.call('lock.status'));
    note(`lock.status ${JSON.stringify(r.lock)}`);
    await ctx.shot('app-lock-on');
  });
  await shell(`locksettings clear --old ${PIN}`);

  await each('what Android hands TalkBack: nodes and events', async () => {
    await panel();
    await services([TB, PROBE]);
    await dump('TalkBack + probe, all off');
    for (const [id, name] of PANEL) {
      const ev = await during('QaA11y', () => page.evaluate((q) => document.getElementById(q).click(), id), 2000);
      ev.forEach((l) => note(`${name} on: ${l}`));
    }
    await dump('TalkBack + probe, all on');
    await services([PROBE]);
    await dump('probe alone, all on');
    await services([]);
  });
  await each('uiautomator, after a fresh start with no service', async () => {
    page = await ctx.launchLocal();
    await panel();
    await page.evaluate((ids) => ids.forEach((q) => document.getElementById(q).click()), PANEL.map(([id]) => id));
    await sleep(2000);
    note(await shell('uiautomator dump /sdcard/qa.xml'));
    const xml = await shell('cat /sdcard/qa.xml');
    writeFileSync(join(ctx.out, 'uiautomator.xml'), xml);
    note('--- uiautomator, all on');
    for (const m of xml.matchAll(/<node [^>]*>/g)) {
      const g = (a) => m[0].match(new RegExp(` ${a}="([^"]*)"`))?.[1];
      if (/Alpha|Bravo|Charlie|Delta|Echo|Foxtrot/.test(m[0])) note(`class=${g('class')} text=${g('text')} desc=${g('content-desc')} checkable=${g('checkable')} checked=${g('checked')}`);
    }
  });
  await each('the web view\'s own tree over DevTools', async () => {
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    note('--- DevTools, all on');
    for (const n of nodes) if (/Alpha|Bravo|Charlie|Delta|Echo|Foxtrot/.test(n.name?.value) && !/Text/.test(n.role?.value)) note(`role=${n.role?.value} name=${n.name.value} ${(n.properties || []).filter((p) => /checked|pressed/.test(p.name)).map((p) => `${p.name}=${p.value.value}`)}`);
  });
  await home();
  if (r.failed) throw new Error('see talkback.txt');
}
