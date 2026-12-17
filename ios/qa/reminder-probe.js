// Debug qa.test only: create a real medication and observe the real native
// scheduling bridge. The page and device clocks are not pinned.
(() => {
  if (location.pathname !== '/') return;
  const state = { phase: 'boot', error: '' };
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
  document.addEventListener('DOMContentLoaded', () => {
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
