package com.example.medtracker

/**
 * Local mode's optional lock (bd med-nt9p.32.9), the twin of ios/App/LocalLock.swift: the
 * phone's fingerprint, face or screen lock before the on-device app shows. A UI lock, not
 * encryption: while it holds, MainActivity keeps the WebView out of the window, defers every
 * load and notification tap, and the bridge answers "locked".
 *
 * Pure state, no Android types (LocalLockTest runs it on the JVM); MainActivity persists `on`
 * (prefs "shell" [KEY]) and runs BiometricPrompt. Unlike iOS there is no separate system
 * setting: `on` changes only through [confirmed], after a successful check.
 */
class LocalLock(on: Boolean) {
    enum class State { LOCKED, UNLOCKING, UNLOCKED }

    var on = on
        private set
    var state = if (on) State.LOCKED else State.UNLOCKED
        private set
    /**
     * Armed at launch and on going to the background: the next return to the front prompts once. Never
     * re-armed by the prompt's own pause/resume or focus change, so a cancel leaves the app locked, no loop.
     */
    var promptDue = on
        private set
    /** Bumped by every prompt and every background: a stale prompt's result is dropped. */
    var attempt = 0
        private set
    /** The last prompt failed (not cancelled): the lock screen's warn note (N3, bd med-ckm5.16). */
    var failed = false
        private set

    /** Concealed and bridge closed, a yes that came while away too until [started]. Local mode only: an account has its own passkey unlock. */
    fun holds(local: Boolean) = local && on && (state != State.UNLOCKED || answeredAway != null)

    fun background() {
        if (!on) return
        state = State.LOCKED
        failed = false
        promptDue = true
        attempt++
    }

    private var away = false
    private var answeredAway: Long? = null
    private var startedAt = 0L

    /**
     * The activity stopped, whatever prompt is open (bd med-ntfw): Android may stop it before or after
     * that prompt's answer. An open unlock prompt stays valid, the app is covered already: a phone may
     * show its PIN on a screen of its own, which stops the activity too, and starting over there would
     * ask for ever. Settings' prompt does not: the app was open.
     */
    fun stopped() {
        away = true
        if (state != State.UNLOCKING) background()
    }

    /**
     * The activity starts, on a monotonic clock in ms. A PIN screen of its own hands back at once, so an
     * older answer was given by someone who then left: lock and ask, whatever it was. [stored]: the
     * persisted choice, which another activity of the app may have changed.
     */
    fun started(now: Long, stored: Boolean = on) {
        away = false
        startedAt = now
        answeredAway?.let { if (now - it > AWAY_MS) background() }
        answeredAway = null
        if (stored == on) return
        confirmed(stored)
        background()
    }

    /**
     * The activity resumed or its window got the focus: the attempt to prompt for, or null.
     * [inFront]: both hold. Until then the prompt stays due (bd med-5yht): Android refuses or closes
     * one asked for while it still switches from the launcher.
     */
    fun activate(local: Boolean, inFront: Boolean): Int? {
        if (!inFront || !holds(local) || !promptDue || state != State.LOCKED) return null
        return begin()
    }

    /**
     * The Unlock button (or activate): null while a prompt is already up or nothing is locked. Uses up
     * the due prompt: Unlock pressed before the focus came, then a cancel, must not ask again.
     */
    fun begin(): Int? {
        if (state != State.LOCKED) return null
        promptDue = false
        state = State.UNLOCKING
        return ++attempt
    }

    /**
     * [cancelled]: the user dismissed the prompt, not an error — the plain locked state. [at]: when the
     * answer arrived, on [started]'s clock; a busy app may handle it only after the return.
     */
    fun finish(attempt: Int, ok: Boolean, cancelled: Boolean = false, at: Long = Long.MAX_VALUE) {
        if (attempt != this.attempt || state != State.UNLOCKING) return
        if (away) answeredAway = at else if (startedAt - at > AWAY_MS) return background()
        state = if (ok) State.UNLOCKED else State.LOCKED
        failed = !ok && !cancelled
    }

    /**
     * Settings' choice, after a successful check — which also unlocks a lock
     * still on from an earlier stay in local mode, so it may turn it off.
     * [asked]: [attempt] when the check opened. False, and nothing changes, when the app locked since:
     * the lock is off only after an uninterrupted check (bd med-ntfw). Turned on by a yes that came while
     * the activity was stopped ([at] as in [finish]): on and locked, as on iOS, the return asks.
     */
    fun confirmed(on: Boolean, asked: Int = attempt, at: Long = Long.MAX_VALUE): Boolean {
        if (asked != attempt) return false
        this.on = on
        state = State.UNLOCKED
        failed = false
        attempt++
        if (away || at < startedAt) background()
        return true
    }

    companion object {
        /**
         * How long an answer given while the activity was stopped waits for its return. 10 s (Miles, bd
         * med-frxn): a PIN screen of its own hands back at once and the slowest emulator took 2 s, so a much
         * slower phone still opens. The price: whoever opens the app that soon after a yes gets in.
         */
        const val AWAY_MS = 10_000L

        /** lock.set's error when the choice could not be stored (a full phone); nothing changed. iOS answers the same. */
        const val NOT_STORED = "not stored"

        /** The persisted choice in the "shell" prefs; absent (every install before .9) is off. */
        const val KEY = "wgLocalLock"
    }
}
