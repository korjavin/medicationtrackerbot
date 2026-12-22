// bd med-wi09.10 — dose lineage across a zone change or a schedule edit
// (web/domain/lineage.js) and the named DST policy (medschedule.js
// localWallToUtcMs). web/domain is a pure layer with no UI entry point for the
// preview yet, so this pure-unit suite owns it; the cases are Socrates'
// acceptance list from epic med-wi09 Phase 2 (b).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
    boundary, canonical, transitionPreview, lineageTable, applyLineage, regenerate, settledInLineage
} from '../../../domain/lineage.js';
import { localWallToUtcMs, localDateTimeParts } from '../../../domain/medschedule.js';
import { createIntakeDomain, projectOccurrences } from '../../../domain/medintake.js';
import { computeReminderHorizon } from '../../../domain/reminders.js';
import { createTzPlanDomain } from '../../../domain/tzplan.js';
import { createMedicationsDomain } from '../../../domain/medications.js';
import { createInMemoryRecordsPort } from './helpers/cloud-shim-harness.js';

const daily = (...times) => JSON.stringify({ type: 'daily', times });
const med = (times, extra = {}) => ({ recordId: 1, name: 'Metformin', schedule: daily(...times), ...extra });
const id = (iso, medId = 1) => `intake-${medId}-${Date.parse(iso) / 1000}`;
const at = (iso) => Date.parse(iso);
const gen = (timeZone, times) => ({ timeZone, medications: [med(times)] });
const one = (args) => {
    const out = boundary(args);
    expect(out).toHaveLength(1);
    return out[0];
};
const taken = (iso, medId = 1) => ({
    recordId: id(iso, medId), medication_id: medId, scheduled_at: iso, status: 'TAKEN', taken_at: iso
});

// bd med-3p2h.4: is a vanished slot's dose settled at another of its times?
it('settledInLineage: evidence anywhere in the moved dose\'s chain, never in another dose\'s', () => {
    const [A, B, C, D] = ['08:00', '09:00', '10:00', '12:00'].map((t) => `2026-07-01T${t}:00Z`);
    // A moved to B, then B to C; D was dropped with no replacement.
    const table = new Map([[id(A), id(B)], [id(B), id(C)], [id(D), null]]);
    for (const at of [A, B, C]) {
        for (const slot of [A, B, C]) expect(settledInLineage(table, id(slot), [taken(at)])).toBe(true);
        expect(settledInLineage(table, id(D), [taken(at)])).toBe(false);
    }
    // B then dropped too, and D's own chain dropped: each keeps its evidence.
    const dropped = new Map([[id(A), id(B)], [id(B), null], [id(C), id(D)], [id(D), null]]);
    for (const slot of [A, B]) {
        for (const at of [A, B]) expect(settledInLineage(dropped, id(slot), [taken(at)])).toBe(true);
        for (const at of [C, D]) expect(settledInLineage(dropped, id(slot), [taken(at)])).toBe(false);
    }
    expect(settledInLineage(dropped, id(A), [{ recordId: id(B), deleted: true }])).toBe(true);
    expect(settledInLineage(table, id(A), [taken(D),{ ...taken(C), status: 'UNTAKEN' }, { ...taken(C), recordId: 'intake-manual-1-1' }])).toBe(false);
});

describe('boundary() — switch-day rule (one dose per logical slot)', () => {
    const SWITCH = at('2026-07-01T06:00:00Z');

    it('UTC → UTC+3 at 06:00Z: the old 08:00Z stands, the new 05:00Z (already past) is cancelled into it', () => {
        const e = one({ oldGen: gen('UTC', ['08:00']), newGen: gen('Etc/GMT-3', ['08:00']), switchAt: SWITCH });
        expect(e.kept).toContain(id('2026-07-01T08:00:00Z'));
        expect(e.cancelled).not.toContain(id('2026-07-01T08:00:00Z'));
        expect(e.replacement[id('2026-07-01T05:00:00Z')]).toBe(id('2026-07-01T08:00:00Z'));
        // Tomorrow is fully in the new zone.
        expect(e.replacement[id('2026-07-02T08:00:00Z')]).toBe(id('2026-07-02T05:00:00Z'));
    });

    it('UTC+3 → UTC at 06:00Z: the old 05:00Z was real; the new 08:00Z is cancelled into it', () => {
        const e = one({ oldGen: gen('Etc/GMT-3', ['08:00']), newGen: gen('UTC', ['08:00']), switchAt: SWITCH });
        expect(e.kept).toContain(id('2026-07-01T05:00:00Z'));
        expect(e.replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T05:00:00Z'));
        expect(e.replacement[id('2026-07-02T05:00:00Z')]).toBe(id('2026-07-02T08:00:00Z'));
    });

    it('UTC+14 → UTC−12: 26 h apart, still one dose per local date', () => {
        const e = one({ oldGen: gen('Pacific/Kiritimati', ['08:00']), newGen: gen('Etc/GMT+12', ['08:00']), switchAt: SWITCH });
        // 07-01 08:00 +14 = 06-30 18:00Z, before the switch: it stands, and the
        // new 07-01 08:00 −12 (07-01 20:00Z) folds into it.
        expect(e.replacement[id('2026-07-01T20:00:00Z')]).toBe(id('2026-06-30T18:00:00Z'));
        // 07-02 08:00 +14 = 07-01 18:00Z, after the switch: replaced by the new
        // zone's 07-02 08:00 −12 = 07-02 20:00Z (outside ±36 h, still found).
        expect(e.replacement[id('2026-07-01T18:00:00Z')]).toBe(id('2026-07-02T20:00:00Z'));
    });

    it('UTC+14 → UTC−12 at the window edge still finds the partner 26 h away', () => {
        const e = one({ oldGen: gen('Pacific/Kiritimati', ['07:00']), newGen: gen('Etc/GMT+12', ['07:00']), switchAt: SWITCH });
        expect(e.replacement[id('2026-07-02T17:00:00Z')]).toBe(id('2026-07-03T19:00:00Z'));
    });

    it('UTC−12 → UTC+14: the new instant is already past, so the old one stands', () => {
        const e = one({ oldGen: gen('Etc/GMT+12', ['08:00']), newGen: gen('Pacific/Kiritimati', ['08:00']), switchAt: SWITCH });
        expect(e.kept).toContain(id('2026-07-01T20:00:00Z'));
        expect(e.replacement[id('2026-06-30T18:00:00Z')]).toBe(id('2026-07-01T20:00:00Z'));
    });

    it('two times a day: each slot decided on its own', () => {
        const e = one({ oldGen: gen('UTC', ['08:00', '20:00']), newGen: gen('Etc/GMT-3', ['08:00', '20:00']), switchAt: SWITCH });
        expect(e.kept).toContain(id('2026-07-01T08:00:00Z'));
        expect(e.replacement[id('2026-07-01T05:00:00Z')]).toBe(id('2026-07-01T08:00:00Z'));
        expect(e.replacement[id('2026-07-01T20:00:00Z')]).toBe(id('2026-07-01T17:00:00Z'));
    });

    it('two slots never fold into one instant (08:00 + 11:00, UTC → UTC+3)', () => {
        const e = one({ oldGen: gen('UTC', ['08:00', '11:00']), newGen: gen('Etc/GMT-3', ['08:00', '11:00']), switchAt: SWITCH });
        // The new 11:00 (+3) is the kept old 08:00Z: the 11:00 slot keeps 11:00Z.
        expect(e.kept).toEqual(expect.arrayContaining([id('2026-07-01T08:00:00Z'), id('2026-07-01T11:00:00Z')]));
        expect(e.cancelled).not.toContain(id('2026-07-01T11:00:00Z'));
        expect(e.cancelled).not.toContain(id('2026-07-01T08:00:00Z'));
    });

    it('a no-op generation cancels nothing', () => {
        expect(boundary({ oldGen: gen('UTC', ['08:00']), newGen: gen('UTC', ['08:00']), switchAt: SWITCH })).toEqual([]);
    });
});

describe('boundary() — schedule edit 08:00 → 20:00', () => {
    it('made after the 08:00 reminder was queued: aliases to the first new dose that day', () => {
        const e = one({ oldGen: gen('UTC', ['08:00']), newGen: gen('UTC', ['20:00']), switchAt: at('2026-07-01T07:00:00Z') });
        expect(e.replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T20:00:00Z'));
        expect(e.replacement[id('2026-07-02T08:00:00Z')]).toBe(id('2026-07-02T20:00:00Z'));
    });

    // N1 (Archie, bd med-wi09.12): the edit day pairs by order, so today's
    // 07:00 replaces today's 08:00 even though it is already past — a
    // forgotten dose stays due.
    it('a new time already past on the edit day still replaces the untaken old one', () => {
        const e = one({ oldGen: gen('UTC', ['08:00']), newGen: gen('UTC', ['07:00']), switchAt: at('2026-07-01T07:30:00Z') });
        expect(e.replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T07:00:00Z'));
    });

    // Archie's F3 ruling (bd med-wi09.12): one dose per slot per day.
    it('made after 08:00 has passed with 08:00 untaken: today\'s 20:00 replaces it', () => {
        const e = one({ oldGen: gen('UTC', ['08:00']), newGen: gen('UTC', ['20:00']), switchAt: at('2026-07-01T09:00:00Z') });
        expect(e.replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T20:00:00Z'));
        expect(e.replacement[id('2026-07-02T08:00:00Z')]).toBe(id('2026-07-02T20:00:00Z'));
    });

    it('made after 08:00 was taken: 08:00 stays and today\'s 20:00 is cancelled into it', () => {
        const morning = taken('2026-07-01T08:00:00Z');
        const e = one({
            oldGen: gen('UTC', ['08:00']), newGen: gen('UTC', ['20:00']), switchAt: at('2026-07-01T09:00:00Z'), evidence: [morning]
        });
        expect(e.cancelled).not.toContain(morning.recordId);
        expect(e.kept).toContain(morning.recordId);
        expect(e.replacement[id('2026-07-01T20:00:00Z')]).toBe(morning.recordId);
        expect(e.replacement[id('2026-07-02T08:00:00Z')]).toBe(id('2026-07-02T20:00:00Z'));
    });
});

describe('boundary() — evidence keeps the old instant', () => {
    it('a dose taken early keeps its id across the change and gets no replacement', () => {
        // Tomorrow's 08:20 Berlin (06:20Z) taken early, then Berlin → Lisbon.
        const early = taken('2026-07-02T06:20:00Z');
        const e = one({
            oldGen: gen('Europe/Berlin', ['08:20']),
            newGen: gen('Europe/Lisbon', ['08:20']),
            switchAt: at('2026-07-01T20:00:00Z'),
            evidence: [early]
        });
        expect(e.kept).toContain(early.recordId);
        expect(e.cancelled).not.toContain(early.recordId);
        // Its new twin (08:20 Lisbon = 07:20Z) is cancelled into it.
        expect(e.replacement[id('2026-07-02T07:20:00Z')]).toBe(early.recordId);
    });

    it('a tombstone is evidence too', () => {
        const e = one({
            oldGen: gen('Europe/Berlin', ['08:20']),
            newGen: gen('Europe/Lisbon', ['08:20']),
            switchAt: at('2026-07-01T20:00:00Z'),
            evidence: [{ recordId: id('2026-07-02T06:20:00Z'), deleted: true }]
        });
        expect(e.kept).toContain(id('2026-07-02T06:20:00Z'));
    });
});

describe('named DST policy — localWallToUtcMs round trip', () => {
    const TZ = 'Europe/Berlin';
    const wall = (ms) => {
        const p = localDateTimeParts(ms, TZ);
        return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    };

    it('an ordinary wall time round-trips', () => {
        expect(wall(localWallToUtcMs(Date.UTC(2026, 6, 1, 8, 0), TZ))).toBe('2026-07-01 08:00');
    });

    it('spring gap: 2026-03-29 02:30 does not exist and moves forward by the gap to 03:30', () => {
        const ms = localWallToUtcMs(Date.UTC(2026, 2, 29, 2, 30), TZ);
        expect(new Date(ms).toISOString()).toBe('2026-03-29T01:30:00.000Z');
        expect(wall(ms)).toBe('2026-03-29 03:30');
    });

    it('fall fold: 2026-10-25 02:30 happens twice and takes the earlier instant', () => {
        const ms = localWallToUtcMs(Date.UTC(2026, 9, 25, 2, 30), TZ);
        expect(new Date(ms).toISOString()).toBe('2026-10-25T00:30:00.000Z');
        expect(wall(ms)).toBe('2026-10-25 02:30');
    });

    it('the same policy west of UTC (New York)', () => {
        expect(new Date(localWallToUtcMs(Date.UTC(2026, 2, 8, 2, 30), 'America/New_York')).toISOString())
            .toBe('2026-03-08T07:30:00.000Z');
        expect(new Date(localWallToUtcMs(Date.UTC(2026, 10, 1, 1, 30), 'America/New_York')).toISOString())
            .toBe('2026-11-01T05:30:00.000Z');
    });
});

describe('projection resolves evidence through declared aliases only', () => {
    // Berlin → Lisbon at 20:00Z; tomorrow's 08:20 Berlin was taken early.
    const SWITCH = at('2026-07-01T20:00:00Z');
    const early = taken('2026-07-02T06:20:00Z');
    const lisbonTwin = id('2026-07-02T07:20:00Z');
    const table = (evidence) => lineageTable([{
        recordId: 'tztransition-1-a',
        switch_at: new Date(SWITCH).toISOString(),
        boundary: boundary({
            oldGen: gen('Europe/Berlin', ['08:20']), newGen: gen('Europe/Lisbon', ['08:20']), switchAt: SWITCH, evidence
        })
    }]);
    const project = (intakes, lineage) => projectOccurrences({
        medications: [med(['08:20'])],
        intakes,
        timeZone: 'Europe/Lisbon',
        nowMs: SWITCH + 60_000,
        fromMs: at('2026-07-02T00:00:00Z'),
        toMs: at('2026-07-02T12:00:00Z'),
        lineage
    }).map((r) => [r.occId, r.state, r.loggedTwice || null]);

    it('without lineage the early dose and its new twin both show (the bug)', () => {
        expect(project([early], null)).toHaveLength(2);
    });

    it('with lineage: one row, the taken one', () => {
        expect(project([early], table([early]))).toEqual([[early.recordId, 'taken', null]]);
    });

    it('evidence on both sides: both rows stay, flagged "logged twice", nothing settled', () => {
        const both = [early, taken('2026-07-02T07:20:00Z')];
        expect(project(both, table([early]))).toEqual([
            [early.recordId, 'taken', lisbonTwin],
            [lisbonTwin, 'taken', early.recordId]
        ]);
    });

    it('a cancelled id with no evidence is hidden; its replacement is the dose', () => {
        const rows = [
            { occId: 'intake-1-100', medId: 1, plannedAt: new Date(100_000).toISOString(), source: 'schedule', state: 'due' },
            { occId: 'intake-1-200', medId: 1, plannedAt: new Date(200_000).toISOString(), source: 'schedule', state: 'upcoming' }
        ];
        const t = lineageTable([{ recordId: 'medsched-1-1-a', from: '2026-07-01T00:00:00Z', boundary: [{ medId: 1, kept: [], cancelled: ['intake-1-100'], replacement: { 'intake-1-100': 'intake-1-200' } }] }]);
        expect(applyLineage(rows, t, []).map((r) => r.occId)).toEqual(['intake-1-200']);
        // A late tap on the cancelled id is the dose; the replacement goes.
        const tapped = [{ recordId: 'intake-1-100', medication_id: 1, scheduled_at: new Date(100_000).toISOString(), status: 'TAKEN' }];
        expect(applyLineage(rows, t, tapped).map((r) => r.occId)).toEqual(['intake-1-100']);
    });

    it('until the past is regenerated, a canonical the projection does not list leaves the cancelled row as stand-in', () => {
        const rows = [{ occId: 'intake-1-100', medId: 1, plannedAt: new Date(100_000).toISOString(), source: 'schedule', state: 'due' }];
        const t = lineageTable([{ recordId: 'tztransition-1-a', switch_at: '2026-07-01T00:00:00Z', boundary: [{ medId: 1, kept: ['intake-1-300'], cancelled: ['intake-1-100'], replacement: { 'intake-1-100': 'intake-1-300' } }] }]);
        expect(applyLineage(rows, t, []).map((r) => r.occId)).toEqual(['intake-1-100']);
    });

    it('evidence on two links of an A → B → C chain is flagged, C (no evidence) hidden', () => {
        const row = (s) => ({ occId: `intake-1-${s}`, medId: 1, plannedAt: new Date(s * 1000).toISOString(), source: 'schedule', state: 'due' });
        const log = (s) => ({ recordId: `intake-1-${s}`, medication_id: 1, scheduled_at: new Date(s * 1000).toISOString(), status: 'TAKEN' });
        const t = lineageTable([
            { recordId: 'tztransition-1-a', switch_at: '2026-07-01T00:00:00Z', boundary: [{ medId: 1, kept: [], cancelled: ['intake-1-100'], replacement: { 'intake-1-100': 'intake-1-200' } }] },
            { recordId: 'tztransition-2-a', switch_at: '2026-07-02T00:00:00Z', boundary: [{ medId: 1, kept: [], cancelled: ['intake-1-200'], replacement: { 'intake-1-200': 'intake-1-300' } }] }
        ]);
        const out = applyLineage([row(100), row(200), row(300)], t, [log(100), log(200)]);
        expect(out.map((r) => [r.occId, r.loggedTwice])).toEqual([['intake-1-100', 'intake-1-200'], ['intake-1-200', 'intake-1-100']]);
    });

    it('a later boundary that moves back revives the id (back-and-forth zones)', () => {
        const t = lineageTable([
            { recordId: 'tztransition-1-a', switch_at: '2026-07-01T06:00:00Z', boundary: [{ medId: 1, kept: [], cancelled: ['X'], replacement: { X: 'Y' } }] },
            { recordId: 'tztransition-2-a', switch_at: '2026-07-02T06:00:00Z', boundary: [{ medId: 1, kept: [], cancelled: ['Y'], replacement: { Y: 'X' } }] }
        ]);
        expect([...t.entries()]).toEqual([['Y', 'X']]);
    });
});

// N1 (Archie, bd med-wi09.12): on the edit day the slots left without a
// same-time partner pair by order — k-th old with k-th new, both by time.
describe('boundary() — the edit day pairs slots by order', () => {
    const EDIT = at('2026-07-01T10:00:00Z');
    const mark = (rows, occId) => (rows.find((r) => r.occId === occId) || {}).mark;

    it('08:00/20:00 → 09:00/21:00 at 10:00, 08:00 taken: 08:00 stands, nothing at 09:00, 21:00 replaces 20:00', () => {
        const morning = taken('2026-07-01T08:00:00Z');
        const args = { oldGen: gen('UTC', ['08:00', '20:00']), newGen: gen('UTC', ['09:00', '21:00']), switchAt: EDIT, evidence: [morning] };
        const e = one(args);
        expect(e.kept).toContain(morning.recordId);
        expect(e.replacement[id('2026-07-01T09:00:00Z')]).toBe(morning.recordId);
        expect(e.replacement[id('2026-07-01T20:00:00Z')]).toBe(id('2026-07-01T21:00:00Z'));
        const { before, after } = transitionPreview(args);
        expect(mark(before, morning.recordId)).toBe('kept');
        expect(mark(before, id('2026-07-01T20:00:00Z'))).toBe('cancelled');
        expect(mark(after, morning.recordId)).toBe('kept');
        expect(after.find((r) => r.occId === id('2026-07-01T21:00:00Z'))).toMatchObject({ mark: 'replaces', replaces: id('2026-07-01T20:00:00Z') });
        expect(after.some((r) => r.occId === id('2026-07-01T09:00:00Z'))).toBe(false);
    });

    it('the same edit with 08:00 untaken: 09:00 replaces 08:00 though already past, 21:00 replaces 20:00', () => {
        const args = { oldGen: gen('UTC', ['08:00', '20:00']), newGen: gen('UTC', ['09:00', '21:00']), switchAt: EDIT };
        const e = one(args);
        expect(e.replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T09:00:00Z'));
        expect(e.replacement[id('2026-07-01T20:00:00Z')]).toBe(id('2026-07-01T21:00:00Z'));
        const { before, after } = transitionPreview(args);
        expect(mark(before, id('2026-07-01T08:00:00Z'))).toBe('cancelled');
        expect(after.find((r) => r.occId === id('2026-07-01T09:00:00Z'))).toMatchObject({ mark: 'replaces', replaces: id('2026-07-01T08:00:00Z') });
    });

    it('2 → 3 slots (08:00/20:00 → 08:00/14:00/20:00 at 10:00): the same times stand, 14:00 is new', () => {
        const morning = taken('2026-07-01T08:00:00Z');
        expect(boundary({
            oldGen: gen('UTC', ['08:00', '20:00']), newGen: gen('UTC', ['08:00', '14:00', '20:00']), switchAt: EDIT, evidence: [morning]
        })).toEqual([]);
    });

    it('3 → 2 slots (08:00/14:00/20:00 → 09:00/21:00 at 10:00): pairs 08↔09 and 14↔21; 20:00 is cancelled', () => {
        const e = one({ oldGen: gen('UTC', ['08:00', '14:00', '20:00']), newGen: gen('UTC', ['09:00', '21:00']), switchAt: EDIT });
        expect(e.replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T09:00:00Z'));
        expect(e.replacement[id('2026-07-01T14:00:00Z')]).toBe(id('2026-07-01T21:00:00Z'));
        expect(e.replacement[id('2026-07-01T20:00:00Z')]).toBeNull();
        // Every later day is the new schedule whole.
        expect(e.replacement[id('2026-07-02T08:00:00Z')]).toBe(id('2026-07-02T09:00:00Z'));
    });
});

// bd med-sogi: an earlier boundary cancelled 09:00 into the 08:00 dose.
describe('boundary() — an old slot already cancelled into another dose', () => {
    const DOSE = id('2026-07-01T08:00:00Z');
    const SLOT = id('2026-07-01T09:00:00Z');
    const lineage = new Map([[SLOT, DOSE]]);
    const args = (times, extra) => ({
        oldGen: gen('UTC', ['09:00', '20:00']), newGen: gen('UTC', times), switchAt: at('2026-07-01T08:30:00Z'), lineage, ...extra
    });

    it('logged (taken, skipped or deleted): the partner is cancelled into the dose, the slot is never kept', () => {
        const logged = [taken('2026-07-01T08:00:00Z'), { ...taken('2026-07-01T08:00:00Z'), status: 'SKIPPED' }, { recordId: DOSE, deleted: true }];
        for (const row of logged) {
            const moved = one(args(['10:00', '20:00'], { evidence: [row] }));
            expect(moved.replacement[id('2026-07-01T10:00:00Z')]).toBe(DOSE);
            expect(moved.kept).not.toContain(SLOT);
            expect(moved.replacement[SLOT]).toBe(DOSE);
            const sameTime = one(args(['09:00', '21:00'], { evidence: [row] }));
            expect(sameTime.replacement[SLOT]).toBe(DOSE);
            expect(sameTime.kept).not.toContain(SLOT);
        }
    });

    it('not logged: the same output as without the earlier boundary', () => {
        const undone = { ...taken('2026-07-01T08:00:00Z'), status: 'UNTAKEN' };
        for (const evidence of [[], [undone]]) {
            for (const times of [['10:00', '20:00'], ['09:00', '21:00'], ['06:00', '08:00'], ['08:00', '09:00', '21:00']]) {
                expect(boundary(args(times, { evidence }))).toEqual(boundary(args(times, { evidence, lineage: undefined })));
            }
        }
    });

    it('a zone-change preview lists the slot in neither Before nor After', () => {
        for (const zone of ['Etc/GMT+3', 'Etc/GMT-3', 'Africa/Abidjan']) {
            const { before, after } = transitionPreview(args([], { newGen: gen(zone, ['09:00', '20:00']), evidence: [taken('2026-07-01T08:00:00Z')] }));
            const today = [...before, ...after].filter((r) => r.localTime === '09:00' && r.localDate === '2026-07-01');
            expect(today, zone).toEqual([]);
            expect(before.map((r) => r.occId), zone).toContain(id('2026-07-01T20:00:00Z'));
        }
    });
});

// bd med-is5q: 09:00 of 1 July taken in Pago Pago is 2 July 09:00 in Apia, where
// the times became 13:00/20:00: 2 July 13:00 there is cancelled into it.
describe('boundary — back in the zone the dose was logged in', () => {
    const [APIA, PAGO] = ['Pacific/Apia', 'Pacific/Pago_Pago'];
    const DOSE = id('2026-07-01T20:00:00Z');
    const LINK = id('2026-07-02T00:00:00Z'); // 2 July 13:00 in Apia, 1 July 13:00 in Pago Pago
    const TOMORROW = id('2026-07-03T00:00:00Z'); // 2 July 13:00 in Pago Pago
    const back = (row, { lineage = new Map([[LINK, DOSE]]), times = ['13:00', '20:00'] } = {}) => one({
        oldGen: gen(APIA, times), newGen: gen(PAGO, times), switchAt: at('2026-07-01T15:42:00Z'), lineage, evidence: [{ ...taken('2026-07-01T20:00:00Z'), ...row }]
    });

    it('the slot linked to it pairs by its date there, and is only cancelled into it', () => {
        const row = back({ tz: PAGO });
        expect(row.replacement[TOMORROW]).toBeUndefined();
        expect(row.kept).not.toContain(LINK);
        expect(row.kept).not.toContain(DOSE);
        const without = back({});
        const written = Object.entries(row.replacement).filter(([slot, k]) => k === DOSE && without.replacement[slot] !== DOSE);
        expect(written).toEqual([[LINK, DOSE]]);
    });

    it('without a zone on the row, with another one, or logged by hand: as before', () => {
        const before = back({});
        expect(before.replacement[TOMORROW]).toBe(DOSE);
        expect(back({ tz: 'Asia/Tokyo' })).toEqual(before);
        expect(back({ tz: APIA })).toEqual(before);
        const manual = { ...taken('2026-07-01T20:00:00Z'), recordId: 'intake-manual-1', tz: PAGO };
        const args = { oldGen: gen(APIA, ['13:00', '20:00']), newGen: gen(PAGO, ['13:00', '20:00']), switchAt: at('2026-07-01T15:42:00Z'), lineage: new Map([[LINK, DOSE]]) };
        expect(boundary({ ...args, evidence: [taken('2026-07-01T20:00:00Z'), manual] })).toEqual([before]);
    });

    it('two slots linked to it: it answers one, the one linked last', () => {
        const EVENING = id('2026-07-02T07:00:00Z'); // 2 July 20:00 in Apia, 1 July 20:00 in Pago Pago
        const into = (lineage) => Object.entries(back({ tz: PAGO }, { lineage }).replacement).filter(([, k]) => k === DOSE).map(([slot]) => slot);
        expect(into(new Map([[EVENING, DOSE], [LINK, DOSE]]))).toEqual([LINK]);
        expect(into(new Map([[LINK, DOSE], [EVENING, DOSE]]))).toEqual([EVENING]);
    });
});

describe('transitionPreview — MT7 Before / After', () => {
    it('a dose already taken at its old time is kept in both lists with no replacement', () => {
        // Saturday 08:30 Berlin; the 08:20 Berlin dose is taken; Berlin → Lisbon.
        const morning = taken('2026-07-04T06:20:00Z');
        const { before, after } = transitionPreview({
            oldGen: gen('Europe/Berlin', ['08:20', '21:30']),
            newGen: gen('Europe/Lisbon', ['08:20', '21:30']),
            switchAt: at('2026-07-04T06:30:00Z'),
            evidence: [morning]
        });
        const mark = (rows, occId) => (rows.find((r) => r.occId === occId) || {}).mark;
        expect(mark(before, morning.recordId)).toBe('kept');
        expect(mark(after, morning.recordId)).toBe('kept');
        // Its Lisbon twin (07:20Z) never appears After.
        expect(after.some((r) => r.occId === id('2026-07-04T07:20:00Z'))).toBe(false);
        // 21:30 Berlin moves to 21:30 Lisbon.
        expect(mark(before, id('2026-07-04T19:30:00Z'))).toBe('moves');
        expect(mark(after, id('2026-07-04T20:30:00Z'))).toBe('moved');
    });

    it('After lists nothing from before the switch unless it cancels a future twin', () => {
        const { after } = transitionPreview({
            oldGen: gen('UTC', ['08:00', '20:00']), newGen: gen('UTC', ['09:00', '20:00']), switchAt: at('2026-07-01T06:00:00Z')
        });
        expect(after.every((r) => Date.parse(r.plannedAt) >= at('2026-07-01T06:00:00Z'))).toBe(true);
    });

    it('a schedule edit marks the replacement "replaces"', () => {
        const { before, after } = transitionPreview({
            oldGen: gen('UTC', ['08:00']), newGen: gen('UTC', ['20:00']), switchAt: at('2026-07-01T07:00:00Z')
        });
        expect(before[0]).toMatchObject({ occId: id('2026-07-01T08:00:00Z'), mark: 'cancelled' });
        expect(after[0]).toMatchObject({ occId: id('2026-07-01T20:00:00Z'), mark: 'replaces', replaces: id('2026-07-01T08:00:00Z') });
    });
});

describe('writers store the boundary at the change', () => {
    const NOW = at('2026-07-01T06:00:00Z');

    it('a zone change writes it on the tztransition row and returns the preview', async () => {
        const records = createInMemoryRecordsPort({
            settings: [{ recordId: 'settings', clientTs: 1, deleted: false, timezone: 'UTC' }],
            medication: [{ ...med(['08:00']), deleted: false, tz_shift_policy: 'flexible' }]
        });
        const tz = createTzPlanDomain({ records, now: () => NOW, timeZone: 'UTC' });
        const res = await tz.proposeTimezoneChange('Etc/GMT-3');
        expect(res).toMatchObject({ changed: true, planCreated: false });
        expect(res.preview.before.length).toBeGreaterThan(0);
        const [row] = await records.list('tztransition');
        expect(row.boundary).toEqual(boundary({
            oldGen: gen('UTC', ['08:00']), newGen: gen('Etc/GMT-3', ['08:00']), switchAt: NOW
        }));
    });

    it('a schedule edit writes it on the medsched row', async () => {
        const records = createInMemoryRecordsPort({
            medication: [{ ...med(['08:00']), deleted: false, dosage: '500mg', created_at: '2026-01-01T00:00:00.000Z' }]
        });
        const meds = createMedicationsDomain({ records, now: () => at('2026-07-01T07:00:00Z'), timeZone: 'UTC' });
        await meds.update(1, { name: 'Metformin', dosage: '500mg', schedule: daily('20:00') });
        const edit = (await records.list('medsched')).find((r) => !r.recordId.endsWith('-base'));
        expect(edit.boundary[0].replacement[id('2026-07-01T08:00:00Z')]).toBe(id('2026-07-01T20:00:00Z'));
    });
});

// bd med-mvvg: seeded random runs through the real domains. On the three dates
// after the last change, the open doses are the last schedule's, each once: a
// planned dose may be absent only for a logged one, one for one.
describe('random schedule edits and zone changes hide no planned dose', () => {
    const H = 3600000;
    const FAR = ['Pacific/Kiritimati', 'Pacific/Apia', 'Pacific/Pago_Pago', 'Pacific/Honolulu', 'America/New_York', 'Asia/Tokyo'];
    const wall = (ms, tz) => { const p = localDateTimeParts(ms, tz); const d = (n) => String(n).padStart(2, '0'); return `${p.year}-${d(p.month)}-${d(p.day)} ${d(p.hour)}:${d(p.minute)}`; };
    const utc = (row, tz) => localWallToUtcMs(at(`${row.replace(' ', 'T')}:00Z`), tz);
    const randomFrom = (seed) => (n) => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };

    // One run: what is missing from, and extra to, the plan of the three dates.
    // oldApp: 'early' = all changes but the last are saved by an app before bd
    // med-mvvg, 'all' = every one. devices: the last edit is made on two devices
    // that have not synced, half a minute apart.
    async function run(seed, { zones = false, log = false, gaps = false, oldApp = '', devices = false }) {
        const rnd = randomFrom(Math.imul(seed, 2654435761));
        const times = () => [...new Set(Array.from({ length: 1 + rnd(3) }, () => `${String(rnd(24)).padStart(2, '0')}:${rnd(4) ? '00' : '30'}`))].sort();
        const records = createInMemoryRecordsPort({ ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: '2026-06-01T00:00:00Z' }] });
        const home = zones ? FAR[rnd(FAR.length)] : 'UTC';
        let zone = home;
        let now = at('2026-07-01T00:00:00Z') + rnd(20 * 60) * 60_000;
        const meds = (port = records) => createMedicationsDomain({ records: port, now: () => now, timeZone: zone, rxnorm: null });
        // An app before bd med-mvvg called boundary() without the stored history.
        const asOldApp = async (port, type, newGen) => {
            const row = (await port.list(type)).find((r) => at(r.switch_at ?? r.from) === now && r.boundary);
            const medications = [oldMed];
            await port.put(type, { ...row, boundary: boundary({ oldGen: { timeZone: zone, medications }, newGen: { medications, ...newGen }, switchAt: now, evidence: await port.listRaw('intake') }) });
        };
        let oldMed;
        const edit = async (port, schedule, old) => {
            await meds(port).update(oldMed.recordId, { ...oldMed, schedule });
            if (old) await asOldApp(port, 'medsched', { timeZone: zone, medications: await port.list('medication') });
        };
        const intake = () => createIntakeDomain({ records, now: () => now, timeZone: zone });
        const open = async (fromMs, toMs) => (await intake().occurrences({ fromMs, toMs })).filter((o) => ['due', 'upcoming'].includes(o.state));
        const start = times();
        const pool = [start, times(), times()];
        const trace = [`seed ${seed}: ${wall(now, 'UTC')} ${zone} ${start}`];
        const start0 = now;
        now = at('2026-06-28T00:00:00Z');
        await meds().create({ name: 'M', dosage: '1', schedule: daily(...start), tz_shift_policy: 'flexible' });
        now = start0;
        let logged = 0;
        let dose = null;
        const changes = []; // since the dose was logged
        // After a change: every open row, the current schedule's rows still ahead,
        // the rows stored as answered by the logged dose, and the row its id leads to.
        const openNow = async (later = 0) => {
            const slot = (id) => id && wall(Number(id.split('-').pop()) * 1000, zone);
            const rows = await createIntakeDomain({ records, now: () => now + later, timeZone: zone }).occurrences({ fromMs: start0 - 100 * H, toMs: now + 144 * H });
            const table = lineageTable([...await records.list('tztransition'), ...await records.list('medsched')]);
            const { times: plan = [] } = JSON.parse((await records.list('medication'))[0].schedule);
            return {
                at: wall(now, zone),
                zone,
                travelled,
                doseDate: slot(dose.occId).slice(0, 10), // in the zone of now
                linked: [...table.keys()].map(slot),
                answers: [...table.keys()].filter((id) => canonical(table, id) === dose.occId).map(slot),
                open: rows.filter((o) => ['due', 'upcoming'].includes(o.state)).map((o) => slot(o.occId)),
                ahead: rows.filter((o) => o.state === 'upcoming').map((o) => slot(o.occId)).filter((w) => plan.includes(w.slice(11))),
                leadsTo: slot(table.has(dose.occId) ? canonical(table, dose.occId) : dose.occId),
            };
        };
        let lastDate = '';
        let travelled = false;
        let edited = Infinity; // when the first schedule was replaced
        const history = new Map();
        const steps = 2 + rnd(3);
        for (let k = 0; k <= steps; k++) {
            now += (1 + rnd(zones ? 240 : 60)) * 60_000;
            if (log && !logged && rnd(2)) {
                const doses = await open(now - 20 * H, now + 20 * H);
                if (doses.length) {
                    const picked = doses[rnd(doses.length)];
                    const action = rnd(4) ? 'take' : 'skip';
                    if (log !== 'twin') await intake().act({ occIds: [picked.occId], action });
                    const [date, time] = wall(Date.parse(picked.plannedAt), zone).split(' ');
                    dose = { occId: picked.occId, date, time };
                    logged += 1;
                    trace.push(`log ${picked.plannedAt}`);
                }
            }
            const last = k === steps;
            // Listed as history now: missed doses of earlier dates, and every answer.
            const listed = await intake().occurrences({ fromMs: now - 96 * H, toMs: now + 20 * H });
            const datesNow = [zone];
            const old = oldApp === 'all' || (oldApp === 'early' && !last);
            [oldMed] = await records.list('medication');
            if (zones && (last || rnd(2))) {
                const to = last ? home : FAR[rnd(FAR.length)];
                if (to !== zone) {
                    await createTzPlanDomain({ records, now: () => now, timeZone: zone }).proposeTimezoneChange(to);
                    if (old) await asOldApp(records, 'tztransition', { timeZone: to });
                }
                lastDate = [lastDate, wall(now, zone).slice(0, 10), wall(now, to).slice(0, 10)].sort().pop();
                const from = zone;
                travelled ||= to !== from;
                zone = to;
                if (dose) {
                    const after = await openNow();
                    const { times: planned = [] } = JSON.parse(oldMed.schedule);
                    const fromPlan = (row) => planned.includes(wall(utc(row, to), from).slice(11));
                    changes.push({ trip: to !== from, old, ...after, ofOldZone: after.open.filter(fromPlan) });
                }
                trace.push(`${wall(now, 'UTC').slice(11)} ${to}`);
            } else {
                edited = Math.min(edited, now);
                let schedule = daily(...(rnd(2) ? pool[rnd(3)] : times()));
                if (gaps && !last && rnd(2)) schedule = rnd(2) ? JSON.stringify({ type: 'as_needed' }) : JSON.stringify({ type: 'weekly', days: [0], times: pool[rnd(3)] });
                // An unchanged save writes no row, so it settles nothing either.
                if (schedule === oldMed.schedule) schedule = daily('11:15');
                if (devices && last) {
                    const TYPES = ['ledgercut', 'medication', 'medsched', 'tztransition', 'intake'];
                    const other = createInMemoryRecordsPort(Object.fromEntries(await Promise.all(TYPES.map(async (t) => [t, structuredClone(await records.listRaw(t))]))));
                    let first = daily(...times());
                    if (first === oldMed.schedule) first = daily('11:45');
                    await edit(other, first, old);
                    trace.push(`${wall(now, 'UTC').slice(11)} other device ${first}`);
                    now += 30_000;
                    await edit(records, schedule, old);
                    // The sync: the later save's schedule wins, both history rows stay.
                    for (const row of await other.list('medsched')) await records.putIfAbsent('medsched', row);
                } else await edit(records, schedule, old);
                if (dose) {
                    // The times the new schedule has on the logged dose's date.
                    const { type, days, times: planned = [] } = JSON.parse(schedule);
                    const on = type === 'weekly' && !days.includes(new Date(at(`${dose.date}T00:00:00Z`)).getUTCDay()) ? [] : planned;
                    changes.push({ day: wall(now, zone).slice(0, 10), on, old, ...await openNow() });
                }
                lastDate = [lastDate, wall(now, zone).slice(0, 10)].sort().pop();
                trace.push(`${wall(now, 'UTC').slice(11)} ${schedule}`);
            }
            datesNow.push(zone);
            // A zone change pairs the missed doses of the last day and a half anew
            // (their time shifts, across the date line one can go), so only a
            // schedule edit is held to keeping them; an answer stays in any case.
            if (datesNow[0] !== zone) for (const [id, line] of history) if (line.endsWith(' due')) history.delete(id);
            for (const o of listed) {
                if (datesNow[0] !== zone && o.state === 'due') continue;
                const t = Date.parse(o.plannedAt);
                if (['taken', 'skipped'].includes(o.state) || (o.state === 'due' && datesNow.every((z) => wall(t, z).slice(0, 10) < wall(now, z).slice(0, 10)))) history.set(o.occId, `${o.plannedAt} ${o.state}`);
            }
        }
        for (const later of [0, 72 * H]) {
            const kept = (await createIntakeDomain({ records, now: () => now + later, timeZone: zone }).occurrences({ fromMs: start0 - 100 * H, toMs: now + 24 * H })).map((o) => `${o.plannedAt} ${o.state}`);
            expect([...history.values()].filter((h) => !kept.includes(h)), `${trace.join('; ')}: gone from the past`).toEqual([]);
        }
        const plan = JSON.parse((await records.list('medication'))[0].schedule).times;
        const dates = [1, 2, 3].map((d) => new Date(at(`${lastDate}T00:00:00Z`) + d * 24 * H).toISOString().slice(0, 10));
        const doses = (await intake().occurrences({ fromMs: now - 48 * H, toMs: now + 144 * H })).map((o) => [wall(Date.parse(o.plannedAt), zone), o.state])
            .filter(([w]) => dates.includes(w.slice(0, 10)));
        const listed = doses.map(([w]) => w);
        const want = dates.flatMap((d) => plan.map((t) => `${d} ${t}`));
        const fires = computeReminderHorizon({
            medications: await records.list('medication'), intakes: await records.listRaw('intake'), scheds: await records.list('medsched'),
            transitions: await records.list('tztransition'), cutMs: at('2026-06-01T00:00:00Z'), timeZone: zone, now, bps: [], weights: [],
        }).map((e) => wall(e.fireAtUnix * 1000, zone)).filter((w) => dates.includes(w.slice(0, 10)));
        expect(fires, trace.join('; ')).toEqual(doses.filter(([, s]) => s === 'upcoming').map(([w]) => w));
        expect(new Set(listed).size, trace.join('; ')).toBe(listed.length);
        // Still ahead today and on the days up to those three.
        const ahead = (await open(now + 1, now + 144 * H)).map((o) => wall(Date.parse(o.plannedAt), zone));
        const soon = [0, 1, 2].map((d) => new Date(at(`${wall(now, zone).slice(0, 10)}T00:00:00Z`) + d * 24 * H).toISOString().slice(0, 10))
            .filter((d) => d < dates[0]).flatMap((d) => plan.map((t) => `${d} ${t}`)).filter((w) => w > wall(now, zone) && !ahead.includes(w));
        if (dose) changes.push({ later: true, ...await openNow(72 * H) });
        return {
            soon, missing: want.filter((w) => !listed.includes(w)), extra: doses.filter(([w, s]) => s === 'upcoming' && !want.includes(w)).map(([w]) => w), logged, trace: trace.join('; '), dose, changes, start, edited,
        };
    }

    it('edits in one zone, nothing logged: exactly the last schedule', async () => {
        for (let seed = 1; seed <= 500; seed++) {
            const { soon, missing, extra, trace } = await run(seed, {});
            expect({ soon, missing, extra }, trace).toEqual({ soon: [], missing: [], extra: [] });
        }
    });

    // The same steps saved by the older app throughout are the base: never more
    // extra doses than it, seed by seed. (Those it has are bd med-tye1, an old
    // zone's dose kept past a trip.)
    it.each([
        ['zone trips with edits', { zones: true }],
        ['a schedule without a dose that day in between', { gaps: true }],
        ['earlier edits by an older app', { oldApp: 'early' }],
    ])('%s, nothing logged: none is missing, no more extra than before', async (name, options) => {
        for (let seed = 1; seed <= 150; seed++) {
            const { soon, missing, extra, trace } = await run(seed, options);
            const base = await run(seed, { ...options, oldApp: 'all' });
            expect(soon.filter((w) => !base.soon.includes(w)), `${trace}: missing today or tomorrow`).toEqual([]);
            expect(missing, trace).toEqual([]);
            expect(extra.length, `${trace} extra ${extra}, before ${base.extra}`).toBeLessThanOrEqual(base.extra.length);
        }
    });

    // Here a dose can still be hidden, but only one the older app hides as well:
    // by two unsynced devices (bd med-hzbr), or by an older app's link until the
    // next edit in this one (a trip home that changes nothing is none).
    it.each([
        ['the last edit on two devices that have not synced', { devices: true }],
        ['the same after edits by an older app', { devices: true, oldApp: 'early' }],
        ['earlier edits and trips by an older app', { oldApp: 'early', zones: true }],
    ])('%s: nothing more missing or extra than before', async (name, options) => {
        for (let seed = 1; seed <= 150; seed++) {
            const { soon, missing, extra, trace } = await run(seed, options);
            const base = await run(seed, { ...options, oldApp: 'all' });
            expect(soon.filter((w) => !base.soon.includes(w)), `${trace}: missing today or tomorrow`).toEqual([]);
            expect(missing.filter((w) => !base.missing.includes(w)), `${trace}: missing`).toEqual([]);
            expect(extra.length, `${trace} extra ${extra}, before ${base.extra}`).toBeLessThanOrEqual(base.extra.length);
        }
    });

    // Row by row, never by number: a dose asked for again and another one hidden
    // must not cancel out. Why a row differs after change `i`, or null: a bug.
    // C and E need the older app to ask for the same row, med-tye1 no fewer rows.
    // The rows themselves are fixed: per reason their number and a hash of the
    // list (seed, change, the dose's second, row; its id also has a random part); a mismatch prints the rows.
    const KNOWN = {
        C: 'med-z4uc C: its date had no slot in between',
        D: 'med-z4uc D: its date is still ahead and gets other times',
        E: 'med-z4uc E: another time of its date after a trip',
        tye1: 'med-tye1: an old zone\'s row kept by the trip',
        old: 'saved by the older app',
        moved: 'asked for before this change already, now at its new time',
        next: 'the planned dose of a later date than the logged one ever had',
        swap: 'the dose answers another time of its own date',
        is5q: 'med-is5q: after a trip the dose answers a row that is not its own',
        past: 'a time already past when the edit set it',
        missed: 'an earlier date\'s own dose, in the first schedule and never answered',
    };
    const whyAgain = ({ dose, changes, trace, start, edited }, i, row, leadsTo, base, wasOpen, hidden) => {
        const c = changes[i];
        const before = changes.slice(0, i);
        if (c.old) return KNOWN.old;
        const itsDose = row === leadsTo && row.startsWith(dose.date);
        if (row === leadsTo && wasOpen) return KNOWN.moved;
        if (itsDose && c.day < dose.date && !c.on.includes(dose.time)) return KNOWN.D;
        if (c.later || base.trace !== trace) return null;
        if (itsDose && base.changes[i].open.includes(row)) {
            if (c.on && before.some((p) => p.on && !p.on.length)) return KNOWN.C;
        }
        if (row === leadsTo && [dose.date, c.doseDate].includes(row.slice(0, 10)) && [...before, c].some((p) => p.trip) && base.changes[i].open.includes(row)) return KNOWN.E;
        if (c.trip && c.open.length <= base.changes[i].open.length && c.ofOldZone.includes(row)) return KNOWN.tye1;
        // It answers another row in place of its own.
        const instead = row === leadsTo && hidden.find((w) => c.answers.includes(w));
        if (instead) return whyHidden({ dose, changes }, i, instead, true);
        // Back in the zone of the log: a missed dose nothing stands in for (bd
        // med-is5q), or a row that was open earlier at the same instant.
        if (c.trip && row < c.at && row.slice(0, 10) < dose.date && !c.linked.includes(row)) {
            if (start.includes(row.slice(11)) && utc(row, c.zone) < edited) return KNOWN.missed;
            if (before.some((p) => p.open.some((w) => utc(w, p.zone) === utc(row, c.zone)))) return KNOWN.moved;
        }
        return c.ahead.includes(row) && [dose.date, ...[...before, c].map((p) => p.doseDate)].every((d) => d < row.slice(0, 10)) ? KNOWN.next : null;
    };
    // One logged dose answers one slot: `free` when its own row is not that one.
    const whyHidden = ({ dose, changes }, i, row, free) => {
        const c = changes[i];
        if (c.old) return KNOWN.old;
        if (c.answers.includes(row)) {
            if (row.startsWith(dose.date) && free) return KNOWN.swap;
            return c.travelled ? KNOWN.is5q : null;
        }
        return c.day && row.startsWith(c.day) && row < c.at ? KNOWN.past : null;
    };

    it.each([
        ['edits', { log: true }, {
            [KNOWN.D]: '41 9cb95f75fb3f', [KNOWN.moved]: '18 8da376d94bbd', [KNOWN.swap]: '14 8dc458cd35d3', [KNOWN.past]: '1 2de1ca92cc26',
        }],
        ['zone trips with edits', { log: true, zones: true }, {
            [KNOWN.D]: '35 15f39adb2584', [KNOWN.E]: '7 fdcf39e0027d', [KNOWN.tye1]: '28 4d5af2e9a245', [KNOWN.is5q]: '20 f5ee564081c9',
            [KNOWN.moved]: '19 ab8ede6a4f92', [KNOWN.missed]: '4 a58325e0bedc', [KNOWN.swap]: '14 5cbb7f0c9565', [KNOWN.next]: '1 4c8d1ee89c6d',
        }],
        ['a schedule without a dose that day in between', { log: true, gaps: true }, {
            [KNOWN.D]: '23 58e78b11aa94', [KNOWN.C]: '2 5b2b77a38319', [KNOWN.moved]: '2 3fbf4f6e1d50', [KNOWN.swap]: '2 5a8c9e66dc9e',
        }],
        ['earlier edits by an older app', { log: true, oldApp: 'early' }, {
            [KNOWN.D]: '9 00ed0c0d21c3', [KNOWN.old]: '156 fab295accd38', [KNOWN.moved]: '54 bfc52cf15fcd', [KNOWN.swap]: '3 93724b011624',
        }],
    ])('%s, one dose logged up to 20 h early: one planned dose absent at most, and every row that differs has a known reason', async (name, options, exceptions) => {
        const rows = {};
        const bad = [];
        for (let seed = 1; seed <= 300; seed++) {
            const logRun = await run(seed, options);
            const { missing, logged, trace, changes, dose } = logRun;
            expect(missing.length, `${trace} missing ${missing}`).toBeLessThanOrEqual(logged);
            if (!logged) continue;
            // The twin takes the same steps without the log: the row the dose
            // became there must not be open here, after any of the changes.
            const twin = await run(seed, { ...options, log: 'twin' });
            let last = { again: [], hidden: [] };
            let base;
            for (let i = 0; i < changes.length; i++) {
                const { open } = changes[i];
                const { open: twinOpen, ahead, leadsTo } = twin.changes[i];
                const wasOpen = last.again.includes(twin.changes[i - 1]?.leadsTo);
                const now = {
                    again: open.filter((w) => w === leadsTo || !twinOpen.includes(w)),
                    // A trip since the log shifts or drops missed doses (bd med-4vyg), and keeps
                    // old rows: after one, only the schedule's doses ahead count.
                    hidden: (changes.slice(0, i + 1).some((c) => c.trip) ? ahead : twinOpen).filter((w) => w !== leadsTo && !open.includes(w)),
                };
                // New in this change: neither its wall time nor its instant was there.
                const fresh = (rows, old) => rows.filter((w) => !old.some((p) => p === w || utc(p, changes[i - 1].zone) === utc(w, changes[i].zone)));
                const again = fresh(now.again, last.again);
                const hidden = fresh(now.hidden, last.hidden);
                last = now;
                if (!again.length && !hidden.length) continue;
                base ??= await run(seed, { ...options, oldApp: 'all' });
                const free = open.includes(leadsTo) || !twinOpen.includes(leadsTo);
                const where = `change ${i + 1} after the log: ${trace}`;
                const why = [...again.map((w) => [w, whyAgain(logRun, i, w, leadsTo, base, wasOpen, hidden)]), ...hidden.map((w) => [w, whyHidden(logRun, i, w, free)])];
                if (now.hidden.length > 1) why.push([now.hidden, null]);
                for (const [w, name] of why) {
                    if (!name) bad.push(`${again.includes(w) ? 'asked for again' : 'hidden'} ${w}, ${where}`);
                    else (rows[name] ||= []).push(`${seed}/${i + 1} ${dose.occId.split('-').pop()} ${w}`);
                }
            }
        }
        expect(bad).toEqual([]);
        const known = Object.fromEntries(Object.entries(rows).map(([name, list]) => [name, `${list.length} ${createHash('sha256').update(list.sort().join('\n')).digest('hex').slice(0, 12)}`]));
        const changed = Object.keys(rows).filter((name) => known[name] !== exceptions[name]).map((name) => `${name}\n${rows[name].join('\n')}`);
        expect(known, changed.join('\n')).toEqual(exceptions);
    });
});

// bd med-wi09.12 (codex review): a window that starts after a switch still
// regenerates the old-generation dose that switch KEPT past it.
describe('regenerate() — kept doses from a switch before the window', () => {
    const H = 3600000;
    const day = Date.UTC(2026, 9, 20);
    const sw = day + 6 * H;
    const keptId = `intake-1-${(day + 8 * H) / 1000}`;
    const med = { recordId: 1, schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }), tz_shift_policy: 'flexible', created_at: '2026-10-01T00:00:00Z' };
    const transitions = [{ recordId: 't', switch_at: new Date(sw).toISOString(), old_tz: 'UTC', new_tz: 'Europe/Moscow', boundary: [{ kept: [keptId] }] }];
    const ids = (fromMs, nowMs) => regenerate({ medications: [med], transitions, timeZone: 'UTC', fromMs, toMs: day + 24 * H, nowMs }).map((o) => o.occId);

    it('lists it from a window starting at the switch, and not from one after it', () => {
        expect(ids(sw, day + 6.5 * H)).toContain(keptId);
        expect(ids(day + 9 * H, day + 20 * H)).not.toContain(keptId);
    });
});

// Archie 4934 point 4: every plan approved before activation has no
// tztransition carrying its steps, so its approval must bound a segment.
describe('regenerate() — approved tz plan with no transition history', () => {
    const H = 3600000;
    const day = Date.UTC(2026, 9, 20);
    const occ = (ms) => `intake-1-${ms / 1000}`;
    const med = { recordId: 1, schedule: JSON.stringify({ type: 'daily', times: ['08:00', '20:00'] }), created_at: '2026-10-01T00:00:00Z' };
    const tzPlan = {
        status: 'APPROVED', approved_at: new Date(day).toISOString(),
        steps: [{ medicationId: 1, scheduledAtMs: day + 9 * H }, { medicationId: 1, scheduledAtMs: day + 21 * H }],
    };

    it('regenerates the steps after approval and not the normal doses they suppress', () => {
        const got = regenerate({ medications: [med], timeZone: 'UTC', fromMs: day - 12 * H, toMs: day + 24 * H, nowMs: day + 22 * H, tzPlan })
            .map((o) => o.occId);
        expect(got).toEqual(expect.arrayContaining([occ(day + 9 * H), occ(day + 21 * H)]));
        expect(got).not.toContain(occ(day + 8 * H));
        expect(got).not.toContain(occ(day + 20 * H));
        // Before approval the normal schedule still stands.
        expect(got).toContain(occ(day - 4 * H));
    });
});
