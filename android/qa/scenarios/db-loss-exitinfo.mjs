// med-4kmt.1, throwaway: what does Android itself remember about how the process ended (ApplicationExitInfo,
// read through dumpsys, no app code)? And how long does a real swipe out of the recents list take?
export const retry = false;
const TRIES = 3;

export default async function dbLossExitInfo(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossExitInfo = { rows: [] });
  r.sdk = await shell('getprop ro.build.version.sdk');
  const alive = async () => shell(`pidof ${pkg}`).catch(() => '');
  const gone = async (ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (!(await alive())) return true; return false; };
  const listed = async () => (await shell('dumpsys activity recents')).split('\n').some((x) => /\* Recent #/.test(x) && x.includes(`:${pkg}`));
  const how = {
    'force-stop': () => shell(`am force-stop ${pkg}`),
    'swiped from recents': async () => {
      await shell('input keyevent KEYCODE_APP_SWITCH; sleep 2.5');
      for (let i = 0; i < 8 && (await listed()); i++) await shell(`input swipe 540 1300 540 100 ${200 + i * 60}; sleep 2`);
      if (await listed()) throw new Error('the swipe never registered');
    },
    'am kill in the background': async () => {
      await shell('input keyevent KEYCODE_HOME'); await sleep(3000);
      for (let i = 0; i < 10 && (await alive()); i++) { await shell(`am kill ${pkg}`); await sleep(500); }
    },
    'kill -9': async () => shell(`kill -9 ${await alive()}`),
    'am crash': () => shell(`am crash ${pkg}`),
  };
  for (let i = 0; i < TRIES; i++) for (const [name, act] of Object.entries(how)) {
    const row = { name, i };
    try {
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      await sleep(4000);
      const pid = await alive();
      await act();
      row.ended = await gone(20_000);
      await sleep(1500);
      const text = await shell(`dumpsys activity exit-info ${pkg}`);
      const rec = text.split('ApplicationExitInfo #').find((x) => x.includes(`pid=${pid} `)) || '';
      row.info = Object.fromEntries(['reason', 'subreason', 'status', 'importance', 'description'].map((k) => [k, (new RegExp(`(?:^|\\s)${k}=(.*?)(?= \\w+=|\\n|$)`).exec(rec) || [])[1]]));
      if (!rec) row.raw = text.slice(0, 600);
    } catch (e) { row.error = String(e?.message || e).slice(0, 200); }
    r.rows.push(row);
    log('EXIT', JSON.stringify(row));
    await shell(`am force-stop ${pkg}`); await sleep(1500);
  }
}
