// features/trial-consent.js — consent disclosure dialog + retry seam
// (bd med-yor.2, Task 4). Pins the contract:
//
//   - request(scope) renders a modal whose disclosure names the data
//     categories per scope, the operator's provider account, and the
//     add-your-own-key alternative (Settings → AI & integrations)
//   - Allow PATCHes { [scope]: true } to /api/settings/trial-consent and
//     resolves true; Not now PATCHes { [scope]: false } and resolves false
//   - dismissal (backdrop / Escape) resolves false WITHOUT persisting a
//     choice — no decision is not a refusal on record
//   - Allow resolves false when the PATCH fails — an unpersisted grant
//     would just bounce off the vault-read gate again
//   - retryAfterConsent(fn) reruns fn once after an allowed dialog for the
//     gate's trial_consent_required error and rethrows on refusal; any
//     other error passes through with no dialog

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadFrontendEnv } from './helpers/frontend-harness.js';
import { TRIALCONSENT_VERSIONS } from '../../../domain/settings.js';

function flushPromises() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function consentError(scope) {
    const err = new Error('trial consent required');
    err.code = 'trial_consent_required';
    err.scope = scope;
    return err;
}

describe('features/trial-consent.js — disclosure dialog + retry seam', () => {
    let env;

    beforeEach(() => {
        env = loadFrontendEnv();
        env.window.apiCall = vi.fn(async (url, method, body) => {
            if (url === '/api/settings/trial-consent' && method === 'PATCH') {
                return { ai: null, voice: null, tg: null, updated_at: 1, ...body };
            }
            return null;
        });
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    function modal() {
        return env.document.querySelector('.wg-trial-consent-modal');
    }

    // The tag cmd/cloud injects: appNameTags, internal/cloudserver/privacy.go.
    function setMeta(name, content) {
        const tag = env.document.createElement('meta');
        tag.name = `medtracker-${name}`;
        tag.content = content;
        env.document.head.appendChild(tag);
    }

    // bd med-w6gx.43: the copy names who runs the app, as plain text.
    it.each([
        ['set', '<b>Example & Co</b> $&', '<b>Example & Co</b> $&'],
        ['unset', null, 'the app provider'],
        ['blank', '  ', 'the app provider'],
    ])('operator name %s: every scope names it, with no placeholder and no "the operator" left', (_, value, shown) => {
        if (value !== null) setMeta('operator-name', value);
        for (const scope of ['ai', 'voice', 'tg']) {
            env.window.TrialConsent.request(scope);
            const text = modal().textContent;
            expect(text).toContain(`${shown}’s`);
            expect(text).not.toMatch(/\{operator\}|the operator/i);
            expect(modal().querySelector('.wg-trial-consent-modal__text b')).toBeNull();
            modal().querySelector('[data-trial-consent-choice="deny"]').click();
        }
    });

    it('trialAIProvider names one company, two when photos go elsewhere, and none when unset', () => {
        const provider = () => env.window.trialAIProvider();
        expect(provider()).toBe('the app provider’s AI provider');
        setMeta('operator-name', 'Example Operator');
        expect(provider()).toBe('Example Operator’s AI provider');
        setMeta('ai-provider-name', 'Text Co');
        expect(provider()).toBe('Example Operator’s AI provider (Text Co)');
        setMeta('ai-photo-provider-name', 'Photo Co');
        expect(provider()).toBe('Example Operator’s AI provider (Text Co for text, Photo Co for photos)');
        env.document.querySelector('meta[name="medtracker-ai-photo-provider-name"]').content = 'Text Co';
        expect(provider()).toBe('Example Operator’s AI provider (Text Co)');
        env.document.querySelector('meta[name="medtracker-ai-provider-name"]').remove();
        expect(provider()).toBe('Example Operator’s AI provider');
    });

    // The words are pinned below; this is where the names go: in the facts and
    // in the details, on every sheet.
    it.each([
        ['ai', 'account'], ['voice', 'account'], ['tg', 'account'], ['anon', 'phone'],
    ])('the %s text names both AI companies and the operator, facts and details alike', (scope, where) => {
        setMeta('operator-name', 'Example {health} Operator');
        setMeta('ai-provider-name', 'Text Co');
        setMeta('ai-photo-provider-name', 'Photo Co');
        if (where === 'phone') env.document.documentElement.classList.add('wg-local-vault');
        env.window.TrialConsent.request(scope);
        const provider = 'Example {health} Operator’s AI provider (Text Co for text, Photo Co for photos)';
        expect(modal().getAttribute('data-trial-consent-scope')).toBe(scope);
        expect(modal().querySelector('.wg-facts').textContent).toContain(provider);
        expect(modal().querySelector('.wg-disc__body').textContent).toContain(provider);
        expect(modal().textContent).not.toMatch(/\{(operator|AI provider|trial count)\}/);
        modal().querySelector('[data-trial-consent-choice="deny"]').click();
    });

    // bd med-w6gx.48: a yes is stored with the version of the text it was
    // given to. This pins what each sheet says (sha256 of its text, the names
    // left as placeholders) next to that version. It failed? Then the
    // text changed: if it now says something different about what is sent,
    // where or what is kept, raise that scope in TRIALCONSENT_VERSIONS
    // (web/domain/settings.js) so everyone who said yes is asked again, and
    // update both columns. A typo or layout fix updates only the hash.
    it.each([
        ['ai', 'account', 2, 'c08ede9a7b053fd3'],
        ['voice', 'account', 2, '245b7fb823dfc942'],
        ['tg', 'account', 2, '3059e47ef9239c81'],
        ['anon', 'iPhone', 2, 'fe705df6952bd7e8'],
        ['anon', 'Android', 2, '8ae2747dd85b938d'],
    ])('the %s text (%s) is the one its version %i was given to', (scope, where, version, hash) => {
        env.window.operatorName = () => '{operator}';
        env.window.trialAIProvider = () => '{AI provider}';
        if (where !== 'account') env.document.documentElement.classList.add('wg-local-vault');
        if (where === 'Android') {
            env.window.eval(readFileSync(new URL('../native/attest.js', import.meta.url), 'utf8'));
            env.window.Attest = env.window.Attest.__native.getImpl('Attest', 'android');
        }
        env.window.TrialConsent.request(scope);
        const text = modal().textContent;
        modal().querySelector('.wg-sheethead [aria-label="Close"]').click();
        expect(text.includes('Google Play Integrity')).toBe(where === 'Android');
        expect(text.includes('App Attest')).toBe(where === 'iPhone');
        expect({ version: TRIALCONSENT_VERSIONS[scope], hash: createHash('sha256').update(text).digest('hex').slice(0, 16) })
            .toEqual({ version, hash });
    });

    // med-ckm5.11: a scannable sheet — eyebrow per scope, bold-lead facts on
    // top, the full disclosure in a closed "Full details" disclosure. The web
    // has no device check, so no fact for one.
    it('reads as facts: scope eyebrow, What’s sent / Where it goes / own key, no Device check on the web, details closed', async () => {
        const eyebrows = { ai: 'Food logging', voice: 'Voice calls', tg: 'Telegram agent' };
        for (const [scope, eyebrow] of Object.entries(eyebrows)) {
            const p = env.window.TrialConsent.request(scope);
            const el = modal();
            expect(el.querySelector('.wg-sheethead .wg-eyebrow').textContent).toBe(eyebrow);
            const leads = [...el.querySelectorAll('.wg-facts > li b')].map((b) => b.textContent);
            expect(leads).toEqual(['What’s sent', 'Where it goes', 'Rather use your own key?']);
            expect(el.querySelector('.wg-facts').textContent).toMatch(/Settings → AI & integrations/);
            expect(el.querySelectorAll('.wg-facts .wg-ico svg').length).toBe(3);
            const disc = el.querySelector('details.wg-disc');
            expect(disc.open).toBe(false);
            expect(disc.querySelector('summary').textContent).toMatch(/Full details/);
            // The full text is all inside the disclosure, one element a paragraph.
            const paragraphs = { ai: 6, voice: 7, tg: 8 }[scope];
            expect(disc.querySelectorAll('.wg-trial-consent-modal__text').length).toBe(paragraphs);
            expect(el.querySelectorAll('.wg-trial-consent-modal__text').length).toBe(paragraphs);
            el.querySelector('.wg-sheethead [aria-label="Close"]').click();
            await expect(p).resolves.toBe(false);
        }
        expect(env.window.apiCall).not.toHaveBeenCalled();
    });

    it('Allow PATCHes { scope: true } and resolves true; the modal unmounts', async () => {
        const p = env.window.TrialConsent.request('ai');
        modal().querySelector('[data-trial-consent-choice="allow"]').click();
        await expect(p).resolves.toBe(true);
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/settings/trial-consent', 'PATCH', { ai: true });
        expect(modal()).toBeNull();
    });

    it('Not now PATCHes { scope: false } and resolves false', async () => {
        const p = env.window.TrialConsent.request('voice');
        modal().querySelector('[data-trial-consent-choice="deny"]').click();
        await expect(p).resolves.toBe(false);
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/settings/trial-consent', 'PATCH', { voice: false });
    });

    it('backdrop dismissal resolves false and persists nothing', async () => {
        const p = env.window.TrialConsent.request('ai');
        env.document.querySelector('.mt-confirm-backdrop').click();
        await expect(p).resolves.toBe(false);
        expect(env.window.apiCall).not.toHaveBeenCalled();
        expect(modal()).toBeNull();
    });

    it('Escape dismissal resolves false and persists nothing', async () => {
        const p = env.window.TrialConsent.request('tg');
        env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape' }));
        await expect(p).resolves.toBe(false);
        expect(env.window.apiCall).not.toHaveBeenCalled();
    });

    it('is a kit sheet on the ModalManager stack: choice in the foot, Back dismisses without a decision', async () => {
        const p = env.window.TrialConsent.request('ai');
        const el = modal();
        expect(el.classList.contains('wg-sheet')).toBe(true);
        expect(el.querySelector('.wg-sheethead .wg-sheethead__title').textContent).toBe('Try AI for free');
        expect(el.querySelector('.wg-sheet__foot [data-trial-consent-choice="allow"]').classList.contains('wg-btn--primary')).toBe(true);
        expect(env.document.getElementById('modal-overlay').classList.contains('hidden')).toBe(false);
        // #modal-overlay is the one dim; the own backdrop only catches taps
        // (transparent via .wg-sheet-backdrop, pinned in the CSS test below).
        expect(env.document.querySelector('.mt-confirm-backdrop').classList.contains('wg-sheet-backdrop')).toBe(true);

        expect(env.window.ModalManager.closeTopMostVisibleModal()).toBe(true);
        await expect(p).resolves.toBe(false);
        expect(env.window.apiCall).not.toHaveBeenCalled();
        expect(modal()).toBeNull();
        expect(env.document.getElementById('modal-overlay').classList.contains('hidden')).toBe(true);
    });

    it('Allow resolves false when the PATCH fails (grant not persisted → gate would still refuse)', async () => {
        env.window.apiCall = vi.fn(async () => null);
        const p = env.window.TrialConsent.request('ai');
        modal().querySelector('[data-trial-consent-choice="allow"]').click();
        await expect(p).resolves.toBe(false);
    });

    it('unknown scope resolves false without mounting a dialog', async () => {
        await expect(env.window.TrialConsent.request('everything')).resolves.toBe(false);
        expect(modal()).toBeNull();
    });

    it('retryAfterConsent reruns fn once after Allow and returns its result', async () => {
        const fn = vi.fn()
            .mockRejectedValueOnce(consentError('ai'))
            .mockResolvedValueOnce({ items: [1] });
        const p = env.window.TrialConsent.retryAfterConsent(fn);
        await flushPromises();
        modal().querySelector('[data-trial-consent-choice="allow"]').click();
        await expect(p).resolves.toEqual({ items: [1] });
        expect(fn).toHaveBeenCalledTimes(2);
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/settings/trial-consent', 'PATCH', { ai: true });
    });

    it('retryAfterConsent rethrows the gate error on refusal and does NOT rerun fn', async () => {
        const err = consentError('ai');
        const fn = vi.fn().mockRejectedValue(err);
        const p = env.window.TrialConsent.retryAfterConsent(fn);
        p.catch(() => { /* asserted below; pre-attach so no unhandled rejection */ });
        await flushPromises();
        modal().querySelector('[data-trial-consent-choice="deny"]').click();
        await expect(p).rejects.toBe(err);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(env.window.apiCall).toHaveBeenCalledWith('/api/settings/trial-consent', 'PATCH', { ai: false });
    });

    it('retryAfterConsent passes non-consent errors through without a dialog', async () => {
        const boom = new Error('network down');
        const fn = vi.fn().mockRejectedValue(boom);
        await expect(env.window.TrialConsent.retryAfterConsent(fn)).rejects.toBe(boom);
        expect(modal()).toBeNull();
        expect(env.window.apiCall).not.toHaveBeenCalled();
    });

    it('concurrent requests for the same scope share one dialog', async () => {
        const p1 = env.window.TrialConsent.request('ai');
        const p2 = env.window.TrialConsent.request('ai');
        expect(env.document.querySelectorAll('.wg-trial-consent-modal').length).toBe(1);
        modal().querySelector('[data-trial-consent-choice="allow"]').click();
        await expect(p1).resolves.toBe(true);
        await expect(p2).resolves.toBe(true);
        expect(env.window.apiCall).toHaveBeenCalledTimes(1);
    });

    it('modal CSS lifts the dialog onto the backdrop layer (--z-confirm)', async () => {
        // The dialog reuses .mt-confirm-backdrop (z-index: var(--z-confirm),
        // 1050) but the .wg-modal shell sits at var(--z-modal) (1001). Without
        // an explicit .wg-trial-consent-modal rule on the confirm layer the
        // backdrop occludes the dialog and every tap hit-tests to the
        // backdrop's dismiss handler — consent could never be granted by
        // pointer. jsdom does no z-index hit-testing, so pin the rule itself.
        const { readFileSync } = await import('node:fs');
        const { fileURLToPath } = await import('node:url');
        const cssPath = fileURLToPath(new URL('../../css/styles.css', import.meta.url));
        const css = readFileSync(cssPath, 'utf8');
        const rule = css.match(/\.wg-trial-consent-modal\s*\{[^}]*\}/);
        expect(rule, '.wg-trial-consent-modal rule missing from styles.css').not.toBeNull();
        expect(rule[0]).toMatch(/z-index:\s*var\(--z-confirm\)/);
        // The sheet also shows #modal-overlay (ModalManager stack), so its
        // backdrop must not dim a second time.
        const clear = css.match(/\.mt-confirm-backdrop\.wg-sheet-backdrop\s*\{[^}]*\}/);
        expect(clear, '.mt-confirm-backdrop.wg-sheet-backdrop rule missing').not.toBeNull();
        expect(clear[0]).toMatch(/background:\s*transparent/);
    });
});
