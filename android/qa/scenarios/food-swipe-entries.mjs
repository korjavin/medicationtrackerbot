// Food entries right after a day swipe (bd med-v7g8), scene flow-food-swipe. An edit or a delete goes to
// the day that was on screen when the finger went down, read from the visible date, never from the app's
// state; an added entry goes to the day and time its sheet shows, the day on screen unless another was picked. After every entry all stored logs are
// compared with those before it: exactly one line may differ. The first mismatch ends the run.
// Touches are adb's: WebView 113 stops answering DevTools touches after a swipe (bd med-gu60).
export const retry = false; // a mismatch is the finding

const NOW = 0.05; // s between a swipe and the tap: the strip still moves
// Each row: [situation, start day, what it does before the tap]. Other days for each: they hold three rows.
const SITUATIONS = [
  ['the page still moves', 3, (m) => `${m.back}; sleep ${NOW}`],
  ['right after a swipe', 4, (m) => `${m.back}; sleep 0.6`],
  ['there and back', 6, (m) => `${m.back}; sleep 0.5; ${m.on}; sleep 0.3`],
  ['second swipe at once', 7, (m) => `${m.back}; ${m.on}; sleep 0.2`],
  ['two swipes one way', 9, (m) => `${m.back}; ${m.back}; sleep 0.2`],
  ['list still loading', 11, (m) => `${m.back}; sleep 0.5`, 'slow'],
  ['offline', 12, (m) => `${m.back}; sleep 0.5`, 'offline'],
  ['today, a swipe past the edge', 0, (m) => `${m.on}; sleep 0.3`],
  // A short drag held still: the engine sends it back, the app then steps by where the finger was lifted.
  ['sent back, still moving', 10, (m) => `${m.short}; sleep ${NOW}`],
  ['sent back, as the app steps', 8, (m) => `${m.short}; sleep 0.4`],
  ['sent back, after the app stepped', 13, (m) => `${m.short}; sleep 1.2`],
  ['on to today', 1, (m) => `${m.on}; sleep 0.5`],
  ['weekly range', 2, (m) => `${m.back}; sleep 0.5`, 'week'],
];
const OPS = ['edit', 'delete', 'add'];

export default async function foodSwipeEntries(ctx) {
  const { shell, sleep, device } = ctx;
  const r = (ctx.results.foodEntries = { table: [] });
  await shell('cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural');
  const page = await ctx.step('launch: fifteen days of food', () => ctx.launchLocal(ctx.inputs?.timer ? 'flow-food-swipe-timer' : 'flow-food-swipe'));
  await sleep(3000);
  r.engine = await page.evaluate(() => ({ ua: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0], scrollend: 'onscrollend' in window }));
  await shell('am force-stop com.google.android.apps.nexuslauncher');
  await ctx.waitFor({ clazz: 'android.webkit.WebView' });
  const { bounds } = await device.info({ clazz: 'android.webkit.WebView' });
  const width = await page.evaluate(() => innerWidth);
  const k = bounds.width / width;
  const X = (css) => Math.round(bounds.x + css * k);
  const Y = (css) => Math.round(bounds.y + css * k);
  const tapCmd = ([x, y]) => `input tap ${X(x)} ${Y(y)}`;

  await page.evaluate(() => {
    const today = new Date();
    // Days back from today of a "dd.mm" the user can read; the scene spans 15 days.
    const daysBack = (text) => {
      const m = /(\d\d)\.(\d\d)/.exec(text);
      if (!m) return null;
      for (let n = 0; n < 40; n++) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - n);
        if (d.getDate() === +m[1] && d.getMonth() + 1 === +m[2]) return n;
      }
      return null;
    };
    const g = (window.__gate = { downs: [], ops: [], slow: 0, daysBack });
    const text = (id) => document.getElementById(id).textContent;
    g.screen = () => {
      const strip = document.getElementById('food-days');
      return { day: daysBack(text('food-date-text')), date: text('food-date-text'), chip: text('food-date-chip'), pos: +(strip.scrollLeft / strip.clientWidth).toFixed(3) };
    };
    const rowOf = (t) => {
      const row = t.closest?.('.wg-food-item-row');
      return row && { name: row.querySelector('.wg-row__title').textContent.trim(), kcal: parseInt(row.querySelector('.wg-row__value').textContent, 10) };
    };
    window.addEventListener('touchstart', (e) => { g.downs.push({ ...g.screen(), row: rowOf(e.target) }); }, { capture: true, passive: true });
    // The entry a tap opens belongs to the finger-down before it.
    window.addEventListener('click', (e) => {
      const on = e.target.closest('#add-food-inline-btn') ? 'add' : e.target.closest('#food-list .wg-swipe__more') ? 'more' : e.target.closest('#food-list .wg-food-item-row') ? 'row' : null;
      if (on) g.ops.push({ on, down: g.downs.at(-1), atClick: g.screen() });
    }, true);
    const real = window.apiCall;
    window.apiCall = async (url, method = 'GET', ...rest) => {
      if (g.slow && method === 'GET' && url.startsWith('/api/food/')) await new Promise((go) => { setTimeout(go, g.slow); });
      return real(url, method, ...rest);
    };
  });
  const logs = async () => (await page.evaluate(() => window.__wgQA.foodLogs())).split('\n');
  const screen = () => page.evaluate(() => window.__gate.screen());
  const open = () => page.evaluate(() => ['food-add-sheet', 'food-modal'].find((id) => !document.getElementById(id).classList.contains('hidden')) || null);
  const text = (id) => page.evaluate((i) => document.getElementById(i).textContent.trim(), id);
  const press = (sel) => page.evaluate((s) => document.querySelector(s).click(), sel);
  const until = async (fn, ms, step = 150) => {
    for (const end = Date.now() + ms; ;) {
      const v = await fn();
      if (v || Date.now() > end) return v;
      await sleep(step);
    }
  };
  const settled = async () => {
    let last = '';
    for (let i = 0; i < 40; i++) {
      await sleep(350);
      const now = JSON.stringify([await screen(), await page.evaluate(() => document.getElementById('food-list').textContent)]);
      if (now === last) return screen();
      last = now;
    }
    return screen();
  };
  const go = async (n) => {
    await page.evaluate(async (d) => {
      await window.DataStore.invalidateTags(['food']);
      const f = document.getElementById('food-date-filter');
      const at = new Date();
      at.setDate(at.getDate() - d);
      f.value = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
      f.dispatchEvent(new Event('change', { bubbles: true }));
      window.scrollTo(0, 0);
    }, n);
    const s = await settled();
    if (s.day !== n || s.pos !== 1) throw new Error(`could not stand on day ${n}: ${JSON.stringify(s)}`);
  };
  const middle = (sel) => page.evaluate((q) => {
    const b = [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect()).find((c) => c.width && c.top > 4 &&c.bottom < innerHeight - 80);
    return b && [b.left + b.width / 2, b.top + b.height / 2];
  }, sel);
  const menu = () => middle('#food-list .wg-menu:not([hidden]) .wg-menu__item--danger');
  // A stored line is "id name weight calories eaten_at"; its local day and time in the page's zone.
  const when = (line) => page.evaluate((iso) => {
    const d = new Date(iso);
    const now = new Date();
    return {
      day: Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000),
      at: d.getHours() * 60 + d.getMinutes(),
    };
  }, line.split(' ').at(-1));
  // What a sheet's own text says: "Now 23:00", "Yesterday 12:30", "Mon 21.12 12:30".
  const sheetSays = (label) => page.evaluate((t) => {
    const hm = /(\d\d):(\d\d)/.exec(t);
    const day = /Now|Today/.test(t) ? 0 : /Yesterday/.test(t) ? 1 : window.__gate.daysBack(t);
    return { label: t, day, at: hm && +hm[1] * 60 + +hm[2] };
  }, label);

  const mismatch = async (what, row) => {
    r.mismatch = { what, ...row, downs: await page.evaluate(() => window.__gate.downs.slice(-4)) };
    ctx.log('MISMATCH', JSON.stringify(r.mismatch));
    await ctx.shot('mismatch');
    throw new Error(`MISMATCH ${what}: ${JSON.stringify(r.mismatch)}`);
  };
  const y = await page.evaluate(() => { const b = document.getElementById('food-macros-card').getBoundingClientRect(); return b.top + b.height * 0.55; });
  const swipe = (x0, x1) => `input swipe ${X(width * x0)} ${Y(y)} ${X(width * x1)} ${Y(y)} 90`;
  const finger = (type, x) => `input motionevent ${type} ${X(width * x)} ${Y(y)}`;
  const moves = {
    back: swipe(0.25, 0.75), on: swipe(0.8, 0.3),
    short: `${finger('DOWN', 0.3)}; ${[0.35, 0.4, 0.45, 0.5, 0.55].map((x) => finger('MOVE', x)).join('; ')}; sleep 0.3; ${finger('UP', 0.55)}`,
  };
  let count = 0;

  const entry = async (op, [situation, start, before, mode], extra = {}) => {
    const id = `${op[0].toUpperCase()}${++count}`;
    const row = { id, op, situation, ...extra };
    try {
      await page.evaluate((week) => document.querySelector(`#food-macros-toggle [data-range="${week ? 'week' : 'day'}"]`).click(), mode === 'week');
      await settled();
      await go(start);
      const stored = await logs();
      const target = await middle({ edit: '#food-list .wg-food-item-row .wg-row__title', delete: '#food-list .wg-swipe__more', add: '#add-food-inline-btn' }[op]);
      if (!target) throw new Error(`nothing to tap for ${op}`);
      if (await menu()) row.menuBefore = true; // left open by the entry before (run 51438762718): named; the tap closes it
      if (mode === 'offline') { await shell('svc wifi disable'); await shell('svc data disable'); await sleep(2500); row.online = await page.evaluate(() => navigator.onLine); }
      if (mode === 'slow') await page.evaluate(() => { window.__gate.slow = 700; });
      await page.evaluate(() => { window.__gate.downs = []; window.__gate.ops = []; });
      await shell(`${before(moves)}; ${tapCmd(target)}`);
      // A tap that only stopped the page, or met a list not drawn yet, opens nothing: tap again.
      const opened = () => page.evaluate(() => window.__gate.ops.at(-1));
      // The list drawn a second time (stored rows first, then the fresh ones) takes an open menu with it.
      // On the sliding page a tap meant for a row's menu can hit the row: what opened is what is judged.
      const ready = async () => ({ 'food-add-sheet': 'add', 'food-modal': 'edit' })[await open()] || (op !== 'add' && (await menu()) && (await sleep(300), await menu()) && 'delete');
      row.taps = 1;
      while ((await until(ready, 900)) !== 'add' && (await sleep(500), !(row.op = await ready()))) {
        if (++row.taps > 8) throw new Error(`${situation}: eight taps opened nothing: ${JSON.stringify([target, await page.evaluate(() => [window.__gate.downs, window.__gate.ops.length])])}`);
        await shell(tapCmd(target));
      }
      const { down } = await opened();
      row.screen = down;
      if (situation.startsWith('sent back')) {
        row.from = start;
        // After the lift: where the strip stood, in widths (1, then 0 = sent back, then the app's step).
        row.strip = await page.evaluate((n) => window.__swipeTrace.at(-n)?.at.map((p) => p[1]), row.taps + 1);
        if (situation.endsWith('stepped') && down.day !== start + 1) throw new Error(`${situation}: the app did not step: ${JSON.stringify(row)}`);
      }
      if (row.op === 'add') await addEntry(id, row, stored, extra);
      else await changeEntry(row.op, id, row, stored);
      row.ok = true;
      r.table.push(row);
      ctx.log('entry', JSON.stringify(row));
    } finally {
      await page.evaluate(() => { window.__gate.slow = 0; });
      if (mode === 'offline') { await shell('svc wifi enable'); await shell('svc data enable'); await sleep(1500); }
    }
  };

  const changed = async (stored, ms) => {
    const same = stored.join('\n');
    await until(async () => (await logs()).join('\n') !== same, ms, 400);
    await sleep(700); // a second write would show here
    const now = await logs();
    return { gone: stored.filter((l) => !now.includes(l)), added: now.filter((l) => !stored.includes(l)) };
  };

  const changeEntry = async (op, id, row, stored) => {
    const { screen: down } = row;
    // The row under the finger, by its text, must be one of the day on screen. None there: a slow list
    // was drawn between the finger's down and up (run 51384910809); the stored day below still decides.
    const same = stored.filter((l) => { const p = l.split(' '); return Math.round(+p.at(-2)) === down.row?.kcal && l.includes(` ${down.row.name} `); });
    const days = new Set(await Promise.all(same.map(async (l) => (await when(l)).day)));
    row.rowDay = down.row ? [...days] : 'drawn under the finger';
    if (down.row && (days.size !== 1 || !days.has(down.day))) await mismatch('the row under the finger is of another day than the date on screen', row);
    if (op === 'edit') {
      if (!(await until(open, 3000))) throw new Error('no edit sheet');
      const end = await settled();
      if (end.day !== down.day) await mismatch('the day changed under the open sheet', row);
      await page.fill('#food-name', id);
      await press('#food-modal-save-btn');
    } else {
      await shell(tapCmd(await menu()));
    }
    const d = await changed(stored, 12_000); // a delete is stored when its Undo toast ends
    row.diff = d;
    if (d.gone.length !== 1 || d.added.length !== (op === 'edit' ? 1 : 0)) await mismatch('not exactly one entry changed', row);
    row.stored = await when(d.gone[0]);
    if (row.stored.day !== down.day) await mismatch('the entry is of another day than the one on screen', row);
    if (op === 'edit' && (d.added[0].split(' ')[0] !== d.gone[0].split(' ')[0] || d.added[0].split(' ').at(-1) !== d.gone[0].split(' ').at(-1))) await mismatch('the edit moved the entry', row);
  };

  const addEntry = async (id, row, stored, { pick, swipeOpen }) => {
    if (!(await until(open, 3000))) throw new Error('no Add sheet');
    row.sheetAtOpen = await text('food-add-time-label');
    const under = await screen();
    if (pick) {
      await page.evaluate(([n, hm]) => {
        const at = new Date();
        at.setDate(at.getDate() - n);
        const input = document.getElementById('food-add-datetime');
        input.value = `${[at.getFullYear(), at.getMonth() + 1, at.getDate()].map((x) => String(x).padStart(2, '0')).join('-')}T${hm}`;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, pick);
      row.sheetPicked = await text('food-add-time-label');
    }
    if (swipeOpen) {
      await settled();
      const before = await screen();
      const day = async () => `${await text('food-add-title')} ${(await text('food-add-time-label')).replace(/\d\d:\d\d/, '')}`; // another day is the title (med-26wb)
      const label = await day();
      await shell(`${moves.back}; sleep 0.4; ${moves.on}; sleep 0.4; ${moves.back}`);
      const after = await settled();
      row.swipedUnder = [before.day, after.day];
      if (after.day !== before.day) await mismatch('a swipe over the open sheet changed the day', row);
      if ((await day()) !== label) await mismatch('a swipe over the open sheet changed its day', row);
    }
    if ((await open()) !== 'food-add-sheet') throw new Error(`the Add sheet is gone: ${await open()}`);
    await press('#food-add-manual-btn');
    if (!(await until(async () => (await open()) === 'food-modal', 3000))) throw new Error('no manual form');
    for (const [f, v] of [['name', id], ['weight', '100'], ['carbs', '10'], ['protein', '10'], ['fat', '1']]) await page.fill(`#food-${f}`, v);
    const says = await sheetSays(await text('food-datetime-label'));
    row.sheet = says;
    const end = await settled();
    row.underSheet = [under.day, end.day];
    if (end.day !== under.day) await mismatch('the day changed under the open sheet', row);
    await press('#food-modal-save-btn');
    const d = await changed(stored, 8000);
    row.diff = d;
    if (d.gone.length || d.added.length !== 1) await mismatch('not exactly one entry added', row);
    row.stored = await when(d.added[0]);
    const late = row.stored.at - says.at;
    if (says.day === null || says.at === null) throw new Error(`cannot read the sheet: ${says.label}`);
    if (row.stored.day !== says.day || late !== 0) await mismatch('the entry is not at the day and time the sheet shows', row);
    if (!pick && row.stored.day !== under.day) await mismatch('the entry is not on the day on screen', row); // med-26wb
  };

  await ctx.step('entries right after a swipe', async () => {
    for (const s of SITUATIONS) for (const op of OPS) await entry(op, s);
    const [moving, after, thereBack, lost] = SITUATIONS;
    await entry('add', after, { pick: [2, '12:30'] });
    await entry('add', thereBack, { pick: [1, '08:15'] });
    await entry('add', after, { swipeOpen: true });
    await entry('add', moving, { swipeOpen: true });
    await entry('add', moving);
    for (const s of [moving, lost, thereBack, lost, moving, after]) await entry(s === after ? 'delete' : 'edit', s);
  });
  r.count = r.table.reduce((n, e) => ({ ...n, [e.op]: (n[e.op] || 0) + 1 }), {});
  ctx.log('foodEntries', JSON.stringify({ ...r, table: r.table.length }));
}
