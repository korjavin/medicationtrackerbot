// med-4kmt.13, acceptance 5, throwaway: how large does the newest log get in the real app? A backup of 30,000 and of
// 60,000 records is restored through the app's own import, then the page reloads, as Settings > Restore does. The log's
// size is read all through on the device, and again after a forced stop: at the end, somewhere in the middle, and after
// a minute of saves behind it. With the cut built in, its own time for that log as well. Tries fixed here.
import { makeLab } from '../db-loss-lib.mjs';
import { parseLog } from '../leveldb-log.mjs';
export const retry = false;
const SIZES = [30_000, 60_000];
const TRIES = { end: 4, middle: 6, saves: 3 };

export default async function dbLossRestore(ctx) {
  const { shell, sleep, log } = ctx;
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossRestore = { rows: [], errors: 0 });
  const draw = lab.draws(20261224);
  const halt = async () => { await lab.stop(); await lab.gone(); };
  await lab.seedApp(); await lab.keepAll(app, 'whole');
  const has = await lab.hasCut();

  /** The backup file's text, made in the page from the app's own export: the kinds a person enters by hand, and pulse samples. */
  const make = (page, n) => page.evaluate(async (want) => {
    const v = JSON.parse(await window.CloudVault.exportAll()); const d = v.data;
    const at = (i) => new Date(Date.now() - 86400000 - i * 1800000).toISOString();
    const note = (i) => `entry ${i} ${Array.from(crypto.getRandomValues(new Uint8Array(40)), (x) => String.fromCharCode(97 + (x % 26))).join('')}`;
    d.bp.readings = []; d.weight.logs = []; d.food.logs = []; d.diary.notes = []; d.vitals.heart = [];
    for (let i = 0; i < want; i++) {
      const k = i % 10;
      if (k < 3) d.bp.readings.push({ measured_at: at(i), systolic: 110 + (i % 40), diastolic: 70 + (i % 20), pulse: 60 + (i % 30), site: 'left_arm', position: 'sitting', ignore_calc: false, notes: note(i), tag: '' });
      else if (k < 4) d.weight.logs.push({ measured_at: at(i), weight: 80 + (i % 50) / 10, notes: note(i) });
      else if (k < 9) d.food.logs.push({ eaten_at: at(i), name: note(i), weight: 150, calories: 78, carbs: 21, protein: 1, fat: 2, is_meal: false });
      else d.diary.notes.push({ content: `${note(i)} ${note(i)} ${note(i)}`, tag: 'SLEEP', created_at: at(i) });
    }
    for (let i = 0; i < want * 1.25; i++) d.vitals.heart.push({ date_time: new Date(Date.now() - 86400000 - i * 864000).toISOString(), tz_offset: 0, value: 55 + (i % 60), type: 1 });
    window.dblBackup = JSON.stringify(v);
    const gz = await new Response(new Blob([window.dblBackup]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    return { jsonMB: +(window.dblBackup.length / 1048576).toFixed(1), gzMB: +(gz.byteLength / 1048576).toFixed(1) };
  }, n);
  /** On the device, about every 50 ms until the file `stop` appears: the size of the log with the highest number. */
  const watch = () => {
    const f = '/data/local/tmp/dbl-watch';
    const done = shell(`rm -f ${f}; m=0; c=0; while [ ! -f ${f} ]; do l=$(ls ${app.dir} | grep -E "^[0-9]+\\.log$" | sort -n | tail -1); s=$(stat -c %s ${app.dir}/$l 2>/dev/null || echo 0); [ $s -gt $m ] && m=$s; c=$((c+1)); sleep 0.05; done; echo $m $c`);
    done.catch(() => {});
    return async () => { await shell(`touch ${f}`); const [max, looks] = (await done).trim().split(/\s+/).map(Number); return { max, looks }; };
  };
  const top = async () => {
    const files = await lab.files(app); const l = files.filter((f) => /^\d+\.log$/.test(f.name)).sort((a, b) => parseInt(a.name, 10) - parseInt(b.name, 10));
    // Every log, oldest first: a log that rolled over can leave an older one, and the cut looks at the newest only.
    const ends = l.map((x) => { const p = parseLog(lab.readFile(app, x.name)); return `${x.name}:${x.size}:${p.bad ? 'damaged' : p.tail === 'unfinished' ? 'half' : 'clean'}`; });
    return { newest: l.at(-1)?.size ?? 0, logs: l.length, ends, all: files.reduce((a, f) => a + f.size, 0) };
  };
  const one = async (n, how, i, importMs) => {
    await lab.place(app, 'whole');
    const row = { n, how, i };
    const page = await lab.start(app); await sleep(2000);
    Object.assign(row, await make(page, n));
    const end = watch();
    const run = page.evaluate(async () => { const t = performance.now(); await window.CloudVault.importAll(window.dblBackup, { mode: 'replace' }); return Math.round(performance.now() - t); });
    run.catch(() => {});
    if (how === 'middle') { row.at = Math.round(draw() * importMs); await sleep(row.at); }
    else {
      row.importMs = await run;
      await page.reload({ waitUntil: 'load' }); await ctx.waitLocalReady(page); await page.evaluate(() => window.MedTrackerCloudReady); await sleep(3000);
      if (how === 'saves') { await lab.stream(app, page, 1); await sleep(60_000); }
      else row.records = Object.keys((await lab.state(app, page)).seed).length;
    }
    await halt();
    row.during = await end(); row.atStop = await top();
    if (has) { await lab.clearLines(); const l = await lab.wake(); row.line = l[0].line; row.manifestLine = l[0].manifest?.line; await halt(); }
    if (row.atStop.ends.slice(0, -1).some((x) => !x.endsWith('clean'))) { row.olderLogNotClean = true; await lab.keep(app, 'older'); lab.pull(app, 'older', `older-${n}-${how}-${i}`); }
    row.starts = [];
    for (let k = 0; k < 2; k++) { const st = await lab.fullStart(app); row.starts.push({ loss: st.loss, records: st.ids.length + st.ns.length, logs: (await top()).ends }); }
    if (row.records !== undefined && row.records < n) throw new Error(`only ${row.records} of ${n} records after the restore`);
    r.rows.push(row); lab.record(row); log('RESTORE', JSON.stringify(row));
    return row;
  };
  for (const n of SIZES) {
    let ms = 20_000;
    for (const how of ['end', 'middle', 'saves']) for (let i = 0; i < TRIES[how]; i++) {
      try { const x = await one(n, how, i, ms); if (x.importMs) ms = x.importMs; if (how === 'end' && i === 0) { await lab.keep(app, `restored${n}`); lab.pull(app, `restored${n}`, `restored${n}`); } } catch (e) {
        r.errors++; log('TRY ERROR', n, how, i, e?.stack || e); await shell('touch /data/local/tmp/dbl-watch'); for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
      }
    }
  }
  const all = r.rows.flatMap((x) => [x.during.max, x.atStop.newest]);
  log('RESTORE TOTAL', JSON.stringify({ stopsWithTwoLogs: r.rows.filter((x) => x.atStop.logs > 1).length, halfInNewest: r.rows.filter((x) => x.atStop.ends.at(-1)?.endsWith('half')).length, olderNotClean: r.rows.filter((x) => x.olderLogNotClean).length, lost: r.rows.filter((x) => x.starts.some((y) => y.loss)).length, tries: r.rows.length, errors: r.errors, largestEver: Math.max(...all), largestAtStop: Math.max(...r.rows.map((x) => x.atStop.newest)) }));
  if (r.errors || !r.rows.length) throw new Error(`NOT COMPLETE: ${r.errors} failed tries`);
}
