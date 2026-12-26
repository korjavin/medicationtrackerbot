import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as WorkoutDomain from '../../../../domain/workout.js';
import { operatorName, trialAIProvider } from '../../../../cloud/js/operator-name.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../../..');

const INDEX_HTML = path.join(REPO_ROOT, 'web/static/index.html');
const UTILS_JS = path.join(REPO_ROOT, 'web/static/js/core/utils.js');
const MESSENGER_ADAPTER_JS = path.join(REPO_ROOT, 'web/static/js/core/messenger-adapter.js');
const MT_ELEMENTS_JS = path.join(REPO_ROOT, 'web/static/js/components/mt-elements.js');
const EMPTY_STATE_JS = path.join(REPO_ROOT, 'web/static/js/components/empty-state.js');
const WG_ROW_ACTIONS_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-row-actions.js');
const WG_SNAP_STRIP_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-snap-strip.js');
const WG_ICONS_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-icons.js');
const WG_PAGE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-page.js');
const WG_SHEET_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-sheet.js');
const WG_CHIP_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-chip.js');
const WG_OFFER_CARD_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-offer-card.js');
const WG_BOTTOM_NAV_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-bottom-nav.js');
const WG_SPARKLINE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-sparkline.js');
const WG_BP_CHART_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-bp-chart.js');
const WG_WEIGHT_CHART_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-weight-chart.js');
const WG_WORKOUT_CHART_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-workout-chart.js');
const WG_SLEEP_CHART_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-sleep-chart.js');
const WG_STEPS_CHART_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-steps-chart.js');
const WG_VITALS_CHART_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-vitals-chart.js');
const WG_MACRO_BAR_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-macro-bar.js');
const WG_TOGGLE_JS = path.join(REPO_ROOT, 'web/static/js/components/wg-toggle.js');
const MODAL_MANAGER_JS = path.join(REPO_ROOT, 'web/static/js/core/modal-manager.js');
const CORE_API_JS = path.join(REPO_ROOT, 'web/static/js/core/api.js');
const BACKUP_CRYPTO_JS = path.join(REPO_ROOT, 'web/static/js/core/backup-crypto.js');
const APP_KERNEL_JS = path.join(REPO_ROOT, 'web/static/js/core/app-kernel.js');
const STORE_JS = path.join(REPO_ROOT, 'web/static/js/core/store.js');
const MODAL_CONTROLLER_JS = path.join(REPO_ROOT, 'web/static/js/core/modal-controller.js');
const CHART_UTILS_JS = path.join(REPO_ROOT, 'web/static/js/core/chart-utils.js');
const CACHE_KEYS_JS = path.join(REPO_ROOT, 'web/static/js/core/cache-keys.js');
const DATA_STORE_JS = path.join(REPO_ROOT, 'web/static/js/data-store.js');
const TAB_CONTROLLER_JS = path.join(REPO_ROOT, 'web/static/js/features/tab-controller.js');
const APP_JS = path.join(REPO_ROOT, 'web/static/js/app.js');
const APP_NAV_JS = path.join(REPO_ROOT, 'web/static/js/features/app-nav.js');
const WEIGHT_UNIT_STATE_JS = path.join(REPO_ROOT, 'web/static/js/features/weight-unit-state.js');
const AUTH_BOOTSTRAP_JS = path.join(REPO_ROOT, 'web/static/js/features/auth-bootstrap.js');
const PUSH_MODAL_JS = path.join(REPO_ROOT, 'web/static/js/features/push-modal.js');
const MEDICATION_UTILS_JS = path.join(REPO_ROOT, 'web/static/js/features/medication-utils.js');
const MEDS_JS = path.join(REPO_ROOT, 'web/static/js/features/meds.js');
const MEDS_HISTORY_JS = path.join(REPO_ROOT, 'web/static/js/features/meds-history.js');
const TZ_PLAN_BANNER_JS = path.join(REPO_ROOT, 'web/static/js/features/tz-plan-banner.js');
const TODAY_LOADER_JS = path.join(REPO_ROOT, 'web/static/js/features/today-loader.js');
const FOOD_PHOTO_SUMMARY_JS = path.join(REPO_ROOT, 'web/static/js/features/food-photo-summary.js');
const SYNC_JS = path.join(REPO_ROOT, 'web/static/js/sync.js');
// features/food.js was split into per-concern sub-files under
// features/food/ (2026-05-13). The harness loads them in dependency order:
// products.js first (decodeFoodDisplayText / renderFoodAutocomplete shared
// utilities used by log.js + db.js), then scanner.js + photo.js, then log.js
// (the daily-log + targets + modal lifecycle), then db.js (Food DB browse),
// and finally index.js (orchestrator).
const FOOD_PRODUCTS_JS = path.join(REPO_ROOT, 'web/static/js/features/food/products.js');
const FOOD_SCANNER_JS = path.join(REPO_ROOT, 'web/static/js/features/food/scanner.js');
const FOOD_AI_UNDO_JS = path.join(REPO_ROOT, 'web/static/js/features/food/ai-undo.js');
const FOOD_PHOTO_JS = path.join(REPO_ROOT, 'web/static/js/features/food/photo.js');
const FOOD_LOG_JS = path.join(REPO_ROOT, 'web/static/js/features/food/log.js');
const FOOD_ADD_SHEET_JS = path.join(REPO_ROOT, 'web/static/js/features/food/add-sheet.js');
const FOOD_DB_JS = path.join(REPO_ROOT, 'web/static/js/features/food/db.js');
const FOOD_INDEX_JS = path.join(REPO_ROOT, 'web/static/js/features/food/index.js');
const BP_JS = path.join(REPO_ROOT, 'web/static/js/features/bp.js');
const WEIGHT_JS = path.join(REPO_ROOT, 'web/static/js/features/weight.js');
const AUTH_FLOW_JS = path.join(REPO_ROOT, 'web/static/js/features/auth-flow.js');
const MODAL_HISTORY_JS = path.join(REPO_ROOT, 'web/static/js/features/modal-history.js');
const BACK_BUTTON_JS = path.join(REPO_ROOT, 'web/static/js/features/back-button.js');
const DEEPLINK_ROUTER_JS = path.join(REPO_ROOT, 'web/static/js/features/deeplink-router.js');
const HEALTH_JS = path.join(REPO_ROOT, 'web/static/js/features/health.js');
// features/workout.js was split into per-concern sub-files under
// features/workout/ (2026-05-13). The harness loads them in dependency order:
// next-card.js first (it provides the workoutSlotTag shared helper
// consumed by history.js / sessions.js),
// followed by domain CRUD files, then sessions/history wiring, and finally
// index.js (orchestrator) which binds controls + sub-tab routing.
const WORKOUT_NEXT_CARD_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/next-card.js');
const WORKOUT_GROUPS_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/groups.js');
const WORKOUT_SCAN_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/scan.js');
const WORKOUT_SHARE_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/share.js');
const WORKOUT_VARIANTS_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/variants.js');
const WORKOUT_EXERCISES_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/exercises.js');
const WORKOUT_LIBRARY_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/library.js');
const WORKOUT_EQUIPMENT_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/equipment.js');
const WORKOUT_HISTORY_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/history.js');
const WORKOUT_MIBAND_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/miband.js');
const WORKOUT_EXERCISE_CATALOG_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/exercise-catalog.js');
const WORKOUT_SESSIONS_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/sessions.js');
const WORKOUT_EXERCISE_DETAIL_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/exercise-detail.js');
const WORKOUT_STATS_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/stats.js');
const WORKOUT_INDEX_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/index.js');
const SETTINGS_JS = path.join(REPO_ROOT, 'web/static/js/features/settings.js');
const SETTINGS_INTEGRATIONS_JS = path.join(REPO_ROOT, 'web/static/js/features/settings/integrations.js');
const TRIAL_CONSENT_JS = path.join(REPO_ROOT, 'web/static/js/features/trial-consent.js');
const NOTIFY_PERMISSION_JS = path.join(REPO_ROOT, 'web/static/js/features/notify-permission.js');
const SETTINGS_IMPORTEXPORT_JS = path.join(REPO_ROOT, 'web/static/js/features/settings/importexport.js');
const WORKOUT_MODALS_JS = path.join(REPO_ROOT, 'web/static/js/features/workout/modals.js');
const BRIEF_JS = path.join(REPO_ROOT, 'web/static/js/features/brief.js');

// Device-capability abstraction layer. Must load before feature modules that
// call window.Barcode / window.MediaCapture — food/scanner.js + food/photo.js
// depend on these globals being present at module-eval time.
const NATIVE_INDEX_JS = path.join(REPO_ROOT, 'web/static/js/native/index.js');
const NATIVE_WEB_MEDIA_CAPTURE_JS = path.join(REPO_ROOT, 'web/static/js/native/web/media-capture.js');
const NATIVE_MEDIA_CAPTURE_JS = path.join(REPO_ROOT, 'web/static/js/native/media-capture.js');
const NATIVE_WEB_BARCODE_JS = path.join(REPO_ROOT, 'web/static/js/native/web/barcode.js');
const NATIVE_CLIPBOARD_JS = path.join(REPO_ROOT, 'web/static/js/native/clipboard.js');
const NATIVE_BACK_JS = path.join(REPO_ROOT, 'web/static/js/native/back.js');
const APP_BACK_JS = path.join(REPO_ROOT, 'web/static/js/features/app-back.js');
const APP_REFRESH_JS = path.join(REPO_ROOT, 'web/static/js/features/app-refresh.js');
const INVITE_JS = path.join(REPO_ROOT, 'web/static/js/features/invite.js');

const _sourceCache = new Map();
function readCached(filePath) {
  let src = _sourceCache.get(filePath);
  if (src === undefined) {
    src = fs.readFileSync(filePath, 'utf8');
    _sourceCache.set(filePath, src);
  }
  return src;
}

function evalWithSourceURL(window, source, scriptPath) {
  window.eval(`${source}\n//# sourceURL=file://${scriptPath}`);
}

function evalFileCached(window, scriptPath) {
  evalWithSourceURL(window, readCached(scriptPath), scriptPath);
}

function disableAutoBootstrap(source) {
  // The bootstrap block has been moved to features/bootstrap.js which the
  // harness intentionally does not load.  This function is kept as a no-op
  // stub so callers do not need to change.
  return source;
}

export function createMockResponse({ status = 200, json, text } = {}) {
  const payloadText = text ?? (json !== undefined ? JSON.stringify(json) : '');
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      if (json !== undefined) return json;
      if (!payloadText) return {};
      return JSON.parse(payloadText);
    },
    async text() {
      return payloadText;
    },
    async blob() {
      return new Blob([payloadText]);
    }
  };
}

// Fire a row action through its overflow menu (WGRowActions; jsdom cannot
// swipe): click the row's More button, then the menu item labelled `label`.
// Returns the clicked item, or throws when the row has no such action.
export function clickRowAction(row, label) {
  const more = row && row.querySelector('.wg-swipe__more');
  if (!more) throw new Error('clickRowAction: row has no overflow button');
  more.click();
  const item = Array.from(row.querySelectorAll('.wg-swipe__menu .wg-menu__item'))
    .find((el) => el.textContent.trim() === label);
  if (!item) throw new Error(`clickRowAction: no "${label}" menu item`);
  item.click();
  return item;
}

// Pull to refresh (features/app-refresh.js): one finger drags down dy px from
// the top of the page and lets go. jsdom has no Touch constructor, so the
// events carry plain { clientY } touches. Pass { release: false } to stop
// before touchend (the pill is showing, nothing ran yet). Like a browser, every
// event goes to the element the finger started on ({ target }, default body);
// returns it so a test can release on it later.
export function pullToRefresh(window, dy = 100, { release = true, target = window.document.body } = {}) {
  const fire = (type, y) => {
    const e = new window.Event(type, { bubbles: true });
    Object.defineProperty(e, 'touches', { value: y === undefined ? [] : [{ clientY: y }] });
    target.dispatchEvent(e);
  };
  fire('touchstart', 10);
  fire('touchmove', 10 + dy);
  if (release) fire('touchend');
  return target;
}

// The tap pause after a dose write (features/meds.js _startDosePause) on the
// test's own clock: end() lets its 1.5 s pass, starts() counts how often it
// began. Every other timer stays real.
export function holdTapPause(window) {
  const { setTimeout: realSet, clearTimeout: realClear } = window;
  const held = new Map();
  let starts = 0;
  window.setTimeout = (fn, ms, ...args) => {
    if (ms !== 1500) return realSet.call(window, fn, ms, ...args);
    starts += 1;
    const id = `tap-pause-${starts}`;
    held.set(id, fn);
    return id;
  };
  window.clearTimeout = (id) => { if (!held.delete(id)) realClear.call(window, id); };
  return {
    starts: () => starts,
    running: () => held.size > 0,
    end() {
      const due = [...held.values()];
      held.clear();
      due.forEach((fn) => fn());
    },
  };
}

// The page's clock stands at `at` (a local time); call again to move it.
// `skippedHour`: a clock change removes that hour of every day, so a time in
// it lands an hour later, as the engine does.
export function setPageClock(window, at, { skippedHour } = {}) {
  const Real = window.__realDate || (window.__realDate = window.Date);
  const now = new Date(at).getTime();
  window.Date = class extends Real {
    constructor(...args) {
      if (args.length > 3 && args[3] === skippedHour) args[3] += 1;
      if (args.length) super(...args);
      else super(now);
    }

    static now() { return now; }
  };
}

// withSync loads sync.js, i.e. the real SyncManager toast surface (safeToast
// actions, deleteWithUndo's Undo toast, the food AI summary toast). Without it
// safeToast falls back to safeAlert, which most suites rely on.
// withoutElements: mt-elements.js never ran, so app.js throws at its first
// settings switch and, as in a browser, the scripts after it still load.
export function loadFrontendEnv({ withWorkout = false, withSync = false, withoutElements = false, url = 'https://example.test/' } = {}) {
  const html = readCached(INDEX_HTML);
  const dom = new JSDOM(html, {
    url,
    pretendToBeVisual: true,
    runScripts: 'outside-only'
  });

  const { window } = dom;

  // jsdom ships no Streams/Fetch primitives, but every browser (and the
  // WebView) has them; core/backup-crypto.js gzips through Response +
  // Compression/DecompressionStream. Borrow Node's rather than reshaping the
  // module around a test-env gap.
  for (const g of ['Response', 'CompressionStream', 'DecompressionStream']) {
    if (!window[g] && globalThis[g]) window[g] = globalThis[g];
  }

  // Cloud default: the app under test boots as the cloud origin does —
  // window.__MEDTRACKER_CLOUD__ set before any script evals
  // (messenger-adapter.js is BrowserAdapter-only), and no
  // BOT_USERNAME/OIDC_CONFIG globals (the bot config script is gone).
  window.__MEDTRACKER_CLOUD__ = true;
  // The real helpers, installed the way installApiShim does (web/cloud/js/apishim.js,
  // next to CloudWorkoutSheetAI) for suites that don't install the shim.
  window.operatorName = () => operatorName(window.document);
  window.trialAIProvider = () => trialAIProvider(window.document);
  window.alert = () => {};
  window.confirm = () => true;
  window.fetch = async () => createMockResponse({ status: 200, json: {} });
  window.eval('var history = window.history;');

  // Core infrastructure files (loaded before data-store.js and app.js)
  evalFileCached(window, UTILS_JS);
  // messenger-adapter.js exposes window.MessengerAdapter (BrowserAdapter —
  // the only adapter; no host SDK in this harness).
  // Must load before app.js and any feature
  // module that calls into the adapter (back-button, modal-history,
  // deeplink-router, utils' safeAlert/safeConfirm).
  evalFileCached(window, MESSENGER_ADAPTER_JS);
  // wg-toggle.js must load before mt-elements.js so <mt-setting-toggle>
  // upgrades can pick up window.WGToggle in its connectedCallback.
  evalFileCached(window, WG_TOGGLE_JS);
  if (!withoutElements) evalFileCached(window, MT_ELEMENTS_JS);
  evalFileCached(window, EMPTY_STATE_JS);
  evalFileCached(window, WG_ROW_ACTIONS_JS);
  evalFileCached(window, WG_SNAP_STRIP_JS);
  evalFileCached(window, WG_ICONS_JS);
  evalFileCached(window, WG_PAGE_JS);
  evalFileCached(window, WG_SHEET_JS);
  evalFileCached(window, WG_CHIP_JS);
  evalFileCached(window, WG_OFFER_CARD_JS);
  evalFileCached(window, WG_BOTTOM_NAV_JS);
  evalFileCached(window, WG_SPARKLINE_JS);
  evalFileCached(window, WG_BP_CHART_JS);
  evalFileCached(window, WG_WEIGHT_CHART_JS);
  evalFileCached(window, WG_WORKOUT_CHART_JS);
  evalFileCached(window, WG_SLEEP_CHART_JS);
  evalFileCached(window, WG_STEPS_CHART_JS);
  evalFileCached(window, WG_VITALS_CHART_JS);
  evalFileCached(window, WG_MACRO_BAR_JS);
  evalFileCached(window, MODAL_MANAGER_JS);
  evalFileCached(window, CORE_API_JS);
  // A closed page's code never goes on: an answer that comes after cleanup()
  // must not wake code that draws on the page that is gone (bd med-k6sm).
  let closed = false;
  const { apiCall } = window;
  window.apiCall = async (...args) => {
    try {
      return await apiCall(...args);
    } finally {
      if (closed) await new Promise(() => {});
    }
  };
  // Real gzip/sniff helpers for the vault import/export screen; the age crypto
  // inside is lazily imported and never touched unless a passphrase is used.
  evalFileCached(window, BACKUP_CRYPTO_JS);
  evalFileCached(window, APP_KERNEL_JS);
  evalFileCached(window, STORE_JS);
  evalFileCached(window, MODAL_CONTROLLER_JS);
  evalFileCached(window, CHART_UTILS_JS);

  // cache-keys.js must load before data-store.js so CacheKeys.registerAll
  // can wire static keys + dynamic key families into the freshly-evaluated
  // DataStore on the same boot path the production index.html uses.
  evalFileCached(window, CACHE_KEYS_JS);

  evalFileCached(window, DATA_STORE_JS);

  // Bootstrap parity: in production bootstrap.js calls registerAll(DataStore)
  // after auth resolves; the harness skips bootstrap.js (its checkAuth side
  // effects collide with test setup), so register tags eagerly here.
  if (window.CacheKeys && typeof window.CacheKeys.registerAll === 'function') {
    window.CacheKeys.registerAll(window.DataStore);
  }

  // tab-controller.js owns bindTabGroup/activateTabGroup/bindOnce (Plan
  // 2026-05-13, Task 6). Must load BEFORE app.js because app.js calls
  // TabController.bindTabGroup at top level for the .health-tabs and
  // .med-tabs groups, and bindOnce for the three *Controls scopes.
  evalFileCached(window, TAB_CONTROLLER_JS);

  // Device-capability abstraction. Loaded before feature modules so
  // window.Barcode / window.MediaCapture are present when food/scanner.js +
  // food/photo.js evaluate. Production index.html loads these between
  // cached-fetch.js and features/tab-controller.js.
  evalFileCached(window, NATIVE_INDEX_JS);
  evalFileCached(window, NATIVE_WEB_MEDIA_CAPTURE_JS);
  evalFileCached(window, NATIVE_MEDIA_CAPTURE_JS);
  evalFileCached(window, NATIVE_WEB_BARCODE_JS);
  evalFileCached(window, NATIVE_CLIPBOARD_JS);
  evalFileCached(window, NATIVE_BACK_JS);
  // features/invite.js — the F1 sheet (window.InviteSheet, wg:invite-open).
  evalFileCached(window, INVITE_JS);

  const appSource = disableAutoBootstrap(readCached(APP_JS));
  let appError = null;
  try {
    evalWithSourceURL(window, appSource, APP_JS);
  } catch (e) {
    if (!withoutElements) throw e;
    appError = e;
  }
  // app-nav.js: nav chrome around the tab bar (Health segments, app-bar
  // actions, previousTab, Meds badge). Production loads it right after app.js.
  evalFileCached(window, APP_NAV_JS);

  // weight-unit-state.js owns the kg/lb preference state machine extracted
  // from app.js (Plan 2026-05-13, Task 2). Loaded immediately after app.js so
  // app.js's bind-time delegate calls (DOMContentLoaded handlers for the
  // segmented control, hydration in applyBootstrapPayload) find
  // window.WeightUnitState.
  evalFileCached(window, WEIGHT_UNIT_STATE_JS);

  // auth-bootstrap.js owns SettingsState + bootstrap hydration helpers
  // extracted from app.js (Plan 2026-05-13, Task 3). Loaded after
  // weight-unit-state.js because applyBootstrapPayload calls
  // WeightUnitState.applyAuthoritative; before feature modules that read
  // window.featureSettings at load time (e.g. tests asserting it's defined).
  evalFileCached(window, AUTH_BOOTSTRAP_JS);

  // push-modal.js owns the medication-confirm + workout-start coordination
  // state (Plan 2026-05-13, Task 4). Loaded before meds.js because
  // showMedicationConfirmModal in features/meds.js calls
  // PushModalState.openMedConfirm to write the modal's pending state.
  evalFileCached(window, PUSH_MODAL_JS);

  // medication-utils.js owns parseMedicationSchedule / getNextScheduledDate /
  // getMedicationScheduleText / getLastTakenTimeMs (Plan 2026-05-13, Task 5).
  // Loaded before meds.js because features/meds.js renders rely on
  // MedicationUtils.* at call time, and before any code path that exercises
  // app.js's _todayRender helper-hand-off (line 1141-1142).
  evalFileCached(window, MEDICATION_UTILS_JS);

  // Feature modules extracted from app.js (meds, food, bp, weight, health).
  evalFileCached(window, MEDS_JS);
  // meds-history.js owns the medication add modal + form helpers and the
  // medication-confirm modal flow (Plan 2026-06-10 finish-app-js-split,
  // Task 1). Loaded right after meds.js because the two cross-reference each
  // other's globals at call time (meds-history.js → loadTimeline /
  // showMedicationConfirmModal).
  evalFileCached(window, MEDS_HISTORY_JS);
  // tz-plan-banner.js owns window.TZPlanBanner (Today's timezone-transition
  // plan card, C2b). Only needs window.apiCall / window.reloadCurrentTab at
  // call time, so load order relative to meds.js/meds-history.js doesn't
  // matter beyond being after core/api.js.
  evalFileCached(window, TZ_PLAN_BANNER_JS);
  // today-loader.js owns the Today view loading orchestration (loadToday /
  // _todayRender / _todayReadCaches / fetchSettingsBundle / todayFetchSpecs /
  // fetchNextIntakePayload / todayFoodKey / healthOverviewCacheKey) extracted
  // from app.js (Plan 2026-06-10 finish-app-js-split, Task 3). Loaded after
  // app.js so its bare globals (consumed by food/*.js, health.js, meds-history.js,
  // and app.tab-order / health.dexie-hydration / food.*
  // suites) replace the ones that previously lived in app.js. The harness does
  // not load features/today.js (window.TodayDashboard), so loadToday() here
  // early-returns from _todayRender — identical to the pre-extraction behavior.
  evalFileCached(window, TODAY_LOADER_JS);
  if (withSync) evalFileCached(window, SYNC_JS);
  evalFileCached(window, FOOD_PHOTO_SUMMARY_JS);
  // Order matters: products.js defines decodeFoodDisplayText /
  // renderFoodAutocomplete which the other food sub-files reference; the
  // orchestrator (index.js) is loaded last because its bindFoodControls IIFE
  // wires handlers that live in those siblings.
  evalFileCached(window, FOOD_PRODUCTS_JS);
  evalFileCached(window, FOOD_SCANNER_JS);
  evalFileCached(window, FOOD_AI_UNDO_JS);
  evalFileCached(window, FOOD_PHOTO_JS);
  evalFileCached(window, FOOD_LOG_JS);
  evalFileCached(window, FOOD_ADD_SHEET_JS);
  evalFileCached(window, FOOD_DB_JS);
  evalFileCached(window, FOOD_INDEX_JS);
  evalFileCached(window, BP_JS);
  evalFileCached(window, WEIGHT_JS);
  evalFileCached(window, HEALTH_JS);

  // settings.js — the Settings tab view (loadSettings / toggleFeatureSetting /
  // updateFeatureToggles / updateFoodTargetsVisibility / updateFeatureTabVisibility)
  // extracted from app.js
  // (Plan 2026-06-10 finish-app-js-split, Task 2). Loaded after app.js because
  // it cross-references app.js globals (readPersistedTabOrder, switchTab) at call
  // time and app.js's feature-toggle handlers reach toggleFeatureSetting here.
  evalFileCached(window, SETTINGS_JS);

  // settings/integrations.js — Settings → Integrations section (Task 3 of
  // the local-only mode foundation). Loaded after the feature modules so
  // its DOMContentLoaded bind sees the same DOM tree the rest of the
  // harness uses.
  evalFileCached(window, SETTINGS_INTEGRATIONS_JS);

  // trial-consent.js — window.TrialConsent consent-disclosure modal +
  // retryAfterConsent seam (bd med-yor.2 Task 4). Loaded after the settings
  // modules like production index.html; food/log.js + food/photo.js resolve
  // it lazily at call time.
  evalFileCached(window, TRIAL_CONSENT_JS);
  // notify-permission.js — window.NotifyPermission in-context permission ask +
  // the shared "Reminders won't fire" note (bd med-ckm5.4).
  evalFileCached(window, NOTIFY_PERMISSION_JS);

  // settings/importexport.js — Settings → Import/Export section (C2e Task 6).
  // Static section (no server prefill); binds its export/import/file-change
  // handlers on eval. Loaded alongside the other settings sub-modules.
  evalFileCached(window, SETTINGS_IMPORTEXPORT_JS);

  // workout/modals.js — the workout-start push-notification modal flow
  // (showWorkoutStartModal / closeWorkoutStartModal / startWorkoutFromModal /
  // snoozeWorkout / skipWorkout / skipWorkoutFromModal) extracted from app.js
  // (Plan 2026-06-10 finish-app-js-split, Task 4). Loaded here in the
  // always-on section (NOT the withWorkout block below) because these bare
  // globals previously lived in always-loaded app.js, and suites that don't
  // pull in the full workout sub-tree still exercise them (app.weight-ruler-
  // and-workout-start, features.push-modal). The functions resolve
  // invalidateWorkoutCache / switchTab at call time. skipWorkout runs the
  // shared skipWorkoutSession from sessions.js (med-az97), so a suite that
  // confirms a skip needs withWorkout.
  evalFileCached(window, WORKOUT_MODALS_JS);

  // brief.js — the doctor-visit brief modal (med-5k6t.2). Loaded before the
  // DOMContentLoaded dispatch below so its bind() runs off the same event the
  // production page fires; it only needs window.apiCall / window.ModalManager
  // (and the chart components) at call time.
  evalFileCached(window, BRIEF_JS);

  // auth-flow.js: provides saveAuthState / getCachedAuthState / clearAuthState.
  evalFileCached(window, AUTH_FLOW_JS);

  // modal-history.js must load BEFORE DOMContentLoaded fires so its internal
  // 'DOMContentLoaded' listener can call setupObserver() at the right time.
  // (JSDOM keeps readyState='loading' until its own lifecycle completes.)
  // features/app-back.js — the one back order (AppBack.step), as in index.html.
  evalFileCached(window, APP_BACK_JS);
  // features/app-refresh.js — pull to refresh (AppRefresh), as in index.html.
  evalFileCached(window, APP_REFRESH_JS);
  evalFileCached(window, MODAL_HISTORY_JS);

  // back-button.js must load before AppBackButton.setup() is called; it also
  // owns the back-button handler (in-app chevron + popstate) that modal-history relies on.
  evalFileCached(window, BACK_BUTTON_JS);

  // Fire DOMContentLoaded – triggers setupObserver() inside modal-history.js.
  window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));

  // Wire AppBackButton the way bootstrap.js does in production.
  if (window.AppBackButton && typeof window.AppBackButton.setup === 'function') {
    window.AppBackButton.setup();
  }

  // deeplink-router.js: provides handleDeepLinks() on window.
  // The start_param auto-run is harmless (no ?start= in the test URL).
  evalFileCached(window, DEEPLINK_ROUTER_JS);

  if (withWorkout) {
    // Order matters: next-card.js defines workoutSlotTag consumed by the
    // renderer helpers in history.js / sessions.js. The orchestrator (index.js) is loaded last because its
    // `bindWorkoutControls` IIFE attaches click handlers that reference
    // functions declared in the other sub-files.
    evalFileCached(window, WORKOUT_NEXT_CARD_JS);
    evalFileCached(window, WORKOUT_GROUPS_JS);
    evalFileCached(window, WORKOUT_SCAN_JS);
    evalFileCached(window, WORKOUT_SHARE_JS);
    evalFileCached(window, WORKOUT_VARIANTS_JS);
    evalFileCached(window, WORKOUT_EXERCISES_JS);
    evalFileCached(window, WORKOUT_LIBRARY_JS);
    evalFileCached(window, WORKOUT_EQUIPMENT_JS);
    evalFileCached(window, WORKOUT_HISTORY_JS);
    evalFileCached(window, WORKOUT_MIBAND_JS);
    evalFileCached(window, WORKOUT_EXERCISE_CATALOG_JS);
    evalFileCached(window, WORKOUT_SESSIONS_JS);
    evalFileCached(window, WORKOUT_EXERCISE_DETAIL_JS);
    evalFileCached(window, WORKOUT_STATS_JS);
    evalFileCached(window, WORKOUT_INDEX_JS);
    // jsdom-eval'd scripts can't dynamic-import: hand the picker the real
    // domain module its loader would fetch (the name lookup, med-l5yr.2).
    window.WorkoutLibrary.loadDomain = async () => WorkoutDomain;
  }

  return {
    window,
    document: window.document,
    appError,
    cleanup: () => {
      closed = true;
      dom.window.close();
    }
  };
}
