// med-4kmt.20 W15, throwaway: a table file (.ldb) cut to half, made as in db-loss-proof. Does a new process help as the
// second opening in the same process does? On the trial app without MedTrackerDB, so the record database is opened first.
//   a  today's start check: a second opening in the same process
//   b  one opening per process, the process ended, started again: PROCESSES in a row
//   c  one opening, nothing after it; what is on the disk then?
// `newest`: the table of back then (it holds the test's filler). `oldest`: the one with the records. Tries fixed here.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const TRIES = 5;
const PROCESSES = 4;

export default async function dbLossTable(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossTable = { sum: {}, errors: 0 });
  log('PART', 'table', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const tables = async () => (await lab.files(app)).filter((f) => /\.ldb$/.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));

  await lab.seedApp();
  await lab.fullStart(app, { act: async (p) => { await lab.fillApp(p); await sleep(3000); } });
  await lab.keepAll(app, 'tables');
  const base = (await lab.fullStart(app)).ids;
  await lab.place(app, 'tables');
  lab.pull(app, 'tables', 'whole'); lab.record({ base });
  log('STORE', base.length, 'records', JSON.stringify(await lab.files(app)));
  if ((await tables()).length < 2) throw new Error('no two table files to begin with');

  /** One process, one start. What the engine answered to each opening, what the person sees, how many records are there. */
  const one = async (once) => {
    if (await lab.alive()) throw new Error('the last process is still there');
    await sleep(1200);
    const before = await lab.sums(app);
    const t = await lab.now();
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}${once ? ` --es dblHold once${t.replace('.', '')}` : ''}`);
    let shown = 'nothing';
    for (const end = Date.now() + 40_000; Date.now() < end && shown === 'nothing'; await sleep(300)) shown = [...(await lab.raw(t)).matchAll(/dbl shown (\w+)/g)].at(-1)?.[1] || 'nothing';
    await sleep(3000);
    const l = await lab.logs(t);
    const o = {
      shown: [...(await lab.raw(t)).matchAll(/dbl shown (\w+)/g)].at(-1)?.[1] || 'nothing',
      asked: l.opens.filter((x) => x.ev === 'asked').length,
      opens: l.opens.map((x) => `${x.n} ${x.db} ${x.ev}${x.dataLoss ? ` ${x.dataLoss}` : ''}${x.dataLossMessage ? ` ${x.dataLossMessage}` : ''}${x.error ? ` ${x.error}` : ''}`),
      chromium: l.chromium.map((x) => x.replace(/^.*?chromium: /, '').slice(0, 240)),
      deleted: l.opens.some((x) => x.dataLoss === 'total') || l.chromium.some((x) => /corrupted \(and deleted\)/.test(x)),
    };
    if (o.asked === 0 || (once && o.asked !== 1)) throw new Error(`not counted: ${o.asked} openings: ${JSON.stringify(o)}`);
    const first = l.opens.find((x) => ['success', 'error'].includes(x.ev));
    o.firstOpening = first ? first.ev : 'no answer';
    // Read only over an opening that worked, else the reading would be one more opening by the test.
    if (l.opens.some((x) => x.ev === 'success')) {
      const p = await ctx.attachPage(); if (!p) throw new Error('no page');
      o.records = await p.evaluate(async () => {
        window.__dblTest = true;
        try {
          const db = await new Promise((res, rej) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
          const ids = await new Promise((res, rej) => { const q = db.transaction('records').objectStore('records').getAllKeys(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
          db.close();
          return ids;
        } catch (e) { return String(e); } finally { window.__dblTest = false; }
      });
      o.missing = Array.isArray(o.records) ? base.filter((x) => !o.records.includes(x)).length : o.records;
      delete o.records;
      const after = await lab.logs(t); o.deletedByReading = !o.deleted && (after.opens.some((x) => x.dataLoss === 'total') || after.chromium.some((x) => /corrupted \(and deleted\)/.test(x)));
    }
    await ctx.shot(`table-${once ? 'once' : 'twice'}-${o.shown}`);
    await halt();
    const now = await lab.sums(app);
    const gone = before.split('\n').filter((x) => /\.ldb$/.test(x) && !now.includes(x)).map((x) => x.split(/\s+/)[1]);
    o.tablesChangedOrGone = gone; o.files = (await lab.files(app)).map((f) => `${f.name}:${f.size}`).join(' ');
    return o;
  };

  for (let i = 0; i < TRIES; i++) for (const which of ['newest', 'oldest']) for (const arm of ['a', 'b', 'c']) {
    const key = `${which} table | ${arm}`; const s = (r.sum[key] ||= { tries: 0, errors: 0 });
    for (let go = 0; go < 2; go++) try {
      await lab.place(app, 'tables');
      const f = (await tables()).at(which === 'newest' ? -1 : 0);
      await shell(`truncate -s ${Math.floor(f.size / 2)} ${app.dir}/${f.name}`);
      const row = { arm, which, i, cut: f.name, starts: [] };
      const count = arm === 'b' ? PROCESSES : arm === 'a' ? 2 : 1;
      for (let k = 0; k < count; k++) row.starts.push(await one(arm !== 'a'));
      // What could still be saved after the one failed opening: the folder itself, read later on a computer.
      if (arm === 'c' && i === 0) { await lab.keep(app, `after-${which}`); lab.pull(app, `after-${which}`, `after-${which}`); }
      s.tries++;
      const k = row.starts.map((x) => `${x.firstOpening}${x.deleted ? ', DELETED' : ''}, shown ${x.shown}, missing ${x.missing ?? '-'}`).join(' > ');
      s[k] = (s[k] || 0) + 1;
      lab.record(row); log('TABLE', JSON.stringify(row));
      break;
    } catch (e) {
      log(go ? 'TRY ERROR' : 'TRY AGAIN', key, i, e?.stack || e);
      if (go) { r.errors++; s.errors++; }
      for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  }
  log('TABLE TOTAL', JSON.stringify(r));
  if (r.errors) throw new Error(`NOT COMPLETE: ${r.errors} failed tries`);
}
