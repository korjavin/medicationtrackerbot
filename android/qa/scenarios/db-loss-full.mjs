// med-4kmt.13, throwaway: a really full disk, today's app against the same with the shell's cut (by script).
// One try: the store put back, the disk filled to the level, a start, a save, two starts; then room again and one
// more start. `half`: the store already ends in half a record. `burst`: the app's own saves until the disk refuses
// one. (Going on in the same run after that, limit C5: db-loss-refused.) Between tries the store, the shell's memory
// and the filler are put back. Tries fixed here. `product`: acceptance 4, run on
// the build with LogCut.kt (its rows: "cut") and on its base (its rows: "today"); a cut has run when its line says so.
import { makeLab } from '../db-loss-lib.mjs';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { batches, compare, countFiles, folder, forms, gate, living, refusedShape, takenOut, takenOutOfTable } from '../leveldb-entries.mjs';
import { backup } from './file-backup.mjs';
import { join } from 'node:path';
import { decide, parseLog } from '../leveldb-log.mjs';
export const retry = false;
const LEVELS = [0, 200, 3584, 5120]; // KB the app can still write; 0 came out of run 51523564674
const ROOM = 100 * 1024; // KB, "there is room again"
const CASES = {
  'one save | today': {}, 'one save | cut': { cut: true },
  'half record | today': { half: true }, 'half record | cut': { half: true, cut: true },
  'saves until refused, then stopped | today': { burst: true }, 'saves until refused, then stopped | cut': { burst: true, cut: true },
  // The finished restart (med-4kmt.19 and .20), nothing held back by the test: the app is left alone until it settles.
  'saves until refused, then the app alone | cut': { burst: true, cut: true, alone: true },
  // med-4kmt.16, Archie 110923: at the engine's first close the page opens nothing more and the script stops the app.
  'saves until refused, then stopped | cut, nothing reopens': { burst: true, cut: true, hold: true },
};
const names = Object.keys(CASES);
// `hold`: the arm "nothing reopens" alone (Miles 111167); 0 KB on Android 15 is done (51531798456). In its first
// WATCHED tries per level the log's length is followed, for the state at the moment of a refusal (Archie 111035).
const WATCHED = 4;
// `nocache`: `hold` with Webb's trial (no MedTrackerDB without an account), 113 at 0.2 MB. `near`: the same level, today's way.
// `aside`: the short trial of `done` before the long rows; the first try of each level gets a log damaged by hand.
// `short`: the row on the 1.0 commit (Miles 112127): 12 tries, on 113 six of them at 0.2 MB.
// `repair`: like `aside`, but the first try of each level gets the shape the shell repairs, and one try loses adb on purpose.
// `nopage` (Miles 116277): a normal try counted twice, by the app and from the copied files, save by save; one save taken out
// of a copy; and a try whose attach is blocked on purpose: at 3.5 MB on the still full phone, at 0.2 MB at the last reading.
const PLAN = { nopage: { tries: 2, spare: 3, levels: [3584, 200], fullStarts: 3, cases: names.slice(6, 7) }, repair: { tries: 2, spare: 2, levels: [3584, 200], fullStarts: 3, cases: names.slice(6, 7) }, short: { tries: 6, spare: 5, levels: LEVELS, fullStarts: 3, cases: names.slice(6, 7) }, aside: { tries: 2, spare: 1, levels: [3584, 200], fullStarts: 3, cases: names.slice(6, 7) }, catch: { tries: 80, levels: [3584], fullStarts: 0, cases: names.slice(6, 7) }, nocache: { tries: 15, spare: 5, levels: [200], fullStarts: 3, cases: names.slice(7) }, near: { tries: 15, spare: 5, levels: [200], fullStarts: 3, cases: names.slice(4, 6) }, hold: { tries: 15, spare: 5, levels: [200, 0], fullStarts: 3, cases: names.slice(7) }, done: { tries: 15, spare: 5, levels: LEVELS, fullStarts: 3, cases: names.slice(6, 7) }, zero: { tries: 15, spare: 5, levels: [0], fullStarts: 3, cases: [...names.slice(4, 6), names[7]] }, pilot: { tries: 1, cases: names.slice(0, 6) }, main: { tries: 15, cases: names.slice(0, 4) }, more: { tries: 15, cases: names.slice(4, 6) }, product: { tries: 15, cases: names.slice(0, 6) } };
const MAX_MS = 180 * 60_000;
const FILL = '/data/local/tmp/dbl-full';

export default (ctx) => run(ctx, 'main');
/** The app's last process (`any`: the latest such one), if Android ended it because an app whose provider it used had died; else nothing. Any sign that it crashed or hung by itself: nothing. */
export function endedByAndroid(text, pkg, any = false) {
  const lines = text.split('\n'); const starts = lines.flatMap((l, k) => (l.includes(`:${pkg}/`) && / Start proc \d+:/.test(l) ? [k] : []));
  for (let n = starts.length - 1; n >= 0; n--) {
    const life = lines.slice(starts[n], starts[n + 1]); const pid = / Start proc (\d+):/.exec(life[0])[1]; const at = life.findIndex((l) => l.includes(`Killing ${pid}:${pkg}/`));
    const own = life.some((l, k) => l.includes(`ANR in ${pkg}`) || ((at < 0 || k < at) && l.includes(`Process ${pkg} (pid ${pid}) has died`)) || l.includes(`Process: ${pkg}, PID: ${pid}`) || (/Fatal signal|FATAL EXCEPTION|am_crash|>>> /.test(l) && new RegExp(`\\b${pid}\\b`).test(l)));
    if (at >= 0 && !own && /: depends on provider \S+ in dying proc /.test(life[at])) return { pid, ended: life[at].trim(), before: lines.slice(0, starts[n] + at).join('\n') };
    if (!any || own || (at >= 0 && !life[at].includes(`: stop ${pkg} `))) break; // an earlier kill covers no later process that ended in another way; the test's own stop is none
  }
  return {};
}
/** Was a save refused? The page says so, or the process that was saving asked for its restart; one that only opened doesn't count. */
export const refusedIn = (text) => { const by = (re) => [...text.matchAll(re)].map((m) => m[1]); const saving = by(/^\s*[\d.]+\s+(\d+) .*"dbl saved \d{6,}"/gm); return /"dbl error refused \d/.test(text) || by(/^\s*[\d.]+\s+(\d+) .*"dbl restart asked/gm).some((p) => saving.includes(p)); };
export async function run(ctx, part, product = false) {
  const { shell, sleep, log, pkg } = ctx;
  const t0 = Date.now();
  const lab = await makeLab(ctx);
  const { app } = lab.subjects;
  const r = (ctx.results.dbLossFull = { part, sum: {}, errors: 0, outOfTime: 0 });
  log('PART', `full ${part}`, await shell('dumpsys webviewupdate | grep -i "current webview package"'));
  const halt = async () => { await lab.stop(); await lab.gone(); };
  const free = async () => Number(await shell('sync; df -k /data | tail -1 | awk \'{print $4}\''));
  const KEPT = `/data/data/${pkg}/dbl-kept`;
  const REST = `/data/data/${pkg}/dbl-rest`;
  const empty = () => shell(`rm -f ${FILL} ${REST}; sync`);
  let reserve = 0; // KB that df calls free although no write gets them
  /** The sizes are worked out here: the device's shell counts in 32 bits. */
  const fill = async (leaveKB) => {
    // ext4 keeps 16 MB that df calls free and nobody can write (run 51522541230), and Android more that only root can
    // (run 51523564674: 5 MB "free" and the app could write nothing). So the last part is written as the app's own user
    // until a write is refused, that is the floor, then exactly `leaveKB` are given back: room the app can really use.
    const said = [];
    await shell(`rm -f ${REST} ${FILL}; sync`);
    const [a, size1] = (await lab.as('stat -f -c "%a %S" .')).trim().split(/\s+/).map(Number);
    said.push(`${(a * size1) / 1024} KB for the app`, await shell(`fallocate -l ${a * size1 - 96 * 1024 * 1024} ${FILL} 2>&1; true`));
    for (let i = 0; i < 6; i++) {
      const end = await lab.as(`rm -f ${REST}; sync; dd if=/dev/zero of=${REST} bs=4096 2>&1; sync; dd if=/dev/zero bs=4096 2>&1 >> ${REST}; sync; true`);
      const floor = await free(); const size = await lab.size(REST);
      if (!/No space left/.test(end) || size < (leaveKB + 1024) * 1024) { said.push(`${floor} KB, rest ${size}: ${end}`); continue; }
      if (leaveKB) await shell(`truncate -s ${size - leaveKB * 1024} ${REST}`);
      const now = await free();
      if (Math.abs(now - floor - leaveKB) <= Math.max(60, leaveKB * 0.04)) { reserve = floor; return now - floor; }
      said.push(`floor ${floor} KB, then ${now} KB`);
    }
    throw new Error(`the disk cannot be filled to ${leaveKB} KB: ${await free()} KB free; ${said.join(' | ')}; ${await shell('mount | grep " /data "; df -k /data; true')}`);
  };
  // Folders the shell set aside (med-4kmt.22): copied off the phone, then read without the cut's rule. A confirmed save must be
  // in them, before or behind the damage; "confirmed" is this script's own list of what the page called complete.
  const ASIDE = `/data/data/${pkg}/no_backup`;
  const aside = async (dest, done, base) => {
    const names = (await shell(`ls ${ASIDE} 2>/dev/null; true`)).split(/\s+/).filter((x) => /^(wg-)?aside-.*\.leveldb$/.test(x));
    const read = [];
    for (const name of names) {
      const files = {}; mkdirSync(join(dest, name), { recursive: true });
      for (const f of (await shell(`ls ${ASIDE}/${name}`)).trim().split(/\s+/)) writeFileSync(join(dest, name, f), files[f] = lab.bytes(`${ASIDE}/${name}/${f}`));
      read.push({ name, sizes: Object.entries(files).map(([f, b]) => `${f}:${b.length}`).join(' '), ...folder(files, done) });
    }
    const absent = done.filter((n) => !read.some((x) => x.found.has(n))); const seedAbsent = base.filter((id) => !read.some((x) => x.ids.has(id)));
    const unread = read.flatMap((x) => x.unread);
    return {
      gate: gate(names, absent, seedAbsent, unread),
      confirmed: done.length, behind: read.reduce((a, x) => a + x.behind.length, 0), absent, seedAbsent, unread,
      folders: read.map(({ name, sizes, count, uncommitted, damage }) => ({ name, sizes, count, uncommitted, damage })),
    };
  };
  // The repair (Miles 112606): seen by its line and by the small file with the cut-off end. That file may hold a half entry
  // and behind it only clean-ups of the engine: deletes of its own notes, keys 00 00 00 00 32 (Archie 112605).
  const NOTE = Buffer.from([0, 0, 0, 0, 50]);
  const repairs = async (dest, lines) => {
    const names = (await shell(`ls ${ASIDE} 2>/dev/null; true`)).split(/\s+/).filter((x) => /^(wg-)?aside-/.test(x) && !/\.(leveldb|blob)$/.test(x));
    const ends = names.map((name) => {
      const b = lab.bytes(`${ASIDE}/${name}`); mkdirSync(dest, { recursive: true }); writeFileSync(join(dest, name), b); const behind = batches(b);
      return { name, bytes: b.length, behind: behind.length, onlyCleanUps: behind.length > 0 && behind.at(-1).end === b.length && behind.every((x) => x.ops.every((o) => !o.put && o.k.subarray(0, 5).equals(NOTE))) };
    });
    const said = [...new Set(lines.map((l) => /\brepaired\b.*/.exec(l || '')?.[0]).filter(Boolean))]; // the same line comes with and without its time
    return { said, ends, repaired: said.length > 0 || ends.length > 0, agree: said.filter((l) => !/\bunkept\b/.test(l)).length === ends.length && ends.every((x) => x.onlyCleanUps) };
  };
  // The words of med-4kmt.24 L7, line by line and in order: repaired, almost + its reason, behind, or a plain bad.
  const words = (lines) => lines.flatMap((l) => { const m = /log cut (.*)/.exec(l || '')?.[1]; if (!m) return []; const a = /\balmost\W+(\w+)/.exec(m);
    const w = /\brepaired\b/.test(m) ? (/\bunkept\b/.test(m) ? 'repaired unkept' : 'repaired') : a ? `almost ${a[1]}` : /^behind\b/.test(m) ? 'behind' : /^bad\b/.test(m) ? 'bad' : null; return w ? [w + (!/^repaired/.test(w) && /\baside\b/.test(m) ? ' aside' : '')] : []; });
  const asideAfterRepair = (w) => { const at = w.findIndex((x) => /^repaired/.test(x)); return at >= 0 && w.slice(at).some((x) => /aside$/.test(x)); };
  const look = async () => {
    const d = await lab.inspect(app);
    const of = (x) => (!x ? 'none' : x.bad ? 'damaged' : x.tail === 'unfinished' ? 'half' : 'clean');
    return { log: of(d.log), manifest: of(d.manifest), files: d.files, why: d.log?.why, bad: d.log?.bad, good: d.log?.good };
  };
  /** Wait for what the person sees (dbl-spy.js), then say it with what the engine said. */
  /** Everything about opening from the first close on: who asked (the call chain) and what came of it. */
  const afterClose = (opens) => { const k = opens.findIndex((o) => o.ev === 'close'); return k < 0 ? [] : opens.slice(k, k + 40).map((o) => `${o.at} ${o.db} ${o.ev} ${o.error || ''}${o.ev === 'asked' || o.ev === 'held' ? ` ${o.by}` : ''}`.slice(0, 900)); };
  /** Stop the app as soon as the engine has closed the database. Answers whether it had. */
  const stopAtClose = async (t, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if ((await lab.logs(t)).opens.some((o) => o.ev === 'close')) { await lab.stop(); return true; }
    return false;
  };
  const outcome = async (t, ms = 45_000, hold = false) => {
    const said = async () => [...(await shell(`logcat -d -v epoch -T ${t} | grep "dbl shown"; true`)).matchAll(/dbl shown (\w+)/g)].map((m) => m[1]);
    for (const end = Date.now() + ms; Date.now() < end && !(await said()).length;) { if (hold && await stopAtClose(t, 1)) break; await sleep(300); }
    const stopped = hold ? await stopAtClose(t, 3000) : (await sleep(3000), false);
    const l = await lab.logs(t);
    return {
      shown: stopped ? 'stopped at the close' : (await said()).at(-1) || 'nothing',
      afterClose: afterClose(l.opens),
      // Not lab's lossLine: "Failed to open" can be the full disk alone.
      loss: l.opens.some((o) => o.dataLoss === 'total') || l.chromium.some((x) => /corrupted \(and deleted\)/.test(x)),
      openErrors: [...new Set(l.opens.filter((o) => o.ev === 'error').map((o) => `${o.db}: ${o.error}`))],
      // The engine found damage, with or without an app start in between.
      damageFound: l.chromium.some((x) => /Corruption/.test(x)),
      engine: [...new Set(l.chromium.map((x) => x.replace(/^.*?chromium: /, '').replace(/\/data\/user\S+leveldb,/, '').slice(0, 240)))].slice(0, 6),
    };
  };
  // Miles 116277: "no page" could be the app itself. So before a try is given up: why, does the page answer a tap, and once more.
  let troubles = [];
  const noPage = async () => {
    const say = (cmd) => shell(cmd).catch((e) => `not read: ${String(e?.message).split('\n')[0]}`);
    const t = await lab.now(); const pid = await lab.alive(); const name = `no-page-${troubles.length}-${t}`; const o = { at: t, pid, blocked: Boolean(ctx.noAttach), error: ctx.results.attach?.at(-1)?.error };
    troubles.push(o);
    o.sockets = await say('cat /proc/net/unix | grep devtools; true'); o.ps = pid && await say(`ps -A | grep ${pid}; true`); o.focus = await say('dumpsys window | grep -E "mCurrentFocus|mFocusedApp"; true');
    mkdirSync(join(ctx.out, 'no-page'), { recursive: true });
    const picture = (when) => { try { writeFileSync(join(ctx.out, 'no-page', `${name}-${when}.png`), execFileSync('adb', ['exec-out', 'screencap -p'], { maxBuffer: 1 << 28, timeout: 60_000 })); } catch (e) { o.picture = `${when}: ${String(e?.message).split('\n')[0]}`; } };
    picture('before');
    const [w, h] = /(\d+)x(\d+)\s*$/.exec(await say('wm size'))?.slice(1).map(Number) || [1080, 2400];
    o.tap = {};
    for (const [tab, x] of [['health', 0.885], ['today', 0.115]]) { // the last and the first tab of the bar
      const from = await lab.now(); await say(`input tap ${Math.round(w * x)} ${Math.round(h * 0.942)}`); o.tap[tab] = false;
      for (const end = Date.now() + 15_000; Date.now() < end && !o.tap[tab]; await sleep(500)) o.tap[tab] = [...(await say(`logcat -d -v epoch -T ${from} | grep "dbl tab"; true`)).matchAll(/ (\d+) +\d+ I .*dbl tab (\w+)/g)].some((m) => m[1] === pid && m[2] === tab);
      await sleep(1500); picture(tab);
    }
    o.answered = o.tap.health && o.tap.today;
    log('NO PAGE', JSON.stringify(o));
    const p = await attach(); o.lastAttach = Boolean(p); return p;
  };
  // `oldWay`: attached although Playwright's own way would have taken the wrong process (the likely cause of "no page").
  let oldWay = [];
  const attach = async () => { const p = await ctx.attachPage(); const x = ctx.results.attach?.at(-1)?.oldWayWouldFail; if (p && x) oldWay.push(x); return p; };
  const page = async () => { for (let i = 0; i < 4; i++) { const p = await attach(); if (p) return p; if (ctx.noAttach) break; } const p = await noPage(); if (p) return p; throw new Error('no page'); };
  /** The app's database copied off the stopped phone, then every confirmed save and starting record looked for one by one. */
  // `alive` takes a failed question for "not running"; here only a clear answer will do.
  const still = async () => { await halt(); const x = await shell(`pidof ${pkg}; echo "end $?"`); if (x.trim() !== 'end 1') throw new Error(`the app is not shown to be stopped: ${x}`); };
  const fromFiles = async (dest, done) => {
    await still();
    const files = {}; mkdirSync(dest, { recursive: true });
    for (const f of await lab.files(app)) if (/\.(log|ldb|sst)$|^MANIFEST-|^CURRENT$/.test(f.name)) { const b = lab.bytes(`${app.dir}/${f.name}`); if (b.length !== f.size) throw new Error(`${f.name}: read ${b.length} of ${f.size}`); writeFileSync(join(dest, f.name), files[f.name] = b); }
    return { files, ...countFiles(files, done, base) };
  };
  const short = ({ gate: g, count, used, ends, absent, seedAbsent, uncommitted }) => ({ gate: g, count, used, ends, absent, seedAbsent, uncommitted });
  const read = async (one, base) => {
    if (one.shown !== 'today') return one;
    let st;
    try { st = await lab.state(app, await page()); } catch (e) { if (/no page/.test(e?.message)) throw e; return { ...one, unread: String(e?.message).split('\n')[0] }; } // the disk is full for a reader too
    return { ...one, records: Object.keys(st.seed).length, missing: base.filter((x) => !(x in st.seed)).length, ns: st.ns, ...(part === 'nopage' && { ids: Object.keys(st.seed) }) };
  };
  const estimate = (p) => p.evaluate(async () => { const e = await navigator.storage.estimate(); return { usageKB: Math.round(e.usage / 1024), quotaKB: Math.round(e.quota / 1024) }; }).catch((e) => String(e).slice(0, 120));
  const go = async (hold) => {
    if (await lab.alive()) throw new Error('the last process is still there');
    await sleep(1200);
    const t = await lab.now();
    await shell('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
    await shell(`am start -W -n ${pkg}/${app.activity}${hold ? ` --es dblHold h${t.replace('.', '')}` : ''}`);
    return outcome(t, 45_000, hold);
  };

  /** The app left alone since `t` until nothing changed for 15 s: its processes, its screens, every opening. */
  const settle = async (t, ms = 180_000) => {
    let was = ''; let since = Date.now(); let o;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
      const text = await lab.raw(t);
      const started = [...text.matchAll(/Start proc (\d+):com\.example\.medtracker\/u0a\d+ for (\S+)/g)].map((m) => `${m[1]} ${m[2]}`);
      const shown = [...text.matchAll(/^\s*([\d.]+)\s+(\d+) .*dbl shown (\w+)/gm)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
      o = { started, shown, alive: await lab.alive() };
      const now = JSON.stringify(o);
      if (now !== was) { was = now; since = Date.now(); } else if (Date.now() - since > 15_000) { o.settled = true; break; }
    }
    const l = await lab.logs(t);
    // Archie 111287: how long a process still lives after the engine's close. By Android's own line about its end.
    const ends = []; const shutAt = new Map(); const callAt = new Map();
    for (const line of (await lab.raw(t)).split('\n')) {
      const q = /^\s*([\d.]+)\s+(\d+) .*"dbl restart asked/.exec(line); if (q) { if (!callAt.has(q[2])) callAt.set(q[2], Number(q[1])); continue; }
      const c = /^\s*([\d.]+)\s+(\d+) .*"ev":"close"/.exec(line); if (c && !shutAt.has(c[2])) { shutAt.set(c[2], Number(c[1])); continue; }
      const d = /^\s*([\d.]+)\s.*?(?:Process com\.example\.medtracker \(pid (\d+)\) has died|Killing (\d+):com\.example\.medtracker\/)/.exec(line); const pid = d?.[2] || d?.[3];
      if (pid) ends.push({ pid, at: Number(d[1]), afterCallMs: callAt.has(pid) ? Math.round((Number(d[1]) - callAt.get(pid)) * 1000) : null, afterCloseMs: shutAt.has(pid) ? Math.round((Number(d[1]) - shutAt.get(pid)) * 1000) : null });
    }
    // An opening after a close in the same process is what the restart must prevent. seq starts anew in a new process,
    // so the process id of the log line counts.
    const shut = new Set(); const reopened = [];
    for (const line of (await lab.raw(t)).split('\n')) {
      const m = /^\s*([\d.]+)\s+(\d+) .*dbl open \{.*?"db":"([^"]+)","ev":"(close|asked)"/.exec(line); if (!m) continue;
      if (m[4] === 'close') shut.add(m[2]); else if (shut.has(m[2])) reopened.push(`${m[1]} ${m[2]} ${m[3]}`);
    }
    return { ...o, reopened, ends, loss: l.opens.some((x) => x.dataLoss === 'total') || l.chromium.some((x) => /corrupted \(and deleted\)/.test(x)), damageFound: l.chromium.some((x) => /Corruption/.test(x)) };
  };
  /** The lasting message of #1892 / med-4kmt.20 W5: there, still there after 30 s, gone once closed. */
  const message = async (shoot) => {
    const p = await page(); const there = () => p.evaluate(() => document.querySelector('#store-reload-banner .wg-banner__text')?.textContent || null);
    const text = await there(); if (!text) return { text };
    await shoot(); await sleep(30_000);
    const stays = Boolean(await there());
    await p.evaluate(() => document.querySelector('#store-reload-banner button').click());
    return { text, stays, closed: !(await there()) };
  };

  /**
   * Every opening since `t`, by database and caller, and those the engine finished after a close in the same process,
   * though asked for before it (the losses in 51540552683). A caller is the first frames below the wrappers.
   */
  const openings = async (t) => {
    // `extra`: on the finished version one page opens `medtracker-cloud` once and nothing else (Webb 111319). The test's own
    // reading runs through Playwright's script and doesn't count.
    const extra = []; const asked = {}; const late = []; const closed = new Map(); const askedAt = new Map();
    for (const line of (await lab.raw(t)).split('\n')) {
      const x = /"dbl other (.*?)", source/.exec(line); if (x) { extra.push(x[1]); continue; }
      const m = /^\s*([\d.]+)\s+(\d+) .*?"dbl open (\{.*\})", source/.exec(line); if (!m) continue;
      let e; try { e = JSON.parse(m[3]); } catch { throw new Error(`an opening's line cannot be read: ${line.slice(0, 300)}`); }
      const at = Number(m[1]); const by = (e.by || '').split(' < ').filter((x) => !/new Promise|cachedDb|withDb/.test(x)).slice(0, 3).join(' < ').replace(/\/static\/vendor\/dexie\.min\.js/g, 'dexie');
      const id = `${m[2]} ${e.n} ${e.by}`;
      if (e.ev === 'close') { if (!closed.has(m[2])) closed.set(m[2], at); continue; }
      if (e.ev === 'asked') { askedAt.set(id, !closed.has(m[2])); const k = `${e.db} | ${by}`; asked[k] = (asked[k] || 0) + 1; if ((e.db !== 'medtracker-cloud' || e.n > 1) && !/UtilityScript/.test(e.by)) extra.push(`${m[1]} ${m[2]} no. ${e.n} ${k}`); }
      if (['success', 'error', 'upgrade'].includes(e.ev) && closed.has(m[2])) late.push({ db: e.db, ev: e.ev, error: e.error, by, afterCloseMs: Math.round((at - closed.get(m[2])) * 1000), askedBeforeClose: askedAt.get(id) ?? null });
    }
    return { asked, late, extra };
  };

  // WebView 161 (a Chromium snapshot, run.sh): from 160.0.8195.60 on the shell leaves an unfinished end to the engine.
  const version = /\((?:[\w.]+), ([\d.]+)\)/.exec(await shell('dumpsys webviewupdate | grep -i "current webview package"'))?.[1] || 'unknown'; r.webview = version;
  if (process.env.QA_WEBVIEW_VERSION && version !== process.env.QA_WEBVIEW_VERSION) throw new Error(`WebView is ${version}`);
  const leavesEnds = Number(version.split('.')[0]) > 160;
  /** A try counts only on LevelDB: a snapshot's own trials would put a new store into SQLite. */
  const engine = async (needed) => {
    const dir = `/data/data/${pkg}/app_webview/Default/IndexedDB`; const there = await shell(`ls ${dir}; true`); const sqlite = await shell(`grep -rl 'SQLite format 3' ${dir} 2>/dev/null; true`);
    if (sqlite || (needed && !/\.indexeddb\.leveldb/.test(there))) throw new Error(`not counted: not LevelDB: ${there} ${sqlite}`);
    return 'leveldb';
  };
  const like = () => { execFileSync('tar', ['xzf', 'android/qa/kept/lost-58.tgz', '-C', ctx.out]); const d = join(ctx.out, 'lost-58'); const f = readdirSync(d).find((x) => /\.log$/.test(x)); const b = readFileSync(join(d, f)); rmSync(d, { recursive: true }); return b.subarray(0, parseLog(b).good); };
  const shaped = (old) => { try { return refusedShape(old); } catch { return refusedShape(old, like()); } };

  let base;
  await ctx.step('store', async () => {
    await empty();
    await lab.seedApp();
    base = (await lab.fullStart(app, { act: async (p, t) => { await lab.saveByHand(app, p, 1); await lab.waitSaved(t, 1); await sleep(1500); } })).ids;
    await lab.keepAll(app, 'whole');
    await lab.damage['last log record cut in half'](app); await lab.keepAll(app, 'hand');
    log('STORE', base.length, await free(), 'KB free');
  });

  // The free room by three clocks: df, what StatFs reads (statvfs, as the app's own user), and the page.
  // stat -f: %a = blocks for apps (StatFs.getAvailableBytes, File.getUsableSpace), %f = all free ones.
  if (part === 'main' && !product) for (const level of [...LEVELS, 20 * 1024, ROOM]) for (let i = 0; i < 2; i++) {
    try {
      await empty(); await lab.place(app, 'whole'); await fill(level);
      const one = await go();
      const [a, f, , size] = (await lab.as(`stat -f -c "%a %f %b %S" ${app.dir}`)).trim().split(/\s+/).map(Number);
      log('ROOM', JSON.stringify({ level, dfKB: await free(), statfsAppKB: (a * size) / 1024, statfsAllKB: (f * size) / 1024, estimate: await estimate(await page()), shown: one.shown }));
    } catch (e) { log('ROOM ERROR', level, e?.stack || e); await empty(); await halt(); }
  }

  // Archie 111255: the app open and left alone, no taps, 15 minutes. Does it write by itself, does it restart by itself?
  // With room first, to see what it writes at all; then with none.
  if (part === 'rest') {
    const flag = `/data/data/${pkg}/files/dblWrites`;
    for (const full of [false, true]) {
      await empty(); await lab.place(app, 'whole'); await lab.as(`touch ${flag}`);
      if (full) await fill(0);
      const t = await lab.now(); const first = await go();
      await ctx.shot(`rest-${full ? 'full' : 'room'}-start`);
      const rooms = [];
      // Android frees room by itself: 16 to 22 MB after a minute (51545643809, 51545647850, whose full half says nothing).
      // So what comes free is taken again every 2 s, by the app's own user. `taken`: KB each time, by the length of the filler.
      const taken = []; let size = full ? await lab.size(REST) : 0;
      for (let m = 0; m < 15; m++) {
        for (const end = Date.now() + 60_000; Date.now() < end; await sleep(2000)) if (full) {
          await lab.as(`dd if=/dev/zero bs=4096 2>/dev/null >> ${REST}; true`);
          const now = await lab.size(REST); if (now !== size) taken.push(`+${Math.round(Number(await lab.now()) - Number(t))} s ${(now - size) / 1024}`); size = now;
        }
        rooms.push((await free()) - (full ? reserve : 0));
      }
      const o = await settle(t, 20_000); o.taken = taken; o.openings = await openings(t); o.answers = await lab.answers(t);
      const events = (await lab.raw(t)).split('\n').flatMap((l) => {
        const m = /^\s*([\d.]+)\s+(\d+) .*?(?:"dbl ((?:write|abort|shown|open).*)", source|(Start proc \d+:com\.example\.medtracker\/u0a\d+ for \S+)|(Process com\.example\.medtracker \(pid \d+\) has died.*))/.exec(l);
        if (!m) return [];
        const what = m[4] || m[5] || m[3].replace(/^open \{"n":\d+,"db":"([^"]+)","ev":"([^"]+)".*$/, 'open $1 $2');
        return [`+${(Number(m[1]) - Number(t)).toFixed(1)} s [${m[2]}] ${what}`];
      });
      await ctx.shot(`rest-${full ? 'full' : 'room'}-end`);
      const row = { rest: full ? 'no room' : 'with room', first: first.shown, rooms, ...o, events };
      lab.record(row); r.sum[row.rest] = { starts: o.started.length, shown: o.shown, loss: o.loss, reopened: o.reopened.length, writes: events.filter((x) => / write complete /.test(x)).length, refused: events.filter((x) => / write abort /.test(x)).length };
      log('REST', JSON.stringify(row));
      await halt();
    }
    await shell(`rm -f ${flag}`); await empty();
    return;
  }

  // Miles 119469: records on the phone, a backup of about 3 MB restored through Settings, room running out during the save.
  // `need`: what the same restore takes at most on a phone with room. Each try leaves a part of that. It counts when the
  // restore failed and at least one piece of it stood whole in the log, seen in the log's bytes read off the phone all through.
  if (part === 'restore') {
    const FIRST = 9_000_000; const wanted = 5; const enough = 7; // Miles 119808: a handful of failed restores; fewer than `wanted` is red
    const own = Array.from({ length: 300 }, (_, i) => 100_001 + i); const done = [1, ...own];
    let json; let total; let before; const dirs = join(ctx.out, 'restore'); mkdirSync(dirs, { recursive: true });
    const filesOf = (dir) => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f))]));
    await ctx.step('own records and the backup file', async () => {
      await empty(); await lab.place(app, 'whole'); let t = await lab.now(); await go(); const p = await page();
      const made = await p.evaluate(async ([first, want]) => {
        const v = JSON.parse(await window.CloudVault.exportAll()); const d = v.data; const at = (i) => new Date(Date.now() - 86400000 - i * 1800000).toISOString();
        d.bp.readings = []; d.weight.logs = []; d.food.logs = []; d.diary.notes = []; let i = 0;
        const note = () => `dbl-${first + i}- ${Array.from(crypto.getRandomValues(new Uint8Array(40)), (x) => String.fromCharCode(97 + (x % 26))).join('')}`;
        for (let size = JSON.stringify(v).length; size < want; i++) {
          const k = i % 10; const [list, row] = k < 4 ? [d.bp.readings, { measured_at: at(i), systolic: 110 + (i % 40), diastolic: 70 + (i % 20), pulse: 60 + (i % 30), site: 'left_arm', position: 'sitting', ignore_calc: false, notes: note(), tag: '' }]
            : k < 5 ? [d.weight.logs, { measured_at: at(i), weight: 80 + (i % 50) / 10, notes: note() }]
            : k < 9 ? [d.food.logs, { eaten_at: at(i), name: note(), weight: 150, calories: 78, carbs: 21, protein: 1, fat: 2, is_meal: false }]
            : [d.diary.notes, { content: note(), tag: 'SLEEP', created_at: at(i) }];
          list.push(row); size += JSON.stringify(row).length + 1;
        }
        const text = JSON.stringify(v); const gz = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(); return { text, total: i, gz: gz.byteLength };
      }, [FIRST, 3 * 1048576]);
      json = made.text; total = made.total; r.file = { bytes: Buffer.byteLength(json), gzBytes: made.gz, records: total };
      await p.evaluate(async (list) => { for (const n of list) { const x = await window.apiCall('/api/bp', 'POST', { measured_at: new Date(Date.now() - 86400000 - (n % 1000000) * 1000).toISOString(), systolic: 120, diastolic: 80, pulse: 60, site: 'right_arm', position: 'seated', notes: `dbl-${n}-` }); if (!x) throw new Error(`refused ${n}`); } }, own);
      await sleep(5000); const x = await fromFiles(join(dirs, 'before'), done); if (x.gate !== 'passed') throw new Error(`the own records are not all in the files: ${x.gate}`);
      before = folder(living(x.files)); await lab.keepAll(app, 'own'); log('RESTORE FILE', JSON.stringify(r.file), 'own', done.length, 'starting', base.length);
    });

    /** Every log's new bytes, the folder's size and the free room, read off the phone all the time. Copied away, not linked: a deleted log must free its room. */
    const follow = () => {
      const D = app.dir; const q = spawn('adb', ['exec-out', `while :; do for f in ${D}/*.log; do s=$(stat -c %s $f 2>/dev/null) || continue; n=\${f##*/}; n=\${n%.log}; eval "h=\\\${h_$n:-0}"; [ $s -eq $h ] && continue; [ $s -lt $h ] && { echo "@@ $EPOCHREALTIME $n $s cut"; eval "h_$n=$s"; continue; }; echo "@@ $EPOCHREALTIME $n $h $((s-h)) $(tail -c +$((h+1)) $f | head -c $((s-h)) | base64 -w 0)"; eval "h_$n=$s"; done; t=0; for s in $(stat -c %s ${D}/* 2>/dev/null); do t=$((t+s)); done; echo "## $EPOCHREALTIME $t $(stat -f -c %a ${D} 2>/dev/null)"; done`]);
      const parts = []; q.stdout.on('data', (d) => parts.push(d)); q.on('error', () => {}); q.unref(); q.stdout.unref(); q.stderr.unref();
      const parse = () => {
        const logs = {}; const older = []; const sizes = []; const holes = [];
        for (const l of Buffer.concat(parts).toString('latin1').split('\n').slice(0, -1)) {
          const m = l.trim().split(' '); if (m[0] === '##') { sizes.push({ at: Number(m[1]), size: Number(m[2]), free: Number(m[3]) }); continue; } if (m[0] !== '@@') continue;
          const b = logs[m[2]] || Buffer.alloc(0); if (m[4] === 'cut') { older.push({ name: m[2], at: Number(m[1]), b }); logs[m[2]] = b.subarray(0, Number(m[3])); continue; }
          const add = Buffer.from(m[5] || '', 'base64'); if (add.length !== Number(m[4]) || b.length !== Number(m[3])) holes.push(l.slice(0, 80)); logs[m[2]] = Buffer.concat([b, add]);
        }
        return { logs, older, sizes, holes };
      };
      return { parse, end: () => { q.kill(); return parse(); } };
    };
    /** The person's way: Settings, Backup, the file, Restore, REPLACE typed. The file is put into the app's own file field, without Android's picker. */
    const put = (p, sel) => p.evaluate(([s, text]) => { const input = document.querySelector(s); const dt = new DataTransfer(); dt.items.add(new File([text], 'backup.json', { type: 'application/json' })); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); }, [sel, json]);
    const ready = async (p) => {
      await backup(p); await put(p, '#importexport-import-file'); await p.click('#importexport-import-btn'); await p.locator('.mt-confirm-modal__input').waitFor({ state: 'visible', timeout: 60_000 }); await p.locator('.mt-confirm-modal__input').fill('REPLACE');
      await p.evaluate(() => { const seen = new Set(); const look = () => { for (const x of document.querySelectorAll('.wg-toast, .mt-confirm-modal, #store-reload-banner')) { const s = x.textContent.replace(/\s+/g, ' ').trim().slice(0, 300); if (s && !seen.has(s)) { seen.add(s); console.log(`dbl note ${s}.`); } } }; look(); new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true }); });
    };
    const finished = async (t, ms = 240_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { const m = /Import failed|"dbl restart asked|"ev":"close"|dbl shown \w+/.exec(await lab.raw(t)); if (m) return m[0]; } return 'nothing'; };
    const confirm = async (p) => { const t = await lab.now(); await p.evaluate(() => { setTimeout(() => { console.log('dbl restore begins'); document.querySelector('.mt-confirm-modal__confirm').click(); }, 300); }); return t; };
    const seen = async (t) => [...(await lab.raw(t)).matchAll(/^\s*([\d.]+)\s+(\d+) .*"dbl ((?:note |restart asked|shown |restore begins).*?)", source/gm)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
    const text = async () => ((await lab.alive()) ? (await page()).evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 400)).catch((e) => `not read: ${String(e?.message).split('\n')[0]}`) : 'the app is not running');
    const counted = (x) => x.ns && { shown: x.shown, records: x.records, startingMissing: x.missing, ownMissing: done.filter((k) => !x.ns.includes(k)), imported: x.ns.filter((k) => k >= FIRST).length };

    // Miles 119808: the old records one by one, by id and content, as the page's own store gives them.
    const rowsOf = (p) => p.evaluate(async () => {
      const db = await new Promise((res, rej) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      const rows = await new Promise((res, rej) => { const q = db.transaction('records').objectStore('records').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); db.close();
      return Object.fromEntries(rows.map((x) => [x.recordId, { type: x.recordType, text: JSON.stringify(x) }]));
    });
    let byItself = new Set(); // records the app writes anew at a start without any restore, seen in the control
    const oldRows = (was, now) => {
      const ids = Object.keys(was); const gone = ids.filter((id) => !now[id]); const other = ids.filter((id) => now[id] && now[id].text !== was[id].text);
      const changed = other.filter((id) => !byItself.has(id)); const say = (id) => `${was[id].type} ${id}`;
      return { old: ids.length, same: ids.length - gone.length - other.length, gone: gone.map(say), changed: changed.map(say), byItself: other.filter((id) => byItself.has(id)).map(say), added: Object.keys(now).filter((id) => !was[id]).length, ok: ids.length > 0 && !gone.length && !changed.length };
    };
    /** After a start: what the app shows, and the old records in its page. */
    const look2 = async (o, was, file) => {
      if (o.shown !== 'today') return { shown: o.shown, loss: o.loss, ok: false };
      try { const now = await rowsOf(await page()); writeFileSync(file, JSON.stringify(now)); return { shown: o.shown, loss: o.loss, ...oldRows(was, now) }; } catch (e) { if (/no page/.test(e?.message)) throw e; return { shown: o.shown, loss: o.loss, ok: false, unread: String(e?.message).split('\n')[0] }; }
    };
    /** A copy that was set aside, cut where its half entry begins and opened by this engine, two starts (as the copy of 51664766019). */
    const openCopy = async (dir, was, dest) => {
      const src = join(dest, 'placed'); rmSync(src, { recursive: true, force: true }); mkdirSync(src, { recursive: true }); const cuts = [];
      for (const [f, b] of Object.entries(filesOf(dir))) { if (!/\.(log|ldb|sst)$|^MANIFEST-|^CURRENT$/.test(f)) continue; const q = /\.log$/.test(f) ? parseLog(b) : null; const cut = q && (q.bad || q.tail === 'unfinished'); if (cut) cuts.push(`${f} at ${q.good} of ${b.length}`); writeFileSync(join(src, f), cut ? b.subarray(0, q.good) : b); }
      await shell(`rm -rf ${ASIDE}/aside-* ${ASIDE}/wg-aside-*; true`); await empty(); await lab.place(app, 'own'); await lab.load(app, src);
      const starts = []; for (let j = 0; j < 2; j++) { starts.push(await look2(await go(), was, join(dest, `page-${j + 1}.json`))); await ctx.shot(`${dest.split('/').slice(-2).join('-')}-start${j + 1}`).catch(() => {}); await halt(); }
      return { cuts, starts, again: (await shell(`ls ${ASIDE} | grep aside; true`)).trim(), ok: starts.every((x) => x.ok) };
    };

    const one = async (name, level) => {
      const row = { restore: name, level }; const dest = join(dirs, name); mkdirSync(dest, { recursive: true });
      await shell(`rm -rf ${ASIDE}/aside-* ${ASIDE}/wg-aside-*; true`); await empty(); await lab.place(app, 'own'); await lab.clearLines(); const t0 = await lab.now(); troubles = []; oldWay = [];
      const f0 = await go(); if (f0.shown !== 'today') throw new Error(`not counted: the first start shows ${f0.shown}`);
      const p = await page(); await sleep(4000); const was = await rowsOf(p); writeFileSync(join(dest, 'page-before.json'), JSON.stringify(was)); if (Object.keys(was).length < done.length + base.length) throw new Error(`not counted: only ${Object.keys(was).length} records before`);
      await ready(p); if (level !== null) row.freeKB = await fill(level); await ctx.shot(`${name}-1-before`);
      const f = follow(); await sleep(4000); const had = f.parse(); const from = Object.fromEntries(Object.entries(had.logs).map(([k, b]) => [k, b.length])); if (!had.sizes.length || !Object.keys(from).length) throw new Error('not counted: the log is not read');
      const t = await confirm(p); row.signal = await finished(t); await sleep(700); await ctx.shot(`${name}-2-at-once`).catch(() => {});
      row.first = await settle(t); row.seen = await seen(t); row.text = await text(); await ctx.shot(`${name}-3-settled`).catch(() => {});
      const w = f.end(); for (const [k, b] of [...Object.entries(w.logs), ...w.older.map((x) => [`${x.name}-until-${x.at}`, x.b])]) writeFileSync(join(dest, `seen-${k}.log`), b);
      const all = [...Object.entries(w.logs).map(([k, b]) => ({ k, b })), ...w.older.map((x) => ({ k: x.name, b: x.b }))].map(({ k, b }) => { const c = parseLog(b); return { log: k, from: from[k] || 0, size: b.length, end: c.bad ? `bad at ${c.good}` : c.tail === 'unfinished' ? `unfinished at ${c.good}` : c.tail, entries: forms(b, from[k] || 0) }; });
      row.logs = all.map((x) => ({ ...x, form: x.entries.map((e) => e.form).join('').replace(/(.)\1{3,}/g, (m, c) => `${c}{${m.length}}`), entries: x.entries.filter((e) => /[IKUXM]/.test(e.form)).slice(-40) })); row.holes = w.holes;
      // Every small save has undo notes too: the restore is the save (scope) with an entry over 100 KB or with records of the file.
      const scopes = new Set(all.flatMap((x) => x.entries.filter((e) => e.scope && /[IK]/.test(e.form) && (e.bytes > 100_000 || e.imported)).map((e) => e.scope))); const pieces = new Map(all.flatMap((x) => x.entries.filter((e) => /[IK]/.test(e.form) && scopes.has(e.scope)).map((e) => [`${x.log} ${e.from}`, e]))); row.scopes = [...scopes]; row.pieces = pieces.size; row.pieceBytes = [...pieces.values()].map((e) => e.bytes); row.completed = [...pieces.values()].some((e) => e.form === 'K');
      row.growKB = Math.round((Math.max(...w.sizes.map((x) => x.size)) - had.sizes.at(-1).size) / 1024); row.leastFreeKB = Math.min(...w.sizes.map((x) => x.free).filter((x) => x >= 0)) * 4; row.usedKB = had.sizes.at(-1).free * 4 - row.leastFreeKB; row.looks = w.sizes.length;
      if (level !== null) { // still full: the person opens the app once more, then there is room and nobody touches anything
        await halt(); const t2 = await lab.now(); await go(); row.again = await settle(t2); row.againText = await text(); await ctx.shot(`${name}-4-opened-again-full`).catch(() => {});
        const t3 = await lab.now(); await empty(); row.withRoom = await settle(t3); row.withRoomText = await text(); await ctx.shot(`${name}-5-room-left-alone`).catch(() => {});
      }
      await halt(); const t4 = await lab.now(); const last = await go(); row.page = await look2(last, was, join(dest, 'page-after.json')); log('OLD RECORDS', name, JSON.stringify(row.page)); const x = await read(last, base); row.last = { shown: x.shown, loss: x.loss, ...counted(x), unread: x.unread }; row.lastText = await text(); await ctx.shot(`${name}-6-opened-with-room`).catch(() => {});
      row.cuts = (await lab.processCuts(t0)).flatMap((c) => c.lines); row.words = words(row.cuts);
      const files = await fromFiles(join(dest, 'files'), done); row.engine = await engine(false); let after = null; try { after = folder(living(files.files)); } catch (e) { row.filesUnread = e.message; }
      const brief = (c) => ({ savesBefore: c.savesBefore, same: c.same, gone: c.gone.length, changed: c.changed.length, added: c.added.length, othersGone: c.othersGone, othersChanged: c.othersChanged, othersAdded: c.othersAdded, unread: c.unread });
      row.files = { ...short(files), absent: files.absent.length, seedAbsent: files.seedAbsent.length, uncommitted: files.uncommitted?.length, imported: [...files.found.keys()].filter((k) => k >= FIRST).length, undone: after?.undone, ...(after && { compared: brief(compare(before, after, done)) }) };
      row.aside = await aside(join(dest, 'aside'), done, base); row.asideFolders = row.aside.folders.map(({ name: d }) => { const y = folder(filesOf(join(dest, 'aside', d)), done); return { name: d, saves: y.found.size, imported: [...y.found.keys()].filter((k) => k >= FIRST).length, undone: y.undone, compared: brief(compare(before, y, done)) }; });
      row.repairs = await repairs(join(dest, 'ends'), row.cuts);
      row.lossScreen = [row.first, row.again, row.withRoom].some((o) => o && (o.loss || o.shown.some((s) => / lost$/.test(s)))) || x.loss || x.shown === 'lost';
      row.through = row.files.imported === total && row.files.absent === done.length; // everything replaced, as asked
      row.kept = row.files.gate === 'passed' && x.shown === 'today' && row.last.ownMissing?.length === 0 && x.missing === 0; // every old record, by the app and by the files
      row.inFolder = row.aside.folders.length > 0 && row.aside.gate === 'set aside';
      row.kind = row.through ? 'went through' : row.pieces ? 'refused during the save' : 'refused before the first piece';
      // How the restore ended, for the person; and the old records where they aren't in the page.
      row.why = [...(await lab.raw(t0)).matchAll(/"((?:Import failed|dbl abort|dbl restart asked)[^\n]*?)", source/g)].map((q) => q[1].slice(0, 240)); row.message = row.seen.filter((q) => / note /.test(q) && !/REPLACE/.test(q));
      row.ended = row.through ? 'complete' : row.lossScreen ? 'loss screen' : row.why.some((q) => /^Import failed/.test(q)) || row.message.length ? 'refused with a message' : 'refused, no message seen';
      row.roomLeftKB = row.leastFreeKB - reserve; row.space = [...new Set([...(await lab.raw(t)).matchAll(/No space left|ENOSPC|QuotaExceeded\w*|IO error: \S+/g)].map((q) => q[0].slice(0, 120)))].slice(0, 8);
      if (!row.through && !row.pieces && !row.why.length) row.idle = true; // nothing shows that the restore ever began to write or was refused
      row.copies = []; if (!row.through && !row.page.ok) for (const { name: d } of row.aside.folders) { await halt(); const at = join(dest, `opened-${d}`); mkdirSync(at, { recursive: true }); row.copies.push({ name: d, ...await openCopy(join(dest, 'aside', d), was, at) }); }
      row.allThere = row.page.ok ? 'in the app' : row.copies.some((c) => c.ok) ? 'in the copy' : null;
      await halt(); return row;
    };

    await ctx.step('control: starts without a restore, and a record taken out', async () => {
      await lab.place(app, 'own'); let was; const starts = []; const seenOther = [];
      for (let j = 0; j < 4; j++) { const o = await go(); if (o.shown !== 'today') throw new Error(`the control shows ${o.shown}`); const p = await page(); await sleep(4000); const now = await rowsOf(p); if (j) { const c = oldRows(was, now); starts.push(c); seenOther.push(...Object.keys(was).filter((id) => now[id] && now[id].text !== was[id].text)); } else was = now; await halt(); }
      if (starts.some((c) => c.gone.length)) throw new Error('a record is gone without a restore'); byItself = new Set(seenOther);
      if ([...byItself].some((id) => /dbl-\d+-/.test(was[id].text))) throw new Error('an own save changes by itself');
      const id = Object.keys(was).find((k) => /dbl-100007-/.test(was[k].text)); const id2 = Object.keys(was).find((k) => /dbl-100008-/.test(was[k].text)); const less = { ...was, [id2]: { ...was[id2], text: `${was[id2].text} ` } }; delete less[id]; const red = oldRows(was, less);
      if (red.ok || red.gone.length !== 1 || red.changed.length !== 1 || !oldRows(was, was).ok) throw new Error('the comparison does not notice'); r.control = { records: Object.keys(was).length, byItself: [...byItself].map((k) => `${was[k].type} ${k}`), red: { gone: red.gone, changed: red.changed } }; log('RESTORE CONTROL', JSON.stringify(r.control));
    });
    r.tries = []; let n = 0; const s = (r.sum = { failed: 0, wanted, during: 0, beforeFirstPiece: 0, inApp: 0, inCopy: 0, through: 0, broken: 0, ended: {} }); let top = Infinity;
    // KB left for the app. The folder grows by up to 6.5 MB in a restore with room (51677095927): early, partway, late. What went through once isn't tried larger again.
    for (const level of [400, 3000, 1500, 4500, 800, 2200, 5500, 3700, 1100, 2600, 1800, 600]) {
      if (s.failed >= enough || Date.now() - t0 > MAX_MS) break; if (level >= top) continue;
      const name = `try-${n++}-${level}`;
      try {
        const row = await one(name, level); lab.record(row); log('RESTORE TRY', JSON.stringify(row));
        const line = { name, level, ended: row.ended, freeKB: row.freeKB, roomLeftKB: row.roomLeftKB, space: row.space, kind: row.kind, why: row.why, message: row.message, pieces: row.pieces, lossScreen: row.lossScreen, folders: row.aside.folders.length, allThere: row.allThere, page: row.page, copies: row.copies, files: row.files.compared, words: row.words }; r.tries.push(line); log('RESTORE LINE', JSON.stringify(line));
        if (row.idle && row.allThere) throw new Error('not counted: nothing shows that the restore began');
        if (row.through) { s.through++; top = level; continue; }
        if (!row.allThere) { await halt(); await empty(); throw Object.assign(new Error(`FOR MILES, STOP: old records not all found after a failed restore: ${JSON.stringify({ page: row.page, copies: row.copies, files: row.files })}`), { stopAll: true }); }
        s.failed++; s[row.pieces ? 'during' : 'beforeFirstPiece']++; s[row.page.ok ? 'inApp' : 'inCopy']++; s.ended[row.ended] = (s.ended[row.ended] || 0) + 1;
      } catch (e) {
        if (e.stopAll) { log('RESTORE TOTAL', JSON.stringify(r)); throw e; }
        s.broken++; r.tries.push({ name, level, broken: String(e?.message).split('\n')[0] }); log('TRY ERROR', name, e?.stack || e); await ctx.shot(`${name}-broken`).catch(() => {});
        // The folder and the app's files as they are: a broken try may hide a loss.
        const left = await fromFiles(join(dirs, name, 'broken-files'), done).then((x) => x.gate, (x) => `not read: ${x.message}`); const f = await aside(join(dirs, name, 'broken-aside'), done, base).then((x) => (x.folders.length ? x.gate : 'no folder'), (x) => `not read: ${x.message}`); log('BROKEN LEFT', name, left, '|', f); await empty(); await halt();
        if (s.broken > 2) break; // the script, not the app: no point in going on
      }
    }
    log('RESTORE TOTAL', JSON.stringify(r)); await empty();
    if (s.failed < wanted) throw new Error(`NOT COMPLETE: ${s.failed} of ${wanted}`);
    return;
  }

  // The folder set aside in 51664766019, on copies: cut by hand where the half entry begins, does the engine open it with every
  // confirmed save and starting record? `control`: cut one save earlier, so exactly that save must be reported missing.
  if (part === 'open') {
    const CUT = 1912610; const src = join(ctx.out, 'aside-13'); execFileSync('tar', ['xzf', 'android/qa/kept/aside-13.tgz', '-C', ctx.out]);
    const whole = Object.fromEntries(readdirSync(src).filter((x) => /\.(log|ldb)$/.test(x)).map((x) => [x, readFileSync(join(src, x))])); const log0 = '000012.log';
    const all = folder(whole); const want = [...all.found.keys()]; if (want.length !== 1818) throw new Error(`the kept folder has ${want.length} saves`); // 1,817 confirmed in the try and one by hand
    const starting = [...all.ids].filter((x) => !/^(bp_|importGen$|logKeep$)/.test(x)); if (starting.length !== 116) throw new Error(`the kept folder has ${starting.length} starting records`);
    const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
    for (const [name, at, lost] of [['cut 1', CUT, 0], ['cut 2', CUT, 0], ['control', 1911557, 1]]) {
      const row = { open: name, at }; const cut = whole[log0].subarray(0, at); const p = parseLog(cut); if (p.good !== at || p.bad || p.tail === 'unfinished') throw new Error(`${name}: not a clean end`);
      const absent = want.filter((x) => !folder({ ...whole, [log0]: cut }).found.has(x)); if (absent.length !== lost) throw new Error(`${name}: the files lack ${absent.length}`);
      await shell(`rm -rf ${ASIDE}/aside-* ${ASIDE}/wg-aside-*; true`); await empty(); await lab.place(app, 'whole');
      writeFileSync(join(src, log0), cut); await lab.load(app, src);
      if (!lab.bytes(await lab.path(app, /\.log$/)).equals(cut)) throw new Error('not placed');
      row.starts = [];
      for (let j = 0; j < 2; j++) {
        const t = await lab.now(); const one = await go(); const x = await read(one, starting); const pid = await lab.alive(); await ctx.shot(`open-${name.replace(' ', '-')}-start${j + 1}`); await halt();
        row.starts.push({ pid, shown: x.shown, loss: x.loss, openErrors: x.openErrors, engine: x.engine, damageFound: x.damageFound, unread: x.unread, records: x.records, missing: x.missing, saves: x.ns?.length, absent: want.filter((k) => !x.ns?.includes(k)), extra: x.ns?.filter((k) => !want.includes(k)), lines: (await lab.processCuts(t)).flatMap((c) => c.lines) });
      }
      const f = await fromFiles(join(ctx.out, 'opened', name.replace(' ', '-')), want); row.filesAfter = { count: f.count, absent: f.absent };
      row.aside = (await shell(`ls ${ASIDE} | grep aside; true`)).trim();
      row.ok = !row.aside && row.starts.every((x) => x.shown === 'today' && !x.loss && x.missing === 0 && x.records === starting.length && same(x.absent, absent) && !x.extra.length);
      lab.record(row); log('OPEN', name, row.ok, JSON.stringify(row)); if (!row.ok) r.errors++;
    }
    rmSync(src, { recursive: true }); if (r.errors) throw new Error('a copy did not open completely, or the control was not noticed');
    return;
  }

  // The three databases lost in 51568914238, as the old process left them: repaired, and the phone stays full. Two starts
  // without room, then room and the count: every confirmed save, the starting records, and not the refused save.
  if (part === 'kept') {
    const KEPT_DB = { 26: { saves: 5626, refused: 2055726 }, 28: { saves: 512, refused: 2200612 }, 58: { saves: 7681, refused: 4457781 }, '58x': { saves: 7611, refused: 4457711 } }; // one save by hand is in each
    const flags = async (low) => { const was = (await shell('cat /data/local/tmp/webview-command-line')).trim().replace(' --enable-low-end-device-mode', ''); await shell(`echo '${was}${low ? ' --enable-low-end-device-mode' : ''}' > /data/local/tmp/webview-command-line`); };
    for (let i = 0; i < 3; i++) for (const [name, level] of [['0 KB', 0], ['3584 KB', 3584], ...(i ? [] : [['room', null], ['low RAM 0 KB', 0]])]) for (const [k, want] of Object.entries(KEPT_DB)) {
      const key = `lost-${k} | ${name}`; const slot = `${k}-${name.replace(/ /g, '')}-${i}`; const s = (r.sum[key] ||= { tries: 0, allThere: 0, openedOnlyWithRoom: 0, setAside: 0, wrong: 0, words: {} }); const row = { kept: k, name, i, starts: [] };
      try {
        await shell(`rm -rf ${ASIDE}/aside-* ${ASIDE}/wg-aside-*; true`); await empty(); await lab.place(app, 'whole'); await flags(/^low/.test(name));
        execFileSync('tar', ['xzf', `android/qa/kept/lost-${k}.tgz`, '-C', ctx.out]); const src = join(ctx.out, `lost-${k}`);
        const own = folder(Object.fromEntries(readdirSync(src).filter((x) => /\.(log|ldb)$/.test(x)).map((x) => [x, readFileSync(join(src, x))])));
        const confirmed = [...own.found.keys()].filter((x) => x !== want.refused); if (confirmed.length !== want.saves) throw new Error(`the kept folder has ${confirmed.length} saves`);
        const starting = [...own.ids].filter((x) => !/^(bp_|importGen$|logKeep$)/.test(x)); if (starting.length !== 116) throw new Error(`the kept folder has ${starting.length} starting records`); // their ids hold the time they were made
        await lab.load(app, src); rmSync(src, { recursive: true }); await shell('rm -rf /data/local/tmp/dbl-load');
        row.before = await look(); if (row.before.log !== 'damaged') throw new Error(`not placed: ${JSON.stringify(row.before)}`);
        if (level !== null) row.free = await fill(level);
        const log0 = await lab.path(app, /\.log$/); const good = parseLog(lab.bytes(log0)).good;
        const t0 = await lab.now();
        for (let j = 0; j < 2; j++) {
          const tj = await lab.now(); const o = await go(); const after = await settle(tj, 60_000);
          row.starts.push({ shown: o.shown, loss: o.loss, openErrors: o.openErrors, screens: after.shown, processes: after.started.length }); await ctx.shot(`kept-${slot}-start${j + 1}`); await halt(); row.starts.at(-1).log = await look();
          // At 0 KB the line itself can be refused: then the file tells whether it was cut (112683).
          const b = await lab.as(`test -f ${log0} && echo there; true`).then((x) => (/there/.test(x) ? lab.bytes(log0) : null)); row.starts.at(-1).file = !b ? 'gone' : b.length === good ? 'cut, nothing written on' : parseLog(b).bad ? `not cut: ${b.length}` : `cut, ${b.length - good} bytes written on`;
        }
        await empty(); const end = await read(await go(), starting); await halt();
        row.cutsByProcess = await lab.processCuts(t0); row.lines = row.cutsByProcess.flatMap((x) => x.lines); row.words = words(row.lines); for (const w of row.words) s.words[w] = (s.words[w] || 0) + 1;
        row.repair = await repairs(join(ctx.out, 'repaired', slot), row.lines); row.aside = await aside(join(ctx.out, 'aside', slot), confirmed, starting);
        row.end = { shown: end.shown, records: end.records ?? null, missing: end.missing ?? null, saves: end.ns?.length ?? null, refusedThere: end.ns?.includes(want.refused) ?? null };
        const there = !row.aside.folders.length && end.missing === 0 && end.records === starting.length && end.ns?.length === want.saves && confirmed.every((x) => end.ns.includes(x)) && row.starts[0].file !== undefined && !/^not cut/.test(row.starts[0].file) && (row.repair.agree || !row.repair.said.length);
        if (there && !row.repair.said.length) s.withoutLine = (s.withoutLine || 0) + 1;
        const moved = !there && row.aside.gate === 'set aside'; const opened = row.starts.every((x) => x.shown === 'today');
        row.result = there ? (opened ? 'all there' : 'all there, opened only with room') : moved ? 'SET ASIDE, for Miles' : 'WRONG';
        s.tries++; if (there) s.allThere++; else if (moved) s.setAside++; else s.wrong++; if (there && !opened) s.openedOnlyWithRoom++;
        lab.record(row); log('KEPT', key, i, row.result, JSON.stringify(row));
      } catch (e) { r.errors++; log('TRY ERROR', key, i, e?.stack || e, JSON.stringify(row)); await empty(); await halt(); }
    }
    await flags(false); await empty(); log('KEPT TOTAL', JSON.stringify(r));
    if (r.errors || Object.values(r.sum).some((s) => s.wrong)) throw new Error('a try went wrong or did not run');
    return;
  }

  // The whole chain on a phone that stays full: a refused save, a restart, saving again at once, until the app stops at
  // "can't be opened". Then room, Try again: every record there, the message once. 3 tries, no room.
  if (part === 'loop') {
    for (let i = 0; i < 3; i++) {
      const row = { loop: i, rounds: [] };
      try {
        await empty(); await lab.place(app, 'whole'); await fill(0);
        const tTry = await lab.now(); const saved = [];
        row.first = (await go()).shown;
        for (let k = 0; k < 6; k++) {
          const t = await lab.now(); const pid = await lab.alive();
          await lab.stream(app, await page(), (i * 10 + k + 1) * 100_000 + 1);
          let next = pid;
          for (const end = Date.now() + 90_000; Date.now() < end && (next === pid || !next); await sleep(500)) {
            await lab.as(`dd if=/dev/zero bs=4096 2>/dev/null >> ${REST}; true`); // Android frees room by itself: taken again
            next = await lab.alive();
          }
          saved.push(...(await lab.logs(t)).saved);
          const round = { pid, next: next || 'none', restarted: Boolean(next && next !== pid) }; row.rounds.push(round);
          if (!round.restarted) { round.shown = 'no new process in 90 s'; break; }
          for (const end = Date.now() + 45_000; Date.now() < end && !round.shown; await sleep(300)) round.shown = [...(await lab.raw(t)).matchAll(/^\s*[\d.]+\s+(\d+) .*dbl shown (\w+)/gm)].filter((m) => m[1] === next).at(-1)?.[2];
          if (round.shown !== 'today') break;
          await sleep(1500);
        }
        const o = await settle(tTry); row.ends = o.ends; row.started = o.started; row.settled = o.settled; row.reopened = o.reopened; row.loss = o.loss;
        await ctx.shot(`loop-stopped-${i}`);
        if (row.rounds.at(-1).shown === 'unreadable') row.heldText = await (await page()).evaluate(() => document.querySelector('.wg-held')?.innerText.replace(/\s+/g, ' ').slice(0, 400) || null);
        row.stopped = await openings(tTry); // what the stopped page opened shows in its process
        row.cuts = await lab.processCuts(tTry);
        await empty();
        const t = await lab.now();
        if (row.heldText) await (await page()).evaluate(() => { const b = [...document.querySelectorAll('.wg-held button')].find((x) => /Try again/.test(x.textContent)); if (!b) throw new Error('no Try again'); setTimeout(() => b.click(), 300); }); // later: the tap ends this page
        const after = row.heldText ? await settle(t) : o; row.afterTry = after.shown;
        await ctx.shot(`loop-after-${i}`);
        if (/ today$/.test(after.shown.at(-1) || '')) {
          row.note = await message(() => ctx.shot(`loop-message-${i}`));
          const end = await read({ shown: 'today' }, base); if (!end.ns) throw new Error(`not read: ${JSON.stringify(end)}`);
          row.records = end.records; row.missing = end.missing; row.saved = saved.length; row.savesMissing = saved.filter((x) => !end.ns.includes(x)).length;
          await halt(); await go();
          row.noteAgain = await (await page()).evaluate(() => document.querySelector('#store-reload-banner .wg-banner__text')?.textContent || null);
        }
        await halt();
        const lost = row.loss || row.missing > 0 || row.savesMissing > 0;
        const k = `${row.rounds.length} rounds, last ${row.rounds.at(-1).shown}; after Try again ${row.afterTry.at(-1)?.split(' ')[2] || '-'}; ${lost ? 'LOST' : row.records ? 'all there' : 'not read'}`;
        r.sum[k] = (r.sum[k] || 0) + 1;
        lab.record(row); log('LOOP', JSON.stringify(row));
      } catch (e) { r.errors++; log('TRY ERROR', 'loop', i, e?.stack || e, JSON.stringify(row)); await empty(); await halt(); }
    }
    log('LOOP TOTAL', JSON.stringify(r));
    if (r.errors) throw new Error(`NOT COMPLETE: ${r.errors} failed tries`);
    return;
  }

  let n = 100;
  const has = product && (await lab.hasCut());
  const gated = ['done', 'aside', 'short', 'repair', 'nopage'].includes(part);
  const on113 = (await shell('getprop ro.build.version.sdk')).trim() === '34';
  const wanted = (level) => (part !== 'short' ? tries : !on113 ? 3 : level === 200 ? 6 : 2);
  const { tries: all, spare = 0, levels: planned = LEVELS, fullStarts = 2 } = PLAN[part];
  // A branch named …-n4 runs four tries: only what an earlier run is still missing.
  const tries = Number(/-n(\d+)(?:-|$)/.exec(process.env.GITHUB_REF_NAME || '')?.[1] ?? all);
  // A branch named …-kb3584 runs that level alone, so that levels and copies of a row run side by side.
  const only = part !== 'nopage' && /-kb(\d+)(?:-|$)/.exec(process.env.GITHUB_REF_NAME || '')?.[1];
  const levels = only ? [Number(only)] : part === 'hold' && (await shell('getprop ro.build.version.sdk')).trim() === '35' ? [200] : planned;
  const cases = PLAN[part].cases.filter((x) => !product || x.includes(has ? '| cut' : '| today'));
  for (let i = 0; i < tries + spare; i++) for (const level of levels) for (const name of cases) {
    const had = r.sum[`${level} KB | ${name}`]; if (part === 'nopage' ? had?.compared && had.blocked : had?.tries >= wanted(level)) continue;
    if (!lab.mine(i) || r.caught !== undefined) continue; // `catch` ends by itself after its first loss
    if (Date.now() - t0 > MAX_MS) { r.outOfTime++; continue; }
    const c = CASES[name];
    const key = `${level} KB | ${name}`;
    const s = (r.sum[key] ||= { tries: 0, lost: 0, notOpened: 0, halfAfterSaves: 0, damagedAfterSaves: 0, refused: 0, doneMissing: 0, cut: 0, cutWrong: 0, errors: 0 });
    const row = { level, name, i, cuts: [], starts: [] };
    const done = []; let tTry; ctx.noAttach = false; row.noPage = troubles = []; row.oldWay = oldWay = []; const block = part === 'nopage' && s.compared && !s.blocked && level;
    try {
      if (part === 'catch') await shell(`mkdir -p ${KEPT}; rm -f ${KEPT}/*`);
      await shell(`rm -rf ${ASIDE}/aside-* ${ASIDE}/wg-aside-*; true`);
      await empty(); await lab.place(app, c.half ? 'hand' : 'whole');
      tTry = await lab.now(); await shell(`log -t dbl-try begin-${level}-${i}`);
      row.freeBefore = await fill(level); row.dfReserveKB = reserve; // df's own numbers below are higher by this
      const open = async (hold = c.hold) => {
        if (c.cut && !product) row.cuts.push(await lab.cut(app));
        if (product) await lab.clearLines();
        // The file itself, read with the app stopped: the line can be missing on a full disk (31 starts in 51531798456).
        const b = (await lab.inspect(app)).log;
        const file = b && { size: b.size, good: b.good, end: b.bad ? 'bad' : b.tail };
        // Followed through the start: the cut is the moment the file is exactly as long as its last whole entry (51539429365,
        // try 18: before and after alike, because as many bytes of the next entry fitted in again).
        const watched = file?.end === 'unfinished' && lab.watchSize(await lab.path(app, /\.log$/));
        const o = await go(hold);
        o.fileBefore = file;
        if (watched) {
          const sizes = watched(); const k = sizes.findIndex((x) => x.size !== file.size);
          o.cutSeen = sizes.some((x) => x.size === file.good); o.firstChange = k < 0 ? null : sizes[k].size - file.good;
          o.looks = sizes.length; o.lookEveryMs = Math.round((sizes.at(-1)?.at - sizes[0]?.at) * 1000 / sizes.length);
        }
        // On a full disk the lines themselves may not be kept.
        if (product) { const l = (await lab.cutLines()).at(-1); o.line = l?.line; o.manifestLine = l?.manifest?.line; }
        return o;
      };
      const saveOne = async () => {
        const id = ++n; const t = await lab.now();
        await lab.saveByHand(app, await page(), id);
        const ok = await lab.waitSaved(t, id, 8000).then(() => true, () => false);
        if (ok) done.push(id);
        await sleep(1500);
        return ok ? 'done' : 'refused';
      };
      const told = (m) => { const k = m === 'none' ? 'refusedWithoutMessage' : m.startsWith('not read') ? 'refusedMessageNotRead' : 'refusedWithMessage'; s[k] = (s[k] || 0) + 1; };
      // What the person sees on the full disk, once per level and case (med-4kmt.16, med-4kmt.14.12).
      const picture = async (when) => { if (i < 2) await ctx.shot(`${level}KB-${name.replace(/\W+/g, '-')}-${when}-${i}`); };
      const alone = async (t, when, early) => {
        // The cut leaves no line in logcat, and on a full phone maybe none in the app's log. The engine never shortens a log,
        // so a file that gets shorter is the cut. Every second try only: the looking takes time from the phone.
        // `early`: a watch begun before the saves, else the first restart is over before it is looked at.
        const watched = early || (!when.startsWith('after') && i % 2 === 0 && lab.watchSize(await lab.path(app, /\.log$/)));
        const o = { when, ...(await settle(t)) };
        if (watched) {
          const sizes = watched(); o.looks = sizes.length; o.logStart = sizes[0]?.size; o.logEnd = sizes.at(-1)?.size;
          o.shorter = sizes.flatMap((x, k) => (k && x.size < sizes[k - 1].size ? [`${x.at} ${sizes[k - 1].size} -> ${x.size}`] : []));
        }
        o.inUse = (await lab.cutLines()).filter((l) => l.kind === 'in-use').length;
        const last = o.shown.at(-1)?.split(' ')[2];
        if (last === 'unreadable' && o.alive) o.heldText = await (await page()).evaluate(() => document.querySelector('.wg-held')?.innerText.replace(/\s+/g, ' ').slice(0, 400) || null).catch((e) => `not read: ${String(e?.message).split('\n')[0]}`);
        await picture(when);
        if (last === 'today' && !row.note?.text) { const m = await message(() => picture('message')); if (m.text) row.note = { when, ...m }; }
        return o;
      };
      row.starts.push(await open());
      await picture('start');
      if (part === 'repair' && i === 1 && !r.cutOff) { r.cutOff = row.cutOff = true; log('ADB CUT OFF BY THE TEST'); // As in 51606815702: adb's server stays, the device is gone for a moment.
        // Playwright gives its device up for good only when its look (every half second) falls into that moment, so until it does.
        let gone = 0; ctx.device.once('close', () => { gone = Date.now(); }); let tries = 0;
        for (; tries < 20 && !gone; tries++) { try { execFileSync('adb', tries % 2 ? ['reconnect'] : ['shell', 'setprop ctl.restart adbd'], { timeout: 60_000 }); } catch { /* cut off is the point */ } await sleep(1500); }
        execFileSync('adb', ['wait-for-device'], { timeout: 120_000 }); if (!gone) await ctx.device.close();
        log('PLAYWRIGHT LOST ITS DEVICE', gone ? `after ${tries} breaks` : 'only by hand');
      }
      if (part === 'nocache' && i === 0) { // the change must leave Today whole, else the row says nothing about the app
        const doses = await (await page()).waitForFunction(() => /Lisinopril/.test(document.getElementById('today-content')?.textContent), null, { timeout: 30_000 }).then(() => true, () => false);
        if (!doses) { r.void = 'Today does not show its doses'; await picture('no-doses'); await empty(); await halt(); throw Object.assign(new Error(r.void), { stopAll: true }); }
        log('TODAY SHOWS ITS DOSES');
      }
      if (gated && row.starts[0].shown === 'today') { // does Today load on the finished version?
        row.doses = await (await page()).waitForFunction(() => /Lisinopril/.test(document.getElementById('today-content')?.textContent), null, { timeout: 30_000 }).then(() => true, () => false);
        if (!row.doses) { s.todayWithoutDoses = (s.todayWithoutDoses || 0) + 1; await picture('no-doses'); }
      }
      if (row.starts[0].shown === 'today') {
        if (c.burst) {
          const t = await lab.now(); const from = (n += 100_000);
          const p0 = await page();
          const file = part === 'hold' && i < WATCHED ? await lab.path(app, /\.log$/) : null;
          const watched = file && lab.watchSize(file);
          const early = c.alone && i % 2 === 0 && lab.watchSize(await lab.path(app, /\.log$/));
          await lab.stream(app, p0, from + 1);
          let end = '';
          for (let j = 0; j < 200 && !end; j++) { await sleep(300); end = (await shell(`logcat -d -v epoch -T ${t} | grep -E "dbl (error|restart asked)" | head -1; true`)).trim(); }
          // Linked, not copied: no room needed, and the files stay although the engine deletes the database.
          if (part === 'catch') row.linked = await shell(`for f in ${lab.subjects.app.dir}/*; do ln $f ${KEPT}/; done 2>&1; date +%s.%N`);
          n += 50_000;
          const stopped = c.hold && end ? await stopAtClose(t, 5000) : undefined;
          row.burst = { end: end.slice(0, 260) || 'none refused in 60 s', saves: 0, free: await free(), disk: await look() };
          if (watched) {
            const sizes = watched(); const whole = lab.bytes(await lab.path(app, /\.log$/)); const same = file === await lab.path(app, /\.log$/);
            const at = (x) => { const r = parseLog(whole.subarray(0, x.size)); return `${x.size} ${r.bad ? 'damaged' : r.tail === 'clean' ? 'whole' : `half (${x.size - r.good})`}`; };
            // The log as it stood at each refusal and close the page told of: the last look before it, the first after it.
            row.burst.atRefusal = !same ? 'another log by now' : (await lab.raw(t)).split('\n').flatMap((l) => {
              const m = /^\s*(\d+\.\d+) .*"dbl (abort \S+ [^"]*|saved \d+|error refused \d+|open \{.*?"db":"([^"]+)","ev":"close")/.exec(l); if (!m) return [];
              const when = Number(m[1]); const b = sizes.findLast((x) => x.at <= when); const a = sizes.find((x) => x.at > when);
              return [`${m[1]} ${m[3] ? `close ${m[3]}` : m[2]} | before: ${b ? `${Math.round((when - b.at) * 1000)} ms ${at(b)}` : 'no look'} | after: ${a ? `${Math.round((a.at - when) * 1000)} ms ${at(a)}` : 'no look'}`];
            }).slice(-14);
            row.burst.looks = { count: sizes.length, last: whole.length, longer: sizes.some((x) => x.size > whole.length) };
          }
          const ok = (await lab.logs(t)).saved; row.burst.saves = ok.length; done.push(...ok);
          if (c.hold) row.burst.stoppedAtClose = stopped;
          if (end) {
            s.refused++; await sleep(1500);
            row.burst.afterClose = afterClose((await lab.logs(t)).opens);
            row.burst.message = /dbl message (.*?)\."/.exec(await shell(`logcat -d -v epoch -T ${t} | grep "dbl message"; true`))?.[1] || 'not read: no line';
            told(row.burst.message);
          }
          if (block === 3584 && end) ctx.noAttach = true;
          if (c.alone) { row.alone = [await alone(t, 'after the refusal', early)]; }
        } else { 
          const asked = await lab.now();
          row.save = await saveOne();
          if (row.save === 'refused') { s.refused++; row.message = /dbl message (.*?)\."/.exec(await shell(`logcat -d -v epoch -T ${asked} | grep "dbl message"; true`))?.[1] || 'none'; told(row.message); }
        }
        if (await lab.alive()) await picture('saved');
      }
      await halt();
      // The stream goes on after the look above when nothing was refused: every save the page called complete before the stop counts (51579632037).
      if (c.burst) for (const x of (await lab.logs(tTry)).saved) if (x > 100_000 && !done.includes(x)) done.push(x);
      // What a write of the app still gets, in KB, just after the stop: written until refused, then removed.
      row.writableAfter = await (async () => { const p = `/data/data/${pkg}/dbl-probe`; await lab.as(`dd if=/dev/zero of=${p} bs=4096 2>&1; sync; true`); const kb = (await lab.size(p)) / 1024; await shell(`rm -f ${p}; sync`); return kb; })();
      row.freeAfter = await free();
      row.engine = await engine(true);
      // In place, so it needs no room, and only in a clean-up entry of the engine: no confirmed save is touched by the test.
      if (part === 'aside' && !s.forced) { // until one such try has been counted
        const x = batches(await lab.topLog(app)).findLast((y) => y.ops.every((o) => !o.put));
        const { log: l } = await lab.inspect(app); let at = x?.end - 10;
        if (x) await lab.flip(`${lab.subjects.app.dir}/${l.name}`, at); else {
          const now = shaped(await lab.topLog(app)); at = now.length - 10; now[at] ^= 0xff; await lab.putFile(app, l.name, now); // no clean-up in a new engine's fresh log
        }
        row.forced = { log: l.name, at, reads: (await look()).log };
        if (row.forced.reads !== 'damaged') throw new Error(`not counted: the hand damage does not read as damaged: ${JSON.stringify(row.forced)}`);
      }
      if (part === 'repair' && !s.forced && !/none refused/.test(row.burst?.end || '')) {
        const { log: l } = await lab.inspect(app); const old = await lab.topLog(app); const now = shaped(old); const d = decide(now);
        if (d.kind !== 'repaired' || d.keep < old.length) throw new Error(`not counted: the shape is not the one that is repaired: ${JSON.stringify(d)}`);
        await lab.putFile(app, l.name, now);
        if (!(await lab.topLog(app)).equals(now)) throw new Error('not counted: the shape did not reach the phone whole');
        row.forced = { log: l.name, repair: true, cutOff: now.length - d.keep, cleanUps: d.cleanUps };
      }
      row.disk = await look();
      const before = await lab.topLog(app);
      for (let k = 0; k < fullStarts; k++) {
        // `zero`: no reading here, it would be one more opening, by the test.
        const t = await lab.now();
        const o = await open(); if (c.alone) row.alone.push(await alone(t, `full start ${k + 1}`));
        row.starts.push(['zero', 'nocache', 'near'].includes(part) || c.alone ? o : await read(o, base));
        if (!(c.alone && k === fullStarts - 1)) await halt();
      }
      await empty();
      if (c.alone) { // the app still stands as the full phone left it: with room again, the person taps Try again
        const t = await lab.now();
        const tapped = (await lab.alive()) && await (await page()).evaluate(() => { const b = [...document.querySelectorAll('.wg-held button')].find((x) => /Try again/.test(x.textContent)); if (b) setTimeout(() => b.click(), 300); return Boolean(b); });
        if (tapped) row.alone.push(await alone(t, 'Try again with room'));
        await halt();
      }
      const tEnd = await lab.now();
      const last = await open(false); if (c.alone) row.alone.push(await alone(tEnd, 'opened with room'));
      if (block === 200) ctx.noAttach = true;
      const end = await read(last, base); await halt();
      row.starts.push(end);
      if (part === 'nopage' && end.ns) { // the same try counted twice: which saves does only one of the two know?
        const x = await fromFiles(join(ctx.out, 'files', `${level}-${i}`), done); const inApp = new Set(end.ns);
        row.compared = { confirmed: done.length, app: inApp.size, files: x.found.size, onlyApp: [...inApp].filter((k) => !x.found.has(k)), onlyFiles: [...x.found.keys()].filter((k) => !inApp.has(k)), recordsOnlyApp: end.ids.filter((id) => !x.ids.has(id)), ...short(x) }; delete end.ids;
        const logs = folder(Object.fromEntries(Object.entries(living(x.files)).filter(([f]) => /\.log$/.test(f)))).found; const inLog = done.findLast((k) => logs.has(k)); const one = inLog ?? done.find((k) => x.found.get(k) === 'table');
        if (one === undefined) row.takenOut = { gate: 'not done: no confirmed save in the files' }; else { const y = countFiles((inLog === undefined ? takenOutOfTable : takenOut)(x.files, one), done, base); row.takenOut = { one, from: inLog === undefined ? 'table' : 'log', gate: y.gate, absent: y.absent, seedAbsent: y.seedAbsent, others: [...x.found.keys()].filter((k) => k !== one && !y.found.has(k)).length, records: [...x.ids].filter((id) => !y.ids.has(id)).length }; }
        const v = row.compared; const same = v.gate === 'passed' && v.confirmed > 0 && !v.onlyApp.length && !v.onlyFiles.length && !v.recordsOnlyApp.length; const red = /^FAILED/.test(row.takenOut.gate) && row.takenOut.others === 0 && row.takenOut.records === 1 && row.takenOut.absent.length === 1 && row.takenOut.absent[0] === one && !row.takenOut.seedAbsent.length;
        log('COUNTED TWICE', level, i, JSON.stringify({ same, red, compared: v, takenOut: row.takenOut }));
        if (same && red) row.proved = true; else if (!same || one !== undefined) { row.aside = { gate: 'FAILED: the count from the files is not the count of the app' }; lab.record(row); r.void = row.aside.gate; throw Object.assign(new Error(`${r.void}: ${JSON.stringify(row.takenOut)}`), { stopAll: true }); }
      }
      if (end.shown !== 'lost' && !end.ns) throw new Error(`not counted: with room again the store was not read: ${JSON.stringify(end)}`);
      // A start that began with half an entry: was that end taken off? Whole entries now stand where it was, or the file
      // ends right there. `not cut`: the file is as before. `damaged`: written on behind it.
      row.byFile = row.starts.slice(1, -1).map((x, k) => {
        const a = x.fileBefore; const b = row.starts[k + 2].fileBefore;
        if (a?.end !== 'unfinished' || !b) return `began ${a?.end}`;
        const said = b.end === 'bad' ? 'damaged' : b.good > a.good || b.size === a.good ? 'cut' : b.size === a.size && b.good === a.good ? 'not cut' : 'unclear';
        return `${x.cutSeen ? 'cut seen' : `${said}, not seen`}${x.line ? '' : ', no line'}`;
      });
      for (const x of row.byFile) { s.byFile ||= {}; s.byFile[x] = (s.byFile[x] || 0) + 1; }
      row.lost = row.starts.some((x) => x.loss || x.shown === 'lost') || end.missing > 0 || Boolean(row.alone?.some((x) => x.loss || x.shown.some((y) => / lost$/.test(y))));
      if (c.alone) {
        s.message ||= {}; const m = !row.note ? 'never shown' : row.note.stays && row.note.closed ? 'stays until closed' : 'does not stay'; s.message[m] = (s.message[m] || 0) + 1;
        if (row.alone.some((x) => x.reopened.length)) s.reopenedInSameProcess = (s.reopenedInSameProcess || 0) + 1;
        if (row.alone.some((x) => !x.settled)) s.neverSettled = (s.neverSettled || 0) + 1;
        s.inUse = (s.inUse || 0) + row.alone.reduce((a, x) => a + x.inUse, 0); s.shortened = (s.shortened || 0) + row.alone.reduce((a, x) => a + (x.shorter?.length || 0), 0);
        (s.callToEndMs ||= []).push(...row.alone.flatMap((x) => x.ends).map((x) => x.afterCallMs).filter((x) => x !== null));
        s.mostProcesses = Math.max(s.mostProcesses || 0, ...row.alone.map((x) => x.started.length));
      }
      // Lost inside one running app, with no app start (so no cut) between the refused write and the loss: limit C5.
      row.damageFoundAtStart = row.starts.findIndex((x) => x.damageFound) + 1 || null;
      // Every save the app had shown as done must be there at the end.
      // A save the page was never told about must not be there (one by hand is in every store, number 1).
      row.unconfirmed = end.ns ? end.ns.filter((x) => x > 1 && !done.includes(x)) : null;
      row.done = done.length; row.doneMissing = end.ns ? done.filter((x) => !end.ns.includes(x)).length : null;
      if (!row.lost && row.doneMissing) { // by cause: on a full disk an entry can stand behind an earlier refused save
        row.causes = lab.causes(before, done.filter((x) => !end.ns.includes(x)));
        for (const [why, ids] of Object.entries(row.causes)) s[`gone, ${why}`] = (s[`gone, ${why}`] || 0) + ids.length;
      }
      for (const x of row.starts) if (x.ns) x.ns = x.ns.length;
      if (has) { const without = row.starts.filter((x) => !x.line || !x.manifestLine).length; s.startsWithoutLine = (s.startsWithoutLine || 0) + without; if (without === row.starts.length) throw new Error('not counted: the cut never said that it ran'); }
      if (gated) { // L10 on the full phone: the shell's answer to a page's first questions; the page waits 3 s
        // "in-use" in a process the app itself started again: the old one still held the lock, so nothing was cut.
        row.cutsByProcess = await lab.processCuts(tTry); s.cutAfterRestart ||= {}; s.cutOtherStart ||= {};
        // A row must test the restart: a save refused and no restart seen yet in this run = stop, don't go on for hours.
        const again = row.cutsByProcess.filter((x) => x.restarted).length; s.restarts = (s.restarts || 0) + again; r.restarts = (r.restarts || 0) + again;
        if (!r.restarts && row.burst && !/none refused/.test(row.burst.end)) { lab.record(row); r.void = 'no restart after a refused save'; await empty(); await halt(); throw Object.assign(new Error(r.void), { stopAll: true }); }
        // The wait for the old process ran out: "can't be opened", and nothing may be opened. Neither a loss nor an error.
        for (const x of row.cutsByProcess) if (x.restarted && x.log === 'in-use') { const k = x.opened ? 'waitRanOutAndOpenedAnyway' : 'waitRanOutNothingOpened'; s[k] = (s[k] || 0) + 1; }
        for (const x of row.cutsByProcess) { const o = x.restarted ? s.cutAfterRestart : s.cutOtherStart; const k = x.log || 'no line'; o[k] = (o[k] || 0) + 1; if (x.waitedMs !== null) (s.cutWaitedMs ||= []).push(`${x.waitedMs} ${k}`); }
        row.answers = (await lab.answers(tTry)).map((x) => ({ op: x.op, ms: x.ms })); s.answers ||= { asked: 0, none: 0, over3s: 0, over5s: 0, longestMs: 0 };
        for (const x of row.answers) { s.answers.asked++; if (x.ms === null) s.answers.none++; else { if (x.ms > 3000) s.answers.over3s++; if (x.ms > 5000) s.answers.over5s++; s.answers.longestMs = Math.max(s.answers.longestMs, x.ms); } }
      }
      row.openings = await openings(tTry);
      s.lateOpenings ||= {}; for (const x of row.openings.late) { const k = `${x.db} ${x.ev} | asked before the close: ${x.askedBeforeClose} | ${x.by}`; s.lateOpenings[k] = (s.lateOpenings[k] || 0) + 1; }
      if (gated && row.openings.extra.length) s.triesWithExtraOpening = (s.triesWithExtraOpening || 0) + 1;
      if (row.openings.late.length) s.triesWithLateOpening = (s.triesWithLateOpening || 0) + 1;
      if (part === 'nocache' && Object.keys(row.openings.asked).some((x) => x.startsWith('MedTrackerDB'))) {
        lab.record(row); r.void = 'MedTrackerDB was opened: the row does not count';
        await empty(); await halt(); throw Object.assign(new Error(`${r.void}: ${JSON.stringify(row.openings.asked)}`), { stopAll: true });
      }
      if (!Object.keys(row.openings.asked).length) throw new Error('not counted: no opening seen at all, so the spy did not run');
      // No save refused, so the phone was not full (Android freed room): a spare try takes its place. A loss always counts.
      if (gated && !row.lost && !row.doneMissing && /none refused/.test(row.burst?.end || '')) { s.notFull = (s.notFull || 0) + 1; row.endedByAndroid = endedByAndroid(await lab.raw(tTry), pkg, true).ended; lab.record(row); log('NOT FULL', JSON.stringify(row));
        if (row.endedByAndroid && (s.noPageBeforeRefusal = (s.noPageBeforeRefusal || 0) + 1) > 2) { r.void = 'more than two tries ended by Android before the first refused save'; await empty(); await halt(); throw Object.assign(new Error(`FOR MILES, STOP ALL ROWS: ${r.void}`), { stopAll: true }); }
        continue; }
      if (part === 'catch' && (i < 2 || row.lost || row.burst?.disk.log === 'damaged')) { // the bytes themselves
        const dest = join(ctx.out, 'damaged', `${row.lost ? 'lost' : row.burst.disk.log}-${i}`); mkdirSync(dest, { recursive: true });
        for (const f of (await shell(`ls ${KEPT}`)).trim().split(/\s+/)) writeFileSync(join(dest, f), lab.bytes(`${KEPT}/${f}`));
      }
      await engine(false);
      if (leavesEnds) { // by design no plain cut there; repairing and setting aside do run
        const said = row.cutsByProcess?.flatMap((x) => x.lines) || []; const ends = said.filter((l) => /log cut unfinished\b/.test(l)).length; if (ends) s.endsLeftToTheEngine = (s.endsLeftToTheEngine || 0) + ends;
        if (said.some((l) => /(log|manifest) cut cut\b/.test(l))) s.cutAgainstTheRule = (s.cutAgainstTheRule || 0) + 1;
      }
      if (gated) { // Miles's gate for the long rows
        // By the folder and the count, not by the screen: after a set-aside the app is empty and could look new.
        row.aside = await aside(join(ctx.out, 'aside', `${level}-${i}`), done, base);
        const there = !row.lost && end.missing === 0 && end.records >= base.length && row.doneMissing === 0; const moved = row.aside.folders.length > 0;
        if (there) row.aside.gate = moved ? 'FAILED: records there and yet a folder set aside' : row.forced && !row.forced.repair ? 'FAILED: damaged by hand and nothing set aside' : 'passed';
        row.repair = await repairs(join(ctx.out, 'repaired', `${level}-${i}`), [...row.starts.flatMap((x) => [x.line, x.manifestLine]), ...row.cutsByProcess.flatMap((x) => x.lines)]);
        if (row.repair.repaired) {
          s.repaired = (s.repaired || 0) + 1; log('REPAIRED', level, i, JSON.stringify(row.repair), 'unconfirmed there', JSON.stringify(row.unconfirmed));
          if (!row.repair.agree) s.repairLineAndFileDisagree = (s.repairLineAndFileDisagree || 0) + 1;
          if (row.unconfirmed?.length) row.aside.gate = 'FAILED: the refused save is there after a repair';
          if (row.forced && !row.repair.said.some((l) => l.includes(` bytes=${row.forced.cutOff} cleanups=${row.forced.cleanUps} `))) row.aside.gate = 'FAILED: the repair says other numbers than the test made';
        } else if (row.forced?.repair) row.aside.gate = 'FAILED: the shape made by hand was not repaired';
        else if (row.unconfirmed?.length) s.unconfirmedThere = (s.unconfirmedThere || 0) + 1;
        if (there && !row.repair.repaired && (row.burst?.disk?.log === 'damaged' || row.starts.some((x) => x.fileBefore?.end === 'bad'))) s.damagedThenAllThereWithoutLine = (s.damagedThenAllThereWithoutLine || 0) + 1;
        row.words = words(row.cutsByProcess.flatMap((x) => x.lines)); s.words ||= {}; for (const w of row.words) s.words[w] = (s.words[w] || 0) + 1;
        if (asideAfterRepair(row.words)) { s.asideAfterRepair = (s.asideAfterRepair || 0) + 1; log('SET ASIDE AFTER A REPAIR, FOR MILES', level, i, JSON.stringify(row.words)); }
        row.aside.app = { shown: end.shown, records: end.records ?? null, missing: end.missing ?? null, confirmedMissing: row.doneMissing };
        s.gate ||= {}; s.gate[row.aside.gate] = (s.gate[row.aside.gate] || 0) + 1;
        log('ASIDE', level, i, JSON.stringify(row.aside));
        if (/^FAILED/.test(row.aside.gate)) { lab.record(row); r.void = row.aside.gate; await empty(); await halt(); throw Object.assign(new Error(`${r.void}: try ${i} at ${level} KB`), { stopAll: true }); }
        if (row.aside.gate === 'unknown') { lab.record(row); continue; } // no pass; a spare try takes its place
      }
      if (row.forced) s.forced = row.aside.gate;
      s.tries++; if (row.proved) s.compared = (s.compared || 0) + 1;
      if (row.lost) s.lost++;
      if (row.starts.slice(0, -1).some((x) => !['today', 'stopped at the close'].includes(x.shown) && !x.loss && x.shown !== 'lost')) s.notOpened++;
      if (row.disk.log === 'half') s.halfAfterSaves++;
      if (row.disk.log === 'damaged') s.damagedAfterSaves++;
      // The arm is only what its name says if nothing reached the engine after a close.
      const all = [...(row.burst?.afterClose || []), ...row.starts.flatMap((x) => x.afterClose)];
      if (c.hold && all.some((x) => / (asked|success|upgrade|error) /.test(x.split(' at ')[0]))) s.reopenedAnyway = (s.reopenedAnyway || 0) + 1;
      if (!row.lost && row.doneMissing) s.doneMissing++;
      if (row.cuts.some((x) => x.log?.cut) || row.starts.some((x) => /^cut /.test(x.line || '') || /^cut /.test(x.manifestLine || ''))) s.cut++;
      if (row.cuts.some((x) => !x.log?.ok)) s.cutWrong++;
      lab.record(row);
      if (part === 'catch' && row.lost) r.caught = i;
      log('FULL', JSON.stringify(row));
    } catch (e) {
      const blocked = ctx.noAttach; ctx.noAttach = false;
      if (e?.stopAll) throw e;
      r.errors++; s.errors++;
      log('TRY ERROR', key, i, e?.stack || e, JSON.stringify(row));
      // Miles 116277: a "no page" try passes only by its files, counted before anything is cleared up. Any other broken try is
      // run again, but not before its saves were found the same way. Not all there, or not countable: the run stops.
      const noPageTry = String(e?.message) === 'no page';
      if (gated && (tTry || noPageTry) && !(row.forced && !row.forced.repair)) {
        const alive = troubles.at(-1)?.pid; let text = ''; let moved = { folders: [] };
        for (let j = 0; ; j++) {
          try {
            await still(); // first, so that no save is confirmed after the log was read
            text = await lab.raw(tTry); if (!text.includes(`begin-${level}-${i}`)) { row.fromFiles = { gate: 'unknown: the log does not reach back to the start of the try' }; break; }
            for (const x of (await lab.logs(tTry, text)).saved) if (x > 100_000 && !done.includes(x)) done.push(x);
            row.fromFiles = short(await fromFiles(join(ctx.out, 'files', `${level}-${i}-${noPageTry ? 'no-page' : 'broken'}`), done));
            moved = await aside(join(ctx.out, 'aside', `${level}-${i}`), done, base); break;
          } catch (x) { row.fromFiles = { gate: `unknown: ${String(x?.message).split('\n')[0]}` }; if (j === 20) break; await sleep(5000); } // adb can be away for a while
        }
        // No process any more: only when Android says that it ended this one because another app it used had died (51639754988:
        // Play Services crashed on the full phone). The app gone by itself stays "unknown".
        const { pid = alive, ended, before = text } = endedByAndroid(text, pkg, !noPageTry); if (ended) row.endedByAndroid = ended;
        const shown = [...text.matchAll(/^\s*[\d.]+\s+(\d+) .*dbl shown (\w+)/gm)].filter((m) => m[1] === pid).at(-1)?.[2] || 'nothing';
        const lost = row.starts.some((x) => x.loss || x.shown === 'lost') || Boolean(row.alone?.some((x) => x.loss || x.shown.some((y) => / lost$/.test(y)))) || /dbl shown lost|"dataLoss":"total"|corrupted \(and deleted\)/.test(text);
        const refused = refusedIn(ended ? before : text); let g = row.fromFiles.gate;
        if (g === 'passed') g = moved.folders.length ? 'unknown: all there and yet a folder set aside' : lost ? 'FAILED: a loss was shown' : noPageTry && shown !== 'today' && !ended ? `unknown: the app is not shown to have opened: ${shown}` : g;
        const reacted = troubles.at(-1)?.answered; if (noPageTry && !reacted && (alive || !ended)) s.noAnswerToATap = (s.noAnswerToATap || 0) + 1;
        log('COUNTED FROM THE FILES', level, i, JSON.stringify({ g, ended, why: String(e?.message).split('\n')[0], shown, reacted, refused, confirmed: done.length, ...row.fromFiles, moved }));
        const stop = (why) => { row.aside = { gate: why, folders: moved.folders }; row.done = done.length; row.broken = String(e?.message).split('\n')[0]; lab.record(row); r.void = why; throw Object.assign(new Error(`FOR MILES, STOP ALL ROWS: ${why}: "${row.broken}" in try ${i} at ${level} KB`), { stopAll: true }); };
        if (g !== 'passed') stop(g);
        // Miles 117292: Android ending the app on a full phone is what is tested. After a refused save such a try counts, whatever the
        // test tool said about it and even with no save confirmed; before one it is run again and listed.
        const listed = noPageTry || ended;
        if (refused && (ended || (noPageTry && done.length))) {
          await empty(); row.done = done.length; row.doneMissing = 0;
          row.aside = { gate: g, folders: [], how: 'counted from the files', app: { shown, records: null, missing: 0, confirmedMissing: 0 } };
          s.gate ||= {}; s.gate[g] = (s.gate[g] || 0) + 1; s.countedFromTheFiles = (s.countedFromTheFiles || 0) + 1; s.tries++; if (blocked && done.length) s.blocked = (s.blocked || 0) + 1;
          lab.record(row); continue;
        }
        // Miles 116358: before the first refused save nothing was tested, so it is run again and listed; a third one stops the row.
        if (listed) { s.noPageBeforeRefusal = (s.noPageBeforeRefusal || 0) + 1; row.beforeRefusal = s.noPageBeforeRefusal; if (s.noPageBeforeRefusal > 2) stop('more than two "no page" before the first refused save'); }
      }
      for (let j = 0; ; j++) { try { await empty(); await halt(); break; } catch (x) { if (j > 20) { lab.record({ ...row, broken: String(e?.message).split('\n')[0] }); throw x; } await sleep(5000); } }
      // Never left out in silence: a broken try is counted by itself, with its reason and with what had shown by then.
      row.broken = String(e?.message).split('\n')[0];
      row.lossShown = row.starts.some((x) => x.loss || x.shown === 'lost') || Boolean(row.alone?.some((x) => x.loss || x.shown.some((y) => / lost$/.test(y))));
      if (gated) row.asideThen = await aside(join(ctx.out, 'aside', `${level}-${i}-broken`), done, base).then(({ gate: g, confirmed, folders }) => ({ gate: folders.length ? g : row.lossShown ? g : 'no folder', confirmed, folders: folders.length }), (x) => ({ gate: `not read: ${x.message}` }));
      (s.broken ||= []).push({ i, why: row.broken, lossShown: row.lossShown, aside: row.asideThen?.gate, byTheTest: Boolean(row.cutOff) });
      lab.record(row); log('BROKEN TRY', level, i, JSON.stringify(s.broken.at(-1)));
    }
  }
  await empty();
  log('FULL TOTAL', JSON.stringify(r));
  if (part === 'repair' && !(Object.values(r.sum).every((s) => s.forced === 'passed' && s.repaired) && ctx.results.attachedAgain)) throw new Error('NOT COMPLETE: no forced repair at some level, or adb was not lost and found');
  if (part === 'aside' && !Object.values(r.sum).every((s) => s.forced === 'set aside')) throw new Error('NOT COMPLETE: no forced set-aside case at some level');
  if (part === 'short') for (const l of levels) for (const c of cases) if ((r.sum[`${l} KB | ${c}`]?.tries || 0) < wanted(l)) throw new Error(`NOT COMPLETE: ${l} KB has ${r.sum[`${l} KB | ${c}`]?.tries || 0} of ${wanted(l)} tries`);
  ctx.noAttach = false;
  const deaf = Object.entries(r.sum).filter(([, s]) => s.noAnswerToATap).map(([k, s]) => `${k}: ${s.noAnswerToATap}`); if (deaf.length) throw new Error(`FOR MILES: the page did not answer a tap when nothing could attach: ${deaf.join(', ')}`);
  if (part === 'nopage' && !(Object.values(r.sum).length === levels.length && Object.values(r.sum).every((s) => s.compared && s.blocked))) throw new Error('NOT COMPLETE: at some level no try was counted twice, or none was blocked');
  const worse = Object.values(r.sum).flatMap((s) => (s.broken || []).filter((x) => /^FAILED|^unknown|^not read/.test(x.aside || '')));
  if (worse.length) throw new Error(`FOR MILES: a broken try with a loss or with saves not found: ${JSON.stringify(worse)}`);
  if (Object.values(r.sum).some((s) => s.cutAgainstTheRule)) throw new Error('an unfinished end was cut although this WebView drops it itself');
  if (gated) { // a failed try is in `errors` and in the log, and a spare one stood in for it: only the count decides
    const short = levels.flatMap((l) => cases.map((c) => [l, r.sum[`${l} KB | ${c}`]?.tries || 0]).filter(([, x]) => x < wanted(l)));
    if (short.length) throw new Error(`NOT COMPLETE: ${short.map(([l, x]) => `${l} KB has ${x} of ${wanted(l)} tries`).join(', ')}; ${r.errors} failed`);
    return;
  }
  if (r.errors || r.outOfTime) throw new Error(`NOT COMPLETE: ${r.errors} failed tries, ${r.outOfTime} not run`);
}
