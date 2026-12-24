// Swiping between a session's exercises with a real finger (bd med-gvp5): the strip is a native
// scroll-snap scroller, so only a device shows where a flick lands, what the vertical scroll and the
// system's Back gesture do to it, and that a swipe over a set row ticks nothing. Local mode, scene
// flow-workout-swipe (tests/visual/driver.js swipeSession): three exercises, the second taller than
// the screen, then "What's next?" (box 3). Every check runs even when one fails; the scenario fails
// at the end. results.workoutSwipe: what each check saw, `sets` = all done sets before and after
// every check, plus the engine (WebView 113 has no scrollend).
import { execFile } from 'node:child_process';

export const retry = false; // a flaky landing is the finding
const LIMIT_MS = 35 * 60_000; // a full run took under 12 min before checks j and k grew; run 51220109027 hung until the job's 60

export default async function workoutSwipe(ctx) {
  const r = (ctx.results.workoutSwipe = { checks: {}, sets: {}, resets: [] });
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('time limit')), LIMIT_MS); });
  try {
    await Promise.race([swipes(ctx, r), limit]);
  } catch (e) {
    if (e.message !== 'time limit') throw e;
    // Who hung: the page, Playwright's device channel, or the emulator itself?
    const answers = (p) => Promise.race([p.then(() => 'answers', (x) => `error: ${x.message}`), ctx.sleep(10_000).then(() => 'silent')]);
    const adb = new Promise((yes, no) => { execFile('adb', ['shell', 'dumpsys', 'activity', 'processes'], { timeout: 9000, maxBuffer: 1e8 }, (x) => (x ? no(x) : yes())); });
    r.hung = { in: r.now, page: r.page ? await answers(r.page.evaluate(() => 1)) : 'not open', playwrightShell: await answers(ctx.shell('true')), adb: await answers(adb) };
    delete r.page;
    ctx.log('workoutSwipe HUNG', JSON.stringify(r, null, 2));
    process.exit(1); // the runner's own screenshot could hang too; run.sh still saves logcat
  } finally {
    clearTimeout(timer);
  }
}

async function swipes(ctx, r) {
  const { shell, sleep, device } = ctx;
  const failed = [];

  await shell('cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural');
  const page = await ctx.step('launch: a running session of three exercises', () => ctx.launchLocal('flow-workout-swipe'));
  Object.defineProperty(r, 'page', { value: page, configurable: true }); // not enumerable: stays out of the summary
  await sleep(3000);
  r.engine = await page.evaluate(() => ({ ua: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0], scrollend: 'onscrollend' in window }));
  r.navigationMode = await shell('settings get secure navigation_mode'); // 2 = gestures

  // The emulator's launcher hangs, and its "isn't responding" dialog would take every touch. Stopping
  // the launcher closes it; ctx.waitFor missed it (run 51215209953).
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
  const NOTES = `${LIVE} .wg-workouts-session-exercise__field--notes input`;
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
      // Also when the exercise is current but not on screen: a failed check must not fail the next.
      for (let i = 0; i < 6 && (window.__wgQA.session().current !== want || window.__wgQA.session().box === null); i++) {
        const dir = window.__wgQA.session().current < want || window.__wgQA.session().current === 0 ? 'next' : 'prev';
        document.querySelector(`.wg-workouts-session-actions__${dir}`).click();
      }
    }, [sessionId, n]);
    const s = await settled();
    if (s.current !== n || s.box !== n) throw new Error(`could not stand on exercise ${n}: ${JSON.stringify(s)}`);
    return s;
  };
  const { done } = await state();
  let sets; // the done sets' counts when the running check began
  // Whatever the check before left behind: the keyboard, the app in the background, a page that stands
  // between two exercises. Recorded, so a page that needed it shows.
  const reset = async () => {
    if (await ctx.imeShown()) await shell('input keyevent KEYCODE_BACK');
    if (!(await ctx.inForeground())) await shell(`am start -W -n ${ctx.pkg}/com.example.medtracker.MainActivity`);
    const s = await settled();
    if (s?.open && s.box === null) r.resets.push({ before: r.now, current: s.current });
    await go(0);
  };
  // `ticked`: the exercise whose tick the check taps once; everywhere else no done set may change.
  // 'any': the check compares every tap itself.
  const check = async (name, fn, ticked = null) => {
    r.now = name;
    ctx.log('check', name);
    const problems = [];
    let seen = {};
    try { await reset(); } catch (e) { problems.push(`before the check: ${String(e?.message || e).split('\n')[0]}`); }
    const from = await state();
    sets = from.sets;
    try {
      await ctx.step(name, async () => {
        try { if (!problems.length) seen = await fn(); } catch (e) { problems.push(String(e?.message || e).split('\n')[0]); }
        const to = await state();
        const emptyFrames = to.strip.blank - from.strip.blank;
        if (emptyFrames) problems.push(`${emptyFrames} frames showed an empty exercise`);
        const ticks = to.strip.ticks.slice(from.strip.ticks.length);
        const unchanged = to.done.every((d, i) => i === ticked || d === from.done[i]);
        r.sets[name] = { before: from.done, after: to.done, ticks, asExpected: ticked === 'any' ? !problems.length : unchanged && ticks.length === (ticked === null ? 0 : 1) };
        if (!r.sets[name].asExpected) problems.push(`DONE SETS: ${JSON.stringify(r.sets[name])}, last touches ${JSON.stringify(await trace(3))}`);
        r.checks[name] = { ...seen, emptyFrames, ...(problems.length && { problems, state: to }) };
        if (problems.length) throw new Error(problems.join('; '));
      });
    } catch (e) {
      failed.push(`${name}: ${String(e?.message || e).split('\n')[0]}`);
      await ctx.shot(`failed-${failed.length}`);
    }
  };
  // At rest: that exercise, the only one with content and the only one not inert, nothing logged.
  const expectAt = (s, n, what) => {
    const ok = s.open && s.current === n && s.box === n && String(s.filled) === String([n]) && String(s.live) === String([n]);
    if (!ok) throw new Error(`${what}: expected exercise ${n} alone, got ${JSON.stringify({ ...s, strip: undefined })}`);
    if (String(s.sets) !== String(sets) || s.rest || s.prompt) throw new Error(`${what}: sets ${s.sets}, rest ${s.rest}, prompt ${s.prompt}`);
  };
  await ctx.stableShot('open');

  // What each touch was for the page (driver.js traceTouches).
  const trace = (n) => page.evaluate((c) => window.__swipeTrace.slice(-c), n);

  await check('a. slow swipe: one forward, one back', async () => {
    await go(0);
    await shell(swipeCmd(width * 0.85, width * 0.2, 1200)); // no momentum: past the middle goes on
    expectAt(await settled(), 1, 'forward');
    await ctx.stableShot('a-forward');
    await shell(swipeCmd(width * 0.2, width * 0.85, 1200));
    expectAt(await settled(), 0, 'back');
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
    expectAt(after, after.box, 'released');
    return { held: { filled: held.filled, live: held.live, box: held.box }, landed: after.box };
  });

  // `input swipe` waits for the app to take each event, so on this emulator a busy page stretches a
  // 90 ms flick to 200 ms and it lifts at a standstill. A finger does not wait, so which exercise these
  // land on is recorded only, and the checks below send the engine the same touches with a finger's
  // timestamps. But each must land on one: `null` is a page left between two, which the next go() would
  // free with a button before anyone saw it (run 51296613034: 8 of 10 null, and the check passed).
  // Kept for the done sets too: a done set was lost twice before a tap on a moving card was ignored, once
  // while the script flicked like this (run 51197818583) and once in check h (run 51200750827).
  await check('adb flicks: at rest on a whole exercise, no done set changes (which one is recorded)', async () => {
    const landed = { single: [], double: [], fromWeight: [] };
    const toolTaps = (r.toolTaps = []);
    const flicks = async (way, n, y = mid) => {
      const was = await state();
      const first = await page.evaluate(() => window.__swipeTrace.length);
      const queue = await shell(`${`${swipeCmd(...way, 90, y)}; `.repeat(n)}dumpsys input | grep -m 1 -A 14 RecentQueue`);
      const s = await settled();
      const touches = await page.evaluate((i) => window.__swipeTrace.slice(i), first);
      const seen = () => JSON.stringify({ touches, queue });
      if (String(s.done) !== String(was.done) || s.strip.ticks.length !== was.strip.ticks.length) throw new Error(`DONE SETS changed by a flick: ${JSON.stringify({ was: was.done, now: s.done })} ${seen()}`);
      if (s.prompt) {
        // A dialog: a tap got through. Run 51321981608 had the weight dialog here, unseen until check b.
        // `input swipe` skips its moves when the app is slow to take the finger-down. Only that, seen by
        // the page and in Android's own input queue, is the tool's tap; after any move it is the app's fault.
        const title = await page.evaluate(() => document.querySelector('.mt-confirm-modal').textContent.trim().slice(0, 60));
        const g = touches.findLast((t) => t.click);
        const sent = queue.match(/action=(DOWN|MOVE|UP)\b/g)?.map((a) => a.slice(7)).join(' ').split(/(?=DOWN)/).map((x) => x.trim()) || [];
        const bySent = g && sent.at(touches.indexOf(g) - touches.length);
        toolTaps.push({ title, touch: g, sent, touches, queue });
        ctx.log('DIALOG after an adb flick', JSON.stringify(toolTaps.at(-1)));
        if (!g || g.moves || bySent !== 'DOWN UP') throw new Error(`a dialog opened, no proof of a touch without movement: ${title} ${seen()}`);
        await page.evaluate(() => document.querySelector('.mt-confirm-modal__cancel').click());
        await sleep(500);
      }
      return s.box;
    };
    for (let i = 0; i < 25; i++) {
      if (i < 5) { await go(1); landed.single.push(await flicks(left, 1)); }
      await go(0);
      landed.double.push(await flicks(left, 2));
    }
    // 60 flicks that start on a weight cell, the one whose tap opens a dialog.
    for (let i = 0; i < 30; i++) {
      await go(1);
      const { y } = await centre(`${LIVE} .wg-set:nth-child(3 of .wg-set) [data-field="weight_kg"]`);
      const on = await page.evaluate((at) => document.elementFromPoint(...at)?.closest('[data-field]')?.dataset.field, [right[0], y]);
      if (on !== 'weight_kg') throw new Error(`the flick would start on ${on}, not on a weight cell`);
      landed.fromWeight.push(await flicks(right, 2, y));
    }
    if (Object.values(landed).flat().includes(null)) throw new Error(`left between two exercises: ${JSON.stringify(landed)}`);
    // The control for a tool's tap: a left flick's down and up with no move between them, and with one.
    const control = (r.toolTapControl = {});
    for (const moved of [false, true]) {
      await go(0);
      const at = (type, x) => `input motionevent ${type} ${X(x)} ${Y(mid)}`;
      await shell([at('DOWN', left[0]), ...(moved ? [at('MOVE', left[1])] : []), at('UP', left[1])].join('; '));
      const s = await settled();
      const dialog = await page.evaluate(() => document.querySelector('.mt-confirm-modal')?.textContent.trim().slice(0, 60) || null);
      control[moved ? 'oneMove' : 'noMove'] = { box: s.box, dialog, touch: (await trace(1))[0] };
      if (dialog) { await page.evaluate(() => document.querySelector('.mt-confirm-modal__cancel').click()); await sleep(500); }
      if (moved && dialog) throw new Error(`a touch that moved opened a dialog: ${JSON.stringify(control)}`);
    }
    return { ...landed, toolTaps: toolTaps.length };
  });

  const cdp = await page.context().newCDPSession(page);
  // The browser may never answer a touch (run 51287816662 waited 20 min in check c while the page still
  // answered). Then say where the page stands: at rest is the tool's fault, between two exercises the app's.
  const touch = async (type, x, y, timestamp) => {
    let timer;
    const silent = new Promise((_, no) => { timer = setTimeout(async () => {
      const at = await Promise.race([Promise.all([state(), trace(2)]).then(([s, t]) => JSON.stringify([{ ...s, strip: undefined }, t])), sleep(5000).then(() => 'the page is silent too')]);
      no(new Error(`no answer to ${type} in 30 s, the page: ${at}`));
    }, 30_000); });
    try {
      return await Promise.race([cdp.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y }] }), silent]);
    } finally { clearTimeout(timer); }
  };
  // A timestamp is taken as the device's wall clock, and the emulator's is not this machine's: 0.85 s
  // apart in run 51349160715. So the page's clock, read ten times, the quickest answer counts. Not its
  // Date.now(): the scene pins that to 23:00 (driver.js pinClock).
  let ahead = { took: Infinity };
  for (let i = 0; i < 10; i++) {
    const asked = Date.now();
    const there = await page.evaluate(() => performance.timeOrigin + performance.now());
    const took = Date.now() - asked;
    if (took < ahead.took) ahead = { took, ms: there - asked - took / 2 };
  }
  r.deviceClockAhead = ahead;
  const flick = async (x0, x1, ms, y = mid) => {
    const n = Math.max(6, Math.round(ms / 16));
    const t0 = (Date.now() + ahead.ms) / 1000;
    await touch('touchStart', x0, y, t0);
    for (let i = 1; i <= n; i++) {
      if (ms > 100) await sleep(ms / n);
      await touch('touchMove', x0 + ((x1 - x0) * i) / n, y, t0 + (i * ms) / n / 1000);
    }
    await touch('touchEnd', x1, y, t0 + (ms + 5) / 1000);
  };

  await check('b. quick flick ×10: exactly one exercise each', async () => {
    const landed = [];
    for (let i = 0; i < 5; i++) {
      for (const way of [left, right]) {
        await go(1);
        await flick(...way, 90);
        landed.push((await settled()).box);
      }
    }
    if (String(landed) !== String([2, 0, 2, 0, 2, 0, 2, 0, 2, 0])) throw new Error(`landed on ${landed}`);
    return { landed };
  });

  // One or two, never more (Miles 100209): scroll-snap-stop never lets a flick pass an exercise, so a
  // second one that starts before the first is halfway across may go only one. It may also go two: where
  // the finger lands does not decide it alone (Chromium 113 went two from 0.37), so `from` is recorded,
  // not asserted. `null`: a short first flick with the second right behind it, to start that early on
  // any emulator.
  await check('c. two flicks in a row: one or two forward, at rest on a whole exercise', async () => {
    r.twoFlicks = [];
    for (const pause of [null, null, null, 50, 50, 200, 200, 400, 400, 700, 700]) {
      await go(0);
      if (pause === null) await flick(width * 0.8, width * 0.6, 50);
      else { await flick(...left, 90); await sleep(pause); }
      await flick(...left, 90);
      const s = await settled();
      const two = await trace(2);
      const from = two[1].at[0][1]; // where the strip stood when the second finger landed
      r.twoFlicks.push({ pause, from, box: s.box, gapMs: s.strip.touches.at(-1), trace: two });
      if (s.box !== 1 && s.box !== 2) throw new Error(`landed on ${s.box}, second flick from ${from}`);
      expectAt(s, s.box, 'after two flicks');
    }
    if (!r.twoFlicks.some((l) => l.from > 0 && l.from < 0.5)) throw new Error('no second flick started before halfway');
    return { landed: r.twoFlicks.map((l) => [l.from, l.box]) };
  });

  await check('f. scrolled down in the tall exercise: the next one starts at its top', async () => {
    await go(1);
    for (let i = 0; i < 3; i++) await shell(swipeCmd(width / 2, width / 2, 300, mid * 1.4, mid * 0.5));
    const down = await settled();
    if (down.box !== 1 || down.top < 100) throw new Error(`no vertical scroll: ${JSON.stringify({ ...down, strip: undefined })}`);
    await ctx.stableShot('f-scrolled');
    await flick(...left, 200);
    const s = await settled();
    expectAt(s, 2, 'after the scroll');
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
        expectAt(a, 1, `${from}, ${ms} ms, from the tick`);
        await go(2);
        const u = await centre(sel);
        await flick(u.x - width * 0.6, u.x, ms, u.y); // over the cells, ends on the tick
        const b = await settled();
        expectAt(b, 1, `${from}, ${ms} ms, onto the tick`);
        landed.push([from, ms, a.box, b.box]);
      }
    }
    return { landed };
  });

  // Types `text` at the end of exercise `n`'s Notes with a real tap; the keyboard stays open.
  const typeNote = async (n, text) => {
    await go(n);
    await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), NOTES);
    await sleep(500);
    await ctx.tapElement(page, NOTES);
    await sleep(2500);
    await shell(`input keyevent KEYCODE_MOVE_END; input text ${text}`);
    await sleep(1500);
    if (!(await ctx.imeShown())) throw new Error(`exercise ${n}: the keyboard did not open`);
    return (await page.evaluate(() => innerHeight)) < mid * 1.6; // the page made room for it
  };
  const note = (s, n, want, what) => { if (s.notes[n] !== want) throw new Error(`${what}: the note is "${s.notes[n]}", typed "${want}"`); };

  await check('keyboard open: Next and Prev work and keep the note', async () => {
    const seen = { resized: [] };
    const [, one, two] = (await state()).notes;
    seen.resized.push(await typeNote(1, 'nextnote'));
    await ctx.stableShot('keyboard-next');
    await ctx.tapElement(page, '.wg-workouts-session-actions__next');
    let s = await settled();
    expectAt(s, 2, 'Next');
    note(s, 1, `${one}nextnote`, 'Next');
    seen.resized.push(await typeNote(2, 'prevnote'));
    await ctx.tapElement(page, '.wg-workouts-session-actions__prev');
    s = await settled();
    expectAt(s, 1, 'Prev');
    note(s, 2, `${two}prevnote`, 'Prev');
    note(s, 1, `${one}nextnote`, 'after Prev');
    if (seen.resized.includes(false)) throw new Error('the page did not make room for the keyboard');
    await ctx.stableShot('keyboard-prev');
    return { ...seen, notes: s.notes };
  });

  await check('keyboard hidden, Notes focused: a swipe keeps the note', async () => {
    const was = (await state()).notes[2];
    await typeNote(2, 'a');
    await shell('input keyevent KEYCODE_BACK');
    await sleep(1500);
    const focus = await page.evaluate(() => document.activeElement?.tagName);
    await flick(...right, 200, mid * 0.7);
    const s = await settled();
    expectAt(s, 1, 'the swipe');
    note(s, 2, `${was}a`, 'the swipe');
    return { focus, notes: s.notes };
  });

  // The card stands where typing left it; check l puts it at its very end.
  await check('keyboard open: a swipe right after typing changes the exercise and keeps the note', async () => {
    const was = (await state()).notes[2];
    if (!(await typeNote(2, 'b'))) throw new Error('the page did not make room for the keyboard');
    await flick(...right, 200, mid * 0.5);
    const s = await settled();
    expectAt(s, 1, 'the swipe');
    note(s, 2, `${was}b`, 'the swipe');
    return { notes: s.notes };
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
    const back = { fromLeft, fromRight };
    for (const [n, b] of Object.entries(back)) if (!b.minimised || b.stepped) throw new Error(`${n}: ${JSON.stringify(b)}`);
    return back;
  });

  await check('e2. where a left swipe near the right edge becomes Back (measured)', async () => {
    const rightEdge = [];
    for (const ms of [90, 250]) {
      for (const dp of [4, 12, 20, 24, 28, 32, 40, 56]) {
        const s = await edge(width - dp, width * 0.35, ms);
        rightEdge.push({ dp, ms, result: s.left ? 'left the app' : s.minimised ? 'back' : s.stepped ? 'next exercise' : 'nothing', both: !!(s.minimised && s.stepped) });
      }
    }
    const both = rightEdge.filter((e) => e.both);
    if (both.length) throw new Error(`Back and a step together: ${JSON.stringify(both)}`);
    return { rightEdge };
  });

  // How far past the exercise it came to rest on the strip went after the last finger-down.
  const past = (at, box) => +Math.max(0, ...at.map(([, p]) => p - box)).toFixed(2);

  // WebView 113 drops the snap animation when a vertical scroll starts during it. The scroll's events
  // are sent without waiting for the page's answer to the lift: that took longer than the slide on
  // WebView 124 (run 51266432602). Again until three scrolls met a moving strip. Every other scroll
  // ends in touchcancel, as when the system takes the touch (bd med-5rpf).
  await check('j. scrolling down right after a swipe: at rest on a whole exercise', async () => {
    const tries = [];
    const needed = !(await page.evaluate(() => 'onscrollend' in window)); // later engines finish their own snap
    const proven = () => tries.filter((t) => !Number.isInteger(t.pos)).length >= 3 && (!needed || tries.some((t) => t.stoodAt !== null));
    for (let round = 0; round < 3 && !proven(); round++) {
      for (const [how, pause] of [['flick', 0], ['let go', 0], ['flick', 60], ['let go', 30], ['flick', 120], ['let go', 60], ['flick', 200], ['let go', 120], ['flick', 300]]) {
        await go(1);
        const n = how === 'flick' ? 6 : 10;
        const dist = width * (how === 'flick' ? 0.5 : 0.6);
        await touch('touchStart', width * 0.85, mid);
        for (let i = 1; i <= n; i++) await touch('touchMove', width * 0.85 - (dist * i) / n, mid);
        if (how === 'let go') await sleep(120); // at a standstill past the middle: the engine slides the rest
        const sent = [touch('touchEnd')];
        if (pause) await sleep(pause);
        sent.push(touch('touchStart', width / 2, mid));
        for (let i = 1; i <= 8; i++) { sent.push(touch('touchMove', width / 2, mid - i * 11)); await sleep(8); }
        sent.push(touch(tries.length % 2 ? 'touchCancel' : 'touchEnd'));
        await Promise.all(sent);
        const s = await settled();
        const { at, end } = await page.evaluate(() => window.__swipeTrace.at(-1)); // from the second finger-down on
        const pos = at[0][1];
        // The engine left it: still for 90 ms or more between two exercises, then on one in a single step.
        const stood = at.findIndex(([ms, p], i) => at[i + 1] && Math.abs(p - Math.round(p)) > 0.02 && at[i + 1][0] - ms >= 90 && Number.isInteger(at[i + 1][1]));
        tries.push({ how, pause, end, pos, stoodAt: stood < 0 ? null : at[stood][1], landed: s.box, past: past(at, s.box) });
        expectAt(s, s.box === 1 ? 1 : 2, `${how} +${pause} ms, from ${pos}`);
        if (s.box === 2 && tries.at(-1).past > 0.03) throw new Error(`the page went past the exercise: ${JSON.stringify(at)}`);
      }
    }
    if (!proven()) throw new Error(`too few scrolls began while the strip moved, or it never stood between two exercises: ${JSON.stringify(tries)}`);
    return { tries };
  });

  // A phone busy for longer than the app's quiet time while the engine slides the page: the app must
  // not add a correction to the engine's own movement (run 51266410316: 1.53 went to 2.47 and stayed).
  await check('k. the page freezes during the slide: at rest on the next exercise, never past it', async () => {
    const tries = [];
    const during = () => tries.filter((t) => t.froze > 1.02 && t.froze < 1.98).length;
    for (let round = 0; round < 3 && during() < 6; round++) {
      for (const ms of [150, 300, 850]) {
        for (const nth of [1, 2, 3]) {
          await go(1);
          // From the page's own movement, not after a delay: on this emulator a delay ran past the slide
          // (run 51281754026). The nth scroll event after the lift, then the frame it belongs to.
          await page.evaluate(([len, n]) => {
            const s = document.querySelector('.wg-session-strip');
            window.__froze = null;
            s.addEventListener('touchend', () => {
              let seen = 0;
              const moved = () => {
                if (++seen < n) return;
                s.removeEventListener('scroll', moved);
                requestAnimationFrame(() => {
                  window.__froze = +(s.scrollLeft / s.clientWidth).toFixed(2);
                  const end = performance.now() + len;
                  while (performance.now() < end) { /* the page is busy */ }
                });
              };
              s.addEventListener('scroll', moved);
            }, { once: true });
          }, [ms, nth]);
          await touch('touchStart', width * 0.85, mid);
          for (let i = 1; i <= 10; i++) await touch('touchMove', width * 0.85 - (width * 0.6 * i) / 10, mid);
          await sleep(120); // at a standstill past the middle: the engine slides the rest
          await touch('touchEnd');
          const s = await settled();
          const { at, froze } = await page.evaluate(() => ({ at: window.__swipeTrace.at(-1).at, froze: window.__froze }));
          tries.push({ ms, nth, froze, landed: s.box, past: past(at, 2) });
          expectAt(s, 2, `frozen ${ms} ms at ${froze}`);
          if (tries.at(-1).past > 0.03) throw new Error(`the page went past the exercise: ${JSON.stringify(at)}`);
        }
      }
    }
    if (during() < 6) throw new Error(`only ${during()} freezes began during the slide: ${JSON.stringify(tries)}`);
    return { during: during(), tries };
  });

  // The app compares a finger-down's time with the strip's last movement (bd med-iyim), so a tap goes
  // without a timestamp: the browser then stamps it with the device's clock, not this machine's.
  const tap = (x, y) => Promise.all([touch('touchStart', x, y), touch('touchEnd')]);
  // Resolves once the strip stands on exercise `n` and hasn't moved for `ms`.
  const stopped = (n, ms) => page.evaluate(([box, wait]) => new Promise((ok, no) => {
    const s = document.querySelector('.wg-session-strip');
    const began = performance.now();
    let last = s.scrollLeft;
    let moved = began;
    const look = () => {
      const now = performance.now();
      if (s.scrollLeft !== last) { last = s.scrollLeft; moved = now; }
      if (Math.abs(last - s.children[box].offsetLeft) <= 1 && now - moved >= wait) ok();
      else if (now - began > 10_000) no(new Error(`the strip never stood on exercise ${box} for ${wait} ms`));
      else requestAnimationFrame(look);
    };
    look();
  }), [n, ms]);

  // It logs a set.
  await check('h.a tap on the tick right after a swipe ticks it', async () => {
    await go(2);
    const t = await centre(PENDING);
    await go(1);
    await flick(...left, 90);
    // The strip takes no tap for 100 ms after it stops. 150 ms is still faster than a finger reacts to
    // seeing it stop.
    await stopped(2, 150);
    await tap(t.x, t.y);
    const s = await settled();
    await ctx.stableShot('h-ticked');
    const seen = { sets: s.sets, rest: s.rest, tapAfterSwipeMs: s.strip.touches.at(-1) };
    if (s.box !== 2 || s.sets[2] !== sets[2] + 1 || !s.rest) throw new Error(JSON.stringify({ ...seen, box: s.box }));
    return seen;
  }, 2);

  // The same comparison over the whole run: only h's one set is new.
  const end = (await state()).done;
  r.setsOverall = { before: done, after: end };
  if (end[0] !== done[0] || end[1] !== done[1] || !end[2].startsWith(`${done[2]} `)) failed.push(`DONE SETS over the run: ${JSON.stringify(r.setsOverall)}`);

  // Last: some of these taps are real ones. A finger that went down while the strip moved, or less than
  // 100 ms after its last movement, may change no set (bd med-iyim); one that went down later on a tick
  // of an exercise standing still is a tap and must change one set of that exercise. That is also the
  // known limit: a swipe that falls short springs back, and the tap meant for the next exercise un-ticks
  // a set here. Afterwards screen and state agree.
  // The measure: `still` (driver.js) is the finger-down's event time minus that of the last scroll event
  // that found the strip elsewhere. The input system stamps the first, the renderer the second, up to a
  // frame or, on a busy page, more after the movement was on screen. The app can only compare these two,
  // and the check reads them from the same two events, so there is no tolerance around the 100 ms.
  // `late` proves the clock: how long after its own time the page got the finger-down. Below 0 another
  // clock stamped it: the check fails. From 1 s on the app goes by the time it got the event: such a tap
  // is `undecided`, counted and never asserted.
  // `heard` is the clock when the page got them, which check i used before; `otherByClock` counts the
  // taps it would have put on the other side of the 100 ms.
  await check('i. taps during and right after the movement: none within 100 ms of it counts, every later one does', async () => {
    const taps = [];
    r.tapsWhileMoving = { taps }; // from the start: a failed check keeps its record
    const DONE3 = `${LIVE} .wg-set:nth-child(3 of .wg-set) .wg-set__done`;
    const tapAt = async (what, x, y) => {
      const { done: was, strip: before } = await state();
      await tap(x, y);
      const s = await settled();
      // A tap on a standing exercise can meet a weight or reps cell. Its dialog would take every later touch
      // here and in the next check (run 51340091086).
      const dialog = s.prompt && await page.evaluate(() => { const m = document.querySelector('.mt-confirm-modal'); const t = m.textContent.trim().slice(0, 60); m.querySelector('.mt-confirm-modal__cancel').click(); return t; });
      if (dialog) await sleep(500);
      const ignored = s.strip.ignored.length > before.ignored.length; // a click on a tick that the app stopped
      const onTick = ignored || s.strip.ticks.length > before.ticks.length;
      const g = (await trace(1))[0];
      const { still, heard, late } = g;
      const pos = g.at[0][1]; // where the strip stood at the finger-down
      const changed = s.done.flatMap((d, i) => (d === was[i] ? [] : [i]));
      const byOne = changed.every((i) => Math.abs((s.done[i] && s.done[i].split(' | ').length) - (was[i] && was[i].split(' | ').length)) === 1);
      const standing = Math.abs(pos - Math.round(pos)) < 0.005;
      const inTime = standing && still >= 100;
      const movedUnderIt = g.at.some(([ms, p]) => ms <= g.ms && p !== pos);
      const undecided = standing && late >= 1000;
      taps.push({ what, pos, still, heard, late, undecided, standing, onTick, ignored, changed, box: s.box, current: s.current, ...(dialog && { dialog }), ...(changed.length && { tick: s.strip.ticks.at(-1), last: await trace(2) }) });
      const seen = `a tap with the strip at ${pos}, still for ${still} ms: ${JSON.stringify({ was, now: s.done, touch: g })}`;
      if (late < -1) throw new Error(`the finger-down was stamped ${-late} ms in the future, by another clock: ${seen}`);
      if (changed.length > (inTime || undecided ? 1 : 0) || !byOne || (changed.length && changed[0] !== Math.round(pos))) throw new Error(`DONE SETS changed by ${seen}`);
      if (inTime && !undecided && onTick && !movedUnderIt && !changed.length) throw new Error(`LOST: nothing changed by ${seen}`);
      if (dialog && !standing) throw new Error(`a tap with the strip at ${pos} opened a dialog: ${dialog}`);
      if (s.box !== s.current) throw new Error(`exercise ${s.box} on screen, ${s.current} in the state`);
    };
    // Exercise 1 pulled `dist` aside by a finger beside its third tick and let go at a standstill: it
    // slides back. Returns where that tick is at rest.
    const pull = async (dist) => {
      await go(1);
      await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), DONE3);
      await sleep(300);
      const t = await centre(DONE3);
      await touch('touchStart', t.x - 40, t.y);
      for (let i = 1; i <= 4; i++) { await touch('touchMove', t.x - 40 - (dist * i) / 4, t.y); await sleep(16); }
      await sleep(80);
      return t;
    };
    // A finger on the tick where it is while the page slides (in a fling the engine drops the tap
    // itself). Again until three such taps met it.
    const onMovingTick = () => taps.filter((t) => !t.standing && t.ignored).length;
    for (let round = 0; round < 4 && onMovingTick() < 3; round++) {
      for (const [dist, pause] of [[30, 0], [45, 15], [60, 30], [30, 60], [45, 0], [60, 15]]) {
        await pull(dist);
        await touch('touchEnd');
        if (pause) await sleep(pause);
        const at = await page.evaluate((s) => { const b = document.querySelector(s)?.getBoundingClientRect(); return b && { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }, DONE3);
        if (at && at.x > 0) await tapAt(`moving, ${dist} px, +${pause} ms`, at.x, at.y);
      }
    }
    // Both sides of the 100 ms: a finger where the tick is at rest, `lift` ms after the lift, or once the
    // page has slid back and stood for `stood` ms. A tap takes up to 150 ms to arrive (WebView 124, run
    // 51346471688), so one sent when the page stands is mostly late: the early ones go without looking.
    // Again until both sides have five.
    const just = () => taps.filter((t) => t.standing && t.still < 100 && t.ignored).length;
    const later = () => taps.filter((t) => t.standing && t.still >= 100 && t.still < 400 && t.changed.length).length;
    for (let round = 0; round < 6 && (just() < 5 || later() < 5); round++) {
      for (const [lift, stood] of [[0], [null, 100], [40], [null, 120], [80], [null, 150], [120], [null, 200]]) {
        const t = await pull(60);
        const stop = stood && stopped(1, stood); // asked before the lift: the strip is 60 px off now
        await touch('touchEnd');
        await (stop || sleep(lift));
        await tapAt(stood ? `stood for ${stood} ms` : `${lift} ms after the lift`, t.x, t.y);
      }
    }
    // A whole swipe, then a tap where the next exercise's third tick will be.
    await go(1);
    await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'nearest' }), DONE3);
    const next = await centre(DONE3);
    for (const pause of [0, 100, 200, 300, 400, 500, 600, 800]) {
      await go(0);
      await flick(...left, 90);
      if (pause) await sleep(pause);
      await tapAt(`after a swipe, +${pause} ms`, next.x, next.y);
    }
    const lates = taps.map((t) => t.late).sort((a, b) => a - b);
    const sum = (some) => ({ taps: some.length, onATick: some.filter((t) => t.onTick).length, changedASet: some.filter((t) => t.changed.length).length });
    const seen = {
      moving: sum(taps.filter((t) => !t.standing)),
      within100ms: sum(taps.filter((t) => t.standing && t.still < 100)),
      after100ms: sum(taps.filter((t) => t.standing && t.still >= 100)),
      onMovingTick: onMovingTick(),
      undecided: taps.filter((t) => t.undecided).length,
      late: { min: lates[0], median: lates[lates.length >> 1], max: lates.at(-1) },
      otherByClock: taps.filter((t) => t.standing && (t.still < 100) !== (t.heard < 100)).length,
    };
    r.tapsWhileMoving.summary = seen;
    if (!onMovingTick() || just() < 5 || later() < 5) throw new Error(`too few taps on a tick: ${JSON.stringify({ ...seen, just: just(), later: later() })}`);
    return seen;
  }, 'any');

  // bd med-mtpw: a card scrolled to its very end by the page could stand one screen pixel past what a
  // finger can scroll to, and the next swipe only pulled it back. It depends on fractions of a pixel, so
  // each round has one more pending row and with it another card height.
  await check('l. keyboard open, the card at its very end: a swipe either way changes the exercise and keeps the note', async () => {
    const tries = [];
    await page.evaluate(() => document.querySelector('#workout-session-rest .wg-rest__skip')?.click()); // check i's taps started it
    for (let round = 0; round < 3; round++) {
      for (const [n, way, to] of [[2, right, 1], [1, left, 2], [1, right, 0]]) {
        await go(n);
        await page.evaluate((i) => window.addLocalSet(i), n);
        const was = (await state()).notes[n];
        if (!(await typeNote(n, 'k'))) throw new Error('the page did not make room for the keyboard');
        const card = await page.evaluate((s) => { const e = document.querySelector(s); e.scrollTop = 1e6; return { top: e.scrollTop, room: e.scrollHeight - e.clientHeight }; }, LIVE);
        await sleep(500);
        if (!round) await ctx.shot(`l-${n}-to-${to}`);
        await flick(...way, 200, mid * 0.5);
        const s = await settled();
        tries.push({ round, from: n, to, landed: s.box, ...card, noteKept: s.notes[n] === `${was}k` });
        if (card.room < 50) throw new Error(`the card could not scroll: ${JSON.stringify(card)}`);
      }
    }
    const bad = tries.filter((t) => t.landed !== t.to || !t.noteKept);
    if (bad.length) throw new Error(`${bad.length} of ${tries.length}: ${JSON.stringify(bad)}`);
    expectAt(await settled(), 0, 'after the last swipe');
    return { tries };
  });

  // bd med-5ot3: no engine snaps after a second finger, wherever it is.
  const points = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  await check('m. a second finger on the header or the footer during a drag: at rest on a whole exercise', async () => {
    const landed = [];
    const height = await page.evaluate(() => innerHeight);
    for (const other of [{ x: width / 2, y: 28, id: 1 }, { x: width - 8, y: height - 20, id: 1 }]) {
      for (const [joins, first] of [[4, false], [8, false], [12, false], [12, true]]) { // first: the swiping finger lifts first
        await go(1);
        const finger = (i) => ({ x: width * (0.85 - (0.7 * i) / 16), y: mid, id: 0 });
        await points('touchStart', [finger(0)]);
        for (let i = 1; i <= 16; i++) await points(i === joins ? 'touchStart' : 'touchMove', i < joins ? [finger(i)] : [finger(i), other]);
        await points('touchEnd', first ? [finger(16)] : []); // touchEnd names the fingers that go up
        await sleep(1500);
        const s = await settled();
        if (first) await points('touchEnd', []);
        expectAt(s, s.box === 2 ? 2 : 1, `second finger at y ${Math.round(other.y)}, move ${joins}`);
        landed.push([joins, s.box]);
      }
    }
    return { landed };
  });

  // Chromium 141 keeps a snap that is cut short and lets the next touch finish it.
  await check('n. closed, or left for the overview, during the slide: a short swipe back on the first exercise stays there, a full swipe goes on', async () => {
    const tries = [];
    for (const how of ['close', 'overview']) {
      for (const pause of [0, 50, 100, 150, 200, 300]) {
        await go(0);
        await flick(...left, 90);
        if (pause) await sleep(pause);
        const at = await page.evaluate((h) => {
          const s = document.querySelector('.wg-session-strip');
          const pos = +(s.scrollLeft / s.clientWidth).toFixed(2);
          if (h === 'close') window.closeWorkoutSessionModal(); else window.toggleWorkoutSessionOverview(true);
          return pos;
        }, how);
        await sleep(900);
        await page.evaluate(([h, id]) => (h === 'close' ? window.showWorkoutSessionModal(id) : window.toggleWorkoutSessionOverview(false)), [how, sessionId]);
        const s = await settled();
        expectAt(s, s.box === 1 ? 1 : 0, `${how} +${pause} ms, opened again`);
        await go(0);
        await flick(width * 0.3, width * 0.55, 250);
        expectAt(await settled(), 0, `${how} +${pause} ms, short swipe back`);
        tries.push([how, pause, at, s.box]);
      }
    }
    await flick(...left, 200);
    expectAt(await settled(), 1, 'a full swipe');
    if (!tries.some(([, , at]) => at > 0.02 && at < 0.98)) throw new Error(`never left during the slide: ${JSON.stringify(tries)}`);
    return { tries };
  });

  await check('o. Next and Prev go from the exercise in view while the page is held between two', async () => {
    const tries = [];
    for (const [way, dir, to] of [[1, 'next', 1], [-1, 'prev', 1], [-1, 'next', 3], [1, 'prev', 0]]) {
      await go(1);
      // Two thirds of the way for the neighbour in view; the last case only a quarter.
      const part = dir === 'prev' && way === 1 ? 0.25 : 0.7;
      const x = (i) => width * (way === 1 ? 0.1 + (part * i) / 16 : 0.9 - (part * i) / 16);
      await points('touchStart', [{ x: x(0), y: mid, id: 0 }]);
      for (let i = 1; i <= 16; i++) await points('touchMove', [{ x: x(i), y: mid, id: 0 }]);
      await sleep(200);
      const at = await page.evaluate((d) => {
        const s = document.querySelector('.wg-session-strip');
        const pos = +(s.scrollLeft / s.clientWidth).toFixed(2);
        document.querySelector(`.wg-workouts-session-actions__${d}`).click();
        return pos;
      }, dir);
      await points('touchEnd', []);
      const s = await settled();
      tries.push({ at, dir, box: s.box });
      expectAt(s, to, `${dir} from ${at}, the touch: ${JSON.stringify(await page.evaluate(() => window.__swipeTrace.at(-1)))}`);
    }
    return { tries };
  });

  // Every finger-down of the run, the flicks' own timestamps included. 25 ms: what reading the clock may be off by.
  const early = await page.evaluate(() => window.__swipeTrace.map((g) => g.late).sort((a, b) => a - b));
  r.fingerDownLate = { touches: early.length, min: early[0], median: early[early.length >> 1], max: early.at(-1) };
  if (early[0] < -25) failed.push(`a touch was stamped by another clock: ${JSON.stringify(r.fingerDownLate)}`);

  // The strip is a containing block and a stacking context (will-change, med-mtpw), so what a card opens
  // must live outside it: a confirm dialog, the weight-check's dialog, the equipment sheet, a toast.
  r.opened = {};
  for (const [scene, sel] of [['workout-set-delete-confirm', '.mt-confirm-modal'], ['workout-weight-check-edit', '.mt-confirm-modal'], ['workout-equip-picker', '#workout-session-equip-sheet'], ['workout-equip-toast', '.wg-toast--ok']]) {
    try {
      await ctx.step(`opened from a card: ${scene}`, async () => {
        const p = await ctx.launchLocal(scene);
        await sleep(1500);
        await ctx.stableShot(scene);
        const seen = r.opened[scene] = await p.evaluate((s) => {
          const e = document.querySelector(s);
          if (!e) return { error: JSON.parse(document.getElementById('wg-qa-ready').getAttribute('aria-label')).error || 'not open' };
          const b = e.getBoundingClientRect();
          const [top, bottom] = [Math.max(b.top, 0), Math.min(b.bottom, innerHeight)];
          return { card: !!document.querySelector('.wg-session-strip .wg-ex'), inStrip: !!e.closest('.wg-session-strip'), onTop: e.contains(document.elementFromPoint(b.left + b.width / 2, (top + bottom) / 2)), rect: [b.left, b.top, b.width, b.height].map(Math.round) };
        }, sel);
        if (!seen.card || seen.inStrip || !seen.onTop) throw new Error(JSON.stringify(seen));
      });
    } catch (e) { failed.push(`${scene}: ${String(e?.message || e).split('\n')[0]}`); }
  }

  ctx.log('workoutSwipe', JSON.stringify(r, null, 2));
  if (failed.length) throw new Error(failed.join(' | '));
}
