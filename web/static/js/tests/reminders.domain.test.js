import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createIntakeDomain } from '../../../domain/medintake.js';
import { computeMedSlots, computeReminderHorizon, computeReminderRepeats, computeWidgetDays, REPEAT_SCHEDULE, WIDGET_RULES } from '../../../domain/reminders.js';

describe('domain/reminders.js — horizon scheduling', () => {
    it('computes correct BP and weight reminder entries using configured timeZone, not system timezone', () => {
        const nowMs = Date.UTC(2026, 6, 7, 12, 0, 0); // July 7, 2026 12:00:00 UTC
        const timeZone = 'Asia/Tokyo'; // JST is UTC+9. Local wall time is 21:00:00.

        const entries = computeReminderHorizon({
            medications: [], intakes: [], bps: [], weights: [], timeZone, now: nowMs,
            bpStatus: { enabled: true, preferred_reminder_hour: 20 },
            weightStatus: { enabled: true, preferred_reminder_hour: 9 }
        });

        // BP preferred hour is 20:00 JST.
        // Today's 20:00 JST is 11:00 UTC. Since now is 12:00 UTC, today's target is in the past.
        // Tomorrow's 20:00 JST is July 8, 2026 11:00 UTC.
        const bpEntries = entries.filter(e => e.text.includes('blood pressure'));
        const expectedNextBpTargetMs = Date.UTC(2026, 6, 8, 11, 0, 0);
        expect(bpEntries[0].fireAtUnix).toBe(expectedNextBpTargetMs / 1000);
        // BP carries a bp:<fireAtUnix> callback stem so the relay renders Snooze/Skip.
        expect(bpEntries[0].callback).toBe(`bp:${expectedNextBpTargetMs / 1000}`);

        // Weight preferred hour is 09:00 JST.
        // Today's 09:00 JST is July 7, 00:00 UTC. Past.
        // Tomorrow's 09:00 JST is July 8, 00:00 UTC.
        const weightEntries = entries.filter(e => e.text.includes('weight'));
        const expectedNextWeightTargetMs = Date.UTC(2026, 6, 8, 0, 0, 0);
        expect(weightEntries[0].fireAtUnix).toBe(expectedNextWeightTargetMs / 1000);
        // Weight carries a wt:<fireAtUnix> callback stem.
        expect(weightEntries[0].callback).toBe(`wt:${expectedNextWeightTargetMs / 1000}`);
    });

    it('computes correctly for negative-offset zones where UTC date differs from local date', () => {
        // now is July 7, 01:00:00 UTC.
        const nowMs = Date.UTC(2026, 6, 7, 1, 0, 0);
        const timeZone = 'America/Los_Angeles'; // Local wall time is July 6, 18:00:00.

        const entries = computeReminderHorizon({
            medications: [], intakes: [], bps: [], weights: [], timeZone, now: nowMs,
            bpStatus: { enabled: true, preferred_reminder_hour: 20 },
            weightStatus: { enabled: false }
        });

        // The user configured 20:00 local time. The loop should start on July 6 (today in local calendar).
        // July 6 20:00 local is July 7 03:00 UTC.
        const bpEntries = entries.filter(e => e.text.includes('blood pressure'));
        const expectedNextBpTargetMs = Date.UTC(2026, 6, 7, 3, 0, 0);

        expect(bpEntries[0].fireAtUnix).toBe(expectedNextBpTargetMs / 1000);
    });
});

// med-eas.57 — low-stock warning kind, ported from internal/scheduler/low_stock.go.
// Fires daily at 11:00 local when any med is < 7 days of supply; no callback.
describe('domain/reminders.js — low-stock reminder kind', () => {
    const nowMs = Date.UTC(2026, 6, 7, 6, 0, 0); // July 7, 06:00 UTC — before today's 11:00

    it('emits a low_stock entry at the next local 11:00 naming the low med', () => {
        const entries = computeReminderHorizon({
            medications: [{ id: 'm1', name: 'Lisinopril', schedule: '08:00', inventory_count: 3 }],
            intakes: [], bps: [], weights: [], timeZone: 'UTC', now: nowMs,
        });
        const low = entries.filter((e) => e.kind === 'low_stock');
        expect(low.length).toBeGreaterThan(0);
        // 3 units / 1 dose/day = 3 days < 7 → low. First fire is today 11:00 UTC.
        expect(low[0].fireAtUnix).toBe(Date.UTC(2026, 6, 7, 11, 0, 0) / 1000);
        expect(low[0].text).toContain('Lisinopril');
        expect(low[0].text).toContain('3 units');
        expect(low[0].text).toContain('~3 days left');
        expect(low[0].callback).toBeUndefined();
        // genericText is name-free.
        expect(low[0].genericText).not.toContain('Lisinopril');
        expect(low[0].genericText.length).toBeGreaterThan(0);
    });

    it('does not emit for well-stocked, null-inventory, or as-needed meds', () => {
        const entries = computeReminderHorizon({
            medications: [
                { id: 'm1', name: 'Plenty', schedule: '08:00', inventory_count: 100 },
                { id: 'm2', name: 'Untracked', schedule: '08:00', inventory_count: null },
                { id: 'm3', name: 'AsNeeded', schedule: JSON.stringify({ type: 'as_needed', times: [] }), inventory_count: 1 },
            ],
            intakes: [], bps: [], weights: [], timeZone: 'UTC', now: nowMs,
        });
        expect(entries.some((e) => e.kind === 'low_stock')).toBe(false);
    });
});

// med-eas.67 — per-slot medication identity. Each medication horizon entry
// carries medicationIds so Confirm can act by identity, not by re-deriving the
// med set from a ±10-min time band at drain time.
describe('domain/reminders.js — per-slot medicationIds', () => {
    const nowMs = Date.UTC(2026, 6, 7, 6, 0, 0); // July 7, 06:00 UTC — before 08:00

    it('a slot grouping 3 meds emits an entry whose medicationIds holds all 3', () => {
        const entries = computeReminderHorizon({
            medications: [
                { id: 'm1', name: 'Aspirin', schedule: '08:00', inventory_count: 30 },
                { id: 'm2', name: 'Coclav', schedule: '08:00', inventory_count: 30 },
                { id: 'm3', name: 'Lisinopril', schedule: '08:00', inventory_count: 30 },
            ],
            intakes: [], bps: [], weights: [], timeZone: 'UTC', now: nowMs,
        });
        const slotUnix = Date.UTC(2026, 6, 7, 8, 0, 0) / 1000;
        const dose = entries.find((e) => e.kind === 'medication' && e.callback === `s:${slotUnix}`);
        expect(dose).toBeDefined();
        expect([...dose.medicationIds].sort()).toEqual(['m1', 'm2', 'm3']);
    });

    it('emits NO client re-reminders for a still-PENDING dose (relay owns them now)', () => {
        // med-eas.74: re-reminders moved server-side into the relay, so the client
        // emits only the primary per-slot fire — never the old hourly nag chain.
        const scheduledMs = Date.UTC(2026, 6, 7, 4, 0, 0); // 2h ago, still PENDING
        const entries = computeReminderHorizon({
            medications: [{ id: 'm1', name: 'Coclav', schedule: '08:00', inventory_count: 30 }],
            intakes: [{
                medication_id: 'm1', status: 'PENDING',
                scheduled_at: new Date(scheduledMs).toISOString(),
            }],
            bps: [], weights: [], timeZone: 'UTC', now: nowMs,
        });
        expect(entries.filter((e) => e.text.includes('REMINDER'))).toHaveLength(0);
        // The forward primary slot fire for the med still stands.
        const slotUnix = Date.UTC(2026, 6, 7, 8, 0, 0) / 1000;
        expect(entries.some((e) => e.kind === 'medication' && e.callback === `s:${slotUnix}`)).toBe(true);
    });
});

// med-eas.59 — workout-session reminder kind, ported from internal/scheduler/workout.go.
// Primary fire only: fires at scheduledInstant - notification_advance_minutes for
// recurring groups, at the scheduled moment for planned ad-hoc sessions.
describe('domain/reminders.js — workout reminder kind', () => {
    const nowMs = Date.UTC(2026, 6, 7, 6, 0, 0); // July 7, 2026 06:00 UTC
    const group = {
        id: 1, name: 'Push Day', active: true, is_rotating: false,
        days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '18:00', notification_advance_minutes: 30,
    };
    const variant = { id: 10, group_id: 1, name: 'Variant A', rotation_order: 0 };
    const exercise = {
        id: 100, variant_id: 10, exercise_name: 'Bench Press',
        target_sets: 3, target_reps_min: 8, order_index: 0,
    };

    it('emits a workout entry at scheduledInstant - advance for a recurring group', () => {
        const entries = computeReminderHorizon({
            timeZone: 'UTC', now: nowMs,
            workoutGroups: [group], workoutVariants: [variant], workoutExercises: [exercise],
            workoutStatus: { enabled: true },
        });
        const workout = entries.filter((e) => e.kind === 'workout');
        expect(workout.length).toBeGreaterThan(0);
        // Today 18:00 UTC minus 30 min advance → 17:30 UTC.
        expect(workout[0].fireAtUnix).toBe(Date.UTC(2026, 6, 7, 17, 30, 0) / 1000);
        expect(workout[0].text).toContain('Push Day - Variant A');
        expect(workout[0].text).toContain('Bench Press');
        // genericText is name-free.
        expect(workout[0].genericText).not.toContain('Push Day');
        expect(workout[0].genericText.length).toBeGreaterThan(0);
        // Recurring reminders carry a workout callback stem so the relay renders
        // Snooze/Skip buttons: w:<groupId>:<YYYYMMDD> for the fired local day.
        expect(workout[0].callback).toBe('w:1:20260707');
    });

    it('emits a workout entry for a planned ad-hoc session at its scheduled moment', () => {
        const session = {
            id: 5, group_id: -1, status: 'pending',
            scheduled_date: '2026-07-09T00:00:00.000Z', scheduled_time: '19:00',
        };
        const entries = computeReminderHorizon({
            timeZone: 'UTC', now: nowMs,
            workoutSessions: [session],
            workoutStatus: { enabled: true },
        });
        const workout = entries.filter((e) => e.kind === 'workout');
        expect(workout.length).toBe(1);
        expect(workout[0].fireAtUnix).toBe(Date.UTC(2026, 6, 9, 19, 0, 0) / 1000);
        expect(workout[0].genericText.length).toBeGreaterThan(0);
        // Ad-hoc reminders stay button-less: (groupId,date) is non-unique, so no
        // callback stem is attached (documented ceiling).
        expect(workout[0].callback).toBeUndefined();
    });

    // Regression: scheduled_date is an offset-carrying local-midnight instant
    // (scheduledDateRFC). Reading it via new Date().getUTCDate() shifts the day
    // backward in positive-offset zones and fires the reminder a day early.
    it('anchors a positive-offset ad-hoc session to its local calendar day', () => {
        const session = {
            id: 6, group_id: -1, status: 'pending',
            scheduled_date: '2026-07-09T00:00:00+02:00', scheduled_time: '19:00',
        };
        const entries = computeReminderHorizon({
            timeZone: 'Europe/Berlin', now: nowMs,
            workoutSessions: [session],
            workoutStatus: { enabled: true },
        });
        const workout = entries.filter((e) => e.kind === 'workout');
        expect(workout.length).toBe(1);
        // July 9 19:00 Berlin (CEST, UTC+2) → 17:00 UTC — the same local day, not July 8.
        expect(workout[0].fireAtUnix).toBe(Date.UTC(2026, 6, 9, 17, 0, 0) / 1000);
    });

    // The bot only notifies a 'pending' session (workout.go step 9); a session
    // the user already completed/skipped for that day suppresses the primary fire.
    it('suppresses the recurring fire for a day whose session is already completed', () => {
        const doneToday = {
            id: 7, group_id: 1, status: 'completed',
            scheduled_date: '2026-07-07T00:00:00.000Z', scheduled_time: '18:00',
        };
        const entries = computeReminderHorizon({
            timeZone: 'UTC', now: nowMs,
            workoutGroups: [group], workoutVariants: [variant], workoutExercises: [exercise],
            workoutSessions: [doneToday],
            workoutStatus: { enabled: true },
        });
        const workout = entries.filter((e) => e.kind === 'workout');
        // Today (17:30 UTC) is suppressed; tomorrow (July 8) is the first fire.
        expect(workout.some((e) => e.fireAtUnix === Date.UTC(2026, 6, 7, 17, 30, 0) / 1000)).toBe(false);
        expect(workout[0].fireAtUnix).toBe(Date.UTC(2026, 6, 8, 17, 30, 0) / 1000);
    });

    it('emits nothing when the workout reminder pref is disabled', () => {
        const entries = computeReminderHorizon({
            timeZone: 'UTC', now: nowMs,
            workoutGroups: [group], workoutVariants: [variant], workoutExercises: [exercise],
            workoutStatus: { enabled: false },
        });
        expect(entries.some((e) => e.kind === 'workout')).toBe(false);
    });
});

// med-eas.58 / med-8tur.4 — the weekly digest renders getWeeklyReview's three
// goal rows for the completed week (no Health Score, no ring lines), the best
// day and the nudge to pick next week's intention; the fire-time helper lands
// on the next Sunday 19:00 local (weekly_digest.go).
describe('domain/reminders.js — weekly digest formatter + fire time', () => {
    const REVIEW = {
        enabled: true, quiet: false,
        rows: {
            weight: {
                feature_on: true, status: 'ok', goal_status: 'ok', trend_weight: 85.6, trend_change_kg: -0.42,
                distance_to_goal: 5.6, weigh_in_days: 4, milestones_reached: [{ id: 'm', ordinal: 2, title: 'x' }],
            },
            workouts: { feature_on: true, completed: 2, scheduled: 3 },
            bp: { feature_on: true, status: 'in_range', mean: { systolic: 128.4, diastolic: 81.6, days: 4 }, target: { systolic: 130, diastolic: 85 }, days_measured: 4 },
        },
        best_day: { day_unix: Date.UTC(2026, 6, 8, 0, 0, 0) / 1000, rings_closed: 3 }, // Wed
        // Legacy keys the old formatter read — must no longer render.
        health_score: { now: { value: 72.4 }, prior: { value: 68.6 } },
        levers: [{ key: 'bedtime', closed_this_week: 5 }],
        gauges: { resting_hr: { status: 'ok', recent_14d_mean: 58.3, delta_from_baseline: -2.1 } },
    };

    it('renders the three goal rows, the best day and the pick nudge — no Health Score, no rings', async () => {
        const { formatWeeklyDigest } = await import('../../../domain/reminders.js');
        expect(formatWeeklyDigest(REVIEW)).toBe([
            '\u{1F5D3} Your week',
            'Weight: trend −0.4 kg \u{00B7} 5.6 kg to go \u{00B7} 4 weigh-ins \u{00B7} milestone reached',
            'Workouts: 2 of 3 scheduled',
            'BP: avg 128/82 vs 130/85 \u{00B7} 4 days measured',
            'Best day: Wednesday',
            "Pick next week's intention in the app.",
        ].join('\n'));
    });

    it('goalFree drops the goal reading (the Telegram text); lb converts', async () => {
        const { formatWeeklyDigest } = await import('../../../domain/reminders.js');
        const tg = formatWeeklyDigest(REVIEW, 'kg', { goalFree: true });
        expect(tg).toContain('Weight: trend −0.4 kg \u{00B7} 4 weigh-ins');
        expect(tg).not.toMatch(/to go|at your goal|milestone/);
        expect(formatWeeklyDigest(REVIEW, 'lb')).toContain('Weight: trend −0.9 lb \u{00B7} 12.3 lb to go');
    });

    it('renders the quiet-week fallback', async () => {
        const { formatWeeklyDigest } = await import('../../../domain/reminders.js');
        const text = formatWeeklyDigest({ enabled: true, quiet: true });
        expect(text).toBe('\u{1F5D3} Your week\nA quiet week \u{2014} everything picks up where you left off.');
    });

    it('missing data reads as unknown; a feature that is off drops its row', async () => {
        const { formatWeeklyDigest } = await import('../../../domain/reminders.js');
        const text = formatWeeklyDigest({
            enabled: true, quiet: false,
            rows: {
                weight: { feature_on: true, status: 'unknown', weigh_in_days: 1, milestones_reached: [] },
                workouts: { feature_on: false, completed: null, scheduled: null },
                bp: { feature_on: true, status: 'unknown', mean: null, target: null, days_measured: 0 },
            },
            best_day: null,
        });
        expect(text).toContain('Weight: 1 weigh-in \u{00B7} not enough for a trend yet');
        expect(text).toContain('BP: no readings this week');
        expect(text).not.toContain('Workouts');
        expect(text).not.toContain('Best day');
    });

    it('nextWeeklyDigestFireUnix lands on next Sunday 19:00 local', async () => {
        const { nextWeeklyDigestFireUnix } = await import('../../../domain/reminders.js');
        // Tue July 7, 2026 06:00 UTC → next Sunday is July 12.
        const now = Date.UTC(2026, 6, 7, 6, 0, 0);
        expect(nextWeeklyDigestFireUnix(now, 'UTC')).toBe(Date.UTC(2026, 6, 12, 19, 0, 0) / 1000);
        // On Sunday before 19:00 → today 19:00; after 19:00 → next week.
        expect(nextWeeklyDigestFireUnix(Date.UTC(2026, 6, 12, 10, 0, 0), 'UTC')).toBe(Date.UTC(2026, 6, 12, 19, 0, 0) / 1000);
        expect(nextWeeklyDigestFireUnix(Date.UTC(2026, 6, 12, 20, 0, 0), 'UTC')).toBe(Date.UTC(2026, 6, 19, 19, 0, 0) / 1000);
        // Timezone offset applies: America/Los_Angeles Sunday 19:00 = Mon 02:00/03:00 UTC (PDT UTC-7).
        expect(nextWeeklyDigestFireUnix(now, 'America/Los_Angeles')).toBe(Date.UTC(2026, 6, 13, 2, 0, 0) / 1000);
    });
});

// bd med-76c.1 — Telegram reminders transit the cloud relay as plaintext, so
// every entry must carry a name-free twin the user can opt into, and the
// delivery/verbosity pref must default to the documented values.
describe('domain/reminders.js — Telegram delivery pref + generic verbosity', () => {
    it('every horizon entry carries a genericText with no medication name in it', () => {
        const nowMs = Date.UTC(2026, 6, 7, 6, 0, 0);
        const entries = computeReminderHorizon({
            // Low inventory so a low_stock entry is also produced and covered here.
            medications: [{ id: 'm1', name: 'Lisinopril', dosage: '10 mg', schedule: '20:00', inventory_count: 2 }],
            intakes: [],
            bps: [], weights: [],
            timeZone: 'UTC',
            now: nowMs,
            bpStatus: { enabled: true, preferred_reminder_hour: 20 },
            weightStatus: { enabled: true, preferred_reminder_hour: 9 },
        });

        expect(entries.some((e) => e.kind === 'low_stock')).toBe(true);
        expect(entries.length).toBeGreaterThan(0);
        for (const e of entries) {
            expect(typeof e.genericText).toBe('string');
            expect(e.genericText.length).toBeGreaterThan(0);
            expect(e.genericText).not.toContain('Lisinopril');
        }
        // The detailed text still names the drug — that is the default channel payload.
        expect(entries.some((e) => e.text.includes('Lisinopril'))).toBe(true);
    });

    it('delivery pref defaults to webpush/generic and round-trips, ignoring invalid values', async () => {
        const { createRemindersDomain } = await import('../../../domain/reminders.js');
        const { createInMemoryRecordsPort } = await import('./helpers/cloud-shim-harness.js');
        const records = createInMemoryRecordsPort();
        const domain = createRemindersDomain({ records, now: () => 1_700_000_000_000 });

        // bd med-yor.13: verbosity defaults to name-free 'generic'; 'detailed'
        // (medication names over the Telegram relay) is an explicit opt-in.
        expect(await domain.getDeliveryPref()).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'generic' });

        expect(await domain.setDeliveryPref({ delivery: 'both', verbosity: 'generic' }))
            .toEqual({ delivery: 'both', verbosity: 'generic', lockscreen: 'generic' });

        // Garbage keeps the stored value rather than silently resetting to defaults.
        expect(await domain.setDeliveryPref({ delivery: 'carrier-pigeon', verbosity: 'shouty' }))
            .toEqual({ delivery: 'both', verbosity: 'generic', lockscreen: 'generic' });
    });
});

// med-5vy0 — the delivery pref's floored defaults. The Detailed floor carries
// lockscreen_default with verbosity ABSENT (older clients read generic); the
// Generic default sits at clientTs 1 so two derived defaults converge on it.
describe('domain/reminders.js — floored delivery pref defaults (med-5vy0)', () => {
    const TYPE = 'reminderdeliverypref';
    async function setup(seed = {}, nowMs = 1_700_000_000_000) {
        const { createRemindersDomain } = await import('../../../domain/reminders.js');
        const { createInMemoryRecordsPort, applyIncomingReplica } = await import('./helpers/cloud-shim-harness.js');
        const records = createInMemoryRecordsPort(seed);
        return { records, applyIncomingReplica, domain: createRemindersDomain({ records, now: () => nowMs }) };
    }
    const raw = async (records) => {
        const [r] = await records.listRaw(TYPE);
        if (!r) return r;
        const { recordType, ...rest } = r;
        return rest;
    };
    // The pre-med-5vy0 setDeliveryPref, verbatim in effect: reads verbosity
    // only (absent = generic) and writes the whole record at its own clock.
    async function oldClientSetDeliveryPref(records, { delivery, verbosity }, nowMs) {
        const [rec] = await records.list(TYPE);
        const current = {
            delivery: rec && ['webpush', 'telegram', 'both'].includes(rec.delivery) ? rec.delivery : 'webpush',
            verbosity: rec && ['generic', 'detailed'].includes(rec.verbosity) ? rec.verbosity : 'generic',
        };
        await records.put(TYPE, {
            recordId: TYPE, clientTs: nowMs, deleted: false,
            delivery: delivery || current.delivery, verbosity: verbosity || current.verbosity,
        });
    }

    it('the Detailed floor: lock screen Detailed, Telegram text generic, verbosity absent on the record', async () => {
        const { records, domain } = await setup();
        expect(await domain.floorDeliveryPref('detailed')).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'detailed' });
        expect(await raw(records)).toEqual({ recordId: TYPE, clientTs: 0, deleted: false, delivery: 'webpush', lockscreen_default: 'detailed' });
    });

    it('an older client switching to Telegram over the Detailed floor stores generic', async () => {
        const { records, domain } = await setup();
        await domain.floorDeliveryPref('detailed');
        // The old Settings shows Generic for the floor (absent verbosity) and resends it.
        await oldClientSetDeliveryPref(records, { delivery: 'telegram' }, 1_700_000_000_500);
        expect(await domain.getDeliveryPref()).toEqual({ delivery: 'telegram', verbosity: 'generic', lockscreen: 'generic' });
    });

    it('a new client switching to Telegram/Both over the floor stores generic, even resending the shown Detailed', async () => {
        for (const delivery of ['telegram', 'both']) {
            const { domain } = await setup();
            await domain.floorDeliveryPref('detailed');
            expect(await domain.setDeliveryPref({ delivery, verbosity: 'detailed' }))
                .toEqual({ delivery, verbosity: 'generic', lockscreen: 'generic' });
        }
        // A chosen Detailed survives the same switch.
        const { domain } = await setup({ [TYPE]: [{ recordId: TYPE, clientTs: 5, deleted: false, delivery: 'webpush', verbosity: 'detailed' }] });
        expect(await domain.setDeliveryPref({ delivery: 'telegram', verbosity: 'detailed' }))
            .toEqual({ delivery: 'telegram', verbosity: 'detailed', lockscreen: 'detailed' });
    });

    it('the two floor ops exchanged in either order converge on generic', async () => {
        const a = await setup();
        const b = await setup();
        await a.domain.floorDeliveryPref('detailed');
        await b.domain.floorDeliveryPref('generic');
        const opA = await raw(a.records);
        const opB = await raw(b.records);
        expect(opB).toMatchObject({ clientTs: 1, verbosity: 'generic' });
        const onA = a.applyIncomingReplica(opA, opB);
        const onB = b.applyIncomingReplica(opB, opA);
        expect(onA).toEqual(opB);
        expect(onB).toEqual(opB);
    });

    it('an explicit Detailed on one device beats another device\'s generic default arriving later', async () => {
        const a = await setup();
        const b = await setup();
        await a.domain.floorDeliveryPref('detailed');
        await a.domain.setDeliveryPref({ verbosity: 'detailed' });
        await b.domain.floorDeliveryPref('generic');
        const explicit = await raw(a.records);
        expect(a.applyIncomingReplica(explicit, await raw(b.records))).toEqual(explicit);
        expect(explicit).toMatchObject({ verbosity: 'detailed' });
        expect(explicit.lockscreen_default).toBeUndefined();
    });

    it('a floor never overwrites a stored pref', async () => {
        const stored = { recordId: TYPE, clientTs: 9, deleted: false, delivery: 'telegram', verbosity: 'generic' };
        for (const v of ['detailed', 'generic']) {
            const { records, domain } = await setup({ [TYPE]: [stored] });
            await domain.floorDeliveryPref(v);
            expect(await raw(records)).toEqual(stored);
        }
    });
});

// bd med-9b8.3 — snooze (2h) / don't-bug (24h) are mute-until instants, not
// flags: `enabled` stays true and the horizon simply omits targets inside the
// window. Mirrors internal/scheduler/bp_reminders.go's skip condition.
describe('domain/reminders.js — snooze / dont-bug mute windows', () => {
    const nowMs = Date.UTC(2026, 6, 7, 6, 0, 0); // 06:00 UTC; BP fires 20:00, weight 09:00

    const horizon = (bpStatus, weightStatus) => computeReminderHorizon({
        medications: [], intakes: [], bps: [], weights: [],
        timeZone: 'UTC', now: nowMs, bpStatus, weightStatus,
    });

    it('drops BP targets inside an active snooze but keeps later ones', () => {
        const enabled = { enabled: true, preferred_reminder_hour: 20 };
        const before = horizon(enabled, { enabled: false });
        expect(before.some((e) => e.kind === 'bp')).toBe(true);

        // Snooze past today's 20:00 target (14h out) — tomorrow's must survive.
        const snoozed = horizon({ ...enabled, snoozed_until: nowMs + 15 * 60 * 60 * 1000 }, { enabled: false });
        const bpFires = snoozed.filter((e) => e.kind === 'bp').map((e) => e.fireAtUnix);
        expect(bpFires.length).toBe(before.filter((e) => e.kind === 'bp').length - 1);
        expect(Math.min(...bpFires) * 1000).toBeGreaterThan(nowMs + 15 * 60 * 60 * 1000);
    });

    it("a 24h don't-bug suppresses every BP target inside the day", () => {
        const muted = horizon(
            { enabled: true, preferred_reminder_hour: 20, dont_remind_until: nowMs + 24 * 60 * 60 * 1000 },
            { enabled: false },
        );
        for (const e of muted.filter((x) => x.kind === 'bp')) {
            expect(e.fireAtUnix * 1000).toBeGreaterThan(nowMs + 24 * 60 * 60 * 1000);
        }
    });

    it('mute never touches enabled, and the two windows OR together', () => {
        // snooze short, dontbug long → the longer one wins.
        const muted = horizon(
            {
                enabled: true,
                preferred_reminder_hour: 20,
                snoozed_until: nowMs + 60 * 1000,
                dont_remind_until: nowMs + 48 * 60 * 60 * 1000,
            },
            { enabled: false },
        );
        for (const e of muted.filter((x) => x.kind === 'bp')) {
            expect(e.fireAtUnix * 1000).toBeGreaterThan(nowMs + 48 * 60 * 60 * 1000);
        }
    });

    it('weight reminders honor their own mute window independently of BP', () => {
        const both = horizon(
            { enabled: true, preferred_reminder_hour: 20 },
            { enabled: true, preferred_reminder_hour: 9, dont_remind_until: nowMs + 24 * 60 * 60 * 1000 },
        );
        expect(both.some((e) => e.kind === 'bp')).toBe(true);
        for (const e of both.filter((x) => x.kind === 'weight')) {
            expect(e.fireAtUnix * 1000).toBeGreaterThan(nowMs + 24 * 60 * 60 * 1000);
        }
    });

    it('snoozeBPReminder sets a 2h window and preserves enabled + preferred hour', async () => {
        const { createRemindersDomain, SNOOZE_MS, DONT_BUG_MS } = await import('../../../domain/reminders.js');
        const { createInMemoryRecordsPort } = await import('./helpers/cloud-shim-harness.js');
        const records = createInMemoryRecordsPort();
        const fixedNow = 1_700_000_000_000;
        const domain = createRemindersDomain({ records, now: () => fixedNow });

        await domain.setBPEnabled(true, 18);
        const snoozed = await domain.snoozeBPReminder();
        expect(snoozed.enabled).toBe(true);
        expect(snoozed.preferred_reminder_hour).toBe(18);
        expect(snoozed.snoozed_until).toBe(fixedNow + SNOOZE_MS);

        const bugged = await domain.dontBugBPReminder();
        expect(bugged.dont_remind_until).toBe(fixedNow + DONT_BUG_MS);
        expect(bugged.snoozed_until).toBe(fixedNow + SNOOZE_MS); // not clobbered
        expect(bugged.enabled).toBe(true);

        // Toggling must not silently clear an active mute.
        const toggled = await domain.setBPEnabled(false);
        expect(toggled.snoozed_until).toBe(fixedNow + SNOOZE_MS);
        expect(toggled.dont_remind_until).toBe(fixedNow + DONT_BUG_MS);
    });
});

// med-8tur.4 — a week paused in the weekly review sends no weigh-in nudges;
// the ISO week key carries the week-year.
describe('domain/reminders.js — paused weeks + ISO week keys', () => {
    it('skips weigh-in targets inside a paused ISO week, keeps the next week', async () => {
        const { computeReminderHorizon } = await import('../../../domain/reminders.js');
        const nowMs = Date.UTC(2026, 5, 25, 1, 0, 0); // Thu 2026-06-25 (2026-W26)
        const fires = (paused) => computeReminderHorizon({
            medications: [], intakes: [], bps: [], weights: [], timeZone: 'UTC', now: nowMs,
            weightStatus: { enabled: true, cadence: 'daily', preferred_reminder_hour: 9 },
            weighInPausedWeeks: paused,
        }).filter((e) => e.kind === 'weight').map((e) => new Date(e.fireAtUnix * 1000).toISOString().slice(0, 10));
        expect(fires([])).toEqual(['2026-06-25', '2026-06-26', '2026-06-27', '2026-06-28', '2026-06-29', '2026-06-30', '2026-07-01']);
        expect(fires(['2026-W26'])).toEqual(['2026-06-29', '2026-06-30', '2026-07-01']);
    });

    it('isoWeekKey uses the ISO week-year', async () => {
        const { isoWeekKey } = await import('../../../domain/reminders.js');
        expect(isoWeekKey('2026-06-22')).toBe('2026-W26');
        expect(isoWeekKey('2027-01-01')).toBe('2026-W53'); // a Friday: still 2026's last week
        expect(isoWeekKey('2025-12-29')).toBe('2026-W01'); // a Monday: already 2026's first week
    });
});

// bd med-1vy5.5 — user-tracker reminders: fire at reminder.time local only while
// the period's atLeast target is unmet; atMost limits never remind in v1.
describe('domain/reminders.js — tracker reminder kind', () => {
    // Tue Jul 7 2026, 10:00 UTC.
    const NOW = Date.UTC(2026, 6, 7, 10, 0, 0);
    const water = (over = {}) => ({
        recordId: 'tracker-w', name: 'Water', emoji: '\u{1F4A7}', kind: 'count', step: 1,
        target: { op: 'atLeast', value: 8, period: 'day' }, reminder: { time: '20:00' }, archived: false, ...over,
    });
    const taps = (n, at) => Array.from({ length: n }, (_, i) => ({
        recordId: `trackerlog-${i}`, trackerId: 'tracker-w', at, amount: 1,
    }));
    const trackerEntries = (args) => computeReminderHorizon({ timeZone: 'UTC', now: NOW, ...args })
        .filter((e) => e.kind === 'tracker');

    it('fires at reminder.time while the target is unmet, with progress text', () => {
        const entries = trackerEntries({ trackers: [water()], trackerLogs: taps(5, '2026-07-07T08:00:00Z') });
        const today = Date.UTC(2026, 6, 7, 20, 0, 0) / 1000;
        expect(entries[0]).toMatchObject({
            fireAtUnix: today, text: '\u{1F4A7} Water: 5/8 today', callback: `tr:${today}`,
        });
        // A new day starts from zero: the remaining horizon days fire too.
        expect(entries).toHaveLength(7);
        expect(entries[1].text).toBe('\u{1F4A7} Water: 0/8 today');
    });

    it('is suppressed once the period target is met', () => {
        const entries = trackerEntries({ trackers: [water()], trackerLogs: taps(8, '2026-07-07T08:00:00Z') });
        expect(entries.some((e) => e.fireAtUnix === Date.UTC(2026, 6, 7, 20, 0, 0) / 1000)).toBe(false);
        // A weekly target met this ISO week (Mon Jul 6 – Sun Jul 12) stays quiet
        // until the first slot of next week (Mon Jul 13).
        const weekly = water({ target: { op: 'atLeast', value: 3, period: 'week' } });
        const weekEntries = trackerEntries({ trackers: [weekly], trackerLogs: taps(3, '2026-07-06T08:00:00Z') });
        expect(weekEntries.map((e) => e.fireAtUnix)).toEqual([Date.UTC(2026, 6, 13, 20, 0, 0) / 1000]);
    });

    it('never fires for atMost limits, archived trackers or trackers without a reminder', () => {
        expect(trackerEntries({
            trackers: [
                water({ target: { op: 'atMost', value: 3, period: 'day' } }),
                water({ archived: true }),
                water({ reminder: null }),
            ],
        })).toEqual([]);
    });

    it('fires at the account time zone wall clock and counts that zone\'s day', () => {
        // 20:00 in Tokyo (UTC+9) is 11:00 UTC, still ahead at 10:00 UTC. A tap at
        // 2026-07-06T16:00Z is Jul 7 01:00 in Tokyo — it counts toward today there.
        const entries = trackerEntries({
            timeZone: 'Asia/Tokyo', trackers: [water()], trackerLogs: taps(2, '2026-07-06T16:00:00Z'),
        });
        expect(entries[0].fireAtUnix).toBe(Date.UTC(2026, 6, 7, 11, 0, 0) / 1000);
        expect(entries[0].text).toBe('\u{1F4A7} Water: 2/8 today');
    });

    it('generic text never carries the tracker name', () => {
        const entries = trackerEntries({ trackers: [water({ name: 'Secret Habit' })] });
        expect(entries.length).toBeGreaterThan(0);
        for (const e of entries) {
            expect(e.text).toContain('Secret Habit');
            expect(e.genericText).not.toContain('Secret Habit');
        }
    });
});

// bd med-wi09.12 (codex review): no stored row carries a dose a zone switch
// KEPT on the old generation, so the horizon regenerates it from history.
describe('computeReminderHorizon — a dose kept past a zone switch', () => {
    it('pushes the kept old-generation dose and not the slot the switch cancelled', () => {
        const H = 3600000;
        const day = Date.UTC(2026, 9, 20);
        const keptMs = day + 8 * H;
        const med = { recordId: 1, deleted: false, name: 'M', dosage: '1', schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }), tz_shift_policy: 'flexible', created_at: '2026-10-01T00:00:00Z' };
        const transitions = [{
            recordId: 't', switch_at: new Date(day + 6 * H).toISOString(), old_tz: 'UTC', new_tz: 'Europe/Moscow',
            boundary: [{ kept: [`intake-1-${keptMs / 1000}`], cancelled: [`intake-1-${(day + 5 * H) / 1000}`] }],
        }];
        const fires = computeReminderHorizon({ medications: [med], timeZone: 'Europe/Moscow', now: day + 6.5 * H, transitions })
            .filter((e) => e.kind === 'medication').map((e) => e.fireAtUnix * 1000);
        expect(fires.slice(0, 2)).toEqual([keptMs, day + 29 * H]);
    });
});

// bd med-4j49: a snoozed dose enters the horizon at its own snoozed_until, on
// its slot's callback however old the slot, naming only the slot's doses open
// at that instant — never a mate still snoozed past it.
describe('domain/reminders.js — snoozed doses', () => {
    it('two snooze ends in one of yesterday\'s slots fire separately; each names the due mate and the snoozes ended by then', () => {
        const now = Date.UTC(2026, 6, 7, 12, 0, 0);
        const slot = now - 26 * 3600_000;
        const med = (recordId, name) => ({ recordId, name, schedule: JSON.stringify({ type: 'as_needed' }), inventory_count: 100 });
        const intake = (medId, snoozeMs) => ({
            recordId: `intake-${medId}-${slot / 1000}`, deleted: false, medication_id: medId, scheduled_at: new Date(slot).toISOString(),
            status: 'PENDING', taken_at: null, source: 'schedule', snoozed_until: snoozeMs ? new Date(snoozeMs).toISOString() : null,
        });
        const entries = computeReminderHorizon({
            medications: [med(1, 'A'), med(2, 'B'), med(3, 'C')],
            intakes: [intake(1, now + 10 * 60_000), intake(2, now + 2 * 3600_000), intake(3, null)],
            timeZone: 'UTC', now,
        }).filter((e) => e.kind === 'medication');
        expect(entries.map((e) => [e.fireAtUnix, e.callback, e.slotUnix, e.medicationIds])).toEqual([
            [(now + 10 * 60_000) / 1000, `s:${slot / 1000}`, slot / 1000, [1, 3]],
            [(now + 2 * 3600_000) / 1000, `s:${slot / 1000}`, slot / 1000, [1, 2, 3]],
        ]);
    });
});

// bd med-inf4.1 — device repeat rows: computed beside the horizon, never in it.
// bd med-37tf: an active medicine whose next dose is past the horizon.
describe('computeReminderHorizon — no dose planned, one still to come', () => {
    const NOW = Date.UTC(2026, 5, 3, 12); // a Wednesday
    const DAY = 86400000;
    const iso = (days) => new Date(NOW + days * DAY).toISOString();
    const med = (type, extra = {}) => ({ recordId: 1, name: 'Pill', schedule: JSON.stringify({ type, days: [5], times: ['09:00'] }), ...extra });
    // Friday's dose taken today, two days early: the next one is 9 days away.
    const friday = Date.UTC(2026, 5, 5, 9);
    const acted = (ms, status = 'TAKEN') => ({ recordId: `intake-1-${ms / 1000}`, deleted: false, medication_id: 1, scheduled_at: new Date(ms).toISOString(), taken_at: iso(0), status });
    const early = [acted(friday)];
    // All that can be acted on ahead (medintake.js MAX_FORECAST_DAYS): 5, 12, 19, 26 June and 3 July.
    const fridays = (status) => [0, 1, 2, 3, 4].map((w) => acted(friday + w * 7 * DAY, status));
    const run = (m, rest = {}) => computeReminderHorizon({ medications: [].concat(m), timeZone: 'UTC', now: NOW, ...rest });
    const kinds = (list) => list.map((e) => e.kind);

    it.each([
        ['a weekly dose taken two days early', med('weekly'), { intakes: early }],
        ['every weekly dose of the next 30 days taken', med('weekly'), { intakes: fridays() }],
        ['every weekly dose of the next 30 days skipped', med('weekly'), { intakes: fridays('SKIPPED') }],
        ['the last step of an approved time zone plan taken early, after the ledger cut', med('weekly'), {
            cutMs: NOW - DAY, intakes: [{ ...acted(friday + DAY / 12), source: 'tz_step' }],
            tzPlan: { status: 'APPROVED', approved_at: iso(-0.5), steps: [{ medicationId: 1, medName: 'Pill', scheduledAtMs: friday + DAY / 12, stepNumber: 1, totalSteps: 1 }] },
        }],
        ['a daily medicine that starts in three weeks', med('daily', { start_date: iso(21) }), {}],
        ['a weekly one that starts in three weeks', med('weekly', { start_date: iso(21) }), {}],
        ['a start in two years', med('weekly', { start_date: iso(730) }), {}],
        ['a single dose at the very start, in three weeks', med('daily', { start_date: iso(20.875), end_date: iso(21) }), {}],
        ['one that ends after its next dose', med('weekly', { end_date: iso(10) }), { intakes: early }],
    ])('%s: one notice, 10:00 on the 7th day', (_name, m, rest) => {
        expect(run(m, rest)).toEqual([{
            fireAtUnix: Date.UTC(2026, 5, 10, 10) / 1000, kind: 'open_app',
            text: 'Open the app to keep reminders running', genericText: 'Open the app to keep reminders running',
        }]);
    });

    it.each([
        ['no medicine', [], {}],
        ['as needed', med('as_needed'), {}],
        ['no times', { ...med('daily'), schedule: '{"type":"daily","times":[]}' }, {}],
        ['archived', med('daily', { archived: true, start_date: iso(21) }), {}],
        ['deleted', med('daily', { deleted: true, start_date: iso(21) }), {}],
        ['ended', med('daily', { end_date: iso(-1) }), {}],
        ['ends before the next dose', med('weekly', { end_date: iso(8.5) }), { intakes: early }],
        ['over before it starts', med('daily', { start_date: iso(21), end_date: iso(20) }), {}],
    ])('%s: nothing', (_name, m, rest) => {
        expect(run(m, rest)).toEqual([]);
    });

    it('a dose in the plan: no notice, also for another medicine that starts later', () => {
        const list = run([med('daily'), med('daily', { recordId: 2, start_date: iso(21) })]);
        expect(new Set(kinds(list))).toEqual(new Set(['medication']));
    });

    it('other reminders do not hide it', () => {
        const list = run(med('weekly'), { intakes: early, bpStatus: { enabled: true, preferred_reminder_hour: 20 } });
        expect(kinds(list)).toEqual([...Array(7).fill('bp'), 'open_app']);
    });

    it('10:00 on the wall clock of the vault, across a clock change', () => {
        const now = Date.UTC(2026, 9, 20, 12); // Berlin leaves summer time on the 25th
        const [notice] = computeReminderHorizon({ medications: [med('daily', { start_date: new Date(now + 21 * DAY).toISOString() })], timeZone: 'Europe/Berlin', now });
        expect(notice.fireAtUnix).toBe(Date.UTC(2026, 9, 27, 9) / 1000);
    });
});

describe('computeReminderRepeats — device repeat rows', () => {
    const H = 3600_000;
    const M = 60_000;
    const DAY = Date.UTC(2026, 6, 7); // Tue
    const SLOT = DAY + 8 * H;
    const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);
    const med = (recordId, name, policy) => ({
        recordId, name, deleted: false, tz_shift_policy: policy, created_at: '2026-06-01T00:00:00Z',
        schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }),
    });
    const MEDS = [med(1, 'Strict', 'strict'), med(2, 'Flex', 'flexible')];
    const intake = (medId, fields) => ({
        recordId: `intake-${medId}-${SLOT / 1000}`, deleted: false, medication_id: medId,
        scheduled_at: new Date(SLOT).toISOString(), source: 'schedule', ...fields,
    });
    const taken = (medId) => intake(medId, { status: 'TAKEN', taken_at: new Date(SLOT + 5 * M).toISOString() });
    const run = (now, args = {}) => computeReminderRepeats({ medications: MEDS, intakes: [], timeZone: 'UTC', now, ...args });
    // Today's 08:00 slot only: tomorrow's (firing within 24 h) repeats too.
    const medRows = (res) => res.repeats.filter((r) => r.kind === 'medication' && r.slotUnix === SLOT / 1000);

    it('a strict + flexible slot repeats every 30 min to slot + 4 h; 60 min once the strict dose is taken; nothing once both are', () => {
        const now = SLOT + 10 * M;
        const open = run(now);
        expect(medRows(open).map((r) => hhmm(r.fireAtUnix * 1000)))
            .toEqual(['08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00']);
        for (const r of medRows(open)) {
            expect(r).toMatchObject({ tag: `s:${SLOT / 1000}`, slotUnix: SLOT / 1000, medicationIds: [1, 2], genericText: '\u{1F48A} Medication time' });
        }
        expect(open.openTags).toContain(`s:${SLOT / 1000}`);

        const strictTaken = run(now, { intakes: [taken(1)] });
        expect(medRows(strictTaken).map((r) => hhmm(r.fireAtUnix * 1000))).toEqual(['09:00', '10:00', '11:00', '12:00']);
        expect(medRows(strictTaken)[0]).toMatchObject({ medicationIds: [2], text: '\u{1F48A} Time to take: Flex' });

        const done = run(now, { intakes: [taken(1), intake(2, { status: 'SKIPPED' })] });
        expect(medRows(done)).toEqual([]);
        expect(done.openTags).not.toContain(`s:${SLOT / 1000}`);
    });

    // The Android shell keeps a due reminder that has not rung only for a tag named here or in a row (bd med-9chj).
    it('a deleted medication or a dose moved to another time leaves the old slot in neither openTags nor a row', () => {
        const now = SLOT + 2000;
        const tag = `s:${SLOT / 1000}`;
        const names = (medications) => {
            const input = { medications, intakes: [], timeZone: 'UTC', now };
            const res = computeReminderRepeats(input);
            return [...res.openTags, ...res.repeats.map((r) => r.tag), ...computeReminderHorizon(input).map((e) => e.callback)];
        };
        const [one] = MEDS;
        expect(names([one])).toContain(tag);
        expect(names([{ ...one, deleted: true }])).not.toContain(tag);
        expect(names([{ ...one, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) }])).not.toContain(tag);
    });

    it('past slot + 4 h a still-due slot has no rows but keeps its tag open', () => {
        const res = run(DAY + 13 * H);
        expect(medRows(res).filter((r) => r.slotUnix === SLOT / 1000)).toEqual([]);
        expect(res.openTags).toContain(`s:${SLOT / 1000}`);
    });

    it('a snoozed slot repeats from the snooze end, never before it', () => {
        const snoozed = intake(1, { status: 'PENDING', snoozed_until: new Date(SLOT + 50 * M).toISOString() });
        const res = run(SLOT + 20 * M, { medications: [MEDS[0]], intakes: [snoozed] });
        expect(medRows(res).map((r) => hhmm(r.fireAtUnix * 1000))).toEqual(['09:20', '09:50', '10:20', '10:50', '11:20', '11:50']);
        expect(res.openTags).toContain(`s:${SLOT / 1000}`);
        // Once the snooze has run out the grid stays on the snooze end.
        expect(medRows(run(SLOT + 70 * M, { medications: [MEDS[0]], intakes: [snoozed] }))[0].fireAtUnix * 1000).toBe(SLOT + 80 * M);
    });

    it("med pref 'off': no med rows, the tag still open, the horizon untouched", () => {
        const off = run(SLOT + 10 * M, { repeatPref: { med: 'off' } });
        expect(medRows(off)).toEqual([]);
        expect(off.openTags).toContain(`s:${SLOT / 1000}`);
        // The horizon itself is the same function call it always was: no repeat in it.
        const horizon = computeReminderHorizon({ medications: MEDS, intakes: [], timeZone: 'UTC', now: SLOT + 10 * M });
        expect(horizon.some((e) => e.tag)).toBe(false);
    });

    describe('workouts', () => {
        const group = { id: 1, name: 'Push', active: true, is_rotating: false, days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '18:00', notification_advance_minutes: 15 };
        const variant = { id: 10, group_id: 1, name: 'A', rotation_order: 0 };
        const session = (fields) => ({ recordId: 'session-1-2026-07-07', id: 3, group_id: 1, scheduled_date: '2026-07-07T00:00:00Z', scheduled_time: '18:00', deleted: false, ...fields });
        const rows = (workoutSessions = [], now = DAY + 6 * H) => computeReminderRepeats({
            timeZone: 'UTC', now, workoutGroups: [group], workoutVariants: [variant], workoutSessions, workoutStatus: { enabled: true },
        }).repeats.filter((r) => r.tag === 'w:1:20260707').map((r) => hhmm(r.fireAtUnix * 1000));

        it('every 30 min after the 17:45 fire until start + 2 h while pending; none once acted on or deleted', () => {
            expect(rows()).toEqual(['18:15', '18:45', '19:15', '19:45']);
            expect(rows([session({ status: 'pending' })])).toEqual(['18:15', '18:45', '19:15', '19:45']);
            for (const status of ['in_progress', 'completed', 'skipped']) expect(rows([session({ status })])).toEqual([]);
            expect(rows([{ recordId: 'session-1-2026-07-07', clientTs: 1, deleted: true }])).toEqual([]);
        });

        it('an ad-hoc session repeats under w:adhoc:<recordId>; a fired open workout is in openTags', () => {
            const res = computeReminderRepeats({
                timeZone: 'UTC', now: DAY + 18 * H, workoutGroups: [group], workoutVariants: [variant], workoutStatus: { enabled: true },
                workoutSessions: [{ recordId: 'wk-abc', id: 9, group_id: -1, status: 'pending', scheduled_date: '2026-07-07T00:00:00Z', scheduled_time: '19:00', deleted: false }],
            });
            expect(res.repeats.filter((r) => r.tag === 'w:adhoc:wk-abc').map((r) => hhmm(r.fireAtUnix * 1000))).toEqual(['19:30', '20:00', '20:30', '21:00']);
            expect(res.adhocTags[(DAY + 19 * H) / 1000]).toEqual(['w:adhoc:wk-abc']);
            expect(res.openTags).toContain('w:1:20260707');
        });

        // Archie 80600: workouts are bounded like doses, fire within the last 7 days.
        it('an open workout (recurring or ad-hoc) stays in openTags 6 days after its fire, not 8', () => {
            const tags = (now) => computeReminderRepeats({
                timeZone: 'UTC', now, workoutGroups: [{ ...group, days_of_week: '[2]' }], workoutVariants: [variant], workoutStatus: { enabled: true },
                workoutSessions: [{ recordId: 'wk-old', id: 9, group_id: -1, status: 'pending', scheduled_date: '2026-07-07T00:00:00Z', scheduled_time: '17:45', deleted: false }],
            }).openTags;
            const fire = DAY + 17.75 * H; // both fire at 17:45
            expect(tags(fire + 6 * 24 * H)).toEqual(expect.arrayContaining(['w:1:20260707', 'w:adhoc:wk-old']));
            expect(tags(fire + 8 * 24 * H)).not.toContain('w:1:20260707');
            expect(tags(fire + 8 * 24 * H)).not.toContain('w:adhoc:wk-old');
        });
    });

    describe('BP / weight', () => {
        const now = DAY + 21 * H;
        const bpSlot = (DAY + 20 * H) / 1000;
        const bpRows = (bpStatus, bps = [], repeatPref) => computeReminderRepeats({ timeZone: 'UTC', now, bps, bpStatus, repeatPref })
            .repeats.filter((r) => r.tag === `bp:${bpSlot}`).map((r) => hhmm(r.fireAtUnix * 1000));
        const ON = { enabled: true, preferred_reminder_hour: 20 };

        it('an unsatisfied 20:00 slot re-asks once at 22:00; a reading, a mute or pref off stops it', () => {
            expect(bpRows(ON)).toEqual(['22:00']);
            expect(computeReminderRepeats({ timeZone: 'UTC', now, bpStatus: ON }).openTags).toContain(`bp:${bpSlot}`);
            const reading = [{ measured_at: new Date(DAY + 10 * H).toISOString() }];
            expect(bpRows(ON, reading)).toEqual([]);
            expect(computeReminderRepeats({ timeZone: 'UTC', now, bps: reading, bpStatus: ON }).openTags).not.toContain(`bp:${bpSlot}`);
            expect(bpRows({ ...ON, snoozed_until: DAY + 22.5 * H })).toEqual([]);
            expect(bpRows(ON, [], { bp: 'off' })).toEqual([]);
        });

        it('a weigh-in repeat stays on its local day and carries the Web Push body', () => {
            const weigh = (hour) => computeReminderRepeats({
                timeZone: 'UTC', now: DAY + 21.5 * H, weighInPushText: 'goal',
                weightStatus: { enabled: true, preferred_reminder_hour: hour, cadence: 'daily' },
            }).repeats.filter((r) => r.tag === `wt:${(DAY + hour * H) / 1000}`).map((r) => [hhmm(r.fireAtUnix * 1000), r.pushText]);
            expect(weigh(21)).toEqual([['23:00', 'goal']]);
            expect(weigh(22)).toEqual([]); // 00:00 is the next local day
        });

        // bd med-inf4.18: a phone Snooze 30 min on the 20:00 slot, pressed at 21:00.
        describe('snooze end and slot-bound skip (med-inf4.18)', () => {
            const run = (bpStatus, args = {}) => computeReminderRepeats({ timeZone: 'UTC', now, bpStatus, ...args });
            const ends = (res) => res.snoozeEnds.map((r) => [hhmm(r.fireAtUnix * 1000), r.tag, r.kind]);
            const SNOOZED = { ...ON, snoozed_until: now + 0.5 * H };

            it('one snooze-end row at the snooze end with the slot tag, repeat pref off or not; never in the horizon', () => {
                expect(ends(run(SNOOZED))).toEqual([['21:30', `bp:${bpSlot}`, 'bp']]);
                expect(ends(run(SNOOZED, { repeatPref: { bp: 'off' } }))).toEqual([['21:30', `bp:${bpSlot}`, 'bp']]);
                expect(run(SNOOZED).openTags).toContain(`bp:${bpSlot}`);
                const horizon = computeReminderHorizon({ medications: [], intakes: [], timeZone: 'UTC', now, bpStatus: SNOOZED, weightStatus: { enabled: false } });
                expect(horizon).toEqual(computeReminderHorizon({ medications: [], intakes: [], timeZone: 'UTC', now, bpStatus: ON, weightStatus: { enabled: false } }));
                expect(ends(run(ON))).toEqual([]);
            });

            it('a slot snoozed before midnight comes back after it, tagged with that slot', () => {
                const late = DAY + 23.75 * H;
                const res = computeReminderRepeats({ timeZone: 'UTC', now: late, bpStatus: { ...ON, snoozed_until: late + 0.5 * H } });
                expect(ends(res)).toEqual([['00:15', `bp:${bpSlot}`, 'bp']]);
            });

            // bd med-inf4.22: a snooze set at 19:00 that ends after today's 20:00
            // slot speaks for TODAY's slot, not yesterday's (the newest at or
            // before the snooze end, not before now).
            describe('a snooze crossing the next slot (med-inf4.22)', () => {
                const at19 = DAY + 19 * H;
                const today = (DAY + 20 * H) / 1000;
                const yesterday = (DAY - 4 * H) / 1000;
                const crossing = (kind, status, args = {}) => computeReminderRepeats({
                    timeZone: 'UTC', now: at19, [kind === 'bp' ? 'bpStatus' : 'weightStatus']: status, ...args,
                });

                for (const [kind, prefix] of [['bp', 'bp'], ['weight', 'wt']]) {
                    it(`${kind}: the 21:00 end is tagged today; the tag is not open before 20:00`, () => {
                        const res = crossing(kind, { ...ON, snoozed_until: DAY + 21 * H });
                        expect(ends(res)).toEqual([['21:00', `${prefix}:${today}`, kind]]);
                        expect(res.openTags).not.toContain(`${prefix}:${today}`);
                    });
                }

                it('yesterday satisfied: the 21:00 end is still there, tagged today', () => {
                    const res = crossing('bp', { ...ON, snoozed_until: DAY + 21 * H }, { bps: [{ measured_at: new Date(yesterday * 1000).toISOString() }] });
                    expect(ends(res)).toEqual([['21:00', `bp:${today}`, 'bp']]);
                });

                it('a snooze ending before today\'s slot keeps yesterday\'s tag', () => {
                    expect(ends(crossing('bp', { ...ON, snoozed_until: DAY + 19.5 * H }))).toEqual([['19:30', `bp:${yesterday}`, 'bp']]);
                });

                it('a Skip pressed on that row (slotUnix from its tag) mutes today until 20:00 + 12 h', async () => {
                    const { createRemindersDomain } = await import('../../../domain/reminders.js');
                    const { createInMemoryRecordsPort } = await import('./helpers/cloud-shim-harness.js');
                    const domain = createRemindersDomain({ records: createInMemoryRecordsPort(), now: () => DAY + 21 * H });
                    await domain.setBPEnabled(true, 20);
                    const row = crossing('bp', { ...ON, snoozed_until: DAY + 21 * H }).snoozeEnds[0];
                    const skipped = await domain.skipMeasureSlot('bp', Number(row.tag.split(':')[1]) * 1000);
                    expect(skipped.dont_remind_until).toBe(today * 1000 + 12 * H);
                });
            });

            it('none once a reading satisfies the slot, after a skip, or when the end has passed', () => {
                expect(ends(run(SNOOZED, { bps: [{ measured_at: new Date(now).toISOString() }] }))).toEqual([]);
                expect(ends(run({ ...SNOOZED, dont_remind_until: bpSlot * 1000 + 12 * H }))).toEqual([]);
                expect(ends(run({ ...ON, snoozed_until: now - 1 }))).toEqual([]);
            });

            it('a skipped slot (dont_remind_until at or past it) is not open and has no repeat; tomorrow still fires', () => {
                const SKIPPED = { ...ON, dont_remind_until: bpSlot * 1000 + 12 * H };
                expect(run(SKIPPED).openTags).not.toContain(`bp:${bpSlot}`);
                expect(bpRows(SKIPPED)).toEqual([]);
                const horizon = computeReminderHorizon({ medications: [], intakes: [], timeZone: 'UTC', now, bpStatus: SKIPPED, weightStatus: { enabled: false } });
                expect(horizon.some((e) => e.callback === `bp:${bpSlot + 24 * 3600}`)).toBe(true);
            });
        });
    });
});

describe('domain/reminders.js — skipMeasureSlot (med-inf4.18)', () => {
    const H = 3600 * 1000;
    const SLOT = Date.UTC(2026, 6, 7, 20); // yesterday's 20:00 BP slot

    it('mutes until slot + 12 h whenever pressed, never shortens a later mute, writes nothing twice', async () => {
        const { createRemindersDomain, SKIP_SLOT_MS } = await import('../../../domain/reminders.js');
        const { createInMemoryRecordsPort } = await import('./helpers/cloud-shim-harness.js');
        expect(SKIP_SLOT_MS).toBe(12 * H);
        const records = createInMemoryRecordsPort();
        // Pressed the next morning, 13 h after the slot.
        const domain = createRemindersDomain({ records, now: () => SLOT + 13 * H });
        await domain.setBPEnabled(true, 20);
        const skipped = await domain.skipMeasureSlot('bp', SLOT);
        expect(skipped.dont_remind_until).toBe(SLOT + 12 * H);
        expect([skipped.enabled, skipped.preferred_reminder_hour]).toEqual([true, 20]);
        // Today's 20:00 slot is still in the horizon.
        const horizon = computeReminderHorizon({ medications: [], intakes: [], timeZone: 'UTC', now: SLOT + 13 * H, bpStatus: skipped, weightStatus: { enabled: false } });
        expect(horizon.some((e) => e.callback === `bp:${(SLOT + 24 * H) / 1000}`)).toBe(true);

        const before = JSON.stringify(await records.list('bpreminderpref'));
        await domain.skipMeasureSlot('bp', SLOT);
        expect(JSON.stringify(await records.list('bpreminderpref'))).toBe(before);

        await domain.dontBugWeightReminder(); // now + 24 h, later than slot + 12 h
        const w = await domain.skipMeasureSlot('weight', SLOT);
        expect(w.dont_remind_until).toBe(SLOT + 13 * H + 24 * H);
    });
});

// bd med-3p2h.1 — the home-screen widget's list (contract v1, docs/cloud-mode.md).
describe('computeWidgetDays — the home-screen widget list', () => {
    const H = 3600_000;
    const M = 60_000;
    const DAY = Date.UTC(2026, 6, 7); // Tue
    const med = (recordId, name, times, fields) => ({
        recordId, name, deleted: false, created_at: '2026-01-01T00:00:00Z', schedule: JSON.stringify({ type: 'daily', times }), ...fields,
    });
    const intake = (medId, ms, status, fields) => ({
        recordId: `intake-${medId}-${ms / 1000}`, deleted: false, medication_id: medId, scheduled_at: new Date(ms).toISOString(),
        source: 'schedule', status, taken_at: status === 'TAKEN' ? new Date(ms).toISOString() : null, ...fields,
    });
    const run = (args) => computeWidgetDays({
        timeZone: 'UTC', doseUrl: ({ slotUnix, medicationIds }) => `${slotUnix}:${medicationIds.join(',')}`, ...args,
    });
    const hhmm = (unix, timeZone = 'UTC') => new Date(unix * 1000).toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
    // 'HH:MM name=state name=state' per item.
    const lines = (day, timeZone) => day.items.map((i) => [hhmm(i.slotUnix, timeZone), ...i.doses.map((d) => `${d.name}=${d.state}`)].join(' '));

    it('today: taken, skipped, snoozed, due, undone and upcoming; two meds at one time are one item; then six more days, all open', () => {
        const days = run({
            now: DAY + 12 * H,
            medications: [
                med(1, 'A', ['06:00', '08:00', '20:00'], { dosage: '10 mg' }), med('two', 'B', ['08:00', '09:00', '10:00']),
            ],
            intakes: [
                intake(1, DAY + 6 * H, 'SKIPPED'),
                intake(1, DAY + 8 * H, 'TAKEN'),
                intake('two', DAY + 9 * H, 'PENDING', { snoozed_until: new Date(DAY + 13 * H).toISOString() }),
                intake('two', DAY + 10 * H, 'PENDING', { undone_at: new Date(DAY + 11 * H).toISOString() }),
            ],
        });
        expect(days.map((d) => d.date)).toEqual(['2026-07-07', '2026-07-08', '2026-07-09', '2026-07-10', '2026-07-11', '2026-07-12', '2026-07-13']);
        expect(lines(days[0])).toEqual(['06:00 A (10 mg)=skipped', '08:00 A (10 mg)=taken B=open', '09:00 B=open', '10:00 B=open', '20:00 A (10 mg)=open']);
        expect(days[0].items[1]).toEqual({
            kind: 'dose',
            slotUnix: (DAY + 8 * H) / 1000,
            url: `${(DAY + 8 * H) / 1000}:two`, // the doses still open
            doses: [{ medId: '1', name: 'A (10 mg)', state: 'taken' }, { medId: 'two', name: 'B', state: 'open' }],
        });
        for (const d of days.slice(1)) {
            expect(lines(d)).toEqual(['06:00 A (10 mg)=open', '08:00 A (10 mg)=open B=open', '09:00 B=open', '10:00 B=open', '20:00 A (10 mg)=open']);
        }
    });

    it('no archived, deleted or as-needed med, no extra dose, no deleted slot; a dose logged ahead shows its state on its day; empty days stay', () => {
        const days = run({
            now: DAY + 12 * H,
            medications: [
                med(1, 'A', ['20:00']), med(2, 'Archived', ['20:00'], { archived: true }), med(3, 'Deleted', ['20:00'], { deleted: true }),
                { ...med(4, 'Prn', []), schedule: JSON.stringify({ type: 'as_needed' }) },
            ],
            intakes: [
                intake(1, DAY + 11 * H, 'TAKEN', { recordId: `intake-manual-1-${DAY}`, source: 'manual' }),
                intake(4, DAY + 11 * H, 'TAKEN', { recordId: `intake-manual-4-${DAY}`, source: 'manual' }),
                intake(2, DAY + 8 * H, 'TAKEN'),
                intake(1, DAY + 44 * H, 'TAKEN'), // tomorrow 20:00
                intake(1, DAY + 68 * H, 'PENDING', { deleted: true }), // the day after
            ],
        });
        expect(days.map((d) => lines(d).join('; '))).toEqual(['20:00 A=open', '20:00 A=taken', '', '20:00 A=open', '20:00 A=open', '20:00 A=open', '20:00 A=open']);
        expect(run({ now: DAY }).map((d) => d.items)).toEqual([[], [], [], [], [], [], []]);
    });

    it('a med switched from daily to as-needed: its stored open dose of today is not listed', () => {
        const prn = { ...med(1, 'Prn', []), schedule: JSON.stringify({ type: 'as_needed' }) };
        const days = run({
            now: DAY + 12 * H, medications: [prn, med(2, 'B', ['08:00'])],
            intakes: [intake(1, DAY + 8 * H, 'PENDING'), intake(1, DAY + 9 * H, 'PENDING'), intake(2, DAY + 8 * H, 'PENDING')],
        });
        expect(lines(days[0])).toEqual(['08:00 B=open']);
    });

    it('two rows of one med at one time, one taken and one open: one open dose, as the reminders and /api/doses have it', async () => {
        const at = DAY + 8 * H;
        const now = DAY + 9 * H;
        const other = { recordId: `intake-1-${at / 1000}-tz_step` };
        for (const intakes of [
            [intake(1, at, 'PENDING'), intake(1, at, 'TAKEN', other)],
            [intake(1, at, 'TAKEN'), intake(1, at, 'PENDING', other)],
        ]) {
            const medications = [med(1, 'A', ['08:00'])];
            for (const rows of [intakes, [...intakes].reverse()]) {
                expect(lines(run({ now, medications, intakes: rows })[0])).toEqual(['08:00 A=open']);
            }
            expect(computeMedSlots({ medications, intakes, timeZone: 'UTC', now, fromMs: DAY, toMs: now, states: ['due'] })
                .map((s) => s.medicationIds)).toEqual([[1]]);
            const store = { medication: medications, intake: intakes };
            const list = async (type) => store[type] || [];
            const due = await createIntakeDomain({ records: { list, listRaw: list }, now: () => now, timeZone: 'UTC' })
                .occurrences({ fromMs: DAY, toMs: now, states: ['due'] }); // Today's card and the timeline's Pending
            expect(due.map((r) => r.medId)).toEqual([1]);
        }
    });

    it("yesterday's tail: at 00:30 an open 23:30 dose is listed, a taken 23:30 and an open 20:00 are not; at 03:31 the 23:30 is gone", () => {
        const late = DAY + 23.5 * H;
        const args = {
            medications: [med(1, 'Late', ['23:30']), med(2, 'TakenLate', ['23:30']), med(3, 'Evening', ['20:00'])],
            intakes: [intake(2, late, 'TAKEN'), intake(1, late, 'PENDING'), intake(3, DAY + 20 * H, 'PENDING')],
        };
        const at0030 = run({ now: DAY + 24.5 * H, ...args });
        expect(at0030.map((d) => d.date)).toEqual(['2026-07-07', '2026-07-08', '2026-07-09', '2026-07-10', '2026-07-11', '2026-07-12', '2026-07-13', '2026-07-14']);
        expect(lines(at0030[0])).toEqual(['23:30 Late=open']);
        const at0330 = run({ now: DAY + 27.5 * H, ...args });
        expect(lines(at0330[0])).toEqual(['23:30 Late=open']);
        const at0331 = run({ now: DAY + 27.5 * H + M, ...args });
        expect(at0331[0].date).toBe('2026-07-08');
        expect(at0331).toHaveLength(7);
    });

    it("yesterday's tail also has a dose with no stored row, once the ledger cut is past; without a cut stored rows are the truth", () => {
        const args = { now: DAY + 24.5 * H, medications: [med(1, 'Late', ['23:30'])] };
        expect(lines(run({ ...args, cutMs: DAY - 48 * H })[0])).toEqual(['23:30 Late=open']);
        expect(run(args)[0].date).toBe('2026-07-08');
    });

    it('a 23 h and a 25 h day list each dose once, on its local day, whatever the hour of the run', () => {
        const zone = 'Europe/Berlin';
        const medications = [med(1, 'A', ['00:10', '02:30', '12:00', '23:50'])];
        // Clocks go forward on 2026-03-29 (02:30 does not exist: 03:30) and back on 2026-10-25.
        // Not 22.5 (23:30 local) on the spring eve: tzplan.js walks in steps of 24 h and from there misses
        // 00:10 of the 30th, in the reminders too, until a later run (bd med-qe4w).
        for (const [eve, date, times, hours] of [
            [Date.UTC(2026, 2, 28), '2026-03-29', ['00:10', '03:30', '12:00', '23:50'], [1, 12, 21.5, 36, 45.5]],
            [Date.UTC(2026, 9, 24), '2026-10-25', ['00:10', '02:30', '12:00', '23:50'], [1, 12, 21.5, 22.5, 36, 45.5]],
        ]) {
            for (const hour of hours) {
                const days = run({ now: eve + hour * H, timeZone: zone, medications });
                const listed = days.slice(-7);
                for (const [i, d] of listed.entries()) {
                    if (d.date === date) expect(lines(d, zone)).toEqual(times.map((t) => `${t} A=open`));
                    else if (i > 0) expect(lines(d, zone)).toEqual(['00:10 A=open', '02:30 A=open', '12:00 A=open', '23:50 A=open']);
                }
                expect(new Set(listed.map((d) => d.date)).size).toBe(7);
            }
        }
    });

    it('an over-long name is cut to 120 units, never inside a surrogate pair; a blank one still has a name', () => {
        const names = (name) => run({ now: DAY, medications: [med(1, name, ['08:00'])] })[0].items[0].doses[0].name;
        expect(names('x'.repeat(120))).toBe('x'.repeat(120));
        expect(names('x'.repeat(121))).toBe(`${'x'.repeat(119)}…`);
        expect(names(`${'x'.repeat(118)}\u{1F48A}yy`)).toBe(`${'x'.repeat(118)}…`);
        expect(names(' ')).toBe('Medication');
    });

    it('over 20 doses at one time or 64 times a day: settled ones are left out first, open ones only past the limit', () => {
        const many = Array.from({ length: 23 }, (_, i) => med(i + 1, `M${i + 1}`, ['08:00']));
        const taken = [1, 2, 3, 4, 5].map((id) => intake(id, DAY + 8 * H, 'TAKEN'));
        const [today, tomorrow] = run({ now: DAY + 9 * H, medications: many, intakes: taken });
        const count = (state) => today.items[0].doses.filter((d) => d.state === state).length;
        expect([count('open'), count('taken')]).toEqual([18, 2]);
        expect(tomorrow.items[0].doses).toHaveLength(20);

        const times = Array.from({ length: 70 }, (_, i) => hhmm((DAY + i * 20 * M) / 1000));
        const early = Array.from({ length: 10 }, (_, i) => intake(1, DAY + i * 20 * M, 'TAKEN'));
        const [busy] = run({ now: DAY + 4 * H, medications: [med(1, 'A', times)], intakes: early });
        expect(busy.items).toHaveLength(64);
        expect(busy.items.filter((i) => i.doses[0].state === 'open')).toHaveLength(60);
        expect(busy.items.map((i) => i.slotUnix)).toEqual(busy.items.map((i) => i.slotUnix).sort((a, b) => a - b));
    });

    it('the limits are the ones the app uses: "Missed" is Today\'s, Log starts where the reminder repeats end', () => {
        const today = readFileSync(new URL('../features/today.js', import.meta.url), 'utf8');
        const [, min] = today.match(/OVERDUE_GRACE_MS = (\d+) \* 60 \* 1000;/);
        expect(WIDGET_RULES).toEqual({
            showBeforeSec: 7200, missedAfterSec: Number(min) * 60, logAfterSec: REPEAT_SCHEDULE.medWindow * 60, keepAfterSec: 7200,
        });
    });
});
