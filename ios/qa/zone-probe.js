// THROWAWAY (bd med-lqu0): the page half of ios/UITests/ZoneProbeTests.swift.
// Appended to the QA bundle's driver.js by ios/bundle-web.sh, active on a start
// without ?qa=. Never touches Date or the time zone; records, judges nothing.
(function () {
    if (new URLSearchParams(window.location.search).get('qa')) return;
    const DAY = 86400000;
    // Which case this bundle is for: ZONE_CASE of ios/bundle-web.sh, set per part
    // in ios.yml. '' = the flows of the first rounds, 'screen', 'changed'.
    const CASE = window.zoneCase || '';
    // THE EXAMPLE OF THE PART zone-changed. One daily medicine, its times before
    // and after the change, and how many minutes before the flight it was changed
    // (hours: write 3 * 60). A time is 'HH:MM' on the clock at home, or '+90' /
    // '-30' = minutes from the start of the test. The change must lie on the day
    // of the flight; the flight itself comes about two minutes after the start.
    const CHANGED = { name: 'QA Changed', from: ['-240', '+60'], to: ['-180', '+150'], before: 45 };
    // The part zone-clock: the Mac's clock moves too, one medicine only (QA Ring).
    // Started on a 6 January: 20:00 daily, changed by the app at 08:30 to 08:00
    // and 20:00. Any other day: 17:34 daily, left open that day.
    const EDIT = { times: ['08:00', '20:00'], at: () => new Date().setHours(8, 30, 0, 0) };
    const sixth = () => new Date().getMonth() === 0 && new Date().getDate() === 6;
    const t0 = Date.now();
    const loads = Number(window.localStorage.getItem('zone-probe.loads') || 0) + 1;
    window.localStorage.setItem('zone-probe.loads', String(loads));
    const out = {
        probe: 'zone', phase: 'boot', document: Math.random().toString(36).slice(2, 10), loads, reads: 0, events: [], dialogs: [], warnings: [],
    };
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const raw = (op, args = {}) => window.webkit.messageHandlers.wgNative.postMessage({ op, args });
    const visible = (el) => el.getClientRects().length > 0;
    const text = (el) => el.innerText.replace(/\s+/g, ' ').trim();
    const zone = () => ({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, offset: new Date().getTimezoneOffset(), wall: new Date().toString().slice(0, 33) });
    const err = (e) => `error: ${(e && e.message) || e}`;
    const dose = (r) => /^s:\d+$/.test(r.tag);

    // [slot unix, fire unix, body] of every waiting dose reminder.
    async function pending() {
        const rows = await raw('notifications.qaPending');
        return rows.filter(dose)
            .map((r) => [Number(r.tag.slice(2)), r.fireAtUnix, r.body.replace(/\s+/g, ' ').slice(0, 60)])
            .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    }
    // [slot unix, delivered unix, body] of every dose reminder in the notification centre.
    async function delivered() {
        const rows = await raw('notifications.qaDelivered');
        return rows.filter(dose).map((r) => [Number(r.tag.slice(2)), Math.round(r.at), r.body.replace(/\s+/g, ' ').slice(0, 60)]);
    }
    const brief = (rows) => [...new Set(rows.map((r) => r[0]))].slice(0, 12);
    // Asked before the entry's label is written, so the read is as early as the event.
    function event(what, extra) {
        const e = { what, at: Date.now(), ...zone(), ...extra };
        out.events = [...out.events, e].slice(-30);
        delivered().then((rows) => { e.delivered = rows.map((r) => r[0]); }, (x) => { e.delivered = err(x); });
        raw('notifications.actions').then((rows) => { e.actions = rows; }, (x) => { e.actions = err(x); });
        pending().then((rows) => { e.slots = brief(rows); e.count = rows.length; e.readAt = Date.now(); }, (x) => { e.slots = err(x); });
    }
    // Registered before the app's own listener (this file loads first).
    // Reading the list goes through the app's own router, and the cure
    // (med-kr75) checks the zone on every call there: the probe's reads would
    // hide a late return. So no list read while hidden, nor for 15 s after a
    // return on the second start (steps 2 and the returns test).
    const QUIET = 15000;
    // Nor for 15 s after a zone change seen while the page still says visible:
    // iOS can tell it "hidden" seconds after the home press.
    // `away` lasts until the visible EVENT: the state says visible some ms before.
    let returned = 0, zoneAt = 0, away = false, lastZone = zone().zone;
    const quiet = () => away || document.visibilityState === 'hidden'
        || (loads === 2 && (zone().zone !== lastZone || Date.now() - Math.max(returned, zoneAt) < QUIET));
    document.addEventListener('visibilitychange', () => {
        away = document.visibilityState === 'hidden';
        if (!away) returned = Date.now();
        event(document.visibilityState);
    });
    // Who noticed the zone: when the cure's own 5 s timer ran, and when the app
    // (not this probe) asked its router for something. Both only written down.
    const every = window.setInterval;
    window.setInterval = function (fn, ms, ...args) {
        if (ms !== 5000 || !String(fn).includes('followZone')) return every.call(window, fn, ms, ...args);
        return every.call(window, () => { out.ticks = [...(out.ticks || []), Date.now()].slice(-12); return fn(...args); }, ms);
    };
    // Two ways in: apiCall goes through offlineAwareApiCall, the rest through apiCallDirect.
    let api = null;
    // The probe's own requests go through `ask`, which writes their time down.
    const ask = (...args) => { out.asked = [...(out.asked || []), Date.now()].slice(-20); return api(...args); };
    function watchCalls() {
        api = window.apiCallDirect;
        out.requests = [];
        const watched = (fn) => new Proxy(fn, {
            apply(target, self, args) {
                out.requests = [...out.requests, [Date.now(), `${args[1] || 'GET'} ${String(args[0]).split('?')[0]}`]].slice(-30);
                return Reflect.apply(target, self, args);
            },
        });
        window.apiCallDirect = watched(window.apiCallDirect);
        window.offlineAwareApiCall = watched(window.offlineAwareApiCall);
    }
    document.addEventListener('wg:local-reminders-scheduled', (e) => event('scheduled', { ok: e.detail && e.detail.ok }));

    // A press the app refuses is named only in a warning.
    const warn = console.warn;
    console.warn = (...args) => {
        out.warnings = [...out.warnings, [Date.now(), args.map(String).join(' ').slice(0, 160)]].slice(-10);
        warn.apply(console, args);
    };

    let last = performance.now(), lastWall = Date.now();
    setInterval(() => {
        if (zone().zone !== lastZone) { lastZone = zone().zone; zoneAt = Date.now(); event('zone'); }
        const gap = Date.now() - lastWall;
        if (gap > 3000) out.events.push({ what: 'gap', at: Date.now(), ms: gap, perf: Math.round(performance.now() - last) });
        last = performance.now(); lastWall = Date.now();
        if (CASE === 'screen' && zoneAt && Date.now() - zoneAt >= 10000 && frozenFor !== zoneAt) { frozenFor = zoneAt; freeze(zoneAt); }
    }, 250);

    // What is on the open list: its rows, and the day rows still folded.
    function shown() {
        const list = document.getElementById('med-timeline-list');
        if (!list || !visible(list)) return { rows: null, folds: null };
        const part = (el, s) => { const x = el.querySelector(s); return x ? text(x).slice(0, 60) : ''; };
        return {
            rows: [...list.querySelectorAll('.wg-timeline__row')].filter(visible)
                .map((r) => [r.dataset.state, r.dataset.localDate, r.dataset.occIds, part(r, '.wg-row__title'), part(r, '.wg-row__meta')]),
            folds: [...list.querySelectorAll('.wg-tl-day[aria-expanded="false"]')].filter(visible).map((r) => [r.dataset.localDate, text(r)]),
        };
    }
    // The open-screen tests' reading, 10 s after the page saw the new zone: the list as
    // it stands on the screen and iOS's own waiting reminders. Asks the app for
    // nothing; the record of the change is read from the store only after that.
    let frozenFor = 0;
    async function freeze(since) {
        const f = { zoneAt: since, at: Date.now(), ...zone(), ...shown(), clockNote: [...document.querySelectorAll('.wg-timeline__zone')].filter(visible).map(text) };
        try {
            f.pending = (await pending()).filter((r) => r[0] * 1000 < f.at + 32 * 3600000);
            f.remindersAt = Date.now();
            const { localRecordsPort } = await import('/js/sync.js');
            out.zoneChanges = (await localRecordsPort().list('tztransition')).map((r) => [r.recordId, r.old_tz, r.new_tz, r.switch_at]);
        } catch (e) { f.error = err(e); }
        out.frozen = f;
    }

    function rect(selector, nth = 0) {
        const el = [...document.querySelectorAll(selector)].filter(visible).at(nth);
        if (!el) return undefined;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height, label: text(el), card: text(el.closest('.wg-tl-focus') || el).slice(0, 200) };
    }

    function publish() {
        if (!document.body) return;
        let node = document.getElementById('wg-zone-probe');
        if (!node) {
            node = document.createElement('div');
            node.id = 'wg-zone-probe';
            node.className = 'wg-qa-hidden';
            node.setAttribute('role', 'status');
        }
        const modal = [...document.querySelectorAll('[aria-modal="true"]')].filter(visible).at(-1);
        const host = modal || document.body;
        if (node.parentNode !== host) host.append(node);
        Object.assign(out, zone());
        out.now = Date.now();
        out.dialog = modal ? text(modal).slice(0, 300) : null;
        if (out.dialog && out.dialog !== (out.dialogs.at(-1) || [])[1]) out.dialogs.push([Date.now(), out.dialog]);
        const list = document.getElementById('med-timeline-list');
        out.timeline = list && visible(list) ? text(list).slice(0, 1200) : null;
        if (CASE === 'clock') out.screen = shown();
        const next = [...document.querySelectorAll('[data-section="next-up"]')].find(visible);
        out.nextUp = next ? text(next).slice(0, 600) : null;
        out.targets = { take: rect('.wg-tl-focus .wg-btn--primary'), fold: rect('.wg-tl-day[aria-expanded="false"]', -1) };
        node.setAttribute('aria-label', JSON.stringify(out));
    }
    setInterval(publish, 200);

    async function read() {
        const askedAt = Date.now();
        const silent = quiet();
        const [rows, shade, actions] = await Promise.all([pending(), delivered(), raw('notifications.actions')]);
        out.pending = rows.filter((r) => r[0] * 1000 < Date.now() + 32 * 3600000);
        out.pendingAll = rows.length;
        out.delivered = shade;
        out.actions = actions;
        out.askedAt = askedAt;
        // What the app did alone since the return, at 10 s and just before the
        // first list read: the reminders from iOS, the list as it is on screen.
        // Neither goes through the app's code.
        const alone = () => ({ visibleAt: returned, at: Date.now(), ...zone(), slots: brief(rows), screen: out.timeline || out.nextUp });
        if (returned && askedAt - returned >= 10000 && (out.at10 || {}).visibleAt !== returned) out.at10 = alone();
        if (!silent && returned && askedAt - returned >= QUIET && (out.quietEnd || {}).visibleAt !== returned) out.quietEnd = alone();
        // The third start of testOpenScreen: one list read, then none, so that
        // nothing of this probe asks the app (freeze reads the rest).
        if (CASE === 'screen' && loads >= 3 && out.reads) return;
        if (silent || quiet()) { out.doses = null; return; }
        const [{ localRecordsPort }, doses, meds] = await Promise.all([
            import('/js/sync.js'),
            ask(`/api/doses?from=${new Date(Date.now() - (CASE === 'clock' ? 62 : 32) * 3600000).toISOString()}&to=${new Date(Date.now() + 32 * 3600000).toISOString()}`, 'GET'),
            ask('/api/medications', 'GET'),
        ]);
        const names = new Map(meds.map((m) => [String(m.id), m.name]));
        const port = localRecordsPort();
        out.doses = doses.map((d) => [names.get(String(d.medId)) || d.name, d.localDate, d.localTime, d.tz, d.state, d.plannedAt, d.occId]);
        out.meds = meds.map((m) => [m.name, m.schedule, m.created_at]);
        out.storedZone = (await port.list('settings')).map((r) => r.timezone ?? null);
        out.zoneFloor = (await port.list('tzfloor')).map((r) => r.timezone ?? null);
        out.zoneChanges = (await port.list('tztransition')).map((r) => [r.recordId, r.old_tz, r.new_tz, r.switch_at]);
        out.ledgerCut = (await port.list('ledgercut')).map((r) => r.at);
        out.listAskedAt = askedAt;
        out.readAt = Date.now();
        out.reads += 1;
    }

    // Medicines 1 h 45 ago, one hour ago and in two hours, and QA Ring, which
    // rings in six minutes. Flying east it is a dose of the new zone. Flying west
    // every clock time of the next hours was already due at home that day, so
    // there it is a dose left open at home, whose second hourly repeat rings. The app
    // has known all four, and kept its dose records, for four and a half days;
    // every dose before today is taken. No zone is written.
    async function seed() {
        await api('/api/firstrun/complete', 'POST', { picked: [] });
        window.localStorage.setItem('wg.notifyPermission.asked', '1');
        await api('/api/settings/reminder-delivery', 'PUT', { verbosity: 'detailed' });
        out.phase = 'asking permission';
        out.permission = await raw('notifications.requestPermission');
        out.phase = 'seeding';
        const seedAt = Date.now();
        const base = Math.floor(Date.now() / 300000) * 300000;
        const at = (minutes) => new Date(base + minutes * 60000).toTimeString().slice(0, 5);
        const home = zone().zone, west = home === 'Europe/Berlin', target = west ? 'America/New_York' : 'Europe/Berlin';
        const ring = Math.ceil((Date.now() + 6 * 60000) / 60000) * 60000;
        const slot = west ? ring - 2 * 3600000 : ring;
        const ringTime = new Date(slot).toLocaleTimeString('en-GB', { timeZone: west ? home : target, hour: '2-digit', minute: '2-digit' });
        // unix = the dose's moment, at = when it rings, zone = where the phone flies.
        window.localStorage.setItem('zone-probe.ring', JSON.stringify({ unix: slot / 1000, at: ring / 1000, time: ringTime, zone: target }));
        const daily = (times) => JSON.stringify({ type: 'daily', times });
        const meds = [['QA Early', [at(-105)]], ['QA Second', [at(-60)]], ['QA Later', [at(120)]], ['QA Ring', [ringTime]]];
        if (CASE === 'clock') meds.splice(0, 4, ['QA Ring', [sixth() ? '20:00' : '17:34']]);
        const midnight = new Date().setHours(0, 0, 0, 0);
        let change = null;
        if (CASE === 'changed') {
            const clock = (t) => (/^[+-]\d+$/.test(t) ? at(Number(t)) : t);
            change = { name: CHANGED.name, from: CHANGED.from.map(clock).sort(), to: CHANGED.to.map(clock).sort(), before: CHANGED.before, at: seedAt - CHANGED.before * 60000 };
            if (change.at <= midnight) throw new Error('the change would lie on the day before the flight');
            meds.push([change.name, change.from]);
        }
        for (const [name, times] of meds) {
            await api('/api/medications', 'POST', { name, dosage: '5mg', archived: false, supplement: false, schedule: daily(times) });
        }
        const port = (await import('/js/sync.js')).localRecordsPort();
        const createdMs = Date.now() - 4.5 * DAY;
        const created = new Date(createdMs).toISOString();
        for (const m of await port.list('medication')) await port.put('medication', { ...m, clientTs: Date.now(), created_at: created });
        for (const s of await port.list('medsched')) {
            await port.del('medsched', s.recordId);
            await port.put('medsched', { ...s, recordId: `medsched-${s.medication_id}-${Math.floor(createdMs / 1000)}-base`, clientTs: Date.now(), from: created });
        }
        // The list plans past doses only from this row's day on (medintake.js).
        const [cut] = await port.list('ledgercut');
        await port.put('ledgercut', { ...(cut || { recordId: 'ledgercut', recordType: 'ledgercut', deleted: false }), clientTs: Date.now(), at: created });
        const past = `/api/doses?from=${created}&to=${new Date(midnight - 1).toISOString()}`;
        for (const d of await api(past, 'GET')) {
            if (d.state === 'due') await api('/api/doses/act', 'POST', { occ_ids: [d.occId], action: 'take', taken_at: d.plannedAt });
        }
        if (change) {
            // The app's own update with its clock set back to the moment of the
            // change: the same records an edit made then would have left.
            const { createMedicationsDomain } = await import('/domain/medications.js');
            const med = (await port.list('medication')).find((m) => m.name === change.name);
            await createMedicationsDomain({ records: port, now: () => change.at, timeZone: home }).update(med.recordId, { ...med, schedule: daily(change.to) });
            window.localStorage.setItem('zone-probe.changed', JSON.stringify(change));
            await api('/api/settings/reminder-delivery', 'PUT', { verbosity: 'detailed' }); // any write of the app: it plans again
        }
        if (CASE === 'clock' && sixth()) window.localStorage.setItem('zone-probe.edit', String(EDIT.at()));
        window.localStorage.setItem('zone-probe.past', JSON.stringify((await api(past, 'GET')).map((d) => `${d.localDate} ${d.localTime} ${d.state}`)));
        await sleep(4000); // the debounced replan
        window.localStorage.setItem('zone-probe.seeded', '1');
    }

    (async () => {
        while (document.readyState === 'loading' || !window.MedTrackerCloudReady) await sleep(50);
        await window.MedTrackerCloudReady;
        while (!document.querySelector('.wg-tabbar') || !window.apiCallDirect) await sleep(50);
        out.bootMs = Date.now() - t0;
        watchCalls();
        const seeded = window.localStorage.getItem('zone-probe.seeded');
        if (!seeded) await seed();
        out.ring = JSON.parse(window.localStorage.getItem('zone-probe.ring'));
        out.past = JSON.parse(window.localStorage.getItem('zone-probe.past'));
        out.case = CASE;
        out.changed = JSON.parse(window.localStorage.getItem('zone-probe.changed'));
        out.phase = seeded ? 'ready' : 'seeded';
        for (;;) {
            const edit = Number(window.localStorage.getItem('zone-probe.edit'));
            if (seeded && edit && Date.now() >= edit) {
                window.localStorage.removeItem('zone-probe.edit');
                const [m] = await ask('/api/medications', 'GET');
                await ask(`/api/medications/${m.id}`, 'POST', { ...m, schedule: JSON.stringify({ type: 'daily', times: EDIT.times }) });
                window.localStorage.setItem('zone-probe.changed', JSON.stringify({ name: m.name, from: ['20:00'], to: EDIT.times, at: Date.now() }));
                out.changed = JSON.parse(window.localStorage.getItem('zone-probe.changed'));
            }
            await read().then(() => { out.readError = null; }, (e) => { out.readError = err(e); });
            await sleep(500);
        }
    })().catch((e) => { out.phase = 'error'; out.error = err(e); });
}());
