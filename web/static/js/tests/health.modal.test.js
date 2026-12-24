// Wandergeek Edit-note modal tests (Phase 8, Task 8).
//
// Covers the new `#note-modal` shell:
//   • markup uses `.wg-modal` + `.wg-health-modal__*` wrappers with a
//     dual-line eyebrow + mono title, gloss-inset textarea wrap, and a
//     Save + the shared close X in the header (med-q7k2: the X, keeping the
//     #note-modal-cancel-btn id, is the sole header dismiss control).
//   • opening via editNote(note) populates the textarea, sets the title to
//     "Edit note", and reveals the modal.
//   • cancel button closes the modal (modal-controller history wiring
//     preserved via the modal-overlay class change).
//   • submit POSTs the new content first, then DELETEs the original — the
//     happy path closes the modal, invalidates the notes tag, and reloads.
//   • a failed POST does NOT issue the DELETE and leaves the modal open so
//     the user can retry without losing the original note.
//   • round-trip: editing a note prefills the textarea with its content;
//     submitting an unchanged value short-circuits without a network call.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';
import { slowWrites } from './helpers/slow-writes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_PATH = path.resolve(__dirname, '../../../../web/static/index.html');
const CSS_PATH = path.resolve(__dirname, '../../../../web/static/css/styles.css');

function flushPromises() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Edit-note modal (Phase 8, Task 8)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    describe('markup (index.html)', () => {
        it('note-modal uses the generic .wg-modal + .wg-health-modal shell', () => {
            const html = fs.readFileSync(INDEX_PATH, 'utf8');
            const m = html.match(/<mt-modal[^>]*id="note-modal"[^>]*>/);
            expect(m, 'expected #note-modal declaration').not.toBeNull();
            expect(m[0]).toMatch(/wg-modal/);
            expect(m[0]).toMatch(/wg-health-modal/);
            expect(m[0]).toMatch(/\bhidden\b/);
        });

        it('renders as a kit sheet: .wg-sheethead (eyebrow + title, Save + close X top-right), gloss-inset textarea wrap', () => {
            const { document } = env;
            const modal = document.getElementById('note-modal');
            expect(modal).not.toBeNull();
            expect(modal.classList.contains('wg-sheet')).toBe(true);

            const header = modal.querySelector(':scope > .wg-sheethead');
            expect(header).not.toBeNull();

            const eyebrow = document.getElementById('note-modal-eyebrow');
            expect(eyebrow.classList.contains('wg-eyebrow')).toBe(true);
            const title = document.getElementById('note-modal-title');
            expect(title.classList.contains('wg-sheethead__title')).toBe(true);

            expect(document.getElementById('note-modal-close-btn')).toBeNull();

            const textarea = document.getElementById('note-modal-textarea');
            expect(textarea).not.toBeNull();
            expect(textarea.tagName).toBe('TEXTAREA');
            expect(textarea.parentElement.classList.contains('wg-gloss--inset')).toBe(true);
            expect(textarea.parentElement.classList.contains('wg-health-modal__input-wrap')).toBe(true);
            expect(document.getElementById('note-form').classList.contains('wg-sheet__body')).toBe(true);

            const cancelBtn = document.getElementById('note-modal-cancel-btn');
            const saveBtn = document.getElementById('note-modal-save-btn');
            expect(cancelBtn.classList.contains('wg-btn--ghost')).toBe(true);
            expect(saveBtn.classList.contains('wg-btn--primary')).toBe(true);
            expect(saveBtn.textContent.trim()).toBe('Save');
            expect(saveBtn.getAttribute('type')).toBe('submit');
            expect(saveBtn.getAttribute('form')).toBe('note-form');

            const actions = header.querySelector('.wg-sheethead__acts');
            // The close X and Save live inside the header so they stay visible above a focused mobile keyboard.
            expect(cancelBtn.parentElement).toBe(actions);
            expect(saveBtn.parentElement).toBe(actions);
            // The X trails Save (med-q7k2).
            const children = Array.from(actions.children);
            expect(children.indexOf(cancelBtn)).toBeGreaterThan(children.indexOf(saveBtn));
            expect(cancelBtn.getAttribute('aria-label')).toBe('Close');
        });

        it('styles.css keeps the .wg-health-modal__* body rules and drops the per-modal header ones', () => {
            const css = fs.readFileSync(CSS_PATH, 'utf8');
            expect(css).toMatch(/\.wg-health-modal__body\s*\{/);
            expect(css).toMatch(/\.wg-health-modal__input-wrap\s*\{/);
            expect(css).toMatch(/\.wg-health-modal__textarea\s*\{/);
            expect(css).not.toMatch(/\.wg-health-modal__(header|heading|eyebrow|title)/);
        });
    });

    describe('editNote()', () => {
        it('opens the modal, sets the Edit-note title, and prefills the textarea', () => {
            const { window, document } = env;
            window.editNote({ id: 42, content: 'felt good after run' });

            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(false);
            expect(document.getElementById('note-modal-title').textContent).toBe('Edit note');
            expect(document.getElementById('note-modal-textarea').value).toBe('felt good after run');
        });

        it('handles a note with empty content gracefully', () => {
            const { window, document } = env;
            window.editNote({ id: 7, content: '' });
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(false);
            expect(document.getElementById('note-modal-textarea').value).toBe('');
        });
    });

    describe('cancel wiring', () => {
        it('cancel button closes the modal', () => {
            const { window, document } = env;
            window.editNote({ id: 1, content: 'hi' });
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(false);
            document.getElementById('note-modal-cancel-btn').click();
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(true);
        });

        it('opening the modal toggles the modal-overlay (modal-controller history wiring)', () => {
            const { window, document } = env;
            window.editNote({ id: 1, content: 'hi' });
            expect(document.getElementById('modal-overlay').classList.contains('hidden')).toBe(false);

            // Simulate the Telegram BackButton flow.
            window.ModalManager.closeTopMostVisibleModal();
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(true);
        });
    });

    describe('handleEditNoteSubmit()', () => {
        it('POSTs the replacement, DELETEs the original, invalidates notes, and closes the modal', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 99 });
            const invalidateSpy = vi.fn().mockResolvedValue(undefined);
            const loadNotesSpy = vi.fn();

            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = invalidateSpy;
            window.loadNotes = loadNotesSpy;

            window.editNote({ id: 17, content: 'first version' });
            document.getElementById('note-modal-textarea').value = 'second version';

            await window.handleEditNoteSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(2);
            const [postUrl, postMethod, postPayload] = apiCallSpy.mock.calls[0];
            expect(postUrl).toBe('/api/notes');
            expect(postMethod).toBe('POST');
            expect(postPayload).toEqual({ content: 'second version' });

            const [delUrl, delMethod] = apiCallSpy.mock.calls[1];
            expect(delUrl).toBe('/api/notes/17');
            expect(delMethod).toBe('DELETE');

            expect(invalidateSpy).toHaveBeenCalledWith(['health-notes', 'gamification']);
            expect(loadNotesSpy).toHaveBeenCalledTimes(1);
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(true);
        });

        it('skips the DELETE when POST fails so the original note is not lost', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValueOnce(null);
            const invalidateSpy = vi.fn().mockResolvedValue(undefined);
            const loadNotesSpy = vi.fn();

            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = invalidateSpy;
            window.loadNotes = loadNotesSpy;

            window.editNote({ id: 21, content: 'original' });
            document.getElementById('note-modal-textarea').value = 'edited';

            await window.handleEditNoteSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(1);
            expect(apiCallSpy.mock.calls[0][1]).toBe('POST');
            // No success-path invalidateTags(['health-notes']) call. The
            // optimistic rollback path may issue its own invalidateTags(tags)
            // as a refresh signal, but the success-path tag set must not fire.
            expect(invalidateSpy).not.toHaveBeenCalledWith(['health-notes']);
            expect(loadNotesSpy).not.toHaveBeenCalled();
            // Modal stays open so the user can retry.
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(false);
        });

        it('does not POST when the textarea is empty and surfaces an alert', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn();
            window.apiCall = apiCallSpy;
            window.safeAlert = vi.fn();

            window.editNote({ id: 33, content: 'something' });
            document.getElementById('note-modal-textarea').value = '   ';

            await window.handleEditNoteSubmit({ preventDefault() {} });

            expect(apiCallSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalled();
        });

        it('short-circuits when content is unchanged — no network calls, modal still closes', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn();
            window.apiCall = apiCallSpy;

            window.editNote({ id: 44, content: 'unchanged' });
            // Textarea is already prefilled to 'unchanged' by editNote().

            await window.handleEditNoteSubmit({ preventDefault() {} });

            expect(apiCallSpy).not.toHaveBeenCalled();
            expect(document.getElementById('note-modal').classList.contains('hidden')).toBe(true);
        });

        it('clicking Save submits the form (form/submit wiring)', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 100 });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadNotes = vi.fn();

            window.editNote({ id: 55, content: 'old body' });
            document.getElementById('note-modal-textarea').value = 'new body';

            const form = document.getElementById('note-form');
            const submitEvent = new window.Event('submit', { bubbles: true, cancelable: true });
            form.dispatchEvent(submitEvent);

            await flushPromises();
            await flushPromises();

            expect(apiCallSpy).toHaveBeenCalled();
            expect(apiCallSpy.mock.calls[0][1]).toBe('POST');
        });
    });

    describe('Save pressed again during a slow save (bd med-xngb)', () => {
        let store;
        let save;
        let text;
        const enter = () => env.document.getElementById('note-form')
            .dispatchEvent(new env.window.Event('submit', { bubbles: true, cancelable: true }));
        const hidden = () => env.document.getElementById('note-modal').classList.contains('hidden');
        const notes = () => store.stored.map((n) => n.content);

        beforeEach(() => {
            store = slowWrites(env.window, '/api/notes', [{ id: 17, content: 'first' }, { id: 18, content: 'other' }]);
            env.window.loadNotes = vi.fn();
            save = env.document.getElementById('note-modal-save-btn');
            text = env.document.getElementById('note-modal-textarea');
        });

        it('an edited note is stored once; the button is dead until the sheet closes', async () => {
            env.window.editNote({ id: 17, content: 'first' });
            text.value = 'second';
            save.click();
            save.click();
            enter();
            await store.settle();
            expect(save.disabled).toBe(true);
            save.click();
            await store.answer();
            expect(notes()).toEqual(['other', 'second']);
            expect(hidden()).toBe(true);
        });

        it('after a failed or refused save the button works again and the text is still there', async () => {
            env.window.safeAlert = vi.fn();
            env.window.editNote({ id: 17, content: 'first' });
            text.value = '  ';
            save.click();
            await store.settle();
            expect(env.window.safeAlert).toHaveBeenCalled();
            expect(save.disabled).toBe(false);
            text.value = 'second';
            save.click();
            await store.answer(false);
            expect(hidden()).toBe(false);
            expect(text.value).toBe('second');
            expect(save.disabled).toBe(false);
            save.click();
            await store.answer();
            expect(notes()).toEqual(['other', 'second']);
        });

        it('closed by Back during the save and opened for another note: that one stays open and is stored', async () => {
            env.window.editNote({ id: 17, content: 'first' });
            text.value = 'second';
            save.click();
            await store.settle();
            env.window.ModalManager.note.close();
            env.window.editNote({ id: 18, content: 'other' });
            text.value = 'other, longer';
            await store.answer();
            expect(hidden()).toBe(false);
            expect(text.value).toBe('other, longer');
            save.click();
            await store.answer();
            expect(notes()).toEqual(['second', 'other, longer']);
            expect(hidden()).toBe(true);
        });
    });

    describe('local (pending) edit', () => {
        it('purges IndexedDB on a local note edit instead of issuing a DELETE request', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 200 });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadNotes = vi.fn();

            const confirmDeleteSpy = vi.fn().mockResolvedValue(undefined);
            window.MedTrackerDB = { NotesStore: { confirmDelete: confirmDeleteSpy } };
            window.SyncManager = { updateStatus: vi.fn() };

            window.editNote({ id: 'local_88', content: 'pending body', isLocal: true });
            document.getElementById('note-modal-textarea').value = 'replacement body';

            await window.handleEditNoteSubmit({ preventDefault() {} });

            expect(confirmDeleteSpy).toHaveBeenCalledWith(88);
            expect(apiCallSpy).toHaveBeenCalledTimes(1);
            expect(apiCallSpy.mock.calls[0][1]).toBe('POST');
        });
    });
});
