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

    // The consent text (bd med-w6gx.43), approved word for word: never reword
    // it here. A change needs a new approval and a decision about the scope's
    // version (TRIALCONSENT_VERSIONS, web/domain/settings.js). `sent` and
    // `where` are the facts on top, `details` the paragraphs under "Full
    // details". Rendered via textContent only; fill() puts the names in.
    //
    // What it says about ElevenLabs (no recording, transcript about 1 day) is
    // a setting of the trial agent, not of this code.
    const COPY = {
        ai: {
            eyebrow: 'Food and workout AI',
            icon: 'camera',
            sent: 'The meal or activity you describe, the photo you take, and names from your food list and workout plan. Not your blood pressure, body weight, sleep or heart rate.',
            where: 'Through our server to {AI provider}, encrypted in transit. Our server does not keep it after the reply.',
            details: [
                'When you log food by text or photo, we send that text or photo to an AI model, with the names of up to 150 foods from your food list so it can match them. This includes food messages and photos you send to the Telegram bot.',
                'When you describe an activity or scan a workout sheet, we send the description, the photo, and the names in your workout plan. When you add an exercise and leave its muscle group on Auto, its name is sent automatically if the app can’t sort it by itself.',
                'This permission does not send your readings, whether you typed them or imported them from Apple Health or Health Connect.',
                'It goes through our server to {AI provider}. Our server passes it on and does not keep it after the reply. The AI provider handles it under its own terms and may keep it for a time.',
                'If you send food to the Telegram bot while your app is closed, our server keeps your message sealed until the app picks it up; only your app can open it.',
                'Alternative: add your own AI key in Settings → AI & integrations, and the AI part goes only to your own provider account. Food you send to the Telegram bot still passes through Telegram and our server.',
            ],
        },
        voice: {
            // One text whatever own keys exist (either one still asks here): a
            // text per case would let a yes outlive the key it was about.
            eyebrow: 'Voice calls',
            icon: 'mic',
            sent: 'Your voice, the transcript, and the health records the agent reads to answer you, including data imported from Apple Health or Health Connect.',
            where: 'To ElevenLabs, the voice service, then through our server to {AI provider}, encrypted in transit. Our server does not store it. ElevenLabs keeps the transcript for about 1 day in {operator}’s account, not the recording. With your own ElevenLabs key, the call runs in your own account instead.',
            details: [
                'During a call, ElevenLabs gets your voice and the transcript. The agent’s answers are written by {AI provider}, which gets the conversation so far each time you speak. If you added your own AI key, your own AI provider writes the answers instead.',
                'To answer you, the agent looks up any of your records, such as blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers or notes. Both ElevenLabs and the AI provider get what it looks up, even the parts it doesn’t say aloud. If you import from Apple Health or Health Connect, that data is part of your records and can be sent too.',
                'The agent can also add, change or delete records when you ask it to. When the agent logs a meal from a description, that description and the names from your food list go to the AI provider, like a meal you type.',
                'A photo you send during a call goes, with the conversation so far, through our server to the AI provider that handles photos, not to ElevenLabs.',
                'Our server passes the conversation on and does not store it. On the free trial, calls run in {operator}’s ElevenLabs account. The recording is not saved. The transcript is kept there for about 1 day, and {operator} could open it in that time. If you added your own ElevenLabs key, the call runs in your own account instead, and its settings decide what is kept there. Beyond that, ElevenLabs and the AI provider handle it under their own terms and may keep it for a time.',
                'Connecting Claude or ChatGPT is a separate switch and this permission does not turn it on. If you connect one, it can read the same records, including imported data.',
                'Alternative: add your own ElevenLabs and AI keys in Settings → AI & integrations, and this data goes to your own accounts with those providers. The conversation still passes through our server on its way, and is not stored there.',
            ],
        },
        tg: {
            eyebrow: 'Telegram assistant',
            icon: 'message',
            sent: 'Your Telegram messages, the recent conversation, and the records the assistant reads to answer them, including data imported from Apple Health or Health Connect.',
            where: 'Through our server to {AI provider}, encrypted in transit. The answer comes back to you through our server and Telegram, and both can read it.',
            details: [
                'When you write to the assistant, we send an AI model your message, the last few messages and replies from the past hour, and short notes it saved about how you phrase things.',
                'To answer you, the assistant looks up any of your records, such as blood pressure, weight, sleep, medications or notes, and sends them to the AI model. If you import from Apple Health or Health Connect, that data is part of your records and can be sent too.',
                'The assistant can also add, change or delete records when you ask it to. When the assistant logs a meal from a description, that description and the names from your food list go to the AI provider, like a meal you type.',
                'It goes through our server to {AI provider}. Our server passes it on and does not store what it can read. The AI provider handles it under its own terms and may keep it for a time.',
                'If your app is closed, our server keeps your message sealed until the app picks it up; only your app can open it.',
                'The answer is sent to your Telegram chat, so Telegram has it, with any health data in it.',
                'Connecting Claude or ChatGPT is a separate switch and this permission does not turn it on. If you connect one, it can read the same records, including imported data.',
                'Alternative: add your own AI key in Settings → AI & integrations, and the AI part goes only to your own provider account. Telegram still has the chat.',
            ],
        },
    };

    // Without an account (bd med-o7zq.16) one permission, the `anon` scope,
    // covers the AI, the food database and voice calls. It names no numbers:
    // it shows before the app may reach our server at all, and Settings shows
    // the limits once granted (bd med-o7zq.28). {health} and {trial count} are
    // the platform's.
    const LOCAL_COPY = {
        eyebrow: 'AI, food database and voice',
        icon: 'camera',
        sent: 'What you ask the AI to read, the foods you look up, and your voice calls with the health records the agent reads to answer, including data imported from {health}.',
        where: 'Through our server to {AI provider} and {operator}’s food database, encrypted in transit. Voice calls also go to ElevenLabs, the voice service. Our server does not store what you send. ElevenLabs keeps the transcript for about 1 day in {operator}’s account, not the recording.',
        details: [
            'AI: when you ask for it, we send your meal or activity description, your meal or workout-sheet photo, the names in your workout plan, and the names of up to 150 foods from your food list. When you add an exercise and leave its muscle group on Auto, its name is sent automatically if the app can’t sort it by itself. All of this goes through our server to {AI provider}.',
            'Food lookups: the food names you search and the barcodes you scan go through our server to {operator}’s food database.',
            'Voice calls: ElevenLabs gets your voice and the transcript. The agent’s answers are written by {AI provider}, which gets the conversation so far each time you speak. To answer you, the agent looks up any of the records on this phone, such as blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers or notes. Both ElevenLabs and the AI provider get what it looks up, even the parts it doesn’t say aloud. If you import from {health}, that data is part of your records and can be sent too.',
            'The agent can also add, change or delete records when you ask it to. When the agent logs a meal from a description, that description and the names from your food list go to the AI provider, like a meal you type.',
            'A photo you send during a call goes, with the conversation so far, through our server to the AI provider that handles photos, not to ElevenLabs. Our server holds it in memory only until it is answered or the call ends.',
            'Our server does not store your requests, photos, searches or calls. On the free trial, calls run in {operator}’s ElevenLabs account. The recording is not saved. The transcript is kept there for about 1 day, and {operator} could open it in that time. Beyond that, the AI provider and ElevenLabs handle them under their own terms and may keep them for a time.',
            '{trial count}',
            'You get a limited number of free AI requests, a daily allowance of food lookups, and free minutes of voice calls with a daily limit and a total limit (Settings shows the minutes left). Each call reserves its full time limit when it starts, and the time you don’t use comes back after the call ends. Don’t count on a new trial after reinstalling the app.',
            'Alternative: add your own AI key or food database in Settings → AI & integrations, and those requests go only to your own provider, never through our server. Voice calls with your own key need an account.',
        ],
    };
    // The iPhone's own lines. A shell that names its own attestation (Android,
    // Attest.copy in native/attest.js, bd med-nt9p.32.8.4) replaces them as a
    // unit, so no Apple wording survives there.
    const IPHONE = {
        health: 'Apple Health',
        deviceCheck: 'Apple App Attest confirms this is the real app on a real iPhone. It gets no health data.',
        deviceIcon: 'faceid',
        trialCount: 'To count the trial without an account, our server stores a random install id from Apple’s App Attest, a code that links a reinstall to the same trial, and how many requests and seconds of calls this iPhone’s trial has used. Apple’s DeviceCheck keeps a mark that this iPhone had its trial.',
    };
    const OWN_KEY = 'Add it in Settings → AI & integrations instead.';

    function copyFor(scope) {
        const local = document.documentElement.classList.contains('wg-local-vault');
        if (!local) return COPY[scope];
        return scope === 'anon' ? { ...LOCAL_COPY, ...(window.Attest?.copy || IPHONE) } : undefined;
    }

    // One pass, so a name that looks like a placeholder stays a name.
    function fill(text, copy) {
        return text.replace(/\{(operator|AI provider|health|trial count)\}/g, (_, name) => ({
            operator: window.operatorName,
            'AI provider': window.trialAIProvider,
            health: () => copy.health,
            'trial count': () => copy.trialCount,
        })[name]());
    }

    function icon(doc, name, extra) {
        const i = doc.createElement('i');
        i.className = extra ? `wg-ico ${extra}` : 'wg-ico';
        i.setAttribute('data-icon', name);
        return i;
    }

    // Kit .wg-facts + a closed .wg-disc holding the full disclosure.
    function renderBody(doc, copy) {
        const facts = doc.createElement('ul');
        facts.className = 'wg-facts wg-facts--sm';
        const rows = [
            [copy.icon, 'What’s sent', copy.sent],
            ['shield', 'Where it goes', copy.where],
            // Web has no device check, so no fact for it.
            copy.deviceCheck && [copy.deviceIcon || 'device', 'Device check', copy.deviceCheck],
            ['key', 'Rather use your own key?', OWN_KEY],
        ].filter(Boolean);
        for (const [name, lead, text] of rows) {
            const li = doc.createElement('li');
            const span = doc.createElement('span');
            const b = doc.createElement('b');
            b.textContent = lead;
            span.append(b, fill(text, copy));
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
        sumDesc.textContent = 'Exactly what is sent and where';
        sumBody.append(sumTitle, sumDesc);
        summary.append(sumBody, icon(doc, 'chev-d', 'wg-disc__chev'));
        const discBody = doc.createElement('div');
        discBody.className = 'wg-disc__body';
        for (const text of copy.details) {
            const p = doc.createElement('p');
            p.className = 'wg-trial-consent-modal__text';
            p.textContent = fill(text, copy);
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
                eyebrow: copy.eyebrow,
                title: 'Try AI for free',
                actions: [{ label: 'Close', icon: 'x' }],
            });
            const header = head.el;
            const closeBtn = head.buttons && head.buttons[0];

            const body = doc.createElement('div');
            body.className = 'wg-sheet__body';
            body.append(...renderBody(doc, copy));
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
            // The sheet can open while the user types a meal or a food search: a
            // Space or Enter meant for the field must not be an Allow (or a no).
            modal.tabIndex = -1;
            try { modal.focus(); } catch (_) { /* ignore */ }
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
