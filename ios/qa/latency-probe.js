// med-lc8d, throwaway: drives notifications.schedule through the bridge for
// ios/UITests/FlowQALatencyTests.swift. ?qa=lat-seed | lat-bench | lat-fill.
// Results and phases go to the shell's timing file (notifications.qaNote).
(function () {
    const scene = new URLSearchParams(window.location.search).get('qa') || '';
    if (!scene.startsWith('lat-')) return;
    const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
    const raw = (op, args = {}) => window.webkit.messageHandlers.wgNative.postMessage({ op: 'notifications.' + op, args });
    const note = (name, more = {}) => raw('qaNote', { note: name, at: Date.now() / 1000, ...more });
    const FILL = 40;

    async function started() {
        while (document.readyState === 'loading' || !window.MedTrackerCloudReady) await sleep(20);
        await window.MedTrackerCloudReady;
    }

    async function seed() {
        await started();
        const permission = await raw('requestPermission');
        await note('permission', { permission });
        // 40 medicines, 3 times a day each, on 12 slots: ~10 per slot.
        for (let i = 0; i < 40; i += 1) {
            const times = [0, 1, 2].map((k) => `${String(7 + (i % 4) + k * 5).padStart(2, '0')}:15`);
            const res = await window.apiCallDirect('/api/medications', 'POST', {
                name: `QA Medicine ${i + 1}`, dosage: '5mg', archived: false, supplement: false,
                schedule: JSON.stringify({ type: 'daily', times }),
            });
            if (!res?.id) throw new Error('medication not created');
        }
        await sleep(6000); // the app's own debounced schedule
        await note('seed-done');
    }

    // Holds the app's own schedule and drain; returns the last list it asked for.
    const hold = () => {
        const seen = {};
        Object.assign(window.LocalNotifications, {
            schedule: async (items, openTags) => { Object.assign(seen, { items, openTags }); return items.length; },
            actions: async () => [], ackActions: async () => true,
        });
        return seen;
    };
    const schedule = (qaCase, items, openTags, qaWaitMs = 0) => raw('schedule', { items, openTags, qaCase, qaWaitMs });
    const fillTags = Array.from({ length: FILL }, (_, i) => `qa:fill-${i}`);

    // FILL delivered reminders, each with its own tag.
    async function fill() {
        const now = Date.now() / 1000;
        await schedule('fill', fillTags.map((tag, i) => ({
            fireAtUnix: now + 1.5 + i * 0.05, title: 'QA', body: `QA delivered ${i}`, url: '/?tab=today', tag,
        })), []);
        let n = 0;
        for (const end = Date.now() + 25000; Date.now() < end && n < FILL; await sleep(300)) {
            n = (await raw('qaDelivered')).filter((d) => d.tag.startsWith('qa:fill-')).length;
        }
        await sleep(1000);
        return n;
    }

    async function bench() {
        await started();
        const seen = hold();
        await sleep(4000); // a schedule already on its way lands
        document.dispatchEvent(new Event('visibilitychange'));
        for (let i = 0; i < 100 && !seen.items; i += 1) await sleep(100);
        if (!(seen.items?.length >= 60) || !Array.isArray(seen.openTags)) throw new Error(`the app's list: ${seen.items?.length} rows, openTags ${seen.openTags?.length}`);
        // The app's real rows, two hours on, so none falls due during the run.
        const full = seen.items.map((r) => ({ ...r, fireAtUnix: r.fireAtUnix + 7200 }));
        const open = seen.openTags;
        await note('list', {
            rows: full.length, openTags: open.length, tagged: full.filter((r) => r.tag).length,
            buttons: full.filter((r) => r.actions).length, bytes: JSON.stringify(full).length, sample: full[0],
        });
        const reps = async (name, n, items, tags, wait) => {
            for (let i = 0; i < n; i += 1) { await schedule(name, items, tags, wait); await sleep(150); }
            await note('case-done', { name });
        };
        await reps('a-full', 60, full, open);
        await reps('control-500', 15, full, open, 500);
        await reps('a-full-again', 20, full, open);
        await reps('e-short', 60, full.slice(0, 3), open);

        const press = async (n) => {
            let queued = 0;
            const rows = full.filter((r) => r.actions?.includes('take'));
            for (let i = 0; i < n; i += 1) {
                queued = await raw('qaPress', { item: rows[i % rows.length], action: i % 2 ? 'snooze' : 'take' });
            }
            await note('pressed', { asked: n, queued });
        };
        await press(6);
        await reps('c-queue-6', 60, full, open);
        await press(50);
        await reps('c-queue-many', 30, full, open);
        await raw('ackActions', { ids: (await raw('actions')).map((a) => a.id) });

        await note('filled', { delivered: await fill() });
        await reps('b-delivered-kept', 60, full, [...open, ...fillTags]);
        await schedule('clear', full, open);
        for (let i = 0; i < 12; i += 1) {
            await note('filled', { delivered: await fill() });
            await schedule('b-delivered-cleared', full, open);
            await sleep(500);
        }
        await note('case-done', { name: 'b-delivered-cleared' });

        // A dose due 250 ms after the page asks for a new list with that dose
        // in it. baseline: no new list; ring: no wait; lost: 500 ms wait.
        for (let i = 0; i < 8; i += 1) {
            for (const arm of ['baseline', 'ring', 'lost']) {
                const tag = `qa:${arm}-${i}`;
                const due = Date.now() / 1000 + 3;
                const items = [{ ...full[0], tag, fireAtUnix: due, body: `QA ${arm} ${i}` }, ...full.slice(1)];
                await schedule('due-setup', items, open);
                await sleep(Math.max(0, due * 1000 - 250 - Date.now()));
                if (arm !== 'baseline') await schedule(`due-${arm}`, items, open, arm === 'lost' ? 500 : 0);
                await sleep(Math.max(0, due * 1000 + 5000 - Date.now()));
                const rang = (await raw('qaDelivered')).filter((d) => d.tag === tag);
                await note('due', { arm, i, due, rang: rang.length, lateMs: rang.length ? (rang[0].at - due) * 1000 : -1 });
            }
        }
        await note('bench-done');
    }

    async function fillOnly() {
        await started();
        hold();
        await sleep(3000);
        await note('fill-done', { delivered: await fill() });
    }

    const run = { 'lat-seed': seed, 'lat-bench': bench, 'lat-fill': fillOnly }[scene];
    (run ? run() : Promise.reject(new Error('no such probe'))).catch((e) => note('error', { error: String(e?.message ?? e) }));
}());
