// Tick a set, leave the app at once, kill it as soon as the page is hidden, reopen: is the set done
// (bd med-zn77)? Rounds with Home and with the screen going off. Then coming back without a kill,
// and a note still being typed: Home, screen off and Back (bd med-3i4z). Local mode; the session is flow-workout-swipe's.
// results.workoutHide: every round with its times in ms from the tick (hidden, the write into
// IndexedDB and its commit, the kill), read from the page's own events. Android tells the page late:
// ~0.65-0.85 s after the tick on API 34, 1.2-1.6 s on API 35. Only an `early` round, hidden before
// the 0.8 s autosave timer, tells the save on hide from the timer. A round that never saw the tick
// (`noTick`) or the hide proves nothing: named, not counted.
export const retry = false; // a lost set is the finding
const ROUNDS = 10;
const WAIT_MS = 800; // sessions.js scheduleAutosave
const HOME = 'input keyevent KEYCODE_HOME';
const SCREEN_OFF = 'input keyevent KEYCODE_SLEEP';

export default async function workoutHide(ctx) {
  const { shell, sleep, pkg } = ctx;
  const r = (ctx.results.workoutHide = { rounds: [], back: [], notes: [], storeLost: [] });
  const stop = `am force-stop ${pkg}`;
  let events = [];

  let page = await ctx.step('launch: a running session', () => ctx.launchLocal('flow-workout-swipe'));
  r.engine = await page.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]);
  const session = () => page.evaluate(() => [window.WorkoutSessionsState.data.id, window.WorkoutSessionsState.logs[0].id]);
  let [sessionId, logId] = await session();

  const stored = () => page.evaluate(async ([sid, id]) => {
    const log = (await window.apiCall(`/api/workout/sessions/details?id=${sid}`)).logs.find((l) => l.id === id);
    return { sets: log.sets.length, notes: log.notes || '' };
  }, [sessionId, logId]);
  // A cold start without the scene: the real clock, the store as the last round left it. True when
  // it is still there: the WebView deletes a store it finds corrupt after a kill (run 51378982168,
  // "checksum mismatch" in logcat). Then seeds a new one and says so.
  const open = async () => {
    await shell('input keyevent KEYCODE_WAKEUP');
    await shell('wm dismiss-keyguard');
    page = await ctx.launchLocal(undefined, { extra: false });
    if (await page.evaluate(() => window.CloudVault.hasUserContent())) return true;
    r.storeLost.push(new Date().toISOString());
    ctx.log('STORE LOST: the app opened empty');
    page = await ctx.launchLocal('flow-workout-swipe');
    [sessionId, logId] = await session();
    page = await ctx.launchLocal(undefined, { extra: false });
    return false;
  };
  const show = () => page.evaluate(async (sid) => {
    await window.showWorkoutSessionModal(sid);
    window._showSessionExercise(0);
  }, sessionId);
  const doneRows = () => page.evaluate(() => document.querySelectorAll('#exercise-log-0 .wg-set--done').length);
  // Three done sets and an open one, the page's events recorded. Returns where to tap `sel`, in device pixels.
  const prepare = async () => {
    await page.evaluate(async ([id]) => {
      await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
        id, notes: '', sets_completed: 3, reps_completed: 8, weight_kg: 20,
        sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 20, reps: 8, set_type: 'normal' })),
      });
      const say = (what, more) => console.log(`zn77 ${JSON.stringify({ what, at: performance.timeOrigin + performance.now(), ...more })}`);
      document.addEventListener('click', (e) => { if (e.target.closest('.wg-set__done')) say('tick'); }, true);
      document.addEventListener('visibilitychange', () => say(document.hidden ? 'hidden' : 'visible'), true);
      window.addEventListener('pagehide', () => say('pagehide'), true);
      window.addEventListener('blur', () => say('blur'), true);
      document.addEventListener('change', (e) => { if (e.target.closest('.wg-workouts-session-exercise__field--notes')) say('noteChange'); }, true);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (row, ...rest) {
        if (row?.recordType === 'exerciselog') {
          const what = { log: row.id === id ? 'mine' : 'other', sets: row.sets?.length, notes: row.notes };
          say('put', what);
          this.transaction.addEventListener('complete', () => say('stored', what));
        }
        return put.call(this, row, ...rest);
      };
      new MutationObserver(() => {
        const s = document.getElementById('workout-session-autosave-status');
        if (s.classList.contains('is-error')) say('error', { text: s.textContent });
      }).observe(document.getElementById('workout-session-autosave-status'), { attributes: true });
    }, [logId]);
    events = [];
    page.on('console', (m) => { if (m.text().startsWith('zn77 ')) events.push(JSON.parse(m.text().slice(5))); });
    await show();
    await page.evaluate(() => window.addLocalSet(0));
    await sleep(1500); // the strip and the opening animation at rest
  };
  const at = async (sel) => {
    const p = await page.evaluate((s) => {
      const el = document.querySelector(s);
      el.scrollIntoView({ block: 'center' });
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: innerWidth };
    }, sel);
    await ctx.waitFor({ clazz: 'android.webkit.WebView' }); // a system "isn't responding" dialog can cover the app
    const { bounds } = await ctx.device.info({ clazz: 'android.webkit.WebView' });
    const k = bounds.width / p.w;
    await sleep(500);
    return `${Math.round(bounds.x + p.x * k)} ${Math.round(bounds.y + p.y * k)}`;
  };
  const TICK = '#exercise-log-0 .wg-set:not(.wg-set--done) .wg-set__done';
  const when = (what, log) => events.find((e) => e.what === what && (!log || e.log === log))?.at;
  // Each event's ms after the tick.
  const times = (killedAt) => {
    const t = when('tick');
    const ms = (v) => (v === undefined || t === undefined ? null : Math.round(v - t));
    return { hidden: ms(when('hidden')), put: ms(when('put', 'mine')), stored: ms(when('stored', 'mine')), killed: ms(killedAt) };
  };

  for (const [name, leave] of [['home', HOME], ['screen off', SCREEN_OFF]]) {
    let early = 0;
    for (let i = 0; early < ROUNDS && i < ROUNDS * 2; i++) {
      await open();
      await prepare();
      const spot = await at(TICK);
      // One shell line, so nothing waits for this machine: the page's own `hidden` line in logcat kills it.
      const kill = `timeout 6 logcat -T 1 -s chromium:I | while read -r l; do case "$l" in *zn77*hidden*) date +%s%N; ${stop}; break;; esac; done`;
      const out = await shell(`(${kill}) & sleep 0.5; input tap ${spot}; ${leave}; wait`);
      await sleep(500);
      const round = { name, ...times(Number(out.match(/\d{19}/)?.[0]) / 1e6) };
      round.counted = round.hidden !== null && round.killed > round.hidden;
      round.early = round.counted && round.hidden < WAIT_MS && !(round.put < round.hidden && round.put !== null);
      if (when('tick') === undefined) round.noTick = true;
      if (!(await open())) {
        r.rounds.push({ ...round, counted: false, early: false, storeLost: true });
        continue;
      }
      round.sets = (await stored()).sets;
      await show();
      round.doneRows = await doneRows();
      round.kept = round.sets === 4 && round.doneRows === 4;
      r.rounds.push(round);
      ctx.log('round', JSON.stringify(round));
      if (round.early) early++;
    }
  }

  // Straight back, at once and after 3 s: one write per tick, no error, both sets there.
  for (const pause of [0, 0, 0, 3, 3, 3]) {
    await open();
    await prepare();
    const spot = await at(TICK);
    await shell(`input tap ${spot}; ${HOME}; sleep ${pause}; am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
    await sleep(3000);
    const first = { ...times(), sets: (await stored()).sets, writes: events.filter((e) => e.what === 'put' && e.log === 'mine').length };
    await page.evaluate(() => window.addLocalSet(0));
    await shell(`input tap ${await at(TICK)}`);
    await sleep(3000);
    const back = { pause, first, sets: (await stored()).sets, doneRows: await doneRows(), writes: events.filter((e) => e.what === 'put' && e.log === 'mine').length, errors: events.filter((e) => e.what === 'error') };
    back.ok = first.sets === 4 && first.writes === 1 && back.sets === 5 && back.doneRows === 5 && back.writes === 2 && !back.errors.length;
    r.back.push(back);
    ctx.log('back', JSON.stringify(back));
  }

  // A note whose field still has the focus when the person leaves (bd med-3i4z): the home screen,
  // the screen off, and the phone's Back, whose first press only closes the keyboard.
  const NOTE = '#exercise-log-0 .wg-workouts-session-exercise__field--notes input';
  for (const [name, leave] of [['home', HOME], ['screen off', SCREEN_OFF], ['back', null]]) {
    await open();
    await prepare();
    await shell(`input tap ${await at(NOTE)}`);
    await sleep(2000);
    await shell('input text zn77note');
    await sleep(500);
    const look = () => page.evaluate((sel) => ({
      typed: document.querySelector(sel)?.value, focus: document.activeElement === document.querySelector(sel),
      open: !document.getElementById('workout-session-modal').classList.contains('hidden'),
    }), NOTE);
    const note = { name, before: await look(), presses: 0 };
    if (leave) await shell(leave);
    else {
      for (let s = note.before; s.open && note.presses < 4;) {
        note.atPress = s; // what the press that closes the workout found
        await shell('input keyevent KEYCODE_BACK');
        note.presses++;
        await sleep(1500);
        s = await look();
        note.closed = !s.open;
      }
    }
    await sleep(3000);
    note.events = events.map((e) => (e.what === 'put' || e.what === 'stored' ? `${e.what}:${e.log}:${e.notes}` : e.what));
    await shell(stop);
    await open();
    note.stored = (await stored()).notes;
    note.ok = note.before.typed === 'zn77note' && note.before.focus && (leave !== null || (note.closed && note.atPress.focus)) && note.stored === 'zn77note';
    r.notes.push(note);
    ctx.log('note', JSON.stringify(note));
  }

  await ctx.step('tick, leave, killed: the set is done', async () => {
    const counted = r.rounds.filter((x) => x.counted);
    const lost = counted.filter((x) => !x.kept);
    const early = counted.filter((x) => x.early);
    r.verdict = { counted: counted.length, lost: lost.length, early: early.length, earlyLost: early.filter((x) => !x.kept).length, notCounted: r.rounds.length - counted.length };
    if (counted.length < 2 * ROUNDS || lost.length) throw new Error(JSON.stringify(r.verdict));
  });
  await ctx.step('straight back: one write per tick, no error', async () => {
    const bad = r.back.filter((b) => !b.ok);
    if (bad.length) throw new Error(JSON.stringify(bad));
  });
  await ctx.step('a note still being typed is stored', async () => {
    const bad = r.notes.filter((n) => !n.ok);
    if (bad.length) throw new Error(JSON.stringify(bad));
  });
  await ctx.step('every start found the store the last one left', async () => {
    if (r.storeLost.length) throw new Error(`the app opened empty ${r.storeLost.length} times`);
  });
}
