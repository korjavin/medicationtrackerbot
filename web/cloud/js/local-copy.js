// Local mode's second copy of the records (bd med-4kmt.9). A WebView can delete
// its damaged database, and not at once: the start after the damage still shows
// every record, the one after that has none. So the page hands the whole vault
// to the shell, which keeps it outside the WebView, at every start and again
// when the app is hidden after something was saved.
//
// The shell's half (bd med-4kmt.8, CONTRACT):
//   copy.info → { latest, older, tooLarge, max }: max = the cap, in characters.
//   copy.put { vault, load } → { at }. Refuses with "invalid vault", "too
//     large", "no data" (its stored state is not has-data), "write failed" or,
//     behind the app lock, "locked". load = one id per page load: the first put
//     it writes for a new id keeps the former copy as the older one.
//   copy.put { tooLarge: true }: the page measured the text and did not send it.
//   copy.take { which } → { vault } or null: no such file.
// It deletes the copies when the state becomes none. A shell without copy.put:
// nothing here runs.
import { readAllLocalRecords } from './sync.js';
import { within, mayCopy, commitCount, onHasData, isLocked, STATE_ANSWER_MS, STORE_ANSWER_MS } from './local-state.js';
import { recordsToVault, hasUserContent } from '../../domain/vault.js';

const OP = 'copy.put';
// Past it a put counts as refused, so that a lost answer does not end the
// copies of a page that stays open for days. Written after all: harmless, the
// next put carries the same load id.
export const PUT_ANSWER_MS = 60_000;

// module-state: this page's records were too large for a copy, for the notice
// of bd med-4kmt.10.
let tooLarge = false;
export const copyTooLarge = () => tooLarge;

// Called once per page, after the start check let the app go. Never awaited by
// the start, a save or an erase, and a failure shows nothing: the next start
// writes again.
export async function keepSecondCopy({ win }) {
  tooLarge = false;
  const native = win.LocalNotifications?.__native;
  if (typeof native?.has !== 'function' || await native.has(OP).catch(() => false) !== true) return;
  // Never sent blind: no cap, no copies in this page.
  const max = (await native.call('copy.info').catch(() => null))?.max;
  if (typeof max !== 'number') return;
  const load = crypto.randomUUID();
  let copied = 0; // commitCount() of the last copy the shell confirmed
  let running = false;
  let again = false;

  // Synchronous on purpose. A good copy must never be replaced by one of a
  // store that is empty, lost, going away or being erased: with nothing awaited
  // from the guards to the call, an erase's "none" reaches the shell after the
  // put. And the text, many MB, is let go when this returns.
  const send = (records) => {
    if (!records || !mayCopy() || !hasUserContent(records)) return null;
    // The vault of the move stash (local-policy.js exportJSON) without the
    // indentation, so not a backup: no backupAt, no backup mark.
    const vault = JSON.stringify(recordsToVault(records, { now: Date.now(), includeSecrets: true }));
    if (vault.length <= max) return native.call(OP, { vault, load });
    if (!tooLarge) native.call(OP, { tooLarge: true }).catch(() => {});
    tooLarge = true;
    return null;
  };
  const putOnce = async () => {
    const at = commitCount();
    const sent = send(await within(readAllLocalRecords(), STORE_ANSWER_MS));
    if (!sent) return;
    const answer = await within(sent.then(() => 'stored', (e) => String(e?.message)), PUT_ANSWER_MS);
    if (answer === 'stored') {
      copied = at;
      tooLarge = false;
      return;
    }
    if (answer === 'too large') tooLarge = true;
    console.warn('[local] second copy not written:', answer ?? 'no answer');
  };
  // One at a time; whatever is asked for meanwhile is one more, read afresh.
  const put = async () => {
    again = true;
    if (running) return;
    running = true;
    while (again) {
      again = false;
      await putOnce().catch((e) => console.warn('[local] second copy not made:', e?.name));
    }
    running = false;
  };

  win.document.addEventListener('visibilitychange', () => {
    if (win.document.visibilityState === 'hidden' && commitCount() !== copied) put();
  });
  // The first start after the update, the first entry on a new phone, and an
  // erase that was called off: the shell deleted the copies when it began.
  onHasData(put);
  if (mayCopy()) put();
}

// For the loss screen (local-lost.js, bd med-4kmt.10): the copies on the phone,
// newest first, and whether the records outgrew them. No op, no answer in time,
// a refusal: none, as on a phone without copies. Never rejects.
export async function listCopies({ win }) {
  const native = win.LocalNotifications?.__native;
  const ask = async () => (await native.has('copy.info') && await native.has('copy.take') ? native.call('copy.info') : null);
  const info = typeof native?.has === 'function' ? await within(ask(), STATE_ANSWER_MS) : null;
  const copies = ['latest', 'older']
    .filter((which) => typeof info?.[which]?.at === 'number')
    .map((which) => ({ which, at: info[which].at }));
  return { copies, tooLarge: info?.tooLarge === true };
}

// A copy's text; null when the shell cannot read it; undefined when it said
// nothing about it (the app lock, no answer in time). Never rejects.
export async function takeCopy(which, { win }) {
  const taken = win.LocalNotifications.__native.call('copy.take', { which })
    .then((reply) => ({ text: reply?.vault ?? null }), (e) => ({ text: isLocked(e) ? undefined : null }));
  return (await within(taken, PUT_ANSWER_MS))?.text;
}
