
// Throwaway (med-4g8q, never merged): on the core-local-meal scene, one meal after the other. The UI test types the
// name, does its action and taps Save; this half sets the calories, watches the total for 5 s after the form closed,
// reads the stored record, reloads, reads the list again and publishes the round. It only observes the app.
(function () {
    if (new URLSearchParams(window.location.search).get('qa') !== 'core-local-meal') return;
    const KEY = 'wg-qa-meal-loss';
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const now = () => Math.round(window.performance.now());
    const el = (id) => document.getElementById(id);
    const open = () => !!window.ModalManager?._isVisible?.('food-modal');
    const rows = () => document.querySelectorAll('#food-list .wg-food-item-row').length;
    const kcal = () => Number(el('food-macros-card-kcal')?.textContent);
    const trace = [];
    const events = [];
    let saved = 0; // the tap on Save
    const note = (...a) => { trace.push([now(), ...a]); };
    for (const [t, e] of [[window, 'focus'], [window, 'blur'], [window, 'pageshow'], [document, 'visibilitychange']]) {
        t.addEventListener(e, (ev) => { events.push([now(), e === 'visibilitychange' ? document.visibilityState : e, ev.isTrusted]); });
    }
    document.addEventListener('click', (ev) => { if (!saved && ev.target.closest?.('#food-modal-save-btn')) saved = now(); }, true);

    let node;
    function put(value) {
        if (!node) {
            node = document.createElement('div');
            node.className = 'wg-qa-hidden';
            node.setAttribute('role', 'status');
        }
        const host = [...document.querySelectorAll('[aria-modal="true"]')].filter((e) => e.getClientRects().length).at(-1) || document.body;
        if (node.parentNode !== host) host.append(node);
        node.setAttribute('aria-label', JSON.stringify(value));
    }
    async function stored(k) {
        const db = await new Promise((ok, no) => { const q = window.indexedDB.open('medtracker-cloud'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
        const all = await new Promise((ok, no) => { const q = db.transaction('records').objectStore('records').index('recordType').getAll('foodlog'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
        db.close();
        return all.filter((r) => !r.deleted && r.calories === k).map((r) => r.name);
    }
    /** The list at rest: total and rows unchanged for 1.5 s. */
    async function settled() {
        for (let last, since = now(); now() - since < 1500; await sleep(100)) {
            const s = `${kcal()} ${rows()} ${!!document.querySelector('#food-list .wg-skeleton')}`;
            if (s !== last || s.endsWith('true')) { last = s; since = now(); }
        }
        return { kcal: kcal(), rows: rows() };
    }
    const watch = (last) => {
        const s = JSON.stringify([kcal(), rows(), open() ? 'form' : '-']);
        if (s !== last) note('screen', ...JSON.parse(s));
        window.requestAnimationFrame(() => watch(s));
    };

    async function run() {
        while (!window.__wgQA?.report) await sleep(100);
        if (!window.__wgQA.report.ok) throw new Error(`scene: ${window.__wgQA.report.error || 'not ok'}`);
        const build = document.querySelector('meta[name="medtracker-build-id"]')?.content;
        const s = JSON.parse(window.localStorage.getItem(KEY) || '{"n":0}');
        const before = await settled();
        if (s.pending) {
            const again = { ...before, stored: await stored(s.pending.k) };
            s.last = { ...s.pending, reloaded: again, reloadedOk: again.kcal === s.pending.want && again.rows === s.pending.wantRows && again.stored.length === 1 };
            s.pending = null;
            window.localStorage.setItem(KEY, JSON.stringify(s));
        }
        const n = s.n + 1;
        const k = 300 + n;
        const calories = el('food-calories');
        calories.value = String(k);
        calories.dispatchEvent(new window.Event('input', { bubbles: true }));
        // The order of the list's reads, asked and answered.
        const api = window.apiCall;
        window.apiCall = (path, method = 'GET', ...a) => {
            const p = api(path, method, ...a);
            if (/^\/api\/food\/log(\?|$)/.test(path)) {
                const count = (v) => (Array.isArray(v) ? v.reduce((x, g) => x + (g.logs || []).length, 0) : !!v);
                note(method, 'asked');
                p.then((v) => note(method, 'answered', count(v)), (e) => note(method, 'failed', String(e)));
            }
            return p;
        };
        const form = { meal: n, phase: 'form', build, before, last: s.last };
        put(form);
        // Tells the test that the page was hidden and is visible again.
        let hidden = false;
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') hidden = true;
            else if (hidden && !saved) put({ ...form, left: true });
        });
        watch();
        while (!saved || open()) await sleep(50);
        const closed = now();
        await sleep(5000);
        const want = before.kcal + k;
        const shown = { kcal: kcal(), rows: rows() };
        const inStore = await stored(k);
        let seen = false;
        let back = null;
        for (const [t, what, x] of trace) {
            if (what === 'screen' && x === want) seen = true;
            else if (what === 'screen' && seen) back ??= t - saved;
        }
        const top = [...document.querySelectorAll('#food-list .wg-food-item-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim().slice(0, 60)).slice(0, 4);
        const since = (list) => list.filter(([t]) => t > saved - 120000).map(([t, ...a]) => [t - saved, ...a]);
        s.pending = { n, k, build, before, want, wantRows: before.rows + 1, shown, stored: inStore, back, closed: closed - saved, top,
            ok: shown.kcal === want && shown.rows === before.rows + 1 && inStore.length === 1,
            events: since(events), trace: since(trace).filter(([t]) => t >= -1000).slice(0, 60) };
        s.n = n;
        window.localStorage.setItem(KEY, JSON.stringify(s));
        put({ meal: n, phase: 'judged', ok: s.pending.ok });
        await sleep(s.pending.ok ? 500 : 4000); // time for the test's picture
        window.location.reload();
    }
    run().catch((e) => { put({ meal: 0, phase: 'error', error: String(e?.message ?? e) }); });
}());
