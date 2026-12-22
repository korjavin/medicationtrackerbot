// features/trial-consent.js — the trial-provider consent ceremony
// (bd med-yor.2, Task 4). window.TrialConsent.request(scope) shows a modal
// disclosure for one of the three independent consent scopes (`ai` — meal
// text/photo parsing, `voice` — trial ElevenLabs calls, `tg` — the Telegram
// free-text agent incl. the vault data its tool calls feed back to the
// model) and persists the user's choice to the encrypted-vault
// `trialconsent` singleton via PATCH /api/settings/trial-consent. The
// request-time gates (web/cloud/js/aiclient.js, features/elevenlabs-call.js)
// refuse unless the scope reads exactly `true`, so a dismissed or failed
// dialog never widens consent.
//
// retryAfterConsent(fn) is the shared interactive-retry seam: run fn, and if
// it throws the gate's `trial_consent_required` error, ask for that scope
// and rerun fn once on Allow. The food AI call sites (features/food/log.js,
// features/food/photo.js) wrap their CloudFoodAI calls in it; the tg drain
// path deliberately does NOT (no user present — it must refuse, never prompt).
//
// Local mode (bd med-w6gx.50): a yes to an older `anon` text makes the gates
// throw with err.once. That sheet is shown one time: every way of closing it
// but Allow stores a no. Allow turns the trial on as the Settings card does
// (CloudVault.trial.apply). In the phone app that reloads the page, since the
// CSP must admit our server first: fn does not rerun, the user repeats it.
(function () {
    'use strict';

    const CONSENT_URL = '/api/settings/trial-consent';

    // Disclosure copy per scope. Must name: the data categories sent, that
    // the content transits the OPERATOR's provider account, and the BYO
    // alternative. Rendered via textContent only; renderBody fills {operator}.
    const COPY = {
        ai: {
            title: 'Use the trial AI key?',
            data: 'Your meal descriptions and meal photos will be sent to an AI model for parsing.',
            transit: 'This content transits {operator}’s AI provider account (OpenAI or Anthropic, {operator}’s choice) — {operator}’s provider processes it on {operator}’s key.',
        },
        voice: {
            title: 'Use the trial voice agent?',
            data: 'Your voice audio and the agent conversation (including transcripts) will be processed by the voice service, and the agent\u2019s answers are written by {operator}\u2019s AI provider, which receives each turn (the conversation so far) — AND the health data the agent reads from your vault to answer you: blood pressure, weight, workouts, medications, food, sleep, notes, whatever you ask it about.',
            transit: 'This content transits {operator}’s ElevenLabs agent and then {operator}’s server (in transit only, not stored) on its way to {operator}’s AI provider account — {operator}’s providers process it on {operator}’s keys.',
        },
        tg: {
            title: 'Let the Telegram assistant use the trial AI?',
            data: 'Your Telegram messages AND the health data the assistant reads from your vault to answer them — blood pressure history, notes, and other records — will be sent to an AI model. The in-app story narrator shares this consent: it sends computed health summaries (weekly weight-goal progress, workout and blood-pressure stats) to the same model.',
            transit: 'This content transits {operator}’s AI provider account (OpenAI or Anthropic, {operator}’s choice) — {operator}’s provider processes it on {operator}’s key.',
        },
    };
    const ALTERNATIVE = 'Alternative: add your own key in Settings → Integrations, and this data goes only to your own provider account.';

    // iOS local mode (bd med-o7zq.16): no account, so the trial is anonymous —
    // it goes through our server and is counted per device trial bucket. One switch,
    // the `anon` scope, covers the AI, the operator's food database and, from
    // bd med-o7zq.23, voice calls. The copy must say what the server keeps and
    // that a reinstall continues it (bd med-o7zq.26). The minutes are the operator's
    // TRIAL_ANON_VOICE_LIFETIME / _DAILY / _CALL_MAX_SECONDS: this copy shows before
    // the grant — before the app may reach our server at all — so it names no
    // numbers; Settings shows them from the server once granted (bd med-o7zq.28).
    const LOCAL_COPY = {
        anon: {
            title: 'Try the AI, food database and voice calls without your own keys?',
            data: 'What you ask the AI to read — meal and activity descriptions, meal photos, workout-sheet photos with your plan’s exercise names, and exercise names to tag — and the barcodes and food names you look up will be sent through our server: AI requests to {operator}’s AI provider account (OpenAI or Anthropic, {operator}’s choice), lookups to {operator}’s food database. Our server keeps no prompts, photos or searches.',
            voice: 'Voice calls: your voice audio and the transcript go to {operator}’s ElevenLabs account. The agent’s answers are written by {operator}’s AI provider through our server, which receives each turn AND the health data the agent reads from this phone to answer you — blood pressure, weight, workouts, medications, food, sleep, notes. Our server keeps no call content. Photos you choose to send during a call pass through our server to {operator}’s AI provider. Our server holds a photo in memory only for that turn, then discards it; it is not stored or logged.',
            transit: [
                'To count the trial without an account, our server stores an anonymous install id from Apple’s App Attest and how many requests and seconds of calls this iPhone’s trial has used, and Apple’s DeviceCheck keeps a mark that this iPhone had its trial.',
                'You get a limited number of free AI requests on this iPhone, a daily allowance of food lookups, and a limited number of free minutes of voice calls on this iPhone, with a daily limit (the minutes left are shown in Settings), counted by our server as call time: each call reserves its full time limit when it starts, and the time you don’t use comes back after the call ends, once ElevenLabs reports how long it ran. Reinstalling the app continues the same allowance — a trial pass kept in this iPhone’s keychain links the new install to it — and the trial does not start again.',
            ],
            deviceCheck: 'Apple App Attest confirms this is the real app on a real iPhone. No personal data is shared.',
            deviceIcon: 'faceid',
            alternative: 'Alternative: add your own keys in Settings → AI & integrations, and this data goes only to your own providers, never through our server.',
        },
    };

    // The scannable layer (med-ckm5.11): an eyebrow and four facts with bold
    // leads; the paragraphs above stay word for word under "Full details".
    // Draft copy — owner/legal review before release.
    const THROUGH_SERVER = 'Through our server to the AI provider, encrypted in transit. Our server keeps none of it after the reply.';
    const FACTS = {
        ai: { eyebrow: 'Food logging', icon: 'camera', sent: 'Only the meal text and photos you log, never the rest of your records.', where: THROUGH_SERVER },
        voice: {
            eyebrow: 'Voice calls', icon: 'mic',
            sent: 'Your voice, the transcript, and the health data the agent reads from your vault to answer you.',
            where: 'To the voice service, then through our server to the AI provider, encrypted in transit. Our server keeps none of it.',
        },
        tg: { eyebrow: 'Telegram agent', icon: 'message', sent: 'Your Telegram messages and the vault records the assistant reads to answer them.', where: THROUGH_SERVER },
        anon: {
            eyebrow: 'AI, food database and voice', icon: 'camera',
            sent: 'What you ask the AI to read, the foods you look up, and your voice calls with the records the agent reads to answer.',
            where: 'Through our server to the AI provider and the food database, encrypted in transit. Our server keeps none of it after the reply.',
        },
    };
    const OWN_KEY = 'Add it in Settings → AI & integrations instead.';

    function copyFor(scope) {
        const local = document.documentElement.classList.contains('wg-local-vault');
        if (!local) return COPY[scope] && { ...COPY[scope], alternative: ALTERNATIVE };
        // A shell that names its own attestation (Android, bd med-nt9p.32.8.4)
        // replaces both platform texts as a unit, so no Apple wording survives;
        // the iOS impl has no override.
        const platform = window.Attest?.copy;
        if (!LOCAL_COPY[scope] || !platform?.trialTransit) return LOCAL_COPY[scope];
        return { ...LOCAL_COPY[scope], transit: platform.trialTransit, deviceCheck: platform.deviceCheck, deviceIcon: 'device' };
    }

    function icon(doc, name, extra) {
        const i = doc.createElement('i');
        i.className = extra ? `wg-ico ${extra}` : 'wg-ico';
        i.setAttribute('data-icon', name);
        return i;
    }

    // Kit .wg-facts + a closed .wg-disc holding the full disclosure.
    function renderBody(doc, scope, copy) {
        const f = FACTS[scope];
        const facts = doc.createElement('ul');
        facts.className = 'wg-facts wg-facts--sm';
        const rows = [
            [f.icon, 'What’s sent', f.sent],
            ['shield', 'Where it goes', f.where],
            // Web has no device check, so no fact for it.
            copy.deviceCheck && [copy.deviceIcon || 'device', 'Device check', copy.deviceCheck],
            ['key', 'Rather use your own key?', OWN_KEY],
        ].filter(Boolean);
        for (const [name, lead, text] of rows) {
            const li = doc.createElement('li');
            const span = doc.createElement('span');
            const b = doc.createElement('b');
            b.textContent = lead;
            span.append(b, text);
            li.append(icon(doc, name), span);
            facts.appendChild(li);
        }

        const disc = doc.createElement('details');
        disc.className = 'wg-disc';
        const summary = doc.createElement('summary');
        const sumBody = doc.createElement('span');
        sumBody.className = 'wg-setting__body';
        const sumTitle = doc.createElement('span');
        sumTitle.className = 'wg-setting__title';
        sumTitle.textContent = 'Full details';
        const sumDesc = doc.createElement('span');
        sumDesc.className = 'wg-setting__desc';
        sumDesc.textContent = copy.deviceCheck ? 'How the device check works and what our server keeps' : 'Exactly what is sent and where';
        sumBody.append(sumTitle, sumDesc);
        summary.append(sumBody, icon(doc, 'chev-d', 'wg-disc__chev'));
        const discBody = doc.createElement('div');
        discBody.className = 'wg-disc__body';
        for (const text of [copy.data, copy.voice, ...[].concat(copy.transit), copy.alternative].filter(Boolean)) {
            const p = doc.createElement('p');
            p.className = 'wg-trial-consent-modal__text';
            p.textContent = text.replaceAll('{operator}', () => window.operatorName());
            discBody.appendChild(p);
        }
        disc.append(summary, discBody);
        return [facts, disc];
    }

    // Best-effort persist; resolves true only when the PATCH actually landed.
    // Resolving true without persistence would just bounce off the gate again
    // (it re-reads the vault record), so honesty here is also correctness.
    async function persist(scope, allowed) {
        if (typeof window.apiCall !== 'function') return false;
        try {
            const res = await window.apiCall(CONSENT_URL, 'PATCH', { [scope]: allowed });
            return res !== null && res !== undefined;
        } catch (_) {
            return false;
        }
    }

    // One in-flight dialog per scope: a gate retry racing a manual click must
    // not stack two modals for the same question.
    const _pending = {};

    const localTrial = () => window.CloudVault && window.CloudVault.trial;

    // once: closing the sheet without an answer is a no (see the header).
    function request(scope, { once = false } = {}) {
        const copy = copyFor(scope);
        if (!copy) return Promise.resolve(false);
        if (_pending[scope]) return _pending[scope];

        const promise = new Promise((resolve) => {
            const doc = document;
            const backdrop = doc.createElement('div');
            backdrop.className = 'mt-confirm-backdrop wg-sheet-backdrop';

            // Kit sheet (med-xso6.7): a decision flow, so the choice lives in
            // the foot and the header carries only the question.
            const modal = doc.createElement('mt-modal');
            modal.id = `trial-consent-modal-${scope}`;
            modal.className = 'wg-modal wg-sheet wg-trial-consent-modal';
            modal.setAttribute('data-trial-consent-scope', scope);

            const grab = doc.createElement('div');
            grab.className = 'wg-sheet__grab';
            const head = window.WGSheet.header({
                eyebrow: FACTS[scope].eyebrow,
                title: 'Try AI for free',
                actions: [{ label: 'Close', icon: 'x' }],
            });
            const header = head.el;
            const closeBtn = head.buttons && head.buttons[0];

            const body = doc.createElement('div');
            body.className = 'wg-sheet__body';
            body.append(...renderBody(doc, scope, copy));
            if (window.WGIcons && typeof window.WGIcons.hydrate === 'function') window.WGIcons.hydrate(body);

            const foot = doc.createElement('div');
            foot.className = 'wg-sheet__foot';
            const denyBtn = doc.createElement('button');
            denyBtn.type = 'button';
            denyBtn.className = 'wg-btn';
            denyBtn.setAttribute('data-trial-consent-choice', 'deny');
            denyBtn.textContent = 'Not now';
            const allowBtn = doc.createElement('button');
            allowBtn.type = 'button';
            allowBtn.className = 'wg-btn wg-btn--primary';
            allowBtn.setAttribute('data-trial-consent-choice', 'allow');
            allowBtn.textContent = 'Allow';
            foot.appendChild(denyBtn);
            foot.appendChild(allowBtn);

            modal.append(grab, header, body, foot);

            let settled = false;
            // choice: true → persist grant, false → persist refusal,
            // null → dismissed (Escape/backdrop) — no decision, nothing stored
            // (`once`: a refusal).
            function settle(answer) {
                if (settled) return;
                settled = true;
                const choice = answer === null && once ? false : answer;
                doc.removeEventListener('keydown', onKeydown, true);
                window.ModalManager.close(modal.id);
                window.ModalManager.register(modal.id, null);
                if (modal.parentNode) modal.parentNode.removeChild(modal);
                if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
                delete _pending[scope];
                if (choice === null) {
                    resolve(false);
                    return;
                }
                persist(scope, choice).then(async (stored) => {
                    if (stored && !choice && scope === 'anon' && localTrial()) {
                        // An outdated yes became a no: the call bar goes from its trigger to the hint.
                        try {
                            await localTrial().apply();
                        } catch (e) {
                            console.error('[trial-consent] applying the no failed', e);
                        }
                    }
                    resolve(choice === true && stored);
                });
            }

            function onKeydown(e) {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    settle(null);
                }
            }

            denyBtn.addEventListener('click', () => settle(false));
            allowBtn.addEventListener('click', () => settle(true));
            backdrop.addEventListener('click', () => settle(null));
            if (closeBtn) closeBtn.addEventListener('click', () => settle(null));
            doc.addEventListener('keydown', onKeydown, true);

            doc.body.appendChild(backdrop);
            doc.body.appendChild(modal);
            // On the ModalManager stack so Back / Esc dismiss it like any sheet.
            window.ModalManager.register(modal.id, () => settle(null));
            window.ModalManager.open(modal.id);
            // `once` can open while the user types a food search: a Space or
            // Enter meant for the field must not be an Allow (or a no).
            if (once) modal.tabIndex = -1;
            try { (once ? modal : allowBtn).focus(); } catch (_) { /* ignore */ }
        });

        _pending[scope] = promise;
        return promise;
    }

    // One apply for every caller waiting on the same sheet: the shell reports
    // a changed host list only once, so a second apply would say "no reload"
    // in a document whose CSP is still the old one. A true answer is kept.
    let _turningOn = null;
    function turnTrialOn() {
        if (!_turningOn) {
            _turningOn = localTrial().apply();
            const clear = () => { _turningOn = null; };
            _turningOn.then((reloads) => { if (!reloads) clear(); }, clear);
        }
        return _turningOn;
    }

    async function retryAfterConsent(fn) {
        try {
            return await fn();
        } catch (err) {
            if (!err || err.code !== 'trial_consent_required' || !err.scope) throw err;
            const allowed = await request(err.scope, { once: err.once === true });
            if (allowed !== true) throw err;
            if (err.scope === 'anon' && localTrial() && await turnTrialOn()) {
                return new Promise(() => {}); // the page is reloading
            }
            return fn();
        }
    }

    window.TrialConsent = { request, retryAfterConsent };
})();
