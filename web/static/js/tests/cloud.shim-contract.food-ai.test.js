// Plan 2026-07-06 cloud-c2c, Task 6 — shim-mode contract run of the client-
// side food-AI flows (features/food/{add-sheet,photo,ai-undo}.js's
// window.__MEDTRACKER_CLOUD__ branches) against web/domain/foodai.js +
// web/cloud/js/aiclient.js. The AI provider call never touches the shim
// (apishim.js deliberately excludes it) — it goes straight from the browser
// to the user's own OpenAI(-compatible) endpoint, so the only thing this
// suite fakes is that provider's HTTP response, at the `fetch` boundary.
//
// web/cloud/js/aiclient.js is a real ES module (not a classic script
// injected into env.window), so its bare `fetch`/`FileReader` calls resolve
// against THIS test file's own realm (vitest runs with environment: 'node',
// see vitest.config.mjs) rather than env.window's separate JSDOM instance.
// Node has no FileReader global, so it's stubbed from env.window (which has
// a real one) for the duration of each test; the picked File is likewise
// constructed via env.window.File so both come from the same JSDOM realm.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createAIClient } from '../../../cloud/js/aiclient.js';
import { createSettingsDomain, TRIALCONSENT_VERSIONS } from '../../../domain/settings.js';
import { installApiCache, loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';

function flushPromises() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

// Describe → Estimate (parse-only) → Log through the real Add sheet
// (features/food/add-sheet.js, med-xso6.17). Parse failures surface through
// safeToast, which falls back to safeAlert here (no SyncManager in this
// harness). `log: false` stops at the review.
async function describeAndLog(window, document, text, { log = true } = {}) {
    window.showAddFoodModal({ view: 'describe' });
    document.getElementById('food-add-describe-text').value = text;
    await window.FoodLog.addSheet.estimate();
    const review = window.FoodLog.addSheet.state.review;
    if (log && review && review.length) await window.FoodLog.addSheet.commitReview();
    await flushPromises();
}

function makeImageFile(env, name = 'meal.jpg', sizeBytes) {
    const W = env.window;
    const bytes = sizeBytes ? new Uint8Array(sizeBytes) : new Uint8Array([1, 2, 3, 4]);
    return new W.File([new W.Blob([bytes])], name, { type: 'image/jpeg' });
}

function chatCompletionResponse(items) {
    const body = JSON.stringify({ items });
    return {
        ok: true,
        status: 200,
        async text() {
            return JSON.stringify({ choices: [{ message: { content: body } }] });
        }
    };
}

async function setOpenAIKey(window) {
    await window.apiCall('/api/settings/integrations', 'PATCH', {
        openai: { api_key: 'sk-test-dummy', url: 'https://api.example.test/v1' }
    });
}

// aiclient.js reads the trial flag from ITS realm's document (Node has none
// under vitest environment: 'node') — stub it with env.window's JSDOM
// document carrying the <meta> that injectCloudBoot splices server-side.
function enableTrialAI(env) {
    const meta = env.document.createElement('meta');
    meta.name = 'medtracker-trial-ai';
    meta.content = '1';
    env.document.head.appendChild(meta);
    vi.stubGlobal('document', env.document);
}

// The consent gate (bd med-yor.2) refuses trial transmission until the scope
// reads exactly true — trial fixtures grant it through the real shim route.
async function grantTrialConsent(window, patch = { ai: true }) {
    await window.apiCall('/api/settings/trial-consent', 'PATCH', patch);
}

describe('cloud shim contract — food AI flows (features/food/{add-sheet,photo,ai-undo}.js over web/domain/foodai.js)', () => {
    let env;

    beforeEach(() => {
        env = loadCloudShimFrontendEnv();
        installApiCache(env.window);
        env.window.__MEDTRACKER_CLOUD__ = true;
        env.window.loadFoodLogs = vi.fn();
        env.window.loadToday = vi.fn();
        env.window.safeAlert = vi.fn();

        // aiclient.js's fileToDataURL runs in this test file's own module
        // realm (Node), which has no FileReader global — borrow env.window's
        // real one so it's realm-consistent with the File it's asked to read
        // (also constructed via env.window.File, see makeImageFile above).
        vi.stubGlobal('FileReader', env.window.FileReader);

        const video = env.document.getElementById('food-scanner-video');
        if (video) {
            video.pause = vi.fn();
            video.srcObject = null;
        }
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        try { env.document.querySelectorAll('.wg-food-photo-summary').forEach((el) => el.remove()); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    it('description happy path: parses via the provider, creates real logs, then undo removes them', async () => {
        const { window, document } = env;
        await setOpenAIKey(window);

        const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse([
            { name: 'Grilled chicken', weight_grams: 200, carbs_100g: 0, protein_100g: 30, fat_100g: 4 },
            { name: 'White rice', weight_grams: 150, carbs_100g: 28, protein_100g: 2.7, fat_100g: 0.3 }
        ]));
        vi.stubGlobal('fetch', fetchSpy);

        await describeAndLog(window, document, '200g grilled chicken with rice', { log: false });
        // Estimate is parse-only: the review holds the items, the vault has none.
        expect(window.FoodLog.addSheet.state.review.map((it) => it.name)).toEqual(['Grilled chicken', 'White rice']);
        expect((await window.apiCall('/api/food/log?days=1')).flatMap((g) => g.logs)).toHaveLength(0);
        await window.FoodLog.addSheet.commitReview();
        await flushPromises();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0][0]).toBe('https://api.example.test/v1/chat/completions');

        const grouped = await window.apiCall('/api/food/log?days=1');
        const logs = grouped.flatMap((g) => g.logs);
        expect(logs.map((l) => l.name).sort()).toEqual(['Grilled chicken', 'White rice']);

        // Parity with Go's CalculateMacros (int-trunc, 4c+4p+9f): 200g grilled
        // chicken @ protein_100g=30, fat_100g=4 -> protein 60, fat 8, 312 kcal.
        // Guards against a coefficient/truncation regression in calculateMacros.
        expect(logs.find((l) => l.name === 'Grilled chicken')).toMatchObject({
            weight: 200, carbs: 0, protein: 60, fat: 8, calories: 312,
        });

        // med-5jq.4: every AI item reconciles against the catalog; two new
        // foods create two products, each log linked to its own.
        const products = await window.apiCall('/api/food/products', 'GET');
        expect(products.total).toBe(2);
        expect(logs.every((l) => l.product_id)).toBe(true);
        expect(new Set(logs.map((l) => l.product_id)).size).toBe(2);

        window.safeConfirm = vi.fn(async (_msg, cb) => { await cb(true); });
        const summaryStub = { showRemoved: vi.fn(), showError: vi.fn() };
        await window.undoFoodAIItems(logs, summaryStub);
        await flushPromises();

        expect(summaryStub.showRemoved).toHaveBeenCalledWith(2);
        const grouped2 = await window.apiCall('/api/food/log?days=1');
        expect(grouped2.flatMap((g) => g.logs)).toHaveLength(0);
    });

    it('photo happy path: uploadFoodPhotoFile parses for review (dry run), Log writes the result', async () => {
        const { window } = env;
        await setOpenAIKey(window);

        const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse([
            { name: 'Salad', weight_grams: 180, carbs_100g: 5, protein_100g: 2, fat_100g: 3 }
        ]));
        vi.stubGlobal('fetch', fetchSpy);

        const file = makeImageFile(env);
        await window.uploadFoodPhotoFile(file);
        await flushPromises();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        // Parse-only: the review shows the item, nothing is logged yet.
        expect(window.FoodLog.addSheet.state.review.map((it) => it.name)).toEqual(['Salad']);
        expect((await window.apiCall('/api/food/log?days=1')).flatMap((g) => g.logs)).toHaveLength(0);

        await window.FoodLog.addSheet.commitReview();
        await flushPromises();
        const grouped = await window.apiCall('/api/food/log?days=1');
        const logs = grouped.flatMap((g) => g.logs);
        expect(logs.map((l) => l.name)).toEqual(['Salad']);
    });

    it('fallback path: a response_format rejection retries once without it, and the item still logs', async () => {
        const { window, document } = env;
        await setOpenAIKey(window);

        const rejection = {
            ok: false,
            status: 400,
            async text() { return JSON.stringify({ error: { message: 'model does not support response_format' } }); }
        };
        const success = chatCompletionResponse([
            { name: 'Oatmeal', weight_grams: 250, carbs_100g: 12, protein_100g: 3, fat_100g: 2 }
        ]);
        const fetchSpy = vi.fn()
            .mockResolvedValueOnce(rejection)
            .mockResolvedValueOnce(success);
        vi.stubGlobal('fetch', fetchSpy);

        await describeAndLog(window, document, 'a bowl of oatmeal');

        expect(fetchSpy).toHaveBeenCalledTimes(2);
        const secondBody = JSON.parse(fetchSpy.mock.calls[1][1].body);
        expect(secondBody.response_format).toBeUndefined();

        const grouped = await window.apiCall('/api/food/log?days=1');
        expect(grouped.flatMap((g) => g.logs).map((l) => l.name)).toEqual(['Oatmeal']);
    });

    it('missing-key hint: no fetch is attempted and safeAlert mentions Settings/Integrations', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        const fetchSpy = vi.fn();
        vi.stubGlobal('fetch', fetchSpy);

        await describeAndLog(window, document, 'two eggs');

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/Settings.*Integrations/i));
    });

    it('oversized photo rejection: an 8MB+ file is rejected via safeAlert without calling fetch', async () => {
        allowConsoleNoise();
        const { window } = env;
        await setOpenAIKey(window);
        const fetchSpy = vi.fn();
        vi.stubGlobal('fetch', fetchSpy);

        const bigFile = makeImageFile(env, 'huge.jpg', 8 * 1024 * 1024 + 10);
        await window.uploadFoodPhotoFile(bigFile);
        await flushPromises();

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/8\s*MB/i));
    });

    it('trial fallback: no vault key + trial meta flag routes to the same-origin proxy with no model and no Authorization', async () => {
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse([
            { name: 'Banana', weight_grams: 120, carbs_100g: 23, protein_100g: 1.1, fat_100g: 0.3 }
        ]));
        vi.stubGlobal('fetch', fetchSpy);

        await describeAndLog(window, document, 'a banana');

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0][0]).toBe('/api/trial/openai/chat/completions');
        const [, init] = fetchSpy.mock.calls[0];
        expect(init.headers.Authorization).toBeUndefined();
        const body = JSON.parse(init.body);
        expect(body.model).toBeUndefined();
        expect(body.response_format).toBeDefined();

        const grouped = await window.apiCall('/api/food/log?days=1');
        expect(grouped.flatMap((g) => g.logs).map((l) => l.name)).toEqual(['Banana']);
    });

    it('trial fallback photo: parseMealFromImage hits the proxy with ?vision=1', async () => {
        const { window } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse([
            { name: 'Salad', weight_grams: 180, carbs_100g: 5, protein_100g: 2, fat_100g: 3 }
        ]));
        vi.stubGlobal('fetch', fetchSpy);

        await window.uploadFoodPhotoFile(makeImageFile(env));
        await flushPromises();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0][0]).toBe('/api/trial/openai/chat/completions?vision=1');
    });

    it('trial 429: rate-limit response surfaces the distinct trial-limit message', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 429,
            async text() { return JSON.stringify({ error: 'trial_rate_limit', retry_after_seconds: 60 }); }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/trial limit/i));
    });

    // bd med-d5t.5 — a daily budget is not a rate limit. "Wait a minute" and
    // "the shared budget is gone until tomorrow" ask different things of the
    // user, so the proxy sends its own code and the client says something
    // actionable rather than reusing the rate-limit copy.
    it('trial 429 trial_budget_exhausted (account): tells the user their allowance is spent', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 429,
            async text() { return JSON.stringify({ error: 'trial_budget_exhausted', scope: 'account', resets_at: '2026-07-11T00:00:00Z' }); }
        }));

        await describeAndLog(window, document, 'a banana');

        const [msg] = window.safeAlert.mock.calls.at(-1);
        expect(msg).toMatch(/your AI allowance for today/i);
        expect(msg).toMatch(/own OpenAI key/i);
        // Not the per-minute copy: retrying in a minute will not help.
        expect(msg).not.toMatch(/try again in a minute/i);
    });

    it('trial 429 trial_budget_exhausted (global): names the shared pool, not the user', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 429,
            async text() { return JSON.stringify({ error: 'trial_budget_exhausted', scope: 'global' }); }
        }));

        await describeAndLog(window, document, 'a banana');

        const [msg] = window.safeAlert.mock.calls.at(-1);
        expect(msg).toMatch(/shared AI budget for this server/i);
    });

    it('trial 503 trial_budget_unavailable: the check failed, so nothing was spent', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            async text() { return JSON.stringify({ error: 'trial_budget_unavailable' }); }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/unavailable right now/i));
    });

    it.each([
        [undefined, /This iPhone has already used/],
        ['phone', /This phone has already used/],
    ])('trial 403 trial_already_used names the device (shell device=%s)', async (device, expected) => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);
        if (device) vi.stubGlobal('LocalNotifications', { copy: { device } });

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 403,
            async text() { return JSON.stringify({ error: 'trial_already_used' }); }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(expected));
    });

    it('trial 503: unconfigured proxy degrades to the plain no-key error', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            async text() { return JSON.stringify({ error: 'trial_not_configured' }); }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/Settings.*Integrations/i));
        expect(window.safeAlert).not.toHaveBeenCalledWith(expect.stringMatching(/trial limit/i));
    });

    it('reverse-proxy 503 (non-JSON body): generic friendly message, not the no-key error', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        // Traefik emits its own 503 while the backend restarts — must not
        // read as "add your own key".
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            async text() { return '503 Service Unavailable'; }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/trial ai request failed/i));
        expect(window.safeAlert).not.toHaveBeenCalledWith(expect.stringMatching(/add an openai key/i));
    });

    it('trial 502: sanitized upstream error surfaces a friendly message, not raw JSON', async () => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 502,
            async text() { return JSON.stringify({ error: 'upstream_error' }); }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/trial ai request failed/i));
        expect(window.safeAlert).not.toHaveBeenCalledWith(expect.stringContaining('upstream_error'));
    });

    // med-0s9: the operator's trial model (deepseek-chat) 400s on
    // response_format: json_schema. The proxy sanitizes that 400 into an
    // opaque 502, so the fenced-prompt retry that bot-mode's
    // internal/ai/openai.go runs (it sniffs the raw upstream text) could never
    // fire here — trial food-by-description failed 100% of the time. The proxy
    // now names the case and the trial path retries just like BYO does.
    it('trial response_format_unsupported: retries once without response_format and still logs the item', async () => {
        // No allowConsoleNoise(): the recovered retry must not leave a red
        // console.error behind (med-aqr) — the harness fails on any un-opted
        // console.error, so this asserts the clean path.
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);

        const rejection = {
            ok: false,
            status: 502,
            async text() { return JSON.stringify({ error: 'response_format_unsupported', upstream_status: 400 }); }
        };
        const success = chatCompletionResponse([
            { name: 'Oatmeal', weight_grams: 250, carbs_100g: 12, protein_100g: 3, fat_100g: 2 }
        ]);
        const fetchSpy = vi.fn()
            .mockResolvedValueOnce(rejection)
            .mockResolvedValueOnce(success);
        vi.stubGlobal('fetch', fetchSpy);

        await describeAndLog(window, document, 'a bowl of oatmeal');

        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[1][0]).toBe('/api/trial/openai/chat/completions');
        const secondBody = JSON.parse(fetchSpy.mock.calls[1][1].body);
        expect(secondBody.response_format).toBeUndefined();
        expect(secondBody.model).toBeUndefined(); // proxy still forces the model

        const grouped = await window.apiCall('/api/food/log?days=1');
        expect(grouped.flatMap((g) => g.logs).map((l) => l.name)).toEqual(['Oatmeal']);
        expect(window.safeAlert).not.toHaveBeenCalled();

        // bd med-kl85: the trial rejection is remembered for the session, so
        // the next parse skips the doomed strict round-trip entirely.
        const nextSpy = vi.fn().mockResolvedValue(success);
        vi.stubGlobal('fetch', nextSpy);
        await describeAndLog(window, document, 'a bowl of oatmeal', { log: false });
        expect(nextSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(nextSpy.mock.calls[0][1].body).response_format).toBeUndefined();
    });

    it.each([
        ['Example Operator', 'contact Example Operator,'],
        [null, 'contact the app provider,'],
    ])('trial upstream 401: message points at the operator (name: %s), not at the user adding a key', async (name, shown) => {
        allowConsoleNoise();
        const { window, document } = env;
        enableTrialAI(env);
        await grantTrialConsent(window);
        if (name) {
            // The tag cmd/cloud injects: appNameTags, internal/cloudserver/privacy.go.
            const tag = document.createElement('meta');
            tag.name = 'medtracker-operator-name';
            tag.content = name;
            document.head.appendChild(tag);
        }

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 502,
            async text() { return JSON.stringify({ error: 'upstream_error', upstream_status: 401 }); }
        }));

        await describeAndLog(window, document, 'a banana');

        expect(window.safeAlert).toHaveBeenCalledWith(expect.stringContaining(shown));
        expect(window.safeAlert).not.toHaveBeenCalledWith(expect.stringContaining('upstream_error'));
    });

    it('vault key beats trial: with both present the call stays browser-direct', async () => {
        const { window, document } = env;
        await setOpenAIKey(window);
        // Deliberately NO consent grant: a BYO key must work without the
        // consent gate ever being involved.
        enableTrialAI(env);

        const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse([
            { name: 'Toast', weight_grams: 60, carbs_100g: 45, protein_100g: 8, fat_100g: 3 }
        ]));
        vi.stubGlobal('fetch', fetchSpy);

        await describeAndLog(window, document, 'a slice of toast');

        expect(fetchSpy.mock.calls[0][0]).toBe('https://api.example.test/v1/chat/completions');
    });

    it('masked-key assertion: GET /api/settings/integrations never returns the raw key, even after a live AI call', async () => {
        const { window, document } = env;
        await setOpenAIKey(window);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
            { name: 'Toast', weight_grams: 60, carbs_100g: 45, protein_100g: 8, fat_100g: 3 }
        ])));

        await describeAndLog(window, document, 'a slice of toast');

        const integrations = await window.apiCall('/api/settings/integrations', 'GET');
        expect(integrations.openai.api_key).toBe('***');
        expect(JSON.stringify(integrations)).not.toContain('sk-test-dummy');
    });

    // bd med-yor.2 — the trial consent gate at the aiclient seam, driven
    // through the real settings domain + /api/settings/trial-consent shim
    // route. No scope reading exactly `true` → no trial transmission at all;
    // skipping key setup is not consent.
    describe('trial consent gate', () => {
        function fillAIParse(window, document) {
            window.showAddFoodModal({ view: 'describe' });
            document.getElementById('food-add-describe-text').value = 'a banana';
        }

        // Since med-yor.2 Task 4 the interactive food paths wrap the parse in
        // TrialConsent.retryAfterConsent: a gate refusal now mounts the
        // disclosure dialog instead of surfacing immediately. Decline it —
        // the refusal assertions below (no trial fetch, consent error
        // surfaced via safeAlert) are unchanged.
        async function runAndDecline(document, run) {
            const pending = run();
            await flushPromises();
            const deny = document.querySelector('.wg-trial-consent-modal [data-trial-consent-choice="deny"]');
            expect(deny, 'expected the consent disclosure dialog to mount').not.toBeNull();
            deny.click();
            await pending;
            await flushPromises();
        }

        it('first use with no consent record: shows the dialog; declining refuses before any fetch and points at Settings', async () => {
            allowConsoleNoise();
            const { window, document } = env;
            enableTrialAI(env);
            const fetchSpy = vi.fn();
            vi.stubGlobal('fetch', fetchSpy);

            fillAIParse(window, document);
            await runAndDecline(document, () => window.FoodLog.addSheet.estimate());

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/consent/i));
            expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/Settings.*Integrations/i));
        });

        it('refusal: consent explicitly declined refuses the same way (dialog re-asks, declining keeps the refusal)', async () => {
            allowConsoleNoise();
            const { window, document } = env;
            enableTrialAI(env);
            await grantTrialConsent(window, { ai: false });
            const fetchSpy = vi.fn();
            vi.stubGlobal('fetch', fetchSpy);

            fillAIParse(window, document);
            await runAndDecline(document, () => window.FoodLog.addSheet.estimate());

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/consent/i));
        });

        it('revocation: consent granted then revoked refuses again', async () => {
            allowConsoleNoise();
            const { window, document } = env;
            enableTrialAI(env);
            await grantTrialConsent(window, { ai: true });
            await grantTrialConsent(window, { ai: false });
            const fetchSpy = vi.fn();
            vi.stubGlobal('fetch', fetchSpy);

            fillAIParse(window, document);
            await runAndDecline(document, () => window.FoodLog.addSheet.estimate());

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/consent/i));
        });

        it('scope separation via the routes: tg consent alone does not permit meal parsing', async () => {
            allowConsoleNoise();
            const { window, document } = env;
            enableTrialAI(env);
            await grantTrialConsent(window, { tg: true });
            const fetchSpy = vi.fn();
            vi.stubGlobal('fetch', fetchSpy);

            fillAIParse(window, document);
            await runAndDecline(document, () => window.FoodLog.addSheet.estimate());

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/consent/i));
        });

        it('photo path is gated too: no consent + declined dialog → no fetch', async () => {
            allowConsoleNoise();
            const { window, document } = env;
            enableTrialAI(env);
            const fetchSpy = vi.fn();
            vi.stubGlobal('fetch', fetchSpy);

            await runAndDecline(document, () => window.uploadFoodPhotoFile(makeImageFile(env)));

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.safeAlert).toHaveBeenCalledWith(expect.stringMatching(/consent/i));
        });

        it('allowing the dialog persists the grant and reruns the parse through the trial proxy', async () => {
            allowConsoleNoise();
            const { window, document } = env;
            enableTrialAI(env);
            const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse([
                { name: 'Banana', weight_grams: 120, carbs_100g: 23, protein_100g: 1.1, fat_100g: 0.3 },
            ]));
            vi.stubGlobal('fetch', fetchSpy);

            fillAIParse(window, document);
            const pending = window.FoodLog.addSheet.estimate();
            await flushPromises();
            const allow = document.querySelector('.wg-trial-consent-modal [data-trial-consent-choice="allow"]');
            expect(allow).not.toBeNull();
            allow.click();
            await pending;
            await flushPromises();

            const trialCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/api/trial/openai/chat/completions'));
            expect(trialCall).toBeDefined();
            const consent = await window.apiCall('/api/settings/trial-consent', 'GET');
            expect(consent.ai).toBe(true);
        });

        // bd med-w6gx.48 — the consent text changed after the yes.
        describe('after a consent text change', () => {
            const shipped = { ...TRIALCONSENT_VERSIONS };
            afterEach(() => { Object.assign(TRIALCONSENT_VERSIONS, shipped); });

            async function estimateAndAnswer(choice) {
                const { window, document } = env;
                fillAIParse(window, document);
                const pending = window.FoodLog.addSheet.estimate();
                await flushPromises();
                const button = document.querySelector(`.wg-trial-consent-modal[data-trial-consent-scope="ai"] [data-trial-consent-choice="${choice}"]`);
                expect(button, 'expected the consent sheet').not.toBeNull();
                expect(globalThis.fetch).not.toHaveBeenCalled();
                button.click();
                await pending;
                await flushPromises();
            }
            const stored = async () => (await env.records.list('trialconsent'))[0];

            beforeEach(async () => {
                allowConsoleNoise();
                enableTrialAI(env);
                await grantTrialConsent(env.window, { ai: true, tg: true });
                TRIALCONSENT_VERSIONS.ai += 1;
                vi.stubGlobal('fetch', vi.fn(async () => chatCompletionResponse([
                    { name: 'Banana', weight_grams: 120, carbs_100g: 23, protein_100g: 1.1, fat_100g: 0.3 },
                ])));
            });

            it('the next parse sends nothing and asks; Allow stores the new version, the retry goes through, no second ask', async () => {
                const { window, document } = env;
                await estimateAndAnswer('allow');
                expect(globalThis.fetch.mock.calls.map(([url]) => String(url))).toEqual(['/api/trial/openai/chat/completions']);
                expect((await stored()).agreed).toEqual({ ai: shipped.ai + 1, tg: shipped.tg });

                fillAIParse(window, document);
                await window.FoodLog.addSheet.estimate();
                expect(document.querySelector('.wg-trial-consent-modal')).toBeNull();
                expect(globalThis.fetch).toHaveBeenCalledTimes(2);
            });

            it('Not now stores a no for that permission only, and nothing is sent', async () => {
                await estimateAndAnswer('deny');
                expect(globalThis.fetch).not.toHaveBeenCalled();
                expect(await stored()).toMatchObject({ ai: false, tg: true });
            });

            it('the direct gate throws for that scope, another permission is not asked, an own key never is', async () => {
                const client = createAIClient({ settingsDomain: createSettingsDomain({ records: env.records, now: Date.now, timeZone: 'UTC' }) });
                await expect(client.parseMealFromDescription('a banana'))
                    .rejects.toMatchObject({ code: 'trial_consent_required', scope: 'ai' });
                expect(globalThis.fetch).not.toHaveBeenCalled();
                await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
                expect(globalThis.fetch).toHaveBeenCalledTimes(1);

                await setOpenAIKey(env.window);
                await client.parseMealFromDescription('a banana');
                expect(globalThis.fetch.mock.calls.at(-1)[0]).toBe('https://api.example.test/v1/chat/completions');
            });
        });

        // bd med-oc8h / med-ta2n.2 — first run's W2 "Try it free" is the same
        // grant: the ai disclosure, persisted through the real shim route, then done.
        it('first run W2: its tap grants the ai scope and moves on', async () => {
            const { window, document } = env;
            enableTrialAI(env);
            const dir = new URL('../features/firstrun/', import.meta.url);
            window.sessionStorage.setItem('wg-firstrun-step', 'trial');
            for (const f of ['state.js', 'screens/trial.js', 'index.js']) {
                window.eval(readFileSync(new URL(f, dir), 'utf8'));
            }
            window.WGFirstRun.mount({ needs_first_run: true });

            document.querySelector('[data-firstrun-action="trial"]').click();
            await flushPromises();
            const modal = document.querySelector('.wg-trial-consent-modal[data-trial-consent-scope="ai"]');
            expect(modal).not.toBeNull();
            modal.querySelector('[data-trial-consent-choice="allow"]').click();
            // No done screen (bd med-ta2n.1): moving on completes the flow.
            await vi.waitFor(() => expect(window.WGFirstRun.isActive()).toBe(false));
            const consent = await window.apiCall('/api/settings/trial-consent', 'GET');
            expect(consent.ai).toBe(true);
            expect(consent.tg).not.toBe(true);
        });
    });

    // The BYO-precedence and ai/tg scope-separation contracts sit on
    // createAIClient itself (chat has no UI entry point in this suite), so
    // these drive the real module directly with a stub settingsDomain.
    describe('trial consent gate — direct aiclient seam', () => {
        function stubSettingsDomain({ apiKey = '', consent = {} } = {}) {
            return {
                readIntegrationsUnmasked: vi.fn(async () => ({ openai: { api_key: apiKey } })),
                getTrialConsent: vi.fn(async () => ({ ai: null, voice: null, tg: null, updated_at: 0, ...consent })),
            };
        }

        const BANANA = [{ name: 'Banana', weight_grams: 120, carbs_100g: 23, protein_100g: 1.1, fat_100g: 0.3 }];

        it('BYO precedence: with an own key the consent record is never even read', async () => {
            enableTrialAI(env);
            const settingsDomain = stubSettingsDomain({ apiKey: 'sk-own' });
            const client = createAIClient({ settingsDomain });
            const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse(BANANA));
            vi.stubGlobal('fetch', fetchSpy);

            await client.parseMealFromDescription('a banana');
            await client.chat({ messages: [{ role: 'user', content: 'hi' }] });

            expect(fetchSpy).toHaveBeenCalledTimes(2);
            for (const [url] of fetchSpy.mock.calls) {
                expect(url).toBe('https://api.openai.com/v1/chat/completions');
            }
            expect(settingsDomain.getTrialConsent).not.toHaveBeenCalled();
        });

        // bd med-kl85: BYO memory survives a reload through the device store,
        // per scope — the text slot never steers the vision provider.
        it('BYO json_schema memory: a remembered text rejection skips strict after reload, vision still probes', async () => {
            const m = new Map();
            const deviceStore = { get: vi.fn(async (k) => m.get(k) ?? null), set: vi.fn(async (k, v) => { m.set(k, v); }) };
            const settingsDomain = stubSettingsDomain({ apiKey: 'sk-own' });
            const fetchSpy = vi.fn()
                .mockResolvedValueOnce({ ok: false, status: 400, async text() { return JSON.stringify({ error: { message: 'model does not support response_format' } }); } })
                .mockResolvedValue(chatCompletionResponse(BANANA));
            vi.stubGlobal('fetch', fetchSpy);

            await createAIClient({ settingsDomain, deviceStore }).parseMealFromDescription('a banana');
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect([...m.keys()]).toEqual(['ai.nojsonschema.text']);

            const reloaded = createAIClient({ settingsDomain, deviceStore });
            await reloaded.parseMealFromDescription('a banana');
            expect(fetchSpy).toHaveBeenCalledTimes(3);
            expect(JSON.parse(fetchSpy.mock.calls[2][1].body).response_format).toBeUndefined();

            await reloaded.parseMealFromImage(makeImageFile(env));
            expect(fetchSpy).toHaveBeenCalledTimes(4);
            expect(JSON.parse(fetchSpy.mock.calls[3][1].body).response_format).toBeDefined();
        });

        it('scope separation: ai consent alone parses meals, but chat refuses with scope tg', async () => {
            enableTrialAI(env);
            const client = createAIClient({ settingsDomain: stubSettingsDomain({ consent: { ai: true } }) });
            const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse(BANANA));
            vi.stubGlobal('fetch', fetchSpy);

            await client.parseMealFromDescription('a banana');
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(fetchSpy.mock.calls[0][0]).toBe('/api/trial/openai/chat/completions');

            await expect(client.chat({ messages: [{ role: 'user', content: 'my bp this week?' }] }))
                .rejects.toMatchObject({ code: 'trial_consent_required', scope: 'tg' });
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        });

        it('scope separation: tg consent alone lets chat through, but meal parsing refuses with scope ai', async () => {
            enableTrialAI(env);
            const client = createAIClient({ settingsDomain: stubSettingsDomain({ consent: { tg: true } }) });
            const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse(BANANA));
            vi.stubGlobal('fetch', fetchSpy);

            const msg = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
            expect(msg.content).toBeTruthy();
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(fetchSpy.mock.calls[0][0]).toBe('/api/trial/openai/chat/completions');

            await expect(client.parseMealFromDescription('a banana'))
                .rejects.toMatchObject({ code: 'trial_consent_required', scope: 'ai' });
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        });
    });

    // med-xso6.17 — the review step needs a parse that saves nothing. Only the
    // domain carries it; the assistants' route refuses it (med-w6gx.52).
    describe('parse-only (dry run) mode', () => {
        const UNSURE = [
            { name: 'Curry', weight_grams: 300, carbs_100g: 10, protein_100g: 6, fat_100g: 7, uncertain: true },
            { name: 'Naan', weight_grams: 90, carbs_100g: 50, protein_100g: 9, fat_100g: 5, uncertain: false },
        ];

        async function logsToday(window) {
            return (await window.apiCall('/api/food/log?days=1')).flatMap((g) => g.logs);
        }

        it('POST /api/food/log/from-description refuses dry_run: nothing sent to the AI, nothing saved (med-w6gx.52)', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const { window } = env;
            await setOpenAIKey(window);
            const fetchSpy = vi.fn().mockResolvedValue(chatCompletionResponse(UNSURE));
            vi.stubGlobal('fetch', fetchSpy);

            const message = 'dry_run is not supported: this operation always saves the meal. Nothing was saved. If the user only asked for an estimate, answer it yourself and do not call this again.';
            // 'true' as a string too: an assistant's guess must not become a saved meal.
            for (const dry_run of [true, 'true']) {
                const body = { description: 'curry with naan', dry_run };
                // apiCall logs a refusal and answers null.
                expect(await window.apiCall('/api/food/log/from-description', 'POST', body)).toBeNull();
                expect(console.error).toHaveBeenLastCalledWith(expect.objectContaining({ status: 400, message }));
                for (const input of [{ body }, { params: body }]) {
                    await expect(window.CloudMCPDispatcher.handle('mcp_call', { op: 'food.log.from_description', mode: 'write', intent: 'estimate a meal', ...input }))
                        .rejects.toMatchObject({ code: -32602, message });
                }
            }
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(await logsToday(window)).toHaveLength(0);

            await window.apiCall('/api/food/log/from-description', 'POST', { description: 'curry with naan', dry_run: false });
            expect(await logsToday(window)).toHaveLength(2);
        });

        it('domain: a description dry run returns parsed items and writes nothing', async () => {
            const { window } = env;
            await setOpenAIKey(window);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(UNSURE)));

            const res = await window.CloudFoodAI.parseMealFromDescription('curry with naan', { dryRun: true });

            expect(res.status).toBe('parsed');
            expect(res.items).toHaveLength(2);
            expect(res.items[0]).toMatchObject({
                name: 'Curry', weight: 300, carbs: 30, protein: 18, fat: 21,
                carbs_100g: 10, protein_100g: 6, fat_100g: 7, uncertain: true,
            });
            expect(res.items[1].uncertain).toBe(false);
            expect(res.items.every((it) => it.id === undefined)).toBe(true);
            expect(await logsToday(window)).toHaveLength(0);
        });

        it('preview items carry macro warnings for the review step (med-5jq.8)', async () => {
            const { window } = env;
            await setOpenAIKey(window);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                ...UNSURE,
                { name: 'Mystery', weight_grams: 100, carbs_100g: 80, protein_100g: 30, fat_100g: 10, uncertain: false },
            ])));

            const res = await window.CloudFoodAI.parseMealFromDescription('curry, naan, mystery', { dryRun: true });

            expect(res.items.map((it) => it.warnings)).toEqual([undefined, undefined, ['impossible']]);
        });

        it('without dry_run the same route still logs (MCP contract unchanged)', async () => {
            const { window } = env;
            await setOpenAIKey(window);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(UNSURE)));

            const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'curry with naan' });

            expect(res.status).toBe('created');
            expect((await logsToday(window)).map((l) => l.name).sort()).toEqual(['Curry', 'Naan']);
        });

        it('a provider that omits `uncertain` reads as false', async () => {
            const { window } = env;
            await setOpenAIKey(window);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                { name: 'Apple', weight_grams: 180, carbs_100g: 14, protein_100g: 0.3, fat_100g: 0.2 },
            ])));

            const res = await window.CloudFoodAI.parseMealFromDescription('an apple', { dryRun: true });
            expect(res.items[0].uncertain).toBe(false);
        });

        it('the system prompt splits by dish, not by ingredient (med-x7bk)', async () => {
            const { window } = env;
            await setOpenAIKey(window);
            const fetchMock = vi.fn().mockResolvedValue(chatCompletionResponse([
                { name: 'Fish and butter sandwich', weight_grams: 150, carbs_100g: 30, protein_100g: 12, fat_100g: 14, uncertain: false },
            ]));
            vi.stubGlobal('fetch', fetchMock);

            const res = await window.CloudFoodAI.parseMealFromDescription('бутерброд, хлеб с маслом и рыбой', { dryRun: true });
            expect(res.items).toHaveLength(1);

            const system = JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content;
            expect(system).toMatch(/One item per separately eaten dish/);
            expect(system).not.toMatch(/atomic|ingredient listed/i);
        });

        it('domain: photo dry run writes nothing; logParsedItems writes the reviewed items with recomputed macros', async () => {
            const { window } = env;
            await setOpenAIKey(window);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(UNSURE)));

            const parsed = await window.CloudFoodAI.parseMealFromPhoto(makeImageFile(env), { dryRun: true });
            expect(parsed.status).toBe('parsed');
            expect(await logsToday(window)).toHaveLength(0);

            // The review edited the curry down to 200 g; macros follow per-100g.
            const reviewed = [{ ...parsed.items[0], weight: 200, calories: 9999 }, parsed.items[1]];
            const res = await window.CloudFoodAI.logParsedItems(reviewed, { eatenAt: Date.now() });

            expect(res.status).toBe('created');
            const logs = await logsToday(window);
            expect(logs.map((l) => l.name).sort()).toEqual(['Curry', 'Naan']);
            expect(logs.find((l) => l.name === 'Curry')).toMatchObject({
                weight: 200, carbs: 20, protein: 12, fat: 14, calories: 4 * 20 + 4 * 12 + 9 * 14,
            });
            // Same as a direct parse: each reviewed item links a product.
            expect(logs.every((l) => l.product_id)).toBe(true);
            expect((await window.apiCall('/api/food/products', 'GET')).total).toBe(2);
        });

        // med-5jq.4 — AI items reconcile against the catalog like a typed name.
        describe('catalog linking', () => {
            async function seedProduct(extra) {
                const row = {
                    recordId: 'p-egg', clientTs: 1, deleted: false, barcode: null,
                    carbs_100g: 1, protein_100g: 13, fat_100g: 11, energy_kcal_100g: 155,
                    usage_count: 3, is_meal: false, total_weight_g: 0,
                    created_at: '2026-01-01T00:00:00Z', last_used_at: '2026-01-01T00:00:00Z', ...extra,
                };
                await env.records.put('foodproduct', row);
                return { id: row.recordId };
            }
            const EGGS = (name) => [{ name, weight_grams: 100, carbs_100g: 1, protein_100g: 12, fat_100g: 10, uncertain: false }];

            it('a parsed "boiled eggs" links the existing "Boiled egg": exact, canonical name, no new product', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                const egg = await seedProduct({ name: 'Boiled egg' });
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('boiled eggs'))));

                const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'два вареных яйца' });

                expect(res.items[0]).toMatchObject({ name: 'Boiled egg', product_id: egg.id, matched: 'exact' });
                expect((await window.apiCall('/api/food/products', 'GET')).total).toBe(1);
                // The log keeps the model's own macros (totals unchanged).
                expect(res.items[0]).toMatchObject({ protein: 12, fat: 10 });
            });

            it('the dry run names a matched item as it will be logged, writing nothing (med-5jq.9)', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                await seedProduct({ name: 'Boiled egg' });
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                    ...EGGS('boiled eggs'),
                    { name: 'Toast', weight_grams: 40, carbs_100g: 50, protein_100g: 9, fat_100g: 4, uncertain: false },
                ])));

                const res = await window.CloudFoodAI.parseMealFromDescription('eggs and toast', { dryRun: true });

                expect(res.items[0]).toMatchObject({ name: 'Boiled egg', matched: 'exact', is_meal: false });
                expect(res.items[1].name).toBe('Toast');
                expect(res.items[1].matched).toBeUndefined();
                expect((await window.apiCall('/api/food/products', 'GET')).total).toBe(1);
                expect((await env.records.list('foodproduct'))[0].usage_count).toBe(3);
            });

            it('a reviewed alias match commits to the previewed product, not a busier same-key sibling (med-5jq.9)', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                const egg = await seedProduct({ name: 'Boiled egg', aliases: ['egg boiled'] });
                await seedProduct({ recordId: 'p-eggs', name: 'Boiled eggs', usage_count: 20 });
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('eggs, boiled'))));

                const preview = await window.CloudFoodAI.parseMealFromDescription('eggs', { dryRun: true });
                expect(preview.items[0]).toMatchObject({ name: 'Boiled egg', product_id: egg.id, matched: 'alias' });

                const res = await window.CloudFoodAI.logParsedItems(preview.items, { eatenAt: Date.now() });
                expect(res.items[0]).toMatchObject({ name: 'Boiled egg', product_id: egg.id });
            });

            it('a reviewed match whose product was deleted meanwhile still logs via the name', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                await seedProduct({ name: 'Boiled egg' });
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('boiled eggs'))));

                const preview = await window.CloudFoodAI.parseMealFromDescription('eggs', { dryRun: true });
                const res = await window.CloudFoodAI.logParsedItems(
                    [{ ...preview.items[0], product_id: 'foodproduct_gone' }], { eatenAt: Date.now() });
                expect(res.failed).toBe(0);
                expect(res.items[0]).toMatchObject({ name: 'Boiled egg', product_id: 'p-egg' });
            });

            it('a parsed "eggs, boiled" links "Boiled egg" through its confirmed alias, no second product', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                // As a confirmed link (.9 review) would have stored it.
                const egg = await seedProduct({ name: 'Boiled egg', aliases: ['egg boiled'] });
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('eggs, boiled'))));

                const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'eggs' });

                expect(res.items[0]).toMatchObject({ name: 'Boiled egg', product_id: egg.id, matched: 'alias' });
                expect((await window.apiCall('/api/food/products', 'GET')).total).toBe(1);
            });

            it('a new dish creates one product from the model per-100 g estimate; no AI log stays unlinked', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                    { name: 'Kharcho', weight_grams: 30, carbs_100g: 7, protein_100g: 2.7, fat_100g: 3, uncertain: false },
                ])));

                const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'харчо' });
                await window.apiCall('/api/food/log/from-description', 'POST', { description: 'харчо' });

                expect(res.items[0].matched).toBe('new');
                const products = (await window.apiCall('/api/food/products', 'GET')).products;
                expect(products).toHaveLength(1);
                // From the estimate, not from the truncated 30 g totals (protein 0).
                expect(products[0]).toMatchObject({ name: 'Kharcho', protein_100g: 2.7, carbs_100g: 7, fat_100g: 3 });
                const logs = await logsToday(window);
                expect(logs).toHaveLength(2);
                expect(logs.filter((l) => !l.product_id)).toHaveLength(0);
            });

            it('no typo tier on the AI path: a parsed "Toast" with only "Roast" saved creates its own product', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                await seedProduct({ name: 'Roast' });
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                    { name: 'Toast', weight_grams: 60, carbs_100g: 45, protein_100g: 8, fat_100g: 3 },
                ])));

                const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'toast' });

                expect(res.items[0]).toMatchObject({ name: 'Toast', matched: 'new' });
                const names = (await window.apiCall('/api/food/products', 'GET')).products.map((p) => p.name).sort();
                expect(names).toEqual(['Roast', 'Toast']);
            });

            it('impossible macros (protein 150 g/100 g) save the log unlinked with its warning, no product', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                    { name: 'Protein shake', weight_grams: 100, carbs_100g: 5, protein_100g: 150, fat_100g: 2 },
                ])));

                const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'shake' });

                expect(res.items[0]).toMatchObject({ name: 'Protein shake', matched: 'new', protein: 150 });
                expect(res.items[0].product_id).toBeUndefined();
                expect(res.items[0].warnings).toContain('impossible');
                expect((await window.apiCall('/api/food/products', 'GET')).total).toBe(0);
                expect((await logsToday(window)).map((l) => l.name)).toEqual(['Protein shake']);
            });

            // med-5jq.5 — the parse prompt carries the user's top catalog names.
            const systemOf = (fetchMock, call = 0) => JSON.parse(fetchMock.mock.calls[call][1].body).messages[0].content;
            // P2-2 / P3-3 rulings (Archie 16009): the negative cases ("greek
            // yogurt with granola" must not take "Greek yogurt with honey"; the
            // list never merges split items) need a live model, so CI pins the
            // rule text; the live check is on the owner's device list.
            const RULE = new RegExp([
                'Prefer a name from this list whenever the eaten food is the same thing, even if the user wrote it differently or in another language.',
                'Use a listed name only for the same food: a different ingredient, flavour, brand or preparation is a new name, not the nearest listed one.',
                'The list never changes how many items you return: split the meal by the rules above first, then name each item.',
                'Return a listed name exactly as written, even when it is not in English; the English rule applies only to new names.',
                'Invent a new name only when nothing on the list is the same food.',
            ].join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

            it('an empty catalog sends no catalog block', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                const fetchMock = vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('Boiled egg')));
                vi.stubGlobal('fetch', fetchMock);

                await window.CloudFoodAI.parseMealFromDescription('egg', { dryRun: true });

                expect(systemOf(fetchMock)).not.toMatch(/already in this user's catalog/);
                expect(systemOf(fetchMock)).not.toMatch(RULE);
            });

            it('text and photo prompts list the top 150 names by usage (names only, ~1.5k-token budget); a listed name links exact', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                const bases = ['Greek yogurt', 'Chicken breast', 'Buckwheat porridge', 'Rye bread', 'Cottage cheese',
                    'Salmon fillet', 'Beef stroganoff', 'Lentil soup', 'Caesar salad', 'Oatmeal',
                    'Spaghetti bolognese', 'Cappuccino', 'Banana', 'Kimchi', 'Hummus'];
                const preps = ['', ' with honey', ' with berries', ' sandwich', ' bowl', ' wrap', ' (homemade)', ' with rice', ' with salad', ' light'];
                const names = bases.flatMap((b) => preps.map((p) => b + p));
                expect(names).toHaveLength(150);
                for (let i = 0; i < names.length; i++) {
                    await seedProduct({ recordId: `p-${i}`, name: names[i], usage_count: 1000 - i });
                }
                await seedProduct({ recordId: 'p-rare', name: 'Rarely eaten thing', usage_count: 0 });
                await seedProduct({ recordId: 'p-egg', name: 'Boiled egg', usage_count: 900 });
                const fetchMock = vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('Boiled egg')));
                vi.stubGlobal('fetch', fetchMock);

                const res = await window.apiCall('/api/food/log/from-description', 'POST', { description: 'два вареных яйца' });
                await window.CloudFoodAI.parseMealFromPhoto(makeImageFile(env), { dryRun: true });

                expect(res.items[0]).toMatchObject({ name: 'Boiled egg', product_id: 'p-egg', matched: 'exact' });
                for (const call of [0, 1]) {
                    const system = systemOf(fetchMock, call);
                    expect(system).toMatch(RULE);
                    const listed = JSON.parse(system.match(/Foods already in this user's catalog: (\[.*\])\n/)[1]);
                    expect(listed).toHaveLength(150);
                    expect(listed).toContain('Boiled egg');
                    expect(listed).not.toContain('Rarely eaten thing');
                    expect(listed).not.toContain(names[149]); // 151st by usage, after Boiled egg
                    // Names only: no macros or dates ride along.
                    expect(system).not.toMatch(/2026-01-01|energy_kcal|usage_count/);
                }
                // Budget: the whole block (list + rule) at ~4 chars/token.
                const block = systemOf(fetchMock).split("Foods already in this user's catalog")[1];
                expect(block.length).toBeLessThanOrEqual(6000);
            });

            it('names over 60 chars (raw food-DB strings) stay out of the prompt; the block stays bounded with long Cyrillic names', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                const long = 'Паста шоколадно-ореховая с какао и фундуком - МАКСИ НУТРИШН - 350 г';
                expect(long.length).toBeGreaterThan(60);
                for (let i = 0; i < 150; i++) {
                    const name = i % 2 ? `${long} №${i}` : `Гречневая каша с молоком и маслом №${i}`;
                    await seedProduct({ recordId: `p-${i}`, name, usage_count: 1000 - i });
                }
                const fetchMock = vi.fn().mockResolvedValue(chatCompletionResponse(EGGS('Boiled egg')));
                vi.stubGlobal('fetch', fetchMock);

                await window.CloudFoodAI.parseMealFromDescription('каша', { dryRun: true });

                const system = systemOf(fetchMock);
                const listed = JSON.parse(system.match(/Foods already in this user's catalog: (\[.*\])\n/)[1]);
                expect(listed).toHaveLength(75);
                expect(listed.every((n) => n.length <= 60 && n.startsWith('Гречневая'))).toBe(true);
                expect(system).not.toContain('МАКСИ');
                // Worst case is 150 × (60 + quotes/comma) chars plus the rule.
                expect(system.split("Foods already in this user's catalog")[1].length).toBeLessThanOrEqual(150 * 63 + 400);
            });

            it('string macros from the unconstrained fallback are stored on the product as numbers', async () => {
                const { window } = env;
                await setOpenAIKey(window);
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse([
                    { name: 'Lentil soup', weight_grams: 300, carbs_100g: '12', protein_100g: '5', fat_100g: '2' },
                ])));

                await window.apiCall('/api/food/log/from-description', 'POST', { description: 'lentil soup' });

                const [p] = (await window.apiCall('/api/food/products', 'GET')).products;
                expect(p).toMatchObject({ carbs_100g: 12, protein_100g: 5, fat_100g: 2 });
            });
        });

        it('Add sheet review: the uncertain item carries a warn chip, Log writes both and closes the sheet', async () => {
            const { window, document } = env;
            await setOpenAIKey(window);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatCompletionResponse(UNSURE)));

            await describeAndLog(window, document, 'curry with naan', { log: false });
            const rows = document.querySelectorAll('#food-add-review-list .wg-food-add__review-row');
            expect(rows).toHaveLength(2);
            expect(rows[0].querySelector('.wg-chip--warn')).not.toBeNull();
            expect(rows[1].querySelector('.wg-chip--warn')).toBeNull();
            expect(await logsToday(window)).toHaveLength(0);

            document.getElementById('food-add-primary-btn').click();
            await flushPromises();
            await flushPromises();

            // (The Undo toast needs SyncManager, absent here — food.ai-mode.test.js covers it.)
            expect((await logsToday(window)).map((l) => l.name).sort()).toEqual(['Curry', 'Naan']);
            expect(document.getElementById('food-add-sheet').classList.contains('hidden')).toBe(true);
        });
    });
});
