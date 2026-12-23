// med-4kmt.1, throwaway: damage the database on purpose, then see what the test reports, what Chromium
// tells the page (dataLoss, dataLossMessage, which opener), what the person sees, and whether that
// report survives a start that is killed. Findings, never failures.
import { makeLab } from '../db-loss-lib.mjs';
export const retry = false;
const INTERRUPTED = 8; // tries per kill point, fixed in advance

export default async function dbLossProof(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossProof = { cases: [], interrupted: [], errors: [] });
  const lab = await makeLab(ctx);
  const { app, bare } = lab.subjects;
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  const guard = async (name, fn) => {
    try { await fn(); } catch (e) { r.errors.push({ name, error: String(e?.stack || e).slice(0, 600) }); log('CASE ERROR', name, e?.stack || e); await lab.stop(); await lab.gone(); }
  };

  // Healthy copies: "logs" as seeded, "tables" with more than LevelDB's 4 MB buffer written, so table files exist.
  const base = {};
  await ctx.step('seed the app and the empty page', async () => {
    base.app = await lab.seedApp();
    await lab.keep(app, 'logs');
    let page = await lab.start(app);
    await page.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const q = indexedDB.open('dbl-filler', 1);
        q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
      });
      for (let i = 0; i < 160; i++) {
        const part = Array.from(crypto.getRandomValues(new Uint8Array(60000)), (x) => String.fromCharCode(33 + (x % 90))).join('');
        await new Promise((res, rej) => { const tx = db.transaction('s', 'readwrite'); tx.objectStore('s').put(part, i); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      }
      db.close();
    });
    await sleep(3000);
    await lab.stop(); await lab.gone();
    await lab.keep(app, 'tables');
    page = await lab.start(bare);
    for (let n = 0; n < 200; n++) await page.evaluate((x) => window.bare.save(x), n);
    await lab.stop(); await lab.gone();
    await lab.keep(bare, 'logs');
    page = await lab.start(bare);
    await page.evaluate(() => window.bare.fill(8));
    await sleep(3000);
    await lab.stop(); await lab.gone();
    await lab.keep(bare, 'tables');
    r.healthy = { app: await lab.inspect(app), bare: await lab.inspect(bare), outside: await lab.outside() };
    log('healthy', JSON.stringify(r.healthy));
  });

  const path = async (s, re) => {
    const name = lab.newest(await lab.files(s), re);
    if (!name) throw new Error(`no file ${re}`);
    return `${s.dir}/${name}`;
  };
  const size = async (p) => Number(await shell(`stat -c %s ${p}`));
  const cutLast = async (s) => {
    const { log: l } = await lab.inspect(s);
    await shell(`truncate -s ${l.last.off + 7 + Math.floor(l.last.len / 2)} ${s.dir}/${l.name}`);
  };
  const LOG = /\.log$/;
  const LDB = /\.ldb$/;
  const cases = [
    ['untouched', 'logs', async () => {}],
    ['byte flipped in the log', 'logs', async (s) => { const p = await path(s, LOG); await lab.flip(p, Math.floor((await size(p)) / 2)); }],
    ['log cut to half', 'logs', async (s) => { const p = await path(s, LOG); await shell(`truncate -s ${Math.floor((await size(p)) / 2)} ${p}`); }],
    ['byte flipped at a table start', 'tables', async (s) => lab.flip(await path(s, LDB), 200)],
    ['byte flipped in a table middle', 'tables', async (s) => { const p = await path(s, LDB); await lab.flip(p, Math.floor((await size(p)) / 2)); }],
    ['table cut to half', 'tables', async (s) => { const p = await path(s, LDB); await shell(`truncate -s ${Math.floor((await size(p)) / 2)} ${p}`); }],
    ['CURRENT missing', 'logs', async (s) => shell(`rm ${s.dir}/CURRENT`)],
    ['MANIFEST missing', 'logs', async (s) => shell(`rm ${await path(s, /^MANIFEST/)}`)],
    ['directory missing', 'logs', async (s) => shell(`rm -rf ${s.dir}`)],
  ];
  const look = async (s, name) => {
    const t = await lab.now();
    const page = await lab.start(s);
    await sleep(3000);
    const l = await lab.logs(t);
    const st = await lab.state(s, page);
    const one = {
      opens: l.opens.map((o) => ({ n: o.n, db: o.db, ev: o.ev, old: o.old, dataLoss: o.dataLoss, msg: o.dataLossMessage, by: o.by })),
      chromium: l.chromium,
      records: s.name === 'app' ? Object.keys(st.seed).length : st.ns.length,
      content: st.content, firstRun: st.firstRun, failed: st.failed,
    };
    if (s.name === 'app') one.missing = Object.keys(base.app.seed).filter((id) => !(id in st.seed)).length;
    if (name) await ctx.stableShot(name);
    return { page, one };
  };
  const twice = async (s, name, rec, shots) => {
    const first = await look(s, shots && `${name.replaceAll(' ', '-')}-first`);
    rec.first = first.one;
    if (shots) {
      rec.outsideAfterFirst = await lab.outside();
      const skip = first.page.locator('[data-firstrun-action="skip-all"]');
      if (await skip.count()) { await skip.first().click(); await ctx.stableShot(`${name.replaceAll(' ', '-')}-next`); }
    }
    await lab.stop(); await lab.gone();
    rec.second = (await look(s)).one;
    await lab.stop(); await lab.gone();
    r.cases.push(rec); lab.record(rec);
    log('case', JSON.stringify(rec));
  };

  for (const s of [app, bare]) {
    for (const [name, slot, damage] of cases) {
      await guard(`${s.name}: ${name}`, async () => {
        await lab.putBack(s, slot);
        const rec = { subject: s.name, name };
        await damage(s);
        rec.disk = await lab.inspect(s).catch((e) => String(e).slice(0, 200));
        if (/flipped in the log/.test(name)) { await lab.keep(s, 'damaged'); lab.pull(s, 'damaged', `${s.name}-byte-flipped-in-log`); }
        if (s.name === 'app') rec.outsideBefore = await lab.outside();
        await twice(s, name, rec, s.name === 'app' && /flipped in the log/.test(name));
      });
    }
    // The suspected natural route: half a record at the end → a start that writes → stop → next start.
    // Then the same with log reuse off (Chromium's fix; a low-end device has it off on 113 and 124 too).
    for (const lowEnd of [false, true]) {
      await guard(`${s.name}: half record, lowEnd ${lowEnd}`, async () => {
        const flags = (await shell('cat /data/local/tmp/webview-command-line')).replace(' --enable-low-end-device-mode', '');
        await shell(`echo '${flags}${lowEnd ? ' --enable-low-end-device-mode' : ''}' > /data/local/tmp/webview-command-line`);
        await lab.putBack(s, 'logs');
        const rec = { subject: s.name, name: `half record at the end, then a start that writes${lowEnd ? ' (log reuse off)' : ''}` };
        await cutLast(s);
        rec.disk = await lab.inspect(s);
        const t = await lab.now();
        const { page, one } = await look(s);
        rec.between = one;
        await lab.saveByHand(s, page, 5001);
        await lab.waitSaved(t, 5001);
        await sleep(1000);
        await lab.stop(); await lab.gone();
        rec.diskBeforeLoss = await lab.inspect(s);
        await lab.keep(s, 'damaged'); lab.pull(s, 'damaged', `${s.name}-half-record-chain${lowEnd ? '-lowend' : ''}`);
        await twice(s, `half record ${lowEnd}`, rec, s.name === 'app' && !lowEnd);
        await shell(`echo '${flags}' > /data/local/tmp/webview-command-line`);
      });
    }
  }

  // Does the report survive a killed start? The flipped log again, the process shot from its own log line.
  await guard('prepare interrupted', async () => {
    await lab.putBack(app, 'logs');
    const p = await path(app, LOG);
    await lab.flip(p, Math.floor((await size(p)) / 2));
    await lab.keep(app, 'flipped');
  });
  const points = {
    'at the failed open, before the delete': '*"Failed to open LevelDB"*',
    'at the delete line': '*"corrupted (and deleted)"*',
    'at the first upgrade event': '*"dbl open"*upgrade*',
    'at the app database upgrade event': '*"dbl open"*medtracker-cloud*upgrade*',
  };
  for (let i = 0; i < INTERRUPTED; i++) {
    for (const [point, pattern] of Object.entries(points)) {
      await guard(`interrupted ${point} ${i}`, async () => {
        await lab.putBack(app, 'flipped');
        const before = await lab.inspect(app);
        const t = await lab.now();
        await sleep(1200);
        const out = await shell(`(${lab.onLine(pattern, 'kill -9 $pid')}) & sleep 0.7; am start -n ${pkg}/${app.activity} >/dev/null; wait`);
        await sleep(300);
        const hit = /HIT/.test(out);
        // am may have restarted the activity already: end that one too, and say so.
        const revived = Boolean(await lab.alive());
        await lab.stop(); await lab.gone();
        const l = await lab.logs(t);
        const ev = (e, db) => l.opens.some((o) => o.ev === e && (!db || o.db === db));
        const rec = {
          point, i, hit, revived,
          deleteLogged: l.chromium.some((x) => /corrupted \(and deleted\)/.test(x)),
          upgradeSeen: ev('upgrade'), appUpgradeSeen: ev('upgrade', 'medtracker-cloud'),
          anyOpenDone: ev('success'), appOpenDone: ev('success', 'medtracker-cloud'),
          chromium: l.chromium, opens: l.opens.map((o) => [o.db, o.ev, o.dataLoss]),
          filesBefore: before.files, filesAfter: (await lab.inspect(app).catch((e) => ({ files: String(e).slice(0, 80) }))).files,
        };
        rec.next = (await look(app)).one;
        await lab.stop(); await lab.gone();
        r.interrupted.push(rec); lab.record({ kind: 'interrupted', ...rec });
        log('interrupted', JSON.stringify({ point, i, hit, revived, deleteLogged: rec.deleteLogged, upgradeSeen: rec.upgradeSeen, anyOpenDone: rec.anyOpenDone, appOpenDone: rec.appOpenDone, next: rec.next.opens.filter((o) => o.ev === 'upgrade').map((o) => [o.db, o.dataLoss, o.msg]) }));
      });
    }
  }
}
