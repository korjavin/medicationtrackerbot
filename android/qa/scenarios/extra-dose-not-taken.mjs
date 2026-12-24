// testscenarios/common/extra-dose-not-taken-is-never-due.yaml (bd med-25pa), local mode, a real medication: an extra
// dose (logged by hand, past or a few seconds ahead) is set to "Not taken" in the Meds timeline. It must not ring, keep
// a row in the shell or be due on Today; the planned dose of the same medication rings once and stays in the shade.
// Without the fix (an APK with the old web/domain, runs 51640980510 and 51641085173) the extra dose rang.
// An extra dose E "hour" lies one hour before the planned one P, plus `delta` s: its first repeat is due at P + delta.
// "own": E itself is P + delta. `save`: when "Not taken" is saved, in s from P.

export const retry = false;

const PKG = process.env.QA_PKG || 'com.example.medtracker';
const PREFS = `/data/user_de/0/${PKG}/shared_prefs/reminders.xml`;
const TRIES = [
  { base: 'hour', delta: 0, save: -25 },
  { base: 'hour', delta: -3, save: -25 },
  { base: 'hour', delta: 3, save: -25 },
  { base: 'hour', delta: 9, save: 8 }, // the list goes out 2 s after the save: due just before it
  { base: 'hour', delta: 13, save: 8 }, // due just after it
  { base: 'own', delta: 4, save: -25 },
  // The same second as the planned one: both share one row and one notification, so no check here can tell them apart
  // in the shell. Only one ring, the state, Today's due doses and the timeline are checked.
  { base: 'own', delta: 0, save: -25 },
  { base: 'own', delta: 9, save: 8 },
  { base: 'own', delta: 13, save: 8 },
];
const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function extraDoseNotTaken(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.extraDose = { tries: [] });
  const failures = [];
  const check = (t, cond, what) => { if (!cond) { (t.wrong ||= []).push(what); failures.push(`${t.name}: ${what}`); } };
  const note = (t) => { r.tries.push(t); ctx.log('extra-dose', JSON.stringify(t)); };
  const deviceNow = async () => Number(await shell('date +%s.%N'));
  const until = async (sec) => { await shell(`while [ $(date +%s) -lt ${Math.floor(sec)} ]; do sleep 0.05; done`); };
  /** The tags in the shade. */
  const shade = async () => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|')).filter((k) => k[1] === pkg).map((k) => k[3]);
  const stored = async () => JSON.parse((await shell(`run-as ${pkg} cat ${PREFS}`)).match(/name="rows">([^<]*)</)[1]
    .replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  const timesOf = async (tag) => (await stored()).filter((x) => x.tag === tag).map((x) => x.fireAtUnix).sort((x, y) => x - y);
  /** The shell's own lines from..to: rings (`through`: the latest time that was due) and received lists, in s from P. */
  const log = async (from, to, slot) => (await shell('logcat -d -v epoch -s Notifications:I')).split('\n').map((l) => {
    const t = Number((l.match(/^\s*(\d+\.\d+)/) || [])[1]);
    const fire = l.match(/: fire posted (\d+) of (\d+) due through=(\d+)/);
    if (fire && +fire[2]) return { t, ring: +fire[3] - slot, posted: +fire[1], due: +fire[2] };
    return /: schedule items=/.test(l) ? { t, list: l.match(/items=.*/)[0] } : null;
  }).filter((x) => x && x.t >= from && x.t <= to).map((x) => ({ ...x, t: +(x.t - slot).toFixed(2) }));
  const close = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    await shell(`am kill ${pkg}`);
    const pid = await shell(`pidof ${pkg}`).catch(() => '');
    if (pid) await shell(`kill -9 ${pid}`);
    await sleep(1000);
  };
  let page;
  /** Opens the app; from its first line on the page notes which tags each list it sends has. */
  const open = async () => {
    await shell(`am start -n ${pkg}/com.example.medtracker.MainActivity`);
    page = await ctx.attachPage();
    expect(page, 'no WebView page');
    await ctx.waitLocalReady(page);
    await watch();
  };
  const watch = () => page.evaluate(() => {
    const ln = window.LocalNotifications;
    if (ln.qaSend) return;
    ln.qaSend = ln.schedule;
    window.qaLists = [];
    ln.schedule = (items, openTags) => {
      window.qaLists.push({ at: Date.now() / 1000, tags: [...new Set(items.map((x) => x.tag))], open: openTags });
      return ln.qaSend.call(ln, items, openTags);
    };
  });
  /** A new daily medication, due at the next full minute at least `lead` s away. */
  const newDose = async (lead) => {
    const slot = Math.ceil(((await deviceNow()) + lead) / 60) * 60;
    const name = `QA ${slot}`;
    const id = await page.evaluate(async ([n, s]) => {
      const d = new Date(s * 1000);
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      await window.apiCall('/api/medications', 'POST', { name: n, dosage: '5mg', schedule: JSON.stringify({ type: 'daily', times: [hhmm] }) });
      await window.loadMeds();
      return (await window.apiCall('/api/medications', 'GET')).find((m) => m.name === n).id;
    }, [name, slot]);
    for (const end = Date.now() + 30_000; !(await timesOf(`s:${slot}`).catch(() => [])).length; await sleep(500)) expect(Date.now() < end, `no stored row for s:${slot}`);
    return { slot, name, id };
  };
  /** Today: how often its cards name the medication, and what they say. */
  const today = async (name) => {
    await page.evaluate(() => window.switchTab('today'));
    await sleep(3000);
    const text = await page.evaluate(() => [...document.querySelectorAll('#today-content [data-section="next-up"]')].map((e) => e.innerText.replace(/\s+/g, ' ')).join(' / '));
    return { named: text.split(name).length - 1, text: text.slice(0, 300) };
  };
  const dueIds = () => page.evaluate(async () => (await window.apiCall('/api/doses?status=due,snoozed')).map((x) => x.occId));
  const stateOf = (id, e) => page.evaluate(async ([i, s]) => {
    const at = new Date(s * 1000).toISOString();
    return (await window.apiCall(`/api/doses?from=${at}&to=${at}`)).find((x) => x.occId === i)?.state;
  }, [id, e]);
  /** The extra dose's row on the Meds timeline, as a finger finds it. */
  const row = (id) => page.locator(`#med-timeline-list .wg-timeline__row[data-occ-ids~="${id}"]`).first();
  /** Logs the extra dose, opens its sheet and picks "Not taken"; save() presses the button. */
  const extra = async ({ slot, id: med }, base, delta) => {
    const e = slot + delta - (base === 'hour' ? 3600 : 0);
    await page.evaluate(() => { window.switchTab('meds'); });
    await page.locator('.med-tab[data-tab="timeline"]').click({ timeout: 20_000 });
    const id = await page.evaluate(([m, s]) => window.logPastIntake(m, new Date(s * 1000).toISOString()).then((x) => x.id), [med, e]);
    expect(String(id).startsWith('intake-manual-'), `not an extra dose: ${id}`);
    await row(id).locator('.wg-row__title').click({ timeout: 20_000 });
    await page.locator('#med-confirm-state [data-dose-state="pending"]').click({ timeout: 20_000 });
    const save = async () => {
      await page.locator('#med-confirm-action-btn').click({ timeout: 20_000 });
      const saved = await deviceNow();
      await page.locator('#med-confirm-modal').waitFor({ state: 'hidden', timeout: 20_000 });
      return +(saved - slot).toFixed(1);
    };
    return { e, id, tag: `s:${e}`, save };
  };

  const one = async ({ base, delta, save }) => {
    const name = `${base} ${delta} saved ${save}`;
    const t = { name };
    // Another reminder would ring inside this try (up to 145 s to the planned dose, 41 s after it): let it pass first.
    for (;;) {
      const now = await deviceNow();
      const rows = await stored().catch(() => []); // no list yet: none
      const next = rows.find((x) => x.fireAtUnix > now - 2 && x.fireAtUnix < now + 200);
      if (!next) break;
      await until(next.fireAtUnix + 3);
    }
    const from = await deviceNow();
    const dose = await newDose(save < 0 ? 85 : 60);
    const { slot } = dose;
    const plan = `s:${slot}`;
    t.todayBefore = await today(dose.name);
    const x = await extra(dose, base, delta);
    const same = x.tag === plan;
    await until(slot + save);
    if (save > 0) {
      t.plannedBefore = (await shade()).includes(plan);
      check(t, t.plannedBefore, 'the planned dose was not in the shade before the change');
    }
    t.saved = await x.save();
    if (save < 0) check(t, t.saved < -5, `saved too late to prove anything: ${t.saved}`);
    await sleep(4000);
    t.state = await stateOf(x.id, x.e);
    t.shown = await row(x.id).getAttribute('data-state').catch(() => null);
    t.rowsAfter = same ? 'same second' : await timesOf(x.tag).then((l) => l.map((y) => y - slot));
    t.due = (await dueIds()).includes(x.id);
    t.today = await today(dose.name);
    await until(slot + 40);
    const l = await log(from, slot + 41, slot);
    t.rings = l.filter((y) => y.ring !== undefined);
    t.lists = l.filter((y) => y.list && y.t > t.saved).map((y) => y.t);
    const sent = (await page.evaluate(() => window.qaLists)).filter((y) => y.at > slot + t.saved);
    t.named = same ? 'same second' : sent.filter((y) => y.open?.includes(x.tag) || y.tags.includes(x.tag)).length;
    const s = await shade();
    t.shade = { planned: s.includes(plan), extra: !same && s.includes(x.tag) };
    t.dueEnd = await dueIds().then((ids) => ({ extra: ids.includes(x.id), planned: ids.includes(`intake-${dose.id}-${slot}`) }));
    check(t, t.shade.planned, 'the planned dose is not in the shade');
    check(t, t.rings.filter((y) => y.ring === 0).length === 1, 'the planned dose did not ring exactly once');
    check(t, sent.length > 0, 'no list after the change');
    // One alarm can post several tags: exactly one reminder was due in all, the planned one.
    check(t, t.rings.length === 1 && t.rings[0].due === 1 && t.rings[0].posted === 1, 'something else rang');
    check(t, t.state === 'skipped' && t.shown === 'skipped', `state ${t.state}, timeline ${t.shown}`);
    check(t, same || !t.rowsAfter.length, `rows of the extra dose: ${t.rowsAfter}`);
    check(t, same || !t.named, `${t.named} lists name the extra dose`);
    check(t, !t.shade.extra, 'the extra dose is in the shade');
    check(t, !t.due && !t.dueEnd.extra, 'the extra dose is due');
    check(t, t.dueEnd.planned, 'the planned dose is not due');
    if (save < 0 && !same) check(t, t.today.named === t.todayBefore.named, `Today names it ${t.today.named} times, before ${t.todayBefore.named}`);
    note(t);
  };

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await shell('logcat -G 16M');
  await ctx.step('local mode, repeats on', async () => {
    await ctx.launchLocal('today');
    page = await ctx.launchLocal(undefined, { extra: false });
    await watch();
    r.engine = await page.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]);
    await page.evaluate(() => window.apiCall('/api/reminders/repeat', 'POST', { med: 'default' }));
  });
  for (const spec of TRIES) {
    // One wrong or broken try does not hide the others.
    await ctx.step(`${spec.base} ${spec.delta} saved ${spec.save}`, () => one(spec))
      .catch(async (e) => {
        failures.push(`${spec.base} ${spec.delta} ${spec.save}: ${e.message}`);
        await close();
        await open();
      });
  }
  await ctx.shot('end');
  ctx.log('extraDose', JSON.stringify(r));
  await ctx.step('the extra dose never rang, the planned one once', async () => expect(!failures.length, failures.join('; ')));
}
