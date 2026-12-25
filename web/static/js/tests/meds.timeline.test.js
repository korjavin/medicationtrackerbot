// Meds timeline sub-tab (kit v2 TL1–TL4, bd med-ry7b; actions MT3 / MT4 /
// MT6, bd med-wi09.17).
//
// One pane in time order over GET /api/doses (the occurrence projection): the
// future on top ("Show 3 more days ahead", then one folded "Planned" row per
// day), Today led by the focus card (the whole slot of the latest pending
// dose, from a pending-only read — plus the next dose due today), and
// History (Yesterday + the day before, "Show 3 earlier days"). Paging is local
// and instant; each visit starts short and opens at the top. Rows group by the
// projection's own (localDate, localTime, tz, state) — never the device clock.
// Rows act on their own occIds through POST /api/doses/act.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTapPause, loadFrontendEnv } from './helpers/frontend-harness.js';
import { installApiCache } from './helpers/cloud-shim-harness.js';

// Fri 23.10.2026 12:49 UTC = 14:49 in Berlin (CEST), 08:49 in New York (EDT).
const NOW = Date.UTC(2026, 9, 23, 12, 49);
const DAY = 86400000;

const MEDS = [
    { id: 1, name: 'Allopurinol', dosage: '300 mg', schedule: '{"type":"daily","times":["08:20"]}' },
    { id: 2, name: 'Lercanidipin', dosage: '10 mg', schedule: '{"type":"daily","times":["08:20","21:30"]}' },
    { id: 3, name: 'Metformin', dosage: '1000 mg', schedule: '{"type":"daily","times":["08:20","21:30"]}' },
    { id: 4, name: 'Candecor', dosage: '16 mg', schedule: '{"type":"daily","times":["13:00"]}' },
];

let seq = 0;
// One projection row. medId as a STRING against the medications list's
// numeric ids, and no name/dosage on the row: names must still resolve
// (the med-wi09.15 keying bug).
function dose({ med, at, localDate, localTime, tz = 'Europe/Berlin', state, takenAt, snoozedUntil }) {
    const row = {
        occId: `intake-${med}-${++seq}`,
        medId: String(med),
        name: '',
        dosage: '',
        plannedAt: at,
        tz,
        localDate,
        localTime,
        source: 'schedule',
        state,
    };
    if (takenAt) row.takenAt = takenAt;
    if (snoozedUntil) row.snoozedUntil = snoozedUntil;
    return row;
}

// A Berlin (UTC+2 in October) dose on `ymd` at `hm`.
function berlin(med, ymd, hm, state, extra = {}) {
    const [h, m] = hm.split(':').map(Number);
    const [y, mo, d] = ymd.split('-').map(Number);
    const at = new Date(Date.UTC(y, mo - 1, d, h - 2, m)).toISOString();
    return dose({ med, at, localDate: ymd, localTime: hm, state, ...extra });
}

function normalDay() {
    return [
        dose({ med: 1, at: '2026-10-21T06:20:00.000Z', localDate: '2026-10-21', localTime: '08:20', state: 'taken', takenAt: '2026-10-21T06:30:00.000Z' }),
        dose({ med: 1, at: '2026-10-22T06:20:00.000Z', localDate: '2026-10-22', localTime: '08:20', state: 'due' }),
        dose({ med: 2, at: '2026-10-22T19:30:00.000Z', localDate: '2026-10-22', localTime: '21:30', state: 'taken', takenAt: '2026-10-22T19:34:00.000Z' }),
        dose({ med: 3, at: '2026-10-22T19:30:00.000Z', localDate: '2026-10-22', localTime: '21:30', state: 'taken', takenAt: '2026-10-22T19:36:00.000Z' }),
        dose({ med: 1, at: '2026-10-23T06:20:00.000Z', localDate: '2026-10-23', localTime: '08:20', state: 'due' }),
        dose({ med: 2, at: '2026-10-23T06:20:00.000Z', localDate: '2026-10-23', localTime: '08:20', state: 'taken', takenAt: '2026-10-23T06:24:00.000Z' }),
        dose({ med: 3, at: '2026-10-23T06:20:00.000Z', localDate: '2026-10-23', localTime: '08:20', state: 'snoozed', snoozedUntil: '2026-10-23T06:30:00.000Z' }),
        dose({ med: 2, at: '2026-10-23T19:30:00.000Z', localDate: '2026-10-23', localTime: '21:30', state: 'upcoming' }),
        dose({ med: 3, at: '2026-10-23T19:30:00.000Z', localDate: '2026-10-23', localTime: '21:30', state: 'upcoming' }),
        dose({ med: 1, at: '2026-10-24T06:20:00.000Z', localDate: '2026-10-24', localTime: '08:20', state: 'upcoming' }),
        dose({ med: 2, at: '2026-10-24T06:20:00.000Z', localDate: '2026-10-24', localTime: '08:20', state: 'upcoming' }),
        dose({ med: 4, at: '2026-10-24T11:00:00.000Z', localDate: '2026-10-24', localTime: '13:00', state: 'upcoming' }),
        dose({ med: 2, at: '2026-10-24T19:30:00.000Z', localDate: '2026-10-24', localTime: '21:30', state: 'upcoming' }),
    ];
}

// One taken 08:20 dose a day for `n` days back, plus planned 08:20 + 21:30
// for `ahead` days forward.
function longRange({ back = 12, ahead = 8 } = {}) {
    const rows = [];
    const ymd = (offset) => new Date(Date.UTC(2026, 9, 23) + offset * DAY).toISOString().slice(0, 10);
    for (let i = back; i >= 1; i--) rows.push(berlin(1, ymd(-i), '08:20', 'taken', { takenAt: `${ymd(-i)}T06:25:00.000Z` }));
    rows.push(berlin(1, ymd(0), '08:20', 'taken', { takenAt: `${ymd(0)}T06:25:00.000Z` }));
    for (let i = 1; i <= ahead; i++) {
        rows.push(berlin(1, ymd(i), '08:20', 'upcoming'), berlin(2, ymd(i), '21:30', 'upcoming'));
    }
    return rows;
}

const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
const sections = (document) => Array.from(document.querySelectorAll('#med-timeline-list > section'));
const labels = (section) => Array.from(section.querySelectorAll(':scope > .wg-section__head .wg-label')).map(text);
const historyDays = (document) => Array.from(document.querySelectorAll('#med-timeline-list > section.wg-timeline__day:not(.wg-timeline__today)')).map((s) => s.dataset.localDate);
const plannedDays = (document) => Array.from(document.querySelectorAll('.wg-timeline__future .wg-tl-day')).map((r) => r.dataset.localDate);
const card = (document) => document.querySelector('.wg-timeline__today .wg-tl-focus');
const button = (root, label) => Array.from(root.querySelectorAll('button')).find((b) => text(b) === label);
// The rows of the list that follows the block label `label` inside `section`.
function blockRows(section, label) {
    const head = Array.from(section.querySelectorAll(':scope > .wg-section__head'))
        .find((h) => text(h.querySelector('.wg-label')) === label || text(h).startsWith(label));
    let list = head && head.nextElementSibling;
    while (list && !list.classList.contains('wg-list')) list = list.nextElementSibling;
    return list ? Array.from(list.querySelectorAll('.wg-timeline__row')) : [];
}

// GET /api/doses as the domain answers it: from/to bound the rows (by planned
// instant) and status keeps only those states. `reads` logs every GET path.
function serveRange(window, rows) {
    const reads = [];
    window.apiCall = vi.fn(async (path) => {
        if (!String(path).startsWith('/api/doses')) return null;
        reads.push(path);
        const p = new URL(path, 'https://x.test').searchParams;
        const from = Date.parse(p.get('from') || '') || -Infinity;
        const to = Date.parse(p.get('to') || '') || Infinity;
        const states = (p.get('status') || '').split(',').filter(Boolean);
        return rows
            .filter((r) => Date.parse(r.plannedAt) >= from && Date.parse(r.plannedAt) <= to)
            .filter((r) => !states.length || states.includes(r.state))
            .map((r) => ({ ...r }));
    });
    return reads;
}

// A stateful GET /api/doses + POST /api/doses/act over `rows`, as
// web/domain/medintake.js answers: a dose already in the target state is
// `unchanged`. `hold` keeps the next POST in flight until released; `refuse`
// lists occIds the domain answers not_found for.
function serveDoses(window, rows, { fail = false, refuse = [] } = {}) {
    const posts = [];
    let hold = null;
    window.apiCall = vi.fn(async (path, method, body) => {
        if (method === 'POST' && path === '/api/doses/act') {
            posts.push(body);
            if (hold) await hold.promise;
            if (fail) return { updated: 0, unchanged: 0, failed: body.occ_ids.length, failures: body.occ_ids.map((id) => ({ id, reason: 'not_found' })) };
            const res = { updated: 0, unchanged: 0, failed: 0, failures: [] };
            if (body.action === 'snooze') {
                body.occ_ids.forEach((id) => {
                    const r = rows.find((x) => x.occId === id);
                    r.state = 'snoozed';
                    r.snoozedUntil = new Date(NOW + body.minutes * 60000).toISOString();
                    res.updated++;
                });
                return res;
            }
            const target = { take: 'taken', skip: 'skipped', undo: 'due' }[body.action];
            body.occ_ids.forEach((id) => {
                const r = rows.find((x) => x.occId === id);
                if (refuse.includes(id)) { res.failed++; res.failures.push({ id, reason: 'not_found' }); return; }
                if (r.state === target) { res.unchanged++; return; }
                r.state = target;
                if (target === 'taken') r.takenAt = body.taken_at || new Date(NOW).toISOString();
                else delete r.takenAt;
                res.updated++;
            });
            return res;
        }
        return String(path).startsWith('/api/doses') ? rows.map((r) => ({ ...r })) : null;
    });
    return {
        posts,
        hold() {
            let release;
            hold = { promise: new Promise((r) => { release = r; }) };
            return () => { hold = null; release(); };
        },
    };
}

// Yesterday (Thu 22.10) after a trip: six pending doses at two planned times,
// plus one already taken (MT4 · pile-up).
function pileUp() {
    const day = (med, time, at, state = 'due', extra = {}) => dose({ med, at, localDate: '2026-10-22', localTime: time, state, ...extra });
    return [
        day(1, '08:20', '2026-10-22T06:20:00.000Z'),
        day(2, '08:20', '2026-10-22T06:20:00.000Z'),
        day(3, '08:20', '2026-10-22T06:20:00.000Z'),
        day(2, '21:30', '2026-10-22T19:30:00.000Z'),
        day(3, '21:30', '2026-10-22T19:30:00.000Z'),
        day(4, '21:30', '2026-10-22T19:30:00.000Z'),
        day(4, '13:00', '2026-10-22T11:00:00.000Z', 'taken', { takenAt: '2026-10-22T11:02:00.000Z' }),
        dose({ med: 1, at: '2026-10-23T06:20:00.000Z', localDate: '2026-10-23', localTime: '08:20', state: 'taken', takenAt: '2026-10-23T06:24:00.000Z' }),
        dose({ med: 2, at: '2026-10-23T19:30:00.000Z', localDate: '2026-10-23', localTime: '21:30', state: 'upcoming' }),
    ];
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('Meds timeline v2 (TL1–TL4)', () => {
    let env;
    let rows;

    async function load(r, { meds = MEDS, anchor = false } = {}) {
        rows = r;
        env.window.medications = meds;
        env.window.apiCall = vi.fn(async (path) => (String(path).startsWith('/api/doses') ? rows : null));
        return env.window.loadTimeline({ anchor });
    }

    beforeEach(() => {
        env = loadFrontendEnv();
        env.window.Date.now = () => NOW;
        env.loadMeds = env.window.loadMeds;
        env.window.loadMeds = async () => {};
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('reads one display window (the shown days + a page each side, a week ahead at least) and every pending dose up to now', async () => {
        await load(normalDay());
        const paths = env.window.apiCall.mock.calls.map(([p]) => String(p)).filter((p) => p.startsWith('/api/doses'));
        expect(paths).toHaveLength(2);
        const win = new URL(paths.find((p) => p.includes('from=')), 'https://x.test').searchParams;
        expect(Date.parse(win.get('from'))).toBe(NOW - 6 * DAY);
        expect(Date.parse(win.get('to'))).toBe(NOW + 8 * DAY);
        const pending = new URL(paths.find((p) => p.includes('status=')), 'https://x.test').searchParams;
        expect(pending.get('status')).toBe('due,snoozed');
        expect(pending.get('from')).toBeNull();
        expect(Date.parse(pending.get('to'))).toBe(NOW);
    });

    it('TL1: time order — Show more ahead, folded future, Today, History (2 days), Show earlier', async () => {
        const { document } = env;
        await load(normalDay());
        const list = document.getElementById('med-timeline-list');
        // The very first thing on the page.
        expect(text(list.querySelector('section .wg-tl-more'))).toBe('Show 3 more days ahead');
        expect(list.firstElementChild.classList.contains('wg-timeline__future')).toBe(true);
        expect(sections(document).map((s) => s.classList.contains('wg-timeline__future') ? 'future' : s.dataset.localDate)).toEqual([
            'future', '2026-10-23', '2026-10-22', '2026-10-21',
        ]);
        expect(text(document.querySelector('.wg-timeline__today > .wg-section__head .wg-eyebrow'))).toBe('Today · Fri 23.10');
        expect(text(document.querySelector('.wg-timeline__today > .wg-section__head .wg-meta'))).toBe('14:49');
        expect(sections(document).slice(2).map((s) => text(s.querySelector('.wg-eyebrow')))).toEqual(['Yesterday · Thu 22.10', 'Wed 21.10']);
        // "Show 3 earlier days" closes the last History day.
        const last = list.lastElementChild;
        expect(text(last.lastElementChild)).toBe('Show 3 earlier days');
        expect(last.lastElementChild.classList.contains('wg-tl-more')).toBe(true);
        // No auto-load, no skeleton.
        expect(list.querySelector('.wg-skel')).toBeNull();
    });

    it('TL1 · focus card, later on top: the next dose due today, then the latest pending dose with Take as the sun and +N more pending', async () => {
        const { document } = env;
        await load(normalDay());
        const focus = card(document);
        expect(focus.classList.contains('wg-card--accent')).toBe(true);
        expect(document.querySelectorAll('#med-timeline-list .wg-card--accent')).toHaveLength(1);
        // Iris 17054: same card, order flipped — NEXT TODAY on top, PENDING
        // (with its "+N more pending") below.
        const focusLabels = Array.from(focus.querySelectorAll('.wg-tl-focus__label'));
        expect(focusLabels.map((l) => text(l.querySelector('.wg-label')))).toEqual(['Next today', 'Pending']);
        expect(focusLabels[0].querySelector('.wg-meta')).toBeNull();
        expect(text(focusLabels[1].querySelector('.wg-meta'))).toBe('+2 more pending');
        const [next, now] = focus.querySelectorAll('.wg-timeline__row');
        // Pending's Take stays the only yellow control on the page.
        expect(document.querySelectorAll('#med-timeline-list .wg-btn--primary')).toHaveLength(1);
        expect(now.querySelector('.wg-btn--primary')).not.toBeNull();
        // Today 08:20: due and snoozed at the same instant → due wins.
        expect(now.dataset.state).toBe('due');
        expect(text(now.querySelector('.wg-row__title'))).toBe('08:20');
        expect(text(now.querySelector('.wg-row__meta').firstChild)).toBe('Allopurinol 300 mg');
        expect(text(now.querySelector('.wg-chip--pending'))).toBe('Due 6h ago');
        expect(Array.from(now.querySelectorAll('.wg-row__trail button')).map((b) => `${text(b)}${b.classList.contains('wg-btn--primary') ? '*' : ''}`)).toEqual(['Skip', 'Take*']);
        expect(text(next.querySelector('.wg-row__title'))).toBe('21:30');
        expect(text(next.querySelector('.wg-row__meta').firstChild)).toBe('Lercanidipin 10 mg · Metformin 1000 mg');
        // 6h41m ahead is outside the one-tap window (bd med-wt2q): no button,
        // whole hours, and the row itself is the way to the sheet.
        expect(text(next.querySelector('.wg-chip--pending'))).toBe('in 6 h');
        expect(next.querySelector('.wg-row__trail')).toBeNull();
        expect(next.getAttribute('role')).toBe('button');
    });

    it('TL4 · "Next today" keeps its raised one-tap Take from 60 min before the slot', async () => {
        const { document } = env;
        env.window.Date.now = () => Date.parse('2026-10-23T18:30:00.000Z'); // 20:30 Berlin, 60 min ahead
        await load(normalDay());
        const next = card(document).querySelectorAll('.wg-timeline__row')[0];
        expect(text(next.querySelector('.wg-chip--pending'))).toBe('in 1h');
        const take = next.querySelector('.wg-row__trail button');
        expect(text(take)).toBe('Take 2');
        expect(take.classList.contains('wg-btn--primary') || take.classList.contains('wg-btn--ghost')).toBe(false);
    });

    it('Today below the card lists only the rest — Pending, Done — never the card\'s doses', async () => {
        const { document } = env;
        await load(normalDay());
        const today = document.querySelector('.wg-timeline__today');
        expect(labels(today)).toEqual(['Pending', 'Done']);
        const pending = blockRows(today, 'Pending');
        expect(pending.map((r) => r.dataset.state)).toEqual(['snoozed']);
        expect(text(pending[0].querySelector('.wg-chip--pending'))).toBe('Snoozed until 08:30');
        const [done] = blockRows(today, 'Done');
        expect(text(done.querySelector('.wg-row__meta'))).toContain('Lercanidipin 10 mg');
        expect(text(done.querySelector('.wg-chip--ok'))).toBe('Taken 08:24');
        // Each card dose appears exactly once on the page.
        card(document).querySelectorAll('.wg-timeline__row').forEach((row) => {
            row.dataset.occIds.split(' ').forEach((id) => {
                expect(document.querySelectorAll(`#med-timeline-list .wg-timeline__row[data-occ-ids~="${id}"]`)).toHaveLength(1);
            });
        });
    });

    // bd med-5y49: the page runs future on top, and inside every day the later
    // dose sits above the earlier one — Later today folded above the card
    // (Iris 17139), Today's blocks, an unfolded future day, a History day.
    // Min-based reads stay min-based.
    it('within a day the later dose sits higher: Later today above the card, Pending / Done below, an unfolded future day, a History day', async () => {
        const { document } = env;
        const titles = (rowsIn) => rowsIn.map((r) => text(r.querySelector('.wg-row__title')));
        await load([
            berlin(1, '2026-10-22', '08:20', 'taken', { takenAt: '2026-10-22T06:25:00.000Z' }),
            berlin(2, '2026-10-22', '21:30', 'taken', { takenAt: '2026-10-22T19:35:00.000Z' }),
            berlin(1, '2026-10-23', '07:00', 'taken', { takenAt: '2026-10-23T05:05:00.000Z' }),
            berlin(2, '2026-10-23', '08:20', 'due'),
            berlin(3, '2026-10-23', '09:00', 'skipped'),
            berlin(1, '2026-10-23', '11:00', 'due'),
            berlin(4, '2026-10-23', '13:00', 'due'),
            berlin(1, '2026-10-23', '18:00', 'upcoming'),
            berlin(2, '2026-10-23', '20:00', 'upcoming'),
            berlin(3, '2026-10-23', '21:30', 'upcoming'),
            berlin(1, '2026-10-24', '08:20', 'upcoming'),
            berlin(2, '2026-10-24', '21:30', 'upcoming'),
        ]);
        const list = document.getElementById('med-timeline-list');
        expect(text(list.querySelector('section .wg-tl-more'))).toBe('Show 3 more days ahead');
        expect(list.firstElementChild.classList.contains('wg-timeline__future')).toBe(true);
        // The card: Next today (the earliest dose still ahead) above Pending
        // (the latest pending dose).
        expect(titles(Array.from(card(document).querySelectorAll('.wg-timeline__row')))).toEqual(['18:00', '13:00']);
        const today = document.querySelector('.wg-timeline__today');
        expect(labels(today)).toEqual(['Pending', 'Done']);
        expect(titles(blockRows(today, 'Pending'))).toEqual(['11:00', '08:20']);
        expect(titles(blockRows(today, 'Done'))).toEqual(['09:00', '07:00']);
        // Later today: one folded Planned row between Today's head and the
        // card — the card's overdue Take is never pushed down by it.
        const laterRow = () => document.querySelector('.wg-timeline__today .wg-timeline__later .wg-tl-day');
        const laterDoses = () => Array.from(document.querySelectorAll('.wg-timeline__today .wg-timeline__later .wg-timeline__row'));
        expect(laterRow().dataset.localDate).toBe('2026-10-23');
        expect(laterRow().compareDocumentPosition(card(document)) & env.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(text(laterRow().querySelector('.wg-row__title'))).toBe('Later today');
        expect(text(laterRow().querySelector('.wg-row__meta'))).toBe('2 doses · first 20:00');
        expect(text(laterRow().querySelector('.wg-tag'))).toBe('Planned');
        expect(laterRow().getAttribute('aria-expanded')).toBe('false');
        expect(laterDoses()).toHaveLength(0);
        laterRow().click();
        expect(laterRow().getAttribute('aria-expanded')).toBe('true');
        expect(titles(laterDoses())).toEqual(['21:30', '20:00']);
        laterDoses().forEach((r) => expect(r.querySelector('button')).toBeNull());
        laterRow().click();
        expect(laterDoses()).toHaveLength(0);
        // The folded row still names the day's first dose; unfolded, later on top.
        const tomorrow = () => document.querySelector('.wg-tl-day[data-local-date="2026-10-24"]');
        expect(text(tomorrow().querySelector('.wg-row__meta'))).toBe('2 doses · first 08:20');
        tomorrow().click();
        expect(titles(Array.from(document.querySelectorAll('.wg-timeline__future .wg-timeline__row')))).toEqual(['21:30', '08:20']);
        const yesterday = document.querySelector('section[data-local-date="2026-10-22"]');
        expect(titles(Array.from(yesterday.querySelectorAll('.wg-timeline__row')))).toEqual(['21:30', '08:20']);
    });

    it('History days summarise themselves and list newest first', async () => {
        const { document } = env;
        await load(normalDay());
        const [, , yesterday, older] = sections(document);
        expect(text(yesterday.querySelector('.wg-section__head .wg-meta'))).toBe('1 pending');
        expect(Array.from(yesterday.querySelectorAll('.wg-timeline__row')).map((r) => `${text(r.querySelector('.wg-row__title'))} ${r.dataset.state}`))
            .toEqual(['21:30 taken', '08:20 due']);
        expect(text(yesterday.querySelector('.wg-chip--ok'))).toBe('Taken 21:34');
        expect(text(older.querySelector('.wg-section__head .wg-meta'))).toBe('1 of 1 taken');
    });

    it('epic acceptance: yesterday\'s pending 20:00 is the card with a Yesterday chip, next 14:00, its day says 1 pending', async () => {
        const { document } = env;
        env.window.Date.now = () => Date.UTC(2026, 9, 23, 9, 0); // 11:00 Berlin
        const fixture = [
            berlin(1, '2026-10-22', '20:00', 'due'),
            berlin(2, '2026-10-23', '08:00', 'taken', { takenAt: '2026-10-23T06:02:00.000Z' }),
            berlin(1, '2026-10-23', '14:00', 'upcoming'),
            berlin(1, '2026-10-23', '20:00', 'upcoming'),
            berlin(2, '2026-10-24', '08:00', 'upcoming'),
            berlin(1, '2026-10-24', '20:00', 'upcoming'),
            berlin(2, '2026-10-25', '08:00', 'upcoming'),
            berlin(1, '2026-10-25', '20:00', 'upcoming'),
        ];
        await load(fixture);
        expect(plannedDays(document)).toEqual(['2026-10-24']);
        const focus = card(document);
        const [next, now] = focus.querySelectorAll('.wg-timeline__row');
        expect(now.dataset.occIds).toBe(fixture[0].occId);
        expect(text(now.querySelector('.wg-row__title'))).toBe('20:00');
        expect(text(now.querySelector('.wg-chip--pending'))).toBe('Yesterday');
        expect(now.querySelector('.wg-btn--primary')).not.toBeNull();
        // Nothing else pending: the count stays off (TL4).
        expect(focus.querySelector('.wg-tl-focus__label .wg-meta')).toBeNull();
        expect(text(next.querySelector('.wg-row__title'))).toBe('14:00');
        const today = document.querySelector('.wg-timeline__today');
        expect(labels(today)).toEqual(['Done']);
        expect(text(today.querySelector('.wg-timeline__later .wg-row__meta'))).toBe('1 dose · 20:00');
        expect(blockRows(today, 'Done').map((r) => text(r.querySelector('.wg-row__title')))).toEqual(['08:00']);
        const yesterday = document.querySelector('section[data-local-date="2026-10-22"]');
        expect(text(yesterday.querySelector('.wg-section__head .wg-meta'))).toBe('1 pending');
        expect(yesterday.querySelector('.wg-timeline__row')).toBeNull();
        // Its only pending dose is the card's: no bulk pair (Iris 5020).
        expect(yesterday.querySelector('.wg-timeline__bulk')).toBeNull();
        expect(text(document.querySelector('section[data-local-date="2026-10-21"] .wg-section__head .wg-meta'))).toBe('No doses');
    });

    it('a History day shows Mark all taken / Skip all only for 2+ listed pending doses', async () => {
        const { document } = env;
        await load([
            berlin(1, '2026-10-21', '08:20', 'due'),
            berlin(1, '2026-10-22', '08:20', 'due'),
            berlin(2, '2026-10-22', '21:30', 'due'),
            berlin(1, '2026-10-23', '08:20', 'taken', { takenAt: '2026-10-23T06:24:00.000Z' }),
        ]);
        // The card holds 22.10 21:30; 22.10 08:20 and 21.10 08:20 are one listed row each.
        const day = (d) => document.querySelector(`section[data-local-date="${d}"]`);
        expect(text(day('2026-10-22').querySelector('.wg-section__head .wg-meta'))).toBe('2 pending');
        expect(day('2026-10-22').querySelectorAll('.wg-timeline__row')).toHaveLength(1);
        expect(day('2026-10-22').querySelector('.wg-timeline__bulk')).toBeNull();
        expect(day('2026-10-21').querySelector('.wg-timeline__row .wg-btn')).not.toBeNull();
        expect(day('2026-10-21').querySelector('.wg-timeline__bulk')).toBeNull();
    });

    it('a dose left pending 4 days ago is the card and in the count while History still shows 2 days', async () => {
        const { document } = env;
        const fixture = [
            berlin(1, '2026-10-19', '08:20', 'due'),
            berlin(2, '2026-10-20', '08:20', 'due'),
            ...longRange({ back: 3, ahead: 2 }).filter((r) => r.localDate > '2026-10-20'),
        ];
        const reads = serveRange(env.window, fixture);
        env.window.medications = MEDS;
        await env.window.loadTimeline();
        expect(reads.some((p) => p.includes('status=due,snoozed'))).toBe(true);
        expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21']);
        const focus = card(document);
        const [now] = focus.querySelectorAll('.wg-timeline__row');
        expect(now.dataset.occIds).toBe(fixture[1].occId);
        expect(text(now.querySelector('.wg-chip--pending'))).toBe('3 days ago');
        expect(text(focus.querySelector('.wg-tl-focus__label .wg-meta'))).toBe('+1 more pending');
        // Their own days are beyond the shown History.
        expect(document.querySelector('section[data-local-date="2026-10-19"], section[data-local-date="2026-10-20"]')).toBeNull();
    });

    // Archie 4709: pending never expires, so the pending read has no age cap.
    it('a stored dose left pending 120 days ago is in the count, and the card when it is the only one', async () => {
        const { document } = env;
        const ancient = berlin(1, '2026-06-25', '08:20', 'due');
        const recent = berlin(2, '2026-10-19', '08:20', 'due');
        const later = longRange({ back: 3, ahead: 2 }).filter((r) => r.localDate > '2026-10-20');
        const reads = serveRange(env.window, [ancient, recent, ...later]);
        env.window.medications = MEDS;
        await env.window.loadTimeline();
        const pendingRead = reads.find((p) => p.includes('status=due,snoozed'));
        expect(new URL(pendingRead, 'https://x.test').searchParams.has('from')).toBe(false);
        let focus = card(document);
        expect(focus.querySelector('.wg-timeline__row').dataset.occIds).toBe(recent.occId);
        expect(text(focus.querySelector('.wg-tl-focus__label .wg-meta'))).toBe('+1 more pending');

        serveRange(env.window, [ancient, ...later]);
        await env.window.loadTimeline({ anchor: true });
        focus = card(document);
        const [now] = focus.querySelectorAll('.wg-timeline__row');
        expect(now.dataset.occIds).toBe(ancient.occId);
        expect(text(now.querySelector('.wg-chip--pending'))).toBe('120 days ago');
        expect(focus.querySelector('.wg-tl-focus__label .wg-meta')).toBeNull();
    });

    it('TL3: nothing pending, nothing left today → All done, the next dose named, no accent, no buttons', async () => {
        const { document } = env;
        env.window.Date.now = () => Date.UTC(2026, 9, 23, 20, 5); // 22:05 Berlin
        await load([
            berlin(1, '2026-10-23', '08:20', 'taken', { takenAt: '2026-10-23T06:24:00.000Z' }),
            berlin(2, '2026-10-23', '21:30', 'taken', { takenAt: '2026-10-23T19:34:00.000Z' }),
            berlin(1, '2026-10-24', '08:20', 'upcoming'),
            berlin(2, '2026-10-24', '08:20', 'upcoming'),
            berlin(3, '2026-10-24', '08:20', 'upcoming'),
        ]);
        const focus = card(document);
        expect(focus.classList.contains('wg-tl-focus--done')).toBe(true);
        expect(focus.classList.contains('wg-card--accent')).toBe(false);
        expect(text(focus.querySelector('.wg-row__title'))).toBe('All done for today');
        expect(text(focus.querySelector('.wg-meta'))).toBe('Next: tomorrow 08:20 · 3 meds');
        expect(focus.querySelector('.wg-row__lead--ok')).not.toBeNull();
        expect(focus.querySelector('button')).toBeNull();
        expect(document.querySelector('#med-timeline-list .wg-card--accent')).toBeNull();
    });

    it('TL3 names the next dose past the shown days — nothing tomorrow, a weekly dose next Friday', async () => {
        const { document, window } = env;
        window.Date.now = () => Date.UTC(2026, 9, 23, 20, 5);
        serveRange(window, [
            berlin(1, '2026-10-23', '08:20', 'taken', { takenAt: '2026-10-23T06:24:00.000Z' }),
            berlin(4, '2026-10-30', '13:00', 'upcoming'),
        ]);
        window.medications = MEDS;
        await window.loadTimeline();
        expect(plannedDays(document)).toEqual([]);
        expect(text(card(document).querySelector('.wg-meta'))).toBe('Next: Fri 30.10 13:00 · 1 med');
    });

    it('the card holds the whole slot: two due at the same latest instant → one row, Take 2 takes both, nothing left in Pending (bd med-ry7b.8)', async () => {
        const { document } = env;
        const fixture = [berlin(1, '2026-10-23', '08:20', 'due'), berlin(2, '2026-10-23', '08:20', 'due'), berlin(1, '2026-10-24', '08:20', 'upcoming')];
        env.window.medications = MEDS;
        const server = serveDoses(env.window, fixture);
        await env.window.loadTimeline();
        const focusRows = card(document).querySelectorAll('.wg-timeline__row');
        expect(focusRows).toHaveLength(1);
        expect(focusRows[0].dataset.occIds).toBe(`${fixture[0].occId} ${fixture[1].occId}`);
        expect(text(focusRows[0].querySelector('.wg-row__meta').firstChild)).toBe('Allopurinol 300 mg · Lercanidipin 10 mg');
        expect(card(document).querySelector('.wg-tl-focus__label .wg-meta')).toBeNull();
        expect(labels(document.querySelector('.wg-timeline__today'))).not.toContain('Pending');
        const take = focusRows[0].querySelector('.wg-btn--primary');
        expect(text(take)).toBe('Take 2');
        take.click();
        await vi.waitFor(() => expect(server.posts).toHaveLength(1));
        expect(server.posts[0]).toEqual({ action: 'take', occ_ids: [fixture[0].occId, fixture[1].occId] });
    });

    it('History · the card holds yesterday\'s whole 21:30 slot with its day chip; +N and the day list count only the other slot', async () => {
        const { document } = env;
        const fixture = [
            berlin(1, '2026-10-22', '08:20', 'due'),
            berlin(2, '2026-10-22', '21:30', 'due'),
            berlin(3, '2026-10-22', '21:30', 'due'),
            berlin(1, '2026-10-23', '08:20', 'taken', { takenAt: '2026-10-23T06:24:00.000Z' }),
        ];
        await load(fixture);
        const focus = card(document);
        const [now] = focus.querySelectorAll('.wg-timeline__row');
        expect(now.dataset.occIds).toBe(`${fixture[1].occId} ${fixture[2].occId}`);
        expect(text(now.querySelector('.wg-chip--pending'))).toBe('Yesterday');
        expect(text(now.querySelector('.wg-btn--primary'))).toBe('Take 2');
        expect(text(focus.querySelector('.wg-tl-focus__label .wg-meta'))).toBe('+1 more pending');
        const yesterday = document.querySelector('section[data-local-date="2026-10-22"]');
        expect(text(yesterday.querySelector('.wg-section__head .wg-meta'))).toBe('3 pending');
        expect(Array.from(yesterday.querySelectorAll('.wg-timeline__row')).map((r) => r.dataset.occIds)).toEqual([fixture[0].occId]);
        expect(yesterday.querySelector('.wg-timeline__bulk')).toBeNull();
    });

    it('History · a day whose only pending slot is the card\'s says N pending, lists nothing and has no bulk pair', async () => {
        const { document } = env;
        await load([
            berlin(2, '2026-10-22', '21:30', 'due'),
            berlin(3, '2026-10-22', '21:30', 'due'),
            berlin(1, '2026-10-23', '08:20', 'taken', { takenAt: '2026-10-23T06:24:00.000Z' }),
        ]);
        const yesterday = document.querySelector('section[data-local-date="2026-10-22"]');
        expect(text(yesterday.querySelector('.wg-section__head .wg-meta'))).toBe('2 pending');
        expect(yesterday.querySelector('.wg-timeline__row')).toBeNull();
        expect(yesterday.querySelector('.wg-timeline__bulk')).toBeNull();
    });

    it('a multi-dose list row says Take N; a one-dose row says Take', async () => {
        const { document } = env;
        await load([
            berlin(1, '2026-10-21', '08:20', 'due'),
            berlin(2, '2026-10-22', '08:20', 'due'),
            berlin(3, '2026-10-22', '08:20', 'due'),
            berlin(1, '2026-10-22', '21:30', 'due'),
            berlin(1, '2026-10-23', '08:20', 'taken', { takenAt: '2026-10-23T06:24:00.000Z' }),
        ]);
        const takeOf = (d) => Array.from(document.querySelectorAll(`section[data-local-date="${d}"] .wg-timeline__row .wg-row__trail button`)).map(text);
        expect(takeOf('2026-10-22')).toEqual(['Skip', 'Take 2']);
        expect(takeOf('2026-10-21')).toEqual(['Skip', 'Take']);
    });

    it('TL4 · no missed state: an old dose stays pending — no "missed" anywhere', async () => {
        const { document } = env;
        await load([berlin(1, '2026-10-22', '09:00', 'due'), berlin(1, '2026-10-23', '21:00', 'upcoming')]);
        expect(text(document.getElementById('med-timeline-list')).toLowerCase()).not.toContain('missed');
        expect(Array.from(card(document).querySelectorAll('.wg-timeline__row')).map((r) => r.dataset.state)).toEqual(['upcoming', 'due']);
    });

    describe('folded future days (TL1 / TL2)', () => {
        it('a future day is one Planned row; a tap unfolds its planned doses without buttons, a second tap folds', async () => {
            const { document } = env;
            await load(normalDay());
            const day = () => document.querySelector('.wg-tl-day[data-local-date="2026-10-24"]');
            expect(text(day().querySelector('.wg-row__title'))).toBe('Tomorrow · Sat 24.10');
            expect(text(day().querySelector('.wg-row__meta'))).toBe('4 doses · first 08:20');
            expect(text(day().querySelector('.wg-tag'))).toBe('Planned');
            expect(day().getAttribute('aria-expanded')).toBe('false');
            expect(document.querySelectorAll('.wg-timeline__future .wg-timeline__row')).toHaveLength(0);

            day().click();
            expect(day().getAttribute('aria-expanded')).toBe('true');
            const planned = Array.from(document.querySelectorAll('.wg-timeline__future .wg-timeline__row'));
            // Later on top inside the day too (bd med-5y49).
            expect(planned.map((r) => text(r.querySelector('.wg-row__title')))).toEqual(['21:30', '13:00', '08:20']);
            planned.forEach((r) => {
                expect(r.dataset.state).toBe('upcoming');
                expect(r.querySelector('button')).toBeNull();
                expect(r.querySelector('.wg-chip')).toBeNull();
                expect(r.getAttribute('role')).toBeNull();
            });
            expect(text(planned[2].querySelector('.wg-row__meta'))).toBe('Allopurinol 300 mg · Lercanidipin 10 mg');

            day().click();
            expect(day().getAttribute('aria-expanded')).toBe('false');
            expect(document.querySelectorAll('.wg-timeline__future .wg-timeline__row')).toHaveLength(0);
        });

        it('counts doses, not slots: five meds at one time read "5 doses · 08:20" (no "first"), singular stays "1 dose"', async () => {
            const { document } = env;
            await load([1, 2, 3, 4, 5].map((m) => berlin(m, '2026-10-24', '08:20', 'upcoming')));
            const meta = (d) => text(document.querySelector(`.wg-tl-day[data-local-date="${d}"] .wg-row__meta`));
            expect(meta('2026-10-24')).toBe('5 doses · 08:20');
            await load([berlin(1, '2026-10-24', '09:00', 'upcoming')]);
            expect(meta('2026-10-24')).toBe('1 dose · 09:00');
        });

        it('in an unfolded day only a taken or skipped dose opens the sheet; one still to come stays read-only (bd med-8mv2)', async () => {
            const { document } = env;
            await load([
                berlin(1, '2026-10-24', '08:20', 'taken', { takenAt: '2026-10-23T12:00:00.000Z' }),
                berlin(2, '2026-10-24', '13:00', 'skipped'),
                berlin(3, '2026-10-24', '21:30', 'snoozed', { snoozedUntil: '2026-10-24T20:00:00.000Z' }),
                berlin(4, '2026-10-24', '22:00', 'upcoming'),
            ]);
            const day = document.querySelector('.wg-tl-day[data-local-date="2026-10-24"]');
            // Number and word never break onto two lines.
            expect(day.querySelector('.wg-row__meta').textContent).toBe('4 doses · first 08:20 · 1\u00a0taken · 1\u00a0skipped');
            expect(text(day.querySelector('.wg-tag'))).toBe('Planned');
            day.click();
            const modal = document.getElementById('med-confirm-modal');
            const planned = Array.from(document.querySelectorAll('.wg-timeline__future .wg-timeline__row'));
            expect(planned.map((r) => r.dataset.state)).toEqual(['upcoming', 'snoozed', 'skipped', 'taken']);
            planned.slice(0, 2).forEach((r) => {
                expect(r.getAttribute('role')).toBeNull();
                expect(r.getAttribute('tabindex')).toBeNull();
                expect(r.querySelector('button, .wg-chip')).toBeNull();
                r.click();
            });
            expect(modal.classList.contains('hidden')).toBe(true);
            planned.slice(2).forEach((r, i) => {
                expect(r.getAttribute('role')).toBe('button');
                expect(r.querySelector('button')).toBeNull();
                expect(text(r.querySelector('.wg-chip'))).toBe(['Skipped', 'Taken'][i]);
                r.click();
                expect(modal.classList.contains('hidden')).toBe(false);
                expect(text(document.querySelector('#med-confirm-state [aria-pressed="true"]'))).toBe(['Skipped', 'Taken'][i]);
                document.getElementById('med-confirm-modal').classList.add('hidden');
            });
        });

        it('today\'s remaining doses never fold into the future block', async () => {
            const { document } = env;
            await load(normalDay());
            expect(document.querySelector('.wg-timeline__future .wg-tl-day[data-local-date="2026-10-23"]')).toBeNull();
        });
    });

    describe('local paging (TL2)', () => {
        it('Show 3 more days ahead adds three folded days above at once, farthest first — no fetch wait, no spinner', async () => {
            const { document, window } = env;
            const reads = serveRange(window, longRange());
            window.medications = MEDS;
            await window.loadTimeline({ anchor: true });
            expect(plannedDays(document)).toEqual(['2026-10-24']);
            const before = reads.length;
            button(document.querySelector('.wg-timeline__future'), 'Show 3 more days ahead').click();
            // Synchronously, before any read settles.
            expect(plannedDays(document)).toEqual(['2026-10-27', '2026-10-26', '2026-10-25', '2026-10-24']);
            expect(document.querySelector('.wg-tl-day[data-local-date="2026-10-27"]').getAttribute('aria-expanded')).toBe('false');
            expect(document.querySelector('#med-timeline-list .wg-skel')).toBeNull();
            // The window then widens by a local re-read.
            await vi.waitFor(() => expect(reads.length).toBeGreaterThan(before));
            const win = new URL(reads.filter((p) => p.includes('from='))[reads.filter((p) => p.includes('from=')).length - 1], 'https://x.test').searchParams;
            expect(Date.parse(win.get('to'))).toBe(NOW + 8 * DAY);
        });

        it('Show 3 earlier days adds exactly three days below at once, again and again, without scrolling', async () => {
            const { document, window } = env;
            const scrolled = [];
            window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
            const reads = serveRange(window, longRange());
            window.medications = MEDS;
            await window.loadTimeline();
            expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21']);
            button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days').click();
            expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21', '2026-10-20', '2026-10-19', '2026-10-18']);
            expect(text(document.querySelector('section[data-local-date="2026-10-18"] .wg-section__head .wg-meta'))).toBe('1 of 1 taken');
            expect(document.querySelector('#med-timeline-list .wg-skel')).toBeNull();
            // The window widens to a page beyond the shown days.
            await vi.waitFor(() => expect(reads.some((p) => p.includes(`from=${new Date(NOW - 9 * DAY).toISOString()}`))).toBe(true));
            await settle();
            await settle();
            button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days').click();
            expect(historyDays(document)).toHaveLength(8);
            expect(document.querySelector('section[data-local-date="2026-10-15"] .wg-timeline__row')).not.toBeNull();
            // The button stays at the bottom; the page never jumps.
            expect(text(document.getElementById('med-timeline-list').lastElementChild.lastElementChild)).toBe('Show 3 earlier days');
            expect(scrolled).toHaveLength(0);
        });

        it('the paging floor: no "Show 3 earlier days" below the day the first medication was created', async () => {
            const { document, window } = env;
            serveRange(window, []);
            window.medications = [{ ...MEDS[0], created_at: new Date(NOW - 5 * DAY).toISOString() }];
            await window.loadTimeline();
            const more = () => button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days');
            // Yesterday + the day before; 10-20 is still on or after the floor (10-18).
            expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21']);
            expect(more()).toBeDefined();
            more().click();
            await settle();
            await settle();
            expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21', '2026-10-20', '2026-10-19', '2026-10-18']);
            expect(more()).toBeUndefined();
            // A day inside the med's lifetime with nothing scheduled still says so.
            expect(text(document.querySelector('section[data-local-date="2026-10-18"] .wg-section__head .wg-meta'))).toBe('No doses');
        });

        it.each([
            '2026-10-20T00:00:00.000Z', // an older record; not 10-19 on a west zone's clock
            '2026-10-20T00:00+02:00', // bd med-69lj; not 10-19, its UTC date
        ])('the paging floor: dates are read as calendar days (start_date %s, created_at on the tracked zone), undated meds skipped', async (startDate) => {
            const { document, window } = env;
            const reads = serveRange(window, []);
            const more = () => button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days');
            // created_at 2026-10-22T22:30Z is already 10-23 in Berlin: it must not pull the floor down.
            window.medications = [
                { ...MEDS[0], start_date: startDate },
                { ...MEDS[1], created_at: '2026-10-22T22:30:00.000Z' },
                { ...MEDS[2] },
            ];
            await window.loadTimeline();
            // back=2: the day before is 10-20 = the floor, so still pageable; back=5 goes below.
            expect(more()).toBeDefined();
            more().click();
            await settle();
            await settle();
            expect(more()).toBeUndefined();
            expect(historyDays(document).pop()).toBe('2026-10-18');
            // One window read per load plus pending plus the intake-floor read once; paging adds window reads only.
            expect(reads.filter((p) => p.includes('status=taken,skipped'))).toHaveLength(1);
        });

        // Yesterday + the day before are shown; 10-20, the UTC date of the second value, is one day too many.
        it.each(['2026-10-21T00:00:00.000Z', '2026-10-21T00:00+02:00'])('the paging floor is the start day itself, not the day before (%s)', async (startDate) => {
            const { document, window } = env;
            serveRange(window, []);
            window.medications = [{ ...MEDS[0], start_date: startDate }];
            await window.loadTimeline();
            expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21']);
            expect(button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days')).toBeUndefined();
        });

        it('a failed intake-floor read leaves paging open and keeps the last known floor', async () => {
            const { document, window } = env;
            const old = berlin(1, '2026-09-23', '08:20', 'taken', { takenAt: '2026-09-23T06:25:00.000Z' });
            serveRange(window, [old]);
            window.medications = [{ ...MEDS[0], archived: true, created_at: new Date(NOW - 2 * DAY).toISOString() }];
            await window.loadTimeline({ anchor: true });
            const served = window.apiCall;
            window.apiCall = vi.fn(async (path) => (String(path).includes('status=taken,skipped') ? null : served(path)));
            await window.loadTimeline({ anchor: true });
            // Failed read: the earlier answer (2026-09-23) still stands, so day 31 back is hidden once reached.
            const more = () => button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days');
            let pages = 0;
            while (more() && pages < 15) {
                more().click();
                pages++;
                await settle();
                await settle();
            }
            expect(pages).toBe(10);
        });

        it('the paging floor reaches an archived medication\'s oldest stored intake', async () => {
            const { document, window } = env;
            const old = berlin(1, '2026-09-23', '08:20', 'taken', { takenAt: '2026-09-23T06:25:00.000Z' });
            serveRange(window, [old]);
            window.medications = [{ ...MEDS[0], archived: true, created_at: new Date(NOW - 2 * DAY).toISOString() }];
            await window.loadTimeline();
            const more = () => button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days');
            let pages = 0;
            while (more()) {
                more().click();
                pages++;
                await settle();
                await settle();
            }
            // back runs 2 -> 29 (button still shown: day 30 is the floor) -> 32 (gone).
            expect(pages).toBe(10);
            expect(historyDays(document)).toContain('2026-09-23');
            expect(document.querySelector('section[data-local-date="2026-09-23"] .wg-timeline__row')).not.toBeNull();
        });

        it('a revisit starts short again: default window, everything folded, opened at the top', async () => {
            const { document, window } = env;
            const scrolled = [];
            window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
            serveRange(window, longRange());
            window.medications = MEDS;
            await window.loadTimeline({ anchor: true });
            expect(scrolled.map((el) => el.id)).toEqual(['meds-view']);
            button(document.querySelector('.wg-timeline__future'), 'Show 3 more days ahead').click();
            document.querySelector('.wg-tl-day[data-local-date="2026-10-24"]').click();
            button(document.getElementById('med-timeline-list').lastElementChild, 'Show 3 earlier days').click();
            await settle();
            await settle();
            expect(historyDays(document)).toHaveLength(5);

            await window.loadTimeline({ anchor: true });
            expect(historyDays(document)).toEqual(['2026-10-22', '2026-10-21']);
            expect(plannedDays(document)).toEqual(['2026-10-24']);
            expect(document.querySelector('.wg-tl-day[aria-expanded="true"]')).toBeNull();
            expect(scrolled.map((el) => el.id)).toEqual(['meds-view', 'meds-view']);
        });

        it('Show 3 more days ahead stops at the projection\'s 30-day forecast', async () => {
            const { document, window } = env;
            serveRange(window, longRange({ ahead: 35 }));
            window.medications = MEDS;
            await window.loadTimeline({ anchor: true });
            const more = () => button(document.querySelector('.wg-timeline__future'), 'Show 3 more days ahead');
            for (let i = 0; i < 10; i++) {
                more().click();
                await settle();
            }
            await window.loadTimeline();
            expect(plannedDays(document)).toHaveLength(31);
            expect(more()).toBeUndefined();
        });

        it('nothing loads by itself: no IntersectionObserver is ever registered', async () => {
            const { window } = env;
            const observers = [];
            window.IntersectionObserver = class { constructor() { observers.push(this); } observe() {} disconnect() {} };
            serveRange(window, longRange({ back: 30 }));
            window.medications = MEDS;
            await window.loadTimeline({ anchor: true });
            expect(observers).toHaveLength(0);
        });
    });

    it('a skipped dose reads Skipped in the stale tone, never as taken', async () => {
        const { document } = env;
        await load([dose({ med: 4, at: '2026-10-23T11:00:00.000Z', localDate: '2026-10-23', localTime: '13:00', state: 'skipped' })]);
        const [row] = blockRows(document.querySelector('.wg-timeline__today'), 'Done');
        expect(row.querySelector('.wg-row__lead--stale')).not.toBeNull();
        expect(text(row.querySelector('.wg-chip--stale'))).toBe('Skipped');
    });

    it('list rows carry their occIds; upcoming rows are read-only, the rest are buttons, pending rows carry Skip / Take', async () => {
        const { document } = env;
        await load(normalDay());
        document.querySelector('.wg-tl-day').click();
        const all = Array.from(document.querySelectorAll('.wg-timeline__row')).filter((r) => !r.closest('.wg-tl-focus'));
        expect(all.length).toBeGreaterThan(0);
        all.forEach((row) => {
            expect(row.getAttribute('style')).toBeNull();
            const upcoming = row.dataset.state === 'upcoming';
            expect(row.getAttribute('role')).toBe(upcoming ? null : 'button');
            const pending = row.dataset.state === 'due' || row.dataset.state === 'snoozed';
            expect(Array.from(row.querySelectorAll('.wg-row__trail button')).map(text)).toEqual(pending ? ['Skip', 'Take'] : []);
        });
        document.querySelectorAll('#med-timeline-list [style]').forEach((el) => expect(el.getAttribute('style')).toBeNull());
    });

    describe('actions (MT3 / MT4, bd med-wi09.17)', () => {
        async function serve(fixture, opts) {
            env.window.medications = MEDS;
            const server = serveDoses(env.window, fixture, opts);
            await env.window.loadTimeline();
            return server;
        }
        const today = () => env.document.querySelector('.wg-timeline__today');
        const yesterday = () => env.document.querySelector('section[data-local-date="2026-10-22"]');
        const modalOpen = () => !env.document.getElementById('med-confirm-modal').classList.contains('hidden');

        it('Take on the focus card goes through applyOptimistic, flips in place before the POST resolves, and the next pending moves up', async () => {
            const fixture = normalDay();
            const server = await serve(fixture);
            const spy = vi.spyOn(env.window.DataStore, 'applyOptimistic');
            const [, focusRow] = card(env.document).querySelectorAll('.wg-timeline__row');
            const occIds = focusRow.dataset.occIds.split(' ');
            const release = server.hold();
            focusRow.querySelector('.wg-btn--primary').click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(1));
            expect(server.posts[0]).toEqual({ action: 'take', occ_ids: occIds });
            expect(spy.mock.calls.map(([key]) => key)).toEqual(expect.arrayContaining(['doses_timeline', 'doses_pending']));
            // Flipped while the POST is in flight — no reload: the taken dose
            // is in Done, the snoozed 08:20 (latest left) is the card now.
            expect(blockRows(today(), 'Done').some((r) => r.dataset.occIds.split(' ').includes(occIds[0]))).toBe(true);
            const [, nextUp] = card(env.document).querySelectorAll('.wg-timeline__row');
            expect(nextUp.dataset.state).toBe('snoozed');
            expect(text(card(env.document).querySelector('.wg-tl-focus__label .wg-meta'))).toBe('+1 more pending');
            release();
            await settle();
            await settle();
            expect(fixture.find((r) => r.occId === occIds[0]).state).toBe('taken');
            expect(card(env.document).querySelectorAll('.wg-timeline__row')[1].dataset.state).toBe('snoozed');
        });

        it('Take on "Next today" inside the window takes that dose through the same act route, and clears it from Today\'s next-intake card', async () => {
            env.window.Date.now = () => Date.parse('2026-10-23T18:45:00.000Z'); // 45 min before 21:30 Berlin
            installApiCache(env.window);
            await env.window.DataStore.setCachedWithTags('next_intake', {
                scheduled_at: '2026-10-23T19:30:00.000Z', medication_ids: [2, 3], medication_names: ['Lercanidipin', 'Metformin'],
            }, ['medications', 'history']);
            const fixture = normalDay();
            const server = await serve(fixture);
            const next = card(env.document).querySelectorAll('.wg-timeline__row')[0];
            const occIds = next.dataset.occIds.split(' ');
            button(next, 'Take 2').click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(1));
            expect(server.posts[0]).toEqual({ action: 'take', occ_ids: occIds });
            await vi.waitFor(async () => expect(await env.window.DataStore.getCached('next_intake'))
                .toEqual({ scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: '2026-10-23T19:30:00.000Z' }));
        });

        // bd med-s2q8 (breakage review + Argus): an older tab's partial clear
        // leaves per-med times out of step with the ids. An Undo puts its dose
        // back without dropping the card's remaining member, whose time is
        // then unknown (null) — never guessed from the stale list — and a
        // Take of that member names the card's slot, as the older tab would.
        it('Undo onto a card whose per-med times are out of step keeps every member, the unknown time as null', async () => {
            env.window.Date.now = () => Date.parse('2026-10-23T18:45:00.000Z');
            installApiCache(env.window);
            await env.window.DataStore.setCachedWithTags('next_intake', {
                scheduled_at: '2026-10-23T19:30:00.000Z', medication_ids: [3], medication_names: ['Metformin'],
                medication_scheduled_at: ['2026-10-23T19:30:00.000Z', '2026-10-23T19:30:00.000Z'],
                cleared_doses: [{ medication_id: 2, medication_name: 'Lercanidipin', scheduled_at: '2026-10-23T19:30:00.000Z' }],
            }, ['medications', 'history']);
            const fixture = normalDay();
            const server = await serve(fixture);
            const occ2 = fixture.find((r) => r.medId === '2' && r.plannedAt === '2026-10-23T19:30:00.000Z').occId;
            await env.window._tlAct('undo', [{ occIds: [occ2] }]);
            expect(server.posts).toHaveLength(1);
            await vi.waitFor(async () => expect(await env.window.DataStore.getCached('next_intake')).toEqual({
                scheduled_at: '2026-10-23T19:30:00.000Z', medication_ids: [3, 2], medication_names: ['Metformin', 'Lercanidipin'],
                medication_scheduled_at: [null, '2026-10-23T19:30:00.000Z'],
            }));
            // Taking Metformin at the card's slot clears it; its unknown time is
            // not recorded, so Today's fallback keeps the heuristic for it.
            const settleNext = await env.window._optimisticNextIntake([{ occId: 'x', medId: 3, plannedAt: '2026-10-23T19:30:00.000Z' }]);
            await settleNext(new Set());
            expect(await env.window.DataStore.getCached('next_intake')).toEqual({
                scheduled_at: '2026-10-23T19:30:00.000Z', medication_ids: [2], medication_names: ['Lercanidipin'],
                medication_scheduled_at: ['2026-10-23T19:30:00.000Z'], cleared_doses: [],
            });
        });

        // Breakage review: a back-logged dose from before a cleared card's slot
        // is not listed, so Today's fallback never skips on its account.
        it('a Take from before a cleared card\'s slot leaves its cleared doses as they were', async () => {
            installApiCache(env.window);
            const cardValue = { scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: '2026-10-23T19:30:00.000Z', cleared_doses: [] };
            await env.window.DataStore.setCachedWithTags('next_intake', cardValue, ['medications', 'history']);
            const settleNext = await env.window._optimisticNextIntake([{ occId: 'x', medId: 2, plannedAt: '2026-10-22T19:30:00.000Z' }]);
            await settleNext(new Set());
            expect(await env.window.DataStore.getCached('next_intake')).toEqual(cardValue);
        });

        // bd med-s2q8: a card grouping 21:30 + 21:35 (each med's own instant
        // carried) taken one dose at a time — each matches the card by its
        // own instant and the clears add up into cleared_doses, which Today's
        // offline fallback skips exactly.
        it('successive Takes of a grouped card\'s doses minutes apart each clear their own dose', async () => {
            env.window.Date.now = () => Date.parse('2026-10-23T18:45:00.000Z');
            installApiCache(env.window);
            await env.window.DataStore.setCachedWithTags('next_intake', {
                scheduled_at: '2026-10-23T19:30:00.000Z', medication_ids: [2, 3], medication_names: ['Lercanidipin', 'Metformin'],
                medication_scheduled_at: ['2026-10-23T19:30:00.000Z', '2026-10-23T19:35:00.000Z'],
            }, ['medications', 'history']);
            const fixture = normalDay().map((r) => (r.medId === '3' && r.plannedAt === '2026-10-23T19:30:00.000Z'
                ? dose({ med: 3, at: '2026-10-23T19:35:00.000Z', localDate: '2026-10-23', localTime: '21:35', state: 'upcoming' })
                : r));
            const server = await serve(fixture);
            const pause = holdTapPause(env.window);
            const nextRow = () => card(env.document).querySelectorAll('.wg-timeline__row')[0];
            button(nextRow(), 'Take').click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(1));
            await vi.waitFor(async () => expect(await env.window.DataStore.getCached('next_intake')).toEqual({
                scheduled_at: '2026-10-23T19:30:00.000Z', medication_ids: [3], medication_names: ['Metformin'],
                medication_scheduled_at: ['2026-10-23T19:35:00.000Z'],
                cleared_doses: [{ medication_id: 2, medication_name: 'Lercanidipin', scheduled_at: '2026-10-23T19:30:00.000Z' }],
            }));
            await settle();
            await vi.waitFor(() => expect(nextRow().dataset.occIds).toBe(fixture.find((r) => r.medId === '3' && r.plannedAt === '2026-10-23T19:35:00.000Z').occId));
            pause.end();
            button(nextRow(), 'Take').click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(2));
            await vi.waitFor(async () => expect(await env.window.DataStore.getCached('next_intake')).toEqual({
                scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: '2026-10-23T19:30:00.000Z',
                cleared_doses: [
                    { medication_id: 2, medication_name: 'Lercanidipin', scheduled_at: '2026-10-23T19:30:00.000Z' },
                    { medication_id: 3, medication_name: 'Metformin', scheduled_at: '2026-10-23T19:35:00.000Z' },
                ],
            }));
        });

        // bd med-wt2q: at 01:40 a one-tap Take on "Next today" took the 08:20
        // doses 6h40m early. Outside the window the row opens the take sheet.
        it('"Next today" outside the window: a row tap opens the take sheet with "Due at 21:30. Mark taken now?", nothing posted until Take', async () => {
            const fixture = normalDay();
            const server = await serve(fixture);
            const pause = holdTapPause(env.window);
            const next = card(env.document).querySelectorAll('.wg-timeline__row')[0];
            const occIds = next.dataset.occIds.split(' ');
            expect(next.querySelector('button')).toBeNull();
            next.click();
            expect(modalOpen()).toBe(true);
            expect(server.posts).toEqual([]);
            expect(text(env.document.querySelector('#med-confirm-hint [data-early-take]'))).toBe('Due at 21:30. Mark taken now?');
            expect(env.document.getElementById('med-confirm-snooze-btn').classList.contains('hidden')).toBe(true);
            expect(env.document.getElementById('med-confirm-skip-btn').classList.contains('hidden')).toBe(true);
            expect(text(env.document.getElementById('med-confirm-action-btn'))).toBe('Take 2');
            await env.window.confirmSelectedMedications();
            expect(server.posts).toEqual([{ action: 'take', occ_ids: occIds }]);
            // The note belongs to that sheet only.
            pause.end();
            yesterday().querySelector('.wg-timeline__row[data-state="due"]').click();
            expect(env.document.querySelector('#med-confirm-hint [data-early-take]')).toBeNull();
        });

        // testscenarios/common/med-second-tap.yaml (bd med-jr5c): the next dose
        // moves up under the finger, so a quick second tap took that one too.
        describe('the tap pause after a Take or Skip', () => {
            const threeSlots = () => [
                berlin(1, '2026-10-22', '08:20', 'due'),
                berlin(2, '2026-10-23', '08:20', 'due'),
                berlin(3, '2026-10-23', '13:00', 'due'),
            ];
            const dueRow = () => card(env.document).querySelector('.wg-timeline__row[data-state="due"]');
            const press = (label) => button(dueRow(), label);
            // The buttons and, for a screen reader, the tappable rows.
            const pausedButtons = () => [...env.document.querySelectorAll('#med-timeline-list .wg-btn, #med-timeline-list .wg-timeline__row[role="button"]')]
                .filter((b) => b.closest('.wg-timeline__row, .wg-timeline__bulk'))
                .map((b) => b.getAttribute('aria-disabled'));

            it.each([
                ['two taps on Take', 'Take', ['Take']],
                ['three taps on Take', 'Take', ['Take', 'Take']],
                ['two taps on Skip', 'Skip', ['Skip']],
                ['Take, then Skip', 'Take', ['Skip']],
            ])('%s write one dose; one tap after the pause writes the next', async (_name, first, then) => {
                const fixture = threeSlots();
                const [, morning, noon] = fixture.map((r) => r.occId);
                const server = await serve(fixture);
                const pause = holdTapPause(env.window);
                press(first).click();
                await vi.waitFor(() => expect(dueRow().dataset.occIds).toBe(morning));
                then.forEach((label) => press(label).click());
                await settle();
                await settle();
                then.forEach((label) => press(label).click()); // after the save's own reload too
                const action = first.toLowerCase();
                expect(server.posts).toEqual([{ action, occ_ids: [noon] }]);
                const starts = pause.starts();
                pause.end();
                await settle();
                // No tap was kept, none renewed the pause.
                expect(server.posts).toHaveLength(1);
                expect(pause.starts()).toBe(starts);
                press(first).click();
                await vi.waitFor(() => expect(server.posts).toHaveLength(2));
                expect(server.posts[1]).toEqual({ action, occ_ids: [morning] });
            });

            it('every Take, Skip, bulk pair and row ignores taps, Enter and Space; a redraw neither ends nor renews it', async () => {
                const server = await serve([...pileUp(), berlin(4, '2026-10-23', '13:00', 'due'), berlin(3, '2026-10-23', '12:00', 'due')]);
                const pause = holdTapPause(env.window);
                expect(pausedButtons().every((v) => v === null)).toBe(true); // opens without a pause
                press('Take').click();
                await vi.waitFor(() => expect(server.posts).toHaveLength(1));
                await settle();
                await settle();
                const starts = pause.starts();
                await env.window.loadTimeline(); // as a sync or the dose clock does
                expect(pausedButtons().length).toBeGreaterThan(4);
                expect(pausedButtons().every((v) => v === 'true')).toBe(true);
                env.document.querySelectorAll('#med-timeline-list .wg-timeline__row, #med-timeline-list .wg-timeline__row .wg-btn, #med-timeline-list .wg-timeline__bulk .wg-btn').forEach((el) => {
                    el.click();
                    ['Enter', ' '].forEach((key) => el.dispatchEvent(new env.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
                });
                await settle();
                expect(server.posts).toHaveLength(1);
                expect(modalOpen()).toBe(false);
                expect(pause.starts()).toBe(starts);
                // The focus stays where it was, and Tab is not swallowed.
                const kept = press('Take');
                kept.focus();
                const tab = new env.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
                kept.dispatchEvent(tab);
                expect(tab.defaultPrevented).toBe(false);
                pause.end();
                expect(env.document.activeElement).toBe(kept);
                expect(pausedButtons().every((v) => v === null)).toBe(true);
                dueRow().click();
                expect(modalOpen()).toBe(true);
            });

            it('a refused Take comes back paused, and takes again after the pause', async () => {
                const fixture = threeSlots();
                const noon = fixture[2].occId;
                const server = await serve(fixture, { fail: true });
                env.window.safeAlert = vi.fn();
                const pause = holdTapPause(env.window);
                press('Take').click();
                await vi.waitFor(() => expect(env.window.safeAlert).toHaveBeenCalled());
                await vi.waitFor(() => expect(dueRow().dataset.occIds).toBe(noon));
                press('Take').click();
                await settle();
                expect(server.posts).toHaveLength(1);
                pause.end();
                press('Take').click();
                await vi.waitFor(() => expect(server.posts).toHaveLength(2));
                expect(server.posts[1].occ_ids).toEqual([noon]);
            });

            // WebView 124 on a slow emulator: the page was busy across the end
            // of the pause and got a tap made 0.9 s after the first only then.
            // The pause ended a moment ago; `at` is on performance.now()'s clock,
            // as a browser's timeStamp is (jsdom's is not).
            const justAfterPause = async () => {
                const server = await serve(threeSlots());
                const pause = holdTapPause(env.window);
                press('Take').click();
                await vi.waitFor(() => expect(server.posts).toHaveLength(1));
                await settle();
                await settle();
                const clock = vi.spyOn(env.window.performance, 'now');
                clock.mockReturnValue(10000);
                pause.end();
                clock.mockReturnValue(10200);
                const fire = async (Type, name, at, init = {}, pointer = {}, target = press('Take')) => {
                    const e = Object.assign(new env.window[Type](name, { bubbles: true, cancelable: true, ...init }), { isPrimary: true, pointerType: 'touch', ...pointer });
                    Object.defineProperty(e, 'timeStamp', { value: at });
                    target.dispatchEvent(e);
                    await settle();
                };
                return { server, clock, fire };
            };

            it('a press made in the pause but delivered after it does nothing: a late click, a finger down in it and up after it, a late key', async () => {
                const { server, fire } = await justAfterPause();
                await fire('MouseEvent', 'click', 9400, { detail: 1 });
                await fire('MouseEvent', 'pointerdown', 9950);
                await fire('MouseEvent', 'click', 10100, { detail: 1 });
                // A second finger while the first is down changes nothing.
                await fire('MouseEvent', 'pointerdown', 9960);
                await fire('MouseEvent', 'pointerdown', 10050, {}, { isPrimary: false });
                await fire('MouseEvent', 'pointercancel', 10060, {}, { isPrimary: false });
                await fire('MouseEvent', 'click', 10110, { detail: 1 });
                // Nor does a mouse click elsewhere; an older WebView's click does not name its pointer.
                for (const named of [true, false]) {
                    const click = (pointerType) => (named ? { pointerType } : { pointerType: undefined });
                    const mouse = { pointerType: 'mouse' };
                    await fire('MouseEvent', 'pointerdown', 9970);
                    await fire('MouseEvent', 'pointerdown', 10050, {}, mouse, env.document.body);
                    await fire('MouseEvent', 'pointerup', 10060, {}, mouse, env.document.body);
                    await fire('MouseEvent', 'click', 10060, { detail: 1 }, click('mouse'), env.document.body);
                    await fire('MouseEvent', 'pointerup', 10110);
                    await fire('MouseEvent', 'click', 10110, { detail: 1 }, click('touch'));
                }
                const key = new env.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
                Object.defineProperty(key, 'timeStamp', { value: 9400 });
                press('Take').dispatchEvent(key);
                expect(key.defaultPrevented).toBe(true);
                expect(server.posts).toHaveLength(1);
                // The next finger goes down after the pause.
                await fire('MouseEvent', 'pointerdown', 10150);
                await fire('MouseEvent', 'click', 10180, { detail: 1 });
                expect(server.posts).toHaveLength(2);
            });

            it('a finger that goes down in the pause and is held long after it does nothing', async () => {
                const { server, clock, fire } = await justAfterPause();
                await fire('MouseEvent', 'pointerdown', 9950);
                clock.mockReturnValue(60000);
                await fire('MouseEvent', 'pointerup', 59990);
                await fire('MouseEvent', 'click', 59990, { detail: 1 });
                expect(server.posts).toHaveLength(1);
                await fire('MouseEvent', 'click', 59995, { detail: 1 });
                expect(server.posts).toHaveLength(2);
            });

            // #1909's device runs had clicks of held presses without a touchend.
            it('a held press whose lift the page missed does nothing when it clicks 3 s after it went down', async () => {
                const { server, clock, fire } = await justAfterPause();
                await fire('MouseEvent', 'pointerdown', 9950);
                clock.mockReturnValue(12950);
                await fire('MouseEvent', 'click', 12950, { detail: 1 });
                expect(server.posts).toHaveLength(1);
            });

            it('a held press whose click a busy page gets almost 3 s after the lift does nothing', async () => {
                const { server, clock, fire } = await justAfterPause();
                await fire('MouseEvent', 'pointerdown', 9950);
                clock.mockReturnValue(12000);
                await fire('MouseEvent', 'pointerup', 12000);
                clock.mockReturnValue(15000);
                await fire('MouseEvent', 'click', 12005, { detail: 1 });
                expect(server.posts).toHaveLength(1);
            });

            // Without a usable time of its own a click counts as made when it arrives.
            it.each([['0', 0], ['missing', undefined], ['NaN', NaN], ['a Date', NOW], ['behind the finger-down', 5]])(
                'a click whose timeStamp is %s belongs to a lift just before it, not to one long over', async (_name, at) => {
                    const { server, clock, fire } = await justAfterPause();
                    await fire('MouseEvent', 'pointerdown', 9950);
                    await fire('MouseEvent', 'pointerup', 10190);
                    await fire('MouseEvent', 'click', at, { detail: 1 });
                    expect(server.posts).toHaveLength(1);
                    await fire('MouseEvent', 'pointerdown', 9950);
                    await fire('MouseEvent', 'pointerup', 10190);
                    clock.mockReturnValue(60000);
                    await fire('MouseEvent', 'click', at, { detail: 1 });
                    expect(server.posts).toHaveLength(2);
                },
            );

            it('a click long after a lift that made none is not that finger\'s, also when it does not name its pointer', async () => {
                const { server, clock, fire } = await justAfterPause();
                await fire('MouseEvent', 'pointerdown', 9950);
                await fire('MouseEvent', 'pointerup', 9990);
                clock.mockReturnValue(11300);
                await fire('MouseEvent', 'click', 11290, { detail: 1 }, { pointerType: undefined });
                expect(server.posts).toHaveLength(2);
            });

            it.each([
                ['no timeStamp', undefined, 0],
                ['timeStamp 0', 0, 0],
                ['timeStamp NaN', NaN, 0],
                ['a Date timeStamp', NOW, 1],
                ['a click without its own pointerdown, after a tap in the pause', 10190, 1, 'clicked'],
                ['a click no pointer made, a finger having gone down in the pause', 10190, 0, true],
                ['a click without its own pointerdown, 15 s after a finger down in the pause whose lift never came', 24950, 1, true, 24950],
                ['the same after the phone slept, the click\'s clock 10 s behind', 15000, 1, true, 25000],
                ['a clock left behind by a sleeping phone', 5, 1, false, 11600],
            ])('a press after the pause always works: %s', async (_name, at, detail, downInPause = false, now = 10200) => {
                const { server, clock, fire } = await justAfterPause();
                if (downInPause) await fire('MouseEvent', 'pointerdown', 9950);
                if (downInPause === 'clicked') await fire('MouseEvent', 'click', 9960, { detail: 1 });
                clock.mockReturnValue(now);
                await fire('MouseEvent', 'click', at, { detail });
                await vi.waitFor(() => expect(server.posts).toHaveLength(2));
            });

            it.each([
                ['Enter', { detail: 0 }, { pointerType: '' }],
                ['a click that does not name its pointer', { detail: 1 }, { pointerType: undefined }],
                ['a click of a type that never went down', { detail: 1 }, { pointerType: 'pen' }],
            ])('a finger down in the pause that scrolls away does not hold up what follows: %s', async (name, init, pointer) => {
                const { server, fire } = await justAfterPause();
                await fire('MouseEvent', 'pointerdown', 9950);
                await fire('MouseEvent', 'pointercancel', 9990);
                if (name === 'Enter') await fire('KeyboardEvent', 'keydown', 10190, { key: 'Enter' });
                await fire('MouseEvent', 'click', 10190, init, pointer);
                expect(server.posts).toHaveLength(2);
            });

            // A lift without a click (the finger slid off the button) leaves no time behind for these either.
            it.each([
                ['Enter', { detail: 0 }, { pointerType: '' }],
                ['a click without a pointer', { detail: 1 }, { pointerType: '' }],
            ])('a finger lifted without a click does not hold up what follows: %s', async (_name, init, pointer) => {
                const { server, fire } = await justAfterPause();
                await fire('MouseEvent', 'pointerdown', 9950);
                await fire('MouseEvent', 'pointerup', 9990);
                await fire('MouseEvent', 'click', 10190, init, pointer);
                expect(server.posts).toHaveLength(2);
            });

            it.each([
                ['Take', () => env.window.confirmSelectedMedications()],
                ['Skip', () => env.window.skipSelectedMedications()],
                ['Snooze', () => env.window.snoozeMedicationConfirm()],
                ['An edit', () => {
                    env.document.querySelector('#med-confirm-state [data-dose-state="pending"]').click();
                    return env.window.updateIntakeHistory();
                }, 'taken'],
            ])('%s in the dose sheet: the page behind is paused when a slow save closes it', async (_name, act, state = 'due') => {
                const server = await serve([...threeSlots(), berlin(4, '2026-10-22', '13:00', 'taken', { takenAt: '2026-10-22T11:02:00.000Z' })]);
                const pause = holdTapPause(env.window);
                env.document.querySelector(`#med-timeline-list .wg-timeline__row[data-state="${state}"]`).click();
                expect(modalOpen()).toBe(true);
                const release = server.hold();
                const done = act();
                await vi.waitFor(() => expect(server.posts).toHaveLength(1));
                pause.end(); // the save outlasts the first pause
                release();
                await done;
                expect(modalOpen()).toBe(false);
                const take = button(card(env.document), 'Take');
                take.click();
                take.closest('.wg-timeline__row').click();
                await settle();
                expect(server.posts).toHaveLength(1);
                expect(modalOpen()).toBe(false);
            });
        });

        it('row Skip on a History day\'s pending dose skips that dose, and a failed write rolls the row back', async () => {
            const fixture = normalDay();
            await serve(fixture, { fail: true });
            env.window.safeAlert = vi.fn();
            const due = yesterday().querySelector('.wg-timeline__row[data-state="due"]');
            const occId = due.dataset.occIds;
            button(due, 'Skip').click();
            await vi.waitFor(() => expect(env.window.apiCall).toHaveBeenCalledWith('/api/doses/act', 'POST', { action: 'skip', occ_ids: [occId] }));
            await settle();
            await settle();
            expect(env.document.querySelector(`.wg-timeline__row[data-occ-ids~="${occId}"]`).dataset.state).toBe('due');
            expect(env.window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/^Couldn't update: Allopurinol 08:20( AM)?\. Please try again\.$/));

            // A caller's own row goes before the timeline's: the time in the zone that page shows (bd med-jza7).
            const row = fixture.find((r) => r.occId === occId);
            await env.window._tlAct('skip', [{ occIds: [occId] }], [{ occId, medId: row.medId, plannedAt: row.plannedAt, tz: 'UTC' }]);
            expect(env.window.safeAlert).toHaveBeenLastCalledWith(expect.stringMatching(/^Couldn't update: Allopurinol 06:20( AM)?\. /));
        });

        // bd med-2l38: one refused id used to roll the whole batch back, so the
        // doses that landed showed due again until the next read.
        it('a partly refused batch keeps the doses that landed and returns only the refused one, named', async () => {
            const fixture = pileUp();
            const refused = fixture[1].occId; // Lercanidipin 08:20
            installApiCache(env.window);
            const server = await serve(fixture, { refuse: [refused] });
            env.window.safeAlert = vi.fn();
            // The re-read after the write does not answer: what shows is the
            // write's own settle, not a refetch.
            const answer = env.window.apiCall;
            env.window.apiCall = vi.fn(async (p, m, b) => (m === 'POST' ? answer(p, m, b) : null));
            button(yesterday(), 'Mark all taken').click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(2));
            await vi.waitFor(() => expect(env.window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/^Couldn't update: Lercanidipin 08:20( AM)?\. Please try again\.$/)));
            await settle();
            const state = (id) => env.document.querySelector(`.wg-timeline__row[data-occ-ids~="${id}"]`).dataset.state;
            expect(state(refused)).toBe('due');
            fixture.slice(0, 6).filter((r) => r.occId !== refused).forEach((r) => expect(state(r.occId)).toBe('taken'));
            expect((await env.window.readCachedPendingDoses()).filter((r) => r.state === 'due').map((r) => r.occId)).toEqual([refused]);
        });

        it('tapping a pending row opens the take sheet (M2) on its own occIds; Take at a picked time posts that time', async () => {
            const fixture = normalDay();
            const server = await serve(fixture);
            const due = yesterday().querySelector('.wg-timeline__row[data-state="due"]');
            due.click();
            expect(modalOpen()).toBe(true);
            expect(env.document.getElementById('med-confirm-eyebrow').textContent).toBe('Time for meds');
            expect(env.document.getElementById('med-confirm-state').classList.contains('hidden')).toBe(true);
            expect(env.document.getElementById('med-confirm-skip-btn').classList.contains('hidden')).toBe(false);
            expect(env.document.getElementById('med-confirm-snooze-btn').classList.contains('hidden')).toBe(false);
            const input = env.document.getElementById('med-confirm-datetime');
            input.value = '2026-10-22T08:40';
            input.dispatchEvent(new env.window.Event('change'));
            await env.window.confirmSelectedMedications();
            expect(server.posts).toEqual([{ action: 'take', occ_ids: [due.dataset.occIds], taken_at: new Date('2026-10-22T08:40').toISOString() }]);
        });

        it('M2 Snooze 10m snoozes the sheet\'s own occIds and shows "Snoozed until HH:MM" before the POST resolves (bd med-4j49)', async () => {
            const fixture = normalDay();
            const server = await serve(fixture);
            const dated = yesterday().querySelector('.wg-timeline__row[data-state="due"]');
            const occId = dated.dataset.occIds;
            dated.click();
            const release = server.hold();
            const done$ = env.window.snoozeMedicationConfirm();
            await vi.waitFor(() => expect(server.posts).toHaveLength(1));
            expect(server.posts[0]).toEqual({ action: 'snooze', occ_ids: [occId], minutes: 10 });
            // 12:49 UTC + 10 min, on the Berlin clock.
            const row = () => env.document.querySelector(`.wg-timeline__row[data-occ-ids~="${occId}"]`);
            expect(row().dataset.state).toBe('snoozed');
            expect(text(row().querySelector('.wg-chip--pending'))).toBe('Snoozed until 14:59');
            release();
            await done$;
            expect(modalOpen()).toBe(false);
            await settle();
            expect(fixture.find((r) => r.occId === occId).state).toBe('snoozed');
            expect(text(row().querySelector('.wg-chip--pending'))).toBe('Snoozed until 14:59');
        });

        it('a failed M2 snooze rolls the row back to due', async () => {
            const fixture = normalDay();
            await serve(fixture, { fail: true });
            const dated = yesterday().querySelector('.wg-timeline__row[data-state="due"]');
            const occId = dated.dataset.occIds;
            dated.click();
            await env.window.snoozeMedicationConfirm();
            await settle();
            expect(env.document.querySelector(`.wg-timeline__row[data-occ-ids~="${occId}"]`).dataset.state).toBe('due');
        });

        it('tapping a taken row opens the sheet in edit mode (MT3); Not taken undoes that dose in place', async () => {
            const fixture = normalDay();
            const server = await serve(fixture);
            const [done] = blockRows(today(), 'Done');
            const occId = done.dataset.occIds;
            done.click();
            expect(modalOpen()).toBe(true);
            expect(env.document.getElementById('med-confirm-eyebrow').textContent).toBe('Edit intake');
            const seg = env.document.getElementById('med-confirm-state');
            expect(seg.classList.contains('hidden')).toBe(false);
            expect(Array.from(seg.querySelectorAll('.wg-seg__opt')).map(text)).toEqual(['Taken', 'Skipped', 'Not taken']);
            expect(text(seg.querySelector('[aria-pressed="true"]'))).toBe('Taken');
            // The time row starts at the dose's taken time.
            expect(env.document.getElementById('med-confirm-datetime').value).toBe(env.window.formatDateTimeLocalForInput('2026-10-23T06:24:00.000Z'));

            seg.querySelector('[data-dose-state="pending"]').click();
            expect(env.document.getElementById('med-confirm-time-edit').classList.contains('hidden')).toBe(true);
            const release = server.hold();
            const done$ = env.window.updateIntakeHistory();
            await vi.waitFor(() => expect(server.posts).toHaveLength(1));
            expect(server.posts[0]).toEqual({ action: 'undo', occ_ids: [occId] });
            expect(env.document.querySelector(`.wg-timeline__row[data-occ-ids~="${occId}"]`).dataset.state).toBe('due');
            release();
            await done$;
            await settle();
            expect(env.document.querySelector(`.wg-timeline__row[data-occ-ids~="${occId}"]`).dataset.state).toBe('due');
        });

        it('a dose of tomorrow taken today: the sheet keeps its time, Not taken makes it a planned row again at once (bd med-8mv2)', async () => {
            const takenAt = '2026-10-23T08:00:00.000Z';
            const server = await serve([berlin(1, '2026-10-24', '08:20', 'taken', { takenAt }), berlin(2, '2026-10-24', '21:30', 'upcoming')]);
            const { document, window } = env;
            document.querySelector('.wg-tl-day[data-local-date="2026-10-24"]').click();
            const row = () => document.querySelectorAll('.wg-timeline__future .wg-timeline__row')[1];
            const occId = row().dataset.occIds;
            const input = document.getElementById('med-confirm-datetime');

            row().click();
            expect(input.value).toBe(window.formatDateTimeLocalForInput(takenAt));
            expect(input.checkValidity()).toBe(true);
            await window.updateIntakeHistory(); // saved as it was: nothing to write
            expect(modalOpen()).toBe(false);
            expect(server.posts).toEqual([]);

            row().click();
            document.querySelector('#med-confirm-state [data-dose-state="pending"]').click();
            const release = server.hold();
            const saving = window.updateIntakeHistory();
            await vi.waitFor(() => expect(server.posts).toEqual([{ action: 'undo', occ_ids: [occId] }]));
            expect(row().dataset.state).toBe('upcoming');
            expect(row().getAttribute('role')).toBeNull();
            expect(row().querySelector('.wg-chip')).toBeNull();
            expect(text(document.querySelector('.wg-tl-day .wg-row__meta'))).toBe('2 doses · first 08:20');
            release();
            await saving;
        });

        it('a skipped row edited to Taken is undone, then taken at the picked time', async () => {
            const fixture = [dose({ med: 4, at: '2026-10-23T11:00:00.000Z', localDate: '2026-10-23', localTime: '13:00', state: 'skipped' })];
            const server = await serve(fixture);
            blockRows(today(), 'Done')[0].click();
            expect(text(env.document.querySelector('#med-confirm-state [aria-pressed="true"]'))).toBe('Skipped');
            env.document.querySelector('#med-confirm-state [data-dose-state="taken"]').click();
            env.document.getElementById('med-confirm-datetime').value = '2026-10-23T13:05';
            await env.window.updateIntakeHistory();
            const at = new Date('2026-10-23T13:05').toISOString();
            expect(server.posts).toEqual([
                { action: 'undo', occ_ids: [fixture[0].occId] },
                { action: 'take', occ_ids: [fixture[0].occId], taken_at: at },
            ]);
            await settle();
            expect(blockRows(today(), 'Done')[0].dataset.state).toBe('taken');
        });

        it('MT4 · pile-up: a History day with pending doses gets one Mark all taken / Skip all pair, under its own head only', async () => {
            await serve(pileUp());
            const own = yesterday();
            expect(text(own.querySelector('.wg-section__head .wg-meta'))).toBe('6 pending');
            expect(Array.from(own.querySelectorAll('.wg-timeline__bulk button')).map(text)).toEqual(['Mark all taken', 'Skip all']);
            expect(own.querySelector('.wg-timeline__bulk .wg-btn--ghost')).not.toBeNull();
            expect(today().querySelector('.wg-timeline__bulk')).toBeNull();
            expect(env.document.querySelectorAll('.wg-timeline__bulk')).toHaveLength(1);
        });

        it('Mark all taken writes each dose\'s planned time on only that day\'s pending occIds, and a repeat is a no-op', async () => {
            const fixture = pileUp();
            const server = await serve(fixture);
            const pendingIds = fixture.filter((r) => r.localDate === '2026-10-22' && r.state === 'due');
            const bulk = yesterday().querySelector('.wg-timeline__bulk .wg-btn:not(.wg-btn--ghost)');
            bulk.click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(2));
            const byTime = (at) => pendingIds.filter((r) => r.plannedAt === at).map((r) => r.occId);
            expect(server.posts).toEqual([
                { action: 'take', occ_ids: byTime('2026-10-22T06:20:00.000Z'), taken_at: '2026-10-22T06:20:00.000Z' },
                { action: 'take', occ_ids: byTime('2026-10-22T19:30:00.000Z'), taken_at: '2026-10-22T19:30:00.000Z' },
            ]);
            await settle();
            await settle();
            const own = yesterday();
            expect(Array.from(own.querySelectorAll('.wg-timeline__row')).every((r) => r.dataset.state === 'taken')).toBe(true);
            expect(own.querySelector('.wg-timeline__bulk')).toBeNull();
            expect(fixture.find((r) => r.localTime === '13:00').takenAt).toBe('2026-10-22T11:02:00.000Z');

            // The stale button again: nothing is pending, nothing is sent.
            bulk.click();
            await settle();
            expect(server.posts).toHaveLength(2);
        });

        it('bulk is confirmed by an undo toast (8 s) whose Undo restores exactly those doses to due', async () => {
            env.cleanup();
            env = loadFrontendEnv({ withSync: true });
            env.window.Date.now = () => NOW;
            env.window.loadMeds = async () => {};
            const fixture = pileUp();
            const server = await serve(fixture);
            const pause = holdTapPause(env.window);
            const skipIds = fixture.filter((r) => r.localDate === '2026-10-22' && r.state === 'due').map((r) => r.occId);
            yesterday().querySelector('.wg-timeline__bulk .wg-btn--ghost').click();
            const toast = await vi.waitFor(() => {
                const t = env.document.querySelector('.wg-toasts .wg-toast');
                expect(t).not.toBeNull();
                return t;
            });
            expect(server.posts).toEqual([{ action: 'skip', occ_ids: skipIds }]);
            expect(toast.classList.contains('wg-toast--ok')).toBe(true);
            expect(toast.querySelector('.wg-toast__text').firstChild.textContent).toBe('6 doses skipped');
            expect(text(toast.querySelector('.wg-toast__text small'))).toBe('Thu 22.10');
            // Dead at first: it can come up under the finger (bd med-jr5c).
            toast.querySelector('.wg-toast__undo').click();
            await settle();
            expect(server.posts).toHaveLength(1);
            pause.end();
            toast.querySelector('.wg-toast__undo').click();
            await vi.waitFor(() => expect(server.posts).toHaveLength(2));
            expect(server.posts[1]).toEqual({ action: 'undo', occ_ids: skipIds });
            await settle();
            await settle();
            // Back to due: the latest group leads the card again, the rest in its day.
            expect(Array.from(env.document.querySelectorAll('#med-timeline-list .wg-timeline__row[data-state="due"]'))
                .flatMap((r) => r.dataset.occIds.split(' ')).sort()).toEqual([...skipIds].sort());
        });
    });

    it('MT6: an out-of-date reminder lands on the timeline at the med, quoting its time + zone, nothing selected or logged', async () => {
        const { window, document } = env;
        const scrolled = [];
        window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
        window.medications = MEDS;
        const server = serveDoses(window, normalDay());
        window.showMedsReminderOutOfDate({ medId: 3, scheduled: '2026-10-23T06:20:00.000Z', tz: 'America/New_York' });
        const note = await vi.waitFor(() => {
            const n = document.querySelector('#med-timeline-list .wg-note--warn.wg-timeline__stale');
            expect(n).not.toBeNull();
            return n;
        });
        expect(text(note.querySelector('.wg-note__body span'))).toBe('Reminder for 02:20 New York is out of date. Pick the dose you mean.');
        expect(document.getElementById('med-timeline-tab').classList.contains('active')).toBe(true);
        // Scrolled to Metformin's row in Today; no sheet, no write.
        await vi.waitFor(() => expect(scrolled.some((el) => el.classList.contains('wg-timeline__row'))).toBe(true));
        const target = scrolled.filter((el) => el.classList.contains('wg-timeline__row')).pop();
        expect(target.dataset.medIds.split(' ')).toContain('3');
        expect(target.dataset.state).toBe('snoozed');
        expect(target.closest('.wg-timeline__today')).not.toBeNull();
        expect(document.getElementById('med-confirm-modal').classList.contains('hidden')).toBe(true);
        expect(server.posts).toHaveLength(0);

        // Dismiss clears it, and a re-render does not bring it back.
        button(note, 'Dismiss').click();
        expect(document.querySelector('.wg-timeline__stale')).toBeNull();
        await window.loadTimeline();
        expect(document.querySelector('.wg-timeline__stale')).toBeNull();
    });

    // bd med-5y49: Later today is folded on a fresh visit; an MT6 landing on a
    // med whose only listed Today dose is in it unfolds it and lands there.
    it('MT6 lands on a med whose only listed Today dose is in the folded Later today', async () => {
        const { window, document } = env;
        const scrolled = [];
        window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
        window.medications = MEDS;
        const fixture = [
            berlin(1, '2026-10-23', '08:20', 'due'),
            berlin(2, '2026-10-23', '18:00', 'upcoming'),
            berlin(4, '2026-10-23', '21:30', 'upcoming'),
        ];
        serveDoses(window, fixture);
        window.showMedsReminderOutOfDate({ medId: 4, scheduled: '2026-10-23T11:00:00.000Z', tz: 'Europe/Berlin' });
        await vi.waitFor(() => expect(scrolled.some((el) => el.classList.contains('wg-timeline__row'))).toBe(true));
        const target = scrolled.filter((el) => el.classList.contains('wg-timeline__row')).pop();
        expect(target.dataset.occIds).toBe(fixture[2].occId);
        expect(target.closest('.wg-timeline__later')).not.toBeNull();
        expect(document.querySelector('.wg-timeline__later .wg-tl-day').getAttribute('aria-expanded')).toBe('true');
    });

    // A Telegram tap drained in the background never switches section: MT6
    // waits for the next Timeline open and a toast names what was not logged.
    it('MT6 from a background drain: a scoped toast, no section switch, Open lands on the note', async () => {
        const { window, document } = env;
        window.medications = MEDS;
        serveDoses(window, normalDay());
        const toast = vi.spyOn(window, 'safeToast').mockImplementation(() => null);
        const nav = vi.spyOn(window, 'switchTab');
        const info = { medId: '3', scheduled: '2026-10-23T06:20:00.000Z', count: 1 };
        window.queueMedsReminderOutOfDate(info);

        const [msg, type, opts] = toast.mock.calls.at(-1);
        expect([msg, type, opts.action.label]).toEqual(['Telegram reminder out of date for Metformin: log it in the app.', 'info', 'Open']);
        expect(nav).not.toHaveBeenCalled();

        window.queueMedsReminderOutOfDate({ ...info, count: 2 });
        expect(toast.mock.calls.at(-1)[0]).toBe('Telegram reminder out of date for 2 medications: log them in the app.');

        opts.action.onClick();
        const noteText = () => text(document.querySelector('#med-timeline-list .wg-timeline__stale .wg-note__body span'));
        await vi.waitFor(() => expect(document.querySelector('#med-timeline-list .wg-timeline__stale')).not.toBeNull());
        expect(noteText()).toMatch(/^Reminder for \d\d:\d\d .+ is out of date\. Pick the dose you mean\.$/);

        // WD17 (bd med-3p2h.4): from the phone's "Take not logged" dialog the
        // note has its own words (notification-actions.js notLoggedCopy), a med
        // name as text, never markup; the next Telegram tap reads as before.
        window.showMedsReminderOutOfDate({
            medId: '3', scheduled: info.scheduled, note: { lead: 'Take not logged for <i>Met</i> 08:20.', text: 'If the <i>dose</i> is not marked taken below, log it.' },
        });
        await vi.waitFor(() => expect(noteText()).toBe('Take not logged for <i>Met</i> 08:20. If the <i>dose</i> is not marked taken below, log it.'));
        window.queueMedsReminderOutOfDate(info);
        toast.mock.calls.at(-1)[2].action.onClick();
        await vi.waitFor(() => expect(noteText()).toMatch(/is out of date\. Pick the dose you mean\.$/));
    });

    it('after a zone change rows keep their own date, and the same local time in two zones never merges', async () => {
        const { document } = env;
        const ny = 'America/New_York';
        // 02:00Z on the 23rd is 22:00 on the 22nd in New York: the device's UTC
        // calendar would call it the 23rd, the projection says the 22nd.
        await load([
            dose({ med: 1, at: '2026-10-23T02:00:00.000Z', localDate: '2026-10-22', localTime: '22:00', tz: ny, state: 'taken', takenAt: '2026-10-23T02:05:00.000Z' }),
            dose({ med: 1, at: '2026-10-23T06:20:00.000Z', localDate: '2026-10-23', localTime: '08:20', tz: 'Europe/Berlin', state: 'due' }),
            dose({ med: 2, at: '2026-10-23T12:20:00.000Z', localDate: '2026-10-23', localTime: '08:20', tz: ny, state: 'due' }),
            dose({ med: 2, at: '2026-10-24T12:20:00.000Z', localDate: '2026-10-24', localTime: '08:20', tz: ny, state: 'upcoming' }),
        ]);
        const today = document.querySelector('.wg-timeline__today');
        expect(today.dataset.localDate).toBe('2026-10-23');
        const yesterday = document.querySelector('section[data-local-date="2026-10-22"]');
        expect(text(yesterday.querySelector('.wg-eyebrow'))).toBe('Yesterday · Thu 22.10');
        expect(text(yesterday.querySelector('.wg-row__title'))).toBe('22:00');
        expect(text(yesterday.querySelector('.wg-chip--ok'))).toBe('Taken 22:05');

        // The later New York 08:20 leads the card; Berlin's stays in Pending.
        expect(text(card(document).querySelector('.wg-row__title'))).toBe('08:20');
        const pending = blockRows(today, 'Pending');
        expect(pending.map((r) => text(r.querySelector('.wg-row__title')))).toEqual(['08:20 · Berlin']);
        expect(text(pending[0].querySelector('.wg-row__meta'))).toContain('02:20 here · Allopurinol 300 mg');

        const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const note = today.querySelector('.wg-note--info.wg-timeline__zone');
        expect(Boolean(note)).toBe(device !== ny);
        if (note) expect(text(note)).toBe('Times are New York time.');
    });

    it('no zone note while the device sits in the tracked zone', async () => {
        const { document } = env;
        const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
        await load([dose({ med: 1, at: '2026-10-23T20:00:00.000Z', localDate: '2026-10-23', localTime: '20:00', tz: device, state: 'upcoming' })]);
        expect(document.querySelector('.wg-timeline__zone')).toBeNull();
    });

    it('shows a skeleton while the first read is in flight', async () => {
        const { document, window } = env;
        window.medications = MEDS;
        const releases = [];
        window.apiCall = vi.fn(() => new Promise((resolve) => { releases.push(resolve); }));
        const pending = window.loadTimeline();
        await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledTimes(2));
        expect(document.querySelectorAll('#med-timeline-list .wg-skel--row').length).toBeGreaterThan(0);
        releases.forEach((release) => release(normalDay()));
        await pending;
        expect(document.querySelector('#med-timeline-list .wg-skel--row')).toBeNull();
    });

    it('MT5 · empty: no medications → the empty state owns the one Add', async () => {
        const { document } = env;
        await load([], { meds: [] });
        const list = document.getElementById('med-timeline-list');
        expect(list.querySelector('.wg-card--flush .wg-empty')).not.toBeNull();
        expect(text(list.querySelector('.wg-empty__title'))).toBe('No medications yet');
        expect(list.querySelector('.wg-empty .wg-btn--primary')).not.toBeNull();
        expect(list.querySelector('.wg-section')).toBeNull();
        expect(list.querySelector('.wg-tl-focus')).toBeNull();
        expect(document.getElementById('add-btn').hidden).toBe(true);
    });

    it('the medicines could not be read: an error with Retry, never "No medications yet"; Retry reads them again', async () => {
        const { document, window } = env;
        document.documentElement.classList.add('wg-local-vault');
        window.loadMeds = env.loadMeds;
        window.medications = [];
        let fails = true;
        const reads = [];
        window.apiCall = vi.fn(async (path) => {
            if (String(path).startsWith('/api/doses')) return [];
            if (!String(path).startsWith('/api/medications')) return null;
            reads.push(path);
            return fails ? null : MEDS;
        });
        await window.loadTimeline();
        const list = document.getElementById('med-timeline-list');
        expect(text(list)).toBe('Couldn’t load this.Retry');
        fails = false;
        const before = reads.length;
        await window.loadTimeline();
        expect(reads.length).toBe(before + 1);
        expect(text(list)).not.toContain('Couldn’t load this.');
        document.documentElement.classList.remove('wg-local-vault');
    });

    // A sync at the start, or a save, invalidates while the first read runs.
    it.each([
        ['without an account', true, 'medicines', MEDS], ['without an account', true, 'no medicines', []],
        ['with an account', false, 'medicines', MEDS], ['with an account', false, 'no medicines', []],
    ])('the first reads are thrown away by an invalidation, %s (%s), %s: no error', async (_, local, __, meds) => {
        const { document, window } = env;
        document.documentElement.classList.toggle('wg-local-vault', local);
        installApiCache(window);
        window.loadMeds = env.loadMeds;
        window.medications = [];
        const seen = new Set();
        window.apiCall = vi.fn(async (path) => {
            const route = String(path).split('?')[0] + (String(path).includes('status=') ? '?status' : '');
            if (!/^\/api\/(doses|medications)/.test(route)) return null;
            if (!seen.has(route)) {
                seen.add(route);
                await window.DataStore.invalidateTags(['medications', 'history']);
            }
            return route.startsWith('/api/doses') ? [] : meds;
        });
        await window.loadTimeline();
        const said = text(document.getElementById('med-timeline-list')) + text(document.getElementById('med-list'));
        expect(seen.size).toBe(3);
        expect(said).not.toMatch(/Couldn|Nothing to show|No cached/);
        expect(said.includes('No medications yet')).toBe(meds.length === 0);
        document.documentElement.classList.remove('wg-local-vault');
    });

    it('a route that does not answer leaves no blank pane', async () => {
        const { document, window } = env;
        window.medications = MEDS;
        window.apiCall = vi.fn(async () => null);
        expect(await window.loadTimeline()).toBeNull();
        expect(document.querySelector('#med-timeline-list .wg-empty')).not.toBeNull();
    });
});
