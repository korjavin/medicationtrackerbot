// The two screens local mode shows instead of the app when the start check
// (local-state.js) holds it, bd med-4kmt.2. Kit: screens-records-lost.html,
// DL1-DL5 for a lost database, DL6 for one that cannot be opened, DL7-DL11 for
// a lost one the shell kept copies of (bd med-4kmt.10); the texts are the
// frames' word for word.
//
// The app behind it never becomes ready, so this draws with what index.html
// has loaded by DOMContentLoaded: the kit CSS, WGIcons, safeConfirm (DL5) and
// the Backup page's file reader with its passphrase sheet (DL2). It lies below
// the layer those two open on (--z-confirm). Back closes them as anywhere
// (app-back.js); with nothing open it leaves the app, and nothing here writes
// before the person chose.
import { restoreLost, startNewAfterLoss, checkStore, deviceName } from './local-policy.js';
import { listCopies, takeCopy } from './local-copy.js';
import { vaultToRecords, userContentCount } from '../../domain/vault.js';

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
  // DL9, the automatic copies (local-copy.js names).
  latest: ['That copy can’t be read.', ' Try the older copy.'],
  older: ['That copy can’t be read.', ' Try the latest copy.'],
  noCopyLeft: ['The automatic copy can’t be read.', ' Restore from a backup file if you have one.'],
});

// "today, 08:12", in the phone's zone; the year only when it is another one.
function whenText(at) {
  const d = new Date(at);
  const now = new Date();
  const midnight = (day) => new Date(day).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(now) - midnight(d)) / 86_400_000);
  const year = d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' };
  const day = ['today', 'yesterday'][days] ?? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...year });
  return `${day}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export async function showHeldScreen(kind, { win = globalThis.window } = {}) {
  // The shells call this for a tapped notification or link, after putting the
  // target into the URL: it would open a form in the app underneath. The next
  // load finds the target there, except after a loss: its record is gone, and
  // the restored app opens on Today (DL3).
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

  if (kind === 'lost') lostScreen(await listCopies({ win })); else unreadableScreen();

  // The page underneath is the app's empty markup: out of reach, not removed.
  for (const node of doc.body.children) if (!node.matches('mt-modal, script, .wg-importexport-backdrop')) node.inert = true;
  doc.body.append(screen);
  title.focus();

  function unreadableScreen() {
    title.textContent = 'Your records can’t be opened right now';
    lede.textContent = `They may still be on this ${device}. Please don’t uninstall the app or clear its storage, because that would delete them.`;
    facts.append(
      fact('refresh', '', `Try again. If that doesn’t help, restart the ${device} and open the app once more.`),
      fact('bell', 'Until this works, don’t rely on the app’s reminders.', 'Use another alarm for your medicines.'),
    );
    const again = button('wg-btn--primary wg-btn--lg', 'Try again', async () => {
      again.disabled = true;
      again.textContent = 'Trying…';
      const [verdict] = await Promise.all([
        checkStore({ win }),
        new Promise((resolve) => { setTimeout(resolve, TRYING_MS); }),
      ]);
      if (verdict !== 'unreadable') {
        win.location.reload(); // whatever it is now, the next start says it
        return;
      }
      again.disabled = false;
      again.textContent = 'Try again';
      again.focus();
    });
    foot.append(again);
  }

  // copies: [{ which, at }], newest first; then on each `count` once it was
  // read, or `broken` when it cannot be. Read here only, never written.
  function lostScreen({ copies, tooLarge }) {
    lede.textContent = `The app’s storage on this ${device} is empty. You didn’t do anything wrong.`;
    const factsWithCopy = [
      fact('info', 'What can be missing', `Anything you added or changed after the copy was made.${tooLarge ? ' Your records became too large for newer copies.' : ''}`),
    ];
    const factsWithout = [
      fact('file', 'If you saved a backup file', 'It brings back the records you had when you saved it.'),
      fact('info', 'If you have no backup file', `We can’t bring the records back. They were only on this ${device}, and ${tooLarge && !copies.length ? 'too large for the automatic copy' : 'we have no copy'}.`),
    ];
    const bell = fact('bell', 'Reminders stop within a week', 'The ones already set still ring until then. After that, none ring until you restore or start new.');

    let chosen = copies[0]; // of the ones that can be read; undefined = none
    const list = el('div', copies.length > 1 ? 'wg-choices' : 'wg-list');
    for (const copy of copies) {
      if (copies.length > 1) {
        copy.sub = el('span', 'wg-choice__sub');
        copy.row = el('button', 'wg-choice', el('span', '', copy.which === 'latest' ? 'Latest copy' : 'Older copy', copy.sub));
        copy.row.type = 'button';
        copy.row.addEventListener('click', () => { chosen = copy; paintCopies(); });
      } else {
        copy.sub = el('span');
        copy.row = el('div', 'wg-row wg-row--pad', el('span', 'wg-row__lead', icon('file')),
          el('span', 'wg-row__body', el('span', 'wg-row__title', 'Automatic copy'), el('span', 'wg-row__meta', copy.sub)));
      }
      list.append(copy.row);
    }
    function paintCopies() {
      for (const copy of copies) {
        const { count } = copy;
        const state = copy.broken ? ' · can’t be read'
          : count === undefined ? '' : ` · ${count.toLocaleString('en')} ${count === 1 ? 'record' : 'records'}`;
        copy.sub.textContent = whenText(copy.at) + state;
        if (copies.length === 1) return;
        copy.row.disabled = working || !!copy.broken;
        copy.row.setAttribute('aria-pressed', String(copy === chosen));
      }
    }
    // The copy's text, or null: it cannot be read (then it is `broken`), or the
    // phone did not hand it over now. The same conversion a restore makes.
    async function readCopy(copy) {
      const text = await takeCopy(copy.which, { win });
      if (text === undefined) return null;
      try {
        copy.count = userContentCount(vaultToRecords(JSON.parse(text), { now: Date.now() }));
      } catch (e) {
        copy.broken = true;
        console.error('[local-lost] copy cannot be read:', copy.which, e?.name);
      }
      return copy.broken ? null : text;
    }
    // Reads the copies not read yet, one at a time: a text is many MB. The
    // screen is there before, and nothing waits for it but a restore.
    let working = false; // a restore or Start new runs
    let counting = null;
    function countCopies() {
      counting ??= (async () => {
        for (const copy of copies) {
          await painted();
          if (working) break;
          if (copy.broken || copy.count !== undefined) continue;
          await readCopy(copy);
          if (!working && copy.broken && copy === chosen) choice(brokenNote(copy)); else paintCopies();
        }
        counting = null;
      })();
    }
    const usable = () => copies.find((copy) => !copy.broken);
    const brokenNote = (copy) => (usable() ? copy.which : 'noCopyLeft');

    const later = el('p', 'wg-shell__fine', 'You can close the app and decide later. Nothing changes until you choose.');
    const keepOpen = el('p', 'wg-shell__fine', 'Keep the app open until it finishes.');
    const restoring = button('wg-btn--primary wg-btn--lg', 'Restoring…', () => {});
    restoring.disabled = true;
    const picker = el('input');
    picker.type = 'file';
    picker.accept = ACCEPT;
    picker.hidden = true;
    const restore = button('wg-btn--primary wg-btn--lg', 'Restore from a backup file', () => {
      picker.value = ''; // the same file again is a new try
      picker.click();
    }, 'upload');
    const startNew = button('wg-btn--ghost', 'Start new', confirmStartNew);
    const restoreThis = button('wg-btn--primary wg-btn--lg', 'Restore this copy', restoreCopy);
    screen.append(picker);
    const sheet = doc.getElementById('importexport-import-sheet');
    if (sheet) win.WGIcons?.hydrate(sheet); // the app's start does it otherwise

    let note = null;
    function choice(failed) {
      const active = doc.activeElement;
      const wasHere = screen.contains(active);
      working = false;
      if (chosen?.broken) chosen = usable();
      title.textContent = chosen ? 'Your records are gone, but there’s a copy' : `Your records on this ${device} are gone`;
      facts.replaceChildren(...(chosen ? factsWithCopy : factsWithout), bell);
      if (chosen) facts.before(list); else list.remove();
      paintCopies();
      restore.className = chosen ? 'wg-btn' : 'wg-btn wg-btn--primary wg-btn--lg';
      restore.querySelector('.wg-ico')?.classList.toggle('wg-ico--sm', !!chosen);
      note?.remove();
      note = null;
      if (failed) {
        const [lead, text] = failedText(device)[failed];
        note = el('div', 'wg-note wg-note--warn', icon('alert'), el('div', 'wg-note__body', el('span', '', lead && el('b', '', lead), text)));
        note.setAttribute('role', 'alert');
        (chosen ? list : facts).before(note);
        note.scrollIntoView?.({ block: 'nearest' });
      }
      body.append(later);
      foot.replaceChildren(...(chosen ? [restoreThis] : []), restore, startNew);
      // Drawn again while a copy was read: what had the focus keeps it, or is gone.
      if (wasHere) (active.isConnected && !active.disabled ? active : title).focus();
      countCopies();
    }
    // The next task: painted before the thread is held by a big text.
    function painted() {
      return new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    function busy() {
      working = true;
      paintCopies();
      note?.remove();
      later.remove();
      foot.replaceChildren(restoring, keepOpen);
      title.focus(); // the pressed button is gone
      return painted();
    }
    choice();

    async function restoreCopy() {
      const copy = chosen;
      await busy();
      await counting; // never two texts at once
      let failed = 'phone';
      try {
        const json = copy.broken ? null : await readCopy(copy);
        if (json !== null) {
          await restoreLost(json, { win });
          return;
        }
        if (copy.broken) failed = brokenNote(copy);
      } catch (e) {
        console.error('[local-lost] restore of a copy failed', e?.name); // not the message: it can quote the records
      }
      choice(failed);
      (chosen ? restoreThis : restore).focus();
    }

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
      // DL11 while a copy could bring the records back (the reset deletes every
      // copy, a broken one too), else DL5.
      const [s, both] = copies.length > 1 ? ['copies', 'Both automatic copies are'] : ['copy', 'The automatic copy is'];
      const sure = await win.safeConfirm('', null, {
        title: chosen ? `Delete the ${s} and start new?` : 'Start with an empty app?',
        icon: 'alert', tone: 'warn', destructive: true, confirmLabel: chosen ? 'Delete and start new' : 'Start new',
        facts: [
          ...(chosen ? [{ text: `${both} deleted. Without a backup file, your records can’t come back.`, gone: true }] : []),
          { text: 'The reminders already set stop now', gone: true },
          { text: 'If you find a backup file later, you can restore it in Settings. It replaces what you’ve added by then.' },
        ],
      });
      if (!sure) {
        startNew.focus();
        return;
      }
      choice(); // the last try's message goes
      working = true;
      paintCopies();
      restoreThis.disabled = restore.disabled = startNew.disabled = true;
      startNew.textContent = 'Starting…'; // a silent phone takes up to 15 s
      try {
        await startNewAfterLoss({ win });
      } catch (e) {
        console.error('[local-lost] start new failed', e);
        choice('phone');
        restoreThis.disabled = restore.disabled = startNew.disabled = false;
        startNew.textContent = 'Start new';
        startNew.focus();
      }
    }
  }
}
