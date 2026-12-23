// med-4kmt.1 point 8, throwaway: the same loss with an account. The database is damaged on purpose; the
// question is what is asked, what the server brings back, and what happens to an entry not sent yet.
import { makeLab } from '../db-loss-lib.mjs';
import { claimAccount, waitForVault } from './smoke.mjs';
export const retry = false; // one invite
const ROUNDS = 5; // fixed in advance

export default async function dbLossAccount(ctx) {
  const { shell, sleep, log, pkg } = ctx;
  const r = (ctx.results.dbLossAccount = { rounds: [] });
  let lab = await makeLab(ctx);
  r.webview = await shell('dumpsys webviewupdate | grep -i "current webview package"');
  let page = await ctx.step('golden vault', () => ctx.launchLocal('today'));
  const fixture = await page.evaluate(() => window.CloudVault.exportAll({ includeSecrets: false }));
  await shell(`pm clear ${pkg}`);
  lab = await makeLab(ctx);
  page = await ctx.step('claim', () => ctx.openClaim({ softAuthn: true }));
  await claimAccount(ctx, page);
  await ctx.step('import and sync', async () => {
    r.import = (await page.evaluate((json) => window.CloudVault.importAll(json), fixture)).upload;
    await page.reload({ waitUntil: 'load' });
    await waitForVault(page);
    await sleep(8000);
  });
  const host = new URL(page.url()).host;
  const acct = { name: 'acct', dir: `/data/data/${pkg}/app_webview/Default/IndexedDB/https_${host}_0.indexeddb.leveldb` };
  const start = async () => {
    await sleep(1500);
    await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity --ez qaSoftAuthn true`);
    const p = await ctx.attachPage();
    if (!p) throw new Error('no page');
    return p;
  };
  const ids = (p) => p.evaluate(async () => {
    const db = await new Promise((res, rej) => { const q = indexedDB.open('medtracker-cloud'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const all = (store) => new Promise((res, rej) => { const q = db.transaction(store).objectStore(store).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const rows = await all('records');
    const pending = (await all('pending')).length;
    db.close();
    return { ids: rows.map((x) => x.recordId), marks: rows.flatMap((x) => JSON.stringify(x).match(/dbl-\w+-\d+/g) || []), pending };
  });
  const save = (p, mark) => p.evaluate((notes) => window.apiCall('/api/bp', 'POST', { measured_at: new Date().toISOString(), systolic: 120, diastolic: 80, pulse: 60, site: 'right_arm', position: 'seated', notes }), mark);
  const radios = async (on) => {
    await shell(`cmd connectivity airplane-mode ${on ? 'disable' : 'enable'}`);
    await shell(`svc wifi ${on ? 'enable' : 'disable'}`);
    await shell(`svc data ${on ? 'enable' : 'disable'}`);
  };
  await lab.stop(); await lab.gone();
  for (let i = 0; i < ROUNDS; i++) {
    const one = { i };
    try {
      page = await start();
      await waitForVault(page);
      await save(page, `dbl-sent-${i}`);
      one.sent = await page.evaluate(async () => (await import('/js/sync.js')).flushConfirmed(window.MedTrackerCloud.ctx));
      await radios(false);
      await page.waitForFunction(() => !navigator.onLine, null, { timeout: 30_000 });
      await save(page, `dbl-unsent-${i}`);
      await sleep(2000);
      const before = await ids(page);
      one.before = { records: before.ids.length, pending: before.pending, unsentStored: before.marks.includes(`dbl-unsent-${i}`) };
      await lab.stop(); await lab.gone();
      const name = lab.newest(await lab.files(acct), /\.log$/);
      const p = `${acct.dir}/${name}`;
      await lab.flip(p, Math.floor(Number(await shell(`stat -c %s ${p}`)) / 2));
      await radios(true);
      await sleep(8000);
      const t = await lab.now();
      page = await start();
      await sleep(8000);
      one.url = new URL(page.url()).pathname;
      one.screen = await page.evaluate(() => document.body.innerText.trim().slice(0, 400));
      if (i === 0) await ctx.stableShot('after-loss');
      const button = page.locator('#unlock-button');
      if (await button.count()) { one.askedToUnlock = true; await button.click(); }
      await waitForVault(page);
      await sleep(10_000);
      const after = await ids(page);
      one.after = {
        records: after.ids.length, missing: before.ids.filter((id) => !after.ids.includes(id)).length,
        sentBack: after.marks.includes(`dbl-sent-${i}`), unsentBack: after.marks.includes(`dbl-unsent-${i}`), pending: after.pending,
      };
      if (i === 0) await ctx.stableShot('after-unlock');
      const l = await lab.logs(t);
      one.chromium = l.chromium;
      one.upgrades = l.opens.filter((o) => o.ev === 'upgrade').map((o) => [o.db, o.dataLoss, o.by?.slice(0, 120)]);
    } catch (e) { one.error = String(e?.stack || e).slice(0, 500); await ctx.shot(`error-${i}`).catch(() => {}); await radios(true); }
    await lab.stop(); await lab.gone();
    r.rounds.push(one); lab.record({ kind: 'account', ...one });
    log('account', JSON.stringify(one));
  }
}
