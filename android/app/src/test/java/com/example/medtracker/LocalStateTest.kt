package com.example.medtracker

import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import android.content.ContextWrapper
import android.net.Uri
import android.os.Looper
import android.webkit.WebChromeClient
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowAlarmManager
import org.robolectric.shadows.ShadowWebView
import java.io.File
import java.io.FileFilter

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
    /** The wipe deletes the log on another thread first (bd med-4kmt.14.1). */
    private fun afterTheLog() {
        LocalLog.worker.submit(Runnable {}).get()
        shadowOf(Looper.getMainLooper()).idle()
    }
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
            assertEquals("an erase over records", "error: write failed", call(set("none")))
            assertEquals("has-data", call())
            // The wipe does not start without its none: no gate taken, nothing deleted.
            var wiped: Boolean? = null
            LocalWipe.run(c) { wiped = it }
            afterTheLog()
            assertEquals(false, wiped)
            assertFalse(LocalWipe.gate.busy)
        } finally {
            dir.delete()
        }
    }

    /** The state is none already: a full disk refuses neither local.reset nor Join and erase. */
    @Test
    fun theStateItAlreadyHasNeedsNoWrite() {
        dir.deleteRecursively()
        assertTrue(dir.createNewFile()) // every write fails, as above
        try {
            assertEquals("none", call(set("none")))
            assertEquals("error: write failed", call(set("lost")))
            assertEquals("the failed write left nothing behind", "none", call(set("none")))
            LocalWipe.run(c) {}
            afterTheLog()
            assertTrue("the wipe did not start", LocalWipe.gate.busy)
        } finally {
            LocalWipe.gate.end()
            dir.delete()
        }
    }

    @Implements(WebView::class)
    class WipeView : ShadowWebView() {
        @Implementation
        public override fun setWebChromeClient(client: WebChromeClient?) { chrome = client; super.setWebChromeClient(client) }
        @Implementation
        public override fun loadUrl(url: String) { loaded = true; super.loadUrl(url) }
        companion object {
            private var chrome: WebChromeClient? = null
            var loaded = false
            /** The page's answer. */
            fun wiped(c: Context, title: String = "wg-wiped") {
                chrome!!.onReceivedTitle(WebView(c), title)
                shadowOf(Looper.getMainLooper()).idle()
            }
        }
    }

    private fun wipe(context: Context): Boolean? {
        var done: Boolean? = null
        LocalWipe.run(context) { done = it }
        afterTheLog()
        WipeView.wiped(c)
        assertFalse(LocalWipe.gate.busy)
        return done
    }

    /** bd med-4kmt.22: Join and erase also deletes a damaged database that was set aside; if it can't, it says so. */
    @Test
    @Config(shadows = [WipeView::class])
    fun aWipeDeletesADatabaseSetAsideOrFails() {
        val f = File(c.noBackupFilesDir, "wg-aside-1.leveldb").apply { mkdirs(); File(this, "000007.log").writeText("x") }
        assertEquals(true, wipe(c))
        assertFalse(f.exists())
        val stays = object : File(c.noBackupFilesDir, "wg-aside-1.leveldb") { override fun delete() = false }
        stays.mkdirs()
        val folder = object : File(c.noBackupFilesDir.path) { override fun listFiles(f: FileFilter?): Array<File> = arrayOf(stays) }
        assertEquals(false, wipe(object : ContextWrapper(c) { override fun getNoBackupFilesDir(): File = folder }))
        assertEquals("the next try", true, wipe(c))
        assertFalse(f.exists())
    }

    /** RJOIN J1/J2 (bd med-4kmt.14.2): the log, the state, what was set aside, the wipe page; done only if all four worked. */
    @Test
    @Config(shadows = [WipeView::class])
    fun joinAndEraseDeletesTheLogThenSetsNoneThenDeletesWhatIsSetAsideThenWipes() {
        val aside = File(c.noBackupFilesDir, "wg-aside-1.leveldb")
        val log = File(c.noBackupFilesDir, "log/${LocalOrigin.HOST}/active")
        val stuck = File(log.parentFile, "stuck/x")
        fun found() = listOf(log.exists(), LocalState.get(c), aside.exists(), WipeView.loaded)
        val asideAt = mutableListOf<List<Any>>()
        val folder = object : File(c.noBackupFilesDir.path) {
            override fun listFiles(f: FileFilter?): Array<File>? { asideAt += found(); return super.listFiles(f) }
        }
        val context = object : ContextWrapper(c) { override fun getNoBackupFilesDir(): File = folder }
        var done: Boolean? = null
        fun run() {
            log.parentFile!!.mkdirs()
            log.writeText("x")
            aside.mkdirs()
            LocalState.set(c, LocalState.HAS_DATA)
            WipeView.loaded = false
            asideAt.clear()
            done = null
            LocalWipe.run(context) { done = it }
        }

        stuck.mkdirs()
        run()
        afterTheLog()
        assertEquals("a log that stays: nothing else changes", listOf(true, "has-data", true, false), found())
        assertEquals(false, done)
        assertFalse(LocalWipe.gate.busy)
        stuck.parentFile!!.deleteRecursively()

        run()
        dir.deleteRecursively()
        assertTrue(dir.createNewFile()) // every preferences write fails, as above
        try {
            afterTheLog()
            assertEquals("no none on the disk: nothing is wiped", listOf(false, "has-data", true, false), found())
            assertEquals(false, done)
            assertFalse(LocalWipe.gate.busy)
        } finally {
            dir.delete()
        }

        for ((title, ok) in listOf("wg-wipe-failed" to false, "wg-wiped" to true)) {
            run()
            LocalLog.worker.submit(Runnable {}).get()
            assertEquals("the log first", listOf(false, "has-data", true, false), found())
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals("none before what is set aside, both before the page", listOf(listOf<Any>(false, "none", true, false)), asideAt)
            assertEquals(listOf(false, "none", false, true), found())
            assertNull("not before the page has answered", done)
            assertTrue(LocalWipe.gate.busy)
            WipeView.wiped(c, title)
            assertEquals(title, ok, done)
            assertFalse(LocalWipe.gate.busy)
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

    /** The page's own message through MainActivity.onBridge, the app lock on or off. The activity is not
     *  created (no WebView here): the gate reads only its prefs and `local`. */
    private fun bridge(locked: Boolean, args: JSONObject?): JSONObject {
        c.getSharedPreferences("shell", Context.MODE_PRIVATE).edit().putBoolean(LocalLock.KEY, locked).commit()
        val a = Robolectric.buildActivity(MainActivity::class.java).get()
        MainActivity::class.java.getDeclaredField("local").apply { isAccessible = true }.setBoolean(a, true)
        val replies = mutableListOf<String>()
        val reply = { s: String -> replies += s; Unit }
        MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
            .invoke(a, JSONObject().put("op", "local.state").put("id", 1).put("args", args).toString(), Uri.parse(LocalOrigin.HOME), true, reply)
        return JSONObject(replies.single())
    }

    /** med-4kmt.2 waits on exactly this answer: "locked" is not "this shell has no such op". */
    @Test
    fun behindTheAppLockGetAndSetAnswerLockedAndNothingChanges() {
        reminderWithoutAlarm()
        LocalState.set(c, LocalState.LOST)
        for (args in listOf(null, set("none"), set("has-data"), set("lost"), set("gone"))) {
            val r = bridge(locked = true, args)
            assertEquals("$args", "locked", r.getString("error"))
            assertFalse("$args", r.has("result"))
            assertEquals("$args", "lost", LocalState.get(c))
        }
        assertNull("no re-arm from behind the lock", alarms.peekNextScheduledAlarm())
        // The same message with the lock off is answered.
        assertEquals("lost", bridge(locked = false, null).getJSONObject("result").getString("state"))
        assertEquals("none", bridge(locked = false, set("none")).getJSONObject("result").getString("state"))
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
