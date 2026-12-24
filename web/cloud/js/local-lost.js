// The two screens local mode shows instead of the app when the start check
// (local-state.js) holds it, bd med-4kmt.2. Kit: screens-records-lost.html,
// DL1-DL5 for a lost database, DL6 for one that cannot be opened, DL12-DL16 for
// a lost one whose records the app's own log still holds (bd med-4kmt.14.6);
// the copy is the frames' word for word.
//
// The app behind it never becomes ready, so this draws with what index.html
// has loaded by DOMContentLoaded: the kit CSS, WGIcons, safeConfirm (DL5) and
// the Backup page's file reader with its passphrase sheet (DL2). It lies below
// the layer those two open on (--z-confirm). Back closes them as anywhere
// (app-back.js); with nothing open it leaves the app. Nothing here writes
// before the person chose, but DL12, which needs no question.
import { restoreLost, startNewAfterLoss, lostLog, wasRestarted, rebuildLost, remindersGone, checkStore, restart, deviceName } from './local-policy.js';
import { vaultToRecords } from '../../domain/vault.js';

const ACCEPT = '.gz,.age,.json,application/gzip,application/json,application/octet-stream';
// A try that fails at once must still be seen as one (DL6).
const TRYING_MS = 600;

const failedText = (device) => ({
  // Wrong passphrase, or bytes that cannot be read.
  unreadable: ['That didn’t work.', ' Check the passphrase, or try another backup file.'],
  // Not our file, a version we do not know, or over the size limit.
  unusable: ['', 'This file can’t be used. Choose a Med Tracker backup file, up to 64 MB.'],
  // The phone's part failed (no space, no answer): the file is not to blame.
  phone: ['That didn’t work.', ` Try again. If it keeps failing, restart the ${device} or free up some space on it.`],
});

export function showHeldScreen(kind, { win = globalThis.window } = {}) {
  // The shells call this for a tapped notification or link, after putting the
  // target into the URL: it would open a form in the app underneath. The next
  // load finds the target there, except after a loss: its record is gone, and
  // the restored app opens on Today (DL3).
  const openTarget = win.handleDeepLinks;
  const dropTarget = () => { if (kind === 'lost') win.history.replaceState({}, '', '/'); };
  win.handleDeepLinks = dropTarget;
  dropTarget();
  if (kind !== 'lost' && kind !== 'unreadable') return; // 'locked', 'leaving': the page reloads itself
  const doc = win.document;
  const device = deviceName(win);

  const el = (tag, className, ...children) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter(Boolean));
    return node;
  };
  const icon = (name) => {
    const svg = win.WGIcons?.iconSvg(name, { size: 24 });
    svg?.setAttribute('class', 'wg-ico');
    svg?.setAttribute('aria-hidden', 'true');
    return svg;
  };
  const button = (variant, label, onClick, iconName) => {
    const btn = el('button', `wg-btn ${variant}`, iconName && icon(iconName), label);
    btn.type = 'button';
    btn.addEventListener('click', onClick);
    return btn;
  };
  const fact = (iconName, lead, text) => el('li', '', icon(iconName), el('span', '', lead && el('b', '', lead), text));

  const title = el('h1', 'wg-shell__title wg-shell__title--md');
  title.tabIndex = -1; // focused first, so a screen reader starts here
  const lede = el('p', 'wg-shell__lede');
  const facts = el('ul', 'wg-facts wg-facts--sm');
  const brand = el('div', 'wg-shell__brand', el('span', 'wg-mark wg-mark--sm', icon('pill')), el('span', 'wg-shell__name', 'Med Tracker'));
  const body = el('div', 'wg-shell', brand, el('div', 'wg-vstack', title, lede), facts);
  const foot = el('footer', 'wg-shell__foot');
  const screen = el('div', 'wg-app wg-held', body, foot);
  screen.setAttribute('role', 'main');

  // The page underneath is the app's empty markup: out of reach, not removed.
  let under = [];
  function mount() {
    if (screen.isConnected) return;
    under = [...doc.body.children].filter((node) => !node.inert && !node.matches('mt-modal, script, .wg-importexport-backdrop'));
    for (const node of under) node.inert = true;
    doc.body.append(screen);
  }

  if (kind === 'lost') lostScreen(); else unreadableScreen();
  // Takes the screen away again: the store was only slow (local-boot.js).
  return () => {
    screen.remove();
    for (const node of under) node.inert = false;
    win.handleDeepLinks = openTarget;
  };

  function unreadableScreen() {
    title.textContent = 'Your records can’t be opened right now';
    lede.textContent = `They may still be on this ${device}. Please don’t uninstall the app or clear its storage, because that would delete them.`;
    facts.append(
      fact('device', `Your ${device} may be full`, 'Free up some space first, for example by deleting videos.'),
      fact('refresh', '', `Try again. If that doesn’t help, restart the ${device} and open the app once more.`),
      fact('bell', 'Until this works, don’t rely on the app’s reminders.', 'Use another alarm for your medicines.'),
    );
    const again = button('wg-btn--primary wg-btn--lg', 'Try again', async () => {
      again.disabled = true;
      again.textContent = 'Trying…';
      // Not opened in this process: on a full phone that can delete it. Goes on
      // only where the shell cannot restart the app.
      await restart({ fresh: true });
      const ready = () => {
        again.disabled = false;
        again.textContent = 'Try again';
        again.focus();
      };
      const [verdict] = await Promise.all([
        checkStore({ win, onSlow: ready }), // still waits, and reloads below
        new Promise((resolve) => { setTimeout(resolve, TRYING_MS); }),
      ]);
      if (verdict !== 'unreadable') {
        win.location.reload(); // whatever it is now, the next start says it
        return;
      }
      ready();
    });
    foot.append(again);
    mount();
    title.focus();
  }

  function lostScreen() {
    const gone = remindersGone(win);
    const untilBack = 'until your records are back or you set them up again.';
    const reminders = gone
      ? ['bell', gone === 'yes' ? 'Reminders have stopped' : 'Reminders may have stopped', `None ring ${untilBack}`]
      : ['bell', 'Reminders stop within a week', `The ones already set still ring until then. After that, none ring ${untilBack}`];
    const decide = 'You can close the app and decide later. Nothing changes until you choose.';
    // By what the app can bring back (local-rebuild.js lostLog). `main`: the
    // sun control; without one it is Restore.
    const FRAMES = {
      none: { // DL1
        title: `Your records on this ${device} are gone`,
        lede: `The app’s storage on this ${device} is empty. You didn’t do anything wrong.`,
        facts: [
          ['file', 'If you saved a backup file', `It brings back the records you had when you saved it. If your ${device} is nearly full, free up some space first, but keep that file.`],
          ['info', 'If you have no backup file', `We can’t bring the records back. They were only on this ${device}, and we have no copy.`],
          reminders,
        ],
        later: decide,
      },
      failed: { // DL13
        title: 'Your records aren’t back yet',
        lede: `They’re still on this ${device}, but the app couldn’t bring them back.`,
        facts: [
          ['refresh', '', `Try again. If it keeps failing, restart the ${device} or free up some space on it.`],
          ['info', 'Keep the app installed', 'Don’t clear its storage either. Both would delete your records.'],
          reminders,
        ],
        later: 'You can close the app. It tries again the next time you open it.',
        main: ['Try again', () => bringBack()],
      },
      tooLarge: { // DL14
        title: `Your records are still on this ${device}`,
        lede: 'The app’s storage was emptied, but the app kept your records. You didn’t do anything wrong.',
        facts: [
          ['info', 'Keep the app installed', 'This version can’t bring back that many records. We’re working on it. Removing the app or clearing its storage would delete them.'],
          ['file', 'If you need the app now', `Restore a backup file or start new. The records the app kept stay on this ${device}.`],
          reminders,
        ],
        later: decide,
      },
      damaged: { // DL15: the warning is next to the button, so the tap confirms it
        title: 'Some of your records can be brought back',
        lede: `The app’s storage on this ${device} was emptied, and part of what the app kept is damaged. You didn’t do anything wrong.`,
        facts: [
          ['alert', 'Entries can be missing or old', 'Check your medicines, doses and stock before you rely on them.'],
          ['file', 'If you saved a backup file', 'It’s complete up to the day you saved it.'],
          reminders,
        ],
        later: 'You can close the app and decide later. Nothing changes until you choose below.', // on a small screen the buttons are out of sight
        main: ['Bring back what’s left', () => bringBack({ damagedOk: true })],
      },
    };
    const later = el('p', 'wg-shell__fine');
    const keepOpen = el('p', 'wg-shell__fine', 'Keep the app open until it finishes.');
    const working = (label) => {
      const btn = button('wg-btn--primary wg-btn--lg', label, () => {});
      btn.disabled = true;
      foot.replaceChildren(btn, keepOpen);
      mount();
      title.focus(); // the pressed button is gone
    };
    const picker = el('input');
    picker.type = 'file';
    picker.accept = ACCEPT;
    picker.hidden = true;
    let frame;
    let restore;
    let startNew;
    let late = null; // the Start new whose late answer still opens the app: none once another button is tapped
    foot.addEventListener('click', () => { late = null; }, true);
    screen.append(picker);
    const sheet = doc.getElementById('importexport-import-sheet');
    if (sheet) win.WGIcons?.hydrate(sheet); // the app's start does it otherwise

    let note = null;
    function choice(failed) {
      note?.remove();
      note = null;
      if (failed) {
        const [lead, text] = failedText(device)[failed];
        note = el('div', 'wg-note wg-note--warn', icon('alert'), el('div', 'wg-note__body', el('span', '', lead && el('b', '', lead), text)));
        note.setAttribute('role', 'alert');
        facts.before(note);
        note.scrollIntoView?.({ block: 'nearest' });
      }
      body.append(later);
      const { main } = FRAMES[frame];
      restore = button(main ? '' : 'wg-btn--primary wg-btn--lg', 'Restore from a backup file', () => {
        picker.value = ''; // the same file again is a new try
        picker.click();
      }, 'upload');
      if (main) restore.querySelector('svg')?.classList.add('wg-ico--sm');
      startNew = button('wg-btn--ghost', 'Start new', confirmStartNew);
      foot.replaceChildren(...(main ? [button('wg-btn--primary wg-btn--lg', ...main)] : []), restore, startNew);
    }
    function show(kind) {
      if (kind === 'old') frame = 'none'; // what the log holds is from before a restore (rule B12): the file has more
      else frame = FRAMES[kind] ? kind : 'failed'; // also 'tried'
      const f = FRAMES[frame];
      // Its button agrees to the warning, so the warning is never cut off under
      // the buttons: where it does not fit, they come after the text.
      screen.classList.toggle('wg-held--flow', frame === 'damaged');
      title.textContent = f.title;
      lede.textContent = f.lede;
      later.textContent = f.later;
      facts.replaceChildren(...f.facts.map((line) => fact(...line)));
      body.append(facts);
      choice();
      mount();
      title.focus();
    }
    function busy() {
      note?.remove();
      later.remove();
      working('Restoring…');
      return new Promise((resolve) => { setTimeout(resolve, 50); }); // painted before the decryption holds the thread
    }

    // DL12, then the reload into the app or what to do instead.
    async function bringBack(options) {
      screen.classList.remove('wg-held--flow');
      note?.remove();
      later.remove();
      facts.remove();
      title.textContent = 'Bringing your records back';
      lede.textContent = `The app’s storage on this ${device} was emptied, but the app kept your records. You didn’t do anything wrong.`;
      working('Bringing them back…');
      const [result] = await Promise.all([
        rebuildLost({ win, ...options }),
        new Promise((resolve) => { setTimeout(resolve, TRYING_MS); }),
      ]);
      if (result === 'done') win.location.reload();
      else if (result !== 'locked') show(result); // 'locked' reloads itself after the unlock
    }

    // Nothing is drawn before the app knows what it can bring back: neither
    // "gone" nor "the app kept your records" may turn out wrong a second later.
    lostLog({ win }).then((kind) => {
      if (kind === 'ready') {
        if (wasRestarted()) show('failed'); // DL13: only by a tap
        else bringBack({ auto: true });
      } else if (kind === 'done') win.location.reload();
      else if (kind !== 'locked') show(kind);
    });

    picker.addEventListener('change', async () => {
      const file = picker.files?.[0];
      if (!file) return;
      choice(); // the last file's message goes
      let failed = 'unreadable';
      try {
        const json = await win.SettingsImportExport.readBackupFile(file, busy);
        if (json === null) { // the passphrase sheet was closed
          restore.focus();
          return;
        }
        failed = 'unusable';
        // ponytail: converted here and again in importAll, only to tell a wrong
        // file from a failed write; a code on vault.js's errors would save it.
        vaultToRecords(JSON.parse(json), { now: Date.now() });
        failed = 'phone';
        await restoreLost(json, { win });
      } catch (e) {
        console.error('[local-lost] restore failed:', failed, e?.name); // not the message: it can quote the file
        choice(e?.code === 'too_large' ? 'unusable' : failed);
        restore.focus();
      }
    });

    async function confirmStartNew() {
      const sure = await win.safeConfirm('', null, {
        title: 'Start with an empty app?', icon: 'alert', tone: 'warn', destructive: true, confirmLabel: 'Start new',
        facts: [
          ...(gone === 'yes' ? [] : [{ text: gone ? 'Any reminders still set stop now' : 'The reminders already set stop now', gone: true }]),
          { text: frame === 'none'
            ? 'If you find a backup file later, you can restore it in Settings. It replaces what you’ve added by then.'
            // DL16
            : `The records the app kept stay on this ${device}, but this version can’t bring them back after you start new. “Erase data on this ${device}” in Settings deletes them.` },
        ],
      });
      if (!sure) {
        startNew.focus();
        return;
      }
      choice(); // the last try's message goes
      for (const btn of foot.children) btn.disabled = true;
      startNew.textContent = 'Starting…'; // a silent phone takes up to 15 s
      try {
        await startNewAfterLoss({ win });
      } catch (e) {
        console.error('[local-lost] start new failed', e);
        choice('phone');
        startNew.focus();
        late = e;
        e?.openLater?.then((open) => { if (late === e) open(); }, () => {});
      }
    }
  }
}
