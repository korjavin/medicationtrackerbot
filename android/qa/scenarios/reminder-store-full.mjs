// The stored reminder list on a completely full disk (bd med-sph6, med-ehnp; testscenarios/android/reminders-full-phone.yaml).
// 1. A dose taken in the app: the page's new list names only another dose. The process ends and no page loads. The
//    other dose rings in a new process; the repeat of the taken one must not, nor the other a second time after a boot.
// 2. Erase (local.reset), 3. leaving an account (account.leave) and 4. switching to one (local.leave), then the process
//    ends and a boot is announced: the reminder of the vault that was left never rings, its text is not on the disk,
//    also not after the app is opened, and the disk names the vault to open next. The run's invite is never claimed.
// The lists go through the raw bridge from a document without app code, so no page sends another one.
// All checks are made before it fails: results.reminderStoreFull has them.
import { makeDisk } from '../full-disk.mjs';
import { call, expect, makePhone } from '../local-state-lib.mjs';

export const retry = false;

export default async function reminderStoreFull(ctx) {
  const { shell, pkg, sleep } = ctx;
  const phone = makePhone(ctx);
  const disk = makeDisk(ctx);
  const FILE = `/data/user_de/0/${pkg}/shared_prefs/reminders.xml`;
  const r = (ctx.results.reminderStoreFull = {
    api: await shell('getprop ro.build.version.sdk'), data: (await shell('mount | grep " /data "; true')).slice(0, 80), bad: [],
  });
  const check = (ok, what) => { ctx.log(ok ? 'ok' : 'BAD', what); if (!ok) r.bad.push(what); };
  // As Android reads it: a refused write leaves the list in the .bak and no file beside it.
  const read = (file) => shell(`cat ${file}.bak 2>/dev/null || cat ${file} 2>/dev/null; true`);
  const stored = () => read(FILE);
  if (!ctx.claimUrl) throw new Error('QA_CLAIM_URL unset (no local cloud)');
  const account = new URL(ctx.claimUrl).host;
  /** By the shell's settings on the disk (MainActivity.onCreate): the account's host, or local. */
  const opensNext = async () => {
    const xml = await read(`/data/data/${pkg}/shared_prefs/shell.xml`);
    const host = (/name="accountHost">([^<]*)</.exec(xml) || [])[1];
    return host && !/name="wgLocalMode" value="true"/.test(xml) ? host : 'local';
  };
  const inShade = async (tag) => (await shell('cmd notification list')).split('\n').map((l) => l.trim().split('|')).some((k) => k[1] === pkg && k[3] === tag);
  const rings = async (tag) => (await shell('logcat -b events -d -s notification_enqueue; true')).split('\n').filter((l) => l.includes(pkg) && l.includes(tag)).length;
  /** The settings writes the disk refused to process [pid] of the app: without one a part proves nothing. */
  const refused = async (pid) => (await shell('logcat -d; true')).split('\n')
    .filter((l) => l.trim().split(/\s+/)[2] === pid && /SharedPreferencesImpl: java\.io|FullDisk:/.test(l)).slice(-6);
  const kill = async () => {
    const pid = await shell(`pidof ${pkg}; true`);
    if (pid) await shell(`kill -9 ${pid}; true`);
    for (let i = 0; i < 20 && (await shell(`pidof ${pkg}; true`)); i++) await sleep(500);
    expect(!(await shell(`pidof ${pkg}; true`)), 'the app still runs');
    return pid;
  };
  /** What the app is told after the phone started; a boot of the emulator itself would end the full disk's setup. */
  const boot = async () => {
    await shell(`am broadcast -a android.intent.action.BOOT_COMPLETED -n '${pkg}/com.example.medtracker.Notifications$Rearm'`);
    await sleep(3000);
  };
  const past = async (at) => { while ((await phone.now()) < at) await sleep(2000); };
  const row = (tag, body, at) => ({ title: 'Med Tracker', body, tag, slotUnix: at, medIds: ['1'], actions: ['take', 'snooze'], fireAtUnix: at, url: '/?section=today' });
  const schedule = async (page, items) => {
    const res = await call(page, 'notifications.schedule', { items, openTags: items.map((i) => i.tag) });
    expect(res.ok && res.result === items.length, `schedule: ${JSON.stringify(res)}`);
  };
  const open = async () => { await phone.stop(); return phone.open(); };

  await shell('logcat -G 16M');
  await shell(`pm clear ${pkg}`);
  await phone.grant();

  await ctx.step('a taken dose: its repeat stays quiet, the other dose rings once', async () => {
    const page = await open();
    const [taken, other] = ['s:77001', 's:77002'];
    const now = await phone.now();
    const [first, repeat] = [now + 150, now + 240];
    await schedule(page, [row(other, 'QA other dose', first), row(taken, 'QA taken dose', repeat)]);
    try {
      await disk.fill();
      await disk.topUp();
      await schedule(page, [row(other, 'QA other dose', first)]);
      const pid = await kill();
      const file = await stored();
      r.taken = { leftS: first - (await phone.now()), onDisk: file.includes(taken), otherOnDisk: file.includes(other), refused: await refused(pid) };
      expect(r.taken.leftS > 0, 'invalid setup: the first dose was due before the process ended');
      expect(r.taken.refused.length, 'invalid setup: the disk took the list');
      check(!r.taken.onDisk, 'the taken dose is off the disk');
      check(r.taken.otherOnDisk, 'the other dose is on the disk');
      await past(first + 15);
      r.taken.otherRang = await rings(other);
      expect(r.taken.otherRang === 1, `the other dose rang ${r.taken.otherRang} times`);
      await kill();
      await boot();
      await past(repeat + 20);
      Object.assign(r.taken, { rang: await rings(taken), otherAfterBoot: await rings(other) });
      check(r.taken.rang === 0, 'the repeat of the taken dose stays quiet');
      check(r.taken.otherAfterBoot === 1, 'the other dose rings once');
      await ctx.shot('taken');
    } finally {
      await disk.room();
    }
  });

  /** The account's claim page; nobody claims it, so its page sends no list. */
  const toAccount = async (page) => {
    const res = await call(page, 'local.leave', { url: ctx.claimUrl });
    expect(res.ok, `invalid setup: local.leave: ${JSON.stringify(res)}`);
    await sleep(2000);
    const p = await ctx.attachPage();
    expect(p, 'no WebView page');
    await p.waitForURL((u) => u.host === account, { timeout: 60_000 });
    await p.waitForFunction(() => document.readyState === 'complete' && !!window.wgNative, null, { timeout: 60_000 });
    return p;
  };
  // [op, args, tag, does it start on the account's page, what the next start opens]
  for (const [op, args, tag, onAccount, next] of [
    ['local.reset', null, 's:77003', false, 'local'],
    ['account.leave', { then: 'local', forget: true }, 's:77004', true, 'local'],
    ['local.leave', { url: ctx.claimUrl }, 's:77005', false, account],
  ]) {
    await ctx.step(`${op}: the reminder of the vault that was left never rings`, async () => {
      let page = await open();
      if (onAccount) page = await toAccount(page);
      // The files it deletes would make the room its own writes then need.
      if (op === 'local.reset') await call(page, op, args);
      const at = (await phone.now()) + 120;
      await schedule(page, [row(tag, 'QA left behind', at)]);
      expect((await stored()).includes(tag), 'invalid setup: the list is not stored');
      try {
        await disk.fill();
        await disk.topUp();
        const res = await call(page, op, args);
        await sleep(3000);
        const pid = await kill();
        const file = await stored();
        const s = (r[op] = { answer: res.ok ? res.result : res.error, leftS: at - (await phone.now()), onDisk: file.includes(tag) || file.includes('QA left'), next: await opensNext(), refused: await refused(pid) });
        expect(res.ok, `invalid setup: ${op}: ${s.answer}`);
        expect(s.refused.length, `invalid setup: ${op}: the disk took every write`);
        expect(s.leftS > 0, 'invalid setup: due before the process ended');
        check(!s.onDisk, `${op}: nothing of it on the disk`);
        check(s.next === next, `${op}: the next start opens ${next}`);
        await boot();
        s.alarms = await phone.alarms();
        await past(at + 20);
        s.rang = await rings(tag);
        check(s.rang === 0, `${op}: it does not ring`);
        await phone.start();
        await sleep(10_000);
        check(!(await inShade(tag)), `${op}: not in the shade after a start`);
        await ctx.shot(op.replace('.', '-'));
      } finally {
        await disk.room();
      }
    });
  }
  ctx.log('REMINDER STORE FULL', JSON.stringify(r));
  expect(!r.bad.length, `failed: ${r.bad.join('; ')}`);
  r.ok = true;
}
