// feedback-ui.js — the "Send feedback" capture UI (bd med-dni.2), in cloud
// mode and, since bd med-ta2n.20, in local mode where the shell has App Attest.
//
// mountFeedbackLauncher(ctx, win, { errorLines }) adds a "Send feedback" row as the last group of the
// Settings home (post-unlock). Tapping it opens an <mt-modal> where anyone can compose
// anonymous feedback: free text, an attached image (via the shared
// MediaCapture.pickPhoto abstraction), and a recorded voice message (via the
// MediaCapture.recordAudio handle added in med-dni.2 Task 1). Send assembles a
// bundle carrying ONLY user-authored content — no account id, no PII (decided:
// feedback is anonymous) — and hands it to enqueueFeedback(); the encrypt +
// durable retry + POST behind that seam is med-dni.3.
//
// Who mounts it: cloud-boot.js when a recipient meta is configured
// (getFeedbackRecipient() !== ''); local-policy.js mountLocalFeedback where
// window.Attest reports support, passing its window and a transport that
// learns the recipient on Send. In local mode the sheet says "sent" only once
// the server took the item, and stays open with the reason when it can't go.
// No window.* global: both dynamically import this module and call the
// export directly (CLAUDE.md rule 4 avoided). Device capture routes through window.MediaCapture
// (CLAUDE.md rule 10); visuals use wg-* classes + tokens only (rule 3).
import { enqueueFeedback, takeFeedbackNotice } from './feedback-submit.js';

const LAUNCHER_ID = 'feedback-launcher';

// The page: the window mountFeedbackLauncher was handed (local-policy.js
// passes its own), else the global one (cloud-boot.js).
let pageWin = null;
const w = () => pageWin || globalThis.window;

// cloud-boot.js's filtered ring buffer of [cloud-boot]/[cloud shim] error lines
// (bd med-kk1q.5), handed in by mountFeedbackLauncher; null in local mode.
let readErrorLines = null;

function canRecordAudio() {
    return !!(w().MediaCapture && typeof w().MediaCapture.recordAudio === 'function');
}

// Lines logged before med-vjxz.1 can still sit in the shell's 200-line log:
// paths with an account label (/d/, /i/) or a token (/s/, /mcp/), and Health
// write failures carrying the store's raw error text (which can hold a value).
// Mask both before the log leaves the phone; .1's class words pass unchanged.
// Also the short hashes the operator could map back to an account by hashing
// its own tables: the shells' account-label tag <sub-xxxxxx> (Diag.kt/.swift),
// the passkey credential tag "id":"xxxxxx" (passkey-diag.js outcome, maybe
// JSON-escaped once more by the shell) and the push token fingerprint
// (Push.kt/.swift fingerprint).
function scrubLog(text) {
    return text
        .replace(/<sub-[0-9a-f]{6}>/g, '<sub>')
        .replace(/(\\*"id\\*":\\*")[0-9a-f]{6}(?=\\*")/g, '$1<tag>')
        .replace(/push token [0-9a-f]{8}\b/g, 'push token <tag>')
        .replace(/\/(d|i)\/[^/"\s]+/g, '/$1/<sub>')
        .replace(/\/(s|mcp)\/[^/"\s]+/g, '/$1/<token>')
        .replace(/(\[health\] (?:[^"\\\n]|\\.)*? failed )(?!(?:denied|quota|other|no result)(?:["\n]|$))(?:[^"\\\n]|\\.)*/g, '$1<redacted>');
}

function toast(message) {
    if (w().SyncManager && typeof w().SyncManager.showToast === 'function') {
        w().SyncManager.showToast(message, 'success');
    }
}

// Build + show the compose modal. A fresh modal per open (like trial-consent);
// removed on every exit path, releasing the mic if a recording is in flight.
// `report` ({ about, answer }, kit RA2/RA3, bd med-w6gx.44) makes it "Report an
// AI answer": one editable first line, and the answer text only if the user
// taps "Add the answer", which puts it in the box as plain text. Send still
// reads nothing but the box and the attachments. It lives in this call alone,
// so a later Send feedback opens empty.
function openFeedbackModal(report = null) {
    const doc = w().document;

    const backdrop = doc.createElement('div');
    backdrop.className = 'mt-confirm-backdrop wg-sheet-backdrop';

    // Kit sheet (med-xso6.7): a compose flow — the close X in the header, Send in
    // the keyboard-docked foot (WGSheet keeps it above the virtual keyboard).
    const modal = doc.createElement('mt-modal');
    modal.className = 'wg-modal wg-sheet wg-feedback-modal';
    modal.id = 'feedback-modal';

    const grab = doc.createElement('div');
    grab.className = 'wg-sheet__grab';
    const { el: header, buttons: [cancelBtn] } = w().WGSheet.header({
        eyebrow: 'Feedback',
        title: report ? 'Report an AI answer' : 'Send feedback',
        actions: [{ label: 'Close', icon: 'x', attrs: { 'data-feedback-choice': 'cancel' } }],
    });

    const body = doc.createElement('div');
    body.className = 'wg-sheet__body';

    const textarea = doc.createElement('textarea');
    // The second class carries no style: it is the handle for this box.
    textarea.className = 'wg-input wg-textarea wg-feedback-modal__textarea';
    textarea.setAttribute('aria-label', 'Your feedback');
    textarea.placeholder = 'What would you like to tell us?';
    if (report) {
        const question = doc.createElement('span');
        question.className = 'wg-label';
        question.textContent = 'What is wrong with it?';
        body.appendChild(question);
        textarea.value = `About an AI answer: ${report.about}`;
    }
    body.appendChild(textarea);

    // A report's box grows with its text, so an added answer is on screen
    // before Send; past 14 rows it scrolls.
    function growReport() {
        if (!report) return;
        while (textarea.rows < 14 && textarea.scrollHeight > textarea.clientHeight) textarea.rows += 1;
    }

    // Capture buttons row: attach image + (optional) record voice.
    const capture = doc.createElement('div');
    capture.className = 'wg-feedback-modal__capture';

    if (report && report.answer) {
        const addBtn = doc.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'wg-btn wg-btn--sm';
        addBtn.setAttribute('data-feedback-add-answer', '');
        addBtn.textContent = 'Add the answer';
        addBtn.addEventListener('click', () => {
            const written = textarea.value.trimEnd();
            textarea.value = `${written ? `${written}\n\n` : ''}The answer:\n${report.answer}`;
            addBtn.remove();
            growReport();
            refreshSend();
            textarea.focus();
        });
        capture.appendChild(addBtn);
    }

    const imageBtn = doc.createElement('button');
    imageBtn.type = 'button';
    imageBtn.className = 'wg-btn wg-btn--sm';
    imageBtn.setAttribute('data-feedback-attach', 'image');
    imageBtn.textContent = 'Attach image';
    capture.appendChild(imageBtn);

    let recordBtn = null;
    if (canRecordAudio()) {
        recordBtn = doc.createElement('button');
        recordBtn.type = 'button';
        recordBtn.className = 'wg-btn wg-btn--sm';
        recordBtn.setAttribute('data-feedback-record', 'idle');
        recordBtn.textContent = 'Record voice';
        capture.appendChild(recordBtn);
    }
    body.appendChild(capture);

    // Kit S3 bare switch row (same markup as local-policy.js's App lock toggle):
    // the input stays the thing the submit reads (.checked); off by default.
    const switchRow = (attr, title, caption) => {
        const row = doc.createElement('div');
        row.className = 'wg-setting wg-setting--bare';
        const text = doc.createElement('span');
        text.className = 'wg-setting__body';
        const t = doc.createElement('span');
        t.className = 'wg-setting__title';
        t.textContent = title;
        const d = doc.createElement('span');
        d.className = 'wg-setting__desc';
        d.textContent = caption;
        text.append(t, d);
        const toggle = doc.createElement('label');
        toggle.className = 'wg-toggle';
        const input = doc.createElement('input');
        input.type = 'checkbox';
        input.className = 'wg-toggle__input';
        input.setAttribute('role', 'switch');
        input.setAttribute('aria-label', title);
        input.setAttribute(attr, '');
        toggle.appendChild(input);
        row.append(text, toggle);
        return { row, input };
    };

    // The operator page ("What can the operator see?") is a pushed Settings
    // page (SettingsView.openSettingsPage('operator')); offered only where its
    // section is un-hidden (cloud) and Settings can open it.
    const privacySection = () => {
        const s = doc.querySelector('.wg-settings-privacy');
        const open = w().SettingsView && w().SettingsView.openSettingsPage;
        return s && !s.classList.contains('wg-settings-hidden') && typeof open === 'function';
    };

    // "Attach the app log" (bd med-vjxz.4): only in a shell that answers
    // diag.read (shell.ops, cached per page; false on the web). Default
    // off; off, the bundle is exactly what it was before.
    let logBox = null;
    let sentLink = null; // "What's sent": shown once a switch row is (set below)
    const native = w().MediaCapture && w().MediaCapture.__native;
    if (native && typeof native.has === 'function') {
        native.has('diag.read').then((has) => {
            if (!has || settled) return;
            // One short line (two at 390px); the rest is behind "What's sent".
            const made = switchRow('data-feedback-log', 'Attach the app log', 'App events, error codes, app version and phone details. No health entries, no account name.');
            logBox = made.input;
            capture.after(made.row);
            if (sentLink) sentLink.hidden = !privacySection();
        }, () => { /* no shell answer — no switch */ });
    }

    // "Attach recent app error lines" (bd med-kk1q.5): only when cloud-boot
    // logged at least one. Off on every open; off, the bundle is
    // exactly what it was before.
    let errorBox = null;
    if (readErrorLines && readErrorLines().length) {
        const made = switchRow('data-feedback-errors', 'Attach recent app error lines', 'What failed in the app, and when. Nothing you typed.');
        errorBox = made.input;
        body.append(made.row);
    }

    // "What's sent" -> Settings' "What can the operator see?" section (the
    // full disclosure). Only where that section is on the page (cloud).
    sentLink = doc.createElement('button');
    sentLink.type = 'button';
    sentLink.className = 'wg-link';
    sentLink.setAttribute('data-feedback-sent', '');
    sentLink.textContent = 'What\'s sent';
    sentLink.hidden = !errorBox || !privacySection();
    sentLink.addEventListener('click', () => {
        settle('cancel');
        if (privacySection()) w().SettingsView.openSettingsPage('operator');
    });
    body.appendChild(sentLink);

    const chip = doc.createElement('p');
    chip.className = 'wg-feedback-modal__chip';
    chip.setAttribute('data-feedback-chip', '');
    body.appendChild(chip);

    // Local mode (bd med-ta2n.20): where it goes. .wg-local-only hides it in
    // cloud. A report has one note, without "Your records stay on this phone":
    // an added answer is in the message.
    const localNote = doc.createElement(report ? 'span' : 'p');
    if (report) {
        const asSeen = doc.createElement('p');
        asSeen.className = 'wg-hint';
        asSeen.textContent = 'Sent as you see it, plus the app version.';
        localNote.className = 'wg-local-only';
        localNote.textContent = ' It goes encrypted to the developer through our server; the server can\'t read it.';
        asSeen.appendChild(localNote);
        body.appendChild(asSeen);
    } else {
        localNote.className = 'wg-feedback-modal__chip wg-local-only';
        localNote.textContent = 'Sent encrypted to the developer through our server; the server can\'t read it. Your records stay on this phone.';
        body.appendChild(localNote);
    }

    // Why a send could not go out (local mode: no server key for this install,
    // feedback off on the server, offline before the recipient was known, the
    // server refused it) — or, on open, that an earlier one was refused.
    const error = doc.createElement('p');
    error.className = 'wg-feedback-modal__error';
    error.setAttribute('data-feedback-error', '');
    error.setAttribute('role', 'alert');
    error.textContent = takeFeedbackNotice();
    body.appendChild(error);

    const foot = doc.createElement('div');
    foot.className = 'wg-sheet__foot';
    const sendBtn = doc.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'wg-btn wg-btn--primary';
    sendBtn.setAttribute('data-feedback-choice', 'send');
    sendBtn.textContent = 'Send';
    foot.appendChild(sendBtn);

    modal.append(grab, header, body, foot);

    // --- capture state ---
    let imageBlob = null;
    let audioBlob = null;
    let audioHandle = null; // set while a recording is in progress
    let stopPromise = null; // in-flight handle.stop() while the blob resolves
    let starting = false;   // guards the recordAudio() await against a double-tap

    function chips() {
        const parts = [];
        if (imageBlob) parts.push('Image attached ✓');
        if (audioBlob) parts.push('Voice recorded ✓');
        chip.textContent = parts.join('  ·  ');
    }

    function refreshSend() {
        const hasText = textarea.value.trim().length > 0;
        sendBtn.disabled = !(hasText || imageBlob || audioBlob);
    }
    refreshSend();

    textarea.addEventListener('input', refreshSend);
    textarea.addEventListener('input', growReport);

    imageBtn.addEventListener('click', async () => {
        if (!(w().MediaCapture && typeof w().MediaCapture.pickPhoto === 'function')) return;
        try {
            const blob = await w().MediaCapture.pickPhoto({ capture: false });
            if (blob) { imageBlob = blob; chips(); refreshSend(); }
        } catch (_) { /* user cancelled or unavailable — leave state as-is */ }
    });

    if (recordBtn) {
        recordBtn.addEventListener('click', async () => {
            // idle → start; recording → stop.
            if (audioHandle) {
                const handle = audioHandle;
                audioHandle = null;
                recordBtn.disabled = true;
                stopPromise = handle.stop();
                try {
                    audioBlob = await stopPromise;
                    chips();
                } catch (_) { /* recording failed — drop it */ }
                stopPromise = null;
                recordBtn.disabled = false;
                recordBtn.textContent = 'Re-record voice';
                recordBtn.setAttribute('data-feedback-record', 'idle');
                refreshSend();
                return;
            }
            // A second tap while the mic stream is still opening would open a
            // second mic stream and orphan the first (never stopped). Guard it.
            if (starting) return;
            starting = true;
            recordBtn.disabled = true;
            try {
                const handle = await w().MediaCapture.recordAudio();
                // The modal may have been dismissed (cancel/escape/send) while
                // the mic stream was still opening. settle() couldn't cancel a
                // handle that didn't exist yet, so release the mic here — else
                // it records forever behind a closed modal.
                if (settled) {
                    try { handle.cancel(); } catch (_) { /* ignore */ }
                    return;
                }
                audioHandle = handle;
                recordBtn.textContent = 'Stop recording';
                recordBtn.setAttribute('data-feedback-record', 'recording');
            } catch (_) {
                audioHandle = null; // mic denied / unavailable — stay idle
            }
            starting = false;
            recordBtn.disabled = false;
        });
    }

    let settled = false;
    let sending = false; // re-entrancy guard for send() across its awaits
    function settle(action) {
        if (settled) return;
        settled = true;
        doc.removeEventListener('keydown', onKeydown, true);
        // Release the mic if a recording is still in flight on any exit path.
        if (audioHandle && typeof audioHandle.cancel === 'function') {
            try { audioHandle.cancel(); } catch (_) { /* ignore */ }
            audioHandle = null;
        }
        w().ModalManager.close(modal.id);
        w().ModalManager.register(modal.id, null);
        if (modal.parentNode) modal.parentNode.removeChild(modal);
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
        if (action === 'send') toast('Thanks — feedback sent');
        if (action === 'queued') toast('Feedback saved on this phone. It will be sent when our server can be reached.');
    }

    async function send() {
        // Re-entrancy guard: the awaits below yield, and refreshSend() (fired by
        // textarea input) re-enables the button, so disabling it isn't enough to
        // stop a second send() from enqueueing the same feedback twice.
        if (sending) return;
        sending = true;
        sendBtn.disabled = true;
        // A recording still in progress (user tapped Send before Stop) would
        // otherwise be cancelled by settle() and the voice silently dropped.
        // Finish it here so it lands in the bundle.
        if (audioHandle) {
            const handle = audioHandle;
            audioHandle = null;
            try { audioBlob = await handle.stop(); } catch (_) { /* recording failed — drop it */ }
        } else if (stopPromise) {
            // Stop was tapped but its stop() is still resolving. Wait for the
            // blob so a fast Send-right-after-Stop doesn't enqueue without the
            // voice (audioBlob is still null mid-await). Can't rely on disabling
            // Send — refreshSend() (textarea input) re-enables it.
            try { audioBlob = await stopPromise; } catch (_) { /* recording failed — drop it */ }
        }
        const attachments = [];
        if (imageBlob) {
            attachments.push({ type: 'image', mime: imageBlob.type || 'image/jpeg', bytes: await imageBlob.arrayBuffer() });
        }
        if (audioBlob) {
            attachments.push({ type: 'audio', mime: audioBlob.type || 'audio/webm', bytes: await audioBlob.arrayBuffer() });
        }
        if (logBox && logBox.checked) {
            // A shell that can't read its log sends the feedback without it.
            try {
                const text = await native.call('diag.read');
                if (typeof text === 'string' && text) {
                    attachments.push({ type: 'log', mime: 'text/plain', bytes: new TextEncoder().encode(scrubLog(text)) });
                }
            } catch (_) { /* no log — send the rest */ }
        }
        // The user may have cancelled (settle) during the stop/arrayBuffer
        // awaits — honor it and don't enqueue behind a closed modal.
        if (settled) return;
        // Anonymous: text + attachments only, no account id / PII (decided).
        const bundle = { text: textarea.value.trim(), attachments };
        if (errorBox && errorBox.checked) {
            const lines = readErrorLines();
            if (lines.length) bundle.errorLines = lines;
        }
        error.textContent = '';
        let outcome;
        try {
            // Local mode awaits the server (a challenge, maybe an enroll):
            // a Close in the meantime cancels the send.
            outcome = await enqueueFeedback(bundle, { shouldAbort: () => settled });
        } catch (e) {
            // A refusal the user can read (local mode): keep the sheet and
            // what they wrote, say why. Anything else stays optimistic
            // (med-dni.3 owns delivery reliability).
            if (e && e.userMessage && !settled) {
                error.textContent = e.userMessage;
                sending = false;
                refreshSend();
                return;
            }
        }
        if (outcome === 'dropped' && !settled) {
            error.textContent = 'Our server did not accept this feedback. Your message was not sent.';
            sending = false;
            refreshSend();
            return;
        }
        // Cloud (undefined) stays optimistic; local says "sent" only once the
        // server took it.
        settle(outcome === 'queued' ? 'queued' : 'send');
    }

    function onKeydown(e) {
        if (e.key === 'Escape') { e.preventDefault(); settle('cancel'); }
    }

    sendBtn.addEventListener('click', () => send());
    cancelBtn.addEventListener('click', () => settle('cancel'));
    backdrop.addEventListener('click', () => settle('cancel'));
    doc.addEventListener('keydown', onKeydown, true);

    doc.body.appendChild(backdrop);
    doc.body.appendChild(modal);
    // On the ModalManager stack so Back / Esc dismiss it like any sheet.
    w().ModalManager.register(modal.id, () => settle('cancel'));
    w().ModalManager.open(modal.id);
    try { textarea.focus(); } catch (_) { /* ignore */ }

    return modal;
}

// Mount the launcher as the Settings home's last group: one kit .wg-setting row
// (med-xso6.23, kit S1). Dedupe by id; wait for <body> if the document is still
// parsing (the #settings-view container is static in index.html, so it exists
// once the body is ready).
export async function mountFeedbackLauncher(ctx, win, { errorLines } = {}) {
    if (win) pageWin = win;
    readErrorLines = typeof errorLines === 'function' ? errorLines : null;
    const document = w().document;
    if (!document) return null; // the page went away before the mount ran
    if (!document.body) {
        await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
    }
    const settingsView = document.getElementById('settings-view');
    if (!settingsView) return null;
    if (document.getElementById(LAUNCHER_ID)) return null;

    const group = document.createElement('div');
    group.id = 'feedback-settings';
    group.className = 'wg-list';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = LAUNCHER_ID;
    btn.className = 'wg-setting';

    const lead = document.createElement('span');
    lead.className = 'wg-row__lead wg-row__lead--sun';
    const ico = document.createElement('i');
    ico.className = 'wg-ico';
    ico.dataset.icon = 'message';
    lead.appendChild(ico);

    const body = document.createElement('span');
    body.className = 'wg-setting__body';
    const title = document.createElement('span');
    title.className = 'wg-setting__title';
    title.textContent = 'Send feedback';
    const desc = document.createElement('span');
    desc.className = 'wg-setting__desc';
    desc.textContent = canRecordAudio() ? 'Text, a screenshot or a voice note' : 'Text or a screenshot';
    body.append(title, desc);

    const chev = document.createElement('i');
    chev.className = 'wg-ico wg-row__chev';
    chev.dataset.icon = 'chev-r';

    btn.append(lead, body, chev);
    btn.addEventListener('click', () => openFeedbackModal());
    // "Report this answer" (core/utils.js reportAnswer): the row doubles as
    // the "feedback has a recipient" signal, so the listener lives on it.
    btn.addEventListener('feedback:report-answer', (e) => openFeedbackModal(e.detail));
    group.appendChild(btn);

    // Kit S6 slot ⑥ (bd med-ckm5.6).
    (settingsView.querySelector('[data-settings-slot="feedback"]')
        || settingsView.querySelector('.wg-settings-home') || settingsView).appendChild(group);
    if (w().WGIcons && typeof w().WGIcons.hydrate === 'function') w().WGIcons.hydrate(group);
    document.dispatchEvent(new (w().Event)('feedback:mounted'));
    return btn;
}
