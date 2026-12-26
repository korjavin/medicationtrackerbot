// bd med-76c.2 part 2 — applying a sealed Telegram tap through the real intake
// domain. These run against createIntakeDomain (not a stub) because the two
// properties that matter — a re-drain converging instead of double-decrementing
// inventory, and a 09:00 tap recording 09:00 — are properties of that domain's
// behavior, not of this module's bookkeeping.
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIntakeDomain, dosesAtInstant, earlyDoseQuestion, earlyDoseText } from '../../../domain/medintake.js';
import { boundary } from '../../../domain/lineage.js';
import { createMedicationsDomain } from '../../../domain/medications.js';
import { createTrackersDomain } from '../../../domain/trackers.js';
import { createTzPlanDomain } from '../../../domain/tzplan.js';
import { applyIntakeSlotAction, OUT_OF_DATE_TEXT, applyWorkoutSessionAction, applyMeasureReminderAction, applyTGCommand, applyTGPhoto, applyTGText as applyClaimedTGText, createInboxApplier, createInboxRouter, makeTGPrefsPort, makeTGHistoryPort, INTAKE_SLOT_ACTION, TG_COMMAND, TG_PHOTO, TG_TEXT, VITALS_IMPORT, WORKOUT_SESSION_ACTION, MEASURE_REMINDER_ACTION } from '../inbox-apply.js';
import { createRemindersDomain, DONT_BUG_MS } from '../../../domain/reminders.js';
import { createTGAgent } from '../tg-agent.js';
import { createBPDomain } from '../../../domain/bp.js';
import { createWeightDomain } from '../../../domain/weight.js';
import { createNotesDomain } from '../../../domain/notes.js';
import { createFoodDomain } from '../../../domain/food.js';
import { createFoodAIDomain } from '../../../domain/foodai.js';
import { createActivityAIDomain } from '../../../domain/activityai.js';
import { createWorkoutDomain } from '../../../domain/workout.js';
import { createVitalsDomain } from '../../../domain/vitals.js';
import { TRIALCONSENT_VERSIONS } from '../../../domain/settings.js';
import { vaultToRecords } from '../../../domain/vault.js';
import { withMaterializationStopped, MaterializationPausedError } from '../materialize-gate.js';
import { commandToken, parseCommand } from '../../../domain/tgcommand.js';
import { drainNotificationActions, heldForPull, notLoggedCopy } from '../notification-actions.js';

// The free-text tests below run on one page; the claim has its own suite, "one
// free-text message is processed once" (bd med-w6gx.62).
const applyTGText = (event, id, opts) => applyClaimedTGText(event, id, { claim: async () => 'mine', ...opts });

const SLOT_UNIX = 1767225600; // 2026-01-01T00:00:00Z
const SLOT_ISO = new Date(SLOT_UNIX * 1000).toISOString();
const TAP_UNIX = SLOT_UNIX + 600; // tapped 10 minutes after the dose was due
const DRAIN_MS = (SLOT_UNIX + 4 * 3600) * 1000; // app first opened 4h later
// The account's ledger cut, a day before the slot: regeneration starts at the
// cut instant (bd med-wi09.12), so a vault with no cut row regenerates nothing
// before "now".
const CUT_BEFORE_SLOT = [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date((SLOT_UNIX - 86400) * 1000).toISOString() }];
// A cut the day after the slot: the slot's day is wholly before the cut, where
// stored rows are the whole truth. The drift tests pin that pre-cut path — a
// drifted row is an old client's materialization. From the cut day on a slot is
// covered only by a row at its own instant, so a drifted row there sits next to
// the regenerated dose (N5, known; bd med-wi09.12).
const CUT_AFTER_SLOT_DAY = [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date((SLOT_UNIX + 86400) * 1000).toISOString() }];

// The assistant's fixed replies, word for word (bd med-w6gx.55).
const DONE_TEXT = '✅ Done.';
const SAVED_LINE = '✅ Updated in the app.'; // detailed only (bd med-w6gx.57)
const NO_MATCH = 'This reminder no longer matches your schedule. Check your log in the app.'; // bd med-0499
const ALREADY_TEXT = 'Already recorded. Nothing was changed. If you meant another dose, log it in the app.'; // bd med-w6gx.60
const NO_RECORD_LINE = 'No health record was changed.'; // detailed only
const NOTED_TEXT = `Noted. ${NO_RECORD_LINE}`;
const NOTHING_LINE = 'ℹ️ Your message didn\'t change anything in the app.'; // detailed only (bd med-wedn)
const NOT_SAVED_TEXT = 'Not saved. Try again, or log it in the app.';
const PARTLY_SAVED_TEXT = 'Not everything was saved. Check the app before you send it again.';
const UNSURE_TEXT = 'This may not have been saved. Check the app before you send it again.';
const CONSENT_TEXT = 'Not saved yet. Tap Allow, then send your message again.';
const NOTHING_SAVED_TEXT = 'Nothing new was saved. It may already be recorded: check the app before you log or take anything again. If you asked a question, open the app: answers aren\'t shown here while notifications are private.';

// Records port over an in-memory map, keyed by recordId within each type.
function fakeRecords(seed = {}) {
    const store = JSON.parse(JSON.stringify(seed));
    return {
        dump: () => store,
        list: async (type) => (store[type] || []).map((r) => ({ ...r })),
        // Mirrors sync.js recordsPort.listRaw: tombstones included, for the
        // readers whose state includes "deliberately deleted" (bd med-w0fe).
        listRaw: async (type) => (store[type] || []).map((r) => ({ ...r })),
        // rowsFor mirrors sync.js writeRecord: rows saved in the record's own
        // transaction (bd med-2cxg); ifAbsent is putIfAbsent's.
        put: async (type, record, rowsFor) => {
            const lay = (t, r) => {
                store[t] = (store[t] || []).filter((x) => x.recordId !== r.recordId);
                store[t].push({ ...r });
            };
            lay(type, record);
            for (const { recordType: t, record: row, ifAbsent } of rowsFor ? rowsFor(record) : []) {
                if (!ifAbsent || !(store[t] || []).some((x) => x.recordId === row.recordId)) lay(t, row);
            }
            return record;
        },
        // Mirrors sync.js recordsPort.putIfAbsent (bd med-qhpu) — the raw slot
        // decides, and the stored winner comes back either way.
        putIfAbsent: async (type, record) => {
            const existing = (store[type] || []).find((r) => r.recordId === record.recordId);
            if (existing) return { ...existing };
            store[type] = store[type] || [];
            store[type].push({ ...record });
            return record;
        },
        // Mirrors sync.js recordsPort.putIfUnchanged: only over the version read.
        putIfUnchanged: async (type, record, expected) => {
            const i = (store[type] || []).findIndex((r) => r.recordId === record.recordId);
            if (i < 0 || store[type][i].clientTs !== expected.clientTs) return i < 0 ? null : { ...store[type][i] };
            store[type][i] = { ...record, clientTs: (expected.clientTs || 0) + 1 };
            return { ...store[type][i] };
        },
        del: async (type, id) => {
            store[type] = (store[type] || []).filter((r) => r.recordId !== id);
        },
        // Mirrors sync.js recordsPort: inclusive primary-key range, live only —
        // what vitals.readSamples uses to bound its day-batch window.
        listRange: async (type, fromId, toId) => (store[type] || [])
            .filter((r) => !r.deleted && r.recordId >= fromId && r.recordId <= toId)
            .map((r) => ({ ...r })),
    };
}

// Two meds due at the same instant — the whole reason callback_data is
// slot-scoped rather than intake-scoped.
function seed() {
    return {
        medication: [
            { recordId: 'med-a', deleted: false, name: 'Lisinopril', dosage: '10mg', schedule: '', inventory_count: 30 },
            { recordId: 'med-b', deleted: false, name: 'Metformin', dosage: '500mg', schedule: '', inventory_count: 20 },
        ],
        intake: [
            { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            { recordId: `intake-med-b-${SLOT_UNIX}`, deleted: false, medication_id: 'med-b', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            // A different slot must be left alone.
            { recordId: `intake-med-a-${SLOT_UNIX + 43200}`, deleted: false, medication_id: 'med-a', scheduled_at: new Date((SLOT_UNIX + 43200) * 1000).toISOString(), status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
        ],
    };
}

function domainFor(records, now) {
    return createIntakeDomain({ records, now, timeZone: 'UTC' });
}

// The relay seals the med identity the reminder row carried into every tap
// (med-kbpf), so a slot event names its meds. medsNamed() overrides that set for
// the tests that need a different one.
const confirmEvent = { kind: INTAKE_SLOT_ACTION, slot_unix: SLOT_UNIX, action: 'confirm', at_unix: TAP_UNIX, medication_ids: ['med-a', 'med-b'] };
const snoozeEvent = { kind: INTAKE_SLOT_ACTION, slot_unix: SLOT_UNIX, action: 'snooze', at_unix: TAP_UNIX, medication_ids: ['med-a', 'med-b'] };
const medsNamed = (event, medication_ids) => ({ ...event, medication_ids });

describe('inbox-apply.js — a Telegram Confirm/Snooze tap', () => {
    it('confirms every med due at the slot, backdated to the tap, not to the drain', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        await applyIntakeSlotAction(confirmEvent, { intake: domainFor(records, now), records, now });

        const intakes = await records.list('intake');
        const atSlot = intakes.filter((i) => i.scheduled_at === SLOT_ISO);
        expect(atSlot).toHaveLength(2);
        for (const i of atSlot) {
            expect(i.status).toBe('TAKEN');
            // Rule 4: the tap's instant, hours before this drain ran.
            expect(Date.parse(i.taken_at)).toBe(TAP_UNIX * 1000);
            expect(Date.parse(i.taken_at)).toBeLessThan(DRAIN_MS);
        }

        // The 12h-later dose is untouched.
        const other = intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX + 43200}`);
        expect(other.status).toBe('PENDING');

        // Inventory decremented once per confirmed med.
        const meds = await records.list('medication');
        expect(meds.find((m) => m.recordId === 'med-a').inventory_count).toBe(29);
        expect(meds.find((m) => m.recordId === 'med-b').inventory_count).toBe(19);
    });

    // bd med-wi09.11 / med-944k — the tap is stamped rev 1 / via telegram; after
    // an in-app undo (rev 2, UNTAKEN, acted after the tap) a re-drained copy of
    // the same tap is older than that undo and changes nothing.
    it('a callback writes rev 1 via telegram, and a re-drained tap never undoes an in-app undo', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const tg = createIntakeDomain({ records, now, timeZone: 'UTC', via: 'telegram' });
        const tapA = medsNamed(confirmEvent, ['med-a']);
        const id = `intake-med-a-${SLOT_UNIX}`;
        await applyIntakeSlotAction(tapA, { intake: tg, records, now });
        expect((await records.list('intake')).find((i) => i.recordId === id))
            .toMatchObject({ status: 'TAKEN', rev: 1, via: 'telegram', tz: 'UTC' });

        await domainFor(records, now).act({ occIds: [id], action: 'undo' });
        await applyIntakeSlotAction(tapA, { intake: tg, records, now });
        expect((await records.list('intake')).find((i) => i.recordId === id))
            .toMatchObject({ status: 'UNTAKEN', rev: 2, via: 'app' });
        expect((await records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(30);
    });

    // Two meds due at the same instant, seeded with a REAL schedule and NO
    // intake rows (bd med-wi09.12: nothing stores a PENDING prediction): the
    // projection lists both doses, and Confirm must record BOTH at their exact
    // ids.
    it('confirms every med at its exact id when the slot had no intake rows yet', async () => {
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'Metformin', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 20 },
            ],
            intake: [],
            ledgercut: CUT_BEFORE_SLOT,
        });
        const now = () => DRAIN_MS;
        await applyIntakeSlotAction(confirmEvent, { intake: domainFor(records, now), records, now });

        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        expect(atSlot).toHaveLength(2);
        for (const i of atSlot) expect(i.status).toBe('TAKEN');
    });

    // The silent-revert regression (bd med-d4w) is gone at the root (bd
    // med-wi09.12): a device whose mirror predates the tap no longer writes a
    // PENDING row for the slot at all — it only shows the dose as due until
    // the confirm syncs in.
    it('a device that missed the confirm shows the dose as due and writes nothing', async () => {
        const med = { recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 };
        const now = () => DRAIN_MS;

        // Device A drained the Telegram tap and holds the confirmed dose.
        const deviceA = fakeRecords({ medication: [med], intake: [], ledgercut: CUT_BEFORE_SLOT });
        await applyIntakeSlotAction(confirmEvent, { intake: domainFor(deviceA, now), records: deviceA, now });
        const confirmed = (await deviceA.list('intake')).find((i) => i.scheduled_at === SLOT_ISO);
        expect(confirmed.status).toBe('TAKEN');

        // Device B was closed through all of it: same med, no intake rows yet.
        const deviceB = fakeRecords({ medication: [med], intake: [], ledgercut: CUT_BEFORE_SLOT });
        const due = await domainFor(deviceB, now).occurrences({ fromMs: SLOT_UNIX * 1000, toMs: DRAIN_MS });
        expect(due.map((r) => [r.occId, r.state])).toEqual([[confirmed.recordId, 'due']]);
        expect(await deviceB.list('intake')).toEqual([]);
    });

    // bd med-wi09.4 — reminder actions resolve exact ids only. One med's dose
    // sits 8min off the slot the reminder was built from: the old band fallback
    // confirmed it, which could be a different dose. Now the on-slot med is
    // confirmed, the drifted one is left alone, the message says "out of date"
    // and the app is handed the MT6 landing for that med, nothing preselected.
    it('a drifted slot does not confirm the neighbour: out of date + MT6 landing', async () => {
        const driftedIso = new Date((SLOT_UNIX + 8 * 60) * 1000).toISOString(); // 8min: inside the 10min band
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'Metformin', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 20 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                // med-b's dose drifted 8min past the callback slot (cluster window).
                { recordId: `intake-med-b-drift`, deleted: false, medication_id: 'med-b', scheduled_at: driftedIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
            ledgercut: CUT_AFTER_SLOT_DAY,
        });
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction({ ...confirmEvent, message_id: 3 }, { intake: domainFor(records, now), records, now, editReply, onOutOfDate });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(intakes.find((i) => i.recordId === 'intake-med-b-drift').status).toBe('PENDING');
        expect(intakes.some((i) => i.recordId === `intake-med-b-${SLOT_UNIX}`)).toBe(false);
        expect((await records.list('medication')).find((m) => m.recordId === 'med-b').inventory_count).toBe(20);
        expect(editReply).toHaveBeenCalledWith(3, `✅ Confirmed 1 medication.\n⚠️ 1 medication not recorded. ${NO_MATCH}`);
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-b', scheduled: SLOT_ISO, count: 1 });
    });

    // The deleted dose: the user removed this slot, so the tap is a silent
    // no-op for that med — not "out of date", and no landing.
    it('a tombstoned slot id is a silent no-op for that med', async () => {
        const s = seed();
        s.intake[0] = { ...s.intake[0], deleted: true };
        const records = fakeRecords(s);
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction({ ...confirmEvent, message_id: 8 }, { intake: domainFor(records, now), records, now, editReply, onOutOfDate });

        const intakes = await records.listRaw('intake');
        const a = intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`);
        expect(a).toMatchObject({ deleted: true, status: 'PENDING' });
        expect(intakes.find((i) => i.recordId === `intake-med-b-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect((await records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(30);
        expect(editReply).toHaveBeenCalledWith(8, '✅ Confirmed 1 medication.');
        expect(onOutOfDate).not.toHaveBeenCalled();
    });

    // An old client's post-cut PENDING prediction at a slot a schedule edit
    // removed: the projection hides it, so the exact-id row does not count — the
    // tap is out of date and logs nothing.
    it('an orphaned stored prediction at the exact id is out of date, not confirmed', async () => {
        const orphanUnix = SLOT_UNIX + 3600; // DAILY runs at 00:00 only
        const records = fakeRecords({
            medication: [{ recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 }],
            intake: [{ recordId: `intake-med-a-${orphanUnix}`, deleted: false, medication_id: 'med-a', scheduled_at: new Date(orphanUnix * 1000).toISOString(), status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' }],
            ledgercut: CUT_BEFORE_SLOT,
        });
        const now = () => DRAIN_MS;
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction(
            { ...medsNamed(confirmEvent, ['med-a']), slot_unix: orphanUnix, at_unix: orphanUnix + 60 },
            { intake: domainFor(records, now), records, now, onOutOfDate },
        );

        expect((await records.list('intake'))[0].status).toBe('PENDING');
        expect((await records.list('medication'))[0].inventory_count).toBe(30);
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-a', scheduled: new Date(orphanUnix * 1000).toISOString(), count: 1 });
    });

    // A stored row for the named med at that very second under another id (a
    // vault-imported tz_step dose) is the same dose: the projection resolves it.
    it('resolves a legacy-id row for the named med at the exact slot instant', async () => {
        const records = fakeRecords({
            medication: seed().medication,
            intake: [{ recordId: `intake-med-a-${SLOT_UNIX}-tz_step`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'tz_step' }],
        });
        const now = () => DRAIN_MS;
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now, onOutOfDate });

        expect((await records.list('intake'))[0].status).toBe('TAKEN');
        expect(onOutOfDate).not.toHaveBeenCalled();
    });

    // R3 (bd med-wi09.4): the device clock trails the relay's, so the drain runs
    // before the slot instant — the dose is still a forecast with no row. The
    // callback confirms it at its exact id (confirm-or-create), never a no-op.
    it('confirms a forecast dose with no row yet at its exact id when the drain beats the slot', async () => {
        const records = fakeRecords({
            medication: [{ recordId: 'med-a', deleted: false, name: 'A', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 }],
            intake: [],
            ledgercut: CUT_BEFORE_SLOT,
        });
        const now = () => SLOT_UNIX * 1000 - 5000;
        const onOutOfDate = vi.fn();
        const cancelRefire = vi.fn();
        await applyIntakeSlotAction(
            { ...medsNamed(confirmEvent, ['med-a']), at_unix: SLOT_UNIX - 2 },
            { intake: domainFor(records, now), records, now, onOutOfDate, cancelRefire },
        );

        const row = (await records.list('intake')).find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`);
        expect(row).toMatchObject({ status: 'TAKEN', scheduled_at: SLOT_ISO });
        expect(onOutOfDate).not.toHaveBeenCalled();
        expect(cancelRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000);
    });

    // The opposite failure the drift fallback must NOT cause: a med due at a
    // genuinely different time of day is its OWN message (grouped by exact slot)
    // and is not among the ids this reminder named, so tapping Confirm here must
    // not touch it — even though 4h sits well inside its 14.4h band.
    it('does not confirm a med the reminder did not name, hours away from the slot', async () => {
        const otherIso = new Date((SLOT_UNIX + 4 * 3600) * 1000).toISOString(); // 4h later, own message
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'Morning', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'Afternoon', schedule: '{"type":"daily","times":["04:00"]}', inventory_count: 20 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-b-other', deleted: false, medication_id: 'med-b', scheduled_at: otherIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        // The 4h-away dose belongs to its own reminder — untouched by this tap.
        expect(intakes.find((i) => i.recordId === 'intake-med-b-other').status).toBe('PENDING');
        expect((await records.list('medication')).find((m) => m.recordId === 'med-b').inventory_count).toBe(20);
    });

    // Medication safety, boundary: a dose belonging to a med this reminder did NOT
    // name stays PENDING and is re-reminded (a safe false-negative) rather than
    // risking a false adherence record — a false-positive is worse for meds, and
    // identity is what draws the line.
    it('leaves an unnamed med\'s nearby dose PENDING (safe re-reminder, not a false confirm)', async () => {
        const farIso = new Date((SLOT_UNIX + 3600) * 1000).toISOString(); // 1h: outside the 10min band
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'Metformin', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 20 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-b-far', deleted: false, medication_id: 'med-b', scheduled_at: farIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        const rearmRefire = vi.fn();
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now, rearmRefire });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(intakes.find((i) => i.recordId === 'intake-med-b-far').status).toBe('PENDING');
        // ...and that dose is not this reminder's business, so the chain the tap
        // already cancelled server-side is not re-armed for it (bd med-kbpf).
        expect(rearmRefire).not.toHaveBeenCalled();
    });

    // Rule 2. The mailbox is at-least-once: a crash between the vault write and
    // the ack re-delivers this exact event. It must converge, not double-count.
    it('re-applying the same event converges instead of double-decrementing inventory', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;

        await applyIntakeSlotAction(confirmEvent, { intake: domainFor(records, now), records, now });
        await applyIntakeSlotAction(confirmEvent, { intake: domainFor(records, now), records, now });

        const meds = await records.list('medication');
        expect(meds.find((m) => m.recordId === 'med-a').inventory_count).toBe(29); // not 28
        expect(meds.find((m) => m.recordId === 'med-b').inventory_count).toBe(19);

        const takenAt = (await records.list('intake'))
            .filter((i) => i.scheduled_at === SLOT_ISO)
            .map((i) => Date.parse(i.taken_at));
        expect(takenAt).toEqual([TAP_UNIX * 1000, TAP_UNIX * 1000]);
    });

    it('snoozes from the tap instant, not from the drain', async () => {
        const records = fakeRecords(seed());
        // Drain runs 1 minute after the tap, so the 10-minute window is still open.
        const now = () => (TAP_UNIX + 60) * 1000;
        await applyIntakeSlotAction(snoozeEvent, { intake: domainFor(records, now), records, now });

        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        for (const i of atSlot) {
            expect(i.status).toBe('PENDING');
            // snoozed_until lands ~10min after the TAP (domain adds the remaining
            // minutes to its own now), never 10min after the drain.
            expect(Date.parse(i.snoozed_until)).toBe((TAP_UNIX + 600) * 1000);
            // med-inf4.13: the snooze branch is stamped at the tap too; clientTs is the write's.
            expect(Date.parse(i.snoozed_at)).toBe(TAP_UNIX * 1000);
            expect(i.clientTs).toBe(now());
        }
    });

    // med-inf4.13: tapped Snooze at T, snoozed in the app on another device at
    // T+15 for an hour, replayed at T+20 — the newer in-app snooze stands.
    it('a replayed snooze never replaces a newer snooze', async () => {
        const s = seed();
        const newer = { snoozed_at: new Date((TAP_UNIX + 15 * 60) * 1000).toISOString(), snoozed_until: new Date((TAP_UNIX + 75 * 60) * 1000).toISOString() };
        s.intake = s.intake.map((i) => (i.scheduled_at === SLOT_ISO ? { ...i, ...newer } : i));
        const records = fakeRecords(s);
        const now = () => (TAP_UNIX + 20 * 60) * 1000;
        await applyIntakeSlotAction(snoozeEvent, { intake: domainFor(records, now), records, now });

        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        expect(atSlot).toHaveLength(2);
        for (const i of atSlot) expect(i).toMatchObject(newer);
    });

    describe('domain snooze(id, minutes, atMs) (med-inf4.13)', () => {
        const id = `intake-med-a-${SLOT_UNIX}`;
        const nowMs = (TAP_UNIX + 20 * 60) * 1000;
        const rowOf = async (records) => (await records.list('intake')).find((i) => i.recordId === id);

        it('a row snoozed after the press: writes nothing, returns the standing snooze', async () => {
            const s = seed();
            const until = new Date((TAP_UNIX + 75 * 60) * 1000).toISOString();
            s.intake[0] = { ...s.intake[0], snoozed_at: new Date((TAP_UNIX + 15 * 60) * 1000).toISOString(), snoozed_until: until, clientTs: 5 };
            const records = fakeRecords(s);
            const put = vi.spyOn(records, 'put');
            const res = await domainFor(records, () => nowMs).snooze(id, 10, TAP_UNIX * 1000);
            expect(put).not.toHaveBeenCalled();
            expect(res).toEqual({ status: 'snoozed', snoozed_until: until });
            expect((await rowOf(records)).clientTs).toBe(5);
        });

        it('no earlier snooze: snoozed_at is the press, clamped to now', async () => {
            const records = fakeRecords(seed());
            await domainFor(records, () => nowMs).snooze(id, 10, TAP_UNIX * 1000);
            expect(Date.parse((await rowOf(records)).snoozed_at)).toBe(TAP_UNIX * 1000);
            const ahead = fakeRecords(seed());
            await domainFor(ahead, () => nowMs).snooze(id, 10, nowMs + 60_000); // a press clock ahead
            expect(Date.parse((await rowOf(ahead)).snoozed_at)).toBe(nowMs);
        });

        it('an in-app snooze (no atMs) stamps now and is never skipped, as before', async () => {
            const s = seed();
            s.intake[0] = { ...s.intake[0], snoozed_at: new Date(nowMs + 60_000).toISOString(), snoozed_until: new Date(nowMs + 120_000).toISOString() };
            const records = fakeRecords(s);
            await domainFor(records, () => nowMs).snooze(id, 10);
            const row = await rowOf(records);
            expect(Date.parse(row.snoozed_at)).toBe(nowMs);
            expect(Date.parse(row.snoozed_until)).toBe(nowMs + 10 * 60_000);
        });
    });

    it('ignores a snooze whose window already elapsed while the app was closed', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS; // hours after the tap
        await applyIntakeSlotAction(snoozeEvent, { intake: domainFor(records, now), records, now });

        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        for (const i of atSlot) {
            expect(i.snoozed_until).toBeNull(); // a snooze into the past is meaningless
            expect(i.status).toBe('PENDING');
        }
    });

    // Rule 3: two unlocked devices may drain the same event at once. Both see a
    // PENDING intake, both call confirm; the loser gets the domain's not_pending
    // guard. That is convergence, not failure — it must not strand the event.
    it('swallows the domain not_pending throw a concurrent drainer causes', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const real = domainFor(records, now);
        const notPending = () => Object.assign(new Error('intake is not pending'), { code: 'not_pending' });
        const raced = {
            occurrences: real.occurrences,
            getIntake: real.getIntake,
            // The other drainer lands the dose first; this one loses the race.
            confirm: vi.fn(async (id, at) => { await real.confirm(id, at); throw notPending(); }),
            snooze: real.snooze,
        };

        await expect(
            applyIntakeSlotAction(confirmEvent, { intake: raced, records, now }),
        ).resolves.toEqual({ taken: [], wrote: 0, notLogged: [] }); // the other drainer's write, not this one's
        expect(raced.confirm).toHaveBeenCalledTimes(2);
    });

    // bd med-944k: not_pending is "already applied" only for a dose that IS
    // settled. On a dose still open it is a bug, and swallowing it is how a tap
    // vanished — it propagates, so the event stays queued.
    it('a not_pending on a dose still open propagates instead of acking the tap', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const real = domainFor(records, now);
        const refused = { ...real, confirm: async () => { throw Object.assign(new Error('intake is not pending'), { code: 'not_pending' }); } };
        await expect(applyIntakeSlotAction(confirmEvent, { intake: refused, records, now }))
            .rejects.toMatchObject({ code: 'not_pending' });
    });

    // ...but a real failure must propagate, so drainInbox leaves the event queued.
    it('propagates a genuine failure so the event stays queued', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const real = domainFor(records, now);
        const broken = {
            occurrences: real.occurrences,
            getIntake: real.getIntake,
            confirm: async () => { throw new Error('vault write failed'); },
            snooze: real.snooze,
        };

        await expect(
            applyIntakeSlotAction(confirmEvent, { intake: broken, records, now }),
        ).rejects.toThrow(/vault write failed/);
    });

    // bd med-o7zq.41: a restore replaces the store. A tap whose dose write read
    // the old medications lands before the replace starts, and a tap during
    // the replace writes nothing: it fails, so drainInbox leaves it queued.
    it('a store replace waits out a tap\'s dose write, and a tap during it stays queued', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const real = domainFor(records, now);
        let release;
        const held = new Promise((r) => { release = r; });
        const order = [];
        const slow = {
            ...real,
            occurrences: async (w) => { await held; const rows = await real.occurrences(w); order.push('doses'); return rows; },
        };
        const tap = applyIntakeSlotAction(confirmEvent, { intake: slow, records, now });
        const during = { ...real, occurrences: vi.fn(real.occurrences) };
        const replace = withMaterializationStopped(async () => {
            order.push('replace');
            await expect(applyIntakeSlotAction(confirmEvent, { intake: during, records, now }))
                .rejects.toThrow(MaterializationPausedError);
        });
        release();
        await tap;
        await replace;
        // The gated read lands before the replace; the receipt's read-only
        // re-read after the write may follow it.
        expect(order.slice(0, 2)).toEqual(['doses', 'replace']);
        expect(during.occurrences).not.toHaveBeenCalled();
    });

    // Bug 1: Confirm must edit the original reminder message to a receipt (which
    // also drops its inline buttons, since the edit sends no reply_markup).
    it('edits the reminder message with the count actually confirmed', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(
            { ...confirmEvent, message_id: 4242 },
            { intake: domainFor(records, now), records, now, editReply },
        );
        expect(editReply).toHaveBeenCalledWith(4242, expect.stringMatching(/Confirmed 2 medications/));
    });

    it('edits the reminder message to a snoozed receipt', async () => {
        const records = fakeRecords(seed());
        const now = () => (TAP_UNIX + 60) * 1000; // window still open
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(
            { ...snoozeEvent, message_id: 77 },
            { intake: domainFor(records, now), records, now, editReply },
        );
        expect(editReply).toHaveBeenCalledWith(77, expect.stringMatching(/Snoozed/));
    });

    // A flush-false re-queues the event (inbox.js) and a Telegram double-tap
    // queues a second callback: both re-run this applier. The second pass finds
    // every intake already TAKEN (applied === 0) and sends the same receipt again:
    // the double-tap has put "not recorded yet" back on the message (bd med-0499).
    it('repeats the confirm receipt when re-drained with nothing left pending', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        const evt = { ...confirmEvent, message_id: 4242 };
        await applyIntakeSlotAction(evt, { intake: domainFor(records, now), records, now, editReply });
        await applyIntakeSlotAction(evt, { intake: domainFor(records, now), records, now, editReply });
        expect(editReply.mock.calls).toEqual([[4242, '✅ Confirmed 2 medications.'], [4242, '✅ Confirmed 2 medications.']]);
    });

    it('respects generic verbosity in the confirm receipt', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(
            { ...confirmEvent, message_id: 1 },
            { intake: domainFor(records, now), records, now, editReply, verbosity: 'generic' },
        );
        expect(editReply).toHaveBeenCalledWith(1, '✅ Recorded.');
    });

    it('a failed message edit never fails the drain (record already in the vault)', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => { throw new Error('telegram down'); });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(
            applyIntakeSlotAction(
                { ...confirmEvent, message_id: 9 },
                { intake: domainFor(records, now), records, now, editReply },
            ),
        ).resolves.toHaveProperty('taken');
        warn.mockRestore();
        // The confirm still landed.
        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        for (const i of atSlot) expect(i.status).toBe('TAKEN');
    });

    it('confirming a slot with nothing pending is a no-op, not a throw', async () => {
        const records = fakeRecords({ medication: seed().medication, intake: [] });
        const now = () => DRAIN_MS;
        await expect(
            applyIntakeSlotAction(confirmEvent, { intake: domainFor(records, now), records, now }),
        ).resolves.toEqual({ taken: [], wrote: 0, notLogged: ['med-a', 'med-b'].map((medId) => ({ medId, reason: 'unresolved' })) });
    });

    // --- bd med-eas.67 / med-kbpf: confirm the reminder's NAMED meds by identity ---
    const DAILY = '{"type":"daily","times":["00:00"]}'; // minDoseInterval = 14.4h

    // A grouped 4-med reminder where one med's ONLY dose drifted hours off its
    // clock slot (a tz-plan/cluster step). The old interval fallback confirmed
    // it; since bd med-wi09.4 that is a guess, so the three on-slot meds are
    // confirmed and the drifted one is left for the user (out of date).
    it('confirms the on-slot meds of a grouped reminder and never a drifted course dose', async () => {
        const driftedIso = new Date((SLOT_UNIX - 2 * 3600) * 1000).toISOString(); // 2h: > band, < 14.4h interval
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'B', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-c', deleted: false, name: 'C', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-d', deleted: false, name: 'Coclav', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: `intake-med-b-${SLOT_UNIX}`, deleted: false, medication_id: 'med-b', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: `intake-med-c-${SLOT_UNIX}`, deleted: false, medication_id: 'med-c', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-d-drift', deleted: false, medication_id: 'med-d', scheduled_at: driftedIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
            ledgercut: CUT_AFTER_SLOT_DAY,
        });
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(
            { ...confirmEvent, message_id: 9, medication_ids: ['med-a', 'med-b', 'med-c', 'med-d'] },
            { intake: domainFor(records, now), records, now, editReply },
        );

        const intakes = await records.list('intake');
        for (const id of [`intake-med-a-${SLOT_UNIX}`, `intake-med-b-${SLOT_UNIX}`, `intake-med-c-${SLOT_UNIX}`]) {
            expect(intakes.find((i) => i.recordId === id).status).toBe('TAKEN');
        }
        expect(intakes.find((i) => i.recordId === 'intake-med-d-drift').status).toBe('PENDING');
        expect(editReply).toHaveBeenCalledWith(9, `✅ Confirmed 3 medications.\n⚠️ 1 medication not recorded. ${NO_MATCH}`);
    });

    // F5 (bd med-wi09.12), kept under exact-only resolution (med-wi09.4): the
    // tap only. The on-slot dose was already taken in the app; a later dose of
    // the same med sits inside the band and is due by the time the drain runs —
    // still not the dose this tap confirmed.
    it('never band-matches a dose scheduled after the tap, even one due by drain time', async () => {
        const laterIso = new Date((SLOT_UNIX + 3 * 3600) * 1000).toISOString(); // in band, after the tap
        const records = fakeRecords({
            medication: [{ recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 }],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'TAKEN', taken_at: SLOT_ISO, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-a-later', deleted: false, medication_id: 'med-a', scheduled_at: laterIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS; // 4h after the slot: the later dose is due now
        const rearmRefire = vi.fn();
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now, rearmRefire });

        expect((await records.list('intake')).find((i) => i.recordId === 'intake-med-a-later').status).toBe('PENDING');
        expect((await records.list('medication'))[0].inventory_count).toBe(30);
        expect(rearmRefire).not.toHaveBeenCalled();
    });

    // A false positive is the one thing the wider interval must never cause: a
    // PENDING dose of a med the reminder did NOT name (its own later message), and
    // a different dose of a named med ≥ its interval away, both stay untouched.
    it('never confirms a med the reminder did not name, nor a named med\'s far-off dose', async () => {
        const farIso = new Date((SLOT_UNIX + 20 * 3600) * 1000).toISOString(); // 20h: > med-a's 14.4h interval
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'B', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                // med-b is due right at the slot but was NOT named for it.
                { recordId: `intake-med-b-${SLOT_UNIX}`, deleted: false, medication_id: 'med-b', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                // med-a's tomorrow dose, past its own interval — a different dose.
                { recordId: 'intake-med-a-far', deleted: false, medication_id: 'med-a', scheduled_at: farIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(intakes.find((i) => i.recordId === `intake-med-b-${SLOT_UNIX}`).status).toBe('PENDING'); // not named
        expect(intakes.find((i) => i.recordId === 'intake-med-a-far').status).toBe('PENDING'); // far dose
    });

    // --- bd med-kbpf: who stops the slot's relay re-fire chain ---
    // The relay cancels the chain the instant the button is tapped — the tap is
    // the user's explicit statement, and the event now names the meds. The drain
    // only puts ONE re-fire back, and only when a med the message NAMED still has
    // a due dose after the tap has been applied.
    const slotDoseFixture = () => fakeRecords({
        medication: [
            { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
            { recordId: 'med-b', deleted: false, name: 'B', schedule: DAILY, inventory_count: 30 },
        ],
        intake: [
            { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            { recordId: `intake-med-b-${SLOT_UNIX}`, deleted: false, medication_id: 'med-b', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
        ],
    });

    it('never re-arms the chain when the tap settled every med it named', async () => {
        const records = slotDoseFixture();
        const now = () => DRAIN_MS;
        const rearmRefire = vi.fn();
        const cancelRefire = vi.fn();
        await applyIntakeSlotAction(confirmEvent, { intake: domainFor(records, now), records, now, rearmRefire, cancelRefire });

        for (const i of await records.list('intake')) expect(i.status).toBe('TAKEN');
        expect(rearmRefire).not.toHaveBeenCalled();
        // Backstop for a tap that raced the relay's successor insert.
        expect(cancelRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000);
    });

    // A med the message did NOT name is not this reminder's business: it has its
    // own reminder and its own chain, and re-arming for it would nag the user for
    // the dose they just confirmed until the relay's 6h cap.
    it('does not re-arm for a dose the reminder never named', async () => {
        const records = slotDoseFixture();
        const now = () => DRAIN_MS;
        const rearmRefire = vi.fn();
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now, rearmRefire });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(intakes.find((i) => i.recordId === `intake-med-b-${SLOT_UNIX}`).status).toBe('PENDING');
        expect(rearmRefire).not.toHaveBeenCalled();
    });

    // The case the re-arm exists for: a NAMED med's exact slot dose is still
    // open after the tap — here a confirm that returned without its write
    // landing left it PENDING. Without the re-arm the relay would stay silent
    // about it.
    // bd med-lmd6: the re-armed message names only the still-due med, and
    // only at detailed verbosity.
    it.each([
        ['detailed', '\u{1F48A} Time to take: B'], ['generic', '\u{1F48A} Medication time']
    ])('re-arms the chain, naming the meds still due, when a resolved dose is left over (%s)', async (verbosity, text) => {
        const records = slotDoseFixture();
        const now = () => DRAIN_MS;
        const real = domainFor(records, now);
        const raced = {
            ...real,
            confirm: async (id, at) => {
                if (id.startsWith('intake-med-b-')) return undefined;
                return real.confirm(id, at);
            },
        };
        const rearmRefire = vi.fn();
        const cancelRefire = vi.fn();
        await applyIntakeSlotAction(confirmEvent, { intake: raced, records, now, verbosity, rearmRefire, cancelRefire });

        expect(rearmRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000, ['med-b'], { text });
        expect(cancelRefire).not.toHaveBeenCalled();
    });

    // An out-of-date med is not due at this slot: re-arming would only repeat
    // the stale reminder, so the backstop cancel still runs.
    it('does not re-arm for an unresolved med — the chain stays cancelled', async () => {
        const records = slotDoseFixture();
        const now = () => DRAIN_MS;
        const rearmRefire = vi.fn();
        const cancelRefire = vi.fn();
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a', 'med-gone']), { intake: domainFor(records, now), records, now, rearmRefire, cancelRefire });

        expect(rearmRefire).not.toHaveBeenCalled();
        expect(cancelRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000);
    });

    it('never re-arms on a snooze — the relay already rescheduled that chain', async () => {
        const records = slotDoseFixture();
        const now = () => (TAP_UNIX + 60) * 1000;
        const rearmRefire = vi.fn();
        await applyIntakeSlotAction(snoozeEvent, { intake: domainFor(records, now), records, now, rearmRefire });

        expect(rearmRefire).not.toHaveBeenCalled();
    });

    // The deterministic `intake-<medId>-<slotUnix>` row IS the dose the reminder
    // was built from, so it wins over whatever happens to sit nearest in time.
    it('confirms the exact-id dose for the slot ahead of a nearer one in the band', async () => {
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                // The slot's own row, drifted 2h off its instant.
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: new Date((SLOT_UNIX - 2 * 3600) * 1000).toISOString(), status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                // A closer-in-time dose of the same med that is NOT this slot's row.
                { recordId: 'intake-med-a-other', deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(intakes.find((i) => i.recordId === 'intake-med-a-other').status).toBe('PENDING');
    });

    // An id the vault does not know (a med deleted since the reminder was pushed)
    // applies nothing, never widens the match to somebody else's dose, and says
    // the reminder is out of date.
    it('skips a named id the vault no longer has and says the reminder is out of date', async () => {
        const records = slotDoseFixture();
        const now = () => DRAIN_MS;
        const rearmRefire = vi.fn();
        const editReply = vi.fn(async () => {});
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction({ ...medsNamed(confirmEvent, ['med-gone']), message_id: 21 }, { intake: domainFor(records, now), records, now, rearmRefire, editReply, onOutOfDate });

        for (const i of await records.list('intake')) expect(i.status).toBe('PENDING');
        expect(rearmRefire).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(21, `⚠️ Not recorded. ${NO_MATCH}`);
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-gone', scheduled: SLOT_ISO, count: 1 });
    });

    // A tap with no identity at all: a reminder pushed by a pre-med-kbpf client,
    // or one so old the relay's chain (and the row that named the meds) is gone.
    // Guessing a band-wide set is exactly the false-positive risk this design
    // removed, so it applies NOTHING — but still answers the message.
    it('applies nothing and says so when the tap carries no medication identity', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const rearmRefire = vi.fn();
        await applyIntakeSlotAction(
            { kind: INTAKE_SLOT_ACTION, slot_unix: SLOT_UNIX, action: 'confirm', at_unix: TAP_UNIX, message_id: 13 },
            { intake: domainFor(records, now), records, now, editReply, rearmRefire },
        );

        for (const i of await records.list('intake')) expect(i.status).toBe('PENDING');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(editReply).toHaveBeenCalledWith(13, expect.stringMatching(/Nothing was due/));
        expect(rearmRefire).not.toHaveBeenCalled();
        // Generic verbosity never turns the no-op into "✅ Recorded." (Argus 6065).
        await applyIntakeSlotAction(
            { kind: INTAKE_SLOT_ACTION, slot_unix: SLOT_UNIX, action: 'confirm', at_unix: TAP_UNIX, message_id: 14 },
            { intake: domainFor(records, now), records, now, editReply, rearmRefire, verbosity: 'generic' },
        );
        expect(editReply).toHaveBeenCalledWith(14, expect.stringMatching(/Nothing was due/));
        warn.mockRestore();
    });

    // Exact only: when a named med has BOTH an on-slot and a drifted PENDING dose,
    // only the slot's own dose is acted on — never the neighbour.
    it('confirms only the exact slot dose of a named med, never its drifted neighbour', async () => {
        const driftedIso = new Date((SLOT_UNIX - 2 * 3600) * 1000).toISOString(); // 2h: in band, farther than the on-slot dose
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-a-drift', deleted: false, medication_id: 'med-a', scheduled_at: driftedIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now });

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN'); // the slot's own dose
        expect(intakes.find((i) => i.recordId === 'intake-med-a-drift').status).toBe('PENDING'); // not double-confirmed
    });

    // Redelivery must not "walk" a named med onto its NEXT in-band dose: drain 1
    // confirms the on-slot dose, a failed flush re-queues the event, and drain 2
    // (same deterministic atMs) must see that med as already handled and skip it —
    // not confirm the drifted dose the user never took.
    it('identity path does not confirm a second drifted dose on redelivery', async () => {
        const driftedIso = new Date((SLOT_UNIX - 2 * 3600) * 1000).toISOString(); // in band, farther than on-slot
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-a-drift', deleted: false, medication_id: 'med-a', scheduled_at: driftedIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        const opts = { records, now };
        const evt = medsNamed(confirmEvent, ['med-a']);
        await applyIntakeSlotAction(evt, { intake: domainFor(records, now), ...opts });
        await applyIntakeSlotAction(evt, { intake: domainFor(records, now), ...opts }); // redelivery

        const intakes = await records.list('intake');
        expect(intakes.find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(intakes.find((i) => i.recordId === 'intake-med-a-drift').status).toBe('PENDING'); // never taken
        expect((await records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(29); // decremented once
    });

    // Idempotency holds on the identity path too: a redelivery / double-tap re-runs
    // with the named meds already TAKEN → nothing left to apply → the receipt
    // stays the same and inventory is not double-decremented.
    it('identity path is idempotent across redelivery (no double-confirm, no receipt clobber)', async () => {
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'B', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: `intake-med-b-${SLOT_UNIX}`, deleted: false, medication_id: 'med-b', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
        });
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        const opts = { records, now, editReply };
        const evt = { ...confirmEvent, message_id: 5 };
        await applyIntakeSlotAction(evt, { intake: domainFor(records, now), ...opts });
        await applyIntakeSlotAction(evt, { intake: domainFor(records, now), ...opts });

        expect(editReply.mock.calls).toEqual([[5, '✅ Confirmed 2 medications.'], [5, '✅ Confirmed 2 medications.']]);
        const meds = await records.list('medication');
        expect(meds.find((m) => m.recordId === 'med-a').inventory_count).toBe(29); // not 28
        expect(meds.find((m) => m.recordId === 'med-b').inventory_count).toBe(29);
    });

    // Snooze resolves exactly too: the on-slot dose is snoozed, a drifted one is
    // not touched and the receipt says the reminder is out of date for it.
    it('snoozes the exact slot doses only; a drifted dose is out of date', async () => {
        const driftedIso = new Date((SLOT_UNIX - 2 * 3600) * 1000).toISOString();
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'B', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-b-drift', deleted: false, medication_id: 'med-b', scheduled_at: driftedIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
            ledgercut: CUT_AFTER_SLOT_DAY,
        });
        const now = () => (TAP_UNIX + 60) * 1000; // window still open
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction({ ...snoozeEvent, message_id: 6 }, { intake: domainFor(records, now), records, now, editReply });

        const intakes = await records.list('intake');
        const a = intakes.find((r) => r.recordId === `intake-med-a-${SLOT_UNIX}`);
        expect(a.status).toBe('PENDING');
        expect(Date.parse(a.snoozed_until)).toBe((TAP_UNIX + 600) * 1000);
        expect(intakes.find((r) => r.recordId === 'intake-med-b-drift').snoozed_until).toBeNull();
        expect(editReply).toHaveBeenCalledWith(6, `⏰ Snoozed — will remind you again shortly.\n${OUT_OF_DATE_TEXT}`);
    });

    // A DST / tz-plan step: the approved plan walks a dose off its clock slot, so
    // the projection keeps the shifted `tz_step` row and the reminder's slot no
    // longer matches any dose instant — not even the deterministic id. That
    // reminder is stale: nothing is confirmed, the app gets the MT6 landing for
    // the med (bd med-wi09.4).
    it('a tz-plan step dose that moved off the reminder slot is out of date, not confirmed', async () => {
        const steppedIso = new Date((SLOT_UNIX - 90 * 60) * 1000).toISOString(); // 1h30 tz step
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, tz_shift_policy: 'flexible', inventory_count: 30 },
            ],
            intake: [
                { recordId: 'intake-med-a-step', deleted: false, medication_id: 'med-a', scheduled_at: steppedIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'tz_step' },
            ],
            ledgercut: CUT_AFTER_SLOT_DAY,
        });
        const now = () => DRAIN_MS;
        const onOutOfDate = vi.fn();
        const cancelRefire = vi.fn();
        await applyIntakeSlotAction(medsNamed(confirmEvent, ['med-a']), { intake: domainFor(records, now), records, now, onOutOfDate, cancelRefire });

        const stepped = (await records.list('intake')).find((i) => i.recordId === 'intake-med-a-step');
        expect(stepped.status).toBe('PENDING');
        expect((await records.list('medication'))[0].inventory_count).toBe(30);
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-a', scheduled: SLOT_ISO, count: 1 });
        expect(cancelRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000);
    });

    // bd med-944k — the production shape: a 08:20 Asia/Tbilisi reminder (04:20Z)
    // for five meds whose slot rows an in-app take + undo (21:40:12Z) had left
    // UNTAKEN rev 2. The tap (relay refire message 1041, tapped 07:14:56Z)
    // recorded nothing and acked with the relay's static waiting
    // text still on the message. The tap is newer than the
    // undo, so it is the user's newest intent: it records (rev seen+1).
    const OWNER_SLOT = 1792988400;
    const OWNER_MEDS = [2, 4, 7, 9, 16];
    const ownerUntaken = (m, actedAt = '2026-10-25T21:40:12.818Z') => ({
        recordId: `intake-${m}-${OWNER_SLOT}`, deleted: false, medication_id: m, scheduled_at: '2026-10-26T04:20:00.000Z', taken_at: null,
        status: 'UNTAKEN', snoozed_until: null, source: 'schedule', clientTs: 1792964411771, rev: 2,
        acted_at: actedAt, via: 'app', tz: 'Asia/Tbilisi', note: 'Undone; was taken at 2026-10-25T21:40:00.802Z',
    });
    const ownerFixture = (actedAt) => fakeRecords({
        medication: OWNER_MEDS.map((m) => ({ recordId: m, deleted: false, name: `Med ${m}`, schedule: '{"type":"daily","times":["08:20"]}', inventory_count: 30 })),
        intake: OWNER_MEDS.map((m) => ownerUntaken(m, actedAt)),
        ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: '2026-10-20T00:00:00.000Z' }],
    });
    const ownerNow = () => Date.parse('2026-10-26T07:30:00Z');
    const ownerTap = { kind: INTAKE_SLOT_ACTION, action: 'confirm', slot_unix: OWNER_SLOT, at_unix: 1792998896, message_id: 1041, medication_ids: OWNER_MEDS };
    const ownerIntake = (records) => createIntakeDomain({ records, now: ownerNow, timeZone: 'Asia/Tbilisi', via: 'telegram' });

    it('a tap newer than an undo confirms the UNTAKEN doses at the tap time', async () => {
        const records = ownerFixture();
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(ownerTap, { intake: ownerIntake(records), records, now: ownerNow, editReply });

        for (const row of await records.list('intake')) {
            expect(row).toMatchObject({ status: 'TAKEN', taken_at: '2026-10-26T07:14:56.000Z', rev: 3, via: 'telegram' });
        }
        for (const m of await records.list('medication')) expect(m.inventory_count).toBe(29);
        expect(editReply).toHaveBeenCalledWith(1041, '✅ Confirmed 5 medications.');
    });

    it('a redelivered tap finds the doses TAKEN: no second write, no receipt clobber', async () => {
        const records = ownerFixture();
        const editReply = vi.fn(async () => {});
        const opts = { records, now: ownerNow, editReply };
        await applyIntakeSlotAction(ownerTap, { intake: ownerIntake(records), ...opts });
        const once = JSON.stringify(await records.list('intake'));
        await applyIntakeSlotAction(ownerTap, { intake: ownerIntake(records), ...opts });

        expect(JSON.stringify(await records.list('intake'))).toBe(once);
        for (const m of await records.list('medication')) expect(m.inventory_count).toBe(29);
        expect(editReply.mock.calls.map((c) => c[1])).toEqual(['✅ Confirmed 5 medications.', '✅ Confirmed 5 medications.']);
    });

    it('a tap older than the undo records nothing and says why', async () => {
        const records = ownerFixture('2026-10-26T07:20:00.000Z'); // undone after the 07:14:56 tap
        const editReply = vi.fn(async () => {});
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction(ownerTap, { intake: ownerIntake(records), records, now: ownerNow, editReply, onOutOfDate });

        expect(await records.list('intake')).toEqual(OWNER_MEDS.map((m) => ownerUntaken(m, '2026-10-26T07:20:00.000Z')));
        for (const m of await records.list('medication')) expect(m.inventory_count).toBe(30);
        expect(editReply).toHaveBeenCalledWith(1041, '⚠️ Not recorded: 5 medications changed in the app after this tap.');
        expect(onOutOfDate).not.toHaveBeenCalled();
    });

    it('a tap on a dose already taken in the app reports it done, with no second write', async () => {
        const s = seed();
        const takenIso = new Date((SLOT_UNIX + 120) * 1000).toISOString();
        s.intake[0] = { ...s.intake[0], status: 'TAKEN', taken_at: takenIso, rev: 1, via: 'app' };
        s.medication[0] = { ...s.medication[0], inventory_count: 29 };
        const records = fakeRecords(s);
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction({ ...medsNamed(confirmEvent, ['med-a']), message_id: 31 }, { intake: domainFor(records, now), records, now, editReply });

        expect((await records.list('intake')).find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`))
            .toMatchObject({ status: 'TAKEN', taken_at: takenIso, rev: 1, via: 'app' });
        expect((await records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(29);
        expect(editReply).toHaveBeenCalledWith(31, '✅ Already taken: 1 medication.');
    });

    it('a tap on a dose skipped in the app says it was skipped, with no write (generic: no counts)', async () => {
        const s = seed();
        s.intake[0] = { ...s.intake[0], status: 'SKIPPED', rev: 1, via: 'app' };
        const records = fakeRecords(s);
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction({ ...medsNamed(confirmEvent, ['med-a']), message_id: 32 }, { intake: domainFor(records, now), records, now, editReply, verbosity: 'generic' });

        expect((await records.list('intake')).find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('SKIPPED');
        expect(editReply).toHaveBeenCalledWith(32, '⚠️ Not recorded: marked skipped in the app.');
    });

    // Archie (bd med-944k): a projection id the domain's resolver cannot act
    // on used to reach confirm(), throw not_pending, and be swallowed as
    // "already applied". It is out of date instead, and confirm is never asked.
    it('a projection dose the domain cannot resolve is out of date, never a swallowed not_pending', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const real = domainFor(records, now);
        const confirm = vi.fn(real.confirm);
        const intake = {
            ...real,
            confirm,
            occurrences: async () => [{ occId: `intake-med-c-${SLOT_UNIX}-tz_step`, medId: 'med-c', state: 'due', plannedAt: SLOT_ISO }],
        };
        const editReply = vi.fn(async () => {});
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction({ ...medsNamed(confirmEvent, ['med-c']), message_id: 33 }, { intake, records, now, editReply, onOutOfDate });

        expect(confirm).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(33, `⚠️ Not recorded. ${NO_MATCH}`);
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-c', scheduled: SLOT_ISO, count: 1 });
    });

    // LOW-5 (known, bd med-wi09.12): ON the cut day a stored row covers a slot
    // only at its own instant (Archie, N2 — no band). An old client's drifted
    // PENDING from before the cut instant therefore sits next to the
    // regenerated on-schedule dose: two doses due that day. The tap confirms
    // the exact-id one; the drifted row stays due. One day only.
    it('on the cut day, a drifted pre-cut row shows next to the regenerated slot (pinned double dose)', async () => {
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 },
                { recordId: 'med-b', deleted: false, name: 'B', schedule: DAILY, inventory_count: 30 },
            ],
            intake: [
                { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
                { recordId: 'intake-med-b-drift', deleted: false, medication_id: 'med-b', scheduled_at: new Date((SLOT_UNIX + 8 * 60) * 1000).toISOString(), status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' },
            ],
            ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date((SLOT_UNIX + 3600) * 1000).toISOString() }],
        });
        const now = () => DRAIN_MS;
        const intake = domainFor(records, now);
        const span = { fromMs: (SLOT_UNIX - 3600) * 1000, toMs: DRAIN_MS };
        expect((await intake.occurrences(span)).map((r) => [r.occId, r.state])).toEqual([
            [`intake-med-a-${SLOT_UNIX}`, 'due'],
            [`intake-med-b-${SLOT_UNIX}`, 'due'],
            ['intake-med-b-drift', 'due'],
        ]);

        await applyIntakeSlotAction(confirmEvent, { intake, records, now });
        expect((await intake.occurrences(span)).map((r) => [r.occId, r.state])).toEqual([
            [`intake-med-a-${SLOT_UNIX}`, 'taken'],
            [`intake-med-b-${SLOT_UNIX}`, 'taken'],
            ['intake-med-b-drift', 'due'],
        ]);
    });
});

describe('inbox-apply.js — createInboxApplier routing', () => {
    // bd med-wi09.19 (Argus r2): the drain can run before this page's first
    // pull, so the agent's router never floors the account zone.
    it('the agent router never floors the account zone on an unpinned account', async () => {
        const records = fakeRecords(seed());
        const call = createInboxRouter({ accountId: 'a' }, { records, now: () => DRAIN_MS, timeZone: 'Europe/Berlin' });
        expect(await call.floorTimeZone()).toBe(false);
        expect((await call('/api/settings')).timezone_source).toBe('device');
        await call(`/api/doses?from=${new Date(DRAIN_MS).toISOString()}&to=${new Date(DRAIN_MS + 86400000).toISOString()}`);
        expect(await records.list('tzfloor')).toEqual([]);
    });

    it('ignores unknown kinds and unknown actions rather than stalling the drain', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const records = fakeRecords(seed());
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });

        await expect(apply({ kind: 'something_newer', at_unix: TAP_UNIX })).resolves.toBeUndefined();
        await expect(apply({ kind: INTAKE_SLOT_ACTION, action: 'detonate', slot_unix: SLOT_UNIX, at_unix: TAP_UNIX })).resolves.toBeUndefined();

        // Nothing was applied.
        const intakes = await records.list('intake');
        expect(intakes.every((i) => i.status === 'PENDING')).toBe(true);
        expect(warn).toHaveBeenCalledTimes(2);
        warn.mockRestore();
    });

    it('routes a real intake_slot_action through the domain, and wires the re-fire re-arm', async () => {
        const records = fakeRecords(seed());
        // rearmRefire is the applier's job to supply (in production, the real
        // rearmMedRefire POST) — applyIntakeSlotAction itself defaults to a no-op,
        // so this asserts the wiring, not the default (bd med-kbpf).
        const rearmRefire = vi.fn();
        const cancelRefire = vi.fn();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS, rearmRefire, cancelRefire });
        await apply(confirmEvent);

        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        expect(atSlot.every((i) => i.status === 'TAKEN')).toBe(true);
        // Everything the reminder named is settled, so the chain the relay already
        // cancelled at tap time stays cancelled.
        expect(rearmRefire).not.toHaveBeenCalled();
        expect(cancelRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000);
    });

    // bd med-w6gx.48 — the consent text changed and nobody has answered yet:
    // the reminder buttons still log, only the AI message gets the Allow button.
    it('an unanswered consent question leaves every Telegram reminder button working; a free-text message sends nothing and offers Allow', async () => {
        const yes = { recordId: 'trialconsent', clientTs: 1, deleted: false, ai: true, voice: true, tg: true, anon: null, updated_at: 1 };
        const records = fakeRecords({ ...seed(), trialconsent: [yes] });
        const shipped = { ...TRIALCONSENT_VERSIONS };
        const now = () => (TAP_UNIX + 60) * 1000; // drained a minute after the tap
        const editReply = vi.fn(async () => {});
        const fetchSpy = vi.fn(async () => { throw new Error('nothing may be sent'); });
        vi.stubGlobal('fetch', fetchSpy);
        vi.stubGlobal('document', { querySelector: (q) => (q === 'meta[name="medtracker-trial-ai"]' ? { content: '1' } : null) });
        try {
            for (const scope of Object.keys(shipped)) TRIALCONSENT_VERSIONS[scope] += 1;
            const apply = createInboxApplier({ accountId: 'a' }, { records, now, editReply, rearmRefire: vi.fn(), cancelRefire: vi.fn(), claim: async () => 'mine' });
            await apply(medsNamed(confirmEvent, ['med-a']), 1);
            await apply(medsNamed(snoozeEvent, ['med-b']), 2);
            await apply({ kind: MEASURE_REMINDER_ACTION, measure: 'bp', action: 'skip', at_unix: TAP_UNIX, message_id: 3 }, 3);

            const dose = Object.fromEntries((await records.list('intake')).map((i) => [i.recordId, i]));
            expect(dose[`intake-med-a-${SLOT_UNIX}`].status).toBe('TAKEN');
            expect(Date.parse(dose[`intake-med-b-${SLOT_UNIX}`].snoozed_until)).toBe((TAP_UNIX + 600) * 1000);
            expect((await createRemindersDomain({ records, now }).getBPStatus()).dont_remind_until).toBeGreaterThan(now());
            expect(editReply).not.toHaveBeenCalledWith(expect.anything(), CONSENT_TEXT, expect.anything());

            await apply({ kind: TG_TEXT, text: 'how is my bp?', at_unix: TAP_UNIX, reply_message_id: 4 }, 4);
            expect(editReply).toHaveBeenLastCalledWith(4, CONSENT_TEXT, { trialConsentScope: 'tg' });
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(await records.list('trialconsent')).toEqual([yes]);
        } finally {
            Object.assign(TRIALCONSENT_VERSIONS, shipped);
            vi.unstubAllGlobals();
        }
    });

    // bd med-lmd6: the applier carries the delivery pref, so a tap drained
    // after a switch to webpush (detailed lock screen) re-arms with no text —
    // no med name reaches the relay; a Telegram channel gets the names.
    it.each([
        ['webpush', undefined], ['both', '\u{1F48A} Time to take: Metformin']
    ])('a re-arm from the applier carries names only with a Telegram channel (%s)', async (delivery, text) => {
        const records = fakeRecords({
            ...seed(),
            reminderdeliverypref: [{ recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery, verbosity: 'detailed' }],
        });
        // med-b's confirm write never lands, so it is still due after the tap.
        const put = records.put;
        records.put = async (type, record) => (type === 'intake' && String(record.recordId).startsWith('intake-med-b-') ? record : put(type, record));
        const rearmRefire = vi.fn();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS, rearmRefire, cancelRefire: vi.fn(), editReply: vi.fn(async () => {}) });
        await apply(confirmEvent);

        expect(rearmRefire).toHaveBeenCalledWith(SLOT_UNIX * 1000, ['med-b'], text ? { text } : {});
    });

    // bd med-wi09.12 N3: the drain stamps the account's zone on the confirm —
    // the stamp is that day's evidence zone — never the draining device's.
    it('stamps the pinned zone on a drained confirm, not the device zone', async () => {
        const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const pinned = device === 'Pacific/Auckland' ? 'Europe/Berlin' : 'Pacific/Auckland';
        const records = fakeRecords({ ...seed(), settings: [{ recordId: 'settings', deleted: false, timezone: pinned }] });
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS, rearmRefire: vi.fn(), cancelRefire: vi.fn() });
        await apply(confirmEvent);

        const atSlot = (await records.list('intake')).filter((i) => i.scheduled_at === SLOT_ISO);
        expect(atSlot.map((i) => [i.status, i.tz])).toEqual([['TAKEN', pinned], ['TAKEN', pinned]]);
    });

    it('hands an out-of-date tap to the injected MT6 hook', async () => {
        const records = fakeRecords(seed());
        const onOutOfDate = vi.fn();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS, rearmRefire: vi.fn(), cancelRefire: vi.fn(), editReply: vi.fn(async () => {}), onOutOfDate });
        await apply(medsNamed(confirmEvent, ['med-a', 'med-x']));

        expect((await records.list('intake')).find((i) => i.recordId === `intake-med-a-${SLOT_UNIX}`).status).toBe('TAKEN');
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-x', scheduled: SLOT_ISO, count: 1 });
    });

    // A drain runs in the background: the default hook only queues MT6 and
    // offers it in a toast — it never switches the open app's section.
    it('by default queues the MT6 landing on the page instead of navigating', async () => {
        const records = fakeRecords(seed());
        const queue = vi.fn();
        const show = vi.fn();
        globalThis.queueMedsReminderOutOfDate = queue;
        globalThis.showMedsReminderOutOfDate = show;
        try {
            const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS, rearmRefire: vi.fn(), cancelRefire: vi.fn(), editReply: vi.fn(async () => {}) });
            await apply(medsNamed(confirmEvent, ['med-x']));
            expect(queue).toHaveBeenCalledWith({ medId: 'med-x', scheduled: SLOT_ISO, count: 1 });
            expect(show).not.toHaveBeenCalled();
        } finally {
            delete globalThis.queueMedsReminderOutOfDate;
            delete globalThis.showMedsReminderOutOfDate;
        }
    });
});

// bd med-wi09.12 — doses due before the first v2 boot (NEW-1) and doses on a
// day an old tab logged (NEW-2) are regenerated, so a queued tap lands.
describe('inbox-apply.js — taps on regenerated doses around the ledger cut', () => {
    const DAY0 = Date.UTC(2026, 9, 20);
    const at = (h, m = 0) => DAY0 + h * 3600e3 + m * 60e3;
    const twice = { recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["08:00","20:00"]}', inventory_count: 30, created_at: '2026-10-01T00:00:00Z' };
    const tap = (slotMs, atMs) => ({ kind: INTAKE_SLOT_ACTION, slot_unix: slotMs / 1000, action: 'confirm', at_unix: atMs / 1000, medication_ids: ['med-a'] });

    it('a Confirm tapped at 08:05 with no app open, drained by the first v2 boot at noon, records the 08:00 dose', async () => {
        const records = fakeRecords({ medication: [twice], intake: [] });
        const now = () => at(12);
        const intake = createIntakeDomain({ records, now, timeZone: 'UTC', via: 'telegram' });
        await intake.ensureLedgerCut(); // the install write: the cut is noon
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(tap(at(8), at(8, 5)), { intake, records, now, editReply });

        const row = (await records.list('intake')).find((i) => i.recordId === `intake-med-a-${at(8) / 1000}`);
        expect(row).toMatchObject({ status: 'TAKEN', taken_at: new Date(at(8, 5)).toISOString() });
        expect((await records.list('medication'))[0].inventory_count).toBe(29);
        expect(editReply.mock.calls.at(-1)[1]).toMatch(/Confirmed 1 medication/);
    });

    it('an old tab\'s tz-less TAKEN at 08:00 after the cut leaves 20:00 due, and a tap on it confirms', async () => {
        const records = fakeRecords({
            medication: [twice],
            ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date(DAY0 - 86400e3).toISOString() }],
            intake: [{ recordId: `intake-med-a-${at(8) / 1000}`, deleted: false, medication_id: 'med-a', scheduled_at: new Date(at(8)).toISOString(), status: 'TAKEN', taken_at: new Date(at(8, 3)).toISOString(), snoozed_until: null, source: 'schedule', clientTs: at(8, 3) }],
        });
        const now = () => at(21);
        const intake = createIntakeDomain({ records, now, timeZone: 'UTC', via: 'telegram' });
        expect((await intake.occurrences({ fromMs: at(0), toMs: at(23) })).map((r) => [r.localTime, r.state]))
            .toEqual([['08:00', 'taken'], ['20:00', 'due']]);
        await applyIntakeSlotAction(tap(at(20), at(20, 10)), { intake, records, now });

        const row = (await records.list('intake')).find((i) => i.recordId === `intake-med-a-${at(20) / 1000}`);
        expect(row).toMatchObject({ status: 'TAKEN' });
    });
});

// bd med-nzz Task 4 — a server-parsed NXK import sealed as one vitals_import
// event, drained and written into vault vitals records through the real
// createVitalsDomain. The properties that matter — every stream lands, GPS never
// does, and a re-drain converges (day-batched samples merge by instant, the rest
// upsert by natural key) — are properties of that domain, so it runs unstubbed.
describe('inbox-apply.js — a server-parsed NXK vitals_import', () => {
    const SLEEP_START = '2026-01-01T23:00:00.000Z';
    const SLEEP_END = '2026-01-02T07:00:00.000Z';

    function vitalsEvent() {
        return {
            kind: VITALS_IMPORT,
            at_unix: SLOT_UNIX,
            sleep: [{
                start_time: SLEEP_START, end_time: SLEEP_END, timezone_offset: 0,
                day: '2026-01-01', total_minutes: 480, light_minutes: 300, deep_minutes: 120, rem_minutes: 60, heart_rate_avg: 58,
                user_modified: false,
            }],
            hr: [
                { date_time: '2026-01-01T08:00:00.000Z', tz_offset: 0, value: 70, type: 0 },
                { date_time: '2026-01-01T09:00:00.000Z', tz_offset: 0, value: 72, type: 0 },
                { date_time: '2026-01-02T08:00:00.000Z', tz_offset: 0, value: 68, type: 0 },
            ],
            spo2: [{ date_time: '2026-01-01T08:00:00.000Z', tz_offset: 0, value: 98, type: 0 }],
            stress: [{ date_time: '2026-01-01T08:00:00.000Z', tz_offset: 0, value: 30, type: 0, info: 'relaxed' }],
            daystats: [{ day: '2026-01-01', steps: 8000, calories: 400, distance: 6000 }],
            workouts: [{
                source_start_ms: 1767250800000, source_end_ms: 1767252600000,
                activity_type: 1, activity_name: 'Outdoor Run', duration_sec: 1800,
                distance_m: 5000, steps: 6000, calories: 300, heart_rate_avg: 140,
                spo2_avg: 97, pause_ms: 0, tz_offset: 0,
            }],
        };
    }

    it('writes every stream into vault records and never carries GPS', async () => {
        const records = fakeRecords();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });
        await apply(vitalsEvent(), 42);

        // The session is the ledger, its sleep day the projection (bd med-0xad.9).
        expect((await records.list('sleep')).map((r) => r.recordId).sort())
            .toEqual([`sleep-${Date.parse(SLEEP_START)}`, 'sleep-hk-2026-01-02']);
        expect((await records.list('sleep')).every((r) => r.heart_rate_avg === 58)).toBe(true);
        expect(await records.list('daystats')).toHaveLength(1);
        expect((await records.list('daystats'))[0].steps).toBe(8000);

        // HR day-batched: two UTC days, the 01-01 batch holds both samples.
        const hr = await records.list('hrsample');
        expect(hr).toHaveLength(2);
        const jan1 = hr.find((r) => r.recordId === 'hrsample-2026-01-01');
        expect(jan1.samples).toHaveLength(2);
        expect(await records.list('spo2sample')).toHaveLength(1);
        // Stress is dropped (bd med-0xad.4).
        expect(await records.list('stresssample')).toEqual([]);

        const miband = await records.list('miband');
        expect(miband).toHaveLength(1);
        expect(miband[0].source_start_ms).toBe(1767250800000);
        // GPS is never sealed and must never appear on the record.
        expect('gps' in miband[0]).toBe(false);
    });

    it('re-draining the same import converges with no duplicates', async () => {
        const records = fakeRecords();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });
        await apply(vitalsEvent(), 42);
        await apply(vitalsEvent(), 42);

        expect(await records.list('sleep')).toHaveLength(2); // one session + its day row
        expect(await records.list('daystats')).toHaveLength(1);
        expect(await records.list('hrsample')).toHaveLength(2);
        expect((await records.list('hrsample')).find((r) => r.recordId === 'hrsample-2026-01-01').samples).toHaveLength(2);
        expect(await records.list('spo2sample')).toHaveLength(1);
        expect(await records.list('stresssample')).toEqual([]);
        expect(await records.list('miband')).toHaveLength(1);
    });

    // med-356i — Mi-Band backups are cumulative, so every upload re-drains the
    // whole history. A put per unchanged record was thousands of no-op oplog ops
    // (a full-vault compaction per upload) and a fresh clientTs that could beat a
    // real edit. Only records whose body changed may be written.
    it('re-draining an unchanged import writes nothing; a new day writes only that day', async () => {
        const records = fakeRecords();
        const puts = [];
        const realPut = records.put;
        records.put = async (type, record) => { puts.push(record.recordId); return realPut(type, record); };
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });
        await apply(vitalsEvent(), 42);
        expect(puts.length).toBeGreaterThan(0);

        puts.length = 0;
        await apply(vitalsEvent(), 42);
        expect(puts).toEqual([]);

        // A cumulative backup that adds one HR sample on a new day.
        const grown = vitalsEvent();
        grown.hr.push({ date_time: '2026-01-03T08:00:00.000Z', tz_offset: 0, value: 66, type: 0 });
        await apply(grown, 43);
        expect(puts).toEqual(['hrsample-2026-01-03']);
    });

    // med-1tj — the cross-path convergence bug. A full-vault import (vault.js
    // vaultToRecords) and a later .nxk browser migration (this vitals_import
    // path) must mint the SAME recordId for one physical night/session, or
    // overview() blind-sums the duplicates (the reported 35h sleep). Seed the
    // store exactly as an archive import would, then drain the .nxk import of the
    // same night — one record must survive, and the sleep total must not double.
    it('a full-vault import then an nxk import of the same night converges to one record', async () => {
        const records = fakeRecords();
        const NOW = Date.parse('2026-01-02T12:00:00.000Z'); // 1 day after the night → in the 7d window
        const vault = {
            format: 'medtracker-vault', version: 1,
            data: {
                vitals: {
                    sleep: [{
                        start_time: SLEEP_START, end_time: SLEEP_END, timezone_offset: 0,
                        day: '2026-01-01', total_minutes: 480, light_minutes: 300, deep_minutes: 120, rem_minutes: 60, heart_rate_avg: 58,
                    }],
                },
                workouts: {
                    miband: [{
                        source_start_ms: 1767250800000, source_end_ms: 1767252600000,
                        activity_type: 1, activity_name: 'Outdoor Run', duration_sec: 1800,
                        distance_m: 5000, steps: 6000, calories: 300, heart_rate_avg: 140,
                        spo2_avg: 97, pause_ms: 0, tz_offset: 0,
                    }],
                },
            },
        };
        for (const r of vaultToRecords(vault, { now: NOW })) await records.put(r.recordType, r);
        expect(await records.list('sleep')).toHaveLength(1);
        expect(await records.list('miband')).toHaveLength(1);

        // Now the .nxk migration drains for the SAME night/session.
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => NOW });
        await apply(vitalsEvent(), 42);

        // Both paths minted the same natural-key recordId → still one session
        // (plus its day row, bd med-0xad.9), one workout.
        expect((await records.list('sleep')).map((r) => r.recordId).sort())
            .toEqual([`sleep-${Date.parse(SLEEP_START)}`, 'sleep-hk-2026-01-02']);
        expect(await records.list('miband')).toHaveLength(1);

        // overview() sums per-day sleep minutes with no identity awareness, so a
        // duplicate would read as 16h. One record → 480min = exactly 8h.
        const vitals = createVitalsDomain({ records, now: () => NOW, timeZone: 'UTC' });
        const ov = await vitals.overview();
        expect(ov.average_sleep_hours_7d).toBe(8);
    });

    it('a stale/partial re-import never downgrades richer stored data (mirrors bot-mode MAX/COALESCE)', async () => {
        const records = fakeRecords();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });
        // First a full/newer import, then an older partial one for the SAME
        // day/session/workout (the drain's replay-on-failed-flush can reorder).
        await apply(vitalsEvent(), 42);
        const stale = vitalsEvent();
        stale.daystats = [{ day: '2026-01-01', steps: 3000, calories: 100, distance: 2000 }];
        stale.sleep = [{
            start_time: SLEEP_START, end_time: SLEEP_END, timezone_offset: 0,
            day: '2026-01-01', total_minutes: 200, user_modified: false,
        }];
        stale.workouts = [{
            source_start_ms: 1767250800000, source_end_ms: 1767252600000,
            activity_type: 0, activity_name: '', duration_sec: 0,
            distance_m: 0, steps: 0, calories: 0, heart_rate_avg: 0,
            spo2_avg: 0, pause_ms: 0, tz_offset: 0,
        }];
        await apply(stale, 43);

        // daystats: MAX wins — the higher earlier totals survive.
        expect((await records.list('daystats'))[0].steps).toBe(8000);
        // sleep: the longer session (and its deep_minutes / heart_rate_avg) survives.
        const sleep = (await records.list('sleep'))[0];
        expect(sleep.total_minutes).toBe(480);
        expect(sleep.deep_minutes).toBe(120);
        expect(sleep.heart_rate_avg).toBe(58);
        // workout: zeroed incoming fields fall back to the populated stored row.
        const miband = (await records.list('miband'))[0];
        expect(miband.steps).toBe(6000);
        expect(miband.distance_m).toBe(5000);
        expect(miband.activity_name).toBe('Outdoor Run');
    });

    // Task 4/5 (med-0cf) — the defensive client record split. A day whose merged
    // sample count exceeds MAX_SAMPLES_PER_RECORD (500) must fan out into
    // '<type>-<day>' + '<type>-<day>#k' sub-records so no single op's ct blows the
    // server's 64 KiB cap. The read side must still union every part.
    const MAX_PER_RECORD = 500; // must match web/domain/vitals.js MAX_SAMPLES_PER_RECORD

    // 600 HR samples on one UTC day, 2 min apart from 00:00 (20h, all in-day). The
    // first 500 (by instant → part 0) read 60, the last 100 (→ #1) read 120, so a
    // 30d average of exactly 70 is reachable only if BOTH parts are read.
    function denseDayEvent() {
        const day0 = Date.parse('2026-01-01T00:00:00.000Z');
        const hr = Array.from({ length: 600 }, (_, i) => ({
            date_time: new Date(day0 + i * 120000).toISOString(),
            tz_offset: 0, value: i < MAX_PER_RECORD ? 60 : 120, type: 0,
        }));
        return { kind: VITALS_IMPORT, at_unix: SLOT_UNIX, hr };
    }
    // Read after the day so every sample is <= now and inside the 7d/30d window.
    const readNow = () => Date.parse('2026-01-02T12:00:00.000Z');

    it('splits a dense day into ≤MAX sub-records the read side still unions whole', async () => {
        const records = fakeRecords();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });
        await apply(denseDayEvent(), 42);

        const hrRecs = await records.list('hrsample');
        expect(hrRecs.map((r) => r.recordId).sort())
            .toEqual(['hrsample-2026-01-01', 'hrsample-2026-01-01#1']);
        for (const r of hrRecs) expect(r.samples.length).toBeLessThanOrEqual(MAX_PER_RECORD);
        expect(hrRecs.reduce((n, r) => n + r.samples.length, 0)).toBe(600);

        // The read path unions both parts: avg 70 requires all 600 (part 0 alone → 60).
        const vitals = createVitalsDomain({ records, now: readNow, timeZone: 'UTC' });
        const ov = await vitals.overview();
        expect(ov.average_heart_rate_30d).toBe(70);
    });

    it('re-applying a dense-day import is idempotent (no duplicate samples across parts)', async () => {
        const records = fakeRecords();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS });
        await apply(denseDayEvent(), 42);
        await apply(denseDayEvent(), 42);

        const hrRecs = await records.list('hrsample');
        expect(hrRecs).toHaveLength(2);
        expect(hrRecs.reduce((n, r) => n + r.samples.length, 0)).toBe(600);
        const vitals = createVitalsDomain({ records, now: readNow, timeZone: 'UTC' });
        expect((await vitals.overview()).average_heart_rate_30d).toBe(70);
    });
});

// bd med-eas.29.2 — a data command sealed as RAW text by the relay, parsed and
// written HERE, by the same domain modules the UI uses. These run against the
// real bp/weight/notes domains for the same reason the tap tests do: the
// properties that matter (backdating to arrival, and a re-drain overwriting
// rather than appending) belong to those domains, not to this module.
describe('inbox-apply.js — a Telegram data command', () => {
    const CMD_UNIX = SLOT_UNIX + 3600;
    const CMD_MS = CMD_UNIX * 1000;
    const REPLY_ID = 4242;

    // The raw AI shape (per-100g macros), stubbed at the provider boundary — the
    // real foodAI + food domains still run, so recordId threading and the actual
    // meal write are exercised, not mocked.
    const TWO_EGGS = [{ name: 'eggs', weight_grams: 100, carbs_100g: 1, protein_100g: 13, fat_100g: 11 }];
    function stubAIClient(items) {
        return {
            parseMealFromDescription: async () => ({ items }),
            parseMealFromImage: async () => ({ items }),
        };
    }
    function noKeyAIClient() {
        const noKey = () => {
            const e = new Error('no api key');
            e.code = 'no_api_key';
            throw e;
        };
        return { parseMealFromDescription: noKey, parseMealFromImage: noKey, parseActivityFromDescription: noKey };
    }
    // The AI parse an /activity message runs through, stubbed at the provider
    // boundary — the real activityAI domain (validation + duration sum) still runs.
    function stubActivityAIClient({ name = 'Bicycle ride', durationMinutes = 12, distanceM = null } = {}) {
        return {
            parseActivityFromDescription: async () => ({
                name,
                exercises: [{ name: 'cycling', sets: null, reps: null, weight_kg: null, duration_minutes: durationMinutes, distance_m: distanceM, notes: '' }],
            }),
        };
    }
    // The trial gate's refusal (web/cloud/js/aiclient.js) — like no_api_key,
    // a permanent condition for the message: must be answered and acked,
    // never re-queued.
    function consentRefusingAIClient() {
        const refuse = () => {
            const e = new Error('trial consent required');
            e.code = 'trial_consent_required';
            e.scope = 'ai';
            throw e;
        };
        return { parseMealFromDescription: refuse, parseMealFromImage: refuse, parseActivityFromDescription: refuse };
    }

    function domainsFor(records, now, aiClient = stubAIClient(TWO_EGGS), activityAIClient = stubActivityAIClient()) {
        return {
            bp: createBPDomain({ records, now, timeZone: 'UTC' }),
            weight: createWeightDomain({ records, now, timeZone: 'UTC' }),
            notes: createNotesDomain({ records, now }),
            intake: domainFor(records, now),
            foodAI: createFoodAIDomain({ aiClient, foodDomain: createFoodDomain({ records, now, timeZone: 'UTC' }), now }),
            activityAI: createActivityAIDomain({ aiClient: activityAIClient }),
            workout: createWorkoutDomain({ records, now, timeZone: 'UTC' }),
            records,
            now,
        };
    }

    function commandEvent(text) {
        return { kind: TG_COMMAND, text, at_unix: CMD_UNIX, reply_message_id: REPLY_ID };
    }

    it('/bp writes through the BP domain, backdated to when the message arrived', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/bp 128 84 66'), 7, { ...domainsFor(records, now), editReply });

        const bps = await records.list('bp');
        expect(bps).toHaveLength(1);
        expect(bps[0]).toMatchObject({ systolic: 128, diastolic: 84, pulse: 66 });
        // Backdated to arrival (drain rule 4), NOT to the drain 3h later.
        expect(Date.parse(bps[0].measured_at)).toBe(CMD_MS);
        // Deterministic id derived from the mailbox event.
        expect(bps[0].recordId).toBe('tg-7');
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Recorded BP 128\/84/));
    });

    it('re-draining the same event overwrites its own row instead of logging a second reading', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const opts = { ...domainsFor(records, now), editReply: vi.fn() };
        await applyTGCommand(commandEvent('/bp 128 84'), 7, opts);
        await applyTGCommand(commandEvent('/bp 128 84'), 7, opts);

        expect(await records.list('bp')).toHaveLength(1);
    });

    it('/weight and /note write through their own domains', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/weight 81,2'), 8, { ...domainsFor(records, now), editReply });
        await applyTGCommand(commandEvent('/note felt dizzy after lunch'), 9, { ...domainsFor(records, now), editReply });

        expect(await records.list('weight')).toMatchObject([{ weight: 81.2, recordId: 'tg-8' }]);
        expect(await records.list('note')).toMatchObject([{ content: 'felt dizzy after lunch', recordId: 'tg-9' }]);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/81\.2 kg/));
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Note saved/));
    });

    it('/intake confirms every dose already due, and reports how many', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/intake'), 10, { ...domainsFor(records, now), editReply });

        const intakes = await records.list('intake');
        const atSlot = intakes.filter((i) => i.scheduled_at === SLOT_ISO);
        expect(atSlot.every((i) => i.status === 'TAKEN')).toBe(true);
        // The dose 12h later was NOT due at message time — confirming it would be a lie.
        const later = intakes.find((i) => i.scheduled_at !== SLOT_ISO);
        expect(later.status).toBe('PENDING');
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Confirmed 2 medications/));
    });

    // F4 (bd med-wi09.12): "took my meds" is today's due doses only — never an
    // earlier day's missed one (that would fake adherence and move stock).
    it('/intake leaves an earlier day\'s missed dose alone', async () => {
        const seeded = seed();
        const yesterday = new Date((SLOT_UNIX - 12 * 3600) * 1000).toISOString();
        seeded.intake.push({ recordId: 'intake-med-a-yesterday', deleted: false, medication_id: 'med-a', scheduled_at: yesterday, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' });
        const records = fakeRecords(seeded);
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/intake'), 12, { ...domainsFor(records, now), editReply });

        const intakes = await records.list('intake');
        expect(intakes.filter((i) => i.scheduled_at === SLOT_ISO).every((i) => i.status === 'TAKEN')).toBe(true);
        expect(intakes.find((i) => i.recordId === 'intake-med-a-yesterday').status).toBe('PENDING');
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Confirmed 2 medications/));
    });

    it('generic verbosity never echoes a health value back through Telegram', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/bp 128 84'), 11, { ...domainsFor(records, now), verbosity: 'generic', editReply });

        const [, text] = editReply.mock.calls[0];
        expect(text).toBe('✅ Recorded.');
        expect(text).not.toContain('128');
        expect(text).not.toContain('84');
    });

    it('an invalid reading is refused with a usage hint and writes nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        // Transposed systolic/diastolic — unrecoverable once it is a chart point.
        await applyTGCommand(commandEvent('/bp 12 80'), 12, { ...domainsFor(records, now), editReply });

        expect(await records.list('bp')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/systolic must be the larger/));
    });

    it('unknown and not-yet-supported commands are answered, not silently dropped', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/bogus'), 13, { ...domainsFor(records, now), editReply });
        await applyTGCommand(commandEvent('/tz'), 14, { ...domainsFor(records, now), editReply });

        expect(editReply).toHaveBeenNthCalledWith(1, REPLY_ID, expect.stringMatching(/don't understand \/bogus/));
        expect(editReply).toHaveBeenNthCalledWith(2, REPLY_ID, expect.stringMatching(/\/tz isn't available over chat yet/));
    });

    it('/workout logs a completed ad-hoc session through the shared workout domain', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        // The domain injected by domainsFor stamps from `now`; the applier wires
        // the arrival clock in production, but here we only assert the session is
        // created, completed, and labelled — not the backdating (its own test).
        await applyTGCommand(commandEvent('/workout legs'), 14, { ...domainsFor(records, now), editReply });

        const sessions = await records.list('workoutsession');
        expect(sessions).toHaveLength(1);
        expect(sessions[0]).toMatchObject({ status: 'completed', notes: 'legs', recordId: 'tg-14' });
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Logged workout: legs/));
    });

    it('a bare /workout logs an unnamed completed workout', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/workout'), 15, { ...domainsFor(records, now), editReply });

        const sessions = await records.list('workoutsession');
        expect(sessions).toMatchObject([{ status: 'completed', recordId: 'tg-15' }]);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Workout logged/));
    });

    it('re-draining the same /workout event overwrites its session instead of logging a second workout', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const opts = { ...domainsFor(records, now), editReply: vi.fn() };
        await applyTGCommand(commandEvent('/workout legs'), 14, opts);
        await applyTGCommand(commandEvent('/workout legs'), 14, opts);

        expect(await records.list('workoutsession')).toHaveLength(1);
    });

    // bd med-3q8.2: the drain is idempotent by its deterministic recordId, so it
    // must not go through createAdHocSession's resume-the-live-session guard —
    // adopting the app's in-flight session would complete someone's workout out
    // from under them, and leave the tg-<id> record unwritten (so a re-drain
    // would log yet another session).
    it('/workout logs its own session instead of completing one the user has in progress', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const opts = { ...domainsFor(records, now), editReply: vi.fn() };
        const live = await opts.workout.createAdHocSession();

        await applyTGCommand(commandEvent('/workout legs'), 14, opts);

        const sessions = await records.list('workoutsession');
        expect(sessions).toHaveLength(2);
        expect(sessions.find((s) => s.id === live.id).status).toBe('in_progress');
        expect(sessions.find((s) => s.recordId === 'tg-14')).toMatchObject({ status: 'completed', notes: 'legs' });
    });

    it('/activity parses the description client-side and logs one manual mi-band activity', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/activity 2km bicycle'), 25, { ...domainsFor(records, now), editReply });

        const miband = await records.list('miband');
        expect(miband).toHaveLength(1);
        expect(miband[0]).toMatchObject({ activity_name: 'Bicycle ride', source: 'manual', activity_type: 0, recordId: 'tg-25' });
        // duration_minutes (12) summed → seconds.
        expect(miband[0].duration_sec).toBe(720);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Logged cardio: Bicycle ride/));
    });

    it('/activity records the parsed distance (2km bicycle -> distance_m 2000) and shows it in the reply', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        const domains = domainsFor(records, now, stubAIClient(TWO_EGGS), stubActivityAIClient({ distanceM: 2000 }));
        await applyTGCommand(commandEvent('/activity 2km bicycle'), 25, { ...domains, editReply });

        const miband = await records.list('miband');
        expect(miband[0].distance_m).toBe(2000);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Logged cardio: Bicycle ride — 2\.0km/));
    });

    it('/activity with a mile distance records ~8047m', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const domains = domainsFor(records, now, stubAIClient(TWO_EGGS), stubActivityAIClient({ name: 'Run', distanceM: 8047 }));
        await applyTGCommand(commandEvent('/activity 5 mi run'), 25, { ...domains, editReply: vi.fn() });

        const miband = await records.list('miband');
        expect(miband[0].distance_m).toBe(8047);
    });

    it('/activity with no stated distance records distance_m 0 (no regression)', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/activity bench press'), 25, { ...domainsFor(records, now), editReply });

        const miband = await records.list('miband');
        expect(miband[0].distance_m).toBe(0);
        // reply has no distance suffix when distance is 0.
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Logged cardio: Bicycle ride\./));
    });

    it('re-draining the same /activity event overwrites its own row instead of logging a second activity', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const opts = { ...domainsFor(records, now), editReply: vi.fn() };
        await applyTGCommand(commandEvent('/activity 2km bicycle'), 25, opts);
        await applyTGCommand(commandEvent('/activity 2km bicycle'), 25, opts);

        expect(await records.list('miband')).toHaveLength(1);
    });

    it('bare /activity is refused with a usage hint and logs nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/activity'), 26, { ...domainsFor(records, now), editReply });

        expect(await records.list('miband')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Usage: \/activity/));
    });

    it('/activity with no configured key tells the user to add one, acks, and logs nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        // Resolves (event acked) rather than throwing — a missing key is permanent
        // for this message, so re-queuing forever would stall the mailbox.
        await expect(applyTGCommand(commandEvent('/activity 2km bicycle'), 27, { ...domainsFor(records, now, stubAIClient(TWO_EGGS), noKeyAIClient()), editReply }))
            .resolves.toBeUndefined();

        expect(await records.list('miband')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/add an OpenAI key/));
    });

    it('/food parses the description client-side and logs the meal, backdated to arrival', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/food 2 eggs'), 20, { ...domainsFor(records, now), editReply });

        const logs = await records.list('foodlog');
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ name: 'eggs', weight: 100, recordId: 'tg-20-0' });
        // Backdated to when the message arrived (drain rule 4), not the drain.
        expect(Date.parse(logs[0].eaten_at)).toBe(CMD_MS);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Logged 1 food item/));
    });

    it('re-draining the same /food event overwrites its own rows instead of duplicating', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const opts = { ...domainsFor(records, now), editReply: vi.fn() };
        await applyTGCommand(commandEvent('/food 2 eggs'), 20, opts);
        await applyTGCommand(commandEvent('/food 2 eggs'), 20, opts);

        const logs = await records.list('foodlog');
        expect(logs).toHaveLength(1);
        // med-5jq.4: the item is linked to a catalog product, and the re-drain
        // resolves to that same product instead of creating a second one.
        const products = await records.list('foodproduct');
        expect(products).toHaveLength(1);
        expect(logs[0].product_id).toBe(products[0].recordId);
    });

    it('a re-drain the model parses under another name keeps the first link: no orphan product, no second use', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const names = ['Boiled egg', 'eggs, boiled'];
        const aiClient = { parseMealFromDescription: async () => ({ items: [{ ...TWO_EGGS[0], name: names.shift() }] }) };
        const opts = { ...domainsFor(records, now, aiClient), editReply: vi.fn() };
        await applyTGCommand(commandEvent('/food 2 eggs'), 20, opts);
        await applyTGCommand(commandEvent('/food 2 eggs'), 20, opts);

        const products = await records.list('foodproduct');
        expect(products).toHaveLength(1);
        expect(products[0]).toMatchObject({ name: 'Boiled egg', usage_count: 1 });
        expect(await records.list('foodlog')).toMatchObject([{ name: 'Boiled egg', product_id: products[0].recordId }]);
    });

    it('two devices draining the same /food event with no shared state converge on ONE product after exchanging ops', async () => {
        const drain = async (name, atMs) => {
            const records = fakeRecords(seed());
            const aiClient = { parseMealFromDescription: async () => ({ items: [{ ...TWO_EGGS[0], name }] }) };
            await applyTGCommand(commandEvent('/food 2 eggs'), 20, { ...domainsFor(records, () => atMs, aiClient), editReply: vi.fn() });
            return records.dump();
        };
        const a = await drain('Kharcho', DRAIN_MS);
        const b = await drain('Kharcho soup', DRAIN_MS + 1000);
        // sync.js applyIncoming: an incoming op lands only when its clientTs is strictly greater.
        const receive = (into, from, type) => {
            for (const op of from[type]) {
                const i = into[type].findIndex((r) => r.recordId === op.recordId);
                if (i < 0) into[type].push(op);
                else if (op.clientTs > into[type][i].clientTs) into[type][i] = op;
            }
        };
        const a0 = JSON.parse(JSON.stringify(a));
        for (const type of ['foodproduct', 'foodlog']) { receive(a, b, type); receive(b, a0, type); }

        expect(a.foodproduct).toEqual(b.foodproduct);
        expect(a.foodproduct).toHaveLength(1);
        expect(a.foodproduct[0]).toMatchObject({ recordId: 'foodproduct-tg-20-0', name: 'Kharcho soup' });
        expect(a.foodlog).toEqual(b.foodlog);
        expect(a.foodlog.map((l) => l.product_id)).toEqual(['foodproduct-tg-20-0']);
    });

    it('bare /food is refused with a usage hint and logs nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGCommand(commandEvent('/food'), 21, { ...domainsFor(records, now), editReply });

        expect(await records.list('foodlog')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Usage: \/food/));
    });

    it('/food with no configured key tells the user to add one, acks, and logs nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        // Resolves (event acked) rather than throwing — a missing key is permanent
        // for this message, so re-queuing forever would stall the mailbox.
        await expect(applyTGCommand(commandEvent('/food 2 eggs'), 22, { ...domainsFor(records, now, noKeyAIClient()), editReply }))
            .resolves.toBeUndefined();

        expect(await records.list('foodlog')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/add an OpenAI key/));
    });

    it('/food with trial consent not granted offers the one-tap Allow button, acks, and logs nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        // Resolves (event acked): ungranted consent is permanent for this
        // message — re-queuing would retry it on every drain tick forever.
        await expect(applyTGCommand(commandEvent('/food 2 eggs'), 23, { ...domainsFor(records, now, consentRefusingAIClient()), editReply }))
            .resolves.toBeUndefined();

        expect(await records.list('foodlog')).toHaveLength(0);
        // The button (med-eas.61) carries the navigation, so the text no longer
        // spells out a Settings path — and it rides the scope the gate refused.
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, CONSENT_TEXT, { trialConsentScope: 'ai' });
    });

    it('/activity with trial consent not granted offers the same Allow button', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await expect(applyTGCommand(commandEvent('/activity 30 min run'), 24, { ...domainsFor(records, now, stubAIClient(TWO_EGGS), consentRefusingAIClient()), editReply }))
            .resolves.toBeUndefined();

        expect(await records.list('miband')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, CONSENT_TEXT, { trialConsentScope: 'ai' });
    });

    it('a failed edit never fails the drain — the record is already in the vault', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const editReply = vi.fn().mockRejectedValue(new Error('telegram down'));
        // Resolves: a Telegram outage must not strand an event whose write landed.
        await expect(applyTGCommand(commandEvent('/bp 128 84'), 15, { ...domainsFor(records, now), editReply }))
            .resolves.toBeUndefined();
        expect(await records.list('bp')).toHaveLength(1);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    // --- Photo food logging (bd med-vcv.1) ---
    function photoEvent() {
        return { kind: TG_PHOTO, file_id: 'large', mime: 'image/jpeg', size: 9000, at_unix: CMD_UNIX, reply_message_id: REPLY_ID };
    }
    // A fetch that returns a Blob-like the aiClient stub never actually reads.
    function okFetchPhoto() {
        return vi.fn().mockResolvedValue({ type: 'image/jpeg', size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
    }
    // foodAI only (the piece applyTGPhoto needs) built from a real domain + stub aiClient.
    function foodAIFor(records, now, aiClient = stubAIClient(TWO_EGGS)) {
        return createFoodAIDomain({ aiClient, foodDomain: createFoodDomain({ records, now, timeZone: 'UTC' }), now });
    }

    it('a photo is fetched, AI-parsed, and logged — backdated to arrival', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await applyTGPhoto(photoEvent(), 30, { foodAI: foodAIFor(records, now), editReply, fetchPhoto: okFetchPhoto() });

        const logs = await records.list('foodlog');
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ name: 'eggs', weight: 100, recordId: 'tg-30-0' });
        expect(Date.parse(logs[0].eaten_at)).toBe(CMD_MS);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Logged 1 food item/));
    });

    it('a photo caption reaches the vision model — it is where portions come from', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const parseMealFromImage = vi.fn().mockResolvedValue({ items: TWO_EGGS });
        const foodAI = createFoodAIDomain({
            aiClient: { ...stubAIClient(TWO_EGGS), parseMealFromImage },
            foodDomain: createFoodDomain({ records, now, timeZone: 'UTC' }),
            now,
        });
        const event = { ...photoEvent(), caption: 'chicken salad, 300g' };
        await applyTGPhoto(event, 34, { foodAI, editReply: vi.fn(), fetchPhoto: okFetchPhoto() });

        expect(parseMealFromImage).toHaveBeenCalledWith(expect.anything(), 'chicken salad, 300g', expect.anything());
    });

    it('re-draining the same photo event overwrites its own rows instead of duplicating', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const opts = { foodAI: foodAIFor(records, now), editReply: vi.fn(), fetchPhoto: okFetchPhoto() };
        await applyTGPhoto(photoEvent(), 30, opts);
        await applyTGPhoto(photoEvent(), 30, opts);

        expect(await records.list('foodlog')).toHaveLength(1);
        expect(await records.list('foodproduct')).toHaveLength(1);
    });

    it('a photo the relay cannot fetch is answered and acked, logging nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const editReply = vi.fn();
        const fetchPhoto = vi.fn().mockRejectedValue(new Error('photo fetch failed: 502'));
        await expect(applyTGPhoto(photoEvent(), 31, { foodAI: foodAIFor(records, now), editReply, fetchPhoto }))
            .resolves.toBeUndefined();

        expect(await records.list('foodlog')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/Couldn't fetch that photo/));
        warn.mockRestore();
    });

    it('a photo with no configured key tells the user to add one, acks, and logs nothing', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await expect(applyTGPhoto(photoEvent(), 32, { foodAI: foodAIFor(records, now, noKeyAIClient()), editReply, fetchPhoto: okFetchPhoto() }))
            .resolves.toBeUndefined();

        expect(await records.list('foodlog')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/add an OpenAI key/));
    });

    it('a photo with trial consent not granted points at Settings — not the misleading "no food" reply', async () => {
        const records = fakeRecords(seed());
        const now = () => DRAIN_MS;
        const editReply = vi.fn();
        await expect(applyTGPhoto(photoEvent(), 33, { foodAI: foodAIFor(records, now, consentRefusingAIClient()), editReply, fetchPhoto: okFetchPhoto() }))
            .resolves.toBeUndefined();

        expect(await records.list('foodlog')).toHaveLength(0);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, CONSENT_TEXT, { trialConsentScope: 'ai' });
    });

    // --- Free-text AI agent (bd med-vcv.2) ---
    // The loop itself is pinned in tg-agent.test.js; here the agent is a stub so
    // only applyTGText's own responsibility — reply, verbosity, error-ack — is
    // under test, the same way the food tests stub the provider boundary.
    function textEvent(text) {
        return { kind: TG_TEXT, text, at_unix: CMD_UNIX, reply_message_id: REPLY_ID };
    }

    it('a free-text message gets the agent answer as its edited reply', async () => {
        const records = fakeRecords();
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('Logged 2 eggs (140 kcal).') };
        await applyTGText(textEvent('i ate two eggs'), 40, { agent, records, editReply });
        // 2nd arg: the SENT time, which ages the conversation history (med-48x).
        expect(agent.run).toHaveBeenCalledWith('i ate two eggs', CMD_UNIX * 1000);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, `Logged 2 eggs (140 kcal).\n\n${NOTHING_LINE}`);
    });

    it('re-draining the same free-text event does NOT re-run the (non-idempotent, billed) agent', async () => {
        const records = fakeRecords();
        const agent = { run: vi.fn().mockResolvedValue('done') };
        const opts = { agent, records, editReply: vi.fn() };
        await applyTGText(textEvent('log my weight 80kg'), 40, opts);
        await applyTGText(textEvent('log my weight 80kg'), 40, opts);
        expect(agent.run).toHaveBeenCalledTimes(1);
    });

    // med-3q8.3: the at-most-once marker is written BEFORE the agent runs, so
    // the skip branch must still ANSWER. It used to return silently, which left
    // the user's "⏳ Queued" dangling forever whenever a run was cut short
    // between the marker and its reply (closed tab, reload, a throw in the
    // drain) — the next drain then acked the event having said nothing.
    it('a redelivery re-issues the answer the first run composed', async () => {
        const records = fakeRecords();
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('Your BP averaged 128/84.') };
        const opts = { agent, records, editReply };
        await applyTGText(textEvent('what was my bp'), 47, opts);
        await applyTGText(textEvent('what was my bp'), 47, opts);
        expect(agent.run).toHaveBeenCalledTimes(1);
        expect(editReply).toHaveBeenCalledTimes(2);
        expect(editReply.mock.calls[1]).toEqual([REPLY_ID, `Your BP averaged 128/84.\n\n${NOTHING_LINE}`]);
    });

    it('a replayed trial-consent refusal keeps its Allow button — the text points at one', async () => {
        const records = fakeRecords();
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockRejectedValue(Object.assign(new Error('consent'), { code: 'trial_consent_required', scope: 'tg' })) };
        const opts = { agent, records, editReply };
        await applyTGText(textEvent('hi'), 49, opts);
        await applyTGText(textEvent('hi'), 49, opts);
        expect(editReply.mock.calls[1]).toEqual([REPLY_ID, CONSENT_TEXT, { trialConsentScope: 'tg' }]);
    });

    // bd med-ramv: a marker with no reply is an interrupted run (iOS suspended
    // the page, a reload) — or one still going in another tab. Four steps.
    const NOW = 1_800_000_000_000;
    const staleMarker = (extra = {}) => fakeRecords({ tgagentrun: [{ recordId: 'tgtext-48', deleted: false, clientTs: NOW - 3 * 60 * 1000, startedAt: NOW - 3 * 60 * 1000, ...extra }] });

    it('an older bundle\'s reply-less marker is terminal, never retried — it may already have written', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn() };
        const records = fakeRecords({ tgagentrun: [{ recordId: 'tgtext-48', deleted: false, clientTs: NOW - 30 * 1000 }] });
        await applyTGText(textEvent('log 80kg'), 48, { agent, records, editReply, now: () => NOW });
        expect(agent.run).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, UNSURE_TEXT);
    });

    it('a startedAt beyond the lease in the future (clock jumped back) is stale, not leased', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('Hello.') };
        await applyTGText(textEvent('hi'), 48, { agent, records: staleMarker({ startedAt: NOW + 3 * 60 * 1000 }), editReply, now: () => NOW });
        expect(agent.run).toHaveBeenCalledTimes(1);
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, `Hello.\n\n${NOTHING_LINE}`);
    });

    it('a fresh reply-less marker is leased to another tab: throws, no edit, no run', async () => {
        const records = fakeRecords({ tgagentrun: [{ recordId: 'tgtext-48', deleted: false, clientTs: NOW - 30 * 1000, startedAt: NOW - 30 * 1000 }] });
        const editReply = vi.fn();
        const agent = { run: vi.fn() };
        await expect(applyTGText(textEvent('what was my bp'), 48, { agent, records, editReply, now: () => NOW })).rejects.toThrow();
        expect(agent.run).not.toHaveBeenCalled();
        expect(editReply).not.toHaveBeenCalled();
    });

    // Argus P1: the sync port skew-corrects clientTs into server time, so the
    // lease must age on startedAt (this device's clock), not clientTs.
    it('the lease holds on a clock-skewed port that rewrites clientTs', async () => {
        const records = fakeRecords();
        const put = records.put;
        records.put = (type, record) => put(type, { ...record, clientTs: record.clientTs - 10 * 60 * 1000 }); // device 10 min fast
        const secondTab = { run: vi.fn() };
        const editReply = vi.fn();
        let leased;
        const agent = { run: async () => {
            leased = await applyTGText(textEvent('hi'), 48, { agent: secondTab, records, editReply, now: () => NOW }).then(() => false, () => true);
            return 'Hello.';
        } };
        await applyTGText(textEvent('hi'), 48, { agent, records, editReply, now: () => NOW });
        expect(leased).toBe(true);
        expect(secondTab.run).not.toHaveBeenCalled();
        expect(editReply.mock.calls).toEqual([[REPLY_ID, `Hello.\n\n${NOTHING_LINE}`]]);
    });

    it('a stale interrupted run with no write is retried once and answered', async () => {
        const records = staleMarker();
        const puts = [];
        const put = records.put;
        records.put = async (type, record) => { puts.push(record); return put(type, record); };
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('Your BP averaged 128/84.') };
        await applyTGText(textEvent('what was my bp'), 48, { agent, records, editReply, now: () => NOW });
        expect(agent.run).toHaveBeenCalledTimes(1);
        // The retry re-put renews the lease (finalReply then drops startedAt).
        expect(puts[0]).toMatchObject({ attempts: 1, startedAt: NOW });
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, `Your BP averaged 128/84.\n\n${NOTHING_LINE}`);
        expect(await records.list('tgagentrun')).toEqual([expect.objectContaining({ attempts: 1, reply: `Your BP averaged 128/84.\n\n${NOTHING_LINE}` })]);
    });

    it('a stale interrupted run that already wrote never says Done and never runs again, on any later drain', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn() };
        const opts = { agent, records: staleMarker({ wrote: true }), editReply, now: () => NOW };
        await applyTGText(textEvent('log 80kg'), 48, opts);
        await applyTGText(textEvent('log 80kg'), 48, opts);
        expect(agent.run).not.toHaveBeenCalled();
        expect(editReply.mock.calls).toEqual([[REPLY_ID, UNSURE_TEXT], [REPLY_ID, UNSURE_TEXT]]);
    });

    it('a stale interrupted retry that never started a write says it was not saved', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn() };
        await applyTGText(textEvent('what was my bp'), 48, { agent, records: staleMarker({ attempts: 1 }), editReply, now: () => NOW });
        expect(agent.run).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, NOT_SAVED_TEXT);
    });

    it('a tool write through the agent router flags the marker wrote BEFORE the row lands', async () => {
        const records = fakeRecords();
        const order = [];
        const put = records.put;
        records.put = async (type, record) => {
            order.push(type === 'tgagentrun' ? `marker${record.wrote ? ':wrote' : ''}` : type);
            return put(type, record);
        };
        const router = createInboxRouter({ accountId: 'a' }, { records, now: () => NOW, timeZone: 'Europe/Berlin' });
        const agent = { run: async () => { await router('/api/notes', 'POST', { content: 'felt dizzy' }); return 'Noted.'; } };
        await applyTGText(textEvent('note: felt dizzy'), 48, { agent, records, editReply: vi.fn(), now: () => NOW });
        expect(order.slice(0, 3)).toEqual(['marker', 'marker:wrote', 'note']);
        // Outside a run the router writes without touching any marker.
        await router('/api/notes', 'POST', { content: 'later' });
        expect(order.at(-1)).toBe('note');
        expect(order.filter((t) => t === 'marker:wrote')).toHaveLength(1);
    });

    // records.update (the locked read-modify-write behind the integrations
    // PATCH, bd med-yzag) is a write too: it flags before it runs (bd med-ob00).
    it('a records.update write through the agent router flags the marker wrote first', async () => {
        const records = fakeRecords();
        const order = [];
        const put = records.put;
        records.put = async (type, record) => {
            order.push(type === 'tgagentrun' ? `marker${record.wrote ? ':wrote' : ''}` : type);
            return put(type, record);
        };
        records.update = async (type, id, fn) => {
            order.push(`update:${type}`);
            const next = fn((await records.list(type)).find((r) => r.recordId === id) || null);
            return next ? put(type, next) : null;
        };
        const router = createInboxRouter({ accountId: 'a' }, { records, now: () => NOW, timeZone: 'Europe/Berlin' });
        const agent = { run: async () => { await router('/api/settings/integrations', 'PATCH', { elevenlabs: { agent_id: 'fixture-agent' } }); return 'Saved.'; } };
        await applyTGText(textEvent('set my voice agent'), 48, { agent, records, editReply: vi.fn(), now: () => NOW });
        expect(order.slice(0, 3)).toEqual(['marker', 'marker:wrote', 'update:integrations']);
    });

    // The wrote re-put must keep the run's lease and retry count: without
    // startedAt a run that died after writing would read as legacy ("could not
    // finish", no lease).
    it('the wrote marker keeps the run\'s startedAt and attempts', async () => {
        const records = staleMarker();
        let clock = NOW;
        const router = createInboxRouter({ accountId: 'a' }, { records, now: () => clock, timeZone: 'Europe/Berlin' });
        let midRun;
        const agent = { run: async () => {
            clock = NOW + 5000;
            await router('/api/notes', 'POST', { content: 'felt dizzy' });
            midRun = (await records.list('tgagentrun'))[0];
            return 'Noted.';
        } };
        await applyTGText(textEvent('note: felt dizzy'), 48, { agent, records, editReply: vi.fn(), now: () => clock });
        expect(midRun).toMatchObject({ wrote: true, startedAt: NOW, attempts: 1 });
    });

    it('generic verbosity suppresses the answer so no health value crosses Telegram', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('Your BP this week averaged 128/84.') };
        await applyTGText(textEvent('what was my bp?'), 41, { agent, records: fakeRecords(), verbosity: 'generic', editReply });
        const [, text] = editReply.mock.calls[0];
        expect(text).toBe(NOTHING_SAVED_TEXT);
        expect(text).not.toContain('128');
    });

    it('a long answer is truncated under the relay edit cap', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('x'.repeat(5000)) };
        await applyTGText(textEvent('tell me everything'), 42, { agent, records: fakeRecords(), editReply });
        const [, text] = editReply.mock.calls[0];
        expect([...text].length).toBeLessThanOrEqual(900);
        expect(text.endsWith(`…\n\n${NOTHING_LINE}`)).toBe(true);
    });

    it('a no-key agent tells the user to add one and acks', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockRejectedValue(Object.assign(new Error('no key'), { code: 'no_api_key' })) };
        await expect(applyTGText(textEvent('hi'), 43, { agent, records: fakeRecords(), editReply })).resolves.toBeUndefined();
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/add an OpenAI key/));
    });

    it('an agent refused for missing trial consent offers the one-tap Allow button, not "try again"', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockRejectedValue(Object.assign(new Error('consent'), { code: 'trial_consent_required', scope: 'tg' })) };
        await expect(applyTGText(textEvent('hi'), 45, { agent, records: fakeRecords(), editReply })).resolves.toBeUndefined();
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, CONSENT_TEXT, { trialConsentScope: 'tg' });
    });

    // The other refusal: no key of the user's own AND no trial to allow. An
    // "Allow trial AI" button there would deep-link to a toggle that changes
    // nothing, so the reply must stay button-less (2-arg editReply call).
    it('a no-key agent gets no consent button — there is no trial to allow', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockRejectedValue(Object.assign(new Error('no key'), { code: 'no_api_key' })) };
        await applyTGText(textEvent('hi'), 46, { agent, records: fakeRecords(), editReply });
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, expect.stringMatching(/add an OpenAI key/));
    });

    it('any other agent failure is answered and acked, never left dangling', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockRejectedValue(new Error('provider exploded')) };
        await expect(applyTGText(textEvent('hi'), 44, { agent, records: fakeRecords(), editReply })).resolves.toBeUndefined();
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, NOT_SAVED_TEXT);
        warn.mockRestore();
    });

    it('an empty agent answer with nothing saved still answers, and not with Done', async () => {
        const editReply = vi.fn();
        const agent = { run: vi.fn().mockResolvedValue('   ') };
        await applyTGText(textEvent('hi'), 45, { agent, records: fakeRecords(), editReply });
        expect(editReply).toHaveBeenCalledWith(REPLY_ID, NOT_SAVED_TEXT);
    });
});

// The parser lives in web/domain/tgcommand.js (pure, runtime-agnostic) and is
// exercised end-to-end above; this table pins the edges that are cheap to get
// wrong and expensive to notice — the "@botname" group form especially, since
// the relay's Go botCommand() and this must agree on what counts as a command.
describe('tgcommand.js — parsing', () => {
    it('normalizes the command token the same way the relay does', () => {
        expect(commandToken('/BP 120 80')).toBe('/bp');
        expect(commandToken('/bp@my_med_bot 120 80')).toBe('/bp');
        expect(commandToken('  /note hello')).toBe('/note');
        expect(commandToken('two eggs')).toBe('');
        expect(commandToken('')).toBe('');
    });

    it('accepts both separator styles bot mode accepts', () => {
        expect(parseCommand('/bp 120 80')).toMatchObject({ kind: 'bp', systolic: 120, diastolic: 80, pulse: null });
        expect(parseCommand('/bp 120/80')).toMatchObject({ kind: 'bp', systolic: 120, diastolic: 80 });
        expect(parseCommand('/bp 120/80 65')).toMatchObject({ kind: 'bp', pulse: 65 });
    });

    it('rejects readings that would silently corrupt a chart', () => {
        expect(parseCommand('/bp 12 80').kind).toBe('invalid');   // transposed
        expect(parseCommand('/bp 120').kind).toBe('invalid');     // missing diastolic
        expect(parseCommand('/bp abc def').kind).toBe('invalid');
        expect(parseCommand('/weight 900').kind).toBe('invalid');
        expect(parseCommand('/weight').kind).toBe('invalid');
        expect(parseCommand('/note').kind).toBe('invalid');
    });

    it('accepts a decimal comma, which half of Europe types', () => {
        expect(parseCommand('/weight 81,2')).toMatchObject({ kind: 'weight', weight: 81.2 });
    });

    it('separates "not yet" from "no idea", because they are different apologies', () => {
        expect(parseCommand('/tz')).toMatchObject({ kind: 'unsupported', command: '/tz' });
        expect(parseCommand('/bogus')).toMatchObject({ kind: 'unknown', command: '/bogus' });
    });

    it('/food keeps the free-text remainder verbatim for a client-side AI parse', () => {
        expect(parseCommand('/food two eggs')).toMatchObject({ kind: 'food', command: '/food', text: 'two eggs' });
        expect(parseCommand('/food').kind).toBe('invalid');
    });

    it('/workout keeps an optional name and treats a bare command as valid', () => {
        expect(parseCommand('/workout legs')).toMatchObject({ kind: 'workout', command: '/workout', name: 'legs' });
        expect(parseCommand('/workout')).toMatchObject({ kind: 'workout', command: '/workout', name: '' });
    });

    it('/activity keeps the free-text remainder verbatim and no longer refuses', () => {
        expect(parseCommand('/activity 2km bicycle')).toMatchObject({ kind: 'activity', command: '/activity', text: '2km bicycle' });
        expect(parseCommand('/activity').kind).toBe('invalid');
        expect(parseCommand('/activity')).toMatchObject({ command: '/activity', hint: expect.stringMatching(/Usage: \/activity/) });
    });

    it('marks relay-answered commands local, and free text as not a command', () => {
        expect(parseCommand('/start').kind).toBe('local');
        expect(parseCommand('/help').kind).toBe('local');
        expect(parseCommand('I ate two eggs').kind).toBe('not_a_command');
    });
});

// bd med-vcv.3 — the self-refining tgprefs note. These drive the REAL tg-agent
// (with a stub `chat`) and the REAL vault prefs port (makeTGPrefsPort over the
// fake records), so the two properties that matter — the note reaching the
// system prompt, and remember_preference appending oldest-out under the cap —
// are exercised end-to-end, not mocked. Only the LLM boundary is stubbed.
describe('inbox-apply.js — self-refining tgprefs (med-vcv.3)', () => {
    const TXT_UNIX = SLOT_UNIX + 3600;
    const TXT_MS = TXT_UNIX * 1000; // when the message was SENT — 3h before DRAIN_MS
    const REPLY_ID = 4343;
    const now = () => DRAIN_MS;
    const stubDispatcher = { handle: vi.fn() }; // no mcp_* tool is exercised here
    const textEvent = (text, atUnix = TXT_UNIX) => ({ kind: TG_TEXT, text, at_unix: atUnix, reply_message_id: REPLY_ID });
    const rememberCall = (note, id = 't1') => ({
        content: '',
        tool_calls: [{ id, function: { name: 'remember_preference', arguments: JSON.stringify({ note }) } }],
    });

    // (a) INJECT
    it('injects the stored tgprefs note into the agent system prompt', async () => {
        const records = fakeRecords({ tgprefs: [{ recordId: 'tgprefs', deleted: false, note: '"my usual" = 2 eggs + toast' }] });
        const captured = [];
        const chat = vi.fn(async ({ messages }) => { captured.push(messages); return { content: 'ok' }; });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, prefs: makeTGPrefsPort(records, now) });

        await applyTGText(textEvent('what did i have'), 50, { agent, records, editReply: vi.fn(), now });

        const system = captured[0].find((m) => m.role === 'system').content;
        expect(system).toContain('"my usual" = 2 eggs + toast');
        expect(system).toContain('how THIS user talks');
    });

    it('leaves the system prompt at the base when no note is stored', async () => {
        const records = fakeRecords();
        const captured = [];
        const chat = vi.fn(async ({ messages }) => { captured.push(messages); return { content: 'ok' }; });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, prefs: makeTGPrefsPort(records, now) });

        await applyTGText(textEvent('hi'), 51, { agent, records, editReply: vi.fn(), now });

        const system = captured[0].find((m) => m.role === 'system').content;
        // No note → no injection header dangling on the base prompt.
        expect(system).not.toContain('how THIS user talks');
    });

    // (b) APPEND + CAP
    it('the agent appends a durable preference to the tgprefs vault record', async () => {
        const records = fakeRecords();
        const chat = vi.fn()
            .mockResolvedValueOnce(rememberCall('"my usual" = 2 eggs + toast'))
            .mockResolvedValueOnce({ content: 'Noted.' });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, prefs: makeTGPrefsPort(records, now) });

        await applyTGText(textEvent('by my usual i mean 2 eggs and toast'), 52, { agent, records, editReply: vi.fn(), now });

        const rec = (await records.list('tgprefs')).find((r) => r.recordId === 'tgprefs' && !r.deleted);
        expect(rec.note).toContain('"my usual" = 2 eggs + toast');
    });

    it('appending past the cap drops the OLDEST whole lines and stays within it', async () => {
        // 40 lines × exactly 100 chars each = 4039 with newlines, just under the 4096 cap.
        const seedLines = Array.from({ length: 40 }, (_, i) => `line${i}`.padEnd(100, '.'));
        const records = fakeRecords({ tgprefs: [{ recordId: 'tgprefs', deleted: false, note: seedLines.join('\n') }] });
        const newLine = 'newpref'.padEnd(100, '.');
        const chat = vi.fn()
            .mockResolvedValueOnce(rememberCall(newLine))
            .mockResolvedValueOnce({ content: 'Noted.' });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, prefs: makeTGPrefsPort(records, now) });

        await applyTGText(textEvent('remember this'), 53, { agent, records, editReply: vi.fn(), now });

        const note = (await records.list('tgprefs')).find((r) => r.recordId === 'tgprefs' && !r.deleted).note;
        expect(note.length).toBeLessThanOrEqual(4096);
        const noteLines = note.split('\n');
        expect(noteLines[0]).toBe(seedLines[1]);                 // oldest (line0) evicted
        expect(noteLines[noteLines.length - 1]).toBe(newLine);   // newest appended at the end
        expect(note.includes(seedLines[0])).toBe(false);
    });

    // (c) IDEMPOTENCY — no second gate; the existing tgagentrun marker gates the whole run.
    it('re-draining a free-text event runs remember_preference only ONCE', async () => {
        const records = fakeRecords();
        const chat = vi.fn()
            .mockResolvedValueOnce(rememberCall('my usual = 2 eggs'))
            .mockResolvedValueOnce({ content: 'Noted.' });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, prefs: makeTGPrefsPort(records, now) });
        const opts = { agent, records, editReply: vi.fn(), now };

        await applyTGText(textEvent('by my usual i mean 2 eggs'), 54, opts);
        await applyTGText(textEvent('by my usual i mean 2 eggs'), 54, opts);

        // First drain: one run = two chat calls. Second drain: marker present → skipped.
        expect(chat).toHaveBeenCalledTimes(2);
        const note = (await records.list('tgprefs')).find((r) => r.recordId === 'tgprefs' && !r.deleted).note;
        const occurrences = note.split('\n').filter((l) => l === 'my usual = 2 eggs').length;
        expect(occurrences).toBe(1);
    });

    // bd med-48x — the rolling conversation window. Same posture as the tgprefs
    // cases above: the REAL tg-agent over the REAL vault history port, only the
    // LLM boundary stubbed, because what matters is what actually reaches the
    // prompt and what actually survives in the record.
    const userTexts = (messages) => messages.filter((m) => m.role === 'user').map((m) => m.content);
    const chatRecord = async (records) => (await records.list('tgchat')).find((r) => r.recordId === 'tgchat' && !r.deleted);

    it('carries the previous exchange into the NEXT message context', async () => {
        const records = fakeRecords();
        const captured = [];
        // Snapshot: run() keeps pushing into the same array after this returns.
        const chat = vi.fn(async ({ messages }) => { captured.push([...messages]); return { content: `answer ${captured.length}` }; });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, history: makeTGHistoryPort(records, now) });
        const opts = { agent, records, editReply: vi.fn(), now };

        await applyTGText(textEvent('what was my bp this week'), 60, opts);
        await applyTGText(textEvent('and last week?'), 61, opts);

        // The first turn is spliced in as a plain user/assistant pair, in order,
        // ahead of the new question — that is the whole point of the feature.
        expect(captured[1].map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
        expect(captured[1].slice(1).map((m) => m.content)).toEqual([
            'what was my bp this week',
            `answer 1\n\n${NOTHING_LINE}`,
            'and last week?',
        ]);
    });

    it('sends at most the last 5 turns even when more are stored', async () => {
        const turns = Array.from({ length: 7 }, (_, i) => ({ ts: TXT_MS - (7 - i) * 60_000, user: `u${i}`, assistant: `a${i}` }));
        const records = fakeRecords({ tgchat: [{ recordId: 'tgchat', deleted: false, turns }] });
        const captured = [];
        const chat = vi.fn(async ({ messages }) => { captured.push([...messages]); return { content: 'ok' }; });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, history: makeTGHistoryPort(records, now) });

        await applyTGText(textEvent('now what'), 62, { agent, records, editReply: vi.fn(), now });

        expect(userTexts(captured[0])).toEqual(['u2', 'u3', 'u4', 'u5', 'u6', 'now what']);
    });

    // Ages by the message's own SENT time, not the drain clock (here 3h later):
    // drainInbox applies a whole backlog in one loop, so drain-time aging would
    // make days of queued messages look like one live conversation.
    it('drops a turn older than the 1h window from the prompt AND from the record', async () => {
        const stale = { ts: TXT_MS - 2 * 3600_000, user: 'ancient', assistant: 'ancient answer' };
        const fresh = { ts: TXT_MS - 60_000, user: 'recent', assistant: 'recent answer' };
        const records = fakeRecords({ tgchat: [{ recordId: 'tgchat', deleted: false, turns: [stale, fresh] }] });
        const captured = [];
        const chat = vi.fn(async ({ messages }) => { captured.push([...messages]); return { content: 'ok' }; });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, history: makeTGHistoryPort(records, now) });

        await applyTGText(textEvent('still there?'), 63, { agent, records, editReply: vi.fn(), now });

        expect(userTexts(captured[0])).toEqual(['recent', 'still there?']);
        // Pruned on write too, so an idle tab cannot resurrect it later.
        expect((await chatRecord(records)).turns.map((t) => t.user)).toEqual(['recent', 'still there?']);
    });

    // bd med-egxt — turns are aged by the message's OWN send time (med-3hr), so a
    // backlog drain can append a turn OLDER than one already stored. The
    // transcript must still read oldest-first, or the next prompt replays the
    // conversation out of order.
    it('keeps the transcript oldest-first when a backdated message is appended', async () => {
        const stored = { ts: TXT_MS, user: 'newer', assistant: 'newer answer' };
        const records = fakeRecords({ tgchat: [{ recordId: 'tgchat', deleted: false, turns: [stored] }] });
        const chat = vi.fn(async () => ({ content: 'ok' }));
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, history: makeTGHistoryPort(records, now) });

        await applyTGText(textEvent('older', TXT_UNIX - 600), 65, { agent, records, editReply: vi.fn(), now });

        expect((await chatRecord(records)).turns.map((t) => t.user)).toEqual(['older', 'newer']);
    });

    // bd med-alco — an older message can be handled after a newer one. What was
    // written later is not part of "the past hour" of that message.
    it('an older message handled late sends the last 5 turns BEFORE it, none written after it, and keeps those stored', async () => {
        const before = Array.from({ length: 6 }, (_, i) => ({ ts: TXT_MS - (6 - i) * 60_000, user: `before${i}`, assistant: 'a' }));
        const after = { ts: TXT_MS + 5 * 3600_000, user: 'after', assistant: 'after answer' };
        const records = fakeRecords({ tgchat: [{ recordId: 'tgchat', deleted: false, turns: [...before, after] }] });
        const captured = [];
        const chat = vi.fn(async ({ messages }) => { captured.push([...messages]); return { content: 'ok' }; });
        const agent = createTGAgent({ chat, dispatcher: stubDispatcher, history: makeTGHistoryPort(records, now) });

        await applyTGText(textEvent('late'), 66, { agent, records, editReply: vi.fn(), now });

        expect(userTexts(captured[0])).toEqual(['before1', 'before2', 'before3', 'before4', 'before5', 'late']);
        expect(JSON.stringify(captured[0])).not.toContain('after');
        expect((await chatRecord(records)).turns.map((t) => t.user)).toEqual(['before3', 'before4', 'before5', 'late', 'after']);
    });

    it('stores ONLY the final plain-text pair — a persisted tool_calls round would 400 the next request', async () => {
        const records = fakeRecords();
        const chat = vi.fn()
            .mockResolvedValueOnce({ content: '', tool_calls: [{ id: 'c1', function: { name: 'mcp_call', arguments: JSON.stringify({ operation_id: 'bp_list' }) } }] })
            .mockResolvedValueOnce({ content: 'Your BP averaged 128/84.' });
        const agent = createTGAgent({ chat, dispatcher: { handle: vi.fn().mockResolvedValue({ readings: [] }) }, history: makeTGHistoryPort(records, now) });

        await applyTGText(textEvent('what was my bp'), 64, { agent, records, editReply: vi.fn(), now });

        const { turns } = await chatRecord(records);
        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({ user: 'what was my bp', assistant: `Your BP averaged 128/84.\n\n${NOTHING_LINE}` });
        expect(JSON.stringify(turns)).not.toContain('tool_call');
    });
});

// bd med-w6gx.55 — "✅ Done." only when everything asked for was saved. The whole
// drain path is real (applier, agent loop, MCP responder, router, domains, the
// trial consent gate); only fetch is stubbed: the scripted model's turns, the
// meal parse, and nothing else.
describe('inbox-apply.js — the assistant says Done only when it saved (med-w6gx.55)', () => {
    const MSG_UNIX = SLOT_UNIX + 3600;
    const REPLY_ID = 5555;
    const DOSE_A = `intake-med-a-${SLOT_UNIX}`;
    const DOSE_B = `intake-med-b-${SLOT_UNIX}`;
    const SECRET = 'zebra-41'; // in every message, model answer and food name
    const EGGS = { name: `eggs ${SECRET}`, weight_grams: 100, carbs_100g: 1, protein_100g: 13, fat_100g: 11, uncertain: false };

    const write = (operation_id, body = {}, extra = {}) => ({ operation_id, body, mode: 'write', intent: 'log it', ...extra });
    const take = (...occ_ids) => write('medications.doses.act', { occ_ids, action: 'take' });
    const meal = (extra = {}) => write('food.log.from_description', { description: `2 eggs ${SECRET}`, ...extra });
    const bp = (body = {}) => write('health.bp.create', { measured_at: SLOT_ISO, systolic: 128, diastolic: 84, ...body });
    const turn = (...requests) => ({
        content: null,
        tool_calls: requests.map((r, i) => ({ id: `c${i}`, function: { name: 'mcp_call', arguments: typeof r === 'string' ? r : JSON.stringify(r) } })),
    });
    const say = (content = `All logged, ${SECRET}!`) => ({ content });
    const reads = (n) => Array.from({ length: n }, () => turn({ operation_id: 'medications.list' }));

    beforeEach(() => {
        vi.stubGlobal('document', { querySelector: (q) => (q === 'meta[name="medtracker-trial-ai"]' ? { content: '1' } : null) });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    function setup(script, { verbosity = 'generic', ai = true, tg = true, parse = { items: [EGGS] }, seedMore = {} } = {}) {
        const records = fakeRecords({
            ...seed(),
            trialconsent: [{ recordId: 'trialconsent', clientTs: 1, deleted: false, ai, voice: null, tg, anon: null, updated_at: 1, agreed: { ...TRIALCONSENT_VERSIONS } }],
            reminderdeliverypref: [{ recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery: 'telegram', verbosity }],
            ...seedMore,
        });
        const turns = [...script];
        const sent = { chat: 0, parse: 0 };
        const answer = (message) => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) });
        vi.stubGlobal('fetch', vi.fn(async (url, init) => {
            // The only other request is the claim (bd med-w6gx.62): no other page here.
            if (!String(url).startsWith('/api/trial/openai/')) return { ok: true, status: 200, json: async () => ({ state: 'mine' }) };
            const body = JSON.parse(init.body);
            if (body.messages[0].content.includes('nutrition expert')) {
                sent.parse += 1;
                return answer({ content: JSON.stringify(parse) });
            }
            sent.chat += 1;
            const next = turns.shift();
            if (next instanceof Error) throw next;
            return answer({ role: 'assistant', ...next });
        }));
        const editReply = vi.fn(async () => {});
        const applier = () => createInboxApplier({ accountId: 'a' }, { records, now: () => DRAIN_MS, editReply });
        const send = (atUnix = MSG_UNIX) => applier()({ kind: TG_TEXT, text: `took my pill ${SECRET}`, at_unix: atUnix, reply_message_id: REPLY_ID }, 9);
        const dose = async (id) => (await records.list('intake')).find((r) => r.recordId === id).status;
        const count = async (type) => (await records.list(type)).filter((r) => !r.deleted).length;
        return { records, editReply, applier, send, sent, dose, count };
    }
    // The one reply, word for word: no message text, value or tool error in it.
    const expectReply = (editReply, text, scope) => expect(editReply.mock.calls)
        .toEqual([scope ? [REPLY_ID, text, { trialConsentScope: scope }] : [REPLY_ID, text]]);

    const both = ['generic', 'detailed'];

    it.each(both)('a meal without the food permission gets the food Allow button (%s)', async (verbosity) => {
        const t = setup([turn(meal()), say()], { verbosity, ai: null });
        await t.send();
        expectReply(t.editReply, CONSENT_TEXT, 'ai');
        expect(await t.count('foodlog')).toBe(0);
        expect(t.sent).toEqual({ chat: 1, parse: 0 }); // the model never got to answer for it
    });

    it.each(both)('a dose saved before a refused meal: "not everything", with the button, and a second drain takes nothing twice (%s)', async (verbosity) => {
        const t = setup([turn(take(DOSE_A), meal()), say()], { verbosity, ai: null });
        await t.send();
        expectReply(t.editReply, PARTLY_SAVED_TEXT, 'ai');
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
        const stock = (await t.records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count;
        await t.send();
        expect(t.editReply.mock.calls[1]).toEqual([REPLY_ID, PARTLY_SAVED_TEXT, { trialConsentScope: 'ai' }]);
        expect(t.sent.chat).toBe(1);
        expect((await t.records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(stock);
    });

    // doses/act and confirm-schedule do not throw for a dose they cannot take.
    it.each(both.flatMap((v) => [
        [v, 'doses.act names no such dose', take('intake-med-a-1')],
        [v, 'doses.act without an action', write('medications.doses.act', { occ_ids: [DOSE_A] })],
        [v, 'doses.act names two doses, neither exists', take('intake-med-a-1', 'intake-med-b-1')],
        [v, 'confirm_schedule names no such dose',write('medications.confirm_schedule', { intake_ids: ['intake-med-a-1'] })],
        [v, 'intake.update names no such dose', write('medications.intake.update', { updates: [{ id: 'nope', status: 'TAKEN' }] })],
        [v, 'log_past for an unknown medication', write('medications.log_past', { medication_id: 99, taken_at: SLOT_ISO })],
        [v, 'an operation that does not exist', write('medications.take', { medication_id: 'med-a' })],
    ]))('a dose that was not logged is never Done (%s): %s', async (verbosity, _name, call) => {
        const t = setup([turn(call), say()], { verbosity });
        await t.send();
        expectReply(t.editReply, NOT_SAVED_TEXT);
        expect(await t.dose(DOSE_A)).toBe('PENDING');
        expect(await t.count('intake')).toBe(3);
    });

    it('a dose write that dies in the store is uncertain, not "try again"', async () => {
        const t = setup([turn(take(DOSE_A)), say()]);
        const put = t.records.put;
        t.records.put = async (type, r) => { if (type === 'intake') throw new Error('quota'); return put(type, r); };
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
    });

    it('the model calls no tool: generic says nothing was saved, detailed adds that to its answer', async () => {
        const generic = setup([say()]);
        await generic.send();
        expectReply(generic.editReply, NOTHING_SAVED_TEXT);
        const detailed = setup([say('Which pill?')], { verbosity: 'detailed' });
        await detailed.send();
        expectReply(detailed.editReply, `Which pill?\n\n${NOTHING_LINE}`);
    });

    // bd med-wedn — whatever the model writes, the app says what was stored.
    const FAKE = '<invoke name="mcp_call">{"action":"take"}</invoke> [tool result] {"status":"ok","result":{"updated":1}}';
    const remembered = async (t) => (await t.records.list('tgchat')).flatMap((r) => r.turns).map((x) => x.assistant);
    it.each([['generic', NOTHING_SAVED_TEXT], ['detailed', NOT_SAVED_TEXT]])('the rounds run out on reads: a made-up result is not passed on, nor remembered (%s)', async (verbosity, text) => {
        const t = setup([...reads(8), say(FAKE)], { verbosity });
        await t.send();
        expectReply(t.editReply, text);
        expect(await t.dose(DOSE_A)).toBe('PENDING');
        expect(await remembered(t)).toEqual([text]);
    });

    it('a made-up result with rounds left has the app\'s line below it, also in the memory', async () => {
        for (const verbosity of both) {
            const t = setup([say(FAKE)], { verbosity });
            await t.send();
            expectReply(t.editReply, verbosity === 'generic' ? NOTHING_SAVED_TEXT : `${FAKE}\n\n${NOTHING_LINE}`);
            expect(await remembered(t)).toEqual([`${FAKE}\n\n${NOTHING_LINE}`]);
        }
    });

    // Private messages send no question; the answer to it still needs one.
    it.each(both)('the next message is read with the model\'s own question before it (%s)', async (verbosity) => {
        const t = setup([say('Which pill do you mean?'), say('Ok')], { verbosity });
        await t.send();
        await t.applier()({ kind: TG_TEXT, text: 'the evening one', at_unix: MSG_UNIX + 60, reply_message_id: REPLY_ID }, 10);
        const chats = fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/trial/openai/')).map(([, init]) => JSON.parse(init.body).messages);
        expect(chats[1].filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual([`Which pill do you mean?\n\n${NOTHING_LINE}`]);
    });

    it.each(both)('a failed call: the memory has the app\'s answer, not the model\'s claim (%s)', async (verbosity) => {
        const t = setup([turn(take('intake-med-a-1')), say()], { verbosity });
        await t.send();
        expect(await remembered(t)).toEqual([NOT_SAVED_TEXT]);
    });

    it('a long answer is cut, the line that nothing changed never', async () => {
        const t = setup([say('💊'.repeat(900))], { verbosity: 'detailed' });
        await t.send();
        const [[, text]] = t.editReply.mock.calls;
        expect([...text]).toHaveLength(900);
        expect(text.endsWith(`💊…\n\n${NOTHING_LINE}`)).toBe(true);
    });

    it.each([
        ['the saved line', `Logged it.\n\n${SAVED_LINE}`, 'Logged it.'],
        ['other spaces, no emoji, in the middle', 'Logged it.\nupdated  in\u00a0the app. Anything else?', 'Logged it. Anything else?'],
        ['bold', 'Logged it. ✅ **Updated in the app.**', 'Logged it.'],
        ['after the emoji without a full stop', 'Logged ✅ Updated in the app', 'Logged'],
        ['the line that nothing changed, a curly apostrophe', 'Hi! Your message didn’t change anything in the app.', 'Hi!'],
        ['that line with its emoji', `${NOTHING_LINE} Hello!`, 'Hello!'],
        ['the record line', `Hello!\n${NO_RECORD_LINE}`, 'Hello!'],
        ['"Done" with its emoji', '✅ Done.\nAnything else?', 'Anything else?'],
        ['a list of what is done stays', 'Monday: ✅ Done\nTuesday: open', 'Monday: ✅ Done Tuesday: open'],
        ['the same on lines of its own', 'Today:\nMorning pill\n✅ Done\nEvening pill\n⏳ Open', 'Today: Morning pill ✅ Done Evening pill ⏳ Open'],
        ['the same from the first line on', '✅ Done\n✅ Done\n❌ Missed', '✅ Done ✅ Done ❌ Missed'],
        ['a workout stays', 'Workout:\n✅ Done. 3 sets of squats\n✅ Done. Bench', 'Workout: ✅ Done. 3 sets of squats ✅ Done. Bench'],
        ['backticks', 'Hi. ✅ `Updated in the app.`', 'Hi.'],
        ['struck through', 'Hi. ✅ ~~Updated in the app.~~', 'Hi.'],
        ['a heading', 'Hi.\n# Updated in the app.', 'Hi.'],
        ['another emoji after it', 'Hi. Updated in the app 👍', 'Hi. 👍'],
        ['one line inside another', 'Hi. ✅ Updated ✅ Updated in the app. in the app.', 'Hi.'],
        ['a quoted text stays', 'The bot says "Not saved. Try again, or log it in the app." then.', 'The bot says "Not saved. Try again, or log it in the app." then.'],
        ['a quoted line with its emoji stays', 'The bot says "✅ Updated in the app." then.', 'The bot says "✅ Updated in the app." then.'],
        ['the text for a part', `Hm. Not everything was saved. Check the app before you send it again.`, 'Hm.'],
        ['the text for a failure', `Hm. ${NOT_SAVED_TEXT}`, 'Hm.'],
        ['the text for a doubt', `Hm.\n${UNSURE_TEXT}`, 'Hm.'],
        ['many spaces before it', `Hello.\n${' '.repeat(40)}Updated in the app.`, 'Hello.'],
        ['many spaces', `✅ Updated${' '.repeat(40)}in the app. Hi`, 'Hi'],
        ['ordinary words stay', 'Your weight can be updated in the app. The plan was updated in the app settings.', 'Your weight can be updated in the app. The plan was updated in the app settings.'],
    ])('the model cannot write the app\'s own lines: %s', async (_name, answer, kept) => {
        const flat = (x) => x.replace(/\s+/g, ' ');
        const nothing = setup([say(answer)], { verbosity: 'detailed' });
        await nothing.send();
        expect(flat(nothing.editReply.mock.calls[0][1])).toBe(`${kept} ${NOTHING_LINE}`);
        expect(flat((await remembered(nothing))[0])).toBe(`${kept} ${NOTHING_LINE}`);
        const saved = setup([turn(take(DOSE_A)), say(answer)], { verbosity: 'detailed' });
        await saved.send();
        expect(flat(saved.editReply.mock.calls[0][1])).toBe(`${kept} ${SAVED_LINE}`);
        expect(flat((await remembered(saved))[0])).toBe(kept);
    });

    it('an answer of the app\'s line alone: the true line stands alone', async () => {
        const t = setup([say(SAVED_LINE)], { verbosity: 'detailed' });
        await t.send();
        expectReply(t.editReply, NOTHING_LINE);
        expect(await remembered(t)).toEqual([NOTHING_LINE]);
    });

    // bd med-6t8a — each refused call needs a save of its own, each save counts once.
    describe('one save for one refused call', () => {
        const daily = () => ({ medication: seed().medication.map((m) => ({ ...m, schedule: '{"type":"daily","times":["00:00"]}' })) });
        const H = 3600 * 1000;
        const past = (hours, more) => write('medications.log_past', { medication_id: 'med-a', taken_at: typeof hours === 'number' ? new Date(DRAIN_MS + hours * H).toISOString() : hours, ...more });
        const extra = { extra: true };
        const OTHER_A = `intake-med-a-${SLOT_UNIX - 86400}`;
        const two = turn(past(5, extra), past(-6)); // one still ahead, one maybe the planned dose
        it.each([
            ['one save for two refused doses', [two, turn(past(5 - 24, extra))], UNSURE_TEXT, 1],
            ['both corrected', [two, turn(past(5 - 24, extra), past(-6, extra))], DONE_TEXT, 2],
            ['both corrected, in two rounds', [two, turn(past(-6, extra)), turn(past(5 - 24, extra))], DONE_TEXT, 2],
            ['one "now" for two wishes', [turn(past(5, extra)), turn(past(4 - 24, extra)), turn(past(4, extra)), turn(past('now', extra))], UNSURE_TEXT, 2],
        ])('%s', async (_name, script, text, stored) => {
            const t = setup([...script, say()], { seedMore: daily() });
            await t.send();
            expect(await t.count('intake')).toBe(3 + stored);
            expectReply(t.editReply, text);
        });

        // A call that failed for its missing intent, next to a refused dose of the
        // same medicine: sent again, it is a save for itself only (Codex).
        const again = (...ids) => [turn({ ...take(...ids), intent: '' }, past(-6)), turn(take(...ids))];
        it.each([
            ['both doses new', 'PENDING', again(DOSE_A, OTHER_A), UNSURE_TEXT],
            ['one there already', 'TAKEN', again(DOSE_A, OTHER_A), UNSURE_TEXT],
            ['the one that was there named first', 'TAKEN', again(OTHER_A, DOSE_A), UNSURE_TEXT],
            ['the one that was there named on its own', 'TAKEN', [...again(DOSE_A), turn(take(OTHER_A))], UNSURE_TEXT],
            ['the refused one saved as well', 'PENDING', [...again(DOSE_A, OTHER_A), turn(past(-6, extra))], DONE_TEXT],
        ])('a failed call sent again, next to a refused dose: %s', async (_name, status, script, text) => {
            const intake = [...seed().intake, { ...seed().intake.find((r) => r.recordId === DOSE_A), recordId: OTHER_A, scheduled_at: new Date(Date.parse(SLOT_ISO) - 24 * H).toISOString(), status, ...(status === 'TAKEN' ? { taken_at: SLOT_ISO } : {}) }];
            const t = setup([...script, say()], { seedMore: { ...daily(), intake } });
            await t.send();
            expect(await t.dose(DOSE_A)).toBe('TAKEN');
            expect(await t.dose(OTHER_A)).toBe('TAKEN');
            expectReply(t.editReply, text);
        });
    });

    it('a dose confirmed by button, then "took my pill" and the model only looks: check the app, one row, stock once', async () => {
        const t = setup([turn({ operation_id: 'medications.doses.list' }), say('You already took it.')]);
        await t.applier()(medsNamed(confirmEvent, ['med-a']), 8);
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
        t.editReply.mockClear();
        await t.send();
        expectReply(t.editReply, NOTHING_SAVED_TEXT);
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
        expect((await t.records.list('intake')).filter((r) => r.medication_id === 'med-a' && r.status === 'TAKEN')).toHaveLength(1);
        expect((await t.records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(29);
    });

    // bd med-f840: it ended the course's end date, the archive and the stock.
    it('"raise the dose" changes the dose only', async () => {
        const full = { recordId: 7, clientTs: 1, deleted: false, name: 'Prednisolone', dosage: '5mg', schedule: '{"type":"daily","times":["08:00"]}', archived: true, supplement: true, start_date: '2025-12-01T00:00+00:00', end_date: '2026-03-01T23:59+00:00', inventory_count: 12, pack_size: 28, tz_shift_policy: 'strict' };
        const t = setup([turn(write('medications.update', { dosage: '10mg' }, { path_params: { id: 7 } })), say()], { seedMore: { medication: [full] } });
        await t.send();
        expectReply(t.editReply, DONE_TEXT);
        expect((await t.records.list('medication'))[0]).toMatchObject({ ...full, clientTs: expect.any(Number), dosage: '10mg' });
    });

    it('a question that only reads is not Done', async () => {
        const t = setup([turn({ operation_id: 'medications.doses.list' }, { operation_id: 'health.bp.list' }), say()]);
        await t.send();
        expectReply(t.editReply, NOTHING_SAVED_TEXT);
    });

    it.each([
        ['a dose', take(DOSE_A), 'intake', 3],
        ['a meal', meal(), 'foodlog', 1],
        ['a blood pressure', bp(), 'bp', 1],
    ])('%s that was saved is Done, once, also on a second drain', async (_name, call, type, rows) => {
        const t = setup([turn(call), say()]);
        await t.send();
        await t.send();
        expect(t.editReply.mock.calls).toEqual([[REPLY_ID, DONE_TEXT], [REPLY_ID, DONE_TEXT]]);
        expect(t.sent.chat).toBe(2);
        expect(await t.count(type)).toBe(rows);
        if (type === 'intake') expect(await t.dose(DOSE_A)).toBe('TAKEN');
        const detailed = setup([turn(call), say('Noted')], { verbosity: 'detailed' });
        await detailed.send();
        await detailed.send(); // the marker holds the whole reply
        const reply = [REPLY_ID, `Noted\n\n${SAVED_LINE}`];
        expect(detailed.editReply.mock.calls).toEqual([reply, reply]);
        expect(detailed.sent.chat).toBe(2);
        expect(await detailed.count(type)).toBe(rows);
        // The conversation the model reads next time has only its own words.
        const [{ turns }] = await detailed.records.list('tgchat');
        expect(turns.map((x) => x.assistant)).toEqual(['Noted']);
    });

    // bd med-w6gx.57 — the app, not the model, says that something was saved.
    it('detailed: under a model that only claims a save the app says that nothing changed', async () => {
        const t = setup([say('Logged your pill')], { verbosity: 'detailed' });
        await t.send();
        expectReply(t.editReply, `Logged your pill\n\n${NOTHING_LINE}`);
        expect(await t.dose(DOSE_A)).toBe('PENDING');
        expect(await t.count('intake')).toBe(3);
    });

    it('detailed: a question gets the model\'s answer and the same line', async () => {
        const t = setup([turn({ operation_id: 'health.bp.list' }), say('128/84 on average.')], { verbosity: 'detailed' });
        await t.send();
        expectReply(t.editReply, `128/84 on average.\n\n${NOTHING_LINE}`);
    });

    it('detailed: a long answer is cut, the app line never; an empty answer is the line alone', async () => {
        const long = setup([turn(take(DOSE_A)), say('💊'.repeat(900))], { verbosity: 'detailed' });
        await long.send();
        const [[, text]] = long.editReply.mock.calls;
        expect([...text]).toHaveLength(900);
        expect(text.endsWith(`💊…\n\n${SAVED_LINE}`)).toBe(true);
        const empty = setup([turn(take(DOSE_A)), say('')], { verbosity: 'detailed' });
        await empty.send();
        expectReply(empty.editReply, SAVED_LINE);
    });

    it('only a preference: generic says noted, detailed that no record was changed; with a look at the doses it says check the app', async () => {
        const remember = { id: 'p', function: { name: 'remember_preference', arguments: JSON.stringify({ note: 'evening' }) } };
        const only = { content: null, tool_calls: [remember] };
        const looked = { content: null, tool_calls: [...turn({ operation_id: 'medications.doses.list' }).tool_calls, remember] };
        for (const [script, verbosity, text] of [
            [only, 'generic', NOTED_TEXT],
            [only, 'detailed', `Got it.\n\n${NO_RECORD_LINE}`],
            [looked, 'detailed', `Got it.\n\n${NO_RECORD_LINE}`],
            [looked, 'generic', NOTHING_SAVED_TEXT],
        ]) {
            const t = setup([script, say('Got it.')], { verbosity });
            await t.send();
            expectReply(t.editReply, text);
            expect(await t.count('tgprefs')).toBe(1);
        }
        const saved = setup([{ content: null, tool_calls: [remember, ...turn(take(DOSE_A)).tool_calls] }, say()]);
        await saved.send();
        expectReply(saved.editReply, DONE_TEXT);
    });

    it.each(both.flatMap((v) => [
        [v, 'a meal', meal(), { items: [] }],
        [v, 'a blood pressure', write('health.bp.create', { systolic: 128 }), undefined],
    ]))('a dose saved and then %s-verbosity %s failing is uncertain', async (verbosity, _name, call, parse) => {
        const t = setup([turn(take(DOSE_A)), turn(call), say()], { verbosity, ...(parse ? { parse } : {}) });
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
    });

    it('a meal of which one food could not be stored is uncertain', async () => {
        const t = setup([turn(meal()), say()], { parse: { items: [EGGS, { ...EGGS, name: 'toast' }] } });
        const put = t.records.put;
        t.records.put = async (type, r) => { if (type === 'foodlog' && r.name === 'toast') throw new Error('quota'); return put(type, r); };
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
        expect(await t.count('foodlog')).toBe(1);
    });

    it.each([
        ['the same reading with mode, then with intent', [turn({ ...bp(), mode: undefined }), turn({ ...bp(), intent: '' }), turn(bp())]],
        ['the same dose with the intent', [turn({ ...take(DOSE_A), intent: '' }), turn(take(DOSE_A))]],
        ['the same reading with its keys in another order', [turn({ ...bp(), intent: '' }), turn(write('health.bp.create', { diastolic: 84, systolic: 128, measured_at: SLOT_ISO }))]],
        ['the same updates again with the intent', [
            turn({ ...write('medications.intake.update', { updates: [{ id: DOSE_A, status: 'TAKEN' }, { id: DOSE_B, status: 'SKIPPED' }] }), intent: '' }),
            turn(write('medications.intake.update', { updates: [{ id: DOSE_A, status: 'TAKEN' }, { id: DOSE_B, status: 'SKIPPED' }] })),
        ]],
        ['a dry run, then the same meal for real', [turn(meal({ dry_run: true })), turn(meal())]],
    ])('a retry that succeeds is Done: %s', async (_name, script) => {
        const t = setup([...script, say()]);
        await t.send();
        expectReply(t.editReply, DONE_TEXT);
    });

    // Under detailed too: the model's own "try again" would log the saved part twice.
    it.each([
        ['a refused meal, then a different meal', [turn(write('food.log.create', { name: 'soup', eaten_at: SLOT_ISO, weight: 300 })), turn(write('food.log.create', { name: 'eggs', eaten_at: SLOT_ISO, weight: 100, calories: 155 }))]],
        ['a refused reading, then a different reading', [turn(bp({ systolic: 150, diastolic: undefined })), turn(bp())]],
        ['the midnight dose refused, then the 2:00 dose of the same medication', [turn({ ...write('medications.log_past', { medication_id: 'med-a', taken_at: SLOT_ISO }), intent: '' }), turn(write('medications.log_past', { medication_id: 'med-a', taken_at: new Date((SLOT_UNIX + 7200) * 1000).toISOString() }))]],
        // A corrected argument may be another request, so it is uncertain too.
        ['a reading without a value, then complete', [turn(bp({ diastolic: undefined })), turn(bp())]],
        ['a dose without its action, then with it', [turn(write('medications.doses.act', { occ_ids: [DOSE_A] })), turn(take(DOSE_A))]],
        ['a guessed operation, then the real one', [turn(write('medications.take', { medication_id: 'med-a' })), turn(write('medications.log_past', { medication_id: 'med-a', taken_at: SLOT_ISO }))]],
        ['two identical readings refused in one step, one of them retried', [turn({ ...bp(), intent: '' }, { ...bp(), intent: '' }), turn(bp())]],
        ['a reading at an unreadable time, then one at a real time', [turn(bp({ measured_at: 'this morning', diastolic: undefined })), turn(bp())]],
        ['two updates refused, then the same two swapped', [
            turn({ ...write('medications.intake.update', { updates: [{ id: DOSE_A, status: 'TAKEN' }, { id: DOSE_B, status: 'SKIPPED' }] }), intent: '' }),
            turn(write('medications.intake.update', { updates: [{ id: DOSE_A, status: 'SKIPPED' }, { id: DOSE_B, status: 'TAKEN' }] })),
        ]],
        ['a guessed operation that says nothing, then a dose', [turn(write('food.add')), turn(take(DOSE_B))]],
        ['a guessed operation without a mode, then a dose', [turn({ operation_id: 'food.add', body: { name: 'eggs' } }), turn(take(DOSE_B))]],
        ['unreadable arguments, then a dose', [turn('{"operation_id": "food'), turn(take(DOSE_B))]],
        ['two doses in one step, one refused', [turn(take('intake-med-a-1'), take(DOSE_B))]],
        ['one call for two doses, one refused', [turn(take('intake-med-a-1', DOSE_B))]],
        ['one confirm for two doses, one unknown', [turn(write('medications.confirm_schedule', { intake_ids: ['intake-med-a-1', DOSE_B] }))]],
        ['a refused dose, then a different dose', [turn(take('intake-med-a-1')), turn(take(DOSE_B))]],
        ['two readings in one step, one refused, no retry', [turn(bp({ systolic: undefined }), bp())]],
        ['a dry run only, next to a saved dose', [turn(meal({ dry_run: true }), take(DOSE_B))]],
        ['unreadable arguments next to a saved dose', [turn('{"operation_id": "food', take(DOSE_B))]],
    ])('a success does not cover for another request: %s', async (_name, script) => {
        for (const verbosity of both) {
            const t = setup([...script, say('Try again!')], { verbosity });
            await t.send(DRAIN_MS / 1000); // after every time these calls name
            expectReply(t.editReply, UNSURE_TEXT);
        }
    });

    // bd med-w6gx.60 — a dose that is there already, as the message says.
    const marked = (status) => {
        const { intake } = seed();
        Object.assign(intake[0], { status, taken_at: status === 'TAKEN' ? SLOT_ISO : null });
        return { intake };
    };
    const skip = (...occ_ids) => write('medications.doses.act', { occ_ids, action: 'skip' });
    const confirm = (...intake_ids) => write('medications.confirm_schedule', { intake_ids });
    const stockA = async (t) => (await t.records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count;

    it.each(both.flatMap((v) => [
        [v, 'doses.act', take(DOSE_A)],
        [v, 'confirm_schedule by id', confirm(DOSE_A)],
        [v, 'confirm_schedule by time', write('medications.confirm_schedule', { scheduled_at: SLOT_ISO, medication_ids: ['med-a'] })],
    ]))('a dose confirmed by button, then reported again, is already recorded (%s): %s', async (verbosity, _name, call) => {
        const t = setup([turn(call), say('Try again!')], { verbosity });
        await t.applier()(medsNamed(confirmEvent, ['med-a']), 8);
        t.editReply.mockClear();
        const before = structuredClone(await t.records.list('intake'));
        await t.send();
        expectReply(t.editReply, verbosity === 'generic' ? ALREADY_TEXT : `Try again!\n\n${ALREADY_TEXT}`);
        expect(await t.records.list('intake')).toEqual(before);
        expect(before.filter((r) => r.status === 'TAKEN')).toHaveLength(1);
        expect(await stockA(t)).toBe(29);
    });

    it('a skipped dose reported as skipped is already recorded; a long answer is cut, the line never; an empty one is the line alone', async () => {
        const generic = setup([turn(skip(DOSE_A)), say()], { seedMore: marked('SKIPPED') });
        await generic.send();
        expectReply(generic.editReply, ALREADY_TEXT);
        const long = setup([turn(skip(DOSE_A)), say('💊'.repeat(900))], { verbosity: 'detailed', seedMore: marked('SKIPPED') });
        await long.send();
        const [[, text]] = long.editReply.mock.calls;
        expect([...text]).toHaveLength(900);
        expect(text.endsWith(`💊…\n\n${ALREADY_TEXT}`)).toBe(true);
        const empty = setup([turn(skip(DOSE_A)), say('')], { verbosity: 'detailed', seedMore: marked('SKIPPED') });
        await empty.send();
        expectReply(empty.editReply, ALREADY_TEXT);
        expect(await empty.dose(DOSE_A)).toBe('SKIPPED');
    });

    // A scripted model cannot show that the real one follows the prompt; this
    // pins what it is told and that the call it is told to make stores the dose.
    it.each(both)('a second dose of an as-needed medicine is a new row, not "already recorded" (%s)', async (verbosity) => {
        const s = seed();
        const prn = { recordId: 'med-prn', deleted: false, name: 'Ibuprofen', dosage: '200mg', schedule: '{"type":"as_needed"}', inventory_count: 10 };
        const first = { recordId: 'intake-manual-1', deleted: false, medication_id: 'med-prn', scheduled_at: SLOT_ISO, taken_at: SLOT_ISO, status: 'TAKEN', snoozed_until: null, source: 'schedule' };
        const again = write('medications.log_past', { medication_id: 'med-prn', taken_at: new Date(MSG_UNIX * 1000).toISOString() });
        const t = setup([turn({ operation_id: 'medications.doses.list' }), turn(again), say('Noted')], { verbosity, seedMore: { medication: [...s.medication, prn], intake: [...s.intake, first] } });
        await t.send();
        expectReply(t.editReply, verbosity === 'generic' ? DONE_TEXT : `Noted\n\n${SAVED_LINE}`);
        expect((await t.records.list('intake')).filter((r) => r.medication_id === 'med-prn' && r.status === 'TAKEN')).toHaveLength(2);
        const chat = fetch.mock.calls.find(([url]) => String(url).startsWith('/api/trial/openai/'));
        const [{ content }] = JSON.parse(chat[1].body).messages;
        expect(content).toMatch(/as-needed medicine[^\n]*medications\.log_past/);
        expect(content).toMatch(/scheduled dose as taken or skipped, call medications\.doses\.act/);
    });

    // The message is sent and read at midnight in Halifax: "at 11 pm" sent as today's 23:00
    // is still ahead and refused (bd med-ls9g). Only the same clock time on
    // another day makes it good, one save for each refusal.
    describe('a time refused as still ahead', () => {
        const prn = { recordId: 'med-prn', deleted: false, name: 'Ibuprofen', dosage: '200mg', schedule: '{"type":"as_needed"}', inventory_count: 10 };
        const other = { ...prn, recordId: 'med-prn2', name: 'Aspirin' };
        const dose = (taken_at, medication_id = 'med-prn') => write('medications.log_past', { medication_id, taken_at });
        const retime = (...times) => write('medications.intake.update', { updates: times.map((taken_at, i) => ({ id: [DOSE_A, DOSE_B][i], status: 'TAKEN', taken_at })) });
        const timed = (taken_at) => write('medications.doses.act', { occ_ids: [DOSE_A], action: 'take', taken_at });
        const AHEAD = 'today 23:00';
        const RIGHT = 'yesterday 23:00';

        it.each(both.flatMap((v) => [
            [v, 'a dose, then the day before', [turn(dose(AHEAD)), turn(dose(RIGHT))], 1],
            [v, 'a dose, refused as local time, saved with Z', [turn(dose(AHEAD)), turn(dose('2026-01-01T03:00:00Z'))], 1],
            [v, 'a dose, refused with Z, saved as local time', [turn(dose('2026-01-02T03:00:00Z')), turn(dose('2025-12-31T23:00'))], 1],
            [v, 'a dose, refused for a day in summer time', [turn(dose('2026-07-01T23:00')), turn(dose(RIGHT))], 1],
            [v, 'two doses at the same time, both repeated', [turn(dose(AHEAD), dose(AHEAD)), turn(dose(RIGHT), dose(RIGHT))], 2],
            [v, 'two doses, each refused and then saved', [turn(dose(AHEAD)), turn(dose(RIGHT)), turn(dose(AHEAD)), turn(dose(RIGHT))], 2],
            [v, 'a reading', [turn(bp({ measured_at: AHEAD })), turn(bp({ measured_at: RIGHT }))], 0],
            [v, 'a reading, sent again with "now"', [turn(bp({ measured_at: AHEAD })), turn(bp({ measured_at: 'now' }))], 0],
            [v, 'a planned dose, sent again with "now"', [turn(timed(AHEAD)), turn(timed('now'))], 0],
            [v, 'a planned dose, sent again without a time', [turn(timed(AHEAD)), turn(take(DOSE_A))], 0],
            [v, 'two readings, one sent again with "now", the other with its time', [turn(bp({ measured_at: AHEAD }), bp({ measured_at: 'today 22:00' })), turn(bp({ measured_at: 'now' }), bp({ measured_at: RIGHT }))], 0],
            [v, 'two planned doses in one call', [turn(retime(RIGHT, AHEAD)), turn(retime(RIGHT, RIGHT))], 0],
        ]))('and saved with the same clock time is saved (%s): %s', async (verbosity, _name, script, doses) => {
            const t = setup([...script, say('Noted')], { verbosity, seedMore: { medication: [...seed().medication, prn, other], settings: [{ recordId: 'settings', deleted: false, timezone: 'America/Halifax' }] } });
            await t.send(DRAIN_MS / 1000);
            expectReply(t.editReply, verbosity === 'generic' ? DONE_TEXT : `Noted\n\n${SAVED_LINE}`);
            const mine = (await t.records.list('intake')).filter((r) => r.medication_id === 'med-prn');
            expect(mine.map((r) => r.taken_at)).toEqual(Array(doses).fill('2026-01-01T03:00:00.000Z'));
        });

        it.each(both.flatMap((v) => [
            [v, 'never repeated', [turn(dose(AHEAD))], NOT_SAVED_TEXT],
            [v, 'another clock time saved', [turn(dose(AHEAD)), turn(dose('yesterday 08:00'))]],
            [v, 'the same time of another medicine saved', [turn(dose(AHEAD)), turn(dose(RIGHT, 'med-prn2'))]],
            [v, 'two refused, one repeated', [turn(dose(AHEAD), dose(AHEAD)), turn(dose(RIGHT))]],
            [v, 'two refused, one sent again with "now"', [turn(dose(AHEAD), dose(AHEAD)), turn(dose('now'))]],
            [v, 'two refused at different times, one sent again with "now"', [turn(dose(AHEAD), dose('today 22:00')), turn(dose('now'))]],
            [v, 'three refused at different times, two sent again with "now"', [turn(dose(AHEAD), dose('today 22:00'), dose('today 21:00')), turn(dose('now'), dose('now'))]],
            [v, 'three refused, one saved twice and one with "now"', [turn(dose(AHEAD), dose('today 22:00'), dose('today 21:00')), turn(dose('now'), dose(RIGHT), dose(RIGHT))]],
            [v, 'two refused, then "now" and a time that was not refused', [turn(dose(AHEAD), dose('today 22:00')), turn(dose('now'), dose('yesterday 08:00'))]],
            [v, 'two readings refused, then "now" and a time that was not refused', [turn(bp({ measured_at: AHEAD }), bp({ measured_at: 'today 22:00' })), turn(bp({ measured_at: 'now' }), bp({ measured_at: 'yesterday 08:00' }))]],
            [v, 'the same in separate steps', [turn(dose(AHEAD)), turn(dose('today 22:00')), turn(dose('now'))]],
            [v, 'two readings refused in separate steps, one sent again with "now"', [turn(bp({ measured_at: AHEAD })), turn(bp({ measured_at: 'today 22:00' })), turn(bp({ measured_at: 'now' }))]],
            [v, 'two readings refused at different times, one sent again with "now"', [turn(bp({ measured_at: AHEAD }), bp({ measured_at: 'today 22:00' })), turn(bp({ measured_at: 'now' }))]],
            [v, 'refused next to another taken now', [turn(dose(AHEAD), dose('now'))]],
            [v, 'another reading saved with "now"', [turn(bp({ measured_at: AHEAD })), turn(bp({ measured_at: 'now', systolic: 150 }))]],
            [v, 'two refused one after the other, one saved', [turn(dose(AHEAD)), turn(dose(AHEAD)), turn(dose(RIGHT))]],
            [v, 'refused next to one that lacks its intent, one saved', [turn(dose(AHEAD), { ...dose(RIGHT), intent: '' }), turn(dose(RIGHT))]],
            [v, 'refused, then one that lacks its intent, one saved', [turn(dose(AHEAD)), turn({ ...dose(RIGHT), intent: '' }), turn(dose(RIGHT))]],
            [v, 'one that lacks its intent, then refused, one saved', [turn({ ...dose(RIGHT), intent: '' }), turn(dose(AHEAD)), turn(dose(RIGHT))]],
            [v, 'the other dose of the call moved to another day', [turn(retime(RIGHT, AHEAD)), turn(retime('2025-12-30T23:00', RIGHT))]],
            [v, 'some seconds apart', [turn(dose('2026-01-01T23:00:01')), turn(dose('2025-12-31T23:00:59'))]],
            [v, 'saved in the same step', [turn(dose(AHEAD), dose(RIGHT))]],
            [v, 'a reading with another value saved', [turn(bp({ measured_at: AHEAD })), turn(bp({ measured_at: RIGHT, systolic: 150 }))]],
        ]))('stays uncertain (%s): %s', async (verbosity, _name, script, text = UNSURE_TEXT) => {
            const t = setup([...script, say('All logged!')], { verbosity, seedMore: { medication: [...seed().medication, prn, other], settings: [{ recordId: 'settings', deleted: false, timezone: 'America/Halifax' }] } });
            await t.send(DRAIN_MS / 1000);
            expectReply(t.editReply, text);
        });
    });

    // A planned medicine meets both refusals: the time still ahead (bd med-ls9g),
    // then "it has planned doses" (bd med-xdze). Uncertain is the careful answer
    // where another operation than the refused one saved the dose.
    it.each(both.flatMap((v) => {
        const log = (day, more = {}) => turn(write('medications.log_past', { medication_id: 'med-a', taken_at: `${day} 23:00`, ...more }));
        const done = v === 'generic' ? DONE_TEXT : `Noted\n\n${SAVED_LINE}`;
        return [
            [v, 'still ahead, then planned, nothing more', [log('today'), log('yesterday')], NOT_SAVED_TEXT, []],
            [v, 'still ahead with extra, then the day before with extra', [log('today', { extra: true }), log('yesterday', { extra: true })], done, ['extra']],
            [v, 'planned, then the planned dose taken', [log('yesterday'), turn(take(DOSE_A))], done, [DOSE_A]],
            [v, 'still ahead, then planned, then the planned dose taken', [log('today'), log('yesterday'), turn(take(DOSE_A))], UNSURE_TEXT, [DOSE_A]],
            [v, 'still ahead, then the day before as an extra dose', [log('today'), log('yesterday', { extra: true })], UNSURE_TEXT, ['extra']],
        ];
    }))('both refusals of a planned medicine in one message (%s): %s', async (verbosity, _name, script, text, stored) => {
        const medication = seed().medication.map((m) => ({ ...m, schedule: '{"type":"daily","times":["00:00"]}' }));
        const t = setup([...script, say('Noted')], { verbosity, seedMore: { medication, settings: [{ recordId: 'settings', deleted: false, timezone: 'America/Halifax' }] } });
        await t.send();
        expectReply(t.editReply, text);
        const taken = (await t.records.list('intake')).filter((r) => r.medication_id === 'med-a' && r.status === 'TAKEN');
        expect(taken.map((r) => (r.recordId.startsWith('intake-manual-') ? 'extra' : r.recordId))).toEqual(stored);
    });

    // The record says the opposite of the message: never "already recorded".
    it.each(both.flatMap((v) => [
        [v, 'took it, recorded as skipped', 'SKIPPED', [turn(take(DOSE_A))]],
        [v, 'took it, recorded as skipped, confirm_schedule', 'SKIPPED', [turn(confirm(DOSE_A))]],
        [v, 'took it, recorded as skipped, then the model asks for skipped', 'SKIPPED', [turn(take(DOSE_A)), turn(skip(DOSE_A))], UNSURE_TEXT],
        [v, 'skipped it, recorded as taken', 'TAKEN', [turn(skip(DOSE_A))]],
        [v, 'skipped it, recorded as taken, medications.skip', 'TAKEN', [turn(write('medications.skip', { intake_id: DOSE_A }))]],
        [v, 'skipped it, recorded as taken, then the model asks for taken', 'TAKEN', [turn(skip(DOSE_A)), turn(take(DOSE_A))], UNSURE_TEXT],
    ]))('a dose recorded the other way round is never "already recorded" (%s): %s', async (verbosity, _name, status, script, text = NOTHING_SAVED_TEXT) => {
        const t = setup([...script, say('Already there!')], { verbosity, seedMore: marked(status) });
        await t.send();
        expectReply(t.editReply, verbosity === 'generic' ? text : UNSURE_TEXT);
        expect(await t.dose(DOSE_A)).toBe(status);
        expect(await stockA(t)).toBe(30);
    });

    it.each(both.flatMap((v) => [
        [v, 'in one call', [turn(take(DOSE_A, DOSE_B))]],
        [v, 'in two calls', [turn(take(DOSE_A)), turn(take(DOSE_B))]],
        [v, 'with confirm_schedule', [turn(confirm(DOSE_A, DOSE_B))]],
    ]))('one dose already taken and another recorded as skipped is uncertain (%s): %s', async (verbosity, _name, script) => {
        const { intake } = marked('TAKEN');
        intake[1].status = 'SKIPPED';
        const t = setup([...script, say('Try again!')], { verbosity, seedMore: { intake } });
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
        expect(await t.dose(DOSE_B)).toBe('SKIPPED');
    });

    // Finding the dose there is not a save, so it does not make a failed call good.
    it.each(both)('a failed call, then the same one already recorded, is uncertain (%s)', async (verbosity) => {
        const t = setup([turn({ ...take(DOSE_A), intent: '' }), turn(take(DOSE_A)), say('Try again!')], { verbosity, seedMore: marked('TAKEN') });
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
    });

    it('took it, recorded as skipped: a change that is really saved is Done', async () => {
        const undo = write('medications.doses.act', { occ_ids: [DOSE_A], action: 'undo' });
        const t = setup([turn(take(DOSE_A)), turn(undo), turn(take(DOSE_A)), say()], { seedMore: marked('SKIPPED') });
        await t.send();
        expectReply(t.editReply, DONE_TEXT);
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
    });

    const WORKOUT = { workoutsession: [{ recordId: 's-42', clientTs: 1, deleted: false, id: 42, group_id: -1, variant_id: 0, scheduled_date: SLOT_ISO, status: 'in_progress', snoozed_until: null, snooze_count: 0 }] };
    const finish = write('workouts.sessions.status', { status: 'completed' }, { params: { id: 42 } });
    it.each(both.flatMap((v) => [
        [v, 'two doses, one already taken, in one call', [turn(take(DOSE_A, DOSE_B))], marked('TAKEN')],
        [v, 'two doses, one already taken, in two calls', [turn(take(DOSE_A)), turn(take(DOSE_B))], marked('TAKEN')],
        [v, 'a dose, then the time it was taken', [turn(take(DOSE_A)), turn(write('medications.doses.act', { occ_ids: [DOSE_A], action: 'edit_time', taken_at: SLOT_ISO }))]],
        [v, 'a dose call without its intent, then again', [turn({ ...take(DOSE_A), intent: '' }), turn(take(DOSE_A))]],
        [v, 'the same workout status twice', [turn(finish), turn(finish)], WORKOUT],
    ]))('everything is in the app, so it is saved, not uncertain (%s): %s', async (verbosity, _name, script, seedMore) => {
        const t = setup([...script, say('Noted')], { verbosity, seedMore });
        await t.send();
        expectReply(t.editReply, verbosity === 'generic' ? DONE_TEXT : `Noted\n\n${SAVED_LINE}`);
        if (seedMore !== WORKOUT) expect(await t.dose(DOSE_A)).toBe('TAKEN');
        if (seedMore && seedMore.intake) expect(await t.dose(DOSE_B)).toBe('TAKEN');
    });

    it('a write that finished but stored nothing: detailed says it may not have been saved, below the answer', async () => {
        const seedMore = { workoutsession: [{ ...WORKOUT.workoutsession[0], status: 'completed' }] };
        const t = setup([turn(finish), say('Noted')], { verbosity: 'detailed', seedMore });
        await t.send();
        expectReply(t.editReply, `Noted\n\n${UNSURE_TEXT}`);
        expect(await remembered(t)).toEqual([`Noted\n\n${UNSURE_TEXT}`]);
    });

    it('a very long answer of marks is looked through at once', async () => {
        const t = setup([say('_\n'.repeat(50000) + 'x')], { verbosity: 'detailed' });
        const started = performance.now();
        await t.send();
        expect(performance.now() - started).toBeLessThan(3000);
        expect(t.editReply.mock.calls[0][1].endsWith(NOTHING_LINE)).toBe(true);
    });

    // "Morning and evening pill", and the model sends the morning one twice.
    const bySlot = write('medications.confirm_schedule', { scheduled_at: SLOT_ISO, medication_ids: ['med-a'] });
    const update = (...ids) => write('medications.intake.update', { updates: ids.map((id) => ({ id, status: 'TAKEN', taken_at: SLOT_ISO })) });
    it.each(both.flatMap((v) => [
        [v, 'in two rounds', [turn(take(DOSE_A)), turn(take(DOSE_A))]],
        [v, 'in one round', [turn(take(DOSE_A), take(DOSE_A))]],
        [v, 'in one call', [turn(take(DOSE_A, DOSE_A))]],
        [v, 'act, then confirm_schedule by id', [turn(take(DOSE_A)), turn(confirm(DOSE_A))]],
        [v, 'act, then confirm_schedule by time', [turn(take(DOSE_A)), turn(bySlot)]],
        [v, 'intake.update twice', [turn(update(DOSE_A)), turn(update(DOSE_A))]],
        [v, 'next to another dose', [turn(take(DOSE_A, DOSE_B)), turn(take(DOSE_A))]],
    ]))('one dose saved and named twice says so (%s): %s', async (verbosity, _name, script) => {
        const once = ' One dose came up twice and was recorded once. If you meant another dose, log it in the app.';
        const t = setup([...script, say('💊'.repeat(900))], { verbosity });
        await t.send();
        const [[, text]] = t.editReply.mock.calls;
        if (verbosity === 'generic') expect(text).toBe(DONE_TEXT + once);
        else {
            expect([...text]).toHaveLength(900);
            expect(text.endsWith(`💊…\n\n${SAVED_LINE}${once}`)).toBe(true);
        }
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
        expect(await stockA(t)).toBe(29);
    });

    it.each(both.flatMap((v) => [
        [v, 'two doses, each twice', [turn(take(DOSE_A, DOSE_B)), turn(take(DOSE_A, DOSE_B))]],
        [v, 'one dose three times', [turn(take(DOSE_A)), turn(take(DOSE_A)), turn(take(DOSE_A))]],
        [v, 'one dose twice, then undone', [turn(take(DOSE_A)), turn(take(DOSE_A)), turn(write('medications.doses.act', { occ_ids: [DOSE_A], action: 'undo' }))]],
    ]))('more repeats than the sentence can say stay uncertain (%s): %s', async (verbosity, _name, script) => {
        const t = setup([...script, say()], { verbosity });
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
    });

    // An older id for the same medicine and time: one row it is the same dose,
    // next to a row with the slot's own id it is another.
    it.each([
        ['the only row, named by its id and by its slot', false, 1],
        ['two rows, both taken now', true, 2],
        ['two rows, one taken before', true, 2, 'TAKEN'],
    ])('names are matched to the stored rows: %s', async (_name, keepSlotRow, taken, status) => {
        const { intake } = marked(status || 'PENDING');
        const old = { ...seed().intake[0], recordId: 'intake-old-1' };
        const t = setup([turn(take('intake-old-1')), turn(take(DOSE_A)), say()], { seedMore: { intake: [old, ...intake.slice(keepSlotRow ? 0 : 1)] } });
        await t.send();
        expectReply(t.editReply, keepSlotRow ? DONE_TEXT : `${DONE_TEXT} One dose came up twice and was recorded once. If you meant another dose, log it in the app.`);
        expect((await t.records.list('intake')).filter((r) => r.status === 'TAKEN')).toHaveLength(taken);
    });

    it.each(both)('a second identical entry that is lost stays uncertain (%s)', async (verbosity) => {
        const refused = setup([turn(bp()), turn(bp()), say()], { verbosity });
        const put = refused.records.put;
        let puts = 0;
        refused.records.put = async (type, r) => {
            if (type === 'bp') { puts += 1; if (puts > 1) throw new Error('quota'); }
            return put(type, r);
        };
        await refused.send();
        expect(puts).toBe(2);
        expectReply(refused.editReply, UNSURE_TEXT);
        expect(await refused.count('bp')).toBe(1);
        let parses = 0;
        const parse = { get items() { parses += 1; return parses > 1 ? [] : [EGGS]; } }; // the AI reads nothing the second time
        // The route refuses a dry run before the AI is asked (bd med-w6gx.52).
        for (const [again, more, sent] of [[meal(), { parse }, 2], [meal({ dry_run: true }), {}, 1]]) {
            const t = setup([turn(meal()), turn(again), say()], { verbosity, ...more });
            await t.send();
            expect(t.sent.parse).toBe(sent);
            expectReply(t.editReply, UNSURE_TEXT);
            expect(await t.count('foodlog')).toBe(1);
        }
    });

    it.each(both.flatMap((v) => [
        [v, 'the rounds run out', [turn(take(DOSE_A)), ...reads(7),say('Try again!')], UNSURE_TEXT],
        [v, 'another dose is refused', [turn(take(DOSE_A), take('intake-med-a-1')), say()], UNSURE_TEXT],
        [v, 'the same call names an unknown dose', [turn(take(DOSE_A, 'intake-med-a-1')), say('Try again!')], UNSURE_TEXT],
        [v, 'the same confirm names an unknown dose', [turn(write('medications.confirm_schedule', { intake_ids: [DOSE_A, 'intake-med-a-1'] })), say('Try again!')], UNSURE_TEXT],
        [v, 'the same update names an unknown dose', [turn(write('medications.intake.update', { updates: [{ id: DOSE_A, status: 'TAKEN' }, { id: 'nope', status: 'TAKEN' }] })), say('Try again!')], UNSURE_TEXT],
        [v, 'the AI fails afterwards', [turn(take(DOSE_A)), new Error('boom')], UNSURE_TEXT],
        [v, 'a meal has no permission', [turn(take(DOSE_A), meal()), say()], PARTLY_SAVED_TEXT, 'ai'],
    ]))('a dose that was already taken is never Done and never "try again" (%s): %s', async (verbosity, _name, script, text, scope) => {
        const s = seed();
        Object.assign(s.intake[0], { status: 'TAKEN', taken_at: SLOT_ISO });
        const t = setup(script, { verbosity, ai: null, seedMore: { intake: s.intake } });
        await t.send();
        expectReply(t.editReply, text, scope);
    });

    it('a failed meal stays failed when only a dry run repeats it', async () => {
        for (const verbosity of both) {
            const t = setup([turn({ ...meal(), intent: '' }),turn(meal({ dry_run: true })), say('Done!')], { verbosity });
            await t.send();
            expectReply(t.editReply, NOT_SAVED_TEXT);
            expect(await t.count('foodlog')).toBe(0);
        }
    });

    it('a meal dry run answers a question under detailed; generic claims nothing', async () => {
        const detailed = setup([turn(meal({ dry_run: true })), say('About 155 kcal.')], { verbosity: 'detailed' });
        await detailed.send();
        expectReply(detailed.editReply, `About 155 kcal.\n\n${NOTHING_LINE}`);
        const generic = setup([turn(meal({ dry_run: true })), say()]);
        await generic.send();
        expectReply(generic.editReply, UNSURE_TEXT);
    });

    it('a guessed read next to a saved dose is still Done', async () => {
        const t = setup([turn({ operation_id: 'medications.due.list' }), turn(take(DOSE_A)), say()]);
        await t.send();
        expectReply(t.editReply, DONE_TEXT);
    });

    it.each(both)('a run that used up its rounds cannot promise it saved everything (%s)', async (verbosity) => {
        const t = setup([turn(take(DOSE_A)), ...reads(7), say()], { verbosity });
        await t.send();
        expectReply(t.editReply, UNSURE_TEXT);
    });

    // Eight steps (bd med-w6gx.62): looking up the operation takes three.
    it('help, schema, list, act and two more looks are Done', async () => {
        const help = (args) => ({ content: null, tool_calls: [{ id: 'h', function: { name: 'mcp_help', arguments: JSON.stringify(args) } }] });
        const t = setup([
            help({ query: 'take dose' }), help({ operation_id: 'medications.doses.act' }),
            turn({ operation_id: 'medications.doses.list' }), turn(take(DOSE_A)), ...reads(2), say(),
        ]);
        await t.send();
        expectReply(t.editReply, DONE_TEXT);
        expect(await t.dose(DOSE_A)).toBe('TAKEN');
        expect(t.sent.chat).toBe(7);
    });

    it.each(both)('the AI failing before a write is "not saved", after one uncertain (%s)', async (verbosity) => {
        const before = setup([new Error(`boom ${SECRET}`)], { verbosity });
        await before.send();
        expectReply(before.editReply, NOT_SAVED_TEXT);
        const after = setup([turn(take(DOSE_A)), new Error(`boom ${SECRET}`)], { verbosity });
        await after.send();
        expectReply(after.editReply, UNSURE_TEXT);
        expect(await after.dose(DOSE_A)).toBe('TAKEN');
    });

    it('no Telegram permission: its own Allow button, nothing sent', async () => {
        const t = setup([say()], { tg: null });
        await t.send();
        expectReply(t.editReply, CONSENT_TEXT, 'tg');
        expect(t.sent).toEqual({ chat: 0, parse: 0 });
    });
});

// bd med-w6gx.62 — two open pages, one mailbox. Each page is its own copy of the
// modules (own holder, own running message) with the real drain, applier, agent
// loop and domains; only the server, the model and the opening of the seal are
// stubs. The stub server answers a claim like ClaimInboxEvent in
// internal/cloudstore/inbox.go, on the same (fake) clock as the pages.
describe('inbox-apply.js — one free-text message is processed once (med-w6gx.62)', () => {
    const TTL = 150;
    const MSG_UNIX = SLOT_UNIX + 3600;
    const SECOND = 1000;
    const pageFetch = new AsyncLocalStorage();
    const nowSec = () => performance.now() / 1000;
    const wait = (sec) => vi.advanceTimersByTimeAsync(sec * SECOND);

    const call = (operation_id, body, mode = 'write') => ({
        content: null,
        tool_calls: [{ id: 'c', function: { name: 'mcp_call', arguments: JSON.stringify({ operation_id, body, mode, ...(mode === 'write' ? { intent: 'log it' } : {}) }) } }],
    });
    const look = () => call('medications.list', {}, 'read_only');
    const ibuprofen = () => call('medications.log_past', { medication_id: 'med-prn', taken_at: new Date(MSG_UNIX * 1000).toISOString() });
    const done = () => ({ content: 'Noted' });
    const never = () => new Promise(() => {});
    // The model takes `sec` per step and answers `script` in order.
    const slowModel = (sec, ...script) => async (messages) => {
        await new Promise((r) => { setTimeout(r, sec * SECOND); });
        const next = script.shift();
        if (next instanceof Error) throw next;
        return typeof next === 'function' ? next(messages) : next;
    };

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'], now: DRAIN_MS });
        vi.stubGlobal('document', { querySelector: (q) => (q === 'meta[name="medtracker-trial-ai"]' ? { content: '1' } : null) });
        // The debounced reminder upload after a save runs outside any page: ignored.
        vi.stubGlobal('fetch', (...args) => (pageFetch.getStore() || (async () => ({ ok: true, status: 200, json: async () => ({}) })))(...args));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.doMock('../crypto.js', async (original) => ({ ...(await original()), openInboxEvent: async (_key, _account, ct) => ct }));
    });
    afterEach(() => {
        vi.doUnmock('../crypto.js');
        vi.resetModules();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const free = (text, i = 0) => ({ kind: TG_TEXT, text, at_unix: MSG_UNIX + i, reply_message_id: 500 + i });
    function mailbox(...events) {
        const box = { hasClaims: true, rows: events.map((event, i) => ({ id: i + 1, event, holder: null, until: 0, closed: false })) };
        const claim = (id, { holder, closed = false }) => {
            const row = box.rows.find((r) => r.id === id);
            if (!row) return 'gone';
            const expired = row.until <= nowSec();
            if (row.holder === holder || (!closed && (row.holder === null || (expired && !row.closed)))) {
                Object.assign(row, { closed: closed || (row.holder === holder && row.closed), holder, until: nowSec() + TTL });
                return 'mine';
            }
            return expired && row.closed && !closed ? 'abandoned' : 'held';
        };
        const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
        box.serve = (url, { method = 'GET', body } = {}) => {
            if (url === '/api/version') return json(200, { build_id: 'x' });
            const [, id, isClaim] = String(url).match(/^\/api\/inbox(?:\/(\d+)(\/claim)?)?$/);
            if (isClaim) {
                if (!box.hasClaims) return { ok: false, status: 404, json: async () => JSON.parse('404 page not found') };
                const state = claim(Number(id), JSON.parse(body));
                return json({ mine: 200, held: 409, abandoned: 410, gone: 404 }[state], { state });
            }
            if (method === 'DELETE') {
                box.rows = box.rows.filter((r) => r.id !== Number(id));
                return { ok: true, status: 204 };
            }
            return json(200, { events: box.rows.map((r) => ({ id: r.id, created_at_unix: 1, ct: Buffer.from(JSON.stringify(r.event)).toString('base64') })) });
        };
        return box;
    }

    const vault = () => fakeRecords({
        medication: [...seed().medication, { recordId: 'med-prn', deleted: false, name: 'Ibuprofen', dosage: '200mg', schedule: '{"type":"as_needed"}', inventory_count: 10 }],
        intake: [],
        inboxkey: [{ recordId: 'inboxkey', deleted: false, privateKey: 'AA==' }],
        trialconsent: [{ recordId: 'trialconsent', clientTs: 1, deleted: false, ai: true, voice: null, tg: true, anon: null, updated_at: 1, agreed: { ...TRIALCONSENT_VERSIONS } }],
        reminderdeliverypref: [{ recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery: 'telegram', verbosity: 'generic' }],
    });

    async function page(box, model, { records = vault() } = {}) {
        vi.resetModules();
        const { createInboxApplier: applier } = await import('../inbox-apply.js');
        const { drainInbox, startInboxPolling } = await import('../inbox.js');
        const p = { records, model, online: true, uploads: true, wiped: false, asked: 0, requests: [], editReply: vi.fn(async () => {}) };
        const request = async (url, init = {}) => {
            p.requests.push(`${init.method || 'GET'} ${url}`);
            if (/^\/api\/(inbox|version)/.test(url)) {
                if (p.closeSec && /"closed":true/.test(init.body)) await new Promise((r) => { setTimeout(r, p.closeSec * SECOND); });
                if (!p.online) throw new TypeError('Failed to fetch');
                return box.serve(url, init);
            }
            const answer = (message) => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) });
            if (JSON.parse(init.body).messages[0].content.includes('nutrition expert')) {
                if (p.parseSec) await new Promise((r) => { setTimeout(r, p.parseSec * SECOND); });
                return answer({ content: JSON.stringify({ items: [{ name: 'eggs', weight_grams: 100, carbs_100g: 1, protein_100g: 13, fat_100g: 11, uncertain: false }] }) });
            }
            p.asked += 1;
            return answer({ role: 'assistant', ...(await p.model(JSON.parse(init.body).messages)) });
        };
        const store = { records, flush: async () => p.uploads, watch: async () => async () => p.wiped };
        const apply = applier({ accountId: 'a' }, { ...store, now: () => Date.now(), editReply: p.editReply, rearmRefire: vi.fn(), cancelRefire: vi.fn() });
        const ports = { ...store, apply, fetchImpl: request, wedged: async () => false };
        p.drain = () => pageFetch.run(request, () => drainInbox({ accountId: 'a' }, ports));
        p.poll = () => startInboxPolling({ accountId: 'a' }, { ...ports, doc: null, drain: p.drain });
        p.count = async (type) => (await records.list(type)).filter((r) => !r.deleted).length;
        p.replies = () => p.editReply.mock.calls.map(([, text]) => text);
        return p;
    }
    // Did nothing but look: no model, no record of any kind, no reply.
    async function expectUntouched(p) {
        expect(p.asked).toBe(0);
        expect(await p.count('tgagentrun')).toBe(0);
        expect(p.editReply).not.toHaveBeenCalled();
    }
    const HELD = { applied: 0, failed: 0, held: true };
    const PAUSED = { applied: 0, failed: 0, stalled: true }; // backs off, unlike HELD

    it.each([
        ['another ibuprofen (as needed)', ibuprofen, 'intake'],
        ['a meal', () => call('food.log.from_description', { description: '2 eggs' }), 'foodlog'],
        ['a weight', () => call('health.weight.create', { weight: 81, measured_at: SLOT_ISO }), 'weight'],
        ['a note', () => call('health.notes.create', { content: 'felt dizzy' }), 'note'],
    ])('two devices get the message at the same time: %s is stored once, with one reply', async (_name, act, type) => {
        const box = mailbox(free('message'));
        const pages = [await page(box, slowModel(1, act(), done())), await page(box, slowModel(1, act(), done()))];
        const drains = Promise.all(pages.map((p) => p.drain()));
        await wait(10);
        const reports = await drains;
        const loser = pages[reports.findIndex((r) => r.held)];
        const winner = pages.find((p) => p !== loser);

        expect(reports).toContainEqual(HELD);
        expect(reports).toContainEqual({ applied: 1, failed: 0 });
        expect(await winner.count(type)).toBe(1);
        expect(winner.replies()).toEqual([DONE_TEXT]);
        expect(await loser.count(type)).toBe(0);
        await expectUntouched(loser);
        expect(await loser.drain()).toEqual({ applied: 0, failed: 0 }); // acked: nothing left
    });

    // bd med-vd9k: the stock number is saved last. A reset that crosses it took
    // the run's mark, so the mark is put back, as for every other write.
    it('a reset while the stock is being saved: no "Done", and the message is not run a second time', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const records = vault();
        const p = await page(box, slowModel(1, ibuprofen(), done()), { records });
        const save = records.putIfUnchanged;
        records.putIfUnchanged = async (...args) => {
            for (const r of await records.list('tgagentrun')) await records.del('tgagentrun', r.recordId);
            p.wiped = true;
            return save(...args);
        };
        const first = p.drain();
        await wait(10);
        expect(await first).toEqual(HELD);
        expect(p.replies()).toEqual([]);

        p.wiped = false;
        await wait(TTL); // until then another tab may still run it
        const next = p.drain();
        await wait(10);
        await next;
        expect(p.replies()).toEqual([UNSURE_TEXT]);
        expect(await p.count('intake')).toBe(1);
    });

    it('two tabs of one device: one row, one reply', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const records = vault();
        const pages = [await page(box, slowModel(1, ibuprofen(), done()), { records }), await page(box, slowModel(1, ibuprofen(), done()), { records })];
        const drains = Promise.all(pages.map((p) => p.drain()));
        await wait(10);
        await drains;
        expect(await pages[0].count('intake')).toBe(1);
        expect(pages.flatMap((p) => p.replies())).toEqual([DONE_TEXT]);
    });

    it('a second device leaves the follow-up alone while the first message is still running', async () => {
        const box = mailbox(free('took an ibuprofen'), free('make that two', 1));
        const a = await page(box, slowModel(30, ibuprofen(), done(), ibuprofen(), done()));
        const b = await page(box, never);
        const running = a.drain();
        await wait(5);
        expect(await b.drain()).toEqual(HELD);
        await expectUntouched(b);
        await wait(200);
        expect(await running).toEqual({ applied: 2, failed: 0 });
        expect(await a.count('intake')).toBe(2);
        expect(a.editReply.mock.calls.map(([id]) => id)).toEqual([500, 501]);
    });

    it('a page that goes away before it saved: another one takes over after the TTL; waking up, the first saves and answers nothing', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(TTL + 20, ibuprofen(), done()));
        const b = await page(box, slowModel(1, ibuprofen(), done()));
        const asleep = a.drain();
        await wait(TTL - 1);
        expect(await b.drain()).toEqual(HELD);
        await wait(2);
        const second = b.drain();
        await wait(5);
        expect(await second).toEqual({ applied: 1, failed: 0 });
        expect(await b.count('intake')).toBe(1);
        expect(b.replies()).toEqual([DONE_TEXT]);

        await wait(30); // A's model answers now, with the save
        expect(await asleep).toEqual(HELD);
        expect(await a.count('intake')).toBe(0);
        expect(await a.count('tgchat')).toBe(0);
        expect(a.editReply).not.toHaveBeenCalled();
    });

    it('the fence: a run that lost the message to a page still working on it stores nothing', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const both = { content: null, tool_calls: [...ibuprofen().tool_calls, { id: 'p', function: { name: 'remember_preference', arguments: '{"note":"x"}' } }, ...call('health.notes.create', { content: 'x' }).tool_calls] };
        const a = await page(box, slowModel(TTL + 5, both, done()));
        const b = await page(box, slowModel(60, look(), ibuprofen(), done()));
        const first = a.drain();
        await wait(TTL + 1);
        const second = b.drain();
        await wait(10);
        expect(await first).toEqual(HELD);
        for (const type of ['intake', 'note', 'tgprefs', 'tgchat']) expect(await a.count(type)).toBe(0);
        expect(a.asked).toBe(1);
        expect(a.editReply).not.toHaveBeenCalled();
        await wait(200);
        expect(await second).toEqual({ applied: 1, failed: 0 });
        expect(await b.count('intake')).toBe(1);
    });

    it('a page that slept through its last step does not put "Not saved" over the other page\'s answer', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(TTL + 20, new Error('network connection was lost')));
        const b = await page(box, slowModel(1, ibuprofen(), done()));
        const asleep = a.drain();
        await wait(TTL + 1);
        const second = b.drain();
        await wait(30);
        await second;
        expect(await asleep).toEqual(HELD);
        expect(a.editReply).not.toHaveBeenCalled();
        expect(b.replies()).toEqual([DONE_TEXT]);
    });

    it('a page that goes away after it began to save: the next one says so, acks, and never asks the model', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const script = [ibuprofen()];
        const a = await page(box, async () => script.shift() || never());
        const b = await page(box, never);
        a.drain();
        await wait(TTL - 1);
        expect(await b.drain()).toEqual(HELD);
        await wait(2);
        expect(await b.drain()).toEqual({ applied: 1, failed: 0 });
        expect(b.asked).toBe(0);
        expect(b.replies()).toEqual([UNSURE_TEXT]);
        expect(await b.count('intake')).toBe(0);
        expect(await a.count('intake')).toBe(1);
        expect(box.rows).toEqual([]);
    });

    it('a page that slept after its save corrects the other page\'s "may not have been saved"', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const steps = [1, TTL + 30];
        const script = [ibuprofen(), done()];
        const a = await page(box, () => slowModel(steps.shift(), script.shift())());
        const b = await page(box, never);
        const chat = []; // the one Telegram message, as edited over time
        for (const p of [a, b]) p.editReply.mockImplementation(async (id, text) => { chat.push([id, text]); });
        const asleep = a.drain();
        await wait(TTL + 5);
        expect(await b.drain()).toEqual({ applied: 1, failed: 0 });
        expect(box.rows).toEqual([]);
        await wait(40);
        expect(await asleep).toEqual({ applied: 1, failed: 0 }); // its ack of the gone event is a no-op
        expect(chat).toEqual([[500, UNSURE_TEXT], [500, DONE_TEXT]]);
        expect(await a.count('intake') + await b.count('intake')).toBe(1);
        expect(b.asked).toBe(0);
    });

    // A run that saved nothing, asleep at one point of its last steps for longer
    // than its claim lasts. Its "nothing was saved" must never land on a "Done".
    it.each([
        ['closing its claim', '', true],
        ['the marker with its reply', 'tgagentrun', false],
        ['storing the conversation', 'tgchat', false],
    ])('a page without a save sleeps in %s', async (_name, type, takenOver) => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(1, done()));
        const b = await page(box, slowModel(1, ibuprofen(), done()));
        const chat = [];
        for (const p of [a, b]) p.editReply.mockImplementation(async (id, text) => { chat.push(text); });
        if (!type) a.closeSec = TTL + 20;
        const put = a.records.put;
        a.records.put = async (t, record) => {
            if (t === type && (t !== 'tgagentrun' || record.reply)) await new Promise((r) => { setTimeout(r, (TTL + 20) * SECOND); });
            return put(t, record);
        };
        const asleep = a.drain();
        await wait(TTL + 5);
        const second = b.drain();
        await wait(5);
        expect(await second).toEqual({ applied: 1, failed: 0 });
        await wait(30);
        await asleep;
        expect(chat).toEqual(takenOver ? [DONE_TEXT] : [UNSURE_TEXT, NOTHING_SAVED_TEXT]);
        expect(b.asked).toBe(takenOver ? 2 : 0);
        expect(await b.count('intake')).toBe(takenOver ? 1 : 0);
    });

    it('a page without a save that wakes up while another one works leaves the message to it', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(1, done()));
        const b = await page(box, slowModel(20, ibuprofen(), done()));
        a.closeSec = TTL + 5; // past its last renewal, before its reply
        const asleep = a.drain();
        await wait(TTL + 1);
        const second = b.drain();
        await wait(10);
        expect(await asleep).toEqual(HELD);
        expect(box.rows).toHaveLength(1);
        await wait(60);
        expect(await second).toEqual({ applied: 1, failed: 0 });
        expect(await b.count('intake')).toBe(1);
        expect([...a.replies(), ...b.replies()]).toEqual([DONE_TEXT]);
    });

    it('a preference stored before the takeover is in the note once', async () => {
        const box = mailbox(free('by my usual I mean 2 eggs, and I just took another ibuprofen'));
        const records = vault();
        const remember = () => ({ content: null, tool_calls: [{ id: 'p', function: { name: 'remember_preference', arguments: '{"note":"my usual = 2 eggs"}' } }] });
        const script = [remember()];
        const a = await page(box, async () => script.shift() || never(), { records });
        const b = await page(box, slowModel(1, remember(), ibuprofen(), done()), { records });
        a.drain();
        await wait(TTL + 1);
        const second = b.drain();
        await wait(10);
        expect(await second).toEqual({ applied: 1, failed: 0 });
        expect((await records.list('tgprefs'))[0].note).toBe('my usual = 2 eggs');
        expect(await b.count('intake')).toBe(1); // the preference did not count as a save
    });

    it('a run of four minutes that only looked so far is not taken over by another tab', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const records = vault();
        const a = await page(box, slowModel(60, look(), look(), look(), ibuprofen(), done()), { records });
        const b = await page(box, never, { records });
        const running = a.drain();
        for (let i = 0; i < 47; i++) {
            await wait(5);
            expect(await b.drain()).toEqual(HELD);
        }
        await wait(120);
        expect(await running).toEqual({ applied: 1, failed: 0 });
        expect(b.asked).toBe(0);
        expect(b.editReply).not.toHaveBeenCalled();
        expect(a.replies()).toEqual([DONE_TEXT]);
        expect(await a.count('intake')).toBe(1);
    });

    it.each([
        ['renew', [look(), ibuprofen(), done()]],
        ['save', [ibuprofen(), done()]],
    ])('offline before anything was saved (%s): the run stops before its claim runs out, silently, and the message runs once later', async (_name, script) => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(10, ...script));
        let report = null;
        a.drain().then((r) => { report = r; });
        await wait(5);
        a.online = false;
        await wait(125);
        expect(report).toBeNull(); // still trying
        await wait(19);
        expect(report).toEqual(HELD);
        expect(a.asked).toBe(1);
        expect(await a.count('intake')).toBe(0);
        expect(a.editReply).not.toHaveBeenCalled();

        a.online = true;
        a.model = slowModel(1, ibuprofen(), done());
        const again = a.drain();
        await wait(5);
        expect(await again).toEqual({ applied: 1, failed: 0 });
        expect(await a.count('intake')).toBe(1);
        expect(a.replies()).toEqual([DONE_TEXT]);
    });

    it('a short network failure does not end the run', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(10, look(), ibuprofen(), done()));
        const running = a.drain();
        await wait(5);
        a.online = false;
        await wait(60);
        a.online = true;
        await wait(60);
        expect(await running).toEqual({ applied: 1, failed: 0 });
        expect(a.replies()).toEqual([DONE_TEXT]);
    });

    it('offline after a save: the run finishes and answers', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(10, ibuprofen(), look(), done()));
        vi.spyOn(console, 'error').mockImplementation(() => {}); // the ack fails
        const running = a.drain();
        await wait(15);
        a.online = false;
        await wait(60);
        await running;
        expect(a.replies()).toEqual([DONE_TEXT]);
        expect(await a.count('intake')).toBe(1);
    });

    it.each([
        ['timeout', () => { throw new DOMException('timed out', 'TimeoutError'); }],
        ['502 from the proxy during a deploy', () => ({ ok: false, status: 502, json: async () => JSON.parse('Bad Gateway') })],
    ])('a first claim without a usable answer is not a claim, the message stays queued: %s', async (_name, answer) => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, never);
        const { serve } = box;
        box.serve = (url, init) => (url.endsWith('/claim') ? answer() : serve(url, init));
        expect(await a.drain()).toEqual(HELD);
        await expectUntouched(a);
        expect(box.rows).toHaveLength(1);
    });

    it('a message acked by another page: nothing runs, and a run under way stops', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const { serve } = box;
        const late = await page(box, never);
        box.serve = (url, init) => { if (url.endsWith('/claim')) box.rows = []; return serve(url, init); };
        expect((await late.drain()).failed).toBe(0);
        await expectUntouched(late);

        const again = mailbox(free('took another ibuprofen'));
        const a = await page(again, slowModel(10, ibuprofen(), done()));
        const running = a.drain();
        await wait(5);
        again.rows = [];
        await wait(10);
        expect(await running).toEqual(HELD);
        expect(await a.count('intake')).toBe(0);
        expect(a.editReply).not.toHaveBeenCalled();
    });

    it('a server without claims: the message still runs and is answered', async () => {
        const box = mailbox(free('took another ibuprofen'));
        box.hasClaims = false;
        const a = await page(box, slowModel(1, ibuprofen(), done()));
        const running = a.drain();
        await wait(5);
        expect(await running).toEqual({ applied: 1, failed: 0 });
        expect(await a.count('intake')).toBe(1);
        expect(a.replies()).toEqual([DONE_TEXT]);
        expect(a.requests.filter((r) => r.endsWith('/claim'))).toHaveLength(2); // asked again once our server is known to be up
    });

    it.each([
        ['still restarting', 404],
        ['back up for the second look', 200],
    ])('the proxy answers 404 during a redeploy, the server is %s: never two runs', async (_name, version) => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(1, ibuprofen(), done()));
        const b = await page(box, slowModel(1, ibuprofen(), done()));
        const { serve } = box;
        const proxy404 = () => ({ ok: false, status: 404, json: async () => JSON.parse('404 page not found') });
        let gap = true;
        box.serve = (url, init) => {
            if (gap && url.endsWith('/claim')) { gap = false; return proxy404(); }
            return url === '/api/version' && version === 404 ? proxy404() : serve(url, init);
        };
        const drains = Promise.all([a.drain(), b.drain()]);
        await wait(10);
        const reports = await drains;
        expect(reports).toContainEqual(HELD);
        expect(reports).toContainEqual({ applied: 1, failed: 0 });
        if (version === 404) expect(reports[0]).toEqual(HELD);
        expect(await a.count('intake') + await b.count('intake')).toBe(1);
        expect([...a.replies(), ...b.replies()]).toEqual([DONE_TEXT]);
    });

    it('a page that cannot store leaves the message to another device', async () => {
        const box = mailbox(free('took another ibuprofen'), { kind: TG_COMMAND, text: '/bp 120 80', at_unix: MSG_UNIX + 1, reply_message_id: 9 });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const a = await page(box, slowModel(1, ibuprofen(), done()));
        const works = a.records.put;
        const full = async () => { throw new DOMException('full', 'QuotaExceededError'); };
        a.records.put = full;
        const b = await page(box, slowModel(1, ibuprofen(), done()));
        expect(await a.drain()).toEqual(PAUSED);
        a.records.put = works; // even when it could store the next one: order first
        let second;
        for (let t = 0; t < TTL + 60; t += 5) { // both poll, B as rarely as a hidden page
            expect((await a.drain()).applied).toBe(0);
            if (t % 60 === 55) { second = b.drain(); second.then((r) => { if (r.applied) t = Infinity; }); }
            await wait(5);
        }
        expect(await second).toEqual({ applied: 2, failed: 0 });
        expect(await b.count('intake')).toBe(1);
        expect(b.replies()).toHaveLength(2);

        // With no other device the page itself tries again later.
        const alone = mailbox(free('took another ibuprofen'));
        const c = await page(alone, slowModel(1, ibuprofen(), done()));
        const { put } = c.records;
        c.records.put = full;
        expect(await c.drain()).toEqual(PAUSED);
        c.records.put = put;
        expect(await c.drain()).toEqual(PAUSED);
        await wait(TTL + 76);
        const later = c.drain();
        await wait(5);
        expect(await later).toEqual({ applied: 1, failed: 0 });
        expect(await c.count('intake')).toBe(1);
    });

    it('a passing storage error ends the pass at that message: the follow-up is not handled first', async () => {
        const box = mailbox(free('took an ibuprofen'), free('make that two', 1));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const a = await page(box, slowModel(1, ibuprofen(), done()));
        const { put } = a.records;
        a.records.put = async () => { a.records.put = put; throw new DOMException('full', 'QuotaExceededError'); };
        const report = a.drain();
        await wait(5);
        expect(await report).toEqual(PAUSED);
        await expectUntouched(a);
        expect(box.rows).toHaveLength(2);
    });

    it('polling backs off while the page cannot store, and stays at 5 s for a message another page holds', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetches = (p) => p.requests.filter((r) => r === 'GET /api/inbox').length;
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(1, ibuprofen(), done()));
        const { put } = a.records;
        a.records.put = async () => { throw new DOMException('full', 'QuotaExceededError'); };
        const stop = a.poll();
        await wait(20 * 60);
        expect(fetches(a)).toBe(21); // 240 without the backoff
        a.records.put = put;
        await wait(300); // the pause and one backed-off poll
        expect(a.replies()).toEqual([DONE_TEXT]);
        stop();

        const held = mailbox(free('took another ibuprofen'));
        const d = await page(held, never);
        const e = await page(held, never);
        d.drain();
        await wait(1);
        const stopE = e.poll();
        await wait(120);
        expect(fetches(e)).toBe(24);
        stopE();
    });

    it('a slow step and a slow meal reading (80 s each) keep the message: the meal is saved once', async () => {
        const box = mailbox(free('2 eggs'));
        const script = () => [call('food.log.from_description', { description: '2 eggs' }), done()];
        const pages = [await page(box, slowModel(80, ...script())), await page(box, slowModel(80, ...script()))];
        for (const p of pages) p.parseSec = 80;
        for (let t = 0; t < 300; t += 5) {
            for (const p of pages) p.drain();
            await wait(5);
        }
        expect(await pages[0].count('foodlog') + await pages[1].count('foodlog')).toBe(1);
        expect(pages.flatMap((p) => p.replies())).toEqual([DONE_TEXT]);
        expect(box.rows).toEqual([]);
    });

    it('the server is rolled back in the middle of a run: it stops, and the message runs once later', async () => {
        const box = mailbox(free('took another ibuprofen'));
        const a = await page(box, slowModel(10, look(), ibuprofen(), done()));
        const running = a.drain();
        await wait(5);
        box.hasClaims = false;
        await wait(150);
        expect(await running).toEqual(HELD);
        a.model = slowModel(1, ibuprofen(), done());
        const again = a.drain();
        await wait(5);
        expect(await again).toEqual({ applied: 1, failed: 0 });
        expect(await a.count('intake')).toBe(1);
        expect(a.replies()).toEqual([DONE_TEXT]);
    });

    // Taps and imports name their own slot or time and refer to no text, so they
    // don't wait behind a held one; everything that may refer to it does.
    const tap = { ...confirmEvent, medication_ids: ['med-a'], at_unix: MSG_UNIX + 1 };
    const doseA = async (p) => (await p.records.list('intake')).filter((r) => r.medication_id === 'med-a');
    it.each([
        ['a Take tap', tap, async (p) => expect(await doseA(p)).toMatchObject([{ status: 'TAKEN', taken_at: new Date(tap.at_unix * 1000).toISOString() }])],
        ['a tap on a measurement reminder', { kind: MEASURE_REMINDER_ACTION, measure: 'bp', action: 'skip', at_unix: MSG_UNIX + 1, message_id: 3 }],
        ['an import', { kind: VITALS_IMPORT, at_unix: MSG_UNIX + 1, hr: [{ date_time: SLOT_ISO, tz_offset: 0, value: 70, type: 0 }] }, async (p) => expect(await p.count('hrsample')).toBe(1)],
        // A Skip, then the text's own completion: one workout, one step of the plan (bd med-909d).
        ['a tap on a workout reminder', { kind: WORKOUT_SESSION_ACTION, action: 'skip', group_id: 6, date: SLOT_ISO.slice(0, 10), at_unix: MSG_UNIX + 1, message_id: 11 },
            async (p) => expect(await p.records.list('workoutsession')).toMatchObject([{ status: 'skipped' }])],
    ])('%s does not wait behind a held or paused message, the texts, commands and photos do', async (_name, event, stored = async () => {}) => {
        const behind = [
            { kind: TG_COMMAND, text: '/bp 120 80', at_unix: MSG_UNIX, reply_message_id: 9 },
            { kind: TG_PHOTO, file_id: 'f', mime: 'image/jpeg', at_unix: MSG_UNIX, reply_message_id: 10 },
        ];
        vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const paused of [false, true]) {
            const box = mailbox(free('took another ibuprofen'), ...behind, event, free('make that two', 2));
            const b = await page(box, never);
            await b.records.put('intake', seed().intake[0]);
            if (paused) {
                const { put } = b.records; // the text's marker fails, later writes work
                b.records.put = async () => { b.records.put = put; throw new DOMException('full', 'QuotaExceededError'); };
            } else {
                (await page(box, never)).drain();
                await wait(1);
            }
            expect(await b.drain()).toEqual({ ...(paused ? PAUSED : HELD), applied: 1 });
            await stored(b);
            expect(box.rows.map((row) => row.id)).toEqual([1, 2, 3, 5]);
            expect(b.asked).toBe(0);
            expect(await b.count('bp')).toBe(0);
            expect(await b.drain()).toEqual(paused ? PAUSED : HELD); // nothing twice
        }
    });

    it.each([['Take', 'confirm'], ['Snooze', 'snooze']])('%s overtakes "took my pill" for the same dose: one row, the stock goes down once', async (_name, action) => {
        const box = mailbox(free('took my pill'), { ...tap, action });
        const records = vault();
        await records.put('intake', seed().intake[0]);
        const act = () => call('medications.doses.act', { action: 'take', occ_ids: [`intake-med-a-${SLOT_UNIX}`] });
        const a = await page(box, never, { records });
        const b = await page(box, slowModel(1, act(), done()), { records });
        a.drain();
        await wait(1);
        expect(await b.drain()).toEqual({ ...HELD, applied: 1 });
        expect((await doseA(b))[0].status).toBe(action === 'confirm' ? 'TAKEN' : 'PENDING');
        await wait(TTL + 1);
        const later = b.drain();
        await wait(5);
        expect(await later).toEqual({ applied: 1, failed: 0 });
        expect(await doseA(b)).toMatchObject([{ status: 'TAKEN' }]);
        expect((await records.list('medication')).find((m) => m.recordId === 'med-a').inventory_count).toBe(29);
        expect(b.replies().at(-1)).toBe(action === 'confirm' ? ALREADY_TEXT : DONE_TEXT);
        expect(box.rows).toEqual([]);
    });

    // bd med-r30u — one planned dose, told in two ways, is stored once; and
    // "Not saved. Try again" is never said about a dose that is there.
    describe('a planned dose is stored once', () => {
        const TIMES = '{"type":"daily","times":["00:00"]}';
        const ONCE_TEXT = `${DONE_TEXT} One dose came up twice and was recorded once. If you meant another dose, log it in the app.`;
        const PLANNED = `intake-med-a-${SLOT_UNIX}`;
        const iso = (sec) => new Date(sec * 1000).toISOString();
        const logPast = (extra = {}, sec = MSG_UNIX) => call('medications.log_past', { medication_id: 'med-a', taken_at: iso(sec), ...extra });
        const act = (id = PLANNED) => call('medications.doses.act', { action: 'take', occ_ids: [id] });
        const both = (...turns) => ({ content: null, tool_calls: turns.flatMap((t) => t.tool_calls) });
        const wrong = () => act('intake-med-a-1');
        const button = (sec = MSG_UNIX + 1, action = 'confirm') => ({ ...confirmEvent, medication_ids: ['med-a'], action, at_unix: sec });

        // The dose has no row yet, like most: the app plans it from the schedule.
        async function planned({ verbosity = 'generic', times = TIMES, ownKey = false } = {}) {
            const records = vault();
            const put = (type, record) => records.put(type, { deleted: false, clientTs: 1, ...record });
            await put('medication', { recordId: 'med-a', name: 'Lisinopril', dosage: '10mg', schedule: times, inventory_count: 30, created_at: '2025-12-01T00:00:00Z' });
            await put('ledgercut', { recordId: 'ledgercut', clientTs: 0, at: iso(SLOT_UNIX - 86400) });
            await put('reminderdeliverypref', { recordId: 'reminderdeliverypref', delivery: 'telegram', verbosity });
            if (ownKey) {
                await put('trialconsent', { recordId: 'trialconsent', ai: null, voice: null, tg: null, anon: null, updated_at: 1 });
                await put('integrations', { recordId: 'integrations', openai: { api_key: 'test-key' } });
            }
            return records;
        }
        async function run(script, { events = [], records, now: sec = 5, text = free('took my pill') } = {}) {
            const vaultRecords = records || await planned();
            const box = mailbox(...events, text);
            const p = await page(box, slowModel(1, ...script, done()), { records: vaultRecords });
            const draining = p.drain();
            await wait(sec);
            await draining;
            expect(box.rows).toEqual([]);
            p.replies = () => p.editReply.mock.calls.filter(([id]) => id === text.reply_message_id).map(([, said]) => said); // not the button's
            p.taken = async () => (await doseA(p)).filter((r) => r.status === 'TAKEN');
            p.stock = async () => (await vaultRecords.list('medication')).find((m) => m.recordId === 'med-a').inventory_count;
            return p;
        }
        // bd med-ja4d — a message waits until an app is open. What it reports happened
        // when it was sent; only the order of the rows (clientTs) is the app's time.
        describe('a message handled late', () => {
            const day = (d, time) => Date.parse(`2026-01-0${d}T${time}Z`) / 1000;
            const second = (at) => at.slice(0, 19); // the milliseconds only order the calls
            const withPath = (turn, path_params) => {
                const f = turn.tool_calls[0].function;
                f.arguments = JSON.stringify({ ...JSON.parse(f.arguments), path_params });
                return turn;
            };
            async function late(script, { sent, handled, times = '["19:00"]', timezone = 'UTC', records, events } = {}) {
                const store = records || await planned({ times: `{"type":"daily","times":${times}}` });
                await store.put('settings', { recordId: 'settings', timezone, clientTs: 1, deleted: false });
                vi.setSystemTime(handled * 1000);
                return run(script, { records: store, events, text: free('took my pill', sent - MSG_UNIX) });
            }
            // Two messages that waited together.
            async function runTwo(records, [first, firstSent], [then, thenSent]) {
                const box = mailbox({ ...free('one', firstSent - MSG_UNIX), reply_message_id: 501 }, { ...free('two', thenSent - MSG_UNIX), reply_message_id: 502 });
                vi.setSystemTime(day(1, '23:30:00') * 1000);
                const p = await page(box, slowModel(1, ...first, done(), ...then, done()), { records });
                const draining = p.drain();
                await wait(15);
                await draining;
                expect(p.editReply.mock.calls.map(([id, said]) => [id, said])).toEqual([[501, DONE_TEXT], [502, DONE_TEXT]]);
            }
            // Every write that may leave its time out, or say it relative to the message.
            const eggs = { description: '2 eggs' };
            const reading = { systolic: 120, diastolic: 80 };
            const anHourAgo = [
                { content: null, tool_calls: [{ id: 'h', function: { name: 'mcp_help', arguments: '{}' } }] },
                (messages) => call('health.bp.create', { ...reading, measured_at: iso(Date.parse(/"current_time":"([^ "]+)/.exec(messages.at(-1).content)[1]) / 1000 - 3600) }),
            ];
            const reports = (dose) => [
                ['doses.act without a time', 'intake', [act(dose)]],
                ['doses.act "now"', 'intake', [call('medications.doses.act', { action: 'take', occ_ids: [dose], taken_at: 'now' })]],
                ['confirm_schedule', 'intake', [call('medications.confirm_schedule', { intake_ids: [dose] })]],
                ['intake.update', 'intake', [call('medications.intake.update', { updates: [{ id: dose, status: 'TAKEN' }] })]],
                ['log_past "now"', 'intake', [call('medications.log_past', { medication_id: 'med-prn', taken_at: 'now' })]],
                ['blood pressure "now"', 'bp', [call('health.bp.create', { ...reading, measured_at: 'now' })]],
                ['blood pressure an hour before', 'bp', anHourAgo, -3600],
                ['weight "now"', 'weight', [call('health.weight.create', { weight: 81, measured_at: 'now' })]],
                ['a meal without a time', 'foodlog', [call('food.log.from_description', eggs)]],
                ['a meal "now"', 'foodlog', [call('food.log.create', { name: 'egg', weight: 50, calories: 70, eaten_at: 'now' })]],
                ['a tracker tap', 'trackerlog', [withPath(call('trackers.log', {}), { tracker: 'water' })]],
            ];
            it.each([
                ['the same evening', 'UTC', day(1, '19:30:00'), day(1, '23:30:00'), day(1, '19:00:00')],
                ['after midnight', 'UTC', day(1, '23:30:00'), day(2, '00:30:00'), day(1, '19:00:00')],
                ['an account in New York, the device on UTC', 'America/New_York', day(2, '00:30:00'), day(2, '04:30:00'), day(2, '00:00:00')],
                ['on a device whose clock is behind', 'UTC', day(1, '19:30:00'), day(1, '18:15:00'), day(1, '19:00:00')],
            ])('is stored with the time it was sent: %s', async (_name, timezone, sent, handled, slot) => {
                for (const [name, type, script, shift = 0] of reports(`intake-med-a-${slot}`)) {
                    const records = await planned({ times: '{"type":"daily","times":["19:00"]}' });
                    await createTrackersDomain({ records, now: () => SLOT_UNIX * 1000, timeZone: timezone })
                        .create({ name: 'water', kind: 'count', step: 1, target: { op: 'atLeast', value: 5, period: 'day' } });
                    const p = await late(script, { sent, handled, timezone, records });
                    const rows = (await records.list(type)).filter((r) => type !== 'intake' || r.status === 'TAKEN');
                    expect([name, rows.map((r) => second(r.taken_at || r.measured_at || r.eaten_at || r.at))]).toEqual([name, [second(iso(sent + shift))]]);
                    expect(rows[0].clientTs).toBeGreaterThanOrEqual(handled * 1000); // the real order of the writes
                    if (type === 'intake') expect(Date.parse(rows[0].acted_at)).toBe(rows[0].clientTs);
                    expect([name, p.replies()]).toEqual([name, [DONE_TEXT]]);
                }
            });

            it('a check is made for the day it was sent', async () => {
                const records = await planned();
                await createTrackersDomain({ records, now: () => SLOT_UNIX * 1000, timeZone: 'UTC' })
                    .create({ name: 'floss', kind: 'check', target: { op: 'atLeast', value: 1, period: 'day' } });
                await late([withPath(call('trackers.log', {}), { tracker: 'floss' })], { sent: day(1, '23:30:00'), handled: day(2, '00:30:00'), records });
                expect((await records.list('trackerlog')).map((r) => r.recordId.slice(-10))).toEqual(['2026-01-01']);
            });

            it.each([
                ['"today 19:10"', 'today 19:10', '2026-01-01T19:10:00.000Z'],
                ['"yesterday 20:00"', 'yesterday 20:00', '2025-12-31T20:00:00.000Z'],
            ])('%s is the day it was sent, also after midnight and on a device whose clock is behind', async (_name, taken_at, want) => {
                for (const handled of [day(2, '00:30:00'), day(1, '18:15:00')]) {
                    const p = await late([call('medications.log_past', { medication_id: 'med-prn', taken_at })], { sent: day(1, '19:30:00'), handled });
                    expect((await p.records.list('intake')).map((r) => r.taken_at)).toEqual([want]);
                    expect(p.replies()).toEqual([DONE_TEXT]);
                }
            });

            it('"today 22:00" sent on the 1st, handled on the 2nd at 23:00: the dose of the 1st, never that of the 2nd', async () => {
                const take = (d) => call('medications.doses.act', { action: 'take', occ_ids: [`intake-med-a-${day(d, '22:00:00')}`], taken_at: 'today 22:00' });
                const when = { sent: day(1, '22:30:00'), handled: day(2, '23:00:00'), times: '["22:00"]' };
                const right = await late([take(1)], when);
                expect((await right.taken()).map((r) => [r.recordId, r.taken_at])).toEqual([[`intake-med-a-${day(1, '22:00:00')}`, '2026-01-01T22:00:00.000Z']]);
                const wrong = await late([take(2)], when);
                expect(await wrong.taken()).toEqual([]);
                expect(await wrong.stock()).toBe(30);
                expect(wrong.replies()).toEqual([NOT_SAVED_TEXT]);
            });

            // The stock is the last count, plus refills and minus doses after it.
            it.each([
                ['a count, then a dose', ['count', 'dose'], 19],
                ['a dose, then a count', ['dose', 'count'], 20],
                ['a refill, then a dose', ['refill', 'dose'], 34],
                ['a refill, a count, then a dose', ['refill', 'count', 'dose'], 19],
                ['a dose, a count, then a dose', ['dose', 'count', 'extra'], 19],
                ['a dose, then a refill', ['dose', 'refill'], 34],
            ])('the stock keeps the order they were told in: %s', async (_name, order, want) => {
                const sent = day(1, '19:30:00');
                const vaultAndCalls = async () => {
                    const records = await planned();
                    // Stock routes take a number for an id, as the app makes them.
                    const id = 7;
                    await records.put('medication', { ...(await records.list('medication')).find((m) => m.recordId === 'med-a'), recordId: id, schedule: '{"type":"daily","times":["19:00"]}' });
                    const calls = {
                        count: withPath(call('medications.stock_audit', { count: 20 }), { id }),
                        refill: withPath(call('medications.restock', { quantity: 5 }), { id }),
                        dose: act(`intake-${id}-${day(1, '19:00:00')}`),
                        extra: call('medications.log_past', { medication_id: id, taken_at: 'now', extra: true }),
                    };
                    const stock = async () => (await records.list('medication')).find((m) => m.recordId === id).inventory_count;
                    return { records, stock, script: order.map((k) => calls[k]) };
                };
                const one = await vaultAndCalls();
                await late(one.script, { sent, handled: day(1, '23:30:00'), records: one.records });
                expect(await one.stock()).toBe(want);

                for (const gap of [600, 0]) { // Telegram counts in seconds: two messages can have the same
                    const two = await vaultAndCalls();
                    const last = two.script.pop();
                    await runTwo(two.records, [two.script, sent - gap], [[last], sent]);
                    expect([gap, await two.stock()]).toEqual([gap, want]);
                }

                // The app restarts, or another device goes on, between two messages of the same second.
                const restarted = await vaultAndCalls();
                const last = restarted.script.pop();
                await late(restarted.script, { sent, handled: day(1, '23:30:00'), records: restarted.records });
                await late([last], { sent, handled: day(1, '23:31:00'), records: restarted.records, events: [{ kind: 'newer' }] });
                expect(await restarted.stock()).toBe(want);
            });

            it.each(['21:00:00', '19:30:00.700'])('a newer count in the app stays the newest: %s', async (counted) => {
                const records = await planned();
                await records.put('medication', { ...(await records.list('medication')).find((m) => m.recordId === 'med-a'), recordId: 7 });
                await createMedicationsDomain({ records, now: () => day(1, counted) * 1000, timeZone: 'UTC' }).stockAudit(7, 12);
                await late([withPath(call('medications.stock_audit', { count: 20 }), { id: 7 })], { sent: day(1, '19:30:00'), handled: day(1, '23:30:00'), records });
                expect((await records.list('medication')).find((m) => m.recordId === 7).inventory_count).toBe(12);
            });

            // What a Merge of two vaults goes by (vault.js answeredAtMs): the taken_at of
            // a Telegram take when it is earlier, so an undo made since wins there.
            it('a late take has the time it was sent and the time it was stored', async () => {
                const p = await late([call('medications.doses.act', { action: 'take', occ_ids: [`intake-med-a-${day(1, '19:00:00')}`] })], { sent: day(1, '19:30:00'), handled: day(1, '23:30:00') });
                expect((await p.taken()).map((r) => [r.via, r.taken_at.slice(0, 16), r.acted_at.slice(0, 16)])).toEqual([['telegram', '2026-01-01T19:30', '2026-01-01T23:30']]);
            });

            it('a dose that is taken already keeps its time when an update names none', async () => {
                const dose = `intake-med-a-${day(1, '19:00:00')}`;
                const records = await planned({ times: '{"type":"daily","times":["19:00"]}' });
                await createIntakeDomain({ records, now: () => day(1, '19:01:00') * 1000, timeZone: 'UTC', via: 'app' }).act({ occIds: [dose], action: 'take' });
                const p = await late([call('medications.intake.update', { updates: [{ id: dose, status: 'TAKEN' }] })], { sent: day(1, '19:30:00'), handled: day(1, '23:30:00'), records });
                expect((await p.taken()).map((r) => r.taken_at)).toEqual(['2026-01-01T19:01:00.000Z']);
            });

            // A reminder that would already have rung is never set: half an hour is
            // counted from now, and a clock time that has passed is refused.
            it.each([
                ['minutes count from now', { minutes: 30 }, '2026-01-02T00:00:00.000Z', DONE_TEXT],
                ['until a time still ahead', { until: '2026-01-01T23:45:00Z' }, '2026-01-01T23:45:00.000Z', DONE_TEXT],
                ['until a time that has passed', { until: '2026-01-01T20:00:00Z' }, undefined, NOT_SAVED_TEXT],
            ])('a snooze is never in the past: %s', async (_name, how, want, text) => {
                const p = await late([call('medications.doses.act', { action: 'snooze', occ_ids: [`intake-med-a-${day(1, '19:00:00')}`], ...how })], { sent: day(1, '19:30:00'), handled: day(1, '23:30:00') });
                expect((await doseA(p)).map((r) => r.snoozed_until.slice(0, 16))).toEqual(want ? [want.slice(0, 16)] : []);
                expect(p.replies()).toEqual([text]);
            });
        });

        async function expectOnce(p, text) {
            expect((await p.taken()).map((r) => r.recordId)).toEqual([PLANNED]);
            expect(await p.stock()).toBe(29);
            expect(p.replies()).toEqual([text]);
        }

        it.each([['trial', false], ['own key', true]])('log_past is refused, the planned dose is taken instead: Done (%s)', async (_name, ownKey) => {
            const p = await run([logPast(), act()], { records: await planned({ ownKey }) });
            await expectOnce(p, DONE_TEXT);
            expect(p.asked).toBe(3);
            expect(p.requests.some((r) => r.includes('/api/trial/openai/'))).toBe(!ownKey);
        });

        it('under detailed the refusal does not show either', async () => {
            const p = await run([logPast(), act()], { records: await planned({ verbosity: 'detailed' }) });
            await expectOnce(p, `Noted\n\n${SAVED_LINE}`);
        });

        it.each([
            ['the button first, then the text', button(MSG_UNIX - 60), [logPast(), act()], ALREADY_TEXT],
            ['the text first, then the button', button(), [logPast(), act()], DONE_TEXT],
            ['the button first, the model stops after the refusal', button(MSG_UNIX - 60), [logPast()], UNSURE_TEXT],
            ['the button half an hour before, the same', button(MSG_UNIX - 1800), [logPast()], UNSURE_TEXT],
            ['the text first, the button waits, the model stops after the refusal', button(), [logPast()], UNSURE_TEXT],
            ['doses.act, then log_past as well', button(), [act(), logPast()], UNSURE_TEXT],
        ])('one dose, whichever way comes first: %s', async (_name, event, script, text) => {
            await expectOnce(await run(script, { events: [event] }), text);
        });

        it('"took another one" is stored next to the planned dose, also while that one is still due', async () => {
            const due = await run([logPast({ extra: true })]);
            expect(await due.taken()).toMatchObject([{ recordId: expect.stringMatching(/^intake-manual-/) }]);
            expect(due.replies()).toEqual([DONE_TEXT]);

            const corrected = await run([logPast(), logPast({ extra: 'true' })], { events: [button(MSG_UNIX - 60)] });
            expect(await corrected.taken()).toHaveLength(2);
            expect(await corrected.stock()).toBe(28);
            expect(corrected.replies()).toEqual([DONE_TEXT]);
        });

        it('a model that only repeats the refused call stops at the round limit and stores nothing', async () => {
            const p = await run(Array.from({ length: 8 }, () => logPast()), { now: 15 });
            expect(p.asked).toBe(9);
            expect(await p.taken()).toEqual([]);
            expect(p.replies()).toEqual([NOT_SAVED_TEXT]);
        });

        it.each([
            ['the same call repeated, then the dose', [logPast(), logPast(), act()], ONCE_TEXT],
            ['the same call repeated, then one extra dose', [logPast(), logPast(), logPast({ extra: true })], DONE_TEXT],
            ['the same call three times, then the dose', [logPast(), logPast(), logPast(), act()], UNSURE_TEXT],
            ['two doses refused in one step, one taken', [both(logPast(), logPast({}, SLOT_UNIX + 43200)), act()], UNSURE_TEXT],
            ['two doses refused one after the other, one taken', [logPast(), logPast({}, SLOT_UNIX + 43200), act()], UNSURE_TEXT],
            ['refused, then skipped instead', [logPast(), call('medications.doses.act', { action: 'skip', occ_ids: [PLANNED] })], UNSURE_TEXT],
            ['refused, then another medicine taken', [logPast(), ibuprofen()], UNSURE_TEXT],
        ])('only as many doses as were refused make it good: %s', async (_name, script, text) => {
            expect((await run(script)).replies()).toEqual([text]);
        });

        it('two planned doses, refused and then both taken: Done', async () => {
            const evening = SLOT_UNIX + 3 * 3600;
            const records = await planned({ times: '{"type":"daily","times":["00:00","03:00"]}' });
            const p = await run([logPast({}, SLOT_UNIX), act(), logPast({}, evening), act(`intake-med-a-${evening}`)], { records, text: free('took both', 2 * 3600) });
            expect(await p.taken()).toHaveLength(2);
            expect(p.replies()).toEqual([DONE_TEXT]);
        });

        // "BP 120/80 and took another one", the planned dose taken with the button.
        const pressure = () => call('health.bp.create', { measured_at: iso(MSG_UNIX), systolic: 120, diastolic: 80 });
        it.each([
            ['the taken dose stood in for the other one', [pressure(), logPast(), act()], 1, ONCE_TEXT],
            ['the same, the reading last', [logPast(), act(), pressure()], 1, ONCE_TEXT],
            ['the taken dose looked at, then the extra one stored', [pressure(), logPast(), act(), logPast({ extra: true })], 2, DONE_TEXT],
        ])('another saved entry does not hide a dose that was not stored: %s', async (_name, script, doses, text) => {
            for (const verbosity of ['generic', 'detailed']) {
                const p = await run(script, { records: await planned({ verbosity }), events: [button(MSG_UNIX - 60)] });
                expect(await p.taken()).toHaveLength(doses);
                expect(await p.stock()).toBe(30 - doses);
                // The model's words only when every dose it was refused is stored (bd med-8mv2).
                const said = text === DONE_TEXT ? 'Noted\n\n' : '';
                expect(p.replies()).toEqual([verbosity === 'generic' ? text : said + text.replace(DONE_TEXT, SAVED_LINE)]);
            }
        });

        it('the taken doses of two medicines stood in: check the app', async () => {
            const records = await planned();
            await records.put('medication', { recordId: 'med-b', name: 'Amlodipine', dosage: '5mg', schedule: TIMES, created_at: '2025-12-01T00:00:00Z', deleted: false, clientTs: 1 });
            const other = call('medications.log_past', { medication_id: 'med-b', taken_at: iso(MSG_UNIX) });
            const p = await run([pressure(), both(logPast(), other), both(act(), act(`intake-med-b-${SLOT_UNIX}`))], {
                records, events: [{ ...button(MSG_UNIX - 60), medication_ids: ['med-a', 'med-b'] }],
            });
            expect(p.replies()).toEqual([UNSURE_TEXT]);
        });

        it('one dose saved and named twice, another one there already: check the app', async () => {
            const evening = SLOT_UNIX + 3 * 3600;
            const records = await planned({ times: '{"type":"daily","times":["00:00","03:00"]}' });
            await createIntakeDomain({ records, now: () => evening * 1000, timeZone: 'UTC', via: 'app' }).act({ occIds: [`intake-med-a-${evening}`], action: 'take' });
            const p = await run([logPast(), act(), act(), logPast({}, evening), act(`intake-med-a-${evening}`)], { records, now: 10, text: free('took both', 2 * 3600) });
            expect(await p.taken()).toHaveLength(2);
            expect(p.replies()).toEqual([UNSURE_TEXT]);
        });

        it('the refusal tells the model to keep the time the person named', async () => {
            const router = createInboxRouter({ accountId: 'a' }, { records: await planned(), now: () => DRAIN_MS, timeZone: 'UTC' });
            await expect(router.domains.intake.refuseUnclearDose('medications.log_past', { medication_id: 'med-a', taken_at: SLOT_ISO })).rejects.toThrow('and the same taken_at');
        });

        // bd med-8mv2 — a dose still ahead: only on the person's word, and named.
        describe('a planned dose that is still ahead', () => {
            const EVENING = SLOT_UNIX + 20 * 3600;
            const at = (sec) => `intake-med-a-${sec}`;
            const both20 = '{"type":"daily","times":["00:00","20:00"]}';
            const early = (id = at(EVENING), extra = { early: true }) => call('medications.doses.act', { action: 'take', occ_ids: [].concat(id), ...extra });
            const SAID = 'Today\'s 20:00 dose is marked as taken. You won\'t be reminded of it.\nWas it an extra dose? Then open the 20:00 dose in the app, set it to Not taken, and log the extra dose.';
            const only20 = '{"type":"daily","times":["20:00"]}'; // nothing due before the message
            async function vaultAt({ timezone = 'UTC', times = both20, from = SLOT_UNIX, ...opts } = {}) {
                const records = await planned({ times, ...opts });
                await records.put('ledgercut', { recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(from) });
                await records.put('settings', { recordId: 'settings', timezone, clientTs: 1, deleted: false });
                return records;
            }
            const ids = async (p) => (await p.taken()).map((r) => r.recordId);
            // Iris 119862, word for word.
            const question = (verbosity, dose = '20:00', taken = '01:00') => (verbosity === 'generic'
                ? `Not saved yet: today's ${dose} dose is still ahead. Which one did you take?\nThat dose, early? Write "I took today's ${dose} dose early, at ${taken}".\nAn extra one? Write "I took an extra dose at ${taken}".\nPlease add the medicine's name.`
                : `Not saved yet: today's ${dose} dose of Lisinopril is still ahead. Which one did you take?\nThat dose, early? Write "I took today's ${dose} dose of Lisinopril early, at ${taken}".\nAn extra one? Write "I took an extra dose of Lisinopril at ${taken}".`);

            // The scripted model reads dose, time and kind out of the sentence alone;
            // no real model was asked.
            it.each([['UTC', 0], ['Europe/Berlin', 1]].flatMap((zone) => ['generic', 'detailed'].flatMap((v) => [120, 2 * 3600].flatMap((later) => [[v, 0, 'the planned dose', later, ...zone], [v, 1, 'an extra dose', later, ...zone]]))))(
                'the sentence the question gives is enough to store the dose at its time (%s, sentence %i: %s, %i s later, account in %s)', async (verbosity, which, _name, later, timezone, ahead) => {
                    // The sentences are in the account's time, `ahead` hours before UTC; the device is on UTC.
                    const DOSE = SLOT_UNIX + 21 * 3600;
                    const TAKEN = SLOT_UNIX + 18 * 3600 + 600;
                    const records = await vaultAt({ verbosity, timezone, times: `{"type":"daily","times":["${21 + ahead}:00"]}` });
                    vi.setSystemTime((TAKEN + 5) * 1000);
                    const asked = await run([early(at(DOSE), {})], { records, text: free('took my pill', TAKEN - MSG_UNIX) });
                    expect(asked.replies()).toEqual([question(verbosity, `${21 + ahead}:00`, `${18 + ahead}:10`)]);
                    expect(await asked.taken()).toEqual([]);

                    const sentence = [...asked.replies()[0].matchAll(/Write "(.+?)"/g)][which][1];
                    const clock = (text, re) => { const [, h, m] = text.match(re); return SLOT_UNIX + (h - ahead) * 3600 + m * 60; };
                    const read = (messages) => {
                        const said = messages.at(-1).content;
                        expect(said).toBe(sentence);
                        if (later > 3600) expect(messages.map((m) => m.role)).toEqual(['system', 'user']); // the first message is forgotten
                        const taken = clock(said, / at (\d\d):(\d\d)$/);
                        return said.includes('an extra dose') ? logPast({ extra: true }, taken)
                            : early(at(clock(said, /today's (\d\d):(\d\d) dose .*early/)), { early: true, taken_at: iso(taken) });
                    };
                    vi.setSystemTime((TAKEN + later + 5) * 1000);
                    // An ignored event first, so that the second message has a number of its own.
                    const p = await run([read], { records, events: [{ kind: 'newer' }], text: free(sentence, TAKEN + later - MSG_UNIX) });
                    expect((await p.taken()).map((r) => [r.recordId, Date.parse(r.taken_at)]))
                        .toEqual([[which ? expect.stringMatching(/^intake-manual-/) : at(DOSE), TAKEN * 1000]]);
                    expect(await p.stock()).toBe(29);
                });

            it('the question for two medicines, and none when the dose was taken since', async () => {
                const records = await vaultAt({ times: only20 });
                await records.put('medication', { recordId: 'med-b', name: 'Amlodipine', dosage: '5mg', schedule: only20, created_at: '2025-12-01T00:00:00Z', deleted: false, clientTs: 1 });
                const p = await run([early([at(EVENING), `intake-med-b-${EVENING}`], {})], { records });
                expect(p.replies()).toEqual(['Not saved yet: these doses are still ahead: today\'s 20:00 doses. Write which ones you took early, which were extra, and when.\nPlease add the medicines\' names.']);
                // Tapped half an hour before: "took my pill" was about that one.
                for (const sec of [MSG_UNIX - 1800, MSG_UNIX + 1]) {
                    const tapped = await run([early(at(EVENING), {})], { records: await vaultAt(), events: [button(sec)] });
                    expect(tapped.replies()).toEqual([UNSURE_TEXT]);
                }
            });

            // Both can be refused: the time taken (bd med-ls9g) comes first, then the dose.
            // Uncertain is the careful answer when the call that saved also said more.
            it.each([
                ['the time, then the dose', [{ taken_at: 'today 23:00' }, { taken_at: 'now' }], NOT_SAVED_TEXT, []],
                ['the time, then the dose, then on the person\'s word', [{ taken_at: 'today 23:00' }, { taken_at: 'now' }, { taken_at: 'now', early: true }], UNSURE_TEXT, [EVENING]],
                ['only the time', [{ taken_at: 'today 23:00', early: true }, { taken_at: 'now', early: true }], `✅ ${SAID}`, [EVENING]],
            ])('a time and a dose that are still ahead: %s', async (_name, calls, text, taken) => {
                const p = await run(calls.map((extra) => early(at(EVENING), extra)), { records: await vaultAt({ times: only20 }) });
                expect(p.replies()).toEqual([text]);
                expect(await ids(p)).toEqual(taken.map(at));
            });

            // The dose that is due may be the one the person means: no question that leaves it out.
            it.each([
                ['today', '["00:00","08:00"]', PLANNED],
                ['the evening before', '["08:00","23:00"]', at(SLOT_UNIX - 3600)],
            ])('an earlier dose is due and open (%s): the refusal names it, and nobody is asked about the later one', async (_name, times, due) => {
                const ahead = at(SLOT_UNIX + 8 * 3600);
                for (const take of [call('medications.trigger_next_intake'), early(ahead, {})]) {
                    const opts = { times: `{"type":"daily","times":${times}}`, from: SLOT_UNIX - 86400 };
                    const stops = await run([take], { records: await vaultAt(opts) });
                    expect(stops.replies()).toEqual([NOT_SAVED_TEXT]);
                    expect(await stops.taken()).toEqual([]);
                    const read = (messages) => {
                        expect(messages.at(-1).content).toContain(`Due already and not taken: ${due}, planned for`);
                        return act(due);
                    };
                    const p = await run([take, read], { records: await vaultAt(opts) });
                    expect(await ids(p)).toEqual([due]);
                    expect(p.replies()).toEqual([DONE_TEXT]);
                }
            });

            // bd med-e8y6: trigger_next_intake named no dose, so any due one may be meant.
            describe('trigger_next_intake with a due dose', () => {
                const next = call('medications.trigger_next_intake');
                const other = { recordId: 'med-b', name: 'Amlodipine', dosage: '5mg', schedule: '{"type":"daily","times":["00:00"]}', created_at: '2025-12-01T00:00:00Z', deleted: false, clientTs: 1 };

                it('"I\'m taking it now" at 08:05, 08:00 is open: the model takes that one, once', async () => {
                    const DOSE = SLOT_UNIX + 8 * 3600;
                    for (const [verbosity, reply] of [['generic', DONE_TEXT], ['detailed', SAVED_LINE]]) {
                        vi.setSystemTime((DOSE + 305) * 1000);
                        const records = await vaultAt({ verbosity, times: '{"type":"daily","times":["08:00","20:00"]}' });
                        const read = (messages) => {
                            const told = messages.at(-1).content;
                            expect(told).toContain(`Due already and not taken: ${at(DOSE)}, planned for`);
                            return act(told.match(/not taken: (\S+), planned/)[1]);
                        };
                        const p = await run([next, read], { records, text: free('I\'m taking it now', DOSE + 300 - MSG_UNIX) });
                        expect(await ids(p)).toEqual([at(DOSE)]);
                        expect(await p.stock()).toBe(29);
                        expect(p.replies()).toHaveLength(1);
                        expect(p.replies()[0]).toContain(reply);
                        expect(p.replies()[0]).not.toContain('Not saved');
                    }
                });

                it('of another medicine: "Not saved", no question about the dose ahead; taken, it is saved', async () => {
                    const vault = async () => {
                        const records = await vaultAt({ times: only20 });
                        await records.put('medication', other);
                        return records;
                    };
                    const all = async (p) => (await p.records.list('intake')).map((r) => [r.recordId, r.status]);
                    const stops = await run([next], { records: await vault() });
                    expect(stops.replies()).toEqual([NOT_SAVED_TEXT]);
                    expect(await all(stops)).toEqual([]);
                    const p = await run([next, act(`intake-med-b-${SLOT_UNIX}`)], { records: await vault() });
                    expect(await all(p)).toEqual([[`intake-med-b-${SLOT_UNIX}`, 'TAKEN']]);
                    expect(p.replies()).toEqual([DONE_TEXT]);
                });

                // As for doses.act: ahead is what was ahead when the person wrote (bd med-ja4d).
                it('sent at 07:59, handled at 08:05: the 08:00 dose was the next one, asked about or taken', async () => {
                    const DOSE = SLOT_UNIX + 8 * 3600;
                    const go = async (script) => {
                        vi.setSystemTime((DOSE + 300) * 1000);
                        return run(script, { records: await vaultAt({ times: '{"type":"daily","times":["08:00","20:00"]}' }), text: free('taking my next pill', DOSE - 60 - MSG_UNIX) });
                    };
                    const stops = await go([next]);
                    expect(await ids(stops)).toEqual([]);
                    expect(stops.replies()).toEqual([question('generic', '08:00', '07:59').replace('is still ahead', 'was still ahead')]);
                    const p = await go([next, act(at(DOSE))]);
                    expect(await ids(p)).toEqual([at(DOSE)]);
                    expect(p.replies()).toEqual(['✅ Today\'s 08:00 dose is marked as taken.']);
                });

                it('nothing due or ahead: "Not saved"', async () => {
                    const p = await run([next], { records: await vaultAt({ times: '{"type":"daily","times":["18:00"]}' }) });
                    expect(p.replies()).toEqual([NOT_SAVED_TEXT]);
                    expect(await p.taken()).toEqual([]);
                });
            });

            it('a due dose from more than six hours before, still today, counts as well', async () => {
                vi.setSystemTime((SLOT_UNIX + 18 * 3600 + 5) * 1000);
                const p = await run([early(at(EVENING), {})], { records: await vaultAt({ times: '{"type":"daily","times":["02:00","20:00"]}' }), text: free('took my pill', 16 * 3600) });
                expect(p.replies()).toEqual([NOT_SAVED_TEXT]);
            });

            it('"due today" is today in the account\'s zone, also when the take is the first call', async () => {
                const records = await vaultAt({ timezone: 'Asia/Tokyo', times: '{"type":"daily","times":["00:30","20:00"]}', from: SLOT_UNIX - 86400 });
                let told = '';
                await run([early(at(SLOT_UNIX + 11 * 3600), {}), (messages) => { told = messages.at(-1).content; return act(PLANNED); }], { records });
                expect(told).toContain(`Due already and not taken: ${at(SLOT_UNIX - 8.5 * 3600)}, planned for`);
            });

            it('the model gets no sentence to pass on (tell_user): the app writes it itself', async () => {
                let told = '';
                const p = await run([early(), (messages) => { told = messages.at(-1).content; return done(); }], { records: await vaultAt() });
                expect(await ids(p)).toEqual([at(EVENING)]);
                expect(told).toContain('"updated":1');
                expect(told).not.toContain('tell_user');
            });

            // bd med-68au
            it.each([
                ['and the model stops', [], NOT_SAVED_TEXT, []],
                ['then sent again as "TAKEN": the careful answer', ['TAKEN'], UNSURE_TEXT, [PLANNED]],
            ])('an update with the status "taken" stores nothing, whatever the model says, %s', async (_name, then, text, doses) => {
                const records = await vaultAt();
                const update = (status) => call('medications.intake.update', { updates: [{ id: PLANNED, status }] });
                const p = await run([...['taken', ...then].map(update), { content: 'Logged your dose!' }], { records });
                expect(p.replies()).toEqual([text]);
                expect((await records.list('intake')).map((r) => [r.recordId, r.status])).toEqual(doses.map((id) => [id, 'TAKEN']));
                expect(await p.stock()).toBe(30 - doses.length);
            });

            it('a snoozed dose counts as due', async () => {
                const records = await vaultAt();
                await records.put('intake', { recordId: PLANNED, clientTs: 1, deleted: false, medication_id: 'med-a', scheduled_at: SLOT_ISO, taken_at: null, status: 'PENDING', snoozed_until: iso(SLOT_UNIX + 10 * 3600), source: 'schedule' });
                const p = await run([early(at(EVENING), {})], { records });
                expect(p.replies()).toEqual([NOT_SAVED_TEXT]);
            });

            it.each([
                ['a due dose of another medicine', only20, (records) => records.put('medication', { recordId: 'med-b', name: 'Amlodipine', dosage: '5mg', schedule: '{"type":"daily","times":["00:00"]}', created_at: '2025-12-01T00:00:00Z', deleted: false, clientTs: 1 })],
                ['an extra dose that was undone', only20, async (records) => {
                    const domain = createIntakeDomain({ records, now: () => (SLOT_UNIX + 1800) * 1000, timeZone: 'UTC', via: 'app' });
                    await domain.logPast('med-a', SLOT_UNIX * 1000);
                    await domain.act({ occIds: [(await records.list('intake'))[0].recordId], action: 'undo' });
                }],
                ['a dose that came due after the message, before it was handled', '{"type":"daily","times":["03:00","20:00"]}', () => {}],
            ])('%s does not stop the question', async (_name, times, seed) => {
                const records = await vaultAt({ times });
                await seed(records);
                const p = await run([early(at(EVENING), {})], { records });
                expect(p.replies()).toEqual([question('generic')]);
            });

            it('a model that ran out of steps may have missed something: no question', async () => {
                const p = await run(Array(8).fill(early(at(EVENING), {})), { records: await vaultAt({ times: only20 }), now: 15 });
                expect(p.replies()).toEqual([NOT_SAVED_TEXT]);
            });

            it('yesterday\'s open dose of a medicine taken once a day does not stop the question', async () => {
                vi.setSystemTime((SLOT_UNIX + 18 * 3600 + 5) * 1000);
                const p = await run([early(at(EVENING), {})], { records: await vaultAt({ times: only20, from: SLOT_UNIX - 86400 }), text: free('took my pill', 17 * 3600) });
                expect(p.replies()).toEqual([question('generic', '20:00', '18:00')]);
            });

            it.each([['the same day', 3600, (t) => t], ['a later day', 86400, () => NOT_SAVED_TEXT]])('a stored question sent again on %s', async (_name, later, text) => {
                const records = await vaultAt({ times: only20 });
                const box = mailbox(free('took my pill'));
                await records.put('tgagentrun', { recordId: `tgtext-${box.rows[0].id}`, reply: question('generic'), clientTs: Date.now(), deleted: false });
                vi.setSystemTime(Date.now() + later * 1000);
                const p = await page(box, slowModel(1, done()), { records });
                const draining = p.drain();
                await wait(5);
                await draining;
                expect(p.editReply.mock.calls.map(([, said]) => said)).toEqual([text(question('generic'))]);
            });

            it('the question\'s words for other days, several doses and a late answer (Iris 119862)', () => {
                const now = Date.UTC(2026, 11, 24, 11); // Thu 24.12, 12:00 in Berlin
                const ask = (doses, takenH = 0) => earlyDoseQuestion(doses.map(([name, h]) => ({ name, plannedMs: now + h * 3600_000, takenMs: now + takenH * 3600_000 })), { nowMs: now, timeZone: 'Europe/Berlin' });
                expect(ask([['Candecor', 96]], -13)).toBe('Not saved yet: the 12:00 dose of Candecor on Mon 28.12 is still ahead. Which one did you take?\nThat dose, early? Write "I took the 12:00 dose of Candecor on Mon 28.12 early, at 23:00 yesterday".\nAn extra one? Write "I took an extra dose of Candecor at 23:00 yesterday".');
                expect(ask([['', 20]], -48)).toBe('Not saved yet: tomorrow\'s 08:00 dose is still ahead. Which one did you take?\nThat dose, early? Write "I took tomorrow\'s 08:00 dose early, at 12:00 on Tue 22.12".\nAn extra one? Write "I took an extra dose at 12:00 on Tue 22.12".\nPlease add the medicine\'s name.');
                expect(ask([['Metformin', 20], ['Candecor', 9]])).toBe('Not saved yet: these doses are still ahead: today\'s 21:00 dose of Candecor, tomorrow\'s 08:00 dose of Metformin. Write which ones you took early, which were extra, and when.');
                expect(ask([['', -1]], -3)).toContain('today\'s 11:00 dose was still ahead.');
            });

            it.each([
                ['doses.act', early(at(EVENING), {})],
                ['confirm_schedule', call('medications.confirm_schedule', { scheduled_at: iso(EVENING), medication_ids: ['med-a'] })],
                ['confirm_schedule by id', call('medications.confirm_schedule', { intake_ids: [at(EVENING)] })],
                // It could have held more than that dose: the person is sent to look.
                ['intake.update', call('medications.intake.update', { updates: [{ id: at(EVENING), status: 'TAKEN' }] }), UNSURE_TEXT],
            ])('"took another one" never uses it up: refused (%s), then stored as an extra dose', async (_name, take, text = DONE_TEXT) => {
                const p = await run([take, logPast({ extra: true })], { records: await vaultAt() });
                expect(await ids(p)).toEqual([expect.stringMatching(/^intake-manual-/)]);
                expect(p.replies()).toEqual([text]);
            });

            it('"take the next dose" names none: refused, also when it says early, until the call names it', async () => {
                const AHEAD = SLOT_UNIX + 8 * 3600;
                const next = (body) => call('medications.trigger_next_intake', body);
                const at8 = () => vaultAt({ times: '{"type":"daily","times":["00:00","08:00"]}' });
                const other = await run([next(), next({ early: true }), logPast({ extra: true })], { records: await at8() });
                expect(await ids(other)).toEqual([expect.stringMatching(/^intake-manual-/)]);
                expect(other.replies()).toEqual([DONE_TEXT]);
                const named = await run([next(), early(at(AHEAD))], { records: await at8() });
                expect(await ids(named)).toEqual([at(AHEAD)]);
                expect(named.replies()).toEqual([`✅ ${SAID.replaceAll('20:00', '08:00')}`]);
            });

            it.each([
                ['doses.act', call('medications.doses.act', { action: 'skip', occ_ids: [at(EVENING)] })],
                ['intake.update', call('medications.intake.update', { updates: [{ id: at(EVENING), status: 'SKIPPED' }] })],
                ['medications.skip', call('medications.skip', { intake_id: at(EVENING) })],
                ['medications.intake.delete', call('medications.intake.delete', { intake_ids: [at(EVENING)] })],
            ])('skipping it needs no word (%s)', async (_name, skip) => {
                const records = await vaultAt();
                const domain = createIntakeDomain({ records, now: () => DRAIN_MS - 1000, timeZone: 'UTC', via: 'app' });
                for (const action of ['skip', 'undo']) await domain.act({ occIds: [at(EVENING)], action }); // an open row for intake.update
                const p = await run([skip], { records });
                expect((await records.list('intake')).map((r) => [r.recordId, r.status])).toEqual([[at(EVENING), 'SKIPPED']]);
                expect(p.replies()).toEqual([DONE_TEXT]);
            });

            // Part removed, part taken, or one named twice (another was meant?): the person is sent to look.
            it.each([
                ['the taken one', [SLOT_UNIX], ALREADY_TEXT],
                ['the taken one, named twice', [SLOT_UNIX, SLOT_UNIX], UNSURE_TEXT],
                ['a coming one, named twice', [EVENING, EVENING], UNSURE_TEXT],
                ['a taken and a coming one', [SLOT_UNIX, EVENING], UNSURE_TEXT],
                ['an unknown one', [EVENING + 60], UNSURE_TEXT],
            ])('the assistant is asked to remove a dose already taken: %s (bd med-kjl9)', async (_name, slots, text) => {
                const records = await vaultAt();
                await createIntakeDomain({ records, now: () => DRAIN_MS - 1000, timeZone: 'UTC', via: 'app' }).act({ occIds: [at(SLOT_UNIX)], action: 'take' });
                const p = await run([call('medications.intake.delete', { intake_ids: slots.map(at) })], { records });
                expect((await records.list('intake')).find((r) => r.recordId === at(SLOT_UNIX))).toMatchObject({ status: 'TAKEN' });
                expect(p.replies()).toEqual([text]);
            });

            it('a message handled late: the hour counts from when it was sent', async () => {
                const SOON = SLOT_UNIX + 4.5 * 3600; // sent 01:00, handled 04:00
                const p = await run([early(at(SOON), {})], { records: await vaultAt({ times: '{"type":"daily","times":["04:30"]}' }) });
                expect(await ids(p)).toEqual([]);
                expect(p.replies()).toEqual([question('generic', '04:30')]);
            });

            it('"take the next dose" is refused within the hour as well', async () => {
                const p = await run([call('medications.trigger_next_intake')], {
                    records: await vaultAt({ times: '{"type":"daily","times":["04:30"]}' }), text: free('took my next pill', 3 * 3600),
                });
                expect(await ids(p)).toEqual([]);
                expect(p.replies()).toEqual([question('generic', '04:30', '04:00')]);
            });

            it('a later dose marked skipped is not turned into a taken one either', async () => {
                const records = await vaultAt();
                await createIntakeDomain({ records, now: () => DRAIN_MS, timeZone: 'UTC', via: 'app' }).act({ occIds: [at(EVENING)], action: 'skip' });
                const update = call('medications.intake.update', { updates: [{ id: at(EVENING), status: 'TAKEN' }] });
                const p = await run([update, logPast({ extra: true })], { records });
                expect(await ids(p)).toEqual([expect.stringMatching(/^intake-manual-/)]);
                expect(p.replies()).toEqual([UNSURE_TEXT]);
            });

            // The answer says what is stored, whatever the model does or says after a refusal.
            it.each(['generic', 'detailed'])('a model that does not follow the refusal never leaves a "saved" behind (%s)', async (verbosity) => {
                const claim = { content: 'Logged your extra dose!' };
                const asRead = call('medications.doses.act', { action: 'take', occ_ids: [at(EVENING)] }, 'read_only');
                const line = (text) => (verbosity === 'generic' ? text : text.replace(DONE_TEXT, SAVED_LINE)); // never the claim
                const cases = [
                    ['it stops', [early(at(EVENING), {}), claim], question(verbosity), 0],
                    ['it repeats the call', [early(at(EVENING), {}), early(at(EVENING), {}), claim], question(verbosity), 0],
                    ['it tried an extra dose first', [logPast(), early(at(EVENING), {}), claim], question(verbosity), 0],
                    ['it forgot to say that it writes, then stops', [asRead, early(at(EVENING), {}), claim], question(verbosity), 0],
                    // Something else may be missing: no question about that dose alone.
                    ['it forgot that for two doses, repeats one, then stops', [both(asRead, asRead), early(at(EVENING), {}), claim], NOT_SAVED_TEXT, 0],
                    ['it stops after two in one step', [both(early(at(EVENING), {}), logPast()), claim], NOT_SAVED_TEXT, 0],
                    ['it forgot that twice, one after the other', [asRead, asRead, early(at(EVENING), {}), claim], NOT_SAVED_TEXT, 0],
                    ['it stops, a dose the app does not know was in the call', [early([at(EVENING), 'morning'], {}), claim], NOT_SAVED_TEXT, 0],
                    ['it stops, a dose that is due was in the call', [early([PLANNED, at(EVENING)], {}), claim], NOT_SAVED_TEXT, 0],
                    ['it stops, a dose within the hour was in the call', [early([at(SLOT_UNIX + 5400), at(EVENING)], {}), claim], NOT_SAVED_TEXT, 0, '{"type":"daily","times":["01:30","20:00"]}'],
                    ['it stops, another entry failed', [call('health.bp.create', { systolic: 120 }), early(at(EVENING), {}), claim], NOT_SAVED_TEXT, 0],
                    ['it stops after an update', [call('medications.intake.update', { updates: [{ id: at(EVENING), status: 'TAKEN' }] }), claim], NOT_SAVED_TEXT, 0],
                    ['it saves something else', [early(at(EVENING), {}), call('health.bp.create', { measured_at: iso(MSG_UNIX), systolic: 120, diastolic: 80 }), claim], UNSURE_TEXT, 0],
                    ['it takes only the due dose of the two', [early([PLANNED, at(EVENING)], {}), act(), claim], UNSURE_TEXT, 1],
                    ['two in one step, one extra dose', [both(early(at(EVENING), {}), logPast()), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['two doses of different times refused, one of them stored', [early(at(EVENING), {}), logPast({}, MSG_UNIX - 1800), logPast({ extra: true }, MSG_UNIX - 1800), claim], UNSURE_TEXT, 1],
                    ['the same with the time inside an update', [logPast(), call('medications.intake.update', { updates: [{ id: at(EVENING), status: 'TAKEN', taken_at: iso(MSG_UNIX - 1800) }] }), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['the same planned dose refused for two times, one of them stored', [logPast(), early(at(EVENING), {}), early(at(EVENING), { taken_at: iso(MSG_UNIX - 1800) }), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['two doses two minutes apart refused, one of them stored', [logPast({}, MSG_UNIX - 120), early(at(EVENING), { taken_at: iso(MSG_UNIX) }), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['two in one step for two minutes each, three of the four stored', [
                        ...[MSG_UNIX - 120, MSG_UNIX].map((sec) => both(logPast({}, sec), early(at(EVENING), { taken_at: iso(sec) }))),
                        both(...[1, 2, 3].map((n) => logPast({ extra: true }, MSG_UNIX - n))), claim], UNSURE_TEXT, 3],
                    ['two in one step, one refused again, one of them stored', [both(logPast(), early(at(EVENING), {})), early(at(EVENING), {}), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['three doses refused, two of them stored', [both(logPast({}, MSG_UNIX - 1800), logPast()), early([at(EVENING), at(EVENING + 86400)], {}), both(logPast({ extra: true }, MSG_UNIX - 1800), logPast({ extra: true })), claim], UNSURE_TEXT, 2],
                    ['an early one and an extra one still ahead refused, one extra dose', [early(at(EVENING), {}), logPast({ extra: true }, MSG_UNIX + 86400), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['the same dose twice in one call, one extra dose', [early([at(EVENING), at(EVENING)], {}), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                    ['the same dose twice in one step, one extra dose', [both(early(at(EVENING), {}), early(at(EVENING), {})), logPast({ extra: true }), claim], UNSURE_TEXT, 1],
                ];
                for (const [name, script, text, doses, times = JSON.stringify(script).includes(PLANNED) ? both20 : only20] of cases) {
                    const p = await run(script, { records: await vaultAt({ verbosity, times }) });
                    expect([name, p.replies(), (await p.taken()).length]).toEqual([name, [text], doses]);
                }
                const each = await run([early(at(EVENING), {}), logPast({ extra: true }, MSG_UNIX + 86400), both(logPast({ extra: true }), logPast({ extra: true }, MSG_UNIX - 1)), claim], { records: await vaultAt({ verbosity }) });
                expect([each.replies(), (await each.taken()).length]).toEqual([[verbosity === 'generic' ? DONE_TEXT : `${claim.content}\n\n${SAVED_LINE}`], 2]);
                // The dose that is there stood in for the other one.
                const tapped = { events: [button(MSG_UNIX - 60)] };
                const there = await run([early(at(EVENING), {}), act(), claim], { records: await vaultAt({ verbosity }), ...tapped });
                expect(there.replies()).toEqual([line(ALREADY_TEXT)]);
                const pressed = call('health.bp.create', { measured_at: iso(MSG_UNIX), systolic: 120, diastolic: 80 });
                const two = await run([both(early(at(EVENING), {}), early(at(EVENING), {})), logPast({ extra: true }), act(), claim], { records: await vaultAt({ verbosity }), ...tapped });
                expect(two.replies()).toEqual([line(ONCE_TEXT)]);
                // Stored, and taken back by a later call: nothing is there.
                const records = await vaultAt({ verbosity });
                const undo = async () => call('medications.doses.act', { action: 'undo', occ_ids: [(await records.list('intake')).find((r) => r.recordId.startsWith('intake-manual-')).recordId] });
                const back = await run([early(at(EVENING), {}), logPast({ extra: true }), undo, claim], { records });
                expect([back.replies(), (await back.taken()).length]).toEqual([[UNSURE_TEXT], 0]);
                const mixed = await run([pressed, early(at(EVENING), {}), act(), claim], { records: await vaultAt({ verbosity }), ...tapped });
                expect(mixed.replies()).toEqual([line(ONCE_TEXT)]);
            });

            it.each([
                ['at once', [early()]],
                ['after a refusal', [early(at(EVENING), {}), early()]],
                ['after both refusals', [logPast(), early(at(EVENING), {}), early()]],
                ['after both refusals, each repeated with the time', [logPast(), early(at(EVENING), { taken_at: iso(MSG_UNIX) }), early(at(EVENING), { taken_at: iso(MSG_UNIX), early: 'true' })]],
            ])('the person names it: taken, and the answer says which one (%s)', async (_name, script) => {
                const hidden = await run(script, { records: await vaultAt() });
                expect(await ids(hidden)).toEqual([at(EVENING)]);
                expect(hidden.replies()).toEqual([`✅ ${SAID}`]);
                const shown = await run(script, { records: await vaultAt({ verbosity: 'detailed' }) });
                expect(shown.replies()).toEqual([`Noted\n\n✅ Lisinopril: t${SAID.slice(1)}`]);
            });

            it('up to an hour ahead it needs no word and gets the first sentence only', async () => {
                const soon = MSG_UNIX + 3600;
                const p = await run([act(at(soon))], { records: await vaultAt({ times: '{"type":"daily","times":["02:00"]}' }) });
                expect(await ids(p)).toEqual([at(soon)]);
                expect(p.replies()).toEqual(['✅ Today\'s 02:00 dose is marked as taken.']);
            });

            it('the words for other days and for several doses, in the tracked zone (Iris 118120, 118825)', () => {
                const sent = Date.UTC(2026, 11, 24, 11); // Thu 24.12, 12:00 in Berlin
                const say = (doses, laterMs = 0) => earlyDoseText(doses.map(([name, h]) => ({ name, plannedMs: sent + h * 3600_000 })), { atMs: sent, nowMs: sent + laterMs, timeZone: 'Europe/Berlin' });
                const undo = (one, where) => `Was ${one ? 'it' : 'one of them'} an extra dose? Then open ${where}, set it to Not taken, and log the extra dose.`;
                const later = 'that dose in the app under Meds > Timeline';
                expect(say([['', 20]])).toBe(`✅ Tomorrow's 08:00 dose is marked as taken. You won't be reminded of it.\n${undo(true, later)}`);
                expect(say([['A', 96]])).toBe(`✅ A: the 12:00 dose on Mon 28.12 is marked as taken. You won't be reminded of it.\n${undo(true, later)}`);
                expect(say([['', 8], ['', 8]])).toBe(`✅ Today's 20:00 doses are marked as taken. You won't be reminded of them.\n${undo(false, 'that dose in the app')}`);
                expect(say([['B', 20], ['A', 8]])).toBe(`✅ A: today's 20:00 dose is marked as taken.\n✅ B: tomorrow's 08:00 dose is marked as taken.\nYou won't be reminded of them.\n${undo(false, later)}`);
                expect(say([['', 8]], 20 * 3600_000)).toBe(`✅ Yesterday's 20:00 dose is marked as taken. You won't be reminded of it.\n${undo(true, 'the 20:00 dose in the app')}`);
                expect(say([['A', -1], ['A', 0]])).toBe('');
            });

            it('one already taken in the app is no refusal', async () => {
                const records = await vaultAt();
                await createIntakeDomain({ records, now: () => DRAIN_MS, timeZone: 'UTC', via: 'app' }).act({ occIds: [at(EVENING)], action: 'take' });
                expect((await run([act(at(EVENING))], { records })).replies()).toEqual([ALREADY_TEXT]);
            });

            it('the button and the app are not asked: the rule is the assistant\'s', async () => {
                const { createApiRouter } = await import('../apishim.js');
                const router = createApiRouter({ accountId: 'a' }, { records: await vaultAt(),now: () => DRAIN_MS, timeZone: 'UTC' });
                expect(await router('/api/doses/act', 'POST', { action: 'take', occ_ids: [at(EVENING)] })).toMatchObject({ updated: 1 });
            });
        });

        it('an extra dose set to "Not taken" is no dose taken: the planned one at its second is found', async () => {
            const records = await planned();
            const domain = createIntakeDomain({ records, now: () => DRAIN_MS, timeZone: 'UTC', via: 'app' });
            const extra = await domain.logPast('med-a', SLOT_UNIX * 1000);
            await domain.act({ occIds: [extra.id], action: 'undo' });
            const p = await run([logPast(), call('medications.confirm_schedule', { scheduled_at: SLOT_ISO, medication_ids: ['med-a'] })], { records });
            await expectOnce(p, DONE_TEXT);
        });

        it.each([
            ['taken in the app since', (p) => inApp(DRAIN_MS)(p.records), UNSURE_TEXT],
            ['its button waits', (p) => { p.box.rows.push({ id: 9, event: button(), holder: null, until: 0, closed: false }); }, UNSURE_TEXT],
            ['nothing taken since', () => {}, NOT_SAVED_TEXT],
        ])('a stored "Not saved" is checked again before it is sent again: %s', async (_name, since, text) => {
            vi.spyOn(console, 'error').mockImplementation(() => {}); // the failed ack
            const records = await planned();
            const box = mailbox(free('took my pill'));
            const p = await page(box, slowModel(1, wrong(), done()), { records });
            const { serve } = box;
            box.serve = (url, init = {}) => { // answered, but the message could not be acked
                if (init.method === 'DELETE') throw new TypeError('Failed to fetch');
                return serve(url, init);
            };
            const first = p.drain();
            await wait(5);
            await first.catch(() => {});
            expect(p.editReply.mock.calls.at(-1)).toEqual([500, NOT_SAVED_TEXT]);
            box.serve = serve;
            await since({ records, box });
            await wait(TTL + 1);
            const again = await page(box, never, { records });
            const pass = again.drain();
            await wait(5);
            await pass;
            expect(again.editReply.mock.calls.filter(([id]) => id === 500)).toEqual([[500, text]]);
            expect(again.asked).toBe(0);
        });

        // The ways to "Not saved": a failed call, a failed model, an empty answer
        // (detailed), and a run cut short twice.
        const failing = {
            'a call failed': [[wrong()]],
            'the model failed': [[new Error('offline')]],
            'an empty answer': [[{ content: '' }], 'detailed'],
            'cut short twice': [[], 'generic', true],
        };
        const cases = Object.entries(failing).map(([name, args]) => [name, ...args]);
        async function fail([script, verbosity = 'generic', cut = false], setup = async () => {}, events = []) {
            const records = await planned({ verbosity });
            if (cut) await records.put('tgagentrun', { recordId: `tgtext-${events.length + 1}`, clientTs: 1, deleted: false, startedAt: DRAIN_MS - 3600_000, attempts: 1 });
            await setup(records);
            return (await run(script, { records, events })).replies();
        }
        const inApp = (atMs, action = 'take') => (records) => createIntakeDomain({ records, now: () => atMs, timeZone: 'UTC', via: 'app' })
            .act({ occIds: [PLANNED], action, takenAt: SLOT_ISO });

        it.each(cases)('"Not saved" gives way when the dose was taken since the message: %s', async (_name, ...args) => {
            expect(await fail(args, inApp((MSG_UNIX + 30) * 1000))).toEqual([UNSURE_TEXT]); // in the app, for an earlier time
            expect(await fail(args, undefined, [button()])).toEqual([UNSURE_TEXT]); // the button, still in the mailbox
        });

        it.each(cases)('the server\'s and the device\'s clock may differ by minutes: %s', async (_name, ...args) => {
            expect(await fail(args, inApp((MSG_UNIX - 240) * 1000))).toEqual([UNSURE_TEXT]);
            expect(await fail(args, inApp((MSG_UNIX - 360) * 1000))).toEqual([NOT_SAVED_TEXT]);
        });

        it.each(cases)('an extra dose logged since is not the planned one: %s', async (_name, ...args) => {
            expect(await fail(args, (records) => createIntakeDomain({ records, now: () => (MSG_UNIX + 30) * 1000, timeZone: 'UTC', via: 'app' })
                .logPast('med-a', MSG_UNIX * 1000))).toEqual([NOT_SAVED_TEXT]);
        });

        it.each(cases)('"Not saved" stays when nothing was taken since: %s', async (_name, ...args) => {
            expect(await fail(args)).toEqual([NOT_SAVED_TEXT]);
            expect(await fail(args, inApp((MSG_UNIX - 1800) * 1000))).toEqual([NOT_SAVED_TEXT]); // long before
            expect(await fail(args, undefined, [button(MSG_UNIX - 1800)])).toEqual([NOT_SAVED_TEXT]); // long before, applied only now
            expect(await fail(args, inApp((MSG_UNIX + 30) * 1000, 'skip'))).toEqual([NOT_SAVED_TEXT]);
            expect(await fail(args, undefined, [button(MSG_UNIX + 1, 'snooze')])).toEqual([NOT_SAVED_TEXT]);
        });

        it('the first message saved the dose for an earlier time, the same message sent again fails: check the app', async () => {
            const records = await planned();
            const early = call('medications.doses.act', { action: 'take', occ_ids: [PLANNED], taken_at: SLOT_ISO });
            const p = await run([early, done(), new Error('offline')], { records, events: [free('took my pill')], text: free('took my pill', 600), now: 10 });
            expect(await p.taken()).toMatchObject([{ recordId: PLANNED, taken_at: SLOT_ISO }]);
            expect(p.replies()).toEqual([UNSURE_TEXT]);
        });

        it('the assistant saved the dose, it was undone and tapped long before a message that fails: Not saved', async () => {
            const records = await planned();
            const early = call('medications.doses.act', { action: 'take', occ_ids: [PLANNED], taken_at: SLOT_ISO });
            await run([early], { records });
            const row = (await records.list('intake')).find((r) => r.recordId === PLANNED);
            await records.put('intake', { ...row, status: 'PENDING', taken_at: null, via: 'app', rev: row.rev + 1, acted_at: iso(MSG_UNIX + 60) });
            const p = await run([new Error('offline')], { records, events: [button(MSG_UNIX + 1800)], text: free('BP 120 over 80', 3600), now: 10 });
            expect(await p.taken()).toMatchObject([{ recordId: PLANNED, taken_at: iso(MSG_UNIX + 1800) }]);
            expect(p.replies()).toEqual([NOT_SAVED_TEXT]);
        });

        it.each([`${PLANNED}-tz_step`, 'intake-med-a-step'])('a stored dose with another id makes the refusal good as well (%s)', async (id) => {
            const stepped = async () => {
                const records = await planned();
                await records.put('intake', { ...seed().intake[0], recordId: id, source: 'tz_step' });
                return records;
            };
            const p = await run([logPast(), act(id)], { records: await stepped() });
            expect((await p.taken()).map((r) => r.recordId)).toEqual([id]);
            expect(p.replies()).toEqual([DONE_TEXT]);
            // Two doses told, one dose taken under both its names: one is missing.
            const two = await run([both(logPast(), logPast()), act(id), act()], { records: await stepped() });
            expect((await two.taken()).map((r) => r.recordId)).toEqual([id]);
            expect(two.replies()).toEqual([UNSURE_TEXT]);
        });

        // With bd med-rxhu: the answer waits until what the run saved is uploaded.
        describe('while nothing can be uploaded', () => {
            const note = () => call('health.notes.create', { content: 'dizzy' });
            async function offline(script, { events = [] } = {}) {
                const box = mailbox(free('took my pill'), ...events);
                const p = await page(box, slowModel(1, ...script, done()), { records: await planned() });
                p.pass = async () => {
                    const draining = p.drain();
                    await wait(10);
                    return draining;
                };
                p.replies = () => p.editReply.mock.calls.filter(([id]) => id === 500).map(([, said]) => said);
                p.taken = async () => (await doseA(p)).filter((r) => r.status === 'TAKEN').map((r) => r.recordId);
                p.uploads = false;
                p.box = box;
                return p;
            }

            it.each([
                ['the planned dose', [act()], [PLANNED], DONE_TEXT],
                ['refused, then the planned dose', [logPast(), act()], [PLANNED], DONE_TEXT],
                ['refused, then an extra dose', [logPast(), logPast({ extra: true })], [expect.stringMatching(/^intake-manual-/)], DONE_TEXT],
                ['a note, and a dose that stays refused', [note(), logPast()], [], UNSURE_TEXT],
            ])('something was saved: no answer before the upload, then one (%s)', async (_name, script, doses, text) => {
                const p = await offline(script);
                for (let i = 0; i < 2; i += 1) {
                    expect(await p.pass()).toEqual(PAUSED);
                    expect(p.replies()).toEqual([]);
                }
                expect((await p.records.list('tgagentrun'))[0].reply).toBeUndefined();
                const { asked } = p;
                p.uploads = true;
                expect(await p.pass()).toEqual({ applied: 1, failed: 0 });
                expect(p.replies()).toEqual([text]);
                expect(await p.taken()).toEqual(doses);
                expect(p.asked).toBe(asked);
                expect(p.box.rows).toEqual([]);
            });

            it.each([
                ['nothing else', [], NOT_SAVED_TEXT, 0],
                ['the button for that dose waits behind it', [button()], UNSURE_TEXT, 1],
            ])('a refused extra dose saved nothing, so its answer does not wait: %s', async (_name, events, text, doses) => {
                const p = await offline([logPast()], { events });
                await p.pass();
                expect(p.replies()).toEqual([text]);
                expect(p.box.rows).toHaveLength(1 + events.length); // nothing is acked without an upload
                p.uploads = true;
                await p.pass();
                expect(new Set(p.replies())).toEqual(new Set([text]));
                expect(await p.taken()).toHaveLength(doses);
                expect(p.asked).toBe(2);
                expect(p.box.rows).toEqual([]);
            });

            it('a reset while "Not saved" looks for waiting buttons: no answer, and the next pass runs the message', async () => {
                const p = await offline([logPast(), done(), act()]);
                p.uploads = true;
                const { serve } = p.box;
                let lists = 0;
                p.box.serve = (url, init = {}) => {
                    if (url === '/api/inbox' && !init.method && (lists += 1) === 2) p.wiped = true;
                    return serve(url, init);
                };
                expect(await p.pass()).toEqual(HELD);
                expect(lists).toBe(2);
                expect(p.replies()).toEqual([]);
                expect((await p.records.list('tgagentrun'))[0].reply).toBeUndefined();

                p.wiped = false;
                (await p.records.list('tgagentrun')).forEach((r) => p.records.del('tgagentrun', r.recordId)); // the reset took it
                expect(await p.pass()).toEqual({ applied: 1, failed: 0 });
                expect(p.replies()).toEqual([DONE_TEXT]);
                expect(await p.taken()).toEqual([PLANNED]);
            });

            it('a reset while the conversation is stored: no answer, and the next pass runs the message', async () => {
                const p = await offline([done(), act()]);
                p.uploads = true;
                const { put } = p.records;
                p.records.put = async (type, record) => {
                    if (type === 'tgchat') p.wiped = true;
                    return put(type, record);
                };
                expect(await p.pass()).toEqual(HELD);
                expect(p.wiped).toBe(true);
                expect(p.replies()).toEqual([]);

                Object.assign(p.records, { put });
                p.wiped = false;
                (await p.records.list('tgagentrun')).forEach((r) => p.records.del('tgagentrun', r.recordId)); // the reset took it
                expect(await p.pass()).toEqual({ applied: 1, failed: 0 });
                expect(p.replies()).toEqual([DONE_TEXT]);
                expect(await p.taken()).toEqual([PLANNED]);
            });
        });

        it('a mailbox that cannot be read may hold a button: check the app', async () => {
            const box = mailbox(free('took my pill'));
            const p = await page(box, slowModel(1, wrong(), done()), { records: await planned() });
            const { serve } = box;
            let lists = 0;
            box.serve = (url, init = {}) => {
                if (url === '/api/inbox' && !init.method && (lists += 1) === 2) throw new TypeError('Failed to fetch');
                return serve(url, init);
            };
            const draining = p.drain();
            await wait(5);
            await draining;
            expect(p.replies()).toEqual([UNSURE_TEXT]);
            expect(lists).toBe(2);
        });
    });

    it('commands, photos and reminder buttons are never claimed', async () => {
        const box = mailbox(
            { kind: TG_COMMAND, text: '/bp 120 80', at_unix: MSG_UNIX, reply_message_id: 1 },
            { kind: TG_PHOTO, file_id: 'f', mime: 'image/jpeg', at_unix: MSG_UNIX + 1, reply_message_id: 2 },
            confirmEvent,
            { kind: MEASURE_REMINDER_ACTION, measure: 'bp', action: 'skip', at_unix: MSG_UNIX + 2, message_id: 3 },
        );
        const a = await page(box, never);
        expect(await a.drain()).toEqual({ applied: 4, failed: 0 });
        expect(a.requests.filter((r) => r.startsWith('POST /api/inbox'))).toEqual([]);
        expect(a.requests.filter((r) => r.startsWith('DELETE'))).toHaveLength(4);
    });
});

// med-eas.70 — a Telegram workout Snooze/Skip tap drains onto the deterministic
// session-<groupId>-<date> slot (find-or-create — the tap can arrive before the
// session is materialized).
describe('inbox-apply.js — a Telegram workout Snooze/Skip tap', () => {
    const WGROUP = 6;
    const WDATE = '2026-07-20';
    const WRECORD = `session-${WGROUP}-${WDATE}`;
    const WTAP_UNIX = 1784592000; // 2026-07-20T16:00:00Z
    const WTAP_MS = WTAP_UNIX * 1000;

    function workoutFor(records) {
        return createWorkoutDomain({ records, now: () => WTAP_MS, timeZone: 'UTC' });
    }
    const snooze1hEvent = { kind: WORKOUT_SESSION_ACTION, group_id: WGROUP, date: WDATE, action: 'snooze1h', at_unix: WTAP_UNIX, message_id: 900 };
    const skipEvent = { kind: WORKOUT_SESSION_ACTION, group_id: WGROUP, date: WDATE, action: 'skip', at_unix: WTAP_UNIX, message_id: 901 };

    it('snooze1h creates the deterministic session and sets snoozed_until + snooze_count', async () => {
        const records = fakeRecords();
        await applyWorkoutSessionAction(snooze1hEvent, { workout: workoutFor(records), editReply: vi.fn() });
        const s = (await records.list('workoutsession')).find((r) => r.recordId === WRECORD);
        expect(s).toBeTruthy();
        expect(s.group_id).toBe(WGROUP);
        expect(s.snooze_count).toBe(1);
        expect(Date.parse(s.snoozed_until)).toBe(WTAP_MS + 60 * 60 * 1000);
    });

    it('snooze2h fires ~2h out on an already-materialized session, bumping snooze_count', async () => {
        const records = fakeRecords({
            workoutsession: [{
                recordId: WRECORD, deleted: false, id: 42, group_id: WGROUP, variant_id: 0,
                scheduled_date: WDATE, status: 'notified', snoozed_until: null, snooze_count: 1,
            }],
        });
        await applyWorkoutSessionAction(
            { ...snooze1hEvent, action: 'snooze2h' },
            { workout: workoutFor(records), editReply: vi.fn() },
        );
        const s = (await records.list('workoutsession')).find((r) => r.recordId === WRECORD);
        expect(s.snooze_count).toBe(2);
        expect(Date.parse(s.snoozed_until)).toBe(WTAP_MS + 120 * 60 * 1000);
    });

    it('skip marks the session skipped (creating it if absent)', async () => {
        const records = fakeRecords();
        await applyWorkoutSessionAction(skipEvent, { workout: workoutFor(records), editReply: vi.fn() });
        const s = (await records.list('workoutsession')).find((r) => r.recordId === WRECORD);
        expect(s.status).toBe('skipped');
    });

    // Regression (codex): a stale/re-delivered Skip that drains AFTER the session
    // was completed in-app must no-op — not overwrite 'completed' back to 'skipped'
    // and not advance rotation a second time on top of the completion.
    it('skip no-ops on a session already completed elsewhere', async () => {
        const records = fakeRecords({
            workoutsession: [{
                recordId: WRECORD, deleted: false, id: 42, group_id: WGROUP, variant_id: 0,
                scheduled_date: WDATE, status: 'completed', snoozed_until: null, snooze_count: 0,
            }],
        });
        await applyWorkoutSessionAction(skipEvent, { workout: workoutFor(records), editReply: vi.fn() });
        const s = (await records.list('workoutsession')).find((r) => r.recordId === WRECORD);
        expect(s.status).toBe('completed');
    });

    // bd med-w0fe — the day was deleted in the app (deleteSession tombstones the
    // slot), but the reminder carrying these buttons was already in the chat. A
    // tap must not resurrect a day the card and the horizon both treat as gone.
    it('snooze and skip both no-op on a slot the user deleted', async () => {
        for (const event of [snooze1hEvent, skipEvent]) {
            const records = fakeRecords({
                workoutsession: [{ recordId: WRECORD, clientTs: WTAP_MS - 1000, deleted: true }],
            });
            await applyWorkoutSessionAction(event, { workout: workoutFor(records), editReply: vi.fn() });
            const live = (await records.list('workoutsession')).filter((r) => !r.deleted);
            expect(live).toHaveLength(0);
        }
    });

    const NOT_SKIPPED = '⚠️ Skip not recorded. This workout is already completed or no longer in your plan. Check it in the app.';
    // bd med-0499: "Skipped." only when the day is skipped. A redelivery finds it
    // skipped by the same tap, so it says so again.
    it.each([
        ['open', { status: 'notified' }, '⏭️ Skipped.'],
        ['skipped already', { status: 'skipped' }, '⏭️ Skipped.'],
        ['completed', { status: 'completed' }, NOT_SKIPPED],
        ['deleted', { deleted: true }, NOT_SKIPPED],
    ])('a Skip on a workout that is %s says what happened', async (_name, over, text) => {
        const records = fakeRecords({
            workoutsession: [{
                recordId: WRECORD, deleted: false, id: 42, group_id: WGROUP, variant_id: 0,
                scheduled_date: WDATE, status: 'notified', snoozed_until: null, snooze_count: 0, ...over,
            }],
        });
        const editReply = vi.fn(async () => {});
        await applyWorkoutSessionAction(skipEvent, { workout: workoutFor(records), editReply });
        expect(editReply.mock.calls).toEqual([[901, text]]);
    });

    it('a Skip whose workout is deleted while it is applied is not called skipped', async () => {
        const records = fakeRecords();
        records.putIfAbsent = async (_type, rec) => ({ recordId: rec.recordId, deleted: true });
        const editReply = vi.fn(async () => {});
        await applyWorkoutSessionAction(skipEvent, { workout: workoutFor(records), editReply });
        expect(editReply.mock.calls).toEqual([[901, NOT_SKIPPED]]);
    });

    it('edits the Telegram reply to a receipt via the tap message id', async () => {
        const records = fakeRecords();
        const editReply = vi.fn(async () => {});
        await applyWorkoutSessionAction(snooze1hEvent, { workout: workoutFor(records), editReply });
        expect(editReply).toHaveBeenCalledWith(900, expect.stringMatching(/Snoozed/));
    });

    // Regression: a drain-created session must resolve the group's variant +
    // scheduled_time (not variant_id 0 / '') so getNext — which surfaces this very
    // session (P0 while notified today, P1 after the snooze elapses) and reads
    // variant_id/scheduled_time straight off it — renders the real workout instead
    // of "Unknown" variant / 0 exercises / no time.
    it('resolves the group variant so getNext shows the real workout, not "Unknown"', async () => {
        const records = fakeRecords({
            workoutgroup: [{ recordId: 'wg-6', deleted: false, id: WGROUP, name: 'Push Day', scheduled_time: '18:00', is_rotating: false }],
            workoutvariant: [{ recordId: 'wv-11', deleted: false, id: 11, group_id: WGROUP, name: 'Variant A' }],
            workoutexercise: [{ recordId: 'we-21', deleted: false, id: 21, variant_id: 11, exercise_name: 'Bench', order_index: 0, target_sets: 3, target_reps_min: 8 }],
        });
        // now() pinned to noon UTC on WDATE so the drain-created session is "today"
        // and getNext surfaces it via PRIORITY 0 (still notified) → buildSessionResponse.
        const nowMs = Date.UTC(2026, 6, 20, 12, 0, 0);
        const workout = createWorkoutDomain({ records, now: () => nowMs, timeZone: 'UTC' });
        await applyWorkoutSessionAction(
            { ...snooze1hEvent, at_unix: nowMs / 1000 },
            { workout, editReply: vi.fn() },
        );

        const s = (await records.list('workoutsession')).find((r) => r.recordId === WRECORD);
        expect(s.variant_id).toBe(11);
        expect(s.scheduled_time).toBe('18:00');

        const next = await workout.getNext();
        expect(next.variant_name).toBe('Variant A');
        expect(next.exercises_count).toBe(1);
        expect(next.session.scheduled_time).toBe('18:00');
    });

    // Regression: the created session's scheduled_date must carry the local offset
    // (like every other materializer) so new Date(scheduled_date) doesn't shift the
    // day backward in negative-offset zones and break is_today / sorting.
    it('stamps scheduled_date with the local offset, not a bare date', async () => {
        const records = fakeRecords();
        const workout = createWorkoutDomain({ records, now: () => WTAP_MS, timeZone: 'America/New_York' });
        await applyWorkoutSessionAction(snooze1hEvent, { workout, editReply: vi.fn() });
        const s = (await records.list('workoutsession')).find((r) => r.recordId === WRECORD);
        expect(s.scheduled_date).toBe('2026-07-20T00:00:00-04:00');
        expect(s.scheduled_date.split('T')[0]).toBe(WDATE);
    });
});

describe('inbox-apply.js — a Telegram BP/weight reminder Snooze/Skip tap', () => {
    const MTAP_UNIX = 1784592000; // 2026-07-20T16:00:00Z
    const MTAP_MS = MTAP_UNIX * 1000;
    // The Telegram measure button is "Snooze 1h", so the drain mutes for 1h —
    // deliberately shorter than the in-app Snooze button's default 2h.
    const MEASURE_SNOOZE_MS = 60 * 60 * 1000;

    function remindersFor(records) {
        return createRemindersDomain({ records, now: () => MTAP_MS });
    }

    it('bp snooze sets snoozed_until pinned to the tap time', async () => {
        const records = fakeRecords();
        const event = { kind: MEASURE_REMINDER_ACTION, measure: 'bp', action: 'snooze', at_unix: MTAP_UNIX, message_id: 700 };
        await applyMeasureReminderAction(event, { reminders: remindersFor(records), editReply: vi.fn() });
        const status = await remindersFor(records).getBPStatus();
        expect(status.snoozed_until).toBe(MTAP_MS + MEASURE_SNOOZE_MS);
        expect(status.dont_remind_until).toBe(0);
    });

    // bd med-inf4.21: a Skip mutes the slot its tap falls in until slot + 12 h
    // (skipMeasureSlot, the phone Skip's rule), never tap + 24 h, so tomorrow's
    // reminder stays. Reminder hour 20 in Berlin (UTC+2 in July): 2026-07-20
    // 20:00 local = 18:00Z.
    const TZ = 'Europe/Berlin';
    const H = 60 * 60 * 1000;
    const SLOT_MS = Date.UTC(2026, 6, 20, 18); // today 20:00 local
    const TOMORROW_UNIX = (SLOT_MS + 24 * H) / 1000;
    // The sealed event an OLDER relay hands the drain for a tap on a BP / weight
    // reminder's Skip button (internal/cloudserver/telegram.go
    // measureReminderEvent before bd med-inf4.23): kind, measure, action,
    // at_unix, message_id — no slot_unix.
    const skipAt = (measure, atMs) => ({ kind: MEASURE_REMINDER_ACTION, measure, action: 'skip', at_unix: atMs / 1000, message_id: 701 });
    async function enabled(records, kind) {
        const r = remindersFor(records);
        await (kind === 'bp' ? r.setBPEnabled(true, 20) : r.setWeightEnabled(true, 20));
    }
    const domainAt = (records, atMs) => createRemindersDomain({ records, now: () => atMs });
    const HORIZON_IN = { medications: [], intakes: [], bps: [], weights: [], timeZone: TZ };

    for (const [measure, kind, prefix] of [['bp', 'bp', 'bp'], ['weight', 'weight', 'wt']]) {
        it(`${measure} skip at 20:05 keeps tomorrow's 20:00 entry and drops tonight's 22:00 repeat`, async () => {
            const records = fakeRecords();
            await enabled(records, kind);
            const tapMs = SLOT_MS + 5 * 60 * 1000;
            await applyMeasureReminderAction(skipAt(measure, tapMs), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
            const r = domainAt(records, tapMs);
            const status = await (kind === 'bp' ? r.getBPStatus() : r.getWeightStatus());
            expect(status.dont_remind_until).toBe(SLOT_MS + 12 * H);
            expect(status.dont_remind_until).not.toBe(tapMs + DONT_BUG_MS);
            const entries = await r.buildHorizon(HORIZON_IN);
            expect(entries.filter((e) => e.kind === kind).map((e) => e.fireAtUnix)).toContain(TOMORROW_UNIX);
            const { repeats, openTags } = await r.buildRepeats(HORIZON_IN);
            expect(repeats.filter((e) => e.kind === kind).map((e) => e.fireAtUnix)).not.toContain((SLOT_MS + 2 * H) / 1000);
            expect(openTags).not.toContain(`${prefix}:${SLOT_MS / 1000}`);
        });
    }

    it('a skip tapped the next morning on the old message leaves that evening\'s 20:00 entry', async () => {
        const records = fakeRecords();
        await enabled(records, 'bp');
        const tapMs = SLOT_MS + 12 * H; // 08:00 local next day
        await applyMeasureReminderAction(skipAt('bp', tapMs), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
        const entries = await domainAt(records, tapMs).buildHorizon(HORIZON_IN);
        expect(entries.filter((e) => e.kind === 'bp').map((e) => e.fireAtUnix)).toContain(TOMORROW_UNIX);
    });

    it('replaying a skip writes the same dont_remind_until', async () => {
        const records = fakeRecords();
        await enabled(records, 'bp');
        const tapMs = SLOT_MS + 30 * 60 * 1000;
        const drain = () => applyMeasureReminderAction(skipAt('bp', tapMs), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
        await drain();
        const first = await domainAt(records, tapMs).getBPStatus();
        await drain();
        expect(await domainAt(records, tapMs).getBPStatus()).toEqual(first);
        expect(first.dont_remind_until).toBe(SLOT_MS + 12 * H);
    });

    // bd med-inf4.23: the current relay seals the tapped button's slot too —
    // measureReminderEvent JSON {"kind","measure","action","at_unix",
    // "message_id","slot_unix"}, slot_unix being the <slotUnix> stem of the
    // "bp:<slotUnix>:skip" callback_data (tgclient.ParseMeasureCallback).
    const skipSlot = (measure, atMs, slotUnix) => ({ ...skipAt(measure, atMs), slot_unix: slotUnix });
    const YESTERDAY_SLOT_MS = SLOT_MS - 24 * H;

    it('a skip on yesterday\'s message after today\'s reminder fired leaves today alone', async () => {
        const records = fakeRecords();
        await enabled(records, 'bp');
        const tapMs = SLOT_MS + 5 * 60 * 1000;
        await applyMeasureReminderAction(skipSlot('bp', tapMs, YESTERDAY_SLOT_MS / 1000), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
        const r = domainAt(records, tapMs);
        const status = await r.getBPStatus();
        expect(status.dont_remind_until).toBe(YESTERDAY_SLOT_MS + 12 * H);
        expect(status.dont_remind_until).toBeLessThanOrEqual(tapMs);
        const { repeats, openTags } = await r.buildRepeats(HORIZON_IN);
        expect(repeats.filter((e) => e.kind === 'bp').map((e) => e.fireAtUnix)).toContain((SLOT_MS + 2 * H) / 1000);
        expect(openTags).toContain(`bp:${SLOT_MS / 1000}`);
    });

    it('hour moved 20 → 22: a skip on the 20:00 message keeps today\'s 22:00 quiet', async () => {
        const records = fakeRecords();
        await enabled(records, 'bp');
        const tapMs = SLOT_MS + 5 * 60 * 1000;
        await domainAt(records, tapMs).setBPEnabled(true, 22);
        await applyMeasureReminderAction(skipSlot('bp', tapMs, SLOT_MS / 1000), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
        const r = domainAt(records, tapMs);
        expect((await r.getBPStatus()).dont_remind_until).toBe(SLOT_MS + 12 * H);
        const entries = await r.buildHorizon(HORIZON_IN);
        expect(entries.filter((e) => e.kind === 'bp').map((e) => e.fireAtUnix)).not.toContain((SLOT_MS + 2 * H) / 1000);
    });

    // An out-of-bound or malformed slot_unix falls back to the tap-time
    // derivation (today 20:00 → SLOT_MS + 12 h); it never refuses the event.
    for (const [label, slotUnix] of [
        ['ahead of the tap', (SLOT_MS + 2 * H) / 1000],
        ['not an integer', YESTERDAY_SLOT_MS / 1000 + 0.5],
        ['a string', String(YESTERDAY_SLOT_MS / 1000)],
        ['zero', 0],
        ['negative', -1],
    ]) {
        it(`a slot_unix ${label} falls back to the tap-time slot`, async () => {
            const records = fakeRecords();
            await enabled(records, 'bp');
            const tapMs = SLOT_MS + 5 * 60 * 1000;
            await applyMeasureReminderAction(skipSlot('bp', tapMs, slotUnix), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
            expect((await domainAt(records, tapMs).getBPStatus()).dont_remind_until).toBe(SLOT_MS + 12 * H);
        });
    }

    it('replaying a skip with slot_unix writes the same dont_remind_until', async () => {
        const records = fakeRecords();
        await enabled(records, 'weight');
        const tapMs = SLOT_MS + 5 * 60 * 1000;
        const drain = () => applyMeasureReminderAction(skipSlot('weight', tapMs, YESTERDAY_SLOT_MS / 1000), { reminders: domainAt(records, tapMs), timeZone: TZ, editReply: vi.fn() });
        await drain();
        const first = await domainAt(records, tapMs).getWeightStatus();
        await drain();
        expect(await domainAt(records, tapMs).getWeightStatus()).toEqual(first);
        expect(first.dont_remind_until).toBe(YESTERDAY_SLOT_MS + 12 * H);
    });

    it('routes a skip through createInboxApplier in the account zone', async () => {
        // The pinned settings.timezone (domain/settings.js getGeneral), the zone
        // the horizon lays the slots out in.
        const records = fakeRecords({ settings: [{ recordId: 'settings', deleted: false, timezone: TZ }] });
        await enabled(records, 'bp');
        const tapMs = SLOT_MS + 5 * 60 * 1000;
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => tapMs, editReply: vi.fn() });
        await apply(skipAt('bp', tapMs));
        expect((await domainAt(records, tapMs).getBPStatus()).dont_remind_until).toBe(SLOT_MS + 12 * H);
    });

    it('is idempotent on redelivery — the pinned tap time yields the same mute instant', async () => {
        const records = fakeRecords();
        const event = { kind: MEASURE_REMINDER_ACTION, measure: 'bp', action: 'snooze', at_unix: MTAP_UNIX, message_id: 702 };
        await applyMeasureReminderAction(event, { reminders: remindersFor(records), editReply: vi.fn() });
        await applyMeasureReminderAction(event, { reminders: remindersFor(records), editReply: vi.fn() });
        const status = await remindersFor(records).getBPStatus();
        expect(status.snoozed_until).toBe(MTAP_MS + MEASURE_SNOOZE_MS);
    });

    it('edits the Telegram reply via the tap message id', async () => {
        const records = fakeRecords();
        const editReply = vi.fn(async () => {});
        const event = { kind: MEASURE_REMINDER_ACTION, measure: 'bp', action: 'snooze', at_unix: MTAP_UNIX, message_id: 700 };
        await applyMeasureReminderAction(event, { reminders: remindersFor(records), editReply });
        expect(editReply).toHaveBeenCalledWith(700, expect.stringMatching(/Snoozed/));
    });

    it('routes through createInboxApplier by event kind', async () => {
        const records = fakeRecords();
        const apply = createInboxApplier({ accountId: 'a' }, { records, now: () => MTAP_MS, editReply: vi.fn() });
        await apply({ kind: MEASURE_REMINDER_ACTION, measure: 'weight', action: 'snooze', at_unix: MTAP_UNIX, message_id: 703 });
        const status = await remindersFor(records).getWeightStatus();
        expect(status.snoozed_until).toBe(MTAP_MS + MEASURE_SNOOZE_MS);
    });
});

// bd med-x7x2 — the residual race after the horizon fix: a "Time to take" push
// was already in flight when the user deleted that dose. The tap must stay a
// clean no-op — no row minted over the tombstone, no "Confirmed N" receipt.
describe('inbox-apply.js — a tap on a deleted dose slot', () => {
    it('creates nothing over the tombstone and reports no confirmation', async () => {
        const records = fakeRecords({
            medication: [
                { recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["00:00"]}', inventory_count: 30 },
            ],
            // The tombstone deleteFutureIntakes left before bd med-kjl9: recordId + deleted,
            // no body (sync.js records.del).
            intake: [{ recordId: `intake-med-a-${SLOT_UNIX}`, deleted: true }],
        });
        const now = () => DRAIN_MS;
        const editReply = vi.fn(async () => {});
        await applyIntakeSlotAction(
            { ...medsNamed(confirmEvent, ['med-a']), message_id: 77 },
            { intake: domainFor(records, now), records, now, editReply },
        );

        // The slot is still a tombstone — the projection lists nothing there,
        // so the tap minted nothing.
        expect(await records.listRaw('intake')).toEqual([
            { recordId: `intake-med-a-${SLOT_UNIX}`, deleted: true },
        ]);
        expect((await records.list('intake')).filter((i) => !i.deleted)).toHaveLength(0);
        // Never "✅ Confirmed …" — and never the relay's static waiting
        // text left standing either (bd med-944k): it says nothing was due.
        expect(editReply).toHaveBeenCalledTimes(1);
        expect(editReply).toHaveBeenCalledWith(77, 'ℹ️ Nothing was due — no medications to confirm.');

        // Generic verbosity too (Argus 6065): a no-op never reads "✅ Recorded.".
        const generic = vi.fn(async () => {});
        await applyIntakeSlotAction(
            { ...medsNamed(confirmEvent, ['med-a']), message_id: 78 },
            { intake: domainFor(records, now), records, now, editReply: generic, verbosity: 'generic' },
        );
        expect(generic).toHaveBeenCalledWith(78, 'ℹ️ Nothing was due — no medications to confirm.');
        // Nothing was taken, so nothing came off the shelf.
        expect((await records.list('medication'))[0].inventory_count).toBe(30);
    });
});

// bd med-wi09.4 (Argus 5031, Archie 5034) — lineage resolved at the root, no
// read pad: a cancelled dose whose canonical lies outside the read is hidden
// (it belongs to the canonical's read, when some read lists it: at or after the
// cut, or stored); a canonical no read lists leaves it standing in (Archie 5078).
describe('inbox-apply.js — taps on lineage-cancelled slots', () => {
    const DAILY = '{"type":"daily","times":["00:00"]}';
    const sec = (s) => Date.parse(s) / 1000;
    const iso = (s) => new Date(s * 1000).toISOString();
    const id = (s) => `intake-med-a-${s}`;
    const pending = (s) => ({ recordId: id(s), deleted: false, medication_id: 'med-a', scheduled_at: iso(s), status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' });
    const edit = (n, fromS, replacement) => ({
        recordId: `medsched-med-a-${n}`, clientTs: 1, deleted: false, medication_id: 'med-a', schedule: DAILY, tz_shift_policy: 'flexible', from: iso(fromS),
        boundary: [{ medId: 'med-a', kept: [], cancelled: Object.keys(replacement), replacement }],
    });
    const med = { recordId: 'med-a', deleted: false, name: 'A', schedule: DAILY, inventory_count: 30 };

    // A daily 00:00 dose moved UTC+14 → UTC−12 (A → B, +26h), then 00:00 →
    // 23:00 before B (B → C, +23h): A → C is 49h, old-client rows stored pre-cut.
    const A = sec('2026-06-30T10:00:00Z');
    const B = sec('2026-07-01T12:00:00Z');
    const C = sec('2026-07-02T11:00:00Z');
    const chain = () => fakeRecords({
        medication: [med],
        intake: [pending(A), pending(B), pending(C)],
        medsched: [edit(1, A - 3600, { [id(A)]: id(B) }), edit(2, A + 3600, { [id(B)]: id(C) })],
        ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(C + 2 * 86400) }],
    });
    const chainNow = () => (C + 86400) * 1000;

    it('a chained replacement 49h away hides the cancelled slot at its instant; the canonical is listed', async () => {
        const records = chain();
        const intake = domainFor(records, chainNow);
        expect(await dosesAtInstant(intake, A * 1000)).toEqual([]);
        expect(await dosesAtInstant(intake, B * 1000)).toEqual([]);
        expect((await dosesAtInstant(intake, C * 1000)).map((r) => r.occId)).toEqual([id(C)]);
        // getIntake(A) resolves nothing: no action reaches the cancelled row.
        await expect(intake.confirm(id(A), A * 1000)).rejects.toMatchObject({ code: 'not_pending' });
        expect((await records.list('intake')).every((i) => i.status === 'PENDING')).toBe(true);
    });

    // bd med-0499: the dose was moved and is already settled at its other time.
    it.each([['TAKEN', 'detailed'], ['SKIPPED', 'generic']])('a tap on a moved dose already settled at its new time (%s, %s) adds nothing and asks for nothing', async (status, verbosity) => {
        const records = chain();
        await records.put('intake', { ...pending(C), status, taken_at: status === 'TAKEN' ? iso(C) : null });
        const before = JSON.stringify(await records.list('intake'));
        const editReply = vi.fn(async () => {});
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction(
            { kind: INTAKE_SLOT_ACTION, slot_unix: A, action: 'confirm', at_unix: A + 60, medication_ids: ['med-a'], message_id: 1 },
            { intake: domainFor(records, chainNow), records, now: chainNow, editReply, onOutOfDate, verbosity },
        );
        expect(editReply).toHaveBeenLastCalledWith(1, 'ℹ️ Nothing added: this dose is already marked in the app.');
        expect(onOutOfDate).not.toHaveBeenCalled();
        expect(JSON.stringify(await records.list('intake'))).toBe(before);
    });

    // bd med-0499: one reminder, several doses, every mix of results. saved: open
    // at the slot; taken: already taken there; moved: settled at its new time;
    // skipped: skipped in the app; stale: changed there after the tap; unwritten: no
    // write landed; gone: not in the schedule any more.
    const SAVED = '✅ Confirmed 1 medication.';
    const TAKEN = '✅ Already taken: 1 medication.';
    const MOVED = 'ℹ️ 1 medication was already marked in the app.';
    const GONE = `⚠️ 1 medication not recorded. ${NO_MATCH}`;
    const SKIPPED = '⚠️ Not recorded: 1 medication marked skipped in the app.';
    const STALE = '⚠️ Not recorded: 1 medication changed in the app after this tap.';
    const ONE_MARKED = 'ℹ️ Nothing added: this dose is already marked in the app.';
    const ALL_MARKED = 'ℹ️ Nothing added. These doses are already marked in the app.';
    const REST = 'ℹ️ The rest was already marked in the app.';
    const SOME = 'ℹ️ Some doses were already marked in the app.';
    const REST_GONE = '⚠️ The rest was not recorded. This reminder no longer matches your schedule. Check your log in the app.';
    const G_SKIPPED = '⚠️ Not recorded: marked skipped in the app.';
    const PARTLY_GONE = '⚠️ Only part of your response was recorded. Your schedule has changed. Check your log in the app.';
    const PARTLY_APP = '⚠️ Only part of your response was recorded. Some doses were skipped or changed in the app. Check your log in the app.';
    const PARTLY_BOTH = '⚠️ Only part of your response was recorded. Your schedule has changed. Some doses were skipped or changed in the app. Check your log in the app.';
    it.each([
        ['saved', [SAVED], ['✅ Recorded.']],
        ['moved', [ONE_MARKED], [ONE_MARKED]],
        ['moved moved2', [ALL_MARKED], [ALL_MARKED]],
        ['taken moved', [ALL_MARKED], [ALL_MARKED]],
        ['taken', [TAKEN], ['✅ Already recorded.']],
        ['gone', [`⚠️ Not recorded. ${NO_MATCH}`], [`⚠️ Not recorded. ${NO_MATCH}`]],
        ['saved moved', [SAVED, MOVED], ['✅ Recorded.', REST]],
        ['saved moved moved2', [SAVED, 'ℹ️ 2 medications were already marked in the app.'], ['✅ Recorded.', REST]],
        ['saved taken', [SAVED, TAKEN], ['✅ Recorded.', REST]],
        ['saved taken moved', [SAVED, TAKEN, MOVED], ['✅ Recorded.', REST]],
        ['saved gone', [SAVED, GONE], [PARTLY_GONE]],
        ['saved moved gone', [SAVED, MOVED, GONE], [PARTLY_GONE]],
        ['saved taken gone', [SAVED, TAKEN, GONE], [PARTLY_GONE]],
        ['saved skipped', [SAVED, SKIPPED], [PARTLY_APP]],
        ['saved stale', [SAVED, STALE], [PARTLY_APP]],
        ['saved moved skipped', [SAVED, MOVED, SKIPPED], [PARTLY_APP]],
        ['saved skipped gone', [SAVED, SKIPPED, GONE], [PARTLY_BOTH]],
        ['saved unwritten', [SAVED, '⚠️ Not recorded — open the app to mark it taken.'], ['⚠️ Only part of your response was recorded. Check your log in the app.']],
        ['moved gone', [MOVED, GONE], [SOME, REST_GONE]],
        ['taken gone', [TAKEN, GONE], [SOME, REST_GONE]],
        ['taken skipped', [TAKEN, SKIPPED], [SOME, G_SKIPPED]],
        ['moved skipped gone', [MOVED, SKIPPED, GONE], [SOME, G_SKIPPED, `⚠️ Not recorded. ${NO_MATCH}`]],
    ])('one reminder with different results: %s', async (mix, detailed, generic) => {
        for (const [verbosity, lines] of [['detailed', detailed], ['generic', generic]]) {
            const names = mix.split(' ');
            const at = (name, s, over) => ({ ...pending(s), recordId: `intake-${name}-${s}`, medication_id: name, ...over });
            const move = (name) => ({ ...edit(1, A - 3600, {}), recordId: `medsched-${name}-1`, medication_id: name, boundary: [{ medId: name, kept: [], cancelled: [`intake-${name}-${A}`], replacement: { [`intake-${name}-${A}`]: `intake-${name}-${B}` } }] });
            const moved = names.filter((n) => n.startsWith('moved'));
            const records = fakeRecords({
                medication: names.filter((n) => n !== 'gone').map((n) => ({ ...med, recordId: n })),
                intake: [
                    at('saved', A), at('taken', A, { status: 'TAKEN', taken_at: iso(A) }), at('skipped', A, { status: 'SKIPPED' }),
                    at('stale', A, { status: 'UNTAKEN', acted_at: iso(A + 120), rev: 2 }), at('unwritten', A),
                    ...moved.map((n) => at(n, B, { status: 'TAKEN', taken_at: iso(B) })),
                ].filter((i) => names.includes(i.medication_id)),
                medsched: moved.map(move),
                ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(C + 2 * 86400) }],
            });
            const editReply = vi.fn(async () => {});
            const onOutOfDate = vi.fn();
            const intake = domainFor(records, chainNow);
            const confirm = async (occId, atMs) => (occId.includes('unwritten') ? undefined : intake.confirm(occId, atMs));
            await applyIntakeSlotAction(
                { kind: INTAKE_SLOT_ACTION, slot_unix: A, action: 'confirm', at_unix: A + 60, medication_ids: names, message_id: 5 },
                { intake: { ...intake, confirm }, records, now: chainNow, editReply, onOutOfDate, verbosity },
            );
            expect(editReply.mock.calls).toEqual([[5, lines.join('\n')]]);
            expect((await records.list('intake')).filter((i) => i.taken_at === iso(A + 60)).map((i) => i.medication_id)).toEqual(names.filter((n) => n === 'saved'));
            expect(onOutOfDate.mock.calls).toEqual(names.includes('gone') ? [[{ medId: 'gone', scheduled: iso(A), count: 1 }]] : []);
        }
    });

    it('a tap on the chain-cancelled slot writes nothing and is out of date', async () => {
        const records = chain();
        const onOutOfDate = vi.fn();
        await applyIntakeSlotAction(
            { kind: INTAKE_SLOT_ACTION, slot_unix: A, action: 'confirm', at_unix: A + 60, medication_ids: ['med-a'] },
            { intake: domainFor(records, chainNow), records, now: chainNow, onOutOfDate },
        );

        expect((await records.list('intake')).every((i) => i.status === 'PENDING')).toBe(true);
        expect((await records.list('medication'))[0].inventory_count).toBe(30);
        expect(onOutOfDate).toHaveBeenCalledWith({ medId: 'med-a', scheduled: iso(A), count: 1 });
    });

    // A switch before the cut: the same-day replacement was never regenerated,
    // so the stored cancelled row is the dose — the day lists it, and an
    // action on it (the timeline's Take) still lands.
    it('a pre-cut stored dose whose same-day canonical never regenerated still stands in', async () => {
        const a = sec('2026-06-30T08:00:00Z');
        const k = sec('2026-06-30T20:00:00Z');
        const records = fakeRecords({
            medication: [med],
            intake: [pending(a)],
            medsched: [edit(1, a - 3600, { [id(a)]: id(k) })],
            ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(a + 3 * 86400) }],
        });
        const now = () => (a + 2 * 86400) * 1000;
        const intake = domainFor(records, now);
        const day = Date.parse('2026-06-30T00:00:00Z');
        expect((await intake.occurrences({ fromMs: day, toMs: day + 86400000 - 1 })).map((r) => r.occId)).toEqual([id(a)]);

        await intake.confirm(id(a), a * 1000);
        expect((await records.list('intake'))[0].status).toBe('TAKEN');
    });

    // Archie 5078: a daily 23:00 dose, UTC → UTC−2 switched before the cut,
    // nothing regenerated. The 07-01 dose's canonical (01:00 UTC on 07-02) is
    // before the cut and never stored, so no read lists it: the stored dose
    // stays in its own day cell and confirm() works on it.
    it('a pre-cut stand-in whose canonical is on the neighbouring day stays in its day cell', async () => {
        const m = { recordId: 1, name: 'Met', dosage: '1', schedule: '{"type":"daily","times":["23:00"]}', created_at: '2026-01-01T00:00:00Z', deleted: false };
        const switchAt = Date.parse('2026-06-30T20:00:00Z');
        const bnd = boundary({ oldGen: { timeZone: 'UTC', medications: [m] }, newGen: { timeZone: 'Etc/GMT+2', medications: [m] }, switchAt });
        const c = `intake-1-${Date.parse('2026-07-01T23:00:00Z') / 1000}`;
        const records = fakeRecords({
            ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: '2026-07-05T00:00:00Z' }],
            medication: [m],
            tztransition: [{ recordId: 't1', deleted: false, switch_at: new Date(switchAt).toISOString(), old_tz: 'UTC', new_tz: 'Etc/GMT+2', boundary: bnd }],
            intake: [{ recordId: c, deleted: false, medication_id: 1, scheduled_at: '2026-07-01T23:00:00.000Z', status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' }],
        });
        const now = () => Date.parse('2026-07-10T12:00:00Z');
        const intake = domainFor(records, now);
        const day = Date.parse('2026-07-01T00:00:00Z');
        expect((await intake.occurrences({ fromMs: day, toMs: day + 86400000 - 1 })).map((r) => r.occId)).toEqual([c]);

        await intake.confirm(c);
        expect((await records.list('intake'))[0].status).toBe('TAKEN');
    });

    // Argus 5086: the same switch with the cut at 01:30 UTC on 07-02. The
    // canonical (01:00 UTC on 07-02) is before the cut instant but after the
    // regeneration start (local midnight of the cut day), so it IS listed:
    // the stored dose is cancelled into it in every read, counted once.
    it('on the cut day, a canonical regenerated before the cut instant hides its cancelled dose in every read', async () => {
        const m = { recordId: 1, name: 'Met', dosage: '1', schedule: '{"type":"daily","times":["23:00"]}', created_at: '2026-01-01T00:00:00Z', deleted: false };
        const switchAt = Date.parse('2026-06-30T20:00:00Z');
        const bnd = boundary({ oldGen: { timeZone: 'UTC', medications: [m] }, newGen: { timeZone: 'Etc/GMT+2', medications: [m] }, switchAt });
        const c = `intake-1-${Date.parse('2026-07-01T23:00:00Z') / 1000}`;
        const k = `intake-1-${Date.parse('2026-07-02T01:00:00Z') / 1000}`;
        const records = fakeRecords({
            ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: '2026-07-02T01:30:00Z' }],
            medication: [m],
            tztransition: [{ recordId: 't1', deleted: false, switch_at: new Date(switchAt).toISOString(), old_tz: 'UTC', new_tz: 'Etc/GMT+2', boundary: bnd }],
            intake: [{ recordId: c, deleted: false, medication_id: 1, scheduled_at: '2026-07-01T23:00:00.000Z', status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' }],
        });
        const now = () => Date.parse('2026-07-10T12:00:00Z');
        const intake = domainFor(records, now);
        const dayRead = async (iso) => (await intake.occurrences({ fromMs: Date.parse(iso), toMs: Date.parse(iso) + 86400000 - 1 })).map((r) => r.occId);
        expect(await dayRead('2026-07-01T00:00:00Z')).toEqual([]);
        expect(await dayRead('2026-07-02T00:00:00Z')).toEqual([k]);
        const wide = (await intake.occurrences({ fromMs: Date.parse('2026-06-30T00:00:00Z'), toMs: Date.parse('2026-07-02T23:59:59Z') })).map((r) => r.occId);
        expect(wide).toEqual([k]);
        expect(await dosesAtInstant(intake, Date.parse('2026-07-01T23:00:00Z'))).toEqual([]);
        // The logical dose is K: acting on it writes at K's id.
        await intake.confirm(k);
        expect((await records.list('intake')).find((i) => i.recordId === k).status).toBe('TAKEN');
    });

    // Argus 5057: an imported tz_step row keys `intake-<m>-<s>-tz_step`, while
    // lineage keys are bare slot ids — the resolver looks its canonical up by
    // (med, second), so the stand-in stays actionable under its own id.
    it('an imported -tz_step stand-in is listed and actionable under its own id', async () => {
        const a = sec('2026-06-30T08:00:00Z');
        const k = sec('2026-06-30T20:00:00Z');
        const stepId = `${id(a)}-tz_step`;
        const records = fakeRecords({
            medication: [med],
            intake: [{ ...pending(a), recordId: stepId, source: 'tz_step' }],
            medsched: [edit(1, a - 3600, { [id(a)]: id(k) })],
            ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(a + 3 * 86400) }],
        });
        const now = () => (a + 2 * 86400) * 1000;
        const intake = domainFor(records, now);
        const day = Date.parse('2026-06-30T00:00:00Z');
        expect((await intake.occurrences({ fromMs: day, toMs: day + 86400000 - 1 })).map((r) => r.occId)).toEqual([stepId]);

        await intake.confirm(stepId, a * 1000);
        expect((await records.list('intake'))[0]).toMatchObject({ recordId: stepId, status: 'TAKEN' });
    });
});

// bd med-inf4.5 — a Take / Snooze 30 min pressed on a phone notification is
// queued by the shell and replayed by the unlocked page through the same
// applyIntakeSlotAction a Telegram tap uses.
describe('inbox-apply.js — a phone notification Take / Snooze, replayed by the page', () => {
    const MIN = 60;
    const press = (over = {}) => ({ id: 'p1', action: 'take', slotUnix: SLOT_UNIX, medIds: ['med-a', 'med-b'], atUnix: TAP_UNIX, ...over });
    // Mirrors the shell impl's actions() / ackActions(ids)
    // (web/static/js/native/local-notifications.js:77-78, bridge contract v1 in
    // bd med-inf4): the queue for the open vault; an ack removes those ids.
    // keepOnAck: an ack the shell lost, so the next drain sees the press again.
    const shell = (queue, { keepOnAck = false } = {}) => {
        let q = [...queue];
        return {
            actions: vi.fn(async () => q.map((a) => ({ ...a }))),
            ackActions: vi.fn(async (ids) => { if (!keepOnAck) q = q.filter((a) => !ids.includes(a.id)); }),
        };
    };
    const intakeOf = async (records, id) => (await records.listRaw('intake')).find((i) => i.recordId === id);
    const hhmm = (unix) => { const d = new Date(unix * 1000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    let toast;
    let tlAct;
    beforeEach(() => {
        // Mirror the page globals the receipt uses: safeToast(msg, type, opts)
        // (core/utils.js → SyncManager.showToast, web/static/js/sync.js:234)
        // and the timeline's write meds.js _tlAct(action, batches) (:774).
        toast = vi.fn();
        tlAct = vi.fn(async () => []);
        globalThis.safeToast = toast;
        globalThis._tlAct = tlAct;
    });
    afterEach(() => {
        delete globalThis.safeToast;
        delete globalThis._tlAct;
        delete globalThis.queueMedsReminderOutOfDate;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('a take for A and B drained 3 h later lands at the press time, once, with one receipt and an Undo', async () => {
        const records = fakeRecords(seed());
        const now = () => (TAP_UNIX + 3 * 3600) * 1000;
        const local = shell([press()], { keepOnAck: true });
        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now });

        for (const med of ['med-a', 'med-b']) {
            const row = await intakeOf(records, `intake-${med}-${SLOT_UNIX}`);
            expect(row.status).toBe('TAKEN');
            expect(Date.parse(row.taken_at)).toBe(TAP_UNIX * 1000);
        }
        const meds = await records.list('medication');
        expect(meds.map((m) => m.inventory_count)).toEqual([29, 19]);
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);
        expect(toast).toHaveBeenCalledTimes(1);
        const [title, type, opts] = toast.mock.calls[0];
        expect([title, type, opts.detail]).toEqual(['2 doses taken', 'success', `From the notification · ${hhmm(TAP_UNIX)}`]);
        opts.action.onClick();
        expect(tlAct).toHaveBeenCalledWith('undo', [{ occIds: [`intake-med-a-${SLOT_UNIX}`, `intake-med-b-${SLOT_UNIX}`] }]);

        // The ack was lost: the next drain replays it and changes nothing.
        const before = JSON.stringify(records.dump());
        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now });
        expect(JSON.stringify(records.dump())).toBe(before);
        expect(toast).toHaveBeenCalledTimes(1);
        expect(local.ackActions).toHaveBeenCalledTimes(2);
    });

    // bd med-3p2h.4, kit WD17: a Take that logged nothing is said in a dialog.
    describe('a Take that could not be logged (WD17)', () => {
        let confirm;
        beforeEach(() => {
            // Mirror safeConfirm(msg, callback, opts) (core/utils.js:215): it
            // renders and returns a pending promise; the callback gets true on
            // the confirm button. The landing is meds.js showMedsReminderOutOfDate
            // (:1205).
            confirm = vi.fn(() => new Promise(() => {}));
            Object.assign(globalThis, { safeConfirm: confirm, showMedsReminderOutOfDate: vi.fn(), queueMedsReminderOutOfDate: vi.fn() });
        });
        afterEach(() => {
            for (const k of ['safeConfirm', 'showMedsReminderOutOfDate', 'WGFirstRun']) delete globalThis[k];
        });
        const drain = (local, records, now = () => DRAIN_MS) => drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now });
        // The seed without med-b's row, med-b archived on another device.
        const archivedB = () => {
            const s = seed();
            s.medication[1] = { ...s.medication[1], archived: true };
            s.intake = s.intake.filter((i) => i.medication_id !== 'med-b');
            return s;
        };
        const at = hhmm(SLOT_UNIX);
        const sameDay = () => (TAP_UNIX + 60) * 1000; // any device zone: the press's own day

        it('archived since: nothing written, acked, the dialog with the press time; Open Meds lands on that dose', async () => {
            const records = fakeRecords(archivedB());
            const before = JSON.stringify(records.dump());
            const local = shell([press({ id: 'w1', medIds: ['med-b'] })], { keepOnAck: true });
            await drain(local, records, sameDay);
            expect(JSON.stringify(records.dump())).toBe(before);
            expect(local.ackActions).toHaveBeenCalledWith(['w1']);
            expect(toast).not.toHaveBeenCalled();
            expect(globalThis.queueMedsReminderOutOfDate).not.toHaveBeenCalled(); // no Telegram toast beside it
            const [body, onResult, opts] = confirm.mock.calls[0];
            expect(opts).toMatchObject({ title: `Take not logged for Metformin ${at}`, cancelLabel: 'Close', confirmLabel: 'Open Meds' });
            expect(body).toBe(`You pressed Take at ${hhmm(TAP_UNIX)}, but this dose is no longer in your schedule. Look in Meds first: if you took it and it is not marked taken, log it.`);
            onResult(false);
            expect(globalThis.showMedsReminderOutOfDate).not.toHaveBeenCalled();
            onResult(true);
            expect(globalThis.showMedsReminderOutOfDate).toHaveBeenCalledWith({
                medId: 'med-b', scheduled: SLOT_ISO, note: { lead: `Take not logged for Metformin ${at}.`, text: 'If the dose is not marked taken below, log it.' },
            });

            // The ack was lost: the next drain of this page stays quiet.
            await drain(local, records, sameDay);
            expect(confirm).toHaveBeenCalledTimes(1);
            expect(local.ackActions).toHaveBeenCalledTimes(2);
        });

        it('the dose moved to another time: the pressed time is reported, the new dose stays open', async () => {
            const records = fakeRecords({
                medication: [{ recordId: 'med-a', deleted: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["01:00"]}', inventory_count: 30, created_at: '2025-12-01T00:00:00Z' }],
                ledgercut: CUT_BEFORE_SLOT,
                settings: [{ recordId: 'settings', deleted: false, timezone: 'UTC' }],
                intake: [],
            });
            const before = JSON.stringify(records.dump().medication);
            const local = shell([press({ id: 'w2', medIds: ['med-a'] })]);
            await drain(local, records, sameDay);
            expect(await records.list('intake')).toEqual([]);
            expect(JSON.stringify(records.dump().medication)).toBe(before);
            expect(local.ackActions).toHaveBeenCalledWith(['w2']);
            expect(confirm.mock.calls[0][2].title).toBe(`Take not logged for Lisinopril ${at}`);
        });

        // The real domains write the lineage boundary: a schedule edit and an
        // approved time-zone plan, both on another device.
        const dailyMed = { recordId: 'med-a', deleted: false, archived: false, name: 'Lisinopril', schedule: '{"type":"daily","times":["00:00"]}', tz_shift_policy: 'strict', inventory_count: 30, created_at: '2025-12-01T00:00:00Z' };
        const scheduled = () => fakeRecords({ medication: [dailyMed], ledgercut: CUT_BEFORE_SLOT, settings: [{ recordId: 'settings', deleted: false, timezone: 'UTC' }], intake: [] });
        const moveTo = (records, unix, time) => createMedicationsDomain({ records, now: () => unix * 1000, timeZone: 'UTC' })
            .update('med-a', { ...dailyMed, schedule: JSON.stringify({ type: 'daily', times: [time] }) });
        const settle = async (records, id, action) => {
            const unix = Number(id.split('-').pop());
            if (action === 'delete') await records.put('intake', { recordId: id, deleted: true });
            else await domainFor(records, () => (unix + 60) * 1000).act({ occIds: [id], action });
        };
        const NEW_ID = `intake-med-a-${SLOT_UNIX + 3600}`;

        it.each(['take', 'skip', 'delete'])('the dose was moved and is settled at its new time (%s): silent, acked, nothing written', async (action) => {
            const records = scheduled();
            await moveTo(records, TAP_UNIX + 60, '01:00');
            await settle(records, NEW_ID, action);
            const before = JSON.stringify(records.dump());
            const local = shell([press({ id: `m-${action}`, medIds: ['med-a'] })]);
            await drain(local, records);
            expect(confirm).not.toHaveBeenCalled();
            expect(local.ackActions).toHaveBeenCalledWith([`m-${action}`]);
            expect(JSON.stringify(records.dump())).toBe(before);
        });

        it('the dose was moved and is still open at its new time: reported, the new dose untouched', async () => {
            const records = scheduled();
            await moveTo(records, TAP_UNIX + 60, '01:00');
            await drain(shell([press({ id: 'm-open', medIds: ['med-a'] })]), records);
            expect(confirm.mock.calls[0][2].title).toContain('Lisinopril');
            expect(await records.list('intake')).toEqual([]);
        });

        it.each([['take', 0], ['skip', 0], [null, 1]])('moved by an approved time-zone plan (its replacement: %s)', async (action, dialogs) => {
            const records = scheduled();
            const tz = createTzPlanDomain({ records, now: () => (SLOT_UNIX - 600) * 1000, timeZone: 'UTC' });
            expect((await tz.proposeTimezoneChange('Etc/GMT+3')).planCreated).toBe(true);
            await tz.approvePlan();
            const replacement = records.dump().tztransition[0].boundary[0].replacement[`intake-med-a-${SLOT_UNIX}`];
            expect(replacement).toMatch(/^intake-med-a-\d+$/);
            if (action) await settle(records, replacement, action);
            const before = JSON.stringify(records.dump());
            await drain(shell([press({ id: `tz-${action}`, medIds: ['med-a'] })]), records, () => (SLOT_UNIX + 86400) * 1000);
            expect(confirm).toHaveBeenCalledTimes(dialogs);
            expect(JSON.stringify(records.dump())).toBe(before);
        });

        it('a reported press whose ack was lost is never replayed, even when its dose is back in the schedule', async () => {
            const records = scheduled();
            const local = shell([press({ id: 'm-lost', medIds: ['med-a'] })], { keepOnAck: true });
            await moveTo(records, TAP_UNIX + 60, '01:00');
            await drain(local, records, () => (TAP_UNIX + 120) * 1000);
            expect(confirm).toHaveBeenCalledTimes(1);
            await domainFor(records, () => (TAP_UNIX + 180) * 1000).logPast('med-a', TAP_UNIX * 1000);
            await moveTo(records, TAP_UNIX + 240, '00:00');
            await drain(local, records, () => (TAP_UNIX + 300) * 1000);
            expect((await records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1);
            expect(local.ackActions).toHaveBeenCalledTimes(2);
            expect(confirm).toHaveBeenCalledTimes(1);
        });

        it('in a hidden page: not shown, the press stays queued; the drain after it is shown reports it', async () => {
            // Mirrors document.visibilityState, the one field the drain reads.
            vi.stubGlobal('document', { visibilityState: 'hidden' });
            const records = fakeRecords(archivedB());
            const local = shell([press({ id: 'h1', medIds: ['med-b'] })]);
            await drain(local, records);
            expect(confirm).not.toHaveBeenCalled();
            expect(local.ackActions).not.toHaveBeenCalled();
            vi.stubGlobal('document', { visibilityState: 'visible' });
            await drain(local, records);
            expect(confirm).toHaveBeenCalledTimes(1);
            expect(confirm.mock.calls[0][2].focusCancel).toBe(true); // Enter while typing must not open Meds
            expect(local.ackActions).toHaveBeenCalledWith(['h1']);
        });

        it('a newer in-app action won and the dose is still open: says so, with the same landing', async () => {
            const records = fakeRecords(seed());
            const id = `intake-med-a-${SLOT_UNIX}`;
            const inApp = domainFor(records, () => (TAP_UNIX + 30) * 1000);
            await inApp.act({ occIds: [id], action: 'take' });
            await inApp.act({ occIds: [id], action: 'undo' });
            const local = shell([press({ id: 'w3', medIds: ['med-a'] })]);
            await drain(local, records, sameDay);
            expect((await intakeOf(records, id)).status).toBe('UNTAKEN');
            expect(local.ackActions).toHaveBeenCalledWith(['w3']);
            expect(confirm.mock.calls[0][0]).toBe(`You pressed Take at ${hhmm(TAP_UNIX)}, but this dose was changed in the app after that and is still open. Look in Meds first: if you took it and it is not marked taken, log it.`);
            confirm.mock.calls[0][1](true);
            expect(globalThis.showMedsReminderOutOfDate).toHaveBeenCalledWith(expect.objectContaining({ medId: 'med-a', note: expect.objectContaining({ lead: `Take not logged for Lisinopril ${at}.` }) }));
        });

        it('a mixed press: taken now, already taken, skipped and deleted doses are in neither the count nor the list', async () => {
            const s = archivedB();
            const row = (med, over) => ({ recordId: `intake-${med}-${SLOT_UNIX}`, deleted: false, medication_id: med, scheduled_at: SLOT_ISO, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule', ...over });
            for (const [med, name] of [['med-t', 'Taken'], ['med-s', 'Skipped'], ['med-d', 'Deleted']]) s.medication.push({ recordId: med, deleted: false, name, schedule: '', inventory_count: 9 });
            s.medication.push({ recordId: 'med-c', deleted: false, name: 'Candecor', schedule: '', archived: true });
            s.intake.push(row('med-t', { status: 'TAKEN', taken_at: SLOT_ISO }), row('med-s', { status: 'SKIPPED' }), row('med-d', { deleted: true }));
            await drain(shell([press({ id: 'w4', medIds: ['med-a', 'med-t', 'med-b', 'med-s', 'med-d', 'med-c'] })]), fakeRecords(s), sameDay);
            expect(confirm).toHaveBeenCalledTimes(1);
            expect(confirm.mock.calls[0][2].title).toBe('Take not logged for 2 doses');
            expect(confirm.mock.calls[0][0]).toContain(`: Metformin ${at}, Candecor ${at}. Look in Meds first`);
            expect(toast.mock.calls.map((c) => c[0])).toEqual(['Lisinopril taken']);
        });

        it('silent: a dose already taken, skipped or deleted on its own, and any Snooze', async () => {
            for (const over of [{ status: 'TAKEN', taken_at: SLOT_ISO }, { status: 'SKIPPED' }, { deleted: true }]) {
                const s = seed();
                Object.assign(s.intake[0], over);
                const local = shell([press({ id: 'w5', medIds: ['med-a'] })]);
                await drain(local, fakeRecords(s));
                expect(local.ackActions).toHaveBeenCalledWith(['w5']);
            }
            await drain(shell([press({ id: 'w6', action: 'snooze', medIds: ['med-b'] })]), fakeRecords(archivedB()));
            await drain(shell([press({ id: 'w7' })]), fakeRecords(seed())); // lands whole
            expect(confirm).not.toHaveBeenCalled();
            expect(globalThis.queueMedsReminderOutOfDate).not.toHaveBeenCalled();
            expect(toast).toHaveBeenCalledTimes(1);
        });

        it('two failed presses in one drain: one dialog, both acked', async () => {
            const local = shell([press({ id: 'w8', medIds: ['med-b'] }), press({ id: 'w9', medIds: ['med-b'], slotUnix: SLOT_UNIX - 60, atUnix: TAP_UNIX + 60 })]);
            await drain(local, fakeRecords(archivedB()));
            expect(confirm).toHaveBeenCalledTimes(1);
            expect(confirm.mock.calls[0][2].title).toBe('Take not logged for 2 doses');
            expect(confirm.mock.calls[0][0]).toMatch(/^You pressed Take, but these doses are no longer in your schedule: /);
            expect(local.ackActions).toHaveBeenCalledWith(['w8', 'w9']);
        });

        it('under the first-run screen: not shown, the press stays queued; the next drain reports it', async () => {
            globalThis.WGFirstRun = { isActive: () => true }; // features/firstrun/index.js isActive()
            const records = fakeRecords(archivedB());
            const local = shell([press({ id: 'w10' })]);
            await drain(local, records);
            expect(confirm).not.toHaveBeenCalled();
            expect(local.ackActions).not.toHaveBeenCalled();
            expect(toast.mock.calls[0][0]).toBe('Lisinopril taken');

            globalThis.WGFirstRun = { isActive: () => false };
            await drain(local, records);
            expect(confirm).toHaveBeenCalledTimes(1);
            expect(confirm.mock.calls[0][2].title).toMatch(/^Take not logged for Metformin /);
            expect(local.ackActions).toHaveBeenCalledWith(['w10']);
            expect(toast).toHaveBeenCalledTimes(1);
        });

        it('copy: weekday off today, the date from 7 days on, at most 4 doses named, mixed reasons', () => {
            const now = new Date(2026, 11, 21, 9, 0).getTime(); // a Monday, local time
            const m = (name, day, over = {}) => ({ name, reason: 'unresolved', slotMs: new Date(2026, 11, day, 20, 0).getTime(), atMs: new Date(2026, 11, day, 20, 6).getTime(), ...over });
            expect(notLoggedCopy([m('Candecor', 20)], now)).toEqual({
                title: 'Take not logged for Candecor Sun 20:00',
                body: 'You pressed Take on Sun at 20:06, but this dose is no longer in your schedule. Look in Meds first: if you took it and it is not marked taken, log it.',
                note: { lead: 'Take not logged for Candecor Sun 20:00.', text: 'If the dose is not marked taken below, log it.' },
            });
            expect(notLoggedCopy([m('Candecor', 15)], now).title).toBe('Take not logged for Candecor Tue 20:00');
            expect(notLoggedCopy([m('Candecor', 14, { reason: 'open' })], now)).toMatchObject({
                title: 'Take not logged for Candecor 14 Dec 20:00',
                body: 'You pressed Take on 14 Dec at 20:06, but it could not be logged. Look in Meds first: if you took it and it is not marked taken, log it.',
            });
            expect(notLoggedCopy(['A', 'B', 'C', 'D', 'E', 'F'].map((n) => m(n, 21, n === 'F' ? { reason: 'stale' } : {})), now)).toEqual({
                title: 'Take not logged for 6 doses',
                body: 'You pressed Take at 20:06, but these doses could not be logged: A 20:00, B 20:00, C 20:00, D 20:00 and 2 more. Look in Meds first: if you took any that are not marked taken, log them.',
                note: { lead: 'Take not logged for 6 doses:', text: 'A 20:00, B 20:00, C 20:00, D 20:00 and 2 more. Log any you took that are not marked taken below.' },
            });
        });
    });

    it('a dose skipped in the app after the press stays skipped, with no receipt for it', async () => {
        const records = fakeRecords(seed());
        const id = `intake-med-a-${SLOT_UNIX}`;
        await domainFor(records, () => (TAP_UNIX + 5 * MIN) * 1000).act({ occIds: [id], action: 'skip' });
        await drainNotificationActions({ accountId: 'a' }, { local: shell([press({ medIds: ['med-a'] })]), records, relay: false, now: () => DRAIN_MS });

        expect((await intakeOf(records, id)).status).toBe('SKIPPED');
        expect(toast).not.toHaveBeenCalled();
    });

    it('a press stamped 2 h ahead is taken at the drain\'s now, and a later in-app undo is not stale', async () => {
        const records = fakeRecords(seed());
        const nowMs = DRAIN_MS;
        const id = `intake-med-a-${SLOT_UNIX}`;
        await drainNotificationActions({ accountId: 'a' }, {
            local: shell([press({ medIds: ['med-a'], atUnix: nowMs / 1000 + 2 * 3600 })]), records, relay: false, now: () => nowMs,
        });
        expect(Date.parse((await intakeOf(records, id)).taken_at)).toBe(nowMs);

        await domainFor(records, () => nowMs + MIN * 1000).act({ occIds: [id], action: 'undo' });
        expect((await intakeOf(records, id)).status).toBe('UNTAKEN');
    });

    it('Snooze 30 min from the press: drained after 15 min it ends at press + 30; drained after 40 min it writes nothing', async () => {
        const at = SLOT_UNIX;
        const id = `intake-med-a-${SLOT_UNIX}`;
        const early = fakeRecords(seed());
        const local = shell([press({ action: 'snooze', medIds: ['med-a'], atUnix: at })]);
        await drainNotificationActions({ accountId: 'a' }, { local, records: early, relay: false, now: () => (at + 15 * MIN) * 1000 });
        expect(Date.parse((await intakeOf(early, id)).snoozed_until)).toBe((at + 30 * MIN) * 1000);
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);

        const late = fakeRecords(seed());
        const lateShell = shell([press({ action: 'snooze', medIds: ['med-a'], atUnix: at })]);
        await drainNotificationActions({ accountId: 'a' }, { local: lateShell, records: late, relay: false, now: () => (at + 40 * MIN) * 1000 });
        expect((await intakeOf(late, id)).snoozed_until).toBeNull();
        expect(lateShell.ackActions).toHaveBeenCalledWith(['p1']);
        expect(toast).not.toHaveBeenCalled();
    });

    // The relay chain is reconciled like an in-app action (apishim
    // reconcileMedChains), never rearm-refire without keep_fire_at.
    it('webpush with a linked bot: one med still due retargets keep_fire_at; nothing due cancels once', async () => {
        const records = fakeRecords({ ...seed(), reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'webpush', verbosity: 'detailed' }] });
        // Mirrors the relay's 204 to reminders.js postRefire (:500), which only checks res.ok.
        const fetch = vi.fn(async () => ({ ok: true, status: 204 }));
        vi.stubGlobal('fetch', fetch);
        const calls = () => fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)]);

        const fresh = async () => true; // the pull reached the tail
        await drainNotificationActions({ accountId: 'a' }, { local: shell([press({ medIds: ['med-a'] })]), records, relay: true, now: () => DRAIN_MS, fresh });
        expect(calls()).toEqual([['/api/telegram/rearm-refire', { callback: `s:${SLOT_UNIX}`, med_ids: 'med-b', keep_fire_at: true }]]);

        fetch.mockClear();
        await drainNotificationActions({ accountId: 'a' }, { local: shell([press({ id: 'p2', medIds: ['med-b'] })]), records, relay: true, now: () => DRAIN_MS, fresh });
        expect(calls()).toEqual([['/api/telegram/cancel-refire', { callback: `s:${SLOT_UNIX}` }]]);
    });

    // An account writes only on a current mirror: fresh is sync.js
    // requestFreshDrain (true once a pull that started after the call reached
    // the tail). Here the pull brings another device's rename of med-a. fetch
    // mirrors the relay's 204 to reminders.js postRefire, as above.
    it('account: a queued Take writes nothing until the pull lands, then applies on the pulled state', async () => {
        const records = fakeRecords(seed());
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 204 })));
        let land;
        const pulled = new Promise((r) => { land = r; });
        const local = shell([press({ medIds: ['med-a'] })]);
        const before = JSON.stringify(records.dump());
        const drain = drainNotificationActions({ accountId: 'a' }, { local, records, relay: true, now: () => DRAIN_MS, fresh: () => pulled });
        await new Promise((r) => setTimeout(r, 0));
        expect(JSON.stringify(records.dump())).toBe(before);
        expect(local.ackActions).not.toHaveBeenCalled();

        const [stale] = await records.list('medication');
        await records.put('medication', { ...stale, name: 'Lisinopril XR', clientTs: 5 });
        land(true);
        expect(await drain).toBe(1); // one press applied: reminders.js PUTs even on a device-only run (bd med-inf4.11)
        const med = (await records.list('medication')).find((m) => m.recordId === 'med-a');
        expect([med.name, med.inventory_count]).toEqual(['Lisinopril XR', 29]);
        expect((await intakeOf(records, `intake-med-a-${SLOT_UNIX}`)).status).toBe('TAKEN');
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);
    });

    it('account offline (no fresh pull): the press stays queued, unacked, nothing written; the next drain applies it', async () => {
        const records = fakeRecords(seed());
        const fetch = vi.fn(async () => ({ ok: true, status: 204 }));
        vi.stubGlobal('fetch', fetch);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const local = shell([press({ medIds: ['med-a'] })]);
        const before = JSON.stringify(records.dump());
        expect(await drainNotificationActions({ accountId: 'a' }, { local, records, relay: true, now: () => DRAIN_MS, fresh: async () => false })).toBe(0);
        expect(JSON.stringify(records.dump())).toBe(before);
        expect(local.ackActions).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(toast).not.toHaveBeenCalled();
        expect(heldForPull()).toBe(true); // cloud-boot replays after the next tail pull

        expect(await drainNotificationActions({ accountId: 'a' }, { local, records, relay: true, now: () => DRAIN_MS, fresh: async () => true })).toBe(1);
        expect((await intakeOf(records, `intake-med-a-${SLOT_UNIX}`)).status).toBe('TAKEN');
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);
        expect(toast).toHaveBeenCalledTimes(1);
        expect(heldForPull()).toBe(false);
    });

    it('malformed presses are acked and dropped, nothing written, no value echoed', async () => {
        const records = fakeRecords(seed());
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const many = Array.from({ length: 51 }, (_, i) => `m${i}`);
        const local = shell([
            press({ id: 'bad1', action: 'nap' }),
            press({ id: 'bad2', medIds: 'med-a' }),
            press({ id: 'bad3', medIds: many }),
            press({ id: 'bad4', slotUnix: -1 }),
            press({ id: 'bad.id/5' }),
            'not-an-object',
            press({ id: 7 }),
            press({ id: undefined }),
        ]);
        const before = JSON.stringify(records.dump());
        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => DRAIN_MS });

        expect(JSON.stringify(records.dump())).toBe(before);
        // Any string or numeric id goes back as the shell sent it; no id, no handle.
        expect(local.ackActions).toHaveBeenCalledWith(['bad1', 'bad2', 'bad3', 'bad4', 'bad.id/5', 7]);
        const logged = JSON.stringify(warn.mock.calls);
        for (const v of ['nap', 'med-a', 'm50', 'bad.id/5', 'not-an-object']) expect(logged).not.toContain(v);
        expect(toast).not.toHaveBeenCalled();
    });

    it('A taken, B throws: A\'s receipt now, the press stays queued; the retry takes B and shows only B', async () => {
        const records = fakeRecords(seed());
        const put = records.put;
        let fail = true;
        records.put = async (type, record) => {
            if (type === 'intake' && record.recordId === `intake-med-b-${SLOT_UNIX}` && fail) { fail = false; throw new Error('store busy'); }
            return put(type, record);
        };
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const local = shell([press()]);
        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => DRAIN_MS });
        expect(local.ackActions).not.toHaveBeenCalled();
        expect((await intakeOf(records, `intake-med-a-${SLOT_UNIX}`)).status).toBe('TAKEN');
        expect(toast).toHaveBeenCalledTimes(1);
        expect(toast.mock.calls[0][0]).toBe('Lisinopril taken');
        toast.mock.calls[0][2].action.onClick();
        expect(tlAct).toHaveBeenLastCalledWith('undo', [{ occIds: [`intake-med-a-${SLOT_UNIX}`] }]);

        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => DRAIN_MS });
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);
        expect(toast).toHaveBeenCalledTimes(2);
        expect(toast.mock.calls[1][0]).toBe('Metformin taken');
        toast.mock.calls[1][2].action.onClick();
        expect(tlAct).toHaveBeenLastCalledWith('undo', [{ occIds: [`intake-med-b-${SLOT_UNIX}`] }]);
    });

    it('a lost ack and a reload: the press is drained again by a fresh page, writes nothing, shows no receipt', async () => {
        const records = fakeRecords(seed());
        await drainNotificationActions({ accountId: 'a' }, { local: shell([press()], { keepOnAck: true }), records, relay: false, now: () => DRAIN_MS });
        expect(toast).toHaveBeenCalledTimes(1);
        const before = JSON.stringify(records.dump());
        // A reload: a new capability object, nothing kept from the last page.
        await drainNotificationActions({ accountId: 'a' }, { local: shell([press()]), records, relay: false, now: () => DRAIN_MS + 3600 * 1000 });
        expect(JSON.stringify(records.dump())).toBe(before);
        expect(toast).toHaveBeenCalledTimes(1);
    });

    it('an applier throw leaves the press queued; the next drain applies and acks it', async () => {
        const records = fakeRecords(seed());
        const listRaw = records.listRaw;
        let fail = true;
        records.listRaw = async (type) => {
            if (type === 'intake' && fail) { fail = false; throw new Error('store busy'); }
            return listRaw(type);
        };
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const local = shell([press()]);
        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => DRAIN_MS });
        expect(local.ackActions).not.toHaveBeenCalled();
        expect((await intakeOf(records, `intake-med-a-${SLOT_UNIX}`)).status).toBe('PENDING');

        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => DRAIN_MS });
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);
        expect((await intakeOf(records, `intake-med-a-${SLOT_UNIX}`)).status).toBe('TAKEN');
    });

    it('presses at different minutes drained together: "N doses taken", "From notifications", one Undo', async () => {
        const records = fakeRecords(seed());
        await drainNotificationActions({ accountId: 'a' }, {
            local: shell([press({ medIds: ['med-a'] }), press({ id: 'p2', medIds: ['med-b'], atUnix: TAP_UNIX + 7 * MIN })]), records, relay: false, now: () => DRAIN_MS,
        });
        expect(toast).toHaveBeenCalledTimes(1);
        expect(toast.mock.calls[0][0]).toBe('2 doses taken');
        expect(toast.mock.calls[0][2].detail).toBe('From notifications');
    });

    it('a dose press that also carries its tag (med-inf4.19/.20 shells) is taken as before', async () => {
        const records = fakeRecords(seed());
        const local = shell([press({ medIds: ['med-a'], tag: `s:${SLOT_UNIX}` })]);
        await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => DRAIN_MS });
        expect((await intakeOf(records, `intake-med-a-${SLOT_UNIX}`)).status).toBe('TAKEN');
        expect(local.ackActions).toHaveBeenCalledWith(['p1']);
    });

    // bd med-inf4.18: Snooze 30 min / Skip on a BP / weight reminder. The press
    // is the med-inf4.19/.20 shells' queued shape (Notifications.kt /
    // ReminderPath.swift notifications.actions): tag, slotUnix from the row,
    // medIds [] on a measure row.
    describe('BP / weight presses (med-inf4.18)', () => {
        const H = 3600;
        const BP_SLOT = SLOT_UNIX + 20 * H; // 20:00
        const mpress = (over = {}) => ({ id: 'm1', action: 'snooze', tag: `bp:${BP_SLOT}`, slotUnix: BP_SLOT, medIds: [], atUnix: BP_SLOT + 5 * MIN, ...over });
        const prefs = () => ({ bpreminderpref: [{ recordId: 'bpreminderpref', deleted: false, clientTs: 1, enabled: true, preferred_reminder_hour: 20 }], weightreminderpref: [{ recordId: 'weightreminderpref', deleted: false, clientTs: 1, enabled: true, preferred_reminder_hour: 20 }] });
        const status = (records) => createRemindersDomain({ records, now: () => 0 });

        it('snooze: snoozed_until = press + 30 min, acked, no receipt; a replay writes nothing; a press 30 min old writes nothing', async () => {
            const records = fakeRecords(prefs());
            const local = shell([mpress()], { keepOnAck: true });
            const now = () => (BP_SLOT + 10 * MIN) * 1000;
            expect(await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now })).toBe(1);
            expect((await status(records).getBPStatus()).snoozed_until).toBe((BP_SLOT + 35 * MIN) * 1000);
            expect(local.ackActions).toHaveBeenCalledWith(['m1']);
            expect(toast).not.toHaveBeenCalled();

            const before = JSON.stringify(records.dump());
            expect(await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now })).toBe(0);
            expect(JSON.stringify(records.dump())).toBe(before);

            const late = fakeRecords(prefs());
            const lateShell = shell([mpress({ tag: `wt:${BP_SLOT}` })]);
            expect(await drainNotificationActions({ accountId: 'a' }, { local: lateShell, records: late, relay: false, now: () => (BP_SLOT + 35 * MIN) * 1000 })).toBe(0);
            expect((await status(late).getWeightStatus()).snoozed_until).toBe(0);
            expect(lateShell.ackActions).toHaveBeenCalledWith(['m1']);
        });

        it('skip: dont_remind_until = slot + 12 h however late; one cancel-refire with a relay, none in local mode; a later mute stays', async () => {
            const fetch = vi.fn(async () => ({ ok: true, status: 204 })); // the relay's 204 to reminders.js postRefire
            vi.stubGlobal('fetch', fetch);
            const records = fakeRecords(prefs());
            // Pressed and drained 13 h after the slot: still slot + 12 h, never later.
            const skip = mpress({ action: 'skip', tag: `wt:${BP_SLOT}`, atUnix: BP_SLOT + 13 * H });
            expect(await drainNotificationActions({ accountId: 'a' }, { local: shell([skip]), records, relay: true, now: () => (BP_SLOT + 13 * H) * 1000, fresh: async () => true })).toBe(1);
            expect((await status(records).getWeightStatus()).dont_remind_until).toBe((BP_SLOT + 12 * H) * 1000);
            expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([['/api/telegram/cancel-refire', { callback: `wt:${BP_SLOT}` }]]);

            fetch.mockClear();
            const local = fakeRecords(prefs());
            // A stored mute later than slot + 12 h (a Telegram Skip) is kept.
            await local.put('bpreminderpref', { ...(await local.list('bpreminderpref'))[0], dont_remind_until: (BP_SLOT + 30 * H) * 1000 });
            await drainNotificationActions({ accountId: 'a' }, { local: shell([mpress({ action: 'skip' })]), records: local, relay: false, now: () => (BP_SLOT + H) * 1000 });
            expect((await status(local).getBPStatus()).dont_remind_until).toBe((BP_SLOT + 30 * H) * 1000);
            expect(fetch).not.toHaveBeenCalled();
        });

        it('refused, acked, reason code only: skip on a dose, take on a measure, tag digits not the slot, a slot after the press', async () => {
            const records = fakeRecords({ ...seed(), ...prefs() });
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const local = shell([
                press({ id: 'r1', action: 'skip', medIds: ['med-a'] }),
                press({ id: 'r2', action: 'skip', tag: `s:${SLOT_UNIX}`, medIds: ['med-a'] }),
                mpress({ id: 'r3', action: 'take', medIds: ['med-a'] }),
                mpress({ id: 'r4', slotUnix: BP_SLOT + 60 }),
                mpress({ id: 'r5', atUnix: BP_SLOT - 60 }),
                // A slot after the drain's now, with a press stamped just as far ahead.
                mpress({ id: 'r6', action: 'skip', tag: `bp:${BP_SLOT + 400 * 86400}`, slotUnix: BP_SLOT + 400 * 86400, atUnix: BP_SLOT + 400 * 86400 }),
            ]);
            const before = JSON.stringify(records.dump());
            await drainNotificationActions({ accountId: 'a' }, { local, records, relay: false, now: () => (BP_SLOT + 10 * MIN) * 1000 });
            expect(JSON.stringify(records.dump())).toBe(before);
            expect(local.ackActions).toHaveBeenCalledWith(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
            expect(warn.mock.calls.map((c) => c[1])).toEqual(['bad_action', 'bad_action', 'measure_bad_action', 'measure_slot_mismatch', 'measure_slot_ahead', 'measure_slot_ahead']);
            const logged = JSON.stringify(warn.mock.calls);
            for (const v of ['med-a', String(BP_SLOT)]) expect(logged).not.toContain(v);
        });
    });
});
