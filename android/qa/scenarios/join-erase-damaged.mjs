// "Join and erase" over a local database the engine can't open (bd med-4kmt.34, docs/android.md → local.erase;
// testscenarios/android/join-erase-damaged-database.yaml): everything of the local origin goes, or nothing changes. Dispatch
// alone, on API 34 (WebView 113), 35 (124), and with `webview_snapshot` (161: the database is SQLite).
// The join is armed once with the healthy app; each case then starts from that copy, damaged by hand while the app is stopped.
// 1. Every kind of damage, and none: after the erase no file, no log, state none; the app opens as new in the same process
//    and after a restart.
// 2. The database can't be moved: "erase failed", files, log and state as before; the next try goes through.
// 3. The process killed in the middle: the next start ends the erase, on the account's page and in local mode.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32c, mask } from '../leveldb-log.mjs';
import { call, expect, makePhone } from '../local-state-lib.mjs';

export const retry = false;
const HOST = 'appassets.androidplatform.net';

export default async function joinEraseDamaged(ctx) {
  const { shell, pkg, sleep, log } = ctx;
  const phone = makePhone(ctx);
  const root = `/data/data/${pkg}`;
  const idb = `${root}/app_webview/Default/IndexedDB`;
  const ownLog = `${root}/no_backup/log/${HOST}`;
  const account = new URL(ctx.claimUrl).host;
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`);
  const list = async (cmd) => (await shell(`${cmd} 2>/dev/null; true`)).split(/\s+/).filter(Boolean);
  const there = async (path) => (await list(`ls -d ${path}`)).length > 0;
  /** All that an erase must take away, whatever its name; and the same with what is in it. */
  const WHERE = `find ${idb} ${root}/no_backup -mindepth 1 \\( -path '*${HOST}*' -o -name 'wg-*' \\)`;
  // But for the blobs' folder itself, which an erase leaves empty for the backup; a file in it would be listed.
  const left = async () => (await list(WHERE)).filter((x) => x !== `${idb}/https_${HOST}_0.indexeddb.blob`);
  const sums = () => shell(`${WHERE} -type f ! -name 'LOG*' -exec md5sum {} + | sort -k 2`);
  const r = (ctx.results.joinEraseDamaged = { api: await shell('getprop ro.build.version.sdk'), rows: [] });

  let page = await phone.seed();
  r.webview = await page.evaluate(() => navigator.userAgent.match(/Chrome\/\S+/)?.[0]);
  const records = new Set(await phone.stored(page));
  expect(records.size > 0, 'no records to erase');
  await call(page, 'local.leave', { url: `https://${account}/claim#QaSlot_1-x.QaTk_2-y`, erase: true }).catch(() => {}); // the page goes away
  await sleep(6000);
  await phone.stop();
  await sleep(1000);
  await as('mkdir -p files && tar cf files/qa.tar app_webview/Default/IndexedDB shared_prefs no_backup/log');
  const sqlite = !(await there(phone.leveldb));
  const dir = sqlite ? phone.leveldb.replace('.indexeddb.leveldb', '') : phone.leveldb;
  const names = await list(`ls ${dir}`);
  const manifest = `${dir}/${names.find((n) => /^MANIFEST/.test(n))}`;
  r.engine = sqlite ? 'SQLite' : 'LevelDB';

  /** The first record of a MANIFEST begins with the comparator's name: another one, its checksum right. */
  const otherComparator = async () => {
    const x = execFileSync('adb', ['exec-out', 'run-as', pkg, 'cat', manifest], { maxBuffer: 1 << 26 });
    const at = x.indexOf('idb_cmp1');
    const end = 7 + x.readUInt16LE(4);
    expect(at > 0 && at < end && x[6] === 1, 'no comparator in the first record');
    x.write('idb_cmp2', at);
    x.writeUInt32LE(mask(crc32c(x, 6, end)), 0);
    const local = join(ctx.out, 'manifest.bin');
    writeFileSync(local, x);
    execFileSync('adb', ['push', local, '/data/local/tmp/manifest.bin']);
    await shell(`cat /data/local/tmp/manifest.bin > ${manifest}; rm /data/local/tmp/manifest.bin`);
  };
  const DAMAGE = {
    none: () => {},
    ...(sqlite ? {
      'files unreadable': () => shell(`chmod 000 ${dir}/*`),
      'first page overwritten': () => shell(`for f in ${dir}/*; do dd if=/dev/zero of=$f bs=100 count=1 conv=notrunc; done`),
    } : {
      'MANIFEST missing': () => shell(`rm ${manifest}`),
      'MANIFEST unreadable': () => shell(`chmod 000 ${manifest}`),
      'MANIFEST a folder': async () => { await shell(`rm ${manifest}`); await as(`mkdir ${manifest}`); },
      'MANIFEST with another comparator': otherComparator,
      'CURRENT names no file': () => shell(`echo xxxxxxxxxxxxxxx > ${dir}/CURRENT`),
      'CURRENT unreadable': () => shell(`chmod 000 ${dir}/CURRENT`),
      'log unreadable': () => shell(`chmod 000 ${dir}/*.log`),
      'LOCK unreadable': () => shell(`chmod 000 ${dir}/LOCK`),
    }),
    'folder unreadable': () => shell(`chmod 000 ${dir}`),
    'folder not writable': () => shell(`chmod 500 ${dir}`),
  };
  const A_DAMAGE = sqlite ? 'files unreadable' : 'MANIFEST missing';

  /** The stopped app, joined, its local records there again with this damage and the erase asked for just now. */
  const place = async (damage) => {
    await phone.stop();
    await sleep(1000);
    await shell(`rm -rf ${idb} ${root}/shared_prefs ${root}/no_backup/wg-* ${root}/no_backup/log ${root}/files/wgQALogCut`);
    await as('tar xf files/qa.tar');
    const now = Number(await shell('date +%s')) * 1000;
    await as(`sed -i "s/\\"wgJoinEraseAt\\" value=\\"[0-9]*\\"/\\"wgJoinEraseAt\\" value=\\"${now}\\"/" shared_prefs/shell.xml`);
    expect((await shell(`cat ${root}/shared_prefs/shell.xml`)).includes(`"wgJoinEraseAt" value="${now}"`), 'the erase is not armed');
    await DAMAGE[damage]();
    expect(await there(`${ownLog}/active`) && (await phone.onDisk()) === 'has-data', 'no log or state to begin with');
  };
  const joined = async () => {
    await shell(`am start -W -n ${pkg}/com.example.medtracker.MainActivity`);
    const p = await ctx.attachPage();
    expect(p, 'no account page');
    await p.waitForURL((u) => u.host === account, { timeout: 30_000 });
    await sleep(4000); // / goes on to /unlock by itself
    await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 30_000 });
    return p;
  };
  const erase = async (p) => {
    const t0 = Date.now();
    const a = await call(p, 'local.erase', { enrolled: true }, 40_000);
    return { answer: a.ok ? a.result : a.error, ms: Date.now() - t0 };
  };
  const nothingLeft = async (when) => {
    const now = await left();
    expect(!now.length && (await phone.onDisk()) === 'none', `${when}: state ${await phone.onDisk()}, left: ${now}`);
  };
  /** The app as new: its database opens, and none of the erased records is in it. */
  const asNew = async (p, when) => {
    const got = await phone.outcome(p);
    expect(got === 'app', `${when}: "${got}"`);
    const read = async () => (await phone.stored(p)).filter((x) => records.has(x)).length;
    // A first start may reload itself once.
    const back = await read().catch(async (e) => { if (!/context was destroyed/.test(e.message)) throw e; await sleep(3000); return read(); });
    expect(!back, `${when}: ${back} erased records are back`);
  };
  const toLocal = async (p) => {
    await call(p, 'account.leave', { then: 'local', forget: true }).catch(() => {});
    await sleep(3000);
    await asNew(await ctx.attachPage(), 'in the same process');
    await phone.stop();
    await asNew(await phone.open(false), 'after a restart');
  };
  // Every case is tried, so that a run without the fix shows them all.
  const failed = [];
  const run = async (name, fn) => {
    const row = { name };
    r.rows.push(row);
    try { await ctx.step(name, () => fn(row)); } catch (e) {
      row.failed = String(e?.message || e).split('\n')[0].slice(0, 600);
      failed.push(name);
      await ctx.shot(`failed-${failed.length}`).catch(() => {});
    }
    log('ROW', JSON.stringify(row));
  };

  for (const damage of Object.keys(DAMAGE)) await run(`damage: ${damage}`, async (row) => {
    await place(damage);
    page = await joined();
    Object.assign(row, await erase(page));
    expect(row.answer === true, `local.erase: ${row.answer}; state ${await phone.onDisk()}, log ${await there(`${ownLog}/active`)}`);
    await nothingLeft('after the erase');
    await toLocal(page);
  });

  for (const damage of ['none', A_DAMAGE]) await run(`the database can't be moved, damage: ${damage}`, async (row) => {
    await place(damage);
    await as('echo stay > files/wgQALogCut');
    const before = await sums();
    page = await joined();
    Object.assign(row, await erase(page));
    const after = await sums();
    expect(row.answer === 'erase failed', `local.erase: ${row.answer}`);
    expect(after === before && (await phone.onDisk()) === 'has-data', `state ${await phone.onDisk()}; before:\n${before}\nafter:\n${after}`);
    expect(!(await left()).some((x) => x.includes('/wg-')), `a mark is left: ${await left()}`);
    await as('rm files/wgQALogCut');
    row.again = (await erase(page)).answer;
    expect(row.again === true, `the next try: ${row.again}`);
    await nothingLeft('after the next try');
    await toLocal(page);
  });

  const MARK = `${root}/no_backup/wg-erasing-*`;
  const KILLS = { 'at the beginning': `[ -e ${MARK.replace('*', '1')} ]`, 'after the move': `[ ! -e ${dir} ]`, 'after the log': `[ ! -e ${ownLog} ]` };
  for (const damage of ['none', A_DAMAGE]) for (const [when, met] of Object.entries(KILLS)) for (const local of [false, true]) {
    await run(`killed ${when}, damage: ${damage}, next start ${local ? 'in local mode' : 'on the account'}`, async (row) => {
      await place(damage);
      page = await joined();
      const pid = await shell(`pidof ${pkg}`);
      // On the device, so that no round trip is between the moment and the kill. The stop: Android may start the app again.
      const kill = shell(`SECONDS=0; until ${met} || [ $SECONDS -gt 25 ]; do :; done; kill -9 ${pid}; am force-stop ${pkg}; echo $SECONDS s; ls -d ${MARK} 2>/dev/null; true`);
      await sleep(500);
      call(page, 'local.erase', { enrolled: true }).catch(() => {});
      row.kill = (await kill).replace(/\s+/g, ' ');
      row.left = (await left()).length;
      row.state = await phone.onDisk();
      // The last moment is short: the erase may have ended before the kill, and then nothing may be left either.
      expect(when === 'after the log' || row.kill.includes('wg-erasing-'), `not in the middle: ${row.kill}`);
      if (local) await asNew(await phone.open(false), 'the next start');
      else page = await joined();
      for (const end = Date.now() + 40_000; Date.now() < end && (await there(MARK)); await sleep(500));
      if (local) {
        expect(!(await there(MARK)) && !(await left()).some((x) => x.includes('/wg-')), `after the next start: ${await left()}`);
      } else {
        await nothingLeft('after the next start');
        await toLocal(page);
      }
    });
  }
  await shell(`pm clear ${pkg}`);
  expect(!failed.length, `failed: ${failed.join(' | ')}`);
}
