// The page half of ios/UITests/FlowQALocalStateTests.swift (bd med-4kmt.6).
// ios/bundle-web.sh appends it to the QA bundle's driver.js; it does nothing
// without its own ?qa=state-* (names the driver does not know, so that one only
// reports an error of its own):
//   state-kill-<n>     saves readings one after another until one fails; after
//                      the reload that follows, counts every one of them
//   state-set-<value>  tries values local.state must refuse, then sets <value>
//   state-idle         counts its loads and reads the store every second
//   state-remind       schedules one tagged reminder, 150 s out
//   state-reminded     reads that reminder back, writes nothing
// The state is the aria-label of #wg-state-probe.
(function () {
    const scene = new URLSearchParams(window.location.search).get('qa') || '';
    if (!scene.startsWith('state-')) return;
    const mode = scene.slice('state-'.length);
    const out = { probe: scene, phase: 'boot' };
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const text = (e) => String(e?.message ?? e);
    const raw = (op, args = {}) => window.webkit.messageHandlers.wgNative.postMessage({ op, args });

    function publish() {
        if (!document.body) return;
        let node = document.getElementById('wg-state-probe');
        if (!node) {
            node = document.createElement('div');
            node.id = 'wg-state-probe';
            node.className = 'wg-qa-hidden';
            node.setAttribute('role', 'status');
        }
        // Inside an open modal, else WebKit hides it from XCUITest (driver.js publish).
        const host = [...document.querySelectorAll('[aria-modal="true"]')].filter((el) => el.getClientRects().length).at(-1) || document.body;
        if (node.parentNode !== host) host.append(node);
        node.inert = false; // local-lost.js makes everything beside its screen inert
        out.held = !!document.querySelector('.wg-held');
        node.setAttribute('aria-label', JSON.stringify(out));
    }
    setInterval(publish, 200);

    // The start check is over: the app runs, or a screen holds it.
    async function started() {
        while (document.readyState === 'loading' || !window.MedTrackerCloudReady) await sleep(20);
        let ready = false;
        window.MedTrackerCloudReady.then(() => { ready = true; });
        while (!ready && !document.querySelector('.wg-held')) await sleep(50);
        return ready;
    }

    // window.name lives through a reload; sessionStorage is kept by the very
    // process the test kills.
    async function killed(round) {
        let mem = {};
        try { mem = JSON.parse(window.name); } catch { /* the first load */ }
        const keep = () => {
            window.name = JSON.stringify(mem);
            Object.assign(out, { loads: mem.loads, saved: mem.saved, tried: mem.tried, error: mem.error });
        };
        mem.loads = (mem.loads || 0) + 1;
        keep();
        if (!await started()) { out.phase = 'held'; return; }
        const { readAllLocalRecords, localRecordsPort } = await import('/js/sync.js');
        const ids = async () => (await readAllLocalRecords()).map((r) => `${r.recordType}|${r.recordId}`);
        const post = (seq) => window.apiCallDirect('/api/bp', 'POST', {
            systolic: 120, diastolic: 80, measured_at: new Date().toISOString(), notes: `kill ${round} ${seq}`,
        });
        const count = async (seq) => (await localRecordsPort().list('bp')).filter((r) => r.notes === `kill ${round} ${seq}`).length;
        if (mem.loads === 1) {
            Object.assign(mem, { before: await ids(), saved: 0, tried: 0 });
            out.phase = 'saving';
            for (;;) {
                mem.tried += 1;
                keep();
                try {
                    await post(mem.tried);
                } catch (e) {
                    mem.error = text(e);
                    keep();
                    out.phase = 'failed';
                    return;
                }
                mem.saved = mem.tried;
                keep();
            }
        }
        out.notes = document.querySelectorAll('#store-reload-banner').length; // bd med-4kmt.18
        const now = new Set(await ids());
        out.before = mem.before.length;
        out.missing = mem.before.filter((id) => !now.has(id)).length;
        // The save that got no answer or a refusal: in the store or not, both
        // are allowed. Not there = the person sees that and enters it again.
        if (mem.tried > mem.saved) {
            out.unconfirmed = await count(mem.tried);
            if (!out.unconfirmed) await post(mem.tried);
        }
        out.notOnce = [];
        for (let seq = 1; seq <= mem.tried; seq += 1) {
            const n = await count(seq);
            if (n !== 1) out.notOnce.push([seq, n]);
        }
        out.phase = 'checked';
    }

    // Loads of this page, and that its store still answers.
    async function idle() {
        out.loads = Number(window.name || 0) + 1;
        window.name = String(out.loads);
        if (!await started()) { out.phase = 'held'; return; }
        const { readAllLocalRecords } = await import('/js/sync.js');
        for (;;) {
            out.records = (await readAllLocalRecords()).length;
            out.reads = (out.reads || 0) + 1;
            out.phase = 'read';
            await sleep(1000);
        }
    }

    async function set(value) {
        await started();
        const op = (args) => raw('local.state', args).then((r) => r?.state ?? JSON.stringify(r), (e) => `error: ${text(e)}`);
        out.start = await op();
        out.refused = [];
        for (const bad of ['', 'LOST', 'gone', 1, true, null, ['lost'], { state: 'lost' }]) out.refused.push(await op({ set: bad }));
        out.kept = await op();
        out.answer = await op({ set: value });
        out.phase = 'answered';
        publish();
    }

    const TAG = 'qa:lost';
    async function remind() {
        await started();
        window.LocalNotifications.schedule = async () => 0; // the app's own list would replace this one
        out.permission = await raw('notifications.requestPermission');
        // The driver pins Date; the phone's clock is not pinned.
        out.fireAt = Math.floor((performance.timeOrigin + performance.now()) / 1000) + 150;
        out.count = await raw('notifications.schedule', {
            items: [{ fireAtUnix: out.fireAt, title: 'QA', body: 'QA lost reminder', url: '/?tab=today', tag: TAG }], openTags: [],
        });
        out.phase = 'scheduled';
    }
    async function reminded() {
        for (;;) {
            const has = async (op) => (await raw(op)).some((n) => n.tag === TAG);
            out.pending = await has('notifications.qaPending');
            out.delivered = await has('notifications.qaDelivered');
            out.phase = 'read';
            await sleep(1000);
        }
    }

    const run = mode.startsWith('kill-') ? killed(mode.slice(5))
        : mode.startsWith('set-') ? set(mode.slice(4))
            : mode === 'idle' ? idle() : mode === 'remind' ? remind()
                : mode === 'reminded' ? reminded() : Promise.reject(new Error('no such probe'));
    run.catch((e) => { out.phase = 'error'; out.error = text(e); });
}());
