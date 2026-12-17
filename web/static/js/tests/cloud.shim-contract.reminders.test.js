import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// push.js reaches the network + WebCrypto; the shim's reminder routes only need
// to prove they reach it. pushSchedule is what the (debounced) recompute would
// call, so stubbing both keeps this suite offline.
vi.mock('../../../cloud/js/push.js', () => ({
    pushSchedule: vi.fn(async () => {}),
    sendTestPush: vi.fn(async () => {}),
}));
import { pushSchedule, sendTestPush } from '../../../cloud/js/push.js';
import { computeReminderEntries } from '../../../cloud/js/reminders.js';
import { loadCloudShimFrontendEnv, createInMemoryRecordsPort, applyIncomingReplica } from './helpers/cloud-shim-harness.js';
import { recordsToVault, vaultToRecords } from '../../../domain/vault.js';
import { installApiShim, createApiRouter } from '../../../cloud/js/apishim.js';
import { ORIGIN_UI, ORIGIN_EXTERNAL } from '../../../cloud/js/sync.js';

describe('cloud shim contract — reminders', () => {
    let env;

    function setupEnv(seedRecords = {}) {
        if (env) env.cleanup();
        env = loadCloudShimFrontendEnv({ seedRecords });
    }

    beforeEach(() => {
        setupEnv();
    });

    afterEach(() => {
        if (env) {
            env.cleanup();
            env = null;
        }
    });

    it('toggle then re-read status returns the saved value (both features)', async () => {
        const { window } = env;

        // BP
        let bpStatus = await window.offlineAwareApiCall('/api/bp/reminder/status', 'GET');
        expect(bpStatus.enabled).toBe(false);

        await window.offlineAwareApiCall('/api/bp/reminder/toggle', 'POST', { enabled: true });

        bpStatus = await window.offlineAwareApiCall('/api/bp/reminder/status', 'GET');
        expect(bpStatus.enabled).toBe(true);
        expect(bpStatus.preferred_reminder_hour).toBe(20);

        // Weight
        let weightStatus = await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET');
        expect(weightStatus.enabled).toBe(false);

        await window.offlineAwareApiCall('/api/weight/reminder/toggle', 'POST', { enabled: true });

        weightStatus = await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET');
        expect(weightStatus.enabled).toBe(true);
        expect(weightStatus.preferred_reminder_hour).toBe(9);
    });

    // med-inf4.9: the toggle routes take an optional whole hour 0-23; anything
    // else is a 400 with nothing written; absent keeps the stored hour.
    it('toggle routes validate preferred_reminder_hour', async () => {
        const records = createInMemoryRecordsPort();
        const router = createApiRouter(null, {
            records, origin: ORIGIN_UI, timeZone: 'UTC', effects: { scheduleReminderRecompute: vi.fn() },
        });
        for (const path of ['/api/bp/reminder/toggle', '/api/weight/reminder/toggle']) {
            for (const bad of [24, -1, 7.5, '7', null]) {
                await expect(router(path, 'POST', { enabled: true, preferred_reminder_hour: bad })).rejects.toMatchObject({ status: 400 });
            }
        }
        expect(await records.list('bpreminderpref')).toEqual([]);
        expect(await records.list('weightreminderpref')).toEqual([]);

        expect(await router('/api/bp/reminder/toggle', 'POST', { enabled: true, preferred_reminder_hour: 0 }))
            .toMatchObject({ enabled: true, preferred_reminder_hour: 0, pref_set: true });
        expect(await router('/api/bp/reminder/toggle', 'POST', { enabled: false }))
            .toMatchObject({ enabled: false, preferred_reminder_hour: 0 });
        expect(await router('/api/weight/reminder/toggle', 'POST', { enabled: true, preferred_reminder_hour: 23 }))
            .toMatchObject({ enabled: true, preferred_reminder_hour: 23 });
        // An hour-only write (RO3) keeps the stored enabled, either value.
        expect(await router('/api/weight/reminder/toggle', 'POST', { preferred_reminder_hour: 6 }))
            .toMatchObject({ enabled: true, preferred_reminder_hour: 6 });
        expect(await router('/api/bp/reminder/toggle', 'POST', { preferred_reminder_hour: 5 }))
            .toMatchObject({ enabled: false, preferred_reminder_hour: 5 });
    });

    // bd med-ckm5.4: only the user's own writes may open the notification
    // permission sheet; an agent's or the inbox drain's write never does.
    it('only UI-origin writes ask for notification permission', async () => {
        for (const [origin, asks] of [[ORIGIN_UI, true], [ORIGIN_EXTERNAL, false]]) {
            const scheduleReminderRecompute = vi.fn();
            const router = createApiRouter(null, {
                records: createInMemoryRecordsPort(), origin, timeZone: 'UTC', effects: { scheduleReminderRecompute },
            });
            await router('/api/bp/reminder/toggle', 'POST', { enabled: true });
            expect(scheduleReminderRecompute).toHaveBeenCalledTimes(1);
            expect(scheduleReminderRecompute.mock.calls[0][1].askPermission === true).toBe(asks);
        }
    });

    // bd med-cabs: the boot exercise-library backfill calls the seam's
    // domains.workout.updateExercise instead of the UI-origin route, so it links
    // the row without scheduling a recompute (no permission ask at launch).
    it('the seam exposes workout.updateExercise, which links the library and schedules no recompute', async () => {
        const scheduleReminderRecompute = vi.fn();
        const records = createInMemoryRecordsPort({
            workoutexercise: [{ recordId: 'wx-7', id: 7, deleted: false, variant_id: 1, exercise_name: 'Squat', target_sets: 3, target_reps_min: 5, order_index: 0 }],
        });
        const router = createApiRouter(null, { records, origin: ORIGIN_UI, timeZone: 'UTC', effects: { scheduleReminderRecompute } });
        await router.domains.workout.updateExercise(7, { exercise_name: 'Squat', target_sets: 3, target_reps_min: 5, target_reps_max: null, target_weight_kg: null, order_index: 0 });
        const [ex] = await records.list('workoutexercise');
        expect(ex.exercise_library_id).not.toBeNull();
        expect(scheduleReminderRecompute).not.toHaveBeenCalled();
    });

    // med-5vy0 — the delivery pref's floored defaults (docs/cloud-mode.md
    // guard 3): {floor} stores a fixed default body only when nothing is
    // stored. Domain-level convergence lives in reminders.domain.test.js.
    describe('reminder-delivery floors', () => {
        const DELIVERY = '/api/settings/reminder-delivery';
        const MED = { recordId: 1, deleted: false, name: 'A', dosage: '1', schedule: '{"type":"daily","times":["09:00"]}' };
        const pref = (fields) => ({ recordId: 'reminderdeliverypref', deleted: false, ...fields });
        const stored = async () => (await env.records.list('reminderdeliverypref'))
            .map(({ recordId, deleted, recordType, ...rest }) => rest);
        const GENERIC_FLOOR = { clientTs: 1, delivery: 'webpush', verbosity: 'generic' };
        const DETAILED_FLOOR = { clientTs: 0, delivery: 'webpush', lockscreen_default: 'detailed' };

        it('first run (auto): Generic with no medication, Detailed when one exists, nothing over a stored pref', async () => {
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { floor: 'auto' });
            expect(await stored()).toEqual([GENERIC_FLOOR]);

            // An existing account with meds but no first-run record sees W1: the floor keeps Detailed.
            setupEnv({ medication: [MED] });
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { floor: 'auto' });
            expect(await stored()).toEqual([DETAILED_FLOOR]);

            setupEnv({ medication: [MED], reminderdeliverypref: [pref({ clientTs: 9, delivery: 'telegram', verbosity: 'generic' })] });
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { floor: 'auto' });
            expect(await stored()).toEqual([{ clientTs: 9, delivery: 'telegram', verbosity: 'generic' }]);
        });

        it('ask sheet closed untouched (generic): floored Generic, never over a stored pick; a later explicit Detailed wins', async () => {
            const res = await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { floor: 'generic' });
            expect(res).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'generic' });
            expect(await stored()).toEqual([GENERIC_FLOOR]);
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { verbosity: 'detailed' });
            const [after] = await stored();
            expect(after.verbosity).toBe('detailed');
            expect(after.clientTs).toBeGreaterThan(1);

            setupEnv({ reminderdeliverypref: [pref({ clientTs: 7, delivery: 'webpush', verbosity: 'detailed' })] });
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { floor: 'generic' });
            expect(await stored()).toEqual([{ clientTs: 7, delivery: 'webpush', verbosity: 'detailed' }]);
        });

        it('a floored Detailed never follows a switch to Telegram; a chosen Detailed does', async () => {
            // What any Settings UI sends: the new channel plus the verbosity it shows.
            setupEnv({ medication: [MED], reminderdeliverypref: [pref(DETAILED_FLOOR)] });
            expect(await env.window.offlineAwareApiCall(DELIVERY, 'GET')).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'detailed' });
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { delivery: 'telegram', verbosity: 'detailed' });
            expect((await stored())[0]).toMatchObject({ delivery: 'telegram', verbosity: 'generic' });

            setupEnv({ medication: [MED], reminderdeliverypref: [pref(DETAILED_FLOOR)] });
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { delivery: 'both' });
            expect((await stored())[0]).toMatchObject({ delivery: 'both', verbosity: 'generic' });

            setupEnv({ medication: [MED], reminderdeliverypref: [pref({ clientTs: 5, delivery: 'webpush', verbosity: 'detailed' })] });
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { delivery: 'telegram', verbosity: 'detailed' });
            expect((await stored())[0]).toMatchObject({ delivery: 'telegram', verbosity: 'detailed' });
        });

        // med-5vy0.4: export -> restore into a fresh account keeps Generic; the
        // account holds a medication, yet no Detailed floor lands, and one a
        // not-yet-synced device writes later loses LWW.
        it('a vault restore keeps Generic in a fresh account; the Detailed floor never overrides it', async () => {
            setupEnv({ medication: [MED], reminderdeliverypref: [pref(GENERIC_FLOOR)] });
            const source = [...await env.records.list('medication'), ...await env.records.list('reminderdeliverypref')];
            const file = recordsToVault(source, { now: Date.now() });
            expect(file.data.settings.reminder_delivery).toEqual({ delivery: 'webpush', verbosity: 'generic' });

            const seed = {};
            for (const r of vaultToRecords(file, { now: Date.now() })) (seed[r.recordType] ||= []).push(r);
            setupEnv(seed);
            await env.window.offlineAwareApiCall(DELIVERY, 'PUT', { floor: 'auto' });
            expect(await env.window.offlineAwareApiCall(DELIVERY, 'GET')).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'generic' });
            const [restored] = await stored();
            expect(restored).not.toHaveProperty('lockscreen_default');
            expect(restored.clientTs).toBeGreaterThan(1);
            expect(applyIncomingReplica(restored, DETAILED_FLOOR)).toBe(restored);

            // A floor-only source exports no pref, so the target derives its own.
            setupEnv({ medication: [MED], reminderdeliverypref: [pref(DETAILED_FLOOR)] });
            const floorOnly = recordsToVault(await env.records.list('reminderdeliverypref'), { now: Date.now() });
            expect(floorOnly.data.settings).not.toHaveProperty('reminder_delivery');
        });
    });

    // med-inf4.2 — the per-kind repeat pref: absent reads 'default', a POST
    // patches only the kinds it names, anything but 'off' | 'default' is a 400.
    describe('reminder repeat pref', () => {
        const REPEAT = '/api/reminders/repeat';
        const ALL_DEFAULT = { med: 'default', workout: 'default', bp: 'default', weight: 'default' };
        const stored = () => env.records.list('reminderrepeatpref');

        it('GET with no record reads every kind as default and writes nothing', async () => {
            expect(await env.window.offlineAwareApiCall(REPEAT, 'GET')).toEqual(ALL_DEFAULT);
            expect(await stored()).toEqual([]);
        });

        it('POST patches the named kind; a second POST keeps it; a bad value is a 400 that writes nothing', async () => {
            expect(await env.window.offlineAwareApiCall(REPEAT, 'POST', { med: 'off' })).toEqual({ ...ALL_DEFAULT, med: 'off' });
            expect(await env.window.offlineAwareApiCall(REPEAT, 'GET')).toEqual({ ...ALL_DEFAULT, med: 'off' });
            await env.window.offlineAwareApiCall(REPEAT, 'POST', { bp: 'off' });
            expect(await env.window.offlineAwareApiCall(REPEAT, 'GET')).toEqual({ ...ALL_DEFAULT, med: 'off', bp: 'off' });
            const [before] = await stored();
            expect(before.clientTs).toBeGreaterThan(1);

            for (const bad of [{ med: 'more' }, { med: 'loud' }, { weight: 'default', med: true }]) {
                await expect(env.window.offlineAwareApiCall(REPEAT, 'POST', bad)).rejects.toMatchObject({ status: 400 });
            }
            expect(await stored()).toEqual([before]);
            // The switch (med-inf4.3) sends all four kinds in one POST.
            expect(await env.window.offlineAwareApiCall(REPEAT, 'POST', ALL_DEFAULT)).toEqual(ALL_DEFAULT);
        });

        it('an unknown stored value reads as default; a POST carries it and any unknown field forward', async () => {
            setupEnv({ reminderrepeatpref: [{ recordId: 'reminderrepeatpref', clientTs: 5, deleted: false, med: 'more', workout: 'off', later: 1 }] });
            expect(await env.window.offlineAwareApiCall(REPEAT, 'GET')).toEqual({ ...ALL_DEFAULT, workout: 'off' });
            await env.window.offlineAwareApiCall(REPEAT, 'POST', { workout: 'default' });
            expect((await stored())[0]).toMatchObject({ med: 'more', workout: 'default', later: 1 });
        });
    });

    it('records port shows the singleton', async () => {
        const { window } = env;
        await window.offlineAwareApiCall('/api/bp/reminder/toggle', 'POST', { enabled: true });
        await window.offlineAwareApiCall('/api/weight/reminder/toggle', 'POST', { enabled: true });

        const bpStatus = await window.offlineAwareApiCall('/api/bp/reminder/status', 'GET');
        expect(bpStatus.enabled).toBe(true);
    });

    // med-8tur.4: the weekly review's cadence pick IS the weigh-in reminder's
    // cadence (daily is opt-in there); an invalid pick changes nothing.
    it('a weekly-plan pick sets the weigh-in cadence; a bad pick leaves it alone', async () => {
        const { window } = env;
        expect((await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET')).cadence).toBe('weekly');

        const bad = await window.offlineAwareApiCall('/api/gamification/week-plan', 'POST', { cadence: { weigh_in: 'hourly' } });
        expect(bad).toEqual({ ok: false, error: 'invalid_cadence' });
        expect((await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET')).cadence).toBe('weekly');

        const res = await window.offlineAwareApiCall('/api/gamification/week-plan', 'POST', {
            choice: 'weigh_before_coffee', cadence: { weigh_in: 'daily' },
        });
        expect(res.ok).toBe(true);
        expect(res.plan.intention.id).toBe('weigh_before_coffee');
        expect((await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET')).cadence).toBe('daily');
        const review = await window.offlineAwareApiCall('/api/gamification/weekly-review', 'GET');
        expect(review.plan).toMatchObject({ intention: { id: 'weigh_before_coffee' }, cadence: { weigh_in: 'daily' } });

        // A pick that does not name weigh_in (pause, an intention, BP days)
        // leaves the reminder's daily cadence alone.
        await window.offlineAwareApiCall('/api/gamification/week-plan', 'POST', { choice: 'pause' });
        await window.offlineAwareApiCall('/api/gamification/week-plan', 'POST', { cadence: { bp_days: 2 } });
        expect((await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET')).cadence).toBe('daily');
    });

    it('bootstrap payload reflects persisted prefs instead of constants', async () => {
        setupEnv({
            bpreminderpref: [{ recordId: 'bpreminderpref', clientTs: Date.now(), deleted: false, enabled: true, preferred_reminder_hour: 18 }],
            weightreminderpref: [{ recordId: 'weightreminderpref', clientTs: Date.now(), deleted: false, enabled: true, preferred_reminder_hour: 10 }]
        });

        const { window } = env;
        const bootstrap = await window.offlineAwareApiCall('/api/bootstrap', 'GET');

        expect(bootstrap.settings.bp_reminder_status.enabled).toBe(true);
        expect(bootstrap.settings.bp_reminder_status.preferred_reminder_hour).toBe(18);

        expect(bootstrap.settings.weight_reminder_status.enabled).toBe(true);
        expect(bootstrap.settings.weight_reminder_status.preferred_reminder_hour).toBe(10);
    });
});

// bd med-9b8.3 — the five reminder action routes. Before this, all five fell
// through the shim's catch-all: a Snooze tap did nothing (and, after med-9b8.1,
// threw). They now mutate the vault prefs the horizon reads.
describe('cloud shim contract — reminder actions (snooze / dontbug / test)', () => {
    let env;

    beforeEach(() => { env = loadCloudShimFrontendEnv(); });
    afterEach(() => { env.cleanup(); env = null; });

    it('snooze sets a mute window without disabling the reminder, and echoes bot-mode copy', async () => {
        const { window } = env;
        await window.offlineAwareApiCall('/api/bp/reminder/toggle', 'POST', { enabled: true });

        const before = Date.now();
        const res = await window.offlineAwareApiCall('/api/bp/reminder/snooze', 'POST');
        expect(res).toEqual({ status: 'success', message: 'BP reminder snoozed for 2 hours' });

        const status = await window.offlineAwareApiCall('/api/bp/reminder/status', 'GET');
        expect(status.enabled).toBe(true);
        expect(status.snoozed_until).toBeGreaterThanOrEqual(before + 2 * 60 * 60 * 1000);
    });

    it("dontbug mutes for 24h on both bp and weight, leaving enabled alone", async () => {
        const { window } = env;
        await window.offlineAwareApiCall('/api/bp/reminder/toggle', 'POST', { enabled: true });
        await window.offlineAwareApiCall('/api/weight/reminder/toggle', 'POST', { enabled: true });

        const before = Date.now();
        expect(await window.offlineAwareApiCall('/api/bp/reminder/dontbug', 'POST'))
            .toEqual({ status: 'success', message: 'BP reminders disabled for 24 hours' });
        expect(await window.offlineAwareApiCall('/api/weight/reminder/dontbug', 'POST'))
            .toEqual({ status: 'success', message: 'Weight reminders disabled for 24 hours' });

        const bp = await window.offlineAwareApiCall('/api/bp/reminder/status', 'GET');
        const weight = await window.offlineAwareApiCall('/api/weight/reminder/status', 'GET');
        for (const s of [bp, weight]) {
            expect(s.enabled).toBe(true);
            expect(s.dont_remind_until).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
        }
    });

    it('weight snooze echoes weight-specific copy', async () => {
        const { window } = env;
        expect(await window.offlineAwareApiCall('/api/weight/reminder/snooze', 'POST'))
            .toEqual({ status: 'success', message: 'Weight reminder snoozed for 2 hours' });
    });

    it('none of the four action routes fall through to the unmapped catch-all', async () => {
        const { window } = env;
        for (const path of [
            '/api/bp/reminder/snooze', '/api/bp/reminder/dontbug',
            '/api/weight/reminder/snooze', '/api/weight/reminder/dontbug',
        ]) {
            const res = await window.offlineAwareApiCall(path, 'POST');
            expect(res.status).toBe('success');
        }
    });
});

// med-eas.58 Task 5 — the weekly-digest horizon entry, wired in
// computeReminderEntries behind the weekly_digest + gamification both-on gate.
describe('cloud shim horizon — weekly digest entry', () => {
    // Mon Jun 15 2026, noon UTC → next Sunday 19:00 local (UTC) is Jun 21.
    const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
    const EXPECTED_FIRE = Date.UTC(2026, 5, 21, 19, 0, 0) / 1000;

    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
    afterEach(() => { vi.useRealTimers(); });

    const featuresRecord = (flags) => ({
        recordId: 'features', clientTs: NOW, deleted: false, flags,
    });

    it('emits one digest entry at next Sunday 19:00 when the toggle is on', async () => {
        const records = createInMemoryRecordsPort({ features: [featuresRecord({ weekly_digest: true })] });
        const entries = await computeReminderEntries({}, { records, timeZone: 'UTC' });
        const digests = entries.filter((e) => e.kind === 'digest');
        expect(digests).toHaveLength(1);
        expect(digests[0].fireAtUnix).toBe(EXPECTED_FIRE);
        expect(digests[0].callback).toBeUndefined();
        expect(digests[0].text).toContain('\u{1F5D3} Your week');
        // genericText must be name/data-free.
        expect(digests[0].genericText).toBe('Your weekly summary is ready');
    });

    it('emits no digest entry when the toggle is off (default)', async () => {
        const records = createInMemoryRecordsPort({});
        const entries = await computeReminderEntries({}, { records, timeZone: 'UTC' });
        expect(entries.filter((e) => e.kind === 'digest')).toHaveLength(0);
    });

    it('emits no digest entry when gamification is off (both-on gate)', async () => {
        const records = createInMemoryRecordsPort({
            features: [featuresRecord({ weekly_digest: true, gamification: false })],
        });
        const entries = await computeReminderEntries({}, { records, timeZone: 'UTC' });
        expect(entries.filter((e) => e.kind === 'digest')).toHaveLength(0);
    });
});

// bd med-x7x2 — a dose slot deliberately deleted leaves only a TOMBSTONE at
// `intake-<medId>-<slotUnix>`, and the projection never regenerates over it
// (putIfAbsent, bd med-j2ku). The horizon must read that as "no dose that
// slot", not as "not regenerated yet" — otherwise it keeps pushing "Time to
// take" for a dose the app no longer offers, and the Confirm on that push has
// nothing to confirm. The intake twin of the workout-session case (bd med-w0fe).
describe('cloud shim horizon — a tombstoned dose slot', () => {
    // Mon Jun 15 2026, 06:00 UTC; med due daily at 12:00 UTC.
    const NOW = Date.UTC(2026, 5, 15, 6, 0, 0);
    const TODAY_SLOT = Date.UTC(2026, 5, 15, 12, 0, 0) / 1000;
    const TOMORROW_SLOT = TODAY_SLOT + 86400;

    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
    afterEach(() => { vi.useRealTimers(); });

    const med = (extra = {}) => ({
        recordId: 'med-a', clientTs: NOW, deleted: false, name: 'Lisinopril', dosage: '10mg',
        schedule: '{"type":"daily","times":["12:00"]}', inventory_count: 30, ...extra,
    });
    const medSlots = async (records) => {
        const entries = await computeReminderEntries({}, { records, timeZone: 'UTC' });
        return entries.filter((e) => e.kind === 'medication').map((e) => e.fireAtUnix);
    };

    it('emits both slots when nothing is deleted (control)', async () => {
        const slots = await medSlots(createInMemoryRecordsPort({ medication: [med()] }));
        expect(slots).toContain(TODAY_SLOT);
        expect(slots).toContain(TOMORROW_SLOT);
    });

    it('drops the deleted slot and keeps the next one', async () => {
        const records = createInMemoryRecordsPort({ medication: [med()] });
        // What records.del writes: recordId + deleted, no body.
        await records.del('intake', `intake-med-a-${TODAY_SLOT}`);

        const slots = await medSlots(records);
        expect(slots).not.toContain(TODAY_SLOT);
        expect(slots).toContain(TOMORROW_SLOT);
    });

    // Archiving runs cancelPendingIntakesForMedication over every PENDING dose,
    // and the med itself drops out of the forecast (`!m.archived`). This pins
    // the SECOND half — it holds on either side of the tombstone change, which
    // is the point: the archive path must stay silent even if the slot key ever
    // stops matching.
    it('drops every slot of an archived medication', async () => {
        const records = createInMemoryRecordsPort({ medication: [med({ archived: true })] });
        await records.del('intake', `intake-med-a-${TODAY_SLOT}`);
        expect(await medSlots(records)).toHaveLength(0);
    });
});

// med-eas.59 — workout reminders ride the workout feature flag (matching the
// bot's GetWorkoutEnabled gate), not a dedicated pref, so they must reach the
// uploaded horizon by default and vanish when the feature is off.
describe('cloud shim horizon — workout entry (feature-flag gate)', () => {
    // Mon Jun 15 2026, 06:00 UTC. Group scheduled 18:00 daily, 0 advance.
    const NOW = Date.UTC(2026, 5, 15, 6, 0, 0);
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
    afterEach(() => { vi.useRealTimers(); });

    const seed = () => ({
        workoutgroup: [{ recordId: 'g1', clientTs: NOW, deleted: false, id: 1, name: 'Push Day', active: true, is_rotating: false, days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '18:00', notification_advance_minutes: 0 }],
        workoutvariant: [{ recordId: 'v1', clientTs: NOW, deleted: false, id: 10, group_id: 1, name: 'Variant A', rotation_order: 0 }],
    });

    it('emits workout entries by default (workout feature on)', async () => {
        const records = createInMemoryRecordsPort(seed());
        const entries = await computeReminderEntries({}, { records, timeZone: 'UTC' });
        const workout = entries.filter((e) => e.kind === 'workout');
        expect(workout.length).toBeGreaterThan(0);
        expect(workout[0].text).toContain('Push Day - Variant A');
    });

    it('emits no workout entries when the workout feature is off', async () => {
        const records = createInMemoryRecordsPort({
            ...seed(),
            features: [{ recordId: 'features', clientTs: NOW, deleted: false, flags: { workout: false } }],
        });
        const entries = await computeReminderEntries({}, { records, timeZone: 'UTC' });
        expect(entries.filter((e) => e.kind === 'workout')).toHaveLength(0);
    });
});

// Codex parity finding — the workout-horizon-affecting writes must trigger a
// debounced recompute+push, like the group / session-status routes already do.
// Without it, an edited variant/exercise leaves stale queued reminder text, a
// rotation init leaves the wrong variant queued, and deleting a planned session
// leaves its already-uploaded reminder in the relay until an unrelated recompute.
describe('cloud shim — workout mutations re-push the horizon', () => {
    let env;
    // 2000ms shim debounce (reminders.js DEBOUNCE_MS) + microtask flush.
    const flush = async () => { await vi.advanceTimersByTimeAsync(2100); };

    // Fixed clock so the scheduled-session date below is unambiguously future.
    const NOW = Date.UTC(2026, 5, 15, 6, 0, 0);
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); pushSchedule.mockClear(); env = loadCloudShimFrontendEnv(); });
    afterEach(() => { env.cleanup(); env = null; vi.useRealTimers(); });

    async function seedGroupVariant(window) {
        const group = await window.offlineAwareApiCall('/api/workout/groups/create', 'POST', {
            name: 'Push Day', is_rotating: false, days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '18:00',
        });
        const variant = await window.offlineAwareApiCall('/api/workout/variants/create', 'POST', {
            group_id: group.id, name: 'Variant A', rotation_order: 0,
        });
        return { group, variant };
    }

    it('variant create/update/delete each schedule a recompute+push', async () => {
        const { window } = env;
        const { variant } = await seedGroupVariant(window);
        await flush();
        expect(pushSchedule).toHaveBeenCalled();

        pushSchedule.mockClear();
        await window.offlineAwareApiCall('/api/workout/variants/update?id=' + variant.id, 'PUT', { name: 'Variant B' });
        await flush();
        expect(pushSchedule).toHaveBeenCalledTimes(1);

        pushSchedule.mockClear();
        await window.offlineAwareApiCall('/api/workout/variants/delete?id=' + variant.id, 'DELETE');
        await flush();
        expect(pushSchedule).toHaveBeenCalledTimes(1);
    });

    it('exercise create/update/delete each schedule a recompute+push', async () => {
        const { window } = env;
        const { variant } = await seedGroupVariant(window);
        await flush();

        pushSchedule.mockClear();
        const ex = await window.offlineAwareApiCall('/api/workout/exercises/create', 'POST', {
            variant_id: variant.id, name: 'Bench', order_index: 0,
        });
        await flush();
        expect(pushSchedule).toHaveBeenCalledTimes(1);

        pushSchedule.mockClear();
        await window.offlineAwareApiCall('/api/workout/exercises/update?id=' + ex.id, 'PUT', { name: 'Incline Bench' });
        await flush();
        expect(pushSchedule).toHaveBeenCalledTimes(1);

        pushSchedule.mockClear();
        await window.offlineAwareApiCall('/api/workout/exercises/delete?id=' + ex.id, 'DELETE');
        await flush();
        expect(pushSchedule).toHaveBeenCalledTimes(1);
    });

    it('deleting a session schedules a recompute+push', async () => {
        const { window } = env;
        const { group } = await seedGroupVariant(window);
        const scheduled = await window.offlineAwareApiCall('/api/workout/sessions/schedule', 'POST', {
            group_id: group.id, scheduled_date: '2026-06-20', scheduled_time: '18:00',
            exercises: [{ exercise_name: 'Bench', target_sets: 3, target_reps_min: 5 }],
        });
        const sid = (scheduled && scheduled.id) || (scheduled && scheduled.session && scheduled.session.id);
        await flush();

        pushSchedule.mockClear();
        await window.offlineAwareApiCall('/api/workout/sessions/delete?id=' + sid, 'DELETE');
        await flush();
        expect(pushSchedule).toHaveBeenCalledTimes(1);
    });
});

// bd med-w0fe — deleting a materialized day removes it from the card (getNext
// treats the tombstone as an occupied slot), so the uploaded horizon must stop
// asking about it too. End-to-end over the real delete route: the horizon reads
// the RAW session rows, and a tombstone is the only trace the delete leaves.
describe('cloud shim horizon — a deleted workout day stops firing (med-w0fe)', () => {
    // Mon Jun 15 2026, 06:00 UTC; group fires every day at 18:00, 0 advance.
    const NOW = Date.UTC(2026, 5, 15, 6, 0, 0);
    let env;
    beforeEach(() => {
        vi.useFakeTimers(); vi.setSystemTime(NOW);
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true, timeZone: 'UTC' });
    });
    afterEach(() => { env.cleanup(); env = null; vi.useRealTimers(); });

    const workoutCallbacks = async () => (
        await computeReminderEntries({}, { records: env.records, timeZone: 'UTC' })
    ).filter((e) => e.kind === 'workout').map((e) => e.callback);

    it('drops the deleted day and still emits the next one', async () => {
        const { window } = env;
        const group = await window.apiCall('/api/workout/groups/create', 'POST', {
            name: 'Push Day', is_rotating: false, days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '18:00',
        });
        await window.apiCall('/api/workout/variants/create', 'POST', {
            group_id: group.id, name: 'Variant A', rotation_order: 0,
        });
        // Materialize today's slot exactly as opening the card does.
        const next = await window.apiCallDirect('/api/workout/sessions/next');
        expect(await workoutCallbacks()).toContain(`w:${group.id}:20260615`);

        await window.apiCall(`/api/workout/sessions/delete?id=${next.session.id}`, 'DELETE');

        const callbacks = await workoutCallbacks();
        expect(callbacks).not.toContain(`w:${group.id}:20260615`);
        expect(callbacks).toContain(`w:${group.id}:20260616`);
    });
});

// The bot-mode /api/bp/reminder/test route fans a BP card out through every
// notifier. Cloud has no server-side notifier, so the shim maps it onto the
// encrypted this-device-only push the Settings test button already uses.
describe('cloud shim contract — POST /api/bp/reminder/test', () => {
    let env;

    beforeEach(() => { sendTestPush.mockClear(); env = loadCloudShimFrontendEnv(); });
    afterEach(() => { env.cleanup(); env = null; });

    it('sends a this-device test push and reports bot-mode {status:"sent"}', async () => {
        const res = await env.window.offlineAwareApiCall('/api/bp/reminder/test', 'POST');
        expect(sendTestPush).toHaveBeenCalledTimes(1);
        expect(res).toEqual({ status: 'sent' });
    });

    it('propagates a failing test push instead of reporting success', async () => {
        sendTestPush.mockRejectedValueOnce(new Error('Enable push notifications on this device first.'));
        await expect(env.window.offlineAwareApiCall('/api/bp/reminder/test', 'POST'))
            .rejects.toThrow(/Enable push notifications/);
    });
});

// bd med-7ujt — cloud-boot.js and the inbox drain both call recomputeAndPush(ctx)
// with no zone at all, so the horizon (pure wall-clock output) has to resolve a
// pinned settings.timezone itself rather than trusting the device zone.
describe('cloud shim horizon — pinned settings.timezone', () => {
    // 13:00 in Berlin, 21:00 in Tokyo — past the 20:00 BP slot in Tokyo but not
    // in Berlin, so the two zones disagree on the DAY as well as the instant.
    const NOW = Date.UTC(2026, 2, 10, 12, 0, 0);

    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
    afterEach(() => { vi.useRealTimers(); });

    const bpPref = {
        recordId: 'bpreminderpref', clientTs: NOW, deleted: false, enabled: true, preferred_reminder_hour: 20
    };
    const pinned = (timezone) => ({
        recordId: 'settings', clientTs: NOW, deleted: false, timezone
    });
    const firstBPFire = (entries) => {
        const bp = entries.filter((e) => e.kind === 'bp');
        expect(bp.length).toBeGreaterThan(0);
        return new Date(bp[0].fireAtUnix * 1000).toISOString();
    };

    it('fires the 20:00 BP slot in the pinned zone, not the caller/device zone', async () => {
        const records = createInMemoryRecordsPort({ bpreminderpref: [bpPref], settings: [pinned('Asia/Tokyo')] });
        const entries = await computeReminderEntries({}, { records, timeZone: 'Europe/Berlin' });
        // 20:00 JST is 11:00Z year-round (Japan has no DST); today's already
        // passed, so the next slot is tomorrow's.
        expect(firstBPFire(entries)).toBe('2026-03-11T11:00:00.000Z');
    });

    it('falls back to the caller/device zone when nothing is pinned', async () => {
        const records = createInMemoryRecordsPort({ bpreminderpref: [bpPref] });
        const entries = await computeReminderEntries({}, { records, timeZone: 'Europe/Berlin' });
        // 20:00 CET (March, pre-DST) is 19:00Z, still ahead of NOW.
        expect(firstBPFire(entries)).toBe('2026-03-10T19:00:00.000Z');
    });
});

// med-8tur.6 — the weigh-in reminder: weekly (default) | daily cadence, a
// goal-aware body carried ONLY as `pushText` (push.js seals it under the NK;
// Telegram's tg_text keeps the goal-free `text`), and a goal edit re-pushes.
describe('cloud shim horizon — weigh-in cadence + goal-aware web push', () => {
    // Mon Jun 15 2026, 06:00 UTC; the weigh-in slot is 09:00 UTC.
    const NOW = Date.UTC(2026, 5, 15, 6, 0, 0);
    const DAY = 24 * 60 * 60 * 1000;
    const slot = (d) => (Date.UTC(2026, 5, 15 + d, 9, 0, 0)) / 1000;

    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); pushSchedule.mockClear(); });
    afterEach(() => { vi.useRealTimers(); });

    const pref = (extra = {}) => ({
        weightreminderpref: [{ recordId: 'weightreminderpref', clientTs: NOW, deleted: false, enabled: true, preferred_reminder_hour: 9, ...extra }],
    });
    const reading = (id, ms, weight) => ({ recordId: id, clientTs: ms, deleted: false, measured_at: new Date(ms).toISOString(), weight });
    const goal = { recordId: 'g1', clientTs: NOW, deleted: false, set_at: new Date(NOW - 3 * DAY).toISOString(), target_weight: 75, target_date: null, start_weight: 82 };
    const weightEntries = async (seed) => (await computeReminderEntries({}, { records: createInMemoryRecordsPort(seed), timeZone: 'UTC' }))
        .filter((e) => e.kind === 'weight');

    it('status defaults the cadence to weekly', async () => {
        const env = loadCloudShimFrontendEnv({ seedRecords: pref() });
        try {
            const status = await env.window.offlineAwareApiCall('/api/weight/reminder/status', 'GET');
            expect(status.cadence).toBe('weekly');
        } finally { env.cleanup(); }
    });

    it('weekly (default) is unchanged: fires only once the last reading is a week old', async () => {
        const entries = await weightEntries({ ...pref(), weight: [reading('w1', NOW - 2 * DAY, 80)] });
        expect(entries.map((e) => e.fireAtUnix)).toEqual([slot(5), slot(6)]);
        expect(entries[0].text).toContain('about a week');
    });

    it('daily: one slot per local day, satisfied by any reading that day', async () => {
        const none = await weightEntries(pref({ cadence: 'daily' }));
        expect(none.map((e) => e.fireAtUnix)).toEqual([0, 1, 2, 3, 4, 5, 6].map(slot));
        expect(none[0].text).not.toContain('about a week');

        // A reading earlier today (05:00, before the slot) satisfies today only.
        const today = await weightEntries({ ...pref({ cadence: 'daily' }), weight: [reading('w1', NOW - 60 * 60 * 1000, 80)] });
        expect(today.map((e) => e.fireAtUnix)).toEqual([1, 2, 3, 4, 5, 6].map(slot));

        // Yesterday's reading does not satisfy today's daily slot.
        const yday = await weightEntries({ ...pref({ cadence: 'daily' }), weight: [reading('w1', NOW - DAY, 80)] });
        expect(yday[0].fireAtUnix).toBe(slot(0));
    });

    it('daily slots stay muted by snooze / don\'t-bug', async () => {
        const entries = await weightEntries(pref({ cadence: 'daily', dont_remind_until: NOW + DAY + 4 * 60 * 60 * 1000 }));
        expect(entries.map((e) => e.fireAtUnix)).toEqual([2, 3, 4, 5, 6].map(slot));
    });

    it('carries the goal (trend/latest + to-go) on pushText only; text and genericText stay goal-free', async () => {
        const seed = { ...pref({ cadence: 'daily' }), weight: [reading('w1', NOW - 2 * DAY, 80), reading('w2', NOW - DAY, 79)], weightgoal: [goal] };
        const entries = await weightEntries(seed);
        expect(entries.length).toBeGreaterThan(0);
        for (const e of entries) {
            // Two weigh-in days < the trend floor: the latest READING, labeled so.
            expect(e.pushText).toBe('\u{2696}\u{FE0F} Weigh in — latest 79.0 kg, 4.0 to go');
            expect(e.text).not.toMatch(/79|to go/);
            expect(e.genericText).not.toMatch(/79|to go/);
        }
    });

    it('converts the goal text to the user\'s lb preference', async () => {
        const entries = await weightEntries({
            ...pref(), weight: [reading('w1', NOW - 8 * DAY, 79)], weightgoal: [goal],
            weightunitpref: [{ recordId: 'weight-unit', clientTs: NOW, deleted: false, unit: 'lb' }],
        });
        expect(entries[0].pushText).toBe('\u{2696}\u{FE0F} Weigh in — latest 174.2 lb, 8.8 to go');
    });

    it('a preliminary reading already past the target reads "at your goal", never "to go"', async () => {
        const entries = await weightEntries({ ...pref(), weight: [reading('w1', NOW - 8 * DAY, 74.4)], weightgoal: [goal] });
        expect(entries[0].pushText).toBe('\u{2696}\u{FE0F} Weigh in \u2014 latest 74.4 kg, at your goal');
    });

    it('no goal, or gamification off → no pushText (goal-free body)', async () => {
        const noGoal = await weightEntries({ ...pref(), weight: [reading('w1', NOW - 8 * DAY, 79)] });
        expect(noGoal[0].pushText).toBeUndefined();

        const off = await weightEntries({
            ...pref(), weight: [reading('w1', NOW - 8 * DAY, 79)], weightgoal: [goal],
            features: [{ recordId: 'features', clientTs: NOW, deleted: false, flags: { gamification: false } }],
        });
        expect(off[0].pushText).toBeUndefined();
    });

    it('a goal-text failure is isolated: the weigh-in still fires with the goal-free body', async () => {
        const records = createInMemoryRecordsPort({ ...pref(), weight: [reading('w1', NOW - 8 * DAY, 79)], weightgoal: [goal] });
        const list = records.list.bind(records);
        records.list = async (type) => { if (type === 'weightunitpref') throw new Error('boom'); return list(type); };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const entries = (await computeReminderEntries({}, { records, timeZone: 'UTC' })).filter((e) => e.kind === 'weight');
        expect(entries[0].fireAtUnix).toBe(slot(0));
        expect(entries[0].pushText).toBeUndefined();
        console.error.mockRestore();
    });

    it('a goal edit (POST /api/weight/goal) schedules a recompute+push', async () => {
        const env = loadCloudShimFrontendEnv({ seedRecords: pref() });
        try {
            await env.window.offlineAwareApiCall('/api/weight/goal', 'POST', { target_weight: 72.5 });
            await vi.advanceTimersByTimeAsync(2100);
            expect(pushSchedule).toHaveBeenCalled();
        } finally { env.cleanup(); }
    });

    it('a weight-unit change schedules a recompute+push (the goal text is unit-aware)', async () => {
        const env = loadCloudShimFrontendEnv({ seedRecords: pref() });
        try {
            await env.window.offlineAwareApiCall('/api/settings/weight-unit', 'PATCH', { unit: 'lb' });
            await vi.advanceTimersByTimeAsync(2100);
            expect(pushSchedule).toHaveBeenCalled();
        } finally { env.cleanup(); }
    });
});

// med-g00w — a bot vault import keeps the mute instants as RFC3339 strings;
// read as NaN they muted every BP / weight slot forever.
describe('cloud shim horizon — string mute instants from a bot vault (med-g00w)', () => {
    // Mon Jun 15 2026, 06:00 UTC; BP fires 20:00 UTC, weight 09:00 UTC.
    const NOW = Date.UTC(2026, 5, 15, 6, 0, 0);
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
    afterEach(() => { vi.useRealTimers(); });

    const prefs = (mute) => ({
        bpreminderpref: [{ recordId: 'bpreminderpref', clientTs: NOW, deleted: false, enabled: true, preferred_reminder_hour: 20, snoozed_until: null, dont_remind_until: null, ...mute }],
        weightreminderpref: [{ recordId: 'weightreminderpref', clientTs: NOW, deleted: false, enabled: true, preferred_reminder_hour: 9, snoozed_until: null, dont_remind_until: null, ...mute }],
    });
    const fires = async (records, kind) => (await computeReminderEntries({}, { records, timeZone: 'UTC' }))
        .filter((e) => e.kind === kind).map((e) => e.fireAtUnix * 1000);

    it('a past, garbage or null mute string leaves bp and weight firing', async () => {
        for (const mute of [
            { snoozed_until: '2026-06-01T10:00:00Z' },
            { dont_remind_until: '2026-06-01T10:00:00+02:00' },
            { snoozed_until: 'not a date', dont_remind_until: '' },
            { snoozed_until: null, dont_remind_until: null },
        ]) {
            const records = createInMemoryRecordsPort(prefs(mute));
            expect((await fires(records, 'bp'))[0]).toBe(Date.UTC(2026, 5, 15, 20));
            expect((await fires(records, 'weight')).length).toBeGreaterThan(0);
        }
    });

    it('a future mute string mutes exactly until that instant', async () => {
        // 23:00 at +02:00 = 21:00Z on Jun 16: mutes the 15th and 16th BP slots.
        const records = createInMemoryRecordsPort(prefs({ dont_remind_until: '2026-06-16T23:00:00+02:00' }));
        expect((await fires(records, 'bp'))[0]).toBe(Date.UTC(2026, 5, 17, 20));
        const weight = await fires(records, 'weight');
        expect(weight.length).toBeGreaterThan(0);
        expect(Math.min(...weight)).toBeGreaterThan(Date.UTC(2026, 5, 16, 21));
    });

    it('a bot vault imports to firing reminders, and a toggle stores numbers', async () => {
        const file = recordsToVault([], { now: NOW });
        file.data.settings.bp_reminder = { enabled: true, preferred_reminder_hour: 20, snoozed_until: '2026-06-01T10:00:00Z', dont_remind_until: null };
        file.data.settings.weight_reminder = { enabled: true, preferred_reminder_hour: 9, snoozed_until: null, dont_remind_until: '2026-06-02T10:00:00Z' };
        const seed = {};
        for (const r of vaultToRecords(file, { now: NOW })) (seed[r.recordType] ||= []).push(r);
        const env = loadCloudShimFrontendEnv({ seedRecords: seed });
        try {
            expect((await fires(env.records, 'bp')).length).toBeGreaterThan(0);
            expect((await fires(env.records, 'weight')).length).toBeGreaterThan(0);

            await env.window.offlineAwareApiCall('/api/bp/reminder/toggle', 'POST', { enabled: true });
            const [stored] = await env.records.list('bpreminderpref');
            expect(stored.snoozed_until).toBe(Date.parse('2026-06-01T10:00:00Z'));
            expect(stored.dont_remind_until).toBe(0);
        } finally { env.cleanup(); }
    });

    it('a cloud vault with a numeric future mute round-trips as RFC3339 and still mutes', async () => {
        const until = Date.UTC(2026, 5, 16, 21);
        const src = prefs({ snoozed_until: until, dont_remind_until: 0 });
        const file = recordsToVault([
            { recordType: 'bpreminderpref', ...src.bpreminderpref[0] },
            { recordType: 'weightreminderpref', ...src.weightreminderpref[0] },
        ], { now: NOW });
        expect(file.data.settings.bp_reminder).toMatchObject({ snoozed_until: '2026-06-16T21:00:00Z', dont_remind_until: null });
        const seed = {};
        for (const r of vaultToRecords(file, { now: NOW })) (seed[r.recordType] ||= []).push(r);
        const records = createInMemoryRecordsPort(seed);
        expect((await fires(records, 'bp'))[0]).toBe(Date.UTC(2026, 5, 17, 20));
    });
});

// bd med-1vy5.5 — end-to-end over the tracker routes: logging to target drops
// today's tracker reminder, and the write schedules a recompute+push.
describe('cloud shim horizon — tracker reminders (med-1vy5.5)', () => {
    // Tue Jul 7 2026, 10:00 UTC; the tracker reminds at 20:00 UTC.
    const NOW = Date.UTC(2026, 6, 7, 10, 0, 0);
    const TODAY_SLOT = Date.UTC(2026, 6, 7, 20, 0, 0) / 1000;
    let env;
    beforeEach(() => {
        vi.useFakeTimers(); vi.setSystemTime(NOW); pushSchedule.mockClear();
        env = loadCloudShimFrontendEnv({ wrapApiCallDirect: true, timeZone: 'UTC' });
    });
    afterEach(() => { env.cleanup(); env = null; vi.useRealTimers(); });

    const trackerSlots = async () => (
        await computeReminderEntries({}, { records: env.records, timeZone: 'UTC' })
    ).filter((e) => e.kind === 'tracker').map((e) => e.fireAtUnix);

    it('fires until the day target is logged, and the log re-pushes the horizon', async () => {
        const { window } = env;
        const t = await window.apiCall('/api/trackers', 'POST', {
            name: 'Stretch', kind: 'count', target: { op: 'atLeast', value: 2, period: 'day' }, reminder: { time: '20:00' },
        });
        expect(await trackerSlots()).toContain(TODAY_SLOT);
        await vi.advanceTimersByTimeAsync(2100);
        pushSchedule.mockClear();

        await window.apiCall(`/api/trackers/${t.id}/log`, 'POST', { amount: 2 });
        expect(await trackerSlots()).not.toContain(TODAY_SLOT);
        await vi.advanceTimersByTimeAsync(2100);
        expect(pushSchedule).toHaveBeenCalled();
    });

    // med-s93c: Trackers switched off → no tracker slots (a hidden feature
    // must not push); the flip itself re-pushes, and on brings them back.
    it('the trackers switch gates the tracker slots and re-pushes on each flip', async () => {
        const { window } = env;
        await window.apiCall('/api/trackers', 'POST', {
            name: 'Stretch', kind: 'count', target: { op: 'atLeast', value: 2, period: 'day' }, reminder: { time: '20:00' },
        });
        await vi.advanceTimersByTimeAsync(2100);
        pushSchedule.mockClear();

        await window.apiCall('/api/settings/features/trackers', 'POST', { enabled: false });
        expect(await trackerSlots()).toEqual([]);
        await vi.advanceTimersByTimeAsync(2100);
        expect(pushSchedule).toHaveBeenCalled();

        await window.apiCall('/api/settings/features/trackers', 'POST', { enabled: true });
        expect(await trackerSlots()).toContain(TODAY_SLOT);
    });
});
