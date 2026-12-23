// Swiping between a session's exercises with a real finger (bd med-gvp5): the strip is a native
// scroll-snap scroller, so only a device shows where a flick lands, what the vertical scroll and the
// system's Back gesture do to it, and that a swipe over a set row ticks nothing. Local mode, scene
// flow-workout-swipe (tests/visual/driver.js swipeSession): three exercises, the second taller than
// the screen, then "What's next?" (box 3). Every check runs even when one fails; the scenario fails
// at the end. results.workoutSwipe: what each check saw, plus the engine (WebView 113 has no scrollend).
export const retry = false; // a flaky landing is the finding

export default async function workoutSwipe(ctx) {
  const { shell, sleep, device } = ctx;
  const r = (ctx.results.workoutSwipe = { checks: {} });
  const failed = [];

  await shell('cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural');
  const page = await ctx.step('launch: a running session of three exercises', () => ctx.launchLocal('flow-workout-swipe'));
  await sleep(3000);
  r.engine = await page.evaluate(() => ({ ua: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0], scrollend: 'onscrollend' in window }));
  r.navigationMode = await shell('settings get secure navigation_mode'); // 2 = gestures

  // The emulator's launcher hangs, and its "isn't responding" dialog would take every touch: no new
  // one, and stopping the launcher closes the one that is up (ctx.waitFor missed it, run 51215209953).
  await shell('settings put global hide_error_dialogs 1');
  await shell('am force-stop com.google.android.apps.nexuslauncher');
  await ctx.waitFor({ clazz: 'android.webkit.WebView' });
  const { bounds } = await device.info({ clazz: 'android.webkit.WebView' });
  const width = await page.evaluate(() => innerWidth);
  const k = bounds.width / width; // device px per CSS px
  const X = (css) => Math.round(bounds.x + css * k);
  const Y = (css) => Math.round(bounds.y + css * k);
  const mid = Math.round((await page.evaluate(() => innerHeight)) / 2);
  const state = () => page.evaluate(() => window.__wgQA.session());
  const swipeCmd = (x0, x1, ms, y0 = mid, y1 = y0) => `input swipe ${X(x0)} ${Y(y0)} ${X(x1)} ${Y(y1)} ${ms}`;
  const left = [width * 0.8, width * 0.3];
  const right = [width * 0.25, width * 0.75];
  const sessionId = await page.evaluate(() => window.WorkoutSessionsState.data.id);
  const centre = (sel) => page.evaluate((s) => {
    const b = document.querySelector(s).getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }, sel);
  const LIVE = '.wg-session-strip__box:not([inert])';
  const PENDING = `${LIVE} .wg-set:not(.wg-set--done) .wg-set__done`;
  const settled = async () => {
    let last = '';
    for (let i = 0; i < 40; i++) {
      await sleep(400);
      const s = await state();
      const now = JSON.stringify([s?.open, s?.box, s?.current, s?.top]);
      if (now === last && (!s?.open || s.box !== null)) return s;
      last = now;
    }
    return state();
  };
  // Back to exercise `n` with the footer's own buttons, reopening a minimised session first.
  const go = async (n) => {
    if (!(await ctx.inForeground())) throw new Error('the app is not in the foreground');
    await page.evaluate(async ([id, want]) => {
      if (!window.__wgQA.session()?.open) await window.showWorkoutSessionModal(id);
      for (let i = 0; i < 5 && window.__wgQA.session().current !== want; i++) {
        const dir = window.__wgQA.session().current < want ? 'next' : 'prev';
        document.querySelector(`.wg-workouts-session-actions__${dir}`).click();
      }
    }, [sessionId, n]);
    const s = await settled();
    if (s.current !== n || s.box !== n) throw new Error(`could not stand on exercise ${n}: ${JSON.stringify(s)}`);
    return s;
  };
  const check = async (name, fn) => {
    try {
      await ctx.step(name, async () => {
        const blank = (await state())?.strip.blank ?? 0;
        const seen = await fn();
        r.checks[name] = { ...seen, emptyFrames: ((await state())?.strip.blank ?? 0) - blank };
        if (r.checks[name].emptyFrames) throw new Error(`${r.checks[name].emptyFrames} frames showed an empty exercise`);
      });
    } catch (e) {
      failed.push(`${name}: ${String(e?.message || e).split('\n')[0]}`);
      r.checks[name] = { ...r.checks[name], error: String(e?.message || e).split('\n')[0], state: await state().catch(() => null) };
      await ctx.shot(`failed-${failed.length}`);
    }
  };
  // At rest: that exercise, the only one with content and the only one not inert, nothing logged.
  const expectAt = (s, n, sets, what) => {
    const ok = s.open && s.current === n && s.box === n && String(s.filled) === String([n]) && String(s.live) === String([n]);
    if (!ok) throw new Error(`${what}: expected exercise ${n} alone, got ${JSON.stringify({ ...s, strip: undefined })}`);
    if (String(s.sets) !== String(sets) || s.rest || s.prompt) throw new Error(`${what}: sets ${s.sets}, rest ${s.rest}, prompt ${s.prompt}`);
  };
  const sets = (await state()).sets;
  await ctx.stableShot('open');

  // What each touch was for the page: its real length, and where the scroller stood from the touch on.
  await page.evaluate(() => {
    const all = (window.__swipeTrace = []);
    const scroller = () => document.querySelector('#qa-control') || document.querySelector('.wg-session-strip');
    addEventListener('touchstart', (e) => {
      const g = { ms: null, moves: 0, dx: 0, frames: 0, longestFrame: 0, at: [] };
      let last = null;
      const x = e.touches[0].clientX;
      const t = e.timeStamp;
      all.push(g);
      const on = { passive: true, capture: true };
      const move = (m) => { g.moves++; g.dx = Math.round(m.changedTouches[0].clientX - x); };
      const end = (m) => {
        g.ms = Math.round(m.timeStamp - t);
        g.end = m.type;
        g.dx = Math.round(m.changedTouches[0].clientX - x);
        removeEventListener('touchmove', move, on);
        removeEventListener('touchend', end, on);
        removeEventListener('touchcancel', end, on);
      };
      addEventListener('touchmove', move, on);
      addEventListener('touchend', end, on);
      addEventListener('touchcancel', end, on);
      const sample = () => {
        const s = scroller();
        const now = Math.round(performance.now() - t);
        const pos = s && s.clientWidth ? +(s.scrollLeft / s.clientWidth).toFixed(2) : null;
        g.frames++;
        if (last !== null) g.longestFrame = Math.max(g.longestFrame, now - last);
        last = now;
        if (g.at.at(-1)?.[1] !== pos) g.at.push([now, pos]);
        if (now < 1500 && all.at(-1) === g) requestAnimationFrame(sample);
      };
      sample();
    }, { passive: true, capture: true });
  });
  const trace = (n) => page.evaluate((k) => window.__swipeTrace.slice(-k), n);

  // The same flicks on a bare scroll-snap scroller whose content never changes: what fails here is
  // the injected input, what fails only on the strip is the strip.
  await check('control: the same flicks on a bare snap scroller', async () => {
    const seen = { single: [], double: [] };
    await page.evaluate(() => {
      const c = document.createElement('div');
      c.id = 'qa-control';
      c.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;overflow-x:auto;scroll-snap-type:x mandatory;background:gray';
      for (let i = 0; i < 4; i++) { // through the CSSOM: the page's CSP drops style attributes in markup
        const b = document.createElement('div');
        b.style.cssText = 'flex:0 0 100%;scroll-snap-align:start;scroll-snap-stop:always';
        c.append(b);
      }
      document.body.append(c);
    });
    const at = (n) => page.evaluate((k) => { const c = document.querySelector('#qa-control'); if (k !== null) c.scrollLeft = k * c.clientWidth; return c.scrollLeft / c.clientWidth; }, n);
    try {
      if (Math.round(await at(1)) !== 1) throw new Error('the control scroller does not scroll');
      for (let i = 0; i < 5; i++) {
        await at(1);
        await sleep(500);
        await shell(swipeCmd(...left, 90));
        await sleep(2500);
        seen.single.push({ box: Math.round(await at(null)), trace: await trace(1) });
        await at(0);
        await sleep(500);
        await shell(`${swipeCmd(...left, 90)}; ${swipeCmd(...left, 90)}`);
        await sleep(2500);
        seen.double.push({ box: Math.round(await at(null)), trace: await trace(2) });
      }
    } finally {
      await page.evaluate(() => document.querySelector('#qa-control').remove()); // it covers the app
    }
    return seen;
  });

  await check('a. slow swipe: one forward, one back', async () => {
    await go(0);
    await shell(swipeCmd(width * 0.85, width * 0.2, 1200)); // no momentum: past the middle goes on
    expectAt(await settled(), 1, sets, 'forward');
    await ctx.stableShot('a-forward');
    await shell(swipeCmd(width * 0.2, width * 0.85, 1200));
    expectAt(await settled(), 0, sets, 'back');
    return { ok: true };
  });

  await check('a2. held between two exercises: both shown, the neighbour inert', async () => {
    await go(0);
    const y = Y(mid);
    await shell(`input motionevent DOWN ${X(width * 0.8)} ${y}`);
    for (let i = 1; i <= 8; i++) await shell(`input motionevent MOVE ${X(width * (0.8 - i * 0.05))} ${y}`);
    await sleep(600);
    const held = await state();
    await ctx.stableShot('a2-held');
    await shell(`input motionevent UP ${X(width * 0.4)} ${y}`);
    const after = await settled();
    if (String(held.filled) !== '0,1' || String(held.live) !== '0') throw new Error(`held: ${JSON.stringify({ ...held, strip: undefined })}`);
    expectAt(after, after.box, sets, 'released');
    return { held: { filled: held.filled, live: held.live, box: held.box }, landed: after.box };
  });

  // `input swipe` waits for the app to take each event, so on this emulator a busy page stretches a
  // 90 ms flick to 200 ms and it lifts at a standstill: two in a row fail on the bare control scroller
  // too. A finger does not wait. So these are recorded only, and the checks below send the engine the
  // same touches with the timestamps a finger would have.
  await check('adb flicks on the strip (recorded, compare with control)', async () => {
    const seen = { single: [], double: [] };
    for (let i = 0; i < 5; i++) {
      await go(1);
      await shell(swipeCmd(...left, 90));
      seen.single.push({ box: (await settled()).box, trace: await trace(1) });
      await go(0);
      await shell(`${swipeCmd(...left, 90)}; ${swipeCmd(...left, 90)}`);
      seen.double.push({ box: (await settled()).box, trace: await trace(2) });
    }
    return seen;
  });

  const cdp = await page.context().newCDPSession(page);
  const touch = (type, x, y, timestamp) => cdp.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const flick = async (x0, x1, ms, y = mid) => {
    const n = Math.max(6, Math.round(ms / 16));
    const t0 = Date.now() / 1000;
    await touch('touchStart', x0, y, t0);
    for (let i = 1; i <= n; i++) {
      if (ms > 100) await sleep(ms / n);
      await touch('touchMove', x0 + ((x1 - x0) * i) / n, y, t0 + (i * ms) / n / 1000);
    }
    await touch('touchEnd', x1, y, t0 + (ms + 5) / 1000);
  };

  await check('b. quick flick ×10: exactly one exercise each', async () => {
    const landed = [];
    r.flicks = [];
    for (let i = 0; i < 5; i++) {
      for (const way of [left, right]) {
        await go(1);
        await flick(...way, 90);
        landed.push((await settled()).box);
        r.flicks.push({ box: landed.at(-1), trace: await trace(1) });
      }
    }
    if (String(landed) !== String([2, 0, 2, 0, 2, 0, 2, 0, 2, 0])) throw new Error(`landed on ${landed}`);
    return { landed };
  });

  await check('c. two flicks in a row: two forward', async () => {
    const landed = [];
    for (const pause of [50, 50, 200, 200, 400, 400, 700, 700]) {
      await go(0);
      await flick(...left, 90);
      await sleep(pause);
      await flick(...left, 90);
      const s = await settled();
      landed.push({ box: s.box, current: s.current, gapMs: s.strip.touches.at(-1), trace: await trace(2) });
    }
    r.twoFlicks = landed;
    if (landed.some((l) => l.box !== 2 || l.current !== 2)) throw new Error(`landed on ${landed.map((l) => `${l.box} after ${l.gapMs} ms`)}`);
    return { landed: landed.map((l) => [l.gapMs, l.box]) };
  });

  await check('f. scrolled down in the tall exercise: the next one starts at its top', async () => {
    await go(1);
    for (let i = 0; i < 3; i++) await shell(swipeCmd(width / 2, width / 2, 300, mid * 1.4, mid * 0.5));
    const down = await settled();
    if (down.box !== 1 || down.top < 100) throw new Error(`no vertical scroll: ${JSON.stringify({ ...down, strip: undefined })}`);
    await ctx.stableShot('f-scrolled');
    await flick(...left, 200);
    const s = await settled();
    expectAt(s, 2, sets, 'after the scroll');
    if (s.top !== 0) throw new Error(`the next exercise starts at ${s.top}`);
    await ctx.stableShot('f-next');
    return { scrolledTo: down.top, room: down.room, nextTop: s.top };
  });

  await check('g. swipes across a set row, from and onto the tick: nothing ticked', async () => {
    const landed = [];
    for (const from of ['pending', 'done']) {
      const sel = from === 'pending' ? PENDING : `${LIVE} .wg-set--done .wg-set__done`;
      for (const ms of [90, 400]) {
        await go(0);
        const t = await centre(sel);
        await flick(t.x, t.x - width * 0.6, ms, t.y); // starts on the tick
        const a = await settled();
        expectAt(a, 1, sets, `${from}, ${ms} ms, from the tick`);
        await go(2);
        const u = await centre(sel);
        await flick(u.x - width * 0.6, u.x, ms, u.y); // over the cells, ends on the tick
        const b = await settled();
        expectAt(b, 1, sets, `${from}, ${ms} ms, onto the tick`);
        landed.push([from, ms, a.box, b.box]);
      }
    }
    return { landed };
  });

  await check('notes: typed, then swiped away, are kept', async () => {
    r.notes = [];
    let want = '';
    for (const [how, typed, hideKeyboard, slow] of [
      ['keyboard open, nothing typed', '', false, false],
      ['keyboard open, typed', 'swipenote', false, false],
      ['typed, keyboard hidden, field focused', 'b', true, false],
      ['keyboard open, typed, slow adb drag', 'c', false, true],
    ]) {
      await go(2);
      await ctx.tapElement(page, `${LIVE} .wg-workouts-session-exercise__field--notes input`);
      await sleep(2500);
      const ime = await ctx.imeShown();
      if (typed) await shell(`input keyevent KEYCODE_MOVE_END; input text ${typed}`);
      want += typed;
      if (hideKeyboard) await shell('input keyevent KEYCODE_BACK');
      await sleep(1500);
      const before = await page.evaluate((x) => {
        const b = document.querySelector('.wg-session-strip').getBoundingClientRect();
        const y = b.top + b.height / 3;
        const v = visualViewport;
        const hit = document.elementFromPoint(x, y);
        return { y, hit: `${hit?.tagName}.${hit?.className}`, focus: document.activeElement?.tagName, inner: innerHeight, visual: [v.width, v.height, v.offsetLeft, v.offsetTop, v.scale].map(Math.round) };
      }, right[0]);
      if (slow) await shell(swipeCmd(width * 0.2, width * 0.85, 1200, before.y));
      else await flick(...right, 200, before.y);
      const s = await settled();
      const notes = await page.evaluate(() => window.WorkoutSessionsState.logs.map((l) => l.notes || ''));
      r.notes.push({ how, ime, ...before, box: s?.box, current: s?.current, notes, ok: s?.box === 1 && s?.current === 1 && notes[2] === want, trace: await trace(1) });
      await ctx.stableShot(`notes-${r.notes.length}`);
      if (await ctx.imeShown()) await shell('input keyevent KEYCODE_BACK');
    }
    const bad = r.notes.filter((n) => !n.ok);
    if (bad.length) throw new Error(bad.map((n) => `${n.how}: box ${n.box}, notes ${n.notes}`).join('; '));
    return { ok: r.notes.length };
  });

  // Diagnosis: what stops the swipe while the keyboard is open, the page or the WebView. Each row
  // changes one thing, through the CSSOM, and puts it back.
  await check('keyboard probe (recorded)', async () => {
    r.keyboardProbe = [];
    const BOX = '.wg-session-strip__box:not([inert])';
    for (const [how, sel, prop, value, way, vertical] of [
      ['as it is, back', null, '', '', right],
      ['as it is, forward', null, '', '', left],
      ['as it is, vertical in the card', null, '', '', right, true],
      ['body touch-action auto', 'body', 'touch-action', 'auto', right],
      ['strip touch-action pan-x pan-y', '.wg-session-strip', 'touch-action', 'pan-x pan-y', right],
      ['card does not scroll vertically', BOX, 'overflow-y', 'hidden', right],
      ['strip without snap', '.wg-session-strip', 'scroll-snap-type', 'none', right],
      ['strip snap proximity', '.wg-session-strip', 'scroll-snap-type', 'x proximity', right],
      ['boxes snap-stop normal', '.wg-session-strip__box', 'scroll-snap-stop', 'normal', right],
      ['boxes overflow-x auto', '.wg-session-strip__box', 'overflow-x', 'auto', right],
      ['strip overscroll-behavior auto', '.wg-session-strip', 'overscroll-behavior-x', 'auto', right],
      ['card scrolled to its top', BOX, 'top', '', right],
      ['bare scroller on the body', 'body', 'control', '', left],
      ['bare scroller in the session', '#workout-session-modal', 'control', '', left],
    ]) {
      await go(2);
      await ctx.tapElement(page, `${LIVE} .wg-workouts-session-exercise__field--notes input`);
      await sleep(3000);
      const y = await page.evaluate(([s, p, v]) => {
        if (p === 'control') {
          const c = document.createElement('div');
          c.id = 'qa-control';
          c.style.cssText = 'position:fixed;top:0;left:0;right:0;height:50vh;z-index:99999;display:flex;overflow-x:auto;scroll-snap-type:x mandatory;background:gray';
          for (let i = 0; i < 4; i++) { const b = document.createElement('div'); b.style.cssText = 'flex:0 0 100%;scroll-snap-align:start;scroll-snap-stop:always'; c.append(b); }
          document.querySelector(s).append(c);
        } else if (p === 'top') document.querySelector(s).scrollTop = 0;
        else if (s) document.querySelectorAll(s).forEach((e) => e.style.setProperty(p, v, 'important'));
        const b = document.querySelector('.wg-session-strip').getBoundingClientRect();
        return b.top + b.height / 3;
      }, [sel, prop, value]);
      const at = () => page.evaluate((b) => { const s = document.querySelector('#qa-control') || document.querySelector('.wg-session-strip'); return { x: +(s.scrollLeft / s.clientWidth).toFixed(2), top: Math.round(document.querySelector(b)?.scrollTop ?? -1), focus: document.activeElement?.tagName, inner: innerHeight }; }, BOX);
      const from = await at();
      const ime = await ctx.imeShown();
      if (vertical) await shell(swipeCmd(width / 2, width / 2, 400, y * 0.7, y * 1.4)); // the card stands at its end: pull it down
      else await flick(...way, 200, y);
      await sleep(2500);
      const to = await at();
      r.keyboardProbe.push({ how, ime, from, to, moved: vertical ? from.top !== to.top : from.x !== to.x, max: Math.max(...(await trace(1))[0].at.map((p) => Math.abs(p[1] - from.x))) });
      await page.evaluate(([s, p, b]) => { if (p === 'control') document.querySelector('#qa-control').remove(); else if (s) document.querySelectorAll(s === b ? '.wg-session-strip__box' : s).forEach((e) => e.style.removeProperty(p)); }, [sel, prop, BOX]);
      if (await ctx.imeShown()) await shell('input keyevent KEYCODE_BACK');
      await sleep(800);
    }
    return { rows: r.keyboardProbe.length };
  });

  await check('accessibility tree at rest: one exercise', async () => {
    await go(1);
    // The engine's own tree: uiautomator waits for an idle screen, and the session's clock ticks.
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const names = ['Swipe one', 'Swipe two', 'Swipe three'].filter((n) => nodes.some((x) => !x.ignored && x.name?.value === n));
    if (String(names) !== 'Swipe two') throw new Error(`exposed: ${JSON.stringify(names)}`);
    return { names };
  });

  // Gesture navigation: the system takes a drag that starts at either edge. On the second exercise,
  // so a swipe that changed the exercise as well would show.
  const edge = async (x0, x1, ms) => {
    await go(1);
    const before = await state();
    await shell(swipeCmd(x0, x1, ms));
    await sleep(1500);
    if (!(await ctx.inForeground())) return { left: 'app' };
    const s = await settled();
    return { minimised: !s.open, current: s.current, stepped: s.current !== before.current };
  };
  await check('e. Back from both edges minimises and changes no exercise', async () => {
    const fromLeft = await edge(1, width * 0.5, 250);
    await ctx.stableShot('e-left');
    const fromRight = await edge(width - 1, width * 0.5, 250);
    await ctx.stableShot('e-right');
    r.back = { fromLeft, fromRight };
    for (const [n, b] of Object.entries(r.back)) if (!b.minimised || b.stepped) throw new Error(`${n}: ${JSON.stringify(b)}`);
    return r.back;
  });

  await check('e2. where a left swipe near the right edge becomes Back (measured)', async () => {
    r.rightEdge = [];
    for (const ms of [90, 250]) {
      for (const dp of [4, 12, 20, 24, 28, 32, 40, 56]) {
        const s = await edge(width - dp, width * 0.35, ms);
        r.rightEdge.push({ dp, ms, result: s.left ? 'left the app' : s.minimised ? 'back' : s.stepped ? 'next exercise' : 'nothing', both: !!(s.minimised && s.stepped) });
      }
    }
    const both = r.rightEdge.filter((e) => e.both);
    if (both.length) throw new Error(`Back and a step together: ${JSON.stringify(both)}`);
    return { rightEdge: r.rightEdge };
  });

  // Last: it logs a set.
  await check('h. a tap on the tick right after a swipe ticks it', async () => {
    await go(2);
    const t = await centre(PENDING);
    await go(1);
    const before = (await state()).sets;
    await flick(...left, 90);
    await page.waitForFunction(() => { const s = document.querySelector('.wg-session-strip'); return Math.abs(s.scrollLeft - s.children[2].offsetLeft) <= 1; }, null, { timeout: 10_000 });
    // Known limit: without scrollend the card takes no tap for 100 ms after it stops (the strip's
    // quiet time). 150 ms is still faster than a finger reacts to seeing it stop.
    await sleep(150);
    const now = Date.now() / 1000;
    await touch('touchStart', t.x, t.y, now);
    await touch('touchEnd', t.x, t.y, now + 0.05);
    const s = await settled();
    await ctx.stableShot('h-ticked');
    const [swipe] = await trace(2);
    const seen = { sets: s.sets, rest: s.rest, stoodAtMs: swipe.at.at(-1)[0], tapAtMs: s.strip.touches.at(-1) };
    if (s.box !== 2 || s.sets[2] !== before[2] + 1 || !s.rest) throw new Error(JSON.stringify({ ...seen, box: s.box }));
    return seen;
  });

  ctx.log('workoutSwipe', JSON.stringify(r, null, 2));
  if (failed.length) throw new Error(failed.join(' | '));
}
