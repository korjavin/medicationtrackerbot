// WGSnapStrip — brings a native scroll-snap strip to rest on one box (Food's days,
// med-v7g8; a workout's exercises, med-gvp5). The gesture and the snap are the
// engine's. Two cases it leaves between two boxes: Chromium 113 drops its snap when
// a vertical scroll starts during it, and no engine snaps after a second finger.
//
//   WGSnapStrip.bind(strip, {
//       rest(near, between),  // the strip stands: on the box `near`, or between two with `near`
//                             // the nearest. Returns the box to put it on, nothing when all is well
//       now?(),               // tried before the check that it really stands; true: at rest, done
//       paused?(),            // true: leave it alone; call wait() when that ends
//       patient?(),           // false: between two boxes, don't give the engine's own snap its time
//       down?(e), up?(e),     // a finger came down on the strip; the last one went up
//   }) → { place(box), keep(box), wait(), reset(), held(), ended() }
//   WGSnapStrip.nearest(strip) → the box most in view
(function () {
    const QUIET_MS = 100; // no scroll event for this long = at rest (WebView 113 has no scrollend)

    const far = (strip, box) => Math.abs(strip.scrollLeft - box.offsetLeft);
    const nearest = (strip) => Array.from(strip.children).filter((box) => box.offsetWidth)
        .sort((a, b) => far(strip, a) - far(strip, b))[0];

    function bind(strip, opts) {
        const held = new Set(); // the fingers on the strip; one resting elsewhere on the page doesn't count
        let quiet = null;
        let late = 5; // quiet times left for the engine's own snap: after a second finger it never comes
        let tries = 3; // corrections left: the engine can override a position set while it still moves the page
        let kept = null; // see keep()
        const wait = () => { clearTimeout(quiet); quiet = setTimeout(settle, QUIET_MS); };
        const place = (box) => { strip.scrollLeft = box.offsetLeft; wait(); };
        const off = () => !strip.clientWidth || !!(opts.paused && opts.paused());
        // Two fresh frames must show it standing: on a busy page the quiet time can
        // pass before the engine's own movement is known here, and both would add up.
        const settle = () => {
            clearTimeout(quiet);
            if (off()) return;
            if (kept && !held.size) {
                if (far(strip, kept) > 1 && tries-- > 0) { place(kept); return; }
                // Standing there can still be before the engine's snap back: a few quiet times more.
                if (late-- > 0) wait(); else kept = null;
            }
            if (opts.now && opts.now()) { tries = 3; return; }
            const left = strip.scrollLeft;
            requestAnimationFrame(() => requestAnimationFrame(() => rest(left)));
        };
        const rest = (left) => {
            if (held.size || off()) return; // the lift, wait() or reset() goes on from here
            if (strip.scrollLeft !== left) { wait(); return; }
            const near = nearest(strip);
            const between = far(strip, near) > 1;
            // Later engines finish their own snap, and a correction would cancel one that starts late.
            if (between && 'onscrollend' in window && (!opts.patient || opts.patient()) && late-- > 0) { wait(); return; }
            const to = opts.rest(near, between);
            if (!to) tries = 3;
            else if (tries-- > 0) place(to);
        };
        // touchend is the finger's own (pointer events end when the browser takes the
        // scroll); touchcancel: the system took the touch.
        const lift = (e) => {
            for (const t of e.changedTouches) held.delete(t.identifier);
            if (held.size) return;
            tries = 3;
            late = 5;
            if (opts.up) opts.up(e);
            wait();
        };
        // Chromium gives a finger just above the tab bar to the nearest tab, yet moves
        // the strip under it: what counts is where the finger is.
        const on = (e) => {
            if (!strip.clientWidth) return false; // its view isn't open
            const { clientX, clientY } = e.changedTouches[0];
            return strip.contains(e.target) || strip.contains(document.elementFromPoint?.(clientX, clientY));
        };
        const touched = (e) => {
            if (!strip.isConnected) { document.removeEventListener('touchstart', touched, true); return; } // drawn anew: another strip
            if (!on(e)) return;
            // A lift that never came is forgotten with the next touch.
            const down = Array.from(e.touches, (t) => t.identifier);
            held.forEach((id) => { if (!down.includes(id)) held.delete(id); });
            if (!held.size) kept = null; // a new gesture
            for (const t of e.changedTouches) held.add(t.identifier);
            if (opts.down) opts.down(e);
            // On the element itself: content drawn anew takes it off the page, and its
            // lift, still sent to it, would not bubble to the strip.
            e.target.addEventListener('touchend', lift, { passive: true });
            e.target.addEventListener('touchcancel', lift, { passive: true });
        };
        document.addEventListener('touchstart', touched, { passive: true, capture: true });
        strip.addEventListener('scroll', wait, { passive: true });
        strip.addEventListener('scrollend', settle);
        return {
            place,
            wait,
            reset: () => { held.clear(); tries = 3; kept = null; },
            // The box a button went to while a finger holds the page: at its lift the engine
            // still snaps for that finger, back to where it was.
            keep: (box) => { kept = held.size ? box : null; },
            held: () => held.size > 0,
            // To wait for before a moving strip is hidden or replaced (null: nothing).
            // Chromium 141 keeps a snap that is cut short, and the next touch, even on
            // another strip, sets it off again; a position set here doesn't clear it, only
            // its own end does. Engines without scrollend don't show this. The limit is for
            // a finger that stays down, or a snap that never comes.
            ended: () => (!('onscrollend' in window) ? null : new Promise((go) => {
                strip.addEventListener('scrollend', go, { once: true });
                setTimeout(go, 600);
            })),
        };
    }

    window.WGSnapStrip = { bind, nearest };
})();
