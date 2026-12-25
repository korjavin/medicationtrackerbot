// Each form modal's close X + primary button (Save / Log) must live in the
// header — `.wg-<modal>__header-actions`, or the kit `.wg-sheethead__acts` for
// modals converted to sheets (med-xso6.7) — so they stay visible above a
// focused mobile keyboard, with no legacy body footer row and with the
// documented button IDs still resolving. Flow sheets (workout start, brief,
// invite) put their primary in the keyboard-docked `.wg-sheet__foot`.
// Every content modal dismisses through the same icon-only X (med-q7k2): the
// `*-cancel-btn` ids are kept so handlers keep binding.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';

const cases = [
    {
        name: 'BPModal',
        modalId: 'bp-modal',
        headerActionsClass: 'wg-sheethead__acts',
        sheet: true,
        legacyActionsSelector: '#bp-modal .wg-bp-modal__actions',
        cancelBtnId: 'bp-modal-cancel-btn',
        primaryBtnId: 'bp-modal-save-btn',
        primaryLabel: 'Log',
        formAttr: 'bp-form',
        legacyFormSelector: '#bp-modal button[form="bp-form"]',
        closeBtnId: 'bp-modal-close-btn',
        closeBtnSelector: '#bp-modal .wg-bp-modal__close-btn',
    },
    {
        name: 'EditFoodModal',
        modalId: 'food-modal',
        headerActionsClass: 'wg-sheethead__acts',
        sheet: true,
        legacyActionsSelector: '#food-modal .wg-food-modal__actions',
        cancelBtnId: 'food-modal-cancel-btn',
        primaryBtnId: 'food-modal-save-btn',
        primaryLabel: 'Save',
        closeBtnId: 'food-modal-close-btn',
        closeBtnSelector: '#food-modal .wg-food-modal__close-btn',
    },
    {
        name: 'MedModal',
        modalId: 'med-modal',
        // A pushed page (kit M5): the X leads, Save trails in the .wg-pagebar.
        headerActionsClass: 'wg-pagebar',
        closeLeads: true,
        legacyActionsSelector: '#med-modal .wg-meds-modal__header-actions',
        cancelBtnId: 'med-modal-cancel-btn',
        primaryBtnId: 'med-modal-save-btn',
        primaryLabel: 'Save',
        closeBtnId: 'med-modal-close-btn',
        closeBtnSelector: '#med-modal .wg-meds-modal__close-btn',
    },
    {
        name: 'NoteModal',
        modalId: 'note-modal',
        headerActionsClass: 'wg-sheethead__acts',
        sheet: true,
        legacyActionsSelector: '#note-modal .wg-health-modal__actions',
        cancelBtnId: 'note-modal-cancel-btn',
        primaryBtnId: 'note-modal-save-btn',
        primaryLabel: 'Save',
        formAttr: 'note-form',
        formAttrType: 'submit',
        closeBtnId: 'note-modal-close-btn',
        closeBtnSelector: '#note-modal .wg-health-modal__close-btn',
    },
    {
        name: 'WeightModal',
        modalId: 'weight-modal',
        headerActionsClass: 'wg-sheethead__acts',
        sheet: true,
        legacyActionsSelector: '#weight-modal .wg-weight-modal__actions',
        cancelBtnId: 'weight-modal-cancel-btn',
        primaryBtnId: 'weight-modal-save-btn',
        primaryLabel: 'Log',
        formAttr: 'weight-form',
        formAttrType: 'submit',
        closeBtnId: 'weight-modal-close-btn',
        closeBtnSelector: '#weight-modal .wg-weight-modal__close-btn',
    },
    {
        name: 'WorkoutLibraryModal',
        modalId: 'exercise-library-modal',
        headerActionsClass: 'wg-sheethead__acts',
        sheet: true,
        legacyActionsSelector: '#exercise-library-modal .wg-workouts-library-modal__actions',
        cancelBtnId: 'exercise-library-cancel-btn',
        primaryBtnId: 'exercise-library-save-btn',
        primaryLabel: 'Save',
        closeBtnId: 'exercise-library-close-btn',
    },
    {
        name: 'WorkoutMiBandModal',
        modalId: 'miband-workout-modal',
        headerActionsClass: 'wg-sheethead__acts',
        sheet: true,
        // The legacy `.modal-header > .actions` block this modal used to carry.
        legacyActionsSelector: '#miband-workout-modal .actions',
        cancelBtnId: 'miband-workout-cancel-btn',
        primaryBtnId: 'miband-workout-save-btn',
        primaryLabel: 'Save',
        extraResolvedIds: [
            'miband-workout-id',
            'miband-workout-steps',
            'miband-workout-distance',
            'miband-workout-duration',
            'miband-workout-calories',
            'miband-workout-hr',
            'miband-workout-spo2',
        ],
    },
    // The add-exercise sheet has no primary since med-okwf.3 (tap a row to
    // add); its header is pinned in workout.modal.test.js.
];

describe.each(cases)('$name header-actions', (row) => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    it(`close X and ${row.primaryLabel} live inside .${row.headerActionsClass}`, () => {
        const { document } = env;
        const headerActions = document.querySelector(`#${row.modalId} .${row.headerActionsClass}`);
        expect(headerActions).not.toBeNull();

        const cancelBtn = document.getElementById(row.cancelBtnId);
        const primaryBtn = document.getElementById(row.primaryBtnId);
        expect(cancelBtn).not.toBeNull();
        expect(primaryBtn).not.toBeNull();
        expect(cancelBtn.parentElement).toBe(headerActions);
        expect(primaryBtn.parentElement).toBe(headerActions);
    });

    it('legacy actions body row no longer exists', () => {
        const { document } = env;
        expect(document.querySelector(row.legacyActionsSelector)).toBeNull();
    });

    it('button IDs still resolve so existing handlers keep binding', () => {
        const { document } = env;
        expect(document.getElementById(row.cancelBtnId)).not.toBeNull();
        expect(document.getElementById(row.primaryBtnId)).not.toBeNull();
        for (const extraId of row.extraResolvedIds || []) {
            expect(document.getElementById(extraId)).not.toBeNull();
        }
    });

    it(`the close X is the shared icon button, ${row.closeLeads ? 'leading' : 'trailing'} ${row.primaryLabel}`, () => {
        const { document } = env;
        const headerActions = document.querySelector(`#${row.modalId} .${row.headerActionsClass}`);
        const closeBtn = document.getElementById(row.cancelBtnId);
        const primaryBtn = document.getElementById(row.primaryBtnId);
        expect(closeBtn.className).toBe('wg-btn wg-btn--ghost wg-btn--icon');
        expect(closeBtn.getAttribute('aria-label')).toBe('Close');
        expect(closeBtn.querySelector('.wg-ico[data-icon="x"]')).not.toBeNull();
        expect(closeBtn.textContent.trim()).toBe('');
        const children = Array.from(headerActions.children);
        const closeIdx = children.indexOf(closeBtn);
        const primaryIdx = children.indexOf(primaryBtn);
        expect(closeIdx).toBeGreaterThan(-1);
        if (row.closeLeads) expect(primaryIdx).toBeGreaterThan(closeIdx);
        else expect(closeIdx).toBeGreaterThan(primaryIdx);
    });

    it.skipIf(!row.formAttr)(`Save button keeps form="${row.formAttr}" so it submits from outside the form`, () => {
        const { document } = env;
        const primaryBtn = document.getElementById(row.primaryBtnId);
        expect(primaryBtn.getAttribute('form')).toBe(row.formAttr);
        if (row.formAttrType) {
            expect(primaryBtn.getAttribute('type')).toBe(row.formAttrType);
        }
        if (row.legacyFormSelector) {
            const viaLegacySelector = document.querySelector(row.legacyFormSelector);
            expect(viaLegacySelector).toBe(primaryBtn);
        }
    });

    it.skipIf(!row.closeBtnId)('redundant close-X button is removed from the header', () => {
        const { document } = env;
        expect(document.getElementById(row.closeBtnId)).toBeNull();
        if (row.closeBtnSelector) {
            expect(document.querySelector(row.closeBtnSelector)).toBeNull();
        }
    });

    it.skipIf(!row.bodyBtnIds)('secondary buttons stay in the body, not the header row', () => {
        const { document } = env;
        const headerActions = document.querySelector(`#${row.modalId} .${row.headerActionsClass}`);
        const body = document.querySelector(row.bodySelector);
        expect(body).not.toBeNull();
        for (const id of row.bodyBtnIds) {
            const btn = document.getElementById(id);
            expect(headerActions.contains(btn)).toBe(false);
            expect(body.contains(btn)).toBe(true);
        }
    });

    it.skipIf(!row.wgShellClasses)('modal carries the wg-modal shell classes', () => {
        const { document } = env;
        const modal = document.getElementById(row.modalId);
        for (const cls of row.wgShellClasses) {
            expect(modal.classList.contains(cls)).toBe(true);
        }
    });

    it.skipIf(!row.sheet)('renders as a kit sheet: .wg-sheet > .wg-sheethead, close X + primary .wg-btn, no per-modal header-btn class', () => {
        const { document } = env;
        const modal = document.getElementById(row.modalId);
        expect(modal.classList.contains('wg-modal')).toBe(true);
        expect(modal.classList.contains('wg-sheet')).toBe(true);
        const head = modal.querySelector(':scope > .wg-sheethead');
        expect(head).not.toBeNull();
        expect(head.querySelector('.wg-sheethead__titles .wg-eyebrow')).not.toBeNull();
        expect(head.querySelector('.wg-sheethead__titles .wg-sheethead__title')).not.toBeNull();
        const cancelBtn = document.getElementById(row.cancelBtnId);
        const primaryBtn = document.getElementById(row.primaryBtnId);
        expect(cancelBtn.className).toBe('wg-btn wg-btn--ghost wg-btn--icon');
        expect(primaryBtn.className).toBe('wg-btn wg-btn--primary wg-btn--sm');
        expect(primaryBtn.textContent.trim()).toBe(row.primaryLabel);
        expect(modal.querySelector('[class*="__header-btn"], [class*="__header-actions"]')).toBeNull();
    });
});

describe('flow sheets put their primary in .wg-sheet__foot', () => {
    let env;
    beforeEach(() => { env = loadFrontendEnv(); });
    afterEach(() => { env.cleanup(); env = null; });

    it.each([
        ['workout-start-modal', 'workout-start-dismiss-btn', 'workout-start-now-btn'],
        ['brief-modal', 'brief-cancel-btn', 'brief-print-btn'],
        ['invite-modal', 'invite-close-btn', 'invite-copy-btn'],
        ['food-add-sheet', 'food-add-close-btn', 'food-add-primary-btn'],
    ])('%s: dismiss in the header, one primary in the foot', (modalId, dismissId, primaryId) => {
        const { document } = env;
        const modal = document.getElementById(modalId);
        expect(modal.classList.contains('wg-sheet')).toBe(true);
        expect(document.getElementById(dismissId).parentElement.classList.contains('wg-sheethead__acts')).toBe(true);
        const foot = modal.querySelector(':scope > .wg-sheet__foot');
        expect(foot.contains(document.getElementById(primaryId))).toBe(true);
        expect(modal.querySelectorAll('.wg-btn--primary').length).toBe(1);
        expect(document.getElementById(primaryId).classList.contains('wg-btn--primary')).toBe(true);
    });

    it('docks an open sheet\'s foot above a virtual keyboard (mocked visualViewport)', () => {
        const { window, document } = env;
        window.ModalManager.open('workout-start-modal');
        const sheet = document.getElementById('workout-start-modal');
        expect(sheet.querySelector(':scope > .wg-sheet__foot')).not.toBeNull();

        const root = document.documentElement;
        // A 300px keyboard, iOS-style (med-pe9g): the layout viewport (ICB,
        // clientHeight) stays 800 while innerHeight follows the visual viewport.
        Object.defineProperty(root, 'clientHeight', { value: 800, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 500, configurable: true, writable: true });
        Object.defineProperty(window, 'visualViewport', {
            value: { height: 500, offsetTop: 0, scale: 1 }, configurable: true, writable: true,
        });
        window.WGSheet.dock();
        expect(sheet.classList.contains('wg-scrim--kb')).toBe(true);
        expect(root.style.getPropertyValue('--wg-vv-top')).toBe('0px');
        expect(root.style.getPropertyValue('--wg-vv-h')).toBe('500px');
        // Closed sheets are left alone.
        expect(document.getElementById('bp-modal').classList.contains('wg-scrim--kb')).toBe(false);

        // iOS pans the visual viewport down over the layout one: the sheet
        // follows it (its CSS top is --wg-vv-top + --wg-vv-h), so the header
        // can't scroll off-screen.
        window.visualViewport = { height: 500, offsetTop: 120.4, scale: 1 };
        window.WGSheet.dock();
        expect(root.style.getPropertyValue('--wg-vv-top')).toBe('120px');
        expect(sheet.classList.contains('wg-scrim--kb')).toBe(true);

        // Panned all the way to the layout bottom: still a keyboard (med-ip52).
        window.visualViewport = { height: 500, offsetTop: 300, scale: 1 };
        window.WGSheet.dock();
        expect(sheet.classList.contains('wg-scrim--kb')).toBe(true);

        // Pinch-zoom shrinks the visual viewport too — not a keyboard; the
        // layout-viewport defaults from :root take over.
        window.visualViewport = { height: 500, offsetTop: 0, scale: 2 };
        window.WGSheet.dock();
        expect(sheet.classList.contains('wg-scrim--kb')).toBe(false);
        expect(root.style.getPropertyValue('--wg-vv-h')).toBe('');

        // Keyboard dismissed: undocked, the viewport is the full height again.
        window.visualViewport = { height: 800, offsetTop: 0, scale: 1 };
        window.WGSheet.dock();
        expect(sheet.classList.contains('wg-scrim--kb')).toBe(false);
        expect(root.style.getPropertyValue('--wg-vv-h')).toBe('800px');
    });

    it('coalesces viewport events within a frame into one dock write (med-08it)', () => {
        const { window, document } = env;
        const root = document.documentElement;
        Object.defineProperty(root, 'clientHeight', { value: 800, configurable: true });
        Object.defineProperty(window, 'visualViewport', {
            value: { height: 500, offsetTop: 0, scale: 1 }, configurable: true, writable: true,
        });
        let flush = null;
        let queued = 0;
        window.requestAnimationFrame = (cb) => { queued++; flush = cb; return queued; };
        const writes = [];
        const set = root.style.setProperty.bind(root.style);
        root.style.setProperty = (n, v) => { writes.push(n); return set(n, v); };

        window.WGSheet.schedule();
        window.WGSheet.schedule();
        window.WGSheet.schedule();
        expect(queued).toBe(1);
        expect(writes).toEqual([]);
        flush();
        expect(writes).toEqual(['--wg-vv-top', '--wg-vv-h']);

        // Unchanged values on the next frame: no writes.
        window.WGSheet.schedule();
        expect(queued).toBe(2);
        flush();
        expect(writes.length).toBe(2);
    });

    // med-ip52: iOS can leave the keyboard's accessory bar out of the visual
    // viewport, and the foot then sits behind the bar. An inputmode change on
    // the focused field makes WebKit measure again. jsdom has no keyboard; this
    // pins when the dock asks and that the field keeps its own mode.
    it('iOS WebKit only: asks for a fresh keyboard measure at each height not known to be right, inputmode restored', () => {
        const { window, document } = env;
        vi.useFakeTimers();
        const realSet = window.setTimeout;
        const realClear = window.clearTimeout;
        window.setTimeout = setTimeout;
        window.clearTimeout = clearTimeout;
        try {
            Object.defineProperty(document.documentElement, 'clientHeight', { value: 763, configurable: true });
            const keyboard = (height) => {
                Object.defineProperty(window, 'visualViewport', {
                    value: { height, offsetTop: 0, scale: 1 }, configurable: true, writable: true,
                });
                window.WGSheet.dock();
            };
            window.ModalManager.open('food-add-sheet');
            const input = document.getElementById('food-add-search');
            const before = input.getAttribute('inputmode');
            input.focus();
            expect(document.activeElement).toBe(input);
            const modes = [];
            const set = input.setAttribute.bind(input);
            // WebKit's answer to an ask: the bad height becomes the right one.
            // `relapses`: how often the old height then comes back within the wait.
            let answer = null;
            let relapses = 0;
            let count = 0;
            const flip = (n, v) => {
                if (n !== 'inputmode') return;
                modes.push(v);
                if (modes.length !== 1) return;
                count += 1;
                if (!answer) return;
                const old = window.visualViewport.height;
                setTimeout(() => keyboard(answer), 500);
                if (relapses > 0) { relapses -= 1; setTimeout(() => keyboard(old), 1000); }
            };
            input.setAttribute = (n, v) => { flip(n, v); set(n, v); };
            const asks = () => {
                count = 0;
                for (let i = 0; i < 100; i += 1) { modes.length = 0; vi.advanceTimersByTime(100); }
                return count;
            };

            // Android, desktop: never.
            keyboard(401);
            expect(asks()).toBe(0);

            Object.defineProperty(window, 'CSS', {
                value: { supports: (prop, value) => prop === '-webkit-touch-callout' && value === 'none' },
                configurable: true, writable: true,
            });
            answer = 401;
            // Heights that follow each other quickly are one ask, for the last;
            // the corrected height is asked about once more, then it is quiet.
            keyboard(428);
            keyboard(469);
            expect(asks()).toBe(2);
            expect(window.visualViewport.height).toBe(401);
            expect(input.getAttribute('inputmode')).toBe(before);
            keyboard(401);
            expect(asks()).toBe(0);
            // The bad frame again in the same focus is corrected each time.
            for (let i = 0; i < 2; i += 1) {
                keyboard(469);
                expect(asks()).toBe(1);
                expect(window.visualViewport.height).toBe(401);
            }
            // Back again within the wait: not taken as right, asked again.
            relapses = 1;
            keyboard(469);
            expect(asks()).toBe(2);
            expect(window.visualViewport.height).toBe(401);
            // One that always comes back is asked about at a steady, slow rate
            // (every 2.3 s), and is corrected soon after it stops.
            relapses = Infinity;
            keyboard(469);
            asks();
            asks();
            const steady = asks();
            expect(steady).toBeGreaterThanOrEqual(4);
            expect(steady).toBeLessThanOrEqual(5);
            relapses = 0;
            vi.advanceTimersByTime(4000);
            expect(window.visualViewport.height).toBe(401);
            asks();
            // A height iOS insists on is right: one ask, no loop.
            keyboard(763);
            answer = null;
            keyboard(500);
            expect(asks()).toBe(1);
            keyboard(500);
            expect(asks()).toBe(0);

            // The next keyboard starts over; a closed one is left alone.
            keyboard(763);
            expect(asks()).toBe(0);
            keyboard(469);
            input.blur();
            expect(asks()).toBe(0);
            input.focus();
            keyboard(469);
            expect(asks()).toBeGreaterThan(0);
            expect(input.getAttribute('inputmode')).toBe(before);

            // A number pad goes to the other number pad and back, never through letters.
            input.setAttribute('inputmode', 'decimal');
            modes.length = 0;
            keyboard(427);
            vi.advanceTimersByTime(400);
            expect(modes).toEqual(['numeric', 'decimal']);
        } finally {
            window.setTimeout = realSet;
            window.clearTimeout = realClear;
            vi.useRealTimers();
        }
    });

    // med-pe9g, TestFlight 178: focusing the 14px food search zoomed the page
    // (16/14 ≈ 1.14), dock() stood down at scale > 1 and the sheet ran off the
    // screen. jsdom has no zoom; this pins the viewport cap that prevents it.
    it('iOS WebKit only: the viewport gets maximum-scale=1 so a focused field cannot zoom the page', () => {
        const { window, document } = env;
        const meta = document.querySelector('meta[name="viewport"]');
        const original = meta.content;
        // Not iOS (jsdom, Android, desktop): untouched, pinch-zoom limits unchanged.
        window.WGSheet.noFocusZoom();
        expect(meta.content).toBe(original);
        expect(original).not.toMatch(/maximum-scale/);

        Object.defineProperty(window, 'CSS', {
            value: { supports: (prop, value) => prop === '-webkit-touch-callout' && value === 'none' },
            configurable: true, writable: true,
        });
        window.WGSheet.noFocusZoom();
        expect(meta.content).toBe(`${original}, maximum-scale=1`);
        window.WGSheet.noFocusZoom();
        expect(meta.content).toBe(`${original}, maximum-scale=1`);
    });

    it('no modal header carries a dismiss-only Cancel / Close text button — the X is the one close', () => {
        const { document } = env;
        const heads = document.querySelectorAll('mt-modal .wg-sheethead, mt-modal .wg-pagebar');
        expect(heads.length).toBeGreaterThan(10);
        for (const head of heads) {
            for (const btn of head.querySelectorAll('button')) {
                expect(['Cancel', 'Close']).not.toContain(btn.textContent.trim());
            }
        }
        for (const id of ['workout-start-dismiss-btn', 'brief-cancel-btn', 'invite-close-btn', 'med-confirm-dismiss-btn',
            'workout-scan-cancel-btn', 'workout-share-cancel-btn', 'workout-share-import-cancel-btn', 'workout-equipment-cancel-btn']) {
            const btn = document.getElementById(id);
            expect(btn.className).toBe('wg-btn wg-btn--ghost wg-btn--icon');
            expect(btn.getAttribute('aria-label')).toBe('Close');
            expect(btn.querySelector('.wg-ico[data-icon="x"]')).not.toBeNull();
        }
    });

    it('workout start keeps snooze / skip in the body', () => {
        const { document } = env;
        const body = document.querySelector('#workout-start-modal .wg-sheet__body');
        for (const id of ['workout-start-snooze-60-btn', 'workout-start-snooze-120-btn', 'workout-start-skip-btn']) {
            expect(body.contains(document.getElementById(id))).toBe(true);
        }
    });
});
