// Workout session takeover (med-xso6.21, kit W1–W3).
//
// Covers the full-screen session view: the top bar (clock, plan · day · date,
// Finish while running, else the status chip), the progress segments + overview (Add exercise row, gym, status of a
// finished session), ONE exercise at a time with .wg-set rows (done rows =
// log.sets, pending rows = ghost values to accept), the rest timer docked
// after a done set, the footer (Add exercise, Prev / Next) and the Finish dialog.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';

function sessionFixture(overrides) {
    return {
        id: 77,
        variant_id: 0,
        variant_name: 'Push Day',
        group_name: 'PPL',
        status: 'in_progress',
        scheduled_date: '2026-04-22',
        scheduled_time: '09:00',
        started_at: '2026-04-22T09:05:00Z',
        completed_at: null,
        duration_minutes: 42,
        ...(overrides || {})
    };
}

function logFixture(overrides) {
    return {
        id: 1,
        exercise_id: 10,
        exercise_name: 'Bench',
        sets_completed: 3,
        reps_completed: 8,
        weight_kg: 60,
        notes: '',
        status: 'completed',
        ...(overrides || {})
    };
}

describe('Workout session takeover (med-xso6.21)', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv({ withWorkout: true });
    });

    afterEach(() => {
        vi.useRealTimers();
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    // showWorkoutSessionModal is the public entry point; a mocked apiCall feeds
    // it (and answers every write / history read with `extra(endpoint)`).
    async function openSession(window, logs, sessionOverrides, extra) {
        window.apiCall = vi.fn(async (endpoint, method, body) => {
            if (endpoint.startsWith('/api/workout/sessions/details')) {
                return { session: sessionFixture(sessionOverrides), logs };
            }
            if (extra) {
                const r = await extra(endpoint, method, body);
                if (r !== undefined) return r;
            }
            return [];
        });
        await window.showWorkoutSessionModal(77);
    }

    const logsEl = (document) => document.getElementById('workout-session-logs');
    const setRows = (document) => Array.from(logsEl(document).querySelectorAll('.wg-set'));

    it('renders the top bar: clock, plan · day · date line and a status chip', () => {
        const { window, document } = env;
        window.renderWorkoutSessionHeader(sessionFixture({ status: 'completed' }));

        const heading = document.getElementById('workout-session-modal-heading');
        expect(heading.querySelector('.wg-session-top__clock').textContent).toBe('42m');
        const sub = heading.querySelector('.wg-session-top__sub');
        expect(sub.textContent).toBe('PPL · Push Day · Wed 22.04');
        expect(document.getElementById('workout-session-modal-status').textContent).toBe('Completed');
        // Status is shown, never edited, in the top bar.
        expect(document.getElementById('session-status-select')).toBeNull();
    });

    it('is a full-screen page with a minimise button and no sticky-header controls', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()], { status: 'completed' });

        const modal = document.getElementById('workout-session-modal');
        expect(modal.classList.contains('wg-page')).toBe(true);
        expect(modal.querySelector('.wg-session-top')).not.toBeNull();
        expect(modal.querySelector('.wg-session-prog')).not.toBeNull();
        const close = document.getElementById('workout-session-cancel-btn');
        expect(close.classList.contains('wg-btn')).toBe(true);
        expect(close.getAttribute('aria-label')).toBe('Minimise');
        expect(document.getElementById('workout-session-delete-btn')).toBeNull();
        // Add exercise is in the footer (kit WA1), not in the top bar.
        expect(modal.querySelector('.wg-session-top [aria-label="Add exercise"]')).toBeNull();
        expect(document.querySelector('.wg-workouts-session-modal__header')).toBeNull();
    });

    // Kit WA6: an empty session shows the "What's next?" step — library rows
    // for untrained body parts, then search — not "No exercises logged".
    it('an empty session shows the add step with library suggestions and search', async () => {
        const { window, document } = env;
        await openSession(window, [], null, (endpoint) => {
            if (endpoint.startsWith('/api/workout/sessions/suggest-next?')) {
                return [{ id: 3, name: 'Barbell row', body_part: 'back' }, { id: 4, name: 'Plank', body_part: 'core' }];
            }
            return undefined;
        });
        const step = document.getElementById('workout-session-addstep');
        await vi.waitFor(() => expect(step.querySelectorAll('.wg-row').length).toBe(2));

        expect(step.querySelector('.wg-ex__name').textContent).toBe('What’s next?');
        expect(step.querySelector('.wg-eyebrow:not(.wg-section__head .wg-eyebrow)')).toBeNull();
        expect(step.querySelector('.wg-section__head .wg-eyebrow').textContent).toBe('Up next');
        expect(Array.from(step.querySelectorAll('.wg-row')).map((r) => r.querySelector('.wg-row__meta').textContent))
            .toEqual(['Library · Back', 'Library · Core']);
        expect(document.getElementById('workout-session-addstep-search')).not.toBeNull();
        expect(step.querySelector('.wg-hint').textContent).toBe('Done for today? Tap Finish.');
        expect(window.apiCall.mock.calls.some((c) => c[0] === '/api/workout/sessions/suggest-next?session_id=77&after=')).toBe(true);
        // No exercise screen → no footer plus or Prev / Next.
        expect(document.getElementById('workout-session-add-btn').hidden).toBe(true);
        expect(document.getElementById('workout-session-actions').hidden).toBe(true);
    });

    // Argus on #1463: the step's search shows at once; typing before the reads
    // land must not be lost or overwritten by the at-rest list.
    it('typing in the step before its reads land still lists matches once they do', async () => {
        const { window, document } = env;
        let release;
        const gate = new Promise((r) => { release = r; });
        await openSession(window, [], null, async (endpoint) => {
            if (endpoint.startsWith('/api/workout/sessions/suggest-next?')) {
                await gate;
                return [{ id: 12, name: 'Plank', body_part: 'core' }];
            }
            if (endpoint === '/api/workout/exercise-library') return [{ id: 12, name: 'Plank', body_part: 'core' }, { id: 13, name: 'Face pull' }];
            return undefined;
        });
        const input = document.getElementById('workout-session-addstep-search');
        input.value = 'face';
        input.dispatchEvent(new window.Event('input'));
        release();
        const mount = document.getElementById('workout-session-addstep-list');
        await vi.waitFor(() => expect(Array.from(mount.querySelectorAll('.wg-row__title')).map((t) => t.textContent))
            .toEqual(['Face pull', 'Add “face”']));
        expect(mount.querySelector('.wg-section__head .wg-eyebrow').textContent).toBe('Matches');
    });

    it('with no history and an empty library the step is search only', async () => {
        const { window, document } = env;
        await openSession(window, []);
        const step = document.getElementById('workout-session-addstep');
        await new Promise((r) => setTimeout(r, 0));
        expect(document.getElementById('workout-session-addstep-list').hidden).toBe(true);
        expect(step.querySelectorAll('.wg-row').length).toBe(0);
        expect(document.getElementById('workout-session-addstep-search')).not.toBeNull();
    });

    // Kit WA5 (med-okwf.4): Next › on the last exercise opens the step.
    it('Next on the last exercise opens the add step; Prev returns; a row adds the exercise', async () => {
        const { window, document } = env;
        const logs = [
            logFixture({ exercise_name: 'Bench' }),
            logFixture({ id: 2, exercise_name: 'Overhead' })
        ];
        await openSession(window, logs, null, (endpoint, method, body) => {
            if (endpoint.startsWith('/api/workout/sessions/suggest-next?')) {
                // "Bench" is in the session: the list never offers it even if the read did.
                return [{ id: 12, name: 'Face pull', default_reps_min: 12 }, { name: 'Bench' }];
            }
            if (endpoint === '/api/workout/sessions/logs/create') {
                logs.push(logFixture({ id: 999, exercise_id: body.exercise_id, exercise_name: body.exercise_name, status: '', sets_completed: 0 }));
                return { id: 999 };
            }
            return undefined;
        });
        const nav = () => document.getElementById('workout-session-actions');
        const [, next] = Array.from(nav().children);
        next.click();
        // Second exercise is the last one: Next stays enabled and opens the step.
        expect(document.querySelector('.wg-workouts-session-actions__next').disabled).toBe(false);
        document.querySelector('.wg-workouts-session-actions__next').click();

        const step = document.getElementById('workout-session-addstep');
        expect(step).not.toBeNull();
        expect(step.querySelector('.wg-eyebrow').textContent).toBe('After Overhead');
        await vi.waitFor(() => expect(step.querySelectorAll('.wg-row').length).toBe(1));
        expect(window.apiCall.mock.calls.some((c) => c[0] === '/api/workout/sessions/suggest-next?session_id=77&after=Overhead')).toBe(true);
        expect(step.querySelector('.wg-row__title').textContent).toBe('Face pull');
        // Footer: no plus, Prev enabled, Next disabled; no segment is "now".
        expect(document.getElementById('workout-session-add-btn').hidden).toBe(true);
        expect(Array.from(nav().children).map((b) => b.disabled)).toEqual([false, true]);
        expect(document.querySelector('#workout-session-prog .wg-session-prog__seg--now')).toBeNull();

        document.querySelector('.wg-workouts-session-actions__prev').click();
        expect(logsEl(document).querySelector('.wg-ex__name').textContent).toBe('Overhead');
        expect(document.getElementById('workout-session-add-btn').hidden).toBe(false);

        document.querySelector('.wg-workouts-session-actions__next').click();
        const row = await vi.waitFor(() => {
            const r = document.querySelector('#workout-session-addstep .wg-row');
            expect(r).not.toBeNull();
            return r;
        });
        row.click();
        await vi.waitFor(() => expect(window.apiCall.mock.calls.some((c) => c[0] === '/api/workout/sessions/logs/create')).toBe(true));
        const create = window.apiCall.mock.calls.find((c) => c[0] === '/api/workout/sessions/logs/create');
        expect(create[2]).toEqual(expect.objectContaining({
            session_id: 77, exercise_id: 12, exercise_name: 'Face pull', target_sets: 0, target_reps_min: 12, status: ''
        }));
        // The new exercise is current: the step is gone.
        expect(document.getElementById('workout-session-addstep')).toBeNull();
        expect(logsEl(document).querySelector('.wg-ex__name').textContent).toBe('Face pull');
    });

    it('shows one exercise at a time with a progress segment per exercise; Next / prev move between them', async () => {
        const { window, document } = env;
        await openSession(window, [
            logFixture({ exercise_name: 'Bench', sets_completed: 4, reps_completed: 8, weight_kg: 70 }),
            logFixture({ id: 2, exercise_name: 'Overhead', sets_completed: 3, reps_completed: 10, weight_kg: 40 })
        ]);

        const cards = logsEl(document).querySelectorAll('.wg-workouts-session-exercise');
        expect(cards.length).toBe(1);
        expect(cards[0].classList.contains('wg-ex')).toBe(true);
        expect(cards[0].querySelector('.wg-eyebrow').textContent).toBe('Exercise 1 of 2');
        expect(cards[0].querySelector('.wg-ex__name').textContent).toBe('Bench');
        expect(cards[0].querySelector('.wg-workouts-session-exercise__mono').textContent).toBe('4 × 8 · 70 kg');
        // Both exercises are fully logged → both segments are done.
        const segs = document.querySelectorAll('#workout-session-prog .wg-session-prog__seg');
        expect(segs.length).toBe(2);
        expect(segs[0].classList.contains('wg-session-prog__seg--done')).toBe(true);

        document.querySelector('.wg-workouts-session-actions__next').click();
        const card = logsEl(document).querySelector('.wg-workouts-session-exercise');
        expect(card.querySelector('.wg-ex__name').textContent).toBe('Overhead');
        expect(card.querySelector('.wg-workouts-session-exercise__mono').textContent).toBe('3 × 10 · 40 kg');
        // The last exercise's Next leads on to the add step (kit WA5).
        expect(document.querySelector('.wg-workouts-session-actions__next').disabled).toBe(false);

        document.querySelector('.wg-workouts-session-actions__prev').click();
        expect(logsEl(document).querySelector('.wg-ex__name').textContent).toBe('Bench');
    });

    it('labels bodyweight sets (weight_kg = 0) as "bodyweight" in the mono row', async () => {
        const { window, document } = env;
        await openSession(window, [
            logFixture({ exercise_name: 'Pull-ups', sets_completed: 3, reps_completed: 8, weight_kg: 0 })
        ]);
        expect(logsEl(document).querySelector('.wg-workouts-session-exercise__mono').textContent).toBe('3 × 8 · bodyweight');
    });

    it('renders done sets as 56px .wg-set rows: index, weight, reps, done check', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()]);

        expect(logsEl(document).querySelector('.wg-sethead')).not.toBeNull();
        const rows = setRows(document);
        expect(rows.length).toBe(3);
        rows.forEach((row, i) => {
            expect(row.classList.contains('wg-set--done')).toBe(true);
            expect(row.querySelector('.wg-set__idx').textContent).toBe(String(i + 1));
            const cells = row.querySelectorAll('.wg-set__cell');
            expect(cells.length).toBe(2);
            expect(cells[0].textContent).toBe('60');
            expect(cells[1].textContent).toBe('8');
            expect(row.querySelector('.wg-set__done').getAttribute('aria-pressed')).toBe('true');
        });
        // No RPE / type inputs on the row itself.
        expect(logsEl(document).querySelector('select, input[type="number"]')).toBeNull();
    });

    it('a planned exercise opens with its target as ghost rows; ticking one logs it (create) and starts the rest timer', async () => {
        const { window, document } = env;
        await openSession(window, [], { variant_id: 5, exercise_snapshot: [
            { exercise_id: 20, exercise_name: 'Fly', target_sets: 2, target_reps_min: 12, target_weight_kg: 15 }
        ] }, (endpoint) => (endpoint.includes('/logs/create') ? { id: 501 } : undefined));

        const rows = setRows(document);
        expect(rows.length).toBe(2);
        expect(rows[0].classList.contains('wg-set--done')).toBe(false);
        expect(rows[0].classList.contains('wg-set--active')).toBe(true);
        expect(rows[0].querySelector('.wg-set__adjust')).not.toBeNull();
        const ghost = rows[0].querySelectorAll('.wg-set__cell--ghost');
        expect(ghost.length).toBe(2);
        expect(ghost[0].textContent).toBe('15');
        expect(ghost[1].textContent).toBe('12');
        // No "Not yet logged" dim card any more.
        expect(logsEl(document).textContent).not.toContain('Not yet logged');

        vi.useFakeTimers();
        rows[0].querySelector('.wg-set__done').click();
        const after = setRows(document);
        expect(after[0].classList.contains('wg-set--done')).toBe(true);
        expect(after[1].classList.contains('wg-set--active')).toBe(true);

        const rest = document.getElementById('workout-session-rest');
        expect(rest.hidden).toBe(false);
        expect(rest.querySelector('.wg-rest__time').textContent).toBe('1:30');

        await vi.advanceTimersByTimeAsync(900);
        expect(window.apiCall).toHaveBeenCalledWith('/api/workout/sessions/logs/create', 'POST', expect.objectContaining({
            session_id: 77,
            exercise_id: 20,
            target_sets: 1,
            target_reps_min: 12,
            target_weight_kg: 15,
            sets: [expect.objectContaining({ set_index: 0, weight_kg: 15, reps: 12, set_type: 'normal' })]
        }), { suppressWriteAlert: true });
    });

    it('ghost cells show last session\'s values and a tap accepts them; ± adjusts the active row', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ id: 1, sets_completed: 1, sets: [
            { set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' }
        ] })], { variant_id: 5, exercise_snapshot: [
            { exercise_id: 10, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_weight_kg: 60 }
        ] }, (endpoint) => {
            if (endpoint.startsWith('/api/workout/exercises/history')) {
                return [
                    { date: '2026-04-22', session_id: 77, sets: [{ weight_kg: 60, reps: 8 }] },
                    { date: '2026-04-19', session_id: 70, sets: [
                        { weight_kg: 60, reps: 8 }, { weight_kg: 62.5, reps: 7 }, { weight_kg: 62.5, reps: 6 }] }
                ];
            }
            return undefined;
        });
        await vi.waitFor(() => expect(setRows(document)[1].querySelector('.wg-set__cell--ghost').textContent).toContain('62.5'));

        const row = setRows(document)[1];
        const [w, r] = row.querySelectorAll('.wg-set__cell');
        expect(w.querySelector('small').textContent).toBe('last');
        expect(r.textContent).toContain('7');

        vi.useFakeTimers(); // so the autosave debounce could fire below
        w.click();
        let cells = setRows(document)[1].querySelectorAll('.wg-set__cell');
        expect(cells[0].classList.contains('wg-set__cell--ghost')).toBe(false);
        expect(cells[1].classList.contains('wg-set__cell--ghost')).toBe(true);

        const adjust = setRows(document)[1].querySelectorAll('.wg-set__adjust button');
        adjust[1].click(); // +2.5 kg
        adjust[3].click(); // +1 rep
        cells = setRows(document)[1].querySelectorAll('.wg-set__cell');
        expect(cells[0].firstChild.textContent).toBe('65');
        expect(cells[1].firstChild.textContent).toBe('8');
        // Pending rows are local only — nothing is written, even after the
        // autosave debounce.
        await vi.advanceTimersByTimeAsync(900);
        expect(window.apiCall).not.toHaveBeenCalledWith('/api/workout/sessions/logs/update', 'POST', expect.anything(), expect.anything());
    });

    it('a blank ghost cell ("—") makes its row active and opens the number pad in one tap (kit WR4); a valued ghost still accepts in one tap', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ status: '', source: 'library', sets_completed: 0,
            reps_completed: 8, weight_kg: 0, exercise_name: 'Band press' })]);
        window.WorkoutSessionsState.logs[0]._targetSets = 2;
        window.renderWorkoutSessionLogs(logsEl(document));
        const cells = (i) => setRows(document)[i].querySelectorAll('.wg-set__cell');
        const input = () => document.querySelector('.mt-confirm-modal__input');
        expect(cells(1)[0].firstChild.textContent).toBe('—');
        expect(setRows(document)[1].classList.contains('wg-set--active')).toBe(false);

        cells(1)[0].click();
        await vi.waitFor(() => expect(input()).not.toBeNull());
        expect(setRows(document)[1].classList.contains('wg-set--active')).toBe(true);
        expect(input().value).toBe(''); // the pad opens empty, as drawn (no "0")
        input().value = '20';
        input().dispatchEvent(new window.Event('input'));
        document.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(() => expect(cells(1)[0].firstChild.textContent).toBe('20'));
        expect(cells(1)[0].classList.contains('wg-set__cell--ghost')).toBe(false);
        await vi.waitFor(() => expect(input()).toBeNull());

        // The reps cell shows a real default (8): one tap accepts it, no pad.
        expect(cells(1)[1].classList.contains('wg-set__cell--ghost')).toBe(true);
        cells(1)[1].click();
        expect(cells(1)[1].classList.contains('wg-set__cell--ghost')).toBe(false);
        expect(cells(1)[1].firstChild.textContent).toBe('8');
        expect(input()).toBeNull();
    });

    // med-rqt5: a weight change carries over to every later pending row.
    it('a pending-row weight change cascades to the later pending rows; ghost-accept and reps do not', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ id: 1, sets_completed: 1, sets: [
            { set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' }
        ] })], { variant_id: 5, exercise_snapshot: [
            { exercise_id: 10, exercise_name: 'Bench', target_sets: 4, target_reps_min: 8, target_weight_kg: 60 }
        ] }, (endpoint) => {
            if (endpoint.startsWith('/api/workout/exercises/history')) {
                return [{ date: '2026-04-19', session_id: 70, sets: [
                    { weight_kg: 60, reps: 8 }, { weight_kg: 62.5, reps: 7 }, { weight_kg: 65, reps: 6 }, { weight_kg: 67.5, reps: 5 }] }];
            }
            if (endpoint.includes('/logs/update')) return { ok: true };
            return undefined;
        });
        await vi.waitFor(() => expect(setRows(document)[3].querySelector('.wg-set__cell--ghost').textContent).toContain('67.5'));
        const weightCell = (i) => setRows(document)[i].querySelectorAll('.wg-set__cell')[0];
        const repsCell = (i) => setRows(document)[i].querySelectorAll('.wg-set__cell')[1];

        vi.useFakeTimers();
        weightCell(1).click(); // accept the 62.5 ghost: no cascade
        expect(weightCell(1).classList.contains('wg-set__cell--ghost')).toBe(false);
        expect(weightCell(2).classList.contains('wg-set__cell--ghost')).toBe(true);
        expect(weightCell(3).textContent).toContain('67.5');

        const adjust = () => setRows(document)[1].querySelectorAll('.wg-set__adjust button');
        adjust()[3].click(); // +1 rep: reps never cascade
        expect(repsCell(2).classList.contains('wg-set__cell--ghost')).toBe(true);
        adjust()[1].click(); // +2.5 kg → 65 on rows 1–3
        for (const i of [1, 2, 3]) {
            expect(weightCell(i).classList.contains('wg-set__cell--ghost')).toBe(false);
            expect(weightCell(i).firstChild.textContent).toBe('65');
        }
        expect(weightCell(0).firstChild.textContent).toBe('60');

        for (const i of [1, 2, 3]) setRows(document)[i].querySelector('.wg-set__done').click();
        const sets = window.WorkoutSessionsState.logs[0].sets;
        expect(sets.map((s) => s.weight_kg)).toEqual([60, 65, 65, 65]);
    });

    it('a typed weight on a done set cascades to the pending rows, never to other done sets', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ id: 1, sets_completed: 2, sets: [
            { set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' },
            { set_index: 1, weight_kg: 60, reps: 8, set_type: 'normal' }
        ] })], { variant_id: 5, exercise_snapshot: [
            { exercise_id: 10, exercise_name: 'Bench', target_sets: 4, target_reps_min: 8, target_weight_kg: 60 }
        ] }, (endpoint) => (endpoint.includes('/logs/update') ? { ok: true } : undefined));
        const weightCell = (i) => setRows(document)[i].querySelectorAll('.wg-set__cell')[0];

        weightCell(0).click();
        await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal__input')).not.toBeNull());
        const input = document.querySelector('.mt-confirm-modal__input');
        input.value = '999';
        input.dispatchEvent(new window.Event('input'));
        document.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(() => expect(window.WorkoutSessionsState.logs[0].sets[0].weight_kg).toBe(500));

        expect(window.WorkoutSessionsState.logs[0].sets[1].weight_kg).toBe(60);
        for (const i of [2, 3]) {
            expect(weightCell(i).classList.contains('wg-set__cell--ghost')).toBe(false);
            expect(weightCell(i).firstChild.textContent).toBe('500');
        }
    });

    it('un-ticking the only done set saves without a weight, so the plan keeps its target', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ sets_completed: 1, sets: [
            { set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' }
        ] })], undefined, (endpoint) => (endpoint.includes('/logs/update') ? { ok: true } : undefined));

        vi.useFakeTimers();
        setRows(document)[0].querySelector('.wg-set__done').click();
        await vi.advanceTimersByTimeAsync(900);
        const call = window.apiCall.mock.calls.find((c) => c[0] === '/api/workout/sessions/logs/update');
        expect(call).toBeDefined();
        expect(call[2]).toMatchObject({ id: 1, sets_completed: 0, sets: [] });
        expect('weight_kg' in call[2]).toBe(false);
    });

    it('a notes-only planned exercise is created without a weight', async () => {
        const { window, document } = env;
        await openSession(window, [], { variant_id: 5, exercise_snapshot: [
            { exercise_id: 20, exercise_name: 'Fly', target_sets: 2, target_reps_min: 12, target_weight_kg: 15 }
        ] }, (endpoint) => (endpoint.includes('/logs/create') ? { id: 501 } : undefined));

        vi.useFakeTimers();
        const notes = logsEl(document).querySelector('.wg-workouts-session-exercise__field--notes input');
        notes.value = 'shoulder twinge';
        notes.dispatchEvent(new window.Event('change'));
        await vi.advanceTimersByTimeAsync(900);
        const call = window.apiCall.mock.calls.find((c) => c[0] === '/api/workout/sessions/logs/create');
        expect(call).toBeDefined();
        expect(call[2]).toMatchObject({ exercise_id: 20, target_sets: 0, notes: 'shoulder twinge' });
        expect('target_weight_kg' in call[2]).toBe(false);
    });

    it('a minimise → reopen keeps the pending rows though autosave mirrored the plan down', async () => {
        const { window, document } = env;
        const plan = { id: 10, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_weight_kg: 60 };
        await openSession(window, [logFixture({ sets_completed: 1 })], { variant_id: 5 },
            (endpoint) => (endpoint.startsWith('/api/workout/exercises?variant_id=') ? [{ ...plan }] : undefined));
        expect(setRows(document).length).toBe(3);

        plan.target_sets = 1; // the domain mirrored the done count into the plan
        await window.closeWorkoutSessionModal();
        await window.showWorkoutSessionModal(77);
        expect(setRows(document).length).toBe(3);
        expect(setRows(document).filter((r) => r.classList.contains('wg-set--done')).length).toBe(1);
    });

    it('RPE and set type sit behind the row index toggle', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ sets_completed: 1 })], undefined,
            (endpoint) => (endpoint.includes('/logs/update') ? { ok: true } : undefined));

        expect(logsEl(document).querySelector('.wg-set__more')).toBeNull();
        setRows(document)[0].querySelector('.wg-set__idx').click();
        const more = logsEl(document).querySelector('.wg-set__more');
        expect(more).not.toBeNull();
        more.querySelector('[data-set-type="warmup"]').click();
        const idx = setRows(document)[0].querySelector('.wg-set__idx');
        expect(idx.textContent).toBe('W');
        expect(idx.classList.contains('wg-set__idx--warm')).toBe(true);
        expect(window.WorkoutSessionsState.logs[0].sets[0].set_type).toBe('warmup');

        logsEl(document).querySelector('.wg-set__more [aria-label="Raise RPE"]').click();
        expect(window.WorkoutSessionsState.logs[0].sets[0].rpe).toBe(8);
        expect(window.WorkoutSessionsState.logs[0]._setsDirty).toBe(true);
    });

    it('un-ticking a done set returns it to the pending rows', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ sets_completed: 2 })]);

        setRows(document)[1].querySelector('.wg-set__done').click();
        const rows = setRows(document);
        expect(rows.length).toBe(2);
        expect(rows[1].classList.contains('wg-set--done')).toBe(false);
        expect(rows[1].querySelectorAll('.wg-set__cell')[0].firstChild.textContent).toBe('60');
        expect(window.WorkoutSessionsState.logs[0].sets.length).toBe(1);
        expect(window.WorkoutSessionsState.logs[0].sets_completed).toBe(1);
    });

    // Reload, reopen and the stored record: cloud.shim-contract.workout-sessions
    // (real domain); the weight-check note: features.workout-sessions.
    describe('an un-ticked set keeps its row and its values (med-5rpf)', () => {
        const [warmup, drop, normal] = [
            { weight_kg: 40, reps: 12, set_type: 'warmup' },
            { weight_kg: 62.505, reps: 7, set_type: 'drop', rpe: 9, confirmed: true }, // 3 decimals: an import, typed ones have 2
            { weight_kg: 65, reps: 5, set_type: 'normal' },
        ];
        const indexed = (...sets) => sets.map((s, i) => ({ set_index: i, ...s }));
        const plan = (target_sets) => ({ variant_id: 5, exercise_snapshot: [
            { exercise_id: 10, exercise_name: 'Bench', target_sets, target_reps_min: 8, target_weight_kg: 60 }] });
        const openLogged = (sessionOverrides, extra) => openSession(env.window,
            [logFixture({ sets: indexed(warmup, drop, normal) })], sessionOverrides,
            (endpoint) => (endpoint.includes('/logs/update') ? { ok: true } : extra && extra(endpoint)));
        const tick = (row) => setRows(env.document)[row].querySelector('.wg-set__done').click();
        const sets = () => JSON.parse(JSON.stringify(env.window.WorkoutSessionsState.logs[0].sets));
        const kg = (row) => setRows(env.document)[row].querySelector('[data-field="weight_kg"]').firstChild.textContent;
        // Every row: its weight, with "·" in front while it is open.
        const view = () => setRows(env.document).map((r, i) => (r.classList.contains('wg-set--done') ? '' : '·') + kg(i));
        const saves = () => env.window.apiCall.mock.calls.filter((c) => c[0] === '/api/workout/sessions/logs/update').map((c) => c[2].sets);
        const save = async () => { expect(await env.window.flushPendingAutosave()).toBe(true); return JSON.parse(JSON.stringify(saves().at(-1))); };

        it('the middle one of three: the others stay done and are saved; a second tap brings back exactly that set', async () => {
            await openLogged();
            tick(1);
            expect(view()).toEqual(['40', '·62.51', '65']);
            const row = setRows(env.document)[1];
            expect(row.querySelector('[data-field="reps"]').firstChild.textContent).toBe('7');
            expect(row.querySelector('.wg-set__idx').textContent).toBe('D');
            expect(row.querySelector('[data-field="reps"] small').textContent).toBe('RPE 9');
            expect(logsEl(env.document).querySelector('.wg-effort [aria-label="Set 2, RPE 9"]').getAttribute('aria-pressed')).toBe('true');
            expect(await save()).toEqual(indexed(warmup, normal));
            tick(1);
            expect(view()).toEqual(['40', '62.51', '65']);
            expect(await save()).toEqual(indexed(warmup, drop, normal));
        });

        it('each row in turn, and all of them in any order', async () => {
            await openLogged();
            for (const r of [0, 1, 2]) {
                tick(r);
                expect(sets()).toEqual(indexed(...[warmup, drop, normal].filter((_, i) => i !== r)));
                tick(r);
                expect(sets()).toEqual(indexed(warmup, drop, normal));
            }
            for (const r of [1, 0, 2]) tick(r);
            expect(view()).toEqual(['·40', '·62.51', '·65']);
            expect(sets()).toEqual([]);
            tick(2);
            tick(0);
            expect(sets()).toEqual(indexed(warmup, normal));
            tick(1);
            expect(sets()).toEqual(indexed(warmup, drop, normal));
        });

        it('two quick taps change only that set, also when both reach the same button', async () => {
            await openLogged();
            const button = setRows(env.document)[1].querySelector('.wg-set__done');
            button.click();
            await save();
            button.click(); // replaced by the re-render: its tap was an un-tick, and that is done
            expect(view()).toEqual(['40', '·62.51', '65']);
            tick(1);
            await save();
            tick(1);
            tick(1);
            await save();
            for (const sent of saves()) {
                expect(sent.filter((s) => s.weight_kg !== drop.weight_kg).map(({ set_index: _i, ...s }) => ({ ...s }))).toEqual([warmup, normal]);
            }
            expect(saves().at(-1)).toHaveLength(3);
        });

        it('an open row ticked below another open one stays there; the saved order is top to bottom', async () => {
            await openSession(env.window, [], plan(3), (endpoint) => (endpoint.includes('/logs/create') ? { id: 501 } : undefined));
            const type = (row, delta) => {
                setRows(env.document)[row].querySelector('[data-field="weight_kg"]').click();
                setRows(env.document)[row].querySelectorAll('.wg-set__adjust button')[delta].click();
            };
            type(2, 1); // row 3: 62.5
            tick(2);
            expect(view()).toEqual(['·60', '·60', '62.5']);
            // The set just ticked is the one to rate, wherever it is.
            const rated = () => logsEl(env.document).querySelector('.wg-effort__label b').textContent;
            expect(rated()).toBe('Set 3');
            tick(1);
            expect(rated()).toBe('Set 2');
            expect(sets().map((s) => [s.set_index, s.weight_kg])).toEqual([[0, 60], [1, 62.5]]);
            tick(0);
            expect(sets().map((s) => [s.set_index, s.weight_kg])).toEqual([[0, 60], [1, 60], [2, 62.5]]);
        });

        it('a weight change goes to the open rows below only, never to a done set around the gap', async () => {
            await openLogged(plan(4));
            tick(1);
            const set = (row, value) => env.window._setSessionSetField(0, row, 'weight_kg', value);
            set(2, '70'); // a done row below the gap
            expect(view()).toEqual(['40', '·62.51', '70', '·70']);
            set(0, '45'); // a done row above it
            expect(view()).toEqual(['45', '·45', '70', '·45']);
            set(1, '50'); // the gap itself
            expect(view()).toEqual(['45', '·50', '70', '·50']);
            tick(1);
            expect(sets()[1]).toEqual({ set_index: 1, weight_kg: 50, reps: 7, set_type: 'drop', rpe: 9 }); // confirmed was for the old weight
        });

        it('"Try N kg" fills the un-ticked row, not a done one', async () => {
            await openLogged(undefined, (endpoint) => (endpoint.startsWith('/api/workout/exercises/suggest-target') ? { target_weight_kg: 70 } : undefined));
            tick(1);
            const press = async (sel) => (await vi.waitFor(() => {
                const el = logsEl(env.document).querySelector(sel);
                expect(el).not.toBeNull();
                return el;
            })).click();
            await press('.wg-workouts-session-exercise__suggest-chip');
            await press('.wg-workouts-session-exercise__suggest-apply');
            expect(view()).toEqual(['40', '·70', '65']);
        });

        it('deleting around the gap removes that row only', async () => {
            await openLogged();
            env.window.safeConfirm = vi.fn(async (_msg, done) => done(true));
            tick(1);
            await env.window._deleteSessionSet(0, 2); // the done set below it
            expect(view()).toEqual(['40', '·62.51']);
            expect(saves().at(-1)).toEqual(indexed(warmup));
            await env.window._deleteSessionSet(0, 1); // the open row itself
            expect(view()).toEqual(['40']);
            expect(sets()).toEqual(indexed(warmup));
        });
    });

    describe('delete a set (kit WA7/WA7b, med-okwf.6)', () => {
        const threeSets = () => logFixture({ sets: [
            { set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' },
            { set_index: 1, weight_kg: 62.5, reps: 7, set_type: 'normal' },
            { set_index: 2, weight_kg: 65, reps: 5, set_type: 'normal' },
        ] });
        const openDelete = async (document, row) => {
            setRows(document)[row].querySelector('.wg-set__idx').click();
            logsEl(document).querySelector('.wg-set__delete').click();
            await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal')).not.toBeNull());
            return document.querySelector('.mt-confirm-modal');
        };
        const updates = (window) => window.apiCall.mock.calls.filter((c) => c[0] === '/api/workout/sessions/logs/update');

        it('lives only behind the set number, on the RPE line', async () => {
            const { window, document } = env;
            await openSession(window, [threeSets()]);
            expect(logsEl(document).querySelector('.wg-set__delete')).toBeNull();
            setRows(document)[1].querySelector('.wg-set__idx').click();
            const lines = logsEl(document).querySelectorAll('.wg-set__more');
            expect(lines.length).toBe(2);
            expect(lines[1].querySelector('[aria-label="Raise RPE"]')).not.toBeNull();
            const del = lines[1].querySelector('.wg-set__delete');
            expect(del.classList.contains('wg-btn--danger-ghost')).toBe(true);
            expect(del.textContent).toBe('Delete set');
        });

        it('a done set: confirm names it, Delete removes it, later sets move up, saved at once', async () => {
            const { window, document } = env;
            await openSession(window, [threeSets()], undefined,
                (endpoint) => (endpoint.includes('/logs/update') ? { ok: true } : undefined));
            const dialog = await openDelete(document, 1);
            expect(dialog.querySelector('.mt-confirm-modal__title').textContent).toBe('Delete set 2?');
            expect(dialog.textContent).toContain('Bench · 62.5 kg × 7, done. Sets after it move up.');
            dialog.querySelector('.mt-confirm-modal__confirm').click();

            await vi.waitFor(() => expect(updates(window)).toHaveLength(1));
            expect(updates(window)[0][2]).toMatchObject({ id: 1, sets_completed: 2, reps_completed: 8, weight_kg: 65 });
            expect(updates(window)[0][2].sets.map((s) => [s.set_index, s.weight_kg])).toEqual([[0, 60], [1, 65]]);
            const rows = setRows(document);
            expect(rows).toHaveLength(2);
            expect(rows.every((r) => r.classList.contains('wg-set--done'))).toBe(true);
            expect(rows[1].querySelector('.wg-set__idx').textContent).toBe('2');
            expect(logsEl(document).querySelector('.wg-set__more')).toBeNull();
            await window.closeWorkoutSessionModal(); // drains the in-flight save
        });

        it('projects History before the write, and Minimise while it is pending still writes the deletion', async () => {
            const { window, document } = env;
            // 2 × 8 × 60 = 960 → deleting one set leaves 1 × 8 × 60 = 480.
            const map = new Map([['workout_history', { sessions: [
                { session: { id: 77, status: 'in_progress' }, exercises_count: 1, exercises_completed: 1, total_volume: 960 },
            ] }]]);
            window.MedTrackerDB = { ...(window.MedTrackerDB || {}), ApiCache: {
                async get(k) { return map.has(k) ? map.get(k) : null; },
                async set(k, v) { map.set(k, v); },
                async clear(k) { map.delete(k); },
                async keys() { return [...map.keys()]; },
            } };
            let volumeAtWrite;
            await openSession(window, [logFixture({ sets_completed: 2, sets: [
                { set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 8, set_type: 'normal' },
            ] })], undefined, (endpoint) => {
                if (!endpoint.includes('/logs/update')) return undefined;
                volumeAtWrite = map.get('workout_history').sessions[0].total_volume;
                return { ok: true };
            });
            let release;
            const real = window.DataStore.applyOptimistic.bind(window.DataStore);
            window.DataStore.applyOptimistic = (...args) => new Promise((r) => { release = () => r(real(...args)); });
            const dialog = await openDelete(document, 1);
            dialog.querySelector('.mt-confirm-modal__confirm').click();
            await vi.waitFor(() => expect(release).toBeTypeOf('function'));
            expect(updates(window)).toHaveLength(0); // the write waits for the projection

            const closing = window.closeWorkoutSessionModal();
            release();
            await closing;
            expect(updates(window)).toHaveLength(1);
            expect(updates(window)[0][2].sets).toHaveLength(1);
            expect(volumeAtWrite).toBe(480);
            const after = map.get('workout_history');
            if (after) expect(after.sessions[0].total_volume).toBe(480);
        });

        it('Cancel changes nothing', async () => {
            const { window, document } = env;
            await openSession(window, [threeSets()]);
            const dialog = await openDelete(document, 0);
            dialog.querySelector('.mt-confirm-modal__cancel').click();
            await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal')).toBeNull());
            expect(window.WorkoutSessionsState.logs[0].sets).toHaveLength(3);
            expect(setRows(document)).toHaveLength(3);
            expect(updates(window)).toHaveLength(0);
        });

        it('a pending set: the row count drops by one and nothing is written', async () => {
            const { window, document } = env;
            await openSession(window, [logFixture({ sets_completed: 1, _targetSets: 3 })]);
            window.WorkoutSessionsState.logs[0]._targetSets = 3;
            window.renderWorkoutSessionLogs(logsEl(document));
            expect(setRows(document)).toHaveLength(3);
            const dialog = await openDelete(document, 2);
            expect(dialog.querySelector('.mt-confirm-modal__title').textContent).toBe('Delete set 3?');
            expect(dialog.textContent).toContain('Bench · 60 kg × 8. Sets after it move up.');
            dialog.querySelector('.mt-confirm-modal__confirm').click();
            await vi.waitFor(() => expect(setRows(document)).toHaveLength(2));
            expect(window.WorkoutSessionsState.logs[0].sets).toHaveLength(1);
            expect(updates(window)).toHaveLength(0);
        });

        it('an empty pending row (cells "—") is named without numbers', async () => {
            const { window, document } = env;
            await openSession(window, [logFixture({ status: '', source: 'library', sets_completed: 0,
                reps_completed: 0, weight_kg: 0, exercise_name: 'Band press' })]);
            const dialog = await openDelete(document, 0);
            expect(dialog.textContent).toContain('Band press. Sets after it move up.');
            dialog.querySelector('.mt-confirm-modal__cancel').click();
        });

        it('the only set: the exercise stays with one empty pending set; History drops it optimistically', async () => {
            const { window, document } = env;
            const map = new Map([['workout_history', { sessions: [
                { session: { id: 77, status: 'in_progress' }, exercises_count: 1, exercises_completed: 1, total_volume: 480 },
            ] }]]);
            window.MedTrackerDB = { ...(window.MedTrackerDB || {}), ApiCache: {
                async get(k) { return map.has(k) ? map.get(k) : null; },
                async set(k, v) { map.set(k, v); },
                async clear(k) { map.delete(k); },
                async keys() { return [...map.keys()]; },
            } };
            const save = { resolve: null };
            await openSession(window, [logFixture({ sets_completed: 1, sets: [{ set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' }] })],
                undefined, (endpoint) => (endpoint.includes('/logs/update')
                    ? new Promise((r) => { save.resolve = r; }) : undefined));
            const dialog = await openDelete(document, 0);
            dialog.querySelector('.mt-confirm-modal__confirm').click();

            await vi.waitFor(() => expect(save.resolve).not.toBeNull());
            // Projected before the write resolves.
            expect(map.get('workout_history').sessions[0]).toMatchObject({ exercises_completed: 0, total_volume: 0 });
            expect(updates(window)[0][2]).toMatchObject({ id: 1, sets_completed: 0, sets: [] });
            save.resolve({ ok: true });

            const rows = setRows(document);
            expect(rows).toHaveLength(1);
            expect(rows[0].classList.contains('wg-set--done')).toBe(false);
            expect(window.WorkoutSessionsState.logs[0].status).toBe('');
            await window.closeWorkoutSessionModal(); // drains the in-flight save
        });
    });

    it('the rest timer counts down, extends by 30s, can be skipped and clears itself at zero', async () => {
        const { window, document } = env;
        // Fake timers before the open: the session's 1s tick is created there.
        const vibrate = vi.fn();
        Object.defineProperty(window.navigator, 'vibrate', { configurable: true, value: vibrate });
        vi.useFakeTimers();
        await openSession(window, [logFixture({ sets_completed: 1 })]);

        document.querySelector('.wg-workouts-session-exercise__add-set').click();
        setRows(document)[1].querySelector('.wg-set__done').click();
        const rest = document.getElementById('workout-session-rest');
        expect(rest.querySelector('.wg-rest__time').textContent).toBe('1:30');

        await vi.advanceTimersByTimeAsync(10000);
        expect(rest.querySelector('.wg-rest__time').textContent).toBe('1:20');
        rest.querySelector('.wg-rest__plus').click();
        expect(rest.querySelector('.wg-rest__time').textContent).toBe('1:50');

        rest.querySelector('.wg-rest__skip').click();
        expect(rest.hidden).toBe(true);
        expect(vibrate).not.toHaveBeenCalled(); // skip is user-driven

        setRows(document)[1].querySelector('.wg-set__done').click(); // undo
        setRows(document)[1].querySelector('.wg-set__done').click(); // done again → new rest
        expect(rest.hidden).toBe(false);
        await vi.advanceTimersByTimeAsync(91000);
        expect(rest.hidden).toBe(true);
        expect(vibrate).toHaveBeenCalledTimes(1);
        expect(vibrate).toHaveBeenCalledWith(200);
    });

    it('asks the service worker for a notification when rest ends while the page is hidden', async () => {
        const { window, document } = env;
        const showNotification = vi.fn(async () => {});
        Object.defineProperty(window.navigator, 'serviceWorker', {
            configurable: true,
            value: { ready: Promise.resolve({ showNotification }) }
        });
        const vibrate = vi.fn();
        Object.defineProperty(window.navigator, 'vibrate', { configurable: true, value: vibrate });
        vi.useFakeTimers();
        await openSession(window, [logFixture({ sets_completed: 1 })]);
        document.querySelector('.wg-workouts-session-exercise__add-set').click();
        setRows(document)[1].querySelector('.wg-set__done').click();

        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        await vi.advanceTimersByTimeAsync(91000);
        expect(vibrate).not.toHaveBeenCalled();
        expect(showNotification).toHaveBeenCalledWith('Rest over', expect.objectContaining({ tag: 'workout-rest' }));
    });

    it('a finished session does not start the rest timer', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ sets_completed: 1 })], { status: 'completed' });
        document.querySelector('.wg-workouts-session-exercise__add-set').click();
        setRows(document)[1].querySelector('.wg-set__done').click();
        expect(document.getElementById('workout-session-rest').hidden).toBe(true);
    });

    it('tapping the progress bar opens the overview: every exercise, an Add exercise last row and the gym slot', async () => {
        const { window, document } = env;
        await openSession(window, [
            logFixture({ exercise_name: 'Bench' }),
            logFixture({ id: 2, exercise_name: 'Row', sets_completed: 2 })
        ]);

        document.getElementById('workout-session-prog').click();
        const rows = logsEl(document).querySelectorAll('.wg-session-overview__row');
        expect(rows.length).toBe(2);
        expect(rows[0].querySelector('.wg-row__title').textContent).toBe('Bench');
        expect(rows[0].querySelector('.wg-row__meta').textContent).toContain('3 of 3 sets');
        expect(rows[1].querySelector('.wg-row__meta').textContent).toContain('2 of 2 sets');
        // Kit WA2: Add exercise is the list's last row; the footer has no plus / nav.
        const list = rows[0].parentElement;
        expect(list.lastElementChild.id).toBe('workout-session-add-row');
        expect(list.lastElementChild.textContent).toBe('Add exercise');
        expect(document.getElementById('workout-session-add-btn').hidden).toBe(true);
        expect(document.getElementById('workout-session-actions').hidden).toBe(true);
        expect(document.getElementById('workout-session-gym')).not.toBeNull();
        // A running session has no status row (Finish changes it).
        expect(document.getElementById('workout-session-status-row')).toBeNull();

        rows[1].click();
        expect(logsEl(document).querySelector('.wg-ex__name').textContent).toBe('Row');
    });

    it('the overview Add exercise row and the footer plus open the add-exercise dialog', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()]);
        const dialog = document.getElementById('workout-add-exercise-to-session-modal');

        document.getElementById('workout-session-add-btn').click();
        await vi.waitFor(() => expect(dialog.classList.contains('hidden')).toBe(false));
        window.closeAddExerciseToSessionModal();
        await vi.waitFor(() => expect(dialog.classList.contains('hidden')).toBe(true));

        document.getElementById('workout-session-prog').click();
        document.getElementById('workout-session-add-row').click();
        await vi.waitFor(() => expect(dialog.classList.contains('hidden')).toBe(false));
    });

    it('a finished session changes its status from the overview', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()], { status: 'completed' });
        document.getElementById('workout-session-prog').click();

        document.getElementById('workout-session-status-row').click();
        await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal__choice')).not.toBeNull());
        const choices = Array.from(document.querySelectorAll('.mt-confirm-modal__choice'));
        // No way back to In Progress from a finished session (no Finish path here).
        expect(choices.some((b) => b.textContent.includes('In Progress'))).toBe(false);
        choices.find((b) => b.textContent.includes('Skipped')).click();
        await vi.waitFor(() => expect(window.WorkoutSessionsState.targetStatus).toBe('skipped'));
        expect(document.getElementById('workout-session-modal-status').textContent).toBe('Skipped');
        // The row stays, so the pick can be reverted.
        expect(document.getElementById('workout-session-status-row')).not.toBeNull();
    });

    // med-t5s6 (kit W1): Finish sits in the top bar's right slot, far from
    // Next. Kit WA1 (med-okwf.2): footer = Add exercise plus, save line, then
    // Prev / Next as two equal labelled buttons.
    it('puts Finish in the top bar and Add exercise, save, Prev / Next in the footer while running', async () => {
        const { window, document } = env;
        await openSession(window, [
            logFixture(),
            logFixture({ id: 2, exercise_name: 'Overhead' })
        ]);

        const finishBtn = document.getElementById('workout-session-finish-btn');
        expect(finishBtn.closest('.wg-session-top')).not.toBeNull();
        expect(finishBtn.closest('.wg-session-foot')).toBeNull();
        expect(finishBtn.classList.contains('wg-btn--primary')).toBe(true);
        expect(finishBtn.classList.contains('wg-btn--sm')).toBe(false);
        expect(finishBtn.textContent).toBe('Finish');

        const foot = document.querySelector('#workout-session-modal .wg-session-foot');
        expect(Array.from(foot.children).map((el) => el.id)).toEqual([
            'workout-session-add-btn', 'workout-session-autosave-status', 'workout-session-actions'
        ]);
        const add = document.getElementById('workout-session-add-btn');
        expect(add.hidden).toBe(false);
        expect(add.getAttribute('aria-label')).toBe('Add exercise');
        const nav = document.getElementById('workout-session-actions');
        expect(nav.hidden).toBe(false);
        expect(nav.classList.contains('wg-session-foot__nav')).toBe(true);
        const [prev, next] = Array.from(nav.children);
        expect(prev.classList.contains('wg-workouts-session-actions__prev')).toBe(true);
        expect(prev.textContent).toBe('Prev');
        expect(prev.disabled).toBe(true);
        expect(next.classList.contains('wg-workouts-session-actions__next')).toBe(true);
        expect(next.textContent).toBe('Next');
        // Equal weight: same plain button style, neither ghost nor small.
        for (const b of [prev, next]) {
            expect(b.classList.contains('wg-btn--sm')).toBe(false);
            expect(b.classList.contains('wg-btn--ghost')).toBe(false);
        }
    });

    it('shows the footer from one exercise up: plus, disabled Prev, Next to the add step', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()]);
        expect(document.getElementById('workout-session-add-btn').hidden).toBe(false);
        const nav = document.getElementById('workout-session-actions');
        expect(nav.hidden).toBe(false);
        expect(Array.from(nav.children).map((b) => b.disabled)).toEqual([true, false]);
        expect(document.getElementById('workout-session-finish-btn').closest('.wg-session-top')).not.toBeNull();
    });

    // bd med-4ca: a finished workout must not offer Finish anywhere.
    it('omits Finish on a completed or skipped session and shows the status chip', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()], { status: 'completed' });
        expect(document.getElementById('workout-session-finish-btn')).toBeNull();
        expect(document.getElementById('workout-session-modal-status').textContent).toBe('Completed');
        await window.closeWorkoutSessionModal();
        await openSession(window, [logFixture()], { status: 'skipped' });
        expect(document.getElementById('workout-session-finish-btn')).toBeNull();
        expect(document.getElementById('workout-session-modal-status').textContent).toBe('Skipped');
    });

    it('Finish opens a dialog listing unlogged sets and a summary; Keep going saves nothing', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture({ sets_completed: 2 })], { variant_id: 5, exercise_snapshot: [
            { exercise_id: 10, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_weight_kg: 60 },
            { exercise_id: 20, exercise_name: 'Fly', target_sets: 2, target_reps_min: 12, target_weight_kg: 15 }
        ] });

        document.getElementById('workout-session-finish-btn').click();
        await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal')).not.toBeNull());
        const dialog = document.querySelector('.mt-confirm-modal');
        expect(dialog.classList.contains('wg-dialog')).toBe(true);
        expect(dialog.querySelector('.mt-confirm-modal__title').textContent).toBe('Finish workout?');
        expect(dialog.textContent).toContain('Sets left: 3, across Bench and Fly');
        const stats = Array.from(dialog.querySelectorAll('.wg-stat__value')).map((s) => s.textContent);
        expect(stats[1]).toBe('2');
        expect(stats[2]).toBe('960 kg');
        const confirm = dialog.querySelector('.mt-confirm-modal__confirm');
        expect(confirm.classList.contains('wg-btn--primary')).toBe(true);
        expect(confirm.textContent).toBe('Finish');

        dialog.querySelector('.mt-confirm-modal__cancel').click();
        await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal')).toBeNull());
        expect(window.apiCall).not.toHaveBeenCalledWith('/api/workout/sessions/status?id=77', 'PUT', expect.anything(), expect.anything());
        expect(window.WorkoutSessionsState.data).not.toBeNull();
    });

    // bd med-mgvo: offline, Finish must stay live and write status=completed.
    it('Finish stays enabled offline and still completes the session', async () => {
        const { window, document } = env;
        window.eval(readFileSync(new URL('../sync.js', import.meta.url), 'utf8'));
        await openSession(window, [logFixture()]);

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        window.SyncManager.handleOffline();
        expect(logSpy).toHaveBeenCalledWith('[Sync WARN] Network: gone offline');

        const finishBtn = document.getElementById('workout-session-finish-btn');
        expect(finishBtn.disabled).toBe(false);
        expect(finishBtn.hasAttribute('data-offline-disabled')).toBe(false);

        finishBtn.click();
        await vi.waitFor(() => expect(document.querySelector('.mt-confirm-modal__confirm')).not.toBeNull());
        expect(document.querySelector('.mt-confirm-modal').textContent).toContain('All sets logged');
        document.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(() => expect(window.WorkoutSessionsState.data).toBeNull());
        expect(window.apiCall).toHaveBeenCalledWith(
            '/api/workout/sessions/status?id=77', 'PUT', { status: 'completed' }, expect.anything());
        expect(document.getElementById('workout-session-modal').classList.contains('hidden')).toBe(true);
    });

    // med-laj4: closing a running workout with saved sets nudges (never
    // blocks) — a forgotten Finish is otherwise silent.
    it('nudges on close while in_progress with logged sets, without blocking', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()]);
        window.safeToast = vi.fn();

        await window.closeWorkoutSessionModal();

        expect(window.safeToast).toHaveBeenCalledWith(expect.stringContaining('unfinished'), 'info');
        expect(window.WorkoutSessionsState.data).toBeNull();
        expect(document.getElementById('workout-session-modal').classList.contains('hidden')).toBe(true);
    });

    it('does not nudge on close for a completed session or one with no logged sets', async () => {
        const { window } = env;
        window.safeToast = vi.fn();
        await openSession(window, [logFixture()], { status: 'completed' });
        await window.closeWorkoutSessionModal();
        await openSession(window, []);
        await window.closeWorkoutSessionModal();
        expect(window.safeToast).not.toHaveBeenCalled();
    });

    it('the exercise header carries an icon delete control', async () => {
        const { window, document } = env;
        await openSession(window, [logFixture()]);

        const deleteBtn = logsEl(document).querySelector('.wg-workouts-session-exercise__delete');
        expect(deleteBtn).not.toBeNull();
        expect(deleteBtn.classList.contains('wg-btn--icon')).toBe(true);
        expect(deleteBtn.querySelector('svg')).not.toBeNull();
        expect(deleteBtn.getAttribute('aria-label')).toBe('Remove exercise');
    });

    // Swipe between exercises (med-gvp5): one box per exercise, then "What's
    // next?", in a native scroll-snap strip.
    describe('the exercise strip (med-gvp5)', () => {
        const W = 400;
        const strip = () => env.document.querySelector('#workout-session-logs > .wg-session-strip');
        const boxes = () => Array.from(strip().children);
        const names = () => boxes().map((b) => (b.querySelector('.wg-ex__name') || {}).textContent ?? null);
        const live = () => boxes().map((b, i) => (b.hasAttribute('inert') ? -1 : i)).filter((i) => i >= 0);
        const foot = (dir) => env.document.querySelector(`.wg-workouts-session-actions__${dir}`);
        const view = () => ({ at: strip().scrollLeft / W, names: names(), live: live() });
        const three = () => [
            logFixture({ exercise_name: 'Bench' }),
            logFixture({ id: 2, exercise_id: 11, exercise_name: 'Overhead' }),
            logFixture({ id: 3, exercise_id: 12, exercise_name: 'Row' }),
        ];

        // Mirrors the CSSOM View contract the strip reads (offsetLeft of a flex
        // item in its positioned scroller, clientWidth 0 while an ancestor is
        // display:none): jsdom has no layout and answers 0 everywhere. It can't
        // show where an engine lands a flick, that scrollLeft clamps, or that a
        // scroller moves under a finger: FlowQAWorkoutSwipeTests and
        // android/qa/scenarios/workout-swipe.mjs prove that part on devices.
        function fakeLayout(window) {
            const shown = (el) => !window.document.getElementById('workout-session-modal').classList.contains('hidden') && el.isConnected;
            Object.defineProperty(window.HTMLElement.prototype, 'offsetLeft', { configurable: true, get() {
                return this.classList.contains('wg-session-strip__box') && shown(this) ? Array.from(this.parentNode.children).indexOf(this) * W : 0;
            } });
            Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get() {
                return this.classList.contains('wg-session-strip') && shown(this) ? W : 0;
            } });
            Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get() {
                return this.classList.contains('wg-session-strip__box') && shown(this) ? W : 0;
            } });
        }

        beforeEach(() => fakeLayout(env.window));

        // What the engine reports while the strip moves: the new scrollLeft,
        // then a scroll event (CSSOM View "scroll"); at rest a scrollend, which
        // WebView 113 and older iPhones never send.
        // The page's clock stands still but for the test: each movement comes 1 s
        // after all before it, `tap` counts from it.
        let clock;
        let movedAt;
        const stamped = (event, at) => Object.defineProperty(event, 'timeStamp', { value: at });
        beforeEach(() => {
            clock = movedAt = 100_000;
            env.window.performance.now = () => clock;
        });
        const scrolled = () => {
            movedAt = clock += 1000;
            strip().dispatchEvent(stamped(new env.window.Event('scroll'), movedAt));
        };
        const dragTo = (pos) => {
            strip().scrollLeft = pos * W;
            scrolled();
        };
        // Touch Events: `touches` holds the fingers still on the screen, `changedTouches`
        // the one that came down or went up, known by its identifier.
        const touch = (type, id, down, target = strip()) => {
            const fingers = (ids) => ids.map((identifier) => ({ identifier, clientX: 0, clientY: 0 }));
            target.dispatchEvent(Object.assign(new env.window.Event(type, { bubbles: true }), { touches: fingers(down), changedTouches: fingers([id]) }));
        };
        const swipeTo = (k) => {
            dragTo((strip().scrollLeft / W + k) / 2);
            dragTo(k);
            strip().dispatchEvent(new env.window.Event('scrollend'));
        };

        it('a settle does what Next / Prev do, down to "What’s next?", and leaves one card', async () => {
            const { window, document } = env;
            await openSession(window, three());
            expect(view()).toEqual({ at: 0, names: ['Bench', null, null, null], live: [0] });

            const seen = [];
            const look = () => seen.push({
                ...view(), current: window.WorkoutSessionsState.ui.current, addStep: !!window.WorkoutSessionsState.ui.addStep,
                now: Array.from(document.querySelectorAll('#workout-session-prog .wg-session-prog__seg')).map((s) => s.className),
                foot: [foot('prev').disabled, foot('next').disabled, document.getElementById('workout-session-add-btn').hidden],
            });
            for (const k of [1, 2, 3, 2, 1, 0]) { swipeTo(k); look(); }
            const bySwipe = seen.splice(0);
            for (const dir of ['next', 'next', 'next', 'prev', 'prev', 'prev']) { foot(dir).click(); look(); }
            expect(bySwipe).toEqual(seen);
            expect(bySwipe.map((s) => s.names.filter(Boolean))).toEqual([['Overhead'], ['Row'], ['What’s next?'], ['Row'], ['Overhead'], ['Bench']]);
            expect(bySwipe.map((s) => [s.at, s.live])).toEqual([1, 2, 3, 2, 1, 0].map((k) => [k, [k]]));
            // The ends: nothing before the first, nothing after "What's next?".
            expect(bySwipe.map((s) => s.foot)).toEqual([
                [false, false, false], [false, false, false], [false, true, true], [false, false, false], [false, false, false], [true, false, false]]);
        });

        it('one card at rest after a tick and after a drag that comes back; an empty session is one box', async () => {
            const { window } = env;
            await openSession(window, three());
            setRows(env.document)[0].querySelector('.wg-set__done').click();
            expect(view()).toEqual({ at: 0, names: ['Bench', null, null, null], live: [0] });
            dragTo(0.4);
            expect(names()).toEqual(['Bench', 'Overhead', null, null]);
            swipeTo(0);
            expect(view()).toEqual({ at: 0, names: ['Bench', null, null, null], live: [0] });

            await openSession(window, []);
            expect(view()).toEqual({ at: 0, names: ['What’s next?'], live: [0] });
        });

        it('a drag fills the neighbours, inert, and leaves the current card alone; only their history is read', async () => {
            const { window } = env;
            await openSession(window, three());
            await new Promise((r) => setTimeout(r, 0));
            const card = boxes()[0].firstChild;
            const before = window.apiCall.mock.calls.length;
            dragTo(0.2);
            expect(names()).toEqual(['Bench', 'Overhead', null, null]);
            expect(live()).toEqual([0]);
            expect(boxes()[0].firstChild).toBe(card);
            expect(boxes()[1].querySelector('#exercise-log-1 .wg-set__done')).not.toBeNull();
            await new Promise((r) => setTimeout(r, 0));
            const calls = window.apiCall.mock.calls.slice(before).map((c) => c[0]);
            expect(calls.some((c) => c.startsWith('/api/workout/exercises/history?name=Overhead'))).toBe(true);
            expect(calls.some((c) => c.includes('weight-check'))).toBe(false);
            swipeTo(1);
            dragTo(1.2);
            expect(names()).toEqual(['Bench', 'Overhead', 'Row', null]);
            expect(live()).toEqual([1]);
        });

        it('two flicks in a row land two exercises on, also from the last but one to "What’s next?"', async () => {
            const { window } = env;
            await openSession(window, three());
            // The second flick starts before the first one settled: no scrollend at box 1.
            dragTo(0.6);
            dragTo(1);
            dragTo(1.5);
            expect(names()).toEqual(['Bench', 'Overhead', 'Row', null]);
            swipeTo(2);
            expect(view()).toEqual({ at: 2, names: [null, null, 'Row', null], live: [2] });

            foot('prev').click();
            dragTo(2);
            swipeTo(3);
            expect(window.WorkoutSessionsState.ui.current).toBe(2);
            foot('prev').click();
            expect(names()).toEqual([null, null, 'Row', null]);
        });

        it('three ticked sets, a changed draft and a running rest: Next and a swipe leave the same payload and rest bar', async () => {
            const route = async (move) => {
                const { window, document } = env;
                vi.useFakeTimers();
                await openSession(window, [], { variant_id: 5, exercise_snapshot: [
                    { exercise_id: 20, exercise_name: 'Fly', target_sets: 4, target_reps_min: 12, target_weight_kg: 15 },
                    { exercise_id: 21, exercise_name: 'Dip', target_sets: 2, target_reps_min: 8, target_weight_kg: 0 },
                ] }, (endpoint) => (endpoint.includes('/logs/create') ? { id: 501 } : undefined));
                for (let i = 0; i < 3; i++) setRows(document)[i].querySelector('.wg-set__done').click();
                setRows(document)[3].querySelectorAll('.wg-set__adjust button')[1].click(); // +2.5 kg on the draft
                move();
                expect(names()).toEqual([null, 'Dip', null]);
                const rest = document.getElementById('workout-session-rest');
                const bar = [rest.hidden, rest.querySelector('.wg-rest__time').textContent];
                await vi.advanceTimersByTimeAsync(900);
                const writes = window.apiCall.mock.calls.filter((c) => c[1] === 'POST').map((c) => c.slice(0, 3));
                foot('prev').click();
                const draft = setRows(document)[3].querySelector('.wg-set__cell').firstChild.textContent;
                return JSON.parse(JSON.stringify({ bar, writes, draft }));
            };
            const byNext = await route(() => foot('next').click());
            expect(byNext.writes[0][2].sets.length).toBe(3);
            expect(byNext.draft).toBe('17.5');
            expect(byNext.bar[0]).toBe(false);

            vi.useRealTimers();
            env.cleanup();
            env = loadFrontendEnv({ withWorkout: true });
            fakeLayout(env.window);
            expect(await route(() => swipeTo(1))).toEqual(byNext);
        });

        it('Notes typed before a swipe are saved once, on their own exercise', async () => {
            const { window } = env;
            await openSession(window, three());
            swipeTo(1);
            const save = vi.spyOn(window, 'updateLocalLog');
            const input = boxes()[1].querySelector('.wg-workouts-session-exercise__field--notes input');
            input.focus();
            input.value = 'slow negatives';
            // A browser fires change when a typed-in field loses focus (HTML
            // "commit"); jsdom knows no typing, so the blur is answered here.
            input.addEventListener('blur', () => input.dispatchEvent(new window.Event('change', { bubbles: true })), { once: true });
            swipeTo(2);
            expect(save.mock.calls).toEqual([[1, 'notes', 'slow negatives']]);
            swipeTo(1);
            expect(boxes()[1].querySelector('.wg-workouts-session-exercise__field--notes input').value).toBe('slow negatives');
            expect(window.WorkoutSessionsState.logs.map((l) => l.notes)).toEqual(['', 'slow negatives', '']);
        });

        it('history landing mid-drag fills in the numbers without moving the strip', async () => {
            const { window } = env;
            const land = {};
            await openSession(window, three().map((l) => ({ ...l, sets_completed: 0, status: '' })), null, (endpoint) => {
                const name = new URL(endpoint, 'http://x').searchParams.get('name');
                if (!endpoint.startsWith('/api/workout/exercises/history')) return undefined;
                return new Promise((r) => { land[name] = () => r([{ date: '2026-04-19', session_id: 70, sets: [{ weight_kg: 62.5, reps: 6 }] }]); });
            });
            dragTo(0.4);
            await vi.waitFor(() => expect(Object.keys(land)).toEqual(['Bench', 'Overhead']));
            land.Bench();
            land.Overhead();
            await vi.waitFor(() => [0, 1].forEach((i) => expect(boxes()[i].querySelector('.wg-set__cell').textContent).toContain('62.5')));
            expect(strip().scrollLeft).toBe(0.4 * W);
            expect(live()).toEqual([0]);
            const shown = boxes()[1].querySelector('.wg-set').textContent;
            swipeTo(1);
            expect(boxes()[1].querySelector('.wg-set').textContent).toBe(shown);
        });

        it('an exercise added or removed puts the strip on the new current one; a late scrollend steps nowhere', async () => {
            const { window, document } = env;
            const logs = three().slice(0, 2);
            await openSession(window, logs, null, (endpoint, method, body) => {
                if (endpoint.startsWith('/api/workout/sessions/suggest-next?')) return [{ id: 12, name: 'Face pull' }];
                if (endpoint === '/api/workout/sessions/logs/create') {
                    logs.push(logFixture({ id: 9, exercise_id: 12, exercise_name: body.exercise_name, status: '', sets_completed: 0 }));
                    return { id: 9 };
                }
                return endpoint.includes('/logs/delete') ? { ok: true } : undefined;
            });
            swipeTo(1);
            swipeTo(2);
            const row = await vi.waitFor(() => {
                const r = document.querySelector('#workout-session-addstep .wg-row');
                expect(r).not.toBeNull();
                return r;
            });
            row.click();
            await vi.waitFor(() => expect(names()).toEqual([null, null, 'Face pull', null]));
            await vi.waitFor(() => expect(logs.length).toBe(3));
            expect(strip().scrollLeft).toBe(2 * W);
            strip().dispatchEvent(new window.Event('scrollend'));
            expect(view()).toEqual({ at: 2, names: [null, null, 'Face pull', null], live: [2] });

            swipeTo(1);
            window.safeConfirm = vi.fn(async (_msg, done) => done(true));
            dragTo(1.3);
            await window.deleteExerciseLog(1);
            expect(view()).toEqual({ at: 1, names: [null, 'Face pull', null], live: [1] });
            strip().dispatchEvent(new window.Event('scrollend'));
            expect(view()).toEqual({ at: 1, names: [null, 'Face pull', null], live: [1] });
        });

        it('the overview has no strip and no steps; closing it returns to the exercise', async () => {
            const { window, document } = env;
            await openSession(window, three());
            swipeTo(1);
            const old = strip();
            window.toggleWorkoutSessionOverview(true);
            expect(strip()).toBeNull();
            old.dispatchEvent(new window.Event('scrollend'));
            window._goToSessionBox(2);
            expect(window.WorkoutSessionsState.ui).toMatchObject({ overview: true, current: 1 });
            window.toggleWorkoutSessionOverview(false);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
            expect(document.getElementById('workout-session-actions').hidden).toBe(false);
        });

        it('without scrollend it settles once the strip is quiet on a box, never between two', async () => {
            const { window } = env;
            await openSession(window, three());
            vi.useFakeTimers();
            touch('touchstart', 0, [0]);
            dragTo(0.5);
            await vi.advanceTimersByTimeAsync(5000); // a finger holding still
            expect(window.WorkoutSessionsState.ui.current).toBe(0);
            expect(names()).toEqual(['Bench', 'Overhead', null, null]);
            touch('touchend', 0, []);
            dragTo(0.9);
            dragTo(1);
            expect(window.WorkoutSessionsState.ui.current).toBe(0);
            await vi.advanceTimersByTimeAsync(150);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
        });

        // Mirrors Chromium 113 (no scrollend): a vertical scroll that starts during
        // the snap animation ends it, and the strip rests between two boxes. Touch
        // Events: `touches` holds the fingers still on the screen. That the engine
        // really stops there only a real one shows (android/qa workout-swipe).
        it('left between two exercises with no finger down, it goes to the nearest like a settle, once', async () => {
            const { window } = env;
            await openSession(window, three());
            vi.useFakeTimers();
            delete window.onscrollend; // jsdom has it, 113 doesn't
            expect('onscrollend' in window).toBe(false);
            const step = vi.spyOn(window, '_goToSessionBox');
            const rest = async (pos) => {
                touch('touchstart', 0, [0]);
                dragTo(pos);
                await vi.advanceTimersByTimeAsync(5000);
                touch('touchstart', 1, [0, 1]);
                touch('touchend', 1, [0]); // one finger is still down
                await vi.advanceTimersByTimeAsync(5000);
                expect(strip().scrollLeft).toBe(pos * W);
                touch('touchend', 0, []);
                dragTo(pos + 0.01); // still moving
                await vi.advanceTimersByTimeAsync(90);
                expect(strip().scrollLeft).toBe((pos + 0.01) * W);
                await vi.advanceTimersByTimeAsync(5000);
            };
            await rest(0.6);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
            expect(step.mock.calls).toEqual([[1]]);
            await rest(1.3);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
            expect(step).toHaveBeenCalledTimes(1);

            window.onscrollend = null; // an engine with scrollend finishes its own snap: it gets the time
            touch('touchstart', 0, [0]);
            dragTo(1.6);
            touch('touchend', 0, []);
            await vi.advanceTimersByTimeAsync(500);
            expect(strip().scrollLeft).toBe(1.6 * W);
            await vi.advanceTimersByTimeAsync(5000);
            expect([view().at, live()]).toEqual([2, [2]]);
        });

        // Chromium 113 and 141 with a second finger on the header or the footer during
        // a swipe: the engine's own snap never comes, and the page stood between two
        // exercises until the next swipe (bd med-5ot3).
        it.each([['with', null], ['without', undefined]])('a second finger elsewhere on the page never leaves it between two exercises (%s scrollend)', async (_, scrollend) => {
            const { window, document } = env;
            await openSession(window, three());
            vi.useFakeTimers();
            if (scrollend === undefined) delete window.onscrollend;
            const header = document.getElementById('workout-session-prog');
            touch('touchstart', 0, [0]);
            dragTo(0.3);
            touch('touchstart', 1, [0, 1], header);
            dragTo(0.6);
            touch('touchend', 0, [1]); // the other one stays on the header
            await vi.advanceTimersByTimeAsync(3000);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
            touch('touchend', 1, [], header);

            // Both on the page: it stays under the one that is still down.
            touch('touchstart', 0, [0]);
            touch('touchstart', 1, [0, 1]);
            dragTo(1.4);
            touch('touchend', 0, [1]);
            await vi.advanceTimersByTimeAsync(3000);
            expect(view().at).toBe(1.4);
            touch('touchend', 1, []);
            await vi.advanceTimersByTimeAsync(3000);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
        });

        // What is entered next belongs to the exercise on the screen (bd med-5ot3).
        it('after a second finger, a Close during the slide and a Next while held, a weight and a tick are stored for the exercise shown', async () => {
            const { window, document } = env;
            const ids = { Bench: 1, Overhead: 2, Row: 3 };
            const saves = [];
            const open = () => openSession(window, three().map((l) => ({ ...l, sets_completed: 1, sets: [{ set_index: 0, weight_kg: 60, reps: 8, set_type: 'normal' }] })), {
                variant_id: 5, exercise_snapshot: three().map((l) => ({ exercise_id: l.exercise_id, exercise_name: l.exercise_name, target_sets: 2, target_reps_min: 8, target_weight_kg: 60 })),
            }, (endpoint, _, body) => {
                if (!endpoint.includes('/logs/update')) return undefined;
                saves.push(body);
                return { ok: true };
            });
            const faults = {
                'second finger': () => {
                    touch('touchstart', 0, [0]);
                    dragTo(0.6);
                    touch('touchstart', 1, [0, 1], document.getElementById('workout-session-prog'));
                    touch('touchend', 0, [1]);
                },
                'closed during the slide': async () => {
                    touch('touchstart', 0, [0]);
                    dragTo(0.6);
                    touch('touchend', 0, []);
                    window.closeWorkoutSessionModal();
                    await vi.advanceTimersByTimeAsync(700);
                    await open();
                },
                'Next while held': () => {
                    touch('touchstart', 0, [0]);
                    dragTo(0.7);
                    foot('next').click();
                    touch('touchend', 0, []);
                    dragTo(1);
                },
            };
            vi.useFakeTimers();
            const shown = [];
            for (const [name, fault] of Object.entries(faults)) {
                await open();
                while (window._sessionBox() > 0) foot('prev').click();
                await fault();
                await vi.advanceTimersByTimeAsync(3000);
                saves.length = 0;
                const card = boxes()[strip().scrollLeft / W];
                const title = card.querySelector('.wg-ex__name').textContent;
                shown.push([name, title]);
                const next = card.querySelector('.wg-set:not(.wg-set--done)');
                Array.from(next.querySelectorAll('button')).find((b) => b.textContent.trim() === '+2.5').click();
                Array.from(card.querySelectorAll('.wg-set'))[1].querySelector('.wg-set__done').click();
                expect(await window.flushPendingAutosave(), name).toBe(true);
                expect(saves.filter((s) => (s.sets || []).length === 2).map((s) => [s.id ?? s.log_id, s.sets[1].weight_kg]), name).toEqual([[ids[title], 62.5]]);
                window.closeWorkoutSessionModal();
                await vi.advanceTimersByTimeAsync(700);
            }
            expect(shown).toEqual([['second finger', 'Overhead'], ['closed during the slide', 'Bench'], ['Next while held', 'Row']]);
        });

        it('Next and Prev go from the exercise in view, also while the page is between two', async () => {
            const { window } = env;
            await openSession(window, three());
            const after = async (current, pos, dir) => {
                while (window._sessionBox() < current) foot('next').click();
                while (window._sessionBox() > current) foot('prev').click();
                dragTo(pos);
                foot(dir).click();
                return [window._sessionBox(), view().at, live()];
            };
            expect(await after(1, 0.4, 'next')).toEqual([1, 1, [1]]); // was: the third, skipping one
            expect(await after(1, 0.6, 'next')).toEqual([2, 2, [2]]);
            expect(await after(0, 0.6, 'next')).toEqual([2, 2, [2]]);
            expect(await after(1, 1.6, 'prev')).toEqual([1, 1, [1]]);
            expect(await after(1, 1.4, 'prev')).toEqual([0, 0, [0]]);
            // The ends: a button is off only when nothing is on that side of the one in view.
            const off = () => [foot('prev').disabled, foot('next').disabled];
            expect(off()).toEqual([true, false]);
            expect(await after(0, 0.6, 'prev')).toEqual([0, 0, [0]]);
            dragTo(0.6);
            expect(off()).toEqual([false, false]);
            dragTo(0.4);
            expect(off()).toEqual([true, false]);
            swipeTo(3);
            expect(off()).toEqual([false, true]);
            expect(await after(3, 2.4, 'next')).toEqual([3, 3, [3]]);
            dragTo(2.4);
            expect(off()).toEqual([false, false]);
            swipeTo(3);
            expect(off()).toEqual([false, true]);
        });

        // The engine still snaps for the finger that held the page, back to where it was
        // (Chromium 124 and 141).
        it('Next pressed while a finger holds the page counts, also when the engine snaps back at the lift', async () => {
            const { window } = env;
            await openSession(window, three());
            vi.useFakeTimers();
            const later = (ms) => vi.advanceTimersByTimeAsync(ms);
            swipeTo(1);
            touch('touchstart', 0, [0]);
            dragTo(0.3);
            foot('next').click();
            await later(400);
            touch('touchend', 0, []);
            dragTo(0); // the engine's own snap
            strip().dispatchEvent(new window.Event('scrollend'));
            await later(400);
            expect([window._sessionBox(), view().at, live()]).toEqual([1, 1, [1]]);

            // A slow phone: the press's own scrollend comes after the lift, the snap back later still.
            touch('touchstart', 0, [0]);
            dragTo(1.7);
            foot('prev').click();
            touch('touchend', 0, []);
            strip().dispatchEvent(new window.Event('scrollend'));
            await later(200);
            dragTo(2);
            strip().dispatchEvent(new window.Event('scrollend'));
            await later(400);
            expect([window._sessionBox(), view().at, live()]).toEqual([1, 1, [1]]);

            // Next pressed again right after that lift counts on from there.
            touch('touchstart', 0, [0]);
            dragTo(0.3);
            foot('next').click();
            touch('touchend', 0, []);
            await later(50);
            foot('next').click();
            await later(900);
            expect([window._sessionBox(), view().at, live()]).toEqual([2, 2, [2]]);
            foot('prev').click();

            // A new finger ends that: its swipe goes where it goes.
            touch('touchstart', 0, [0]);
            dragTo(1.3);
            foot('prev').click();
            touch('touchend', 0, []);
            touch('touchstart', 1, [1]);
            dragTo(2);
            touch('touchend', 1, []);
            strip().dispatchEvent(new window.Event('scrollend'));
            await later(400);
            expect([window._sessionBox(), view().at, live()]).toEqual([2, 2, [2]]);
        });

        // Chromium 141 keeps a snap that is cut short when the strip leaves the screen,
        // and the next touch goes there (bd med-5ot3). Only its own end clears it, which
        // a real engine shows (android/qa workout-swipe).
        it('closed, or left for the overview, during the slide: the page waits for its end, a little; at rest it goes at once', async () => {
            const { window, document } = env;
            await openSession(window, three());
            vi.useFakeTimers();
            const modal = document.getElementById('workout-session-modal');
            const closed = () => modal.classList.contains('hidden');
            const later = (ms) => vi.advanceTimersByTimeAsync(ms);
            const end = () => { dragTo(2); strip().dispatchEvent(new window.Event('scrollend')); };
            const slide = () => { touch('touchstart', 0, [0]); dragTo(1.4); touch('touchend', 0, []); };
            const reopen = async () => { await window.showWorkoutSessionModal(77); return [view().at, live()]; };
            swipeTo(1);
            slide();
            window.closeWorkoutSessionModal();
            await later(50);
            expect(closed()).toBe(false);
            end();
            await later(0);
            expect(closed()).toBe(true);
            expect(await reopen()).toEqual([1, [1]]); // a session being closed keeps its exercise

            slide();
            window.closeWorkoutSessionModal();
            await later(610); // the end never comes
            expect(closed()).toBe(true);
            expect(await reopen()).toEqual([1, [1]]);

            window.closeWorkoutSessionModal();
            await later(0);
            expect(closed()).toBe(true);
            expect(await reopen()).toEqual([1, [1]]);

            slide();
            window.toggleWorkoutSessionOverview();
            await later(50);
            expect(strip()).not.toBeNull();
            end();
            await later(0);
            expect(strip()).toBeNull();
            window.toggleWorkoutSessionOverview();
            expect(view().at).toBe(2); // the exercise swiped to
        });

        // A tick at the end of a long card takes the ± away: spare room below keeps
        // the rows still. It belongs to that card, so it goes when the box is left,
        // reopened or gets another exercise.
        describe('the spare room after a tick at the scroll end (med-2npr)', () => {
            const ROOM = 'wg-session-strip__box--room';
            const roomy = () => boxes().map((b, i) => (b.classList.contains(ROOM) ? i : -1)).filter((i) => i >= 0);
            const frame = () => new Promise((r) => env.window.requestAnimationFrame(r));
            const tickLast = () => {
                const box = strip().querySelector('.wg-session-strip__box:not([inert])');
                // jsdom has no layout: the ± row is 44 px, the room 400, the rest scrolls 200.
                let top = 0;
                const max = () => 200 + (box.querySelector('.wg-set__adjust') ? 44 : 0) + (box.classList.contains(ROOM) ? 400 : 0);
                Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => (top = Math.min(top, max())), set: (v) => { top = v; } });
                box.scrollTop = 244;
                const card = box.firstChild;
                Array.from(box.querySelectorAll('.wg-set:not(.wg-set--done) .wg-set__done')).at(-1).click();
                expect(box.firstChild).not.toBe(card);
                return box;
            };
            const tickLastAgain = () => { env.window.addLocalSet(1); return tickLast(); };
            const openRoomy = async () => {
                await openSession(env.window, three());
                foot('next').click();
                const box = tickLastAgain();
                await frame();
                expect([roomy(), box.scrollTop]).toEqual([[1], 244]);
                return box;
            };

            it('stays while its exercise does: a re-render, a drag that springs back', async () => {
                const box = await openRoomy();
                env.window._rerenderSessionLogs();
                dragTo(1.3);
                expect(roomy()).toEqual([1]);
                swipeTo(1);
                expect([roomy(), box.scrollTop]).toEqual([[1], 244]);
            });

            it('goes with Next, also in the frame of the tick, and with a swipe', async () => {
                await openRoomy();
                foot('next').click();
                foot('prev').click();
                expect(roomy()).toEqual([]);

                tickLastAgain();
                foot('next').click(); // before the frame that would add it
                await frame();
                expect(roomy()).toEqual([]);

                foot('prev').click();
                tickLastAgain();
                await frame();
                expect(roomy()).toEqual([1]);
                swipeTo(0);
                expect(roomy()).toEqual([]);
            });

            it('goes with closing and reopening the workout', async () => {
                await openRoomy();
                await env.window.closeWorkoutSessionModal();
                await env.window.showWorkoutSessionModal(77);
                expect(env.window.WorkoutSessionsState.ui.current).toBe(1);
                expect(roomy()).toEqual([]);
            });

            it('is not passed on when its exercise is removed', async () => {
                const { window } = env;
                await openRoomy();
                window.safeConfirm = vi.fn(async (_msg, done) => done(true));
                strip().querySelector('[aria-label="Remove exercise"]').click();
                await vi.waitFor(() => expect(window.WorkoutSessionsState.logs).toHaveLength(2));
                expect(view().at).toBe(1);
                expect(roomy()).toEqual([]);
            });
        });

        // Mirrors Chromium 113 on a busy page (bd med-gvp5, android/qa check k): its
        // compositor moves the strip on, the page hears of it only with its next
        // frame, and a position the page sets before that is added to the movement.
        describe('on a busy page without scrollend', () => {
            const lift = () => touch('touchend', 0, []);
            const press = () => touch('touchstart', 0, [0]);
            beforeEach(async () => {
                await openSession(env.window, three());
                vi.useFakeTimers();
                delete env.window.onscrollend;
                press();
            });

            it('it leaves the engine\'s own snap alone until the strip really stands', async () => {
                dragTo(0.6);
                lift();
                // The page was busy: its quiet timer runs before the frame that tells where the strip is.
                await vi.advanceTimersByTimeAsync(101);
                expect(strip().scrollLeft).toBe(0.6 * W);
                dragTo(0.9);
                await vi.advanceTimersByTimeAsync(101);
                expect(strip().scrollLeft).toBe(0.9 * W);
                dragTo(1);
                await vi.advanceTimersByTimeAsync(5000);
                expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
            });

            it('thrown off again it corrects again, but not for ever', async () => {
                const s = strip();
                let sets = 0;
                let off = 1; // how often the strip ends up elsewhere than where the page puts it
                let left = 0.6 * W;
                Object.defineProperty(s, 'scrollLeft', { configurable: true, get: () => left, set(v) { sets++; left = off-- > 0 ? v + 0.4 * W : v; } });
                lift();
                await vi.advanceTimersByTimeAsync(5000);
                expect([sets, view().at, live()]).toEqual([2, 1, [1]]);

                press();
                [sets, off, left] = [0, Infinity, 1.6 * W];
                lift();
                await vi.advanceTimersByTimeAsync(60_000);
                expect(sets).toBe(3);
                delete s.scrollLeft;
            });

            // Touch Events: touchcancel ends a touch the system took over, here a scroll
            // begun during the slide; and a touch's later events go to the element it
            // started on, also once that has left the document (then nothing bubbles).
            it('a touch that ends in touchcancel, or on a card rebuilt under it, counts as lifted', async () => {
                for (const type of ['touchcancel', 'touchend']) {
                    const cell = strip().querySelector('.wg-session-strip__box:not([inert]) .wg-set__cell');
                    touch('touchstart', 0, [0], cell);
                    touch('touchstart', 1, [0, 1], cell);
                    if (type === 'touchend') {
                        env.window._rerenderSessionLogs();
                        expect(cell.isConnected).toBe(false);
                    }
                    const from = strip().scrollLeft / W;
                    dragTo(from + 0.6);
                    touch(type, 0, [1], cell); // another finger is still down
                    await vi.advanceTimersByTimeAsync(5000);
                    expect(strip().scrollLeft).toBe((from + 0.6) * W);
                    touch(type, 1, [], cell);
                    await vi.advanceTimersByTimeAsync(5000);
                    expect([view().at, live()]).toEqual([from + 1, [from + 1]]);
                }
            });

            it('a new finger, a minimised session and a rebuilt strip end it', async () => {
                const { window, document } = env;
                const stuck = async (then) => {
                    dragTo(0.6);
                    lift();
                    await vi.advanceTimersByTimeAsync(101); // waiting for its two frames
                    await then();
                    await vi.advanceTimersByTimeAsync(5000);
                };
                await stuck(press);
                expect(strip().scrollLeft).toBe(0.6 * W);

                const old = strip();
                await stuck(() => window.toggleWorkoutSessionOverview(true));
                expect(old.scrollLeft).toBe(0.6 * W);
                window.toggleWorkoutSessionOverview(false);
                expect(view().at).toBe(0);

                const modal = document.getElementById('workout-session-modal');
                await stuck(() => modal.classList.add('hidden'));
                modal.classList.remove('hidden');
                expect(strip().scrollLeft).toBe(0.6 * W); // hidden it was left alone
                strip().dispatchEvent(new window.Event('scroll'));
                await vi.advanceTimersByTimeAsync(5000);
                expect([view().at, live()]).toEqual([1, [1]]); // shown again it never stays there
            });
        });

        // A finger's tap: pointerdown, then a click with detail 1 (UI Events);
        // a keyboard's or assistive tech's click has no pointer and detail 0.
        // `between`: what the strip does while the finger is down. Which
        // element a moving page puts under the finger only a device shows.
        // Pointer Events: the first of each type down is primary, each has its own
        // id; the click carries that id, except in older WebKit (`plain`).
        // `after`: the finger-down's event time, in ms after the strip's last movement.
        // `stamp`: what the event says instead, from another time base.
        const finger = (type, pointerId = 1, pointerType = 'touch', after = 1000, stamp = movedAt + after) => {
            clock = Math.max(clock, movedAt + after);
            return stamped(Object.assign(new env.window.Event(type, { bubbles: true }), { pointerId, pointerType, isPrimary: pointerId !== 2 }), stamp);
        };
        const tap = (sel, between = () => {}, { plain = false, id = 1, type = 'touch', after, stamp } = {}) => {
            const { window } = env;
            const at = () => strip().querySelector(`.wg-session-strip__box:not([inert]) ${sel}`);
            at().dispatchEvent(finger('pointerdown', id, type, after, stamp));
            between();
            at().dispatchEvent(finger('pointerup', id, type, after));
            const click = new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
            at().dispatchEvent(plain ? click : Object.assign(click, { pointerId: id }));
        };

        it('a tap that starts or ends while the strip moves does nothing; at rest and from the keyboard it works', async () => {
            const { window, document } = env;
            await openSession(window, three());
            swipeTo(1);
            const state = () => JSON.stringify(window.WorkoutSessionsState.logs.map((l) => [l.sets, l._rows, l._targetSets]));
            const DONE = '.wg-set--done .wg-set__done';
            window._ensureLogSets(window.WorkoutSessionsState.logs[1]);
            const before = state();
            window.safeConfirm = vi.fn();
            for (const sel of [DONE, '.wg-set__cell', '.wg-set__idx']) {
                dragTo(1.1);
                tap(sel);
                tap(sel, () => { dragTo(1); strip().dispatchEvent(new window.Event('scrollend')); }); // down while moving, up at rest
                tap(sel, () => dragTo(1.1)); // down at rest, moving when it lifts
                // Another pointer, cancelled or at rest, doesn't clear the first one's start.
                for (const plain of [false, true]) {
                    dragTo(1.1);
                    tap(sel, () => { strip().dispatchEvent(finger('pointerdown', 2)); strip().dispatchEvent(finger('pointercancel', 2)); dragTo(1); }, { plain });
                    dragTo(1.1);
                    tap(sel, () => { dragTo(1); strip().dispatchEvent(finger('pointerdown', 2)); }, { plain });
                    dragTo(1.1);
                    tap(sel, () => { dragTo(1); strip().dispatchEvent(finger('pointerdown', 9, 'mouse')); }, { plain });
                }
            }
            expect(state()).toBe(before);
            expect(document.querySelector('.mt-confirm-modal, .wg-set__more')).toBeNull();
            expect(window.safeConfirm).not.toHaveBeenCalled();

            const done = () => window.WorkoutSessionsState.logs[1].sets.length;
            const had = done();
            for (const plain of [false, true]) { // an ignored touch doesn't block the mouse
                dragTo(1.1);
                tap(DONE, () => dragTo(1), { plain });
                expect(done()).toBe(had);
                tap(DONE, undefined, { plain, id: 9, type: 'mouse' });
                expect(done()).toBe(had - 1);
                setRows(document)[0].querySelector('.wg-set__done').click(); // the same row again
                expect(done()).toBe(had);
            }
            tap(DONE, undefined, { plain: true });
            expect(done()).toBe(had - 1);
            // A swipe's own touch ends in pointercancel, not in a click.
            dragTo(1.1);
            strip().dispatchEvent(finger('pointerdown'));
            strip().dispatchEvent(finger('pointercancel'));
            swipeTo(1);
            setRows(document)[0].querySelector('.wg-set__done').click(); // detail 0
            expect(done()).toBe(had);
        });

        // med-iyim: a finger that goes down less than 0.1 s after the last movement
        // was meant for the moving page.
        describe('a tap right after the strip stops (med-iyim)', () => {
            const DONE = '.wg-set--done .wg-set__done';
            const ROW = '.wg-set[data-row="0"] .wg-set__done';
            const rows = () => JSON.stringify(env.window.WorkoutSessionsState.logs.map((l) => [l.sets, l._rows]));
            const count = (k = 1) => env.window.WorkoutSessionsState.logs[k].sets.length;
            const writes = () => env.window.apiCall.mock.calls.filter(([, method]) => method && method !== 'GET').length;
            const open = async (at = 1) => {
                await openSession(env.window, three());
                if (at) swipeTo(at);
                env.window._ensureLogSets(env.window.WorkoutSessionsState.logs[at]);
            };

            it('changes and saves nothing within 0.1 s, is a tap after it, and is not replayed', async () => {
                await open();
                const { window } = env;
                window.safePrompt = vi.fn();
                dragTo(0.9); // a swipe that falls short
                dragTo(1);
                const [had, sets, saves] = [rows(), count(), writes()];
                vi.useFakeTimers();
                // -20: a busy page heard of the movement after the finger was down.
                for (const after of [-20, 0, 3, 99]) {
                    for (const plain of [false, true]) {
                        for (const sel of [DONE, '.wg-set__cell', '.wg-set__idx']) tap(sel, undefined, { after, plain });
                    }
                }
                await vi.advanceTimersByTimeAsync(5000);
                expect([rows(), writes()]).toEqual([had, saves]);
                expect(env.document.querySelector('.wg-set__more')).toBeNull();
                expect(window.safePrompt).not.toHaveBeenCalled();

                tap(ROW, undefined, { after: 100 });
                expect(count()).toBe(sets - 1);
                tap(ROW, undefined, { after: 120 }); // med-5rpf: the second tap brings the set back
                expect(count()).toBe(sets);
            });

            it('halfway between two exercises it does nothing, however long the strip has stood there', async () => {
                await open();
                dragTo(1.45);
                const had = rows();
                for (const after of [3, 120, 900]) tap(DONE, undefined, { after });
                expect(rows()).toBe(had);
            });

            it('opens no window without a sideways movement: just drawn, scrolled down, a scroll event in place', async () => {
                const { window } = env;
                // Reopened on the second exercise. The browser reports the
                // position it was drawn at with a scroll event.
                await openSession(window, three());
                foot('next').click();
                await window.showWorkoutSessionModal(77);
                expect(window.WorkoutSessionsState.ui.current).toBe(1);
                window._ensureLogSets(window.WorkoutSessionsState.logs[1]);
                scrolled();
                const sets = count();
                tap(ROW, undefined, { after: 0 });
                expect(count()).toBe(sets - 1);
                window.toggleWorkoutSessionOverview(true);
                window.toggleWorkoutSessionOverview(false); // a new strip
                scrolled();
                tap(ROW, undefined, { after: 0 });
                expect(count()).toBe(sets);
                movedAt = clock += 1000;
                boxes()[1].scrollTop = 200;
                boxes()[1].dispatchEvent(stamped(new window.Event('scroll'), clock)); // an element's scroll event doesn't bubble
                tap(ROW, undefined, { after: 0 });
                expect(count()).toBe(sets - 1);
            });

            // Another time base, a clock ahead or behind, no time at all: the time
            // the page got the event counts instead, so no tap is lost for good.
            it('events with an impossible time are judged by when the page got them', async () => {
                await open();
                const { window } = env;
                const sets = count();
                const move = (stamp) => {
                    dragTo(0.9);
                    movedAt = clock += 1000;
                    strip().scrollLeft = W;
                    strip().dispatchEvent(stamped(new window.Event('scroll'), stamp ?? movedAt));
                };
                for (const stamp of [undefined, NaN, 0, 5, 1e12, -1e12]) {
                    // the movement's time, then the finger's
                    for (const [scroll, down] of [[stamp, null], [null, stamp], [stamp, stamp]]) {
                        const event = (v) => (v === undefined ? NaN : v ?? undefined);
                        move(event(scroll));
                        tap(ROW, undefined, { after: 50, stamp: event(down) });
                        expect(count()).toBe(sets);
                        tap(ROW, undefined, { after: 150, stamp: event(down) });
                        expect(count()).toBe(sets - 1);
                        tap(ROW, undefined, { after: 400, stamp: event(down) });
                        expect(count()).toBe(sets);
                    }
                }
            });

            it('Prev, Next and a keyboard’s or assistive click never wait', async () => {
                await open(0);
                const { window } = env;
                const at = () => (window.WorkoutSessionsState.ui.addStep ? 3 : window.WorkoutSessionsState.ui.current);
                const press = (dir) => {
                    const button = foot(dir);
                    button.dispatchEvent(finger('pointerdown', 1, 'touch', 1));
                    button.dispatchEvent(finger('pointerup'));
                    button.dispatchEvent(Object.assign(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }), { pointerId: 1 }));
                    dragTo(at()); // the jump's own scroll event
                    return at();
                };
                expect(['next', 'next', 'next', 'prev', 'prev', 'prev'].map(press)).toEqual([1, 2, 3, 2, 1, 0]);
                swipeTo(1);
                expect(press('next')).toBe(2);
                swipeTo(1);
                const sets = count();
                strip().querySelector(`.wg-session-strip__box:not([inert]) ${ROW}`).click(); // detail 0
                expect(count()).toBe(sets - 1);
            });
        });

        it('an un-ticked set is still open in its row after a drag that comes back and a swipe away and back', async () => {
            const { window, document } = env;
            await openSession(window, three());
            swipeTo(1);
            const sets = () => window.WorkoutSessionsState.logs[1].sets.map((s) => ({ ...s }));
            const open = () => Array.from(boxes()[1].querySelectorAll('.wg-set')).map((r) => !r.classList.contains('wg-set--done'));
            const before = sets();
            tap('.wg-set[data-row="1"] .wg-set__done');
            dragTo(0.6); // the neighbours are filled, then emptied again
            swipeTo(1);
            expect(open()).toEqual([false, true, false]);
            swipeTo(2);
            dragTo(1.4); // built as a neighbour
            expect(open()).toEqual([false, true, false]);
            swipeTo(1);
            expect(open()).toEqual([false, true, false]);
            tap('.wg-set[data-row="1"] .wg-set__done', () => dragTo(1.1)); // moving when it lifts: ignored
            expect(open()).toEqual([false, true, false]);
            dragTo(1);
            tap('.wg-set[data-row="1"] .wg-set__done');
            expect(open()).toEqual([false, false, false]);
            expect(sets()).toEqual(before);
            expect(setRows(document)).toHaveLength(3);
        });

        it('a tick stays on its exercise when the engine snaps back as the rest bar opens', async () => {
            const { window, document } = env;
            await openSession(window, three());
            swipeTo(1);
            // Mirrors Chromium 113: the rest bar changes the strip's height and the
            // layout snaps to the box the swipe came from (CSS Scroll Snap "re-snap")
            // when the scroll animation had a step left. jsdom lays nothing out.
            const rest = window._startRest;
            window._startRest = (...a) => { rest(...a); strip().scrollLeft = 0; };
            const had = window._ensureLogSets(window.WorkoutSessionsState.logs[1]).length;
            window.addLocalSet(1);
            tap('.wg-set:not(.wg-set--done) .wg-set__done');
            strip().dispatchEvent(new window.Event('scrollend'));
            expect(window.WorkoutSessionsState.logs[1].sets.length).toBe(had + 1);
            expect(document.getElementById('workout-session-rest').hidden).toBe(false);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
            expect(window.WorkoutSessionsState.ui.current).toBe(1);
        });

        // iOS: the shell's left-edge Back and the strip both see the touch.
        it('Back while the strip is moving minimises without a step, also when it waits for a save', async () => {
            const { window, document } = env;
            let save;
            const held = new Promise((r) => { save = () => r({ ok: true }); });
            await openSession(window, three(), null, (endpoint) => (endpoint.includes('/logs/update') ? held : undefined));
            swipeTo(1);
            setRows(document)[0].querySelector('.wg-set__done').click();
            const closed = window.closeWorkoutSessionModal();
            swipeTo(0);
            expect(window.WorkoutSessionsState.ui.current).toBe(1);
            expect(document.getElementById('workout-session-modal').classList.contains('hidden')).toBe(false);
            save();
            await closed;
            expect(document.getElementById('workout-session-modal').classList.contains('hidden')).toBe(true);
            strip().dispatchEvent(new window.Event('scrollend'));
            expect(window.WorkoutSessionsState.ui.current).toBe(1);

            await window.showWorkoutSessionModal(77);
            expect(view()).toEqual({ at: 1, names: [null, 'Overhead', null, null], live: [1] });
        });
    });

    // Friendly body-part chip (med-mj4): fire-and-forget, so flush a tick.
    describe('friendly body-part chip', () => {
        function stubCatalog(window) {
            window.fetch = vi.fn(async (url) => {
                if (String(url).includes('/static/data/exercises-catalog.json')) {
                    return { ok: true, status: 200, json: async () => ({ exercises: [{ name: 'Bench', body_part: 'chest' }] }) };
                }
                return { ok: true, status: 200, json: async () => ({}) };
            });
        }

        it('shows a chip with the friendly label for a catalog-matched exercise', async () => {
            const { window, document } = env;
            stubCatalog(window);
            await openSession(window, [logFixture({ exercise_name: 'Bench' })]);
            await new Promise((r) => setTimeout(r, 0));

            const chip = logsEl(document).querySelector('.wg-workouts-session-exercise__bodypart-chip');
            expect(chip).not.toBeNull();
            expect(chip.textContent).toBe('Chest');
            expect(chip.classList.contains('wg-tag')).toBe(true);
        });

        it('renders no chip for an exercise absent from the catalog', async () => {
            const { window, document } = env;
            stubCatalog(window);
            await openSession(window, [logFixture({ exercise_name: 'Mystery Move' })]);
            await new Promise((r) => setTimeout(r, 0));
            expect(logsEl(document).querySelector('.wg-workouts-session-exercise__bodypart-chip')).toBeNull();
        });
    });
});
