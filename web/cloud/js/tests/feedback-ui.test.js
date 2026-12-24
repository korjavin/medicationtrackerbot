/**
 * @vitest-environment jsdom
 *
 * feedback-ui.test.js (bd med-dni.2, Task 2)
 *
 * The cloud-only feedback capture UI: launcher → modal → anonymous bundle →
 * enqueueFeedback seam. enqueueFeedback is stubbed here (med-dni.3 fills it),
 * so the test spies on it and asserts the assembled bundle.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// jsdom's Blob lacks arrayBuffer(); Node's does (matching real-browser Blobs
// returned by MediaCapture at runtime), so build attachment blobs from it.
import { Blob } from 'node:buffer';

const { enqueueFeedback } = vi.hoisted(() => ({ enqueueFeedback: vi.fn() }));
vi.mock('../feedback-submit.js', () => ({ enqueueFeedback, takeFeedbackNotice: () => '' }));

// The account app loads these classic scripts before feedback-ui: the modal is
// a kit sheet (WGSheet header) on the ModalManager stack (med-xso6.7).
import '../../../static/js/core/modal-manager.js';
import '../../../static/js/components/wg-sheet.js';
import { mountFeedbackLauncher } from '../feedback-ui.js';

function q(sel) { return document.querySelector(sel); }
function click(el) { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); }
async function flush() { await new Promise((r) => setTimeout(r, 0)); }

describe('feedback-ui', () => {
    beforeEach(() => {
        // The launcher mounts into the static Settings home (index.html
        // .wg-settings-home) as its last group — seed that shape.
        document.body.innerHTML =
            '<div id="settings-view">'
            + '<div class="wg-settings-home"><div class="wg-list" id="everyday"></div></div>'
            + '<footer class="wg-settings-footer"></footer>'
            + '</div>';
        enqueueFeedback.mockReset();
        delete window.MediaCapture;
        delete window.SyncManager;
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('mounts one launcher row (deduped by id) as the last Settings home group', async () => {
        await mountFeedbackLauncher({});
        await mountFeedbackLauncher({});
        expect(document.querySelectorAll('#feedback-launcher').length).toBe(1);
        const row = q('#feedback-launcher');
        expect(row.classList.contains('wg-setting')).toBe(true);
        expect(row.querySelector('.wg-setting__title').textContent).toBe('Send feedback');
        expect(row.querySelector('.wg-setting__desc').textContent).toBe('Text or a screenshot');
        // A kit .wg-list group of its own, after the existing groups.
        const group = q('#feedback-settings');
        expect(group.classList.contains('wg-list')).toBe(true);
        expect(q('.wg-settings-home').lastElementChild).toBe(group);
    });

    it('does nothing when there is no Settings view', async () => {
        document.body.innerHTML = '';
        const res = await mountFeedbackLauncher({});
        expect(res).toBeNull();
        expect(q('#feedback-launcher')).toBeNull();
    });

    it('opens the modal on launcher click; Send disabled until content', async () => {
        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        expect(q('#feedback-modal')).toBeTruthy();
        const send = q('[data-feedback-choice="send"]');
        expect(send.disabled).toBe(true);

        const ta = q('.wg-feedback-modal__textarea');
        // The kit's inset box and focus ring, not the browser's (med-d4th).
        expect(ta.className.split(' ')).toEqual(expect.arrayContaining(['wg-input', 'wg-textarea']));
        ta.value = 'hello';
        ta.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(send.disabled).toBe(false);
    });

    it('Send assembles an anonymous bundle with text + image + audio attachments', async () => {
        const imgBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
        const audBlob = new Blob([new Uint8Array([4, 5])], { type: 'audio/webm' });
        const audioHandle = { stop: vi.fn().mockResolvedValue(audBlob), cancel: vi.fn() };
        window.MediaCapture = {
            pickPhoto: vi.fn().mockResolvedValue(imgBlob),
            recordAudio: vi.fn().mockResolvedValue(audioHandle),
        };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));

        const ta = q('.wg-feedback-modal__textarea');
        ta.value = 'nice app';
        ta.dispatchEvent(new window.Event('input', { bubbles: true }));

        click(q('[data-feedback-attach="image"]'));
        await flush();

        // Record → Stop toggle captures the audio Blob.
        const recBtn = q('[data-feedback-record]');
        click(recBtn);
        await flush();
        expect(recBtn.getAttribute('data-feedback-record')).toBe('recording');
        click(recBtn);
        await flush();
        expect(audioHandle.stop).toHaveBeenCalled();

        click(q('[data-feedback-choice="send"]'));
        await flush();

        expect(enqueueFeedback).toHaveBeenCalledTimes(1);
        const bundle = enqueueFeedback.mock.calls[0][0];
        expect(bundle.text).toBe('nice app');
        expect(bundle.attachments.map((a) => a.type).sort()).toEqual(['audio', 'image']);
        const img = bundle.attachments.find((a) => a.type === 'image');
        const aud = bundle.attachments.find((a) => a.type === 'audio');
        expect(img.mime).toBe('image/jpeg');
        expect(aud.mime).toBe('audio/webm');
        expect(new Uint8Array(img.bytes)).toEqual(new Uint8Array([1, 2, 3]));
        expect(new Uint8Array(aud.bytes)).toEqual(new Uint8Array([4, 5]));
        // Anonymous: no account id / PII fields.
        expect(Object.keys(bundle).sort()).toEqual(['attachments', 'text']);

        // Modal closed after send.
        expect(q('#feedback-modal')).toBeFalsy();
    });

    it('Send while still recording finishes the recording — voice is not dropped', async () => {
        const audBlob = new Blob([new Uint8Array([7, 8])], { type: 'audio/webm' });
        const audioHandle = { stop: vi.fn().mockResolvedValue(audBlob), cancel: vi.fn() };
        window.MediaCapture = { pickPhoto: vi.fn(), recordAudio: vi.fn().mockResolvedValue(audioHandle) };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));

        const ta = q('.wg-feedback-modal__textarea');
        ta.value = 'note';
        ta.dispatchEvent(new window.Event('input', { bubbles: true }));

        click(q('[data-feedback-record]'));   // start recording
        await flush();
        click(q('[data-feedback-choice="send"]'));  // Send before tapping Stop
        await flush();

        // The in-flight recording was stopped (not cancelled) and its blob bundled.
        expect(audioHandle.stop).toHaveBeenCalled();
        expect(audioHandle.cancel).not.toHaveBeenCalled();
        const bundle = enqueueFeedback.mock.calls[0][0];
        expect(bundle.attachments.map((a) => a.type)).toContain('audio');
        expect(new Uint8Array(bundle.attachments.find((a) => a.type === 'audio').bytes))
            .toEqual(new Uint8Array([7, 8]));
    });

    it('Send tapped during the Stop await still bundles the voice (no data loss)', async () => {
        // Stop nulls audioHandle before awaiting stop(); a fast Send during that
        // await must wait on the in-flight stop() rather than enqueue without it.
        let resolveStop;
        const audBlob = new Blob([new Uint8Array([5, 6])], { type: 'audio/webm' });
        const audioHandle = {
            stop: vi.fn(() => new Promise((r) => { resolveStop = () => r(audBlob); })),
            cancel: vi.fn(),
        };
        window.MediaCapture = { pickPhoto: vi.fn(), recordAudio: vi.fn().mockResolvedValue(audioHandle) };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        const ta = q('.wg-feedback-modal__textarea');
        ta.value = 'note';
        ta.dispatchEvent(new window.Event('input', { bubbles: true }));

        const recBtn = q('[data-feedback-record]');
        click(recBtn);          // start recording
        await flush();
        click(recBtn);          // Stop — stop() stays pending
        await flush();
        click(q('[data-feedback-choice="send"]')); // Send while stop() still resolving
        await flush();
        resolveStop();          // recording finalizes after Send began
        await flush();

        expect(audioHandle.stop).toHaveBeenCalledTimes(1);
        expect(enqueueFeedback).toHaveBeenCalledTimes(1);
        const bundle = enqueueFeedback.mock.calls[0][0];
        expect(bundle.attachments.map((a) => a.type)).toContain('audio');
        expect(new Uint8Array(bundle.attachments.find((a) => a.type === 'audio').bytes))
            .toEqual(new Uint8Array([5, 6]));
    });

    it('Cancel during an active recording releases the mic (settle cancels the handle)', async () => {
        const audioHandle = { stop: vi.fn(), cancel: vi.fn() };
        window.MediaCapture = { pickPhoto: vi.fn(), recordAudio: vi.fn().mockResolvedValue(audioHandle) };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        const recBtn = q('[data-feedback-record]');
        click(recBtn);          // start recording
        await flush();
        expect(recBtn.getAttribute('data-feedback-record')).toBe('recording'); // handle set
        click(q('[data-feedback-choice="cancel"]')); // Cancel with a recording in progress

        // settle() must cancel the live handle — the exact mic-leak this UI prevents.
        expect(audioHandle.cancel).toHaveBeenCalled();
        expect(audioHandle.stop).not.toHaveBeenCalled();
        expect(enqueueFeedback).not.toHaveBeenCalled();
    });

    it('Cancel during an in-flight send does not enqueue', async () => {
        // stop() stays pending so send() is suspended mid-flight; Cancel fires
        // during that await. The feedback must NOT be enqueued behind the modal.
        let resolveStop;
        const audioHandle = {
            stop: vi.fn(() => new Promise((r) => { resolveStop = () => r(new Blob([new Uint8Array([1])], { type: 'audio/webm' })); })),
            cancel: vi.fn(),
        };
        window.MediaCapture = { pickPhoto: vi.fn(), recordAudio: vi.fn().mockResolvedValue(audioHandle) };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        q('.wg-feedback-modal__textarea').value = 'note';
        click(q('[data-feedback-record]'));   // start recording
        await flush();
        click(q('[data-feedback-choice="send"]'));  // send() suspends on stop()
        await flush();
        click(q('[data-feedback-choice="cancel"]')); // cancel while send is in flight
        resolveStop();
        await flush();

        expect(enqueueFeedback).not.toHaveBeenCalled();
    });

    it('renders as a kit sheet on the ModalManager stack: the close X in the header, Send in the foot', async () => {
        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        const modal = q('#feedback-modal');
        expect(modal.classList.contains('wg-sheet')).toBe(true);
        const close = q('#feedback-modal .wg-sheethead__acts [data-feedback-choice="cancel"]');
        expect(close.className).toBe('wg-btn wg-btn--ghost wg-btn--icon');
        expect(close.getAttribute('aria-label')).toBe('Close');
        expect(close.querySelector('.wg-ico[data-icon="x"]')).toBeTruthy();
        expect(q('#feedback-modal .wg-sheet__foot [data-feedback-choice="send"]').className).toContain('wg-btn--primary');
        expect(window.ModalManager.isAnyOpen()).toBe(true);
        // Single dim: the stack's #modal-overlay dims, the own backdrop is
        // the transparent tap-catcher (rule pinned in features.trial-consent).
        expect(q('.mt-confirm-backdrop').classList.contains('wg-sheet-backdrop')).toBe(true);

        // Back / Esc route through the stack's registered closer.
        expect(window.ModalManager.closeTopMostVisibleModal()).toBe(true);
        expect(q('#feedback-modal')).toBeFalsy();
        expect(enqueueFeedback).not.toHaveBeenCalled();
    });

    it('Cancel and Escape close without calling enqueue', async () => {
        await mountFeedbackLauncher({});

        click(q('#feedback-launcher'));
        q('.wg-feedback-modal__textarea').value = 'x';
        click(q('[data-feedback-choice="cancel"]'));
        expect(q('#feedback-modal')).toBeFalsy();

        click(q('#feedback-launcher'));
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
        expect(q('#feedback-modal')).toBeFalsy();

        expect(enqueueFeedback).not.toHaveBeenCalled();
    });

    it('ignores a second Record tap while the first is still starting (no double mic)', async () => {
        let resolveRec;
        const audBlob = new Blob([new Uint8Array([9])], { type: 'audio/webm' });
        const audioHandle = { stop: vi.fn().mockResolvedValue(audBlob), cancel: vi.fn() };
        const recordAudio = vi.fn(() => new Promise((r) => { resolveRec = () => r(audioHandle); }));
        window.MediaCapture = { pickPhoto: vi.fn(), recordAudio };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        const recBtn = q('[data-feedback-record]');
        click(recBtn);          // starts recording (getUserMedia still pending)
        click(recBtn);          // second tap while starting — must be a no-op
        resolveRec();
        await flush();
        expect(recordAudio).toHaveBeenCalledTimes(1);
    });

    it('releases the mic if the modal closes while a recording is still starting', async () => {
        let resolveRec;
        const audioHandle = { stop: vi.fn(), cancel: vi.fn() };
        const recordAudio = vi.fn(() => new Promise((r) => { resolveRec = () => r(audioHandle); }));
        window.MediaCapture = { pickPhoto: vi.fn(), recordAudio };

        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        click(q('[data-feedback-record]'));            // start (getUserMedia pending)
        click(q('[data-feedback-choice="cancel"]'));   // close modal mid-start
        expect(q('#feedback-modal')).toBeFalsy();
        resolveRec();
        await flush();
        // settle() ran while audioHandle was still null, so the handler itself
        // must cancel once recordAudio resolves — or the mic records forever.
        expect(audioHandle.cancel).toHaveBeenCalled();
        expect(audioHandle.stop).not.toHaveBeenCalled();
    });

    describe('Attach the app log (bd med-vjxz.4)', () => {
        // A fake shell: the native foundation's has()/call() as native/index.js
        // exposes them under every capability global's __native.
        function shell(ops, log) {
            const call = vi.fn(async (op) => {
                if (op !== 'diag.read') throw new Error('unexpected op ' + op);
                return log;
            });
            window.MediaCapture = {
                pickPhoto: vi.fn(),
                __native: { has: vi.fn(async (op) => ops.includes(op)), call },
            };
            return call;
        }
        async function openWithText(text) {
            await mountFeedbackLauncher({});
            click(q('#feedback-launcher'));
            await flush();
            const ta = q('.wg-feedback-modal__textarea');
            ta.value = text;
            ta.dispatchEvent(new window.Event('input', { bubbles: true }));
        }

        it('shows no checkbox on the web (no foundation) or in a shell without diag.read', async () => {
            await openWithText('x');
            expect(q('[data-feedback-log]')).toBeNull();
            click(q('[data-feedback-choice="cancel"]'));

            shell(['diag.append'], 'log');
            await openWithText('x');
            expect(q('[data-feedback-log]')).toBeNull();
        });

        it('shows the off switch and its caption in a shell listing diag.read', async () => {
            shell(['diag.read'], 'log');
            await openWithText('x');
            const box = q('[data-feedback-log]');
            expect(box).toBeTruthy();
            expect(box.type).toBe('checkbox');
            expect(box.getAttribute('role')).toBe('switch');
            expect(box.getAttribute('aria-label')).toBe('Attach the app log');
            expect(box.closest('label').className).toBe('wg-toggle');
            expect(box.checked).toBe(false);
            const row = box.closest('.wg-setting');
            expect(row.querySelector('.wg-setting__title').textContent).toBe('Attach the app log');
            expect(row.querySelector('.wg-setting__desc').textContent).toBe('App events, error codes, app version and phone details. No health entries, no account name.');
        });

        it('ticked: Send adds one text/plain log attachment carrying the diag.read reply', async () => {
            const call = shell(['diag.read'], 'visible\nhidden\n');
            await openWithText('it reloaded');
            q('[data-feedback-log]').checked = true;
            click(q('[data-feedback-choice="send"]'));
            await flush();

            expect(call).toHaveBeenCalledWith('diag.read');
            const bundle = enqueueFeedback.mock.calls[0][0];
            expect(bundle.text).toBe('it reloaded');
            expect(bundle.attachments).toHaveLength(1);
            const [log] = bundle.attachments;
            expect(log.type).toBe('log');
            expect(log.mime).toBe('text/plain');
            expect(new TextDecoder().decode(log.bytes)).toBe('visible\nhidden\n');
        });

        it('scrubs what a pre-redaction line still carries: path labels, tokens, raw Health error text', async () => {
            shell(['diag.read'], '{"path":"/d/vivid-vole","op":"get"}\n{"path":"/d/<sub>"}\nboot /s/Xy9 /mcp/tok/tools /unlock\n'
                + '{"op":"log","line":"[health] write bp failed Systolic 142 \\"bad\\" rejected","x":1}\n'
                + '[health] write batch of 3 failed Weight 80.0 kg\n'
                + JSON.stringify({ line: '[health] write bp failed quota\nSystolic 142' }) + '\n'
                + '{"line":"[health] write weight failed quota"}\n[health] write bp failed no result\n'
                // Operator-resolvable hashes (breakage review): label tag, credential tag, push fingerprint.
                + '{"op":"get","rp":"<sub-ab12cd>.<base>","result":"ok","id":"0f9e8d","match":true}\n'
                + JSON.stringify({ e: JSON.stringify({ id: 'a1b2c3' }) }) + '\n'
                + 'shell push token deadbeef\n');
            await openWithText('x');
            q('[data-feedback-log]').checked = true;
            click(q('[data-feedback-choice="send"]'));
            await flush();

            const text = new TextDecoder().decode(enqueueFeedback.mock.calls[0][0].attachments[0].bytes);
            expect(text).toBe('{"path":"/d/<sub>","op":"get"}\n{"path":"/d/<sub>"}\nboot /s/<token> /mcp/<token>/tools /unlock\n'
                + '{"op":"log","line":"[health] write bp failed <redacted>","x":1}\n'
                + '[health] write batch of 3 failed <redacted>\n'
                + '{"line":"[health] write bp failed <redacted>"}\n'
                + '{"line":"[health] write weight failed quota"}\n[health] write bp failed no result\n'
                + '{"op":"get","rp":"<sub>.<base>","result":"ok","id":"<tag>","match":true}\n'
                + JSON.stringify({ e: JSON.stringify({ id: '<tag>' }) }) + '\n'
                + 'shell push token <tag>\n');
        });

        it('unticked: no diag.read call and the bundle is as before', async () => {
            const call = shell(['diag.read'], 'secret log');
            await openWithText('plain');
            click(q('[data-feedback-choice="send"]'));
            await flush();

            expect(call).not.toHaveBeenCalled();
            expect(enqueueFeedback.mock.calls[0][0]).toEqual({ text: 'plain', attachments: [] });
        });
    });

    describe('Attach recent app error lines (bd med-kk1q.5)', () => {
        // errorLines mirrors cloud-boot.js's getter: a copy of its filtered
        // ring buffer (already-sanitised strings), read on open and on Send.
        async function open(lines, text = 'x') {
            await mountFeedbackLauncher({}, undefined, lines ? { errorLines: () => lines.slice() } : undefined);
            click(q('#feedback-launcher'));
            const ta = q('.wg-feedback-modal__textarea');
            ta.value = text;
            ta.dispatchEvent(new window.Event('input', { bubbles: true }));
        }

        it('shows no checkbox without a buffer (local mode) or with an empty one', async () => {
            await open(null);
            expect(q('[data-feedback-errors]')).toBeNull();
            click(q('[data-feedback-choice="cancel"]'));
            await open([]);
            expect(q('[data-feedback-errors]')).toBeNull();
        });

        it('shows the off switch and the approved caption when a line was logged', async () => {
            await open(['t [cloud-boot] post-unlock boot failed']);
            const box = q('[data-feedback-errors]');
            expect(box.type).toBe('checkbox');
            expect(box.getAttribute('role')).toBe('switch');
            expect(box.getAttribute('aria-label')).toBe('Attach recent app error lines');
            expect(box.checked).toBe(false);
            const row = box.closest('.wg-setting');
            expect(row.querySelector('.wg-setting__title').textContent).toBe('Attach recent app error lines');
            expect(row.querySelector('.wg-setting__desc').textContent).toBe('What failed in the app, and when. Nothing you typed.');
        });

        it('"What\'s sent" shows only where Settings has the privacy section, and takes the user there', async () => {
            await open(['t [cloud-boot] x']);
            expect(q('[data-feedback-sent]').hidden).toBe(true);
            click(q('[data-feedback-choice="cancel"]'));

            const section = document.createElement('section');
            section.className = 'wg-settings-privacy';
            document.body.appendChild(section);
            // Mirrors settings.js's window.SettingsView.openSettingsPage(name):
            // pushes the [data-settings-page=name] page (here only recorded).
            window.SettingsView = { openSettingsPage: vi.fn() };
            await open(['t [cloud-boot] x']);
            const link = q('[data-feedback-sent]');
            expect(link.hidden).toBe(false);
            click(link);
            expect(q('#feedback-modal')).toBeNull();
            expect(window.SettingsView.openSettingsPage).toHaveBeenCalledWith('operator');
            delete window.SettingsView;
            section.remove();
        });

        it('unticked: the bundle is exactly as before', async () => {
            await open(['t [cloud-boot] x'], 'plain');
            click(q('[data-feedback-choice="send"]'));
            await flush();
            expect(enqueueFeedback.mock.calls[0][0]).toEqual({ text: 'plain', attachments: [] });
        });

        it('ticked: the bundle carries the lines; the box is unticked again on the next open', async () => {
            await open(['t [cloud-boot] x', 't [cloud shim] y'], 'it broke');
            q('[data-feedback-errors]').checked = true;
            click(q('[data-feedback-choice="send"]'));
            await flush();
            expect(enqueueFeedback.mock.calls[0][0]).toEqual({ text: 'it broke', attachments: [], errorLines: ['t [cloud-boot] x', 't [cloud shim] y'] });
            click(q('#feedback-launcher'));
            expect(q('[data-feedback-errors]').checked).toBe(false);
        });
    });

    describe('Report an AI answer (kit RA2/RA3, bd med-w6gx.44)', () => {
        const ANSWER = 'White rice, cooked, 160 g, 208 kcal\nBroccoli with olive oil, 120 g, 117 kcal';
        const FIRST_LINE = 'About an AI answer: meal review';
        // Mirrors web/static/js/core/utils.js:705 reportAnswer: the event on the
        // launcher row, detail { about, answer: lines joined by \n }.
        async function report(answer = ANSWER) {
            await mountFeedbackLauncher({});
            q('#feedback-launcher').dispatchEvent(new window.CustomEvent('feedback:report-answer', { detail: { about: 'meal review', answer } }));
        }
        const box = () => q('.wg-feedback-modal__textarea');
        const send = async () => { click(q('[data-feedback-choice="send"]')); await flush(); };

        it('RA2: opens with the title, the question and one line; nothing attached; Send sends exactly that line', async () => {
            await report();
            expect(q('#feedback-modal .wg-sheethead__title').textContent).toBe('Report an AI answer');
            expect(q('#feedback-modal .wg-label').textContent).toBe('What is wrong with it?');
            // One note; its second half is hidden with an account (.wg-local-only).
            expect(q('#feedback-modal .wg-hint').firstChild.textContent).toBe('Sent as you see it, plus the app version.');
            const local = document.querySelectorAll('#feedback-modal .wg-local-only');
            expect(Array.from(local, (el) => el.textContent)).toEqual([' It goes encrypted to the developer through our server; the server can\'t read it.']);
            expect(local[0].parentElement).toBe(q('#feedback-modal .wg-hint'));
            expect(Array.from(document.querySelectorAll('.wg-feedback-modal__capture button')).map((b) => b.textContent))
                .toEqual(['Add the answer', 'Attach image']);
            expect(box().value).toBe(FIRST_LINE);
            expect(q('[data-feedback-chip]').textContent).toBe('');
            expect(enqueueFeedback).not.toHaveBeenCalled();
            await send();
            expect(enqueueFeedback.mock.calls[0][0]).toEqual({ text: FIRST_LINE, attachments: [] });
        });

        it('RA3: "Add the answer" puts it in the box after what was typed, then goes; an edit is what is sent', async () => {
            await report();
            box().value = `${FIRST_LINE}\n\nThe rice was about 300 g.`;
            click(q('[data-feedback-add-answer]'));
            expect(box().value).toBe(`${FIRST_LINE}\n\nThe rice was about 300 g.\n\nThe answer:\n${ANSWER}`);
            expect(q('[data-feedback-add-answer]')).toBeNull();
            expect(enqueueFeedback).not.toHaveBeenCalled();
            box().value = 'Only the rice is wrong';
            await send();
            expect(enqueueFeedback.mock.calls[0][0]).toEqual({ text: 'Only the rice is wrong', attachments: [] });
        });

        it('no "Add the answer" when the AI found nothing', async () => {
            await report('');
            expect(q('[data-feedback-add-answer]')).toBeNull();
            expect(box().value).toBe(FIRST_LINE);
        });

        it('a later Send feedback opens empty, after a close and after a send', async () => {
            for (const leave of ['cancel', 'send']) {
                await report();
                click(q('[data-feedback-add-answer]'));
                click(q(`[data-feedback-choice="${leave}"]`));
                await flush();
                click(q('#feedback-launcher'));
                expect(q('#feedback-modal .wg-sheethead__title').textContent).toBe('Send feedback');
                expect(box().value).toBe('');
                expect(q('#feedback-modal .wg-label')).toBeNull();
                expect(q('#feedback-modal .wg-hint')).toBeNull();
                expect(q('[data-feedback-add-answer]')).toBeNull();
                expect(q('[data-feedback-choice="send"]').disabled).toBe(true);
                click(q('[data-feedback-choice="cancel"]'));
            }
        });
    });

    it('hides the Record button when recordAudio is unavailable (graceful degradation)', async () => {
        window.MediaCapture = { pickPhoto: vi.fn() }; // no recordAudio
        await mountFeedbackLauncher({});
        click(q('#feedback-launcher'));
        expect(q('[data-feedback-record]')).toBeFalsy();
        expect(q('[data-feedback-attach="image"]')).toBeTruthy();
    });
});
