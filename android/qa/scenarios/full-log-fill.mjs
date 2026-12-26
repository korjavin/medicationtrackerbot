// THROWAWAY (bd med-4kmt.14.12, step 1): the first fill of the app's own log on a nearly full phone, measured.
// Real page, real shell, debug build (the log is on there). Never for master.
// One case: the same store (no log yet, as after the update that switches the log on), the disk filled by the app's own
// user until refused, then `kb` given back; `starts` starts of the app with 25 saves each; then room, and the records compared.
// arm 'log': as the app does it. arm 'none': the log's folder can't be written, so every begin fails and nothing is filled.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeDisk } from '../full-disk.mjs';
import { call, expect, makePhone } from '../local-state-lib.mjs';

export const retry = false;
const MARK = 'QA-FULL';
const SAVES = 25;
const LIMIT_MS = 36 * 60_000;
const M1 = 1_000_000;
const M5 = 5_000_000;
// The first runs (51860442588, 51860444883) had other levels; these are the floor, repeated.
const times = (n, list) => Array.from({ length: n }, () => list).flat();
const PLAN = {
  // third runs: the WebView's own 4.2 MB (BrowserMetrics-spare.pma) beside the log, and more tries for a loss
  1: { chars: M1, cases: times(5, [['log', 5120], ['log', 6144], ['log', 5632]]) },
  2: { chars: M5, cases: times(4, [['log', 11264], ['log', 12288], ['log', 13312]]) },
  3: { chars: M1, cases: times(8, [['log', 1024], ['log', 512], ['log', 1280]]) },
  4: { chars: M5, cases: times(6, [['log', 2048], ['log', 4096], ['log', 1024]]) },
};

export default async function fullLogFill(ctx) {
  const { shell, pkg, sleep, log } = ctx;
  const phone = makePhone(ctx);
  const disk = makeDisk(ctx);
  const part = Number(process.env.QA_PART || 1);
  const { chars, cases } = PLAN[part];
  const from = Date.now();
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`);
  const home = `/data/data/${pkg}`;
  const dir = `${home}/no_backup/log/appassets.androidplatform.net`;
  const block = Number(await shell(`stat -f -c %S ${home}`));
  const avail = async () => Number(await shell(`stat -f -c %a ${home}`)) * block;
  const r = (ctx.results.fullLogFill = { api: await shell('getprop ro.build.version.sdk'), fs: await shell('mount | grep " /data " | cut -c1-200'), block, part, chars, rows: [] });
  const evidence = join(ctx.out, 'cases');
  mkdirSync(evidence, { recursive: true });
  await shell('logcat -G 16M');

  const save = (page, note) => page.evaluate(([n]) => window.apiCall('/api/bp', 'POST', { measured_at: new Date().toISOString(), systolic: 121, diastolic: 79, pulse: 60, notes: n }), [note]);
  const db = (page, fn, arg) => page.evaluate(`(async () => {
    const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
    try { return await (${fn})(db, ${JSON.stringify(arg ?? null)}); } finally { db.close(); }
  })()`);

  const base = await ctx.step(`a store of ${chars} characters, no log yet`, async () => {
    await shell(`pm clear ${pkg}`);
    await phone.grant();
    await phone.noLog({ block: true });
    let page = await phone.openTo('app', 'a new install');
    r.webview = await page.evaluate(() => navigator.userAgent.match(/Chrome\/\S+/)?.[0]);
    expect((await save(page, `${MARK} first`))?.id, 'the first save');
    await phone.stop();
    page = await phone.open();
    await db(page, `(db, [mark, want]) => new Promise((ok, no) => {
      const tx = db.transaction(['records'], 'readwrite');
      tx.oncomplete = ok; tx.onabort = () => no(tx.error);
      const store = tx.objectStore('records');
      store.getAll().onsuccess = (e) => {
        const all = e.target.result;
        const one = all.find((x) => String(x.notes).includes(mark));
        let left = want - all.reduce((n, x) => n + JSON.stringify(x).length, 0);
        for (let i = 0; ; i++) {
          const row = { ...one, recordId: crypto.randomUUID(), clientTs: one.clientTs - i - 1, measured_at: new Date(Date.now() - i * 3600000).toISOString(), notes: mark + ' old ' + i };
          const n = JSON.stringify(row).length;
          if (left < 2 * n) { row.notes += 'x'.repeat(Math.max(0, left - n)); store.put(row); break; }
          left -= n;
          store.put(row);
        }
      };
    })`, [MARK, chars]);
    for (let i = 0; i < 2; i++) { // the engine's own tidying of the large write is over before anything is measured
      await phone.stop();
      page = await phone.openTo('app', `settling ${i}`);
      await phone.waitDisk('has-data');
      await sleep(10_000);
    }
    await phone.stop();
    // Back to a store that never had a log, with the app's page held before it opens anything.
    const held = makePhone(ctx);
    held.start = held.startHeld;
    page = await held.open();
    await db(page, `(db) => new Promise((ok, no) => {
      const tx = db.transaction(['device'], 'readwrite');
      tx.oncomplete = ok; tx.onabort = () => no(tx.error);
      const device = tx.objectStore('device');
      for (const key of ['logGen', 'logKeep', 'logFilled', IDBKeyRange.bound(['logWait'], ['logWait', []])]) device.delete(key);
      localStorage.removeItem('wg-log-behind'); localStorage.removeItem('wg-log-older-than-restore');
    })`);
    const stored = await phone.stored(page);
    r.store = { rows: stored.length, chars: stored.reduce((n, x) => n + x.length, 0), db: await shell(`du -k ${phone.leveldb} | cut -f1`) };
    await sleep(2000);
    await phone.stop();
    await sleep(1000);
    await as('mkdir -p files && tar cf files/qa.tar app_webview/Default shared_prefs');
    log('STORE', JSON.stringify(r.store));
    return stored.filter((x) => x.includes(`${MARK} old`));
  });

  /** Everything the page's log calls and the test's saves say, as console lines, also when the page goes away right after. */
  const wire = (page, [n, saves, mark]) => page.evaluate(([k, count, m]) => {
    if (window.__qa) return;
    const native = window.LocalNotifications?.__native;
    if (!native) throw new Error('not yet');
    window.__qa = true;
    const say = (o) => console.log(`QAF ${JSON.stringify(o)}`);
    const real = native.call.bind(native);
    say({ wired: Date.now(), up: Math.round(performance.now()) });
    native.call = (op, args) => {
      const p = real(op, args);
      if (!op.startsWith('log.') && op !== 'app.restart') return p;
      const at = Date.now();
      const rows = args?.rows?.length;
      const size = args?.rows?.reduce((s, x) => s + x.body.length, 0);
      if (op === 'app.restart') say({ op, at, args });
      p.then((v) => say({ op, at, ms: Date.now() - at, rows, size, old: args?.old, ok: op === 'log.read' ? 'read' : v }), (e) => say({ op, at, ms: Date.now() - at, rows, size, old: args?.old, error: String(e?.message) }));
      return p;
    };
    (async () => {
      while (!window.MedTrackerCloudReady || !window.apiCall) await new Promise((x) => setTimeout(x, 100));
      await window.MedTrackerCloudReady;
      say({ ready: Date.now() });
      for (let i = 0; i < count; i++) {
        const at = Date.now();
        const note = `${m} save ${k}-${at}`;
        try {
          const v = await window.apiCall('/api/bp', 'POST', { measured_at: new Date().toISOString(), systolic: 122, diastolic: 80, pulse: 61, notes: note }, { suppressWriteAlert: true, throwUnsure: true });
          say({ save: note, at, ms: Date.now() - at, ok: !!v?.id });
        } catch (e) {
          say({ save: note, at, ms: Date.now() - at, ok: false, error: `${e?.name}: ${e?.message}`.slice(0, 160), full: e?.phoneFull, cause: e?.cause && `${e.cause.name}: ${e.cause.message}`.slice(0, 120) });
        }
        await new Promise((x) => setTimeout(x, 300));
      }
      say({ savesOver: Date.now() });
    })();
  }, [n, saves, mark]);

  /** On the phone, for as long as /dev/qa-stop is not there: the log's files and the free blocks, each time they change. */
  const watchDisk = () => shell(`rm -f /dev/qa-stop; last=; while [ ! -e /dev/qa-stop ]; do now=$(stat -c '%n %i %s' ${dir}/active* 2>/dev/null | sed 's#.*/##' | tr '\\n' ';'; stat -f -c %a ${home}); if [ "$now" != "$last" ]; then echo "$(date +%s%N)|$now"; last="$now"; fi; done`);
  const parse = (text) => text.split('\n').filter((l) => l.includes('|')).map((l) => {
    const [t, rest] = l.split('|');
    const p = rest.split(';');
    return { t: Number(t.slice(0, 13)), free: Number(p.pop()) * block, files: p.filter(Boolean).map((f) => { const [name, inode, size] = f.split(' '); return { name, inode, size: Number(size) }; }) };
  });
  /** What the log wrote: each growth of each of its files. A piece written and cut off between two looks is missed, never counted twice. */
  const written = (trace) => {
    const last = new Map(); let bytes = 0; let peak = 0; let begins = 0;
    for (const { files } of trace) for (const f of files) {
      const had = last.get(f.inode);
      if (had === undefined || f.size < had / 2) begins++;
      if (had === undefined || f.size > had) bytes += f.size - (had ?? 0);
      last.set(f.inode, f.size);
      peak = Math.max(peak, f.size);
    }
    return { bytes, peak, files: begins };
  };

  async function oneStart(c, n, full) {
    const s = { n, ops: [], saves: [], restarts: 0 };
    await phone.stop();
    await sleep(2000);
    s.freeBefore = (await avail()) - full;
    const file = async () => shell(`cd ${dir} 2>/dev/null && stat -c '%n %s' * 2>/dev/null; true`);
    s.logBefore = await file();
    await shell('touch /dev/qa-mark');
    const watching = watchDisk();
    watching.catch(() => {});
    const deviceFrom = await shell('date -u +%Y-%m-%dT%H:%M:%S');
    let page; let over; let pid = '';
    const hear = (p) => p.on('console', (m) => {
      const t = m.text();
      if (!t.startsWith('QAF ')) return;
      const o = JSON.parse(t.slice(4));
      if (o.op) s.ops.push(o); else if (o.save) s.saves.push(o); else if (o.savesOver) over = o.savesOver; else Object.assign(s, s.wired ? { again: [...(s.again || []), o] } : o);
      if (o.ready && !s.ready) s.ready = o.ready;
    });
    try {
      await phone.start();
      const end = Date.now() + (chars === M5 ? 150_000 : 90_000);
      let quietSince = 0;
      while (Date.now() < end) {
        try {
          const now = (await shell(`pidof ${pkg}; true`)).split(/\s+/)[0];
          if (!now) { await sleep(500); if (Date.now() > end - 60_000) break; continue; }
          if (now !== pid || !page) {
            if (pid && now !== pid) { s.restarts++; over = undefined; }
            pid = now;
            page = await ctx.attachPage();
            if (!page) continue;
            hear(page);
          }
          s.title = await page.evaluate(() => document.querySelector('.wg-held h1')?.textContent ?? null);
          if (s.title) {
            quietSince ||= Date.now();
            if (Date.now() - quietSince > 6000) break;
            await sleep(500);
            continue;
          }
          quietSince = 0;
          await wire(page, [`${c.id}-${n}`, SAVES, MARK]);
          if (over) {
            const done = (await file()).includes('complete-') || s.ops.some((o) => o.error) || /shell log\.\w+ \w+ failed|app log: /.test((await call(page, 'diag.read')).result?.split('\n').filter((l) => l.slice(0, 19) >= deviceFrom).join('\n') ?? '');
            if (done) { await sleep(3000); break; }
          }
          await sleep(500);
        } catch (e) {
          if (/closed|destroyed|crashed|detached/.test(String(e?.message))) page = undefined;
          await sleep(300);
        }
      }
      s.savesOver = !!over;
      const info = page && await call(page, 'log.info').catch((e) => ({ error: String(e?.message).slice(0, 80) }));
      s.info = info?.ok ? info.result : info;
      const text = page && (await call(page, 'diag.read').catch(() => null))?.result;
      s.diag = (text ?? '').split('\n').filter((l) => l.slice(0, 19) >= deviceFrom && /log|restart|local-state|cut|lost|rebuil|no-room|full/i.test(l)).map((l) => l.slice(11, 260));
      s.io = await shell(`grep -E 'wchar|^write_bytes' /proc/$(pidof ${pkg} | cut -d' ' -f1)/io 2>/dev/null; true`);
      s.freeEnd = (await avail()) - full;
      s.logAfter = await file();
      s.big = (await shell(`find /data -xdev -type f -newer /dev/qa-mark -size +100k -exec stat -c '%n %s %b' {} + 2>/dev/null | grep -v qa-rest; true`)).split('\n').filter(Boolean); // who else took room (blocks of 512)
      s.dbKb = Number(await shell(`du -k ${phone.leveldb} | cut -f1`));
      if (n === 1 || n === c.starts || s.title) await ctx.shot(`${c.id}-start${n}`).catch(() => {});
    } finally {
      await shell('touch /dev/qa-stop');
    }
    const trace = parse(await watching).map((x) => ({ ...x, free: x.free - full }));
    s.written = written(trace);
    s.freeMin = Math.min(...trace.map((x) => x.free));
    const begin = s.ops.find((o) => o.op === 'log.begin');
    const lastAppend = s.ops.filter((o) => o.op === 'log.append' && o.rows > 1).at(-1);
    const [a, z] = [begin?.at ?? s.wired, lastAppend && lastAppend.at + lastAppend.ms];
    s.inFill = s.saves.filter((x) => z && x.at + x.ms >= a && x.at <= z).map((x) => x.ok);
    writeFileSync(join(evidence, `${c.id}-start${n}.json`), JSON.stringify({ ...s, trace }));
    const appends = s.ops.filter((o) => o.op === 'log.append');
    return {
      n, logBefore: s.logBefore, freeBefore: s.freeBefore, freeMin: s.freeMin, freeEnd: s.freeEnd,
      sawBegin: s.ops.some((o) => o.op === 'log.info' || o.op === 'log.begin'),
      begin: s.ops.filter((o) => o.op === 'log.begin').map((o) => `${o.old}:${o.error ?? 'ok'}`).join() || null,
      append: { ok: appends.filter((o) => !o.error).length, chars: appends.filter((o) => !o.error).reduce((x, o) => x + (o.size || 0), 0), error: appends.filter((o) => o.error).map((o) => `${o.error} (${o.rows} rows, ${o.size})`) },
      complete: s.ops.filter((o) => o.op === 'log.complete').map((o) => o.error ?? 'ok').join() || null,
      written: s.written, info: s.info, saves: s.saves.filter((x) => x.ok).length, failed: s.saves.filter((x) => !x.ok).map((x) => `${x.error} | ${x.cause} | full ${x.full}`),
      inFill: `${s.inFill.filter(Boolean).length} of ${s.inFill.length}`, restarts: s.restarts, asked: s.ops.filter((o) => o.op === 'app.restart').length, title: s.title ?? null,
      logAfter: s.logAfter, big: s.big, dbKb: s.dbKb, io: s.io, diag: s.diag.filter((l) => /shell log|app log|cut|restart|lost|rebuil/i.test(l)).slice(0, 14),
      confirmed: s.saves.filter((x) => x.ok).map((x) => x.save),
    };
  }

  const errors = [];
  for (const [i, [arm, kb]] of cases.entries()) {
    if (Date.now() - from > LIMIT_MS) { log('time is up before case', i); break; }
    const c = { id: `p${part}-${String(i + 1).padStart(2, '0')}-${arm}-${kb}`, arm, kb, starts: 3 };
    const row = { ...c, starts: [] };
    r.rows.push(row);
    await ctx.step(`${chars} characters, ${kb} KB free, ${arm === 'log' ? 'log on' : 'log cannot be written'}`, async () => {
      await phone.stop();
      await disk.room();
      await sleep(500);
      await as('rm -rf app_webview/Default shared_prefs no_backup/log no_backup/wg-aside-* && tar xf files/qa.tar');
      if (arm === 'none') await phone.noLog({ block: true });
      await shell('logcat -c');
      await disk.fill();
      row.availWhenFull = await avail(); // what Android calls free when the app can't write one byte more
      const real = row.availWhenFull;
      await as(`truncate -s -${kb}K qa-rest; sync`);
      row.freeAtStart = (await avail()) - real;
      const confirmed = [];
      for (let n = 1; n <= c.starts; n++) {
        const s = await oneStart(c, n, real);
        confirmed.push(...s.confirmed);
        delete s.confirmed;
        row.starts.push(s);
        log('START', c.id, JSON.stringify(s));
        if (s.title && phone.isLost(s.title)) break;
      }
      await phone.stop();
      row.engine = (await shell(`logcat -d | grep -E "Corruption|Failed to open LevelDB|IndexedDB.*(rror|orrupt)" | cut -c1-240 | tail -n 6; true`)).split('\n').filter(Boolean);
      row.aside = await shell(`ls ${home}/no_backup; true`);
      await disk.room();
      const page = await phone.open(false);
      row.after = await phone.outcome(page);
      if (row.after === 'app') await sleep(chars === M5 ? 12_000 : 6000);
      const now = new Set(await phone.stored(page));
      const notes = [...now].join('\n');
      row.records = { before: base.length, missing: base.filter((x) => !now.has(x)).length, confirmed: confirmed.length, confirmedMissing: confirmed.filter((x) => !notes.includes(x)).length };
      row.lineAfter = ((await call(page, 'diag.read')).result ?? '').split('\n').filter((l) => /cut |rebuil|lost|app log/i.test(l)).slice(-6).map((l) => l.slice(0, 220));
      const info = await call(page, 'log.info');
      row.infoAfter = info.result ?? info.error;
      if (row.after !== 'app' || row.records.missing || row.records.confirmedMissing) await ctx.shot(`${c.id}-after`);
    }).catch((e) => { row.error = String(e?.message || e).slice(0, 300); errors.push(e); log('CASE FAILED', c.id, e?.stack || e); });
    log('CASE', JSON.stringify({ ...row, starts: row.starts.length }));
    writeFileSync(join(evidence, 'rows.json'), JSON.stringify(r, null, 1));
  }
  await disk.room();
  if (errors.length) throw errors[0];
}
