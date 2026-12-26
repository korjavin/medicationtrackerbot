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
    @Config(shadows = [WipeView::class])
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
            // The wipe fails without its none, and nothing is deleted.
            store()
            assertEquals(false, wipe(c))
            assertEquals(everything, left())
            assertEquals("has-data", call())
        } finally {
            dir.delete()
        }
    }

    /** The state is none already: a full disk refuses neither local.reset nor Join and erase. */
    @Test
    @Config(shadows = [WipeView::class])
    fun theStateItAlreadyHasNeedsNoWrite() {
        dir.deleteRecursively()
        assertTrue(dir.createNewFile()) // every write fails, as above
        try {
            assertEquals("none", call(set("none")))
            assertEquals("error: write failed", call(set("lost")))
            assertEquals("the failed write left nothing behind", "none", call(set("none")))
            assertEquals(true, wipe(c))
        } finally {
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
            /** The page's answer, and all that follows until the log's deletion on its own thread. */
            fun answers(c: Context, title: String = "wg-wiped") {
                chrome!!.onReceivedTitle(WebView(c), title)
                shadowOf(Looper.getMainLooper()).idle()
            }
            /** The same, up to the wipe's end. */
            fun wiped(c: Context, title: String = "wg-wiped") {
                answers(c, title)
                LocalLog.worker.submit(Runnable {}).get()
                shadowOf(Looper.getMainLooper()).idle()
            }
        }
    }

    private fun wipe(context: Context, title: String = "wg-wiped"): Boolean? {
        var done: Boolean? = null
        LocalWipe.run(context) { done = it }
        if (LocalWipe.gate.busy) WipeView.wiped(c, title)
        assertFalse(LocalWipe.gate.busy)
        return done
    }

    // The local origin's database as either engine keeps it, and the app's own log. Nothing in it is readable for an engine.
    private val levelDb = File(c.dataDir, LogCut.DIR)
    private val parts = listOf(
        File(levelDb, "000003.log"), File(levelDb.path.removeSuffix("leveldb") + "blob/1/00/1"),
        File(c.dataDir, "${LogCut.SQLITE_DIR}/0"), File(c.noBackupFilesDir, "log/${LocalOrigin.HOST}/active"),
    )
    private val everything = parts.map { it.path }.toSet()
    private fun store() = parts.forEach { it.parentFile!!.mkdirs(); it.writeText("x") }
    /** Every file of the origin, wherever an erase may have put it. */
    private fun left() = (listOf(levelDb.parentFile!!, c.noBackupFilesDir).flatMap { d -> d.walk().filter { it.isFile } }).map { it.path }.toSet()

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

    /** bd med-4kmt.34: the database goes without the engine, the state and the log after it; the page's word alone deletes nothing. */
    @Test
    @Config(shadows = [WipeView::class])
    fun anEraseRemovesEverythingOrChangesNothing() {
        store()
        call(set("has-data"))
        val account = File(levelDb.parentFile, "https_a.example.com_0.indexeddb.leveldb/CURRENT").apply { parentFile!!.mkdirs(); writeText("x") }
        val before = everything + account.path

        // The page fails: all is back, and no mark is left that would erase at the next start.
        assertEquals(false, wipe(c, "wg-wipe-failed"))
        assertEquals(before, left())
        assertEquals("has-data", call())

        // The erase can't be marked, or only the blobs can be moved and not the database: no page either.
        val blobsMoved = { File(c.noBackupFilesDir, "wg-aside-erase-1").exists() }
        for ((what, fails) in listOf("no mark" to { true }, "not moved" to blobsMoved)) {
            WipeView.loaded = false
            assertEquals(what, false, wipe(object : ContextWrapper(c) {
                override fun getNoBackupFilesDir(): File = if (fails()) File(c.cacheDir, "not/there") else super.getNoBackupFilesDir()
            }))
            assertFalse(what, WipeView.loaded)
            assertEquals(what, before, left())
            assertEquals(what, "has-data", call())
        }

        // The order: the log is there until the database and the state are done.
        var done: Boolean? = null
        LocalWipe.run(c) { done = it }
        assertFalse("out of the engine's reach before the page", levelDb.exists())
        assertEquals("has-data", call())
        val go = java.util.concurrent.CountDownLatch(1)
        LocalLog.worker.execute { go.await() }
        WipeView.answers(c)
        assertEquals("the log goes last, still marked", setOf(account.path, parts.last().path, File(c.noBackupFilesDir, "wg-erasing-1").path), left())
        assertEquals("none", call())
        assertNull(done)
        go.countDown()
        afterTheLog()
        assertEquals(true, done)
        assertEquals("the account's stays", setOf(account.path), left())
        assertFalse(levelDb.exists())
        assertEquals("an empty folder, so that the next backup replaces the one with the records", 0, File(levelDb.path.removeSuffix("leveldb") + "blob").list()!!.size)
    }

    /** What the end of the process can leave behind: the next start finishes it, whatever is gone already. */
    @Test
    @Config(shadows = [WipeView::class])
    fun anEraseCutOffAnywhereIsFinishedAtTheNextStart() {
        LocalWipe.resume(c, diags::add) { throw AssertionError("nothing to finish") }
        val taken = File(c.noBackupFilesDir, "wg-aside-erase-1")
        val kills = listOf<Pair<String, () -> Unit>>(
            "marked" to {},
            "moved" to { levelDb.renameTo(taken) },
            "none stored" to { levelDb.renameTo(taken); LocalState.set(c, "none") },
            "database deleted" to { levelDb.deleteRecursively(); LocalState.set(c, "none") },
            "log deleted" to { levelDb.deleteRecursively(); LocalState.set(c, "none"); parts.last().parentFile!!.deleteRecursively() },
        )
        // The first start's page may also fail: the database moved before the kill must not stay aside under "has-data".
        val starts = listOf(1 to "wg-wiped", 1 to "wg-wipe-failed", 2 to "", 3 to "")
        for ((what, kill) in kills) for ((n, title) in starts) {
            store()
            LocalState.set(c, "has-data")
            kill()
            File(c.noBackupFilesDir, "wg-erasing-$n").writeText("")
            WipeView.loaded = false
            var done: Boolean? = null
            LocalWipe.resume(c, diags::add) { done = it }
            assertTrue("$what $n: local pages wait", LocalWipe.gate.busy)
            // The page could be what ends the process each time.
            assertEquals("$what $n", n == 1, WipeView.loaded)
            if (n == 1) {
                assertTrue("counted", File(c.noBackupFilesDir, "wg-erasing-2").exists())
                WipeView.wiped(c, title)
            } else afterTheLog()
            assertEquals("$what $n", true, done)
            assertEquals("$what $n", emptySet<String>(), left())
            assertEquals("$what $n", "none", call())
        }
        LocalWipe.resume(c, diags::add) { throw AssertionError("finished once") }
    }

    /** A database the engine holds is the page's to delete; let go meanwhile, its folder goes too. */
    @Test
    @Config(shadows = [WipeView::class])
    fun aDatabaseInUseIsNeverMoved() {
        store()
        var done: Boolean? = null
        java.io.RandomAccessFile(parts[0], "r").use {
            assertTrue(LogCut.held())
            WipeView.loaded = false
            LocalWipe.run(c) { done = it }
            assertFalse("waits for the engine", WipeView.loaded)
            shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(6))
            assertTrue(WipeView.loaded)
            assertTrue(parts[0].exists())
        }
        assertFalse(LogCut.held())
        assertTrue("can't tell", LogCut.held(File(c.cacheDir, "not/there")))
        WipeView.wiped(c)
        assertEquals(true, done)
        assertEquals(emptySet<String>(), left())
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
