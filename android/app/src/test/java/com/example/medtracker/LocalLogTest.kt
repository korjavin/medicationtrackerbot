package com.example.medtracker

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
import java.io.File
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
        assertEquals("""{"gen":null,"complete":false,"entries":0,"chars":0,"max":5000000,"maxAppend":${LogFile.MAX_APPEND},"damaged":false,"kept":false}""", ok("log.info").toString())
        assertEquals("no log", error("log.read"))
        assertEquals("wrong generation", error("log.append", rows(row("a"))))
        assertEquals("wrong generation", error("log.complete", gen))
        assertEquals("{}", ok("log.erase").toString())
        assertFalse(root.exists())

        assertEquals("{}", ok("log.begin", gen).toString())
        assertEquals(listOf(LocalOrigin.HOST), root.list()!!.toList())
        assertEquals("""{"done":2}""", ok("log.append", rows(row("a", 2, "a2"), row("b"))).toString())
        assertEquals("wrong generation", error("log.append", rows(row("c"), g = "another-gen")))
        assertEquals("too large", error("log.append", rows(row("c", 1, "x".repeat(LogFile.MAX_APPEND + 1)))))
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
        lock(true)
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
        assertEquals(listOf("active"), dir.list()!!.toList())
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
        for ((name, erase) in erasers) {
            start()
            File(dir, "active.tmp").writeText("left by a stop")
            LocalState.set(c, LocalState.HAS_DATA)
            assertTrue(name, erase(::drain))
            assertFalse(name, dir.exists())
            assertEquals(name, if (name == "log.erase") "has-data" else "none", LocalState.get(c))
        }
    }

    @Test
    fun aLogThatCannotBeDeletedIsReported() {
        for ((name, erase) in erasers) {
            start()
            assertTrue(File(dir, "stuck/x").mkdirs()) // File.delete() refuses it, root or not
            assertFalse(name, erase(::drain))
            dir.deleteRecursively()
        }
        File(dir, "stuck/x").mkdirs()
        assertEquals("erase failed", error("log.erase"))
        assertEquals("erase failed", error("local.reset"))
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
        go.countDown()
        drain()
        assertEquals("wrong generation", out[2].getString("error"))
        ok("log.complete", JSONObject().put("gen", "generation-2"))
        assertEquals(emptyList<String>(), bodies())
    }

    @Test
    fun keepLogIsNotPromised() {
        start()
        LocalState.set(c, LocalState.HAS_DATA)
        assertEquals("unsupported: keepLog", error("local.reset", JSONObject().put("keepLog", true)))
        assertEquals("nothing was reset", LocalState.HAS_DATA, LocalState.get(c))
        assertEquals(listOf("body of a"), bodies())
        assertEquals("only a JSON true", true, ask("local.reset", JSONObject().put("keepLog", "true")).get("result"))
        assertFalse(dir.exists())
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
            LocalLog.handle(c, LocalOrigin.HOST, "log.append", rows(row("secret-d"), row("secret-e")), { lines += it }) { r, e -> answers += r to e }
        }
        drain()
        assertEquals(List(3) { null to "write failed" }, answers)
        assertEquals(listOf("shell log.append write failed Damaged rows 2"), lines)
        assertEquals(broken.toList(), file.readBytes().toList())
        assertFalse(ok("log.info").getBoolean("damaged"))
    }

    private val ops = mapOf("log.info" to null, "log.begin" to gen, "log.append" to rows(row("x")), "log.complete" to gen, "log.read" to null, "log.erase" to null)

    private companion object {
        const val GEN = "generation-1"
        const val ACCOUNT = "me.example.org"
    }
}
