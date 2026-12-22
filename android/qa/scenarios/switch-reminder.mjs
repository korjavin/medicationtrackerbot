// A phone-only reminder pending, then a switch to an account (bd med-nt9p.75): the reminder of the
// vault left behind neither rings nor stays in the shade, and the account's own schedule arrives.
// 1. Control, no switch: local mode, a med due in ~2 min, the app killed → it rings.
// 2. A second med due in ~3 min, its alarm armed (dumpsys alarm) → the runner's invite → "Turn on
//    sync?" → the claim page. move.stash is answered in the page, so the account never gets the
//    phone's meds. The phone waits there, unclaimed, past the due time: no page schedules anything
//    yet, so only the shell's Notifications.clear on the switch keeps the old alarm from firing.
//    Nothing posted, no alarm armed, the control's notification gone.
// 3. Claimed: a med added on the account rings.
// Claims the run's one invite: not in `all`, no retry. results.switchReminder has the checks.
import { claimAccount, waitForVault } from './smoke.mjs';
import { setLockscreen, addDueMed, killApp, waitNotification } from './reminders-offline.mjs';

export const retry = false;

export default async function switchReminder(ctx) {
  const { shell, pkg, sleep, LOCAL_ORIGIN } = ctx;
  const r = (ctx.results.switchReminder = {});
  if (!ctx.claimUrl) throw new Error('QA_CLAIM_URL unset (no local cloud)');
  const claim = new URL(ctx.claimUrl);
  const invite = `medtracker://i/${claim.host.split('.')[0]}#${/claim=([0-9a-f]+)/.exec(claim.hash)[1]}`;
  /** The app's pending alarm times, ms. */
  const alarms = async () => (await shell(`dumpsys alarm | grep "Alarm{.* origWhen .* ${pkg}}"`).catch(() => ''))
    .split('\n').map((l) => Number((l.match(/origWhen (\d+)/) || [])[1])).filter(Boolean);
  /** The app's notifications in the shade now (dumpsys also keeps removed ones). */
  const inShade = async () => (await shell('cmd notification list')).split('\n').filter((l) => l.split('|')[1] === pkg).length;
  const nowS = async () => Number(await shell('date +%s'));
  const shadeShot = async (name) => {
    await shell('cmd statusbar expand-notifications');
    await sleep(1500);
    await ctx.shot(name);
    await shell('cmd statusbar collapse');
  };

  await shell(`pm clear ${pkg}`);
  await shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`);
  await shell(`appops set ${pkg} SCHEDULE_EXACT_ALARM allow`);
  await shell('svc power stayon true');

  let page;
  await ctx.step('control, no switch: a phone-only reminder rings with the app killed', async () => {
    page = await ctx.launchLocal('today', { softAuthn: true });
    await page.goto(`${LOCAL_ORIGIN}/`, { waitUntil: 'load' }); // the real clock: ?qa=today pins it to 23:00
    await ctx.waitLocalReady(page);
    await setLockscreen(page, 'detailed');
    const med = await addDueMed(ctx, page, (r.control = {}));
    await killApp(ctx);
    await waitNotification(ctx, med, med.name, r.control);
    r.control.inShade = await inShade();
    if (!r.control.inShade) throw new Error('the control posted but the shade lists nothing');
    await shadeShot('shade-control');
  });

  const old = (r.pending = {});
  await ctx.step('a second phone-only reminder is armed, then the invite opens "Turn on sync?"', async () => {
    // Not a coldStart: am force-stop would drop the alarms and the notification itself. Clear-task,
    // or the killed activity comes back with its first intent (the ?qa=today scene, its pinned clock).
    ctx.log('reopen the app');
    await shell(`am start -W --activity-clear-task -n ${pkg}/com.example.medtracker.MainActivity --ez qaSoftAuthn true`);
    page = await ctx.attachPage();
    if (!page) throw new Error('no WebView page');
    await ctx.waitLocalReady(page);
    if (await page.evaluate(() => !!window.Date.wgQAPinned)) throw new Error('the page clock is pinned');
    ctx.log('add the second med');
    await addDueMed(ctx, page, old, 150_000); // past the switch below (~30 s on the CI emulator)
    ctx.log('deliver the invite', old.hhmm);
    await shell(`am start -W -a android.intent.action.VIEW -d '${invite}'`);
    await sleep(2000);
    page = await ctx.attachPage();
    if (!page) throw new Error('no WebView page');
    await ctx.waitLocalReady(page);
    await page.locator('#invite-sync-sheet').waitFor({ state: 'visible', timeout: 30_000 });
    old.armedBefore = await alarms();
    old.inShadeBefore = await inShade();
    const now = (await nowS()) * 1000;
    if (!old.armedBefore.some((t) => t > now && t <= old.slotUnix * 1000)) throw new Error(`no alarm armed for ${old.hhmm}: ${old.armedBefore}`);
    if (!old.inShadeBefore) throw new Error('the control notification left the shade before the switch');
  });

  await ctx.step('switch to the account → the claim page, before the old reminder is due', async () => {
    await page.evaluate(() => {
      const n = window.LocalNotifications.__native;
      const call = n.call.bind(n);
      n.call = (op, args) => (op === 'move.stash' ? Promise.resolve(true) : call(op, args));
    });
    await page.click('#invite-sync-sheet [data-invite-action="turn-on-sync"]');
    await sleep(2000);
    page = await ctx.attachPage();
    if (!page) throw new Error('no WebView page');
    await page.waitForURL(/\/unlock/, { timeout: 60_000 });
    await page.locator('#create-passkey').waitFor({ timeout: 30_000 });
    old.switchedEarlyS = old.slotUnix - (await nowS());
    if (old.switchedEarlyS <= 0) throw new Error(`the switch finished ${-old.switchedEarlyS} s after ${old.hhmm}: nothing was pending`);
  });

  await ctx.step('past its due time the old reminder has not rung; the phone holds nothing of that vault', async () => {
    old.armedAfter = await alarms();
    old.inShadeAfter = await inShade();
    while ((await nowS()) < old.slotUnix + 60) await sleep(5000);
    old.inShadePastDue = await inShade();
    old.postedLines = Number(await shell(`dumpsys notification --noredact | grep -c "${old.name}"`).catch(() => '0')) || 0;
    await shadeShot('shade-past-due');
    const bad = [];
    if (old.postedLines) bad.push(`"${old.name}" rang (${old.postedLines} dumpsys lines)`);
    if (old.armedAfter.some((t) => t <= old.slotUnix * 1000)) bad.push(`an alarm stayed armed after the switch: ${old.armedAfter}`);
    if (old.inShadeAfter || old.inShadePastDue) bad.push(`${old.inShadeAfter} / ${old.inShadePastDue} notifications in the shade after the switch`);
    if (bad.length) throw new Error(bad.join('; '));
  });

  await ctx.shot('claim-page');
  await claimAccount(ctx, page);
  await ctx.step('the account\'s own schedule arrives: its med rings', async () => {
    const own = (r.account = {});
    page = await ctx.attachPage();
    if (!page) throw new Error('no WebView page');
    await waitForVault(page);
    own.host = new URL(page.url()).host;
    if (own.host !== claim.host) throw new Error(`on ${own.host}, not ${claim.host}`);
    await setLockscreen(page, 'detailed');
    const med = await addDueMed(ctx, page, own);
    await killApp(ctx);
    await waitNotification(ctx, med, med.name, own);
    await shadeShot('shade-account');
  });
  ctx.log('switchReminder', JSON.stringify(r, null, 2));
}
