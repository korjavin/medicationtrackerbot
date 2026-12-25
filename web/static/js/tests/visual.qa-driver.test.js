// bd med-y5xx.1 — the iOS visual QA driver (tests/visual/driver.js), which only
// the QA=1 bundle carries. Runs the REAL local-boot.js and the real Settings →
// Backup import over a fake-indexeddb store, like cloud.local-mode.test.js, then
// evals the driver as the bundle's last classic script: first load seeds the
// golden vault (and would reload), the next loads navigate to their scene and
// publish the accessible ready node with the probe report.
import 'fake-indexeddb/auto';
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    afterEach, beforeEach, describe, expect, it, vi
} from 'vitest';
import { loadFrontendEnv, createMockResponse } from './helpers/frontend-harness.js';
import { cancelReminderRecompute } from '../../../cloud/js/reminders.js';
import { drainNotificationActions } from '../../../cloud/js/notification-actions.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { useShellLog } from './helpers/shell-log.js';

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const LOCAL_BOOT_SRC = read('../../../cloud/js/local-boot.js').replace(/\bimport\(/g, '__imp(');
const DRIVER_SRC = read('../../../../tests/visual/driver.js');
const TODAY_SRC = read('../features/today.js');
const QA_FILES = {
    '/qa/scenes.json': JSON.parse(read('../../../../tests/visual/scenes.json')),
    '/qa/vault-v1.json': JSON.parse(read('../../../../tests/fixtures/vault-v1.json')),
    '/qa/demo-vault.json': JSON.parse(read('../../../../tests/visual/demo-vault.json')),
};
// Every boot runs with the app's own log, checked after each test.
const MODULES = useShellLog().modules({
    '/js/apishim.js': () => import('../../../cloud/js/apishim.js'),
    '/js/sync.js': () => import('../../../cloud/js/sync.js'),
    '/js/local-policy.js': () => import('../../../cloud/js/local-policy.js'),
    '/js/notification-actions.js': () => import('../../../cloud/js/notification-actions.js'),
});

function deleteDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase('medtracker-cloud');
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
    });
}

describe('iOS visual QA driver (med-y5xx.1)', () => {
    let env;
    let pendingLoads;

    beforeEach(async () => {
        // Seeding ends in importexport.js's location.reload (a jsdom no-op).
        allowConsoleNoise();
        await deleteDb();
        const fetchImpl = vi.fn(async (url) => {
            const body = QA_FILES[new URL(String(url), 'wgapp://local/').pathname];
            return body ? createMockResponse({ json: body }) : createMockResponse({ status: 503, json: {} });
        });
        vi.stubGlobal('fetch', fetchImpl);
        env = loadFrontendEnv({ withWorkout: true, url: 'https://example.test/?qa=today' });
        env.window.TextEncoder = TextEncoder;
        Object.defineProperty(env.window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
        env.window.fetch = fetchImpl;
        // Track every Today load so teardown can await them: a load resolving
        // after env.cleanup() hit the removed `document` (med-i7v5).
        pendingLoads = [];
        const realLoadToday = env.window.loadToday;
        env.window.loadToday = (...args) => {
            const p = realLoadToday(...args);
            pendingLoads.push(p.then(() => null, (err) => err || new Error('loadToday rejected')));
            return p;
        };
        env.window.eval(TODAY_SRC);
        const run = new Function('window', '__imp', LOCAL_BOOT_SRC); // eslint-disable-line no-new-func
        run(env.window, (spec) => MODULES[spec]());
        await env.window.MedTrackerCloudReady;
        // The node-env importAll defaults its win to globalThis.window (unset
        // here; the shell's page always has one). Pass the page's, and count.
        const real = env.window.CloudVault.importAll;
        env.window.CloudVault = {
            ...env.window.CloudVault,
            importAll: vi.fn((json) => real(json, { win: env.window })),
        };
        // bootstrap.js's first switchTab: the driver waits for it.
        env.window.switchTab('today');
    });

    afterEach(async () => {
        try {
            // A loader exception still fails the test; teardown runs regardless.
            const failures = (await Promise.all(pendingLoads)).filter(Boolean);
            if (failures.length) throw failures[0];
        } finally {
            cancelReminderRecompute({ accountId: 'local' });
            env.cleanup();
            vi.unstubAllGlobals();
        }
    });

    async function load(scene, clock) {
        const { window } = env;
        window.history.replaceState({}, '', `/?qa=${scene}${clock ? `&clock=${clock}` : ''}`);
        window.__wgImport = (spec) => MODULES[spec](); // jsdom has no loader for import()
        window.eval(DRIVER_SRC.replace(/(?<![.\w])import\(/g, '__wgImport('));
        // The domain (apishim, imported in Node's realm) reads Node's Date, not
        // the page's: share the driver's pinned clock (and a clockAdvance) so
        // dose states don't follow the real wall clock (med-zavo).
        vi.stubGlobal('Date', window.Date);
        await window.__wgQA.done;
        const node = window.document.getElementById('wg-qa-ready');
        return node && JSON.parse(node.getAttribute('aria-label'));
    }

    it('boots from a document-start injection before the parser creates the root element', async () => {
        const { window } = env;
        const root = window.document.documentElement;
        window.document.removeChild(root);
        try {
            // The cloud runner uses addInitScript: its initial document has no
            // documentElement, unlike the local bundle's ordinary script tag.
            window.eval(DRIVER_SRC);
        } finally {
            window.document.appendChild(root);
        }
        await window.__wgQA.done;
        expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        expect(await load('today')).toMatchObject({ ok: true, failed: [] });
    });

    it('seeds the golden vault once, then publishes ok ready nodes for today and the food add sheet', async () => {
        const { window } = env;

        // First load: empty store → seed through the Backup import, no scene yet.
        expect(await load('today')).toBeNull();
        expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        // Dates moved to today, so the last week has the fixture's readings.
        expect((await window.apiCall('/api/bp?days=7')).length).toBeGreaterThan(0);

        const today = await load('today');
        expect(today).toMatchObject({ scene: 'today', ok: true, failed: [] });
        expect(today.probes).toMatchObject({ scale: 1, clippedTop: [], canvasOverflow: [], focusUnderKeyboard: false, bottomNavCovered: false });
        const node = window.document.getElementById('wg-qa-ready');
        expect(node.getAttribute('role')).toBe('status');
        expect(node.classList.contains('wg-qa-hidden')).toBe(true);
        expect(window.document.getElementById('today-view').classList.contains('active')).toBe(true);

        const sheet = await load('food-add-sheet');
        expect(sheet).toMatchObject({ scene: 'food-add-sheet', ok: true, failed: [] });
        expect(window.document.getElementById('food-add-sheet').classList.contains('hidden')).toBe(false);

        // Idempotent: the later loads found content and never imported again.
        expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        expect(window.document.querySelectorAll('#wg-qa-ready')).toHaveLength(1);

        // An open modal hides the rest from XCUITest, focused or not: the node stays inside it.
        window.document.activeElement.blur();
        window.document.dispatchEvent(new window.Event('focusout'));
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(window.document.activeElement).toBe(window.document.body);
        expect(window.document.getElementById('wg-qa-ready').closest('#food-add-sheet')).not.toBeNull();
    });

    it('the food portion scenes (PS1/PS2) show the seeded food from the real food.search: its last portion, chips from its history', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();

        const results = await load('food-portion-results');
        expect(results).toMatchObject({ scene: 'food-portion-results', ok: true, failed: [] });
        const rows = Array.from(window.document.querySelectorAll('#food-add-results .wg-food-add__result'));
        expect(rows.map((r) => r.querySelector('.wg-row__meta').textContent)).toEqual([
            '200 g · 130 kcalMine', '150 g · 110 kcal · Food database',
        ]);

        // The golden vault logged Greek yogurt 2% once at 200 g: last = 200, ½× and 1.5× fill.
        expect(await load('food-portion-history')).toMatchObject({ ok: true, failed: [] });
        const chips = Array.from(window.document.querySelectorAll('#food-add-results .wg-pick'));
        expect(chips.map((b) => `${b.dataset.grams}:${b.getAttribute('aria-pressed')}`)).toEqual(['100:false', '200:true', '300:false']);
        expect(window.document.getElementById('food-add-primary-btn').textContent).toBe('Add 200 g · 130 kcal');
    });

    it('a run that crosses midnight stays on the seed\'s day: the food rows and the workout are still today\'s (med-e7sq)', async () => {
        const { window } = env;
        const RealDate = window.Date;
        // The device clock at that load: a fresh document has no pin yet.
        const deviceClock = (day, h, m) => {
            const at = new RealDate(2026, 11, day, h, m).getTime();
            window.Date = class extends RealDate {
                constructor(...a) { super(...(a.length ? a : [at])); }
                static now() { return at; }
            };
        };
        try {
            deviceClock(22, 23, 58);
            expect(await load('today')).toBeNull(); // seeds
            deviceClock(23, 0, 2);
            expect(await load('food-log')).toMatchObject({ ok: true, failed: [] });
            expect(window.document.querySelectorAll('#food-list .wg-food-item-row').length).toBeGreaterThan(0);
            expect(await load('workout-next-card')).toMatchObject({ ok: true, failed: [] });
            expect(window.document.querySelector('#next-workout-card .wg-wn .wg-eyebrow').textContent).toMatch(/^Today · /);
            expect(new window.Date().toDateString()).toBe('Tue Dec 22 2026');
        } finally {
            window.Date = RealDate;
        }
    }, 30000);

    it('the seeded Food log shows no incomplete-day chip: it pushes the last row down, so food-last-row-menu has no room below (med-jo9z)', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('food-log')).toMatchObject({ ok: true, failed: [] });
        await window.loadFoodIncompleteNudge();
        const nudge = window.document.getElementById('food-incomplete-nudge');
        expect(nudge.classList.contains('hidden'), nudge.textContent.trim()).toBe(true);
    });

    it('audits an empty vault without seeding it', async () => {
        const { window } = env;
        const empty = await load('backup-audit');
        expect(empty.error).toBeUndefined();
        expect(empty).toMatchObject({ scene: 'backup-audit', ok: true });
        expect(empty.vaultAudit.counts['medications.items']).toBe(0);
        expect(window.CloudVault.importAll).not.toHaveBeenCalled();
        expect(empty.vaultAudit.vaultHash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('audits the seeded collections', async () => {
        expect(await load('today')).toBeNull();
        const seeded = await load('backup-audit');
        expect(seeded).toMatchObject({ scene: 'backup-audit', ok: true });
        expect(seeded.vaultAudit.counts['medications.items']).toBeGreaterThan(0);
        expect(seeded.vaultAudit.counts['bp.readings']).toBeGreaterThan(0);
        expect(seeded.vaultAudit.vaultHash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('a restored backup audits equal, and a changed value or kept id names its section (med-uqo5)', async () => {
        const { window } = env;
        const audit = async () => {
            window.ModalManager.closeTopMostVisibleModal(); // the Backup page a reload would close
            const report = await load('backup-audit');
            expect(report.error).toBeUndefined();
            return report.vaultAudit;
        };
        expect(await load('today')).toBeNull();
        // The golden vault has no Apple Health rows; a restore keeps their ids.
        const seed = JSON.parse(await window.CloudVault.exportAll());
        const health = { source: 'apple_health', source_id: '0a1b2c3d-0000-4000-8000-000000000001' };
        for (const rows of [seed.data.bp.readings, seed.data.weight.logs]) rows.push({ ...rows[0], ...health });
        await window.CloudVault.importAll(JSON.stringify(seed));
        const before = await audit();
        const file = await window.CloudVault.exportAll();

        await window.CloudVault.importAll(file);
        const restored = await audit();
        // The restore did give a manual reading a new id: the audit skips it, not the row.
        const manualIds = (json) => JSON.parse(json).data.bp.readings.filter((r) => !r.source_id).map((r) => r.record_id);
        expect(manualIds(await window.CloudVault.exportAll())).not.toEqual(manualIds(file));
        expect(restored).toEqual(before);

        const changedBy = async (edit) => {
            const vault = JSON.parse(file);
            edit(vault.data);
            const spy = vi.spyOn(window.CloudVault, 'exportAll').mockResolvedValue(JSON.stringify(vault));
            const after = await audit();
            spy.mockRestore();
            expect(after.vaultHash).not.toBe(before.vaultHash);
            return Object.keys(before.sections).filter((k) => after.sections[k] !== before.sections[k]).sort();
        };
        const reId = (row) => { expect(row.record_id).toBeTruthy(); row.record_id += '9'; };
        // At most one change per section in each audit, so every one has to show.
        expect(await changedBy((d) => {
            d.bp.readings.find((r) => !r.source_id).systolic += 1;
            reId(d.medications.intakes[0]);
            reId(d.trackers.logs.find((l) => l.date));
            reId(d.weight.logs.find((r) => r.source_id));
        })).toEqual(['bp', 'medications', 'trackers', 'weight']);
        expect(await changedBy((d) => {
            reId(d.bp.readings.find((r) => r.source_id));
            reId(d.medications.restocks[0]);
        })).toEqual(['bp', 'medications']);
    });

    it('reports a flow scene\'s page state and native tap targets (med-sz4k.6.1)', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        const meal = await load('core-local-meal');
        expect(meal).toMatchObject({ scene: 'core-local-meal', ok: true, failed: [] });
        // remember ran before the add sheet; the manual editor is open with the
        // driver's fields filled and the name left for the native keyboard.
        expect(Number(meal.flow.memo.kcalBefore)).toBeGreaterThan(0);
        expect(meal.flow.food.some((t) => t.includes('Greek yogurt'))).toBe(true);
        expect(meal.flow.modals).toContain('food-modal');
        expect(meal.flow.targets.name).toMatchObject({ value: '' });
        expect(meal.flow.targets.save).toBeDefined();
        expect(window.document.getElementById('food-calories').value).toBe('321');

        // A later DOM change re-publishes the state (the native side polls it).
        window.document.getElementById('food-name').value = 'QA B1 Meal';
        window.document.getElementById('food-name').dispatchEvent(new window.Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 300));
        const again = JSON.parse(window.document.getElementById('wg-qa-ready').getAttribute('aria-label'));
        expect(again.rev).toBeGreaterThan(meal.rev);
        expect(again.flow.targets.name.value).toBe('QA B1 Meal');
    });

    it('opens the Generic hint through a real projected reminder slot and keeps its once-only guard', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        // Establish the original scene's failure through the real projection:
        // its arbitrary current instant is not the first medication's slot.
        const meds = await window.apiCall('/api/medications');
        const synthetic = new window.Date().toISOString();
        const absent = await window.apiCall(`/api/doses?at=${encodeURIComponent(synthetic)}`);
        expect(absent.some((row) => row.medId === meds.find((med) => !med.archived).id)).toBe(false);
        await window.apiCall('/api/settings/reminder-delivery', 'PUT', { verbosity: 'detailed' });
        const action = vi.spyOn(window, 'handlePushAction');

        const report = await load('meds-take-reminder-hint');
        expect(report).toMatchObject({ ok: true, failed: [] });
        const [kind, params] = action.mock.calls.at(-1);
        expect(kind).toBe('medication_confirm');
        const scheduled = params.get('scheduled');
        const rows = await window.apiCall(`/api/doses?at=${encodeURIComponent(scheduled)}`);
        const row = rows.find((r) => String(r.medId) === params.get('ids'));
        expect(row).toMatchObject({ state: 'due', plannedAt: scheduled });
        expect(report.reminderSlot).toMatchObject({ occId: row.occId, medId: row.medId, plannedAt: scheduled });
        expect(window.document.querySelector('#med-confirm-list > *')).not.toBeNull();
        expect(window.document.querySelector('#med-confirm-hint [data-reminder-hint]').textContent)
            .toContain('Want the medication name on the lock screen?');

        window.closeMedicationConfirmModal();
        window.handlePushAction(kind, params);
        await new Promise((resolve) => setTimeout(resolve, 650));
        expect(window.document.querySelector('#med-confirm-hint [data-reminder-hint]')).toBeNull();
    });

    it.each([null, 'exercises'])('opens a fresh empty workout after restored subtab %s, including ordered reruns', async (stored) => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        const prior = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
            session_id: prior.id, exercise_id: 999, exercise_name: 'Existing row', source: 'library',
            sets: [{ weight_kg: 16, reps: 10 }],
        });
        if (stored) window.localStorage.setItem('mt-workouts-subtab', stored);
        else window.localStorage.removeItem('mt-workouts-subtab');
        let previousId = prior.id;
        for (let run = 0; run < 2; run++) {
            const report = await load('workout-next-step-empty');
            const selected = window.document.querySelector('.workout-tab.active')?.dataset.tab;
            expect({ report, selected }).toMatchObject({ report: { ok: true, failed: [] }, selected: 'history' });
            expect(window.WorkoutSessionsState.data).toMatchObject({ group_id: -1, status: 'in_progress' });
            expect(window.WorkoutSessionsState.logs).toEqual([]);
            expect(window.WorkoutSessionsState.data.id).not.toBe(previousId);
            previousId = window.WorkoutSessionsState.data.id;
            const addStep = window.document.getElementById('workout-session-addstep');
            expect(addStep.querySelector('.wg-ex__name').textContent).toBe('What’s next?');
            expect(addStep.querySelector('#workout-session-addstep-search').placeholder)
                .toBe('Search your exercises and the library');
            expect(window.document.querySelector('#workout-session-logs .wg-set')).toBeNull();
            await window.closeWorkoutSessionModal();
            if (run === 0) {
                // Another real scene changes the persisted subtab between runs.
                expect(await load('workouts-plans')).toMatchObject({ ok: true });
                // The Library row opens the Exercises page over Plans (med-u7er.2/.4).
                window.document.querySelector('#workout-groups-list [data-action="library-exercises"]').click();
                expect(window.localStorage.getItem('mt-workouts-subtab')).toBe('groups');
            }
        }
    }, 30000);

    it('the WN7 scenes open the plan-day sheet on the seeded plan, then pick another day', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('workout-plan-day-sheet')).toMatchObject({ ok: true, failed: [] });
        const sheet = window.document.getElementById('workout-plan-day-sheet');
        const titles = () => Array.from(sheet.querySelectorAll('.wg-row__title')).map((t) => t.textContent);
        expect(titles()).toEqual(['Push', 'Pull', 'Glutes, Hamstrings & Core Stability with Single-Leg Balance Work and a Loaded Carry Finisher']);
        const current = sheet.querySelector('.wg-row[aria-current] .wg-row__title').textContent;
        expect(await load('workout-plan-day-picked')).toMatchObject({ ok: true, failed: [] });
        await vi.waitFor(async () => {
            const next = await window.apiCall('/api/workout/sessions/next');
            expect(next.variant_name).not.toBe(current);
            expect(window.document.querySelector('#next-workout-card .wg-card__title').textContent).toBe(next.variant_name);
        });
    }, 30000);

    it('the PL2 scenes open day 7 of the two-plan seed with targets and last, then start it', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        // twoPlans replaces the store once, then reloads (a jsdom no-op that never settles).
        window.history.replaceState({}, '', '/?qa=workouts-plan-day');
        window.eval(DRIVER_SRC);
        await vi.waitFor(() => expect(window.sessionStorage.getItem('wg-qa-two-plans')).toBe('1'), { timeout: 10000 });

        // med-zbka: the fresh read re-renders the list folded right after the
        // first "All 7 days" tap; the click on day 7 re-taps the fold.
        let refolds = 0;
        window.document.addEventListener('click', (e) => {
            if (refolds === 0 && e.target.closest('#workout-groups-list .wg-tl-more')) {
                refolds += 1;
                window.setTimeout(() => window.loadWorkoutGroups(), 0);
            }
        }, true); // capture: the fold removes itself in its own handler
        expect(await load('workouts-plan-day')).toMatchObject({ ok: true, failed: [] });
        expect(refolds).toBe(1);
        const page = window.document.querySelector('.wg-page[data-plan-day-page="29"]');
        expect(page.querySelector('.wg-pagebar__crumb').textContent).toBe('Push/Pull · day 7 of 7');
        expect(page.querySelector('.wg-pl__desc').textContent).toBe('Quad-focused leg day with strength emphasis, plus calves.');
        expect(page.querySelector('.wg-section__head .wg-eyebrow').textContent).toBe('Exercises · 3');
        expect(page.querySelector('.wg-section__head .wg-meta').textContent).toMatch(/^last done \w{3} \d{2}\.\d{2} · 47 min$/);
        expect(Array.from(page.querySelectorAll('.wg-list .wg-row__meta')).map((m) => m.textContent)).toEqual([
            '4 × 5 · 100 kg · last 4 × 5 · 97.5 kg', '3 × 10 · 160 kg · last 3 × 10 · 150 kg', '4 × 12 · 60 kg · last 4 × 12 · 60 kg',
        ]);
        expect(page.querySelector('[data-action="start-plan-day"]').textContent).toBe('Start this day');

        // PL2 → the first exercise's history page, pushed over the day.
        expect(await load('workouts-plan-day-exercise')).toMatchObject({ ok: true, failed: [] });
        const pages = window.document.querySelectorAll('.wg-page');
        expect(pages[pages.length - 1].querySelector('.wg-pagebar__title').textContent).toBe('Back squat');
        expect(pages[pages.length - 1].querySelector('.wg-workouts-exercise-detail__header')).toBeNull();

        expect(await load('workouts-plan-day-started')).toMatchObject({ ok: true, failed: [] });
        expect(window.WorkoutSessionsState.data).toMatchObject({ group_id: 10, variant_id: 29, status: 'in_progress' });
    }, 30000);

    it('the PL5 paused scene turns every plan off: the empty state over the Paused list', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('workouts-plans-paused')).toMatchObject({ ok: true, failed: [] });
        expect((await window.apiCall('/api/workout/groups')).filter((g) => g.active)).toEqual([]);
        const list = window.document.getElementById('workout-groups-list');
        expect(list.querySelector('.wg-plan-card')).toBeNull();
        expect(Array.from(list.querySelectorAll('.wg-plan-paused .wg-row__title')).map((t) => t.textContent).sort())
            .toEqual(['Push/Pull', 'Summer cut']);
    }, 30000);

    it('the Up next scenes (WN1, WN5) open on today\'s plan day with named exercises, a clean week and a running clock', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        // An earlier scene's scratch ad-hoc session today (weightCheck / exerciseIdentity).
        const scratch = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
        await window.apiCall(`/api/workout/sessions/status?id=${scratch.id}`, 'PUT', { status: 'completed' });

        expect(await load('workout-next-card')).toMatchObject({ ok: true, failed: [] });
        const ids = (await window.apiCall('/api/workout/sessions?limit=500')).map((v) => v.session.id);
        expect(ids).not.toContain(scratch.id);
        const card = () => window.document.querySelector('#next-workout-card .wg-wn');
        expect(card().querySelector('.wg-eyebrow').textContent).toMatch(/^Today · /);
        expect(card().querySelector('.wg-card__title').textContent).toBe('Pull');
        expect(card().querySelector('.wg-wn__info .wg-meta').textContent).toBe('3 exercises · Pull-up, Lat pulldown, Face pull');

        const next = await window.apiCall('/api/workout/sessions/next');
        await window.apiCall(`/api/workout/sessions/${next.session.id}/start`, 'POST');
        expect(await load('workout-next-card-running')).toMatchObject({ ok: true, failed: [] });
        // The domain stamps started_at from node's real clock here (the page's is
        // pinned), so check the card reads the advanced page clock.
        expect(window.Date.wgQAShift).toBe(25 * 60000);
        const started = Date.parse((await window.apiCall('/api/workout/sessions/next')).session.started_at);
        const mins = Math.max(0, Math.floor((window.Date.now() - started) / 60000));
        expect(card().querySelector('.wg-eyebrow').textContent).toMatch(new RegExp(`^In progress · (${mins - 1}|${mins}) min$`));
        // The advance is this load's only.
        expect(await load('workouts-plans')).toMatchObject({ ok: true });
        expect(window.Date.wgQAShift).toBe(0);
    }, 30000);

    it('tags the API-key input without changing its product ID and maps both runner lookups to it', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('settings-ai-key-keyboard')).toMatchObject({ ok: true, failed: [] });
        const field = window.document.getElementById('integrations-openai-api-key');
        expect(field).not.toBeNull();
        expect(field.getAttribute('aria-label')).toBe('wg-qa-api-key');
        expect(window.document.getElementById('wg-qa-api-key')).toBeNull();
        const scene = QA_FILES['/qa/scenes.json'].scenes.find((s) => s.name === 'settings-ai-key-keyboard');
        const tap = scene.native.find((s) => s.tap);
        // QA.webElement matches the tag's AX label when WKWebView omits ID.
        expect(tap.tap.slice(1)).toBe(field.getAttribute('aria-label'));
        // Playwright uses the exact placeholder fallback for a retained DOM ID.
        expect(tap.placeholder).toBe(field.placeholder);
        expect([...window.document.querySelectorAll('input')].filter((el) => el.placeholder === tap.placeholder)).toEqual([field]);
        field.focus();
        expect(window.__wgQA.probe().probes.focusContext).toMatchObject({
            target: expect.stringContaining('#integrations-openai-api-key'), editable: true,
        });
    });

    it('does not reschedule or offer permission again for an already Generic reminder fixture', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await window.apiCall('/api/settings/reminder-delivery')).toMatchObject({ verbosity: 'generic' });
        const api = vi.spyOn(window, 'apiCall');
        const report = await load('meds-take-reminder-hint');
        expect(report).toMatchObject({ ok: true, failed: [] });
        // PUT is a UI-origin write that recomputes reminders with askPermission
        // (reminders.js). Reading an already-correct fixture must not send it.
        expect(api.mock.calls.filter(([path, method]) => path === '/api/settings/reminder-delivery' && method === 'PUT')).toEqual([]);
        expect(window.document.querySelector('#med-confirm-hint [data-reminder-hint]')).not.toBeNull();
    });

    function focusGeometry() {
        const { window } = env;
        const viewport = { offsetTop: 0, width: 390, height: 800, scale: 1, addEventListener() {} };
        let layoutHeight = 800;
        let focusBottom = 350;
        let visualRects = false;
        Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => layoutHeight });
        Object.defineProperty(window.document.documentElement, 'clientHeight', { configurable: true, get: () => layoutHeight });
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
        vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            const top = this.style.position === 'fixed' ? (visualRects ? -viewport.offsetTop : 0)
                : this === window.document.activeElement ? focusBottom - 30 : visualRects ? 0 : viewport.offsetTop;
            return { top, bottom: top + 30, left: 0, right: 100, width: 100, height: 30, x: 0, y: top };
        });
        return {
            viewport,
            shrink: (height) => { layoutHeight = height; viewport.height = height; },
            pan: (offset, fromVisual) => { viewport.offsetTop = offset; visualRects = fromVisual; },
            focusBottom: (bottom) => { focusBottom = bottom; },
        };
    }

    it.each(['non-input', 'background-input'])('does not call a no-keyboard consent focus keyboard occlusion (%s)', async (target) => {
        const { window } = env;
        const geometry = focusGeometry();
        expect(await load('today')).toBeNull();
        expect(await load('trial-consent')).toMatchObject({ ok: true });
        const modal = window.document.getElementById('trial-consent-modal-anon');
        let focused = modal.querySelector('[data-trial-consent-choice="allow"]');
        if (target === 'background-input') {
            focused = window.document.createElement('input');
            focused.id = 'qa-background-focus';
            window.document.body.append(focused);
        }
        focused.focus();
        geometry.focusBottom(900);
        expect(window.document.activeElement).toBe(focused);
        const report = window.__wgQA.probe();
        expect(report.failed).not.toContain('focusUnderKeyboard');
        expect(report.probes).toMatchObject({ keyboardShown: false, focusUnderKeyboard: false });
        expect(report.probes.focusContext).toMatchObject({ target: expect.any(String), editable: target === 'background-input', onTop: target !== 'background-input' });
    });

    it.each([
        { visual: false, occluded: true }, { visual: false, occluded: false },
        { visual: true, occluded: true }, { visual: true, occluded: false },
    ])('keeps true keyboard visibility when both heights shrink (visual rects $visual, occluded $occluded)', async ({ visual, occluded }) => {
        const { window } = env;
        const geometry = focusGeometry();
        expect(await load('today')).toBeNull();
        expect(await load('trial-consent')).toMatchObject({ ok: true });
        const input = window.document.createElement('input');
        input.id = 'qa-modal-focus';
        window.document.getElementById('trial-consent-modal-anon').append(input);
        input.focus();
        geometry.shrink(400);
        geometry.pan(300, visual);
        const top = visual ? 0 : 300;
        geometry.focusBottom(top + (occluded ? 650 : 350));
        const report = window.__wgQA.probe();
        expect(report.probes).toMatchObject({ keyboardShown: true, focusUnderKeyboard: occluded });
        expect(report.failed.includes('focusUnderKeyboard')).toBe(occluded);
        expect(report.probes.focusContext).toMatchObject({ editable: true, onTop: true, viewportTop: top, viewportBottom: top + 400 });
        if (!occluded) expect(report.failed).toEqual([]);
    });

    it('reports an offscreen editable field as visibility, not a keyboard that is absent', async () => {
        const { window } = env;
        const geometry = focusGeometry();
        expect(await load('today')).toBeNull();
        expect(await load('trial-consent')).toMatchObject({ ok: true });
        const input = window.document.createElement('input');
        window.document.getElementById('trial-consent-modal-anon').append(input);
        input.focus();
        geometry.focusBottom(900);
        const report = window.__wgQA.probe();
        expect(report.probes).toMatchObject({ keyboardShown: false, focusUnderKeyboard: false, focusOutsideViewport: true });
        expect(report.failed).toContain('focusOutsideViewport');
        expect(report.failed).not.toContain('focusUnderKeyboard');
    });

    // med-m1x5: iOS WKWebView measures client rects from the visual viewport;
    // the probe used to compare them with vv.offsetTop and flagged an on-screen
    // sheet header. The page behind the open sheet doesn't count either.
    it('clippedTop measures from the visible top in either rect space and ignores the page behind a sheet', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('food-add-sheet')).toMatchObject({ ok: true });

        const sheethead = window.document.querySelector('#food-add-sheet .wg-sheethead');
        expect(sheethead).not.toBeNull();
        let headTop = 50;
        const rectFor = (el) => {
            const fixedMarker = el.style.position === 'fixed';
            let top = 0;
            if (fixedMarker || el.classList.contains('wg-appbar')) top = -300; // layout top, panned away
            else if (el === sheethead) top = headTop;
            return { top, bottom: top + 40, left: 0, right: 100, width: 100, height: 40, x: 0, y: top };
        };
        vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () { return rectFor(this); });
        // WebKit: rects relative to the visual viewport, panned 300px by the keyboard.
        Object.defineProperty(window, 'visualViewport', {
            configurable: true,
            value: { offsetTop: 300, height: 400, scale: 1, addEventListener() {} },
        });

        expect(window.__wgQA.probe().probes.clippedTop).toEqual([]);
        headTop = -10;
        expect(window.__wgQA.probe().probes.clippedTop).toEqual(['header.wg-sheethead']);
    });

    // med-y5xx.15: the meds timeline scrolls to today and a scene step scrolls
    // a Settings row into view; the in-flow app bar above was scrolled past.
    it('clippedTop ignores an in-flow header the document scrolled past', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('today')).toMatchObject({ ok: true });

        let pan = 0;
        let hdr = -30; // app bar top in layout coordinates
        vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            let top = 0;
            if (this.style.position === 'fixed') top = -pan; // layout-top marker
            else if (this.classList.contains('wg-appbar')) top = hdr - pan;
            return { top, bottom: top + 40, left: 0, right: 100, width: 100, height: 40, x: 0, y: top };
        });
        const scrollTo = (y) => Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
        scrollTo(0);
        expect(window.__wgQA.probe().probes.clippedTop).toContain('header.wg-appbar');
        scrollTo(100);
        expect(window.__wgQA.probe().probes.clippedTop).toEqual([]);
        // Above the document origin: still clipped, scrolled or not.
        scrollTo(10);
        expect(window.__wgQA.probe().probes.clippedTop).toContain('header.wg-appbar');
        // WebKit: rects from the visual viewport, panned 300px by the keyboard.
        pan = 300;
        Object.defineProperty(window, 'visualViewport', {
            configurable: true,
            value: { offsetTop: pan, height: 400, scale: 1, addEventListener() {} },
        });
        scrollTo(100);
        expect(window.__wgQA.probe().probes.clippedTop).toEqual([]);
        // Scrolled page, header still inside the layout viewport (layout y 10)
        // but panned off by the keyboard: clipped, not scrolled past.
        hdr = 10;
        expect(window.__wgQA.probe().probes.clippedTop).toContain('header.wg-appbar');
    });

    // med-y5xx.11: a shot of another view must not pass (workouts-stats showed
    // Plans with ok:true): the report re-checks the ready selectors.
    it('re-publishes a failed report when the scene view goes away after ready', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('today')).toMatchObject({ ok: true, failed: [] });

        window.document.getElementById('today-view').classList.add('hidden');
        await new Promise((r) => setTimeout(r, 400));
        const report = JSON.parse(window.document.getElementById('wg-qa-ready').getAttribute('aria-label'));
        expect(report).toMatchObject({ scene: 'today', ok: false });
        expect(report.failed).toContain('ready');
        expect(report.probes.readyLost).toContain('#today-view.active');
    });

    // Each load restores the previous scene's tab, so boot's own read of the
    // same key can still be running when the scene stubs it (med-7hr6).
    it('the empty scenes show no data while boot\'s own read of the restored tab is still running (med-7hr6)', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        const slow = (name, path) => {
            const real = window[name];
            window[name] = async (endpoint, ...rest) => {
                const answer = await real(endpoint, ...rest);
                if (String(endpoint).startsWith(path)) await new Promise((r) => setTimeout(r, 1000));
                return answer;
            };
        };
        slow('apiCall', '/api/health/overview');
        slow('apiCallDirect', '/api/workout/records');

        await window.DataStore.clearCached(window.healthOverviewCacheKey());
        window.switchTab('health');
        await new Promise((r) => setTimeout(r, 50));
        expect(await load('health-vitals-empty')).toMatchObject({ ok: true, failed: [] });

        window.switchTab('workouts');
        window.document.querySelector('.workout-tab[data-tab="stats"]').click();
        await new Promise((r) => setTimeout(r, 50));
        expect(await load('workouts-records-empty')).toMatchObject({ ok: true, failed: [] });
    }, 40000);

    // The app shell answers invite.pending late: boot's first-run mount runs
    // only then, and its needs_first_run: false takes down an open overlay.
    it('a first-run scene keeps its overlay when the shell answers the pending invite late (med-7hr6)', async () => {
        const { window } = env;
        for (const file of ['state', 'screens/features', 'screens/trial', 'index']) window.eval(read(`../features/firstrun/${file}.js`));
        expect(await load('today')).toBeNull();
        const answered =new Promise((r) => setTimeout(r, 2000));
        window.InviteSheet.boot = () => answered;
        window.AuthBootstrap.mountFirstRun(false); // boot's, on the seeded vault
        expect(await load('firstrun-w1')).toMatchObject({ ok: true, failed: [] });
        await answered;
        await new Promise((r) => setTimeout(r, 50));
        expect(window.document.getElementById('wg-firstrun-overlay')).not.toBeNull();
    }, 20000);

    // The join dialog shows over a later scene only when the link is under 10
    // minutes old at the pinned 23:00, so the driver judges the slot, not the age.
    it('fails a scene that starts with another scene\'s invite link in the shell slot, whatever its age (med-7hr6)', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        let slot = { url: 'https://demo.qa.test/claim#a.b', receivedAt: 0 };
        window.webkit = { messageHandlers: { wgNative: { postMessage: vi.fn(async ({ op }) => {
            if (op === 'invite.pending') return slot;
            throw new Error(`unsupported: ${op}`);
        }) } } };
        expect(await load('today')).toMatchObject({ ok: false, error: expect.stringContaining('invite link') });
        expect(await load('add-device-from-link')).toMatchObject({ ok: true }); // its own link
        slot = null;
        expect(await load('today')).toMatchObject({ ok: true, failed: [] });
    });

    it('a scene\'s click never confirms a destructive dialog that is not its own (med-7hr6)', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        const answer = vi.fn();
        window.safeConfirm('Everything will be erased.', null, { title: 'Join demo.qa.test?', destructive: true, confirmLabel: 'Join and erase' }).then(answer);
        // Its press runs through import(), which this harness has no loader for.
        const scene = QA_FILES['/qa/scenes.json'].scenes.find((s) => s.name === 'today-take-not-logged-open-meds');
        window.__wgQAFiles = { ...QA_FILES, '/qa/scenes.json': { scenes: [{ ...scene, steps: scene.steps.filter((s) => !s.notificationMissed) }] } };
        expect(await load(scene.name)).toMatchObject({ ok: false, error: expect.stringContaining('Join and erase') });
        expect(answer).not.toHaveBeenCalled();
    }, 20000);

    // The app drains the shell's queue on its own (boot, 2 s after a write). A
    // scene's drain that comes meanwhile joins that one and never reads its presses.
    it.each([
        ['once: the scene drains again', false, { ok: true, failed: [] }],
        ['each time: the scene says so', true, { ok: false, error: expect.stringContaining('presses were not read') }],
    ])('a scene\'s drain joins the app\'s own %s (med-3kp4)', async (_, always, report) => {
        expect(await load('today')).toBeNull();
        vi.stubGlobal('safeConfirm', env.window.safeConfirm); // the drain runs in Node's realm
        const queue = new Promise((r) => { setTimeout(r, 3000, []); }); // the scene's drain has joined by then
        const actions = vi.fn(() => queue);
        const drain = () => drainNotificationActions(null, { local: { actions }, relay: false });
        let on = always;
        const app = (async () => { do await drain(); while (on); })();
        try {
            expect(await load('today-take-not-logged-several')).toMatchObject(report);
        } finally {
            on = false;
            await app;
        }
        expect(actions.mock.calls.length).toBeGreaterThan(1); // it did join: the app's drain ran once more
    }, 40000);

    it.each(['sleep', 'steps', 'hr', 'spo2', 'missing'])('rejects incorrect rendered Health values (%s) while the API remains correct', async (defect) => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        const overview = {
            average_sleep_hours_7d: 7, average_sleep_hours_30d: 7,
            average_steps_7d: 4000, average_steps_30d: 4000,
            average_heart_rate_7d: 65, average_heart_rate_30d: 65,
            average_spo2_7d: 98, average_spo2_30d: 98,
            sleep_stats_7d: [], sleep_stats_30d: [], step_stats_7d: [], step_stats_30d: [],
            heart_rate_history_7d: [], heart_rate_history_30d: [], spo2_history_7d: [], spo2_history_30d: [],
        };
        const call = window.apiCall;
        window.apiCall = (path, ...args) => path.startsWith('/api/health/overview')
            ? Promise.resolve(overview) : call(path, ...args);
        // Today's background refresh may still have a real overview read in
        // flight (a materialization write after Today settled repaints it);
        // drop it so the Health tab reads the stub, not that read.
        await window.DataStore.clearCached(window.healthOverviewCacheKey());
        // Native save/import has its own Simulator proof. Here the real renderer
        // gets a correct API response, then only its DOM output is corrupted.
        const nativeScene = QA_FILES['/qa/scenes.json'].scenes.find((s) => s.name === 'health-kit-import');
        const scene = { ...nativeScene, name: 'health-render-check', steps: [{ tab: 'health' }] };
        window.__wgQAFiles = { ...QA_FILES, '/qa/scenes.json': { scenes: [scene] } };
        expect(await load(scene.name)).toMatchObject({ ok: true, failed: [] });

        const vital = defect === 'missing' ? 'spo2' : defect;
        const value = window.document.querySelector(`.wg-health-summary__tile[data-vital="${vital}"] .wg-health-summary__value`);
        expect(value).not.toBeNull();
        if (defect === 'missing') value.remove();
        else value.textContent = '0';
        expect(await window.apiCall('/api/health/overview')).toEqual(overview);
        await vi.waitFor(() => {
            const report = JSON.parse(window.document.getElementById('wg-qa-ready').getAttribute('aria-label'));
            expect(report.ok).toBe(false);
            expect(report.failed).toContain('rendered');
            expect(report.probes.renderedValues.some((v) => v.expected !== v.actual)).toBe(true);
        });
    });

    // testscenarios meds-timeline-later-on-top inv 2: the focus card's Take /
    // Skip must be reachable without scrolling, above a bottom tab bar.
    it('meds-timeline-focus-in-view fails inView when the focus card Take sits below the viewport or under the tab bar', async () => {
        const { window } = env;
        expect(await load('today')).toBeNull();
        expect(await load('meds-timeline-focus-in-view')).toMatchObject({ ok: true, failed: [] });

        const take = window.document.querySelector('#med-timeline-list .wg-tl-focus .wg-timeline__row[data-state="due"] .wg-btn--primary');
        expect(take).not.toBeNull();
        // The harness page has no bottom nav component: stand one in.
        const bar = window.document.createElement('nav');
        bar.className = 'wg-tabbar';
        window.document.body.appendChild(bar);
        const barTop = window.innerHeight - 80;
        let takeTop = 500;
        vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            let top = 0;
            if (this === take) top = takeTop;
            else if (this === bar) top = barTop;
            return { top, bottom: top + 36, left: 0, right: 100, width: 100, height: 36, x: 0, y: top };
        });
        const published = () => JSON.parse(window.document.getElementById('wg-qa-ready').getAttribute('aria-label'));
        const republish = async () => {
            const before = published().rev;
            window.document.dispatchEvent(new window.Event('focusin')); // the driver re-publishes on focus changes
            await vi.waitFor(() => expect(published().rev).toBeGreaterThan(before));
            return published();
        };
        expect((await republish()).failed).not.toContain('inView');
        takeTop = barTop - 20; // its bottom under the tab bar's top
        let report = await republish();
        expect(report.failed).toContain('inView');
        expect(report.probes.inView[0]).toMatchObject({ ok: false, floor: barTop });
        takeTop = window.innerHeight + 10; // below the viewport
        report = await republish();
        expect(report.failed).toContain('inView');

        // med-z3vh: in view, but a sheet lies over it (jsdom has no elementFromPoint).
        takeTop = 500;
        const sheet = window.document.createElement('div');
        sheet.id = 'some-sheet';
        let hit = take.parentElement; // the card's own container (Take and Skip) is not a cover
        window.document.elementFromPoint = () => hit;
        expect((await republish()).failed).not.toContain('inView');
        hit = sheet;
        report = await republish();
        expect(report.failed).toContain('inView');
        expect(report.probes.inView[0]).toMatchObject({ ok: false, coveredBy: 'div#some-sheet' });
    });

    it('imports the store demo set through Settings → Backup: a full month, no missed dose, both reminder meds due next', async () => {
        const { window } = env;
        await load('store-1-today', '09:41'); // seeds demo-vault.json, not the golden vault
        expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        const { data } = JSON.parse(await window.CloudVault.exportAll());
        const demo = QA_FILES['/qa/demo-vault.json'].data;
        expect(data.medications.items.map((m) => m.name).sort()).toEqual(['Amlodipine', 'Metformin', 'Zinc']);
        expect(data.bp.readings).toHaveLength(30);
        expect(data.weight.logs).toHaveLength(30);
        expect(data.food.logs).toHaveLength(demo.food.logs.length);
        expect(data.workouts.sessions).toHaveLength(demo.workouts.sessions.length);
        expect(data.workouts.exercise_logs).toHaveLength(demo.workouts.exercise_logs.length);
        // Every time lands on local wall time, the last day on today.
        const last = new Date(Math.max(...data.bp.readings.map((r) => Date.parse(r.measured_at))));
        expect([last.toDateString(), last.getHours(), last.getMinutes()]).toEqual([new Date().toDateString(), 7, 40]);

        const doses = await window.apiCall(`/api/doses?from=${new Date(Date.now() - 30 * 86400000).toISOString()}&to=${new Date().toISOString()}`);
        expect(doses).toHaveLength(demo.medications.intakes.length);
        expect(new Set(doses.map((d) => d.state))).toEqual(new Set(['taken']));
        // The 10:00 pair is what Today and the reminder scene show.
        const next = await window.apiCall(`/api/doses?from=${new Date().toISOString()}&to=${new Date(Date.now() + 3600000).toISOString()}`);
        const name = (id) => data.medications.items.find((m) => String(m.id) === String(id)).name;
        expect(next.map((d) => [name(d.medId), d.state]).sort()).toEqual([['Amlodipine', 'upcoming'], ['Zinc', 'upcoming']]);
    });

    it('refuses a store scene over the golden seed', async () => {
        await load('today');
        expect((await load('store-1-today', '09:41')).error).toContain('run the store-* scenes on their own');
    });

    it('publishes a failed report for a scene the list does not have', async () => {
        expect(await load('no-such-scene')).toMatchObject({ scene: 'no-such-scene', ok: false });
        expect(env.window.CloudVault.importAll).not.toHaveBeenCalled();
    });
});

describe('web visual scene selection', () => {
    const runner = fileURLToPath(new URL('../../../../tests/visual/playwright/run.mjs', import.meta.url));
    function list(filter) {
        const env = { ...process.env };
        if (filter === undefined) delete env.WG_QA_SCENES;
        else env.WG_QA_SCENES = filter;
        return spawnSync(process.execPath, [runner, '--list-scenes'], { env, encoding: 'utf8' });
    }

    it('keeps the ordinary full run only when the scene filter is absent', () => {
        const absent = list(undefined);
        expect(absent.status).toBe(0);
        expect(JSON.parse(absent.stdout)).toEqual(expect.arrayContaining(['today', 'meds-take-reminder-hint', 'trial-consent']));
        expect(absent.stdout).not.toContain('store-'); // other data set: by name only
        expect(JSON.parse(list('store-1-today,store-7-food').stdout)).toEqual(['store-1-today', 'store-7-food']);
        const empty = list('');
        expect(empty.status).toBe(1);
        expect(empty.stderr).toContain('WG_QA_SCENES contains an empty scene name');
    });

    it('selects exactly known eligible scenes and refuses a partial request', () => {
        const chosen = list('meds-take-reminder-hint, trial-consent');
        expect(chosen.status).toBe(0);
        expect(JSON.parse(chosen.stdout)).toEqual(['meds-take-reminder-hint', 'trial-consent']);
        for (const invalid of ['today,no-such-scene', 'today,health-kit-import', 'today,,trial-consent']) {
            const result = list(invalid);
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('WG_QA_SCENES contains');
        }
    });
});
