package com.example.medtracker

import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlarmManager
import java.io.File

/** bd med-4kmt.5: the local.state op, its storage and the reminder alarm behind a lost answer. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class LocalStateTest {
    private val c: Context = RuntimeEnvironment.getApplication()
    private val dir = File(c.dataDir, "shared_prefs")
    private val diags = mutableListOf<String>()

    /** The op's one reply: the state, or "error: …". */
    private fun call(args: JSONObject? = null, arm: ((Context) -> Unit)? = null): String {
        val replies = mutableListOf<String>()
        val reply = { r: Any?, e: String? -> replies += if (e != null) "error: $e" else (r as JSONObject).getString("state"); Unit }
        if (arm == null) LocalState.handle(c, args, diags::add, reply = reply) else LocalState.handle(c, args, diags::add, arm, reply)
        return replies.single()
    }
    private fun set(v: Any?) = JSONObject().put("set", v ?: JSONObject.NULL)
    private fun onDisk() = File(dir, "${LocalState.FILE}.xml").takeIf { it.exists() }?.readText().orEmpty()

    @Test
    fun aFreshInstallAnswersNone() {
        assertEquals("none", call())
        assertEquals("none", call(JSONObject()))
        assertEquals("a get stores nothing", "", onDisk())
    }

    @Test
    fun setThenGetRoundTripsAndIsOnDiskWhenAnswered() {
        for (v in listOf("has-data", "lost", "none")) {
            assertEquals(v, call(set(v)))
            assertTrue("$v not on disk: ${onDisk()}", onDisk().contains(">$v<"))
            assertEquals(v, call())
        }
    }

    @Test
    fun aBadValueIsRefusedAndTheOldOneStays() {
        call(set("has-data"))
        for (bad in listOf(null, "", "LOST", "lost ", "gone", 1, true, JSONArray(listOf("lost")), JSONObject())) {
            assertEquals("$bad", "error: invalid state", call(set(bad)))
            assertEquals("$bad", "has-data", call())
        }
        assertTrue(onDisk().contains(">has-data<"))
    }

    @Test
    fun aWriteThatDoesNotReachTheDiskIsAnErrorAndTheOldValueStays() {
        call(set("has-data"))
        // A file where the prefs directory should be: every write fails, root or not.
        dir.deleteRecursively()
        assertTrue(dir.createNewFile())
        try {
            assertEquals("error: write failed", call(set("lost")))
            assertEquals("has-data", call())
            // The wipe does not start without its none: no gate taken, nothing deleted.
            var wiped: Boolean? = null
            LocalWipe.run(c) { wiped = it }
            assertEquals(false, wiped)
            assertFalse(LocalWipe.gate.busy)
        } finally {
            dir.delete()
        }
    }

    private val alarms get() = shadowOf(c.getSystemService(AlarmManager::class.java))
    private fun rows() = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).getString("rows", null)
    /** One reminder in an hour, its alarm then dropped as am force-stop does. */
    private fun reminderWithoutAlarm(): Long {
        val at = System.currentTimeMillis() / 1000 + 3600
        shadowOf(c.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        Notifications.schedule(c, LocalOrigin.HOST, JSONArray().put(JSONObject().put("fireAtUnix", at).put("body", "b")))
        dropAlarm()
        return at
    }
    private fun dropAlarm() {
        alarms.scheduledAlarms.toList().forEach { a -> a.operation?.let { c.getSystemService(AlarmManager::class.java).cancel(it) } }
        assertNull(alarms.peekNextScheduledAlarm())
    }

    @Test
    fun onlyALostAnswerArmsTheStoredReminderAgain() {
        val at = reminderWithoutAlarm()
        val stored = rows()
        for (v in listOf("none", "has-data")) {
            call(set(v))
            call()
            assertNull(v, alarms.peekNextScheduledAlarm())
        }
        call(set("lost"))
        assertEquals("set", at * 1000, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
        dropAlarm()
        call()
        assertEquals("get", at * 1000, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
        call()
        assertEquals("repeating it keeps one alarm", 1, alarms.scheduledAlarms.size)
        assertEquals("the list is unchanged", stored, rows())
    }

    @Test
    fun aFailedArmStillAnswersLost() {
        assertEquals("lost", call(set("lost")) { throw IllegalStateException("x") })
        assertEquals("lost", call(arm = { throw SecurityException("x") }))
        assertEquals(listOf("IllegalStateException", "SecurityException"), diags.map { it.substringAfterLast(' ') })
    }

    /** local.reset (Start new) runs none + Notifications.clear on the ops' own thread: no later arm finds a row. */
    @Test
    fun aResetAfterLostLeavesNothingToArm() {
        reminderWithoutAlarm()
        call(set("lost"))
        LocalState.set(c, LocalState.NONE)
        Notifications.clear(c)
        assertNull(alarms.peekNextScheduledAlarm())
        assertEquals("none", call())
        call(set("lost")) // even a lost set afterwards
        assertNull(alarms.peekNextScheduledAlarm())
    }
}
