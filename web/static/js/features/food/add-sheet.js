// ====================================
// FOOD ADD SHEET — kit F4–F7 (med-xso6.17)
// ====================================
//
// Owns #food-add-sheet, the one place food gets logged from:
//   - home: search (local foods first, the food database on request); each
//     result shows its starting portion and a + that logs it, a row tap
//     opens three portion chips + a grams field (kit PS1–PS6, med-8npm.2;
//     the chips are food.search's `portions`) and an "Add 150 g · 248 kcal"
//     primary; Scan /
//     Photo / Describe tiles; Recent items that re-log in one tap;
//     "Enter manually" hands off to the manual form (#food-modal, log.js)
//   - describe: free text + a meal pick preset from the time → Estimate
//   - review: the AI's parsed items (photo or describe) before anything is
//     saved. Rows are editable, uncertain ones carry a warn chip; Log commits
//     them through CloudFoodAI.logParsedItems, then the Undo toast follows.
// The time chip (hidden datetime-local + showPicker) replaces the datetime
// field; null means "now" at the moment of the write. A time on another day
// than today makes that day the sheet's title and adds the meal row to the
// home view (kit FD2–FD5, med-26wb).
//
// Entry points (window.FoodLog.addSheet): open({view, eatenAt,
// pageDay}), startPhotoReview(file, eatenAt, pageDay) — photo.js, and onScan(rawText, numeric)
// — scanner.js when the manual form is not the one scanning.
//
// One Log sheet (kit LS1–LS4): Today's Log opens it with
// open({ from: 'today', food, kinds, view }) — titled "Log", the other kinds
// (today.js logKinds: BP · Weight · Med · Note) in an "Also log" row under the
// food paths, or as the home tiles when Food is off (LS3). Med opens the med
// pane (LS2): My meds' When needed group; Take logs a dose now through the
// log_past write (meds-history.js logPastIntake) and its toast's Undo
// removes that one log (unlogPastIntake, bd med-aa18.5); a row tap opens the
// log_past sheet for another time. Opened any other way it is "Log food" with
// no row (LS4).

(function () {
    const MEAL_HOURS = { Breakfast: 8, Lunch: 13, Dinner: 19, Snack: 22 };
    const RECENT_DAYS = 14;
    const RECENT_MAX = 5;
    const SEARCH_DEBOUNCE_MS = 300;

    const st = {
        view: 'home',
        eatenAt: null,
        // The day the Food page showed when it opened the sheet, '' from
        // elsewhere: only the message after a save looks at it.
        pageDay: '',
        results: [],
        remoteSearched: false,
        picked: null,
        // FC1 (med-5jq.7): { mine, scanned } when a scanned staple matches one
        // of the user's foods; the pick is one of the two.
        offer: null,
        searchTimer: undefined,
        searchSeq: 0,
        review: null,
        // The AI's items as they first came, before any edit: what "Report
        // this answer" offers to add (med-w6gx.44).
        answer: [],
        reviewSource: 'photo',
        reviewSeq: 0,
        // One Log sheet: 'today' when Today's Log opened it; food false =
        // the food feature is off (LS3); kinds = today.js logKinds.
        from: null,
        food: true,
        kinds: [],
    };

    const $ = (id) => document.getElementById(id);

    function icon(name, size) {
        const ico = document.createElement('i');
        ico.className = size === 14 ? 'wg-ico wg-ico--sm' : 'wg-ico';
        ico.appendChild(window.WGIcons.iconSvg(name, { size: size || 18 }));
        return ico;
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function hhmm(d) {
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    // Duck-typed: a Date from another realm (an iframe, the test harness)
    // fails instanceof.
    function validDate(d) {
        return !!d && typeof d.getTime === 'function' && !Number.isNaN(d.getTime()) ? new Date(d.getTime()) : null;
    }

    function when() {
        return st.eatenAt || new Date();
    }

    // The day the sheet names, '' while it logs to today.
    function namedDay() {
        const day = toISODateLocal(when());
        return day === toISODateLocal(new Date()) ? '' : foodDayName(day);
    }

    function timeLabel() {
        if (!st.eatenAt) return `Now ${hhmm(new Date())}`;
        return namedDay() ? hhmm(st.eatenAt) : `Today ${hhmm(st.eatenAt)}`;
    }

    function kcal100(p) {
        const k = Number(p.energy_kcal_100g);
        if (k > 0) return k;
        return 4 * (Number(p.carbs_100g) || 0) + 4 * (Number(p.protein_100g) || 0) + 9 * (Number(p.fat_100g) || 0);
    }

    function pickedTotals() {
        const { product: p, grams } = st.picked;
        const f = grams / 100;
        return {
            carbs: Math.round((Number(p.carbs_100g) || 0) * f),
            protein: Math.round((Number(p.protein_100g) || 0) * f),
            fat: Math.round((Number(p.fat_100g) || 0) * f),
            calories: Math.round(kcal100(p) * f),
        };
    }

    // ---- view + chrome ----------------------------------------------------

    // The med pane is the whole sheet when Food is off and Med is the one kind.
    function medOnly() {
        return !st.food && st.kinds.length === 1;
    }

    function renderHead() {
        const eyebrow = $('food-add-eyebrow');
        const back = $('food-add-back-btn');
        const n = st.review ? st.review.length : 0;
        const day = namedDay();
        if (eyebrow) {
            eyebrow.textContent = {
                home: day ? 'Log food' : st.food ? foodMealName(when()) : `Now · ${hhmm(new Date())}`,
                describe: 'Describe · AI',
                review: st.review ? `Review · ${n} item${n === 1 ? '' : 's'}` : 'Estimating…',
                med: 'When needed',
            }[st.view];
        }
        const title = $('food-add-title');
        if (title) title.textContent = st.view === 'med' ? 'Log a med' : day || (st.from ? 'Log' : 'Log food');
        if (back) {
            back.classList.toggle('hidden', st.view === 'home' || (st.view === 'med' && medOnly()));
            const label = $('food-add-back-label');
            if (label) {
                label.textContent = st.view === 'med' ? 'Log'
                    : st.view === 'review' && st.reviewSource === 'description' ? 'Edit' : 'Back';
            }
        }
        const timeBtn = $('food-add-time-btn');
        if (timeBtn) timeBtn.classList.toggle('hidden', !st.food || st.view === 'med');
        const time = $('food-add-time-label');
        if (time) time.textContent = timeLabel();
        setFoodTimeIcon('food-add-time-btn', day ? 'calendar' : 'clock');
        const sheet = $('food-add-sheet');
        if (sheet) sheet.classList.toggle('wg-food-add--day', !!day && st.view !== 'med');
        const dayPicks = $('food-add-day-picks');
        if (dayPicks) dayPicks.classList.toggle('hidden', !day);
        document.querySelectorAll('#food-add-sheet [data-meal]').forEach((b) => {
            b.setAttribute('aria-pressed', b.dataset.meal === foodMealName(when()) ? 'true' : 'false');
        });
    }

    function renderFoot() {
        const foot = $('food-add-foot');
        const primary = $('food-add-primary-btn');
        const discard = $('food-add-discard-btn');
        if (!foot || !primary) return;
        let label = '';
        // PS3: an empty or 0 grams field leaves nothing to add.
        const noGrams = st.view === 'home' && !!st.picked && !(st.picked.grams > 0);
        if (noGrams) {
            label = 'Enter grams';
        } else if (st.view === 'home' && st.picked) {
            label = `Add ${st.picked.grams} g · ${pickedTotals().calories} kcal`;
        } else if (st.view === 'describe') {
            label = 'Estimate';
        } else if (st.view === 'review') {
            const n = st.review ? st.review.length : 0;
            label = st.review ? `Log ${n} item${n === 1 ? '' : 's'}` : 'Estimating…';
        }
        foot.classList.toggle('hidden', !label);
        primary.textContent = label;
        if (!primary.hasAttribute('data-submit-in-flight')) {
            primary.disabled = noGrams || (st.view === 'review' && !(st.review && st.review.length));
        }
        if (discard) discard.classList.toggle('hidden', st.view !== 'review');
        renderReport();
    }

    // Kit RA1–RA3 (med-w6gx.44, core/utils.js reportAnswer).
    function renderReport() {
        paintReportAnswer($('food-add-report-btn'), st.view === 'review' && !!st.review);
    }

    // Names, grams and kcal only: never the photo or the description.
    function reportMeal() {
        reportAnswer('meal review', st.answer.map((it) => `${it.name}, ${Math.round(it.weight)} g, ${Math.round(it.calories)} kcal`));
    }

    function setView(view) {
        st.view = view;
        const sheet = $('food-add-sheet');
        if (sheet) sheet.dataset.view = view;
        document.querySelectorAll('#food-add-sheet .wg-food-add__pane').forEach((pane) => {
            pane.classList.toggle('hidden', pane.dataset.pane !== view);
        });
        const bar = $('food-add-search-bar');
        if (bar) bar.classList.toggle('hidden', view !== 'home' || !st.food);
        if (view === 'med') renderMedList();
        renderHead();
        renderFoot();
    }

    function isOpen() {
        const sheet = $('food-add-sheet');
        return !!sheet && !sheet.classList.contains('hidden');
    }

    function open(opts) {
        const o = opts || {};
        st.from = o.from === 'today' ? 'today' : null;
        st.food = !st.from || o.food !== false;
        st.kinds = st.from && Array.isArray(o.kinds) ? o.kinds : [];
        st.eatenAt = validDate(o.eatenAt);
        st.pageDay = o.pageDay || '';
        st.picked = null;
        st.offer = null;
        st.results = [];
        st.remoteSearched = false;
        st.review = null;
        st.reviewSeq++;
        cancelSearch();
        const search = $('food-add-search');
        if (search) search.value = '';
        const text = $('food-add-describe-text');
        if (text) text.value = '';
        renderResults();
        setSearchStatus('');
        resetFoodTimeInput($('food-add-datetime'));
        renderKinds();
        window.ModalManager.foodAdd.open();
        setView(o.view || 'home');
        if (st.food) loadRecent();
        if (st.view === 'describe' && text) text.focus();
        if (o.focusSearch && search) search.focus();
    }

    function close() {
        cancelSearch();
        st.reviewSeq++;
        window.ModalManager.foodAdd.close();
    }

    function back() {
        if (st.view === 'review' && st.reviewSource === 'description') {
            st.reviewSeq++;
            st.review = null;
            setView('describe');
        } else {
            st.reviewSeq++;
            st.review = null;
            setView('home');
        }
    }

    // ---- time chip ----------------------------------------------------------

    function openTimePicker() {
        const input = $('food-add-datetime');
        if (!input) return;
        input.value = formatDateTimeLocalForInput(when());
        openFoodTimeInput(input);
    }

    function onTimeChange() {
        const input = $('food-add-datetime');
        const d = input && input.value ? new Date(input.value) : null;
        if (d && !Number.isNaN(d.getTime())) st.eatenAt = d;
        renderHead();
    }

    // The meal pick only moves the time: the log groups by hour.
    function pickMeal(meal) {
        if (!MEAL_HOURS[meal] || foodMealName(when()) === meal) return;
        const d = new Date(when().getTime());
        d.setHours(MEAL_HOURS[meal], 0, 0, 0);
        st.eatenAt = d;
        renderHead();
    }

    // ---- search -------------------------------------------------------------

    function setSearchStatus(text) {
        const status = $('food-add-search-status');
        if (!status) return;
        status.textContent = text || '';
        status.classList.toggle('hidden', !text);
    }

    function cancelSearch() {
        if (st.searchTimer !== undefined) clearTimeout(st.searchTimer);
        st.searchTimer = undefined;
        st.searchSeq++;
    }

    function onSearchInput() {
        cancelSearch();
        const q = ($('food-add-search').value || '').trim();
        st.picked = null;
        st.offer = null;
        st.remoteSearched = false;
        if (q.length < 2) {
            st.results = [];
            renderResults();
            setSearchStatus('');
            renderFoot();
            return;
        }
        st.searchTimer = setTimeout(() => runSearch(q, false), SEARCH_DEBOUNCE_MS);
    }

    async function remoteConfigured() {
        const s = window.CloudFoodSearch;
        if (!s || typeof s.remoteConfigured !== 'function') return true;
        try { return !!(await withConsent(() => s.remoteConfigured())); } catch (_) { return false; }
    }

    // Why the food database cannot be asked (local mode: the trial is off, or
    // today's lookups are spent), '' when nothing more specific is known.
    async function remoteHint() {
        const s = window.CloudFoodSearch;
        if (!s || typeof s.remoteHint !== 'function') return '';
        try { return (await s.remoteHint()) || ''; } catch (_) { return ''; }
    }

    async function runSearch(q, remote) {
        const seq = ++st.searchSeq;
        if (remote && !(await remoteConfigured())) {
            const hint = await remoteHint();
            if (seq !== st.searchSeq) return;
            setSearchStatus(hint || 'Food database not available right now.');
            return;
        }
        setSearchStatus(remote ? 'Searching the food database…' : 'Searching…');
        let found;
        try {
            found = await window.CloudFoodSearch.search(q, { remote: !!remote });
        } catch (e) {
            if (seq !== st.searchSeq) return;
            console.error('Food search failed', e);
            setSearchStatus('Search failed. Try again.');
            return;
        }
        // A lookup the server refused (today's food lookups spent) came back
        // empty: say that, not "Nothing found".
        const hint = remote && !(Array.isArray(found) && found.length) ? await remoteHint() : '';
        if (seq !== st.searchSeq) return;
        st.results = Array.isArray(found) ? found : [];
        st.remoteSearched = !!remote;
        setSearchStatus(st.results.length ? '' : (hint || (remote ? 'Nothing found.' : 'No saved foods match.')));
        renderResults();
        if (!remote && st.results.length === 0) runSearch(q, true);
    }

    function productName(p) {
        return decodeFoodDisplayText(p.name) || 'Food';
    }

    // The domain decides the portions (food.search → portions, med-8npm.1):
    // the sheet only renders them. A payload without them (an older search)
    // starts at 100 g with that one chip.
    function startGrams(p) {
        return p.portions && p.portions.start_g > 0 ? p.portions.start_g : 100;
    }

    function portionChips(p) {
        const chips = p.portions && Array.isArray(p.portions.chips) ? p.portions.chips.filter((c) => c && c.g > 0) : [];
        return chips.length ? chips : [{ g: startGrams(p) }];
    }

    // PS1: a result reads like a Recent row — its starting portion and a +
    // that logs exactly that; a row tap opens the portion row (PS2–PS6).
    function resultRow(p) {
        const isPicked = st.picked && st.picked.product === p;
        const row = el('div', isPicked ? 'wg-row wg-row--pad wg-food-add__result' : 'wg-row wg-food-add__result');
        const body = el('span', 'wg-row__body');
        body.appendChild(el('span', 'wg-row__title', productName(p)));
        const start = startGrams(p);
        const meta = el('span', 'wg-row__meta', isPicked
            ? `${Math.round(kcal100(p))} kcal / 100 g`
            : `${start} g · ${Math.round((kcal100(p) * start) / 100)} kcal`);
        if (p.id) meta.appendChild(el('span', 'wg-tag', p.is_meal ? 'Meal' : 'Mine'));
        else meta.appendChild(document.createTextNode(' · Food database'));
        body.appendChild(meta);
        row.appendChild(body);
        if (isPicked) {
            body.appendChild(portionPicks(p));
            return row;
        }
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.addEventListener('click', () => pick(p));
        row.addEventListener('keydown', (e) => {
            if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(p); }
        });
        const trail = el('span', 'wg-row__trail');
        const add = el('button', 'wg-btn wg-btn--icon wg-btn--sm');
        add.type = 'button';
        add.setAttribute('aria-label', `Add ${productName(p)} ${start} g`);
        add.appendChild(icon('plus'));
        // One write at the starting portion, Recent's toast (submitWrite).
        // The pick re-renders this row without its +, so a second tap misses.
        add.addEventListener('click', (e) => {
            e.stopPropagation();
            pick(p);
            logPicked();
        });
        trail.appendChild(add);
        row.appendChild(trail);
        return row;
    }

    // PS2–PS6: the payload's three chips (the starting one selected) and an
    // inline grams field, no dialog. Typing deselects the chips; a chip tap
    // re-selects it and the field keeps its text until the sheet closes.
    function portionPicks(p) {
        const picks = el('span', 'wg-picks wg-food-add__portions');
        picks.setAttribute('role', 'group');
        picks.setAttribute('aria-label', 'Portion');
        for (const c of portionChips(p)) {
            const b = el('button', 'wg-pick', String(c.g));
            b.type = 'button';
            b.dataset.grams = String(c.g);
            b.appendChild(el('small', '', c.label === 'pack' ? 'g pack' : 'g'));
            b.setAttribute('aria-pressed', !st.picked.typed && st.picked.grams === c.g ? 'true' : 'false');
            b.addEventListener('click', () => setGrams(c.g));
            picks.appendChild(b);
        }
        const field = el('label', st.picked.typed ? 'wg-pickfield wg-pickfield--on' : 'wg-pickfield');
        const input = el('input');
        input.type = 'text';
        input.inputMode = 'decimal';
        input.autocomplete = 'off';
        input.placeholder = 'other';
        input.setAttribute('aria-label', 'Other amount in grams');
        input.value = st.picked.field || '';
        // Updated in place: a re-render would drop the focus and the pad.
        input.addEventListener('input', () => {
            if (!st.picked) return;
            const g = Math.round(parseDecimal(input.value));
            st.picked.field = input.value;
            st.picked.typed = true;
            st.picked.grams = g > 0 ? g : 0;
            field.classList.add('wg-pickfield--on');
            picks.querySelectorAll('.wg-pick').forEach((b) => b.setAttribute('aria-pressed', 'false'));
            renderFoot();
        });
        // Enter / the pad's Done only closes the pad; typing never logs.
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
        });
        field.append(input, el('small', '', 'g'));
        picks.appendChild(field);
        return picks;
    }

    function setGrams(g) {
        if (!st.picked) return;
        st.picked.grams = g;
        st.picked.typed = false;
        renderResults();
        renderFoot();
    }

    function pick(p) {
        st.picked = { product: p, grams: startGrams(p), typed: false, field: '' };
        renderResults();
        renderFoot();
    }

    function renderResults() {
        const list = $('food-add-results');
        if (!list) return;
        list.replaceChildren();
        const q = (($('food-add-search') || {}).value || '').trim();
        const searching = q.length >= 2;
        renderOffer();
        if (!st.offer) for (const p of st.results.slice(0, 30)) list.appendChild(resultRow(p));
        if (searching && !st.remoteSearched) {
            const more = el('button', 'wg-row wg-food-add__more');
            more.type = 'button';
            const body = el('span', 'wg-row__body');
            body.appendChild(el('span', 'wg-row__title', 'Search the food database'));
            more.appendChild(body);
            more.appendChild(icon('search'));
            more.addEventListener('click', () => runSearch(q, true));
            list.appendChild(more);
        }
        renderSections();
    }

    // Shows / hides the panes around the results without rebuilding them, so a
    // late read (Recent) never replaces a focused grams field mid-typing.
    function renderSections() {
        const list = $('food-add-results');
        const recent = $('food-add-recent-section');
        if (!list) return;
        const searching = ((($('food-add-search') || {}).value || '').trim()).length >= 2;
        list.classList.toggle('hidden', !list.children.length);
        // Typing reclaims the tiles' height for results; clearing brings them back.
        const tiles = $('food-add-tiles');
        if (tiles) tiles.classList.toggle('hidden', searching || !st.food);
        const also = $('food-add-also');
        if (also) also.classList.toggle('hidden', searching || !st.food || !st.kinds.length);
        if (recent) recent.classList.toggle('hidden', searching || !st.food || !(($('food-add-recent') || {}).children || []).length);
    }

    // ---- One Log sheet: the other kinds + the med pane (LS1–LS3) ----------

    function kindButton(k, tile) {
        let b;
        if (tile) {
            b = el('button', 'wg-action');
            const wrap = el('span', 'wg-action__icon');
            wrap.appendChild(icon(k.icon));
            b.append(wrap, el('span', 'wg-action__label', k.label));
        } else {
            b = el('button', 'wg-btn wg-btn--sm wg-spacer');
            b.append(icon(k.icon, 14), k.label);
        }
        b.type = 'button';
        b.dataset.log = k.id;
        b.addEventListener('click', () => {
            if (k.id === 'med') { setView('med'); return; }
            close();
            if (typeof k.run === 'function') k.run();
        });
        return b;
    }

    // Food on: the "Also log" row; Food off: the same kinds as the tiles.
    function renderKinds() {
        const row = $('food-add-also-row');
        const tiles = $('food-add-kinds');
        if (row) row.replaceChildren(...(st.food ? st.kinds.map((k) => kindButton(k, false)) : []));
        if (tiles) {
            const n = st.food ? 0 : st.kinds.length;
            tiles.replaceChildren(...(n ? st.kinds.map((k) => kindButton(k, true)) : []));
            tiles.className = `wg-actions${n >= 4 ? ' wg-actions--4' : n === 3 ? ' wg-actions--3' : ''}${n ? '' : ' hidden'}`;
        }
        const manual = $('food-add-manual-btn');
        if (manual) manual.classList.toggle('hidden', !st.food);
    }

    // "last 21:10" today, "last Tue 21:10" this week, else "last 02.11".
    function lastTaken(iso, now) {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '';
        const days = (new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000;
        if (days < 1) return `last ${hhmm(d)}`;
        if (days < 7) return `last ${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${hhmm(d)}`;
        return `last ${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
    }

    function stockLeft(med) {
        return med && med.inventory_count !== null && med.inventory_count !== undefined ? _myMedsLeft(med) : '';
    }

    function medRow(med, now) {
        const row = el('div', 'wg-row wg-food-add__med');
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.dataset.medId = String(med.id);
        const lead = el('span', 'wg-row__lead');
        lead.appendChild(icon('pill'));
        const body = el('span', 'wg-row__body');
        body.appendChild(el('span', 'wg-row__title', [med.name, med.dosage].filter(Boolean).join(' · ')));
        const meta = [stockLeft(med), med.last_taken_at && lastTaken(med.last_taken_at, now)].filter(Boolean).join(' · ');
        if (meta) body.appendChild(el('span', 'wg-row__meta', meta));
        const trail = el('span', 'wg-row__trail');
        const take = el('button', 'wg-btn wg-btn--sm', 'Take');
        take.type = 'button';
        take.setAttribute('aria-label', `Take ${med.name} now`);
        take.addEventListener('click', (e) => { e.stopPropagation(); takeMed(med); });
        trail.appendChild(take);
        row.append(lead, body, trail);
        // Another time: the existing log_past sheet.
        const another = () => { close(); logMedicationPast(med.id, med.name); };
        row.addEventListener('click', another);
        row.addEventListener('keydown', (e) => {
            if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); another(); }
        });
        return row;
    }

    function renderMedList() {
        const list = $('food-add-med-list');
        if (!list) return;
        const now = new Date();
        list.replaceChildren(...asNeededMeds().map((m) => medRow(m, now)));
    }

    // Take = the log_past write at now. The sheet closes first; the toast
    // reads the count from the medications cache once the write re-read it,
    // and leaves it out when that re-read did not land.
    async function takeMed(med) {
        close();
        const takenAt = new Date();
        let res = null;
        try {
            res = await logPastIntake(med.id, takenAt.toISOString());
        } catch (e) {
            console.error('Log dose failed:', e);
            safeToast(`Failed to log ${med.name}: ${e && e.message ? e.message : e}`, 'error');
            return;
        }
        if (!res) return;
        // Only a count the post-write read returned: its last dose is this one.
        const fresh = (Array.isArray(medications) ? medications : []).find((m) => String(m.id) === String(med.id));
        const confirmed = fresh && Date.parse(fresh.last_taken_at) >= takenAt.getTime();
        const left = confirmed ? stockLeft(fresh) : '';
        // Undo (bd med-aa18.5) removes exactly this log, by the id it returned.
        const undo = res.id ? { action: { label: 'Undo', onClick: () => untakeMed(med, res.id, takenAt) }, duration: 8000, tapPause: true } : {};
        safeToast(`${med.name} taken`, 'success', { detail: `Logged ${hhmm(takenAt)}${left ? ` · ${left}` : ''}`, ...undo });
    }

    async function untakeMed(med, intakeId, takenAt) {
        let res = null;
        try {
            res = await unlogPastIntake(intakeId);
        } catch (e) {
            console.error('Undo dose failed:', e);
            safeToast(`Failed to undo ${med.name}: ${e && e.message ? e.message : e}`, 'error');
            return;
        }
        if (!res) return;
        // Only a count the post-undo read returned: its last dose predates this one.
        const fresh = (Array.isArray(medications) ? medications : []).find((m) => String(m.id) === String(med.id));
        const confirmed = fresh && !(Date.parse(fresh.last_taken_at) >= takenAt.getTime());
        const left = confirmed ? stockLeft(fresh) : '';
        safeToast(`${med.name} dose removed`, 'info', left ? { detail: left } : undefined);
    }

    // FC1: "Your food" / "New food" in place of the picked row; the portions
    // and the primary follow the selected one.
    function offerChoice(p, sub) {
        const b = el('button', 'wg-choice');
        b.type = 'button';
        b.setAttribute('aria-pressed', st.picked && st.picked.product === p ? 'true' : 'false');
        const label = el('span', '', productName(p));
        label.appendChild(el('span', 'wg-choice__sub', `${sub} · ${Math.round(kcal100(p))} kcal / 100 g`));
        b.appendChild(label);
        b.addEventListener('click', () => {
            if (!st.picked) return;
            st.picked.product = p;
            // The chips follow the choice; a typed amount stays.
            if (!st.picked.typed) st.picked.grams = startGrams(p);
            renderResults();
            renderFoot();
        });
        return b;
    }

    function renderOffer() {
        const section = $('food-add-offer');
        const choices = $('food-add-offer-choices');
        const portions = $('food-add-offer-portions');
        if (!section || !choices || !portions) return;
        const on = !!(st.offer && st.picked);
        choices.replaceChildren(...(on ? [offerChoice(st.offer.mine, 'Your food'), offerChoice(st.offer.scanned, 'New food')] : []));
        portions.replaceChildren(...(on ? [portionPicks(st.picked.product)] : []));
        section.classList.toggle('hidden', !on);
        portions.classList.toggle('hidden', !on);
    }

    // The offer for a scanned food-DB row (no id): the user's own product, or null.
    async function stapleOffer(hit) {
        const s = window.CloudFoodSearch;
        if (hit.id || !s || typeof s.stapleOffer !== 'function') return null;
        // It carries the food's portions, as search does (food.js withPortions).
        try { return (await s.stapleOffer(hit.name, hit.barcode)) || null; } catch (_) { return null; }
    }

    function logPicked() {
        if (!st.picked || !(st.picked.grams > 0)) return null;
        const p = st.picked.product;
        const t = pickedTotals();
        const payload = {
            eaten_at: when().toISOString(),
            weight: st.picked.grams,
            carbs: t.carbs,
            protein: t.protein,
            fat: t.fat,
            calories: t.calories,
            name: productName(p),
            barcode: p.barcode || '',
            per_100g: false,
        };
        // A database hit has no id: the bare name upserts it into "Mine".
        if (p.id) payload.product_id = p.id;
        // FC1 "Your food": the scanned barcode goes on it, the scanned name
        // becomes its alias (food.js linkBarcodeToProduct).
        if (st.offer && p === st.offer.mine) {
            payload.barcode = st.offer.scanned.barcode;
            payload.scanned_name = st.offer.scanned.name;
        }
        return submitWrite(payload, `${payload.name} · ${payload.weight} g`);
    }

    async function submitWrite(payload, label) {
        let res = null;
        await withSubmit($('food-add-primary-btn'), async () => {
            try {
                res = await writeFoodLog(payload);
            } catch (e) {
                console.error('Food log failed:', e);
                safeToast(`Failed to log food: ${e && e.message ? e.message : e}`, 'error');
                return;
            }
            if (!res) return;
            const eatenAt = new Date(payload.eaten_at);
            rememberFoodTime(eatenAt);
            close();
            toastFoodSaved(label, eatenAt, st.pageDay);
        });
        return res;
    }

    // ---- scan ---------------------------------------------------------------

    async function lookupBarcode(code) {
        const search = window.CloudFoodSearch;
        if (!search) return null;
        const local = await search.search(code, { remote: false });
        const hit = (local || []).find((p) => p.barcode === code);
        if (hit || !(await remoteConfigured())) return hit || null;
        const merged = await search.search(code, { remote: true });
        return (merged || []).find((p) => p.barcode === code) || null;
    }

    async function onScan(text, numeric) {
        if (!isOpen()) open();
        const input = $('food-add-search');
        if (!numeric) {
            if (input) input.value = text;
            cancelSearch();
            st.picked = null;
            st.offer = null;
            renderFoot();
            await runSearch(text.trim(), false);
            return;
        }
        cancelSearch();
        const seq = st.searchSeq;
        st.offer = null;
        setSearchStatus('Looking up the barcode…');
        let hit = null;
        try {
            hit = await lookupBarcode(numeric);
        } catch (e) {
            console.error('Barcode lookup failed', e);
        }
        const mine = hit ? await stapleOffer(hit) : null;
        // A miss without a food database to ask is not "no product": say why.
        const missCopy = hit ? '' : ((await remoteConfigured())
            ? 'No product found for that barcode. Enter it once and it will be found next time.'
            : (await remoteHint()) || 'Barcode lookup needs the food database, which isn’t available right now.');
        if (seq !== st.searchSeq) return;
        if (!hit) {
            setSearchStatus('');
            safeToast(missCopy, 'info');
            openManual({ barcode: numeric });
            return;
        }
        if (input) input.value = productName(hit);
        st.results = [hit];
        st.remoteSearched = true;
        setSearchStatus('');
        // FC1: your food is preselected.
        st.offer = mine ? { mine, scanned: hit } : null;
        pick(mine || hit);
    }

    // ---- recent -------------------------------------------------------------

    async function loadRecent() {
        const list = $('food-add-recent');
        if (!list) return;
        let groups = [];
        try {
            const raw = await apiCall(`/api/food/log?date=${toISODateLocal(new Date())}&days=${RECENT_DAYS}`, 'GET');
            groups = Array.isArray(raw) ? raw : [];
        } catch (_) {
            groups = [];
        }
        const logs = [];
        for (const g of groups) for (const l of (g && g.logs) || []) if (l && l.name) logs.push(l);
        logs.sort((a, b) => (Date.parse(b.eaten_at) || 0) - (Date.parse(a.eaten_at) || 0));
        const seen = new Set();
        const recent = [];
        for (const l of logs) {
            const key = l.product_id ? `p:${l.product_id}` : `n:${String(l.name).toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            recent.push(l);
            if (recent.length >= RECENT_MAX) break;
        }
        list.replaceChildren(...recent.map(recentRow));
        renderSections();
    }

    function recentRow(log) {
        const row = el('div', 'wg-row wg-food-add__recent');
        const body = el('span', 'wg-row__body');
        body.appendChild(el('span', 'wg-row__title', log.name));
        const meta = el('span', 'wg-row__meta', `${Math.round(log.weight || 0)} g · ${Math.round(log.calories || 0)} kcal`);
        if (log.is_meal) meta.appendChild(el('span', 'wg-tag', 'Meal'));
        body.appendChild(meta);
        row.appendChild(body);
        const trail = el('span', 'wg-row__trail');
        const add = el('button', 'wg-btn wg-btn--icon wg-btn--sm');
        add.type = 'button';
        add.setAttribute('aria-label', `Add ${log.name} ${Math.round(log.weight || 0)} g`);
        add.appendChild(icon('plus'));
        add.addEventListener('click', () => withSubmit(add, () => relog(log)));
        trail.appendChild(add);
        row.appendChild(trail);
        return row;
    }

    function relog(log) {
        const payload = {
            eaten_at: when().toISOString(),
            weight: log.weight || 0,
            carbs: log.carbs || 0,
            protein: log.protein || 0,
            fat: log.fat || 0,
            calories: log.calories || 0,
            name: log.name,
            per_100g: false,
        };
        if (log.product_id) payload.product_id = log.product_id;
        return submitWrite(payload, `${log.name} · ${Math.round(log.weight || 0)} g`);
    }

    // ---- describe + review --------------------------------------------------

    function openDescribe() {
        if (!isOpen()) open({ view: 'describe' });
        else setView('describe');
        const text = $('food-add-describe-text');
        if (text) text.focus();
    }

    function withConsent(fn) {
        const tc = window.TrialConsent;
        return tc && typeof tc.retryAfterConsent === 'function' ? tc.retryAfterConsent(fn) : fn();
    }

    async function runReview(source, parse, onFail) {
        st.reviewSource = source;
        st.review = null;
        const seq = ++st.reviewSeq;
        setView('review');
        const list = $('food-add-review-list');
        if (list) list.replaceChildren(createSkeleton('row', 3));
        let result;
        try {
            result = await withConsent(parse);
        } catch (e) {
            if (seq !== st.reviewSeq) return;
            console.error('Food AI parse failed:', e);
            safeToast(`${source === 'photo' ? 'Could not read the photo' : 'Failed to parse meal'}: ${e && e.message ? e.message : e}`, 'error');
            onFail();
            return;
        }
        if (seq !== st.reviewSeq) return;
        // Fixed ids: after a save the storage failed, a second Log stores no item twice.
        const id = `foodlog_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        st.review = (result && Array.isArray(result.items) ? result.items : []).map((it, i) => ({ ...it, recordId: `${id}-${i}` }));
        st.answer = st.review.slice(); // edits replace items, never change them
        renderReview();
    }

    function estimate() {
        const description = (($('food-add-describe-text') || {}).value || '').trim();
        if (!description) {
            safeAlert('Please describe your meal.');
            return null;
        }
        return runReview('description',
            () => window.CloudFoodAI.parseMealFromDescription(description, { dryRun: true }),
            () => setView('describe'));
    }

    // The day a photo picked from this sheet belongs to (photo.js): the
    // sheet's own when it is an earlier one, else the photo's.
    function photoTarget() {
        const day = toISODateLocal(when());
        return { pageDay: st.pageDay, eatenAt: day < toISODateLocal(new Date()) ? when() : null };
    }

    function startPhotoReview(file, eatenAt, pageDay) {
        if (!isOpen()) open({ eatenAt, pageDay });
        else if (validDate(eatenAt)) st.eatenAt = validDate(eatenAt);
        return runReview('photo',
            () => window.CloudFoodAI.parseMealFromPhoto(file, { dryRun: true }),
            () => { st.review = null; setView('home'); });
    }

    // Display-only recompute (web/domain/food.js calculateMacros); the commit
    // recomputes in the domain from the same per-100g values.
    function recompute(item, grams) {
        const c = Math.trunc((item.carbs_100g * grams) / 100);
        const p = Math.trunc((item.protein_100g * grams) / 100);
        const f = Math.trunc((item.fat_100g * grams) / 100);
        return { ...item, weight: grams, carbs: c, protein: p, fat: f, calories: 4 * c + 4 * p + 9 * f };
    }

    function reviewRow(item, i) {
        const row = el('div', 'wg-row wg-food-add__review-row');
        row.dataset.index = String(i);
        const body = el('span', 'wg-row__body');
        body.appendChild(el('span', 'wg-row__title', item.name));
        const meta = el('span', 'wg-row__meta', `${Math.round(item.weight)} g · P ${Math.round(item.protein)} · F ${Math.round(item.fat)}`);
        if (item.uncertain) meta.appendChild(window.WGChip.create({ text: 'estimate', state: 'warn', small: true }));
        // FC2 (med-5jq.9): a catalog match shows search's tag; the item's
        // warnings field gets one hint line (per 100 g, so a grams edit keeps it).
        if (item.matched) meta.appendChild(el('span', 'wg-tag', item.is_meal ? 'Meal' : 'Mine'));
        body.appendChild(meta);
        const hint = el('span', 'wg-hint');
        if (fillFoodMacroHint(hint, item.warnings, {
            macroKcal: 4 * item.carbs + 4 * item.protein + 9 * item.fat,
            kcal100: 4 * item.carbs_100g + 4 * item.protein_100g + 9 * item.fat_100g,
        })) body.appendChild(hint);
        row.appendChild(body);
        const value = el('span', 'wg-row__value wg-row__value--sun', String(Math.round(item.calories)));
        value.appendChild(el('small', '', 'kcal'));
        row.appendChild(value);
        const trail = el('span', 'wg-row__trail');
        row.appendChild(trail);
        return window.WGRowActions.attach(row, {
            label: item.name,
            trail,
            tapEdits: true,
            onEdit: () => editReviewItem(i),
            onDelete: () => { st.review.splice(i, 1); renderReview(); },
        });
    }

    function renderReview() {
        const list = $('food-add-review-list');
        if (!list || !st.review) return;
        list.replaceChildren(...st.review.map(reviewRow));
        if (!st.review.length) {
            list.appendChild(createEmptyState({ icon: 'food', title: 'Nothing to log', body: 'The AI found no food. Go back and try again.', inline: true }));
        }
        const total = $('food-add-review-total');
        if (total) total.textContent = `${Math.round(st.review.reduce((s, it) => s + (Number(it.calories) || 0), 0))} kcal`;
        renderHead();
        renderFoot();
    }

    async function editReviewItem(i) {
        const item = st.review && st.review[i];
        if (!item) return;
        const content = el('div', 'wg-vstack');
        const field = (labelText, input) => {
            const f = el('label', 'wg-field');
            f.appendChild(el('span', 'wg-label', labelText));
            f.appendChild(input);
            return f;
        };
        const name = el('input', 'wg-input wg-input--text');
        name.value = item.name;
        const grams = el('input', 'wg-input');
        grams.type = 'text';
        grams.inputMode = 'decimal';
        grams.autocomplete = 'off';
        grams.value = String(item.weight);
        content.append(field('Name', name), field('Grams', grams));
        const choice = await safeForm('', content, {
            title: 'Edit item',
            confirmLabel: 'Done',
            collect: () => {
                const g = Math.round(parseDecimal(grams.value));
                if (!name.value.trim() || !(g > 0)) return null;
                return { name: name.value.trim(), grams: g };
            },
        });
        if (!choice || !st.review || st.review[i] !== item) return;
        st.review[i] = { ...recompute(item, choice.grams), name: choice.name };
        // A renamed item no longer is the matched product.
        if (choice.name !== item.name) {
            delete st.review[i].matched;
            delete st.review[i].product_id;
        }
        renderReview();
    }

    async function commitReview() {
        const items = st.review ? st.review.slice() : [];
        if (!items.length) return;
        // An item removed after a failed Log may be stored already.
        const removedIds = st.answer.map((it) => it.recordId).filter((id) => !items.some((it) => it.recordId === id));
        const eatenAt = when();
        const source = st.reviewSource;
        await withSubmit($('food-add-primary-btn'), async () => {
            const iso = eatenAt.toISOString();
            const stamp = Date.now();
            const pending = items.map((it, i) => ({
                id: `local_${stamp}_${i}`, name: it.name, weight: it.weight, carbs: it.carbs,
                protein: it.protein, fat: it.fat, calories: it.calories, eaten_at: iso,
                product_id: null, isLocal: true, pending: true,
            }));
            const day = toISODateLocal(eatenAt);
            const dayKey = typeof todayFoodKey === 'function' ? todayFoodKey(eatenAt) : `food_${day}_day`;
            const mutator = (includeWeekStats) => (prev) => {
                const next = buildOptimisticFoodCache(prev, pending[0], null, { includeWeekStats });
                const group = next.groups[next.groups.length - 1];
                group.logs = pending.slice();
                recomputeFoodGroupTotals(group);
                return next;
            };
            const ds = window.DataStore;
            const handles = [
                await ds.applyOptimistic(`food_${day}_v2`, mutator(true), ['food']),
                await ds.applyOptimistic(dayKey, mutator(false), ['food']),
            ];
            const settle = async (method) => {
                for (const h of handles) { try { await h[method](null); } catch (_) { /* best-effort */ } }
            };

            let res;
            try {
                // The description / photo never leave the device via /api:
                // CloudFoodAI is the browser-direct domain (web/domain/foodai.js).
                res = await window.CloudFoodAI.logParsedItems(items, { eatenAt: eatenAt.getTime(), removedIds });
            } catch (e) {
                await settle('rollback');
                console.error('Food AI log failed:', e);
                tellWriteFailed(e, () => safeToast(`Failed to log food: ${e && e.message ? e.message : e}`, 'error'));
                return;
            }
            await settle('commit');
            const saved = Array.isArray(res && res.items) ? res.items : [];
            const failed = Math.max(0, Math.trunc(Number(res && res.failed) || 0));
            // Today's day key keeps the optimistic total until the fresh read
            // (bd med-mc9l) — only when every item landed; v2 rows hold local_ ids.
            const keep = failed === 0 && saved.length === items.length ? [dayKey] : [];
            await ds.invalidateTags(['food', 'gamification'], { keep });
            if (typeof todayFoodKey === 'function' && ds.clearCached && !keep.includes(todayFoodKey(new Date()))) {
                await ds.clearCached(todayFoodKey(new Date()));
            }
            if (saved.length) rememberFoodTime(eatenAt);
            close();
            loadFoodLogs();
            if (typeof loadToday === 'function') loadToday();
            if (typeof showFoodPhotoSummary === 'function') {
                let summary;
                summary = showFoodPhotoSummary({
                    items: saved, failed, source, day: foodSavedLine(eatenAt, st.pageDay),
                    onUndo: () => undoFoodAIItems(saved, summary),
                });
            }
        });
    }

    function discard() {
        st.review = null;
        close();
    }

    function openManual(prefill) {
        const p = prefill || {};
        const name = p.name !== undefined ? p.name : (($('food-add-search') || {}).value || '').trim();
        const eatenAt = st.eatenAt;
        close();
        showManualFoodModal({ ...p, name, eatenAt, pageDay: st.pageDay });
    }

    function onPrimary() {
        if (st.view === 'home') return logPicked();
        if (st.view === 'describe') return estimate();
        if (st.view === 'review') return commitReview();
        return null;
    }

    function bind() {
        const on = (id, type, fn) => {
            const node = $(id);
            if (node) node.addEventListener(type, fn);
        };
        on('food-add-close-btn', 'click', () => close());
        on('food-add-back-btn', 'click', () => back());
        on('food-add-time-btn', 'click', () => openTimePicker());
        on('food-add-datetime', 'change', () => onTimeChange());
        on('food-add-search', 'input', () => onSearchInput());
        on('food-add-scan-btn', 'click', () => window.ModalManager.foodScanner.open());
        on('food-add-photo-btn', 'click', () => triggerFoodPhotoPicker(photoTarget()));
        on('food-add-gallery-btn', 'click', () => triggerFoodPhotoPicker({ ...photoTarget(), gallery: true }));
        on('food-add-describe-btn', 'click', () => openDescribe());
        on('food-add-manual-btn', 'click', () => openManual());
        on('food-add-primary-btn', 'click', () => onPrimary());
        on('food-add-discard-btn', 'click', () => discard());
        on('food-add-report-btn', 'click', () => reportMeal());
        document.addEventListener('feedback:mounted', () => renderReport());
        document.querySelectorAll('#food-add-sheet [data-meal]').forEach((b) => {
            b.addEventListener('click', () => pickMeal(b.dataset.meal));
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind, { once: true });
    } else {
        bind();
    }

    window.FoodLog = window.FoodLog || {};
    window.FoodLog.addSheet = {
        open, close, isOpen, openDescribe, startPhotoReview, onScan, estimate, commitReview,
        logPicked, relog, loadRecent, runSearch, pick, setGrams, pickMeal, back,
        get state() { return st; },
    };
})();
