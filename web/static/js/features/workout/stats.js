// ====================================
// WORKOUT STATS — sub-tab loader
// ====================================
//
// Stats sub-tab range selector state (Phase 7, Task 7). Persists the active
// range the same way `mt-bp-range` / `mt-weight-range` do, with the Workouts-
// specific storage key. Keeps the range CONSISTENT across tab switches and
// reloads.
//
// med-904.2 adds a second strip above it: a VIEW toggle over three mental
// models of the same payload — consistency ("did I show up"), load ("how much
// work did I do"), balance ("what am I neglecting"). One /api/workout/stats
// fetch feeds all three (med-904.1 widened the payload), so switching views is
// a client-side re-render and never a refetch; only the range strip fetches.
//
// med-zte swapped the marks inside two of those views: consistency draws a
// GitHub-contribution day calendar instead of a sessions-per-week line, and
// load draws bars instead of a line. Still three pills, still one fetch.

const WORKOUTS_STATS_RANGE_KEY = 'mt-workouts-stats-range';
const WORKOUTS_STATS_RANGE_OPTIONS = ['7d', '30d', '90d', 'all'];
const WORKOUTS_STATS_RANGE_DEFAULT = 'all';

const WORKOUTS_STATS_VIEW_KEY = 'mt-workouts-stats-view';
const WORKOUTS_STATS_VIEW_OPTIONS = ['consistency', 'load', 'balance'];
const WORKOUTS_STATS_VIEW_DEFAULT = 'consistency';

function getActiveWorkoutsStatsRange() {
    try {
        const raw = window.localStorage.getItem(WORKOUTS_STATS_RANGE_KEY);
        if (WORKOUTS_STATS_RANGE_OPTIONS.indexOf(raw) !== -1) return raw;
    } catch (_) { /* ignore */ }
    return WORKOUTS_STATS_RANGE_DEFAULT;
}

function setActiveWorkoutsStatsRange(range) {
    if (WORKOUTS_STATS_RANGE_OPTIONS.indexOf(range) === -1) return;
    try { window.localStorage.setItem(WORKOUTS_STATS_RANGE_KEY, range); } catch (_) { /* ignore */ }
}

function getActiveWorkoutsStatsView() {
    try {
        const raw = window.localStorage.getItem(WORKOUTS_STATS_VIEW_KEY);
        if (WORKOUTS_STATS_VIEW_OPTIONS.indexOf(raw) !== -1) return raw;
    } catch (_) { /* ignore */ }
    return WORKOUTS_STATS_VIEW_DEFAULT;
}

function setActiveWorkoutsStatsView(view) {
    if (WORKOUTS_STATS_VIEW_OPTIONS.indexOf(view) === -1) return;
    try { window.localStorage.setItem(WORKOUTS_STATS_VIEW_KEY, view); } catch (_) { /* ignore */ }
}

function _formatVolume(kg) {
    if (!kg || kg === 0) return '—';
    if (kg >= 1000) return `${(kg / 1000).toFixed(1)}t`;
    return `${Math.round(kg).toLocaleString()} kg`;
}

// Balance view fold: per-body-part WORKING SETS (Hevy's "set count per muscle
// group" — the volume unit the training-science literature prescribes against),
// over every exercise trained in the range.
// The user's own library tag (`ex.body_part`, stamped by the domain) beats the
// catalog's name classifier — it is the only thing that can categorize a
// custom-named exercise.
function _computeBodyPartSets(exerciseTotals, resolveFn) {
    const totals = new Map();
    for (const ex of (exerciseTotals || [])) {
        const bp = ex.body_part || resolveFn(ex.exercise_name) || 'uncategorized';
        totals.set(bp, (totals.get(bp) || 0) + (ex.sets || 0));
    }
    return Array.from(totals.entries())
        .filter(([, sets]) => sets > 0)
        .map(([body_part, sets]) => ({ body_part, sets }))
        .sort((a, b) => b.sets - a.sets);
}

// Balance view v2 (med-904.3) — movement-pattern balance, the JEFIT Movement
// Balance Engine axis. Two opposing pairs over the SAME working sets the
// body-part split folds, so the two sections always agree. A pair with no sets
// on either side is dropped rather than drawn as an empty 0:0 row.
const WORKOUTS_MOVEMENT_PAIRS = [
    ['Pull : Push', 'pull', 'push'],
    ['Hinge : Squat', 'hinge', 'squat'],
];

// Own-baseline band headline (med-904.3). The domain computes the band; the UI
// only names the verdict.
const WORKOUTS_HARD_SET_BAND_LABELS = {
    below: 'Below your usual',
    in_range: 'In your usual range',
    above: 'Above your usual',
};

function _computeMovementSets(exerciseTotals, resolveFn) {
    const totals = { push: 0, pull: 0, hinge: 0, squat: 0 };
    for (const ex of (exerciseTotals || [])) {
        const move = resolveFn(ex.exercise_name);
        if (move && totals[move.pattern] !== undefined) totals[move.pattern] += (ex.sets || 0);
    }
    return totals;
}

function _bodyPartLabel(bodyPart) {
    return window.WorkoutExerciseCatalog.friendlyBodyPart(bodyPart)
        || (bodyPart.charAt(0).toUpperCase() + bodyPart.slice(1));
}

// -- Shared DOM recipes ---------------------------------------------------

function _buildStatTile(valueText, labelText) {
    const card = document.createElement('div');
    card.className = 'wg-card wg-workouts-stats__tile';

    const value = document.createElement('div');
    value.className = 'wg-workouts-stats__tile-value wg-mono-display';
    value.textContent = valueText;

    const label = document.createElement('div');
    label.className = 'wg-workouts-stats__tile-label';
    label.textContent = labelText;

    card.appendChild(value);
    card.appendChild(label);
    return card;
}

function _buildTileGrid(pairs) {
    const tiles = document.createElement('div');
    tiles.className = 'wg-workouts-stats__tiles';
    pairs.forEach(([value, label]) => tiles.appendChild(_buildStatTile(value, label)));
    return tiles;
}

// WGWorkoutChart renders either an <svg> or an empty-state <div>; either way it
// carries `.wg-workout-chart` so the panel styles itself consistently.
function _buildChartPanel({ sessions, range, metric, variant }) {
    const chartPanel = document.createElement('div');
    chartPanel.className = 'wg-workouts-stats__chart-panel';
    const node = window.WGWorkoutChart && typeof window.WGWorkoutChart.render === 'function'
        ? window.WGWorkoutChart.render({ sessions, range, metric, variant })
        : null;
    if (node) {
        chartPanel.appendChild(node);
    } else {
        const empty = document.createElement('div');
        empty.className = 'wg-workout-chart wg-workout-chart--empty';
        const msg = document.createElement('span');
        msg.className = 'wg-workout-chart__empty-msg';
        msg.textContent = 'No workout sessions yet';
        empty.appendChild(msg);
        chartPanel.appendChild(empty);
    }
    return chartPanel;
}

// Round-2, Task 6 — single-series chart legend. Documents which metric the
// trend line represents ("Sessions · per week") so the chart reads without a
// separate caption. The swatch + label stay outside the SVG so we don't
// over-complicate the chart component.
function _buildLegend(series, labelText) {
    const legend = document.createElement('div');
    legend.className = 'wg-workouts-stats__legend';
    legend.setAttribute('role', 'list');
    const legendChip = document.createElement('span');
    legendChip.className = 'wg-workouts-stats__legend-chip';
    legendChip.setAttribute('role', 'listitem');
    legendChip.dataset.series = series;
    const swatch = document.createElement('span');
    swatch.className = 'wg-workouts-stats__legend-swatch';
    swatch.setAttribute('aria-hidden', 'true');
    const legendLabel = document.createElement('span');
    legendLabel.className = 'wg-workouts-stats__legend-label';
    legendLabel.textContent = labelText;
    legendChip.appendChild(swatch);
    legendChip.appendChild(legendLabel);
    legend.appendChild(legendChip);
    return legend;
}

function _buildSectionLabel(text) {
    const heading = document.createElement('div');
    heading.className = 'wg-section-label wg-workouts-stats__section-label';
    heading.textContent = text;
    return heading;
}

// One `.wg-card` row: mono name, right-aligned summary, sun fill bar. `--fill-pct`
// is a token, not a colour — the one sanctioned inline `.style` in this file.
function _buildBarRow({ name, summary, pct, onOpen }) {
    const row = document.createElement('li');
    row.className = 'wg-card wg-workouts-stats__top-row';
    if (onOpen) {
        row.classList.add('wg-workouts-stats__top-row--tappable');
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.addEventListener('click', onOpen);
        row.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); }
        });
    }

    const head = document.createElement('div');
    head.className = 'wg-workouts-stats__top-row-head';

    const nameEl = document.createElement('span');
    nameEl.className = 'wg-workouts-stats__top-row-name';
    nameEl.textContent = name;

    const summaryEl = document.createElement('span');
    summaryEl.className = 'wg-workouts-stats__top-row-volume';
    summaryEl.textContent = summary;

    head.appendChild(nameEl);
    head.appendChild(summaryEl);

    const bar = document.createElement('div');
    bar.className = 'wg-workouts-stats__top-row-bar';
    const fill = document.createElement('div');
    fill.className = 'wg-workouts-stats__top-row-bar-fill';
    fill.style.setProperty('--fill-pct', `${pct}%`);
    bar.appendChild(fill);

    row.appendChild(head);
    row.appendChild(bar);
    return row;
}

// -- Consistency calendar (med-zte) ---------------------------------------
//
// Day grid, GitHub's marks on the opposite axis: N week ROWS × 7 weekday
// columns (Mon…Sun), NEWEST week on top, one cell per day of the ACTIVE range.
// It replaces the sessions-per-week line — a 2-vs-3 line is jagged noise, and
// the grid strictly contains the line's information (per-week totals are just
// a row read horizontally) plus which days you trained.
//
// Transposed (med-djsa.1) because time ran along the phone's NARROW axis:
// GitHub's 7-rows-×-N-columns wall either squeezed the cells or scrolled
// sideways at 375px. Weeks-as-rows puts time on the long, natively scrollable
// axis, and the 7-wide axis always fits. Newest week first so the row you act
// on sits under the pills; older weeks read as scroll-down history.
//
// med-djsa.4 spends the two spaces the transpose opened up, both folds of the
// same entries map: a month label in the left gutter whenever a row opens a
// new month ("when was that?"), and a per-weekday trained-day total under each
// column ("which days do I actually train?").
//
// ponytail: hard cap of 26 week rows (~6 months). Rows cost height now — 53
// would push the tiles two screens down — and `range=all` on a multi-year
// history would emit thousands of cells nobody scrolls to; raise it (or add
// paging) only if someone asks for a multi-year wall.
const CALENDAR_MAX_WEEKS = 26;
const CALENDAR_RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 };
// One initial per column. GitHub labels Mon/Wed/Fri only and lets the reader
// interpolate, which works on a desktop-width wall; on a phone the four blank
// slots just read as anonymous. Single letters cost the same column width as
// "Mon" and leave no column unlabelled.
const CALENDAR_WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
// Spelled out for the totals footer's aria-label — "3 0 2 1 0 4 0" read aloud
// is noise, and the visible header is seven ambiguous initials.
const CALENDAR_WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
// med-djsa.4: the transpose freed a left gutter, so rows can finally carry the
// month the horizontal layout had no room for (med-zte skipped it). Static
// abbreviations rather than toLocaleString — the grid is UTC-anchored ms
// arithmetic throughout and a locale month name would be the one part of it
// that moves under the user's locale.
const CALENDAR_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 86400000;

// Days since the Monday of this day's week (UTC-anchored; getUTCDay 0 = Sun).
function _sinceMonday(ms) {
    return (new Date(ms).getUTCDay() + 6) % 7;
}

// med-ouzf: the ONE "today" anchor both Stats surfaces share. The payload's
// `today` is the domain's current calendar day in the CONFIGURED timeZone —
// the same zone the buckets were computed in — so the grid and the caption
// agree with them even when the browser-local day differs (a few hours around
// a Sunday midnight). Absent or malformed (a payload cached before the domain
// emitted it) falls back to the browser-local day, the historical behavior.
function _statsTodayMs(today) {
    if (typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today)) {
        const ms = Date.parse(`${today}T00:00:00Z`);
        if (Number.isFinite(ms)) return ms;
    }
    const local = new Date();
    return Date.UTC(local.getFullYear(), local.getMonth(), local.getDate());
}

function _buildActivityCalendar(daily, range, today) {
    const entries = new Map((daily || []).map((d) => [d.date, d]));

    // Anchor "today" as a UTC midnight so every step below is plain ms
    // arithmetic that can't drift a timezone. The anchor is the DOMAIN's day
    // (med-ouzf), browser-local only as a cached-payload fallback.
    const todayMs = _statsTodayMs(today);
    // Grid ends on the Sunday of the current week so the top row is whole.
    const endMs = todayMs + (6 - _sinceMonday(todayMs)) * DAY_MS;

    const days = CALENDAR_RANGE_DAYS[range];
    const oldest = daily && daily.length
        ? Date.parse(`${daily[0].date}T00:00:00Z`)
        : todayMs;
    const firstDay = days
        ? todayMs - (days - 1) * DAY_MS
        : Math.min(Number.isFinite(oldest) ? oldest : todayMs, todayMs);
    let startMs = firstDay - _sinceMonday(firstDay) * DAY_MS;
    const capStart = endMs - (CALENDAR_MAX_WEEKS * 7 - 1) * DAY_MS;
    if (startMs < capStart) startMs = capStart;
    // startMs is a Monday and endMs a Sunday, so the inclusive span is always a
    // whole number of weeks.
    const weekCount = Math.round(((endMs - startMs) / DAY_MS + 1) / 7);

    const wrap = document.createElement('div');
    wrap.className = 'wg-workouts-stats__calendar';

    const weekdays = document.createElement('div');
    weekdays.className = 'wg-workouts-stats__calendar-weekdays';
    weekdays.setAttribute('aria-hidden', 'true');
    CALENDAR_WEEKDAYS.forEach((text) => {
        const label = document.createElement('span');
        label.className = 'wg-workouts-stats__calendar-weekday';
        label.textContent = text;
        weekdays.appendChild(label);
    });
    wrap.appendChild(weekdays);

    const grid = document.createElement('div');
    grid.className = 'wg-workouts-stats__calendar-grid';
    grid.dataset.range = range || 'all';
    grid.dataset.weeks = String(weekCount);

    // Cells stream row-first, newest week FIRST: row w starts on the Monday w
    // weeks back from the current week and runs Mon→Sun. The grid is 7 columns
    // wide, so each row is one whole week and row 0 is this one.
    let trainedDays = 0;
    let skippedDays = 0;
    // Column sums for the footer: trained days on each weekday over the whole
    // rendered span. "You never train on Wednesday" is a rest-day pattern the
    // grid makes people squint for, and it is just a column sum.
    const perWeekday = [0, 0, 0, 0, 0, 0, 0];
    let prevMonth = -1;
    for (let w = 0; w < weekCount; w++) {
        const monday = endMs - (w * 7 + 6) * DAY_MS;

        // Gutter label in column 1. Rows run newest-first, so "the row above"
        // is w-1 — a NEWER week; a row opens a month whenever its Monday
        // differs from that one. Row 0 is always labelled, and every row emits
        // a span (blank ones included) so the 8-column flow stays in step.
        const month = new Date(monday).getUTCMonth();
        const monthLabel = document.createElement('span');
        monthLabel.className = 'wg-workouts-stats__calendar-month';
        if (month !== prevMonth) monthLabel.textContent = CALENDAR_MONTHS[month];
        prevMonth = month;
        grid.appendChild(monthLabel);

        for (let d = 0; d < 7; d++) {
            const ms = monday + d * DAY_MS;
            const date = new Date(ms).toISOString().slice(0, 10);
            const entry = entries.get(date);
            // Shade by STATUS, never volume: a bodyweight session logs zero
            // tonnage and would render as a rest day on a volume-shaded grid.
            let state = 'empty';
            let what = 'nothing logged';
            if (entry && entry.completed > 0) {
                state = 'done';
                what = entry.completed === 1 ? 'completed' : `${entry.completed} completed`;
                trainedDays++;
                perWeekday[d]++;
            } else if (entry && entry.skipped > 0) {
                state = 'skipped';
                what = entry.skipped === 1 ? 'skipped' : `${entry.skipped} skipped`;
                skippedDays++;
            }
            const cell = document.createElement('div');
            cell.className = `wg-workouts-stats__calendar-cell wg-workouts-stats__calendar-cell--${state}`;
            // Days past today pad the top row to a full week; they aren't a
            // rest day yet, so they get no label.
            if (ms <= todayMs) cell.title = `${date} · ${what}`;
            grid.appendChild(cell);
        }
    }

    // The per-cell titles are tooltips, not an accessible name — screen
    // readers get one summary off the grid itself.
    grid.setAttribute('role', 'img');
    grid.setAttribute('aria-label',
        `Workout calendar, last ${weekCount} weeks: ${trainedDays} ${trainedDays === 1 ? 'day' : 'days'} trained, ${skippedDays} skipped.`);

    wrap.appendChild(grid);

    const totals = document.createElement('div');
    totals.className = 'wg-workouts-stats__calendar-totals';
    perWeekday.forEach((count, d) => {
        const cell = document.createElement('span');
        cell.className = 'wg-workouts-stats__calendar-total';
        // A zero is the insight, not an absence — it stays on screen, muted.
        if (!count) cell.classList.add('wg-workouts-stats__calendar-total--zero');
        cell.textContent = String(count);
        cell.title = `${CALENDAR_WEEKDAY_NAMES[d]} · ${count} trained`;
        totals.appendChild(cell);
    });
    totals.setAttribute('role', 'img');
    totals.setAttribute('aria-label', `Trained days per weekday: ${
        perWeekday.map((c, d) => `${CALENDAR_WEEKDAY_NAMES[d]} ${c}`).join(', ')}.`);
    wrap.appendChild(totals);

    return wrap;
}

// Week-over-week caption under the Load chart (med-djsa.5). Compares the last
// two COMPLETE ISO weeks — the current Monday's bucket is partial until Sunday,
// and counting it would report a drop every Tuesday for someone training exactly
// as usual (the honesty rule med-904.3 applied to the hard-set band).
// Presentation tier like _computeMovementSets: a two-entry subtraction on a
// payload the view already holds, bucketed against its `today` (med-ouzf).
function _buildWeekOverWeek(weekly, today) {
    // The shared anchor (med-ouzf): the domain's day when the payload carries
    // it, browser-local only for cached payloads — so the caption and the grid
    // always agree about which week is current.
    const todayMs = _statsTodayMs(today);
    const monday = (ms) => new Date(ms).toISOString().slice(0, 10);
    const currentMondayMs = todayMs - _sinceMonday(todayMs) * DAY_MS;
    const currentMonday = monday(currentMondayMs);

    // `week` is the ISO Monday as "YYYY-MM-DD", so a lexical compare IS a date
    // compare. weekly_volume arrives ascending; the filter preserves that.
    const weekOf = (w) => (w && typeof w.week === 'string' ? w.week.slice(0, 10) : '');
    const complete = (weekly || []).filter((w) => weekOf(w) && weekOf(w) < currentMonday);
    // No complete week at all = no history to talk about yet, so say nothing
    // rather than nag a brand-new user about a week they were never here for.
    if (complete.length === 0) return null;

    const p = document.createElement('p');
    p.className = 'wg-workouts-stats__delta';

    // weekly_volume is SPARSE — a week with nothing logged is ABSENT, not a zero
    // row — so the newest complete bucket is only *last week* when its Monday is
    // exactly one week back. Otherwise last week was a rest week, and naming it
    // beats both lying about which week the tonnage came from and silently
    // dropping the line.
    const lastMonday = monday(currentMondayMs - 7 * DAY_MS);
    const last = complete[complete.length - 1];
    if (weekOf(last) !== lastMonday) {
        p.textContent = 'Last week no training';
        return p;
    }

    // Same rule one week further back: an absent week before is a real zero, so
    // drop the delta rather than divide by it (and rather than print +∞).
    const priorMonday = monday(currentMondayMs - 14 * DAY_MS);
    const before = complete[complete.length - 2];
    const prior = before && weekOf(before) === priorMonday ? before : null;

    const sets = last.hard_sets || 0;
    const parts = [
        `Last week ${_formatVolume(last.volume_kg)}`,
        `${sets} hard ${sets === 1 ? 'set' : 'sets'}`,
    ];
    if (prior && prior.volume_kg > 0) {
        const pct = Math.round(((last.volume_kg || 0) - prior.volume_kg) / prior.volume_kg * 100);
        parts.push(`${pct >= 0 ? '+' : ''}${pct}% vs the week before`);
    }

    p.textContent = parts.join(' · ');
    return p;
}

// One click sends the untagged NAMES (nothing else) to the user's AI provider
// and writes the answers into the Library, then re-renders the stats.
function _buildAutoTagButton(names) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wg-gloss wg-workouts-stats__auto-tag';
    btn.textContent = `Tag ${names.length} with AI`;
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
            console.info('exercise auto-tag: sending', names);
            const tag = () => window.apiCallDirect('/api/workout/exercise-library/auto-tag', 'POST', { names });
            // Without an account an outdated trial consent is asked again here (bd med-w6gx.50).
            const local = document.documentElement.classList.contains('wg-local-vault');
            const res = await (local && window.TrialConsent ? window.TrialConsent.retryAfterConsent(tag) : tag());
            console.info('exercise auto-tag: result', res);
            const n = res && Array.isArray(res.tagged) ? res.tagged.length : 0;
            if (res && Array.isArray(res.skipped) && res.skipped.length) {
                console.warn('exercise auto-tag: provider gave no usable body part for', res.skipped);
            }
            if (window.SyncManager && typeof window.SyncManager.showToast === 'function') {
                window.SyncManager.showToast(`Tagged ${n} of ${names.length}`, 'info');
            }
            await invalidateWorkoutCache();
            await loadWorkoutStatsTab();
        } catch (e) {
            console.error('Auto-tag failed:', e);
            safeToast('Auto-tag failed: ' + (e && e.message ? e.message : e), 'error');
            btn.disabled = false;
        }
    });
    return btn;
}

function _buildHint(text) {
    const p = document.createElement('p');
    p.className = 'wg-hint wg-workouts-stats__empty';
    p.textContent = text;
    return p;
}

// Top Exercises — `.wg-section-label` heading, then a list of `.wg-card` rows
// each carrying a mono name, volume summary, and a sun-coloured fill bar.
// Tapping a row opens the per-exercise detail view (records + est-1RM /
// top-weight graphs, Phase 3 epic med-qj4).
function _appendTopExercises(section, exercises) {
    if (!exercises || exercises.length === 0) return;
    section.appendChild(_buildSectionLabel('Top Exercises · Volume'));

    const maxVol = exercises[0].total_volume_kg || 1;
    const list = document.createElement('ul');
    list.className = 'wg-workouts-stats__top-exercises';

    exercises.forEach((ex) => {
        const pct = maxVol > 0 ? (ex.total_volume_kg / maxVol * 100).toFixed(1) : 0;
        const maxW = ex.max_weight_kg > 0 ? `${ex.max_weight_kg} kg max` : '';
        list.appendChild(_buildBarRow({
            name: ex.exercise_name,
            summary: `${_formatVolume(ex.total_volume_kg)}${maxW ? ` · ${maxW}` : ''}`,
            pct,
            onOpen: () => {
                if (window.WorkoutExerciseDetail && typeof window.WorkoutExerciseDetail.open === 'function') {
                    window.WorkoutExerciseDetail.open(ex.exercise_name);
                }
            },
        }));
    });

    section.appendChild(list);
}

// -- Records (TA2, med-u7er.3) -------------------------------------------
//
// One row per lift from GET /api/workout/records: best set, its day, a PR chip
// when that set was also a new heaviest weight, est. 1RM on the right. The
// route's order and fields are final (newest record first); nothing here
// sorts, dedupes or computes. Range-free, so it is its own block above the
// views and the range pills never touch it. Bodyweight lifts have no row.
const WORKOUTS_RECORDS_SHOWN = 5;

// 'YYYY-MM-DD' (the session's local day) -> 'Thu 19.11', the plan rows' form.
function _recordDayText(day) {
    const d = _planLocalDate(day);
    return d ? `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${_planDDMM(d)}` : String(day || '');
}

function _openRecordLift(name) {
    if (window.WorkoutExerciseDetail && typeof window.WorkoutExerciseDetail.open === 'function') {
        window.WorkoutExerciseDetail.open(name);
    }
}

function _buildRecordRow(rec, onOpen) {
    const value = document.createElement('span');
    value.className = 'wg-row__value';
    const caption = document.createElement('small');
    // A high-rep set's est. 1RM carries the exercise page's caveat
    // (exercise-detail.js _confidenceFlag), in the value's own caption.
    if (rec.low_confidence) {
        caption.textContent = 'rough est. 1RM';
        value.title = `From a ${rec.reps}-rep set: the Epley formula loses accuracy above ~12 reps — treat this as a rough estimate.`;
    } else {
        caption.textContent = 'est. 1RM';
    }
    value.append(`${Math.round(Number(rec.est_1rm) || 0)} kg`, caption);

    const row = _planRow(document, {
        title: rec.exercise_name,
        meta: `${Number(rec.weight_kg) || 0} kg × ${rec.reps} · ${_recordDayText(rec.date)}`,
        trail: value,
        onClick: () => onOpen(rec.exercise_name),
    });
    row.classList.add('wg-workouts-records__row');
    if (rec.weight_pr) {
        const chip = document.createElement('span');
        chip.className = 'wg-chip wg-chip--ok wg-chip--sm';
        chip.textContent = 'PR';
        row.querySelector('.wg-row__meta').appendChild(chip);
    }
    return row;
}

function _buildRecordList(records, onOpen) {
    const list = document.createElement('div');
    list.className = 'wg-list';
    records.forEach((rec) => list.appendChild(_buildRecordRow(rec, onOpen)));
    return list;
}

// "All records" — every row, same order, on a pushed page (back = Progress).
// A row there pushes the exercise page over it, as the plan day page does.
function _openAllRecords(records) {
    if (!window.WGPage) return;
    const openOver = (name) => {
        const detail = document.createElement('div');
        window.WGPage.push({ title: name, back: 'All records', body: detail });
        window.WorkoutExerciseDetail.open(name, detail);
    };
    const body = _buildRecordList(records, openOver);
    body.classList.add('wg-workouts-records__all');
    window.WGPage.push({ title: 'All records', back: 'Progress', body });
}

function _renderWorkoutRecords(host, payload) {
    const records = payload && Array.isArray(payload.records) ? payload.records : [];
    const section = document.createElement('section');
    section.className = 'wg-section wg-workouts-records__section';

    const head = document.createElement('div');
    head.className = 'wg-section__head';
    const eyebrow = document.createElement('span');
    eyebrow.className = 'wg-eyebrow';
    eyebrow.textContent = 'Records';
    head.appendChild(eyebrow);
    if (records.length) {
        const meta = document.createElement('span');
        meta.className = 'wg-meta';
        meta.textContent = 'est. 1RM';
        head.appendChild(meta);
    }
    section.appendChild(head);

    if (records.length === 0) {
        const list = document.createElement('div');
        list.className = 'wg-list wg-workouts-records__empty';
        list.appendChild(_planRow(document, { title: 'Log a weighted set to see your records.' }));
        section.appendChild(list);
        host.replaceChildren(section);
        return;
    }

    section.appendChild(_buildRecordList(records.slice(0, WORKOUTS_RECORDS_SHOWN), _openRecordLift));
    if (records.length > WORKOUTS_RECORDS_SHOWN) {
        const more = document.createElement('div');
        more.className = 'wg-list';
        const row = _planRow(document, {
            title: 'All records',
            meta: `${records.length} lifts`,
            onClick: () => _openAllRecords(records),
        });
        row.dataset.action = 'all-records';
        more.appendChild(row);
        section.appendChild(more);
    }
    host.replaceChildren(section);
}

// Pull:Push and Hinge:Squat as split bars — the fill is the FIRST pattern's
// share of the pair, so a balanced pair sits at half and the eye reads the
// lean without doing the division.
function _appendMovementBalance(section, exercises) {
    section.appendChild(_buildSectionLabel('Movement Balance'));

    const sets = _computeMovementSets(exercises, window.WorkoutExerciseCatalog.resolveMovementPattern);
    const pairs = WORKOUTS_MOVEMENT_PAIRS.filter(([, a, b]) => sets[a] + sets[b] > 0);
    if (pairs.length === 0) {
        // Not an error: nothing logged in this range maps to a push/pull/
        // hinge/squat pattern yet (core and cardio never will).
        section.appendChild(_buildHint('Keep logging to unlock movement balance'));
        return;
    }

    const list = document.createElement('ul');
    list.className = 'wg-workouts-stats__top-exercises wg-workouts-stats__movement-balance';
    pairs.forEach(([label, a, b]) => {
        const left = sets[a];
        const right = sets[b];
        const ratio = right > 0 ? ` · ${(left / right).toFixed(1)}:1` : '';
        list.appendChild(_buildBarRow({
            name: label,
            summary: `${left} : ${right} sets${ratio}`,
            pct: (left / (left + right) * 100).toFixed(1),
        }));
    });
    section.appendChild(list);
}

// The own-baseline band as the page headline (med-djsa.3): this week's hard
// sets against the user's own trailing average, so the number is calibrated to
// them and not to a population. It sits ABOVE the view strip because it is
// range-independent (rolling 7-day windows over whole history) — a range-scoped
// view is the wrong place for a number the range pills don't move.
// `null` (no baseline yet) renders nothing: an invitation to keep logging is
// fine at the bottom of a view, not as the first thing on the tab.
function _buildHardSetHeadline(band) {
    if (!band) return null;

    const card = document.createElement('div');
    card.className = 'wg-card wg-workouts-stats__headline';

    const label = document.createElement('span');
    label.className = 'wg-workouts-stats__headline-label';
    // 'Last 7 days', not 'This week': the band is a ROLLING 7×24h window
    // (workout.js windowHardSets[0]), so on a Monday "this week" would be
    // claiming last Tuesday's sets for the current calendar week.
    label.textContent = 'Last 7 days';

    const count = document.createElement('span');
    count.className = 'wg-workouts-stats__headline-count wg-mono-display';
    count.textContent = `${band.current} hard sets`;

    const verdict = document.createElement('span');
    verdict.className = 'wg-workouts-stats__headline-verdict';
    const status = WORKOUTS_HARD_SET_BAND_LABELS[band.status] || WORKOUTS_HARD_SET_BAND_LABELS.in_range;
    verdict.textContent = `${status} (${band.low}–${band.high})`;

    card.append(label, count, verdict);
    return card;
}

// -- The three views ------------------------------------------------------

// 1. Consistency — "did I show up". med-zte swapped the sessions-per-week line
// for the day calendar above; the tiles and Top Exercises are unchanged. The
// body-part split moved out entirely — the Balance view owns it now, and
// rendering it in both was leftover duplication.
function _renderConsistencyView(section, stats, range) {
    section.appendChild(_buildActivityCalendar(stats.daily_activity, range, stats.today));

    // Every tile except Streak is scoped to the active range (the domain
    // computes them from the `range` query param); Streak is whole-history by
    // design — consecutive weeks holding ≥1 completed session, so one skipped
    // workout inside a trained week doesn't break it.
    const streakWeeks = stats.current_streak_weeks || 0;
    const bestStreakWeeks = stats.longest_streak_weeks || 0;
    section.appendChild(_buildTileGrid([
        // The best-ever run only earns label space when it beats the current
        // one: a current streak that IS the best needs no "best 4" echo, and a
        // 0/0 account gets no noise.
        [`${streakWeeks} wk`, bestStreakWeeks > streakWeeks ? `Streak · best ${bestStreakWeeks}` : 'Streak'],
        [String(stats.total_sessions || 0), 'Sessions'],
        [`${Math.round(stats.completion_rate || 0)}%`, 'Done'],
        [String(stats.skipped_sessions || 0), 'Skipped'],
    ]));

    _appendTopExercises(section, stats.top_exercises);
}

// 2. Load — "how much work did I do". Volume load = sets × reps × weight, the
// cross-app table stake (Hevy/JEFIT/Alpha Progression all lead with it).
function _renderLoadView(section, stats, range) {
    const totals = stats.totals || {};
    const easySets = totals.easy_sets || 0;
    // Guard on "did you log any working set at all", not on hard_sets alone —
    // since med-vov a range of rated-but-easy sets has hard_sets 0, and telling
    // that user "no logged sets" would be a lie about work they did log.
    if (!totals.hard_sets && !easySets) {
        section.appendChild(_buildHint('No logged sets in this range'));
        return;
    }

    const weekly = Array.isArray(stats.weekly_volume) ? stats.weekly_volume : [];
    // WGWorkoutChart's `volume` metric reads `volume` / `total_volume_kg` off
    // each entry, so map the payload's `volume_kg` onto that rather than
    // teaching the chart a fourth field name. Bars, not a line (med-zte):
    // weekly tonnage is a set of discrete buckets, and a spline through them
    // implies a continuous quantity that was never measured between Mondays.
    section.appendChild(_buildChartPanel({
        sessions: weekly.map((w) => ({ week: w.week, volume: w.volume_kg })),
        range,
        metric: 'volume',
        variant: 'bars',
    }));
    section.appendChild(_buildLegend('volume', 'Volume · per week'));

    const wow = _buildWeekOverWeek(weekly, stats.today);
    if (wow) section.appendChild(wow);

    section.appendChild(_buildTileGrid([
        [_formatVolume(totals.volume_kg), 'Volume'],
        // A hard set is one taken near failure (RPE ≥ 6); an unrated set counts
        // as hard. The excluded rated-easy sets ride in the tile's own label
        // rather than silently vanishing from a number users already saw.
        [String(totals.hard_sets || 0), easySets ? `Hard sets · ${easySets} easy` : 'Hard sets'],
        [String(totals.reps || 0), 'Reps'],
        [String(totals.pr_count || 0), 'PRs'],
    ]));

    // exercise_totals carries the same per-exercise rows with warm-ups excluded
    // and per-set weights honoured, so the list adds up to the Volume tile above
    // it. top_exercises is its top-8 slice since med-7pq (before that it carried
    // the inflated derived-scalar math), so the fallback path only differs for a
    // payload cached before med-904.1.
    _appendTopExercises(section, (stats.exercise_totals || stats.top_exercises || []).slice(0, 8));
}

// 3. Balance — "what am I neglecting". Sets per body part plus, crucially, the
// body parts with ZERO sets in the range (JEFIT's BodyMap framing: absence is
// the insight nobody else surfaces), then the movement-pattern ratios.
//
// The ratios sit behind the same guards as the split — they read the same rows
// through the same catalog, so a view that has just said "no exercises logged"
// must not then argue about ratios. (The hard-set band used to live here too;
// med-djsa.3 promoted it to the headline above the view strip.)
async function _renderBalanceView(section, stats) {
    await _appendBodyPartBalance(section, stats.exercise_totals || []);
}

async function _appendBodyPartBalance(section, exercises) {
    if (exercises.length === 0) {
        section.appendChild(_buildHint('No exercises logged in this range'));
        return;
    }

    const map = await window.WorkoutExerciseCatalog.load();
    if (map.size === 0) {
        // Same skip-rather-than-mislead posture as the consistency split: with
        // no catalog every exercise would resolve to 'uncategorized'.
        section.appendChild(_buildHint('Body-part catalog unavailable'));
        return;
    }

    const split = _computeBodyPartSets(exercises, window.WorkoutExerciseCatalog.resolveBodyPart);
    const totalSets = split.reduce((sum, s) => sum + s.sets, 0);
    if (totalSets === 0) {
        section.appendChild(_buildHint('No logged sets in this range'));
        return;
    }

    section.appendChild(_buildSectionLabel('Sets per Body Part'));
    const maxSets = split[0].sets || 1;
    const list = document.createElement('ul');
    list.className = 'wg-workouts-stats__top-exercises wg-workouts-stats__body-split';
    split.forEach(({ body_part, sets }) => {
        const share = Math.round(sets / totalSets * 100);
        list.appendChild(_buildBarRow({
            name: _bodyPartLabel(body_part),
            summary: `${sets} ${sets === 1 ? 'set' : 'sets'} · ${share}%`,
            pct: (sets / maxSets * 100).toFixed(1),
        }));
    });
    section.appendChild(list);

    // Name the exercises behind "Uncategorized" so the user can tag them in
    // the Library instead of guessing which rows the catalog failed on.
    const untagged = exercises
        .filter((ex) => (ex.sets || 0) > 0 && !ex.body_part && !window.WorkoutExerciseCatalog.resolveBodyPart(ex.exercise_name))
        .map((ex) => ex.exercise_name);
    if (untagged.length > 0) {
        section.appendChild(_buildHint(`Uncategorized: ${untagged.join(', ')} — set the muscle group in Library, or:`));
        section.appendChild(_buildAutoTagButton(untagged));
    }

    // Every body part the catalog knows about, minus the ones trained.
    const trained = new Set(split.map((s) => s.body_part));
    const untrained = [...new Set(map.values())]
        .filter((bp) => !trained.has(bp))
        .map(_bodyPartLabel)
        .sort();

    if (untrained.length > 0) {
        section.appendChild(_buildSectionLabel('Not Trained'));
        const chips = document.createElement('div');
        chips.className = 'wg-workouts-stats__untrained';
        untrained.forEach((label) => {
            const chip = document.createElement('span');
            chip.className = 'wg-workouts-stats__untrained-chip';
            chip.textContent = label;
            chips.appendChild(chip);
        });
        section.appendChild(chips);
    }

    // The ratios come last: the body-part split is still the headline, and
    // "balanced how?" is the follow-up question.
    _appendMovementBalance(section, exercises);
}

// -- Loader + shell -------------------------------------------------------

// The tab holds two independent blocks: Records (range-free) and the stats
// views. Each has its own read and neither waits for the other. An exercise
// page opened from either replaces the whole display; its Back reloads the tab,
// which builds the two hosts again.
function _workoutStatsHosts() {
    const display = document.getElementById('workout-stats-display');
    let records = display.querySelector(':scope > .wg-workouts-records');
    let body = display.querySelector(':scope > .wg-workouts-stats-body');
    if (!records || !body) {
        records = document.createElement('div');
        records.className = 'wg-workouts-records';
        body = document.createElement('div');
        body.className = 'wg-workouts-stats-body';
        display.replaceChildren(records, body);
    }
    return { records, body };
}

async function loadWorkoutStatsTab() {
    const { records, body } = _workoutStatsHosts();
    await Promise.all([loadWorkoutRecords(records), loadWorkoutStatsBody(body)]);
}

async function loadWorkoutRecords(host) {
    await window.DataStore.loadSWR({
        key: 'workout_records',
        tags: ['workout'],
        fetcher: async () => {
            if (!window.apiCallDirect) throw new Error('apiCallDirect not available');
            return await window.apiCallDirect('/api/workout/records');
        },
        onCached: async (cached) => _renderWorkoutRecords(host, cached),
        onFresh: async (fresh) => _renderWorkoutRecords(host, fresh),
        onError: async (error, cached) => {
            // The stats block below shows the offline state; Records just
            // stays off rather than claiming "no records".
            console.error('Error loading workout records:', error);
            if (!cached) host.replaceChildren();
        }
    });
}

async function loadWorkoutStatsBody(container) {
    const range = getActiveWorkoutsStatsRange();
    await window.DataStore.loadSWR({
        key: 'workout_stats',
        tags: ['workout'],
        // apiCallDirect throws on offline/5xx so a post-mutation refresh
        // failure routes through onError. The legacy apiCall path returned
        // null on offline; with no `allowNullFresh` and no cached value
        // (just cleared by invalidateWorkoutCache), loadSWR would skip
        // BOTH onFresh and onError, leaving the previously-rendered stats
        // DOM visible after a successful save followed by a failed refresh.
        fetcher: async () => {
            if (!window.apiCallDirect) throw new Error('apiCallDirect not available');
            return await window.apiCallDirect(`/api/workout/stats?range=${encodeURIComponent(range)}`);
        },
        onCached: async (cached) => {
            // One cache key holds whichever range was fetched last. Painting a
            // different range's numbers under freshly-switched pills reads as a
            // bug, so skip the cached paint and wait for the fetch (local-first:
            // it resolves in ms).
            if (cached && cached.range && cached.range !== range) return;
            _renderWorkoutStats(container, cached);
        },
        onFresh: async (stats) => {
            _renderWorkoutStats(container, stats);
        },
        onError: async (error, cached) => {
            console.error('Error loading stats:', error);
            if (!cached) {
                container.replaceChildren(createOfflineEmptyState({ reason: error }));
            }
        }
    });
}

// Build one kit `.wg-seg` strip (range = `--sm`). Selection = aria-pressed;
// `onPick` fires after it has moved.
function _buildSegmentedStrip({ block, options, labels, active, onPick }) {
    const strip = document.createElement('div');
    strip.className = `wg-seg wg-workouts-stats__${block}${block === 'range' ? ' wg-seg--sm' : ''}`;
    strip.setAttribute('role', 'group');
    const buttons = new Map();
    options.forEach((value) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wg-seg__opt';
        btn.dataset[block] = value;
        btn.textContent = labels[value];
        btn.setAttribute('aria-pressed', value === active ? 'true' : 'false');
        btn.addEventListener('click', () => {
            buttons.forEach((b, key) => b.setAttribute('aria-pressed', key === value ? 'true' : 'false'));
            onPick(value);
        });
        buttons.set(value, btn);
        strip.appendChild(btn);
    });
    return strip;
}

function _renderWorkoutStats(container, stats) {
    if (!stats) {
        container.replaceChildren(createEmptyState({
            icon: 'chart',
            title: 'No statistics available yet',
            body: 'Finish a workout and your volume, top exercises and records show up here.',
        }));
        return;
    }

    const root = document.createElement('div');
    root.className = 'wg-workouts-stats';

    let activeRange = getActiveWorkoutsStatsRange();
    let activeView = getActiveWorkoutsStatsView();

    // Each render swaps in a FRESH section element, so an async body-part
    // append from the view we just left cannot land in the live one.
    let section = document.createElement('div');
    const renderView = () => {
        const next = document.createElement('div');
        next.className = 'wg-workouts-stats__view-body';
        if (activeView === 'load') _renderLoadView(next, stats, activeRange);
        else if (activeView === 'balance') _renderBalanceView(next, stats);
        else _renderConsistencyView(next, stats, activeRange);
        root.replaceChild(next, section);
        section = next;
    };

    // TA2: the views sit under a "Trends" head, below the Records block.
    const trends = document.createElement('div');
    trends.className = 'wg-section__head';
    const trendsLabel = document.createElement('span');
    trendsLabel.className = 'wg-eyebrow';
    trendsLabel.textContent = 'Trends';
    trends.appendChild(trendsLabel);
    root.appendChild(trends);

    // Above the strips: the one range-independent line on the tab, so it reads
    // the same on every view instead of hiding at the bottom of Balance.
    const headline = _buildHardSetHeadline(stats.hard_set_band);
    if (headline) root.appendChild(headline);

    root.appendChild(_buildSegmentedStrip({
        block: 'view',
        options: WORKOUTS_STATS_VIEW_OPTIONS,
        labels: { consistency: 'Consistency', load: 'Load', balance: 'Balance' },
        active: activeView,
        onPick: (view) => {
            setActiveWorkoutsStatsView(view);
            activeView = view;
            // No refetch: every view reads the payload already in hand.
            renderView();
        },
    }));

    root.appendChild(_buildSegmentedStrip({
        block: 'range',
        options: WORKOUTS_STATS_RANGE_OPTIONS,
        labels: { '7d': '7d', '30d': '30d', '90d': '90d', 'all': 'All' },
        active: activeRange,
        onPick: (range) => {
            setActiveWorkoutsStatsRange(range);
            activeRange = range;
            // Repaint from the payload we already hold (instant); the reload
            // swaps in the numbers for the new window, which only the domain
            // can compute. Stats only: Records is range-free.
            renderView();
            loadWorkoutStatsBody(container);
        },
    }));

    root.appendChild(section);
    renderView();

    container.replaceChildren(root);
}

window.WorkoutStats = {
    load: loadWorkoutStatsTab,
    getRange: getActiveWorkoutsStatsRange,
    setRange: setActiveWorkoutsStatsRange,
    getView: getActiveWorkoutsStatsView,
    setView: setActiveWorkoutsStatsView
};
