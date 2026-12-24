// Plan 2026-07-06 cloud-c2d, Task 7 — shim-mode contract run of the workout
// next-workout engine, rotation, session lifecycle, and session-detail save
// flows against web/domain/workout.js. Drives window.apiCall /
// window.apiCallDirect (core/api.js), which delegate to the cloud shim
// (web/cloud/js/apishim.js) instead of the network. Divergences here are
// contract bugs in the JS domain layer, not test bugs; the original
// (network-mocked) workout.*.test.js files keep running unshimmed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryRecordsPort, createStampingRecordsPort, installApiCache, loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';
import { idle } from './helpers/settle.js';
import { createWorkoutDomain } from '../../../domain/workout.js';
import { computeReminderHorizon, workoutScheduleOccurrences } from '../../../domain/reminders.js';

// Every day matches, so "today" always resolves in the P2 scan regardless of
// which weekday the suite happens to run on.
const EVERY_DAY = '[0,1,2,3,4,5,6]';

describe('cloud shim contract — workout next-workout, rotation, session lifecycle', () => {
    let env;
    // Every session transition now best-effort POSTs /api/telegram/cancel-refire
    // (med-r3dm), so the whole suite needs a fetch to hit — otherwise each one
    // logs a failed-relay warning that has nothing to do with what it asserts.
    let fetchMock;

    beforeEach(() => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
    });

    afterEach(() => {
        delete globalThis.fetch;
        env.cleanup();
        env = null;
    });

    async function makeRotatingGroup(window, variantNames, scheduledTime = '23:59') {
        const group = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Push/Pull/Legs', is_rotating: true, days_of_week: EVERY_DAY, scheduled_time: scheduledTime
        });
        const variants = [];
        for (let i = 0; i < variantNames.length; i++) {
            variants.push(await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: variantNames[i], rotation_order: i
            }));
        }
        return { group, variants };
    }

    it('P2 scan resolves the earliest upcoming occurrence and lazily materializes the pending session', async () => {
        const { window } = env;
        const { group, variants } = await makeRotatingGroup(window, ['Push', 'Pull']);

        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.group_id).toBe(group.id);
        expect(next.variant_id).toBe(variants[0].id);
        expect(next.session.status).toBe('pending');
        expect(next.session.is_today).toBe(true);

        // Materialized: the row is stored and a re-read returns the same slot.
        // Untouched, it is a planned day, so the session list hides it (med-q6l3).
        const stored = await window.apiCall(`/api/workout/sessions/details?id=${next.session.id}`);
        expect(stored.session.status).toBe('pending');
        expect((await window.apiCallDirect('/api/workout/sessions/next')).session.id).toBe(next.session.id);
        expect(await window.apiCall('/api/workout/sessions?limit=10')).toEqual([]);
    });

    it('P0 prioritizes an active-today session over a P2 candidate', async () => {
        const { window } = env;
        // Group A (23:59): materialize today's occurrence and start it, so it is
        // an active-today session.
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        await window.apiCall(`/api/workout/sessions/${first.session.id}/start`, 'POST');

        // Decoy group B scheduled one minute earlier today: its pending
        // occurrence is the earliest P2 candidate, so without the P0 branch
        // getNext would return B's fresh pending session instead. P0 must keep
        // the active session in front.
        await makeRotatingGroup(window, ['Legs'], '23:58');

        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.session.id).toBe(first.session.id);
        expect(next.session.status).toBe('in_progress');
        // The Up next card's "In progress · N min" reads started_at.
        expect(Date.parse(next.session.started_at)).not.toBeNaN();
    });

    it('P1 resolves the earliest expired-snooze session ahead of a fresh P2 scan', async () => {
        const { window } = env;
        const { group } = await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        await window.apiCall(`/api/workout/sessions/${first.session.id}/snooze`, 'POST', { minutes: -1 });

        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.session.id).toBe(first.session.id);
        expect(next.session.is_snoozed).toBe(true);
        expect(next.group_id).toBe(group.id);
    });

    it('completing a session advances the rotation cursor to the next variant', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        expect(first.variant_id).toBe(variants[0].id);

        await window.apiCall(`/api/workout/sessions/status?id=${first.session.id}`, 'PUT', { status: 'completed' });

        // Today's occurrence is now completed, so the P2 scan skips it and
        // resolves tomorrow's — same rotating group, cursor now on variant 2.
        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.session.id).not.toBe(first.session.id);
        expect(next.variant_id).toBe(variants[1].id);
        expect(next.session.is_today).toBe(false);
    });

    it('skipping a session advances the rotation cursor to the next variant', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');

        await window.apiCall(`/api/workout/sessions/${first.session.id}/skip`, 'POST');

        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.variant_id).toBe(variants[1].id);
    });

    // med-r3dm: acting on a workout IN THE APP must also end its Telegram
    // reminder chain. Re-pushing the schedule is not enough — ReplaceSchedule
    // deliberately preserves relay-owned re-fires, and nothing in it deletes the
    // message already sitting in the chat with Start/Snooze/Skip buttons.
    describe('in-app transitions cancel the Telegram reminder chain', () => {
        function stemOf(group, session) {
            const p = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(session.scheduled_date));
            return `w:${group.id}:${p[1]}${p[2]}${p[3]}`;
        }
        function cancelBodies(fetchMock) {
            return fetchMock.mock.calls
                .filter(([url]) => url === '/api/telegram/cancel-refire')
                .map(([, init]) => JSON.parse(init.body).callback);
        }

        for (const [name, call] of [
            ['status=completed', (window, id) => window.apiCall(`/api/workout/sessions/status?id=${id}`, 'PUT', { status: 'completed' })],
            ['status=skipped', (window, id) => window.apiCall(`/api/workout/sessions/status?id=${id}`, 'PUT', { status: 'skipped' })],
            ['skip', (window, id) => window.apiCall(`/api/workout/sessions/${id}/skip`, 'POST')],
            ['preskip', (window, id) => window.apiCall(`/api/workout/sessions/${id}/preskip`, 'POST')],
            ['start', (window, id) => window.apiCall(`/api/workout/sessions/${id}/start`, 'POST')],
        ]) {
            it(`${name} posts exactly one cancel-refire for the session's own stem`, async () => {
                const { window } = env;
                const { group } = await makeRotatingGroup(window, ['Push', 'Pull']);
                const first = await window.apiCallDirect('/api/workout/sessions/next');

                await call(window, first.session.id);

                // The stem must match web/domain/reminders.js exactly, or the
                // server cancels nothing: `w:<groupId>:<YYYYMMDD>` off the
                // scheduled_date prefix (which IS the local calendar day).
                expect(cancelBodies(fetchMock)).toEqual([stemOf(group, first.session)]);
            });
        }

        it('snooze keeps the chain — the reminder is meant to come back', async () => {
            const { window } = env;
            await makeRotatingGroup(window, ['Push', 'Pull']);
            const first = await window.apiCallDirect('/api/workout/sessions/next');

            await window.apiCall(`/api/workout/sessions/${first.session.id}/snooze`, 'POST', { minutes: 60 });

            expect(cancelBodies(fetchMock)).toEqual([]);
        });

        it('an ad-hoc session cancels nothing — it never carried a callback stem', async () => {
            const { window } = env;
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            expect(session.group_id).toBe(-1);

            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            expect(cancelBodies(fetchMock)).toEqual([]);
        });
    });

    it('next-variant advances the cursor and replaces the current pending session in place', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        expect(first.variant_id).toBe(variants[0].id);

        await window.apiCall(`/api/workout/sessions/${first.session.id}/next-variant`, 'POST');

        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.variant_id).toBe(variants[1].id);
        expect(next.session.is_today).toBe(true);
        // bd med-8j12 / med-qhpu: the slot keeps its recordId and its derived
        // numeric id — next-variant now REPLACES the session rather than deleting
        // it and letting getNext re-materialize over the tombstone. The old id is
        // not dangling; it names the same day's session, on the advanced variant.
        expect(next.session.id).toBe(first.session.id);

        const details = await window.apiCall(`/api/workout/sessions/details?id=${first.session.id}`, 'GET');
        expect(details.session.status).toBe('pending');
        expect(details.session.variant_id).toBe(variants[1].id);
    });

    // med-soo0.1: "Other plan day" picks any day, not just the circular next.
    it('set-variant jumps the cursor to the picked day and replaces the slot in place', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull', 'Legs']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: first.session.id, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 0, target_reps_min: 0
        }); // an empty planned row goes with the old day
        await window.apiCall(`/api/workout/sessions/${first.session.id}/snooze`, 'POST', { minutes: 60 });
        fetchMock.mockClear();

        await window.apiCall(`/api/workout/sessions/${first.session.id}/set-variant`, 'POST', { variant_id: variants[2].id });

        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.session.id).toBe(first.session.id);
        expect(next.variant_id).toBe(variants[2].id);
        expect(next.variant_name).toBe('Legs');
        const details = await window.apiCall(`/api/workout/sessions/details?id=${first.session.id}`, 'GET');
        expect(details.session.status).toBe('pending');
        expect(details.session.snoozed_until).toBeFalsy();
        expect(details.logs).toEqual([]);
        // Same reminder handling as next-variant: no cancel, the chain stays.
        expect(fetchMock.mock.calls.filter(([url]) => url === '/api/telegram/cancel-refire')).toEqual([]);
        // The cursor really moved: a skip now advances from Legs (circular) to Push.
        await window.apiCall(`/api/workout/sessions/${first.session.id}/skip`, 'POST');
        expect((await window.apiCallDirect('/api/workout/sessions/next')).variant_id).toBe(variants[0].id);
    });

    it('set-variant on a fresh plan\'s current day (no rotation row yet) leaves snooze and logs alone', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: first.session.id, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 3, target_reps_min: 8, status: 'completed'
        });
        await window.apiCall(`/api/workout/sessions/${first.session.id}/snooze`, 'POST', { minutes: 60 });
        const before = await window.apiCall(`/api/workout/sessions/details?id=${first.session.id}`, 'GET');

        await window.apiCall(`/api/workout/sessions/${first.session.id}/set-variant`, 'POST', { variant_id: variants[0].id });

        const after = await window.apiCall(`/api/workout/sessions/details?id=${first.session.id}`, 'GET');
        expect(after.session.snoozed_until).toBe(before.session.snoozed_until);
        expect(after.session.snoozed_until).toBeTruthy();
        expect(after.logs).toHaveLength(1);
    });

    it('set-variant rejects another group\'s day, a flat group and an active session', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        const other = await makeRotatingGroup(window, ['Legs'], '23:58');
        const flat = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Flat', is_rotating: false, days_of_week: EVERY_DAY, scheduled_time: '23:57'
        });
        const flatVariant = await window.apiCall('/api/workout/variants/create', 'POST', { group_id: flat.id, name: 'Full body' });
        const flatNext = await window.apiCallDirect('/api/workout/sessions/next');
        expect(flatNext.group_id).toBe(flat.id);
        expect(flatNext.plan).toBeNull();

        await expect(window.apiCall(`/api/workout/sessions/${flatNext.session.id}/set-variant`, 'POST', { variant_id: flatVariant.id }))
            .rejects.toThrow(/rotation/);
        await window.apiCall(`/api/workout/sessions/${flatNext.session.id}/skip`, 'POST');
        const legsSlot = await window.apiCallDirect('/api/workout/sessions/next');
        expect(legsSlot.group_id).toBe(other.group.id);
        await expect(window.apiCall(`/api/workout/sessions/${legsSlot.session.id}/set-variant`, 'POST', { variant_id: variants[1].id }))
            .rejects.toThrow(/belong/);
        await window.apiCall(`/api/workout/sessions/${legsSlot.session.id}/start`, 'POST');
        await expect(window.apiCall(`/api/workout/sessions/${legsSlot.session.id}/set-variant`, 'POST', { variant_id: other.variants[0].id }))
            .rejects.toThrow(/active or completed/);
    });

    // bd med-k5eq: a not-started session can hold logs, and a day change used to
    // delete them.
    describe('a day change never deletes logged sets', () => {
        const REASON = 'Day not changed: your next workout already has sets or notes.';
        const TYPES = ['workoutsession', 'exerciselog', 'workoutrotation'];
        const snapshot = async (records) => JSON.stringify(await Promise.all(TYPES.map((t) => records.listRaw(t))));
        const op = (window, name, input) => window.CloudMCPDispatcher.handle('mcp_call', {
            op: `workouts.sessions.${name}`, mode: 'write', intent: 'workout', ...input
        });
        const log = (window, sessionId, fields = {}) => window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 0, target_reps_min: 0, ...fields
        });
        const swaps = {
            'set-variant': (window, id, variants) => window.apiCall(`/api/workout/sessions/${id}/set-variant`, 'POST', { variant_id: variants[1].id }),
            'the assistant\'s next_variant': (window, id) => op(window, 'next_variant', { path_params: { id } }),
        };

        for (const [name, swap] of Object.entries(swaps)) {
            it.each([
                ['done sets', { target_sets: 3, target_reps_min: 8, status: 'completed' }],
                ['a note alone', { notes: 'left shoulder' }],
                ['a set count alone, no status', { target_sets: 3, target_reps_min: 8, status: '' }],
                ['sets alone, no status', { sets: [{ weight_kg: 60, reps: 8 }] }],
            ])(`${name} is refused over %s, and nothing changes`, async (_what, fields) => {
                const { window, records } = env;
                const { variants } = await makeRotatingGroup(window, ['Push', 'Pull', 'Legs']);
                const { session } = await window.apiCallDirect('/api/workout/sessions/next');
                await window.apiCall(`/api/workout/sessions/${session.id}/snooze`, 'POST', { minutes: 60 });
                await log(window, session.id, fields);
                const before = await snapshot(records);

                await expect(swap(window, session.id, variants)).rejects.toThrow(REASON);

                expect(await snapshot(records)).toBe(before);
            });

            it(`${name} takes an empty planned row along`, async () => {
                const { window, records } = env;
                const { variants } = await makeRotatingGroup(window, ['Push', 'Pull', 'Legs']);
                const { session } = await window.apiCallDirect('/api/workout/sessions/next');
                await log(window, session.id);

                await swap(window, session.id, variants);

                expect(await records.list('exerciselog')).toEqual([]);
                expect((await window.apiCallDirect('/api/workout/sessions/next')).variant_id).toBe(variants[1].id);
            });

            it(`${name} keeps sets and a log that land between the check and the delete`, async () => {
                const { window, records } = env;
                const { variants } = await makeRotatingGroup(window, ['Push', 'Pull', 'Legs']);
                const { session } = await window.apiCallDirect('/api/workout/sessions/next');
                await log(window, session.id);
                const [row] = await records.list('exerciselog');
                // Right after the check has read the logs, the empty row is filled in and a second log arrives.
                const late = { ...row, recordId: 'log-late', id: row.id + 1, exercise_id: 2, notes: 'late' };
                const list = records.list.bind(records);
                records.list = async (type) => {
                    const rows = await list(type);
                    if (type === 'exerciselog') {
                        records.list = list;
                        await records.put(type, { ...row, sets_completed: 3, status: 'completed', clientTs: row.clientTs + 5 });
                        await records.put(type, late);
                    }
                    return rows;
                };

                await swap(window, session.id, variants);

                expect(await records.list('exerciselog')).toEqual([
                    expect.objectContaining({ recordId: row.recordId, sets_completed: 3 }),
                    expect.objectContaining({ recordId: 'log-late', notes: 'late' }),
                ]);
            });
        }

        describe('on the screen, after the assistant logged sets without Start', () => {
            let ui;
            let errors;
            beforeEach(() => {
                errors = vi.spyOn(console, 'error').mockImplementation(() => {});
                ui = loadCloudShimFrontendEnv({ withWorkout: true, wrapApiCallDirect: true });
                installApiCache(ui.window);
                ui.window.safeToast = vi.fn();
                ui.window.startWorkoutSession = vi.fn();
            });
            afterEach(() => {
                ui.cleanup();
                errors.mockRestore();
            });

            async function loggedByAssistant() {
                const { window, records } = ui;
                const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
                const { session } = await window.apiCallDirect('/api/workout/sessions/next');
                await op(window, 'logs.create', {
                    body: { session_id: session.id, exercise_id: 1, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, status: 'completed' }
                });
                expect(await records.list('exerciselog')).toHaveLength(1);
                return { variants, before: await snapshot(records) };
            }

            it('Other plan day keeps the sets, puts the card back and says why', async () => {
                const { window, document, records } = ui;
                const { before } = await loggedByAssistant();
                await window.WorkoutNextCard.load();
                const title = () => document.querySelector('#next-workout-card .wg-card__title').textContent;
                expect(title()).toBe('Push');

                document.querySelector('#next-workout-card [data-action="other-plan-day"]').click();
                document.querySelectorAll('#workout-plan-day-sheet .wg-list > .wg-row')[1].click();

                await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalled());
                expect(window.safeToast.mock.calls).toEqual([[REASON, 'error']]);
                expect(title()).toBe('Push');
                expect((await window.MedTrackerDB.ApiCache.get('workout_next')).variant_name).toBe('Push');
                expect(await snapshot(records)).toBe(before);
            });

            it('Start this day keeps the sets, says why and starts nothing', async () => {
                const { window, records } = ui;
                await loggedByAssistant();
                const { plans } = await window.apiCall('/api/workout/plans');
                await window.MedTrackerDB.ApiCache.set('workout_plans', { plans });
                const before = await snapshot(records);

                const page = window.openWorkoutPlanDayPage(plans[0], plans[0].days[1]);
                await vi.waitFor(() => expect(page.el.querySelector('[data-action="start-plan-day"]')).not.toBeNull());
                page.el.querySelector('[data-action="start-plan-day"]').click();

                await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalled());
                expect(window.safeToast.mock.calls).toEqual([[REASON, 'error']]);
                expect(window.startWorkoutSession).not.toHaveBeenCalled();
                expect((await window.MedTrackerDB.ApiCache.get('workout_plans')).plans[0].days.map((d) => d.is_next)).toEqual([true, false]);
                expect(await snapshot(records)).toBe(before);
            });
        });
    });

    it('getNext carries the plan position, the day list and the first exercise names', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull', 'Legs']);
        for (const [i, name] of ['Bench', 'Dips', 'Fly', 'Pushdown'].entries()) {
            await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: name, target_sets: 3, target_reps_min: 8, order_index: i
            });
        }
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        expect(first.exercise_names).toEqual(['Bench', 'Dips', 'Fly']);
        expect(first.plan).toMatchObject({ position: 1, total: 3, next_variant_name: 'Pull' });
        expect(first.plan.days.map((d) => [d.name, d.exercises_count, d.last_completed_date, d.is_current])).toEqual([
            ['Push', 4, null, true], ['Pull', 0, null, false], ['Legs', 0, null, false]
        ]);
        // Legacy fields untouched — the old card still renders.
        expect(first).toMatchObject({ variant_name: 'Push', exercises_count: 4, is_rotating: true });

        await window.apiCall(`/api/workout/sessions/status?id=${first.session.id}`, 'PUT', { status: 'completed' });
        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.plan).toMatchObject({ position: 2, total: 3, next_variant_name: 'Legs' });
        expect(next.plan.days[0].last_completed_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(next.plan.days[1].is_current).toBe(true);
        expect(next.exercise_names).toEqual([]);
    });

    // med-jqrf.1: the Plans tab read. Each active plan gets its own floored
    // next slot; getNext keeps answering exactly what it answered before.
    it('GET /api/workout/plans: per-plan next slot, days with last-done, flat exercises, paused last', async () => {
        const { window } = env;
        const { group: ppl, variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        for (const [i, name] of ['Bench', 'Dips'].entries()) {
            await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: name, target_sets: 3, target_reps_min: 8, order_index: i
            });
        }
        const flat = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Morning mobility', is_rotating: false, days_of_week: EVERY_DAY, scheduled_time: '00:00'
        });
        const mob = await window.apiCall('/api/workout/variants/create', 'POST', { group_id: flat.id, name: 'Mobility' });
        await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: mob.id, exercise_name: 'Hip circles', target_sets: 2, target_reps_min: 10, order_index: 1
        });
        await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: mob.id, exercise_name: 'Cat-cow', target_sets: 2, target_reps_min: 8, target_reps_max: 12,
            target_weight_kg: 0, order_index: 0
        });
        const paused = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Old plan', is_rotating: false, days_of_week: EVERY_DAY, scheduled_time: '07:00'
        });
        await window.apiCall(`/api/workout/groups/update?id=${paused.id}`, 'PUT', {
            name: 'Old plan', is_rotating: false, days_of_week: EVERY_DAY, scheduled_time: '07:00', active: false
        });
        // A finished Push three days ago, 47 minutes long.
        const doneAt = Date.now() - 3 * 86400000;
        await env.records.put('workoutsession', {
            recordId: 'ws-test-done', clientTs: 1, deleted: false, id: 990001, user_id: 1,
            group_id: ppl.id, variant_id: variants[0].id, scheduled_date: new Date(doneAt).toISOString(),
            scheduled_time: '23:59', status: 'completed',
            started_at: new Date(doneAt - 47 * 60000).toISOString(), completed_at: new Date(doneAt).toISOString()
        });

        const nextBefore = await window.apiCallDirect('/api/workout/sessions/next');
        const res = await window.apiCallDirect('/api/workout/plans');
        await window.apiCallDirect('/api/workout/plans');
        const nextAfter = await window.apiCallDirect('/api/workout/sessions/next');
        expect(nextAfter).toEqual(nextBefore);
        expect(nextBefore.group_id).toBe(flat.id); // 00:00 today beats 23:59 today

        expect(res.plans.map((p) => p.name)).toEqual(['Morning mobility', 'Push/Pull/Legs', 'Old plan']);
        const [mobility, rot, old] = res.plans;
        // The Timeline's slot and the second plan's own slot, both materialized
        // once: repeated reads add no session rows.
        expect(mobility.next).toMatchObject({ time: '00:00', variant_id: mob.id, session_id: nextBefore.session.id, days_away: 0 });
        expect(rot.next).toMatchObject({ time: '23:59', variant_id: variants[0].id });
        expect(rot.next.date).toBe(mobility.next.date);
        expect(mobility.next.session_id).not.toBe(rot.next.session_id);
        const again = await window.apiCallDirect('/api/workout/plans');
        expect(again.plans.map((p) => p.next && p.next.session_id))
            .toEqual(res.plans.map((p) => p.next && p.next.session_id));
        // The minted slots are planned days, not sessions: only the done one lists (med-q6l3).
        const sessions = await window.apiCall('/api/workout/sessions?limit=10');
        expect(sessions.map((s) => s.session.id)).toEqual([990001]);

        expect(rot.days.map((d) => [d.name, d.exercises_count, d.last_duration_min, d.is_next])).toEqual([
            ['Push', 2, 47, true], ['Pull', 0, null, false]
        ]);
        expect(rot.days[0].last_completed_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(rot.days[1].last_completed_date).toBeNull();
        expect(rot.exercises).toEqual([]);
        expect(mobility.exercises).toEqual([
            { id: expect.any(Number), exercise_name: 'Cat-cow', target_sets: 2, target_reps_min: 8, target_reps_max: 12, target_weight_kg: 0 },
            { id: expect.any(Number), exercise_name: 'Hip circles', target_sets: 2, target_reps_min: 10 }
        ]);
        expect(old).toMatchObject({ active: false, next: null });
        expect(res.active_session_id).toBeNull();

        await window.apiCall(`/api/workout/sessions/status?id=${rot.next.session_id}`, 'PUT', { status: 'in_progress' });
        const running = await window.apiCallDirect('/api/workout/plans');
        expect(running.active_session_id).toBe(rot.next.session_id);
    });

    // med-jqrf.2 (Iris): an active plan with no next slot ("Nothing
    // scheduled") sorts after every plan that has one, whatever its name,
    // and before the paused ones.
    it('GET /api/workout/plans: an active plan with no next slot sorts after the scheduled ones', async () => {
        const { window } = env;
        const create = (name, days_of_week) => window.apiCall('/api/workout/groups/create', 'POST', {
            name, is_rotating: false, days_of_week, scheduled_time: '07:00'
        });
        const unscheduled = await create('Aaa no days', '[]');
        await window.apiCall('/api/workout/variants/create', 'POST', { group_id: unscheduled.id, name: 'Day' });
        const daily = await create('Zzz daily', EVERY_DAY);
        await window.apiCall('/api/workout/variants/create', 'POST', { group_id: daily.id, name: 'Day' });
        const paused = await create('Aab paused', EVERY_DAY);
        await window.apiCall(`/api/workout/groups/update?id=${paused.id}`, 'PUT', {
            name: 'Aab paused', is_rotating: false, days_of_week: EVERY_DAY, scheduled_time: '07:00', active: false
        });

        const res = await window.apiCallDirect('/api/workout/plans');
        expect(res.plans.map((p) => [p.name, p.active, p.next === null])).toEqual([
            ['Zzz daily', true, false], ['Aaa no days', true, true], ['Aab paused', false, true]
        ]);
    });

    it('preskip/cancel-preskip round-trip the session status without touching rotation', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');

        await window.apiCall(`/api/workout/sessions/${first.session.id}/preskip`, 'POST');
        let details = await window.apiCall(`/api/workout/sessions/details?id=${first.session.id}`);
        expect(details.session.status).toBe('pre_skipped');

        await window.apiCall(`/api/workout/sessions/${first.session.id}/cancel-preskip`, 'POST');
        details = await window.apiCall(`/api/workout/sessions/details?id=${first.session.id}`);
        expect(details.session.status).toBe('pending');

        // Rotation never advanced — still resolves the first variant.
        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.variant_id).toBe(variants[0].id);
    });

    it('setSessionStatus rejects an invalid status', async () => {
        const { window } = env;
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        await expect(window.offlineAwareApiCall(`/api/workout/sessions/status?id=${first.session.id}`, 'PUT', { status: 'bogus' }))
            .rejects.toThrow();
    });

    it('session-detail multi-call save gates update-vs-create on log.id > 0, same as sessions.js', async () => {
        const { window } = env;
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;
        const existingLog = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 3, target_reps_min: 8
        });

        // Simulate sessions.js's save sequence: an entry with id>0 updates,
        // an entry with no id creates.
        const dirtyLogs = [
            { id: existingLog.id, sets_completed: 3, reps_completed: 8, weight_kg: 60 },
            { id: undefined, exercise_id: 2, exercise_name: 'Row', source: 'schedule', target_sets: 3, target_reps_min: 10, target_weight_kg: 40 }
        ];
        for (const log of dirtyLogs) {
            if (log.id > 0) {
                await window.apiCall('/api/workout/sessions/logs/update', 'POST', { ...log });
            } else {
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', { session_id: sessionId, status: 'completed', ...log });
            }
        }

        const details = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(details.logs).toHaveLength(2);
        // Both auto-promote to completed: the update path via sets_completed>=1
        // on a placeholder, the create path via the explicit status above.
        expect(details.logs.every((l) => l.status === 'completed')).toBe(true);
    });

    it('updating a completed log without a status keeps it completed (no reset to placeholder)', async () => {
        const { window } = env;
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;
        const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 3, target_reps_min: 8, status: 'completed'
        });

        // Edit weight only, no status field — same shape sessions.js sends.
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id, sets_completed: 3, reps_completed: 8, weight_kg: 65
        });

        const details = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(details.logs[0].status).toBe('completed');
        expect(details.logs[0].weight_kg).toBe(65);
    });

    it('ad-hoc flow: create-adhoc + log a library exercise, listSessions names it by biggest volume', async () => {
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Deadlift' });
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        expect(session.group_id).toBe(-1);
        expect(session.variant_id).toBe(-1);
        expect(session.status).toBe('in_progress');

        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
            target_sets: 3, target_reps_min: 5, target_weight_kg: 100, status: 'completed'
        });

        const sessions = await window.apiCall('/api/workout/sessions?limit=10');
        const view = sessions.find((s) => s.session.id === session.id);
        expect(view.group_name).toBe('Ad-hoc');
        expect(view.variant_name).toBe('Deadlift');
        expect(view.exercises_count).toBe(1);
        expect(view.total_volume).toBe(3 * 5 * 100);
    });

    // med-l5yr.2: every free-form name lands on the library row it names — any
    // case/spacing, or an alias — never a new spelling; exact key only, so a
    // "must stay distinct" name stays free-form.
    describe('ingestion resolves names to the library row (med-l5yr.2)', () => {
        async function seed(window) {
            const goblet = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Goblet Squat' });
            const swings = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Kettlebell Swings', aliases: ['Swings'] });
            const bench = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Barbell Bench Press' });
            return { goblet, swings, bench };
        }
        const logsOf = async (sessionId) => (await env.records.list('exerciselog'))
            .filter((l) => l.session_id === sessionId)
            .map((l) => [l.exercise_name, l.exercise_id, l.source]);

        it('sessions.schedule: a case variant or alias becomes a library log under the row name', async () => {
            const { window } = env;
            const { goblet, swings } = await seed(window);
            const res = await window.apiCall('/api/workout/sessions/schedule', 'POST', {
                scheduled_date: '2099-01-05', scheduled_time: '18:00',
                exercises: [
                    { exercise_name: 'Goblet squat', target_sets: 3, target_reps_min: 10 },
                    { exercise_name: 'swings', target_sets: 3, target_reps_min: 15 },
                    { exercise_name: 'Paused Barbell Bench Press', target_sets: 3, target_reps_min: 5 },
                ],
            });
            expect(await logsOf(res.session.id)).toEqual([
                ['Goblet Squat', goblet.id, 'library'],
                ['Kettlebell Swings', swings.id, 'library'],
                ['Paused Barbell Bench Press', 0, 'schedule'],
            ]);
            // Two spellings of one row in one request are one exercise.
            await expect(window.offlineAwareApiCall('/api/workout/sessions/schedule', 'POST', {
                scheduled_date: '2099-01-06', scheduled_time: '18:00',
                exercises: [
                    { exercise_name: 'Swings', target_sets: 3, target_reps_min: 15 },
                    { exercise_name: 'Kettlebell  Swings', target_sets: 3, target_reps_min: 15 },
                ],
            })).rejects.toThrow(/unique/);
        });

        it('logs.create (library): stored under the row name; a distinct movement keeps its own', async () => {
            const { window } = env;
            const { goblet, swings, bench } = await seed(window);
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            for (const [row, name] of [[goblet, 'goblet squat'], [swings, 'Swings'], [bench, 'Paused Barbell Bench Press']]) {
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: session.id, exercise_id: row.id, exercise_name: name, source: 'library', target_sets: 0,
                });
            }
            expect((await logsOf(session.id)).map(([name]) => name)).toEqual([
                'Goblet Squat', 'Kettlebell Swings', 'Paused Barbell Bench Press',
            ]);
        });

        // A legacy case twin (the old guard let "bench press" in beside "Bench
        // Press") carrying an alias: the alias answers to the lower-id winner,
        // so the log lands on row 10 whatever id the client sent, and that row
        // is then already logged in the session.
        it('logs.create (library): resolves id with name before the uniqueness check (legacy case twin)', async () => {
            const { window } = env;
            const row = (id, name, extra) => env.records.put('exerciselibrary', {
                recordId: `library-${id}`, clientTs: 1, deleted: false, id, user_id: 0, name, notes: '', ...extra,
            });
            await row(10, 'Bench Press');
            await row(20, 'bench press', { aliases: ['BB Bench'] });
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            const add = (exercise_id, exercise_name) => window.offlineAwareApiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id, exercise_name, source: 'library', target_sets: 0,
            });
            await add(20, 'BB Bench');
            expect(await logsOf(session.id)).toEqual([['Bench Press', 10, 'library']]);
            await expect(add(10, 'Bench Press')).rejects.toThrow(/already logged/);
            // The higher-id twin sent with its own name (any case) stays put.
            await add(20, 'BENCH PRESS');
            expect(await logsOf(session.id)).toEqual([['Bench Press', 10, 'library'], ['bench press', 20, 'library']]);
        });

        // An explicit id naming a different movement is never moved by its
        // free-text name (MCP logs.create sends both): the must-stay-distinct
        // pair does not fold.
        it('logs.create (library): an explicit distinct id is kept against a name that resolves elsewhere', async () => {
            const { window } = env;
            const { bench } = await seed(window);
            const paused = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Paused Barbell Bench Press' });
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: paused.id, exercise_name: 'Barbell Bench Press', source: 'library', target_sets: 0,
            });
            const [[, id]] = await logsOf(session.id);
            expect(id).toBe(paused.id);
            expect(id).not.toBe(bench.id);
        });

        it('setLibraryBodyPart tags the row an alias names instead of minting one', async () => {
            const records = createInMemoryRecordsPort();
            const domain = createWorkoutDomain({ records, now: () => Date.now(), timeZone: 'UTC' });
            await domain.createLibraryItem({ name: 'Kettlebell Swings', aliases: ['Swings'] });
            await domain.setLibraryBodyPart('SWINGS', 'upper legs');
            expect((await domain.listLibrary()).map((r) => [r.name, r.body_part])).toEqual([['Kettlebell Swings', 'upper legs']]);
        });
    });

    // med-okwf.1: an exercise added mid-workout is a placeholder (status '',
    // zero done sets, reps/weight only as pre-fill) — the payload sessions.js
    // saveNewSessionExercise sends. Finished untouched it counts nowhere as
    // completed; one ticked set (the autosave's `sets`) promotes it.
    it('added-exercise placeholder: untouched never counts as completed; a logged set promotes it', async () => {
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Deadlift' });
        const added = { exercise_id: item.id, exercise_name: item.name, source: 'library',
            target_sets: 0, target_reps_min: 5, target_weight_kg: 100, status: '' };

        // Untouched → Finish (the always-update of an existing log, then status).
        const s1 = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        const log1 = await window.apiCall('/api/workout/sessions/logs/create', 'POST', { session_id: s1.id, ...added });
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log1.id, sets_completed: 0, reps_completed: 5, notes: ''
        });
        await window.apiCall(`/api/workout/sessions/status?id=${s1.id}`, 'PUT', { status: 'completed' });

        let view = (await window.apiCall('/api/workout/sessions?limit=10')).find((s) => s.session.id === s1.id);
        expect(view.exercises_count).toBe(1);
        expect(view.exercises_completed).toBe(0);
        expect(view.total_volume).toBe(0);
        const details = await window.apiCall(`/api/workout/sessions/details?id=${s1.id}`);
        expect(details.logs[0].status).toBe('');
        expect(details.logs[0].sets_completed).toBe(0);
        expect(await window.apiCall('/api/workout/exercises/history?name=Deadlift&limit=500')).toEqual([]);

        // Logged: one ticked set → completed, and history carries the real set.
        const s2 = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        const log2 = await window.apiCall('/api/workout/sessions/logs/create', 'POST', { session_id: s2.id, ...added });
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log2.id, sets: [{ set_index: 0, weight_kg: 110, reps: 4, set_type: 'normal' }],
            sets_completed: 1, reps_completed: 4, weight_kg: 110, notes: ''
        });
        view = (await window.apiCall('/api/workout/sessions?limit=10')).find((s) => s.session.id === s2.id);
        expect(view.exercises_completed).toBe(1);
        const hist = await window.apiCall('/api/workout/exercises/history?name=Deadlift&limit=500');
        expect(hist).toHaveLength(1);
        expect(hist[0].sets).toEqual([expect.objectContaining({ weight_kg: 110, reps: 4 })]);
    });

    // med-okwf.6: deleting sets is the autosave's update with the remaining
    // rows. History/volume read only those; the last one gone demotes the log
    // back to a placeholder (the reverse of the promotion above).
    it('deleted sets: history and volume read the rest; deleting the last one demotes the log', async () => {
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Row' });
        const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: s.id, exercise_id: item.id, exercise_name: 'Row', source: 'library', target_sets: 0, status: ''
        });
        const update = (sets) => window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id, sets, sets_completed: sets.length,
            reps_completed: Math.max(0, ...sets.map((x) => x.reps)), notes: '',
            ...(sets.length ? { weight_kg: Math.max(...sets.map((x) => x.weight_kg)) } : {})
        });
        await update([
            { set_index: 0, weight_kg: 50, reps: 10, set_type: 'normal' },
            { set_index: 1, weight_kg: 80, reps: 5, set_type: 'normal' },
            { set_index: 2, weight_kg: 60, reps: 8, set_type: 'normal' },
        ]);
        // Delete set 2 (the 80 kg top set): set 3 moves up.
        await update([
            { set_index: 0, weight_kg: 50, reps: 10, set_type: 'normal' },
            { set_index: 1, weight_kg: 60, reps: 8, set_type: 'normal' },
        ]);
        let hist = await window.apiCall('/api/workout/exercises/history?name=Row&limit=500');
        expect(hist).toHaveLength(1);
        expect(hist[0].sets.map((x) => [x.set_index, x.weight_kg, x.reps])).toEqual([[0, 50, 10], [1, 60, 8]]);
        let view = (await window.apiCall('/api/workout/sessions?limit=10')).find((v) => v.session.id === s.id);
        expect(view.exercises_completed).toBe(1);
        expect(view.total_volume).toBe(2 * 10 * 60);

        // Delete the only set left → placeholder: counted nowhere as completed.
        await update([]);
        const details = await window.apiCall(`/api/workout/sessions/details?id=${s.id}`);
        expect(details.logs[0].status).toBe('');
        expect(details.logs[0].sets_completed).toBe(0);
        view = (await window.apiCall('/api/workout/sessions?limit=10')).find((v) => v.session.id === s.id);
        expect(view.exercises_completed).toBe(0);
        expect(view.total_volume).toBe(0);
        hist = await window.apiCall('/api/workout/exercises/history?name=Row&limit=500');
        expect(hist).toEqual([]);

        // Ticking a set again promotes it back.
        await update([{ set_index: 0, weight_kg: 55, reps: 9, set_type: 'normal' }]);
        expect((await window.apiCall(`/api/workout/sessions/details?id=${s.id}`)).logs[0].status).toBe('completed');
    });

    // The demotion is a move from >0 sets to 0 only: a notes-only planned row
    // (created completed with 0 sets) is resent by every save and must stay.
    it('a completed 0-set notes-only log survives an unrelated save and Finish', async () => {
        const { window } = env;
        const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        const note = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: s.id, exercise_id: 7, exercise_name: 'Bike', target_sets: 0, target_reps_min: 0,
            status: 'completed', notes: '20 min easy'
        });
        // Every save resends every saved log with its scalars, then Finish.
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: note.id, sets_completed: 0, reps_completed: 0, notes: '20 min easy'
        });
        await window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' });
        const details = await window.apiCall(`/api/workout/sessions/details?id=${s.id}`);
        expect(details.logs[0]).toMatchObject({ status: 'completed', notes: '20 min easy' });
    });

    // Phase 1 (epic med-qj4): per-set logging. A `sets` array nests inside the
    // exerciselog record and round-trips through save → session-details; the
    // flat scalars (sets_completed/reps_completed/weight_kg) are derived from
    // it (len / max reps / max weight), so bot-compat consumers keep working.
    it('per-set: create + update round-trip the sets array and derive the flat scalars', async () => {
        const { window } = env;
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;

        // Create a placeholder-style log, then update it with three sets
        // (one warm-up, an RPE on the top set) — the shape sessions.js sends.
        const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 3, target_reps_min: 8
        });

        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: [
                { set_index: 0, weight_kg: 20, reps: 10, set_type: 'warmup' },
                { set_index: 1, weight_kg: 60, reps: 8, set_type: 'normal' },
                { set_index: 2, weight_kg: 65, reps: 6, rpe: 9, set_type: 'normal' },
            ],
            // sessions.js keeps the derived flat fields alongside sets; the
            // domain recomputes them, so the values here are irrelevant.
            sets_completed: 3, reps_completed: 8, weight_kg: 65,
        });

        let details = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(details.logs[0].sets).toHaveLength(3);
        expect(details.logs[0].sets[0].set_type).toBe('warmup');
        expect(details.logs[0].sets[2].rpe).toBe(9);
        // Derived scalars: len=3, max reps=10, max weight=65 — auto-promoted.
        expect(details.logs[0].sets_completed).toBe(3);
        expect(details.logs[0].reps_completed).toBe(10);
        expect(details.logs[0].weight_kg).toBe(65);
        expect(details.logs[0].status).toBe('completed');

        // A second update replaces the whole array.
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: [{ set_index: 0, weight_kg: 70, reps: 5, set_type: 'normal' }],
        });
        details = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(details.logs[0].sets).toHaveLength(1);
        expect(details.logs[0].sets_completed).toBe(1);
        expect(details.logs[0].weight_kg).toBe(70);
        expect(details.logs[0].reps_completed).toBe(5);

        // An empty sets:[] from an external caller means "no per-set data",
        // NOT "zero everything" — it must fall back to the flat scalars and
        // never wipe the stored breakdown to zeros.
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id, sets: [], sets_completed: 4, reps_completed: 12, weight_kg: 80,
        });
        details = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(details.logs[0].sets_completed).toBe(4);
        expect(details.logs[0].reps_completed).toBe(12);
        expect(details.logs[0].weight_kg).toBe(80);
        // The stale per-set array (which derived 1×5×70) must be dropped so it
        // can't contradict the new flat scalars — reads fall back to the flat
        // aggregate. Pins the updateLog reconciliation branch.
        expect(details.logs[0].sets ?? []).toHaveLength(0);
    });

    it('per-set: rejects an oversized sets array at the domain trust boundary', async () => {
        const { window } = env;
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;

        const bigSets = Array.from({ length: 21 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 8 }));
        await expect(window.offlineAwareApiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: 1, exercise_name: 'Bench', source: 'schedule', sets: bigSets,
        })).rejects.toThrow();
    });

    it('per-set: create with an empty sets:[] falls back to target_* scalars, not zeros', async () => {
        const { window } = env;
        await makeRotatingGroup(window, ['Push']);
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;

        const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: 1, exercise_name: 'Bench', source: 'schedule',
            target_sets: 3, target_reps_min: 8, target_weight_kg: 50, sets: [],
        });
        const details = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(details.logs[0].sets_completed).toBe(3);
        expect(details.logs[0].reps_completed).toBe(8);
        expect(details.logs[0].weight_kg).toBe(50);
    });

    // Phase 4 (epic med-qj4.4.1): opt-in per-exercise progression rule. The
    // rule nests on the workoutexercise record (additive vault field, no
    // migration) and round-trips through create/update → GET; none/absent omits
    // it entirely.
    it('progression rule: create/update round-trips it through GET; none/absent omits it', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);

        // Create with a linear rule.
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        expect(ex.progression_rule).toEqual({ type: 'linear', increment_kg: 2.5 });

        let list = await window.apiCall(`/api/workout/exercises?variant_id=${variants[0].id}`);
        expect(list[0].progression_rule).toEqual({ type: 'linear', increment_kg: 2.5 });

        // Update to double-progression with a rep window.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_reps_max: 10,
            target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 },
        });
        list = await window.apiCall(`/api/workout/exercises?variant_id=${variants[0].id}`);
        expect(list[0].progression_rule).toEqual({ type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 });

        // Update to type:'none' clears the stored rule; the response omits it.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_reps_max: 10,
            target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'none' },
        });
        list = await window.apiCall(`/api/workout/exercises?variant_id=${variants[0].id}`);
        expect(list[0].progression_rule).toBeUndefined();

        // Absent rule on create also omits it (default mirror behavior).
        const ex2 = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Row', target_sets: 3,
            target_reps_min: 8, order_index: 1,
        });
        expect(ex2.progression_rule).toBeUndefined();
    });

    it('progression rule: an update that OMITS progression_rule (e.g. the MCP update op) preserves the stored rule', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);

        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });

        // The MCP workouts.exercises.update body schema has no progression_rule
        // field, so a rename/weight edit through it omits the key entirely. It
        // must NOT wipe the user's opt-in rule.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            exercise_name: 'Bench Press', target_sets: 3, target_reps_min: 8,
            target_reps_max: 10, target_weight_kg: 62.5, order_index: 0,
        });
        const list = await window.apiCall(`/api/workout/exercises?variant_id=${variants[0].id}`);
        expect(list[0].exercise_name).toBe('Bench Press');
        expect(list[0].progression_rule).toEqual({ type: 'linear', increment_kg: 2.5 });
    });

    // Phase 4 (epic med-qj4.4.1): the rule is *applied* on a completed log via
    // propagateExerciseToSchedule — the write-back seam. Helper: a completed log
    // whose N work sets each hit `reps` at `weight`, threaded through the domain
    // exactly like sessions.js sends it.
    async function logAllSets(window, sessionId, exId, name, reps, weight, count) {
        const sets = Array.from({ length: count }, (_, i) => ({ set_index: i, weight_kg: weight, reps, set_type: 'normal' }));
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: exId, exercise_name: name, source: 'schedule',
            status: 'completed', sets,
        });
    }

    async function exerciseTargets(window, variantId, exId) {
        const list = await window.apiCall(`/api/workout/exercises?variant_id=${variantId}`);
        return list.find((e) => e.id === exId);
    }

    it('progression linear: +increment when the rep target is met on all work sets, unchanged when not', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // All three work sets hit the top of the range (10) → weight bumps +2.5,
        // the rep range stays put (no mirror widening).
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        let target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(62.5);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(10);
    });

    // med-l5yr.5: an unconfirmed weight-sanity slip never sets the next
    // target — not by a rule, not by mirroring, not in the preview.
    for (const rule of [{ type: 'linear', increment_kg: 2.5 }, null]) {
        it(`a 255 kg slip after three 50 kg sessions holds the plan (${rule ? 'linear' : 'mirror'}) until confirmed`, async () => {
            const { window } = env;
            for (let i = 0; i < 3; i++) {
                const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: s.id, exercise_id: 999, exercise_name: 'Bench', source: 'library', status: 'completed',
                    sets: [{ weight_kg: 50, reps: 10 }],
                });
                await window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' });
            }
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 50, order_index: 0,
                ...(rule ? { progression_rule: rule } : {}),
            });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;
            await logAllSets(window, sessionId, ex.id, 'Bench', 10, 255, 3);

            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(50);
            const preview = (await window.apiCallDirect('/api/workout/progression-preview')).exercises;
            expect(preview.find((e) => e.exercise_id === ex.id)).toBeUndefined();

            // "It's right" on every set: the plan follows the lift again.
            const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
            await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
                id: log.id, sets: [0, 1, 2].map((i) => ({ set_index: i, weight_kg: 255, reps: 10, confirmed: true })),
            });
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(rule ? 257.5 : 255);
        });
    }

    it('a flat 255 kg slip stays held through a notes-only re-save (mirror)', async () => {
        const { window } = env;
        for (let i = 0; i < 3; i++) {
            const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: s.id, exercise_id: 999, exercise_name: 'Bench', source: 'library', status: 'completed',
                sets: [{ weight_kg: 50, reps: 8 }],
            });
            await window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' });
        }
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 1,
            target_reps_min: 8, target_weight_kg: 50, order_index: 0,
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;
        const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: ex.id, exercise_name: 'Bench', source: 'schedule', status: 'completed',
            target_sets: 1, target_reps_min: 8, target_weight_kg: 255,
        });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(50);
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, notes: 'note only' });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(50);
    });

    it('progression linear: re-saving the same qualifying log is idempotent (does not compound the increment)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // First save bumps 60 → 62.5.
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);

        // The UI re-sends every existing log on each Save (sessions.js) while the
        // session is still in progress. Re-updating the SAME log with identical
        // sets must NOT add the increment again — the bump anchors to the logged
        // weight, not the (already-bumped) plan target.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        const sets = Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 10, set_type: 'normal' }));
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, sets });
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, sets, notes: 'edited' });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
    });

    it('progression linear: editing a qualifying log DOWN within the same session releases the un-earned bump', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // Qualifying save bumps 60 → 62.5.
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);

        // The user corrects the same log DOWN (last set was really 9 reps). The
        // goal is no longer met, so the un-earned bump must be released back to
        // the logged weight (60) — not left stuck at 62.5 with no recovery path.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id, sets: [
                { set_index: 0, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 2, weight_kg: 60, reps: 9, set_type: 'normal' },
            ],
        });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(60);
    });

    it('progression linear: a flat re-save that omits weight_kg does not compound (anchors to the logged weight)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);

        // A flat MCP/API re-save that still meets the rep gate but omits weight_kg
        // (no `sets` array) must anchor the bump to the stored logged weight (60),
        // not the already-bumped plan target — else each save compounds 62.5→65→…
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, sets_completed: 3, reps_completed: 10, notes: 'a' });
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, sets_completed: 3, reps_completed: 10, notes: 'b' });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
    });

    it('progression linear: holds the target steady when the rep target is missed on a set', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // One set short of the top (9 < 10) → no bump, plan unchanged (not mirrored).
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: ex.id, exercise_name: 'Bench', source: 'schedule', status: 'completed',
            sets: [
                { set_index: 0, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 2, weight_kg: 60, reps: 9, set_type: 'normal' },
            ],
        });
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(60);
        expect(target.target_reps_min).toBe(8);
    });

    it('progression linear: a reduced-load drop set does not suppress a qualifying progression', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // Three work sets hit the top of the range (10) at 60kg, then a drop set
        // at reduced load (40kg × 6). The drop set's lower reps must NOT drag the
        // rep-target gate below the goal — the bump still fires.
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: ex.id, exercise_name: 'Bench', source: 'schedule', status: 'completed',
            sets: [
                { set_index: 0, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 2, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 3, weight_kg: 40, reps: 6, set_type: 'drop' },
            ],
        });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
    });

    it('progression: a bodyweight log (weight_kg=0) is treated as no anchor — no phantom weight bump', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        // Bodyweight movement: no plan weight, opted into double progression.
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Pull-up', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 2.5, min_reps: 8, max_reps: 12 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // Top the range (12) on all bodyweight sets. A weighted exercise would
        // get weight += 2.5; a bodyweight log (weight_kg=0) has no stable anchor,
        // so weight stays absent (no phantom 2.5) and reps still reset to min.
        await logAllSets(window, sessionId, ex.id, 'Pull-up', 12, 0, 3);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg == null || target.target_weight_kg === 0).toBe(true);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(12);

        // Linear on bodyweight likewise holds steady (returns {} → plan unchanged).
        const ex2 = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Dip', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, order_index: 1,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        await logAllSets(window, sessionId, ex2.id, 'Dip', 10, 0, 3);
        const t2 = await exerciseTargets(window, variants[0].id, ex2.id);
        expect(t2.target_weight_kg == null || t2.target_weight_kg === 0).toBe(true);
    });

    it('progression double: reps climb toward max, then weight bumps and reps reset to min', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // 10 reps on all sets (mid-range) → prescribed reps climb one toward max.
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        let target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_min).toBe(11);
        expect(target.target_reps_max).toBe(12);
        expect(target.target_weight_kg).toBe(60);

        // Now top the range (12) on all sets → weight +5, reps reset to min.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 12, set_type: 'normal' })),
        });
        target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(65);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(12);
    });

    it('progression double: rule without an explicit rep window resets to the exercise\'s original floor (no drift)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        // The editor never sends min_reps/max_reps — the window must anchor to
        // the exercise's targets at create time so the climbed target_reps_min
        // doesn't become the reset floor.
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // Climb once (10 reps → prescribed reps advance, mutating target_reps_min).
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        let target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_min).toBe(11);

        // Top the range → reset must return to the ORIGINAL floor (8), not 11.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 12, set_type: 'normal' })),
        });
        target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(65);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(12);
    });

    it('progression double: a manual exercise edit (payload omits the window) preserves the anchored floor', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // Climb once → target_reps_min mutates to 11 (stored rule window stays 8..12).
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_reps_min).toBe(11);

        // User edits the exercise (e.g. changes nothing but the name). The editor
        // sends only {type, increment_kg} — no min/max. This must NOT re-anchor the
        // window to the climbed target_reps_min (11); the stored floor (8) is kept.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            variant_id: variants[0].id, exercise_name: 'Bench Press',
            target_sets: 3, target_reps_min: 11, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });

        // Top the range → reset must return to the ORIGINAL floor (8), not 11.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 12, set_type: 'normal' })),
        });
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(12);
        expect(target.target_weight_kg).toBe(65);
    });

    it('progression double: a manual edit that changes the visible rep ceiling re-anchors the hidden window', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // User deliberately narrows the range 8-12 → 6-10 in the editor. The
        // editor only sends {type, increment_kg}, but the changed ceiling (12→10)
        // must re-anchor the hidden window rather than keep the stale 8..12.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            variant_id: variants[0].id, exercise_name: 'Bench',
            target_sets: 3, target_reps_min: 6, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });

        // Top the NEW range (10) on all sets → weight +5, reps reset to the new
        // floor (6), and the ceiling holds at the new max (10).
        await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(65);
        expect(target.target_reps_min).toBe(6);
        expect(target.target_reps_max).toBe(10);
    });

    it('progression double: a manual edit that lowers only the visible floor re-anchors the hidden window', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // User widens the range 8-12 → 6-12 in the editor: only the floor moves,
        // the ceiling is untouched. The editor still sends {type, increment_kg},
        // so a ceiling-only check would wrongly preserve the stale 8..12 window
        // and reset to 8. The changed floor must re-anchor to the new 6.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            variant_id: variants[0].id, exercise_name: 'Bench',
            target_sets: 3, target_reps_min: 6, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });

        // Top the range (12) on all sets → weight +5, reps reset to the new
        // floor (6), not the stale 8.
        await logAllSets(window, sessionId, ex.id, 'Bench', 12, 60, 3);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(65);
        expect(target.target_reps_min).toBe(6);
        expect(target.target_reps_max).toBe(12);
    });

    it('progression double: inverted rep targets (max < min) with an implicit window are rejected', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        // The editor omits min_reps/max_reps, so the window is synthesized from
        // the exercise targets. Inverted targets would otherwise persist an
        // invalid (min > max) window and progress on the lower max.
        await expect(window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Squat', target_sets: 3,
            target_reps_min: 12, target_reps_max: 10, target_weight_kg: 80, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        })).rejects.toThrow(/min_reps must not exceed max_reps/);
    });

    it('progression: rejects an out-of-range increment_kg that would overflow the plan weight', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        // A large finite increment passes finiteness but would sum to Infinity at
        // apply time (JSON.stringify(Infinity) === "null"), corrupting the plan.
        await expect(window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Squat', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 80, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 1e308 },
        })).rejects.toThrow(/increment_kg must be between 0 and 1000/);
    });

    it('progression none: still mirrors last performance onto the plan', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // No rule → mirror: the plan absorbs the logged weight (65) and reps.
        await logAllSets(window, sessionId, ex.id, 'Bench', 9, 65, 3);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(65);
        expect(target.target_reps_min).toBe(9);
    });

    // med-niix.2 — when the exercise's library row is bound to equipment, the
    // proposed load snaps to an achievable rung. Unbound exercises (and the
    // mirror rule) behave exactly as before.
    describe('progression snaps to the bound equipment (med-niix.2)', () => {
        // Bind the auto-promoted library row for `exerciseName` to a fresh
        // inventory record. updateLibraryItem requires the name; anything the
        // payload omits is preserved except an explicit equipment_id.
        async function bindEquipment(window, exerciseName, equipmentBody) {
            const eq = await window.apiCall('/api/workout/equipment', 'POST', equipmentBody);
            const lib = (await window.apiCall('/api/workout/exercise-library')).find((l) => l.name === exerciseName);
            await window.apiCall(`/api/workout/exercise-library/update?id=${lib.id}`, 'PUT', { ...lib, equipment_id: eq.id });
            return eq;
        }

        it('linear 60+2.5 on a 20kg bar with 2x20+2x10 plates snaps to 80, idempotently', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Squat', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });
            await bindEquipment(window, 'Squat', {
                kind: 'plated', name: 'Ohio bar', bar_kg: 20, sides: 2,
                plates: [{ kg: 20, count: 2 }, { kg: 10, count: 2 }],
            });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            // 62.5 is not buildable on this bar (rungs 20/40/60/80) — the only
            // rung above the logged 60 is 80.
            await logAllSets(window, sessionId, ex.id, 'Squat', 10, 60, 3);
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(80);

            // Re-saving the same log re-anchors to the logged 60 — still 80,
            // never a second snap upward.
            const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
            const sets = Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 10, set_type: 'normal' }));
            await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, sets });
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(80);
        });

        it('fixed dumbbells {10,12,14,16}: 12+2.5 snaps to 14', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Curl', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12, order_index: 0,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });
            await bindEquipment(window, 'Curl', { kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16] });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            await logAllSets(window, sessionId, ex.id, 'Curl', 10, 12, 3);
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(14);
        });

        it('kettlebells {16,24}: 16 bumps to 24 with the double rep reset', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Swing', target_sets: 3,
                target_reps_min: 8, target_reps_max: 12, target_weight_kg: 16, order_index: 0,
                progression_rule: { type: 'double', increment_kg: 2.5, min_reps: 8, max_reps: 12 },
            });
            await bindEquipment(window, 'Swing', { kind: 'fixed', name: 'KBs', loads_kg: [16, 24] });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            // Topping the range fires the bump (no "step too large" hold — the
            // owner wants the 16→24 jump) and resets reps to the floor.
            await logAllSets(window, sessionId, ex.id, 'Swing', 12, 16, 3);
            const target = await exerciseTargets(window, variants[0].id, ex.id);
            expect(target.target_weight_kg).toBe(24);
            expect(target.target_reps_min).toBe(8);
            expect(target.target_reps_max).toBe(12);
        });

        it('at max the weight holds but the double rep reset still fires', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Curl', target_sets: 3,
                target_reps_min: 8, target_reps_max: 12, target_weight_kg: 16, order_index: 0,
                progression_rule: { type: 'double', increment_kg: 2.5, min_reps: 8, max_reps: 12 },
            });
            await bindEquipment(window, 'Curl', { kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16] });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            // Already on the top rung: no rung above 16, so the load holds —
            // but the topped range still earns the rep reset.
            await logAllSets(window, sessionId, ex.id, 'Curl', 12, 16, 3);
            const target = await exerciseTargets(window, variants[0].id, ex.id);
            expect(target.target_weight_kg).toBe(16);
            expect(target.target_reps_min).toBe(8);
            expect(target.target_reps_max).toBe(12);
        });

        it('inventory present but exercise unbound: the classic bump passes through', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });
            // Gear exists in the vault but nothing is bound to Bench.
            await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'plated', name: 'Ohio bar', bar_kg: 20, sides: 2,
                plates: [{ kg: 20, count: 2 }, { kg: 10, count: 2 }],
            });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            await logAllSets(window, sessionId, ex.id, 'Bench', 10, 60, 3);
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
        });

        it('a bound zero increment holds the load (never snaps up a rung)', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            // increment_kg 0 is a validated "manage reps, never add weight"
            // config — unbound it holds the logged weight, so bound must too.
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Curl', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12, order_index: 0,
                progression_rule: { type: 'linear', increment_kg: 0 },
            });
            await bindEquipment(window, 'Curl', { kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16] });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            await logAllSets(window, sessionId, ex.id, 'Curl', 10, 12, 3);
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(12);
        });

        it('a bound exercise with no rule still mirrors (never snaps)', async () => {
            const { window } = env;
            const { variants } = await makeRotatingGroup(window, ['Push']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Curl', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12, order_index: 0,
            });
            await bindEquipment(window, 'Curl', { kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16] });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

            // 13 is not a rung — mirror absorbs the logged weight anyway.
            await logAllSets(window, sessionId, ex.id, 'Curl', 9, 13, 3);
            const target = await exerciseTargets(window, variants[0].id, ex.id);
            expect(target.target_weight_kg).toBe(13);
            expect(target.target_reps_min).toBe(9);
        });
    });

    // med-8j5w.1 — workout locations (gyms): the session stamps the active gym
    // at its first performance and progression resolves gear at that gym.
    describe('workout locations (med-8j5w.1)', () => {
        // Gym A: a bar with fine plates (2.5-kg steps). Gym B: a bar with only
        // 20s (rungs 20/60/100). Neither is bound — the name auto-matches.
        async function twoGyms(window) {
            const a = await window.apiCall('/api/workout/locations', 'POST', { name: 'Gym A' });
            const b = await window.apiCall('/api/workout/locations', 'POST', { name: 'Gym B' });
            await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'plated', name: 'A bar', bar_kg: 20, sides: 2, location_id: a.id,
                plates: [1.25, 2.5, 5, 10, 20].map((kg) => ({ kg, count: 2 })),
            });
            await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'plated', name: 'B bar', bar_kg: 20, sides: 2, location_id: b.id,
                plates: [{ kg: 20, count: 4 }],
            });
            return { a, b };
        }
        const setActive = (window, id) => window.apiCall('/api/workout/locations/active', 'PUT', { location_id: id });
        const sessionOf = async (window, id) => (await window.apiCall(`/api/workout/sessions/details?id=${id}`)).session;

        async function squatPlan(window) {
            const { variants } = await makeRotatingGroup(window, ['Legs']);
            const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variants[0].id, exercise_name: 'Barbell squat', target_sets: 3,
                target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });
            const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;
            return { variants, ex, sessionId };
        }

        it('locations CRUD + the active-gym singleton round-trip through the shim', async () => {
            const { window } = env;
            const { a, b } = await twoGyms(window);
            expect((await window.apiCallDirect('/api/workout/locations')).map((l) => l.name)).toEqual(['Gym A', 'Gym B']);
            expect(await window.apiCallDirect('/api/workout/locations/active')).toEqual({ location_id: null, location: null });
            expect((await setActive(window, b.id)).location_id).toBe(b.id);
            await window.apiCall(`/api/workout/locations/${b.id}`, 'PUT', { name: 'Gym B2' });
            expect((await window.apiCallDirect(`/api/workout/locations/${b.id}`)).name).toBe('Gym B2');
            // Deleting the active gym: the pointer reads as null, its gear as portable.
            await window.apiCall(`/api/workout/locations/${b.id}`, 'DELETE');
            expect((await window.apiCallDirect('/api/workout/locations/active')).location_id).toBe(null);
            const gear = await window.apiCallDirect('/api/workout/equipment');
            expect(gear.find((e) => e.name === 'B bar').location_id).toBe(b.id);
            await expect(setActive(window, b.id)).rejects.toThrow();
            expect((await setActive(window, a.id)).location.name).toBe('Gym A');
        });

        it('a session started at gym B snaps progression to gym B rungs even after the active gym changes', async () => {
            const { window } = env;
            const { a, b } = await twoGyms(window);
            const { variants, ex, sessionId } = await squatPlan(window);
            await setActive(window, b.id);
            await window.apiCall(`/api/workout/sessions/${sessionId}/start`, 'POST');
            await setActive(window, a.id);

            await logAllSets(window, sessionId, ex.id, 'Barbell squat', 10, 60, 3);
            // Gym B builds 20/60/100: 60+2.5 snaps to 100 (gym A would give 62.5).
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(100);
            expect(await sessionOf(window, sessionId)).toMatchObject({ location_id: b.id, location_name: 'Gym B' });
        });

        it('an explicit binding to another gym\'s bar falls through to the session gym; preview resolves at the active gym', async () => {
            const { window } = env;
            const { a, b } = await twoGyms(window);
            const { variants, ex, sessionId } = await squatPlan(window);
            const barA = (await window.apiCallDirect('/api/workout/equipment')).find((e) => e.name === 'A bar');
            const lib = (await window.apiCall('/api/workout/exercise-library')).find((l) => l.name === 'Barbell squat');
            await window.apiCall(`/api/workout/exercise-library/update?id=${lib.id}`, 'PUT', { ...lib, equipment_id: barA.id });
            await setActive(window, b.id);
            await window.apiCall(`/api/workout/sessions/${sessionId}/start`, 'POST');

            // Bound to gym A's bar, performed at gym B: auto-match over B's gear.
            await logAllSets(window, sessionId, ex.id, 'Barbell squat', 10, 60, 3);
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(100);

            // Preview resolves at the destination (active) gym, not the log's.
            const entryAt = async (id) => {
                await setActive(window, id);
                return (await window.apiCallDirect('/api/workout/progression-preview')).exercises.find((e) => e.exercise_id === ex.id);
            };
            expect((await entryAt(a.id)).equipment).toMatchObject({ name: 'A bar' });
            expect((await entryAt(b.id)).equipment).toMatchObject({ name: 'B bar', auto: true });
        });

        it('Start twice / resume keeps the first stamp', async () => {
            const { window } = env;
            const { a, b } = await twoGyms(window);
            const { sessionId } = await squatPlan(window);
            await setActive(window, a.id);
            await window.apiCall(`/api/workout/sessions/${sessionId}/start`, 'POST');
            await setActive(window, b.id);
            await window.apiCall(`/api/workout/sessions/${sessionId}/start`, 'POST');
            expect((await sessionOf(window, sessionId)).location_id).toBe(a.id);
        });

        it('a materialized placeholder is unstamped; the first log stamps it', async () => {
            const { window } = env;
            const { a } = await twoGyms(window);
            await setActive(window, a.id);
            const { ex, sessionId } = await squatPlan(window);
            expect('location_id' in (await sessionOf(window, sessionId))).toBe(false);
            await logAllSets(window, sessionId, ex.id, 'Barbell squat', 10, 60, 3);
            expect((await sessionOf(window, sessionId)).location_id).toBe(a.id);
        });

        it('completing an unstarted session stamps it', async () => {
            const { window } = env;
            const { b } = await twoGyms(window);
            await setActive(window, b.id);
            const { sessionId } = await squatPlan(window);
            await window.apiCall(`/api/workout/sessions/status?id=${sessionId}`, 'PUT', { status: 'completed' });
            expect((await sessionOf(window, sessionId)).location_id).toBe(b.id);
        });

        it('an ad-hoc session stamps at creation; the header switch changes it (null allowed)', async () => {
            const { window } = env;
            const { a, b } = await twoGyms(window);
            await setActive(window, a.id);
            const { session } = await window.apiCall('/api/workout/sessions/adhoc', 'POST');
            expect(session).toMatchObject({ location_id: a.id, location_name: 'Gym A' });
            const moved = await window.apiCall(`/api/workout/sessions/location?id=${session.id}`, 'PUT', { location_id: b.id });
            expect(moved).toMatchObject({ location_id: b.id, location_name: 'Gym B' });
            const cleared = await window.apiCall(`/api/workout/sessions/location?id=${session.id}`, 'PUT', { location_id: null });
            expect(cleared).toMatchObject({ location_id: null, location_name: null });
            await expect(window.apiCall(`/api/workout/sessions/location?id=${session.id}`, 'PUT', { location_id: 999 }))
                .rejects.toThrow();
        });

        it('no gyms: progression resolves over the whole inventory exactly as before', async () => {
            const { window } = env;
            await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'plated', name: 'Only bar', bar_kg: 20, sides: 2, plates: [{ kg: 20, count: 4 }],
            });
            const { variants, ex, sessionId } = await squatPlan(window);
            await logAllSets(window, sessionId, ex.id, 'Barbell squat', 10, 60, 3);
            expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(100);
            expect((await sessionOf(window, sessionId)).location_id).toBe(null);
        });
    });

    // Code-review regression: progression must judge the per-set MINIMUM reps, not
    // the reps_completed scalar (which deriveSetScalars stores as the MAX). A flat
    // update that omits `sets` (e.g. a notes-only re-save) previously fell back to
    // that max, so a heterogeneous log like [12,8] falsely read "all sets hit 12"
    // and advanced the plan on a benign edit.
    it('progression double: a notes-only flat re-save does not false-progress on a heterogeneous log', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 2,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // Sets [12, 8] → true min is 8 → a climb (reps 9), NOT a top-of-range reset.
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: ex.id, exercise_name: 'Bench', source: 'schedule',
            sets: [
                { set_index: 0, weight_kg: 60, reps: 12, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 8, set_type: 'normal' },
            ],
        });
        let target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_min).toBe(9);
        expect(target.target_weight_kg).toBe(60);

        // A notes-only flat re-save (omits `sets`; stored reps_completed=12 is the
        // MAX) must keep judging the stored per-set min (8) — no weight bump/reset.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', { id: log.id, sets_completed: 2, reps_completed: 12, notes: 'felt good' });
        target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(60);
        expect(target.target_reps_min).toBe(9);
    });

    // Code-review regression: propagate merges partial patches over the live plan,
    // so an earlier same-session save that hit max (reset → weight += increment)
    // must not leave the bump stuck when a later edit only qualifies as a climb.
    it('progression double: editing a set down after a reset un-sticks the weight bump', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // All sets at max (12) → reset: weight +5, reps back to min.
        await logAllSets(window, sessionId, ex.id, 'Bench', 12, 60, 3);
        let target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(65);
        expect(target.target_reps_min).toBe(8);

        // Correct one set down to 10 → now a climb at the logged weight, not a
        // reset: the un-earned +5 must fall back to the logged 60.
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: [
                { set_index: 0, weight_kg: 60, reps: 12, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 12, set_type: 'normal' },
                { set_index: 2, weight_kg: 60, reps: 10, set_type: 'normal' },
            ],
        });
        target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(60);
        expect(target.target_reps_min).toBe(11);
    });

    // Code-review regression: a non-finite increment (1e999 parses to Infinity)
    // must be rejected at the boundary — else weightBase + Infinity poisons
    // target_weight_kg, which JSON.stringifies to null and corrupts the plan.
    it('progression: a non-finite increment_kg is rejected and defaults to 2.5', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 1e999 },
        });
        expect(ex.progression_rule.increment_kg).toBe(2.5);
        expect(Number.isFinite(ex.progression_rule.increment_kg)).toBe(true);
    });

    // med-qj4.6.3 + med-qj4.10: the presets are goal-differentiated (the goal's
    // rep band fills in unset targets). The load bump is NOT effort-gated —
    // hitting the rep target is enough. Effort is stored as per-set `rpe`
    // (med-qj4.6.2); RIR = 10 - RPE. Helper: the same all-work-sets log as
    // logAllSets, with an RPE on every set.
    async function logAllSetsAtRpe(window, sessionId, exId, name, reps, weight, count, rpe) {
        const sets = Array.from({ length: count }, (_, i) => ({ set_index: i, weight_kg: weight, reps, rpe, set_type: 'normal' }));
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: exId, exercise_name: name, source: 'schedule',
            status: 'completed', sets,
        });
    }

    // med-qj4.10 acceptance 2: linear bumps on the rep target alone — RPE 7
    // (3 in reserve) on hypertrophy still earns the step.
    it('progression linear: the load bumps once the reps are hit, whatever the RPE (no effort gate)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 4,
            target_reps_min: 5, target_reps_max: 6, target_weight_kg: 65, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await logAllSetsAtRpe(window, sessionId, ex.id, 'Bench', 6, 65, 4, 7);
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(67.5);
    });

    it('progression linear: one easy work set no longer suppresses the bump (effort is shown, not gated)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: ex.id, exercise_name: 'Bench', source: 'schedule', status: 'completed',
            sets: [
                { set_index: 0, weight_kg: 60, reps: 10, rpe: 9, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 10, rpe: 9, set_type: 'normal' },
                // Warm-up RPE is ignored (not a work set) — and the easy THIRD set
                // no longer vetoes either (med-qj4.10: no effort gate).
                { set_index: 2, weight_kg: 30, reps: 10, rpe: 5, set_type: 'warmup' },
                { set_index: 3, weight_kg: 60, reps: 10, rpe: 6.5, set_type: 'normal' },
            ],
        });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
    });

    it('progression: rating only the top set still progresses (unrated ≠ veto)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // RPE is optional per set and rating just the top set is normal practice
        // ("RIR 0-2 on the top set"). Effort is read from the rated top set —
        // an unrated set is no opinion — so this bumps.
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: sessionId, exercise_id: ex.id, exercise_name: 'Bench', source: 'schedule', status: 'completed',
            sets: [
                { set_index: 0, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 1, weight_kg: 60, reps: 10, set_type: 'normal' },
                { set_index: 2, weight_kg: 60, reps: 10, rpe: 9, set_type: 'normal' },
            ],
        });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
    });

    it('progression: the goal no longer sets an effort threshold (same log bumps under every goal)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const strength = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Squat', target_sets: 3,
            target_reps_min: 5, target_reps_max: 5, target_weight_kg: 100, order_index: 0,
            training_goal: 'strength',
            progression_rule: { type: 'linear', increment_kg: 5 },
        });
        // Same log, same rule — only the goal differs (this one inherits the
        // routine's hypertrophy).
        const hyper = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Row', target_sets: 3,
            target_reps_min: 5, target_reps_max: 5, target_weight_kg: 100, order_index: 1,
            progression_rule: { type: 'linear', increment_kg: 5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // RPE 8 = 2 in reserve. med-qj4.10: no effort gate, so the same log
        // bumps under BOTH goals — the goal only supplies the rep band.
        await logAllSetsAtRpe(window, sessionId, strength.id, 'Squat', 5, 100, 3, 8);
        await logAllSetsAtRpe(window, sessionId, hyper.id, 'Row', 5, 100, 3, 8);
        expect((await exerciseTargets(window, variants[0].id, strength.id)).target_weight_kg).toBe(105);
        expect((await exerciseTargets(window, variants[0].id, hyper.id)).target_weight_kg).toBe(105);
    });

    // med-qj4.10 acceptance 1: at the window top the load bumps and reps reset
    // to the floor even rated RPE 5 — and identically with no RPE at all.
    it('progression double: reps at the window top bump even far from failure', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 1 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await logAllSetsAtRpe(window, sessionId, ex.id, 'Bench', 12, 12, 3, 5);
        let target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(13);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(10);

        // Same log with no RPE → the same bump (unknown effort is not a veto).
        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 12, reps: 12, set_type: 'normal' })),
        });
        target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_weight_kg).toBe(13);
        expect(target.target_reps_min).toBe(8);
        expect(target.target_reps_max).toBe(10);
    });

    it('progression double: the rep climb is not effort-gated (reps in reserve = prescribe more reps)', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5, min_reps: 8, max_reps: 12 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await logAllSetsAtRpe(window, sessionId, ex.id, 'Bench', 9, 60, 3, 6);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_min).toBe(10);
        expect(target.target_weight_kg).toBe(60);
    });

    // med-qj4.10 acceptance 3: below the ceiling the prescription climbs reps
    // (never bumps), even rated easy.
    it('progression double: below the ceiling an easy log still climbs reps, never bumps', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 8, target_reps_max: 12, target_weight_kg: 12, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 1 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await logAllSetsAtRpe(window, sessionId, ex.id, 'Bench', 11, 12, 3, 6);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_min).toBe(12);
        expect(target.target_reps_max).toBe(12);
        expect(target.target_weight_kg).toBe(12);
    });

    it('progression double: the goal band never raises an explicit rep ceiling', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        // Ceiling set (6), floor left unset — hypertrophy's band floor is 8, so a
        // naive fill would push the window to 8 and strand the user's own target.
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 0, target_reps_max: 6, target_weight_kg: 60, order_index: 0,
            progression_rule: { type: 'double', increment_kg: 5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        await logAllSetsAtRpe(window, sessionId, ex.id, 'Bench', 6, 60, 3, 10);
        const target = await exerciseTargets(window, variants[0].id, ex.id);
        expect(target.target_reps_max).toBe(6);
        expect(target.target_weight_kg).toBe(65);
    });

    it('progression: an exercise with no rep target falls back to the goal band, never "reps >= 0"', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3,
            target_reps_min: 0, target_weight_kg: 60, order_index: 0,
            training_goal: 'endurance',
            progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const sessionId = (await window.apiCallDirect('/api/workout/sessions/next')).session.id;

        // 12 reps would clear a 0 target, but the endurance band tops out at 25.
        await logAllSets(window, sessionId, ex.id, 'Bench', 12, 60, 3);
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(60);

        const log = (await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`)).logs[0];
        await window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id: log.id,
            sets: Array.from({ length: 3 }, (_, i) => ({ set_index: i, weight_kg: 60, reps: 25, set_type: 'normal' })),
        });
        expect((await exerciseTargets(window, variants[0].id, ex.id)).target_weight_kg).toBe(62.5);
    });

    // med-qj4.2.1: a completed session snapshots its planned exercises + targets
    // so later edits to the variant / library / targets do NOT retroactively
    // rewrite what that past session shows.
    it('completing a session snapshots the plan; later plan edits do not rewrite the past session', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0
        });

        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;
        await window.apiCall(`/api/workout/sessions/status?id=${sessionId}`, 'PUT', { status: 'completed' });

        const before = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(before.session.exercise_snapshot).toEqual([
            { exercise_id: ex.id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0 }
        ]);

        // Mutate the plan three ways: change the exercise's targets, rename the
        // library item it links to, and add a second exercise to the variant.
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            exercise_name: 'Incline Bench', target_sets: 5, target_reps_min: 3, target_reps_max: 5, target_weight_kg: 80, order_index: 0
        });
        const lib = (await window.apiCall('/api/workout/exercise-library')).find((l) => l.name === 'Bench' || l.name === 'Incline Bench');
        if (lib) await window.apiCall(`/api/workout/exercise-library/update?id=${lib.id}`, 'PUT', { name: 'Renamed', default_sets: 1, default_reps_min: 1 });
        await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Fly', target_sets: 3, target_reps_min: 12, order_index: 1
        });

        // Past session's detail snapshot is untouched by all three edits.
        const after = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(after.session.exercise_snapshot).toEqual(before.session.exercise_snapshot);

        // exercises_count is stable at 1 even though the variant now has 2.
        const sessions = await window.apiCall('/api/workout/sessions?limit=10');
        expect(sessions.find((s) => s.session.id === sessionId).exercises_count).toBe(1);
    });

    // The snapshot is immutable: a repeat/retry completed-status call after the
    // variant changed must NOT rebuild it against the now-changed plan.
    it('re-completing a session does not rewrite its existing snapshot', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const ex = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, target_weight_kg: 60, order_index: 0
        });

        const first = await window.apiCallDirect('/api/workout/sessions/next');
        const sessionId = first.session.id;
        await window.apiCall(`/api/workout/sessions/status?id=${sessionId}`, 'PUT', { status: 'completed' });
        const before = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);

        // Change the plan, then flip the completed status again (a retry).
        await window.apiCall(`/api/workout/exercises/update?id=${ex.id}`, 'PUT', {
            exercise_name: 'Bench', target_sets: 9, target_reps_min: 1, target_weight_kg: 200, order_index: 0
        });
        await window.apiCall(`/api/workout/sessions/status?id=${sessionId}`, 'PUT', { status: 'completed' });

        const after = await window.apiCall(`/api/workout/sessions/details?id=${sessionId}`);
        expect(after.session.exercise_snapshot).toEqual(before.session.exercise_snapshot);
    });

    it('a snapshot-less (legacy) session falls back to the live variant for exercises_count', async () => {
        const { window } = env;
        const { variants } = await makeRotatingGroup(window, ['Push']);
        await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, order_index: 0
        });
        // Materialize and start, but don't complete (no completion → no snapshot).
        const first = await window.apiCallDirect('/api/workout/sessions/next');
        await window.apiCall(`/api/workout/sessions/status?id=${first.session.id}`, 'PUT', { status: 'in_progress' });
        const sessions = await window.apiCall('/api/workout/sessions?limit=10');
        const view = sessions.find((s) => s.session.id === first.session.id);
        expect(view.session.exercise_snapshot).toBeUndefined();
        expect(view.exercises_count).toBe(1);
    });

    // bd med-9tx: at most one IN-FLIGHT session at a time. A second ad-hoc Start
    // while one is already running must resume it, not mint a duplicate.
    it('ad-hoc Start resumes the existing active session instead of creating a duplicate', async () => {
        const { window } = env;
        const first = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        expect(first.status).toBe('in_progress');

        const second = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        expect(second.id).toBe(first.id);

        const sessions = await window.apiCall('/api/workout/sessions?limit=10');
        const adHoc = sessions.filter((s) => s.session.group_id === -1);
        expect(adHoc).toHaveLength(1);
    });

    // bd med-3q8.2: the guard above must NOT adopt a session the user declined
    // (pre_skipped) or merely got a reminder for (notified). Adopting one hands
    // back a variant-backed session, and the session modal pre-fills the plan
    // for anything with variant_id > 0 — which is how a "fresh" ad-hoc showed
    // up carrying the skipped workout's exercises.
    async function todaysScheduledSession(window) {
        const { variants } = await makeRotatingGroup(window, ['Push']);
        await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, order_index: 0
        });
        return (await window.apiCallDirect('/api/workout/sessions/next')).session;
    }

    async function expectFreshAdHoc(window, scheduled) {
        const adhoc = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        expect(adhoc.id).not.toBe(scheduled.id);
        expect(adhoc.group_id).toBe(-1);
        expect(adhoc.variant_id).toBe(-1);
        expect(adhoc.status).toBe('in_progress');
        const details = await window.apiCall(`/api/workout/sessions/details?id=${adhoc.id}`);
        expect(details.logs).toEqual([]);
        return adhoc;
    }

    it('ad-hoc Start after today\'s session was pre-skipped mints a fresh empty ad-hoc', async () => {
        const { window } = env;
        const scheduled = await todaysScheduledSession(window);
        await window.apiCall(`/api/workout/sessions/${scheduled.id}/preskip`, 'POST');

        await expectFreshAdHoc(window, scheduled);

        // The declined session is untouched — still pre_skipped, not adopted.
        const sessions = await window.apiCall('/api/workout/sessions?limit=10');
        expect(sessions.find((s) => s.session.id === scheduled.id).session.status).toBe('pre_skipped');
    });

    it('the next card follows the freshly started ad-hoc, not the earlier pre-skipped session', async () => {
        const { window, records } = env;
        const scheduled = await todaysScheduledSession(window);
        // Decline it AND move it to the top of the day, so ordering P0 purely by
        // scheduled_time would put it ahead of an ad-hoc started right now.
        const stored = (await records.list('workoutsession')).find((s) => s.id === scheduled.id);
        await records.put('workoutsession', { ...stored, status: 'pre_skipped', scheduled_time: '00:01' });

        const adhoc = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(next.session.id).toBe(adhoc.id);
        expect(next.session.status).toBe('in_progress');
    });

    it('ad-hoc Start after today\'s reminder fired (notified, never started) mints a fresh empty ad-hoc', async () => {
        const { window, records } = env;
        const scheduled = await todaysScheduledSession(window);
        // `notified` is only reachable through the Telegram reminder drain
        // (findOrCreateScheduledSession), so seed that state directly.
        const stored = (await records.list('workoutsession')).find((s) => s.id === scheduled.id);
        await records.put('workoutsession', { ...stored, status: 'notified' });

        await expectFreshAdHoc(window, scheduled);
    });

    // med-okwf.4: the live session's "Up next" read ranks the vault's own
    // history and library and never offers what the session already has.
    it('sessions/suggest-next ranks the usual follower, an untrained body part, then recent', async () => {
        const { window, records } = env;
        await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Plank', body_part: 'core' });
        await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Bench', body_part: 'chest' });
        const sess = (id, date) => ({ recordId: `s${id}`, id, group_id: -1, variant_id: -1, status: 'completed', scheduled_date: date, scheduled_time: '09:00' });
        await records.put('workoutsession', sess(101, '2026-01-01'));
        await records.put('workoutsession', sess(102, '2026-01-02'));
        const log = (id, session_id, exercise_name, status = 'completed') => ({ recordId: `l${id}`, id, session_id, exercise_name, status, source: 'library' });
        await records.put('exerciselog', log(1, 101, 'Bench'));
        await records.put('exerciselog', log(2, 101, 'Dip'));
        await records.put('exerciselog', log(3, 101, 'Curl'));
        await records.put('exerciselog', log(4, 102, 'Bench', ''));

        const out = await window.apiCallDirect('/api/workout/sessions/suggest-next?session_id=102&after=Bench');
        expect(out.map((r) => r.name)).toEqual(['Dip', 'Plank', 'Curl']);
        expect(out[1]).toEqual(expect.objectContaining({ body_part: 'core' }));
    });

    // bd med-plg: removing an exercise from TODAY's workout has to survive a
    // modal reopen. The modal re-materializes the plan on every open, so the
    // removal is recorded on the session's exercise_snapshot — never on the
    // variant, which every future session still reads.
    async function twoExerciseSession(window) {
        const { variants } = await makeRotatingGroup(window, ['Push']);
        const variantId = variants[0].id;
        for (const [i, name] of ['Bench', 'Row'].entries()) {
            await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variantId, exercise_name: name, target_sets: 3, target_reps_min: 8, order_index: i
            });
        }
        const session = (await window.apiCallDirect('/api/workout/sessions/next')).session;
        // Start it: the reported bug is about the session currently in progress,
        // which is the P0 (buildSessionResponse) branch of the next-workout card.
        await window.apiCall(`/api/workout/sessions/${session.id}/start`, 'POST');
        const planned = await window.apiCall(`/api/workout/exercises?variant_id=${variantId}`);
        return { session, variantId, planned };
    }

    it('planned-exercise/delete drops an un-logged planned exercise from this session only', async () => {
        const { window } = env;
        const { session, variantId, planned } = await twoExerciseSession(window);
        const row = planned.find((e) => e.exercise_name === 'Row');

        await window.apiCall('/api/workout/sessions/planned-exercise/delete', 'POST', {
            session_id: session.id, exercise_id: row.id, exercise_name: 'Row'
        });

        // Reopening the modal prefills from the snapshot, which no longer has it.
        const details = await window.apiCall(`/api/workout/sessions/details?id=${session.id}`);
        expect(details.session.exercise_snapshot.map((e) => e.exercise_name)).toEqual(['Bench']);

        // The variant is untouched: future sessions still plan both.
        const stillPlanned = await window.apiCall(`/api/workout/exercises?variant_id=${variantId}`);
        expect(stillPlanned.map((e) => e.exercise_name)).toEqual(['Bench', 'Row']);

        // ...and the next-workout card counts the session, not the variant.
        expect((await window.apiCallDirect('/api/workout/sessions/next')).exercises_count).toBe(1);
    });

    it('planned-exercise/delete keeps a logged exercise gone after its log is deleted', async () => {
        const { window } = env;
        const { session, planned } = await twoExerciseSession(window);
        const row = planned.find((e) => e.exercise_name === 'Row');

        const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: row.id, exercise_name: 'Row',
            sets_completed: 3, reps_completed: 8, weight_kg: 50, status: 'completed'
        });
        await window.apiCall(`/api/workout/sessions/logs/delete?id=${log.id}`, 'DELETE');
        await window.apiCall('/api/workout/sessions/planned-exercise/delete', 'POST', {
            session_id: session.id, exercise_id: row.id, exercise_name: 'Row'
        });

        const details = await window.apiCall(`/api/workout/sessions/details?id=${session.id}`);
        expect(details.logs).toEqual([]);
        // Without the snapshot write it would come back as an un-logged
        // placeholder carrying the plan targets.
        expect(details.session.exercise_snapshot.map((e) => e.exercise_name)).toEqual(['Bench']);
    });

    it('planned-exercise/delete matches legacy id-less snapshot rows by name', async () => {
        const { window, records } = env;
        const { session } = await twoExerciseSession(window);
        const stored = (await records.list('workoutsession')).find((s) => s.id === session.id);
        await records.put('workoutsession', {
            ...stored,
            exercise_snapshot: [{ exercise_name: 'Bench', order_index: 0 }, { exercise_name: 'Row', order_index: 1 }]
        });

        await window.apiCall('/api/workout/sessions/planned-exercise/delete', 'POST', {
            session_id: session.id, exercise_id: 0, exercise_name: 'Row'
        });

        const details = await window.apiCall(`/api/workout/sessions/details?id=${session.id}`);
        expect(details.session.exercise_snapshot.map((e) => e.exercise_name)).toEqual(['Bench']);
    });

    // bd med-4ca: re-completing a finished session is not cosmetic — it
    // re-stamped completed_at (winning LWW on a fresh clientTs) and re-ran the
    // non-idempotent tryAdvanceRotation, skipping a rotation variant.
    it('completing an already-completed session is a no-op — one rotation advance, original completed_at', async () => {
        const { window } = env;
        const { group, variants } = await makeRotatingGroup(window, ['Push', 'Pull', 'Legs']);
        const session = (await window.apiCallDirect('/api/workout/sessions/next')).session;
        await window.apiCall(`/api/workout/sessions/${session.id}/start`, 'POST');

        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
        const afterFirst = await window.apiCall(`/api/workout/sessions/details?id=${session.id}`);
        const cursorAfterFirst = await window.apiCall(`/api/workout/rotation/state?group_id=${group.id}`);
        expect(cursorAfterFirst.current_variant_id).toBe(variants[1].id);

        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        const afterSecond = await window.apiCall(`/api/workout/sessions/details?id=${session.id}`);
        expect(afterSecond.session.completed_at).toBe(afterFirst.session.completed_at);
        // The part with real data consequences: Push -> Pull, NOT Push -> Legs.
        const cursorAfterSecond = await window.apiCall(`/api/workout/rotation/state?group_id=${group.id}`);
        expect(cursorAfterSecond.current_variant_id).toBe(variants[1].id);
    });

    // bd med-909d: one workout moves the plan on once, however it was closed.
    describe('one workout, one step of the plan', () => {
        const cursor = async (group) => (await env.window.apiCall(`/api/workout/rotation/state?group_id=${group.id}`)).current_variant_id;
        // The stored row of the session the card shows.
        const today = async () => {
            const { id } = (await env.window.apiCallDirect('/api/workout/sessions/next')).session;
            return (await env.records.list('workoutsession')).find((s) => s.id === id);
        };
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const domain = () => createWorkoutDomain({ records: env.records, now: () => Date.now(), timeZone: zone });
        const rotation = async (group) => (await env.records.list('workoutrotation')).find((r) => r.group_id === group.id);
        // What a second device holds after a full sync.
        const copyOf = async (from) => createInMemoryRecordsPort(Object.fromEntries(await Promise.all(
            ['workoutgroup', 'workoutvariant', 'workoutrotation', 'workoutsession'].map(async (t) => [t, await from.list(t)])
        )));
        const act = {
            // The Telegram reminder's Skip, found by plan and day.
            tapSkip: (s) => domain().skipScheduledSession({ groupId: s.group_id, date: s.scheduled_date.slice(0, 10) }),
            appSkip: (s) => env.window.apiCall(`/api/workout/sessions/${s.id}/skip`, 'POST'),
            start: (s) => env.window.apiCall(`/api/workout/sessions/${s.id}/start`, 'POST'),
            // The app's Finish and the assistant's workouts.sessions.status.
            reopen: (s) => env.window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'in_progress' }),
            skipped: (s) => env.window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'skipped' }),
            done: (s) => env.window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' })
        };

        it.each([
            [['tapSkip', 'done'], 'completed'],
            [['appSkip', 'done'], 'completed'],
            [['done', 'tapSkip'], 'completed'],
            [['done', 'skipped'], 'skipped'],
            [['appSkip', 'appSkip'], 'skipped'],
            [['tapSkip', 'start', 'done'], 'completed'],
            [['tapSkip', 'reopen', 'done'], 'completed'],
            [['start', 'done', 'reopen', 'done'], 'completed'],
            [['tapSkip', 'start', 'tapSkip', 'done'], 'completed']
        ])('%j moves the plan on by one day', async (steps, status) => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            for (const step of steps) await act[step](session);
            const row = (await env.records.list('workoutsession')).find((s) => s.id === session.id);
            expect(row).toMatchObject({ status, variant_id: variants[0].id });
            expect(await cursor(group)).toBe(variants[1].id);
            expect((await env.window.apiCallDirect('/api/workout/sessions/next')).variant_id).toBe(variants[1].id);
        });

        it('a session closed by an older app, without the mark, is not counted again', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            await act.appSkip(session);
            const { moved_by_session_ids: mark, ...old } = await rotation(group);
            expect(mark).toEqual([session.id]);
            await env.records.put('workoutrotation', old);
            await act.done(session);
            expect(await cursor(group)).toBe(variants[1].id);
        });

        it.each([
            ['appSkip', 'workoutsession'], ['done', 'workoutsession'], ['appSkip', 'workoutrotation'], ['done', 'workoutrotation']
        ])('%s, the write of the %s fails: nothing is closed, doing it again closes the same day, one step in all', async (step, failing) => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            const put = env.records.put;
            env.records.put = async (type, r) => {
                if (type === failing && (r.id === session.id || type === 'workoutrotation')) throw new Error('stopped');
                return put(type, r);
            };
            const status = step === 'done' ? 'completed' : 'skipped';
            await expect(domain().setSessionStatus(session.id, status)).rejects.toThrow('stopped');
            env.records.put = put;
            expect((await env.records.list('workoutsession')).find((s) => s.id === session.id)).toMatchObject({ status: session.status, variant_id: variants[0].id });
            // The card and the plans page are read before the retry: they re-point open slots.
            await env.window.apiCallDirect('/api/workout/sessions/next');
            await domain().listPlans();
            await act[step](session);
            expect((await env.records.list('workoutsession')).find((s) => s.id === session.id)).toMatchObject({ status, variant_id: variants[0].id });
            expect(await cursor(group)).toBe(variants[1].id);
        });

        // bd med-ulqa: the plan has moved, the closing itself was not stored.
        const cutShort = async (step) => {
            const put = env.records.put;
            env.records.put = async (type, r) => {
                if (type === 'workoutsession' && ['skipped', 'completed'].includes(r.status)) throw new Error('stopped');
                return put(type, r);
            };
            await expect(step()).rejects.toThrow('stopped');
            env.records.put = put;
        };
        const card = () => env.window.apiCallDirect('/api/workout/sessions/next');
        const tapSkipToday = (group) => domain().skipScheduledSession({
            groupId: group.id, date: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date())
        });

        it.each(['tap again', 'done'])('a Telegram Skip cut short before the day has a row: the card keeps the day, then %s closes it', async (then) => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            await cutShort(() => tapSkipToday(group));
            expect(await cursor(group)).toBe(variants[1].id);
            const shown = await card();
            expect(shown).toMatchObject({ variant_id: variants[0].id, variant_name: 'Push', session: { is_today: true } });
            await (then === 'done' ? act.done(shown.session) : tapSkipToday(group));
            const row = (await env.records.list('workoutsession')).find((s) => s.id === shown.session.id);
            expect(row).toMatchObject({ status: then === 'done' ? 'completed' : 'skipped', variant_id: variants[0].id });
            expect(await cursor(group)).toBe(variants[1].id);
            expect((await card()).variant_id).toBe(variants[1].id);
        });

        it('a skip of an open card cut short: card, plans page and row keep the day, and Next day goes to the one after it', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            await cutShort(() => domain().skipSession(session.id));
            expect(await today()).toMatchObject({ id: session.id, status: 'pending', variant_id: variants[0].id });
            expect((await card()).variant_name).toBe('Push');
            expect((await domain().listPlans()).plans.find((p) => p.id === group.id).next.variant_id).toBe(variants[0].id);
            const { groupOccurrences } = workoutScheduleOccurrences({
                workoutGroups: await env.records.list('workoutgroup'),
                workoutVariants: await env.records.list('workoutvariant'),
                workoutRotations: await env.records.list('workoutrotation'),
                workoutSessions: await env.records.list('workoutsession'),
                timeZone: zone, now: Date.now()
            });
            // The reminder names the same day; the days after it are the plan's.
            expect(groupOccurrences.slice(0, 2).map((o) => o.variant.name)).toEqual(['Push', 'Pull']);

            await domain().nextVariant(session.id);
            expect(await cursor(group)).toBe(variants[1].id);
            expect((await rotation(group)).moved_by_session_ids).toEqual([]);
            expect((await card()).variant_name).toBe('Pull');
            await act.done(session); // the new day counts
            expect(await cursor(group)).toBe(variants[2].id);
        });

        it('Next day on it after another workout moved the plan further: the plan does not go back', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            await cutShort(() => domain().skipSession(session.id));
            await domain().skipScheduledSession({ groupId: group.id, date: '2020-01-01' });
            expect(await cursor(group)).toBe(variants[2].id);
            await domain().nextVariant(session.id);
            expect(await cursor(group)).toBe(variants[2].id);
            expect((await card()).variant_name).toBe('Legs');
        });

        // A snoozed reminder leaves its row 'notified', which the card finds another way.
        it.each(['pending', 'notified'])('the day of a skip cut short (%s) is deleted from the plan: card and row take the plan\'s position', async (status) => {
            const { variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            await env.records.put('workoutsession', { ...session, status });
            await cutShort(() => domain().skipSession(session.id));
            await domain().deleteVariant(variants[0].id);
            expect((await card()).variant_name).toBe('Pull');
            expect((await today()).variant_id).toBe(variants[1].id);
        });

        it.each(['completed', 'deleted'])('a Telegram Skip does not write over a day another tab just %s', async (how) => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const { listRaw } = env.records;
            const session = await today();
            if (how === 'completed') await act.done(session);
            else await domain().deleteSession(session.id);
            const at = (await rotation(group))?.current_variant_id;
            // The tap looked at the slot before the other tab's write.
            env.records.listRaw = async (type) => (type === 'workoutsession' ? [] : listRaw(type));
            await tapSkipToday(group);
            env.records.listRaw = listRaw;
            expect((await listRaw('workoutsession')).find((s) => s.recordId === session.recordId))
                .toMatchObject(how === 'completed' ? { status: 'completed', variant_id: variants[0].id } : { deleted: true });
            expect((await rotation(group))?.current_variant_id).toBe(at);
        });

        it('a plan without days left still closes its session', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push']);
            const session = await today();
            await domain().deleteVariant(variants[0].id);
            await act.done(session);
            expect((await env.records.list('workoutsession')).find((s) => s.id === session.id).status).toBe('completed');
            expect((await rotation(group))?.moved_by_session_ids ?? []).toEqual([]);
        });

        it('a workout finished in an older app and opened again is not counted again', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            await act.done(session);
            const { moved_by_session_ids: _mark, ...old } = await rotation(group);
            await env.records.put('workoutrotation', old);
            await act.reopen(session);
            await act.done(session);
            expect(await cursor(group)).toBe(variants[1].id);
        });

        it('a second device that has the new plan position but not yet the closed session does not move it again', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            const peer = await copyOf(env.records);
            await act.tapSkip(session);
            await peer.put('workoutrotation', await rotation(group));
            const there = createWorkoutDomain({ records: peer, now: () => Date.now(), timeZone: zone });
            await there.listPlans(); // re-points open slots, but not this one
            await there.setSessionStatus(session.id, 'completed');
            expect((await peer.list('workoutsession')).find((s) => s.id === session.id)).toMatchObject({ status: 'completed', variant_id: variants[0].id });
            expect((await peer.list('workoutrotation'))[0].current_variant_id).toBe(variants[1].id);
        });

        it('a workout corrected after the next one was closed is not counted again; the list keeps 10', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const first = await today();
            await act.tapSkip(first);
            const next = await today();
            await act.done(next);
            await act.reopen(first);
            await act.done(first);
            expect(await cursor(group)).toBe(variants[2].id);
            expect((await rotation(group)).moved_by_session_ids).toEqual([next.id, first.id]);

            await env.records.put('workoutrotation', { ...(await rotation(group)), moved_by_session_ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
            const third = await today();
            await act.done(third);
            expect((await rotation(group)).moved_by_session_ids).toEqual([third.id, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        });

        it('two devices closing the same workout offline agree on one step', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            const other = await copyOf(env.records);
            await act.tapSkip(session);
            await createWorkoutDomain({ records: other, now: () => Date.now() + 1000, timeZone: zone }).setSessionStatus(session.id, 'completed');
            for (const t of ['workoutrotation', 'workoutsession']) for (const r of await other.list(t)) await env.records.put(t, r);
            expect(await cursor(group)).toBe(variants[1].id);
            await act.done(session);
            expect(await cursor(group)).toBe(variants[1].id);
        });

        it('a day the user put back on the plan counts again: another variant picked for the slot', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const session = await today();
            await act.appSkip(session);
            await domain().cancelPreSkipSession(session.id); // open again
            await env.window.apiCall(`/api/workout/sessions/${session.id}/set-variant`, 'POST', { variant_id: variants[0].id });
            expect(await cursor(group)).toBe(variants[0].id);
            await act.done(session);
            expect(await cursor(group)).toBe(variants[1].id);
        });

        it('a second workout still counts: another day\'s session of the plan, and a second plan on the same day', async () => {
            const { group, variants } = await makeRotatingGroup(env.window, ['Push', 'Pull', 'Legs']);
            const first = await today();
            await act.tapSkip(first);
            await act.done(first);
            const next = await today();
            expect(next.id).not.toBe(first.id);
            await act.done(next);
            expect(await cursor(group)).toBe(variants[2].id);

            const second = await makeRotatingGroup(env.window, ['A', 'B'], '23:58');
            const other = await today();
            expect(other.group_id).toBe(second.group.id);
            await act.done(other);
            expect(await cursor(second.group)).toBe(second.variants[1].id);
            expect(await cursor(group)).toBe(variants[2].id);
        });
    });

    it('finishing a genuinely in-progress session still completes, advances rotation, and snapshots the plan', async () => {
        const { window } = env;
        const { group, variants } = await makeRotatingGroup(window, ['Push', 'Pull']);
        await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, order_index: 0
        });
        const session = (await window.apiCallDirect('/api/workout/sessions/next')).session;
        await window.apiCall(`/api/workout/sessions/${session.id}/start`, 'POST');

        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        const details = await window.apiCall(`/api/workout/sessions/details?id=${session.id}`);
        expect(details.session.status).toBe('completed');
        expect(details.session.completed_at).toBeTruthy();
        expect(details.session.exercise_snapshot.map((e) => e.exercise_name)).toEqual(['Bench']);
        expect((await window.apiCall(`/api/workout/rotation/state?group_id=${group.id}`)).current_variant_id)
            .toBe(variants[1].id);
    });

    it('planned-exercise/delete is a no-op for an ad-hoc session', async () => {
        const { window } = env;
        const adhoc = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;

        await window.apiCall('/api/workout/sessions/planned-exercise/delete', 'POST', {
            session_id: adhoc.id, exercise_id: 0, exercise_name: 'Bench'
        });

        const details = await window.apiCall(`/api/workout/sessions/details?id=${adhoc.id}`);
        expect(details.session.exercise_snapshot).toBeUndefined();
    });
});


// bd med-kuew — today's occurrence must survive its scheduled_time passing.
// Injected clock (not the shim harness) because the case is "now is after
// today's scheduled time", which the real wall clock cannot be pinned to.
describe('getNext keeps today\'s occurrence live after its scheduled time passes', () => {
    // Friday 2026-08-28 18:34 UTC; the group fires Mon/Wed/Fri/Sun at 18:00, so
    // today's 18:00 slot is 34 minutes in the past and Sunday is the next day.
    const NOW = Date.UTC(2026, 7, 28, 18, 34);
    const FRIDAY = '2026-08-28';
    const SUNDAY = '2026-08-30';

    function seed(sessions = []) {
        return createInMemoryRecordsPort({
            workoutgroup: [{
                recordId: 'group-1', clientTs: NOW, deleted: false, id: 1, user_id: 1, name: 'Evening 2',
                is_rotating: false, days_of_week: '[1,3,5,0]', scheduled_time: '18:00',
                notification_advance_minutes: 0, active: true,
                created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString()
            }],
            workoutvariant: [{
                recordId: 'variant-1', clientTs: NOW, deleted: false, id: 1, group_id: 1, name: 'Legs',
                rotation_order: 0, created_at: new Date(NOW).toISOString()
            }],
            workoutsession: sessions
        });
    }

    function session(date, status) {
        return {
            recordId: `session-1-${date}`, clientTs: NOW, deleted: false, id: 900, user_id: 1,
            group_id: 1, variant_id: 1, scheduled_date: `${date}T00:00:00Z`, scheduled_time: '18:00',
            status, started_at: null, completed_at: null, snoozed_until: null, snooze_count: 0,
            notification_message_id: null, notes: ''
        };
    }

    function domainOver(records) {
        return createWorkoutDomain({ records, now: () => NOW, timeZone: 'UTC' });
    }

    it('materializes today\'s pending session even though 18:00 already passed', async () => {
        const records = seed();

        const next = await domainOver(records).getNext();

        expect(next.session.scheduled_date.startsWith(FRIDAY)).toBe(true);
        expect(next.session.is_today).toBe(true);
        expect(next.session.status).toBe('pending');
        expect(next.group_name).toBe('Evening 2');
        const stored = await records.list('workoutsession');
        expect(stored.map((r) => r.recordId)).toEqual([`session-1-${FRIDAY}`]);
        expect(stored[0].id).toBe(next.session.id);
    });

    it('returns the existing pending session for today rather than a fresh one', async () => {
        const records = seed([session(FRIDAY, 'pending')]);

        const next = await domainOver(records).getNext();

        expect(next.session.id).toBe(900);
        expect(next.session.status).toBe('pending');
        expect(next.session.scheduled_date.startsWith(FRIDAY)).toBe(true);
        expect(await records.list('workoutsession')).toHaveLength(1);
    });

    it.each(['completed', 'skipped'])('skips today and returns Sunday when today is %s', async (status) => {
        const records = seed([session(FRIDAY, status)]);

        const next = await domainOver(records).getNext();

        expect(next.session.scheduled_date.startsWith(SUNDAY)).toBe(true);
        expect(next.session.is_today).toBe(false);
        expect(next.session.status).toBe('pending');
    });
});

describe('bd med-gmyf: starting a not-today session logs the workout for today', () => {
    // Wednesday 2026-08-26 17:40 UTC. The group fires Mon/Wed/Fri/Sun at 18:00,
    // and only Friday's session is materialized — the shape that let a Wednesday
    // workout be logged against Friday's slot.
    const NOW = Date.UTC(2026, 7, 26, 17, 40);
    const WEDNESDAY = '2026-08-26';
    const FRIDAY = '2026-08-28';

    function seed(sessions = [], rotations = []) {
        return createInMemoryRecordsPort({
            workoutgroup: [{
                recordId: 'group-1', clientTs: NOW, deleted: false, id: 1, user_id: 1, name: 'Evening',
                is_rotating: true, days_of_week: '[1,3,5,0]', scheduled_time: '18:00',
                notification_advance_minutes: 0, active: true,
                created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString()
            }],
            workoutvariant: [{
                recordId: 'variant-1', clientTs: NOW, deleted: false, id: 1, group_id: 1, name: 'Legs',
                rotation_order: 0, created_at: new Date(NOW).toISOString()
            }, {
                recordId: 'variant-2', clientTs: NOW, deleted: false, id: 2, group_id: 1, name: 'Push',
                rotation_order: 1, created_at: new Date(NOW).toISOString()
            }],
            workoutrotation: rotations,
            workoutsession: sessions
        });
    }

    function session(date, status, { id = 900, variantId = 2 } = {}) {
        return {
            recordId: `session-1-${date}`, clientTs: NOW, deleted: false, id, user_id: 1,
            group_id: 1, variant_id: variantId, scheduled_date: `${date}T00:00:00Z`, scheduled_time: '18:00',
            status, started_at: null, completed_at: null, snoozed_until: null, snooze_count: 0,
            notification_message_id: null, notes: ''
        };
    }

    function domainOver(records) {
        return createWorkoutDomain({ records, now: () => NOW, timeZone: 'UTC' });
    }

    it('re-keys the start onto today\'s slot and leaves Friday pending', async () => {
        const records = seed([session(FRIDAY, 'pending')]);

        await domainOver(records).startSession(900);

        const stored = await records.list('workoutsession');
        const friday = stored.find((s) => s.recordId === `session-1-${FRIDAY}`);
        const wednesday = stored.find((s) => s.recordId === `session-1-${WEDNESDAY}`);
        expect(friday.status).toBe('pending');
        expect(friday.started_at).toBeNull();
        expect(wednesday).toBeDefined();
        expect(wednesday.status).toBe('in_progress');
        expect(wednesday.variant_id).toBe(2);
        expect(wednesday.group_id).toBe(1);
        expect(wednesday.scheduled_time).toBe('18:00');
        expect(wednesday.scheduled_date.startsWith(WEDNESDAY)).toBe(true);
        expect(wednesday.id).not.toBe(900);

        const next = await domainOver(records).getNext();
        expect(next.session.id).toBe(wednesday.id);
        expect(next.session.status).toBe('in_progress');
        expect(next.session.is_today).toBe(true);
        expect(next.variant_name).toBe('Push');
    });

    it('leaves Friday\'s reminder in the horizon after the Wednesday start', async () => {
        const records = seed([session(FRIDAY, 'pending')]);
        await domainOver(records).startSession(900);

        const entries = computeReminderHorizon({
            timeZone: 'UTC', now: NOW,
            workoutStatus: { enabled: true },
            workoutGroups: await records.list('workoutgroup'),
            workoutVariants: await records.list('workoutvariant'),
            workoutExercises: [],
            workoutRotations: await records.list('workoutrotation'),
            workoutSessions: await records.list('workoutsession'),
        });

        const callbacks = entries.filter((e) => e.kind === 'workout').map((e) => e.callback);
        expect(callbacks).toContain('w:1:20260828');
        // Wednesday is in_progress now, so its own 18:00 fire is suppressed.
        expect(callbacks).not.toContain('w:1:20260826');
    });

    it('drops an elapsed snooze on the day it re-keys away from', async () => {
        const monday = { ...session('2026-08-24', 'notified'), snoozed_until: new Date(NOW - 3600e3).toISOString() };
        const records = seed([monday]);

        await domainOver(records).startSession(900);

        const stored = await records.list('workoutsession');
        expect(stored.find((s) => s.recordId === 'session-1-2026-08-24').snoozed_until).toBeNull();
        // PRIORITY 1 would otherwise keep re-serving Monday's elapsed snooze.
        const next = await domainOver(records).getNext();
        expect(next.session.is_today).toBe(true);
        expect(next.session.status).toBe('in_progress');
    });

    it('mints an ad-hoc session rather than reopening a finished day', async () => {
        const records = seed([
            session(WEDNESDAY, 'completed', { id: 901, variantId: 1 }),
            session(FRIDAY, 'pending')
        ]);

        await domainOver(records).startSession(900);

        const stored = await records.list('workoutsession');
        expect(stored.find((s) => s.recordId === `session-1-${WEDNESDAY}`).status).toBe('completed');
        expect(stored.find((s) => s.recordId === `session-1-${FRIDAY}`).status).toBe('pending');
        const adhoc = stored.filter((s) => s.group_id === -1);
        expect(adhoc).toHaveLength(1);
        expect(adhoc[0].status).toBe('in_progress');
        expect(adhoc[0].scheduled_date.startsWith(WEDNESDAY)).toBe(true);
    });

    // bd med-w0fe — a DELETED day is as unavailable as a finished one: the slot
    // holds a tombstone, so re-keying onto it would resurrect a day the user
    // removed. Same outcome as the completed case above: an ad-hoc session.
    it('mints an ad-hoc session rather than reopening a deleted day', async () => {
        const records = seed([
            session(WEDNESDAY, 'pending', { id: 901, variantId: 1 }),
            session(FRIDAY, 'pending')
        ]);
        await domainOver(records).deleteSession(901);

        await domainOver(records).startSession(900);

        const stored = await records.list('workoutsession');
        expect(stored.find((s) => s.recordId === `session-1-${WEDNESDAY}`)).toBeUndefined();
        expect(stored.find((s) => s.recordId === `session-1-${FRIDAY}`).status).toBe('pending');
        const adhoc = stored.filter((s) => s.group_id === -1);
        expect(adhoc).toHaveLength(1);
        expect(adhoc[0].status).toBe('in_progress');
    });

    // bd med-w0fe — deleting a day must silence its recurring reminder too. The
    // horizon used to see only live rows, so the deleted day read as "not
    // materialized yet" and kept firing while the card skipped it.
    it('drops the deleted day from the horizon and keeps the next occurrence', async () => {
        const records = seed([session(WEDNESDAY, 'pending', { id: 901, variantId: 1 })]);
        await domainOver(records).deleteSession(901);

        const entries = computeReminderHorizon({
            timeZone: 'UTC', now: NOW,
            workoutStatus: { enabled: true },
            workoutGroups: await records.list('workoutgroup'),
            workoutVariants: await records.list('workoutvariant'),
            workoutExercises: [],
            workoutRotations: await records.list('workoutrotation'),
            workoutSessions: await records.listRaw('workoutsession'),
        });

        const callbacks = entries.filter((e) => e.kind === 'workout').map((e) => e.callback);
        expect(callbacks).not.toContain('w:1:20260826');
        expect(callbacks).toContain('w:1:20260828');
    });

    it('starts today\'s own session in place, with no duplicate record', async () => {
        const records = seed([session(WEDNESDAY, 'pending', { id: 901, variantId: 1 })]);

        await domainOver(records).startSession(901);

        const stored = await records.list('workoutsession');
        expect(stored).toHaveLength(1);
        expect(stored[0].id).toBe(901);
        expect(stored[0].recordId).toBe(`session-1-${WEDNESDAY}`);
        expect(stored[0].status).toBe('in_progress');
        expect(stored[0].variant_id).toBe(1);
    });

    it('advances the rotation when the re-keyed session is completed', async () => {
        const records = seed([session(FRIDAY, 'pending', { variantId: 1 })], [{
            recordId: 'rotation-1', clientTs: NOW, deleted: false, group_id: 1,
            current_variant_id: 1, last_session_date: new Date(NOW).toISOString(),
            updated_at: new Date(NOW).toISOString()
        }]);
        const domain = domainOver(records);

        await domain.startSession(900);
        const wednesday = (await records.list('workoutsession'))
            .find((s) => s.recordId === `session-1-${WEDNESDAY}`);
        await domain.setSessionStatus(wednesday.id, 'completed');

        const rotation = (await records.list('workoutrotation'))[0];
        expect(rotation.current_variant_id).toBe(2);
        const stored = await records.list('workoutsession');
        expect(stored.find((s) => s.recordId === `session-1-${WEDNESDAY}`).status).toBe('completed');
        expect(stored.find((s) => s.recordId === `session-1-${FRIDAY}`).status).toBe('pending');
    });
});

// bd med-my8f — a future day materialized off the OLD rotation cursor must
// follow the cursor when the rotation advances, unless the user already
// touched that day. Injected clock: the case needs a real future slot.
describe('bd med-my8f: rotation advance re-points pending future sessions', () => {
    // Wednesday 2026-08-26 17:40 UTC; the group fires Mon/Wed/Fri/Sun at 18:00,
    // so Friday (D+2) is a genuine future slot.
    const NOW = Date.UTC(2026, 7, 26, 17, 40);
    const WEDNESDAY = '2026-08-26';
    const FRIDAY = '2026-08-28';

    function seed({ sessions = [], logs = [], currentVariantId = 1 } = {}) {
        return createInMemoryRecordsPort({
            workoutgroup: [{
                recordId: 'group-1', clientTs: NOW, deleted: false, id: 1, user_id: 1, name: 'Evening',
                is_rotating: true, days_of_week: '[1,3,5,0]', scheduled_time: '18:00',
                notification_advance_minutes: 0, active: true,
                created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString()
            }],
            workoutvariant: [{
                recordId: 'variant-1', clientTs: NOW, deleted: false, id: 1, group_id: 1, name: 'Legs',
                rotation_order: 0, created_at: new Date(NOW).toISOString()
            }, {
                recordId: 'variant-2', clientTs: NOW, deleted: false, id: 2, group_id: 1, name: 'Push',
                rotation_order: 1, created_at: new Date(NOW).toISOString()
            }],
            workoutexercise: [{
                recordId: 'exercise-2', clientTs: NOW, deleted: false, id: 12, variant_id: 2,
                exercise_name: 'Bench', target_sets: 3, target_reps_min: 8, order_index: 0
            }],
            workoutrotation: [{
                recordId: 'rotation-1', clientTs: NOW, deleted: false, group_id: 1,
                current_variant_id: currentVariantId, last_session_date: new Date(NOW).toISOString(),
                updated_at: new Date(NOW).toISOString()
            }],
            workoutsession: sessions,
            exerciselog: logs
        });
    }

    // clientTs 0 mirrors how getNext materializes a future slot (rule 12 floor).
    function session(date, status, { id = 900, variantId = 1, ...rest } = {}) {
        return {
            recordId: `session-1-${date}`, clientTs: 0, deleted: false, id, user_id: 1,
            group_id: 1, variant_id: variantId, scheduled_date: `${date}T00:00:00Z`, scheduled_time: '18:00',
            status, started_at: null, completed_at: null, snoozed_until: null, snooze_count: 0,
            notification_message_id: null, notes: '', ...rest
        };
    }

    function domainOver(records) {
        return createWorkoutDomain({ records, now: () => NOW, timeZone: 'UTC' });
    }

    async function storedFriday(records) {
        return (await records.list('workoutsession')).find((s) => s.recordId === `session-1-${FRIDAY}`);
    }

    it('re-points a pending future session to the advanced cursor on completion', async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'pending', { id: 901 }), session(FRIDAY, 'pending')]
        });

        await domainOver(records).setSessionStatus(901, 'completed');

        const friday = await storedFriday(records);
        expect(friday.variant_id).toBe(2);
        // Rule-12 floor: this is a blind rewrite of a record the user never
        // touched, so it must lose to any real action on that slot. It still
        // propagates — the real store's writeRecord promotes a floor write to
        // existing.clientTs + 1 (the in-memory port here stores it raw).
        expect(friday.clientTs).toBe(0);
        expect(friday.exercise_snapshot).toBeUndefined();
        expect(friday.status).toBe('pending');

        // Card and record now agree, and the plan renders off the new variant.
        const next = await domainOver(records).getNext();
        expect(next.session.id).toBe(900);
        expect(next.session.scheduled_date.startsWith(FRIDAY)).toBe(true);
        expect(next.variant_id).toBe(2);
        expect(next.variant_name).toBe('Push');
        expect(next.exercises_count).toBe(1);
    });

    it('setVariant re-points the untouched future pending at the floor; the cursor and slot stay now()', async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'pending', { id: 901 }), session(FRIDAY, 'pending')],
            currentVariantId: 2
        });

        await domainOver(records).setVariant(901, 1);

        expect((await records.list('workoutrotation'))[0]).toMatchObject({ current_variant_id: 1, clientTs: NOW });
        const wed = (await records.list('workoutsession')).find((s) => s.id === 901);
        expect(wed).toMatchObject({ variant_id: 1, clientTs: NOW });
        // Friday was on variant 1 already: the sweep leaves it alone.
        expect(await storedFriday(records)).toMatchObject({ variant_id: 1, clientTs: 0 });

        await domainOver(records).setVariant(901, 2);
        expect(await storedFriday(records)).toMatchObject({ variant_id: 2, clientTs: 0 });
    });

    it('setVariant on the current day writes nothing', async () => {
        const records = seed({ sessions: [session(WEDNESDAY, 'pending', { id: 901 })] });
        const put = vi.spyOn(records, 'put');

        await domainOver(records).setVariant(901, 1);

        expect(put).not.toHaveBeenCalled();
    });

    it('re-points on a skip-driven advance too', async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'pending', { id: 901 }), session(FRIDAY, 'pending')]
        });

        await domainOver(records).skipSession(901);

        expect((await storedFriday(records)).variant_id).toBe(2);
    });

    it('leaves an already-started future session alone', async () => {
        const records = seed({
            sessions: [
                session(WEDNESDAY, 'pending', { id: 901 }),
                session(FRIDAY, 'in_progress', { started_at: new Date(NOW).toISOString() })
            ]
        });

        await domainOver(records).setSessionStatus(901, 'completed');

        expect((await storedFriday(records)).variant_id).toBe(1);
    });

    it('leaves a future session with a customized snapshot alone', async () => {
        const snapshot = [{
            exercise_id: 7, exercise_name: 'Squat', target_sets: 3, target_reps_min: 5,
            target_reps_max: null, target_weight_kg: null, order_index: 0
        }];
        const records = seed({
            sessions: [
                session(WEDNESDAY, 'pending', { id: 901 }),
                session(FRIDAY, 'pending', { exercise_snapshot: snapshot })
            ]
        });

        await domainOver(records).setSessionStatus(901, 'completed');

        const friday = await storedFriday(records);
        expect(friday.variant_id).toBe(1);
        expect(friday.exercise_snapshot).toEqual(snapshot);
    });

    it('leaves a future session that already has logs alone', async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'pending', { id: 901 }), session(FRIDAY, 'pending')],
            logs: [{
                recordId: 'log-99', clientTs: NOW, deleted: false, id: 99, session_id: 900,
                exercise_id: 5, exercise_name: 'Row', status: 'completed', sets_completed: 3,
                reps_completed: 8, weight_kg: 40, logged_at: new Date(NOW).toISOString()
            }]
        });

        await domainOver(records).setSessionStatus(901, 'completed');

        expect((await storedFriday(records)).variant_id).toBe(1);
    });

    it('leaves a past pending day alone — only future slots follow the cursor', async () => {
        const records = seed({
            sessions: [session('2026-08-24', 'pending', { id: 902 }), session(WEDNESDAY, 'pending', { id: 901 })]
        });

        await domainOver(records).setSessionStatus(901, 'completed');

        const monday = (await records.list('workoutsession')).find((s) => s.recordId === 'session-1-2026-08-24');
        expect(monday.variant_id).toBe(1);
        expect(monday.clientTs).toBe(0);
    });

    // bd med-q6l3: today's row minted early off the old cursor, then a late
    // Skip on a past day advances it. The row must follow, or Start starts the
    // old variant while the card shows the new one.
    it("re-points today's untouched pending row on a late past-day skip, at the floor", async () => {
        const records = seed({
            sessions: [session('2026-08-24', 'pending', { id: 902 }), session(WEDNESDAY, 'pending', { id: 901 })]
        });

        await domainOver(records).skipSession(902);

        const wed = (await records.list('workoutsession')).find((s) => s.id === 901);
        expect(wed).toMatchObject({ variant_id: 2, clientTs: 0, status: 'pending' });
        const next = await domainOver(records).getNext();
        expect(next.session.id).toBe(901);
        expect(next.variant_id).toBe(2);
    });

    // bd med-qsq3 A: two devices moved the rotation offline and each re-pointed
    // today's row to clientTs 1 with its own variant. The cursor converged (it
    // is stamped now()); the row tie never would. getNext heals the row to the
    // cursor, so Start starts what the card shows.
    it("getNext heals today's untouched row that disagrees with the cursor (equal-stamp tie)", async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'pending', { id: 901, clientTs: 1 })],
            currentVariantId: 2
        });
        const putIfUnchanged = vi.spyOn(records, 'putIfUnchanged');

        const next = await domainOver(records).getNext();

        expect(next).toMatchObject({ variant_id: 2, session: { id: 901 } });
        expect(putIfUnchanged).toHaveBeenCalledWith('workoutsession',
            expect.objectContaining({ variant_id: 2, clientTs: 0 }), expect.objectContaining({ clientTs: 1 }));
        expect((await records.list('workoutsession')).find((s) => s.id === 901).variant_id).toBe(2);

        // Agreeing now: a second read writes nothing.
        putIfUnchanged.mockClear();
        await domainOver(records).getNext();
        expect(putIfUnchanged).not.toHaveBeenCalled();
    });

    // Argus round 1: a notified row (P0 card, rendered off the row) re-pointed at
    // its real clientTs + 1 ties the same way; the card heals it too.
    it("getNext heals today's notified row tied off the cursor (P0 card)", async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'notified', { id: 901, clientTs: NOW + 1 })],
            currentVariantId: 2
        });

        const next = await domainOver(records).getNext();

        expect(next).toMatchObject({ variant_id: 2, session: { id: 901, status: 'notified' } });
        expect((await records.list('workoutsession')).find((s) => s.id === 901).variant_id).toBe(2);
    });

    // Breakage review: deleteVariant leaves the cursor on the dead day. The P0
    // card keeps the row's own live variant and nothing is written.
    it('getNext never heals a row onto a deleted cursor variant', async () => {
        const records = seed({
            sessions: [session(WEDNESDAY, 'notified', { id: 901, clientTs: NOW + 1 })],
            currentVariantId: 2
        });
        await records.del('workoutvariant', 'variant-2');
        const putIfUnchanged = vi.spyOn(records, 'putIfUnchanged');

        const next = await domainOver(records).getNext();

        expect(next).toMatchObject({ variant_id: 1, variant_name: 'Legs', session: { id: 901 } });
        expect(putIfUnchanged).not.toHaveBeenCalled();
    });

    it('getNext does not heal a slot that has logs, nor a flat plan', async () => {
        const logged = seed({
            sessions: [session(WEDNESDAY, 'pending', { id: 901 })],
            currentVariantId: 2,
            logs: [{
                recordId: 'log-99', clientTs: NOW, deleted: false, id: 99, session_id: 901,
                exercise_id: 5, exercise_name: 'Row', status: 'completed', sets_completed: 3,
                reps_completed: 8, weight_kg: 40, logged_at: new Date(NOW).toISOString()
            }]
        });
        await domainOver(logged).getNext();
        expect((await logged.list('workoutsession')).find((s) => s.id === 901).variant_id).toBe(1);

        // A flat group's card shows its first day; a picked day (variant 2) stands.
        const flat = seed({ sessions: [session(WEDNESDAY, 'pending', { id: 901, variantId: 2 })] });
        const group = (await flat.list('workoutgroup'))[0];
        await flat.put('workoutgroup', { ...group, is_rotating: false });
        await domainOver(flat).getNext();
        expect((await flat.list('workoutsession')).find((s) => s.id === 901).variant_id).toBe(2);
    });

    // Argus P1: a Start landing between moveRotation's read and its write (a
    // second tab, a pulled op) must survive; through the stamping port a plain
    // floored put would be promoted over it and wipe started_at.
    it("a Start that lands mid-sweep keeps today's row: the re-point is compare-and-swap", async () => {
        const base = seed();
        const records = createStampingRecordsPort({
            workoutgroup: await base.list('workoutgroup'),
            workoutvariant: await base.list('workoutvariant'),
            workoutexercise: await base.list('workoutexercise'),
            workoutrotation: await base.list('workoutrotation'),
            workoutsession: [session('2026-08-24', 'pending', { id: 902 }), session(WEDNESDAY, 'pending', { id: 901 })]
        });
        const started = {
            ...session(WEDNESDAY, 'in_progress', { id: 901 }), started_at: new Date(NOW).toISOString(), clientTs: NOW
        };
        let armed = false;
        const put = records.put;
        records.put = async (type, rec) => {
            if (type === 'workoutrotation') armed = true;
            return put(type, rec);
        };
        const list = records.list;
        records.list = async (type) => {
            const rows = await list(type);
            if (armed && type === 'workoutsession') {
                armed = false;
                await put('workoutsession', started);
            }
            return rows;
        };

        await domainOver(records).skipSession(902);

        const wed = (await list('workoutsession')).find((s) => s.id === 901);
        expect(wed).toMatchObject({ status: 'in_progress', started_at: started.started_at, variant_id: 1, clientTs: NOW });
    });

    it("leaves today's started row alone on a late past-day skip", async () => {
        const records = seed({
            sessions: [
                session('2026-08-24', 'pending', { id: 902 }),
                session(WEDNESDAY, 'in_progress', { id: 901, started_at: new Date(NOW).toISOString() })
            ]
        });

        await domainOver(records).skipSession(902);

        expect((await records.list('workoutsession')).find((s) => s.id === 901).variant_id).toBe(1);
    });

    // bd med-q6l3: the same minted slots are planned days, not sessions — the
    // list (workouts.sessions.list, Timeline source) hides them until touched.
    it('listSessions hides never-started pending slots and keeps started, logged and acted-on rows', async () => {
        const records = seed({
            sessions: [
                session('2026-08-24', 'completed', { id: 902 }),
                session('2026-08-25', 'pending', { id: 903, recordId: 'session-1-2026-08-25' }),
                session(WEDNESDAY, 'pending', { id: 901 }),
                session(FRIDAY, 'pending', { id: 900, started_at: new Date(NOW).toISOString() }),
                session('2026-08-30', 'pending', { id: 904, recordId: 'session-1-2026-08-30' }),
                session('2026-08-31', 'notified', { id: 905, recordId: 'session-1-2026-08-31' })
            ],
            logs: [{
                recordId: 'log-99', clientTs: NOW, deleted: false, id: 99, session_id: 904,
                exercise_id: 5, exercise_name: 'Row', status: 'completed', sets_completed: 3,
                reps_completed: 8, weight_kg: 40, logged_at: new Date(NOW).toISOString()
            }]
        });
        const domain = domainOver(records);

        const ids = (await domain.listSessions(30)).map((v) => v.session.id).sort();
        expect(ids).toEqual([900, 902, 904, 905]);
        // The limit counts listed rows only.
        expect(await domain.listSessions(4)).toHaveLength(4);
        // getNext still finds the hidden slot.
        expect((await domain.getNext()).session.id).toBe(901);
    });
});

// bd med-egzd — a late Finish of a past-day session (History's unfinished-row
// affordance, or the MCP status op) books completed_at on the session's own
// day, not on the tidy-up day. Injected clock + a UTC-8 zone so the local-noon
// fallback is pinned to land on scheduled_date's UTC day too.
describe('bd med-egzd: late Finish backdates completed_at to the session day', () => {
    const TZ = 'Etc/GMT+8'; // UTC-8, no DST
    const NOW = Date.UTC(2026, 9, 8, 18, 0); // 2026-10-08 10:00 local
    const TODAY = '2026-10-08';
    const YESTERDAY = '2026-10-07';

    function seed({ sessions = [], logs = [] } = {}) {
        return createInMemoryRecordsPort({
            workoutgroup: [{
                recordId: 'group-1', clientTs: 1, deleted: false, id: 1, user_id: 1, name: 'PPL',
                is_rotating: true, days_of_week: EVERY_DAY, scheduled_time: '18:00',
                notification_advance_minutes: 0, active: true
            }],
            workoutvariant: ['Push', 'Pull', 'Legs'].map((name, i) => ({
                recordId: `variant-${i + 1}`, clientTs: 1, deleted: false, id: i + 1, group_id: 1, name,
                rotation_order: i
            })),
            workoutrotation: [{
                recordId: 'rotation-1', clientTs: 1, deleted: false, group_id: 1, current_variant_id: 1,
                last_session_date: null, updated_at: null
            }],
            workoutsession: sessions,
            exerciselog: logs
        });
    }

    function session(date, extra = {}) {
        return {
            recordId: `session-1-${date}`, clientTs: 1, deleted: false, id: date === TODAY ? 901 : 900,
            user_id: 1, group_id: 1, variant_id: 1, scheduled_date: `${date}T00:00:00-08:00`,
            scheduled_time: '18:00', status: 'in_progress', started_at: null, completed_at: null,
            snoozed_until: null, snooze_count: 0, notification_message_id: null, notes: '', ...extra
        };
    }

    function log(id, loggedAt, deleted = false) {
        return {
            recordId: `log-${id}`, clientTs: 1, deleted, id, session_id: 900, exercise_id: 0,
            exercise_name: `Ex ${id}`, sets_completed: 3, reps_completed: 8, weight_kg: 50,
            status: 'completed', notes: '', logged_at: loggedAt
        };
    }

    const domainOver = (records) => createWorkoutDomain({ records, now: () => NOW, timeZone: TZ });
    const stored = async (records, id) => (await records.list('workoutsession')).find((s) => s.id === id);

    it('same-day Finish keeps completed_at = now', async () => {
        const records = seed({ sessions: [session(TODAY, { started_at: '2026-10-08T17:00:00.000Z' })] });
        await domainOver(records).setSessionStatus(901, 'completed');
        const s = await stored(records, 901);
        expect(s.completed_at).toBe(new Date(NOW).toISOString());
        expect(s.clientTs).toBe(NOW);
    });

    it('past-day Finish takes the latest live log instant; clientTs stays now', async () => {
        const records = seed({
            sessions: [session(YESTERDAY, { started_at: '2026-10-07T19:00:00.000Z' })],
            logs: [
                log(1, '2026-10-07T19:10:00.000Z'),
                log(2, '2026-10-07T19:40:00.000Z'),
                log(3, '2026-10-07T23:00:00.000Z', true) // tombstoned: ignored
            ]
        });
        await domainOver(records).setSessionStatus(900, 'completed');
        const s = await stored(records, 900);
        expect(s.status).toBe('completed');
        expect(s.completed_at).toBe('2026-10-07T19:40:00.000Z');
        expect(s.clientTs).toBe(NOW);
    });

    it('past-day Finish with no logs falls back to started_at', async () => {
        const records = seed({ sessions: [session(YESTERDAY, { started_at: '2026-10-07T18:30:00.000Z' })] });
        await domainOver(records).setSessionStatus(900, 'completed');
        expect((await stored(records, 900)).completed_at).toBe('2026-10-07T18:30:00.000Z');
    });

    it('past-day Finish with no logs and no started_at lands on local noon of scheduled_date', async () => {
        const records = seed({ sessions: [session(YESTERDAY, { status: 'pending' })] });
        await domainOver(records).setSessionStatus(900, 'completed');
        const completedAt = (await stored(records, 900)).completed_at;
        expect(completedAt).toBe('2026-10-07T20:00:00.000Z'); // 12:00 at UTC-8
        expect(completedAt.slice(0, 10)).toBe(YESTERDAY);
    });

    it('a late Finish advances the rotation exactly once and the next card shows the advanced variant', async () => {
        const records = seed({
            sessions: [
                session(YESTERDAY, { started_at: '2026-10-07T19:00:00.000Z' }),
                session(TODAY, { status: 'pending' })
            ]
        });
        const domain = domainOver(records);
        await domain.setSessionStatus(900, 'completed');
        await domain.setSessionStatus(900, 'completed'); // second Finish: no-op
        expect((await domain.getRotationState(1)).current_variant_id).toBe(2);

        const next = await domain.getNext();
        expect(next.session.scheduled_date.startsWith(TODAY)).toBe(true);
        expect(next.variant_id).toBe(2);
    });
});

// med-jqrf.2 (Argus P2): the Plans tab's "today / tomorrow" comes from the
// domain, counted in the workout timezone, never from the device's calendar.
describe('listPlans next.days_away is counted in the workout timezone', () => {
    // 2026-11-04 00:30 UTC is still 2026-11-03 19:30 in New York.
    const NOW = Date.UTC(2026, 10, 4, 0, 30);

    function seed() {
        return createInMemoryRecordsPort({
            workoutgroup: [{
                recordId: 'group-1', clientTs: NOW, deleted: false, id: 1, user_id: 1, name: 'Morning mobility',
                is_rotating: false, days_of_week: '[3]', scheduled_time: '07:30', // Wednesdays only
                notification_advance_minutes: 0, active: true,
                created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString()
            }],
            workoutvariant: [{
                recordId: 'variant-1', clientTs: NOW, deleted: false, id: 1, group_id: 1, name: 'Mobility',
                rotation_order: 0, created_at: new Date(NOW).toISOString()
            }],
        });
    }

    it('a 2026-11-04 07:30 slot is tomorrow in New York even where the device calendar already says 2026-11-04', async () => {
        const domain = createWorkoutDomain({ records: seed(), now: () => NOW, timeZone: 'America/New_York' });
        const [plan] = (await domain.listPlans()).plans;
        expect(plan.next).toMatchObject({ date: '2026-11-04', time: '07:30', days_away: 1 });
    });

    it('the same instant in UTC: the 07:30 slot is later today', async () => {
        const domain = createWorkoutDomain({ records: seed(), now: () => NOW, timeZone: 'UTC' });
        const [plan] = (await domain.listPlans()).plans;
        expect(plan.next).toMatchObject({ date: '2026-11-04', days_away: 0 });
    });
});

// bd med-puzn: a workout never lowers the plan's number of sets, running or
// finished; more sets raise it. Measured through the real domain and the real
// session takeover.
describe('cloud shim contract — a workout keeps its planned sets (med-puzn)', () => {
    const WEEK_MS = 7 * 24 * 3600 * 1000;
    let env;
    let records;
    let cache;
    let clock;

    // A fresh page over the same stored vault: new JSDOM, newly evaluated
    // scripts, a new api shim. Only `records` (the vault) and the ApiCache map
    // (IndexedDB in a real browser) survive.
    function boot() {
        env = loadCloudShimFrontendEnv({
            withWorkout: true, wrapApiCallDirect: true, records,
            // Moves on with each reading: ids are the millisecond plus three random
            // digits, so on a clock that stands still a plan row and a library row
            // get the same id once in about a thousand runs, and count as one.
            now: () => clock++,
        });
        records = env.records;
        cache = installApiCache(env.window, cache ? Object.fromEntries(cache) : {});
        return env.window;
    }
    async function reload() {
        await idle(); // let fire-and-forget card reads land before the page dies
        env.cleanup();
        const w = boot();
        expect(w.WorkoutSessionsState.ui).toBeFalsy(); // ui.targets is gone
        return w;
    }

    beforeEach(() => {
        records = null;
        cache = null;
        clock = Date.now();
        // Same best-effort relay stub as the suite above (cancel-refire).
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        boot();
    });
    afterEach(async () => {
        await idle();
        delete globalThis.fetch;
        env.cleanup();
        env = null;
    });

    // Bench: no progression rule (the default, "mirror"). Squat: linear control.
    async function startWorkout() {
        const w = env.window;
        const group = await w.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Full body', days_of_week: EVERY_DAY, scheduled_time: '23:59',
        });
        const variant = await w.apiCall('/api/workout/variants/create', 'POST', { group_id: group.id, name: 'A' });
        const plan = { variant_id: variant.id, target_sets: 3, target_reps_min: 5, target_reps_max: 8, target_weight_kg: 50 };
        const bench = await w.apiCall('/api/workout/exercises/create', 'POST', { ...plan, exercise_name: 'Bench', order_index: 0 });
        const squat = await w.apiCall('/api/workout/exercises/create', 'POST', {
            ...plan, exercise_name: 'Squat', order_index: 1, progression_rule: { type: 'linear', increment_kg: 2.5 },
        });
        const session = await startNext();
        return { variant, bench, squat, session };
    }
    async function startNext() {
        const w = env.window;
        const next = await w.apiCallDirect('/api/workout/sessions/next');
        await w.apiCall(`/api/workout/sessions/${next.session.id}/start`, 'POST');
        return next.session.id;
    }
    const open = (id) => env.window.showWorkoutSessionModal(id);
    const card = (i) => {
        env.window._showSessionExercise(i);
        return env.document.getElementById(`exercise-log-${i}`);
    };
    // [done, open] set rows on exercise i's card.
    const rows = (i) => {
        const all = card(i).querySelectorAll('.wg-set');
        const done = card(i).querySelectorAll('.wg-set--done').length;
        return [done, all.length - done];
    };
    // Tap the tick (or un-tick) on one row, then wait for "saved".
    async function tap(i, row, { save = true } = {}) {
        card(i).querySelector(`.wg-set[data-row="${row}"] .wg-set__done`).click();
        if (save) expect(await env.window.flushPendingAutosave()).toBe(true);
    }
    const addSet = (i) => card(i).querySelector('.wg-workouts-session-exercise__add-set').click();
    async function planSets(variant) {
        const list = await env.window.apiCall(`/api/workout/exercises?variant_id=${variant.id}`);
        return ['Bench', 'Squat'].map((n) => list.find((e) => e.exercise_name === n).target_sets);
    }
    async function finish() {
        const done = env.window.finishWorkoutSession();
        const btn = await vi.waitFor(() => {
            const el = env.document.querySelector('.mt-confirm-modal__confirm');
            expect(el).not.toBeNull();
            return el;
        });
        const text = env.document.querySelector('.wg-workouts-session-finish__left').textContent;
        btn.click();
        await done;
        return text;
    }
    async function oneSetOfEachTicked() {
        const ids = await startWorkout();
        await open(ids.session);
        expect(await planSets(ids.variant)).toEqual([3, 3]); // before the tick
        await tap(0, 0);
        await tap(1, 0);
        expect(await planSets(ids.variant)).toEqual([3, 3]);
        expect([rows(0), rows(1)]).toEqual([[1, 2], [1, 2]]);
        return ids;
    }
    async function nextSessionRows(variant) {
        clock += WEEK_MS;
        const id = await startNext();
        await open(id);
        const out = { plan: await planSets(variant), bench: rows(0), squat: rows(1) };
        return out;
    }

    it('a. reload with 1 of 3 ticked keeps the 2 open rows', async () => {
        const { variant, session } = await oneSetOfEachTicked();
        await reload();
        await open(session);
        expect([rows(0), rows(1)]).toEqual([[1, 2], [1, 2]]);
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    it('a. reload with 2 of 3 ticked keeps the third row', async () => {
        const { variant, session } = await startWorkout();
        await open(session);
        for (const i of [0, 1]) for (const r of [0, 1]) await tap(i, r);
        expect(await planSets(variant)).toEqual([3, 3]);
        await reload();
        await open(session);
        expect([rows(0), rows(1)]).toEqual([[2, 1], [2, 1]]);
    });

    it('a. control: minimise and reopen without a reload keeps the rows', async () => {
        const { session } = await oneSetOfEachTicked();
        await env.window.closeWorkoutSessionModal();
        await open(session);
        expect([rows(0), rows(1)]).toEqual([[1, 2], [1, 2]]);
    });

    // One finished workout per week, all 3 sets at 50 kg.
    async function finishedWeek(id) {
        await open(id);
        for (let r = 0; r < 3; r++) await tap(0, r);
        await finish();
        clock += WEEK_MS;
    }

    it('a. opening a past session from History and coming back keeps the rows (no reload)', async () => {
        const { variant, session: past } = await startWorkout();
        await finishedWeek(past);
        const session = await startNext();
        await open(session);
        await tap(0, 0);
        await tap(1, 0);
        expect([rows(0), rows(1)]).toEqual([[1, 2], [1, 2]]);
        await env.window.closeWorkoutSessionModal();
        await open(past);
        await env.window.closeWorkoutSessionModal();
        await open(session);
        expect(env.window.WorkoutSessionsState.data.id).toBe(session);
        expect([rows(0), rows(1)]).toEqual([[1, 2], [1, 2]]);
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    it('b. reload, finish early: the dialog names every open set and next time is planned with 3', async () => {
        const { variant, session } = await oneSetOfEachTicked();
        await reload();
        await open(session);
        expect(await finish()).toContain('Sets left: 4, across Bench and Squat.');
        expect(await planSets(variant)).toEqual([3, 3]);
        expect(await nextSessionRows(variant)).toEqual({ plan: [3, 3], bench: [0, 3], squat: [0, 3] });
    });

    it('b. finishing early without a reload keeps the plan at 3; History shows the open rows', async () => {
        const { variant, session } = await oneSetOfEachTicked();
        expect(await finish()).toContain('Sets left: 4, across Bench and Squat.');
        await reload();
        await open(session);
        // The completion snapshot copies the plan, so the sets not done show as
        // open rows (Squat, whose plan never shrank, showed them before too).
        expect([rows(0), rows(1)]).toEqual([[1, 2], [1, 2]]);
        expect(await nextSessionRows(variant)).toEqual({ plan: [3, 3], bench: [0, 3], squat: [0, 3] });
    });

    it('b. skipping after one tick keeps the plan at 3', async () => {
        const { variant, session } = await oneSetOfEachTicked();
        await env.window.apiCall(`/api/workout/sessions/status?id=${session}`, 'PUT', { status: 'skipped' });
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    it('c. a fourth set raises the plan at once, and un-ticking or finishing does not lower it', async () => {
        const { variant, session } = await startWorkout();
        await open(session);
        for (const i of [0, 1]) {
            addSet(i);
            for (let r = 0; r < 4; r++) await tap(i, r);
        }
        expect(await planSets(variant)).toEqual([4, 3]); // linear never writes the count
        await tap(0, 3);
        expect(await planSets(variant)).toEqual([4, 3]);
        await finish();
        expect(await planSets(variant)).toEqual([4, 3]);
    });

    it('c. a plan already at 1 stays at 1 until more sets are logged', async () => {
        const { variant, bench, session } = await startWorkout();
        await env.window.apiCall(`/api/workout/exercises/update?id=${bench.id}`, 'PUT', {
            exercise_name: 'Bench', target_sets: 1, target_reps_min: 5, target_reps_max: 8, target_weight_kg: 50, order_index: 0,
        });
        await open(session);
        await tap(0, 0);
        await reload();
        await open(session);
        expect(rows(0)).toEqual([1, 0]);
        expect(await planSets(variant)).toEqual([1, 3]);
        addSet(0);
        await tap(0, 1);
        expect(await planSets(variant)).toEqual([2, 3]);
    });

    it.each([[0], [null]])('c. a plan row with target_sets %s takes the first logged count', async (unset) => {
        const { variant, bench, session } = await startWorkout();
        const row = (await records.list('workoutexercise')).find((r) => r.id === bench.id);
        await records.put('workoutexercise', { ...row, target_sets: unset });
        await env.window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session, exercise_id: bench.id, exercise_name: 'Bench', status: 'completed',
            target_sets: 2, target_reps_min: 5, target_weight_kg: 50,
        });
        expect(await planSets(variant)).toEqual([2, 3]);
    });

    it('c. a flat log with fewer sets (an assistant\'s write) moves weight and reps, not the count', async () => {
        const { variant, bench, session } = await startWorkout();
        const { id } = await env.window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session, exercise_id: bench.id, exercise_name: 'Bench', status: 'completed',
            target_sets: 2, target_reps_min: 6, target_weight_kg: 52.5,
        });
        await env.window.apiCall('/api/workout/sessions/logs/update', 'POST', {
            id, sets_completed: 1, reps_completed: 7, weight_kg: 55,
        });
        const plan = (await env.window.apiCall(`/api/workout/exercises?variant_id=${variant.id}`)).find((e) => e.id === bench.id);
        expect(plan).toMatchObject({ target_sets: 3, target_reps_min: 7, target_weight_kg: 55 });
        // Neither dry run shows a set count for a no-rule exercise.
        expect((await env.window.apiCallDirect('/api/workout/progression-preview')).exercises).toEqual([]);
        const suggested = await env.window.apiCallDirect(`/api/workout/exercises/suggest-target?name=Bench&exercise_id=${bench.id}`);
        expect(suggested.target_weight_kg).toBeGreaterThan(0);
        expect(suggested).not.toHaveProperty('target_sets');
    });

    it('c. an open row removed mid-workout leaves the plan alone and is back after a reload', async () => {
        const { variant, session } = await oneSetOfEachTicked();
        const removed = env.window._deleteSessionSet(0, 2);
        await vi.waitFor(() => expect(env.document.querySelector('.mt-confirm-modal__confirm')).not.toBeNull());
        env.document.querySelector('.mt-confirm-modal__confirm').click();
        await removed;
        expect(rows(0)).toEqual([1, 1]);
        expect(await planSets(variant)).toEqual([3, 3]);
        await reload();
        await open(session);
        expect(rows(0)).toEqual([1, 2]);
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    it('d. a second page on the same vault (stands for a second synced device) shows all 3 rows', async () => {
        const { session } = await oneSetOfEachTicked();
        const first = env;
        cache = null;
        boot(); // the first page stays open
        await open(session);
        const seen = [rows(0), rows(1)];
        first.cleanup(); // before the assertion: a leaked page's timers fail later tests
        expect(seen).toEqual([[1, 2], [1, 2]]);
    });

    it('e. tick then un-tick (both saved), reload: all 3 rows are open again', async () => {
        const { variant, session } = await startWorkout();
        await open(session);
        await tap(0, 0);
        await tap(1, 0);
        await tap(0, 0);
        await tap(1, 0);
        expect([rows(0), rows(1)]).toEqual([[0, 3], [0, 3]]);
        expect(await planSets(variant)).toEqual([3, 3]);
        await reload();
        await open(session);
        expect([rows(0), rows(1)]).toEqual([[0, 3], [0, 3]]);
    });

    // bd med-zn77: the page is hidden (phone locked, app switched) or left inside
    // the 800 ms autosave wait. The waiting save goes out at once.
    it.each(['visibilitychange', 'pagehide'])('all 3 ticked, %s inside the 800 ms autosave wait, then the page dies: the third set is done', async (event) => {
        const { variant, session } = await startWorkout();
        await open(session);
        await tap(0, 0);
        await tap(0, 1);
        await tap(0, 2, { save: false });
        if (event === 'pagehide') {
            env.window.dispatchEvent(new env.window.Event('pagehide'));
        } else {
            Object.defineProperty(env.document, 'hidden', { configurable: true, value: true });
            env.document.dispatchEvent(new env.window.Event('visibilitychange'));
        }
        await reload(); // waits for no timer
        await open(session);
        expect(rows(0)).toEqual([3, 0]);
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    // bd med-3i4z, med-f29p: the Notes field reports a change only once it is left.
    // None of these leave it, and the phone's Back or lock does not either.
    describe('a note still being typed', () => {
        const field = () => env.document.querySelector('#exercise-log-0 .wg-workouts-session-exercise__field--notes input');
        function type(text) {
            field().focus();
            field().value = text;
        }
        const LEAVE = {
            Back: () => env.window.closeWorkoutSessionModal(),
            pagehide: () => env.window.dispatchEvent(new env.window.Event('pagehide')),
            hide() {
                Object.defineProperty(env.document, 'hidden', { configurable: true, value: true });
                env.document.dispatchEvent(new env.window.Event('visibilitychange'));
            },
        };
        const stored = async (session) => (await env.window.apiCallDirect(`/api/workout/sessions/details?id=${session}`))
            .logs.find((l) => l.exercise_name === 'Bench');
        // The notes of every log written from here on.
        function written() {
            const put = vi.spyOn(records, 'put');
            return () => put.mock.calls.filter(([recordType]) => recordType === 'exerciselog').map(([, row]) => row.notes || '');
        }

        it.each(['Back', 'hide', 'pagehide'].flatMap((how) => [[how, 0], [how, 1]]))('%s with %i sets done: one save, there after the page died', async (how, done) => {
            const { session } = await startWorkout();
            await open(session);
            if (done) await tap(0, 0);
            const writes = written();
            type('left knee');
            await LEAVE[how]();
            if (how !== 'Back') {
                expect(env.document.activeElement).toBe(field()); // the person comes back to it
                expect(field().value).toBe('left knee');
            }
            await idle();
            expect(writes()).toEqual(['left knee']);
            // The field's own change comes later: nothing new in it.
            field().dispatchEvent(new env.window.Event('change'));
            expect(await env.window.flushPendingAutosave()).toBe(true);
            expect(writes()).toEqual(['left knee']);
            await reload();
            await open(session);
            expect(field().value).toBe('left knee');
            expect(rows(0)).toEqual([done, 3 - done]);
        });

        it('typed while a save is in flight: both are stored, one save after the other', async () => {
            const { session } = await startWorkout();
            await open(session);
            await tap(0, 0);
            const real = records.put.bind(records);
            let running = 0;
            let most = 0;
            const writes = [];
            vi.spyOn(records, 'put').mockImplementation(async (recordType, row) => {
                if (recordType !== 'exerciselog') return real(recordType, row);
                writes.push([row.sets_completed, row.notes || '']);
                running++;
                most = Math.max(most, running);
                await new Promise((r) => { setTimeout(r, 20); });
                try { return await real(recordType, row); } finally { running--; }
            });
            await tap(0, 1, { save: false });
            const first = env.window.flushPendingAutosave();
            await vi.waitFor(() => expect(running).toBe(1), { interval: 1 });
            type('left knee');
            LEAVE.hide();
            expect(running).toBe(1); // still the first one
            expect(await first).toBe(true);
            expect(await env.window.flushPendingAutosave()).toBe(true);
            expect(most).toBe(1);
            expect(writes).toEqual([[2, ''], [2, 'left knee']]);
            expect(await stored(session)).toMatchObject({ notes: 'left knee', sets_completed: 2 });
        });

        it('the logs are read again under the field, then Back: stored', async () => {
            const { session } = await startWorkout();
            await open(session);
            type('left knee');
            const st = env.window.WorkoutSessionsState;
            st.logs = st.logs.map((l) => ({ ...l })); // as showWorkoutSessionModal, before it draws
            await LEAVE.Back();
            expect((await stored(session)).notes).toBe('left knee');
        });

        it('typed on an exercise just added, while its save and the re-read run, then Back: stored', async () => {
            const { session } = await startWorkout();
            await open(session);
            const real = records.put.bind(records);
            vi.spyOn(records, 'put').mockImplementation(async (recordType, row) => {
                if (recordType === 'exerciselog') await new Promise((r) => { setTimeout(r, 200); });
                return real(recordType, row);
            });
            const adding = env.window.saveNewSessionExercise({ name: 'Dip' });
            const input = await vi.waitFor(() => {
                const el = env.document.querySelector('#exercise-log-2 .wg-workouts-session-exercise__field--notes input');
                expect(el).not.toBeNull();
                return el;
            });
            input.focus();
            input.value = 'left knee';
            await adding;
            expect(input.isConnected).toBe(false); // drawn anew from the re-read
            expect(env.document.querySelector('#exercise-log-2 .wg-workouts-session-exercise__field--notes input').value).toBe('left knee');
            await LEAVE.Back();
            const { logs } = await env.window.apiCallDirect(`/api/workout/sessions/details?id=${session}`);
            expect(logs.filter((l) => l.exercise_name === 'Dip').map((l) => l.notes)).toEqual(['left knee']);
        });

        // bd med-h4m1: the first request to `path` waits, then runs, fails or gets no answer.
        const NOTE = '.wg-workouts-session-exercise__field--notes input';
        function hold(path) {
            vi.spyOn(console, 'error').mockImplementation(() => {}); // the failure is logged
            const real = env.window.apiCall;
            let answer;
            const held = new Promise((r) => { answer = r; });
            let calls = 0;
            env.window.apiCall = async (p, ...rest) => {
                if (!p.startsWith(path) || calls++) return real(p, ...rest);
                const how = await held;
                if (how === 'throws') throw new Error('storage failed');
                return how === 'null' ? null : real(p, ...rest);
            };
            return { answer, sent: () => vi.waitFor(() => expect(calls).toBeGreaterThan(0), { interval: 1 }) };
        }
        const dips = async (session) => (await env.window.apiCallDirect(`/api/workout/sessions/details?id=${session}`))
            .logs.filter((l) => l.exercise_name === 'Dip').map((l) => l.notes || '');

        it.each(['throws', 'null'])('deleting another exercise fails (%s) and puts it back: the note is still in the field and stored', async (how) => {
            const { session } = await startWorkout();
            await open(session);
            const request = hold('/api/workout/sessions/planned-exercise/delete');
            const deleting = env.window.deleteExerciseLog(1);
            env.document.querySelector('.mt-confirm-modal__confirm').click();
            await request.sent();
            type('left knee');
            request.answer(how);
            await deleting;
            expect(env.window.WorkoutSessionsState.logs.map((l) => l.exercise_name)).toEqual(['Bench', 'Squat']);
            expect(field().value).toBe('left knee');
            await LEAVE.Back();
            expect((await stored(session)).notes).toBe('left knee');
        });

        it.each(['throws', 'null'])('adding an exercise fails (%s) and takes it back: the note typed on another one is still in the field and stored', async (how) => {
            const { session } = await startWorkout();
            await open(session);
            const request = hold('/api/workout/sessions/logs/create');
            const adding = env.window.saveNewSessionExercise({ name: 'Dip' });
            await request.sent();
            env.window._showSessionExercise(0);
            type('left knee');
            request.answer(how);
            await adding;
            expect(env.window.WorkoutSessionsState.logs.map((l) => l.exercise_name)).toEqual(['Bench', 'Squat']);
            expect(field().value).toBe('left knee');
            await LEAVE.Back();
            expect((await stored(session)).notes).toBe('left knee');
            expect(await dips(session)).toEqual([]);
        });

        it('typed on an exercise whose add fails, the same one is already there: that one does not get the note', async () => {
            const { session } = await startWorkout();
            await open(session);
            await env.window.saveNewSessionExercise({ name: 'Dip' });
            const request = hold('/api/workout/sessions/logs/create');
            const adding = env.window.saveNewSessionExercise({ name: 'Dip' });
            await request.sent();
            const input = env.document.querySelector(`#exercise-log-3 ${NOTE}`);
            input.focus();
            input.value = 'left knee';
            request.answer('throws');
            await adding;
            input.dispatchEvent(new env.window.Event('change')); // Chromium: when a focused field leaves the page
            await LEAVE.Back();
            expect(await dips(session)).toEqual(['']);
        });

        it.each(['Back', 'hide', 'left'])('typed on an exercise just added, %s before its create has returned: one log, with the note', async (how) => {
            const { session } = await startWorkout();
            await open(session);
            const request = hold('/api/workout/sessions/logs/create');
            const adding = env.window.saveNewSessionExercise({ name: 'Dip' });
            await request.sent();
            const input = env.document.querySelector(`#exercise-log-2 ${NOTE}`);
            input.focus();
            input.value = 'left knee';
            let leaving;
            if (how === 'left') {
                input.dispatchEvent(new env.window.Event('change'));
                input.blur();
            } else leaving = LEAVE[how]();
            await idle();
            request.answer('runs');
            await Promise.all([adding, leaving]);
            await env.window.flushPendingAutosave();
            expect(await dips(session)).toEqual(['left knee']);
        });

        it('typed on an exercise just added, Back before its create is even sent: one log, with the note', async () => {
            const { session } = await startWorkout();
            await open(session);
            const store = env.window.DataStore;
            const real = store.applyOptimistic.bind(store);
            let go;
            const held = new Promise((r) => { go = r; });
            vi.spyOn(store, 'applyOptimistic').mockImplementationOnce(async (...args) => { await held; return real(...args); });
            const adding = env.window.saveNewSessionExercise({ name: 'Dip' });
            const input = await vi.waitFor(() => {
                const el = env.document.querySelector(`#exercise-log-2 ${NOTE}`);
                expect(el).not.toBeNull();
                return el;
            });
            input.focus();
            input.value = 'left knee';
            const leaving = LEAVE.Back();
            await idle();
            go();
            await Promise.all([adding, leaving]);
            expect(await dips(session)).toEqual(['left knee']);
        });

        it('a note changed elsewhere, the field focused but not typed in: the re-read one stays', async () => {
            const { session } = await startWorkout();
            await open(session);
            await tap(0, 0);
            field().focus();
            const st = env.window.WorkoutSessionsState;
            st.logs = st.logs.map((l, i) => (i ? l : { ...l, notes: 'from the tablet' }));
            await LEAVE.Back();
            expect(st.logs[0].notes).toBe('from the tablet');
        });

        it('the overview opens and closes: the note is still in the field and stored', async () => {
            const { session } = await startWorkout();
            await open(session);
            type('left knee');
            env.window.toggleWorkoutSessionOverview(true);
            env.window.toggleWorkoutSessionOverview(false);
            expect(field().value).toBe('left knee');
            expect(await env.window.flushPendingAutosave()).toBe(true);
            expect((await stored(session)).notes).toBe('left knee');
        });

        it('unchanged, or a number typed in the weight dialog without Set: nothing is saved', async () => {
            const { session } = await startWorkout();
            await open(session);
            await tap(0, 0);
            const before = JSON.stringify(await stored(session));
            const writes = written();
            field().focus();
            LEAVE.hide();
            await idle();
            env.document.querySelector('#exercise-log-0 .wg-set--done [data-field="weight_kg"]').click();
            const input = await vi.waitFor(() => {
                const el = env.document.querySelector('.mt-confirm-modal input');
                expect(el).not.toBeNull();
                return el;
            });
            input.focus();
            input.value = '99';
            LEAVE.hide();
            LEAVE.pagehide();
            await idle();
            expect(writes()).toEqual([]);
            expect(JSON.stringify(await stored(session))).toBe(before);
        });
    });

    // A crash tells the page nothing, so the tick is lost; its row stays to tick again.
    it('all 3 ticked but the page dies unannounced inside the 800 ms autosave wait: the third row is open again', async () => {
        const { variant, session } = await startWorkout();
        await open(session);
        await tap(0, 0);
        await tap(0, 1);
        await tap(0, 2, { save: false });
        await reload();
        await open(session);
        expect(rows(0)).toEqual([2, 1]);
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    it('all 3 ticked and saved, reload: nothing is lost and the plan stays 3', async () => {
        const { variant, session } = await startWorkout();
        await open(session);
        for (let r = 0; r < 3; r++) await tap(0, r);
        await reload();
        await open(session);
        expect(rows(0)).toEqual([3, 0]);
        await finish();
        expect(await planSets(variant)).toEqual([3, 3]);
    });

    it('all 3 ticked, one weight flagged as a likely typo: the plan keeps 3 sets and its weight', async () => {
        const { variant, bench, session } = await startWorkout();
        await finishedWeek(session);
        await finishedWeek(await startNext());
        await finishedWeek(await startNext());
        const fourth = await startNext();
        await open(fourth);
        await tap(0, 0);
        await tap(0, 1);
        env.window.updateLocalSet(0, 1, 'weight_kg', '255');
        await tap(0, 2);
        expect(rows(0)).toEqual([3, 0]);
        expect(await planSets(variant)).toEqual([3, 3]);
        const plan = (await env.window.apiCall(`/api/workout/exercises?variant_id=${variant.id}`)).find((e) => e.id === bench.id);
        expect(plan.target_weight_kg).toBe(50);
    });

    it('a fourth set flagged as a likely typo raises the plan only once it is confirmed', async () => {
        const { variant, session } = await startWorkout();
        await finishedWeek(session);
        await finishedWeek(await startNext());
        await finishedWeek(await startNext());
        await open(await startNext());
        addSet(0);
        for (const r of [0, 1, 2]) await tap(0, r);
        // Typed before the tick: the fourth set is never saved unflagged.
        env.window._setSessionSetField(0, 3, 'weight_kg', '255');
        await tap(0, 3);
        expect(rows(0)).toEqual([4, 0]);
        expect(await planSets(variant)).toEqual([3, 3]);
        env.window._confirmSessionSet(0, 3); // "It's right"
        expect(await env.window.flushPendingAutosave()).toBe(true);
        expect(await planSets(variant)).toEqual([4, 3]);
    });

    // bd med-vxp8: a log response used to carry the stored record's own array.
    it('one save after a reopen with a likely typo and a normal set raises the plan by the normal one', async () => {
        const { variant, session } = await startWorkout();
        await finishedWeek(session);
        await finishedWeek(await startNext());
        await finishedWeek(await startNext());
        const fourth = await startNext();
        await open(fourth);
        for (const r of [0, 1, 2]) await tap(0, r);
        await env.window.closeWorkoutSessionModal();
        await open(fourth);
        addSet(0);
        addSet(0);
        env.window._setSessionSetField(0, 3, 'weight_kg', '255');
        env.window._setSessionSetField(0, 4, 'weight_kg', '50');
        await tap(0, 3, { save: false });
        await tap(0, 4);
        expect(rows(0)).toEqual([5, 0]);
        expect(await planSets(variant)).toEqual([4, 3]);
    });

    it('editing the sets a session read returned leaves the stored log alone', async () => {
        const { session } = await oneSetOfEachTicked();
        const read = async () => (await env.window.apiCallDirect(`/api/workout/sessions/details?id=${session}`)).logs[0].sets;
        const sets = await read();
        const before = JSON.stringify(sets);
        sets[0].weight_kg = 999;
        sets.push({ set_index: 1, weight_kg: 1, reps: 1, set_type: 'normal' });
        expect(JSON.stringify(await read())).toBe(before);
    });

    describe('an un-ticked set keeps its row (med-5rpf)', () => {
        const SETS = [[40, 'warmup'], [50, 'normal'], [60, 'drop']];
        const stored = async (session) => (await env.window.apiCallDirect(`/api/workout/sessions/details?id=${session}`))
            .logs.find((l) => l.exercise_name === 'Bench');
        const kgs = async (session) => ((await stored(session)).sets || []).map((s) => s.weight_kg);
        // Every row of Bench: its weight, with "·" in front while it is open.
        const view = () => [...card(0).querySelectorAll('.wg-set')].map((r) => (r.classList.contains('wg-set--done') ? '' : '·')
            + r.querySelector('[data-field="weight_kg"]').firstChild.textContent);
        async function threeDone() {
            const ids = await startWorkout();
            await open(ids.session);
            for (const [r, [kg, type]] of SETS.entries()) {
                env.window._setSessionSetField(0, r, 'weight_kg', String(kg));
                env.window._setSessionSetField(0, r, 'set_type', type);
                env.window._setSessionSetField(0, r, 'rpe', String(7 + r));
                await tap(0, r);
            }
            expect(await kgs(ids.session)).toEqual([40, 50, 60]);
            return { ...ids, all: (await stored(ids.session)).sets };
        }
        const reopen = async (session) => { await env.window.closeWorkoutSessionModal(); await open(session); };

        it('minimise and reopen, and an exercise added meanwhile: the row waits, a tap brings the set back', async () => {
            const { session, all } = await threeDone();
            for (const again of [() => reopen(session), () => env.window.saveNewSessionExercise({ name: 'Dip' })]) {
                await tap(0, 1);
                expect(await kgs(session)).toEqual([40, 60]);
                await again();
                expect(view()).toEqual(['40', '·50', '60']);
                expect(await kgs(session)).toEqual([40, 60]);
                await tap(0, 1);
                expect((await stored(session)).sets).toEqual(all);
            }
            expect(env.window.WorkoutSessionsState.logs.map((l) => l.exercise_name)).toEqual(['Bench', 'Squat', 'Dip']);
        });

        it('the log changed elsewhere before the reopen: it shows as stored', async () => {
            const { session } = await threeDone();
            await tap(0, 1);
            await env.window.closeWorkoutSessionModal();
            const { id } = await stored(session);
            await env.window.apiCallDirect('/api/workout/sessions/logs/update', 'POST', {
                id, sets_completed: 1, reps_completed: 6, weight_kg: 55, sets: [{ set_index: 0, weight_kg: 55, reps: 6, set_type: 'normal' }],
            });
            await open(session);
            expect(view()).toEqual(['55', '·55', '·55']); // the usual suggestion, not the remembered 50
            expect(await kgs(session)).toEqual([55]);
        });

        it('after a reload of the page the others are done as saved and an ordinary open row follows them', async () => {
            const { variant, session, all } = await threeDone();
            await tap(0, 1);
            await reload();
            await open(session);
            expect(view()).toEqual(['40', '60', '·60']); // known limit: the un-ticked values lived in the page
            expect((await stored(session)).sets).toEqual([all[0], { ...all[2], set_index: 1 }]);
            expect(await planSets(variant)).toEqual([3, 3]);
        });

        it('the only done set: its row stays, the log is a placeholder until it is ticked again', async () => {
            const { session } = await startWorkout();
            await open(session);
            env.window._setSessionSetField(0, 0, 'weight_kg', '42.5');
            await tap(0, 0);
            const before = await stored(session);
            await tap(0, 0);
            expect(view()[0]).toBe('·42.5');
            expect(await stored(session)).toMatchObject({ status: '', sets_completed: 0 });
            await tap(0, 0);
            expect(await stored(session)).toMatchObject({ status: 'completed', sets: before.sets });
        });

        it('"It\'s right" comes back with the set, saved in between or not', async () => {
            const { session } = await threeDone();
            env.window._confirmSessionSet(0, 1);
            expect(await env.window.flushPendingAutosave()).toBe(true);
            const { sets } = await stored(session);
            expect(sets.map((s) => s.confirmed)).toEqual([undefined, true, undefined]);
            for (const save of [true, false]) {
                await tap(0, 1, { save });
                await tap(0, 1);
                expect((await stored(session)).sets).toEqual(sets);
            }
        });

        // "It's right" on two sets with different weights, "c" when stored: a
        // tap on the set above shifts both by one place in what is saved.
        const answers = async (session) => ((await stored(session)).sets || []).map((s) => `${s.weight_kg}${s.confirmed ? 'c' : ''}`);

        it('"It\'s right" stays on the last set when the middle one is un-ticked; ticked again, the middle one\'s answer waits for the next save', async () => {
            const { session } = await threeDone();
            for (const i of [1, 2]) env.window._confirmSessionSet(0, i);
            expect(await env.window.flushPendingAutosave()).toBe(true);
            expect(await answers(session)).toEqual(['40', '50c', '60c']);
            await tap(0, 1);
            expect(await answers(session)).toEqual(['40', '60c']);
            // Known limit (R5): at its place the stored log has the confirmed 60, and no confirmed 50.
            await tap(0, 1);
            expect(await answers(session)).toEqual(['40', '50', '60c']);
            env.window._setSessionSetField(0, 0, 'reps', '9');
            expect(await env.window.flushPendingAutosave()).toBe(true);
            expect(await answers(session)).toEqual(['40', '50c', '60c']);
        });

        it('"It\'s right" stays on the other sets when the first one is deleted', async () => {
            const { session } = await threeDone();
            for (const i of [1, 2]) env.window._confirmSessionSet(0, i);
            expect(await env.window.flushPendingAutosave()).toBe(true);
            const removed = env.window._deleteSessionSet(0, 0);
            await vi.waitFor(() => expect(env.document.querySelector('.mt-confirm-modal__confirm')).not.toBeNull());
            env.document.querySelector('.mt-confirm-modal__confirm').click();
            await removed;
            await env.window.flushPendingAutosave();
            expect(await answers(session)).toEqual(['50c', '60c']);
        });

        it('"It\'s right" stays on the other sets when an open row above them is ticked', async () => {
            const { session } = await threeDone();
            await tap(0, 0);
            for (const i of [0, 1]) env.window._confirmSessionSet(0, i);
            expect(await env.window.flushPendingAutosave()).toBe(true);
            expect(await answers(session)).toEqual(['50c', '60c']);
            await tap(0, 0);
            expect(await answers(session)).toEqual(['40', '50c', '60c']);
        });

        // A writer that echoes the stored answers with a weight changed (an old
        // client, an assistant; med-l5yr.5). The page drops the answer itself.
        it('an echoed "It\'s right" goes with a new weight, and holds for a weight another set has confirmed', async () => {
            const { session } = await threeDone();
            const { id } = await stored(session);
            const echo = async (...kg) => {
                await env.window.apiCallDirect('/api/workout/sessions/logs/update', 'POST', {
                    id, sets: kg.map((w, i) => ({ set_index: i, weight_kg: w, reps: 5, confirmed: true })),
                });
                return answers(session);
            };
            expect(await echo(50, 60)).toEqual(['50c', '60c']);
            expect(await echo(300, 60)).toEqual(['300', '60c']);
            expect(await echo(50, 60)).toEqual(['50c', '60c']);
            expect(await echo(60, 60)).toEqual(['60c', '60c']);
        });
    });

    describe('a plan lowered in the editor while the workout has more sets done', () => {
        const topPrimary = (label) => [...env.document.querySelectorAll('.wg-page button')]
            .filter((b) => b.textContent.trim() === label).pop();
        // Edit plan → Bench → "Fewer sets" → Done → Save.
        async function lowerBench(target) {
            const w = env.window;
            const { plans } = await w.apiCall('/api/workout/plans');
            await w.openWorkoutPlanPage(plans[0].id);
            const row = await vi.waitFor(() => {
                const r = [...env.document.querySelectorAll('#workout-group-flat-exercises-list .wg-workout-exercise-row')]
                    .find((x) => x.textContent.includes('Bench'));
                expect(r).toBeTruthy();
                return r;
            });
            row.click();
            await vi.waitFor(() => expect(w.WorkoutEdit.exerciseTarget?.snapshot).toBeTruthy());
            const input = env.document.getElementById('workout-exercise-sets');
            for (let n = 0; n < 20 && Number(input.value) > target; n++) env.document.querySelector('[aria-label="Fewer sets"]').click();
            expect(Number(input.value)).toBe(target);
            topPrimary('Done').click();
            await vi.waitFor(() => expect(w.WorkoutEdit.exerciseTarget).toBeNull());
            topPrimary('Save').click();
            await vi.waitFor(() => expect(w.WorkoutEdit.planDraft).toBeNull());
        }
        async function doneThenLoweredTo3(done) {
            const { variant, session } = await startWorkout();
            await open(session);
            while (rows(0)[1] < done) addSet(0);
            for (let r = 0; r < done; r++) await tap(0, r);
            expect(await planSets(variant)).toEqual([done, 3]);
            await env.window.closeWorkoutSessionModal();
            await lowerBench(3);
            expect(await planSets(variant)).toEqual([3, 3]);
            await open(session);
            return variant;
        }
        async function nextWorkoutKeeps3(variant) {
            expect(await nextSessionRows(variant)).toEqual({ plan: [3, 3], bench: [0, 3], squat: [0, 3] });
            for (let r = 0; r < 3; r++) await tap(0, r);
            await finish();
            expect(await planSets(variant)).toEqual([3, 3]);
        }

        it('Finish leaves it lowered, and so does the next workout', async () => {
            const variant = await doneThenLoweredTo3(4);
            await finish();
            expect(await planSets(variant)).toEqual([3, 3]);
            await nextWorkoutKeeps3(variant);
        });

        it('a tick on another exercise leaves it lowered', async () => {
            const variant = await doneThenLoweredTo3(4);
            await tap(1, 0);
            expect(await planSets(variant)).toEqual([3, 3]);
            await finish();
            await nextWorkoutKeeps3(variant);
        });

        it('a fifth set is a real change: the plan goes up to 5', async () => {
            const variant = await doneThenLoweredTo3(4);
            addSet(0);
            await tap(0, 4);
            expect(await planSets(variant)).toEqual([5, 3]);
        });

        it('un-ticking down to a count still above it leaves it lowered', async () => {
            const variant = await doneThenLoweredTo3(5);
            await tap(0, 4);
            expect(rows(0)[0]).toBe(4);
            expect(await planSets(variant)).toEqual([3, 3]);
        });
    });
});
