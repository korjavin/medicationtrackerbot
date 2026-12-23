// The app closed around the end of the loss screen's Restore (bd med-4kmt.5, rule S12 of med-4kmt.2).
// Dispatch alone, on API 34 and 35. Every try: database deleted, loss screen, Restore through the
// button and Android's picker, am force-stop, next start.
// 1. AFTER tries stop the app as soon as the page reloads, which is what Restore does when it is done:
//    the next start must open the app with every record.
// 2. SWEEP tries stop it at set times around that moment. Restored whole or not at all: the app with
//    every record, or the loss screen over an empty store.
import { expect, makePhone, median } from '../local-state-lib.mjs';

export const retry = false;
const AFTER = 10;
const SWEEP = 10;

export default async function localLostRestore(ctx) {
  const { shell, sleep } = ctx;
  const phone = makePhone(ctx);
  const r = (ctx.results.localLostRestore = { api: await shell('getprop ro.build.version.sdk'), after: [], sweep: [] });
  let file;
  try {
    let page = await ctx.step('seed and save the backup file', async () => {
      const p = await phone.seed();
      file = await phone.saveBackup(p);
      return p;
    });
    let lost = false;
    /** One restore; `stopNow({ tappedAt, reloaded })` says when to stop. Returns what was found then and at the next start. */
    const round = async (stopNow) => {
      await phone.stop();
      if (!lost) await phone.lose();
      page = await phone.openTo('lost', 'before the restore');
      const t = await phone.restore(page, file.name);
      await stopNow(t);
      const from = Date.now();
      await phone.stop();
      const row = { stopMs: Date.now() - from, stoppedMs: Date.now() - t.tappedAt, state: await phone.onDisk() };
      page = await phone.open(false);
      const got = await phone.outcome(page);
      row.next = got;
      lost = phone.isLost(got);
      if (got === 'app') {
        const d = await phone.compare(page, file.vault);
        Object.assign(row, { records: d.records, missing: d.missing, extra: d.extra });
        await phone.waitDisk('has-data');
      } else row.stored = (await phone.stored(page)).length;
      return row;
    };

    await ctx.step(`stopped as soon as Restore finished, ${AFTER} tries: the next start opens with every record`, async () => {
      const took = [];
      for (let i = 0; i < AFTER; i++) {
        const row = await round(async ({ tappedAt, reloaded }) => { await reloaded; took.push(Date.now() - tappedAt); });
        r.after.push(row);
        expect(row.next === 'app' && row.records > 0 && !row.missing.length, `try ${i}: ${JSON.stringify(row).slice(0, 600)}`);
      }
      r.restoreMs = { median: median(took), all: took };
    });

    await ctx.step(`stopped at set times around the end, ${SWEEP} tries: all records or the loss screen, never a part`, async () => {
      for (let i = 0; i < SWEEP; i++) {
        const at = Math.max(0, r.restoreMs.median + (i - SWEEP * 0.7) * 100); // the stop itself takes ~100 ms
        const row = await round(async ({ tappedAt }) => { await sleep(Math.max(0, tappedAt + at - Date.now())); });
        r.sweep.push({ at, ...row });
        const whole = row.next === 'app' && row.records > 0 && !row.missing.length;
        expect(whole || (lost && row.stored === 0), `try ${i}: ${JSON.stringify(row).slice(0, 600)}`);
      }
    });
    r.ok = true;
  } finally {
    if (file) await shell(`rm -f /sdcard/Download/${file.name}`);
  }
}
