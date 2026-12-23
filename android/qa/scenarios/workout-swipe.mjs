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

  await ctx.waitFor({ clazz: 'android.webkit.WebView' }); // the launcher's ANR dialog would take every touch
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
      const g = { ms: null, moves: 0, dx: 0, at: [] };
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

  await check('b. quick flick ×10: exactly one exercise each', async () => {
    const landed = [];
    r.flicks = [];
    for (let i = 0; i < 5; i++) {
      for (const way of [left, right]) {
        await go(1);
        await shell(swipeCmd(...way, 90));
        landed.push((await settled()).box);
        r.flicks.push({ box: landed.at(-1), trace: await trace(1) });
      }
    }
    if (String(landed) !== String([2, 0, 2, 0, 2, 0, 2, 0, 2, 0])) throw new Error(`landed on ${landed}`);
    return { landed };
  });

  await check('c. two flicks in a row ×5: two forward', async () => {
    const landed = [];
    for (let i = 0; i < 5; i++) {
      await go(0);
      await shell(`${swipeCmd(...left, 90)}; ${swipeCmd(...left, 90)}`);
      const s = await settled();
      landed.push({ box: s.box, current: s.current, gapMs: s.strip.touches.at(-1), trace: await trace(2) });
    }
    if (landed.some((l) => l.box !== 2 || l.current !== 2)) throw new Error(JSON.stringify(landed));
    return { landed };
  });

  // The same flicks sent to the engine with exact timestamps: `input swipe` stretches on a slow
  // emulator, and a finger that stops before it lifts is not a flick.
  await check('b2/c2. flicks with exact timing: one each, two in a row go two', async () => {
    const cdp = await page.context().newCDPSession(page);
    const flick = async (t0) => {
      const point = (i) => [{ x: left[0] + ((left[1] - left[0]) * i) / 6, y: mid }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(0), timestamp: t0 });
      for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(i), timestamp: t0 + i * 0.015 });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: t0 + 0.095 });
    };
    r.exact = [];
    for (const n of [1, 1, 1, 1, 1, 2, 2, 2, 2, 2]) {
      await go(0);
      for (let i = 0; i < n; i++) { await flick(Date.now() / 1000); if (i + 1 < n) await sleep(200); }
      r.exact.push({ flicks: n, box: (await settled()).box, trace: await trace(n) });
    }
    const landed = r.exact.map((e) => `${e.flicks}>${e.box}`);
    if (r.exact.some((e) => e.box !== e.flicks)) throw new Error(`flicks>landed ${landed}`);
    return { landed };
  });

  await check('f. scrolled down in the tall exercise: the next one starts at its top', async () => {
    await go(1);
    for (let i = 0; i < 3; i++) await shell(swipeCmd(width / 2, width / 2, 300, mid * 1.4, mid * 0.5));
    const down = await settled();
    if (down.box !== 1 || down.top < 100) throw new Error(`no vertical scroll: ${JSON.stringify({ ...down, strip: undefined })}`);
    await ctx.stableShot('f-scrolled');
    await shell(swipeCmd(...left, 200));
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
        await shell(swipeCmd(t.x, t.x - width * 0.6, ms, t.y)); // starts on the tick
        const a = await settled();
        expectAt(a, 1, sets, `${from}, ${ms} ms, from the tick`);
        await go(2);
        const u = await centre(sel);
        await shell(swipeCmd(u.x - width * 0.6, u.x, ms, u.y)); // over the cells, ends on the tick
        const b = await settled();
        expectAt(b, 1, sets, `${from}, ${ms} ms, onto the tick`);
        landed.push([from, ms, a.box, b.box]);
      }
    }
    return { landed };
  });

  await check('notes: typed, then swiped away, are kept', async () => {
    await go(2);
    await ctx.tapElement(page, `${LIVE} .wg-workouts-session-exercise__field--notes input`);
    await sleep(2500);
    await shell('input text swipenote');
    await sleep(1000);
    const view = await page.evaluate(() => { const b = document.querySelector('.wg-session-strip').getBoundingClientRect(); return b.top + b.height / 3; });
    await shell(swipeCmd(...right, 200, view));
    const s = await settled();
    const notes = await page.evaluate(() => window.WorkoutSessionsState.logs.map((l) => l.notes || ''));
    await ctx.stableShot('notes-next');
    if (await ctx.imeShown()) await shell('input keyevent KEYCODE_BACK');
    if (s.box !== 1 || s.current !== 1 || String(notes) !== ',,swipenote') throw new Error(JSON.stringify({ box: s.box, current: s.current, notes }));
    return { notes };
  });

  await check('accessibility tree at rest: one exercise', async () => {
    await go(1);
    // The engine's own tree: uiautomator waits for an idle screen, and the session's clock ticks.
    const cdp = await page.context().newCDPSession(page);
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
    await shell(`${swipeCmd(...left, 90)}; sleep 0.7; input tap ${X(t.x)} ${Y(t.y)}`);
    const s = await settled();
    await ctx.stableShot('h-ticked');
    if (s.box !== 2 || s.sets[2] !== before[2] + 1 || !s.rest) throw new Error(JSON.stringify({ ...s, strip: undefined }));
    return { sets: s.sets, rest: s.rest, tapAfterMs: s.strip.touches.at(-1) };
  });

  ctx.log('workoutSwipe', JSON.stringify(r, null, 2));
  if (failed.length) throw new Error(failed.join(' | '));
}
