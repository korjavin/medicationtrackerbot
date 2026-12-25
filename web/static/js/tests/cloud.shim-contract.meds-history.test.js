// Plan 2026-07-05 cloud-c2b, Task 8 — shim-mode contract run of the intake
// state machine (web/domain/medintake.js) and the reminder-horizon
// compute-and-upload loop (web/domain/reminders.js + web/cloud/js/
// reminders.js). Drives the real /api/medications/* + /api/intakes/update
// contract through window.apiCall, which routes to the cloud shim
// (web/cloud/js/apishim.js) instead of the network — same pattern as
// cloud.shim-contract.bp.test.js. This suite asserts the domain contract
// (statuses, inventory side effects, idempotency), not the DOM/optimistic-
// cache wiring already covered by the unshimmed features.meds.test.js.
import {
    afterEach, beforeEach, describe, expect, it, onTestFinished, vi
} from 'vitest';
import { loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';
import { setPageClock } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { createApiRouter } from '../../../cloud/js/apishim.js';

vi.mock('../../../cloud/js/push.js', () => ({ pushSchedule: vi.fn() }));
// eslint-disable-next-line import/first
import { pushSchedule } from '../../../cloud/js/push.js';
// eslint-disable-next-line import/first
import { computeReminderEntries, localNotificationItems } from '../../../cloud/js/reminders.js';
// eslint-disable-next-line import/first
import { TRIALCONSENT_VERSIONS } from '../../../domain/settings.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function seedMedication(overrides = {}) {
    return {
        recordId: 1,
        clientTs: Date.now(),
        deleted: false,
        name: 'Metformin',
        dosage: '500mg',
        schedule: JSON.stringify({ type: 'as_needed' }),
        archived: false,
        supplement: false,
        start_date: null,
        end_date: null,
        rxcui: '',
        normalized_name: '',
        inventory_count: 5,
        tz_shift_policy: 'flexible',
        created_at: new Date().toISOString(),
        ...overrides
    };
}

function seedIntake(overrides = {}) {
    return {
        recordId: `intake-${Math.random()}`,
        clientTs: Date.now(),
        deleted: false,
        medication_id: 1,
        scheduled_at: new Date().toISOString(),
        taken_at: null,
        status: 'PENDING',
        snoozed_until: null,
        source: 'schedule',
        ...overrides
    };
}

describe('cloud shim contract — intake state machine (web/domain/medintake.js)', () => {
    let env;

    afterEach(() => {
        if (env) env.cleanup();
        env = null;
    });

    it('confirm-schedule (by intake_id) flips PENDING to TAKEN and decrements inventory once, idempotently', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1 })]
            }
        });
        const { window } = env;

        const res = await window.apiCall('/api/medications/confirm-schedule', 'POST', { intake_ids: ['intake-1'] });
        expect(res).toEqual({ status: 'confirmed' });

        let meds = await window.apiCall('/api/medications');
        expect(meds[0].inventory_count).toBe(4);

        let history = await window.apiCall('/api/history?days=0');
        expect(history[0].status).toBe('TAKEN');

        // Idempotency guard: re-confirming an already-TAKEN intake must not
        // double-decrement inventory (the "already confirmed" skip-the-decrement path).
        const res2 = await window.apiCall('/api/medications/confirm-schedule', 'POST', { intake_ids: ['intake-1'] });
        expect(res2).toEqual({ status: 'confirmed', unchanged: 1 });

        meds = await window.apiCall('/api/medications');
        expect(meds[0].inventory_count).toBe(4);
    });

    it('confirm-schedule records the take sheet\'s taken_at when given (med-xso6.19)', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1 })]
            }
        });
        const { window } = env;
        const takenAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();

        await window.apiCall('/api/medications/confirm-schedule', 'POST', { intake_ids: ['intake-1'], taken_at: takenAt });

        const history = await window.apiCall('/api/history?days=0');
        expect(history[0].status).toBe('TAKEN');
        expect(Date.parse(history[0].taken_at)).toBe(Date.parse(takenAt));
    });

    it('confirm-schedule with scheduled_at tells the relay to cancel that slot re-fire (med-eas.74)', async () => {
        // A dose confirmed in the app never taps Telegram, so the shim best-effort
        // POSTs /api/telegram/cancel-refire so the relay's server-owned nag chain
        // stops for the slot. Fire-and-forget on the global fetch.
        const slotIso = new Date(Date.UTC(2026, 6, 7, 8, 0, 0)).toISOString();
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ recordId: 1, inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1, scheduled_at: slotIso })]
            }
        });
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        try {
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slotIso, medication_ids: [1] });
            const slotUnix = Math.floor(Date.parse(slotIso) / 1000);
            expect(fetchMock).toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ callback: `s:${slotUnix}` })
            }));
        } finally {
            delete globalThis.fetch;
        }
    });

    it('confirm-schedule of a SUBSET of a shared slot leaves the re-fire alive for the still-pending med (med-eas.74)', async () => {
        // Two meds due at the same instant; the user confirms only one. The
        // relay re-fire is keyed slot-wide ("s:<slotUnix>"), so cancelling it
        // would silence the reminder for the med still PENDING at that slot.
        const slotIso = new Date(Date.UTC(2026, 6, 7, 8, 0, 0)).toISOString();
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [
                    seedMedication({ recordId: 1, inventory_count: 5 }),
                    seedMedication({ recordId: 2, name: 'Aspirin', inventory_count: 5 })
                ],
                intake: [
                    seedIntake({ recordId: 'intake-1', medication_id: 1, scheduled_at: slotIso }),
                    seedIntake({ recordId: 'intake-2', medication_id: 2, scheduled_at: slotIso })
                ]
            }
        });
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        try {
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slotIso, medication_ids: [1] });
            expect(fetchMock).not.toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.anything());
            // ...but narrows it to med 2 at its own fire time (bd med-lmd6);
            // with no Telegram channel (the default) no text is sent.
            const slotUnixA = Math.floor(Date.parse(slotIso) / 1000);
            expect(fetchMock).toHaveBeenCalledWith('/api/telegram/rearm-refire', expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ callback: `s:${slotUnixA}`, med_ids: '2', keep_fire_at: true })
            }));

            // Confirming BOTH meds for the slot leaves nothing PENDING, so the
            // slot re-fire is cancelled.
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slotIso, medication_ids: [1, 2] });
            const slotUnix = Math.floor(Date.parse(slotIso) / 1000);
            expect(fetchMock).toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ callback: `s:${slotUnix}` })
            }));
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-lmd6: an in-app partial take/skip narrows the relay's re-fire to
    // the doses still due — with their names only at detailed verbosity — and
    // the last one cancels it.
    // A webpush-only user's verbosity is their lock-screen choice: no Telegram
    // channel, so no text (no names) is uploaded at all.
    const fiveDoseEnv = (slotIso, delivery, verbosity, { medRemindersOff = false } = {}) => {
        const ids = [1, 2, 3, 4, 5];
        return loadCloudShimFrontendEnv({
            seedRecords: {
                medication: ids.map((id) => seedMedication({ recordId: id, name: `Med${id}` })),
                intake: ids.map((id) => seedIntake({ recordId: `intake-${id}`, medication_id: id, scheduled_at: slotIso })),
                reminderdeliverypref: [{ recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery, verbosity }],
                ...(medRemindersOff ? { medreminderpref: [{ recordId: 'medreminderpref', clientTs: 1, deleted: false, enabled: false }] } : {})
            }
        });
    };
    const TEXT = { detailed: '\u{1F48A} Time to take: Med5', generic: '\u{1F48A} Medication time' };
    it.each([
        ['take', 'telegram', 'detailed'], ['take', 'both', 'generic'], ['skip', 'telegram', 'detailed'], ['skip', 'telegram', 'generic'],
        ['confirm-schedule', 'telegram', 'detailed'], ['take', 'webpush', 'detailed']
    ])('%s of 4 of 5 slot doses narrows the re-fire to the 5th (%s, %s), then the 5th cancels it', async (action, delivery, verbosity) => {
        const slotMs = Math.floor((Date.now() - 30 * 60 * 1000) / 60000) * 60000;
        const slotIso = new Date(slotMs).toISOString();
        env = fiveDoseEnv(slotIso, delivery, verbosity);
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        const act = (medIds) => (action === 'confirm-schedule'
            ? window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slotIso, medication_ids: medIds })
            : window.apiCall('/api/doses/act', 'POST', { action, occ_ids: medIds.map((id) => `intake-${id}`) }));
        try {
            await act([1, 2, 3, 4]);
            await vi.waitFor(() => expect(refire('rearm-refire')).toEqual([{
                callback: `s:${slotMs / 1000}`, med_ids: '5', keep_fire_at: true,
                ...(delivery === 'webpush' ? {} : { text: TEXT[verbosity] })
            }]));
            expect(refire('cancel-refire')).toEqual([]);

            await act([5]);
            await vi.waitFor(() => expect(refire('cancel-refire')).toEqual([
                expect.objectContaining({ callback: `s:${slotMs / 1000}` })
            ]));
            expect(refire('rearm-refire')).toHaveLength(1);
        } finally {
            delete globalThis.fetch;
        }
    });

    // An undo re-opens a dose: the chain an earlier take narrowed re-widens to
    // name it again, or a Confirm on the narrowed re-fire would end the chain
    // with the undone dose still due.
    it('undo after a partial take re-widens the re-fire to the re-opened dose', async () => {
        const slotMs = Math.floor((Date.now() - 30 * 60 * 1000) / 60000) * 60000;
        env = fiveDoseEnv(new Date(slotMs).toISOString(), 'telegram', 'generic');
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        try {
            await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: ['intake-1', 'intake-2', 'intake-3', 'intake-4'] });
            await vi.waitFor(() => expect(refire('rearm-refire')).toHaveLength(1));
            await window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: ['intake-1'] });
            await vi.waitFor(() => expect(refire('rearm-refire')).toHaveLength(2));
            const last = refire('rearm-refire')[1];
            expect(last.med_ids.split(',').sort()).toEqual(['1', '5']);
            expect(last).toEqual(expect.objectContaining({ callback: `s:${slotMs / 1000}`, keep_fire_at: true, text: TEXT.generic }));
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-inf4.14: a full take ended the chain, so the undo asks the relay
    // to restart it (ensure) — only under a Telegram channel, since the relay's
    // re-fire row is a Telegram message. Take/skip/snooze bodies never carry it
    // (pinned exactly above and in the snooze tests).
    it.each([['telegram', true], ['both', true], ['webpush', false]])(
        'undo after a full take restarts the re-fire with ensure (%s)', async (delivery, ensure) => {
            const slotMs = Math.floor((Date.now() - 30 * 60 * 1000) / 60000) * 60000;
            env = fiveDoseEnv(new Date(slotMs).toISOString(), delivery, 'generic');
            const { window } = env;
            // Relay stub: POST /api/telegram/{cancel,rearm}-refire answer 204 with
            // no body (internal/cloudserver/telegram.go CancelRefire / RearmRefire);
            // the client fires and forgets, so only the request bodies matter.
            const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
            globalThis.fetch = fetchMock;
            const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
                .map(([, init]) => JSON.parse(init.body));
            try {
                await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [1, 2, 3, 4, 5].map((id) => `intake-${id}`) });
                await vi.waitFor(() => expect(refire('cancel-refire')).toHaveLength(1));
                expect(refire('rearm-refire')).toEqual([]);
                await window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: ['intake-3'] });
                await vi.waitFor(() => expect(refire('rearm-refire')).toEqual([{
                    callback: `s:${slotMs / 1000}`, med_ids: '3', keep_fire_at: true,
                    ...(ensure ? { ensure: true, text: TEXT.generic } : {})
                }]));
            } finally {
                delete globalThis.fetch;
            }
        });

    // Breakage P2-1 / P3-1: med reminders off, or the undone dose's med
    // archived, means the schedule never nags for it, so the undo must not
    // start a relay chain either.
    it.each([
        ['med reminders are off', { medRemindersOff: true }, '3'],
        ['the undone dose\'s med is archived', { archived: true }, null],
    ])('undo after a full take sends no ensure when %s', async (_label, opts, rearmIds) => {
        const slotMs = Math.floor((Date.now() - 30 * 60 * 1000) / 60000) * 60000;
        env = fiveDoseEnv(new Date(slotMs).toISOString(), 'telegram', 'generic', opts);
        const { window } = env;
        // Relay stub: POST /api/telegram/{cancel,rearm}-refire answer 204 with
        // no body (internal/cloudserver/telegram.go CancelRefire / RearmRefire).
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        try {
            await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [1, 2, 3, 4, 5].map((id) => `intake-${id}`) });
            await vi.waitFor(() => expect(refire('cancel-refire')).toHaveLength(1));
            if (opts.archived) {
                await window.apiCall('/api/medications/3', 'POST', { ...(await window.apiCall('/api/medications')).find((m) => m.id === 3), archived: true });
            }
            await window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: ['intake-3'] });
            if (rearmIds) {
                // Still due in the app: the pending chain (if any) is retargeted, never created.
                await vi.waitFor(() => expect(refire('rearm-refire')).toEqual([{
                    callback: `s:${slotMs / 1000}`, med_ids: rearmIds, keep_fire_at: true, text: TEXT.generic
                }]));
            } else {
                // An archived med's dose is not due for the relay: the slot is cancelled again.
                await vi.waitFor(() => expect(refire('cancel-refire')).toHaveLength(2));
                expect(refire('rearm-refire')).toEqual([]);
            }
        } finally {
            delete globalThis.fetch;
        }
    });

    // The take's cancel is still in flight (a slow relay) when the user hits
    // Undo: as on master, each refire post is fire-and-forget. The undo's
    // rearm goes out at once and is never re-sent. Known limit: a cancel that
    // reaches the relay after it still ends the chain (relay-side ordering is
    // a follow-up).
    it('undo while the take\'s cancel-refire is still in flight posts its rearm once, with no re-send', async () => {
        const slotMs = Math.floor((Date.now() - 30 * 60 * 1000) / 60000) * 60000;
        env = fiveDoseEnv(new Date(slotMs).toISOString(), 'telegram', 'generic');
        const { window } = env;
        // Relay stub: both refire endpoints answer 204 with no body
        // (internal/cloudserver/telegram.go CancelRefire / RearmRefire); the
        // cancel's answer is held until the test releases it.
        let releaseCancel;
        const fetchMock = vi.fn((url) => (url === '/api/telegram/cancel-refire'
            ? new Promise((resolve) => { releaseCancel = () => resolve({ ok: true, status: 204 }); })
            : Promise.resolve({ ok: true, status: 204 })));
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        try {
            await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [1, 2, 3, 4, 5].map((id) => `intake-${id}`) });
            await vi.waitFor(() => expect(refire('cancel-refire')).toHaveLength(1));
            await window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: ['intake-3'] });
            const rearm = { callback: `s:${slotMs / 1000}`, med_ids: '3', keep_fire_at: true, ensure: true, text: TEXT.generic };
            await vi.waitFor(() => expect(refire('rearm-refire')).toEqual([rearm]));
            releaseCancel();
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(refire('rearm-refire')).toEqual([rearm]);
            expect(refire('cancel-refire')).toHaveLength(1);
        } finally {
            if (releaseCancel) releaseCancel();
            delete globalThis.fetch;
        }
    });

    // bd med-acmu (from med-dmd9's breakage review): an early take of one dose
    // in a shared slot leaves its mate upcoming, not due. A cancel there would
    // end the slot's reminder for the mate (the relay deletes a client row
    // within 120 s of its slot), so none is posted while the slot still holds
    // an open dose; the schedule upload names the rest.
    it('an early take of one of two slot doses posts no cancel-refire; taking the other does', async () => {
        const slotMs = Math.ceil((Date.now() + 60 * 1000) / 60000) * 60000;
        const hhmm = new Date(slotMs).toISOString().slice(11, 16);
        env = loadCloudShimFrontendEnv({
            timeZone: 'UTC',
            seedRecords: {
                medication: [1, 2].map((id) => seedMedication({
                    recordId: id, name: `Med${id}`, schedule: JSON.stringify({ type: 'daily', times: [hhmm] }), created_at: new Date(slotMs - DAY_MS).toISOString()
                })),
                reminderdeliverypref: [{ recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery: 'telegram', verbosity: 'generic' }]
            }
        });
        const { window } = env;
        // Relay stub: both refire endpoints answer 204 with no body
        // (internal/cloudserver/telegram.go CancelRefire / RearmRefire).
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        try {
            const take = (medIds) => window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: new Date(slotMs).toISOString(), medication_ids: medIds });
            await take([1]);
            expect((await env.records.list('intake')).map((i) => [i.medication_id, i.status])).toEqual([[1, 'TAKEN']]);
            expect(refire('cancel-refire')).toEqual([]);
            expect(refire('rearm-refire')).toEqual([]);

            await take([2]);
            await vi.waitFor(() => expect(refire('cancel-refire')).toEqual([{ callback: `s:${slotMs / 1000}` }]));
        } finally {
            delete globalThis.fetch;
        }
    });

    it('confirm-schedule of an upcoming, not-yet-materialized slot records it TAKEN once (Meds "Take N", med-xso6.18)', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({
                    recordId: 1,
                    inventory_count: 5,
                    schedule: JSON.stringify({ type: 'daily', times: ['00:00', '06:00', '12:00', '18:00'] })
                })]
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const upcoming = await window.apiCall('/api/medications/upcoming?days=1');
            const next = upcoming.find((d) => Date.parse(d.scheduled_at) > Date.now() + 60 * 1000);
            expect(next).toBeTruthy();
            const slot = next.scheduled_at;

            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slot, medication_ids: [1] });
            let meds = await window.apiCall('/api/medications');
            expect(meds[0].inventory_count).toBe(4);
            const after = await window.apiCall('/api/medications/upcoming?days=1');
            expect(after.some((d) => d.scheduled_at === slot)).toBe(false);

            // Re-confirming the now-TAKEN slot changes nothing.
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slot, medication_ids: [1] });
            meds = await window.apiCall('/api/medications');
            expect(meds[0].inventory_count).toBe(4);

            // An instant that is no real slot is never invented.
            const bogus = new Date(Date.parse(slot) + 7 * 60 * 1000).toISOString();
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: bogus, medication_ids: [1] });
            meds = await window.apiCall('/api/medications');
            expect(meds[0].inventory_count).toBe(4);
        } finally {
            delete globalThis.fetch;
        }
    });

    it('taking an upcoming shared slot one med at a time is additive (never reverts the earlier one)', async () => {
        const schedule = JSON.stringify({ type: 'daily', times: ['00:00', '06:00', '12:00', '18:00'] });
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [
                    seedMedication({ recordId: 1, inventory_count: 5, schedule }),
                    seedMedication({ recordId: 2, name: 'Aspirin', inventory_count: 5, schedule })
                ]
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const upcoming = await window.apiCall('/api/medications/upcoming?days=1');
            const slot = upcoming.find((d) => Date.parse(d.scheduled_at) > Date.now() + 60 * 1000).scheduled_at;

            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slot, medication_ids: [1] });
            // Med 1 left the forecast, so the bucket now offers only med 2.
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slot, medication_ids: [2] });

            const meds = await window.apiCall('/api/medications');
            const count = (id) => meds.find((m) => String(m.id) === String(id)).inventory_count;
            expect(count(1)).toBe(4);
            expect(count(2)).toBe(4);
            const after = await window.apiCall('/api/medications/upcoming?days=1');
            expect(after.some((d) => d.scheduled_at === slot)).toBe(false);
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-9d1a — a reminder tap carries ids + slot only (no intake ids), and
    // the slot is already past. Its confirm must be ADDITIVE: the sheet lists
    // only the reminder's meds, so a slot-mate taken before the tap is absent
    // without having been unchecked and must never revert to PENDING.
    const waitFor = async (pred) => {
        for (let i = 0; i < 100 && !(await pred()); i++) await new Promise((r) => setTimeout(r, 20));
    };
    const reminderTapEnv = (statusB, statusA = 'PENDING') => {
        const slotIso = new Date(Math.floor((Date.now() - HOUR_MS) / 60000) * 60000).toISOString();
        env = loadCloudShimFrontendEnv({
            url: `https://acct.example.test/?action=medication_confirm&ids=1%2C2&scheduled=${encodeURIComponent(slotIso)}`,
            seedRecords: {
                medication: [
                    seedMedication({ recordId: 1, name: 'Metformin', inventory_count: 5 }),
                    seedMedication({ recordId: 2, name: 'Aspirin', inventory_count: 5 })
                ],
                intake: [
                    seedIntake({ recordId: 'intake-a', medication_id: 1, scheduled_at: slotIso, status: statusA, taken_at: statusA === 'TAKEN' ? slotIso : null }),
                    seedIntake({ recordId: 'intake-b', medication_id: 2, scheduled_at: slotIso, status: statusB, taken_at: statusB === 'TAKEN' ? slotIso : null })
                ]
            }
        });
        return slotIso;
    };
    const stateOf = async (window) => {
        const meds = await window.apiCall('/api/medications');
        const history = await window.apiCall('/api/history?days=2');
        const status = (medId) => history.find((h) => h.medication_id === medId).status;
        const stock = (medId) => meds.find((m) => String(m.id) === String(medId)).inventory_count;
        return { a: status(1), b: status(2), stockA: stock(1), stockB: stock(2) };
    };

    it('a reminder-tap confirm takes the pending dose and never reverts a TAKEN slot-mate', async () => {
        reminderTapEnv('TAKEN');
        const { window, document } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            window.handleDeepLinks();
            const list = document.getElementById('med-confirm-list');
            await waitFor(() => list.querySelectorAll('.med-confirm-check').length > 0);

            // Only the still-due med is offered.
            expect([...list.querySelectorAll('.med-confirm-check')].map((c) => c.textContent)).toEqual([expect.stringContaining('Metformin')]);

            // The post-confirm repaint (loadMeds / loadHistory) would outlive
            // the env teardown; the state below is read from the shim directly.
            const refresh = vi.spyOn(window, 'refreshMedsAfterMutation').mockImplementation(() => {});
            document.getElementById('med-confirm-action-btn').dispatchEvent(new window.Event('click', { bubbles: true }));
            await waitFor(() => refresh.mock.calls.length > 0);

            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 4, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('a reminder-tap Skip records SKIPPED on the stored PENDING row without touching stock', async () => {
        reminderTapEnv('TAKEN');
        const { window, document } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            window.handleDeepLinks();
            const list = document.getElementById('med-confirm-list');
            await waitFor(() => list.querySelectorAll('.med-confirm-check').length > 0);
            const refresh = vi.spyOn(window, 'refreshMedsAfterMutation').mockImplementation(() => {});
            document.getElementById('med-confirm-skip-btn').dispatchEvent(new window.Event('click', { bubbles: true }));
            await waitFor(() => refresh.mock.calls.length > 0);

            expect(await stateOf(window)).toEqual({ a: 'SKIPPED', b: 'TAKEN', stockA: 5, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('with nothing selected, Skip and Take toast "Select a dose first", write nothing and keep the sheet open', async () => {
        reminderTapEnv('TAKEN');
        const { window, document } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            window.handleDeepLinks();
            const list = document.getElementById('med-confirm-list');
            await waitFor(() => list.querySelectorAll('.med-confirm-check').length > 0);
            list.querySelectorAll('.med-confirm-check').forEach((c) => c.setAttribute('aria-pressed', 'false'));
            const toast = vi.spyOn(window, 'safeToast').mockImplementation(() => {});

            for (const id of ['med-confirm-skip-btn', 'med-confirm-action-btn']) {
                toast.mockClear();
                document.getElementById(id).dispatchEvent(new window.Event('click', { bubbles: true }));
                await waitFor(() => toast.mock.calls.length > 0);
                expect(toast).toHaveBeenCalledWith('Select a dose first', 'info');
                expect(document.getElementById('med-confirm-modal').classList.contains('hidden')).toBe(false);
            }
            expect(await stateOf(window)).toEqual({ a: 'PENDING', b: 'TAKEN', stockA: 5, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('a reminder tap for a slot already fully logged says so, offers no Take and changes nothing', async () => {
        reminderTapEnv('TAKEN', 'TAKEN');
        const { window, document } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const modal = vi.spyOn(window, 'showMedicationConfirmModal');
            const note = document.getElementById('med-confirm-note');

            window.handleDeepLinks();
            await waitFor(() => note.textContent);

            expect(note.textContent).toMatch(/^All doses for this reminder are already logged:Metformin · taken .+Aspirin · taken /);
            expect(modal).not.toHaveBeenCalled();
            expect(document.querySelectorAll('#med-confirm-list .med-confirm-check').length).toBe(0);
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 5, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-4tkg — a dose answered between its time and the relay's next tick
    // still gets its push once. Neither opening the app nor tapping that push
    // logs the dose again or turns a Skip into Taken; only the person does.
    it.each([
        ['take', 'TAKEN', 4],
        ['skip', 'SKIPPED', 5],
    ])('a late push for a dose already answered with %s adds no entry and takes no stock', async (action, status, stock) => {
        const slotIso = reminderTapEnv('PENDING');
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const act = (body) => window.apiCall('/api/doses/act', 'POST', body);
        const doseA = async () => {
            const { a, stockA } = await stateOf(window);
            const rows = (await env.records.list('intake')).filter((i) => i.medication_id === 1 && !i.deleted);
            return { a, stockA, entries: rows.length };
        };
        try {
            await act({ action, occ_ids: ['intake-a', 'intake-b'] });
            const answered = { a: status, stockA: stock, entries: 1 };
            // Opening the app instead of tapping: it only reads the slot.
            await window.apiCall(`/api/doses?at=${encodeURIComponent(slotIso)}`);
            expect(await doseA()).toEqual(answered);

            const modal = vi.spyOn(window, 'showMedicationConfirmModal');
            const note = window.document.getElementById('med-confirm-note');
            window.handleDeepLinks(); // the push's tap target
            await waitFor(() => note.textContent);
            expect(note.textContent).toContain('All doses for this reminder are already logged:');
            expect(modal).not.toHaveBeenCalled();
            expect(await doseA()).toEqual(answered);

            // The person's own Undo and Take after it: still one entry, one decrement.
            await act({ action: 'undo', occ_ids: ['intake-a'] });
            await act({ action: 'take', occ_ids: ['intake-a'] });
            expect(await doseA()).toEqual({ a: 'TAKEN', stockA: 4, entries: 1 });
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-wi09.4 — a reminder tap resolves exact ids only. Metformin's dose
    // moved 30 min off the reminder's slot (a tz change / schedule edit): the
    // tap must not offer or confirm that neighbour; it lands on the MT6
    // out-of-date note at that med with the reminder's original time.
    it('a reminder tap whose slot drifted opens no sheet, confirms nothing, and lands on MT6', async () => {
        const slotIso = new Date(Math.floor((Date.now() - HOUR_MS) / 60000) * 60000).toISOString();
        const driftedIso = new Date(Date.parse(slotIso) + 30 * 60000).toISOString();
        env = loadCloudShimFrontendEnv({
            url: `https://acct.example.test/?action=medication_confirm&ids=1&scheduled=${encodeURIComponent(slotIso)}`,
            seedRecords: {
                medication: [seedMedication({ recordId: 1, name: 'Metformin', inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-drift', medication_id: 1, scheduled_at: driftedIso, status: 'PENDING' })]
            }
        });
        const { window, document } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const landing = vi.spyOn(window, 'showMedsReminderOutOfDate').mockImplementation(() => {});
            const modal = vi.spyOn(window, 'showMedicationConfirmModal');

            window.handleDeepLinks();
            await waitFor(() => landing.mock.calls.length > 0);

            expect(landing).toHaveBeenCalledWith({ medId: 1, scheduled: slotIso });
            expect(modal).not.toHaveBeenCalled();
            const history = await window.apiCall('/api/history?days=2');
            expect(history.find((h) => h.id === 'intake-drift').status).toBe('PENDING');
            expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(5);
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-wi09.4 (Argus 5031) — a chained lineage A → B → C, 49h end to end
    // (+26h tz move, then +23h schedule edit), on old-client rows stored before
    // the cut. A reminder for A is out of date: the canonical C belongs to its
    // own read, so A is never offered or confirmed.
    it('a reminder tap on a chain-cancelled slot lands on MT6 and confirms nothing', async () => {
        const A = Math.floor((Date.now() - 72 * HOUR_MS) / 60000) * 60;
        const B = A + 26 * 3600;
        const C = B + 23 * 3600;
        const iso = (s) => new Date(s * 1000).toISOString();
        const id = (s) => `intake-1-${s}`;
        const edit = (n, fromS, replacement) => ({
            recordId: `medsched-1-${n}`, clientTs: 1, deleted: false, medication_id: 1, schedule: JSON.stringify({ type: 'as_needed' }), tz_shift_policy: 'flexible', from: iso(fromS),
            boundary: [{ medId: 1, kept: [], cancelled: Object.keys(replacement), replacement }],
        });
        env = loadCloudShimFrontendEnv({
            url: `https://acct.example.test/?action=medication_confirm&ids=1&scheduled=${encodeURIComponent(iso(A))}`,
            seedRecords: {
                medication: [seedMedication({ recordId: 1, name: 'Metformin', inventory_count: 5 })],
                intake: [A, B, C].map((s) => seedIntake({ recordId: id(s), medication_id: 1, scheduled_at: iso(s), status: 'PENDING' })),
                medsched: [edit(1, A - 3600, { [id(A)]: id(B) }), edit(2, A + 3600, { [id(B)]: id(C) })],
                ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date(Date.now() + 86400000).toISOString() }],
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const landing = vi.spyOn(window, 'showMedsReminderOutOfDate').mockImplementation(() => {});
            const modal = vi.spyOn(window, 'showMedicationConfirmModal');

            window.handleDeepLinks();
            await waitFor(() => landing.mock.calls.length > 0);

            expect(landing).toHaveBeenCalledWith({ medId: 1, scheduled: iso(A) });
            expect(modal).not.toHaveBeenCalled();
            expect((await window.apiCall(`/api/doses?at=${encodeURIComponent(iso(C))}`)).map((r) => r.occId)).toEqual([id(C)]);
            expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(5);
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-wi09.21 — act keeps a stored row only through the med-wi09.4 gate.
    // A schedule edit cancelled A for B: A's stored OPEN row is hidden, so an
    // agent's stale id acts on nothing (doses/act and the legacy snooze route),
    // nor does a bare slot id matching a cancelled row stored under another id.
    // Evidence (A3 TAKEN) is never gated; the shown B and an imported -tz_step
    // row still act.
    it('act refuses a stored open row the projection hides and writes nothing; evidence, shown and -tz_step rows act', async () => {
        const A = Math.floor((Date.now() - 72 * HOUR_MS) / 60000) * 60;
        const A2 = A + 3600;
        const A3 = A + 7200;
        const B = A + 26 * 3600;
        const C = B + 3600;
        const T = Math.floor((Date.now() - 2 * HOUR_MS) / 60000) * 60;
        const iso = (s) => new Date(s * 1000).toISOString();
        const id = (s) => `intake-1-${s}`;
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ recordId: 1, name: 'Metformin', inventory_count: 5 })],
                intake: [
                    ...[A, B].map((s) => seedIntake({ recordId: id(s), medication_id: 1, scheduled_at: iso(s), status: 'PENDING' })),
                    seedIntake({ recordId: 'legacy-a2', medication_id: 1, scheduled_at: iso(A2), status: 'PENDING' }),
                    seedIntake({ recordId: id(A3), medication_id: 1, scheduled_at: iso(A3), status: 'TAKEN', taken_at: iso(A3) }),
                    seedIntake({ recordId: `${id(T)}-tz_step`, medication_id: 1, scheduled_at: iso(T), status: 'PENDING', source: 'tz_step' }),
                ],
                medsched: [{
                    recordId: 'medsched-1-1', clientTs: 1, deleted: false, medication_id: 1, schedule: JSON.stringify({ type: 'as_needed' }), tz_shift_policy: 'flexible', from: iso(A - 3600),
                    boundary: [{
                        medId: 1, kept: [], cancelled: [id(A), id(A2), id(A3)], replacement: { [id(A)]: id(B), [id(A2)]: id(B), [id(A3)]: id(C) },
                    }],
                }],
                ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date(Date.now() + DAY_MS).toISOString() }],
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const before = JSON.stringify(await env.records.list('intake'));
            for (const action of ['take', 'skip', 'snooze']) {
                expect(await window.apiCall('/api/doses/act', 'POST', { action, occ_ids: [id(A)] }))
                    .toMatchObject({ updated: 0, failed: 1, failures: [{ id: id(A), reason: 'not_found' }] });
            }
            await expect(window.offlineAwareApiCall('/api/medications/snooze', 'POST', { intake_id: id(A), duration_minutes: 15 }))
                .rejects.toMatchObject({ status: 404 });
            expect(await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [id(A2)] }))
                .toMatchObject({ updated: 0, failed: 1, failures: [{ id: id(A2), reason: 'not_found' }] });
            expect(JSON.stringify(await env.records.list('intake'))).toBe(before);
            expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(5);

            expect(await window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: [id(A3)] })).toMatchObject({ updated: 1, failed: 0 });
            expect(await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [id(B), `${id(T)}-tz_step`] })).toMatchObject({ updated: 2, failed: 0 });
            expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(4);
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-wi09.2 — explicit dose actions on explicit occIds. Two meds share
    // a past slot: intake-a (Metformin) and intake-b (Aspirin).
    const slotEnv = (statusA, statusB) => {
        const slotIso = new Date(Math.floor((Date.now() - HOUR_MS) / 60000) * 60000).toISOString();
        const row = (recordId, medication_id, status) => seedIntake({
            recordId, medication_id, scheduled_at: slotIso, status, taken_at: status === 'TAKEN' ? slotIso : null
        });
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [
                    seedMedication({ recordId: 1, name: 'Metformin', inventory_count: 5 }),
                    seedMedication({ recordId: 2, name: 'Aspirin', inventory_count: 5 })
                ],
                intake: [row('intake-a', 1, statusA), row('intake-b', 2, statusB)]
            }
        });
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        return slotIso;
    };
    const act = (window, body) => window.apiCall('/api/doses/act', 'POST', body);

    it('a partial sheet never flips a TAKEN slot-mate — confirm-schedule is additive, act touches only its ids', async () => {
        const slotIso = slotEnv('PENDING', 'TAKEN');
        const { window } = env;
        try {
            // The old revert pass un-took every TAKEN slot-mate absent from the list.
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { scheduled_at: slotIso, medication_ids: [1] });
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 4, stockB: 5 });

            await act(window, { action: 'undo', occ_ids: ['intake-a'] });
            await act(window, { action: 'take', occ_ids: ['intake-a'] });
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 4, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('a bulk take of N ids is idempotent on repeat (no second decrement, taken_at kept)', async () => {
        slotEnv('PENDING', 'PENDING');
        const { window } = env;
        try {
            const takenAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
            const first = await act(window, { action: 'take', occ_ids: ['intake-a', 'intake-b'], taken_at: takenAt });
            expect(first).toMatchObject({ updated: 2, unchanged: 0, failed: 0, failures: [] });
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 4, stockB: 4 });

            const again = await act(window, { action: 'take', occ_ids: ['intake-a', 'intake-b'] });
            expect(again).toMatchObject({ updated: 0, unchanged: 2, failed: 0 });
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 4, stockB: 4 });
            const history = await window.apiCall('/api/history?days=2');
            expect(history.every((h) => Date.parse(h.taken_at) === Date.parse(takenAt))).toBe(true);
        } finally {
            delete globalThis.fetch;
        }
    });

    it('undo restores PENDING and stock (+1 only for a TAKEN dose); skip and take refuse a resolved dose', async () => {
        slotEnv('TAKEN', 'SKIPPED');
        const { window } = env;
        try {
            const refused = await act(window, { action: 'take', occ_ids: ['intake-b'] });
            expect(refused).toMatchObject({ updated: 0, failed: 1, failures: [{ id: 'intake-b', reason: 'not_pending' }] });

            const res = await act(window, { action: 'undo', occ_ids: ['intake-a', 'intake-b'] });
            expect(res).toMatchObject({ updated: 2, failed: 0 });
            expect(await stateOf(window)).toEqual({ a: 'PENDING', b: 'PENDING', stockA: 6, stockB: 5 });
            const history = await window.apiCall('/api/history?days=2');
            expect(history.some((h) => h.taken_at)).toBe(false);
            // Stored as UNTAKEN (bd med-wi09.11): an explicit app action at
            // seen-rev + 1, the reverted taken_at kept in the note.
            const a = (await env.records.list('intake')).find((i) => i.recordId === 'intake-a');
            expect(a).toMatchObject({ status: 'UNTAKEN', rev: 2, via: 'app', note: expect.stringContaining('was taken at') });
            const [row] = (await window.apiCall('/api/doses?from=1970-01-01T00:00:00Z&to=2100-01-01T00:00:00Z'))
                .filter((d) => d.occId === 'intake-a');
            expect(row).toMatchObject({ state: 'due', via: 'app' });

            // Undo of a pending dose is a no-op.
            expect(await act(window, { action: 'undo', occ_ids: ['intake-a'] })).toMatchObject({ updated: 0, unchanged: 1 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('edit_time moves taken_at of a TAKEN dose only, with no stock change', async () => {
        slotEnv('TAKEN', 'PENDING');
        const { window } = env;
        try {
            const takenAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            const res = await act(window, { action: 'edit_time', occ_ids: ['intake-a', 'intake-b'], taken_at: takenAt });
            expect(res).toMatchObject({ updated: 1, failed: 1, failures: [{ id: 'intake-b', reason: 'not_taken' }] });
            const history = await window.apiCall('/api/history?days=2');
            expect(Date.parse(history.find((h) => h.id === 'intake-a').taken_at)).toBe(Date.parse(takenAt));
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'PENDING', stockA: 5, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('snooze (bd med-4j49) writes snoozed_until on its own branch — status, rev and stock untouched — and refuses a resolved dose', async () => {
        const slotIso = slotEnv('PENDING', 'TAKEN');
        const { window } = env;
        try {
            const before = Date.now();
            const res = await act(window, { action: 'snooze', occ_ids: ['intake-a', 'intake-b'], minutes: 10 });
            expect(res).toMatchObject({ updated: 1, failed: 1, failures: [{ id: 'intake-b', reason: 'not_pending' }] });
            const a = (await env.records.list('intake')).find((i) => i.recordId === 'intake-a');
            expect(a).toMatchObject({ status: 'PENDING', rev: 0 });
            expect(Date.parse(a.snoozed_until) - Date.parse(a.snoozed_at)).toBe(10 * 60 * 1000);
            expect(Date.parse(a.snoozed_at)).toBeGreaterThanOrEqual(before);
            expect(res.doses[0]).toMatchObject({ id: 'intake-a', status: 'PENDING', snoozed_until: a.snoozed_until });
            const [row] = (await window.apiCall('/api/doses?from=1970-01-01T00:00:00Z&to=2100-01-01T00:00:00Z'))
                .filter((d) => d.occId === 'intake-a');
            expect(row).toMatchObject({ state: 'snoozed', snoozedUntil: a.snoozed_until });
            expect(await stateOf(window)).toEqual({ a: 'PENDING', b: 'TAKEN', stockA: 5, stockB: 5 });
            // The slot's only open dose is snoozed: the relay's hourly chain stops
            // (the snooze-end reminder in the horizon restarts it).
            await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.objectContaining({
                body: JSON.stringify({ callback: `s:${Math.floor(Date.parse(slotIso) / 1000)}` })
            })));

            // `until` sets the end directly; a past one, or one past the 7-day
            // reminder horizon (it would never fire), is a 400.
            const until = new Date(Date.now() + 2 * HOUR_MS).toISOString();
            await act(window, { action: 'snooze', occ_ids: ['intake-a'], until });
            expect((await env.records.list('intake')).find((i) => i.recordId === 'intake-a').snoozed_until).toBe(until);
            for (const bad of [new Date(Date.now() - HOUR_MS).toISOString(), new Date(Date.now() + 8 * DAY_MS).toISOString()]) {
                await expect(window.offlineAwareApiCall('/api/doses/act', 'POST', { action: 'snooze', occ_ids: ['intake-a'], until: bad }))
                    .rejects.toMatchObject({ status: 400 });
            }

            // A take after the snooze is an ordinary take.
            expect(await act(window, { action: 'take', occ_ids: ['intake-a'] })).toMatchObject({ updated: 1, failed: 0 });
            expect(await stateOf(window)).toEqual({ a: 'TAKEN', b: 'TAKEN', stockA: 4, stockB: 5 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('take / skip of a forecast occId creates that exact slot once; an id that is no real slot fails', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({
                    recordId: 1,
                    inventory_count: 5,
                    schedule: JSON.stringify({ type: 'daily', times: ['00:00', '06:00', '12:00', '18:00'] })
                })]
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const doses = await window.apiCall(`/api/doses?from=${new Date(Date.now() + 60 * 1000).toISOString()}`);
            const [first, second] = doses.filter((d) => d.state === 'upcoming');
            expect(first.occId).toBe(`intake-1-${Date.parse(first.plannedAt) / 1000}`);
            // A dose not due yet has nothing to snooze (bd med-4j49).
            expect(await act(window, { action: 'snooze', occ_ids: [first.occId] })).toMatchObject({
                updated: 0, failed: 1, failures: [{ id: first.occId, reason: 'not_due' }]
            });

            expect(await act(window, { action: 'take', occ_ids: [first.occId] })).toMatchObject({ updated: 1, failed: 0 });
            expect(await act(window, { action: 'take', occ_ids: [first.occId] })).toMatchObject({ updated: 0, unchanged: 1 });
            expect(await act(window, { action: 'skip', occ_ids: [second.occId] })).toMatchObject({ updated: 1, failed: 0 });
            const meds = await window.apiCall('/api/medications');
            expect(meds[0].inventory_count).toBe(4);
            const after = await window.apiCall(`/api/doses?from=${new Date(Date.now() + 60 * 1000).toISOString()}`);
            expect(after.find((d) => d.occId === first.occId).state).toBe('taken');
            expect(after.find((d) => d.occId === second.occId).state).toBe('skipped');

            const bogus = `intake-1-${Date.parse(first.plannedAt) / 1000 + 420}`;
            expect(await act(window, { action: 'take', occ_ids: [bogus, 'nope'] })).toMatchObject({
                updated: 0,
                failed: 2,
                failures: [{ id: bogus, reason: 'not_found' }, { id: 'nope', reason: 'not_found' }]
            });
        } finally {
            delete globalThis.fetch;
        }
    });

    // bd med-w6gx.48 — while a changed consent text waits for an answer, only
    // trial AI stops: reminders are the same and every dose button works.
    it('an unanswered consent question changes no dose reminder, and Take / Skip / Snooze work', async () => {
        const slotIso = new Date(Math.floor((Date.now() - HOUR_MS) / 60000) * 60000).toISOString();
        const schedule = JSON.stringify({ type: 'daily', times: ['00:00', '06:00', '12:00', '18:00'] });
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [1, 2, 3].map((id) => seedMedication({ recordId: id, name: `Med ${id}`, schedule })),
                intake: [1, 2, 3].map((id) => seedIntake({ recordId: `intake-${id}`, medication_id: id, scheduled_at: slotIso }))
            }
        });
        const { window, document, records } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const at = Date.now();
        const shipped = { ...TRIALCONSENT_VERSIONS };
        const entries = () => computeReminderEntries({}, { records, timeZone: 'UTC', now: () => at });
        try {
            const before = await entries();
            expect(before.filter((e) => /^s:/.test(e.callback || '')).length).toBeGreaterThan(0);

            await window.apiCall('/api/settings/trial-consent', 'PATCH', { ai: true, voice: true, tg: true, anon: true });
            for (const scope of Object.keys(shipped)) TRIALCONSENT_VERSIONS[scope] += 1;
            expect(await window.apiCall('/api/settings/trial-consent')).toMatchObject({ ai: null, voice: null, tg: null, anon: null });
            expect(await entries()).toEqual(before);

            for (const [id, action] of [[1, 'take'], [2, 'skip'], [3, 'snooze']]) {
                expect(await window.apiCall('/api/doses/act', 'POST', { action, occ_ids: [`intake-${id}`] })).toMatchObject({ updated: 1, failed: 0 });
            }
            const dose = Object.fromEntries((await records.list('intake')).map((i) => [i.recordId, i]));
            expect(dose['intake-1'].status).toBe('TAKEN');
            expect(dose['intake-2'].status).toBe('SKIPPED');
            expect(Date.parse(dose['intake-3'].snoozed_until)).toBeGreaterThan(Date.now());

            expect(document.querySelector('.wg-trial-consent-modal')).toBeNull();
            expect(globalThis.fetch.mock.calls.filter(([url]) => String(url).includes('/api/trial'))).toEqual([]);
            // Nothing answered the question on the user's behalf.
            expect((await records.list('trialconsent'))[0]).toMatchObject({ ai: true, agreed: shipped });
        } finally {
            Object.assign(TRIALCONSENT_VERSIONS, shipped);
            delete globalThis.fetch;
        }
    });

    // The legacy snooze route (MCP medications.snooze) is act's snooze: the
    // same not_due guard and relay-chain reconcile, its old reply shape kept.
    it('the legacy snooze route goes through act: a due dose is snoozed and its chain reconciled, a future one fails not_due', async () => {
        const slotIso = new Date(Math.floor((Date.now() - HOUR_MS) / 60000) * 60000).toISOString();
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ recordId: 1, schedule: JSON.stringify({ type: 'daily', times: ['00:00', '06:00', '12:00', '18:00'] }) })],
                intake: [seedIntake({ recordId: 'intake-due', medication_id: 1, scheduled_at: slotIso })]
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const res = await window.apiCall('/api/medications/snooze', 'POST', { intake_id: 'intake-due', duration_minutes: 15 });
            const stored = (await env.records.list('intake')).find((i) => i.recordId === 'intake-due');
            expect(res).toEqual({ status: 'snoozed', snoozed_until: stored.snoozed_until });
            expect(Date.parse(stored.snoozed_until) - Date.parse(stored.snoozed_at)).toBe(15 * 60 * 1000);
            await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.objectContaining({
                body: JSON.stringify({ callback: `s:${Date.parse(slotIso) / 1000}` })
            })));

            // A future dose the projection shows (a stored open row past the
            // ledger cut with no planned slot is hidden: not_found, med-wi09.21).
            const later = (await window.apiCall(`/api/doses?from=${new Date(Date.now() + 60 * 1000).toISOString()}`)).find((d) => d.state === 'upcoming');
            await expect(window.offlineAwareApiCall('/api/medications/snooze', 'POST', { intake_id: later.occId, duration_minutes: 10 }))
                .rejects.toMatchObject({ status: 409 });
            expect((await env.records.list('intake')).find((i) => i.recordId === later.occId)).toBeUndefined();
        } finally {
            delete globalThis.fetch;
        }
    });

    it('a dose stored under a non-bare id (vault-imported tz_step) is not re-offered as a forecast, and act resolves it by slot', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({
                    recordId: 1,
                    inventory_count: 5,
                    schedule: JSON.stringify({ type: 'daily', times: ['00:00', '06:00', '12:00', '18:00'] })
                })]
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            const from = new Date(Date.now() + 60 * 1000).toISOString();
            const slot = (await window.apiCall(`/api/doses?from=${from}`)).find((d) => d.state === 'upcoming');
            await env.records.put('intake', seedIntake({
                recordId: `${slot.occId}-tz_step`, medication_id: 1, scheduled_at: slot.plannedAt, status: 'SKIPPED', source: 'tz_step'
            }));
            const rows = (await window.apiCall(`/api/doses?from=${from}`)).filter((d) => d.plannedAt === slot.plannedAt);
            expect(rows.map((d) => [d.occId, d.state])).toEqual([[`${slot.occId}-tz_step`, 'skipped']]);
            expect(await act(window, { action: 'undo', occ_ids: [slot.occId] })).toMatchObject({ updated: 1, failed: 0 });
        } finally {
            delete globalThis.fetch;
        }
    });

    it('act matches a string med recordId against a numeric intake medication_id — take + undo move stock once (med-wi09.15)', async () => {
        const slotIso = new Date(Math.floor((Date.now() - HOUR_MS) / 60000) * 60000).toISOString();
        const occId = `intake-7-${Date.parse(slotIso) / 1000}`;
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ recordId: '7', name: 'Metformin', inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'legacy-7', medication_id: 7, scheduled_at: slotIso })]
            }
        });
        const { window } = env;
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const stock = async () => (await window.apiCall('/api/medications'))[0].inventory_count;
        const status = async () => (await window.apiCall('/api/history?days=2')).map((h) => [h.id, h.status]);
        try {
            // The slot occId resolves to the stored row — no forecast twin.
            expect(await act(window, { action: 'take', occ_ids: [occId] })).toMatchObject({ updated: 1, failed: 0 });
            expect(await status()).toEqual([['legacy-7', 'TAKEN']]);
            expect(await stock()).toBe(4);
            expect(await act(window, { action: 'take', occ_ids: [occId] })).toMatchObject({ updated: 0, unchanged: 1 });
            expect(await stock()).toBe(4);

            expect(await act(window, { action: 'undo', occ_ids: ['legacy-7'] })).toMatchObject({ updated: 1, failed: 0 });
            expect(await status()).toEqual([['legacy-7', 'PENDING']]);
            expect(await stock()).toBe(5);
        } finally {
            delete globalThis.fetch;
        }
    });

    it('confirm-schedule by intake_id only (no scheduled_at) sends no cancel-refire POST', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ recordId: 1, inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1 })]
            }
        });
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        try {
            await window.apiCall('/api/medications/confirm-schedule', 'POST', { intake_ids: ['intake-1'] });
            expect(fetchMock).not.toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.anything());
        } finally {
            delete globalThis.fetch;
        }
    });

    it('skip flips PENDING to SKIPPED without touching inventory', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1 })]
            }
        });
        const { window } = env;

        const res = await window.apiCall('/api/medications/skip', 'POST', { intake_id: 'intake-1' });
        expect(res).toEqual({ status: 'skipped' });

        const meds = await window.apiCall('/api/medications');
        expect(meds[0].inventory_count).toBe(5);

        const history = await window.apiCall('/api/history?days=0');
        expect(history[0].status).toBe('SKIPPED');
    });

    it('log-past inserts a TAKEN record and decrements inventory', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: { medication: [seedMedication({ inventory_count: 5 })] } });
        const { window } = env;

        const takenAt = new Date().toISOString();
        const res = await window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: takenAt });
        expect(res.status).toBe('TAKEN');
        expect(res.medication_id).toBe(1);

        const meds = await window.apiCall('/api/medications');
        expect(meds[0].inventory_count).toBe(4);
    });

    // bd med-qwkt: a log near an open planned dose. Day D is Mon 13.07.2026.
    describe('Log a dose near an open planned dose', () => {
        const D = Date.UTC(2026, 6, 13);
        const at = (h, m = 0) => D + h * HOUR_MS + m * 60000;
        const iso = (ms) => new Date(ms).toISOString();
        const slotId = (ms) => `intake-1-${ms / 1000}`;
        const slot = (ms, over = {}) => seedIntake({ recordId: slotId(ms), scheduled_at: iso(ms), clientTs: 1, ...over });
        const taken = (ms) => slot(ms, { status: 'TAKEN', taken_at: iso(ms) });
        const openEnv = (schedule, intake = [], nowMs = at(21)) => {
            env = loadCloudShimFrontendEnv({
                seedRecords: {
                    medication: [seedMedication({
                        name: 'Candecor', dosage: '16 mg', schedule: JSON.stringify(schedule),
                        created_at: iso(D - 30 * DAY_MS), clientTs: 1
                    })],
                    intake
                },
                now: () => nowMs,
                timeZone: 'UTC'
            });
            return env.window;
        };
        const near = async (window, ms) => (await window.apiCall(`/api/doses/open-near?med=1&at=${encodeURIComponent(iso(ms))}`))?.occId ?? null;
        const daily = (...times) => ({ type: 'daily', times });

        beforeEach(() => { globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }); });
        afterEach(() => { delete globalThis.fetch; });

        it('daily 08:00: open from 04:00 up to 20:00, nothing outside; taken or skipped is no question, snoozed is', async () => {
            const eight = at(8);
            let window = openEnv(daily('08:00'), [slot(eight)]);
            for (const ms of [at(4), at(7, 10), at(8), at(19, 59), at(20)]) expect(await near(window, ms), iso(ms)).toBe(slotId(eight));
            for (const ms of [at(3, 59), at(20, 1)]) expect(await near(window, ms), iso(ms)).toBeNull();
            expect(await window.apiCall('/api/doses/open-near?med=1&at=never')).toBeNull();
            env.cleanup();

            for (const [over, want] of [
                [{ status: 'TAKEN', taken_at: iso(at(8, 5)) }, null],
                [{ status: 'SKIPPED' }, null],
                [{ snoozed_until: iso(at(22)) }, slotId(eight)]
            ]) {
                window = openEnv(daily('08:00'), [slot(eight, over)]);
                expect(await near(window, at(9)), JSON.stringify(over)).toBe(want);
                env.cleanup();
            }
        });

        it('only the nearest planned dose counts, a taken one too; a tie goes to the earlier', async () => {
            const window = openEnv(daily('08:00', '14:00', '20:00'), [slot(at(8)), taken(at(14)), slot(at(20))]);
            expect(await near(window, at(12))).toBeNull();
            expect(await near(window, at(10, 30))).toBe(slotId(at(8)));
            expect(await near(window, at(17, 30))).toBe(slotId(at(20)));
            env.cleanup();
            const tied = openEnv(daily('08:00', '14:00'), [slot(at(8)), slot(at(14))]);
            expect(await near(tied, at(11))).toBe(slotId(at(8)));
            expect(await near(tied, at(11, 1))).toBe(slotId(at(14)));
        });

        it('another medicine\'s dose does not count, however near', async () => {
            const window = openEnv(daily('08:00'), [slot(at(8))]);
            await env.records.put('medication', seedMedication({
                recordId: 2, name: 'Metformin', schedule: JSON.stringify(daily('10:00')), created_at: iso(D - 30 * DAY_MS), clientTs: 1
            }));
            const other = `intake-2-${at(10) / 1000}`;
            await env.records.put('intake', slot(at(10), { recordId: other, medication_id: 2 }));
            const nearOf = async (med) => (await window.apiCall(`/api/doses/open-near?med=${med}&at=${encodeURIComponent(iso(at(10)))}`))?.occId;
            expect(await nearOf(1)).toBe(slotId(at(8)));
            expect(await nearOf(2)).toBe(other);
        });

        it('weekly keeps to the two caps; an as-needed medicine never asks', async () => {
            const window = openEnv({ type: 'weekly', days: [1], times: ['08:00'] }, [slot(at(8))], at(23));
            expect(await near(window, at(3))).toBeNull();
            expect(await near(window, at(21))).toBeNull();
            expect(await near(window, at(19))).toBe(slotId(at(8)));
            env.cleanup();
            expect(await near(openEnv({ type: 'as_needed' }), at(9))).toBeNull();
        });

        it('log-past stays a manual extra; its answer names the open planned dose, and nothing when there is none or the read fails', async () => {
            const window = openEnv(daily('08:00'), [slot(at(8))]);
            const log = (ms) => window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: iso(ms) });
            const res = await log(at(9, 10));
            expect(res.open_planned_dose).toEqual({ occ_id: slotId(at(8)), planned_at: iso(at(8)) });
            const rows = await env.records.list('intake');
            const stored = rows.find((r) => r.recordId === res.id);
            expect(res.id).toMatch(/^intake-manual-/);
            expect(stored).toMatchObject({ status: 'TAKEN', taken_at: iso(at(9, 10)) });
            expect(stored).not.toHaveProperty('open_planned_dose');
            expect(rows.find((r) => r.recordId === slotId(at(8))).status).toBe('PENDING');
            expect(await log(at(20, 30))).not.toHaveProperty('open_planned_dose');
        });

        it('the assistant\'s "yes, that was the planned dose": the pair the op names leaves one dose taken at the logged time', async () => {
            const { CATALOG } = await import('../../../cloud/js/mcp-responder.js');
            const text = CATALOG.find((op) => op.id === 'medications.log_past').description;
            const window = openEnv(daily('08:00'), []);
            const call = (operation_id, params) => window.CloudMCPDispatcher.handle('mcp_call', {
                operation_id, params, mode: 'write', intent: 'the person said so'
            });
            const log = (await call('medications.log_past', { medication_id: 1, taken_at: iso(at(9, 10)), extra: true })).result;
            const near = log.open_planned_dose;
            expect(near.planned_at).toBe(iso(at(8)));

            for (const name of ['medications.confirm_schedule', 'scheduled_at', 'medication_ids', 'taken_at', 'medications.intake.update', 'SKIPPED']) expect(text).toContain(name);
            const confirmed = await call('medications.confirm_schedule', { scheduled_at: near.planned_at, medication_ids: [log.medication_id], taken_at: log.taken_at });
            expect(confirmed.result).toEqual({ status: 'confirmed' });
            const updated = await call('medications.intake.update', { updates: [{ id: log.id, status: 'SKIPPED' }] });
            expect(updated.result).toEqual({ updated: 1, failed: 0, failures: [] });

            const rows = await env.records.list('intake');
            expect(rows).toHaveLength(2);
            expect(rows.find((r) => r.recordId === near.occ_id)).toMatchObject({ status: 'TAKEN', taken_at: iso(at(9, 10)) });
            expect(rows.find((r) => r.recordId === log.id).status).toBe('SKIPPED');
            expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(4);
            expect(globalThis.fetch).toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.objectContaining({ body: JSON.stringify({ callback: `s:${at(8) / 1000}` }) }));
            expect((await window.apiCall(`/api/doses?from=${iso(at(0))}&to=${iso(at(21))}&status=due,snoozed`))).toEqual([]);
        });

        // A look-up that never answers: openPlannedNear's read of the intakes
        // (listRaw) hangs. It must not throw, or the 2 s limit is never reached.
        const hangLookup = () => {
            const real = env.records.listRaw;
            env.records.listRaw = (type) => (type === 'intake' ? new Promise(() => {}) : real(type));
            return () => { env.records.listRaw = real; };
        };

        it('a look-up that never answers counts as none after 2 s, on the page\'s route', async () => {
            const window = openEnv(daily('08:00'), [slot(at(8))]);
            hangLookup();
            const started = Date.now();
            expect(await window.apiCall(`/api/doses/open-near?med=1&at=${encodeURIComponent(iso(at(9)))}`)).toBeNull();
            const waited = Date.now() - started;
            expect(waited).toBeGreaterThan(1900); // it hung, it did not fail
            expect(waited).toBeLessThan(4000);
        });

        it('after an assistant\'s log a look-up that never answers still gives the answer, without the field', async () => {
            const window = openEnv(daily('08:00'), [slot(at(8))]);
            let release;
            const put = env.records.put;
            env.records.put = async (type, record) => {
                const res = await put(type, record);
                if (type === 'medication') release = hangLookup(); // the log's last write: the med's stock count
                return res;
            };
            const res = await window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: iso(at(9)) });
            release();
            expect(res.status).toBe('TAKEN');
            expect(res).not.toHaveProperty('open_planned_dose');
            expect((await env.records.list('intake')).filter((r) => r.recordId.startsWith('intake-manual-'))).toHaveLength(1);
        });

        describe('on the page', () => {
            // Wed 15.07.2026, 14:00 local, for the page and the domain.
            const NOW = new Date(2026, 6, 15, 14);
            const localAt = (days, h, m = 0) => new Date(2026, 6, 15 + days, h, m);
            const clockOf = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            const settle = () => new Promise((r) => { setTimeout(r, 0); });
            const dialog = (window) => window.document.querySelector('mt-modal.mt-confirm-modal');
            const openSheet = (planned, takenAt, dosage = '16 mg', intake = [slot(planned.getTime())]) => {
                const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
                const hhmm = `${String(planned.getHours()).padStart(2, '0')}:${String(planned.getMinutes()).padStart(2, '0')}`;
                env = loadCloudShimFrontendEnv({
                    seedRecords: {
                        medication: [seedMedication({
                            name: 'Candecor', dosage, schedule: JSON.stringify(daily(hhmm)), created_at: iso(NOW.getTime() - 30 * DAY_MS), clientTs: 1
                        })],
                        intake
                    },
                    now: () => NOW.getTime(),
                    timeZone: zone
                });
                const { window } = env;
                setPageClock(window, NOW);
                window.safeToast = vi.fn();
                window.loadMeds = vi.fn();
                window.loadTimeline = vi.fn();
                window.showMedicationConfirmModal([1], ['Candecor'], takenAt.toISOString(), 'log_past', []);
                const p = (n) => String(n).padStart(2, '0');
                window.document.getElementById('med-confirm-datetime').value = `${takenAt.getFullYear()}-${p(takenAt.getMonth() + 1)}-${p(takenAt.getDate())}T${p(takenAt.getHours())}:${p(takenAt.getMinutes())}`;
                return window;
            };
            const ask = async (window) => {
                const done = window.confirmLogPast();
                await vi.waitFor(() => { if (!dialog(window)) throw new Error('no question yet'); });
                return { done, modal: dialog(window) };
            };
            const pick = (modal, text) => [...modal.querySelectorAll('button')].find((b) => b.textContent.includes(text)).click();
            const sheetOpen = (window) => !window.document.getElementById('med-confirm-modal').classList.contains('hidden');
            const intakes = () => env.records.list('intake');
            const stockOf = async (window) => (await window.apiCall('/api/medications'))[0].inventory_count;

            it('asks before any write; Yes takes the planned dose at the entered time, once', async () => {
                const planned = localAt(0, 8);
                const takenAt = localAt(0, 9, 10);
                const window = openSheet(planned, takenAt);
                const { done, modal } = await ask(window);
                expect(modal.textContent).toContain(`Was this your ${clockOf(planned)} dose?`);
                expect(modal.textContent).toContain(`Candecor · 16 mg, taken at ${clockOf(takenAt)}`);
                expect(modal.textContent).toContain(`The ${clockOf(planned)} dose stays open`);
                expect(window.document.activeElement.textContent.trim()).toBe('Cancel');
                expect((await intakes()).map((r) => r.status)).toEqual(['PENDING']);

                pick(modal, `Yes, the ${clockOf(planned)} dose`);
                await done;
                const rows = await intakes();
                expect(rows).toHaveLength(1);
                expect(rows[0]).toMatchObject({ recordId: slotId(planned.getTime()), status: 'TAKEN', taken_at: takenAt.toISOString() });
                expect(await stockOf(window)).toBe(4);
                expect(globalThis.fetch).toHaveBeenCalledWith('/api/telegram/cancel-refire', expect.anything());
                expect(window.safeToast).toHaveBeenCalledWith(`${clockOf(planned)} dose marked taken`, 'info');
                expect(sheetOpen(window)).toBe(false);
            });

            it('No logs an extra dose and leaves the planned one open', async () => {
                const window = openSheet(localAt(0, 8), localAt(0, 9, 10));
                const { done, modal } = await ask(window);
                pick(modal, 'No, an extra dose');
                await done;
                const rows = await intakes();
                expect(rows).toHaveLength(2);
                expect(rows.find((r) => !r.recordId.startsWith('intake-manual-')).status).toBe('PENDING');
                expect(await stockOf(window)).toBe(4);
                expect(window.safeToast).toHaveBeenCalledWith('Intake logged!', 'info');
                expect(sheetOpen(window)).toBe(false);
            });

            it('Cancel saves nothing and the sheet stays with its time; a tap beside the dialog waits 1.5 s', async () => {
                const window = openSheet(localAt(0, 8), localAt(0, 9, 10), '');
                const value = window.document.getElementById('med-confirm-datetime').value;
                const first = await ask(window);
                expect(first.modal.textContent).toContain('Candecor, taken at');
                window.document.querySelector('.mt-confirm-backdrop').click();
                await settle();
                expect(dialog(window)).not.toBeNull();
                pick(first.modal, 'Cancel');
                await first.done;
                expect((await intakes()).map((r) => r.status)).toEqual(['PENDING']);
                expect(sheetOpen(window)).toBe(true);
                expect(window.document.getElementById('med-confirm-datetime').value).toBe(value);
                expect(window.safeToast).not.toHaveBeenCalled();
            });

            it('names yesterday’s dose, and a dose of another day by its date', async () => {
                let planned = localAt(-1, 20);
                let window = openSheet(planned, localAt(-1, 22, 15));
                let q = await ask(window);
                expect(q.modal.textContent).toContain(`Was this yesterday’s ${clockOf(planned)} dose?`);
                expect(q.modal.textContent).toContain(`Yesterday’s ${clockOf(planned)} dose stays open`);
                expect(q.modal.textContent).toMatch(/taken \w{3} \d\d\.\d\d at /);
                pick(q.modal, `Yes, yesterday’s ${clockOf(planned)} dose`);
                await q.done;
                expect(window.safeToast).toHaveBeenCalledWith(`Yesterday’s ${clockOf(planned)} dose marked taken`, 'info');
                env.cleanup();

                planned = localAt(-3, 20);
                window = openSheet(planned, localAt(-3, 22, 15));
                q = await ask(window);
                expect(q.modal.textContent).toContain(`Was this the ${clockOf(planned)} dose on Sun 12.07?`);
                pick(q.modal, 'Cancel');
                await q.done;
                env.cleanup();

                planned = localAt(1, 1);
                q = await ask(openSheet(planned, localAt(0, 23, 30)));
                expect(q.modal.textContent).toContain(`Was this tomorrow’s ${clockOf(planned)} dose?`);
                pick(q.modal, 'Cancel');
                await q.done;
            });

            it('a dose after midnight logged in the evening is tomorrow’s: only a forecast until then, Yes stores it taken today', async () => {
                const planned = localAt(1, 1);
                const takenAt = localAt(0, 22, 30);
                const window = openSheet(planned, takenAt, '16 mg', []);
                expect(await intakes()).toEqual([]);
                const { done, modal } = await ask(window);
                const time = clockOf(planned);
                expect(modal.textContent).toContain(`Was this tomorrow’s ${time} dose?`);
                expect(modal.textContent).toContain(`Candecor · 16 mg, taken at ${clockOf(takenAt)}`);
                expect(modal.textContent).toContain(`Tomorrow’s ${time} dose stays open`);
                pick(modal, `Yes, tomorrow’s ${time} dose`);
                await done;
                const rows = await intakes();
                expect(rows).toHaveLength(1);
                expect(rows[0]).toMatchObject({ recordId: slotId(planned.getTime()), status: 'TAKEN', taken_at: takenAt.toISOString() });
                expect(await stockOf(window)).toBe(4);
                expect(window.safeToast).toHaveBeenCalledWith(`Tomorrow’s ${time} dose marked taken`, 'info');
                expect(sheetOpen(window)).toBe(false);
            });

            it('taken elsewhere while the question was open: the message says so, and that time stays', async () => {
                const planned = localAt(0, 8);
                const window = openSheet(planned, localAt(0, 9, 10));
                const { done, modal } = await ask(window);
                const elsewhere = localAt(0, 8, 5).toISOString();
                await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [slotId(planned.getTime())], taken_at: elsewhere });
                pick(modal, `Yes, the ${clockOf(planned)} dose`);
                await done;
                expect(window.safeToast.mock.calls).toEqual([['Already taken: Candecor.', 'info']]);
                const rows = await intakes();
                expect(rows).toHaveLength(1);
                expect(rows[0].taken_at).toBe(elsewhere);
                expect(await stockOf(window)).toBe(4);
                expect(sheetOpen(window)).toBe(false);
            });

            it('skipped elsewhere while the question was open: Yes is refused, nothing is saved and the sheet stays', async () => {
                const planned = localAt(0, 8);
                const window = openSheet(planned, localAt(0, 9, 10));
                const { done, modal } = await ask(window);
                await window.apiCall('/api/doses/act', 'POST', { action: 'skip', occ_ids: [slotId(planned.getTime())] });
                pick(modal, `Yes, the ${clockOf(planned)} dose`);
                await done;
                // The timeline is not loaded here: the name comes with the dose (bd med-jza7).
                const named = `Couldn't update: Candecor ${clockOf(planned)}. Please try again.`;
                expect(window.safeToast.mock.calls).toEqual([[named, 'error']]);
                expect((await intakes()).map((r) => r.status)).toEqual(['SKIPPED']);
                expect(sheetOpen(window)).toBe(true);

                // The caller's row names an id of another form (Undo passes its rows on). Without
                // rows the medicine list names a slot id, else the message is general.
                window.safeToast.mockClear();
                await window._tlAct('undo', [{ occIds: ['old-7'] }], [{ occId: 'old-7', medId: 7, name: 'Candecor', plannedAt: planned.toISOString() }]);
                window.medications = [{ id: 1, name: 'Candecor' }];
                await window._tlAct('take', [{ occIds: [slotId(planned.getTime())] }]);
                window.medications = [];
                await window._tlAct('take', [{ occIds: [slotId(planned.getTime())] }]);
                expect(window.safeToast.mock.calls.map((c) => c[0])).toEqual([named, named, 'Couldn\'t update some medications. Please try again.']);
            });

            it.each([['with', 0, 8], ['without', -3, 8]])('sheet closed during a slow look-up, %s a dose near: no question, nothing saved, a sheet opened since stays', async (_, day, hour) => {
                const window = openSheet(localAt(day, hour), localAt(0, 9, 10));
                const real = window.apiCall;
                let answer;
                const held = new Promise((resolve) => { answer = resolve; });
                window.apiCall = vi.fn(async (url, ...rest) => {
                    if (url.startsWith('/api/doses/open-near')) await held;
                    return real(url, ...rest);
                });
                const before = await intakes();
                const done = window.confirmLogPast();
                window.closeMedicationConfirmModal();
                window.showMedicationConfirmModal([1], ['Candecor'], localAt(0, 10).toISOString(), 'log_past', []);
                answer();
                await done;
                expect(dialog(window)).toBeNull();
                expect(await intakes()).toEqual(before);
                expect(window.safeToast).not.toHaveBeenCalled();
                expect(sheetOpen(window)).toBe(true);
            });

            it('a failed read asks nothing and logs as before', async () => {
                const window = openSheet(localAt(0, 8), localAt(0, 9, 10));
                const real = window.apiCall;
                window.apiCall = vi.fn((url, ...rest) => (url.startsWith('/api/doses/open-near') ? Promise.reject(new Error('read failed')) : real(url, ...rest)));
                await window.confirmLogPast();
                expect(dialog(window)).toBeNull();
                expect(await intakes()).toHaveLength(2);
                expect(sheetOpen(window)).toBe(false);
            });
        });
    });

    // bd med-aa18.5: the Log sheet Take's Undo.
    it('DELETE log-past/:id tombstones that manual intake and returns its stock; a repeat is unchanged', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: { medication: [seedMedication({ inventory_count: 5 })] } });
        const { window } = env;
        const takenAt = new Date().toISOString();
        const first = await window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: takenAt });
        const kept = await window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: takenAt });
        expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(3);

        const res = await window.apiCall(`/api/medications/log-past/${first.id}`, 'DELETE');
        expect(res).toEqual({ status: 'deleted', id: first.id });
        expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(4);
        const ids = (await window.apiCall(`/api/doses?from=${new Date(Date.now() - DAY_MS).toISOString()}`)).map((r) => r.occId);
        expect(ids).toContain(kept.id);
        expect(ids).not.toContain(first.id);
        const raw = (await env.records.listRaw('intake')).find((r) => r.recordId === first.id);
        expect(raw.deleted).toBe(true);

        expect(await window.apiCall(`/api/medications/log-past/${first.id}`, 'DELETE')).toEqual({ status: 'unchanged', id: first.id });
        expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(4);
    });

    it('a mirror write that fails after the tombstone answers deleted/stale; the queued repeat survives offline boots and lands after a pull', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: { medication: [seedMedication({ inventory_count: 5 })] } });
        const { window } = env;
        allowConsoleNoise(); // apiCall logs each refused (not_caught_up) repeat
        let pulled = false;
        // The page router with sync.js's canFloor gate: this load has not pulled yet.
        const routerFor = (w, records) => createApiRouter({}, {
            records, win: w, canFloor: async () => pulled, effects: { scheduleReminderRecompute: vi.fn() },
        });
        window.offlineAwareApiCall = routerFor(window, env.records);
        const dose = await window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: new Date().toISOString() });
        const mirror = async () => (await env.records.list('medication'))[0].inventory_count;
        expect(await mirror()).toBe(4);
        // The records port rejecting the medication write once (sync.js
        // writeRecord throws on a failed IndexedDB put), right after the tombstone.
        const put = env.records.put;
        env.records.put = async (type, rec) => {
            if (type === 'medication') {
                env.records.put = put;
                throw new Error('write failed');
            }
            return put.call(env.records, type, rec);
        };
        const res = await window.MedsHistory.unlogPastIntake(dose.id);
        expect(res).toEqual({ status: 'deleted', id: dose.id, mirror: 'stale' });
        expect((await env.records.listRaw('intake')).find((r) => r.recordId === dose.id).deleted).toBe(true);
        expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(5);
        // The immediate repeat met not_caught_up: still queued, mirror still stale.
        await window.repairUnlogMirrors();
        expect(await mirror()).toBe(4);
        const queued = window.localStorage.getItem('wg-unlog-mirror-repair');
        expect(JSON.parse(queued)).toEqual([dose.id]);

        // Three offline boots (same vault and localStorage, never pulled) keep it.
        const records = env.records;
        for (let boot = 0; boot < 3; boot++) {
            env.cleanup();
            env = loadCloudShimFrontendEnv({ records });
            env.window.localStorage.setItem('wg-unlog-mirror-repair', queued);
            env.window.offlineAwareApiCall = routerFor(env.window, records);
            await env.window.repairUnlogMirrors();
            expect(await mirror()).toBe(4);
            expect(env.window.localStorage.getItem('wg-unlog-mirror-repair')).toBe(queued);
        }
        // Reconnected: the pull lands, the next retry rewrites the mirror and clears the queue.
        pulled = true;
        await env.window.repairUnlogMirrors();
        expect(await mirror()).toBe(5);
        expect(env.window.localStorage.getItem('wg-unlog-mirror-repair')).toBeNull();
        // The delete journal is untouched by the repair.
        expect(env.window.localStorage.getItem('wg-pending-deletes')).toBeNull();
    });

    it('the mirror repair waits for this page\'s first pull, so a stale med copy never overwrites another device\'s edit', async () => {
        const at = new Date().toISOString();
        const id = 'intake-manual-1700000000000-1';
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                // inventory_count 4 = the mirror a failed rewrite left behind
                // after the Undo of the one dose below (derived stock: 5).
                medication: [seedMedication({ inventory_count: 4 })],
                stock: [{ recordId: 'stock-1-1-seed5', clientTs: 0, deleted: false, medication_id: 1, kind: 'audit', count: 5, at, seed: true }],
                intake: [{ recordId: id, clientTs: Date.now(), deleted: true }]
            }
        });
        let pulled = false;
        // The page router with sync.js's canFloor gate (caught up AND pulled in this load).
        const router = createApiRouter({}, {
            records: env.records, win: env.window, canFloor: async () => pulled,
            effects: { scheduleReminderRecompute: vi.fn() },
        });
        const mirror = async () => (await env.records.list('medication'))[0].inventory_count;
        await expect(router(`/api/medications/log-past/${id}`, 'DELETE')).rejects.toMatchObject({ code: 'not_caught_up', status: 409 });
        expect(await mirror()).toBe(4);
        pulled = true;
        expect(await router(`/api/medications/log-past/${id}`, 'DELETE')).toEqual({ status: 'unchanged', id });
        expect(await mirror()).toBe(5);
    });

    it('DELETE log-past/:id refuses a scheduled dose (not_manual) and writes nothing', async () => {
        const slot = new Date(Math.floor((Date.now() - HOUR_MS) / 1000) * 1000);
        const id = `intake-1-${slot.getTime() / 1000}`;
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ inventory_count: 5 })],
                intake: [seedIntake({ recordId: id, scheduled_at: slot.toISOString(), status: 'TAKEN', taken_at: slot.toISOString() })]
            }
        });
        const { window } = env;
        allowConsoleNoise(); // apiCall logs the refused write before its alert-and-null path
        window.safeAlert = vi.fn();
        expect(await window.apiCall(`/api/medications/log-past/${id}`, 'DELETE')).toBeNull();
        const row = (await env.records.listRaw('intake')).find((r) => r.recordId === id);
        expect(row.deleted).toBe(false);
        expect(row.status).toBe('TAKEN');
        expect((await window.apiCall('/api/medications'))[0].inventory_count).toBe(5);
    });

    it('Log sheet Take → toast Undo: the row leaves the timeline and the stock comes back', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: { medication: [seedMedication({ name: 'Ibuprofen', inventory_count: 5 })] } });
        const { window, document } = env;
        const toast = vi.spyOn(window, 'safeToast').mockImplementation(() => null);
        await window.loadMeds();
        window.showAddFoodModal({ from: 'today', food: false, kinds: [{ id: 'med', icon: 'pill', label: 'Med' }], view: 'med' });
        document.querySelector('#food-add-med-list .wg-row[data-med-id="1"] .wg-btn').click();
        await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Ibuprofen taken', 'success', expect.any(Object)));
        const [logged] = (await env.records.list('intake'));
        expect(window.medications[0].inventory_count).toBe(4);
        expect((await window.loadTimeline()).map((r) => String(r.occId))).toContain(logged.recordId);

        toast.mock.calls.find(([m]) => m === 'Ibuprofen taken')[2].action.onClick();
        await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Ibuprofen dose removed', 'info', { detail: '5 left' }));
        expect(window.medications[0].inventory_count).toBe(5);
        expect((await window.loadTimeline()).map((r) => String(r.occId))).not.toContain(logged.recordId);
        expect(await env.records.list('intake')).toEqual([]);
    });

    it('cancel-intake reverts a TAKEN intake back to PENDING and restores inventory', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1, status: 'TAKEN', taken_at: new Date().toISOString() })]
            }
        });
        const { window } = env;

        const res = await window.apiCall('/api/medications/cancel-intake', 'POST', { intake_ids: ['intake-1'] });
        expect(res).toEqual({ status: 'cancelled', cancelled_count: 1, requested_count: 1 });

        const meds = await window.apiCall('/api/medications');
        expect(meds[0].inventory_count).toBe(6);

        const history = await window.apiCall('/api/history?days=0');
        expect(history[0].status).toBe('PENDING');
    });

    // bd med-kjl9: Miles's condition for "remove a coming dose" being a skip: the
    // person can set it back in the app before its time, and it rings again.
    it.each([
        ['doses.act skip', '/api/doses/act', (id) => ({ occ_ids: [id], action: 'skip' })],
        ['medications.intake.delete', '/api/medications/delete-intake', (id) => ({ intake_ids: [id] })],
    ])('a dose of tomorrow skipped by %s: the Timeline sheet\'s Not taken makes it a planned dose again, with its reminder', async (_op, path, body) => {
        const at = Math.floor((Date.now() + DAY_MS) / DAY_MS) * DAY_MS + 12 * HOUR_MS; // tomorrow, 12:00 UTC
        const occId = `intake-1-${at / 1000}`;
        env = loadCloudShimFrontendEnv({
            timeZone: 'UTC',
            seedRecords: {
                medication: [seedMedication({ schedule: JSON.stringify({ type: 'daily', times: ['12:00'] }), created_at: new Date(at - 5 * DAY_MS).toISOString() })]
            }
        });
        const { window, document } = env;
        const state = async () => (await window.apiCall(`/api/doses?from=${new Date(at).toISOString()}&to=${new Date(at).toISOString()}`)).map((d) => [d.occId, d.state]);
        const rings = async () => (await computeReminderEntries({}, { records: env.records, timeZone: 'UTC' }))
            .some((e) => e.kind === 'medication' && e.fireAtUnix === at / 1000);
        const stock = async () => (await window.apiCall('/api/medications'))[0].inventory_count;
        expect(await rings()).toBe(true);
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        onTestFinished(() => { delete globalThis.fetch; });
        const relay = () => globalThis.fetch.mock.calls.filter(([u]) => String(u).includes('refire')).map(([u, init]) => [u, JSON.parse(init.body).callback]);

        const res = await window.apiCall(path, 'POST', body(occId));
        if (path.endsWith('delete-intake')) {
            expect(res).toEqual({
                status: 'skipped', skipped_count: 1, requested_count: 1,
                doses: [{ medication: 'Metformin', scheduled_at: new Date(at).toISOString(), status: 'SKIPPED' }]
            });
        }
        await vi.waitFor(() => expect(relay()).toEqual([['/api/telegram/cancel-refire', `s:${at / 1000}`]]));
        expect(await state()).toEqual([[occId, 'skipped']]);
        expect(await rings()).toBe(false);
        expect(await stock()).toBe(5);

        await window.loadMeds();
        await window.loadTimeline();
        document.querySelector(`.wg-tl-day[data-local-date="${new Date(at).toISOString().slice(0, 10)}"]`).click();
        const row = () => document.querySelector(`.wg-timeline__row[data-occ-ids~="${occId}"]`);
        expect(row().querySelector('.wg-chip').textContent.trim()).toBe('Skipped');
        row().click();
        document.querySelector('#med-confirm-state [data-dose-state="pending"]').click();
        await window.updateIntakeHistory();
        await vi.waitFor(() => expect(row().dataset.state).toBe('upcoming'));
        expect(await state()).toEqual([[occId, 'upcoming']]);
        expect(await rings()).toBe(true);
        expect(await stock()).toBe(5);
        expect(relay()).toHaveLength(1); // nothing ends the reminder that is planned again
    });

    it('delete-intake writes nothing for a stored row no schedule lists or a taken dose, and names the taken one', async () => {
        const future = new Date(Date.now() + DAY_MS).toISOString();
        const past = new Date(Date.now() - DAY_MS).toISOString();
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication()],
                intake: [
                    seedIntake({ recordId: 'future-1', medication_id: 1, scheduled_at: future, status: 'PENDING' }),
                    seedIntake({
                        recordId: 'past-1', medication_id: 1, scheduled_at: past, status: 'TAKEN', taken_at: past
                    })
                ]
            }
        });
        const { window } = env;

        const before = await env.records.listRaw('intake');
        const res = await window.apiCall('/api/medications/delete-intake', 'POST', { intake_ids: ['future-1', 'past-1'] });
        expect(res).toEqual({
            status: 'unchanged', skipped_count: 0, requested_count: 2,
            doses: [{ medication: 'Metformin', scheduled_at: past, status: 'TAKEN', taken_at: past }]
        });
        expect(await env.records.listRaw('intake')).toEqual(before);

        const history = await window.apiCall('/api/history?days=3');
        expect(history.map((h) => h.id)).toEqual(['past-1']);
    });

    it('bulk update via /api/intakes/update reports per-row failures alongside successes', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ inventory_count: 5 })],
                intake: [seedIntake({ recordId: 'intake-1', medication_id: 1 })]
            }
        });
        const { window } = env;

        const res = await window.apiCall('/api/intakes/update', 'POST', {
            updates: [
                { id: 'intake-1', status: 'TAKEN', taken_at: new Date().toISOString() },
                { id: 'does-not-exist', status: 'TAKEN' }
            ]
        });

        expect(res.updated).toBe(1);
        expect(res.failed).toBe(1);
        expect(res.failures).toEqual([{ id: 'does-not-exist', reason: 'not_found_or_forbidden' }]);

        const meds = await window.apiCall('/api/medications');
        expect(meds[0].inventory_count).toBe(4);
    });

    it('history filters by med_id', async () => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [seedMedication({ recordId: 1 }), seedMedication({ recordId: 2, name: 'Lisinopril' })],
                intake: [
                    seedIntake({ recordId: 'i-1', medication_id: 1 }),
                    seedIntake({ recordId: 'i-2', medication_id: 2 })
                ]
            }
        });
        const { window } = env;

        const all = await window.apiCall('/api/history?days=0');
        expect(all).toHaveLength(2);

        const filtered = await window.apiCall('/api/history?days=0&med_id=2');
        expect(filtered).toHaveLength(1);
        expect(filtered[0].medication_id).toBe(2);
    });
});

describe('cloud shim contract — reminder horizon recompute-and-upload (web/domain/reminders.js)', () => {
    let env;

    beforeEach(() => {
        vi.useFakeTimers();
        pushSchedule.mockClear();
    });

    afterEach(() => {
        if (env) env.cleanup();
        env = null;
        vi.useRealTimers();
    });

    // bd med-tc1.3 — scheduleReminderRecompute keys its 2s debounce off the shim
    // ctx, and the harness makes a fresh ctx per env, so nothing ever cleared a
    // prior env's timer. On a loaded runner (where 2s elapses inside a suite) a
    // timer from an earlier test fired during a later one and called the shared
    // pushSchedule mock — the later test then saw "called 2 times, but got 1",
    // or read the stale empty-entry call as its own. Teardown must cancel it.
    it('tearing down an env cancels its pending debounced push (no cross-test leak)', async () => {
        const stale = loadCloudShimFrontendEnv({
            realRecompute: true,
            seedRecords: { medication: [seedMedication({ inventory_count: 5 })] }
        });
        await stale.window.apiCall('/api/medication/reminder/toggle', 'POST', { enabled: true });
        stale.cleanup(); // the debounce is still pending here

        await vi.advanceTimersByTimeAsync(2100);

        expect(pushSchedule).not.toHaveBeenCalled();
    });

    it('a mutating med route re-emits a debounced push carrying only the forward slot fire, never a client re-reminder (med-eas.74)', async () => {
        // Re-reminders moved server-side to the relay, so the client-uploaded
        // schedule for a still-PENDING dose 2h ago must contain the forward
        // primary slot fire but NO hourly "REMINDER" nag entries.
        env = loadCloudShimFrontendEnv({
            realRecompute: true,
            seedRecords: {
                medication: [seedMedication({ recordId: 1, schedule: '08:00', inventory_count: 5 })],
                intake: [seedIntake({
                    recordId: 'intake-1', medication_id: 1, scheduled_at: new Date(Date.now() - 2 * HOUR_MS).toISOString()
                })]
            }
        });
        const { window } = env;

        // Any mutating med route schedules a debounced recompute+push
        // (apishim.js's scheduleReminderRecompute) — the reminder-pref
        // toggle is a convenient one that doesn't itself touch the intake.
        await window.apiCall('/api/medication/reminder/toggle', 'POST', { enabled: true });
        await vi.advanceTimersByTimeAsync(2100);
        expect(pushSchedule).toHaveBeenCalledTimes(1);
        const entries = pushSchedule.mock.calls[0][1];
        expect(entries.some((e) => e.kind === 'medication')).toBe(true);
        expect(entries.filter((e) => e.text.includes('REMINDER'))).toHaveLength(0);

        // Confirming still re-runs the debounced push (mutations recompute).
        await window.apiCall('/api/medications/confirm-schedule', 'POST', { intake_ids: ['intake-1'] });
        await vi.advanceTimersByTimeAsync(2100);
        expect(pushSchedule).toHaveBeenCalledTimes(2);
        expect(pushSchedule.mock.calls[1][1].filter((e) => e.text.includes('REMINDER'))).toHaveLength(0);
    });

    // bd med-4j49: a snooze fires at its end through the one horizon — web push,
    // Telegram and the device scheduler alike — with its own slot's callback,
    // however old the slot; the relay's hourly chain is reconciled with it.
    it('a snoozed dose from yesterday fires at its snooze end with its slot callback; the relay chain keeps nagging only still-due slot-mates', async () => {
        const slotMs = Math.floor((Date.now() - 26 * HOUR_MS) / 60000) * 60000;
        const slotIso = new Date(slotMs).toISOString();
        env = loadCloudShimFrontendEnv({
            realRecompute: true,
            seedRecords: {
                medication: [
                    seedMedication({ recordId: 1, name: 'Metformin' }),
                    seedMedication({ recordId: 2, name: 'Aspirin' })
                ],
                intake: [
                    seedIntake({ recordId: 'intake-a', medication_id: 1, scheduled_at: slotIso }),
                    seedIntake({ recordId: 'intake-b', medication_id: 2, scheduled_at: slotIso })
                ]
            }
        });
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        try {
            await window.apiCall('/api/doses/act', 'POST', { action: 'snooze', occ_ids: ['intake-a'], minutes: 10 });
            const endUnix = Math.floor((Date.now() + 10 * 60 * 1000) / 1000);
            // Med 2 is still due: the chain keeps its own fire time, naming only med 2.
            await vi.waitFor(() => expect(refire('rearm-refire')).toEqual([
                { callback: `s:${slotMs / 1000}`, med_ids: '2', keep_fire_at: true }
            ]));
            expect(refire('cancel-refire')).toEqual([]);

            await vi.advanceTimersByTimeAsync(2100);
            const entries = pushSchedule.mock.calls.at(-1)[1].filter((e) => e.kind === 'medication');
            // The snooze-end reminder also names the still-due slot-mate: the
            // chain it restarts is slot-wide.
            expect(entries).toEqual([expect.objectContaining({
                fireAtUnix: endUnix, callback: `s:${slotMs / 1000}`, medicationIds: [1, 2]
            })]);
            // The device scheduler (local mode, the iOS shell) reads the same entries.
            expect(localNotificationItems(entries, { delivery: 'webpush' }, Math.floor(Date.now() / 1000)))
                .toEqual(expect.arrayContaining([expect.objectContaining({ fireAtUnix: endUnix })]));

            // The still-due mate is taken: only a snoozed dose is left, so the
            // chain stops until the snooze-end reminder restarts it.
            await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: ['intake-b'] });
            await vi.waitFor(() => expect(refire('cancel-refire')).toEqual([
                expect.objectContaining({ callback: `s:${slotMs / 1000}` })
            ]));
        } finally {
            delete globalThis.fetch;
        }
    });

    // Two snooze ends in one recent slot fire separately: the first names only
    // the dose open by then, so the relay chain its send starts (tg_med_ids)
    // never nags or confirms the mate snoozed for longer.
    it('two snooze ends in a recent slot reach web push and local mode at their own times, each naming only the doses open by then', async () => {
        const slotMs = Math.floor((Date.now() - 30 * 60 * 1000) / 60000) * 60000;
        const slotIso = new Date(slotMs).toISOString();
        env = loadCloudShimFrontendEnv({
            realRecompute: true,
            seedRecords: {
                medication: [
                    seedMedication({ recordId: 1, name: 'Metformin' }),
                    seedMedication({ recordId: 2, name: 'Aspirin' })
                ],
                intake: [
                    seedIntake({ recordId: 'intake-a', medication_id: 1, scheduled_at: slotIso }),
                    seedIntake({ recordId: 'intake-b', medication_id: 2, scheduled_at: slotIso })
                ]
            }
        });
        const { window } = env;
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        globalThis.fetch = fetchMock;
        const refire = (path) => fetchMock.mock.calls.filter(([url]) => url === `/api/telegram/${path}`)
            .map(([, init]) => JSON.parse(init.body));
        try {
            await window.apiCall('/api/doses/act', 'POST', { action: 'snooze', occ_ids: ['intake-a'], minutes: 10 });
            await window.apiCall('/api/doses/act', 'POST', { action: 'snooze', occ_ids: ['intake-b'], minutes: 120 });
            const nowUnix = Math.floor(Date.now() / 1000);
            // Nothing in the slot is due any more: the live chain stops.
            // The snooze-end upload goes out alongside that cancel, not after
            // the 2s debounce a quick app close would drop: vi.waitFor advances
            // the fake clock 50ms per poll, well short of 2s.
            const nowMs = Date.now();
            await vi.waitFor(() => {
                expect(refire('cancel-refire')).toEqual([
                    expect.objectContaining({ callback: `s:${slotMs / 1000}` })
                ]);
                expect(pushSchedule.mock.calls.at(-1)?.[1].filter((e) => e.kind === 'medication')).toHaveLength(2);
            });
            expect(Date.now() - nowMs).toBeLessThan(2000);
            const entries = pushSchedule.mock.calls.at(-1)[1].filter((e) => e.kind === 'medication');
            expect(entries).toEqual([
                expect.objectContaining({ fireAtUnix: nowUnix + 600, callback: `s:${slotMs / 1000}`, medicationIds: [1] }),
                expect.objectContaining({ fireAtUnix: nowUnix + 7200, callback: `s:${slotMs / 1000}`, medicationIds: [1, 2] })
            ]);
            const local = localNotificationItems(entries, { delivery: 'webpush' }, nowUnix);
            expect(local.slice(0, 2).map((i) => i.fireAtUnix)).toEqual([nowUnix + 600, nowUnix + 7200]);
            expect(local[0].body).toContain('Metformin');
            expect(local[0].body).not.toContain('Aspirin');
            expect(local[1].body).toContain('Aspirin');
        } finally {
            delete globalThis.fetch;
        }
    });
});
