// bd med-ls9g + med-xdze: "I took it at 12:00" in a voice call, with the planned 11:00 dose still open and
// its reminder in the shade, the account in Europe/Berlin on a phone in UTC: that one planned dose is stored
// at 12:00 Berlin time, its reminder goes and does not come back; a time still ahead is refused.
// The phone's own clock is moved, so the reminder and its repeats are the shell's real ones.
// No call is made: the emulator has no microphone, and a call needs ElevenLabs and a public server.
// Here window.CloudMCPDispatcher, where the voice tools end (elevenlabs-call.js), gets the calls the
// real model sent for this sentence. Proven: the app's handling, the zone, the stored dose, the stock, the reminder.
// Not proven: hearing, the ElevenLabs session, what the model chooses, mcp_call's params_json parsing.
// Red without the two fixes: "today 12:00" is not read, and log_past without `extra` is not refused.
export const retry = false;

const ZONE = 'Europe/Berlin';
const MED = 101;
const inZone = (t) => new Date(t).toLocaleTimeString('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' });
const expect = (cond, what) => { if (!cond) throw new Error(what); };

export default async function voiceDose(ctx) {
  const { shell, pkg, sleep } = ctx;
  const r = (ctx.results.voiceDose = {});
  const deviceNow = async () => Number(await shell('date +%s'));
  const setClock = async (unix) => {
    await shell(`date @${unix}`).catch(() => ''); // toybox may exit 1 after setting it
    expect(Math.abs((await deviceNow()) - unix) < 30, 'invalid setup: the clock did not move');
  };
  /** The shell's stored reminder rows. */
  const rows = async () => JSON.parse(((await shell(`run-as ${pkg} cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml 2>/dev/null; true`))
    .match(/name="rows">([^<]*)</)?.[1] || '[]').replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
  const posted = async (tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|'))
    .filter((k) => k[1] === pkg && k[3] === tag).length;
  const shade = async (name) => {
    await shell('cmd statusbar expand-notifications');
    await ctx.stableShot(name);
    await shell('cmd statusbar collapse');
  };

  // The dispatcher's answer, or { error, code } as a refusal throws it.
  const call = (page, op, params, write) => page.evaluate(async ({ op, params, write }) => {
    try {
      return await window.CloudMCPDispatcher.handle('mcp_call', { op, params, ...(write && { mode: 'write', intent: 'user asked during a voice call' }) });
    } catch (e) { return { error: String(e.message), code: e.code }; }
  }, { op, params, write });
  // The records themselves, plus what the app counts and still asks for.
  const stored = (page) => page.evaluate(async (med) => ({
    doses: (await (await import('/js/sync.js')).localRecordsPort().list('intake'))
      .filter((i) => !i.deleted && String(i.medication_id) === String(med) && i.status !== 'PENDING')
      .map((i) => ({ id: i.recordId, status: i.status, scheduled_at: i.scheduled_at, taken_at: i.taken_at })),
    stock: (await window.apiCall('/api/medications')).find((m) => String(m.id) === String(med)).inventory_count,
    due: (await window.apiCall('/api/doses?status=due,snoozed')).map((d) => d.occId),
  }), MED);

  let page;
  let slot; // today's 11:00 in Berlin, epoch s
  let tag;
  const started = { device: await deviceNow(), host: Date.now() };
  const was = { zone: await shell('getprop persist.sys.timezone'), autoTime: await shell('settings get global auto_time'), autoZone: await shell('settings get global auto_time_zone') };
  try {
    await shell('settings put global auto_time 0');
    await shell('settings put global auto_time_zone 0');

    await ctx.step('fixture: account in Berlin, phone in UTC at 07:00, one daily 11:00 medicine, 20 in stock', async () => {
      await shell(`pm clear ${pkg}`);
      await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
      await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
      await shell('cmd alarm set-timezone UTC');
      const now = await deviceNow();
      await setClock(now - (now % 86_400) + 7 * 3600); // the first boot, so today's dose is after the ledger cut
      page = await ctx.launchLocal();
      r.clock = await page.evaluate(async ({ zone, med }) => {
        window.localStorage.setItem('wg.notifyPermission.asked', '1');
        await window.apiCall('/api/firstrun/complete', 'POST', {});
        const vault = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        vault.data.tz = { current: zone, history: [], transition_plans: [], transitions: [] };
        vault.data.settings.timezone = zone;
        const created = new Date(Date.now() - 3 * 86_400_000);
        vault.data.medications = {
          items: [{ id: med, name: 'Ibuprofen', dosage: '200 mg', schedule: JSON.stringify({ type: 'daily', times: ['11:00'] }),
            archived: false, supplement: false, start_date: null, end_date: null, tz_shift_policy: 'flexible',
            inventory_count: 20, created_at: created.toISOString() }],
          intakes: [], restocks: [], schedules: [],
          stock: [{ id: `stock-${med}-${created.getTime()}-seed20`, medication_id: med, kind: 'audit', count: 20, at: created.toISOString(), seed: true }],
        };
        await window.CloudVault.importAll(JSON.stringify(vault));
        const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
        await window.apiCall('/api/tz-suggestion/dismiss', 'POST', { detected_tz: device }); // no "change your timezone?" dialog
        return { now: new Date().toISOString(), offset: new Date().getTimezoneOffset(), device };
      }, { zone: ZONE, med: MED });
      expect(r.clock.offset === 0 && r.clock.now.includes('T07:0'), `invalid setup, clock: ${JSON.stringify(r.clock)}`);
      await page.goto(`${ctx.LOCAL_ORIGIN}/`, { waitUntil: 'load' });
      await ctx.waitLocalReady(page);
      r.zone = await page.evaluate(async () => (await window.apiCall('/api/settings')).timezone);
      expect(r.zone === ZONE, `invalid setup: the account is in ${r.zone}`);
      for (const end = Date.now() + 60_000; ; await sleep(1000)) {
        slot = (await rows()).find((x) => (x.medIds || []).map(String).includes(String(MED)))?.slotUnix;
        if (slot) break;
        expect(Date.now() < end, 'invalid setup: no reminder rows');
      }
      tag = `s:${slot}`;
      expect(inZone(slot * 1000) === '11:00' && slot > (await deviceNow()) && slot < (await deviceNow()) + 6 * 3600, `invalid setup: the first reminder is for ${new Date(slot * 1000).toISOString()}`);
    });

    await ctx.step('11:00: the reminder rings; 13:30 in Berlin: it is still there, the dose open, a repeat ahead', async () => {
      await shell('input keyevent KEYCODE_HOME');
      await sleep(3000);
      expect(!(await posted(tag)), 'the reminder is there before its time');
      await setClock(slot - 10);
      for (const end = Date.now() + 90_000; !(await posted(tag)); await sleep(2000)) expect(Date.now() < end, 'the reminder never came');
      r.rang = (await deviceNow()) - slot;
      expect(r.rang >= 0, `the reminder came ${-r.rang} s early`);
      await setClock(slot + 150 * 60);
      await sleep(5000);
      // Not launchLocal: its force-stop would take the reminder away itself.
      await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
      await ctx.waitLocalReady(page);
      await sleep(5000); // the page's new list
      r.before = await stored(page);
      expect(!r.before.doses.length && r.before.stock === 20 && r.before.due.length === 1, `invalid setup, store: ${JSON.stringify(r.before)}`);
      const now = await deviceNow();
      r.repeat = Math.min(...(await rows()).filter((x) => x.tag === tag && x.fireAtUnix > now).map((x) => x.fireAtUnix));
      expect(Number.isFinite(r.repeat) && (await posted(tag)) === 1, `invalid setup: next repeat ${r.repeat}, posted ${await posted(tag)}`);
      await shade('reminder-before');
    });

    const refused = async (name, op, params, code, words) => {
      const a = (r[name] = await call(page, op, params, true));
      expect(a.code === code && words.every((w) => a.error.includes(w)), `not refused as expected: ${JSON.stringify(a)}`);
      const s = await stored(page);
      expect(JSON.stringify(s) === JSON.stringify(r.before), `the refused call changed the store: ${JSON.stringify(s)}`);
      expect((await posted(tag)) === 1, 'the refused call took the reminder away');
    };
    await ctx.step('the tempting wrong call, log_past without `extra`, is refused and stores nothing', () => refused('logPast',
      'medications.log_past', { medication_id: MED, taken_at: 'today 12:00' }, 'planned_medicine',
      ['Nothing was saved by this call: this medicine has planned doses', 'medications.doses.act', '"extra": true']));

    let planned;
    const assertOneDose = (s) => {
      const [d] = s.doses;
      expect(s.doses.length === 1 && d.id === planned.occId && d.status === 'TAKEN' && Date.parse(d.scheduled_at) === slot * 1000
        && Date.parse(d.taken_at) === (slot + 3600) * 1000 && inZone(d.taken_at) === '12:00', `not exactly the planned dose at 12:00 ${ZONE}: ${JSON.stringify(s.doses)}`);
      expect(s.stock === 19, `stock is ${s.stock}, not 19`);
      expect(!s.due.length, `still due: ${s.due}`);
    };

    await ctx.step('a time still ahead, "today 14:00" at 13:30, is refused and stores nothing', async () => {
      r.list = await call(page, 'medications.doses.list', { from: 'today 00:00', to: 'today 23:59' });
      const list = r.list.result || [];
      [planned] = list;
      expect(list.length === 1 && planned.state === 'due' && Date.parse(planned.plannedAt) === slot * 1000, `not today's one open 11:00 dose: ${JSON.stringify(r.list)}`);
      expect(inZone((await deviceNow()) * 1000) < '13:50', 'invalid setup: too slow, 14:00 is not clearly ahead');
      await refused('ahead', 'medications.doses.act', { occ_ids: [planned.occId], action: 'take', taken_at: 'today 14:00' }, -32602,
        ['nothing was stored', 'taken_at is still ahead for the user']);
    });

    await ctx.step('the model\'s call, doses.act take at "today 12:00": the planned dose is taken and its reminder goes', async () => {
      r.act = await call(page, 'medications.doses.act', { occ_ids: [planned.occId], action: 'take', taken_at: 'today 12:00' }, true);
      expect(r.act.result?.updated === 1, `the dose was not taken: ${JSON.stringify(r.act)}`);
      r.after = await stored(page);
      assertOneDose(r.after);
      for (const end = Date.now() + 20_000; await posted(tag); await sleep(1000)) expect(Date.now() < end, 'the reminder stayed in the shade');
      r.rowsAfter = (await rows()).filter((x) => x.tag === tag).map((x) => x.fireAtUnix);
      expect(!r.rowsAfter.length, `the phone still has rows for the taken dose: ${r.rowsAfter}`);
    });

    await ctx.step('silent: past the time of its next repeat nothing comes', async () => {
      await shell('input keyevent KEYCODE_HOME');
      await setClock(r.repeat - 5);
      for (let i = 0; i < 15; i++) {
        await sleep(2000);
        expect(!(await posted(tag)), 'the taken dose rang again');
      }
      expect((await deviceNow()) > r.repeat + 10, 'invalid setup: the repeat\'s time has not passed');
      await shade('shade-after');
    });

    await ctx.step('after an app restart: the same one dose, stock 19, nothing due', async () => {
      page = await ctx.launchLocal(undefined, { extra: false });
      r.afterRestart = await stored(page);
      assertOneDose(r.afterRestart);
      await page.evaluate(() => window.switchTab('meds'));
      await page.locator('.med-tab[data-tab="timeline"]').click();
      await ctx.stableShot('timeline');
    });
  } finally {
    await shell(`cmd alarm set-timezone ${was.zone || 'GMT'}`).catch(() => '');
    await shell(`date @${started.device + Math.round((Date.now() - started.host) / 1000)}`).catch(() => '');
    await shell(`settings put global auto_time ${was.autoTime === '0' ? 0 : 1}`);
    await shell(`settings put global auto_time_zone ${was.autoZone === '0' ? 0 : 1}`);
  }
}
