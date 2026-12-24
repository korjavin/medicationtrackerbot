// ====================================
// FOOD LOG — daily list, edit modal, targets, totals
// ====================================
//
// Owns the daily food log + the macros card + the food-targets state:
//   - GET /api/food/log + /api/food/stats (via apiCall, vault-served)
//   - the day navigator label, meal list (.wg-section / .wg-row) and the
//     empty-day state (kit F1–F3)
//   - the food-modal lifecycle (open / edit / save / delete)
//   - the per-100g recompute + computeFoodTotals helper
//   - the daily/weekly macros card (renderFoodMacrosCard)
//   - food-targets fetch + save (formerly on app.js)
//
// Closure-private state (all the "module-state" globals from the original
// food.js + the `currentFoodLogs` duplicate from app.js:1079) lives in the
// IIFE below and is exposed via window.FoodLog accessors. The plan rule:
// only the orchestrator may keep `let _state`; extracted files use an
// IIFE-wrapped closure.

(function () {
    var currentFoodLogs = {};
    let foodTargets = {
        calories: 0,
        carbs: 0,
        protein: 0,
        fat: 0
    };
    let foodMacrosRange = 'day';
    let currentFoodStatsPeriod = 'day';
    let lastFoodLogsMeta = null;

    window.FoodLog = window.FoodLog || {};

    // currentFoodLogs accessor — canonical replacement for the deleted
    // `var currentFoodLogs` from app.js:1079. Maintains the same shape
    // ({id: log, ...}) so edit/delete handlers keep working.
    Object.defineProperty(window.FoodLog, '_logs', {
        get: () => currentFoodLogs,
        set: (v) => { currentFoodLogs = v || {}; },
        enumerable: true,
        configurable: true
    });
    window.FoodLog.getCurrent = () => currentFoodLogs;
    window.FoodLog.setCurrent = (v) => { currentFoodLogs = v || {}; };
    window.FoodLog.setLog = (id, log) => { currentFoodLogs[id] = log; };

    Object.defineProperty(window.FoodLog, 'targets', {
        get: () => foodTargets,
        set: (v) => { foodTargets = v || { calories: 0, carbs: 0, protein: 0, fat: 0 }; },
        enumerable: true,
        configurable: true
    });
    Object.defineProperty(window.FoodLog, 'macrosRange', {
        get: () => foodMacrosRange,
        set: (v) => { foodMacrosRange = v === 'week' ? 'week' : 'day'; },
        enumerable: true,
        configurable: true
    });
    Object.defineProperty(window.FoodLog, 'statsPeriod', {
        get: () => currentFoodStatsPeriod,
        set: (v) => { currentFoodStatsPeriod = v; },
        enumerable: true,
        configurable: true
    });
    Object.defineProperty(window.FoodLog, 'meta', {
        get: () => lastFoodLogsMeta,
        set: (v) => { lastFoodLogsMeta = v; },
        enumerable: true,
        configurable: true
    });
    // Backward-compatible alias for the legacy `window.foodTargets` global
    // surfaced by app.js. Settings tests + the targets save flow read this
    // directly. Kept as a live getter so writes through window.FoodLog.targets
    // stay observable on the old name.
    Object.defineProperty(window, 'foodTargets', {
        get: () => foodTargets,
        set: (v) => { foodTargets = v || { calories: 0, carbs: 0, protein: 0, fat: 0 }; },
        enumerable: true,
        configurable: true
    });
})();

const FOOD_MACROS_RANGES = ['day', 'week'];

function setFoodMacrosRange(range) {
    if (FOOD_MACROS_RANGES.indexOf(range) === -1) return;
    window.FoodLog.macrosRange = range;
    // Keep `currentFoodStatsPeriod` in sync so shiftFoodDate() steps by 7 days
    // in weekly mode and 1 day in daily mode.
    window.FoodLog.statsPeriod = range;
    syncFoodMacrosToggleActiveClass();
    loadFoodLogs();
}

function syncFoodMacrosToggleActiveClass() {
    const container = document.getElementById('food-macros-toggle');
    if (!container) return;
    container.querySelectorAll('.wg-seg__opt').forEach((btn) => {
        btn.setAttribute('aria-pressed', btn.dataset.range === window.FoodLog.macrosRange ? 'true' : 'false');
    });
}

function calculateFoodCalories(force = false) {
    const weight = parseFloat(document.getElementById('food-weight').value) || 0;
    const carbs = parseDecimal(document.getElementById('food-carbs').value) || 0;
    const protein = parseDecimal(document.getElementById('food-protein').value) || 0;
    const fat = parseDecimal(document.getElementById('food-fat').value) || 0;
    const per100g = document.getElementById('food-per-100g').checked;
    const caloriesInput = document.getElementById('food-calories');

    let totalCarbs = carbs;
    let totalProt = protein;
    let totalFat = fat;
    if (per100g) {
        totalCarbs = (carbs * weight) / 100;
        totalProt = (protein * weight) / 100;
        totalFat = (fat * weight) / 100;
    }

    const totalCals = Math.round((4 * totalCarbs) + (4 * totalProt) + (9 * totalFat));
    if (force || per100g || caloriesInput.value === '') {
        caloriesInput.value = totalCals;
    }
}

function onFoodPer100gChange() {
    syncFoodPer100gSeg();
    calculateFoodCalories(true);
}

function onFoodCaloriesFocus() {
    // No-op: focusing the calories field should not auto-uncheck the per-100g mode
    // or mutate macro values. Users can manually edit calories without losing mode context.
}

// fillFoodMacroHint renders the one quiet hint line (kit FC2/FC3, med-5jq.9)
// for the most severe of the domain's macroWarnings kinds
// (web/domain/foodmacros.js) — the flag itself is never recomputed here. N in
// the copy: macroKcal is the 4/4/9 figure of the numbers the user sees,
// kcal100 the per-100 g energy. No warning → node emptied and hidden.
function fillFoodMacroHint(node, warnings, { macroKcal = 0, kcal100 = 0 } = {}) {
    const w = Array.isArray(warnings) ? warnings : [];
    let text = '';
    if (w.includes('impossible')) text = 'Over 900 kcal per 100 g. Check the numbers.';
    else if (w.includes('inconsistent')) text = `Calories don't match the macros (≈ ${Math.round(macroKcal)}).`;
    else if (w.includes('suspicious-low')) text = `Only ${Math.round(kcal100)} kcal per 100 g. Check per 100 g vs total.`;
    node.replaceChildren();
    node.classList.toggle('hidden', !text);
    if (!text) return false;
    const ico = document.createElement('i');
    ico.className = 'wg-ico wg-ico--sm wg-warn';
    ico.appendChild(window.WGIcons.iconSvg('alert', { size: 16 }));
    node.append(ico, ` ${text}`);
    return true;
}

// The manual sheet asks the same domain check the response uses (FC3), on
// leaving a number field. Tests inject the module as window.FoodMacros; bot
// mode has no /domain/ → no hint.
function clearFoodMacroHint() {
    const node = document.getElementById('food-macro-hint');
    if (node) fillFoodMacroHint(node, []);
}

async function checkFoodMacros() {
    const node = document.getElementById('food-macro-hint');
    if (!node) return;
    const injected = window.FoodMacros && typeof window.FoodMacros.macroWarnings === 'function' ? window.FoodMacros : null;
    const mod = injected || await import('/domain/foodmacros.js').catch(() => null);
    const t = computeFoodTotals();
    // The per-100 g values the saved entry's warnings are computed from.
    const k = t.weight > 0 ? 100 / t.weight : 0;
    const per = { carbs_100g: t.carbs * k, protein_100g: t.protein * k, fat_100g: t.fat * k, energy_kcal_100g: t.calories * k };
    fillFoodMacroHint(node, mod ? mod.macroWarnings(per) : [], {
        macroKcal: 4 * t.carbs + 4 * t.protein + 9 * t.fat,
        kcal100: per.energy_kcal_100g,
    });
}

function parseOptionalNumber(rawValue) {
    const v = String(rawValue || '').trim();
    if (v === '') return null;
    const n = parseDecimal(v);
    if (Number.isNaN(n)) return null;
    return n;
}

function computeFoodTotals() {
    const carbsInput = parseOptionalNumber(document.getElementById('food-carbs').value);
    const proteinInput = parseOptionalNumber(document.getElementById('food-protein').value);
    const fatInput = parseOptionalNumber(document.getElementById('food-fat').value);
    const caloriesInput = parseOptionalNumber(document.getElementById('food-calories').value);
    const weightInput = parseOptionalNumber(document.getElementById('food-weight').value);
    const per100g = document.getElementById('food-per-100g').checked;
    const weight = weightInput && weightInput > 0 ? weightInput : 0;
    const multiplier = per100g && weight > 0 ? weight / 100 : 1;

    let totalCarbs = carbsInput === null ? null : carbsInput * multiplier;
    let totalProtein = proteinInput === null ? null : proteinInput * multiplier;
    let totalFat = fatInput === null ? null : fatInput * multiplier;
    let totalCalories = caloriesInput;

    const missing = [];
    if (totalCarbs === null) missing.push('carbs');
    if (totalProtein === null) missing.push('protein');
    if (totalFat === null) missing.push('fat');
    if (totalCalories === null) missing.push('calories');

    if (missing.length === 1) {
        const missingField = missing[0];
        if (missingField === 'calories' && totalCarbs !== null && totalProtein !== null && totalFat !== null) {
            totalCalories = (4 * totalCarbs) + (4 * totalProtein) + (9 * totalFat);
        } else if (missingField === 'carbs' && totalCalories !== null && totalProtein !== null && totalFat !== null) {
            totalCarbs = (totalCalories - (4 * totalProtein) - (9 * totalFat)) / 4;
        } else if (missingField === 'protein' && totalCalories !== null && totalCarbs !== null && totalFat !== null) {
            totalProtein = (totalCalories - (4 * totalCarbs) - (9 * totalFat)) / 4;
        } else if (missingField === 'fat' && totalCalories !== null && totalCarbs !== null && totalProtein !== null) {
            totalFat = (totalCalories - (4 * totalCarbs) - (4 * totalProtein)) / 9;
        }
    }

    return {
        weight: Math.round(weight),
        carbs: Math.round(totalCarbs || 0),
        protein: Math.round(totalProtein || 0),
        fat: Math.round(totalFat || 0),
        calories: Math.round(totalCalories || 0),
        per100g
    };
}

function toISODateLocal(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// 'Today' / 'Yesterday' / 'Tomorrow', or '' for any other day.
function foodRelativeDay(dateStr) {
    if (!dateStr) return '';
    const date = new Date(`${dateStr}T00:00:00`);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.round((date.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    return { '0': 'Today', '-1': 'Yesterday', '1': 'Tomorrow' }[String(diffDays)] || '';
}

function formatFoodDateLabel(dateStr) {
    if (!dateStr) return '';
    return foodRelativeDay(dateStr)
        || new Date(`${dateStr}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function formatFoodDateSubtitle(dateStr) {
    if (!dateStr) return '';
    const parts = dateStr.split('-');
    if (parts.length !== 3) return dateStr;
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
}

// "Mon 21.12"
function foodShortDay(dateStr) {
    const weekday = new Date(`${dateStr}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short' });
    return `${weekday} ${formatFoodDateSubtitle(dateStr).slice(0, 5)}`;
}

// A day as the sheets and messages name it (kit FD2): "Yesterday", "Mon 21.12".
function foodDayName(dateStr) {
    return foodRelativeDay(dateStr) || foodShortDay(dateStr);
}

// Same buckets as web/domain/food.js mealNameForHour (the log's groups).
function foodMealName(d) {
    const h = d.getHours();
    if (h >= 5 && h < 11) return 'Breakfast';
    if (h >= 11 && h < 16) return 'Lunch';
    if (h >= 16 && h < 22) return 'Dinner';
    return 'Snack';
}

// Add on an earlier day (kit FD1–FD7, med-26wb). The time last used per
// earlier day, day → [hour, minute]: in this page only, gone on reload.
const foodLastTimes = new Map();

function rememberFoodTime(eatenAt) {
    const day = toISODateLocal(eatenAt);
    if (day < toISODateLocal(new Date())) foodLastTimes.set(day, [eatenAt.getHours(), eatenAt.getMinutes()]);
}

// The time Add starts with on `day`: null (now) for today and later; on an
// earlier day the time last used there, else the clock's, else 22:00 while
// the clock is before 05:00 (00:30 would be the start of that day).
function foodStartTime(day) {
    const now = new Date();
    if (!day || day >= toISODateLocal(now)) return null;
    const [h, min] = foodLastTimes.get(day) || (now.getHours() < 5 ? [22, 0] : [now.getHours(), now.getMinutes()]);
    const [y, m, d] = day.split('-').map(Number);
    const at = new Date(y, m - 1, d, h, min);
    // A clock change late in the evening can push a missing time past midnight.
    return toISODateLocal(at) === day ? at : new Date(y, m - 1, d, 22, 0);
}

// What the Food page's own ways to add pass to the sheet: the day on screen
// and the time to start with. The sheet never reads the page (Today's Log
// opens the same sheet and means now).
function foodPageStart() {
    const pageDay = document.getElementById('food-date-filter').value || toISODateLocal(new Date());
    return { pageDay, eatenAt: foodStartTime(pageDay) };
}

// A save's second line, "Mon 21.12 · Dinner" (kit FD4): for an entry on
// another day than today, or than the Food page shows. '' otherwise.
function foodSavedLine(eatenAt, pageDay) {
    const day = toISODateLocal(eatenAt);
    const today = toISODateLocal(new Date());
    return day === today && (!pageDay || pageDay === today) ? '' : `${foodDayName(day)} · ${foodMealName(eatenAt)}`;
}

// The message after one food is saved; plain toasts keep the 2-arg call.
function toastFoodSaved(label, eatenAt, pageDay) {
    const detail = foodSavedLine(eatenAt, pageDay);
    if (detail) safeToast(`Logged ${label}`, 'success', { detail });
    else safeToast(`Logged ${label}`, 'success');
}

// A time button shows a calendar while its form names a day (kit FD2, FD6).
function setFoodTimeIcon(btnId, name) {
    const ico = document.querySelector(`#${btnId} .wg-ico`);
    if (!ico || ico.dataset.icon === name) return;
    ico.dataset.icon = name;
    ico.replaceChildren(window.WGIcons.iconSvg(name));
}

// Day-navigator date (kit F1/F2): a relative day sits as a chip beside the
// short "Thu 08.10"; any other day spells out "Wednesday · 07.10.2026".
function formatFoodDayNavDate(dateStr) {
    const date = new Date(`${dateStr}T00:00:00`);
    const full = formatFoodDateSubtitle(dateStr);
    if (foodRelativeDay(dateStr)) {
        return foodShortDay(dateStr);
    }
    return `${date.toLocaleDateString(undefined, { weekday: 'long' })} · ${full}`;
}

// The day `steps` away from `dateStr` ('' = today): a week per step in the
// weekly range. '' when there is no such step: nothing goes past today.
function foodDayAt(dateStr, steps) {
    const date = dateStr ? new Date(`${dateStr}T00:00:00`) : new Date();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (steps > 0 && date.getTime() >= today.getTime()) return '';
    date.setDate(date.getDate() + steps * (window.FoodLog.statsPeriod === 'week' ? 7 : 1));
    return toISODateLocal(date);
}

function updateFoodDateNav() {
    const dateFilter = document.getElementById('food-date-filter');
    const chip = document.getElementById('food-date-chip');
    const text = document.getElementById('food-date-text');
    const nextBtn = document.getElementById('food-date-next-btn');
    if (!dateFilter || !nextBtn) return;

    const dateStr = dateFilter.value;
    if (!dateStr) return;

    const rel = foodRelativeDay(dateStr);
    if (chip) {
        chip.textContent = rel;
        chip.classList.toggle('hidden', !rel);
    }
    if (text) text.textContent = formatFoodDayNavDate(dateStr);

    nextBtn.disabled = !foodDayAt(dateStr, 1);
}

// The strip's neighbours: their dates, and no next box on today. Called with the
// day's list drawn: after a swipe the strip stands on a neighbour until then, and
// a new date there, or the box gone, would show for a frame.
function updateFoodStrip(dateStr) {
    const strip = document.getElementById('food-days');
    if (!strip) return;
    const next = foodDayAt(dateStr, 1);
    strip.firstElementChild.textContent = formatFoodDayNavDate(foodDayAt(dateStr, -1));
    strip.lastElementChild.textContent = next && formatFoodDayNavDate(next);
    strip.lastElementChild.classList.toggle('hidden', !next);
}

function shiftFoodDate(deltaDays) {
    const dateFilter = document.getElementById('food-date-filter');
    if (!dateFilter) return;

    const day = foodDayAt(dateFilter.value, deltaDays);
    if (!day) return;
    dateFilter.value = day;
    const loaded = loadFoodLogs();
    updateFoodDateNav();
    return loaded;
}

// The day strip (med-v7g8): previous day, the day shown, next day, a native
// scroll-snap scroller. The gesture is the engine's. The outer boxes hold a date
// only. Once the strip rests on one, the day steps as with an arrow and the strip
// jumps back to the middle box, which is never emptied.
// Chromium sends a few swipes back (2 of 40 on the emulator, WebView 113 and 124):
// too little of the finger's movement reached it. The lift's position is right
// then too, so `missed` puts the strip on the neighbour the finger went for.
function bindFoodDayStrip() {
    const strip = document.getElementById('food-days');
    if (!strip) return;
    const middle = strip.children[1];
    let drawing = false; // the day has stepped, its list is not on the page yet
    let swiped = false; // a finger moved the strip away from the middle: only then may the day step
    let from = null; // where a lone finger came down on the resting strip: x, y, the page's scroll, the day
    let missed = null; // the neighbour that finger swiped to, by the rows' rule, until the strip rests
    const day = document.getElementById('food-date-filter');
    const resting = () => Math.abs(strip.scrollLeft - middle.offsetLeft) <= 1;
    // Back to the middle in the frame that has the new day's list, never before:
    // it would show the old day's rows, open to a tap, under the new date.
    const back = () => {
        drawn.disconnect();
        if (!drawing) return;
        drawing = false;
        if (!snap.held()) snap.place(middle);
    };
    const drawn = new MutationObserver(back);
    const rest = (near, between) => {
        if (between) return swiped ? near : middle;
        if (near === middle) {
            const go = missed;
            missed = null;
            swiped = !!go && go.day === day.value && go.box.offsetWidth > 0 && !window.ModalManager.hasClosable();
            if (swiped) snap.place(go.box); // and from there as if the engine had gone on
            return null;
        }
        if (!swiped) return middle;
        swiped = false;
        missed = null;
        strip.classList.remove('wg-food-days--cut');
        // Never under an open sheet (Add or a row tapped while the strip still slid): the day stays.
        if (window.ModalManager.hasClosable()) { snap.place(middle); return null; }
        drawing = true;
        drawn.observe(document.getElementById('food-list'), { childList: true });
        // A load that ends without drawing must not leave the strip on a date.
        Promise.resolve(shiftFoodDate(near === strip.firstElementChild ? -1 : 1)).then(back, back);
        return null;
    };
    const snap = window.WGSnapStrip.bind(strip, {
        rest,
        paused: () => drawing,
        patient: () => swiped,
        down: (e) => {
            const { clientX, clientY } = e.touches[0];
            // Not a food row (its own swipe), nor a touch while the one before is undecided.
            from = resting() && !missed && e.touches.length === 1 && !e.target.closest('.wg-swipe')
                ? { x: clientX, y: clientY, top: window.scrollY, day: day.value } : null;
            missed = null;
            if (resting()) swiped = true;
        },
        up: (e) => {
            const { clientX, clientY } = e.changedTouches[0];
            const way = from && e.type === 'touchend' && !e.touches.length && window.scrollY === from.top
                && window.WGRowActions.swipeIntent(clientX - from.x, clientY - from.y);
            if (way) missed = { box: way === 'open' ? strip.lastElementChild : strip.firstElementChild, day: from.day };
            from = null;
        },
    });
    // Left open past midnight: today has a next day now.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden || drawing || !day.value) return;
        updateFoodDateNav();
        updateFoodStrip(day.value);
    });
    // Shown (also again after Back), or turned: on the middle, before it paints.
    if (typeof ResizeObserver !== 'function') return; // jsdom
    let width = 0;
    new ResizeObserver(() => {
        if (strip.clientWidth === width) return; // a list of another height
        width = strip.clientWidth;
        if (!width && swiped) strip.classList.add('wg-food-days--cut'); // left during the slide; until the day steps
        swiped = false;
        from = null;
        missed = null;
        snap.reset();
        if (width) snap.place(middle);
    }).observe(strip);
}

// Add (app bar, Today, empty-day shortcuts) opens the Add sheet (kit F4,
// features/food/add-sheet.js); opts: { view: 'describe', focusSearch, eatenAt, pageDay }.
function showAddFoodModal(opts) {
    window.FoodLog.addSheet.open(opts);
}

// Values-are segment (kit F8) over the hidden #food-per-100g checkbox the
// maths reads.
function setFoodPer100g(on) {
    const box = document.getElementById('food-per-100g');
    if (box) box.checked = !!on;
    syncFoodPer100gSeg();
}

function syncFoodPer100gSeg() {
    const box = document.getElementById('food-per-100g');
    document.querySelectorAll('#food-per-100g-seg .wg-seg__opt').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.per100g === String(!!(box && box.checked))));
    });
}

// The When chip over the hidden #food-datetime input. A new entry on another
// day than today also has the day as the form's title (kit FD6).
function syncFoodDatetimeLabel() {
    const input = document.getElementById('food-datetime');
    const label = document.getElementById('food-datetime-label');
    if (!input || !label) return;
    const d = input.value ? new Date(input.value) : null;
    const day = d && !Number.isNaN(d.getTime()) ? toISODateLocal(d) : '';
    const named = day && day !== toISODateLocal(new Date()) && !document.getElementById('food-id').value;
    document.getElementById('food-modal-day').textContent = named ? foodDayName(day) : 'Food';
    setFoodTimeIcon('food-datetime-btn', named ? 'calendar' : 'clock');
    if (!day) {
        label.textContent = 'Pick a time';
        return;
    }
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    label.textContent = `${foodDayName(day)} ${hm}`;
}

// A time chip's hidden datetime-local input: the native picker, or — with no
// programmatic picker — the input itself revealed as an editable field
// (same fallback as meds.js openMedConfirmTimePicker). Shared with add-sheet.js.
function openFoodTimeInput(input) {
    if (!input) return;
    if (typeof input.showPicker === 'function') {
        try { input.showPicker(); return; } catch (_) { /* fall back below */ }
    }
    input.classList.remove('hidden');
    input.classList.add('wg-input');
    input.removeAttribute('tabindex');
    input.removeAttribute('aria-hidden');
    input.focus();
}

// Re-hide a revealed time input when its form opens again.
function resetFoodTimeInput(input) {
    if (!input) return;
    input.classList.add('hidden');
    input.setAttribute('tabindex', '-1');
    input.setAttribute('aria-hidden', 'true');
}

function openFoodDatetimePicker() {
    openFoodTimeInput(document.getElementById('food-datetime'));
}

// Manual entry (kit F8) — the Add sheet's fallback. prefill: { name,
// barcode, eatenAt, pageDay } carried over from the sheet (search text,
// scanned code, the Food page's day).
function showManualFoodModal(prefill) {
    const p = prefill || {};
    window.FoodLog.manualPageDay = p.pageDay || '';
    window.ModalManager.food.open();
    document.getElementById('food-modal-title').innerText = 'Manual entry';

    // Duck-typed so a Date from another realm still counts.
    const given = p.eatenAt && typeof p.eatenAt.getTime === 'function' ? new Date(p.eatenAt.getTime()) : null;
    const eatenAt = given && !Number.isNaN(given.getTime()) ? given : new Date();
    resetFoodTimeInput(document.getElementById('food-datetime'));
    document.getElementById('food-id').value = '';
    document.getElementById('food-datetime').value = formatDateTimeLocalForInput(eatenAt);
    syncFoodDatetimeLabel();

    const pidEl = document.getElementById('food-log-product-id');
    if (pidEl) pidEl.value = '';
    const isMealEl = document.getElementById('food-log-is-meal');
    if (isMealEl) isMealEl.value = '';
    const linkContainer = document.getElementById('food-product-link-container');
    if (linkContainer) {
        linkContainer.replaceChildren();
        linkContainer.classList.add('hidden');
    }

    document.getElementById('food-name').value = p.name || '';
    document.getElementById('food-barcode').value = p.barcode || '';
    document.getElementById('food-weight').value = '';
    document.getElementById('food-carbs').value = '';
    document.getElementById('food-protein').value = '';
    document.getElementById('food-fat').value = '';
    document.getElementById('food-calories').value = '';
    clearFoodMacroHint();
    setFoodPer100g(true);
    const more = document.getElementById('food-modal-more');
    if (more) more.open = !!p.barcode;
    document.getElementById('food-weight').focus();

    const cache = window.FoodProducts && window.FoodProducts.cache;
    if (!cache || cache.length === 0) {
        initFoodProductsCache().then(() => renderFoodAutocomplete(window.FoodProducts.cache, false, null, false));
    } else {
        renderFoodAutocomplete(cache, false, null, false);
    }
}

function editFoodLog(id) {
    const log = window.FoodLog._logs[id];
    if (!log) return;

    window.ModalManager.food.open();
    document.getElementById('food-modal-title').innerText = 'Edit entry';
    resetFoodTimeInput(document.getElementById('food-datetime'));

    document.getElementById('food-id').value = log.id;
    const pidEl = document.getElementById('food-log-product-id');
    if (pidEl) pidEl.value = log.product_id || '';
    const isMealEl = document.getElementById('food-log-is-meal');
    if (isMealEl) isMealEl.value = log.is_meal ? 'true' : '';
    document.getElementById('food-name').value = log.name || '';
    document.getElementById('food-barcode').value = log.barcode || '';
    document.getElementById('food-weight').value = log.weight || '';
    clearFoodMacroHint();

    if (log.weight > 0) {
        setFoodPer100g(true);
        document.getElementById('food-carbs').value = +((log.carbs / log.weight) * 100).toFixed(1);
        document.getElementById('food-protein').value = +((log.protein / log.weight) * 100).toFixed(1);
        document.getElementById('food-fat').value = +((log.fat / log.weight) * 100).toFixed(1);
        calculateFoodCalories();
    } else {
        setFoodPer100g(false);
        document.getElementById('food-carbs').value = log.carbs || '';
        document.getElementById('food-protein').value = log.protein || '';
        document.getElementById('food-fat').value = log.fat || '';
        document.getElementById('food-calories').value = log.calories || '';
    }

    if (log.eaten_at) {
        document.getElementById('food-datetime').value = formatDateTimeLocalForInput(log.eaten_at);
    }
    syncFoodDatetimeLabel();

    const linkContainer = document.getElementById('food-product-link-container');
    if (log.product_id) {
        const link = document.createElement('a');
        link.href = '#';
        link.className = 'wg-link food-product-link';
        link.textContent = 'View in Food DB';
        const productId = log.product_id;
        link.addEventListener('click', (event) => {
            event.preventDefault();
            navigateToFoodProduct(event, productId);
        });
        linkContainer.replaceChildren(link);
        linkContainer.classList.remove('hidden');
    } else {
        linkContainer.replaceChildren();
        linkContainer.classList.add('hidden');
    }
    const more = document.getElementById('food-modal-more');
    if (more) more.open = !!(log.barcode || log.product_id);

    document.getElementById('food-weight').focus();
}

function closeFoodModal() {
    window.ModalManager.food.close();
}

async function saveFoodLog() {
    const id = document.getElementById('food-id').value;

    const name = document.getElementById('food-name').value;
    const dateStr = document.getElementById('food-datetime').value;

    if (!dateStr) {
        safeAlert("Please enter date.");
        return;
    }
    const totals = computeFoodTotals();
    if (totals.per100g && totals.weight <= 0) {
        safeAlert("Please enter the amount in grams, or switch Values are to total.");
        return;
    }

    const eatenAt = new Date(dateStr);
    const payload = {
        eaten_at: eatenAt.toISOString(),
        weight: totals.weight,
        carbs: totals.carbs,
        protein: totals.protein,
        fat: totals.fat,
        calories: totals.calories,
        name: name,
        barcode: document.getElementById('food-barcode').value,
        per_100g: false
    };

    const pidEl = document.getElementById('food-log-product-id');
    if (pidEl && pidEl.value) {
        // Bot-mode product ids are numeric; cloud-mode ids are string recordIds
        // (`foodproduct_…`). parseInt on a recordId yields NaN (falsy), which
        // silently drops the product link — keep numeric strings as numbers but
        // leave recordIds intact (mirrors the editingId guard below).
        payload.product_id = /^\d+$/.test(pidEl.value) ? parseInt(pidEl.value, 10) : pidEl.value;
    }

    const btn = document.getElementById('food-modal-save-btn');
    await withSubmit(btn, async () => {
        const res = await writeFoodLog(payload, id);
        if (!res) return;
        closeFoodModal();
        if (id) return;
        rememberFoodTime(eatenAt);
        // Saved to the day on screen today: the row says it, no message.
        const pageDay = window.FoodLog.manualPageDay;
        if (foodSavedLine(eatenAt, pageDay)) {
            toastFoodSaved([name || 'food', totals.weight > 0 ? `${totals.weight} g` : ''].filter(Boolean).join(' · '), eatenAt, pageDay);
        }
    });
}

// writeFoodLog — the one food-log write (manual Save, the Add sheet's search
// pick and Recent re-log): optimistic rows on both day caches keyed by the
// log's eaten_at (`food_<date>_v2` for loadFoodLogs, `food_<date>_day` for
// Today), then the POST (or PUT when `id` is set); commit + refresh on
// success, rollback on failure. Resolves the API result, null when apiCall
// already reported a failure; rethrows network errors after the rollback.
async function writeFoodLog(payload, id) {
    const isUpdate = !!id;
    const eatenAt = new Date(payload.eaten_at);
    const localDay = toISODateLocal(eatenAt);
    const v2Key = `food_${localDay}_v2`;
    const dayKey = typeof todayFoodKey === 'function'
        ? todayFoodKey(eatenAt)
        : `food_${localDay}_day`;
    // Bot-mode log ids are numeric (server JSON numbers); cloud-mode ids are
    // string recordIds (`foodlog_…`). Keep numeric strings as numbers so the
    // `l.id === editingId` match in buildOptimisticFoodCache still hits the
    // number-typed cache rows, but leave string ids intact — parseInt on a
    // recordId yields NaN, which never matches and duplicates the edited row.
    const editingId = isUpdate ? (/^\d+$/.test(id) ? parseInt(id, 10) : id) : null;
    const localId = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const optimisticLog = {
        id: editingId || localId,
        name: payload.name,
        barcode: payload.barcode,
        weight: payload.weight,
        carbs: payload.carbs,
        protein: payload.protein,
        fat: payload.fat,
        calories: payload.calories,
        eaten_at: payload.eaten_at,
        product_id: payload.product_id || null,
        isLocal: !isUpdate,
        pending: true
    };

    const handles = [];
    if (window.DataStore && typeof window.DataStore.applyOptimistic === 'function') {
        const v2Mutator = (prev) => buildOptimisticFoodCache(prev, optimisticLog, editingId, { includeWeekStats: true });
        const dayMutator = (prev) => buildOptimisticFoodCache(prev, optimisticLog, editingId, { includeWeekStats: false });
        handles.push(await window.DataStore.applyOptimistic(v2Key, v2Mutator, ['food']));
        handles.push(await window.DataStore.applyOptimistic(dayKey, dayMutator, ['food']));
    }

    let res;
    try {
        if (isUpdate) {
            res = await apiCall(`/api/food/log/${id}`, 'PUT', payload);
        } else {
            res = await apiCall('/api/food/log', 'POST', payload);
        }
    } catch (e) {
        for (const h of handles) { try { await h.rollback(); } catch (_) { /* best-effort */ } }
        throw e;
    }

    if (!res) {
        for (const h of handles) { try { await h.rollback(); } catch (_) { /* best-effort */ } }
        return null;
    }

    // The write answers with the log, not the day payload: commit the
    // optimistic rows, then invalidate `food` so the next read is authoritative.
    // Today's day key (totals only) stays painted until that read lands —
    // evicting it read the Fuel tile as 0 in between (bd med-mc9l). The v2 key
    // goes: its rows carry the local_ id behind Edit/Delete.
    for (const h of handles) {
        try { await h.commit(null); } catch (_) { /* best-effort */ }
    }
    const keep = [dayKey];
    await window.DataStore.invalidateTags(['food', 'gamification'], { keep });
    if (typeof todayFoodKey === 'function' && window.DataStore.clearCached
        && !keep.includes(todayFoodKey(new Date()))) {
        await window.DataStore.clearCached(todayFoodKey(new Date()));
    }
    loadFoodLogs();
    if (window.AppStore && window.AppStore.get('currentTab') === 'today'
        && typeof window.loadToday === 'function') {
        window.loadToday();
    }
    return res;
}

// buildOptimisticFoodCache produces the post-mutation `{ groups, weekStats? }`
// cache payload for saveFoodLog. Add/edit branches share this code path:
//   - editingId != null: find the existing log in `groups`, replace its
//     fields, and recompute that group's totals.
//   - editingId == null: append a synthetic single-entry group so the row
//     renders + the Today aggregator picks up the new calories.
//
// The renderer + aggregator only care about `groups[*].{calories, carbs,
// protein, fat, logs}`; weekStats is left untouched and reconciled on the
// next loadFoodLogs() read.
function buildOptimisticFoodCache(prev, log, editingId, opts = {}) {
    const groups = Array.isArray(prev?.groups) ? prev.groups.map((g) => ({
        ...g,
        logs: Array.isArray(g.logs) ? g.logs.slice() : []
    })) : [];

    if (editingId != null) {
        let found = false;
        for (const g of groups) {
            const idx = g.logs.findIndex((l) => l && l.id === editingId);
            if (idx === -1) continue;
            g.logs[idx] = { ...g.logs[idx], ...log };
            recomputeFoodGroupTotals(g);
            found = true;
            break;
        }
        if (!found) {
            groups.push(makeOptimisticFoodGroup(log));
        }
    } else {
        groups.push(makeOptimisticFoodGroup(log));
    }

    const next = prev && prev.incomplete === true ? { groups, incomplete: true } : { groups };
    if (opts.includeWeekStats) {
        next.weekStats = prev && prev.weekStats != null ? prev.weekStats : null;
    }
    return next;
}

function makeOptimisticFoodGroup(log) {
    let timeLabel = '';
    try {
        const d = new Date(log.eaten_at);
        if (!Number.isNaN(d.getTime())) {
            timeLabel = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
    } catch (_) { /* best-effort */ }
    const group = {
        name: log.name || 'Snack',
        time: timeLabel,
        logs: [log]
    };
    recomputeFoodGroupTotals(group);
    return group;
}

function recomputeFoodGroupTotals(group) {
    let cals = 0, carbs = 0, protein = 0, fat = 0;
    for (const l of group.logs) {
        if (Number.isFinite(l.calories)) cals += l.calories;
        if (Number.isFinite(l.carbs)) carbs += l.carbs;
        if (Number.isFinite(l.protein)) protein += l.protein;
        if (Number.isFinite(l.fat)) fat += l.fat;
    }
    group.calories = cals;
    group.carbs = carbs;
    group.protein = protein;
    group.fat = fat;
}

function setFoodStatsPeriod(period) {
    if (period !== 'day' && period !== 'week') return;
    window.FoodLog.statsPeriod = period;
    window.FoodLog.macrosRange = period;
    syncFoodMacrosToggleActiveClass();
    loadFoodLogs();
}

// Number of the read of the Food list last started / last drawn, as on Today.
let _foodListReads = { started: 0, drawn: 0 }; // module-state: order of the Food list's reads

async function loadFoodLogs() {
    const list = document.getElementById('food-list');

    await loadFoodTargets();

    const dateFilter = document.getElementById('food-date-filter');
    let dateStr = dateFilter.value;
    if (!dateStr) {
        dateStr = toISODateLocal(new Date());
        dateFilter.value = dateStr;
    }

    const sortButtons = document.querySelectorAll('.fooddb-sort-btn');
    sortButtons.forEach(btn => {
        const isActive = btn.dataset.sort === (window.FoodDB ? window.FoodDB.sort : 'usage');
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });

    // Show cached data immediately (stale-while-revalidate). Cache key
    // mirrors the always-fetch-both shape; the macros toggle reads from
    // the same cache without invalidating it.
    const cacheKey = `food_${dateStr}_v2`;
    const began = ++_foodListReads.started;
    let mine = began;
    let cached = await window.DataStore.getCached(cacheKey);
    // The day changed meanwhile: these rows must not stand under another date.
    const left = () => dateFilter.value !== dateStr;
    if (left()) return;
    // A newer read is on screen: nothing older goes over it, no cached day and no
    // skeleton either (bd med-4g8q).
    const overtaken = () => mine < _foodListReads.drawn;
    const paint = (day) => {
        if (left() || overtaken()) return;
        _foodListReads.drawn = mine;
        _renderFoodData(day.groups, day.weekStats, window.FoodLog.macrosRange, dateStr);
        renderFoodDayStatus(day.incomplete === true);
    };
    if (cached) {
        paint(cached);
    } else if (!overtaken()) {
        list.replaceChildren(createSkeleton('row', 3));
    }

    updateFoodDateNav();
    updateFoodStrip(dateFilter.value);

    const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tzOffset = new Date(`${dateStr}T00:00:00`).getTimezoneOffset();
    const tzParams = tzName
        ? `&tz=${encodeURIComponent(tzName)}`
        : `&tz_offset=${tzOffset}`;

    // One save starts several of these loads: through DataStore an older one is
    // neither cached nor drawn over a newer one or a pending write (bd med-4g8q).
    // The tag evicts the row with `invalidateTags(['food'])`, like `food_<date>_day`.
    mine = ++_foodListReads.started; // a new read: it may be newer than what was drawn since
    await window.DataStore.loadSWR({
        key: cacheKey,
        tags: ['food'],
        fetcher: async () => {
            // apiCall serves /api/food/log from the local vault via the cloud
            // shim (cachedFetch's raw-network path 404s on the account
            // subdomain, so the bot-mode branch was removed).
            const raw = await apiCall(`/api/food/log?date=${dateStr}${tzParams}`, 'GET');
            // A failed read is no answer: the cached day stays.
            if (!Array.isArray(raw) && cached) return null;
            // Without the week totals or the flag the meals still show; the last
            // known ones stand in for them, null when there are none.
            const weekStats = await apiCall(`/api/food/stats?date=${dateStr}&days=7${tzParams}`, 'GET').catch(() => null);
            return {
                groups: Array.isArray(raw) ? raw : [],
                weekStats: weekStats ?? cached?.weekStats ?? null,
                incomplete: await fetchFoodDayIncomplete(dateStr, cached?.incomplete === true)
            };
        },
        // Drawn above already, unless the row only came up since.
        onCached: (day) => {
            if (cached) return;
            cached = day;
            paint(day);
        },
        onFresh: paint,
        onError: (e) => {
            console.error(e);
            // Not over a day drawn since this load began, however late its read failed.
            if (!cached && !left() && _foodListReads.drawn < began) {
                list.replaceChildren(createErrorState('Failed to load food logs.', () => loadFoodLogs()));
            }
        }
    });
    await loadFoodIncompleteNudge();
}

// Meal list (kit F1): each meal is a .wg-section — eyebrow "Lunch · 12:42",
// the meal's kcal and a Move button in the head — over a .wg-list of .wg-row
// items. Tap a row to edit; swipe / the overflow menu has Edit and Delete.
function renderFoodMealGroup(group) {
    const groupEl = document.createElement('section');
    groupEl.className = 'wg-section wg-food-meal-group';

    const header = document.createElement('div');
    header.className = 'wg-section__head';

    const title = document.createElement('span');
    title.className = 'wg-eyebrow wg-eyebrow--dot wg-food-meal-group__title';
    title.textContent = `${group.name || 'Meal'}${group.time ? ` · ${group.time}` : ''}`;
    header.appendChild(title);

    const trail = document.createElement('span');
    trail.className = 'wg-hstack';
    const total = document.createElement('span');
    total.className = 'wg-meta wg-food-meal-group__total';
    total.textContent = `${Math.round(group.calories || 0)} kcal`;
    trail.appendChild(total);

    if ((group.logs || []).length) {
        const moveBtn = document.createElement('button');
        moveBtn.type = 'button';
        moveBtn.className = 'wg-btn wg-btn--ghost wg-btn--icon wg-btn--sm wg-food-meal-group__move';
        moveBtn.setAttribute('aria-label', 'Move to another day');
        moveBtn.title = 'Move to another day';
        const ico = document.createElement('i');
        ico.className = 'wg-ico';
        ico.appendChild(window.WGIcons.iconSvg('calendar', { size: 16 }));
        moveBtn.appendChild(ico);
        moveBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            openFoodMoveSheet(group);
        });
        trail.appendChild(moveBtn);
    }
    header.appendChild(trail);
    groupEl.appendChild(header);

    if ((group.logs || []).length) {
        const rows = document.createElement('div');
        rows.className = 'wg-list';
        group.logs.forEach(log => {
            window.FoodLog.setLog(log.id, log);
            rows.appendChild(renderFoodItemRow(log));
        });
        groupEl.appendChild(rows);
    }

    return groupEl;
}

function renderFoodItemRow(log) {
    const item = document.createElement('div');
    item.className = 'wg-row wg-food-item-row';
    item.setAttribute('data-log-id', String(log.id));

    const body = document.createElement('span');
    body.className = 'wg-row__body';

    const name = document.createElement('span');
    name.className = 'wg-row__title';
    if (log.is_meal) {
        const ico = document.createElement('i');
        ico.className = 'wg-ico wg-food-item-row__meal-ico';
        ico.appendChild(window.WGIcons.iconSvg('food', { size: 14 }));
        name.appendChild(ico);
    }
    name.appendChild(document.createTextNode(log.name || 'Food'));
    body.appendChild(name);

    const meta = document.createElement('span');
    meta.className = 'wg-row__meta';
    const macros = document.createElement('span');
    macros.textContent = `${Math.round(log.weight || 0)} g · P ${Math.round(log.protein || 0)} · F ${Math.round(log.fat || 0)}`;
    meta.appendChild(macros);
    const syncChip = window.WGChip.sync(log);
    if (syncChip) meta.appendChild(syncChip);
    body.appendChild(meta);
    item.appendChild(body);

    const kcal = document.createElement('span');
    kcal.className = 'wg-row__value wg-row__value--sun';
    kcal.textContent = String(Math.round(log.calories || 0));
    const unit = document.createElement('small');
    unit.textContent = 'kcal';
    kcal.appendChild(unit);
    item.appendChild(kcal);

    const trail = document.createElement('span');
    trail.className = 'wg-row__trail';
    item.appendChild(trail);

    return window.WGRowActions.attach(item, {
        label: log.name || 'Food',
        trail,
        tapEdits: true,
        onEdit: () => editFoodLog(log.id),
        onDelete: () => deleteFoodLog(log.id),
    });
}

// Empty day (kit F3): secondary shortcuts to the fast paths; Add in the app
// bar stays the one primary.
function renderFoodEmptyDay(dateStr) {
    const card = document.createElement('div');
    card.className = 'wg-card wg-card--flush';
    card.appendChild(createEmptyState({
        icon: 'food',
        title: foodRelativeDay(dateStr) === 'Today' ? 'No food logged today' : 'No food logged this day',
        body: 'Snap a photo, scan a barcode or just describe the meal. Totals and macros fill in here.',
        actions: [
            { label: 'Search', icon: 'search', onClick: () => showAddFoodModal({ ...foodPageStart(), focusSearch: true }) },
            { label: 'Scan', icon: 'barcode', onClick: () => { showAddFoodModal(foodPageStart()); window.ModalManager.foodScanner.open(); } },
            { label: 'Photo', icon: 'camera', onClick: () => triggerFoodPhotoPicker(foodPageStart()) },
            { label: 'Describe', icon: 'sparkle', onClick: () => showAddFoodModal({ ...foodPageStart(), view: 'describe' }) },
        ],
    }));
    return card;
}

function _renderFoodData(groups, weekStats, range, dateStr) {
    const list = document.getElementById('food-list');

    list.replaceChildren();
    let dayCals = 0, dayCarbs = 0, dayProt = 0, dayFat = 0;
    window.FoodLog.setCurrent({});

    if (!groups || groups.length === 0) {
        list.appendChild(renderFoodEmptyDay(dateStr));
    } else {
        groups.forEach(group => {
            dayCals += Number(group.calories) || 0;
            dayCarbs += Number(group.carbs) || 0;
            dayProt += Number(group.protein) || 0;
            dayFat += Number(group.fat) || 0;

            list.appendChild(renderFoodMealGroup(group));
        });
    }

    const isWeek = range === 'week';
    const stats = weekStats || {};

    if (isWeek) {
        // Counts come from the domain (food.stats): flagged-incomplete days are
        // already out of the sums. A cache row from before days_logged existed
        // falls back to the full window.
        const days = Number(stats.days) > 0 ? Number(stats.days) : 7;
        const daysLogged = Number.isFinite(stats.days_logged) ? stats.days_logged : days;
        renderFoodMacrosCard(
            Math.round(Number(stats.calories) || 0),
            Math.round(Number(stats.carbs) || 0),
            Math.round(Number(stats.protein) || 0),
            Math.round(Number(stats.fat) || 0),
            window.FoodLog.targets,
            { range: 'week', days, daysLogged, daysExcluded: Number(stats.days_excluded) || 0 }
        );
    } else {
        renderFoodMacrosCard(
            Math.round(dayCals),
            Math.round(dayCarbs),
            Math.round(dayProt),
            Math.round(dayFat),
            window.FoodLog.targets,
            { range: 'day' }
        );
    }

    syncFoodMacrosToggleActiveClass();

}

// Phase 4, Task 4 — populate the Wandergeek daily macros card. Renders the
// big mono kcal total, the sun-tinted "NN% of target" subtitle, and four
// WGMacroBar rows (Energy / Protein / Carbs / Fat) into the existing
// #food-macros-card shell. Empty-state callers pass zeros; bars collapse
// to 0% rather than being hidden. Missing targets fall back to "—" in the
// bar's target suffix and to "—% of target" in the card header.
function renderFoodMacrosCard(calories, carbs, protein, fat, targets, opts) {
    const card = document.getElementById('food-macros-card');
    if (!card) return;

    const safeTargets = targets || {};
    const range = (opts && opts.range) || 'day';
    // Week mode: `targets` are daily; scale them by the counted days, not 7,
    // so a week with flagged-incomplete days is measured against what was counted.
    const daysLogged = range === 'week' ? Number(opts.daysLogged) || 0 : 1;
    const dailyOrZero = (v) => (Number(v) > 0 ? Number(v) : 0);
    const noTargets = !(dailyOrZero(safeTargets.calories) || dailyOrZero(safeTargets.carbs)
        || dailyOrZero(safeTargets.protein) || dailyOrZero(safeTargets.fat));
    const targetCalories = dailyOrZero(safeTargets.calories) * daysLogged;
    const targetCarbs = dailyOrZero(safeTargets.carbs) * daysLogged;
    const targetProtein = dailyOrZero(safeTargets.protein) * daysLogged;
    const targetFat = dailyOrZero(safeTargets.fat) * daysLogged;

    const safeCalories = Number.isFinite(calories) && calories > 0 ? calories : 0;

    const kcalEl = document.getElementById('food-macros-card-kcal');
    if (kcalEl) kcalEl.textContent = String(Math.round(safeCalories));

    const percentBox = document.getElementById('food-macros-card-percent');
    if (percentBox) percentBox.classList.toggle('hidden', noTargets);
    const percentEl = document.getElementById('food-macros-card-percent-value');
    if (percentEl) {
        if (targetCalories > 0) {
            const pct = Math.round((safeCalories / targetCalories) * 100);
            percentEl.textContent = `${pct}%`;
        } else {
            percentEl.textContent = '—';
        }
    }

    const avgEl = document.getElementById('food-macros-card-avg');
    if (avgEl) {
        if (range === 'week' && safeCalories > 0 && daysLogged > 0) {
            const excluded = Number(opts.daysExcluded) || 0;
            avgEl.textContent = `avg ${Math.round(safeCalories / daysLogged).toLocaleString()} kcal/day`
                + ` · ${daysLogged} of ${Number(opts.days) || 7} days logged`
                + (excluded > 0 ? ` · ${excluded} not counted` : '');
            avgEl.classList.remove('hidden');
        } else {
            avgEl.textContent = '';
            avgEl.classList.add('hidden');
        }
    }

    const bars = document.getElementById('food-macros-card-bars');
    if (bars) {
        bars.replaceChildren();
        if (noTargets) {
            // Kit F3: no targets → one inline line, not four 0% bars.
            // ponytail: lands on Settings home (Targets is a row there); pushing
            // the Targets page directly needs the Settings bundle loaded first.
            bars.appendChild(createEmptyState({
                icon: 'flag',
                title: 'No daily target set',
                body: 'Set kcal and macro targets to see progress.',
                inline: true,
                actions: [{ label: 'Set targets', onClick: () => switchTab('settings') }],
            }));
        } else if (window.WGMacroBar && typeof window.WGMacroBar.render === 'function') {
            const rows = [
                { label: 'Energy', value: calories, target: targetCalories, unit: 'kcal', variant: 'energy' },
                { label: 'Protein', value: protein, target: targetProtein, unit: 'g', variant: 'protein' },
                { label: 'Carbs', value: carbs, target: targetCarbs, unit: 'g', variant: 'carbs' },
                { label: 'Fat', value: fat, target: targetFat, unit: 'g', variant: 'fat' }
            ];
            rows.forEach(row => bars.appendChild(window.WGMacroBar.render(row)));
        }
    }

    card.classList.remove('hidden');
}

async function loadFoodTargets() {
    const cachedTargets = await window.DataStore.getCached('food_targets');
    if (cachedTargets) {
        window.FoodLog.targets = cachedTargets;
    }

    try {
        const fresh = await window.DataStore.fetchFresh('food_targets', async () => {
            const targets = await apiCall('/api/food/settings/targets', 'GET');
            return {
                calories: targets?.calories || 0,
                carbs: targets?.carbs || 0,
                protein: targets?.protein || 0,
                fat: targets?.fat || 0
            };
        });
        if (!fresh) return; // overtaken by a save, which has set them
        window.FoodLog.targets = fresh;

        const calsInput = document.getElementById('food-target-calories');
        const carbsInput = document.getElementById('food-target-carbs');
        const protInput = document.getElementById('food-target-protein');
        const fatInput = document.getElementById('food-target-fat');
        if (calsInput) calsInput.value = window.FoodLog.targets.calories || '';
        if (carbsInput) carbsInput.value = window.FoodLog.targets.carbs || '';
        if (protInput) protInput.value = window.FoodLog.targets.protein || '';
        if (fatInput) fatInput.value = window.FoodLog.targets.fat || '';
    } catch (e) {
        console.error('Failed to load food targets:', e);
    }
}

function readFoodTargetsForm() {
    const num = (id) => parseInt(document.getElementById(id).value, 10) || 0;
    return {
        calories: num('food-target-calories'),
        carbs: num('food-target-carbs'),
        protein: num('food-target-protein'),
        fat: num('food-target-fat'),
    };
}

// Optimistic write (Critical Rule #9) on both keys that render food targets:
// 'food_targets' (Food tab) and 'settings_bundle' (Settings — every optimistic
// write reloads the current tab, and applyBundle would otherwise repaint the
// pre-save values). A failed POST rolls both back. Resolves true on success.
// `toast: false` lets the Settings Targets page (one Save for food + Journey
// bands) report once for both; it passes `payload` read before the Journey
// save, whose optimistic tab reload re-fills these inputs from the bundle.
async function saveFoodTargets({ toast = true, payload = readFoodTargetsForm() } = {}) {
    const ds = window.DataStore;
    const handles = [];
    const settle = (op) => Promise.all(handles.map((h) => h[op]()));
    try {
        if (ds && typeof ds.applyOptimistic === 'function') {
            // No tags on food_targets: the registry maps it to tag null, so the
            // invalidateTags below must not evict the row just committed.
            handles.push(await ds.applyOptimistic('food_targets', () => ({ ...payload }), []));
            // settings_bundle keeps its loadSWR tags (features/settings.js).
            handles.push(await ds.applyOptimistic('settings_bundle',
                (prev) => (prev ? { ...prev, foodTargets: { ...payload } } : prev),
                ['settings', 'food_targets', 'feature_settings']));
        }
        const res = await apiCall('/api/food/settings/targets', 'POST', payload);
        if (!res) {
            // apiCall already surfaced the failure; don't stack a second message.
            await settle('rollback');
            return false;
        }
        await settle('commit');
    } catch (e) {
        await settle('rollback');
        console.error('Failed to save food targets:', e);
        safeToast('Failed to save food targets', 'error');
        return false;
    }

    window.FoodLog.targets = payload;
    try {
        // Nourishment scoring reads calorie/protein targets (s.food.GetTargets), so a
        // target change shifts today's HP — evict the gamification rings/journey too.
        await window.DataStore.invalidateTags(['settings', 'food_targets', 'gamification']);
    } catch (e) {
        console.warn('Failed to invalidate caches after saving food targets:', e);
    }
    if (toast) safeToast('Food targets saved', 'info');
    const currentTab = (window.AppStore && typeof window.AppStore.get === 'function' && window.AppStore.get('currentTab'))
        || document.querySelector('.view.active')?.id?.replace(/-view$/, '');
    if (currentTab === 'food') {
        loadFoodLogs();
    }
    return true;
}

// The cached day payloads a food-log delete touches: both day caches (v2 +
// Today's per-day key) for the filtered day and today.
function _foodLogDeleteOptimistic(id) {
    const dateFilter = document.getElementById('food-date-filter');
    const filterDate = dateFilter && dateFilter.value ? dateFilter.value : toISODateLocal(new Date());
    const candidateDays = new Set([filterDate, toISODateLocal(new Date())]);
    const mutator = (prev) => removeOptimisticFoodLog(prev, id);
    const out = [];
    for (const dayStr of candidateDays) {
        const dayKey = typeof todayFoodKey === 'function'
            ? todayFoodKey(new Date(`${dayStr}T00:00:00`))
            : `food_${dayStr}_day`;
        // readThrough: a day not cached yet must still open during the Undo window.
        out.push({ key: `food_${dayStr}_v2`, mutator, tags: ['food'], opts: { readThrough: true } });
        out.push({ key: dayKey, mutator, tags: ['food'] });
    }
    return out;
}

// Delete a food-log row: gone at once, Undo from the toast (kit rule 3).
function deleteFoodLog(id) {
    return deleteWithUndo({
        message: 'Entry deleted',
        optimistic: _foodLogDeleteOptimistic(id),
        remove: () => _deleteFoodLogApi(id),
        replay: { fn: '_deleteFoodLogApi', arg: id },
    });
}

// The server delete. Optimistic: drop the row from the day caches before
// awaiting the DELETE; rollback restores the prior snapshot on failure.
// Resolves true on success.
async function _deleteFoodLogApi(id, opts) {
    const handles = [];
    if (window.DataStore && typeof window.DataStore.applyOptimistic === 'function') {
        for (const o of _foodLogDeleteOptimistic(id)) {
            handles.push(await window.DataStore.applyOptimistic(o.key, o.mutator, o.tags));
        }
    }

    let res;
    try {
        res = await apiCall(`/api/food/log/${id}`, 'DELETE', null, { ...opts, deleting: true });
    } catch (e) {
        for (const h of handles) { try { await h.rollback(); } catch (_) { /* best-effort */ } }
        throw e;
    }

    if (!res) {
        for (const h of handles) { try { await h.rollback(); } catch (_) { /* best-effort */ } }
        return false;
    }

    for (const h of handles) { try { await h.commit(null); } catch (_) { /* best-effort */ } }
    await window.DataStore.invalidateTags(['food', 'gamification'], { keep: handles.map((h) => h.key) });
    loadFoodLogs();
    return true;
}

// Filter a single log id out of a cached `{ groups }` payload and recompute
// affected group totals. Groups that empty out are dropped so the renderer
// doesn't show a header with no rows.
function removeOptimisticFoodLog(prev, logId) {
    if (!prev || !Array.isArray(prev.groups)) return prev;
    const numericId = typeof logId === 'string' ? parseInt(logId, 10) : logId;
    const groups = [];
    for (const g of prev.groups) {
        const filtered = (g.logs || []).filter((l) => l && l.id !== numericId && l.id !== logId);
        if (filtered.length === (g.logs || []).length) {
            groups.push(g);
            continue;
        }
        if (filtered.length === 0) continue;
        const next = { ...g, logs: filtered };
        recomputeFoodGroupTotals(next);
        groups.push(next);
    }
    const out = prev.incomplete === true ? { groups, incomplete: true } : { groups };
    if (Object.prototype.hasOwnProperty.call(prev, 'weekStats')) {
        out.weekStats = prev.weekStats;
    }
    return out;
}

// med-don1 — move a meal group's rows (e.g. a late-uploaded photo, all stamped
// "now") to another day. Pre-checks only the newest batch: one photo shares one
// identical eaten_at, so a real meal logged nearby starts unchecked.
function foodLocalTimeHHMM(when) {
    const d = new Date(when);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function openFoodMoveSheet(group) {
    const logs = (group.logs || []).filter((l) => l && l.id != null);
    if (!logs.length) return Promise.resolve(null);
    const newestMs = Math.max(...logs.map((l) => Date.parse(l.eaten_at) || 0));
    const daysAgo = (n) => {
        const d = new Date();
        d.setDate(d.getDate() - n);
        return toISODateLocal(d);
    };

    const content = document.createElement('div');
    content.className = 'wg-food-move';

    const allLabel = document.createElement('label');
    allLabel.className = 'wg-food-move__all';
    const allBox = document.createElement('input');
    allBox.type = 'checkbox';
    allBox.className = 'wg-food-move__all-box';
    allLabel.append(allBox, ' Select all');
    content.appendChild(allLabel);

    const list = document.createElement('div');
    list.className = 'wg-food-move__items';
    const boxes = logs.map((log) => {
        const row = document.createElement('label');
        row.className = 'wg-food-move__item';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'wg-food-move__box';
        box.value = String(log.id);
        box.checked = (Date.parse(log.eaten_at) || 0) === newestMs;
        const text = document.createElement('span');
        text.textContent = `${foodLocalTimeHHMM(log.eaten_at)} · ${log.name || 'Food'} · ${Math.round(log.weight || 0)}g · ${Math.round(log.calories || 0)} kcal`;
        row.append(box, text);
        list.appendChild(row);
        return box;
    });
    content.appendChild(list);

    const chips = document.createElement('div');
    chips.className = 'wg-food-move__days';
    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    dateInput.className = 'wg-input wg-food-move__date';
    dateInput.value = daysAgo(1);
    const chipBtns = [[1, 'Yesterday'], [2, '2 days ago']].map(([n, label]) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'wg-gloss wg-food-move__chip';
        chip.dataset.daysAgo = String(n);
        chip.textContent = label;
        chip.addEventListener('click', () => { dateInput.value = daysAgo(n); syncChips(); });
        chips.appendChild(chip);
        return chip;
    });
    const syncChips = () => chipBtns.forEach((c) => {
        c.classList.toggle('wg-gloss--sun', dateInput.value === daysAgo(Number(c.dataset.daysAgo)));
    });
    dateInput.addEventListener('input', syncChips);
    dateInput.addEventListener('change', syncChips);
    chips.appendChild(dateInput);
    content.appendChild(chips);

    const timeInput = document.createElement('input');
    timeInput.type = 'time';
    timeInput.className = 'wg-input wg-food-move__time';
    timeInput.value = foodLocalTimeHHMM(newestMs);
    content.appendChild(timeInput);

    const checkedIds = () => boxes.filter((b) => b.checked).map((b) => b.value);
    let moveBtn = null;
    const syncState = () => {
        allBox.checked = boxes.every((b) => b.checked);
        if (moveBtn) moveBtn.disabled = checkedIds().length === 0;
    };
    allBox.addEventListener('change', () => {
        boxes.forEach((b) => { b.checked = allBox.checked; });
        syncState();
    });
    boxes.forEach((b) => b.addEventListener('change', syncState));

    const result = safeForm('', content, {
        title: 'Move to another day',
        confirmLabel: 'Move',
        collect: () => {
            const ids = checkedIds();
            if (!ids.length || !dateInput.value || !timeInput.value) return null;
            const target = new Date(`${dateInput.value}T${timeInput.value}`);
            if (Number.isNaN(target.getTime())) return null;
            return { ids, eatenAt: target.toISOString() };
        }
    });
    const modal = content.closest('.mt-confirm-modal');
    moveBtn = modal ? modal.querySelector('.mt-confirm-modal__confirm') : null;
    syncChips();
    syncState();

    return result.then((choice) => (choice ? moveFoodLogs(logs, choice.ids, choice.eatenAt) : null));
}

async function moveFoodLogs(groupLogs, ids, eatenAt) {
    const idSet = new Set(ids.map(String));
    const sources = groupLogs.filter((l) => idSet.has(String(l.id)));
    const moved = sources.map((l) => ({ ...l, eaten_at: eatenAt, pending: true }));
    const targetDay = toISODateLocal(new Date(eatenAt));
    const days = new Set(sources.map((l) => toISODateLocal(new Date(l.eaten_at))));
    days.add(targetDay);

    const mutatorFor = (day, includeWeekStats) => (prev) => {
        let next = prev;
        for (const l of moved) next = removeOptimisticFoodLog(next, l.id);
        if (day !== targetDay) return next;
        const group = makeOptimisticFoodGroup(moved[0]);
        group.logs = moved.slice();
        recomputeFoodGroupTotals(group);
        const out = { groups: [...((next && next.groups) || []), group] };
        if (next && next.incomplete === true) out.incomplete = true; // med-0sgs.3: keep the day flag
        if (includeWeekStats || (next && Object.prototype.hasOwnProperty.call(next, 'weekStats'))) {
            out.weekStats = next && next.weekStats != null ? next.weekStats : null;
        }
        return out;
    };

    const handles = [];
    if (window.DataStore && typeof window.DataStore.applyOptimistic === 'function') {
        for (const day of days) {
            const dayKey = typeof todayFoodKey === 'function'
                ? todayFoodKey(new Date(`${day}T00:00:00`))
                : `food_${day}_day`;
            handles.push(await window.DataStore.applyOptimistic(`food_${day}_v2`, mutatorFor(day, true), ['food']));
            handles.push(await window.DataStore.applyOptimistic(dayKey, mutatorFor(day, false), ['food']));
        }
    }
    const rollback = async () => {
        for (const h of handles) { try { await h.rollback(); } catch (_) { /* best-effort */ } }
    };

    let res;
    try {
        res = await apiCall('/api/food/log/move', 'POST', { ids, eaten_at: eatenAt });
    } catch (e) {
        await rollback();
        safeToast(`Failed to move: ${e.message}`, 'error');
        return null;
    }
    if (!res) {
        // apiCall already surfaced the error.
        await rollback();
        return null;
    }

    for (const h of handles) { try { await h.commit(null); } catch (_) { /* best-effort */ } }
    await window.DataStore.invalidateTags(['food', 'gamification']);
    safeToast(`Moved ${ids.length} item${ids.length === 1 ? '' : 's'} to ${formatFoodDateLabel(targetDay)}`);
    loadFoodLogs();
    if (window.AppStore && window.AppStore.get('currentTab') === 'today'
        && typeof window.loadToday === 'function') {
        window.loadToday();
    }
    return res;
}

// med-0sgs.3 — per-day "tracking incomplete" flag (record + routes: med-0sgs.1).
// The toggle flags the selected day; the nudge chip offers to flag a recent
// near-empty day. Flagged days keep their logs; analytics skip them.
const FOOD_NUDGE_DISMISS_KEY = 'wg-food-incomplete-nudge-dismissed';
const FOOD_NUDGE_LOOKBACK_DAYS = 3;
const FOOD_NUDGE_FALLBACK_KCAL = 800;

// A failed or empty read keeps the cached status rather than reading as "complete".
async function fetchFoodDayIncomplete(dateStr, fallback) {
    try {
        const days = await apiCall(`/api/food/days?date=${dateStr}&days=1`, 'GET');
        if (!Array.isArray(days)) return fallback;
        return days.some((d) => d && d.date === dateStr && d.incomplete === true);
    } catch (_) {
        return fallback;
    }
}

function renderFoodDayStatus(incomplete) {
    const toggle = document.getElementById('food-incomplete-toggle');
    if (toggle) toggle.checked = incomplete;
    // A flagged day's totals stay visible but dimmed, with a stale chip (kit F2).
    const excluded = incomplete && window.FoodLog.macrosRange !== 'week';
    const badge = document.getElementById('food-incomplete-badge');
    if (badge) badge.classList.toggle('hidden', !excluded);
    ['food-macros-card-total', 'food-macros-card-bars'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('wg-row--muted', excluded);
    });
}

async function setFoodDayIncomplete(dateStr, incomplete) {
    const dateFilter = document.getElementById('food-date-filter');
    if (dateFilter && dateFilter.value === dateStr) renderFoodDayStatus(incomplete);
    const handle = await window.DataStore.applyOptimistic(
        `food_${dateStr}_v2`, (prev) => (prev ? { ...prev, incomplete } : prev), ['food']);
    let res = null;
    try {
        res = await apiCall(`/api/food/days/${dateStr}`, 'PUT', { incomplete });
    } catch (_) {
        res = null; // apiCall already alerted
    }
    if (!res) {
        await handle.rollback();
        await loadFoodLogs();
        return null;
    }
    await handle.commit(null);
    await window.DataStore.invalidateTags(['food', 'gamification']);
    await loadFoodLogs();
    return res;
}

function readFoodNudgeDismissed() {
    try {
        const parsed = JSON.parse(window.localStorage.getItem(FOOD_NUDGE_DISMISS_KEY) || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return [];
    }
}

function dismissFoodNudge(dateStr) {
    // ponytail: per-viewer convenience only; keep the last 10 dates.
    const next = readFoodNudgeDismissed().filter((d) => d !== dateStr).concat(dateStr).slice(-10);
    try { window.localStorage.setItem(FOOD_NUDGE_DISMISS_KEY, JSON.stringify(next)); } catch (_) { /* best-effort */ }
    const nudge = document.getElementById('food-incomplete-nudge');
    if (nudge) nudge.classList.add('hidden');
}

// The most recent of the last 3 days (today excluded) that is unflagged,
// undismissed, and empty or under 40% of the calorie target (800 kcal with
// no target). Null when none qualifies or the reads fail.
async function findFoodNudgeDay() {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const yStr = toISODateLocal(yesterday);
    const statuses = await apiCall(`/api/food/days?date=${yStr}&days=${FOOD_NUDGE_LOOKBACK_DAYS}`, 'GET');
    if (!Array.isArray(statuses)) return null;

    const target = Number(window.FoodLog.targets && window.FoodLog.targets.calories) || 0;
    const threshold = target > 0 ? target * 0.4 : FOOD_NUDGE_FALLBACK_KCAL;
    const dismissed = new Set(readFoodNudgeDismissed());
    const candidates = statuses
        .filter((s) => s && typeof s.date === 'string' && s.incomplete !== true && !s.before_first_log && !dismissed.has(s.date))
        .sort((a, b) => (a.date < b.date ? 1 : -1));
    for (const s of candidates) {
        // Per-day stats bucket by the account timezone, same as the statuses.
        const stats = await apiCall(`/api/food/stats?date=${s.date}&days=1`, 'GET');
        if (!stats) return null;
        if ((Number(stats.calories) || 0) < threshold) return s.date;
    }
    return null;
}

async function loadFoodIncompleteNudge() {
    const nudge = document.getElementById('food-incomplete-nudge');
    const chip = document.getElementById('food-incomplete-nudge-btn');
    if (!nudge || !chip) return;
    let dateStr = null;
    try {
        dateStr = await findFoodNudgeDay();
    } catch (_) {
        dateStr = null;
    }
    nudge.classList.toggle('hidden', !dateStr);
    if (!dateStr) return;
    nudge.dataset.date = dateStr;
    // One human date, not the label plus a dd.mm.yyyy echo (med-2fn3).
    chip.textContent = `Was ${formatFoodDateLabel(dateStr)} logged incompletely? Tap to exclude it`;
}

// Click handlers bound once by index.js; the nudge carries its date.
function onFoodNudgeFlag() {
    const nudge = document.getElementById('food-incomplete-nudge');
    const dateStr = nudge && nudge.dataset.date;
    if (!dateStr) return null;
    nudge.classList.add('hidden');
    return setFoodDayIncomplete(dateStr, true);
}

function onFoodNudgeDismiss() {
    const nudge = document.getElementById('food-incomplete-nudge');
    if (nudge && nudge.dataset.date) dismissFoodNudge(nudge.dataset.date);
}

window.FoodLog.setDayIncomplete = setFoodDayIncomplete;
window.FoodLog.load = loadFoodLogs;
window.FoodLog.openMove = openFoodMoveSheet;
window.FoodLog.save = saveFoodLog;
window.FoodLog.delete = deleteFoodLog;
window.FoodLog.openAdd = showAddFoodModal;
window.FoodLog.openManual = showManualFoodModal;
window.FoodLog.write = writeFoodLog;
window.FoodLog.openEdit = editFoodLog;
window.FoodLog.close = closeFoodModal;
window.FoodLog.computeTotals = computeFoodTotals;
window.FoodLog.calculate = calculateFoodCalories;
window.FoodLog.readTargetsForm = readFoodTargetsForm;

// Back-compat: maintain the legacy `window.loadFoodLogs` / `window.loadFoodTargets`
// / `window.saveFoodTargets` names because the architecture.globals allowlist
// already calls them out as approved cross-file globals.
window.loadFoodTargets = loadFoodTargets;
window.saveFoodTargets = saveFoodTargets;
window.loadFoodLogs = loadFoodLogs;
