// THROWAWAY med-gu60, never on master: how often does WebView 113 stop answering touches for good, on
// our session page and on a bare strip, with DevTools touches and with Android's own?
import { execFile } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const retry = false;
const PILOT = false; // rehearse the after-hang steps on starts that did not hang
const PER_KIND = 1; // valid starts of each kind in this run, fixed before it begins
const KINDS = ['session devtools', 'session unwatched devtools', 'session no-entries devtools', 'session no-clock devtools', 'session clean devtools']; // clean: all three off
const SWIPES = 40;
const UNTIL_MS = 165 * 60_000;

// The same recorder as the QA scene's traceTouches (tests/visual/driver.js), for the bare page.
function installTrace() {
  const all = (window.__swipeTrace = []);
  const on = { passive: true, capture: true };
  const live = () => document.querySelector('#strip, .wg-session-strip');
  window.addEventListener('touchstart', (e) => {
    const from = performance.now();
    const g = { ms: null, moves: 0, at: [], end: null };
    all.push(g);
    const move = () => { g.moves++; };
    const end = (m) => {
      g.ms = Math.round(m.timeStamp - e.timeStamp);
      g.end = m.type;
      window.removeEventListener('touchmove', move, on);
      window.removeEventListener('touchend', end, on);
      window.removeEventListener('touchcancel', end, on);
    };
    window.addEventListener('touchmove', move, on);
    window.addEventListener('touchend', end, on);
    window.addEventListener('touchcancel', end, on);
    const sample = () => {
      const s = live();
      const now = Math.round(performance.now() - from);
      const pos = +(s.scrollLeft / s.clientWidth).toFixed(2);
      if (!g.at.length || g.at.at(-1)[1] !== pos) g.at.push([now, pos]);
      if (all.at(-1) === g && (g.ms === null || now < g.ms + 2500)) requestAnimationFrame(sample);
    };
    sample();
  }, on);
}

// Question 3, one part each on the bare page.
// load: nothing of ours, only a busy main thread: 45 ms of work in every frame from finger-down until 0.6 s after the last scroll.
function installLoad() {
  let until = 0;
  const on = { passive: true, capture: true };
  const work = () => {
    const from = performance.now();
    while (performance.now() - from < 45) { /* busy */ }
    if (performance.now() < until) requestAnimationFrame(work); else until = 0;
  };
  const wake = () => { const idle = !until; until = performance.now() + 600; if (idle) requestAnimationFrame(work); };
  for (const type of ['touchstart', 'touchmove', 'scroll']) window.addEventListener(type, wake, on);
}
// behaviour: what our strip's script does (sessions.js _bindSessionStrip, _fillSessionBoxesInReach,
// _emptyOtherSessionBoxes): the neighbours are built while it moves, the others emptied and inert once it stood
// 100 ms, and after the finger lifts a strip left between two boxes is moved to the nearest (nudge).
// Plain rows without `cards`; with them, our own cards' markup.
function installBehaviour(cards) {
  const strip = document.querySelector('#strip, .wg-session-strip');
  const boxes = Array.from(strip.children);
  let current = 0;
  let quiet = 0;
  let nudges = 0;
  window.__nudged = 0;
  const stands = (i) => Math.abs(strip.scrollLeft - boxes[i].offsetLeft) <= 1;
  const fill = (i) => {
    const t = document.createElement('template');
    t.innerHTML = cards ? cards[i] || '' : Array.from({ length: 60 }, (_, n) => `<div>box ${i} row ${n}</div>`).join('');
    boxes[i].replaceChildren(t.content);
  };
  const emptyOthers = () => boxes.forEach((b, i) => { b.toggleAttribute('inert', i !== current); if (i !== current) b.replaceChildren(); });
  const settled = () => {
    const at = boxes.findIndex((_, i) => stands(i));
    if (at < 0) return false;
    if (at !== current) { current = at; fill(at); }
    emptyOthers();
    return true;
  };
  const nudge = (at) => {
    if (!nudges) return;
    if (strip.scrollLeft !== at) { wait(); return; }
    if (settled()) { nudges = 0; return; }
    nudges -= 1;
    window.__nudged++;
    strip.scrollLeft = boxes[Math.round(at / strip.clientWidth)].offsetLeft;
    wait();
  };
  const settle = () => {
    clearTimeout(quiet);
    if (settled()) nudges = 0;
    else if (nudges) { const at = strip.scrollLeft; requestAnimationFrame(() => requestAnimationFrame(() => nudge(at))); }
  };
  const wait = () => { clearTimeout(quiet); quiet = setTimeout(settle, 100); };
  strip.addEventListener('scroll', () => {
    if (!stands(current)) boxes.forEach((b, i) => { if (!b.firstChild && Math.abs(b.offsetLeft - strip.scrollLeft) < strip.clientWidth * 1.5) fill(i); });
    wait();
  }, { passive: true });
  const lifted = (e) => { if (e.touches.length || 'onscrollend' in window) return; nudges = 3; wait(); };
  strip.addEventListener('touchstart', (e) => {
    nudges = 0;
    ['touchend', 'touchcancel'].forEach((n) => e.target.addEventListener(n, lifted, { passive: true }));
  }, { passive: true });
  fill(0);
  emptyOthers();
}
// look: our page's markup and style sheets, both exercises filled, none of our scripts.
async function takeCopy() {
  const wait = (ms) => new Promise((y) => setTimeout(y, ms));
  const html = () => document.querySelector('.wg-session-strip__box:not([inert])').innerHTML;
  const cards = [html()];
  document.querySelector('.wg-workouts-session-actions__next').click();
  await wait(1000);
  cards.push(html());
  document.querySelector('.wg-workouts-session-actions__prev').click();
  await wait(1000);
  const attrs = (el) => Array.from(el.attributes, (a) => [a.name, a.value]);
  const strip = document.querySelector('.wg-session-strip');
  return { cards, size: [strip.clientWidth, strip.clientHeight, document.querySelectorAll('*').length], root: attrs(document.documentElement), bodyAttrs: attrs(document.body), body: document.body.innerHTML, sheets: Array.from(document.styleSheets, (s) => s.href).filter(Boolean) };
}
async function showCopy(c) {
  document.head.querySelectorAll('link').forEach((l) => l.remove());
  await Promise.all(c.sheets.map((href) => new Promise((y) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; l.onload = l.onerror = y; document.head.append(l); })));
  c.root.forEach(([n, v]) => { if (n !== 'style') document.documentElement.setAttribute(n, v); });
  c.bodyAttrs.forEach(([n, v]) => { if (n !== 'style') document.body.setAttribute(n, v); });
  document.body.innerHTML = c.body;
  const strip = document.querySelector('.wg-session-strip');
  c.cards.forEach((h, i) => { strip.children[i].innerHTML = h; strip.children[i].removeAttribute('inert'); });
  // The page's rules drop style attributes that come as text; set through the DOM they count, as in the app.
  document.querySelectorAll('[style]').forEach((el) => { el.style.cssText = el.getAttribute('style'); });
  [[document.documentElement, c.root], [document.body, c.bodyAttrs]].forEach(([el, attrs]) => { el.style.cssText = attrs.find(([n]) => n === 'style')?.[1] || ''; });
  strip.scrollLeft = 0;
  return { was: c.size, width: strip.clientWidth, height: strip.clientHeight, nodes: document.querySelectorAll('*').length, sheets: document.styleSheets.length };
}

// Both pages: probe taps must do nothing, and one way to read where the strip stands.
function installProbe() {
  window.addEventListener('click', (e) => { if (window.__block) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  window.__look = () => {
    const food = window.__wgQA?.foodDay?.();
    const s = food ? document.getElementById('food-days') : document.querySelector('#strip, .wg-session-strip');
    const at = s.scrollLeft / s.clientWidth;
    let box = Math.abs(at - Math.round(at)) * s.clientWidth <= 1 ? Math.round(at) : null;
    // Food jumps back to its middle box after each step: the day shown is what changes, 4 days ago = 0, 3 = 1.
    if (food) box = box === 1 && food.list === food.date ? (food.date >= 4 ? 0 : 1) : null;
    const g = window.__swipeTrace.at(-1);
    return { box, at: +at.toFixed(3), n: window.__swipeTrace.length, end: g ? g.end : 'none', ms: g?.ms, moves: g?.moves, path: g?.at.slice(-3) };
  };
}

const sh = (args, ms = 30_000) => new Promise((yes) => { execFile('adb', args, { timeout: ms, maxBuffer: 1e8 }, (e, out, err) => yes(`${out}${e ? `\n[adb: ${e.message}] ${err}` : ''}`)); });

export default async function hang(ctx) {
  const { shell, sleep, device, log } = ctx;
  const r = (ctx.results.hang = { perKind: PER_KIND, swipes: SWIPES, starts: [] });
  mkdirSync(join(ctx.out, 'hangs'), { recursive: true });
  const t0 = Date.now();
  await shell('cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural');
  const inputs = await shell('getevent -pl');
  writeFileSync(join(ctx.out, 'getevent.txt'), inputs);
  const touchDev = inputs.split('add device').find((d) => /ABS_MT_POSITION_X/.test(d) && /multi_touch_1"/.test(d)) || inputs.split('add device').find((d) => /ABS_MT_POSITION_X/.test(d));
  const dev = touchDev?.match(/\/dev\/input\/event\d+/)?.[0];
  const max = (axis) => Number(touchDev?.match(new RegExp(`${axis}.*max (\\d+)`))?.[1]);
  const screen = (await shell('wm size')).match(/(\d+)x(\d+)/).slice(1).map(Number);
  r.touch = { dev, maxX: max('ABS_MT_POSITION_X'), maxY: max('ABS_MT_POSITION_Y'), screen };
  log('touch device', JSON.stringify(r.touch));

  // A fixed number of valid starts per kind; a start that failed before its swipes is repeated.
  const left = Object.fromEntries(KINDS.map((k) => [k, PER_KIND]));
  const plan = [];
  for (let i = 0; i < PER_KIND; i++) KINDS.forEach((_, j) => plan.push(KINDS[(i + j) % KINDS.length]));
  for (let i = 0; i < plan.length && Date.now() - t0 < UNTIL_MS; i++) {
    const t = { i, kind: plan[i], swipes: 0, changed: 0, other: [], hang: null };
    r.starts.push(t);
    try { await start(t); } catch (e) { t.error = String(e?.message || e).slice(0, 300); }
    if (t.error && !t.hang && plan.length < PER_KIND * KINDS.length + 6) plan.push(t.kind);
    else left[t.kind]--;
    log('START', JSON.stringify(t));
  }
  r.missing = left;

  async function start(t) {
    const bare = !t.kind.startsWith('session'); // nothing is entered, nothing compared after a restart
    const food = t.kind.startsWith('food'); // our second real page with such a strip (med-v7g8), its own scripts running
    let page = await ctx.launchLocal(food ? 'flow-food-swipe' : 'flow-workout-swipe');
    await sleep(2500);
    if (!r.engine) {
      r.engine = await page.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]);
      await shell('am force-stop com.google.android.apps.nexuslauncher');
    }
    if (food) {
      await page.evaluate(() => {
        const f = document.getElementById('food-date-filter');
        const d = new Date();
        d.setDate(d.getDate() - 3);
        f.value = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
        f.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await sleep(1500);
    } else if (bare) {
      const copy = /^(look|both)/.test(t.kind) && await page.evaluate(takeCopy);
      await page.goto(`${ctx.LOCAL_ORIGIN}/gu60-bare.html`);
      if (copy) t.copy = await page.evaluate(showCopy, copy);
      if (t.kind.startsWith('load')) await page.evaluate(installLoad);
      if (/^(behaviour|both)/.test(t.kind)) await page.evaluate(installBehaviour, copy ? copy.cards : null);
      await page.evaluate(installTrace);
      await sleep(1000);
      t.ours = await page.evaluate(() => [typeof window.WorkoutSessionsState, document.scripts.length]);
    }
    // Our own test driver measures every box in every frame (traceStrip), and 150 ms after any change of the page,
    // the clock's too, reads the whole page and writes a report into it (watch). Off: both check these and end.
    if (/unwatched|clean/.test(t.kind)) await page.evaluate(() => { window.__wgQA.memo.strip = null; window.__wgQA = { ...window.__wgQA }; });
    // The app's once-a-second tick (_sessionTick): cleared, but still set, so nothing starts it again.
    if (/no-clock|clean/.test(t.kind)) await page.evaluate(() => { clearInterval(window.WorkoutSessionsState.ui.tick); });
    await sleep(500); // a report already on its way
    await page.evaluate(() => { window.__reportBefore = document.getElementById('wg-qa-ready')?.getAttribute('aria-label'); });
    await page.evaluate(installProbe);
    const { bounds } = await device.info({ clazz: 'android.webkit.WebView' });
    const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const k = bounds.width / width;
    // Food: over the macros card, a swipe that starts on a food row opens its actions instead.
    const mid = Math.round(food ? await page.evaluate(() => { const b = document.getElementById('food-macros-card').getBoundingClientRect(); return b.top + b.height * 0.55; }) : height / 2);
    const X = (css) => Math.round(bounds.x + css * k);
    const Y = (css) => Math.round(bounds.y + css * k);
    const look = () => page.evaluate(() => window.__look());
    const tapSeen = async () => {
      await page.evaluate(() => { window.__block = true; });
      const { n } = await look();
      await shell(`input tap ${X(width / 2)} ${Y(mid)}`);
      await sleep(1500);
      const now = await look();
      await page.evaluate(() => { window.__block = false; });
      return now.n - n;
    };
    const client = await page.context().newCDPSession(page);
    const answers = [];
    let from = Date.now();
    // The browser's answer to one DevTools touch: true, or false after `ms` of silence.
    const send = async (type, x, stamp, ms = 15_000) => {
      const sent = Date.now();
      const a = { type, sent: sent - from };
      answers.push(a);
      const answered = client.send('Input.dispatchTouchEvent', { type, timestamp: stamp, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y: mid }] })
        .then(() => { a.ms = Date.now() - sent; return true; }, (e) => { a.error = String(e.message).slice(0, 120); return true; });
      return Promise.race([answered, sleep(ms).then(() => false)]);
    };
    const clock = () => page.evaluate(() => (performance.timeOrigin + performance.now()) / 1000); // Date.now() is pinned
    // What a person enters: a ticked set and a note, on the exercise shown.
    const enter = (i) => page.evaluate((v) => {
      const box = document.querySelector('.wg-session-strip__box:not([inert])');
      const at = window.WorkoutSessionsState.ui.current;
      if (!box.querySelector('.wg-set:not(.wg-set--done) .wg-set__done')) window.addLocalSet(at);
      const live = () => document.querySelector('.wg-session-strip__box:not([inert])');
      live().querySelector('.wg-set:not(.wg-set--done) .wg-set__done').click();
      document.querySelector('.wg-rest__skip')?.click();
      const note = live().querySelector('.wg-workouts-session-exercise__field--notes input');
      note.value = `note ${v}`;
      note.dispatchEvent(new Event('input', { bubbles: true }));
      note.dispatchEvent(new Event('change', { bubbles: true }));
    }, i);
    const logs = (list) => list.map((l) => ({ name: l.exercise_name, notes: l.notes || '', sets: (l.sets || []).map((s) => [s.weight_kg, s.reps]) }));
    const inMemory = async () => logs(await page.evaluate(() => JSON.parse(JSON.stringify(window.WorkoutSessionsState.logs.map(({ exercise_name, notes, sets }) => ({ exercise_name, notes, sets }))))));
    let entered = null;
    if (t.i < KINDS.length) await ctx.shot(t.kind.split(' ')[0]); // what this kind looks like, once per run

    const devtools = t.kind.endsWith('devtools');
    for (let i = 0; i < SWIPES && !t.hang; i++) {
      if (!bare && !/no-entries|clean/.test(t.kind) && i % 10 === 0) { await enter(i); entered = { swipe: i, at: Date.now() }; await sleep(300); }
      const was = await look();
      const to = was.box === 0 ? 1 : 0;
      from = Date.now();
      answers.length = 0;
      let silent = null;
      if (devtools) {
        const way = to ? [width * 0.8, width * 0.3] : [width * 0.25, width * 0.75];
        const s = await clock();
        let ok = await send('touchStart', way[0], s);
        for (let m = 1; ok && m <= 6; m++) ok = await send('touchMove', way[0] + ((way[1] - way[0]) * m) / 6, s + (m * 15) / 1000);
        if (ok) ok = await send('touchEnd', 0, s + 0.095);
        if (!ok) silent = answers.at(-1).type;
        (t.answerMs ||= []).push(...answers.map((a) => a.ms).filter((ms) => ms !== undefined)); // how busy the page is
      } else {
        const way = to ? [width * 0.85, width * 0.2] : [width * 0.2, width * 0.85];
        if (t.kind.includes('slow')) await shell(`input swipe ${X(way[0])} ${Y(mid)} ${X(way[1])} ${Y(mid)} 1200`);
        else await kernelFlick(X(way[0]), X(way[1]), Y(mid), i + 1);
      }
      t.swipes++;
      await sleep(1200);
      let now = await look();
      for (let w = 0; w < 10 && (now.box === null || now.end === null); w++) { await sleep(500); now = await look(); }
      if (now.box === to) t.changed++;
      else t.other.push([i, now.n - was.n, now.box, now.end, now.moves, now.ms]);
      (t.ms ||= []).push(now.ms);
      const stuck = silent || now.n === was.n || now.end === null || now.box === null;
      if (!stuck && !bare && await page.evaluate(() => !!document.querySelector('.mt-confirm-modal__cancel'))) {
        t.dialogs = (t.dialogs || 0) + 1;
        await page.evaluate(() => document.querySelector('.mt-confirm-modal__cancel').click());
        await sleep(500);
      }
      if (!stuck) continue;
      const seen = await tapSeen();
      if (seen && !silent) { (t.missed ||= []).push([i, now]); continue; } // touches still work: no hang
      await onHang(i, silent, now, seen);
    }
    t.nudged = await page.evaluate(() => window.__nudged);
    // Were they really off? The watcher's record, and the clock on screen (it stands when the tick is off).
    if (!bare) t.state = await page.evaluate(() => [window.__wgQA.memo.strip?.frames ?? null, document.getElementById('workout-session-clock')?.textContent, document.getElementById('wg-qa-ready')?.getAttribute('aria-label') !== window.__reportBefore]);
    if (!t.hang) t.adbTapSeenAtEnd = await tapSeen(); // the control: the same tap on a page that did not hang
    if (PILOT && !t.hang) { await onHang(-1, null, await look(), null); t.rehearsal = t.hang; t.hang = null; }

    async function onHang(i, silent, now, seen) {
      t.hang = { swipe: i, unanswered: silent, answers: answers.map((a) => ({ ...a })), at: now, adbTapSeen: seen, sinceEntry: entered && Date.now() - entered.at, entered: entered?.swipe };
      await probe(t, { bare, page, client, send, clock, look, tapSeen, answers });
      if (!bare) {
        const want = await inMemory();
        const id = await page.evaluate(() => window.WorkoutSessionsState.data.id);
        page = await ctx.launchLocal(); // cold start, the stored session read back
        await sleep(3000);
        const got = logs(await page.evaluate(async (s) => { const d = await window.apiCall(`/api/workout/sessions/details?id=${s}`); return JSON.parse(JSON.stringify(d.logs || d.exercise_logs || d.session?.logs || [])); }, id));
        t.hang.kept = { same: JSON.stringify(want) === JSON.stringify(got), want, got };
      }
    }
  }

  // Touches as the touch screen's own driver reports them: nothing waits for the app, as with a finger.
  async function kernelFlick(x0, x1, y, id) {
    const sx = (x) => Math.round((x * r.touch.maxX) / screen[0]);
    const sy = Math.round((y * r.touch.maxY) / screen[1]);
    // One file per frame (struct input_event, 24 bytes each), so a frame costs one `cat`, not three sendevents (25 ms each).
    const frame = (...evs) => Buffer.concat([...evs, [0, 0, 0]].map(([type, code, value]) => { const b = Buffer.alloc(24); b.writeUInt16LE(type, 16); b.writeUInt16LE(code, 18); b.writeInt32LE(value, 20); return b; }));
    const frames = [frame([3, 47, 0], [3, 57, id], [3, 53, sx(x0)], [3, 54, sy], [3, 58, 1024])];
    for (let m = 1; m <= 7; m++) frames.push(frame([3, 53, sx(x0 + ((x1 - x0) * m) / 7)]));
    frames.push(frame([3, 57, -1]));
    const local = join(ctx.out, 'frames');
    mkdirSync(local, { recursive: true });
    frames.forEach((f, n) => writeFileSync(join(local, `f${n}`), f));
    await sh(['push', `${local}/.`, '/data/local/tmp/gu60/']);
    const out = await shell(frames.map((_, n) => `cat /data/local/tmp/gu60/f${n} > ${dev}`).join('; '));
    if (out) r.kernelSaid ||= out.slice(0, 300);
  }

  async function probe(t, { page, send, clock, look, tapSeen, client }) {
    const h = t.hang;
    const name = join(ctx.out, 'hangs', `start${t.i}`);
    const frames = () => page.evaluate(() => new Promise((yes) => { let n = 0; const f = () => { n++; requestAnimationFrame(f); }; requestAnimationFrame(f); setTimeout(() => yes(n), 1000); }));
    h.framesPerSecond = await frames();
    writeFileSync(`${name}-logcat.txt`, await sh(['logcat', '-d', '-t', '1500']));
    writeFileSync(`${name}-dumpsys-input.txt`, await sh(['shell', 'dumpsys', 'input']));
    await device.screenshot({ path: `${name}.png` }).catch(() => {});
    const pids = (await shell(`ps -A -o PID,NAME | grep -E '${ctx.pkg}|webview'`)).split('\n').map((l) => l.trim().split(/\s+/)[0]);
    let stacks = '';
    for (const p of pids) stacks += await sh(['shell', 'debuggerd', '-b', p], 20_000);
    writeFileSync(`${name}-stacks.txt`, stacks);
    // Is it only a sequence the tool never ended? End it, then cancel it, then let go of DevTools' touches.
    h.steps = [];
    const step = async (what, fn) => { const s = { what }; h.steps.push(s); try { s.result = await fn(); s.tap = await tapSeen(); s.frames = await frames(); s.at = await look(); } catch (e) { s.error = String(e?.message || e).slice(0, 160); } };
    if (t.kind.endsWith('devtools')) {
      await step('touchEnd', async () => send('touchEnd', 0, await clock(), 5000));
      await step('touchCancel', async () => send('touchCancel', 0, await clock(), 5000));
      await step('DevTools session closed', async () => { await client.detach(); });
    }
    await step('30 s later', () => sleep(30_000));
    await step('strip moved by script', () => page.evaluate(async () => { const s = document.querySelector(window.__wgQA?.foodDay?.() ? '#food-days' : '#strip, .wg-session-strip'); s.scrollLeft = 0; await new Promise((y) => setTimeout(y, 500)); return s.scrollLeft; }));
    await step('left the app and came back', async () => { await shell('input keyevent KEYCODE_HOME'); await sleep(2000); await shell(`am start -W -n ${ctx.pkg}/com.example.medtracker.MainActivity`); await sleep(2000); });
  }
}
