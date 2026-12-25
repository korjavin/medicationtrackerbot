// What TalkBack says for a toggle that is on and off (bd med-mgbv). Dispatch alone.
// The proof is the SPEECH: QaVoice (src/debug, QaSpeech.kt) is the phone's voice and logs each sentence it is told to say.
// Playwright's Android driver (device.tap/wait/info) starts UiAutomator, which switches every accessibility service off:
// nothing here may use it. `input tap` goes past TalkBack and presses at once, so a finger is the emulator console's
// touch event, which TalkBack gets first: one touch reads, a double tap presses.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const retry = false;
const TALKBACK = 'com.google.android.marvin.talkback';
const TB = `${TALKBACK}/.TalkBackService`;
const PIN = '1234';

// The kinds of markup the app uses, side by side; the app's own classes, so its CSS applies.
const PANEL = [
  ['qa-cb', 'Alpha', '<input type="checkbox" id="qa-cb" aria-label="Alpha">'],
  ['qa-cbswitch', 'Bravo', '<input type="checkbox" role="switch" id="qa-cbswitch" aria-label="Bravo">'],
  ['qa-wg', 'Charlie', '<label class="wg-toggle"><input type="checkbox" class="wg-toggle__input" id="qa-wg" aria-label="Charlie"></label>'],
  ['qa-wgswitch', 'Delta', '<label class="wg-toggle"><input type="checkbox" role="switch" class="wg-toggle__input" id="qa-wgswitch" aria-label="Delta"></label>'],
  ['qa-btnswitch', 'Echo', '<button type="button" role="switch" aria-checked="false" class="wg-toggle" id="qa-btnswitch" aria-label="Echo"></button>'],
  ['qa-pressed', 'Foxtrot', '<button type="button" class="wg-choice wg-choice--check" aria-pressed="false" id="qa-pressed"><span>Foxtrot</span></button>'],
  ['qa-btncheck', 'Golf', '<button type="button" role="checkbox" class="wg-choice wg-choice--check" aria-checked="false" id="qa-btncheck"><span>Golf</span></button>'],
];
const NAMES = /Alpha|Bravo|Charlie|Delta|Echo|Foxtrot|Golf/;

export default async function talkback(ctx) {
  const { shell, pkg, sleep, log } = ctx;
  const main = `${pkg}/com.example.medtracker.MainActivity`;
  const PROBE = `${pkg}/com.example.medtracker.QaA11y`;
  const r = (ctx.results.talkback = { said: {} });
  const lines = [];
  const note = (s) => { lines.push(s); log(s); writeFileSync(join(ctx.out, 'talkback.txt'), lines.join('\n')); };
  const read = async (tag) => (await shell(`logcat -d -v raw -s ${tag}:I`)).split('\n').filter((l) => l.trim() && !l.startsWith('---------'));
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
    note(`=== services: ${list.join(' ') || 'none'}; touch exploration ${(await shell('dumpsys accessibility')).match(/touchExplorationEnabled=\w+/)?.[0]}`);
  };
  const emu = (...a) => execFileSync('adb', ['emu', 'event', 'mouse', ...a.map(String)], { timeout: 10_000 });
  const finger = async (x, y, ms = 40) => { emu(x, y, 0, 1); await sleep(ms); emu(x, y, 0, 0); };
  const doubleTap = async (x, y) => { await finger(x, y); await sleep(60); await finger(x, y); };

  // On the API 35 image a console touch does not move TalkBack 15's focus. There the probe service sets the focus and
  // presses, with the two actions TalkBack uses itself; what is said is still TalkBack's.
  const byProbe = Number(await shell('getprop ro.build.version.sdk')) >= 35;
  const ON = byProbe ? [TB, PROBE] : [TB];
  const act = async (what, name = 'x') => {
    const got = await during('QaA11y', () => shell(`am broadcast -a ${pkg}.QA_A11Y -p ${pkg} --es act ${what} --es name '${name}'`), 1000);
    const did = got.find((l) => l.startsWith('ACT '));
    if (!/done=true/.test(did)) note(`probe: ${did}`);
  };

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
    return [Math.round(origin.x + c[0] * origin.k), Math.round(origin.y + c[1] * origin.k)];
  };
  const state = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return String(e.checked ?? e.getAttribute('aria-checked') ?? e.getAttribute('aria-pressed')); }, sel);
  const panel = async () => {
    await page.evaluate((items) => {
      const p = document.createElement('div');
      p.id = 'qa-panel';
      p.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;padding:90px 24px;display:grid;grid-auto-rows:80px';
      p.innerHTML = `${items.map(([, , h]) => `<div>${h}</div>`).join('')}<p>Elsewhere</p>`;
      p.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        for (const a of ['aria-checked', 'aria-pressed']) if (b?.hasAttribute(a)) b.setAttribute(a, String(b.getAttribute(a) !== 'true'));
      });
      document.body.appendChild(p);
    }, PANEL);
    await sleep(3000);
  };
  const seeded = async () => {
    await page.goto(`${ctx.LOCAL_ORIGIN}/?qa=today`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page, 'today');
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page);
  };

  /**
   * Touch and hold (reads), double tap (presses), away and back (reads the new state), double tap (back). Each up to
   * 3 times until it took: the toggle's name was read, the page's state changed. `after` runs behind each press.
   */
  const listen = async (name, sel, elsewhere, { after, spoken = name } = {}) => {
    const s = (r.said[name] = []);
    const say = async (what, fn, took, ms) => {
      for (let i = 1; i <= 3; i++) {
        const before = await state(sel);
        const said = await during('QaTts', fn, ms);
        const e = { what, before, now: await state(sel), said };
        s.push(e);
        note(`${name} | ${what}${i > 1 ? ` (try ${i})` : ''} | page: ${before} → ${e.now} | said: ${JSON.stringify(said)}`);
        if (took(e)) return;
      }
      note(`${name} | ${what}: never took`);
      r.failed = true;
    };
    const touch = () => say(byProbe ? 'focus' : 'touch', async () => (byProbe ? act('focus', spoken) : finger(...(await at(sel)), 800)), (e) => e.said.join(' ').includes(spoken));
    const press = () => say(byProbe ? 'click' : 'double tap', async () => { await (byProbe ? act('click', spoken) : doubleTap(...(await at(sel)))); if (after) await after(); }, (e) => e.now !== e.before);
    const away = () => say('away', () => (byProbe ? act('away') : finger(...elsewhere, 800)), () => true, 3500);
    await touch(); await press(); await away();
    await touch(); await press(); await away();
    await touch();
  };
  const dump = async (what) => {
    const got = await during('QaA11y', () => shell(`am broadcast -a ${pkg}.QA_A11Y -p ${pkg}`), 6000);
    note(`--- nodes, ${what}`);
    got.filter((l) => /^DUMP|^NODE.*checkable=true/.test(l)).forEach((l) => note(l));
  };
  const each = async (name, fn) => { try { await ctx.step(name, fn); } catch (e) { note(`FAILED ${name}: ${e.message}`); await ctx.shot(`failed-${name.replace(/\W+/g, '-')}`); r.failed = true; } };

  await shell('logcat -G 16M');
  r.webview = (await shell('dumpsys webviewupdate')).match(/Current WebView package[^\n]*/)?.[0];
  r.talkback = await shell(`dumpsys package ${TALKBACK} | grep versionName`);
  note(`${r.webview}; TalkBack ${r.talkback}`);
  if (!r.talkback) throw new Error('no TalkBack in this image');

  await shell(`pm clear ${pkg}`);
  for (const p of [pkg, TALKBACK]) await shell(`pm grant ${p} android.permission.POST_NOTIFICATIONS`);
  await ctx.step('TalkBack on with the voice that logs, then the app', async () => {
    await shell(`settings put secure tts_default_synth ${pkg}`);
    await services(ON);
    await sleep(5000);
    // No force-stop from here on: it would end the voice, which is in the app's process.
    await shell(`am start -W -n ${main} --ez wgLocalMode true`);
    page = await ctx.localPage((p) => p.locator('[data-firstrun-feature]').first().waitFor({ state: 'visible', timeout: 60_000 }));
    await sleep(5000);
    await calibrate();
    if (!(await read('QaTts')).length) throw new Error('TalkBack said nothing');
  });
  await each('first-run tick', async () => {
    const label = await page.evaluate(() => document.querySelector('[data-firstrun-feature]').textContent.slice(0, 5));
    await listen('first-run tick', '[data-firstrun-feature]', await at('[data-firstrun-feature]:nth-child(3)'), { spoken: label });
    await ctx.shot('firstrun');
  });
  /** A tick's markup, and that the Space key presses it (there and back). */
  const space = async (what, sel) => {
    const seen = [await state(sel)];
    for (let i = 0; i < 2; i++) { await page.focus(sel); await page.keyboard.press('Space'); seen.push(await state(sel)); }
    const tag = await page.evaluate((s) => document.querySelector(s).cloneNode(false).outerHTML, sel);
    note(`${what} | Space: ${seen.join(' → ')} | ${tag}`);
    if (seen[0] === seen[1] || seen[1] === seen[2]) { note(`${what}: Space does not press`); r.failed = true; }
  };
  await each('first-run tick: Space', () => space('first-run tick', '[data-firstrun-feature]'));
  await each('dose tick', async () => {
    await seeded();
    // The app's own sheet for a slot of two medicines.
    await page.evaluate(() => window.showMedicationConfirmModal([901, 902], ['Lisinopril', 'Metformin'], new Date().toISOString()));
    const sel = '#med-confirm-list .med-confirm-check';
    await page.locator(sel).first().waitFor({ state: 'visible' });
    await sleep(4000);
    await listen('dose tick', sel, await at('#med-confirm-title'), { spoken: 'Lisinopril' });
    await ctx.shot('dose-sheet');
    await space('dose tick', sel);
  });
  await each('Track stock', async () => {
    await seeded();
    await page.evaluate(() => { window.switchTab('meds'); window.showAddModal(); });
    await page.locator('#med-modal').waitFor({ state: 'visible' });
    await page.evaluate(() => document.getElementById('med-track-inventory').scrollIntoView({ block: 'center' }));
    await sleep(4000);
    await listen('Track stock', '#med-track-inventory', [300, 700]);
    await ctx.shot('track-stock');
  });
  await each('the kinds of markup', async () => {
    await seeded();
    await panel();
    const elsewhere = await at('#qa-panel p');
    for (const [id, name] of PANEL) await listen(name, `#${id}`, elsewhere);
    await ctx.shot('panel');
  });
  await each('App lock', async () => {
    await shell(`locksettings set-pin ${PIN}`);
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page);
    await page.locator('[data-nav-to="settings"]:visible').first().click();
    await page.locator('#settings-local-lock-toggle').waitFor({ state: 'attached', timeout: 20_000 });
    await page.evaluate(() => document.getElementById('settings-local-lock').scrollIntoView({ block: 'center' }));
    await sleep(4000);
    const credential = async () => { await sleep(4000); await shell(`input text ${PIN}`); await shell('input keyevent KEYCODE_ENTER'); await sleep(4000); };
    await listen('App lock', '#settings-local-lock-toggle', [136, 232], { after: credential });
    note(`lock.status ${JSON.stringify(await page.evaluate(() => window.LocalNotifications.__native.call('lock.status')))}`);
    await ctx.shot('app-lock');
    // Is the page still there for TalkBack behind the PIN screen, without a reload?
    await services([TB, PROBE]);
    await dump('App lock page after the PIN screens, no reload');
    await services(ON);
  });
  await shell(`locksettings clear --old ${PIN}`);

  await each('what Android hands TalkBack: nodes and events', async () => {
    await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
    await ctx.waitLocalReady(page);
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
    page = await ctx.launchLocal('today');
    await panel();
    await page.evaluate((ids) => ids.forEach((q) => document.getElementById(q).click()), PANEL.map(([id]) => id));
    for (const n of [1, 2, 3]) { // the first look only makes the web view build its tree
      await sleep(4000);
      await shell('uiautomator dump /sdcard/qa.xml');
      const xml = await shell('cat /sdcard/qa.xml');
      writeFileSync(join(ctx.out, `uiautomator-${n}.xml`), xml);
      note(`--- uiautomator, look ${n}, all on`);
      for (const m of xml.matchAll(/<node [^>]*>/g)) {
        const g = (a) => m[0].match(new RegExp(` ${a}="([^"]*)"`))?.[1];
        if (NAMES.test(m[0])) note(`class=${g('class')} text=${g('text')} desc=${g('content-desc')} checkable=${g('checkable')} checked=${g('checked')}`);
      }
    }
  });
  await each('the web view\'s own tree over DevTools', async () => {
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    note('--- DevTools, all on');
    for (const n of nodes) if (NAMES.test(n.name?.value) && !/Text/.test(n.role?.value)) note(`role=${n.role?.value} name=${n.name.value} ${(n.properties || []).filter((p) => /checked|pressed/.test(p.name)).map((p) => `${p.name}=${p.value.value}`)}`);
  });
  if (r.failed) throw new Error('see talkback.txt');
}
