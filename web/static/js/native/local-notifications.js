// window.LocalNotifications — device-scheduled notifications (bd med-w6gx.4).
//
// Only the iOS app shell has them (UNUserNotificationCenter; WKWebView has no
// Web Push). The web impl reports unsupported, so feature code branches on
// isSupported(), never on the platform, and calls nothing else on web.
//
// ios ops (bd med-w6gx.5, Swift side ios/App/Notifications.swift):
//   permission()        → 'granted' | 'denied' | 'default'
//   requestPermission() → the same, after the iOS prompt (asked once)
//   schedule(items)     → replace-all of the pending reminders; items are
//                         {fireAtUnix, title, body, section, url}, at most 64 (iOS cap);
//                         url is the tap target (bd med-w6gx.20, reminderDeeplink:
//                         '/?action=medication_confirm&ids=..&scheduled=..' or
//                         '/?tab=<section>'), section the fallback of older shells.
//                         A shell listing notifications.actions (epic med-inf4)
//                         also gets a `tag` per row and a top-level openTags
//                         array; any other shell gets exactly { items }
//   test()              → one notification a second from now
//   actions()           → the Take / Snooze presses queued for the open vault,
//                         [{ id, action: 'take' | 'snooze', slotUnix, medIds,
//                         atUnix }] (bridge contract v1, epic med-inf4); only a
//                         shell listing notifications.actions has it
//   ackActions(ids)     → drops those from the queue
//   onAction(fn)        → fn() on the document event wg:notification-action, which
//                         the shell fires on a live page after a button press
//   restriction()       → {restricted, canOpenSettings} (bd med-nt9p.78): does
//                         the phone's battery setting stop reminders, and is
//                         there a system screen to lift it. A live value, no
//                         event; null from a shell that does not list the op
//   openRestriction()   → true once that screen was launched (not on return),
//                         false when none could be
// The web impl has none of these from actions on.
//
// Load order: after native/index.js.
(function () {
    'use strict';

    var foundation = window.LocalNotifications && window.LocalNotifications.__native;
    if (!foundation || typeof foundation.registerImpl !== 'function') {
        throw new Error('native/local-notifications.js: native/index.js must load first');
    }

    foundation.registerImpl('LocalNotifications', 'web', {
        isSupported: function () { return false; },
    });
    // The Android shell (bd med-nt9p.6) answers the same ops with the same
    // impl; until its Kotlin side lands (med-nt9p.7) they reject "unsupported: <op>".
    // `copy` names the OS for the reminder copy (settings.js, cloud/js/push.js):
    // feature code reads it off the capability, never the platform.
    var android = foundation.platform === 'android';
    var shell = {
        copy: android ? {
            os: 'Android',
            device: 'phone',
            settingsPath: 'Android Settings → Apps → Med Tracker → Notifications (and Alarms & reminders)',
            pushNote: 'This app sends reminders as Android notifications once your account is open. Turn them on in Settings → Notifications, or allow Med Tracker under Android Settings → Apps → Notifications and Alarms & reminders.',
            // CloudVault.leaveAccount's answer when the shell predates account.leave (cloud-boot.js).
            leaveFallback: 'Update Med Tracker from Google Play, or long-press its icon → Switch account, then choose Only on this device.',
        } : {
            os: 'iOS',
            device: 'iPhone',
            settingsPath: 'iOS Settings → Med Tracker → Notifications',
            pushNote: 'This app sends reminders as iPhone notifications once your account is open. Turn them on in Settings → Notifications, or allow Med Tracker in iOS Settings.',
            leaveFallback: 'Update Med Tracker, or open iOS Settings → Med Tracker → Switch account, then choose Only on this device.',
        },
        isSupported: function () { return true; },
        // Pending reminders the device keeps (epic med-inf4 E): iOS's 64-request
        // limit; Android's Notifications.kt accepts 200. Used only once
        // supportsActions() is true; an older shell keeps the 64 list.
        cap: android ? 200 : 64,
        // Does this shell take tagged rows, openTags and repeats (bridge
        // contract v1, epic med-inf4 D)? Answered by shell.ops, never by platform.
        supportsActions: function () { return foundation.has('notifications.actions'); },
        permission: function () { return foundation.call('notifications.permission'); },
        requestPermission: function () { return foundation.call('notifications.requestPermission'); },
        // openTags only from a shell with supportsActions(); without it the
        // call is today's { items } exactly.
        schedule: function (items, openTags) {
            return foundation.call('notifications.schedule', openTags ? { items: items, openTags: openTags } : { items: items });
        },
        test: function () { return foundation.call('notifications.test'); },
        // Callers check supportsActions() first (web/cloud/js/reminders.js).
        actions: function () { return foundation.call('notifications.actions'); },
        ackActions: function (ids) { return foundation.call('notifications.ackActions', { ids: ids }); },
        onAction: function (fn) {
            document.addEventListener('wg:notification-action', function () { fn(); });
        },
        restriction: function () {
            return foundation.has('notifications.restriction').then(function (listed) {
                return listed ? foundation.call('notifications.restriction') : null;
            });
        },
        openRestriction: function () { return foundation.call('notifications.openRestriction'); },
    };
    foundation.registerImpl('LocalNotifications', 'ios', shell);
    foundation.registerImpl('LocalNotifications', 'android', shell);
})();
