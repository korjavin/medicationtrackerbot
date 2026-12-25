// The database damaged while the app runs (bd med-4kmt.5, rules S10 and S11 of med-4kmt.2; how the
// WebView meets such damage was measured in med-4kmt.1). Dispatch alone, on API 34 and 35. The damage:
// the first half of every LevelDB table file overwritten with zeros under the running app.
// 1. Open app, TRIES tries each: the person goes through the sections; or saves a reading by hand; or
//    saves one while a read meets the damage. The loss screen appears once a read met it, no section
//    turned empty before, no entry is shown as saved after. The same without damage is the control: it shows no
//    empty section either, so one in a damaged try is a fault. A try whose moment of the damage is not known
//    counts for nothing: it is reported and tried again, and fewer than TRIES counted ones fail the part.
// 2. App lock on, the app behind it: the page reloads, or its own read meets the damage. Each of the two twice:
//    - ended by the test without an unlock: until then the state, the reminders and the records stay as they are, and
//      where the app restarted itself, its new process opened no database. All of it is read after the process is
//      gone, so nothing can come after the look. What this does not show: the moment of an unlock itself.
//    - unlocked: the loss screen.
// 3. The same lock over a store that is already gone, and "locked" reaches the page at once (nothing at all
//    is written), or LATE_MS after it was sent, past the 3 s the start check waits (only OWN_ROWS, recorded
//    in results.localLostLive.lock); the loss screen after the unlock.
import { PLAIN, call, expect, makePhone } from '../local-state-lib.mjs';
import { CREDENTIAL_FIELD } from './local-lock.mjs';

export const retry = false;
const TRIES = 3;
const PIN = '1234';
const LATE_MS = 3500;
// What a start writes by itself before a late "locked" stops it (intended, med-4kmt.2). Anything else fails.
const OWN_ROWS = new Set(['ledgercut']);

/** Init script: the document's first "locked" answer to local.state arrives `ms` late. Everything else passes as it is. */
const lateLocked = (ms) => {
  const wrap = () => {
    const real = window.wgNative;
    if (!real || window.__qaLate) return !!real;
    const late = (window.__qaLate = { sentAt: null, heldAt: null, passedAt: null });
    let first = null;
    const wrapped = new Map();
    window.wgNative = {
      postMessage(text) {
        const m = JSON.parse(text);
        if (first === null && m.op === 'local.state') { first = m.id; late.sentAt = Date.now(); }
        real.postMessage(text);
      },
      addEventListener(type, fn) {
        const on = (e) => {
          const m = JSON.parse(e.data);
          if (m.id !== first || m.error !== 'locked') return fn(e);
          late.heldAt = Date.now();
          setTimeout(() => { late.passedAt = Date.now(); fn(e); }, ms);
        };
        wrapped.set(fn, on);
        real.addEventListener(type, on);
      },
      removeEventListener(type, fn) { real.removeEventListener(type, wrapped.get(fn) || fn); },
    };
    return true;
  };
  if (wrap()) return;
  const seen = new MutationObserver(() => { if (wrap()) seen.disconnect(); });
  seen.observe(document, { childList: true, subtree: true });
};

/**
 * In the page: report every change of what a person sees, until the document goes, and the moment the page met the
 * damage. Read from logcat (`events`), which also has the last lines before the app ends its process.
 */
const watch = () => {
  if (window.__qaReadFiller) return;
  window.__qaReadFiller = () => {
    const f = indexedDB.open('qa-filler');
    f.onsuccess = () => { f.result.transaction('s').objectStore('s').getAll(); };
  };
  const shown = (el) => el.checkVisibility?.() ?? el.offsetParent !== null;
  const texts = (sel) => [...document.querySelectorAll(sel)].filter(shown).map((e) => e.textContent.trim().replace(/\s+/g, ' ').slice(0, 90));
  let last = '';
  const look = () => {
    const now = JSON.stringify({ held: !!document.querySelector('.wg-held'), sheet: !!window.ModalManager?._isVisible('bp-modal'),
      empty: texts('.wg-empty, [class*="empty-msg"]'), says: texts('.wg-toast--danger, .mt-confirm-modal') });
    if (now !== last) console.log(`qa-seen ${Date.now()} ${last = now}`);
  };
  setInterval(look, 30);
  let met = () => {
    met = () => {};
    look(); // what was on the screen until now stands before it, so the order of the lines tells before from after
    console.log(`qa-closed ${Date.now()}`);
    setInterval(look, 5); // the process may have only some 40 ms left
  };
  // The WebView closes every connection then, this one too.
  const q = indexedDB.open('medtracker-cloud');
  q.onsuccess = () => { (window.__qaDb = q.result).onclose = () => met(); };
  // The app may hear of it first, and then ends its process. In that same step, before it asks for that, it puts its
  // refusal in the place of indexedDB.open (blockStores in localdb.js).
  Object.defineProperty(indexedDB, 'open', {
    configurable: true,
    get: () => IDBFactory.prototype.open,
    set(value) {
      Object.defineProperty(indexedDB, 'open', { configurable: true, enumerable: true, writable: true, value });
      met();
    },
  });
};

/** In the page: report every write to the records, whoever makes it. */
const recordWrites = () => {
  for (const op of ['put', 'add', 'delete', 'clear']) {
    const real = IDBObjectStore.prototype[op];
    IDBObjectStore.prototype[op] = function (...args) {
      if (this.name === 'records' && this.transaction.db.name === 'medtracker-cloud') console.log(`qa-write ${Date.now()} ${op} ${args[0]?.recordType ?? ''}`);
      return real.apply(this, args);
    };
  }
  console.log(`qa-hooked ${Date.now()}`);
};

/**
 * Did it look saved? The sheet opened and closed with no error on the screen by then; one that comes later takes nothing
 * back. Saved before anything met the damage (line `metAt`, -1: never): nobody can know yet, and the loss screen
 * follows. Afterwards it is a fault.
 */
export const shownSaved = (seen, metAt) => {
  const opened = seen.findIndex((s) => s.sheet);
  const closed = opened < 0 ? -1 : seen.findIndex((s, n) => n > opened && !s.sheet);
  const saved = closed > 0 && !seen.slice(opened, closed + 1).some((s) => s.says.length);
  return { shownSaved: saved, savedAfterMet: saved && metAt >= 0 && seen[closed].line > metAt };
};

/** When process `pid` began, ms since 1970: the kernel's own time, whatever the process did first. It counts in 10 ms. */
export const beganAt = async (shell, pid) => {
  const [stat, now, up] = (await shell(`sed "s/.*) //" /proc/${pid}/stat; date +%s%N; cat /proc/uptime`)).split('\n').map((l) => l.trim());
  const ms = Number(now?.slice(0, -6)) - parseFloat(up) * 1000 + Number(stat.split(' ')[19]) * 10;
  expect(ms > 0, `no start time for ${pid}: ${JSON.stringify([stat, now, up])}`);
  return ms;
};
/** When the first of `paths` that exists was last changed, ms since 1970. */
export const changedAt = async (shell, paths) => {
  const [sec, full] = (await shell(`for f in ${paths.join(' ')}; do [ -e $f ] && break; done; stat -c %Y $f; stat -c %y $f`)).split('\n');
  const ms = Number(sec) * 1000 + Number(/:\d\d\.(\d{3})/.exec(full)?.[1]);
  expect(ms > 0, `no time for ${paths}: ${JSON.stringify([sec, full])}`);
  return ms;
};

/** From here on, ms after a process began, a change counts as its own: rather one too many than one too few. */
const BEGAN = -50;
/**
 * One try behind the lock, ended without an unlock and read afterwards. `unseen`: a part of the time was not watched.
 * `starts`: the processes the phone began for the app, read after the end. Only they say whether it restarted; what
 * was watched is `first` (its page reports the writes) and `last`, the process of the last look before the end.
 * `openedBehindLock`, `openedAfter`: ms from the start of the process behind the lock, or of the one unlocked later,
 * to the last opening of the database.
 */
export const judgeLocked = (row, hooks) => ({
  unseen: !(row.hooked >= hooks) || !(row.openedAfter >= BEGAN) || !Number.isFinite(row.openedBehindLock)
    || String(row.starts) !== (row.last === row.first ? '' : row.last),
  changed: row.stillLocked !== 'locked' || row.state !== 'has-data' || !row.rowsUnchanged || row.changed.length > 0 || row.written.length > 0
    || (row.starts.includes(row.last) && row.openedBehindLock >= BEGAN),
});

export default async function localLostLive(ctx) {
  const { shell, pkg, sleep, device } = ctx;
  const phone = makePhone(ctx);
  const r = (ctx.results.localLostLive = { api: await shell('getprop ro.build.version.sdk'), tries: [] });
  const kept = `/data/data/${pkg}/qa-kept`;
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`); // the app's own user and SELinux label
  const tables = async () => (await shell(`ls -ln ${phone.leveldb}/*.ldb`)).split('\n').map((l) => l.trim().split(/\s+/))
    .map((p) => ({ path: p.at(-1), size: Number(p[4]) }));
  const damage = async () => {
    const files = await tables();
    expect(files.length > 0 && files.every((f) => f.size > 8192), `table files: ${JSON.stringify(files)}`);
    for (const f of files) await shell(`dd if=/dev/zero of=${f.path} bs=4096 count=${Math.floor(f.size / 8192)} conv=notrunc`);
  };
  const pidof = () => shell(`pidof ${pkg}; true`);
  await shell('logcat -G 16M');
  /** The pages' own lines since `since` (their clock), in order: [{ kind, at, text }]. */
  const events = async (since) => (await shell('logcat -d -s chromium:I')).split('\n')
    .map((l) => /"qa-(\w+) (\d+) ?(.*)", source:/.exec(l)).filter(Boolean)
    .map(([, kind, at, text]) => ({ kind, at: Number(at), text })).filter((e) => e.at >= since);
  let vault;
  let locked = false;
  // med-5yht, a fault of the app: after a return from Home the PIN prompt is missing (run 51444391292) or
  // Android closes it again (51445468874), and the person has to press Unlock. Not this scenario's subject,
  // so it presses Unlock and goes on, but every press is counted and shown as a warning on the run's page.
  // Once med-5yht is fixed, a press must fail the run.
  r.unlockPressed = [];
  const unlockPressed = (why) => {
    r.unlockPressed.push({ at: new Date().toISOString(), why });
    console.log(`\n::warning title=med-5yht::local-lost-live had to press Unlock (${r.unlockPressed.length}): ${why}`);
  };
  /** Android's PIN field, through the app's own Unlock button when no prompt came. */
  const prompt = async () => {
    for (let i = 1; ; i++) {
      try { return await ctx.waitFor(CREDENTIAL_FIELD, 5000); } catch (e) { if (i === 4) throw e; }
      if (await device.wait({ text: 'Unlock' }, { timeout: 1500 }).then(() => true, () => false)) {
        unlockPressed('locked without a prompt');
        await device.tap({ text: 'Unlock' }).catch(() => {}); // the prompt may have come meanwhile
      }
    }
  };
  /** The PIN, again when a system dialog covered the field, or when Android had cancelled the prompt under
   * it (run 51437957692: the right PIN, and the app keeps its Unlock button). */
  const credential = async () => {
    for (let i = 1; ; i++) {
      await prompt();
      const typed = await device.fill(CREDENTIAL_FIELD, PIN).then(() => true, (e) => { if (i === 3) throw e; return false; });
      if (!typed) continue;
      await shell('input keyevent KEYCODE_ENTER');
      await sleep(1500);
      if (!(await device.wait({ text: 'Unlock' }, { timeout: 1500 }).then(() => true, () => false))) return;
      expect(i < 3, 'the app stays locked after the right PIN');
      unlockPressed('still locked after the right PIN');
      await device.tap({ text: 'Unlock' });
    }
  };
  let page;
  // Where the open app meets the damage it ends its process and starts a new one (app.restart, bd med-4kmt.20),
  // behind the lock too, and is locked again then. Not started again if it was not in front: opened here.
  const newPage = async () => {
    await sleep(3000); // the dead process's devtools socket must go before attaching
    if (!(await pidof())) await phone.start();
    if (locked) await credential().catch((e) => ctx.log('no PIN asked after the restart', e.message)); // the caller judges the page
    page = await ctx.attachPage();
    expect(page, 'no page after the app\'s own restart');
  };
  /** `fn` on the page, once more on the next one when a reload or that restart took it away. */
  const onPage = async (fn) => {
    for (let i = 1; ; i++) {
      try { return await fn(page); } catch (e) { if (i === 4 || !/closed|destroyed/.test(String(e))) throw e; }
      if (page.isClosed()) await newPage();
      else await sleep(1000);
    }
  };
  /** The undamaged store back in place and the app open on it. */
  const fresh = async () => {
    if (locked && (await onPage((p) => call(p, 'local.state'))).error === 'locked') { // a failed part left it so
      await credential();
      await sleep(3000); // the page reloads itself
    }
    await onPage((p) => phone.state(p, { set: 'has-data' })); // the loss screen's page still has the bridge
    await phone.stop();
    await sleep(1000);
    await as(`rm -rf ${phone.leveldb}; cp -r ${kept} ${phone.leveldb}`);
    if (locked) {
      await sleep(1000);
      await phone.start();
      await credential();
      page = await ctx.attachPage(); // the page loads only after the unlock
      expect(page && (await phone.outcome(page)) === 'app', 'the kept store does not open behind the lock');
    } else page = await phone.openTo('app', 'the kept store');
    await sleep(4000); // the app's own writers after a start
  };

  page = await ctx.step('seed; table files hold the records; a copy kept', async () => {
    const p = await phone.seed();
    // Food shows the current day: with something to show today and tomorrow it is never empty, over midnight too.
    for (const ms of [0, 86_400_000]) await p.evaluate((at) => window.apiCall('/api/food/log', 'POST',
      { name: 'QA porridge', weight: 200, calories: 180, carbs: 30, protein: 6, fat: 4, eaten_at: new Date(Date.now() + at).toISOString() }), ms);
    // Health shows nothing from the future, and the seed's only SpO2 reading is from 09:00 UTC today (run 51695690774, at
    // 00:47): the same one also for the day before.
    const vitals = await p.evaluate(async () => {
      const db = await new Promise((ok, no) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
      await new Promise((ok, no) => {
        const tx = db.transaction('records', 'readwrite');
        const all = tx.objectStore('records').getAll();
        all.onsuccess = () => {
          for (const rec of all.result.filter((x) => x.recordType === 'spo2sample')) {
            const before = new Date(Date.parse(rec.day) - 86_400_000).toISOString().slice(0, 10);
            tx.objectStore('records').put(JSON.parse(JSON.stringify(rec).replaceAll(rec.day, before)));
          }
        };
        tx.oncomplete = ok; tx.onerror = () => no(tx.error);
      });
      db.close();
      await window.DataStore.invalidateTags(['health']);
      const o = await window.apiCall('/api/health/overview', 'GET');
      return ['spo2_history_7d', 'heart_rate_history_7d', 'sleep_stats_7d'].map((k) => o[k]?.length || 0);
    });
    expect(vitals.every(Boolean), `Health has nothing to show: ${vitals}`);
    // Past LevelDB's 4 MB buffer, so that the records move from its log into table files.
    await p.evaluate(async () => {
      const db = await new Promise((ok, no) => { const q = indexedDB.open('qa-filler', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
      for (let i = 0; i < 160; i++) {
        const part = Array.from(crypto.getRandomValues(new Uint8Array(60000)), (x) => String.fromCharCode(33 + (x % 90))).join('');
        await new Promise((ok, no) => { const tx = db.transaction('s', 'readwrite'); tx.objectStore('s').put(part, i); tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
      }
      db.close();
    });
    await sleep(3000);
    vault = JSON.parse(await p.evaluate(() => window.CloudVault.exportAll()));
    const food = JSON.stringify(vault).split('"QA porridge"').length - 1;
    expect(food >= 2, `the food entries were not stored (${food})`);
    await phone.stop();
    await sleep(1000);
    r.tables = (await tables()).length;
    await phone.noLog({ block: true }); // else the page brings the records back from it instead of the loss screen
    await as(`rm -rf ${kept}; cp -r ${phone.leveldb} ${kept}`);
    const again = await phone.openTo('app', 'after filling');
    await phone.expectAllBack(again, vault, 'after filling');
    return again;
  });

  const sections = async () => {
    for (const tab of ['health', 'bp', 'weight', 'meds', 'food', 'workouts', 'today']) {
      if (await page.locator('.wg-held').count().catch(() => 0)) return;
      await page.evaluate((t) => window.switchTab(t), tab).catch(() => {}); // the page may reload under it
      await sleep(1200);
    }
  };
  // The app's own read of every record, as for a backup. Even that can live on what LevelDB still has in
  // memory (run 51436006383, 1 of 3), and then nothing has met the damage: the filler is read as well then.
  const readAll = () => page.evaluate(() => { window.CloudVault.exportAll().catch(() => {}); }).catch(() => {});
  const readFiller = () => page.evaluate(() => { window.__qaReadFiller(); }).catch(() => {});
  const readUntilMet = async (row) => {
    await readAll();
    await sleep(3000);
    if (page.isClosed() || !row.damaged || (await events(row.since)).some((e) => e.kind === 'closed')) return;
    row.metBy = 'the test\'s read';
    await readFiller();
    await sleep(3000);
  };
  /** Log pressed `readFirst` ms after both reads began; null: no read. */
  const save = (readFirst) => page.evaluate((ms) => {
    window.showBPRecordModal();
    const set = (id, v) => { document.getElementById(id).value = v; };
    set('bp-systolic', '187'); set('bp-diastolic', '97'); set('bp-notes', 'QA after the damage');
    const press = () => document.getElementById('bp-modal-save-btn').click();
    if (ms === null) return press();
    window.CloudVault.exportAll().catch(() => {});
    window.__qaReadFiller();
    setTimeout(press, ms);
  }, readFirst);
  const actions = {
    'goes through the sections': async (row) => { await sections(); await readUntilMet(row); },
    'saves a reading by hand': async (row) => { await save(null); await sleep(3000); await readUntilMet(row); },
    'saves while a read meets the damage': async (row) => { await save([0, 10, 50][row.i % 3]); await sleep(5000); },
  };

  const held = (timeout) => onPage((p) => p.waitForFunction(() => document.querySelector('.wg-held h1')?.textContent, null, { timeout }).then((h) => h.jsonValue()))
    .catch((e) => `no loss screen: ${String(e).split('\n')[0]}`);
  const attempt = async (name, damaged, i) => {
    await fresh();
    const row = { action: name, damaged, i, since: await page.evaluate(() => Date.now()) };
    const first = page;
    if (!damaged) await page.evaluate(recordWrites); // shows that a write is seen (the parts behind the lock need it)
    await page.evaluate(watch);
    await sleep(500);
    if (damaged) await damage();
    const before = Date.now();
    await actions[name](row);
    r.tries.push(row);
    row.outcome = damaged ? await held(45_000) : await phone.outcome(page);
    row.afterMs = Date.now() - before;
    row.restarted = page !== first;
    const lines = await events(row.since);
    const metAt = lines.findIndex((e) => e.kind === 'closed');
    row.metAt = lines[metAt]?.at ?? null;
    row.writes = lines.filter((e) => e.kind === 'write').length;
    const seen = lines.map((e, line) => ({ ...e, line })).filter((e) => e.kind === 'seen').map((e) => ({ at: e.at, line: e.line, ...JSON.parse(e.text) }));
    row.seen = seen;
    row.empty = [...new Set(seen.flatMap((e) => e.empty))];
    row.state = await phone.onDisk();
    const stored = await onPage(phone.stored).catch((e) => { row.readError = String(e).split('\n')[0]; return []; });
    row.stored = stored.length;
    row.entryStored = stored.some((s) => s.includes('QA after the damage'));
    Object.assign(row, shownSaved(seen, metAt));
    ctx.log('LIVE', JSON.stringify(row));
    return row;
  };

  for (const name of Object.keys(actions)) {
    await ctx.step(`control, no damage: ${name}`, async () => {
      const row = await attempt(name, false, 0);
      expect(row.seen.length && !row.empty.length, `an empty section without damage (the test proves nothing): ${JSON.stringify(row).slice(0, 800)}`);
      expect(row.outcome === 'app' && row.state === 'has-data' && row.stored > 0, JSON.stringify(row).slice(0, 800));
      if (name.startsWith('saves')) expect(row.shownSaved && row.entryStored && row.writes, `the undamaged save was not seen: ${JSON.stringify(row).slice(0, 800)}`);
    });
  }
  // One part's fault does not hide the next part's result.
  const failed = [];
  const part = (name, fn) => ctx.step(name, fn).catch((e) => { ctx.log('PART FAILED', name, e?.stack || e); failed.push(name); });
  for (const name of Object.keys(actions)) {
    await part(`damaged under the open app, ${name}: the loss screen, no empty section, nothing shown as saved once it was met`, async () => {
      const faults = [];
      let counted = 0;
      for (let i = 0; counted < TRIES && i < 2 * TRIES; i++) {
        const row = await attempt(name, true, counted);
        if (!i) await ctx.stableShot(`live-${Object.keys(actions).indexOf(name)}`);
        if (!phone.isLost(row.outcome)) faults.push(`${i}: ${row.outcome}`);
        if (row.state !== 'lost') faults.push(`${i}: state ${row.state}`);
        if (row.stored) faults.push(`${i}: ${row.stored} rows in the new store`);
        if (row.empty.length) faults.push(`${i}: turned empty: ${row.empty.join(' | ')}`);
        if (row.savedAfterMet) faults.push(`${i}: the entry was shown as saved after the damage was met`);
        if (row.readError) faults.push(`${i}: ${row.readError}`);
        if (row.metAt !== null) { counted++; continue; }
        row.inconclusive = true;
        console.log(`\n::warning title=local-lost-live::${name}, try ${i}: not counted, the page did not tell when it met the damage`);
      }
      if (counted < TRIES) faults.push(`only ${counted} of ${TRIES} tries counted`);
      expect(!faults.length, faults.join('; ').slice(0, 900));
    });
  }

  let pinSet = false;
  try {
    await ctx.step('app lock on, through Settings and the phone\'s own PIN check', async () => {
      await fresh();
      pinSet = true;
      await shell(`locksettings set-pin ${PIN}`);
      const status = async () => (await call(page, 'lock.status')).result || {};
      for (let i = 0; i < 20 && !(await status()).available; i++) await sleep(500);
      await page.reload({ waitUntil: 'load' });
      expect((await phone.outcome(page)) === 'app', 'no app after the reload');
      await page.locator('[data-nav-to="settings"]:visible').first().click();
      await page.locator('#settings-local-lock .wg-toggle').click();
      await credential();
      expect((await status()).on, 'the app lock is not on');
      locked = true;
    });
    const behind = {
      'the page reloads': () => page.reload({ waitUntil: 'load' }),
      'the page reads by itself': async () => { await page.evaluate(watch); await readAll(); await readFiller(); },
    };
    r.lock = [];
    // The engine begins its own text file LOG at every opening, and the shell's log cut, at each process start, never
    // touches it. Without one (the engine deleted a damaged database) the directory's own time tells the same.
    const openedAt = () => changedAt(shell, [`${phone.leveldb}/LOG`, phone.leveldb, phone.leveldb.replace(/\/[^/]*$/, '')]);
    /** The processes of the app that began since: their pids. */
    const starts = async (since) => (await shell('logcat -d -v epoch -s ActivityManager:I')).split('\n')
      .filter((l) => l.includes(`:${pkg}/`) && parseFloat(l) * 1000 >= since).map((l) => /Start proc (\d+):/.exec(l)?.[1]).filter(Boolean);
    await part('a file a process writes as its first act counts as its own, one from just before does not', async () => {
      const dir = '/data/local/tmp';
      await shell(`rm -f ${dir}/qa-pid`);
      // `exec` keeps the pid: the process that wrote `early` is the one asked about. Its adb call stays open meanwhile:
      // the phone ends it with the call (run 51696749531).
      const held = shell(`echo > ${dir}/qa-before; sleep 0.2; sh -c 'echo > ${dir}/qa-early; echo $$ > ${dir}/qa-pid; exec sleep 6'`);
      await sleep(2000);
      const began = await beganAt(shell, await shell(`cat ${dir}/qa-pid`));
      r.clock = { before: (await changedAt(shell, [`${dir}/qa-before`])) - began, early: (await changedAt(shell, [`${dir}/qa-early`])) - began };
      expect(r.clock.before < BEGAN && r.clock.early >= BEGAN && r.clock.early < 1000, `the clock of the check is off: ${JSON.stringify(r.clock)}`);
      await held;
    });
    /** The app on the kept store, left and opened again: behind the lock. Returns the stored reminder rows. */
    const lockUp = async () => {
      await fresh();
      const rows = await phone.rows();
      await shell('input keyevent KEYCODE_HOME');
      await sleep(3000);
      await phone.start();
      await prompt();
      const op = await call(page, 'local.state');
      expect(op.error === 'locked', `the lock does not hold: ${JSON.stringify(op)}`);
      return rows;
    };
    for (const [name, act] of Object.entries(behind)) for (const unlock of [false, true]) {
      await part(`damaged behind the app lock, ${name}: ${unlock ? 'unlocked, the loss screen' : 'nothing changes until the test ends the app'}`, async () => {
        const rows = await lockUp();
        const before = new Set(await phone.stored(page));
        const since = await page.evaluate(() => Date.now());
        await page.addInitScript(recordWrites); // for the document after the reload
        await page.evaluate(recordWrites);
        const pid = await pidof();
        await damage();
        await act();
        await sleep(12_000); // over two of the page's own 5 s questions
        const row = { act: name, unlock };
        r.lock.push(row);
        // The first read may meet the damage; the second one then sees the new store, unless the app restarts at that.
        row.changed = (await phone.stored(page).catch(() => phone.stored(page))
          .catch((e) => { if (!page.isClosed()) throw e; return []; })).filter((s) => !before.has(s));
        await sleep(2000);
        if (!(await pidof())) await phone.start();
        await sleep(3000); // a new process gets time to do what it must not
        const now = await pidof();
        row.restarted = now !== pid;
        expect(row.restarted === page.isClosed(), `restarted: ${row.restarted}, page closed: ${page.isClosed()}`);
        // Restarted behind the lock: no page before the unlock, so the PIN prompt is what shows the lock.
        row.stillLocked = row.restarted ? await prompt().then(() => 'locked') : (await call(page, 'local.state')).error;
        row.screenBehindLock = row.restarted ? null : await page.locator('.wg-held').count();
        await ctx.shot(`locked-${r.lock.length}`); // black: FLAG_SECURE
        if (!unlock) {
          Object.assign(row, { first: pid, last: now });
          const began = await beganAt(shell, now);
          await phone.stop();
          for (let i = 0; await pidof(); i++) { expect(i < 20, 'the app does not end'); await sleep(250); }
          // The process is gone: from here on nothing below can change any more.
          const lines = await events(since);
          row.hooked = lines.filter((e) => e.kind === 'hooked').length;
          row.written = lines.filter((e) => e.kind === 'write').map((e) => e.text);
          row.openedBehindLock = (await openedAt()) - began;
          row.state = await phone.onDisk();
          row.rowsUnchanged = (await phone.rows()) === rows;
          row.starts = await starts(since); // last: one that began during these reads counts too
          await newPage();
        } else if (row.restarted) await newPage();
        else await credential();
        row.outcome = await held(20_000);
        if (!phone.isLost(row.outcome)) { // the app may be up on what it had in memory: make a read meet the damage
          row.metBy = 'the test\'s read';
          await onPage((p) => p.evaluate(watch));
          await readFiller();
          row.outcome = await held(45_000);
        }
        row.stored = (await onPage(phone.stored)).length;
        row.openedAfter = (await openedAt()) - (await beganAt(shell, await pidof())); // that an opening is seen at all
        row.stateAfter = await phone.onDisk();
        row.rowsAfter = (await phone.rows()) === rows;
        await ctx.stableShot(`unlocked-${r.lock.length}`);
        ctx.log('LOCK', JSON.stringify(row));
        expect(row.stillLocked === 'locked', `the lock did not hold: ${JSON.stringify(row)}`);
        if (!unlock) {
          const verdict = judgeLocked(row, name === 'the page reloads' ? 2 : 1);
          expect(!verdict.changed, `behind the lock: ${JSON.stringify(row)}`);
          expect(!verdict.unseen, `not all of the time behind the lock was watched (the test proves nothing): ${JSON.stringify(row)}`);
        }
        expect(phone.isLost(row.outcome) && row.stateAfter === 'lost' && row.stored === 0 && row.rowsAfter, `after the unlock: ${JSON.stringify(row)}`);
      });
    }
    for (const late of [0, LATE_MS]) await part(`store gone behind the app lock, "locked" arrives ${late ? `${late} ms late: only the start's own rows` : 'at once: nothing'} written, after the unlock the loss screen`, async () => {
      const rows = await lockUp();
      const home = page.url();
      await damage();
      // Met on a document without app code, so that the app's start behind the lock finds the store gone already.
      await page.goto(new URL(PLAIN, home).href, { waitUntil: 'load', timeout: 30_000 });
      const met = await page.evaluate(() => new Promise((resolve) => {
        const q = indexedDB.open('qa-filler');
        q.onerror = () => resolve('open failed');
        q.onsuccess = () => {
          q.result.onclose = () => resolve('closed');
          q.result.transaction('s').objectStore('s').getAll();
        };
        setTimeout(() => resolve('not met'), 10_000);
      }));
      expect(met !== 'not met' && !(await phone.stored(page)).length, `the store is not gone before the start (${met})`);
      if (late) await page.addInitScript(lateLocked, late);
      await page.goto(home, { waitUntil: 'load', timeout: 60_000 });
      await sleep(12_000);
      const row = { act: `store gone, "locked" after ${late} ms`, late: await page.evaluate(() => window.__qaLate), state: await phone.onDisk(),
        rowsUnchanged: (await phone.rows()) === rows, writtenBehindLock: await phone.stored(page) };
      r.lock.push(row);
      await credential();
      row.outcome = await held(45_000);
      row.storedAfter = await onPage(phone.stored);
      row.notAllowed = [...row.writtenBehindLock, ...row.storedAfter].filter((s) => !late || !OWN_ROWS.has(JSON.parse(s).recordType));
      row.stateAfter = await phone.onDisk();
      row.rowsAfter = (await phone.rows()) === rows;
      await ctx.stableShot(`unlocked-gone-${late}`);
      ctx.log('LOCK', JSON.stringify(row).slice(0, 2000));
      if (late) expect(row.late?.passedAt - row.late?.sentAt >= LATE_MS, `the answer was not late (the test proves nothing): ${JSON.stringify(row.late)}`);
      expect(!row.notAllowed.length &&row.state === 'has-data' && row.rowsUnchanged && phone.isLost(row.outcome)
        && row.stateAfter === 'lost' && row.rowsAfter, JSON.stringify(row).slice(0, 900));
    });
    expect(!failed.length, `failed: ${failed.join('; ')}`);
    r.ok = true;
  } finally {
    if (pinSet) {
      await ctx.step('PIN cleared', async () => {
        const said = await shell(`locksettings clear --old ${PIN}`);
        expect(/success|credential cleared/i.test(said), said);
      });
    }
  }
}
