// med-lc8d, throwaway: drives notifications.schedule through the bridge for
// ios/UITests/FlowQALatencyTests.swift. ?qa=lat-seed | lat-bench | lat-fill | lat-due | lat-ask | lat-repeat.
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

    // Run 51643895884: a re-added dose due 250 ms after the call rang 2 of 8
    // times. When does a dose in the new list ring? By `offset` (call → due),
    // list length, and whether the previous list held it too (else fresh).
    async function due() {
        await started();
        const seen = hold();
        await sleep(4000);
        document.dispatchEvent(new Event('visibilitychange'));
        for (let i = 0; i < 100 && !seen.items; i += 1) await sleep(100);
        if (!(seen.items?.length >= 60)) throw new Error(`the app's list: ${seen.items?.length} rows`);
        const full = seen.items.map((r) => ({ ...r, fireAtUnix: r.fireAtUnix + 7200 }));
        const open = seen.openTags;
        const arms = [
            ['full', 250], ['full', 700], ['full', 1500], ['full', 2500], ['full', 5000],
            ['short', 250], ['short', 700], ['fresh', 250], ['fresh', 1500],
        ];
        for (let i = 0; i < 12; i += 1) {
            for (const [list, offset] of arms) {
                const name = `${list}-${offset}`, tag = `qa:${name}-${i}`;
                const rest = list === 'short' ? full.slice(1, 3) : full.slice(1);
                const at = Date.now() / 1000 + (4000 + offset) / 1000;
                const items = [{ ...full[0], tag, fireAtUnix: at, body: `QA ${name} ${i}` }, ...rest];
                await schedule('due-setup', list === 'fresh' ? rest : items, open);
                const slack = at * 1000 - offset - Date.now();
                await sleep(Math.max(0, slack));
                await schedule(`due-${name}`, items, open);
                await sleep(Math.max(0, at * 1000 + 5000 - Date.now()));
                const read = async (op) => (await raw(op)).filter((d) => d.tag === tag);
                const rang = await read('qaDelivered'), pending = (await read('qaPending')).length;
                let later = -1;
                if (!rang.length) { await sleep(8000); later = (await read('qaDelivered')).length; }
                await note('due', { arm: name, i, due: at, slack, rang: rang.length, pending, later, tag, lateMs: rang.length ? (rang[0].at - at) * 1000 : -1 });
            }
        }
        await note('due-done');
    }

    async function ask() {
        await started();
        await note('permission', { permission: await raw('requestPermission') });
        await sleep(3000);
        await note('seed-done');
    }

    // The first ring is lost: does the page's own repeat ring? Both lists (the
    // one before the dose and the one a return to the front builds after it)
    // are the page's own, default settings; only its clock is moved to around
    // a real slot X. Changed in them: the slot's rows ring at due + k * 15 s
    // instead of X + k * 60 min, every other row far later.
    const SPACING = 15;
    async function repeat() {
        await started();
        const seen = hold();
        await sleep(4000);
        const Real = Date;
        let ahead = 0;
        window.Date = class extends Real {
            constructor(...a) { if (a.length) super(...a); else super(Real.now() + ahead); }
            static now() { return Real.now() + ahead; }
        };
        const now = () => Real.now();
        const build = async (pageMs) => { // the page's list as of pageMs
            ahead = pageMs === null ? 0 : pageMs - now();
            seen.items = null;
            document.dispatchEvent(new Event('visibilitychange'));
            for (let i = 0; i < 200 && !seen.items; i += 1) await sleep(50);
            ahead = 0;
            if (!seen.items) throw new Error('the page built no list');
            return { items: seen.items, open: seen.openTags };
        };
        const first = (r) => r.tag === `s:${r.fireAtUnix}`;
        const until = (ms) => sleep(Math.max(0, ms - now()));
        const mine = async (op, tag) => (await raw(op)).filter((d) => d.tag === tag);

        const phase = async (name, arms, { rounds, budgetMs, lostWanted }) => {
            const X = (await build(null)).items.find((r) => first(r) && r.fireAtUnix * 1000 > now() + 60000).fireAtUnix;
            const tag = `s:${X}`;
            const before = await build(X * 1000 - 5000);
            const after = await build(X * 1000 + 24 * 60000);
            const shape = ({ items, open }) => ({
                rows: items.length, firsts: items.filter(first).length, open: open?.length,
                mine: items.filter((r) => r.tag === tag).map((r) => (r.fireAtUnix - X) / 60),
            });
            await note('lists', { phase: name, tag, before: shape(before), after: shape(after) });
            const far = before.items.concat(after.items).reduce((m, r) => Math.min(m, r.fireAtUnix), Infinity);
            const map = ({ items }, due) => items.map((r) => ({
                ...r, fireAtUnix: r.tag === tag ? due + ((r.fireAtUnix - X) / 3600) * SPACING : r.fireAtUnix - far + due + 7200,
            })).sort((a, b) => a.fireAtUnix - b.fireAtUnix);
            const others = map(before, now() / 1000).filter((r) => r.tag !== tag);
            const end = now() + budgetMs;
            let lost = 0;
            for (let i = 0; i < rounds && now() < end && lost < lostWanted; i += 1) {
                for (const [arm, offset, wait] of arms) {
                    await schedule('rep-clear', others, []);
                    const due = now() / 1000 + (4000 + offset) / 1000;
                    const list = map(before, due);
                    await schedule('rep-setup', list, before.open);
                    const slack = due * 1000 - offset - now();
                    await until(due * 1000 - offset);
                    await schedule(`rep-${arm}`, list, before.open, wait);
                    await until(due * 1000 + 4000);
                    const rang = await mine('qaDelivered', tag);
                    const row = { phase: name, arm, i, due, slack, tag, first: rang.map((d) => (d.at - due) * 1000) };
                    if (rang.length) { await note('rep', row); continue; }
                    lost += 1;
                    // Every other lost round: the app comes to the front, the page rebuilds.
                    const rebuilt = lost % 2 === 0;
                    let scheduled = -1;
                    if (rebuilt) {
                        const again = await build(X * 1000 + 24 * 60000);
                        scheduled = await schedule('rep-rebuild', map(again, due), again.open);
                    }
                    const pending = (await mine('qaPending', tag)).length, readAt = now() / 1000 - due;
                    await until(due * 1000 + (2 * SPACING + 5) * 1000);
                    const all = (await mine('qaDelivered', tag)).map((d) => (d.at - due) * 1000).sort((a, b) => a - b);
                    await note('rep', { ...row, lost: true, rebuilt, scheduled, pending, readAt, all, left: (await mine('qaPending', tag)).length });
                }
            }
            await note('phase-done', { phase: name, lost });
        };
        const add = async (hours) => {
            for (const h of hours) {
                const res = await window.apiCallDirect('/api/medications', 'POST', {
                    name: `QA Medicine ${h}`, dosage: '5mg', archived: false, supplement: false,
                    schedule: JSON.stringify({ type: 'daily', times: [h] }),
                });
                if (!res?.id) throw new Error('medication not created');
            }
            await sleep(4000);
        };
        const wait = ['wait', 250, 500], real = [['real-250', 250, 0], ['real-700', 700, 0]];
        await phase('3-a-day', [wait], { rounds: 4, budgetMs: 200000, lostWanted: 4 });
        await phase('3-a-day', real, { rounds: 25, budgetMs: 420000, lostWanted: 6 });
        await add(['12:00', '14:00', '16:00', '18:00']);
        await phase('7-a-day', [wait], { rounds: 10, budgetMs: 480000, lostWanted: 10 });
        await phase('7-a-day', real, { rounds: 100, budgetMs: 960000, lostWanted: 14 });
        await note('repeat-done');
    }

    const run = { 'lat-seed': seed, 'lat-bench': bench, 'lat-fill': fillOnly, 'lat-due': due, 'lat-ask': ask, 'lat-repeat': repeat }[scene];
    (run ? run() : Promise.reject(new Error('no such probe'))).catch((e) => note('error', { error: String(e?.message ?? e) }));
}());
