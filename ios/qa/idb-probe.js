// EVIDENCE BRANCH ONLY (bd med-4kmt.4), never merged. Appended to the QA
// bundle's driver.js by QA_IDB_PROBE=1 ios/bundle-web.sh; runs on ?qa=idb-*:
//   idb-check-<round>  read the store, ask persisted()/persist(), write nothing
//   idb-write-<round>  the same read, then save readings one after another for ever
//   idb-save-<round>   the same read, then save five readings and stop
// Saves go through the app's own POST /api/bp; a reading counts as saved when
// that call has resolved. Its note is "idb <round> <seq>". The state is the
// aria-label of #wg-qa-ready, as the driver's (ios/UITests QA.report).
(function () {
    const scene = new URLSearchParams(window.location.search).get('qa') || '';
    if (!scene.startsWith('idb-')) return;
    const [, mode, roundText] = scene.split('-');
    const round = Number(roundText || 0);
    const out = { scene, phase: 'boot', loadedAt: Date.now(), opens: [], errors: [], saved: 0, savedAt: 0, saveMs: 0, failed: 0 };
    const text = (e) => (e ? `${e.name || ''}: ${e.message || e}` : 'null');
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const within = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error(`HANG no answer in ${ms} ms`); })]);

    // Passive: every IndexedDB open the page makes, and how it ended.
    const open = window.IDBFactory.prototype.open;
    window.IDBFactory.prototype.open = function (...args) {
        const req = open.apply(this, args);
        const entry = { db: String(args[0]), end: 'pending' };
        if (out.opens.length < 10) out.opens.push(entry);
        req.addEventListener('upgradeneeded', (e) => { entry.upgradeFrom = e.oldVersion; });
        req.addEventListener('success', () => { entry.end = 'ok'; });
        req.addEventListener('error', () => { entry.end = text(req.error); });
        return req;
    };
    const fail = (m) => { if (out.errors.length < 6) out.errors.push(String(m).slice(0, 200)); };
    window.addEventListener('unhandledrejection', (e) => fail(`unhandled ${text(e.reason)}`));
    const consoleError = window.console.error;
    window.console.error = (...a) => { fail(a.map((x) => (x instanceof Error || (x && x.message) ? text(x) : String(x))).join(' ')); consoleError.apply(window.console, a); };

    const shown = (el) => !!el && el.getClientRects().length > 0;
    function publish() {
        if (!document.body) return;
        out.now = Date.now();
        out.firstRun = shown(document.getElementById('wg-firstrun-overlay'));
        if (mode === 'check') out.text = document.body.innerText.replace(/\s+/g, ' ').slice(0, 300);
        let node = document.getElementById('wg-qa-ready');
        if (!node) {
            node = document.createElement('div');
            node.id = 'wg-qa-ready';
            node.setAttribute('role', 'status');
            node.className = 'wg-qa-hidden';
        }
        // Inside an open modal, else WebKit hides it from XCUITest (driver.js publish).
        const host = [...document.querySelectorAll('[aria-modal="true"]')].filter(shown).at(-1) || document.body;
        if (node.parentNode !== host) host.appendChild(node);
        node.setAttribute('aria-label', JSON.stringify(out));
    }
    setInterval(publish, 100);

    // What the store holds now, by round: a round's saves are sequential, so
    // a gap below its highest number is a lost reading.
    async function read() {
        const { localRecordsPort, readAllLocalRecords } = await import('/js/sync.js');
        const rows = await within(localRecordsPort().list('bp'), 20000);
        const rounds = new Map();
        for (const row of rows) {
            const m = /^idb (\d+) (\d+)$/.exec(row.notes || '');
            if (!m) continue;
            if (!rounds.has(+m[1])) rounds.set(+m[1], new Set());
            rounds.get(+m[1]).add(+m[2]);
        }
        const max = (s) => [...s].reduce((a, b) => Math.max(a, b), 0);
        const mine = rounds.get(round) || new Set();
        return {
            all: (await within(readAllLocalRecords(), 20000)).length,
            bp: rows.length,
            total: [...rounds.values()].reduce((n, s) => n + s.size, 0),
            holes: [...rounds].filter(([, s]) => max(s) !== s.size).map(([r]) => r),
            count: mine.size,
            max: max(mine),
        };
    }

    async function run() {
        if (mode === 'check') {
            const ask = (fn) => within(fn(), 5000).catch(text);
            out.persisted = await ask(() => navigator.storage.persisted());
            out.persist = await ask(() => navigator.storage.persist());
            out.persistedAfter = await ask(() => navigator.storage.persisted());
            const e = await ask(() => navigator.storage.estimate());
            out.estimate = e && e.quota ? [e.usage, e.quota] : e;
        }
        while (!window.MedTrackerCloudReady || document.readyState === 'loading') await sleep(20);
        await within(window.MedTrackerCloudReady, 20000).catch((e) => fail(`boot ${text(e)}`));
        try { out.seen = await read(); } catch (e) { out.seenError = text(e); }
        if (mode === 'check') { await sleep(3000); out.phase = 'checked'; return; }
        out.phase = 'saving';
        for (let seq = 1; mode === 'write' || seq <= 5; seq += 1) {
            for (;;) {
                const from = performance.now();
                try {
                    await within(window.apiCallDirect('/api/bp', 'POST', {
                        systolic: 120, diastolic: 80, measured_at: new Date().toISOString(), notes: `idb ${round} ${seq}`,
                    }), 10000);
                    out.saveMs += performance.now() - from;
                    out.saved = seq;
                    out.savedAt = Date.now();
                    break;
                } catch (e) { out.failed += 1; fail(`save ${seq} ${text(e)}`); await sleep(200); }
            }
        }
        out.phase = 'saved';
        publish();
    }
    run().catch((e) => { out.phase = 'checked'; fail(`probe ${text(e)}`); });
}());
