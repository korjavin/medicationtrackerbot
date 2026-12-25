# Frontend

The frontend is a browser PWA backed by an end-to-end encrypted vault,
Dexie.js, and the runtime-agnostic JS domain layer under `web/domain/`.
Telegram-specific behavior stays behind the messenger adapter
(`web/static/js/core/messenger-adapter.js`).

## Local-First Architecture

The notes in this section describe the `web/static` cache and sync stack.
Reads resolve through cache layers before the network; writes paint
optimistically and reconcile. The encrypted vault/oplog sync path underneath
lives under `web/cloud/js/` — see [architecture.md](architecture.md).

Four layers:

1. **Service Worker** (`web/cloud/sw.js`) — versioned app-shell precache (`SHELL_CACHE`, med-deq.1) plus push decrypt; see the module header
2. **IndexedDB** — write-ahead queue for offline writes + generic `api_cache` for SWR. `ApiCache.get(key)` returns `data`; `ApiCache.getWithMeta(key)` returns `{ data, timestamp }` for callers that need the cache-write time (e.g. the Today dashboard's offline-stale banner)
3. **SyncManager** (`sync.js`) — `offlineAwareApiCall()` is the entry point for all API calls; handles retry with exponential backoff (5s → 300s cap, resets on success or `online` event)
4. **SWR DataStore** (`data-store.js`) — `loadSWR()` returns cached data immediately and refreshes in the background; on fetch failure with no `onError` handler, defaults to rendering cached data with a console warning

Offline writes are supported for BP readings, weight logs, and medication confirmations. Other writes require connectivity.

### Offline UX

- Slim banner: "Offline — showing cached data"
- Disabled buttons for unsupported writes
- "(saved locally)" confirmations for offline-capable writes
- Treat HTTP 502/503/504 as "offline" — `navigator.onLine` stays `true` behind reverse proxies

### Local-First Read Resilience

When the app is offline (or the backend returns 5xx behind Traefik) every priority section renders cached data instead of an empty screen — *something stale is better than nothing*. The mechanism is `cachedFetch` (`web/static/js/cached-fetch.js`) on top of the existing `api_cache` Dexie store, plus a small `<wg-stale-badge>` chip that surfaces freshness.

**`cachedFetch(key, url, opts)`** — read-through wrapper, exposed as `window.cachedFetch`. Returns `{ data, fetchedAt, isFromCache, isStale }`. Behaviour matrix:

| State | Behaviour |
|-------|-----------|
| Cache hit, online | Return cached immediately, kick off background revalidation (SWR) |
| Cache miss, online | Fetch, write to cache, return fresh |
| Cache hit, offline / 5xx | Return cached with `isFromCache: true`; sets `isStale: true` if age > `staleAfterMs` |
| Cache miss, offline / 5xx | Throw `OfflineNoCacheError` so callers render an explicit empty state |

Options: `tags` (forwarded to `cacheApiSnapshot`), `freshAfterMs` (default 60s — background revalidate after this), `staleAfterMs` (default 24h — flip the badge tone past this), `transform` (raw → cached value), `fetchOpts.method/body`. The 5xx-as-offline check reuses `window.isServerError` from `sync.js` when available, with an inline fallback so the helper works in isolation.

**`OfflineNoCacheError`** — typed error (`window.OfflineNoCacheError`) raised only when no cache *and* network is unavailable. Every consumer must catch it and render a friendly empty state. Current consumers: `features/today-loader.js` (Today's Next Medication tile), `features/food.js` (daily food log + products cache).

**`<wg-stale-badge>`** — `web/static/js/components/wg-stale-badge.js`, exposes `window.WGStaleBadge`. Two entry points:
- `WGStaleBadge.render({ fetchedAt, isOffline, staleAfterMs, now })` — returns an HTMLElement chip
- `WGStaleBadge.mountFromKey({ slot, key, staleAfterMs, fallbackFetchedAt })` — reads `api_cache[key].timestamp` and paints the chip into a slot element

Tone classes (defined in `styles.css`, no inline styles): `.wg-stale-badge--neutral`, `.wg-stale-badge--warning`, `.wg-stale-badge--offline`. Label format: `Updated 5m ago` / `Updated 2h ago` (online), `Offline · 12m old` / `Offline · 3h old` (offline), `Offline · no cache` (cold-start offline).

**Per-section freshness windows** — `freshAfterMs` controls how often we revalidate online; `staleAfterMs` flips the badge tone. The canonical list of cache keys, their invalidation tags, and the freshness windows below lives in `web/static/js/core/cache-keys.js`; `CacheKeys.registerAll(window.DataStore)` runs once at boot so tag-based invalidation works regardless of which feature has executed its first loader. Add new keys to that registry rather than passing inline `tags:` arrays at every `cachedFetch` call site. The table below mirrors the registry for reference:

| Section | Cache key(s) | freshAfterMs | staleAfterMs |
|---------|--------------|--------------|--------------|
| Today next-intake | `next_intake` | 5 min | 12 h |
| Food daily log | `food_<date>_day` | 60 s | 24 h |
| Food products | `food_products_cache` | 1 h | 7 d |
| BP / Weight / Meds / Workouts / Vitals | `bp`, `weight`, `medications`, `history_<days>_<medId>`, `workout_next`, `workout_history`, `workout_groups`, `health_overview_<…>`, `diary_notes` | n/a (existing `offlineAwareApiCall` reads) | inherits the badge default (1 h) — chip uses `mountFromKey` against the bootstrap-warmed key (Workouts History reads the older of `workout_next` / `workout_history` so the chip never disagrees with the list below) |

The "rolling-out" sections (BP, Weight, Meds, Workouts, Vitals) keep their existing `offlineAwareApiCall` read paths; only the badge is mounted via `mountFromKey`. Only Today's Next Medication tile and Food (daily log + products) actually route through `cachedFetch` for the read itself.

**Bootstrap interaction**: `/api/bootstrap` continues to seed `medications`, `next_intake`, `bp`, `weight`, `food_<date>_day`, `settings_bundle`, etc. via `cacheApiSnapshot`. `cachedFetch` simply reads from the same store, so bootstrap-warmed entries are immediately usable as the first cache hit on any consumer.

**`DataStore.hydrateFromDexie(key, dexieLoader, opts)`** — cold-start hydration primitive used when the app relaunches offline and `/api/bootstrap` never returns. Reads from a feature's Dexie store (e.g. `MedTrackerDB.MedicationStore.loadCache()`) and seeds `DataStore.setCachedWithTags` so subsequent `loadSWR` / `getCached` calls find data on the very first paint. Signature: `(key, async dexieLoader, { transform?, tags? }) => { hydrated, fetchedAt }`. Never throws — empty Dexie or loader errors return `{ hydrated: false }`. Skips the seed if the in-memory cache is already fresher than the Dexie record. Canonical wiring lives in `app.js` early-init (before `await fetchBootstrap()`): `hydrateMedicationsFromDexie()` seeds the `medications` key from `MedTrackerDB.MedicationStore.loadCache()`, and `hydrateSectionsFromDexie()` seeds the remaining section-level `api_cache` rows from `MedTrackerDB.ApiCache.getWithMeta(key)`. Both are gated on a cached auth state (`getCachedAuthState`) so a fully unauthenticated cold start does not surface a former user's cache. Per-section hydration map (every entry is seeded in parallel during `checkAuth()` and consumed by the listed loader):

| Section | Cache key | Dexie loader | Consumer (loader) |
|---------|-----------|--------------|-------------------|
| Medications | `medications` | `MedTrackerDB.MedicationStore.loadCache()` | `loadMeds()` in `features/meds.js` (and Today's next-intake tile via the same key) |
| BP | `bp` | `MedTrackerDB.ApiCache.getWithMeta('bp')` | `loadBPReadings()` in `features/bp.js` (bundled `{readingsRes, goalRes, statsRes}`) |
| Weight | `weight` | `MedTrackerDB.ApiCache.getWithMeta('weight')` | `loadWeightLogs()` in `features/weight.js` (bundled `{logsRes, goalRes}`) |
| Workouts — Next | `workout_next` | `ApiCache.getWithMeta('workout_next')` | `loadNextWorkout()` in `features/workout.js` + Today's next-workout tile |
| Workouts — History | `workout_history` | `ApiCache.getWithMeta('workout_history')` | `loadWorkoutHistoryTab()` in `features/workout.js` |
| Workouts — Groups | `workout_groups` | `ApiCache.getWithMeta('workout_groups')` | `loadWorkoutGroups()` in `features/workout.js` |
| Workouts — Exercises | `exercise_library` | `ApiCache.getWithMeta('exercise_library')` | `loadExerciseLibrary()` in `features/workout.js` |
| Workouts — Stats | `workout_stats` | `ApiCache.getWithMeta('workout_stats')` | `loadWorkoutStatsTab()` in `features/workout.js` |
| Vitals — Overview | `health_overview_<tz>` (TZ-qualified; with a most-recent-`health_overview_*` fallback when the current TZ has no row) | `ApiCache.getWithMeta(healthOverviewCacheKey())` + `ApiCache.findMostRecentByPrefix('health_overview_')` | `loadHealthOverview()` in `features/health.js` |
| Vitals — Notes | `diary_notes` | `ApiCache.getWithMeta('diary_notes')` | `loadNotes()` in `features/health.js` |
| Food — Today | `food_<YYYY-MM-DD>_day` (via `todayFoodKey(new Date())`) | `ApiCache.getWithMeta(todayFoodKey)` | `loadFoodLogs()` in `features/food.js` (via `cachedFetch`) + Today's food summary tile |
| Settings | `settings_bundle` | `ApiCache.getWithMeta('settings_bundle')` | `loadSettings()` in `features/settings.js` |

Each consumer mounts a `WGStaleBadge.mountFromKey({ slot, key: <same key> })` chip so the freshness of the hydrated row is visible on the cold-start render. Sections that read via `apiCall` (silent null on offline) — BP, Weight, Workouts Exercises, Vitals Notes — additionally use a `renderedSomething` post-`loadSWR` fallback to paint an explicit empty state when neither `onCached` / `onFresh` / `onError` fires (mirrors the meds pattern).

**Out of scope (explicitly)**: this layer is read-only. No new offline write queues (food/notes/workouts), no full "IndexedDB is source of truth" rewrite. Cold-start offline is now in scope for sections that adopt `hydrateFromDexie` (medications first; others follow).

**Architecture guard — `web/static/js/tests/architecture.offline-coverage.test.js`** — every file under `web/static/js/features/*.js` must either use one of the offline-aware primitives (`cachedFetch(`, `loadSWR(`, `hydrateFromDexie(`, `offlineAwareApiCall(`) OR appear in the test's `ALLOWLIST` array with a `reason` string. Adding a new section file therefore forces a choice: route reads through a primitive, or document why it doesn't need one. The test runs four sub-assertions: (1) every features file is either using a primitive or allowlisted; (2) every allowlist entry has a non-empty `reason`; (3) every allowlisted file actually exists under `features/`; (4) no allowlisted file already adopts a primitive (dead entries fail the suite, so the allowlist cannot ossify).

**How to add an allowlist entry** — open `architecture.offline-coverage.test.js`, append to the `ALLOWLIST` const an object of the form `{ file: 'your-file.js', reason: '<one-line justification>' }`, then re-run `pnpm test -- architecture.offline-coverage`. The justification must explain why the file does not need an offline-aware read primitive — current acceptable categories are pure UI helpers (e.g. `auth-flow.js`), pure routing (`deeplink-router.js`), transient one-shot fetches whose failure mode is "the widget simply doesn't appear" (`tz-plan-banner.js`, `elevenlabs-call.js`), DOM observers (`modal-history.js`), and aggregation/render contracts that consume caches seeded elsewhere (`today.js`). If your file does not fit one of those shapes, adopt a primitive instead.

### Optimistic Write Updates

Every online write handler in `web/static/js/features/*.js` paints the post-mutation state **before** the network round-trip resolves, so the user's own action feels instant. The mechanism is `DataStore.applyOptimistic(key, mutator, tags)` (`web/static/js/data-store.js`).

**`applyOptimistic(key, mutator, tags)`** — read the current cached payload, apply `mutator(prev) → next`, write the projected state back via `setCachedWithTags`, and dispatch `datastore:changed` with `{ source: 'optimistic', changedTags: tags }` so `requestTabRefresh` subscribers (Today tiles, list views) repaint synchronously. Returns a handle:

```
const handle = await DataStore.applyOptimistic('bp', prev => ({
    ...prev,
    readings: [newReading, ...(prev?.readings ?? [])],
}), ['bp']);

try {
    const serverPayload = await offlineAwareApiCall('/api/bp', { method: 'POST', body });
    await handle.commit(serverPayload);   // overwrite with authoritative state (pass null to keep optimistic state)
} catch (err) {
    await handle.rollback();              // restore prior snapshot + invalidateTags so next read goes to network
    throw err;
}
```

`commit` / `rollback` are idempotent — calling either a second time is a no-op, so the handle can be threaded through try/catch without double-settle risk. When the browser's own storage failed the save (`saveUnsure`, `web/cloud/js/sync.js` `saveFailure`, bd med-9h3o), the row may be stored all the same: the message says "may not have been saved", never "not saved" or "try again", and the rollback's refresh shows what the store holds, unless the database connection is closed (it is not reopened for this). A handler with a failure text of its own passes `{ throwUnsure: true }` to `apiCall`, which then throws such an error without an alert, and shows either text through `tellWriteFailed(e, own)` (`core/utils.js`, bd med-e20g): never both. A delete button passes `{ deleting: true }` for the delete wording; a DELETE that is one step of a save does not. A `null` / `undefined` payload from the mutator clears the cache entry (used by `workout_next` after the current session finishes).

The optimistic write stamps the cache row with now, as a fetch would. A reader that trusts a payload for a window measured from its fetch passes a fourth argument `{ keepFetchedAt: true }`: the optimistic write and the rollback then keep the row's fetched-at time, and only `commit(serverPayload)` or a real fetch re-stamps it. `next_intake` uses it: Today trusts a "nothing next" card for 12 h from its fetch, and a dose write must not extend that (bd med-5igh).

**Why writes use this, not `invalidateTags + loadX`**: `invalidateTags` clears caches but does *not* dispatch `datastore:changed` — that goes through `requestTabRefresh`, which `applyOptimistic` and the cloud sync pull path both call (`data-store.js`, `web/cloud/js/sync.js`). Handlers that cleared the cache and called `loadX()` therefore missed the cache they just emptied, went to network, and held the UI through the round-trip — a same-device latency regression the user perceives as "save lag". The optimistic helper writes the projected state and dispatches the event up-front; the server response reconciles via `commit`.

**Per-surface mutator shapes** — the canonical mutator for each write surface (what gets prepended / flipped / spliced):

| Surface | Cache key(s) | Mutator |
|---------|--------------|---------|
| BP save / delete | `bp` | prepend / filter the reading row |
| Weight save / delete | `weight` | prepend / filter the log row |
| Food save / delete | `food_<YYYY-MM-DD>_v2`, `todayFoodKey(date)` | append / filter the entry, recompute totals |
| Food AI review Log (photo / describe) | `food_<date>_v2`, `todayFoodKey(date)` | append the reviewed items as one pending group (`features/food/add-sheet.js`) |
| Meals save / delete | meals cache | append / filter the meal definition |
| Products save | products cache | append the new product |
| Medication take / skip / undo / edit time / log-past (take sheet, timeline rows + per-day bulk) | `doses_timeline`, `doses_pending`, `next_intake` | flip the acted occIds' projection `state` / `takenAt` in the timeline and the pending set (log-past appends a `manual` row; the pending set also feeds the Meds badge and Today's Next up), trim the next tile (`_applyOptimisticTimeline` in `features/meds.js`) |
| Medication add / edit / delete / archive | `medications` | upsert / filter the medication row |
| Medication restock / count (Update stock sheet, from My meds or the editor) | `medications` | add the refill to the row's `inventory_count` |
| Workout finish | `workout_next`, sessions history cache | null out `workout_next`; flip session status in history |
| Workout add / delete exercise log | session details cache + `WorkoutSessionsState.logs` | push / splice the log (new logs use `local_*` ids, replaced on commit) |
| Workout ad-hoc start / complete / pre-skip / cancel / snooze / skip | `workout_next` | synthesise the post-action session/state |
| Goal milestone ack (Today Goal Line card, med-8tur.5) — **no UI caller since med-ge9q** (the card and its "Got it" row went; the route and `acknowledgeMilestone` stay, milestones simply stay `acknowledged: false`) | `gamification_goal_line` | set `milestone` to `null` |
| Diary add / edit / delete | `diary_notes` | prepend (with `local_*` id, replaced on commit) / patch / filter the note |

**Rollback semantics** — on POST rejection: restore the captured snapshot (or clear the entry if the cache was cold), call `invalidateTags(tags)` so the next read goes to network and authoritatively resyncs, and surface a toast via the existing offline-write error UI where applicable.

**Row deletes** — a list-row delete (BP, Weight, Food log, Notes, Workout history, Meds schedule archive) never confirms first; it goes through `deleteWithUndo({ message, optimistic: [{ key, mutator, tags }], remove })` in `core/utils.js`. The row leaves the cache at once via `applyOptimistic`, a toast offers Undo (rollback, nothing sent; dead for its first 1.5 s, `tapPause`, since Delete behind a swipe sits where it comes up, bd med-rnn7, then 5 s to use it), and `remove()` (the feature's `_deleteXApi`) runs when the toast's Undo window closes, the page is hidden, or another row delete starts (one Undo window at a time). While owed, the delete is journaled in localStorage (`wg-pending-deletes`: replay function name + record id, never content) so a page killed mid-window still deletes on the next boot (`replayPendingDeletes` in bootstrap); programmatic reloads (update banner, SW controllerchange) call `flushPendingDelete()` first. The returned `{ undo, flush, done }` is the test seam. `remove()` runs while that handle is still pending, so `invalidateTags` spares keys with a pending optimistic write (their payload stays authoritative; the settle's refresh reconciles). A read made while such an invalidation is held back still fetches and replays the pending handles' mutators over the result, so a save during another row's Undo window gets its server id and stats at once instead of after the window (bd med-z075) and delete paths never `clearCached` the held key directly — evicting it left the reload with neither cache nor GET and painted the offline state (bd med-va47). Record/account deletes (e.g. permanently deleting an archived medication) stay a dialog.

**Design rule** — write handlers MUST use `applyOptimistic`, never `invalidateTags + loadX`. The latter is reserved for read-only refreshes (e.g. the `invalidateWorkoutCache` helper) and for the rollback path inside `applyOptimistic` itself.

### Cross-section Auto-refresh Invariant

After any local create/update/delete, the originating screen does **both** in one step via `applyOptimistic(key, mutator, tags)` (see [Optimistic Write Updates](#optimistic-write-updates) above):

1. The mutator writes the projected post-mutation state into the cache, so the originating screen's loader (and any other consumer of the same key) repaints immediately on the dispatched `datastore:changed` event.
2. The dispatched event carries `changedTags: tags` so Today tiles and other listeners refresh without a tab switch. On rollback the handle calls `invalidateTags(tags)` so the next read goes to network.

Tag vocabulary: `bp`, `weight`, `medications`, `history`, `food`, `workouts`, `health-notes`.

### Device-Capability Abstractions

Camera and barcode access route through a thin abstraction layer at
`web/static/js/native/` rather than through browser globals in feature code.
The foundation module (`web/static/js/native/index.js`) installs each global as
a stub that throws `NotImplementedError`, and exposes
`registerImpl(capability, 'web', impl)`; the `web/<capability>.js` sibling files
register themselves at script-load time and replace the stub.

| Global | Capability | Implementation |
|---|---|---|
| `window.MediaCapture` | Camera + photo picker | `getUserMedia` + `<input type=file>`; ios: `pickPhoto({capture: false})` uses the shell's `media.pickPhoto` (PHPicker) when `shell.ops` lists it, else the input; every other method is the web impl (`native/media-capture.js`, bd med-w6gx.33) |
| `window.Barcode` | Barcode scanning | `BarcodeDetector` (Chrome) / ZXing fallback |
| `window.LocalNotifications` | Device-scheduled notifications (`isSupported`; ios: `permission`, `requestPermission`, `schedule` replace-all, `test`; `restriction` / `openRestriction`: does the phone's battery setting stop reminders, and the screen that lifts it; `restriction` is `null` unless `shell.ops` lists it, Android only, bd med-nt9p.78) | web: unsupported; ios: the app shell (`native/local-notifications.js`; reminders hand-off, [docs/ios.md](ios.md#reminders-as-local-notifications-bd-med-w6gx5)) |
| `window.Health` | Apple Health read (`isSupported`; ios adds `requestAuthorization`, `query` — see `native/health.js`) | web: unsupported; ios: the app shell (`native/health.js`) |
| `window.Attest` | App Attest + DeviceCheck for local mode's anonymous trial (AI and food database) (`isSupported`; ios adds `status`, `enroll`, `assert` — see `native/attest.js`; callers: `web/cloud/js/local-trial.js` for `enroll`/`assert`, `web/cloud/js/local-policy.js` `attestStatus` for `isSupported`/`status`) | web: unsupported; ios: the app shell, local mode only (`native/attest.js`, `ios/App/Attest.swift`) |
| `window.Clipboard` | Clipboard text read from a tap (`readText()` → string or `null` when empty/denied/unsupported, never rejects; caller: the F1 invite sheet, `features/invite.js`) | web + ios: `navigator.clipboard.readText()` inside the tap (WebKit's Paste callout, no prompt); android: the shell's `clipboard.read` op when `shell.ops` lists it, else the web read (`native/clipboard.js`) |
| `window.NativePush` | APNs/FCM wake channel of the app shells, cloud mode (`isSupported`; ios/android add `token()` → `{platform, token}` or `null`, and `onWake(fn)` → the kind of a `wg:native-push` document event: `inbox-wake`, `dry-queue`, `token`; `fn` returns true when it took the kind, which cancels the event — the iOS shell's receipt, without it the shell shows its fallback alert; callers: `web/cloud/js/cloud-boot.js`, `web/cloud/js/push.js` `registerNativePushToken`/`dropNativePushToken`, Settings' Wake-ups line) | web: unsupported; ios + android: the shell's `push.token` op when `shell.ops` lists it, else no token (`native/push-token.js`, bd med-erq1.3) |
| `window.HomeWidget` | The list behind the phone's home-screen widget (`isSupported()` → does `shell.ops` list `widget.set`, `set(list)` → `{stored}`; one caller, `web/cloud/js/reminders.js` `sendWidgetList`; list contract: [cloud-mode.md](cloud-mode.md#widget-list-bd-med-3p2h1)) | web: unsupported; ios + android: the shell's op when listed (`native/widget.js`, bd med-3p2h.1) |
| `window.NativeBack` | The app shells' system Back (`onStep(fn)`, `setState(canStep)`; caller: `features/app-back.js`). Shell → web `back`: the shell evaluates `!document.dispatchEvent(new CustomEvent('wg:native-back',{cancelable:true}))` → `true` when the page stepped back (`AppBack.step()` cancelled the event), `false` at the root; local and account mode, no unlock gate. Web → shell op `back.state {canStep}` once on load and on every change, sent only when `shell.ops` lists it (Android registers its back callback only while `canStep`; iOS may ignore it) | web: no-op (browser Back reaches `AppBack` via popstate); ios + android: `native/back.js` (bd med-y7b4.3; shells med-y7b4.4 / .5) |

**Platforms** — `native/index.js` is the only place that decides the platform
(`__native.platform`): `'ios'` when the iOS app shell's `wgNative` reply handler
exists (`window.webkit.messageHandlers.wgNative`, [`ios/App/Shell.swift`](../ios/App/Shell.swift)),
else `'android'` when the Android app shell's `WebMessageListener` is injected
as `window.wgNative` (`postMessage` + `addEventListener`, [docs/android.md](android.md#the-bridge-global-windowwgnative)),
`'web'` otherwise. `registerImpl(capability, 'web' | 'ios' | 'android', impl)` keeps
them all and installs the running platform's impl, falling back to web's — so on
web every global is exactly the web impl. `LocalNotifications` and `Health`
register the same impl object for `ios` and `android` (same ops); `Attest` is
ios-only. Shell impls reach native code with `__native.call(op, args)`: a promise
of the native reply, rejected with its error string (on android `call` correlates
`{op, args, id}` JSON messages with their `{id, result | error}` replies); the
shell answers only the account host's main frame. Feature code branches
on a capability's `isSupported()`, never on the platform. The passkey shell
(`web/cloud/signup.html`) loads `native/index.js` + `native/local-notifications.js`
too: `push.js` `isStandalone()` treats a supported `LocalNotifications` as the
installed app, so neither the iOS nor the Android app shows the Add-to-Home-Screen steps.

**`permissions.query` shim** — `native/index.js` also wraps
`navigator.permissions.query` (med-o7zq.25): for `microphone`/`camera` only, a
throw or rejection resolves a `{state: 'prompt'}` stub instead, because the iOS
WKWebView on `wgapp://` rejects the query the vendored voice SDK makes right
after a granted `getUserMedia`. A working query passes through unchanged;
`getUserMedia` stays the real gate.

**Capability probes** — where a capability may be absent, the check is exposed
as a method so feature code never re-derives it:

| Global | Method | Behavior |
|---|---|---|
| `MediaCapture` | `openCameraStream({facingMode})` | `Promise<MediaStream>` via `getUserMedia` — the file's only `getUserMedia` call site (`takePhoto` reuses it) |
| `Barcode` | `supportsLiveScan()` | `!!window.BarcodeDetector`, probed at call time |

`features/food/scanner.js` is the reference consumer: it asks
`Barcode.supportsLiveScan()` whether the frame loop is viable and
`MediaCapture.openCameraStream()` for the stream — no `navigator.*`, no
`BarcodeDetector`. Calls are guarded with `typeof fn === 'function'` so a stale
cached bundle degrades gracefully.

**Guard** — `web/static/js/tests/architecture.native-abstractions.test.js` enforces the
boundary. It fails if any file under `web/static/js/` outside `native/` (and
outside `tests/`, which legitimately stubs the seam) mentions
`navigator.mediaDevices`, `getUserMedia`, `BarcodeDetector`,
`navigator.bluetooth`, or `requestDevice` — no allowlist;
`native/` owns device capabilities. It also fails on any reference to
`window.Capacitor` / `isNativePlatform` anywhere in the frontend: the Capacitor
Android shell was removed, so branching on it is dead code.

**Adding a new device capability** — create `web/<capability>.js` (or
`<capability>.js` registering both its web and ios impls) calling
`registerImpl()`, add the stub to the foundation module's init list, add one
entry to `architecture.globals.test.js` with justification, and add a
`tests/native.<capability>.test.js` (pure-unit is the right shape — these sit
below the feature-module integration entry point).

### In-Page Dialogs

No native browser dialogs anywhere: `alert()` / `confirm()` / `prompt()` render
the browser's unstyled box. Every dialog goes through `_mountConfirmModal` in
`core/utils.js` — `safeAlert` (single OK), `safeConfirm`, `safePrompt`,
`safeChoose` — or `safeToast` for a non-blocking note. It renders the kit
`.wg-dialog` anatomy with `.wg-btn` actions and `.wg-choice` rows; `opts.icon`
(a `WGIcons` name), `opts.destructive` (filled clay confirm instead of sun) and
`safeConfirm`'s `opts.typedConfirm` (confirm stays disabled until the phrase is
typed — account delete uses it) cover record/account deletes (kit rule 3).
High-stakes dialogs use the D1 family on the same builder (med-ckm5.5):
`opts.tone` (`danger` data loss / `warn` reversible / `info` a choice; picks the
icon tile), `opts.facts` (`[{ text, gone }]` → `.wg-dialog__facts`, what goes
and what stays), `typedConfirm` as one upper-case word ("Type ERASE to
confirm", case-insensitive), `opts.link` (`{ label, onClick }`, a body link that
cancels then acts), `opts.dangerOutline` (the safe Cancel raised, the risky
confirm a danger outline — "Switch account?", bd med-ta2n.7), and `safeChoose`
with `opts.confirmLabel` + `opts.selected` (tap selects, Continue settles —
Merge/Replace).
Plain button-only `safeConfirm` dialogs initially focus Cancel when destructive
or `tone: 'danger'`. Other plain confirms focus Confirm unless the caller opts
into `focusCancel: true` (EI5 exercise merge keeps its warn icon and primary
Merge button). Only the boolean `true` opts in; `false` cannot override the
danger default. Field, choice, typed-confirm, content/form and alert focus
behavior is unchanged. Enter activates the focused button normally.
`mt-modal.mt-confirm-modal` stays the JS hook for Back/Esc. Placement rules live
in `web/static/css/dialog.css`, linked after `components.css` by both
`index.html` and the passkey shell `web/cloud/signup.html` (which also loads
`utils.js`, `wg-icons.js`, `mt-elements.js`, `modal-manager.js` and
`modal-history.js`), so `web/cloud/js` modules call
`window.safeConfirm` in either document. In both, an open dialog gets its own
history entry (`modal-history.js`), so Back cancels just the dialog
(`ModalManager.closeTopMostVisibleModal`).

**Modal stack.** `ModalManager.open/close` keep an ordered stack; Back, Esc and
popstate all close the most recently opened modal through its registered close
function (`ModalManager.register(id, fn)`), and `#modal-overlay` hides only when
nothing on the stack is still visible. Nested editors use pushed pages
(`components/wg-page.js`, `WGPage.push`) on the same stack instead of
modal-on-modal. Full-document passkey ceremonies (the Emergency Kit rotation at
`/devices?flow=emergency-kit`, unlock/claim/recover) stay out of it and return
to an in-app deeplink (`?tab=settings&page=devices`, `features/deeplink-router.js`).

**Sheets.** Form and flow modals are kit bottom sheets: an
`<mt-modal class="wg-modal wg-sheet">` with `.wg-sheethead` (eyebrow + title;
forms put Save in `.wg-sheethead__acts`) and an optional
`.wg-sheet__foot` for a flow's primary. `components/wg-sheet.js` (`WGSheet`)
builds the header for dynamically created sheets and owns the one keyboard dock:
`visualViewport` → `--wg-vv-top` / `--wg-vv-h` on the root, from which
`.wg-sheet`, `.wg-page`, `.wg-modal` and `.mt-confirm-modal` are positioned,
plus `.wg-scrim--kb` on open sheets while a keyboard is up. iOS WebKit never
shrinks the layout viewport (fixed / `100dvh`) for the keyboard and pans the
visual viewport instead, so anything docked to the layout viewport ends up
under the keyboard or panned off-screen (med-pe9g). iOS can also leave the
keyboard's accessory bar out of that viewport; the dock then asks WebKit to
measure again (med-ip52, docs/ios.md → Keyboard). The dock assumes page
scale 1, and iOS zooms in on focus of any field under 16px (most fields here
are 13–15px) and keeps the zoom; so on iOS WebKit only (`-webkit-touch-callout`)
`WGSheet.noFocusZoom()` appends `maximum-scale=1` to the viewport meta at load.
Mobile Safari ignores the cap for gestures, so pinch-zoom stays there; the iOS
app honours it, so the app has no pinch or double-tap zoom (med-r6sh,
docs/ios.md → Keyboard). Sheets open and close
through `ModalManager` like any modal. Every content modal dismisses through
one header close: the icon-only `.wg-btn.wg-btn--ghost.wg-btn--icon`
`aria-label="Close"` X (trailing in a sheet head, leading in a page bar;
`WGSheet.header` actions take `icon: 'x'`). Cancel stays only where it is an
answer — the `safeConfirm` / `safeChoose` / `safePrompt` dialogs.

**Guard** — `web/static/js/tests/architecture.no-native-dialogs.test.js` scans
`web/static/js` and `web/cloud/js` (tests/vendor excluded) for bare or
`window.`-prefixed `alert(` / `confirm(` / `prompt(` on code lines. No allowlist.

## Script Load Order (`index.html`)

Loading order matters — there is no bundler; cross-file communication happens via `window.*` globals.

1. `core/utils.js` — the in-page dialogs `safeAlert` / `safeConfirm` / `safePrompt` / `safeChoose` (an `<mt-modal>` overlay — never a native dialog, see [In-Page Dialogs](#in-page-dialogs)), `safeToast`, format helpers
2. `components/mt-elements.js` — registers `<mt-modal>`, `<mt-setting-toggle>`
3. `components/empty-state.js` (`createEmptyState` / `createOfflineEmptyState` / `createErrorState` / `createSkeleton` — the kit `.wg-empty` / `.wg-error` / `.wg-skel` states every list, chart and pane uses for empty, offline cold-start, error and loading; the offline "back online" copy only when `navigator.onLine === false` or the caller passes the load's failure as `reason` and it is a network/5xx miss (`createOfflineEmptyState({ reason: e })` from `onError`), and never under `:root.wg-local-vault`), `wg-row-actions.js` (`WGRowActions.attach(row, {onEdit, onDelete, extra})` — kit swipe tray + overflow `.wg-menu`, the keyboard/screen-reader path; deletes keep their own `deleteWithUndo` handler), `wg-snap-strip.js` (`WGSnapStrip.bind(strip, {rest, …})` — a native scroll-snap strip always comes to rest on one box; Food's days and a workout's exercises) — UI primitives
3b. `components/wg-icons.js`, `wg-page.js` / `wg-sheet.js` (pushed pages and bottom sheets on the modal stack), `wg-chip.js` (`WGChip.create` status chips; `WGChip.sync(row)` is the one Pending / Sync-failed row chip; no emoji, `architecture.no-emoji-status.test.js`), `wg-bottom-nav.js`, `wg-sparkline.js`, `wg-bp-chart.js`, `wg-weight-chart.js`, `wg-workout-chart.js`, `wg-macro-bar.js`, `wg-sleep-chart.js`, `wg-steps-chart.js`, `wg-vitals-chart.js` — Wandergeek design-system primitives (icon registry, tab bar, sparkline, BP chart, weight chart with optional goal overlay, workout sessions-per-week chart, macro bar, sleep stacked-bar chart with HR overlay, steps bar chart, vitals area+line chart parameterised by `vital`). Must load before `features/bootstrap.js` mounts the tab bar, before `today.js` renders sparklines, before `features/food.js` renders the daily macros card, before `features/workout.js` renders the Progress sub-tab chart, and before `features/health.js` renders the Overview sub-tab sleep/steps/vitals cards.
4. `core/modal-manager.js` — `window.ModalManager`
5. `core/api.js` — `apiCallDirect`, `apiCall` (session-cookie auth; `apiCall` delegates to `window.offlineAwareApiCall`)
6. `core/app-kernel.js` — `window.AppKernel` module registry
7. `core/store.js` — `window.AppStore` pub/sub state
8. `core/modal-controller.js` — `withSubmit` double-submit guard
9. `core/chart-utils.js` — `window.ChartUtils` (splines, gradients, `aggregateToDaily`, `lttbDownsample`)
10. `db.js` — sets up Dexie/IndexedDB stores (`window.MedTrackerDB`; in memory only without an account, bd med-4kmt.20)
11. `sync.js` — `offlineAwareApiCall`, `SyncManager`
12. `data-store.js` — uses `window.MedTrackerDB` for cache
13. `app.js` — domain UI and `checkAuth`; then `features/app-nav.js` (`window.AppNav` — tab ↔ section mapping, app-bar actions, Meds badge)
14. `features/food.js`, `features/bp.js`, `features/weight.js`, `features/meds.js`, `features/workout.js`, `features/health.js` — extracted feature modules. Round 2 of the `app.js` split (plan `docs/plans/2026-06-10-finish-app-js-split.md`) carved four view-orchestrator modules out of `app.js` that also load in this band (after `app.js`, before `features/bootstrap.js`): `features/meds-history.js` (`window.MedsHistory` — medication add modal, confirm/skip modal flow), `features/today-loader.js` (`window.TodayLoader` — the impure Today loading shell: `loadToday` / `_todayRender` / `_todayReadCaches` / `fetchNextIntakePayload`, feeding the pure `features/today.js` renderer), `features/settings.js` (`window.SettingsView` — `loadSettings`, feature toggles, stale badge), and `features/workout/modals.js` (`window.WorkoutModals` — the workout-start push-notification modal flow). Each keeps its bare function names as the live call path; the `window.*` namespace only mirrors the public surface. `features/journey.js` (`window.Gamification` — the gamification Journey screen) also loads in this band, after `today.js` and before `features/bootstrap.js`.
15. `features/auth-flow.js` — auth-cache helpers used by `checkAuth()`
16. `features/app-back.js` (`window.AppBack`, the one back order), `features/app-refresh.js` (`window.AppRefresh`, pull to refresh), then `features/modal-history.js` — MutationObserver setup
17. `features/deeplink-router.js` — `window.handleDeepLinks`
19. `features/bootstrap.js` — **must be last**. Runs `checkAuth()`, then `mountCanonicalBottomNav()` (filters `WGBottomNav.DEFAULT_ITEMS` by `window.featureSettings`, mounts the nav into `#app`, and registers an AppKernel module so `switchTab()` mirrors into `ctrl.setActive()`), then the initial `switchTab('today')`, then schedules `maybeUpdateTimezone()` via `queueMicrotask` so the TZ-mismatch prompt (`safeConfirm`'s in-page `<mt-modal>`) runs after first paint and never blocks the visible shell, then `AppBackButton.setup()`, then `handleDeepLinks()`.

## Global Namespace Policy

All explicit `window.*` assignments are tracked in `web/static/js/tests/architecture.globals.test.js`. Adding a new global requires updating the allowlist with a justification.

| Global | Source | Consumed by |
|--------|--------|-------------|
| `window.AppKernel` | `core/app-kernel.js` | module registry |
| `window.AppStore` | `core/store.js` | app.js, feature modules |
| `window.ChartUtils` | `core/chart-utils.js` | bp.js, weight.js, health.js |
| `window.ModalManager` | `core/modal-manager.js` | app.js |
| `window.apiCallDirect` | `core/api.js` | data-store.js (change polling) |
| `window.weightUnitPreference` | `app.js` (hydrated from `/api/bootstrap`) | `features/weight.js`, `features/today.js`, `core/utils.js`; `'kg'` or `'lb'`, written back via `PATCH /api/settings/weight-unit` |
| `window.onDataStoreUnauthorized` | `app.js` | data-store.js callback |
| `window.requestTabRefresh` | `app.js` | data-store.js change detection |
| `window.reloadCurrentTab` | `app.js` | data-store.js + sync.js |
| `window.handleDeepLinks` | `features/deeplink-router.js` | features/bootstrap.js |
| `window.DataStore` | `data-store.js` | app.js, feature files |
| `window.MedTrackerDB` | `db.js` | sync.js, data-store.js |
| `window.SyncManager` | `sync.js` | features/bootstrap.js |
| `window.offlineAwareApiCall` | `sync.js` | core/api.js |
| `window.SyncDebug` | `sync.js` | dev diagnostics |
| `window.TodayDashboard` | `features/today.js` | `features/today-loader.js` `_todayRender()` |
| `window.TodayLoader` | `features/today-loader.js` | app.js `switchTab()` / `reloadCurrentTab()` (`loadToday`), `features/meds-history.js` (`fetchNextIntakePayload`), `features/food/*.js` + `features/auth-bootstrap.js` (`todayFoodKey`) |
| `window.MedsHistory` | `features/meds-history.js` | app.js medication/notification bindings (arrow wrappers), `features/meds.js` (`typeof`-guarded optimistic helpers) |
| `window.SettingsView` | `features/settings.js` | app.js `switchTab()` / `reloadCurrentTab()` (`loadSettings`), feature-toggle change handlers, `features/auth-bootstrap.js` (`updateFeatureTabVisibility`) |
| `window.WorkoutModals` | `features/workout/modals.js` | app.js notification bindings (arrow wrappers) + `handlePushAction` (workout-start modal flow) |
| `window.Gamification` | `features/journey.js` | app.js `switchTab()` / `reloadCurrentTab()` (Journey screen loader + renderer for the `gamification` feature) |
| `window.DoctorBrief` | `features/brief.js` | `features/today.js` (Doctor brief icon in the call row → `open()`; **cloud-only** — the icon is omitted unless `window.__MEDTRACKER_CLOUD__`, because `GET /api/brief` lives in `apishim.js` and `/js/print-doc.js` is served by the cloud shell). Builds the standalone printable document and hands it to `web/cloud/js/print-doc.js` (`downloadDoc` / `printDoc`, shared with the signup Emergency Kit). The print frame inherits the origin's `style-src 'self'`, so the stylesheet rides along as a 4th argument and is adopted as a constructed sheet. Nothing is uploaded — no privacy-manifest entry |
| `window.AppBackButton` | `features/back-button.js` | features/bootstrap.js |
| `window.AppBack` | `features/app-back.js` | `features/back-button.js`, `features/modal-history.js`, `core/modal-manager.js` (Esc), `features/app-nav.js` (`[data-nav-back]`) |
| `window.AppRefresh` | `features/app-refresh.js` | `web/cloud/js/health-import.js` (`setImport`, app shells), `web/cloud/js/cloud-boot.js` (`setSync`, account) |
| `window.WGIcons` | `components/wg-icons.js` | `wg-bottom-nav.js`, `features/today.js` (tile icons) |
| `window.WGBottomNav` | `components/wg-bottom-nav.js` | `features/bootstrap.js` (`mountCanonicalBottomNav`), `features/app-nav.js` (Meds badge) |
| `window.AppNav` | `features/app-nav.js` | `features/bootstrap.js`, `features/back-button.js`, BP / Weight / Health range setters |
| `window.WGSparkline` | `components/wg-sparkline.js` | `features/today.js` (metric tile sparklines) |
| `window.WGMacroBar` | `components/wg-macro-bar.js` | `features/food.js` (daily macros card rows: Energy/Protein/Carbs/Fat) |
| `window.WGWeightChart` | `components/wg-weight-chart.js` | `features/weight.js` (weight history chart panel with optional goal overlay) |
| `window.WGWorkoutChart` | `components/wg-workout-chart.js` | `features/workout.js` (Progress sub-tab, id `stats`, sessions-per-week trend chart) |
| `window.WGSleepChart` | `components/wg-sleep-chart.js` | `features/health.js` (Overview sub-tab sleep stacked-bar + HR overlay card) |
| `window.WGStepsChart` | `components/wg-steps-chart.js` | `features/health.js` (Overview sub-tab steps bar card) |
| `window.WGVitalsChart` | `components/wg-vitals-chart.js` | `features/health.js` (Overview sub-tab HR / SpO2 area+line cards, parameterised by `vital`) |
| `window.WGStaleBadge` | `components/wg-stale-badge.js` | `features/today.js`, `features/food.js`, `features/bp.js`, `features/weight.js`, `features/meds.js`, `features/workout.js`, `features/health.js` (per-section freshness chip) |
| `window.cachedFetch` | `cached-fetch.js` | `features/today-loader.js` (Today next_intake), `features/food.js` (daily log + products) |
| `window.OfflineNoCacheError` | `cached-fetch.js` | same consumers as `cachedFetch` (catch-and-render-empty-state branch) |
| `window.MediaCapture` | `native/index.js` (web impl registers) | `features/food/photo.js`, `features/food/scanner.js` |
| `window.MessengerAdapter` | `core/messenger-adapter.js` | `core/utils.js` (alerts/confirms), `features/back-button.js`, `features/deeplink-router.js` (start param) |
| `window.Barcode` | `native/index.js` (web impl registers) | `features/food/scanner.js` |

## Design Tokens

CSS custom properties defined in `:root` of `web/static/css/styles.css`. See the comment block at the top of that file for the full reference.

Key rules (enforced by architecture tests in `web/static/js/tests/architecture.design-tokens.test.js`):

- **No hardcoded colors in CSS** — use `--wg-*` or `--color-*` tokens
- **No inline styles in JS** — use CSS classes (tests scan for `.style.` assignments)
- **No `--wg-*` token may be referenced from JS** — Wandergeek tokens are CSS-only. JS sets *class names*, CSS resolves values. Narrow exceptions (structural variables only) are allowlisted in `ALLOWED_JS_TOKEN_REFS` inside the architecture test, one file at a time with a justification.
- **Button system (legacy)**: `.btn` base + `.btn-primary` / `.btn-secondary` / `.btn-danger` variants + `.btn-sm` / `.btn-lg` sizes + `.btn-pill` / `.btn-icon` shapes. Being phased out in favor of `.wg-gloss` variants.
- **Spacing / radius / shadow / typography / z-index** all use tokens (`--space-*`, `--radius-*`, `--shadow-*`, `--font-size-*`, `--z-*`, and the Wandergeek `--wg-*` counterparts)
- **Utility classes**: `.flex-row`, `.flex-between`, `.flex-center`, `.text-hint`, `.text-center`, `.hidden`, `.empty-state`, spacing helpers (`.mt-sm`, `.mb-md`, …)

### App UI kit v2: two-file layout

The kit (`docs/design/claude-design/ui_kits/app-v2/`, rules in its `README.md`) ships as two stylesheets, linked in `index.html` in this order:

1. **`web/static/css/styles.css`**: every token, in its **first** `:root` block (the token guards read only that block, and they cut it at the first closing brace, so keep braces out of `:root` comments). Kit tokens sit under the "App UI kit v2 foundations" heading. Where the kit renamed an app token, the app takes the kit value: `--wg-mint` is now the brighter mint, and the old value is `--wg-mint-mid`. The kit's `--wg-bg-stage` is the backdrop for its own demo pages, so the app keeps its own value. `--wg-z-*` maps onto the app's `--z-*` stack.
2. **`web/static/css/components.css`**: the kit's `wg-*` components, ported from the kit's `components.css`. The header comment lists every place the port differs from the source. Each kit selector has one base rule, and it lives here (`architecture.wg-primitives.test.js`). `.wg-card`, `.wg-tag` and `.wg-muted` are wrapped in `:where()` so legacy companion classes still override them. The app-only first-run overlay rules (`.wg-firstrun-*`) sit at the end of the file.

**Status goes through five token families only**: `--wg-{ok,warn,danger,stale,pending}-{fg,bg,line}`. They replace the per-surface `--wg-tag-{normal,high,alert}-*` tokens as the remaining legacy surfaces move onto the kit. The **control scale** is `--wg-s*` (space), `--wg-r-*` (radius), `--wg-h-*` / `--wg-hit` (heights) and `--wg-z-*`. Both are pinned in `REQUIRED_TOKENS`. The hex guard covers both stylesheets, and every `var(--wg-*)` in `components.css` must resolve in the first `:root` (`architecture.design-tokens.test.js`).

### Wandergeek tokens (`--wg-*`)

The canonical visual system. Every new screen and component uses these. Organized by group (see `WANDERGEEK_TOKENS` in the design-tokens architecture test for the authoritative list):

- **Palette** — raw color primitives: `--wg-paper`, `--wg-paper-deep`, `--wg-paper-soft`; `--wg-ink` + its one surviving alpha variant `--wg-ink-70` (the rest of the ramp was retired in med-cue — dark-teal ink on dark surfaces caused three zero-contrast bugs); `--wg-teal`, `--wg-teal-stage` (deep-teal page background `#0f2522`), `--wg-teal-sage`; `--wg-mint`, `--wg-mint-soft`; `--wg-sun` (`#FBBD0D`, primary accent), `--wg-sun-deep`, `--wg-sun-soft`; `--wg-clay` (`#C6553A`, alert), `--wg-clay-soft`.
- **Semantic** — role-based aliases on top of the palette: `--wg-bg-stage`, `--wg-bg-card`, `--wg-bg-card-inset`; foreground alphas `--wg-fg-1` through `--wg-fg-5`; `--wg-border-hairline`, `--wg-border-strong`.
- **Gloss material** — gradient + shadow strings for the convex tile look: `--wg-gloss-bg`, `--wg-gloss-bg-sun`, `--wg-gloss-bg-clay`, `--wg-gloss-bg-inset`; matching `--wg-gloss-shadow`, `--wg-gloss-shadow-sun`, `--wg-gloss-shadow-inset`.
- **Status tags** — triplets per severity: `--wg-tag-normal-bg/-fg/-border`, `--wg-tag-high-*`, `--wg-tag-alert-*`.
- **Typography** — `--wg-font-display` (JetBrains Mono for headlines and numerics), `--wg-font-ui` (Space Grotesk for body text), `--wg-font-mono` (JetBrains Mono, shared family as display — headlines are intentionally mono).
- **Dimensional** — radii (`--wg-radius-gloss/-icon/-card/-pill`), padding (`--wg-card-pad`, etc.), component sizing (`--wg-icon-btn-size`), font sizes (`--wg-font-size-tag`, `--wg-food-kcal-display-size`, `--wg-food-kcal-pct-size`, …). Tab bar, charts and macros card all expose their fixed dimensions as tokens so `no-hardcoded-px` stays green.
- **Chart theme** — shared tokens consumed by both the BP and Weight chart surfaces so new chart components stay visually flush (introduced in round-2 Task 13): `--wg-chart-card-bg` / `--wg-chart-card-border` / `--wg-chart-card-radius` / `--wg-chart-card-pad` (panel surface), `--wg-chart-guide-stroke` / `--wg-chart-guide-stroke-width` / `--wg-chart-guide-dasharray` (dashed grid guides), `--wg-chart-axis-tick-color` / `--wg-chart-axis-tick-size` (x/y tick labels). All new chart components must consume these rather than reintroduce per-chart colors. Legacy per-chart tokens (e.g. `--wg-bp-chart-guide-*`) are kept as passthrough aliases resolving back to the shared set. Adoption pinned by `architecture.chart-theme.test.js`.

Every new `.wg-*` CSS class block must source its colors/gradients/shadows from `var(--wg-*)` — hex literals inside `.wg-*` blocks are caught by `architecture.wg-primitives.test.js`. Every new token must be added to `WANDERGEEK_TOKENS` in the architecture test in the same commit that introduces it.

**Canonical primary-action placement and modal utilities**: primary section actions (+Log / +Add / +Start / +Take) render **inline** with the tab strip, range selector, or day navigator — never as a floating FAB and never as a bottom CTA dock. The `.wg-fab` class has been retired; compose the action as a kit `.wg-btn wg-btn--primary wg-btn--sm` nested in the strip (see `#add-bp-btn` inside `#bp-range-selector`, `#add-weight-btn` inside the weight range-selector row). Food (med-xso6.16) and Meds (med-xso6.18) follow the kit instead: their one primary (`#add-food-inline-btn`, `#add-btn`) sits in the app bar, not a strip. Workouts is the one section with no strip-level action: its ad-hoc start is the `Start empty workout` row under the Up next card (med-soo0.2, kit WN1; med-2fc first folded it into the card), not a second "start" affordance floating above the pane. `.wg-modal` + `.wg-modal__header` / `.wg-modal__title` / `.wg-modal__body` / `.wg-modal__actions` + the field utilities `.wg-field` / `.wg-field--row` / `.wg-label` / `.wg-input` / `.wg-select` are the shared modal shell — token-driven, teal-stage-aware, with `.wg-gloss` buttons in the actions row. New sections must reuse these utilities rather than introduce scoped `.wg-bp-*` / `.wg-food-*` variants; the BP screen is the reference consumer.

**Buttons are `.wg-btn`** (`--primary` / `--ghost` / `--danger` / `--danger-ghost` / `--icon` / `--sm` / `--lg` / `--block`), one sun `--primary` per view. The cloud shell pages and the first-run overlay already use it; the shell links `components.css` + `fonts.css` from `/static/`, which the base domain serves for exactly those files (`baseDomainStaticAssets`, `internal/cloudserver/router.go`). Legacy systems (`btn btn-*`, `wg-toolbar-btn`, `*-modal__header-btn`, `pwa-update-btn`, `wg-settings-{action,save}-btn`) are banned by `architecture.no-legacy-buttons.test.js`; its per-file allowlist is empty (med-xso6.36) and only shrinks.

## Navigation

Navigation v2 (App UI kit v2, spec `docs/design/claude-design/ui_kits/app-v2/navigation.html`): a five-tab **tab bar** plus an **app bar** on every top-level view, with **Today** as the root of the back stack. Section ids are stable (CLAUDE.md rule 6); tabs are a layer on top of them.

- **Tab bar** (`components/wg-bottom-nav.js`, `window.WGBottomNav`): kit `.wg-tabbar` / `.wg-tab` markup, one row. `DEFAULT_ITEMS` is the source of truth for order and labels (Today · Food · Meds · Train · Health). The Health tab (`health-group`) owns the `bp` / `weight` / `health` sections, so any of them lights it; the Vitals section's id stays `health`. Mounted by `mountCanonicalBottomNav()` in `features/bootstrap.js`, filtered against `window.featureSettings` (a tab disappears only when its whole section set is off); `rebuildCanonicalBottomNav()` re-mounts it after a feature toggle. The only inline style is the kit's `--n` column count. `WGBottomNav.setBadge(id, n)` paints `.wg-tab__badge`.
- **Nav chrome** (`features/app-nav.js`, `window.AppNav`, an `AppKernel` module fired by `switchTab`): maps tabs onto sections. The Health tab reopens the last segment (`mt-health-segment`, written on every switch into one of the three sections, deep links included; falls back to the first enabled one). The BP / Weight / Vitals `.wg-health-seg` strip hides when ≤1 of them is enabled. App-bar actions are markup hooks: `[data-nav-to]` (gear → Settings on every tab; the Journey route icon and `#journey-view` are gone since bd med-8xw5, and `switchTab('journey')` — the section id stays known, rule 6 — lands on Today, unconditionally and before the flags load), `[data-nav-back]`, `[data-health-seg]`. The Meds badge and the Meds app-bar sub (`[data-meds-sub]`, "N active · N pending" on the Timeline; on My meds "N meds · R need(s) a refill" from `groupMyMeds` instead) count the pending set — every due or snoozed dose of any day (`countPendingDoses` over `features/meds.js` `readPendingDoses`: `GET /api/doses?status=due,snoozed&to=now`, cached under `doses_pending`, the same read the timeline focus card + "+N more pending" and the Schedule tab's pending buckets use; bd med-ry7b.4), refreshed on tab switch, `datastore:changed` (history / medications), on return to the app, and by a timer at the next snooze-expiry time (at most 15 min while visible).
- **Pages**: Settings is not a tab (nor was the now-hidden Journey). They render a `.wg-pagebar` with Back; `AppStore` `previousTab` (persisted as `mt-page-origin`, so a restored page keeps it) records the tab they were opened from, the tab bar lights no tab while a page shows (bd med-av5l), and Back (pagebar or `back-button.js`, both `AppBack.step()`) returns to it.
- **Settings subpages** (`features/settings.js` `openSettingsPage`): the Settings home is grouped kit `.wg-setting` rows (`[data-settings-open]`) whose `[data-settings-summary]` text is refreshed from the live controls. Each row pushes a `WGPage` whose body is the matching `[data-settings-page]` node, moved out of the hidden `.wg-settings-pages` store and back on close — so every control id stays in the document and its listeners survive. A row hides when every section of its page is hidden. The home's order is fixed by named `[data-settings-slot]` containers (`display: contents`; kit S6): mode card → mode actions → health → everyday → connected → feedback; a module that mounts a row on its own (App lock in `local-policy.js`, `health-import.js`, `feedback-ui.js`) mounts into its slot, never relative to whatever is already there. The Targets page's page-bar Save (`saveTargets`) writes the target bands, then food targets, each via `DataStore.applyOptimistic`.
- **Icon registry** (`components/wg-icons.js`, exposes `window.WGIcons`) is the single source of truth for icon names: its `paths` map holds the original set plus the App UI kit v2 icons (`docs/design/claude-design/ui_kits/app-v2/icons.js`), with `aliases` mapping colliding kit names to the existing icon. `iconSvg(name, { size, stroke })` returns a fresh `<svg>`; `hydrate(root)` fills markup-authored `<i class="wg-ico" data-icon="…">` placeholders (bootstrap hydrates the document once after mount; components that inject such markup hydrate their own subtree). Unknown names throw. Used by the tab bar, app bars and any future toolbar/tile icons — **do not hardcode inline SVG markup in feature code**.
- **App bars**: every top-level view opens with a kit `.wg-appbar` (title, optional `.wg-appbar__sub`, actions, gear last) — the Health views share the title "Health" with the segment named in the subtitle. Screen primaries in the app bar belong to the screen beads.
- **Back order** (`features/app-back.js`, `window.AppBack`, bd med-y7b4.3): `AppBack.step()` is the one back step — (1) a visible sheet, dialog or page closes (`ModalManager.closeTopMostVisibleModal`, in-page dialog first, then the modal / `WGPage` stack most recent first); (2) Settings sub-pages are `WGPage`s on that stack, so they close one per step before Settings is left; (3) any section other than Today returns to the section this session reached it from (Health segment switches are one stop), or with no trail (a restored or deep-linked section) to `AppNav.backTarget(tab)` — a page's origin tab, else Today; (4) at Today with nothing open it returns `false` and does nothing. Every back path calls it: the in-app chevron and browser Back (`back-button.js`, `modal-history.js` popstate), Esc (`core/modal-manager.js`; Esc in a field with nothing open stays with the field), the page bar's `[data-nav-back]`, and the shells' system Back (`window.NativeBack`, the `back` op). `AppBack.canStep()` is what `step()` would answer; `NativeBack.setState` hears it once on load and on every change.
- **Pull to refresh** (`features/app-refresh.js`, `window.AppRefresh`, bd med-y7b4.6; kit PR1–PR3): a touch-only gesture on Today and the Health segments (`bp` / `weight` / `health`). A finger that starts with the page at the top and drags down shows the `.wg-ptr` pill under the app bar / segments; past 64 px it reads "Release to …" and letting go runs `AppRefresh.run(section)`. Passive listeners, never `preventDefault`; no gesture while `ModalManager` has anything open; mouse gets none. Health runs the Health import (registered by `health-import.js` in the shells, while switched on), then the sync pull; Today runs the sync pull only (registered by `cloud-boot.js` with an account). A section with nothing registered has no gesture (Today in local mode). One refresh at a time; the page keeps its local render and repaints through `notifyRecordsChanged`. Nothing new → no toast; something new → ok toast; failure → danger toast naming the fix (the import gives up after 20 s).
- **Back button** (`features/back-button.js`, exposes `window.AppBackButton`): `setupAppBackButton()` is called from `features/bootstrap.js` after the initial tab activates. All interactions go through `window.MessengerAdapter` (in-app chevron + `popstate` in the browser PWA) and run `AppBack.step()`. Visibility tracks the current tab — shown on any non-Today view, hidden on Today.
- **`tab_order` persistence**: the `tab_order` array in `settings_bundle` and the `POST /api/settings/tab-order` endpoint are still read/written, but the Today layout is fixed (kit v2: call row with Log sheet → Next up → vitals strip → adherence alert (when active; no Goal Line card since med-ge9q) → macros → sleep/steps; `renderToday()` in `features/today.js` is the source of truth) and `renderToday()` does not consume `opts.cardOrder` — the stored preference is inert until a reorderable surface lands. Tab order is **not** user-reorderable either.
- **Sub-tab groups inside section views** (`.med-tabs`, `.workout-tabs`, `.health-tabs`): kit `.wg-seg` strips; use `bindTabGroup()` / `activateTabGroup()`, which own `.active` and the `aria-pressed` selection (`TabController.syncPressed` repaints a strip on boot). Meds sub-tabs are Timeline (default) / My meds (`data-tab="schedule"`; the retired Stock tab's `inventory` is an alias that opens My meds at Needs a refill); Train (Workouts) sub-tabs are Timeline / Plans / Progress (kit TA1; the labels keep the internal ids `history` / `groups` / `stats`), and Exercises / Equipment are pages pushed over Plans from its Library rows; Health sub-tabs are Overview (charts) / Notes (diary, loads lazily). Food sub-tabs (`.food-tabs` / `#food-subtabs`) are Log (default) / Food DB — reinstated by med-ejq.3 to replace the collapsible `#food-library-view` accordion; the meals pane went away with it. Food is the one section whose sub-tab has **no storage key**: the markup ships with Log active so a fresh load always opens on the log, but an in-session switch to Food DB stays put across section re-entry — the pane class lives in the DOM and `switchTab('food')` only re-runs `loadFoodLogs()`. Daily vs Weekly is a separate in-card segmented toggle inside `#food-macros-card`. Sub-tab state persists under `mt-<section>-subtab` — `mt-meds-subtab` (values `timeline` / `schedule`, **default `timeline`**; legacy `history` / `upcoming` map to `timeline`, `inventory` to `schedule`) uses `sessionStorage` so every fresh launch lands on the Timeline regardless of prior in-session picks (round-2 Task 4); legacy `localStorage['mt-meds-subtab']` values are purged on module load. `mt-workouts-subtab` (values `history` / `groups` / `stats`, default `history`; legacy `exercises` / `equipment` read as `groups` and are never written) and `mt-health-subtab` (values `overview` / `notes`) still use `localStorage`. Range selectors use `localStorage` with the same key convention: `mt-bp-range` (values `14` / `30` / `60`, **default `14`** — round-2 Task 2), `mt-weight-range` / `mt-workouts-stats-range` (values `7d` / `30d` / `90d` / `all`, default `30d`), and `mt-health-range` (values `7d` / `30d`, default `7d`).
- **Gamification surfaces** (gated on the `gamification` feature flag; HP / levels / the Health Score are not rendered anywhere — owner decision, med-8tur): (1) **Today** reads the Goal Line read-model (cache key `gamification_goal_line` → `GET /api/gamification/goal-line`, tags `gamification/weight/workout/bp/settings`, bootstrap-warmed) only for its adherence alert (`renderAdherenceAlert`); the Today Goal Line hero went in med-ge9q — the weight goal lives on Health → Weight (`renderWeightGoalCard`, which also carries the `too_fast` safety line). (2) The **Journey screen** (`features/journey.js`, `window.Gamification`; a page, not a tab — also opened from the Today app-bar route icon) renders no goal card since med-ge9q (reached goal milestones are ordinary Keystones entries); the narrative/gauge cards it loads via `cachedFetch` — the code is the source of truth for the card order. (3) The **Settings targets editor** (`#gamification-targets-settings`, gated by `updateGamificationTargetsVisibility()`) edits the 6 band metrics (`bp_systolic`, `bp_diastolic`, `resting_hr`, `stress`, `sleep_hours`, `steps`) the backend honors; `features/settings.js` populates it from `GET /api/gamification/targets` and saves via `DataStore.applyOptimistic('gamification', …)` → `PUT /api/gamification/targets` with `commit`/`rollback` (Critical Rule #9).
- **Food screen shell**: `#food-view.view.wg-screen-stage` mirrors the BP backdrop. Kit F1–F3 (med-xso6.16): the app bar holds the one primary `#add-food-inline-btn`; the Log pane stacks the kit `.wg-daynav` (relative-day chip + date), the macros card (Daily/Weekly toggle, "Tracking incomplete" `.wg-toggle` row in its foot, inline "No daily target set" empty state when no targets exist), then `.wg-section` meal groups of `.wg-row` items or a `.wg-empty` day card with Search/Scan/Photo/Describe shortcuts. Kit F4–F8 (med-xso6.17): every add path opens the Add sheet (`features/food/add-sheet.js`); the manual form is a `.wg-sheet` reached from its "Enter manually".
- **Accessibility**: the tab bar is `<nav aria-label="Primary">` with each tab a `<button>` carrying `aria-current="page"` when active; the segment strip is a `role="group"` of `aria-pressed` buttons; icon-only app-bar buttons carry `aria-label`. No `role="tablist"` anywhere — navigation is landmark-based, not tab-widget-based.
- **Deep-link router** (`features/deeplink-router.js`, `window.handleDeepLinks`): URL hash and messenger start param route to any section by name (`#bp`, `#weight`, `#health` land on the Health tab with that segment active). Deep links land directly on the section with its tab lit and the back button visible, bypassing Today.

## Data Flow

Cross-device state converges through the encrypted vault sync (`web/cloud/js/sync.js` pulls on open and after writes); screens repaint from the `datastore:changed` event after optimistic writes, and from `invalidateTags` refreshes otherwise.

### Write path

```
User Action (e.g., log BP reading)
       │
       ▼
offlineAwareApiCall()          ← Layer 3 (sync.js)
       │
       ├── Online? ──→ POST /api/bp ──→ apishim ──→ vault
       │                    │
       │                    └── Success → invalidate SWR cache (Layer 4)
       │
       └── Offline? ──→ BPStore.save() ──→ IndexedDB (Layer 2)
                              │
                              └── Register SW background sync
                                        │
                                        ▼ (when online again)
                              SyncManager.syncAll()
                                        │
                                        ▼
                              POST /api/bp (for each pending item)
                                        │
                                        └── Success → delete from IndexedDB
```

### Read path

```
Page Load (e.g., BP tab)
       │
       ▼
loadSWR({ cacheKey, fetchFn })     ← Layer 4 (data-store.js)
       │
       ├── Return cached data immediately → render UI
       │
       └── Fetch fresh data in background
              │
              ├── Success → update cache, call onFresh → re-render UI
              └── Failure → keep showing cached data (no error shown)
```

## UI conventions

- **Modal actions live in the header**, above a focused mobile keyboard: the
  primary (Save / Log) and an icon-only close X, no body footer row; flow
  sheets dock their primary in `.wg-sheet__foot`. Enforced by
  `modals.header-actions.test.js`.
- **One button system:** `.wg-btn` plus its variants, primary actions
  (Add / Record / Log) are `.wg-btn--primary`. Enforced by
  `architecture.no-legacy-buttons.test.js`.
- **Tabs** are `data-tab` attributes plus CSS state (`.active`,
  `aria-pressed` on `.wg-seg` strips), never text or `onclick` parsing —
  `web/static/js/features/tab-controller.js`.

## Testing posture

The frontend test suite (`web/static/js/tests/*.test.js`, run via `pnpm test`) is **integration-first**. Most tests should boot the real app shell through `web/static/js/tests/helpers/frontend-harness.js` (which mounts `index.html` under jsdom and loads the production scripts in their real order) and assert on observable DOM, store state, or API call shape — not on internal helper call counts.

Rules for adding tests:

- **Default to integration.** A new test for a feature behavior belongs in that feature's existing suite (`features.<topic>.test.js` or `<feature>.<aspect>.test.js`, e.g. `bp.render.test.js`, `meds.history.test.js`, `food.modal.test.js`). Extend an existing `describe` block before creating a new file.
- **Pure-unit tests are reserved for layers without an integration entry point.** Acceptable: web components (`components.wg-*.test.js`), the Dexie/IndexedDB layer (`db.*.test.js`), the sync engine (`sync.manager-flow.test.js`, `sync.retry.test.js`), the cached-fetch primitive (`cached-fetch.*.test.js`), and the cross-cutting bootstrap path (`bootstrap.*.test.js`). Anywhere else, prefer the integration entry point.
- **Do not add coverage-driven tests.** Files named `*-branches`, `*-edges`, `*-characterization`, `*-extended`, or otherwise written to lift coverage numbers (rather than to pin a real user-visible behavior) are not added. The 2026-05 prune removed the existing ones; they made the suite brittle without catching regressions the integration suites already caught.
- **No standalone "pin defect #N" or task-stamp files.** A regression for a fixed bug is added as one more `it()` in the owning feature suite, not as `<feature>.<defect-name>-removed.test.js` or `<view>.task<N>.test.js`. The pinned assertion travels with the rest of the feature's coverage and stays discoverable when the feature is rewritten.
- **Parameterize structurally identical suites.** When several modal/section tests differ only by selectors and ids (the original 11 `modals.*.header-actions.test.js` files were the canonical example), collapse them into one `describe.each([...])` table. The consolidated `modals.header-actions.test.js` is the reference.
- **Full-suite vitest / `pnpm test` runs are CI-only** —
  (`.claude/hooks/no-local-frontend-tests.py` and `.codex/hooks.json` block bare
  `pnpm test`). Running a single touched test file locally before pushing (e.g.
  `pnpm test web/static/js/tests/<file>.test.js`) is permitted to verify syntax
  and assertions quickly without waiting on CI.
- **A green feature suite is not green CI.** The repo-wide
  `architecture.*.test.js` guards catch what feature suites miss — new
  `window.*` globals (`globals`), unannotated top-level `let`/`var` and
  module-state names that must be unique across classic scripts, which share
  one global lexical scope the harness's per-file `eval` hides
  (`no-module-state`), and API reads without an offline-aware primitive
  (`offline-coverage`).
- **Architecture tests stay narrow.** `architecture.*.test.js` files pin invariants the human reviewer cannot eyeball (globals allowlist, design-token usage, MCP coverage, etc.). They are not a place to assert feature behavior.

File-naming conventions that survived the prune:

| Pattern | Purpose |
|---------|---------|
| `architecture.*.test.js` | Repo-wide invariants — globals, design tokens, MCP coverage, offline-coverage allowlist |
| `components.wg-*.test.js` | Web-component unit tests (one file per `<wg-*>` element) |
| `features.*.test.js` | Cross-feature integration suites that boot the harness and exercise multiple modules together |
| `<feature>.<aspect>.test.js` | Per-feature integration suites — `bp.render`, `meds.history`, `weight.history`, `food.modal`, `workout.next`, `today.subscribe`, etc. One file per feature × aspect, not per task or defect. |
| `modals.header-actions.test.js` | The single parameterized suite covering header-action wiring across every modal. New modals add a row to its `describe.each` table — they do not add a new file. |
| `db.*`, `cached-fetch.*`, `data-store.*`, `sync.*`, `bootstrap.*` | Cross-cutting infra layers without an integration entry point — pure-unit tests live here. |
