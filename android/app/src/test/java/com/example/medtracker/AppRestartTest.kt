package com.example.medtracker

import android.app.Activity
import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageInfo
import android.net.Uri
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlarmManager
import org.robolectric.shadows.ShadowProcess
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.shadows.ShadowToast
import org.robolectric.shadows.ShadowWebView
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.time.Duration

/** bd med-4kmt.19: app.restart, the number of restarts in a row and the message owed after one. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class AppRestartTest {
    private val c: Context = RuntimeEnvironment.getApplication()
    private val dir = File(c.dataDir, "shared_prefs")
    private val shell get() = c.getSharedPreferences("shell", Context.MODE_PRIVATE)

    @Before @After fun aNewProcess() {
        AppRestart.carried = null
        AppRestart.note = false
        AppRestart.full = false
        ShadowToast.reset()
    }

    private fun field(a: MainActivity, name: String, v: Boolean) =
        MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.setBoolean(a, v)

    /** Not created (no WebView here), as in LocalStateTest: the op reads only its fields and prefs. */
    private fun activity(local: Boolean = true, resumed: Boolean = true, outbound: Boolean = false) =
        Robolectric.buildActivity(MainActivity::class.java).get().also {
            field(it, "local", local); field(it, "resumed", resumed); field(it, "outbound", outbound)
        }

    /** The page's message through MainActivity.onBridge: its one answer, or null. Two would lift the page's block. */
    private fun bridge(a: MainActivity, op: String, args: JSONObject? = null, origin: String = LocalOrigin.HOME, main: Boolean = true): JSONObject? {
        val replies = mutableListOf<String>()
        val reply = { s: String -> replies += s; Unit }
        MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
            .invoke(a, JSONObject().put("op", op).put("id", 1).put("args", args).toString(), Uri.parse(origin), main, reply)
        if (op == "local.reset" || op == "local.erase" || op == "setEgressHosts") afterTheLog()
        assertTrue("$op answered ${replies.size} times: $replies", replies.size <= 1)
        return replies.firstOrNull()?.let { JSONObject(it) }
    }

    /** An erase deletes the log on another thread first (bd med-4kmt.14.1). */
    private fun afterTheLog() {
        LocalLog.worker.submit(Runnable {}).get()
        shadowOf(Looper.getMainLooper()).idle()
    }

    /** The restart: never answered, the process ended. Returns what was started, or null. */
    private fun restart(a: MainActivity = activity(), args: JSONObject? = null): Intent? {
        ShadowProcess.clearKilledProcesses()
        assertNull("an accepted restart is not answered", bridge(a, "app.restart", args))
        assertTrue("the process ends", ShadowProcess.wasKilled(Process.myPid()))
        return shadowOf(a).nextStartedActivity
    }
    private fun start(i: Intent?, rebuilt: Boolean = false, processStart: Long = SystemClock.elapsedRealtime()) = AppRestart.read(i, rebuilt, processStart) ?: 0
    /** The process that launch starts (its start is 0 here, so the stamp is moved there). */
    private fun nextProcess(i: Intent, rebuilt: Boolean = false) {
        aNewProcess()
        AppRestart.atCreate(c, Intent(i).putExtra("wgRestartAt", Process.getStartElapsedRealtime()), rebuilt)
    }
    private fun state(a: MainActivity = activity(), args: JSONObject? = null) = bridge(a, "local.state", args)!!
    private val fresh = JSONObject().put("fresh", true)

    @Test
    fun restartsInARowCountUpToThreeAndAnOldProcessStartsAgainAtOne() {
        for (want in listOf(1, 2, 3)) {
            val i = restart()!!
            assertEquals(MainActivity::class.java.name, i.component!!.className)
            assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK, i.flags)
            AppRestart.carried = start(i)
            assertEquals(want, AppRestart.count)
            assertEquals(want, state().getJSONObject("result").getInt("restarts"))
        }
        assertNull("no system message while the app comes back", ShadowToast.getTextOfLatestToast())
        assertNull("a fourth within a minute only ends the app", restart())
        assertEquals("Your phone may be full. Free some space.", ShadowToast.getTextOfLatestToast())
        ShadowToast.reset()
        assertNull(restart(activity(resumed = false)))
        assertNull("nothing over another app", ShadowToast.getTextOfLatestToast())
        assertNull("only a true counts as fresh", restart(args = JSONObject().put("fresh", "true")))
        assertEquals("the person's own try", 2, start(restart(args = fresh)))
        assertEquals("59.9 s", 3, AppRestart.next(2, 59_999, false))
        assertEquals("60 s", 1, AppRestart.next(2, 60_000, false))
        ShadowSystemClock.advanceBy(Duration.ofSeconds(61))
        assertEquals("a process older than a minute", 1, start(restart()))
    }

    @Test
    fun theNumberCountsOnlyInTheProcessStartedForIt() {
        fun launch(n: Int, at: Long) = Intent().putExtra("wgRestarts", n).putExtra("wgRestartAt", at)
        val at = 1_000_000L
        for (n in 0..3) assertEquals(n, start(launch(n, at), processStart = at + 9_000))
        assertEquals("the last moment", 3, start(launch(3, at), processStart = at + 10_000))
        for ((name, got) in listOf(
            "too old" to start(launch(3, at), processStart = at + 10_001),
            "from before a reboot" to start(launch(3, at), processStart = at - 1),
            "rebuilt by Android" to start(launch(3, at), rebuilt = true, processStart = at),
            "7" to start(launch(7, at), processStart = at),
            "-1" to start(launch(-1, at), processStart = at),
            "no stamp" to start(Intent().putExtra("wgRestarts", 3), processStart = 5),
            "a stamp below zero" to start(launch(3, Long.MIN_VALUE), processStart = at),
            "opened by hand" to start(Intent(Intent.ACTION_MAIN), processStart = at),
            "no intent" to start(null, processStart = at),
        )) assertEquals(name, 0, got)
    }

    /** However late onCreate runs: the stamp is held against the process's start, which is 0 here. */
    @Test
    fun aSlowStartKeepsTheNumberAndOnlyTheFirstActivityDecides() {
        val sent = Intent().putExtra("wgRestarts", 2).putExtra("wgRestartAt", Process.getStartElapsedRealtime())
        ShadowSystemClock.advanceBy(Duration.ofSeconds(30))
        AppRestart.atCreate(c, sent, rebuilt = false)
        assertEquals(2, AppRestart.count)
        AppRestart.atCreate(c, Intent(), rebuilt = false)
        assertEquals("the same process", 2, AppRestart.count)
        AppRestart.carried = null
        AppRestart.atCreate(c, Intent(), rebuilt = false)
        AppRestart.atCreate(c, sent, rebuilt = false)
        assertEquals("a number that comes to a running app", 0, AppRestart.count)
    }

    @Test
    fun startedAgainOnlyInFrontAndNeverUnderOneOfOurOwnScreens() {
        assertNotNull(restart(activity()))
        for ((name, a) in listOf(
            "in the background" to activity(resumed = false),
            "a picker on top" to activity(resumed = false, outbound = true),
            "a picker on its way up" to activity(outbound = true),
        )) {
            LocalState.shown(c)
            assertNull(name, restart(a))
            assertTrue("$name: the message is owed", LocalState.owed(c))
        }
    }

    @Test
    fun behindTheLockItRestartsAndLocalStateStaysLocked() {
        shell.edit().putBoolean(LocalLock.KEY, true).commit()
        assertNotNull(restart(activity()))
        assertEquals("locked", state().getString("error"))
    }

    @Test
    fun refusedToAnAccountPageAFrameAndAnotherAddress() {
        ShadowProcess.clearKilledProcesses()
        val account = activity(local = false)
        MainActivity::class.java.getDeclaredField("host").apply { isAccessible = true }.set(account, "acct.example.org")
        assertEquals("unsupported: app.restart", bridge(account, "app.restart", origin = "https://acct.example.org/")!!.getString("error"))
        assertEquals("forbidden", bridge(activity(), "app.restart", main = false)!!.getString("error"))
        assertEquals("forbidden", bridge(activity(), "app.restart", origin = "https://acct.example.org/")!!.getString("error"))
        assertFalse("nothing ended", ShadowProcess.wasKilled(Process.myPid()))
        assertFalse("nothing owed", LocalState.owed(c))
    }

    /** Accepted: whatever fails after that, no answer and no exception (it would keep a process without a page). */
    @Test
    fun nothingThatFailsAfterwardsAnswersOrStopsTheEnd() {
        val noStart = object : Activity() {
            override fun startActivity(intent: Intent?): Unit = throw SecurityException("no")
        }
        val broken = object : SharedPreferences by shell {
            override fun edit(): SharedPreferences.Editor = throw OutOfMemoryError("x")
        }
        ShadowProcess.clearKilledProcesses()
        AppRestart.run(noStart, false, false, false, true, broken, broken, { throw IllegalStateException("x") }) { throw IllegalStateException("x") }
        assertTrue(ShadowProcess.wasKilled(Process.myPid()))
    }

    @Test
    fun theMessageIsOwedUntilShownAndNotByATryOfThePerson() {
        restart(args = fresh)
        assertFalse(state().getJSONObject("result").getBoolean("note"))
        restart()
        LocalState.set(c, LocalState.HAS_DATA)
        restart(args = fresh)
        assertTrue("fresh leaves it", state().getJSONObject("result").getBoolean("note"))
        assertTrue("only a true clears it", state(args = JSONObject().put("noted", "true")).getJSONObject("result").getBoolean("note"))
        assertTrue("a none the page sets leaves it", state(args = JSONObject().put("set", "none")).getJSONObject("result").getBoolean("note"))
        assertFalse(state(args = JSONObject().put("noted", true)).getJSONObject("result").getBoolean("note"))
        assertFalse(File(dir, "${LocalState.FILE}.xml").readText().contains("name=\"note\" value=\"true\""))
    }

    @Test
    fun aFullPhoneStillRestartsAndRefusesToForgetAnOwedMessage() {
        restart()
        fun full(block: () -> Unit) { // a file where the prefs directory should be: every write fails (LocalStateTest)
            dir.deleteRecursively()
            assertTrue(dir.createNewFile())
            try { block() } finally { assertTrue(dir.delete()) }
        }
        full {
            assertEquals("write failed", state(args = JSONObject().put("noted", true)).getString("error"))
            assertTrue(LocalState.owed(c))
        }
        assertTrue(LocalState.shown(c))
        full {
            val sent = restart()!!
            assertEquals(1, start(sent))
            assertFalse("nothing left behind in memory", LocalState.owed(c))
            // The launch brings the message the disk refused, also through the person's own try.
            nextProcess(sent)
            assertTrue(state().getJSONObject("result").getBoolean("note"))
            nextProcess(restart(args = fresh)!!)
            assertTrue(state().getJSONObject("result").getBoolean("note"))
            assertFalse("not on the disk: no write", state(args = JSONObject().put("noted", true)).getJSONObject("result").getBoolean("note"))
            nextProcess(restart(args = fresh)!!)
            assertFalse("shown: not carried on", state().getJSONObject("result").getBoolean("note"))
            nextProcess(sent, rebuilt = true)
            assertFalse("the number's rule holds for it too", state().getJSONObject("result").getBoolean("note"))
        }
        val log = c.getSharedPreferences("diag", Context.MODE_PRIVATE).getString("log", "")!!
        assertTrue(log, log.contains("shell restart message not stored") && log.contains("shell restart n=1"))
    }

    /** What apply() left waiting is on the disk when the process ends. */
    @Test
    fun theSettingsAreOnTheDiskBeforeTheEnd() {
        shell.edit().putBoolean(LocalLock.KEY, true).apply()
        restart()
        assertTrue(File(dir, "shell.xml").readText().contains(LocalLock.KEY))
        assertTrue(File(dir, "diag.xml").readText().contains("shell restart n=1"))
    }

    @Test
    fun quietCountsButOwesNothingNew() {
        val quiet = JSONObject().put("quiet", true)
        nextProcess(restart(args = quiet)!!)
        assertEquals(1, AppRestart.count)
        assertFalse(LocalState.owed(c))
        restart(activity(resumed = false), quiet)
        nextProcess(Intent())
        assertFalse("ended only", LocalState.owed(c))
        nextProcess(restart()!!)
        nextProcess(restart(args = quiet)!!)
        assertEquals(2, AppRestart.count)
        assertTrue("an owed one stays", LocalState.owed(c))
        nextProcess(restart(args = quiet)!!)
        assertEquals(3, AppRestart.count)
        assertNull("no way round the limit", restart(args = quiet))
    }

    @Test
    fun fullComesBackWithTheMessageAndEndsWithIt() {
        fun full(args: JSONObject? = null) = state(args = args).getJSONObject("result").getBoolean("full")
        assertFalse(full())
        nextProcess(restart()!!)
        assertFalse("not said", full())
        nextProcess(restart(args = JSONObject().put("full", "true"))!!)
        assertFalse("only a true counts", full())
        nextProcess(restart(args = JSONObject().put("full", true))!!)
        assertTrue(full())
        nextProcess(restart(args = fresh)!!)
        assertTrue("the message is still owed", full())
        assertFalse("shown", full(JSONObject().put("noted", true)))
        nextProcess(restart(args = fresh)!!)
        assertFalse(full())
        // full belongs to the message its own restart sets: quiet and fresh set none, and an older one keeps what it said.
        AppRestart.carried = 0
        nextProcess(restart()!!)
        for (other in listOf("fresh", "quiet")) {
            nextProcess(restart(args = JSONObject().put(other, true).put("full", true))!!)
            assertTrue(LocalState.owed(c))
            assertFalse("$other adds nothing to an older message", full())
        }
        AppRestart.carried = 0
        nextProcess(restart(args = JSONObject().put("full", true))!!)
        for (other in listOf("fresh", "quiet")) {
            nextProcess(restart(args = JSONObject().put(other, true))!!)
            assertTrue("$other takes nothing from it", full())
        }
        // One owed message with full is enough, also when an ordinary one came first.
        assertTrue(LocalState.shown(c))
        aNewProcess()
        nextProcess(restart()!!)
        assertFalse(full())
        nextProcess(restart(args = JSONObject().put("full", true))!!)
        assertTrue("ordinary, then full", full())
        nextProcess(restart(args = JSONObject().put("quiet", true))!!)
        assertTrue("and a later quiet one", full())
        restart(activity(resumed = false), JSONObject().put("full", true))
        nextProcess(Intent())
        assertTrue(LocalState.owed(c))
        assertFalse("only ended: the launch did not bring it", full())
    }

    /** The alarm that went off while the old process ended is gone; the next start sets it again, page or not. */
    @Test
    fun afterARestartTheReminderAlarmIsSetAgain() {
        shadowOf(c.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val alarms = c.getSystemService(AlarmManager::class.java)
        val at = System.currentTimeMillis() / 1000 + 3600
        fun next(start: () -> Unit): Long? {
            Notifications.schedule(c, LocalOrigin.HOST, JSONArray().put(JSONObject().put("fireAtUnix", at).put("body", "b")))
            shadowOf(alarms).scheduledAlarms.toList().forEach { a -> a.operation?.let { alarms.cancel(it) } }
            start()
            return shadowOf(alarms).peekNextScheduledAlarm()?.triggerAtTime
        }
        val sent = restart()!!
        assertEquals("started again", at * 1000, next { nextProcess(sent) })
        assertEquals("only ended, opened by hand", at * 1000, next { nextProcess(Intent()) })
        LocalState.shown(c)
        assertNull("no restart before", next { nextProcess(Intent()) })
        Notifications.clear(c)
    }

    /** Rows as an earlier process left them on the disk, and what rings after a restart. The phone has run for two hours. */
    private fun afterRestart(sent: Intent, posted: Long, vararg rows: Pair<String, Long>, exact: Boolean = true, more: () -> Unit = {}): List<String> {
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(exact)
        val alarms = c.getSystemService(AlarmManager::class.java)
        val now = System.currentTimeMillis() / 1000
        nm.cancelAll()
        val list = (rows.toList() + ("later" to now + 600)).map { (tag, at) -> JSONObject().put("fireAtUnix", at).put("body", "b").put("tag", "s:$tag") }
        c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
            .edit().clear().putString("host", LocalOrigin.HOST).putString("rows", JSONArray(list).toString()).putLong("postedThrough", posted).commit()
        nextProcess(sent)
        more()
        // The alarm goes off only for what is due.
        while (shadowOf(alarms).peekNextScheduledAlarm()!!.triggerAtTime / 1000 < now + 600) Notifications.Fire().onReceive(c, Intent())
        return nm.activeNotifications.map { it.tag }.also { Notifications.clear(c) }
    }

    /** The disk of a full phone may still hold a row that rang and was taken; one that fell into the restart must come. */
    @Test
    fun afterARestartNothingRingsASecondTime() {
        val sent = restart()!!
        ShadowSystemClock.advanceBy(Duration.ofHours(2))
        val now = System.currentTimeMillis() / 1000
        assertEquals("a stale row, also by a later arm", emptyList<String>(), afterRestart(sent, 0, "old" to now - 300) { Notifications.arm(c) })
        assertEquals("one that fell into the restart", listOf("s:new"), afterRestart(sent, 0, "old" to now - 300, "new" to now - 10))
        assertEquals("the old process knew that it rang", emptyList<String>(),
            afterRestart(Intent(sent).putExtra("wgRestartRang", now - 5), 0, "new" to now - 10))
        var next = 0L
        afterRestart(Intent(sent).putExtra("wgRestartRang", Long.MAX_VALUE), 0) {
            next = shadowOf(c.getSystemService(AlarmManager::class.java)).peekNextScheduledAlarm()!!.triggerAtTime / 1000
        }
        assertTrue("a forged mark silences nothing to come: ${next - now} s", next - now in 600..660) // the clock runs on
    }

    /** The phone was off when it was due, switched on 5 minutes ago; the app restarts before or after the boot receiver ran. */
    @Test
    fun aReminderMissedWhileThePhoneWasOffStillRingsOnce() {
        val sent = restart(args = JSONObject().put("quiet", true))!!
        ShadowSystemClock.advanceBy(Duration.ofMinutes(5))
        val now = System.currentTimeMillis() / 1000
        val missed = "missed" to now - 1200
        assertEquals("opened before the boot receiver ran", listOf("s:missed"), afterRestart(sent, 0, missed))
        assertEquals("the receiver comes later: nothing new to post", listOf("s:missed"), afterRestart(sent, 0, missed) { Notifications.arm(c) })
        assertEquals("due while the phone started", listOf("s:starting"), afterRestart(sent, 0, "starting" to now - 200))
        assertEquals("due since, so it rang", emptyList<String>(), afterRestart(sent, 0, "since" to now - 100))
        assertEquals("over an hour late, as after every boot", emptyList<String>(), afterRestart(sent, 0, "stale" to now - 3700))
        // It rang after the boot and the disk refused the mark: the old process carries it in the launch.
        assertEquals("the mark not stored", emptyList<String>(), afterRestart(Intent(sent).putExtra("wgRestartRang", missed.second), 0, missed))
        assertEquals("the mark stored", emptyList<String>(), afterRestart(sent, missed.second, missed))
    }

    /** Without the grant the alarm of a due row may still be to come; the old process's mark tells which rang. */
    @Test
    fun withoutExactAlarmsAReminderThatIsLateStillRings() {
        val sent = restart()!!
        ShadowSystemClock.advanceBy(Duration.ofHours(2))
        val now = System.currentTimeMillis() / 1000
        val rang = Intent(sent).putExtra("wgRestartRang", now - 300)
        assertEquals(listOf("s:late"), afterRestart(rang, 0, "rang" to now - 300, "late" to now - 200, exact = false))
        assertEquals("with the grant it was on time", emptyList<String>(), afterRestart(rang, 0, "rang" to now - 300, "late" to now - 200))
        assertEquals("opened by hand: no mark to tell", emptyList<String>(), afterRestart(Intent().putExtra("wgRestarts", -1), 0, "rang" to now - 300, exact = false))
    }

    /** Ended without a start: an alarm lost in that moment is set again, and what the disk refused earlier is written. */
    @Test
    fun theEndKeepsTheReminders() {
        shadowOf(c.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val alarms = c.getSystemService(AlarmManager::class.java)
        val at = System.currentTimeMillis() / 1000 + 3600
        val stored = File(c.createDeviceProtectedStorageContext().dataDir, "shared_prefs") // a folder of its own
        stored.deleteRecursively()
        stored.parentFile!!.mkdirs()
        assertTrue(stored.createNewFile()) // every write fails
        Notifications.schedule(c, LocalOrigin.HOST, JSONArray().put(JSONObject().put("fireAtUnix", at).put("body", "b")))
        assertTrue(stored.delete())
        shadowOf(alarms).scheduledAlarms.toList().forEach { a -> a.operation?.let { alarms.cancel(it) } }
        assertNull(restart(activity(resumed = false)))
        assertEquals(at * 1000, shadowOf(alarms).peekNextScheduledAlarm()?.triggerAtTime)
        assertTrue(File(stored, "reminders.xml").readText().contains("$at"))
        Notifications.clear(c)
    }

    /** What the launch carries is the old process's own knowledge, also where a write failed. */
    @Test
    fun theLaunchCarriesTheLastPostedReminder() {
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        prefs.edit().putLong("postedThrough", 1234).apply()
        assertEquals(1234, restart()!!.getLongExtra("wgRestartRang", 0))
        Notifications.clear(c)
    }

    /** "Start new" opens without a message about records that are gone. */
    @Test
    fun aResetForgetsTheMessageAlsoOneOnlyTheLaunchHolds() {
        nextProcess(restart(args = JSONObject().put("full", true))!!)
        assertTrue(LocalState.owed(c))
        assertTrue(bridge(activity(), "local.reset")!!.getBoolean("result"))
        assertFalse(LocalState.owed(c))
        val after = state().getJSONObject("result")
        assertFalse(after.getBoolean("note") || after.getBoolean("full"))
    }

    /** The end of a repaired log, kept beside it (bd med-4kmt.24). */
    private val end = File(c.noBackupFilesDir, "wg-aside-1.end")
    private fun setAside() = File(c.noBackupFilesDir, "wg-aside-1.leveldb").apply { mkdirs(); File(this, "000007.log").writeText("x"); end.writeText("x") }

    /** bd med-4kmt.22: only Start new after a loss keeps the damaged database, and only by saying so. */
    @Test
    fun aResetDeletesADatabaseSetAsideUnlessToldToKeepIt() {
        val f = setAside()
        assertTrue(bridge(activity(), "local.reset", JSONObject().put("keep", true))!!.getBoolean("result"))
        assertTrue(File(f, "000007.log").exists() && end.exists())
        for (args in listOf(null, JSONObject(), JSONObject().put("dropAttest", true), JSONObject().put("keep", "true"), JSONObject().put("keep", 1), JSONObject().put("keep", false))) {
            setAside()
            assertTrue(bridge(activity(), "local.reset", args)!!.getBoolean("result"))
            assertFalse("$args", f.exists() || end.exists())
        }
    }

    /** bd med-78aw: the same for a restored SQLite folder the WebView (113) can't open; one that can't be deleted is no erase. */
    @Test
    fun aResetDeletesAnUnreadSqliteFolderUnlessToldToKeepItAndSaysWhenItCanNot() {
        ShadowWebView.setCurrentWebViewPackage(PackageInfo().apply { packageName = "w"; versionName = "113.0.5672.136" })
        val sqlite = File(c.dataDir, LogCut.SQLITE_DIR).apply { mkdirs() }
        val db = File(sqlite, "A".repeat(52)).apply { writeText("s") }
        try {
            assertTrue(bridge(activity(), "local.reset", JSONObject().put("keep", true))!!.getBoolean("result"))
            assertTrue("Start new keeps it", db.exists())
            assertTrue(sqlite.setWritable(false))
            assertEquals("write failed", bridge(activity(), "local.reset")!!.getString("error"))
            assertTrue(db.exists())
            sqlite.setWritable(true)
            assertTrue(bridge(activity(), "local.reset")!!.getBoolean("result"))
            assertFalse(sqlite.exists())
        } finally {
            sqlite.setWritable(true)
            sqlite.deleteRecursively()
            ShadowWebView.setCurrentWebViewPackage(null)
        }
    }

    /** The attest key goes with the first try, also when its answer is an error; the trial pass stays (bd med-egb3). */
    @Test
    fun aResetThatFailsHasDroppedTheKeyAndTheNextOneEnds() {
        val f = setAside()
        val trial = c.getSharedPreferences(Attest.PREFS, Context.MODE_PRIVATE)
        trial.edit().putString("alias", "k").putString("attested", "k").putString("pass", "p").commit()
        assertTrue(f.setWritable(false))
        try {
            assertEquals("write failed", bridge(activity(), "local.reset", JSONObject().put("dropAttest", true))!!.getString("error"))
        } finally {
            f.setWritable(true)
        }
        assertTrue(f.exists())
        assertEquals(setOf("pass"), trial.all.keys)
        assertEquals("the state was stored", LocalState.NONE, LocalState.get(c))
        assertTrue(bridge(activity(), "local.reset")!!.getBoolean("result"))
        assertFalse(f.exists())
    }

    /** "Join and erase", from the joined account (local.leave {erase} only remembers it for that host). */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun joinAndEraseDeletesADatabaseSetAside() {
        val f = setAside()
        val a = activity(local = false)
        MainActivity::class.java.getDeclaredField("host").apply { isAccessible = true }.set(a, "a.example.com")
        assertTrue(bridge(a, "local.erase", JSONObject().put("enrolled", true), "https://a.example.com/")!!.getBoolean("result"))
        assertTrue("not due", f.exists())
        shell.edit().putString(Invite.ERASE_HOST_KEY, "a.example.com").putLong(Invite.ERASE_AT_KEY, System.currentTimeMillis()).commit()
        assertNull("answers after the wipe", bridge(a, "local.erase", JSONObject().put("enrolled", true), "https://a.example.com/"))
        LocalStateTest.WipeView.wiped(c)
        assertFalse(f.exists() || end.exists())
        assertNull("spent", shell.getString(Invite.ERASE_HOST_KEY, null))
    }

    private val account = "a.example.com"
    private val minute = 60_000L
    private val stamp get() = shell.getLong(Invite.ERASE_AT_KEY, 0)
    private fun joined() = activity(local = false).also { MainActivity::class.java.getDeclaredField("host").apply { isAccessible = true }.set(it, account) }
    private fun arm(ago: Long, host: String = account) =
        (System.currentTimeMillis() - ago).also { shell.edit().putString(Invite.ERASE_HOST_KEY, host).putLong(Invite.ERASE_AT_KEY, it).commit() }
    private fun send(a: MainActivity, op: String, args: JSONObject, replies: MutableList<JSONObject> = mutableListOf()) = replies.also {
        MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
            .invoke(a, JSONObject().put("op", op).put("id", 1).put("args", args).toString(), Uri.parse("https://$account/"), true, { s: String -> replies += JSONObject(s); Unit })
        if (op == "local.erase") afterTheLog()
    }
    private fun erase(a: MainActivity) = send(a, "local.erase", JSONObject().put("enrolled", true))
    /** A whole try: the wipe page ends with [title]; the one answer, "true" or the error. */
    private fun tryErase(a: MainActivity, title: String): String {
        val replies = erase(a)
        assertEquals("answers after the wipe", 0, replies.size)
        LocalStateTest.WipeView.wiped(c, title)
        return replies.single().let { it.optString("error").ifEmpty { it.get("result").toString() } }
    }

    /** bd med-4kmt.25 E1: the 10 minutes count from the last failed try. */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun aFailedJoinEraseCanBeTriedAgainForTenMoreMinutes() {
        val a = joined()
        val old = arm(9 * minute)
        assertEquals("erase failed", tryErase(a, "wg-wipe-failed"))
        assertTrue("counted from the failure", stamp - old >= 9 * minute)
        shell.edit().putLong(Invite.ERASE_AT_KEY, stamp - 2 * minute).commit() // 11 minutes after the leave, 2 after the failure
        assertEquals("true", tryErase(a, "wg-wiped"))
        assertFalse("spent", shell.contains(Invite.ERASE_HOST_KEY) || shell.contains(Invite.ERASE_AT_KEY))
    }

    /** bd med-4kmt.25 E2: asked for and not done is never answered as done. */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun anExpiredJoinEraseWipesNothingAndSaysSoEachTime() {
        val a = joined()
        val f = setAside()
        LocalState.set(c, LocalState.HAS_DATA)
        for (ago in listOf(11 * minute, -5 * minute)) { // too late; the clock set back before the leave
            val at = arm(ago)
            for (i in 1..2) {
                assertEquals("erase expired", erase(a).single().getString("error"))
                assertFalse(LocalWipe.gate.busy)
                assertEquals("kept, its time unchanged", account to at, shell.getString(Invite.ERASE_HOST_KEY, null) to stamp)
            }
        }
        assertTrue(f.exists())
        assertEquals(LocalState.HAS_DATA, LocalState.get(c))
        arm(0, "b.example.com") // E3: another account's
        assertTrue(erase(a).single().getBoolean("result"))
        assertFalse(shell.contains(Invite.ERASE_HOST_KEY))
        assertTrue(f.exists())
    }

    /** The time runs out while the wipe runs: a failure revives nothing, a success still cleans up. */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun aJoinEraseThatOutlivesItsTime() {
        val a = joined()
        for ((title, answer) in listOf("wg-wipe-failed" to "erase failed", "wg-wiped" to "true")) {
            shell.edit().putString("leaveHost", "old.example.com").commit()
            val at = arm(Invite.ERASE_TTL_MS - 3000)
            val replies = erase(a)
            assertEquals("the wipe runs", 0, replies.size)
            Thread.sleep(3200)
            LocalStateTest.WipeView.wiped(c, title)
            assertEquals(answer, replies.single().let { it.optString("error").ifEmpty { it.get("result").toString() } })
            if (answer == "true") assertFalse(shell.contains(Invite.ERASE_HOST_KEY) || shell.contains("leaveHost"))
            else assertEquals(account to at, shell.getString(Invite.ERASE_HOST_KEY, null) to stamp)
        }
    }

    /** Try again while the first wipe still runs: refused, and the first one's end still counts as its own. */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun aSecondTryDuringTheWipeChangesNothing() {
        val a = joined()
        val at = arm(minute)
        val first = erase(a)
        assertEquals("erase failed", erase(a).single().getString("error"))
        assertEquals("no new time", at, stamp)
        LocalStateTest.WipeView.wiped(c)
        assertTrue(first.single().getBoolean("result"))
        assertFalse("spent", shell.contains(Invite.ERASE_HOST_KEY))
    }

    /** The cleanup deletes a leave stash from before the join, not one this account's page wrote for the next local records. */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun aJoinEraseKeepsALeaveStashWrittenSinceTheJoin() {
        val file = File(c.noBackupFilesDir, "leave/vault.json")
        val flag = MainActivity::class.java.getDeclaredField("leaveStashed").apply { isAccessible = true }
        flag.setBoolean(null, false)
        try {
            val a = joined()
            file.parentFile!!.mkdirs()
            file.writeText("{}")
            arm(minute)
            assertEquals("true", tryErase(a, "wg-wiped"))
            assertFalse("from before the join", file.exists())
            assertTrue(send(a, "leave.stash", JSONObject().put("vault", "{}")).single().getBoolean("result"))
            arm(minute)
            assertEquals("true", tryErase(joined(), "wg-wiped")) // another activity of this process
            assertTrue("this account's", file.exists())
        } finally {
            flag.setBoolean(null, false)
            file.delete()
        }
    }

    /** The account without the flag on the disk would answer "nothing was asked for", as done. */
    @Test
    fun aFullPhoneStoresTheAccountAndItsJoinEraseTogetherOrNeither() {
        val h = "sub.${BuildConfig.BASE_DOMAIN}"
        val leave = JSONObject().put("op", "local.leave").put("id", 1)
            .put("args", JSONObject().put("url", "https://$h/claim#QaSlot.QaTk").put("erase", true)).toString()
        val flag = MainActivity::class.java.getDeclaredField("leaveStashed").apply { isAccessible = true }
        for (spare in listOf(true, false)) {
            shell.edit().clear().putString("qa", "x").commit()
            FullDisk.save(c, shell, shell.edit()) // makes the spare
            flag.setBoolean(null, true)
            val a = activity(local = true)
            val replies = mutableListOf<String>()
            val phone = FullPhone(File(dir, "shell.xml"), spare)
            try {
                // Throws where it shows the page: this activity has no views. All settings are written by then.
                runCatching {
                    MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
                        .invoke(a, leave, Uri.parse(LocalOrigin.HOME), true, { s: String -> replies += s; Unit })
                }
                assertTrue(JSONObject(replies.single()).getBoolean("result"))
                assertEquals("remembered in this process", h, shell.getString(Invite.ERASE_HOST_KEY, null))
                assertFalse("an older leave stash is not this account's", flag.getBoolean(null))
            } finally {
                phone.end()
                flag.setBoolean(null, false)
            }
            val want = if (spare) h else null
            assertEquals("the account, spare=$spare", want, shell.getString("accountHost", null))
            assertEquals("its erase, spare=$spare", want, shell.getString(Invite.ERASE_HOST_KEY, null))
        }
    }

    /** bd med-vy29: the page's list, never a wider one in this process, and on the disk with the spare's room. */
    @Test
    fun theHostsOfAnOwnAiReachAFullPhonesDisk() {
        fun changed(vararg hosts: String, saved: Boolean = true): Boolean {
            val r = bridge(activity(), "setEgressHosts", JSONObject().put("hosts", JSONArray(hosts.toList())))!!.getJSONObject("result")
            assertEquals("the page is told whether it is on the disk", saved, r.opt("saved"))
            return r.getBoolean("changed")
        }
        fun written() = ReflectionHelpers.callStaticMethod<Unit>(Class.forName("android.app.QueuedWork"), "waitToFinish")
        fun full(spare: Boolean, body: () -> Unit) {
            written()
            FullDisk.save(c, shell, shell.edit()) // makes the spare
            val phone = FullPhone(File(dir, "shell.xml"), spare)
            try { body(); written() } finally { phone.end() }
        }
        val key = LocalOrigin.HOSTS_KEY
        assertTrue(changed("a.test", "b.test"))
        assertFalse("nothing new", changed("a.test", "b.test"))
        full(false) {} // a new process
        assertEquals("a normal write, its form unchanged", "a.test b.test", shell.getString(key, null))
        full(false) {
            assertTrue("the page loads again with the new list", changed("a.test", saved = false))
            assertEquals("a.test", shell.getString(key, null))
            assertFalse("once", changed("a.test", saved = false))
        }
        assertEquals("refused: the old list until the page sends its own", "a.test b.test", shell.getString(key, null))
        for (hosts in listOf(arrayOf("a.test"), arrayOf("a.test", "c.test"))) {
            full(true) { assertTrue(changed(*hosts)) }
            assertEquals(hosts.joinToString(" "), shell.getString(key, null))
        }
    }

    /** bd med-vy29: an invite link or a host left on the disk is no finished erase; the page then says so. */
    @Test
    fun aResetOnAFullPhoneIsDoneOnlyWhenTheSettingsAreGone() {
        val left = listOf(LocalOrigin.HOSTS_KEY, Invite.URL_KEY, Invite.AT_KEY, "leaveHost")
        for (spare in listOf(true, false)) {
            LocalState.set(c, LocalState.NONE) // its own file
            shell.edit().putString(LocalOrigin.HOSTS_KEY, "a.test").putString(Invite.URL_KEY, "https://me.example.org/#claim=x")
                .putLong(Invite.AT_KEY, 1).putString("leaveHost", "old.example.com").commit()
            FullDisk.save(c, shell, shell.edit()) // makes the spare
            val phone = FullPhone(File(dir, "shell.xml"), spare)
            try {
                val r = bridge(activity(), "local.reset")!!
                assertEquals("spare=$spare", if (spare) "" else "write failed", r.optString("error"))
            } finally {
                phone.end()
            }
            if (!spare) assertTrue("with room again", bridge(activity(), "local.reset")!!.getBoolean("result"))
            assertEquals("spare=$spare", emptyList<String>(), left.filter { shell.contains(it) })
        }
    }

    /** A full phone: the new time reaches the disk with the spare's room; refused, the next process has the older one, never none. */
    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun aFailedJoinEraseOnAFullPhoneIsNeverForgotten() {
        for (spare in listOf(true, false)) {
            LocalState.set(c, LocalState.NONE) // else the wipe itself needs room
            val old = arm(9 * minute)
            FullDisk.save(c, shell, shell.edit()) // makes the spare
            val phone = FullPhone(File(dir, "shell.xml"), spare)
            try {
                assertEquals("erase failed", tryErase(joined(), "wg-wipe-failed"))
            } finally {
                phone.end()
            }
            assertEquals(account, shell.getString(Invite.ERASE_HOST_KEY, null))
            if (spare) assertTrue("the new time", stamp - old >= 9 * minute) else assertEquals("the older time", old, stamp)
        }
    }

    /** The disk refused the message, so only the launch brought it: stored as soon as there is room. */
    @Test
    fun aCarriedMessageIsStoredAtTheNextChance() {
        val sent = restart()!!
        for ((name, chance) in listOf<Pair<String, () -> Unit>>(
            "the next start" to {},
            "onStop" to { AppRestart.keepNote(c) },
            "a quiet restart" to { restart(args = JSONObject().put("quiet", true)) },
            "Try again" to { restart(args = fresh) },
        )) {
            c.getSharedPreferences(LocalState.FILE, Context.MODE_PRIVATE).edit().clear().commit()
            nextProcess(sent)
            if (name != "the next start") c.getSharedPreferences(LocalState.FILE, Context.MODE_PRIVATE).edit().clear().commit()
            chance()
            nextProcess(Intent()) // Android ended the app, opened by hand
            assertTrue(name, LocalState.owed(c))
        }
    }

    @Test
    @Config(shadows = [LocalStateTest.WipeView::class])
    fun aWipeForgetsTheMessageAndAQueuedPressOutlivesTheRestart() {
        val at = System.currentTimeMillis() / 1000
        val row = JSONObject().put("fireAtUnix", at + 600).put("body", "b").put("tag", "s:$at").put("actions", JSONArray(listOf("take", "snooze"))).put("slotUnix", at).put("medIds", JSONArray(listOf("m1")))
        Notifications.schedule(c, LocalOrigin.HOST, JSONArray().put(row))
        assertTrue(Notifications.press(c, LocalOrigin.HOST, "take", row, at))
        val queued = Notifications.actions(c, LocalOrigin.HOST).toString()
        assertEquals(1, JSONArray(queued).length())
        restart()
        assertEquals(queued, Notifications.actions(c, LocalOrigin.HOST).toString())
        var done = false
        LocalWipe.run(c) { done = it }
        LocalStateTest.WipeView.wiped(c)
        assertTrue(done)
        assertFalse(LocalState.owed(c))
    }
}
