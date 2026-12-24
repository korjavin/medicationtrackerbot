// Food day navigator (kit F1/F2, med-xso6.16).
//
// The navigator is the kit .wg-daynav: arrows in fixed 44px cells
// (.wg-daynav__arrow), a label button holding the relative-day chip and the
// date (.wg-daynav__date, which clips with an ellipsis), and the hidden
// <input type="date"> the label opens. Add is the app-bar primary, not part
// of the row.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';

function toISODateLocal(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

describe('Food day navigator (kit F1)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    it('renders the kit .wg-daynav: arrow cells, a label with chip + date, and the hidden date input', () => {
        const { document } = env;
        const nav = document.querySelector('#food-view .wg-daynav');
        expect(nav).not.toBeNull();

        // Three grid cells only — the hidden input is absolutely positioned.
        const cells = Array.from(nav.children).filter((el) => el.tagName !== 'INPUT');
        expect(cells.map((el) => el.id)).toEqual(['food-date-prev-btn', 'food-date-label', 'food-date-next-btn']);

        const prev = document.getElementById('food-date-prev-btn');
        const next = document.getElementById('food-date-next-btn');
        for (const [btn, icon] of [[prev, 'chev-l'], [next, 'chev-r']]) {
            expect(btn.classList.contains('wg-daynav__arrow')).toBe(true);
            expect(btn.querySelector(`.wg-ico[data-icon="${icon}"]`)).not.toBeNull();
            expect(btn.getAttribute('style')).toBeNull();
        }

        const label = document.getElementById('food-date-label');
        expect(label.tagName).toBe('BUTTON');
        expect(label.classList.contains('wg-daynav__label')).toBe(true);
        const chip = document.getElementById('food-date-chip');
        expect(chip.classList.contains('wg-chip')).toBe(true);
        expect(label.contains(chip)).toBe(true);
        expect(document.getElementById('food-date-text').classList.contains('wg-daynav__date')).toBe(true);

        const input = document.getElementById('food-date-filter');
        expect(input.getAttribute('type')).toBe('date');
        expect(nav.contains(input)).toBe(true);
        expect(label.contains(input)).toBe(false);

        // The old pill row is gone: no Photo / Scan pills, no legacy classes.
        expect(document.querySelector('.wg-food-day-nav')).toBeNull();
        expect(document.getElementById('add-food-photo-btn')).toBeNull();
        expect(document.getElementById('scan-food-inline-btn')).toBeNull();
        expect(nav.querySelector('#add-food-inline-btn')).toBeNull();
    });

    it('opens on today on a page load even when the browser restored an older day; browsing stays in-page', async () => {
        const { window, document } = env;
        const filter = document.getElementById('food-date-filter');
        expect(filter.getAttribute('autocomplete')).toBe('off');

        // Simulate form-state restoration, then a fresh page load of the Food module.
        filter.value = '2026-10-25';
        const dir = path.dirname(fileURLToPath(import.meta.url));
        window.eval(fs.readFileSync(path.join(dir, '../features/food/index.js'), 'utf8'));
        expect(filter.value).toBe('');

        window.loadFoodTargets = async () => {};
        window.DataStore.getCached = async () => null;
        window.DataStore.setCached = async () => {};
        const apiSpy = vi.fn(async () => null);
        window.apiCall = apiSpy;

        await window.loadFoodLogs();
        const today = toISODateLocal(new Date());
        expect(filter.value).toBe(today);
        expect(apiSpy).toHaveBeenCalledWith(expect.stringContaining(`/api/food/log?date=${today}`), 'GET');

        window.shiftFoodDate(-1);
        await window.loadFoodLogs();
        expect(filter.value).not.toBe(today);
    });

    it('Add is the single .wg-btn--primary in the Food app bar', () => {
        const { document, window } = env;
        const view = document.getElementById('food-view');
        const primaries = view.querySelectorAll('.wg-btn--primary');
        expect(primaries).toHaveLength(1);
        const add = document.getElementById('add-food-inline-btn');
        expect(primaries[0]).toBe(add);
        expect(add.closest('.wg-appbar')).not.toBeNull();
        expect(add.textContent).toContain('Add');

        let opened = 0;
        window.showAddFoodModal = () => { opened += 1; };
        add.click();
        expect(opened).toBe(1);
    });

    it('the app bar has no camera icon: Photo lives in the Add sheet (kit F4)', () => {
        const { document } = env;
        expect(document.getElementById('food-photo-btn')).toBeNull();
        const bar = document.getElementById('add-food-inline-btn').closest('.wg-appbar');
        expect(bar.querySelector('.wg-ico[data-icon="camera"]')).toBeNull();
        expect(document.querySelector('#food-add-sheet #food-add-photo-btn')).not.toBeNull();
    });

    it('a relative day shows as a chip beside the short date', () => {
        const { document, window } = env;
        const filter = document.getElementById('food-date-filter');
        const chip = document.getElementById('food-date-chip');
        const text = document.getElementById('food-date-text');

        const today = new Date();
        filter.value = toISODateLocal(today);
        window.updateFoodDateNav();
        expect(chip.textContent).toBe('Today');
        expect(chip.classList.contains('hidden')).toBe(false);
        const ddmm = window.formatFoodDateSubtitle(filter.value).slice(0, 5);
        expect(text.textContent.endsWith(` ${ddmm}`)).toBe(true);

        const yesterday = new Date(today);
        yesterday.setDate(today.getDate() - 1);
        filter.value = toISODateLocal(yesterday);
        window.updateFoodDateNav();
        expect(chip.textContent).toBe('Yesterday');
    });

    it('any other day hides the chip and spells out "<weekday> · DD.MM.YYYY"', () => {
        const { document, window } = env;
        const filter = document.getElementById('food-date-filter');
        filter.value = '2026-04-20';
        window.updateFoodDateNav();
        expect(document.getElementById('food-date-chip').classList.contains('hidden')).toBe(true);
        expect(document.getElementById('food-date-text').textContent).toMatch(/^\S+ · 20\.04\.2026$/);
    });

    it('clicking the date label opens the hidden picker', () => {
        const { document } = env;
        const filter = document.getElementById('food-date-filter');
        let opened = 0;
        filter.showPicker = () => { opened += 1; };
        document.getElementById('food-date-label').click();
        expect(opened).toBe(1);
    });

    it('clicking the prev/next chevrons dispatches shiftFoodDate with the correct delta', () => {
        const { document, window } = env;
        // Stub loadFoodLogs to avoid triggering async API paths that outlive the test.
        window.loadFoodLogs = () => {};
        const filter = document.getElementById('food-date-filter');
        filter.value = '2026-04-20';

        const prev = document.getElementById('food-date-prev-btn');
        const next = document.getElementById('food-date-next-btn');

        prev.click();
        expect(filter.value).toBe('2026-04-19');

        next.click();
        expect(filter.value).toBe('2026-04-20');
    });

    it('does not render a Today jump-to-today button', () => {
        const { document } = env;
        expect(document.getElementById('food-today-btn')).toBeNull();
        expect(document.querySelector('.wg-food-day-nav__today-btn')).toBeNull();
        expect(document.querySelector('.food-today-chip')).toBeNull();
    });

    it('Day|Week pipe row is absent (Phase 5, Task 4)', () => {
        const { document } = env;
        expect(document.getElementById('food-stats-period-container')).toBeNull();
        expect(document.getElementById('food-period-day-link')).toBeNull();
        expect(document.getElementById('food-period-week-link')).toBeNull();
    });

    it('macros card exposes a Daily/Weekly toggle', () => {
        const { document } = env;
        const toggle = document.getElementById('food-macros-toggle');
        expect(toggle).not.toBeNull();
        expect(toggle.classList.contains('wg-seg')).toBe(true);
        const btns = toggle.querySelectorAll('.wg-seg__opt');
        expect(btns).toHaveLength(2);
        expect(btns[0].dataset.range).toBe('day');
        expect(btns[1].dataset.range).toBe('week');
    });

    // med-ejq.3 — the collapsible "Meals · Food DB" accordion is gone; Food DB
    // is a first-class pane behind a Log / Food DB pill strip, and the meal
    // surface is no longer reachable from the frontend at all.
    it('Log / Food DB sub-tab strip switches panes and drops the meal surface', () => {
        const { document, window } = env;
        expect(document.getElementById('food-library-toggle-btn')).toBeNull();
        expect(document.getElementById('food-library-view')).toBeNull();
        expect(document.getElementById('food-meals-tab')).toBeNull();
        expect(document.getElementById('food-save-meal-modal')).toBeNull();

        const strip = document.querySelector('#food-subtabs.wg-seg');
        expect(strip).not.toBeNull();
        const pills = strip.querySelectorAll('.food-tab');
        expect([...pills].map((b) => b.dataset.tab)).toEqual(['log', 'fooddb']);

        const logPane = document.getElementById('food-log-tab');
        const dbPane = document.getElementById('food-fooddb-tab');
        expect(logPane.classList.contains('active')).toBe(true);
        expect(dbPane.classList.contains('active')).toBe(false);

        // Stub the loader so the pane switch doesn't attempt a network call.
        let loads = 0;
        window.loadFoodDB = () => { loads += 1; };

        pills[1].click();
        expect(dbPane.classList.contains('active')).toBe(true);
        expect(logPane.classList.contains('active')).toBe(false);
        expect(pills[1].getAttribute('aria-pressed')).toBe('true');
        expect(loads).toBe(1);

        pills[0].click();
        expect(logPane.classList.contains('active')).toBe(true);
        expect(dbPane.classList.contains('active')).toBe(false);
        expect(pills[0].getAttribute('aria-pressed')).toBe('true');
        expect(pills[1].getAttribute('aria-pressed')).toBe('false');
    });

    // The day navigator belongs to the Log pane — a date picker hovering over
    // a date-less product list was the reason it moved inside (med-ejq.3).
    it('day navigator lives inside the Log pane', () => {
        const { document } = env;
        const nav = document.querySelector('#food-view .wg-daynav');
        expect(nav).not.toBeNull();
        expect(document.getElementById('food-log-tab').contains(nav)).toBe(true);
    });

    it('#food-view opts into the shared .wg-screen-stage backdrop', () => {
        const { document } = env;
        const view = document.getElementById('food-view');
        expect(view).not.toBeNull();
        expect(view.classList.contains('wg-screen-stage')).toBe(true);
    });

    it('Food view no longer mounts a section header', () => {
        const { document } = env;
        const mount = document
            .getElementById('food-view')
            .querySelector('.section-header-mount');
        expect(mount).toBeNull();
    });

    it('formatFoodDateSubtitle returns DD.MM.YYYY for ISO input and empty string for blank', () => {
        const { window } = env;
        expect(window.formatFoodDateSubtitle('2026-04-20')).toBe('20.04.2026');
        expect(window.formatFoodDateSubtitle('2026-12-01')).toBe('01.12.2026');
        expect(window.formatFoodDateSubtitle('')).toBe('');
    });

    it('updateFoodDateNav disables next when the selected date is today or future', () => {
        const { document, window } = env;
        const filter = document.getElementById('food-date-filter');
        const nextBtn = document.getElementById('food-date-next-btn');

        const today = new Date();
        filter.value = toISODateLocal(today);
        window.updateFoodDateNav();
        expect(nextBtn.disabled).toBe(true);

        const yesterday = new Date(today);
        yesterday.setDate(today.getDate() - 1);
        filter.value = toISODateLocal(yesterday);
        window.updateFoodDateNav();
        expect(nextBtn.disabled).toBe(false);
    });

    it('shiftFoodDate(1) on today is a no-op; past days still step', () => {
        const { document, window } = env;
        let loads = 0;
        window.loadFoodLogs = () => { loads += 1; };
        const filter = document.getElementById('food-date-filter');
        const today = toISODateLocal(new Date());
        filter.value = today;
        window.shiftFoodDate(1);
        expect(filter.value).toBe(today);
        expect(loads).toBe(0);
    });

    // The day strip (med-v7g8): previous day, the day shown, next day in a native
    // scroll-snap scroller. jsdom has no layout and answers 0 everywhere, so the
    // widths and offsets the strip reads are stubbed. Where an engine lands a flick
    // is shown by android/qa/scenarios/food-swipe.mjs and FlowQAFoodSwipeTests.
    describe('the day strip', () => {
        const W = 400;
        const ago = (n) => {
            const d = new Date();
            d.setDate(d.getDate() - n);
            return toISODateLocal(d);
        };
        const byId = (id) => env.document.getElementById(id);
        const rows = () => Array.from(env.document.querySelectorAll('#food-list .wg-row__title')).map((e) => e.textContent.trim());
        let strip;
        let filter;
        let reads; // the day of every food log read
        let answer; // lets a test hold a read back

        const show = async (n) => {
            filter.value = ago(n);
            await env.window.loadFoodLogs();
            strip.scrollLeft = W;
        };
        const touch = (target, type, touches = [], x = 0, y = 0) => {
            const e = new env.window.Event(type, { bubbles: true });
            const finger = { identifier: 0, clientX: x, clientY: y };
            Object.defineProperty(e, 'touches', { value: touches.map((t) => ({ ...finger, ...t })) });
            Object.defineProperty(e, 'changedTouches', { value: [finger] });
            target.dispatchEvent(e);
        };
        // A swipe the engine sends back: the finger ends dx, dy from where it came down, the strip on the middle.
        const sentBack = (dx, dy = 0, end = 'touchend', target = byId('food-macros-card')) => {
            touch(target, 'touchstart', [{}], 200, 100);
            moveTo(dx > 0 ? 0.8 : 1.2);
            touch(target, end, [], 200 + dx, 100 + dy);
            moveTo(1);
        };
        const moveTo = (pos) => {
            strip.scrollLeft = pos * W;
            strip.dispatchEvent(new env.window.Event('scroll'));
        };
        const swipe = (pos) => {
            const card = byId('food-macros-card');
            touch(card, 'touchstart', [{}]);
            moveTo(pos);
            touch(card, 'touchend');
        };
        const rest = () => new Promise((r) => { setTimeout(r, 220); }); // the quiet time, two frames
        const middle = () => vi.waitFor(() => expect(strip.scrollLeft).toBe(W));

        beforeEach(async () => {
            strip = byId('food-days');
            filter = byId('food-date-filter');
            const shown = (box) => !box.classList.contains('hidden');
            Object.defineProperty(strip, 'clientWidth', { configurable: true, value: W });
            for (const box of strip.children) {
                Object.defineProperty(box, 'offsetWidth', { get: () => (shown(box) ? W : 0) });
                Object.defineProperty(box, 'offsetLeft', { get: () => Array.from(strip.children).filter(shown).indexOf(box) * W });
            }
            reads = [];
            answer = async () => {};
            env.window.apiCall = async (url) => {
                const day = /^\/api\/food\/log\?date=([\d-]+)/.exec(url);
                if (!day) return url.startsWith('/api/food/days') ? [] : {};
                reads.push(day[1]);
                await answer(day[1]);
                const at = `${day[1]}T12:00:00`;
                return [{ time: at, calories: 100, logs: [{ id: `of-${day[1]}`, name: `Food of ${day[1]}`, weight: 100, calories: 100, carbs: 1, protein: 1, fat: 1, eaten_at: at }] }];
            };
            await show(1);
        });

        it('on to today: back on the middle box, and there is no next box', async () => {
            swipe(2);
            await vi.waitFor(() => expect(rows()).toEqual([`Food of ${ago(0)}`]));
            await middle();
            expect(filter.value).toBe(ago(0));
            expect(strip.lastElementChild.classList.contains('hidden')).toBe(true);
            expect(byId('food-date-next-btn').disabled).toBe(true);
        });

        it('back: the day before, in the same elements', async () => {
            const [list, card] = ['food-list', 'food-macros-card'].map(byId);
            swipe(0);
            await vi.waitFor(() => expect(rows()).toEqual([`Food of ${ago(2)}`]));
            await middle();
            expect(filter.value).toBe(ago(2));
            expect(byId('food-list') === list && byId('food-macros-card') === card).toBe(true);
        });

        it('in the Weekly range the neighbour shows the date 7 days back, and the swipe goes there', async () => {
            env.window.setFoodMacrosRange('week');
            await vi.waitFor(() => expect(strip.firstElementChild.textContent).toBe(env.window.formatFoodDayNavDate(ago(8))));
            swipe(0);
            await vi.waitFor(() => expect(filter.value).toBe(ago(8)));
            await middle();
        });

        it('a neighbour holds its date only, is inert, and is never read ahead', async () => {
            await show(3);
            const [before, , after] = strip.children;
            expect([before.textContent, after.textContent]).toEqual([4, 2].map((n) => env.window.formatFoodDayNavDate(ago(n))));
            for (const box of [before, after]) {
                expect(box.children.length).toBe(0);
                expect(box.hasAttribute('inert')).toBe(true);
            }
            reads = [];
            touch(byId('food-macros-card'), 'touchstart', [{}]);
            moveTo(0.4);
            await rest();
            expect([reads, filter.value]).toEqual([[], ago(3)]);
        });

        it('a swipe the engine sends back changes the day once, by the lift; the old rows are gone first', async () => {
            await show(3);
            let open;
            const targets = env.window.loadFoodTargets;
            env.window.loadFoodTargets = () => new Promise((r) => { open = r; });
            sentBack(200);
            await vi.waitFor(() => expect(filter.value).toBe(ago(4)));
            await rest();
            expect([strip.scrollLeft, rows()]).toEqual([0, [`Food of ${ago(3)}`]]); // the date in view, not the old rows
            env.window.loadFoodTargets = targets;
            open();
            await middle();
            await rest();
            expect([filter.value, rows()]).toEqual([ago(4), [`Food of ${ago(4)}`]]);
            sentBack(-200);
            await vi.waitFor(() => expect(filter.value).toBe(ago(3)));
            await middle();
            await rest();
            expect(filter.value).toBe(ago(3));
        });

        it('a swipe the engine carried on is not counted a second time', async () => {
            await show(3);
            const card = byId('food-macros-card');
            touch(card, 'touchstart', [{}], 100, 100);
            moveTo(0);
            touch(card, 'touchend', [], 400, 100);
            await vi.waitFor(() => expect(filter.value).toBe(ago(4)));
            await middle();
            await rest();
            expect([filter.value, strip.scrollLeft]).toEqual([ago(4), W]);
        });

        it.each([
            ['dragged back to where it began', () => sentBack(20)],
            ['more down than sideways', () => sentBack(60, 90)],
            ['taken away by the system (touchcancel)', () => sentBack(200, 0, 'touchcancel')],
            ['begun on a food row', () => sentBack(200, 0, 'touchend', env.document.querySelector('#food-list .wg-food-item-row'))],
            ['a second touch before the first is decided', () => { sentBack(200); sentBack(-200); }],
            ['the day changed by an arrow meanwhile', () => { sentBack(200); env.window.shiftFoodDate(-1); }, 4],
            ['a sheet opened meanwhile', () => { sentBack(200); byId('food-modal').classList.remove('hidden'); }],
        ])('sent back by the engine, the day stays: %s', async (_, act, day = 3) => {
            await show(3);
            act();
            await rest();
            await rest();
            expect([filter.value, strip.scrollLeft]).toEqual([ago(day), W]);
        });

        it('a second finger resting on the app bar does not hold the strip', async () => {
            const card = byId('food-macros-card');
            touch(card, 'touchstart', [{}]);
            moveTo(0.4);
            touch(card, 'touchend', [{ identifier: 1 }]); // the other finger is still down, and its lift is never heard here
            moveTo(0);
            await vi.waitFor(() => expect(filter.value).toBe(ago(2)));
            await middle();
        });

        it('a finger on the strip counts also when the engine names the nearest tab as its target', async () => {
            const tab = env.document.getElementById('food-date-prev-btn');
            env.document.elementFromPoint = () => strip.children[1];
            touch(tab, 'touchstart', [{}]);
            moveTo(0);
            touch(tab, 'touchend');
            await vi.waitFor(() => expect(filter.value).toBe(ago(2)));
            await middle();
        });

        it('of two fingers on the strip the last one holds it', async () => {
            const card = byId('food-macros-card');
            touch(card, 'touchstart', [{}]);
            const second = new env.window.Event('touchstart', { bubbles: true });
            Object.defineProperty(second, 'touches', { value: [{ identifier: 0 }, { identifier: 1, clientX: 0, clientY: 0 }] });
            Object.defineProperty(second, 'changedTouches', { value: [{ identifier: 1, clientX: 0, clientY: 0 }] });
            card.dispatchEvent(second);
            moveTo(0);
            touch(card, 'touchend', [{ identifier: 1 }]);
            await rest();
            expect(filter.value).toBe(ago(1));
            const last = new env.window.Event('touchend', { bubbles: true });
            Object.defineProperty(last, 'touches', { value: [] });
            Object.defineProperty(last, 'changedTouches', { value: [{ identifier: 1, clientX: 0, clientY: 0 }] });
            card.dispatchEvent(last);
            await vi.waitFor(() => expect(filter.value).toBe(ago(2)));
        });

        it('left between two days by an engine that does not snap, it goes to the nearest', async () => {
            env.window.onscrollend = null; // an engine that has the event
            swipe(0.4);
            await vi.waitFor(() => expect(filter.value).toBe(ago(2)), { timeout: 3000 });
            await middle();
            swipe(0.6);
            await rest();
            expect(strip.scrollLeft).toBe(0.6 * W); // its own late snap still gets its time
            await vi.waitFor(() => expect(strip.scrollLeft).toBe(W), { timeout: 3000 });
            expect(filter.value).toBe(ago(2));
        });

        it('open past midnight: back on the page, the new day has its box', async () => {
            await show(0);
            const next = strip.lastElementChild;
            expect(next.classList.contains('hidden')).toBe(true);
            const real = env.window.Date;
            env.window.Date = class extends real {
                constructor(...a) { super(...(a.length ? a : [real.now() + 86400000])); }
                static now() { return real.now() + 86400000; }
            };
            env.document.dispatchEvent(new env.window.Event('visibilitychange'));
            env.window.Date = real;
            expect([next.classList.contains('hidden'), byId('food-date-next-btn').disabled]).toEqual([false, false]);
        });

        it('sent back on today towards tomorrow: today stays', async () => {
            await show(0);
            sentBack(-200);
            await rest();
            await rest();
            expect([filter.value, strip.scrollLeft]).toEqual([ago(0), W]);
        });

        it('a jump back that the engine overrides a frame later is set again', async () => {
            let left = W;
            let jumps = 0;
            Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => left, set(v) {
                left = v;
                if (v === W && ++jumps === 1) env.window.requestAnimationFrame(() => { left = 0; });
            } });
            const card = byId('food-macros-card');
            touch(card, 'touchstart', [{}]);
            left = 0;
            touch(card, 'touchend');
            await vi.waitFor(() => expect(jumps).toBe(2));
            await rest();
            expect([filter.value, left]).toEqual([ago(2), W]);
        });

        it('until the new day\'s list is drawn the strip stands on the date, never on the old rows', async () => {
            let open;
            env.window.loadFoodTargets = () => new Promise((r) => { open = r; });
            swipe(0);
            await vi.waitFor(() => expect(filter.value).toBe(ago(2)));
            await rest();
            expect([strip.scrollLeft, rows()]).toEqual([0, [`Food of ${ago(1)}`]]);
            open();
            await middle();
            expect(rows()).not.toContain(`Food of ${ago(1)}`);
        });

        it('a slow read of the day before does not draw its rows under the new date', async () => {
            let late;
            answer = (day) => (day === ago(1) ? new Promise((r) => { late = r; }) : undefined);
            const old = env.window.loadFoodLogs();
            await vi.waitFor(() => expect(late).toBeTypeOf('function'));
            env.window.shiftFoodDate(-1);
            await vi.waitFor(() => expect(rows()).toEqual([`Food of ${ago(2)}`]));
            late();
            await old;
            expect(rows()).toEqual([`Food of ${ago(2)}`]);
        });

        it('no day change under a resting finger, also when its row is drawn anew', async () => {
            const row = env.document.querySelector('#food-list .wg-food-item-row');
            touch(row, 'touchstart', [{}]);
            moveTo(0);
            await env.window.loadFoodLogs();
            expect(row.isConnected).toBe(false);
            await rest();
            expect(filter.value).toBe(ago(1));
            touch(row, 'touchend');
            await vi.waitFor(() => expect(filter.value).toBe(ago(2)));
        });

        it('no day change under an open sheet: the strip goes back to the day', async () => {
            swipe(0);
            byId('food-modal').classList.remove('hidden');
            await middle();
            await rest();
            expect(filter.value).toBe(ago(1));
        });

        it('a swipe that starts on a food row opens its actions; the day stays', async () => {
            const row = env.document.querySelector('#food-list .wg-food-item-row');
            for (const [type, x] of [['pointerdown', 200], ['pointerup', 140]]) {
                const e = new env.window.MouseEvent(type, { bubbles: true, clientX: x, clientY: 100 });
                Object.defineProperty(e, 'pointerType', { value: 'touch' });
                row.dispatchEvent(e);
            }
            expect(row.classList.contains('wg-swipe--open')).toBe(true);
            await rest();
            expect(filter.value).toBe(ago(1));
        });

        it('our own swipe detection is gone', () => {
            const read = (file) => fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), file), 'utf8');
            expect(read('../features/food/log.js') + read('../features/food/index.js')).not.toMatch(/bindFoodDaySwipe|FOOD_SWIPE_|pointerdown|pointerup/);
        });
    });

    it('setFoodMacrosRange("week") makes shiftFoodDate step by 7 days', () => {
        const { document, window } = env;
        window.loadFoodLogs = () => {};
        const filter = document.getElementById('food-date-filter');
        filter.value = '2026-03-01';

        window.setFoodMacrosRange('week');
        window.shiftFoodDate(1);
        expect(filter.value).toBe('2026-03-08');

        window.setFoodMacrosRange('day');
        window.shiftFoodDate(-1);
        expect(filter.value).toBe('2026-03-07');
    });
});

// med-xso6.33 / kit F2: a long absolute date can't push › — the label is the
// minmax(0,1fr) cell between two fixed arrow cells and the date clips.
describe('Food day navigator layout (kit F1/F2)', () => {
    const css = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../css/components.css'), 'utf8');
    const rule = (sel) => (css.match(new RegExp(`\\${sel}\\{([^}]*)\\}`)) || [])[1] || '';

    it('.wg-daynav gives the arrows fixed cells around a shrinkable centre', () => {
        expect(rule('.wg-daynav')).toMatch(/grid-template-columns:var\(--wg-h-md\) minmax\(0,1fr\) var\(--wg-h-md\)/);
    });

    it('.wg-daynav__date clips with an ellipsis', () => {
        const date = rule('.wg-daynav__date');
        expect(date).toMatch(/overflow:hidden/);
        expect(date).toMatch(/text-overflow:ellipsis/);
        expect(date).toMatch(/white-space:nowrap/);
    });

    it('the Yesterday-overlap stopgap went with the old row', () => {
        const styles = fs.readFileSync(
            path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../css/styles.css'), 'utf8');
        expect(styles).not.toMatch(/\.wg-food-day-nav__(title|subtitle)\s*\{/);
    });
});
