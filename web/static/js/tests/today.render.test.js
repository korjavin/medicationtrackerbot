// Today v2 behaviour (kit screens-today.html, med-xso6.13): the Next up list
// and its single sun action, the Log sheet, the first-run / offline / cold
// start states (T4–T6) and the Goal Line track (docs/gamification.md §0.3.2).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDataStoreEnv } from './helpers/data-store-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EMPTY_STATE_JS = path.join(REPO_ROOT, 'web/static/js/components/empty-state.js');
const WG_ICONS_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-icons.js');
const WG_CHIP_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-chip.js');
const WG_OFFER_CARD_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-offer-card.js');
const WG_SPARKLINE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-sparkline.js');
const TODAY_JS = path.join(REPO_ROOT, 'web/static/js/features/today.js');
const CACHE_KEYS_JS = path.join(REPO_ROOT, 'web/static/js/core/cache-keys.js');

function loadRenderEnv() {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="today-content"></div></body></html>', {
        url: 'https://example.test/',
        pretendToBeVisual: true,
        runScripts: 'outside-only'
    });
    const { window } = dom;
    window.eval(fs.readFileSync(EMPTY_STATE_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_ICONS_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_CHIP_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_OFFER_CARD_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_SPARKLINE_JS, 'utf8'));
    window.eval(fs.readFileSync(TODAY_JS, 'utf8'));
    return {
        window,
        document: window.document,
        aggregate: window.TodayDashboard.aggregateToday,
        render: window.TodayDashboard.renderToday,
        cleanup: () => dom.window.close()
    };
}

// Local wall-clock dates keep "today" independent of the CI zone.
const NOW = new Date(2026, 3, 20, 14, 0);
const at = (h, m, dayOffset = 0) => new Date(2026, 3, 20 + dayOffset, h, m).toISOString();

function baseState() {
    return {
        greeting: { value: 'Good afternoon', deeplink: null, status: 'ok' },
        nextMed: { value: null, deeplink: 'meds', status: 'missing' },
        missedDoses: { value: [], deeplink: 'meds', status: 'ok' },
        bpLatest: { value: { systolic: 122, diastolic: 79, measured_at: at(8, 0) }, deeplink: 'bp', status: 'ok' },
        bpTrend7d: { value: null, deeplink: 'bp', status: 'missing' },
        weightLatest: { value: { weight: 85.8, measured_at: at(7, 0) }, deeplink: 'weight', status: 'ok' },
        weightTrend7d: { value: null, deeplink: 'weight', status: 'missing' },
        caloriesToday: { value: 400, deeplink: 'food', status: 'ok' },
        caloriesTarget: { value: 2000, deeplink: 'food', status: 'ok' },
        macrosToday: { value: { protein: 20, carbs: 40, fat: 10 }, deeplink: 'food', status: 'ok' },
        macrosTarget: { value: { protein: 150, carbs: 250, fat: 70 }, deeplink: 'food', status: 'ok' },
        nextWorkout: { value: null, deeplink: 'workouts', status: 'missing' },
        sleepLastNight: { value: { hours: 7, day: '2026-04-20' }, deeplink: 'health', status: 'ok' },
        stepsLatest: { value: null, deeplink: 'health', status: 'missing' },
        goalLine: { value: null, deeplink: 'journey', status: 'missing' }
    };
}

function disabledState() {
    const s = baseState();
    for (const k of Object.keys(s)) {
        if (k !== 'greeting') s[k] = { value: null, deeplink: s[k].deeplink, status: 'disabled' };
    }
    return s;
}

const MISSED = { scheduledAt: at(8, 20), names: ['Allopurinol'], ids: [3], intakeIds: ['i-31'] };
const LATER = { scheduledAt: at(15, 30), names: ['Candecor', 'Lercanidipin', 'Metformin'], ids: [4, 5, 6] };
const WORKOUT_TODAY = { id: 7, scheduled_date: '2026-04-20', scheduled_time: '15:00', group_name: 'Daily split', status: 'pending', is_today: true };

function busyState() {
    const s = baseState();
    s.missedDoses = { value: [MISSED], deeplink: 'meds', status: 'ok' };
    s.nextMed = { value: LATER, deeplink: 'meds', status: 'ok' };
    s.nextWorkout = { value: { ...WORKOUT_TODAY }, deeplink: 'workouts', status: 'ok' };
    return s;
}

function goalLinePayload(goalOverrides, rest) {
    return {
        enabled: true,
        goal: {
            status: 'ok', target: 78, episode_id: 'g1',
            start_ref: 86, start_ref_source: 'trend_at_set', start_day: '2026-03-01', direction: -1,
            trend_weight: 82.4, latest_reading: { weight: 82.1, measured_at: '2026-04-19T07:00:00Z' },
            distance_to_goal: 4.4, change_7d: -0.4,
            progress: { done_kg: 3.6, total_kg: 8, fraction: 0.45 },
            coverage: { weigh_in_days_28d: 12, last_weigh_in_day: '2026-04-18', min_weigh_in_days: 5 },
            too_fast: false,
            next_milestone: { ordinal: 4, count: 8, weight: 82, distance: 0.4, is_halfway: false, is_goal: false },
            ...goalOverrides
        },
        workouts: { feature_on: true, completed_this_week: 2, next_scheduled: { day: '2026-04-22', time: '18:00', group_title: 'Push' }, scheduled_this_week: null },
        bp: { feature_on: true, recorded_today: true, days_this_week: 3, mean_7d: { systolic: 128.4, diastolic: 82.2, days: 5 }, target: { systolic: 130, diastolic: 85 }, status: 'in_range' },
        weighed_today: false,
        cta: 'weigh_in',
        ...rest
    };
}

const primaries = (root) => Array.from(root.ownerDocument.querySelectorAll('.wg-btn--primary'));
const nextKinds = (root) => Array.from(root.querySelectorAll('[data-section="next-up"] [data-next]')).map((r) => r.getAttribute('data-next'));

describe('Today v2 — Next up', () => {
    let env;
    let root;
    beforeEach(() => { env = loadRenderEnv(); root = env.document.getElementById('today-content'); });
    afterEach(() => { env.cleanup(); });

    it('a tz plan awaiting Apply/Cancel owns the only sun; Next up drops to secondary, and returns after', () => {
        let awaiting = true;
        env.window.TZPlanBanner = {
            mountCard(parent, slot) {
                if (!awaiting || slot !== 'top') return null;
                const card = env.document.createElement('section');
                card.setAttribute('data-section', 'tz-plan');
                const apply = env.document.createElement('button');
                apply.className = 'wg-btn wg-btn--primary';
                apply.setAttribute('data-action', 'tz-plan-apply');
                card.appendChild(apply);
                parent.appendChild(card);
                return card;
            }
        };
        const s = busyState();
        env.render(s, root, { now: NOW });
        const only = primaries(root);
        expect(only).toHaveLength(1);
        expect(only[0].getAttribute('data-action')).toBe('tz-plan-apply');
        expect(root.querySelector('.wg-btn[data-action="start-workout"]').classList.contains('wg-btn--primary')).toBe(false);

        awaiting = false;
        env.render(s, root, { now: NOW });
        expect(primaries(root)).toHaveLength(1);
        expect(root.querySelector('.wg-btn[data-action="start-workout"]').classList.contains('wg-btn--primary')).toBe(true);
    });

    it('missed dose, then the due workout, then later meds — with exactly one sun action', () => {
        const s = busyState();
        s.goalLine = env.aggregate({ features: { gamification: true } }, { gamification_goal_line: goalLinePayload({ status: 'no_goal' }) }, NOW).goalLine;
        env.render(s, root, { now: NOW });

        expect(nextKinds(root)).toEqual(['med-missed', 'workout', 'med']);
        const rows = root.querySelectorAll('[data-section="next-up"] [data-next]');
        // Missed: danger lead, a "Missed HH:MM" danger chip, a plain Log.
        expect(rows[0].querySelector('.wg-row__lead--danger')).not.toBeNull();
        const missed = rows[0].querySelector('.wg-chip--danger');
        expect(missed.textContent).toBe('Missed 08:20');
        expect(rows[0].querySelector('[data-action="log-missed"]').classList.contains('wg-btn--primary')).toBe(false);
        // The soonest scheduled item owns the single sun control.
        expect(rows[1].querySelector('.wg-row__lead--sun')).not.toBeNull();
        expect(rows[1].querySelector('[data-action="start-workout"]').classList.contains('wg-btn--primary')).toBe(true);
        expect(rows[2].querySelector('.wg-row__title').textContent).toBe('3 medications');
        expect(rows[2].querySelector('.wg-row__meta').textContent).toContain('15:30');
        expect(rows[2].querySelector('[data-action="take"]').classList.contains('wg-btn--primary')).toBe(false);

        const sun = primaries(root);
        expect(sun.length).toBe(1);
        expect(sun[0].getAttribute('data-action')).toBe('start-workout');
        // No "Set goal" card on Today (med-ge9q): Health → Weight owns the goal.
        expect(root.querySelector('[data-action="set-goal"]')).toBeNull();
        expect(root.querySelector('[data-section="next-up"] .wg-section__head .wg-meta').textContent).toBe('3 due');
    });

    it('a later scheduled dose sorts ahead of a later workout and takes the sun', () => {
        const s = busyState();
        s.missedDoses = { value: [], deeplink: 'meds', status: 'ok' };
        s.nextMed = { value: { scheduledAt: at(14, 30), names: ['Aspirin'], ids: [1] }, deeplink: 'meds', status: 'ok' };
        env.render(s, root, { now: NOW });
        expect(nextKinds(root)).toEqual(['med', 'workout']);
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['take']);
    });

    it('row actions reuse the existing flows: confirm modal for meds, WorkoutSessions for the session', () => {
        env.window.showMedicationConfirmModal = vi.fn();
        env.window.WorkoutSessions = { start: vi.fn(), open: vi.fn() };
        env.render(busyState(), root, { now: NOW });
        root.querySelector('[data-action="log-missed"]').click();
        root.querySelector('[data-action="take"]').click();
        root.querySelector('.wg-btn[data-action="start-workout"]').click();
        expect(env.window.showMedicationConfirmModal.mock.calls).toEqual([
            [[3], ['Allopurinol'], MISSED.scheduledAt, 'confirm', ['i-31']],
            [[4, 5, 6], LATER.names, LATER.scheduledAt, 'confirm', []]
        ]);
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledWith(7);

        const s = busyState();
        s.nextWorkout.value.status = 'in_progress';
        env.render(s, root, { now: NOW });
        root.querySelector('.wg-btn[data-action="resume-workout"]').click();
        expect(env.window.WorkoutSessions.open).toHaveBeenCalledWith(7);
    });

    it('workout row: View is constant, the state action follows it (med-vjrv)', () => {
        env.window.WorkoutSessions = { start: vi.fn(), open: vi.fn() };
        env.window.WorkoutNextCard = { openEdit: vi.fn() };
        const onDeeplink = vi.fn();
        const trailOf = (value) => {
            const s = busyState();
            s.nextWorkout.value = value;
            env.render(s, root, { now: NOW, onDeeplink });
            return Array.from(root.querySelectorAll('[data-next="workout"] .wg-row__trail .wg-btn'));
        };
        const ids = (a) => a.map((b) => b.getAttribute('data-action'));
        // Today / pending: View then Start, Start is the sun.
        let acts = trailOf({ ...WORKOUT_TODAY, variant_id: 9, group_id: 4 });
        expect(ids(acts)).toEqual(['view-workout', 'start-workout']);
        expect(acts.map((b) => b.classList.contains('wg-btn--primary'))).toEqual([false, true]);
        acts[0].click();
        expect(onDeeplink).toHaveBeenCalledWith('workouts');
        expect(env.window.WorkoutNextCard.openEdit).toHaveBeenCalledWith(9, 4);
        acts[1].click();
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledWith(7);
        // Today / in progress: View then Resume, Resume is the sun.
        acts = trailOf({ ...WORKOUT_TODAY, status: 'in_progress' });
        expect(ids(acts)).toEqual(['view-workout', 'resume-workout']);
        expect(acts.map((b) => b.classList.contains('wg-btn--primary'))).toEqual([false, true]);
        acts[1].click();
        expect(env.window.WorkoutSessions.open).toHaveBeenCalledWith(7);
        // Today / completed: View only.
        expect(ids(trailOf({ ...WORKOUT_TODAY, status: 'completed' }))).toEqual(['view-workout']);
    });

    it('tapping today\'s workout row starts or resumes it (kit WR1); its buttons keep their own actions', () => {
        env.window.WorkoutNextCard = { openEdit: vi.fn() };
        env.window.WorkoutSessions = { start: vi.fn(), open: vi.fn() };
        const onDeeplink = vi.fn();
        const s = busyState();
        s.nextWorkout.value = { ...WORKOUT_TODAY, group_id: 3, variant_id: 11 };
        env.render(s, root, { now: NOW, onDeeplink });
        let row = root.querySelector('[data-next="workout"]');
        expect(row.getAttribute('data-action')).toBe('start-workout');
        expect(row.getAttribute('aria-label')).toBe('Start Daily split');
        expect(row.getAttribute('role')).toBe('button');

        // Pending today: the row tap is Start (WorkoutSessions.start keeps its confirm, WR2).
        row.querySelector('.wg-row__title').click();
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledWith(7);
        expect(env.window.WorkoutNextCard.openEdit).not.toHaveBeenCalled();
        row.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledTimes(2);

        // Buttons are not double-fired by the row handler.
        row.querySelector('.wg-btn[data-action="start-workout"]').click();
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledTimes(3);
        row.querySelector('[data-action="view-workout"]').click();
        expect(onDeeplink).toHaveBeenCalledWith('workouts');
        expect(env.window.WorkoutNextCard.openEdit).toHaveBeenCalledWith(11, 3);
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledTimes(3);

        // In progress today: the row tap is Resume.
        s.nextWorkout.value = { ...s.nextWorkout.value, status: 'in_progress' };
        env.render(s, root, { now: NOW, onDeeplink });
        row = root.querySelector('[data-next="workout"]');
        expect(row.getAttribute('data-action')).toBe('resume-workout');
        expect(row.getAttribute('aria-label')).toBe('Resume Daily split');
        row.querySelector('.wg-row__title').click();
        expect(env.window.WorkoutSessions.open).toHaveBeenCalledWith(7);
        row.querySelector('.wg-btn[data-action="resume-workout"]').click();
        expect(env.window.WorkoutSessions.open).toHaveBeenCalledTimes(2);

        // Finished today: the row tap opens the plan day, as View does.
        s.nextWorkout.value = { ...s.nextWorkout.value, status: 'completed' };
        env.render(s, root, { now: NOW, onDeeplink });
        row = root.querySelector('[data-next="workout"]');
        expect(row.getAttribute('data-action')).toBe('open-workout-plan');
        row.querySelector('.wg-row__title').click();
        expect(env.window.WorkoutNextCard.openEdit).toHaveBeenCalledTimes(2);
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledTimes(3);
    });

    it('a later day\'s workout row tap opens the plan day and never starts it (med-gmyf early start stays on the button)', () => {
        env.window.WorkoutNextCard = { openEdit: vi.fn() };
        env.window.WorkoutSessions = { start: vi.fn(), open: vi.fn() };
        const onDeeplink = vi.fn();
        const s = busyState();
        s.nextWorkout.value = { ...WORKOUT_TODAY, is_today: false, scheduled_date: '2026-04-22', group_id: 3, variant_id: 11 };
        env.render(s, root, { now: NOW, onDeeplink });
        const row = root.querySelector('[data-next="workout"]');
        expect(row.getAttribute('data-action')).toBe('open-workout-plan');
        row.querySelector('.wg-row__title').click();
        row.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(env.window.WorkoutNextCard.openEdit).toHaveBeenCalledTimes(2);
        expect(env.window.WorkoutSessions.start).not.toHaveBeenCalled();
        row.querySelector('.wg-btn[data-action="start-workout"]').click();
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledWith(7);
    });

    it('an ad-hoc session row (no plan): View goes to Workouts without opening a plan', () => {
        env.window.WorkoutNextCard = { openEdit: vi.fn() };
        const onDeeplink = vi.fn();
        const s = busyState();
        s.nextWorkout.value = { ...WORKOUT_TODAY, status: 'in_progress', group_id: -1, variant_id: -1 };
        env.render(s, root, { now: NOW, onDeeplink });
        root.querySelector('[data-next="workout"] [data-action="view-workout"]').click();
        expect(env.window.WorkoutNextCard.openEdit).not.toHaveBeenCalled();
        expect(onDeeplink).toHaveBeenCalledWith('workouts');
    });

    it('a session on another day offers View and Start, neither the sun; the sun moves to the dose', () => {
        const s = busyState();
        s.nextWorkout.value = { ...WORKOUT_TODAY, is_today: false, scheduled_date: '2026-04-22' };
        env.window.WorkoutSessions = { start: vi.fn(), open: vi.fn() };
        const onDeeplink = vi.fn();
        env.render(s, root, { now: NOW, onDeeplink });
        expect(nextKinds(root)).toEqual(['med-missed', 'med', 'workout']);
        const row = root.querySelector('[data-next="workout"]');
        // Non-rotating plan keeps the plain plan name.
        expect(row.querySelector('.wg-row__title').textContent).toBe('Daily split');
        const acts = Array.from(row.querySelectorAll('.wg-row__trail .wg-btn'));
        expect(acts.map((b) => b.getAttribute('data-action'))).toEqual(['view-workout', 'start-workout']);
        expect(acts.some((b) => b.classList.contains('wg-btn--primary'))).toBe(false);
        acts[0].click();
        expect(onDeeplink).toHaveBeenCalledWith('workouts');
        acts[1].click();
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledWith(7);
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['take']);

        // A pre-skipped upcoming session is View only, and its meta carries no
        // "skipped" word (med-az97: Train shows it as an ordinary upcoming card).
        s.nextWorkout.value = { ...s.nextWorkout.value, status: 'pre_skipped' };
        env.render(s, root, { now: NOW, onDeeplink });
        expect(root.querySelector('[data-next="workout"] .wg-row__meta').textContent).not.toMatch(/skipped/);
        expect(Array.from(root.querySelectorAll('[data-next="workout"] .wg-row__trail .wg-btn'))
            .map((b) => b.getAttribute('data-action'))).toEqual(['view-workout']);
    });

    it('rotating plan: the row names the next day, View opens that day\'s editor (real workout_next shape)', () => {
        const s = baseState();
        s.nextWorkout = env.aggregate({ features: { workout: true } }, {
            workout_next: {
                session: { id: 12, scheduled_date: '2026-04-21T00:00:00Z', scheduled_time: '16:00', status: 'pending', is_today: false },
                group_name: 'Plan3', group_id: 4, variant_id: 9, variant_name: 'Day B', is_rotating: true, exercises_count: 5
            }
        }, NOW).nextWorkout;
        env.window.WorkoutNextCard = { openEdit: vi.fn() };
        env.window.WorkoutSessions = { start: vi.fn(), open: vi.fn() };
        const onDeeplink = vi.fn();
        env.render(s, root, { now: NOW, onDeeplink });
        const row = root.querySelector('[data-next="workout"]');
        expect(row.querySelector('.wg-row__title').textContent).toBe('Plan3 — Day B');
        expect(row.querySelector('.wg-row__meta').textContent).toBe('tomorrow · 16:00');
        row.querySelector('[data-action="view-workout"]').click();
        expect(onDeeplink).toHaveBeenCalledWith('workouts');
        expect(env.window.WorkoutNextCard.openEdit).toHaveBeenCalledWith(9, 4);
        row.querySelector('[data-action="start-workout"]').click();
        expect(env.window.WorkoutSessions.start).toHaveBeenCalledWith(12);
    });

    it('nothing scheduled → an empty state that names the next step; Add medication is the sun (O2)', () => {
        const onAddMedication = vi.fn();
        const onCreatePlan = vi.fn();
        env.render(baseState(), root, { now: NOW, onAddMedication, onCreatePlan });
        const nextUp = root.querySelector('[data-section="next-up"]');
        expect(nextUp.querySelector('.wg-empty__title').textContent).toBe('Nothing scheduled');
        const acts = Array.from(nextUp.querySelectorAll('.wg-empty__acts .wg-btn'));
        expect(acts.map((b) => b.textContent)).toEqual(['Add medication', 'Create plan']);
        acts[0].click();
        acts[1].click();
        expect(onAddMedication).toHaveBeenCalledTimes(1);
        expect(onCreatePlan).toHaveBeenCalledTimes(1);
        expect(primaries(root)).toEqual([acts[0]]);
    });

    it('a dose more than 2h out stays on Meds: no row, no Add medication CTA, a quiet hint (med-h20s)', () => {
        const s = baseState();
        s.nextMed = { value: { scheduledAt: at(22, 0), names: ['Aspirin'], ids: [1] }, deeplink: 'meds', status: 'ok' };
        env.render(s, root, { now: NOW });
        const nextUp = root.querySelector('[data-section="next-up"]');
        expect(nextKinds(root)).toEqual([]);
        expect(nextUp.querySelector('.wg-empty')).toBeNull();
        expect(nextUp.querySelector('.wg-hint').textContent).toBe('Nothing due in the next 2 hours');
        // A padded card, not the zero-padding flush shell (med-pdv8).
        expect(nextUp.querySelector('.wg-hint').parentElement.classList.contains('wg-card--flush')).toBe(false);

        // A workout still shows; the far dose does not.
        s.nextWorkout = { value: { ...WORKOUT_TODAY, scheduled_time: '20:00' }, deeplink: 'workouts', status: 'ok' };
        env.render(s, root, { now: NOW });
        expect(nextKinds(root)).toEqual(['workout']);

        // The repaint tick brings the dose in once it is 2h away; 1h59m out is a Take.
        s.nextWorkout = baseState().nextWorkout;
        env.render(s, root, { now: new Date(2026, 3, 20, 20, 1) });
        expect(nextKinds(root)).toEqual(['med']);
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['take']);
        expect(root.querySelector('[data-next="med"] .wg-row__meta').textContent).toContain('22:00');

        // A missed dose ignores the horizon.
        s.missedDoses = { value: [MISSED], deeplink: 'meds', status: 'ok' };
        env.render(s, root, { now: NOW });
        expect(nextKinds(root)).toEqual(['med-missed']);
    });

    it('first run: with nothing scheduled Add medication is the single sun (O2, med-ckm5.3)', () => {
        const s = baseState();
        s.goalLine = env.aggregate({ features: { gamification: true } }, { gamification_goal_line: goalLinePayload({ status: 'no_goal' }) }, NOW).goalLine;
        env.render(s, root, { now: NOW });
        expect(primaries(root).map((b) => b.textContent)).toEqual(['Add medication']);
        expect(root.querySelector('[data-action="set-goal"]')).toBeNull();
    });

    it('first run with meds off: no sun from Next up and no "Set goal" fallback sun (med-ge9q)', () => {
        const s = baseState();
        s.goalLine = env.aggregate({ features: { gamification: true } }, { gamification_goal_line: goalLinePayload({ status: 'no_goal' }) }, NOW).goalLine;
        s.nextMed = { status: 'disabled' };
        env.render(s, root, { now: NOW });
        expect(primaries(root)).toEqual([]);
        expect(root.querySelector('[data-section="goal-line"]')).toBeNull();
    });

    // bd med-ckm5.3 (O2, shot 33): the last card ends the 24px reserve above the
    // tab bar at scroll end (android-qa smoke measures it on device). The stage
    // bleeds into #app's reserve and re-adds it as padding; both come from the
    // one tab-bar var, so a bar-height change moves the reserve with it.
    it('the Today stage reserves the tab bar height + 24px below the last card', () => {
        const css = fs.readFileSync(path.join(REPO_ROOT, 'web/static/css/styles.css'), 'utf8');
        expect(css).toMatch(/--wg-tabbar-reserved:\s*calc\(var\(--wg-tabbar-h\) \+ 24px\);/);
        const app = /#app\s*\{([^}]*)\}/.exec(css)[1];
        expect(app).toMatch(/padding-bottom:\s*var\(--wg-tabbar-reserved\);/);
        const stage = /\.wg-screen-stage\s*\{([^}]*)\}/.exec(css)[1];
        expect(stage).toMatch(/margin-bottom:\s*calc\(var\(--wg-tabbar-reserved\) \* -1\);/);
        expect(stage).toMatch(/padding:\s*\S+ \S+ var\(--wg-tabbar-reserved\);/);
    });

    // Next up's doses = the Meds pending set (due + snoozed rows, the badge's
    // read, bd med-ry7b.7) — never cache timing. Rows a take/skip flipped
    // optimistically drop out.
    it('Next up lists the due and snoozed rows; taken and upcoming doses are not listed', () => {
        const dose = (occId, medId, name, plannedAt, state) => ({ occId, medId, name, plannedAt, state });
        const bootstrap = {
            features: { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false },
            medications: [{ id: 'm1', name: 'Allopurinol' }, { id: 'm2', name: 'Candecor' }, { id: 'm3', name: 'Metformin' }],
            next_intake: { scheduled_at: at(15, 30), medication_names: ['Metformin'], medication_ids: ['m3'] },
            intake_history: [
                dose('i1', 'm1', 'Allopurinol', at(8, 20), 'due'),
                dose('i2', 'm2', 'Candecor', at(8, 20), 'due'),
                dose('i3', 'm1', 'Allopurinol', at(12, 0), 'taken'),
                { ...dose('i4', 'm2', 'Candecor', at(13, 0), 'snoozed'), snoozedUntil: at(14, 30) },
                dose('i5', 'm3', 'Metformin', at(15, 30), 'upcoming')
            ]
        };
        const state = env.aggregate(bootstrap, {}, NOW);
        expect(state.missedDoses.value).toEqual([
            { scheduledAt: at(8, 20), names: ['Allopurinol', 'Candecor'], ids: ['m1', 'm2'], intakeIds: ['i1', 'i2'] },
            { scheduledAt: at(13, 0), names: ['Candecor'], ids: ['m2'], intakeIds: ['i4'], snoozedUntil: at(14, 30) }
        ]);
        env.window.showMedicationConfirmModal = vi.fn();
        env.render(state, root, { now: NOW });
        // The snoozed dose says so (the Meds timeline's chip), not Missed, and
        // never takes the sun; the two missed doses fold (kit TD3).
        expect(nextKinds(root)).toEqual(['med-missed-fold', 'med-snoozed', 'med']);
        const snoozedRow = root.querySelector('[data-next="med-snoozed"]');
        expect(snoozedRow.querySelector('.wg-chip--danger')).toBeNull();
        expect(snoozedRow.querySelector('.wg-chip').textContent).toBe('Snoozed until 14:30');
        expect(snoozedRow.querySelector('.wg-row__lead--danger')).toBeNull();
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['take']);
        expect(snoozedRow.querySelector('[data-action="take"]').classList.contains('wg-btn--primary')).toBe(false);
        snoozedRow.querySelector('[data-action="take"]').click();
        expect(env.window.showMedicationConfirmModal).toHaveBeenCalledWith(['m2'], ['Candecor'], at(13, 0), 'confirm', ['i4']);
    });

    // kit TD3 / TD3b: 2+ missed doses (any slots, any days, snoozed ones not
    // counted) fold into one danger row; exactly one stays the Log row.
    it('two or more missed doses fold into one row that opens Meds → Timeline; one stays a Log row', () => {
        const dose = (occId, medId, plannedAt, state, extra) => ({ occId, medId, name: '', plannedAt, state, ...extra });
        const bootstrap = (rows) => ({
            features: { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false },
            medications: [{ id: 'm1', name: 'Allopurinol' }, { id: 'm2', name: 'Candecor' }],
            intake_history: rows,
        });
        const onDeeplink = vi.fn();
        const slotLabel = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} · day ${d.getDate()}`;
        const foldBulkActions = vi.fn(() => {
            const bar = env.document.createElement('div');
            bar.className = 'wg-hstack wg-timeline__bulk';
            return bar;
        });
        env.window.setActiveMedsSubTab = vi.fn();
        const rows = [
            dose('a', 'm1', at(8, 20, -2), 'due'),
            dose('b', 'm2', at(8, 20, -1), 'due'),
            dose('c', 'm1', at(8, 20, -1), 'due'),
            dose('d', 'm2', at(13, 0), 'snoozed', { snoozedUntil: at(14, 30) }),
        ];
        env.render(env.aggregate(bootstrap(rows), {}, NOW), root, { now: NOW, onDeeplink, slotLabel, foldBulkActions });
        expect(nextKinds(root)).toEqual(['med-missed-fold', 'med-snoozed']);
        const fold = root.querySelector('[data-next="med-missed-fold"]');
        expect(fold.querySelector('.wg-row__lead--danger')).not.toBeNull();
        expect(fold.querySelector('.wg-row__title').textContent).toBe('3 missed doses');
        expect(fold.querySelector('.wg-chip--danger').textContent).toBe('Since 08:20 · day 18');
        expect(fold.querySelector('.wg-row__meta').textContent).toContain('Allopurinol, Candecor');
        expect(fold.querySelector('.wg-btn')).toBeNull();
        // The bulk pair sits right under the fold, over its doses at their planned times.
        expect(fold.parentElement.nextElementSibling.classList.contains('wg-timeline__bulk')).toBe(true);
        expect(foldBulkActions).toHaveBeenCalledWith([
            { occId: 'a', medId: 'm1', plannedAt: at(8, 20, -2), name: 'Allopurinol' },
            { occId: 'b', medId: 'm2', plannedAt: at(8, 20, -1), name: 'Candecor' },
            { occId: 'c', medId: 'm1', plannedAt: at(8, 20, -1), name: 'Allopurinol' },
        ]);
        expect(root.querySelector('[data-section="next-up"] .wg-section__head .wg-meta').textContent).toBe('4 due');
        // Never the sun.
        expect(primaries(root)).toHaveLength(0);
        fold.querySelector('.wg-row__title').click();
        expect(env.window.setActiveMedsSubTab).toHaveBeenCalledWith('timeline');
        expect(onDeeplink).toHaveBeenCalledWith('meds');

        // A dose still snoozed in a missed slot keeps its snooze: its own
        // Snoozed row, never folded, never in the bulk pair's doses.
        foldBulkActions.mockClear();
        const mixed = [...rows.slice(0, 3), dose('e', 'm2', at(8, 20, -2), 'snoozed', { snoozedUntil: at(15, 0) })];
        env.render(env.aggregate(bootstrap(mixed), {}, NOW), root, { now: NOW, onDeeplink, slotLabel, foldBulkActions });
        expect(nextKinds(root)).toEqual(['med-missed-fold', 'med-snoozed']);
        expect(root.querySelector('[data-next="med-missed-fold"] .wg-row__title').textContent).toBe('3 missed doses');
        expect(root.querySelector('[data-next="med-snoozed"] .wg-chip').textContent).toBe('Snoozed until 15:00');
        expect(foldBulkActions.mock.calls[0][0].map((d) => d.occId)).toEqual(['a', 'b', 'c']);

        // One missed dose: the Log row, unchanged (TD3b).
        env.render(env.aggregate(bootstrap([rows[0], rows[3]]), {}, NOW), root, { now: NOW, onDeeplink, slotLabel, foldBulkActions });
        expect(nextKinds(root)).toEqual(['med-missed', 'med-snoozed']);
        expect(root.querySelector('[data-next="med-missed"] [data-action="log-missed"]')).not.toBeNull();
        expect(root.querySelector('.wg-timeline__bulk')).toBeNull();
    });

    // kit TD1: Take in the hour window (or due within the grace) is one tap;
    // 1–2 h ahead it opens the early sheet; the row itself opens the take sheet.
    it('Take is one tap inside the hour, the early sheet beyond it, and the row opens the take sheet', () => {
        const onTakeNow = vi.fn();
        const onTakeEarly = vi.fn();
        const onTakeMed = vi.fn();
        const s = baseState();
        const soon = { scheduledAt: at(14, 59), names: ['Candecor', 'Metformin'], ids: [4, 6] };
        s.nextMed = { value: soon, deeplink: 'meds', status: 'ok' };
        env.render(s, root, { now: NOW, onTakeNow, onTakeEarly, onTakeMed });
        const take = root.querySelector('[data-next="med"] [data-action="take"]');
        expect(take.textContent).toBe('Take 2');
        expect(take.classList.contains('wg-btn--primary')).toBe(true);
        take.click();
        expect(onTakeNow).toHaveBeenCalledWith(soon);
        expect(onTakeMed).not.toHaveBeenCalled();
        root.querySelector('[data-next="med"] .wg-row__title').click();
        expect(onTakeMed).toHaveBeenCalledWith(soon);

        // Due 2 min ago, inside the grace: still one tap.
        const due = { scheduledAt: at(13, 58), names: ['Aspirin'], ids: [1] };
        s.nextMed = { value: due, deeplink: 'meds', status: 'ok' };
        env.render(s, root, { now: NOW, onTakeNow, onTakeEarly, onTakeMed });
        root.querySelector('[data-next="med"] [data-action="take"]').click();
        expect(onTakeNow).toHaveBeenLastCalledWith(due);

        // A slot due inside the grace with one dose still snoozed: Take
        // acts on the due dose only; the snoozed one keeps its own row.
        const mixedSlot = env.aggregate({
            features: { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false },
            medications: [{ id: 'm1', name: 'Allopurinol' }, { id: 'm2', name: 'Candecor' }],
            intake_history: [
                { occId: 'i1', medId: 'm1', name: '', plannedAt: at(13, 58), state: 'due' },
                { occId: 'i2', medId: 'm2', name: '', plannedAt: at(13, 58), state: 'snoozed', snoozedUntil: at(14, 30) },
            ],
        }, {}, NOW);
        env.render(mixedSlot, root, { now: NOW, onTakeNow, onTakeEarly, onTakeMed });
        expect(nextKinds(root)).toEqual(['med', 'med-snoozed']);
        root.querySelector('[data-next="med"] [data-action="take"]').click();
        expect(onTakeNow).toHaveBeenLastCalledWith({ scheduledAt: at(13, 58), names: ['Allopurinol'], ids: ['m1'], intakeIds: ['i1'] });
        onTakeNow.mockClear();

        // 90 min ahead: the early sheet, no write.
        const later = { scheduledAt: at(15, 30), names: ['Aspirin'], ids: [1] };
        s.nextMed = { value: later, deeplink: 'meds', status: 'ok' };
        env.render(s, root, { now: NOW, onTakeNow, onTakeEarly, onTakeMed });
        root.querySelector('[data-next="med"] [data-action="take"]').click();
        expect(onTakeEarly).toHaveBeenCalledWith(later);
        expect(onTakeNow).not.toHaveBeenCalled();
    });

    // snoozed → due is clock-only: Today left open past the snooze deadline,
    // with no refetch, shows the dose as missed (the badge counted it all along).
    it('a cached snoozed dose turns missed once its snooze lapses, with no refetch', () => {
        const bootstrap = {
            features: { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false },
            medications: [{ id: 'm2', name: 'Candecor' }],
            intake_history: [{
                occId: 'i4', medId: 'm2', name: 'Candecor', plannedAt: at(13, 0), state: 'snoozed', snoozedUntil: at(14, 30)
            }]
        };
        env.render(env.aggregate(bootstrap, {}, NOW), root, { now: NOW });
        expect(nextKinds(root)).toEqual(['med-snoozed']);
        const later = new Date(2026, 3, 20, 14, 31);
        env.render(env.aggregate(bootstrap, {}, later), root, { now: later });
        expect(nextKinds(root)).toEqual(['med-missed']);
    });

    it('a dose that just came due is a Take with the sun, not Missed, and never doubles with next_intake', () => {
        const bootstrap = {
            features: { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false },
            medications: [{ id: 'm1', name: 'Allopurinol' }, { id: 'm3', name: 'Metformin' }],
            // still the just-passed slot inside its SWR window
            next_intake: { scheduled_at: at(13, 58), medication_names: ['Allopurinol'], medication_ids: ['m1'] },
            intake_history: [{ occId: 'i1', medId: 'm1', name: 'Allopurinol', plannedAt: at(13, 58), state: 'due' }]
        };
        env.render(env.aggregate(bootstrap, {}, NOW), root, { now: NOW });
        expect(nextKinds(root)).toEqual(['med']);
        expect(root.querySelector('.wg-chip--danger')).toBeNull();
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['take']);
    });

    it('with history cached, an out-of-date next_intake behind now is dropped, not called missed', () => {
        const bootstrap = {
            features: { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false },
            next_intake: { scheduled_at: at(8, 20), medication_names: ['Allopurinol'], medication_ids: ['m1'] },
            intake_history: [{ occId: 'i1', medId: 'm1', name: 'Allopurinol', plannedAt: at(8, 20), state: 'taken' }]
        };
        env.render(env.aggregate(bootstrap, {}, NOW), root, { now: NOW });
        expect(nextKinds(root)).toEqual([]);
        expect(root.querySelector('[data-section="next-up"] .wg-empty__title').textContent).toBe('Nothing scheduled');

        // No history cached (offline cold start): the past next_intake is the
        // only missed signal left, so it shows.
        delete bootstrap.intake_history;
        env.render(env.aggregate(bootstrap, {}, NOW), root, { now: NOW });
        expect(nextKinds(root)).toEqual(['med-missed']);
        expect(root.querySelector('.wg-chip--danger').textContent).toBe('Missed 08:20');
    });

    it('meds and workouts both off → no Next up section', () => {
        const s = baseState();
        s.nextMed = { value: null, deeplink: 'meds', status: 'disabled' };
        s.nextWorkout = { value: null, deeplink: 'workouts', status: 'disabled' };
        env.render(s, root, { now: NOW });
        expect(root.querySelector('[data-section="next-up"]')).toBeNull();
    });
});

// One Log sheet (kit LS1–LS4, med-aa18.4): Today's Log opens the food Add
// sheet with the other kinds; the sheet itself is covered by
// food.add-sheet.test.js ("One Log sheet").
describe('Today v2 — Log', () => {
    let env;
    let root;
    beforeEach(() => { env = loadRenderEnv(); root = env.document.getElementById('today-content'); });
    afterEach(() => { env.cleanup(); });

    const open = () => root.querySelector('[data-action="open-log"]').click();
    const ASNEEDED = [{ id: 9, name: 'Ibuprofen' }];
    const handlers = (extra) => ({ now: NOW, onLogFood: vi.fn(), onAddBp: vi.fn(), onAddWeight: vi.fn(), onAddNote: vi.fn(), asNeededMeds: () => [], ...extra });
    const medsOn = (s) => { s.nextMed = { value: null, deeplink: 'meds', status: 'missing' }; return s; };
    const sent = (h) => h.onLogFood.mock.calls[0][0];
    const ids = (o) => o.kinds.map((k) => k.id);

    it('opens the food Add sheet from Today with BP · Weight · Note, each running its own opener', () => {
        const h = handlers();
        env.render(baseState(), root, h);
        open();
        expect(h.onLogFood).toHaveBeenCalledTimes(1);
        const o = sent(h);
        expect(o).toEqual(expect.objectContaining({ from: 'today', food: true, view: 'home' }));
        expect(ids(o)).toEqual(['bp', 'weight', 'note']);
        o.kinds.forEach((k) => k.run());
        expect(h.onAddBp).toHaveBeenCalledTimes(1);
        expect(h.onAddWeight).toHaveBeenCalledTimes(1);
        expect(h.onAddNote).toHaveBeenCalledTimes(1);
        // No sheet of Today's own any more.
        expect(env.document.getElementById('today-log-sheet')).toBeNull();
    });

    it('Med shows only with Meds on and a When needed med, between Weight and Note', () => {
        let h = handlers({ asNeededMeds: () => ASNEEDED });
        env.render(medsOn(baseState()), root, h);
        open();
        expect(ids(sent(h))).toEqual(['bp', 'weight', 'med', 'note']);

        h = handlers();
        env.render(medsOn(baseState()), root, h);
        open();
        expect(ids(sent(h))).not.toContain('med');

        const off = baseState();
        off.nextMed = { value: null, deeplink: 'meds', status: 'disabled' };
        h = handlers({ asNeededMeds: () => ASNEEDED });
        env.render(off, root, h);
        open();
        expect(ids(sent(h))).not.toContain('med');
    });

    it('a kind whose feature is off drops out', () => {
        const s = baseState();
        s.weightLatest = { value: null, deeplink: 'weight', status: 'disabled' };
        s.sleepLastNight = { value: null, deeplink: 'health', status: 'disabled' };
        const h = handlers();
        env.render(s, root, h);
        open();
        expect(ids(sent(h))).toEqual(['bp']);
    });

    it('Food off: the kinds become the sheet; exactly one kind opens its form directly', () => {
        const s = baseState();
        s.caloriesToday = { value: null, deeplink: 'food', status: 'disabled' };
        let h = handlers();
        env.render(s, root, h);
        open();
        expect(sent(h)).toEqual(expect.objectContaining({ from: 'today', food: false, view: 'home' }));
        expect(ids(sent(h))).toEqual(['bp', 'weight', 'note']);

        const one = disabledState();
        one.bpLatest = baseState().bpLatest;
        h = handlers();
        env.render(one, root, h);
        open();
        expect(h.onAddBp).toHaveBeenCalledTimes(1);
        expect(h.onLogFood).not.toHaveBeenCalled();

        // Med the one kind: the sheet's Med pane is that form.
        const med = medsOn(disabledState());
        h = handlers({ asNeededMeds: () => ASNEEDED });
        env.render(med, root, h);
        open();
        expect(sent(h)).toEqual(expect.objectContaining({ food: false, view: 'med' }));
    });

    it('every feature that can log is off → no Log button', () => {
        env.render(disabledState(), root, { now: NOW });
        expect(root.querySelector('[data-action="open-log"]')).toBeNull();
    });

    it('default openers: showAddFoodModal gets the Today options; BP / weight forms; the notes composer', () => {
        const w = env.window;
        w.showAddFoodModal = vi.fn();
        w.showBPRecordModal = vi.fn();
        w.showWeightModal = vi.fn();
        w.switchTab = vi.fn();
        w.asNeededMeds = () => ASNEEDED;
        const notesTab = env.document.createElement('button');
        notesTab.className = 'health-tab';
        notesTab.setAttribute('data-tab', 'notes');
        notesTab.addEventListener('click', w.notesClicked = vi.fn());
        env.document.body.appendChild(notesTab);

        env.render(medsOn(baseState()), root, { now: NOW });
        open();
        expect(w.showAddFoodModal).toHaveBeenCalledTimes(1);
        const o = w.showAddFoodModal.mock.calls[0][0];
        expect(o.from).toBe('today');
        expect(ids(o)).toEqual(['bp', 'weight', 'med', 'note']);
        const run = (id) => o.kinds.find((k) => k.id === id).run();
        run('bp');
        expect(w.showBPRecordModal).toHaveBeenCalledTimes(1);
        run('weight');
        expect(w.showWeightModal).toHaveBeenCalledTimes(1);
        run('note');
        expect(w.switchTab).toHaveBeenCalledWith('health');
        expect(w.notesClicked).toHaveBeenCalledTimes(1);
        expect(w.switchTab).not.toHaveBeenCalledWith('food');
    });
});

describe('Today v2 — states (T4–T6) and offline', () => {
    let env;
    let root;
    beforeEach(() => { env = loadRenderEnv(); root = env.document.getElementById('today-content'); });
    afterEach(() => { env.cleanup(); });

    it('cold start with no cache: a skeleton shaped like the layout, nothing else', () => {
        const s = baseState();
        s.__firstRun = true;
        env.render(s, root, { now: NOW });
        const skel = root.querySelector('[data-section="skeleton"]');
        expect(skel.getAttribute('aria-busy')).toBe('true');
        const kinds = Array.from(skel.querySelectorAll('.wg-skel')).map((n) => n.className.replace('wg-skel wg-skel--', ''));
        expect(kinds).toEqual(['line', 'card', 'tile', 'tile', 'tile', 'card']);
        expect(skel.querySelector('.wg-grid3 .wg-skel--tile')).not.toBeNull();
        expect(root.querySelector('[data-section="next-up"]')).toBeNull();
    });

    it('a cached start never shows the skeleton', () => {
        env.render(baseState(), root, { now: NOW });
        expect(root.querySelector('.wg-skel')).toBeNull();
    });

    it('cold start offline → the shared offline state; settled with nothing → error + Retry', () => {
        const s = baseState();
        s.__firstRun = true;
        Object.defineProperty(env.window.navigator, 'onLine', { value: false, configurable: true });
        env.render(s, root, { now: NOW, offline: true });
        expect(root.querySelector('.wg-empty__title').textContent).toBe('No cached data yet');
        expect(root.querySelector('.wg-skel')).toBeNull();

        const onRetry = vi.fn();
        env.render(s, root, { now: NOW, settled: true, onRetry });
        const err = root.querySelector('.wg-error');
        expect(err.textContent).toContain('Couldn’t load your day.');
        err.querySelector('.wg-btn').click();
        expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('offline: cached values carry a stale "cached" chip', () => {
        const s = baseState();
        env.render(s, root, { now: NOW, offline: true });
        for (const sel of ['[data-section="bp"]', '[data-section="weight"]']) {
            const c = root.querySelector(`${sel} .wg-chip--stale`);
            expect(c, sel).not.toBeNull();
            expect(c.textContent).toBe('cached');
        }
        // Online, the same values show their age instead.
        env.render(s, root, { now: NOW });
        expect(root.querySelector('[data-section="bp"] .wg-chip--stale')).toBeNull();
    });

    it('a device-saved log still queued reads Pending on its tile', () => {
        const bootstrap = {
            features: { bp: true, weight: true, medication: false, food: false, workout: false, health: false, gamification: false },
            bp: { readings: [
                { id: 1, systolic: 130, diastolic: 82, measured_at: at(7, 0) },
                { id: 'local_optimistic_1', systolic: 121, diastolic: 78, measured_at: at(13, 50), _optimistic: true }
            ] },
            weight: { logs: [{ id: 2, weight: 85.8, measured_at: at(7, 0), isLocal: true }] }
        };
        const state = env.aggregate(bootstrap, {}, NOW);
        env.render(state, root, { now: NOW, offline: true });
        const bpPending = root.querySelector('[data-section="bp"] .wg-chip--pending');
        expect(bpPending.textContent).toBe('Pending');
        expect(root.querySelector('[data-section="bp"] .wg-stat__value').textContent).toBe('121/78');
        expect(root.querySelector('[data-section="weight"] .wg-chip--pending')).not.toBeNull();
    });

    it('every feature off → one empty state pointing at Settings', () => {
        const onDeeplink = vi.fn();
        env.render(disabledState(), root, { now: NOW, onDeeplink });
        const empty = root.querySelector('[data-section="all-off"]');
        expect(empty.querySelector('.wg-empty__title').textContent).toBe('All features are off');
        empty.querySelector('.wg-btn').click();
        expect(onDeeplink).toHaveBeenCalledWith('settings');
        expect(root.querySelector('[data-section="vitals"]')).toBeNull();
    });

    it('clears previous content on re-render', () => {
        env.render(busyState(), root, { now: NOW });
        env.render(busyState(), root, { now: NOW });
        expect(root.querySelectorAll('[data-section="next-up"]').length).toBe(1);
        expect(root.querySelectorAll('[data-section="callbar"]').length).toBe(1);
    });

    it('a mounted call card rides the call row next to Log', () => {
        env.window.WGCallAgent = {
            mountCard: vi.fn((container) => {
                const card = env.document.createElement('section');
                card.className = 'wg-btn wg-callbar__call';
                card.setAttribute('data-section', 'call-agent');
                container.appendChild(card);
                return card;
            })
        };
        env.render(baseState(), root, { now: NOW });
        const row = root.querySelector('[data-section="callbar"]');
        expect(env.window.WGCallAgent.mountCard).toHaveBeenCalledWith(row);
        expect(Array.from(row.children).map((n) => n.getAttribute('data-section') || n.getAttribute('data-action')))
            .toEqual(['call-agent', 'open-log']);
    });
});

// med-ge9q: Today renders no weight-goal card in any goal state — Health →
// Weight owns the goal. The Goal Line payload's adherence alert keeps a plain
// card whenever active, ED-safe or not.
describe('Today v2 — no Goal Line card; the adherence alert stays', () => {
    let env;
    let root;
    beforeEach(() => { env = loadRenderEnv(); root = env.document.getElementById('today-content'); });
    afterEach(() => { env.cleanup(); });

    function goalLineState(payload) {
        const state = baseState();
        state.goalLine = env.aggregate({ features: { gamification: true } }, { gamification_goal_line: payload }, NOW).goalLine;
        return state;
    }
    const card = () => root.querySelector('[data-section="goal-line"]');

    it.each([
        ['no_goal', goalLinePayload({ status: 'no_goal' })],
        ['ok with weigh-in CTA', goalLinePayload()],
        ['preliminary', goalLinePayload({ status: 'preliminary', trend_weight: null })],
        ['at_goal', goalLinePayload({ status: 'at_goal', trend_weight: 78.2, next_milestone: null })],
        ['maintaining', goalLinePayload({ status: 'maintaining', trend_weight: 77.9, next_milestone: null })],
        ['too_fast', goalLinePayload({ too_fast: true })],
        ['a pending milestone + plan', goalLinePayload({}, {
            milestone: { id: 'gamificationmilestone-weightgoal-1-4', title: 'Halfway to your weight goal' },
            plan: { paused: true },
        })],
    ])('%s → no goal card, no goal controls, no Goal Line copy', (_name, payload) => {
        env.render(goalLineState(payload), root, { now: NOW });
        expect(card()).toBeNull();
        for (const a of ['set-goal', 'weigh-in', 'ack-milestone']) expect(root.querySelector(`[data-action="${a}"]`), a).toBeNull();
        expect(root.querySelector('[data-milestone-id]')).toBeNull();
        expect(root.textContent).not.toMatch(/Goal line|Set a weight goal|1% a week|Paused this week/);
        expect(root.querySelector('[data-section="adherence-alert"]')).toBeNull();
    });

    it('an active adherence alert (ED-safe off) → the plain alert card, one link to Meds; inactive renders nothing', () => {
        const onDeeplink = vi.fn();
        env.render(goalLineState(goalLinePayload({}, { adherence_alert: { active: true, pdc: 0.72, missed_doses: 2 } })), root, { now: NOW, onDeeplink });
        const alertCard = root.querySelector('[data-section="adherence-alert"]');
        expect(alertCard.classList.contains('wg-card')).toBe(true);
        const nudge = alertCard.querySelector('.wg-today-goal__adherence');
        expect(nudge.textContent).toBe('2 missed doses recently — worth a look');
        expect(alertCard.textContent).not.toMatch(/78|82|kg/);
        nudge.click();
        expect(onDeeplink).toHaveBeenCalledWith('meds');
        expect(onDeeplink).not.toHaveBeenCalledWith('journey');
        expect(card()).toBeNull();

        env.render(goalLineState(goalLinePayload({}, { adherence_alert: { active: false, pdc: 0.95, missed_doses: 1 } })), root, { now: NOW });
        expect(root.querySelector('[data-section="adherence-alert"]')).toBeNull();
    });

    it('gamification flag off → no alert card either', () => {
        const off = baseState();
        off.goalLine = env.aggregate({ features: { gamification: false } },
            { gamification_goal_line: goalLinePayload({}, { adherence_alert: { active: true, pdc: 0.6, missed_doses: 3 } }) }, NOW).goalLine;
        env.render(off, root, { now: NOW });
        expect(root.querySelector('[data-section="adherence-alert"]')).toBeNull();
    });

    // med-8tur.12: ED-safe rides the Goal Line payload — no Goal Line card and
    // no weight numbers on Today (the weight metric cells go 'disabled').
    it('ED-safe payload → no Goal Line card and no weight metric on Today', () => {
        const bootstrap = {
            features: { gamification: true, weight: true },
            weight: { logs: [{ measured_at: NOW.toISOString(), weight: 82.4 }] },
        };
        const safe = env.aggregate(bootstrap, { gamification_goal_line: { enabled: false, ed_safe: true } }, NOW);
        expect(safe.goalLine.status).toBe('disabled');
        expect(safe.weightLatest.status).toBe('disabled');
        expect(safe.weightTrend7d.status).toBe('disabled');

        const normal = env.aggregate(bootstrap, { gamification_goal_line: goalLinePayload() }, NOW);
        expect(normal.weightLatest.status).toBe('ok');
    });

    // med-njny: ED-safe holds with Journey off — the route's disabled payload
    // carries ed_safe and Today obeys it without a gamification gate.
    it('Journey off + ED-safe → no weight metric on Today; ED-safe off → shown', () => {
        const bootstrap = {
            features: { gamification: false, weight: true },
            weight: { logs: [{ measured_at: NOW.toISOString(), weight: 82.4 }] },
        };
        const safe = env.aggregate(bootstrap, { gamification_goal_line: { enabled: false, ed_safe: true } }, NOW);
        expect(safe.goalLine.status).toBe('disabled');
        expect(safe.weightLatest.status).toBe('disabled');
        expect(safe.weightTrend7d.status).toBe('disabled');

        const open = env.aggregate(bootstrap, { gamification_goal_line: { enabled: false, ed_safe: false } }, NOW);
        expect(open.goalLine.status).toBe('disabled');
        expect(open.weightLatest.status).toBe('ok');
    });

    it('ED-safe + active adherence alert → the alert line alone, no weight numbers', () => {
        const bootstrap = {
            features: { gamification: true, weight: true, bp: false, food: false, medication: true, workout: false, health: false },
            weight: { logs: [{ measured_at: NOW.toISOString(), weight: 82.4 }] },
        };
        const payload = { enabled: false, ed_safe: true, adherence_alert: { active: true, pdc: 0.6, missed_doses: 3 } };
        const state = env.aggregate(bootstrap, { gamification_goal_line: payload }, NOW);
        const onDeeplink = vi.fn();
        env.render(state, root, { now: NOW, onDeeplink });

        const alert = root.querySelector('[data-section="adherence-alert"] .wg-today-goal__adherence');
        expect(alert.textContent).toBe('3 missed doses recently — worth a look');
        alert.click();
        expect(onDeeplink).toHaveBeenCalledWith('meds');
        expect(card()).toBeNull();
        expect(root.textContent).not.toMatch(/82\.4|kg/);
    });
});

// The card's cache entry must evict on its SOURCE tags: only goal milestones
// sync under 'gamification' (sync.js RECORD_TAGS), so a weigh-in, session, BP
// reading, synced goal edit or feature flip would otherwise repaint a stale
// card. Eviction → Today's loader sees it missing and refetches.
describe('Goal Line cache tags', () => {
    beforeEach(() => { allowConsoleNoise(); });

    it.each(['gamification', 'weight', 'workout', 'bp', 'settings', 'medications', 'history'])('invalidating %s evicts gamification_goal_line', async (tag) => {
        const { window, cacheMap, cleanup } = loadDataStoreEnv({
            initialCache: { gamification_goal_line: { enabled: true }, food_products_cache: { keep: true } }
        });
        try {
            window.eval(fs.readFileSync(CACHE_KEYS_JS, 'utf8'));
            window.CacheKeys.registerAll(window.DataStore);
            await window.DataStore.invalidateTags([tag]);
            expect(cacheMap.has('gamification_goal_line')).toBe(false);
            expect(cacheMap.has('food_products_cache')).toBe(true);
        } finally {
            cleanup();
        }
    });
});

// Trackers card (screens-trackers.html TR1/TR1b, med-1vy5.2): tiles over the
// cached GET /api/trackers list, writes through the real DataStore
// .applyOptimistic, repaints from the cache the way requestTabRefresh →
// loadToday does in the app.
describe('Trackers card', () => {
    const UTILS_JS = path.join(REPO_ROOT, 'web/static/js/core/utils.js');
    const MODAL_MANAGER_JS = path.join(REPO_ROOT, 'web/static/js/core/modal-manager.js');
    const WG_PAGE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-page.js');
    const WATER = {
        id: 'tracker-w', name: 'Water', emoji: 'drop', kind: 'count', unit: 'glass', step: 1,
        target: { op: 'atLeast', value: 8, period: 'day' }, progress: { total: 5, target: 8, met: false },
        todayLogs: [{ id: 'trackerlog-a', trackerId: 'tracker-w', at: at(9, 15), amount: 5 }],
    };
    const COLA = {
        id: 'tracker-c', name: 'Cola', emoji: '', kind: 'count', unit: 'can', step: 1,
        target: { op: 'atMost', value: 1, period: 'day' }, progress: { total: 2, target: 1, met: false },
        todayLogs: [],
    };
    const COFFEE = {
        id: 'tracker-k', name: 'Coffee', emoji: 'cup', kind: 'count', unit: 'cup', step: 1,
        target: { op: 'atMost', value: 3, period: 'day' }, progress: { total: 3, target: 3, met: true },
        todayLogs: [],
    };
    const VITAMINS = {
        id: 'tracker-v', name: 'Vitamins', emoji: '🍊', kind: 'check', unit: null, step: 1,
        target: { op: 'atLeast', value: 1, period: 'day' }, progress: { total: 0, target: 1, met: false },
        todayLogs: [],
    };

    let env;
    let root;
    let toasts;
    function setup(list) {
        allowConsoleNoise();
        env = loadDataStoreEnv({ initialCache: { trackers: JSON.parse(JSON.stringify(list)) } });
        const w = env.window;
        for (const f of [UTILS_JS, MODAL_MANAGER_JS, WG_PAGE_JS, EMPTY_STATE_JS, WG_ICONS_JS, WG_CHIP_JS, WG_SPARKLINE_JS, TODAY_JS]) {
            w.eval(fs.readFileSync(f, 'utf8'));
        }
        root = w.document.createElement('div');
        w.document.body.appendChild(root);
        toasts = [];
        w.SyncManager = { showToast: (message, type, opts) => { toasts.push({ message, opts }); return { root: null, dismiss() {} }; } };
        // A write still settling after teardown (env nulled) has nothing to repaint.
        const mine = env;
        const repaint = () => { if (env === mine) w.TodayDashboard.renderToday({ trackers: mine.cacheMap.get('trackers') }, root, { now: NOW }); };
        w.requestTabRefresh = repaint;
        repaint();
    }
    afterEach(() => { if (env) env.cleanup(); env = null; });

    const tile = (id) => root.querySelector(`[data-tracker-id="${id}"]`);
    const cached = (id) => env.cacheMap.get('trackers').find((t) => t.id === id);

    it('renders one tile per tracker with goal, limit, over-limit and check states; no trackers → no card', () => {
        setup([WATER, COFFEE, COLA, VITAMINS]);
        const card = root.querySelector('[data-section="trackers"]');
        expect(card.querySelectorAll('.wg-trk')).toHaveLength(4);
        expect(tile('tracker-w').querySelector('.wg-trk__val').textContent).toBe('5/ 8 glasses');
        expect(tile('tracker-w').textContent).toContain('3 to go');
        expect(tile('tracker-w').querySelector('.wg-meter__fill--sage')).not.toBeNull();
        expect(tile('tracker-k').dataset.state).toBe('at');
        expect(tile('tracker-k').textContent).toContain('At limit');
        expect(tile('tracker-k').classList.contains('wg-trk--met')).toBe(false);
        expect(tile('tracker-c').classList.contains('wg-trk--over')).toBe(true);
        expect(tile('tracker-c').querySelector('.wg-chip--warn').textContent).toContain('1 over');
        expect(tile('tracker-c').querySelector('.wg-trk__val small').textContent).toBe('/ ≤1 can');
        expect(tile('tracker-v').querySelector('.wg-trk__glyph--emoji').textContent).toBe('🍊');
        expect(tile('tracker-v').querySelector('.wg-trk__val').textContent).toBe('Not yet');
        env.cleanup();

        setup([]);
        expect(root.querySelector('[data-section="trackers"] .wg-empty')).not.toBeNull();
        env.window.TodayDashboard.renderToday({ trackers: null }, root, { now: NOW });
        expect(root.querySelector('[data-section="trackers"]')).toBeNull();
    });

    it('weekly tile renders a Mon..Sun strip (hit days, today ringed, future dimmed) and moves on tap; monthly keeps the meter', async () => {
        const WEEKLY = {
            id: 'tracker-s', name: 'Stretching', emoji: 'stretch', kind: 'count', unit: null, step: 1,
            target: { op: 'atLeast', value: 3, period: 'week' }, day: '2026-04-20',
            progress: {
                total: 2, target: 3, met: false,
                days: ['20', '21', '22', '23', '24', '25', '26'].map((d, i) => ({ day: `2026-04-${d}`, total: i === 0 ? 2 : 0 })),
            },
            todayLogs: [{ id: 'trackerlog-s', trackerId: 'tracker-s', at: at(9, 0), amount: 1 }],
        };
        const MONTHLY = { ...WEEKLY, id: 'tracker-m', target: { op: 'atLeast', value: 8, period: 'month' }, progress: { total: 2, target: 8, met: false } };
        setup([WEEKLY, MONTHLY]);
        const segs = [...tile('tracker-s').querySelectorAll('.wg-trk__week i')];
        expect(segs).toHaveLength(7);
        expect(segs.map((s) => s.classList.contains('is-hit'))).toEqual([true, false, false, false, false, false, false]);
        expect(segs.findIndex((s) => s.classList.contains('is-today'))).toBe(0);
        expect(segs.map((s) => s.classList.contains('is-future'))).toEqual([false, true, true, true, true, true, true]);
        expect(tile('tracker-s').querySelector('.wg-meter')).toBeNull();
        expect(tile('tracker-m').querySelector('.wg-trk__week')).toBeNull();
        expect(tile('tracker-m').querySelector('.wg-meter')).not.toBeNull();

        env.window.apiCall = vi.fn(() => new Promise(() => {}));
        tile('tracker-s').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(cached('tracker-s').progress.days[0].total).toBe(3));
        expect(cached('tracker-s').progress.days[1].total).toBe(0);
    });

    it('tap: +step instantly, commits the server log id (survives reload), Undo deletes exactly that tap', async () => {
        setup([WATER]);
        let resolvePost;
        env.window.apiCall = vi.fn((url, method) => (method === 'POST'
            ? new Promise((r) => { resolvePost = r; })
            : Promise.resolve(true)));
        tile('tracker-w').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalled());
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-w/log', 'POST', { amount: 1 });
        // Optimistic: the tile and the cache move before the write resolves.
        expect(cached('tracker-w').progress.total).toBe(6);
        expect(tile('tracker-w').querySelector('.wg-trk__val').textContent).toBe('6/ 8 glasses');

        resolvePost({ id: 'trackerlog-b', trackerId: 'tracker-w', at: at(14, 0), amount: 1 });
        await vi.waitFor(() => expect(toasts).toHaveLength(1));
        expect(cached('tracker-w').todayLogs.map((l) => l.id)).toEqual(['trackerlog-b', 'trackerlog-a']);
        expect(toasts[0].message).toBe('Water +1');
        expect(toasts[0].opts.detail).toBe('6 / 8 glasses');
        // A double tap at the message's height must not undo it (med-rnn7).
        expect(toasts[0].opts.tapPause).toBe(true);

        toasts[0].opts.action.onClick();
        await vi.waitFor(() => expect(cached('tracker-w').progress.total).toBe(5));
        expect(env.window.apiCall).toHaveBeenLastCalledWith('/api/trackers/tracker-w/log/trackerlog-b', 'DELETE', null, { deleting: true });
        expect(cached('tracker-w').todayLogs.map((l) => l.id)).toEqual(['trackerlog-a']);
        expect(tile('tracker-w').querySelector('.wg-trk__val').textContent).toBe('5/ 8 glasses');
    });

    it('a failed write rolls back to the prior count and shows no Undo', async () => {
        setup([WATER]);
        env.window.apiCall = vi.fn(async () => null);
        tile('tracker-w').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalled());
        await vi.waitFor(() => expect(cached('tracker-w').progress.total).toBe(5));
        expect(cached('tracker-w').todayLogs).toHaveLength(1);
        expect(tile('tracker-w').querySelector('.wg-trk__val').textContent).toBe('5/ 8 glasses');
        expect(toasts).toHaveLength(0);
    });

    it('limit: the tap that crosses it turns the tile over-limit', async () => {
        setup([COFFEE]);
        env.window.apiCall = vi.fn(async () => ({ id: 'trackerlog-k', trackerId: 'tracker-k', at: at(14, 0), amount: 1 }));
        tile('tracker-k').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(tile('tracker-k').classList.contains('wg-trk--over')).toBe(true));
        expect(tile('tracker-k').textContent).toContain('1 over');
        expect(cached('tracker-k').progress).toEqual({ total: 4, target: 3, met: false });
    });

    // med-1vy5.8: a limit tap logs a slip — never "Done today"; the weekly
    // strip inverts (clean sage, slip warn); a max-0 limit shows days clean.
    const weekDays = (totals) => ['20', '21', '22', '23', '24', '25', '26'].map((d, i) => ({ day: `2026-04-${d}`, total: totals[i] || 0 }));
    const NO_ALCOHOL = {
        id: 'tracker-a', name: 'No alcohol', emoji: '', kind: 'check', unit: null, step: 1,
        target: { op: 'atMost', value: 1, period: 'week' }, day: '2026-04-20',
        progress: { total: 0, target: 1, met: true, cleanDays: 9, days: weekDays([]) },
        todayLogs: [],
    };
    const NO_NIGHT = {
        ...NO_ALCOHOL, id: 'tracker-n', name: 'No night eating',
        target: { op: 'atMost', value: 0, period: 'week' },
        progress: { total: 0, target: 0, met: true, cleanDays: 3, days: weekDays([]) },
    };
    const segClasses = (id) => [...tile(id).querySelectorAll('.wg-trk__week i')]
        .map((s) => ['is-clean', 'is-slip', 'is-hit', 'is-future'].filter((c) => s.classList.contains(c)).join(' '));

    it('check limit ≤1/week: slip strip, "Tap if you slip"; a tap logs a slip → Slipped today + At limit', async () => {
        const MID_WEEK = { ...NO_ALCOHOL, id: 'tracker-a2', day: '2026-04-22', progress: { total: 1, target: 1, met: true, cleanDays: 2, days: weekDays([1]) } };
        setup([NO_ALCOHOL, MID_WEEK]);
        expect(segClasses('tracker-a2')).toEqual(['is-slip', 'is-clean', 'is-clean', 'is-future', 'is-future', 'is-future', 'is-future']);
        expect(tile('tracker-a2').textContent).toContain('At limit');

        const a = () => tile('tracker-a');
        expect(a().classList.contains('wg-trk--limit')).toBe(true);
        expect(a().querySelector('.wg-trk__val').textContent).toBe('0/ ≤1 this week');
        expect(a().textContent).toContain('Tap if you slip');
        expect(a().textContent).toContain('1 left this week');
        expect(a().textContent).not.toMatch(/Done today|Tap when done/);
        expect(a().querySelector('[data-action="tracker-tap"]').getAttribute('aria-label')).toBe('No alcohol, no slip today. Tap if you slip');
        expect(segClasses('tracker-a')).toEqual(['is-clean', 'is-future', 'is-future', 'is-future', 'is-future', 'is-future', 'is-future']);

        const logId = 'trackerlog:tracker-a:2026-04-20';
        env.window.apiCall = vi.fn(async () => ({ id: logId, trackerId: 'tracker-a', date: '2026-04-20', done: true }));
        a().querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(toasts).toHaveLength(1));
        expect(toasts[0].message).toBe('No alcohol — slip logged');
        expect(toasts[0].opts.detail).toBe('1 / ≤1 this week');
        expect(a().textContent).toContain('Slipped today');
        expect(a().textContent).toContain('At limit');
        expect(a().querySelector('.wg-trk__tick--slip')).not.toBeNull();
        expect(a().classList.contains('wg-trk--met')).toBe(false);
        expect(segClasses('tracker-a')[0]).toBe('is-slip');
        expect(a().querySelector('[data-action="tracker-tap"]').getAttribute('aria-label')).toBe('No alcohol, slipped today. Tap to undo');
    });

    it('max-0 limit: "N days clean" (never 0 / ≤0); a slip → Slipped today + over chip; undo restores the streak', async () => {
        const NO_COLA = {
            id: 'tracker-z', name: 'Cola', emoji: '', kind: 'count', unit: 'can', step: 1,
            target: { op: 'atMost', value: 0, period: 'day' }, progress: { total: 0, target: 0, met: true, cleanDays: 1 }, todayLogs: [],
        };
        setup([NO_NIGHT, NO_COLA]);
        const n = () => tile('tracker-n');
        expect(n().querySelector('.wg-trk__val').textContent).toBe('3days clean');
        expect(tile('tracker-z').querySelector('.wg-trk__val').textContent).toBe('1day clean');
        expect(root.textContent).not.toContain('≤0');
        expect(n().querySelector('.wg-chip')).toBeNull();
        expect(n().querySelector('[data-action="tracker-tap"]').getAttribute('aria-label')).toBe('No night eating, 3 days clean. Tap if you slip');

        const logId = 'trackerlog:tracker-n:2026-04-20';
        env.window.apiCall = vi.fn(async (url, method) => ({ id: logId, trackerId: 'tracker-n', date: '2026-04-20', done: method === 'POST' }));
        n().querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(toasts).toHaveLength(1));
        expect(n().querySelector('.wg-trk__val').textContent).toBe('Slipped today');
        expect(n().classList.contains('wg-trk--over')).toBe(true);
        expect(n().querySelector('.wg-chip--warn').textContent).toContain('1 over this week');
        expect(toasts[0].opts.detail).toBe('1 over this week');

        toasts[0].opts.action.onClick();
        await vi.waitFor(() => expect(cached('tracker-n').todayLogs).toEqual([]));
        expect(env.window.apiCall).toHaveBeenLastCalledWith(`/api/trackers/tracker-n/log/${encodeURIComponent(logId)}`, 'DELETE', null, { deleting: false });
        expect(n().querySelector('.wg-trk__val').textContent).toBe('3days clean');
        expect(n().querySelector('.wg-chip')).toBeNull();
    });

    it('max-0 limit loaded with a slip today: the sheet says Log a slip / Slipped today; undo refetches the streak', async () => {
        const logId = 'trackerlog:tracker-n:2026-04-20';
        const slipped = {
            ...NO_NIGHT, progress: { total: 1, target: 0, met: false, cleanDays: 0, days: weekDays([1]) },
            todayLogs: [{ id: logId, trackerId: 'tracker-n', date: '2026-04-20', done: true }],
        };
        setup([slipped]);
        tile('tracker-n').querySelector('[data-action="tracker-more"]').click();
        const sheet = () => env.window.document.getElementById('today-tracker-sheet');
        expect(sheet().querySelector('.wg-stat__value').textContent).toBe('Slipped today');
        expect(sheet().querySelector('[data-log-id] .wg-row__title').textContent).toBe('Slip');
        env.window.apiCall = vi.fn(async (url, method) => (method === 'GET'
            ? [{ ...NO_NIGHT, progress: { ...NO_NIGHT.progress, cleanDays: 5 } }]
            : { id: logId, trackerId: 'tracker-n', date: '2026-04-20', done: false }));
        sheet().querySelector('[data-action="tracker-delete-log"]').click();
        await vi.waitFor(() => expect(toasts.find((t) => t.message === 'No night eating — slip removed')).toBeTruthy());
        await vi.waitFor(() => expect(tile('tracker-n').querySelector('.wg-trk__val').textContent).toBe('5days clean'));
        expect(sheet().querySelector('[data-action="tracker-add"]').textContent).toBe('Log a slip today');
    });

    it('check tile toggles: tap marks today done, tap again unchecks by the day log id', async () => {
        setup([VITAMINS]);
        const logId = 'trackerlog:tracker-v:2026-04-20';
        env.window.apiCall = vi.fn(async (url, method) => (method === 'POST'
            ? { id: logId, trackerId: 'tracker-v', date: '2026-04-20', done: true }
            : { id: logId, trackerId: 'tracker-v', date: '2026-04-20', done: false }));
        tile('tracker-v').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(cached('tracker-v').todayLogs.map((l) => l.id)).toEqual([logId]));
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-v/log', 'POST', {});
        expect(tile('tracker-v').classList.contains('wg-trk--met')).toBe(true);
        expect(tile('tracker-v').querySelector('.wg-trk__val').textContent).toBe('Done');

        tile('tracker-v').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(cached('tracker-v').todayLogs).toEqual([]));
        expect(env.window.apiCall).toHaveBeenLastCalledWith(`/api/trackers/tracker-v/log/${encodeURIComponent(logId)}`, 'DELETE', null, { deleting: false });
        expect(tile('tracker-v').querySelector('.wg-trk__val').textContent).toBe('Not yet');
        expect(cached('tracker-v').progress.total).toBe(0);
    });

    it('a list cached on an earlier day shows no stale logs, and a check tap marks today instead of deleting yesterday', async () => {
        const doneYesterday = {
            ...VITAMINS, day: '2026-04-10', timeZone: 'UTC',
            progress: { total: 1, target: 1, met: true },
            todayLogs: [{ id: 'trackerlog:tracker-v:2026-04-10', trackerId: 'tracker-v', date: '2026-04-10', done: true }],
        };
        setup([{ ...WATER, day: '2026-04-10', timeZone: 'UTC' }, doneYesterday]);
        expect(tile('tracker-w').querySelector('.wg-trk__val').textContent).toBe('0/ 8 glasses');
        expect(tile('tracker-v').querySelector('.wg-trk__val').textContent).toBe('Not yet');
        env.window.apiCall = vi.fn(async () => ({ id: 'trackerlog:tracker-v:2026-04-20', trackerId: 'tracker-v', date: '2026-04-20', done: true }));
        tile('tracker-v').querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalled());
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-v/log', 'POST', {});
    });

    it('log sheet: custom amount via the stepper; a row delete undoes from the toast by re-logging it', async () => {
        setup([WATER]);
        let posts = 0;
        env.window.apiCall = vi.fn(async (url, method, body) => (method === 'POST'
            ? { id: `trackerlog-p${++posts}`, trackerId: 'tracker-w', at: body.at || at(14, 0), amount: body.amount }
            : true));
        tile('tracker-w').querySelector('[data-action="tracker-more"]').click();
        const sheet = () => env.window.document.getElementById('today-tracker-sheet');
        expect(sheet().classList.contains('hidden')).toBe(false);
        expect(sheet().querySelectorAll('[data-log-id]')).toHaveLength(1);
        sheet().querySelector('[data-action="tracker-more-amount"]').click();
        expect(sheet().querySelector('[data-action="tracker-add"]').textContent).toBe('Add 2 glasses');
        sheet().querySelector('[data-action="tracker-add"]').click();
        await vi.waitFor(() => expect(cached('tracker-w').progress.total).toBe(7));
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-w/log', 'POST', { amount: 2 });
        // The open sheet follows the repaint.
        await vi.waitFor(() => expect(sheet().querySelectorAll('[data-log-id]')).toHaveLength(2));

        sheet().querySelector('[data-log-id="trackerlog-a"] [data-action="tracker-delete-log"]').click();
        await vi.waitFor(() => expect(toasts.find((t) => t.message === 'Removed +5 glasses')).toBeTruthy());
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-w/log/trackerlog-a', 'DELETE', null, { deleting: true });
        expect(cached('tracker-w').progress.total).toBe(2);
        expect(cached('tracker-w').todayLogs.map((l) => l.id)).toEqual(['trackerlog-p1']);
        toasts.find((t) => t.message === 'Removed +5 glasses').opts.action.onClick();
        await vi.waitFor(() => expect(cached('tracker-w').progress.total).toBe(7));
        // Undo re-logs the same amount at its original time; the 14:00 entry is untouched.
        expect(env.window.apiCall).toHaveBeenLastCalledWith('/api/trackers/tracker-w/log', 'POST', { amount: 5, at: at(9, 15) });
        await vi.waitFor(() => expect(cached('tracker-w').todayLogs.map((l) => l.id).sort()).toEqual(['trackerlog-p1', 'trackerlog-p2']));
    });

    it('log sheet: the Delete button of a done check is a delete, not an un-tick (med-vbx2)', async () => {
        setup([{
            id: 'tracker-v', name: 'Vitamins', emoji: '', kind: 'check', unit: null, step: 1,
            target: { op: 'atLeast', value: 1, period: 'day' }, progress: { total: 1, target: 1, met: true },
            todayLogs: [{ id: 'trackerlog-v', trackerId: 'tracker-v', done: true }], earlierLogs: [],
        }]);
        env.window.apiCall = vi.fn(async (url, method) => (method === 'GET' ? [] : true));
        tile('tracker-v').querySelector('[data-action="tracker-more"]').click();
        env.window.document.querySelector('#today-tracker-sheet [data-log-id="trackerlog-v"] [data-action="tracker-delete-log"]').click();
        await vi.waitFor(() => expect(env.window.apiCall)
            .toHaveBeenCalledWith('/api/trackers/tracker-v/log/trackerlog-v', 'DELETE', null, { deleting: true }));
    });

    it('log sheet: a mis-tap from an earlier day is removable later; the tile takes the server row; Undo re-logs it (med-s00k)', async () => {
        const Y = { id: 'trackerlog-y', trackerId: 'tracker-r', at: at(21, 40, -1), amount: 1 };
        const X = { id: 'trackerlog-x', trackerId: 'tracker-r', at: at(8, 0, -3), amount: 1 };
        const READING = {
            id: 'tracker-r', name: 'Reading', emoji: '', kind: 'count', unit: null, step: 1,
            target: { op: 'atLeast', value: 1, period: 'month' }, progress: { total: 2, target: 1, met: true },
            todayLogs: [], earlierLogs: [Y, X],
        };
        setup([READING]);
        let serverRow = READING;
        env.window.apiCall = vi.fn(async (url, method, body) => {
            if (method === 'GET') return [serverRow];
            if (method === 'DELETE') return true;
            return { id: 'trackerlog-y2', trackerId: 'tracker-r', at: body.at, amount: body.amount };
        });
        tile('tracker-r').querySelector('[data-action="tracker-more"]').click();
        const sheet = () => env.window.document.getElementById('today-tracker-sheet');
        const earlier = () => sheet().querySelector('[data-tracker-earlier]');
        expect(earlier().querySelectorAll('[data-log-id]')).toHaveLength(2);
        const title = earlier().querySelector('[data-log-id="trackerlog-y"] .wg-row__title').textContent;
        expect(title).toContain('Apr 19');
        expect(title).toContain('21:40');

        serverRow = { ...READING, progress: { total: 1, target: 1, met: true }, earlierLogs: [X] };
        earlier().querySelector('[data-log-id="trackerlog-y"] [data-action="tracker-delete-log"]').click();
        await vi.waitFor(() => expect(toasts.find((t) => t.message === 'Removed +1')).toBeTruthy());
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-r/log/trackerlog-y', 'DELETE', null, { deleting: true });
        await vi.waitFor(() => expect(cached('tracker-r').progress.total).toBe(1));
        expect(tile('tracker-r').querySelector('.wg-trk__val').textContent).toBe('1/ 1 this month');
        await vi.waitFor(() => expect(earlier().querySelectorAll('[data-log-id]')).toHaveLength(1));

        serverRow = { ...READING, earlierLogs: [{ ...Y, id: 'trackerlog-y2' }, X] };
        toasts.find((t) => t.message === 'Removed +1').opts.action.onClick();
        await vi.waitFor(() => expect(cached('tracker-r').progress.total).toBe(2));
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-r/log', 'POST', { amount: 1, at: Y.at });
        expect(cached('tracker-r').earlierLogs.map((l) => l.id)).toEqual(['trackerlog-y2', 'trackerlog-x']);
    });

    // ---- create / edit / archive (TR2) and history (TR3), med-1vy5.3 ----
    const $ = (sel) => env.window.document.querySelector(sel);
    const editor = () => env.window.document.getElementById('today-tracker-editor');
    const type = (sel, value) => {
        const i = editor().querySelector(sel);
        i.value = value;
        i.dispatchEvent(new env.window.Event('input'));
    };

    it('empty state: Add a tracker opens the template step; Not now collapses the card to its header', () => {
        setup([]);
        expect(root.querySelector('[data-section="trackers"] .wg-empty__title').textContent).toBe('Track anything');
        root.querySelector('[data-action="tracker-empty-add"]').click();
        expect(editor().classList.contains('hidden')).toBe(false);
        expect(editor().dataset.step).toBe('pick');
        expect([...editor().querySelectorAll('[data-template]')].map((r) => r.dataset.template))
            .toEqual(['Water', 'Coffee', 'No alcohol', 'Late-night snack', 'Stretching', 'Vitamins']);
        expect(editor().querySelector('[data-template="Stretching"] .wg-row__meta').textContent).toBe('Check · 3 times a week');
        expect(editor().querySelector('[data-template="Vitamins"] .wg-row__meta').textContent).toBe('Check · every day');
        expect(editor().querySelector('[data-template="No alcohol"] .wg-row__meta').textContent).toBe('Limit · hold for 7 days');
        editor().querySelector('[data-action="close"]').click();
        expect(editor().classList.contains('hidden')).toBe(true);

        root.querySelector('[data-action="tracker-empty-dismiss"]').click();
        expect(root.querySelector('[data-section="trackers"] .wg-empty')).toBeNull();
        env.window.requestTabRefresh();
        expect(root.querySelector('[data-section="trackers"] .wg-empty')).toBeNull();
        expect(root.querySelector('[data-section="trackers"] [data-action="tracker-new"]')).not.toBeNull();
    });

    it('create from a template: prefilled, tweakable, reminder on; the tile appears and commits the server id', async () => {
        setup([]);
        // The commit takes the server's list row: it carries the day/timeZone
        // a cached list needs to notice midnight.
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        let saved = null;
        env.window.apiCall = vi.fn(async (url, method, body) => {
            if (method === 'POST') { saved = { id: 'tracker-n', ...body, archived: false, createdAt: at(14, 0) }; return saved; }
            return [{ ...saved, progress: { total: 0, target: 10, met: false }, todayLogs: [], day: '2026-04-20', timeZone: zone }];
        });
        root.querySelector('[data-action="tracker-new"]').click();
        editor().querySelector('[data-template="Water"]').click();
        expect(editor().dataset.step).toBe('form');
        expect(editor().querySelector('[data-input="name"]').value).toBe('Water');
        expect(editor().querySelector('[data-input="unit"]').value).toBe('glass');
        expect(editor().querySelector('[data-icon-pick="drop"]').getAttribute('aria-pressed')).toBe('true');
        expect(editor().querySelector('[data-role="tracker-rule"]').textContent).toBe('At least 8 glasses a day. Each tap on the tile adds 1.');
        type('[data-input="name"]', 'H2O');
        type('[data-input="value"]', '10');
        expect(editor().querySelector('[data-role="tracker-rule"]').textContent).toBe('At least 10 glasses a day. Each tap on the tile adds 1.');
        editor().querySelector('[data-action="tracker-reminder"]').click();
        expect(editor().querySelector('[data-input="reminderTime"]').value).toBe('20:00');
        editor().querySelector('[data-action="tracker-save"]').click();

        expect(editor().classList.contains('hidden')).toBe(true);
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers', 'POST', {
            name: 'H2O', emoji: 'drop', kind: 'count', unit: 'glass', step: 1,
            target: { op: 'atLeast', value: 10, period: 'day' }, reminder: { time: '20:00' },
        }));
        await vi.waitFor(() => expect(cached('tracker-n')).toBeTruthy());
        expect(cached('tracker-n').progress).toEqual({ total: 0, target: 10, met: false });
        expect(cached('tracker-n')).toMatchObject({ day: '2026-04-20', timeZone: zone });
        expect(tile('tracker-n').querySelector('.wg-trk__val').textContent).toBe('0/ 10 glasses');
    });

    it('create from scratch: inline errors block Save; a 0 limit is valid and carries no reminder', async () => {
        setup([]);
        env.window.apiCall = vi.fn(async (url, method, body) => ({ id: 'tracker-z', ...body, createdAt: at(14, 0) }));
        root.querySelector('[data-action="tracker-new"]').click();
        editor().querySelector('[data-action="tracker-custom"]').click();
        editor().querySelector('[data-action="tracker-save"]').click();
        expect(env.window.apiCall).not.toHaveBeenCalled();
        expect(editor().classList.contains('hidden')).toBe(false);
        expect(editor().querySelector('[data-field="name"]').classList.contains('wg-field--error')).toBe(true);
        expect(editor().querySelector('[data-field="name"] .wg-error').textContent).toBe('Add a name so you can find it on Today');
        expect(editor().querySelector('[data-field="value"] .wg-error').textContent).toContain('switch to Limit and use 0');
        expect(env.window.document.activeElement).toBe(editor().querySelector('[data-input="name"]'));

        type('[data-input="name"]', 'Cola');
        editor().querySelector('[data-action="tracker-reminder"]').click();
        editor().querySelector('[data-seg="op"] [data-value="atMost"]').click();
        expect(editor().querySelector('[data-action="tracker-reminder"]')).toBeNull();
        expect(editor().textContent).toContain('No reminder for limits');
        type('[data-input="value"]', '0');
        editor().querySelector('[data-seg="period"] [data-value="week"]').click();
        editor().querySelector('[data-action="tracker-save"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers', 'POST', {
            name: 'Cola', emoji: '', kind: 'count', unit: null, step: 1,
            target: { op: 'atMost', value: 0, period: 'week' }, reminder: null,
        }));
        await vi.waitFor(() => expect(cached('tracker-z')).toBeTruthy());
    });

    // med-1vy5.9 / med-yd2u: an abstain template is a 7-day streak (max 0,
    // hold for N days); a tap = a slip. A non-zero limit brings the period back.
    it('No alcohol template: a 7-day streak — days replace the period; a non-zero limit restores it; Manage reads slips', async () => {
        setup([NO_ALCOHOL, NO_NIGHT, COFFEE]);
        let saved = null;
        env.window.apiCall = vi.fn(async (url, method, body) => {
            if (method === 'POST') { saved = { id: 'tracker-x', ...body, createdAt: at(14, 0) }; return saved; }
            return [{ ...saved, progress: { total: 0, target: 0, met: true, cleanDays: 1, bestDays: 1, goal: { days: 7, achieved: false } }, todayLogs: [] }];
        });
        root.querySelector('[data-action="tracker-manage"]').click();
        expect($('#today-tracker-manage [data-manage-id="tracker-a"] .wg-row__meta').textContent).toBe('Limit · at most 1 slip a week');
        expect($('#today-tracker-manage [data-manage-id="tracker-n"] .wg-row__meta').textContent).toBe('Limit · no slips a week');
        expect($('#today-tracker-manage [data-manage-id="tracker-k"] .wg-row__meta').textContent).toBe('Count · at most 3 cups a day');
        $('#today-tracker-manage [data-action="close"]').click();

        root.querySelector('[data-action="tracker-new"]').click();
        editor().querySelector('[data-template="No alcohol"]').click();
        expect(editor().querySelector('[data-seg="kind"] [data-value="check"]').getAttribute('aria-pressed')).toBe('true');
        expect(editor().querySelector('[data-seg="op"] [data-value="atMost"]').getAttribute('aria-pressed')).toBe('true');
        expect(editor().querySelector('[data-input="value"]').value).toBe('0');
        const hidden = (key) => editor().querySelector(`[data-field="${key}"]`).classList.contains('hidden');
        const rule = () => editor().querySelector('[data-role="tracker-rule"]').textContent;
        expect(hidden('period')).toBe(true);
        expect(hidden('days')).toBe(false);
        expect(editor().querySelector('[data-seg="days"] [data-value="7"]').getAttribute('aria-pressed')).toBe('true');
        expect(rule()).toBe('Hold for 7 days · a slip restarts the count.');

        type('[data-input="value"]', '2');
        expect(hidden('period')).toBe(false);
        expect(hidden('days')).toBe(true);
        expect(rule()).toBe('At most 2 slips a day. Tap the tile when you slip — the day counts against the limit; days at or under it count as met.');
        expect(editor().querySelector('[data-field="value"] .wg-affix__unit').textContent).toBe('slips');
        type('[data-input="value"]', '0');
        type('[data-input="days"]', '30');
        expect(rule()).toBe('Hold for 30 days · a slip restarts the count.');
        expect(editor().querySelector('[data-seg="days"] [data-value="30"]').getAttribute('aria-pressed')).toBe('true');
        type('[data-input="days"]', '0');
        editor().querySelector('[data-action="tracker-save"]').click();
        expect(env.window.apiCall).not.toHaveBeenCalled();
        expect(editor().querySelector('[data-field="days"] .wg-error').textContent).toBe('Enter a whole number of days, 1 or more');
        editor().querySelector('[data-seg="days"] [data-value="7"]').click();
        editor().querySelector('[data-action="tracker-save"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers', 'POST', {
            name: 'No alcohol', emoji: 'glass-off', kind: 'check', unit: null, step: 1,
            target: { op: 'atMost', value: 0, period: 'day', days: 7 }, reminder: null,
        }));
        await vi.waitFor(() => expect(cached('tracker-x')).toBeTruthy());
        await vi.waitFor(() => expect(tile('tracker-x').querySelector('.wg-trk__val').textContent).toBe('1/ 7 days clean'));
        expect(tile('tracker-x').querySelector('.wg-trk__week')).toBeNull();
        expect(toasts).toHaveLength(0);
    });

    // med-yd2u: a streak tile — N / days over a bar; a slip zeroes it, undo
    // restores it; reached → done state with Extend / Archive.
    const STREAK = {
        id: 'tracker-q', name: 'No alcohol', emoji: 'glass-off', kind: 'check', unit: null, step: 1,
        target: { op: 'atMost', value: 0, period: 'day', days: 7 },
        progress: { total: 0, target: 0, met: true, cleanDays: 4, bestDays: 4, goal: { days: 7, achieved: false } },
        todayLogs: [],
    };
    const REACHED = { ...STREAK, progress: { ...STREAK.progress, cleanDays: 9, bestDays: 9, goal: { days: 7, achieved: true } } };
    const fillOf = (id) => tile(id).querySelector('.wg-meter__fill').style.getPropertyValue('--p');

    it('streak tile: N / 7 days clean with a bar; a slip reads Slipped today · 0 / 7 and zeroes it; undo restores it', async () => {
        setup([STREAK]);
        const q = () => tile('tracker-q');
        expect(q().querySelector('.wg-trk__val').textContent).toBe('4/ 7 days clean');
        expect(fillOf('tracker-q')).toBe('57.1%');
        expect(q().querySelector('[data-action="tracker-extend"]')).toBeNull();
        expect(q().querySelector('[data-action="tracker-tap"]').getAttribute('aria-label')).toBe('No alcohol, 4 of 7 days clean. Tap if you slip');

        const logId = 'trackerlog:tracker-q:2026-04-20';
        env.window.apiCall = vi.fn(async (url, method) => ({ id: logId, trackerId: 'tracker-q', date: '2026-04-20', done: method === 'POST' }));
        q().querySelector('[data-action="tracker-tap"]').click();
        await vi.waitFor(() => expect(toasts).toHaveLength(1));
        expect(q().querySelector('.wg-trk__val').textContent).toBe('Slipped today · 0 / 7');
        expect(fillOf('tracker-q')).toBe('0.0%');

        toasts[0].opts.action.onClick();
        await vi.waitFor(() => expect(cached('tracker-q').todayLogs).toEqual([]));
        expect(q().querySelector('.wg-trk__val').textContent).toBe('4/ 7 days clean');
        expect(fillOf('tracker-q')).toBe('57.1%');
    });

    it('streak reached: done state with Extend / Archive; Extend to 14 carries days and puts the bar back in progress', async () => {
        setup([REACHED]);
        const q = () => tile('tracker-q');
        expect(q().querySelector('.wg-trk__val').textContent).toBe('7 days — goal reached');
        expect(q().classList.contains('wg-trk--met')).toBe(true);
        expect(fillOf('tracker-q')).toBe('100%');

        let put = null;
        env.window.apiCall = vi.fn(async (url, method, body) => {
            if (method === 'PUT') { put = body; return { ...REACHED, ...body }; }
            return new Promise(() => {}); // the settle refetch stays pending: the optimistic row shows
        });
        q().querySelector('[data-action="tracker-extend"]').click();
        expect(editor().classList.contains('hidden')).toBe(false);
        expect(env.window.document.activeElement).toBe(editor().querySelector('[data-input="days"]'));
        expect(editor().querySelector('[data-input="days"]').value).toBe('7');
        type('[data-input="days"]', '14');
        editor().querySelector('[data-action="tracker-save"]').click();
        await vi.waitFor(() => expect(put).not.toBeNull());
        expect(put.target).toEqual({ op: 'atMost', value: 0, period: 'day', days: 14 });
        await vi.waitFor(() => expect(q().querySelector('.wg-trk__val').textContent).toBe('9/ 14 days clean'));
        expect(fillOf('tracker-q')).toBe('64.3%');
        expect(q().querySelector('[data-action="tracker-extend"]')).toBeNull();
    });

    it('streak reached: a name-only edit keeps days; Archive confirms in-page, then the tracker leaves Today', async () => {
        setup([REACHED]);
        env.window.apiCall = vi.fn(async (url, method, body) => (method === 'GET' ? new Promise(() => {}) : { ...REACHED, ...body }));
        tile('tracker-q').querySelector('[data-action="tracker-more"]').click();
        $('#today-tracker-sheet [data-action="tracker-edit"]').click();
        type('[data-input="name"]', 'Dry month');
        editor().querySelector('[data-action="tracker-save"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-q', 'PUT', expect.objectContaining({
            name: 'Dry month', target: { op: 'atMost', value: 0, period: 'day', days: 7 },
        })));

        env.window.safeConfirm = vi.fn(async () => true);
        await vi.waitFor(() => expect(tile('tracker-q').querySelector('.wg-trk__name').textContent).toBe('Dry month'));
        tile('tracker-q').querySelector('[data-action="tracker-goal-archive"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-q', 'DELETE', null, { deleting: true }));
        expect(env.window.safeConfirm.mock.calls[0][2]).toMatchObject({ title: 'Archive Dry month?', confirmLabel: 'Archive' });
        await vi.waitFor(() => expect(tile('tracker-q')).toBeNull());
    });

    it('legacy max-0 limit without days: the editor shows an empty, optional days field and Save keeps its period', async () => {
        setup([NO_NIGHT]);
        env.window.apiCall = vi.fn(async (url, method, body) => (method === 'GET' ? new Promise(() => {}) : { ...NO_NIGHT, ...body }));
        tile('tracker-n').querySelector('[data-action="tracker-more"]').click();
        $('#today-tracker-sheet [data-action="tracker-edit"]').click();
        expect(editor().querySelector('[data-input="days"]').value).toBe('');
        expect(editor().querySelector('[data-field="days"]').classList.contains('hidden')).toBe(false);
        editor().querySelector('[data-action="tracker-save"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-n', 'PUT', expect.objectContaining({
            target: { op: 'atMost', value: 0, period: 'week' },
        })));
    });

    it('a "No …" check saved as a goal gets a one-time hint to make it a Limit', async () => {
        setup([]);
        env.window.apiCall = vi.fn(async (url, method, body) => ({ id: `tracker-${Math.random()}`, ...body, createdAt: at(14, 0) }));
        const create = (name) => {
            root.querySelector('[data-action="tracker-new"]').click();
            editor().querySelector('[data-action="tracker-custom"]').click();
            type('[data-input="name"]', name);
            editor().querySelector('[data-seg="kind"] [data-value="check"]').click();
            type('[data-input="value"]', '1');
            editor().querySelector('[data-action="tracker-save"]').click();
        };
        create('Reading');
        expect(toasts).toHaveLength(0);
        create('No night eating');
        expect(toasts).toHaveLength(1);
        expect(toasts[0].message).toContain('Limit · at most');
        create('No sugar');
        expect(toasts).toHaveLength(1);
    });

    it('edit from the log sheet: kind is fixed, Save PUTs and commits the fresh list', async () => {
        setup([WATER]);
        const fresh = [{ ...WATER, target: { ...WATER.target, value: 6 }, progress: { total: 5, target: 6, met: false } }];
        env.window.apiCall = vi.fn(async (url, method) => (method === 'GET' ? fresh : { ...WATER, target: fresh[0].target }));
        tile('tracker-w').querySelector('[data-action="tracker-more"]').click();
        $('#today-tracker-sheet [data-action="tracker-edit"]').click();
        expect($('#today-tracker-sheet').classList.contains('hidden')).toBe(true);
        expect(editor().dataset.step).toBe('form');
        expect(editor().querySelector('.wg-eyebrow').textContent).toBe('Edit tracker');
        expect([...editor().querySelectorAll('[data-seg="kind"] button')].every((b) => b.disabled)).toBe(true);
        type('[data-input="value"]', '6');
        editor().querySelector('[data-action="tracker-save"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-w', 'PUT', {
            name: 'Water', emoji: 'drop', unit: 'glass', step: 1,
            target: { op: 'atLeast', value: 6, period: 'day' }, reminder: null,
        }));
        await vi.waitFor(() => expect(cached('tracker-w').target.value).toBe(6));
        expect(tile('tracker-w').textContent).toContain('1 to go');
    });

    it('archive from Manage → edit: confirm, then the tracker leaves Today', async () => {
        setup([WATER, COFFEE]);
        env.window.apiCall = vi.fn(async () => true);
        env.window.safeConfirm = vi.fn(async () => true);
        root.querySelector('[data-action="tracker-manage"]').click();
        $('#today-tracker-manage [data-manage-id="tracker-k"]').click();
        expect(editor().querySelector('.wg-sheethead__title').textContent).toBe('Coffee');
        expect(editor().textContent).toContain('No reminder for limits');
        editor().querySelector('[data-action="tracker-archive"]').click();
        await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-k', 'DELETE', null, { deleting: true }));
        expect(env.window.safeConfirm.mock.calls[0][2]).toMatchObject({ title: 'Archive Coffee?', confirmLabel: 'Archive' });
        await vi.waitFor(() => expect(cached('tracker-k')).toBeUndefined());
        expect(tile('tracker-k')).toBeNull();
        expect(editor().classList.contains('hidden')).toBe(true);
    });

    it('history page: current period, 30 day bars against the goal, habit strength', async () => {
        setup([WATER]);
        const rows = Array.from({ length: 30 }, (_, i) => ({
            date: new Date(Date.UTC(2026, 2, 22 + i)).toISOString().slice(0, 10),
            total: i === 29 ? 5 : (i % 2 === 0 ? 8 : 3),
        }));
        env.window.apiCall = vi.fn(async (url) => (url.startsWith('/api/trackers/tracker-w/history')
            ? rows
            : { strengths: [{ key: 'tracker:tracker-w', label: 'Water', value: 0.64 }] }));
        tile('tracker-w').querySelector('[data-action="tracker-more"]').click();
        $('#today-tracker-sheet [data-action="tracker-history"]').click();
        const page = () => $('[data-tracker-history="tracker-w"]');
        expect(page()).not.toBeNull();
        expect(page().textContent).toContain('3 to go');
        expect(page().textContent).toContain('Goal · at least 8 glasses a day');
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/trackers/tracker-w/history?days=30', 'GET');
        await vi.waitFor(() => expect(page().querySelectorAll('.wg-trkhist__bar')).toHaveLength(30));
        expect(page().querySelectorAll('.wg-trkhist__bar--met')).toHaveLength(15);
        expect(page().querySelectorAll('.wg-trkhist__bar')[29].classList.contains('wg-trkhist__bar--today')).toBe(true);
        expect(page().querySelector('.wg-trkhist__goal').textContent).toBe('8');
        const strength = page().querySelector('[data-section="tracker-strength"]');
        expect(strength.querySelector('.wg-stat__value').textContent).toBe('64%');
        expect(strength.textContent).toContain('Steady');
        expect(strength.textContent).toContain('Met 15 of the last 29 days.');
    });
});

// med-6xb9: after a skipped onboarding, Today is where the free AI trial
// stays discoverable. Settings owns the question and the opt-in
// (settings.integrations / cloud.local-mode suites); Today renders the card.
describe('AI trial card', () => {
    let env;
    let si;
    const card = () => env.document.querySelector('[data-section="ai-trial"]');
    const shown = () => !!card() && !card().classList.contains('hidden');
    const flush = () => new Promise((r) => setTimeout(r, 0));

    function setup(offer, state = baseState()) {
        env = loadRenderEnv();
        si = { trialOffer: vi.fn(async () => offer), startTrial: vi.fn(async () => true) };
        env.window.SettingsIntegrations = si;
        const root = env.document.getElementById('today-content');
        env.paint = () => env.render(state, root, { now: NOW });
        env.paint();
    }
    afterEach(() => { if (env) env.cleanup(); env = null; });

    it('shows once a trial is on offer, and not when it is not', async () => {
        setup(true);
        expect(shown()).toBe(false); // hidden until the answer lands
        await flush();
        expect(shown()).toBe(true);
        expect(card().textContent).toContain('Try AI for free');
        // Kit A1: the shared WGOfferCard (Settings renders the same builder),
        // Try it raised not sun, and placed after Next up, before the vitals.
        expect(card().matches('.wg-card.wg-card--accent[data-offer-card]')).toBe(true);
        expect(card().querySelector('.wg-meta').textContent).toBe('Food logging · no API key');
        expect(card().querySelector('[data-action="ai-trial-start"]').classList.contains('wg-btn--primary')).toBe(false);
        const sections = [...env.document.querySelectorAll('#today-content > [data-section]')].map((n) => n.getAttribute('data-section'));
        const at = sections.indexOf('ai-trial');
        if (sections.includes('next-up')) expect(at).toBeGreaterThan(sections.indexOf('next-up'));
        expect(at).toBeLessThan(sections.indexOf('vitals'));
        env.paint();
        expect(shown()).toBe(true); // a re-render keeps it without a flash
        env.cleanup();

        setup(false);
        await flush();
        expect(shown()).toBe(false);
    });

    it('Not now retires it for good on this device', async () => {
        setup(true);
        await flush();
        card().querySelector('[data-action="offer-dismiss"]').click();
        expect(card()).toBeNull();
        expect(env.window.localStorage.getItem('wg.today.aiTrialDismissed')).toBe('1');
        env.paint();
        await flush();
        expect(card()).toBeNull();
        expect(si.trialOffer).toHaveBeenCalledTimes(1);
    });

    it('Try it starts the trial through Settings and the card goes once it is on', async () => {
        setup(true);
        await flush();
        card().querySelector('[data-action="ai-trial-start"]').click();
        await flush();
        expect(si.startTrial).toHaveBeenCalledTimes(1);
        expect(card()).toBeNull();
    });

    it('stays when the opt-in is declined', async () => {
        setup(true);
        await flush();
        si.startTrial.mockResolvedValue(false);
        card().querySelector('[data-action="ai-trial-start"]').click();
        await flush();
        expect(shown()).toBe(true);
    });

    it('no card with Food turned off', async () => {
        setup(true, { ...baseState(), caloriesToday: { value: null, deeplink: 'food', status: 'disabled' } });
        await flush();
        expect(card()).toBeNull();
        expect(si.trialOffer).not.toHaveBeenCalled();
    });
});

// bd med-ta2n.4 — W4 "Keep your week safe": local mode's card + sheet. The
// clock rules live behind GET /api/protection/status (cloud.local-mode suite
// drives them with a fake clock over the real store); Today renders its answer.
describe('DL17 "your records are back" note', () => {
    let env;
    const note = () => env.document.querySelector('[data-section="records-back"]');
    const shown = () => !!note() && !note().classList.contains('hidden');
    const paint = () => env.render(baseState(), env.document.getElementById('today-content'), { now: NOW });
    const flush = () => new Promise((r) => setTimeout(r, 0));
    async function setup(answer, { local = true } = {}) {
        env = loadRenderEnv();
        if (local) env.document.documentElement.classList.add('wg-local-vault');
        env.window.MedTrackerCloudReady = Promise.resolve();
        env.window.CloudVault = { recordsBack: vi.fn(async () => answer), closeRecordsBack: vi.fn(async () => {}) };
        paint();
        expect(shown()).toBe(false);
        await flush();
    }
    afterEach(() => { if (env) env.cleanup(); env = null; });

    it.each([
        [{ partial: false, changed: false }, 'Your records are back. Check your last entry, it may be missing.'],
        [{ partial: true, changed: false }, 'Some of your records are back. Entries can be missing or old. Check your medicines, doses and stock.'],
        [{ partial: false, changed: true }, 'Your records are back. Check your last entry, it may be missing. If you changed a setting or plan just now, change it again.'],
        [{ partial: true, changed: true }, 'Some of your records are back. Entries can be missing or old. Check your medicines, doses and stock. If you changed a setting or plan just now, change it again.'],
        [{ partial: false, behind: true, changed: false }, 'Your records are back, but some may be missing or old. Check your medicines, doses and stock.'],
        [{ partial: false, behind: true, changed: true }, 'Your records are back, but some may be missing or old. Check your medicines, doses and stock. If you changed a setting or plan just now, change it again.'],
        [{ partial: true, behind: true, changed: false }, 'Some of your records are back. Entries can be missing or old. Check your medicines, doses and stock.'],
    ])('%o: right above Next up, over re-renders, until it is closed', async (answer, text) => {
        await setup(answer);
        expect(shown()).toBe(true);
        expect(note().textContent).toBe(text);
        expect(note().getAttribute('role')).toBe('status');
        expect(note().nextElementSibling.getAttribute('data-section')).toBe('next-up');
        paint();
        expect(shown()).toBe(true); // at once, no second read
        expect(note().textContent).toBe(text);
        expect(env.window.CloudVault.closeRecordsBack).not.toHaveBeenCalled();
        note().querySelector('[aria-label="Close"]').click();
        expect(shown()).toBe(false);
        expect(env.window.CloudVault.closeRecordsBack).toHaveBeenCalledTimes(1);
        paint();
        await flush();
        expect(shown()).toBe(false);
        expect(env.window.CloudVault.recordsBack).toHaveBeenCalledTimes(1);
    });

    it('no rebuild: no note; with an account it is not even asked', async () => {
        await setup(null);
        expect(shown()).toBe(false);
        env.cleanup();
        await setup({ partial: false, changed: false }, { local: false });
        expect(note()).toBeNull();
        expect(env.window.CloudVault.recordsBack).not.toHaveBeenCalled();
    });
});

describe('W4 protect-your-data card', () => {
    let env;
    let api;
    let status;
    const card = () => env.document.querySelector('[data-section="protect"]');
    const shown = () => !!card() && !card().classList.contains('hidden');
    const sheet = () => env.document.getElementById('today-protect-sheet');
    const sheetOpen = () => !!sheet() && !sheet().classList.contains('hidden');
    const act = (root, name) => root.querySelector(`[data-action="${name}"]`);
    const flush = () => new Promise((r) => setTimeout(r, 0));

    function setup({ local = true, nudge = true, records = 43, invite = null, canRequest = null } = {}) {
        env = loadRenderEnv();
        if (local) env.document.documentElement.classList.add('wg-local-vault');
        status = { records, firstRunAt: 1, lastBackupAt: null, dismissedCount: 0, lastDismissedAt: null, synced: false, nudge };
        api = vi.fn(async (endpoint) => (endpoint === '/api/protection/status' ? status : { success: true }));
        env.window.apiCall = api;
        env.window.LocalNotifications = { copy: { device: 'phone' } };
        env.window.switchTab = vi.fn();
        env.window.SettingsView = { openSettingsPage: vi.fn() };
        env.window.SettingsImportExport = { openExport: vi.fn() };
        env.window.InviteSheet = { pending: vi.fn(async () => invite), offer: vi.fn() };
        if (canRequest !== null) {
            env.window.InviteSheet.canRequest = vi.fn(async () => canRequest);
            env.window.InviteSheet.request = vi.fn();
        }
        const root = env.document.getElementById('today-content');
        env.paint = () => env.render(baseState(), root, { now: NOW });
        env.paint();
    }
    afterEach(() => { if (env) env.cleanup(); env = null; });

    it('shows below Next up, above the tiles, with the live record count; a re-render does not flash', async () => {
        setup();
        expect(shown()).toBe(false); // hidden until the answer lands
        await flush();
        expect(shown()).toBe(true);
        expect(card().querySelector('.wg-card__title').textContent).toBe('Keep your week safe');
        expect(card().querySelector('.wg-meta').textContent).toBe('43 records · only on this phone');
        // Raised, not sun: Take keeps the sun. Tokens only: kit classes, no style.
        expect(act(card(), 'protect-open').classList.contains('wg-btn--primary')).toBe(false);
        expect(card().querySelector('[style]')).toBeNull();
        const sections = [...env.document.querySelectorAll('#today-content > [data-section]')].map((n) => n.getAttribute('data-section'));
        if (sections.includes('next-up')) expect(sections.indexOf('protect')).toBeGreaterThan(sections.indexOf('next-up'));
        expect(sections.indexOf('protect')).toBeLessThan(sections.indexOf('vitals'));
        status = { ...status, records: 44 };
        env.paint();
        expect(shown()).toBe(true);
        await flush();
        expect(card().querySelector('.wg-meta').textContent).toBe('44 records · only on this phone');
    });

    it('no card when the status says no nudge', async () => {
        setup({ nudge: false });
        await flush();
        expect(shown()).toBe(false);
    });

    it('never renders in cloud mode, and asks nothing', async () => {
        setup({ local: false });
        await flush();
        expect(card()).toBeNull();
        expect(api).not.toHaveBeenCalledWith('/api/protection/status');
    });

    it('× hides it and records the dismissal', async () => {
        setup();
        await flush();
        act(card(), 'protect-dismiss').click();
        expect(shown()).toBe(false);
        await flush();
        expect(api).toHaveBeenCalledWith('/api/protection/dismiss', 'POST');
        env.paint(); // a re-render keeps it gone
        expect(shown()).toBe(false);
    });

    it('a failed dismiss brings the card back', async () => {
        setup();
        await flush();
        api.mockImplementation(async (endpoint) => (endpoint === '/api/protection/status' ? status : null));
        act(card(), 'protect-dismiss').click();
        expect(shown()).toBe(false);
        await flush();
        await flush();
        expect(shown()).toBe(true);
    });

    it('through the real DataStore: × commits nudge:false to the cache; a failed × rolls it back', async () => {
        allowConsoleNoise();
        env = loadDataStoreEnv({});
        const w = env.window;
        for (const f of [EMPTY_STATE_JS, WG_ICONS_JS, WG_CHIP_JS, WG_OFFER_CARD_JS, WG_SPARKLINE_JS, TODAY_JS]) {
            w.eval(fs.readFileSync(f, 'utf8'));
        }
        w.document.documentElement.classList.add('wg-local-vault');
        const root = w.document.createElement('div');
        w.document.body.appendChild(root);
        status = { records: 43, firstRunAt: 1, lastBackupAt: null, dismissedCount: 0, lastDismissedAt: null, synced: false, nudge: true };
        let dismissOk = false;
        api = vi.fn(async (endpoint) => (endpoint === '/api/protection/status' ? status : (dismissOk ? { success: true } : null)));
        w.apiCall = api;
        const mine = env;
        const repaint = () => { if (env === mine) w.TodayDashboard.renderToday(baseState(), root, { now: NOW }); };
        w.requestTabRefresh = repaint;
        repaint();
        const protect = () => root.querySelector('[data-section="protect"]');
        const visible = () => !!protect() && !protect().classList.contains('hidden');
        const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };
        await settle();
        expect(visible()).toBe(true);
        expect(env.cacheMap.get('protection_status').nudge).toBe(true);

        // The write fails: the cache returns to nudge:true and so does the card.
        act(protect(), 'protect-dismiss').click();
        expect(visible()).toBe(false);
        await settle();
        expect(env.cacheMap.get('protection_status').nudge).toBe(true);
        expect(visible()).toBe(true);

        // It lands: nudge:false stays in the cache across re-renders.
        dismissOk = true;
        act(protect(), 'protect-dismiss').click();
        status = { ...status, nudge: false, dismissedCount: 1 };
        await settle();
        expect(env.cacheMap.get('protection_status').nudge).toBe(false);
        expect(visible()).toBe(false);
    });

    it('the sheet: backup preselected, the primary follows the choice, Save backup opens the Backup export', async () => {
        setup();
        await flush();
        act(card(), 'protect-open').click();
        expect(sheetOpen()).toBe(true);
        expect(sheet().querySelector('.wg-eyebrow').textContent).toBe('43 records on this phone');
        const choice = (v) => sheet().querySelector(`[data-protect-choice="${v}"]`);
        expect(choice('backup').getAttribute('aria-pressed')).toBe('true');
        expect(choice('sync').getAttribute('aria-pressed')).toBe('false');
        // IM4 (bd med-er5x): the sync choice says what it adds.
        expect(choice('sync').querySelector('.wg-choice__sub').textContent).toBe('An encrypted copy only you can open. Needs an invite.');
        expect(act(sheet(), 'protect-go').textContent).toBe('Save backup');
        choice('sync').click();
        expect(choice('sync').getAttribute('aria-pressed')).toBe('true');
        expect(act(sheet(), 'protect-go').textContent).toBe('Turn on sync');
        choice('backup').click();
        expect(act(sheet(), 'protect-go').textContent).toBe('Save backup');
        act(sheet(), 'protect-go').click();
        expect(sheetOpen()).toBe(false);
        expect(env.window.switchTab).toHaveBeenCalledWith('settings');
        expect(env.window.SettingsView.openSettingsPage).toHaveBeenCalledWith('backup');
        expect(env.window.SettingsImportExport.openExport).toHaveBeenCalledTimes(1);
        expect(api).not.toHaveBeenCalledWith('/api/protection/dismiss', 'POST');
    });

    it('Turn on sync: no invite → the Backup page; an invite waiting → P3 with the kit offer', async () => {
        setup();
        await flush();
        act(card(), 'protect-open').click();
        await flush();
        sheet().querySelector('[data-protect-choice="sync"]').click();
        act(sheet(), 'protect-go').click();
        expect(env.window.SettingsView.openSettingsPage).toHaveBeenCalledWith('backup');
        expect(env.window.SettingsImportExport.openExport).not.toHaveBeenCalled();
        expect(env.window.InviteSheet.offer).not.toHaveBeenCalled();
        env.cleanup();

        const url = 'https://abc.app.example.com/#claim=0a1b2c';
        setup({ invite: url });
        await flush();
        act(card(), 'protect-open').click();
        await flush();
        const sync = sheet().querySelector('[data-protect-choice="sync"]');
        expect(sync.textContent).toContain('An invite is waiting.');
        sync.click();
        act(sheet(), 'protect-go').click();
        expect(env.window.InviteSheet.offer).toHaveBeenCalledWith(url, { kit: true });
        expect(env.window.SettingsView.openSettingsPage).not.toHaveBeenCalled();
    });

    it('Turn on sync, no invite, the shell can POST requests → IM2 · W4: the request sheet led by the copy', async () => {
        setup({ canRequest: true });
        await flush();
        act(card(), 'protect-open').click();
        await flush();
        await flush();
        sheet().querySelector('[data-protect-choice="sync"]').click();
        act(sheet(), 'protect-go').click();
        expect(sheetOpen()).toBe(false);
        expect(env.window.InviteSheet.request).toHaveBeenCalledWith({ lead: 'copy', eyebrow: '43 records on this phone' });
        expect(env.window.SettingsView.openSettingsPage).not.toHaveBeenCalled();
        expect(env.window.InviteSheet.offer).not.toHaveBeenCalled();
    });

    it('Later is the ×: closes the sheet, retires the card, records the dismissal', async () => {
        setup();
        await flush();
        act(card(), 'protect-open').click();
        expect(sheet().querySelector('.wg-sheet__body .wg-hint').textContent).toBe("Pick Later and we'll remind you again in 2 weeks.");
        act(sheet(), 'protect-later').click();
        expect(sheetOpen()).toBe(false);
        expect(shown()).toBe(false);
        await flush();
        expect(api).toHaveBeenCalledWith('/api/protection/dismiss', 'POST');
        env.cleanup();

        // Second showing: Later is the last time.
        setup();
        status.dismissedCount = 1;
        env.paint();
        await flush();
        act(card(), 'protect-open').click();
        expect(sheet().querySelector('.wg-sheet__body .wg-hint').textContent).toBe("Pick Later and we won't ask again.");
    });
});

// bd med-ta2n.15 — the Emergency Kit nudge: an account's card in W4's slot.
// The clock rules live behind GET /api/protection/kit-nudge (cloud.local-mode
// suite, real store, fake clock); Today renders its answer.
describe('Emergency Kit nudge card', () => {
    let env;
    let api;
    let status;
    const card = () => env.document.querySelector('[data-section="kit-nudge"]');
    const shown = () => !!card() && !card().classList.contains('hidden');
    const act = (root, name) => root.querySelector(`[data-action="${name}"]`);
    const flush = () => new Promise((r) => setTimeout(r, 0));

    function setup({ cloud = true, local = false, nudge = true, writeOk = true } = {}) {
        env = loadRenderEnv();
        if (cloud) env.window.__MEDTRACKER_CLOUD__ = true;
        if (local) env.document.documentElement.classList.add('wg-local-vault');
        status = { records: 64, kitSaved: false, lastShownAt: null, lastShownRecordCount: 0, optedOut: false, nudge };
        api = vi.fn(async (endpoint, method) => {
            if (endpoint === '/api/protection/kit-nudge' && method === undefined) return status;
            if (endpoint === '/api/protection/status') return { records: 64, nudge: true };
            return writeOk ? { success: true } : null;
        });
        env.window.apiCall = api;
        env.window.LocalNotifications = { copy: { device: 'phone' } };
        env.window.switchTab = vi.fn();
        env.window.SettingsView = { openSettingsPage: vi.fn() };
        const root = env.document.getElementById('today-content');
        env.paint = () => env.render(baseState(), root, { now: NOW });
        env.paint();
    }
    afterEach(() => { if (env) env.cleanup(); env = null; });

    it('cloud: below Next up, above the tiles, raised not sun, tokens only; a re-render does not flash', async () => {
        setup();
        expect(shown()).toBe(false);
        await flush();
        expect(shown()).toBe(true);
        expect(card().querySelector('.wg-card__title').textContent).toBe('Save your Emergency Kit');
        expect(card().querySelector('.wg-meta').textContent).toBe('64 records synced · no kit saved');
        expect(act(card(), 'kit-save').textContent).toBe('Save kit');
        expect(act(card(), 'kit-save').classList.contains('wg-btn--primary')).toBe(false);
        expect(act(card(), 'kit-never').textContent).toBe("Don't remind me again");
        expect(card().querySelector('[style]')).toBeNull();
        const sections = [...env.document.querySelectorAll('#today-content > [data-section]')].map((n) => n.getAttribute('data-section'));
        if (sections.includes('next-up')) expect(sections.indexOf('kit-nudge')).toBeGreaterThan(sections.indexOf('next-up'));
        expect(sections.indexOf('kit-nudge')).toBeLessThan(sections.indexOf('vitals'));
        expect(sections).not.toContain('protect');
        env.paint();
        expect(shown()).toBe(true);
    });

    it('no card when the status says no nudge (kit saved, opted out, too early)', async () => {
        setup({ nudge: false });
        await flush();
        expect(shown()).toBe(false);
    });

    it('local mode: never — the W4 card holds the slot, and the kit status is never asked', async () => {
        setup({ local: true });
        await flush();
        expect(card()).toBeNull();
        expect(env.document.querySelector('[data-section="protect"]')).not.toBeNull();
        expect(api).not.toHaveBeenCalledWith('/api/protection/kit-nudge');
    });

    it('outside the cloud app: no card, no request', async () => {
        setup({ cloud: false });
        await flush();
        expect(card()).toBeNull();
        expect(api).not.toHaveBeenCalledWith('/api/protection/kit-nudge');
    });

    it('× is later: hides it and records the showing', async () => {
        setup();
        await flush();
        act(card(), 'kit-later').click();
        expect(shown()).toBe(false);
        await flush();
        expect(api).toHaveBeenCalledWith('/api/protection/kit-nudge', 'POST', { action: 'later' });
        env.paint();
        expect(shown()).toBe(false);
    });

    it("Don't remind me again: hides it and opts out", async () => {
        setup();
        await flush();
        act(card(), 'kit-never').click();
        expect(shown()).toBe(false);
        await flush();
        expect(api).toHaveBeenCalledWith('/api/protection/kit-nudge', 'POST', { action: 'never' });
        expect(api).not.toHaveBeenCalledWith('/api/protection/kit-nudge', 'POST', { action: 'later' });
    });

    it('a failed write brings the card back', async () => {
        setup({ writeOk: false });
        await flush();
        act(card(), 'kit-never').click();
        expect(shown()).toBe(false);
        await flush();
        await flush();
        expect(shown()).toBe(true);
    });

    it('Save kit opens the Devices page, where the Kit row starts the kit; it writes nothing', async () => {
        setup();
        await flush();
        act(card(), 'kit-save').click();
        expect(env.window.switchTab).toHaveBeenCalledWith('settings');
        expect(env.window.SettingsView.openSettingsPage).toHaveBeenCalledWith('devices');
        expect(api).not.toHaveBeenCalledWith('/api/protection/kit-nudge', 'POST', expect.anything());
    });
});

// bd med-ta2n.3 — W3 "Start here": one hint per picked module with no record
// yet. Which ones comes from GET /api/today/start-here (today-loader.js puts
// it on state; the domain rules run in cloud.shim-contract.settings).
describe('W3 Start here', () => {
    let env;
    let root;
    const block = () => root.querySelector('[data-section="start-here"]');
    const rows = () => [...root.querySelectorAll('[data-section="start-here"] [data-start]')].map((n) => n.getAttribute('data-start'));
    const sections = () => [...root.querySelectorAll('#today-content > [data-section]')].map((n) => n.getAttribute('data-section'));
    const FOUR = ['medication', 'bp', 'weight', 'food'];
    function paint(missing, s = baseState(), handlers = {}) {
        s.startHere = { picked: FOUR, missing };
        env.render(s, root, { now: NOW, ...handlers });
    }
    beforeEach(() => { env = loadRenderEnv(); root = env.document.getElementById('today-content'); });
    afterEach(() => { env.cleanup(); });

    it('4 picked, 0 records: 4 rows in W1 order, the first one the only sun, no empty Next up', () => {
        const s = baseState();
        s.goalLine = env.aggregate({ features: { gamification: true } }, { gamification_goal_line: goalLinePayload({ status: 'no_goal' }) }, NOW).goalLine;
        paint(['food', 'weight', 'bp', 'medication'], s);
        expect(rows()).toEqual(FOUR);
        expect(block().querySelector('.wg-eyebrow').textContent).toBe('Start here');
        expect(block().querySelector('.wg-section__head .wg-meta').textContent).toBe('4 picked');
        expect(block().querySelector('[data-start="medication"] .wg-row__title').textContent).toBe('Your medications');
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['start-here-medication']);
        expect(root.querySelector('[data-action="set-goal"]')).toBeNull();
        // W3 has no "Nothing scheduled" card: its actions are rows here.
        expect(sections()).not.toContain('next-up');
        expect(sections().indexOf('start-here')).toBeLessThan(sections().indexOf('vitals'));
        expect(block().querySelector('[style]')).toBeNull();
    });

    it('a module with a record loses its row; the next one takes the sun', () => {
        paint(['bp', 'weight', 'food']);
        expect(rows()).toEqual(['bp', 'weight', 'food']);
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['start-here-bp']);
        paint(['weight', 'food']);
        expect(rows()).toEqual(['weight', 'food']);
    });

    it('every picked module has a record: no block, and the empty Next up keeps its sun', () => {
        paint([]);
        expect(block()).toBeNull();
        expect(sections()).toContain('next-up');
        expect(primaries(root).length).toBe(1);
    });

    it('no answer (no shim route) renders no block', () => {
        env.render(baseState(), root, { now: NOW });
        expect(block()).toBeNull();
    });

    it('sits below a real Next up, which keeps the sun; actions open the existing add flows', () => {
        const onAddBp = vi.fn();
        const onAddMedication = vi.fn();
        paint(['medication', 'bp'], busyState(), { onAddBp, onAddMedication });
        expect(sections().indexOf('start-here')).toBe(sections().indexOf('next-up') + 1);
        expect(primaries(root).map((b) => b.getAttribute('data-action'))).toEqual(['start-workout']);
        root.querySelector('[data-action="start-here-bp"]').click();
        root.querySelector('[data-action="start-here-medication"]').click();
        expect(onAddBp).toHaveBeenCalledTimes(1);
        expect(onAddMedication).toHaveBeenCalledTimes(1);
    });
});

// Kit SP1 (bd med-ggsf). CloudVault.syncStopped: null, 'full' or 'refused'.
describe('"Sync has stopped"', () => {
    const NOW = new Date('2026-07-02T08:00:00');
    let env;
    let cause;
    const note = () => env.document.querySelector('[data-section="sync-stopped"]');
    const shown = () => !!note() && !note().classList.contains('hidden');
    const paint = () => env.render(baseState(), env.document.getElementById('today-content'), { now: NOW });
    const flush = () => new Promise((r) => setTimeout(r, 0));
    async function setup(first, { local = false } = {}) {
        env = loadRenderEnv();
        cause = first;
        if (local) env.document.documentElement.classList.add('wg-local-vault');
        env.window.MedTrackerCloudReady = Promise.resolve();
        env.window.CloudVault = { syncStopped: vi.fn(async () => cause) };
        paint();
        expect(shown()).toBe(false);
        await flush();
    }
    const moveTo = async (next) => {
        cause = next;
        env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
        await flush();
    };
    afterEach(() => { if (env) env.cleanup(); env = null; });

    it('the same words for every cause, above Next up, no close button; it comes and goes with the stop', async () => {
        await setup(null);
        expect(shown()).toBe(false);
        for (const why of ['full', 'refused']) {
            await moveTo(why);
            expect(shown()).toBe(true);
            expect(note().querySelector('.wg-note__body > span').textContent).toBe('Sync has stopped. What you log now is only on this device. Your other devices and Telegram may remind you of doses you’ve already taken here. Doses you confirmed in Telegram may still look due here, so check your chat before you take one.');
        }
        expect(note().getAttribute('role')).toBe('status');
        const nextUp = env.document.querySelector('[data-section="next-up"]');
        expect(note().compareDocumentPosition(nextUp) & env.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect([...note().querySelectorAll('button')].map((b) => b.textContent)).toEqual(['What to do']);
        paint();
        expect(shown()).toBe(true); // at once
        await moveTo(null);
        expect(shown()).toBe(false);
    });

    // bd med-pzc6: CloudVault.restoreRefused(), { paused, … } or null.
    it('a restore the server refused has words of its own, unless entries are refused too', async () => {
        await setup(null);
        const words = () => note().querySelector('.wg-note__body > span').textContent;
        let restore = { paused: false };
        env.window.CloudVault.restoreRefused = async () => restore;
        await moveTo(null);
        expect(shown()).toBe(true);
        expect(words()).toBe('The backup you restored is only on this device. Your other devices don’t have those records.');
        await moveTo('full');
        expect(words()).toMatch(/^Sync has stopped. What you log now is only on this device./);
        restore = { paused: true };
        await moveTo('refused');
        expect(words()).toBe('Sync has stopped. What you log here doesn’t reach your other devices, and what you log there doesn’t show here. Telegram may remind you of doses you’ve already taken here. Doses you confirmed in Telegram, from a notification or on another device may still look due here, so check before you take one.');
        paint();
        expect(words()).toMatch(/what you log there doesn’t show here/); // at once
        // An older read that ends late does not paint over a newer one.
        let late;
        env.window.CloudVault.restoreRefused = () => new Promise((resolve) => { late = resolve; });
        env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
        await vi.waitFor(() => expect(late).toBeTypeOf('function'));
        env.window.CloudVault.restoreRefused = async () => restore;
        await moveTo('refused');
        late(null);
        await moveTo('refused');
        expect(words()).toMatch(/what you log there doesn’t show here/);
        restore = null;
        await moveTo(null);
        expect(shown()).toBe(false);
    });

    it('What to do opens Backup & import', async () => {
        await setup('full');
        env.window.switchTab = vi.fn();
        env.window.SettingsView = { openSettingsPage: vi.fn() };
        note().querySelector('button').click();
        await flush();
        expect(env.window.switchTab).toHaveBeenCalledWith('settings');
        expect(env.window.SettingsView.openSettingsPage).toHaveBeenCalledWith('backup');
    });

    it('without an account it is not even asked', async () => {
        await setup('full', { local: true });
        expect(note()).toBeNull();
        expect(env.window.CloudVault.syncStopped).not.toHaveBeenCalled();
    });
});
