# Android app — CI build and Play internal testing

The Android app (epic `med-nt9p`) is a thin Kotlin WebView shell in `android/`,
the twin of the iOS app ([ios.md](ios.md)). It is **never built locally**:
every build and signing runs on a GitHub-hosted ubuntu runner via
[`.github/workflows/android.yml`](../.github/workflows/android.yml), and the Play
upload via [`android-play-upload.yml`](../.github/workflows/android-play-upload.yml).

**Requires Android 12 (API 31) or later** (bd med-5xx2; was 14 until then).
Android 14+ behaves exactly as before. What is limited on Android 12 and 13:

- **Health Connect** is part of the framework only from Android 14. On 12/13
  the app does not integrate the separate Health Connect app (even when it is
  installed): `HealthConnect.available()` is false below API 34, so
  `health.authorize` answers `false`, `health.query` returns no samples and the
  import/write-back stay off — no permission flow.
- **Passkeys in the WebView**: unverified. The API 31 emulator image ships
  WebView 91, which reports `WEB_AUTHENTICATION` unsupported (`shell webview
  webauthn=unsupported`, authn-probe), so account mode cannot create or unlock a
  passkey there; whether a Play-updated WebView on a real Android 12/13 phone
  supports it is open until a device run.
- **Emulator QA on API 31** is limited by that stock WebView 91: the web bundle
  needs a current WebView (e.g. `crypto.randomUUID`, Chrome 92+), so app-level
  scenarios fail there; a phone gets WebView updates from Play.
- **Notifications** have no runtime permission below 13: Enable skips the
  prompt and opens the app's notification settings only when they are off.
- **Gallery picks** below 13 use the document chooser (filtered to the
  page's image/video types), not the photo picker; the camera entry is the same.
- **Back** below 13 arrives through `onBackPressed` (no `OnBackInvokedDispatcher`),
  with the same page/history routing; no predictive-back peek.
- **App-switcher snapshot** below 13 is not suppressed while the local lock is on
  (`setRecentsScreenshotEnabled` is API 33; `FLAG_SECURE` would also block screenshots).

CI's `lintDebug` checks only `NewApi`/`InlinedApi` and fails the build on any
call newer than minSdk without a version check.

- `android/` is a plain Gradle project (AGP 8.9, targetSdk 36, Kotlin 2.0, JDK 17,
  minSdk 31). There is no committed Gradle wrapper: the runner pins the Gradle
  version (`gradle/actions/setup-gradle`), and nothing else ever builds it.
- **Triggers:** PRs/pushes touching `android/**` or `android.yml` build a
  debug APK, run the unit tests and upload the APK as the
  `medtracker-debug-apk` workflow artifact. `workflow_dispatch` (any branch)
  also builds a release AAB and APK signed with the upload key and keeps them
  as run artifacts; no run of it sends a build to Google. Web and Go changes
  never start it.
- `deploy.yml` ignores `android/**` and `android.yml`, so an Android-only
  merge does not redeploy production.
- versionCode = `android.yml`'s run number, so every new run has a higher one. Play
  takes each versionCode once. *Re-run jobs* keeps the number, so another
  upload needs a new run, not a re-run. Don't rename the workflow file: a
  new one counts from 1 again.
- The applicationId comes from the `ANDROID_PACKAGE` variable; without it the
  build uses the placeholder `com.example.medtracker` (forks, unconfigured
  runs). The package and the base domain are never committed; the package
  may appear in the (public) Actions logs — it is public once on Play. The
  base domain must not: the workflow reads it from the `CLOUD_BASE_DOMAIN`
  **secret** (a step's `env:` block is printed before its script runs, so the
  same-named variable deploy.yml uses would show there), masks it and passes
  it to Gradle (`BuildConfig.BASE_DOMAIN`).

## Owner setup (GitHub → Settings → Secrets and variables → Actions)

The debug APK builds with none of these. On a dispatch, each missing input is
named in a notice and its step skipped while the run stays green: without the
variables or upload-key secrets no release AAB is built; the service
account is read only by the Play upload workflow.

**Variables** (not secret):

| Name | Value |
|------|-------|
| `ANDROID_PACKAGE` | the Play app's package name (Play Console app record, bd med-nt9p.1) |
| `ANDROID_PLAY_CLOUD_PROJECT_NUMBER` | the Google Cloud project number linked to the app for Play Integrity ([Play Integrity setup](#play-integrity-setup-owner)); becomes `BuildConfig.PLAY_CLOUD_PROJECT_NUMBER`. Unset (forks, QA): the local-mode free trial reports unsupported and its Settings row stays hidden |
| `FIREBASE_APP_ID`, `FIREBASE_API_KEY`, `FIREBASE_PROJECT_ID`, `FIREBASE_SENDER_ID` | native push ([below](#native-push-fcm-bd-med-erq15)): from the Firebase Android app's `google-services.json` — `client[0].client_info.mobilesdk_app_id`, `client[0].api_key[0].current_key`, `project_info.project_id`, `project_info.project_number`. The JSON itself is never committed (it names the package). Any of the four unset: the app has no FCM (`push.token` answers null). Variables or secrets of these names both work |
**Secrets:**

| Name | How to get it |
|------|---------------|
| `CLOUD_BASE_DOMAIN` | the deployment's base domain — the same value as the `CLOUD_BASE_DOMAIN` *variable*, kept as a secret here so it never shows in the logs. The shell accepts only accounts one label under it; without it the app builds but has no service configured |
| `ANDROID_DEBUG_KEYSTORE_BASE64` | the stable debug key for master-push and dispatch APKs (below). PR runs never get it (its fingerprint is trusted by production asset links), so a PR APK is signed with a throwaway key — it installs, but passkeys won't bind to it; same for every run until this secret exists |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | the Play **upload** keystore (below), `base64 -w0 upload.jks` |
| `ANDROID_UPLOAD_KEYSTORE_PASSWORD` | that keystore's store password |
| `ANDROID_UPLOAD_KEY_ALIAS` | the key alias inside it (`upload` if made with the command below) |
| `ANDROID_UPLOAD_KEY_PASSWORD` | that key's password |
| `ANDROID_PLAY_SERVICE_ACCOUNT_JSON` | Google Cloud service account JSON key, invited in Play Console → Users and permissions with *Release to testing tracks* on the app (bd med-nt9p.1) |

### Making the keys (once)

Both are plain JDK `keytool` commands — no Android build. Any JDK 17 works, or
`docker run --rm -it -v "$PWD:/k" -w /k eclipse-temurin:17 keytool …`.

```bash
# Debug key — Gradle's debug-keystore convention (alias/passwords are fixed by it).
keytool -genkeypair -keystore debug.keystore -alias androiddebugkey \
  -storepass android -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=Android Debug,O=Android,C=US"
base64 -w0 debug.keystore      # → ANDROID_DEBUG_KEYSTORE_BASE64

# Upload key — you choose the passwords.
keytool -genkeypair -keystore upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 upload.jks          # → ANDROID_UPLOAD_KEYSTORE_BASE64

# SHA-256 fingerprints for ANDROID_CERT_SHA256S (asset links, bd med-nt9p.2):
keytool -list -v -keystore debug.keystore -storepass android | grep SHA256
```

`ANDROID_CERT_SHA256S` on the cloud lists every certificate that may claim the
domain: the **debug** key above (for sideloaded CI APKs) and Play's **App
Signing** key (Play Console → Test and release → App integrity — Play re-signs
the upload, so the upload key's fingerprint is *not* the installed one). Keep
both keystores in stash; never commit them or their fingerprints. Secrets are
bound only to the steps that use them; the release ones only to dispatch-gated
steps, never job-wide.

## Shipping a build

- **Sideload (spike, friends' phones):** for a passkey-capable APK, dispatch
  the workflow on the branch (Actions → **Android** → Run workflow) or take
  master's run; a PR run's APK uses a throwaway key. Open the run →
  Artifacts → `medtracker-debug-apk`, unzip, install the APK (allow *Install
  unknown apps* for the browser/files app). A debug APK and a Play install share
  the package but not the signature — uninstall one to switch to the other.
- **Play internal testing** takes two runs, so that the file that goes to
  Google is the one that was checked (bd med-ftu1):
  1. Actions → **Android** → Run workflow → pick the branch. The run's summary
     shows the SHA-256 of `app-release.aab`. Check the files.
  2. Actions → **Android Play upload** → Run workflow, with that run's id and the
     SHA-256. It stops unless the run is a green manual run of `android.yml`
     and its AAB has this SHA-256. Only with *upload* ticked (off by default)
     does it send the AAB to Google, always to the internal testing track.
     Without the tick it only checks, and never reads the service account.

  The AAB artifact is kept for 7 days; after that, make a new build or upload a
  saved copy by hand in Play Console. A branch whose `android.yml` is older than
  this split still uploads to Play on every manual run. Google requires the
  **first** AAB of a new app to be uploaded by hand (Test and release →
  Internal testing). While the app has never passed review, Play only
  accepts draft releases: use `release_status: draft` and roll the draft out in
  the Console.

## The shell (bd med-nt9p.5)

One Android System WebView on the account origin `https://<sub>.<base>/`,
exactly like the PWA — no bundled web code
([`MainActivity.kt`](../android/app/src/main/java/com/example/medtracker/MainActivity.kt),
twin of [`ios/App/Shell.swift`](../ios/App/Shell.swift)). Nothing outside
`android/` (and `android.yml`) changes for it. JavaScript, DOM storage and
Service Workers are on; passkeys use `WEB_AUTHENTICATION_SUPPORT_FOR_APP`;
remote debugging (`chrome://inspect`) is on only in debug builds.

- **First run**: since bd med-ta2n.12 the first launch is local mode and the
  web draws the first run (W1) and the invite sheet (F1: paste or scan an
  invite/claim link, a device hand-off link or the account address); F1 hands
  the url to `local.leave {url}`.
  [`AccountUrl.kt`](../android/app/src/main/java/com/example/medtracker/AccountUrl.kt)
  accepts only `https` hosts exactly one label under `CLOUD_BASE_DOMAIN`
  (baked in by CI, never committed); `AccountUrlTest` runs the same cases as
  `ios/Tests/main.swift` in CI. The app stores the account **host** only,
  never the claim fragment, and opens `https://<host>/` on every later launch.
  A spike install's last account is adopted once, then the spike's data is
  deleted. The native N1/N2 (with the "not a medical device" footnote and
  the privacy link, still on iOS until med-ta2n.17) are gone on Android.
- **Invite links** (bd med-ta2n.12.1, twin of iOS med-ta2n.11; contract in
  `bd show med-ta2n.7` design §§1–7, A1–A7): `InviteLinkActivity`
  ([`Invite.kt`](../android/app/src/main/java/com/example/medtracker/Invite.kt))
  owns two filters — the App Link `https://<base>/i/<sub>#<token>`
  (`autoVerify`; the host is the `baseDomain` manifest placeholder from
  `CLOUD_BASE_DOMAIN`; the server's `assetlinks.json` already lists
  `handle_all_urls`) and `medtracker://i/<sub>#<token>` (the landing page's
  "Open in the app") — and forwards them to `MainActivity` the way a reminder
  tap arrives (`CLEAR_TOP | SINGLE_TOP`: `onNewIntent` when running, else a
  cold start), so `MainActivity` keeps launch mode standard and no second shell
  stacks up. `AccountUrl.parseInvite` turns either form (or an old claim link)
  into the claim URL `https://<sub>.<base>/#claim=<token>`, checking the raw
  path and fragment (`java.net.URI`): sub `^[a-z0-9-]+$` after lowercasing,
  token `^[0-9a-f]+$`, no port, userinfo or query; `AccountUrlTest` runs iOS's
  `inviteVectors` unchanged. The **add-device hand-off** (bd med-r1j2.8, web
  med-r1j2.4) takes the same filters and path: `https://<base>/d/<sub>#<slot>.<TK>`
  (a second `pathPrefix` in the App Link filter) and `medtracker://d/<sub>#<slot>.<TK>`
  become `https://<sub>.<base>/claim#<slot>.<TK>` — code `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`,
  same sub/port/userinfo/query rules (a query, a missing code or another host is
  rejected); the fragment is never logged. The claim URL goes into the **pending slot**
  (`shell` prefs `wgPendingInvite` + `wgPendingInviteAt`, epoch ms, written
  with `commit()`; newest wins, never expired by the shell) — only on a fresh
  delivery (`savedInstanceState == null`, not `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`),
  and the intent is consumed. A capture never opens anything (any app can fire
  the scheme): with a page up (either mode) the shell reloads that mode's home with
  `?invite=1` (history cleared, deferred under the lock); on a cold start
  nothing more — the booting page reads the slot.
  **Play Install Referrer** (`installreferrer:2.2`): on a true first install
  only (no `accountHost`, no `wgLocalMode`, flag `wgInstallReferrerDone` unset —
  an upgrade sets the flag without reading) the shell reads `installReferrer`
  once, takes `invite=<landing URL>` (decoded once, then `parseInvite`) and
  fills the slot only if it is still empty, dated by Play's click time. While
  that read runs, `invite.pending` replies are held (capped at 10 s) and answered
  with the slot once it settles; a page that got the invite that way needs no
  `?invite=1` reload (bd med-ydt2: W1 flashed before a late referrer). The
  emulator has no Play; the hand-off passed on the owner's phone from the
  internal track (build 738, bd med-ta2n.12.2).
  Bridge ops (both modes): `invite.pending` → `{url, receivedAt}` or `null`;
  `invite.clear` → `true`; `clipboard.read` (Android only) → the primary clip's
  text or `null`; `local.reset` also clears the slot. `local.leave {url}` /
  `account.leave {url}` validate with `AccountUrl.parse` (fragment kept,
  `&kit=1` included; else error `invalid url`, nothing changes — a present
  `url` that is `null`, empty or not a string included, A3), then
  `enterAccount`: store the host, leave local mode, drop `leaveHost`, the leave
  stash and the slot, and load the URL (`then` ignored). `local.leave {url}`
  keeps the move stash for the new account; `account.leave {url}` drops it.
  Without a url (phase 2, med-ta2n.12): `local.leave` stays in local mode and
  reloads home with `?invite=1` (the web opens F1; the move stash stays for the
  account F1 opens), and `account.leave` is a native exit (below). QA
  scenarios `invite-link`, `firstrun`.
- **Native token mirror** (bd med-ckm5.14, the "Native token mirror" table):
  `res/values/colors.xml` (`wg_*`, values from the kit's `tokens.css`),
  `res/color/wg_fg_{2,3,4}.xml` (alpha state lists), `res/values/dimens.xml`,
  `res/values/styles.xml` (`Widget.Wg.Button[.Primary|.Ghost|.Back]`,
  `Widget.Wg.IconButton`, `Widget.Wg.EditText`, `Widget.Wg.Switch`,
  `Widget.Wg.Row`, `Widget.Wg.Note.{Info,Warn,Danger}`, `Widget.Wg.Text.*`),
  gradient drawables and the kit icons as vectors (`res/drawable/wg_*`,
  `ic_wg_*`), and the fonts in `res/font` — Space Grotesk 400/500/600 (the
  upstream variable TTF pinned per weight in `wg_ui.xml`) and JetBrains Mono
  500 (`wg_mono.xml`), both OFL, licences in `assets/licenses/`. Type is in
  sp, so Android's non-linear font scaling applies. Plain Views only, no
  Material/appcompat: [`Wg.kt`](../android/app/src/main/java/com/example/medtracker/Wg.kt)
  builds them for MainActivity and `PermissionsRationaleActivity`.
- **Icon and splash** (bd med-nt9p.26): the launcher icon is an adaptive icon
  whose foreground is the PWA's `web/static/icons/icon-512.png` (same bytes,
  inset 1/6 so the maskable safe zone fits) on `#132D29` (`--wg-bg-screen`);
  `icon-192.png` is the legacy `mipmap-xxxhdpi` fallback. `Theme.MedTracker`
  (`res/values/themes.xml`) is **pinned dark, no DayNight** (bd med-ckm5.14):
  the window, the Android 12+ splash, `colorBackground`, the WebView
  background, the system-bar bands and every native screen are `wg_screen`
  in light and dark mode alike, so a cold start never shows a white or grey
  frame. The splash icon is the mark tile (`wg_splash_mark`, sized so the
  system's icon scaling lands it at the lock screen's 96dp `wg_mark_lg`, in
  the same spot); MainActivity holds the first
  frame (an `OnPreDrawListener`) until the page posts its first `chrome`
  sample or commits a visible frame, or a native screen shows (capped at
  5 s), then the mark fades out over 180 ms (N6, bd med-ckm5.16). A new icon means
  replacing both PNGs from `web/static/icons`.
- **Navigation:** the account host and the base domain load in the app; every
  other link (and `mailto:`/`tel:`) opens in the browser or its own app.
  `target=_blank` / `window.open` load in the same WebView.
- **Offline:** a cold start offline is answered by the Service Worker; a native
  load-error screen (N4, bd med-ckm5.16: "Can't reach your account" with Try
  again / Switch account / Copy diagnostics and a mono status line; a bare 404
  is "We can't find this account" with Use another invite first) appears only
  on a first-ever open of the account once the shell's quiet retries (0.5 / 1.5 /
  3 s under the mark) failed, or when the host answers an HTTP error. A failed
  main-frame load (`onReceivedError`: a blink, DNS, TLS, or the Service Worker
  settling the navigation with `error -1 · net::ERR_FAILED`) never shows N4 at once
  (bd med-wcpg): the shell covers the window with the mark on wg_screen and loads
  again. On a known account (prefs `shell` key `accountShown:<host>`, set when a
  page of the host finished loading) it keeps retrying every 10 s and never shows
  N4: "Opening…" under the mark at ~10 s, ghost Switch account and Copy diagnostics
  at ~30 s (the way out when the flag outlived WebView's cache offline). The flag
  survives a plain switch (Switch account, Use another invite, account.leave, another
  host opened: WebView keeps the origin's data) and is dropped only with the
  account: X-Account-Gone and `account.leave {then: "local", forget: true}`. The
  cycle ends when a page of the vault has both sampled (its first `chrome` sample:
  Chromium's error page commits on the same URL but runs no bridge) and committed
  a visible frame (`onPageCommitVisible`); the sample alone comes at document start,
  before the page paints, and would leave a bare wg_screen frame. Diag lines `shell load retry <n> error <code> <why>`
  (10 per cycle) and `shell load retry gave up`; QA lever `--ei wgQAFailLoads <n>`
  (android-qa `load-retry`). Only the server's own "no such account" 404 — marked
  `X-Account-Gone: 1` by `internal/cloudserver/router.go` (a mistyped account,
  or one deleted here, on another device or by the operator) — on the stored
  host before any page of the account showed forgets the host and opens local
  mode with F1 (bd med-nt9p.32.14, med-ta2n.12; `AccountUrl.accountGone`). A bare 404 (the proxy's while the server
  redeploys, or an older server) keeps the account and this screen. Try again keeps an
  invite link's `#claim=` fragment (in memory only). Unlike WKWebView, WebView
  replaces the page on a failed navigation; the retry cover hides it.
- **Switch account:** long-press the launcher icon → *Switch account*; also on
  the load-error screen. WebView data is per origin and is kept, so switching
  back still finds offline data and warm unlock.
- **Use another invite** (bd med-nt9p.20; web-owned since med-ckm5.2/.16): on
  a ceremony page (`/unlock`, `/claim`, `/recover`) the page draws its own exit
  bar at the top (`web/cloud/js/exitbar.js`, "Not your account?"); after an
  in-page confirm it calls `account.leave` with no args, which does Switch
  account. The shell has no bar or dialog of its own any more;
  `AccountUrl.isCeremony` only clears Back history on leaving the ceremony. A bad or already-claimed invite
  otherwise has no way back (the host is stored the moment the link parses).
  Passive: a returning user unlocks as before.
- **Use this phone without an account** (bd med-nt9p.32.15, iOS twin in
  [ios.md](ios.md)): the Settings home (slot ② under the vault card, bd
  med-y7b4.2) shows the row only once `shell.ops`
  lists `account.leave` (settings.js `nativeHas`, one probe per page; an APK
  without `shell.ops` rejects the probe and never shows it). After a
  `safeConfirm` it calls `CloudVault.leaveAccount({ then: 'local' })` → bridge
  op `account.leave {then: "local"}`: the shell forgets the account host and
  opens local mode directly. Nothing is erased (the account on the server, the
  account origin's WebView data on the phone). A shell that rejects the op
  makes the page point at Google Play or the launcher's *Switch account*
  (`LocalNotifications.copy.leaveFallback`).
- **After account deletion** (bd med-nt9p.32.15): once the server delete and
  the local wipe finish, the page calls `leaveAccount()` with no args and the
  shell opens local mode with F1, not the base-domain page (which the shell
  renders in-app with no way out). An APK without the op rejects and the page
  keeps that redirect. `android-qa.yml` scenario `delete-account` drives both
  paths end to end.
- **Chrome:** edge to edge; the bands behind the status and navigation bars
  take the page's own background colour at its top and bottom edge (a
  document-start script, [`assets/chrome.js`](../android/app/src/main/assets/chrome.js),
  reports it over the bridge; it reads styles and sets none — the page CSP is
  `style-src 'self'`), bar icons are light or dark to match, and the keyboard
  shrinks the page instead of covering it. Back asks the page first (bd
  med-y7b4.5): while the page reported bridge op `back.state {canStep: true}`
  the shell dispatches `wg:native-back` (web `AppBack.step()`: sheet → Settings
  sub-page → previous section); at its root no callback is registered, so
  predictive back peeks the launcher and Back leaves the app. A page that never
  reports (`/unlock`, `/claim`, error pages) walks the WebView history, then
  leaves (the manifest's `enableOnBackInvokedCallback="true"`
  makes this work on Android 14/15, not only 16+). Portrait only, like iOS
  (Android 16 still rotates on large screens).
- **WebView settings** (iOS parity, bd med-nt9p.28): `textZoom` fixed at 100
  (the system font size does not scale the page; pinch-zoom is on instead,
  as in Safari), no overscroll glow, and Safe Browsing off (manifest
  meta-data) — only own hosts load, so no URL checks go to Google.
  `VIBRATE` is declared so `navigator.vibrate` (rest timer) buzzes.
- **Storage:** the same script calls `navigator.storage.persist()`, as on iOS.
- **Renderer crash or kill** (`onRenderProcessGone`): a fresh WebView reloads
  the current URL.
- **Downloads, print, files, camera** (med-nt9p.10,
  [`Files.kt`](../android/app/src/main/java/com/example/medtracker/Files.kt), twin
  of iOS [Downloads and printing](ios.md#downloads-and-printing-bd-med-w6gx11)).
  No web code changes. A document-start script,
  [`assets/files.js`](../android/app/src/main/assets/files.js), catches
  `<a download>` of a `blob:`/`data:` URL (it keeps each `createObjectURL`
  Blob, so a URL revoked right after `click()` still works) and posts it as a
  base64 data URL over a second listener, **`window.wgFiles`** (download and
  print only; capability ops stay on `wgNative`). The shell writes it to
  `cacheDir/downloads` and opens the system file picker (`ACTION_CREATE_DOCUMENT`)
  directly, with no shell dialog: the web's Backup-ready sheet already offers
  the choice. The temp file is deleted after the copy or on cancel. No Share
  from the shell (the WebView has no Web Share with files; a shared op would
  be a separate bead). Twin: iOS med-o7zq.43 (Files export picker).
  https attachments go to the system DownloadManager **without** the WebView's
  cookies (DownloadManager re-sends request headers across redirects, to any
  host); cleartext http is refused (`AccountUrl.isDownloadable`, unit-tested).
  The app's own files are built in the page and take the blob path above.
  `window.print()` prints the page (`createPrintDocumentAdapter`); the
  offscreen-iframe print in `web/cloud/js/print-doc.js` sends the frame's
  document, which prints from its own offscreen WebView (no CSP, no script, no
  network), as on iOS. `<input type=file>` opens the system picker (accept
  types mapped to MIME, unknown extensions lift the filter), plus the camera
  when images are accepted and the camera permission is allowed (asked on
  first use). `getUserMedia` camera/mic is granted only to the account
  origin, after the Android runtime prompt.

### The bridge global: `window.wgNative`

The shell registers one `WebMessageListener` named **`wgNative`**, scoped to
`https://*.<base>`; WebView injects it as `window.wgNative` (with
`postMessage` and `onmessage`). Its presence is how web code detects the
Android shell — the twin of `window.webkit.messageHandlers.wgNative` on iOS —
and what med-nt9p.6 (`native/` android platform) and med-nt9p.19 gate on.
Only the stored account host's main frame is answered. Messages are JSON
strings `{op, args, id}`; when `id` is present the reply posted back to
`wgNative.onmessage` is `{id, result}` or `{id, error}` (`"forbidden"` for
any other origin or a subframe, `"unsupported: <op>"` for an unknown op).
Ops now: `ping` → `"pong"`; `chrome` `{top, bottom}` (the colour report, no
reply); `diag.append` (the passkey log, no reply; below); `health.authorize` / `health.query` (below). On the page side `native/index.js` selects the `android` platform
when `window.wgNative` has `postMessage` + `addEventListener` and is neither a
Window nor a DOM node (an `<iframe name=wgNative>` must not clobber it; iOS is
checked first) and `__native.call(op, args)` does the id-correlated round trip;
`window.LocalNotifications` and `window.Health` install the same impls as on
iOS, so they report `isSupported()` and the passkey shell's
Add-to-Home-Screen step is skipped. Their `notifications.*` and `health.*`
ops are answered (below).

### Passkey gets are discoverable in the shell (bd med-nt9p.19)

A passkey created inside the WebView (`FOR_APP` mode sets no web origin on
the Credential Manager request) is filed by Google Password Manager as an
**app** credential: GPM lists it under the bare account label, and no
`get` carrying `allowCredentials` ever matches it (the sheet falls back to
"another device", or Credential Manager throws `NotReadableError`), while a
discoverable get finds it. Chrome-created passkeys are web credentials and
match either way. So every `get` in the cloud shells goes through
[`web/cloud/js/passkey-get.js`](../web/cloud/js/passkey-get.js), which, only
when `window.wgNative` is the bridge (same detection as `native/index.js`),
sends `allowCredentials: []` and retries `NotReadableError` (1 s, 2 s, 4 s).
Callers: the post-create PRF probe in `signup.js` / `claim.js` (`prfProbe`,
which then requires the returned `rawId` to be the one just created), cold
unlock / session renewal (`unlock.js`) and account delete. The rpId is the
account host, so the sheet lists only that account's passkeys; the server
still verifies the asserted credential belongs to the account
(`login/finish`, `DELETE /api/account`). On web and iOS the request is
unchanged and sent once.

Device logs showed the probe right after create fails once every time
(`NotReadableError`, sometimes `NotAllowedError`) and succeeds ~1 s later;
what broke the claim was a tap landing as the Credential Manager sheet closed,
which started a second `register/begin` + create mid-backoff ("A request is
already pending"; finish then 400'd on the superseded challenge). So under the
bridge: the probe waits 1.5 s after create and also retries `NotAllowedError`
once (it is also a user cancel, so the sheet reopens at most once;
`NotReadableError` keeps 1/2/4 s), and `passkeyCeremony` (signup, claim/recover
enrollment, cold unlock) holds one ceremony from begin to finish — a steady
busy step with no button and no intermediate errors, extra taps dropped — and
turns a browser error into one plain message whose button restarts with a
fresh begin.

### Passkey diagnostics log (bd med-nt9p.22)

Inside the shell only, every passkey ceremony is logged so a failure on a
real phone can be pasted into a bead. [`web/cloud/js/passkey-diag.js`](../web/cloud/js/passkey-diag.js)
(the same shell detection; on the web it returns before doing anything, and
iOS logs the same entries to its own shell — docs/ios.md, bd med-w6gx.24) posts one `diag.append {entry}` per server step (`register/begin`
/ `finish`, `login/begin` / `finish`, `account/reauth` / `delete`: HTTP
status) and per `navigator.credentials` call — `create`, `get`, or the
post-create `probe`, one entry per retry attempt: ms since the ceremony's
begin, page path, rp id, the caller's `allowCredentials` length (the shell
sends `[]`), userVerification, residentKey / authenticatorAttachment, PRF
requested; then ok + a 3-byte SHA-256 tag of the rawId, whether it is in the
caller's allowlist, PRF length — or the error name and message. Never logged:
credential IDs, user handles, PRF output, challenges, invite tokens, URL
fragments. The shell ([`Diag.kt`](../android/app/src/main/java/com/example/medtracker/Diag.kt),
`DiagTest`) timestamps each entry, redacts it at write time like the spike
(base → `<base>`, account label → `<sub-xxxxxx>`, cert hash → `<cert>`) and
keeps the last 200 lines in its own SharedPreferences file, so the log
survives reloads, kills and Switch account (not *Clear storage*). It also logs
the WebView's WebAuthn mode (`for-app` …) whenever it creates one.

**Copying it:** long-press the launcher icon → **Copy diagnostics**, or
**Copy diagnostics** on the load-error screen (N4). The clipboard gets a header (app version + versionCode, Android
version / SDK, device model, WebView package + version, the credential and
autofill providers where Android exposes them, WebAuthn mode) followed by the
log; paste it into the bead.

### Reminders: local notifications (bd med-nt9p.7)

WebView has no Web Push, so reminders are exact local alarms from the
client-computed horizon — the twin of iOS
([`Notifications.kt`](../android/app/src/main/java/com/example/medtracker/Notifications.kt),
[`ios/App/Notifications.swift`](../ios/App/Notifications.swift)). No web or
server change, no FCM. The page (`web/cloud/js/reminders.js`) sends the same
replace-all list it sends on iOS — at most 64 rows `{fireAtUnix, title, body,
section, url}`, the last one the "Open the app to keep reminders running" notice.

- **Ops:** `notifications.permission` / `requestPermission` → `granted`
  only when **both** grants exist, else `default` (or `denied` once the
  notification prompt was refused); `schedule {items}` → how many alarms are
  armed; `test` → one notification now; `openSettings` (no args, bd
  med-ckm5.16: the denied note's *Open Android Settings*, web #1218) → the
  app's notification settings, then *Alarms & reminders* while that is
  missing too (straight to it when notifications are on), replying
  `permission()` once the user is back.
- **Enable** (Settings → Notifications) walks both system grants: the
  `POST_NOTIFICATIONS` prompt (or the app's notification settings once it was
  refused), then *Alarms & reminders* (`ACTION_REQUEST_SCHEDULE_EXACT_ALARM`;
  `SCHEDULE_EXACT_ALARM` is off by default for new installs on Android 14+).
  The reply waits until the user is back from each screen: a resume counts
  only after a pause that followed the open (`ReturnGate`, bd med-nt9p.56),
  so the resume right after the permission dialog never answers for the
  Alarms page it just opened. `USE_EXACT_ALARM`
  is not used (Play keeps it for alarm and calendar apps).
- **Schedule** cancels the previous alarms, stores the rows in app-private
  storage (plaintext, like iOS's pending requests; capped at 200) and arms
  **one** `setExactAndAllowWhileIdle` alarm at the next row; when it fires it
  posts every row now due and arms the next. Doze rate-limits allow-while-idle
  alarms per app, so same-time reminders share one wake and a late wake still
  posts what it missed (rows missed by over an hour, e.g. while the phone was
  off, are dropped). A new list keeps a stored row that came due at most 5
  minutes ago, has not rung and whose tag the page still names, in `openTags` or
  among its items (bd med-9chj): Android fires an alarm set again some 5 s later
  at the earliest, or once a starting app's main thread is free, and a list in
  between used to drop the dose. Limits: tracker reminders are not in `openTags`; a dose snoozed, or a
  workout moved to later the same day, in those seconds still rings for its old time;
  a dose taken within about 2 s before the late ring rings briefly and clears itself
  (med-ldz3); a page that gets no `shell.ops` answer within 3 s sends no `openTags`:
  the due dose is dropped and nothing is cleared, so the reminder of a taken dose stays
  until the next complete list (med-409x). After the clock is set back, the "has rung" mark is lowered
  to the new time, so later doses ring at theirs; a dose that rang less than 30 minutes before the
  clock reaches its time again stays quiet, any other rings again (bd med-wxc5). Limits: a dose that comes
  due more than 5 s before Android tells the shell of the change is missed; when the phone restarts
  after the clock was set back, or starts with a wrong clock that is corrected later, a dose that rang in the
  hour before can ring again. An automatic correction by more than 5 s counts as "set back" too.
  A ring under a version without this rule is not known: updated and set back within the 30 minutes, the dose can ring again.
  Set back in the seconds between a widget Undo and its ring, it can ring twice. A list that names a dose only
  as a passed item was built before its time: a reminder that has rung by then stays in the
  shade (bd med-yrpo). So a dose taken in the app while such a list waits keeps its reminder
  until the list built after the take arrives, however long the busy app holds it; if the app
  dies before that, until the next start. A slot with two doses, one taken, rings late with both names; a dose
  taken on another device and not pulled yet rings; a row the phone never stored (dose
  created seconds before its time) has no first ring; switching to Telegram only in
  those seconds still rings once here. Without notifications it stores the rows and arms
  nothing; without *Alarms & reminders* the alarm is inexact (see Direct
  Boot below) and `schedule` still answers 0. Granting either later re-arms,
  as do a reboot and an app update (alarms survive neither). An update also empties
  the shade (bd med-7o4h): the new version's first process, which Android starts by itself, puts back the
  reminders with a tag that were in it (`shown` in the reminders file), silently and once per
  update (`restoredFor`). A swipe, a tap, a button and the page's `openTags` take one off that list. The first
  update from 1.0, which kept no such list, goes by the stored rows that rang since the boot, a week back at most (as long as the page keeps a dose open): it may
  bring back one swiped away, and misses one whose row a later list from the page has dropped. Notifications post on the high-importance
  **Reminders** channel; switching that channel off counts as `denied`, and
  Enable opens its settings.
- **Full phone (bd med-ehnp, med-sph6):** Android writes a settings file beside the old one;
  without room the new list is only in memory and the next process reads the old one: a taken
  dose, or the vault that was left. So the app keeps a 1 MB spare file (`no_backup/spare`, made while more than
  32 MB are free): when the list, the "has rung" mark, the shown reminders or `clear` is refused, the spare is
  deleted, Android writes again its own safe way, and the spare takes the room back
  ([`FullDisk.kt`](../android/app/src/main/java/com/example/medtracker/FullDisk.kt)). `clear` deletes the
  list's file when even that fails. An account or mode change is stored the same way, else the next
  start opens the vault that was left. Limit: a phone that was already full when this version came has no spare,
  and something else can take its room first; then the old list stays on the disk, whole, as before. A button press doesn't
  use the spare: it is refused and the reminder stays (bd med-5zu8).
- **Battery use "Restricted" (bd med-nt9p.78):** Android then holds the alarm
  until the user lifts it, exact grant or not. `notifications.restriction` →
  `{restricted, canOpenSettings}`: `restricted` is
  `ActivityManager.isBackgroundRestricted`, `canOpenSettings` whether Android
  has a screen for the next op. `notifications.openRestriction` opens the app's
  battery page (`android.settings.VIEW_ADVANCED_POWER_USAGE_DETAIL`), else its
  details page, and replies `true` once launched (not on return), `false` when
  neither opened. No event: the page reads the value again on every return. No
  battery-optimisation permission is asked for: ordinary optimisation does not
  hold allow-while-idle alarms. The RESTRICTED standby bucket is left out on
  purpose: with *Alarms & reminders* allowed our alarm is on time in it,
  without it the day's second reminder waits up to 24 hours, but
  `notifications.permission` already reports that grant and opening the app
  lifts the bucket. Phone makers' own battery managers do not report here
  (Known limitations).
- **Before the first unlock (Direct Boot, bd med-nt9p.57):** the `Fire` and
  `Rearm` receivers are `directBootAware` and `Rearm` also takes
  `LOCKED_BOOT_COMPLETED`, so after a reboot (e.g. an overnight OTA) the
  alarm is armed while the phone is still locked and reminders post on time
  instead of at the first unlock (or never, past the one-hour stale cut).
  After a reboot AlarmManager refuses exact alarms for a while even with the
  grant (`canScheduleExactAlarms()` false, `setExactAndAllowWhileIdle`
  throws — before the unlock and still at `BOOT_COMPLETED` on the API 34
  emulator), so `arm()` falls back to an inexact `setAndAllowWhileIdle`
  alarm whenever exact is refused: late by at most ~¾ of the time left to
  the slot, at once when already due. The next arm (each post, each app
  open) tries exact again.
  For that the `reminders` prefs file — and only it — lives in
  **device-protected** storage (`createDeviceProtectedStorageContext()`);
  the account host prefs, lock, invite slot, Health Connect anchors and all
  WebView/vault data stay credential-encrypted. Upgrade: the first
  `store()` call after an unlock moves an existing credential-encrypted
  `reminders.xml` over with `moveSharedPreferencesFrom` (deleting it there);
  once moved it is a no-op, and a failed move retries. A tap on a reminder
  posted while locked asks for the unlock first (`MainActivity` is not
  direct-boot aware — the WebView and the vault need it), then opens as
  below. Backup rules are include-only on credential-encrypted domains, so
  the device-protected file is never backed up.
  **Privacy:** the schedule rows (account host, title, body — medication
  names at *Detailed* — and the `url` with medication ids) are readable on a
  rebooted, still-locked phone by anyone who can read app storage below the
  OS (root, forensic tools) — not by someone merely holding it. That is the
  same text the posted notification puts on the lock screen anyway; no
  vault data or keys are in it.
- **Tap** (bd med-nt9p.52, twin of iOS med-w6gx.20) opens the row's `url`
  (`reminderDeeplink`: `/?action=medication_confirm&ids=…&scheduled=…` for a
  dose → its take sheet, else `/?tab=<section>`).
  [`ReminderPath.kt`](../android/app/src/main/java/com/example/medtracker/ReminderPath.kt)
  allowlists it like `sw.js reminderOpenUrl`: a same-origin `/?…` path, keys
  `tab`/`action`/`ids`/`scheduled` only, URL-query-safe characters, else
  `/?tab=today`; a row without `url` (older web build) opens
  `/?tab=<section>`. An open page gets `history.replaceState` +
  `window.handleDeepLinks()`; otherwise the vault loads on the path. A tap
  under the lock opens after unlock; another vault's tap is ignored.
  The shell never rewrites the url or adds a target (bd med-wi09.7): a stale
  tap gets the web's answer — a dose already logged says so in the take
  sheet and offers no Take (an account first asks for changes from other
  devices, 3 s at most, bd med-mjlb), a slot that no longer has a dose shows the Meds timeline's
  MT6 "out of date" note (`app.js handlePushAction`, `slotDoses`).
  Switching account clears the previous account's alarms; the newly opened
  page schedules its own.
- **Not in v1:** Confirm/Snooze actions. The web copy around the toggle still
  says iPhone/iOS Settings.

### Today widget (bd med-3p2h.2, med-3p2h.3)

A home-screen widget, 4 x 2 and resizable to 2 x 2 or taller, with today's open doses
([`TodayWidget.kt`](../android/app/src/main/java/com/example/medtracker/TodayWidget.kt) stores, draws
and re-arms; [`WidgetList.kt`](../android/app/src/main/java/com/example/medtracker/WidgetList.kt) is
the grammar and the pure list → frame function; states WD1-WD16 in
[`screens-meds-widget.html`](design/claude-design/ui_kits/app-v2/screens-meds-widget.html)). A
tap beside the button opens the app on Today.

- **`widget.set {v: 1, generatedAtUnix, timeZone, fixedZone?, rules, days}`** → `{stored}`. `stored: false`: no
  widget on the home screen, or this vault has sent no `notifications.schedule` since the last
  clear, or the phone has no room for the list; nothing is kept, the old list included, so a full
  phone shows "Open the app to see today's doses" until a list fits (deleting needs no room; storage that refuses to
  delete and to write alike can bring the old list back with the next process). Any breach of the grammar, or a list older than the stored one, answers
  `refused` and the stored list stays. A stored list more than 5 minutes ahead of the phone's clock
  (the clock was corrected since) refuses nothing: the next list is taken. Unknown item kinds are
  skipped.
- **Store:** `shared_prefs/widget.xml` holds medicine names in plaintext, so it is in
  credential-encrypted storage (nothing opens it before the first unlock), outside the backup
  rules, and exists only while a widget does. Removing the last widget deletes it, also at the next
  app start when that broadcast was missed; `Notifications.clear` deletes it and redraws every
  widget as "Open Med Tracker"; a widget that fails there never stops the wipe. The first
  `notifications.schedule` after that redraws them as "Open the app to see today's doses", until the list comes. Logs carry the state, counts and times only.
- **Take** (from a dose's time on) saves the press for one minute in `shared_prefs/widget-presses.xml`; **Undo**
  (ignored in its first second) only forgets it. Then it goes through `Notifications.press`, the
  notification buttons' path, with the time of the tap: never the vault, the page, the network or a second
  queue. It goes earlier when the app is in front and asks for the presses, after a boot, when the last widget is
  removed, or when the clock was set back. The row leaves once the press is on the queue's disk; until a
  newer list arrives the widget counts the dose as taken. A list of the same second as the page's acknowledgement does not end
  that; if it still has the dose open, the shell asks the live page for one more list a second later. A reminder of exactly those doses does not ring in the minute.
- **Undo after such a silent reminder** (bd med-3p2h.9): the saved press keeps the row, and Undo puts it back among
  the stored reminders as due now, so the reminders' own alarm rings it once, also after an app restart. Not when
  the page has a reminder for those doses within the next minute (that one rings), nor when one of its
  doses was taken elsewhere since (its text names that dose too; the rest waits for the next repeat). A phone restart ends the minute: the Take is handed over.
  A phone too full to note the silenced reminder rings it at its time instead; once the minute is over a Take that waits for room keeps it silent.
- **Phone full at the end of the minute:** the press stays with its time, the row says "phone full, not
  saved yet" (past midnight too, and never "All done today" with it), and every later hand-over tries
  again. So does a Take that finds the queue at its 50: no other press is dropped for it, the row says "open the
  app to save it", and the next acknowledged press makes room. It ends when a hand-over works, a new list has the dose taken or skipped, or the vault is
  closed or another one opened; never by age. **Full at the tap:** nothing is saved, the dose stays open and the app opens on it.
- **Log** (four hours after the dose's time, or from 40 waiting presses on: the queue drops its oldest at 50)
  opens the app at the dose's link and writes nothing.
- **Store of the presses:** same storage and backup rules as the list. Only `Notifications.clear` deletes a
  press that is still waiting; dropping the list, a full phone and removing the last widget do not.
- **Acknowledged Takes:** noted beside the list before they leave the queue. A note that cannot be written leaves
  them there; the page's next replay of the same press writes nothing. A Take
  the page refuses (`refuseReason`) counts nowhere on the widget and leaves the queue without a note.
- **Honest states:** a list that does not cover today or was made for another time zone shows "Open
  the app to see today's doses", without names or a count. Zones compare by their rules: the page
  and Android may name one zone differently.
- **`fixedZone: true`** (the zone is the vault's own; nearly every list): the widget uses the list's
  zone for everything, "Updated" included, and never compares it with the phone's. A zone Android
  does not know reads as out of date. Absent or `false`: the phone's zone must match, as above. Any
  other value, `null` included, refuses the list.
- **Redraw without the app:** one inexact `setAndAllowWhileIdle` alarm at the next moment the frame
  changes, `TIMEZONE_CHANGED`, `TIME_SET`, and every 30 minutes as a backstop.
- **Known limit, text size:** after a change of the phone's text size the widget keeps its old layout until the next
  redraw (the next dose boundary, an app start or some 30 minutes); until then a name can be cut off above its Take button.
- **Known limit, time zone:** a change of the phone's time zone in the Undo minute can leave the widget without a
  usable list; the saved Take is then handed over at the next app start or 30-minute update, later than the minute but with the time of the tap.
- **Colours** follow the phone's theme (`res/values*/widget.xml`); the app itself stays dark only.
- **QA:** `android-qa` scenarios `today-widget` and `widget-take`, on the debug-only `QaWidgetHost` instead of a launcher.

### Native push (FCM) (bd med-erq1.5)

The relay's content-free wakes (`inbox-wake`, `dry-queue`, `transfer_claimed`;
`internal/cloudserver/nativepush.go`) reach the shell over FCM, twin of the
iOS APNs bead med-erq1.4 ([`Push.kt`](../android/app/src/main/java/com/example/medtracker/Push.kt)).
Reminders stay local notifications (above).

- **Config:** no `google-services.json`, no google-services plugin: `App`
  initializes Firebase from `BuildConfig.FIREBASE_*` (the four repo
  variables in [Owner setup](#owner-setup-github--settings--secrets-and-variables--actions)).
  Unset — forks, PRs without them, android-qa — means no FirebaseApp at all
  and `push.token` answers null. Auto-init is off: no token exists until an
  account page asks.
- **`push.token {}`** (account mode only; local mode answers
  `unsupported`) → `{platform: "android", token}`, or null without Firebase,
  without the notification grant, or when FCM fails. Diag logs a 4-byte
  SHA-256 fingerprint, never the token.
- **Page event** `wg:native-push {kind}` on `document`, cancelable: `token` on
  `onNewToken` and when notifications become allowed (the page registers
  again); a wake kind only while the activity is in front, on an account
  page. A wake counts as taken only when the page cancelled it
  (`NativePush.onWake`'s listener returned true; cloud-boot.js installs them
  after unlock) — no listener (/unlock, a failed load or boot) means the
  notification instead (bd med-erq1.10, twin of iOS #1307). The page drains
  the inbox / refills the horizon (web med-erq1.3).
- **Otherwise a notification:** the server sends a notification block with
  the fixed text, which the system shows while the app is in the background
  or killed (Reminders channel, the reminders' icon). A message that reaches
  `PushService` with the app not in front posts the same fixed text itself
  (tag = kind, the same tag the server sets: one shade entry per kind). Tap
  opens the app home. No WorkManager drain: only
  the unlocked page has the key.
- **`transfer_claimed`** (bd med-r1j2.15, server med-r1j2.9): a device claimed
  an add-device slot. Its own title, "Approve the new device?", body "A new
  device is waiting · approve it before the code expires" (`Push.text`, the
  server's `nativeWakeTitleFor`). cloud-boot does not take it, so it is
  posted even in front, like the web. Its tap — the shell's notification
  (launcher intent + extra `kind`, `CLEAR_TOP|SINGLE_TOP`, one PendingIntent
  requestCode per kind so a later wake never rewrites it) or the server's
  block (FCM delivers the launcher intent + `CLEAR_TOP` with the data payload
  as extras, no click action; `MainActivity` is `singleTop` so that reaches
  the live activity's `onNewIntent` instead of recreating it and losing the
  page's in-memory flow) — opens `https://<account host>/?tab=settings&page=add-device`
  (`Push.tappedPath`, then `openPath` like a reminder tap: the open page's
  router warm, a load cold, deferred behind the app lock). Only the open
  account's host; nothing in local mode or on a Recents relaunch. The other
  kinds' taps still open the home.
- **QA:** `android-qa` scenario `push-wake` (claims the invite: dispatch it
  alone) checks the op gates, null without Firebase, and a fake message via
  the debug-only `QaPush` receiver in front (page event, no notification) and
  in the background (the notification); `transfer_claimed` acked in front
  (nothing posted), tapped from the shade in the background (Add a device's
  "not open here" state) in both posting orders against `dry-queue`, and a
  server-style launch (`am start` launcher + `--activity-clear-top` + kind)
  over a live flow (same page, flow resumed). A real FCM delivery is unproven and not part of the
  [Owner checklist](#owner-checklist): builds carry no FCM until med-erq1.7 sets the `FIREBASE_*`
  variables.

### Health Connect import (bd med-nt9p.8, med-nt9p.9)

The twin of the Apple Health import ([ios.md](ios.md)): Health Connect → the
page → the encrypted vault, like a hand-entered reading. The opt-in
write-back (epic med-8f4s, "Also write my entries", off by default; shell
side bd med-8f4s.2, .7, .9) copies blood pressure entries (with the pulse you noted),
weight entries, and the workouts you complete in the app (start, end and type only,
no exercises, sets or weights) added or changed on this phone into Health Connect, disclosed as the `health-write-back`
privacy-manifest row; the rationale screen
(`PermissionsRationaleActivity.kt`) states both. Health
Connect is part of the Android 14 framework, so there is no provider app to
install; on Android 12/13 the app reports it unavailable (see the top of this doc). [`HealthConnect.kt`](../android/app/src/main/java/com/example/medtracker/HealthConnect.kt)
answers the same `health.authorize {types, write?}` / `health.query {type, anchor,
limit}` (and `{type: 'sleep', from, to}`) ops as `ios/App/Health.swift` with
the same sample shapes (`bp` `{uuid, start, systolic, diastolic}`, `weight`
`{uuid, start, kg}`, `sleep` `{uuid, start, end, value, source, tz?}`,
`workout` `{uuid, start, end, activity, duration, hr?, energy?, distance?}`,
`hr` / `spo2` `{uuid, start, value}`, `steps` `{day, steps, tz}`),
so `web/cloud/js/health-import.js` and `web/domain/healthimport.js` run
unchanged (same `-hk-<uuid>` / `sleep-hk-<day>` record ids and `source:
'apple_health'` marker — the existing shapes, which every client already
reads). The Settings row reads its name ("Health Connect") and access hint off
the capability (`window.Health.label` / `accessHint`, `native/health.js`).

- **Permissions:** `READ_BLOOD_PRESSURE`, `READ_WEIGHT`, `READ_SLEEP`,
  `READ_EXERCISE`, `READ_STEPS`, `READ_HEART_RATE` (its own kind and a
  workout's average), `READ_OXYGEN_SATURATION`, and a workout's totals
  `READ_TOTAL_CALORIES_BURNED`, `READ_DISTANCE`, plus
  `READ_HEALTH_DATA_HISTORY` (asked with the read types only where Health
  Connect offers the feature; a later grant is picked up by the import's off/on
  rescan) — the Play declaration must list exactly these. An unknown type:
  `authorize` ignores it, `query` rejects. `health.authorize` requests the missing ones (a runtime
  permission dialog on Android 14) and answers `true` whenever Health Connect
  exists, `false` when it doesn't (work profile, no service); like HealthKit, a
  denied type just returns no samples.
- **Opt-in write-back (med-8f4s.2, med-8f4s.7, med-8f4s.9; iOS twin med-8f4s.10):** `WRITE_BLOOD_PRESSURE`,
  `WRITE_WEIGHT`, `WRITE_HEART_RATE` and `WRITE_EXERCISE` join that Play declaration before the containing Play upload
  (owner task med-0xad.8, still required before upload). `health.authorize {types, write: ['bp', 'weight', 'hr', 'workout']}`
  asks for reads and writes in one sheet; omitting `write` stays read-only.
  `health.writeAccess {types}` reports the actual granted write kinds, including
  partial grants, plus `supported: ['bp', 'weight', 'hr', 'workout']` even when a kind is denied.
  Older shells omit `supported`, which the page treats as BP/weight support.
  The same shell build adds `readableFrom` and `health.write {entries: [body, ...]}`
  (med-8f4s.13). The batch validates each body and its kind's permission, then
  inserts all valid records in one Health Connect call. Its ordered reply contains
  `true` or that body's error string; a failed insertion rejects the entire call
  so the page keeps its pending ids. Legacy single writes keep their existing
  result and upsert semantics. The batched web drain (med-8f4s.15) follows both
  shell twins and ships in their containing store batch.
  `readableFrom` is zero only with `READ_HEALTH_DATA_HISTORY` actually granted;
  otherwise each access check reports a conservative **now minus 30 days**,
  even with write-only/empty grants or an unavailable optional history feature.
  The shell keeps no grant-date state: Health Connect resets its own anchor
  after all permissions are revoked, which can happen while the app is stopped.
  A remembered older date could then allow Copy beyond the readable dedupe window.
  Without history permission, Copy therefore covers the last 30 days from today,
  rather than 30 days before an inferred first grant. Grant history to copy older
  entries. The bound applies when planning Copy or retrying a read-blocked kind;
  already queued ids retain their completed dedupe snapshot. This bound restricts
  Copy eligibility, not import queries. See the
  [Android historical-read contract](https://developer.android.com/health-and-fitness/health-connect/read-data#read-data-older-than-30-days).
  A store/access error rejects rather than pretending access
  was refused. `health.write {type, id, version, at, systolic?, diastolic?, kg?, bpm?}`
  inserts a manually entered BP/weight/pulse with `clientRecordId = id` (vault id,
  or the supplied `<bpRecordId>/pulse` verbatim for pulse)
  and `clientRecordVersion = version` (committed clientTs). Health Connect
  upserts a higher version and ignores an older one. Android 14 also accepts
  equal-version replays, so each committed version carries the same values.
  A pulse is one heart-rate sample with both record endpoints at the BP timestamp
  (AndroidX 1.1.0 allows equal endpoints). Clearing the pulse removes that separate record; deleting the BP removes
  both identities. Denied heart-rate access holds only pending pulses, leaving BP
  and weight free to write. A later grant drains the existing ledger; older readings
  follow their next edit, with no historical pulse backfill.
  `health.write {type: 'workout', id, version, start, end, activity}` writes an
  `ExerciseSessionRecord` with that same manual provenance and client identity/version.
  The final span and type come from the page: numeric activity **50** maps to the SDK's
  `EXERCISE_TYPE_STRENGTH_TRAINING`, **3000** to `EXERCISE_TYPE_OTHER_WORKOUT`;
  unknown, missing or malformed types and non-increasing spans reject. Numeric strings
  and fractional timestamps reject rather than silently coercing. The shell adds no
  title, notes, segments or laps, and writes no calories, distance or heart rate for it.
  Plans are strength; ad-hoc sessions are strength only with nonempty, all non-cardio
  tagged exercise logs, otherwise other. Names and per-set details stay in the app.
  The web owns eligibility and span limits; the shell does not infer them. An open,
  skipped or zero-length session is never mirrored. Denying exercise write access holds
  only workouts; BP, pulse and weight continue. A later grant can drain eligible queued
  local changes, with no switch-on backfill or writes caused by passive sync. A workout
  completed on another device is not mirrored by this phone.
  Workout reads drop only this package's sessions carrying a `clientRecordId`, before
  building samples, while raw read counts and changes anchors still advance. Foreign
  sessions and unmarked same-package fixtures remain importable. Workout averages stay
  scoped to the imported session's own data origin; no blanket heart-rate filter is added.
  `health.delete {type, id}` deletes by our package's client identity only;
  an unknown id is a successful no-op. A Health Connect UUID from an imported
  reading is never used as a deletion target. Both write/delete reject
  `denied` without the kind's write permission. All three ops run in both modes,
  only while the page is open.
- **No echo imports:** scan and changes pages exclude records only when their
  origin is this package **and** they carry a clientRecordId. Records from other
  apps and our debug writer's records without that marker still import. Raw
  `returned`, anchor and `more` are preserved even when a page emits no samples.
- **Upgrade from the .8 build:** it answered `authorize` for sleep/workout
  without asking, and the page recorded all four kinds as asked
  (`wg.health.asked`), so the web re-ask never fires. The shell keeps its own
  record of requested kinds (SharedPreferences `health`/`asked`); the first
  `query` of a kind it never requested asks, in one dialog, for every such
  kind. On a fresh install `authorize` records them, so this never re-asks.
  An update that adds kinds (steps/hr/spo2, med-0xad.3) asks once the same
  way; the asked set is persisted, so a denial is not re-asked.
- **Anchor:** `hc1:` + a Health Connect Changes token. No anchor reads from
  the query's `from` (ms; the page sends 90 days back for `hr`/`spo2`), else the
  last **30 days** (without `READ_HEALTH_DATA_HISTORY` Health Connect returns
  nothing older than 30 days before the grant)
  and starts a token; later queries return only upserts since it. An expired
  token (unused for 30 days) re-reads the 30 days; known readings are skipped
  by id.
- **Deletions (bd med-w6gx.18.2):** a changes-mode reply for `bp`, `weight`,
  `sleep` and `workout` carries `deleted: [id]` — each `DeletionChange.recordId`
  through the same `uuid()` the imported samples use, so it names the
  `<kind>-hk-<uuid>` row the page wrote (for sleep it is only a trigger: a stage
  sample's uuid is derived from the session id). Scan modes (no anchor, expired
  token, `hc1s:` continuation) answer `deleted: []`; `hr`/`spo2`/`steps` replies
  have no `deleted` key, nor do the replies that never reach the anchor path
  (Health Connect unavailable, read denied, a sleep `{from, to}` window read). Not filtered by origin: our own writes were never
  imported, so the page finds no row for them. Two limits the page inherits:
  an **edit** in Health Connect is an `UpsertionChange` with the *same* id, so
  the page sees a known row and skips it — edits never propagate, only
  deletions do; and a token that **expired** (unused for 30 days) restarts as
  a scan, so deletions made in that gap are never reported.
- **Sleep:** each `SleepSessionRecord` becomes HealthKit-style
  `HKCategoryValueSleepAnalysis` samples, one per stage (sleeping/unknown → 1
  asleep, awake/awake-in-bed → 2, light → 3 core, deep → 4, REM → 5;
  out-of-bed dropped, like inBed), or one "asleep" sample for a session
  without stages; `source` is the writing app's package. A page answers every
  session overlapping the new ones ± 48 h with that `{from, to}` window, as
  Health.swift does. `tz` is `Etc/GMT±h` for a whole-hour end offset (the
  page needs only the offset), else the `+05:30` offset form — from the
  session's own offset, never this device's zone, so rescans agree.
- **Steps / heart rate / SpO2 (bd med-0xad.3):** `steps` is windowed, not
  anchored: `query({type: 'steps', from, to})` answers
  `aggregateGroupByPeriod(StepsRecord.COUNT_TOTAL, Period.ofDays(1))` over whole
  local days in this device's zone, one `{day, steps, tz}` per day with data —
  Health Connect dedupes across apps by priority, records are never summed.
  `hr` (`HeartRateRecord`, a series: one sample per point, uuid
  `<recordId>-<index>`, `value` bpm) and `spo2` (`OxygenSaturationRecord`,
  `value` = percent) are anchored like bp, but their scans page: about
  `limit` samples per answer (`more: true`, a `hc1s:` scan anchor) until
  drained, and only then the Changes token — a watch writes HR about once a
  minute. Sample JSON is built off the main thread.
- **Workouts:** `ExerciseSessionRecord`; `activity` is the
  `HKWorkoutActivityType` raw value (a small map in `hkActivity`; unmapped →
  3000, shown as "Workout") so the page's name table and strength rule apply.
  `duration` (active, pauses excluded), `hr` (average bpm), `energy` (total
  kcal) and `distance` (m) aggregate the
  session's own app over its window, each only when its permission is granted.
  Note: `energy` is *total* calories, iOS reads *active* energy.
- **Deleted in Health Connect** (bd med-w6gx.18.3; the shell side is
  med-w6gx.18.2): a changes-mode reply carries `deleted: [id…]` (the
  `DeletionChange` record ids). The page tombstones the matching BP, weight
  and workout rows and treats a sleep deletion as a trigger for a 30-day
  window re-read gated on this device's seen sleep days — the same rules and
  residuals as iOS ([ios.md](ios.md), "Deleted in Health"). An app entry is
  never touched; a shell without the key changes nothing. Android-specific:
  an **expired token** (unused 30 days) re-scans instead of reading changes,
  so deletions made in that gap are never seen; and Health Connect reports an
  **edit** as an upsert under the same id, which the import skips as known —
  edits made in Health Connect never propagate.
  **Retention (Archie 23697):** Health Connect's auto-delete (3 or 18 months,
  shortest ≈ 90 days) and an app's "delete data" on access removal also
  produce deletions. A BP, weight or workout whose own time (`measured_at`,
  workout start) is older than **80 days** when the deletion arrives is
  never removed here (`skip.old`, `DELETED_MAX_AGE_MS`), so retention never
  wipes the vault. Residue: a source app's data wipe that reaches readings
  newer than 80 days removes those here too. Sleep needs no rule: the seen
  set and the re-read only cover the last ~32 days.
  Sleep residues: when this store's longer night is the stored row and
  another store holds a shorter copy that was never written, deleting the
  night here tombstones the day for good, so the other store can't re-import
  it; and identical copies in two stores (one wearable writing both) are
  removed everywhere when deleted in one.
- **Foreground only:** reads run only when the page asks (unlock, return to
  the app); no background reads, no background permission.
- **Diagnostics (bd med-nt9p.59):** every `health.query` adds one line to the
  Copy diagnostics log — `health <kind> <scan|changes|expired-scan> read=<n>
  records=<n> more=<b>` (plus ` deleted=<n>` for bp/weight/sleep/workout),
  or `health <kind> denied` (no read access for that
  type), or the op's error. A kind that has never returned anything keeps no
  anchor, so it shows `scan` on every run.
- **QA:** android-qa `health-connect` writes a BP (plus steps, a heart-rate
  series and an SpO2 reading) through the debug-only `QaHealthWrite` activity
  (src/debug; its steps/SpO2 write permissions are debug-only), switches
  the import on, checks the bridge answers steps/hr/spo2 and the Vitals cards
  fill (screenshot `vitals-cards`), then — in a process Playwright never
  attached to — goes Home, writes a second one and returns, and asserts the
  shell logged a `health bp changes` read and the reading is in Vitals.
  Playwright must be detached for that: its focus emulation keeps an attached
  page "visible", so the WebView never fires `visibilitychange`.
  It then enables write-back (screenshot `health-write-hw1`) and checks the real
  page's BP/pulse create/edit/delete, pulse clear/restore and weight create/delete against Health Connect
  through the debug-only `QaHealthRead` activity. The reader bypasses our import
  filter; it proves one client identity, version conflict handling, no echo on
  scan/changes, idempotent delete, preservation of an imported store UUID and
  truthful partial write access after revocation, plus pending pulse retry after
  a heart-rate grant (screenshot `health-write-pulse-denied`). The rationale's
  approved pulse copy is captured in `pulse-rationale`. Release APKs contain neither
  reader nor writer. Real-phone permission/retry checks stay in
  `testscenarios/common/health-write-back.yaml`.
  B3 additionally inserts SDK weight/settled sleep, uses the existing explicit rescan to assert
  BP/weight/sleep source labels and dedupe, and keeps WRITE_SLEEP debug-only (details below).
- **Rationale screen:** `PermissionsRationaleActivity` answers Health
  Connect's `ACTION_SHOW_PERMISSIONS_RATIONALE` and Android 14's
  `VIEW_PERMISSION_USAGE` (activity alias), and links the privacy policy
  ([privacy-policy.md](privacy-policy.md)) at `https://<base>/privacy`, built
  from `BuildConfig.BASE_DOMAIN`; a build with no base domain (forks, local)
  shows the text without the link (bd med-ffuu.4).
- **Device check:** Settings → Health Connect on, allow all types; add a BP
  reading and a weight in Health Connect (or a fitness app) → they appear in
  Vitals; add one more and reopen the app → only the new one is added; deny a
  type → no samples, no error. A night and a workout recorded by a fitness
  app → the sleep day and the workout appear (sleep ~3 h after waking, once
  settled); updating from a .8 build shows one dialog for the new types.
  A reading missing from the app: open Health Connect → Data and access →
  Vitals → Blood pressure; it must be listed with its source app. If not, the
  source (e.g. Fit → Settings → "Sync Fit with Health Connect") never synced
  it; that sync is batched, not immediate. The Settings row's "Checked …" time
  moves on every app open, so it shows whether the rescan ran.

### Device check (CI debug APK)

**Historical — not an owner step.** The owner's checks are in
[Owner checklist](#owner-checklist).

Needs med-nt9p.14 deployed (server accepts the app's `android:apk-key-hash`
origin) and med-nt9p.19 (claim PRF-probe fix) for the claim to finish; a
claim failure before those is not a shell bug. Dispatch the workflow on the
branch (a PR run's APK has a throwaway key), install the debug APK, then with
a test invite: claim it in the app and unlock with a Google Password Manager
passkey; kill and reopen (back on the account, no first run); airplane mode,
kill, reopen (renders from the Service Worker); open an external link (leaves
the app); long-press the icon → *Switch account* (local mode with F1 open; reopening the
same account finds its data); an unknown account → local mode with F1 open
(no error screen); paste an already-claimed or garbage
invite → "Not your account?" at the top of the page → confirm →
local mode with F1 open → a valid invite claims (also after kill + relaunch while stuck).

## Agent QA harness (emulator) (bd med-nt9p.23)

[`android-qa.yml`](../.github/workflows/android-qa.yml) (manual dispatch only,
no secrets, separate from `android.yml`) builds a debug APK with the public
placeholder base `qa.test` and package `com.example.medtracker`, boots an
API-34 `google_apis` x86_64 emulator, and drives
[`android/qa/scenarios/`](../android/qa/scenarios) with Playwright for Android
([`run.mjs`](../android/qa/run.mjs); UiAutomator selectors for the native
screens, `device.screenshot()` for the full screen incl. bars and keyboard).
**Emulator results are discovery evidence, never sign-off** — the owner's phone
stays the acceptance device.

```bash
gh workflow run android-qa.yml --ref <branch> -f scenario=all            # or firstrun, native-screens, native-dark, native-lock, native-fontscale, back-exit, back-stack, claim-page, not-found, external-link, authn-probe, local-smoke, smoke, reminders-offline, local-visual, local-app, local-backup, local-spike, local-to-cloud, local-to-cloud-seamless, move-ops
# Also: core-local, meds-focus (testscenarios meds-focus-whole-slot) and offline-account (in all; offline-account claims its own invite, no retry); degraded-boot, update-banner, update-resume, eu-register, notifications-no-ask (standalone, one invite, no retry).
# B3: file-backup and local-lock (invite-free, in all); file-backup-age is standalone and adds encrypted export/restore. health-connect stays standalone.
# today-widget and widget-take are standalone: they move the clock (today-widget the time zone too, widget-take claims the invite).
# food-photo is standalone: it clears the app and checks the Food Photo and Gallery paths.
gh workflow run android-qa.yml --ref <branch> -f scenario=firstrun -f font_scale=1.3 -f dark=true -f landscape=true
gh run download <run-id> -n android-qa-<scenario> -D /tmp/qa             # then Read the PNGs
```

`core-local` (in `all`, between `local-smoke` and `smoke`) uses the golden local vault and real
Android keyboard/Back interactions. It adds a daily medication, takes it on Today, checks the
immediate Next up removal and Timeline's Taken time after reload; saves a known-calorie meal and
checks Food and Today totals; and edits 08:00/20:00 to 09:00/21:00 at 10:00, checking both taken
and untaken morning branches. The existing QA clock establishes the medication before 08:00.

`file-backup` seeds the complete golden fixture once, waits for its conversion, then navigates
to a plain local document before its baseline, export, erase and reloads. Leaving `?qa=` active
would reseed an empty store and invalidate the erase check. Settings exports with an empty
passphrase and the committed synthetic integration/token placeholders included; none of their
contents are logged. The actual DocumentsUI Save must produce a Downloads document whose bytes
are independently read, SHA-256 checked against the temporary export, decompressed and compared
to the complete canonical baseline. Temporary cache bytes alone never prove Save succeeded.
Settings' typed ERASE must leave empty collections and discard customized settings. A receiver-only
sentinel then makes replacement observable: the **same saved file** is chosen through the native
picker, the typed REPLACE confirmation offers no Merge, and all supported content/settings/timezone
must return after reload with the sentinel gone. A corrupt document picked through the same native
chooser must be refused without changing the receiver, including after reload. There is no injected
File/DataTransfer fallback. Comparisons exclude only the per-export `exported_at` envelope and
`protection.last_backup_at` stamp; every supported data field and identity is compared. Legacy
`vitals.stress` is ignored by the vault codec; its supported passthrough blocks remain compared.
This tests a backup file, whose documented product contract is Replace-only (catalogue ruling17664/17666).

`local-lock` requires a disposable emulator with no secure device credential. It sets PIN1234,
checks the native `lock.status.available`, enables App lock through Settings' real credential
check, then tests Home/return, native N3 concealment, cancellation without a prompt loop, explicit
Unlock retry, a wrong PIN, and a correct PIN with medication records intact. Its `finally` clears
the PIN even if an earlier UI step fails, switches the app lock off through the real control,
and verifies the native credential is unavailable, no enabled lock preference remains, the app
is foreground and the unchanged radio state matches the start. Cleanup failure fails the scenario.
Run42169457478 demonstrated the complete flow with authenticated disable, an empty cleanup-error
ledger and native `available:false` / `on:false`; `local-lock` therefore joins `all` after
`file-backup`, before `smoke` (the invite owner) and `reminders-offline` (still last).
System credential and wrong-PIN captures are black under Android's secure-window capture policy.
The scenario checks the systemui/settings package and records the field resource before typing, plus the
native state and detached WebView; the cancelled N3 and final app-lock-off screenshots are visible.

`health-connect` extends its existing SDK fixture with WeightRecord and a completed SleepSessionRecord
ending more than three hours before import. READ/WRITE grants come from the provider diagnostic,
not just `pm grant`; SDK insertion IDs and native time bracket each fixture. Import uses the
existing explicit toggle rescan on a real-clock plain page, then matches provider UUIDs/values and
the distinct sleep day, checks BP/weight row source labels, sleep's per-day source aggregation,
unlabeled BP/weight manual entries, a hand-authored non-Health sleep day-row comparison, and rescan
deduplication. The day row uses an unused canonical day ID because legacy conversion labels all
non-Health legacy sessions Mi Band; this fixture does not claim a manual Sleep editor. The accepted stand-in is **same package,
SDK-assigned dataOrigin**, with a null clientRecordId. It cannot prove another app's actual origin,
real-user Health data or the system permission sheet. WRITE_SLEEP is debug-only; production
writable kinds are unchanged. The integrated .15 Copy/quota/poison/partial-grant cases remain in
this owning suite. These explicit-rescan assertions make no native foreground-delivery claim
about the separate non-gating med-jyxy gap.

`offline-account` runs in `all` just before `smoke` and does not retry: in `all` the workflow mints
it its own invite (`QA_CLAIM_URL_OFFLINE_ACCOUNT`, bd med-nt9p.72; `run.mjs` hands a scenario its
`QA_CLAIM_URL_<NAME>` when set, else the run's invite), dispatched alone it claims the run's. It imports
the populated golden vault, requires its snapshot upload to be acknowledged, warms every named
section and the real service worker, then enables airplane mode, disables wifi/data and force-stops the app.
A plain account relaunch must render the saved rows (including Food DB, workout plans/equipment,
BP, weight, sleep, diary and settings), with each cached section under 5 seconds on this emulator
(below the sync engine's 10-second fetch timeout). It writes a note offline, reloads to prove local
durability, restores the prior radios in `finally`, and requires the queued write's server ack after
reconnect. This is emulator coverage, not a physical-phone latency or vendor-compatibility claim.
The zero-network check counts account-host requests **received by tlsfront** from before cold launch
through the offline checks, including initial navigation and service-worker requests; failed fetch
attempts seen after CDP attach are recorded separately and do not fail the scenario.

`update-banner`, `update-resume` and `degraded-boot` are account-only, dispatch-only and never retry. Their existing
workflow setup builds two real cloud executables from the same source, using Go overlays to stamp
HTML asset fingerprints and worker bytes as deployment does. Settings uses the fixture build stamp
so A/B differ despite sharing one source commit (deployment uses the short git SHA). `bundles.json`
retains both stamps and SHA-256 hashes of the stamped files and binaries. The TLS front owns the
serial A→B backend restart at the same address; it keeps the disposable DB/session environment,
account origin, CA and receipt stream intact. Its B2 control listener binds **127.0.0.1:8766 only**
and exists only when `-cloud-a`/`-cloud-b` are supplied. It is runner tooling, not an app endpoint.
For `local-to-cloud-seamless`, a separate runner-only control binds **127.0.0.1:8767 only** when
`-move-fault` is supplied. It temporarily returns 503 for the disposable account's sync bootstrap
reads; the scenario verifies the error and retained stash, releases the fault, and retries pickup.

`update-banner` asserts matching A is quiet, a real native force-stop/relaunch after the server
switch to B produces one notice (before any synthetic check), and repeated checks deduplicate it.
Later hides the settled notice, and a new A document with B already waiting still shows one notice
(state C). The real Reload must activate B with exactly one new document, including after the
two-second fallback window; Settings, build meta, fingerprinted cached assets and controller state
must identify B, with the saved note intact. `update-resume` deploys B while A is open and requires
one notice present after a real three-second Home/return, a version request after return, trusted
hidden then visible events and no synthetic event for that step. These scenarios and degraded-boot disable Playwright's focus emulation in its own
session before it attaches; that emulation otherwise suppresses page visibility changes. Earlier
run42161115363's missing events were observed with focus emulation enabled, so do not establish a
native gap. The device check below remains pending. Local mode is bundled and outside this account
update flow; Play-installed updates remain a manual real-device check. This does not implement or
deploy local-mode OTA.
The dismiss-during-install race stays covered by the owning update-check logic suite; the native
run dismisses after B reaches waiting and does not claim that race as device evidence.

**Physical Home visibility check (med-jyxy)** (historical, needs a debug APK and
USB; not part of the [Owner checklist](#owner-checklist)): Download the `android-visibility-debug-apk` artifact
from an `update-resume` Android QA run and install its placeholder `com.example.medtracker` debug
app on a test phone. This is a separate QA install, not a Play update; use no real vault data.
Open Only on this device and leave the page open. Connect the phone to a computer with USB debugging,
open `chrome://inspect/#devices` in desktop Chrome and inspect the WebView. In the console run:

```js
window.__qaVis = []; document.addEventListener('visibilitychange', e => window.__qaVis.push({state: document.visibilityState, trusted: e.isTrusted, at: Date.now()}));
```

Close the inspector, wait five seconds, press Home, wait at least three seconds, return to the app,
wait five seconds, and reconnect the inspector without reloading the page. Evaluate `window.__qaVis`.
Record the phone model, Android and WebView versions, APK run number, and full event list; the Home
cycle must contain a trusted `hidden` followed at least two seconds later by trusted `visible`.
Events around inspector disconnection/reconnection alone are not proof of the Home cycle. Preserve
the record for the med-jyxy acceptance check.

`degraded-boot` waits for the complete real A/B cache graphs, saves the good `/js/apishim.js`
Responses for each exact cache/key, evicts all copies, clears/disables the HTTP cache (the real SW
remains enabled), then opens a new document. The TLS front holds that exact request briefly so the
real waiting-worker update notice can mount, then returns **one 503**. The scenario requires its
receipt, one-shot consumption and actual tagged post-unlock import rejection in that same document;
the degraded banner must replace the update notice without an automatic reload. It restores the
original good bytes to their original generation/cache keys, disables actual radios, inspects a real
failed Food DB read, then taps Reload. Exactly one new offline B document must recover the saved
note through the real SW, with no account-host receipts. Radio state is verified and restored in
`finally`. Metadata/hashes, cache paths, document counts, diagnostics and screenshots are retained.
The real failed-read empty state must say “Some saved data did not load” / “Reload to fix.” and
contain no no-data copy. This uses the separately authorized shared fix med-31gk (#1597); B2
changes tests/fixtures only and does not alter product copy or weaken the invariant.

Playwright attaches to the shell's WebView on the runner (the CDP fallback is
not needed). The emulator is flaky right after boot (Play services restarts can
kill the app, the launcher ANRs), so `run.mjs` waits 45 s, turns off new "isn't
responding" dialogs, closes one of another app that is still there from the boot, and retries a failed scenario once; the failed attempt
stays in the summary marked *retried*. A whole run takes ~8 min.

Artifact `android-qa-<scenario>`: `screenshots/<scenario>-<name>.png` (plus
`<scenario>-FAILED<attempt>.png` where one stopped), `qa-summary.json` (inputs, every
step's pass/fail, screenshot list — also the run's step summary), `logcat.txt`
(`adb logcat -d`; WebView console lines are under the `chromium` tag), and
`diag.xml` (the shell's passkey log, `run-as … cat shared_prefs/diag.xml`).

`native-screens` (on its own, no invite; bd med-ckm5.14, med-ta2n.12) shoots
the screens the shell still draws or opens: F1 after a launch, N4 (503, 404,
404 → *Use another invite* → F1, local load error), N3 locked (a throwaway
`locksettings` PIN, removed after) and the Health Connect rationale, whose
*Privacy policy* tap must fire `ACTION_VIEW` for `https://qa.test/privacy`. Dispatch
it again with `-f font_scale=2.0` for 2×. `native-dark` now differs from
`firstrun` in nothing but the system setting: the theme is pinned dark.

A scenario is `android/qa/scenarios/<name>.mjs` exporting one
`async (ctx) => {}`; add its name to `SCENARIOS` in `run.mjs` and to the
workflow's `scenario` options. `ctx`: `device` (Playwright `AndroidDevice`),
`shell(cmd)`, `shot(name)`, `step(name, fn)` (reported; a throw stops the
scenario), `launch()` (cold *Switch account* → local mode with F1; returns the `page`), `openAccount(url)`,
`inForeground()`, `attachPage()` (Playwright `page` on the shell's WebView, for
DOM/console/CDP), `openLink(url)`, `openClaim({ softAuthn })` (cold start → the run's
invite → `page` on the `/unlock` signup wizard), `launchLocal(scene?, { extra })`
(below), `stableShot(name)` (shoots once two frames a second apart match — the
software GPU paints seconds behind the DOM), `tapElement(page, selector)` (a
real touch on a DOM element), `imeShown()`, `claimUrl`, `results` (named
findings for the summary), `log`. The dispatch inputs are re-applied after
every scenario, so a scenario may change them freely.

### Local-mode scenarios (bd med-nt9p.32.6)

Every unlocked-vault path in cloud mode needs a passkey; local mode needs none.
**A passkey-free full-app run is `gh workflow run android-qa.yml -f
scenario=local-smoke`.** The QA APK carries a `QA=1` bundle (prefix
`android-qa`, so the build id tells it apart): the visual QA driver
([`tests/visual/driver.js`](../tests/visual/driver.js)) at `/qa/*`, which on
`?qa=<scene>` seeds the golden vault into the empty local store, navigates and
publishes `#wg-qa-ready`. `ctx.launchLocal(scene?, { extra = true })` =
force-stop + `am start … --ez wgLocalMode true [--es wgQAScene <scene>]` (the
debug + `qa.test` extras of [Local mode: the shell](#local-mode-the-shell-bd-med-nt9p324);
`extra: false` relaunches on the persisted pref alone), then waits for
`#wg-qa-ready` (scene) or the bottom nav. The QA bundle never ships:
`android.yml` bundles without `QA=1`, its debug-APK check fails on any
`assets/web/cloud/qa/`, and a release dispatch checks the release APK and AAB
the same way.

- **`local-smoke`** (in `all`, before `smoke`): `pm clear`, notifications
  granted → cold start on scene `today` → every tab (Today, Meds, Vitals,
  Food, Settings; each a stable shot after its content and the bottom nav are
  in the DOM) → the add-BP sheet, a real tap on systolic, typed `128`,
  keyboard up (`local-smoke-bp-sheet-keyboard.png`) → Back hides the
  keyboard, the next closes the sheet, the app stays open → a med added
  (through `/api/medications`) → force-stop → relaunch with no extras → the
  med is still listed (`local-smoke-relaunch-meds.png`) → Settings: the
  Health Connect row and the reminder state in Android wording ("phone").
  `results.local = { durable, networkRequests, egress, paint, keyboard, … }`:
  `networkRequests` counts every page request and websocket (Playwright's CDP
  Network events) to a host other than `appassets.androidplatform.net` over
  both boots (Playwright attaches after a launch's first load, so the first
  boot is replayed under the listener: a same-origin non-app document (`/qa/scenes.json`) wipes the origin's
  storage, then `/?qa=today` boots on the empty store and seeds; the relaunch
  is reloaded with the listener attached) — **must be 0**, the
  whole-app zero-egress check; `paint` is the seconds each shot waited for a
  stable frame.
- **`local-visual`** (on its own; ~20 cold starts): the Android twin of
  `ios/UITests/VisualQATests.swift` for [visual QA](design/ios-visual-testing.md)
  (med-y5xx.9 consumes it). `pm clear`, then per scene of
  [`tests/visual/scenes.json`](../tests/visual/scenes.json): web scenes
  launch with `--es wgQAScene <name>`, wait for `#wg-qa-ready`, run the
  scene's `native` steps on the device (`tap` = a real touch on the DOM id,
  `type` = `adb input text`, `clear`, `tapButton` / `waitFor` = UiAutomator
  text, `keyboard` = the IME is up); native-only scenes (`native-*`) are
  iOS's and skipped. Artifact `visual/android/<scene>.png` (full device) +
  `visual/android/<scene>.json` (the ready node's report: probes, `failed`). Dark,
  font scale and landscape are the dispatch inputs, applied to every scene.
  Lost ready content and an `inView` failure fail a scene (one retry each, from
  a fresh `pm clear`; `firstError` keeps attempt 1's failure); other probes are
  findings. First full run 39257278592: every scene shot, all passing on
  retry; the Settings-page scenes lost their page on a seeded cold start
  (bd med-nt9p.39: WebView landed the app's own `history.back()` 3-4 s late
  and it popped the page pushed meanwhile; `MessengerAdapter.historyPush` /
  `historyBack` now hold pushes until it lands — run 39265321642 passes every
  scene on attempt 1). The scenario fails at the end if any scene did.
  **Visual tier (bd med-y5xx.9):** a `local-visual` dispatch also uploads
  `visual/` as its own artifact, `android-visual` (90 days), suffixed by each
  non-default input (`-api35`, `-font1.3`, `-dark`, `-landscape`), and runs
  `tests/visual/compare.sh` against master's latest dispatch carrying the same
  name, so a variant only compares with its own kind. Diffs land in the
  artifact's `compare/`. Evidence only, never a gate. The master reference is
  `gh workflow run android-qa.yml --ref master -f scenario=local-visual`;
  rerun it after an intended UI change. Shots are Playwright's
  `AndroidDevice.screenshot()`, which is `adb` `screencap` underneath.
- **`store-shots`** (on its own; bd med-nt9p.76): the Play listing graphics.
  `gh workflow run android-qa.yml --ref <branch> -f scenario=store-shots -f api_level=36`
  (the run fails if Today's Fuel bar does not span its tile, bd med-imo8) →
  artifact `android-qa-store-shots`, folder `play/`: the eight
  [`store-*` scenes](ios-visual-testing.md#store-screenshots) at 1080×1920 and
  `feature-graphic.png` (checked in with its source,
  [`docs/design/store/`](design/store/feature-graphic.html)). Nothing is
  uploaded to Play.
- **`workout-swipe`** (on its own; bd med-gvp5): real swipes between a workout
  session's exercises, with gesture navigation on: slow, quick, two in a row,
  over a set's tick, from both screen edges, taps while the page still moves and
  right after it stops (within 100 ms none may change a set, later each must), a scroll down right after a swipe, swipes while the page is frozen for 150-850 ms,
  and Next / Prev and swipes with the keyboard open, also with the exercise scrolled to its very end (med-mtpw).
  Last it opens a dialog, a sheet and a toast from an exercise: each must lie outside the strip and on top
  (`results.workoutSwipe.opened`). `results.workoutSwipe.sets` holds all done sets before and after every
  check, with every click a tick got; `rightEdge` measures how far from the
  right edge a left swipe still becomes Back. Known limit: that edge. Stops
  itself after 25 minutes and logs who hung. Run it on WebView 113 and 124
  (`api_level=35`). Twin of the iOS `swipe` part.
- **`food-swipe`** (on its own; bd med-v7g8): the Food log's day strip under the
  same kinds of swipes, DevTools' and adb's; `results.foodSwipe.table` has the day
  in the data, the day of the rows and where the strip stands after each. When
  WebView 113 stops answering DevTools touches (med-gu60) it is named in `hangs`,
  the app restarted and the check repeated.
- **`food-swipe-entries`** (on its own; bd med-v7g8): entries edited, deleted and
  added right after a swipe, while the page slides, on a slow list, offline, at
  today's edge and in the weekly range. All stored logs are compared before and
  after each; the first entry on a wrong day ends the run (`mismatch`). Run both on
  WebView 113 and 124. Twins of the iOS `food-swipe` and `food-entries` parts.
- **`meds-second-tap`** (on its own; bd med-jr5c): two `adb input tap`s 120, 300 and
  900 ms apart on Take and Skip, on the Timeline and on Today, also where the toast
  comes up: only the first may write, and one tap after the pause writes once.
  Three jobs run side by side: the five places, and twice 24 tries on Today's
  Take. In half of those the page is kept busy across the end of the pause, so
  that it gets the second tap only after it. All tries are made and counted;
  `results.secondTap.rows` has for each when the second finger went down, when
  its click came, when the pause ended, the writes and whether the try was
  valid; `counts` has the sums per place.
  WebView 113 and 124.
- **`workout-hide`** (on its own; bd med-zn77): tick a set, leave the app at
  once (Home, screen off), kill it when the page is hidden, reopen: the set must
  be done, 10-20 rounds each; then coming straight back without a kill; then a
  note still being typed must be stored after Home, screen off and the phone's
  Back (bd med-3i4z, `results.workoutHide.notes`).
  `results.workoutHide.rounds` holds each round's times from the tick; only the
  `early` ones (hidden before the 0.8 s autosave timer) tell the save on hide
  from the timer, and API 35 rarely gives one.

### Local cloud on the runner (bd med-nt9p.24)

The web scenarios need a real account origin over https without touching
production, so the job runs its own:

```
cmd/cloud :8080 (CLOUD_BASE_DOMAIN=qa.test, throwaway SESSION_SECRET + DB, one `admin invite` per run)
  ← android/qa/tlsfront 127.0.0.1:443 (sudo; fresh CA + leaf for qa.test, *.qa.test and the invite host)
  ← emulator: WebView flag --host-resolver-rules="MAP *.qa.test 10.0.2.2" (/data/local/tmp/webview-command-line)
              + the CA in the user store (/data/misc/user/0/cacerts-added/<subject_hash_old>.0, via adb root)
```

`qa.test`, not `*.localhost`: `AccountUrl.parse` accepts https without a port
only, and `schemeForHost` makes the WebAuthn origin http for `*.localhost`. The
server itself is unchanged. The app trusts user CAs only through the
**debug-source-set** `network_security_config.xml` (`<debug-overrides>`, merged
in by `android/app/src/debug/AndroidManifest.xml`): release builds do not
contain it, and debug-overrides are ignored by non-debuggable builds anyway. A
debug APK sideloaded on a phone therefore trusts CAs the user installed
themselves; release does not. `run.sh` writes the logcat count of DNS/TLS
error lines to the step summary (expected 0); `cloud.log` and `tlsfront.log`
are in the artifact. The optional runner-only `tlsfront -receipts <file>` writes one JSONL record
per received request, before routing, containing timestamp/Host/method/path only (no query or body).
The workflow passes the path as `QA_RECEIPTS`; `tlsfront-receipts.jsonl` is retained with the other
logs even when QA fails. `offline-account` checks positive receipt counts online and after reconnect
as controls around the zero-receipt offline interval.

Scenarios on it: `claim-page` (invite → signup wizard with the page-coloured
bands and the web exit bar at the top, no native bar → its in-page confirm →
Cancel; default, font 1.3, then dark, which confirms → local mode with F1,
`accountHost` gone), `not-found` (`nobody.qa.test`, which `tlsfront` answers with
the server's marked 404 → local mode with F1, no Try again, `accountHost`
and `leaveHost` gone from `shell.xml`; `stale.qa.test`, a bare 404 →
N4 · 404, `accountHost` kept; the other error-screen scenarios open
`down.qa.test`, which `tlsfront` answers 503), `load-error` (N4's 503, bare-404
and local variants with their meta line; local via the debug-only
`--ez wgQALocalError true`), `native-lock` (the splash, N3 light/dark, and the
failed note via `--ez wgQALockFailed true`),
`external-link` (a `_blank` anchor and `location.href` to example.com leave the
WebView URL unchanged and fire ACTION_VIEW — the image has Chrome, which takes
it), `authn-probe` (below).

**CDP virtual authenticator probe: FAIL** (run 2026-10-19):
`WebAuthn.enable` → *"'WebAuthn.enable' wasn't found"* — Android WebView's
DevTools does not expose the WebAuthn domain at all, so a CDP virtual
authenticator cannot stand in for a passkey here. Part 3 (bd med-nt9p.25)
therefore takes the debug-only soft-authenticator route. The probe stays in the
suite (`results.authnProbe` in `qa-summary.json` and the step summary) so a
WebView update that adds the domain shows up.

### Unlocked account: the QA soft authenticator (bd med-nt9p.25)

Every way into an unlocked vault is a WebAuthn ceremony, and Google Password
Manager cannot run headless. So debug builds carry
[`src/debug/assets/qa-softauthn.js`](../android/app/src/debug/assets/qa-softauthn.js):
a document-start script that replaces `navigator.credentials.create/get` with a
WebCrypto software authenticator the **unchanged** server verifies (ES256,
`none` attestation, flags UP|UV|BE|BS, sign count 0, discoverable; PRF =
HMAC-SHA256 over a per-credential secret with the spec's `"WebAuthn PRF" || 0x00
|| salt` input; credentials in the origin's localStorage so a relaunch finds
them). It also polyfills `PublicKeyCredential.parse*OptionsFromJSON`, which
the emulator image's WebView 113 lacks. The web code has no QA branches.

The gate is [`src/debug/.../DebugHooks.kt`](../android/app/src/debug/java/com/example/medtracker/DebugHooks.kt):
injected only when `BuildConfig.DEBUG`, the build's base is the placeholder
`qa.test` (the QA APK), **and** the launch intent carries `--ez qaSoftAuthn
true`, which the harness sets with `adb shell am start` (a launcher tap never
does; `MainActivity` is exported, so the base check is what stops another app
from sending the extra to a real-deployment debug build); diag.xml then says
`shell qa soft authenticator ON`. Release
builds compile [`src/release`'s no-op twin](../android/app/src/release/java/com/example/medtracker/DebugHooks.kt)
and have neither the code nor the asset; android-qa.yml builds the release APK
alongside and fails unless it has 0 `qa-softauthn` files and 0 dex mentions
(step summary: *Release APK QA-hook check*). The owner's sideloaded **debug**
APK also carries the asset, inert: its base is the real deployment, not `qa.test`.

**`smoke`** (the agent's default scenario; it claims the run's one invite, so
`all` runs it last and it has no retry): soft-authenticator launch → invite → signup wizard →
passkey → loss-ack → Emergency Kit (the system file picker is
screenshotted, dismissed with Back) → vault → onboarding wizard (screenshotted, Skip all) → Today, Meds, Vitals (`health`),
Food, Settings → Backup & import: passphrase export through the real button
to the system file picker, the same at ~45 MB of vault JSON (stubbed
`exportAll`), and a 25 MB blob probe (`results.smoke.export`: phase times,
status timeline, click → picker ms; bd med-nvd4) → the add-BP sheet, a real tap on systolic → keyboard
(`smoke-bp-sheet-keyboard.png`; `results.smoke.keyboard` says whether the
focused input sits inside the visual viewport) → rotated with the sheet open
(portrait lock: expected unchanged) → Back (the first hides the keyboard) closes
the sheet → one Back on Today leaves the app → cold relaunch reopens the vault
from the warm cache → an expired invite (a second one the workflow mints and backdates in the
cloud DB) shows "may be expired" (`smoke-expired-link.png`) → the claimed invite reopened shows
the already-claimed screen with no passkey button (`smoke-claimed-link.png`; bd med-88x0.10).
The Back steps record PASS/FAIL and the press counts
(`results.smoke.backPressesToCloseSheet`, `backPressesToLeave`, and `backTrail`: the page path after each Back on Today) without
stopping the scenario.

**`reminders-offline`** (bd med-nt9p.55; in `all` right after `smoke`, whose
account it reopens; dispatched alone it claims the invite): the grants
local-smoke gave are revoked first, then Settings → *Reminders &
notifications* → *Enable* walks both system screens through UiAutomator
(the `POST_NOTIFICATIONS` prompt's *Allow*, then the *Allow setting alarms
and reminders* switch and Back; a screen that never shows falls back to `pm
grant` / `appops` and says so in `results.reminders.permission`) → the page
reads *On* and `permission()` `granted` (bd med-nt9p.56 was this step) → a
daily med due at the next whole minute ≥ 90 s ahead, its row in the shell's
store → HOME + `am kill` (+ `kill -9`), **not** `am force-stop`, which drops
the app's alarms → the notification is posted with no app process → its tap
opens the take sheet for that dose (`med-confirm-modal` naming the med) →
stale taps (bd med-wi09.7): that dose taken in-app (the TAKEN count +1), then
two rows with the page's own `reminderDeeplink` urls scheduled through
`window.LocalNotifications` and tapped in the shade — the exact slot → the
sheet says it was already taken and offers no Take, TAKEN count unchanged; a minute off it
(a moved slot) → MT6; both must reach `handleDeepLinks` with the url
unchanged →
offline cold start: airplane mode + wifi/data off, force-stop, relaunch → the
app renders from the Service Worker (`navigator.onLine` false, SW-controlled,
no N4), network restored → the locked tap (bd med-nt9p.60): local mode on
the plain home (the real clock: `?qa=today` pins the page to 23:00, so a med
"due in 2 min" there is hours ahead), Detailed, a due med, the app killed,
the app lock switched on through its `wgLocalLock` pref, the reminder posted,
a throwaway PIN → the tap shows the system credential screen with no WebView
→ the PIN → the take sheet for that dose → PIN cleared, back to the account.
Shots: `reminders-offline-*` (system screens, the shade, the take sheets,
`stale-taken-sheet`, `stale-moved-mt6`, the offline start, `shade-locked`,
`locked-prompt` (black: FLAG_SECURE), `locked-take-sheet`).

**`switch-reminder`** (bd med-nt9p.75; claims the invite, dispatch it alone:
not in `all`, which it would push against the job timeout): a phone-only
reminder rings with the app killed (the control) → a second one armed → the
invite, *Turn on sync* (records left on the phone) → the claim page past its
due time: nothing posts, no alarm, an empty shade → claimed, the account's own
reminder rings.

**`local-state`** (bd med-4kmt.5; dispatch alone, on API 34 and 35): the
`local.state` op on a fresh install; 30 times set, `am force-stop` as soon as
it answered, the value read from disk and after a new start; a reminder with
`lost` stored and the app force-stopped (its alarm asserted gone), not opened
(measured only); `local.reset` after `lost`.

**`local-lost`**, **`local-lost-restore`**, **`local-lost-live`** (bd
med-4kmt.5; dispatch each alone, on API 34 = WebView 113 and API 35 = WebView
124): the lost-database screen of med-4kmt.2 on a real database
(`android/qa/local-state-lib.mjs` holds the shared parts).
- `local-lost`: controls (a new install, only settings changed, every entry
  deleted by hand, starts over records: no screen); the database deleted with
  the app's own log still there: every record comes back by itself; a
  reminder set, `am force-stop`, the database directory deleted, opened: the
  screen, the reminder rings with the stored rows unchanged; how long the empty
  app shows before the screen (`results.localLost.emptyMs`, frames in
  `frames/`); Restore through the button and Android's picker, every record
  compared; Start new, cancelled and confirmed. Wherever a scenario needs the
  loss screen, it deletes the own log too (`noLog` in `local-state-lib.mjs`).
- `local-lost-restore`: the app force-stopped as soon as Restore finished (10
  tries), and at set times around that moment (10 tries).
- `local-lost-live`: table files overwritten under the running app, open and
  behind the app lock (where a read meets it the app restarts itself, and the
  loss screen is the new process's); also with the lock's refusal reaching the page only
  after 3.5 s (an init script of the test holds it back). An open-app try in
  which the page did not tell when it met the damage counts for nothing: a
  warning, another try, and red below three counted ones. What happens
  behind the lock is read after the test has ended the app there, so it covers
  the whole time up to that end, but not the moment of an unlock. Where the PIN prompt
  is missing after a return from Home (med-5yht) it presses Unlock; each press
  is a warning on the run's page and in `results.localLostLive.unlockPressed`.

**`own-log`** (bd med-4kmt.14.1; dispatch alone, on API 34 and 35; opens the run's
invite, never claims it), three parts that run whatever the others did:

- The real page with the real shell (`own-log-pair.mjs`): log and store hold the
  same after saves, edits, deletes and each start; a store from before, its fill
  killed; the store's own log, damaged: set aside byte for byte, there as long as
  the new one lacks a record (one too large for it), gone once it is complete;
  another store's, damaged: kept beside the new one; after Erase data on this
  phone, over both, and after Join and erase nothing comes back.
- The `log.*` ops and the file they write, from a page without app code (each start as
  after a third restart in a row, so the app's own page leaves the log alone): a
  restart, `kill -9` during appends, a full phone, the real app lock, the rewrite
  that removes a deleted entry's content, kept logs, `log.erase` and
  `local.reset`. `results.ownLog` holds what an append costs with 1 and 50 rows,
  a check of the whole file, `log.read` and the rewrite at 50,000 entries /
  5,000,000 characters, and one row of that size in one message: time, main
  thread, the app's peak memory.
- The release build of the same run, signed with a throwaway key: the page starts
  and writes, and there is no log, no directory and no waiting list.

**`log-cut`** (bd med-4kmt.13; dispatch alone, on API 34 = WebView 113 and API
35 = WebView 124): [the cut of the database log](#the-cut-of-the-database-log-bd-med-4kmt13).
A broadcast to the boot receiver starts the process, and so the cut, without a
WebView: with a clean end no byte in the folder changes; half a piece added by
hand is gone and nothing else is; a save and two more starts keep every record;
a forced throw and a forced out-of-memory do not stop the start;
`results.logCut.ms` is the cut's time over a log of 4 and of 32 MB.

**`bad-log`** (bd med-4kmt.22; dispatch alone, on API 34 = WebView 113 and API 35 =
WebView 124): [a damaged database is set aside](#a-damaged-database-is-set-aside-bd-med-4kmt22).
Damage made by hand behind the app's real log and MANIFEST. The shapes that only look
damaged: nothing is set aside and every record opens. The move forced to fail
(`files/wgQALogCut` = `stay`): the loss as before. 12 tries on a full phone, with 3.5 MB
and with no room: a broadcast starts the process without a WebView, every file is in
`no_backup` byte for byte, then the loss screen. Start new keeps them. An erase that can't
delete them says so, and after a restart Settings → Erase in the empty app does.

**`join-erase-damaged`** (bd med-4kmt.34; dispatch alone, on API 34 = WebView 113, API 35 =
WebView 124, and with `webview_snapshot` = 161, SQLite):
[all or nothing](#join-and-erase-all-or-nothing-bd-med-4kmt34). Each kind of damage that the engine can't open, made by
hand, and an undamaged control: no file, no log, state `none`, the app as new in the same process and after a restart.
The move forced to fail (`files/wgQALogCut` = `stay`): files, log and state unchanged, the next try goes through. The
process killed at the beginning, after the move and around the end of the log: the next start finishes, on the account's
page and in local mode. All cases run even when one fails.

**`app-restart`** (bd med-4kmt.19; dispatch alone, on API 34 = WebView 113 and API
35 = WebView 124): [the restart](#the-restart-on-a-full-phone-bd-med-4kmt19) called on
the plain document. In front: a new process, the cut's line before its first WebView
line, never "in-use" at its end, 1, 2, 3 in a row, also with `quiet` (no message; `kept` tells whether an owed
one was seen to stay), 2 with `fresh`, a message sent behind the call unanswered. A fourth within a
minute: ended, not started, the system message on the screen, also without the
notification permission. In the background: nothing starts; opened by hand 0 and the message
owed (or already said by the app's own page, which starts first). Ended by hand after a restart, opened
from the launcher and from Recents: 0. Measured in `results.appRestart.dueInRestart`: 30 reminders stored, one due
around the restart; whether it rang, and whether it was due while no process could ring it. Twice fails.

**`lock-race`** (bd med-ntfw): Home over the lock's three prompts with the answer
forced after `onStop` (`wgQALateAnswer`), then a PIN screen of its own
(`wgQAPinScreen`). In between: the 10 s of a late yes with the clock moved and with
the process ended, a yes that a busy app handles late (`wgQALateHandling`), and the
activity recreated under the prompt. `results.lockRace.prompt` names the window and process that show
the real PIN and the phone's sensors. The hooks are in `src/debug` only. API 31's WebView can't run
the app, so there it checks the unlock prompt only.

**`lock-store`** (bd med-frxn): the lock turned on and off while every preferences
write fails: the page's message, the switch, a return from Home, a new activity in
the same process and a restart must all agree. Where the build has `app.restart`,
one restart goes through it. Then a kill right after a stored change, the PIN
cancelled or left (no message), a switch-on yes handled after the return (both
`lock-race` hooks: it must ask by itself), and once each way a really full disk
(`full-disk.mjs`), then room again.

**`lock-prompt`** (bd med-5yht; dispatch alone, on API 34 and 35, ~30 min): the
app lock's prompt opens by itself once and is still up 4 s later, on 30 returns
from Home by the app's icon and 30 by `am start`; then a few times each: a cancel
(no second prompt, also after the focus comes back), a focus that comes late (the
notification shade over the return: nothing is asked until it closes), split
screen (Unlock works without the focus), Home with the prompt open, screen off and on, rotation, a cold start, a notification tap. No page in the
window before the PIN. `results.lockPrompt.count` holds the numbers,
`lock-prompt-events.txt` the resume, focus and prompt times of each return. A
try in which Android killed the app as not responding (the software GPU can need
6 s for one page frame) is listed in `killed` and made again, at most 5 in all.

**`reminder-press-full`** (bd med-5zu8; dispatch alone): Take, Skip and Snooze
30 min pressed on a completely full disk ([`full-disk.mjs`](../android/qa/full-disk.mjs)).
The reminder stays and nothing is stored, also after the process ended; with room
the same press counts once (Take: one dose, stock down by one, also one open later;
Snooze: one alarm, 30 min after the second press).

**`reminder-store-full`** (bd med-sph6, med-ehnp; dispatch alone, on API 34 and 35): the
stored list on a completely full disk, each time with the process ended after it. A dose taken in
the app, no page loaded: its repeat stays quiet while another dose rings, once. `local.reset`,
`account.leave` and `local.leave {url}`: the reminder of the vault that was left never rings, its text
is off the disk, and the disk names the vault the next start opens.

**`reminder-due-start`** (bd med-9chj; dispatch alone): a real medication falls
due while the app starts. A start sends up to three lists; each sets the alarm
again, which Android then fires about 5 s later at the earliest, and an alarm also
waits while the starting app keeps its main thread busy. So a list can come after
the dose's time and before its alarm. The closed app is opened some seconds before
the time, with repeats on and off: the reminder rings once; so does the
repeat, reached by setting the clock forward, and a dose due during an
`app.restart`. A dose taken just before its time, or after it and before the
ring and before `app.restart`, stays quiet; one snoozed then comes back at the end of
the snooze. A reminder that has rung stays in the shade when a list built before its
time comes after the ring (bd med-yrpo), and leaves it when the dose is taken in the
app, also while such a list waits (`left`: seconds from the take). For these, and once
for a list before the ring, the script holds the open page's list back and hands it over
at a fixed time, so a slow emulator meets them too. Each try is one line of events from the shell's log in clock order, and
`ORDERS` in the script says which order a case needs; a try in another order is made
again (`results.reminderDueStart.tries`).

**`clock-set-back`** (bd med-wxc5; dispatch alone): a dose rings, then the clock goes back by 10
minutes, by 5 hours, or by 3 seconds. The next open dose rings at its new time, with the app open or
closed, or killed before the change was on the disk; the first one rings again only after the 5 hours. A snooze, an hourly repeat and an Undo on
the widget ring too. `results.clockSetBack.cases[].gap`: seconds until the shell knew of the change.

**`update-reminders`** (bd med-7o4h; dispatch alone): real updates with a dose reminder in the
shade and the app not opened. The workflow builds 1.0 twice from its own source and this tree twice.
1.0 over 1.0 is the control: the shade is empty afterwards. This version over 1.0, and the next over
this one, put the reminder back once, silently, the latter also after the app was opened without
taking the dose; one taken, cleared from the shade, tapped or snoozed stays away
(`results.updateReminders.shades`; `dismissed` says whether the swipe worked or it took *Clear all*).

**`extra-dose-not-taken`** (bd med-25pa; dispatch alone): an extra dose, logged by
hand, is set to "Not taken" on the Meds timeline before or after a planned dose of the
same medication rings. The extra one never rings, has no row in the shell and is not due
on Today; the planned one rings once and stays in the shade
(`results.extraDose.tries`). In the same second both share one row and one notification:
there it checks only one ring, and that the extra one is skipped and not due.

**`voice-dose`** (bd med-m5c5; dispatch alone): the tool calls of "I took it at 12:00" go to
the dispatcher a voice call uses, with the phone in UTC, the account in Berlin and the 11:00
reminder in the shade. The planned dose is taken at 12:00 Berlin time, its reminder goes and
does not come back; `log_past` without `extra` and a time still ahead store nothing. No call
is made: hearing and the model's choice are not covered.

**`course-last-day`** (bd med-m5c5; dispatch alone): in Berlin and New York a course that ends
today, one new and one saved by an older version, has today's dose and nothing after it; Edit
and Save moves nothing; the reminder rings and its Take stores each dose once.

**`reminder-restricted`** (bd med-nt9p.78; dispatch alone, it opens the run's
invite without claiming it): `notifications.restriction` follows the app's
battery use (set through its app op) in local mode and on an account page; a
due reminder is held while the app is restricted and closed, and posts once the
restriction is lifted; `notifications.openRestriction` opens the system screen
(`reminder-restricted-system-screen`) and Back returns.

**What TalkBack says** (bd med-mgbv). uiautomator can't answer whether a toggle is announced as on
or off: on WebView 124 and 161 it reports `checkable=false checked=false` for every toggle, while
TalkBack says the state. The DevTools accessibility tree can't either: it is right also where
TalkBack says nothing. What counts is the text TalkBack hands to the phone's voice.

Heard when moving to a toggle, on and off:

| Markup | WebView 113 (API 34, TalkBack 14.2) | 124 (API 35, TalkBack 15) | 161 (Chromium build; API 35, TalkBack 15, and API 36, TalkBack 16) |
|---|---|---|---|
| `role="switch"` (App lock, Track stock) | On / Off | On / Off | On / Off |
| button with `role="checkbox"` + `aria-checked` (the ticks) | checked / not checked | checked / not checked | checked / not checked (API 35) |
| button with `aria-pressed` | On / Off | On / Off | **no state**, only at the press |

Not known: which version between 124 and 161 lost it, and whether a WebView from Google Play does
the same. Runs before the ticks were changed: 51779052713 (113), 51783786284 (124), 51788152414 and
51788155088 (161, API 35 and 36). After, with a first-run tick, a dose tick and the Space key:
51791205128 (113), 51793332276 (124), 51791202598 (161).

The scenario is not on master: it needs a debug-only voice and accessibility service. Both are on
the branch `med-mgbv-talkback-spike`; merge the code to test into it, push, and read `talkback.txt`
in the artifact:

```bash
gh workflow run android-qa.yml --ref med-mgbv-talkback-spike -f scenario=talkback -f api_level=34
gh workflow run android-qa.yml --ref med-mgbv-talkback-spike -f scenario=talkback -f api_level=35
gh workflow run android-qa.yml --ref med-mgbv-talkback-spike -f scenario=talkback -f api_level=35 -f webview_snapshot=true
```

Nothing in it may start UiAutomator (Playwright's `device.tap` / `wait` / `info` do): that switches
TalkBack off.

**Agent how-to.**

```bash
B=<branch>   # android-qa.yml must exist on it (it is on master)
gh workflow run android-qa.yml --ref $B -f scenario=smoke                    # defaults
gh workflow run android-qa.yml --ref $B -f scenario=smoke -f font_scale=1.3
gh workflow run android-qa.yml --ref $B -f scenario=smoke -f font_scale=2.0
gh workflow run android-qa.yml --ref $B -f scenario=smoke -f dark=true
gh workflow run android-qa.yml --ref $B -f scenario=smoke -f landscape=true
gh run list --workflow android-qa.yml -L 5                                    # run ids
gh run watch <run-id>
gh run download <run-id> -n android-qa-smoke -D <empty-dir>                   # then Read the PNGs, delete after
```

One dispatch per combination, one at a time (the workflow's concurrency group is
per ref and holds only one pending run — a third dispatch cancels the second). Read `qa-summary.json` first: `ok` (no scenario threw after its
retry), `steps[]` (`ok`, `error`, `retried`), `results.smoke` (keyboard
geometry, Back press counts, relaunch path), `screenshots[]` in order; then
look at every screenshot yourself — a green run with a broken screen is still a
finding. Emulator runs are **discovery, not sign-off**: WebView 113, software
GPU, no Play sign-in; the owner's phone decides.

Filing a finding: one bead under `med-nt9p` (`bd create … --parent med-nt9p`)
with the screenshot name, the dispatch inputs (scenario, font_scale, dark,
landscape, api_level), the run id, and the matching `logcat.txt` excerpt
(`chromium` tag for page console lines) or `diag.xml` entry.

## Spike (med-nt9p.4): passkey PRF, Service Worker, IndexedDB in Android System WebView

**Historical record, finished.** Nothing here is asked of the owner; see
[Owner checklist](#owner-checklist).

The GO/NO-GO gate for the remote-origin design, twin of the iOS spike
med-w6gx.2 ([ios.md](ios.md)). The spike app (a diagnostic `MainActivity.kt`
plus `assets/spike-checks.js` and `assets/spike-tap.js`) was replaced by the
shell (med-nt9p.5); it lives in git history (commit `83888b7f`), and the
re-run below uses an APK built from that commit — dispatch `android.yml` on a
branch at it, or reuse an earlier run's `medtracker-debug-apk` artifact.

- One WebView with `WEB_AUTHENTICATION_SUPPORT_FOR_APP` (androidx.webkit
  1.12), JavaScript + DOM storage on, remote debugging on (`chrome://inspect`).
- **No domain in the build.** The account URL comes from the panel's text
  field (an invite link or `https://<sub>.<base>/`); `<base>` is the host
  minus its first label. The `wgSpike` WebMessageListener (ping/pong) and the
  document-start WebAuthn tap are bound to `https://*.<base>` before the load.
  The tap passes the app's own `navigator.credentials.create/get` through
  unchanged and logs `tap {...}` lines saying whether PRF came back — never
  the bytes.
- Camera: `onPermissionRequest` grants `VIDEO_CAPTURE` to account hosts only,
  after the Android `CAMERA` runtime prompt. Files: `onShowFileChooser`
  launches the system chooser.
- The app relaunches to the last account URL it loaded (fragment and query
  stripped), so kill/relaunch tests the account origin.
- The **Spike** button (right edge) opens the panel. Its report survives app
  kills (not *Clear storage*) and is redacted at write time: the base domain
  becomes `<base>`, each account label `<sub-xxxxxx>`. Passkey and file ops put
  a button at the bottom of the page — tap it (WebAuthn and the chooser need
  a user gesture).

- **Origin caveat — confirmed, resolved (bd med-nt9p.14).** In `FOR_APP`
  mode the WebView signs `clientDataJSON` with the app's origin,
  `android:apk-key-hash:<base64url cert SHA-256>`, never
  `https://<sub>.<base>` (confirmed on the first device run: every create and
  get). The server's WebAuthn config (`rpForRequest`,
  `internal/cloudserver/webauthn.go`) now also accepts, by exact match, one
  such origin per fingerprint in `ANDROID_CERT_SHA256S`, on every ceremony;
  the RP ID stays the account subdomain. A build signed with a cert missing
  from that list still fails server verification. Every passkey result logs
  `clientDataOrigin` (the cert hash redacted to `<cert>`); the probe ops never
  touch the server and decide platform support on their own.

### Owner prerequisites

1. `ANDROID_DEBUG_KEYSTORE_BASE64` secret and the `ANDROID_PACKAGE` variable
   (see Owner setup above). A **PR run's APK will not work** for checks 1–2:
   it is signed with a throwaway key. Dispatch the workflow on the spike
   branch (Actions → **Android** → Run workflow), or take master's run after
   merge, and download `medtracker-debug-apk`.
2. Production env: `ANDROID_PACKAGE` = the same package as the GitHub variable
   (the APK's applicationId; `com.example.medtracker` if the variable is
   unset) and `ANDROID_CERT_SHA256S` including the **debug** key's SHA-256
   (`keytool -list -v -keystore debug.keystore -storepass android`). Check that
   `https://<sub>.<base>/.well-known/assetlinks.json` lists both. Google
   caches asset links; a fresh change can take a while to apply.
3. Two invites from `cloud admin invite` — a dedicated test account, never a
   real user's: **A** (claimed in Chrome on the phone first, so it is an
   existing vault with a passkey in Google Password Manager) and **B**
   (claimed in the app: a subdomain no build ever named).
4. Android 14+ phone with Google Play services, Google Password Manager as
   the passkey provider (Settings → Passwords & accounts), a screen lock, and
   *Install unknown apps* allowed for the app that opens the APK.

### On-device checklist

Install the dispatch APK. Copy the report (panel → *Copy report*) at the end,
and before any *Clear storage*, and paste it into the bead.

1. **Launch line (check 7).** Open the panel: the first `launch` line names
   Android version/build, WebView package + version, app versionCode, and
   `webauthn for-app (read back <n>)` (`WEB_AUTHENTICATION_SUPPORT_FOR_APP`). `UNSUPPORTED` here is already a NO-GO
   candidate — update Android System WebView from Play and retry.
2. **Claim B in the app (1, 2).** Paste B's invite link → *Continue* → finish the
   claim. Expect `tap` lines `webauthn.create … ok:true` and
   `webauthn.get … ok:true, prfFirst:true`, and the app unlocked. Note the
   passkey sheet's provider (Google Password Manager or another) for check 7,
   and `clientDataOrigin`. If it is `android:apk-key-hash:<cert>` and the claim
   fails after the passkey sheet with an origin error, the APK's signing cert
   is missing from the cloud's `ANDROID_CERT_SHA256S` (Origin caveat above),
   not a platform failure: record it, fix the env, and go on to step 3. Same
   for step 9.
3. **Probe on B (1, 2).** *Passkey create + PRF* → tap the page button
   (creates "Android spike - delete me"; delete it in Password Manager
   afterwards) → *Passkey get + PRF* → tap. Expect `ok: true` on both and
   `prfFirstBytes: 32` on the get.
4. **Checks on B (3, 4, 5, 6).** *Run checks*, allow the camera. Expect
   `bridge.reply.pong: true` with `rttMs`, `serviceWorker.registrations` with an
   `activated` worker, `idb.keyUsable: true`, `keyExtractable: false`,
   `camera.videoTracks: 1`.
5. **File chooser (5).** *File chooser* → tap the page button → pick an
   image. Expect `onShowFileChooser` in the log and `files: 1`.
6. **Kill/relaunch (3, 4).** Swipe the app away from recents, reopen. Expect
   it back on B, unlocked with **no** passkey prompt (warm unlock). *Run
   checks*: `idb.markerFromEarlierLaunch: true`, `keyFromEarlierRun: true`,
   `keyUsable: true`, `serviceWorker.controlled: true`.
7. **Offline (3).** *Emulator-covered: android-qa `reminders-offline`.* Airplane mode on, kill, reopen. Expect the app to render
   from the Service Worker, not a WebView error page; *Run checks*:
   `online: false`, `controlled: true`. Airplane mode off.
8. **APK update (4).** Dispatch the workflow again (new run = new
   versionCode), install that APK over this one (same debug key, so it
   updates in place). Reopen: still on B, warm unlock; *Run checks*:
   `markerFromOlderVersion: true`, `keyFromEarlierRun: true`, `keyUsable: true`.
9. **Cold unlock of A (2).** *Copy report* first. Android Settings → Apps →
   Med Tracker → Storage → *Clear storage* (wipes WebView data and the
   report). Open the app, paste A's account URL `https://<A>.<base>/` →
   *Continue* → unlock with the passkey made in Chrome. Expect
   `tap webauthn.get … ok:true, prfFirst:true` and the vault's data.

**Step 2b: read the retry lines (med-nt9p.18).** If the claim's immediate PRF
probe `get` fails `NotReadableError`, the spike now retries it after 1, 3, 8,
20 and 45 s (about 77 s) and the claim completes on the first success. In the
report, read the `webauthn.get.first` line and each `webauthn.get.retry` line
(`attempt`, `delayMs`, `sinceFirstFailMs`, `ok`, `error` or `prfFirst`,
`allowCredentials`). Record the first `sinceFirstFailMs` with `ok:true`: that is the propagation delay. All
five failing with `allowCredentials:1` points to allowCredentials never
working in FOR_APP mode, not a delay.

**Step 3b: long-delay get.** After step 3's create, tap *Passkey get after 120 s*,
wait for the countdown, tap the page button. Compare with step 3's immediate
get: both log `webauthn.get … allowCredentials:1`. Immediate fail and 120 s
pass means delay; both fail means allowCredentials in FOR_APP mode.

### GO / NO-GO criteria

| # | Check | GO when | On failure |
|---|-------|---------|------------|
| 1 | Passkey create + get on an arbitrary subdomain | steps 2, 3, 9 `ok:true` | **NO-GO** — stop, back to the architect (a Credential Manager bridge would be the fallback) |
| 2 | PRF in the WebView | `prfFirst:true` on the claim and the cold unlock of A; probe `prfFirstBytes: 32` | **NO-GO** — same as 1 |
| 3 | Service Worker | worker activated, controlled after relaunch, offline relaunch renders | NO-GO for this design — architect |
| 4 | IndexedDB + non-extractable key survive kill and APK update | steps 6 and 8 values true, warm unlock without a prompt | NO-GO for this design — architect |
| 5 | Camera + file chooser | `videoTracks: 1`; chooser opens, `files: 1` | gotcha for med-nt9p.10 — architect decides |
| 6 | JS → Kotlin reply round trip | `bridge.reply.pong: true` | NO-GO for the bridge bead (med-nt9p.6) — architect |
| 7 | Versions; passkey provider | recorded | record only |

GO = 1–4 and 6 pass. If the probes pass (`ok:true`, `prfFirstBytes: 32`)
but `clientDataOrigin` is the app origin, 1–2 are a platform pass with a
server prerequisite — the additive server change (accept
`android:apk-key-hash:` origins derived from `ANDROID_CERT_SHA256S`,
med-nt9p.14, now in place) — and steps 2 and 9 are re-run on it.

### Results

The first device run (2026-10-18) passed the platform probes and confirmed the
app origin; its write-up lands here with the re-run of steps 2 and 9
(med-nt9p.4). Until then the table is unfilled.

| # | Check | Result |
|---|-------|--------|
| 1 | Passkey create + get on an arbitrary subdomain (+ `clientDataOrigin`) | pending device run |
| 2 | PRF (claim, probe, cold unlock of a Chrome-made passkey) | pending device run |
| 3 | Service Worker registers, controls, offline relaunch | pending device run |
| 4 | IndexedDB + non-extractable key across kill and APK update | pending device run |
| 5 | `getUserMedia` camera; `<input type=file>` chooser | pending device run |
| 6 | WebMessageListener ping/pong, rtt | pending device run |
| 7 | Android build, WebView version, passkey landed in GPM? | pending device run |

**Verdict:** pending device run.

## Spike: local mode on the asset origin (bd med-nt9p.32.1)

The GO/NO-GO gate for Android local mode (epic `med-nt9p.32`): does a page the
APK serves on `https://appassets.androidplatform.net` behave like a real https
origin in Android System WebView, and does Auto Backup bring its IndexedDB
back? Twin of the iOS spike ([ios.md → Spike: local mode](ios.md#spike-local-mode-on-a-custom-scheme-origin-bd-med-o7zq1)),
same page, same check numbers.

- **What runs (debug builds only):**
  [`LocalSpikeActivity.kt`](../android/app/src/debug/java/com/example/medtracker/LocalSpikeActivity.kt)
  in the **debug source set** — its own WebView, its own launcher icon
  *Local spike*; `MainActivity` and the release APK are untouched. It serves
  [`ios/LocalSpike/`](../ios/LocalSpike/) (copied into the debug variant's
  assets as `localspike/` by a Gradle task in `app/build.gradle.kts`) from
  `shouldInterceptRequest`: MIME by extension (`text/javascript` for modules),
  the CSP as a response header on HTML (`LocalOrigin.csp` shape, connect-src
  `'self'` + the two BYOK probe hosts), `/env.json` from native, and a 404 for
  any miss — nothing on that host reaches the network. The page's bridge is a
  `wgSpike` WebMessageListener scoped to the asset origin (`{id, op}` →
  `{id, value}`), plus a document-start script on the same rule (chrome.js's
  mechanism). Camera: `VIDEO_CAPTURE` granted to that origin only, after the
  runtime prompt.
- **Backup:** the spike ran on a debug-only rules file; the shipped rules
  replaced it ([Local mode backup](#local-mode-backup-bd-med-nt9p325)), and the
  spike now runs on those. The install id the page shows as `vendor` lives in
  `no_backup`, so a restore shows the old launches under a new vendor id.
- **Page changes are Android-only branches** in `ios/LocalSpike/js/main.js`
  (iOS bridge first, unchanged): the Android bridge, #8 compares against
  `env.host`, #4/#12 are INFO (blob downloads are Files.kt's; no
  isExcludedFromBackup on Android), and a new **#13**: `pushState('/?spike=reload')`
  + reload must come back on the same origin.

### Emulator run (QA scenario `local-spike`)

```bash
gh workflow run android-qa.yml --ref <branch> -f scenario=local-spike -f api_level=34   # and 35
```

Not part of `all` (it ends with `pm clear`). Steps: grant CAMERA → launch →
automatic checks → *Test camera* (the emulator gets `-camera-back emulated`;
`invite-link` and `food-photo` also enable it) → force-stop + relaunch → `install -r` of the same
APK + relaunch → `bmgr enable true`, `bmgr transport
com.android.localtransport/.LocalTransport`,
`backup_local_transport_parameters is_encrypted=true` → `bmgr backupnow` →
`pm clear` → `bmgr restore 1 <pkg>` → relaunch. Every row lands in
`results.localSpike` of `qa-summary.json` (also in the step summary); the
full page + native report is in the run log. Gotcha found on the first run:
`bmgr backupnow` refuses a **stopped** package ("Backup is not allowed") — do
not force-stop before it.

### Owner run on the phone

**Historical — not an owner step** ([Owner checklist](#owner-checklist)).

Install the CI debug APK (Actions → **Android** on the branch or master →
`medtracker-debug-apk`), then the *Local spike* icon:

1. Wait for "Automatic checks done" → *Test camera* (allow) → *Copy report*.
2. Swipe the app away, reopen *Local spike*: #2 and #2k PASS.
3. Install a newer CI debug APK over it (a new run = new versionCode): #2
   lists the older build number.
4. Backup → restore: Settings → Google → Backup → *Back up now* (Google One),
   then either a second phone set up from that backup, or uninstall →
   reinstall the same APK (Play-less sideloads restore only if the backup
   carries the package; note which path ran), open *Local spike*: #2 lists the
   old launches, #10 shows two vendor ids. Device-to-device transfer to a new
   phone is the other path, if one is at hand.
5. Paste the report(s) into bd `med-nt9p.32.1` and record GO or NO-GO.

### Results

Emulator = discovery evidence; the owner's phone is the GO.

| # | Check | Emulator API 34 (WebView 113) | Emulator API 35 (WebView 124) | Phone |
|---|-------|-------------------------------|-------------------------------|-------|
| 1 | `isSecureContext`, AES-GCM + PBKDF2 | PASS | PASS | pending |
| 2 | IndexedDB across force-stop + relaunch | PASS | PASS | pending |
| 2 | … across `install -r` (same versionCode; a real version update is phone step 3) | PASS | PASS | pending |
| 2k | Non-extractable AES key in IndexedDB survives (also after restore) | PASS | PASS | pending |
| 3 | Modules: nested, `/static/`, `../../domain/`, dynamic, MIME `text/javascript` | PASS | PASS | pending |
| 5 | `getUserMedia` + readable frame | PASS (480×640) | PASS (480×640) | pending |
| 6 | CSP from the intercept header: inline, eval, connect-src blocked + violation event | PASS | PASS | pending |
| 7 | Origin data dir | `app_webview/Default/IndexedDB/https_appassets.androidplatform.net_0.indexeddb.leveldb` (no `.blob` dir until a Blob is stored) | same | pending |
| 8 | Bridge on the asset origin (`https`, host, mainFrame) + document-start script | PASS | PASS | pending |
| 9 | BYOK: OpenAI 401, Anthropic `x-api-key` 401 (Bearer form CORS-rejected, as on the web) | PASS | PASS | pending |
| 10 | Auto Backup → `pm clear` → restore keeps IndexedDB | PASS (`bmgr`, ~11 KB) | PASS (~11 KB) | pending (real backup) |
| 11 | `storage.persist()` / estimate (record only) | persist()=false, quota ~3.5 GB | same | pending |
| 13 | pushState + reload stay on the origin | PASS | PASS | pending |

QA runs: API 34 `39197391342`, API 35 `39198183410`.

**Verdict:** emulator GO candidate; GO/NO-GO is the owner's after the phone run.

## Local mode backup (bd med-nt9p.32.5)

Owner decision (b): the app opts into Auto Backup (`allowBackup="true"`) with
**include-only** rules, so Android backs up exactly what is listed and
nothing else —
[`data_extraction_rules.xml`](../android/app/src/main/res/xml/data_extraction_rules.xml)
(Android 12+, both `<cloud-backup disableIfNoEncryptionCapabilities="true">`
and `<device-transfer>`) and the same list in
[`backup_rules.xml`](../android/app/src/main/res/xml/backup_rules.xml)
(`fullBackupContent`, so no older-rules path backs up the whole data dir):

| In the backup set | Why |
|---|---|
| `app_webview/Default/IndexedDB/https_appassets.androidplatform.net_0.indexeddb.leveldb` (+ `.blob`) | the local-mode records (dir names from the spike's `run-as` listing) |
| `app_webview/Default/IndexedDB/https_appassets.androidplatform.net_0` | the same records where a newer WebView keeps them in SQLite ([below](#a-database-in-sqlite-bd-med-78aw)) |
| `shared_prefs/wg_trial.xml` | the Android trial pass + counter (bd med-nt9p.32.8.4): Keystore keys never restore, so a reinstall rejoins its trial bucket only through this file |

Everything else is **out**: every account origin's WebView data (decrypted
records, the warm-unlock key — cloud mode's posture is unchanged), the shared
`Local Storage` leveldb (all origins write it), every other prefs file
(`shell` = account host, `diag` = PII log, `reminders`, `widget` and
`widget-presses` = medicine names, `health` anchors, `wg_local_state` =
`local.state`, so a restored phone starts at `none`), the app's own log
(`no_backup/log/`, bd med-4kmt.14.1, `BackupRulesTest`), and
the local → cloud move stash (`no_backup/move/`, bd med-nt9p.32.17 — the
platform never backs up `no_backup/` either). So
a restore loses UI prefs and Health Connect anchors; the import re-reads from
scratch on missing anchors, as after an iOS restore. The `wgLocalMode` flag
lives in `shell` too, so a restored phone with no stored account opens local
mode and finds the restored records (entering local mode never wipes the local
origin). Never widen the rules to
`app_webview` or `shared_prefs`.

Limits the copy states: Google's cloud backup needs the phone's backup
encryption (screen lock) and **silently skips an app over 25 MB**; a
device-to-device transfer has no cap. The backup file stays the real safety net:
the Today protect-your-data card (W4, bd med-ta2n.4) replaced the weekly export toast.

**Emulator proof** — QA scenario `local-backup` (not in `all`, it ends with
`pm clear`), run once per rule section (local transport with
`is_encrypted=true` = cloud backup, `is_device_transfer=true` = D2D): a cloud
session writes an IndexedDB db + Local Storage key on the account origin (the
shell writes its prefs), the bundled local app (`--ez wgLocalMode true`)
writes a marker on the local origin; the scenario checks all of these exist,
then `bmgr backupnow` → the backup set (the transport's tar under
`com.android.localtransport/files/1/_full/<pkg>`): every tar entry on the
include list, no hit of the account host / `Local Storage` / `Cookies` / the
prefs file names → `pm clear` → `bmgr restore` → the restored data dir holds
only included paths (allowlist; empty standard dirs only) → the local marker
reads back. Fail closed: an unreadable set or a missing store fails.

```bash
gh workflow run android-qa.yml --ref <branch> -f scenario=local-backup
```

| Run | Result |
|---|---|
| Emulator API 34 (run `39245263862`) | PASS, cloud backup and D2D: set = `_manifest` + the local origin's leveldb only (~24 KB); restored dir = that dir + empty standard dirs; local marker back |
| Owner phone (D2D or Google One restore) | not run — the owner decided to skip it (2026-12) |

### A database in SQLite (bd med-78aw)

Chromium has a trial (`IdbSqliteOnDiskRollout`, off by default, can be switched on
remotely) that keeps **new** IndexedDB stores in SQLite, in the folder without a
suffix; an existing LevelDB store stays LevelDB unless a stage of the trial moves
it. Without that folder in the rules such a phone's records were in no backup.
The log cut, set-aside and repair below only know LevelDB.

What a WebView does with a restored SQLite folder and no LevelDB one (read in
Chromium's `bucket_context.cc` at each milestone's branch; 113 and 161 also seen on the emulator):

| WebView | Trial off | Trial on |
|---|---|---|
| up to 146 | not read, the app starts empty (140 to 146 have a switch, off by default, that would use SQLite) | – (no trial yet) |
| 147 to 158 | not read, the app starts empty, and the folder is **deleted** at that start | the same in the stages `UseLevelDbOnly` and `UseLevelDbAsControl`, else read |
| 159 and later | read | read; not in the stages `UseLevelDbOnly` and `UseLevelDbAsControl`, which delete it |

If both folders are there (147 and later), LevelDB is used and the SQLite one
deleted; in the stage `UseSqliteOnly` it is the other way round, for an existing
LevelDB store without a backup too.

**Accepted limit for 1.0:** on an old WebView the app starts empty after the
move, and a later WebView update deletes those records on that phone.
(On 147 to 158 without the trial the first start deletes them, see the table.)
Until then the unread folder counts towards the 25 MB too. SQLite's `-wal` file
can grow to about 40 MB before Chromium shortens it, so after a very large import
the cloud backup may be skipped for a while.

**"Join and erase"** deletes the folders of both engines, whatever the WebView
([order](#join-and-erase-all-or-nothing-bd-med-4kmt34)). **Erase** in Settings deletes
the SQLite folder on a WebView older than
140, where nothing can open it (`LogCut.eraseAside`); if that fails, the erase did
not finish. "Start new" keeps it. **Limit:** from 140 on the shell can't tell there
whether it is the open database, and leaves it alone. On 140 to 146 an unread
folder therefore stays after an Erase that says it is done. Updating Android System
WebView (to 147 or later, in every stage but `UseSqliteOnly`) or uninstalling the app
removes those records too; after uninstalling,
Google's backup copy can bring them back on a reinstall until a later backup
replaces it, as for LevelDB. From 147 on the WebView deletes the unread folder
itself; in the stage `UseSqliteOnly` that is the LevelDB one.

**Diagnostics:** every process start (before the first unlock: the first WebView) says which folders hold a database, by
file names only: `shell engine <leveldb|sqlite|both|none> webview=<version>`
(the latest line of each kind is kept). `both`, or `sqlite` on a WebView before
159, means records that this WebView may not read. No path, no content.

**Emulator proof:** QA scenario `sqlite-backup` with WebView 161 from a Chromium
snapshot; `local-backup` runs with it too (its test config has the trial on).

```bash
gh workflow run android-qa.yml --ref <branch> -f scenario=sqlite-backup -f webview_snapshot=true
gh workflow run android-qa.yml --ref <branch> -f scenario=local-backup -f webview_snapshot=true
```

## The cut of the database log (bd med-4kmt.13)

IndexedDB in the WebView is a LevelDB folder, and its newest `.log` file takes
every save first. A stop can cut the last record in half. WebView below
160.0.8195.60 then writes on **behind** that half record; the start after that
finds a damaged log and **deletes the whole database**, in local mode the
person's only copy. So the shell takes the unfinished end off before the engine
opens the file ([`LogCut.kt`](../android/app/src/main/java/com/example/medtracker/LogCut.kt)).
The folder's MANIFEST, the engine's list of its own files, has the same format
and the same fault, and gets the same cut. No real stop has left half a record
there so far (0 of 1,921); made by hand it cost the database 20 of 20 times on
WebView 113.

- **When:** once per process and finished before its first WebView: in
  `App.onCreate`, and again on the line before every `WebView(...)`, because
  while Android backs the app up `App.onCreate` does not run. An ordering, never
  a timer; a second caller waits for the first. Also before
  `WebView.setWebContentsDebuggingEnabled`, which starts the engine. A process
  started before the phone's first unlock can't read the folder and makes no
  WebView; it leaves the cut to the first WebView. **A new `WebView(...)` in the
  app needs `LogCut.beforeWebView` on the line above it** (`LogCutTest` checks).
- **Which WebView:** the check runs on every version. Only the cut of an unfinished end depends on
  the installed package's version, all four numbers: from 160.0.8195.60 on that end stays, because
  the engine there drops it itself and starts a new log. It still writes on behind a write that a full
  phone refused, in the same process, and by its source still deletes a damaged database, so
  [setting it aside](#a-damaged-database-is-set-aside-bd-med-4kmt22) has no limit. A version that
  can't be read runs the cut.
- **What it costs:** every start reads the whole newest log. Emulator, median of 5: 32 ms for 4 MB and
  134 ms for 32 MB on WebView 113, 202 and 326 ms on 124.
- **What:** in the local origin's folder (the one the
  [backup rules](#local-mode-backup-bd-med-nt9p325) name) the `.log` with the
  highest number, never the latest time. It is read from its first byte, one
  32 KB block in memory at a time, every piece's check number included. Only
  when nothing before the end is bad **and** the file ends inside a record, it
  is shortened to the end of the last complete record and synced. What goes is
  what the engine's own reader drops at that place. Then the same for the one
  MANIFEST that `CURRENT` names; an error at one file doesn't keep the other
  from being checked. `CURRENT` is only read. When it is missing, is anything but
  `MANIFEST-<number>` and a line end (a path counts as invalid), or names a file
  that isn't there, no MANIFEST is touched.
- **What counts as bad** is exactly what the engine's reader reports as damage (LevelDB's
  `db/log_reader.cc`, the same file in WebView 113, 124 and 160.0.8195.60; bd med-4kmt.22), because on such a report it deletes the database.
  Four shapes that only look damaged follow it too. In the last, partly filled block a
  piece that claims more bytes than the file has is an unfinished end, whatever its type and
  length say. A first piece without content, then the record from its start, is fine.
  A piece of type 5 with a right check number is the reader's own number for the end of the
  file: cut there. One of type 6 outside a record is passed over. LevelDB doesn't write the
  last three today. [`leveldb-refused.mjs`](../android/qa/leveldb-refused.mjs) compares the rule
  with a copy of the reader, over 40,000 rebuilt refused writes, 40,000 with saves and clean-ups and 40,000 random logs: no difference.
- **Never touched:** a file with a clean end or with zeros at its end; every other file in
  the folder, a MANIFEST that `CURRENT` doesn't name included; an account's folder; Local
  Storage. Nothing is written or copied, and only [a damaged
  database](#a-damaged-database-is-set-aside-bd-med-4kmt22) is moved, all of it.
- **Only under the engine's own lock:** an old process of the app that is still
  alive could go on writing behind the cut, and that would damage a healthy
  database. So the shell first takes the engine's lock on the existing `LOCK`
  file, without waiting, holds it over both cuts and lets it go before the first
  WebView. Held by another process, or any error while taking it: nothing is cut
  in this start. No `LOCK` file: nothing is cut either, and the file is not made;
  without the lock, cutting nothing is the safe side. Its size and time don't change.
  It is in the backup, so a restored phone gets the cut in its first start (scenario
  `local-backup` checks). **No other code may ever open `LOCK`:** closing it
  while our own engine runs drops the engine's lock (`LogCutTest` checks).
- **The rule** is [`android/qa/leveldb-log.mjs`](../android/qa/leveldb-log.mjs);
  the Kotlin copy must answer the same for every file in
  `android/app/src/test/resources/leveldb-log/` (written by
  `leveldb-log-cases.mjs`). Change the script first, never the copy alone.
- **It can't stop a start:** everything is caught, out-of-memory included, and
  the cut is not tried again in that process.
- **Diagnostics:** one line per file and process, `shell log cut <kind> …ms=<n>`
  and `shell manifest cut <kind> …ms=<n>`: `cut
  bytes=<n>` (with `unsynced <class>` if only the sync failed), `clean`, `bad … aside bytes=<n>` (what was set
  aside, blobs included; left out if it can't be read) or
  `bad … aside failed <class>` (next section), `unfinished` (not cut: the WebView is new enough, or the other file is bad), `no-folder`, `no-log`,
  `changed` (the file grew while it was read) or `error <class>`;
  for the MANIFEST also `no-current`, `no-name` and `no-file`. `no-folder`,
  `no-lock`, `in-use` (another process has the database open; tried again
  for about a second [after a restart](#the-restart-on-a-full-phone-bd-med-4kmt19)) and an
  error while taking the lock stand for both files, in the log's line.
  The two times add up to all that the check adds to a start, but for storing the
  last line. No path, no content. `clean`, `unfinished` and `no-folder` say that nothing was
  wrong and nothing was done; each keeps only its latest line per file (`Diag.append`),
  because every reminder's start writes one and they would push out the line
  about a cut. Every other kind stays, each time.

Limits:

- **A log that already has saves behind the half record** when the cut first runs
  (damage from before the update, or saving on after a full disk). Two outcomes.
  The save behind it is long enough to end the half record wrongly: the log reads
  as bad, the database is set aside, and the loss screen shows. Or the
  save is **short**: the log still reads as unfinished, and the cut removes that
  save together with the half record. The older records stay, but an entry the
  person had seen as saved is gone without a message. The engine drops that save
  too, and without the cut everything is gone one start later. The same holds for
  the MANIFEST: a short entry behind a half one goes with it, as in the engine.
- **A new start while Android 15 backs the app up** (C6; by reading, the damage
  reproduced on a computer only; for SQLite not reproduced: a backup between two
  steps of its own could copy the `-wal` and the database file from different moments). The backup runs inside the app's process and
  opens and closes `LOCK`, which releases the engine's lock. A new start at that
  very moment doesn't see that the old process still has the database open, and may
  cut a file it is writing. Two outcomes. The cut hits the MANIFEST: the database is
  deleted at the second start (loss screen). It hits the log: the app opens as usual,
  but the saves of the next start are gone **without a message**. The shell can't
  prevent it. Leaving `LOCK` out of the backup is no way out: a restored phone would
  get no cut in its first start.
- **Damage elsewhere** in the files is not covered; it can end on the loss screen
  or with part of the records: a whole record with a right check number but wrong
  content, an older `.log` (only the newest is read), a missing table file.
- **A full disk** when the app goes on saving in the same process is not covered by
  the cut alone: the next save lands behind the half record, as above. For that the
  app restarts itself (next section).

QA scenario
[`log-cut`](#unlocked-account-the-qa-soft-authenticator-bd-med-nt9p25).

### A write refused on a full phone (bd med-4kmt.24)

A full phone refuses a write at a multiple of 4,096 bytes, and the engine's own clean-up can then
go through behind the half entry, in the same process. The engine reports that as damage at the next
opening. So where the log is bad or unfinished, the shell looks at what stands behind the half
entry: byte by byte, for whole entries (type 1, inside the file, check number right, content a write
batch with nothing left over).

- **A clean-up** only deletes, and only keys that start with `00 00 00 00 32`, the engine's notes for
  undoing a save. An entry without any operation is one too. It confirms nothing to the page, and
  the engine does it again at its next start.
- **So is the engine's mark that an undo is over** (bd med-4kmt.28), when it is alone in its entry: one put, key `00 00 00 00 32 01`
  and the save's number (one varint, nothing more), value exactly `10 01`. Losing it costs nothing: the save was refused, and
  the engine undoes it again. A commit writes the same key with an empty value: that confirms a save and is no
  clean-up. Nor is the mark in one entry with the undo's own writes (after saves over 1 MB): the folder is still set aside.
  Behind an unfinished end it counts only if no other piece with a right check number stands there (a first, middle or last
  one, also alone): that can be part of a confirmed save, so the folder is set aside.
- **Repaired:** the log is bad, the MANIFEST is not, the half entry has its whole header (a type
  and a length that LevelDB writes) and is cut short, no other piece with a right check number stands in front of the
  first whole entry, that entry starts at a multiple of 4,096, and from there clean-ups
  follow one another to the last byte. The bytes from the last complete record on go to
  `no_backup/wg-aside-<n>.end` first, then the log is cut there. The engine then undoes the refused
  save, which the page was told had failed.
- **The same across a block's border:** a refused entry that lay across the border of two 32 KB blocks can have its first
  piece whole up to the border and no second one. The first entry behind then starts exactly at the border, where the
  open record should go on. From there the same holds. Damage of any other kind at a border is not this shape.
- **The look itself fails** (no memory, or a read error behind a bad end; an unfinished end is not read again): it
  is tried once more. After that a bad log is set aside unrepaired, and behind an unfinished end the start goes on as if nothing stood there, with `look error <class>` in the line: our
  own error says nothing bad about the file.
- **On a phone without any room** the end can't be kept; the log is cut all the same, which needs no room.
- **Only clean-ups behind an unfinished end** (the half entry claims more bytes than the file still has): nothing is repaired. It
  is an ordinary unfinished end: cut without keeping it where the WebView's version needs that, otherwise left to the engine.
- **Behind:** the end is only unfinished, so the engine would open the database, but a whole entry
  that is no clean-up stands behind the half one, or the mark together with a part of a split entry: perhaps a confirmed
  save, which would be missing without a word. The folder is set aside like a bad one.
- **Everything else** is as before: a bad log is set aside, an unfinished end cut where the WebView's version needs it. The look, the repair
  and setting aside run on every version.
- **Diagnostics:** `repaired bytes=<n> cleanups=<n> size=<n>` (`repaired unkept …` without the kept end), `behind size=<n> aside …`, and `bad size=<n>
  almost <why> aside …` where whole entries stand behind the damage but it isn't that shape:
  `manifest`, `header`, `grid` (not at a multiple of 4,096), `between` (more than the half entry in front of the clean-ups:
  a whole piece, or whole entries), `whole` (the damaged entry isn't cut short), `gap` or `other`
  (no clean-up).

Limits: when the look fails twice behind an unfinished end and a confirmed save did stand there, that save is missing without
a word. An entry in two pieces, as at a border between two blocks, is no whole entry for the look. Behind a bad end the
folder is set aside then; behind an unfinished one with only deletes the entry goes with the end, as in 1.0, even if it is a confirmed save (bd med-4kmt.31). The clean-up of a large restore is
usually split. On a phone that stays full, the start after a repair can end set aside too, when the
engine's undo lands behind a refused clean-up; nothing is lost then. Each repair leaves a file until an
erase, unless it could not be kept: all of the log from the half entry on, about 0.5 KB in the cases seen, more
where the refused entry or the clean-ups are larger. It is evidence, not a way back. The log is shortened in place, without a
copy of the folder: if the engine still finds damage somewhere else afterwards, such as in a table file, which the look doesn't read, it
deletes the database, and only the kept end is left.

## A damaged database is set aside (bd med-4kmt.22)

Where the log or the MANIFEST is bad, the engine would delete the whole database at the
next opening, the person's only copy. So the shell moves it out of the engine's reach, as it
is, in the same place as the cut: under the engine's lock, before the first WebView
(`LogCut.setAside`).

- **Where to:** `no_backup/wg-aside-<n>.leveldb`, and the blob folder beside the database,
  if there is one, to `no_backup/wg-aside-<n>.blob`. Each time the next free number, so
  nothing is ever overwritten. `no_backup` is in no backup list. A rename on the same volume:
  no data is written, so it needs no room. Never a copy.
- **Order:** the blobs first. Next to a fresh database the engine deletes a blob folder it
  finds. Killed between the two, the next start still finds the damaged log and moves the rest
  to the same number. `LOCK` goes along, still held. Both files are read before either
  is cut: when one is bad, the other's unfinished end stays too. Only when an error ended the first read of
  the MANIFEST and a second one finds it bad is the log already cut: what is set aside then lacks its unfinished end.
- **The person** sees the loss screen, as after a deletion: the page finds no records under
  `has-data`. The texts are the same. With less than about 100 KB free the engine can't make a
  new database either: then first "can't be opened right now", and the loss screen once there is room.
- **A move that fails** is as bad as before this: the start goes on and the engine deletes the
  database. The blobs go back; if that fails too, they stay in `no_backup` until an erase. One line
  says so. No copy, no second try.
- **Deleted by an erase only,** the kept ends of repaired logs too: `local.reset` (Settings → Erase) and the wipe of "Join and
  erase" (`LocalWipe`). When a file can't be deleted, both answer an error; Settings then says
  that the erase did not finish. Until the next try or a restart that page saves nothing; the next
  try, also after a restart in the empty app (past its first-run screen), deletes the rest. "Start new"
  on the loss screen keeps it: the page sends `local.reset {keep: true}` there, and only there. A restore there
  keeps it too: it sends no `local.reset`.
  Uninstalling removes it.
- **Nothing reads it yet.** A repair is planned (bd med-4kmt.23).

**Known limit in 1.0: the loss screen although the records are still on the phone.** After a save that a
full phone refused, the engine's own mark "undo finished" can stand behind the half entry. The mark is
harmless, but it is a write, so the repair above counts it as `behind` and the folder is set aside.
The person sees the loss screen, and in 1.0 it stays after there is room again, until a restore or "Start
new": nothing opens the folder yet, and 1.0 has no log of its own to rebuild from (later versions with a
usable one do: [cloud-mode.md](cloud-mode.md), *Rebuild*). Seen once in 75 tries on WebView 161, never in 180 on 113 and 124; every confirmed save was in the
folder. It survives "Start new" and goes only with an erase (Settings, or "Join and erase"), with
the app's data cleared in Android's settings, or with uninstalling. After 1.0 a phone that gets into this shape opens with its
records (bd med-4kmt.28, above). A folder that 1.0 has already set aside stays aside until bd med-4kmt.23 brings it back.

Limits: each further damage adds a folder of a few MB until an erase, also on a full phone,
where the engine's deletion used to make room for a restore. A restore that such a phone refuses can
itself end as a damaged database: it is set aside too, and each further try can take more room.
Way out: free room elsewhere on the phone first, then restore again. Only last "Start new", then
Settings → Erase: that also deletes what was set aside, perhaps the person's only records.
**Joining an account after a loss does not delete it:** "Start new" left no records, so the invite
sheet offers no erase. Way out: back to the app without an account, Settings → Erase.
**"Join and erase", Try again more than 10 minutes after the last failed try** erases nothing any more and says so
each time (bd med-4kmt.25). Way out: Not now, back to the app without an account, Settings → Erase.
**An erase that failed is forgotten at a restart** (one cut off in "Join and erase" is not, see below): nothing then tells the person that files are left. Erasing again
deletes them, and with them what was entered since.
**A phone that locks exactly at `local.reset`** keeps the attest key when the app is closed before the next try. It names
a server record that no longer exists.
**Not back below this version:** an older build doesn't know these folders, so its erase answers
that all is deleted and leaves them. A database whose state was still
`none` (LocalState) opens as a new install without a word, as before. With no room at all the
diagnostics line may never reach the disk.

QA scenario
[`bad-log`](#unlocked-account-the-qa-soft-authenticator-bd-med-nt9p25).

## Join and erase: all or nothing (bd med-4kmt.34)

The engine can't delete a database it can't open: `deleteDatabase` answers an error and every
file stays; with a foreign comparator name in the MANIFEST, WebView 124 even answers success. So
the shell removes the database itself. `LocalWipe.run`, in this order:

1. **Mark:** an empty file `no_backup/wg-erasing-<n>`, on the disk before anything else happens.
2. **Move:** the local origin's folders of both engines and the blobs, by rename, to
   `no_backup/wg-aside-erase-<n>` (`LogCut.takeStore`). Nothing in them has to be readable. It
   waits up to 5 s until this process has no file of the database open (`/proc/self/fd`).
3. **Page:** Cache Storage, service workers, localStorage.
4. **Delete:** what was set aside earlier; `local.state` = `none`; the moved database; the app's own log.

- **One empty folder stays,** the blobs' one (`LogCut.leaveToBackUp`). It is in the backup's list; with nothing to
  back up the transport refuses the app, and the last backup would keep the erased records.
- **A failure** up to the write of the state puts the database back; state and log are as they were.
  When the moved files or the log can't be deleted, the state goes back and the log stays, from which the page
  rebuilds the records (without a log: the loss screen). A failed erase leaves no mark.
- **Killed in the middle:** the mark is still there, and the next start does the erase again before
  any local page (`LocalWipe.resume`), also when the app opens without the account. There a page that fails
  doesn't stop the erase: the database may have been moved before the kill. `<n>` counts the starts: the
  third one leaves out the page, so a page that ends the process each time can't lock the person
  out. Without the page localStorage may stay. What still fails then (a file that can't be moved or deleted) drops the mark.
- **Still open after 5 s:** then the database is not one the engine can't open, and moving it would
  pull it from under the engine. The page deletes it, as before; the emptied folder goes
  too if it is let go meanwhile.

Erase in Settings (`local.reset`) is another path and has not changed: the page deletes there.

QA scenario `join-erase-damaged`.

## The restart on a full phone (bd med-4kmt.19)

On a full phone Chromium closes the database after a refused write. Opened again in
the same process, it can be lost (9 of 15 tries with the cut, 0 of 15 when nothing
opened it again; Android 15, WebView 124). So the page opens nothing, calls
`app.restart`, and the new process makes the cut before the first WebView
([`AppRestart.kt`](../android/app/src/main/java/com/example/medtracker/AppRestart.kt)).

- **Order:** the page's process is ended (`WebViewRenderProcess.terminate()`, where the
  WebView has a process of its own;
  `destroy()` alone only queues its work on the thread that ends here), the `shell`
  and `diag` settings still waiting in `apply()` are written, the owed message is
  noted, the app is started again, its process ends. Nothing after the first step
  stops the end; a failed write is a diagnostics line.
- **No answer means accepted.** A refusal is always an error and comes before the
  first step. Without an answer the page opens nothing, however long it takes.
- **Started again only in front.** In the background, or with a file picker, print,
  Settings or Android's permission window on top, the process only ends; the next
  opening is a new one. A file being picked at that moment is not delivered. The
  permission window stays, and closing it leads to the home screen.
- **`restarts`** (0 to 3): automatic restarts in a row. One more than this process's
  own number when it is younger than 60 s, else 1; `{fresh: true}`, the person's own
  *Try again*, gives 2. At 3 the page stops asking; if it asks all the same within
  those 60 s, the shell ends the app and doesn't start it again; a system message
  (Toast) then says "Your phone may be full. Free some space." The number travels in
  the launch, never on disk, with the time since boot: it counts only in a process that started 0
  to 10 s after that, and not in an activity Android rebuilt. It stays the same for
  the life of the process.
- **`note`**: the app restarted by itself and the page has not told the person yet. In
  `wg_local_state`, set by a restart without `fresh` or `quiet`; cleared by
  `local.state {noted: true}`, `local.reset` and `LocalWipe.run`. A full phone may
  refuse it, so the launch carries it too, under the number's rule, and each start, stop
  and restart tries to store it again. It is missing only when the disk refused it up to
  the end of a process that no restart followed.
- **`quiet`**: `app.restart {quiet: true}` counts like any other, but sets no new `note`
  and keeps an owed one: the start's first reading failed, no save was lost.
- **`full`**: `app.restart {full: true}` said that the phone had no room, for the
  message's extra line. Only in the launch, never stored: `false` after a restart that
  only ended the app. It ends with the message. Only a restart that sets a message counts:
  with `quiet` or `fresh` it is ignored, and an owed message keeps what it said. The
  no-room line shows if at least one of the owed messages came from a restart with `full`.
- **Reminders:** an alarm that goes off while the process ends is lost, and with it the
  next one. The first start after a restart sets it again from the stored rows, also
  behind the app lock and at "can't be opened". On a full
  phone a past row on the disk may have rung already, and the dose been taken. So a past
  row rings only if it came due in the last minute, or while the phone was off or
  starting (up to an hour ago, as after every boot), and never if the old process knew
  that it was posted: the launch carries that. Without the exact-alarm grant, after a
  restart that started the app again, any past row of the last hour rings that the old
  process didn't know as posted: its late alarm may still have been to come. After an end
  without a start no launch tells what was posted. Opened by hand, a past row then rings
  only by the first rule, also without the grant: one whose late alarm was still to come
  is dropped, rather than ringing for a dose already taken. Later repeats still ring; with
  reminders set to ring only once there is none, and only Today shows the dose. Before the end the shell writes the list again, if the disk
  takes it now, and an end without a start sets the alarm again too.
  On a full phone the list and the mark get the spare file's room (Full phone, above); the old list is left only where that fails too.
  Limit, on a phone that stays full: a reminder that came due later than 2 minutes after the phone started,
  before Android told the app of the start or while its first alarm was still inexact,
  doesn't ring if the app is opened first and restarts. Today shows the dose. Take on a
  reminder shown twice records one dose.
  A reminder that is due and has not rung when the started page sends its list stays in it (bd med-9chj, Schedule above).
- **The old process still has the database open** (`in-use`): the cut is tried again for
  about a second, only in a process a restart started and before its first WebView, on every WebView
  version: an engine opened over an unchecked log could delete a damaged database. If
  it is still held then, `local.state` answers `restarts: 3`: the page opens nothing and
  shows "can't be opened". The first `in-use` line stays in the log also when a later try
  worked: the last line of a start counts.
- **A save picker answered after the process ended:** the file to save is gone. The
  app says that the file could not be saved. Limit: the document the picker made stays,
  empty. It is not deleted, because nothing proves that it isn't the person's own file.

Limits: another app can start the activity with a forged number, which shows one
"can't be opened" screen and touches no record. A running rest timer, an opening
from a reminder that waits behind the lock, and a backup running at that moment are
lost with the process. So are the last seconds of `localStorage`, which Chromium
writes with a delay: a delete still in its Undo time comes back, and a stock number
can stay old until the next change of the stock. L8: writes refused more than 60 s
after each start restart the app every time, without an end to the row. An opening
already waiting in Chromium's queue when the database closes can still run before the
process ends (seen on WebView 113 with 0.2 MB left), and the records can then be lost;
the page prevents it by opening one database, once (med-4kmt.20).

QA scenario
[`app-restart`](#unlocked-account-the-qa-soft-authenticator-bd-med-nt9p25).

## Local mode: the bundled app (bd med-nt9p.32.2)

The Android half of local mode (epic `med-nt9p.32`, the twin of
[ios.md → Local mode](ios.md#local-mode-the-bundled-app-on-wgapplocal-bd-med-o7zq4)):
the APK carries the web app and the shell serves it on
`https://appassets.androidplatform.net`, a separate origin from every account,
so local IndexedDB never mixes with an account's. The mode switch, first run
and bridge ops are below ([Local mode: the shell](#local-mode-the-shell-bd-med-nt9p324)).

The EU medicine register is bundled too: choosing **Settings → Features → Check
names in → EU register** lets the editor's **Check name** button load it (opening
or saving a medication never does, bd med-w6gx.37) from the local `appassets.androidplatform.net` origin. The explicit `medtracker-ema-*`
Cache API cache stores the register on that origin and reuses it after an app
relaunch; `LocalApp`'s HTTP `no-store` header does not disable this cache.
Storage is best-effort: if denied or evicted, an already loaded register still
works in memory and a later page load needs to read the bundled asset again.
The choice persists locally across relaunches and travels with a move into an
account; a move that replaces the account's store with no choice made on the
phone starts it on EU, a Merge keeps the account's own
([cloud-mode.md](cloud-mode.md#eu-medicines-register-on-device)). The local US
option needs an account and performs no name check without one.

- **Bundle (CI only):** `android.yml` (and `android-qa.yml`, with `QA=1` and
  prefix `android-qa`) runs [`ios/bundle-web.sh`](../ios/bundle-web.sh) before Gradle with
  `WG_BUNDLE_OUT=android/app/src/main/assets/web` and
  `WG_BUNDLE_PREFIX=android`: `web/static`, `web/cloud` and `web/domain` from
  the checked-out revision, `index.html` with the fingerprints set to
  `android-<run number>` and the classic `<script src="/js/local-boot.js">`
  first. The dir is git-ignored and never committed; debug, release and the
  AAB all carry it (~11 MB). A web change therefore re-runs `android.yml`
  (path filter: `web/static|cloud|domain/**`, `ios/bundle-web.sh`) — build
  and tests only, releases stay dispatch-only and `deploy.yml` ignores it.
- **Verify step:** *Check local-mode bundle in the debug APK* fails the run
  unless `unzip -l` lists `assets/web/index.html`,
  `cloud/js/local-boot.js`, `cloud/js/apishim.js`, `domain/bp.js` and
  `static/js/core/utils.js`, the document loads `local-boot.js` and not
  `cloud-boot.js`, and no `cloud/qa/` driver or test suite came along.
- **Serving:** [`LocalApp.kt`](../android/app/src/main/java/com/example/medtracker/LocalApp.kt)
  answers MainActivity's `shouldInterceptRequest` while local mode is on and
  the host is the asset host (any other host: `null`, the normal network —
  cloud mode is unchanged). GET only (else 405); the path routes like an
  account host via `LocalOrigin.file`: `/` → `web/index.html`, `/static/*` and
  `/domain/*` their trees (so `apishim.js`'s `../../domain/` imports resolve),
  everything else → `web/cloud/` (`/js`, `/css`, `/vendor`, and `/qa/` only in a
  QA bundle); `..`, `.`, a trailing slash or a missing asset → an explicit 404,
  never the network. MIME by extension (`text/javascript` for `js`/`mjs`),
  `Cache-Control: no-store` so a new build never serves stale assets from the
  WebView cache. Not `WebViewAssetLoader`: its root mapping does not fit the
  three-tree layout.
- **CSP:** every response carries `LocalOrigin.csp(hosts)` = cmd/cloud's
  `cspPolicy` with `connect-src 'self'` plus `https://<h>` and `wss://<h>` per
  host — never a wildcard (the account-document invariant). `hosts` is the
  native mirror in the `shell` SharedPreferences under `wgLocalEgressHosts`
  (space-separated; `.4`'s `setEgressHosts` writes it with the `egress.go`
  rules: ≤ 8 bare lowercase DNS names, a list accepted or rejected whole); an
  invalid stored value reads as no hosts.
- **Routing/CSP/MIME** live in Android-free
  [`LocalOrigin.kt`](../android/app/src/main/java/com/example/medtracker/LocalOrigin.kt),
  checked by `LocalOriginTest` (the `ios/Tests/main.swift` cases) in
  `testDebugUnitTest`.
- **Debug entry:** the QA launch extras of `.4` (`--ez wgLocalMode true`,
  below) replaced the temporary `wgLocalApp` extra.

### Emulator run (QA scenario `local-app`)

```bash
gh workflow run android-qa.yml --ref <branch> -f scenario=local-app
```

Launches with `--ez wgLocalMode true`, reloads with request listeners attached, waits for
`MedTrackerCloudReady` and `#app`, screenshots the shell, then fetches `/`,
`/js/apishim.js`, a missing path and `https://example.com/` from the page: the
CSP header (`connect-src 'self'`, no wildcard), `no-store`, the JS MIME, the
404 and the refused cross-origin fetch are asserted; any other failed or
≥ 400 load fails the scenario. Everything lands in `results.localApp`. Not in
`all` (`local-smoke` is the local scenario there).

## Local mode: the shell (bd med-nt9p.32.4)

Twin of iOS `Shell.swift` (bd med-o7zq.5, .9), in
[`MainActivity.kt`](../android/app/src/main/java/com/example/medtracker/MainActivity.kt):

- **Mode:** the `shell` SharedPreferences boolean `wgLocalMode`
  (`LocalOrigin.MODE_KEY`) wins over a stored account host. Local: home is
  `https://appassets.androidplatform.net/`, `shouldInterceptRequest` serves
  it from `LocalApp`, only that host navigates inside the app, and a load
  error or 404 on it is logged to the diagnostics log and keeps the page —
  except a miss of the app document itself, which shows N4 · local (*Can't
  open Med Tracker*, Try again and Copy diagnostics only — no exit, bd med-ta2n.12).
- **First launch = local mode** (bd med-ta2n.12, contract med-ta2n.7 §9): with
  no stored account the shell stores `wgLocalMode=true` and opens the bundled
  app, whose web W1 is the first run — nothing native is drawn (N1/N2 and the
  Play code scanner are deleted; F1 scans with `window.Barcode` in the
  WebView). An install upgraded while on the old native first run lands here
  too (a pending move stash is dropped, as on any entry to local mode; the
  local records stay). **Native exits** — the launcher *Switch account*, N4's
  *Use another invite* / *Switch account*,
  `X-Account-Gone` and `account.leave` without args — all go through
  `forget()`: local mode (move stash dropped, bd med-nt9p.49), host and
  `leaveHost` removed, home with `?invite=1` so the web opens F1. The local
  lock is turned on from Settings → App lock ([Lock](#local-mode-lock-bd-med-nt9p329)).
- **One vault at a time:** reminders (`Notifications`), their taps
  (`https://<vault>/?tab=…`), file grants and camera/mic (`Files`) and the
  bridge all follow the open vault: the account host, or the asset host in
  local mode. **Every mode change clears the alarms**, so a reminder of the
  other vault never fires or opens the wrong origin. Leaving local mode is
  only `local.leave {url}` (the web's F1 / *Turn on sync*); each origin keeps
  its own WebView data, so local mode again (or the account address) finds
  it. The only thing carried across is the move stash
  (`move.stash` → `move.take`, below): one file, never backed up, deleted
  after the import or when local mode is entered again.
- **Bridge:** `wgNative`, `wgFiles`, `chrome.js` and `files.js` are injected
  on `https://*.<base>` and `https://appassets.androidplatform.net`; a
  message is answered only from the open vault's top-level https page
  (`LocalOrigin.bridgeCaller`, else `forbidden`). Local-only ops — an account
  page gets `unsupported: <op>` (`LocalOrigin.opAllowed`):

  | op | does |
  |---|---|
  | `setEgressHosts {hosts}` | `LocalOrigin.validHosts` (≤ 8 bare DNS names, whole list or `invalid hosts`), stored under `wgLocalEgressHosts`; replies `{changed, saved}` — the page reloads itself when `changed` is true and the next document's CSP `connect-src` lists the hosts. `saved: false` (bd med-vy29): a full phone refused the write; this process uses the list, the next one the older list until the page sends its own again, which it does at every start. The page logs it |
  | `local.reset` | the page erased its storage: removes the host mirror, clears reminders, deletes the move and leave stashes and the invite slot (A4), replies `true`. First it deletes the app's own log (`erase failed` when it can't, and nothing else is reset: see `log.erase`; with `keepLog: true` the order is another one, see there), then it sets `local.state` to `none`; when that write fails the rest still goes, but the reply is error `write failed` (bd med-4kmt.5). It also deletes every [database set aside](#a-damaged-database-is-set-aside-bd-med-4kmt22), with the same error if one stays; not with `{keep: true}` (a JSON `true` only), which only "Start new" on the loss screen sends. `{dropAttest: true}` (bd med-egb3; a JSON `true` only, `LocalOrigin.dropsAttest`), which the page sends only after `POST /api/attest/delete` answered `204`: before replying, `Attest.drop()` also deletes the Keystore entries of both the current and the attested alias and removes `alias`, `attested` and `counter` from `wg_trial` with `commit()`, so the next enroll mints an unlinkable key. `pass` stays (it may name an older bucket the delete did not reach; a pass for a deleted bucket, also one restored from Auto Backup, is refused with `trial_pass_invalid` and the page enrolls without it), and so does `keyN`, so a new alias never reuses an old name |
  | `local.state {set?, noted?}` | does the local origin hold records (bd med-4kmt.5, [`LocalState.kt`](../android/app/src/main/java/com/example/medtracker/LocalState.kt)): replies `{state, restarts, note, full}`, `state` = `none`, `has-data` or `lost`; nothing stored = `none`. With `set` (one of the three) it stores the value first; anything else is error `invalid state` and stores nothing, a write that does not reach the disk is error `write failed` and the old value stays. The state it already has is not written again, so a full disk does not refuse it. The WebView can delete a damaged database, and the empty one looks like a new install, so the value lives outside it: prefs file `wg_local_state`, written with `commit()`, never in the backup rules. The page decides every change (med-4kmt.2); the shell writes `none` itself in `local.reset` and in `LocalWipe.run`, once the database is out of the engine's reach and before it is deleted (bd med-4kmt.34). Every `lost` answer, get or set, arms the reminder alarm again from the stored rows (`Notifications.arm`): a force-stop drops the alarm, and behind the loss screen no page sends a new list. `restarts`, `note` and `full` belong to [`app.restart`](#the-restart-on-a-full-phone-bd-med-4kmt19); `{noted: true}` ends `note` (`write failed` when that does not reach the disk). Emulator proof: `local-state`, `local-lost`, `invite-link` (reset, join and erase, an account page refused), `local-backup` |
  | `app.restart {fresh?, quiet?, full?}` | ends the app and, when it is in front, starts it again (bd med-4kmt.19, [`AppRestart.kt`](../android/app/src/main/java/com/example/medtracker/AppRestart.kt)): [the restart on a full phone](#the-restart-on-a-full-phone-bd-med-4kmt19). Never answered once accepted; refused with `forbidden` or `unsupported: app.restart`, before anything changed. Also accepted behind the app lock |
  | `log.info`, `log.begin {gen}`, `log.append {gen, rows}`, `log.complete {gen}`, `log.read`, `log.erase` | the app's own log of the records (bd med-4kmt.14.1, [`LocalLog.kt`](../android/app/src/main/java/com/example/medtracker/LocalLog.kt)), from which a lost database is rebuilt. **Release gate:** `BuildConfig.LOCAL_LOG`, on in debug (and so in QA), off in release: not listed, `unsupported: …`, no directory. One append-only file, `no_backup/log/<host of the calling page>/active` (beside it an empty `complete-<gen>.<random id of this log>` once `log.complete` has answered, and `active.replaced` while a `log.begin` is under way), in no backup; it holds the records as plain text in the app's private storage, like the database itself. At the first call after a start the file is rewritten (bd med-4kmt.14.2) when it still holds an older entry of a deleted record or of one whose newest row came with `clean: true`, or when more than half of it is entries a newer one replaced: one entry per `type` and `id`, delete entries included, written beside it, synced, renamed over it. So the content of a deleted record is gone from the active log at one of the next starts, and so is the old text of an edited diary note, once the page sends notes with `clean` (med-4kmt.14.5); until then it is in the file. Usually that is the next start; a change that had not reached the log before the app stopped is appended after that start's rewrite and takes effect one start later. Other old versions stay until more than half of the file is outdated, or until one of those two causes a rewrite. A kept log (until an erase), one set aside (until the new log is complete) and a damaged one are never rewritten and keep all they hold. A rewrite that fails (a full phone) leaves the old file and one diagnostic line; the next start tries again. A row is `{id, type, ts, del, body, clean?}` (`clean`: what this row replaces goes at the next start after it is in the log; which rows carry it is the page's choice; anything but a boolean is `invalid rows`); the shell never parses `body` and logs only an error's kind and counts. `log.append` stores all rows or none and answers `{done}` once they are synced to the disk; errors `wrong generation`, `too large` (several rows over `maxAppend` characters of bodies together, or one row over `max`), `invalid rows`, `write failed`. It is the one op answered behind the app lock. `log.read` answers `{gen, rows}`, one body per `type` and `id`, both opaque text (highest `ts`, then the later one); errors `no log`, `not complete`, `too large` (over `max`), `read failed`. `log.info` → `{gen, complete, entries, chars, max, maxAppend, damaged, kept}`; `kept` is the number of kept logs. An append a stop cut short is cut off before the next one; any other damage (a broken entry with a readable one behind it, the generation line, the "complete" line even at the end) is never cut: `log.info` says `damaged: true` (`complete` also when only the `complete-…` file tells; `gen` null when it can't be read), `log.read`, `log.append`, `log.complete` and a `log.begin` that drops answer `damaged`, and the file stays as it is. An end that was answered and can't be read any more while the app runs is damage too, and stays it after a restart: an empty `damaged-<gen>.<random id of this log>-<length>` is written before the answer (without room for it: one diagnostic line, and the next start cuts that end). `log.read {damaged: true}` answers what can be read of one that was complete, also the whole rows of an answered append whose end went bad; the name of that file ends with the length up to which rows were answered, and nothing behind it counts (a failed append that could not be taken back). Rows of an append a stop cut short never count. A file that can't be opened, or of a newer format: `read failed`, `write failed`. An erase never reads the file first. `log.begin {old}`: `drop` (the default) deletes the active log, `aside` keeps it as `aside-<random id>` until the new one is complete, `keep` as `keep-<random id>` until an erase; a kept log is never replaced, and nothing reads one yet. Whatever keeps the active log also turns every `aside-…` into a `keep-…` first. A begin that fails or is stopped leaves the old log or the new one. Deleted by `log.erase` (else `erase failed`), `local.reset` (before anything else: not deleted, it answers `erase failed` and resets nothing, so no log is left over an emptied store; see `keepLog` below) and `LocalWipe.run`, last of all; when the log can't be deleted there, the answer is `erase failed` and the state is as before. All three delete the kept logs too. `local.reset {keepLog: true}` makes the active log a kept one instead, whatever its state (without an active log or one set aside it just resets). Its order is another one: first `local.state` becomes `none` (`write failed` and nothing changed when it can't), then the log is kept (`erase failed` when it can't: the reset stops there, so the log is still the active one and neither the reminders, the Today widget's list nor anything else was cleared; the shell puts the old state back, but `none` may stay stored), then the rest. After a stop in between the log is still the active one over a store without a generation, which the page reports as a loss again. Any other value of these arguments is refused and nothing changes: `unsupported: old`, `unsupported: damaged`, `unsupported: keepLog` (the last also for `true` in a release build). Emulator proof: `own-log` |
  | `local.leave {url?}` | without `url`: replies `true`, stays in local mode and reloads home with `?invite=1` (F1; nothing else changes, the move stash stays; bd med-ta2n.12). With `url` (bd med-ta2n.12.1): `AccountUrl.parse` or `invalid url` (nothing changes; a `null`/empty/non-string `url` too), else `true` and `enterAccount` — the account opens on that URL, the move stash is **kept** for it, the leave stash and the invite slot go. With `erase: true` too ("Join and erase", bd med-r1j2.8) **and a `/claim` path** (the add-device hand-off `https://<sub>.<base>/claim#<slot>.<TK>`; `Invite.armsErase`, bd med-r1j2.14, as iOS): the same open, nothing erased yet; the move stash is dropped (no merge) and the shell remembers the erase for that URL's host only (`wgJoinEraseHost` + `wgJoinEraseAt`) for 10 minutes, the add-device code's life — see `local.erase`. `erase: true` on any other URL (an invite) is a plain leave: nothing armed, the move stash kept |
  | `move.stash {vault}` | the local → cloud move (bd med-nt9p.32.17, [`Move.kt`](../android/app/src/main/java/com/example/medtracker/Move.kt)): writes the vault v1 JSON string to `no_backup/move/vault.json` (temp file + rename, one stash at a time, replaces the old one); `invalid vault` when missing, empty or not a string, `too large` above 64 MB (UTF-8 bytes); replies `true` |
  | `leave.take` | local pickup (bd med-o7zq.36.3): replies `{vault}` or `null`; does not delete (same as `move.take`) |
  | `leave.clear {back?}` | deletes the leave stash, replies `true`; with `back: true` (the page's pickup was cancelled, bd med-o7zq.42) and an account remembered by `account.leave {then: "local"}` (`leaveHost`), replies `{back: true}` and reopens that account |
  | `lock.status` | `{on, available}`: the lock's state, and whether the phone has a screen lock ([Lock](#local-mode-lock-bd-med-nt9p329)) |
  | `lock.set {on}` | the phone's own check, then the choice; `true` once applied, `false` when refused or cancelled |
  | `base.post {path, body, headers?}` | local mode's invite request and attested feedback, POSTed by the shell (contract med-ta2n.24 §A, bd med-ta2n.27, [`BasePost.kt`](../android/app/src/main/java/com/example/medtracker/BasePost.kt)) — the shell's only native egress, so the local CSP never needs the base host. `path` exactly one of `LocalOrigin.BASE_POST_PATHS` (`/api/attest/challenge`, `/api/attest/delete` (the erase, bd med-egb3), `/api/attest/enroll`, `/api/attest/feedback`, `/api/invite-requests`), sent to `https://` + `BuildConfig.BASE_DOMAIN`; `body` a string sent as its UTF-8 bytes verbatim (the attest assertion binds it), ≤ 5 MiB; `headers` only `X-Attest-Key-Id` / `X-Attest-Challenge` / `X-Attest-Assertion` (≤ 8 KiB). The shell adds `Content-Type`/`Accept: application/json`, follows no redirect, keeps no cache or cookies, bounds the call at 30 s off the main thread and logs nothing. Replies `{status, headers, body}` for any HTTP status (headers: only `X-Attest-Challenge`, `X-Trial-Remaining`, `Retry-After`; body ≤ 64 KiB). Errors: `no base`, `invalid path`, `invalid body`, `body too large`, `invalid headers`, `network`, `response too large`. Only a user tap or the page's outbox drain calls it, so a cold start stays zero-egress. Tests: `BasePostTest.kt` (loopback server) |

  The `attest.*` ops are local-only too
  ([Free trial](#local-mode-free-trial-bd-med-nt9p3284)). Account-only — the
  bundled app gets `unsupported: <op>` (`LocalOrigin.ACCOUNT_OPS`):

  | op | does |
  |---|---|
  | `account.leave {then?, forget?}` | replies `true`, then forgets the account host (bd med-nt9p.32.13, iOS twin PR #1179): with `{then: "local"}` straight into local mode (Settings → Account *Use this phone without an account*); with `{then: "local", forget: true}` (bd med-r1j2.19, iOS twin med-r1j2.18) the same plain local home but `leaveHost` removed, so no *Return to account* (`forget` without `then: "local"` is the no-arg leave; `shell.ops` lists the marker `account.leave.forget`, which itself answers `unsupported`); without args local mode with F1 and no way back (`leaveHost` removed; after an account delete, bd med-ta2n.12). Nothing is erased: the account and its origin's WebView data stay. With `{url}` (bd med-ta2n.12.1): as `local.leave {url}`, `then` ignored, and the move stash is **deleted** (a stale one must not land in the next account) |
  | `move.take` | the new account's pickup (bd med-nt9p.32.17): replies `{vault}` (the stashed string) or `null` when there is none; does not delete, so a failed import retries on the next open |
  | `move.clear` | deletes the stash once the page imported it, replies `true` |
  | `local.erase` | **listed in both modes** (`SHARED_OPS`: the local page's Join-and-erase probe, `invite.js` `join`); in local mode a no-op replying `true`. Account side, "Join and erase" (bd med-r1j2.8; the page calls it from `cloud-boot.js` `finishJoinErase` once the joined account booted unlocked): only when the open account's host is the one `local.leave {url, erase: true}` remembered and that was ≤ 10 minutes ago (`Invite.eraseDue`), it clears `local.reset`'s native share — host mirror, `leaveHost`, move and leave stashes — and wipes the local origin's storage with [`LocalWipe.kt`](../android/app/src/main/java/com/example/medtracker/LocalWipe.kt): a throwaway WebView (no bridge) loads one shell-served page on `https://appassets.androidplatform.net` that clears Cache Storage, service workers and localStorage from inside the origin and reports completion through its title (10 s timeout). The database, the state and the log go [all or not at all](#join-and-erase-all-or-nothing-bd-med-4kmt34). sessionStorage belongs to each WebView, so the wipe leaves the localStorage marker `wg-shell-session-wipe` (iOS's name and semantics) and a document-start script in the shell's own WebView (`LocalWipe.SESSION_JS`, `addDocumentStartJavaScript` scoped to the asset origin; bd med-r1j2.14) clears that view's sessionStorage — first-run step, leave/pickup keys — and removes the marker at the next local page, before any app script. Only that origin: the joined account's origin shares the profile and is kept. No `WebStorage.deleteOrigin` (bd med-r1j2.12): it leaves localStorage and can't be awaited, so a sweep still pending after the reply could delete what a local page writes next; androidx.webkit's site deletion needs a newer WebView than minSdk guarantees. The reply waits for the wipe: `true` once done (flag spent); any failed step answers error `erase failed`, the native share stays and the flag is **kept** for Try again, its 10 minutes counted again from the failure if they had not run out by then (bd med-4kmt.25). A wipe that succeeds after they ran out still spends the flag and clears the share; a leave stash the account's page wrote since it was opened stays, it belongs to the next local records. Reminders and the invite slot are not touched: `enterAccount` already cleared the local ones, and these now belong to the account. No flag, or another host's: a no-op replying `true` that spends the flag. This host's flag out of time (or the clock set back before it): nothing is wiped, error `erase expired` (iPhone's text too), the flag stays, so a second try is not told "done" either. Host and flag are stored in one write, so a full phone keeps both or neither. Entering local mode again or opening any account also clears the flag, so a later unlock never erases. Only `{enrolled: true}` acts (bd med-r1j2.12, same contract as iOS #1347): a bare `{}` — what an older cached `cloud-boot.js` sends on every unlocked boot, failed joins included — is a no-op replying `true` that keeps the flag. While a wipe runs (`LocalWipe.gate`, process-wide; at most 10 s for the wipe page and twice 5 s for the engine to let the database go; the log's deletion has no limit, bd med-4kmt.14.11) every load of the local origin waits for it (`load()`), so a switch to local mode, its import or restore never writes data the wipe then deletes. A second wipe while one runs answers `erase failed` |
  | `leave.stash {vault}` | account → local (bd med-o7zq.36.3, a second `Move` over `no_backup/leave/vault.json`): same contract and errors as `move.stash` (`invalid vault`, `too large`, `write failed`), but **account mode only** |

  **The move stash** (`Move.kt`, `MoveTest`): the two origins share no
  storage, so the shell carries the local vault to the new account in one
  app-private file, `noBackupFilesDir/move/vault.json`. It is plaintext in the
  same app sandbox as the local origin's plaintext IndexedDB (the epic's
  decision: no local encryption layer), so no new exposure; it never leaves the
  device (no egress, no privacy-manifest row) and is **never backed up**:
  `no_backup/` is excluded from every backup by the platform, and the Auto
  Backup include-list never names it either. It is deleted by `move.clear`
  (after the import), `local.reset`, `account.leave {url}`, and whenever local mode is entered again
  (`account.leave {then: "local"}` and every native exit: the move was
  abandoned, the next one stashes afresh); `local.leave` with or without a url
  keeps it, since that is the hand-off. Its contents never reach the diagnostics log or an error
  reply. Emulator proof at the bridge: QA scenario `move-ops` (not in `all`, it
  claims the run's invite) — mode gates, `invalid vault`, the file in the
  `run-as` listing after the stash, kept by `local.leave`, deleted by Switch account, and in the
  new account the pickup clears it, then a seeded stash: `move.take` returns
  it and keeps the file, `move.clear` deletes it. The user path end to end is
  `local-to-cloud-seamless` ([Moving to a cloud account](#moving-to-a-cloud-account-bd-med-nt9p3210)).

  **The leave stash** (account → local, bd med-o7zq.36.3): the mirror image in
  `noBackupFilesDir/leave/vault.json`, a second `Move` instance with the same
  plaintext/never-backed-up/no-leak rules and error strings. The account page
  writes it (`leave.stash`, account mode only) just before
  `account.leave {then: "local"}`; the local page picks it up (`leave.take`,
  `leave.clear`, local mode only). It is deleted by `leave.clear`,
  `local.reset` and opening an account (`open()`, `local.leave`/`account.leave {url}`); a cancelled pickup sends
  `leave.clear {back: true}`, which also reopens the account the leave came
  from (bd med-o7zq.42). It is **kept** across
  `setLocal(true)` and `forget(thenLocal)` (that is the hand-off) and across
  `local.leave`. The `move.*` ops are unchanged. `move-ops` also covers it
  (gates, stash, kept into local mode, take/clear, `local.reset`, `open()`).

  Both modes: `ping`, `chrome`, `diag.append`, `diag.read` (replies the same text Copy diagnostics copies: redacted device header plus the stored log, with legacy `health … error <Class>: <message>` text cut by `Diag.scrub`; bd med-vjxz.2), `notifications.*`, `health.*`,
  `widget.set` ([Today widget](#today-widget-bd-med-3p2h2-med-3p2h3)),
  `invite.pending` / `invite.clear` / `clipboard.read` ([Invite links](#the-shell-bd-med-nt9p5)),
  `app.openSettings` (no args → `true` once launched; bd med-r1j2.19: the camera-denied
  *Allow camera in Settings*, `media-capture.js` `openSettings`) — this app's page in system
  Settings (`ACTION_APPLICATION_DETAILS_SETTINGS`, `package:` Uri; no `FLAG_ACTIVITY_NEW_TASK`, so it stacks on the app's task and Back returns to the app),
  and `shell.ops`, which replies the array of op names this shell answers in
  the current mode (`LocalOrigin.ops`, one source with `opAllowed`) — the
  page's capability probe, so a row whose op an older APK lacks stays hidden
  (an APK before it answers `unsupported: shell.ops`).
- **QA extras (debug + `qa.test` base only, `DebugHooks`):**
  `--ez wgLocalMode true` enters local mode as Start does (persisted, no
  first-run tap); `--es wgQAScene <name>` opens `/?qa=<name>` (1–64 of
  `[a-z0-9-]`, `LocalOrigin.qaHome`, else the root). Release compiles the
  no-op twin; `android-qa.yml`'s release check counts `wgQAScene` in its dex.
  `LocalOriginTest` covers the scene parser and the bridge gating (including
  the `move.*` ops and `shell.ops` per mode).

### Local mode: lock (bd med-nt9p.32.9)

Optional and **off by default** — the twin of iOS `LocalLock.swift`
(med-o7zq.8), in
[`LocalLock.kt`](../android/app/src/main/java/com/example/medtracker/LocalLock.kt)
(pure state, `LocalLockTest`) and `MainActivity.kt`. A UI lock, not
encryption; reminders on the lock screen still show. Local mode only: an
account has its passkey, and cloud mode never shows or checks it.

- **Turning it on/off:** **Settings → App lock** in the app (`local-policy.js`
  `mountLocalLockRow`, Android shell only; iOS keeps its toggle in iPhone
  Settings). The change applies only after the phone's own check
  (framework `BiometricPrompt`, `BIOMETRIC_WEAK | DEVICE_CREDENTIAL`, no new
  dependency); turning on needs a screen lock. Stored as the `shell` pref
  `wgLocalLock`: absent on every install before it, so an upgrade never
  locks anyone out. Not in the backup rules, so a restored phone starts off.
  Stored before it applies (bd med-frxn): when the write fails nothing changes
  and `lock.set` rejects with `not stored`, as on iOS.
- **Lifecycle:** locked at launch and on every `onStop` (Home, Recents, a
  call, another app, the browser, the screen going off) except, while the
  screen is on, the app's own screens — what it starts through
  `startActivityForResult` / `startIntentSender` (file picker, save, share,
  print, the exact-alarm Settings page).
  Permission screens are not exempt (`requestPermissions` is final): the
  return from Health Connect's asks to unlock. The next return prompts
  **once**, when the activity is resumed **and** its window has the focus (bd
  med-5yht: `onResume` runs while Android still switches from the launcher; a
  prompt asked for then was refused, "Caller is not foreground", or closed again
  with the user-cancelled code, so the two can't be told apart afterwards); a cancel
  leaves the lock screen (N3: the mark tile at the splash's spot, *Med Tracker
  is locked* → *Unlock*), no prompt loop; a failed check (any prompt error but
  a cancel) adds the warn note "Not recognised. Try again, or use your screen
  lock."; a result from before a background is dropped.
- **Leaving with one of the lock's prompts open** (bd med-ntfw): Android stops
  the app before or after that prompt's answer, so both orders must lock.
  *Turn off*: the stop locks and a later answer, a yes too, changes nothing; the
  lock stays on. *Turn on*: a later yes leaves it on and locked, as on iOS.
  *Unlock*: covered already, so its prompt stays valid — a phone may show the PIN
  as a screen of its own, which stops the app too — but its answer counts only
  if the app is back within 10 s (`LocalLock.AWAY_MS`); later the return locks and
  asks. The 10 s run from the answer's arrival, not from its handling by a busy
  app. The answer to a destroyed activity counts for nothing, and every start
  takes over the stored setting. **Limits** on a phone with such a PIN screen
  (none known): the lock can't be switched off, and if the way back from the PIN
  took over 10 s every time, the app would ask again each time (slowest measured: 2 s).
- **While locked:** the WebView is detached from the window (the page is
  hidden, so `visibilitychange` work waits), every load is deferred, a
  reminder tap is kept and opened after the unlock, Files' bridge ignores
  the page, and every `wgNative` op answers `locked` except `log.append`
  (`{done}` or an error, nothing stored; bd med-4kmt.14.1). While the lock is on,
  `setRecentsScreenshotEnabled(false)` keeps the app-switcher snapshot
  blank; no `FLAG_SECURE`, so screenshots (and the QA harness) still work.
- **No screen lock any more** (removed after the lock went on): the check
  passes — the lock never strands the only copy of the records.
- **Known gap:** leaving the app *from* one of its own picker/print/share
  screens with the screen on locks only at the next stop (a ponytail note
  in `onStop`); the screen going off there still locks (an `ACTION_SCREEN_OFF`
  receiver, registered only while the lock is on). A share sheet over the
  page is not dismissed.

### Device check (CI debug APK, local mode)

**Historical — not an owner step.** The owner's phone checks, on the Play build,
are batch B of the [Owner checklist](#owner-checklist).

1. Fresh install, airplane mode → the bundled app opens straight into the
   web W1 module picker (no native screen): it renders offline,
   `wg-local-vault` on `<html>`, no network requests in `chrome://inspect`.
   Pick modules (or *Skip*).
2. Add a med, kill and reopen: still there, no first run.
3. Settings → Reminders → Allow → a reminder fires; a dose reminder's tap opens
   that dose's take sheet in local mode. *Emulator-covered: android-qa
   `reminders-offline` (both system grants, the app killed, the tap; on an
   account). The phone keeps real-OEM doze and reboot.*
4. Save a BYOK key in Settings → AI & integrations: the page reloads once
   and the provider host is in the document CSP (`chrome://inspect`).
5. Settings → *Sync & backup*: the chip says *Unprotected*, the page shows
   *Sync needs an invite for now* (the Move row is gone, bd med-ta2n.5).
6. Erase → empty app, BYOK hosts gone from the CSP.
7. Claim a test account (invite link or F1), long-press → *Switch account*
   (lands in local mode on F1): both data sets intact; no reminder of the other
   vault fires.
8. *How to get an invite* opens the service landing page in the browser.
9. Settings → *Sync & backup* → *Paste* a test invite → *Turn on sync?* →
   *Turn on sync* → claim → the account shows the records
   with no Restore, and the toast once → *Switch account* (back in local
   mode): the local records are intact. Once more with
   the file fallback: *Sync & backup* → *Save a backup* → *Save to device* → file picker →
   *Switch account* → claim → Restore the file
   ([Moving to a cloud account](#moving-to-a-cloud-account-bd-med-nt9p3210)).
10. Lock (a phone with a screen lock): Settings → App lock on asks for the
    fingerprint/PIN; Home and back → one prompt, cancel → lock screen, no
    loop; *Unlock* opens it. App switcher shows no data. Settings → App lock
    off asks once more. A reminder tap while locked opens its section after
    the unlock. *(Emulator-covered: android-qa `reminders-offline`.)*

### Moving to a cloud account (bd med-nt9p.32.10)

The upgrade from local mode carries the records across the two origins in
the shell's **move stash** (bd med-nt9p.32.16-.19, shared design with iOS
med-o7zq.35; the web side is
[cloud-mode.md → C2e implementation notes](cloud-mode.md#c2e-implementation-notes)). Vault
format v1, no server change.

1. Local mode: an invite reaches the app (link, or Paste / Scan on Settings →
   **Sync & backup**, bd med-ta2n.5 — the old Settings *Move to a cloud
   account* row is gone) → the web P3 **Turn on sync?** sheet → *Turn on sync*.
   Only a shell whose `shell.ops` lists `invite.pending` gets it (older
   shells keep only the file steps below). The page exports the vault
   (`exportAll`, API keys included) and sends `move.stash {vault}` then
   `local.leave {url}`; the shell writes the stash and opens the invite's
   claim page directly. A rejected stash (`too large`, `write failed`) stops
   before the leave with the error on the P3 sheet (the file steps below
   still work).
2. Create the passkey, finish the wizard.
3. The account picks the records up by itself, right after the unlock
   (`pickUpMovedVault`: `move.take` → `restoreVault` → `move.clear` → reload).
   An empty account asks nothing; one with data asks the typed *Replace all
   your data?* (cancel keeps the stash and asks again on the next open). The
   import waits for the snapshot upload; one that did not land says why
   (*Not uploaded yet*) before the reload. After the reload a toast says *Sync
   is on · N records are on your account* once (N = the user records the
   stash carried). A stash with no user records is never offered as a
   Replace: an account with records drops it (`move.clear`) without a
   dialog; an empty one imports it silently (settings, keys); when the
   account's state is unknown (offline, failed pull) the stash is kept for
   the next open.
4. The local records stay: *Switch account* lands in local mode, which opens
   them again. Nothing prompts to erase them.

**With an invite (P3, bd med-ta2n.7).** On a v3 shell (`shell.ops` lists
`invite.pending`) an invite that reaches the app lands in the pending slot and
the page routes it at boot (one `invite.pending` read per page, before W1):
local mode with records → the *Turn on sync?* sheet (*Your N records move to
your account*); local with none → *Your invite is here* (the Play-referrer
first launch: *Sign in with fingerprint* / *Use without sync*, ahead of W1);
account mode → the *Switch account?* dialog (*Switch* = `account.leave {url}`,
*Keep this account* = `invite.clear`). *Turn on sync* / *Sign in* is
`CloudVault.moveToCloud({url})`: `move.stash {vault}` **always** (records or
not — `local.leave {url}` keeps the move stash, so skipping it could leave an
abandoned older stash for the new account), then `local.leave {url}`. Every
such tap is gated on `navigator.onLine !== false` (offline → an in-page error,
nothing stashed, no op). The shell clears the slot after the leave. A slot
older than 14 days (`receivedAt`) is cleared and ignored. **Older shells**:
no `invite.pending` in `shell.ops` → the page never reads a slot and never
sends `{url}` (a pre-v3 shell would ignore it and land on its native first
run after the stash was written); the file steps stay.

**The stash** is one app-private file, `noBackupFilesDir/move/vault.json`
(`Move.kt`): the vault v1 JSON in plain text, in the same app sandbox as the
local origin's plaintext IndexedDB (no new exposure), never backed up
(`no_backup/`), never sent anywhere, never logged. It is deleted after the
import (`move.clear`), by `local.reset`, and whenever local mode is entered
again (Switch account, `X-Account-Gone`) — that abandons the move (the next
one stashes afresh). There is no native screen that mentions a waiting move
any more (N1/N2 were deleted, bd med-ta2n.12). Op contract:
[Local mode: the shell](#local-mode-the-shell-bd-med-nt9p324) above.

**Fallback: the file** (bd med-nt9p.32.10, the file-based Move iOS ships,
[ios.md → Backup, restore, move to cloud](ios.md#local-mode-the-bundled-app-on-wgapplocal-bd-med-o7zq4)),
for shells without `move.stash` and when the stash is refused:

1. Settings → *Sync & backup* → **Save a backup** → the passphrase sheet (a
   passphrase is optional; without one the API keys are in plain text and the
   page asks first) → *Backup ready* → **Save to device** → the shell's *Save
   to device* (Downloads) or *Share*.
2. The shell's **Switch account**: local mode with F1 open.
3. Claim the invite (paste or scan it in F1); in the new account Settings → Backup & import → Restore
   → choose the file (an empty account skips the confirm).

Accounts are **invite-only** ([architecture.md](architecture.md), no
self-serve signup): Settings → *Sync & backup* says *Sync needs an invite for
now* and offers *How to get an invite* — the request-an-invite sheet when the
shell has `base.post` (bd med-ta2n.14, .27), else the service landing page
`https://<BuildConfig.BASE_DOMAIN>/`, the build's own address, never committed.

**Emulator proof** — QA scenarios `local-to-cloud-seamless` (the P3 invite
path) and `local-to-cloud` (the file fallback); each script's header lists
its steps. Neither is in `all`: each claims the run's one invite, which
`smoke` takes there; no retry.

```bash
gh workflow run android-qa.yml --ref <branch> -f scenario=local-to-cloud-seamless
gh workflow run android-qa.yml --ref <branch> -f scenario=local-to-cloud
```

| Run | Result |
|---|---|
| Owner phone | not run — not in the [Owner checklist](#owner-checklist) (emulator-covered) |

### Local mode: free trial (bd med-nt9p.32.8.4)

The anonymous trial (AI, the operator's food database, voice calls) in local
mode — the twin of iOS `Attest.swift`, in
[`Attest.kt`](../android/app/src/main/java/com/example/medtracker/Attest.kt)
(bytes in `AttestWire.kt`). The page side is unchanged: `local-policy.js`
keys on `window.Attest` (`native/attest.js`'s android impl), `local-trial.js`
sends the Android enroll body. Server: [cloud-mode.md → Android — Play
Integrity](cloud-mode.md#android--play-integrity).

| op (local mode only) | does |
|---|---|
| `attest.status` | `{supported, base, attested}`, no network. `supported`: Google Play services available **and** the build has `PLAY_CLOUD_PROJECT_NUMBER` **and** a base domain. `attested`: the current key was handed to the page by an enroll |
| `attest.enroll {challenge}` | `{kind:"android", keyId, publicKey, integrityToken, pass?}`. The current AndroidKeyStore EC P-256 key (alias `wg-attest-<n>`, sign-only, SHA-256, no user auth) or a new one when none is usable; `keyId` = base64url-nopad(SHA256(SPKI DER)), `publicKey` the SPKI DER (std base64); the Play Integrity **standard** request's `requestHash` = base64url-nopad(SHA256(challenge ‖ keyId ‖ SPKI DER)). The token provider is prepared once per process, lazily in the first enroll (re-prepared once on `INTEGRITY_TOKEN_PROVIDER_INVALID`). A failure rejects with the Play error constant name only |
| `attest.setPass {pass}` | stores the server's trial pass; `""` deletes it |
| `attest.assert {challenge, bodySha256}` | `{keyId, assertion}`: counter + 1 is stored **before** signing; assertion = counterBE32 ‖ SHA256withECDSA(SHA256(challenge ‖ bodySha256) ‖ counterBE32). `no_key` when there is no usable key — the page enrolls again |

- **State:** SharedPreferences `wg_trial` (pass, key alias, attested alias,
  counter). Nothing is logged: the diagnostics log is user-copyable, and
  neither the token nor the pass may reach it.
- **Reinstall:** Keystore keys never restore, so a reinstall rejoins its
  trial bucket only through the pass: `shared_prefs/wg_trial.xml` is in the
  Auto Backup include rules ([Local mode backup](#local-mode-backup-bd-med-nt9p325)).
  A restored file brings the pass and counter back but not the key, so the
  first enroll makes a new key and presents the pass. Without a backup (off,
  or no encryption) a reinstall founds a fresh bucket. The consent text says
  where the code is kept (`Attest.copy.trialCount`) and promises no rejoin.
- **Play-installed build:** the server accepts `PLAY_RECOGNIZED` by default,
  which only a build installed from Play gets; a sideloaded CI APK reads
  `UNRECOGNIZED_VERSION` and needs the server's
  `PLAY_INTEGRITY_ACCEPT_APP_VERDICTS` window.
- **QA / emulator:** android-qa.yml builds without the project number, so
  `attest.status` answers `supported:false`: the trial row is hidden and there
  is zero egress. Play Integrity cannot pass on the emulator anyway. The
  `local-smoke` scenario (bd med-nt9p.32.6) should assert exactly that.
- **Tests:** `AttestTest.kt` pins the derivations against the same vectors as
  `internal/playintegrity/vectors_test.go`, the assertion layout and the
  counter.

## Play Integrity setup (owner)

Owner-only Google Cloud setup for the Android free trial (bd med-nt9p.32.8.1, a human bead). Nothing from this goes into the repo or chat; do it whenever suits.

1. **Google Cloud Console** → pick the project you used for Play (or create one) → note its **project number** (Dashboard → Project info).
2. **APIs & Services → Library** → search "Google Play Integrity API" → **Enable**.
3. **IAM & Admin → Service accounts → Create service account**, name it `play-integrity-verifier`. No roles needed. Open it → **Keys → Add key → JSON** → a file downloads.
4. Store that JSON in stash: `~/stash/kv put secrets/play-integrity-sa-json "$(cat <file>.json)"`, then delete the downloaded file. Never paste it into chat or Zulip.
5. **Play Console** → the app → **Test and release → App integrity → Play Integrity API** → **Link a Cloud project** → choose the project from step 1.
6. **GitHub** → repo → Settings → Secrets and variables → Actions → **Variables** → new variable `ANDROID_PLAY_CLOUD_PROJECT_NUMBER` = the project number. Either a variable or a secret of that name works (the workflow reads the variable first, then the secret).

Later, after the server part merges (owner approval asked then): the JSON goes onto the production server as `/app/data/secrets/play-integrity.json`, and the stack gets `PLAY_INTEGRITY_PACKAGE_NAME` and `PLAY_INTEGRITY_SERVICE_ACCOUNT_FILE=/app/data/secrets/play-integrity.json`. If prod then answers 403, grant the service account **Service Usage Consumer**. See [environment.md](environment.md) for the variables.

## Play Store submission (bd med-nt9p.69)

The one page for the whole submission (bd med-nt9p.11; the Health Connect part
is med-0xad.8); the twin of
[ios.md → App Store submission](ios.md#app-store-submission-bd-med-w6gx8).
Paste the texts as they are and fill the `<…>` placeholders privately. One
build carries both modes (without an account, and with one), so there is one
Data safety form and one Health Connect declaration.

**Play Console menu paths below are from Google's docs, not seen by us.**

### Owner checklist

Have first: the release build (bd med-nt9p.74) on the internal testing track;
the screenshots and banner (bd med-nt9p.76, made by an agent); the public
support email and phone set as `SUPPORT_CONTACT` on the server
([environment.md](environment.md); `/support` and `/delete-account` are 404
until then); the Data safety wording approved by Miles. The Play account is an
organization account, so no closed test is required.

Console, about 60 minutes, in this order:

1. [ ] **App content → Health apps**, and **Health Connect**
   ([declarations](#health-connect-and-health-apps-declarations)). 15 min.
2. [ ] **App content → Data safety** ([form](#data-safety-form)). 20 min.
3. [ ] **Main store listing**: texts, category, contact, graphics
   ([listing](#listing-text-and-assets)). 10 min.
4. [ ] **App content**: [privacy policy](#privacy-policy); Ads **no**; content
   rating (no violence, no user-to-user content, no purchases; it records
   medical information and gives no advice); target audience 18 and over;
   government and financial features none; EU trader **no**. Not a medical
   device. 10 min.
5. [ ] **App content → App access**: "no account needed" plus fresh invite
   links ([Reviewer access](#reviewer-access-bd-med-nt9p12)). Links live 14
   days, so do 5 and 7 the same day. 5 min.
6. [ ] **Phone checks**, batches A, B and C below, about 30 min.
7. [ ] **Production**: promote the tested release, staged rollout, send for
   review. 5 min. While it waits, renew unclaimed reviewer links before they
   expire; after the review is final, clean up the reviewer accounts and add a
   note on med-nt9p.11 and med-0xad.8.

#### Phone checks

Only the build installed from Play: no USB, no debug APK, no `chrome://inspect`.
Note yes or no for each line, with a screenshot of anything that fails.

**A — signed into your account** (network on)

- [ ] Update from Play and open the app.
- [ ] Settings → Reminders & notifications (tap **Enable** if it is off) →
  **Send test notification** arrives.
- [ ] A medication reminder rings with the app closed, and in airplane mode.
- [ ] On the next one, swipe the app away, then tap the reminder itself (not its
  buttons) and watch: the sheet to take the dose should show within about 2
  seconds. If another screen shows first, don't tap; count the seconds until the
  sheet appears and tell us (on the slow CI emulator the previous screen stayed
  about 10 seconds).
- [ ] After restarting the phone, a reminder rings without opening the app.
- [ ] Passkey in Chrome, on a throwaway account only (about 5 min). Ask an agent
  for a spare invite link. First note your own account address (Settings →
  Devices & connectors).
  1. Open the link so that it opens in Med Tracker, answer **Switch**, and
     create the passkey there.
  2. In Chrome on the same phone open the throwaway account's address and tap
     **Unlock with passkey**.
  3. Does Chrome offer the passkey, and does the account open?
  4. In the app, check the address is the throwaway one, then Settings → Your
     vault → **Delete account**.
  5. The phone is now without an account, with the **Have an invite?** sheet
     open (the first screen may sit behind it). Tap **Not now**, and **Skip** if
     the first screen shows. Go back to your own account: Settings → Sync &
     backup → **Already have an account? Open it**. Send a test notification
     again.

**B — without an account.** Your account stays on the server. Records already
kept on this phone without an account are safe only if you never pick
**Replace**.

- [ ] Settings → Backup & import → **Save a backup** (a safety copy of the
  account), and note your account address.
- [ ] Settings → **Use this phone without an account** → **Leave**. A copy of the
  account's records comes along. If it asks **Records already on this phone**,
  keep **Merge** (records on both sides may appear twice). **Cancel** goes back
  to the account with its records unchanged.
- [ ] A new test medicine rings, and is still there after closing the app.
  Delete it afterwards.
- [ ] Settings → Health Connect on: a reading from another app appears in Vitals.
- [ ] Settings → **App lock** on: reopening the app asks for your fingerprint.

**C — free trial** (still without an account; this is bd med-nt9p.32.8.5 and
med-adje). Settings → AI & integrations → **Try it** → **Allow**. The trial has
daily limits; reaching one is not a failure.

- [ ] A meal from text (**Describe**) and from a photo (**Photo**).
- [ ] **Scan** a real barcode.
- [ ] A trial call (**Call agent**) describes a photo you send (**Send photo**).

Then go back: Settings → Sync & backup → **Already have an account? Open it** →
your address → **Unlock with passkey**. Do not use **Turn on sync** or paste an
invite here. What you logged in B and C stays on the phone, not in the account.
Send a test notification once more.

### Listing text and assets

Play Console → Grow users → Store presence → Main store listing. English only.

- **App name** (max 30): `Med Tracker: Private Log`
- **Short description** (max 80):
  `Private log for meds, blood pressure, weight, workouts, sleep and food`
- **Category:** Medical.
- **Contact details:** `<public support email>` and `<public phone>`; website
  `https://<base>/support`.
- **Full description** (max 4000):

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

HEALTH CONNECT (ANDROID 14 AND LATER)
Import blood pressure, weight, sleep, workouts (with distance and calories), steps, heart rate and blood oxygen. If you switch it on, the app also copies the blood pressure (with pulse), weight and workouts you enter to Health Connect.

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

**Graphics** (bd med-nt9p.76: the android-qa scenario
[`store-shots`](#local-mode-scenarios-bd-med-nt9p326), no alpha, from the invented demo
data set
[`tests/visual/demo-vault.json`](../tests/visual/demo-vault.json) and the
`store-*` scenes shared with iOS,
[ios-visual-testing.md](ios-visual-testing.md#store-screenshots)):

| Asset | Spec |
|---|---|
| App icon | 512 × 512 PNG, max 1 MB: [`web/static/icons/icon-512.png`](../web/static/icons/icon-512.png) |
| Feature graphic | 1024 × 500 JPEG or 24-bit PNG, no alpha |
| Phone screenshots | 2–8, PNG or JPEG, up to 8 MB each, each side 320–3840 px, **the long side at most 2.3 times the short**; for promotion eligibility at least 4 at 1080 × 1920 (9:16) or larger ([Google](https://support.google.com/googleplay/android-developer/answer/9866151)) |

Screenshots in order, with captions: Today "See what's due today"; Meds
timeline "Every dose, logged"; dose reminder "Take or snooze from the
reminder"; blood pressure chart, 30 days, "Your readings on one chart"; weight
with goal "Follow the trend"; workout session "Plans, sets and records"; food
day "Calories and macros"; first screen "No account needed".

### Data safety form

Play Console → Policy → App content → Data safety. Derived only from
[`web/cloud/js/privacy-manifest.js`](../web/cloud/js/privacy-manifest.js)
(the generated table: [cloud-mode.md → Privacy
boundary](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs));
every row names the manifest ids it comes from. Rulings applied (med-nt9p.11,
2026-10-19), not re-decided here:

- Health and fitness data is declared **collected**. Google does exempt data
  that nobody but the sender and recipient can read because it is end-to-end
  encrypted ([definitions](https://support.google.com/googleplay/android-developer/answer/10787469)),
  and the operator cannot read synced records (`vault`). The exemption does not
  cover us as a whole: AI, voice, Telegram and hosted MCP handle the same kinds
  of data readable.
- "Shared" for the AI providers is the careful answer.
- The optional free trial **shares** health text and meal photos with the
  operator's server and AI provider, plus an anonymous install id (Device or
  other IDs); at trial enrollment Google receives one Play Integrity token.
- Everything is **optional**: the app works fully with no account and no
  trial. It then sends only requests to an AI provider or food database the
  user added with their own key, and an invite request or feedback the user
  sends (`local-egress`). A cloud account and each carve-out is a choice the
  user makes.

Overview answers:

- Does the app collect or share any of the required user data types? **Yes.**
- Is all user data encrypted in transit? **Yes** (HTTPS only).
- Can users create an account? **Yes** (by invite, with a passkey).
- Does the app contain ads? **No.**
- Do you provide a way for users to request that their data is deleted?
  **Yes.** Account: Settings → Account & privacy → Delete account, in the app.
  On-device mode: Settings → Sync & backup → Erase data on this phone, which
  also deletes the anonymous trial record (`local-trial`). (A passkey made in
  the Android app may not open the account in a browser. If the "Passkey in
  Chrome" step of the owner checklist works, "or in any browser at the
  account's address" can come back here and in the rejection playbook.)
  **Delete account URL:**
  `https://<base>/delete-account` ([delete-account.md](delete-account.md): the
  account and the on-device erase; 404 until the server has `SUPPORT_CONTACT`).

Data types (every type not listed: not collected, not shared):

| Play data type | Collected | Shared (with whom, manifest id) | Ephemeral | Optional / required | Purpose | Manifest ids |
|---|---|---|---|---|---|---|
| Health and fitness → Health info | Yes | Yes: the operator's AI provider (`trial-ai`, `trial-chat`, `local-trial`), its ElevenLabs account and AI provider (`trial-voice`, `voice-llm-relay`, `local-voice`), Telegram (`telegram-relay`: reminder text naming medications, at Detailed, and the assistant's answers with any health data in them) | No | Optional | App functionality | `vault`, `record-type-tag`, `trial-ai`, `trial-chat`, `trial-voice`, `voice-llm-relay`, `local-trial`, `local-voice`, `mcp-hosted`, `telegram-relay`, `telegram-inbound`, `byo-openai`, `byo-elevenlabs` |
| Health and fitness → Fitness info | Yes | Yes: `trial-ai`, `local-trial` (activity text, exercise names), `trial-chat` (workouts the Telegram assistant looks up), `trial-voice`, `voice-llm-relay`, `local-voice`, Telegram (`telegram-relay`: the assistant's answers) | No | Optional | App functionality | `vault`, `trial-ai`, `trial-chat`, `local-trial`, `trial-voice`, `voice-llm-relay`, `local-voice`, `mcp-hosted`, `telegram-relay`, `telegram-inbound`, `byo-openai`, `byo-elevenlabs`, `workout-share-link` |
| Photos and videos → Photos | Yes | Yes: the operator's AI provider (`trial-ai`, `local-trial`: meal and workout-sheet photos; `trial-voice`, `local-voice`: a photo sent during a call) | No | Optional | App functionality | `trial-ai`, `local-trial`, `trial-voice`, `local-voice`, `feedback`, `local-feedback` (screenshots, encrypted to the developer) |
| Audio → Voice or sound recordings | Yes | Yes: the operator's ElevenLabs account (`trial-voice`, `local-voice`) | No | Optional | App functionality | `trial-voice`, `local-voice`, `byo-elevenlabs`, `feedback`, `local-feedback` (voice notes, encrypted to the developer) |
| Messages → Other in-app messages | Yes | Yes: Telegram (`telegram-relay`), the operator's AI provider (`trial-chat`) | No | Optional | App functionality | `telegram-relay`, `telegram-inbound`, `trial-chat` |
| App activity → In-app search history | Yes | Yes: RxNav (NIH) for drug names, only with "Check names in" on US register (`rxnav`; EU register sends nothing) | No (the term travels in the query string, so it can sit in HTTP access logs) | Optional | App functionality | `food-operator`, `local-food`, `rxnav`, `food-byo` |
| App activity → Other user-generated content | Yes | Yes: the operator's AI provider (`trial-ai`, `local-trial`: meal text) | No | Optional | App functionality | `trial-ai`, `local-trial`, `feedback`, `local-feedback` (including "Report this answer"), `invite-request`, `workout-share-link` |
| App activity → App interactions | Yes | No | No | Optional | App functionality; Fraud prevention, security, and compliance | `sync-metadata`, `push-relay`, `mcp-local`, `local-trial` (trial counters) |
| App activity → Installed apps | Yes | No (encrypted to the developer) | No | Optional ("Attach the app log" starts off) | App functionality; Analytics (see below the table) | `feedback`, `local-feedback` (the app log's header names the phone's password and autofill services; [Google's definitions](https://support.google.com/googleplay/android-developer/answer/10787469) of "Installed apps" and "optional") |
| Personal info → Email address | Yes | No | No | Optional | Account management | `invite-request` (the in-app "Request an invite" form) |
| Personal info → User IDs | Yes | No | No | Optional | App functionality, Account management | `account-existence` (the account subdomain), `telegram-relay` (the Telegram chat id) |
| Device or other IDs | Yes | Yes: Google receives a Play Integrity token at trial enrollment (`local-trial`) | No | Optional | App functionality; Fraud prevention, security, and compliance | `local-trial`, `local-food`, `local-voice`, `local-feedback` (the anonymous install key id); not in the 1.0 build: `native-push` (see below) |
| App info and performance → Diagnostics | Yes | No | No | Optional | App functionality; Analytics (see below the table) | `feedback`, `local-feedback` (the app log, only when "Attach the app log" is on), `feedback-error-lines` (account mode, only when "Attach recent app error lines" is ticked) |

**Why "Analytics" on Installed apps and Diagnostics; don't take it out:** the
app has no analytics code, but Google's purpose of that name covers what the
attached log is for. [Google](https://support.google.com/googleplay/android-developer/answer/10787469):
"Used to collect data about how users use the app or how it performs. For
example, to see how many users are using a particular feature, to monitor app
health, to diagnose and fix bugs or crashes, or to make future performance
improvements." The log goes only with feedback a person sends, so App
functionality stays too (Miles, Zulip message 122607).

Optional assumes the submitted build ships on-device mode; account-only build
→ mark these rows Required: Health info, Fitness info, App interactions, User
IDs (Miles, Zulip message 55824).

Not declared, and why (so a later reader does not add them by mistake):

- **Stays on the phone:** `local-records`, `local-mirror`,
  `local-notifications`, and `health-write-back` (a copy into Health Connect
  on the same phone; nothing is transmitted, so nothing is collected or
  shared). The phone's own Google backup of `local-records` is Google's
  backup, not ours.
- **Not "shared": user-initiated, to a provider the user configured:**
  `byo-openai`, `byo-elevenlabs`, `food-byo`, the BYO half of `local-egress`,
  and the hosted AI client of `mcp-hosted` (Play's exemption for user-initiated
  transfers).
- **Outside the app:** `feedback-telegram`, `nxk-import` and the bot path of
  `invite-request` start in Telegram, not in the app; `invite-play-referrer`
  happens on the invite web page and in Google Play before the install.
- **Not a data type:** `telegram-bot-token` and `mcp-pairing-key` (credentials
  the user creates), `device-platform-label` (`web`/`android`/`ios`, not an
  identifier).
- **Not in the 1.0 build:** `native-push`. The build has no Firebase
  configuration, so it gets no push token and no Firebase installation id;
  reminders are alarms the phone sets itself. When a build gets push (bd
  med-erq1.7), name both under Device or other IDs; the answer there stays Yes.
- **Not reachable today:** `gamification-narration` (Journey is hidden, bd
  med-8xw5). When it returns, add it to the Health and Fitness info rows.
- **Android System WebView:** usage statistics are off (`MetricsOptOut` in the
  manifest). WebView crash reports still go to Google, only for users who
  turned on "usage and diagnostics" on the phone; that is the system component
  under the user's own setting with Google, not collected by the app.
- **Not collected:** location (the IPs in `sync-metadata` are not used to
  locate anyone), contacts, financial info, calendar, files, web browsing.

### Health Connect and Health apps declarations

Play Console → App content → **Health apps**: tick **Medication and Treatment
Management**, **Activity and Fitness**, **Nutrition and Weight Management** and
**Sleep Management**. Not Medical Device, not Clinical Decision Support,
nothing for research. Regulated medical device: **no**.

Play Console → App content → **Health Connect**: one row per health permission
in [`AndroidManifest.xml`](../android/app/src/main/AndroidManifest.xml), these
14 and no others (10 read, including history; 4 write). Data is read only while
the app is open (no background reads), on Android 14 and later, after the user
switches Health Connect on in Settings. Read data goes into the user's own log
(`vault`, or the phone in on-device mode). If the user turns on AI features,
voice, Telegram or a connected AI app, those services can receive it too, as
the privacy policy describes. It is never used for advertising and never sold.

| Permission | Feature that uses it | Justification |
|---|---|---|
| `READ_BLOOD_PRESSURE` | Health Connect import → Vitals, blood pressure | Imports readings from a cuff or another app so the user sees them beside their medication log. |
| `READ_WEIGHT` | Health Connect import → weight history | Imports weigh-ins into the weight history and trend chart. |
| `READ_SLEEP` | Health Connect import → Vitals, sleep | Imports sleep sessions into Vitals. The app has no manual sleep entry, so this is its source. |
| `READ_EXERCISE` | Health Connect import → workout history | Imports workout sessions so all workouts are in one history. |
| `READ_HEART_RATE` | Vitals heart-rate card; an imported workout's average | Shows heart rate in Vitals and the average of an imported workout. |
| `READ_TOTAL_CALORIES_BURNED` | An imported workout's energy | Shows the calories of an imported workout. |
| `READ_DISTANCE` | An imported workout's distance | Shows the distance of an imported workout. |
| `READ_STEPS` | Vitals daily steps card | Shows daily step totals in Vitals. |
| `READ_OXYGEN_SATURATION` | Vitals blood oxygen card | Shows blood oxygen readings in Vitals. |
| `READ_HEALTH_DATA_HISTORY` | The first import; requested only where Health Connect offers it | Lets the first import include readings older than 30 days. |
| `WRITE_BLOOD_PRESSURE` | "Also write my entries" (off by default) | Copies the readings the user enters, if they switch on "Also write my entries". |
| `WRITE_HEART_RATE` | "Also write my entries" | Copies the pulse the user noted with a blood pressure reading. |
| `WRITE_WEIGHT` | "Also write my entries" | Copies the weights the user enters. |
| `WRITE_EXERCISE` | "Also write my entries" | Copies completed workouts: start, end and type only. |

The debug build adds `WRITE_STEPS`, `WRITE_OXYGEN_SATURATION` and
`WRITE_SLEEP` (and repeats two of the writes above) in
`android/app/src/debug/AndroidManifest.xml` for the QA writer; the release AAB
does not contain them, so they are not declared.

### Exact alarms and the other permissions

**No exact-alarm form.** Play's declaration is for `USE_EXACT_ALARM` only
([Google](https://support.google.com/googleplay/android-developer/answer/9888170)),
which the app does not request. It requests `SCHEDULE_EXACT_ALARM`, granted by
the user on Android's *Alarms & reminders* page, for medication reminders at the
scheduled minute; without it reminders still fire, inexactly.

The rest of the manifest's `uses-permission` lines, for a reviewer's question:

| Permission | Why |
|---|---|
| `INTERNET`, `ACCESS_NETWORK_STATE` | The account's sync and the user's providers; offline detection (normal permissions, no prompt) |
| `POST_NOTIFICATIONS` | Reminder notifications; asked when the user taps Enable |
| `RECEIVE_BOOT_COMPLETED` | Re-arms the reminders after a restart or an app update |
| `CAMERA` | Food barcode scan, meal photos, scanning an invite QR; asked at first use |
| `RECORD_AUDIO` | Voice calls with the assistant, voice notes in feedback; asked at first use |
| `MODIFY_AUDIO_SETTINGS` | Audio routing for those voice calls in the WebView |
| `VIBRATE` | The workout rest timer's vibration |
| `USE_BIOMETRIC` | The optional app lock in on-device mode (fingerprint or face, the screen lock as fallback) |

With the 14 health permissions and `SCHEDULE_EXACT_ALARM` that is every one of
the 24 `uses-permission` lines in the main manifest. Libraries (Firebase
Messaging, Play Integrity) add their own entries to the merged manifest; Play
Console's App bundle explorer lists them and they need no declaration.

### Privacy policy

- **URL:** `https://<base>/privacy` (the deployment's `CLOUD_BASE_DOMAIN`),
  the HTML rendering of [privacy-policy.md](privacy-policy.md); public, not a
  PDF, the same URL as on iOS. Set it in App content → Privacy policy, and in
  the Health Connect declaration.
- **Check before submitting:** on the phone, open Med Tracker's entry in
  Health Connect's app permissions and its privacy-policy link: it opens the
  rationale screen (`PermissionsRationaleActivity`), whose link must be the
  same `https://<base>/privacy`.
- **Matches the Health Connect table:** the policy's section 5 covers all 14
  permissions above by category — blood pressure, weight, heart rate, sleep,
  workouts with their calories and distance, steps and blood oxygen, the
  Android read of data older than 30 days, and the four writes (bd
  med-nt9p.71). Keep it in step when a health permission is added.

**Rejection playbook:**

- **Minimum functionality / "a website in a WebView":** point at what only the
  app does: Health Connect import and write-back, reminders at the exact
  minute that survive a restart, the camera barcode scan, download, share and
  print, the biometric lock, and on-device mode, which runs with no network
  and no account.
- **Health apps / Health Connect policy:** a type judged "not used" → name its
  feature from the table above and where it shows; if the feature is gone,
  remove the permission from the manifest instead of arguing. History access
  → the first-import justification.
- **Data safety mismatch:** usually an SDK collecting something undeclared
  (Play Integrity) → it is under Device or other IDs. Firebase Messaging is in
  the app but not configured in 1.0, so it issues no push token and no
  installation id. A real gap → add a privacy-manifest
  entry first, then the row here, then the form.
- **Exact alarms:** only `SCHEDULE_EXACT_ALARM`, user-granted, for medication
  reminders; no `USE_EXACT_ALARM`.
- **Account deletion:** in the app (Settings → Account & privacy → Delete
  account), described at the Delete account URL.
- **App access:** the reviewer could not sign in → on-device mode needs no
  sign-in; send fresh links from *Reviewer access*.

**Redo when:** a health `uses-permission` line in the manifest changes →
re-check the Health Connect table and the Data safety Health/Fitness rows; a
privacy-manifest entry is added, removed or changes what it carries → re-check
the Data safety table (and the iOS privacy label).

## Reviewer access (bd med-nt9p.12)

The app is invite-only and unlocks only with a passkey bound to the account's
own subdomain, so there is no username or password to hand over. Reuse the
iOS runbook in [ios.md → Reviewer access](ios.md#reviewer-access) unchanged:
mint a sacrificial link plus three fresh ones with `./cloud admin invite` in
the real production container (Portainer exec), dry-run the sacrificial one,
check the other three with `register/begin`, re-mint or `reset-claim` on delay
or resubmission, clean up after the review is final. Claim URLs, recovery
codes and the owner's account never go in this repo.

**Play Console → App content → App access** ("All or some functionality is
restricted"; add instructions). Suggested wording, with the links filled in
privately:

> No account is needed: the app works on the device alone, with the logs,
> Health Connect import, reminders and export; on the first screen ("What do
> you want to track?") pick the modules and continue. To test the cloud account:
> accounts are invite-only and have no password. Paste
> invite link A into the "Have an invite?" sheet (or open the link on the phone) and create a passkey on this device
> (Google Password Manager; a screen lock is required). The account starts
> empty. Link B is for testing account deletion (Settings → Account &
> privacy, shown as "Your vault" → Delete account); link C is a spare, for a new device or a
> reinstall. Suggested walk-through: add a medication, record a dose and a
> blood-pressure reading, open History, enable reminders. Health Connect
> import needs data in the reviewer device's Health Connect. Contact for a new
> link: <phone/email answered within a day>.

Links expire 14 days after minting if unclaimed; mint just before
submission.

A reviewer without an invite can use the app as it opens (local mode: no
account, no passkey); its upgrade path to an account is
[Moving to a cloud account](#moving-to-a-cloud-account-bd-med-nt9p3210).

## Friends: install the APK

Before (or without) Play, friends sideload the release build. It is signed
with the **upload key**, so that key's SHA-256 must be listed in
`ANDROID_CERT_SHA256S` on the cloud (next to the debug key and Play's App
Signing key), or passkeys will not bind to the app:
`keytool -list -v -keystore upload.jks | grep SHA256`. Never commit it.

Owner, per build: Actions → **Android** → Run workflow → pick the branch →
tick *publish_apk_release*. Needs the upload-key secrets (without them the run
skips the release build and names what is missing). The run publishes a GitHub
pre-release `android-v0.1.<run>` with `medtracker.apk`; send friends its link
and an invite from `./cloud admin invite`.

Friend, on an Android 12+ phone:

1. Open the release link and download `medtracker.apk`.
2. Allow *Install unknown apps* for the browser or Files app when prompted,
   then open the APK and install.
3. Open Med Tracker, paste the invite link, create the passkey.

A Play install and this APK share the package but not the signature:
uninstall one before installing the other (the vault is on the server and
unlocks again with the passkey, but local-mode data would be lost). Updating
means installing the newer release over the old one.

## Test version next to the real app

Every other build has the real package: it replaces the installed app, or demands an uninstall,
which deletes what is kept only on the phone. For trying something new, Actions → **Android test app**
(`android-test-app.yml`, bd med-3p2h.11) → Run workflow → pick the branch builds one that
is installed **next to** the app; the run's artifact `medtracker-test-app` holds the APK (7 days).

- It is the release build with `ANDROID_TEST_APP=1` (`app/build.gradle.kts`): package `<real>.test`,
  name *TEST Med Tracker*, widget *TEST Today*, and `src/testapp/AndroidManifest.xml` over the main
  manifest. Signed with the stable debug key, so a newer test version installs over an older one.
  A dispatch without that key fails. It signs whatever the picked branch holds: dispatch reviewed branches only.
- The workflow has no Play step, no release secret and no write permission.
- **Only without an account.** Not in it: sign-in and passkeys (bound to the real package), invite
  and add-device links (they stay the real app's), push, the free trial, and writing to Health
  Connect (the real app would import those readings). Reading from Health Connect works.
- Its records, reminders, widget and permissions are its own. Its icon and its reminders say
  *TEST Med Tracker* (the workflow changes the title in the bundled `reminders.js`); texts inside it, and the
  test notification from Settings, still say "Med Tracker". A medicine entered in both
  apps reminds twice.
- `android/check-test-app.sh` checks the built APK in every run; QA scenario `test-app` installs it
  next to the app on the emulator: reminders of both, an update, the removal.

For the person who tests:

1. Open the `.apk` file on the phone and tap *Install* (allow it if Android asks). Your own app stays as it is;
   the new one is called **TEST Med Tracker**.
2. Open it and add a made-up medicine, not one you really take. Its reminders come next to your real ones.
3. Some buttons are there but don't work in this version: signing in, invites, "Turn on sync" and writing to
   Health Connect.
4. When you are done, uninstall **TEST Med Tracker**, not Med Tracker. If you install it again later, Android may
   bring back your old test entries.

## Known limitations

- **OEM background killers.** Xiaomi, Huawei, Oppo, Samsung and others may kill
  the app or drop its exact alarms; reminders can then arrive late or not at
  all. Allow unrestricted battery use and, where offered, autostart for the app
  (see dontkillmyapp.com for the per-vendor steps). A force-stop (Settings →
  Force stop, or some OEM "clean" buttons) cancels every alarm until the app
  is opened again.
- **No Google Play services, no passkey PRF.** The vault key derives from the
  passkey PRF, which the Credential Manager provides only with Google Play
  services and a passkey provider (Google Password Manager or another).
  Devices without them (some de-Googled and Huawei phones) cannot create or
  unlock an account in the app.
- **Another database after a WebView update, without an account** (very rare). A
  backup with SQLite records was restored on WebView 146 or older, which doesn't
  read them, and the database written since is damaged at the first start after
  the update to WebView 159 or later. The app then shows the older restored
  records as current, without a message. With the app's own log on, the newer
  ones are kept in it, but not offered yet (med-4kmt.14.8). A stopgap only.
- **Changes made on another device reach this phone's reminders only while the app
  runs here.** The phone rings from the list it stored. After a medicine is added,
  changed or stopped, or a dose taken, on another device, the phone keeps the old
  list until the app here pulls the change, normally at the next open, once it is
  unlocked and the sync gets through. Until then a new medicine doesn't ring, and an old time or a dose
  already taken still does. Server push (FCM) would not change this: the server
  sends no wake for a synced change (`internal/cloudserver/relay.go`, `sendNative`).
- Minimum Android 12 (API 31); Health Connect needs Android 14 (see the top of this doc).
