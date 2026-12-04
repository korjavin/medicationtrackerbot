// Wandergeek Workouts sub-tab strip (Phase 7, Task 2).
//
// Asserts the rewritten sub-tab strip uses the Wandergeek primitives —
// kit `.wg-seg` strip, `.wg-seg__opt[aria-pressed]` selection (med-xso6.10) — persists the
// active sub-tab via the `mt-workouts-subtab` localStorage key, defaults to
// `history`, and that clicking a sub-tab routes through switchWorkoutTab()
// to toggle the active-state classes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';

// A WGPage.push page (the static session / meds takeovers are .wg-page too).
const PUSHED = 'mt-modal[id^="wg-page-"]';

describe('Workouts sub-tab strip (Phase 7, Task 2)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv({ withWorkout: true });
        // Stub async sub-tab loaders so they don't reach into `document`
        // after the JSDOM window is closed in afterEach. Tests in this file
        // only care about the DOM class toggles + persistence, not data fetch.
        env.window.loadWorkoutGroups = () => {};
        env.window.loadNextWorkout = () => {};
        env.window.loadWorkoutHistoryTab = () => {};
        env.window.loadExerciseLibrary = () => {};
        env.window.loadWorkoutStatsTab = () => {};
        env.window.loadWorkoutEquipment = () => {};
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    // med-fk62: the legacy .workout-tab(s) rules (gap, 24px padding, blue
    // underline) overrode the kit and pushed "Equipment" off a 390px strip.
    // jsdom has no layout, so pin the stylesheets: no legacy rule styles the
    // kit strips.
    it('leaves the strip to the kit .wg-seg rules', async () => {
        const fs = await import('node:fs');
        const read = (f) => fs.readFileSync(new URL(`../../css/${f}`, import.meta.url), 'utf8');
        const selectors = read('styles.css').match(/[^{}]+(?=\{)/g).join(',');
        expect(selectors).not.toMatch(/\.(workout|med|health|food)-tabs?(?![\w-])/); // food: med-ipps (blue underline on Log)
    });

    // Kit TA1 (med-u7er.4): Timeline · Plans · Progress, the plain kit .wg-seg
    // (three options fit 390 px, no scroll); ids stay (CLAUDE.md rule 6).
    it('renders the strip as a plain kit .wg-seg with three .workout-tab buttons', () => {
        const { document } = env;
        const strip = document.querySelector('#workouts-subtabs');
        expect(strip).not.toBeNull();
        expect(strip.classList.contains('wg-seg')).toBe(true);
        expect(strip.classList.contains('wg-seg--scroll')).toBe(false);

        const buttons = Array.from(strip.querySelectorAll('.workout-tab'));
        expect(buttons.map((btn) => [btn.dataset.tab, btn.textContent])).toEqual([
            ['history', 'Timeline'], ['groups', 'Plans'], ['stats', 'Progress'],
        ]);
        buttons.forEach((btn) => {
            expect(btn.classList.contains('wg-seg__opt')).toBe(true);
        });
        // Exercises / Equipment are reachable only through the Plans Library rows.
        expect(document.querySelector('[data-tab="exercises"], [data-tab="equipment"]')).toBeNull();
    });

    it('defaults to the "history" sub-tab with an aria-pressed selection', () => {
        const { document } = env;
        const pressedOf = Object.fromEntries(Array.from(document.querySelectorAll('#workouts-subtabs .workout-tab'))
            .map((b) => [b.dataset.tab, b.getAttribute('aria-pressed')]));
        expect(pressedOf).toEqual({ history: 'true', groups: 'false', stats: 'false' });
    });

    it('switchWorkoutTab moves aria-pressed across the strip without inline style', () => {
        const { document, window } = env;
        window.switchWorkoutTab('groups');

        const buttons = document.querySelectorAll('#workouts-subtabs .workout-tab');
        const historyBtn = Array.from(buttons).find((b) => b.dataset.tab === 'history');
        const groupsBtn = Array.from(buttons).find((b) => b.dataset.tab === 'groups');

        expect(historyBtn.getAttribute('aria-pressed')).toBe('false');
        expect(groupsBtn.getAttribute('aria-pressed')).toBe('true');

        // No inline style was used to express the active state.
        buttons.forEach((btn) => {
            expect(btn.getAttribute('style')).toBeNull();
        });
    });

    // med-u7er.2 (kit TA3): Exercises / Equipment are pages over Plans.
    // switchWorkoutTab with a legacy id (share.js's gym import passes
    // 'equipment') opens Plans, then the page.
    const pressed = () => env.document.querySelector('#workouts-subtabs .workout-tab[aria-pressed="true"]').dataset.tab;
    const pageOf = (paneId) => env.document.getElementById(paneId).closest(PUSHED);

    it.each([
        ['exercises', 'workout-exercises-tab', 'Exercises', 'loadExerciseLibrary'],
        ['equipment', 'workout-equipment-tab', 'Equipment', 'loadWorkoutEquipment'],
    ])('switchWorkoutTab(%s) opens Plans with that page on top; Back returns to Plans', (tab, paneId, title, loader) => {
        const { document, window } = env;
        window[loader] = vi.fn();
        window.loadWorkoutGroups = vi.fn();
        window.switchWorkoutTab(tab);

        expect(pressed()).toBe('groups');
        expect(document.getElementById('workout-groups-tab').classList.contains('active')).toBe(true);
        expect(window.loadWorkoutGroups).toHaveBeenCalledTimes(1);
        expect(window[loader]).toHaveBeenCalledTimes(1);
        expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('groups');
        const page = pageOf(paneId);
        expect(page.querySelector('.wg-pagebar__title').textContent).toBe(title);
        expect(page.querySelector('.wg-back').textContent).toBe('Plans');

        // A second open reloads the same page: one page, one pane, ids unique.
        window.switchWorkoutTab(tab);
        expect(document.querySelectorAll(PUSHED)).toHaveLength(1);
        expect(document.querySelectorAll(`#${paneId}`)).toHaveLength(1);
        expect(window[loader]).toHaveBeenCalledTimes(2);

        page.querySelector('.wg-back').click();
        expect(document.querySelector(PUSHED)).toBeNull();
        expect(document.getElementById(paneId).parentElement.classList.contains('wg-workout-pages')).toBe(true);
        expect(pressed()).toBe('groups');
    });

    it('opening one Library page closes the other; leaving Train or switching sub-tab closes it', () => {
        const { document, window } = env;
        window.switchWorkoutTab('exercises');
        window.switchWorkoutTab('equipment');
        expect(document.querySelectorAll(PUSHED)).toHaveLength(1);
        expect(pageOf('workout-equipment-tab')).not.toBeNull();

        window.switchWorkoutTab('stats');
        expect(document.querySelector(PUSHED)).toBeNull();

        window.switchWorkoutTab('equipment');
        window.AppKernel.onTabSwitch('workouts');
        expect(pageOf('workout-equipment-tab')).not.toBeNull();
        window.AppKernel.onTabSwitch('today');
        expect(document.querySelector(PUSHED)).toBeNull();
    });

    it('getActiveWorkoutsSubTab defaults to "history" when no value is stored', () => {
        const { window } = env;
        window.localStorage.removeItem('mt-workouts-subtab');
        expect(window.getActiveWorkoutsSubTab()).toBe('history');
    });

    it('setActiveWorkoutsSubTab round-trips valid values through localStorage', () => {
        const { window } = env;
        window.setActiveWorkoutsSubTab('groups');
        expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('groups');
        expect(window.getActiveWorkoutsSubTab()).toBe('groups');

        window.setActiveWorkoutsSubTab('stats');
        expect(window.getActiveWorkoutsSubTab()).toBe('stats');

        window.setActiveWorkoutsSubTab('history');
        expect(window.getActiveWorkoutsSubTab()).toBe('history');
    });

    it('a stored exercises / equipment reads as Plans and is never written again', () => {
        const { window } = env;
        for (const legacy of ['exercises', 'equipment']) {
            window.localStorage.setItem('mt-workouts-subtab', legacy);
            expect(window.getActiveWorkoutsSubTab()).toBe('groups');
            window.setActiveWorkoutsSubTab('history');
            window.setActiveWorkoutsSubTab(legacy);
            expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('history');
        }
    });

    it('setActiveWorkoutsSubTab ignores invalid values and keeps the previous setting', () => {
        const { window } = env;
        window.setActiveWorkoutsSubTab('groups');
        window.setActiveWorkoutsSubTab('not-a-tab');
        expect(window.getActiveWorkoutsSubTab()).toBe('groups');
    });

    it('switchWorkoutTab persists the chosen sub-tab to localStorage', () => {
        const { window } = env;
        window.switchWorkoutTab('stats');
        expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('stats');

        window.switchWorkoutTab('groups');
        expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('groups');
    });

    it('restoreWorkoutsSubTab applies the stored value to the strip', () => {
        const { window } = env;
        window.setActiveWorkoutsSubTab('stats');
        window.restoreWorkoutsSubTab();
        expect(pressed()).toBe('stats');

        window.localStorage.setItem('mt-workouts-subtab', 'exercises');
        window.restoreWorkoutsSubTab();
        expect(pressed()).toBe('groups');
    });

    it('loadWorkouts with a stored equipment opens Plans only, no page, and rewrites it to groups', () => {
        const { document, window } = env;
        window.localStorage.setItem('mt-workouts-subtab', 'equipment');
        window.loadWorkouts();
        expect(pressed()).toBe('groups');
        expect(document.getElementById('workout-groups-tab').classList.contains('active')).toBe(true);
        expect(document.querySelector(PUSHED)).toBeNull();
        expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('groups');
    });

    it('loadWorkouts with a stored stats reopens Progress', () => {
        const { document, window } = env;
        window.localStorage.setItem('mt-workouts-subtab', 'stats');
        window.loadWorkouts();
        expect(pressed()).toBe('stats');
        expect(document.querySelector('.workout-tab[aria-pressed="true"]').textContent).toBe('Progress');
        expect(document.getElementById('workout-stats-tab').classList.contains('active')).toBe(true);
    });

    it('loadWorkouts honors the persisted sub-tab instead of always reverting to history', () => {
        const { document, window } = env;
        window.setActiveWorkoutsSubTab('groups');
        window.loadWorkouts();

        const groupsContent = document.getElementById('workout-groups-tab');
        expect(groupsContent.classList.contains('active')).toBe(true);

        const groupsBtn = document.querySelector('.workout-tab[data-tab="groups"]');
        expect(groupsBtn.getAttribute('aria-pressed')).toBe('true');
    });
});
