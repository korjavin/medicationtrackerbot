// The page half of ios/UITests/FlowQAReplaceTests.swift (bd med-lc8d).
// ios/bundle-web.sh appends it to the QA bundle's driver.js; it does nothing
// without its own ?qa=replace-<rounds> (a name the driver does not know).
//
// A full list of 64 reminders is replaced while seven of them fall due, 250 to
// 1500 ms after the call. Each must ring exactly once. Per round, one arm of:
//   same    the page sends the same rows again (one new row shifts the rest)
//   others  every row but the due ones changed, so the replacement is long
//   edited  the due rows' text changed
//   fresh   the due rows were not in the list before
//   press   as others; Take on one that just rang (it must not come back) and
//           on one not yet due (it must never ring)
// A ring counts per (tag, instant) in the shell's willPresent (Debug op
// notifications.qaRang): the app is open for the whole run.
// The state is the aria-label of #wg-replace-probe.
(function () {
    const scene = new URLSearchParams(window.location.search).get('qa') || '';
    if (!scene.startsWith('replace-')) return;
    const rounds = Number(scene.slice('replace-'.length));
    const OFFSETS = [250, 500, 750, 1000, 1250, 1500];
    const out = { probe: scene, phase: 'boot', round: 0, arms: {} };
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    // The driver pins Date; the phone's clock is not pinned.
    const now = () => (performance.timeOrigin + performance.now()) / 1000;
    const until = (at) => sleep(Math.max(0, (at - now()) * 1000));
    const raw = (op, args = {}) => window.webkit.messageHandlers.wgNative.postMessage({ op: `notifications.${op}`, args });

    setInterval(() => {
        if (!document.body) return;
        let node = document.getElementById('wg-replace-probe');
        if (!node) {
            node = document.createElement('div');
            node.id = 'wg-replace-probe';
            node.className = 'wg-qa-hidden';
            node.setAttribute('role', 'status');
        }
        // Inside an open modal, else WebKit hides it from XCUITest (driver.js publish).
        const host = [...document.querySelectorAll('[aria-modal="true"]')].filter((el) => el.getClientRects().length).at(-1) || document.body;
        if (node.parentNode !== host) host.append(node);
        node.setAttribute('aria-label', JSON.stringify(out));
    }, 200);

    const row = (tag, fireAtUnix, body) => ({
        fireAtUnix, title: 'QA', body, url: '/?tab=today', tag, slotUnix: 1767258000, medIds: ['qa-1', 'qa-2'], actions: ['take', 'snooze'],
    });

    async function round(arm, i, far) {
        const name = `${arm}-${i}`;
        const rest = (text) => Array.from({ length: 55 }, (_, k) => row(`qa:rest-${k}`, far + k * 60, text));
        const lapse = { fireAtUnix: far + 7200, title: 'QA', body: 'QA lapse', url: '/?tab=today' };
        const list = (items) => items.sort((a, b) => a.fireAtUnix - b.fireAtUnix);
        const schedule = (items) => raw('schedule', { items: list(items), openTags: [] });

        // The set-up takes up to 4.5 s itself; nothing is due before `at` - 1 s.
        const at = now() + 9;
        const due = (text) => OFFSETS.map((ms) => row(`qa:${name}-${ms}`, at + ms / 1000, text));
        // A repeat: its first ring is over by the call, its second falls due in it.
        const again = [row(`qa:${name}-rep`, at - 1, 'QA first'), row(`qa:${name}-rep`, at + 0.6, 'QA repeat')];
        await schedule([...rest('QA rest'), lapse, ...(arm === 'fresh' ? [] : due('QA due')), ...again]);
        const spare = at - now();
        const pressed = [OFFSETS[1], OFFSETS[5]].map((ms) => `qa:${name}-${ms}`);
        await until(at - 0.3);
        const take = (tag) => raw('qaPress', { item: row(tag, 0, 'QA due'), action: 'take' });
        if (arm === 'press') await take(pressed[1]);
        await until(at);

        const others = arm === 'others' || arm === 'press' ? `QA rest ${name}` : 'QA rest';
        const call = now();
        const done = schedule([row('qa:new', far - 60, `QA new ${name}`), ...rest(others), lapse,
            ...due(arm === 'edited' ? 'QA edited' : 'QA due'), again[1]]).then((count) => ({ count, ms: Math.round((now() - call) * 1000) }));
        if (arm === 'press') {
            // Only what rang can be pressed: iOS may lose this ring, and then the
            // shell's own comes later. Taken before it, the dose rightly stays quiet.
            const rung = async () => (await raw('qaRang')).some((r) => r.tag === pressed[0]);
            while (now() < at + 6 && !(await rung())) await sleep(50);
            if (await rung()) await take(pressed[0]);
        }
        const answer = await done;
        await until(at + 7);

        const mine = (list) => list.filter((n) => n.tag.startsWith(`qa:${name}-`));
        const rang = mine(await raw('qaRang'));
        const shown = mine(await raw('qaDelivered'));
        const pending = await raw('qaPending');
        const state = out.arms[arm] ||= { asked: 0, lost: [], twice: [], wrong: [], lateMs: 0, callMs: 0 };
        state.callMs = Math.max(state.callMs, answer.ms);
        for (const want of [...due(''), ...again]) {
            const silent = arm === 'press' && want.tag === pressed[1];
            const id = `${want.tag}@${Math.round((want.fireAtUnix - at) * 1000)}`;
            const rings = rang.filter((r) => r.tag === want.tag && Math.abs(r.fireAtUnix - want.fireAtUnix) < 0.001);
            state.asked += 1;
            if (!silent && !rings.length) state.lost.push(id);
            if (rings.length > (silent ? 0 : 1)) state.twice.push(id);
            for (const r of rings) state.lateMs = Math.max(state.lateMs, Math.round((r.at - r.fireAtUnix) * 1000));
        }
        if (arm === 'press') for (const tag of pressed) if (shown.some((n) => n.tag === tag)) state.wrong.push(`${tag} is back`);
        // Every other row is pending exactly once, with its new text.
        const left = pending.filter((p) => p.tag.startsWith('qa:rest-') && p.body === others).map((p) => p.tag);
        if (left.length !== 55 || new Set(left).size !== 55 || pending.length !== 56) state.wrong.push(`${name}: ${left.length} of ${pending.length} pending`);
        if (spare < 1.5) state.wrong.push(`${name}: the set-up took too long`);
        await raw('ackActions', { ids: (await raw('actions')).map((a) => a.id) });
    }

    async function run() {
        while (document.readyState === 'loading' || !window.MedTrackerCloudReady) await sleep(20);
        await window.MedTrackerCloudReady;
        // The app's own list and drain would mix with this one's.
        Object.assign(window.LocalNotifications, { schedule: async () => 0, actions: async () => [], ackActions: async () => true });
        out.permission = await raw('requestPermission');
        await sleep(3000);
        const far = Math.floor(now()) + 86400;
        for (let i = 0; i < rounds; i += 1) {
            for (const arm of ['same', 'others', 'edited', 'fresh', 'press']) {
                out.round = `${arm}-${i}`;
                out.phase = 'running';
                await round(arm, i, far);
            }
        }
        out.phase = 'done';
    }
    run().catch((e) => { out.phase = 'error'; out.error = String(e?.message ?? e); });
}());
