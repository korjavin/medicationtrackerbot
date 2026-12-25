/**
 * architecture.globals.test.js
 *
 * Lint guard: asserts that no JS source file introduces an explicit
 * `window.<name> = ` assignment that is not on the approved list below.
 *
 * Intent: prevent uncontrolled proliferation of window globals.
 * Each entry in ALLOWED_GLOBALS must have a brief justification.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const JS_ROOT = path.join(REPO_ROOT, 'web/static/js');

/**
 * Approved window globals. New globals require a PR updating this list.
 *
 * Format: 'window.Name': reason
 */
const ALLOWED_GLOBALS = new Set([
    // Infrastructure — stable, out of scope for frontend refactoring
    'window.MedTrackerDB',              // db.js — IndexedDB facade
    'window.SyncManager',               // sync.js — online/offline UI shell (banner, toasts, status bar)
    'window.offlineAwareApiCall',       // web/cloud/js/apishim.js — public API entry point installed by installApiShim (outside the scanned tree; entry kept so the seam stays documented)
    'window.operatorName',              // web/cloud/js/apishim.js — the operator's public name for user-facing copy, one helper (web/cloud/js/operator-name.js) for modules and classic scripts (bd med-w6gx.43; outside the scanned tree)
    'window.trialAIProvider',           // web/cloud/js/apishim.js — same helper file: who gets trial AI requests, for the consent text (bd med-w6gx.43)
    'window.isServerError',             // sync.js — canonical 5xx-as-offline detector exposed so cached-fetch.js can keep the policy defined in one place
    'window.SyncDebug',                 // sync.js — dev-mode diagnostics
    'window.DataStore',                 // data-store.js — SWR cache layer
    'window.cachedFetch',               // cached-fetch.js — local-first read-through helper used by feature modules to render stale cache offline + power the freshness badge
    'window.OfflineNoCacheError',       // cached-fetch.js — typed error thrown when no cache exists and the network is unavailable; sections catch it to render an explicit empty state


    // App core (app.js)
    'window.requestTabRefresh',         // app.js — called by data-store.js on change event
    'window.reloadCurrentTab',          // app.js — called by data-store.js + sync.js
    'window.healthOverviewCacheKey',    // features/today-loader.js — timezone-qualified IndexedDB key for health overview; shared with health.js to avoid formula divergence (Plan 2026-06-10 finish-app-js-split, Task 3)

    // Core modules
    'window.apiCallDirect',             // core/api.js — low-level fetch used by feature modules that bypass offlineAwareApiCall (cached-fetch.js, meds, workout groups/stats, today-loader, journey)
    'window.AppKernel',                 // core/app-kernel.js — module registry
    'window.ChartUtils',               // core/chart-utils.js — shared SVG chart utilities
    'window.escapeHtml',               // core/utils.js — canonical HTML entity escaper; consumed by sync.js debug panel + app.js medication schedule renderer
    'window.ModalManager',              // core/modal-manager.js — modal lifecycle façade
    'window.AppStore',                  // core/store.js — ephemeral UI state
    'window.CacheKeys',                 // core/cache-keys.js — centralized registry of api_cache keys, tags, and freshness windows; registerAll() is invoked at boot so tag-based invalidation works regardless of which feature loader has executed
    'window.BackupCrypto',              // core/backup-crypto.js — thin wrapper over vendored typage (age-encryption): isAgeFile/encryptBackup/decryptBackup for passphrase (scrypt) encryption of the Settings → Import/Export vault file, browser-side in both bot and cloud modes; lazily dynamic-imports /static/vendor/age.min.js on first use (C2e Task 4)
    'window.MessengerAdapter',          // core/messenger-adapter.js — browser-only host adapter (in-app chevron + popstate back, URL start param; no dialogs — those are core/utils.js in-page safeAlert/safeConfirm); exposes init/identityToken/authHeaderName/startParam/onBack/showBack/hideBack/isPresent/isBackButtonSupported

    // Features
    'window.handleDeepLinks',           // features/deeplink-router.js — called by bootstrap.js
    'window.DoctorBrief',               // features/brief.js — doctor-visit brief (med-5k6t.2): opens #brief-modal from the Today shortcut, builds the standalone printable HTML document from GET /api/brief, and hands it to web/cloud/js/print-doc.js for print/download. buildBriefDocument + loadPrintDoc are exposed on the same object as the test seams (no separate globals).
    'window.TodayDashboard',            // features/today.js — aggregation contract consumed by the Today view renderer
    'window.TodayLoader',               // features/today-loader.js — namespace mirroring the Today view loading orchestration (loadToday, _todayRender, _todayReadCaches, fetchSettingsBundle, todayFetchSpecs, fetchNextIntakePayload, loadNextIntakeCached, todayFoodKey, healthOverviewCacheKey) extracted from app.js (Plan 2026-06-10 finish-app-js-split, Task 3). The bare function names remain the live call path (app.js switchTab/reloadCurrentTab → loadToday; food/*.js + auth-bootstrap.js → todayFoodKey/loadToday; meds-history.js → fetchNextIntakePayload); this object documents the public surface and feeds the pure features/today.js (window.TodayDashboard) renderer.
    'window.NotifyPermission',          // features/notify-permission.js — in-context notification permission (bd med-ckm5.4, kit O3): maybeAsk() opens the "Let Med Tracker remind you" sheet once per device when web/cloud/js/reminders.js has a write-triggered schedule for this device and the permission is 'default'; renderNote(el) is the shared "Reminders won't fire" warn note (med editor Times, first-run features; S8 next); state() reads the shell or browser permission; reminderHint(slot) is the one-time RD3 lock-screen hint on a reminder-opened take sheet (med-mt0l); restrictionHint() / renderRestriction() are RB1 / RB2, the phone's battery setting stops reminders (med-nt9p.78.1; reminders.js, settings.js)
    'window.TrialConsent',            // features/trial-consent.js — trial-provider consent ceremony (bd med-yor.2): request(scope) modal disclosure for the ai/voice/tg scopes that PATCHes the encrypted-vault trialconsent record via /api/settings/trial-consent; retryAfterConsent(fn) is the rerun-once seam wrapped around the food AI call sites when the gate throws trial_consent_required
    'window.WGCallAgent',               // features/elevenlabs-call.js — ElevenLabs voice agent; mountCard() fills the Today call bar (the one call surface, docks above the tab bar mid-call)
    'window.WGIcons',                   // components/wg-icons.js — Wandergeek stroke-icon registry (iconSvg(name) returns an <svg>; hydrate(root) fills .wg-ico placeholders; aliases + emoji map are data); consumed by wg-bottom-nav.js and later screens
    'window.WGPage',                    // components/wg-page.js — pushed full-screen page with the kit page bar (med-xso6.8): push({title, crumb, back, body, primary, onBack, onClose}) renders an <mt-modal class=wg-page> on the ModalManager stack so Back/Esc/popstate close one page at a time; consumed by Journey More and the screen-editor beads
    'window.WGSheet',                   // components/wg-sheet.js — kit bottom sheet on <mt-modal class="wg-modal wg-sheet"> (med-xso6.7): header({eyebrow,title,actions}) builds the .wg-sheethead for dynamic sheets (feedback, trial consent); dock() is the one visualViewport keyboard dock that keeps .wg-sheet__foot above the virtual keyboard
    'window.WGOfferCard',               // components/wg-offer-card.js — kit A1 offer card builder: create({title,meta,text,trail,onDismiss,body,actions}) + meters(rows); the one shape for the AI-trial offer on Today, Settings → AI & integrations and the onboarding trial step (med-ckm5.10, med-ta2n.2)
    'window.WGChip',                  // components/wg-chip.js — kit v2 status chip factory: create({text,state,small,icon}) for ok/warn/danger/stale/pending status and sync(row) for the one shared Pending / Sync-failed row chip (replaces emoji status tags and per-feature sync tags)
    'window.WGRowActions',              // components/wg-row-actions.js — kit v2 row actions (med-xso6.9): attach(row, {onEdit,onDelete,extra}) adds the touch swipe tray + the overflow .wg-menu (keyboard/screen-reader path) to a list row; replaces action-row.js and the per-row edit/delete icon buttons
    'window.WGSnapStrip',               // components/wg-snap-strip.js — bind(strip, {rest,…}) brings a native scroll-snap strip to rest on one box, nearest(strip) names the box in view; shared by Food's day strip and the workout's exercise strip (med-5ot3)
    'window.WGBottomNav',              // components/wg-bottom-nav.js — the 5-tab .wg-tabbar (Navigation v2); itemFor maps sections onto tabs, setBadge paints the Meds badge
    'window.rebuildCanonicalBottomNav', // features/bootstrap.js — re-mounts the tab bar with the current feature flags; called from toggleFeatureSetting() in settings.js after a feature toggle
    'window.AppNav',                    // features/app-nav.js — nav chrome around the tab bar: Health segment memory + strip, app-bar gear/route/back actions, previousTab back target, Meds badge count (med-xso6.12)
    'window.WGSparkline',               // components/wg-sparkline.js — Wandergeek SVG sparkline for Today metric tiles; stroke colour is driven by CSS variant class, not a JS colour
    'window.WGBpChart',                 // components/wg-bp-chart.js — Wandergeek BP sys/dia chart (band + lines + dotted guides + last-point markers); colours resolve via CSS classes on SVG children, never inline
    'window.WGWeightChart',             // components/wg-weight-chart.js — Wandergeek single-series weight chart with optional goal-line overlay; colours resolve via CSS classes on SVG children, never inline
    'window.WGWorkoutChart',            // components/wg-workout-chart.js — Wandergeek single-series workout activity chart for the Stats sub-tab (sessions-per-week or volume); colours resolve via CSS classes on SVG children, never inline
    'window.WGSleepChart',              // components/wg-sleep-chart.js — Wandergeek sleep stacked-bar (deep/light/rem/awake) + HR overlay chart for the Health Overview sub-tab; sleep-stage fills + HR line/dot/label resolve via CSS classes on SVG children, never inline
    'window.WGStepsChart',              // components/wg-steps-chart.js — Wandergeek single-series steps bar chart for the Health Overview sub-tab; bar fill + rotated in-bar count label colour resolve via CSS classes on SVG children, never inline
    'window.WGVitalsChart',             // components/wg-vitals-chart.js — Wandergeek area+line vitals chart (HR / SpO2) for the Health Overview sub-tab; parameterised by vital, line + area fill colour resolve via --wg-health-vitals-{vital}-* tokens on CSS classes, never inline
    'window.WGMacroBar',                // components/wg-macro-bar.js — Wandergeek Food-screen macro row (label + inset track + mono value/target); fill colour comes from .wg-macro-bar__fill--<variant> classes, fill width from a neutral --fill-pct custom property
    'window.WGToggle',                  // components/wg-toggle.js — Wandergeek toggle primitive for the Settings screen (Phase 9); renders a pill + knob driven by a hidden <input type="checkbox"> so the existing id-based change-event wiring in app.js keeps binding unchanged
    'window.AppBackButton',             // features/back-button.js — wires the in-app back chevron to section → Today navigation
    'window.AppBack',                   // features/app-back.js — the one back order (bd med-y7b4.3): step() closes the topmost sheet/dialog/page, else returns to the previous section, else false at Today; canStep(). Classic scripts in other files call it (back-button.js chevron/popstate, modal-history.js popstate, modal-manager.js Esc, app-nav.js page-bar Back), so it must be a global
    'window.AppRefresh',                // features/app-refresh.js — pull to refresh on Today and Health (bd med-y7b4.6): run(section), setImport(fn, label) from web/cloud/js/health-import.js (app shells) and setSync(fn) from web/cloud/js/cloud-boot.js (account). Module scripts in web/cloud register into it, so it must be a global
    'window.TZPlanBanner',              // features/tz-plan-banner.js — fetches GET /api/tz-plan/current and renders an actionable banner only when an active timezone-transition plan exists; bootstrap.js calls .refresh() once after auth
    'window.Gamification',              // features/journey.js — gamification Journey screen: load() reads GET /api/gamification/journey via cachedFetch + mounts the freshness chip; render(journey) paints level/HP/streak, the rings, and the narrative layer (chapters/atlas/experiments/traits/keystones — the insight-ladder card was retired in the redesign). Gated on features.gamification (nav slot filtered before mount in bootstrap.js)
    'window.editNote',                  // features/health.js — called from dynamically-built edit buttons in notes rows

    // Settings / Food — feature toggles, food targets, reminder settings
    // (formerly produced by features/settings.js, deleted 2026-05-13;
    //  the live owners are app.js, features/food.js, and core/utils.js)
    'window.featureSettings',           // app.js — ephemeral cache of current feature flags
    'window.saveTabOrder',              // app.js — persists Today card order to DB
    'window.featureSettingsLoaded',     // app.js — flag: settings have been fetched at least once
    'window.switchTab',                 // app.js — top-level tab switcher (becomes window.switchTab via global scope)
    'window.FoodActions',               // features/food/photo.js — namespace exposing the food-photo picker (triggerPhotoPicker) so the Today shortcut tile can open it without first navigating to the Food section
    'window.foodTargets',               // features/food/log.js — ephemeral cache of food macro targets (defineProperty getter/setter into the log.js closure)
    'window.loadFoodTargets',           // features/food/log.js — SWR loader for /api/food/settings/targets
    'window.saveFoodTargets',           // features/food/log.js — POSTs updated food targets to backend
    'window.safeAlert',                 // core/utils.js — in-page alert (the confirm-modal shell's single-OK mode; never native alert()), used after save actions
    'window.loadFoodLogs',              // features/food/log.js — triggers food log reload after target save
    'window.toggleFeatureSetting',      // features/settings.js — toggles a single feature flag via API (Plan 2026-06-10 finish-app-js-split, Task 2)
    'window.loadSettings',              // features/settings.js — loads all settings subsections in parallel (Plan 2026-06-10 finish-app-js-split, Task 2)
    'window.weightUnitPreference',      // app.js / features/weight.js — user's preferred weight display unit ('kg' or 'lb'); hydrated from /api/bootstrap, read synchronously by the weight modal on open, written back via PATCH /api/settings/weight-unit when the user submits in a different unit
    'window.WeightUnitState',           // features/weight-unit-state.js — kg/lb preference state machine extracted from app.js (Plan 2026-05-13, Task 2). Owns the closure-private serial PATCH queue, intent counter, rollback baseline, pending-PATCH count, and locally-mutated flag. Public: commitAuthoritative, applySegmentedState, applyAuthoritative, reconcile, setPreference.
    'window.commitAuthoritativeWeightUnit', // features/weight-unit-state.js — backwards-compat shim around WeightUnitState.commitAuthoritative; called by features/weight.js after an out-of-band modal-side PATCH succeeds so a later Settings PATCH failure doesn't revert UI to a stale unit
    'window.setWeightUnitPreference',   // features/weight-unit-state.js — backwards-compat shim around WeightUnitState.setPreference; features/weight.js modal-submit routes through it (with reload:false) so a concurrent Settings click and modal inference cannot land at the server in arrival order opposite to the user's click order

    // Auth + bootstrap hydration — extracted from app.js (Plan 2026-05-13, Task 3).
    'window.AuthBootstrap',                 // features/auth-bootstrap.js — namespace exposing applyBootstrapPayload, hydrateFeatureSettingsFromBundle, hydrateMedicationsFromDexie, hydrateSectionsFromDexie, cacheApiSnapshot, normalizeSettingsBundle. checkAuth() in app.js orchestrates these.
    'window.medications',                   // features/auth-bootstrap.js — explicit mirror of the `var medications = []` global declared by app.js (line 612). applyBootstrapPayload and hydrateMedicationsFromDexie write here so features/meds.js (and any feature that reads the bare `medications` identifier) sees the new list before the cross-script var binding is observed.
    'window.initialAuthLoad',               // features/auth-bootstrap.js — explicit mirror of the `var initialAuthLoad = false` global declared by app.js (line 14). applyBootstrapPayload + hydrateMedicationsFromDexie flip this to `true` so features/meds.js's "first-paint after auth" guard fires once and only once.
    'window.SettingsState',                 // features/auth-bootstrap.js — closure-private reducer that owns featureSettings + featureSettingsLoaded; collapses the three-writer race (bootstrap, /api/init, Dexie hydration) behind applyBootstrapFeatures (fresh-data wins, marks loaded=true), applyDexieFeatures (skipped once loaded=true so stale-cache cannot stomp), setFeature (per-toggle update), getFeatureSettings, isLoaded.
    'window.applyBootstrapPayload',         // features/auth-bootstrap.js — backwards-compat shim for tests + features/bootstrap.js that call it by name.
    'window.hydrateFeatureSettingsFromBundle', // features/auth-bootstrap.js — backwards-compat shim; checkAuth's no-bootstrap fallback path uses it.
    'window.hydrateMedicationsFromDexie',   // features/auth-bootstrap.js — backwards-compat shim for tests that call it by name + checkAuth preflight.
    'window.hydrateSectionsFromDexie',      // features/auth-bootstrap.js — backwards-compat shim for tests that call it by name + checkAuth preflight.
    'window.cacheApiSnapshot',              // features/auth-bootstrap.js — backwards-compat shim consumed by cached-fetch.js (looks it up at call time) so the bootstrap-cache plumbing keeps working after the extraction.
    'window.normalizeSettingsBundle',       // features/auth-bootstrap.js — backwards-compat shim consumed by tests (app.unit.test.js asserts shape) and loadSettings() in app.js.

    // Push-modal coordination — extracted from app.js (Plan 2026-05-13, Task 4).
    'window.PushModalState',                // features/push-modal.js — collapses the five module-level vars (pendingMedConfirmIds, pendingMedConfirmScheduled, pendingWorkoutSessionId, pendingMedConfirmMode, pendingMedConfirmIntakeIds) into closure-private fields behind openMedConfirm({ids, scheduled, mode, intakeIds}), openWorkoutStart({sessionId}), clear, and getters. Opening one modal clears the other so a stale snooze/skip click after switching cannot fire against the previous modal's data.

    // Tab binding + activation — extracted from app.js (Plan 2026-05-13, Task 6).
    'window.TabController',                 // features/tab-controller.js — namespace exposing activateTabGroup, bindTabGroup, and bindOnce. bindOnce collapses the three module-level *ControlsBound flags previously declared in app.js (medication / measurement / notification) into a single shared closure-private registry, so reentrant bind* calls stay idempotent.

    // Medication scheduling utilities — extracted from app.js (Plan 2026-05-13, Task 5).
    'window.MedicationUtils',               // features/medication-utils.js — namespace exposing parseMedicationSchedule, getNextScheduledDate, getMedicationScheduleText, getLastTakenTimeMs. Consumed by features/meds.js (row renderer + bucket sort) and app.js's _todayRender helper-hand-off so today.js can compute a fallback next-dose from bootstrap.medications.
    'window.MedsHistory',                   // features/meds-history.js — namespace mirroring the medication add modal + form helpers and the medication-confirm modal flow (confirm/skip/edit/log-past) extracted from app.js (Plan 2026-06-10 finish-app-js-split, Task 1). The bare function names remain the live call path (app.js bindMedicationControls/bindNotificationControls arrow wrappers, features/meds.js typeof-guarded optimistic helpers); this object documents the public surface.
    'window.parseMedicationSchedule',       // features/medication-utils.js — backwards-compat shim; today.js helper fallback path (features/today.js:163) looks it up by name when the aggregator opts arg omits helpers.
    'window.getNextScheduledDate',          // features/medication-utils.js — backwards-compat shim; today.js helper fallback path (features/today.js:165) looks it up by name when the aggregator opts arg omits helpers.
    'window.getMedicationScheduleText',     // features/medication-utils.js — backwards-compat shim; not currently called by name elsewhere but preserved alongside its siblings so external consumers (push deeplink, future feature files) keep resolving.
    'window.getLastTakenTimeMs',            // features/medication-utils.js — backwards-compat shim; not currently called by name elsewhere but preserved alongside its siblings.

    // Workout split (2026-05-13: features/workout.js → features/workout/*.js).
    // Each split file exposes a single public-API namespace on window; the
    // shared editing-form state for the legacy 6 "currently editing" globals
    // is consolidated on window.WorkoutEdit (each owner file defines its
    // closure-private getters/setters there).
    'window.WorkoutEdit',               // features/workout/{groups,variants,exercises,library}.js — closure-private editing-form state exposed via getter/setter accessors; eliminates the original 6 module-level `let current*` globals
    'window.WorkoutGroups',             // features/workout/groups.js — workout-groups CRUD public API
    'window.WorkoutVariants',           // features/workout/variants.js — variants CRUD public API
    'window.WorkoutExercises',          // features/workout/exercises.js — exercises (within variant) CRUD public API
    'window.WorkoutLibrary',            // features/workout/library.js — exercise library CRUD public API
    'window.WorkoutEquipment',          // features/workout/equipment.js — equipment inventory list + fixed/plated editor public API (med-niix.3); same single-namespace shape as the other workout split files
    'window.WorkoutHistory',            // features/workout/history.js — history sub-tab loader public API
    'window.WorkoutMiBand',             // features/workout/miband.js — Mi-Band entry edit/delete modal public API
    'window.WorkoutMiBandState',        // features/workout/miband.js — closure-private "currently displayed Mi Band entry" reference exposed via getter/setter
    'window.WorkoutSessions',           // features/workout/sessions.js — session-detail modal + lifecycle public API
    'window.WorkoutSessionsState',      // features/workout/sessions.js — closure-private session-modal state (logs / data / originalStatus) exposed via getter/setter
    'window.WorkoutStats',              // features/workout/stats.js — stats sub-tab public API
    'window.WorkoutExerciseCatalog',    // features/workout/exercise-catalog.js — single-flight catalog fetch + medical→friendly body-part translation shared by the Stats body-part split and the session-card chip (med-mj4)
    'window.WorkoutExerciseDetail',     // features/workout/exercise-detail.js — per-exercise records + est-1RM/top-weight graphs (Phase 3, epic med-qj4); also owns the shared workout-analysis.js resolver (dynamic-imports /domain/ in cloud, null in bot) + isPRLog record test consumed by the session log-card PR badge
    'window.WorkoutNextCard',           // features/workout/next-card.js — next-workout card public API
    'window.WorkoutModals',             // features/workout/modals.js — namespace mirroring the workout-start push-notification modal flow (showWorkoutStartModal, closeWorkoutStartModal, startWorkoutFromModal, snoozeWorkout, skipWorkout, skipWorkoutFromModal) extracted from app.js (Plan 2026-06-10 finish-app-js-split, Task 4). The bare function names remain the live call path (app.js bindNotificationControls arrow wrappers + handlePushAction); this object documents the public surface.
    'window.WorkoutScan',               // features/workout/scan.js — printed-sheet scan-back public API (scan/confirm/close + buildContext/readList/renderReview test seams, med-qj4.9)
    'window.WorkoutShare',              // features/workout/share.js — plan-share sender public API (share/encode/decode/buildUrl/close + makeQr/_current test seams, med-uo64.2) + import receive path (receive/openImport/closeImport + _scan live-camera lifecycle seam, med-uo64.3)

    // Food split (2026-05-13: features/food.js → features/food/*.js).
    // Each split file exposes a single public-API namespace on window; the
    // closure-private state from the original food.js (foodProductsCache,
    // foodScannerStream, currentFoodLogs, foodTargets, foodDBPage, etc.) is
    // consolidated on these namespaces via getter/setter accessors.
    'window.FoodLog',                   // features/food/log.js — daily food log + manual form + targets public API; features/food/add-sheet.js hangs the Add sheet off it as .addSheet
    'window.FoodProducts',              // features/food/products.js — product search + cache + autocomplete public API
    'window.FoodScanner',               // features/food/scanner.js — barcode/QR scanner modal public API
    'window.FoodPhoto',                 // features/food/photo.js — food photo capture + EXIF + undo public API
    'window.FoodDB',                    // features/food/db.js — Food DB browse + paginate public API

    // Settings view — extracted from app.js (Plan 2026-06-10 finish-app-js-split, Task 2).
    'window.SettingsView',              // features/settings.js — namespace mirroring the Settings tab view (loadSettings, updateFeatureToggles, updateFoodTargetsVisibility, toggleFeatureSetting, updateFeatureTabVisibility). The bare function names remain the live call path (app.js switchTab/reloadCurrentTab → loadSettings; feature-toggle change handlers → toggleFeatureSetting; loadInitData/auth-bootstrap.js → updateFeatureTabVisibility); this object documents the public surface.

    // Settings → Integrations section (local-only mode foundation, Task 3).
    'window.SettingsIntegrations',      // features/settings/integrations.js — load + save handlers for the Integrations card (OpenAI / Food / ElevenLabs credentials); routes the save through DataStore.applyOptimistic so the masked GET view repaints immediately on commit and rolls back on failure.
    'window.SettingsImportExport',      // features/settings/importexport.js — Settings → Import/Export section (C2e Task 6). One shared screen for both runtimes: export via CloudVault.exportAll() (cloud) or GET /api/export (bot) with optional browser-side age (BackupCrypto) encryption + Blob download; import reads a .json/.age file, optional decrypt, destructive replace-confirm, then CloudVault.importAll() (cloud) or POST /api/import mode:replace (bot), then reloads. Cloud branch never fetches /api/export|/api/import.

    'window.__MEDTRACKER_BOOTSTRAP__',  // features/auth-bootstrap.js — mirror of the /api/bootstrap payload's needs_first_run flag so a late-loading firstrun orchestrator can read it without re-fetching.

    // Cloud-mode boot shim (C1) — web/cloud/js/cloud-boot.js, injected by
    // internal/cloudserver/router.go ahead of every other script on account
    // subdomains. Both assignments live outside web/static/js (JS_ROOT below
    // does not scan web/cloud/) so the regex guard never sees them; the
    // entries exist for documentation, mirroring __MEDTRACKER_BOOTSTRAP__.
    'window.__MEDTRACKER_CLOUD__',      // cloud-boot.js — set synchronously before any other script; feature modules branch on it to take the cloud path on the E2EE cloud origin
    'window.MedTrackerCloudReady',      // cloud-boot.js — Promise that resolves once the async warm-unlock + installApiShim(ctx) + pullOnOpen(ctx) sequence finishes (or rejects/redirects to /unlock on failure); checkAuth() awaits this before calling apiCall('/api/bootstrap'). Also set by web/cloud/js/local-boot.js (iOS local-only entry, med-o7zq.2), where it resolves once installApiShim over the local records port is in place and never redirects
    'window.CloudFoodAI',               // apishim.js (installApiShim) — createFoodAIDomain instance wired to the browser aiclient.js; photo.js/log.js call parseMealFromPhoto/parseMealFromDescription directly in cloud mode instead of POSTing /api/food/log/from-{photo,description} (C2c Task 4)
    'window.CloudWorkoutSheetAI',       // apishim.js (installApiShim) — createWorkoutSheetAIDomain instance wired to the browser aiclient.js; workout/scan.js calls parseSheetFromPhoto/logSheetAsSession directly in cloud mode (med-qj4.9)
    'window.CloudFoodSearch',           // apishim.js (installApiShim) — { search(q, opts) } over the same food domain instance the shim uses; products.js's cloud branch replaces the NDJSON stream with two local/remote calls into this (C2c Task 4)
    'window.CloudElevenLabs',           // apishim.js (installApiShim) — { fetchSignedURL() } minting the ElevenLabs WebSocket signed URL browser-direct from the vault's BYO key; elevenlabs-call.js's fetchSignedURL() branches here in cloud mode instead of hitting the (nonexistent) /api/elevenlabs/signed-url route (voice PoC Task 1)
    'window.CloudMCPDispatcher',        // apishim.js (installApiShim) — { handle(method, params) } over the same bp/weight/notes instances as the shim (createDispatcher from mcp-responder.js, no relay); elevenlabs-call.js registers mcp_help/mcp_call clientTools in cloud mode that dispatch straight in-tab through this (voice PoC Task 2/3)
    'window.CloudElevenLabsAgent',      // apishim.js (installApiShim) — { provision(), ensureTools(), ensureAgent() } from elevenlabs-agent.js; creates the ElevenLabs client tools + a MedTracker agent from code (browser-direct with the vault key, idempotent by TOOLSET_VERSION) so the user configures only the API key; elevenlabs-call.js calls provision() before minting the signed URL (auto-provision Task 1)
    'window.CloudVoiceLLM',             // apishim.js (installApiShim) — { start(), stop(), usesTrialAI() } from voice-llm-responder.js: the voice LLM relay's device leg (/api/voice-llm/device); elevenlabs-call.js start()s it before minting the signed URL, passes the returned call token as customLlmExtraBody.call, and stop()s it on hang-up/disconnect/error/connect timeout so the agent's completions come from the user's own AI via aiClient.chatStream (med-h849.2)
    'window.MedTrackerCloud',           // cloud-boot.js — published once warmUnlock() resolves a non-null ctx ({ accountId, kData, kMac }); features/settings.js's cloud Notifications branch reads window.MedTrackerCloud.ctx to call the DOM-free subscribe()/sendTestPush(ctx) helpers without re-deriving the vault key
    'window.CloudVault',                // cloud-boot.js — { exportAll, importAll } for the Settings → Import/Export screen (C2e Task 5): fully client-side full-vault export/import against the unlocked vault via web/domain/vault.js; exportAll reads unmasked integrations module-to-module (never across the /api shim), importAll wipes+relays the record store (preserving nk/reminder prefs) then forces one snapshot upload

    // iOS visual QA (bd med-y5xx.1) — tests/visual/driver.js, outside the
    // scanned tree and bundled only by `QA=1 ios/bundle-web.sh` (never the
    // TestFlight archive or the cloud); entry kept for documentation.
    'window.__wgQA',                    // tests/visual/driver.js — { scene, done, report, probe } of the running scene: done settles once the ready node (#wg-qa-ready) is published; the Vitest suite and a Web Inspector session read it, nothing in the app does

    // First-run guided setup overlay.
    'window.WGFirstRun',                // features/firstrun/index.js exposes the mount/dismiss/isActive surface for the first-run overlay; state.js attaches the sessionStorage step tracker under `.state`. Mounted once at bootstrap when /api/bootstrap returns needs_first_run: true.

    // Device-capability abstractions — native/index.js installs stubs that
    // throw NotImplementedError; the native/web/* impls replace them.
    'window.MediaCapture',              // native/index.js — camera + photo picker abstraction (takePhoto, pickPhoto, openCameraStream, recordAudio); web impl wraps getUserMedia + <input type=file>
    'window.Barcode',                   // native/index.js — barcode scanner abstraction (scan, supportsLiveScan); web impl uses window.BarcodeDetector with a ZXing fallback
    'window.LocalNotifications',        // native/index.js — device-scheduled notifications (isSupported); web impl reports unsupported, ios impl (iOS app shell, bd med-w6gx.4) drives UNUserNotificationCenter over the wgNative bridge
    'window.Health',                    // native/index.js — Apple Health read access (isSupported); web impl reports unsupported, ios impl (iOS app shell, bd med-w6gx.4) reaches HealthKit over the wgNative bridge
    'window.Attest',                    // native/index.js — App Attest + DeviceCheck for local mode's anonymous trial AI (isSupported); web impl reports unsupported, ios impl (iOS app shell, bd med-o7zq.16) reaches ios/App/Attest.swift over the wgNative bridge; callers: web/cloud/js/local-trial.js (enroll/assert) and web/cloud/js/local-policy.js attestStatus (isSupported/status)
    'window.Clipboard',                 // native/index.js — clipboard text read from a tap (readText → string | null; bd med-ta2n.6): web/ios impl owns the only navigator.clipboard.readText call site (WebKit's Paste callout, no prompt), android impl uses the shell's clipboard.read op when listed; caller: features/invite.js (F1 Paste). Shadows the browser's unused Clipboard interface object
    'window.NativeBack',                // native/index.js — the app shells' system Back (bd med-y7b4.3), a native/ capability like the others (registerImpl writes window[capability]): onStep(fn) hears the shell's 'wg:native-back' document event and cancels it when fn (AppBack.step) returns true; setState(canStep) sends the 'back.state' op when shell.ops lists it; web impl is a no-op. Caller: features/app-back.js
    'window.NativePush',              // native/index.js — APNs/FCM wake channel of the app shells (bd med-erq1.3): isSupported; ios/android impl adds token() (the shell's push.token op → {platform, token} | null) and onWake(fn) (the shell's 'wg:native-push' document event → kind); web impl reports unsupported. Callers: web/cloud/js/cloud-boot.js (register + wake), web/cloud/js/push.js (token POST/DELETE), features/settings.js (Wake-ups line)
    'window.HomeWidget',                // native/index.js — the phone's home-screen widget list (bd med-3p2h.1): isSupported() = shell.ops lists widget.set, set(list) hands it over; web impl reports unsupported. Caller: web/cloud/js/reminders.js sendWidgetList
    'window.InviteSheet',               // features/invite.js — F1 "Have an invite?" sheet (bd med-ta2n.6): open() (also on the wg:invite-open document event from the W1 footer / W5 page) and parse(raw, base?) → {claimUrl, sub} | null, the web twin of the shells' AccountURL.parseInvite; P3 (med-ta2n.7) reuses parse
]);

/**
 * Recursively collect *.js files, skipping tests/ and *.min.js
 */
function collectJsFiles(dir, results = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'tests' && entry.name !== 'node_modules') {
                collectJsFiles(full, results);
            }
        } else if (entry.name.endsWith('.js') && !entry.name.endsWith('.min.js')) {
            results.push(full);
        }
    }
    return results;
}

/**
 * Regex that matches an explicit window assignment:
 *   window.Foo =   (but NOT window.Foo.bar = or window.Foo?.bar)
 */
const WINDOW_ASSIGN_RE = /window\.([A-Za-z_][A-Za-z0-9_]*)\s*=/g;

describe('Architecture – window globals guard', () => {
    it('no JS file introduces an unapproved explicit window.* assignment', () => {
        const jsFiles = collectJsFiles(JS_ROOT);
        expect(jsFiles.length).toBeGreaterThan(0);

        const violations = [];

        for (const filePath of jsFiles) {
            const source = fs.readFileSync(filePath, 'utf8');
            const rel = path.relative(REPO_ROOT, filePath);
            let match;
            WINDOW_ASSIGN_RE.lastIndex = 0;
            while ((match = WINDOW_ASSIGN_RE.exec(source)) !== null) {
                const name = `window.${match[1]}`;
                // Skip chained property access: window.Foo.bar = or window.Foo?.bar =
                const charAfterMatch = source[match.index + match[0].length];
                const precedingFull = match[0]; // e.g. "window.Foo ="
                // If the char right after 'window.Name' (before ' =') is '.' or '?', skip it
                const nameEnd = match.index + 'window.'.length + match[1].length;
                const charAfterName = source[nameEnd];
                if (charAfterName === '.' || charAfterName === '?') continue;
                if (!ALLOWED_GLOBALS.has(name)) {
                    // Skip == and === comparisons: the match ends at the first '=',
                    // so if the very next character is also '=', this is a comparison
                    // (e.g. window.FOO === value) not an assignment.
                    if (charAfterMatch === '=') continue;
                    violations.push(`${rel}: ${name}`);
                }
            }
        }

        if (violations.length > 0) {
            throw new Error(
                `Unapproved window.* assignments found.\n` +
                `Add to ALLOWED_GLOBALS in architecture.globals.test.js with a justification:\n\n` +
                violations.map(v => `  • ${v}`).join('\n')
            );
        }
    });
});
