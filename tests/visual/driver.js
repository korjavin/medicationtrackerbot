// iOS visual QA driver (bd med-y5xx.1, docs/design/ios-visual-testing.md).
//
// Bundled ONLY by `QA=1 ios/bundle-web.sh` (served at /qa/driver.js on
// wgapp://local, loaded right after the local entry, before the app scripts); the TestFlight archive and the
// cloud never carry it (the web tier's cloud pass injects it with Playwright's
// addInitScript, setting __wgQACloud and __wgQAFiles). A classic script: on `?qa=<scene>` it seeds the golden
// vault into the empty local store, navigates to the scene with the app's own
// entry points, waits for the scene's ready selectors, and publishes
//   <div role="status" id="wg-qa-ready" aria-label="<json report>">
// which XCUITest (and the Playwright tier) wait for and read. The report is
// re-published (rev + 1) on every viewport / focus change, so a native step
// that brings up the keyboard can read the probes again.
//
// Scenes live in /qa/scenes.json (tests/visual/scenes.json), the one list both
// runners read.
(function () {
    const BOOT_MS = 20000;
    const STEP_MS = 10000;
    const QUIET_MS = 400;
    const SETTLE_CAP_MS = 5000;
    // Capture the unoccluded viewport before app scripts can focus a field.
    // WKWebView may shrink both layout and visual heights for its keyboard.
    // The cloud runner injects at document start, before the root exists.
    const viewportBaseline = { width: window.innerWidth, height: Math.max(window.innerHeight, document.documentElement?.clientHeight || 0) };

    const scene = new URLSearchParams(window.location.search).get('qa');
    const qa = { scene, done: null, probe, memo: {} };
    window.__wgQA = qa;
    if (!scene) return;
    // &clock=real (the iOS shell's -wgQACapture, add-device-from-link) keeps the
    // real clock: the page judges the slot's receivedAt (shell time) against
    // Date.now(), and a join's 10 minutes would never hold at 23:00.
    // &clock=HH:MM (a scene's "clock", run.mjs) pins that time instead of 23:00.
    const clock = new URLSearchParams(window.location.search).get('clock');
    if (clock !== 'real') pinClock(/^\d\d:\d\d$/.test(clock || '') ? clock.split(':').map(Number) : [23, 0]);
    // Document loads in this launch (the seed import reloads once): a scene
    // whose page reloads mid-scene shows loads > 1 (or > 2 right after seeding).
    let loads = 1;
    try {
        loads = Number(window.sessionStorage.getItem('wg-qa-loads') || 0) + 1;
        window.sessionStorage.setItem('wg-qa-loads', String(loads));
    } catch (_) { /* no storage: stays 1 */ }
    // The iOS shell's invite slot as this launch found it, asked before the app
    // can clear it. A link left by another scene opens its join dialog over this
    // one, but only when the 10 minutes still hold at the pinned 23:00: run()
    // fails on the link itself, at any hour (bd med-7hr6). ?invite=1 is a link
    // opened during this launch (a flow test's).
    const bridge = window.webkit?.messageHandlers?.wgNative;
    const leftInvite = bridge && !new URLSearchParams(window.location.search).has('invite')
        ? bridge.postMessage({ op: 'invite.pending', args: {} }).catch(() => null) : null;
    qa.done = run(scene).catch((e) => publish({ scene, ok: false, error: String((e && e.message) || e) }));

    // Time-dependent text ("Now 05:28", "in 3h 25m", past/future readings)
    // must not depend on when the job runs: every Date the page makes reads
    // the seed's day at 23:00 local, after all of the fixture's (shifted) entries, and
    // ticks from there so timeouts and debounces keep working. Installed at
    // document start (QA=1 loads this script right after the local entry; the
    // cloud pass injects it with addInitScript), before any app script.
    // ponytail: ticks from the pin, so a scene that lives > 60 s shows 23:01;
    // freeze outright (Playwright clock.setFixedTime style) if that shows up.
    function pinClock([hour, minute]) {
        const Real = window.Date;
        // The jsdom suite re-evaluates the driver: keep its clock, drop a clockAdvance.
        if (Real.wgQAPinned) { Real.wgQAShift = 0; return; }
        // The seed's rows sit on the day it was imported, so a run that crosses
        // midnight must stay on it (bd med-e7sq): the store's first pinned load
        // records the day. It lives in localStorage, next to the store: an app
        // relaunch keeps both, an erase or a fresh install clears both.
        let day = localDate(new Real());
        try {
            day = window.localStorage.getItem('wg-qa-day') || day;
            window.localStorage.setItem('wg-qa-day', day);
        } catch (_) { /* no storage: today */ }
        const [y, m, d] = day.split('-').map(Number);
        const pin = new Real(y, m - 1, d, hour, minute, 0).getTime();
        const t0 = window.performance.now();
        const now = () => pin + QADate.wgQAShift + Math.floor(window.performance.now() - t0);
        function QADate(...args) {
            if (!new.target) return new Real(now()).toString();
            return Reflect.construct(Real, args.length ? args : [now()], new.target);
        }
        QADate.prototype = Real.prototype;
        QADate.now = now;
        QADate.parse = Real.parse;
        QADate.UTC = Real.UTC;
        QADate.wgQAPinned = true;
        QADate.wgQAShift = 0; // a scene's clockAdvance step, this load only
        window.Date = QADate;
    }

    async function run(name) {
        const list = await getJSON('/qa/scenes.json');
        const def = (Array.isArray(list) ? list : list.scenes || []).find((s) => s.name === name);
        const nativeOnly = def && (def.nativeOnly !== undefined ? def.nativeOnly : def.name.startsWith('native-'));
        if (!def || nativeOnly) throw new Error(`no in-page scene "${name}"`);
        if (await leftInvite && !(def.args || []).includes('-wgQACapture')) throw new Error('an invite link from an earlier scene is still in the shell\'s slot');
        // checkAuth (bootstrap.js) awaits the local boot, then the first
        // switchTab sets currentTab and the same sync callback runs the deep
        // links: once currentTab is set and a task has passed, the app owns no
        // pending navigation that could override ours.
        await until(() => window.AppStore && window.AppStore.get('currentTab'), BOOT_MS, 'app boot');
        await sleep(0);
        // Never import over a real vault: the QA bundle is local mode only; the
        // cloud pass opts in for its fresh test account.
        if (!document.documentElement.classList.contains('wg-local-vault') && !window.__wgQACloud) throw new Error('not local mode');
        if (!def.allowEmpty && !(await window.CloudVault.hasUserContent())) {
            await seed(def.demo);
            return; // the import reloads the page; the next load runs the scene
        }
        // The store is seeded once per run, so a store screen after a golden
        // scene would shoot the wrong data.
        if (def.demo && !def.allowEmpty) {
            const meds = JSON.parse(await window.CloudVault.exportAll()).data.medications.items;
            if (!meds.some((m) => m.name === 'Metformin')) throw new Error('demo scene over another seed: run the store-* scenes on their own');
        }
        // A view's own load can still undo a step after the ready check passed
        // (run 39214150540: workouts-stats shot Plans with ok:true), so check
        // again once the store is quiet and redo the steps once.
        for (let attempt = 0; ; attempt++) {
            for (const step of def.steps || []) await runStep(step);
            for (const sel of def.ready || []) await until(() => firstVisible(sel), STEP_MS, `ready ${sel}`);
            await settle();
            if (!lostReady(def).length || attempt >= 1) break;
        }
        // A sheet's enter animation (opacity 0 → 1) still running when the
        // runner shoots leaves only the dim (PL6 on Android, bd med-jqrf.5).
        if (typeof document.getAnimations === 'function') {
            await Promise.race([Promise.all(document.getAnimations()
                .filter((a) => !(a.effect && a.effect.getTiming().iterations === Infinity)).map((a) => a.finished.catch(() => {}))), sleep(3000)]);
        }
        if (def.vaultAudit) {
            const vault = JSON.parse(await window.CloudVault.exportAll());
            const counts = {};
            for (const [key, value] of Object.entries(vault.data || {})) {
                if (Array.isArray(value)) counts[key] = value.length;
                else if (value && typeof value === 'object') {
                    for (const [child, rows] of Object.entries(value)) {
                        if (Array.isArray(rows)) counts[`${key}.${child}`] = rows.length;
                    }
                }
            }
            // Hash the vault without publishing synthetic API keys into the
            // accessibility tree or CI artifacts. The two backup clock fields
            // change on each export; all records and settings remain covered.
            delete vault.exported_at;
            const d = vault.data;
            if (d.protection) d.protection.last_backup_at = '<export time>';
            // A restore gives these rows new record ids (docs/vault-format.md,
            // record_id; the Android twin is content() in file-backup.mjs).
            // Every id a restore keeps is compared: doses, restocks, a tracker's
            // check days and Apple Health readings.
            const manual = (rows) => rows?.filter((r) => !(r.source === 'apple_health' && r.source_id));
            for (const rows of [manual(d.bp?.readings), manual(d.weight?.logs), d.weight?.goals, d.food?.logs,
                d.workouts?.exercise_logs, d.diary?.notes, d.trackers?.logs?.filter((l) => l.date === undefined)]) {
                for (const row of rows || []) delete row.record_id;
            }
            const canonical = (value) => {
                if (Array.isArray(value)) return value.map(canonical);
                if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
                return value;
            };
            const hash = async (value) => {
                const bytes = new TextEncoder().encode(JSON.stringify(canonical(value)));
                const digest = await window.crypto.subtle.digest('SHA-256', bytes);
                return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
            };
            // Per section too, so a mismatch names what differs (bd med-uqo5).
            const sections = {};
            for (const key of Object.keys(d)) sections[key] = await hash(d[key]);
            qa.vaultAudit = { counts, sections, vaultHash: await hash(vault) };
        }
        publish(report(def));
        watch(def);
    }

    // Seeds once, through Settings → Backup & import's own path. The store is
    // empty here, so the import's replace confirm never shows (importexport.js
    // skips it when hasUserContent() === false).
    async function seed(demo) {
        const vault = demo ? demoVault(await getJSON('/qa/demo-vault.json')) : seedVault(await getJSON('/qa/vault-v1.json'));
        // The fixture is Europe/Berlin; a different device zone would raise the
        // timezone confirm over every screenshot (bootstrap.js maybeUpdateTimezone).
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz && vault.data && vault.data.settings) vault.data.settings.timezone = tz;
        // The tz record must agree: the iOS Simulator runs in UTC, and with
        // settings in UTC but the transitions ending in Berlin the projection
        // listed no scheduled dose for today at all (today-doses had no 09:00
        // Take row on iOS, run 43532764623). A week-old move to the device
        // zone keeps it consistent; in Berlin (Playwright) nothing changes.
        const z = vault.data && vault.data.tz;
        if (tz && z && z.current && z.current !== tz) {
            const at = new Date(Date.now() - 7 * 86400000).toISOString();
            z.history = [...(z.history || []), { timezone: tz, changed_at: at }];
            z.transitions = [...(z.transitions || []), { id: 'tztransition-qa-device', old_tz: z.current, new_tz: tz, switch_at: at, steps: [], boundary: null }];
            z.current = tz;
        }
        // The first-run overlay record is not vault-managed, so it survives the import.
        await window.apiCall('/api/firstrun/complete', 'POST');
        const input = document.getElementById('importexport-import-file');
        const file = new window.File([JSON.stringify(vault)], 'qa-vault-v1.json', { type: 'application/json' });
        setFiles(input, file);
        input.dispatchEvent(new window.Event('change'));
        await window.SettingsImportExport.import();
        if (!(await window.CloudVault.hasUserContent())) throw new Error('seed import failed');
    }

    // The invented demo set (tests/visual/demo-vault.json, bd med-w6gx.42) as
    // of today: every "…Z" time is read as local wall time, so the 08:00 dose
    // is 08:00 in any device zone. withTimelineNow puts the plan's days on the
    // weekdays its sessions land on after the shift (3, 5, 7… days back).
    function demoVault(file) {
        const local = (v) => {
            if (typeof v === 'string') return /^\d{4}-\d\d-\d\dT[\d:]+Z$/.test(v) ? new Date(v.slice(0, -1)).toISOString() : v;
            if (Array.isArray(v)) return v.map(local);
            if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, local(x)]));
            return v;
        };
        return withTimelineNow(local(shiftDates(file, new Date())));
    }

    function seedVault(fixture) {
        return withTimelineNow(shiftDates(withPausedPlan(withTimeline(withHealthSources(withPileUp(withTwoDoseDay(withEuMatch(fixture)))))), new Date()));
    }

    // Saved EU register match (bd med-3u28.10, kit ER11–ER13): Lisinopril
    // carries the Rev.90 reference to one of its two register cards, so the
    // Meds list shows "Rx lisinopril · EU Lisinopril Dihydrate" (ER13), the
    // editor paints the saved chip from the record, and with EU picked the
    // chip names it and the sheet says Picked (meds-editor-eu-* scenes).
    // Visual seed only; tests/fixtures/vault-v1.json stays the vault-format pin.
    function withEuMatch(vault) {
        const med = vault && vault.data && vault.data.medications && (vault.data.medications.items || [])[0];
        if (med) {
            med.ema = {
                for_name: med.name, substances: 'Lisinopril Dihydrate', revision: 'EMA/518502/2018, Rev.90',
                data_date: '09/10/2026', sha256: 'e4f0c27b05b1d893e055038fff70886a5aadc9434c54fd5a0a93ae98cfe4ad92',
            };
        }
        return vault;
    }

    // Meds timeline day order (bd med-5y49): the golden fixture's one 09:00
    // dose a day can't show "later on top" inside a day. A second daily slot
    // at 21:00 (the fixture already holds an undone 21:00 row) gives every
    // day two doses: meds-timeline-next-early (06:00) shows "Later today"
    // folded above the card, Next today 09:00 above Pending; an unfolded
    // future day 21:00 above 09:00. The fixture's dose taken today at 15:32
    // moves to yesterday, so no clock shows a dose taken later than now.
    // Visual seed only; tests/fixtures/vault-v1.json stays the vault-format pin.
    function withTwoDoseDay(vault) {
        const meds = vault && vault.data && vault.data.medications;
        const med = meds && (meds.items || [])[0];
        if (med) med.schedule = '{"type":"daily","times":["09:00","21:00"]}';
        const back = (iso) => (iso ? new Date(Date.parse(iso) - 86400000).toISOString().replace('.000Z', 'Z') : iso);
        ((meds && meds.intakes) || []).filter((i) => i.scheduled_at === '2026-07-08T15:32:00Z').forEach((i) => {
            i.scheduled_at = back(i.scheduled_at);
            i.taken_at = back(i.taken_at);
            i.acted_at = back(i.acted_at);
        });
        return vault;
    }

    // Plans tab PL1 (bd med-jqrf.2): a paused plan, so workouts-plans shows the
    // Paused list under the current plan. Paused plans have no next slot and
    // no reminders, and its days carry no exercises or sessions, so no other
    // screen shows it. Visual seed only.
    function withPausedPlan(vault) {
        const w = vault && vault.data && vault.data.workouts;
        if (!w || !Array.isArray(w.groups) || !Array.isArray(w.variants)) return vault;
        w.groups.push({ ...w.groups[0], id: 11, name: 'Summer cut', description: '', is_rotating: true, active: false });
        ['Upper', 'Lower', 'Conditioning'].forEach((name, i) => w.variants.push({
            id: 23 + i, group_id: 11, name, rotation_order: i, description: '', created_at: '2026-06-01T08:00:00Z',
        }));
        return vault;
    }

    // Plans tab PL4 (bd med-jqrf.2): a second active plan that doesn't rotate
    // (every day at 07:30, three exercises), and the seeded plan grown to
    // seven days so its card folds after four with "All 7 days".
    function withTwoPlans(vault) {
        const w = vault.data.workouts;
        const base = w.groups.find((g) => g.id === 10);
        w.groups.push({ ...base, id: 12, name: 'Morning mobility', description: '', is_rotating: false, active: true,
            days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '07:30' });
        w.variants.push({ id: 30, group_id: 12, name: 'Morning mobility', rotation_order: 0, description: '', created_at: '2026-06-01T08:00:00Z' });
        ['Upper Mix', 'Bench Technique & Shoulders', 'Upper Back & Grip', 'Quads & Calves'].forEach((name, i) => w.variants.push({
            id: 26 + i, group_id: 10, name, rotation_order: 3 + i, description: '', created_at: '2026-06-01T08:00:00Z',
        }));
        [['Hip flexor stretch', 2, 30], ['Cat–cow', 2, 10], ['Dead hang', 3, 30]].forEach(([name, sets, reps], i) => w.exercises.push({
            id: 60 + i, variant_id: 30, exercise_name: name, target_sets: sets, target_reps_min: reps,
            target_reps_max: null, target_weight_kg: null, order_index: i, exercise_library_id: null, equipment_id: null,
        }));
        // PL2 (bd med-jqrf.3): "Quads & Calves" (id 29, day 7, never next) as on
        // the kit page: a description, three exercises, done six days ago in
        // 47 min with per-set logs, so its day page shows every target and
        // "last". Stamped from the (pinned) clock: the fixture is already shifted.
        // The sun hides while a session runs: finish WN6's unfinished one here.
        w.sessions.filter((s) => s.status === 'in_progress').forEach((s) => {
            s.status = 'completed';
            s.completed_at = new Date(Date.parse(s.started_at) + 30 * 60000).toISOString();
        });
        const quads = w.variants.find((v) => v.id === 29);
        quads.description = 'Quad-focused leg day with strength emphasis, plus calves.';
        const lifts = [['Back squat', 4, 5, 100, 97.5], ['Leg press', 3, 10, 160, 150], ['Standing calf raise', 4, 12, 60, 60]];
        lifts.forEach(([name, sets, reps, kg], i) => w.exercises.push({
            id: 63 + i, variant_id: 29, exercise_name: name, target_sets: sets, target_reps_min: reps,
            target_reps_max: null, target_weight_kg: kg, order_index: i, exercise_library_id: null, equipment_id: null,
        }));
        const at = new Date();
        at.setDate(at.getDate() - 6);
        at.setHours(18, 4, 0, 0);
        w.sessions.push({
            id: 70, user_id: 1, group_id: 10, variant_id: 29,
            scheduled_date: new Date(at.getFullYear(), at.getMonth(), at.getDate()).toISOString(), scheduled_time: '18:00',
            status: 'completed', started_at: at.toISOString(), completed_at: new Date(at.getTime() + 47 * 60000).toISOString(),
            snoozed_until: null, snooze_count: 0, notification_message_id: null, notes: '',
        });
        lifts.forEach(([name, sets, reps, , last], i) => w.exercise_logs.push({
            session_id: 70, exercise_id: 63 + i, exercise_name: name, sets_completed: sets, reps_completed: reps,
            weight_kg: last, status: 'completed', notes: '', logged_at: new Date(at.getTime() + (10 + i * 12) * 60000).toISOString(),
            source: 'schedule', sets: Array.from({ length: sets }, () => ({ weight_kg: last, reps })),
        }));
        return vault;
    }

    // MT4 · pile-up (bd med-ry7b.4): the golden fixture has one dose a day,
    // so no History day ever lists 2+ pending doses and the bulk pair never
    // shows. Add a pending 09:00 to the day of the fixture's undone 19:00
    // (two days back once shifted): that day lists 2 pending under
    // "Mark all taken / Skip all" (meds-timeline-bulk-undo). Visual seed only;
    // tests/fixtures/vault-v1.json stays the vault-format pin.
    function withPileUp(vault) {
        const meds = vault && vault.data && vault.data.medications;
        if (meds && Array.isArray(meds.intakes)) {
            meds.intakes.push({
                medication_id: 1, scheduled_at: '2026-07-06T07:00:00Z', taken_at: null,
                status: 'PENDING', snoozed_until: null, source: 'schedule', tz: 'Europe/Berlin',
            });
        }
        return vault;
    }

    // HS1–HS4 source labels (bd med-w6gx.32): mark one BP reading and one
    // weight log as Health imports and the one sleep night as Mi Band, so
    // health-bp / weight / health-vitals show the labels. Only `source` is
    // added (no source_id), so ids, values, dates and trends stay as they were.
    // Visual seed only; tests/fixtures/vault-v1.json stays the vault-format pin.
    function withHealthSources(vault) {
        const d = (vault && vault.data) || {};
        const mark = (list, i, source) => { if (Array.isArray(list) && list[i]) list[i].source = source; };
        mark(d.bp && d.bp.readings, 1, 'apple_health');
        mark(d.weight && d.weight.logs, 1, 'apple_health');
        mark(d.vitals && d.vitals.sleep, 0, 'miband');
        return vault;
    }

    // Train → Timeline (bd med-soo0.4, kit WN2): the golden fixture has one
    // session, so the Timeline would show a single week. Add an off-plan
    // Telegram-style "Morning run", a skipped plan day and six older weekly
    // sessions, all older than the fixture's session 50 (the row the
    // workout-session-* scenes open first), so the shots carry several
    // weeks, an Off plan row, a dashed dot and "Show 4 earlier weeks".
    // Visual seed only; tests/fixtures/vault-v1.json stays the vault-format pin.
    function withTimeline(vault) {
        const w = vault && vault.data && vault.data.workouts;
        if (!w || !Array.isArray(w.sessions)) return vault;
        const session = (id, day, extra) => ({
            id, user_id: 1, group_id: 10, variant_id: 20, scheduled_date: `${day}T00:00:00+02:00`,
            scheduled_time: '18:00', status: 'completed', started_at: `${day}T16:04:00Z`,
            completed_at: `${day}T16:56:00Z`, snoozed_until: null, snooze_count: 0,
            notification_message_id: null, notes: '', ...extra,
        });
        w.sessions.push(
            session(51, '2026-07-05', { group_id: -1, variant_id: -1, started_at: '2026-07-05T06:10:00Z',
                completed_at: '2026-07-05T06:44:00Z', notes: 'Morning run', scheduled_time: '08:10' }),
            // A Finish that never landed: Unfinished chip + Finish (WN6).
            session(59, '2026-07-04', { group_id: -1, variant_id: -1, status: 'in_progress', started_at: '2026-07-04T08:15:00Z',
                completed_at: null, scheduled_time: '10:15' }),
            session(52, '2026-07-03', { variant_id: 21, status: 'skipped', started_at: null, completed_at: null }),
            session(53, '2026-06-30', { variant_id: 21 }),
            session(54, '2026-06-24'),
            session(55, '2026-06-17', { variant_id: 21 }),
            session(56, '2026-06-10'),
            session(57, '2026-06-03', { variant_id: 21 }),
            session(58, '2026-05-27'),
        );
        // The WN7 "Other plan day" sheet (med-soo0.3): a third, never-done
        // day with a long name, so the shot shows a wrapped row and "never".
        // Pull (the day the card opens on, WN1) gets real exercises, so the
        // card reads "3 exercises · Pull-up, …", not "0 exercises".
        if (Array.isArray(w.variants) && Array.isArray(w.exercises)) {
            w.variants.push({ id: 22, group_id: 10, name: 'Glutes, Hamstrings & Core Stability with Single-Leg Balance Work and a Loaded Carry Finisher', rotation_order: 2,
                description: '', created_at: '2026-06-01T08:00:00Z' });
            const exercise = (id, variant_id, exercise_name, order_index) => ({
                id, variant_id, exercise_name, target_sets: 3, target_reps_min: 8,
                target_reps_max: 12, target_weight_kg: null, order_index, exercise_library_id: null, equipment_id: null,
            });
            ['Hip thrust', 'Romanian deadlift'].forEach((name, i) => w.exercises.push(exercise(31 + i, 22, name, i)));
            ['Pull-up', 'Lat pulldown', 'Face pull'].forEach((name, i) => w.exercises.push(exercise(33 + i, 21, name, i)));
        }
        if (Array.isArray(w.exercise_logs)) {
            [53, 54].forEach((id, i) => w.exercise_logs.push({
                session_id: id, exercise_id: 30, exercise_name: 'Bench Press', sets_completed: 3,
                reps_completed: 10, weight_kg: 55 + i * 2.5, status: 'completed', notes: '',
                logged_at: `${id === 53 ? '2026-06-30' : '2026-06-24'}T16:50:00Z`, source: 'schedule',
            }));
            ['Goblet squat', 'Plank'].forEach((name, i) => w.exercise_logs.push({
                session_id: 59, exercise_id: 0, exercise_name: name, sets_completed: 3,
                reps_completed: i ? 1 : 10, weight_kg: i ? 0 : 16, status: 'completed', notes: '',
                logged_at: `2026-07-04T08:${30 + i * 10}:00Z`, source: 'schedule',
            }));
        }
        return vault;
    }

    // Stamped from the (pinned) clock after the shift. The plan trains today,
    // in two days and in four (the fixture's Mon/Wed/Fri only holds on those
    // days), so the Up next card opens on "Today" (WN1) whatever day the run
    // is. A band walk four days back: band rows key on epoch ms, which
    // shiftDates leaves alone (the fixture's own run is a year old, past
    // listMiBand's 90 days).
    function withTimelineNow(vault) {
        const w = vault && vault.data && vault.data.workouts;
        const day = new Date().getDay();
        if (w && Array.isArray(w.groups)) {
            w.groups.forEach((g) => { g.days_of_week = JSON.stringify([day, (day + 2) % 7, (day + 4) % 7].sort()); });
        }
        if (!w || !Array.isArray(w.miband)) return vault;
        const start = Math.floor((Date.now() - 4 * 86400000) / 60000) * 60000;
        w.miband.push({
            activity_type: 6, activity_name: 'walking', source_start_ms: start, source_end_ms: start + 3900000,
            tz_offset: -new Date().getTimezoneOffset() * 60, duration_sec: 3900, distance_m: 5400, steps: 7100,
            calories: 260, heart_rate_avg: 104, spo2_avg: 97, pause_ms: 0, source: 'device', gps: [],
        });
        return vault;
    }

    function setFiles(input, file) {
        try {
            const dt = new window.DataTransfer();
            dt.items.add(file);
            input.files = dt.files;
        } catch (_) { /* no DataTransfer (jsdom): fall through */ }
        if (!input.files || input.files.length !== 1) {
            Object.defineProperty(input, 'files', { configurable: true, value: [file] });
        }
    }

    // Moves every ISO date (a whole string: "YYYY-MM-DD" or "YYYY-MM-DDT…") by
    // whole days so exported_at lands on today: Today / Food / charts show the
    // fixture's data, and times of day and zone suffixes stay as written.
    function shiftDates(vault, now) {
        const ISO = /^(\d{4})-(\d{2})-(\d{2})(?=$|T)/;
        const m = ISO.exec(vault.exported_at || '');
        if (!m) return vault;
        const day = (y, mo, d) => Date.UTC(y, mo, d) / 86400000;
        const days = day(now.getFullYear(), now.getMonth(), now.getDate()) - day(+m[1], m[2] - 1, +m[3]);
        const shift = (s) => {
            const x = ISO.exec(s);
            if (!x) return s;
            return new Date(Date.UTC(+x[1], x[2] - 1, +x[3] + days)).toISOString().slice(0, 10) + s.slice(10);
        };
        const walk = (v) => {
            if (typeof v === 'string') return shift(v);
            if (Array.isArray(v)) return v.map(walk);
            if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
            return v;
        };
        return walk(vault);
    }

    // The app's own drain (notification-actions.js) over a stub shell queue of
    // these presses; the stub mirrors the shell impl's actions() /
    // ackActions(ids) (web/static/js/native/local-notifications.js :77-78).
    // A drain called while the app runs its own (a slow boot's) joins that one
    // and never reads the stub (run 51809664560): drain again once it has ended.
    // Still not read: say so here, not as a timeout of what the presses show.
    async function drainPresses(presses) {
        let queue = presses;
        let read = false;
        const stub = {
            actions: async () => { read = true; return queue; },
            ackActions: async (ids) => { queue = queue.filter((a) => !ids.includes(a.id)); },
        };
        const [{ drainNotificationActions }, sync] = await Promise.all([import('/js/notification-actions.js'), import('/js/sync.js')]);
        const local = document.documentElement.classList.contains('wg-local-vault');
        const ctx = window.MedTrackerCloud && window.MedTrackerCloud.ctx;
        for (let i = 0; i < 3 && !read; i++) {
            await drainNotificationActions(ctx, { local: stub, relay: false, records: local ? sync.localRecordsPort() : sync.recordsPort(ctx) });
        }
        if (!read) throw new Error('the scene\'s queued presses were not read: each of its drains joined one the app was already running');
    }

    async function runStep(step) {
        if (step.tab) {
            window.switchTab(step.tab);
            // The view's own load restores its last sub-tab; a click before it
            // lands is undone (workouts-stats shot showed Plans).
            await settle();
        } else if (step.click) {
            // optional: tap it if it shows within 3 s (a sheet only some
            // devices open, e.g. the notification ask after a dose write).
            // reveal: tap that element whenever it shows while waiting, e.g. a
            // fold a later render puts back (the plans list paints its cache,
            // then re-renders folded from the fresh read; med-zbka).
            try {
                await until(() => {
                    const el = firstVisible(step.click);
                    if (!el && step.reveal) { const r = firstVisible(step.reveal); if (r) r.click(); }
                    return el;
                }, step.optional ? 3000 : STEP_MS, `click ${step.click}`);
            } catch (e) {
                if (step.optional) return;
                throw e;
            }
            const target = firstVisible(step.click);
            // No scene confirms a destructive dialog, so this one is not the
            // scene's own, e.g. "Join and erase" of a leftover invite link
            // (bd med-7hr6).
            if (target.matches('.mt-confirm-modal__confirm:is(.wg-btn--danger, .wg-btn--danger-ghost)')) {
                throw new Error(`click ${step.click}: refused the destructive "${target.textContent.trim()}"`);
            }
            target.click();
        } else if (step.api) {
            // Writes through the app's own API, e.g. PATCH /api/settings/body.
            // The write stays in the store for later scenes.
            await window.apiCall(step.api.path, step.api.method || 'GET', step.api.body);
        } else if (step.pausePlans) {
            // PL5 paused (bd med-jqrf.5): Active off on every plan, through the
            // editor's own update. The write stays; twoPlans replaces the store after.
            for (const g of await window.apiCall('/api/workout/groups', 'GET')) {
                if (g.active) await window.apiCall(`/api/workout/groups/update?id=${g.id}`, 'PUT', { ...g, active: false });
            }
        } else if (step.emptyWorkout) {
            // Ad hoc resumes today's running session, which earlier scenes
            // may have populated. Finish those fixtures through the real API
            // before History's Ad hoc action opens a new, empty session.
            const finished = new Set();
            for (;;) {
                const next = await window.apiCall('/api/workout/sessions/next');
                const session = next && next.session;
                if (!session || session.status !== 'in_progress') break;
                if (finished.has(session.id)) throw new Error('emptyWorkout: running session did not finish');
                await window.apiCall(`/api/workout/sessions/status?id=${session.id}`, 'PUT', { status: 'completed' });
                finished.add(session.id);
            }
        } else if (step.dropScratchWorkouts) {
            // The weightCheck / exerciseIdentity scenes log ~60 ad-hoc
            // sessions today; the Timeline's week head then read "63
            // workouts". Delete today's finished off-plan sessions, so the
            // Up next shots (WN1…) show the seeded weeks. The fixture has
            // none today, so a rerun deletes nothing.
            const today = new Date();
            const ymd = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
            const rows = await window.apiCall('/api/workout/sessions?limit=500') || [];
            for (const { session: s } of rows) {
                if (s && s.group_id === -1 && s.status === 'completed' && String(s.scheduled_date).slice(0, 10) === ymd) {
                    await window.apiCall(`/api/workout/sessions/delete?id=${s.id}`, 'DELETE');
                }
            }
        } else if (step.keepToasts) {
            const sm = window.SyncManager;
            const show = sm.showToast.bind(sm);
            sm.showToast = (m, t, o) => show(m, t, { ...o, duration: 0 });
        } else if (step.clockAdvance) {
            // Moves this load's pinned clock on by that many minutes: every
            // load reads 23:00, so a session started in an earlier scene would
            // read "In progress · 0 min" (WN5).
            if (window.Date.wgQAPinned) window.Date.wgQAShift = step.clockAdvance * 60000;
        } else if (step.weightCheck) {
            // Kit WS1–WS3 (bd med-l5yr.5): completed sessions of one exercise
            // at the `earlier` weights (three sets each), then one holding
            // `sets`, opened the way a History row opens it. The writes stay.
            const wc = step.weightCheck;
            const logSession = async (kgs) => {
                const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: s.id, exercise_id: 999, exercise_name: wc.name, source: 'library', status: 'completed',
                    sets: kgs.map((weight_kg) => ({ weight_kg, reps: 8 })),
                });
                await window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' });
                return s.id;
            };
            for (const kg of wc.earlier || []) await logSession([kg, kg, kg]);
            await window.showWorkoutSessionModal(await logSession(wc.sets));
        } else if (step.swipeSession) {
            // A running session of three exercises for the swipe checks (bd
            // med-gvp5): 3, 11 (taller than a phone) and 2 done sets, each
            // with one pending row, opened on the first. qa.memo.strip records
            // what a person would see while the strip moves. "timer": the page
            // of an engine without scrollend, before the session opens: no
            // event, and 'onscrollend' in window (what the app asks) is false.
            if (step.swipeSession === 'timer') hideScrollend();
            // As coreLocalSetup: the notification ask opened over the session (run 51304215365).
            window.localStorage.setItem('wg.notifyPermission.asked', '1');
            const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
            for (const [i, [name, sets]] of [['Swipe one', 3], ['Swipe two', 11], ['Swipe three', 2]].entries()) {
                await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                    session_id: s.id, exercise_id: 9001 + i, exercise_name: name, source: 'library', status: 'completed',
                    sets: Array.from({ length: sets }, () => ({ weight_kg: 20 + i, reps: 8 })),
                });
            }
            await window.showWorkoutSessionModal(s.id);
            [0, 1, 2].forEach((i) => window.addLocalSet(i));
            traceStrip();
        } else if (step.swipeFood) {
            // Fifteen days of food for the day swipe (bd med-v7g8): 100 + N kcal a
            // row N days ago, 25 rows in five meals yesterday (taller than a
            // phone), 3 on the others; one row 16 days ago, none the days beside it.
            // "timer": as in swipeSession.
            // "entries": also foodGate.
            if (step.swipeFood.endsWith('timer')) hideScrollend();
            window.localStorage.setItem('wg.notifyPermission.asked', '1');
            for (const n of [...Array(15).keys(), 16]) {
                const at = new Date();
                at.setDate(at.getDate() - n);
                at.setHours(0, 5, 0, 0);
                const have = await window.apiCall(`/api/food/log?date=${localDate(at)}`, 'GET') || [];
                for (const log of have.flatMap((g) => g.logs || [])) await window.apiCall(`/api/food/log/${log.id}`, 'DELETE');
                for (let k = 1; k <= ({ 1: 25, 16: 1 }[n] || 3); k++) {
                    if (n) at.setHours(7 + 3 * Math.floor((k - 1) / 5));
                    await window.apiCall('/api/food/log', 'POST', {
                        name: 'Swipe food', weight: 100, calories: 100 + n, carbs: 10, protein: 5, fat: 2, eaten_at: at.toISOString(),
                    });
                }
            }
            await window.DataStore.invalidateTags(['food']);
            await window.loadFoodLogs();
            await traceFood();
            if (step.swipeFood.startsWith('entries')) await foodGate(qa.memo.food);
        } else if (step.exerciseIdentity) {
            // Kit EI1–EI6 (bd med-l5yr.4): library rows with other names and
            // history-only names, then the Edit sheet on `edit`. Seeded once
            // per store (the first EI scene); later scenes reuse it.
            const has = async () => (await window.apiCall('/api/workout/exercise-library') || [])
                .some((r) => r.name === 'Kettlebell Swings');
            if (!(await has())) {
                const logAs = async (name) => {
                    const s = (await window.apiCall('/api/workout/sessions/adhoc', 'POST')).session;
                    await window.apiCall('/api/workout/sessions/logs/create', 'POST', {
                        session_id: s.id, exercise_id: 999, exercise_name: name, source: 'library', status: 'completed',
                        sets: [{ weight_kg: 16, reps: 10 }],
                    });
                    await window.apiCall(`/api/workout/sessions/status?id=${s.id}`, 'PUT', { status: 'completed' });
                };
                // Logged before the rows exist, so each stays under its own spelling.
                const logs = { 'Kettlebell Swings': 3, Swings: 9, 'KB Swings': 4, 'Kettlebell Rows': 5, 'cable pulldown': 7,
                    'Horizontal Row': 4, 'Hammer Curls': 6, 'Lateral Raises': 11, 'Dumbbell Lateral Raise': 8 };
                for (const [name, n] of Object.entries(logs)) for (let i = 0; i < n; i++) await logAs(name);
                const create = (name, body_part) => window.apiCall('/api/workout/exercise-library/create', 'POST', { name, body_part });
                const ks = await create('Kettlebell Swings', 'upper legs');
                await window.apiCall(`/api/workout/exercise-library/update?id=${ks.id}`, 'PUT',
                    { name: 'Kettlebell Swings', body_part: 'upper legs', aliases: ['Swings', 'KB Swings'] });
                await create('Hammer Curls', 'upper arms');
                await create('Lateral Raises', 'shoulders');
                await create('Dumbbell Lateral Raise', 'shoulders');
            }
            const rows = await window.apiCall('/api/workout/exercise-library') || [];
            const row = rows.find((r) => r.name === step.exerciseIdentity.edit);
            if (!row) throw new Error(`exerciseIdentity: no library row ${step.exerciseIdentity.edit}`);
            await window.WorkoutLibrary.openEdit(row.id);
        } else if (step.takePending) {
            // Takes every pending dose (the timeline focus card's own read, bd
            // med-ry7b) so the card shows TL3 · all done. The write stays.
            const rows = await window.apiCall(`/api/doses?status=due,snoozed&to=${new Date().toISOString()}`);
            const occIds = (Array.isArray(rows) ? rows : []).map((r) => r.occId);
            if (occIds.length) await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: occIds });
        } else if (step.snoozePending) {
            // Snoozes the newest pending dose for that many minutes, so Today's
            // Next up shows it "Snoozed until HH:MM" (bd med-ry7b.7). The write
            // stays until a later takePending.
            const rows = await window.apiCall(`/api/doses?status=due&to=${new Date().toISOString()}`);
            const last = (Array.isArray(rows) ? rows : []).slice(-1)[0];
            if (!last) throw new Error('snoozePending: no pending dose');
            await window.apiCall('/api/doses/act', 'POST', { action: 'snooze', occ_ids: [last.occId], minutes: step.snoozePending });
        } else if (step.fill) {
            // Types into an input the way a user does (fires `input`).
            await until(() => firstVisible(step.fill), STEP_MS, `fill ${step.fill}`);
            const el = firstVisible(step.fill);
            el.value = step.value;
            el.dispatchEvent(new window.Event('input', { bubbles: true }));
            // `change: true` also leaves the field (the blur-time checks).
            if (step.change) el.dispatchEvent(new window.Event('change', { bubbles: true }));
        } else if (step.aiReview) {
            // The AI review (kit FC2, med-5jq.9) without a provider on CI:
            // answer the dry-run parse with step.aiReview's items and Estimate.
            const items = step.aiReview;
            window.CloudFoodAI = Object.assign({}, window.CloudFoodAI, {
                parseMealFromDescription: async () => ({ status: 'parsed', items: items.map((it) => ({ ...it })) }),
            });
            window.showAddFoodModal({ view: 'describe' });
            document.getElementById('food-add-describe-text').value = 'breakfast';
            document.getElementById('food-add-primary-btn').click();
        } else if (step.scanReview) {
            // The workout sheet scan's review without a camera or a provider on
            // CI: "Scan a filled sheet" picks a blank file and the parse answers
            // step.scanReview ({ sets, skipped }, the shape
            // web/domain/workoutsheet.js convertParsedSheet returns).
            window.MediaCapture.pickPhoto = async () => new File(['qa'], 'sheet.jpg', { type: 'image/jpeg' });
            window.CloudWorkoutSheetAI = Object.assign({}, window.CloudWorkoutSheetAI, {
                parseSheetFromPhoto: async () => step.scanReview,
            });
        } else if (step.photoTrace) {
            // The photo the Add sheet's review got (bd med-w6gx.33), without a
            // provider on CI: the parse records the File into flow.memo.photo
            // and never answers, so the review stays in its analysing state.
            window.CloudFoodAI = Object.assign({}, window.CloudFoodAI, {
                parseMealFromPhoto: async (file) => {
                    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
                    // exif: photo.js' DateTimeOriginal read, what eaten_at comes from.
                    const exif = typeof window.readFoodPhotoExifDate === 'function' ? await window.readFoodPhotoExifDate(file) : null;
                    qa.memo.photo = { name: file.name, type: file.type, size: file.size, jpeg: head[0] === 0xFF && head[1] === 0xD8,
                        exif: exif ? exif.toISOString() : null };
                    if (qa.report?.flow) publish({ ...qa.report, flow: { ...qa.report.flow, memo: qa.memo } });
                    return new Promise(() => {});
                },
            });
        } else if (step.scanStaple) {
            // FC1 (med-5jq.7) without a food DB on CI: the scanned barcode's
            // remote row and the matching food of the user's are step.scanStaple's.
            const { scanned, mine } = step.scanStaple;
            window.CloudFoodSearch = Object.assign({}, window.CloudFoodSearch, {
                remoteConfigured: async () => true,
                search: async (q, o) => (o && o.remote ? [{ ...scanned }] : []),
                stapleOffer: async () => ({ ...mine }),
            });
            window.showAddFoodModal();
            await window.FoodLog.addSheet.onScan(scanned.barcode, scanned.barcode);
        } else if (step.foodSearch) {
            // Food portions PS1–PS6 (med-8npm.2) without a food DB on CI: the
            // seeded foods come from the real food.search (portions included);
            // step.foodSearch.hits stand in for the food DB's rows, each with
            // the portions food.search gives that row (foodportion.js portionsFor).
            const { q, hits = [] } = step.foodSearch;
            const real = window.CloudFoodSearch.search;
            window.CloudFoodSearch = Object.assign({}, window.CloudFoodSearch, {
                remoteConfigured: async () => true,
                search: async (query, o) => [...(await real(query, { remote: false })), ...(o && o.remote ? hits.map((h) => ({ ...h })) : [])],
            });
            window.showAddFoodModal();
            document.getElementById('food-add-search').value = q;
            await window.FoodLog.addSheet.runSearch(q, true);
        } else if (step.tag) {
            // A DOM id for a native `tap` (XCUITest finds web elements by id)
            // on an element the app renders without one.
            await until(() => firstVisible(step.tag), STEP_MS, `tag ${step.tag}`);
            // WKWebView does not expose DOM ids to XCUITest, so the id is the
            // accessible name too (the tap step matches either).
            // An element that already has an id keeps it (app code reads it).
            const el = firstVisible(step.tag);
            if (!el.id) el.id = step.id;
            el.setAttribute('aria-label', step.id);
        } else if (step.holdUndo) {
            // A row delete's Undo window (deleteWithUndo, 6.5 s) outlives a slow
            // native tap: this load's deletes wait 10 min, so the scene can tap
            // Undo and later scenes keep the seeded rows (med-l578).
            const orig = window.deleteWithUndo;
            window.deleteWithUndo = (o) => orig({ ...o, duration: 600000 });
        } else if (step.consent) {
            // The trial consent sheet has no tap path on CI (no App Attest on
            // the Simulator, no trial keys in the cloud tier): open it directly.
            // The promise stays pending; the shot is taken with the sheet up.
            window.TrialConsent.request(step.consent);
        } else if (step.firstrun) {
            // The W1 picker over the seeded vault (bd med-ta2n.1): the seed
            // completed first run, so open the overlay the way Settings →
            // "Re-run onboarding" does. Nothing is written until a tap.
            // firstrun: "trial" opens W2 (bd med-ta2n.2) the way a resumed
            // session does, skipping W1's gate.
            // In an app shell, boot's own mount runs once the pending invite is
            // answered (auth-bootstrap.js mountFirstRun) and, first run being
            // done, takes an open overlay down: let it go first (bd med-7hr6).
            // Memoized, so this is the same promise; null on the web.
            await window.InviteSheet?.boot?.();
            window.WGFirstRun.state.clear();
            if (step.firstrun === 'trial') window.WGFirstRun.state.setStep('trial');
            // firstrun: "invite" answers a placeholder shell base first, so the
            // W1 footnote's "Want it on every device? Get an invite" (IM1,
            // med-er5x) shows in local mode; the link is never followed.
            if (step.firstrun === 'invite') {
                window.Attest = {
                    isSupported: () => true,
                    status: async () => ({ supported: false, base: 'app.example.com', attested: false }),
                };
            }
            window.WGFirstRun.mount({ needs_first_run: true });
        } else if (step.invite) {
            // The F1 "Have an invite?" sheet (bd med-ta2n.6). Its W1 footer
            // button shows only in a v3 shell's local mode, which the cloud and
            // Playwright passes are not: open it the way that button does.
            document.dispatchEvent(new CustomEvent('wg:invite-open'));
        } else if (step.offer) {
            // The P3 route for a claim URL (bd med-ta2n.7): local mode with the
            // seeded records → "Turn on sync?"; account mode → "Switch account?".
            // Nothing leaves until a tap.
            window.InviteSheet.offer(step.offer);
        } else if (step.measureOffer) {
            // Kit RO1/RO2 (med-inf4.9): the reminder offer as a fresh account
            // sees it (no pref: the domain's default hour). The seed has both
            // prefs, so the real Features switch never offers here; the gate
            // is pinned by cloud.shim-contract.settings. Never awaited: the
            // dialog resolves on a tap, and nothing is written.
            window.askReminderHour(step.measureOffer, {}, true);
        } else if (step.reminderHint) {
            // Kit RD3 (bd med-mt0l): the take sheet as a reminder tap opens it
            // (the deeplink's ids + slot), with the one-time lock-screen hint
            // re-armed for this QA device and its fixture preference Generic.
            try { window.localStorage.removeItem('wg.reminderDetailHint.shown'); } catch (_) { /* hint just won't show */ }
            const pref = await window.apiCall('/api/settings/reminder-delivery');
            if ((pref?.lockscreen || pref?.verbosity) !== 'generic') {
                // A UI write can offer notification permission. Keep an
                // already-Generic fixture untouched; otherwise finish that
                // real setup prompt before opening the reminder's take sheet.
                await window.apiCall('/api/settings/reminder-delivery', 'PUT', { verbosity: 'generic' });
                await runStep({ click: '[data-notify-choice="not-now"]', optional: true });
            }
            const rows = await window.apiCall(`/api/doses?status=due,snoozed&to=${new Date().toISOString()}`);
            const row = (Array.isArray(rows) ? rows : []).sort((a, b) => Date.parse(b.plannedAt) - Date.parse(a.plannedAt))[0];
            if (!row) throw new Error('reminderHint: no projected due dose in the seed');
            qa.reminderSlot = { occId: row.occId, medId: row.medId, plannedAt: row.plannedAt };
            window.handlePushAction('medication_confirm', new URLSearchParams({ ids: String(row.medId), scheduled: row.plannedAt }));
        } else if (step.staleReminder) {
            // A dose reminder gone stale before its tap (bd med-wi09.6): "taken"
            // takes the dose in-app first; "moved" points the reminder a minute
            // off the dose, as a schedule edit leaves it. The url is the app's
            // own (reminderDeeplink), which the shell keeps unchanged
            // (ios/App/ReminderPath.swift). Its toasts stay up for the shot.
            const rows = await window.apiCall(`/api/doses?status=due,snoozed&to=${new Date().toISOString()}`);
            // The latest one: the timeline's focus card, so the shot shows it.
            const row = (Array.isArray(rows) ? rows : []).sort((a, b) => Date.parse(b.plannedAt) - Date.parse(a.plannedAt))[0];
            if (!row) throw new Error('staleReminder: no due dose in the seed');
            if (step.staleReminder === 'taken') {
                // The take's own reschedule (2 s debounce) replaces every pending
                // notification: let it land before ours (local-policy.js fires
                // this after every device schedule attempt).
                const rescheduled = new Promise((ok) => document.addEventListener('wg:local-reminders-scheduled', ok, { once: true }));
                await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [row.occId] });
                await Promise.race([rescheduled, sleep(STEP_MS)]);
            }
            const slotUnix = Date.parse(row.plannedAt) / 1000 + (step.staleReminder === 'moved' ? 60 : 0);
            const { reminderDeeplink } = await import('/js/reminder-deeplink.js');
            const url = reminderDeeplink({ kind: 'medication', medicationIds: [row.medId], fireAtUnix: slotUnix, slotUnix });
            const sm = window.SyncManager;
            const show = sm.showToast.bind(sm);
            sm.showToast = (m, t, o) => show(m, t, { ...o, duration: 0 });
            // A real notification for the native `notification` step to tap,
            // on the real clock (the page's is pinned), 15 s out: past the
            // ready wait and the permission alert. Resolves how many the shell
            // scheduled (Playwright's stub bridge: 0).
            const ln = window.LocalNotifications;
            const realNow = () => Math.floor((window.performance.timeOrigin + window.performance.now()) / 1000);
            let fireAtUnix = 0;
            const schedule = () => {
                if (!fireAtUnix) fireAtUnix = realNow() + 15;
                if (realNow() >= fireAtUnix) return Promise.resolve(0);
                return ln.schedule([{ fireAtUnix, title: 'Med Tracker', body: 'QA stale reminder', url }]);
            };
            // Every app schedule is replace-all (e.g. its re-run once the
            // permission is granted, reminders.js askPermissionIfNeeded): add
            // ours back after each one until it fires.
            document.addEventListener('wg:local-reminders-scheduled', () => { if (fireAtUnix) schedule(); });
            let scheduled = 0;
            if (ln && ln.isSupported()) {
                // Not granted yet: iOS shows its alert (the native
                // allowNotifications step answers it), so this is not awaited.
                if (await ln.permission() !== 'granted') {
                    ln.requestPermission().then(schedule);
                    scheduled = 1;
                } else {
                    scheduled = await schedule();
                }
            }
            if (!scheduled) {
                // No shell that delivers (Playwright): what Shell.openReminder runs on a tap.
                window.history.replaceState({}, '', url);
                window.handleDeepLinks();
                await until(() => firstVisible('.wg-toast, .wg-timeline__stale, #med-confirm-modal'), STEP_MS, 'reminder landing');
            }
        } else if (step.doseReminder) {
            // The app's own next dose reminder (its text, slot and Take /
            // Snooze buttons), fired 15 s from now on the real clock for the
            // native openNotification step. The app's schedules are
            // replace-all, so each one becomes that single row until it fires.
            const ln = window.LocalNotifications;
            if (!ln || !ln.isSupported()) throw new Error('doseReminder: no shell that schedules');
            const realNow = () => Math.floor((window.performance.timeOrigin + window.performance.now()) / 1000);
            const send = ln.schedule;
            let fireAtUnix = 0;
            ln.schedule = async (items, openTags) => {
                const dose = items.find((i) => (i.actions || []).includes('take'));
                if (!dose || await ln.permission() !== 'granted') return 0;
                if (!fireAtUnix) fireAtUnix = realNow() + 15;
                return realNow() < fireAtUnix ? send([{ ...dose, fireAtUnix }], openTags) : 0;
            };
            // Not awaited: the native allowNotifications step answers iOS's alert.
            ln.requestPermission().then(() => document.dispatchEvent(new window.CustomEvent('wg:local-reminders-reschedule')));
        } else if (step.notificationTake) {
            // Kit RT1 / RT2 (bd med-inf4.5): a Take pressed on the newest
            // slot's notification, replayed by the app's real drain over a stub
            // shell queue (no QA shell queues presses yet). No relay calls, and
            // relay: false also skips the account's pull gate (no fresh pull in
            // a seeded QA vault). The receipt toast stays up for the shot. The
            // stub mirrors the shell impl's actions() / ackActions(ids)
            // (web/static/js/native/local-notifications.js :77-78, bridge
            // contract v1, epic med-inf4): the open vault's queue of
            // { id, action, slotUnix, medIds, atUnix }; an ack removes those ids.
            // The step makes its own due slot (bd med-67ya): earlier scenes
            // take, undo or skip today's doses, some on a shifted clock, and
            // confirm() refuses a press at or before the dose's last action
            // (stale_callback, bd med-944k). So every dose of the newest slot
            // up to now is taken and undone here, which leaves it UNTAKEN with
            // this load's acted_at whatever its state was, and the press lands
            // a minute later on the pinned clock.
            const rows = await window.apiCall(`/api/doses?from=${new Date(Date.now() - 86400000).toISOString()}&to=${new Date().toISOString()}`);
            const all = Array.isArray(rows) ? rows : [];
            const plannedAt = all.map((r) => r.plannedAt).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
            if (!plannedAt) throw new Error('notificationTake: no dose in the last 24 h of the seed');
            const slot = all.filter((r) => r.plannedAt === plannedAt);
            const occIds = slot.map((r) => r.occId);
            await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: occIds }); // TAKEN/SKIPPED stay as they are
            await window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: occIds });
            if (!window.Date.wgQAPinned) throw new Error('notificationTake: needs the pinned clock');
            window.Date.wgQAShift += 60000;
            const slotUnix = Math.floor(Date.parse(plannedAt) / 1000);
            const atUnix = Math.floor(Date.now() / 1000);
            const medIds = slot.map((r) => String(r.medId));
            const sm = window.SyncManager;
            const show = sm.showToast.bind(sm);
            sm.showToast = (m, t, o) => show(m, t, { ...o, duration: 0 });
            await drainPresses([{ id: 'qa1', action: 'take', slotUnix, medIds, atUnix }]);
        } else if (step.takeTomorrow) {
            // Tomorrow's first slot taken today (bd med-8mv2). The write stays.
            const day = (n) => new Date(new Date().setHours(24 * n, 0, 0, 0)).toISOString();
            const [first, ...rest] = await window.apiCall(`/api/doses?from=${day(1)}&to=${day(2)}`);
            if (!rest.some((r) => r.plannedAt !== first.plannedAt)) throw new Error('takeTomorrow: needs two dose times tomorrow');
            await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [first, ...rest].filter((r) => r.plannedAt === first.plannedAt).map((r) => r.occId) });
        } else if (step.notificationMissed) {
            // Kit WD17 (bd med-3p2h.4): a phone Take whose dose is not in the
            // schedule: the seed's first med pressed at times it does not have.
            // The drain writes nothing and opens the dialog.
            // notificationMissed: "one" | "several" (six presses, one dialog).
            const med = (await window.apiCall('/api/medications')).find((m) => !m.archived);
            if (!med) throw new Error('notificationMissed: no medication in the seed');
            const today = (h, m) => Math.floor(new Date().setHours(h, m, 0, 0) / 1000);
            const hours = step.notificationMissed === 'several' ? [7, 10, 12, 14, 17, 19] : [19];
            await drainPresses(hours.map((h) => ({ id: `qa${h}`, action: 'take', slotUnix: today(h, 30), atUnix: today(h, 36), medIds: [String(med.id)] })));
        } else if (step.inviteRequest) {
            // The W5 "Request an invite" sheet (bd med-ta2n.14). Its button
            // needs the shell's base.post op, which no QA pass has: open it
            // directly with a placeholder base and a stub POST, so nothing
            // leaves the page.
            // inviteRequest: "sent" fills an email and sends (stub 202); "w4"
            // opens it the way the W4 protect sheet does (IM2 · W4, med-er5x).
            const w4 = step.inviteRequest === 'w4' ? { lead: 'copy', eyebrow: '43 records on this phone' } : {};
            const ui = window.InviteSheet.request({
                ...w4,
                base: 'app.example.com',
                post: async () => new Response('{"status":"sent"}', { status: 202 }),
            });
            if (ui && step.inviteRequest === 'sent') {
                ui.email.value = 'name@example.com';
                ui.send.click();
            }
        } else if (step.openAccount) {
            // Path 0 "Open my account" (bd med-r1j2.5, AD10). Its W5 entry shows
            // only where the shell reports its base, which no QA pass does:
            // answer a placeholder base and open the page the way the entry
            // does. Nothing leaves until "Unlock with passkey", never tapped.
            // openAccount: "invalid" types a partial address and commits it.
            window.Attest = {
                isSupported: () => true,
                status: async () => ({ supported: false, base: 'app.example.com', attested: false }),
            };
            window.InviteSheet.openAccount();
            const input = document.getElementById('open-account-input');
            const go = document.querySelector('.wg-pagefoot [data-invite-action="open-account"]');
            const type = (v, commit) => {
                input.value = v;
                input.dispatchEvent(new Event('input'));
                if (commit) input.dispatchEvent(new Event('change'));
            };
            // The base arrives async: a full address enables the sun once it has.
            await until(() => { type('anna.app.example.com'); return !go.disabled; }, STEP_MS, 'open account base');
            if (step.openAccount === 'invalid') type('anna.app', true);
        } else if (step.shellSignedIn) {
            // The iOS app signed into an account (bd med-y7b4.2), in the cloud
            // pass: give LocalNotifications its own copy of the bridge with the
            // shell's platform, which is what settings.js nativeLeaveAccount
            // reads (CloudVault.leaveAccount is cloud-boot's own). The slot-②
            // row then shows on the next Settings open; no scene taps it.
            const ln = window.LocalNotifications;
            if (!ln) throw new Error('shellSignedIn: no LocalNotifications');
            ln.__native = Object.assign(Object.create(ln.__native || {}), { platform: 'ios' });
        } else if (step.repeatShell) {
            // Kit RP1 (bd med-inf4.3): "Repeat until done" shows only on a shell
            // that lists notifications.actions, which no QA pass has. For this
            // load, a stub mirroring native/local-notifications.js's shell impl:
            // supportsActions() is foundation.has's Promise, permission granted,
            // schedule answers 0 like run.mjs's nativeStub. Settings opens after it.
            window.LocalNotifications = Object.assign(Object.create(window.LocalNotifications), {
                isSupported: () => true,
                supportsActions: async () => true,
                permission: async () => 'granted',
                requestPermission: async () => 'granted',
                schedule: async () => 0,
                test: async () => true,
                // The action queue (notifications.actions): empty, nothing pressed.
                actions: async () => [],
                ackActions: async () => true,
                onAction: () => {},
                copy: { os: 'Android', device: 'phone', settingsPath: 'Android Settings → Apps → Med Tracker → Notifications' },
            });
        } else if (step.restrictedShell) {
            // Kit RB1 / RB2 (bd med-nt9p.78.1): Android's battery setting
            // "Restricted", which no QA pass has. For this load, a stub of
            // native/local-notifications.js's restriction() / openRestriction()
            // (contract: docs/android.md, notifications.restriction).
            // "hint" also opens the RB1 dialog as the first write would.
            window.LocalNotifications = Object.assign(Object.create(window.LocalNotifications), {
                isSupported: () => true,
                permission: async () => 'granted',
                schedule: async (items) => items.length,
                restriction: async () => ({ restricted: true, canOpenSettings: true }),
                openRestriction: async () => true,
                copy: { os: 'Android', device: 'phone', settingsPath: 'Android Settings → Apps → Med Tracker → Notifications' },
            });
            // Local mode: boot scheduled against the QA stub (0 taken, "Off"); do it again on this one.
            document.dispatchEvent(new window.CustomEvent('wg:local-reminders-reschedule'));
            if (step.restrictedShell === 'hint') {
                window.localStorage.removeItem('wg.reminderRestrictedHint.shown');
                window.NotifyPermission.restrictionHint();
            }
        } else if (step.lostRecords) {
            // Kit DL12-DL15 (bd med-4kmt.14.6): the app's own screen over the
            // seeded app, with a stub of the shell's log ops that never lets a
            // rebuild through: "working" gives no answer (DL12 until the app's
            // 15 s limit), "failed", "tooLarge", "damaged". Nothing is written.
            // Web pass only ("platform": "web"): on an Android shell with its
            // own log the seeded store carries the log's mark, so it is not lost.
            const kind = step.lostRecords;
            const ops = ['log.info', 'log.read'];
            window.LocalNotifications = Object.assign(Object.create(window.LocalNotifications), {
                copy: { os: 'Android', device: 'phone' },
                __native: {
                    platform: 'android',
                    has: async () => true,
                    call: async (op) => {
                        if (op === 'shell.ops') return ops;
                        if (op === 'log.info') return { gen: 'qa', complete: true, damaged: kind === 'damaged', chars: kind === 'tooLarge' ? 2 : 1, max: 1 };
                        if (op === 'log.read' && kind === 'working') return new Promise(() => {});
                        throw new Error('read failed');
                    },
                },
            });
            window.sessionStorage.removeItem('wg-rebuild-tried'); // an earlier scene's try
            // The seed's import marks its records as put there on purpose: not
            // lost, and the log as older than them.
            await (await import('/js/sync.js')).clearLogKeep();
            window.localStorage.removeItem('wg-log-older-than-restore');
            window.localStorage.removeItem('wg-reminders-gone');
            (await import('/js/local-lost.js')).showHeldScreen('lost');
            const title = { working: 'Bringing your records back', failed: 'aren’t back yet', tooLarge: 'are still on this phone', damaged: 'can be brought back' }[kind];
            await until(() => window.document.querySelector('.wg-held')?.textContent.includes(title), STEP_MS, `the screen "${title}"`);
        } else if (step.recordsBack) {
            // Kit DL17: the note as the start after a rebuild shows it. The
            // app reads its mark once per load: write it, reload, and once the
            // note is up take the mark away, so the next scene has none.
            const FLAG = 'wg-qa-records-back';
            if (qa.memo.recordsBack) return;
            const { deviceValues } = await import('/js/sync.js');
            if (!window.sessionStorage.getItem(FLAG)) {
                await deviceValues.set('recordsBack', step.recordsBack);
                window.sessionStorage.setItem(FLAG, '1');
                window.location.reload();
                await new Promise(() => {}); // the next load runs the scene
            }
            window.sessionStorage.removeItem(FLAG);
            await until(() => firstVisible('[data-section="records-back"]'), STEP_MS, 'the records-back note');
            await window.CloudVault.closeRecordsBack();
            qa.memo.recordsBack = true;
        } else if (step.localFeedback) {
            // Settings → Send feedback in local mode (bd med-ta2n.20) mounts
            // only where the shell has App Attest and base.post, which no QA
            // pass has: answer both for this document and run the app's own
            // mount. Nothing leaves the page until a Send, which no scene taps.
            // step.diagRead also answers diag.read, as a shell does (the
            // errorLines step's diagRead), so the sheet shows "Attach the app log".
            const native = window.LocalNotifications && window.LocalNotifications.__native;
            if (!native) throw new Error('localFeedback: no shell bridge');
            const has = native.has;
            native.has = (op) => (op === 'base.post' || (step.diagRead && op === 'diag.read') ? Promise.resolve(true) : has(op));
            window.Attest = {
                isSupported: () => true,
                status: async () => ({ supported: true, base: 'app.example.com', attested: false }),
            };
            const policy = await import('/js/local-policy.js');
            if (!(await policy.mountLocalFeedback({ win: window }))) throw new Error('localFeedback: not mounted');
            // The row sits in the last Settings slot: bring it on screen.
            const row = document.getElementById('feedback-launcher');
            if (row) row.scrollIntoView({ block: 'center' });
        } else if (step.errorLines) {
            // The cloud Send feedback sheet with "Attach recent app error
            // lines" (bd med-kk1q.5). The visual cloud server has no feedback
            // recipient, so cloud-boot never mounts the row: mount it here with
            // step.errorLines standing in for cloud-boot's ring buffer (the
            // same getter shape). Nothing is sent: no scene taps Send.
            // step.diagRead also shows "Attach the app log" (bd med-kk1q.8),
            // which a real shell offers when shell.ops lists diag.read: mirror
            // the native.has(op) -> Promise<boolean> contract feedback-ui reads.
            // Nothing reads the log: no scene taps Send.
            const mc = window.MediaCapture;
            if (step.diagRead && mc && mc.__native) {
                const has = mc.__native.has;
                mc.__native.has = (op) => (op === 'diag.read' ? Promise.resolve(true) : has(op));
            }
            const { mountFeedbackLauncher } = await import('/js/feedback-ui.js');
            await mountFeedbackLauncher(null, window, { errorLines: () => step.errorLines.slice() });
            const row = document.getElementById('feedback-launcher');
            if (!row) throw new Error('errorLines: not mounted');
            row.scrollIntoView({ block: 'center' });
        } else if (step.trial) {
            // The AI-trial card (kit A1) has no natural state on CI either (no
            // App Attest, and the seed vault has its own OpenAI key): stub what
            // the card reads with step.trial as the trial status. Scenes using
            // it run last, since the stub stays for the rest of the run.
            const status = step.trial;
            if (window.CloudVault && window.CloudVault.trial) {
                window.CloudVault.trial.status = async () => status;
            } else if (!document.querySelector('meta[name="medtracker-trial-ai"]')) {
                // Account mode (the cloud pass): the server advertises the
                // operator trial with this flag only when it has a trial key,
                // and the visual cloud server has none.
                const meta = document.createElement('meta');
                meta.name = 'medtracker-trial-ai';
                meta.content = '1';
                document.head.appendChild(meta);
            }
            window.SettingsIntegrations.trialOffer = async () => status.on !== true;
        } else if (step.notifyAsked) {
            // This device counts as already asked for notifications, so the
            // "Let Med Tracker remind you" sheet (notify-permission.js
            // maybeAsk) never opens over a shot that isn't about it.
            window.localStorage.setItem('wg.notifyPermission.asked', '1');
        } else if (step.noAIKey) {
            // The seed vault has its own OpenAI key, which hides the Settings
            // trial offer: answer the integrations read with that key blank.
            // The vault itself keeps the key.
            const call = window.apiCall;
            window.apiCall = (endpoint, method, ...rest) => (endpoint === '/api/settings/integrations' && (!method || method === 'GET')
                ? call(endpoint, method, ...rest).then((p) => (p && p.openai ? { ...p, openai: { ...p.openai, api_key: '' } } : p))
                : call(endpoint, method, ...rest));
        } else if (step.emptyOverview) {
            // Vitals with no data (bd med-0xad.5): answer the overview read with
            // an empty object, so every tile shows a dash and every card its
            // empty state. The vault keeps its rows; the stub lasts this load.
            const call = window.apiCall;
            window.apiCall = (endpoint, method, ...rest) => (String(endpoint).startsWith('/api/health/overview') && (!method || method === 'GET')
                ? Promise.resolve({})
                : call(endpoint, method, ...rest));
            // Boot restores the previous scene's tab (Health here), so the real
            // read may be running already, and the tab step would join it: drop
            // it, so the next read asks the stub (bd med-7hr6).
            await window.DataStore.clearCached(window.healthOverviewCacheKey());
        } else if (step.emptyRecords) {
            // Progress with no weighted set (TA2, bd med-u7er.3): answer the
            // records read (stats.js reads it through apiCallDirect) with no
            // rows. The vault keeps its logs; the stub lasts this load.
            const call = window.apiCallDirect;
            window.apiCallDirect = (endpoint, ...rest) => (endpoint === '/api/workout/records'
                ? Promise.resolve({ records: [] })
                : call(endpoint, ...rest));
            await window.DataStore.clearCached('workout_records'); // as emptyOverview: workouts-stats runs before it
        } else if (step.kitNudge) {
            // The Emergency Kit nudge (bd med-ta2n.15) waits 2 days after
            // sign-in, and the cloud pass signs in fresh: answer the card's
            // status read with step.kitNudge. The stub stays for the run.
            const status = step.kitNudge;
            const call = window.apiCall;
            window.apiCall = (endpoint, method, ...rest) => (endpoint === '/api/protection/kit-nudge' && !method
                ? Promise.resolve(status)
                : call(endpoint, method, ...rest));
        } else if (step.tzPlan) {
            // A pending timezone plan (bd med-26gl: its card sits at the top of
            // Today): the seed has none, so answer the plan read with step.tzPlan
            // and refresh the banner, which reloads Today. The stub stays for the run.
            const result = step.tzPlan;
            const call = window.apiCall;
            window.apiCall = (endpoint, method, ...rest) => (endpoint === '/api/tz-plan/current' && method === 'GET'
                ? Promise.resolve(result)
                : call(endpoint, method, ...rest));
            // refresh() reloads the current tab on a change; the scene's next
            // tab step loads Today anyway, so skip that dangling reload.
            const reload = window.reloadCurrentTab;
            window.reloadCurrentTab = () => {};
            try { await window.TZPlanBanner.refresh(); } finally { window.reloadCurrentTab = reload; }
        } else if (step.healthCopy) {
            // Copy past entries (bd med-8f4s.11, kit HW6-HW9b) shows only on a
            // phone shell that writes to Health, which no QA pass has: mount the
            // app's own Health card over a stub store where other apps hold
            // nothing, writing on, in page-only storage, and reach the state
            // step.healthCopy names: "row" HW7, "offer" HW6 (the dialog the row
            // opens), "running" HW8 (a few calls land, then the store
            // stops answering), "paused" HW8b (every call fails), "done" HW9,
            // "refused" HW9b (weight not allowed), "cut" HW6 with the past-data
            // line (Miles 16121). The vault is only read.
            const mode = step.healthCopy;
            const kinds = ['bp', 'weight', 'hr', 'workout'];
            const mem = new Map([
                ['wg.health.enabled', 'true'], ['wg.health.write', 'true'], ['wg.health.backfillOffered', 'true'],
                ['wg.health.asked', JSON.stringify(['bp', 'weight', 'sleep', 'workout', 'steps', 'hr', 'spo2'])],
                ['wg.health.writeAsked', JSON.stringify(kinds)],
            ]);
            const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); }, removeItem: (k) => { mem.delete(k); } };
            // running: the first pass lands 4 calls and fails the rest, so it
            // ends with progress (the row renders per pass); every later call
            // never answers, which holds HW8 "N of M" with the meter.
            let calls = 0;
            let hold = false;
            const answer = () => {
                if (mode === 'paused') return Promise.reject(new Error('busy'));
                if (mode !== 'running') return Promise.resolve(true);
                if (hold) return new Promise(() => {});
                if (++calls === 5) setTimeout(() => { hold = true; }, 0);
                return calls <= 4 ? Promise.resolve(true) : Promise.reject(new Error('busy'));
            };
            // The batched form, write({ entries }) (web/static/js/native/health.js
            // batch contract, "write({ entries: [body, ...] })"; consumed by
            // health-import.js writeEntries): one result per entry in request
            // order, true | "<that entry's error>"; a store failure rejects the
            // whole call. A scalar reply would read as zero results.
            const write = (args) => {
                if (!args || !Array.isArray(args.entries)) return answer();
                if (mode === 'paused') return Promise.reject(new Error('busy'));
                if (mode === 'running') {
                    // The first batch lands 4 entries and leaves the rest's
                    // results missing (a shorter array: kept, still queued, so
                    // the job stays mid-copy; an error string would end it);
                    // every later call never answers.
                    if (hold) return new Promise(() => {});
                    setTimeout(() => { hold = true; }, 0);
                    return Promise.resolve(args.entries.slice(0, 4).map(() => true));
                }
                return Promise.resolve(args.entries.map((e) => (mode === 'refused' && e.type === 'weight' ? 'denied' : true)));
            };
            const health = {
                label: 'Health Connect', accessHint: 'Health Connect → App permissions',
                isSupported: () => true, canWrite: async () => true, requestAuthorization: async () => true,
                // readableFrom: a shell without it offers no Copy; "cut" reads
                // the last 30 days only (Android without the history permission).
                writeAccess: async () => ({
                    granted: mode === 'refused' ? kinds.filter((k) => k !== 'weight') : kinds, supported: kinds,
                    readableFrom: mode === 'cut' ? Date.now() - 30 * 86400e3 : 0,
                }),
                query: async () => ({ samples: [], anchor: 'qa', returned: 0, more: false }),
                write, remove: answer,
            };
            const { startHealthImport } = await import('/js/health-import.js');
            const { localRecordsPort } = await import('/js/sync.js');
            // A shell with Health already mounted the real card: this one replaces it.
            const mounted = document.getElementById('health-import-row');
            if (mounted) mounted.parentNode.remove();
            await startHealthImport({ accountId: 'local' }, {
                health, storage, doc: document, records: localRecordsPort(), run: async () => null,
                afterImport: async () => {}, appRefresh: { setImport: () => {} },
                ask: mode === 'offer' || mode === 'cut' ? undefined : async () => true, // offer/cut: the app's own dialog
            });
            await until(() => document.querySelector('#health-copy-row[data-state="ready"]'), STEP_MS, 'health copy row');
            const row = document.getElementById('health-copy-row');
            row.scrollIntoView({ block: 'center' });
            if (mode !== 'row') row.click();
            // HW8 with a moved meter: past the first pass, not "0 of N".
            if (mode === 'running') {
                await until(() => /^[1-9]\d* of /.test(document.querySelector('#health-copy-row .wg-setting__desc')?.textContent || ''), STEP_MS, 'health copy progress');
            }
        } else if (step.healthAuthTrace) {
            // QA-only observation of the real bridge result. The page handles
            // false and exceptions identically; preserve that distinction for
            // Simulator failures without changing the authorization outcome.
            const health = window.Health;
            if (!health || typeof health.requestAuthorization !== 'function') throw new Error('no Health authorization port');
            const request = health.requestAuthorization;
            const trace = (state) => {
                qa.memo.healthAuthorization = state;
                if (qa.report?.flow) publish({ ...qa.report, flow: { ...qa.report.flow, memo: qa.memo } });
            };
            health.requestAuthorization = async function (...args) {
                trace({ called: true });
                try {
                    const value = await request.apply(this, args);
                    trace({ returned: value });
                    return value;
                } catch (error) {
                    trace({ error: String(error && error.message || error) });
                    throw error;
                }
            };
        } else if (step.healthNative || step.healthNativeLabels) {
            // iOS Simulator scene: only the native seed writes Health samples.
            // Remove fixture vitals, then run the real native importer and assert its values.
            if (!document.documentElement.classList.contains('wg-local-vault') || !window.Health?.isSupported()) {
                throw new Error('native Health scene requires the iOS local shell');
            }
            const key = 'wg-qa-native-health-cleared';
            if (!sessionStorage.getItem(key)) {
                const vault = shiftDates(await getJSON('/qa/vault-v1.json'), new Date());
                vault.data.vitals = { day_stats: [], heart: [], sleep: [], spo2: [] };
                const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
                if (tz) vault.data.settings.timezone = tz;
                await window.CloudVault.importAll(vault);
                sessionStorage.setItem(key, '1');
                window.location.reload();
                await new Promise(() => {});
            }
            const { runHealthImport, resetHealthAnchors } = await import('/js/health-import.js');
            const { localRecordsPort } = await import('/js/sync.js');
            resetHealthAnchors();
            localStorage.setItem('wg.health.enabled', 'true');
            await runHealthImport({ accountId: 'local' }, { records: localRecordsPort(), flush: async () => {} });
            const data = await window.apiCall('/api/health/overview', 'GET');
            if (data.average_heart_rate_7d !== 65 || data.average_spo2_7d !== 98 || data.average_sleep_hours_7d !== 7 ||
                !data.step_stats_7d.some((d) => d.steps === 4000)) throw new Error('native Health seed values missing from imported overview');
        } else if (step.startHere) {
            // W3 "Start here" (bd med-ta2n.3): the seed has a record in every
            // module, so replace it once with the fixture minus step.startHere.drop
            // (vault data sections) and store step.startHere.picked as the W1
            // picks, then reload. Destructive for the store: the scene runs last.
            // ponytail: once per tab session (sessionStorage); a runner that
            // reused the tab for another partial scene would need a key per scene.
            const KEY = 'wg-qa-start-here';
            let done = false;
            try { done = window.sessionStorage.getItem(KEY) === '1'; } catch (_) { /* no storage */ }
            if (!done) {
                const vault = shiftDates(await getJSON('/qa/vault-v1.json'), new Date());
                const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
                if (tz && vault.data && vault.data.settings) vault.data.settings.timezone = tz;
                for (const k of step.startHere.drop || []) delete vault.data[k];
                await window.CloudVault.importAll(vault);
                await window.apiCall('/api/firstrun/complete', 'POST', { picked: step.startHere.picked });
                try { window.sessionStorage.setItem(KEY, '1'); } catch (_) { /* no storage */ }
                window.location.reload();
                await new Promise(() => {}); // the next load runs the scene
            }
        } else if (step.twoPlans) {
            // PL4: replace the store once with the seeded vault plus a second
            // active plan (withTwoPlans), then reload. Destructive like noPlan:
            // the scene runs after every scene that reads the seeded plan.
            const KEY = 'wg-qa-two-plans';
            let done = false;
            try { done = window.sessionStorage.getItem(KEY) === '1'; } catch (_) { /* no storage */ }
            if (!done) {
                const vault = withTwoPlans(seedVault(await getJSON('/qa/vault-v1.json')));
                const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
                if (tz && vault.data && vault.data.settings) vault.data.settings.timezone = tz;
                await window.CloudVault.importAll(vault);
                try { window.sessionStorage.setItem(KEY, '1'); } catch (_) { /* no storage */ }
                window.location.reload();
                await new Promise(() => {}); // the next load runs the scene
            }
        } else if (step.noPlan) {
            // WN6 (bd med-soo0.6): someone with no plan who logs workouts.
            // Replace the store once with the seeded vault minus every plan
            // (groups, days, their sessions), keeping the off-plan sessions
            // and the band walk, then reload. Destructive: runs last, like startHere.
            const KEY = 'wg-qa-no-plan';
            let done = false;
            try { done = window.sessionStorage.getItem(KEY) === '1'; } catch (_) { /* no storage */ }
            if (!done) {
                const vault = seedVault(await getJSON('/qa/vault-v1.json'));
                const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
                if (tz && vault.data && vault.data.settings) vault.data.settings.timezone = tz;
                const w = vault.data.workouts;
                Object.assign(w, { groups: [], variants: [], exercises: [], rotations: [] });
                w.sessions = w.sessions.filter((x) => x.group_id === -1);
                const kept = new Set(w.sessions.map((x) => x.id));
                w.exercise_logs = w.exercise_logs.filter((l) => kept.has(l.session_id));
                await window.CloudVault.importAll(vault);
                try { window.sessionStorage.setItem(KEY, '1'); } catch (_) { /* no storage */ }
                window.location.reload();
                await new Promise(() => {}); // the next load runs the scene
            }
        } else if (step.pull) {
            // Pull to refresh (bd med-y7b4.6, kit PR2 / PR3). No QA pass has the
            // Health import, and a real pull would sync: "busy" pulls over a
            // stub import that never ends, so the pill stays in its busy state;
            // "done" shows the ok toast a pull with new readings ends on, kept up;
            // "stub" only registers that stub, for a real finger drag after
            // (the iOS native pullDown step, bd med-y7b4.7).
            if (step.pull === 'stub') {
                window.AppRefresh.setImport(() => new Promise(() => {}), 'Apple Health', () => true);
                window.scrollTo(0, 0);
            } else if (step.pull === 'busy') {
                window.AppRefresh.setImport(() => new Promise(() => {}), 'Apple Health', () => true);
                const fire = (type, y) => {
                    const e = new Event(type, { bubbles: true });
                    Object.defineProperty(e, 'touches', { value: y === undefined ? [] : [{ clientY: y }] });
                    document.dispatchEvent(e);
                };
                window.scrollTo(0, 0);
                fire('touchstart', 10);
                fire('touchmove', 110);
                fire('touchend');
            } else {
                window.safeToast('12 new readings from Apple Health', 'success', { duration: 0 });
            }
        } else if (step.euRegister) {
            // The EU register flow (bd med-3u28.4, FlowQAEURegisterTests): once
            // per load (a redone scene keeps the first numbers).
            if (!qa.euRegister) qa.euRegister = await euRegister(step.euRegister);
        } else if (step.settingsPage) {
            await until(() => window.SettingsView.openSettingsPage(step.settingsPage), STEP_MS, `settings page ${step.settingsPage}`);
        } else if (step.file) {
            // A picked file for a (hidden) <input type="file">: the OS picker
            // can't be driven. step.text is its content (default "{}").
            const input = document.querySelector(step.file);
            if (!input) throw new Error(`file ${step.file}: no such input`);
            const dt = new DataTransfer();
            dt.items.add(new File([step.text || '{}'], step.name || 'backup.json', { type: 'application/json' }));
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (step.scroll) {
            // Bring a below-the-fold element into view (the W1 footnote, bd
            // med-ta2n.28, sits under the sticky foot).
            // scrollIntoView moved the page under the fixed overlay on WebKit
            // 390 (the 16e shot showed Today): scroll the element's own
            // scroller to its end and wait until it holds still with the
            // element inside the viewport and the scroller's box, 1px slack
            // (the Android WebView misses an exact bottom, bd med-3vc6).
            // The overlay mounts behind the step (a cold iPhone 16e simulator
            // missed STEP_MS once, bd med-pyfk): wait longer for it, then
            // re-resolve the target per tick in case a re-render replaced it.
            await until(() => firstVisible(step.scroll), STEP_MS * 3, `scroll ${step.scroll}`);
            let target = firstVisible(step.scroll);
            let box = target.parentElement;
            while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
            box = box || document.scrollingElement;
            let last = -1, seen = '';
            try {
                await until(() => {
                    target = firstVisible(step.scroll) || target;
                    box.scrollTop = box.scrollHeight;
                    const bottom = target.getBoundingClientRect().bottom;
                    const boxBottom = box === document.scrollingElement ? window.innerHeight : box.getBoundingClientRect().bottom;
                    const settled = box.scrollTop === last && bottom <= Math.min(window.innerHeight, boxBottom) + 1;
                    last = box.scrollTop;
                    seen = `bottom=${bottom} innerHeight=${window.innerHeight} boxBottom=${boxBottom} scrollTop=${box.scrollTop}/${box.scrollHeight}/${box.clientHeight}`;
                    return settled;
                }, STEP_MS, `scroll ${step.scroll} into view`);
            } catch (e) {
                throw new Error(`${e.message} (${seen})`);
            }
        } else if (step.call) {
            // An app entry point by its global name (showAddModal,
            // showAddFoodModal…): the editor a native step then types into.
            if (typeof window[step.call] !== 'function') throw new Error(`call ${step.call}: no such function`);
            await window[step.call](...(step.args || []));
            await settle();
        } else if (step.fillAll) {
            // fill for every visible match in order (a schedule's time rows).
            await until(() => document.querySelectorAll(step.fillAll).length && firstVisible(step.fillAll), STEP_MS, `fillAll ${step.fillAll}`);
            const els = Array.from(document.querySelectorAll(step.fillAll)).filter(visible);
            if (els.length !== step.values.length) throw new Error(`fillAll ${step.fillAll}: ${els.length} fields for ${step.values.length} values`);
            els.forEach((el, i) => {
                el.value = step.values[i];
                el.dispatchEvent(new window.Event('input', { bubbles: true }));
                el.dispatchEvent(new window.Event('change', { bubbles: true }));
            });
        } else if (step.remember) {
            // A value the flow test compares against later (the kcal total
            // before a meal): the report's flow.memo[as].
            await until(() => firstVisible(step.remember), STEP_MS, `remember ${step.remember}`);
            if (!(step.as in qa.memo)) qa.memo[step.as] = firstVisible(step.remember).textContent.replace(/\s+/g, ' ').trim();
        } else if (step.waitText) {
            // Until that element shows that text (a list's data has loaded).
            await until(() => { const el = firstVisible(step.waitText); return el && el.textContent.includes(step.text); }, STEP_MS, `waitText ${step.waitText} ${step.text}`);
        } else if (step.coreLocal) {
            await coreLocalSetup(step.coreLocal);
        } else if (step.openMed) {
            // The editor of the medication with that name, from Meds → Schedule.
            const med = ((await window.apiCall('/api/medications')) || []).find((m) => m.name === step.openMed);
            if (!med) throw new Error(`openMed: no medication ${step.openMed}`);
            window.switchTab('meds');
            await settle();
            await until(() => firstVisible('.med-tab[data-tab="schedule"]'), STEP_MS, 'Meds Schedule tab');
            firstVisible('.med-tab[data-tab="schedule"]').click();
            await until(() => firstVisible(`[data-med-id="${med.id}"]`), STEP_MS, `schedule row ${med.id}`);
            firstVisible(`[data-med-id="${med.id}"]`).click();
            await until(() => firstVisible('#med-modal #med-name'), STEP_MS, 'medication editor');
        } else if (step.takeDose) {
            // Precondition writes (a dose already taken): today's due dose of
            // that medication at that local time, through the app's own API.
            // A redone scene finds it taken and does nothing.
            const { med: name, at } = step.takeDose;
            const med = ((await window.apiCall('/api/medications')) || []).find((m) => m.name === name);
            if (!med) throw new Error(`takeDose: no medication ${name}`);
            const rows = await window.apiCall(`/api/doses?status=due,snoozed&to=${new Date().toISOString()}`) || [];
            const row = rows.find((r) => String(r.medId) === String(med.id) && r.localTime === at && r.localDate === localDate(new Date()));
            if (row) await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [row.occId] });
            await window.DataStore.invalidateTags(['medications', 'history']);
            await settle();
        } else if (step.myMeds) {
            await myMedsSetup();
        } else if (step.medsOnly) {
            await medsOnlySetup(step.medsOnly);
        } else if (step.pendingYesterday) {
            await pendingYesterdaySetup(step.pendingYesterday);
        } else {
            throw new Error(`unknown step ${JSON.stringify(step)}`);
        }
        await sleep(50);
    }

    // My meds (kit MY1, bd med-5uwb.1): the seed has one med (Lisinopril,
    // Scheduled), so add one or two per group through the app's own API —
    // Needs a refill (Low; Out after a dose), Scheduled (weekly, untracked),
    // When needed (taken 3 days ago), Not in use (an ended course with Stop
    // tracking, an as-needed last taken 45 days ago with Log), Archived (two). Idempotent by name; the writes
    // stay, so the meds-my-meds* scenes run after noPlan's replace, where no
    // later scene reads the Meds or Today screens.
    async function myMedsSetup() {
        const day = (n) => `${localDate(new Date(Date.now() - n * 86400000))}T00:00:00.000Z`;
        const daily = (times) => JSON.stringify({ type: 'daily', times });
        const prn = JSON.stringify({ type: 'as_needed' });
        const meds = [
            { name: 'Metformin', dosage: '1000 mg', schedule: daily(['08:20', '21:30']), inventory_count: 6 },
            { name: 'Ibuprofen', dosage: '400 mg', schedule: prn, inventory_count: 0, takenDaysAgo: 1 },
            { name: 'Vitamin D3', dosage: '20000 IU', schedule: JSON.stringify({ type: 'weekly', days: [0], times: ['08:20'] }) },
            { name: 'Paracetamol', dosage: '500 mg', schedule: prn, inventory_count: 12, takenDaysAgo: 3 },
            { name: 'Amoxicillin', dosage: '500 mg', schedule: daily(['08:00']), inventory_count: 9, start_date: day(24), end_date: day(10) },
            { name: 'Prednisolone', dosage: '5 mg', schedule: prn, inventory_count: 20, takenDaysAgo: 45 },
            { name: 'Omeprazole', dosage: '20 mg', schedule: daily(['07:00']), archive: true },
            { name: 'Atorvastatin', dosage: '20 mg', schedule: daily(['21:00']), archive: true },
        ];
        const have = new Set(((await window.apiCall('/api/medications?archived=true')) || []).map((m) => m.name));
        for (const { takenDaysAgo, archive, ...med } of meds) {
            if (have.has(med.name)) continue;
            const res = await window.apiCall('/api/medications', 'POST', { archived: false, supplement: false, ...med });
            if (!res || !res.id) throw new Error(`myMeds: could not add ${med.name}`);
            if (takenDaysAgo) {
                await window.apiCall('/api/medications/log-past', 'POST', { medication_id: res.id, taken_at: new Date(Date.now() - takenDaysAgo * 86400000).toISOString() });
            }
            if (archive) {
                const row = ((await window.apiCall('/api/medications?archived=true')) || []).find((m) => m.id === res.id);
                await window.apiCall(`/api/medications/${res.id}`, 'POST', { ...row, archived: true });
            }
        }
        await window.DataStore.invalidateTags(['medications', 'history']);
        await settle();
    }

    function localDate(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    // FlowQACoreLocalTests' fixture (bd med-sz4k.6.1, twin of android/qa
    // core-local.mjs's setup), idempotent across the flow's launches: the
    // golden vault's timezone history and intake zones become the device's
    // (a Berlin history moves today's slots; one reload after the import),
    // its own medications are archived so no other dose competes, and
    // `meds` (name → daily times) exist as the YAML's precondition says.
    async function coreLocalSetup({ meds = {} } = {}) {
        // The notification ask after a med write is not this flow's subject
        // (Android pre-grants the permission): this device counts as asked.
        window.localStorage.setItem('wg.notifyPermission.asked', '1');
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const vault = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        const d = vault.data;
        const foreign = (d.tz && ((d.tz.history || []).length || (d.tz.transitions || []).length || (d.tz.transition_plans || []).length || (d.tz.current && d.tz.current !== tz)))
            || (d.medications.intakes || []).some((i) => i.tz && i.tz !== tz);
        if (foreign) {
            d.tz = { current: tz, history: [], transition_plans: [], transitions: [] };
            d.settings.timezone = tz;
            for (const intake of d.medications.intakes || []) if (intake.tz) intake.tz = tz;
            await window.CloudVault.importAll(JSON.stringify(vault));
            window.location.reload();
            await new Promise(() => {}); // the next load runs the scene again
        }
        const all = (await window.apiCall('/api/medications?archived=true')) || [];
        for (const m of all) {
            if (!m.archived && !(m.name in meds) && !m.name.startsWith('QA B1')) {
                await window.apiCall(`/api/medications/${m.id}`, 'POST', { ...m, archived: true });
            }
        }
        for (const [name, times] of Object.entries(meds)) {
            if (all.some((m) => m.name === name)) continue;
            await window.apiCall('/api/medications', 'POST', {
                name, dosage: '5mg', schedule: JSON.stringify({ type: 'daily', times }), archived: false, supplement: false,
            });
        }
        await window.DataStore.invalidateTags(['medications', 'history']);
        await settle();
    }

    // FlowQACoreLocalTests.testMedsFocusWholeSlot's fixture (bd med-88x0.8,
    // the seed of android/qa meds-focus.mjs): only `meds` (name → daily
    // times) exist, created three days ago, with no intakes, so nothing else
    // is pending. Through the vault import, then one reload; the scene runs
    // again and finds them. Run it on the first launch, before the slots: a
    // med's first dose is after the ledger cut, the store's first boot.
    async function medsOnlySetup(meds) {
        window.localStorage.setItem('wg.notifyPermission.asked', '1'); // as coreLocalSetup
        const names = Object.keys(meds);
        const have = ((await window.apiCall('/api/medications?archived=true')) || []).map((m) => m.name);
        if (have.length === names.length && names.every((n) => have.includes(n))) return;
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const vault = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        vault.data.tz = { current: tz, history: [], transition_plans: [], transitions: [] };
        vault.data.settings.timezone = tz;
        const created = new Date();
        created.setDate(created.getDate() - 3);
        created.setHours(6, 0, 0, 0);
        const items = names.map((name, i) => ({
            id: 101 + i, name, dosage: '5 mg', schedule: JSON.stringify({ type: 'daily', times: meds[name] }),
            archived: false, supplement: false, start_date: null, end_date: null, tz_shift_policy: 'flexible',
            created_at: created.toISOString().replace('.000Z', 'Z'),
        }));
        vault.data.medications = { items, intakes: [], restocks: [], schedules: [], stock: [] };
        await window.CloudVault.importAll(JSON.stringify(vault));
        window.location.reload();
        await new Promise(() => {}); // the next load runs the scene
    }

    // A dose of that medication left pending yesterday at `at` (HH:MM): a
    // stored PENDING intake, since dose generation starts at the ledger cut.
    // Once: the vault import, then one reload, as medsOnlySetup.
    async function pendingYesterdaySetup({ med: name, at }) {
        const vault = JSON.parse(await window.CloudVault.exportAll({ includeSecrets: false }));
        const meds = vault.data.medications;
        const med = (meds.items || []).find((m) => m.name === name);
        if (!med) throw new Error(`pendingYesterday: no medication ${name}`);
        const day = new Date();
        day.setDate(day.getDate() - 1);
        const [h, m] = at.split(':').map(Number);
        day.setHours(h, m, 0, 0);
        meds.intakes = meds.intakes || [];
        if (meds.intakes.some((i) => String(i.medication_id) === String(med.id) && Date.parse(i.scheduled_at) === day.getTime())) return;
        meds.intakes.push({
            medication_id: med.id, scheduled_at: day.toISOString().replace('.000Z', 'Z'), taken_at: null, status: 'PENDING',
            snoozed_until: null, source: 'schedule', tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        await window.CloudVault.importAll(JSON.stringify(vault));
        window.location.reload();
        await new Promise(() => {}); // the next load runs the scene
    }

    // jsdom has no layout (every rect is empty), so there "visible" falls back
    // to "not inside [hidden] / .hidden".
    function visible(el) {
        if (!el || !el.isConnected || el.closest('[hidden], .hidden')) return false;
        return el.getClientRects().length > 0 || document.documentElement.getClientRects().length === 0;
    }

    // Selectors like .wg-pagebar also match markup in inactive views.
    function firstVisible(sel) {
        return Array.from(document.querySelectorAll(sel)).find(visible) || null;
    }

    // Ready once no store change has landed for QUIET_MS (capped).
    function settle() {
        return new Promise((resolve) => {
            let timer;
            const done = () => { window.removeEventListener('datastore:changed', bump); clearTimeout(cap); resolve(); };
            const bump = () => { clearTimeout(timer); timer = setTimeout(done, QUIET_MS); };
            const cap = setTimeout(done, SETTLE_CAP_MS);
            window.addEventListener('datastore:changed', bump);
            bump();
        });
    }

    // Pure DOM arithmetic. A failing probe sets ok=false; keyboardShown is
    // reported, never failed on: the runner knows which scenes expect it.
    // The visible top in client coordinates. Chromium measures client rects
    // from the layout viewport (visible top = vv.offsetTop); iOS WKWebView
    // measures them from the visual viewport (visible top = 0), which made the
    // old `top < vv.offsetTop` flag an on-screen sheet header (med-m1x5). A
    // marker fixed at the layout top reads the layout top in whichever space
    // the engine uses; the visual viewport sits offsetTop below it. The marker
    // is QA tooling, never app markup; the cloud pass has no driver.css and its
    // CSP (style-src 'self') blocks a style attribute, but not CSSOM.
    function visibleTop(vv) {
        if (!vv) return 0;
        const marker = document.createElement('div');
        marker.setAttribute('data-wg-qa', '');
        marker.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden';
        document.body.appendChild(marker);
        const layoutTop = marker.getBoundingClientRect().top;
        marker.remove();
        return layoutTop + vv.offsetTop;
    }

    function probe() {
        const vv = window.visualViewport;
        const shown = (sel) => Array.from(document.querySelectorAll(sel)).filter(visible);
        const rect = (el) => el.getBoundingClientRect();
        const tag = (el) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + (el.classList[0] ? `.${el.classList[0]}` : '');
        const focused = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
        const tabbar = shown('.wg-tabbar')[0];
        const top = visibleTop(vv);
        // An open sheet or page covers the screen behind it with its scrim: a
        // header back there panned off by the iOS keyboard is not clipped UI.
        const layers = shown('mt-modal');
        const onTop = (el) => !layers.length || layers.some((m) => m.contains(el));
        const stacked = (window.ModalManager?._stack || []).map((id) => document.getElementById(id)).filter((el) => layers.includes(el));
        const activeModal = layers.filter((el) => el.classList.contains('mt-confirm-modal')).at(-1) || stacked.at(-1) || layers.at(-1);
        const focusOnTop = !activeModal || !!(focused && activeModal.contains(focused));
        const editable = !!(focused && !focused.disabled && !focused.readOnly && (focused.isContentEditable
            || focused.tagName === 'TEXTAREA'
            || (focused.tagName === 'INPUT' && ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(focused.type))));
        const focusRect = focused && rect(focused);
        const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
        const width = (vv && vv.width) || window.innerWidth;
        if (Math.abs(width - viewportBaseline.width) > 1) viewportBaseline.height = layoutHeight;
        viewportBaseline.width = width;
        viewportBaseline.height = Math.max(viewportBaseline.height, layoutHeight);
        const keyboardShown = !!(vv && vv.scale === 1 && vv.height < viewportBaseline.height - 100);
        const viewportBottom = top + (vv ? vv.height : window.innerHeight);
        const checkFocus = !!(focused && editable && focusOnTop && visible(focused));
        const focusOutsideViewport = !!(checkFocus && (focusRect.bottom > viewportBottom + 0.5 || focusRect.top < top - 0.5));
        // An in-flow header above the top of a scrolled document was scrolled
        // past, not clipped (med-y5xx.15: the meds timeline scrolls to today,
        // a scene step scrolls a row into view). A fixed/sticky one still counts.
        const layoutTop = top - (vv ? vv.offsetTop : 0);
        const pinned = (el) => {
            for (let n = el; n && n !== document.body; n = n.parentElement) {
                if (/fixed|sticky/.test(getComputedStyle(n).position)) return true;
            }
            return false;
        };
        // It must also sit above the layout top: a header still inside the layout
        // viewport but hidden by a keyboard pan on a scrolled page is clipped.
        const scrolledPast = (el) => window.scrollY > 0 && !pinned(el) && rect(el).top < layoutTop
            && rect(el).top - layoutTop + window.scrollY >= -0.5;
        const probes = {
            scale: vv ? vv.scale : 1,
            hOverflow: document.documentElement.scrollWidth - window.innerWidth,
            // Above the visible top: a panned visual viewport (keyboard) hides a
            // header whose layout top is still >= 0.
            clippedTop: shown('.wg-sheet__header, .wg-sheethead, .wg-appbar, .wg-pagebar')
                .filter((el) => onTop(el) && rect(el).top < top - 0.5 && !scrolledPast(el)).map(tag),
            // Charts are <svg>; icons (small svg) are skipped.
            canvasOverflow: shown('canvas, svg').filter((el) => {
                const w = rect(el).width;
                return w > 64 && el.parentElement && w > rect(el.parentElement).width + 0.5;
            }).map(tag),
            focusUnderKeyboard: !!(checkFocus && keyboardShown && focusRect.bottom > viewportBottom + 0.5),
            focusOutsideViewport,
            // Enough geometry to distinguish a background/button focus from
            // a genuinely obscured editable field in the actual screenshot.
            focusContext: {
                target: focused ? tag(focused) : null, editable, onTop: focusOnTop,
                activeModal: activeModal ? tag(activeModal) : null,
                rect: focusRect ? { top: focusRect.top, bottom: focusRect.bottom } : null,
                viewportTop: top, viewportBottom, layoutHeight, baselineHeight: viewportBaseline.height,
                visualViewport: vv ? { height: vv.height, width: vv.width, offsetTop: vv.offsetTop, scale: vv.scale } : null,
            },
            bottomNavCovered: !!(tabbar && rect(tabbar).bottom > window.innerHeight + 0.5),
            keyboardShown,
        };
        const failed = [];
        if (probes.scale !== 1) failed.push('scale');
        if (probes.hOverflow > 0) failed.push('hOverflow');
        if (probes.clippedTop.length) failed.push('clippedTop');
        if (probes.canvasOverflow.length) failed.push('canvasOverflow');
        if (probes.focusUnderKeyboard) failed.push('focusUnderKeyboard');
        else if (probes.focusOutsideViewport) failed.push('focusOutsideViewport');
        if (probes.bottomNavCovered) failed.push('bottomNavCovered');
        return { probes, failed };
    }

    let rev = 0;
    function report(def) {
        const { probes, failed } = probe();
        // Every report re-checks the scene: a shot whose ready content is gone
        // (the app switched away) is a failed scene, not a passing one.
        probes.readyLost = lostReady(def);
        if (probes.readyLost.length) failed.push('ready');
        if (def.rendered && def.rendered.length) {
            probes.renderedValues = def.rendered.map(({ selector, text }) => {
                const el = firstVisible(selector);
                const actual = el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
                return { selector, expected: text, actual };
            });
            if (probes.renderedValues.some(({ expected, actual }) => expected !== actual)) failed.push('rendered');
        }
        // inView: each selector's first visible match sits wholly between the
        // visible top and the viewport bottom, or the top of a bottom tab bar
        // (a desktop side rail is not a floor): reachable without scrolling.
        // Nothing may lie over its centre either: a sheet the app opened on its
        // own hides the target while every ready selector still matches (bd med-z3vh).
        if (def.inView && def.inView.length) {
            const { viewportTop, viewportBottom } = probes.focusContext;
            const bar = firstVisible('.wg-tabbar');
            const barTop = bar ? bar.getBoundingClientRect().top : Infinity;
            const floor = barTop > (viewportTop + viewportBottom) / 2 ? Math.min(viewportBottom, barTop) : viewportBottom;
            probes.inView = def.inView.map((selector) => {
                const el = firstVisible(selector);
                const r = el && el.getBoundingClientRect();
                const hit = r && document.elementFromPoint ? document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) : null; // jsdom has none
                const coveredBy = hit && !el.contains(hit) && !hit.contains(el) ? hit.tagName.toLowerCase() + (hit.id ? `#${hit.id}` : '') + (hit.classList[0] ? `.${hit.classList[0]}` : '') : undefined;
                return { selector, top: r ? r.top : null, bottom: r ? r.bottom : null, floor, coveredBy,
                    ok: !!r && !coveredBy && r.top >= viewportTop - 0.5 && r.bottom <= floor + 0.5 };
            });
            if (probes.inView.some((v) => !v.ok)) failed.push('inView');
        }
        return { scene: def.name, ok: failed.length === 0, rev: rev++, loads, failed, probes, paint: paintRect(def), reminderSlot: qa.reminderSlot, euRegister: qa.euRegister,
            flow: def.flow ? flowState(def) : undefined, vaultAudit: qa.vaultAudit };
    }

    // The EU register check on this shell (bd med-3u28.4, twin of Android's
    // eu-register.mjs): `want` is the choice Settings must have stored (a
    // relaunch keeps it). "us": local mode has no RxNav, so after the editor's
    // name commit (the scene's steps before) nothing checks and nothing loads.
    // "eu": opens the editor, commits the name and presses "Check name", timing the real
    // first load to the chip with a 50 ms timer probe (its worst lateness is
    // the freeze proxy; WebKit has no longtask entries and no heap API, so
    // memory is the runner's WebContent RSS log, matched by the epoch ms
    // here), counts the loader's asset fetches, checks the cache entry, then
    // measures the phases apart.
    async function euRegister(want) {
        const ASSET = '/static/data/ema-article57-rev90-v1.json';
        // The settings record's med_register (bd med-3u28.6), as the Settings row reads it.
        const settings = await window.apiCall('/api/settings');
        const register = settings && settings.med_register === 'eu' ? 'eu' : 'us';
        if (register !== want) throw new Error(`euRegister: the stored choice is ${register}, want ${want}`);
        const epoch = () => Math.round(window.performance.timeOrigin + window.performance.now()); // the page clock is pinned
        const emaCaches = async () => {
            try { return (await window.caches.keys()).filter((n) => n.startsWith('medtracker-ema-')); } catch (e) { return String((e && e.message) || e); }
        };
        const r = { register, secure: window.isSecureContext, cacheApi: typeof window.caches !== 'undefined', cachesBefore: await emaCaches() };
        if (want === 'us') {
            await sleep(3000); // a check would have painted by now
            r.check = await window.apiCall(`/api/medications/ema-check?name=Candecor`);
            r.euSlot = visible(document.getElementById('med-eu-slot'));
            r.rxChip = visible(document.getElementById('med-rx-display'));
            r.cachesAfter = await emaCaches();
            return r;
        }
        let maxLag = 0, stop = false;
        const probe = () => {
            const t = window.performance.now();
            setTimeout(() => { maxLag = Math.max(maxLag, window.performance.now() - t - 50); if (!stop) probe(); }, 50);
        };
        // Counts the loader's asset requests (it calls globalThis.fetch per
        // request): 1 = read from the bundle, 0 = served by its cache.
        const realFetch = window.fetch;
        let assetFetches = 0;
        window.fetch = function (input, ...rest) {
            if (String((input && input.url) || input).includes('/static/data/ema-')) assetFetches++;
            return realFetch.call(this, input, ...rest);
        };
        r.storedBefore = await cacheHit(ASSET);
        // The editor's own path: open it, commit the name, press "Check name", wait for the chip.
        probe();
        r.firstAt = epoch();
        const t0 = window.performance.now();
        window.switchTab('meds');
        window.showAddModal();
        await until(() => document.getElementById('med-name'), STEP_MS, 'editor');
        const input = document.getElementById('med-name');
        input.value = 'Candecor';
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        input.dispatchEvent(new window.Event('change', { bubbles: true }));
        // ER14 (bd med-w6gx.37): opening and naming load nothing; the button does.
        await until(() => document.getElementById('med-eu-check'), STEP_MS, 'Check name');
        if (assetFetches) throw new Error('euRegister: the register loaded before "Check name"');
        document.getElementById('med-eu-check').click();
        let progress = false;
        const end = Date.now() + 60000;
        while (!visible(document.getElementById('med-eu-chip'))) {
            if (document.querySelector('#med-eu-slot .wg-meter')) progress = true;
            if (document.getElementById('med-eu-retry')) throw new Error('euRegister: the editor shows "Couldn\'t load"');
            if (Date.now() > end) throw new Error('euRegister: no EU chip in 60 s');
            await sleep(20);
        }
        r.first = { ms: Math.round(window.performance.now() - t0), progress, chip: document.getElementById('med-eu-chip').textContent.trim() };
        await sleep(200);
        stop = true;
        window.fetch = realFetch;
        r.first.maxTimerLagMs = Math.round(maxLag);
        r.firstEnd = epoch();
        r.assetFetches = assetFetches;
        r.cachesAfter = await emaCaches();
        // The loader answers before its cache write lands: give it 5 s.
        r.stored = false;
        for (let i = 0; i < 50 && !r.stored; i++) {
            r.stored = await cacheHit(ASSET);
            if (!r.stored) await sleep(100);
        }
        if (!/Candesartan/.test(r.first.chip)) throw new Error(`euRegister: chip ${r.first.chip}`);
        // Phases on their own copy, after the app's check (Android measures them first, on a page it then reloads).
        r.phasesAt = epoch();
        const p0 = window.performance.now();
        const text = await (await window.fetch(ASSET, { cache: 'no-store' })).text();
        const p1 = window.performance.now();
        const data = JSON.parse(text);
        const p2 = window.performance.now();
        const { createEMACatalogue } = await import('/domain/ema-catalogue.js');
        const p3 = window.performance.now();
        const candecor = createEMACatalogue(data).exact('Candecor').candidates.length;
        const p4 = window.performance.now();
        r.phases = { fetchDecodeMs: Math.round(p1 - p0), parseMs: Math.round(p2 - p1), indexMs: Math.round(p4 - p3), chars: text.length, rows: data.rows.length, candecor };
        // Not stored: why? The loader swallows its put error, so repeat its
        // put (same key, same body) and a tiny one, and report each outcome.
        if (!r.stored) {
            const put = async (key, body) => {
                try {
                    const cache = await window.caches.open('medtracker-ema-rev90-v1');
                    await cache.put(key, new window.Response(body, { headers: { 'Content-Type': 'application/json' } }));
                    return (await cache.match(key)) ? 'ok' : 'no entry after put';
                } catch (e) { return `${(e && e.name) || 'Error'}: ${(e && e.message) || e}`; }
            };
            r.putProbe = { small: await put('/qa/ema-put-probe', '{}'), asset: await put(ASSET, text) };
            try { await (await window.caches.open('medtracker-ema-rev90-v1')).delete('/qa/ema-put-probe'); } catch (_) { /* probe only */ }
            try { r.storageEstimate = await window.navigator.storage.estimate(); } catch (_) { /* no estimate */ }
        }
        r.phasesEnd = epoch();
        return r;
    }

    // An entry for the asset in the loader's cache (not just its name: the
    // loader opens the cache before the write).
    async function cacheHit(url) {
        try {
            const cache = await window.caches.open('medtracker-ema-rev90-v1');
            return !!(await cache.match(url));
        } catch (_) { return false; }
    }

    // Where the scene's last ready element shows, in points of the web view
    // (visual viewport): XCUITest shoots only once that region of the screen
    // holds painted content, not the blank boot frame (bd med-y5xx.11).
    function paintRect(def) {
        const sel = (def.ready || [])[(def.ready || []).length - 1];
        const el = sel && firstVisible(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const vv = window.visualViewport;
        const top = visibleTop(vv); // client rect space differs per engine (med-m1x5)
        const width = vv ? vv.width : window.innerWidth;
        const height = vv ? vv.height : window.innerHeight;
        const x0 = Math.max(r.left, 0);
        let y0 = Math.max(r.top, top);
        const x1 = Math.min(r.right, width);
        let y1 = Math.min(r.bottom, top + height);
        // Fixed/sticky bars (tab bar, app bar, subnav, banners) paint over the
        // element; sample only what they leave uncovered (bd med-2sh9).
        for (const bar of document.querySelectorAll('.wg-tabbar, .wg-appbar, .wg-subnav, .wg-banners')) {
            if (!/fixed|sticky/.test(getComputedStyle(bar).position)) continue;
            const b = bar.getBoundingClientRect();
            if (b.right <= x0 || b.left >= x1 || b.bottom <= y0 || b.top >= y1) continue;
            // Only a bar that actually paints on top there: a sheet above the
            // tab bar leaves its content visible.
            const hit = document.elementFromPoint((Math.max(x0, b.left) + Math.min(x1, b.right)) / 2, (Math.max(y0, b.top) + Math.min(y1, b.bottom)) / 2);
            if (!hit || !bar.contains(hit)) continue;
            if (b.top + b.bottom < y0 + y1) y0 = Math.max(y0, b.bottom);
            else y1 = Math.min(y1, b.top);
        }
        if (x1 - x0 < 4 || y1 - y0 < 4) return null;
        const s = (vv && vv.scale) || 1;
        const round = (n) => Math.round(n * s);
        return { x: round(x0), y: round(y0 - top), w: round(x1 - x0), h: round(y1 - y0) };
    }

    // A flow scene's page state (bd med-sz4k.6.1, `flow` in scenes.json): what
    // FlowQA asserts on, read from the DOM the user sees, plus `targets`: the
    // on-screen rect (web view points, as paintRect) of each named element,
    // for a native tap. A target is a selector, or {sel, text, inner}: the
    // first visible `sel` whose text contains `text`, then its `inner` match.
    function flowState(def) {
        const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : null);
        const all = (sel) => Array.from(document.querySelectorAll(sel)).filter(visible);
        const find = (t) => {
            if (typeof t === 'string') return firstVisible(t);
            const host = all(t.sel).find((el) => !t.text || text(el).includes(t.text));
            return host && t.inner ? Array.from(host.querySelectorAll(t.inner)).find(visible) || null : host || null;
        };
        const targets = {};
        for (const [name, t] of Object.entries(def.targets || {})) {
            const el = find(t);
            // A field's value too: what native typing put there.
            if (el) targets[name] = { ...screenRect(el), value: /^(INPUT|TEXTAREA)$/.test(el.tagName) ? el.value : undefined };
        }
        const kcal = firstVisible('#food-macros-card-kcal');
        return {
            tab: window.AppStore && window.AppStore.get('currentTab'),
            today: localDate(new Date()),
            clock: new Date().toTimeString().slice(0, 5),
            modals: all('mt-modal').map((m) => m.id),
            nextUp: all('[data-section="next-up"] .wg-row').map(text),
            focus: all('#med-timeline-list .wg-tl-focus .wg-timeline__row').map((r) => ({ occIds: r.dataset.occIds, medIds: r.dataset.medIds, state: r.dataset.state, text: text(r) })),
            focusMore: text(firstVisible('#med-timeline-list .wg-tl-focus .wg-tl-focus__label .wg-meta')), // "+N more pending"
            timeline: all('#med-timeline-list .wg-timeline__row').map((r) => ({ medIds: r.dataset.medIds, state: r.dataset.state, date: r.dataset.localDate, text: text(r) })),
            foodKcal: kcal ? text(kcal) : null,
            food: all('#food-list .wg-food-item-row .wg-row__title').map(text),
            fuel: all('#today-content [data-section="fuel"] .wg-stat__value').map(text),
            bp: all('#bp-list .wg-bp-reading-row').map((r) => ({ id: r.dataset.readingId, text: text(r) })),
            weight: all('#weight-list .wg-weight-history-row').map((r) => ({ id: r.dataset.weightId, text: text(r) })),
            session: sessionState(),
            foodDay: qa.memo.food ? { ...foodDayState(), head: foodSpot('.wg-section__head'), row: foodSpot('.wg-food-item-row'), more: foodSpot('.wg-swipe__more'), bar: screenRect(firstVisible('.wg-tabbar')) } : null,
            memo: { ...qa.memo, food: undefined }, // in foodDay
            targets,
        };
    }

    // The page of an engine without scrollend: no event, and 'onscrollend' in
    // window is false.
    function hideScrollend() {
        window.addEventListener('scrollend', (e) => e.stopImmediatePropagation(), true);
        for (let o = window; o; o = Object.getPrototypeOf(o)) delete o.onscrollend;
        if ('onscrollend' in window) throw new Error('onscrollend is still there');
    }

    // The Food log's day strip as the user sees it (bd med-v7g8). Days are counted
    // back from today: `date` is the day in the data (the date filter), `list` the day
    // of the rows on the page (null: none, 'mixed': of two days), `pos` where the
    // strip stands in widths (1 = the day shown).
    qa.foodDay = foodDayState;
    function foodDayState() {
        const strip = document.getElementById('food-days');
        if (!strip || !qa.memo.food) return null;
        const back = (ymd) => Math.round((new Date(`${localDate(new Date())}T00:00:00`) - new Date(`${ymd}T00:00:00`)) / 86400000);
        const days = new Set(Array.from(document.querySelectorAll('#food-list .wg-food-item-row .wg-row__value')).map((r) => parseInt(r.textContent, 10) - 100));
        return {
            shown: visible(strip),
            date: back(document.getElementById('food-date-filter').value),
            nav: document.getElementById('food-date-text').textContent,
            list: days.size === 1 ? [...days][0] : days.size ? 'mixed' : null,
            rows: document.querySelectorAll('#food-list .wg-food-item-row').length,
            pos: strip.clientWidth ? +(strip.scrollLeft / strip.clientWidth).toFixed(3) : null,
            boxes: Array.from(strip.children).filter((b) => b.offsetWidth).length,
            neighbours: [strip.firstElementChild.textContent, strip.lastElementChild.textContent],
            top: Math.round(window.scrollY),
            actions: document.querySelectorAll('#food-list .wg-swipe--open').length,
            sheet: !!firstVisible('mt-modal, .wg-sheet, .mt-confirm-modal'),
            trace: qa.memo.food,
        };
    }

    // Where the strip lies in screen pixels, and everything in it (itself included)
    // with a vertical scroll range of its own (Andy, med-mtpw: a strip off the pixel
    // grid with such a box at its end loses the next sideways swipe).
    qa.foodGeometry = () => {
        const strip = document.getElementById('food-days');
        const r = strip.getBoundingClientRect();
        const k = window.devicePixelRatio;
        const own = [strip, ...strip.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight && /auto|scroll|hidden/.test(window.getComputedStyle(e).overflowY) && e.clientHeight);
        return {
            dpr: k, top: +(r.top * k).toFixed(3), height: +(r.height * k).toFixed(3), page: [Math.round(window.scrollY), document.documentElement.scrollHeight - window.innerHeight],
            vertical: own.map((e) => [e.id || String(e.className), e.scrollHeight - e.clientHeight, window.getComputedStyle(e).overflowY]),
        };
    };

    // For a native touch: the middle one of the elements a finger can reach.
    function foodSpot(sel) {
        const all = Array.from(document.querySelectorAll(`#food-list ${sel}`)).filter(visible).map((e) => screenRect(e))
            .filter((r) => r.y > 130 && r.y + r.h < window.innerHeight - 90);
        return all[Math.floor(all.length / 2)] || null;
    }

    // `logs`: every stored food log of the 15 days, read again each second.
    // `changes`: each day change, [from, to, ms the middle box then stood in view
    // with the rows of the day before, ms with none].
    async function traceFood() {
        const strip = document.getElementById('food-days');
        const t = qa.memo.food = { scrollend: 'onscrollend' in window, logs: null, changes: [], gesture: null };
        qa.foodLogs = async () => {
            const groups = await window.apiCall(`/api/food/log?date=${localDate(new Date())}&days=15`, 'GET') || [];
            return groups.flatMap((g) => g.logs || []).map((l) => [l.id, l.name, l.weight, l.calories, l.eaten_at].join(' ')).sort().join('\n');
        };
        qa.foodSum = (s) => {
            let h = 0;
            for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
            return `${s ? s.split('\n').length : 0} logs, ${h}`;
        };
        const sum = async () => {
            const was = t.logs;
            t.logs = qa.foodSum(await qa.foodLogs());
            if (was && was !== t.logs) qa.again?.();
        };
        await sum();
        window.setInterval(sum, 1000);
        traceTouches(() => strip, () => {});
        // For XCUITest, which can't reach into the page: the first three taps on the
        // title each freeze the page once, 150, 300 and 850 ms from the second scroll
        // event after the next swipe's lift; the fourth tells the page it is offline.
        const freezes = [150, 300, 850];
        t.froze = [];
        document.querySelector('#food-view .wg-appbar__title').addEventListener('click', () => {
            const ms = freezes.shift();
            if (!ms) {
                Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false });
                window.dispatchEvent(new window.Event('offline'));
                t.offline = true;
                return;
            }
            strip.addEventListener('touchend', () => {
                let seen = 0;
                const moved = () => {
                    if (++seen < 2) return;
                    strip.removeEventListener('scroll', moved);
                    window.requestAnimationFrame(() => {
                        t.froze.push([ms, +(strip.scrollLeft / strip.clientWidth).toFixed(2)]);
                        const end = window.performance.now() + ms;
                        while (window.performance.now() < end) { /* the page is busy */ }
                    });
                };
                strip.addEventListener('scroll', moved);
            }, { once: true });
        });
        traceShown(strip, t);
        // TEMPORARY (med-xmt0): the page opens Food again by itself, on four ways.
        const loop = t.loop = { n: 0, sum: {}, bad: [], good: [] };
        let busy = false;
        window.setInterval(async () => {
            if (busy || window.AppStore.get('currentTab') === 'food') return;
            busy = true;
            const pause = (ms) => new Promise((go) => { window.setTimeout(go, ms); });
            const block = (ms) => { const end = window.performance.now() + ms; while (window.performance.now() < end) { /* busy */ } };
            const way = loop.n % 4;
            const hidden = way === 3 ? 20 + Math.round(Math.random() * 200) : 300 + Math.round(Math.random() * 900);
            await pause(hidden);
            window.switchTab('food');
            if (way === 1) block(300);
            if (way === 2) window.requestAnimationFrame(() => window.requestAnimationFrame(() => block(600)));
            await pause(1600);
            const one = foodDayState();
            const trace = t.shown.slice();
            await pause(one.pos === 1 ? 0 : 1500);
            const two = foodDayState();
            const row = { n: loop.n, way, hidden, hiddenAt: t.hiddenAt, date: one.date, list: one.list, pos: [one.pos, two.pos], trace: one.pos === 1 ? trace : t.shown.slice() };
            const sets = trace.filter((e) => e[1] === 'set').length;
            const key = `way ${way}, pos ${one.pos}, sets ${sets}`;
            loop.sum[key] = (loop.sum[key] || 0) + 1;
            if (one.pos !== 1) loop.bad = [...loop.bad.slice(-9), row];
            else if (sets > 1 || loop.good.length < 4) loop.good = [...loop.good.slice(-9), row];
            loop.n += 1;
            while (foodDayState().date !== 3) { window.shiftFoodDate(foodDayState().date > 3 ? 1 : -1); await pause(300); }
            if (two.pos !== 1) { window.switchTab('today'); await pause(300); window.switchTab('food'); await pause(500); }
            qa.again?.();
            busy = false;
        }, 20);
        let date = foodDayState().date;
        let last = window.performance.now();
        let was = 0; // what the frame before left on screen: 2 old rows, 3 none, 0 the right ones
        const frame = () => {
            const now = window.performance.now();
            const s = foodDayState();
            if (was) t.changes.at(-1)[was] += Math.round(now - last);
            if (s.date !== date) {
                t.changes = [...t.changes.slice(-59), [date, s.date, 0, 0]];
                date = s.date;
            }
            was = t.changes.length && s.pos !== null && Math.abs(s.pos - 1) < 0.5 && s.list !== s.date ? (s.list === null ? 3 : 2) : 0;
            last = now;
            const g = window.__swipeTrace.at(-1);
            if (g) t.gesture = { ...g, at: g.at.filter((_, i) => i === g.at.length - 1 || i % Math.ceil(g.at.length / 40) === 0) };
            window.requestAnimationFrame(frame);
        };
        window.requestAnimationFrame(frame);
    }

    // `shown`: what moved the strip since Food was last opened (bd med-xmt0), in px:
    // [ms, 'set', where it stood, where the page put it, where it then stood],
    // [ms, 'scroll' | 'scrollend' | a touch event, where it stands], and [ms, 'at', where]
    // for each frame it stands elsewhere than the frame before. `hiddenAt`: its last place before.
    function traceShown(strip, t) {
        const own = Object.getOwnPropertyDescriptor(window.Element.prototype, 'scrollLeft');
        const at = () => Math.round(own.get.call(strip) * 10) / 10;
        let from = window.performance.now();
        let was = at();
        t.shown = [];
        const note = (...what) => { if (t.shown.length < 60) t.shown.push([Math.round(window.performance.now() - from), ...what]); };
        const open = () => {
            if (was !== null || !strip.clientWidth) return;
            from = window.performance.now();
            t.shown = [];
            was = undefined;
        };
        Object.defineProperty(strip, 'scrollLeft', {
            configurable: true,
            get: () => own.get.call(strip),
            set: (v) => { open(); const old = at(); own.set.call(strip, v); note('set', old, v, at()); },
        });
        for (const type of ['scroll', 'scrollend', 'touchstart', 'touchend', 'touchcancel']) {
            window.addEventListener(type, (e) => { if (e.target === strip || type.startsWith('touch')) { open(); note(type, at()); } }, { capture: true, passive: true });
        }
        const frame = () => {
            open();
            const now = strip.clientWidth ? at() : null;
            if (now === null && was !== null) t.hiddenAt = was;
            if (now !== was && now !== null) note('at', now);
            was = now;
            window.requestAnimationFrame(frame);
        };
        frame();
    }

    // Entries right after a day swipe, for XCUITest (Android's twin reads the page
    // itself: android/qa/scenarios/food-swipe-entries.mjs). The finger swipes and
    // taps a row, its More or Add; what that opens is finished here through its own
    // buttons, then all stored logs are compared with those before. `down` is what
    // the finger came down on: the visible date (days back) and the row's text. An
    // edit or a delete must be of that day, an added entry at the day and time its
    // sheet shows. Every third Add picks a time by hand. The title: a first tap
    // slows every food read by 700 ms, a second one tells the page it is offline.
    // `busy`: the entry being finished; the finger must not come again meanwhile.
    // `nav`: when Save was pressed, the page went back or a tab opened (ms); an own
    // back() the app got its answer to is "answered", any other one "popstate".
    // `taps`: fingers that came down and up on the strip or Add without moving, and
    // `beats`: seconds this page has run: a frozen page's report is old, not idle.
    // `logs`: what is stored by the entries counted in `n`, to compare with t.logs.
    async function foodGate(t) {
        const sleep = (ms) => new Promise((go) => { window.setTimeout(go, ms); });
        const el = (id) => document.getElementById(id);
        const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        const back = (d) => Math.round((midnight(new Date()) - midnight(d)) / 86400000);
        const readDay = (text) => { // "dd.mm" on the page
            const m = /(\d\d)\.(\d\d)/.exec(text);
            for (let n = 0; m && n < 40; n++) {
                const d = new Date();
                d.setDate(d.getDate() - n);
                if (d.getDate() === +m[1] && d.getMonth() + 1 === +m[2]) return n;
            }
            return null;
        };
        const lines = async () => (await qa.foodLogs()).split('\n');
        const when = (line) => { const d = new Date(line.split(' ').at(-1)); return [back(d), d.getHours() * 60 + d.getMinutes()]; };
        const shut = (id) => el(id).classList.contains('hidden');
        const menu = () => document.querySelector('#food-list .wg-menu:not([hidden]) .wg-menu__item--danger');
        const g = t.gate = { n: 0, bad: [], last: null, busy: null, nav: [], taps: 0, beats: 0 };
        window.setInterval(() => { g.beats += 1; qa.again?.(); }, 1000);
        const spot = (e) => el('food-days').contains(e.target) || !!e.target.closest('#add-food-inline-btn');
        let still = false;
        window.addEventListener('touchstart', (e) => { still = spot(e); }, { capture: true, passive: true });
        window.addEventListener('touchmove', () => { still = false; }, { capture: true, passive: true });
        window.addEventListener('touchend', () => { if (still) g.taps += 1; still = false; }, { capture: true, passive: true });
        const note = (what) => { g.nav = [...g.nav.slice(-29), [Math.round(window.performance.now()), what]]; };
        const goBack = window.History.prototype.back;
        window.History.prototype.back = function back() { note('back()'); return goBack.call(this); };
        window.addEventListener('popstate', () => note('popstate'), true);
        const stop = window.Event.prototype.stopImmediatePropagation;
        window.Event.prototype.stopImmediatePropagation = function stopNow() {
            if (this.type === 'popstate') note('answered');
            return stop.call(this);
        };
        new window.MutationObserver(() => note(`tab ${window.AppStore.get('currentTab')}`)).observe(el('food-view'), { attributes: true, attributeFilter: ['class'] });
        let slow = 0;
        const real = window.apiCall;
        window.apiCall = async (url, method = 'GET', ...rest) => {
            if (slow && method === 'GET' && url.startsWith('/api/food/')) await sleep(slow);
            return real(url, method, ...rest);
        };
        document.querySelector('#food-view .wg-appbar__title').addEventListener('click', () => {
            if (!slow && !t.offline) { slow = 700; return; }
            slow = 0;
            Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false });
            window.dispatchEvent(new window.Event('offline'));
            t.offline = true;
        });
        let down = null;
        window.addEventListener('touchstart', (e) => {
            if (spot(e)) {
                const row = e.target.closest('.wg-food-item-row');
                down = {
                    day: readDay(el('food-date-text').textContent), pos: foodDayState().pos,
                    row: row && [row.querySelector('.wg-row__title').textContent.trim(), parseInt(row.querySelector('.wg-row__value').textContent, 10)],
                };
            }
        }, { capture: true, passive: true });

        let stored = await lines();
        g.logs = qa.foodSum(stored.join('\n'));
        let adds = 0;
        const finish = async (op) => {
            const under = readDay(el('food-date-text').textContent);
            const e = { id: `${op[0].toUpperCase()}${g.n + 1}`, op, down };
            const bad = (why) => { e.why = (e.why ? `${e.why}; ` : '') + why; };
            if (op === 'delete') {
                await sleep(300);
                if (!menu()) return; // drawn anew, the menu went with it: the finger comes again
                menu().click();
            } else {
                if (op === 'add') {
                    if (++adds % 3 === 0) {
                        const at = new Date();
                        at.setDate(at.getDate() - 2);
                        el('food-add-datetime').value = `${localDate(at)}T12:30`;
                        el('food-add-datetime').dispatchEvent(new window.Event('change', { bubbles: true }));
                    }
                    const sheetDay = () => `${el('food-add-title').textContent} ${el('food-add-time-label').textContent.replace(/\d\d:\d\d/, '')}`; // another day is the title (med-26wb)
                    const label = sheetDay();
                    await sleep(6000); // the test swipes over the open sheet
                    if (sheetDay() !== label) bad('the sheet changed its day');
                    el('food-add-manual-btn').click();
                }
                await sleep(1000);
                const put = (id, v) => { el(id).value = v; el(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
                put('food-name', e.id);
                if (op === 'add') for (const [f, v] of [['weight', 100], ['carbs', 10], ['protein', 10], ['fat', 1]]) put(`food-${f}`, v);
                e.sheet = el('food-datetime-label').textContent;
                if (readDay(el('food-date-text').textContent) !== (op === 'add' ? under : down.day)) bad('the day changed under the open sheet');
                note(`save ${e.id}`);
                el('food-modal-save-btn').click();
            }
            const same = stored.join('\n');
            let now = stored;
            for (let i = 0; i < 30 && now.join('\n') === same; i++) { await sleep(500); now = await lines(); }
            await sleep(700); // a second write would show here
            now = await lines();
            const gone = stored.filter((l) => !now.includes(l));
            const added = now.filter((l) => !stored.includes(l));
            if (op === 'add') {
                const hm = /(\d\d):(\d\d)/.exec(e.sheet);
                const says = [/Today/.test(e.sheet) ? 0 : /Yesterday/.test(e.sheet) ? 1 : readDay(e.sheet), hm && +hm[1] * 60 + +hm[2]];
                e.stored = added[0] && when(added[0]);
                if (gone.length || added.length !== 1) bad('not exactly one entry added');
                else if (`${e.stored}` !== `${says}`) bad('not at the day and time the sheet shows');
                else if (adds % 3 && e.stored[0] !== under) bad('not on the day on screen'); // every third picks another day
            } else {
                // No row: a slow list was drawn between the finger's down and up; the stored day decides.
                const rows = stored.filter((l) => down.row && l.includes(` ${down.row[0]} `) && Math.round(+l.split(' ').at(-2)) === down.row[1]);
                if (down.row && !rows.length || rows.some((l) => when(l)[0] !== down.day)) bad('the row under the finger is of another day than the date on screen');
                e.stored = gone[0] && when(gone[0]);
                if (gone.length !== 1 || added.length !== (op === 'edit' ? 1 : 0)) bad('not exactly one entry changed');
                else if (e.stored[0] !== down.day) bad('of another day than the one on screen');
                else if (op === 'edit' && `${when(added[0])}` !== `${e.stored}`) bad('the edit moved the entry');
            }
            if (e.why) g.bad.push({ ...e, gone, added });
            stored = now;
            g.logs = qa.foodSum(stored.join('\n'));
            g.last = e;
            g.n += 1;
        };
        (async () => {
            for (;;) {
                await sleep(200);
                const op = !shut('food-add-sheet') ? 'add' : !shut('food-modal') ? 'edit' : menu() ? 'delete' : null;
                if (!op) continue;
                g.busy = op;
                qa.again?.(); // nothing else on the page may change: the report would stay old
                await finish(op);
                // Stored, but the app closes the sheet only later on a slow phone: still
                // the same one, not another entry (run 51474045746).
                while (!shut('food-add-sheet') || !shut('food-modal')) await sleep(200);
                g.busy = null;
                qa.again?.();
            }
        })();
    }

    // The open workout session as the user sees it (bd med-gvp5). `box` is the
    // box in view (null between two), `filled` the ones with content, `live`
    // the ones that are not inert.
    qa.session = sessionState;
    function sessionState() {
        const st = window.WorkoutSessionsState;
        const strip = document.querySelector('#workout-session-logs > .wg-session-strip');
        if (!st || !st.ui || !strip) return null;
        const boxes = Array.from(strip.children);
        const box = visible(strip) ? boxes.findIndex((b) => Math.abs(b.getBoundingClientRect().left - strip.getBoundingClientRect().left) <= 1) : -1;
        const idx = (ok) => boxes.map((b, i) => (ok(b) ? i : -1)).filter((i) => i >= 0);
        return {
            open: visible(document.getElementById('workout-session-modal')),
            current: st.ui.addStep ? boxes.length - 1 : st.ui.current,
            box: box < 0 ? null : box,
            name: box < 0 ? null : (boxes[box].querySelector('.wg-ex__name') || {}).textContent,
            top: box < 0 ? null : Math.round(boxes[box].scrollTop),
            room: box < 0 ? null : boxes[box].scrollHeight - boxes[box].clientHeight,
            filled: idx((b) => b.firstChild), live: idx((b) => !b.hasAttribute('inert')),
            sets: st.logs.map((l) => (l.sets || []).length),
            done: st.logs.map((l) => (l.sets || []).map((s) => Object.entries(s).sort().map((e) => e.join('=')).join(' ')).join(' | ')), // every field; an added set only appends
            notes: st.logs.map((l) => l.notes || ''),
            rest: visible(document.getElementById('workout-session-rest')),
            prompt: !!firstVisible('.mt-confirm-modal'),
            strip: qa.memo.strip,
        };
    }

    // Per frame while the strip is off a box start: how many frames, and in
    // how many of them a box in view was empty. `path`: each box it stood on,
    // with the exercise shown there. `touches`: ms between finger-downs.
    // `ticks`: every click a set's tick got, so a set that changed without a
    // meant tap shows whether a touch pressed it; `ignored`: the ones the app
    // stopped because the strip was moving. `off`: px between the strip and
    // the exercise at each finger-down.
    // A tap on the session's title holds the strip 10 px off its exercise for
    // 12 s: XCUITest can't touch within a real movement (about 2 s between
    // touches), so this is how a real tap meets a strip that isn't standing.
    // Without scrollend the first tap leaves it 0.3 of a width off instead, with
    // no snap until it stands again: where Chromium 113 stops when it drops its
    // own snap. Only the app can bring it back from there.
    // `settled`: ms from the last scroll event to each change of the exercise
    // by a swipe: without scrollend never less than the app's quiet time.
    // `clicks`: the pointerId each click carried. `gesture`: the last touch, traceTouches.
    function traceStrip() {
        const t = qa.memo.strip = { scrollend: 'onscrollend' in window, frames: 0, blank: 0, path: [], touches: [], off: [], ticks: [], ignored: [], settled: [], clicks: [] };
        const live = () => document.querySelector('#workout-session-logs > .wg-session-strip');
        const touch = traceTouches(live, () => changed());
        let titleTaps = 0;
        let parked = false;
        let current = 0;
        let clicked = false; // since the last finger-down: then the change was a button's
        document.addEventListener('click', (e) => {
            clicked = true;
            t.clicks = [...t.clicks.slice(-5), `${e.pointerType || 'no type'} ${e.pointerId === undefined ? 'no pointerId' : e.pointerId}`];
        }, { capture: true });
        let down = 0;
        let ticked = null;
        document.addEventListener('click', (e) => {
            const tick = e.target.closest && e.target.closest('.wg-session-strip .wg-set__done');
            ticked = null;
            if (!tick) return;
            const card = tick.closest('.wg-session-strip__box');
            ticked = `exercise ${Array.from(card.parentNode.children).indexOf(card)}, set ${Array.from(card.querySelectorAll('.wg-set__done')).indexOf(tick)}, ${Math.round(window.performance.now()) - down} ms after finger-down`;
            t.ignored.push(ticked);
        }, { capture: true });
        document.addEventListener('click', () => { if (ticked) t.ticks.push(t.ignored.pop()); }); // it got through
        document.addEventListener('touchstart', () => {
            const now = Math.round(window.performance.now());
            t.touches = [...t.touches.slice(-5), now - down];
            down = now;
            clicked = false;
            const s = live();
            const k = (sessionState() || {}).current;
            t.off = [...t.off.slice(-5), s && s.children[k] ? Math.round(s.scrollLeft - s.children[k].offsetLeft) : null];
        }, { passive: true, capture: true });
        document.getElementById('workout-session-modal-heading').addEventListener('click', () => {
            const s = live();
            const at = s.children[sessionState().current].offsetLeft;
            const end = window.performance.now() + 12000;
            s.style.scrollSnapType = 'none';
            if (!t.scrollend && !titleTaps++) {
                s.scrollLeft = at + Math.round(s.clientWidth * 0.3);
                parked = true;
                return;
            }
            const hold = () => {
                if (window.performance.now() > end) { s.style.scrollSnapType = ''; return; }
                s.scrollLeft = at + 10 + (Math.round(window.performance.now() / 100) % 2); // keeps the scroll events coming
                window.requestAnimationFrame(hold);
            };
            hold();
        });
        // Also asked before each scroll event counts: one that follows the change in
        // the same frame is not the movement the change waited for.
        const changed = () => {
            const ui = window.WorkoutSessionsState.ui || {};
            const now = ui.addStep ? 'next' : ui.current;
            if (now === undefined || now === current) return;
            current = now;
            if (!clicked) t.settled = [...t.settled.slice(-11), Math.round(window.performance.now() - touch.moved)];
        };
        const frame = () => {
            if (qa.memo.strip !== t) return;
            const strip = live();
            changed();
            if (parked && sessionState().box !== null) { parked = false; strip.style.scrollSnapType = ''; }
            const g = window.__swipeTrace.at(-1);
            if (g) t.gesture = { ...g, path: undefined, at: g.at.filter((_, i) => i === g.at.length - 1 || i % Math.ceil(g.at.length / 40) === 0) };
            if (strip && strip.clientWidth) {
                const view = strip.getBoundingClientRect();
                const seen = Array.from(strip.children).map((b, i) => ({ b, i, r: b.getBoundingClientRect() }))
                    .filter(({ r }) => r.right > view.left + 1 && r.left < view.right - 1);
                if (seen.some(({ b }) => !b.firstChild)) t.blank++;
                if (seen.length > 1) t.frames++;
                else if (seen.length === 1) {
                    const at = `${seen[0].i} ${(seen[0].b.querySelector('.wg-ex__name') || {}).textContent}`;
                    if (t.path.at(-1) !== at) t.path = [...t.path.slice(-11), at];
                }
            }
            window.requestAnimationFrame(frame);
        };
        window.requestAnimationFrame(frame);
    }

    // window.__swipeTrace: what each touch was for the page. `ms`: its real length;
    // `at`: [ms since the finger-down, where the strip stood in widths], per frame
    // until 2.5 s after the lift; `still`: how long the strip hadn't moved before
    // the finger-down, from the two events' own times, as the app decides (bd
    // med-iyim); `heard`: the same by the clock when the page got them;
    // `late`: how long after its own time the page got the finger-down, never
    // negative unless another clock stamped it; `end` and `pointer`: touchend or touchcancel, pointerup or
    // pointercancel; `path`: [event, ms since the finger-down, x, y] of each touch event;
    // `click`: the click it became, if any. Returns when the strip last moved; `before`
    // runs ahead of each move.
    function traceTouches(live, before) {
        const all = (window.__swipeTrace = []);
        const seen = { moved: 0, stamp: 0, left: null };
        const on = { passive: true, capture: true };
        let id = null; // pointerdown comes ahead of its touchstart
        let still = 0;
        let late = 0;
        window.addEventListener('pointerdown', (e) => {
            id = e.pointerId;
            still = Math.floor((e.timeStamp - seen.stamp) * 10) / 10;
            late = Math.round((window.performance.now() - e.timeStamp) * 10) / 10;
        }, on);
        window.addEventListener('click', (e) => {
            const g = e.pointerId > 0 && all.findLast((x) => x.id === e.pointerId);
            if (g) g.click = { on: String(e.target.className), field: e.target.dataset.field, x: Math.round(e.clientX), y: Math.round(e.clientY) };
        }, on);
        window.addEventListener('scroll', (e) => {
            if (e.target !== live()) return;
            before();
            seen.moved = window.performance.now();
            if (e.target.scrollLeft === seen.left) return;
            seen.left = e.target.scrollLeft;
            seen.stamp = e.timeStamp;
        }, on);
        window.addEventListener('scrollend', (e) => { if (e.target === live() && all.length) all.at(-1).scrollendAt = Math.round(window.performance.now() - all.at(-1).t0); }, on);
        for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { if (all.length) all.at(-1).pointer = type; }, on);
        window.addEventListener('touchstart', (e) => {
            const from = window.performance.now();
            const g = { t0: Math.round(from), ms: null, moves: 0, dx: 0, on: String(e.target.className), at: [], still, late, heard: Math.round(from - seen.moved), end: null, pointer: null, id, path: [] };
            const x = e.touches[0].clientX;
            const log = (m) => { const p = m.changedTouches[0]; g.path.push([m.type, Math.round(m.timeStamp - e.timeStamp), Math.round(p.clientX), Math.round(p.clientY)]); };
            log(e);
            all.push(g);
            const move = (m) => { g.moves++; g.dx = Math.round(m.changedTouches[0].clientX - x); log(m); };
            const end = (m) => {
                log(m);
                g.ms = Math.round(m.timeStamp - e.timeStamp);
                g.end = m.type;
                g.endAt = Math.round(window.performance.now() - from); // when the page got it
                window.removeEventListener('touchmove', move, on);
                window.removeEventListener('touchend', end, on);
                window.removeEventListener('touchcancel', end, on);
            };
            window.addEventListener('touchmove', move, on);
            window.addEventListener('touchend', end, on);
            window.addEventListener('touchcancel', end, on);
            let last = 0;
            const sample = () => {
                const s = live();
                const now = Math.round(window.performance.now() - from);
                g.gap = Math.max(g.gap || 0, now - last); // the longest time between two frames
                last = now;
                const pos = s && s.clientWidth ? +(s.scrollLeft / s.clientWidth).toFixed(2) : null;
                if (!g.at.length || g.at.at(-1)[1] !== pos) g.at.push([now, pos]);
                if (all.at(-1) === g && (g.ms === null || now < g.ms + 2500)) window.requestAnimationFrame(sample);
            };
            sample();
        }, on);
        return seen;
    }

    // An element's rect in points of the web view's visible area (as paintRect).
    function screenRect(el) {
        const r = el.getBoundingClientRect();
        const vv = window.visualViewport;
        const top = visibleTop(vv);
        const s = (vv && vv.scale) || 1;
        return { x: Math.round(r.left * s), y: Math.round((r.top - top) * s), w: Math.round(r.width * s), h: Math.round(r.height * s) };
    }

    function lostReady(def) {
        return (def.ready || []).filter((sel) => !firstVisible(sel));
    }

    function publish(r) {
        let node = document.getElementById('wg-qa-ready');
        if (!node) {
            node = document.createElement('div');
            node.id = 'wg-qa-ready';
            node.setAttribute('role', 'status');
            node.className = 'wg-qa-hidden';
        }
        // WebKit drops everything outside an open aria-modal (mt-modal pages,
        // sheets) from the accessibility tree, so XCUITest would lose the
        // node: keep it inside the one that holds focus, else the last shown.
        const focused = document.activeElement;
        const host = (focused && focused.closest && focused.closest('[aria-modal="true"]'))
            || Array.from(document.querySelectorAll('[aria-modal="true"]')).filter(visible).at(-1) || document.body;
        if (node.parentNode !== host) host.appendChild(node);
        node.setAttribute('aria-label', JSON.stringify(r));
        qa.report = r;
    }

    function watch(def) {
        let timer;
        const again = () => {
            if (window.__wgQA !== qa) return; // a later run (tests re-eval the driver) owns the node
            clearTimeout(timer);
            timer = setTimeout(() => publish(report(def)), 150);
        };
        qa.again = again;
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', again);
            window.visualViewport.addEventListener('scroll', again);
        }
        ['focusin', 'focusout', 'input'].forEach((t) => document.addEventListener(t, again, true));
        // A flow scene's state is DOM text: re-read it on any change (bd med-sz4k.6.1).
        // Not the driver's own nodes (probe's marker, the report node): those would loop.
        if (def.flow && window.MutationObserver) {
            const own = (n) => n.nodeType === 1 && (n.id === 'wg-qa-ready' || n.hasAttribute('data-wg-qa'));
            new window.MutationObserver((records) => {
                if (records.some((r) => ![...r.addedNodes, ...r.removedNodes].every(own) || (r.type === 'characterData' && !own(r.target.parentNode || r.target))))
                    again();
            }).observe(document.body, { subtree: true, childList: true, characterData: true });
            // A native drag scrolls the page: target rects move with it.
            document.addEventListener('scroll', again, true);
        }
        // Tab / sub-tab switches flip classes and [hidden]: re-check readiness.
        if (window.MutationObserver) {
            new window.MutationObserver(again).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
            // Re-check asserted values when a view re-renders after the initial report.
            // Observe its content container, not body: probe() adds a temporary body marker.
            const anchor = def.rendered && firstVisible((def.ready || []).at(-1));
            if (anchor && anchor.parentElement) {
                new window.MutationObserver(again).observe(anchor.parentElement, { subtree: true, childList: true, characterData: true });
            }
        }
    }

    async function getJSON(url) {
        // A copy every time: the seeds push into the fixture, and the injected
        // files (and the jsdom suite's parsed fixture) outlive one seed.
        const files = window.__wgQAFiles; // injected (cloud pass): the cloud serves no /qa/*
        if (files && files[url]) return JSON.parse(JSON.stringify(files[url]));
        const res = await window.fetch(url);
        if (!res.ok) throw new Error(`${url}: ${res.status}`);
        return JSON.parse(JSON.stringify(await res.json()));
    }

    function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

    async function until(fn, ms, what) {
        const end = Date.now() + ms;
        for (;;) {
            if (fn()) return;
            if (Date.now() > end) throw new Error(`timeout: ${what}`);
            await sleep(50);
        }
    }
}());
