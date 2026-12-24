// Debug qa.test only: create a real medication and observe the real native
// scheduling bridge. The page and device clocks are not pinned.
(() => {
  if (location.pathname !== '/') return;
  const state = { phase: 'boot', error: '', document: crypto.randomUUID() };
  const wait = async (f, name, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 200)); }
    throw new Error('timeout: ' + name);
  };
  let output;
  const publish = () => output?.setAttribute('aria-label', 'QA reminder ' + JSON.stringify(state));
  async function schedule() {
    try {
      state.phase = 'running'; publish();
      const local = await wait(() => window.LocalNotifications?.isSupported?.() && window.LocalNotifications, 'native notifications');
      const original = local.schedule.bind(local);
      let observed;
      local.schedule = async (items, openTags) => {
        const count = await original(items, openTags);
        observed = { items, count }; return count;
      };
      const at = new Date(Math.ceil((Date.now() + 150000) / 60000) * 60000);
      const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
      const result = await window.apiCall('/api/medications', 'POST', {
        name: 'QA Offline Reminder', dosage: '5mg', archived: false, supplement: false,
        schedule: JSON.stringify({ type: 'daily', times: [time] }),
      });
      if (!result?.id) throw new Error('medication creation failed');
      const match = await wait(() => observed?.items?.find(item => item.fireAtUnix === Math.floor(at.getTime() / 1000)), 'native schedule');
      if (!(observed.count > 0) || !match.url?.includes('med')) throw new Error('native schedule did not accept the dose');
      state.phase = 'done'; state.fireAt = match.fireAtUnix; state.body = match.body; state.url = match.url; state.count = observed.count;
    } catch (e) { state.phase = 'error'; state.error = String(e?.message || e); }
    publish();
  }
  // bd med-inf4.7: two delivered rows of one tag share a thread; a schedule
  // with the tag only in openTags keeps the newest; one without it clears both.
  // Straight to the bridge: the page sends no tags until med-inf4.1 is live.
  async function tags() {
    try {
      state.phase = 'tags-running'; publish();
      const call = (op, args) => window.webkit.messageHandlers.wgNative.postMessage({ op, args });
      const shade = () => call('notifications.qaDelivered', {});
      // The page's own schedule (its openTags never hold a QA tag) may replace
      // the pending rows or clear the delivered ones mid-run: retry the run
      // under a fresh tag, which clears the last one's.
      for (let attempt = 1; ; attempt++) {
        try {
          const tag = 'qa:tag' + attempt;
          const mine = async () => (await shade()).filter(x => x.tag === tag);
          const now = Math.floor(Date.now() / 1000);
          const row = (dt, body) => ({ fireAtUnix: now + dt, title: 'QA tag', body, url: '/?tab=today', tag });
          const count = await call('notifications.schedule', { items: [row(2, 'QA tag older'), row(5, 'QA tag newer')], openTags: [] });
          if (count !== 2) throw new Error('tagged rows scheduled: ' + count);
          const both = await wait(async () => { const d = await mine(); return d.length === 2 && d; }, 'two delivered', 20000);
          if (new Set(both.map(d => d.thread)).size !== 1 || !both[0].thread.startsWith(tag + '-')) throw new Error('not one thread');
          await call('notifications.schedule', { items: [], openTags: [tag] });
          const kept = await wait(async () => { const d = await mine(); return d.length === 1 && d; }, 'newest kept', 10000);
          if (kept[0].body !== 'QA tag newer') throw new Error('kept the older one');
          await call('notifications.schedule', { items: [], openTags: [] });
          await wait(async () => (await mine()).length === 0, 'kept one cleared', 10000);
          // Two delivered of one tag, then a schedule without it: both go at once.
          const again = Math.floor(Date.now() / 1000);
          await call('notifications.schedule', { items: [row(again - now + 2, 'QA tag A'), row(again - now + 4, 'QA tag B')], openTags: [] });
          await wait(async () => (await mine()).length === 2, 'two delivered again', 20000);
          await call('notifications.schedule', { items: [], openTags: [] });
          await wait(async () => (await mine()).length === 0, 'both cleared', 10000);
          break;
        } catch (e) { if (attempt >= 3 || /thread|older|scheduled/.test(e.message)) throw e; }
      }
      state.phase = 'tags-done';
    } catch (e) { state.phase = 'error'; state.error = String(e?.message || e); }
    publish();
  }
  // bd med-inf4.8: Take / Snooze 30 min. The page's own schedule and drain are
  // held (its replace-all would wipe the QA rows, its drain would ack the
  // presses); the probe calls the bridge itself. FlowQARemindersTests presses
  // the buttons in the shade: phases buttons-snooze → buttons-take → buttons-skip → buttons-done.
  const raw = (op, args) => window.webkit.messageHandlers.wgNative.postMessage({ op, args });
  // The shell stores a press before it edits the pending rows (bd med-tnhh):
  // wait for the tag's rows to be exactly those at `times`.
  const pendingBecomes = async (tag, times, name) => {
    let rows;
    await wait(async () => {
      rows = (await raw('notifications.qaPending', {})).filter(p => p.tag === tag);
      return JSON.stringify(rows.map(p => p.fireAtUnix)) === JSON.stringify(times);
    }, name, 15000).catch((e) => { throw new Error(e.message + ' ' + JSON.stringify(rows)); });
  };
  let held;
  async function buttons() {
    const local = window.LocalNotifications;
    held = { schedule: local.schedule, actions: local.actions, ackActions: local.ackActions };
    Object.assign(local, { schedule: async () => 0, actions: async () => [], ackActions: async () => true });
    let events = 0;
    document.addEventListener('wg:notification-action', () => { events += 1; });
    try {
      state.phase = 'buttons-running'; publish();
      const now = Math.floor(Date.now() / 1000);
      const dose = (tag, dt, body) => ({ fireAtUnix: now + dt, title: 'QA', body, url: '/?tab=today', tag, slotUnix: now, medIds: ['qa-m1'], actions: ['take', 'snooze'] });
      const items = [dose('qa:snz', 8, 'QA dose snooze'), dose('qa:snz', 120, 'QA dose repeat'),
        { fireAtUnix: now + 600, title: 'QA', body: 'QA bp', url: '/?tab=health', tag: 'bp:qa' },
        (({ actions, ...old }) => old)(dose('qa:old', 600, 'QA old dose'))]; // an old page's row: no actions
      const count = await raw('notifications.schedule', { items, openTags: [] });
      if (count !== 4) throw new Error('scheduled: ' + count);
      const pending = await raw('notifications.qaPending', {});
      const cat = (body) => pending.find(p => p.body === body)?.category;
      state.categories = { dose: cat('QA dose snooze'), bp: cat('QA bp'), old: cat('QA old dose') };
      if (state.categories.dose !== 'wg-dose' || state.categories.bp || state.categories.old) throw new Error('categories ' + JSON.stringify(state.categories));
      state.phase = 'buttons-snooze'; state.body = 'QA dose snooze'; publish();
      const [snz] = await wait(async () => { const q = await raw('notifications.actions', {}); return q.length === 1 && q; }, 'snooze queued', 300000);
      if (snz.action !== 'snooze' || snz.slotUnix !== now || JSON.stringify(snz.medIds) !== '["qa-m1"]' || !/^[A-Za-z0-9_-]{1,64}$/.test(snz.id)) throw new Error('snooze entry ' + JSON.stringify(snz));
      if (JSON.stringify(Object.keys(snz).sort()) !== '["action","atUnix","id","medIds","slotUnix","tag"]' || snz.tag !== 'qa:snz') throw new Error('fields ' + Object.keys(snz));
      await wait(async () => !(await raw('notifications.qaDelivered', {})).some(d => d.tag === 'qa:snz'), 'snoozed left the shade', 15000);
      await pendingBecomes('qa:snz', [snz.atUnix + 1800], 'snooze pending');
      state.events = events;
      if (events !== 1) throw new Error('wg:notification-action ' + events);
      // A schedule built before the press (still holding the repeat) is edited again.
      await raw('notifications.schedule', { items: [dose('qa:snz', 120, 'QA dose repeat')], openTags: ['qa:snz'] });
      const again = (await raw('notifications.qaPending', {})).filter(p => p.tag === 'qa:snz').map(p => p.fireAtUnix);
      if (JSON.stringify(again) !== JSON.stringify([snz.atUnix + 1800])) throw new Error('reschedule pending ' + JSON.stringify(again));
      const t = Math.floor(Date.now() / 1000);
      await raw('notifications.schedule', { items: [{ ...dose('qa:take', 0, 'QA dose take'), fireAtUnix: t + 8 }, { ...dose('qa:take', 0, 'QA take repeat'), fireAtUnix: t + 600 }], openTags: [] });
      state.phase = 'buttons-take'; state.body = 'QA dose take'; publish();
      const take = await wait(async () => (await raw('notifications.actions', {})).find(a => a.action === 'take'), 'take queued', 300000);
      if (JSON.stringify(take.medIds) !== '["qa-m1"]') throw new Error('take entry ' + JSON.stringify(take));
      await wait(async () => !(await raw('notifications.qaDelivered', {})).some(d => d.tag === 'qa:take'), 'taken left the shade', 15000);
      await pendingBecomes('qa:take', [], 'take left pending');
      // bd med-inf4.20: a BP row asking for Snooze 30 min + Skip (no medIds) gets
      // wg-measure; Skip ends every row of its tag. Phase buttons-skip.
      const m = Math.floor(Date.now() / 1000), bpTag = 'bp:' + m;
      const bp = (dt, body) => ({ fireAtUnix: m + dt, title: 'QA', body, url: '/?tab=health', tag: bpTag, slotUnix: m, actions: ['snooze', 'skip'] });
      await raw('notifications.schedule', { items: [bp(8, 'QA bp skip'), bp(600, 'QA bp repeat')], openTags: [] });
      const bpCats = (await raw('notifications.qaPending', {})).filter(p => p.tag === bpTag).map(p => p.category);
      state.categories.measure = bpCats;
      if (JSON.stringify(bpCats) !== '["wg-measure","wg-measure"]') throw new Error('measure categories ' + JSON.stringify(bpCats));
      const heard = events;
      state.phase = 'buttons-skip'; state.body = 'QA bp skip'; publish();
      const skip = await wait(async () => (await raw('notifications.actions', {})).find(a => a.action === 'skip'), 'skip queued', 300000);
      if (skip.tag !== bpTag || skip.slotUnix !== m || JSON.stringify(skip.medIds) !== '[]') throw new Error('skip entry ' + JSON.stringify(skip));
      await wait(async () => !(await raw('notifications.qaDelivered', {})).some(d => d.tag === bpTag), 'skipped left the shade', 15000);
      await pendingBecomes(bpTag, [], 'skip left pending');
      await wait(() => events > heard, 'skip wg:notification-action', 15000);
      await raw('notifications.ackActions', { ids: (await raw('notifications.actions', {})).map(a => a.id) });
      if ((await raw('notifications.actions', {})).length) throw new Error('ack left the queue');
      state.phase = 'buttons-done';
    } catch (e) { state.phase = 'error'; state.error = String(e?.message || e); }
    Object.assign(local, held);
    publish();
  }
  document.addEventListener('DOMContentLoaded', () => {
    const press = document.createElement('button'); press.textContent = 'QA buttons';
    press.style.cssText = 'position:fixed;left:0;top:15px;z-index:2147483647;font-size:8px';
    press.addEventListener('click', buttons);
    document.body.append(press);
    const group = document.createElement('button'); group.textContent = 'QA tag group';
    // Top-left, under the status bar: right:0 top:45px covered Today's Settings button.
    group.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;font-size:8px';
    group.addEventListener('click', tags);
    document.body.append(group);
    const button = document.createElement('button'); button.textContent = 'QA schedule reminder';
    button.style.cssText = 'position:fixed;right:0;top:0;z-index:2147483647;font-size:8px';
    button.addEventListener('click', schedule);
    const inspect = document.createElement('button'); inspect.textContent = 'QA inspect notification settings';
    inspect.style.cssText = 'position:fixed;right:0;top:30px;z-index:2147483647;font-size:8px';
    inspect.addEventListener('click', () => {
      state.phase = 'inspected'; state.cardHidden = document.querySelector('#cloud-push-card')?.hidden;
      state.warning = document.querySelector('#cloud-push-chip')?.classList.contains('wg-chip--warn');
      state.note = document.querySelector('#cloud-push-note [data-notify-denied]')?.textContent.trim(); publish();
    });
    output = document.createElement('button'); output.textContent = 'QA reminder state';
    output.style.cssText = 'position:fixed;right:0;top:15px;z-index:2147483647;font-size:8px';
    document.body.append(button, output, inspect); publish();
  }, { once: true });
})();
