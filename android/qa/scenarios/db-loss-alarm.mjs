// med-4kmt.1, throwaway. Part 1: does a reminder set before the loss still ring? The empty page
// (same package, never calls notifications.schedule) stands in for a loss screen that holds the normal
// page back. Part 2: a half record at the log's end, and two things an app could do to its own files
// before the WebView opens them. Findings, never failures.
import { makeLab } from '../db-loss-lib.mjs';
import { addDueMed, killApp } from './reminders-offline.mjs';
export const retry = false;
const ROUNDS = 2; // of the alarm plan
const GUARD_TRIES = 5; // per subject and arm

export default async function dbLossAlarm(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossAlarm = { alarm: [], guard: [], errors: [] });
  const lab = await makeLab(ctx);
  const { app, bare } = lab.subjects;
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  const guard = async (name, fn) => {
    try { await fn(); } catch (e) { r.errors.push({ name, error: String(e?.stack || e).slice(0, 600) }); log('CASE ERROR', name, e?.stack || e); await lab.stop(); await lab.gone(); }
  };
  const deviceNow = async () => Number(await shell('date +%s'));
  /** Our pending alarms' trigger times, s. */
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"`).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => Math.round(Number((l.match(/origWhen (\d+)/) || [])[1]) / 1000));
  const phone = async () => ({ rows: (await lab.outside()).reminderRows, alarms: await alarms() });
  const shellLog = async (t) => (await shell(`logcat -d -v epoch -T ${t} -s Notifications:*`)).split('\n').filter((l) => /arm |fire /.test(l)).map((l) => l.trim());

  await ctx.step('seed', async () => { await lab.seedApp(); await lab.keep(app, 'logs'); });

  // [name, damage, how it stopped, what is opened afterwards]
  const plan = [
    ['no loss, killed, not opened', false, 'kill', null],
    ['loss, killed, not opened', true, 'kill', null],
    ['loss, killed, app opened', true, 'kill', app],
    ['loss, killed, stand-in opened', true, 'kill', bare],
    ['no loss, force-stop, not opened', false, 'force-stop', null],
    ['no loss, force-stop, app opened', false, 'force-stop', app],
    ['loss, force-stop, app opened', true, 'force-stop', app],
    ['loss, force-stop, stand-in opened', true, 'force-stop', bare],
  ];
  for (let round = 0; round < ROUNDS; round++) {
    for (const [name, damage, how, open] of plan) {
      await guard(`${name} #${round}`, async () => {
        await lab.stop(); await lab.gone();
        await lab.putBack(app, 'logs');
        const t = await lab.now();
        const page = await lab.start(app);
        const med = {};
        await addDueMed(ctx, page, med, 150_000);
        const row = { name, round, slot: med.slotUnix, set: await phone() };
        if (how === 'kill') await killApp(ctx); else { await lab.stop(); await lab.gone(); }
        row.afterStop = await phone();
        if (damage) {
          const f = (await lab.files(app)).filter((x) => /\.log$/.test(x.name)).sort((a, b) => a.name.localeCompare(b.name)).at(-1);
          await lab.flip(`${app.dir}/${f.name}`, Math.floor(f.size / 2));
        }
        if (open) {
          const t2 = await lab.now();
          await lab.start(open);
          await sleep(6000); // the page's recompute is debounced
          row.reported = (await lab.logs(t2)).opens.some((o) => o.dataLoss === 'total');
          row.afterOpen = await phone();
          await ctx.shot(`db-loss-alarm-${round}-${plan.findIndex((p) => p[0] === name)}-opened`).catch(() => {});
        }
        row.leadLeft = med.slotUnix - (await deviceNow()); // must be > 0, or the try says nothing
        while ((await deviceNow()) < med.slotUnix + 45) await sleep(3000);
        row.log = await shellLog(t);
        row.rang = row.log.some((l) => l.includes('fire posted') && l.includes(`through=${med.slotUnix} `));
        row.shade = (await shell('cmd notification list')).split('\n').filter((l) => l.split('|')[1] === pkg).length;
        row.inShade = (await shell('dumpsys notification --noredact')).includes(med.name);
        row.end = await phone();
        r.alarm.push(row);
        lab.record({ alarm: row });
        log('ALARM', JSON.stringify({ ...row, log: row.log.slice(-4) }));
      });
    }
  }

  // Part 2.
  await ctx.step('seed the empty page', async () => {
    await lab.stop(); await lab.gone();
    const page = await lab.start(bare);
    for (let n = 0; n < 200; n++) await page.evaluate((x) => window.bare.save(x), n);
    await lab.stop(); await lab.gone();
    await lab.keep(bare, 'logs');
  });
  const end = (l) => l.last.off + 7 + l.last.len;
  const arms = {
    'left as it is': async () => {},
    'half record trimmed': async (s, l) => shell(`truncate -s ${end(l)} ${s.dir}/${l.name}`),
    'empty next log added': async (s) => {
      const top = Math.max(...(await lab.files(s)).map((f) => Number((/(\d{6})/.exec(f.name) || [])[1] || 0)));
      await lab.as(`touch ${s.dir}/${String(top + 1).padStart(6, '0')}.log`);
    },
  };
  for (let i = 0; i < GUARD_TRIES; i++) {
    for (const s of [app, bare]) {
      for (const [arm, act] of Object.entries(arms)) {
        await guard(`${arm} ${s.name} #${i}`, async () => {
          await lab.stop(); await lab.gone();
          await lab.putBack(s, 'logs');
          const whole = (await lab.inspect(s)).log;
          await shell(`truncate -s ${end(whole) - Math.ceil(whole.last.len / 2)} ${s.dir}/${whole.name}`);
          const cut = (await lab.inspect(s)).log;
          await act(s, cut);
          const row = { arm, subject: s.name, i, tail: cut.tail, starts: [] };
          for (let k = 0; k < 3; k++) {
            const t = await lab.now();
            const page = await lab.start(s);
            await sleep(3000);
            const st = await lab.state(s, page);
            await lab.saveByHand(s, page, 5000 + i * 10 + k);
            await lab.waitSaved(t, 5000 + i * 10 + k);
            const l = await lab.logs(t);
            await lab.stop(); await lab.gone();
            row.starts.push({ seed: Object.keys(st.seed || {}).length, ns: st.ns?.length, loss: l.lossLine, total: l.opens.some((o) => o.dataLoss === 'total'), bad: (await lab.inspect(s)).log?.bad });
          }
          row.lost = row.starts.some((x) => x.loss || x.total);
          r.guard.push(row);
          lab.record({ guard: row });
          log('GUARD', JSON.stringify(row));
        });
      }
    }
  }
}
