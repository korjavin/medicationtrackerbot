// ====================================
// WORKOUT — Orchestrator
// ====================================
//
// Thin orchestrator for the Workouts section. Owns:
//   - sub-tab routing (Timeline `history` / Plans `groups` / Progress `stats`;
//     legacy `exercises` / `equipment` open their Library page over Plans)
//   - workout-cache invalidation helper
//   - top-level controls binding (modal buttons, day-selectors)
//
// Module-level mutable state is forbidden in the extracted feature files; the
// 6 "currently editing" globals from the original workout.js are eliminated by
// each owner file storing them in a closure and exposing read/write accessors
// on window.WorkoutEdit (see groups.js / variants.js / exercises.js).
//
// Load order: this file MUST be loaded last in the workout sub-tree because it
// depends on functions declared in groups.js / variants.js / exercises.js /
// library.js / equipment.js / history.js / miband.js / sessions.js / stats.js /
// next-card.js.

// Workout-tag registration happens at boot via CacheKeys.registerAll() — see
// web/static/js/core/cache-keys.js for the single source of truth.

async function invalidateWorkoutCache() {
    if (window.DataStore?.invalidateTags) {
        await window.DataStore.invalidateTags(['workout']);
    }
    if (window.MedTrackerDB?.WorkoutStore?.clearCache) {
        try { await window.MedTrackerDB.WorkoutStore.clearCache(); } catch (_) { /* best-effort */ }
    }
}

// ====================================
// TAB SWITCHING
// ====================================

// Sub-tab state (Phase 7, Task 2). Mirrors the `mt-meds-subtab` /
// `mt-food-subtab` pattern — one of `history` (Timeline), `groups` (Plans),
// `stats` (Progress), persisted to localStorage so the user's choice survives
// reload. Default is `history`. The strip has those three (kit TA1,
// med-u7er.4); Exercises and Equipment are pages pushed over Plans from its
// Library rows (med-u7er.2, kit TA3): a stored value from before reads as
// Plans and is never written again, and switchWorkoutTab('exercises' |
// 'equipment') (share.js's gym import) opens Plans, then that page.
const WORKOUTS_SUBTAB_STORAGE_KEY = 'mt-workouts-subtab';
const WORKOUTS_SUBTAB_OPTIONS = ['history', 'groups', 'stats'];
const WORKOUTS_SUBTAB_LEGACY = { exercises: 'groups', equipment: 'groups' };
const WORKOUTS_SUBTAB_DEFAULT = 'history';

function getActiveWorkoutsSubTab() {
    try {
        const raw = window.localStorage.getItem(WORKOUTS_SUBTAB_STORAGE_KEY);
        const tab = WORKOUTS_SUBTAB_LEGACY[raw] || raw;
        if (WORKOUTS_SUBTAB_OPTIONS.indexOf(tab) !== -1) return tab;
    } catch (_) { /* ignore */ }
    return WORKOUTS_SUBTAB_DEFAULT;
}

function setActiveWorkoutsSubTab(tab) {
    if (WORKOUTS_SUBTAB_OPTIONS.indexOf(tab) === -1) return;
    try { window.localStorage.setItem(WORKOUTS_SUBTAB_STORAGE_KEY, tab); } catch (_) { /* ignore */ }
}

function restoreWorkoutsSubTab() {
    window.TabController.syncPressed('.workout-tab', getActiveWorkoutsSubTab());
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restoreWorkoutsSubTab, { once: true });
} else {
    restoreWorkoutsSubTab();
}

function switchWorkoutTab(tab) {
    // share.js's gym import comes through here with 'equipment': Plans
    // pressed, the page on top.
    const page = WORKOUTS_SUBTAB_LEGACY[tab] ? tab : null;
    if (page) tab = WORKOUTS_SUBTAB_LEGACY[page];
    const activated = window.TabController.activateTabGroup(tab, {
        buttonSelector: '.workout-tab',
        contentSelector: '.workout-tab-content',
        contentIdFromTab: (tabName) => `workout-${tabName}-tab`
    });
    if (!activated) return;

    if (typeof setActiveWorkoutsSubTab === 'function') setActiveWorkoutsSubTab(tab);
    closeWorkoutLibraryPages(page);

    if (tab === 'groups') { loadWorkoutGroups(); }
    // A visit opens the Timeline short again (three weeks).
    else if (tab === 'history') { loadNextWorkout(); loadWorkoutHistoryTab({ resetWeeks: true }); }
    else if (tab === 'stats') { loadWorkoutStatsTab(); }
    if (page) openWorkoutLibraryPage(page);
}

// A Library page belongs to Train: leaving the section closes it, so it
// never covers another section (e.g. a reminder deeplink to Today).
if (window.AppKernel && typeof window.AppKernel.register === 'function') {
    window.AppKernel.register('workoutLibraryPages', {
        onTabSwitch(tab) { if (tab !== 'workouts') closeWorkoutLibraryPages(); },
    });
}

window.TabController.bindTabGroup({
    container: document.querySelector('.workout-tabs'),
    buttonSelector: '.workout-tab',
    onTabSelect: switchWorkoutTab
});

// Main load function called when switching to workouts tab. Honors the
// persisted sub-tab so a user who left the screen on Plans or Progress
// returns to that view.
function loadWorkouts() {
    const stored = typeof getActiveWorkoutsSubTab === 'function' ? getActiveWorkoutsSubTab() : WORKOUTS_SUBTAB_DEFAULT;
    switchWorkoutTab(stored);
}

(function () {
    let workoutControlsBound = false;

    function bindWorkoutControls() {
        if (workoutControlsBound) return;
        workoutControlsBound = true;

        const bindClick = (id, handler) => {
            const el = document.getElementById(id);
            if (el) el.addEventListener('click', handler);
        };

        // med-2fc: no static ad-hoc Start button any more — the next-workout
        // card renders its own `Ad hoc` action and wires it directly.
        bindClick('add-exercise-library-btn', () => showExerciseLibraryModal());

        // Sheet scan-back review (bd med-qj4.9). Guarded: scan.js loads after
        // groups.js, and the Scan row only shows in cloud mode.
        bindClick('workout-scan-cancel-btn', () => { if (window.WorkoutScan) window.WorkoutScan.close(); });
        bindClick('workout-scan-confirm-btn', () => { if (window.WorkoutScan) window.WorkoutScan.confirm(); });
        bindClick('workout-scan-report-btn', () => { if (window.WorkoutScan) window.WorkoutScan.report(); });

        // Plan editor pages (med-xso6.22): Plan → Day → Exercise.
        document.querySelectorAll('.wg-workout-pages > [data-workout-page]').forEach(bindWorkoutPageControls);
        bindClick('add-variant-btn', () => addWorkoutPlanDay());
        bindClick('add-flat-exercise-btn', () => addWorkoutFlatExercise());
        bindClick('workout-group-notification-row', () => chooseWorkoutNotification());
        bindClick('workout-group-delete-btn', () => deleteOpenWorkoutPlan());
        bindClick('variant-add-exercise-btn', () => addExerciseToWorkoutDay());
        bindClick('workout-exercise-equipment-row', () => chooseWorkoutExerciseEquipment());
        bindClick('workout-exercise-suggest-apply', () => applySuggestedWeight());

        const librarySearch = document.getElementById('exercise-library-search');
        if (librarySearch) {
            librarySearch.addEventListener('input', () => setExerciseLibraryQuery(librarySearch.value));
        }
        const librarySource = document.getElementById('exercise-library-source');
        if (librarySource) {
            librarySource.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-source]');
                if (btn) setExerciseLibrarySource(btn.dataset.source);
            });
        }

        bindClick('exercise-library-cancel-btn', () => closeExerciseLibraryModal());
        bindClick('exercise-library-save-btn', () => saveExerciseLibraryItem());
        // Exercise identity (med-l5yr.4, kit EI1–EI6).
        const libraryName = document.getElementById('exercise-library-name');
        if (libraryName) libraryName.addEventListener('input', () => window.WorkoutLibrary.checkName());
        bindClick('exercise-library-merge-btn', () => window.WorkoutLibrary.openPicker('merge'));
        bindClick('exercise-library-add-name-btn', () => window.WorkoutLibrary.openPicker('names'));
        bindClick('exercise-library-picker-close', () => window.WorkoutLibrary.closePicker());
        const pickerSearch = document.getElementById('exercise-library-picker-search');
        if (pickerSearch) pickerSearch.addEventListener('input', () => window.WorkoutLibrary.repaintPicker());

        bindClick('workout-session-cancel-btn', () => closeWorkoutSessionModal());
        // Add exercise (med-okwf.2): the footer plus here; the overview's last
        // row is rendered with its own handler.
        bindClick('workout-session-add-btn', () => showAddExerciseToSessionModal());
        bindClick('workout-session-prog', () => toggleWorkoutSessionOverview());

        bindClick('session-add-exercise-cancel-btn', () => closeAddExerciseToSessionModal());

        bindClick('miband-workout-cancel-btn', () => closeMiBandWorkoutModal());
        bindClick('miband-workout-save-btn', () => saveMiBandWorkout());

        const rotatingCheckbox = document.getElementById('workout-group-rotating');
        if (rotatingCheckbox) {
            rotatingCheckbox.addEventListener('change', () => {
                toggleRotatingFields();
            });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindWorkoutControls, { once: true });
    }
    bindWorkoutControls();
})();
