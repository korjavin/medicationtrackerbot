// window.HomeWidget — the list behind the phone's home-screen widget (bd
// med-3p2h.1; contract v1 in docs/cloud-mode.md, "Widget list").
//
//   isSupported() → Promise<boolean>: the shell lists the bridge op widget.set.
//   set(list)     → Promise<{ stored }>: hands the list over; stored is false
//                   when no widget is on the home screen (nothing is kept).
//                   Rejects when the shell refuses the list.
//
// Only passes the list on: web/domain/reminders.js builds it, and
// web/cloud/js/reminders.js is the one caller. web: unsupported. ios + android:
// the shell's op, whichever shell lists it.
//
// Load order: after native/index.js.
(function () {
    'use strict';

    var foundation = window.HomeWidget && window.HomeWidget.__native;
    if (!foundation || typeof foundation.registerImpl !== 'function') {
        throw new Error('native/widget.js: native/index.js must load first');
    }

    foundation.registerImpl('HomeWidget', 'web', {
        isSupported: function () { return Promise.resolve(false); },
        set: function () { return Promise.resolve({ stored: false }); },
    });
    var shell = {
        isSupported: function () { return foundation.has('widget.set'); },
        set: function (list) { return foundation.call('widget.set', list); },
    };
    foundation.registerImpl('HomeWidget', 'ios', shell);
    foundation.registerImpl('HomeWidget', 'android', shell);
})();
