// med-4kmt.13, throwaway: how big are the files Android backs up after a start, with the write and without,
// and what does the backup do above its limit?
// Tries fixed here. The backup is Android's local test transport, not Google's cloud.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const SIZES = [5, 10, 12, 15, '5y']; // MB, and five years of entries
const PER_DAY = 10; // assumed: medicines, meals, one reading, sleep, weight, now and then a workout
const TRIES = 3; // per size and arm, three starts each
const ROUNDS = 3; // backups per case
const MB = 1024 * 1024;

export default async function dbLossSize(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossSize = { errors: [] });
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const guard = async (name, fn) => {
    try { await fn(); } catch (e) {
      r.errors.push(name); log('CASE ERROR', name, e?.stack || e);
      for (let i = 0; ; i++) { try { await halt(); break; } catch (x) { if (i > 20) throw x; await sleep(5000); } }
    }
  };
  const extra = (arm) => (arm === 'without' ? '--ez dblNoWrite true' : '');
  // Everything data_extraction_rules.xml names: the database, its blob folder, one small settings file.
  const blob = app.dir.replace(/leveldb$/, 'blob');
  const bytes = async () => Number(await shell(`find ${app.dir} ${blob} /data/data/${pkg}/shared_prefs/wg_trial.xml -type f 2>/dev/null -exec stat -c %s {} + | awk '{s+=$1} END {print s+0}'`));
  const mb = (n) => Math.round((n / MB) * 100) / 100;

  // Real-looking rows: copies of one reading the app saved itself, with ids and notes of their own.
  const grow = async (target) => {
    await halt(); await lab.putBack(app, 'whole');
    const page = await lab.start(app, extra('without'));
    const t = await lab.now();
    await lab.saveByHand(app, page, 1); await lab.waitSaved(t, 1);
    for (let from = 0; (await bytes()) < target * MB; from += 1000) {
      await page.evaluate(async (first) => {
        const db = await new Promise((res, rej) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
        const rows = await new Promise((res) => { const q = db.transaction('records').objectStore('records').getAll(); q.onsuccess = () => res(q.result); });
        const like = rows.find((x) => JSON.stringify(x).includes('dbl-1-'));
        const tx = db.transaction('records', 'readwrite');
        for (let i = first; i < first + 1000; i++) {
          const id = crypto.randomUUID();
          const note = Array.from(crypto.getRandomValues(new Uint8Array(90)), (x) => String.fromCharCode(97 + (x % 26))).join('');
          const row = JSON.parse(JSON.stringify(like).replaceAll('dbl-1-', `size-${i}-${note}`));
          row.recordId = `${like.recordId}-${id}`;
          if (row.id !== undefined) row.id = typeof row.id === 'number' ? row.id + i + 1 : `${row.id}-${id}`;
          tx.objectStore('records').put(row);
        }
        await new Promise((res, rej) => { tx.oncomplete = res; tx.onabort = () => rej(tx.error); });
        db.close();
      }, from);
      await sleep(300);
    }
    await halt();
  };
  await ctx.step('stores', async () => {
    await lab.seedApp(); await lab.keep(app, 'whole');
    for (const size of SIZES.filter(Number)) { await grow(size); await lab.keep(app, `size${size}`); log('STORE', size, mb(await bytes())); }
    // Five years at PER_DAY entries: copies of the test vault's own entries, every kind it holds more than once, in turn.
    await halt(); await lab.putBack(app, 'whole');
    const page = await lab.start(app, extra('without'));
    const kinds = await page.evaluate(async (want) => {
      const db = await new Promise((res, rej) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      const rows = await new Promise((res) => { const q = db.transaction('records').objectStore('records').getAll(); q.onsuccess = () => res(q.result); });
      const by = {};
      for (const x of rows) (by[x.recordType] ||= []).push(x);
      const like = Object.values(by).filter((x) => x.length > 1).flat();
      for (let i = 0; i < want;) {
        const tx = db.transaction('records', 'readwrite');
        for (let j = 0; j < 500 && i < want; j++, i++) {
          const x = structuredClone(like[i % like.length]);
          x.recordId = `${x.recordId}-${crypto.randomUUID()}`;
          tx.objectStore('records').put(x);
        }
        await new Promise((res, rej) => { tx.oncomplete = res; tx.onabort = () => rej(tx.error); });
      }
      db.close();
      return Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length]));
    }, PER_DAY * 365 * 5);
    await sleep(1500); await halt(); await lab.keep(app, 'size5y');
    log('STORE 5y', mb(await bytes()), PER_DAY * 365 * 5, JSON.stringify(kinds));
  });

  const startAndSize = async (arm) => {
    const row = {};
    const old = lab.newest(await lab.files(app), /\.log$/);
    row.before = mb(await bytes());
    // The peak, read on the device about every 60 ms while the start runs.
    const peak = shell(`m=0; e=$(( $(date +%s) + 25 )); while [ $(date +%s) -lt $e ]; do s=$(cat /proc/uptime >/dev/null; ls -l ${app.dir} 2>/dev/null | awk '{s+=$5} END {print s+0}'); [ "$s" -gt "$m" ] && m=$s; done; echo $m`);
    const page = await lab.start(app, extra(arm));
    await sleep(3000);
    row.records = Object.keys((await lab.state(app, page)).seed).length;
    row.peak = mb(Number(await peak));
    row.running = mb(await bytes()); // what a backup in the background would find
    await halt();
    row.oldLogGone = !(await lab.files(app)).some((x) => x.name === old);
    return row;
  };
  for (let i = 0; i < TRIES; i++) for (const size of SIZES) for (const arm of ['with', 'without']) await guard(`size ${size} ${arm} ${i}`, async () => {
    await halt(); await lab.putBack(app, `size${size}`);
    const row = { size, arm, i, starts: [] };
    for (let k = 0; k < 3; k++) row.starts.push(await startAndSize(arm));
    lab.record({ kind: 'size', ...row });
    log('SIZE', JSON.stringify(row));
  });

  // Above the limit: a good small backup first, then a start on the 15 MB store, then the next backup.
  await shell('bmgr enable true');
  await shell('bmgr transport com.android.localtransport/.LocalTransport');
  await shell("settings put secure backup_local_transport_parameters 'is_encrypted=true'");
  const backup = async () => (await shell(`bmgr backupnow ${pkg}`)).split('\n').filter((l) => /with result|finished/i.test(l)).join(' | ');
  const leave = async () => {
    await shell('input keyevent KEYCODE_HOME'); await sleep(1500);
    for (let i = 0; i < 20 && (await lab.alive()); i++) { await shell(`am kill ${pkg}`); await sleep(500); }
    if (await lab.alive()) throw new Error('still running');
  };
  await as(`mkdir -p /data/data/${pkg}/dbl`);
  const safe = '/data/local/tmp/dbl-keep'; // pm clear empties the app's own folder
  await shell(`rm -rf ${safe}; mkdir -p ${safe}; cp -r /data/data/${pkg}/dbl/app-whole /data/data/${pkg}/dbl/app-size15 ${safe}/`);
  const fromSafe = async (slot) => {
    const names = (await shell(`ls ${safe}/app-${slot}`)).split(/\s+/).filter(Boolean);
    await as(`rm -rf ${app.dir}; mkdir -p ${app.dir}; cd ${app.dir}; touch ${names.join(' ')}`);
    for (const f of names) await shell(`cat ${safe}/app-${slot}/${f} > ${app.dir}/${f}`);
  };
  for (let i = 0; i < ROUNDS; i++) for (const arm of ['with', 'without']) await guard(`backup ${arm} ${i}`, async () => {
    const row = { arm, i };
    await shell(`pm clear ${pkg}`);
    await makeLab(ctx); // the grants again
    await ctx.launchLocal(undefined); await sleep(3000); await halt();
    const open = async (x) => {
      const page = await lab.start(app, x); await sleep(5000);
      return Object.keys((await lab.state(app, page)).seed).length;
    };
    await fromSafe('whole');
    row.small = await open(extra('without')); await leave();
    row.smallMB = mb(await bytes()); row.first = await backup();
    await fromSafe('size15');
    row.large = await open(extra(arm)); await sleep(8000); await leave();
    row.largeMB = mb(await bytes());
    const t = await lab.now();
    row.second = await backup();
    row.log = (await shell(`logcat -d -v epoch -T ${t} | grep -iE "quota|LocalTransport|PFTBT|FullBackup" | head -12`).catch(() => '')).split('\n').map((x) => x.slice(0, 220));
    row.noticeShown = (await shell('dumpsys notification --noredact | grep -ciE "backup|quota"').catch(() => '')).trim();
    await shell(`pm clear ${pkg}`);
    await makeLab(ctx);
    row.restore = (await shell(`bmgr restore 1 ${pkg}`)).split('\n').slice(-3).join(' | ');
    await shell("settings put secure backup_local_transport_parameters 'is_encrypted=true'");
    row.restoredMB = mb(await bytes());
    await sleep(1200);
    row.restored = await open('--ez wgLocalMode true --ez dblNoWrite true');
    await halt();
    lab.record({ kind: 'limit', ...row });
    log('LIMIT', JSON.stringify(row));
  });
  function as(cmd) { return lab.as(cmd); }
}
