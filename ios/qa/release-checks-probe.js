// The page half of ios/UITests/FlowQAReleaseChecksTests.swift (bd med-so2m).
// ios/bundle-web.sh appends it to the QA bundle's driver.js; it does nothing
// without its own ?qa=release-* (names the driver does not know, so that one
// only pins the clock and reports an error of its own):
//   release-voice-seed    at 07:00: account in Europe/Berlin, one 11:00 medicine
//   release-voice-take    at 12:30: the assistant's calls of "I took it at 12:00"
//   release-voice-after   at 12:30, app started again: the same reads
//   release-course-seed   real clock: notifications allowed, bodies with names
//   release-course-form   real clock: the medicine form, all but the name filled
//   release-course-after  real clock: what is scheduled, writes nothing
// It records answers and judges none: the Swift side does, so its message says
// what was wrong. The state is the aria-label of #wg-release-probe.
(function () {
    const scene = new URLSearchParams(window.location.search).get('qa') || '';
    if (!scene.startsWith('release-')) return;
    const mode = scene.slice('release-'.length);
    // A reminder rings by the phone's clock, so the course runs on it: the
    // driver's pinned Date (installed just before this) shares Date.prototype.
    if (mode.startsWith('course-')) window.Date = window.Date.prototype.constructor;

    const ZONE = 'Europe/Berlin', MED = 101; // as android/qa voice-dose.mjs
    const COURSE = 'QA Course', CONTROL = 'QA Control';
    const out = { probe: scene, phase: 'boot' };
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const raw = (op, args = {}) => window.webkit.messageHandlers.wgNative.postMessage({ op, args });
    const visible = (el) => el.getClientRects().length > 0;
    const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();

    async function until(what, check, ms = 60000) {
        const end = performance.now() + ms;
        for (;;) {
            const got = await check();
            if (got) return got;
            if (performance.now() > end) throw new Error(`timeout: ${what}`);
            await sleep(100);
        }
    }

    // On-screen rect in web view points, as driver.js screenRect (the keyboard pans the page).
    function rect(selector) {
        const el = [...document.querySelectorAll(selector)].find(visible);
        if (!el) return undefined;
        const marker = document.createElement('div');
        marker.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden';
        document.body.append(marker);
        const top = marker.getBoundingClientRect().top + (window.visualViewport?.offsetTop || 0);
        marker.remove();
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top - top, w: r.width, h: r.height, value: el.value };
    }

    function publish() {
        if (!document.body) return;
        let node = document.getElementById('wg-release-probe');
        if (!node) {
            node = document.createElement('div');
            node.id = 'wg-release-probe';
            node.className = 'wg-qa-hidden';
            node.setAttribute('role', 'status');
        }
        // Inside an open modal, else WebKit hides it from XCUITest (driver.js publish).
        const host = [...document.querySelectorAll('[aria-modal="true"]')].filter(visible).at(-1) || document.body;
        if (node.parentNode !== host) host.append(node);
        const nextUp = [...document.querySelectorAll('[data-section="next-up"]')].find(visible);
        out.nextUp = nextUp ? text(nextUp) : null; // Today's first card, read live
        if (mode === 'course-form') {
            out.targets = { name: rect('#med-modal #med-name'), save: rect('#med-modal-save-btn') };
            out.formOpen = !!rect('#med-modal #med-name');
        }
        node.setAttribute('aria-label', JSON.stringify(out));
    }
    setInterval(publish, 200);

    async function started() {
        await until('the app', () => document.readyState !== 'loading' && !!window.MedTrackerCloudReady); // a promise of undefined
        await window.MedTrackerCloudReady;
        await until('the tab bar', () => document.querySelector('.wg-tabbar') && window.apiCallDirect);
    }

    // MARK: "I took it at 12:00" in a voice call

    // The records themselves, plus what the app counts and still asks for.
    async function stored() {
        const { localRecordsPort } = await import('/js/sync.js');
        return {
            doses: (await localRecordsPort().list('intake'))
                .filter((i) => !i.deleted && String(i.medication_id) === String(MED) && i.status !== 'PENDING')
                .map((i) => ({ id: i.recordId, status: i.status, scheduled_at: i.scheduled_at, taken_at: i.taken_at })),
            stock: (await window.apiCallDirect('/api/medications', 'GET')).find((m) => String(m.id) === String(MED))?.inventory_count ?? null,
            due: (await window.apiCallDirect('/api/doses?status=due,snoozed', 'GET')).map((d) => d.occId),
        };
    }

    // Where the voice tools end (elevenlabs-call.js); a refusal throws.
    async function call(op, params, write) {
        try {
            return await window.CloudMCPDispatcher.handle('mcp_call', { op, params, ...(write && { mode: 'write', intent: 'user asked during a voice call' }) });
        } catch (e) { return { error: String(e.message), code: e.code ?? null }; }
    }

    async function voiceSeed() {
        await window.apiCallDirect('/api/firstrun/complete', 'POST', { picked: [] }); // else W1 covers Today
        window.localStorage.setItem('wg.notifyPermission.asked', '1');
        const vault = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        vault.data.tz = { current: ZONE, history: [], transition_plans: [], transitions: [] };
        vault.data.settings.timezone = ZONE;
        const created = new Date(Date.now() - 3 * 86400000);
        vault.data.medications = {
            items: [{
                id: MED, name: 'Ibuprofen', dosage: '200 mg', schedule: JSON.stringify({ type: 'daily', times: ['11:00'] }),
                archived: false, supplement: false, start_date: null, end_date: null, tz_shift_policy: 'flexible',
                inventory_count: 20, created_at: created.toISOString(),
            }],
            intakes: [], restocks: [], schedules: [],
            stock: [{ id: `stock-${MED}-${created.getTime()}-seed20`, medication_id: MED, kind: 'audit', count: 20, at: created.toISOString(), seed: true }],
        };
        await window.CloudVault.importAll(JSON.stringify(vault));
        // The phone is in UTC: the offer to move the account there would lie over Today.
        const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
        await window.apiCallDirect('/api/tz-suggestion/dismiss', 'POST', { detected_tz: here });
    }

    const clock = () => ({ now: new Date().toISOString(), offset: new Date().getTimezoneOffset(), pinned: !!Date.wgQAPinned });

    async function voiceTake() {
        out.clock = clock();
        out.before = await stored();
        await until('the open dose in Next up', () => out.nextUp?.includes('Ibuprofen'));
        out.nextUpBefore = out.nextUp;
        // The tempting wrong call, then the right two, in the model's order.
        out.logPast = await call('medications.log_past', { medication_id: MED, taken_at: 'today 12:00' }, true);
        out.afterLogPast = await stored();
        out.list = await call('medications.doses.list', { from: 'today 00:00', to: 'today 23:59' });
        const planned = out.list.result?.[0];
        out.act = planned
            ? await call('medications.doses.act', { occ_ids: [planned.occId], action: 'take', taken_at: 'today 12:00' }, true)
            : { error: 'not called: no planned dose' };
        out.after = await stored();
    }

    async function voiceAfter() {
        out.clock = clock();
        out.after = await stored();
    }

    // MARK: a course that ends today

    const day = (ms) => { // local YYYY-MM-DD
        const d = new Date(ms);
        return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    };
    const time = (ms) => new Date(ms).toTimeString().slice(0, 5);

    async function courseSeed() {
        await window.apiCallDirect('/api/firstrun/complete', 'POST', { picked: [] });
        window.localStorage.setItem('wg.notifyPermission.asked', '1'); // the system prompt below, not the app's sheet
        await window.apiCallDirect('/api/settings/reminder-delivery', 'PUT', { verbosity: 'detailed' });
        out.permission = await raw('notifications.requestPermission');
    }

    // The test types the name, "QA Course <its slot>": this run's own.
    const course = async () => (await window.apiCallDirect('/api/medications', 'GET')).find((m) => m.name.startsWith(COURSE));

    function fill(selector, value) {
        const el = document.querySelector(selector);
        el.value = value;
        for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
    }

    async function courseForm() {
        // Six minutes for the slow Simulator to type, save and quit.
        const slotMs = () => Math.ceil((Date.now() + 6 * 60000) / 60000) * 60000;
        // Both doses must be today's: close to midnight, wait for the new day.
        if (day(slotMs() + 60000) !== day(Date.now())) {
            out.phase = 'waiting for midnight';
            await until('midnight', () => day(slotMs() + 60000) === day(Date.now()), 15 * 60000);
            window.location.reload(); // no page left over from yesterday
            await new Promise(() => {});
        }
        const slot = slotMs();
        Object.assign(out, { today: day(slot), tomorrow: day(slot + 86400000), slot: slot / 1000, controlSlot: slot / 1000 + 60 });
        // The same medicine without an end, a minute later: it must be
        // scheduled for today and tomorrow, or "nothing for tomorrow" proves nothing.
        await window.apiCallDirect('/api/medications', 'POST', {
            name: CONTROL, dosage: '5mg', archived: false, supplement: false,
            schedule: JSON.stringify({ type: 'daily', times: [time(slot + 60000)] }),
        });
        window.switchTab('meds');
        (await until('Add medication', () => [...document.querySelectorAll('#add-btn')].find(visible))).click();
        (await until('Daily', () => [...document.querySelectorAll('#med-modal [data-schedule-type="daily"]')].find(visible))).click();
        await until('the time field', () => [...document.querySelectorAll('#med-modal .med-time-input')].find(visible));
        fill('#med-modal .med-time-input', time(slot));
        fill('#med-dosage', '5mg');
        fill('#med-end-date', out.today);
        out.endShown = text(document.getElementById('med-end-date-value'));
        out.phase = 'form';
        await until('Save', async () => {
            const med = await course();
            if (med) out.course = { schedule: med.schedule, end_date: med.end_date };
            return med;
        }, 5 * 60000);
        await watch();
    }

    // What the phone holds, by the dose a reminder is for (its tag's slot): a
    // repeat of today's dose may ring after midnight and is still today's.
    async function watch() {
        const rows = async (op, name) => (await raw(op)).filter((r) => r.body.includes(name))
            .map((r) => Number(/^s:(\d+)$/.exec(r.tag)?.[1])).map((s) => `${day(s * 1000)} ${time(s * 1000)}`);
        const { name: mine } = await until('the course', course);
        for (;;) {
            for (const [key, name] of [['courseRows', mine], ['controlRows', CONTROL]]) {
                out[key] = {
                    pending: [...new Set(await rows('notifications.qaPending', name))].sort(),
                    delivered: [...new Set(await rows('notifications.qaDelivered', name))].sort(),
                };
            }
            out.reads = (out.reads || 0) + 1;
            out.phase = 'read';
            await sleep(1000);
        }
    }

    const run = {
        'voice-seed': voiceSeed, 'voice-take': voiceTake, 'voice-after': voiceAfter,
        'course-seed': courseSeed, 'course-form': courseForm, 'course-after': watch,
    }[mode];
    started().then(() => {
        if (!run) throw new Error('no such probe');
        return run();
    }).then(() => { out.phase = 'done'; }).catch((e) => { out.phase = 'error'; out.error = String(e?.message ?? e); });
}());
