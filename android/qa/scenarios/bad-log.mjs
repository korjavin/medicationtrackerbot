// A damaged database is set aside before the engine can delete it (bd med-4kmt.22, docs/android.md → The cut of the
// database log; testscenarios/android/damaged-records-kept.yaml). Dispatch alone, on API 34 (WebView 113) and 35 (124).
// 1. The shapes that only look damaged (leveldb-log-cases.mjs): nothing is set aside and the engine opens every record.
//    A write refused on a full phone with only the engine's clean-ups behind it (bd med-4kmt.24, its mark "undone" too: med-4kmt.28): repaired, every record there.
//    With a save behind an unfinished end: set aside.
// 2. The move forced to fail: the start as before it, and its line.
// 3. A full phone, 12 tries with 3.5 MB and with no room: the damaged folder is complete in no_backup before any WebView,
//    the loss screen shows (without room perhaps first "can't be opened"), the line is in the diagnostics.
// 4. Start new keeps what was set aside. An erase that can't delete it says so; after a restart, in the empty app, the
//    next one from Settings deletes it.
// 5. The same with an account in between: joined with the run's invite, left again on this phone, then Erase.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeDisk } from '../full-disk.mjs';
import { backup } from './file-backup.mjs';
import { crc32c, decide, entriesBehind, mask, parseLog, repairSize } from '../leveldb-log.mjs';
import { call, expect, makePhone } from '../local-state-lib.mjs';
import { claimAccount } from './smoke.mjs';

export const retry = false;
const BLOCK = 32768;
const CASES = new URL('../../app/src/test/resources/leveldb-log/', import.meta.url);

const varint = (n, bytes = 1) => {
  const out = [];
  for (; n > 127 || out.length + 1 < bytes; n >>>= 7) out.push((n & 127) | 128);
  return Buffer.from([...out, n]);
};
/** A valid content of `n` bytes that changes nothing. `i` keeps two of them apart. */
const nothing = {
  // A write batch: number i + 1, one deletion of a database name (IndexedDB's own key format) that no one has.
  log(n, i) {
    for (let chars = n >> 1; chars > 0; chars--) for (let wide = 1; wide <= 5; wide++) {
      const name = Buffer.alloc(chars * 2);
      for (let k = 0; k < chars; k++) name.writeUInt16BE(0x100 + i, k * 2);
      const key = Buffer.concat([Buffer.from([0, 0, 0, 0, 201, 0]), varint(chars), name]);
      const x = Buffer.concat([Buffer.from([i + 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]), varint(key.length, wide), key]);
      if (x.length === n) return x;
    }
    throw new Error(`no write batch of ${n} bytes`);
  },
  // A MANIFEST edit: "previous log number 0" (tag 9) over and over, one of them in a longer spelling if n is odd.
  manifest: (n) => Buffer.concat([n % 2 ? Buffer.from([9, 0x80, 0]) : Buffer.alloc(0), Buffer.alloc((n - (n % 2) * 3), Buffer.from([9, 0]))]),
};
/**
 * The hand files' records are letters, which the engine refuses as content, whatever the shape: it would delete the
 * database for that. So every whole record, before and behind the odd piece, gets a valid content of the same length.
 */
export function valid(x, file) {
  const out = Buffer.from(x); let i = 0;
  for (let off = 0; off + 7 <= x.length;) {
    const end = off + 7 + x.readUInt16LE(off + 4);
    const intact = x[off + 6] >= 1 && x[off + 6] <= 6 && end <= x.length && mask(crc32c(x, off + 6, end)) === x.readUInt32LE(off);
    if (!intact) { off++; continue; } // behind a half piece the next one starts anywhere
    // A real write batch (the clean-ups of med-4kmt.24) stays as it is.
    const batch = file === 'log' && entriesBehind(Buffer.concat([Buffer.alloc(1), x.subarray(off, end)]), 0).length > 0;
    if (x[off + 6] === 1 && !batch) {
      nothing[file](end - off - 7, i++).copy(out, off + 7);
      out.writeUInt32LE(mask(crc32c(out, off + 6, end)), off);
    }
    off = end;
  }
  return out;
}

/** The engine's own words for why it can't open the database, since the last `logcat -c`; '' if it could. */
export const engineError = async (shell) => (await shell('logcat -d | grep "Failed to open LevelDB database" | head -n 1; true')).match(/(Corruption|IO error|NotFound|Invalid argument|Not implemented): .*/)?.[0].slice(0, 160) ?? '';

export default async function badLog(ctx) {
  const { shell, pkg, sleep } = ctx;
  const phone = makePhone(ctx);
  const disk = makeDisk(ctx);
  const r = (ctx.results.badLog = { api: await shell('getprop ro.build.version.sdk'), opened: [], tries: [] });
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`);
  const pull = (path) => execFileSync('adb', ['exec-out', 'run-as', pkg, 'cat', path], { maxBuffer: 1 << 28 });
  const blobs = phone.leveldb.replace('.leveldb', '.blob');
  const ASIDE = `/data/data/${pkg}/no_backup`;
  const aside = async () => (await shell(`ls ${ASIDE} 2>/dev/null; true`)).split(/\s+/).filter((n) => n.startsWith('wg-aside-')).sort();
  const sums = (dir) => shell(`cd ${dir} && find . -type f -exec md5sum {} + | sort -k 2`);
  const there = async (path) => (await shell(`[ -e ${path} ] && echo yes; true`)) === 'yes';

  let page = await phone.seed();
  r.webview = await page.evaluate(() => navigator.userAgent.match(/Chrome\/\S+/)?.[0]);
  const kept = await phone.stored(page);
  expect(kept.length > 0, 'no records to keep');
  await phone.stop();
  await sleep(1000);
  await as('mkdir -p files && tar cf files/qa.tar app_webview/Default/IndexedDB shared_prefs');
  const target = {
    log: (await shell(`ls ${phone.leveldb}`)).split(/\s+/).filter((n) => /^\d+\.log$/.test(n)).sort((a, b) => a - b).at(-1),
    manifest: (await shell(`cat ${phone.leveldb}/CURRENT`)).trim(),
  };
  const base = {};
  for (const file of ['log', 'manifest']) {
    const real = pull(`${phone.leveldb}/${target[file]}`);
    const x = real.subarray(0, repairSize(real) ?? real.length);
    expect(!parseLog(x).bad, `the real ${file} is bad`);
    // On to the block's end with zeros, which the reader passes over: the hand file then starts a block, as on its own.
    base[file] = Buffer.concat([x, Buffer.alloc((BLOCK - (x.length % BLOCK)) % BLOCK)]);
  }
  /** The stopped app with its records, the hand file behind the real log or MANIFEST. */
  const place = async (file, name) => {
    await phone.stop();
    await sleep(500);
    await as('rm -rf app_webview/Default/IndexedDB shared_prefs no_backup/wg-aside-* && tar xf files/qa.tar');
    await phone.noLog(); // else the page brings the records back from it instead of the loss screen
    const all = Buffer.concat([base[file], valid(readFileSync(new URL(`${name}.bin`, CASES)), file)]);
    const local = join(ctx.out, 'case.bin');
    writeFileSync(local, all);
    execFileSync('adb', ['push', local, '/data/local/tmp/case.bin']);
    await shell(`cat /data/local/tmp/case.bin | run-as ${pkg} sh -c 'cat > ${phone.leveldb}/${target[file]}'`);
    expect(pull(`${phone.leveldb}/${target[file]}`).equals(all), 'the file did not land');
    await shell('logcat -c');
    return file === 'log' ? { ...parseLog(all), ...decide(all) } : parseLog(all);
  };
  /** The word of med-4kmt.24 for a log that is almost the shape of a refused write, as the rule itself has it. */
  const almost = (p) => (p.why ? ` almost ${p.why}` : '');
  /** From the page, as Copy diagnostics has it: on a full phone the line may only be in memory. */
  const line = async (file) => ((await call(page, 'diag.read')).result ?? '').split('\n').filter((l) => l.includes(`shell ${file} cut `)).at(-1)?.replace(/^\S+ /, '') ?? 'no line';

  for (const file of ['log', 'manifest']) for (const name of ['hand-type-9-short', 'hand-length-over-block', 'hand-type-5', 'hand-A-type-5-then-half', 'hand-empty-first-then-full', 'hand-type-6', 'behind-undone']) {
    await ctx.step(`${file} ${name}: opened with every record, nothing set aside`, async () => {
      const p = await place(file, name);
      expect(!p.bad, `the rule says bad: ${p.bad?.why}`);
      page = await phone.openTo('app', name);
      const said = await line(file);
      expect(said.includes(p.tail === 'unfinished' ? ' cut cut bytes=' : ' cut clean '), said);
      const now = new Set(await phone.stored(page));
      const error = await engineError(shell);
      r.opened.push({ file, name, said, records: now.size, expected: kept.length, error });
      expect(now.size === kept.length && kept.every((x) => now.has(x)), `${now.size} records, not the ${kept.length} from before`);
      expect(!error, error);
      expect(!(await aside()).length, `set aside: ${await aside()}`);
    });
  }

  for (const name of ['refused-clean-ups', 'refused-empty-clean-up', 'refused-bare-header', 'refused-over-two-blocks', 'refused-second-part-1', 'refused-undone', 'refused-undone-last']) {
    await ctx.step(`log ${name}: repaired, opened with every record, the end kept`, async () => {
      const p = await place('log', name);
      expect(p.kind === 'repaired', `the rule says ${p.kind} ${p.why}`);
      page = await phone.openTo('app', name);
      const said = await line('log');
      expect(said.includes(` cut repaired bytes=${p.size - p.keep} cleanups=${p.cleanUps} size=${p.size} `), said);
      const now = new Set(await phone.stored(page));
      const error = await engineError(shell);
      r.opened.push({ file: 'log', name, said, records: now.size, expected: kept.length, error });
      expect(now.size === kept.length && kept.every((x) => now.has(x)) && !error, `${now.size} records, not the ${kept.length} from before; ${error}`);
      expect((await aside()).join() === 'wg-aside-1.end', `kept: ${await aside()}`);
      expect((await shell(`stat -c %s ${ASIDE}/wg-aside-1.end`)) === String(p.size - p.keep), 'the kept end has another size');
    });
  }
  for (const name of ['behind-save', 'behind-undone-split-save', 'behind-undone-last-piece']) await ctx.step(`${name}, a save behind an unfinished end: set aside`, async () => {
    const p = await place('log', name);
    expect(p.kind === 'behind', `the rule says ${p.kind}`);
    page = await phone.openTo('lost', name);
    expect(/ cut behind size=\d+ aside bytes=\d+ ms=/.test(await line('log')), await line('log'));
    expect((await aside()).join() === 'wg-aside-1.leveldb', `set aside: ${await aside()}`);
  });

  await ctx.step('the move fails: the start as before it, with its line', async () => {
    const p = await place('log', 'hand-bad-middle');
    await as('echo stay > files/wgQALogCut');
    try {
      page = await phone.openTo('lost', 'the move failed');
      expect(new RegExp(` cut bad size=\\d+${almost(p)} aside failed IOException ms=`).test(await line('log')), await line('log'));
      r.stay = await engineError(shell);
      expect(r.stay.includes('checksum mismatch'), `not the log reader's report: ${r.stay}`);
      expect(!(await aside()).length, `set aside: ${await aside()}`);
    } finally {
      await as('rm -f files/wgQALogCut');
    }
  });

  try {
    for (let i = 0; i < 12; i++) {
      const roomKb = i % 2 ? 0 : 3584;
      const file = i % 4 === 3 ? 'manifest' : 'log';
      const name = ['hand-half-then-records', 'hand-bad-middle', 'hand-first-then-full'][i % 3];
      await ctx.step(`full phone ${i + 1}, ${roomKb} KB free, ${file} ${name}: set aside whole, then the loss screen`, async () => {
        const t = { roomKb, file, name };
        r.tries.push(t);
        await disk.room();
        const p = await place(file, name);
        await as(`mkdir -p ${blobs}/1/00 && echo blob > ${blobs}/1/00/1`);
        const before = [await sums(phone.leveldb), await sums(blobs)];
        await disk.fill();
        if (roomKb) await as(`truncate -s -${roomKb}K qa-rest`);
        // Starts the process, and the cut with it, but no WebView: nothing but the shell has touched the files.
        await shell(`am broadcast --include-stopped-packages -n '${pkg}/com.example.medtracker.Notifications$Rearm'`);
        for (let k = 0; k < 40 && (await there(phone.leveldb)); k++) await sleep(250);
        expect((await aside()).join() === 'wg-aside-1.blob,wg-aside-1.leveldb', `set aside: ${await aside()}`);
        expect(!(await there(phone.leveldb)) && !(await there(blobs)), 'still in the engine\'s folder');
        const whole = async () => [await sums(`${ASIDE}/wg-aside-1.leveldb`), await sums(`${ASIDE}/wg-aside-1.blob`)].join('\n') === before.join('\n');
        // A MANIFEST alone damaged: the log before it may have lost its unfinished end; here it has none (base).
        expect(await whole(), 'not the same files as before');
        page = await phone.open(false);
        // Without room the engine can't make a new database, and the page then restarts the app (bd med-4kmt.20).
        for (t.restarts = 0; !t.first; t.restarts++) {
          t.first = await phone.outcome(page).catch((e) => { if (t.restarts > 3 || !/closed|destroyed/.test(e.message)) throw e; });
          if (t.first) break;
          await sleep(3000);
          page = await ctx.attachPage();
          expect(page, 'no page after the restart');
        }
        t.line = await line(file);
        // The process that wrote it may be gone, and on a disk without room it was never stored.
        if (roomKb || !t.restarts) expect(new RegExp(` cut bad size=\\d+${almost(p)} aside bytes=\\d+ ms=\\d+$`).test(t.line), t.line);
        if (!phone.isLost(t.first)) {
          expect(!roomKb && /can.t be opened/.test(t.first), `"${t.first}" instead of the loss screen`);
          await disk.room();
          await phone.stop();
          page = await phone.openTo('lost', 'with room again');
        }
        expect(await whole(), 'the page or the engine changed what was set aside');
        ctx.log('BAD LOG', JSON.stringify(t));
      });
    }
    await disk.room();

    const startNew = async () => {
      await page.locator('.wg-held button', { hasText: 'Start new' }).click();
      const again = page.waitForEvent('framenavigated', { timeout: 60_000 });
      await page.locator('.mt-confirm-modal__confirm').click();
      await again;
      await phone.waitDisk('none');
    };
    await ctx.step('Start new keeps it', async () => {
      await startNew();
      expect((await aside()).length === 2, `after Start new: ${await aside()}`);
    });

    /** As the person gets there in the empty app: past the first run, Settings, Backup, Erase. */
    const eraseFromSettings = async () => {
      const skip = page.locator('[data-firstrun-action="skip-all"]');
      await skip.waitFor({ state: 'visible', timeout: 60_000 });
      await skip.click();
      await page.waitForFunction(() => !document.getElementById('wg-firstrun-overlay') || !!document.querySelector('[data-firstrun-action="not-now"]'), null, { timeout: 15_000 });
      const notNow = page.locator('[data-firstrun-action="not-now"]');
      if (await notNow.isVisible()) await notNow.click();
      await page.locator('#wg-firstrun-overlay').waitFor({ state: 'hidden' });
      await backup(page);
      await page.click('#importexport-local-erase-btn');
      await page.locator('.mt-confirm-modal__input').fill('ERASE');
      await page.click('.mt-confirm-modal__confirm');
    };
    await ctx.step('an erase that cannot delete it says so', async () => {
      await phone.stop();
      await as('chmod 500 no_backup/wg-aside-1.leveldb'); // nothing can be deleted from it
      page = await phone.openTo('app', 'after Start new');
      await eraseFromSettings();
      const error = page.locator('#importexport-local-erase-error');
      await error.waitFor({ state: 'visible', timeout: 60_000 });
      r.eraseError = await error.textContent();
      await ctx.shot('erase-not-finished');
      expect(r.eraseError === 'The erase did not finish: some of your data may still be on this phone. If the phone is full, free up some space. Try again.', r.eraseError);
      expect((await aside()).includes('wg-aside-1.leveldb'), 'the folder is gone (the test proves nothing)');
    });
    await ctx.step('closed and opened again: the empty app, and Settings → Erase deletes it', async () => {
      await phone.stop();
      await as('chmod 700 no_backup/wg-aside-1.leveldb');
      page = await phone.openTo('app', 'after the erase that did not finish');
      expect((await aside()).includes('wg-aside-1.leveldb'), 'a start deleted it');
      const again = page.waitForEvent('load', { timeout: 120_000 }); // the reload that ends the erase; Settings itself navigates too
      await eraseFromSettings();
      await again;
      expect((await phone.outcome(page)) === 'app', 'no app after the erase');
      expect(!(await aside()).length, `after the erase: ${await aside()}`);
    });
    await ctx.step('with an account in between: joined, left on this phone, then Settings → Erase deletes it', async () => {
      const set = async (when) => expect((await aside()).join() === 'wg-aside-1.end,wg-aside-1.leveldb', `${when}: ${await aside()}`);
      await place('log', 'hand-bad-middle');
      await as('echo end > no_backup/wg-aside-1.end'); // as a repair leaves it
      page = await phone.openTo('lost', 'damaged again');
      await startNew();
      await phone.stop();
      page = await ctx.launchLocal(null, { softAuthn: true });
      await call(page, 'local.leave', { url: ctx.claimUrl }).catch(() => {});
      await sleep(3000);
      page = await ctx.attachPage();
      await page.locator('#create-passkey').waitFor({ timeout: 60_000 });
      await sleep(3000);
      await claimAccount(ctx, page);
      await set('in the account');
      await call(page, 'account.leave', { then: 'local' }).catch(() => {});
      await sleep(3000);
      page = await ctx.attachPage();
      expect((await phone.outcome(page)) === 'app', 'no app after leaving the account');
      await set('after leaving it');
      const again = page.waitForEvent('load', { timeout: 120_000 });
      await eraseFromSettings();
      await again;
      expect((await phone.outcome(page)) === 'app', 'no app after the erase');
      expect(!(await aside()).length, `after the erase: ${await aside()}`);
      r.account = true;
    });
  } finally {
    await disk.room();
  }
  await shell(`rm -f /data/local/tmp/case.bin; pm clear ${pkg}`);
}
