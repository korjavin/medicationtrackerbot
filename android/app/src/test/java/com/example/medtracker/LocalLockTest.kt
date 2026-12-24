package com.example.medtracker

import com.example.medtracker.LocalLock.State
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The lock's lifecycle without BiometricPrompt, as ios/Tests/main.swift checks LocalLock.swift. */
class LocalLockTest {
    @Test
    fun offByDefaultNeverHolds() {
        val lock = LocalLock(false)
        assertFalse(lock.holds(true))
        lock.background()
        assertFalse("off: the background does not lock", lock.holds(true))
        assertNull(lock.activate(true, true))
    }

    @Test
    fun lifecycle() {
        val lock = LocalLock(true)
        assertTrue("cold launch: locked", lock.holds(true))
        assertFalse("local mode only", lock.holds(false))
        var attempt = lock.activate(true, true)!!
        assertNull("the prompt's own pause/resume must not prompt again", lock.activate(true, true))
        lock.finish(attempt, false, cancelled = true)
        assertEquals("cancel stays locked", State.LOCKED, lock.state)
        assertFalse("a cancel is not a failure (N3: no note)", lock.failed)
        assertNull("no prompt loop after a cancel", lock.activate(true, true))
        attempt = lock.begin()!!
        lock.finish(attempt, false)
        assertTrue("a failed check shows the note", lock.failed)
        lock.background()
        assertFalse("the background clears the note", lock.failed)
        attempt = lock.activate(true, true)!!
        lock.finish(attempt, false)
        attempt = lock.begin()!!
        assertNull("one prompt at a time", lock.begin())
        lock.background()
        val stale = attempt
        attempt = lock.activate(true, true)!!
        lock.finish(stale, true)
        assertEquals("a prompt from before the background must not unlock", State.UNLOCKING, lock.state)
        lock.finish(attempt, true)
        assertFalse("unlocked", lock.holds(true))
        assertNull("unlocked: no prompt on resume", lock.activate(true, true))
        lock.background()
        assertTrue("the background locks again", lock.holds(true))
        assertNull("no prompt from an account's mode", lock.activate(false, true))
        assertNotNull(lock.activate(true, true))
    }

    /** bd med-5yht: resumed without the window focus Android refuses or closes the prompt. */
    @Test
    fun waitsForTheFrontAndAsksOnce() {
        val lock = LocalLock(true)
        assertNull("not in front yet", lock.activate(true, false))
        assertEquals("locked while it waits", State.LOCKED, lock.state)
        assertTrue("still due", lock.promptDue)
        val attempt = lock.activate(true, true)!!
        assertNull("the prompt takes the focus", lock.activate(true, false))
        lock.finish(attempt, false, cancelled = true)
        assertNull("the focus back after a cancel asks nothing", lock.activate(true, true))
    }

    /** The focus never comes (split screen, a system dialog on top): Unlock works, and its cancel is final too. */
    @Test
    fun unlockWorksWithoutTheFocus() {
        val lock = LocalLock(true)
        assertNull(lock.activate(true, false))
        assertTrue("covered while it waits", lock.holds(true))
        lock.finish(lock.begin()!!, false, cancelled = true)
        assertTrue("covered after the cancel", lock.holds(true))
        assertNull("the late focus asks nothing after a cancel", lock.activate(true, true))
        lock.finish(lock.begin()!!, true)
        assertFalse(lock.holds(true))
        lock.background()
        assertNotNull("the next return asks", lock.activate(true, true))
    }

    /** bd med-ntfw: Home over the switch-off prompt, the stop before and after the prompt's answer. */
    @Test
    fun homeOverTheSwitchOffPromptLocks() {
        for (answer in listOf("cancel first", "stop first", "stop first, confirmed")) {
            val lock = LocalLock(true)
            lock.finish(lock.activate(true, true)!!, true)
            val asked = lock.attempt // the prompt opens; a cancel only tells the page
            lock.stopped()
            assertTrue("$answer: locked", lock.holds(true))
            if (answer.endsWith("confirmed")) assertFalse("a late yes changes nothing", lock.confirmed(false, asked))
            lock.started(200)
            assertTrue("$answer: still on", lock.on)
            assertTrue("$answer: covered", lock.holds(true))
            assertNotNull("$answer: the return asks", lock.activate(true, true))
        }
    }

    /** The unlock prompt open at the stop: Home, or a phone whose PIN is a screen of its own. */
    @Test
    fun stopOverTheUnlockPrompt() {
        stopOverTheUnlockPrompt(handledFirst = true)
    }

    /** As above, but the app was busy: the return is handled first, then the answer that came long before it. */
    @Test
    fun answerHandledAfterTheReturn() {
        stopOverTheUnlockPrompt(handledFirst = false)
        val lock = LocalLock(false)
        val asked = lock.attempt
        lock.stopped()
        lock.started(2000)
        assertTrue(lock.confirmed(true, asked, 1000))
        assertTrue("turned on by a yes from before the return: on and locked", lock.holds(true))
        assertNotNull(lock.activate(true, true))
    }

    private fun stopOverTheUnlockPrompt(handledFirst: Boolean) {
        fun answered(ok: Boolean, back: Long) = LocalLock(true).apply {
            val attempt = activate(true, true)!!
            stopped()
            assertTrue("covered", holds(true))
            if (!handledFirst) started(1000 + back)
            finish(attempt, ok, cancelled = !ok, at = 1000)
            if (!handledFirst) return@apply
            assertTrue("covered until the return, a yes too", holds(true))
            started(1000 + back)
        }
        assertFalse("the PIN screen hands back: open, no second PIN", answered(true, LocalLock.AWAY_MS).holds(true))
        answered(false, LocalLock.AWAY_MS).let {
            assertTrue(it.holds(true))
            assertNull("its cancel is final", it.activate(true, true))
        }
        assertFalse("9 s: open", answered(true, 9_000).holds(true))
        assertTrue("11 s: asks", answered(true, 11_000).holds(true))
        for (ok in listOf(true, false)) answered(ok, LocalLock.AWAY_MS + 1).let {
            assertTrue("later: locked, whatever the answer was", it.holds(true))
            assertNotNull("and the return asks", it.activate(true, true))
        }
    }

    /** As iOS: the person did confirm, so the lock is on, and closed. */
    @Test
    fun turnedOnWhileAwayIsOnAndLocked() {
        val lock = LocalLock(false)
        val asked = lock.attempt
        lock.stopped()
        assertTrue(lock.confirmed(true, asked))
        lock.started(200)
        assertTrue(lock.on)
        assertTrue(lock.holds(true))
        lock.finish(lock.activate(true, true)!!, true)
        assertFalse("the return's check opens it", lock.holds(true))
    }

    /** Two activities of the app: the other one changed the setting. */
    @Test
    fun startTakesOverTheStoredChoice() {
        val lock = LocalLock(false)
        lock.started(100, stored = true)
        assertTrue(lock.holds(true))
        assertNotNull("turned on elsewhere: this one asks", lock.activate(true, true))
        lock.started(200, stored = false)
        assertFalse(lock.on)
        assertFalse(lock.holds(true))
        lock.started(300, stored = false)
        assertEquals(State.UNLOCKED, lock.state)
    }

    @Test
    fun confirmedTurnsOnOrOffAndUnlocks() {
        val lock = LocalLock(false)
        lock.confirmed(true)
        assertTrue(lock.on)
        assertFalse("the check that turned it on unlocks", lock.holds(true))
        lock.background()
        val attempt = lock.activate(true, true)!!
        lock.confirmed(false)
        assertFalse(lock.on)
        assertFalse(lock.holds(true))
        lock.finish(attempt, false)
        assertEquals("a prompt from before the choice is dropped", State.UNLOCKED, lock.state)
        lock.background()
        assertFalse("off after the choice", lock.holds(true))
    }
}
