package com.example.medtracker

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.io.SyncFailedException
import java.nio.ByteBuffer
import java.nio.file.Files
import java.util.zip.CRC32
import kotlin.random.Random

/** bd med-4kmt.14.1: the log's file, without Android. */
class LogFileTest {
    @get:Rule val tmp = TemporaryFolder()
    private val dir by lazy { File(tmp.root, "log/host") }
    private val file by lazy { File(dir, "active") }
    /** A new process: nothing remembered. */
    private fun log() = LogFile(dir)

    private fun entry(id: String, ts: Number, body: String, del: Boolean = false) = LogFile.Entry(id, "t", ts.toDouble(), del, body)
    private fun refused(what: String, run: () -> Unit) = assertEquals(what, assertThrows(LogFile.Refused::class.java, run).message)
    private fun damaged(run: () -> Unit) { assertThrows(LogFile.Damaged::class.java, run) }
    private fun started(vararg rows: LogFile.Entry) = log().apply { begin(GEN); append(GEN, rows.toList()); complete(GEN) }

    @Test
    fun theOpsAndTheirErrors() {
        val l = log()
        assertEquals(null, l.info().gen)
        refused("no log") { l.read() }
        refused("wrong generation") { l.append(GEN, listOf(entry("a", 1, "x"))) }
        refused("wrong generation") { l.complete(GEN) }
        for (bad in listOf(null, 12345678, "short", "a".repeat(65), "with a space", "../../etc/x", "ünïcode-id")) refused("invalid gen") { l.begin(bad) }
        assertFalse("a refused call makes no directory", dir.exists())

        l.begin(GEN)
        assertEquals(LogFile.State(GEN, false, false, file.length(), 0, 0), l.info())
        assertEquals(2, l.append(GEN, listOf(entry("a", 5, "a5"), entry("b", 1, "b1 ünï 🙂"))))
        refused("not complete") { l.read() }
        val before = file.readBytes()
        for (other in listOf("another-gen", null, 7)) {
            refused("wrong generation") { l.append(other, listOf(entry("c", 1, "c"))) }
            refused("wrong generation") { l.complete(other) }
        }
        refused("invalid rows") { l.append(GEN, null) }
        refused("invalid rows") { l.append(GEN, listOf(entry("c", 1, "c"), entry("d", 1, "\ud83d"))) }
        val half = "x".repeat(LogFile.MAX_APPEND / 2)
        refused("too large") { l.append(GEN, listOf(entry("c", 1, half), entry("d", 1, half + "x"))) }
        assertArrayEquals(before, file.readBytes())
        assertEquals(0, l.append(GEN, emptyList()))

        l.complete(GEN)
        val length = file.length()
        l.complete(GEN)
        assertEquals("idempotent", length, file.length())
        // An older stamp loses, the same stamp wins by its place, a delete entry stays.
        l.append(GEN, listOf(entry("a", 4, "a4"), entry("b", 1, "b1 again"), entry("c", 9, "gone", del = true)))
        for (at in listOf(l, log())) {
            assertEquals(GEN to listOf("a5", "b1 again", "gone"), at.read())
            assertEquals(LogFile.State(GEN, true, false, file.length(), 3, 2 + 8 + 4), at.info())
        }
        assertArrayEquals("append only", before, file.readBytes().copyOf(before.size))

        l.begin("generation-2")
        assertEquals(LogFile.State("generation-2", false, false, file.length(), 0, 0), log().info())
        refused("wrong generation") { l.append(GEN, listOf(entry("a", 1, "x"))) }
        l.append("generation-2", listOf(entry("a", 1, "x")))
        assertEquals(listOf("active"), names())
    }

    @Test
    fun aLogLargerThanOneAnswerIsRefused() {
        val l = started()
        val body = "x".repeat(LogFile.MAX_APPEND)
        repeat(LogFile.MAX / LogFile.MAX_APPEND) { l.append(GEN, listOf(entry("$it", 1, body))) }
        assertEquals(LogFile.MAX.toLong(), l.info().chars)
        assertEquals(LogFile.MAX / LogFile.MAX_APPEND, l.read().second.size)
        l.append(GEN, listOf(entry("one more", 1, "x")))
        refused("too large") { l.read() }
    }

    /** maxAppend caps several rows together; one row alone may be as large as a whole log. */
    @Test
    fun oneRowMayBeLargerThanABatch() {
        val l = started()
        assertEquals(2, l.append(GEN, listOf(entry("a", 1, "x".repeat(LogFile.MAX_APPEND - 1)), entry("b", 1, "x"))))
        val before = file.length()
        refused("too large") { l.append(GEN, listOf(entry("a", 2, "x".repeat(LogFile.MAX_APPEND)), entry("b", 2, "x"))) }
        refused("too large") { l.append(GEN, listOf(entry("a", 2, "x".repeat(LogFile.MAX + 1)))) }
        assertEquals("nothing appended", before, file.length())
        assertEquals(LogFile.MAX_APPEND.toLong(), l.info().chars)
        assertEquals(1, l.append(GEN, listOf(entry("a", 2, "x".repeat(LogFile.MAX_APPEND + 1)))))
        assertEquals(2, log().read().second.size)
        assertEquals(1, l.append(GEN, listOf(entry("a", 3, "x".repeat(LogFile.MAX - 1)))))
        assertEquals(LogFile.MAX.toLong(), log().read().second.sumOf { it.length.toLong() })
    }

    /** Whatever length a stop leaves the last append at, none of its rows count, and the next one works. */
    @Test
    fun anAppendCutAnywhereIsGoneAsAWhole() {
        started(entry("a", 1, "kept"))
        val whole = file.readBytes()
        log().append(GEN, listOf(entry("b", 1, "lost 1"), entry("c", 1, "lost 2")))
        val longer = file.readBytes()
        for (n in whole.size until longer.size) {
            file.writeBytes(longer.copyOf(n))
            assertEquals("$n", GEN to listOf("kept"), log().read())
            assertEquals("$n", 1, log().append(GEN, listOf(entry("d", 1, "next"))))
            assertEquals("$n", GEN to listOf("kept", "next"), log().read())
            assertArrayEquals("$n", whole, file.readBytes().copyOf(whole.size))
        }
    }

    /** A last entry of the right length with one wrong byte, anywhere in it. */
    @Test
    fun aLastEntryWithABadCheckNumberIsCut() {
        started(entry("a", 1, "kept"))
        val whole = file.readBytes()
        log().append(GEN, listOf(entry("b", 1, "bad")))
        val longer = file.readBytes()
        for (n in whole.size until longer.size) {
            file.writeBytes(longer.copyOf().also { it[n] = (it[n] + 1).toByte() })
            assertEquals("$n", GEN to listOf("kept"), log().read())
            log().append(GEN, listOf(entry("d", 1, "next")))
            assertEquals("$n", GEN to listOf("kept", "next"), log().read())
        }
    }

    /**
     * One wrong byte, each in turn, anywhere but in the last append: the generation line, the first row, the
     * "complete" line, a middle row, one of a batch, the row right before the end. No op answers, nothing
     * changes, and a new generation does not replace it. Only an erase does.
     */
    @Test
    fun aBrokenEntryAnywhereButAtTheEndStopsEveryOp() {
        started(entry("a", 1, "first"))
        log().append(GEN, listOf(entry("b", 1, "middle")))
        log().append(GEN, listOf(entry("c", 1, "one"), entry("d", 1, "two")))
        log().append(GEN, listOf(entry("e", 1, "right before the end")))
        val last = file.length().toInt()
        log().append(GEN, listOf(entry("f", 1, "end")))
        val whole = file.readBytes()
        for (n in 0 until last) stopped("$n", whole.copyOf().also { it[n] = (it[n] + 1).toByte() })
        assertTrue(log().erase())
        started()
    }

    /** The two lines no stop breaks, with nothing readable behind them. */
    @Test
    fun aBrokenGenerationOrCompleteLineAtTheEndIsDamageToo() {
        log().begin(GEN)
        val begun = file.readBytes()
        for (n in begun.indices) stopped("$n", begun.copyOf().also { it[n] = (it[n] + 1).toByte() })
        stopped("empty", ByteArray(0))
        file.writeBytes(begun)
        log().append(GEN, listOf(entry("a", 1, "x")))
        val from = file.length().toInt()
        log().complete(GEN)
        val whole = file.readBytes()
        for (n in from until whole.size) stopped("$n", whole.copyOf().also { it[n] = (it[n] + 1).toByte() })
        // However much of it is lost: cut short, gone, zeros, all bytes wrong, and a torn append behind it.
        val lost = (from until whole.size).map(whole::copyOf) + whole.copyOf(from).copyOf(whole.size) +
            whole.copyOf().also { for (n in from until it.size) it[n] = (it[n] + 1).toByte() }
        for ((i, left) in lost.withIndex()) {
            stopped("lost $i", left)
            stopped("lost $i, torn append", left + whole.copyOf(20))
        }
        // The same ends without an answered "complete" are a stop's: cut, not complete.
        for ((i, left) in lost.withIndex()) {
            assertTrue(marker().delete())
            file.writeBytes(left)
            assertFalse("$i", log().info().complete)
            log().complete(GEN)
            assertArrayEquals("$i", whole, file.readBytes())
        }
    }

    /** A new log is not complete because an earlier one was, also of the same generation. */
    @Test
    fun aNewLogIsNotComplete() {
        started(entry("a", 1, "old"))
        for (gen in listOf(GEN, "generation-2", GEN)) {
            log().begin(gen)
            assertFalse(gen, log().info().complete)
            log().append(gen, listOf(entry("b", 1, "x")))
            assertEquals(gen, listOf("active"), names())
            log().complete(gen)
            assertEquals(gen, gen to listOf("x"), log().read())
        }
        // Not marked: not answered; the next try does it, and so does the next open.
        marker().delete()
        assertThrows(IOException::class.java) { LogFile(dir, sync = { throw IOException("EIO") }).complete(GEN) }
        log().complete(GEN)
        assertTrue(marker().delete())
        assertTrue(log().info().complete)
        assertTrue(marker().exists())
    }

    /** A begin (also of the same generation) or an erase that fails: the log that stays is still known as complete. */
    @Test
    fun whatStaysAfterAFailureIsStillKnownAsComplete() {
        for (gen in listOf(GEN, "generation-2")) for (failing in 0..3) for (eraseToo in listOf(false, true)) {
            val what = "$gen $failing $eraseToo"
            started(entry("a", 1, "kept"))
            val whole = file.readBytes()
            val replaced = File(dir, "active.replaced")
            if (failing == 0) { // stopped before the old log was gone
                log().begin(gen)
                replaced.writeBytes(whole)
            } else {
                var calls = 0
                assertThrows(IOException::class.java) { LogFile(dir, sync = { if (++calls == failing) throw IOException("EIO") }).begin(gen) }
            }
            if (eraseToo) {
                File(dir, "stuck/x").mkdirs()
                assertFalse(what, log().erase())
                File(dir, "stuck").deleteRecursively()
            }
            assertEquals(what, GEN to listOf("kept"), log().read())
            assertArrayEquals(what, whole, file.readBytes())
            stopped(what, whole.copyOf(whole.size - 1))
            assertTrue(what, log().erase())
        }
    }

    /** Without the random part of the names. */
    private fun names() = dir.list()!!.map { if (it.startsWith("complete-")) it.substringBefore('.') else it }.sorted()
    private fun marker() = dir.listFiles()!!.single { it.name.startsWith("complete-") }
    private fun stopped(what: String, broken: ByteArray) {
        file.writeBytes(broken)
        val names = names()
        val l = log()
        repeat(2) {
            assertTrue(what, l.info().damaged)
            damaged { l.read() }
            for (gen in listOf(GEN, "generation-2")) {
                damaged { l.append(gen, listOf(entry("n", 1, "next"))) }
                damaged { l.complete(gen) }
                damaged { l.begin(gen) }
            }
        }
        assertArrayEquals(what, broken, file.readBytes())
        assertEquals(what, names, names())
    }

    /** No room halfway: the write puts down part of the bytes and fails; taking them back may fail too. */
    @Test
    fun anAppendThatFailsHalfwayLeavesNoRowAndTheNextWorks() {
        var fail: ((RandomAccessFile) -> Unit)? = null
        val l = LogFile(dir) { f, bytes ->
            fail?.let { f.write(bytes, 0, bytes.size / 2); it(f); throw IOException("ENOSPC") }
            f.write(bytes)
        }
        l.begin(GEN)
        l.append(GEN, listOf(entry("a", 1, "kept")))
        l.complete(GEN)
        val whole = file.readBytes()
        val rows = listOf(entry("b", 1, "lost"), entry("c", 1, "lost"))

        fail = {}
        assertThrows(IOException::class.java) { l.append(GEN, rows) }
        assertArrayEquals("taken back at once", whole, file.readBytes())

        fail = { it.close() } // now setLength fails as well
        assertThrows(IOException::class.java) { l.append(GEN, rows) }
        assertTrue("the half is still there", file.length() > whole.size)
        fail = null
        for (at in listOf(l, log())) {
            assertEquals(GEN to listOf("kept"), at.read())
            at.append(GEN, listOf(entry("a", 1, "kept")))
            assertEquals(GEN to listOf("kept"), log().read())
        }
        assertArrayEquals(whole, file.readBytes().copyOf(whole.size))
    }

    /** A begin that fails leaves the old log. */
    @Test
    fun aBeginThatFailsKeepsTheOldLog() {
        started(entry("a", 1, "kept"))
        File(dir, "active.tmp/x").mkdirs()
        assertThrows(IOException::class.java) { log().begin("generation-2") }
        assertEquals(GEN to listOf("kept"), log().read())
    }

    /** The new file is in place, but the disk does not confirm its name: the old log is back, or none if there was none. */
    @Test
    fun aBeginWhoseNamesAreNotSyncedPutsTheOldLogBack() {
        for (failing in 1..3) {
            var calls = 0
            fun failingSync() = LogFile(dir, sync = { if (++calls == failing) throw IOException("EIO") })
            assertThrows(IOException::class.java) { failingSync().begin(GEN) }
            assertEquals("$failing", null, log().info().gen)
            val whole = started(entry("a", 1, "kept")).let { file.readBytes() }
            calls = 0
            val l = failingSync()
            assertThrows(IOException::class.java) { l.begin("generation-2") }
            assertArrayEquals("$failing", whole, file.readBytes())
            assertEquals("$failing", listOf("active", "complete-$GEN"), names())
            assertEquals("$failing", 1, l.append(GEN, listOf(entry("b", 1, "next"))))
            assertEquals("$failing", GEN to listOf("kept", "next"), log().read())
            assertTrue(log().erase())
        }
    }

    /** Not even taking it back works: no op answers until it does, in this process or after a restart. */
    @Test
    fun aBeginThatCannotBeTakenBackYetStopsEveryOp() {
        for (restart in listOf(false, true)) {
            started(entry("a", 1, "kept"))
            var fail = true
            // A folder nobody can write in: the rename back fails too.
            val l = LogFile(dir, sync = { if (fail) { assertTrue(dir.setWritable(false)); throw IOException("EIO") } })
            assertThrows(IOException::class.java) { l.begin("generation-2") }
            fail = false
            val at = if (restart) log() else l
            repeat(2) {
                assertThrows(IOException::class.java) { at.info() }
                assertThrows(IOException::class.java) { at.read() }
                for (gen in listOf(GEN, "generation-2")) {
                    assertThrows(IOException::class.java) { at.append(gen, listOf(entry("n", 1, "x"))) }
                    assertThrows(IOException::class.java) { at.begin(gen) }
                }
            }
            assertTrue(dir.setWritable(true))
            assertEquals("$restart", GEN to listOf("kept"), at.read())
            assertEquals("$restart", listOf("active", "complete-$GEN"), names())
        }
    }

    /** S4: "done" and a begin wait for the disk. Linux takes writes to /dev/null and refuses to sync it, so only code that syncs fails there. */
    @Test
    fun nothingIsAnsweredWithoutASync() {
        val nowhere = File("/dev/null")
        @Suppress("UNCHECKED_CAST")
        val write = LogFile::class.java.getDeclaredField("write").apply { isAccessible = true }.get(log()) as (RandomAccessFile, ByteArray) -> Unit
        RandomAccessFile(nowhere, "rw").use { f -> assertThrows(SyncFailedException::class.java) { write(f, ByteArray(10)) } }

        // A rewrite writes its file with the same function.
        val l = started(entry("a", 1, "kept")) // has looked for a leftover active.tmp already
        Files.createSymbolicLink(File(dir, "active.tmp").toPath(), nowhere.toPath())
        assertThrows(SyncFailedException::class.java) { l.begin("generation-2") }
        assertEquals(GEN to listOf("kept"), log().read())
    }

    /** A file a newer app wrote: not damaged, not a log to replace; no op touches it but an erase. */
    @Test
    fun aNewerFormatIsLeftAlone() {
        started(entry("a", 1, "x"))
        val bytes = file.readBytes()
        val size = ByteBuffer.wrap(bytes).getInt(5)
        bytes[13] = 2 // the first payload byte of the first record, and its check number again
        val sum = CRC32().apply { update(bytes, 4, 5); update(bytes, 13, size) }.value.toInt()
        ByteBuffer.wrap(bytes).putInt(9, sum)
        file.writeBytes(bytes)
        val l = log()
        val ops = listOf<() -> Unit>({ l.info() }, { l.read() }, { l.append(GEN, listOf(entry("b", 1, "x"))) }, { l.complete(GEN) }, { l.begin("generation-2") })
        for (op in ops) assertEquals(IOException::class.java, assertThrows(IOException::class.java) { op() }.javaClass)
        assertArrayEquals(bytes, file.readBytes())
        assertTrue(l.erase())
    }

    /** What a stop or a power loss leaves between the steps of a begin. */
    @Test
    fun aBeginStoppedAnywhereLeavesTheOldLogOrTheNewOne() {
        started(entry("a", 1, "kept"))
        val replaced = File(dir, "active.replaced")
        assertTrue(file.renameTo(replaced)) // between the two renames
        assertEquals(GEN to listOf("kept"), log().read())
        assertFalse(replaced.exists())
        val old = file.readBytes()
        log().begin("generation-2")
        replaced.writeBytes(old) // the new one is there, not yet confirmed
        assertEquals(GEN to listOf("kept"), log().read())
        assertEquals(listOf("active", "complete-$GEN"), names())
        // An erase that fails leaves the one that counts.
        replaced.writeBytes(old)
        file.delete()
        File(dir, "stuck/x").mkdirs()
        assertFalse(log().erase())
        assertArrayEquals(old, replaced.readBytes())
        File(dir, "stuck").deleteRecursively()
        assertTrue(log().erase())
        assertFalse(dir.exists())
    }

    /** "Done" in a new log waits until the disk knows that the old one is gone: a power loss would bring it back. */
    @Test
    fun theFirstAppendWaitsForTheNamesOnTheDisk() {
        started(entry("a", 1, "old"))
        var calls = 0
        val l = LogFile(dir, sync = { if (++calls == 4) throw IOException("EIO") }) // three are begin's own
        l.begin("generation-2")
        val empty = file.readBytes()
        assertThrows(IOException::class.java) { l.append("generation-2", listOf(entry("b", 1, "x"))) }
        assertArrayEquals(empty, file.readBytes())
        repeat(3) { l.append("generation-2", listOf(entry("b", 1, "x"))) }
        assertEquals("once is enough", 5, calls)
    }

    /** A begin replaces the active file only (med-4kmt.14.2 keeps old logs beside it); an erase takes them all. */
    @Test
    fun aBeginLeavesTheOtherFilesAlone() {
        val l = started(entry("a", 1, "x"))
        val beside = File(dir, "beside").apply { writeText("kept") }
        l.begin("generation-2")
        assertEquals("kept", beside.readText())
        assertTrue(l.erase())
        assertFalse(dir.exists())
    }

    @Test
    fun eraseLeavesNothingOrSaysSo() {
        assertTrue("no log", log().erase())
        val l = started(entry("a", 1, "x"))
        File(dir, "active.tmp").writeText("left by a stop")
        assertTrue(l.erase())
        assertFalse(dir.exists())
        assertEquals(null, l.info().gen)
        refused("wrong generation") { l.append(GEN, listOf(entry("b", 1, "x"))) }
        started()
        File(dir, "stuck/x").mkdirs() // a directory with something in it: File.delete() refuses it, root or not
        assertFalse(log().erase())
        File(dir, "stuck").deleteRecursively()
        assertTrue(log().erase())
    }

    /** S9: "erase failed" leaves the log byte for byte, with its mark, also one nobody can open. */
    @Test
    fun anEraseThatFailsLeavesTheLogAsItWas() {
        for (fault in listOf("nothing can be deleted", "no sync")) for (from in listOf("active", "active.replaced")) for (log in listOf("whole", "damaged", "unreadable")) {
            val at = "$fault, $from, $log"
            started(entry("a", 1, "kept"))
            if (log == "damaged") file.writeBytes(file.readBytes().also { it[20] = (it[20] + 1).toByte() })
            val bytes = file.readBytes()
            val names = dir.list()!!.sorted()
            file.renameTo(File(dir, from))
            val there = File(dir, from)
            if (log == "unreadable") assertTrue(there.setReadable(false))
            var fail = true
            val l = LogFile(dir, sync = { if (fail && fault == "no sync") throw IOException("EIO") })
            if (fault != "no sync") assertTrue(dir.setWritable(false))
            assertFalse(at, l.erase())
            fail = false
            assertTrue(dir.setWritable(true))
            assertTrue(there.setReadable(true))
            assertArrayEquals(at, bytes, there.readBytes())
            for (again in listOf(l, log())) if (log == "damaged") damaged { again.read() } else assertEquals(at, GEN to listOf("kept"), again.read())
            assertEquals(at, names, dir.list()!!.sorted())
            assertTrue(at, log().erase())
            assertFalse(at, dir.exists())
        }
    }

    /** The one failure that can't come first: the log is deleted and the disk does not confirm it. Never a success. */
    @Test
    fun anEraseTheDiskDoesNotConfirmIsNotDone() {
        for (failing in 2..3) {
            started(entry("a", 1, "x"))
            var calls = 0
            val l = LogFile(dir, sync = { if (++calls == failing) throw IOException("EIO") })
            assertThrows(IOException::class.java) { l.erase() }
            assertFalse(file.exists())
            assertEquals(null, l.info().gen)
            assertTrue("the next try confirms it", l.erase())
            assertTrue(calls > failing)
            assertFalse(dir.exists())
        }
        started() // and a new log can start
    }

    /** A kill or a power loss anywhere in an erase: as long as the log can come back, its mark is there too. */
    @Test
    fun theMarkOutlivesTheLog() {
        for (from in listOf("active", "active.replaced")) {
            started(entry("a", 1, "x"))
            val there = File(dir, from)
            file.renameTo(there)
            val seen = mutableListOf<List<Boolean>>()
            val l = LogFile(dir, sync = { seen += listOf(there.exists(), dir.exists() && names().contains("complete-$GEN")) })
            assertTrue(l.erase())
            assertEquals(from, listOf(listOf(true, true), listOf(false, true), listOf(false, false)), seen)
        }
    }

    /** The folder itself can't be deleted: no file is in it, so the erase is done. */
    @Test
    fun anEmptyFolderMayStay() {
        started(entry("a", 1, "x"))
        assertTrue(dir.parentFile!!.setWritable(false))
        assertTrue(log().erase())
        assertTrue(dir.parentFile!!.setWritable(true))
        assertEquals(emptyList<String>(), dir.list()!!.toList())
        assertEquals(null, log().info().gen)
    }

    // MARK: shell half 2 (bd med-4kmt.14.2)

    private fun onDisk(text: String) = dir.walk().filter { it.isFile && String(it.readBytes(), Charsets.ISO_8859_1).contains(text) }.map { it.name }.toList()

    /** Acceptance 1 and 2: the content of a deleted entry is gone at the next start, its delete entry stays, once. */
    @Test
    fun aDeletedEntrysContentIsGoneAtTheNextStart() {
        for (complete in listOf(true, false)) {
            log().run { begin(GEN); if (complete) complete(GEN) }
            log().append(GEN, listOf(entry("a", 1, "SECRET-1"), entry("b", 1, "stays")) + List(20) { entry("n$it", 1, "other") })
            log().append(GEN, listOf(entry("a", 2, "tombstone", del = true)))
            assertEquals(listOf("active"), onDisk("SECRET-1"))
            File(dir, "active.tmp").writeText("SECRET-1, left by a stop")
            val l = log()
            val info = l.info()
            assertEquals(emptyList<String>(), onDisk("SECRET-1"))
            assertEquals(LogFile.State(GEN, complete, false, file.length(), 22, "tombstonestays".length + 100L), info)
            val clean = file.readBytes()
            assertEquals("no second rewrite", info, log().info())
            assertArrayEquals(clean, file.readBytes())
            for (at in listOf(l, log())) at.append(GEN, listOf(entry("c", 1, "next")))
            log().complete(GEN)
            assertEquals(setOf("tombstone", "stays", "other", "next"), log().read().second.toSet())
            assertTrue(log().erase())
        }
    }

    /** S12: what a row with [LogFile.Entry.clean] replaced is gone at the next start; the mark survives that, and causes no second rewrite. */
    @Test
    fun whatACleanRowReplacesIsGoneAtTheNextStart() {
        fun note(ts: Int, body: String, clean: Boolean = true) = LogFile.Entry("a", "note", ts.toDouble(), false, body, clean)
        started(*Array(20) { entry("n$it", 1, "other") })
        log().append(GEN, listOf(note(1, "SECRET-1")))
        fun rests(what: String) { // no start rewrites it
            val before = file.readBytes()
            repeat(2) { log().info() }
            assertArrayEquals(what, before, file.readBytes())
        }
        rests("nothing older")
        log().append(GEN, listOf(note(3, "edited")))
        log().info()
        assertEquals(emptyList<String>(), onDisk("SECRET-1"))
        rests("after the rewrite")
        // Still clean after the rewrite: also what comes in later with an older stamp goes.
        log().append(GEN, listOf(note(2, "SECRET-2", clean = false)))
        log().info()
        assertEquals(emptyList<String>(), onDisk("SECRET-2"))
        // Sent again, the same stamp: one more rewrite, the entry stays once.
        val size = file.length()
        log().append(GEN, listOf(note(3, "edited")))
        log().info()
        assertEquals(size, file.length())
        rests("sent again")
        assertEquals(List(20) { "other" } + "edited", log().read().second.sortedByDescending { it })
        // Replaced by a row without the mark: as every other edit.
        log().append(GEN, listOf(note(4, "plain", clean = false)))
        rests("no mark")
        assertEquals(listOf("active"), onDisk("edited"))
    }

    /** A row with a flag this app does not know: a newer format, no damage; no op touches the file but an erase. */
    @Test
    fun anUnknownFlagIsANewerFormat() {
        for (flags in listOf(4, 7, 128)) {
            started(entry("a", 1, "x"))
            val from = file.length().toInt()
            log().append(GEN, listOf(entry("b", 1, "x")))
            val bytes = file.readBytes()
            val size = ByteBuffer.wrap(bytes).getInt(from + 5)
            bytes[from + 13 + 8] = flags.toByte() // behind the stamp
            val sum = CRC32().apply { update(bytes, from + 4, 5); update(bytes, from + 13, size) }.value.toInt()
            ByteBuffer.wrap(bytes).putInt(from + 9, sum)
            file.writeBytes(bytes)
            val l = log()
            for (op in listOf<() -> Unit>({ l.info() }, { l.read() }, { l.append(GEN, listOf(entry("c", 1, "x"))) }, { l.begin("generation-2") }))
                assertEquals("$flags", IOException::class.java, assertThrows(IOException::class.java) { op() }.javaClass)
            assertArrayEquals(bytes, file.readBytes())
            assertTrue(l.erase())
        }
    }

    /** An older delete entry under a newer content entry is no reason; nor is what comes in with an older stamp, unless it's deleted. */
    @Test
    fun onlyADeletedEntryOrMoreThanHalfIsAReason() {
        fun rewritten(vararg rows: LogFile.Entry): Boolean {
            started(*Array(6) { entry("n$it", 1, "x".repeat(100)) })
            log().append(GEN, rows.toList())
            val before = file.length()
            val read = log().read()
            assertEquals(read.second.sorted(), log().read().second.sorted())
            return file.length() < before
        }
        assertFalse("a lone delete entry", rewritten(entry("a", 1, "", del = true)))
        assertFalse("written again after a delete", rewritten(entry("a", 1, "", del = true), entry("a", 2, "x")))
        assertTrue("the older one came later", rewritten(entry("a", 2, "", del = true), entry("a", 1, "x")))
        fun again(n: Int) = Array(n) { entry("n0", 2 + it, "y".repeat(100)) }
        assertFalse("less than half", rewritten(*again(5)))
        assertTrue("more than half", rewritten(*again(9)))
    }

    /** No room, or a rename that fails: the old file stays, byte for byte, every op works, the next start does it. */
    @Test
    fun aRewriteThatFailsLeavesTheOldFile() {
        started(entry("a", 1, "SECRET-1"), entry("a", 2, "", del = true), entry("b", 1, "b"))
        val before = file.readBytes()
        File(dir, "active.tmp/x").mkdirs()
        val l = log()
        assertEquals(GEN to listOf("", "b"), l.read())
        assertTrue(l.trouble!!.startsWith("rewrite failed "))
        assertArrayEquals(before, file.readBytes())
        l.append(GEN, listOf(entry("c", 1, "c")))
        File(dir, "active.tmp").deleteRecursively()
        assertEquals(GEN to listOf("", "b", "c"), l.read())
        assertEquals("once per start", listOf("active"), onDisk("SECRET-1"))
        assertEquals(setOf("", "b", "c"), log().read().second.toSet())
        assertEquals(emptyList<String>(), onDisk("SECRET-1"))
    }

    /** A power loss may undo the rename: "done" waits until the disk has confirmed it. */
    @Test
    fun anAppendAfterARewriteWaitsForItsName() {
        started(entry("a", 1, "x"), entry("a", 2, "", del = true))
        var fail = true
        val l = LogFile(dir, sync = { if (fail) throw IOException("EIO") })
        assertEquals(1, l.info().entries)
        assertThrows(IOException::class.java) { l.append(GEN, listOf(entry("b", 1, "b"))) }
        fail = false
        assertEquals(1, l.append(GEN, listOf(entry("b", 1, "b"))))
        assertEquals(setOf("", "b"), log().read().second.toSet())
    }

    /** Acceptance 5. */
    @Test
    fun whatCanBeReadOfADamagedLog() {
        started(entry("a", 1, "a1"), entry("b", 1, "b1"))
        log().append(GEN, listOf(entry("BROKEN", 1, "c1")))
        log().append(GEN, listOf(entry("a", 2, "a2"), entry("d", 1, "d1")))
        assertEquals("of a whole log: all of it", 4, log().read(damagedToo = true).second.size)
        val whole = file.readBytes()
        fun breakAt(text: String) = file.writeBytes(whole.copyOf().also { it[String(whole, Charsets.ISO_8859_1).indexOf(text)] = 0 })
        breakAt("BROKEN")
        val l = log()
        val info = l.info()
        assertEquals(LogFile.State(GEN, true, true, info.end, 3, 6), info)
        damaged { l.read() }
        damaged { l.append(GEN, listOf(entry("e", 1, "x"))) }
        damaged { l.complete(GEN) }
        repeat(2) { assertEquals(GEN to listOf("a2", "b1", "d1"), l.read(damagedToo = true)) }
        // The "complete" line itself: its file still tells. Without that one it never was complete.
        val tag = String(whole, Charsets.ISO_8859_1).let { it.substring(it.lastIndexOf("$GEN.")).take(GEN.length + 37) }
        file.writeBytes(whole.copyOf().also { it[String(whole, Charsets.ISO_8859_1).lastIndexOf(tag)] = 0 })
        assertTrue(log().info().run { complete && damaged })
        assertEquals(4, log().read(damagedToo = true).second.size)
        assertTrue(marker().delete())
        assertTrue(log().info().run { !complete && damaged })
        refused("not complete") { log().read(damagedToo = true) }
        file.writeBytes(ByteArray(0))
        assertEquals(LogFile.State(null, false, true, 0, 0, 0), log().info())
        refused("not complete") { log().read(damagedToo = true) }
    }

    /** The last answered append goes bad, or missing, while the app runs. At a start that is a stop's end and cut; here it was answered. */
    @Test
    fun anAnsweredEndThatGoesBadIsDamageNotAStopsEnd() {
        for (fault in listOf("bad", "missing")) for (readFirst in listOf(false, true)) {
            val at = "$fault, read first: $readFirst"
            val l = started(entry("a", 1, "kept"))
            l.append(GEN, listOf(entry("b", 1, "answered")))
            val whole = file.readBytes()
            file.writeBytes(if (fault == "bad") whole.copyOf().also { it[it.lastIndex] = 0 } else whole.copyOf(whole.size - 1))
            val now = file.readBytes()
            if (readFirst) damaged { l.read() }
            repeat(2) { assertTrue(at, l.info().run { complete && damaged }) }
            damaged { l.read() }
            damaged { l.append(GEN, listOf(entry("c", 1, "x"))) }
            damaged { l.complete(GEN) }
            damaged { l.begin("generation-2") }
            assertEquals(at, GEN to listOf("kept"), l.read(damagedToo = true))
            assertArrayEquals(at, now, file.readBytes())
            l.begin("generation-2", LogFile.ASIDE)
            assertTrue(at, l.info().run { gen == "generation-2" && !damaged })
            assertTrue(l.erase())
        }
    }

    private fun hurt() = dir.listFiles().orEmpty().filter { it.name.startsWith("damaged-") }
    /** A log whose last answered append [l] can't read any more. */
    private fun spoil(l: LogFile, fault: String) {
        l.begin(GEN)
        l.append(GEN, listOf(entry("a", 1, "kept")))
        l.complete(GEN)
        l.append(GEN, listOf(entry("b", 1, "answered")))
        val whole = file.readBytes()
        file.writeBytes(if (fault == "bad") whole.copyOf().also { it[it.lastIndex] = 0 } else whole.copyOf(whole.size - 1))
    }

    /** S11, acceptance 1 to 3: damage that was answered is still damage in a new process, and goes with its log only. */
    @Test
    fun answeredDamageStaysAfterARestart() {
        for (fault in listOf("bad", "missing")) for (how in listOf(LogFile.ASIDE, LogFile.KEEP)) {
            val at = "$fault, $how"
            val l = log()
            spoil(l, fault)
            val now = file.readBytes()
            assertTrue(at, l.info().damaged)
            fun stays() = repeat(2) {
                val next = log()
                assertTrue(at, next.info().run { gen == GEN && complete && damaged })
                damaged { next.read() }
                damaged { next.append(GEN, listOf(entry("c", 1, "x"))) }
                damaged { next.complete(GEN) }
                damaged { next.begin("generation-2") }
                assertEquals(at, GEN to listOf("kept"), next.read(damagedToo = true))
                assertArrayEquals(at, now, file.readBytes())
            }
            stays()
            // Stopped between the renames of a begin: the old log is back, and the mark is still its own.
            log().begin(GEN, LogFile.ASIDE)
            assertTrue(dir.listFiles()!!.single { it.name.startsWith("aside-") }.renameTo(File(dir, "active.replaced")))
            stays()
            // The mark is still there beside a new log, also of the same generation: not that one's.
            log().begin(GEN, how)
            assertEquals(at, 1, hurt().size)
            repeat(2) { assertFalse(at, log().info().damaged) }
            log().append(GEN, listOf(entry("a", 2, "new")))
            log().complete(GEN)
            assertEquals(at, GEN to listOf("new"), log().read())
            assertEquals(at, if (how == LogFile.KEEP) 1 else 0, hurt().size)
            assertTrue(at, log().erase())
            assertFalse(at, dir.exists())
            // An erase right after the damage.
            spoil(l, fault)
            assertTrue(at, l.info().damaged)
            assertEquals(at, 1, hurt().size)
            assertTrue(at, log().erase())
            assertFalse(at, dir.exists())
        }
    }

    /** Of an answered append whose last row went bad the others are read, in this run and later; of one nobody answered none. */
    @Test
    fun theWholeRowsOfAnAnsweredAppendAreReadTheOthersNever() {
        val rows = List(50) { entry("n$it", 1, "row $it") } + entry("a", 2, "newer") + entry("z", 1, "goes bad")
        val all = GEN to listOf("newer") + List(50) { "row $it" }
        for (fault in listOf("bad", "missing")) for (room in listOf(true, false)) {
            val at = "$fault, room: $room"
            val l = started(entry("a", 1, "older"))
            l.append(GEN, rows)
            val whole = file.readBytes()
            file.writeBytes(if (fault == "bad") whole.copyOf().also { it[it.lastIndex] = 0 } else whole.copyOf(whole.size - 1))
            val now = file.readBytes()
            assertTrue(dir.setWritable(room))
            try { damaged { l.read() } } finally { dir.setWritable(true) }
            assertEquals(at, if (room) 1 else 0, hurt().size)
            for (at2 in if (room) listOf(l, log(), log()) else listOf(l)) {
                assertTrue(at, at2.info().run { complete && damaged && entries == 51 })
                assertEquals(at, all, at2.read(damagedToo = true))
            }
            assertArrayEquals(at, now, file.readBytes())
            if (room) {
                // The same bytes without the mark: a stop's end.
                assertTrue(hurt().single().delete())
                assertEquals(at, 1, log().info().entries)
            }
            for (too in listOf(false, true)) assertEquals(at, GEN to listOf("older"), log().read(damagedToo = too))
            log().append(GEN, listOf(entry("c", 1, "next")))
            assertEquals(at, GEN to listOf("older", "next"), log().read())
            assertTrue(log().erase())
        }
    }

    /** What a failed append left behind an answered end that went bad was never answered: not read, in this run and later. */
    @Test
    fun rowsOfAFailedAppendBehindADamagedEndAreNeverRead() {
        // 1: its last row is torn; 0: all of it is in the file, only the sync failed.
        for (torn in listOf(1, 0)) for (room in listOf(true, false)) {
            val at = "torn: $torn, room: $room"
            var fail = false
            val l = LogFile(dir, write = { f, bytes ->
                if (fail) { f.write(bytes, 0, bytes.size - torn); f.close(); throw IOException("ENOSPC") } // now setLength fails as well
                f.write(bytes)
            })
            l.begin(GEN)
            l.append(GEN, listOf(entry("a", 1, "older")))
            l.complete(GEN)
            l.append(GEN, listOf(entry("b", 1, "answered"), entry("z", 1, "goes bad")))
            val end = file.length()
            RandomAccessFile(file, "rw").use { it.seek(end - 1); it.write(0) }
            fail = true
            assertThrows(IOException::class.java) { l.append(GEN, listOf(entry("a", 2, "refused"), entry("b", 2, "refused"), entry("c", 1, "refused"))) }
            assertTrue(at, file.length() > end)
            val now = file.readBytes()
            assertTrue(dir.setWritable(room))
            try { damaged { l.read() } } finally { dir.setWritable(true) }
            assertEquals(at, if (room) 1 else 0, hurt().size)
            for (at2 in if (room) listOf(l, log(), log()) else listOf(l)) {
                assertTrue(at, at2.info().run { complete && damaged && entries == 2 })
                assertEquals(at, GEN to listOf("older", "answered"), at2.read(damagedToo = true))
                damaged { at2.append(GEN, listOf(entry("d", 1, "x"))) }
            }
            assertArrayEquals(at, now, file.readBytes())
            assertTrue(log().erase())
        }
    }

    /** Only one that works ends the damage, whether it was noticed before or not, and also when its mark had no room. */
    @Test
    fun aFailedBeginKeepOrEraseDoesNotForgetTheDamage() {
        val ops = mapOf<String, (LogFile) -> Boolean>(
            "begin drop" to { it.begin("generation-2"); true },
            "begin aside" to { it.begin("generation-2", LogFile.ASIDE); true },
            "begin keep" to { it.begin("generation-2", LogFile.KEEP); true },
            "keep" to { it.keep(); true },
            "erase" to { it.erase() },
        )
        for (fault in listOf("bad", "missing")) for (before in listOf("unnoticed", "noticed", "no room")) for ((op, run) in ops) {
            if (op == "begin drop" && before != "unnoticed") continue // refused, see above
            val at = "$fault, $before, $op"
            var fail = false
            val l = LogFile(dir, sync = { if (fail) throw IOException("EIO") })
            spoil(l, fault)
            val now = file.readBytes()
            if (before != "unnoticed") {
                assertTrue(dir.setWritable(before == "noticed"))
                try { assertTrue(at, l.info().damaged) } finally { dir.setWritable(true) }
            }
            fail = true
            assertFalse(at, runCatching { run(l) }.getOrDefault(false))
            fail = false
            for (at2 in listOf(l, log(), log())) {
                assertTrue(at, at2.info().run { gen == GEN && complete && damaged })
                damaged { at2.append(GEN, listOf(entry("c", 1, "x"))) }
                assertEquals(at, GEN to listOf("kept"), at2.read(damagedToo = true))
                assertArrayEquals(at, now, file.readBytes())
            }
            if (op != "begin drop") assertTrue(at, run(l)) else l.begin("generation-2", LogFile.ASIDE)
            for (at2 in listOf(l, log())) assertFalse(at, at2.info().damaged)
            assertTrue(at, l.erase())
        }
    }

    /** The mark is on the disk before the answer: a process that starts after a stop in between finds the damage. */
    @Test
    fun aStopBetweenTheMarkAndTheAnswer() {
        for (fault in listOf("bad", "missing")) {
            var next: LogFile.State? = null
            val l = LogFile(dir, sync = { if (hurt().isNotEmpty()) next = log().info() })
            spoil(l, fault)
            assertEquals(null, next)
            damaged { l.read() }
            assertTrue(fault, next!!.damaged)
            assertTrue(l.erase())
        }
    }

    /** Acceptance 4 and 5: damage no process answered, or without room for its mark, is a stop's end for the next one. */
    @Test
    fun withoutTheMarkTheNextStartCuts() {
        for (fault in listOf("bad", "missing")) for (seen in listOf(false, true)) {
            val at = "$fault, seen: $seen"
            val l = log()
            spoil(l, fault)
            if (seen) {
                assertTrue(dir.setWritable(false))
                try { assertTrue(at, l.info().damaged) } finally { dir.setWritable(true) }
                assertTrue(at, l.trouble!!.startsWith("damage not kept "))
                damaged { l.append(GEN, listOf(entry("c", 1, "x"))) }
            }
            assertEquals(at, emptyList<File>(), hurt())
            assertEquals(at, GEN to listOf("kept"), log().read())
            log().append(GEN, listOf(entry("c", 1, "next")))
            assertEquals(at, GEN to listOf("kept", "next"), log().read())
            assertTrue(log().erase())
        }
    }

    /** Acceptance 6: the old log, whole or damaged, stays until the new one is complete; a stop before changes nothing. */
    @Test
    fun aLogSetAsideGoesWhenTheNewOneIsComplete() {
        for (broken in listOf(false, true)) for (stopped in listOf(false, true)) {
            started(entry("a", 1, "OLD-LOG"))
            if (broken) file.writeBytes(file.readBytes().also { it[20] = 0 })
            log().begin("generation-2", LogFile.ASIDE)
            log().append("generation-2", listOf(entry("b", 1, "b")))
            assertEquals(1, onDisk("OLD-LOG").size)
            log().begin("generation-3") // the fill was stopped
            log().append("generation-3", listOf(entry("b", 1, "b")))
            assertEquals(1, onDisk("OLD-LOG").size)
            assertEquals("not a kept one", 0, log().kept())
            if (stopped) {
                val aside = dir.listFiles()!!.single { it.name.startsWith("aside-") }
                val bytes = aside.readBytes()
                log().complete("generation-3")
                aside.writeBytes(bytes) // stopped right before it was deleted
                log().info()
            } else log().complete("generation-3")
            assertEquals(emptyList<String>(), onDisk("OLD-LOG"))
            assertEquals("generation-3" to listOf("b"), log().read())
            assertEquals(listOf("active", "complete-generation-3"), names())
            assertTrue(log().erase())
        }
    }

    /**
     * A power loss during an append nobody was told is done: its later rows reached the disk, its first row or
     * the block it starts in did not. The log counts as damaged, every answered row can be read, and it is set
     * aside for a new one.
     */
    @Test
    fun aHoleInTheLastAppendEndsInANewLog() {
        started(entry("a", 1, "a".repeat(3000)), entry("b", 1, "answered"))
        val from = file.length().toInt()
        log().append(GEN, List(5) { entry("n$it", 1, "$it".repeat(3000)) })
        val whole = file.readBytes()
        val mark = marker().name
        val block = from / 4096 * 4096 + 4096 // the first one that holds nothing answered
        for ((i, hole) in listOf(from until from + 3000, block until block + 4096).withIndex()) {
            assertTrue(log().erase())
            assertTrue(dir.mkdirs())
            assertTrue(File(dir, mark).createNewFile())
            file.writeBytes(whole.copyOf().also { it.fill(0, hole.first, hole.last + 1) })
            assertTrue("$i", log().info().run { complete && damaged })
            assertTrue("$i", log().read(damagedToo = true).second.containsAll(listOf("a".repeat(3000), "answered")))
            damaged { log().append(GEN, listOf(entry("c", 1, "x"))) }
            log().begin("generation-2", LogFile.ASIDE)
            log().append("generation-2", listOf(entry("a", 1, "from the store")))
            log().complete("generation-2")
            assertEquals("$i", "generation-2" to listOf("from the store"), log().read())
            assertEquals("$i", listOf("active", "complete-generation-2"), names())
        }
    }

    /** Acceptance 6: kept logs are never replaced, whatever comes after, byte for byte and with what told that they were complete. */
    @Test
    fun keptLogsStayUntilAnErase() {
        started(entry("a", 1, "first"))
        val first = file.readBytes()
        log().begin("generation-2", LogFile.KEEP)
        assertEquals(1, log().kept())
        log().begin("generation-3") // stopped during the fill
        log().append("generation-3", listOf(entry("b", 1, "second")))
        log().complete("generation-3")
        file.writeBytes(file.readBytes().also { it[20] = 0 }) // damaged
        val second = file.readBytes()
        log().begin("generation-4", LogFile.KEEP)
        log().append("generation-4", listOf(entry("c", 1, "third")))
        val third = file.readBytes()
        val l = log()
        l.keep()
        assertEquals(LogFile.State(null, false, false, 0, 0, 0), l.info())
        refused("wrong generation") { l.append("generation-4", listOf(entry("d", 1, "x"))) }
        l.keep() // no log: nothing to keep
        l.begin(GEN, LogFile.KEEP)
        assertEquals(3, l.kept())
        log().append(GEN, listOf(entry("d", 1, "x")))
        log().begin(GEN, LogFile.ASIDE)
        log().complete(GEN)
        val kept = dir.listFiles()!!.filter { it.name.startsWith("keep-") }.map { it.readBytes().toList() }.toSet()
        assertEquals(setOf(first, second, third).map { it.toList() }.toSet(), kept)
        assertEquals(3, names().count { it.startsWith("complete-") })
        assertTrue(log().erase())
        assertFalse(dir.exists())
    }

    /**
     * Set aside damaged, the new log's fill cut short, then the database lost: Start new, or a begin that keeps,
     * keeps the old log too (B5a), with what told that it was complete, also after a stop between two renames.
     */
    @Test
    fun aLogSetAsideIsKeptWithTheActiveOne() {
        fun kept() = dir.listFiles()!!.filter { it.name.startsWith("keep-") }.map { it.readBytes().toList() }.toSet()
        for (active in listOf(true, false)) for (begin in listOf(false, true)) for (stopped in listOf(false, true)) {
            val case = "active $active, begin $begin, stopped $stopped"
            started(entry("a", 1, "OLD-LOG"))
            val mark = marker()
            file.writeBytes(file.readBytes().also { it[20] = 0 })
            val logs = mutableSetOf(file.readBytes().toList())
            for (g in listOf("generation-2", "generation-3")) { // both fills cut short
                log().begin(g, LogFile.ASIDE)
                log().append(g, listOf(entry("b", 1, g)))
                logs += file.readBytes().toList()
            }
            if (!active) {
                logs -= file.readBytes().toList()
                assertTrue(file.delete())
            }
            val aside = dir.listFiles()!!.filter { it.name.startsWith("aside-") }
            assertEquals(case, 2, aside.size)
            val first = File(dir, aside[0].name.replace("aside-", "keep-"))
            if (stopped) assertTrue(aside[0].renameTo(first))
            else {
                // One that can't be renamed: an error, and the active log hasn't moved, so none can complete over the rest.
                assertTrue(File(first, "in the way").mkdirs())
                assertThrows(case, IOException::class.java) { if (begin) log().begin("generation-4", LogFile.KEEP) else log().keep() }
                assertEquals(case, active, file.exists())
                assertTrue(first.deleteRecursively())
            }
            if (begin) log().begin("generation-4", LogFile.KEEP) else {
                log().keep()
                log().begin("generation-4")
            }
            assertEquals(case, logs.size, log().kept())
            log().append("generation-4", listOf(entry("c", 1, "new")))
            log().complete("generation-4")
            log().info()
            assertEquals(case, logs.size, log().kept())
            assertEquals(case, logs, kept())
            assertTrue(case, mark.exists())
            assertEquals(case, "generation-4" to listOf("new"), log().read())
            assertTrue(log().erase())
        }
    }

    /** A power loss right after the answer: every name is on the disk as it was answered. A rename after the last sync could be undone. */
    @Test
    fun whatIsKeptIsOnTheDiskBeforeTheAnswer() {
        var synced = emptySet<String>()
        fun l() = LogFile(dir, sync = { synced = dir.list()!!.toSet() })
        for (how in listOf(LogFile.KEEP, LogFile.ASIDE)) {
            started(entry("a", 1, "old"))
            l().begin("generation-2", how)
            assertEquals(how, dir.list()!!.toSet(), synced)
            assertEquals(how, 1, synced.count { it.startsWith("$how-") })
            l().keep() // also what was set aside
            assertEquals(how, dir.list()!!.toSet(), synced)
            assertEquals(how, 2, synced.count { it.startsWith("keep-") })
            assertTrue(log().erase())
        }
    }

    /** A begin that keeps, or a keep, that fails: the old log is the active one, and nothing counts as kept. */
    @Test
    fun aKeepThatFailsKeepsTheOldLogActive() {
        started(entry("a", 1, "old"))
        val bytes = file.readBytes()
        for (how in listOf(LogFile.KEEP, LogFile.ASIDE)) for (failing in 1..4) {
            var calls = 0
            val l = LogFile(dir, sync = { if (++calls == failing) throw IOException("EIO") })
            assertThrows(IOException::class.java) { l.begin("generation-2", how) }
            assertArrayEquals(bytes, file.readBytes())
        }
        for (failing in 1..2) {
            var calls = 0
            val l = LogFile(dir, sync = { if (++calls == failing) throw IOException("EIO") })
            assertThrows(IOException::class.java) { l.keep() }
            assertArrayEquals(bytes, file.readBytes())
            assertEquals(GEN to listOf("old"), l.read())
        }
        assertEquals(listOf("active", "complete-$GEN"), names())
        // Nobody can read it: kept all the same.
        assertTrue(file.setReadable(false))
        log().keep()
        assertEquals(1, log().kept())
        assertTrue(log().erase())
    }

    /** Acceptance 4: a real process, killed 200 times while it appends and rewrites. */
    @Test
    fun killedTwoHundredTimesDuringARewrite() {
        log().begin(GEN)
        log().complete(GEN)
        log().append(GEN, LogRewriter.batch(0))
        val random = Random(2)
        var next = 1
        var during = 0
        repeat(200) { round ->
            val child = process(LogRewriter::class.java, "$next")
            val out = child.inputStream.bufferedReader()
            val pid = out.readLine()
            var done = out.readLine().toInt()
            Thread.sleep(random.nextLong(30))
            assertEquals(0, ProcessBuilder("kill", "-9", pid).start().waitFor())
            out.forEachLine { done = it.toInt() }
            assertEquals("round $round: ended by the kill", 128 + 9, child.waitFor())
            if (File(dir, "active.tmp").exists()) during++
            val l = log()
            val (gen, bodies) = l.read()
            assertTrue(l.info().run { complete && !damaged })
            assertEquals(GEN, gen)
            assertEquals("round $round", LogRewriter.ROWS, bodies.size)
            val last = bodies.map { it.substringBefore(':').toInt() }.distinct().single()
            assertTrue("round $round: done $done, on disk $last", last in done..done + 1)
            next = last + 1
        }
        println("LogFileTest: 200 kills, $during while the new file was written")
        assertTrue("no kill met a rewrite", during > 0)
    }

    private fun process(main: Class<*>, arg: String): Process {
        val classes = listOf(LogFile::class.java, main, Unit::class.java)
            .map { File(it.protectionDomain!!.codeSource.location.toURI()).path }.distinct().joinToString(File.pathSeparator)
        val java = File(System.getProperty("java.home"), "bin/java").path
        return ProcessBuilder(java, "-cp", classes, main.name, dir.path, arg).redirectError(ProcessBuilder.Redirect.INHERIT).start()
    }

    /** Acceptance 2: a real process, killed 200 times while it appends. */
    @Test
    fun killedTwoHundredTimes() {
        val random = Random(1)
        var next = 0
        var stopped = 0
        repeat(200) { round ->
            if (round % 10 == 0) {
                log().begin(GEN)
                log().complete(GEN)
                next = 0
            }
            val child = process(LogWriter::class.java, "$next")
            val out = child.inputStream.bufferedReader()
            val pid = out.readLine()
            var done = next - 1
            repeat(1 + random.nextInt(4)) { done = out.readLine().toInt() }
            // Not Process.destroyForcibly: it closes the pipe, and with it the last answers.
            assertEquals(0, ProcessBuilder("kill", "-9", pid).start().waitFor())
            out.forEachLine { done = it.toInt() }
            assertEquals("round $round: ended by the kill", 128 + 9, child.waitFor())

            val got = log().read().second.groupingBy { it.substringBefore(':').toInt() }.eachCount()
            val last = got.keys.max()
            assertEquals("round $round: every append is whole", (0..last).associateWith { LogWriter.ROWS }, got)
            assertTrue("round $round: done $done, on disk $last", last in done..done + 1)
            if (last > done) stopped++
            next = last + 1
            log().append(GEN, LogWriter.batch(next))
            assertEquals("round $round: the next append", (next + 1) * LogWriter.ROWS, log().read().second.size)
            next++
        }
        println("LogFileTest: 200 kills, $stopped after the write and before its answer")
    }

    private companion object {
        const val GEN = LogWriter.GEN
    }
}

/** As [LogWriter], but every append replaces all rows, and every second one is followed by a start that rewrites. */
internal object LogRewriter {
    const val ROWS = 100
    fun batch(n: Int) = List(ROWS) { LogFile.Entry("$it", "t", n.toDouble(), false, "$n:" + "x".repeat(4000)) }

    @JvmStatic
    fun main(args: Array<String>) {
        println(File("/proc/self").canonicalFile.name)
        var n = args[1].toInt()
        while (true) {
            val log = LogFile(File(args[0]))
            repeat(2) {
                log.append(LogWriter.GEN, batch(n))
                println(n++)
            }
        }
    }
}

/** The process [LogFileTest.killedTwoHundredTimes] kills: its pid, then one line per append answered. */
internal object LogWriter {
    const val GEN = "generation-1"
    const val ROWS = 3
    fun batch(n: Int) = List(ROWS) { LogFile.Entry("$n/$it", "t", 1.0, false, "$n:" + "x".repeat(1000)) }

    @JvmStatic
    fun main(args: Array<String>) {
        println(File("/proc/self").canonicalFile.name)
        val log = LogFile(File(args[0]))
        var n = args[1].toInt()
        while (true) {
            log.append(GEN, batch(n))
            println(n++)
        }
    }
}
