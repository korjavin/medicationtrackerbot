// Changing the Food log's day with a real finger (bd med-v7g8): the strip is a native scroll-snap
// scroller that jumps back to its middle box after every step, so only a device shows whether the page
// lands on the right day and stays there. Local mode, scene flow-food-swipe (tests/visual/driver.js
// swipeFood): fifteen days of food, yesterday taller than the screen, one entry 16 days ago and none beside it. Days are counted back from today.
// Every check runs even when one fails; the scenario fails at the end. results.foodSwipe.table: after
// every single swipe the day in the data, the day of the rows on the page and where the strip stands
// (1 = the day shown). Any other day, or a page between two boxes, is a failure. No food log may change.
export const retry = false; // a flaky landing is the finding
const LIMIT_MS = 30 * 60_000;

export default async function foodSwipe(ctx) {
  const r = (ctx.results.foodSwipe = { checks: {}, resets: [], table: [], flicks: [] });
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`time limit in ${r.now}`)), LIMIT_MS); });
  try {
    await Promise.race([swipes(ctx, r), limit]);
  } catch (e) {
    ctx.log('foodSwipe', JSON.stringify(r));
    if (e.message.startsWith('time limit')) process.exit(1); // the runner's own screenshot could hang too
    throw e;
  } finally {
    clearTimeout(timer);
  }
  ctx.log('foodSwipe', JSON.stringify(r));
}

async function swipes(ctx, r) {
  const { shell, sleep, device } = ctx;
  const failed = [];
  let misses = [];

  await shell('cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural');
  const launch = () => ctx.launchLocal(ctx.inputs?.timer ? 'flow-food-swipe-timer' : 'flow-food-swipe');
  let page = await ctx.step('launch: fifteen days of food', launch);
  await sleep(3000);
  r.engine = await page.evaluate(() => ({ ua: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0], scrollend: 'onscrollend' in window, coarse: matchMedia('(any-pointer: coarse)').matches, fine: matchMedia('(any-pointer: fine)').matches }));
  r.navigationMode = await shell('settings get secure navigation_mode'); // 2 = gestures
  // Its "isn't responding" dialog would take every touch (workout-swipe.mjs).
  await shell('am force-stop com.google.android.apps.nexuslauncher');
  await ctx.waitFor({ clazz: 'android.webkit.WebView' });
  const { bounds } = await device.info({ clazz: 'android.webkit.WebView' });
  const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const k = bounds.width / width; // device px per CSS px
  const X = (css) => Math.round(bounds.x + css * k);
  const Y = (css) => Math.round(bounds.y + css * k);
  const swipeCmd = (x0, x1, ms, y0, y1 = y0) => `input swipe ${X(x0)} ${Y(y0)} ${X(x1)} ${Y(y1)} ${ms}`;
  const back = [width * 0.25, width * 0.75]; // the finger goes right: the day before
  const on = [width * 0.8, width * 0.3]; // the finger goes left: the day after
  const state = () => page.evaluate(() => ({ ...window.__wgQA.foodDay(), trace: undefined, tab: window.AppStore.get('currentTab') }));
  const logs = () => page.evaluate(() => window.__wgQA.foodLogs());
  const trace = (n) => page.evaluate((c) => window.__swipeTrace.slice(-c), n);
  const settled = async () => {
    let last = '';
    for (let i = 0; i < 40; i++) {
      await sleep(400);
      const s = await state();
      const now = JSON.stringify(s);
      if (now === last) return s;
      last = now;
    }
    return state();
  };
  // The middle of what is on screen of an element where a day swipe may start (not on a food row).
  const spot = (sel) => page.evaluate((q) => {
    const all = [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect()).filter((b) => b.top > 130 && b.bottom < innerHeight - 90);
    const b = all[Math.floor(all.length / 2)];
    return b && b.top + b.height / 2;
  }, sel);
  const HEAD = '#food-list .wg-section__head';
  const ROW = '#food-list .wg-food-item-row';
  // At rest on day \`n\`: the data, the rows and the strip agree.
  const listed = (d) => (d < 15 || d === 16 ? d : null); // an empty day has no rows
  const expectDay = async (n, what, extra = {}) => {
    const s = await settled();
    const row = { check: r.now, what, want: n, data: s.date, shown: s.list, pos: s.pos, ...extra };
    // How the last touch went: where the strip stood still longest between two days, the longest gap
    // between two frames, when the page got the lift and the end of the scroll (ms from finger-down).
    const g = (await trace(1))[0];
    if (g) {
      let stood = [0, null];
      g.at.forEach(([t, p], i) => { const d = (g.at[i + 1]?.[0] ?? t) - t; if (Math.abs(p - Math.round(p)) > 0.02 && d > stood[0]) stood = [d, p]; });
      row.touch = { stood, gap: g.gap, endAt: g.endAt ?? null, scrollendAt: g.scrollendAt ?? null, end: g.end };
    }
    if (!Number.isInteger(s.pos)) { await sleep(2500); const l = await state(); row.later = [l.date, l.pos]; } // still a miss
    r.table.push(row);
    const ok = s.tab === 'food' && s.date === n && s.list === listed(n) && s.pos === 1 && s.boxes === (n > 0 ? 3 : 2);
    // Noted, not thrown: the check goes on, so one run shows how often it lands wrong.
    if (!ok) misses.push(`${what}: expected day ${n}, got ${JSON.stringify({ ...s, ...extra })}, last touches ${JSON.stringify(await trace(2))}`);
    return s;
  };
  // Day \`n\` by the date field, at the top. A strip left between two boxes is recorded, then shown afresh.
  const go = async (n) => {
    if (!(await ctx.inForeground())) await shell(`am start -W -n ${ctx.pkg}/com.example.medtracker.MainActivity`);
    let s = await settled();
    if (s.tab !== 'food' || s.pos !== 1) {
      if (s.tab === 'food') r.resets.push({ in: r.now, pos: s.pos });
      await page.evaluate(() => { window.switchTab('today'); });
      await sleep(500);
      await page.evaluate(() => { window.switchTab('food'); });
      await sleep(800);
    }
    await page.evaluate((d) => {
      const f = document.getElementById('food-date-filter');
      const at = new Date();
      at.setDate(at.getDate() - d);
      f.value = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
      f.dispatchEvent(new Event('change', { bubbles: true }));
      window.scrollTo(0, 0);
    }, n);
    s = await settled();
    if (s.date !== n || s.list !== listed(n) || s.pos !== 1) throw new Error(`could not stand on day ${n}: ${JSON.stringify(s)}`);
    return s;
  };
  let stored = await logs();
  r.logs = stored.split('\n').length;
  // WebView 113 sometimes stops answering DevTools touches until the app starts again (bd med-gu60,
  // adb's never): named in r.hangs, the app relaunched and the whole check repeated, not counted.
  r.hangs = [];
  const hung = async (e, name) => {
    if (r.engine.scrollend || !/^no answer to touch/.test(e?.message) || r.hangs.length >= 6) return false;
    r.hangs.push({ check: name, error: e.message });
    ctx.log('HANG med-gu60', `${name}: ${e.message}; relaunch`);
    page = await launch();
    await sleep(3000);
    cdp = await page.context().newCDPSession(page);
    stored = await logs(); // the scene seeds its logs anew
    return true;
  };
  const check = async (name, fn) => {
    r.now = name;
    ctx.log('check', name);
    try {
      await ctx.step(name, async () => {
        const problems = [];
        let seen;
        for (let again = true; again;) {
          again = false;
          misses = [];
          const rows = r.table.length;
          try { seen = await fn(); } catch (e) {
            again = await hung(e, name);
            if (again) r.table.length = rows;
            else problems.push(String(e?.message || e).split('\n')[0]);
          }
        }
        problems.push(...misses);
        if ((await logs()) !== stored) problems.push('FOOD LOGS changed');
        r.checks[name] = { ...seen, ...(problems.length && { problems }) };
        if (problems.length) throw new Error(problems.join('; '));
      });
    } catch (e) {
      failed.push(`${name}: ${String(e?.message || e).split('\n')[0]}`);
      await ctx.shot(`failed-${failed.length}`);
    }
  };

  let cdp = await page.context().newCDPSession(page);
  const touch = async (type, x, y, timestamp) => {
    let timer;
    const silent = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer to ${type} in 30 s`)), 30_000); });
    try {
      return await Promise.race([cdp.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] }), silent]);
    } finally { clearTimeout(timer); }
  };
  // How far the device's wall clock is from this machine's (workout-swipe.mjs): a touch stamped in the
  // device's future leaves the strip standing halfway until that time comes (run 51349160715).
  let ahead = { took: Infinity };
  for (let i = 0; i < 10; i++) {
    const asked = Date.now();
    const there = await page.evaluate(() => performance.timeOrigin + performance.now());
    const took = Date.now() - asked;
    if (took < ahead.took) ahead = { took, ms: there - asked - took / 2 };
  }
  r.deviceClockAhead = ahead;
  // With a finger's own timestamps: `input swipe` waits for a busy page (workout-swipe.mjs).
  const flick = async ([x0, x1], ms, y) => {
    r.flicks.push({ check: r.now?.[0], ...(await page.evaluate(() => window.__wgQA.foodGeometry())) });
    const n = Math.max(6, Math.round(ms / 16));
    const t0 = (Date.now() + ahead.ms) / 1000;
    await touch('touchStart', x0, y, t0);
    for (let i = 1; i <= n; i++) {
      if (ms > 100) await sleep(ms / n);
      await touch('touchMove', x0 + ((x1 - x0) * i) / n, y, t0 + (i * ms) / n / 1000);
    }
    await touch('touchEnd', x1, y, t0 + (ms + 5) / 1000);
  };

  await go(3);
  await ctx.stableShot('open');
  const card = await page.evaluate(() => { const b = document.getElementById('food-macros-card').getBoundingClientRect(); return b.top + b.height * 0.55; });

  await check('a. slow swipe: one day back, one on; on today nothing follows', async () => {
    await go(1);
    await shell(swipeCmd(width * 0.2, width * 0.85, 1200, card));
    await expectDay(2, 'slow back');
    await shell(swipeCmd(width * 0.85, width * 0.2, 1200, card));
    await expectDay(1, 'slow on');
    await shell(swipeCmd(width * 0.85, width * 0.2, 1200, card));
    await expectDay(0, 'slow on to today');
    await shell(swipeCmd(width * 0.85, width * 0.2, 1200, card));
    await expectDay(0, 'slow on from today');
  });

  // Held still before the middle the engine sends it back, for certain; the app then goes by the lift.
  await check('a2. held between two days: the date only; let go there one day on; dragged back the day stays', async () => {
    const seen = {};
    for (const [way, from, to] of [['back', 0.2, 0.6], ['on', 0.8, 0.4]]) {
      for (const end of ['let go', 'dragged back']) {
        await go(3);
        const finger = (type, x) => shell(`input motionevent ${type} ${X(width * x)} ${Y(card)}`);
        await finger('DOWN', from);
        for (let i = 1; i <= 8; i++) await finger('MOVE', from + (i * (to - from)) / 8);
        await sleep(1500);
        const held = await state();
        if (end === 'let go') await ctx.stableShot(`a2-held-${way}`);
        else {
          for (let i = 7; i >= 0; i--) await finger('MOVE', from + (i * (to - from)) / 8);
          await sleep(400); // the finger stops: thrown back, the engine would carry the page on to the other side
        }
        await finger('UP', end === 'let go' ? to : from);
        await expectDay(end === 'dragged back' ? 3 : way === 'back' ? 4 : 2, `${end}, ${way}`, { heldAt: held.pos });
        if (Math.abs(held.pos - 1) <= 0.02 || (held.pos < 1) !== (way === 'back') || held.date !== 3) throw new Error(`held: ${JSON.stringify(held)}`);
        seen[`${way}, ${end}`] = { held: held.pos, neighbours: held.neighbours };
      }
    }
    return seen;
  });

  await check('b. ten quick flicks: exactly one day each', async () => {
    await go(3);
    let at = 3;
    for (const way of [back, back, back, on, on, back, on, on, back, on]) {
      await flick(way, 90, card);
      at += way === back ? 1 : -1;
      at = (await expectDay(at, `flick ${way === back ? 'back' : 'on'}`)).date;
    }
  });

  // The system's own touches, no DevTools in between. A slow emulator delivers few moves, and the engine
  // sends about 2 of 40 back (run 51401115536): bindFoodDayStrip then goes by the lift. `undelivered`:
  // the page got the finger's down and lift but no move.
  await check('h. adb: twenty single swipes one day each, ten pairs one way one or two days', async () => {
    const ways = { back: swipeCmd(width * 0.15, width * 0.9, 150, card), on: swipeCmd(width * 0.9, width * 0.15, 150, card) };
    const undelivered = [];
    await go(3);
    let at = 3;
    for (const way of ['back', 'back', 'on', 'back', 'on', 'on', 'back', 'on', 'on', 'back', 'back', 'back', 'on', 'back', 'on', 'on', 'back', 'on', 'on', 'back']) {
      await shell(ways[way]);
      await settled();
      const got = (await trace(1))[0];
      at += way === 'back' ? 1 : -1;
      if (!got.moves) undelivered.push([way, got.t0]);
      at = (await expectDay(at, `adb ${way}${got.moves ? '' : ', no move delivered'}`)).date;
    }
    const landed = [];
    for (const way of ['back', 'on']) {
      for (const pause of [0, 0.1, 0.3, 0.6, 1]) {
        await go(5);
        await shell(`${ways[way]}; sleep ${pause}; ${ways[way]}`);
        const s = await settled();
        const sign = way === 'back' ? 1 : -1;
        await expectDay(s.date === 5 + 2 * sign ? s.date : 5 + sign, `adb two ${way}, +${pause} s`);
        landed.push([way, pause, Math.abs(s.date - 5)]);
      }
    }
    return { landed, undelivered };
  });

  // One day or two (D6): a second flick before the jump back meets the end of the strip.
  await check('c. two flicks in a row: one or two days, at rest on the day in the data', async () => {
    const landed = [];
    for (const pause of [0, 0, 50, 100, 150, 200, 300, 400, 500, 700, 900]) {
      await go(3);
      await flick(back, 90, card);
      if (pause) await sleep(pause);
      await flick(back, 90, card);
      const s = await settled();
      const two = await trace(2);
      const from = two[1].at[0][1];
      await expectDay(s.date === 5 ? 5 : 4, `two flicks, +${pause} ms`, { secondFrom: from });
      landed.push([pause, from, s.date - 3]);
    }
    return { landed };
  });

  await check('d. there and back at once: never another day than the two', async () => {
    const landed = [];
    const lost = [];
    for (const pause of [0, 100, 200, 300, 400, 600]) {
      await go(3);
      await flick(back, 90, card);
      if (pause) await sleep(pause);
      await flick(on, 90, card);
      const s = await settled();
      const [first, second] = await trace(2);
      const from = second.at[0][1];
      // WebView 113 now and then sends a swipe back; the finger down again before the app has stepped
      // for it drops that step (run 51438767099): only the second flick counts then, in `dropped`.
      const dropped = first.at.at(-1)[1] === 1 && first.at.every(([, p]) => p > 0.02) && from === 1;
      if (dropped) lost.push(pause);
      // Before the day has changed the second flick takes the first one back.
      await expectDay(s.date === 4 ? 4 : dropped && s.date === 2 ? 2 : 3, `there and back, +${pause} ms`, { secondFrom: from });
      landed.push([pause, from, s.date]);
    }
    return { landed, dropped: lost };
  });

  await check('e. Back from both edges leaves Food and changes no day', async () => {
    const seen = [];
    for (const ms of [120, 250, 600]) {
      for (const [side, x0, x1] of [['left', 1, width * 0.6], ['right', width - 1, width * 0.4]]) {
        await go(3);
        await shell(swipeCmd(x0, x1, ms, card));
        await sleep(1500);
        if (!(await ctx.inForeground())) throw new Error(`${side}: left the app`);
        const s = await state();
        if (s.tab === 'food' || s.date !== 3) throw new Error(`${side}, ${ms} ms: ${JSON.stringify(s)}`);
        await page.evaluate(() => { window.switchTab('food'); });
        await expectDay(3, `Back from the ${side} edge, ${ms} ms, Food opened again`);
        seen.push([side, ms, s.tab]);
      }
    }
    return { seen };
  });

  await check('g. a swipe that starts on a food row opens its actions; the day stays', async () => {
    const seen = [];
    for (const ms of [90, 250]) {
      await go(3);
      const y = await spot(ROW);
      await flick(on, ms, y);
      const s = await expectDay(3, `on a row, ${ms} ms`);
      if (s.actions !== 1) throw new Error(`${s.actions} rows show their actions`);
      if (ms === 90) await ctx.stableShot('g-row');
      await flick(back, ms, y);
      const c = await expectDay(3, `on the row back, ${ms} ms`);
      if (c.actions) throw new Error('the actions did not close');
      seen.push([ms, s.actions]);
    }
    return { seen };
  });

  const down = async () => {
    await go(1);
    await shell(swipeCmd(width / 2, width / 2, 400, height * 0.75, height * 0.3));
    const s = await settled();
    if (s.top < 100 || s.pos !== 1 || s.date !== 1) throw new Error(`no vertical scroll: ${JSON.stringify(s)}`);
    return s.top;
  };
  await check('f. scrolled down a long day: a swipe changes the day', async () => {
    const seen = [];
    for (const [way, n] of [[back, 2], [on, 0]]) {
      const top = await down();
      await ctx.stableShot(`f-scrolled-${n}`);
      const y = await spot(HEAD);
      await flick(way, 200, y);
      const s = await expectDay(n, 'scrolled down', { scrolledTo: top });
      await ctx.stableShot(`f-after-${n}`);
      seen.push([top, s.top]);
    }
    return { seen };
  });

  // Andy, med-mtpw: a strip off the pixel grid lost the swipe when a vertical scroller stood at its end.
  await check('q. the page scrolled to its very end: a swipe changes the day', async () => {
    const seen = [];
    for (let i = 0; i < 3; i++) {
      await go(1);
      let left = 1e9;
      for (let n = 0; n < 12 && left > 1; n++) {
        await shell(swipeCmd(width / 2, width / 2, 300, height * 0.8, height * 0.2));
        await settled();
        left = await page.evaluate(() => { const [at, max] = window.__wgQA.foodGeometry().page; return max - at; });
      }
      if (left > 1) throw new Error(`the page did not reach its end: ${left} px left`);
      if (!i) await ctx.stableShot('q-end');
      const y = await spot(HEAD);
      if (!y) throw new Error('no meal head on screen at the end of the page');
      await flick(back, 90, y);
      const s = await expectDay(2, 'at the end of the page');
      seen.push(s.date);
    }
    return { seen };
  });

  // WebView 113 drops the snap animation when a vertical scroll starts during it.
  await check('j. scrolling down right after a swipe: at rest on the right day', async () => {
    const tries = [];
    for (let round = 0; round < 2; round++) {
      for (const [how, pause] of [['flick', 0], ['let go', 0], ['flick', 60], ['let go', 30], ['flick', 120], ['let go', 60], ['flick', 200], ['let go', 120], ['flick', 300], ['flick', 500]]) {
        await go(2); // on to the long day, so there is something to scroll
        const n = how === 'flick' ? 6 : 10;
        const dist = width * (how === 'flick' ? 0.5 : 0.6);
        await touch('touchStart', width * 0.85, card);
        for (let i = 1; i <= n; i++) await touch('touchMove', width * 0.85 - (dist * i) / n, card);
        if (how === 'let go') await sleep(120); // at a standstill past the middle: the engine slides the rest
        const sent = [touch('touchEnd')];
        if (pause) await sleep(pause);
        const y = height * 0.6;
        sent.push(touch('touchStart', width / 2, y));
        for (let i = 1; i <= 8; i++) { sent.push(touch('touchMove', width / 2, y - i * 11)); await sleep(8); }
        sent.push(touch('touchEnd'));
        await Promise.all(sent);
        const g = (await trace(1))[0];
        const from = g.at[0][1];
        // A second touch may stop the slide on the day it left (workout-swipe.mjs j): counted in `stayed`.
        const s = await settled();
        await expectDay(s.date === 2 ? 2 : 1, `${how}, scroll +${pause} ms`, { scrollFrom: from });
        tries.push([how, pause, from, s.date]);
      }
    }
    return { during: tries.filter((t) => t[2] > 1.01 && t[2] < 1.99).length, stayed: tries.filter((t) => t[3] === 2).length, tries };
  });

  await check('k. the page freezes 150-850 ms during the slide: at rest on the right day', async () => {
    const tries = [];
    const during = () => tries.filter((t) => t[2] > 0.02 && t[2] < 0.98).length;
    for (let round = 0; round < 3 && during() < 6; round++) {
      for (const ms of [150, 300, 850]) {
        for (const nth of [1, 2, 3]) {
          await go(3);
          // From the page's own movement: the nth scroll event after the lift, then its frame.
          await page.evaluate(([len, n]) => {
            const s = document.getElementById('food-days');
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
          await touch('touchStart', width * 0.2, card);
          for (let i = 1; i <= 10; i++) await touch('touchMove', width * 0.2 + (width * 0.6 * i) / 10, card);
          await sleep(120);
          await touch('touchEnd');
          await sleep(ms);
          const froze = await page.evaluate(() => window.__froze);
          await expectDay(4, `frozen ${ms} ms`, { frozeAt: froze });
          tries.push([ms, nth, froze]);
        }
      }
    }
    if (during() < 6) throw new Error(`only ${during()} freezes began during the slide: ${JSON.stringify(tries)}`);
    return { during: during(), tries };
  });

  // The blank room under a short list belongs to the strip, down to the tab bar.
  await check('s. a day with one entry and an empty day: a swipe just above the tab bar changes the day', async () => {
    const seen = [];
    for (const [n, way, how] of [16, 17].flatMap((d) => [back, on].flatMap((w) => ['adb', 'flick'].map((h) => [d, w, h])))) {
      const s = await go(n);
      const y = await page.evaluate(() => document.querySelector('.wg-tabbar').getBoundingClientRect().top - 10);
      if (how === 'adb') await ctx.stableShot(`s-day-${n}`);
      await (how === 'adb' ? shell(swipeCmd(...way, 250, y)) : flick(way, 90, y));
      await expectDay(n + (way === back ? 1 : -1), `${s.rows} rows, ${how} ${way === back ? 'back' : 'on'}`, { y });
      seen.push([n, s.rows, how, y]);
    }
    return { seen };
  });

  await check('t. Food left during the slide, opened again: a short drag to the left on today changes nothing', async () => {
    const left = [];
    for (const pause of [0, 50, 100, 150, 200, 300]) {
      await go(0);
      await flick(back, 90, card);
      if (pause) await sleep(pause);
      left.push([pause, await page.evaluate(() => { const at = window.__wgQA.foodDay().pos; window.switchTab('today'); return at; })]);
      await sleep(250);
      await page.evaluate(() => { window.switchTab('food'); });
      const s = await settled();
      await expectDay(s.date === 1 ? 1 : 0, `opened again, +${pause} ms`);
      if (s.date === 1) continue; // the day had stepped before Food was left
      await flick([width * 0.7, width * 0.45], 250, card);
      await expectDay(0, `short drag to the left, +${pause} ms`);
    }
    return { left };
  });

  await check('u. a second finger on the app bar or the tab bar during a drag: at rest on a day', async () => {
    const landed = [];
    const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    for (const other of [{ x: width / 2, y: 28, id: 1 }, { x: width - 8, y: height - 20, id: 1 }]) {
      for (const joins of [4, 8]) {
        await go(3);
        const finger = (i) => ({ x: width * (0.2 + (0.6 * i) / 16), y: card, id: 0 });
        await send('touchStart', [finger(0)]);
        for (let i = 1; i <= 16; i++) await send(i === joins ? 'touchStart' : 'touchMove', i < joins ? [finger(i)] : [finger(i), other]);
        await send('touchEnd', []);
        await sleep(1500);
        const s = await settled();
        await expectDay(s.date === 4 ? 4 : 3, `second finger at y ${Math.round(other.y)}, move ${joins}`);
        landed.push(s.date);
      }
    }
    return { landed };
  });

  // Food has no pull to refresh of its own (app-refresh.js canRefresh): the pull must do nothing.
  await check('p. a pull down at the top: no day change, no pill', async () => {
    await go(3);
    await shell(`input motionevent DOWN ${X(width / 2)} ${Y(card)}`);
    for (let i = 1; i <= 10; i++) await shell(`input motionevent MOVE ${X(width / 2 + i)} ${Y(card + i * 20)}`);
    const pill = await page.evaluate(() => !!document.querySelector('.wg-ptr'));
    await shell(`input motionevent UP ${X(width / 2 + 10)} ${Y(card + 200)}`);
    await expectDay(3, 'pull down');
    return { pill };
  });

  await check('o. offline: the same', async () => {
    try {
      await shell('svc wifi disable');
      await shell('svc data disable');
      await sleep(4000);
      const online = await page.evaluate(() => navigator.onLine);
      await go(3);
      await flick(back, 90, card);
      await expectDay(4, 'offline back', { online });
      await flick(on, 90, card);
      await expectDay(3, 'offline on', { online });
      await flick(on, 90, card);
      await expectDay(2, 'offline on', { online });
      return { online };
    } finally {
      await shell('svc wifi enable');
      await shell('svc data enable');
    }
  });

  // How long the middle box showed the rows of the day before after a step, and none, in ms.
  r.changes = await page.evaluate(() => window.__wgQA.foodDay().trace.changes);
  if (failed.length) throw new Error(failed.join(' | '));
}
