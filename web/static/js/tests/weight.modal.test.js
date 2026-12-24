// Wandergeek Weight edit-modal tests (Phase 6, Task 6).
//
// Covers the rewritten `#weight-modal` shell:
//   • markup uses `.wg-modal` + `.wg-weight-modal__*` wrappers with a dual-line
//     mono header, gloss-inset input wraps, a kg/lb unit-toggle pill pair; the
//     header is the kit .wg-sheethead (med-xso6.7) with Log/Save + the close X.
//   • opening via showWeightModal() sets the title to "New weight", datetime
//     defaults to now, unit toggle starts on kg.
//   • editWeightLog() prefills fields and swaps the title to "Edit weight".
//   • unit-toggle round-trip (kg → lb → kg) preserves the kg value within
//     rounding tolerance.
//   • handleWeightSubmit() posts kg regardless of the active display unit,
//     invalidates the weight tag, reloads logs, and closes the modal.
//   • modal-controller.js history plumbing is preserved — the cancel button
//     still closes the modal.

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

const KG_PER_LB = 0.45359237;

describe('Edit-weight modal (Phase 6, Task 6)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    describe('markup (index.html)', () => {
        it('weight-modal uses the generic .wg-modal + .wg-weight-modal shell', () => {
            const html = fs.readFileSync(INDEX_PATH, 'utf8');
            const m = html.match(/<mt-modal[^>]*id="weight-modal"[^>]*>/);
            expect(m, 'expected #weight-modal declaration').not.toBeNull();
            expect(m[0]).toMatch(/wg-modal/);
            expect(m[0]).toMatch(/wg-weight-modal/);
        });

        it('renders the mono header (the shared close X dismisses), unit-toggle pill pair, and action bar', () => {
            const { document } = env;
            const modal = document.getElementById('weight-modal');
            expect(modal).not.toBeNull();

            expect(modal.classList.contains('wg-sheet')).toBe(true);
            expect(modal.querySelector(':scope > .wg-sheethead')).not.toBeNull();
            expect(modal.querySelector('.wg-sheethead__title#weight-modal-title')).not.toBeNull();
            expect(modal.querySelector('#weight-modal-close-btn')).toBeNull();

            const unitBtns = modal.querySelectorAll('.wg-weight-modal__unit-btn');
            expect(unitBtns.length).toBe(2);
            const units = Array.from(unitBtns).map((b) => b.getAttribute('data-unit'));
            expect(units).toEqual(['kg', 'lb']);

            const cancelBtn = modal.querySelector('#weight-modal-cancel-btn');
            const saveBtn = modal.querySelector('#weight-modal-save-btn');
            expect(cancelBtn).not.toBeNull();
            expect(saveBtn).not.toBeNull();
            expect(cancelBtn.classList.contains('wg-btn--ghost')).toBe(true);
            expect(saveBtn.classList.contains('wg-btn--primary')).toBe(true);
            expect(saveBtn.parentElement.classList.contains('wg-sheethead__acts')).toBe(true);
            expect(saveBtn.getAttribute('type')).toBe('submit');
            expect(saveBtn.getAttribute('form')).toBe('weight-form');
        });

        it('styles.css no longer carries the per-modal header rules (the kit .wg-sheethead replaced them)', () => {
            const css = fs.readFileSync(CSS_PATH, 'utf8');
            expect(css).not.toMatch(/\.wg-weight-modal__(header|heading|eyebrow|title)/);
        });

        it('index.html does NOT declare the paper-era ruler / weight-display markup', () => {
            const html = fs.readFileSync(INDEX_PATH, 'utf8');
            expect(html).not.toMatch(/id="weight-ruler"/);
            expect(html).not.toMatch(/id="weight-ruler-container"/);
            expect(html).not.toMatch(/class="weight-display/);
        });
    });

    describe('showWeightModal()', () => {
        it('opens the modal, sets the New-entry eyebrow, keeps the Weight title, and seeds datetime + default value', () => {
            const { window, document } = env;
            window.showWeightModal();

            expect(document.getElementById('weight-modal').classList.contains('hidden')).toBe(false);
            expect(document.getElementById('weight-modal-eyebrow').textContent).toBe('New entry');
            expect(document.getElementById('weight-modal-title').textContent).toBe('Weight');
            expect(document.getElementById('weight-modal-save-btn').textContent).toBe('Log');
            expect(document.getElementById('weight-datetime').value).not.toBe('');
            expect(document.getElementById('weight-notes').value).toBe('');
            const valueInput = document.getElementById('weight-value');
            expect(parseFloat(valueInput.value)).toBeGreaterThanOrEqual(30);
            expect(parseFloat(valueInput.value)).toBeLessThanOrEqual(300);
        });

        it('resets the unit toggle to kg on each open', () => {
            const { window, document } = env;
            window.showWeightModal();
            // Flip to lb, close, reopen and expect kg is active again.
            const lbBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="lb"]');
            lbBtn.click();
            expect(lbBtn.getAttribute('aria-pressed')).toBe('true');

            window.closeWeightModal();
            window.showWeightModal();

            const kgBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="kg"]');
            expect(kgBtn.getAttribute('aria-pressed')).toBe('true');
            expect(lbBtn.getAttribute('aria-pressed')).toBe('false');
        });

        it('restores the kg input min/max on reopen after a prior lb toggle', () => {
            const { window, document } = env;
            window.showWeightModal();
            const lbBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="lb"]');
            lbBtn.click();
            const input = document.getElementById('weight-value');
            expect(input.min).toBe('66');
            expect(input.max).toBe('660');

            window.closeWeightModal();
            window.showWeightModal();

            expect(input.min).toBe('30');
            expect(input.max).toBe('300');
        });
    });

    describe('editWeightLog()', () => {
        it('prefills weight, datetime, notes and swaps the eyebrow to Edit entry while the title stays Weight', () => {
            const { window, document } = env;
            const measuredAt = new Date('2026-03-12T09:30:00Z').toISOString();
            window.editWeightLog({
                id: 42, weight: 78.4, measured_at: measuredAt, notes: 'post-run'
            });

            expect(document.getElementById('weight-modal').classList.contains('hidden')).toBe(false);
            expect(document.getElementById('weight-modal-eyebrow').textContent).toBe('Edit entry');
            expect(document.getElementById('weight-modal-save-btn').textContent).toBe('Save');
            expect(document.getElementById('weight-modal-title').textContent).toBe('Weight');
            expect(parseFloat(document.getElementById('weight-value').value)).toBeCloseTo(78.4, 2);
            expect(document.getElementById('weight-notes').value).toBe('post-run');
            expect(document.getElementById('weight-datetime').value).not.toBe('');
        });
    });

    describe('unit toggle', () => {
        it('round-trips kg → lb → kg without drift', () => {
            const { window, document } = env;
            window.showWeightModal();

            const input = document.getElementById('weight-value');
            input.value = '80.0';

            const lbBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="lb"]');
            const kgBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="kg"]');

            lbBtn.click();
            expect(lbBtn.getAttribute('aria-pressed')).toBe('true');
            expect(kgBtn.getAttribute('aria-pressed')).toBe('false');
            const lbVal = parseFloat(input.value);
            expect(lbVal).toBeCloseTo(80.0 / KG_PER_LB, 1);

            kgBtn.click();
            expect(kgBtn.getAttribute('aria-pressed')).toBe('true');
            const kgVal = parseFloat(input.value);
            expect(kgVal).toBeCloseTo(80.0, 1);
        });

        it('marks the active unit button with sun + active modifiers', () => {
            const { window, document } = env;
            window.showWeightModal();
            const kgBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="kg"]');
            const lbBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="lb"]');

            expect(kgBtn.classList.contains('wg-weight-modal__unit-btn--active')).toBe(true);
            expect(kgBtn.classList.contains('wg-gloss--sun')).toBe(true);
            expect(lbBtn.classList.contains('wg-weight-modal__unit-btn--active')).toBe(false);

            lbBtn.click();
            expect(lbBtn.classList.contains('wg-weight-modal__unit-btn--active')).toBe(true);
            expect(lbBtn.classList.contains('wg-gloss--sun')).toBe(true);
            expect(kgBtn.classList.contains('wg-weight-modal__unit-btn--active')).toBe(false);
            expect(kgBtn.classList.contains('wg-gloss--sun')).toBe(false);
        });
    });

    describe('handleWeightSubmit()', () => {
        it('POSTs kg when the unit is kg and closes the modal on success', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 1 });
            const invalidateSpy = vi.fn().mockResolvedValue(undefined);
            const loadWeightSpy = vi.fn();

            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = invalidateSpy;
            window.loadWeightLogs = loadWeightSpy;

            window.showWeightModal();
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '75.3';
            document.getElementById('weight-notes').value = 'morning';

            await window.handleWeightSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(1);
            const [url, method, payload] = apiCallSpy.mock.calls[0];
            expect(url).toBe('/api/weight');
            expect(method).toBe('POST');
            expect(payload.weight).toBeCloseTo(75.3, 2);
            expect(payload.notes).toBe('morning');
            expect(invalidateSpy).toHaveBeenCalledWith(['weight', 'gamification']);
            expect(loadWeightSpy).toHaveBeenCalledTimes(1);
            expect(document.getElementById('weight-modal').classList.contains('hidden')).toBe(true);
        });

        it('converts lb input back to kg before POSTing', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 1 });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadWeightLogs = vi.fn();

            window.showWeightModal();
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '80.0';

            // Flip to lb; input shows lb value now.
            const lbBtn = document.querySelector('.wg-weight-modal__unit-btn[data-unit="lb"]');
            lbBtn.click();
            const displayLb = parseFloat(document.getElementById('weight-value').value);
            expect(displayLb).toBeCloseTo(80.0 / KG_PER_LB, 1);

            await window.handleWeightSubmit({ preventDefault() {} });

            const [, , payload] = apiCallSpy.mock.calls[0];
            expect(payload.weight).toBeCloseTo(80.0, 1);
        });

        // bd med-mysj: iOS comma-locale decimal pads type ',' — type=number
        // dropped it. The field is type=text inputmode=decimal and both
        // separators save the same value; out-of-range no longer has native
        // min/max, so the handler rejects it.
        it.each(['72,5', '72.5'])('saves %s as 72.5 kg', async (typed) => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 1 });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadWeightLogs = vi.fn();

            const input = document.getElementById('weight-value');
            expect(input.type).toBe('text');
            expect(input.getAttribute('inputmode')).toBe('decimal');

            window.showWeightModal();
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            input.value = typed;
            await window.handleWeightSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(1);
            expect(apiCallSpy.mock.calls[0][2].weight).toBe(72.5);
        });

        it('rejects a weight outside the unit range', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn();
            window.apiCall = apiCallSpy;
            window.safeAlert = vi.fn();

            window.showWeightModal();
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '7,25';
            await window.handleWeightSubmit({ preventDefault() {} });

            expect(apiCallSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalledWith('Enter a weight between 30 and 300 kg');
        });

        it('does not POST when required fields are missing', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn();
            window.apiCall = apiCallSpy;
            window.safeAlert = vi.fn();

            window.showWeightModal();
            document.getElementById('weight-datetime').value = '';
            document.getElementById('weight-value').value = '';

            await window.handleWeightSubmit({ preventDefault() {} });
            expect(apiCallSpy).not.toHaveBeenCalled();
        });

        it('editing a server-backed log POSTs the replacement before DELETEing the original', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 2 });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadWeightLogs = vi.fn();

            window.editWeightLog({ id: 17, measured_at: '2026-04-20T08:00:00Z', weight: 81.2, notes: '' });
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '80.1';

            await window.handleWeightSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(2);
            const [postUrl, postMethod, postPayload] = apiCallSpy.mock.calls[0];
            // The edit path tags the POST with ?replaces=<id> so the server
            // excludes the about-to-be-deleted row from the EMA baseline.
            expect(postUrl).toBe('/api/weight?replaces=17');
            expect(postMethod).toBe('POST');
            expect(postPayload.weight).toBeCloseTo(80.1, 2);
            const [delUrl, delMethod] = apiCallSpy.mock.calls[1];
            expect(delUrl).toBe('/api/weight/17');
            expect(delMethod).toBe('DELETE');
        });

        it('skips the DELETE when POST fails so the original row is not lost', async () => {
            const { window, document } = env;
            // First call (POST) returns null (write failure contract in
            // core/api.js). DELETE must NOT be issued — otherwise a failed
            // edit would remove the original without a replacement.
            const apiCallSpy = vi.fn().mockResolvedValueOnce(null);
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            const loadWeightSpy = vi.fn();
            window.loadWeightLogs = loadWeightSpy;

            window.editWeightLog({ id: 99, measured_at: '2026-04-20T08:00:00Z', weight: 81.2, notes: '' });
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '80.1';

            await window.handleWeightSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(1);
            const [postUrl, postMethod] = apiCallSpy.mock.calls[0];
            expect(postUrl).toBe('/api/weight?replaces=99');
            expect(postMethod).toBe('POST');
            expect(loadWeightSpy).not.toHaveBeenCalled();
        });

        it('still completes the edit when DELETE fails after a successful POST (duplicate preferred to data loss)', async () => {
            const { window, document } = env;
            // POST succeeds; DELETE returns null (e.g. network hiccup after
            // the replacement landed). The modal still closes and
            // loadWeightLogs runs so the user sees the new row; the stale
            // original remains and can be deleted from the history list.
            const apiCallSpy = vi.fn()
                .mockResolvedValueOnce({ id: 2 })  // POST
                .mockResolvedValueOnce(null);      // DELETE
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            const loadWeightSpy = vi.fn();
            window.loadWeightLogs = loadWeightSpy;

            window.editWeightLog({ id: 17, measured_at: '2026-04-20T08:00:00Z', weight: 81.2, notes: '' });
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '80.1';

            await window.handleWeightSubmit({ preventDefault() {} });

            expect(apiCallSpy).toHaveBeenCalledTimes(2);
            expect(apiCallSpy.mock.calls[0][1]).toBe('POST');
            expect(apiCallSpy.mock.calls[1][1]).toBe('DELETE');
            expect(loadWeightSpy).toHaveBeenCalledTimes(1);
        });

        it('clears editingWeightLog after a successful edit so a later Save does not DELETE the old row again', async () => {
            const { window, document } = env;
            // First attempt: POST resolves → DELETE resolves → happy path.
            // A synthetic follow-up handleWeightSubmit() (no re-open) should
            // issue only a POST — the previous DELETE already ran.
            const apiCallSpy = vi.fn()
                .mockResolvedValueOnce({ id: 2 })       // POST
                .mockResolvedValueOnce({ ok: true })    // DELETE
                .mockResolvedValueOnce({ id: 3 });      // follow-up POST
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadWeightLogs = vi.fn();

            window.editWeightLog({ id: 17, measured_at: '2026-04-20T08:00:00Z', weight: 81.2, notes: '' });
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '80.1';
            await window.handleWeightSubmit({ preventDefault() {} });

            document.getElementById('weight-datetime').value = '2026-04-22T08:20';
            document.getElementById('weight-value').value = '80.2';
            await window.handleWeightSubmit({ preventDefault() {} });

            // Three calls total: POST, DELETE, then the follow-up POST only.
            expect(apiCallSpy).toHaveBeenCalledTimes(3);
            expect(apiCallSpy.mock.calls[0][1]).toBe('POST');
            expect(apiCallSpy.mock.calls[1][1]).toBe('DELETE');
            expect(apiCallSpy.mock.calls[2][1]).toBe('POST');
        });

        it('editing a local (optimistic) log issues no DELETE request', async () => {
            const { window, document } = env;
            const apiCallSpy = vi.fn().mockResolvedValue({ id: 3 });
            window.apiCall = apiCallSpy;
            window.DataStore.invalidateTags = vi.fn().mockResolvedValue(undefined);
            window.loadWeightLogs = vi.fn();

            window.editWeightLog({
                id: 'local_optimistic_42',
                measured_at: '2026-04-20T08:00:00Z',
                weight: 81.2,
                notes: '',
            });
            document.getElementById('weight-datetime').value = '2026-04-22T08:15';
            document.getElementById('weight-value').value = '80.1';

            await window.handleWeightSubmit({ preventDefault() {} });

            // Local-only ids never reach the server: one POST, no DELETE, and
            // no ?replaces param (there is no server row being replaced).
            expect(apiCallSpy).toHaveBeenCalledTimes(1);
            const [postUrl, postMethod] = apiCallSpy.mock.calls[0];
            expect(postUrl).toBe('/api/weight');
            expect(postMethod).toBe('POST');
        });
    });

    describe('Save pressed again during a slow save (bd med-xngb)', () => {
        const OLD = { id: 17, measured_at: '2026-04-20T08:00:00.000Z', weight: 81.2, notes: '' };
        let store;
        let save;
        const type = (kg, notes = '') => {
            env.document.getElementById('weight-value').value = String(kg);
            env.document.getElementById('weight-notes').value = notes;
        };
        const enter = () => env.document.getElementById('weight-form')
            .dispatchEvent(new env.window.Event('submit', { bubbles: true, cancelable: true }));
        const hidden = () => env.document.getElementById('weight-modal').classList.contains('hidden');
        const weights = () => store.stored.map((r) => r.weight);

        beforeEach(() => {
            store = slowWrites(env.window, '/api/weight', [{ ...OLD }]);
            env.window.loadWeightLogs = vi.fn();
            save = env.document.getElementById('weight-modal-save-btn');
        });

        it.each([
            ['a new entry', () => env.window.showWeightModal(), [81.2, 80.1]],
            ['an edit', () => env.window.editWeightLog({ ...OLD }), [80.1]],
        ])('%s is stored once, by tap and by Enter; the button is dead until the sheet closes', async (_name, open, want) => {
            open();
            type(80.1);
            save.click();
            save.click();
            enter();
            await store.settle();
            expect(save.disabled).toBe(true);
            save.click();
            enter();
            await store.answer();
            expect(weights()).toEqual(want);
            expect(hidden()).toBe(true);
            env.window.showWeightModal();
            expect(save.disabled).toBe(false);
        });

        it('after a failed save the button works again and what was typed is still there', async () => {
            env.window.editWeightLog({ ...OLD });
            type(80.1, 'after breakfast');
            save.click();
            await store.answer(false);
            expect(hidden()).toBe(false);
            expect(env.document.getElementById('weight-value').value).toBe('80.1');
            expect(env.document.getElementById('weight-notes').value).toBe('after breakfast');
            expect(save.disabled).toBe(false);
            save.click();
            await store.answer();
            expect(store.stored).toEqual([expect.objectContaining({ weight: 80.1, notes: 'after breakfast' })]);
        });

        it('after a refused value the button works again', async () => {
            env.window.safeAlert = vi.fn();
            env.window.showWeightModal();
            type('');
            enter();
            await store.settle();
            expect(env.window.safeAlert).toHaveBeenCalled();
            expect(save.disabled).toBe(false);
            type(80.1);
            save.click();
            await store.answer();
            expect(weights()).toEqual([81.2, 80.1]);
        });

        it('closed by Back during the save and opened for another entry: that one stays open and is stored once', async () => {
            const other = { id: 18, measured_at: '2026-04-21T08:00:00.000Z', weight: 90, notes: '' };
            store.stored.push({ ...other });
            env.window.showWeightModal();
            type(80.1);
            save.click();
            await store.settle();
            env.window.ModalManager.weight.close();
            env.window.editWeightLog({ ...other });
            type(91);
            expect(save.disabled).toBe(false);
            save.click();
            await store.settle();
            // The first save lands while the second one still runs.
            store.waiting.shift()(true);
            await store.settle();
            expect(hidden()).toBe(false);
            expect(save.disabled).toBe(true);
            save.click();
            await store.answer();
            expect(weights()).toEqual([81.2, 80.1, 91]);
            expect(hidden()).toBe(true);
        });
    });

    describe('cancel wiring', () => {
        it('cancel button closes the modal (modal-controller history preserved)', () => {
            const { window, document } = env;
            window.showWeightModal();
            expect(document.getElementById('weight-modal').classList.contains('hidden')).toBe(false);
            document.getElementById('weight-modal-cancel-btn').click();
            expect(document.getElementById('weight-modal').classList.contains('hidden')).toBe(true);
        });

    });

    // Round-2 defects Task 4 — #3 (last-logged seed), #4 (focus)
    // (#2 close-icon SVG hydration removed in Plan 2026-04-26 — close-X gone, Cancel dismisses)
    describe('Round-2 Task 4: open-time polish', () => {
        it('seeds the weight input from DataStore weight cache when no in-memory log exists (defect #3)', async () => {
            const { window, document } = env;
            const cachedPayload = {
                logsRes: [
                    { id: 9, measured_at: '2026-04-20T07:00:00Z', weight: 82.5 },
                    { id: 8, measured_at: '2026-04-18T07:00:00Z', weight: 83.1 },
                ]
            };
            window.DataStore.getCached = vi.fn(async (key) => key === 'weight' ? cachedPayload : null);

            window.showWeightModal();
            // showWeightModal kicks off the async DataStore read; flush the
            // microtask queue so the input picks up the cached latest weight.
            await new Promise((resolve) => setTimeout(resolve, 0));

            const input = document.getElementById('weight-value');
            expect(parseFloat(input.value)).toBeCloseTo(82.5, 2);
        });

        it('focuses the weight input on open (defect #4)', () => {
            const { window, document } = env;
            window.showWeightModal();
            const input = document.getElementById('weight-value');
            expect(document.activeElement).toBe(input);
        });

        it('does NOT overwrite an edit-modal value with the async DataStore seed when the edited weight rounds to the 75.0 default', async () => {
            // Regression: editWeightLog() calls showWeightModal() first, which
            // schedules an async seed from DataStore with the baseline =
            // "75.0". editWeightLog then writes the selected row's value. If
            // the row happens to equal 75.0, the baseline guard incorrectly
            // passes and the async callback overwrites the edit with the
            // cached latest weight.
            const { window, document } = env;
            const cachedPayload = {
                logsRes: [
                    { id: 9, measured_at: '2026-04-20T07:00:00Z', weight: 82.5 },
                ]
            };
            window.DataStore.getCached = vi.fn(async (key) => key === 'weight' ? cachedPayload : null);

            window.editWeightLog({ id: 42, measured_at: '2026-04-20T08:00:00Z', weight: 75.0, notes: '' });
            // Flush microtask queue so the async seed resolves.
            await new Promise((resolve) => setTimeout(resolve, 0));

            const input = document.getElementById('weight-value');
            // Must stay at 75.0 (the edit target), not 82.5 (the cached latest).
            expect(parseFloat(input.value)).toBeCloseTo(75.0, 2);
        });

        it('a stale async seed from a prior open cannot overwrite a later session even when the later open skips the fallback branch', async () => {
            // Regression: if the first open finds cachedWeightLogs empty it
            // schedules an async seed keyed by weightModalOpenGen. If the gen
            // only bumps inside the fallback branch, a subsequent open that
            // SKIPs the branch (because cachedWeightLogs is now populated)
            // leaves the gen unchanged — the stale promise resolves with the
            // same gen it captured, passes the check, and overwrites the
            // current input.
            const { window, document } = env;

            // First getCached call (from showWeightModal's async seed) is
            // gated; subsequent calls (e.g. from DataStore.loadSWR) return
            // null so the fresh fetcher path runs normally.
            let resolveFirst;
            const firstGate = new Promise((resolve) => { resolveFirst = resolve; });
            let getCachedCount = 0;
            window.DataStore.getCached = vi.fn(async (key) => {
                if (key !== 'weight') return null;
                getCachedCount += 1;
                if (getCachedCount === 1) {
                    await firstGate;
                    return { logsRes: [{ id: 9, measured_at: '2026-04-20T07:00:00Z', weight: 82.5 }] };
                }
                return null;
            });

            // First open: cachedWeightLogs is empty → fallback branch runs
            // and the async seed stays in flight (gated on firstGate).
            window.showWeightModal();
            window.closeWeightModal();

            // Populate cachedWeightLogs with a fresh 75.0 via loadWeightLogs.
            const apiCallSpy = vi.fn()
                .mockResolvedValueOnce([{ id: 10, measured_at: '2026-04-22T07:00:00Z', weight: 75.0 }])
                .mockResolvedValueOnce({ goal: null });
            window.apiCall = apiCallSpy;
            await window.loadWeightLogs();

            // Second open: cachedWeightLogs is now populated so the fallback
            // branch is SKIPPED. The input is seeded synchronously to 75.0.
            window.showWeightModal();
            const input = document.getElementById('weight-value');
            expect(parseFloat(input.value)).toBeCloseTo(75.0, 2);

            // Release the stale seed from the first open. With the fix,
            // weightModalOpenGen was bumped on the second open, so the stale
            // promise's captured openGen no longer matches and setWeightValue
            // is short-circuited.
            resolveFirst();
            await new Promise((resolve) => setTimeout(resolve, 0));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(parseFloat(input.value)).toBeCloseTo(75.0, 2);
        });

        it('seeds the modal from the newest DataStore-cached weight (defect #3 follow-up)', async () => {
            const { window, document } = env;
            const cachedPayload = {
                logsRes: [
                    { id: 9, measured_at: '2026-04-20T07:00:00Z', weight: 80.0 },
                    { id: 10, measured_at: '2026-04-22T07:00:00Z', weight: 82.5 },
                ]
            };
            window.DataStore.getCached = vi.fn(async (key) => key === 'weight' ? cachedPayload : null);

            window.showWeightModal();
            await new Promise((resolve) => setTimeout(resolve, 0));

            const input = document.getElementById('weight-value');
            expect(parseFloat(input.value)).toBeCloseTo(82.5, 2);
        });
    });
});
