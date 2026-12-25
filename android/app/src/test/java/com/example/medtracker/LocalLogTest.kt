package com.example.medtracker

import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import android.net.Uri
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch

/** bd med-4kmt.14.1: the six ops through MainActivity.onBridge, the lock, the release gate, every deletion. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class LocalLogTest {
    private val c: Context = RuntimeEnvironment.getApplication()
    private val root = File(c.noBackupFilesDir, "log")
    private val dir = File(root, LocalOrigin.HOST)
    private val gen = JSONObject().put("gen", GEN)

    @Before
    fun fresh() {
        LocalLog.worker.submit(Runnable { LocalLog.told.clear() }).get()
    }

    @After
    fun gateOn() {
        LocalLog.on = true
        LocalLog.sync = LogFile.SYNC
    }

    private fun drain() {
        LocalLog.worker.submit(Runnable {}).get()
        shadowOf(Looper.getMainLooper()).idle()
    }

    // The activity is not created (no WebView here): the gates read only its prefs and fields.
    private fun activity(locked: Boolean = false, local: Boolean = true): MainActivity {
        lock(locked)
        val a = Robolectric.buildActivity(MainActivity::class.java).get()
        field(a, "local", local)
        if (!local) field(a, "host", ACCOUNT)
        return a
    }
    private fun lock(on: Boolean) = c.getSharedPreferences("shell", Context.MODE_PRIVATE).edit().putBoolean(LocalLock.KEY, on).commit()
    private fun field(a: MainActivity, name: String, v: Any) =
        MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.set(a, v)
    private fun send(a: MainActivity, op: String, args: JSONObject?, out: MutableList<JSONObject>, origin: String = LocalOrigin.HOME) {
        val reply = { s: String -> out += JSONObject(s); Unit }
        MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
            .invoke(a, JSONObject().put("op", op).put("id", op).put("args", args).toString(), Uri.parse(origin), true, reply)
    }
    private fun ask(op: String, args: JSONObject? = null, a: MainActivity = activity(), origin: String = LocalOrigin.HOME): JSONObject {
        val out = mutableListOf<JSONObject>()
        send(a, op, args, out, origin)
        drain()
        return out.single()
    }
    private fun ok(op: String, args: JSONObject? = null) = ask(op, args).let { it.optJSONObject("result") ?: throw AssertionError("$op: $it") }
    private fun error(op: String, args: JSONObject? = null, a: MainActivity = activity()) = ask(op, args, a).getString("error")
    private fun row(id: String, ts: Any = 1, body: Any = "body of $id") =
        JSONObject().put("id", id).put("type", "secret-type").put("ts", ts).put("del", false).put("body", body)
    private fun rows(vararg r: Any?, g: String = GEN) = JSONObject().put("gen", g).put("rows", JSONArray(r.toList()))
    private fun start() {
        ok("log.begin", gen)
        ok("log.append", rows(row("a")))
        ok("log.complete", gen)
    }
    private fun bodies() = ok("log.read").getJSONArray("rows").let { a -> List(a.length()) { a.getString(it) } }

    @Test
    fun theSixOps() {
        assertEquals("""{"gen":null,"complete":false,"entries":0,"chars":0,"max":5000000,"maxAppend":${LogFile.MAX_APPEND},"damaged":false,"kept":0}""", ok("log.info").toString())
        assertEquals("no log", error("log.read"))
        assertEquals("wrong generation", error("log.append", rows(row("a"))))
        assertEquals("wrong generation", error("log.complete", gen))
        assertEquals("{}", ok("log.erase").toString())
        assertFalse(root.exists())

        assertEquals("{}", ok("log.begin", gen).toString())
        assertEquals(listOf(LocalOrigin.HOST), root.list()!!.toList())
        assertEquals("""{"done":2}""", ok("log.append", rows(row("a", 2, "a2"), row("b"))).toString())
        assertEquals("wrong generation", error("log.append", rows(row("c"), g = "another-gen")))
        assertEquals("too large", error("log.append", rows(row("c", 1, "x".repeat(LogFile.MAX_APPEND)), row("d", 1, "x"))))
        assertEquals("not complete", error("log.read"))
        assertEquals("{}", ok("log.complete", gen).toString())
        ok("log.append", rows(row("a", 1, "a1")))
        assertEquals("""{"gen":"$GEN","rows":["a2","body of b"]}""", ok("log.read").toString())
        val info = ok("log.info")
        assertEquals(GEN, info.getString("gen"))
        assertTrue(info.getBoolean("complete"))
        assertEquals(2, info.getInt("entries"))
        assertEquals(2 + 9, info.getInt("chars"))
        assertEquals("{}", ok("log.erase").toString())
        assertFalse(dir.exists())
    }

    @Test
    fun invalidRowsAppendNothing() {
        start()
        val bad = listOf(
            null, 1, "x", JSONObject(), row("x", "1"), row("x", 1, 5), row("x", 1, JSONObject()), row("x").put("id", 1),
            row("x").put("type", JSONObject.NULL), row("x").put("del", "true"), row("x").apply { remove("ts") },
            row("x").put("clean", "true"), row("x").put("clean", 1), row("x").put("clean", JSONObject.NULL),
        )
        for (b in bad) assertEquals("$b", "invalid rows", error("log.append", rows(row("good"), b)))
        for (args in listOf(gen, JSONObject().put("gen", GEN).put("rows", "x"))) assertEquals("invalid rows", error("log.append", args))
        assertEquals("wrong generation", error("log.append"))
        assertEquals(listOf("body of a"), bodies())
    }

    @Test
    fun behindTheAppLockOnlyAppendIsAnswered() {
        start()
        val a = activity(locked = true)
        for ((op, args) in ops - "log.append") {
            val r = ask(op, args, a)
            assertEquals(op, "locked", r.getString("error"))
            assertFalse(op, r.has("result"))
        }
        assertEquals("locked", error("local.reset", null, a))
        assertEquals("locked", error("log.other", null, a))
        assertEquals("""{"id":"log.append","result":{"done":1}}""", ask("log.append", rows(row("b")), a).toString())
        assertEquals("wrong generation", error("log.append", rows(row("c"), g = "another-gen"), a))
        assertEquals(listOf("body of a", "body of b"), bodies())
    }

    /** Asked while open, ready after the app locked: nothing of the log leaves. */
    @Test
    fun anAnswerReadyAfterTheLockIsWithheld() {
        start()
        val a = activity()
        val out = mutableListOf<JSONObject>()
        for (op in listOf("log.read", "log.info")) send(a, op, null, out)
        val lock = (MainActivity::class.java.getDeclaredField("lock\$delegate").apply { isAccessible = true }.get(a) as Lazy<*>).value as LocalLock
        lock.confirmed(true)
        lock.background()
        drain()
        assertEquals(listOf("locked", "locked"), out.map { it.getString("error") })
    }

    @Test
    fun anAccountPageAndAForeignOriginReachNothing() {
        start()
        val account = activity(local = false)
        for ((op, args) in ops) {
            assertEquals("unsupported: $op", ask(op, args, account, "https://$ACCOUNT/").getString("error"))
            for (a in listOf(activity(), account)) assertEquals(op, "forbidden", ask(op, args, a, "https://foreign.example.net/").getString("error"))
            assertEquals(op, "forbidden", ask(op, args, activity(), "https://$ACCOUNT/").getString("error"))
        }
        // An address or a path in the arguments changes nothing.
        ok("log.append", rows(row("b")).put("address", ACCOUNT).put("path", "../x"))
        assertEquals(listOf("body of a", "body of b"), bodies())
        assertEquals(listOf(LocalOrigin.HOST), root.list()!!.toList())
        assertEquals(listOf("active", "complete-$GEN"), dir.list()!!.map { it.substringBefore('.') }.sorted())
    }

    @Test
    fun withTheGateOffNothingExists() {
        LocalLog.on = false
        for (local in listOf(true, false)) assertEquals(emptyList<String>(), LocalOrigin.ops(local).filter { it.startsWith("log.") })
        for ((op, args) in ops) assertEquals("unsupported: $op", error(op, args))
        assertEquals("locked", error("log.append", rows(row("a")), activity(locked = true)))
        assertEquals("answered at once, as before the log", true, mutableListOf<JSONObject>().also { send(activity(), "local.reset", null, it) }.single().get("result"))
        assertFalse(root.exists())
        LocalLog.on = true
        assertEquals(ops.keys.sorted(), LocalOrigin.ops(local = true).filter { it.startsWith("log.") })
        assertEquals(emptyList<String>(), LocalOrigin.ops(local = false).filter { it.startsWith("log.") })
        // A log from a build that had the gate on still goes with an erase.
        start()
        LocalLog.on = false
        assertEquals(true, ask("local.reset").get("result"))
        assertFalse(dir.exists())
    }

    // MARK: deletion

    /** Each true when it reported success. Asked with work still queued; [drain]ed by the caller's [settle]. */
    private val erasers = mapOf<String, (settle: () -> Unit) -> Boolean>(
        "log.erase" to { settle -> bridged("log.erase", settle) },
        "local.reset" to { settle -> bridged("local.reset", settle) },
        "LocalWipe.run" to { settle ->
            var failed = false
            LocalWipe.run(c) { failed = !it }
            assertTrue(LocalWipe.gate.busy)
            settle()
            assertEquals("a failed delete ends the wipe", failed, !LocalWipe.gate.busy)
            LocalWipe.gate.end()
            !failed
        },
    )
    private fun bridged(op: String, settle: () -> Unit): Boolean {
        val out = mutableListOf<JSONObject>()
        send(activity(), op, null, out)
        settle()
        return out.single().has("result")
    }

    @Test
    fun everyEraseLeavesNoFile() {
        // Over none too: that state is not written again, the log still goes.
        for (state in listOf(LocalState.HAS_DATA, LocalState.NONE)) for ((name, erase) in erasers) {
            start()
            File(dir, "active.tmp").writeText("left by a stop")
            LocalState.set(c, state)
            assertTrue(name, erase(::drain))
            assertFalse(name, dir.exists())
            assertEquals(name, if (name == "log.erase") state else "none", LocalState.get(c))
        }
    }

    /** An erase never reads the log first: one nobody can read must still go, or fail and change nothing. */
    @Test
    fun aLogThatCannotBeReadIsErasedToo() {
        val file = File(dir, "active")
        val faults = mapOf<String, () -> Unit>(
            "damaged" to { file.writeBytes(file.readBytes().also { it[20] = (it[20] + 1).toByte() }) },
            "unreadable" to { assertTrue(file.setReadable(false)) },
            "empty" to { file.writeBytes(ByteArray(0)) },
            "nothing but noise" to { file.writeBytes(ByteArray(5000) { it.toByte() }) },
            "only a temp file" to { file.delete() },
        )
        for ((fault, make) in faults) for ((name, erase) in erasers) for (looked in listOf(false, true)) {
            val what = "$fault, $name, $looked"
            start()
            File(dir, "active.tmp").writeText("left by a stop")
            make()
            LocalLog.worker.submit(Runnable { LocalLog.forget() }).get() // as after a start
            if (looked) assertEquals(what, when (fault) { "only a temp file" -> "no log"; "unreadable" -> "read failed"; else -> "damaged" }, error("log.read"))
            LocalState.set(c, LocalState.HAS_DATA)
            val stuck = File(dir, "stuck/x").apply { mkdirs() }
            val length = file.length()
            assertFalse("$what: stuck", erase(::drain))
            assertEquals("$what: stuck", LocalState.HAS_DATA, LocalState.get(c))
            assertEquals("$what: stuck", length, file.length())
            stuck.parentFile!!.deleteRecursively()
            assertTrue(what, erase(::drain))
            assertFalse(what, dir.exists())
        }
    }

    /** S9a: what a kill finds between the steps. The log goes first; the state, and so the wipe, only after it. */
    @Test
    fun aKillRightAfterTheLogIsGoneLeavesTheStateAndTheStore() {
        start()
        LocalState.set(c, LocalState.HAS_DATA)
        var done = false
        LocalWipe.run(c) { done = true }
        assertTrue("other loads of the origin wait", LocalWipe.gate.busy)
        LocalLog.worker.submit(Runnable {}).get() // the main thread has not gone on yet
        assertFalse(dir.exists())
        assertEquals(LocalState.HAS_DATA, LocalState.get(c))
        assertFalse(done)
        drain()
        assertEquals("stored before the wipe page can have run", LocalState.NONE, LocalState.get(c))
        assertFalse(done)
        LocalWipe.gate.end()
    }

    @Test
    fun aLogThatCannotBeDeletedIsReported() {
        for ((name, erase) in erasers) {
            start()
            assertTrue(File(dir, "stuck/x").mkdirs()) // File.delete() refuses it, root or not
            LocalState.set(c, LocalState.HAS_DATA)
            assertFalse(name, erase(::drain))
            assertEquals("$name: the state is as before", LocalState.HAS_DATA, LocalState.get(c))
            assertEquals("$name: the log is as before", listOf("body of a"), bodies())
            File(dir, "stuck").deleteRecursively()
            assertTrue("$name: the next try", erase(::drain))
            assertFalse(name, dir.exists())
        }
        File(dir, "stuck/x").mkdirs()
        assertEquals("erase failed", error("log.erase"))
        assertEquals("erase failed", error("local.reset"))
    }

    /** S9b: the log's file is gone, but the disk does not confirm it: failed, nothing else changes, until a try is confirmed. */
    @Test
    fun anEraseTheDiskDoesNotConfirmFails() {
        for (on in listOf(true, false)) for ((name, erase) in erasers) {
            if (!on && name == "log.erase") continue // no such op then
            val what = "$name, gate $on"
            LocalLog.on = true
            start()
            LocalLog.on = on
            LocalState.set(c, LocalState.HAS_DATA)
            LocalLog.sync = { if (!File(dir, "active").exists()) throw IOException("EIO") else LogFile.SYNC(it) }
            repeat(2) { // the second one finds no file any more
                assertFalse(what, erase(::drain))
                assertFalse(what, File(dir, "active").exists())
                assertEquals(what, LocalState.HAS_DATA, LocalState.get(c))
            }
            var confirmed = 0
            LocalLog.sync = { LogFile.SYNC(it); confirmed++ }
            assertTrue(what, erase(::drain))
            assertTrue(what, confirmed > 0)
            assertFalse(what, dir.exists())
            assertEquals(what, if (name == "log.erase") LocalState.HAS_DATA else LocalState.NONE, LocalState.get(c))
            LocalLog.sync = LogFile.SYNC
        }
        LocalLog.on = true
        LocalLog.sync = { if (!File(dir, "active").exists()) throw IOException("EIO") else LogFile.SYNC(it) }
        for (op in listOf("log.erase", "local.reset")) assertEquals(op, "erase failed", error(op))
    }

    /** S9: the log goes first. Not deleted: nothing of the reset happens; the next try does all of it. */
    @Test
    fun aResetThatCannotDeleteTheLogResetsNothing() {
        start()
        LocalState.set(c, LocalState.LOST)
        shadowOf(c.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        Notifications.schedule(c, LocalOrigin.HOST, JSONArray().put(JSONObject().put("fireAtUnix", System.currentTimeMillis() / 1000 + 3600).put("body", "b")))
        val shell = c.getSharedPreferences("shell", Context.MODE_PRIVATE)
        shell.edit().putString(LocalOrigin.HOSTS_KEY, "ai.example.org").putString(Invite.URL_KEY, "https://me.example.org/#claim=x").putLong(Invite.AT_KEY, 1).commit()
        val trial = c.getSharedPreferences("wg_trial", Context.MODE_PRIVATE)
        trial.edit().putString("alias", "k1").commit()
        val stashes = listOf("move", "leave").map { File(c.noBackupFilesDir, it) }
        for (s in stashes) Move(s).stash("{}")
        val aside = File(c.noBackupFilesDir, "wg-aside-1.leveldb").apply { mkdirs() }
        val alarms = shadowOf(c.getSystemService(AlarmManager::class.java))
        val reminders = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        fun everything() = listOf(
            LocalState.get(c), alarms.scheduledAlarms.size, reminders.getString("rows", null), shell.getString(LocalOrigin.HOSTS_KEY, null),
            shell.getString(Invite.URL_KEY, null), trial.getString("alias", null), aside.exists(), stashes.map { Move(it).take() },
        )
        val stuck = File(dir, "stuck/x").apply { mkdirs() }
        val before = everything()
        assertEquals(1, before[1])
        val args = JSONObject().put("dropAttest", true)
        repeat(2) {
            assertEquals("erase failed", error("local.reset", args))
            assertEquals(before, everything())
        }
        stuck.parentFile!!.deleteRecursively()
        assertEquals(true, ask("local.reset", args).get("result"))
        assertFalse(dir.exists())
        assertEquals(listOf("none", 0, null, null, null, null, false), everything().dropLast(1).map { if (it == "") null else it })
        assertEquals(listOf(null, null), stashes.map { Move(it).take() })
    }

    /** The erase was asked for: what is the local store's goes, the account's stays. */
    @Test
    fun aResetOvertakenByAnAccountStillDeletesWhatWasSetAside() {
        start()
        LocalState.set(c, LocalState.HAS_DATA)
        val aside = File(c.noBackupFilesDir, "wg-aside-1.leveldb").apply { mkdirs() }
        val stash = Move(File(c.noBackupFilesDir, "move")).apply { stash("{}") }
        val out = mutableListOf<JSONObject>()
        val a = activity()
        send(a, "local.reset", null, out)
        field(a, "local", false)
        drain()
        assertEquals("the page is gone", emptyList<JSONObject>(), out)
        assertEquals(listOf(false, "none", false), listOf(dir.exists(), LocalState.get(c), aside.exists()))
        assertEquals("the new account's", "{}", stash.take())
    }

    /** Appends asked before an erase or a new generation, still waiting when it arrives, and some after it. */
    @Test
    fun aQueuedAppendNeverOutlivesAnErase() {
        for ((name, erase) in erasers) {
            start()
            val go = CountDownLatch(1)
            LocalLog.worker.execute { go.await() }
            val out = mutableListOf<JSONObject>()
            val a = activity()
            repeat(3) { send(a, "log.append", rows(row("before $it")), out) }
            assertTrue(name, erase {
                repeat(3) { send(a, "log.append", rows(row("after $it")), out) }
                go.countDown()
                drain()
            })
            assertEquals(name, 6, out.size)
            for (r in out.drop(3)) assertEquals(name, "wrong generation", r.getString("error"))
            assertFalse(name, dir.exists())
        }
    }

    @Test
    fun aQueuedAppendNeverReachesANewGeneration() {
        start()
        val go = CountDownLatch(1)
        LocalLog.worker.execute { go.await() }
        val out = mutableListOf<JSONObject>()
        val a = activity()
        send(a, "log.append", rows(row("before")), out)
        send(a, "log.begin", JSONObject().put("gen", "generation-2"), out)
        send(a, "log.append", rows(row("late")), out)
        // Two pages at once: the first one's "complete" must not complete what the second one began.
        send(a, "log.complete", gen, out)
        go.countDown()
        drain()
        for (r in out.drop(2)) assertEquals("wrong generation", r.getString("error"))
        assertFalse(ok("log.info").getBoolean("complete"))
        ok("log.complete",JSONObject().put("gen", "generation-2"))
        assertEquals(emptyList<String>(), bodies())
    }

    /** The page gives up after 15 s and sends again, while a check and rewrite hold the worker; then the shell answers both. */
    @Test
    fun whatIsSentAgainWithoutAnAnswerChangesNothing() {
        val a = activity()
        /** All sent before the first is answered; each one's error, or null. */
        fun held(vararg messages: Pair<String, JSONObject>): List<String?> {
            val go = CountDownLatch(1)
            LocalLog.worker.execute { go.await() }
            val out = mutableListOf<JSONObject>()
            for ((op, args) in messages) send(a, op, args, out)
            assertEquals("nothing is answered yet", 0, out.size)
            go.countDown()
            drain()
            return out.map { if (it.has("error")) it.getString("error") else null }
        }
        fun begin(g: String, old: String = "drop") = "log.begin" to JSONObject().put("gen", g).put("old", old)
        fun complete(g: String) = "log.complete" to JSONObject().put("gen", g)
        val wrong = "wrong generation"
        for ((old, kept) in listOf("drop" to 0, "aside" to 0, "keep" to 1)) {
            // Within one log, also with a newer save and a deletion between the two.
            start()
            val first = "log.append" to rows(row("b", 1, "b1"), row("c", 1, "c content"),row("d", 1, "d1"))
            val newer = "log.append" to rows(row("b", 2, "b2"), row("c", 2, "c deleted").put("del", true))
            assertEquals(List(6) { null }, held(first, first, newer, first, complete(GEN), complete(GEN)))
            val store = listOf("b2", "body of a", "c deleted", "d1")
            assertEquals(store, bodies().sorted())
            assertEquals(4, ok("log.info").getInt("entries"))
            LocalLog.worker.submit(Runnable { LocalLog.forget() }).get() // the next start rewrites it
            assertEquals(store, bodies().sorted())
            assertFalse(File(dir, "active").readText(Charsets.ISO_8859_1).contains("c content"))

            // A begin between the two, itself without an answer in time: the page begins once more, always with a new generation.
            fun fill(g: String) = "log.append" to rows(row("b", 2, "b2"), row("d", 1, "d1"), g = g)
            val late = "log.append" to rows(row("late", 9, "of the old log"))
            assertEquals(
                old, listOf(null, null, wrong, wrong, null, wrong, null, null, wrong, null, null),
                held(
                    late, begin("generation-2", old), late, complete(GEN), begin("generation-3"), fill("generation-2"),
                    fill("generation-3"), fill("generation-3"), complete("generation-2"), complete("generation-3"), complete("generation-3"),
                ),
            )
            assertEquals(old, listOf("b2", "d1"), bodies().sorted())
            val info = ok("log.info")
            assertEquals(old, listOf("generation-3", true, false, 2, kept), listOf("gen", "complete", "damaged", "entries", "kept").map { info.get(it) })
        }
    }

    /** bd med-4kmt.14.2: the arguments through the bridge, info's count, and the resets that keep and that don't. */
    @Test
    fun keepAndAside() {
        fun begin(old: String, g: String) = ok("log.begin", JSONObject().put("gen", g).put("old", old))
        fun info() = ok("log.info").let { listOf(it.opt("gen"), it.getBoolean("complete"), it.getBoolean("damaged"), it.get("kept")) }
        start()
        begin("keep", "generation-2")
        assertEquals(listOf("generation-2", false, false, 1), info())
        ok("log.append", rows(row("b"), g = "generation-2"))
        begin("aside", "generation-3")
        assertEquals(1, dir.list()!!.count { it.startsWith("aside-") })
        ok("log.complete", JSONObject().put("gen", "generation-3"))
        assertEquals(0, dir.list()!!.count { it.startsWith("aside-") })

        val keep = JSONObject().put("keepLog", true)
        LocalState.set(c, LocalState.LOST)
        assertEquals(true, ask("local.reset", keep).get("result"))
        assertEquals("the reset went on", LocalState.NONE, LocalState.get(c))
        assertEquals(listOf(JSONObject.NULL, false, false, 2), info())
        assertEquals("no log: nothing more is kept", true, ask("local.reset", keep).get("result"))
        assertEquals(2, info().last())

        // Not kept: nothing is reset, and the log is still the active one.
        start()
        LocalState.set(c, LocalState.LOST)
        LocalLog.sync = { throw IOException("EIO") }
        assertEquals("erase failed", error("local.reset", keep))
        LocalLog.sync = LogFile.SYNC
        assertEquals(LocalState.LOST, LocalState.get(c))
        assertEquals(listOf(GEN, true, false, 2), info())

        // An append that waited behind it finds no log.
        val go = CountDownLatch(1)
        LocalLog.worker.execute { go.await() }
        val out = mutableListOf<JSONObject>()
        val a = activity()
        send(a, "local.reset", keep, out)
        send(a, "log.append", rows(row("late")), out)
        go.countDown()
        drain()
        assertEquals("wrong generation", out.single { it.has("error") }.getString("error"))
        assertEquals(3, info().last())

        // Without a log in this build nobody is told that one was kept.
        LocalLog.on = false
        assertEquals("unsupported: keepLog", error("local.reset", keep))
        LocalLog.on = true
        for ((name, erase) in erasers) {
            start()
            begin("keep", "generation-2")
            begin("aside", "generation-3")
            assertTrue(name, erase(::drain))
            assertFalse(name, dir.exists())
        }
    }

    /** As the page sends them: Start new keeps the log and what is set aside, an erase leaves neither. */
    @Test
    fun startNewKeepsBothAndAnEraseDeletesBoth() {
        val aside = File(c.noBackupFilesDir, "wg-aside-1.leveldb").apply { mkdirs() }
        start()
        LocalState.set(c, LocalState.LOST)
        assertEquals(true, ask("local.reset", JSONObject().put("keep", true).put("keepLog", true)).get("result"))
        assertEquals(1, dir.list()!!.count { it.startsWith("keep-") })
        assertTrue(aside.exists())
        assertEquals(LocalState.NONE, LocalState.get(c))
        assertEquals(true, ask("local.reset").get("result"))
        assertFalse(dir.exists() || aside.exists())
    }

    private val startNew = JSONObject().put("keep", true).put("keepLog", true)

    /**
     * Start new stores "none" before it touches the log. When that or keeping the log fails the reset stops there: the log
     * is still active, nothing is cleared, and the next try does all. At worst "none" stays stored.
     */
    @Test
    fun aStartNewThatFailsClearsNothing() {
        val prefs = File(c.dataDir, "shared_prefs")
        val reminders = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val active = File(dir, "active")
        shadowOf(c.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val aside = File(c.noBackupFilesDir, "wg-aside-1.leveldb")
        // A file where the prefs directory should be: every write fails.
        val full = { if (prefs.isDirectory) prefs.deleteRecursively(); prefs.createNewFile(); Unit }
        val faults = listOf<Triple<String, String, () -> Unit>>(
            Triple("write failed", LocalState.LOST, full),
            Triple("erase failed", LocalState.LOST) { LocalLog.sync = { throw IOException("EIO") } },
            // The old state can't be put back either.
            Triple("erase failed", LocalState.NONE) { LocalLog.sync = { full(); throw IOException("EIO") } },
        )
        for ((what, state, fault) in faults) {
            start()
            aside.mkdirs()
            assertTrue(LocalState.owe(c))
            LocalState.set(c, LocalState.LOST)
            Notifications.schedule(c, LocalOrigin.HOST, JSONArray().put(JSONObject().put("fireAtUnix", System.currentTimeMillis() / 1000 + 3600).put("body", "b")))
            val rows = reminders.getString("rows", null)
            assertTrue(rows!!.contains("fireAt"))
            val log = active.readBytes().toList()
            val a = activity()
            val widget = { c.getSharedPreferences(TodayWidget.PREFS, Context.MODE_PRIVATE) }
            widget().edit().putString("list", "x").commit()
            fault()
            try {
                repeat(2) {
                    assertEquals(what, error("local.reset", JSONObject().put("keepLog", true), a)) // without keep: it would delete what is set aside
                    assertEquals(what, state, LocalState.get(c))
                    assertTrue(what, aside.exists() && LocalState.owed(c))
                    assertEquals(what, log, active.readBytes().toList())
                    assertEquals(what, 0, dir.list()!!.count { it.startsWith("keep-") })
                    assertEquals(what, rows, reminders.getString("rows", null))
                    assertEquals(what, "x", widget().getString("list", null))
                }
            } finally {
                LocalLog.sync = LogFile.SYNC
                if (prefs.isFile) prefs.delete()
            }
            assertEquals(what, listOf("body of a"), bodies())
            assertEquals(what, true, ask("local.reset", startNew, a).get("result"))
            assertFalse(what, widget().contains("list"))
            assertEquals(what, LocalState.NONE, LocalState.get(c))
            assertEquals(what, log, dir.listFiles()!!.single { it.name.startsWith("keep-") }.readBytes().toList())
            assertFalse(what, reminders.getString("rows", null).orEmpty().contains("fireAt"))
            assertFalse(what, LocalState.owed(c))
            assertEquals(what, true, ask("local.reset").get("result"))
        }
    }

    /** A stop after "none" and before the log is set aside: the next start still has the whole log to offer, and the reminders. */
    @Test
    fun aStartNewStoppedBeforeTheLogMovesLeavesItActive() {
        start()
        LocalState.set(c, LocalState.LOST)
        val go = CountDownLatch(1)
        LocalLog.worker.execute { go.await() }
        val out = mutableListOf<JSONObject>()
        send(activity(), "local.reset", startNew, out)
        try {
            assertEquals("not answered yet", emptyList<JSONObject>(), out)
            assertEquals(LocalState.NONE, LocalState.get(c))
            // The next process, over the files as they are now.
            val next = LogFile(dir)
            assertTrue(next.info().run { gen == GEN && complete && !damaged && entries == 1 })
            assertEquals(GEN to listOf("body of a"), next.read())
        } finally {
            go.countDown()
        }
        drain()
        assertEquals(true, out.single().get("result"))
    }

    /** Start new on the loss screen always sends keepLog (Archie 110144): over no log, one never complete, a damaged one. */
    @Test
    fun aResetThatKeepsTakesAnyLog() {
        val active = File(dir, "active")
        val kept = mutableListOf<List<Byte>>()
        fun reset(what: String) {
            if (active.exists()) kept += active.readBytes().toList()
            LocalLog.worker.submit(Runnable { LocalLog.forget() }).get() // as after a start
            LocalState.set(c, LocalState.LOST)
            assertEquals(what, true, ask("local.reset", JSONObject().put("keepLog", true)).get("result"))
            assertEquals(what, LocalState.NONE, LocalState.get(c))
            assertFalse(what, active.exists())
            val files = dir.listFiles().orEmpty().filter { it.name.startsWith("keep-") }.map { it.readBytes().toList() }
            assertEquals(what, kept.toSet(), files.toSet())
            assertEquals(what, kept.size, files.size)
            assertEquals(what, kept.size, ok("log.info").getInt("kept"))
        }
        reset("no log, none kept")
        ok("log.begin", gen)
        ok("log.append", rows(row("a")))
        reset("never complete")
        reset("no log, one kept")
        start()
        active.writeBytes(active.readBytes().also { it[20] = (it[20] + 1).toByte() })
        assertTrue(ok("log.info").getBoolean("damaged"))
        reset("damaged")
        assertEquals(2, kept.size)
        // One set aside, whose place no log took to its end, is kept too: with an active log and without one.
        for (without in listOf(false, true)) {
            start()
            kept += active.readBytes().toList()
            ok("log.begin", JSONObject().put("gen", "generation-2").put("old", "aside"))
            if (without) assertTrue(active.delete())
            reset("set aside, no active log: $without")
        }
        assertEquals(5, kept.size)
    }

    /** The content of a deleted record is gone at the next start; a rewrite that fails has its one line and no op fails. */
    @Test
    fun theLogRewritesItselfAtTheNextStart() {
        start()
        ok("log.append", rows(row("a", 2, "tombstone").put("del", true)))
        val restart = { LocalLog.worker.submit(Runnable { LocalLog.forget() }).get() }
        fun secret() = String(File(dir, "active").readBytes(), Charsets.ISO_8859_1).contains("body of a")
        File(dir, "active.tmp/x").mkdirs()
        restart()
        val lines = mutableListOf<String>()
        val answers = mutableListOf<Any?>()
        repeat(2) { LocalLog.handle(c, LocalOrigin.HOST, "log.append", { rows(row("b")) }, { lines += it }) { _, e -> answers += e } }
        drain()
        assertEquals(listOf(null, null), answers)
        assertEquals(1, lines.size)
        assertTrue(lines[0], lines[0].startsWith("shell log rewrite failed "))
        assertTrue(secret())
        File(dir, "active.tmp").deleteRecursively()
        restart()
        assertEquals(setOf("tombstone", "body of b"), bodies().toSet())
        assertFalse(secret())
        // S12: what a row with clean replaces goes too, not what one without it does.
        fun held() = String(File(dir, "active").readBytes(), Charsets.ISO_8859_1).contains("body of b")
        for (clean in listOf(false, null, true)) {
            ok("log.append", rows(row("b", 2, "edited $clean").put("clean", clean)))
            restart()
            assertEquals(setOf("tombstone", "edited $clean"), bodies().toSet())
            assertEquals("$clean", clean != true, held())
        }
    }

    /** What this shell does not know is refused, never ignored: the log stays byte for byte, nothing is reset. */
    @Test
    fun otherArgumentsAreRefused() {
        start()
        LocalState.set(c, LocalState.HAS_DATA)
        val before = File(dir, "active").readBytes().toList()
        fun begin(old: Any) = JSONObject().put("gen", "generation-2").put("old", old)
        for (old in listOf("other", "", "Drop", true, JSONObject.NULL)) assertEquals("$old", "unsupported: old", error("log.begin", begin(old)))
        for (v in listOf("true", 1, JSONObject.NULL)) {
            assertEquals("$v", "unsupported: damaged", error("log.read", JSONObject().put("damaged", v)))
            assertEquals("$v", "unsupported: keepLog", error("local.reset", JSONObject().put("keepLog", v)))
        }
        assertEquals("nothing was reset", LocalState.HAS_DATA, LocalState.get(c))
        assertEquals(before, File(dir, "active").readBytes().toList())
        assertEquals(listOf("active", "complete-$GEN"), dir.list()!!.map { it.substringBefore('.') }.sorted())

        assertEquals(1, ok("log.read", JSONObject().put("damaged", false)).getJSONArray("rows").length())
        ok("log.begin", begin("drop"))
        assertEquals("generation-2", ok("log.info").getString("gen"))
        assertEquals(true, ask("local.reset", JSONObject().put("keepLog", false)).get("result"))
        assertFalse(dir.exists())
    }

    /** An id is opaque text: as JSON text, 1 and "1" are two rows. */
    @Test
    fun anyTextIsAnId() {
        start()
        val ids = listOf("1", "\"1\"", "'1'", "", " 1", "1\u0000", "\\\"1\\\"", "{\"id\":1}", "ä\n🙂")
        ok("log.append", rows(*ids.map { row(it, 1, "first") }.toTypedArray()))
        ok("log.append", rows(*ids.map { row(it, 2, "body of $it") }.toTypedArray()))
        assertEquals(listOf("body of a") + ids.map { "body of $it" }, bodies())
        // The same id under another type is another entry.
        ok("log.append", rows(row("1", 1, "other type").put("type", "other"), row("1", 0, "older").put("type", "secret-typ").put("id", "e1")))
        assertEquals(ids.size + 3, ok("log.info").getInt("entries"))
        assertEquals(listOf("body of 1", "other type"), bodies().filter { it == "body of 1" || it == "other type" })
    }

    /** The page's own message order: the rows are not parsed on the main thread, the answers are the same. */
    @Test
    fun anAppendAsThePageSendsIt() {
        start()
        fun raw(args: String, id: Int, a: MainActivity = activity(), origin: String = LocalOrigin.HOME): String {
            val out = mutableListOf<String>()
            val reply = { s: String -> out += s; Unit }
            MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
                .invoke(a, """{"op":"log.append","args":$args,"id":$id}""", Uri.parse(origin), true, reply)
            drain()
            return out.single()
        }
        val args = rows(row("b", 1, """{"a":"b","id":7}""")).toString() // looks like a message's end
        assertEquals(12L, LocalLog.appendId("""{"op":"log.append","args":$args,"id":12}"""))
        for (other in listOf(null, "", """{"op":"log.append","args":$args}""", """{"op":"log.read","args":{},"id":3}""", """{"id":3,"op":"log.append"}"""))
            assertEquals("$other", null, LocalLog.appendId(other))
        assertEquals("""{"id":12,"result":{"done":1}}""", raw(args, 12))
        assertEquals("""{"id":13,"result":{"done":1}}""", raw(args, 13, activity(locked = true)))
        assertEquals("""{"id":14,"error":"wrong generation"}""", raw("{}", 14))
        // Parsed on the main thread, this one would be dropped there without an answer, or throw.
        assertEquals("not JSON", """{"id":15,"error":"write failed"}""", raw("{oops", 15))
        var parsedOn = Thread.currentThread()
        LocalLog.handle(c, LocalOrigin.HOST, "log.append", { parsedOn = Thread.currentThread(); null }, {}) { _, _ -> }
        drain()
        assertEquals(LocalLog.worker.submit(java.util.concurrent.Callable { Thread.currentThread() }).get(), parsedOn)
        assertEquals("""{"id":16,"error":"forbidden"}""", raw(args, 16, origin = "https://foreign.example.net/"))
        assertEquals("""{"id":17,"error":"unsupported: log.append"}""", raw(args, 17, activity(local = false), "https://$ACCOUNT/"))
        LocalLog.on = false
        assertEquals("""{"id":18,"error":"unsupported: log.append"}""", raw(args, 18))
        LocalLog.on = true
        assertEquals(listOf("body of a", """{"a":"b","id":7}"""), bodies())
    }

    /** Acceptance 3, and S8: one line per failure kind, with nothing of the content. */
    @Test
    fun aDamagedLogRefusesAppendsWithOneLine() {
        start()
        ok("log.append", rows(row("secret-b")))
        ok("log.append", rows(row("secret-c")))
        val file = File(dir, "active")
        val broken = file.readBytes()
        val at = String(broken, Charsets.ISO_8859_1).indexOf("body of secret-b")
        broken[at] = 'X'.code.toByte()
        val copy = File(c.noBackupFilesDir, "broken").apply { writeBytes(broken) }
        file.delete() // shorter than what the writer remembers: it looks again
        assertEquals("wrong generation", error("log.append", rows(row("d"))))
        copy.renameTo(file)
        val lines = mutableListOf<String>()
        val answers = mutableListOf<Any?>()
        repeat(3) {
            LocalLog.handle(c, LocalOrigin.HOST, "log.append", { rows(row("secret-d"), row("secret-e")) }, { lines += it }) { r, e -> answers += r to e }
        }
        drain()
        assertEquals(List(3) { null to "damaged" }, answers)
        assertEquals(listOf("shell log.append damaged Damaged rows 2"), lines)
        // Never "not complete" or "no log" (the page would begin a new one), and a begin that drops leaves it.
        for ((op, args) in ops - "log.erase" - "log.info") assertEquals(op, "damaged", error(op, args))
        for (g in listOf(GEN, "generation-2")) assertEquals("damaged", error("log.begin", JSONObject().put("gen", g).put("old", "drop")))
        assertEquals("""{"gen":"$GEN","complete":true,"entries":2,"chars":${9 + 16},"max":5000000,"maxAppend":500000,"damaged":true,"kept":0}""", ok("log.info").toString())
        assertEquals("""{"gen":"$GEN","rows":["body of a","body of secret-c"]}""", ok("log.read", JSONObject().put("damaged", true)).toString())
        assertEquals(broken.toList(), file.readBytes().toList())
        // The ways to start over on purpose.
        ok("log.begin", JSONObject().put("gen", "generation-2").put("old", "keep"))
        assertEquals(1, ok("log.info").getInt("kept"))
        assertEquals(broken.toList(), dir.listFiles()!!.single { it.name.startsWith("keep-") }.readBytes().toList())
        ok("log.erase")
        start()
        assertEquals(listOf("body of a"), bodies())
    }

    /** S11: a mark that can't be written has its one line, also when the op itself answers an error. */
    @Test
    fun damageThatCannotBeKeptHasOneLine() {
        start()
        ok("log.append", rows(row("secret-b")))
        val file = File(dir, "active")
        file.writeBytes(file.readBytes().also { it[it.lastIndex] = 0 })
        LocalLog.sync = { throw IOException("EIO") }
        val lines = mutableListOf<String>()
        val answers = mutableListOf<Any?>()
        repeat(2) { LocalLog.handle(c, LocalOrigin.HOST, "log.read", { null }, { lines += it }) { _, e -> answers += e } }
        drain()
        assertEquals(listOf<Any?>("damaged", "damaged"), answers)
        assertEquals(listOf("shell log damage not kept IOException", "shell log.read damaged Damaged"), lines)
    }

    private val ops = mapOf("log.info" to null, "log.begin" to gen, "log.append" to rows(row("x")), "log.complete" to gen, "log.read" to null, "log.erase" to null)

    private companion object {
        const val GEN = "generation-1"
        const val ACCOUNT = "me.example.org"
    }
}
