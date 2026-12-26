# iOS app — CI build and TestFlight

The iOS app (epic `med-w6gx`) is a thin Swift WKWebView shell in `ios/`. It is
**never built locally**: every build, signing and TestFlight upload runs on a
GitHub-hosted macOS runner via [`.github/workflows/ios.yml`](../.github/workflows/ios.yml).

- `ios/project.yml` is an [XcodeGen](https://github.com/yonaskolb/XcodeGen) spec;
  the runner generates the `.xcodeproj` from it. Nothing generated is committed.
- **Triggers:** PRs/pushes touching `ios/**`, `ios.yml`, or the web app the
  build bundles for local mode (`web/static/**`, `web/cloud/**`,
  `web/domain/**`) start the workflow; its `build` job is an unsigned simulator
  build. On a PR, `build` runs only when the PR changes `ios/**`, `ios.yml` or
  `tests/visual/**`: the small Linux job `gate` decides, and builds when it
  cannot tell. A web-only PR starts no Mac, and its web code gets the iOS build
  on the push to master; the `ios-visual` / `ios-qa` labels still work on it.
  `workflow_dispatch` (any branch) also archives, signs and uploads to
  TestFlight. Go-only changes never start it (macOS minutes cost ~10x Linux).
- `deploy.yml` ignores `ios/**` and `ios.yml`, so an iOS-only merge does not
  redeploy production.
- Build number = the workflow run number, so every upload is unique.

## Owner decisions & testing

- **Shape:** a thin Swift WKWebView shell, not Capacitor (`window.Capacitor` is
  banned by CLAUDE.md rule 10). Without an account it runs the web app bundled
  in the build ([Local mode](#local-mode-the-bundled-app-on-wgapplocal-bd-med-o7zq4));
  with one, the remote account origin, because passkeys are bound to the account
  subdomain. See [The shell](#the-shell-bd-med-w6gx3).
- **Product:** free (no in-app purchase), usable without an account (an invite
  is needed only for sync), iOS 18+, HealthKit import, plus an opt-in
  write-back of BP with its pulse, weight and workouts (epic med-8f4s).
- **No local iOS builds.** Every build comes from
  [`.github/workflows/ios.yml`](../.github/workflows/ios.yml) and goes to
  TestFlight.
- **Zero impact on the web.** Changes outside `ios/` are additive and inert on
  the web (behind the `ios` platform of `web/static/js/native/`), and get a
  breakage review before merge (CLAUDE.md rule 15).
- **Device testing** is done by the owner on their own iPhone via TestFlight
  (the owner is Admin in App Store Connect).
- **Crash logs:** App Store Connect → TestFlight → Crashes (or Feedback).

### App Store justification

Guideline 4.2 (minimum functionality) rejects thin web wrappers, so the app
must justify being an app. The owner's floor is the Apple Health (HealthKit)
integration as core native value. Native capabilities today:

- **Apple Health import** of blood pressure, weight, sleep and workouts, and
  the opt-in write-back
  ([Apple Health import](#apple-health-import-bd-med-w6gx6)).
- **Local notifications** for reminders, offline, no Web Push
  ([Reminders as local notifications](#reminders-as-local-notifications-bd-med-w6gx5)).
- **Files export picker and print** for downloads and printouts
  ([Downloads and printing](#downloads-and-printing-bd-med-w6gx11)).
- **Passkeys** through the system sheet (Associated Domains).

## Owner setup (GitHub → Settings → Secrets and variables → Actions)

Until **all** of these exist, a dispatch logs a notice naming what is missing,
skips the upload and stays green.

**Variables** (not secret):

| Name | Value |
|------|-------|
| `IOS_BUNDLE_ID` | the App ID of the App Store Connect app record |
| `IOS_TEAM_ID` | Apple Developer Team ID (10 chars, Membership page) |
| `CLOUD_BASE_DOMAIN` | already set for deploy verification; the app accepts accounts at `<sub>.<it>` |

**Secrets:**

| Name | How to get it |
|------|---------------|
| `IOS_DIST_CERT_P12_BASE64` | Apple Distribution certificate + private key exported from Keychain Access as `.p12`, then `base64 -i dist.p12 \| pbcopy` |
| `IOS_DIST_CERT_PASSWORD` | the password set on that `.p12` export |
| `IOS_APPSTORE_PROFILE_BASE64` | developer portal → Profiles → **+** → *App Store Connect* → the App ID → that Apple Distribution certificate → download, then `base64 -i <name>.mobileprovision \| pbcopy` |
| `ASC_KEY_ID` | App Store Connect → Users and Access → Integrations → Team Keys: create a key (App Manager is enough — it only uploads); its Key ID |
| `ASC_ISSUER_ID` | the Issuer ID shown above that key list |
| `ASC_KEY_P8_BASE64` | the downloaded `AuthKey_<id>.p8`, `base64 -i AuthKey_<id>.p8 \| pbcopy` |

Signing is **manual** (bd med-w6gx.12): the archive runs with
`CODE_SIGN_STYLE=Manual`, the `Apple Distribution` identity from the `.p12` and
the App Store profile from the secret, and gets no Apple account at all; the
export is manual too (`ios/ExportOptions.plist`) and uses the API key only to
upload. So CI never creates a certificate or a profile. (Automatic signing on
an ephemeral runner minted a fresh *Apple Development* certificate on every
run until the account hit its certificate limit.) The profile and the
certificate expire after a year: renew both, then update the secrets. A new
capability on the App ID (e.g. HealthKit) invalidates the profile — re-generate
it (Profiles → the profile → Edit → Save) and update the secret. Signing
material goes into a throwaway keychain on the runner and is deleted at the
end of the job. Secrets are bound only to the dispatch-gated signing steps, never
job-wide, so PR and push builds cannot read them. Optional hardening: move them
into a GitHub environment with required reviewers.

### Cleaning up leaked certificates (once)

Earlier runs each left an *Apple Development* certificate behind. Developer
portal → Certificates: revoke every **Apple Development** certificate created
by CI (one per dispatched run, created on those run dates, by the API key
rather than by you); keep the **Apple Distribution** certificate in
`IOS_DIST_CERT_P12_BASE64` and any development certificate of your own Mac.
Revoking a development certificate does not affect TestFlight or App Store
builds. Then create the App Store profile above and add
`IOS_APPSTORE_PROFILE_BASE64`.

## Flow QA (Simulator) (bd med-w6gx.23)

The iOS twin of Android's [Agent QA harness](android.md#agent-qa-harness-emulator-bd-med-nt9p23),
mostly local mode; the one account flow (`FlowQAOfflineAccountTests`) claims
its invite with Android's soft authenticator, which the Debug shell injects on
`-wgQASoftAuthn` (below). Flows are XCUITest methods in
[`ios/UITests/FlowQATests.swift`](../ios/UITests/FlowQATests.swift) (the
`MedTrackerUITests` bundle the visual tier uses; shared helpers in
[`QAHelpers.swift`](../ios/UITests/QAHelpers.swift)). Unlike the visual tier
this is a **gate**: a flow is a contract, and a failed step fails the job.

- **Trigger (opt-in, never on every commit):** PR label `ios-qa` (new pushes
  to the labeled PR re-run it), or
  `gh workflow run ios.yml --ref <branch> -f qa=true` (runs only `qa`: no
  build, no TestFlight, no visual). Run it once before each TestFlight batch.
- **Job (bd med-5yr8):** `ios.yml` → `qa-part (<part>)` matrix jobs,
  each its own 390pt iPhone ([`ios/qa/boot-sim.sh`](../ios/qa/boot-sim.sh),
  shared with `visual`), concurrency group `iOS-qa-<ref>-<part>`, 40 min
  timeout, `fail-fast: false`: **account** (OfflineAccount, AccountGone,
  CeremonyExit), **core** (CoreLocal, `FlowQATests`, HealthWriteBack; waits
  for healthd, `QA_HEALTH_READY=1`), **health** and **health-denied**
  (HealthImport and HealthDenied, separate first-authorization Simulators and
  healthd waits), **data** (Backup,
  Stash), **update** (UpdateBanner), **degraded** (DegradedBoot), **eu**
  (EURegister), **move** (MoveAccount), **held** (HeldRefresh; also waits for healthd), **reminders**
  (grant and cold notification tap), **reminders-denied** (refusal and iOS
  Settings handoff), **reminders-replace** (reminders due while the list is
  replaced, bd med-lc8d), **ios-settings** (the app's page in iOS Settings, the one
  part built in Release), **pull-delete** (account pull and deletion),
  **swipe** (between a workout session's exercises, bd med-gvp5),
  **local-state** (the lost database, bd med-4kmt.6), **join-erase** (an
  expired "Join and erase" says so and erases nothing, bd med-4kmt.26; the
  join is the Debug-only `-wgQAJoinErase YES`), **rest**
  (every other class in the bundle; today Lock and
  Navigation). The class lists live once, in the workflow env `QA_PARTS`;
  rest is the bundle minus every listed class, so **a new class runs in rest
  by default; move it into a named part when rest passes ~8 min of flows.**
  Then the **`qa` gate** (ubuntu): green only when every part passed — "qa
  green on the exact head" means all parts. A red part is re-run with
  GitHub's "Re-run failed jobs" (re-runs that part and the gate). Each part
  pays the full setup (build + Simulator boot, 7-17 min), so a run takes
  setup + the longest part (~13-23 min).
- **By parts:** `gh workflow run ios.yml --ref <branch> -f qa_parts=core`
  (comma list, implies `qa`; unknown names fail). `qa_parts` runs parts by hand and never
  produces the gate (`qa` shows skipped); the exact-head gate is a run with
  every part.
- **Output:** each part's step summary reports simulator settle and healthd
  readiness times, per-test result, duration, factor vs a fixed green reference
  and failure message, plus the test with the highest factor vs its green
  reference. Missing references are `n/a`. Each claim through
  `QA.claimContinue` (the claim page's "Continue with" button, 120 s) prints
  its waited seconds; a wait over 60 s prints as `slow claim: N s`.
  `Retaps: N` counts the second and third taps of `QA.tapRecorded` (at most
  three, only when the page shows the last one did nothing); each such step
  prints as `passed with retap` or `no reaction`, with every tap's seconds
  after the page load.
  It uploads `ios-qa-<part>` (14 days): `<flow>-<step>.png`, every test's
  `<Class>-<test>-activities.json` timeline,
  a failed test's UI hierarchy (`<Class>-<test>-hierarchy.txt`) and
  `webcontent-rss-<part>.log`, `qa-tests-<part>.json` (xcresult test data),
  `tlsfront-<part>.log`, `cloud-<part>.log` and `receipts-<part>.json` (fake
  server evidence, when available).
  Failed tests also export crash `.ips` and screen recording `.mp4` when
  available.
  A recording whose video track is shorter than the test stopped changing at
  its last frame; inspect the track duration with `ffprobe`.
  The gate merges them into the one artifact
  `ios-qa` (full runs only; the newest attempt of each part):
  `gh run download <run> -n ios-qa -D /tmp/ios-qa`. After "Re-run failed
  jobs" each attempt keeps its own `ios-qa-<part>` (the failed attempt's
  shots stay), so `-n ios-qa-<part>` matches two: take the merged `ios-qa`,
  or the attempt's `ios-qa-<part>` from the run's artifact list.
- **Health flows:** `testHealthImport` grants one union seed sheet and checks
  Settings import plus BP, weight and sleep source labels; the subsequent
  Settings authorization resolves without another sheet. A second authorization
  ask on the Simulator can hang without presenting a sheet, so seed first.
  `testHealthDeletedInHealth` (same part) imports the seeded weight and BP,
  types a weight, deletes the two seeded samples by uuid through the seed
  scene's `-wgQAHealthDelete` mode (no authorization ask) and checks the
  relaunch removed them, kept the typed one and left Settings' count alone.
  `testDeniedHealthGuidance`
  uses a separate first ask, verifies all read switches off, denies and checks
  Settings guidance. The `health-qa-*` scenes are flow-only. Evidence includes
  `health-import-denied-kinds.json`, `health-import-*.png` and, on failure,
  `health-denied-hierarchy.json`. On iOS 27 the hosted HealthUI subtree is
  omitted by `snapshot().children` but included by `debugDescription` and
  element queries; iOS 27.2 also asks for OK after Don't Allow.
- **Flows:** `testLocalFirstRun` — cold launch with no account and an empty
  store → straight into local mode's web W1 picker with its "Have an invite?"
  footer, no native screen (bd med-ta2n.17; shot `local-first-run-cold-launch`)
  → the app (seeded by the QA driver) → relaunch with no arguments: still
  local, `wgLocalMode` true in the app's prefs plist.
- **Lock flows** (bd med-w6gx.23.2,
  [`FlowQALockTests.swift`](../ios/UITests/FlowQALockTests.swift),
  `testLocalLock`): the real `LocalLock` + `DeviceAuth` with simulated Face
  ID, no app hook. The runner enrolls Face ID and posts match / non-match
  the way `simctl spawn <udid> notifyutil` does (Darwin notifications
  `com.apple.BiometricKit.enrollmentChanged`,
  `com.apple.BiometricKit_Sim.pearl.match|nomatch`). Four activities: opt-in
  from Settings → App lock → relaunch locked (no web view) → match; a failed check holds
  the lock with Unlock enabled and no re-prompt; home → back locks; Settings →
  App lock off → relaunch opens unlocked. Leaves the lock off.
  `testLocalLockHome` (bd med-o7zq.48): Home while the row's check is open,
  switching on and off, with the prompt unanswered and with its yes held until
  the background (Debug-only `-wgQALockLate YES`).
  `testLocalLockNotStored` (bd med-o7zq.50): the choice can't be stored
  (Debug-only `-wgQALockUnstored YES`), on and off; stopped right after on; a
  start without the lock's file.
  `testLocalLockFromSettings` (bd med-o7zq.51): *Lock* flipped on the app's
  real page in iOS Settings with the app in the background and with it
  stopped: the next opening is locked; flipped off: asked once more.
- **Backup flows** ([`FlowQABackupTests.swift`](../ios/UITests/FlowQABackupTests.swift),
  bd med-w6gx.23.4): `testBackupExport` — Save a backup → the passphrase
  sheet → *Backup ready* → Save to device, plain then with a
  passphrase (`.age`): each file sits in `tmp/wg-downloads` while the Files
  export picker shows and is gone once it is swiped away (med-o7zq.43). `testRestoreFromFile` — restore via
  the Settings import input (driver seed) into an erased store, records survive
  a relaunch. `testErase` — typed "erase" → Erase: both shell stashes cleared,
  Meds empty after relaunch, local mode kept. `testBackupExportRestoreChain`
  saves and restores the same file through Files, checks typed Replace and
  corrupt-file refusal, and audits the vault through the `backup-audit` and
  `backup-sentinel` flow-only scenes.
- **Lost-database flows** ([`FlowQALocalStateTests.swift`](../ios/UITests/FlowQALocalStateTests.swift),
  bd med-4kmt.6, part `local-state`): the runner damages the stopped app's
  files and SIGKILLs processes from outside (the Simulator's are the Mac's).
  Database deleted → the loss screen at two starts → Restore through Files,
  audited against the vault before; again → Start new → first run. Whole or
  middle of the file garbage → the can't-open screen, no old numbers, nothing
  deleted. WebKit's database process killed during saves, five rounds → one
  reload, every record there, the reload message shown once; a minute behind the home screen → none.
  `local.state` read back after a kill right after
  its answer. A reminder rings behind the loss screen. The shell's
  join-and-erase wipe is no loss. The page half,
  [`ios/qa/local-state-probe.js`](../ios/qa/local-state-probe.js), is appended to
  every QA bundle's `driver.js` and runs only on its own `?qa=state-*`.
- **Stash flows** ([`FlowQAStashTests.swift`](../ios/UITests/FlowQAStashTests.swift),
  bd med-w6gx.23.3): the shell's stashes from the local
  side, as files in the container's `Application Support/{move,leave}/vault.json`:
  `testMoveLocalSide` — Settings shows no Move row (med-ta2n.5: the web P3
  sheet writes the move stash now, right before `local.leave {url}`) → a
  stash seeded into the container survives a relaunch in local mode with the
  records → iOS Settings' Switch account (`forgetKey`) drops the stash and
  lands on "Have an invite?". `testLeaveStashPickup` — on the empty store
  setUp left, seeds `leave/vault.json` from `tests/fixtures/vault-v1.json`
  (read from the source tree via `#filePath`) → the boot imports it (the 3 s toast is shot when caught, not gated),
  clears the file → seeded again over records: Merge / Replace → Cancel → no
  further dialog, records kept, file cleared.
- **EU register flow** ([`FlowQAEURegisterTests.swift`](../ios/UITests/FlowQAEURegisterTests.swift),
  bd med-3u28.4, twin of Android's `eu-register`): four launches of the
  `flowOnly` scenes `eu-register-us`, `eu-register-pick`, `eu-register`
  (×2) in `tests/visual/scenes.json` (the visual tiers skip them). US (the
  default) checks nothing in local mode → Settings → "Check names in" shows
  the local US line, a native tap picks EU → relaunch: the choice held, the
  "Check name" loads the bundled register, Candecor's chip opens its sheet →
  relaunch: cache-first when WebKit stored it. The driver's `euRegister`
  step puts the numbers in the report; the test attaches them as
  `eu-register-<step>.json`, and the `qa-part` job writes the Simulator's
  WebContent RSS each second to `webcontent-rss-eu.log` (both in `ios-qa`;
  match the RSS to the JSON's epoch-ms windows). `testAccountEURegister`
  claims its own account, caches and saves Candecor, stops the fake listener,
  and checks the saved chip after relaunch. Its Debug-only `eu-probe.js`
  simulates an encrypted peer setting and observes a real pull-to-refresh;
  the server receipts record only a boolean for the synthetic name, never
  request bodies or queries.
- **Move account flows** ([`FlowQAMoveAccountTests.swift`](../ios/UITests/FlowQAMoveAccountTests.swift),
  bd med-sz4k.6.4.1, twin of Android's `local-to-cloud-seamless`): the account
  half of local-to-cloud, signed with the soft authenticator. `testMoveAccount`
  — the golden seed in local mode with "Check names in" set to EU → "Turn on
  sync" with the offline invite → the empty account takes the stash with no
  Merge/Replace question and clears it, every moved kind's count is there and a
  relaunch adds none, the account's Settings shows EU register and the first
  medication save sends no name and no RxNav request (page probe and
  tlsfront receipts) → the same stash re-presented to the populated account
  asks Merge/Replace; Replace's confirm enables only on typed REPLACE; Cancel
  keeps the stash → Switch account: local mode still shows a record of each
  kind. `testMoveFailure` claims the part's own third invite
  (`QA_MOVE_FAIL_CLAIM_URL`) with a bootstrap fault armed for its host:
  "Records not moved yet" ("Sync not ready … stay on this iPhone"), the stash
  byte-identical, and local mode keeps its records. The Debug-only
  [`ios/qa/move-probe.js`](../ios/qa/move-probe.js) (`QA_MOVE_PROBE=1`)
  adds `inspect` (record counts and register via `CloudVault.exportAll`) and
  `save` on account pages; the fault control is tlsfront's `-move-fault`
  (`QA_MOVE_FAULT=1`) on `127.0.0.1:8767`: `POST /arm {host}`, `GET /status`
  (`armed`, `hits`), `POST /release`.
- **Core local flows** ([`FlowQACoreLocalTests.swift`](../ios/UITests/FlowQACoreLocalTests.swift),
  bd med-sz4k.6.1, twin of Android's `core-local`): `testCoreLocal` on the
  golden seed, one launch per `flowOnly` + `flow` scene `core-local-*`
  (`tests/visual/scenes.json`), the page clock pinned per launch with the
  Debug-only `-wgQAClock HH:MM` (07:00 for the existing 08:00/20:00 schedule,
  then a later mid-day minute each launch). The scene steps do what Android
  does over CDP (the `coreLocal` fixture, open an editor, fill time rows);
  the user's part is native: keyboard entry, Save, Take, a row menu. Add a
  medication due at 09:59 → Today's Next up lists it → Take → gone from Next
  up without a reload → Meds → Timeline "Taken 10:0x", off the focus card; a
  321 kcal manual meal → Food's day total and Today's Fuel tile include it; the
  twice-daily schedule edited to 09:00/21:00 with 08:00 taken (kept, no 09:00
  today) and untaken (09:00 replaces it), 21:00 replacing 20:00; a BP logged
  then edited, a weight logged then deleted (a finger drag scrolls the row up,
  then its More menu → Delete, asserted above the tab bar); a reopen keeps
  the take, the edit and the delete. Assertions read the report's `flow`
  (driver.js `flowState`: the rows as shown, plus `targets`, each named
  element's on-screen rect for a coordinate tap); the fake server must have
  received nothing over the run (also asserted by `testLocalFirstRun`).
  `testMedsFocusWholeSlot` (bd med-88x0.8, twin of Android's `meds-focus`):
  the `meds-focus-*` scenes replace the meds with five due at 08:20 on the
  store's first boot (07:00, `medsOnly`), then at 08:30 the Timeline focus
  card is one 08:20 row of all five with Take 5 and no "+N more pending"; a
  dose planted pending yesterday (`pendingYesterday`) makes it "+1 more
  pending"; a native tap on Take 5 takes the five and leaves yesterday's.
- **Offline account flow** ([`FlowQAOfflineAccountTests.swift`](../ios/UITests/FlowQAOfflineAccountTests.swift),
  bd med-sz4k.6.1, twin of Android's `offline-account`): `testOfflineColdOpen`
  — the golden seed in local mode → "Turn on sync" with the run's second invite
  (`WG_QA_OFFLINE_CLAIM_URL`) → the claim, signed with the soft authenticator
  → every section shows the moved records online → Food back one day →
  tlsfront stops (`POST /stop`) → terminate → relaunch: no load error, Food
  opens on today, every section shows its records within 5 s, a note is
  written → tlsfront starts → the next open pushes that note's own op
  (`note:<id>`, from the push body's `record_type_tag` list, which tlsfront
  records): exactly one note op, never pushed before the stop, answered 200.
  The move publishes the seed in a snapshot and the flow writes no note
  online, so no other note op can stand in for it.
  The Simulator has no airplane mode: "offline" is a closed port, so the app's
  attempts are refused before any request reaches the server and are not
  observed; zero received requests over the offline interval is the server's
  own count.

**Isolation (bd med-w6gx.23.8):** every flow class's `setUp` calls
`QA.reset()`: the app stopped, then `Library/WebKit` (the store), both
stashes and `tmp/wg-downloads` removed until they stay gone (a killed
instance's WebKit processes can write on for a moment). Every flow starts on
an empty store; a scene seeds what it needs. Defaults are not wiped (cfprefsd
caches them): pin them per launch, e.g. `-wgLocalLock NO` beside
`-wgLocalLockOn NO`, so a lock left on by a failed lock flow stays there
(its file, `Application Support/local-lock`, which no argument pins, is
removed with the stashes).

**Adding a flow:** one `func test<Flow>()` in `FlowQATests`, with
`continueAfterFailure = false`. Launch with arguments in NSArgumentDomain
(`-wgLocalMode`, `-wgAccountHost`, `-wgLocalLockOn` + `-wgLocalLock`, and the Debug-only
`-wgQAScene <scene>` to have the in-page driver seed the golden vault). Assert
what the UI shows (native labels, web elements through `QA.webElement` /
`QA.tabBarShows`) or files the app already writes, read from the runner:
`QA.appContainer()` is the app's data container, `QA.appDefaults()` its
persisted defaults. No new app hook or report file beyond the Debug-only QA
arguments (`-wgQAScene`, `-wgQAClock`, `-wgQASoftAuthn`) and the driver's
report (a `flow` scene's `flow` state). Attach shots as
`<flow>-<step>.png` with `.keepAlways`. Run one flow locally with
`-only-testing:MedTrackerUITests/FlowQATests/test<Flow>`.

**Fake server (account-gone flows, bd med-w6gx.23.5).** The `qa` job builds
the app with `WG_BASE_DOMAIN=qa.test` (a build setting, so the archive is
untouched; the archive step asserts its own `WGBaseDomain`), and
[`ios/qa/fake-server.sh`](../ios/qa/fake-server.sh) starts Android's
[`tlsfront`](../android/qa/tlsfront/main.go) on :443 as root, maps
`nobody.`/`stale.`/`down.qa.test` to 127.0.0.1 in the runner's `/etc/hosts`,
trusts its throwaway CA on the booted Simulator (`simctl keychain
add-root-cert`), and curls the three hosts as a preflight. Runner-only: never a
dev-machine step. `testAccountGone` in
[`FlowQAAccountGoneTests.swift`](../ios/UITests/FlowQAAccountGoneTests.swift)
(twin of Android's `not-found`): `nobody` (the server's 404 with
`X-Account-Gone: 1`) → local mode on home?invite=1, the web's "Have an
invite?" sheet, no Try again (shot `account-gone-landing`; the account comes
from `-wgAccountHost`, so the forgotten host is checked in memory, not across a
relaunch); `stale` (a bare 404) → "We can't find this account" with Try again, the
host kept, a relaunch reopens the error screen, Use another invite → "Have an invite?";
`down` (503) → the error screen, Try again keeps it. A "certificate" message on
the error screen is a failed trust setup, never a pass. `testWebExitBarLeaves`
in [`FlowQACeremonyExitTests.swift`](../ios/UITests/FlowQACeremonyExitTests.swift)
(cmd/cloud behind tlsfront, one minted invite): local mode →
`app.open(medtracker://i/<sub>#<token>)` (warm capture → home`?invite=1`) →
the web's offer (*Turn on sync* / *Sign in with …*) → `local.leave {url}` →
the claim page's "Not your account?" → `account.leave` → local mode on "Have
an invite?" (shot `ceremony-exit-landing`), and a relaunch stays local.
fake-server.sh also mints a second invite (`QA_OFFLINE_CLAIM_URL`) and starts
tlsfront with `-control 127.0.0.1:8768`: from the Simulator,
`https://qa.test:8768` (same CA) answers `GET /receipts` (every request it
received, host/method/path/status), `POST /stop` (close the listener and its
connections) and `POST /start` (`QA.fakeServer` / `QA.receipts`). The `qa` job runs every
`MedTrackerUITests` class but `VisualQATests` and `HealthDiagnosticTests`;
classes absent from `QA_PARTS` run in `rest`.

The isolated `held` part appends `ios/qa/held-refresh-probe.js` to the Debug
soft-authenticator script. Its account flow seeds HealthKit, claims its own
invite, keeps a workout session open over Home/return and a host stop/start,
and uses a real encrypted peer BP operation. The probe observes Health queries,
the held DOM and post-close rendering; it does not replace refresh handlers.

The update and degraded parts set `QA_BUNDLES=1`: `build-bundles.mjs` makes two stamped
cloud binaries and tlsfront supervises their serial swap (`-cloud-a`,
`-cloud-b`, `-cloud-log`; POST `/switch-b` on `127.0.0.1:8766`). The server
also mints `QA_UPDATE_CLAIM_URL`. Its Debug-only page probe
[`ios/qa/update-probe.js`](../ios/qa/update-probe.js) is appended to the
soft authenticator only for this part (`QA_UPDATE_PROBE=1`), to observe the
worker and document and issue synthetic rechecks. The real Home/return event
is recorded separately. The degraded part instead appends
[`ios/qa/degraded-probe.js`](../ios/qa/degraded-probe.js) with
`QA_DEGRADED_PROBE=1`: it saves and evicts the good A/B module responses,
observes banner replacement, and restores those responses for host-stopped
recovery. The fixture's `/arm` and `/release` controls inject one held 503.
Both reminder parts append [`ios/qa/reminder-probe.js`](../ios/qa/reminder-probe.js)
with `QA_REMINDER_PROBE=1` to create a real medication and observe native scheduling.
The pull-delete part appends [`ios/qa/pull-delete-probe.js`](../ios/qa/pull-delete-probe.js)
to create an encrypted peer operation, observe the pull, and simulate one soft-authenticator cancellation.

### Owner device checklist (account flows, need a passkey)

Not covered by flow QA; check on a TestFlight build before release:

1. **Move local → cloud with a real passkey:** flow QA covers the move with
   the soft authenticator (`FlowQAMoveAccountTests`); on device, move to a new
   account with the platform passkey and check the records arrive.
2. **Leave cloud → local:** in an account, Settings → "Use this iPhone without
   an account". Local mode opens with the account's records on the device.
3. **Delete account:** open the account again (Settings → Sync & backup →
   "Already have an account? Open it"), then Settings → delete account. The app
   lands in local mode on "Have an invite?", and a relaunch stays local.
4. **Swipe back (bd med-y7b4.4, either mode):** a left-edge swipe closes an
   open sheet, then a Settings sub-page, then returns to the previous tab; on
   Today it does nothing (no Safari, no blank page). The `back-swipe-*`
   visual scenes cover the sheet, the sub-page and Today on the Simulator.
   `health-pull-native` (bd med-y7b4.7) is a real finger pull on Health with
   `bounces = false`: the web pull-to-refresh pill must reach its busy state.

That passkey stand-in now exists (`-wgQASoftAuthn`, bd med-sz4k.6.1: a
Debug-only WKUserScript injecting
`android/app/src/debug/assets/qa-softauthn.js` on `*.qa.test` account
origins); only `FlowQAOfflineAccountTests` uses it so far, so the checks above
stay manual. It replaces the real passkey ceremony, which the Simulator flows
therefore never prove.

## Shipping a build

Actions → **iOS** → Run workflow → pick the branch. When the run is green the
build appears in App Store Connect → TestFlight after Apple's processing
(minutes); install it on the device through the TestFlight app.

## App Store submission (bd med-w6gx.8)

The owner submits from this section, top to bottom, in App Store Connect (ASC).
`<…>` marks a value that is entered there and never committed.

### Before you start

- The server has `SUPPORT_CONTACT` set ([environment.md](environment.md)), and
  `https://<base>/support` and `https://<base>/delete-account` open. Without the
  variable both are 404.
- The server serves the AASA on the base domain and an account subdomain
  (`IOS_TEAM_ID`, `IOS_BUNDLE_ID` in the cloud env).
- The release build is on TestFlight ([Shipping a build](#shipping-a-build),
  from `master`) and installed on your iPhone.
- [Store screenshots](ios-visual-testing.md#store-screenshots) are made.
- The Apple account is an organisation account, so the App Store shows the
  organisation's name.
- Still open: that public name as the console shows it (`<SELLER NAME>`; check
  that Play shows the same one), the public support email and phone, and the
  reviewer contact (`<EMAIL>`, `<PHONE>`).

### Steps in App Store Connect

About an hour. Minutes in brackets.

1. **Business:** agreements active (including Free Apps). Digital Services Act
   trader status: **not a trader** (5).
2. **App Information:** name, subtitle, category ([Listing text](#listing-text)) (5).
3. **Age rating:** Medical or Treatment Information, yes (the app records it and
   gives no advice); Health or Wellness Topics, yes (food and calories). Nothing
   else on the list applies (5).
4. **App Compliance → Regulated Medical Devices:** **No** (2). The app is a
   personal log: no diagnosis, no treatment advice.
5. **Encryption:** confirm the build's answer yourself
   ([Encryption export](#encryption-export)) (5).
6. **App Privacy:** copy [Privacy label](#privacy-label-asc--app-privacy) (15).
7. **Pricing and Availability:** price Free; all countries **except France** (3).
8. **Version page:** texts, screenshots, URLs, build (15).
9. Make the four invite links ([Mint the links](#mint-the-links-owner-just-before-submitting)).
   They live 14 days, so do steps 9–12 on one day.
10. Do the [phone checks](#phone-checks).
11. **App Review Information:** [sign-in off, notes, contacts](#app-review-information) (5).
12. Select the build and **Submit** (1). Then follow
    [While it is in review](#while-it-is-in-review).

### Phone checks

On any TestFlight build, at any time (5 minutes, plus a 30-minute wait):

1. With the app closed and the phone locked, a dose reminder → **Take** → Face
   ID → open the app: the dose is logged at the time you pressed.
2. Dose reminder → **Snooze** 30 min: it comes back once.
3. Blood pressure reminder → **Skip**: no more of them today.

On the release build, before Submit (about 30 minutes):

1. Update over the previous build: records and app lock are still there.
2. Get the iPhone into use without an account, with at least one record. If it
   is signed in to your account, Settings → **Use this iPhone without an
   account**. If the records are real, save a backup first: they move into a
   test account that you delete.
3. Open the sacrificial invite link (#0), tap **Turn on sync**, create a
   passkey, and run all the
   [account checks that need a real passkey](#owner-device-checklist-account-flows-need-a-passkey),
   in order. #0 is the only link they need; the last account check deletes its
   account.
4. Scan a real food barcode.
5. Trial voice call: you hear it, and it describes a photo you take.
6. If you were signed in before, return: Settings → Sync & backup → **Already
   have an account? Open it**.

### In the build

- **Icon:** `ios/App/Assets.xcassets/AppIcon.appiconset/icon.png` is the brand
  icon (`web/static/icons/icon.png`, 1024², no alpha); Xcode derives every
  size from it.
- **Launch screen:** `UILaunchScreen` → `LaunchBackground` colour
  (`--wg-bg-screen`, `#132D29`) plus the 96 pt app mark, centred
  (`LaunchMark` imageset, rendered from the kit's `.wg-mark--lg`). N6 (bd
  med-ckm5.15): RootView keeps the same mark over the first page and fades it
  out over 180 ms once the page reports ready (`didFinish` or its first
  `wgChrome` sample), or straight away for the lock
  screen (whose mark sits at the same spot) and the error screen.
- **Bundle id / team:** the `IOS_BUNDLE_ID` / `IOS_TEAM_ID` repo variables
  (Owner setup above).
- **Usage strings** (`ios/project.yml`):

  | Key | Why |
  |-----|-----|
  | `NSCameraUsageDescription` | barcode scan, meal photos, invite QR |
  | `NSMicrophoneUsageDescription` | voice assistant, voice notes in feedback |
  | `NSHealthShareUsageDescription` | Apple Health read import |
  | `NSHealthUpdateUsageDescription` | the opt-in "Also write my entries" write-back of BP (with its pulse), weight and completed workouts (bd med-8f4s); upload validation demands it of any HealthKit app |
  | `NSFaceIDUsageDescription` | local mode's optional lock (`LocalAuthentication`) |

  Local notifications need no Info.plist string (iOS asks at runtime). Photo
  picking goes through the system picker, which needs no permission; passkeys
  use the system sheet (the Face ID string is for local mode's lock only).
- **Privacy manifest:** `ios/App/PrivacyInfo.xcprivacy` — no tracking, the
  `UserDefaults` required-reason API (`CA92.1`, the stored account host), and
  the collected types below. Keep it in step with the label.

### Encryption export

The build sets `ITSAppUsesNonExemptEncryption: false`, which tells Apple that
the app, bundled libraries included, uses no encryption or only encryption that
is exempt from export-compliance documents.

Not all of it is Apple's: encrypted backup files are made by a library bundled
in the app ([`age.min.js`](../web/static/vendor/age.min.js), used by
[`backup-crypto.js`](../web/static/js/core/backup-crypto.js)). **The owner must
confirm the answer personally before submitting**; it is not settled here. See
Apple's [documentation table](https://developer.apple.com/help/app-store-connect/reference/export-compliance-documentation-for-encryption).
Leaving France out avoids the French declaration at launch; it does not answer
this question.

### Privacy label (ASC → App Privacy)

Derived from [`web/cloud/js/privacy-manifest.js`](../web/cloud/js/privacy-manifest.js)
plus HealthKit (the import into the vault, and the opt-in `health-write-back`
copies into Apple Health on the phone) and local notifications (no data
leaves the device). Conservative: the vault is end-to-end encrypted, but
several opt-in features send a request's plaintext through the operator's
server or to its AI/voice providers, so the types they carry are declared.

Checked on 2026-12-25 against Apple's
[App privacy details](https://developer.apple.com/app-store/app-privacy-details/);
every quote in this section is from that page. Google's definitions differ, so
don't copy answers from the Android
[Data safety form](android.md#data-safety-form) or the other way round.

- **Tracking:** No. **Data used to track you:** none. Apple: "“Tracking”
  refers to linking data collected from your app about a particular end-user or
  device, such as a user ID, device ID, or profile, with Third-Party Data for
  targeted advertising or advertising measurement purposes, or sharing data
  collected from your app about a particular end-user or device with a data
  broker." The app does neither.
- Every type is for **App Functionality** only (no analytics, no advertising,
  no product personalisation). "Linked" = linked to the user; the reasons are
  below the table:

  | ASC type | Linked | From (manifest ids) |
  |----------|--------|---------------------|
  | Health & Fitness → Health | Yes | `vault` (incl. Apple Health imports), `record-type-tag`, `trial-ai`, `trial-chat`, `trial-voice`, `voice-llm-relay`, `local-trial`, `local-voice`, `mcp-hosted`, `telegram-relay` |
  | Health & Fitness → Fitness | Yes | `vault`, `record-type-tag`, `trial-ai`, `trial-chat`, `trial-voice`, `voice-llm-relay`, `local-trial`, `local-voice`, `mcp-hosted`, `telegram-relay` |
  | Contact Info → Email Address | Yes | `invite-request` (the in-app Request an invite form) |
  | Identifiers → User ID | Yes | `account-existence` (account subdomain), `telegram-relay` (chat id) |
  | Identifiers → Device ID | Yes | `local-trial`, `local-food`, `local-voice`, `local-feedback` (the install key, no account). `native-push` joins when iOS push is connected (bd med-erq1.7) |
  | User Content → Photos or Videos | Yes | `trial-ai`, `trial-voice`, `local-trial`, `local-voice`; screenshots in `feedback`, `local-feedback` |
  | User Content → Audio Data | Yes | `trial-voice`, `local-voice`; voice notes in `feedback`, `local-feedback` |
  | Search History → Search History | Yes | `food-operator`, `local-food`, `rxnav` (food and drug names) |
  | User Content → Customer Support | Yes | `feedback`, `local-feedback` |
  | User Content → Other User Content | Yes | `trial-ai`, `trial-chat`, `local-trial` (meal text), `invite-request` (the optional note), `workout-share-link` |
  | Usage Data → Other Usage Data | Yes | `sync-metadata` (sync times and sizes), `record-type-tag`, `telegram-relay` (reminder times), and the trial counters of `trial-ai`, `local-trial`, `local-food`, `local-voice` |
  | Diagnostics → Other Diagnostic Data | Yes | `feedback` and `local-feedback` (app log), `feedback-error-lines`; only when the user attaches them |

**Why these answers** (don't "correct" one without reading Apple's sentence):

- **Collected.** "“Collect” refers to transmitting data off the device in a way
  that allows you and/or your third-party partners to access it for a period
  longer than what is necessary to service the transmitted request in real
  time." Synced records alone (`vault`) would not count, because the server
  cannot read them. Health and Fitness stay Yes because ElevenLabs keeps the
  call transcript for about a day, AI providers may keep prompts, and
  `telegram-relay` stores reminder text readable.
- **Feedback and its attachments are declared, though optional.** Apple's
  exception for optional feedback forms needs every condition, one of them
  that "the user’s name or account name is prominently displayed in the
  submission form alongside the other data elements being submitted". Our form
  shows neither, and "If a data type collected by your app meets some, but not
  all, of the above criteria, it must be disclosed in App Store Connect."
- **App log = Other Diagnostic Data:** "Any other data collected for the
  purposes of measuring technical diagnostics related to the app". It holds
  page start, visible/hidden, load and sign-in steps with timings and error
  codes, import counts, app and iOS version and phone model; `feedback-error-lines`
  holds fixed error texts with a time and code location. Neither has crash logs
  ("Crash Data"). Apple's text leaves room: Performance Data is "Such as launch
  time, hang rate, or energy use" and Product Interaction is "Such as app
  launches, taps, clicks" and more, and the log has page starts and timings. We keep
  one type because the log is collected only to find a reported fault, not to
  measure speed or use.
- **App log is linked.** The server stores the account id, or without an
  account the install's trial bucket id, beside each feedback message. The log
  text itself leaves out the account name.
- **App log purpose = App Functionality, not Analytics.** Apple's App
  Functionality includes "minimize app crashes, improve scalability and
  performance, or perform customer support". Its Analytics is "Using data to
  evaluate user behavior, including to understand the effectiveness of existing
  product features, plan new features, or measure audience size or
  characteristics", which nobody does with the log. Google counts diagnosing
  bugs as Analytics, so the Android form names both.
- **Device ID is linked.** Apple asks whether data is linked to the user's
  identity "(via their account, device, or other details)", and says it is
  often linked "unless specific privacy protections are put in place before
  collection to de-identify or anonymize it". The install key is a lasting
  device-level id: trial counters and feedback are stored under its trial
  bucket, and the bucket can outlast a reinstall. Apple's text leaves room
  (we don't know who the person is), but the other types from the same
  requests are declared linked, so this one is too.
- **Other Usage Data is declared:** "Any other data about user activity in the
  app". The server keeps the time and record type of each synced change, the
  last sync, reminder times and trial counters, per account or install. They
  run sync and limit the free trial, and Apple says: "if you collect data
  solely for the purpose of app functionality, declare the data on your label
  and indicate that it is only being used for that purpose." Not Product
  Interaction: the server gets no taps or screens.
- **Search History is the careful answer.** The app's server passes the term on
  and does not store it, and Apple does not ask for data "immediately
  discarded after servicing the request". But the term travels in the query
  string, so an operator who turns on the proxy's access log would keep it.
- **Free text:** "Mark "Other User Content" to represent generic free form text
  fields and "Audio Data" for voice recordings."

**Not declared:**

- Contact info other than the invite-request email (no name or phone is ever
  asked), contacts, browsing history, purchases.
- **IP addresses and location.** An IP has no type of its own: "Declare the
  relevant data types based on how you use IP address, such as precise location,
  coarse location, device ID, or diagnostics." The app's server never uses it to
  find a location, so no location type. It uses it to limit how often one
  address can call: it keeps the IP in memory for that (a minute or two; up to
  about two hours for invite requests) and never writes it to the database or
  the log. That is longer than the request, so we don't rely on Apple's
  exception for data that is "not retained"; the use is that of a device id,
  and Device ID is declared already. If the operator turns
  on the proxy's access log, this answer must be checked again. During a trial
  voice call ElevenLabs sees the phone's IP too; we have not checked how long
  it keeps it.
- **Emails or Text Messages.** Apple asks for it when "You offer in-app private
  messaging between users"; the app has none.
- `device-platform-label` (`web`, `android` or `ios`, stored with an added
  device). Apple's text leaves room: "Other Data Types" is "Any other data
  types not mentioned". We leave it out because it names a kind of client, not
  a person or a phone.
- `local-records`, `local-log`, `local-mirror`, `local-notifications`,
  `home-widget` and `health-write-back` stay on the phone: "Data that is
  processed only on device is not “collected”". `byo-*` and `food-byo` go to
  the user's own provider.

A new manifest entry that carries a new kind of data means a new row here and
in `PrivacyInfo.xcprivacy`.

### Listing text

| Field | Text |
|-------|------|
| Name | `Med Tracker: Private Log` |
| Subtitle | `Pills, blood pressure, weight` |
| Promotional text | `Track medications, blood pressure, weight, sleep, workouts and food in one private log. No account needed: your records stay on your iPhone.` |
| Keywords | `medication,reminder,pill,dose,refill,health,diary,workout,sleep,food,calorie,barcode,bp,journal` |
| Category | Medical; second: Health & Fitness |
| Privacy policy URL | `https://<base>/privacy` ([privacy-policy.md](privacy-policy.md)) |
| Support URL | `https://<base>/support` ([support.md](support.md): contacts, late reminders, links to privacy and deletion) |

`<base>` is the deployment's `CLOUD_BASE_DOMAIN`.
`https://<base>/delete-account` ([delete-account.md](delete-account.md)) gives
the deletion steps with and without an account; ASC has no field for it.

**Description** (word for word):

```text
Med Tracker is a private log for the things you track every day: medications and doses, blood pressure, weight, sleep, workouts, food and a diary.

WORKS WITHOUT AN ACCOUNT
Open the app and start. Your records stay on this phone, and you can save a backup file at any time. If you have an invite, you can turn on encrypted sync between your devices.

MEDICATION REMINDERS
- Set the times for each medication and get a reminder on this phone, also with no network.
- Tap Take or Snooze on the reminder itself.
- Take several doses at once, or log a missed one later.
- See how much is left and when to refill.
- Choose what the lock screen shows: only "Medication time", or the name.

BLOOD PRESSURE AND WEIGHT
- Log a reading in a few seconds and see it on a chart.
- Set a weight goal and follow the trend.

APPLE HEALTH
Import blood pressure, weight, sleep, workouts, steps, heart rate and blood oxygen. If you switch it on, the app also copies the blood pressure, weight and workouts you enter to Apple Health.

WORKOUTS AND FOOD
- Plans, sets, rest times and personal records.
- A food log with barcode scanning, calories and macros.
- Optional AI can fill in a meal from a photo or a short description. It is off until you turn it on.
- AI needs the limited free trial or your own key. Without an account, food search and barcode lookup do too.

PRIVATE BY DESIGN
- No ads, no tracking and no analytics services.
- With an account, records are encrypted on your device before they sync. Our server stores the encrypted copy and cannot read it. It can see which kinds of record you keep and when they sync.
- An account opens with a passkey, not a password. If you lose all your devices and your Emergency Kit, nobody can recover the account.
- Some features send data off your phone in a form others can read, such as AI, voice calls, Telegram, food search and medication name checks. The privacy policy lists each one.
- Export your records, or delete them, from Settings.

Med Tracker is a personal log. It is not a medical device and does not diagnose, treat, cure, or prevent any medical condition. It does not give medical advice. Consult a healthcare professional for medical advice, diagnosis, or treatment.
```

**Screenshots:** order and captions are in
[Store screenshots](ios-visual-testing.md#store-screenshots).

### Reviewer access

The app opens and works without an account, so the reviewer needs no sign-in.
Invite links are only for testing encrypted sync and account deletion. Accounts
are invite-only and unlock with a passkey bound to the account's own subdomain,
so there is no username/password to hand over: the reviewer gets **fresh, unused
invite links** and signs up with their own passkey. No shared account:

- A claim link is single-use: claiming it again returns
  `409 claim already used or expired`.
- A pre-claimed demo account would hold the owner's passkey, which the
  reviewer cannot use. Its Emergency Kit code is burned on first use, so a
  second device or a resubmission would be locked out.
- Device transfer needs an unlocked device to start it, and its slot lives
  10 minutes.

**Never** put a recovery code, the owner's account, or a claim URL in this
repo. Claim URLs go only into the private ASC review notes. The accounts start
empty; that is fine, and there is no demo-data seeding.

#### Mint the links (owner, just before submitting)

Run the operator command in the **real production container**, never a
throwaway container or a copy of the DB. Use Portainer's exec (Containers →
`medtracker-cloud` → Console, or the Docker exec API through Portainer), not
SSH:

```bash
./cloud admin invite      # run 4 times: 1 sacrificial + 3 for the reviewer
```

Each run prints `subdomain:`, `expires:` and `claim URL:`. The claim URL is
the invite landing link `https://<base>/i/<sub>#<token>` (bd med-ta2n.16): it
opens the installed app as a universal link, or the landing page, whose
"Continue in the browser" goes to the old claim form
`https://<sub>.<base>/#claim=<token>` (still valid, just no longer printed).
Note each link's subdomain and expiry somewhere private.

1. **Dry run, sacrificial link (#0):** this is release-build
   [phone check](#phone-checks) 3, which proves claim and deletion on prod
   without spending a reviewer link. If deleting in Settings fails:
   `echo <sub> | ./cloud admin delete <sub>`.
2. **Check the 3 reviewer links without spending them:** for each one,
   `POST https://<sub>.<base>/api/webauthn/register/begin` with
   `{"claim_token":"<token, the part after #>"}` returns `200`
   (the token is valid and unclaimed; begin does not consume it). `403` means
   expired or wrong; `409 already_claimed` means it was used.
3. Put the 3 links in the ASC notes (below) as **A** (sync), **B** (account
   deletion) and **C** (spare).

#### While it is in review

Claimed accounts do not expire. Only an **unclaimed** link does, after
`CLOUD_CLAIM_TTL` days (default 14). That is a default, not a review SLA:

- **Review delayed:** if the submission is still waiting a few days before
  the earliest `expires:`, run `./cloud admin reset-claim <sub>` for each
  unclaimed link. It prints a new URL with a fresh TTL and kills the old one,
  so update the ASC notes with the new URLs.
- **Resubmission:** run `./cloud admin list`. Keep A if it is claimed (the
  reviewer can sign in to it again). Reset-claim or re-mint any link that is
  unclaimed or close to expiry. Mint a new spare if C was used.

**Cleanup, after the review is final (not while it is open):** find the
reviewer subdomains in `./cloud admin list`. Remove a claimed one with
`echo <sub> | ./cloud admin delete <sub>` and an unclaimed one with
`./cloud admin revoke <sub>`. Keep A until the app is approved and no
resubmission is pending.

#### App Review Information

**Sign-in required: off.** Contact information: a name, `<PHONE>` and `<EMAIL>`
that you answer within a day, so a reviewer stuck on a link can get a new one.
Notes (fill in the links):

```text
No account or sign-in is needed: open the app and use it. Records stay on the
iPhone.

Without an account:
- On the first screen tap Skip (or pick what to track).
- Add a medication with a time, then record a dose from Today.
- Record a blood pressure reading (Vitals).
- Reminders: Settings > Reminders & notifications > Allow notifications, then
  "Send test notification". Reminders are local notifications, so they work
  offline.

The invite links are only for testing encrypted sync and account deletion.
Accounts use a passkey (no password); please have iCloud Keychain on. Paste a
link in Settings > Sync & backup, or open it on the iPhone, and follow the
screens. If an Emergency Kit is offered, save it or tap Done. Each link works
once.

1. Account deletion, link B: <LINK B>
   Once signed in: Settings > Your vault (top) > Delete account, type DELETE,
   confirm with the passkey. The app returns to use without an account.
2. Sync, link A: <LINK A>
3. Spare, link C: <LINK C>
To get back into account A after reinstalling: Settings > Sync & backup >
"Already have an account? Open it".
If a link fails, contact us at the details in Contact Information and we will
send a new one the same day.

Apple Health: Settings > Apple Health. The app imports blood pressure, weight,
sleep, workouts, steps, heart rate and blood oxygen. It reads only what is
already in Health, so add a blood pressure or weight sample there first if it
is empty. It writes to Health only if you switch on "Also write my entries":
blood pressure (with its pulse), weight and completed workouts that you add or
change on this iPhone, and past entries only if you choose. Health data is
never used for advertising.

Camera: food barcode scanning, meal photos, invite QR.
Backups and printing use the Files save picker and the print sheet.

AI and voice features are optional, off until turned on, and ask for consent
before any data is sent to an AI provider.

Med Tracker is a personal log, not a medical device, and does not give medical
advice.
```

## Downloads and printing (bd med-w6gx.11)

WKWebView ignores `<a download>` and `window.print()` on its own. The
`Downloads` class in [`ios/App/App.swift`](../ios/App/App.swift) saves every
download (blob:/data: links, `Content-Disposition: attachment`) to a temp file,
opens the Files export picker (`UIDocumentPickerViewController(forExporting:asCopy:)`,
bd med-o7zq.43: the page's own sheet offers Share, so Save goes straight to
Files), and deletes the file when the picker saves, is cancelled or is swiped away (a file left
by a killed app is swept at the next launch). A page script sends `window.print()`, and the offscreen-iframe print in
`web/cloud/js/print-doc.js`, to the iOS print sheet. No web code changes.

## Apple Health import (bd med-w6gx.6)

Import: Health → the page → the app's records, like a hand-entered reading
(with an account, the encrypted vault; without one, readable on the phone).
The opt-in write-back (epic med-8f4s, switch "Also write my entries", off by
default) copies BP entries (with the pulse noted, as a heart-rate sample),
weight entries and completed workout sessions added or changed on this iPhone
into Apple Health: plaintext out of the vault, disclosed as the
`health-write-back` privacy-manifest row. The shell side is bd med-8f4s.3 (bp,
weight), bd med-8f4s.8 (hr) and bd med-8f4s.10 (workout).

- **Native:** [`ios/App/Health.swift`](../ios/App/Health.swift) answers
  `health.authorize` and `health.query` (anchored queries, raw samples) over the
  `wgNative` bridge; `window.Health` on iOS is
  [`native/health.js`](../web/static/js/native/health.js).
  Every anchored reply for bp, weight, sleep and workout carries
  `deleted: [uuid…]` (bd med-w6gx.18.1): the `uuidString` of each of
  HealthKit's `deletedObjects` on that page — for bp the correlation's own
  uuid — unfiltered by source, `[]` when none; `samples`, `anchor`,
  `returned` (still added + deleted) and the sleep window are unchanged, and
  hr/spo2/steps replies have no key. An edit in Health is a delete plus a new
  uuid, so the page sees the old uuid in `deleted` and the new sample in
  `samples`. Checked by `HealthWriteBackTests` (weight, BP correlation and a
  sleep sample deleted after the anchor was kept).
- **Write-back (bd med-8f4s.3):** `health.authorize {types, write}` asks share
  access for systolic + diastolic (bp) and body mass (weight) in the read
  sheet; `health.writeAccess` reports a kind once every share type of it is
  `.sharingAuthorized`. `health.write` saves a weight sample, or a BP
  correlation with its two members, each carrying
  `HKMetadataKeySyncIdentifier` (the vault recordId; members `<id>/sys`,
  `<id>/dia`) and `HKMetadataKeySyncVersion` (the row's `clientTs`), so a
  rewrite with a higher version replaces it. `health.delete` deletes only this
  app's objects with those identifiers — an imported row's `*-hk-<uuid>` id
  matches nothing. The anchored bp/weight queries drop objects from this app
  that carry a sync identifier, so the write-back is never imported back; an
  unmarked same-bundle sample still imports. Checked by `HealthWriteBackTests`
  in the `qa` job; BP write-back runs in `qa` part `core` on the CI Simulator.
- **Pulse write-back (bd med-8f4s.8):** kind `hr` shares heart rate (asked in
  the same sheet when `write` names it). `health.write {type: "hr", id, version,
  at, bpm}` saves one heart-rate sample at `at`; the page sends the id already
  suffixed (`<bp recordId>/pulse`) and it is stored verbatim — the bp
  correlation's identities are not extended, hr has its own `health.delete`.
  `health.writeAccess` also answers `supported: ["bp","weight","hr"]` (a page
  treats an absent field as bp + weight, i.e. an older shell). The anchored
  `hr` query drops this app's sync-identified samples (SpO2 gets the same
  filter; nothing writes SpO2), so a written pulse never re-imports into the
  Vitals heart-rate card. A workout's imported average heart rate is
  `HKWorkout.statistics(for: heartRate)` — the workout's own associated
  samples, not a window query — so a pulse written inside a workout's time
  span leaves it unchanged; `HealthWriteBackTests` seeds a workout with
  `HKWorkoutBuilder` and checks that. What the QA does not execute: (a)
  `health.authorize` itself — the iOS 26.5 Simulator never presents a second
  authorization request in one launch, so the test asks one sheet directly
  (the share/read sets authorize would ask, plus workout share for the seed);
  the evidence is `shareTypes("hr") == [heartRate]` (authorize shares
  `write.flatMap(shareTypes)`) plus `writeAccess` granting `hr` after that
  sheet; (b) the page → bridge → HealthKit chain — the test calls
  `Health.handle` with the web's payloads, and the chain is an owner device
  check in the med-8f4s.8/.10 TestFlight batch: save a BP with pulse → Health
  shows one BP and one heart-rate entry by Med Tracker; clear the pulse → the
  heart-rate entry is gone; set it again → back; delete the reading → both gone.
- **Workout write-back (bd med-8f4s.10):** kind `workout` shares
  `HKObjectType.workoutType()` (asked in the same sheet when `write` names it;
  `writeAccess` reports and lists it in `supported`). `health.write {type:
  "workout", id, version, start, end, activity}` builds one workout with
  `HKWorkoutBuilder` from `start` to `end` (ms): activity 50 →
  `.traditionalStrengthTraining`, 3000 → `.other`, anything else rejects `bad
  write: activity`; no energy, distance, heart rate or title. The identity
  (`SyncIdentifier` = the session recordId, `SyncVersion` = version) goes on as
  builder metadata, and HealthKit's sync-id upsert replaces the earlier
  workout on a higher version — `HealthWriteBackTests` writes twice and finds
  exactly one. `health.delete` matches it like the other kinds. The anchored
  `workout` query drops this app's sync-identified workouts, so the mirrored
  session never re-imports as a Health workout row; an unmarked same-bundle
  workout (the QA's seed) still imports. Which sessions are written (completed
  only; open, pending or skipped never; the 4 h cap) is the page's rule
  (med-8f4s.5), not the shell's, so the QA does not cover it. What the QA does
  not execute, as for the pulse: `health.authorize` itself (one sheet asked
  directly; evidence `shareTypes("workout") == [workoutType]` plus
  `writeAccess` granting `workout`), and the page → bridge → HealthKit chain —
  an owner device check in the med-8f4s.8/.10 TestFlight batch: finish a
  session → Health shows one strength workout by Med Tracker over the
  session's span; edit or re-complete it → still one; delete it → gone; a
  Watch or other-app workout is not duplicated into the app.
- **Copy past entries (bd med-8f4s.14; web .11/.15, Android twin .13):**
  `health.writeAccess` answers `readableFrom: 0` before iOS 27 — HealthKit
  reads every sample there, so the page's Copy dedupe read is never bounded
  (the web offers Copy only when the field is present). iOS 27 lets the
  person grant only a recent history window per type (bd med-8f4s.18): the
  shell asks `HKHealthStore.earliestAuthorizedSampleDate(for:)` on every
  `writeAccess` call (the window can change in Settings > Health) over the
  write kinds' read types and reports the **latest** boundary in ms
  (`Health.readableFromMs`, the conservative cut: the wire carries one number
  and the web applies it to every kind). HealthKit evaluates the boundary
  against a sample's **end** date; full access or denied types have no entry,
  so an empty answer is 0. If the call throws the field is **omitted** (Copy
  dark, no guessed window; live writes, `granted`, `supported` unaffected).
  The call needs the iOS 27 SDK, so every `ios.yml` job (diagnostic, build
  and TestFlight archive, visual, qa) runs on the `xcode-27` runner image
  (release Xcode, image default; deployment target stays 18.0, the call sits
  behind `#available(iOS 27, *)`). `HealthWriteBackTests` checks the helper
  (`[:]` → 0, two types → the later date), the pure OS gate
  `Health.readableFrom(osMajor:earliest:)` (26 → 0 with no runtime for it in
  CI, 27 with the call throwing → omitted) and `readableFrom: 0` with full
  access on the image's iOS 27 runtime. A shell that reports it
  also takes the batch: `health.write {entries: [body, ...]}`, each body a
  single write's args (kinds may mix), answers an array with one result per
  entry in order — `true`, or that entry's own malformed-body refusal
  (`bad write: …`, `unknown type: …`; a non-object entry is
  `bad write: entry`). The shell simply loops `write()` per body (HealthKit
  has no call quota; the batch is for one web shape on both shells); a
  whole-call failure — `denied` (no share grant for an entry's kind, or no
  Health store) or a HealthKit store error — throws the whole call, as a
  single write does (entries before it may already be saved), and the page
  keeps every id. A
  body without `entries` behaves exactly as before. Replay rule (bd
  med-8f4s.14 R4, same contract as Android): `health.write` resolves `true`
  iff the store then holds this app's id at a version ≥ the one sent.
  Samples absorb an equal or lower `SyncVersion` silently (HealthKit keeps the
  higher version), but `HKWorkoutBuilder.finishWorkout` throws
  `com.apple.healthd.SQLite 1` for a lower-version workout. So any store error
  (never the shell's own refusals) is checked by `held(kind, id, version)`:
  one `HKSampleQuery` on the kind's primary object (bp correlation, body mass,
  heart rate, workout) with delete's own-source + sync-identifier predicate;
  true when its highest `SyncVersion` ≥ the one sent → the write resolves
  `true`, else the original error rethrows. No error domain or code is
  trusted. That read needs no read grant: a share-only app still reads back
  the samples it saved itself (Apple, "Authorizing access to health data").
  This is what makes a Copy from the user's second iPhone/iPad finish: the
  dedupe read hides this app's own writes (`ours()`), so the second device
  re-sends ids the first one wrote with the same stored `clientTs`, and the
  sync identifier dedupes them across devices. A newer version written by the
  other device but not yet visible here makes `held` false → the error
  throws, the page keeps the id and resends it next pass at the row's current
  `clientTs` (absorbed then): one retry, never a wrong `true`.
  `HealthWriteBackTests` replays weight, hr and workout at the equal and a
  lower version (BP too where the runtime grants BP share) and checks one
  object at the higher version; checks `held` on the workout at v1000/v2000
  (true), v2001 and a never-written id (false); and sends a 10-entry mixed
  batch, one with malformed entries and (BP share denied) one that throws
  `denied`. Device check:
  Copy past entries on a second device finishes and doubles nothing.
- **Steps, HR, SpO2 (bd med-0xad.2):** `steps` is one
  `HKStatisticsCollectionQuery` cumulative sum per local day (HealthKit dedupes
  overlapping sources); `hr` / `spo2` are anchored pages like `bp` (bpm, every
  sample incl. workout-rate; SpO2 as percent, 50-100 kept). A first scan's
  `from` rides in the returned anchor (`<ms>|<anchor>`), so later pages keep
  the same start-date floor.
- **Mapping:** [`web/domain/healthimport.js`](../web/domain/healthimport.js)
  writes the existing `bp` / `weight` record shapes plus optional
  `source: "apple_health"` and `source_id` (older clients ignore both). recordId =
  `bp-hk-<uuid>` / `weight-hk-<uuid>` from the HealthKit sample, written at the
  LWW floor (`putIfAbsent`, `clientTs: 0`), so re-imports and a second iPhone
  never duplicate, overwrite an edit or resurrect a delete.
- **Runner + Settings row:**
  [`web/cloud/js/health-import.js`](../web/cloud/js/health-import.js), loaded by
  `cloud-boot.js` only when `window.Health.isSupported()` (never on the web).
  Settings → *Apple Health* toggle asks for read access, then imports at unlock
  and on every return to the foreground (no background delivery in v1). Toggle,
  anchors and "last imported" are device-local (`localStorage`).
  An anchor is kept only after a page that returned something, so history
  hidden while access was denied is still read once it is granted; switching
  the toggle on again rescans from the start.
  A vault backup keeps the `-hk-` ids (`source_id`) and their tombstones, and
  the importer also recognises a reading by `source_id` (an older client's
  restore re-mints ids), so neither a restore nor a rescan duplicates or
  resurrects; deleting such a re-minted reading also tombstones its `-hk-` id
  ([`healthsource.js`](../web/domain/healthsource.js)). A derived weight stores
  no `weight_trend`, so every device writes the same body; `weight.js` reads a
  history that holds a Health row by recomputing the whole EMA in time order,
  and restore keeps Health rows trend-less, so the trend shown matches the
  trend after a restore. A history without Health rows
  reads exactly as stored.
- **Known residuals:** a client that predates this change sees Health weights
  without a trend and seeds a new entry's trend from the raw weight; it cannot
  be fixed from this side.
- **Deleted in Health** (bd med-w6gx.18.3; the shell side is med-w6gx.18.1):
  an anchored reply carries `deleted: [uuid…]` (HealthKit's
  `deletedObjects`). Every live row of such a sample — its `-hk-` id, or an
  older client's restore of it under a fresh id that keeps its `source_id` —
  is tombstoned at `now()` (a user-grade delete, never the floor) and synced
  like any delete. A reading entered in the app has neither and is never
  touched. A **BP edited in the app** stays at its `bp-hk-` id, so it goes
  with the Health deletion; a **weight edited in the app** is a new row
  without `source_id`, so it stays. An edit in Health is a delete plus an add
  there: the old reading goes, the new one is imported. Removals are pushed
  (a removal-only run flushes) but never counted as imported; the diagnostics
  line adds `deleted=N removed=M` and `skip.gone` (UUIDs with no live row
  here). A shell without the key changes nothing. The tombstone of a `-hk-`
  id owes Health nothing on write-back (it was never written there).
  A reading (or workout) older than 80 days when its deletion arrives is
  never removed (`skip.old`; one rule for both shells, against store
  retention — [android.md](android.md)); deleting an old reading in Health
  leaves it here. Sleep is bounded by its ~32-day seen window instead.
  Sleep residues: when this store's longer night is the stored row and
  another store holds a shorter copy that was never written, deleting the
  night here tombstones the day for good, so the other store can't re-import
  it; and identical copies in two stores (one wearable writing both) are
  removed everywhere when deleted in one.

### Sleep and workouts (bd med-w6gx.7)

Same toggle, same anchored queries. A build that switched the toggle on for BP
and weight only asks once, at the next open, for the new types.

- **Sleep** → the existing `sleep` record (Vitals), **one per sleep day**.
  `Health.swift` answers a sleep page with *every* sleep sample (all sources)
  from 48h before the page's earliest new sample to 48h after its latest, plus
  that window; `healthimport.js` groups them into nights per source (gaps ≤ 1h,
  *In Bed* ignored), keeps only nights whole inside the window, and maps
  Core/Deep/REM/Awake to light/deep/rem/awake minutes (`total_minutes` = asleep
  time). Overlapping samples of one night count each minute once, as the
  highest of deep > REM > core > awake > unspecified, so the minutes never
  exceed the night's span.
  - A **sleep day** runs 18:00–18:00 local by when a night *ends*: the night
    ending at 07:00 and a nap at 15:00 are that date's; it is the record's
    `day` (the wake day for a normal night). Local = the samples' own zone
    (HealthKit's `HKTimeZone`), else **UTC** — never the iPhone's zone.
  - recordId `sleep-hk-<day>` (`source_id` = the day). The record holds every
    night and nap of that day from **one source** — the one with the most
    asleep minutes — with `start_time`/`end_time` spanning them. Naps are
    therefore merged into the day's record rather than kept as sessions.
  - First written `putIfAbsent` at `clientTs: 0` like every other import
    (CLAUDE.md rule 12). A **later settled version with more asleep minutes
    replaces it** at `now()` (bd med-y1gh; a tie keeps the row); an edit
    (`user_modified`) always outranks it, and a deleted day stays deleted (its
    tombstone also rides in vault backups). Manual and Mi Band entries live under other ids.
- **Settling:** a sleep day is written only once its last sample ended **3h**
  ago (`SLEEP_SETTLE_MS`), so a night still being written is not frozen as a
  fragment. A night still settling when its samples were read leaves its
  start in `wg.health.sleepPending` (saved before the anchor moves past it);
  every later run first re-reads sleep by time window (`health.query {type:
  "sleep", from: start − 48h, to: now}`, no anchor), until nothing is left
  settling.
- **Diagnostics** (bd med-w6gx.30): every run posts one line per kind to the
  shell's diagnostics log (`diag.append`, "Copy diagnostics"), counts only —
  `[health] sleep returned=… samples=… values={0:1,…} nights=… written=…
  skip{inBed,unsettled,clipped,exists} anchor=moved|kept [error=Name]`
  (workouts add `overlap`).
  When sleep has never returned a sample but BP or weight have, the Settings
  row points at the Sleep switch in Health's per-app access.
- **Workouts** → the existing `miband` activity record (Workouts → History,
  labelled *Apple Health*): type name, start/end, duration, distance, active
  energy, average heart rate. recordId `miband-hk-<uuid>`, body `id` from the
  UUID. A Health workout **never** creates or edits a strength session, set,
  rotation or progression (docs/workout-depth.md) — it is a history row only.
- **Sleep: one source per sleep day, picked on read** (bd med-w6gx.31). A
  Health sleep day is always imported, even when a Mi Band night overlaps it,
  and a `.nxk` never deletes a Health day: both rows are stored. Every reader
  (`vitals.js` `readSleepLogs` → sleep list, daily fold, overview;
  `gamification.js`) goes through `healthsource.js` `visibleSleep`. It groups
  rows by sleep day (`sleepDayOf`, the importer's own boundary, applied to
  each row's end and `timezone_offset`; a value over 840 is a bot-era
  seconds-east offset), and a day holding both a Health day
  and Mi Band sessions shows one source: the one with more **asleep** minutes
  (Health: `total_minutes`, asleep-only already; Mi Band, summed over the
  day's sessions: light + deep + rem, else total − awake, else total). A tie
  goes to the Mi Band. The loser is hidden, never deleted, so arrival order
  doesn't matter, and a fuller later `.nxk` flips the day by itself.
- **Overlap rule (workouts):**
  - an entry already in the vault wins — a Mi Band ride, a manual entry, or
    one imported earlier from another Health source — and the Health copy
    that overlaps it in time is skipped;
  - among new overlapping Health workouts (Watch + a third-party app writing
    the same run), the longest wins, ties to the smaller UUID, so every iPhone
    picks the same one; Health sleep sources compete per sleep day, as above;
  - a Health *strength* workout (traditional / functional strength training)
    that overlaps an in-app workout session is skipped: the per-set log is the
    record of that visit. Other Health workouts during a session (a treadmill
    run) are kept;
  - a deleted Health workout stays deleted: a rescan does not bring it back.
- **Known residuals:** the workout rule is applied once, against what this
  iPhone has synced at that moment, and a skipped Health workout stays skipped
  after the entry that beat it is deleted, until the toggle is switched off
  and on (a rescan). The sleep pick is per whole day: a day's Mi Band and
  Health rows are never mixed, so a band nap the Health day lacks is hidden
  when Health wins (and vice versa). A night
  whose samples carry no time zone takes its sleep day in UTC; for a morning
  wake-up that is the local date nearly everywhere, but a zone-less and a
  zoned source can file one night on different days (and so show it twice)
  for wake-ups before ~05:00 east of UTC+10 or after ~10:00 west of UTC−8.
  If a device writes a sleep day while its Health copy is still incomplete
  (a tracker writing a partial session first, or Health sync lag beyond the
  3h settle), the fuller version replaces it when it arrives (bd med-y1gh);
  days stuck short before that fix are re-read once, 30 days back. Deleting the
  day does not re-import it — the tombstone keeps it deleted (the safe
  direction).
  A deleted Health workout leaves only a bodyless tombstone, so another
  source's copy of it (Strava writing the same run later, or a rescan that
  reads the copy on a different page) can still appear and needs deleting too;
  a workout deleted in Health (below) frees its span the same way.
  A sleep page reads every sleep sample from 48h before the page's earliest
  new sample to 48h after its latest, so a page of out-of-order backfill can
  read a long stretch of history at once (slow, not wrong).
- **Deleted in Health** (bd med-w6gx.18.3): a workout goes as a BP reading
  does (above). A sleep deletion names no dates, so it is a **trigger**: the
  runner re-reads the last 30 days + 48h by window (the trigger,
  `wg.health.sleepReconcile`, is saved before the anchor moves and kept until
  a re-read returns samples, so a failed or denied read retries next run)
  and passes the sleep days
  this device has seen (`wg.health.sleepSeen`, device-local: per day the
  fullest version — total minutes and start — its own reads found, trimmed to
  that window). It runs only once this session has pulled (the Mi Band guard
  reads the mirror); the trigger waits until then. A live, unedited
  `sleep-hk-<day>` row is tombstoned only when its day is seen here, the row
  still holds this device's version (another store's fuller night that
  replaced it still exists there: `skip.foreign`), the read
  holds no Health night for it, the read returned samples, and one of them
  starts before the row (the readable range reaches it). It is proof that the
  night *disappeared from this device's store*, never that it is absent: a
  second device whose Health never held the night (lagging iCloud Health, an
  Android phone) deletes nothing. Residuals:
  - **Shortened night:** a day whose Health version shrank but still has
    samples keeps its longer imported version (fuller wins; `skip.shorter`).
  - **Band-ledger ghost:** a day that also holds a Mi Band night keeps the
    Health day row (a tombstone would hide the band night too, and the band
    fold cannot replace a fuller Health row), so it stays visible as Health
    import (`skip.ledger`).
  - **Per-day permanence:** the tombstone keeps the whole day deleted, so
    deleting a phone-only partial night before the Watch synced also blocks
    that day's Watch version.
  - **Toggle-off gap:** switching the toggle off forgets the seen days, and
    switching it on rescans from no anchor: deletions made while it was off
    are never seen, for any kind.

### Device check — sleep and workouts (TestFlight)

1. Wear an Apple Watch for a night (or add a sleep sample in Health), record a
   Watch workout, and a strength workout during an in-app session.
2. Open the app (the Health sheet now also lists Sleep, Workouts, Heart Rate,
   Active Energy and distances) → allow → once 3h have passed since waking
   (reopen then), the night shows in Vitals on its wake day with its stages; the workout shows in Workouts → History as *Apple
   Health*; the strength workout during the session does not.
3. Kill/reopen and toggle off/on: no duplicates. Delete the imported workout,
   toggle off/on: it stays deleted.
4. A Mi Band ride already in the app at the same time as a Health ride: only
   the Mi Band one shows.
5. A web browser on the same account shows the same night and workout.
- **Signing:** an earlier automatic-signing run enabled the *HealthKit*
  capability on the App ID. Signing is now manual, so the App Store profile in
  `IOS_APPSTORE_PROFILE_BASE64` must be generated (or re-saved) after that, or
  the archive fails on the HealthKit entitlement. Upload validation demands `NSHealthUpdateUsageDescription` of any
  HealthKit app; `project.yml`'s string describes the opt-in write-back
  (bd med-8f4s.4).

### Device check (TestFlight)

1. Health app: add a blood-pressure reading and a weight.
2. App → Settings → Apple Health on → the Health sheet lists Blood Pressure
   (systolic, diastolic) and Weight → allow → both readings appear in BP and
   Weight once, at their Health time.
3. Kill and reopen, and background/foreground: no duplicates; a new Health
   reading appears after returning to the app.
4. Edit one imported reading and delete another in the app, then toggle off/on:
   the edit stays, the deleted one does not come back.
5. iPhone Settings → Health → Data Access & Devices → Med Tracker → turn all
   off → add a Health reading → reopen: nothing new, no error; the row says
   where to check access if nothing was ever imported.
6. A web browser on the same account: the imported readings show there too.

## The shell (bd med-w6gx.3)

One WKWebView on the account origin `https://<sub>.<base>/`, exactly like the
PWA — no bundled web code ([`ios/App/Shell.swift`](../ios/App/Shell.swift),
UI in [`ios/App/App.swift`](../ios/App/App.swift)). Nothing outside `ios/`
changes for it.

- **First launch = local mode** (bd med-ta2n.17, onboarding v3): there is no
  native first run. With no account the shell is in local mode (`Shell.init` /
  `applySettings`: no host means local, persisted as `wgLocalMode`, whatever
  the Settings toggle says) and the bundled app shows the web W1 picker
  (`WGFirstRun`); an invite comes in through the web — W1's "Have an invite?"
  (F1: paste, or scan with `window.Barcode` in the WKWebView; VisionKit is
  gone), a captured invite link (below), or Settings. The account is opened
  only by the web's `local.leave {url}` / `account.leave {url}`.
  [`AccountURL.swift`](../ios/App/AccountURL.swift) accepts only `https` hosts
  exactly one label under `CLOUD_BASE_DOMAIN`; CI runs its check
  (`ios/Tests/main.swift`). The app stores the account **host** only, never
  the claim fragment, and opens `https://<host>/` on every later launch.
  The native screens (lock, load error) follow UI kit v2.1
  (`docs/design/claude-design/ui_kits/app-v2/screens-native.html`) through
  the token mirror in [`Wg.swift`](../ios/App/Wg.swift): palette, the bundled
  OFL fonts in `ios/App/Fonts` (Space Grotesk, JetBrains Mono; `UIAppFonts`),
  the primary/raised/ghost button styles and an `AccentColor` asset set to
  sun (bd med-ckm5.13).
- **Navigation:** the account host and the base domain load in the app; every
  other link (and `mailto:`/`tel:`) opens in Safari or its own app. A
  back/forward navigation to a page outside the current mode or account (a
  late `history.back()` after a mode or account switch) is cancelled, never
  opened in Safari (bd med-o7zq.47).
- **Offline:** a cold start offline is answered by the Service Worker; a native
  load-error screen (N4, bd med-ckm5.15: "Can't reach your account" with Try
  again / Switch account; a bare 404 "We can't find this account" with Use
  another invite / Try again; local mode "Can't open Med Tracker" with Try
  again only — the invite entry is that bundled page; each with Copy diagnostics and a mono status line) appears
  when the host answers an HTTP error, or local mode's bundle fails. A failed
  account load (no page of the account showing) retries quietly under the
  launch mark instead (bd med-si05, twin of Android med-wcpg): after 0.5 /
  1.5 / 3 s, then N4 with the last error on a cold host; a warm host (a page
  of it finished here: `wgAccountShown:<host>`, removed only when the
  account is dropped — X-Account-Gone, account.leave `{then: "local",
  forget: true}` — and kept on a plain Switch account) retries every 10 s
  and never shows N4, with "Opening…" under the mark after 10 s and ghost
  Switch account + Copy diagnostics after 30 s. A committed account page
  ends the cycle (a commit that then fails drops the cover), Try again
  starts a fresh one, a WebContent crash cancels it; diag lines `shell load retry <n>` and `shell
  load retry gave up`. Debug `-wgQAFailLoads <n>` (qa.test base) fails the
  first n account loads (FlowQALoadRetryTests). Try again keeps an invite link's `#claim=` fragment (in memory
  only). A 404 carrying the server's `X-Account-Gone: 1` marker (an unknown
  account subdomain — mistyped, deleted or expired) instead forgets the host
  (no way back: `wgLeaveHost` removed) and lands in local mode on
  `wgapp://local/?invite=1`, where the web opens "Have an invite?"
  (`AccountURL.accountGone`, bd med-w6gx.22; med-ta2n.17).
- **Switch account** (`Shell.forget()`): iOS Settings → Med Tracker → *Switch
  account*, then return to the app; also on the load-error screen (*Switch
  account*, *Use another invite*). It lands in local mode on home`?invite=1`
  ("Have an invite?") — every exit that used to show the native first run
  does (contract med-ta2n.7 §7). It drops the move stash: from local mode a
  stale snapshot would bring deleted rows back into the next account
  (med-ta2n.17). Website data is per origin and is kept, so switching back
  still finds offline data and warm unlock.
- **Use another invite** (bd med-w6gx.21, moved to the web by med-ckm5.2 /
  med-ckm5.15 N5): the ceremony pages (`/unlock`, `/claim`, `/recover`) render
  their own `.wg-exitbar` at the top inside the native shells; "Not your
  account?" opens an in-page confirm and calls bridge op `account.leave` (no
  args), which does Switch account (local mode, "Have an invite?"). The shell
  draws no bar of its own. Copy
  diagnostics stays on the Home Screen quick action and the load-error screen.
- **Use this iPhone without an account** (bd med-o7zq.30, moved by
  med-o7zq.32, then med-y7b4.2): the Settings home, slot ② under the vault
  card, shows the row inside the iOS app only, while signed in
  (account origin, `CloudVault.leaveAccount` present, platform `ios`). The
  account's own first-run (`WGFirstRun` welcome) offers only *Get started* /
  *Skip all* on every platform. After a `safeConfirm` the row calls
  `CloudVault.leaveAccount({ then: 'local' })` → bridge op `account.leave`
  with args `{then: "local"}` (account origin only), which forgets the account
  host and opens local mode directly (`forget(thenLocal: true)`, bd
  med-o7zq.34), remembering it in `wgLeaveHost` for the pickup's Cancel
  (`leave.clear {back}`). Local mode shows whatever
  the local origin already holds from an earlier device-only period, or starts
  empty with its own first-run. Nothing is erased (account on the server, the
  account origin's website data on the phone). A shell built before .34 has
  the op but ignores the args, so it lands on its native first run;
  a shell without the op answers `unsupported` and the page points at iOS
  Settings → *Switch account*. When the shell lists `leave.stash` in
  `shell.ops` (bd med-o7zq.36), the page first hands it
  `CloudVault.exportAll({ includeSecrets: true })` so a copy of the records
  comes along into local mode; if the export or the stash fails, a second
  confirm offers to continue without them (Cancel stays in the account). An
  older shell without the op leaves as before and local mode starts empty — a
  backup file brings the records.
- **After account deletion** (bd med-o7zq.33): once the server delete and the
  local wipe finish, the iOS app calls `leaveAccount()` with no args and lands
  in local mode on "Have an invite?" instead of the base-domain page (which
  has no way back into the app). If the op is missing it falls back to that redirect.
- **Chrome:** the page sits inside the safe area; the status-bar and
  home-indicator bands take the page's own background colour at its top and
  bottom edge (a page script reports it), the status bar is light, and the page
  does not rubber-band past its edges.
- **Invite links** (bd med-ta2n.11, phase 2 med-ta2n.17; contract in `bd show med-ta2n.7`
  design §§1–7): the entitlement `applinks:$(WG_BASE_DOMAIN)` (base only; the
  server's AASA lists `/i/*`, med-ta2n.9) makes the landing
  `https://<base>/i/<sub>#<token>` open the app, and `CFBundleURLTypes`
  registers `medtracker://i/<sub>#<token>` (the landing page's "Open in the
  app"). `RootView.onOpenURL` → `Shell.capture`: `AccountURL.parseInvite`
  turns either form (or an old claim link) into the claim URL
  `https://<sub>.<base>/#claim=<token>` and stores the **pending slot**
  `{url, receivedAt}` (`InviteSlot`, UserDefaults `wgPendingInvite`; newest
  wins, never expired by the shell). A capture never opens anything by itself
  (any page can fire the scheme): with a page loaded (local or account mode)
  the shell loads that mode's home with `?invite=1` (deferred
  under the lock); on a cold start nothing more — the booting page reads the
  slot. `parseInvite` checks the raw (not percent-decoded) path and fragment:
  sub `^[a-z0-9-]+$` after lowercasing, token `^[0-9a-f]+$` (the server's hex
  claim token), no port, userinfo or query; the vectors in
  `ios/Tests/main.swift` are the shared list for Android.
  Bridge ops (both modes): `invite.pending` → `{url, receivedAt}` or `null`;
  `invite.clear` → `true`; `local.reset` clears the slot too.
  `local.leave {url}` / `account.leave {url}` validate the URL with
  `AccountURL.parse` (fragment kept, `&kit=1` included; error `invalid url`
  with no change), then store the host, leave local mode, clear `wgLeaveHost`,
  the leave stash and the slot, and reopen on the URL (`then` is ignored).
  `local.leave {url}` keeps the move stash for the new account;
  `account.leave {url}` drops it. A present `url` that is `null`, empty or not a string is "invalid url" (contract A3).
  Without the key: `local.leave` (no web caller since med-ta2n.5 deleted
  Settings → Backup → Move to a cloud account; the P3 sheets always pass a url)
  replies true and reopens local home`?invite=1` —
  still local, nothing else changes, the stash waits; `account.leave` with no
  args is Switch account (local mode, home`?invite=1`, `wgLeaveHost`
  removed), `{then: "local"}` is unchanged (local home, `wgLeaveHost` set),
  and `{then: "local", forget: true}` (bd med-r1j2.18, /unlock AD10 "Back to
  local mode") lands on plain local home with `wgLeaveHost` removed: no
  "Have an invite?" sheet, no way back (`LocalOrigin.leave`; `forget` alone is
  the no-arg leave). The shell advertises it with the non-callable
  `shell.ops` marker `account.leave.forget` (account mode; Android twin
  med-r1j2.19, same shape); a shell before it ignores `forget`. The web
  switch is pending (bd med-r1j2.17): it will send `forget` only when the
  marker is listed; until then /unlock (`unlock.js`) sends the bare
  `account.leave`, i.e. home`?invite=1`.
  Older shells ignore `url` and land on their first run; the web probes
  `shell.ops` for `invite.pending`.
- **Add-device hand-off** (bd med-r1j2.7, web med-r1j2.4, Android twin
  med-r1j2.8): `https://<base>/d/<sub>#<slot>.<TK>` (a universal link once the
  AASA lists `/d/*`, i.e. with `HANDOFF_APP_LINKS=1`) and
  `medtracker://d/<sub>#<slot>.<TK>` take the invite path above:
  `parseInvite` maps them to `https://<sub>.<base>/claim#<slot>.<TK>` (code
  `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`, no query) into the same slot; the page
  offers the join. `local.leave {url, erase: true}` with a `/claim` URL also
  drops the move stash (no merge) and remembers the erase for that host
  (`JoinErase`, UserDefaults `wgJoinErase` `{host, at}`); it expires after 10
  minutes (the code's TTL) and is dropped on entering local mode, on opening
  any account and once used. `local.erase` (listed in both modes, because the
  local page probes it before offering the erase) acts only on
  `{enrolled: true}` (cloud-boot.js, the boot right after this tab's claim
  enrolled); `{}` (the #1336 page sent it on every unlocked boot) and any
  call outside account mode with `JoinErase` naming the open host answer
  `true` and touch nothing. `JoinErase` naming the open host with its time run
  out (or the clock set back before it) also touches nothing, but answers
  `"erase expired"` and stays held: an erase asked for and not done is never
  answered as done (bd med-4kmt.26). The wipe clears `wgapp://local`'s IndexedDB,
  localStorage and Cache Storage from a throwaway web view on that origin
  (`Shell.eraseLocalOrigin`; `fetchDataRecords` lists no custom-scheme
  origin) and leaves the localStorage marker `wg-shell-session-wipe`, which
  `Shell.sessionWipeJS` turns into a `sessionStorage.clear()` in the shell's
  own view at the next local document's start (sessionStorage is per view).
  The intent (host + stamp) is re-checked once the throwaway view has loaded,
  right before deleting: a switch to local mode or another account, a newer
  intent or the TTL running out cancels it. Before the native effects it is
  checked again, without the TTL (`JoinErase.settle`): the records are gone by then;
  every page load and `wgapp` navigation while it runs waits until it ends. Only a
  verified wipe (nothing left, one retry) spends the intent and runs the
  local.reset effects (`local.state` none already before the wipe; host mirror, `wgLeaveHost`, move/leave stashes, local
  reminders; a leave stash this account's page wrote since it was opened stays, it
  belongs to the next local records); anything left answers `"erase failed"`, the intent stays, its 10
  minutes counted again from the failure if it was still due then, and
  the page offers Try again (also when no answer comes within 60 s; a call
  while a wipe still runs answers `"busy"`, never `true`). The diag log notes `wiped`, what was left,
  `cancelled` or `expired`; never the host.
- **Storage:** the same page script calls `navigator.storage.persist()` — the
  spike saw `persisted: false`, so WebKit may evict website data under storage
  pressure; the vault re-syncs from the server, unsynced offline writes are
  what eviction would lose.
- **No install prompts:** the web app's "Add to Home Screen" steps do not show
  inside the app (bridge below).

### Keyboard and focus zoom (bd med-pe9g)

The web view ignores the keyboard safe area (`.ignoresSafeArea(.keyboard)` in
`App.swift`), so it keeps its full frame and WebKit handles the keyboard as in
Mobile Safari: the visual viewport shrinks and pans, the layout viewport does
not. The page's one keyboard dock (`web/static/js/components/wg-sheet.js`,
[frontend.md → Sheets](frontend.md)) follows the visual viewport, and the same
code path serves Safari and the app.

That dock only works at page scale 1. iOS WebKit zooms the page in when a
field under 16px takes focus and keeps the zoom after the keyboard closes;
the food search (`.wg-input--text`, 14px) zoomed to 16/14 ≈ 1.14. TestFlight
178 showed the result: the sheet was 366pt wide on screen against its 320px
cap. With the dock off and the sheet at the bottom of the full-height layout
viewport, the header sat above the top of the screen with the keyboard closed,
the list ran under the keyboard with the header panned away, and an emptied
search left the sheet entirely below the visible area. `noFocusZoom()` adds
`maximum-scale=1` to the viewport on iOS only, which stops the focus zoom.

The shell does not set `ignoresViewportScaleLimits` (med-r6sh). With it on
(PR #1115 to build 351) the app pinch-zoomed as in Safari, but the page was
scalable again and a double-tap on a card (Settings → Sync & backup)
zoomed it, `touch-action: manipulation` on `html, body` (PR #1177)
notwithstanding. Honouring the cap makes the scroll view's minimum and maximum
zoom equal, and WebKit turns double-tap gestures off for a page it cannot scale.
The cost: no pinch-zoom in the app. Mobile Safari still ignores the cap for
gestures, so pinch works there.

The visual viewport can also be too tall by the height of the keyboard's
accessory bar (up / down / ✓), which puts a sheet's footer button behind the bar
(med-ip52). While the keyboard opens, UIKit sometimes posts one more
`keyboardWillShow` whose end frame leaves the bar out, although the bar is on
screen. WebKit sizes the viewport from the last such frame and keeps it. The
page cannot detect this, so once the height settles the dock changes the focused
field's `inputmode` and puts it back. WebKit reloads the input views, and
UIKit posts the full frame.

jsdom cannot show any of this. It has no zoom, no keyboard and no visual
viewport. The tests pin the viewport cap and the dock's arithmetic
(`modals.header-actions.test.js`); only a device proves the layout.

#### Device check (TestFlight, and Mobile Safari)

1. Food → Add (Log food). Tap the search field. The page must not zoom. The
   sheet stays full width, with its corners and side edges where they were
   before the tap.
2. Type `Bana` with the keyboard up. The eyebrow, the Log food title, the Now
   chip, the X and the search field all stay visible. Only the result list
   scrolls, and the last row ends at the keyboard's accessory bar, not under it.
3. Clear the search with the keyboard still up. The sheet stays visible above
   the keyboard and the Food page behind it does not show through.
4. Tap ✓ to close the keyboard. The sheet drops back to the bottom of the
   screen with its header fully visible.
5. Repeat step 1 with a 15px field, for example a Settings
   number field. It must not zoom either.
6. App: double-tap Settings → Sync & backup, and any other card. The
   page must not zoom. Pinch does not zoom in the app either (Mobile Safari
   still pinch-zooms).

### The native bridge (bd med-w6gx.4)

The shell registers a `wgNative` `WKScriptMessageHandlerWithReply`; its presence
makes `web/static/js/native/index.js` pick the `ios` platform, so
`window.LocalNotifications` / `window.Health` report supported (they report
unsupported on the web). `__native.call(op, args)` posts `{op, args}` and
resolves with the Swift reply; only the account host's main frame is answered.
Ops: `ping` → `"pong"`; `notifications.*` (below); HealthKit ops come with med-w6gx.6.
Details: [docs/frontend.md → Device-Capability Abstractions](frontend.md#device-capability-abstractions).

### Passkey diagnostics log (bd med-w6gx.24)

Twin of Android's [passkey diagnostics log](android.md#passkey-diagnostics-log-bd-med-nt9p22):
[`web/cloud/js/passkey-diag.js`](../web/cloud/js/passkey-diag.js) posts the
same `diag.append {entry}` per server ceremony step and per
`navigator.credentials` call to the `wgNative` handler (both modes, no reply
awaited; same never-logged list). The iOS ceremony itself is unchanged — only
the Android shell's discoverable get, retries and busy screen differ.
[`Diag.swift`](../ios/App/Diag.swift) timestamps each entry, redacts it at
write time (base → `<base>`, account label → `<sub-xxxxxx>`) and keeps the
last 200 lines in `UserDefaults` (`wgDiagLog`), so the log survives reloads and
Switch account; the shell adds its own lines for a failed first load (HTTP
status, or the NSError domain + code). `Tests/main.swift` checks the redaction
and the cap.

**Copying it:** long-press the Home Screen icon → **Copy diagnostics**, or
**Copy diagnostics** on the load-error screen. The pasteboard
gets a header (app version + build, iOS version, device model, mode with the
redacted account host) followed by the log; paste it into the bead.

**`diag.read`** (both modes, no args, bd med-vjxz.3, Android twin med-vjxz.2):
replies the same text minus the mode/account line, the stored log verbatim
(redaction stays in `Diag.append`), for Send feedback's *Attach the app log*
(`web/cloud/js/feedback-ui.js`). `Tests/main.swift` checks the `shell.ops`
listing only (it does not reach `Shell`); no automated check calls the op on
iOS. Evidence, not a gate: the iOS local visual scene
`settings-local-feedback-sheet` (`visual_scenes` dispatch, report
`<scene>.json`) shows the *Attach the app log* checkbox when `shell.ops` lists it.

### Reminders as local notifications (bd med-w6gx.5)

WKWebView has no Web Push. Whenever the web app computes the reminder horizon
([architecture.md §5](architecture.md#5-reminders)) — every unlock, every return
to the app (the page stays alive across app switches), every
reminder-affecting edit, every inbox drain — `recomputeAndPush`
(`web/cloud/js/reminders.js`) also hands it to `window.LocalNotifications`,
which `ios/App/Notifications.swift` schedules with `UNUserNotificationCenter`.
The page sends the whole list each time; the shell applies only the
difference (see *Replacing the list* below). iOS keeps at most 64 pending: the earliest 63 reminders plus an
"Open the app to keep reminders running" notice a minute after the last, the
device-side twin of the relay's dry-queue warning. No server change, no APNs;
it works offline. The relay upload is unchanged (Telegram, other devices);
Telegram-only delivery schedules nothing on the phone, and the app never makes
a Web Push subscription.

- **Replacing the list** (bd med-lc8d): 64 adds take about 2 s, and on the
  Simulator iOS sometimes loses a reminder whose time comes while requests are
  being added. So a pending request whose instant and content the new list still
  has stays untouched (matched by content, never by identifier: an older
  build's requests count too), only the others are removed and only new rows
  added. A row that fell due since the page built the list and neither showed
  nor was tapped or pressed rings about 1.5 s after the last add. If the
  phone's clock was set by hand (or the phone restarted), every request is made
  anew, because a request counts seconds. Flow QA part **reminders-replace**.
- **Permission:** Settings → Notifications → Enable asks iOS (once); Disable
  points to iOS Settings, since an app cannot revoke its own permission.
  Send test posts a local notification a second later.
- **Tap** (bd med-w6gx.20): opens the reminder's `url`, the same
  `reminderDeeplink` a Web Push carries — a dose's take sheet
  (`/?action=medication_confirm&ids=…&scheduled=…`), else its section
  (`/?tab=<section>`). `ReminderPath.swift` allowlists it like `sw.js`
  `reminderOpenUrl` (root, keys tab/action/ids/scheduled, no fragment; else
  `/?tab=today`); a reminder without a url (older page or build) maps its
  `section`. The open app gets `history.replaceState` + `handleDeepLinks()`,
  a cold start loads the path. A page without the router (e.g. `/unlock`)
  is left untouched and the path loads instead (bd med-w6gx.27, the Android
  #1273 contract).
- **Not in v1:** Confirm/Snooze buttons on the notification; a cold start onto
  a locked vault lands on Today after unlock (`/unlock` drops the query).

### Native push (APNs) (bd med-erq1.4)

The relay's content-free wakes (`inbox-wake`, `dry-queue`, `transfer_claimed`;
`internal/cloudserver/nativepush.go`) reach the shell over APNs, twin of
Android's FCM (med-erq1.5, [android.md](android.md#native-push-fcm-bd-med-erq15);
[`Push.swift`](../ios/App/Push.swift)). Reminders stay local notifications (above).

- **Entitlement:** `aps-environment` is not in `project.yml`. The TestFlight
  archive step adds the App Store profile's own value when the profile
  carries Push (owner bead med-erq1.7: Push capability on the App ID, then a
  regenerated `IOS_APPSTORE_PROFILE_BASE64`); without it the archive still
  signs, registration fails (Diag `shell push register failed`) and
  `push.token` answers null. `UIBackgroundModes: remote-notification` is left
  out until then (bd med-w6gx.40): med-erq1.7 puts it back in
  `ios/project.yml`, drops its check in `ios.yml`, and adds `native-push` to
  the Device ID row of the privacy label (already linked). Without it a background push still shows its alert,
  but a live page gets no background wake.
- **`push.token {}`** (account mode only; local mode answers `unsupported`)
  → `{platform: "ios", token}` (hex), or null without the notification grant
  or before APNs answered. Each call (and each return to the app with the grant)
  asks iOS to register; the token arriving, first or changed, fires the page's
  `token` event, so the page registers it. Diag logs a 4-byte SHA-256
  fingerprint, never the token.
- **Page event** `wg:native-push {kind}` on `document`, cancelable, on the
  account's page. A wake counts as taken only when the page cancelled it:
  `NativePush.onWake`'s listener returned true for that kind (cloud-boot.js
  installs them after unlock), the receipt like the SW's ack port. In front,
  `willPresent` shows the alert only when no listener took it (the SW's rule);
  the page has 5 s to answer. In the background the system already showed
  the server's fixed alert; `content-available` also hands a live page the
  wake, with a 10 s grace before completing. Tap: the kind's `Push.paths`
  entry — `transfer_claimed` (the add-device claim, bd med-r1j2.16; no page
  takes it, so it always shows) opens `/?tab=settings&page=add-device` —
  else Today, like a reminder without a url. The shell reads `kind` only.
- **Check:** `Tests/main.swift` (op gates, the event script, token encoding);
  a real delivery is an owner device check after med-erq1.7: a Telegram
  message to the bot with the app in the background shows "Open the app to
  record what you sent" within seconds, and the record appears on open.

### Device check (TestFlight)

1. Fresh install → local mode, the web W1 picker → *Have an invite?* → paste
   a claim link from `cloud admin invite` (test account) → *Sign in with Face
   ID* → claim with Face ID → unlocked app.
2. Kill and reopen → back on the account, warm unlock without a prompt.
3. Airplane mode, kill, reopen → the app renders from the Service Worker.
4. Tap an external link (e.g. a Telegram link) → Safari opens; the app stays put.
5. No white bands at the top/bottom or when dragging past the page edge; the
   header does not scroll behind the status bar or an open sheet.
6. Settings → Med Tracker → Switch account on → back in the app: local mode,
   "Have an invite?". Scan the Emergency Kit QR → the same account opens.
   **Use another invite** (med-w6gx.21), no reinstall in any of these:
   a. Fresh install → paste an already-claimed invite → the "already claimed"
      page shows "Not your account? Use another invite" under it → tap →
      confirm → local mode, "Have an invite?" → scan a valid invite QR → claims.
   b. Same with an expired or garbage `#claim=` token.
   c. Kill and relaunch while stuck on `/unlock` → the bar is still there.
   d. Local mode: Settings → Sync & backup → Paste a bad invite → the F1
      sheet's error, nothing leaves → local data intact.
   e. A returning user at `/unlock` ignores the bar and unlocks as before.
7. Claiming in the app goes from the Emergency Kit (and Telegram, when
   offered) straight into the app: no "Add to your Home Screen" step.
8. Settings → Notifications → Enable → iOS asks → Allow; Send test → a
   notification arrives within seconds, also with the app open.
9. Add a med due in ~3 minutes, kill the app, airplane mode → the reminder
   fires; tapping it opens the take sheet for that dose.
10. Edit that med's time → only the new time fires (the old pending
    notification is removed).

## Local mode: the bundled app on `wgapp://local/` (bd med-o7zq.4)

Local mode (epic `med-o7zq`) runs the web app with no account: the shell's one
web view loads the copy bundled in the app from its own origin, so its
IndexedDB never mixes with an account's. Cloud mode is unchanged. The web side
(`local-boot.js`, `local-policy.js`) is shared with the Android app's local
mode, gated on the bridge platform being `ios` or `android`
([docs/android.md](android.md), bd med-nt9p.32).

- **Bundle:** [`ios/bundle-web.sh`](../ios/bundle-web.sh) runs in `ios.yml`
  before `xcodegen generate` and copies `web/static`, `web/cloud` and
  `web/domain` from the checked-out revision into `ios/LocalApp/` (git-ignored;
  test suites and Go files left out). It writes `index.html` from
  `web/static/index.html` with the `?v=` fingerprints set to `ios-<run number>`
  and, after `<head>`, only what the local entry needs of `injectCloudBoot`
  (`internal/cloudserver/router.go`): the `medtracker-build-id` meta, the
  public operator and AI provider names when set
  ([environment.md](environment.md#changing-the-trial-ai-provider)), and a
  classic `<script src="/js/local-boot.js">` (the local entry, bd med-o7zq.2;
  `web/cloud/js/local-boot.js`, which must run before every web/static script,
  as `cloud-boot.js` does). No food-DB URL, no trial flags, no
  `update-check.js`, no Service Worker. `android.yml` reuses the same script
  for the APK (bd med-nt9p.32.2) via `WG_BUNDLE_OUT` / `WG_BUNDLE_PREFIX`,
  both unset here ([android.md → Local mode](android.md#local-mode-the-bundled-app-bd-med-nt9p322)).
- **Serving:** [`LocalApp.swift`](../ios/App/LocalApp.swift), a
  `WKURLSchemeHandler` for `wgapp`, routes like an account host: `/` → the
  local `index.html`, `/static/*` → `web/static`, `/domain/*` → `web/domain`
  (so `apishim.js`'s `../../domain/` imports resolve), everything else →
  `web/cloud` (`/js/*`, `/css/*`, `/vendor/*`). Routing, MIME types and the
  rest are in [`LocalOrigin.swift`](../ios/App/LocalOrigin.swift), checked by
  `ios/Tests/main.swift` in CI.
- **CSP:** every response carries cmd/cloud's policy with `connect-src 'self'`
  plus `https://<host>` and `wss://<host>` for each host the page registered —
  never a wildcard (both schemes per host, like `router.go` lists
  `wss://api.elevenlabs.io`: WebKit's CSP3 https→wss matching is not relied on). The header is sent before the page can read its own
  settings, so the shell keeps a native mirror: the page
  (`web/cloud/js/local-policy.js` `registerLocalEgress`) calls the bridge op
  `setEgressHosts` with `{hosts: [...]}` (same rules as `PUT
  /api/egress-hosts`: at most 8 bare lowercase DNS names; an invalid list is
  rejected whole and the stored one kept) at boot and after each Settings →
  AI & integrations save. The reply is `{changed}`; a change applies on the
  next document load, so the page reloads when it is `true` (once: the next
  load's list matches). `api.elevenlabs.io` (always allowed in
  cloud) is in the list only while the anonymous trial is on (voice calls,
  below).
- **Egress and side effects** (bd med-o7zq.3, `web/cloud/js/local-policy.js`):
  nothing leaves the phone except calls to the providers the user added with
  their own key. Reminders are computed on the device and go to the iOS
  scheduler only, on every write, open and return to the front (no relay upload, no Telegram re-fire calls; the lock-screen
  text is generic unless Settings → Reminders & notifications → Lock-screen text
  says Detailed); RxNav lookups are off (`rxnorm: null`); the account trial
  and the operator food DB are off because the bundle carries no trial /
  food-DB meta. The **anonymous trial** (bd med-o7zq.16) is the one opt-in
  exception: Settings → AI & integrations → "Try the AI, food database and
  voice calls without your own keys" is the `anon` trial consent; while it is
  on (and the shell supports App Attest) `registerLocalEgress` adds the base
  domain and `api.elevenlabs.io` to `setEgressHosts`, installs
  `web/cloud/js/local-trial.js` as aiclient's trial transport, which signs
  each request with `attest.assert`, and swaps `window.CloudVoiceLLM` for a
  responder that mints each voice call through it (bd med-o7zq.23;
  [cloud-mode.md → Anonymous trial](cloud-mode.md)); `<html>` then carries
  `wg-local-trial`, which shows the call trigger. Off, neither host is in the
  CSP and the call bar says to turn the trial on. A yes given to an older
  consent text is off too (same host list), but the next AI use, food lookup or
  call tap opens the consent sheet once (bd med-w6gx.50): Allow stores the yes,
  registers the hosts and reloads, and the user repeats the action; closing it
  any other way stores a no.
  **Microphone:** a call uses WebKit's default per-origin capture prompt on
  `wgapp://local` (`NSMicrophoneUsageDescription` is in `project.yml`); there
  is no `WKUIDelegate` media-capture handler. If TestFlight shows WebKit
  refusing capture on the custom scheme, add
  `webView(_:requestMediaCapturePermissionFor:initiatedByFrame:type:decisionHandler:)`
  in `Shell.swift`, granting only the local origin's main frame `.microphone`.
  **Face ID lock:** no voice-specific plumbing — a call cannot start while
  locked (`attest.assert` is refused like every bridge op), and a lock
  mid-call behaves as backgrounding does in the cloud shell.
  `local-boot.js` puts `wg-local-vault` on `<html>`, and `styles.css` hides
  `.wg-cloud-only` (Mi Band import, voice, plan/gym sharing, restore and sync
  reset) and shows `.wg-local-only`. Telegram, feedback, devices and the
  update check are never loaded. `push.js` and `mcp-responder.js` are loaded
  (apishim and reminders.js import them statically) but never started or
  called: `LOCAL_EFFECTS` replaces the push effects, `relay: false` skips the
  schedule upload, and no relay socket is opened. Privacy rows:
  `local-*` in `web/cloud/js/privacy-manifest.js`.
- **`local.state {set?}`** (bd med-4kmt.6,
  [`LocalState.swift`](../ios/App/LocalState.swift), twin of Android's; the
  page's side is
  [cloud-mode.md → the lost-database check](cloud-mode.md#local-mode--the-lost-database-check-bd-med-4kmt2)):
  does the local origin hold records? Replies `{state}` with `none`,
  `has-data` or `lost`; nothing stored = `none`. With `set` (one of the three)
  it stores the value first; anything else is error `invalid state` and
  stores nothing, a write that fails is error `write failed` and the old value
  stays, a file that is there but can't be read is error `read failed`. The
  state it already has is not written again. The value is one file,
  `Application Support/local-state`: outside `Library/WebKit`, which WebKit
  may empty, and excluded from the phone's backup, so a restored phone starts
  at `none` (known limit: also one restored from a backup made after a loss).
  Written as a temp file with the backup flag on it, `F_FULLFSYNC`, then
  `rename(2)`: from there the kernel has it, whatever happens to the app;
  `UserDefaults` hands its writes to another process at some later time.
  `none` removes the file, so a full phone can still erase. The page decides
  every change; the shell writes `none` itself in `local.reset` (first; when
  that fails the rest still goes, but the reply is error `write failed`) and in
  `Shell.eraseLocalOrigin`, right before it deletes anything (when that fails
  nothing is wiped: `erase failed`).
- **Bridge:** in local mode only the main frame of `wgapp://local` reaches
  `wgNative` (an account origin does not); `setEgressHosts`, `local.reset`, `local.state`,
  `local.leave`, `lock.status`, `lock.set`, `move.stash`, `leave.take`, `leave.clear` and `attest.*` (`ios/App/Attest.swift`: `status`, `enroll`,
  `assert`, `setPass` — the anonymous trial's pass in the Keychain,
  `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, not iCloud-synced, so a
  reinstall rejoins the same trial budget (bd med-o7zq.26); entitlement `com.apple.developer.devicecheck.appattest-environment`,
  checked on the signed archive in `ios.yml`) and `base.post` exist only there, `notifications.*` and `health.*` serve both modes.
  `base.post {path, body, headers?}` (contract med-ta2n.24 §A, bd med-ta2n.26,
  [`BasePost.swift`](../ios/App/BasePost.swift); twin of Android `BasePost.kt`)
  is local mode's invite request and attested feedback, POSTed by the shell —
  its only native egress, so the local CSP never needs the base host. `path`
  exactly one of `LocalOrigin.basePostPaths` (`/api/attest/challenge`,
  `/api/attest/delete` (the erase, bd med-egb3), `/api/attest/enroll`,
  `/api/attest/feedback`, `/api/invite-requests`), sent
  to `https://` + `WGBaseDomain`; `body` a string sent as its UTF-8 bytes
  verbatim (the attest assertion binds it), ≤ 5 MiB; `headers` only
  `X-Attest-Key-Id` / `X-Attest-Challenge` / `X-Attest-Assertion` (≤ 8 KiB, no
  line break). The shell adds `Content-Type`/`Accept: application/json`, follows
  no redirect, uses an ephemeral per-call `URLSession` (no cache, cookies or
  pooled socket, so no silent POST replay), answers `network` at the 30 s
  whole-call deadline exactly once, and logs nothing. Replies `{status, headers,
  body}` for any HTTP status (headers: only `X-Attest-Challenge`,
  `X-Trial-Remaining`, `Retry-After`; body ≤ 64 KiB). Errors: `no base`,
  `invalid path`, `invalid body`, `body too large`, `invalid headers`,
  `network`, `response too large`. A call still running when the lock comes up
  or local mode is left answers `locked` / `unsupported: base.post` instead of
  the server's reply (WebKit requires every reply; Android drops it). Only a
  user tap or the page's outbox drain calls it, so a cold start stays
  zero-egress. Tests: `ios/Tests/main.swift` (loopback server).
  The scheme is app-bound (`"wgapp:"` in `WKAppBoundDomains`), so the shell
  keeps `limitsNavigationsToAppBoundDomains` on in both modes.
- **Backup flag:** WebKit excludes a new origin's data dir from backup for its
  first 24 h (spike check 12, bd med-o7zq.11). In local mode the shell clears
  `isExcludedFromBackup` on that dir and its parents up to `WebsiteData` at
  launch, after each page load and on going to the background.
- **Mode:** persisted in `UserDefaults` `wgLocalMode`; it wins over a stored
  account host. With no account the app is always in local mode (bd
  med-ta2n.17, onboarding v3: no native first run, no native intro — the
  web's W1 and Settings say what "on this device" means); the shell persists
  `wgLocalMode` at launch when it finds no account (`applySettings`), which
  also drops a move stash a pre-v3 native first run kept. That stash is only
  a copy (the local vault is intact) and the pending invite survives, so
  "Turn on sync?" stashes afresh. iPhone Settings → Med Tracker →
  *Local mode* switches an account user into local mode; off with no account
  it changes nothing. *Switch account* lands in local mode too; the origin's
  data is kept either way. At launch the shell logs (`os_log`,
  category `shell`) the mode, whether a host is stored and the local data
  dir count — no host name.
  Settings opens on the *Sync & backup* card in local mode (bd med-ta2n.5).
- **Lock** (bd med-o7zq.8, [`LocalLock.swift`](../ios/App/LocalLock.swift)):
  optional, off by default; opted into from the in-app Settings → *App lock* row (bd
  med-o7zq.39, under *Sync & backup*; bridge ops `lock.status` →
  `{on, available}` and `lock.set {on}` → the phone's check, then `true` when
  the choice is in force, `false` when cancelled or there is no passcode to
  turn it on with; a yes that arrives after the app went to the background
  never opens it: turning on leaves the lock on and closed, turning off leaves
  it on (bd med-o7zq.48); error `not stored`, with nothing changed, when the
  phone could not keep the choice: the row goes back and says so) or iPhone Settings → Med Tracker → *Lock*. The row and the iPhone
  Settings toggle write the same key (`wgLocalLock`), so they agree. Kept in
  two places (`LockStore`, bd med-o7zq.50), and on if either says so:
  `UserDefaults` (`wgLocalLockOn`), which reports no failed write, and the file
  `Application Support/local-lock` (there = on), written like `local.state`'s
  and like it not in the phone's backup. Each start brings the lagging one up to date: the
  file after an update or a restored backup, `UserDefaults` when it lost the
  lock. The file is written or removed first, then `wgLocalLock`, then
  `wgLocalLockOn`, so an app that dies halfway starts locked. A Lock switched
  on in iPhone Settings holds from the app's very next opening, which asks,
  whether the app was closed (`LockStore.load` reads `wgLocalLock` before the
  first page loads) or in the background, even when the file can't be written
  (bd med-o7zq.51).
  Nothing else changes either place: `local.reset`, Erase, Join and erase and
  a mode switch keep the lock as it is. Local mode
  only — an account has its passkey unlock. A UI lock, not encryption, and
  Lock Screen reminders still show (their text is Settings → Lock-screen text);
  both are said where it is turned on. `LocalAuthentication`
  `.deviceOwnerAuthentication` (biometrics, passcode fallback). States
  locked / unlocking / unlocked: it locks at launch, on going to the
  background (not on inactive — Control Center and the Face ID sheet itself
  pass through inactive), and on a return that finds *Lock* newly switched on
  in iPhone Settings. It prompts once on the next activation, in that last
  case on the same one; a cancel
  leaves the lock screen with an *Unlock* button and no re-prompt. The lock
  screen (N3, bd med-ckm5.15) is the 96 pt mark at the launch screen's spot,
  "Med Tracker is locked" and Unlock; a failed check (not a cancel) adds a
  warn note, and the screen dims under the system prompt. While it
  holds: the web view is out of the window (the page is hidden, so the
  `visibilitychange` work — Health import, reminder refresh, backup nudge —
  waits for the unlock), every load is deferred (launch, Try again, mode
  switch, content-process restart; a mode switch blanks the old page first),
  a notification tap is kept and opened after the unlock, any share, export or
  print sheet is dismissed (its temp file deleted) and a download or print that
  finishes meanwhile is dropped, and every bridge op answers `locked`. Whenever the lock is on and the app is not active, a plain cover
  is drawn over the window, so the app-switcher snapshot shows no data.
  One exception: *Lock* switched on in iPhone Settings while the app is in the
  background. iOS took its picture before that, and the suspended app can't
  replace it, so the old picture, records included, may show briefly in the
  app switcher and while the app opens.
  Turning it off in Settings applies only after the next successful unlock
  in local mode; turning it on applies at once. With the passcode removed
  from the phone, the lock lets the user in (nothing to check against; it
  must not strand the only copy of their records). The lifecycle is checked
  in CI by `ios/Tests/main.swift`.
- **Protect-your-data card** (W4, bd med-ta2n.4; replaced the weekly toast of
  bd med-o7zq.5): a card on Today, below Next up, once there are 20 records
  or 7 days have passed since first run, until a backup file is shared with
  a confirmed result (Save to device hands the file to a picker that never
  reports a cancel, so a Save only snoozes it 14 days, through
  `wg.backup.last`). × (or the sheet's *Later*) snoozes it 14 days; after the second it
  stops (the Settings "Unprotected" chip, med-ta2n.5, reads the same status
  once it ships). State: the vault `protection` singleton
  (`web/domain/settings.js`), read through `GET /api/protection/status`;
  the old toast's `wg:local-backup-nudge-at` stamp counts as a free snooze
  for existing users and is removed once the record is written. Same on
  Android.
- **Backup, restore, move to cloud** (bd med-o7zq.6, `local-policy.js`
  `LOCAL_VAULT`): Settings → Backup & import exports the same vault v1 file
  as the cloud (`recordsToVault`, pinned against `tests/fixtures/vault-v1.json`
  in `cloud.local-mode.test.js`) and restores one, replace-only, into the
  on-device store; a restore resets the Apple Health anchors so the next run
  re-reads the whole history. Without `move.stash`, moving to a cloud account
  is that file: the shell's *Switch account*, claim the invite, restore the
  file in the new account's Settings (the page's *I have an invite* is gone
  since bd med-ckm5.7). The local records stay until the user erases them;
  nothing prompts to. A v3 shell gets the P3 *Turn on sync* (from an invite
  link, or Settings → *Sync & backup* → Paste / Scan; the Settings *Move to a
  cloud account* row is gone since bd med-ta2n.5), which carries the records without the file (the
  move stash below; shared contract in
  [android.md → Moving to a cloud account](android.md#moving-to-a-cloud-account-bd-med-nt9p3210),
  which also has the P3 invite path, bd med-ta2n.7: *Turn on sync?* / *Your
  invite is here* / *Switch account?*, gated on `shell.ops` listing
  `invite.pending` so an older shell never gets a `{url}` it would ignore;
  with a url the page always stashes, and an account with records drops a
  stash with no user records). A cloud restore not yet on the server says why before
  the reload (`importAll` → `{ upload }`, sync.js `forceSnapshot`: retrying
  offline, paused until a passkey re-auth, or refused for size/quota and never
  landing by itself; overtaken by another device's restore is said after the
  reload instead), so the other copy is kept until then. A failed local
  restore resumes the Health import; a successful one keeps its tally.
  The account → local move (bd med-o7zq.36.4) needs no file: the local boot
  takes the leave stash below and restores it through the same `restoreVault`
  (Merge / Replace / Cancel when records are already here), clears the stash
  whatever the outcome (the account copy is the retry), and the reloaded app
  toasts once that the account's records are on this iPhone. Cancel means
  nothing happened (bd med-o7zq.42): no dialog follows, both sides stay as
  they were, and `leave.clear {back: true}` reopens the account (a shell
  without it stays in local mode). A move pickup's Cancel is silent too and
  keeps its stash.
- **Move stash** (bd med-o7zq.35, twin of Android `Move.kt`, med-nt9p.32.17;
  the web side that calls it is med-nt9p.32.16/.18): the shell carries the
  vault v1 JSON across the two origins in one file,
  `Application Support/move/vault.json` (`ios/App/Move.swift`), the directory
  marked `isExcludedFromBackup`. Plaintext in the same sandbox as the local
  origin's website data, never leaves the device, never logged; error replies
  never carry the contents or the path. Ops: `move.stash {vault}` (local mode
  only; `invalid vault` when missing, empty or not a string, `too large` above
  64 MB of UTF-8, atomic write replacing any older stash, replies `true`);
  `move.take` (account mode only; `{vault}` or `null`, does not delete, so a
  failed import retries on the next open); `move.clear` (account mode only,
  replies `true`). Deleted by `move.clear`, `local.reset`, `account.leave
  {url}` and whenever local mode is entered again (Switch account /
  `forget()` — from local mode too, bd med-ta2n.17 —, `account.leave`
  without a url, the Settings toggle); `local.leave` (with or without a url)
  keeps it. `shell.ops` replies the op names this shell answers in the
  current mode (`LocalOrigin.ops`), the page's capability probe; a shell
  before it answers `unsupported: shell.ops`. `Tests/main.swift` covers the
  file lifecycle and the per-mode op lists.
- **Leave stash** (bd med-o7zq.36.2, the reverse of the move stash; the web
  sides are med-o7zq.36.1 and .36.4): the same `Move` on a second directory,
  `Application Support/leave/vault.json`, also excluded from backup, carries
  the account's vault v1 JSON into local mode. Same validation, errors and
  privacy as `move.*`:

  | Op | Mode | Reply |
  |----|------|-------|
  | `leave.stash {vault}` | account only | `true`; `invalid vault` / `too large` / `write failed` |
  | `leave.take` | local only | `{vault}` or `null`; does not delete |
  | `leave.clear {back?}` | local only | `true`; with `back: true` and the account `account.leave {then: "local"}` left (`wgLeaveHost`), `{back: true}`, then that account reopens (bd med-o7zq.42) |

  Lifecycle: the account page stashes before `account.leave {then: "local"}`,
  so the stash survives entering local mode (`forget(thenLocal:)` and the
  `local` didSet leave it alone); the local page takes it and clears it once
  restored. Deleted by `leave.clear`, `local.reset` and opening an account
  (`open(_:)`: the move was abandoned). Independent of the move stash: one
  never clears the other (`Tests/main.swift`).
- **One vault at a time** (bd med-o7zq.9): the shell's open vault is `local`
  or the account host. Each reminder carries it (`userInfo.vault`, id
  `wg-<n>-<vault>`); switching mode or account removes every pending reminder
  (the newly opened page schedules its own), a schedule call still running
  from the previous page adds nothing, and a tap on another vault's
  delivered reminder is ignored. Switching is navigation between the two
  origins' own stores: nothing is merged or copied.
- **Notifications** (local mode): Settings → Reminders & notifications →
  Notifications shows the iOS permission state, asks for it (*Allow
  notifications*), says where to turn it on when it is denied, and sends a
  test. Allowing it reschedules at once. It says "on" only when the
  permission is granted AND the last device schedule took; a failed schedule
  (bridge error, the 10 s timeout, or iOS adding none of the reminders) is
  shown there with its reason (`reminders.js` → `local-policy.js`
  `lastReminderSchedule` / `wg:local-reminders-scheduled`).
- **Apple Health** (local mode): the same Settings row and import run as the
  cloud (`health-import.js`), writing into the on-device store with no flush,
  then rescheduling reminders (`startLocalHealthImport`).
- **Erase:** Settings → Backup & import → *Erase data on this device* (typed
  confirm) first asks our server to delete this phone's anonymous install
  record and trial budget (bd med-egb3: the signed `POST /api/attest/delete`
  through `base.post`; a failure asks *Erase anyway?*, Cancel keeps
  everything), then `local.reset` makes the shell drop local mode's pending
  and delivered reminders and the BYOK host mirror (not confirmed: nothing
  more is erased and the page says so), then this origin's databases, caches
  and local/session storage are deleted (`clearLocalVault`, so only
  `wgapp://local`), and the app reloads empty. Only after a `204` does the page send
  `local.reset {dropAttest: true}` (a JSON `true` only,
  `LocalOrigin.resetAttest`): the shell also drops `wgAttestKeyId` and
  `wgAttestAttested`, so the next enroll mints a key the server cannot link
  to the erased one. The Keychain trial pass always stays: it may name an
  older bucket the delete did not reach (a pass for a deleted bucket is
  refused, `trial_pass_invalid`, and the page drops it). `install_unknown`
  erases silently without `dropAttest`. An account's data on the phone is
  not touched.
- **EU register check** (bd med-3u28.4, web side med-3u28.2): with Settings →
  Features → "Check names in" on *EU register* (device-local, per origin), the
  medication editor's "Check name" button (bd med-w6gx.37; opening or saving a
  medication never loads it) loads the bundled
  `web/static/data/ema-article57-rev90-v1.json` (13 MB, already in
  `LocalApp/`) from `wgapp://local` — no network, no bridge op — and keeps it
  in memory for the page's lifetime. WKWebView treats the custom scheme as a
  secure context and exposes the Cache API, but the loader's write never
  lands: WebKit's `Cache.put` rejects any request whose URL is not http(s)
  (`TypeError: Request url is not HTTP/HTTPS`, the spec rule, so a device
  behaves the same; `FlowQAEURegisterTests` put probe, qa run 42082484001).
  `medtracker-ema-rev90-v1` is created, yet stays empty. The register then works from memory (best-effort,
  as designed) and each launch reads it from the bundle again, which costs no
  network in local mode. ER6 has two states only, "No exact match" and
  "Couldn't load the EU register" with Retry; there is no "not stored" state
  (ruling on med-3u28.4). *US register* in local
  mode runs no check at all (RxNav is off, `rxnorm: null`); the choice says
  so ("Needs an account; then sends the name to RxNav (US NIH). Without one, no
  name check runs.").
- **Visual testing:** runbook, probe reading and bead-filing protocol in [ios-visual-testing.md](ios-visual-testing.md). Device testing by the owner comes after the Simulator matrix.
- **Visual QA hook** (bd med-y5xx.2, [design](design/ios-visual-testing.md)):
  Debug builds only (`#if DEBUG` in `Shell.swift` / `LocalOrigin.qaHome`),
  launch argument `-wgQAScene <name>` opens local mode on
  `wgapp://local/?qa=<name>` and the web view is `isInspectable`. The
  TestFlight archive is Release; its step in `ios.yml` fails if the binary
  carries the hook. `ios/UITests/VisualQATests.swift` (target
  `MedTrackerUITests`, compiled by the build job's `build-for-testing`)
  launches each scene of `tests/visual/scenes.json` with `-wgLocalMode 1
  -wgLocalLockOn 0 -wgQAScene <name>`, waits for `#wg-qa-ready`, runs the
  scene's native steps and attaches `<scene>.png` + `<scene>.json`.

### Device check (TestFlight)

1. Fresh install, airplane mode, open the app: local mode, the web W1 picker
   renders from the bundle with no network (no native screen first).
2. Safari Web Inspector (Mac): no failed module or asset loads; the main
   document's response has the `Content-Security-Policy` header; a `fetch` to
   a host not registered via `setEgressHosts` is refused by CSP.
3. Kill and reopen: still local, data still there.
4. Settings → Reminders & notifications → *Allow notifications* → Allow; add
   a med due in two minutes: it fires; tapping it opens Meds in local mode.
5. With a reminder pending in local mode, switch *Local mode* off (back to
   the account): only the account's reminders remain pending; tapping a
   local reminder delivered earlier does nothing.
6. Apple Health on, airplane mode: a Health BP reading appears in BP.
7. Erase data on this device: the app reopens empty; switching to the
   account shows its data untouched.
8. Lock (fresh install): Settings → *App lock* on → Face ID → on. Then: the app switcher shows the plain
   cover; returning from the background, killing and reopening, and tapping a
   reminder each ask for Face ID first (the tap then opens its section);
   cancel → lock screen, no second prompt until *Unlock*; Safari Web
   Inspector on the hidden page: `window.webkit.messageHandlers.wgNative`
   calls reject with `locked`. Settings → Med Tracker → *Lock* off → back in
   the app: still asks once, then stays open on the next return.
9. Account → local (bd med-o7zq.36): an account with records → Settings →
   *Use this iPhone without an account* → local mode shows the
   records and a one-time toast that they came from the account (with records
   already in local mode: a Merge / Replace / Cancel choice first. Merge keeps
   them and adds the account's; Replace asks one more confirm, then erases
   them; Cancel keeps them and says how to retry) → *Switch account* → the account address → the
   account's records are still there.

## Spike: passkey PRF, Service Worker, IndexedDB in WKWebView (bd med-w6gx.2)

The GO/NO-GO gate for the remote-origin design. Its throwaway diagnostic panel
was removed by the shell bead; what the build sets up stays (all in
[`ios/project.yml`](../ios/project.yml)):

- **Associated Domains** `webcredentials:*.<base>` — passkeys for every
  account subdomain, confirmed by the server's AASA route (med-w6gx.1).
- **`WKAppBoundDomains`** `<base>` and `*.<base>`, with
  `limitsNavigationsToAppBoundDomains = true` — the precondition for Service
  Workers in WKWebView. A host outside the list fails to load with a
  `WKErrorDomain` "app-bound" error.
- `NSCameraUsageDescription` and inline media playback (camera via
  `getUserMedia`). The shell's `WKUIDelegate` decides each capture request
  (bd med-r1j2.18, `LocalOrigin.isOwn` / `LocalOrigin.media`, covered by
  `Tests/main.swift`): the camera alone is **granted** without WebKit's
  per-page prompt to the main frame of the open account origin
  (`https://<host>`, default port only — the bridge checks the same origin),
  or of `wgapp://local` in local mode (the add-device scanner `/claim#scan`, W5, the
  food scanner); iOS still asks for the app's camera access once. Anything with
  the microphone stays WebKit's **prompt** there (the voice assistant and
  voice notes use it, `NSMicrophoneUsageDescription`). Every other origin
  (the base domain included), every subframe, and any page behind the lock is
  **denied**. A denied camera shows AD13, whose "Allow camera in Settings"
  calls the shared bridge op `app.openSettings` (`{}` → `true`, opens
  `UIApplication.openSettingsURLString`, both modes; Android twin med-r1j2.19);
  `notifications.openSettings` is unchanged.
- **Gallery → PHPicker** (bd med-w6gx.33, `App/PhotoPicker.swift`). WKWebView
  answers `<input type=file accept=image/*>` without `capture` with its own
  Photo Library / Take Photo / Choose File sheet and offers no hook to skip
  it, so `pickPhoto({capture: false})` (Food → Add → Gallery, barcode from a
  photo, the voice call's Gallery) goes to the shared bridge op
  `media.pickPhoto` (both modes) when `shell.ops` lists it
  (`web/static/js/native/media-capture.js`; an older shell keeps the input).
  `{}` → `{name, type, lastModified (ms), data (base64)}`; cancel or a
  swipe-down → `null`; a second call while a picker is up → `"busy"`; the
  lock closing the picker → `null`. `PHPickerViewController` (images, one,
  `.compatible` representation) runs out of process: no photo-library
  permission, no Info.plist key. `.compatible` has the system hand a HEIC
  photo over as JPEG with its metadata, as Safari's input does (the page's
  EXIF reader and the vision providers take JPEG, not HEIC); the shell reads
  `loadFileRepresentation` of `public.jpeg` (else `public.image`) and never
  re-encodes or downscales, so EXIF stays and the page's eaten_at comes from
  DateTimeOriginal. QA picks `ios/qa/food-exif.jpg` (added to the Simulator
  by ios.yml) and asserts its DateTimeOriginal. Base64 over the reply costs ~1.4× the file (a
  few MB). Photo (camera, `capture` on) stays the input.

Production must serve the AASA: set `IOS_TEAM_ID` / `IOS_BUNDLE_ID` in the
cloud env (docs/environment.md) and check that
`https://<base>/.well-known/apple-app-site-association` and the same path on an
account subdomain return
`{"applinks":{"details":[{"appIDs":["<TEAM>.<bundle>"],"components":[{"/":"/i/*","comment":"invite landing"}]}]},"webcredentials":{"apps":["<TEAM>.<bundle>"]}}`
(applinks claims the invite landing `/i/*`, plus `{"/":"/d/*","comment":"add-device hand-off"}`
with `HANDOFF_APP_LINKS=1`, med-r1j2.7; the entitlement lists
`applinks:<base>` only — never `*.<base>` — med-ta2n.11).
Apple fetches it through its CDN
(`https://app-site-association.cdn-apple.com/a/v1/<host>`), which can lag by
hours after the first deploy. If an archive fails on the Associated Domains
entitlement, enable *Associated Domains* on the App ID (developer portal →
Identifiers), then re-generate the App Store profile and update
`IOS_APPSTORE_PROFILE_BASE64` (signing is manual, see Owner setup).

### Findings

**GO** — device run 2026-10-14/15, iPhone on iOS 18.7, TestFlight builds 10
and 15, against a dedicated test account.

| # | Check | Result |
|---|-------|--------|
| 1 | Passkey create + get on an arbitrary subdomain | Claim of a fresh invite in the app on a subdomain no build named: `webauthn.create ok`, `webauthn.get ok`. Probe passkey create/get on it: ok |
| 2 | PRF in WKWebView | `prfFirst: true` on the claim; probe get `prfFirstBytes: 32`; cold unlock in the app of a passkey made in Safari on another subdomain (after resetting web data): `webauthn.get ok, prfFirst: true` |
| 3 | Service Worker + wildcard app-bound domain | worker activated and controlling; offline relaunch renders (`online: false`, `controlled: true`) |
| 4 | IndexedDB + non-extractable key survive kill | marker and non-extractable AES key survive an app kill **and** an app update (10 → 15); warm unlock without a prompt |
| 5 | `getUserMedia` camera | `videoTracks: 1` |
| 6 | JS → Swift reply round trip | `pong` in 0–4 ms |

Gotchas:

- `navigator.storage.persisted()` is `false`: WebView data is evictable under
  storage pressure. The shell requests persistence (above).
- Resetting web data logs a benign `-999` (navigation cancelled).

## Spike: local mode on a custom-scheme origin (bd med-o7zq.1)

The GO/NO-GO gate for iOS local mode (epic `med-o7zq`): is a
`WKURLSchemeHandler` origin in WKWebView a usable app origin on iOS 18? The
med-w6gx.2 results above were on `https` origins and do not carry over.

- **Removed from the iOS app** (bd med-w6gx.40, after the release gate
  med-o7zq.12 closed): the native side (`LocalSpike.swift`) and its iPhone
  Settings switch are gone, and a `wgLocalSpike` default left on by an older
  build is ignored. The test page [`ios/LocalSpike/`](../ios/LocalSpike/)
  stays only for Android's debug APK
  ([android.md](android.md)); the iOS bundle does not carry it.
- **Why `wgapp:` is in `WKAppBoundDomains`** (bd med-o7zq.10): once Info.plist
  lists app-bound domains, WebKit refuses a non-app-bound load under the limit
  (`WKErrorDomain` 13) and drops script message handlers from any web view
  that is not app-bound, so check 8 failed on build 62. An entry ending in a
  colon is an app-bound *scheme*
  (`WebsiteDataStoreCocoa.mm`, `initializeAppBoundDomains`), so
  [`ios/project.yml`](../ios/project.yml) lists `wgapp:` next to the two
  account-domain entries and the scheme name in `LocalOrigin.swift` is fixed to
  match. The cloud shell is unchanged.
- **Backup exclusion (check 12, bd med-o7zq.11):** on iOS WebKit excludes a
  *new* origin directory from backup when it first writes the origin's
  `origin` file (`NetworkStorageManager::writeOriginToFileIfNecessary`) and
  includes it again only on a storage access 24 h later
  (`includeOriginInBackupIfNecessary`, `defaultBackupExclusionPeriod`). A
  backup inside that window drops the origin's data, so local mode clears the
  flag itself (`LocalOrigin.includeInBackup`, see *Local mode* above).

### Results

Device runs of 2026-10-16 to 2026-11-19 (reports in bd med-o7zq.1 and
med-o7zq.12), app-bound limit on.

| # | Check | Result |
|---|-------|--------|
| 1 | `isSecureContext`, `crypto.subtle` AES-GCM (+ PBKDF2) | PASS |
| 2 | IndexedDB records survive kill/relaunch (incl. a kill right after "persisted") and a TestFlight update | PASS |
| 2k | Non-extractable AES key stored in IndexedDB still decrypts | PASS |
| 3 | ES modules: nested static, root-relative `/static/`, `../../domain/`, dynamic `import()`, JS MIME | PASS |
| 4 | Blob download → share sheet (med-w6gx.11 path) | PASS |
| 5 | `getUserMedia` camera + readable frame (barcode path) | PASS (no `BarcodeDetector`) |
| 6 | CSP from the scheme-handler header enforced (inline, eval, connect-src) | PASS |
| 7 | Where WebKit stores the origin's data; file protection class | `WebsiteData/Default/<hash>/<hash>/IndexedDB`, `CompleteUntilFirstUserAuthentication` |
| 8 | Native bridge on the custom origin (`frameInfo.securityOrigin`) | PASS (`wgapp`, `local`) |
| 9 | BYOK fetch + CORS preflight to OpenAI / Anthropic | PASS with a dummy key (401); Anthropic needs `x-api-key`, not Bearer |
| 10 | Backup keeps IndexedDB | the backup lists its files; restore onto a second iPhone not run (dropped by the owner 2026-12-21) |
| 11 | Eviction / offload; `storage.persisted()` | Offload App + reinstall keeps the data; `persisted()` is `false` |
| 12 | `isExcludedFromBackup` on the origin's data dir and parents | PASS: set by WebKit on the first write, cleared by the app |

**Verdict:** GO (conditional 2026-10-18; release gate closed 2026-12-21).
