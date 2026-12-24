// testscenarios/common/med-second-tap.yaml (bd med-jr5c): after a Take or Skip the next dose moves up
// under the finger. Android's own taps (`adb input tap`, both from ONE shell call) at the same point:
// only the first may write; one deliberate tap after the pause writes the next dose.
// results.secondTap.rows: per try the gap the page saw between the taps, and every dose write.
export const retry = false; // a wrong write must not pass on a second try
const GAPS = [120, 300, 900]; // ms wanted between the taps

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
      window.addEventListener('touchstart', (e) => window.__taps.push(e.timeStamp), { capture: true, passive: true });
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
  const undoAll = async () => {
    await page.evaluate(async () => {
      const ids = window.__writes.filter((w) => w.action !== 'undo').flatMap((w) => w.ids);
      if (ids.length) await window._tlAct('undo', [{ occIds: ids }]);
    });
    await sleep(2500);
    // The next try starts without the last one's toasts over its button.
    await page.evaluate(() => {
      document.querySelectorAll('.wg-toast').forEach((t) => t._wgDismiss());
      window.__writes.length = 0;
      window.__taps.length = 0;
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
  ];
  for (const [name, tab, first, second, third = first] of places) {
    const low = third !== first;
    await ctx.step(`${name}: a quick second tap writes nothing, a tap after the pause writes one dose`, async () => {
      await page.evaluate((t) => window.switchTab(t), tab);
      if (tab === 'meds') await page.locator('.med-tab[data-tab="timeline"]').click();
      await sleep(1500);
      for (const gap of GAPS) {
        const a = await point(first, low);
        const b = await point(second, low);
        // The second `input` costs its own start-up on top of the sleep: the page's own clock says the gap.
        await shell(`${a} & sleep ${(gap / 1000).toFixed(3)}; ${b}; wait`);
        await sleep(2600);
        const quick = await writes();
        const taps = await page.evaluate(() => window.__taps.slice());
        const row = { name, asked: gap, gap: Math.round(taps[1] - taps[0]), taps: taps.length, quick: quick.map((w) => w.action) };
        r.rows.push(row);
        if (taps.length !== 2) throw new Error(`not two taps: ${JSON.stringify(row)}`);
        if (row.gap >= 1500) row.invalid = 'the second tap came after the pause';
        else if (quick.length !== 1) throw new Error(`the second tap wrote too: ${JSON.stringify(row)}`);
        const open = await page.evaluate(() => !document.getElementById('med-confirm-modal').classList.contains('hidden'));
        if (open) throw new Error(`the second tap opened the next dose: ${JSON.stringify(row)}`);
        await shell(await point(third));
        await sleep(1200);
        row.deliberate = (await writes()).slice(quick.length).map((w) => w.action);
        if (row.deliberate.length !== 1 || (low && row.deliberate[0] !== 'undo')) throw new Error(`the deliberate tap: ${JSON.stringify(row)}`);
        await undoAll();
      }
      if (!r.rows.some((x) => x.name === name && !x.invalid)) throw new Error(`${name}: no second tap came inside the pause`);
    });
  }
  ctx.log('secondTap', JSON.stringify(r));
}
