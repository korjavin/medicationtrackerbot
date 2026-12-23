package com.example.medtracker

import android.content.Context
import android.net.Uri
import android.os.Looper
import org.json.JSONObject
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
import java.util.Collections
import java.util.UUID
import java.util.concurrent.CountDownLatch

/** bd med-4kmt.8: the second copy of the local records, its rotation, its guard and its deletion. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class CopyTest {
    private val c: Context = RuntimeEnvironment.getApplication()
    private val dir = File(c.noBackupFilesDir, "copy")
    private val latest = File(dir, "latest")
    private val older = File(dir, "older")
    private val tmp = File(dir, "latest.tmp")
    private val prefsDir = File(c.dataDir, "shared_prefs")
    private val prefsFile = File(prefsDir, "${Copy.FILE}.xml")
    private val min = 60_000L
    private val day = 24 * 60 * min
    private var t = 1_800_000_000_000L
    private var rename: (File, File) -> Boolean = File::renameTo
    private var written: () -> Unit = {}
    private val replies = Collections.synchronizedList(mutableListOf<String>())
    private val empty = """{"latest":null,"older":null,"tooLarge":false,"max":${Copy.MAX_CHARS}}"""

    @Before
    fun hasData() = assertTrue(LocalState.set(c, LocalState.HAS_DATA))

    /** Queues one op; its answer lands in [replies] as JSON, "null" or "error: …". */
    private fun ask(op: String, args: JSONObject? = null) =
        Copy(c, { t }, rename, written).handle("copy.$op", { args }) { r, e -> replies += if (e != null) "error: $e" else r.toString() }
    private fun drain() { Copy.worker.submit(Runnable {}).get() }
    private fun call(op: String, args: JSONObject? = null): String {
        replies.clear()
        ask(op, args)
        drain()
        return replies.single()
    }
    /** A page load's id: the shell remembers the last one process-wide, so each is new. */
    private fun newLoad() = UUID.randomUUID().toString()
    private fun vault(v: Any?, load: Any? = null) = JSONObject().put("vault", v ?: JSONObject.NULL).put("load", load)
    private fun put(v: Any?, load: Any? = null) = call("put", vault(v, load))
    private fun putTooLarge() = call("put", JSONObject().put("tooLarge", true))
    private fun ok(at: Long = t) = """{"at":$at}"""
    private fun info() = JSONObject(call("info"))
    private fun at(name: String) = info().optJSONObject(name)?.getLong("at")
    private fun take(which: Any?) =
        call("take", JSONObject().put("which", which)).let { if (it.startsWith("{")) JSONObject(it).getString("vault") else it }
    private fun files() = dir.list()?.sorted().orEmpty()
    private fun assertNothingLeft(why: String) {
        assertEquals(why, emptyList<String>(), files())
        assertFalse("$why: tooLarge", prefsFile.exists())
    }

    @Test
    fun roundTripAndTheRotation() {
        assertEquals("an app updated from before the copy", empty, call("info"))
        assertEquals("null", take("latest"))
        val text = """{"v":"ünïcode 🙂 — ${"y".repeat(20_000)}"}"""
        val first = t
        assertEquals(ok(), put(text, newLoad()))
        assertEquals(first, at("latest"))
        assertEquals(null, at("older"))
        assertEquals(text, take("latest"))
        assertEquals("take does not delete", text, take("latest"))

        t += 30 * day // no load id: only the latest, whatever its age
        put("no id")
        assertEquals("null", take("older"))
        for (bad in listOf("", "short", "a".repeat(65), "with a space", "ünïcode-id", true, 12345678, JSONObject())) {
            put("bad id", bad)
            assertEquals("$bad", "null", take("older"))
        }
        val badAt = t

        t += min
        val load = newLoad()
        put("second", load)
        assertEquals("bad id", take("older"))
        assertEquals("the older one keeps its time", badAt, at("older"))
        t += day
        assertEquals("an answer that came too late: the same load again", ok(), put("third", load))
        assertEquals("third", take("latest"))
        assertEquals("bad id", take("older"))
        put("fourth", newLoad())
        assertEquals("third", take("older"))
        assertEquals(listOf("latest", "older"), files())
    }

    /** One page load over a damaged store, however long and whatever the clock does. */
    @Test
    fun aPageLoadNeverPushesOutTheCopyFromBeforeIt() {
        put("oldest", newLoad())
        put("good", newLoad())
        val good = t
        val load = newLoad()
        for (step in listOf(min, 2 * day, -10 * day, 0, 40 * day, min, -day, 3 * day, min, min, 400 * day)) {
            t += step
            assertEquals(ok(), put("poor $t", load)) // a new Copy each time, as from a recreated activity
            assertEquals("poor $t", take("latest"))
            assertEquals("good", take("older"))
            assertEquals(good, at("older"))
        }
    }

    /** The first load on a phone without copies: its second put must not promote its own first one. */
    @Test
    fun aLoadNeverPromotesItsOwnCopy() {
        val load = newLoad()
        put("one", load)
        put("two", load)
        assertEquals("two", take("latest"))
        assertEquals("null", take("older"))
    }

    private class Kill : Error()

    @Test
    fun aKillWhileTheTempFileIsWrittenChangesNothing() {
        put("a", newLoad())
        put("b", newLoad())
        val before = call("info")
        tmp.writeText("par")
        assertEquals(before, call("info"))
        assertEquals(ok(), put("c"))
        assertEquals("c", take("latest"))
        assertEquals("a", take("older"))
        assertEquals(listOf("latest", "older"), files())
    }

    @Test
    fun aKillBetweenTheTwoRenamesLeavesTheOlderOneForEveryNextPut() {
        for (kind in listOf("a new id", "the same id", "no id")) {
            put("old", newLoad())
            put("good", newLoad())
            val load = newLoad()
            var i = 0
            rename = { a, b -> if (++i == 2) throw Kill() else a.renameTo(b) }
            put("poor", load)
            rename = File::renameTo
            tmp.writeText("poor") // a real kill cleans nothing up
            assertEquals(null, at("latest"))
            assertEquals("null", take("latest"))
            assertEquals("good", take("older"))
            val id = when (kind) { "a new id" -> newLoad(); "the same id" -> load; else -> null }
            // Twice: the first has nothing to promote, and must still count as that load's promotion.
            for (text in listOf("next", "next 2")) {
                assertEquals(kind, ok(), put(text, id))
                assertEquals(kind, text, take("latest"))
                assertEquals(kind, "good", take("older"))
            }
            assertEquals(kind, listOf("latest", "older"), files())
        }
    }

    @Test
    fun aFailedWriteLeavesTheCopiesAndNoTempFile() {
        put("a", newLoad())
        put("b", newLoad())
        val before = call("info")
        for (fail in listOf<(File, File) -> Boolean>({ _, _ -> false }, { _, _ -> throw java.io.IOException("ENOSPC") })) {
            for (load in listOf(newLoad(), null)) {
                rename = fail
                assertEquals("error: write failed", put("c", load))
                assertEquals(before, call("info"))
                assertEquals(listOf("b", "a"), listOf(take("latest"), take("older")))
                assertEquals(listOf("latest", "older"), files())
            }
        }
        rename = File::renameTo
        written = { throw java.io.IOException("ENOSPC") }
        val load = newLoad()
        assertEquals("error: write failed", put("c", load))
        assertEquals(before, call("info"))
        assertEquals(listOf("latest", "older"), files())
        written = {}
        put("d", load)
        assertEquals("a put that never got to its renames did not use up the promotion", "b", take("older"))
    }

    @Test
    fun tooLargeAndInvalid() {
        put("old")
        val before = call("info")
        val flagged = before.replace("false", "true")
        assertEquals(Copy.MAX_CHARS, info().getInt("max"))
        for (bad in listOf(null, "", 42, true, JSONObject())) assertEquals("$bad", "error: invalid vault", put(bad))
        assertEquals("no args", "error: invalid vault", call("put"))
        assertEquals("only a JSON true", "error: invalid vault", call("put", JSONObject().put("tooLarge", "true")))
        assertEquals(before, call("info"))
        assertEquals("error: too large", put(big, newLoad()))
        assertEquals(flagged, call("info"))
        assertEquals("old", take("latest"))
        assertEquals("a refused put changes no flag", "error: invalid vault", put(""))
        assertEquals(flagged, call("info"))
        assertEquals("exactly the cap fits", ok(), put(big.substring(1)))
        assertFalse(info().getBoolean("tooLarge"))
        put("old")
        assertEquals("{}", putTooLarge())
        assertEquals(flagged, call("info"))
        assertEquals("old", take("latest"))
        put("old")
        assertEquals(before, call("info"))
        for (bad in listOf(null, "", "Latest", "vault.json", "../move/vault.json", 1)) assertEquals("$bad", "error: invalid which", take(bad))
    }

    @Test
    fun noPutUnlessTheStateIsHasData() {
        fun refused() {
            assertEquals("error: no data", put("x", newLoad()))
            assertEquals("error: no data", put(big))
            assertEquals("error: no data", putTooLarge())
        }
        LocalState.set(c, LocalState.NONE)
        refused()
        assertNothingLeft("none")
        LocalState.set(c, LocalState.HAS_DATA)
        put("good")
        LocalState.set(c, LocalState.LOST)
        val before = call("info")
        refused()
        assertEquals(before, call("info"))
        assertEquals("the loss screen gets it", "good", take("latest"))
    }

    /** Both copies, a temp file and tooLarge on disk. */
    private fun fill() {
        LocalState.set(c, LocalState.HAS_DATA)
        put("a", newLoad())
        put("b", newLoad())
        putTooLarge()
        tmp.writeText("partial")
        assertEquals(listOf("latest", "latest.tmp", "older"), files())
        assertTrue("tooLarge" in prefsFile.readText())
    }

    /** The three writers of none, each true when it reported success. */
    private val erasers = mapOf<String, () -> Boolean>(
        "local.state none" to { bridge("local.state", JSONObject().put("set", "none")).has("result") },
        "local.reset" to { bridge("local.reset").has("result") },
        "LocalWipe.run" to {
            var failed = false
            LocalWipe.run(c) { failed = true }
            LocalWipe.gate.busy.also { started ->
                assertEquals(started, !failed)
                LocalWipe.gate.end()
            }
        },
    )

    @Test
    fun everyWayToNoneDeletesEverything() {
        for ((name, erase) in erasers) {
            fill()
            assertTrue(name, erase())
            assertEquals(name, LocalState.NONE, LocalState.get(c))
            assertNothingLeft(name)
            assertEquals(name, empty, call("info"))
        }
    }

    /** The state is none already and nothing can be written (a full disk): the copies still go. */
    @Test
    fun noneOverNoneStillDeletesAndNeedsNoWrite() {
        for ((name, erase) in erasers) {
            LocalState.set(c, LocalState.NONE)
            dir.mkdirs()
            for (f in listOf(latest, older, tmp)) f.writeText("left")
            prefsDir.deleteRecursively()
            assertTrue(prefsDir.createNewFile())
            try {
                assertTrue(name, erase())
                assertNothingLeft(name)
            } finally {
                prefsDir.delete()
            }
        }
    }

    @Test
    fun aCopyThatCannotBeDeletedFailsTheEraseAndTheStateStays() {
        for (state in listOf(LocalState.HAS_DATA, LocalState.LOST, LocalState.NONE)) for ((name, erase) in erasers) {
            LocalState.set(c, state)
            assertTrue(File(older, "x").mkdirs()) // a directory with something in it: File.delete() refuses it, root or not
            assertFalse("$name over $state", erase())
            assertEquals("$name over $state", state, LocalState.get(c))
            dir.deleteRecursively()
        }
        File(older, "x").mkdirs()
        assertEquals("write failed", bridge("local.state", JSONObject().put("set", "none")).getString("error"))
        assertEquals("write failed", bridge("local.reset").getString("error"))
    }

    @Test
    fun lostAndHasDataKeepTheCopies() {
        fill()
        val before = files()
        for (s in listOf(LocalState.LOST, LocalState.LOST, LocalState.HAS_DATA, LocalState.HAS_DATA)) {
            assertTrue(LocalState.set(c, s))
            assertEquals(s, before, files())
            assertTrue(s, prefsFile.exists())
        }
    }

    /** Runs [then] while a put past its guard is held right before its rename; returns its answer. */
    private fun whileAPutIsHeld(then: () -> Unit): String {
        val reached = CountDownLatch(1)
        val go = CountDownLatch(1)
        replies.clear()
        written = { reached.countDown(); go.await() }
        ask("put", vault("held", newLoad()))
        written = {}
        reached.await()
        assertTrue("the put is being written", tmp.exists())
        try { then() } finally { go.countDown() }
        drain()
        return replies.single()
    }

    /** Acceptance 6a: a put past its guard, the state set to none, the put released. */
    @Test
    fun aPutBeingWrittenLeavesNothingAfterAnErase() {
        for ((name, erase) in erasers) {
            LocalState.set(c, LocalState.HAS_DATA)
            put("good", newLoad())
            val answer = whileAPutIsHeld {
                assertTrue("$name does not wait for the put", erase())
                assertNothingLeft("$name, at its answer")
            }
            assertEquals(name, "error: no data", answer)
            assertNothingLeft("$name, after the put")
        }
    }

    /** The same, with new records entered before the held put goes on: it holds the erased ones. */
    @Test
    fun aPutBeingWrittenIsRefusedEvenWhenDataIsBack() {
        val answer = whileAPutIsHeld {
            LocalState.set(c, LocalState.NONE)
            LocalState.set(c, LocalState.HAS_DATA)
        }
        assertEquals("error: no data", answer)
        assertNothingLeft("the erased records")
    }

    @Test
    fun aPutBeingWrittenIsRefusedAfterALoss() {
        put("good", newLoad())
        assertEquals("error: no data", whileAPutIsHeld { LocalState.set(c, LocalState.LOST) })
        assertEquals("good", take("latest"))
        assertEquals(listOf("latest"), files())
    }

    @Test
    fun aPutQueuedBeforeAnEraseIsRefusedAndAnswersKeepTheirOrder() {
        val go = CountDownLatch(1)
        Copy.worker.execute { go.await() }
        ask("put", vault("erased"))
        ask("put", JSONObject().put("tooLarge", true))
        LocalState.set(c, LocalState.NONE)
        ask("put", vault("asked at none"))
        LocalState.set(c, LocalState.HAS_DATA)
        ask("put", vault("new"))
        ask("take", JSONObject().put("which", "latest"))
        go.countDown()
        drain()
        assertEquals(listOf("error: no data", "error: no data", "error: no data", ok(), """{"vault":"new"}"""), replies.toList())
        assertEquals(listOf("latest"), files())
        assertFalse(prefsFile.exists())
    }

    // MARK: through MainActivity.onBridge (the activity is not created, as in LocalStateTest)

    private fun activity(locked: Boolean = false, local: Boolean = true): MainActivity {
        c.getSharedPreferences("shell", Context.MODE_PRIVATE).edit().putBoolean(LocalLock.KEY, locked).commit()
        val a = Robolectric.buildActivity(MainActivity::class.java).get()
        field(a, "local", local)
        if (!local) field(a, "host", ACCOUNT)
        return a
    }
    private fun field(a: MainActivity, name: String, v: Any) =
        MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.set(a, v)
    private fun send(a: MainActivity, op: String, args: JSONObject?, origin: String, out: MutableList<JSONObject>) {
        val reply = { s: String -> out += JSONObject(s); Unit }
        MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
            .invoke(a, JSONObject().put("op", op).put("id", op).put("args", args).toString(), Uri.parse(origin), true, reply)
    }
    private fun bridge(op: String, args: JSONObject? = null, locked: Boolean = false, local: Boolean = true): JSONObject {
        val out = mutableListOf<JSONObject>()
        send(activity(locked, local), op, args, if (local) LocalOrigin.HOME else "https://$ACCOUNT/", out)
        if (op.startsWith("copy.")) { // the other ops answer at once, also while a held put blocks the worker
            drain()
            shadowOf(Looper.getMainLooper()).idle()
        }
        return out.single()
    }

    private val ops = listOf("copy.put" to vault("x"), "copy.info" to null, "copy.take" to JSONObject().put("which", "latest"))

    @Test
    fun theBridgeAnswersTheLocalPageOnly() {
        val before = System.currentTimeMillis()
        val at = bridge("copy.put", vault("x")).getJSONObject("result").getLong("at")
        assertTrue(at in before..System.currentTimeMillis())
        assertEquals(at, bridge("copy.info").getJSONObject("result").getJSONObject("latest").getLong("at"))
        assertEquals("x", bridge("copy.take", JSONObject().put("which", "latest")).getJSONObject("result").getString("vault"))
        assertTrue(bridge("copy.take", JSONObject().put("which", "older")).isNull("result"))
        for ((op, args) in ops) assertEquals("unsupported: $op", bridge(op, args, local = false).getString("error"))
    }

    /** The page's own message order: the vault is not parsed on the main thread, the answers are the same. */
    @Test
    fun aPutAsThePageSendsIt() {
        fun raw(a: MainActivity, args: String, id: Int): String {
            val out = mutableListOf<JSONObject>()
            MainActivity::class.java.declaredMethods.single { it.name == "onBridge" }.apply { isAccessible = true }
                .invoke(a, """{"op":"copy.put","args":$args,"id":$id}""", Uri.parse(LocalOrigin.HOME), true, { s: String -> out += JSONObject(s); Unit })
            drain()
            shadowOf(Looper.getMainLooper()).idle()
            return out.joinToString()
        }
        val text = """{"a":"b","id":7}""" // looks like a message's end
        val args = JSONObject().put("vault", text).toString()
        assertEquals(12L, Copy.putId("""{"op":"copy.put","args":$args,"id":12}"""))
        for (other in listOf(null, "", """{"op":"copy.put","args":$args}""", """{"op":"copy.put","args":{"id":7}}""", """{"op":"copy.info","args":{},"id":3}""", """{"id":3,"op":"copy.put"}"""))
            assertEquals("$other", null, Copy.putId(other))
        val r = JSONObject(raw(activity(), args, 12))
        assertEquals(12, r.getInt("id"))
        assertTrue(r.getJSONObject("result").has("at"))
        assertEquals(text, take("latest"))
        assertEquals("""{"id":13,"error":"locked"}""", raw(activity(locked = true), args, 13))
        assertEquals("""{"id":14,"error":"invalid vault"}""", raw(activity(), "{}", 14))
        assertEquals("not JSON", """{"id":15,"error":"write failed"}""", raw(activity(), "{oops", 15))
        LocalState.set(c, LocalState.LOST)
        assertEquals("""{"id":16,"error":"no data"}""", raw(activity(), args, 16))
        assertEquals(text, take("latest"))
    }

    @Test
    fun behindTheAppLockAllThreeAnswerLocked() {
        put("good")
        val before = call("info")
        for ((op, args) in ops + ("copy.put" to JSONObject().put("tooLarge", true))) {
            val r = bridge(op, args, locked = true)
            assertEquals(op, "locked", r.getString("error"))
            assertFalse(op, r.has("result"))
        }
        assertEquals(before, call("info"))
        assertEquals("good", take("latest"))
    }

    private companion object {
        const val ACCOUNT = "me.example.org"
        /** One character too long; made once, for the test heap's sake. */
        val big = "a".repeat(Copy.MAX_CHARS + 1)
    }
}
