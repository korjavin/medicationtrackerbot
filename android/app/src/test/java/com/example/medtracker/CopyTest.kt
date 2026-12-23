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
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

/** bd med-4kmt.8: the second copy of the local records, its rotation, its guard and its deletion. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class CopyTest {
    private val c: Context = RuntimeEnvironment.getApplication()
    private val dir = File(c.noBackupFilesDir, "copy")
    private val latest = File(dir, "latest")
    private val older = File(dir, "older")
    private val prefsDir = File(c.dataDir, "shared_prefs")
    private val prefsFile = File(prefsDir, "${Copy.FILE}.xml")
    private val min = 60_000L
    private val day = 24 * 60 * min
    private var t = 1_800_000_000_000L
    private var rename: (File, File) -> Boolean = File::renameTo
    private val replies = Collections.synchronizedList(mutableListOf<String>())

    @Before
    fun hasData() = assertTrue(LocalState.set(c, LocalState.HAS_DATA))

    /** Queues one op; its answer lands in [replies] as JSON, "null" or "error: …". */
    private fun ask(op: String, args: JSONObject? = null) =
        Copy(c, { t }, rename).handle("copy.$op", args) { r, e -> replies += if (e != null) "error: $e" else r.toString() }
    private fun drain() = Copy.worker.submit(Runnable {}).get()
    private fun call(op: String, args: JSONObject? = null): String {
        replies.clear()
        ask(op, args)
        drain()
        return replies.single()
    }
    private fun vault(v: Any?) = JSONObject().put("vault", v ?: JSONObject.NULL)
    private fun put(v: Any?) = call("put", vault(v))
    private fun ok(at: Long = t) = """{"at":$at}"""
    private fun info() = JSONObject(call("info"))
    private fun at(name: String) = info().optJSONObject(name)?.getLong("at")
    private fun take(which: Any?) =
        call("take", JSONObject().put("which", which)).let { if (it.startsWith("{")) JSONObject(it).getString("vault") else it }
    private fun files() = dir.list()?.sorted().orEmpty()
    private fun assertNothingLeft(why: String) {
        assertEquals(why, emptyList<String>(), files())
        assertFalse("$why: promotion time / tooLarge", prefsFile.exists())
    }

    @Test
    fun roundTripAndTheDailyRotation() {
        assertEquals("an app updated from before the copy", """{"latest":null,"older":null,"tooLarge":false}""", call("info"))
        assertEquals("null", take("latest"))
        val first = t
        assertEquals(ok(), put("""{"v":"first — ünïcode"}"""))
        assertEquals(first, at("latest"))
        assertEquals(null, at("older"))
        assertEquals("""{"v":"first — ünïcode"}""", take("latest"))
        assertEquals("take does not delete", """{"v":"first — ünïcode"}""", take("latest"))

        t += min // no older one yet: promoted at once
        val second = t
        put("second")
        assertEquals("""{"v":"first — ünïcode"}""", take("older"))
        assertEquals("the older one keeps its time", first, at("older"))

        t = second + day - 1 // within 24 h of that promotion: only the latest is replaced
        val third = t
        put("third")
        assertEquals("third", take("latest"))
        assertEquals(first, at("older"))

        t = second + day
        assertEquals(ok(), put("fourth"))
        assertEquals("fourth", take("latest"))
        assertEquals("third", take("older"))
        assertEquals(third, at("older"))
        assertEquals(listOf("latest", "older"), files())
    }

    /** Older 4 days, latest 2 days old, then two puts 10 minutes apart from a partly lost store. */
    @Test
    fun quickPutsNeverPushOutTheGoodCopy() {
        put("5 days old")
        t += day
        put("4 days old")
        t += day
        put("3 days old")
        t += day
        put("2 days old")
        t += 2 * day
        put("poor 1")
        t += 10 * min
        put("poor 2")
        assertEquals("poor 2", take("latest"))
        assertEquals("2 days old", take("older"))
        t += day - 11 * min
        put("poor 3")
        assertEquals("still there after nearly a day of puts", "2 days old", take("older"))
    }

    @Test
    fun aClockSetBackOnlyDelaysThePromotion() {
        put("a")
        t += min
        put("b")
        t -= 10 * day
        put("c")
        assertEquals("a", take("older"))
        t += 11 * day + min
        put("d")
        assertEquals("c", take("older"))
    }

    private class Kill : Error()

    /** Copies "good" (latest) and "old" (older), a promotion due; then a put killed at its [n]th rename. */
    private fun killedPut(n: Int) {
        put("old")
        t += min
        put("good")
        t += 2 * day
        var i = 0
        rename = { a, b -> if (++i == n) throw Kill() else a.renameTo(b) }
        put("poor")
        rename = File::renameTo
        File(dir, "latest.tmp").writeText("poor") // a real kill cleans nothing up
    }

    @Test
    fun aKillWhileTheTempFileIsWrittenChangesNothing() {
        put("a")
        t += min
        put("b")
        val before = info().toString()
        File(dir, "latest.tmp").writeText("par")
        assertEquals(before, info().toString())
        t += min
        assertEquals(ok(), put("c"))
        assertEquals("c", take("latest"))
        assertEquals("a", take("older"))
        assertEquals(listOf("latest", "older"), files())
    }

    @Test
    fun aKillBeforeThePromotionKeepsBothAndTheNextPutPromotes() {
        killedPut(1)
        assertEquals("good", take("latest"))
        assertEquals("old", take("older"))
        t += min
        assertEquals(ok(), put("poor 2"))
        assertEquals("poor 2", take("latest"))
        assertEquals("good", take("older"))
        t += min
        put("poor 3")
        assertEquals("only once", "good", take("older"))
    }

    @Test
    fun aKillBetweenTheTwoRenamesLeavesTheOlderOneAndTheNextPutWorks() {
        killedPut(2)
        assertEquals(null, at("latest"))
        assertEquals("null", take("latest"))
        assertEquals("good", take("older"))
        t += min
        assertEquals(ok(), put("poor 2"))
        assertEquals("poor 2", take("latest"))
        t += min
        put("poor 3")
        assertEquals("not promoted twice within the day", "good", take("older"))
    }

    @Test
    fun aFailedWriteLeavesTheCopiesAndNoTempFile() {
        put("a")
        t += min
        put("b")
        val before = info().toString()
        t += 2 * day // a promotion is due
        for (fail in listOf<(File, File) -> Boolean>({ _, _ -> false }, { _, _ -> throw java.io.IOException("ENOSPC") })) {
            rename = fail
            assertEquals("error: write failed", put("c"))
            assertEquals(before, info().toString())
            assertEquals("b", take("latest"))
            assertEquals(listOf("latest", "older"), files())
        }
        rename = File::renameTo
        // The promotion time can't be stored: a file where the prefs directory should be.
        LocalState.get(c) // stays readable from memory
        prefsDir.deleteRecursively()
        assertTrue(prefsDir.createNewFile())
        try {
            assertEquals("error: write failed", put("c"))
            assertEquals(listOf("b", "a"), listOf(take("latest"), take("older")))
            assertEquals(listOf("latest", "older"), files())
        } finally {
            prefsDir.delete()
        }
    }

    @Test
    fun tooLargeAndInvalid() {
        put("old")
        val before = call("info")
        for (bad in listOf(null, "", 42, true, JSONObject())) assertEquals("$bad", "error: invalid vault", put(bad))
        assertEquals("no args", "error: invalid vault", call("put"))
        assertEquals(before, call("info"))
        assertEquals("error: too large", put(big))
        assertEquals(before.replace("false", "true"), call("info"))
        assertEquals("old", take("latest"))
        assertEquals("a refused put changes no flag", "error: invalid vault", put(""))
        assertTrue(info().getBoolean("tooLarge"))
        assertEquals("exactly 64 MB fits", ok(), put(big.substring(1)))
        assertFalse(info().getBoolean("tooLarge"))
        for (bad in listOf(null, "", "Latest", "vault.json", "../move/vault.json", 1)) assertEquals("$bad", "error: invalid which", take(bad))
    }

    @Test
    fun noPutUnlessTheStateIsHasData() {
        LocalState.set(c, LocalState.NONE)
        assertEquals("error: no data", put("x"))
        assertEquals("error: no data", put(big))
        assertNothingLeft("none")
        LocalState.set(c, LocalState.HAS_DATA)
        put("good")
        LocalState.set(c, LocalState.LOST)
        val before = call("info")
        t += 2 * day
        assertEquals("error: no data", put("x"))
        assertEquals(before, call("info"))
        assertEquals("the loss screen gets it", "good", take("latest"))
    }

    /** Both copies, a temp file, a promotion time and tooLarge on disk. */
    private fun fill() {
        LocalState.set(c, LocalState.HAS_DATA)
        put("a")
        t += min
        put("b")
        put(big)
        File(dir, "latest.tmp").writeText("partial")
        assertEquals(listOf("latest", "latest.tmp", "older"), files())
        assertTrue(prefsFile.readText().let { "promotedAt" in it && "tooLarge" in it })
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
            assertEquals(name, """{"latest":null,"older":null,"tooLarge":false}""", call("info"))
        }
    }

    /** The state is none already and nothing can be written (a full disk): the copies still go. */
    @Test
    fun noneOverNoneStillDeletesAndNeedsNoWrite() {
        for ((name, erase) in erasers) {
            LocalState.set(c, LocalState.NONE)
            dir.mkdirs()
            latest.writeText("left")
            older.writeText("left")
            File(dir, "latest.tmp").writeText("left")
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

    /** One put is writing, one waits, then the erase: nothing is written after the deletion. */
    @Test
    fun aPutBeingWrittenOrQueuedLeavesNothingAfterAnErase() {
        val writing = CountDownLatch(1)
        val go = CountDownLatch(1)
        rename = { a, b -> writing.countDown(); go.await(); a.renameTo(b) }
        ask("put", vault("first"))
        ask("put", vault("second"))
        writing.await()
        assertTrue("the first put is under way", File(dir, "latest.tmp").exists())
        val release = thread { Thread.sleep(300); go.countDown() } // while the erase below waits for the first
        assertTrue(LocalState.set(c, LocalState.NONE))
        assertNothingLeft("at the erase's answer")
        release.join()
        ask("info")
        drain()
        assertEquals("answers in order", listOf(ok(), "error: no data", """{"latest":null,"older":null,"tooLarge":false}"""), replies.toList())
        assertNothingLeft("after the queue ran")
    }

    /** The queued put holds erased records: new data after the erase must not let it through. */
    @Test
    fun aPutQueuedBeforeAnEraseIsRefusedEvenWhenDataIsBack() {
        val go = CountDownLatch(1)
        Copy.worker.execute { go.await() }
        ask("put", vault("erased"))
        LocalState.set(c, LocalState.NONE)
        ask("put", vault("asked at none"))
        LocalState.set(c, LocalState.HAS_DATA)
        ask("put", vault("new"))
        go.countDown()
        drain()
        assertEquals(listOf("error: no data", "error: no data", ok()), replies.toList())
        assertEquals("new", take("latest"))
        assertEquals(listOf("latest"), files())
    }

    @Test
    fun aPutQueuedBeforeALossIsRefused() {
        put("good")
        val go = CountDownLatch(1)
        Copy.worker.execute { go.await() }
        ask("put", vault("late"))
        LocalState.set(c, LocalState.LOST)
        go.countDown()
        drain()
        assertEquals("error: no data", replies.last())
        assertEquals("good", take("latest"))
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
    private fun settle() {
        drain()
        shadowOf(Looper.getMainLooper()).idle()
    }
    private fun bridge(op: String, args: JSONObject? = null, locked: Boolean = false, local: Boolean = true): JSONObject {
        val out = mutableListOf<JSONObject>()
        send(activity(locked, local), op, args, if (local) LocalOrigin.HOME else "https://$ACCOUNT/", out)
        settle()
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

    @Test
    fun behindTheAppLockAllThreeAnswerLocked() {
        put("good")
        val before = call("info")
        for ((op, args) in ops) {
            val r = bridge(op, args, locked = true)
            assertEquals(op, "locked", r.getString("error"))
            assertFalse(op, r.has("result"))
        }
        assertEquals(before, call("info"))
        assertEquals("good", take("latest"))
    }

    /** Asked while unlocked, answered behind the lock: no records; a put that was accepted says so. */
    @Test
    fun aLockWhileTheAnswerIsOnItsWay() {
        put("good")
        val a = activity(locked = true)
        val lock = MainActivity::class.java.getDeclaredMethod("getLock").apply { isAccessible = true }.invoke(a) as LocalLock
        lock.confirmed(true)
        val out = mutableListOf<JSONObject>()
        for ((op, args) in ops) send(a, op, args, LocalOrigin.HOME, out)
        assertTrue("answered on the main thread, later", out.isEmpty())
        lock.background()
        settle()
        assertEquals(listOf("copy.put", "copy.info", "copy.take"), out.map { it.getString("id") })
        assertTrue(out[0].getJSONObject("result").has("at"))
        assertEquals(listOf("locked", "locked"), out.drop(1).map { it.getString("error") })
    }

    private companion object {
        const val ACCOUNT = "me.example.org"
        /** One byte too large; made once, for the test heap's sake. */
        val big = "a".repeat(Move.MAX_BYTES + 1)
    }
}
