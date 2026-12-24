// med-4kmt.20 W15 and L10 (Archie 111417), throwaway: starts of the finished version on a healthy phone with room.
//   How many end in a restart by the app itself? Expected 0; any number goes to Miles.
//   How often does the shell answer the page's first questions later than the 3 s the page waits, or never?
// A store of normal size and a big one; right after an install and after an update (the same build installed over it) too.
// Numbers fixed here: 130 starts.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compare, folder, living } from '../leveldb-entries.mjs';
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const PLAN = { plain: 50, update: 10, install: 10 }; // plain and update for each store
const APK = 'android/app/build/outputs/apk/debug/app-debug.apk';

export default async function dbLossFstarts(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  let lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossFstarts = { rows: {}, errors: 0 });
  log('PART', 'fstarts', await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };

  /** What one start did since `t`. `pages`: its first questions to the shell, by page. */
  const count = async (key, i, t, shown) => {
    const text = await lab.raw(t); const s = (r.rows[key] ||= { starts: 0, restarts: 0, moreThanOneOpening: 0, notShown: 0, shellAsked: 0, neverAnswered: 0, over3s: 0, longestMs: 0, ms: [] });
    const restarts = [...text.matchAll(/"dbl restart asked (\{.*?\})", source/g)].map((m) => m[1]);
    const started = [...text.matchAll(/Start proc (\d+):com\.example\.medtracker\/u0a\d+ for (\S+)/g)].map((m) => `${m[1]} ${m[2]}`);
    const opens = (await lab.logs(t)).opens;
    const extra = opens.filter((o) => o.ev === 'asked' && (o.db !== 'medtracker-cloud' || o.n > 1) && !/UtilityScript/.test(o.by)).map((o) => `${o.n} ${o.db} ${o.by.slice(0, 300)}`);
    const answers = await lab.answers(t);
    if (!opens.some((o) => o.ev === 'asked') || !answers.length) throw new Error(`not counted: the spy did not speak: ${opens.length} openings, ${answers.length} questions`);
    s.starts++; s.shellAsked += answers.length;
    if (restarts.length || started.length > 1) s.restarts++;
    if (extra.length) s.moreThanOneOpening++;
    if (!['today', 'scene'].includes(shown)) s.notShown++;
    for (const a of answers) { if (a.ms === null) s.neverAnswered++; else { s.ms.push(a.ms); if (a.ms > 3000) s.over3s++; if (a.ms > 5000) s.over5s = (s.over5s || 0) + 1; s.longestMs = Math.max(s.longestMs, a.ms); } }
    // What the shell did to the database at this start, in its own words; anything but clean or no-folder is an intervention.
    const cuts = (await lab.processCuts(t)).flatMap((p) => p.lines); const words = cuts.map((l) => / (?:log|manifest) cut (\S+)/.exec(l)?.[1]);
    s.shell ||= {}; for (const w of words.length ? words : ['no line']) s.shell[w] = (s.shell[w] || 0) + 1;
    if (!words.length || words.some((w) => !['clean', 'no-folder'].includes(w))) { s.interventions = (s.interventions || 0) + 1; log('INTERVENTION OR NO LINE', key, i, JSON.stringify(cuts)); }
    const row = { key, i, shown, cuts, restarts, started, extra, answers: answers.map((a) => `${a.op} ${a.ms}`), opens: opens.map((o) => `${o.n} ${o.db} ${o.ev} ${o.error || ''}`) };
    lab.record(row);
    if (restarts.length || started.length > 1 || extra.length || !['today', 'scene'].includes(shown)) { log('LOOK AT', JSON.stringify(row)); await ctx.shot(`fstarts-${key.replace(/\W+/g, '-')}-${i}`); }
  };
  const once = async (key, i) => {
    if (await lab.alive()) throw new Error('the last process is still there');
    await sleep(1200);
    const t = await lab.now();
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}`);
    let shown = 'nothing';
    for (const end = Date.now() + 45_000; Date.now() < end && shown === 'nothing'; await sleep(300)) shown = [...(await lab.raw(t)).matchAll(/dbl shown (\w+)/g)].at(-1)?.[1] || 'nothing';
    await sleep(4000); // a restart after the first picture counts as well
    await count(key, i, t, [...(await lab.raw(t)).matchAll(/dbl shown (\w+)/g)].at(-1)?.[1] || 'nothing');
    await halt();
  };
  const attempt = async (key, i, fn) => {
    try { await fn(); } catch (e) {
      r.errors++; log('TRY ERROR', key, i, e?.stack || e);
      for (let j = 0; ; j++) { try { await halt(); break; } catch (x) { if (j > 20) throw x; await sleep(5000); } }
    }
  };

  /** The database as it lies on the phone, the app stopped: read from its files, so that counting opens nothing. */
  const snapshot = async (name) => {
    if (await lab.alive()) throw new Error('the app runs, its files are not still');
    const files = {}; const dest = join(ctx.out, 'big-store', name); mkdirSync(dest, { recursive: true });
    for (const f of await lab.files(app)) if (/\.(log|ldb)$|^MANIFEST|^CURRENT$/.test(f.name)) { files[f.name] = lab.bytes(`${app.dir}/${f.name}`); if (files[f.name].length !== f.size) throw new Error(`${f.name}: read ${files[f.name].length} of ${f.size}`); writeFileSync(join(dest, f.name), files[f.name]); }
    return folder(living(files)); // only what the engine would open; a file it needs and that isn't there throws
  };

  // Right after an install: nothing of an earlier one is left; the test's own first run fills the store.
  for (let i = 0; i < PLAN.install; i++) await attempt('after an install', i, async () => {
    await halt();
    execFileSync('adb', ['uninstall', pkg]); execFileSync('adb', ['install', APK]);
    lab = await makeLab(ctx);
    const t = await lab.now();
    await ctx.launchLocal('today'); await sleep(4000);
    // The scene's own seeding reloads the page once; the openings are counted per page.
    await count('after an install', i, t, 'scene');
    await halt();
  });

  for (const store of ['normal', 'big']) {
    let before; let confirmed = [];
    if (store === 'normal') await lab.seedApp();
    else {
      let saves = 0;
      await lab.fullStart(app, { act: async (p, t) => { await lab.stream(app, p, 5_000_000); await sleep(40_000); confirmed = (await lab.logs(t)).saved; saves = confirmed.length; } });
      log('BIG', saves, 'saves');
      if (saves < 2000) throw new Error(`the big store has only ${saves} more records`);
    }
    log('STORE', store, JSON.stringify(await lab.files(app)));
    if (store === 'big') { await halt(); before = await snapshot('before'); }
    for (let i = 0; i < PLAN.plain; i++) await attempt(`${store} store`, i, () => once(`${store} store`, i));
    for (let i = 0; i < PLAN.update; i++) await attempt(`${store} store, after an update`, i, async () => {
      execFileSync('adb', ['install', '-r', APK]); await sleep(3000); await halt();
      await once(`${store} store, after an update`, i);
    });
    if (store === 'big') { await halt(); r.bigStore = { confirmedWhileFilling: confirmed.length, ...compare(before, await snapshot('after'), confirmed) }; log('BIG STORE BEFORE AND AFTER', JSON.stringify(r.bigStore)); }
  }
  for (const s of Object.values(r.rows)) { s.ms.sort((a, b) => a - b); s.medianMs = s.ms[s.ms.length >> 1]; delete s.ms; }
  log('FSTARTS TOTAL', JSON.stringify(r));
  if (!r.bigStore.ok) throw new Error(`FOR MILES: the big store is not the same after the starts: ${JSON.stringify(r.bigStore).slice(0, 600)}`);
  if (r.errors) throw new Error(`NOT COMPLETE: ${r.errors} starts not counted`);
}
