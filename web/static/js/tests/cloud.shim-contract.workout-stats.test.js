// Plan 2026-07-06 cloud-c2d, Task 7 — shim-mode contract run of the workout
// stats + mi-band flows against web/domain/workout.js. Drives window.apiCall
// (core/api.js), which delegates to the cloud shim (web/cloud/js/apishim.js)
// instead of the network. Divergences here are contract bugs in the JS domain
// layer, not test bugs; the original workout.stats/miband test files keep
// running unshimmed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';

describe('cloud shim contract — workout stats + mi-band', () => {
    let env;

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('stats reports weekly_activity: null, daily_activity: null and top_exercises: null when nothing has happened yet', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const stats = await env.window.apiCallDirect('/api/workout/stats');
        expect(stats.total_sessions).toBe(0);
        expect(stats.weekly_activity).toBeNull();
        // `null`, never `[]` — the Consistency calendar reads it with
        // Array.isArray-style truthiness, same contract as weekly_activity.
        expect('daily_activity' in stats).toBe(true);
        expect(stats.daily_activity).toBeNull();
        expect(stats.top_exercises).toBeNull();
    });

    // med-ouzf — the payload carries the domain's current day in the
    // CONFIGURED timeZone, which the Stats surfaces anchor on instead of the
    // browser-local day.
    it('stats emits today in the configured timeZone', async () => {
        // 00:30 UTC on Sunday the 27th: still Saturday the 26th in New York.
        const NOW = Date.parse('2026-09-27T00:30:00Z');
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true, now: () => NOW, timeZone: 'America/New_York' });
        expect((await env.window.apiCallDirect('/api/workout/stats')).today).toBe('2026-09-26');
    });

    it('stats emits today in UTC when that is the configured timeZone', async () => {
        const NOW = Date.parse('2026-09-27T00:30:00Z');
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true, now: () => NOW, timeZone: 'UTC' });
        expect((await env.window.apiCallDirect('/api/workout/stats')).today).toBe('2026-09-27');
    });

    it('stats aggregates a completed ad-hoc session into totals, heatmap, and top_exercises', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Squat' });
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
            target_sets: 5, target_reps_min: 5, target_weight_kg: 80, status: 'completed'
        });
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        const stats = await window.apiCallDirect('/api/workout/stats');
        expect(stats.total_sessions).toBe(1);
        expect(stats.completed_sessions).toBe(1);
        expect(stats.completion_rate).toBe(100);
        expect(stats.weekly_activity).toBeInstanceOf(Array);
        expect(stats.weekly_activity.length).toBeGreaterThan(0);
        expect(stats.top_exercises).toEqual([
            { exercise_name: 'Squat', session_count: 1, total_volume_kg: 5 * 5 * 80, max_weight_kg: 80 }
        ]);
        // A session logged today is inside every window, and one trained week
        // is a one-week streak.
        expect(stats.range).toBe('30d');
        expect(stats.current_streak_weeks).toBe(1);
        const sevenDay = await window.apiCallDirect('/api/workout/stats?range=7d');
        expect(sevenDay.range).toBe('7d');
        expect(sevenDay.total_sessions).toBe(1);
        expect(sevenDay.top_exercises).toHaveLength(1);
    });

    it('range scopes both the counts and top_exercises off the session date', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Deadlift' });
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
            target_sets: 3, target_reps_min: 5, target_weight_kg: 100, status: 'completed'
        });
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        // Backdate the session 60 days: inside 90d/all, outside 7d/30d. The
        // log rides along because top_exercises is scoped by its session date.
        const backdated = new Date(Date.now() - 60 * 86400000).toISOString();
        for (const rec of await env.records.list('workoutsession')) {
            await env.records.put('workoutsession', { ...rec, scheduled_date: backdated });
        }

        const near = await window.apiCallDirect('/api/workout/stats?range=30d');
        expect(near.total_sessions).toBe(0);
        expect(near.top_exercises).toBeNull();
        // daily_activity is scoped to the ACTIVE range (unlike the 12-week
        // heatmap span weekly_activity keeps), so the calendar grid covers
        // exactly the window the range pills claim.
        expect(near.daily_activity).toBeNull();

        const far = await window.apiCallDirect('/api/workout/stats?range=90d');
        expect(far.total_sessions).toBe(1);
        expect(far.top_exercises).toHaveLength(1);
        expect(far.daily_activity).toEqual([
            { date: backdated.slice(0, 10), completed: 1, skipped: 0 },
        ]);

        const all = await window.apiCallDirect('/api/workout/stats?range=all');
        expect(all.total_sessions).toBe(1);
    });

    // med-nw6r — the Consistency calendar pads the range to whole Mon–Sun
    // weeks; a padded leading day must render its real status, while the
    // range KPIs keep the exact window.
    it('7d calendar fills the padded first week with real data; Sessions tile excludes it', async () => {
        // Wednesday 2026-10-07: 7d starts Thu Oct 1, so the grid's first week
        // opens on Mon Sep 28.
        const NOW = Date.parse('2026-10-07T12:00:00Z');
        env = loadCloudShimFrontendEnv({
            wrapApiCallDirect: true, withWorkout: true, now: () => NOW, timeZone: 'UTC',
        });
        const { window, document } = env;
        const dates = ['2026-09-29T10:00:00Z', '2026-10-06T10:00:00Z'];
        const ids = [];
        for (let i = 0; i < dates.length; i++) {
            const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' });
            ids.push(s.id);
        }
        for (const rec of await env.records.list('workoutsession')) {
            await env.records.put('workoutsession', { ...rec, scheduled_date: dates[ids.indexOf(rec.id)] });
        }

        const stats = await window.apiCallDirect('/api/workout/stats?range=7d');
        // Range KPIs: only Oct 6 is inside the 7-day window.
        expect(stats.total_sessions).toBe(1);
        expect(stats.completed_sessions).toBe(1);
        // The calendar series reaches back to the first displayed Monday.
        expect(stats.daily_activity).toEqual([
            { date: '2026-09-29', completed: 1, skipped: 0 },
            { date: '2026-10-06', completed: 1, skipped: 0 },
        ]);

        window.localStorage.setItem('mt-workouts-stats-range', '7d');
        const container = document.getElementById('workout-stats-display');
        window._renderWorkoutStats(container, stats);

        // Two week rows, newest first: row 0 = Oct 5–11, row 1 = Sep 28–Oct 4.
        const cells = Array.from(container.querySelectorAll('.wg-workouts-stats__calendar-cell'));
        expect(cells).toHaveLength(14);
        const done = (c) => c.classList.contains('wg-workouts-stats__calendar-cell--done');
        expect(done(cells[1])).toBe(true); // Tue Oct 6
        expect(done(cells[8])).toBe(true); // Tue Sep 29 — padded, still real
        expect(cells[8].title).toBe('2026-09-29 \u00b7 completed');
        // Future days of the current week stay unlabelled padding.
        expect(cells.slice(3, 7).every((c) => !c.title)).toBe(true);
        // Weekday totals count the whole displayed span: two Tuesdays.
        const totals = Array.from(container.querySelectorAll('.wg-workouts-stats__calendar-total'))
            .map((c) => c.textContent);
        expect(totals).toEqual(['0', '2', '0', '0', '0', '0', '0']);
        // Sessions tile stays range-exact.
        const tiles = Array.from(container.querySelectorAll('.wg-workouts-stats__tile'));
        const sessionsTile = tiles.find((t) => t.querySelector('.wg-workouts-stats__tile-label').textContent === 'Sessions');
        expect(sessionsTile.querySelector('.wg-workouts-stats__tile-value').textContent).toBe('1');
    });

    // med-zte — one entry per LOCAL calendar day that saw a completed or
    // skipped session, ascending, rest days simply absent.
    it('daily_activity buckets completed and skipped sessions per local day, ascending', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        // Two sessions today (one completed, one skipped) plus one completed
        // three days ago — enough to prove per-day buckets and the sort.
        const first = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall(`/api/workout/sessions/status?id=${first.id}`, 'PUT', { status: 'completed' });
        const second = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall(`/api/workout/sessions/status?id=${second.id}`, 'PUT', { status: 'skipped' });

        const older = new Date(Date.now() - 3 * 86400000).toISOString();
        const third = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall(`/api/workout/sessions/status?id=${third.id}`, 'PUT', { status: 'completed' });
        for (const rec of await env.records.list('workoutsession')) {
            if (rec.id === third.id) await env.records.put('workoutsession', { ...rec, scheduled_date: older });
        }

        const stats = await window.apiCallDirect('/api/workout/stats?range=30d');
        const today = first.scheduled_date.slice(0, 10);
        expect(stats.daily_activity).toEqual([
            { date: older.slice(0, 10), completed: 1, skipped: 0 },
            { date: today, completed: 1, skipped: 1 },
        ]);
        // The per-day buckets add up to the range's own counts.
        const sum = (k) => stats.daily_activity.reduce((n, d) => n + d[k], 0);
        expect(sum('completed')).toBe(stats.completed_sessions);
        expect(sum('skipped')).toBe(stats.skipped_sessions);
    });

    // med-904.1 — the Load/Balance views read `totals`, `weekly_volume` and
    // `exercise_totals` off the SAME payload the Consistency view already used,
    // so switching views never refetches.
    it('totals exclude warm-up sets from volume, hard sets and reps', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Squat' });
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
            status: 'completed',
            sets: [
                { weight_kg: 40, reps: 10, set_type: 'warmup' },
                { weight_kg: 100, reps: 5 },
                { weight_kg: 100, reps: 5 },
            ],
        });
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        const stats = await window.apiCallDirect('/api/workout/stats');
        // The 40 kg × 10 warm-up contributes nothing: 2 hard sets, 10 reps, 1000 kg.
        expect(stats.totals).toEqual({ volume_kg: 1000, hard_sets: 2, easy_sets: 0, reps: 10, pr_count: 1 });
        expect(stats.exercise_totals).toEqual([
            { exercise_name: 'Squat', session_count: 1, sets: 2, hard_sets: 2, reps: 10, total_volume_kg: 1000, max_weight_kg: 100 },
        ]);
        // weekly_volume shares weekly_activity's ISO-Monday buckets exactly.
        expect(stats.weekly_volume).toHaveLength(stats.weekly_activity.length);
        expect(stats.weekly_volume.reduce((sum, w) => sum + w.volume_kg, 0)).toBe(1000);
        expect(stats.weekly_volume.reduce((sum, w) => sum + w.hard_sets, 0)).toBe(2);
        // med-7pq — top_exercises used to report the derived-scalar product
        // (3 stored sets × max 10 reps × max 100 kg = 3000 kg, warm-up included).
        // It is now the top-8 slice of exercise_totals, so both views agree.
        expect(stats.top_exercises).toEqual([
            { exercise_name: 'Squat', session_count: 1, total_volume_kg: 1000, max_weight_kg: 100 },
        ]);
    });

    // med-vov — `hard_sets` counts effort, not sets: a working set only lands in
    // it when it was taken near failure (RIR <= 4, i.e. rpe >= 6).
    describe('hard sets are effort-gated (med-vov)', () => {
        async function logSets(window, name, sets) {
            const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name });
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: item.name,
                source: 'library', status: 'completed', sets,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
            return window.apiCallDirect('/api/workout/stats');
        }

        // THE regression that matters: rpe is optional, and rating only the top
        // set is normal practice. A vault carrying no effort anywhere has to
        // produce exactly the numbers it produced before med-vov, or the tile
        // silently zeroes for most users.
        it('counts every unrated work set as hard, unchanged', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const stats = await logSets(env.window, 'Squat', [
                { weight_kg: 40, reps: 10, set_type: 'warmup' },
                { weight_kg: 100, reps: 5 },
                { weight_kg: 100, reps: 5 },
                { weight_kg: 100, reps: 5 },
            ]);
            expect(stats.totals.hard_sets).toBe(3);
            expect(stats.totals.easy_sets).toBe(0);
            expect(stats.exercise_totals[0]).toMatchObject({ sets: 3, hard_sets: 3 });
            expect(stats.weekly_volume.reduce((sum, w) => sum + w.hard_sets, 0)).toBe(3);
        });

        it('drops rated-easy sets (rpe < 6) from hard_sets and reports them as easy_sets', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const stats = await logSets(env.window, 'Bench Press', [
                { weight_kg: 40, reps: 10, set_type: 'warmup', rpe: 3 },
                { weight_kg: 60, reps: 5, rpe: 5 },   // RIR 5 — five in reserve, not hard
                { weight_kg: 80, reps: 5, rpe: 6 },   // RIR 4 — the boundary, hard
                { weight_kg: 90, reps: 5, rpe: 9 },   // RIR 1 — hard
                { weight_kg: 90, reps: 5 },           // unrated — no opinion, hard
            ]);
            expect(stats.totals.hard_sets).toBe(3);
            expect(stats.totals.easy_sets).toBe(1);
            // The rated-easy set is still work: volume and reps keep all four
            // working sets (60×5 + 80×5 + 90×5 + 90×5), only the hard count drops.
            expect(stats.totals.volume_kg).toBe(1600);
            expect(stats.totals.reps).toBe(20);
            // Every EFFORT surface agrees — range tile, weekly bucket, per-exercise
            // hard_sets — while per-exercise `sets` keeps counting COVERAGE: all
            // four working sets, ungated. Two questions, two fields.
            expect(stats.exercise_totals[0]).toMatchObject({ sets: 4, hard_sets: 3 });
            expect(stats.weekly_volume.reduce((sum, w) => sum + w.hard_sets, 0)).toBe(3);
        });

        // The incentive-inverting bug: `exercise_totals[].sets` feeds the Balance
        // view's body-part split, and any body part folding to zero sets is
        // printed under "Not Trained". Gating that field on effort would tell a
        // user who squatted three honest RPE-5 sets that they never trained legs
        // — while a user who logs no RPE at all keeps getting the truth.
        it('keeps the full working-set count on exercise_totals when every set was rated easy', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const stats = await logSets(env.window, 'Squat', [
                { weight_kg: 100, reps: 5, rpe: 5 },
                { weight_kg: 100, reps: 5, rpe: 4 },
                { weight_kg: 100, reps: 5, rpe: 3 },
            ]);
            expect(stats.exercise_totals[0]).toMatchObject({ exercise_name: 'Squat', sets: 3, hard_sets: 0 });
            expect(stats.totals).toMatchObject({ hard_sets: 0, easy_sets: 3 });
        });

        it('counts every set of a flat-scalar log, which carries no effort at all', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Row' });
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
                target_sets: 4, target_reps_min: 8, target_weight_kg: 50, status: 'completed',
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const stats = await window.apiCallDirect('/api/workout/stats');
            expect(stats.totals.hard_sets).toBe(4);
            expect(stats.totals.easy_sets).toBe(0);
        });

        // bd med-45u. Both halves in one vault, because the fix only holds if
        // the filter is WORKING SETS and never volume: a warm-up-only log is
        // nobody's training and must not print a "0 kg" row in Top Exercises,
        // while a bodyweight push-up has real working sets at 0 kg and must
        // keep its row — dropping it would move a body part the user actually
        // trained into the Balance view's "Not Trained" chips.
        it('drops a warm-up-only exercise but keeps a zero-volume bodyweight one', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logSets(env.window, 'Leg Press', [
                { weight_kg: 40, reps: 10, set_type: 'warmup' },
                { weight_kg: 60, reps: 10, set_type: 'warmup' },
            ]);
            await logSets(env.window, 'Push-up', [
                { reps: 20 },
                { reps: 15 },
            ]);

            // A second Push-up session that never got past the ramp: it must not
            // add a session to the row it already has. Logged against the same
            // library item — the library rejects a duplicate name.
            const { window } = env;
            const pushup = (await window.apiCall('/api/workout/exercise-library'))
                .find((e) => e.name === 'Push-up');
            const second = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: second.id, exercise_id: pushup.id, exercise_name: 'Push-up',
                source: 'library', status: 'completed', sets: [{ reps: 5, set_type: 'warmup' }],
            });
            await window.apiCall(`/api/workout/sessions/status?id=${second.id}`, 'PUT', { status: 'completed' });
            const stats = await window.apiCallDirect('/api/workout/stats');

            expect(stats.exercise_totals).toEqual([
                expect.objectContaining({
                    exercise_name: 'Push-up', session_count: 1, sets: 2, hard_sets: 2, reps: 35, total_volume_kg: 0,
                }),
            ]);
            expect(stats.top_exercises).toEqual([
                { exercise_name: 'Push-up', session_count: 1, total_volume_kg: 0, max_weight_kg: 0 },
            ]);
        });
    });

    // med-djsa.2 — `prs` names the records behind `totals.pr_count`. The
    // "beat every earlier set" test spans the WHOLE history while only in-range
    // beats are listed, so every case below is about that seam.
    describe('named PR records (med-djsa.2)', () => {
        // One completed ad-hoc session, optionally aged by rewriting its
        // scheduled_date — the same backdating the range tests use. Returns the
        // local day the session landed on, which is what `prs[].date` carries.
        async function logOn(env, name, sets, daysAgo) {
            const { window } = env;
            const item = (await window.apiCall('/api/workout/exercise-library')).find((e) => e.name === name)
                || await window.apiCall('/api/workout/exercise-library/create', 'POST', { name });
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: name,
                source: 'library', status: 'completed', sets,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
            if (!daysAgo) return String(session.scheduled_date).slice(0, 10);
            const backdated = new Date(Date.now() - daysAgo * 86400000).toISOString();
            for (const rec of await env.records.list('workoutsession')) {
                if (rec.id === session.id) await env.records.put('workoutsession', { ...rec, scheduled_date: backdated });
            }
            return backdated.slice(0, 10);
        }

        it('names an in-range beat over out-of-range history, carrying the record it broke', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logOn(env, 'Deadlift', [{ weight_kg: 100, reps: 5 }], 120);
            const today = await logOn(env, 'Deadlift', [{ weight_kg: 110, reps: 5 }]);

            const stats = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            expect(stats.totals.pr_count).toBe(1);
            // previous_kg is what heaviestSoFar held BEFORE the beat — the
            // 120-day-old lift, which the 30d window never shows anywhere else.
            expect(stats.prs).toEqual([
                { exercise_name: 'Deadlift', date: today, weight_kg: 110, previous_kg: 100 },
            ]);
        });

        it('does not count a tie, and reports null rather than [] when nothing beats', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logOn(env, 'Bench', [{ weight_kg: 80, reps: 5 }], 60);
            await logOn(env, 'Bench', [{ weight_kg: 80, reps: 5 }]);

            const stats = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            expect(stats.totals.pr_count).toBe(0);
            expect('prs' in stats).toBe(true);
            expect(stats.prs).toBeNull();
        });

        it('leaves an out-of-range beat out of the range list but keeps it in a wider one', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const then = await logOn(env, 'Squat', [{ weight_kg: 100, reps: 5 }], 60);

            const near = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            expect(near.prs).toBeNull();

            const far = await env.window.apiCallDirect('/api/workout/stats?range=90d');
            expect(far.prs).toEqual([
                { exercise_name: 'Squat', date: then, weight_kg: 100, previous_kg: 0 },
            ]);
        });

        it('orders records newest first', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logOn(env, 'Row', [{ weight_kg: 60, reps: 5 }], 20);
            await logOn(env, 'Row', [{ weight_kg: 65, reps: 5 }], 10);
            await logOn(env, 'Row', [{ weight_kg: 70, reps: 5 }], 3);

            const stats = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            expect(stats.prs.map((p) => p.weight_kg)).toEqual([70, 65, 60]);
            expect(stats.prs.map((p) => p.previous_kg)).toEqual([65, 60, 0]);
        });

        // scheduled_date is day-granular, so two sessions on one day tie on it
        // and the scan has to fall through to scheduled_time — the canonical
        // within-day order. Log id is CREATION order, and a backfill inverts it.
        it('walks same-day sessions in scheduled_time order, not creation order', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            // The evening session is entered first; the morning one is backfilled
            // after it, so its log carries the HIGHER id.
            await logOn(env, 'Clean', [{ weight_kg: 90, reps: 3 }]);
            await logOn(env, 'Clean', [{ weight_kg: 80, reps: 3 }]);
            const sessions = (await env.records.list('workoutsession')).sort((a, b) => a.id - b.id);
            await env.records.put('workoutsession', { ...sessions[0], scheduled_time: '18:00' });
            await env.records.put('workoutsession', { ...sessions[1], scheduled_time: '07:00' });

            const stats = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            // 80 kg in the morning is the first record; the 90 kg that evening
            // beats it. Creation order would have reported one PR, not two.
            expect(stats.totals.pr_count).toBe(2);
            expect(stats.prs.map((p) => [p.weight_kg, p.previous_kg])).toEqual([[90, 80], [80, 0]]);
        });

        it('never sets a record off a warm-up: the max_weight_kg fold already excludes them', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            // Ramp-only session: nobody trained, so there is no record here.
            await logOn(env, 'Curl', [{ weight_kg: 50, reps: 10, set_type: 'warmup' }]);
            // A heavy ramp above the working set: the record is the WORK weight.
            await logOn(env, 'Press', [
                { weight_kg: 100, reps: 3, set_type: 'warmup' },
                { weight_kg: 60, reps: 5 },
            ]);

            const stats = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            expect(stats.prs).toEqual([
                { exercise_name: 'Press', date: expect.any(String), weight_kg: 60, previous_kg: 0 },
            ]);
            expect(stats.totals.pr_count).toBe(1);
        });
    });

    // med-u7er.1 — GET /api/workout/records: per lift, the working set with the
    // best est. 1RM (Epley from workout-analysis.js), its session day, and
    // whether that log is also a weight PR (weightPRFold, the Timeline chip's
    // rule). Range-free; one row per resolved lift. The records port is the
    // harness's in-memory one (mirrors the vault records port: put/list by
    // record type), so this drives the real shim route and domain fold.
    describe('lift records (med-u7er.1)', () => {
        // One completed ad-hoc session holding one per-set log saved under
        // `name`, backdated `daysAgo`. Returns the session's local day — the
        // same value getStats puts in prs[].date.
        async function logOn(env, name, sets, daysAgo) {
            const { window } = env;
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: 999, exercise_name: name,
                source: 'library', status: 'completed', sets,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
            const backdated = new Date(Date.now() - daysAgo * 86400000).toISOString();
            for (const rec of await env.records.list('workoutsession')) {
                if (rec.id === session.id) await env.records.put('workoutsession', { ...rec, scheduled_date: backdated });
            }
            return backdated.slice(0, 10);
        }
        const records = (env) => env.window.apiCallDirect('/api/workout/records');

        it('one row per lift across aliases, the best est. 1RM set dated by its first day, newest first', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await env.window.apiCallDirect('/api/workout/exercise-library/create', 'POST', { name: 'Barbell Bench Press', aliases: ['Bench Press'] });
            await logOn(env, 'Bench Press', [{ weight_kg: 50, reps: 5 }], 3);
            const day2 = await logOn(env, 'Barbell Bench Press', [
                { weight_kg: 80, reps: 1, set_type: 'warmup' },
                { weight_kg: 60, reps: 5 },
            ], 2);
            await logOn(env, 'bench press', [{ weight_kg: 60, reps: 5 }], 1);
            await logOn(env, 'Curl', [{ weight_kg: 35, reps: 4 }], 3);
            const curlDay = await logOn(env, 'Curl', [{ weight_kg: 35, reps: 6 }], 1);

            expect(await records(env)).toEqual({
                records: [
                    // 35 kg was not a new heaviest weight on day 3: no weight PR.
                    { exercise_name: 'Curl', weight_kg: 35, reps: 6, date: curlDay, est_1rm: 42, low_confidence: false, weight_pr: false },
                    // The 80 kg warm-up is not a candidate; the day-3 tie loses to day 2.
                    { exercise_name: 'Barbell Bench Press', weight_kg: 60, reps: 5, date: day2, est_1rm: 70, low_confidence: false, weight_pr: true },
                ],
            });
        });

        it('skips bodyweight and unconfirmed weight-sanity sets, flags a high-rep record low-confidence, orders a day by est. 1RM', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logOn(env, 'Push-up', [{ weight_kg: 0, reps: 20 }], 1);
            const rowDay = await logOn(env, 'Row', [{ weight_kg: 40, reps: 5 }], 9);
            await logOn(env, 'Row', [{ weight_kg: 40, reps: 5 }], 8);
            await logOn(env, 'Row', [{ weight_kg: 40, reps: 5 }], 7);
            // 255 kg after three 40 kg logs, never repeated or confirmed: a typo.
            await logOn(env, 'Row', [{ weight_kg: 255, reps: 5 }], 1);
            const day = await logOn(env, 'Leg Press', [{ weight_kg: 100, reps: 20 }], 1);
            await logOn(env, 'Calf Raise', [{ weight_kg: 60, reps: 10 }], 1);

            expect((await records(env)).records).toEqual([
                { exercise_name: 'Leg Press', weight_kg: 100, reps: 20, date: day, est_1rm: 166.67, low_confidence: true, weight_pr: true },
                { exercise_name: 'Calf Raise', weight_kg: 60, reps: 10, date: day, est_1rm: 80, low_confidence: false, weight_pr: true },
                { exercise_name: 'Row', weight_kg: 40, reps: 5, date: rowDay, est_1rm: 46.67, low_confidence: false, weight_pr: true },
            ]);
        });

        it('a flat-scalar log counts as a set only when sets_completed > 0', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const day = await logOn(env, 'Dip', [{ weight_kg: 1, reps: 1 }], 2);
            await logOn(env, 'Dip', [{ weight_kg: 1, reps: 1 }], 1);
            // Rewrite both logs to the flat shape older clients stored (no
            // `sets` array): a real 3x5 @ 20 kg, then a completed 0-set log
            // (notes-only / legacy) that still carries a heavier weight.
            const logs = (await env.records.list('exerciselog')).sort((a, b) => a.id - b.id);
            const flat = (rec, sets_completed, weight_kg) => {
                const { sets: _drop, ...rest } = rec;
                return env.records.put('exerciselog', { ...rest, sets_completed, reps_completed: 5, weight_kg });
            };
            await flat(logs[0], 3, 20);
            await flat(logs[1], 0, 100);

            expect((await records(env)).records).toEqual([
                { exercise_name: 'Dip', weight_kg: 20, reps: 5, date: day, est_1rm: 23.33, low_confidence: false, weight_pr: true },
            ]);
        });

        it('answers { records: [] } with no completed logs', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            expect(await records(env)).toEqual({ records: [] });
        });
    });

    // med-904.3 — hard_set_band: the user's OWN trailing baseline, in rolling
    // 7-day windows rather than ISO weeks (a calendar week is partial until
    // Sunday and would read "below" every Monday).
    // med-l5yr.1 — exercise identity, on the audited account's real
    // duplicates. History stays under its old spellings (logs are never
    // rewritten); a library row's `aliases` fold them into it on read, and
    // spellings differing only by case/spacing are one exercise anyway. The
    // "must stay distinct" movements carry no alias and stay separate rows.
    describe('exercise aliases (med-l5yr.1)', () => {
        // One completed ad-hoc session holding one log saved under `name` — a
        // history snapshot whose name is its only identity — optionally
        // backdated `daysAgo`.
        async function logAs(env, name, kg, daysAgo) {
            const { window } = env;
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: 999, exercise_name: name,
                source: 'library', status: 'completed', sets: [{ weight_kg: kg, reps: 5 }],
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
            if (!daysAgo) return;
            const backdated = new Date(Date.now() - daysAgo * 86400000).toISOString();
            for (const rec of await env.records.list('workoutsession')) {
                if (rec.id === session.id) await env.records.put('workoutsession', { ...rec, scheduled_date: backdated });
            }
        }
        const lib = (env, name, aliases) => env.window.apiCallDirect('/api/workout/exercise-library/create', 'POST', { name, aliases });
        const library = (env) => env.window.apiCallDirect('/api/workout/exercise-library');

        const DISTINCT = [
            'Paused Barbell Bench Press',
            'Cable Chest Press', 'Incline Cable Chest Press', 'Decline Cable Chest Press',
            'Deadlift', 'Sumo Kettlebell Deadlift', 'Single-Leg Romanian Deadlift',
        ];

        async function seedAudit(env) {
            await lib(env, 'Kettlebell Swings', ['Swings']);
            // "Goblet squat" is a case variant of the row's own name: dropped
            // from the stored aliases, it folds by key regardless.
            await lib(env, 'Goblet Squat', ['Goblet squat', 'Goblet Squats']);
            await lib(env, 'Lat pulldown', ['cable pulldown', 'cable bar lateral pulldown']);
            await lib(env, 'Barbell Bench Press', ['Bench Press']);
            for (const name of DISTINCT) await lib(env, name);
            for (const name of ['Swings', 'Kettlebell Swings', 'Goblet squat', 'Goblet Squats', 'Goblet Squat',
                'cable pulldown', 'cable bar lateral pulldown', 'Lat pulldown', 'Bench Press', 'Barbell Bench Press',
                ...DISTINCT]) {
                await logAs(env, name, 40);
            }
        }

        it('stores cleaned aliases and lists them on the library row', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await seedAudit(env);
            const byName = Object.fromEntries((await library(env)).map((i) => [i.name, i]));
            expect(byName['Goblet Squat'].aliases).toEqual(['Goblet Squats']);
            expect(byName['Lat pulldown'].aliases).toEqual(['cable pulldown', 'cable bar lateral pulldown']);
            // No aliases → no key, exactly like before.
            expect('aliases' in byName['Deadlift']).toBe(false);
        });

        it('folds every spelling into one exercise_totals row per movement, distinct movements untouched', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await seedAudit(env);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            const counts = Object.fromEntries(stats.exercise_totals.map((e) => [e.exercise_name, e.session_count]));
            expect(counts).toEqual({
                'Kettlebell Swings': 2,
                'Goblet Squat': 3,
                'Lat pulldown': 3,
                'Barbell Bench Press': 2,
                ...Object.fromEntries(DISTINCT.map((n) => [n, 1])),
            });
        });

        it('runs one PR chain across the alias boundary', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await lib(env, 'Kettlebell Swings', ['Swings']);
            await logAs(env, 'Swings', 24, 40);
            await logAs(env, 'Kettlebell Swings', 28);
            const stats = await env.window.apiCallDirect('/api/workout/stats?range=30d');
            expect(stats.totals.pr_count).toBe(1);
            expect(stats.prs).toEqual([
                { exercise_name: 'Kettlebell Swings', date: expect.any(String), weight_kg: 28, previous_kg: 24 },
            ]);
        });

        it('returns the merged history by any spelling or alias, and only its own for a distinct movement', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await seedAudit(env);
            const history = (name) => env.window.apiCallDirect(`/api/workout/exercises/history?name=${encodeURIComponent(name)}`);
            for (const name of ['Kettlebell Swings', 'Swings', '  swings ']) expect(await history(name)).toHaveLength(2);
            for (const name of ['Goblet Squat', 'goblet squat', 'Goblet Squats']) expect(await history(name)).toHaveLength(3);
            expect(await history('Bench Press')).toHaveLength(2);
            expect(await history('Paused Barbell Bench Press')).toHaveLength(1);
            expect(await history('Sumo Kettlebell Deadlift')).toHaveLength(1);
        });

        it('a rename keeps its history: the old name becomes an alias; a case-only rename adds none', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const item = await lib(env, 'Hammer Curls');
            await logAs(env, 'Hammer Curls', 14, 3);
            const update = (body) => env.window.apiCallDirect(`/api/workout/exercise-library/update?id=${item.id}`, 'PUT', body);
            // The library editor's payload: no `aliases` key.
            await update({ name: 'Dumbbell Hammer Curl', default_sets: 3 });
            await logAs(env, 'Dumbbell Hammer Curl', 16);

            let row = (await library(env)).find((i) => i.id === item.id);
            expect(row.aliases).toEqual(['Hammer Curls']);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals).toEqual([
                expect.objectContaining({ exercise_name: 'Dumbbell Hammer Curl', session_count: 2 }),
            ]);
            expect(await env.window.apiCallDirect('/api/workout/exercises/history?name=Hammer%20Curls')).toHaveLength(2);

            // Case-only: the key is unchanged, the stored aliases are kept.
            await update({ name: 'dumbbell hammer curl' });
            row = (await library(env)).find((i) => i.id === item.id);
            expect(row.aliases).toEqual(['Hammer Curls']);
            // Renaming back to the alias drops it rather than aliasing itself.
            await update({ name: 'Hammer Curls' });
            row = (await library(env)).find((i) => i.id === item.id);
            expect(row.aliases).toEqual(['dumbbell hammer curl']);
        });

        // The create guard refuses case twins since med-l5yr.2, so a pre-existing
        // one is seeded as the old guard let it in: created under a free name,
        // then renamed underneath the domain.
        async function seedCaseTwin(env, name, body) {
            const row = await env.window.apiCallDirect('/api/workout/exercise-library/create', 'POST', { ...body, name: `${name} (twin)` });
            const rec = (await env.records.list('exerciselibrary')).find((r) => r.id === row.id);
            await env.records.put('exerciselibrary', { ...rec, name });
        }

        // Case-duplicate rows (let in by the old case-sensitive guard, or from
        // an older client) share one key: every spelling — either row's alias
        // included — lands on the lower-id row, whatever order history ran in.
        for (const [label, order] of [['BB Bench first', ['BB Bench', 'Flat Bench']], ['Flat Bench first', ['Flat Bench', 'BB Bench']]]) {
            it(`a case-duplicate row's alias resolves to the lower-id winner (${label})`, async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                await env.window.apiCallDirect('/api/workout/exercise-library/create', 'POST', { name: 'Bench Press', body_part: 'chest', aliases: ['Flat Bench'] });
                await seedCaseTwin(env, 'bench press', { body_part: 'arms', aliases: ['BB Bench'] });
                await logAs(env, order[0], 60, 3);
                await logAs(env, order[1], 70);
                const stats = await env.window.apiCallDirect('/api/workout/stats');
                expect(stats.exercise_totals).toEqual([
                    expect.objectContaining({ exercise_name: 'Bench Press', body_part: 'chest', session_count: 2 }),
                ]);
                expect(stats.prs.map((p) => p.exercise_name)).toEqual(['Bench Press', 'Bench Press']);
            });
        }

        it('an untagged winning row borrows the tag of a tagged case-duplicate row, with no aliases anywhere', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await lib(env, 'Goblet squat');
            await seedCaseTwin(env, 'Goblet Squat', { body_part: 'upper legs' });
            await logAs(env, 'Goblet squat', 20, 3);
            await logAs(env, 'Goblet Squat', 24);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals).toEqual([
                expect.objectContaining({ exercise_name: 'Goblet squat', body_part: 'upper legs', session_count: 2 }),
            ]);
        });

        it('rejects an alias another row already answers to', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await lib(env, 'Kettlebell Swings', ['Swings']);
            const goblet = await lib(env, 'Goblet Squat');
            await expect(lib(env, 'Swing Variation', ['swings'])).rejects.toThrow(/already an exercise or alias/);
            await expect(env.window.apiCallDirect(`/api/workout/exercise-library/update?id=${goblet.id}`, 'PUT', {
                name: 'Goblet Squat', aliases: ['KETTLEBELL SWINGS'],
            })).rejects.toThrow(/already an exercise or alias/);
        });

        // med-l5yr.3 — merge folds a duplicate row (or a history-only name) into
        // a surviving row: aliases, empty tags, plan links; logs untouched.
        describe('merge (med-l5yr.3)', () => {
            const merge = (env, body) => env.window.apiCallDirect('/api/workout/exercise-library/merge', 'POST', body);

            it('folds the audited duplicates into one row each with the combined history', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                // History-only: logged before any library row answered to it.
                await logAs(env, 'Goblet Squats', 20, 9);
                const ks = await lib(env, 'Kettlebell Swings');
                const swings = await env.window.apiCallDirect('/api/workout/exercise-library/create', 'POST', {
                    name: 'Swings', aliases: ['KB Swing'], body_part: 'upper legs', notes: 'hip hinge',
                });
                const lat = await lib(env, 'Lat pulldown');
                const pulldowns = [await lib(env, 'cable pulldown'), await lib(env, 'cable bar lateral pulldown')];
                const goblet = await lib(env, 'Goblet Squat');
                for (const name of DISTINCT) await lib(env, name);
                for (const name of ['Swings', 'KB Swing', 'Kettlebell Swings', 'cable pulldown', 'cable bar lateral pulldown',
                    'Lat pulldown', 'Goblet Squat', ...DISTINCT]) {
                    await logAs(env, name, 40, 2);
                }
                // A plan row linked to the duplicate follows it to the survivor.
                const group = await env.window.apiCall('/api/workout/groups/create', 'POST', { name: 'Legs' });
                const variant = await env.window.apiCall('/api/workout/variants/create', 'POST', { group_id: group.id, name: 'A' });
                await env.window.apiCall('/api/workout/exercises/create', 'POST', {
                    variant_id: variant.id, exercise_name: 'Swings', target_sets: 3, target_reps_min: 15, order_index: 0,
                });
                const logsBefore = (await env.records.list('exerciselog')).map((l) => l.exercise_name).sort();

                const merged = await merge(env, { id: swings.id, into_id: ks.id });
                expect(merged).toMatchObject({ id: ks.id, aliases: ['Swings', 'KB Swing'], body_part: 'upper legs', notes: 'hip hinge' });
                for (const p of pulldowns) await merge(env, { id: p.id, into_id: lat.id });
                await merge(env, { name: 'Goblet Squats', into_id: goblet.id });

                const byName = Object.fromEntries((await library(env)).map((i) => [i.name, i]));
                expect(Object.keys(byName).sort()).toEqual(['Goblet Squat', 'Kettlebell Swings', 'Lat pulldown', ...DISTINCT].sort());
                expect(byName['Lat pulldown'].aliases).toEqual(['cable pulldown', 'cable bar lateral pulldown']);
                expect(byName['Goblet Squat'].aliases).toEqual(['Goblet Squats']);
                const stats = await env.window.apiCallDirect('/api/workout/stats');
                expect(Object.fromEntries(stats.exercise_totals.map((e) => [e.exercise_name, e.session_count]))).toEqual({
                    'Kettlebell Swings': 3, 'Lat pulldown': 3, 'Goblet Squat': 2,
                    ...Object.fromEntries(DISTINCT.map((n) => [n, 1])),
                });
                expect(await env.window.apiCallDirect('/api/workout/exercises/history?name=Swings')).toHaveLength(3);
                const [planRow] = await env.window.apiCall(`/api/workout/exercises?variant_id=${variant.id}`);
                expect([planRow.exercise_name, planRow.exercise_library_id]).toEqual(['Kettlebell Swings', ks.id]);
                // Logs are never rewritten.
                expect((await env.records.list('exerciselog')).map((l) => l.exercise_name).sort()).toEqual(logsBefore);
            });

            it('refuses self, a deleted target, a bad source and an unknown name', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const ks = await lib(env, 'Kettlebell Swings', ['Swings']);
                const dup = await lib(env, 'KB Swings');
                const statusOf = (body) => env.window.offlineAwareApiCall('/api/workout/exercise-library/merge', 'POST', body)
                    .then(() => 0, (e) => e.status);
                await expect(merge(env, { id: ks.id, into_id: ks.id })).rejects.toThrow(/into itself/);
                await expect(merge(env, { name: 'swings', into_id: ks.id })).rejects.toThrow(/into itself/);
                await expect(merge(env, { id: dup.id, name: 'Swings', into_id: ks.id })).rejects.toThrow(/exactly one/);
                await expect(merge(env, { name: 'Never Logged', into_id: ks.id })).rejects.toThrow(/No exercise named/);
                expect(await statusOf({ name: 'Never Logged', into_id: ks.id })).toBe(404);
                await env.window.apiCallDirect(`/api/workout/exercise-library/delete?id=${dup.id}`, 'DELETE');
                await expect(merge(env, { id: ks.id, into_id: dup.id })).rejects.toThrow(/into_id/);
                await expect(merge(env, { id: dup.id, into_id: ks.id })).rejects.toThrow(/id must be/);
                expect((await library(env)).map((i) => i.name)).toEqual(['Kettlebell Swings']);
            });

            it('a name that is only another row\'s alias is refused; that row\'s own name in any case merges it', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                await lib(env, 'Kettlebell Swings', ['Swings']);
                const goblet = await lib(env, 'Goblet Squat');
                await expect(merge(env, { name: 'Swings', into_id: goblet.id }))
                    .rejects.toThrow('"Swings" is an alias of Kettlebell Swings; merge Kettlebell Swings itself');
                expect((await library(env)).map((i) => i.name)).toEqual(['Goblet Squat', 'Kettlebell Swings']);
                const merged = await merge(env, { name: '  KETTLEBELL   swings ', into_id: goblet.id });
                expect(merged.aliases).toEqual(['Kettlebell Swings', 'Swings']);
                expect((await library(env)).map((i) => i.name)).toEqual(['Goblet Squat']);
            });

            it('a spelling a case twin answers to stays with it and is reported as skipped', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const squat = await lib(env, 'Squat');
                await seedCaseTwin(env, 'squat', {});
                const back = await lib(env, 'Back Squat');
                const merged = await merge(env, { id: squat.id, into_id: back.id });
                expect(merged.skipped_aliases).toEqual([{ name: 'Squat', owner: 'squat' }]);
                expect('aliases' in merged).toBe(false);
                expect((await library(env)).map((i) => i.name)).toEqual(['Back Squat', 'squat']);
            });

            it('a library log of the merged-away row keeps the survivor\'s equipment in suggest-target', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const { window } = env;
                const eq = await window.apiCall('/api/workout/equipment', 'POST', {
                    kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16],
                });
                const ks = await env.window.apiCallDirect('/api/workout/exercise-library/create', 'POST', {
                    name: 'Kettlebell Swings', equipment_id: eq.id,
                });
                const swings = await lib(env, 'Swings');
                const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: session.id, exercise_id: swings.id, exercise_name: 'Swings',
                    source: 'library', status: 'completed',
                    sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 16, reps: 12, set_type: 'normal' })),
                });
                await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
                await merge(env, { id: swings.id, into_id: ks.id });

                const sug = await window.apiCallDirect('/api/workout/exercises/suggest-target?name=Swings&goal=hypertrophy');
                expect(sug.equipment).toEqual({ id: eq.id, name: 'Hex DBs', min_step_kg: 2 });
            });
        });

        it('exercises/names lists history-only names, and one entry once the alias lands', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const ks = await lib(env, 'Kettlebell Swings');
            // The oldest spelling differs by case only; the newest one is shown.
            await logAs(env, 'swings', 20, 5);
            for (let i = 0; i < 11; i++) await logAs(env, 'Swings', 24);
            await logAs(env, 'Kettlebell Swings', 28);

            const all = () => env.window.apiCallDirect('/api/workout/exercises/names');
            const names = async () => (await all()).map(({ name, key, log_count, library_id }) => ({ name, key, log_count, library_id }));
            expect(await names()).toEqual([
                { name: 'Kettlebell Swings', key: 'kettlebell swings', log_count: 1, library_id: ks.id },
                { name: 'Swings', key: 'swings', log_count: 12, library_id: null },
            ]);

            await env.window.apiCallDirect(`/api/workout/exercise-library/update?id=${ks.id}`, 'PUT', {
                name: 'Kettlebell Swings', aliases: ['Swings'],
            });
            expect(await names()).toEqual([
                { name: 'Kettlebell Swings', key: 'kettlebell swings', log_count: 13, library_id: ks.id },
            ]);
            // Per-spelling counts ride along for the editor's "Also logged as"
            // (med-l5yr.4): newest spelling first, each with its newest date.
            const [entry] = await all();
            expect(entry.last_date).toEqual(expect.any(String));
            expect(entry.spellings.map(({ name, log_count }) => ({ name, log_count }))).toEqual([
                { name: 'Kettlebell Swings', log_count: 1 },
                { name: 'Swings', log_count: 12 },
            ]);
        });
    });

    describe('weight sanity (med-l5yr.5)', () => {
        // One completed ad-hoc session with one per-set log of `name`,
        // backdated `daysAgo`. Returns the log.
        async function logSets(env, name, sets, daysAgo) {
            const { window } = env;
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: 999, exercise_name: name,
                source: 'library', status: 'completed', sets,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
            if (daysAgo) {
                const backdated = new Date(Date.now() - daysAgo * 86400000).toISOString();
                for (const rec of await env.records.list('workoutsession')) {
                    if (rec.id === session.id) await env.records.put('workoutsession', { ...rec, scheduled_date: backdated });
                }
            }
            return { ...log, session_id: session.id };
        }
        const sets = (...kgs) => kgs.map((weight_kg) => ({ weight_kg, reps: 8 }));
        const history = (env, name) => env.window.apiCallDirect(`/api/workout/exercises/history?name=${encodeURIComponent(name)}`);
        const flagsOf = (row) => row.sets.map((s) => s.flag || null);

        // The real slip: 255 kg among 50 kg goblet-squat sessions.
        async function seedSlip(env) {
            for (let d = 10; d > 5; d--) await logSets(env, 'Goblet Squat', sets(50, 50, 50), d);
            return logSets(env, 'Goblet Squat', sets(50, 255, 50));
        }

        it('flags the jump in history with the reference, and it counts for nothing but the session', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const slip = await seedSlip(env);
            const rows = await history(env, 'goblet squat');
            expect(flagsOf(rows[0])).toEqual([null, 'jump', null]);
            expect(rows[0].sets[1].reference_kg).toBe(50);
            expect(rows.slice(1).every((r) => flagsOf(r).every((f) => f === null))).toBe(true);

            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals).toEqual([expect.objectContaining({
                exercise_name: 'Goblet Squat', session_count: 6, max_weight_kg: 50,
                total_volume_kg: 6 * 3 * 50 * 8 - 50 * 8,
            })]);
            expect(stats.prs.map((p) => p.weight_kg)).toEqual([50]);
            // The next target is judged without it.
            const suggest = await env.window.apiCallDirect('/api/workout/exercises/suggest-target?name=Goblet%20Squat&goal=general');
            expect(suggest.last.weight_kg).toBe(50);
            // The "before you save" context for that session: the other logs,
            // oldest first, and where this one sits among them.
            const s50 = { weight_kg: 50, set_type: 'normal' };
            const earlier = Array.from({ length: 5 }, () => ({ sets: [s50, s50, s50] }));
            expect(await env.window.apiCallDirect(`/api/workout/exercises/weight-check?name=Goblet%20Squat&session_id=${slip.session_id}&log_id=${slip.id}`))
                .toEqual({ logs: earlier, index: 5, unweighted: false });
            // A new log in that session is judged after the session's own.
            expect(await env.window.apiCallDirect(`/api/workout/exercises/weight-check?name=Goblet%20Squat&session_id=${slip.session_id}`))
                .toEqual({ logs: [...earlier, { sets: [s50, { weight_kg: 255, set_type: 'normal' }, s50] }], index: 6, unweighted: false });
        });

        it('two logs of one exercise in a session: the earlier one is part of the later one\'s baseline, in stats and history alike', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            for (let d = 9; d > 6; d--) await logSets(env, 'Goblet Squat', sets(50), d);
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            const create = (id, name, kg) => window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: id, exercise_name: name, source: 'library', status: 'completed', sets: sets(kg),
            });
            const a = await create(998, 'Goblet Squat', 60);
            const b = await create(999, 'goblet squat', 110);
            expect(a.id).toBeLessThan(b.id);
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const rows = await history(env, 'Goblet Squat');
            expect(rows.every((r) => flagsOf(r).every((f) => f === null))).toBe(true);
            const stats = await window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals[0].max_weight_kg).toBe(110);
            const one = (kg) => ({ sets: [{ weight_kg: kg, set_type: 'normal' }] });
            expect(await window.apiCallDirect(`/api/workout/exercises/weight-check?name=Goblet%20Squat&session_id=${session.id}&log_id=${b.id}`))
                .toEqual({ logs: [one(50), one(50), one(50), one(60)], index: 4, unweighted: false });
        });

        // Repeated means real (Archie's amended ruling): a later log at >= 80%
        // of a jump accepts it, so real progress never cascades into flags.
        it('a beginner progression 20×3 → 45 → 50 → 55 flags nothing; 55 is the PR', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            for (const [d, kg] of [[9, 20], [8, 20], [7, 20], [6, 45], [5, 50]]) await logSets(env, 'Back Squat', sets(kg), d);
            await logSets(env, 'Back Squat', sets(55));
            const rows = await history(env, 'Back Squat');
            expect(rows.every((r) => flagsOf(r).every((f) => f === null))).toBe(true);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals[0].max_weight_kg).toBe(55);
            expect(stats.prs[0]).toEqual(expect.objectContaining({ weight_kg: 55 }));
        });

        it('20×3 → 255 → 45 → 50 flags only the 255', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            for (const [d, kg] of [[9, 20], [8, 20], [7, 20], [6, 255], [5, 45]]) await logSets(env, 'Back Squat', sets(kg), d);
            await logSets(env, 'Back Squat', sets(50));
            const rows = await history(env, 'Back Squat');
            expect(rows.map((r) => flagsOf(r)[0])).toEqual([null, null, 'jump', null, null, null]);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals[0].max_weight_kg).toBe(50);
        });

        it('before you save: 47.5 after an unhealed 45 is not flagged, and heals the 45', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            for (const [d, kg] of [[9, 20], [8, 20], [7, 20]]) await logSets(env, 'Back Squat', sets(kg), d);
            const jump = await logSets(env, 'Back Squat', sets(45), 6);
            expect(flagsOf((await history(env, 'Back Squat'))[0])).toEqual(['jump']);
            const session = (await env.window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            const ctx = await env.window.apiCallDirect(`/api/workout/exercises/weight-check?name=Back%20Squat&session_id=${session.id}`);
            expect(ctx.index).toBe(4);
            const { flagSets, flagLogs } = await import('../../../domain/weight-sanity.js');
            expect(flagSets([{ weight_kg: 47.5, set_type: 'normal' }], ctx).flags).toEqual([null]);
            // The same pre-pass with 47.5 in place accepts the 45 as real.
            expect(flagLogs([...ctx.logs, { sets: [{ weight_kg: 47.5 }] }], false)[3]).toEqual([null]);
            expect(jump.id).toBeGreaterThan(0);
        });

        it("a confirmed set counts again; a re-save without the mark (an older client) brings the flag back", async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const slip = await seedSlip(env);
            const update = (s) => env.window.apiCallDirect('/api/workout/sessions/logs/update', 'POST', { id: slip.id, sets: s });
            await update([{ weight_kg: 50, reps: 8 }, { weight_kg: 255, reps: 8, confirmed: true }, { weight_kg: 50, reps: 8 }]);
            let rows = await history(env, 'Goblet Squat');
            expect(flagsOf(rows[0])).toEqual([null, null, null]);
            expect(rows[0].sets[1].confirmed).toBe(true);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.exercise_totals[0].max_weight_kg).toBe(255);
            expect(stats.prs[0]).toEqual(expect.objectContaining({ weight_kg: 255, previous_kg: 50 }));

            await update(sets(50, 255, 50));
            rows = await history(env, 'Goblet Squat');
            expect(flagsOf(rows[0])).toEqual([null, 'jump', null]);
        });

        it('no flag on a first log or on a normal progression', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logSets(env, 'Front Squat', sets(255));
            for (let d = 9; d > 6; d--) await logSets(env, 'Bench', sets(60), d);
            await logSets(env, 'Bench', sets(70, 120));
            for (const name of ['Front Squat', 'Bench']) {
                const rows = await history(env, name);
                expect(rows.every((r) => flagsOf(r).every((f) => f === null))).toBe(true);
            }
        });

        it('flags kg on a band, not 0 kg and not a banded barbell lift', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logSets(env, 'Band pull-apart', sets(75, 0));
            await logSets(env, 'Banded Squat', sets(100));
            expect(flagsOf((await history(env, 'Band pull-apart'))[0])).toEqual(['unweighted', null]);
            expect(flagsOf((await history(env, 'Banded Squat'))[0])).toEqual([null]);
        });

        it('a band weighted in two logs is not flagged: the user means it', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await logSets(env, 'Band pull-apart', sets(15), 2);
            await logSets(env, 'Band pull-apart', sets(15));
            const rows = await history(env, 'Band pull-apart');
            expect(rows.every((r) => flagsOf(r).every((f) => f === null))).toBe(true);
        });

        // A legacy flat log (no `sets`, or `sets: []`) is judged as its
        // synthesized rows: details carry the flag, one confirm holds.
        for (const [label, legacy] of [['sets absent', undefined], ['sets: []', []]]) {
            async function flatLog(env, name, weight_kg, reps) {
                const { window } = env;
                const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                const log = await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: session.id, exercise_id: 999, exercise_name: name, source: 'library',
                    status: 'completed',
                });
                await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
                // An old bundle's flat write: scalars only.
                for (const rec of await env.records.list('exerciselog')) {
                    if (rec.id === log.id) {
                        const { sets: _drop, ...r } = rec;
                        const rest = { ...r, sets_completed: 1, reps_completed: reps, weight_kg };
                        await env.records.put('exerciselog', legacy ? { ...rest, sets: legacy } : rest);
                    }
                }
                return { ...log, session_id: session.id };
            }

            it(`a flat band log carries its flag in session details (${label})`, async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const band = await flatLog(env, 'Band pull-apart', 75, 15);
                const d = await env.window.apiCallDirect(`/api/workout/sessions/details?id=${band.session_id}`);
                expect(d.logs[0]).toEqual(expect.objectContaining({ flag: 'unweighted', reference_kg: null }));
            });

            it(`one "It's right" confirms a flat slip (${label})`, async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                for (let d = 10; d > 5; d--) await logSets(env, 'Goblet Squat', sets(50), d);
                const slip = await flatLog(env, 'Goblet Squat', 255, 8);
                const details = () => env.window.apiCallDirect(`/api/workout/sessions/details?id=${slip.session_id}`);
                expect((await details()).logs[0]).toEqual(expect.objectContaining({ flag: 'jump', reference_kg: 50 }));
                // What the editor sends: its synthesized row, unchanged, marked.
                await env.window.apiCallDirect('/api/workout/sessions/logs/update', 'POST', {
                    id: slip.id, sets: [{ weight_kg: 255, reps: 8, confirmed: true }],
                });
                const rows = await history(env, 'Goblet Squat');
                expect(rows[0].sets[0].confirmed).toBe(true);
                expect(flagsOf(rows[0])).toEqual([null]);
                expect((await details()).logs[0].flag).toBeUndefined();
            });
        }

        it('a scalar-only update keeps a confirmation that still matches; MCP session details carry the flag', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const slip = await seedSlip(env);
            const details = () => env.window.apiCallDirect(`/api/workout/sessions/details?id=${slip.session_id}`);
            expect((await details()).logs[0].sets.map((s) => s.flag || null)).toEqual([null, 'jump', null]);
            const update = (body) => env.window.apiCallDirect('/api/workout/sessions/logs/update', 'POST', { id: slip.id, ...body });
            // A fresh confirm in the same save as its new weight (set 1: 50 →
            // 255 within the autosave debounce) is kept, like createLog.
            await update({ sets: [{ weight_kg: 255, reps: 8, confirmed: true }, { weight_kg: 255, reps: 8, confirmed: true }] });
            let rows = await history(env, 'Goblet Squat');
            expect(rows[0].sets.map((s) => s.confirmed === true)).toEqual([true, true]);
            // A stored confirm echoed back with a changed weight is stale: dropped.
            await update({ sets: [{ weight_kg: 300, reps: 8, confirmed: true }, { weight_kg: 255, reps: 8, confirmed: true }] });
            rows = await history(env, 'Goblet Squat');
            expect(rows[0].sets.map((s) => s.confirmed === true)).toEqual([false, true]);
            await update({ sets: [{ weight_kg: 255, reps: 8, confirmed: true }, { weight_kg: 255, reps: 8, confirmed: true }] });
            // A flat update (other reps) keeps the confirmed sets of the same weight.
            await update({ sets_completed: 2, reps_completed: 10, weight_kg: 255 });
            rows = await history(env, 'Goblet Squat');
            expect(rows[0].sets.map((s) => [s.weight_kg, s.reps, s.confirmed === true])).toEqual([[255, 10, true], [255, 10, true]]);
            expect(flagsOf(rows[0])).toEqual([null, null]);
            expect((await details()).logs[0].sets.every((s) => !s.flag)).toBe(true);
        });
    });

    describe('own-baseline hard-set band (med-904.3)', () => {
        // One completed session per entry, aged by rewriting its scheduled_date
        // — the same backdating the range tests use.
        async function seedWindows(env, plan) {
            const { window } = env;
            const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Squat' });
            for (const { daysAgo, sets } of plan) {
                const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
                    status: 'completed',
                    sets: Array.from({ length: sets }, () => ({ weight_kg: 100, reps: 5 })),
                });
                await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
                const rec = (await env.records.list('workoutsession')).find((r) => r.id === session.id);
                await env.records.put('workoutsession', {
                    ...rec, scheduled_date: new Date(Date.now() - daysAgo * 86400000).toISOString(),
                });
            }
        }

        it('is null until there are three whole trailing windows behind it', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const empty = await env.window.apiCallDirect('/api/workout/stats');
            // Present-but-null, same contract as daily_activity.
            expect('hard_set_band' in empty).toBe(true);
            expect(empty.hard_set_band).toBeNull();

            // A two-week-old account has no "usual" yet: averaging its partial
            // history would call every honest session "above".
            await seedWindows(env, [{ daysAgo: 1, sets: 10 }, { daysAgo: 8, sets: 10 }]);
            expect((await env.window.apiCallDirect('/api/workout/stats')).hard_set_band).toBeNull();
        });

        it('bands the last 7 days against the average of the three windows before it', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await seedWindows(env, [
                { daysAgo: 1, sets: 10 },   // current window
                { daysAgo: 8, sets: 10 },   // baseline windows…
                { daysAgo: 15, sets: 10 },
                { daysAgo: 22, sets: 10 },
                { daysAgo: 30, sets: 7 },   // older history: anchors the baseline gate, outside every window
            ]);

            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.hard_set_band).toEqual({
                current: 10, baseline: 10, low: 8, high: 12, status: 'in_range',
            });
            // Range-independent, like current_streak_weeks — "am I training my
            // usual amount" is not a property of the pill you tapped.
            const week = await env.window.apiCallDirect('/api/workout/stats?range=7d');
            expect(week.hard_set_band).toEqual(stats.hard_set_band);
        });

        it('calls a light week below the band', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            await seedWindows(env, [
                { daysAgo: 1, sets: 2 },
                { daysAgo: 8, sets: 10 },
                { daysAgo: 15, sets: 10 },
                { daysAgo: 22, sets: 10 },
                { daysAgo: 30, sets: 7 },
            ]);

            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.hard_set_band).toMatchObject({ current: 2, low: 8, status: 'below' });
        });
    });

    it('range scopes the load aggregates, while weekly_volume keeps the wider heatmap span', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Deadlift' });
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
            status: 'completed',
            sets: [{ weight_kg: 120, reps: 3 }, { weight_kg: 120, reps: 3 }],
        });
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        // Same 60-day backdate as the counts test above: inside 90d/all, outside 7d/30d.
        const backdated = new Date(Date.now() - 60 * 86400000).toISOString();
        for (const rec of await env.records.list('workoutsession')) {
            await env.records.put('workoutsession', { ...rec, scheduled_date: backdated });
        }

        const near = await window.apiCallDirect('/api/workout/stats?range=30d');
        expect(near.totals).toEqual({ volume_kg: 0, hard_sets: 0, easy_sets: 0, reps: 0, pr_count: 0 });
        expect(near.exercise_totals).toBeNull();
        // ...but the 12-week heatmap still covers a 60-day-old week, so its
        // tonnage bucket is present even when the range excludes it from totals.
        expect(near.weekly_volume.reduce((sum, w) => sum + w.volume_kg, 0)).toBe(720);

        const far = await window.apiCallDirect('/api/workout/stats?range=90d');
        expect(far.totals).toEqual({ volume_kg: 720, hard_sets: 2, easy_sets: 0, reps: 6, pr_count: 1 });
        expect(far.exercise_totals).toHaveLength(1);
        expect(far.exercise_totals[0]).toMatchObject({ exercise_name: 'Deadlift', sets: 2, max_weight_kg: 120 });
    });

    it('exercise_totals carries the library body_part tag (by name, case-insensitive) and omits it when unset', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const tagged = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Тяга блока', body_part: 'back' });
        const plain = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Mystery' });
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        for (const item of [tagged, plain]) {
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: item.name.toUpperCase(), source: 'library',
                status: 'completed', sets: [{ weight_kg: 50, reps: 5 }],
            });
        }
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        const stats = await window.apiCallDirect('/api/workout/stats');
        // The upper-cased logs resolve to their library rows (med-l5yr.1), so
        // the rows carry the library spelling.
        const byName = Object.fromEntries(stats.exercise_totals.map((e) => [e.exercise_name, e]));
        expect(byName['Тяга блока'].body_part).toBe('back');
        expect('body_part' in byName['Mystery']).toBe(false);
    });

    // POST /api/workout/exercise-library/auto-tag (web/domain/exercisetag.js):
    // names → the user's own provider → library body_part. Only the exercise
    // NAMES cross the wire; the provider's answer is validated against the
    // catalog vocabulary before anything is written.
    it('auto-tag sends only the names to the provider and writes accepted tags into the library', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        await window.apiCall('/api/settings/integrations', 'PATCH', {
            openai: { api_key: 'sk-test-dummy', url: 'https://api.example.test/v1' },
        });
        const existing = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Тяга блока', default_sets: 3 });

        const fetchSpy = vi.fn(async () => ({
            ok: true, status: 200,
            async text() {
                return JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [
                    { name: 'тяга блока', body_part: 'back' },       // case-insensitive match to the library row
                    { name: 'Присед', body_part: 'upper legs' },     // no row yet -> bare row gets created
                    { name: 'Not an exercise', body_part: 'unknown' },
                    { name: 'Weird', body_part: 'tentacles' },       // outside the vocabulary -> skipped
                ] }) } }] });
            },
        }));
        vi.stubGlobal('fetch', fetchSpy);
        try {
            const res = await window.apiCallDirect('/api/workout/exercise-library/auto-tag', 'POST', {
                names: ['Тяга блока', 'Присед', 'Not an exercise', 'Weird', ' ', 'Присед'],
            });
            expect(res).toEqual({
                tagged: [{ name: 'Тяга блока', body_part: 'back' }, { name: 'Присед', body_part: 'upper legs' }],
                skipped: ['Not an exercise', 'Weird'],
            });

            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(fetchSpy.mock.calls[0][0]).toBe('https://api.example.test/v1/chat/completions');
            const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
            expect(sent.messages[1].content).toBe(JSON.stringify({ names: ['Тяга блока', 'Присед', 'Not an exercise', 'Weird'] }));
            expect(sent.response_format.json_schema.name).toBe('exercise_tags');
        } finally {
            vi.unstubAllGlobals();
        }

        const library = await window.apiCall('/api/workout/exercise-library');
        const byName = Object.fromEntries(library.map((i) => [i.name, i]));
        // The existing row keeps its other fields and only gains the tag.
        expect(byName['Тяга блока']).toMatchObject({ id: existing.id, default_sets: 3, body_part: 'back' });
        expect(byName['Присед']).toMatchObject({ body_part: 'upper legs' });
        expect(Object.keys(byName).sort()).toEqual(['Присед', 'Тяга блока']);
    });

    it('auto-tag rejects an empty name list without calling the provider', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const fetchSpy = vi.fn();
        vi.stubGlobal('fetch', fetchSpy);
        try {
            await expect(env.window.apiCallDirect('/api/workout/exercise-library/auto-tag', 'POST', { names: [] }))
                .rejects.toThrow(/names is required/);
        } finally {
            vi.unstubAllGlobals();
        }
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('exercise_totals covers every exercise trained, not just the top-8 slice', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        // Nine exercises with strictly descending volume — the ninth cannot make
        // the top-8 cut, which is exactly what the Balance view needs to see.
        for (let i = 0; i < 9; i++) {
            const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: `Move ${i}` });
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: item.name, source: 'library',
                status: 'completed', sets: [{ weight_kg: 100 - i, reps: 5 }],
            });
        }
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        const stats = await window.apiCallDirect('/api/workout/stats');
        expect(stats.top_exercises).toHaveLength(8);
        expect(stats.exercise_totals).toHaveLength(9);
        const topNames = stats.top_exercises.map((e) => e.exercise_name);
        expect(topNames).not.toContain('Move 8');
        expect(stats.exercise_totals.map((e) => e.exercise_name)).toContain('Move 8');
        // Every exercise is a first-ever lift, so every one of them is a PR.
        expect(stats.totals.pr_count).toBe(9);
    });

    it('exercises/history returns completed logs for one exercise with per-set arrays + session dates, newest-first', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const item = await window.apiCall('/api/workout/exercise-library/create', 'POST', { name: 'Bench' });

        // Two completed ad-hoc sessions of the same exercise, each carrying a
        // per-set array (incl. a warm-up the read passes through untouched).
        for (const setsArg of [
            [{ weight_kg: 40, reps: 10, set_type: 'warmup' }, { weight_kg: 80, reps: 5 }],
            [{ weight_kg: 85, reps: 5 }, { weight_kg: 85, reps: 4 }],
        ]) {
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: item.name,
                source: 'library', status: 'completed', sets: setsArg,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
        }

        const history = await window.apiCallDirect('/api/workout/exercises/history?name=Bench');
        expect(history).toHaveLength(2);
        for (const entry of history) {
            expect(entry.date).toBeTruthy();
            expect(Array.isArray(entry.sets)).toBe(true);
            expect(entry.session_id).toBeGreaterThan(0);
            // The session's within-day key — scheduled_date is day-granular, so
            // the graph series orders same-day sessions on this (med-qj4.7).
            expect(entry.scheduled_time).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
        }
        // Per-set arrays ride through verbatim (warm-up preserved for the reader).
        const allSets = history.flatMap((e) => e.sets);
        expect(allSets.some((s) => s.set_type === 'warmup' && s.weight_kg === 40)).toBe(true);
        expect(allSets.some((s) => s.weight_kg === 85 && s.reps === 5)).toBe(true);

        // Library-only history has no workout_exercises row to inherit a goal
        // from, so training_goal stays null and the UI falls back to the default.
        expect(history.every((e) => e.training_goal === null)).toBe(true);

        // A different exercise name returns nothing.
        const none = await window.apiCallDirect('/api/workout/exercises/history?name=Deadlift');
        expect(none).toEqual([]);
    });

    // med-qj4.6.4/.5: the detail view's headline emphasis + near-failure advisory
    // are goal-driven, and the exercise NAME is the only handle the client has —
    // so the effective goal rides on the history response.
    it('exercises/history carries the exercise\'s effective training goal', async () => {
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
        const { window } = env;
        const group = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Strength Block', training_goal: 'strength',
        });
        const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
            group_id: group.id, name: 'A',
        });
        const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variant.id, exercise_name: 'Squat', target_sets: 3, target_reps_min: 5,
        });

        const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: session.id, exercise_id: exercise.id, exercise_name: 'Squat',
            source: 'schedule', status: 'completed', sets: [{ weight_kg: 100, reps: 5, rpe: 8 }],
        });
        await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

        // Inherited from the routine (no per-exercise override).
        let history = await window.apiCallDirect('/api/workout/exercises/history?name=Squat');
        expect(history).toHaveLength(1);
        expect(history[0].training_goal).toBe('strength');

        // An explicit per-exercise override wins over the routine's goal.
        await window.apiCall(`/api/workout/exercises/update?id=${exercise.id}`, 'PUT', {
            variant_id: variant.id, exercise_name: 'Squat',
            target_sets: 3, target_reps_min: 5, training_goal: 'endurance',
        });
        history = await window.apiCallDirect('/api/workout/exercises/history?name=Squat');
        expect(history[0].training_goal).toBe('endurance');

        // A second routine logs the same exercise name later. The goal must come
        // from the NEWEST scheduled log, not from whichever record the store
        // returns first — otherwise a retired routine's emphasis sticks.
        const group2 = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Hypertrophy Block', training_goal: 'hypertrophy',
        });
        const variant2 = await window.apiCall('/api/workout/variants/create', 'POST', {
            group_id: group2.id, name: 'A',
        });
        const exercise2 = await window.apiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variant2.id, exercise_name: 'Squat', target_sets: 3, target_reps_min: 10,
        });
        const later = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall(`/api/workout/sessions/status?id=${later.id}`, 'PUT', { status: 'in_progress' });
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: later.id, exercise_id: exercise2.id, exercise_name: 'Squat',
            source: 'schedule', status: 'completed', sets: [{ weight_kg: 60, reps: 10 }],
        });
        await window.apiCall(`/api/workout/sessions/status?id=${later.id}`, 'PUT', { status: 'completed' });

        history = await window.apiCallDirect('/api/workout/exercises/history?name=Squat');
        expect(history).toHaveLength(2);
        expect(history[0].training_goal).toBe('hypertrophy');
    });

    // med-73o: the exercise editor's weight suggestion. The contract that
    // matters is not the number in isolation — it is that the number comes from
    // the SAME progression engine that advances a plan after a session, so the
    // editor can never prescribe a weight the automatic progression disagrees
    // with. Every case below drives it through the real shim router.
    describe('exercises/suggest-target (med-73o)', () => {
        // One completed library session of `name` with the given per-set array.
        async function logSession(window, name, sets) {
            const items = await window.apiCall('/api/workout/exercise-library');
            const item = (items || []).find((i) => i.name === name)
                || await window.apiCall('/api/workout/exercise-library/create', 'POST', { name });
            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: item.id, exercise_name: name,
                source: 'library', status: 'completed', sets,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
            return item;
        }

        it('returns null for a name with no history at all, so the editor field stays blank', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const suggestion = await env.window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Deadlift&goal=strength');
            expect(suggestion).toBeNull();
        });

        it('returns null for an empty name (the Add modal opens before anything is typed)', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            expect(await env.window.apiCallDirect('/api/workout/exercises/suggest-target?name=')).toBeNull();
        });

        it('bumps the load when the rep target is hit, and carries the top-set RPE evidence', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            // Strength: band 3-6 reps, linear preset. Two work sets at the
            // band's ceiling, rated RPE 8 → the bump fires; the effort shown
            // is the top set.
            await logSession(window, 'Squat', [
                { weight_kg: 60, reps: 8, set_type: 'warmup' },
                { weight_kg: 100, reps: 6, rpe: 8 },
                { weight_kg: 100, reps: 6, rpe: 8 },
            ]);

            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Squat&goal=strength');
            // Linear preset, default 2.5 kg step, anchored to the LOGGED weight.
            expect(s.target_weight_kg).toBe(102.5);
            expect(s.training_goal).toBe('strength');
            // Evidence: the max working load and the MINIMUM reps across the
            // work sets — the numbers the engine actually judged, warm-up excluded.
            expect(s.last.weight_kg).toBe(100);
            expect(s.last.reps).toBe(6);
            expect(s.last.effort).toBe('RPE 8 · 2 RIR');
            expect(s.last.logged_at).toBeTruthy();
        });

        it('bumps the load even with reps in reserve, and shows the top-set effort (no effort gate)', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            // RPE 6 = 4 RIR, far from failure — med-qj4.10 bumps anyway; the
            // effort rides along as evidence, not as a veto.
            await logSession(window, 'Squat', [{ weight_kg: 100, reps: 6, rpe: 6 }]);

            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Squat&goal=strength');
            expect(s.target_weight_kg).toBe(102.5);
            expect(s.last.effort).toBe('RPE 6 · 4 RIR');
        });

        it('still suggests with ZERO effort logged anywhere, and omits the effort entirely', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            // No `rpe` on any set — the common case. The progression rule alone
            // decides, which still beats a blank field. `effort` must be null,
            // never '' or 'RPE null'.
            await logSession(window, 'Squat', [
                { weight_kg: 100, reps: 6 },
                { weight_kg: 100, reps: 6 },
            ]);

            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Squat&goal=strength');
            expect(s.target_weight_kg).toBe(102.5);
            expect(s.last.effort).toBeNull();
        });

        it('reads the NEWEST completed log, not the first one stored', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            await logSession(window, 'Squat', [{ weight_kg: 90, reps: 6, rpe: 9 }]);
            await logSession(window, 'Squat', [{ weight_kg: 110, reps: 6, rpe: 9 }]);

            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Squat&goal=strength');
            expect(s.last.weight_kg).toBe(110);
            expect(s.target_weight_kg).toBe(112.5);
        });

        it('a goal with no progression (general) mirrors the last weight rather than inventing a bump', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            await logSession(window, 'Squat', [{ weight_kg: 100, reps: 12, rpe: 9 }]);

            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Squat&goal=general');
            expect(s.target_weight_kg).toBe(100);
        });

        it('a bodyweight-only history suggests nothing — there is no load to prescribe', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            await logSession(window, 'Pull-up', [{ weight_kg: 0, reps: 10, rpe: 9 }]);

            expect(await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Pull-up&goal=hypertrophy')).toBeNull();
        });

        // THE pin: the suggestion must equal what the progression engine would
        // prescribe for the same log under the same goal. A second weight model
        // that drifted from progression_preview would be worse than no
        // suggestion at all, and only an end-to-end comparison catches that.
        it('agrees, to the kilo, with what progression-preview proposes for the same log + goal', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            // A real plan whose exercise carries exactly what the editor's goal
            // cascade seeds for hypertrophy: 8-12 reps, `double`, default step.
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Push', training_goal: 'hypertrophy',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name: 'Bench', target_sets: 3,
                target_reps_min: 8, target_reps_max: 12,
                progression_rule: { type: 'double' },
            });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            const sets = [
                { weight_kg: 70, reps: 12, rpe: 9 },
                { weight_kg: 70, reps: 12, rpe: 9 },
                { weight_kg: 70, reps: 12, rpe: 9 },
            ];
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: exercise.id, exercise_name: 'Bench',
                source: 'schedule', status: 'completed', sets,
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const row = preview.exercises.find((e) => e.exercise_name === 'Bench');
            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Bench&goal=hypertrophy');

            expect(row.proposed.target_weight_kg).toBe(72.5);
            expect(s.target_weight_kg).toBe(row.proposed.target_weight_kg);
            // …and they explain themselves with the same effort string.
            expect(s.last.effort).toBe(row.effort);
        });

        // med-qj4.10 acceptance 4: effort is judged and shown on the TOP set —
        // @5/@8/@9 reads RPE 9, in both the preview and the suggestion.
        it('reports the top-set effort in preview and suggestion for a mixed-RPE log', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Push', training_goal: 'hypertrophy',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name: 'Lateral', target_sets: 3,
                target_reps_min: 8, target_reps_max: 12,
                progression_rule: { type: 'double' },
            });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: exercise.id, exercise_name: 'Lateral',
                source: 'schedule', status: 'completed',
                sets: [
                    { weight_kg: 10, reps: 12, rpe: 5 },
                    { weight_kg: 10, reps: 12, rpe: 8 },
                    { weight_kg: 10, reps: 12, rpe: 9 },
                ],
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const row = preview.exercises.find((e) => e.exercise_name === 'Lateral');
            expect(row.effort).toBe('RPE 9 · 1 RIR');
            // At the ceiling the bump fires (no gate) — and the suggestion
            // explains itself with the same top-set string.
            expect(row.proposed.target_weight_kg).toBe(12.5);
            const s = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Lateral&goal=hypertrophy');
            expect(s.last.effort).toBe('RPE 9 · 1 RIR');
            expect(s.last.effort).toBe(row.effort);
        });

        // med-niix.2 — a bound exercise previews (and suggests) the snapped
        // load, with the equipment and the raw→snapped mapping riding along so
        // a proposal that differs from logged+increment explains itself.
        it('preview carries equipment+snap for a bound exercise and the suggestion agrees', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Legs', training_goal: 'strength',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name: 'Squat', target_sets: 3,
                target_reps_min: 5, target_reps_max: 6,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });
            const eq = await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'plated', name: 'Ohio bar', bar_kg: 20, sides: 2,
                plates: [{ kg: 20, count: 2 }, { kg: 10, count: 2 }],
            });
            const lib = (await window.apiCall('/api/workout/exercise-library')).find((l) => l.name === 'Squat');
            await window.apiCall(`/api/workout/exercise-library/update?id=${lib.id}`, 'PUT', { ...lib, equipment_id: eq.id });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: exercise.id, exercise_name: 'Squat',
                source: 'schedule', status: 'completed',
                sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 60, reps: 6, set_type: 'normal' })),
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const row = preview.exercises.find((e) => e.exercise_name === 'Squat');
            expect(row.proposed.target_weight_kg).toBe(80);
            expect(row.equipment).toMatchObject({ id: eq.id, name: 'Ohio bar', min_step_kg: 20 });
            expect(row.snap).toEqual({ raw_kg: 62.5, snapped_kg: 80, reason: null });

            // Strength seeds the same linear preset + default step the plan
            // carries, so the suggestion must land on the same snapped load.
            const sug = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Squat&goal=strength');
            expect(sug.target_weight_kg).toBe(80);
            expect(sug.equipment).toMatchObject({ id: eq.id, name: 'Ohio bar', min_step_kg: 20 });
            expect(sug.snap).toEqual({ raw_kg: 62.5, snapped_kg: 80, reason: null });
        });

        it('at max the preview holds the weight with snap.reason at_max and the suggestion agrees', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Push', training_goal: 'hypertrophy',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name: 'Curl', target_sets: 3,
                target_reps_min: 8, target_reps_max: 12,
                progression_rule: { type: 'double', increment_kg: 2.5, min_reps: 8, max_reps: 12 },
            });
            const eq = await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16],
            });
            const lib = (await window.apiCall('/api/workout/exercise-library')).find((l) => l.name === 'Curl');
            await window.apiCall(`/api/workout/exercise-library/update?id=${lib.id}`, 'PUT', { ...lib, equipment_id: eq.id });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: exercise.id, exercise_name: 'Curl',
                source: 'schedule', status: 'completed',
                sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 16, reps: 12, set_type: 'normal' })),
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const row = preview.exercises.find((e) => e.exercise_name === 'Curl');
            expect(row.proposed.target_weight_kg).toBe(16);
            expect(row.equipment).toMatchObject({ id: eq.id, name: 'Hex DBs', min_step_kg: 2 });
            expect(row.snap).toEqual({ raw_kg: 18.5, snapped_kg: 16, reason: 'at_max' });

            const sug = await window.apiCallDirect(
                '/api/workout/exercises/suggest-target?name=Curl&goal=hypertrophy');
            expect(sug.target_weight_kg).toBe(16);
            expect(sug.equipment).toMatchObject({ id: eq.id, name: 'Hex DBs', min_step_kg: 2 });
            expect(sug.snap).toEqual({ raw_kg: 18.5, snapped_kg: 16, reason: 'at_max' });
        });

        // med-niix.2 regression: a log that misses the set-count gate yields
        // an empty patch, which must still pair with a (null) snap — the
        // entry shapes the pair, never a bare patch.
        it('a short log pairs the empty patch with a null snap (no crash, plan untouched)', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Legs', training_goal: 'strength',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name: 'Squat', target_sets: 3,
                target_reps_min: 5, target_reps_max: 6,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: exercise.id, exercise_name: 'Squat',
                source: 'schedule', status: 'completed',
                sets: [0, 1].map((set_index) => ({ set_index, weight_kg: 60, reps: 6, set_type: 'normal' })),
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const row = preview.exercises.find((e) => e.exercise_name === 'Squat');
            expect(row.changed).toBe(false);
            expect(row.equipment).toBeNull();
            expect(row.snap).toEqual({ raw_kg: null, snapped_kg: null, reason: null });
            const list = await window.apiCall(`/api/workout/exercises?variant_id=${variant.id}`);
            expect(list.find((e) => e.id === exercise.id).target_weight_kg ?? null).toBeNull();
        });

        it('unbound preview entries carry null equipment and a pass-through snap', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Legs', training_goal: 'strength',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const exercise = await window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name: 'Squat', target_sets: 3,
                target_reps_min: 5, target_reps_max: 6,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: exercise.id, exercise_name: 'Squat',
                source: 'schedule', status: 'completed',
                sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 60, reps: 6, set_type: 'normal' })),
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const row = preview.exercises.find((e) => e.exercise_name === 'Squat');
            expect(row.proposed.target_weight_kg).toBe(62.5);
            expect(row.equipment).toBeNull();
            expect(row.snap).toEqual({ raw_kg: 62.5, snapped_kg: 62.5, reason: null });
        });

        // med-x295 — no explicit binding: the inventory is auto-matched by the
        // implement word in the name + weight; an explicit binding keeps its
        // exact entry shape (no auto key) and a name without an implement
        // word stays unbound.
        it('an unbound barbell-named exercise auto-matches the plated barbell; bound and implement-less entries are unchanged', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            const { window } = env;
            const group = await window.apiCall('/api/workout/groups/create', 'POST', {
                name: 'Legs', training_goal: 'strength',
            });
            const variant = await window.apiCall('/api/workout/variants/create', 'POST', {
                group_id: group.id, name: 'A',
            });
            const mk = (exercise_name) => window.apiCall('/api/workout/exercises/create', 'POST', {
                variant_id: variant.id, exercise_name, target_sets: 3,
                target_reps_min: 5, target_reps_max: 6,
                progression_rule: { type: 'linear', increment_kg: 2.5 },
            });
            const autoEx = await mk('Barbell squat');
            const boundEx = await mk('Barbell row');
            const plainEx = await mk('Squat');
            const bar = await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'plated', name: 'Ohio bar', bar_kg: 20, sides: 2,
                plates: [{ kg: 20, count: 2 }, { kg: 10, count: 2 }],
            });
            const dbs = await window.apiCall('/api/workout/equipment', 'POST', {
                kind: 'fixed', name: 'Hex DBs', implement: 'dumbbell', loads_kg: [10, 12, 14, 16],
            });
            // Explicit binding to non-matching gear still wins over auto.
            await window.apiCall(`/api/workout/exercises/update?id=${boundEx.id}`, 'PUT', { ...boundEx, equipment_id: dbs.id });

            const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            for (const ex of [autoEx, plainEx]) {
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: session.id, exercise_id: ex.id, exercise_name: ex.exercise_name,
                    source: 'schedule', status: 'completed',
                    sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 60, reps: 6, set_type: 'normal' })),
                });
            }
            await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                session_id: session.id, exercise_id: boundEx.id, exercise_name: 'Barbell row',
                source: 'schedule', status: 'completed',
                sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg: 12, reps: 6, set_type: 'normal' })),
            });
            await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });

            const preview = await window.apiCallDirect('/api/workout/progression-preview');
            const auto = preview.exercises.find((e) => e.exercise_name === 'Barbell squat');
            expect(auto.equipment).toEqual({ id: bar.id, name: 'Ohio bar', min_step_kg: 20, auto: true });
            expect(auto.snap).toEqual({ raw_kg: 62.5, snapped_kg: 80, reason: null });
            expect(auto.proposed.target_weight_kg).toBe(80);

            const bound = preview.exercises.find((e) => e.exercise_name === 'Barbell row');
            expect(bound.equipment).toEqual({ id: dbs.id, name: 'Hex DBs', min_step_kg: 2 });
            expect(bound.snap).toEqual({ raw_kg: 14.5, snapped_kg: 14, reason: null });

            const plain = preview.exercises.find((e) => e.exercise_name === 'Squat');
            expect(plain.equipment).toBeNull();
            expect(plain.snap).toEqual({ raw_kg: 62.5, snapped_kg: 62.5, reason: null });
        });

        // med-h5u3 — the live session asks by plan row (exercise_id, no goal).
        describe('by plan row (exercise_id)', () => {
            async function planRow(window, goal, row) {
                const group = await window.apiCall('/api/workout/groups/create', 'POST', { name: 'Legs', training_goal: goal });
                const variant = await window.apiCall('/api/workout/variants/create', 'POST', { group_id: group.id, name: 'A' });
                return window.apiCall('/api/workout/exercises/create', 'POST', {
                    variant_id: variant.id, exercise_name: 'Squat', target_sets: 3, ...row,
                });
            }
            async function logRow(window, exercise, weight_kg, reps) {
                const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: session.id, exercise_id: exercise.id, exercise_name: 'Squat',
                    source: 'schedule', status: 'completed',
                    sets: [0, 1, 2].map((set_index) => ({ set_index, weight_kg, reps, set_type: 'normal' })),
                });
                await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
                return session;
            }

            it("the asking session's own ticked sets are not \"last time\"", async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const { window } = env;
                const ex = await planRow(window, 'strength', {});
                await logRow(window, ex, 100, 6);
                const current = await logRow(window, ex, 102.5, 6);

                const s = await window.apiCallDirect(
                    `/api/workout/exercises/suggest-target?name=Squat&exercise_id=${ex.id}&session_id=${current.id}`);
                expect(s.last.weight_kg).toBe(100);
                expect(s.target_weight_kg).toBe(102.5);
            });

            it('a rule-less row takes the routine goal and answers byte-identically to the editor', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const { window } = env;
                const ex = await planRow(window, 'strength', {});
                await logRow(window, ex, 100, 6);

                const byRow = await window.apiCallDirect(`/api/workout/exercises/suggest-target?name=Squat&exercise_id=${ex.id}`);
                const editor = await window.apiCallDirect('/api/workout/exercises/suggest-target?name=Squat&goal=strength');
                // Strength preset (linear +2.5), not the hypertrophy default (hold at 100).
                expect(byRow.training_goal).toBe('strength');
                expect(byRow.target_weight_kg).toBe(102.5);
                expect(byRow).toEqual(editor);
            });

            it("an opt-in rule on the row drives the suggestion, not the goal preset's step", async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const { window } = env;
                const ex = await planRow(window, 'hypertrophy', {
                    target_reps_min: 5, target_reps_max: 5,
                    progression_rule: { type: 'linear', increment_kg: 5 },
                });
                await logRow(window, ex, 100, 5);

                const byRow = await window.apiCallDirect(`/api/workout/exercises/suggest-target?name=Squat&exercise_id=${ex.id}`);
                expect(byRow.target_weight_kg).toBe(105);
                // The editor's goal preset (hypertrophy double, 8-12) would hold.
                const editor = await window.apiCallDirect('/api/workout/exercises/suggest-target?name=Squat&goal=hypertrophy');
                expect(editor.target_weight_kg).toBe(100);
            });

            it('an unknown exercise_id falls back to name + goal', async () => {
                env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
                const { window } = env;
                await logSession(window, 'Squat', [{ weight_kg: 100, reps: 6 }]);

                const plain = await window.apiCallDirect('/api/workout/exercises/suggest-target?name=Squat&goal=strength');
                const unknown = await window.apiCallDirect(
                    '/api/workout/exercises/suggest-target?name=Squat&goal=strength&exercise_id=987654');
                expect(unknown).toEqual(plain);
                expect(unknown.target_weight_kg).toBe(102.5);
            });
        });
    });

    it('mi-band list respects limit, patch applies diff-semantics over six fields, delete tombstones', async () => {
        const now = Date.now();
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                miband: [
                    {
                        recordId: 'mb1', clientTs: now, deleted: false, id: 1, activity_type: 'run', activity_name: 'Morning Run',
                        source_start_ms: now - 3600_000, source_end_ms: now - 1800_000, duration_sec: 1800, distance_m: 5000,
                        steps: 6000, calories: 350, heart_rate_avg: 140, spo2_avg: 97, tz_offset: 0, source: 'miband'
                    },
                    {
                        recordId: 'mb2', clientTs: now, deleted: false, id: 2, activity_type: 'walk', activity_name: 'Evening Walk',
                        source_start_ms: now - 7200_000, source_end_ms: now - 5400_000, duration_sec: 1800, distance_m: 2000,
                        steps: 2500, calories: 120, heart_rate_avg: 100, spo2_avg: 98, tz_offset: 0, source: 'miband'
                    }
                ]
            }
        });
        const { window } = env;

        let list = await window.apiCall('/api/workout/miband?limit=1');
        expect(list).toHaveLength(1);
        expect(list[0].id).toBe(1);

        list = await window.apiCall('/api/workout/miband');
        expect(list).toHaveLength(2);

        // Diff-semantics: only steps + calories are provided; every other
        // field (distance_m, duration_sec, heart_rate_avg, spo2_avg) survives.
        await window.apiCall('/api/workout/miband/1', 'PATCH', { steps: 6200, calories: 360 });
        list = await window.apiCall('/api/workout/miband');
        const patched = list.find((w) => w.id === 1);
        expect(patched.steps).toBe(6200);
        expect(patched.calories).toBe(360);
        expect(patched.distance_m).toBe(5000);
        expect(patched.heart_rate_avg).toBe(140);

        await window.apiCall('/api/workout/miband/2', 'DELETE');
        list = await window.apiCall('/api/workout/miband');
        expect(list).toHaveLength(1);
        expect(list[0].id).toBe(1);
    });
    // med-djsa.6 — longest_streak_weeks: the best-ever run of consecutive
    // trained weeks, so the Streak tile has something to measure against.
    describe('best-ever weekly streak (med-djsa.6)', () => {
        // One completed session per entry, aged by rewriting its
        // scheduled_date — the same backdating the range tests use. Whole
        // weeks (multiples of 7 days) so each entry lands in its own ISO week.
        async function trainWeeksAgo(env, weeksAgo) {
            const { window } = env;
            for (const w of weeksAgo) {
                const session = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
                const rec = (await env.records.list('workoutsession')).find((r) => r.id === session.id);
                await env.records.put('workoutsession', {
                    ...rec, scheduled_date: new Date(Date.now() - w * 7 * 86400000).toISOString(),
                });
            }
        }

        it('reports the longest historical run, not the current one', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            // 3 trained weeks, an untrained week, then 2 trained weeks ending now.
            await trainWeeksAgo(env, [5, 4, 3, 1, 0]);

            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.current_streak_weeks).toBe(2);
            expect(stats.longest_streak_weeks).toBe(3);
        });

        it('equals the current streak when the run is unbroken, and is 0 on an empty vault', async () => {
            env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true });
            expect((await env.window.apiCallDirect('/api/workout/stats')).longest_streak_weeks).toBe(0);

            await trainWeeksAgo(env, [2, 1, 0]);
            const stats = await env.window.apiCallDirect('/api/workout/stats');
            expect(stats.current_streak_weeks).toBe(3);
            expect(stats.longest_streak_weeks).toBe(3);
        });
    });
});
