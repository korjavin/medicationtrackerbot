// testscenarios/common/med-second-tap.yaml (bd med-jr5c): after a Take or Skip the next dose moves up
// under the finger. Android's own taps (`adb input tap`, both from ONE shell call) at the same point:
// only the first may write; one deliberate tap after the pause writes the next dose.
// A busy try keeps the page's main thread busy across the end of the pause, so that a tap made in the
// pause is delivered after it. No try stops the run: all are made and counted, a wrong one fails it at the end.
// results.secondTap.rows, per try, in ms of the page's own clock from the first finger down: when the second
// finger went down (`gap`), when its click arrived and when the pause ended; the doses to take there were
// (`takes`), every dose write, and `valid`: the reason when the try did not test the pause.
export const retry = false; // a wrong write must not pass on a second try
const BUSY = 'busy';
const TRIES = [[120], [300], [900], [900, BUSY]]; // ms wanted between the taps
// The workflow runs this in three jobs (QA_PART): 1 = the five places, 2 and 3 = Today's Take 24 times each.
const PART = process.env.QA_PART;
const TODAY_VALID = 20; // of the 24 below, at least so many must have tested the pause,
const TODAY_LATE = 8; // and in so many the second click must have come after its end
const TODAY_TRIES = Array.from({ length: 24 },(_, i) => (i % 2 ? [900, BUSY] : [[120, 300, 600, 900][(i / 2) % 4]]));

export default async function medsSecondTap(ctx) {
  const { shell, sleep, device } = ctx;
  const r = (ctx.results.secondTap = { rows: [] });
  await shell(`pm clear ${ctx.pkg}`);
  await shell(`pm grant ${ctx.pkg} android.permission.POST_NOTIFICATIONS`);
  const page = await ctx.step('fixture: doses at 08:20, 09:00 and 09:30 plus older ones', async () => {
    const p = await ctx.launchLocal('today-doses');
    await sleep(3000);
    await p.evaluate(async () => {
      window.localStorage.setItem('wg.notifyPermission.asked', '1');
      for (const [name, time] of [['QA early', '08:20'], ['QA late', '09:30']]) {
        await window.apiCall('/api/medications', 'POST', { name, dosage: '1mg', schedule: JSON.stringify({ type: 'daily', times: [time] }) });
      }
      await window.loadMeds();
      window.__taps = [];
      window.__writes = [];
      window.__late = [];
      window.addEventListener('touchstart', (e) => window.__taps.push(e.timeStamp), { capture: true, passive: true });
      // How long a busy page kept each click: one made in the pause can come after it.
      window.addEventListener('click', (e) => {
        const paused = !!document.querySelector('[data-section="next-up"] [aria-disabled], #med-timeline-list [aria-disabled]');
        window.__late.push({ at: performance.now(), end: window.__pausedAt + 1500, paused });
        if (!window.__busy) return;
        window.__busy = false;
        setTimeout(() => { while (performance.now() < window.__pausedAt + 1550); }, 700);
      }, true);
      const startPause = window._startDosePause;
      window._startDosePause = () => { window.__pausedAt = performance.now(); startPause(); };
      const real = window.offlineAwareApiCall;
      const seen = async (url, method = 'GET', ...rest) => {
        if (url === '/api/doses/act' && method === 'POST') window.__writes.push({ action: rest[0].action, ids: rest[0].occ_ids });
        return real(url, method, ...rest);
      };
      Object.setPrototypeOf(seen, real);
      window.offlineAwareApiCall = seen;
      window.apiCallDirect = seen;
    });
    r.engine = await p.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]);
    await shell('am force-stop com.google.android.apps.nexuslauncher'); // its "isn't responding" dialog (workout-swipe.mjs)
    await ctx.waitFor({ clazz: 'android.webkit.WebView' });
    return p;
  });

  // The centre of `selector`'s first visible match, in screen pixels. low: first bring it to where the
  // toast comes up, just above the tab bar.
  const point = async (selector, low = false) => {
    const c = await page.evaluate(([s, toToast]) => {
      const e = [...document.querySelectorAll(s)].find((x) => x.offsetParent);
      if (!e) return null;
      if (toToast) {
        window.scrollTo(0, 0);
        document.getElementById('today-content').style.paddingTop = '';
        const want = document.querySelector('.wg-tabbar').getBoundingClientRect().top - 36;
        const box = e.getBoundingClientRect();
        document.getElementById('today-content').style.paddingTop = `${Math.max(0, want - box.top - box.height / 2)}px`;
      } else if (!e.closest('.wg-toast')) e.scrollIntoView({ block: 'center' });
      const b = e.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: innerWidth };
    }, [selector, low]);
    if (!c) throw new Error(`nothing to tap: ${selector}`);
    const { bounds } = await device.info({ clazz: 'android.webkit.WebView' });
    const k = bounds.width / c.w;
    return `input tap ${Math.round(bounds.x + c.x * k)} ${Math.round(bounds.y + c.y * k)}`;
  };
  const writes = () => page.evaluate(() => window.__writes.slice());
  // The QA page's clock back to 09:01: five minutes past its time the 09:00 dose is a missed one, and
  // Today has no second Take to move up any more (run 51495882369).
  const setClock = () => page.evaluate(() => { window.Date.wgQAShift -= Date.now() - new Date().setHours(9, 1, 0, 0); });
  const undoAll = async () => {
    await setClock();
    await page.evaluate(async () => {
      const ids = window.__writes.filter((w) => w.action !== 'undo').flatMap((w) => w.ids);
      if (ids.length) await window._tlAct('undo', [{ occIds: ids }]);
    });
    await sleep(2500);
    // The next try starts without the last one's toasts over its button, or a sheet it opened.
    await page.evaluate(() => {
      document.querySelectorAll('.wg-toast').forEach((t) => t._wgDismiss());
      if (!document.getElementById('med-confirm-modal').classList.contains('hidden')) window.closeMedicationConfirmModal();
      window.__writes.length = 0;
    });
  };

  const TIMELINE = '#med-timeline-list .wg-tl-focus .wg-timeline__row[data-state="due"]';
  const TODAY = '#today-content [data-section="next-up"]';
  const places = [
    ['Timeline Take', 'meds', `${TIMELINE} .wg-btn--primary`, `${TIMELINE} .wg-btn--primary`],
    ['Timeline Skip', 'meds', `${TIMELINE} .wg-btn--ghost`, `${TIMELINE} .wg-btn--ghost`],
    ['Timeline Take, then Skip', 'meds', `${TIMELINE} .wg-btn--primary`, `${TIMELINE} .wg-btn--ghost`],
    ['Today Take', 'today', `${TODAY} [data-action="take"]`, `${TODAY} [data-action="take"]`],
    // The toast comes up under the finger: its Undo must not take the dose back until the deliberate tap.
    ['Today Take under the toast', 'today', `${TODAY} [data-action="take"]`, `${TODAY} [data-action="take"]`, '.wg-toast__undo'],
    ['Today Take, many tries', 'today', `${TODAY} [data-action="take"]`, `${TODAY} [data-action="take"]`, undefined, TODAY_TRIES, TODAY_VALID, TODAY_LATE],
  ].filter((p) => !PART || (PART === '1') === !p[5]);
  // What one try did, in `row`: `wrong` when the app did something it must not, `invalid` when the
  // taps did not test the pause.
  const attempt = async (row, first, second, third, low) => {
    row.takes = await page.evaluate(([busy, sel]) => {
      window.__taps.length = 0;
      window.__late.length = 0;
      window.__busy = busy;
      return [...document.querySelectorAll(sel)].filter((x) => x.offsetParent).length;
    }, [row.busy, second]);
    const a = await point(first, low);
    const b = await point(second, low);
    // The second `input` costs its own start-up on top of the sleep: the page's own clock says the gap.
    await shell(`${a} & sleep ${(row.asked / 1000).toFixed(3)}; ${b}; wait`);
    await sleep(row.busy ? 3600 : 2600);
    const quick = await writes();
    const taps = await page.evaluate(() => window.__taps.slice());
    const click = (await page.evaluate(() => window.__late.slice()))[1];
    row.taps = taps.length;
    row.gap = taps.length > 1 ? Math.round(taps[1] - taps[0]) : null;
    row.arrived = click ? Math.round(click.at - taps[0]) : null;
    row.pauseEnd = click ? Math.round(click.end - taps[0]) : null;
    // The case itself: the finger went down in the pause, the click came when it was over.
    row.afterEnd = !!click && !click.paused && click.at >= click.end;
    row.quick = quick.map((w) => w.action);
    const open = await page.evaluate(() => !document.getElementById('med-confirm-modal').classList.contains('hidden'));
    if (taps.length !== 2) row.invalid = `${taps.length} taps reached the page, not two`;
    else if (row.gap >= 1500) row.invalid = 'the second tap came after the pause';
    else if (row.name.startsWith('Today') && row.takes < 2) row.invalid = 'no second Take on Today';
    // Two writes are wrong whenever the taps came inside the pause, and no write means the first tap was lost.
    if (!row.invalid && quick.length !== 1) row.wrong = `${quick.length} writes from the quick taps`;
    else if (!row.invalid && open) row.wrong = 'the second tap opened the next dose';
    if (row.invalid || row.wrong) return;
    const next = await point(third).catch(() => null);
    if (!next) { row.invalid = 'no next dose came up that the second tap could have taken'; return; }
    await shell(next);
    await sleep(1200);
    row.deliberate = (await writes()).slice(quick.length).map((w) => w.action);
    if (row.deliberate.length !== 1 || (low && row.deliberate[0] !== 'undo')) row.wrong = 'the deliberate tap';
  };
  const failures = [];
  for (const [name, tab, first, second, third = first, tries = TRIES, needed = 1, neededLate = 0] of places) {
    const low = third !== first;
    await ctx.step(`${name}: a quick second tap writes nothing, a tap after the pause writes one dose`, async () => {
      await setClock();
      await page.evaluate((t) => window.switchTab(t), tab);
      if (tab === 'meds') await page.locator('.med-tab[data-tab="timeline"]').click();
      await sleep(1500);
      const rows = [];
      for (const [asked, busy] of tries) {
        const row = { name, asked, busy: !!busy };
        rows.push(row);
        r.rows.push(row);
        await attempt(row, first, second, third, low).catch((e) => { row.wrong = String(e?.message || e).split('\n')[0]; });
        row.valid = row.invalid ? `no: ${row.invalid}` : 'yes';
        ctx.log('try', JSON.stringify(row));
        await undoAll();
      }
      const valid = rows.filter((x) => !x.invalid);
      const count = {
        name,
        tries: rows.length,
        valid: valid.length,
        busy: valid.filter((x) => x.busy).length,
        afterEnd: valid.filter((x) => x.afterEnd).length,
        invalid: rows.length - valid.length,
        wrong: rows.filter((x) => x.wrong).length,
      };
      (r.counts ||= []).push(count);
      ctx.log('count', JSON.stringify(count));
      if (count.wrong) throw new Error(`wrong tries: ${JSON.stringify(count)}`);
      if (count.valid < needed || count.afterEnd < neededLate) throw new Error(`too few valid tries (${needed}, ${neededLate} after the end): ${JSON.stringify(count)}`);
    }).catch((e) => failures.push(e.message));
  }
  ctx.log('secondTap', JSON.stringify(r));
  if (failures.length) throw new Error(failures.join('; '));
}
