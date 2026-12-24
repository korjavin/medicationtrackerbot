// bd med-qj4.9 — sheet scan-back UI flow. The vision call itself is faked at
// the aiClient boundary (aiclient.workout-sheet.test.js) and validation in
// the domain suite (workoutsheet.domain.test.js); these cover what scan.js
// owns: cloud gating, the picker→parse→review handoff, review editing, and
// the confirm write.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';

const GROUP = { id: 5, name: 'Push / Pull', is_rotating: true, active: true };

const VARIANTS = [{ id: 21, group_id: 5, name: 'Push day', rotation_order: 1 }];

const EXERCISES = {
  21: [
    { id: 1, exercise_name: 'Bench press', order_index: 0, target_sets: 2, target_reps_min: 8 },
    { id: 2, exercise_name: 'Overhead press', order_index: 1, target_sets: 1, target_reps_min: 6 },
  ],
};

const SETS = [
  { variantId: 21, exerciseId: 1, exerciseName: 'Bench press', setIndex: 1, reps: 8, weightKg: 60 },
  { variantId: 21, exerciseId: 1, exerciseName: 'Bench press', setIndex: 2, reps: 6, weightKg: 60 },
  { variantId: 21, exerciseId: 2, exerciseName: 'Overhead press', setIndex: 1, reps: 10, weightKg: null },
];

function stubApi(window) {
  window.apiCall = vi.fn(async (url) => {
    if (url.startsWith('/api/workout/variants?group_id=')) return VARIANTS;
    const m = /\/api\/workout\/exercises\?variant_id=(\d+)/.exec(url);
    if (m) return EXERCISES[m[1]] || [];
    return null;
  });
}

describe('features/workout/scan.js (med-qj4.9)', () => {
  let env;

  beforeEach(() => {
    env = loadFrontendEnv({ withWorkout: true });
    env.window.safeAlert = vi.fn();
    env.window.WorkoutScan._pending = null;
  });

  afterEach(() => {
    env.cleanup();
    env = null;
  });

  it('buildContext assembles the plan the sheet printed from', () => {
    const { window } = env;
    expect(window.WorkoutScan.buildContext(GROUP, [{ variant: VARIANTS[0], exercises: EXERCISES[21] }], 'lb')).toEqual({
      groupId: 5,
      groupName: 'Push / Pull',
      unit: 'lb',
      days: [{
        variant: { id: 21, name: 'Push day' },
        exercises: [
          { id: 1, exercise_name: 'Bench press' },
          { id: 2, exercise_name: 'Overhead press' },
        ],
      }],
    });
  });

  it('without the sheet-AI seam it alerts and never opens the picker', async () => {
    const { window } = env;
    delete window.CloudWorkoutSheetAI;
    window.MediaCapture.pickPhoto = vi.fn();
    stubApi(window);

    await window.WorkoutScan.scan(GROUP);

    expect(window.safeAlert).toHaveBeenCalledTimes(1);
    expect(window.safeAlert.mock.calls[0][0]).toContain('unavailable');
    expect(window.MediaCapture.pickPhoto).not.toHaveBeenCalled();
    expect(window.WorkoutScan._pending).toBeNull();
  });

  it('picker → parse → review: pending state lands and the modal opens', async () => {
    const { window, document } = env;
    stubApi(window);
    const file = new window.File([new window.Blob(['x'])], 'sheet.jpg', { type: 'image/jpeg' });
    window.MediaCapture.pickPhoto = vi.fn(async () => file);
    window.CloudWorkoutSheetAI = {
      parseSheetFromPhoto: vi.fn(async () => ({ sets: SETS, skipped: ['Mystery lift'] })),
    };

    await window.WorkoutScan.scan(GROUP);

    expect(window.CloudWorkoutSheetAI.parseSheetFromPhoto).toHaveBeenCalledTimes(1);
    const [gotFile, ctx] = window.CloudWorkoutSheetAI.parseSheetFromPhoto.mock.calls[0];
    expect(gotFile).toBe(file);
    expect(ctx.groupId).toBe(5);
    expect(ctx.days[0].exercises).toHaveLength(2);
    expect(window.WorkoutScan._pending.sets).toHaveLength(3);
    expect(document.getElementById('workout-scan-modal-title').textContent).toContain('Push / Pull');
    expect(document.getElementById('workout-scan-modal').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('workout-scan-skipped').textContent).toContain('Mystery lift');
    expect(document.querySelectorAll('[data-scan-set]')).toHaveLength(3);
    delete window.CloudWorkoutSheetAI;
  });

  // bd med-w6gx.44, with the real feedback sheet mounted the way cloud-boot.js
  // does where feedback has a recipient. SETS is parseSheetFromPhoto's shape
  // (web/domain/workoutsheet.js:157).
  it('Report this answer: only with a recipient; the sets as the AI read them; closing keeps the edits', async () => {
    const { window, document } = env;
    const link = document.getElementById('workout-scan-report-btn');
    window.WorkoutScan._pending = { group: GROUP, planContext: { groupId: 5 }, sets: SETS, skipped: [], unit: 'kg' };
    window.WorkoutScan.renderReview();
    window.ModalManager.workoutScan.open();
    expect(link.classList.contains('hidden')).toBe(true);
    const { mountFeedbackLauncher } = await import('../../../cloud/js/feedback-ui.js');
    await mountFeedbackLauncher(null, window);
    expect(link.classList.contains('hidden')).toBe(false);

    const reps = document.querySelector('[data-scan-reps]');
    reps.value = '12';
    window.WorkoutScan.report();
    const modal = document.getElementById('feedback-modal');
    const box = modal.querySelector('textarea');
    expect(box.value).toBe('About an AI answer: workout scan');
    modal.querySelector('[data-feedback-add-answer]').click();
    expect(box.value).toBe('About an AI answer: workout scan\n\nThe answer:\n'
      + 'Bench press, set 1, 8 reps, 60 kg\nBench press, set 2, 6 reps, 60 kg\nOverhead press, set 1, 10 reps');

    modal.querySelector('[data-feedback-choice="cancel"]').click();
    expect(document.getElementById('feedback-modal')).toBeNull();
    expect(document.getElementById('workout-scan-modal').classList.contains('hidden')).toBe(false);
    expect(document.querySelector('[data-scan-reps]')).toBe(reps);
    expect(reps.value).toBe('12');

    // No readable sets: the link stays, nothing to add.
    window.WorkoutScan._pending = { ...window.WorkoutScan._pending, sets: [] };
    window.WorkoutScan.renderReview();
    expect(link.classList.contains('hidden')).toBe(false);
    window.WorkoutScan.report();
    expect(document.querySelector('#feedback-modal [data-feedback-add-answer]')).toBeNull();
  });

  it('a cancelled picker resolves to no-op', async () => {
    const { window } = env;
    stubApi(window);
    window.MediaCapture.pickPhoto = vi.fn(async () => null);
    window.CloudWorkoutSheetAI = { parseSheetFromPhoto: vi.fn() };

    await window.WorkoutScan.scan(GROUP);

    expect(window.CloudWorkoutSheetAI.parseSheetFromPhoto).not.toHaveBeenCalled();
    expect(window.WorkoutScan._pending).toBeNull();
    delete window.CloudWorkoutSheetAI;
  });

  it('reps and weight wear the kit input, not a native-looking one (med-d4th)', () => {
    const { window, document } = env;
    window.WorkoutScan._pending = { sets: SETS, skipped: [], unit: 'kg' };
    window.WorkoutScan.renderReview();
    const inputs = [...document.querySelectorAll('#workout-scan-list input')];
    expect(inputs).toHaveLength(SETS.length * 2);
    expect(inputs.every((i) => i.classList.contains('wg-input'))).toBe(true);
  });

  it('each weight field shows its unit, filled or empty, and keeps it from readers (med-xvo5)', () => {
    const { window, document } = env;
    for (const unit of ['kg', 'lb']) {
      window.WorkoutScan._pending = { sets: SETS, skipped: [], unit };
      window.WorkoutScan.renderReview();
      const weights = [...document.querySelectorAll('#workout-scan-list [data-scan-weight]')];
      expect(weights.map((w) => w.value === '')).toEqual([false, false, true]);
      for (const w of weights) {
        const shown = w.parentElement.querySelector('.wg-affix__unit');
        expect(w.parentElement.className).toBe('wg-affix wg-affix--unit');
        expect(shown.textContent).toBe(unit);
        expect(shown.getAttribute('aria-hidden')).toBe('true');
        expect(w.getAttribute('aria-label')).toContain(`(${unit})`);
        expect(w.placeholder).toBe('');
      }
    }
  });

  it('readList converts lb rows to kg and drops emptied rows', () => {
    const { window, document } = env;
    window.WorkoutScan._pending = { sets: SETS, skipped: [], unit: 'lb' };
    window.WorkoutScan.renderReview();
    const list = document.getElementById('workout-scan-list');

    // Empty the overhead-press reps; halve the first bench weight.
    const rows = [...list.querySelectorAll('[data-scan-set]')];
    rows[0].querySelector('[data-scan-weight]').value = '30';
    rows[2].querySelector('[data-scan-reps]').value = '';

    const sets = window.WorkoutScan.readList(list, 'lb');
    expect(sets).toHaveLength(2);
    expect(sets[0].weightKg).toBeCloseTo(13.61, 1);
    expect(sets[0].reps).toBe(8);
    expect(sets.map((s) => s.exerciseId)).toEqual([1, 1]);
  });

  it('confirm logs the edited review and closes with a summary', async () => {
    const { window, document } = env;
    window.WorkoutScan._pending = { group: GROUP, planContext: { groupId: 5 }, sets: SETS, skipped: [], unit: 'kg' };
    window.WorkoutScan.renderReview();
    window.CloudWorkoutSheetAI = {
      logSheetAsSession: vi.fn(async () => ({ sessionId: 9, logged: 2, failed: 0 })),
    };
    window.loadWorkoutGroups = vi.fn();

    await window.WorkoutScan.confirm();

    expect(window.CloudWorkoutSheetAI.logSheetAsSession).toHaveBeenCalledTimes(1);
    const arg = window.CloudWorkoutSheetAI.logSheetAsSession.mock.calls[0][0];
    expect(arg.planContext).toEqual({ groupId: 5 });
    expect(arg.sets).toHaveLength(3);
    expect(window.WorkoutScan._pending).toBeNull();
    expect(document.getElementById('workout-scan-modal').classList.contains('hidden')).toBe(true);
    expect(window.safeAlert).toHaveBeenCalledTimes(1);
    expect(window.safeAlert.mock.calls[0][0]).toContain('Logged 2 exercises');
    delete window.CloudWorkoutSheetAI;
  });

  it('a second confirm tap mid-save is ignored and the button is disabled', async () => {
    const { window, document } = env;
    window.WorkoutScan._pending = { group: GROUP, planContext: { groupId: 5 }, sets: SETS, skipped: [], unit: 'kg' };
    window.WorkoutScan.renderReview();
    let release;
    const log = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    window.CloudWorkoutSheetAI = { logSheetAsSession: log };
    window.loadWorkoutGroups = vi.fn();
    const btn = document.getElementById('workout-scan-confirm-btn');

    const first = window.WorkoutScan.confirm();
    await Promise.resolve();
    expect(btn.disabled).toBe(true);
    await window.WorkoutScan.confirm();
    expect(log).toHaveBeenCalledTimes(1);

    release({ sessionId: 9, logged: 2, failed: 0 });
    await first;
    expect(btn.disabled).toBe(false);
    delete window.CloudWorkoutSheetAI;
  });

  it('a Log the storage failed keeps the sheet open, and Log again names the same scan (bd med-e20g)', async () => {
    const { window, document } = env;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    window.requestTabRefresh = vi.fn();
    window.WorkoutScan._pending = { id: 'a', group: GROUP, planContext: { groupId: 5 }, sets: SETS, skipped: [], unit: 'kg' };
    window.WorkoutScan.renderReview();
    window.ModalManager.workoutScan.open();
    const log = vi.fn(async () => { throw Object.assign(new Error('may not have been saved'), { saveUnsure: true }); });
    window.CloudWorkoutSheetAI = { logSheetAsSession: log };

    const reps = document.querySelector('[data-scan-set] [data-scan-reps]');
    reps.value = '3';
    await window.WorkoutScan.confirm();
    expect(window.safeAlert.mock.calls).toEqual([['may not have been saved']]);
    expect(document.getElementById('workout-scan-modal').classList.contains('hidden')).toBe(false);
    expect(reps.value).toBe('3');

    await window.WorkoutScan.confirm();
    expect(log.mock.calls.map(([arg]) => arg.scanId)).toEqual(['a', 'a']);
    delete window.CloudWorkoutSheetAI;
  });

  it('confirm with every row emptied alerts instead of writing', async () => {
    const { window, document } = env;
    window.WorkoutScan._pending = { group: GROUP, planContext: { groupId: 5 }, sets: SETS, skipped: [], unit: 'kg' };
    window.WorkoutScan.renderReview();
    const log = vi.fn();
    window.CloudWorkoutSheetAI = { logSheetAsSession: log };
    for (const row of document.querySelectorAll('[data-scan-set]')) {
      row.querySelector('[data-scan-reps]').value = '';
    }

    await window.WorkoutScan.confirm();

    expect(log).not.toHaveBeenCalled();
    expect(window.safeAlert).toHaveBeenCalledTimes(1);
    expect(window.WorkoutScan._pending).not.toBeNull();
    delete window.CloudWorkoutSheetAI;
  });
});
