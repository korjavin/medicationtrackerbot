// Plan 2026-07-05 cloud-c2a, Task 5 — shim-mode contract run of the Settings
// flows against web/domain/settings.js. Drives the real feature code
// (toggleFeatureSetting, saveTabOrder, loadFoodTargets/saveFoodTargets,
// SettingsIntegrations.load/save) through the real window.apiCall
// (core/api.js), which delegates to the cloud shim (web/cloud/js/apishim.js)
// instead of the network. Additive suite — the original (network-mocked)
// settings.*.test.js files keep running unshimmed.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyIncomingReplica, createInMemoryRecordsPort, installApiCache, loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { userContentCount } from '../../../domain/vault.js';
import { createApiRouter, installApiShim } from '../../../cloud/js/apishim.js';
import { createSettingsDomain, TRIALCONSENT_VERSIONS } from '../../../domain/settings.js';
import { createAIClient } from '../../../cloud/js/aiclient.js';
import { computeReminderEntries } from '../../../cloud/js/reminders.js';

describe('cloud shim contract — settings flows (features/settings.js over web/domain/settings.js)', () => {
    let env;

    beforeEach(() => {
        env = loadCloudShimFrontendEnv();
        installApiCache(env.window);
        // The integrations screen mounts web/cloud/js/telegram.js via dynamic
        // import on load; JSDOM has no import callback, so stub the loader
        // seam (the module itself is covered by its own suite).
        env.window.SettingsIntegrations._setTelegramLoader(
            () => Promise.resolve({ mountTelegram: () => {} }));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        env.cleanup();
        env = null;
    });

    it('Check uses a direct in-memory port; registration failure/retry never upgrades this document policy', async () => {
        allowConsoleNoise(); // the genuine egress helper logs a rejected registration status
        const uploads = [];
        let rejectRegistration = false;
        env.window.fetch = vi.fn(async (url, init) => {
            expect(url).toBe('/api/egress-hosts');
            uploads.push(init.body);
            return new Response(null, { status: rejectRegistration ? 503 : 204 });
        });
        const capability = { origins: '["https://api.openai.com"]', origin: 'https://account.example' };
        const shim = installApiShim({}, { records: env.records, win: env.window, documentPolicy: capability });
        await shim('/api/settings/integrations', 'PATCH', { openai: { api_key: 'fixture-first-key', url: 'https://api.openai.com/v1', model: 'gpt-6-luna' } });
        expect(await shim.aiProviderRegistration()).toEqual({ state: 'registered' });
        const provider = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ id: 'fixture-check', object: 'chat.completion', created: 1, model: 'fixture-model', choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'length' }] }), { status: 200 }));
        expect(await shim.checkAIKey({ intent: 'saved', draft: { api_key: '***', url: 'https://api.openai.com/v1' } })).toMatchObject({ state: 'success' });
        expect(provider.mock.calls[0][1].headers.Authorization).toBe('Bearer fixture-first-key');
        rejectRegistration = true;
        await shim('/api/settings/integrations', 'PATCH', { openai: { api_key: 'fixture-second-key', url: 'https://b.example/v1' } });
        expect(await shim.aiProviderRegistration()).toEqual({ state: 'failed' });
        const args = { intent: 'saved', draft: { api_key: '***', url: 'https://b.example/v1' } };
        expect(await shim.checkAIKey(args)).toMatchObject({ state: 'needs_reload' });
        rejectRegistration = false;
        await shim('/api/settings/integrations', 'PATCH', { openai: { api_key: '***' } });
        expect(await shim.aiProviderRegistration()).toEqual({ state: 'registered' });
        capability.origins = '["https://b.example"]';
        const meta = env.document.createElement('meta');
        meta.name = 'medtracker-connect-origins'; meta.content = capability.origins; env.document.head.appendChild(meta);
        expect(await shim.checkAIKey(args)).toMatchObject({ state: 'needs_reload' });
        expect(provider).toHaveBeenCalledTimes(1);
        expect(uploads.every((body) => !body.includes('fixture-') && !body.includes('api_key'))).toBe(true);
        expect(JSON.stringify(await env.window.MedTrackerDB.ApiCache.get('settings_integrations'))).not.toContain('fixture-');
    });

    it('toggleFeatureSetting persists through the shim and GET /api/settings/features echoes it back', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();

        await window.toggleFeatureSetting('bp', false);

        const flags = await window.apiCall('/api/settings/features', 'GET');
        expect(flags.bp).toBe(false);
        expect(window.featureSettings.bp).toBe(false);
    });

    it('a fresh vault (no features record) defaults food ON, and an explicit opt-out survives', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();

        expect((await window.apiCall('/api/settings/features', 'GET')).food).toBe(true);

        await window.toggleFeatureSetting('food', false);
        expect((await window.apiCall('/api/settings/features', 'GET')).food).toBe(false);
    });

    it('weekly_digest now round-trips through the shim (ported as a cloud horizon producer, med-eas.58)', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();

        // weekly_digest defaults off but is now in PORTED_SET — it has no nav tab
        // or /api route, but the flag must persist + read back so the Settings
        // toggle drives the digest push (reminders.js computeDigestEntry).
        const boot0 = await window.apiCall('/api/bootstrap');
        window.SettingsState.applyBootstrapFeatures(boot0.features);
        expect(window.featureSettings.weekly_digest).toBe(false);

        await window.toggleFeatureSetting('weekly_digest', true);

        expect(window.featureSettings.weekly_digest).toBe(true);

        const flags = await window.apiCall('/api/settings/features', 'GET');
        expect(flags.weekly_digest).toBe(true);

        const boot = await window.apiCall('/api/bootstrap');
        expect(boot.features.weekly_digest).toBe(true);
    });

    // med-s93c: `trackers` is DERIVED while no stored key exists — on iff any
    // tracker record lives (archived counts) — and only the user's own flip
    // stores it. No read path writes the features record.
    describe('the trackers feature flag (med-s93c)', () => {
        const getFlags = () => env.window.apiCall('/api/settings/features', 'GET');
        const featuresRows = () => env.records.listRaw('features');

        it('derives off with no tracker, on with one (archived too); reads write nothing', async () => {
            const { window, records } = env;
            expect((await getFlags()).trackers).toBe(false);
            expect((await window.apiCall('/api/bootstrap')).features.trackers).toBe(false);

            // A tombstone is not a tracker.
            await records.put('tracker', { recordId: 'gone', clientTs: 1, deleted: true, name: 'Old' });
            expect((await getFlags()).trackers).toBe(false);

            const t = await window.apiCall('/api/trackers', 'POST', { name: 'Water', kind: 'count', target: { op: 'atLeast', value: 8, period: 'day' } });
            expect((await getFlags()).trackers).toBe(true);
            await window.apiCall(`/api/trackers/${encodeURIComponent(t.id)}`, 'DELETE'); // archive
            expect((await getFlags()).trackers).toBe(true);
            expect((await window.apiCall('/api/init', 'GET')).features.trackers).toBe(true);

            expect(await featuresRows()).toEqual([]);
        });

        it('a stored false beats a tracker record; a stored true holds with none', async () => {
            const { window, records } = env;
            window.rebuildCanonicalBottomNav = vi.fn();
            await records.put('tracker', { recordId: 't1', clientTs: 1, deleted: false, name: 'Water' });

            await window.toggleFeatureSetting('trackers', false);
            expect((await getFlags()).trackers).toBe(false);
            expect(window.featureSettings.trackers).toBe(false);
            expect((await featuresRows())[0].flags).toEqual({ trackers: false });

            await records.del('tracker', 't1');
            await window.toggleFeatureSetting('trackers', true);
            expect((await getFlags()).trackers).toBe(true);
        });

        it('toggling another feature on an undecided account stores no trackers key', async () => {
            const { window, records } = env;
            window.rebuildCanonicalBottomNav = vi.fn();

            await window.toggleFeatureSetting('weight', false);
            expect((await featuresRows())[0].flags).toEqual({ weight: false });

            // So a tracker created later (e.g. on an older bundle) still flips it on.
            await records.put('tracker', { recordId: 't1', clientTs: 1, deleted: false, name: 'Water' });
            expect(await getFlags()).toMatchObject({ weight: false, trackers: true });
        });

        // Argus 30127 #1: a flag change arriving by sync reaches Today's render
        // map (settings_bundle) AND the window.featureSettings readers (the
        // brief) through Today's own settings-bundle refresh, in both
        // directions, with no Settings visit. (The card itself follows the
        // bundle's flag: today.aggregate.test.js.)
        it('a synced tracker / synced off-flip reaches the settings bundle and the brief through loadToday', async () => {
            allowConsoleNoise(); // loadToday touches routes this suite does not map
            const { window, document, records } = env;
            window.eval(fs.readFileSync(new URL('../features/today.js', import.meta.url), 'utf8'));
            window.SettingsState.applyBootstrapFeatures((await window.apiCall('/api/bootstrap')).features);
            const bundleFlag = async () => (await window.DataStore.getCached('settings_bundle'))?.featureSettings?.trackers;
            const briefRowHidden = () => {
                window.DoctorBrief.open();
                const hidden = document.querySelector('#brief-sections input[data-section="trackers"]').closest('label').classList.contains('hidden');
                window.DoctorBrief.close();
                return hidden;
            };
            // What sync.js notifyRecordsChanged does for a pulled record: evict
            // the record type's RECORD_TAGS row, then Today reloads.
            const pulled = async (tags) => { await window.DataStore.invalidateTags(tags); await window.loadToday(); };

            await window.loadToday();
            expect(await bundleFlag()).toBe(false);
            expect(briefRowHidden()).toBe(true);

            await records.put('tracker', { recordId: 't1', clientTs: 1, deleted: false, name: 'Water', kind: 'count', step: 1, target: { op: 'atLeast', value: 8, period: 'day' } });
            await pulled(['trackers', 'settings', 'feature_settings']);
            expect(await bundleFlag()).toBe(true);
            expect(window.featureSettings.trackers).toBe(true);
            expect(briefRowHidden()).toBe(false);

            await records.put('features', { recordId: 'features', clientTs: Date.now(), deleted: false, flags: { trackers: false } });
            await pulled(['settings', 'feature_settings']);
            expect(await bundleFlag()).toBe(false);
            expect(window.featureSettings.trackers).toBe(false);
            expect(briefRowHidden()).toBe(true);
        });

        // An older bundle's setFeature wrote {...OLD_DEFAULTS, ...rec.flags, [f]}:
        // a record it left behind carries every old key but no `trackers`.
        it('a full-map record from an older bundle (no trackers key) still derives', async () => {
            const { records } = env;
            await records.put('features', {
                recordId: 'features', clientTs: 5, deleted: false,
                flags: { food: true, bp: false, weight: true, medication: true, workout: true, health: true, gamification: true, weekly_digest: false },
            });
            expect(await getFlags()).toMatchObject({ bp: false, trackers: false });
            await records.put('tracker', { recordId: 't1', clientTs: 1, deleted: false, name: 'Water' });
            expect((await getFlags()).trackers).toBe(true);
            expect((await featuresRows())[0].clientTs).toBe(5);
        });
    });

    // The cancelled live_hr flag may still sit in an old vault's features record:
    // it loads without error, never reads as enabled, and can't be toggled.
    it('a stored live_hr: true is inert: other flags load, toggle rejects it as unknown', async () => {
        const { window } = env;
        await env.records.put('features', {
            recordId: 'features', clientTs: Date.now(), deleted: false, flags: { bp: false, live_hr: true },
        });

        const flags = await window.apiCall('/api/settings/features', 'GET');
        expect(flags.bp).toBe(false);
        expect(flags.weight).toBe(true);
        expect(flags.live_hr).toBe(false);

        const settingsDomain = createSettingsDomain({ records: env.records, now: Date.now, timeZone: 'UTC' });
        await expect(settingsDomain.setFeature('live_hr', true)).rejects.toMatchObject({ code: 'unknown_feature' });
    });

    // med-8tur.1: the Goal Line route carries the flag map into the read-model —
    // a feature toggled off reports feature_on:false on its row, and the
    // gamification flag gates the whole payload.
    it('GET /api/gamification/goal-line honors the workout/bp/gamification flags', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();

        const on = await window.apiCall('/api/gamification/goal-line', 'GET');
        expect(on.enabled).toBe(true);
        expect(on.goal.status).toBe('no_goal');
        expect(on.workouts.feature_on).toBe(true);
        expect(on.bp.feature_on).toBe(true);

        await window.toggleFeatureSetting('workout', false);
        await window.toggleFeatureSetting('bp', false);
        const off = await window.apiCall('/api/gamification/goal-line', 'GET');
        expect(off.workouts.feature_on).toBe(false);
        expect(off.workouts.scheduled_this_week).toBeNull();
        expect(off.bp.feature_on).toBe(false);

        await window.toggleFeatureSetting('gamification', false);
        expect(await window.apiCall('/api/gamification/goal-line', 'GET')).toEqual({ enabled: false, ed_safe: false });
    });

    // med-njny: ED-safe is its own promise — with Journey off the disabled
    // payload still carries ed_safe, so Today keeps hiding weight numbers.
    it('GET /api/gamification/goal-line carries ed_safe with Journey off', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();
        await window.saveGamificationMode('ed_safe', true);
        await window.toggleFeatureSetting('gamification', false);
        expect(await window.apiCall('/api/gamification/goal-line', 'GET')).toEqual({ enabled: false, ed_safe: true });
        expect((await window.apiCall('/api/bootstrap')).gamification_goal_line).toEqual({ enabled: false, ed_safe: true });
    });

    // med-njny: with Journey off the ED-safe switch stays visible and loaded,
    // and turning it off brings Today's weight numbers back.
    it('Journey off + ED-safe on → the Safety switch is visible and checked; off restores Today weight', async () => {
        allowConsoleNoise(); // loadSettings touches routes this suite does not map
        const { window, document } = env;
        window.rebuildCanonicalBottomNav = vi.fn();
        await window.apiCall('/api/weight', 'POST', { weight: 82.4, measured_at: new Date().toISOString() });
        await window.saveGamificationMode('ed_safe', true);
        await window.toggleFeatureSetting('gamification', false);
        await window.loadSettings();

        const row = document.querySelector('mt-setting-toggle[input-id="gam-mode-ed-safe-toggle"]');
        const edSafe = document.getElementById('gam-mode-ed-safe-toggle');
        expect(row.classList.contains('wg-settings-hidden')).toBe(false);
        expect(row.closest('.wg-settings-features__safety').classList.contains('wg-settings-hidden')).toBe(false);
        expect(edSafe.checked).toBe(true);

        // The frontend harness does not load features/today.js; eval it for
        // the aggregator Today renders from.
        window.eval(fs.readFileSync(new URL('../features/today.js', import.meta.url), 'utf8'));
        const todayWeight = async () => {
            const boot = await window.apiCall('/api/bootstrap');
            const caches = { gamification_goal_line: await window.apiCall('/api/gamification/goal-line', 'GET') };
            return window.TodayDashboard.aggregateToday(boot, caches, new Date()).weightLatest.status;
        };
        expect(await todayWeight()).toBe('disabled');

        edSafe.checked = false;
        edSafe.dispatchEvent(new window.Event('change'));
        await vi.waitFor(async () => expect((await window.apiCall('/api/gamification/mode', 'GET')).ed_safe).toBe(false));
        expect(await todayWeight()).toBe('ok');
    });

    // med-zzqb: the weigh-in reminder is off until the user opts in; a weigh-in
    // cadence pick in the weekly review is an opt-in, and Settings shows it
    // without a reload (journey.js projects it into settings_bundle).
    it('a weigh-in cadence pick turns the Settings weight switch on without a reload', async () => {
        allowConsoleNoise(); // loadSettings touches routes this suite does not map
        const { window, document } = env;
        window.rebuildCanonicalBottomNav = vi.fn();
        await window.loadSettings();
        const sw = document.getElementById('weight-reminders-toggle');
        expect(sw.checked).toBe(false);

        // The harness does not load features/journey.js, nor the (hidden)
        // Journey screen's mount; eval both to render the real weekly review.
        const mount = document.createElement('div');
        mount.id = 'journey-content';
        document.body.appendChild(mount);
        window.eval(fs.readFileSync(new URL('../features/journey.js', import.meta.url), 'utf8'));
        const review = await window.apiCall('/api/gamification/weekly-review', 'GET');
        window.Gamification.render({ enabled: true, weekly_review: review });
        // Weekly is the pressed default with the reminder off: tapping it is
        // still an explicit pick.
        const weekly = mount.querySelector('[data-cadence="weigh_in"] [data-value="weekly"]');
        expect(weekly.getAttribute('aria-pressed')).toBe('true');
        weekly.click();

        await vi.waitFor(async () => expect(await window.apiCall('/api/weight/reminder/status', 'GET'))
            .toMatchObject({ enabled: true, cadence: 'weekly' }));
        await vi.waitFor(async () => expect((await window.DataStore.getCached('settings_bundle')).weightReminderStatus)
            .toMatchObject({ enabled: true, cadence: 'weekly' }));

        // Opening Settings next paints from that cached bundle first; offline
        // (every GET fails, apiCall answers null — core/api.js) it is all there is.
        window.apiCall = vi.fn(async () => null);
        await window.loadSettings();
        expect(sw.checked).toBe(true);
    });

    // med-zzqb: both reminder switches write through applyOptimistic on
    // settings_bundle (rule 9); a failed POST rolls the switch back.
    it('the BP / weight reminder switches persist through the shim; a failed POST restores the switch', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        window.rebuildCanonicalBottomNav = vi.fn();
        await window.loadSettings();
        const optimistic = vi.spyOn(window.DataStore, 'applyOptimistic');
        for (const [id, url] of [['bp-reminders-toggle', '/api/bp/reminder/status'], ['weight-reminders-toggle', '/api/weight/reminder/status']]) {
            const sw = document.getElementById(id);
            sw.checked = true;
            sw.dispatchEvent(new window.Event('change'));
            await vi.waitFor(async () => expect((await window.apiCall(url, 'GET')).enabled).toBe(true));
            expect(sw.checked).toBe(true);
        }
        expect(optimistic.mock.calls.map((c) => c[0])).toEqual(['settings_bundle', 'settings_bundle']);
        expect((await window.DataStore.getCached('settings_bundle')).weightReminderStatus.enabled).toBe(true);

        // apiCall answers null on a failed write (core/api.js); the switch and
        // the bundle go back to ON.
        const realApiCall = window.apiCall;
        window.apiCall = vi.fn(async (url, method, body) => (method === 'POST' ? null : realApiCall(url, method, body)));
        const sw = document.getElementById('weight-reminders-toggle');
        sw.checked = false;
        sw.dispatchEvent(new window.Event('change'));
        await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/weight/reminder/toggle', 'POST', { enabled: false }));
        await vi.waitFor(() => expect(sw.checked).toBe(true));
        expect((await realApiCall('/api/weight/reminder/status', 'GET')).enabled).toBe(true);
    });

    // med-8tur.12: the Journey mode switches persist through the shim and gate
    // the routes — ED-safe hides the Goal Line, narration off turns the probe
    // off and every narrate POST into {text:null}.
    it('saveGamificationMode persists ED-safe / narration and the routes honor them', async () => {
        const { window } = env;

        expect(await window.apiCall('/api/gamification/mode', 'GET'))
            .toEqual({ enabled: true, ed_safe: false, experiments: true, traits: true, narration: true });
        expect((await window.apiCall('/api/gamification/narrate', 'GET')).enabled).toBe(true);

        await window.saveGamificationMode('ed_safe', true);
        await window.saveGamificationMode('narration', false);

        expect(await window.apiCall('/api/gamification/mode', 'GET')).toMatchObject({ ed_safe: true, narration: false });
        expect(await window.apiCall('/api/gamification/goal-line', 'GET')).toMatchObject({ enabled: false, ed_safe: true });
        expect(await window.apiCall('/api/gamification/narrate', 'GET')).toEqual({ enabled: false });
        expect(await window.apiCall('/api/gamification/narrate/weekly', 'POST', {})).toEqual({ text: null });
    });

    // med-8tur.5: the route materializes a reached milestone (floored) and
    // serves it as `milestone` until POST .../ack retires it.
    it('GET /api/gamification/goal-line serves a reached milestone until POST /milestones/:id/ack', async () => {
        const { window, records } = env;
        const ago = (days, hour = 7) => new Date(Date.now() - days * 86400000 - hour * 3600000).toISOString();
        for (let d = 0; d <= 20; d++) {
            await records.put('weight', { recordId: `w-${d}`, clientTs: 1, deleted: false, measured_at: ago(d), weight: 83.8 });
        }
        await records.put('weightgoal', { recordId: 'g1', clientTs: 1, deleted: false, set_at: ago(21), target_weight: 80, start_weight: 85 });

        const first = await window.apiCall('/api/gamification/goal-line', 'GET');
        expect(first.milestone).toMatchObject({ id: 'gamificationmilestone-g1-1', ordinal: 1, count: 5 });
        expect((await records.list('gamificationmilestone'))[0].clientTs).toBe(0);

        expect(await window.apiCall('/api/gamification/milestones/gamificationmilestone-g1-1/ack', 'POST')).toEqual({ ok: true });
        expect((await window.apiCall('/api/gamification/goal-line', 'GET')).milestone).toBeNull();
        expect((await records.list('gamificationmilestone'))[0].acknowledged).toBe(true);
    });

    it('saveTabOrder persists through the shim and is echoed by bootstrap', async () => {
        const { window } = env;
        const order = ['weight', 'bp', 'health'];
        await window.saveTabOrder(order);

        const boot = await window.apiCall('/api/bootstrap');
        expect(boot.settings.tab_order).toEqual(order);
    });

    it('saveFoodTargets persists through the shim and loadFoodTargets reads it back', async () => {
        const { window, document } = env;
        document.getElementById('food-target-calories').value = '1900';
        document.getElementById('food-target-carbs').value = '200';
        document.getElementById('food-target-protein').value = '130';
        document.getElementById('food-target-fat').value = '70';
        window.loadFoodLogs = vi.fn();

        await window.saveFoodTargets();

        document.getElementById('food-target-calories').value = '';
        await window.loadFoodTargets();

        expect(document.getElementById('food-target-calories').value).toBe('1900');
        expect(document.getElementById('food-target-carbs').value).toBe('200');
        expect(document.getElementById('food-target-protein').value).toBe('130');
        expect(document.getElementById('food-target-fat').value).toBe('70');
    });

    it('dismissing a tz suggestion persists and GET /api/settings + bootstrap echo it back', async () => {
        const { window } = env;

        await window.apiCall('/api/tz-suggestion/dismiss', 'POST', { detected_tz: 'Europe/Berlin' });

        const settings = await window.apiCall('/api/settings', 'GET');
        expect(settings.dismissed_tz_suggestion).toBe('Europe/Berlin');

        const boot = await window.apiCall('/api/bootstrap');
        expect(boot.settings.dismissed_tz_suggestion).toBe('Europe/Berlin');
    });

    it('a fresh vault needs first run, and completing it durably flips the flag', async () => {
        const { window } = env;

        const before = await window.apiCall('/api/bootstrap');
        expect(before.needs_first_run).toBe(true);

        await window.apiCall('/api/firstrun/complete', 'POST');

        const after = await window.apiCall('/api/bootstrap');
        expect(after.needs_first_run).toBe(false);
    });

    it('completing first run stores the W1 picks on the firstrun record (bd med-ta2n.1)', async () => {
        const { window, records } = env;

        await window.apiCall('/api/firstrun/complete', 'POST', { picked: ['medication', 'food', 'diary', 7] });

        const all = await records.list('firstrun');
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ first_run_complete: true, picked: ['medication', 'food', 'diary'] });
        expect(all[0].clientTs).toBeGreaterThan(0);
    });

    // bd med-ta2n.3 — W3 Today "Start here": read-only, over the records port.
    it('GET /api/today/start-here: picks in W1 order, a module drops out of missing at its first live record', async () => {
        const { window, records } = env;
        await window.apiCall('/api/firstrun/complete', 'POST', { picked: ['food', 'medication', 'bp', 'weight'] });

        expect(await window.apiCall('/api/today/start-here', 'GET')).toEqual({
            picked: ['medication', 'bp', 'weight', 'food'],
            missing: ['medication', 'bp', 'weight', 'food'],
        });

        // A tombstone is not a record.
        await records.put('bp', { recordId: 'gone', clientTs: 1, deleted: true });
        expect((await window.apiCall('/api/today/start-here', 'GET')).missing).toContain('bp');

        await window.apiCall('/api/bp', 'POST', { systolic: 118, diastolic: 76, pulse: 64, measured_at: new Date().toISOString() });
        const after = await window.apiCall('/api/today/start-here', 'GET');
        expect(after.missing).toEqual(['medication', 'weight', 'food']);
        // Reading it wrote nothing.
        expect((await records.list('firstrun'))[0].picked).toEqual(['food', 'medication', 'bp', 'weight']);
    });

    it('GET /api/today/start-here never lists a module whose feature is off; Diary rides the Vitals flag', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();
        await window.apiCall('/api/firstrun/complete', 'POST', { picked: ['bp', 'food', 'diary'] });
        await window.toggleFeatureSetting('food', false);

        expect(await window.apiCall('/api/today/start-here', 'GET')).toEqual({ picked: ['bp', 'diary'], missing: ['bp', 'diary'] });

        await window.toggleFeatureSetting('health', false);
        expect((await window.apiCall('/api/today/start-here', 'GET')).picked).toEqual(['bp']);
    });

    it('GET /api/today/start-here: a pre-v3 vault (no stored picks) already holding user content gets no block', async () => {
        const { window } = env;
        await window.apiCall('/api/firstrun/complete', 'POST');
        await window.apiCall('/api/bp', 'POST', { systolic: 118, diastolic: 76, pulse: 64, measured_at: new Date().toISOString() });

        expect(await window.apiCall('/api/today/start-here', 'GET')).toEqual({ picked: [], missing: [] });
    });

    // bd med-ta2n.22: the harness port stamps recordType on every row the way
    // sync.js stampAndPut does, so a cross-type count (the W4 protection
    // route's userContentCount over records.list) sees production's shape.
    it('rows written through the shim carry their recordType, so userContentCount counts them', async () => {
        const { window, records } = env;
        await window.apiCall('/api/bp', 'POST', { systolic: 118, diastolic: 76, pulse: 64, measured_at: new Date().toISOString() });
        await records.put('weight', { recordId: 'w1', clientTs: 1, deleted: false, weight: 80 });
        await records.put('weight', { recordId: 'w2', clientTs: 1, deleted: false, weight: 81 });
        await records.del('weight', 'w2');

        const rows = [...await records.list('bp'), ...await records.list('weight')];
        expect(rows.map((r) => r.recordType).sort()).toEqual(['bp', 'weight']);
        expect(userContentCount(rows)).toBe(2);
        expect((await records.listRaw('weight')).find((r) => r.recordId === 'w2')).toMatchObject({ deleted: true, recordType: 'weight' });
    });

    it('GET /api/today/start-here falls back to the six feature flags (never Diary) without stored picks or content', async () => {
        const { window } = env;
        window.rebuildCanonicalBottomNav = vi.fn();
        await window.apiCall('/api/firstrun/complete', 'POST');
        await window.toggleFeatureSetting('workout', false);

        const res = await window.apiCall('/api/today/start-here', 'GET');
        expect(res.picked).toEqual(['medication', 'bp', 'weight', 'health', 'food']);
        expect(res.missing).toEqual(res.picked);
    });

    it('a stale device overwriting the settings singleton cannot un-complete first run', async () => {
        const { window, records } = env;

        await window.apiCall('/api/firstrun/complete', 'POST');

        // Records are last-writer-wins per whole record. Simulate a device that
        // never saw the completion writing the shared `settings` singleton.
        await records.put('settings', {
            recordId: 'settings',
            clientTs: Date.now() + 60000,
            deleted: false,
            timezone: 'Europe/Berlin',
        });

        const boot = await window.apiCall('/api/bootstrap');
        expect(boot.needs_first_run).toBe(false);
    });

    // bd med-wi09.19: the floored zone shows as the account's zone, then an
    // explicit pick replaces it (copy: Miles, Zulip 5852).
    it('Account page: the floored zone reads as the account zone; an explicit pick replaces it', async () => {
        allowConsoleNoise(); // loadSettings touches routes this suite does not map
        env.cleanup();
        env = loadCloudShimFrontendEnv({ timeZone: 'Europe/Berlin' });
        installApiCache(env.window);
        env.window.SettingsIntegrations._setTelegramLoader(() => Promise.resolve({ mountTelegram: () => {} }));
        const { window, document } = env;
        const rowEl = document.getElementById('settings-account-tz-row');
        expect(rowEl.classList.contains('wg-settings-hidden')).toBe(true);
        expect(await window.offlineAwareApiCall.floorTimeZone()).toBe(true); // the boot, after its pull

        await window.loadSettings();
        await vi.waitFor(() => expect(rowEl.classList.contains('wg-settings-hidden')).toBe(false));
        expect(document.getElementById('settings-account-tz').textContent).toBe('Europe/Berlin');
        expect(document.getElementById('settings-account-tz-desc').textContent)
            .toBe('Set automatically. Doses and reminders follow it on every device.');
        expect((await env.records.list('tzfloor'))[0]).toMatchObject({ timezone: 'Europe/Berlin', clientTs: 0 });
        // A bundle without a zone never blanks or hides what shows.
        window.paintAccountTimeZone('', '');
        expect(rowEl.classList.contains('wg-settings-hidden')).toBe(false);
        expect(document.getElementById('settings-account-tz').textContent).toBe('Europe/Berlin');

        await window.apiCall('/api/settings', 'POST', { timezone: 'Asia/Tokyo' });
        await window.DataStore.invalidateKey('settings_bundle');
        await window.loadSettings();
        await vi.waitFor(() => expect(document.getElementById('settings-account-tz').textContent).toBe('Asia/Tokyo'));
        expect(document.getElementById('settings-account-tz-desc').textContent)
            .toBe('Doses and reminders follow this zone on every device.');
    });

    // Argus r1 (1): Today's refetch writes the shared settings_bundle row;
    // Settings opening on that cached row must show the floor's copy, and a
    // Today refetch whose /api/settings read failed must not overwrite it.
    it('Settings opens on the bundle Today cached and shows the floor copy, even with /api/settings down', async () => {
        allowConsoleNoise();
        env.cleanup();
        env = loadCloudShimFrontendEnv({ timeZone: 'Europe/Berlin' });
        installApiCache(env.window);
        env.window.SettingsIntegrations._setTelegramLoader(() => Promise.resolve({ mountTelegram: () => {} }));
        const { window, document } = env;
        await window.offlineAwareApiCall.floorTimeZone();
        const bundle = await window.fetchSettingsBundle();
        expect(bundle).toMatchObject({ timezone: 'Europe/Berlin', timezoneSource: 'floor' });
        await window.DataStore.setCached('settings_bundle', bundle);

        const realApiCall = window.apiCall;
        window.apiCall = (endpoint, ...rest) => (endpoint === '/api/settings'
            ? Promise.resolve(null) : realApiCall(endpoint, ...rest));
        expect(await window.fetchSettingsBundle()).toBeNull();
        await window.loadSettings();
        await vi.waitFor(() => expect(document.getElementById('settings-account-tz').textContent).toBe('Europe/Berlin'));
        expect(document.getElementById('settings-account-tz-desc').textContent)
            .toBe('Set automatically. Doses and reminders follow it on every device.');
    });

    it('local mode: the row reads as this device\'s zone', async () => {
        const { document } = env;
        env.window.paintAccountTimeZone('Asia/Tokyo', 'device');
        expect(document.getElementById('settings-account-tz-desc').textContent)
            .toBe('Set from this device. Doses and reminders follow it.');
    });

    it('completing first run leaves GET /api/settings shape unchanged and does not clobber the singleton', async () => {
        const { window } = env;

        await window.apiCall('/api/tz-suggestion/dismiss', 'POST', { detected_tz: 'Europe/Berlin' });
        await window.saveTabOrder(['weight', 'bp']);

        await window.apiCall('/api/firstrun/complete', 'POST');

        const settings = await window.apiCall('/api/settings', 'GET');
        expect(settings.first_run_complete).toBeUndefined();
        expect(settings.general).toBeUndefined();
        expect(settings.dismissed_tz_suggestion).toBe('Europe/Berlin');
        expect(settings.tab_order).toEqual(['weight', 'bp']);
    });

    it('trial-consent GET defaults every scope to null (never asked) on a fresh vault', async () => {
        const { window } = env;

        const consent = await window.apiCall('/api/settings/trial-consent', 'GET');
        expect(consent).toEqual({ ai: null, voice: null, tg: null, anon: null, updated_at: 0 });
    });

    it('trial-consent PATCH then GET round-trips, and a partial patch preserves other scopes', async () => {
        const { window } = env;

        await window.apiCall('/api/settings/trial-consent', 'PATCH', { ai: true, voice: false });
        let consent = await window.apiCall('/api/settings/trial-consent', 'GET');
        expect(consent.ai).toBe(true);
        expect(consent.voice).toBe(false);
        expect(consent.tg).toBeNull();
        expect(consent.updated_at).toBeGreaterThan(0);

        await window.apiCall('/api/settings/trial-consent', 'PATCH', { tg: true });
        consent = await window.apiCall('/api/settings/trial-consent', 'GET');
        expect(consent.ai).toBe(true);
        expect(consent.voice).toBe(false);
        expect(consent.tg).toBe(true);
    });

    it('trial-consent ignores non-boolean patch values — a malformed patch never widens consent', async () => {
        const { window } = env;

        await window.apiCall('/api/settings/trial-consent', 'PATCH', {
            ai: 'true', voice: 1, tg: {}, extra: true,
        });

        const consent = await window.apiCall('/api/settings/trial-consent', 'GET');
        expect(consent).toEqual({ ai: null, voice: null, tg: null, anon: null, updated_at: expect.any(Number) });
        expect(consent.extra).toBeUndefined();
    });

    it('trial-consent revocation persists: granted then set false reads back false', async () => {
        const { window } = env;

        await window.apiCall('/api/settings/trial-consent', 'PATCH', { ai: true });
        await window.apiCall('/api/settings/trial-consent', 'PATCH', { ai: false });

        expect((await window.apiCall('/api/settings/trial-consent', 'GET')).ai).toBe(false);
    });

    it('trial-consent writes a trialconsent vault singleton (synced record, not localStorage)', async () => {
        const { window, records } = env;

        await window.apiCall('/api/settings/trial-consent', 'PATCH', { voice: true });

        const all = await records.list('trialconsent');
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({
            recordId: 'trialconsent', deleted: false, voice: true, ai: null, tg: null,
        });
        expect(all[0].clientTs).toBeGreaterThan(0);
        expect(window.localStorage.getItem('trialconsent')).toBeNull();
    });

    // bd med-w6gx.48 — a yes counts only for the text version it was given to.
    describe('trial-consent text versions', () => {
        const shipped = { ...TRIALCONSENT_VERSIONS };
        beforeEach(() => { Object.assign(TRIALCONSENT_VERSIONS, { ai: 1, voice: 1, tg: 1, anon: 1 }); });
        afterEach(() => { Object.assign(TRIALCONSENT_VERSIONS, shipped); });

        const URL_ = '/api/settings/trial-consent';
        const read = () => env.window.apiCall(URL_, 'GET');
        const patch = (body) => env.window.apiCall(URL_, 'PATCH', body);
        const stored = async () => (await env.records.list('trialconsent'))[0];
        const seedRow = (fields) => env.records.put('trialconsent', {
            recordId: 'trialconsent', clientTs: 5, deleted: false, ai: null, voice: null, tg: null, anon: null, updated_at: 5, ...fields,
        });
        // What the previous bundle's setTrialConsent writes: the row rebuilt
        // from the five fields it knows, `agreed` dropped.
        const oldClientWrites = async (body) => {
            const { ai, voice, tg, anon } = await stored();
            await seedRow({ ai, voice, tg, anon, ...body });
        };

        // The shipped numbers are pinned beside their texts (features.trial-consent.test.js).
        it('with every version at 1 a row an older bundle wrote reads exactly as before', async () => {
            await seedRow({ ai: true, voice: false, anon: true });
            expect(await read()).toEqual({ ai: true, voice: false, tg: null, anon: true, updated_at: 5 });
        });

        it('with the shipped versions every yes from before the approved text (bd med-w6gx.43) asks again, a no does not', async () => {
            Object.assign(TRIALCONSENT_VERSIONS, shipped);
            await seedRow({ ai: true, voice: true, tg: true, anon: true, agreed: { voice: 1, tg: 1 } });
            expect(await read()).toMatchObject({ ai: null, voice: null, tg: null, anon: null });
            await seedRow({ ai: false, voice: false, tg: false, anon: false });
            expect(await read()).toMatchObject({ ai: false, voice: false, tg: false, anon: false });
        });

        it('a yes below the current version reads null, at it or above reads true; a no reads false at any version', async () => {
            Object.assign(TRIALCONSENT_VERSIONS, { ai: 2, voice: 2, tg: 2 });
            await seedRow({ ai: true, voice: true, tg: true, anon: true, agreed: { voice: 2, tg: 3 } });
            expect(await read()).toMatchObject({ ai: null, voice: true, tg: true, anon: true });
            await seedRow({ ai: false, voice: false, tg: false, agreed: { ai: 1, voice: 2, tg: 9 } });
            expect(await read()).toMatchObject({ ai: false, voice: false, tg: false, anon: null });
        });

        // bd med-w6gx.50: "agreed to an older text" is told apart from "never asked".
        it('outdated names the scopes with a yes to an older text, and is absent for a no, never asked, or a new yes', async () => {
            Object.assign(TRIALCONSENT_VERSIONS, { ai: 2, voice: 2, tg: 2, anon: 2 });
            await seedRow({ ai: true, voice: false, anon: true });
            expect((await read()).outdated).toEqual(['ai', 'anon']);
            await patch({ ai: true, anon: false });
            expect(await read()).not.toHaveProperty('outdated');
            expect(await stored()).not.toHaveProperty('outdated');
        });

        it.each([['2'], [NaN], [Infinity], [2.5], [true], [null], [{}]])('a malformed agreed version (%s) counts as the first text', async (v) => {
            TRIALCONSENT_VERSIONS.ai = 2;
            await seedRow({ ai: true, agreed: { ai: v } });
            expect((await read()).ai).toBeNull();
            await seedRow({ ai: true, agreed: v });
            expect((await read()).ai).toBeNull();
        });

        it('a patch stamps only the scopes it names; the others keep their stored answer and version', async () => {
            Object.assign(TRIALCONSENT_VERSIONS, { ai: 2, voice: 2, tg: 3 });
            await seedRow({ ai: true, voice: false, tg: true, agreed: { tg: 2 } });
            expect(await patch({ voice: true })).toMatchObject({ ai: null, voice: true, tg: null, anon: null });
            // Stored as given: neither erased by the gated read nor stamped anew.
            expect(await stored()).toMatchObject({ ai: true, voice: true, tg: true, anon: null });
            expect((await stored()).agreed).toEqual({ voice: 2, tg: 2 });

            await patch({ ai: true, tg: false });
            expect(await stored()).toMatchObject({ ai: true, voice: true, tg: false });
            expect((await stored()).agreed).toEqual({ ai: 2, voice: 2 });
        });

        it('a patch with no boolean scope writes nothing', async () => {
            await seedRow({ ai: true, voice: false });
            const before = await stored();
            for (const body of [{}, null, { ai: 'true', voice: 1, agreed: { ai: 9 } }]) await patch(body);
            expect(await stored()).toEqual(before);
        });

        it('a patch cannot name the version itself', async () => {
            TRIALCONSENT_VERSIONS.ai = 2;
            await seedRow({ ai: true });
            await patch({ voice: true, agreed: { ai: 2 } });
            expect(await read()).toMatchObject({ ai: null, voice: true });
        });

        it('a revoked consent stays gone: a fresh answer after a tombstone starts clean', async () => {
            await seedRow({ ai: true, agreed: { ai: 1 } });
            await env.records.del('trialconsent', 'trialconsent');
            expect(await patch({ voice: false })).toMatchObject({ ai: null, voice: false });
        });

        it('an old client: reads the new row as before, and its write only ever asks once more', async () => {
            Object.assign(TRIALCONSENT_VERSIONS, { ai: 2, tg: 2 });
            await patch({ ai: true, tg: false });
            // The row keeps the fields the old reader knows, as plain booleans.
            expect(await stored()).toMatchObject({ ai: true, tg: false, voice: null, anon: null, updated_at: expect.any(Number) });
            await oldClientWrites({ voice: true });
            expect((await stored()).agreed).toBeUndefined();
            expect(await read()).toMatchObject({ ai: null, tg: false, voice: true });
            // Allowing again re-stamps it.
            expect(await patch({ ai: true })).toMatchObject({ ai: true, tg: false, voice: true });
        });

        it('two devices on different versions: last write wins and never turns an old yes into a new one', async () => {
            // This device still ships version 1; the peer already allowed text 2.
            await seedRow({ ai: true, agreed: { ai: 2 } });
            expect((await read()).ai).toBe(true);
            await patch({ voice: true });
            expect((await stored()).agreed).toEqual({ ai: 2, voice: 1 });
            // Allowing here means the old text, so the peer asks again.
            await patch({ ai: true });
            Object.assign(TRIALCONSENT_VERSIONS, { ai: 2, voice: 2 });
            expect(await read()).toMatchObject({ ai: null, voice: null });

            // LWW on the whole row: whichever of the two rows wins, ai is not
            // allowed for text 2 unless that row's own yes was given to it.
            const older = { ...(await stored()), clientTs: 100 };
            const newerNo = { ...older, ai: false, agreed: {}, clientTs: 101 };
            for (const [a, b] of [[older, newerNo], [newerNo, older]]) {
                await env.records.put('trialconsent', applyIncomingReplica(a, b));
                expect((await read()).ai).toBe(false);
            }
        });
    });

    it('emergency-kit: the kit page stash files into the synced emergencykit singleton on unlock (bd med-ckm5.2)', async () => {
        const { window, records } = env;
        expect(await window.apiCall('/api/settings/emergency-kit', 'GET')).toBeFalsy();

        // The ceremony page (signup.html) stashes; cloud-boot drains through the shim.
        const { stashKitSaved, drainKitSaved } = await import('../../../cloud/js/kit-state.js');
        stashKitSaved({ savedAt: 1700000000000, how: 'download' }, window.localStorage);
        await drainKitSaved((path, method, body) => window.apiCall(path, method, body), window.localStorage);

        expect(window.localStorage.getItem('wg-emergency-kit-saved')).toBeNull();
        expect(await window.apiCall('/api/settings/emergency-kit', 'GET')).toEqual({ savedAt: 1700000000000, how: 'download' });
        const all = await records.list('emergencykit');
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ recordId: 'emergencykit', deleted: false, how: 'download' });
    });

    it('emergency-kit: an older stash drained late never replaces a newer kit state from another device', async () => {
        const { window } = env;
        await window.apiCall('/api/settings/emergency-kit', 'PUT', { savedAt: 2000, how: 'none' });

        const { stashKitSaved, drainKitSaved } = await import('../../../cloud/js/kit-state.js');
        stashKitSaved({ savedAt: 1000, how: 'download' }, window.localStorage);
        await drainKitSaved((path, method, body) => window.apiCall(path, method, body), window.localStorage);

        expect(await window.apiCall('/api/settings/emergency-kit', 'GET')).toEqual({ savedAt: 2000, how: 'none' });
        await window.apiCall('/api/settings/emergency-kit', 'PUT', { savedAt: 3000, how: 'print' });
        expect(await window.apiCall('/api/settings/emergency-kit', 'GET')).toEqual({ savedAt: 3000, how: 'print' });
    });

    it('emergency-kit: an unknown save method is refused and nothing is written', async () => {
        const { window, records } = env;
        allowConsoleNoise(); // the api layer may log the refused write

        await Promise.resolve(window.apiCall('/api/settings/emergency-kit', 'PUT', { savedAt: 1, how: 'maybe' })).catch(() => {});

        expect(await records.list('emergencykit')).toHaveLength(0);
    });

    it('Integrations round-trip: entering a key, saving, then reloading shows the masked value', async () => {
        const { window, document } = env;
        // A custom food URL stored before the UI was removed (med-bpp9) must
        // survive a save from the form that no longer has the field.
        await window.apiCall('/api/settings/integrations', 'PATCH', { food: { url: 'https://usda.example/v1' } });
        await window.SettingsIntegrations.load();

        document.getElementById('integrations-openai-api-key').value = 'sk-test-dummy-key';
        document.getElementById('integrations-openai-url').value = 'https://api.openai.example/v1';

        await window.SettingsIntegrations.save();

        // The save handler reloads the masked GET view straight into the DOM.
        expect(document.getElementById('integrations-openai-api-key').value).toBe('***');
        expect(document.getElementById('integrations-openai-url').value).toBe('https://api.openai.example/v1');

        // Clear the DOM and reload independently to prove the vault (not just
        // in-memory state) round-trips the value.
        document.getElementById('integrations-openai-api-key').value = '';
        document.getElementById('integrations-openai-url').value = '';
        await window.SettingsIntegrations.load();

        expect(document.getElementById('integrations-openai-api-key').value).toBe('***');
        expect(document.getElementById('integrations-openai-url').value).toBe('https://api.openai.example/v1');
        expect((await window.apiCall('/api/settings/integrations', 'GET')).food.url).toBe('https://usda.example/v1');
    });

    // bd med-yzag: a Save from a page loaded with provider A must never pair
    // A's URL with a key B wrote meanwhile (other device, pull, snapshot).
    // Fixture credentials only.
    describe('a masked Save is bound to the view the page loaded (med-yzag)', () => {
        const A = { api_key: 'fixture-key-a', url: 'https://api.openai.com/v1', model: 'model-a', vision_api_key: 'fixture-photo-a', vision_url: 'https://photos-a.example/v1', vision_model: 'photo-a' };

        // B lands straight in the store, as a pull or snapshot would.
        async function landB(openai) {
            const [row] = await env.records.list('integrations');
            await env.records.put('integrations', { ...row, clientTs: row.clientTs + 1, openai: { ...row.openai, ...openai } });
        }

        // What the AI client would send: URL + Authorization per scope.
        async function sentPairs() {
            const settingsDomain = createSettingsDomain({ records: env.records, now: Date.now, timeZone: 'UTC' });
            const client = createAIClient({ settingsDomain, documentPolicy: { origins: '[]', origin: 'https://account.example' } });
            const calls = [];
            const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
                calls.push({ url: String(url), auth: init.headers.Authorization });
                return new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 });
            });
            await client.listModels({ scope: 'text', refresh: true });
            await client.listModels({ scope: 'vision', refresh: true });
            spy.mockRestore();
            return calls;
        }

        async function loadA(page) {
            await env.window.apiCall('/api/settings/integrations', 'PATCH', { openai: A });
            await env.window.SettingsIntegrations.load();
            return page;
        }

        it.each([
            ['an explicit photo key', { api_key: 'fixture-key-b', url: 'https://b.example/v1', vision_api_key: 'fixture-photo-b', vision_url: 'https://photos-b.example/v1' },
                [{ url: 'https://b.example/v1/models', auth: 'Bearer fixture-key-b' }, { url: 'https://photos-b.example/v1/models', auth: 'Bearer fixture-photo-b' }]],
            ['an inherited photo key', { api_key: 'fixture-key-b', url: 'https://b.example/v1', vision_api_key: '', vision_url: '' },
                [{ url: 'https://b.example/v1/models', auth: 'Bearer fixture-key-b' }, { url: 'https://b.example/v1/models', auth: 'Bearer fixture-key-b' }]],
        ])('B changed the endpoint (%s): the stale Save is refused, B keeps its own pairs, the form moves to B', async (_, b, pairs) => {
            const { window, document } = env;
            const page = await loadA(window.SettingsView.openSettingsPage('integrations'));
            const cachedA = await window.MedTrackerDB.ApiCache.get('settings_integrations');
            await landB(b);
            const toasts = [];
            window.safeToast = (msg) => toasts.push(msg);
            const model = document.getElementById('integrations-openai-model');
            model.value = 'model-edited';
            model.dispatchEvent(new window.Event('input', { bubbles: true }));

            await window.SettingsIntegrations.save();

            expect(toasts).toEqual(['Your changes weren’t saved: your AI provider settings changed since you opened this page. The form now shows the saved settings; check them and save again.']);
            expect(await sentPairs()).toEqual(pairs);
            expect((await env.records.list('integrations'))[0].openai.model).toBe('model-a');
            // The optimistic cache row rolled back to what it held before Save.
            expect(await window.MedTrackerDB.ApiCache.get('settings_integrations')).toEqual(cachedA);
            // Recovery fully applied B: B is the new baseline, so an unchanged
            // Save from it now goes through.
            expect(document.getElementById('integrations-openai-url').value).toBe('https://b.example/v1');
            expect(document.getElementById('integrations-openai-model').value).toBe('model-a');
            expect(page.el.querySelector('.wg-pagebar .wg-btn--primary').disabled).toBe(false);
            await window.SettingsIntegrations.save();
            expect(toasts.at(-1)).toBe('Integrations saved.');
            expect(await sentPairs()).toEqual(pairs);
            page.close();
        });

        it('B rotated the key at the same endpoint: the Save proceeds and keeps B\'s key with the form\'s public fields', async () => {
            const { window, document } = env;
            const page = await loadA(window.SettingsView.openSettingsPage('integrations'));
            await landB({ api_key: 'fixture-key-rotated' });
            const model = document.getElementById('integrations-openai-model');
            model.value = 'model-edited';
            model.dispatchEvent(new window.Event('input', { bubbles: true }));

            await window.SettingsIntegrations.save();

            const [row] = await env.records.list('integrations');
            expect(row.openai).toMatchObject({ api_key: 'fixture-key-rotated', url: A.url, model: 'model-edited' });
            page.close();
        });

        it('no ifMatch (an older UI bundle) keeps the unconditional merge; a non-object ifMatch is refused', async () => {
            const { window } = env;
            await window.apiCall('/api/settings/integrations', 'PATCH', { openai: A });
            await landB({ api_key: 'fixture-key-b', url: 'https://b.example/v1' });
            const res = await window.apiCall('/api/settings/integrations', 'PATCH', { openai: { api_key: '***', url: 'https://c.example/v1' } });
            expect(res.openai).toMatchObject({ api_key: '***', url: 'https://c.example/v1' });
            expect((await env.records.list('integrations'))[0].openai).toMatchObject({ api_key: 'fixture-key-b', url: 'https://c.example/v1' });

            for (const ifMatch of [null, 'view', [], 7]) {
                const refused = await window.apiCall('/api/settings/integrations', 'PATCH', { openai: { url: 'https://d.example/v1' }, ifMatch });
                expect(refused.conflict).toBe(true);
                expect(JSON.stringify(refused)).not.toContain('fixture-');
            }
            expect((await env.records.list('integrations'))[0].openai.url).toBe('https://c.example/v1');
        });
    });
});

// med-inf4.9 (kit RO1–RO3): the one-time BP / weight reminder offer after the
// user's own Features switch off → on, and the time dialog on the Reminders
// row. Real app.js / settings.js over the real shim and domain.
describe('cloud shim contract — the measure reminder offer and time dialog (med-inf4.9)', () => {
    let env;
    const setup = (seedRecords) => {
        env = loadCloudShimFrontendEnv({ seedRecords, timeZone: 'UTC' });
        installApiCache(env.window);
        env.window.rebuildCanonicalBottomNav = vi.fn();
        return env;
    };
    afterEach(() => { env?.cleanup(); env = null; });

    const dialog = () => env.document.querySelector('mt-modal.mt-confirm-modal');
    const openDialog = () => vi.waitFor(() => { if (!dialog()) throw new Error('no dialog'); return dialog(); });
    const pref = async (type) => (await env.records.list(type)).find((r) => r.recordId === type && !r.deleted);
    // The user's own Features switch (app.js change handler).
    const flip = async (kind, on) => {
        const input = env.document.getElementById(`${kind}-feature-toggle`);
        input.checked = on;
        input.dispatchEvent(new env.window.Event('change'));
        await vi.waitFor(() => expect(env.window.featureSettings[kind]).toBe(on));
        await new Promise((r) => setTimeout(r, 0));
    };
    const step = (d, label, n) => { for (let i = 0; i < n; i++) d.querySelector(`.wg-stepper__btn[aria-label="${label}"]`).click(); };

    it('BP off → on with no pref: the offer (20:00) → Remind me at 07:00 enables it, the horizon fires at 07:00, no second offer', async () => {
        const { window, document, records } = setup();
        await flip('bp', false);
        expect(dialog()).toBeNull(); // off never offers
        await flip('bp', true);
        const d = await openDialog();
        expect(d.querySelector('.wg-dialog__title').textContent).toBe('Remind you to measure blood pressure?');
        expect(d.querySelector('.wg-stepper__val').textContent).toBe('20:00');
        expect(d.querySelector('.mt-confirm-modal__message').textContent).toBe('Daily, unless you measured recently.');
        expect(d.querySelector('.mt-confirm-modal__cancel').textContent).toBe('Not now');
        // Kit RO1: the actions row sits under the body, not beside the title.
        expect(d.lastElementChild.classList.contains('wg-dialog__acts')).toBe(true);
        expect(await pref('bpreminderpref')).toBeUndefined(); // showing writes nothing

        step(d, 'Earlier', 13);
        expect(d.querySelector('.wg-stepper__val').textContent).toBe('07:00');
        d.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(() => expect(document.getElementById('bp-reminders-toggle').checked).toBe(true));
        const status = await window.apiCall('/api/bp/reminder/status', 'GET');
        expect(status).toMatchObject({ enabled: true, preferred_reminder_hour: 7, pref_set: true });
        expect((await pref('bpreminderpref')).pref_set).toBeUndefined(); // never stored
        const bp = (await computeReminderEntries({}, { records, timeZone: 'UTC' })).filter((e) => e.kind === 'bp');
        expect(bp.length).toBeGreaterThan(0);
        for (const e of bp) expect(new Date(e.fireAtUnix * 1000).getUTCHours()).toBe(7);

        await flip('bp', false);
        await flip('bp', true);
        expect(dialog()).toBeNull();
    });

    // med-inf4.16: a decline is a floor (CLAUDE.md rule 12) — exactly
    // { enabled: false } at clientTs 0 via putIfAbsent, no hour/cadence/mutes.
    const FLOOR = (type) => ({ recordId: type, deleted: false, clientTs: 0, enabled: false, recordType: type });

    it('weight: Not now writes the floored enabled false (the answer), and the next off → on offers nothing', async () => {
        const { document, records } = setup();
        const putIfAbsent = vi.spyOn(records, 'putIfAbsent');
        await flip('weight', false);
        await flip('weight', true);
        const d = await openDialog();
        expect(d.querySelector('.wg-dialog__title').textContent).toBe('Remind you to weigh in?');
        expect(d.querySelector('.wg-stepper__val').textContent).toBe('09:00');
        expect(d.querySelector('.mt-confirm-modal__message').textContent).toBe('A week after your last weigh-in.');
        d.querySelector('.mt-confirm-modal__cancel').click();
        await vi.waitFor(async () => expect(await pref('weightreminderpref')).toEqual(FLOOR('weightreminderpref')));
        expect(putIfAbsent).toHaveBeenCalledWith('weightreminderpref', expect.objectContaining({ clientTs: 0 }));
        expect(document.getElementById('weight-reminders-toggle').checked).toBe(false);

        await flip('weight', false);
        await flip('weight', true);
        expect(dialog()).toBeNull();
    });

    it('BP: a dismiss (Esc) writes the same floor; the status reads the defaults', async () => {
        const { window, document } = setup();
        await flip('bp', false);
        await flip('bp', true);
        const d = await openDialog();
        d.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await vi.waitFor(async () => expect(await pref('bpreminderpref')).toEqual(FLOOR('bpreminderpref')));
        expect(await window.apiCall('/api/bp/reminder/status', 'GET')).toMatchObject({ enabled: false, preferred_reminder_hour: 20, pref_set: true });
        expect(document.getElementById('bp-reminders-toggle').checked).toBe(false);
        await flip('bp', false);
        await flip('bp', true);
        expect(dialog()).toBeNull();
    });

    it('two devices: B (empty mirror) declines while A holds enabled 07:00 — both converge on A\'s reminder', async () => {
        const aRec = { recordId: 'bpreminderpref', recordType: 'bpreminderpref', deleted: false, clientTs: Date.now(), enabled: true, preferred_reminder_hour: 7 };
        const { window, records } = setup(); // device B
        await flip('bp', false);
        await flip('bp', true);
        (await openDialog()).querySelector('.mt-confirm-modal__cancel').click();
        await vi.waitFor(async () => expect(await pref('bpreminderpref')).toEqual(FLOOR('bpreminderpref')));
        const bRec = await pref('bpreminderpref');

        // Each device applies the other's record through sync's strict-> LWW.
        expect(applyIncomingReplica(aRec, bRec)).toBe(aRec); // on A
        const onB = applyIncomingReplica(bRec, aRec);
        expect(onB).toBe(aRec);
        await records.put('bpreminderpref', onB);
        expect(await window.apiCall('/api/bp/reminder/status', 'GET')).toMatchObject({ enabled: true, preferred_reminder_hour: 7 });
    });

    it('a record that landed while the offer was open survives Not now unchanged', async () => {
        const { records } = setup();
        const putIfAbsent = vi.spyOn(records, 'putIfAbsent');
        await flip('weight', false);
        await flip('weight', true);
        const d = await openDialog();
        const other = { recordId: 'weightreminderpref', deleted: false, clientTs: Date.now(), enabled: true, preferred_reminder_hour: 7, cadence: 'daily' };
        await records.put('weightreminderpref', other); // another device's pick arrives via sync
        d.querySelector('.mt-confirm-modal__cancel').click();
        await vi.waitFor(() => expect(putIfAbsent).toHaveBeenCalledWith('weightreminderpref', expect.anything()));
        expect(await pref('weightreminderpref')).toEqual({ ...other, recordType: 'weightreminderpref' });
    });

    it('the decline route: ignores enabled and the hour, returns the stored status when it loses, schedules no recompute', async () => {
        // Router seam with the recompute effect injected, as in cloud.shim-contract.reminders.test.js.
        const scheduleReminderRecompute = vi.fn();
        const records = createInMemoryRecordsPort({
            bpreminderpref: [{ recordId: 'bpreminderpref', deleted: false, clientTs: 5, enabled: true, preferred_reminder_hour: 7 }],
        });
        const router = createApiRouter(null, { records, timeZone: 'UTC', effects: { scheduleReminderRecompute } });
        const res = await router('/api/bp/reminder/toggle', 'POST', { enabled: false, declined: true, preferred_reminder_hour: 99 });
        expect(res).toMatchObject({ enabled: true, preferred_reminder_hour: 7, pref_set: true });
        expect((await records.list('bpreminderpref'))[0]).toMatchObject({ clientTs: 5, enabled: true });

        const weight = await router('/api/weight/reminder/toggle', 'POST', { enabled: true, declined: true });
        expect(weight).toMatchObject({ enabled: false, preferred_reminder_hour: 9, cadence: 'weekly', pref_set: true });
        expect(scheduleReminderRecompute).not.toHaveBeenCalled();

        // Remind me / the switch stay real writes at now() and recompute.
        const before = Date.now();
        await router('/api/weight/reminder/toggle', 'POST', { enabled: true, preferred_reminder_hour: 8 });
        expect((await records.list('weightreminderpref'))[0]).toMatchObject({ enabled: true, preferred_reminder_hour: 8 });
        expect((await records.list('weightreminderpref'))[0].clientTs).toBeGreaterThanOrEqual(before);
        expect(scheduleReminderRecompute).toHaveBeenCalledTimes(1);
    });

    it('an existing pref record (either value) means no offer', async () => {
        setup({
            bpreminderpref: [{ recordId: 'bpreminderpref', clientTs: 1, deleted: false, enabled: false, preferred_reminder_hour: 20 }],
            weightreminderpref: [{ recordId: 'weightreminderpref', clientTs: 1, deleted: false, enabled: true, preferred_reminder_hour: 9 }],
        });
        for (const kind of ['bp', 'weight']) {
            await flip(kind, false);
            await flip(kind, true);
        }
        expect(dialog()).toBeNull();
    });

    it('first run (toggleFeatureSetting called directly) never offers', async () => {
        const { window } = setup();
        await window.toggleFeatureSetting('bp', true);
        await new Promise((r) => setTimeout(r, 0));
        expect(dialog()).toBeNull();
    });

    it('a failed Remind me write rolls back: switch off, no record, the offer comes back on the next off → on', async () => {
        allowConsoleNoise();
        const { window, document } = setup();
        await flip('bp', false);
        await flip('bp', true);
        const realApiCall = window.apiCall;
        // apiCall's failure contract (core/api.js): it surfaces the error itself
        // and resolves null.
        window.apiCall = vi.fn(async (url, method, body) => (url === '/api/bp/reminder/toggle' ? null : realApiCall(url, method, body)));
        (await openDialog()).querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(() => expect(window.apiCall).toHaveBeenCalledWith('/api/bp/reminder/toggle', 'POST', { enabled: true, preferred_reminder_hour: 20 }));
        await new Promise((r) => setTimeout(r, 0));
        expect(document.getElementById('bp-reminders-toggle').checked).toBe(false);
        expect(await pref('bpreminderpref')).toBeUndefined();

        window.apiCall = realApiCall;
        await flip('bp', false);
        await flip('bp', true);
        (await openDialog()).querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(async () => expect(await pref('bpreminderpref')).toMatchObject({ enabled: true, preferred_reminder_hour: 20 }));
    });

    it('RO3: tapping the Weight row body changes the hour of an enabled reminder; enabled and the mutes stay', async () => {
        const snoozed = Date.now() + 60 * 60 * 1000;
        const { window, document } = setup({
            weightreminderpref: [{ recordId: 'weightreminderpref', clientTs: 1, deleted: false, enabled: true, preferred_reminder_hour: 9, snoozed_until: snoozed, dont_remind_until: null }],
        });
        document.getElementById('weight-reminders-toggle').checked = true;
        const body = document.getElementById('weight-reminders-toggle').closest('mt-setting-toggle').querySelector('.wg-setting__body');
        expect(body.getAttribute('role')).toBe('button');

        body.click();
        let d = await openDialog();
        expect(d.querySelector('.wg-dialog__title').textContent).toBe('Weight reminder');
        expect(d.querySelector('.mt-confirm-modal__cancel').textContent).toBe('Cancel');
        expect(d.querySelector('.mt-confirm-modal__confirm').textContent).toBe('Save');
        step(d, 'Later', 1);
        d.querySelector('.mt-confirm-modal__cancel').click();
        await new Promise((r) => setTimeout(r, 0));
        expect((await pref('weightreminderpref')).preferred_reminder_hour).toBe(9); // Cancel writes nothing

        body.click();
        d = await openDialog();
        step(d, 'Later', 1);
        d.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(async () => expect((await pref('weightreminderpref')).preferred_reminder_hour).toBe(10));
        expect(await window.apiCall('/api/weight/reminder/status', 'GET')).toMatchObject({
            enabled: true, preferred_reminder_hour: 10, snoozed_until: snoozed, dont_remind_until: 0, // muteMs: none = 0
        });
        expect(document.getElementById('weight-reminders-toggle').checked).toBe(true);
    });

    it('RO3: Save while another device turned the reminder off keeps it off (hour-only write)', async () => {
        const { window, document, records } = setup({
            bpreminderpref: [{ recordId: 'bpreminderpref', clientTs: 1, deleted: false, enabled: true, preferred_reminder_hour: 20 }],
        });
        document.getElementById('bp-reminders-toggle').checked = true;
        document.getElementById('bp-reminders-toggle').closest('mt-setting-toggle').querySelector('.wg-setting__body').click();
        const d = await openDialog();
        // The other device's off lands through sync while the dialog is open.
        await records.put('bpreminderpref', { ...(await pref('bpreminderpref')), clientTs: Date.now(), enabled: false });
        step(d, 'Earlier', 2);
        d.querySelector('.mt-confirm-modal__confirm').click();
        await vi.waitFor(async () => expect(await pref('bpreminderpref')).toMatchObject({ enabled: false, preferred_reminder_hour: 18 }));
        expect(await window.apiCall('/api/bp/reminder/status', 'GET')).toMatchObject({ enabled: false, preferred_reminder_hour: 18 });
    });
});
