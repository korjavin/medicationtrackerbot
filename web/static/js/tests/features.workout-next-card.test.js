// Focused integration tests for the extracted features/workout/next-card.js
// sub-file. Covers the WorkoutNextCard public-API surface plus the
// shared slot-tag helper consumed by sibling files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv, nestedControls } from './helpers/frontend-harness.js';
import { installApiCache, loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('features/workout/next-card.js — split-file integration', () => {
  let env;
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    env = loadFrontendEnv({ withWorkout: true });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
    env.cleanup();
    env = null;
  });

  it('exposes the WorkoutNextCard public-API namespace', () => {
    const { window } = env;
    expect(window.WorkoutNextCard).toBeTypeOf('object');
    expect(window.WorkoutNextCard.load).toBeTypeOf('function');
    expect(window.WorkoutNextCard.openEdit).toBeTypeOf('function');
    expect(window.WorkoutNextCard.nextVariant).toBeTypeOf('function');
  });

  it('workoutSlotTag reads Off plan for ad-hoc sessions and the plan name otherwise', () => {
    const { window, document } = env;
    const adhoc = window.workoutSlotTag(document, { group_id: -1 }, 'Ad-hoc', 'x');
    expect(adhoc.textContent).toBe('Off plan');
    expect(adhoc.classList.contains('wg-workouts-slot-tag--adhoc')).toBe(true);
    expect(adhoc.classList.contains('x')).toBe(true);
    const plan = window.workoutSlotTag(document, { group_id: 3 }, 'Plan 3 — Daily Split');
    expect(plan.textContent).toBe('Plan 3 — Daily Split');
    expect(plan.classList.contains('wg-workouts-slot-tag--plan')).toBe(true);
  });

  // med-8j5w.2: the active-gym switch on the card.
  const NEXT = {
    session: { id: 42, status: 'notified', scheduled_date: '2026-04-24', scheduled_time: '09:00', is_today: true },
    group_name: 'Morning', variant_name: 'Legs', exercises_count: 2, variant_id: 7, group_id: 3, is_rotating: false,
  };

  async function renderWithGyms(window, gyms, activeId, putResult = { location_id: null }) {
    window.apiCall = vi.fn(async (url, method, body) => {
      if (url === '/api/workout/locations') return gyms;
      if (url === '/api/workout/locations/active' && method === 'PUT') {
        return putResult === null ? null : { ...putResult, location_id: body.location_id };
      }
      if (url === '/api/workout/locations/active') return { location_id: activeId, location: null };
      return null;
    });
    const container = window.document.getElementById('next-workout-card');
    window._renderNextWorkout(container, NEXT);
    await vi.waitFor(() => {
      expect(window.apiCall).toHaveBeenCalledWith('/api/workout/locations', 'GET');
    });
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    return container;
  }

  // med-az97: pre_skipped (an older tab, the MCP preskip op) is an ordinary
  // upcoming card — the gym switch stays.
  it('a pre_skipped session keeps the gym switch', async () => {
    const { window } = env;
    window.apiCall = vi.fn(async (url) => {
      if (url === '/api/workout/locations') return [{ id: 1, name: 'Home' }];
      if (url === '/api/workout/locations/active') return { location_id: 1, location: null };
      return null;
    });
    const container = window.document.getElementById('next-workout-card');
    window._renderNextWorkout(container, { ...NEXT, session: { ...NEXT.session, status: 'pre_skipped' } });
    await vi.waitFor(() => expect(container.querySelector('.wg-workouts-gym-switch')).not.toBeNull());
    expect(container.querySelector('[data-action="undo-skip"]')).toBeNull();
  });

  it('no gyms: the card has no gym switch', async () => {
    const container = await renderWithGyms(env.window, [], null);
    expect(container.querySelector('.wg-workouts-gym-switch')).toBeNull();
    expect(container.querySelector('.wg-wn .wg-card__foot')).not.toBeNull();
  });

  it('with gyms: "At:" switch preselects the active gym and PUTs a switch', async () => {
    const { window } = env;
    const container = await renderWithGyms(window, [{ id: 1, name: 'Home' }, { id: 2, name: 'Gym A' }], 1);
    const control = container.querySelector('.wg-workouts-gym-switch');
    expect(control).not.toBeNull();
    expect(control.tagName).toBe('BUTTON');
    expect(container.querySelector('select')).toBeNull();
    expect(control.textContent).toContain('At:');
    expect(control.querySelector('.wg-workouts-gym-switch__name').textContent).toBe('Home');

    control.click();
    const picker = window.document.querySelector('mt-modal.mt-confirm-modal');
    expect(picker).not.toBeNull();
    expect(picker.querySelector('.mt-confirm-modal__message').textContent).toMatch(/every workout until you change it/);
    const options = Array.from(picker.querySelectorAll('.mt-confirm-modal__choice'));
    expect(options.map((o) => o.textContent)).toEqual(['Home', 'Gym A', 'No gym']);
    expect(options[0].getAttribute('aria-pressed')).toBe('true');

    options[1].click();
    await vi.waitFor(() => {
      expect(window.apiCall).toHaveBeenCalledWith('/api/workout/locations/active', 'PUT', { location_id: 2 }, expect.anything());
    });
    await vi.waitFor(() => expect(control.querySelector('.wg-workouts-gym-switch__name').textContent).toBe('Gym A'));
    expect(window.document.querySelector('mt-modal.mt-confirm-modal')).toBeNull();
  });

  it('a failed switch keeps the chip on the previous gym', async () => {
    const { window } = env;
    window.safeToast = vi.fn();
    const container = await renderWithGyms(window, [{ id: 1, name: 'Home' }, { id: 2, name: 'Gym A' }], 1, null);
    const control = container.querySelector('.wg-workouts-gym-switch');
    control.click();
    window.document.querySelectorAll('.mt-confirm-modal__choice')[1].click();
    await vi.waitFor(() => {
      expect(window.apiCall).toHaveBeenCalledWith('/api/workout/locations/active', 'PUT', { location_id: 2 }, expect.anything());
    });
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    expect(control.querySelector('.wg-workouts-gym-switch__name').textContent).toBe('Home');
  });
});

// med-soo0.2: the Up next card, kit WN1/WN3/WN4/WN5/WN6
// (docs/design/claude-design/ui_kits/app-v2/screens-train-timeline.html).
describe('Up next card (kit WN1-WN6)', () => {
  let env;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    env = loadFrontendEnv({ withWorkout: true });
    env.window.apiCall = vi.fn(async () => null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
    env = null;
  });

  const today = (overrides = {}) => ({
    group_name: 'Bench 100', variant_name: 'Chest & Triceps', exercises_count: 3, variant_id: 7, group_id: 3,
    is_rotating: true, exercise_names: ['Bench press', 'Dips', 'Cable fly'],
    plan: { position: 1, total: 7, next_variant_name: 'Back & Biceps', days: [] },
    ...overrides,
    session: { id: 42, status: 'notified', scheduled_date: '2026-11-04', scheduled_time: '18:00', is_today: true, ...(overrides.session || {}) },
  });
  const render = (data) => {
    const container = env.document.getElementById('next-workout-card');
    env.window._renderNextWorkout(container, data);
    return container;
  };
  const card = (c) => c.querySelector('.wg-wn');
  const footLabels = (c) => Array.from(card(c).querySelectorAll('.wg-card__foot .wg-btn')).map((b) => b.textContent);
  const action = (c, name) => c.querySelector(`[data-action="${name}"]`);
  const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); };

  it('WN1 today: date eyebrow with the sun dot, the day as title, exercise names, plan line, Skip today + Start workout, Start empty workout row', () => {
    const c = render(today());
    const el = card(c);
    expect(el.classList.contains('wg-card--accent')).toBe(true);
    const eyebrow = el.querySelector('.wg-eyebrow');
    expect(eyebrow.textContent).toBe('Today · 18:00');
    expect(eyebrow.classList.contains('wg-eyebrow--dot')).toBe(true);
    expect(el.querySelector('.wg-hstack .wg-meta').textContent).toBe('Bench 100');
    expect(el.querySelector('.wg-card__title').textContent).toBe('Chest & Triceps');
    expect(el.querySelector('.wg-wn__info .wg-meta').textContent).toBe('3 exercises · Bench press, Dips, Cable fly');
    expect(el.querySelector('.wg-wn-day .wg-meta').textContent).toBe('Day 1 of 7 · then Back & Biceps');
    expect(footLabels(c)).toEqual(['Skip today', 'Start workout']);
    expect(nestedControls(c)).toEqual([]); // bd med-su2q
    expect(action(c, 'start').classList.contains('wg-btn--primary')).toBe(true);
    expect(action(c, 'skip').classList.contains('wg-btn--primary')).toBe(false);
    const row = c.querySelector('#workout-start-empty-row');
    expect(row.textContent).toBe('Start empty workout' + 'Add exercises as you go');
    // The row sits under the card, not in it.
    expect(el.contains(row)).toBe(false);
  });

  it('WN3 future day: plain date eyebrow (no dot), +N names, Skip <weekday> + Start now', () => {
    const c = render(today({
      session: { scheduled_date: '2026-11-06', is_today: false },
      group_name: 'Upper/Lower', variant_name: 'Lower A', exercises_count: 5,
      exercise_names: ['Squat', 'Romanian deadlift', 'Leg press'],
      plan: { position: 2, total: 4, next_variant_name: 'Upper B', days: [] },
    }));
    const eyebrow = card(c).querySelector('.wg-eyebrow');
    expect(eyebrow.textContent).toBe('Fri 06.11 · 18:00');
    expect(eyebrow.classList.contains('wg-eyebrow--dot')).toBe(false);
    expect(card(c).querySelector('.wg-wn__info .wg-meta').textContent).toBe('5 exercises · Squat, Romanian deadlift +3');
    expect(card(c).querySelector('.wg-wn-day .wg-meta').textContent).toBe('Day 2 of 4 · then Upper B');
    expect(footLabels(c)).toEqual(['Skip Fri', 'Start now']);
  });

  it('flat plan: no plan line', () => {
    const c = render(today({ is_rotating: false, plan: null }));
    expect(card(c).querySelector('.wg-wn-day')).toBeNull();
  });

  // WN7 "Other plan day" sheet (med-soo0.3).
  const DAYS = [
    { id: 7, name: 'Chest & Triceps', exercises_count: 3, last_completed_date: '2026-10-26', is_current: true },
    { id: 8, name: 'Back & Biceps', exercises_count: 1, last_completed_date: '2026-10-27', is_current: false },
    { id: 9, name: 'Glutes, Hamstrings & Core', exercises_count: 4, last_completed_date: null, is_current: false },
  ];
  const rotating = (overrides = {}) => today({ plan: { position: 1, total: 3, next_variant_name: 'Back & Biceps', days: DAYS }, ...overrides });
  const sheet = () => env.document.getElementById('workout-plan-day-sheet');
  const sheetOpen = () => !!sheet() && !sheet().classList.contains('hidden');
  const sheetRows = () => Array.from(sheet().querySelectorAll('.wg-list > .wg-row'));

  it('WN7: the sheet lists every plan day in order, marks the current one Today, and shows count + last date', () => {
    action(render(rotating()), 'other-plan-day').click();
    expect(sheetOpen()).toBe(true);
    expect(sheet().querySelector('.wg-sheethead .wg-eyebrow').textContent).toBe('Bench 100 · 3 days');
    expect(sheet().querySelector('.wg-sheethead__title').textContent).toBe('Which day today?');
    const rows = sheetRows();
    expect(rows.map((r) => r.querySelector('.wg-row__title').textContent)).toEqual(['Chest & Triceps', 'Back & Biceps', 'Glutes, Hamstrings & Core']);
    expect(rows.map((r) => r.querySelector('.wg-row__meta').textContent)).toEqual([
      '3 exercises · last Mon 26.10', '1 exercise · last Tue 27.10', '4 exercises · not done yet',
    ]);
    expect(rows.map((r) => (r.querySelector('.wg-tag') || {}).textContent || null)).toEqual(['Today', null, null]);
    // Names wrap in full: the sheet's title modifier lifts the row's two-line clamp.
    expect(rows.every((r) => r.querySelector('.wg-row__title').classList.contains('wg-plan-day__title'))).toBe(true);
    expect(sheet().querySelector('.wg-sheet__body .wg-hint').textContent).toBe('The plan continues from the day you pick.');
    sheet().querySelector('.wg-sheethead [aria-label="Close"]').click();
    expect(sheetOpen()).toBe(false);
  });

  it('WN7: a future slot tags its day Next and asks "Which day next?"', () => {
    action(render(rotating({ session: { scheduled_date: '2026-11-06', is_today: false } })), 'other-plan-day').click();
    expect(sheet().querySelector('.wg-sheethead__title').textContent).toBe('Which day next?');
    expect(sheetRows().map((r) => (r.querySelector('.wg-tag') || {}).textContent || null)).toEqual(['Next', null, null]);
    sheet().querySelector('.wg-sheethead [aria-label="Close"]').click();
    action(render(rotating()), 'other-plan-day').click();
    expect(sheet().querySelector('.wg-sheethead__title').textContent).toBe('Which day today?');
    expect(sheetRows()[0].querySelector('.wg-tag').textContent).toBe('Today');
  });

  it('WN7: a tap posts set-variant once, closes the sheet, and the card shows the picked day', async () => {
    const { window } = env;
    let release;
    window.apiCall = vi.fn((url) => (url.includes('set-variant') ? new Promise((r) => { release = r; }) : Promise.resolve(null)));
    const c = render(rotating());
    action(c, 'other-plan-day').click();
    sheetRows()[2].click();
    expect(sheetOpen()).toBe(false);
    await vi.waitFor(() => expect(card(c).querySelector('.wg-card__title').textContent).toBe('Glutes, Hamstrings & Core'));
    expect(card(c).querySelector('.wg-wn-day .wg-meta').textContent).toBe('Day 3 of 3 · then Chest & Triceps');
    expect(card(c).querySelector('.wg-wn__info .wg-meta').textContent).toBe('4 exercises');
    const posts = window.apiCall.mock.calls.filter(([u]) => u.includes('set-variant'));
    expect(posts).toEqual([['/api/workout/sessions/42/set-variant', 'POST', { variant_id: 9 }, { suppressWriteAlert: true }]]);
    release(true);
    await flush();
  });

  it('WN7: tapping the current day closes without a write', async () => {
    const c = render(rotating());
    action(c, 'other-plan-day').click();
    sheetRows()[0].click();
    await flush();
    expect(sheetOpen()).toBe(false);
    expect(env.window.apiCall.mock.calls.some(([u]) => u.includes('set-variant'))).toBe(false);
  });

  it('WN7: a failed write rolls the card back to the previous day', async () => {
    const { window } = env;
    window.safeToast = vi.fn();
    window.apiCall = vi.fn(async (url) => { if (url.includes('set-variant')) throw new Error('boom'); return null; });
    const c = render(rotating());
    action(c, 'other-plan-day').click();
    sheetRows()[1].click();
    await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalled());
    await flush();
    expect(card(c).querySelector('.wg-card__title').textContent).toBe('Chest & Triceps');
    expect(card(c).querySelector('.wg-wn-day .wg-meta').textContent).toBe('Day 1 of 3 · then Back & Biceps');
  });

  // Argus: pick B, then C, C succeeds, B fails would roll back over C. One
  // pick runs at a time, so C cannot start until B settles.
  it('WN7: a second pick waits for the first; a failed first pick then a successful second ends on the second', async () => {
    const { window } = env;
    window.safeToast = vi.fn();
    let failB;
    window.apiCall = vi.fn((url, _m, body) => {
      if (!url.includes('set-variant')) return Promise.resolve(null);
      if (body.variant_id === 8) return new Promise((_r, reject) => { failB = () => reject(new Error('boom')); });
      return Promise.resolve(true);
    });
    // The commit's reload reads the server's view: C saved.
    window.apiCallDirect = vi.fn(async () => rotating({ variant_id: 9, variant_name: 'Glutes, Hamstrings & Core' }));
    const data = rotating();
    const c = render(data);
    action(c, 'other-plan-day').click();
    sheetRows()[1].click(); // B, in flight
    await vi.waitFor(() => expect(failB).toBeTypeOf('function'));
    expect(action(c, 'other-plan-day').disabled).toBe(true);
    window.WorkoutNextCard.otherPlanDay(data); // C attempt while B is pending
    expect(sheetOpen()).toBe(false);
    failB();
    await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalled());
    expect(card(c).querySelector('.wg-card__title').textContent).toBe('Chest & Triceps');
    action(c, 'other-plan-day').click();
    sheetRows()[2].click(); // C
    await vi.waitFor(() => expect(card(c).querySelector('.wg-card__title').textContent).toBe('Glutes, Hamstrings & Core'));
    await flush();
    expect(window.apiCall.mock.calls.filter(([u]) => u.includes('set-variant')).map(([, , b]) => b.variant_id)).toEqual([8, 9]);
    expect(card(c).querySelector('.wg-card__title').textContent).toBe('Glutes, Hamstrings & Core');
  });

  it('WN7: "Other plan day" is not reachable for flat plans or while a workout runs', () => {
    expect(action(render(rotating()), 'other-plan-day')).not.toBeNull();
    expect(action(render(rotating({ session: { status: 'pre_skipped' } })), 'other-plan-day')).not.toBeNull();
    expect(action(render(today({ is_rotating: false, plan: null })), 'other-plan-day')).toBeNull();
    expect(action(render(rotating({ session: { status: 'in_progress' } })), 'other-plan-day')).toBeNull();
  });

  it('snoozed: "Snoozed to HH:MM" from snoozed_until', () => {
    const until = new Date(2026, 10, 4, 18, 30);
    const c = render(today({ session: { is_snoozed: true, snoozed_until: until.toISOString() } }));
    expect(card(c).querySelector('.wg-eyebrow').textContent).toBe('Snoozed to 18:30');
  });

  // med-az97 (WN4 retired): pre_skipped renders like any upcoming day, and
  // its Skip is the real skip.
  it('a pre_skipped session renders the ordinary card: accent, sun dot, plan line, Skip + Start', () => {
    const { window } = env;
    window.skipWorkoutSession = vi.fn();
    const c = render(today({ session: { status: 'pre_skipped' } }));
    const el = card(c);
    expect(el.classList.contains('wg-card--accent')).toBe(true);
    expect(el.querySelector('.wg-eyebrow').classList.contains('wg-eyebrow--dot')).toBe(true);
    expect(el.querySelector('.wg-hstack .wg-tag')).toBeNull();
    expect(el.querySelector('.wg-wn-day .wg-meta').textContent).toBe('Day 1 of 7 · then Back & Biceps');
    expect(footLabels(c)).toEqual(['Skip today', 'Start workout']);
    action(c, 'skip').click();
    expect(window.skipWorkoutSession).toHaveBeenCalledWith(42, 'Chest & Triceps');
  });

  it('WN5 in progress: "In progress · N min", Finish + Continue (primary), no Start empty workout row', () => {
    const { window } = env;
    window.showWorkoutSessionModal = vi.fn();
    const started = new Date(Date.now() - 24 * 60000 - 5000).toISOString();
    const c = render(today({ session: { id: 101, status: 'in_progress', started_at: started } }));
    expect(card(c).querySelector('.wg-eyebrow').textContent).toBe('In progress · 24 min');
    expect(footLabels(c)).toEqual(['Finish', 'Continue']);
    expect(action(c, 'continue').classList.contains('wg-btn--primary')).toBe(true);
    expect(c.querySelector('#workout-start-empty-row')).toBeNull();
    action(c, 'continue').click();
    expect(window.showWorkoutSessionModal).toHaveBeenCalledWith(101);
  });

  // The label and the handler once disagreed ("Stop" → a cancel-named
  // function); Finish must drive the completion path.
  it('WN5: Finish calls the completion API', async () => {
    const { window } = env;
    window.safeConfirm = (_msg, cb) => cb(true);
    window.loadNextWorkout = vi.fn();
    window.loadWorkoutHistoryTab = vi.fn();
    const c = render(today({ session: { id: 101, status: 'in_progress' } }));
    window.apiCall = vi.fn().mockResolvedValue({});
    action(c, 'finish').click();
    await flush();
    expect(window.apiCall).toHaveBeenCalledWith('/api/workout/sessions/status?id=101', 'PUT', { status: 'completed' });
  });

  it('an empty workout in progress shows its note (or "Workout") and an Off plan tag', () => {
    const adhoc = { group_id: -1, variant_id: -1, group_name: 'Unknown', variant_name: 'Unknown', plan: null, exercise_names: [], exercises_count: 2 };
    let c = render(today({ ...adhoc, session: { status: 'in_progress', notes: 'Gym' } }));
    expect(card(c).querySelector('.wg-card__title').textContent).toBe('Gym');
    expect(card(c).querySelector('.wg-hstack .wg-tag').textContent).toBe('Off plan');
    c = render(today({ ...adhoc, session: { status: 'in_progress' } }));
    expect(card(c).querySelector('.wg-card__title').textContent).toBe('Workout');
  });

  it('Start and Skip call the existing session handlers; the title tap opens the plan day', () => {
    const { window } = env;
    window.startWorkoutSession = vi.fn();
    window.skipWorkoutSession = vi.fn();
    window.openNextWorkoutEditModal = vi.fn();
    const c = render(today());
    action(c, 'start').click();
    action(c, 'skip').click();
    card(c).querySelector('.wg-wn__info').click();
    expect(window.startWorkoutSession).toHaveBeenCalledWith(42);
    expect(window.skipWorkoutSession).toHaveBeenCalledWith(42, 'Chest & Triceps');
    expect(window.openNextWorkoutEditModal).toHaveBeenCalledWith(7, 3);
  });

  it('an empty workout with no note skips without a day name', () => {
    const { window } = env;
    window.skipWorkoutSession = vi.fn();
    const adhoc = { group_id: -1, variant_id: -1, plan: null, exercise_names: [], exercises_count: 0 };
    action(render(today({ ...adhoc })), 'skip').click();
    action(render(today({ ...adhoc, session: { notes: 'Run' } })), 'skip').click();
    expect(window.skipWorkoutSession.mock.calls).toEqual([[42, ''], [42, 'Run']]);
  });

  it('WN6 no plan: Log a workout with Make a plan + Start empty workout (primary); a saved plan drops the offer', async () => {
    const { window } = env;
    window.apiCall = vi.fn(async () => []);
    let c = render(null);
    await flush();
    const el = card(c);
    expect(el.querySelector('.wg-eyebrow').textContent).toBe('No plan yet');
    expect(el.querySelector('.wg-card__title').textContent).toBe('Log a workout');
    expect(el.querySelector('.wg-wn__info .wg-meta').textContent).toBe('Add exercises as you go. Make a plan to get reminders.');
    expect(footLabels(c)).toEqual(['Make a plan', 'Start empty workout']);
    expect(action(c, 'start-empty').classList.contains('wg-btn--primary')).toBe(true);
    expect(c.querySelector('#workout-start-empty-row')).toBeNull();

    window.apiCall = vi.fn(async (url) => (url === '/api/workout/groups' ? [{ id: 3, name: 'Push/Pull' }] : null));
    c = render({ session: null });
    await flush();
    expect(footLabels(c)).toEqual(['Start empty workout']);
    expect(card(c).querySelector('.wg-eyebrow').textContent).toBe('Nothing scheduled');
  });

  it('Make a plan switches to Plans and opens the new-plan page', () => {
    const { window } = env;
    window.switchWorkoutTab = vi.fn();
    window.openWorkoutPlanPage = vi.fn();
    action(render(null), 'make-plan').click();
    expect(window.switchWorkoutTab).toHaveBeenCalledWith('groups');
    expect(window.openWorkoutPlanPage).toHaveBeenCalledWith(null);
  });

  it('Start empty workout (row and no-plan button) starts a plain ad-hoc session, offline too', () => {
    const { window } = env;
    window.SyncManager = { isOnline: false };
    window.startAdHocWorkout = vi.fn();
    const row = render(today()).querySelector('#workout-start-empty-row');
    expect(row.disabled).toBe(false);
    row.click();
    action(render(null), 'start-empty').click();
    expect(window.startAdHocWorkout.mock.calls).toEqual([[], []]);
  });

  it('no legacy status words or labels remain in next-card.js', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'web/static/js/features/workout/next-card.js'), 'utf8');
    for (const word of ['Upcoming', 'Ready to Start', 'To Be Skipped', 'Next Day', 'Ad hoc', 'Skipping', 'Undo skip', 'undo-skip', 'preSkip', 'PreSkip']) {
      expect(src).not.toContain(word);
    }
  });
});

// med-az97: Skip is skip. The card's Skip runs the real domain skip through
// the cloud shim (web/domain/workout.js behind apishim.js, in-memory records),
// so the rotation, the next read and the Timeline row are the production ones.
describe('Up next card Skip — shim mode (med-az97)', () => {
  let env;
  let posts;

  // Every day matches, so today's occurrence resolves whatever the weekday.
  const EVERY_DAY = '[0,1,2,3,4,5,6]';

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    env = loadCloudShimFrontendEnv({ withWorkout: true, wrapApiCallDirect: true });
    // Session transitions best-effort POST /api/telegram/cancel-refire (med-r3dm).
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
    // DataStore.loadSWR / applyOptimistic over the real get/set/clear contract.
    installApiCache(env.window);
    const { window } = env;
    const group = await window.apiCall('/api/workout/groups/create', 'POST', {
      name: 'PPL', is_rotating: true, days_of_week: EVERY_DAY, scheduled_time: '23:59',
    });
    for (const [i, name] of ['Push', 'Pull', 'Legs'].entries()) {
      await window.apiCall('/api/workout/variants/create', 'POST', { group_id: group.id, name, rotation_order: i });
    }
    // Spy on the shim-served apiCall: records each write, passes it through.
    const real = window.apiCall;
    posts = [];
    window.apiCall = (url, method, ...rest) => {
      if (method === 'POST') posts.push(url);
      return real(url, method, ...rest);
    };
  });

  afterEach(() => {
    delete globalThis.fetch;
    vi.restoreAllMocks();
    env.cleanup();
    env = null;
  });

  const cardEl = () => env.document.querySelector('#next-workout-card .wg-wn');
  const title = () => cardEl().querySelector('.wg-card__title').textContent;
  const confirmModal = () => env.document.querySelector('mt-modal.mt-confirm-modal');

  async function showCard() {
    await env.window.loadNextWorkout();
    await vi.waitFor(() => expect(title()).toBe('Push'));
  }

  it('one confirm naming the day, one POST …/skip, the card moves to the next plan day, the Timeline shows the skipped row', async () => {
    const { window, document } = env;
    await showCard();
    const { id } = (await window.apiCallDirect('/api/workout/sessions/next')).session;
    cardEl().querySelector('[data-action="skip"]').click();
    await vi.waitFor(() => expect(confirmModal()).not.toBeNull());
    expect(confirmModal().querySelector('.mt-confirm-modal__message').textContent).toBe('Skip Push?');
    expect(confirmModal().querySelector('.mt-confirm-modal__confirm').textContent).toBe('Skip');
    confirmModal().querySelector('.mt-confirm-modal__confirm').click();

    await vi.waitFor(() => expect(title()).toBe('Pull'));
    expect(posts.filter((u) => u.startsWith('/api/workout/sessions/'))).toEqual([`/api/workout/sessions/${id}/skip`]);
    expect(posts.some((u) => u.includes('preskip'))).toBe(false);
    await vi.waitFor(() => {
      const row = document.querySelector(`#workout-history-display [data-session-id="${id}"]`);
      expect(row).not.toBeNull();
      expect(row.classList.contains('wg-workouts-history-row--skipped')).toBe(true);
    });
  });

  it('Cancel in the confirm writes nothing', async () => {
    await showCard();
    cardEl().querySelector('[data-action="skip"]').click();
    await vi.waitFor(() => expect(confirmModal()).not.toBeNull());
    confirmModal().querySelector('.mt-confirm-modal__cancel').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(posts).toEqual([]);
    expect(title()).toBe('Push');
  });

  it('a failed POST rolls the card back to the day it showed and toasts', async () => {
    const { window } = env;
    await showCard();
    window.safeToast = vi.fn();
    const pass = window.apiCall;
    // apiCall's real failure contract: null after the write is refused.
    window.apiCall = (url, method, ...rest) => (url.endsWith('/skip') ? Promise.resolve(null) : pass(url, method, ...rest));
    cardEl().querySelector('[data-action="skip"]').click();
    await vi.waitFor(() => expect(confirmModal()).not.toBeNull());
    confirmModal().querySelector('.mt-confirm-modal__confirm').click();
    await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalledWith(expect.stringMatching(/Couldn't skip/), 'error'));
    await vi.waitFor(() => expect(title()).toBe('Push'));
    expect(cardEl().querySelector('[data-action="skip"]').disabled).toBe(false);
    expect((await window.DataStore.getCached('workout_next')).variant_name).toBe('Push');
  });
});
