// Cloud-mode boot shim, served by cmd/cloud ahead of every web/static script
// (internal/cloudserver/router.go injects the <script> tag right after
// <head>). Mirrors core/native-bootstrap.js: a classic, non-module script so
// it executes synchronously before messenger-adapter.js / data-store.js
// ever read window.__MEDTRACKER_CLOUD__.
//
// The warm-unlock + shim install below is unavoidably async (IndexedDB +
// WebCrypto), so it cannot finish before parsing reaches later scripts.
// app.js's checkAuth() awaits window.MedTrackerCloudReady before touching the
// network.
window.__MEDTRACKER_CLOUD__ = true;

// bd med-kk1q.5: the last 20 console.error/warn lines that start
// "[cloud-boot]" or "[cloud shim]", in memory only, for the feedback sheet's
// opt-in "Attach recent app error lines" (handed to mountFeedbackLauncher
// below; no global). Filtered when captured, never later; fails closed. Kept:
// a time; the message's first line only when it is in ERROR_LINE_MESSAGES, a
// fixed table of the call sites' literal messages (bd med-kk1q.7;
// cloud-boot.test.js fails when the table and the call sites drift), else the
// bare prefix plus "(unlisted message)" and not one character more; the
// unmapped-route tail parsed by a strict grammar (an HTTP method and a path,
// kept as its shape) or dropped whole; and of the first Error argument only
// its class name, a /js/ import specifier and a stack module, both from a
// fixed allowlist (no host, no line:col). The module reads "at /js/x.js" when
// the first stack frame is that module (thrown there), "via /js/x.js" when the
// first frame is elsewhere (a /domain/ module, a vendor file, a native frame)
// and x is the first app module further up. Never another argument, an error
// message or an object, so no record content, record id, request body or
// typed text.
const ERROR_LINES_MAX = 20;
const errorLines = [];
const UNMAPPED_ROUTE = '[cloud shim] unmapped route (C2 discovery):';
// Every literal message a [cloud-boot]/[cloud shim] console.error/warn call
// site logs (cloud-boot.js, apishim.js). A new call site adds its string
// here or is captured as "(unlisted message)".
const ERROR_LINE_MESSAGES = new Set([
    '[cloud-boot] update banner failed',
    '[cloud-boot] service worker registration failed',
    '[cloud-boot] reminder action failed',
    '[cloud-boot] reminder action url parse failed',
    '[cloud-boot] warm unlock read failed',
    '[cloud-boot] native push token delete failed',
    '[cloud-boot] legacy sleep/stress conversion failed',
    '[cloud-boot] exercise-library backfill failed',
    '[cloud-boot] medicine history repair failed',
    '[cloud-boot] move pickup failed',
    '[cloud-boot] time zone floor failed',
    '[cloud-boot] first-run check failed',
    '[cloud-boot] emergency kit state failed',
    '[cloud-boot] join erase failed',
    '[cloud-boot] auth-expired surface failed',
    '[cloud-boot] update-required surface failed',
    '[cloud-boot] overtaken import notice failed',
    '[cloud-boot] tag eviction failed',
    '[cloud-boot] reminder recompute failed',
    '[cloud-boot] push subscription check failed',
    '[cloud-boot] native push token register failed',
    '[cloud-boot] dry-queue reminder recompute failed',
    '[cloud-boot] mcp responder failed',
    '[cloud-boot] post-drain reminder recompute failed',
    '[cloud-boot] inbox wake drain failed',
    '[cloud-boot] inbox key publish failed',
    '[cloud-boot] initial inbox drain failed',
    '[cloud-boot] inbox poller install failed',
    '[cloud-boot] health import failed',
    '[cloud-boot] feedback launcher mount failed',
    '[cloud-boot] new-device check failed',
    '[cloud-boot] background sync failed',
    '[cloud-boot] post-unlock boot failed',
    '[cloud-boot] degraded banner failed',
    '[cloud shim] timezone resolve failed',
    '[cloud shim] measure refire cancel failed',
    '[cloud shim] chain reconcile after a failed save',
    '[cloud shim] ledger cut write failed',
    '[cloud shim] medicine history repair failed',
]);
// "/api" and one ":id" per further segment: a segment can be anything the
// caller built the URL from, even a word.
const errorLinePath = (path) => path.split('/')
    .map((seg, i) => (i === 0 || (i === 1 && seg === 'api') ? seg : ':id'))
    .join('/');
// The app's own modules (web/cloud/js, served at /js/): a frame is kept only
// when it names one of these, so no text shaped like a frame can pass.
// cloud-boot.test.js fails when this drifts from the directory.
const ERROR_LINE_MODULES = new Set(('account-delete aiclient apishim app claim cloud-boot connectors crypto devices '
    + 'egress-hosts elevenlabs-agent elevenlabs-signed-url ema exitbar feedback-config feedback-reader feedback-submit '
    + 'feedback-ui fooddb gamification-narrator handoff-landing health-import inbox-apply inbox invite-landing kit-state '
    + 'local-boot localdb local-log local-lost local-policy local-rebuild local-state local-trial materialize-gate mcp-catalog.cloud-extra mcp-catalog.generated '
    + 'mcp-pairing mcp-remote mcp-responder notification-actions operator-name passkey-diag passkey-get platform print-doc privacy privacy-manifest push '
    + 'recover reminder-deeplink reminders rxnorm share-landing signup sync telegram tg-agent transfer unlock '
    + 'update-check voice-llm-responder').split(' ').map((n) => `/js/${n}.js`));
const errorLineFrame = (stack) => {
    const lines = String(stack || '').split('\n');
    // V8 puts the message first ("TypeError: …", maybe several lines), then
    // "    at …" frames; Firefox/Safari list only "fn@url:line:col" frames.
    const v8 = lines.some((l) => /^\s+at\s/.test(l));
    // The first frame is V8's first "at" line (even one the regex cannot
    // read, e.g. a native frame), elsewhere the first line the regex reads.
    let first = true;
    for (const l of lines) {
        if (v8 && !/^\s+at\s/.test(l)) continue;
        const m = /(?:^\s+at\s(?:[^(]*\()?|@)([^\s()@]+):(\d+):(\d+)\)?\s*$/.exec(l);
        if (!m && !v8) continue;
        // Only one of the app's own modules; anything else (a document path,
        // a traversal, a message line that looks like a frame) → none.
        const path = m && /^(?:[a-z][a-z0-9+.-]*:\/\/[^/\s]*)?(\/js\/[^/]+)$/i.exec(m[1].replace(/[?#].*$/, ''));
        // The module name only: line and column come from the stack text,
        // which cannot prove it is a real frame (Argus 57125), so no digits.
        if (path && ERROR_LINE_MODULES.has(path[1])) return `${first ? 'at' : 'via'} ${path[1]}`;
        first = false;
    }
    return '';
};
const errorLine = (prefix, args) => {
    let msg = args[0].split('\n')[0];
    if (msg.startsWith(UNMAPPED_ROUTE)) {
        // apishim.js: `${UNMAPPED_ROUTE} ${method} ${path}`. Anything off
        // this grammar (a space in the path, an odd method) keeps no tail.
        const m = /^ (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/[^\s?#]*)(?:[?#]\S*)?$/.exec(msg.slice(UNMAPPED_ROUTE.length));
        msg = UNMAPPED_ROUTE + (m ? ` ${m[1]} ${errorLinePath(m[2])}` : '');
    } else if (!ERROR_LINE_MESSAGES.has(msg)) {
        msg = `${prefix} (unlisted message)`;
    }
    msg = msg.slice(0, 200);
    let line = `${new Date().toISOString()} ${msg}`;
    const err = args.slice(1).find((a) => a instanceof Error);
    if (err) {
        const name = /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : 'Error';
        const spec = ERROR_LINE_MODULES.has(err.specifier) ? ` ${err.specifier}` : '';
        const frame = errorLineFrame(err.stack);
        line += ` (${name}${spec}${frame ? ` ${frame}` : ''})`;
    }
    return line;
};
for (const level of ['error', 'warn']) {
    const write = console[level];
    if (typeof write !== 'function') continue;
    console[level] = function (...args) {
        try {
            const tag = typeof args[0] === 'string' && /^\[cloud(?:-boot| shim)\] /.exec(args[0]);
            if (tag) {
                errorLines.push(errorLine(tag[0].trimEnd(), args));
                if (errorLines.length > ERROR_LINES_MAX) errorLines.shift();
            }
        } catch (_) { /* the capture never breaks the log */ }
        return write.apply(this, args);
    };
}

// Immutable raw capability from the loaded response, captured before unlock,
// dynamic imports or any later settings/DOM changes can substitute a policy.
// module-state: immutable per-document public permission snapshot.
const cloudDocumentPolicy = Object.freeze({
    origins: window.document?.querySelector('meta[name="medtracker-connect-origins"]')?.content ?? null,
    origin: window.location?.origin || location.origin || '',
});

// The supporting worker selected a fresh response for this one-shot navigation.
// Future ordinary starts retain their immediate offline shell.
if (window.location?.search && typeof window.history?.replaceState === 'function') {
    const loadedURL = new URL(window.location.href);
    if (loadedURL.searchParams.get('__wg_provider_reload') === '1') {
        loadedURL.searchParams.delete('__wg_provider_reload');
        window.history.replaceState(window.history.state, '', loadedURL.href);
    }
}

// Register the service worker on FIRST PAINT (med-gvk.1), before the
// unlock/sync gates in boot() below and OUTSIDE the detached background sync
// IIFE where push.js's ensurePushSubscription otherwise registers it. The SW
// warms the offline app shell into cache and serves it on later cold starts
// with ZERO network on the critical path — the whole point of "open in one
// blink" offline. Registering it here means the cache establishes on the very
// first visit's paint, not only after a fully successful boot + background
// sync. Fire-and-forget and non-blocking: MedTrackerCloudReady (which app.js
// awaits before mounting) does NOT await this, so a slow/failed registration
// never gates the mount. Idempotent — register() on an already-controlled page
// returns the existing registration, so push.js's belt-and-suspenders call is
// a harmless no-op. Cloud-only: this file is served solely by cmd/cloud, so no
// platform guard is needed.
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const providerActivations = new Map();
    const retireProviderActivation = (worker) => {
        providerActivations.get(worker)?.cleanup();
        providerActivations.delete(worker);
    };
    window.document?.addEventListener('wg:provider-reload-activation', (event) => {
        const operation = event.detail?.operation;
        const worker = operation?.worker;
        if (!worker || typeof operation.claim !== 'function') return;
        const prior = providerActivations.get(worker);
        if (prior && prior.operation !== operation) return;
        if (prior) { event.detail.accepted = true; return; }
        const changed = () => {
            if (worker.state !== 'redundant') return;
            retireProviderActivation(worker);
            operation.redundant(worker);
        };
        providerActivations.set(worker, { operation, cleanup: () => worker.removeEventListener?.('statechange', changed) });
        worker.addEventListener?.('statechange', changed);
        event.detail.accepted = true;
    });
    window.document?.addEventListener('wg:provider-reload-abort', (event) => {
        const operation = event.detail?.operation;
        if (providerActivations.get(operation?.worker)?.operation === operation) retireProviderActivation(operation.worker);
    });
    // First-install vs update is decided entirely by whether a SW already
    // controls this page: absent = first-ever install (activate's
    // clients.claim() controls with NO banner and NO reload), present = update
    // (the new SW WAITS — sw.js no longer skipWaiting()s — and we prompt).
    const hadController = !!navigator.serviceWorker.controller;
    // Guarded so a SKIP_WAITING that fires controllerchange reloads exactly once.
    let reloading = false;

    const showBanner = (registration) =>
        import('/js/update-check.js')
            .then((m) => m.showUpdateBanner({ registration }))
            .catch((e) => console.error('[cloud-boot] update banner failed', e));

    navigator.serviceWorker
        .register('/sw.js')
        .then((registration) => {
            // A SW is already waiting for this already-controlled page (e.g. it
            // installed on a previous visit) — prompt now.
            if (registration.waiting && navigator.serviceWorker.controller) showBanner(registration);
            registration.onupdatefound = () => {
                const nw = registration.installing;
                if (!nw) return;
                nw.onstatechange = () => {
                    if (nw.state === 'installed' && navigator.serviceWorker.controller) showBanner(registration);
                };
            };
        })
        .catch((e) => console.error('[cloud-boot] service worker registration failed', e));

    // Reload only when an update replaced an EXISTING controller. On a first
    // install hadController is false, so activate's clients.claim() fires
    // controllerchange without a reload (bead: first install controls silently).
    navigator.serviceWorker.addEventListener('controllerchange', () => {
        const controller = navigator.serviceWorker.controller;
        const owned = providerActivations.get(controller);
        if (owned?.operation.committed) {
            retireProviderActivation(controller);
            if (!reloading) {
                reloading = true;
                // Already verified before activation. Replace this document in
                // this callback; no probe, flush or dirty wait under the new SW.
                owned.operation.claim();
            }
            return;
        }
        // The update banner's Reload marks the document before SKIP_WAITING
        // (update-check.js, med-s8q0): that change is ours to reload even on a
        // page claimed after boot, and even after the banner's deadline.
        const requested = window.document?.documentElement?.hasAttribute?.('data-cloud-update-requested');
        if ((!hadController && !requested) || reloading) return;
        reloading = true;
        for (const [worker, activation] of providerActivations) {
            activation.operation.supersede();
            retireProviderActivation(worker);
        }
        if (window.document && window.CustomEvent) window.document.dispatchEvent(new window.CustomEvent('wg:provider-reload-unrelated'));
        // Another tab's Reload can land here mid-Undo-window: send the delete first.
        const owed = window.flushPendingDelete?.();
        if (owed) owed.catch(() => {}).finally(() => location.reload());
        else location.reload();
    });
}

// Routes the service worker considers safe to replay from a notification tap.
// Kept as an allowlist so a compromised/stale SW message can't drive arbitrary
// shim writes (the SW is same-origin, but the page is the only holder of the DEK
// and should decide what a notification button is allowed to do).
const REMINDER_ACTION_ROUTES = {
    bp_snooze: '/api/bp/reminder/snooze',
    bp_dontbug: '/api/bp/reminder/dontbug',
    weight_snooze: '/api/weight/reminder/snooze',
    weight_dontbug: '/api/weight/reminder/dontbug',
};

// Seamless local → cloud move, account side (bd med-nt9p.32.18, contract in
// docs/android.md "move stash"). Before switching to this account the app
// shell stashed the device-only vault (move.stash); this picks it up so the
// user never opens Backup & import → Restore.
// - Called ONLY from the post-unlock boot below: the passkey unlock of this
//   account is the proof the user owns it, so a stash on the phone can never
//   replace a locked (or someone else's) account's data.
// - Inert on the web and on any shell whose shell.ops does not list move.take
//   (older iOS/Android builds reject the probe → no pickup). Every bridge call
//   is time-boxed so a shell that never answers cannot hold the boot.
// - move.clear runs after restoreVault replaced the vault (its beforeReload
//   hook), or at once for a stash with no user content when this account is
//   known to have records (bd med-ta2n.7); a cancel, a failed import or an
//   unknown account state (offline, failed pull) keeps the stash and the next
//   open tries again.
const MOVE_NOTICE_KEY = 'wg-move-picked-up';
const MOVE_PICKED_AT_KEY = 'wg-move-picked-at';
const MOVE_JUST_PICKED_MS = 5 * 60 * 1000;
const MOVE_PROBE_MS = 5000;
const JOIN_ERASE_MS = 60000; // a wipe of a large local vault
function withinMs(promise, ms) {
    return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}
async function pickUpMovedVault(win) {
    // Wait for the page's scripts first: native/index.js (the bridge),
    // settings.js (nativeHas) and importexport.js load after this file.
    const doc = win.document;
    if (doc && doc.readyState === 'loading') await new Promise((r) => doc.addEventListener('DOMContentLoaded', r, { once: true }));
    const native = win.LocalNotifications && win.LocalNotifications.__native;
    if (!native || (native.platform !== 'ios' && native.platform !== 'android')) return;
    // The reload after a pickup lands here once more: say where the records
    // went (P3 · done, bd med-ta2n.7). The key holds the moved record count.
    let moved = null;
    let pickedAt = NaN;
    try {
        moved = win.sessionStorage.getItem(MOVE_NOTICE_KEY);
        pickedAt = Number(win.sessionStorage.getItem(MOVE_PICKED_AT_KEY));
        win.sessionStorage.removeItem(MOVE_NOTICE_KEY);
        win.sessionStorage.removeItem(MOVE_PICKED_AT_KEY);
    } catch { /* storage blocked */ }
    if (moved !== null) {
        const n = Number(moved);
        win.safeToast(moved !== '' && Number.isInteger(n) && n > 0
            ? `Sync is on · ${n} ${n === 1 ? 'record is' : 'records are'} on your account`
            : 'Sync is on', 'success');
    }
    // nativeHas: features/settings.js, the one shell.ops probe per page.
    if (typeof win.nativeHas !== 'function') return;
    if ((await withinMs(win.nativeHas('move.take').catch(() => false), MOVE_PROBE_MS)) !== true) return;
    // The reload right after a pickup (bd med-ta2n.23, twin of local-policy.js
    // pickupLeaveStash justPicked): a stash still here is the one just
    // imported, its move.clear lost to the time box on a slow bridge. Taking it
    // again would ask Merge / Replace over its own records. Only a fresh
    // stamp counts: beforeReload writes it after every finished import,
    // and a flag a reload never consumed (bounced to /unlock) must not drop a
    // later move's stash. No stamp or a stale one → take it, as before.
    const age = Date.now() - pickedAt;
    if (age >= 0 && age < MOVE_JUST_PICKED_MS) {
        await withinMs(native.call('move.clear').catch(() => null), MOVE_PROBE_MS);
        return;
    }
    const stash = await withinMs(native.call('move.take').catch(() => null), MOVE_PROBE_MS);
    const vault = stash && stash.vault;
    const restore = win.SettingsImportExport && win.SettingsImportExport.restoreVault;
    if (typeof vault !== 'string' || !vault || typeof restore !== 'function') return;
    // A stash with no user content (an invite taken on a device with nothing
    // logged: moveToCloud {url} always stashes, bd med-ta2n.7) is never offered
    // as a Merge/Replace to an account with records: dropped there. An empty
    // account still takes it silently (settings, keys); unknown → kept for the
    // next open. Unreadable → restoreVault reports it.
    let count = null;
    try {
        const { vaultToRecords, userContentCount } = await import('/domain/vault.js');
        count = userContentCount(vaultToRecords(JSON.parse(vault), { now: Date.now() }));
    } catch { /* restoreVault below says why */ }
    if (count === 0) {
        // Only a definite answer acts: offline, a failed pull or a throw keeps
        // the stash for the next open (its settings and keys are not dropped).
        const has = await withinMs(Promise.resolve(win.CloudVault?.hasUserContent?.()).catch(() => null), MOVE_PROBE_MS);
        if (has === true) await withinMs(native.call('move.clear').catch(() => null), MOVE_PROBE_MS);
        if (has !== false) return;
    }
    // restoreVault reloads the page itself once the vault is replaced, and runs
    // beforeReload only then. A failed clear only means the next open offers
    // the same move again (behind the typed confirm: the account has content).
    // true = imported and the page is reloading (the boot's W1 ask stands down).
    const result = await restore(vault, {
        source: 'move',
        beforeReload: async (upload) => {
            // Overtaken (bd med-y5xo): the account loaded without these records,
            // and the next page load says so. No "Sync is on · n records" then.
            try {
                if (upload !== 'overtaken') win.sessionStorage.setItem(MOVE_NOTICE_KEY, String(count ?? ''));
                win.sessionStorage.setItem(MOVE_PICKED_AT_KEY, String(Date.now()));
            } catch { /* storage blocked */ }
            await withinMs(native.call('move.clear'), MOVE_PROBE_MS);
        },
    });
    return !!(result && result.imported);
}

// AD9 "Join and erase", account side (bd med-r1j2.4). The local page asked
// local.leave {url, erase: true} and erased nothing. Only here — the joined
// account booted unlocked right after this tab enrolled its passkey (claim.js
// sets the one-shot sessionStorage 'wg-join-enrolled', takeJoinEnrolled reads
// and drops it at the top of every boot; bd med-r1j2.7) — is the
// shell told to finish: local.erase wipes the local vault (the Settings →
// Erase data on this device effects) if, and only if, it still holds that
// join's erase for this host; otherwise a no-op. A cancel, an expired code, a
// 409/410 (whose Close lands here too, unlocked by an older session), another
// account or a crash never get the marker. Inert on the web and on shells
// whose shell.ops lacks local.erase.
function takeJoinEnrolled(win) {
    try {
        const enrolled = win.sessionStorage.getItem('wg-join-enrolled') === '1';
        win.sessionStorage.removeItem('wg-join-enrolled');
        return enrolled;
    } catch {
        return false; // no storage: never erase
    }
}

async function finishJoinErase(win) {
    const doc = win.document;
    if (doc && doc.readyState === 'loading') await new Promise((r) => doc.addEventListener('DOMContentLoaded', r, { once: true }));
    const native = win.LocalNotifications && win.LocalNotifications.__native;
    if (!native || (native.platform !== 'ios' && native.platform !== 'android') || typeof win.nativeHas !== 'function') return;
    if ((await withinMs(win.nativeHas('local.erase').catch(() => false), MOVE_PROBE_MS)) !== true) return;
    // {enrolled: true}: a shell acts on nothing less, so an older cached
    // cloud-boot.js sending a bare local.erase on every boot erases nothing.
    // A failed wipe keeps the shell's intent: offer it again while it is due.
    const device = win.LocalNotifications.copy?.device || 'device';
    for (;;) {
        // No answer within JOIN_ERASE_MS (a hung wipe) counts as not finished;
        // a Try again while it still runs gets "busy" from the shell.
        const ok = await withinMs(native.call('local.erase', { enrolled: true }).then(() => true, () => false), JOIN_ERASE_MS);
        if (ok === true || typeof win.safeConfirm !== 'function') return;
        const again = await win.safeConfirm(`The records that were on this ${device} before could not be erased.`, null,
            { title: "Erase didn't finish", confirmLabel: 'Try again', cancelLabel: 'Not now' });
        if (!again) return;
    }
}

function installReminderActionHandler(shimCall) {
    const allowed = new Set(Object.values(REMINDER_ACTION_ROUTES));
    const apply = (route) => {
        if (!allowed.has(route)) return;
        shimCall(route, 'POST').catch((e) => console.error('[cloud-boot] reminder action failed', e));
    };

    // Cold start: the SW opened us with ?reminder_action=<action>. Strip it so a
    // refresh (or a shared link) can't replay the mute.
    try {
        const url = new URL(window.location.href);
        const action = url.searchParams.get('reminder_action');
        if (action) {
            url.searchParams.delete('reminder_action');
            window.history.replaceState({}, '', url.pathname + url.search + url.hash);
            apply(REMINDER_ACTION_ROUTES[action]);
        }
    } catch (e) {
        console.error('[cloud-boot] reminder action url parse failed', e);
    }

    // Warm tab: the SW postMessages the route it resolved — or, for a body tap
    // (med-9d1a), the reminder's deeplink, which the page routes exactly as a
    // cold start's URL. Same-origin root + query only (sw.js reminderOpenUrl).
    if (navigator.serviceWorker) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            if (event.data && event.data.type === 'reminder-action') apply(event.data.route);
            if (event.data && event.data.type === 'reminder-open') openReminderUrl(event.data.url);
        });
    }
}

function openReminderUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('/?')) return;
    window.history.replaceState({}, '', url);
    if (typeof window.handleDeepLinks === 'function') window.handleDeepLinks();
}

window.MedTrackerCloudReady = (async function boot() {
    // Invite/claim links (https://<acct>.cloud…/#claim=<token>) resolve to '/',
    // which serves web/static + this shim — not the passkey shell. Hand off to
    // the shell (signup wizard via app.js) with the fragment intact BEFORE the
    // warm-unlock cache read, so a fresh device (no cache) — or a device holding
    // a stale LDK for a different account — still reaches the claim wizard.
    const claimToken = new URLSearchParams(location.hash.slice(1)).get('claim');
    if (claimToken) {
        location.href = '/unlock' + location.hash;
        return;
    }
    // Shared-plan/gym deeplink (med-uo64.3, med-8j5w.3): a #share-plan= or
    // #share-gym= fragment rides along to /unlock and back to /. Only these
    // fragments forward — anything else (notably #claim=, which has its own
    // branch above) must not, or the claim redirect ping-pongs.
    const sharePlanHash = /^#share-(?:plan|gym)=/.test(location.hash) ? location.hash : '';
    // claim.js's one-shot enrollment marker (bd med-r1j2.7), consumed by THIS
    // boot whatever happens next: a boot that fails before finishJoinErase must
    // not leave it for a later, unrelated one.
    const joinEnrolled = takeJoinEnrolled(window);
    // --- Warm-unlock decision. This is the ONLY block allowed to redirect to
    // /unlock, and only on "there is no usable local key" — no cached LDK record
    // (warmUnlock → null) or the read itself failing. Everything that decides
    // "must unlock" lives here and NOWHERE else; the post-unlock boot below must
    // never send the browser back to /unlock, or a boot failure unrelated to the
    // key ping-pongs against unlock.js's "record unwraps → go to /" gate forever
    // (med-eas.16). Kept narrow on purpose: import unlock.js alone (NOT the ~15
    // apishim modules) so an apishim/sync load error can't masquerade as a
    // locked device.
    let ctx;
    let drainInboxNow = () => {}; // set once the inbox block below has run
    try {
        const { warmUnlock } = await import('/js/unlock.js');
        ctx = await warmUnlock();
    } catch (e) {
        // Genuinely can't read the vault key (unlock.js/localdb.js broke). This
        // will NOT loop: /unlock loads the same unlock.js + localdb.js, so if
        // they're truly broken it renders the locked/error screen instead of
        // bouncing back to /.
        console.error('[cloud-boot] warm unlock read failed', e);
        location.href = '/unlock' + sharePlanHash;
        return;
    }
    if (!ctx) {
        location.href = '/unlock' + sharePlanHash;
        return;
    }

    // Publish ctx for main-app code (e.g. Settings' cloud push controls) that
    // needs the unlocked vault but isn't part of this boot closure. Plain field
    // set — must not throw or block the try/catch below that guards the rest
    // of post-unlock boot.
    window.MedTrackerCloud = { ctx };

    // C2e full-vault export/import (Settings → Import/Export, Task 6). Both
    // sides are entirely client-side against the unlocked vault — zero-knowledge
    // forbids the server ever seeing plaintext. exportAll reads every record
    // (live rows plus the derived-slot tombstones that suppress re-materialization;
    // including the unmasked integrations keys, module-to-module, never
    // across the /api shim) and regroups via web/domain/vault.js; importAll
    // wipes+relays the whole record store (preserving device/crypto state the
    // vault never carries — nk, voice provisioning) and forces one snapshot upload
    // so other devices re-bootstrap. Lazy dynamic imports keep this off the
    // boot critical path.
    const stoppedBy = (st, { behindStrip = false } = {}) => {
        if (!st.wedged || (!behindStrip && (st.authExpired || st.updateRequired))) return null;
        return st.writeError?.status === 413 ? 'full' : 'refused';
    };
    // A restore the server refused whose records are still here (bd med-pzc6).
    // paused: syncing has stopped because of it, both ways.
    const restoreRefusedBy = (st, { behindStrip = false } = {}) => {
        if ((!st.importRejected && !st.restoreBlocked) || (!behindStrip && (st.authExpired || st.updateRequired))) return null;
        return { paused: !!st.restoreBlocked, full: st.snapshotError?.status === 413, merged: !!st.importMerged };
    };
    window.CloudVault = {
        async exportAll({ includeSecrets = true } = {}) {
            const [{ readAllRawRecords }, { recordsToVault }] = await Promise.all([
                import('/js/sync.js'),
                import('/domain/vault.js'),
            ]);
            const records = await readAllRawRecords(ctx);
            return JSON.stringify(recordsToVault(records, { now: Date.now(), includeSecrets }), null, 2);
        },
        // readAllLiveRecords bootstraps first, so a freshly claimed second
        // device sees the server's data, not a stale empty local store.
        async hasUserContent() {
            const [{ readAllLiveRecords, pullOnOpen, getSyncStatus }, { hasUserContent }] = await Promise.all([
                import('/js/sync.js'),
                import('/domain/vault.js'),
            ]);
            // Bootstrap restores only the snapshot; pull the op tail too, and
            // refuse a verdict (undefined → confirm shown) if we could not reach
            // the server, since the account may hold data we have not seen.
            await pullOnOpen(ctx);
            const st = await getSyncStatus(ctx);
            if (st.offline || st.authExpired) return undefined;
            return hasUserContent(await readAllLiveRecords(ctx));
        },
        // mode 'merge' (bd med-o7zq.38): keep every record here and add the
        // file's absent ones (vault.js mergeRecords: the receiver's row stands,
        // except a dose the file answered later). Pending writes of the rows
        // that stand stay queued.
        // source 'move' (bd med-w6gx.37): the local → cloud pickup. The phone-only
        // app sends no name anywhere, so records that replace an account's from
        // there carry on without RxNav: with no register in the file the stored
        // settings get 'eu' (absent means US). In the same store replace, since
        // setBodySettings may not write before the pickup settles (canFloor) and
        // the import ends in a reload. A merge writes nothing: the account keeps
        // its own choice, absent included. A file restore keeps what the file says.
        async importAll(json, { mode, source, begun } = {}) {
            const [{ replaceAllRecords, forceSnapshot, readAllRawRecords, requestFreshDrain, isBootstrapped, evictTags, allRecordTags, getSyncStatus, healMarkedStore }, { vaultToRecords, managedTypesForImport, mergeRecords }, { withMaterializationStopped }] = await Promise.all([
                import('/js/sync.js'),
                import('/domain/vault.js'),
                import('/js/apishim.js'),
            ]);
            const vault = typeof json === 'string' ? JSON.parse(json) : json;
            const guessed = new Set();
            const merge = mode === 'merge';
            const startedAt = Date.now();
            // The import's own stamp comes BEFORE the pull below, on the
            // server's clock (bd med-y5xo): what another device saves from here
            // on is newer and stands.
            // `begun`: this import starting over (`again` below), with its first stamp.
            const stamp = begun?.stamp ?? Date.now() - ((await getSyncStatus(ctx)).clockSkewMs || 0);
            const records = vaultToRecords(vault, { now: stamp, guessed });
            const stampedAhead = begun?.stampedAhead ?? new Set((await readAllRawRecords(ctx)).filter((r) => r.clientTs > stamp).map((r) => `${r.recordId} ${r.clientTs}`));
            const pulled = await requestFreshDrain(ctx).catch(() => false);
            // Managed set is narrowed per-file: a secrets-free vault must not
            // wipe the destination's integrations keys / api tokens.
            const VAULT_MANAGED_TYPES = managedTypesForImport(vault);
            // A store marked incomplete (sync.js bootstrap, bd med-w614) loads the
            // account again first: what survives is read from it. Still unreadable: a
            // merge would upload it as the whole account, so it is refused; a
            // replace is the way out, without what sat only in that saved state.
            // After the pull above: its first bootstrap can set the mark itself.
            // `incompleteAt`, read first, is what this heal has tried for sure.
            const { incompleteAt = null } = await getSyncStatus(ctx);
            const healed = await healMarkedStore(ctx, { replace: !merge });
            if (!healed && !merge) {
                if ((await getSyncStatus(ctx)).storeFailed) throw new Error('Couldn\'t save changes from other devices · this device may be full');
                throw Object.assign(
                    new Error('Nothing was replaced. This device must first load all of your account\'s records, but it couldn\'t reach the server. Check your internet connection.'),
                    { alertTitle: 'Backup not restored' }, // importexport.js: a dialog, not a toast
                );
            }
            if (merge && (!healed || (await getSyncStatus(ctx)).integrityErrors > 0)) {
                throw new Error('This device couldn\'t load all of your account\'s records yet, so nothing was merged. Your account is not changed.');
            }
            // Replace: preserve records the vault never manages (nk push key,
            // voice provisioning, un-carried secrets) across the wholesale
            // replace, and what another device saved since the stamp.
            const survives = (r) => (VAULT_MANAGED_TYPES.has(r.recordType)
                ? r.clientTs > stamp && !stampedAhead.has(`${r.recordId} ${r.clientTs}`)
                : !r.deleted);
            // The account's rows a store left alone lacks (healMarkedStore).
            const missing = Array.isArray(healed) ? healed.filter((r) => !r.deleted && !VAULT_MANAGED_TYPES.has(r.recordType)) : [];
            // Refuse to wipe until the account cursor exists. Without it,
            // forceSnapshot can't propagate the import (null cursor → nothing to
            // snapshot at) and the next open re-bootstraps the stale server
            // snapshot over the imported records. Throwing here surfaces the
            // error in importexport.js and skips the reload — no destructive
            // replace happens, so local data is untouched.
            if (!(await isBootstrapped())) {
                throw new Error('Sync not ready — connect to the internet and reopen the app before importing.');
            }
            // A merge promises that the account's own rows stand, and reads them
            // from this device: without a pull that reached the end, the file's
            // rows (newly stamped) would beat what other devices saved since
            // (bd med-y5xo). A replace takes the account's place, so it may run
            // offline.
            if (merge && !pulled) {
                const s = await getSyncStatus(ctx);
                const connection = s.offline ? ' Check your internet connection.' : '';
                let why = `The latest records from your account couldn't be loaded.${connection}`;
                if (s.storeFailed === 'QuotaExceededError' && !s.offline) {
                    why = 'This device doesn\'t have enough free space for the latest records from your account.';
                } else if (s.importPending || s.restoreBlocked) { // it keeps a pull from counting as one
                    // "may": an upload can have arrived with the answer lost. A 413 from
                    // before this merge says nothing about now.
                    why = s.importRejected && s.snapshotError?.status === 413 && s.snapshotError.at >= startedAt && !s.offline
                        ? 'An earlier restore may not be in your account yet because your account is full.'
                        : `An earlier restore may not be in your account yet.${connection}`;
                }
                throw new Error(`Nothing was merged. ${why}`);
            }
            // The replace below is where the import starts, in one transaction
            // (armImport). It replaces nothing and returns false when another
            // tab moved this store on since the reads above: start over.
            const again = () => window.CloudVault.importAll(json, { mode, source, begun: { stamp, stampedAhead } });
            // No due-dose sweep in flight or started from here on: one that read
            // the old medications would write their doses over the import
            // (bd med-o7zq.41). Writers resume, on the new store, once it ends.
            const landed = await withMaterializationStopped(async () => { if (merge) {
                // Merge: every row here stays, tombstones included. The rows
                // are read inside replaceAllRecords' records lock, so a write
                // (a background Health import, a flush) cannot land between
                // the read and the clear and be reverted. A pending row is a
                // receiver row, so it won the merge and its op flushes after
                // the snapshot unchanged (a floored placeholder that yielded
                // is dropped by the overlay). Except a receiver row the merge
                // rewrote (a dose the file answered later, weight trends rewalked, a vitals day gaining the
                // file's samples, the general settings gaining the fields they lack): the overlay would lay its old copy back, so
                // its pending op goes (under the same lock); the snapshot
                // carries the row.
                // runs inside withRecordsLock (non-reentrant): no record reads/writes through the locked ports here.
                return replaceAllRecords((here) => {
                    const mine = new Set(here);
                    const merged = mergeRecords(here, records, {
                        keepRegister: true, now: stamp, deviceTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', guessed,
                    });
                    const rewritten = new Set(here.map((r) => r.recordId));
                    for (const r of merged) if (mine.has(r)) rewritten.delete(r.recordId);
                    return { records: merged, dropPendingIds: rewritten };
                }, { armImport: true, keepNotice: true });
            } else {
                if (source === 'move') {
                    // vaultToRecords always yields this row and drops an invalid register.
                    const general = records.find((r) => r.recordType === 'settings');
                    if (general.med_register === undefined) general.med_register = 'eu';
                }
                // Read under the replace's records lock; a surviving row comes
                // after the file's row of the same id, so it stands. Managed
                // writes not flushed yet leave the queue in the same transaction,
                // or the pending overlay would lay them over the backup (and they
                // would later flush over it). Non-managed ones (nk, and the
                // delivery pref when the file carries none) stay queued.
                return replaceAllRecords((here) => ({
                    records: [...records, ...missing, ...here.filter(survives)],
                    dropPendingIds: new Set(here.filter((r) => VAULT_MANAGED_TYPES.has(r.recordType)).map((r) => r.recordId)),
                }), { armImport: true, incompleteAt });
            } });
            if (landed === false) return again();
            // Every cached read predates the replace, and the caller reloads
            // next: evict them all before returning, or a row cached before the
            // import (Today's Sleep, say) outlives it (bd med-sjsa). Awaited, so
            // the reload cannot win; never throws. Here, not only at the end: a
            // page killed during the upload still boots on evicted caches. No
            // tab refresh: it would re-cache during the upload (bd med-1qds).
            await evictTags(allRecordTags(), window);
            // Past this line the import HAS happened locally. Propagation to the
            // server is retryable (forceSnapshotPending stays set, next pullOnOpen
            // retries), so a throw here must not reach importexport.js — it would
            // report "Import failed" and skip the reload while the old data is
            // already gone, leaving the user staring at pre-import UI over
            // post-import data.
            // `upload` tells importexport.js whether the account now holds the
            // import, and if not why (sync.js forceSnapshot; bd med-o7zq.6): a
            // move from another device must not be called done while the only
            // durable copy is still elsewhere.
            let upload;
            try {
                upload = await forceSnapshot(ctx);
            } catch (err) {
                console.warn('[cloud] import applied locally; sync to other devices deferred', err);
                upload = 'retrying';
            }
            // One sleep model, no stress (bd med-0xad.4): the file may carry
            // legacy sleep sessions, and a replace keeps the (no longer
            // managed) stress rows. Converted here as ordinary ops on top of
            // the snapshot; a failure is left to the next boot's pass.
            // A merge reads this mirror too: only past a pull in this page load.
            // Not while the upload waits (bd med-y5xo): these ops would reach
            // the account even if the import never does.
            try {
                const [{ recordsPort, pulledThisSession, ORIGIN_UI }, { createVitalsDomain }] = await Promise.all([
                    import('/js/sync.js'),
                    import('/domain/vitals.js'),
                ]);
                if (upload === 'retrying' || upload === 'auth') throw new Error('the import is not uploaded yet');
                if (merge && !pulledThisSession()) throw new Error('mirror not pulled this session');
                // ORIGIN_UI: its writes ask the tab for no refetch, which could
                // re-cache after the eviction below (bd med-1qds).
                await createVitalsDomain({ records: recordsPort(ctx, ORIGIN_UI), now: Date.now, timeZone: 'UTC' }).unifyLegacy();
            } catch (err) {
                console.warn('[cloud] legacy sleep/stress conversion deferred to the next boot', err);
            }
            // A read cached since the first eviction is from the unconverted
            // store: evict again, converted or deferred (bd med-1qds).
            await evictTags(allRecordTags(), window);
            return { upload };
        },
        // Why this device has stopped sending (bd med-ggsf), or null: 'full' =
        // the account is full, 'refused' = the server refused the entries. Only
        // the durable pause counts, not offline or one refusal; an expired
        // sign-in and a needed update have their own strip. { behindStrip: true }
        // tells of the stop then too: a reset deletes the entries all the same.
        async syncStopped(opts) {
            const { getSyncStatus } = await import('/js/sync.js');
            return stoppedBy(await getSyncStatus(ctx), opts);
        },
        // The restored records that are only on this device because the server
        // refused them (bd med-pzc6): { paused, full, merged }, or null. Same
        // options as syncStopped, which also answers while paused.
        async restoreRefused(opts) {
            const { getSyncStatus } = await import('/js/sync.js');
            return restoreRefusedBy(await getSyncStatus(ctx), opts);
        },
        // Try again: what stopped it this time ('offline', also on a server error, 'device-full', 'full' or
        // 'refused', for the restore 'restore-full' or 'restore-refused'), else null;
        // whether syncing works again is syncStopped(), restoreRefused().
        async retrySync() {
            const { retryStoppedSync, requestDrain } = await import('/js/sync.js');
            const st = await retryStoppedSync(ctx);
            const restore = restoreRefusedBy(st);
            const cause = stoppedBy(st) || restore;
            // The doses just sent: the reminders another device uploaded without them.
            if (!st.wedged) {
                import('/js/reminders.js').then((m) => m.scheduleReminderRecompute(ctx)).catch((e) => console.error('[cloud-boot] reminder recompute failed', e));
                // Doses confirmed in Telegram meanwhile: the poll waits up to a minute after a stop.
                requestDrain(ctx);
                drainInboxNow();
            }
            // Only on proof: the refusal can also be gone because an older tab loaded the account.
            const done = !restore && st.importLanded ? 'restored' : null;
            if (!cause) return done;
            if (st.offline) return 'offline';
            if (st.storeFailed) return 'device-full';
            if (restore?.paused) return null; // its own words now, and no Try again
            if (restore && st.importRefusedAgain) return restore.full ? 'restore-full' : 'restore-refused';
            return st.refused ? stoppedBy(st) : done; // not refused: others kept writing in between, the rest still waits
        },
        async resetLocalSync() {
            // Local only: the messages waiting on the server stay (bd med-rxhu).
            const { resetLocalSync } = await import('/js/sync.js');
            await resetLocalSync(ctx);
        },
        // The waiting messages this device can't open (med-0tp), by id, and
        // their deletion when the user asks for it (Settings, bd med-rxhu).
        async getInboxUnopenableIds() {
            const { getUnopenableIds } = await import('/js/inbox.js');
            return getUnopenableIds();
        },
        async deleteInboxUnopenable(ids) {
            const { deleteUnopenable } = await import('/js/inbox.js');
            return deleteUnopenable(ctx, ids);
        },
        // Leaving the account on this device (here and invite.js Switch account,
        // bd med-erq1.3): the relay stops waking this phone for it. Best-effort,
        // never throws — after an account delete the session is gone and the
        // server already cascaded the row. Time-boxed: a stalled relay or
        // bridge must not hold the user in the account.
        async dropNativePushToken() {
            try {
                await Promise.race([
                    import('/js/push.js').then(({ dropNativePushToken }) => dropNativePushToken()),
                    new Promise((r) => setTimeout(r, 3000)),
                ]);
            } catch (e) {
                console.warn('[cloud-boot] native push token delete failed', e);
            }
        },
        // The iOS and Android apps' way out of the account (bd med-o7zq.30/.32/.33/.34,
        // Android bd med-nt9p.32.13/.15):
        // the shell forgets the account host. After a delete (no opts) it shows
        // its native first-run; Settings → Account "Use this iPhone without an
        // account" passes { then: 'local' } and the shell opens local mode
        // directly (a shell older than .34 ignores it and shows the first-run,
        // whose "Only on this device" starts local mode). Nothing is erased —
        // the account stays on the server and this origin keeps its data, so
        // opening the account address again resumes it. A shell built before
        // the account.leave op answers "unsupported: …": point at the shell's
        // own Switch account (LocalNotifications.copy, per platform).
        async leaveAccount(opts) {
            const native = window.LocalNotifications && window.LocalNotifications.__native;
            if (!native || (native.platform !== 'ios' && native.platform !== 'android')) throw new Error('Open the app on your iPhone to use it without an account.');
            await window.CloudVault.dropNativePushToken();
            try {
                await native.call('account.leave', opts);
            } catch (e) {
                if (/unsupported/.test(String(e && e.message))) {
                    const copy = window.LocalNotifications.copy;
                    throw new Error((copy && copy.leaveFallback) || 'Update Med Tracker, or open iOS Settings → Med Tracker → Switch account, then choose Only on this device.');
                }
                throw e;
            }
        },
    };

    // --- Post-unlock boot. The vault is unlocked; from here on any failure
    // degrades the app in place and is logged — it must NOT redirect to /unlock
    // (see decision above). A failed sync/shim-install is not a reason to evict
    // the user to the unlock screen.
    try {
        // bd med-kk1q.4: each rejection is tagged with its specifier for the
        // degraded log below. No in-page retry: a rejected module-map entry is
        // permanent for the document, so Reload (a new document) is the only
        // recovery. The specifiers stay literal: sw.js precaches what
        // import('…') names.
        const tagSpecifier = (specifier) => (e) => {
            const err = e instanceof Error ? e : new Error(String(e));
            err.specifier = specifier;
            throw err;
        };
        const [{ installApiShim }, { pullOnOpen, startReconnectAutoDrain, requestDrain, getSyncStatus, reauthenticate, hasCaughtUp, getRecordsChangeCount, requestFreshDrain, pulledThisSession, invalidateAndRefresh, allRecordTags, importWasOvertaken, clearImportOvertaken }] = await Promise.all([
            import('/js/apishim.js').catch(tagSpecifier('/js/apishim.js')),
            import('/js/sync.js').catch(tagSpecifier('/js/sync.js')),
        ]);

        // bd med-ydt2: /api/bootstrap omits needs_first_run until this device
        // has pulled the account (bd med-ejgf) AND the move pickup below has
        // settled without a reload, so no boot-time bootstrap mounts W1 ahead
        // of an import that stamps `firstrun` and reloads the page.
        let moveSettled = false;
        const shimCall = installApiShim(ctx, { documentPolicy: cloudDocumentPolicy, caughtUp: async () => moveSettled && hasCaughtUp() });
        // Decision 3 (C2d plan): groups.js/next-card.js/stats.js/today-loader.js
        // call window.apiCallDirect directly, bypassing the offlineAwareApiCall
        // seam apiCall() checks first. Route /api/* straight into the same shim
        // dispatch so those bypasses are served too; anything else keeps hitting
        // the real network fetch unchanged.
        //
        // core/api.js declares apiCallDirect as a top-level `function`, which
        // makes window.apiCallDirect a NON-CONFIGURABLE global property. The
        // previous accessor form (Object.defineProperty) therefore threw
        // "Cannot redefine property: apiCallDirect", which aborted the whole
        // post-unlock boot right here — silently skipping pullOnOpen, tag
        // invalidation, reminder recompute and the MCP responder, and leaving
        // these apiCallDirect reads hitting the network → 404 (med-1iv). The
        // property is WRITABLE though, so a plain assignment works. Ordering is
        // safe: this block resumes only after the async warmUnlock + apishim
        // import, i.e. after the synchronous body parse that runs core/api.js and
        // its own `window.apiCallDirect = apiCallDirect`, so we capture the real
        // fn and land last.
        const realApiCallDirect = window.apiCallDirect;
        window.apiCallDirect = (endpoint, method, body, opts) => (
            endpoint.startsWith('/api/')
                ? shimCall(endpoint, method, body, opts)
                : realApiCallDirect(endpoint, method, body, opts)
        );
        // med-gvk.2: local state is READY here — the vault is unlocked and the
        // API shim now serves every /api/* read from the local mirror, so app.js
        // (which awaits MedTrackerCloudReady) can mount the UI immediately.
        // Everything below is NETWORK sync (pullOnOpen, tag invalidation, warm
        // reads, reminder/push/mcp/inbox/feedback) and must NOT gate the mount:
        // on a DEGRADED network (captive portal / hung TCP) an awaited bare-fetch
        // pullOnOpen used to hang here forever, so MedTrackerCloudReady never
        // resolved and the app painted cache but NEVER mounted. Detaching this
        // block (plus the SYNC_FETCH_TIMEOUT_MS on sync.js's fetches) lets boot
        // resolve now and sync catch up in the background. Failures here degrade
        // in place and are logged — they must NOT redirect to /unlock (the vault
        // is already unlocked). The IIFE closes just before the outer catch.
        //
        // A tapped dose reminder asks the account what the other devices logged
        // before it offers Take (bd med-mjlb; app.js pullForReminder): true =
        // the mirror is current. Set before the boot resolves, so before the tap
        // is routed.
        window.MedTrackerCloud.pullFresh = () => requestFreshDrain(ctx);
        void (async () => {
        await pullOnOpen(ctx);
        // The two passes below rewrite existing rows as ordinary ops. Not while
        // an import waits here, in this tab or another (bd med-y5xo): the row
        // would stay in the account after the import itself was dropped for it.
        const mirrorIsAccount = async () => pulledThisSession() && !(await getSyncStatus(ctx)).importPending;
        // One sleep model, no stress (bd med-0xad.4): convert whatever legacy
        // rows the mirror has (none: no writes), but only once a pull in this
        // page load reached the tail; an offline boot retries after each
        // drain (onSettled below) until it has run. Not awaited.
        let unified = false;
        const unifyLegacy = () => {
            if (unified) return;
            Promise.resolve().then(async () => {
                if (unified || !(await mirrorIsAccount()) || unified) return null;
                unified = true;
                return shimCall.unifyLegacy();
            }).catch((e) => {
                unified = false; // a failed or paused run retries on the next drain
                console.error('[cloud-boot] legacy sleep/stress conversion failed', e);
            });
        };
        unifyLegacy();
        // A medicine whose history says other times than its card (bd med-2cxg):
        // here and after every drain that reached the tail. It asks for itself
        // whether that still holds (apishim.js repairHistory).
        const repairHistory = () => {
            Promise.resolve().then(() => pulledThisSession() && shimCall.repairHistory())
                .catch((e) => console.error('[cloud-boot] medicine history repair failed', e));
        };
        repairHistory();
        // med-prk.2: one-time backfill linking pre-migration plan exercises to
        // their exercise_library row, so a later library rename shows through in
        // plans (history logs snapshot the name at log time and stay unchanged;
        // the JS mirror of migration 076). Like unifyLegacy it runs only once a
        // pull in this page load reached the tail, retried after each drain (bd
        // med-cabs), so it never derives from an offline stale mirror.
        // Idempotent by construction — a rerun finds zero ref-less exercises
        // and no-ops. Calls the domain op directly on the UI-origin router's
        // live instances, NOT a route (bd med-cabs): a UI-origin route
        // schedules a reminder recompute with askPermission, which would open
        // the notification sheet at launch with no user write — the med-ckm5.4
        // rule (reminders.js askPermissionIfNeeded). workout.linkExerciseLibrary
        // is a link-only CAS (docs/cloud-mode.md guard 3, repointSlot
        // precedent, bd med-czhv), never a six-field rewrite, so a user's edit
        // anywhere always wins. Best-effort; never blocks boot.
        let linked = false;
        const linkExerciseLibrary = () => {
            if (linked) return;
            Promise.resolve().then(async () => {
                if (linked || !(await mirrorIsAccount()) || linked) return;
                linked = true;
                const n = await shimCall.domains.workout.linkExerciseLibrary();
                if (n) console.info(`[cloud-boot] linked ${n} plan exercise(s) to the library`);
            }).catch((e) => {
                linked = false; // a failed run retries on the next drain
                console.error('[cloud-boot] exercise-library backfill failed', e);
            });
        };
        linkExerciseLibrary();
        // Cloud mode has no change-poll loop — the boot pull is the first sync
        // trigger — so every shim-served tag is evicted once a pull lands, or a
        // remote change from another device renders stale until some other
        // refresh path repaints. 'medications'/'history' cover the meds list,
        // Today next-dose tile (next_intake) and per-med history. Only after a
        // pull in this page load reached the tail (bd med-kk1q.1): evicting
        // after a failed pull wiped exactly the ApiCache rows a cold offline
        // open reads. A boot whose pull failed evicts after the first drain
        // that lands instead (onSettled below); until then a row read through
        // cachedFetch revalidates against the local shim. The eviction asks
        // the tab to refetch, or Today keeps "—" on the evicted tiles until a
        // tab switch (bd med-sjsa). Every record tag, not a hand-picked few
        // (bd med-0nnf): a boot whose first snapshot GET failed served its
        // reads from the empty mirror, and Settings' bundle (feature flags,
        // food targets), Trackers, Sleep/Steps, food and notes cached that
        // until a reload.
        let evicted = false;
        const evictShimTags = async () => {
            if (evicted || !window.DataStore || !pulledThisSession()) return;
            evicted = true;
            await invalidateAndRefresh(allRecordTags(), window);
        };
        // bd med-ejgf: the shim reports needs_first_run false until this
        // device has pulled the account once, so W1 never writes flags or the
        // reminder default over an existing account from an empty mirror. The
        // boot-time /api/bootstrap usually ran before that pull: re-ask after
        // it and after every drain (online / visible / sync wake) until the
        // mirror has caught up, then stop. Offline, the app shell simply runs
        // without W1 and the sync status line says so.
        //
        // bd med-ydt2: and not before the local → cloud move pickup has
        // settled. Its import stamps `firstrun` (vault with records) and
        // reloads the page, so a W1 asked meanwhile mounted over the empty new
        // account, then vanished with the reload. An import (page reloading)
        // never asks; no stash, a cancel or a failed import asks as before.
        // The local → cloud move pickup (bd med-nt9p.32.18): after pullOnOpen,
        // as importAll needs the bootstrapped cursor. Not awaited, so a slow
        // shell or a pending confirm never holds the rest of the boot; it then
        // runs alongside it exactly as a Settings → Restore would. A no-op on
        // the web.
        const movePickup = pickUpMovedVault(window).catch((e) => {
            console.error('[cloud-boot] move pickup failed', e);
            return false;
        }).then((reloading) => {
            if (!reloading) moveSettled = true;
            return reloading;
        });
        // The account-zone floor (bd med-wi09.19): an unpinned account takes
        // one zone. The shim's canFloor holds it until a pull in this page load
        // reached the tail and the move pickup settled, so it is tried here
        // and after every drain until it has run once. Not awaited.
        let floored = false;
        const floorTimeZone = () => {
            if (floored) return;
            Promise.resolve().then(() => shimCall.floorTimeZone()).then((wrote) => {
                // A drain that settles while the move pickup is pending must
                // not end the tries: canFloor said no only because of the pickup.
                if (wrote || (moveSettled && pulledThisSession())) floored = true;
            }).catch((e) => console.error('[cloud-boot] time zone floor failed', e));
        };
        movePickup.then(floorTimeZone);
        let firstRunAsked = false;
        const askFirstRun = () => (async () => {
            if (firstRunAsked || (await movePickup) || !(await hasCaughtUp())) return;
            const res = await shimCall('/api/bootstrap', 'GET');
            // Only a real answer ends the re-asking: a throw or a payload
            // without the flag leaves the next drain to try again.
            if (firstRunAsked || !res || typeof res.needs_first_run !== 'boolean' || !window.AuthBootstrap) return;
            firstRunAsked = true;
            window.AuthBootstrap.mountFirstRun(res.needs_first_run);
        })().catch((e) => console.error('[cloud-boot] first-run check failed', e));
        askFirstRun();
        // The kit page's save state (bd med-ckm5.2, kit-state.js): after
        // pullOnOpen, so the record lands on the synced singleton.
        Promise.resolve()
            .then(() => import('/js/kit-state.js'))
            .then(({ drainKitSaved }) => drainKitSaved(shimCall))
            .catch((e) => console.error('[cloud-boot] emergency kit state failed', e));
        if (joinEnrolled) finishJoinErase(window).catch((e) => console.error('[cloud-boot] join erase failed', e));
        // med-deq.2: the sync-status re-auth affordance lives in the unlock
        // shell, but a device with a warm LDK cache never sees that shell
        // (/unlock redirects straight back to /), so the real app must surface
        // an expired session itself. Called once after the boot drain and
        // again whenever a reconnect auto-drain settles into auth-expired —
        // a session expiring under a long-lived tab must not queue silently.
        // Best-effort, never blocks boot; the banner id dedupes repeat calls.
        const surfaceAuthExpired = () => (async () => {
            if (!(await getSyncStatus(ctx)).authExpired) return;
            if (!document.body) await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
            if (document.getElementById('auth-expired-banner')) return;
            const banner = document.createElement('div');
            banner.id = 'auth-expired-banner';
            banner.className = 'wg-banner wg-banner--warn';
            banner.setAttribute('aria-live', 'polite');
            if (window.WGIcons) {
                const ico = document.createElement('i');
                ico.className = 'wg-ico wg-ico--sm';
                ico.appendChild(window.WGIcons.iconSvg('lock'));
                banner.appendChild(ico);
            }
            const text = document.createElement('span');
            text.className = 'wg-banner__text';
            text.textContent = 'Session expired · sync is paused.';
            banner.appendChild(text);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wg-btn wg-btn--sm';
            btn.textContent = 'Re-authenticate';
            btn.addEventListener('click', () => {
                btn.disabled = true;
                reauthenticate(ctx)
                    .then(async (status) => {
                        if (status.authExpired) { btn.disabled = false; return; }
                        banner.remove();
                        // The drain may have pulled peer changes — evict and
                        // refetch every record tag, as the boot drain above.
                        await invalidateAndRefresh(allRecordTags(), window);
                    })
                    .catch(() => { btn.disabled = false; });
            });
            banner.appendChild(btn);
            const host = document.getElementById('app-banners');
            if (host) host.appendChild(banner); else document.body.prepend(banner);
        })().catch((e) => console.error('[cloud-boot] auth-expired surface failed', e));
        // Reconnect auto-drain: online / visibility-regain events re-run the
        // boot drain so queued offline edits sync without a write or reload;
        // a drain that settles auth-expired re-surfaces the banner above.
        // med-wi09.5: the server's writer gate (426) refused this build's
        // pushes. Queued writes stay put and still export; a reload loads the
        // current build, which re-posts them. No reset hint — a reset would
        // discard exactly those writes.
        const surfaceUpdateRequired = () => (async () => {
            if (!(await getSyncStatus(ctx)).updateRequired) return;
            if (!document.body) await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
            if (document.getElementById('update-required-banner')) return;
            // Ask the SW for the current build before offering Reload.
            import('/js/update-check.js').then((m) => m.fetchLatest(window)).catch(() => {});
            const banner = document.createElement('div');
            banner.id = 'update-required-banner';
            banner.className = 'wg-banner wg-banner--warn';
            banner.setAttribute('aria-live', 'polite');
            if (window.WGIcons) {
                const ico = document.createElement('i');
                ico.className = 'wg-ico wg-ico--sm';
                ico.appendChild(window.WGIcons.iconSvg('refresh'));
                banner.appendChild(ico);
            }
            const text = document.createElement('span');
            text.className = 'wg-banner__text';
            text.textContent = 'Update required — reload to keep syncing.';
            banner.appendChild(text);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wg-btn wg-btn--sm';
            btn.textContent = 'Reload';
            btn.addEventListener('click', () => {
                btn.disabled = true;
                import('/js/update-check.js')
                    .then((m) => m.reloadToLatest(window))
                    .catch(() => location.reload());
            });
            banner.appendChild(btn);
            const host = document.getElementById('app-banners');
            if (host) host.appendChild(banner); else document.body.prepend(banner);
        })().catch((e) => console.error('[cloud-boot] update-required surface failed', e));
        // bd med-y5xo: a restore or a move that never reached the account,
        // because the account changed first. The note is written together with
        // the account's records, so it is only there once they have loaded. It
        // goes when OK is tapped: a page closed before that shows it again.
        let tellingOvertaken = false;
        const tellOvertaken = () => (async () => {
            if (tellingOvertaken || !(await importWasOvertaken())) return;
            tellingOvertaken = true;
            try {
                if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
                await window.safeAlert(
                    'Your account was changed on another device. This device now shows it as it is there, and the records you restored or moved here may not be in it.\n\n'
                    + 'Check your records first. If something is missing, the backup file or copy they came from was not changed.',
                    { title: 'Records may be missing', tone: 'info' }
                );
                await clearImportOvertaken();
            } finally {
                tellingOvertaken = false;
            }
        })().catch((e) => console.error('[cloud-boot] overtaken import notice failed', e));
        // The resume pull's outcome for the app shells' diagnostic log (bd
        // med-vjxz.1): each drain sync.js ran for a return to the front reports
        // itself (onSettled's { resumed, arrived, failed }; a drain already in
        // flight at the return is not it, its queued rerun is). Words only:
        // whether records arrived during that drain, or the failure class.
        // Both bridges exist from document start; the web logs nothing.
        // ponytail: "arrived" counts a local write landing mid-pull too, as pull to refresh does.
        const inAppShell = !!(window.webkit?.messageHandlers?.wgNative || window.wgNative);
        const diagResume = (line) => import('/js/passkey-diag.js').then((m) => m.diagLine(line)).catch(() => {});
        const logResumePull = (info) => {
            if (!inAppShell || !info?.resumed) return;
            diagResume(info.failed ? `sync pull failed ${info.failed}` : `sync pull arrived=${!!info.arrived}`);
        };
        if (inAppShell) {
            document.addEventListener('visibilitychange', () => {
                // sync.js starts no drain on a return while offline: say so now.
                if (document.visibilityState === 'visible' && navigator.onLine === false) diagResume('sync pull skipped offline');
            });
        }
        // Notification presses held queued for want of a fresh pull (bd
        // med-inf4.5: offline at the press or the resume) replay after the
        // next pull that reached the tail, e.g. on reconnect with the page
        // open. Never awaited by the drain: the recompute's own fresh pull
        // waits on it. Only after a held drain and a tail pull, so neither a
        // drain that applied nor the gate's own failed pull can loop here.
        const retryHeldPresses = (info) => {
            if (!info?.tail || !window.LocalNotifications) return;
            import('/js/notification-actions.js')
                .then(({ heldForPull }) => heldForPull() && import('/js/reminders.js').then(({ recomputeAndPush }) => recomputeAndPush(ctx)))
                .catch((e) => console.error('[cloud-boot] reminder recompute failed', e));
        };
        // Records a drain brought from another device reschedule this phone's
        // own notifications, device-only: no relay PUT (bd med-inf4.11; the
        // gate lives in reminders.js).
        // The return-to-front recompute below starts with the resume pull and
        // usually builds from the mirror before that pull lands.
        const recomputeOnArrival = (info) => {
            if (!info?.arrived && !info?.tail) return; // tail: the widget list may wait for it (bd med-3p2h.1)
            import('/js/reminders.js')
                .then((m) => m.recomputeOnArrival(ctx, info))
                .catch((e) => console.error('[cloud-boot] reminder recompute failed', e));
        };
        // A sync found this device's clock off by another amount than the last
        // schedule upload was cut at (bd med-zhrx): upload once more, debounced.
        const onSkewChange = () => {
            import('/js/reminders.js')
                .then((m) => m.scheduleReminderRecompute(ctx))
                .catch((e) => console.error('[cloud-boot] reminder recompute failed', e));
        };
        // Today and Backup & import ask CloudVault.syncStopped again (bd med-ggsf).
        const syncStatusMoved = () => globalThis.document?.dispatchEvent?.(new CustomEvent('sync:status'));
        // Set once the mailbox below is up: a key that could not be published yet
        // (bd med-rm4d) is tried again after every drain.
        let publishMailboxKey = () => {};
        startReconnectAutoDrain(ctx, { onAuthExpired: surfaceAuthExpired, onUpdateRequired: surfaceUpdateRequired, onSkewChange, onSyncStopped: syncStatusMoved, onSettled: (info) => { syncStatusMoved(); logResumePull(info); retryHeldPresses(info); recomputeOnArrival(info); unifyLegacy(); if (info?.tail) repairHistory(); linkExerciseLibrary(); floorTimeZone(); tellOvertaken(); publishMailboxKey(); evictShimTags().catch((e) => console.error('[cloud-boot] tag eviction failed', e)); return askFirstRun(); } });
        // Pull to refresh (bd med-y7b4.6): one more drain through the same
        // single-slot guard. Registered after the boot pull so the two never
        // overlap. What lands repaints through notifyRecordsChanged.
        // ponytail: "arrived" is the records generation moving, so a local
        // write landing mid-pull also counts; a per-pull op count if it matters.
        // AppRefresh is a classic body script: a boot that gets here while the
        // body still parses registers on DOMContentLoaded instead (never awaited,
        // so nothing below waits on it).
        const registerRefresh = () => {
            if (!window.AppRefresh || typeof window.AppRefresh.setSync !== 'function') return;
            window.AppRefresh.setSync(async () => {
                const before = getRecordsChangeCount();
                await requestFreshDrain(ctx);
                const st = await getSyncStatus(ctx);
                if (st.authExpired) throw new Error('Session expired · tap Re-authenticate to sync');
                if (st.updateRequired) throw new Error('Update required · reload to keep syncing');
                if (st.offline) throw new Error('Offline · showing what\'s on this device');
                if (st.storeFailed) throw new Error('Couldn\'t save changes from other devices · this device may be full');
                return { arrived: getRecordsChangeCount() !== before };
            });
        };
        if (!window.AppRefresh && window.document && window.document.readyState === 'loading') {
            window.document.addEventListener('DOMContentLoaded', registerRefresh, { once: true });
        } else {
            registerRefresh();
        }
        surfaceAuthExpired();
        surfaceUpdateRequired();
        syncStatusMoved();
        tellOvertaken();
        // Runs in the background block (med-gvk.2): the UI already mounted from
        // local, so this simply repaints those tags once the pull lands.
        await evictShimTags();
        // Warm workout_next the same way applyBootstrapPayload warms bp/weight,
        // so Today's workout card paints instantly instead of waiting on
        // next-card.js's own fetch. No res.workout bootstrap key exists on
        // either server (native or shim) to piggyback on, so this calls the
        // same route the frontend's fetcher would and caches it directly.
        if (window.cacheApiSnapshot) {
            const workoutNext = await window.apiCallDirect('/api/workout/sessions/next').catch(() => null);
            await window.cacheApiSnapshot('workout_next', workoutNext === null ? { session: null } : workoutNext, ['workout']);
        }
        // Recompute + re-upload the med reminder horizon on every unlock so a
        // device that was closed for a while "self-heals" the schedule (see
        // docs/plans/2026-07-05-cloud-c2b-medications-tz-reminders.md Task 5's
        // Reminder fidelity limits note) — best-effort, never blocks boot.
        //
        // recomputeAndPush, NOT the debounced scheduler (bd med-9y9): this is
        // the recovery path the "Open the app to keep reminders running" push
        // sends the user down, and a 2s timer that a quick close (or a
        // frozen/discarded background tab) drops would leave the horizon
        // exactly as empty as it was. Concurrent recomputes are safe —
        // pushSchedule serializes per account (push.js pushChains), and so does
        // the iOS local schedule (reminders.js localChain).
        import('/js/reminders.js')
            .then(({ recomputeAndPush }) => recomputeAndPush(ctx))
            .catch((e) => console.error('[cloud-boot] reminder recompute failed', e));
        // The iOS app shell keeps this page alive across app switches, so an
        // unlock happens once while "open the app" happens many times — and the
        // phone holds only 64 reminders (bd med-w6gx.5). Re-schedule each time
        // the app comes back to the front. A web page does too, at most every
        // 10 minutes unless something was written (recomputeOnReturn).
        let localNotifications = false;
        try { localNotifications = window.LocalNotifications?.isSupported?.() === true; } catch { /* native/ stub */ }
        const reschedule = () => import('/js/reminders.js')
            .then((m) => (localNotifications ? m.recomputeAndPush(ctx) : m.recomputeOnReturn(ctx)))
            .catch((e) => console.error('[cloud-boot] reminder recompute failed', e));
        globalThis.document?.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') reschedule();
        });
        // A Take / Snooze pressed on a notification while this page is
        // live (bd med-inf4.5): the recompute replays it first.
        if (localNotifications) window.LocalNotifications.onAction?.(reschedule);
        // Safari evicts the push subscription of a PWA left unopened for a few
        // days, and nothing used to notice — reminders stopped forever, with no
        // signal, on a medication tracker (med-d5t.3). If permission is still
        // granted, re-subscribe and re-upload now. This is the load-bearing
        // half of the fix; the SW's pushsubscriptionchange handler is the belt.
        // Best-effort, never blocks boot; Settings reads the result.
        import('/js/push.js')
            .then(({ ensurePushSubscription }) => ensurePushSubscription())
            .then((result) => { window.MedTrackerCloud.push = result; })
            .catch((e) => console.error('[cloud-boot] push subscription check failed', e));

        // The app shells' APNs/FCM wake channel (bd med-erq1.3): WKWebView and
        // Android WebView have no Web Push, so the shell's device token is
        // registered with the relay on every unlock (POST is an upsert that
        // refreshes last_seen) and again when the shell reports a new one
        // (kind 'token': first grant, rotation). 'dry-queue' is the relay's
        // "open the app to keep reminders running": refill the horizon now.
        // The inbox-wake kind is handled with the inbox below. Never on the web.
        let nativePush = false;
        try { nativePush = window.NativePush?.isSupported?.() === true; } catch { /* native/ stub */ }
        if (nativePush) {
            const registerToken = () => import('/js/push.js')
                .then(({ registerNativePushTokenWithRetry }) => registerNativePushTokenWithRetry())
                .catch((e) => console.error('[cloud-boot] native push token register failed', e));
            registerToken();
            // true = taken: the shell then shows no fallback notification (bd med-erq1.4).
            window.NativePush.onWake((kind) => {
                if (kind === 'token') {
                    registerToken();
                    return true;
                }
                if (kind !== 'dry-queue') return false;
                import('/js/reminders.js')
                    .then(({ recomputeAndPush }) => recomputeAndPush(ctx))
                    .catch((e) => console.error('[cloud-boot] dry-queue reminder recompute failed', e));
                return true;
            });
        }

        // Task 4: if this account has a Claude pairing, this tab starts
        // answering MCP calls too — any unlocked device may be the one online
        // when the shim connects. refreshResponder reads the pairing from the
        // vault, elects a single answering tab (Web Lock, so open tabs don't
        // ping-pong the relay's single device leg), and no-ops when there's no
        // pairing. Best-effort, never blocks boot.
        import('/js/mcp-responder.js')
            .then(({ refreshResponder }) => refreshResponder(ctx))
            .catch((e) => console.error('[cloud-boot] mcp responder failed', e));

        // Publish this account's inbox public key so the relay can seal inbound
        // Telegram events to it (bd med-76c.2). Generates the keypair once the
        // whole account is here and holds none. Best-effort: a failure here means
        // inbound events are refused server-side, not that the app degrades.
        //
        // Then drain whatever the relay sealed while we were away: a Confirm
        // tapped in Telegram at 09:00 is applied here, backdated to 09:00, on
        // the first unlock after it. Reminders are recomputed afterwards because
        // a confirmed dose removes its own re-reminders.
        //
        // ORDER (bd med-2yl): the poller and the wake listener go in FIRST, and
        // the two network steps each carry their OWN catch. They used to be
        // awaited ahead of both installs under a single shared catch, so one
        // throw — a key PUT that 500s, a drain fetch on a radio that just came
        // back — cost the page BOTH the 5s poller and the wake listener for as
        // long as that page lived, and every later Telegram command sat at
        // "⏳ Queued" until a reload. Neither install depends on those steps:
        // drainInbox reads the private key from the vault itself and no-ops when
        // there is none. ensureInboxKey still runs before the INITIAL drain — on
        // a first-ever unlock it is what puts that key in the vault — it just no
        // longer gates anything else.
        import('/js/inbox.js')
            .then(async ({ ensureInboxKey, drainInbox, startInboxPolling, startInboxEventStream }) => {
                const { createInboxApplier } = await import('/js/inbox-apply.js');
                const apply = createInboxApplier(ctx);
                // Awaited and UN-debounced on purpose (bd med-9y9). A drain is
                // usually triggered by the SW's inbox-wake push into a
                // backgrounded tab, which the browser may freeze or discard
                // well inside scheduleReminderRecompute's 2s timer — and a
                // burst (a .nxk import acking ~100 events) re-armed that timer
                // on every ack, starving it outright. Either way the horizon is
                // never extended, and since only the browser can extend it,
                // reminders stop forever with no error surfaced anywhere. The
                // debounce stays where it earns its keep: apishim's chatty
                // per-write path. Errors are logged, never rethrown — the
                // poller must not treat a failed recompute as a failed drain.
                const afterApply = async () => {
                    const { recomputeAndPush } = await import('/js/reminders.js');
                    await recomputeAndPush(ctx)
                        .catch((e) => console.error('[cloud-boot] post-drain reminder recompute failed', e));
                };

                // Keep draining while the tab is open, so a /bp texted to the
                // bot lands (and its "Queued" reply becomes "Recorded") within
                // seconds instead of waiting for the next page load.
                startInboxPolling(ctx, { apply, onApplied: afterApply });

                // ...and drain the instant the server says mail arrived (bd
                // med-5fo). The SW turns the content-free inbox-wake push into
                // this message; a backgrounded tab's timer is throttled to
                // ~1/min (a frozen one never fires), so the push is what makes
                // "Queued" → "Recorded" feel immediate on a phone. Calling
                // drainInbox directly bypasses the poller's backoff gate;
                // drainInbox's own in-flight guard makes an overlapping poll
                // tick a no-op.
                const wakeDrain = () => drainInbox(ctx, { apply })
                    .then((r) => (r.applied > 0 ? afterApply() : undefined))
                    .catch((e) => console.error('[cloud-boot] inbox wake drain failed', e));
                drainInboxNow = wakeDrain;
                if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
                    navigator.serviceWorker.addEventListener('message', (event) => {
                        if (!event.data || event.data.type !== 'inbox-wake') return;
                        // Ack on RECEIPT, not on drain completion: the SW only
                        // needs to know a live, unlocked page took the nudge, and
                        // a slow drain must not earn the user a duplicate
                        // notification. This listener exists only post-unlock, so
                        // an ack also means "this window can actually apply it".
                        if (event.ports && event.ports[0]) event.ports[0].postMessage('ack');
                        wakeDrain();
                    });
                }
                // The app shells' APNs/FCM inbox-wake (bd med-erq1.3): the same
                // drain. Returning true is the receipt (the event's
                // preventDefault): the iOS shell then shows no fallback alert.
                if (nativePush) {
                    window.NativePush.onWake((kind) => {
                        if (kind !== 'inbox-wake') return false;
                        wakeDrain();
                        return true;
                    });
                }

                // ...and subscribe to the server's content-free SSE wake (bd
                // med-j0tc): the same instant drain as the push above, but with
                // no permission/subscription prerequisite and no external
                // delivery hop. The 5s poller stays as the fallback when the
                // stream is down.
                // onSyncReady (bd med-eas.9): another device's write wakes this
                // tab over the same stream; the pulled records repaint through
                // the existing cloud-write refresh path.
                startInboxEventStream(ctx, { apply, onApplied: afterApply, onSyncReady: () => requestDrain(ctx, { wake: true }) });

                // Both best-effort, each with its own catch — see the ORDER note
                // above. A failed key publish means the relay refuses inbound
                // events, not that the app degrades; a failed initial drain is
                // just the next poll tick's work.
                publishMailboxKey = () => ensureInboxKey(ctx)
                    .catch((e) => console.error('[cloud-boot] inbox key publish failed', e));
                await publishMailboxKey();
                const result = await drainInbox(ctx, { apply })
                    .catch((e) => { console.error('[cloud-boot] initial inbox drain failed', e); return { applied: 0 }; });
                if (result.applied > 0) await afterApply();
            })
            .catch((e) => console.error('[cloud-boot] inbox poller install failed', e));

        // Apple Health import (bd med-w6gx.6): only inside the iOS (or Android,
        // Health Connect: bd med-nt9p.8) app shell,
        // where native/health.js installs the ios impl. On the web isSupported()
        // is false and the module is never even fetched.
        let healthSupported = false;
        try { healthSupported = !!(window.Health && window.Health.isSupported()); } catch { /* stub: native/ not loaded */ }
        if (healthSupported) {
            import('/js/health-import.js')
                .then(({ startHealthImport }) => startHealthImport(ctx))
                .catch((e) => console.error('[cloud-boot] health import failed', e));
        }

        // Snooze / don't-bug taps from a push notification (med-9b8.3). The
        // service worker has no DEK, so it hands the action here instead of
        // POSTing it itself: warm tab → postMessage, cold start → ?reminder_action.
        // Runs only after unlock, which is exactly when shimCall can serve it.
        installReminderActionHandler(shimCall);

        // Cloud feedback channel (bd med-dni.2): mount the "Send feedback"
        // launcher only when the operator configured a recipient (the injected
        // <meta> read by getFeedbackRecipient). Unset → import nothing, feature
        // fully absent (matches the med-dni.1 server disabled state). Best-effort,
        // never blocks boot; the encrypt + POST behind enqueueFeedback is med-dni.3.
        import('/js/feedback-config.js')
            .then(async ({ getFeedbackRecipient }) => {
                if (!getFeedbackRecipient()) return;
                const { mountFeedbackLauncher } = await import('/js/feedback-ui.js');
                await mountFeedbackLauncher(ctx, undefined, { errorLines: () => errorLines.slice() });
                // med-dni.3: install the reconnect/visibility autodrain and kick
                // one drain so an item queued in a previous session (offline at
                // capture time) is delivered on next open. Idempotent — the module
                // guards against a duplicate listener pair.
                const { startFeedbackAutoDrain, drainFeedbackOutbox } = await import('/js/feedback-submit.js');
                startFeedbackAutoDrain();
                drainFeedbackOutbox().catch(() => {});
            })
            .catch((e) => console.error('[cloud-boot] feedback launcher mount failed', e));

        // New-device notice (AD11, med-r1j2.6): diff the account's devices
        // against the set this device last saw; a new one toasts once.
        Promise.resolve()
            .then(() => import('/js/devices.js'))
            .then(({ checkNewDevices }) => checkNewDevices())
            .catch((e) => console.error('[cloud-boot] new-device check failed', e));
        })().catch((e) => console.error('[cloud-boot] background sync failed', e));
    } catch (e) {
        // Boot the app degraded rather than redirecting — the vault is already
        // unlocked, so /unlock would just bounce straight back to / (med-eas.16).
        // Only the SYNCHRONOUS shim install can reach here now (e.g. the
        // apiCallDirect redefine hazard above); background-sync failures land in
        // the IIFE's own .catch and likewise never redirect.
        //
        // bd med-kk1q.4: no shim on this page, so every /api/* read goes to the
        // network. That is a first-class state, not a silent one: flag it and
        // say so. Diagnostics stay on the device (console only).
        console.error('[cloud-boot] post-unlock boot failed', {
            specifier: (e && e.specifier) || null,
            message: e && e.message,
            stack: e && e.stack,
        }, e);
        window.MedTrackerCloud.degraded = { error: e, at: Date.now() };
        // One persistent banner. Reload goes through reloadToLatest, so a stale
        // shell lands on the current build; a user tap, never automatic, so a
        // persistent failure cannot loop (med-eas.16).
        (async () => {
            if (!document.body) await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
            if (document.getElementById('boot-degraded-banner')) return;
            document.getElementById('cloud-update-banner')?.remove(); // one banner, degraded wins (med-kk1q.6)
            const banner = document.createElement('div');
            banner.id = 'boot-degraded-banner';
            banner.className = 'wg-banner wg-banner--warn';
            banner.setAttribute('role', 'alert');
            if (window.WGIcons) {
                const ico = document.createElement('i');
                ico.className = 'wg-ico wg-ico--sm';
                ico.appendChild(window.WGIcons.iconSvg('alert'));
                banner.appendChild(ico);
            }
            const text = document.createElement('span');
            text.className = 'wg-banner__text';
            text.textContent = 'Some saved data did not load. Reload to fix.';
            banner.appendChild(text);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'wg-btn wg-btn--sm';
            btn.textContent = 'Reload';
            btn.addEventListener('click', () => {
                btn.disabled = true;
                import('/js/update-check.js')
                    .then((m) => m.reloadToLatest(window))
                    .catch(() => location.reload());
            });
            banner.appendChild(btn);
            const host = document.getElementById('app-banners');
            if (host) host.appendChild(banner); else document.body.prepend(banner);
        })().catch((err) => console.error('[cloud-boot] degraded banner failed', err));
    }
})();
