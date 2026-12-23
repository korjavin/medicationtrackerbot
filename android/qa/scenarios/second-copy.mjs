// The second copy of the local records on the emulator (bd med-4kmt.8, docs/android.md → The second
// copy): copy.put / copy.info / copy.take from the page, everything checked on disk too.
// 1. Guards, then the app's own export of the golden vault: stored, rotated, taken back unchanged,
//    also with the app in the background.
// 2. kill -9 during a put that promotes: while the temp file is written, while the promotion time is
//    stored, around the two renames. Every file is whole after it, the good copy is still there, and
//    the next put works (results.secondCopy.kills says what each kill left).
// 3. Erase everything (the page's own function), local.reset after lost (Start new's shell half), a
//    reset with puts in the queue, and Join and erase: no copy directory, no settings file.
// 4. How large a put this phone answers (measured), and a full phone.
// Not here: the loss screen's copy choice (med-4kmt.10). The backup set is local-backup's.
// Opens the run's invite, never claims it. Not in `all`: it starts with pm clear and takes ~20 min.

const PLAIN = '/qa/scenes.json';
const DIR = 'no_backup/copy';
const PREFS = 'shared_prefs/wg_local_copy.xml';
const KILLS = 10; // per phase
const MB = 1024 * 1024;

const expect = (cond, what) => { if (!cond) throw new Error(what); };

/**
 * A raw bridge round trip. args.make = [tag, chars] builds a big vault text in the page; a taken
 * vault comes back as its length and both ends, unless `whole`.
 */
const call = (page, op, args, { whole = false, timeout = 20_000 } = {}) => page.evaluate(([o, a, w, ms]) => new Promise((resolve) => {
  const b = window.wgNative;
  if (!b) return resolve({ ok: false, error: 'no bridge' });
  if (a?.make) a = { vault: `${a.make[0]}:${'x'.repeat(a.make[1])}:${a.make[0]}` };
  const id = `qa-${Math.random()}`;
  const from = Date.now();
  const on = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id !== id) return;
    b.removeEventListener('message', on);
    const v = m.result?.vault;
    if (typeof v === 'string' && !w) m.result = { length: v.length, ends: [v.slice(0, 12), v.slice(-12)] };
    resolve({ ms: Date.now() - from, ...(m.error != null ? { ok: false, error: m.error } : { ok: true, result: m.result }) });
  };
  b.addEventListener('message', on);
  b.postMessage(JSON.stringify({ op: o, args: a, id }));
  setTimeout(() => resolve({ ok: false, error: 'timeout' }), ms);
}), [op, args, whole, timeout]);

export default async function secondCopy(ctx) {
  const { shell, pkg, sleep, log, LOCAL_ORIGIN } = ctx;
  const data = `/data/data/${pkg}`;
  const r = (ctx.results.secondCopy = { api: await shell('getprop ro.build.version.sdk') });
  const files = async () => (await shell(`ls ${data}/${DIR} 2>/dev/null; true`)).split('\n').map((s) => s.trim()).filter(Boolean).sort();
  const prefs = () => shell(`cat ${data}/${PREFS} 2>/dev/null; true`);
  const stored = async () => (/name="state">([^<]*)</.exec(await shell(`cat ${data}/shared_prefs/wg_local_state.xml 2>/dev/null; true`)) || [])[1];
  /** A copy file on disk: null, its tag when it is whole, or what is wrong with it. */
  const tag = async (name) => {
    const [size, head, tail] = (await shell(`cd ${data}/${DIR} 2>/dev/null && [ -f ${name} ] && stat -c %s ${name} && head -c 4 ${name} && echo && tail -c 4 ${name}; true`)).split('\n');
    if (!size) return null;
    return Number(size) === r.killBytes && head?.[3] === ':' && tail === `:${head.slice(0, 3)}` ? head.slice(0, 3) : `broken: ${size} ${head} ${tail}`;
  };
  const nothingLeft = async (why) => {
    const dir = await shell(`ls -d ${data}/${DIR} 2>/dev/null; true`);
    expect(dir === '' && (await prefs()) === '', `${why}: left on disk: ${dir} ${await files()} ${await prefs()}`);
  };
  const plain = (p) => p.goto(LOCAL_ORIGIN + PLAIN, { waitUntil: 'load', timeout: 30_000 });
  const start = () => shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity --ez wgLocalMode true`);
  const stop = async () => { await shell(`am force-stop ${pkg}`); await sleep(1500); };
  /** The app started on the local origin's plain document: no app code answers for the shell or puts a copy. */
  const open = async () => {
    await stop();
    await start();
    return ctx.localPage(async (p) => {
      await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 60_000 });
      await plain(p);
    }, async () => { await stop(); await start(); });
  };
  const must = async (page, op, args, opts) => {
    const res = await call(page, op, args, opts);
    expect(res.ok, `${op}: ${JSON.stringify(res)}`);
    return res.result;
  };
  const refused = async (page, op, args, error) => {
    const res = await call(page, op, args);
    expect(!res.ok && res.error === error, `${op} ${JSON.stringify(args)}, not ${error}: ${JSON.stringify(res)}`);
  };
  const state = async (page, set) => expect((await must(page, 'local.state', { set })).state === set, `local.state ${set}`);
  /** Two whole copies and a promotion time. */
  const fill = async (page) => {
    await state(page, 'has-data');
    await must(page, 'copy.put', { vault: '{"qa":1}' });
    await must(page, 'copy.put', { vault: '{"qa":2}' });
    expect((await files()).join() === 'latest,older' && /promotedAt/.test(await prefs()), `not filled: ${await files()} ${await prefs()}`);
  };

  await shell(`pm clear ${pkg}`);

  let page = await ctx.step('a fresh install: the ops are listed, no copy, no put before there is data', async () => {
    const p = await open();
    const ops = await must(p, 'shell.ops');
    expect(['copy.put', 'copy.info', 'copy.take'].every((o) => ops.includes(o)), `shell.ops: ${ops}`);
    await must(p, 'local.state', { set: 'none' });
    expect(JSON.stringify(await must(p, 'copy.info')) === '{"latest":null,"older":null,"tooLarge":false}', 'copy.info');
    await refused(p, 'copy.put', { vault: '{}' }, 'no data');
    await nothingLeft('a refused put');
    await state(p, 'has-data');
    for (const args of [{}, { vault: '' }, { vault: 42 }, { vault: null }]) await refused(p, 'copy.put', args, 'invalid vault');
    for (const which of ['', 'vault', '../move/vault.json', 1]) await refused(p, 'copy.take', { which }, 'invalid which');
    await nothingLeft('invalid puts');
    return p;
  });

  page = await ctx.step('the app\'s own export: stored, rotated, taken back unchanged; from the background too', async () => {
    let p = await ctx.launchLocal('today'); // seeds the golden vault
    await state(p, 'has-data');
    const vault = await p.evaluate(() => window.CloudVault.exportAll({ includeSecrets: true }));
    r.exportChars = vault.length;
    expect(await p.evaluate(() => window.CloudVault.userContentCount()) > 0, 'nothing seeded');
    const before = Number(await shell('date +%s%3N'));
    const { at } = await must(p, 'copy.put', { vault });
    expect(at >= before - 1000 && at <= Number(await shell('date +%s%3N')), `at ${at}, asked at ${before}`);
    expect((await must(p, 'copy.take', { which: 'latest' }, { whole: true })).vault === vault, 'latest differs from what was put');
    expect((await must(p, 'copy.take', { which: 'older' })) === null, 'an older copy after one put');
    await shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    const second = await must(p, 'copy.put', { vault: `${vault} ` });
    const third = await must(p, 'copy.put', { vault: `${vault}  ` });
    const info = await must(p, 'copy.info');
    expect(info.latest.at === third.at && info.older.at === at && second.at >= at && !info.tooLarge, `info ${JSON.stringify(info)}`);
    p = await open(); // a new process reads the same
    expect(JSON.stringify(await must(p, 'copy.info')) === JSON.stringify(info), 'copy.info changed over a restart');
    expect((await must(p, 'copy.take', { which: 'older' }, { whole: true })).vault === vault, 'older is not the first put');
    expect((await must(p, 'copy.take', { which: 'latest' }, { whole: true })).vault === `${vault}  `, 'latest is not the last put');
    await state(p, 'lost');
    await refused(p, 'copy.put', { vault: '{}' }, 'no data');
    expect((await must(p, 'copy.take', { which: 'latest' }, { whole: true })).vault === `${vault}  `, 'lost cost the copy');
    return p;
  });

  await ctx.step(`kill -9 during a promoting put, ${KILLS} times in each of three phases`, async () => {
    r.killBytes = 8 * MB + 8;
    r.kills = {};
    let n = 100;
    const next = () => [String(++n), 8 * MB];
    const put = async (p, make) => must(p, 'copy.put', { make }, { timeout: 60_000 });
    await state(page, 'none');
    await state(page, 'has-data');
    await put(page, next());
    let good = next();
    r.putMs = (await call(page, 'copy.put', { make: good })).ms;
    good = good[0];
    const copy = `${data}/${DIR}`;
    // Each waits for its moment on the phone itself, then kills at once. Bounded, so none outlives its try.
    const until = (cond) => `i=0; while [ $i -lt 3000000 ] && ! ${cond}; do i=$((i+1)); done`;
    const phases = {
      temp: (i, pid) => `${until(`[ -e ${copy}/latest.tmp ]`)}; sleep ${((r.putMs / 1000) * (i / KILLS) * 0.5).toFixed(3)}; kill -9 ${pid}`,
      time: (i, pid) => `${until(`[ -e ${data}/${PREFS}.bak ]`)}; kill -9 ${pid}`,
      renames: (i, pid) => `${until(`[ ! -e ${copy}/latest ]`)}; kill -9 ${pid}`,
    };
    for (const [phase, script] of Object.entries(phases)) {
      const seen = (r.kills[phase] = { nothingChanged: 0, betweenRenames: 0, done: 0, tempLeft: 0 });
      for (let i = 0; i < KILLS; i++) {
        const what = `${phase} ${i}`;
        // A promotion is due at every try.
        await stop();
        await shell(`run-as ${pkg} sed -i 's/name="promotedAt" value="[0-9]*"/name="promotedAt" value="0"/' ${PREFS}`);
        expect(/name="promotedAt" value="0"/.test(await prefs()), `${what}: ${await prefs()}`);
        page = await open();
        const old = await tag('older');
        expect((await tag('latest')) === good && /^\d+$/.test(old), `${what}: before: ${await tag('latest')} ${old}`);
        const poor = next();
        const killer = shell(script(i, await shell(`pidof ${pkg}`)));
        await sleep(300);
        call(page, 'copy.put', { make: poor }).catch(() => {}); // its page dies with it
        await killer;
        await sleep(500);
        const [l, o, left] = [await tag('latest'), await tag('older'), await files()];
        if (left.includes('latest.tmp')) seen.tempLeft++;
        if (l === good && o === old) seen.nothingChanged++;
        else if (l === null && o === good) seen.betweenRenames++;
        else if (l === poor[0] && o === good) seen.done++;
        else throw new Error(`${what}: latest ${l}, older ${o}; before ${good}, ${old}; put ${poor[0]}`);
        page = await open();
        const info = await must(page, 'copy.info');
        expect(!!info.latest === !!l && !!info.older, `${what}: info ${JSON.stringify(info)} over ${l}, ${o}`);
        const after = next();
        await put(page, after);
        expect((await tag('latest')) === after[0] && (await tag('older')) === good, `${what}: the next put left ${await tag('latest')}, ${await tag('older')}, good was ${good}`);
        expect((await files()).join() === 'latest,older', `${what}: ${await files()}`);
        [good] = after;
      }
    }
    log('kills', JSON.stringify(r.kills));
  });

  await ctx.step('Erase everything: the page\'s own erase leaves no copy', async () => {
    const p = await ctx.launchLocal('today');
    await fill(p);
    await p.evaluate(() => { window.CloudVault.eraseDevice(); }); // ends in its own reload
    for (let i = 0; i < 30 && ((await stored()) !== 'none' || (await files()).length); i++) await sleep(1000);
    expect((await stored()) === 'none', `the state after the erase: ${await stored()}`);
    await nothingLeft('Erase everything');
    page = await open();
    expect((await stored()) === 'none', 'the state after the next start');
    await nothingLeft('the start after Erase everything');
  });

  await ctx.step('Start new\'s shell half: local.reset after lost leaves no copy, also with puts in the queue', async () => {
    await fill(page);
    await state(page, 'lost');
    expect((await files()).join() === 'latest,older', 'lost deleted a copy');
    expect((await must(page, 'local.reset')) === true, 'local.reset');
    await nothingLeft('local.reset after lost');
    await fill(page);
    // All sent before any answers; the puts are written on another thread than the reset.
    const make = ['999', 8 * MB];
    const [a, b, reset, late, info] = await Promise.all([
      call(page, 'copy.put', { make }), call(page, 'copy.put', { make }), call(page, 'local.reset'), call(page, 'copy.put', { make }), call(page, 'copy.info'),
    ]);
    r.queued = [a, b, reset, late].map((x) => (x.ok ? 'ok' : x.error));
    expect(reset.ok && !b.ok && b.error === 'no data' && !late.ok && late.error === 'no data' && (a.ok || a.error === 'no data'), `queued: ${r.queued}`);
    expect(JSON.stringify(info.result) === '{"latest":null,"older":null,"tooLarge":false}', `info: ${JSON.stringify(info)}`);
    await sleep(3000);
    await nothingLeft('a reset with puts in the queue');
  });

  await ctx.step('Join and erase: an account page has no copy op, leaving keeps the copies, the erase deletes them', async () => {
    if (!ctx.claimUrl) throw new Error('QA_CLAIM_URL unset (no local cloud)');
    const { host } = new URL(ctx.claimUrl);
    const on = async (test) => {
      await sleep(2000);
      const p = await ctx.attachPage();
      if (!p) throw new Error('no WebView page');
      await p.waitForURL(test, { timeout: 60_000 });
      await sleep(3000); // / → /unlock may still be redirecting
      return p;
    };
    await fill(page);
    await call(page, 'local.leave', { url: `https://${host}/claim#QaSlot_1-x.QaTk_2-y`, erase: true });
    let p = await on((u) => u.host === host);
    expect((await files()).join() === 'latest,older', `leaving local mode deleted a copy: ${await files()}`);
    for (const [op, args] of [['copy.put', { vault: '{}' }], ['copy.info'], ['copy.take', { which: 'latest' }]]) await refused(p, op, args, `unsupported: ${op}`);
    expect(!(await must(p, 'shell.ops')).some((o) => o.startsWith('copy.')), 'an account page lists a copy op');
    expect((await must(p, 'local.erase', { enrolled: true })) === true, 'local.erase');
    expect((await stored()) === 'none', `the state after local.erase: ${await stored()}`);
    await nothingLeft('Join and erase');
    await call(p, 'account.leave', { then: 'local', forget: true });
    p = await on((u) => u.href.startsWith(`${LOCAL_ORIGIN}/`));
    await nothingLeft('back in local mode');
    page = await open();
  });

  // Measured: the bridge hands the message over as strings, several times the vault's size on the heap.
  // Asserted: whatever happens, the copies stay and nothing claims success it did not have.
  await ctx.step('how large a put is answered; more than 64 MB is never stored', async () => {
    await fill(page);
    r.sizes = {};
    for (const mb of [8, 16, 32, 48, 63, 65]) {
      const res = await call(page, 'copy.put', { make: ['777', mb * MB] }, { timeout: 60_000 }).catch((e) => ({ ok: false, error: `page gone: ${String(e?.message).split('\n')[0]}` }));
      const alive = !!(await shell(`pidof ${pkg}; true`));
      const sizes = (await shell(`stat -c %s ${data}/${DIR}/*; true`)).split('\n').map(Number);
      r.sizes[`${mb} MB`] = { answer: res.ok ? 'ok' : res.error, ms: res.ms, alive, tooLarge: /tooLarge/.test(await prefs()) };
      expect((await files()).join() === 'latest,older', `${mb} MB: ${await files()}`);
      expect(res.ok === (Math.max(...sizes) === mb * MB + 8), `${mb} MB answered ${JSON.stringify(res)}, on disk ${sizes}`);
      if (mb > 64) expect(!res.ok, `${mb} MB was stored`);
      if (!alive || !res.ok) page = await open();
    }
    log('sizes', JSON.stringify(r.sizes));
  });

  await ctx.step('a full phone: the put fails, the copies stay, and an erase still works', async () => {
    const full = '/data/local/tmp/qa-fill';
    await state(page, 'none');
    await fill(page);
    try {
      const freeKb = Number((await shell('df -k /data | tail -1')).split(/\s+/)[3]);
      await shell(`fallocate -l ${Math.max(freeKb - 4096, 1) * 1024} ${full}; dd if=/dev/zero of=${full}.2 bs=65536 2>/dev/null; dd if=/dev/zero of=${full}.3 bs=4096 2>/dev/null; true`);
      r.fullDf = (await shell('df -k /data | tail -1')).trim();
      await refused(page, 'copy.put', { make: ['888', 8 * MB] }, 'write failed');
      expect((await files()).join() === 'latest,older', `after the failed put: ${await files()}`);
      expect((await must(page, 'copy.take', { which: 'latest' }, { whole: true })).vault === '{"qa":2}', 'the failed put changed the latest copy');
      expect((await must(page, 'local.reset')) === true, 'local.reset on a full phone');
      await nothingLeft('local.reset on a full phone');
      expect((await must(page, 'local.reset')) === true, 'local.reset over none on a full phone');
    } finally {
      await shell(`rm -f ${full} ${full}.2 ${full}.3`);
    }
    r.ok = true;
  });
}
