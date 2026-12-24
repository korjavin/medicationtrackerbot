// med-4kmt.1, throwaway: the database-loss measurement's shared parts. Two subjects, the app in
// local mode and the empty page (BareDbActivity), each with its own LevelDB directory.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseLog, repairSize, whereIs } from './leveldb-log.mjs';

const adb = (...args) => execFileSync('adb', args, { maxBuffer: 1 << 28, timeout: 300_000 });
const LOSS = /corrupted \(and deleted\)|Got corruption|Failed to open LevelDB/;

export async function makeLab(ctx) {
  const { shell, sleep, pkg } = ctx;
  const root = `/data/data/${pkg}`;
  const idb = `${root}/app_webview/Default/IndexedDB`;
  const subjects = {
    app: { name: 'app', activity: 'com.example.medtracker.MainActivity', dir: `${idb}/https_appassets.androidplatform.net_0.indexeddb.leveldb` },
    bare: { name: 'bare', activity: 'com.example.medtracker.BareDbActivity', dir: `${idb}/https_bare.qa.test_0.indexeddb.leveldb` },
  };
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`); // the app's own user and SELinux label

  await shell('logcat -G 16M');
  await shell('settings put system screen_off_timeout 1800000');
  await shell('svc power stayon true');
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);

  const lab = {
    subjects,
    as,
    record(row) { appendFileSync(join(ctx.out, 'db-loss.jsonl'), `${JSON.stringify(row)}\n`); },
    now: async () => (await shell('date +%s.%N')).slice(0, 14),
    /** Our own lines and Chromium's about the database, since `t`. */
    /**
     * The log since `t`. Android 15's own logcat sometimes crashes half-way; piped into a grep on the device that
     * looks like missing lines, so it is read here, where a crash is an error, and read again: that changes nothing.
     */
    async raw(t) {
      for (let go = 0; ; go++) {
        try { return adb('logcat', '-d', '-v', 'epoch', '-T', t).toString(); } catch (e) { if (go === 4) throw e; ctx.log('logcat read again', String(e?.message).split('\n')[0]); await sleep(2000); }
      }
    },
    async logs(t, text) {
      text ??= await lab.raw(t);
      const lines = text.split('\n').filter((l) => /dbl (open|error)|corrupt|leveldb|indexeddb/i.test(l) && !/dbl saved/.test(l));
      const saved = [...text.matchAll(/"dbl saved (\d+)/g)].map((m) => Number(m[1]));
      const opens = lines.flatMap((l) => {
        const m = /dbl open (\{.*\})/.exec(l);
        if (!m) return [];
        try { return [{ at: l.trim().slice(0, 14), ...JSON.parse(m[1]) }]; } catch { return [{ raw: m[1] }]; }
      });
      const chromium = lines.filter((l) => !/dbl open/.test(l)).map((l) => l.trim());
      return { saved, opens, chromium, lossLine: chromium.some((l) => LOSS.test(l)) };
    },
    /** The first `shell.ops` and `local.state` of every page since `t`: ms to the answer, null = never (L10: the page waits 3 s). */
    async answers(t) {
      const out = []; const open = new Map();
      for (const l of (await lab.raw(t)).split('\n')) {
        const m = /^\s*([\d.]+)\s+(\d+) .*"dbl shell (asked|answered) (\S+) (\d+)"/.exec(l); if (!m) continue;
        const key = `${m[2]} ${m[4]} ${m[5]}`;
        if (m[3] === 'asked') { const o = { pid: m[2], op: m[4], id: Number(m[5]), at: Number(m[1]), ms: null }; open.set(key, o); out.push(o); } // ids start anew with each page
        else if (open.has(key)) { const o = open.get(key); o.ms = Math.round((Number(m[1]) - o.at) * 1000); open.delete(key); }
      }
      // Of each page only its first question of each kind: a new page begins where the ids go back.
      let last = {}; const first = [];
      for (const o of out) { const p = (last[o.pid] ||= { id: 0, seen: new Set() }); if (o.id <= p.id) p.seen = new Set(); p.id = o.id; if (!p.seen.has(o.op)) { p.seen.add(o.op); first.push(o); } }
      return first;
    },
    /**
     * What the cut said in each process since `t`, from that process's memory (dbl-spy.js), so a full disk hides nothing.
     * `restarted`: the process before it asked for app.restart. Only lines written after that process's end count, and
     * after `t`; the first process of a try has no end before it. `lines`: "in-use" first, then another one = the cut
     * waited for the old process (K8d); its ms is the wait. "in-use" last = nothing was cut.
     */
    async processCuts(t) {
      const by = new Map(); let ended = Number(t);
      for (const l of (await lab.raw(t)).split('\n')) {
        const m = /^\s*([\d.]+)\s+(\d+) .*"dbl (restart asked|open|shell asked|cutline) ?(.*)", source/.exec(l); if (!m) continue;
        if (!by.has(m[2])) { const old = [...by.values()].at(-1); if (old) ended = old.last; by.set(m[2], { pid: m[2], restarted: old?.asked || false, asked: false, since: ended, lines: [] }); }
        const p = by.get(m[2]); p.last = Number(m[1]);
        if (m[3] === 'restart asked') p.asked = true;
        if (m[3] === 'open' && /"ev":"asked"/.test(m[4])) p.opened = (p.opened || 0) + 1;
        const c = m[3] === 'cutline' && /^(\S+Z) shell ((?:log|manifest) cut .*)$/.exec(m[4]);
        if (c && Date.parse(c[1]) / 1000 >= p.since && !p.lines.includes(`${c[1]} ${c[2]}`)) p.lines.push(`${c[1]} ${c[2]}`);
      }
      return [...by.values()].map((p) => {
        const log = p.lines.flatMap((l) => { const c = / log cut (\S+).*?ms=(\d+)/.exec(l); return c ? [{ kind: c[1], ms: Number(c[2]) }] : []; });
        return { ...p, log: log.at(-1)?.kind || null, waitedMs: log.length > 1 && log[0].kind === 'in-use' ? log.at(-1).ms : null };
      });
    },
    async alive() { return shell(`pidof ${pkg}`).catch(() => ''); },
    async stop() { await shell(`am force-stop ${pkg}`); },
    async gone(ms = 10_000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (!(await lab.alive())) return true;
      return false;
    },
    /** Cold start without the harness's own relaunch, which would be an uncounted stop. */
    async start(s, extras = '') {
      if (await lab.alive()) throw new Error('start: the last process is still there');
      await sleep(1200); // the dead process's devtools socket
      await shell('input keyevent KEYCODE_WAKEUP');
      await shell('wm dismiss-keyguard');
      await shell(`am start -W -n ${pkg}/${s.activity} ${extras}`);
      let page;
      for (let i = 0; i < 3 && !page; i++) page = await ctx.attachPage();
      if (!page) throw new Error('no page');
      if (s.name === 'app' && lab.local) await lab.checkLocal(page);
      if (s.name === 'app') {
        await ctx.waitLocalReady(page);
        await page.waitForFunction(() => window.MedTrackerCloudReady, null, { timeout: 60_000 });
        await page.evaluate(() => window.MedTrackerCloudReady);
      } else await page.waitForFunction(() => window.bare?.ready || window.bare?.failed, null, { timeout: 60_000 });
      return page;
    },
    /**
     * localStorage beside the database (med-4kmt.14.5 O1, med-4kmt.15): a fixed value and a counter, read and written
     * at every start once a row sets `lab.local = {}`. The stores put back never touch it, so it lives through every
     * stop of the run. The engine writes it seconds later, so the last number may be missing after a stop; one that
     * an earlier start has already read back may not.
     */
    local: null,
    async checkLocal(page) {
      const o = lab.local;
      try {
        await page.waitForURL((u) => u.href.startsWith(`${ctx.LOCAL_ORIGIN}/`), { timeout: 30_000 });
        o.n = (o.n || 0) + 1;
        const got = await page.evaluate((n) => {
          const g = { fixed: localStorage.getItem('dblFixed'), n: Number(localStorage.getItem('dblN') || 0) };
          localStorage.setItem('dblFixed', 'yes'); localStorage.setItem('dblN', String(n));
          return g;
        }, o.n);
        o.last = got; o.starts = (o.starts || 0) + 1;
        if (o.starts === 1) { o.seen = 0; return; }
        if (got.n < o.n - 1) o.lastNumberMissing = (o.lastNumberMissing || 0) + 1;
        if ((o.seen > 0 && got.fixed !== 'yes') || got.n < o.seen) { o.gone = (o.gone || 0) + 1; ctx.log('LOCAL STORAGE GONE', JSON.stringify(o)); }
        o.seen = got.n;
      } catch (e) { o.unread = (o.unread || 0) + 1; ctx.log('local storage not read', String(e?.message).split('\n')[0]); }
    },
    /** What the store holds: seed rows as id → hash, our saves as numbers. */
    state(s, page) {
      if (s.name === 'bare') return page.evaluate(async () => ({ failed: window.bare.failed, ...(await window.bare.state()) }));
      return page.evaluate(async () => {
        const db = await new Promise((res, rej) => {
          const q = indexedDB.open('medtracker-cloud');
          q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
        });
        const rows = await new Promise((res, rej) => {
          const q = db.transaction('records').objectStore('records').getAll();
          q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
        });
        db.close();
        const seed = {};
        const ns = [];
        for (const row of rows) {
          const text = JSON.stringify(row);
          const m = /dbl-(\d+)-/.exec(text);
          if (m) { ns.push(Number(m[1])); continue; }
          let h = 5381;
          for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
          seed[row.recordId] = `${row.recordType}:${h}`;
        }
        return { seed, ns, content: await window.CloudVault.userContentCount(), firstRun: Boolean(document.querySelector('[data-firstrun-action]')) };
      });
    },
    /** The save the app offers to code, one after another until the kill; or on the bare page. */
    stream(s, page, from, durability) {
      if (s.name === 'bare') return page.evaluate(([n, d]) => window.bare.stream(n, d), [from, durability]);
      return page.evaluate((first) => {
        (async () => {
          for (let n = first; ; n++) {
            const res = await window.apiCall('/api/bp', 'POST', {
              measured_at: new Date(Date.now() - 86400000 - (n % 1000000) * 1000).toISOString(),
              systolic: 120, diastolic: 80, pulse: 60, site: 'right_arm', position: 'seated', notes: `dbl-${n}-`,
            });
            // A refused save comes back as null, with the app's own error message (run 51526427864).
            if (!res) { console.log(`dbl error refused ${n}`); break; }
            console.log(`dbl saved ${n}`);
          }
        })().catch((e) => console.log(`dbl error ${e}`)).then(() => setTimeout(() => { // did the person get a message (med-9h3o)?
          console.log(`dbl message ${document.querySelector('.mt-confirm-modal')?.textContent.replace(/\s+/g, ' ').trim().slice(0, 160) || 'none'}.`);
        }, 300));
        return true;
      }, from);
    },
    /** One save as a person makes it: the sheet, Log, and "saved" once the sheet has closed. */
    saveByHand(s, page, n, delay = 0) {
      if (s.name === 'bare') return page.evaluate(([x, d]) => { setTimeout(() => window.bare.save(x), d); return true; }, [n, delay]);
      return page.evaluate(([x, d]) => {
        setTimeout(() => {
          window.showBPRecordModal();
          const set = (id, v) => { document.getElementById(id).value = v; };
          set('bp-systolic', '121'); set('bp-diastolic', '81'); set('bp-notes', `dbl-${x}-`);
          document.getElementById('bp-modal-save-btn').click();
          let told = false; // the app's own message, read while it stands: its reload takes it away
          const look = () => {
            const m = document.querySelector('.mt-confirm-modal');
            if (m && !told) { told = true; console.log(`dbl message ${m.textContent.replace(/\s+/g, ' ').trim().slice(0, 160)}.`); }
            if (window.ModalManager._isVisible('bp-modal')) setTimeout(look, 5);
            else console.log(`dbl saved ${x}`);
          };
          look();
        }, d);
        return true;
      }, [n, delay]);
    },
    async waitSaved(t, n, ms = 15_000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) if ((await lab.logs(t)).saved.includes(n)) return;
      throw new Error(`save ${n} never shown as done`);
    },
    /** A shell line that runs `then` when a chromium log line matches the case pattern. $pid is the line's process. */
    onLine(pattern, then, secs = 20) {
      return `timeout ${secs} logcat -T 1 -v threadtime -s chromium | while read -r d t pid tid l; do case "$l" in ${pattern}) ${then}; echo HIT $pid; pkill -x logcat; break;; esac; done`;
    },
    files: async (s) => (await shell(`ls -ln ${s.dir} 2>&1`)).split('\n')
      .map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 8).map((p) => ({ name: p.at(-1), size: Number(p[4]) })),
    newest: (files, re) => files.filter((f) => re.test(f.name)).sort((a, b) => a.name.localeCompare(b.name)).at(-1)?.name,
    bytes: (path) => adb('exec-out', `cat ${path}`),
    /** The length of one file every few ms, by the phone's clock, kept on this side: nothing is written on the phone. */
    watchSize(path) {
      const p = spawn('adb', ['exec-out', `while :; do echo $EPOCHREALTIME $(stat -c %s ${path}); done`]);
      p.unref(); p.stdout.unref(); p.stderr.unref(); // a try that breaks off must not keep the run alive
      let text = '';
      p.stdout.on('data', (d) => { text += d; });
      p.on('error', (e) => { text += `\nerror ${e.message}`; });
      return () => { p.kill(); return [...text.matchAll(/^(\d+\.\d+) (\d+)\r?$/gm)].map((m) => ({ at: Number(m[1]), size: Number(m[2]) })); };
    },
    /** The log and MANIFEST on disk, read as LevelDB will at the next start. */
    async inspect(s) {
      const files = await lab.files(s);
      const out = { files: files.map((f) => `${f.name}:${f.size}`).join(' ') };
      for (const [key, re] of [['log', /\.log$/], ['manifest', /^MANIFEST/]]) {
        const name = lab.newest(files, re);
        if (name) out[key] = { name, ...parseLog(adb('exec-out', `cat ${s.dir}/${name}`)) };
      }
      return out;
    },
    /** Keep the directory as it is now, inside the app's data (its user, its label). */
    async keep(s, name) { const slot = name.replace(/ /g, '_'); await as(`rm -rf ${root}/dbl/${s.name}-${slot}; mkdir -p ${root}/dbl; cp -r ${s.dir} ${root}/dbl/${s.name}-${slot}`); },
    async putBack(s, name, noCurrent = false) {
      const slot = name.replace(/ /g, '_');
      await as(`rm -rf ${s.dir}; cp -r ${root}/dbl/${s.name}-${slot} ${s.dir}`);
      if (!(await lab.files(s)).some((f) => (noCurrent ? /^MANIFEST/.test(f.name) : f.name === 'CURRENT'))) throw new Error(`the store "${name}" was not put back`);
    },
    pull(s, name, to) {
      const slot = name.replace(/ /g, '_');
      const dest = join(ctx.out, 'damaged');
      mkdirSync(dest, { recursive: true });
      adb('pull', `${root}/dbl/${s.name}-${slot}`, join(dest, to));
    },
    flip: async (path, off) => {
      const old = adb('exec-out', `dd if=${path} bs=1 skip=${off} count=1 2>/dev/null`)[0];
      const oct = (old ^ 0xff).toString(8).padStart(3, '0');
      await shell(`printf '\\${oct}' | dd of=${path} bs=1 seek=${off} count=1 conv=notrunc`);
    },
    /** Push LevelDB past its 4 MB buffer, so that table files (.ldb) exist: run on a started app page. */
    fillApp: (page, rows = 160) => page.evaluate(async (count) => {
      const db = await new Promise((res, rej) => {
        const q = indexedDB.open('dbl-filler', 1);
        q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
      });
      for (let i = 0; i < count; i++) {
        const part = Array.from(crypto.getRandomValues(new Uint8Array(60000)), (x) => String.fromCharCode(33 + (x % 90))).join('');
        await new Promise((res, rej) => { const tx = db.transaction('s', 'readwrite'); tx.objectStore('s').put(part, i); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      }
      db.close();
    }, rows),
    async path(s, re) {
      const name = lab.newest(await lab.files(s), re);
      if (!name) throw new Error(`no file ${re}`);
      return `${s.dir}/${name}`;
    },
    size: async (p) => Number(await shell(`stat -c %s ${p}`)),
    /** Ways to damage a store, name → fn(subject). The table ones need fillApp / bare.fill first. */
    damage: {
      'byte flipped in the log': async (s) => { const p = await lab.path(s, /\.log$/); await lab.flip(p, Math.floor((await lab.size(p)) / 2)); },
      'byte flipped in the last log record': async (s) => {
        const { log: l } = await lab.inspect(s);
        await lab.flip(`${s.dir}/${l.name}`, l.last.off + 7 + Math.floor(l.last.len / 2));
      },
      'last log record cut in half': async (s) => { // what a kill in the middle of a write would leave
        const { log: l } = await lab.inspect(s);
        await shell(`truncate -s ${l.last.off + 7 + Math.floor(l.last.len / 2)} ${s.dir}/${l.name}`);
      },
      'log cut to half': async (s) => { const p = await lab.path(s, /\.log$/); await shell(`truncate -s ${Math.floor((await lab.size(p)) / 2)} ${p}`); },
      'byte flipped at a table start': async (s) => lab.flip(await lab.path(s, /\.ldb$/), 200),
      'byte flipped in a table middle': async (s) => { const p = await lab.path(s, /\.ldb$/); await lab.flip(p, Math.floor((await lab.size(p)) / 2)); },
      'table cut to half': async (s) => { const p = await lab.path(s, /\.ldb$/); await shell(`truncate -s ${Math.floor((await lab.size(p)) / 2)} ${p}`); },
      'first half of every table zeroed': async (s) => {
        for (const f of (await lab.files(s)).filter((x) => /\.ldb$/.test(x.name))) await shell(`dd if=/dev/zero of=${s.dir}/${f.name} bs=4096 count=${Math.floor(f.size / 8192)} conv=notrunc`);
      },
      'CURRENT missing': (s) => shell(`rm ${s.dir}/CURRENT`),
      'MANIFEST missing': async (s) => shell(`rm ${await lab.path(s, /^MANIFEST/)}`),
      'directory missing': (s) => shell(`rm -rf ${s.dir}`),
    },
    /** sha256 of every file, or of the first `n` bytes of one. */
    sums: async (s) => (await shell(`cd ${s.dir} && sha256sum *`)).split('\n').sort().join('\n'),
    head: async (path, n) => createHash('sha256').update(adb('exec-out', `cat ${path}`).subarray(0, n)).digest('hex'),
    /** Cut an unfinished end off the newest log and MANIFEST; touches nothing else, and nothing when clean. */
    async repair(s) {
      const done = [];
      for (const re of [/\.log$/, /^MANIFEST/]) {
        const name = lab.newest(await lab.files(s), re);
        const to = name ? repairSize(adb('exec-out', `cat ${s.dir}/${name}`)) : null;
        if (to !== null) { await shell(`truncate -s ${to} ${s.dir}/${name}`); done.push({ name, to }); }
      }
      return done;
    },
    /** An empty log with the next number: LevelDB goes on writing in the last log only. No byte of Chromium's changed. */
    async nextLog(s) {
      const top = Math.max(...(await lab.files(s)).map((f) => Number((/(\d{6})/.exec(f.name) || [])[1] || 0)));
      await as(`touch ${s.dir}/${String(top + 1).padStart(6, '0')}.log`);
    },
    /** From the page: `mb` MB into a scratch database of the same origin, then delete it. Answers the ms. */
    // `hold`: stand still after that step (0 = opened, 1-5 = transactions, 6 = deleted), so a kill lands there.
    throwaway: (page, { mb = 5, hold = null } = {}) => page.evaluate(async ([n, holdAt]) => {
      const t0 = performance.now();
      const step = async (k) => { console.log(`dbl throwaway step ${k}.`); if (k === holdAt) await new Promise((res) => { setTimeout(res, 5000); }); };
      const db = await new Promise((res, rej) => {
        const q = indexedDB.open('dbl-scratch', 1);
        q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
      });
      const part = 'x'.repeat(60000); // over 64 KB Chromium would put it into a blob file, past the log
      await step(0);
      for (let i = 0; i < n; i++) {
        await new Promise((res, rej) => { const tx = db.transaction('s', 'readwrite'); for (let k = 0; k < 18; k++) tx.objectStore('s').put(part, i * 18 + k); tx.oncomplete = res; tx.onabort = () => rej(tx.error); });
        await step(i + 1);
      }
      const wrote = performance.now() - t0;
      db.close();
      await new Promise((res, rej) => { const q = indexedDB.deleteDatabase('dbl-scratch'); q.onsuccess = res; q.onerror = () => rej(q.error); });
      const all = Math.round(performance.now() - t0);
      await step(n + 1);
      return { wrote: Math.round(wrote), all };
    }, [mb, hold]),
    /** A pulled directory back onto the device, as the app's own files. */
    async load(s, local) {
      const tmp = '/data/local/tmp/dbl-load';
      await shell(`rm -rf ${tmp}`);
      adb('push', local, tmp);
      const names = (await shell(`ls ${tmp}`)).split(/\s+/).filter(Boolean);
      await as(`rm -rf ${s.dir}; mkdir -p ${s.dir}; cd ${s.dir}; touch ${names.join(' ')}`);
      for (const f of names) await shell(`cat ${tmp}/${f} > ${s.dir}/${f}`);
    },
    /** The phone's own reminder list, alarms, and what else outlives the database. */
    async outside() {
      const xml = await shell(`cat /data/user_de/0/${pkg}/shared_prefs/reminders.xml 2>/dev/null || true`);
      return {
        reminderRows: (xml.match(/fireAtUnix/g) || []).length,
        alarms: Number(await shell(`dumpsys alarm | grep -c 'RTC_WAKEUP.*${pkg}' || true`)),
        prefs: await shell(`ls -ln ${root}/shared_prefs`),
        localMode: await shell(`grep -c wgLocalMode ${root}/shared_prefs/shell.xml || true`),
        localStorage: await shell(`ls -ln "${root}/app_webview/Default/Local Storage/leveldb"`),
      };
    },
    /**
     * The rule of med-4kmt.13 (K3-K6) by script: the .log with the highest number, and with `manifest` the one
     * CURRENT names. Cuts only a clearly unfinished end. Answers the kind, and that every other byte stayed.
     */
    async cut(s, { manifest = false } = {}) {
      const out = {};
      const files = await lab.files(s);
      const top = files.map((f) => f.name).filter((x) => /^\d+\.log$/.test(x)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).at(-1);
      const current = manifest ? adb('exec-out', `cat ${s.dir}/CURRENT`).toString().trim() : null;
      for (const [key, name] of [['log', top], ['manifest', current]]) {
        if (!name) continue;
        const read = () => adb('exec-out', `cat ${s.dir}/${name}`);
        const old = read(); const p = parseLog(old); const to = repairSize(old); const sums = await lab.sums(s);
        const others = (x) => x.split('\n').filter((l) => !l.endsWith(name)).join('\n');
        if (to === null) { out[key] = { kind: p.bad ? 'bad' : 'clean', cut: 0, ok: sums === (await lab.sums(s)) }; continue; }
        const said = await shell(`truncate -s ${to} ${s.dir}/${name} 2>&1; sync`);
        const now = read();
        out[key] = { kind: 'unfinished', cut: old.length - to, ok: now.length === to && old.subarray(0, to).equals(now) && others(sums) === others(await lab.sums(s)), ...(said ? { said } : {}) };
      }
      return out;
    },
    // ---- a product build with the cut (LogCut.kt) ----
    /** 'cut' = as shipped. 'throw' / 'oom' = the debug hook makes it fail at once, which is also the arm without a cut. */
    useCut: (how) => as(how === 'cut' ? 'rm -f files/wgQALogCut' : `mkdir -p files; echo ${how} > files/wgQALogCut`),
    /** What the cut says about itself (K6): the only proof that it ran. `at` in seconds, the device's clock. */
    // Two files, a line each. The log's lines are answered, the last one with the MANIFEST's as `manifest` and both
    // times added up as `allMs`. A clean line replaces the last clean one, so every caller clears them before a start.
    async cutLines() {
      const xml = await shell(`cat ${root}/shared_prefs/diag.xml 2>/dev/null; true`);
      const of = (file) => [...xml.matchAll(new RegExp(`(\\d{4}-\\S+?Z) shell ${file} cut (.*?)(?=&#10;|\\n|<)`, 'g'))].map(([, at, line]) => ({
        at: Date.parse(at) / 1000, line, kind: line.split(' ')[0],
        bytes: Number(/bytes=(\d+)/.exec(line)?.[1] || 0), ms: Number(/ms=(\d+)/.exec(line)?.[1] ?? NaN),
      }));
      const logs = of('log'); const manifest = of('manifest').at(-1) || null;
      return logs.map((l, i) => (i < logs.length - 1 ? l : { ...l, manifest, allMs: l.ms + (manifest?.ms || 0) }));
    },
    /** One start, and it spoke of both files; no-folder, not-needed and the LOCK file's kinds stand for both. */
    both: (l) => l.length === 1 && (['no-folder', 'not-needed', 'no-lock', 'in-use'].includes(l[0].kind) || Boolean(l[0].manifest)),
    async linesSoon(ms = 10_000) {
      let l = [];
      for (const end = Date.now() + ms; Date.now() < end && !lab.both(l); await sleep(200)) l = await lab.cutLines();
      return l;
    },
    /** The build with the cut, or its base on master (the control)? Asked of the app itself. */
    async hasCut() {
      await lab.stop(); await lab.gone(); await lab.clearLines(); await lab.useCut('cut');
      const yes = await lab.wake(15_000).then(() => true, (e) => { if (/no line/.test(e.message)) return false; throw e; });
      await lab.stop(); await lab.gone();
      ctx.log('BUILD', yes ? 'with the cut' : 'base, no cut');
      return yes;
    },
    /** Which tries are this run's: a branch named …-2of3 takes every third one, from the second. */
    mine(i) {
      const m = /-(\d)of(\d)$/.exec(process.env.GITHUB_REF_NAME || '');
      return !m || i % Number(m[2]) === Number(m[1]) - 1;
    },
    /** The same drawn moments on both builds. */
    draws(seed) {
      let a = seed;
      return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    },
    clearLines: () => shell(`rm -f ${root}/shared_prefs/diag.xml`),
    /** The process without any WebView: App.onCreate and the receiver that sets the alarms again. */
    wakeCommand: `am broadcast --include-stopped-packages -a android.intent.action.MY_PACKAGE_REPLACED -n ${pkg}/com.example.medtracker.Notifications\\$Rearm > /dev/null`,
    /** The same through the alarm's receiver, as a due reminder does. */
    reminderCommand: `am broadcast --include-stopped-packages -n ${pkg}/com.example.medtracker.Notifications\\$Fire > /dev/null`,
    // `lone`: an error at LOCK itself is one line without the MANIFEST's.
    async wake(ms = 20_000, command = lab.wakeCommand, lone = false) {
      if (await lab.alive()) throw new Error('wake: the last process is still there');
      await shell(command);
      const l = await lab.linesSoon(lone ? 6000 : ms);
      if (lone && l.length === 1 && !l[0].manifest) return l;
      if (!l.length) throw new Error('the cut wrote no line');
      if (!lab.both(l)) throw new Error(`not one line for each file: ${JSON.stringify(l)}`);
      return l;
    },
    /** One file of the store replaced by these bytes, its owner and label kept. */
    async putFile(s, name, bytes) {
      const from = join(ctx.out, 'dbl-put');
      writeFileSync(from, bytes); adb('push', from, '/data/local/tmp/dbl-put'); rmSync(from);
      await as(`touch ${s.dir}/${name}`);
      await shell(`cat /data/local/tmp/dbl-put > ${s.dir}/${name}; rm /data/local/tmp/dbl-put; sync`);
    },
    readFile: (s, name) => adb('exec-out', `cat ${s.dir}/${name}`),
    /** The log the engine will write on next, as it is now. */
    async topLog(s) {
      const name = (await lab.files(s)).map((f) => f.name).filter((x) => /^\d+\.log$/.test(x)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).at(-1);
      return name ? adb('exec-out', `cat ${s.dir}/${name}`) : Buffer.alloc(0);
    },
    /** Entries that are gone, by where they stood in the log before the cut: { whole: [ids], 'older damage': [ids], … }. */
    causes(before, ids) { const out = {}; for (const id of ids) (out[whereIs(before, `dbl-${id}-`)] ||= []).push(id); return out; },
    /** Every file of the database folder and of its .blob folder: name, size, time and sum. Folders by name and time. */
    whole: async (s) => shell(`for f in $(find ${s.dir} ${s.dir.replace('.leveldb', '.blob')} 2>/dev/null | sort); do if [ -d $f ]; then stat -c "%n folder %y" $f; else echo "$(stat -c "%n %s %y" $f) $(sha256sum < $f)"; fi; done; true`),
    /** The app keeps no blobs today; one file in that folder, so that comparing it proves something. */
    blob: (s) => { const d = `${s.dir.replace('.leveldb', '.blob')}/1/00`; return as(`mkdir -p ${d}; echo a blob of the test > ${d}/1`); },
    /** Store and the shell's memory (has data / lost, med-4kmt.5) together: every try starts from the same place. */
    async keepAll(s, slot) { await lab.keep(s, slot); await as(`rm -rf ${root}/dbl/prefs-${slot}; cp -r ${root}/shared_prefs ${root}/dbl/prefs-${slot}`); },
    async place(s, slot, prefs = slot, noCurrent = false) { await lab.stop(); await lab.gone(); await lab.putBack(s, slot, noCurrent); await as(`rm -rf ${root}/shared_prefs; cp -r ${root}/dbl/prefs-${prefs} ${root}/shared_prefs`); },
    /** One full start, read, stopped again. After a loss the app shows its loss screen and no tab bar: no error. */
    async fullStart(s, { extras = '', wait = 3000, act = null } = {}) {
      const t = await lab.now();
      const lossOf = (l) => Boolean(l.lossLine || l.opens.some((o) => o.dataLoss === 'total'));
      let st = { seed: {}, ns: [] };
      try {
        const page = await lab.start(s, extras);
        await sleep(wait);
        if (act) await act(page, t);
        st = await lab.state(s, page);
      } catch (e) { if (!lossOf(await lab.logs(t))) throw e; }
      const loss = lossOf(await lab.logs(t));
      if (loss && lab.local) { const k = lab.local.last?.fixed === 'yes' ? 'lossAndStillThere' : 'lossAndNotThere'; lab.local[k] = (lab.local[k] || 0) + 1; }
      await lab.stop(); await lab.gone();
      return { loss, ids: Object.keys(st.seed), ns: st.ns };
    },
    /** Golden vault into an empty app store; leaves the app stopped. Again if the harness cannot attach. */
    async seedApp() {
      for (let i = 1; ; i++) {
        try { return await lab.seedOnce(); } catch (e) { if (i === 4) throw e; ctx.log('seeding again', String(e).slice(0, 120)); await sleep(5000); }
      }
    },
    async seedOnce() {
      await lab.stop();
      // The shell's memory goes with it: an app that remembers data and finds none shows the loss screen.
      await as(`rm -rf ${root}/app_webview ${root}/shared_prefs ${root}/files/wgQALogCut`);
      await ctx.launchLocal('today');
      await sleep(3000);
      await lab.stop();
      await lab.gone();
      const page = await lab.start(subjects.app);
      await sleep(4000); // boot's own writers
      const state = await lab.state(subjects.app, page);
      if (state.content < 10) throw new Error(`seeding failed: ${state.content} records`);
      await lab.stop();
      await lab.gone();
      return state;
    },
  };
  return lab;
}
