// Task 6 of offline-meds-resilience — when the cached `next_intake` payload
// is missing (cold-start offline) or stale, the Today meds tile must fall
// back to computing the soonest planned dose from the cached medications
// list using the same client-side schedule helpers that meds.js uses. This
// is the offline-first equivalent of the server's
// /api/medications/next-intake response.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EMPTY_STATE_JS = path.join(REPO_ROOT, 'web/static/js/components/empty-state.js');
const WG_ROW_ACTIONS_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-row-actions.js');
const WG_ICONS_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-icons.js');
const WG_SPARKLINE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-sparkline.js');
const TODAY_JS = path.join(REPO_ROOT, 'web/static/js/features/today.js');

// Standalone copies of app.js's medication schedule helpers — duplicated
// here intentionally so the test asserts the contract exposed via opts,
// not whatever happens to be on window. These mirror the implementations at
// app.js:2495 (parseMedicationSchedule) and app.js:2503 (getNextScheduledDate).
function parseMedicationSchedule(rawSchedule) {
    try { return JSON.parse(rawSchedule); } catch (_) { return null; }
}
function getNextScheduledDate(schedule, now) {
    if (!schedule) return null;
    const parseCandidate = (baseDate, timeStr) => {
        const [h, min] = String(timeStr).split(':').map(Number);
        if (Number.isNaN(h) || Number.isNaN(min)) return null;
        const candidate = new Date(baseDate);
        candidate.setHours(h, min, 0, 0);
        return candidate;
    };
    if (schedule.type === 'daily' && Array.isArray(schedule.times)) {
        const candidates = schedule.times
            .map((t) => {
                const c = parseCandidate(now, t);
                if (!c) return null;
                if (c <= now) c.setDate(c.getDate() + 1);
                return c;
            })
            .filter(Boolean);
        return candidates.sort((a, b) => a - b)[0] || null;
    }
    if (schedule.type === 'weekly' && Array.isArray(schedule.days) && Array.isArray(schedule.times)) {
        const candidates = [];
        for (let i = 0; i < 8; i++) {
            const dayBase = new Date(now);
            dayBase.setDate(now.getDate() + i);
            if (!schedule.days.includes(dayBase.getDay())) continue;
            schedule.times.forEach((t) => {
                const c = parseCandidate(dayBase, t);
                if (c && c > now) candidates.push(c);
            });
        }
        return candidates.sort((a, b) => a - b)[0] || null;
    }
    return null;
}

function loadEnv() {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://example.test/',
        pretendToBeVisual: true,
        runScripts: 'outside-only'
    });
    const { window } = dom;
    window.eval(fs.readFileSync(EMPTY_STATE_JS, 'utf8') + '\nwindow.createEmptyState = createEmptyState;');
    window.eval(fs.readFileSync(WG_ROW_ACTIONS_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_ICONS_JS, 'utf8'));
    window.eval(fs.readFileSync(WG_SPARKLINE_JS, 'utf8'));
    window.eval(fs.readFileSync(TODAY_JS, 'utf8'));
    return {
        window,
        document: window.document,
        aggregate: window.TodayDashboard.aggregateToday,
        render: window.TodayDashboard.renderToday,
        cleanup: () => dom.window.close()
    };
}

const HELPERS = { getNextScheduledDate, parseMedicationSchedule };

const FEATURES_MED_ONLY = {
    medication: true, bp: false, weight: false, food: false, workout: false, health: false
};

describe('Today next-intake meds fallback', () => {
    let env;
    beforeEach(() => { env = loadEnv(); });
    afterEach(() => { env.cleanup(); });

    it('renders the soonest planned dose from cached medications when next_intake is absent (offline cold start)', () => {
        const now = new Date('2026-05-09T07:30:00');
        const fetchedAt = now.getTime() - 2 * 60 * 60 * 1000; // meds cache 2h old
        // Two meds: one at 09:00, another at 12:00. Earliest is the 09:00 dose.
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            medications: [
                { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) },
                { id: 2, name: 'Metformin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['12:00'] }) },
                { id: 3, name: 'Old', archived: true, schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }) }
            ],
            __medications_meta: { fetchedAt, isStale: true }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);

        expect(state.nextMed.status).toBe('ok');
        expect(state.nextMed.value.names).toEqual(['Aspirin']);
        expect(state.nextMed.value.ids).toEqual([1]);
        // Computed dose should be at 09:00 the same local day.
        const expected = new Date(now);
        expected.setHours(9, 0, 0, 0);
        expect(state.nextMed.value.scheduledAt).toBe(expected.toISOString());
        // Meta carries the medications cache freshness as provenance.
        expect(state.nextMed.meta).toEqual({ fetchedAt, isStale: true });

        const root = env.document.createElement('div');
        env.render(state, root, { now });

        const row = root.querySelector('[data-section="next-up"] [data-next="med"]');
        expect(row).not.toBeNull();
        expect(row.querySelector('.wg-row__title').textContent).toBe('Aspirin');
        expect(row.querySelector('[data-action="take"]')).not.toBeNull();
    });

    it('groups multiple meds scheduled at the same slot (server next_intake parity)', () => {
        const now = new Date('2026-05-09T07:30:00');
        // Three daily meds, two of them share the 09:00 slot. Mirror the server
        // behavior of returning all medication_names for that earliest slot.
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            medications: [
                { id: 10, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) },
                { id: 11, name: 'Metformin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) },
                { id: 12, name: 'Vitamin D', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['12:00'] }) }
            ],
            __medications_meta: { fetchedAt: now.getTime() - 60 * 60 * 1000, isStale: false }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);

        expect(state.nextMed.status).toBe('ok');
        expect(state.nextMed.value.names.sort()).toEqual(['Aspirin', 'Metformin']);
        expect(state.nextMed.value.ids.sort()).toEqual([10, 11]);
    });

    it('falls back to medications when next_intake meta is stale even though next_intake payload exists', () => {
        const now = new Date('2026-05-09T07:30:00');
        // Stale next_intake (e.g. 14h old, past the 12h staleAfterMs window)
        // should be ignored in favour of the freshly-hydrated medications list.
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            next_intake: {
                scheduled_at: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
                medication_names: ['Yesterday'],
                medication_ids: [99]
            },
            __next_intake_meta: { fetchedAt: now.getTime() - 14 * 60 * 60 * 1000, isStale: true },
            medications: [
                { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) }
            ],
            __medications_meta: { fetchedAt: now.getTime() - 60 * 60 * 1000, isStale: false }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);

        expect(state.nextMed.status).toBe('ok');
        expect(state.nextMed.value.names).toEqual(['Aspirin']);
        expect(state.nextMed.value.ids).toEqual([1]);
    });

    it('preserves a fresh next_intake even when medications cache is also present', () => {
        const now = new Date('2026-05-09T07:30:00');
        // Fresh next_intake (server-authoritative — accounts for already-taken
        // doses in the day) must take precedence over the local fallback.
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            next_intake: {
                scheduled_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
                medication_names: ['Server-Picked'],
                medication_ids: [42]
            },
            __next_intake_meta: { fetchedAt: now.getTime() - 60 * 1000, isStale: false },
            medications: [
                { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) }
            ],
            __medications_meta: { fetchedAt: now.getTime() - 60 * 1000, isStale: false }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);

        expect(state.nextMed.status).toBe('ok');
        expect(state.nextMed.value.names).toEqual(['Server-Picked']);
        expect(state.nextMed.value.ids).toEqual([42]);
    });

    it('shows the missing-dose empty state when neither next_intake nor medications cache is present', () => {
        const now = new Date('2026-05-09T07:30:00');
        const bootstrap = {
            features: FEATURES_MED_ONLY
            // no next_intake, no medications
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);
        expect(state.nextMed.status).toBe('missing');

        const root = env.document.createElement('div');
        env.render(state, root, { now });

        const nextUp = root.querySelector('[data-section="next-up"]');
        expect(nextUp).not.toBeNull();
        expect(nextUp.querySelector('[data-next]')).toBeNull();
        expect(nextUp.querySelector('.wg-empty__title').textContent).toBe('Nothing scheduled');
    });

    it('returns missing when medications list is present but every entry has no computable next dose', () => {
        const now = new Date('2026-05-09T07:30:00');
        // All meds are as_needed (no schedule) or unparseable — fallback can't
        // produce a dose, so the cell should report 'missing' rather than
        // throw or hand back a sentinel value.
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            medications: [
                { id: 1, name: 'AsNeeded', archived: false, schedule: JSON.stringify({ type: 'as_needed' }) },
                { id: 2, name: 'Broken', archived: false, schedule: 'not-json' }
            ],
            __medications_meta: { fetchedAt: now.getTime() - 60 * 1000, isStale: false }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);
        expect(state.nextMed.status).toBe('missing');
        // The medications cache freshness should still surface in the cell meta
        // so the user knows the data backing the empty state is from the cached
        // list — falling back silently to no meta hides provenance.
        expect(state.nextMed.meta).toEqual({
            fetchedAt: bootstrap.__medications_meta.fetchedAt,
            isStale: false
        });
    });

    it('skips medications whose course has already ended or has not started yet (medplan.PlanDoses parity)', () => {
        const now = new Date('2026-05-09T07:30:00');
        const nowMs = now.getTime();
        // Three meds: a finished antibiotic course (end_date yesterday), a not-yet-started
        // course (start_date tomorrow), and an active med. Only the active one should drive
        // the next-dose tile — mirrors medplan.go's StartDate/EndDate filter at lines 117-122.
        const yesterday = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const tomorrow = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            medications: [
                { id: 1, name: 'FinishedAntibiotic', archived: false, end_date: yesterday,
                  schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }) },
                { id: 2, name: 'NotYetStarted', archived: false, start_date: tomorrow,
                  schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) },
                { id: 3, name: 'Active', archived: false,
                  schedule: JSON.stringify({ type: 'daily', times: ['12:00'] }) }
            ],
            __medications_meta: { fetchedAt: nowMs - 60 * 60 * 1000, isStale: true }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);

        expect(state.nextMed.status).toBe('ok');
        expect(state.nextMed.value.names).toEqual(['Active']);
        expect(state.nextMed.value.ids).toEqual([3]);
    });

    it('skips computed next doses that fall after the course end_date', () => {
        const now = new Date('2026-05-09T07:30:00');
        const nowMs = now.getTime();
        // Med's end_date is 08:00 today — the daily schedule's next dose computes to 09:00
        // today, which is past end_date. Server-side medplan filters this target at line 132,
        // so the offline fallback must too.
        const earlierToday = new Date(now);
        earlierToday.setHours(8, 0, 0, 0);
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            medications: [
                { id: 1, name: 'EndsBeforeNextDose', archived: false,
                  end_date: earlierToday.toISOString(),
                  schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) }
            ],
            __medications_meta: { fetchedAt: nowMs - 60 * 60 * 1000, isStale: true }
        };

        const state = env.aggregate(bootstrap, null, now, HELPERS);
        expect(state.nextMed.status).toBe('missing');
    });

    it('does not throw when helpers are not provided (graceful degrade to existing missing state)', () => {
        const now = new Date('2026-05-09T07:30:00');
        const bootstrap = {
            features: FEATURES_MED_ONLY,
            medications: [
                { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }) }
            ]
        };

        // No opts arg at all — exercises the no-helpers path. window.parseMedicationSchedule
        // is undefined inside the standalone today.js test env, so the fallback
        // is silently skipped and the cell falls through to 'missing'.
        const state = env.aggregate(bootstrap, null, now);
        expect(state.nextMed.status).toBe('missing');
    });
    // A fresh empty card ("nothing in the next 12 h", or a Take's optimistic
    // clear) rules out the schedule's slots inside that window — the dose just
    // taken never comes back — but a slot past the window still shows as the
    // clock moves on, with no refetch (Argus 26080).
    it('a fresh empty next_intake hides the schedule slots in its 12 h window only', () => {
        const meds = [{ id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['14:00'] }) }];
        const emptyAt = (fetchedAt, now) => env.aggregate({
            features: FEATURES_MED_ONLY,
            next_intake: { scheduled_at: null, medication_names: [], medication_ids: [] },
            __next_intake_meta: { fetchedAt: fetchedAt.getTime(), isStale: false },
            medications: meds,
        }, null, now, HELPERS).nextMed;

        // Taken at 13:58 ahead of the 14:00 slot: the cleared card hides it.
        expect(emptyAt(new Date('2026-05-09T13:58:00'), new Date('2026-05-09T13:59:00')).status).toBe('missing');
        // Empty at 01:00 says nothing up to 13:00; at 12:00 the 14:00 dose is past that window.
        const later = emptyAt(new Date('2026-05-09T01:00:00'), new Date('2026-05-09T12:00:00'));
        expect(later.status).toBe('ok');
        expect(later.value.names).toEqual(['Aspirin']);
    });

    // A dose write no longer re-stamps the card's fetch time (bd med-5igh), so
    // a card cleared offline can pass the 12 h stale mark: it still records
    // the doses taken, and the fallback keeps skipping them — also when an
    // Undo put another dose back on the card (Argus 26204: 14:00 and 20:00
    // taken early, 20:00 undone).
    it('a card past the stale mark still skips the doses it records cleared', () => {
        const meds = [{ id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['14:00', '20:00'] }) }];
        const fourteen = new Date('2026-05-09T14:00:00').toISOString();
        const twenty = new Date('2026-05-09T20:00:00').toISOString();
        const staleCard = (card) => env.aggregate({
            features: FEATURES_MED_ONLY,
            next_intake: card,
            __next_intake_meta: { fetchedAt: new Date('2026-05-09T01:00:00').getTime(), isStale: true },
            medications: meds,
        }, null, new Date('2026-05-09T13:30:00'), HELPERS).nextMed;
        const doses = [{ medication_id: 1, scheduled_at: fourteen }];
        expect(staleCard({ scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: fourteen, cleared_doses: doses })
            .value.scheduledAt).toBe(twenty);
        expect(staleCard({ scheduled_at: twenty, medication_ids: [1], medication_names: ['Aspirin'], medication_scheduled_at: [twenty], cleared_doses: doses })
            .value.scheduledAt).toBe(twenty);
    });

    // A Take's optimistic clear names the slot it emptied: offline (no
    // refetch), only that slot is skipped, so the next one still shows
    // (Argus 26083: 09:00 taken at 08:58, the 10:00 dose stays on).
    it('an optimistically cleared card skips only its own slot', () => {
        const meds = [{ id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['09:00', '10:00'] }) }];
        const nine = new Date('2026-05-09T09:00:00').toISOString();
        const clearedAt = (now) => env.aggregate({
            features: FEATURES_MED_ONLY,
            next_intake: { scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: nine },
            __next_intake_meta: { fetchedAt: new Date('2026-05-09T08:58:00').getTime(), isStale: false },
            medications: meds,
        }, null, now, HELPERS).nextMed;

        const before = clearedAt(new Date('2026-05-09T08:59:00'));
        expect(before.value.scheduledAt).toBe(new Date('2026-05-09T10:00:00').toISOString());
        const after = clearedAt(new Date('2026-05-09T09:30:00'));
        expect(after.status).toBe('ok');
        expect(after.value.scheduledAt).toBe(new Date('2026-05-09T10:00:00').toISOString());
    });

    // The card groups doses within 10 min under its earliest slot, and its
    // clear names that slot: offline, a Take of the 10:00 + 10:05 card must not
    // hand the 10:05 dose back — the whole cluster is skipped (bd med-s2q8).
    it('an optimistically cleared grouped card skips every dose it grouped', () => {
        const meds = [
            { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:00', '18:00'] }) },
            { id: 2, name: 'Metformin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:05', '10:30'] }) },
        ];
        const ten = new Date('2026-05-09T10:00:00').toISOString();
        const clearedAt = (now) => env.aggregate({
            features: FEATURES_MED_ONLY,
            next_intake: { scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: ten },
            __next_intake_meta: { fetchedAt: new Date('2026-05-09T09:58:00').getTime(), isStale: false },
            medications: meds,
        }, null, now, HELPERS).nextMed;

        for (const now of ['2026-05-09T09:59:00', '2026-05-09T10:03:00']) {
            const next = clearedAt(new Date(now));
            expect(next.value.scheduledAt).toBe(new Date('2026-05-09T10:30:00').toISOString());
            expect(next.value.names).toEqual(['Metformin']);
        }
    });

    // The card holds each med's earliest dose only (domain nextCluster), so a
    // med's own second slot inside the window was never on it and still shows.
    it('an optimistically cleared card keeps a med\'s later slot it never grouped', () => {
        const meds = [{ id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:00', '10:05'] }) }];
        const next = env.aggregate({
            features: FEATURES_MED_ONLY,
            next_intake: { scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: new Date('2026-05-09T10:00:00').toISOString() },
            __next_intake_meta: { fetchedAt: new Date('2026-05-09T09:58:00').getTime(), isStale: false },
            medications: meds,
        }, null, new Date('2026-05-09T09:59:00'), HELPERS).nextMed;
        expect(next.value.scheduledAt).toBe(new Date('2026-05-09T10:05:00').toISOString());
    });

    // With each med's own instant carried by the clear (cleared_doses), the
    // fallback skips exactly those doses (bd med-s2q8, Argus round 2).
    describe('a cleared card carrying each med\'s instant', () => {
        const iso = (hm) => new Date(`2026-05-09T${hm}:00`).toISOString();
        const clearedWith = (meds, doses, now, slot = '10:00') => env.aggregate({
            features: FEATURES_MED_ONLY,
            next_intake: { scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: iso(slot), cleared_doses: doses },
            __next_intake_meta: { fetchedAt: new Date('2026-05-09T09:58:00').getTime(), isStale: false },
            medications: meds,
        }, null, new Date(`2026-05-09T${now}:00`), HELPERS).nextMed;

        it('B\'s 10:00 taken before the card (A 10:00 + B 10:05): B 10:05 does not come back', () => {
            const meds = [
                { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:00', '18:00'] }) },
                { id: 2, name: 'Metformin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:00', '10:05', '12:00'] }) },
            ];
            const doses = [{ medication_id: 1, scheduled_at: iso('10:00') }, { medication_id: 2, scheduled_at: iso('10:05') }];
            for (const now of ['09:59', '10:03']) {
                const next = clearedWith(meds, doses, now);
                expect(next.value.scheduledAt).toBe(iso('12:00'));
                expect(next.value.names).toEqual(['Metformin']);
            }
        });

        // Delta check on 7c195d328: A 10:00 + B 10:05 both taken early at
        // 09:40, Undo B, Take B again — the card clears at B's 10:05, and A's
        // 10:00 listed before that slot is still taken (no double-dose invite).
        it('Undo and retake of one member: a dose listed before the new cleared slot stays skipped', () => {
            const meds = [
                { id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:00', '18:00'] }) },
                { id: 2, name: 'Metformin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:05', '20:00'] }) },
            ];
            const doses = [{ medication_id: 1, scheduled_at: iso('10:00') }, { medication_id: 2, scheduled_at: iso('10:05') }];
            for (const now of ['09:41', '10:03']) {
                const next = clearedWith(meds, doses, now, '10:05');
                expect(next.value.scheduledAt).toBe(iso('18:00'));
                expect(next.value.names).toEqual(['Aspirin']);
            }
        });

        it('a med\'s own 10:05 never on the card (it held 10:00) still shows', () => {
            const meds = [{ id: 1, name: 'Aspirin', archived: false, schedule: JSON.stringify({ type: 'daily', times: ['10:00', '10:05'] }) }];
            const next = clearedWith(meds, [{ medication_id: 1, scheduled_at: iso('10:00') }], '09:59');
            expect(next.value.scheduledAt).toBe(iso('10:05'));
        });
    });
});
