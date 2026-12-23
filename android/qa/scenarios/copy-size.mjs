// THROWAWAY (bd med-4kmt.8 step 0): starts with a 5, 20 and 60 MB vault, with and without the copy at
// the start (local-boot.js's qa-copy block): peak memory, main-thread waits, kills. Never merged.
export const retry = false;
const MB = 1024 * 1024;

export default async function copySize(ctx) {
  const { shell, pkg, sleep, log, LOCAL_ORIGIN } = ctx;
  const r = (ctx.results.copySize = { starts: [] });
  r.device = {
    api: await shell('getprop ro.build.version.sdk'), lowRam: await shell('getprop ro.config.low_ram'),
    heap: await shell('getprop dalvik.vm.heapgrowthlimit; getprop dalvik.vm.heapsize'), ram: await shell('head -3 /proc/meminfo'),
    webview: await shell('dumpsys package com.google.android.webview | grep versionName | head -1'),
  };
  log('device', JSON.stringify(r.device));
  await shell('logcat -G 16M');
  const pidOf = async () => (await shell(`pidof ${pkg}; true`)).split(/\s+/)[0] || '';
  const hwm = async (pid) => (pid ? Math.round(Number((/VmHWM:\s+(\d+)/.exec(await shell(`cat /proc/${pid}/status 2>/dev/null; true`)) || [])[1] || 0) / 1024) : 0);
  const renderer = async () => (await shell("ps -A -o PID,NAME | grep 'webview.*sandboxed_process' | tail -1; true")).trim().split(/\s+/)[0];
  const open = async () => {
    await shell(`am force-stop ${pkg}`);
    await sleep(2500);
    await shell('logcat -c');
    await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
  };

  const seedTo = (page, target) => page.evaluate(async ([want]) => {
    const [{ readAllLocalRecords }, { recordsToVault }] = await Promise.all([import('/js/sync.js'), import('/domain/vault.js')]);
    const db = await new Promise((res, rej) => { const o = indexedDB.open('medtracker-cloud'); o.onsuccess = () => res(o.result); o.onerror = () => rej(o.error); });
    const size = async () => JSON.stringify(recordsToVault(await readAllLocalRecords(), { now: Date.now(), includeSecrets: true })).length;
    const all = await readAllLocalRecords();
    const base = all.filter((x) => !x.deleted && ['intake', 'foodlog', 'bp', 'weight', 'sleep'].includes(x.recordType) && !String(x.recordId).includes('-qa'));
    const add = async (count) => {
      for (let done = 0; done < count;) {
        const tx = db.transaction('records', 'readwrite');
        const store = tx.objectStore('records');
        for (let i = 0; i < 4000 && done < count; i++, done++) {
          const n = (window.__qaN = (window.__qaN || 0) + 1);
          const src = base[n % base.length];
          const back = ((n % 3650) + 30) * 86400000; // up to ten years, many a day
          const row = JSON.parse(JSON.stringify(src), (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v) - back).toISOString() : v));
          if (n % 50 === 0 && 'notes' in row) row.notes = 'après le dîner'; // real vaults are not pure ASCII
          store.put({ ...row, recordId: `${src.recordId}-qa${performance.timeOrigin}-${n}` });
        }
        await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      }
    };
    const start = await size();
    if (start >= want) return { start };
    await add(4000);
    const per = ((await size()) - start) / 4000;
    await add(Math.max(0, Math.round((want - start) / per) - 4000));
    db.close();
    return { start, per: Math.round(per), base: base.length, chars: await size() };
  }, [target]);

  const one = async (mb, mode, n) => {
    const s = { mb, mode, n };
    r.starts.push(s);
    await open();
    const pid = await pidOf();
    let page;
    for (let i = 0; i < 3 && !page; i++) page = await ctx.attachPage();
    const rend = await renderer();
    let q;
    const from = Date.now();
    while (Date.now() - from < 180_000) {
      q = await Promise.race([page.evaluate(() => window.__qaCopy).catch((e) => ({ gone: String(e.message).split('\n')[0] })), sleep(60_000).then(() => ({ hung: true }))]);
      if (q?.done || q?.gone || q?.hung) break;
      await sleep(500);
    }
    await sleep(8000); // the boot writers and the first reads finish; the worker's write too
    Object.assign(s, q, { from: undefined, done: undefined, at: undefined, ok: !!q?.at });
    s.appPeakMb = await hwm(pid);
    s.rendererPeakMb = await hwm(rend);
    s.sameApp = (await pidOf()) === pid;
    s.sameRenderer = (await renderer()) === rend;
    s.freeMb = Math.round(Number((/MemAvailable:\s+(\d+)/.exec(await shell('cat /proc/meminfo')) || [])[1]) / 1024);
    const cat = await shell('logcat -d -v time');
    const nums = (re) => [...cat.matchAll(re)].map((m) => Number(m[1]));
    s.gaps = nums(/wgprobe.*: gap ms=(\d+)/g).sort((a, b) => b - a).slice(0, 4);
    s.heapPeakMb = Math.max(0, ...nums(/wgprobe.*: heap mb=(\d+)/g));
    s.maxHeapMb = nums(/wgprobe.*max heap mb=(\d+)/g)[0];
    s.parse = [...cat.matchAll(/wgprobe.*?: (parse .*)/g)].map((m) => m[1]);
    s.bad = cat.split('\n').filter((l) => /ANR in|lowmemorykiller|lmkd.*[Kk]ill|OutOfMemoryError|FATAL EXCEPTION|Fatal signal|Render(er)? process.*(crash|gone|kill)|am_kill/i.test(l) && (l.includes(pkg) || /OutOfMemory|FATAL|webview|Render/i.test(l))).slice(0, 6);
    log('start', JSON.stringify(s));
  };

  for (const mb of [5, 20, 60]) {
    await ctx.step(`${mb} MB`, async () => {
      await shell(`pm clear ${pkg}`);
      let page = await ctx.launchLocal('today');
      await page.evaluate(() => window.LocalNotifications.__native.call('local.state', { set: 'has-data' }));
      const t = Date.now();
      const seeded = await seedTo(page, mb * MB);
      log('seeded', mb, JSON.stringify(seeded), Date.now() - t, 'ms');
      (r.seeded ||= {})[mb] = seeded;
      for (const mode of ['off', 'put']) {
        await page.evaluate((m) => localStorage.setItem('qa-copy', m), mode);
        await sleep(3000); // Local Storage reaches the disk
        for (let n = 1; n <= 3; n++) await one(mb, mode, n);
        page = ctx.page;
        if (mode === 'off') {
          await open();
          page = await ctx.attachPage();
          await page.waitForURL((u) => u.href.startsWith(LOCAL_ORIGIN), { timeout: 60_000 });
        }
      }
    });
  }
}
