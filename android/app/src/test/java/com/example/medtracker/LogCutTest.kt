package com.example.medtracker

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.content.pm.PackageInfo
import android.os.UserManager
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.objectweb.asm.ClassReader
import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.ClassWriter
import org.objectweb.asm.Label
import org.objectweb.asm.MethodVisitor
import org.objectweb.asm.Opcodes
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.shadows.ShadowWebView
import java.io.File
import java.io.FileDescriptor
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.AccessDeniedException
import java.nio.file.OpenOption
import java.nio.file.Path
import java.nio.file.StandardOpenOption
import java.time.Duration
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread
import javax.xml.parsers.DocumentBuilderFactory
import org.w3c.dom.Element
import org.junit.Assume.assumeTrue

private const val CHANNEL = "java/nio/channels/FileChannel"

/**
 * bd med-4kmt.13. The files and answers in resources/leveldb-log come from android/qa/leveldb-log-cases.mjs;
 * its rule (leveldb-log.mjs) is right by definition, LogCut must answer the same.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class LogCutTest {
    private val c: Application = RuntimeEnvironment.getApplication()
    private val dir = File(c.dataDir, LogCut.DIR)

    private fun res(name: String) = javaClass.getResourceAsStream("/leveldb-log/$name")!!.use { it.readBytes() }
    private val half = res("hand-content-half.bin") // 224 bytes, cut to 164
    private val aside = c.noBackupFilesDir
    private val blobs = File(dir.path.replace(".leveldb", ".blob"))
    private val block = res("hand-clean-block-end.bin") // one whole record, exactly 32 KB

    private fun put(name: String, bytes: ByteArray) = File(dir, name).apply { writeBytes(bytes); setLastModified(1_600_000_000_000) }
    /** Every file with its bytes and time: what the cut may not change. */
    private fun state() = dir.listFiles()!!.associate { it.name to ((if (it.isDirectory) it.list()!!.toList() else it.readBytes().toList()) to it.lastModified()) }
    private fun lines(file: String = "log") = (c.getSharedPreferences("diag", Context.MODE_PRIVATE).getString("log", "") ?: "").lines().filter { "shell $file cut" in it }
    private fun webView(version: String?) = ShadowWebView.setCurrentWebViewPackage(version?.let { PackageInfo().apply { packageName = "w"; versionName = it } })

    /** A new process. */
    @Before
    fun fresh() {
        LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
        dir.deleteRecursively()
        dir.mkdirs()
        blobs.deleteRecursively()
        put("LOCK", ByteArray(0))
        webView("113.0.5672.136")
    }

    @Before
    @After
    fun nothingSetAside() {
        aside.listFiles()!!.forEach { it.deleteRecursively() }
    }

    @After
    fun noWebViewPackage() {
        webView(null)
        AppRestart.carried = null
    }

    @Test
    fun everyFileGetsTheScriptsAnswerAndNothingElseInTheFolderChanges() {
        val cases = JSONArray(String(res("cases.json")))
        assertTrue("${cases.length()}", cases.length() >= 70)
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val file = case.getString("file")
            val bytes = res(file)
            assertEquals(file, case.getInt("bytes"), bytes.size)
            dir.deleteRecursively()
            dir.mkdirs()
            put("000007.log", bytes)
            for (other in listOf("000006.log", "MANIFEST-000001", "000005.ldb", "LOCK", "LOG", "LOG.old")) put(other, half)
            put("CURRENT", "MANIFEST-000001\n".toByteArray())
            val before = state()

            val said = LogCut.cutIn(dir)

            // The repair comes after both files were read ([aRefusedWrite...]); alone, the log stays as it is.
            val repaired = case.getString("kind") == "repaired"
            val keep = if (repaired) bytes.size else case.getInt("keep")
            assertArrayEquals(file, bytes.copyOf(keep), File(dir, "000007.log").readBytes())
            if (case.getString("kind") == "unfinished") {
                assertEquals(file, "cut bytes=${bytes.size - keep} size=${bytes.size}", said)
                assertEquals(file, before - "000007.log", state() - "000007.log")
                assertTrue("$file: a second start finds a clean end", LogCut.cutIn(dir).startsWith("clean"))
            } else {
                assertTrue("$file: $said", said.startsWith(if (repaired) "bad" else case.getString("kind")))
                assertEquals(file, before, state())
            }
        }
    }

    /** Everything under a folder, byte for byte. */
    private fun tree(f: File) = f.walk().filter { it.isFile }.associate { it.relativeTo(f).path to it.readBytes().toList() }
    private fun setAside() = aside.list()!!.toSet()
    private fun blob(content: String) = File(blobs, "1/00/1").apply { parentFile!!.mkdirs(); writeText(content) }
    private fun start(context: Context = c) {
        LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
        LogCut.beforeWebView(context)
    }
    private val damaged = res("hand-bad-middle.bin")

    /** bd med-4kmt.22: a bad log or MANIFEST takes the whole folder out of the engine's reach, as it is; nothing else does. */
    @Test
    fun onlyADamagedDatabaseIsSetAsideAndComplete() {
        val cases = JSONArray(String(res("cases.json")))
        var moved = 0
        for (i in 0 until cases.length()) for (inLog in listOf(true, false)) {
            val file = cases.getJSONObject(i).getString("file")
            val kind = cases.getJSONObject(i).getString("kind")
            val why = cases.getJSONObject(i).optString("why")
            val repaired = inLog && kind == "repaired"
            // A MANIFEST is never repaired, and nobody looks what stands behind its unfinished end.
            val bad = kind == "bad" || kind == if (inLog) "behind" else "repaired"
            val what = "$file as ${if (inLog) "log" else "MANIFEST"}"
            fresh()
            nothingSetAside()
            c.getSharedPreferences("diag", Context.MODE_PRIVATE).edit().clear().commit()
            put("000007.log", if (inLog) res(file) else half)
            put("MANIFEST-000002", if (inLog) half else res(file))
            put("CURRENT", "MANIFEST-000002\n".toByteArray())
            put("000005.ldb", half)
            if (i % 2 == 0) blob(file)
            val before = tree(dir)
            val blobsBefore = tree(blobs)
            LogCut.beforeWebView(c)
            val line = lines(if (inLog) "log" else "manifest").single()
            if (!bad) {
                assertEquals(what, if (repaired) setOf("wg-aside-1.end") else emptySet(), setAside())
                assertTrue(what, dir.exists() && blobs.exists() == (i % 2 == 0))
                assertFalse("$what: $line", "aside" in line || " bad " in line)
                continue
            }
            moved++
            assertFalse(what, dir.exists() || blobs.exists())
            assertEquals(what, blobsBefore, tree(File(aside, "wg-aside-1.blob")))
            val there = tree(File(aside, "wg-aside-1.leveldb"))
            assertEquals("$what: the other file's unfinished end is not cut either", before, there)
            assertTrue("$what: $line", Regex("shell \\w+ cut ${if (inLog && kind == "behind") kind else "bad"} size=\\d+${if (inLog && why != "") " almost $why" else ""} aside bytes=${(before.values + blobsBefore.values).sumOf { it.size }} ms=\\d+$").containsMatchIn(line))
            val other = lines(if (inLog) "manifest" else "log").single()
            assertTrue("$what: $other", " cut unfinished size=224 ms=" in other)
        }
        assertTrue("$moved", moved >= 30)
    }

    private fun refused() = JSONArray(String(res("cases.json"))).let { a -> List(a.length()) { a.getJSONObject(it) } }.filter { it.getString("kind") == "repaired" }

    /** bd med-4kmt.24: a write refused on a full phone with only the engine's clean-ups behind it costs nothing. */
    @Test
    fun aRefusedWriteWithOnlyCleanUpsBehindItIsCutAndItsEndKept() {
        assertEquals("the real ones are there", 2, refused().count { it.getString("file").startsWith("real-log-repaired-") })
        for (case in refused()) {
            val file = case.getString("file")
            val bytes = res(file)
            val keep = case.getInt("keep")
            fresh()
            nothingSetAside()
            put("000006.log", half)
            put("000007.log", bytes)
            put("MANIFEST-000002", half)
            put("CURRENT", "MANIFEST-000002\n".toByteArray())
            blob("b")
            val before = state()
            start()
            assertArrayEquals(file, bytes.copyOf(keep), File(dir, "000007.log").readBytes())
            assertArrayEquals("$file: the MANIFEST gets its own cut", half.copyOf(164), File(dir, "MANIFEST-000002").readBytes())
            assertEquals(file, before - "000007.log" - "MANIFEST-000002", state() - "000007.log" - "MANIFEST-000002")
            assertEquals("b", File(blobs, "1/00/1").readText())
            val end = File(aside, "wg-aside-1.end")
            assertArrayEquals(file, bytes.copyOfRange(keep, bytes.size), end.readBytes())
            val line = lines().last()
            assertTrue("$file: $line", Regex("^\\S+Z shell log cut repaired bytes=${bytes.size - keep} cleanups=${case.getInt("cleanUps")} size=${bytes.size} ms=\\d+$").matches(line))
            start()
            assertTrue(lines().last(), " cut clean size=$keep " in lines().last())
            assertEquals("a second start keeps nothing", setOf("wg-aside-1.end"), setAside())
            // The same shape again, as after a kill between the kept file and the cut.
            end.writeText("the first")
            put("000007.log", bytes)
            start()
            assertEquals(keep.toLong(), File(dir, "000007.log").length())
            assertEquals("the first", end.readText())
            assertArrayEquals(file, bytes.copyOfRange(keep, bytes.size), File(aside, "wg-aside-2.end").readBytes())
        }
        assertTrue(LogCut.eraseAside(c))
        assertEquals(emptySet<String>(), setAside())
    }

    /** A phone without any room: the end can't be kept, and the diagnostics line can't be stored either. */
    @Test
    fun aRepairThatCanNotKeepTheEndStillCuts() {
        val bytes = res("real-log-repaired-1.bin")
        val log = put("000007.log", bytes)
        start(withAside { false })
        assertArrayEquals(bytes.copyOf(3729), log.readBytes())
        assertEquals(emptySet<String>(), setAside())
        assertTrue(lines().last(), Regex(" shell log cut repaired unkept bytes=472 cleanups=1 size=4201 ms=\\d+$").containsMatchIn(lines().last()))
        val said = lines().size
        fresh()
        put("000007.log", bytes)
        start(object : ContextWrapper(c) {
            override fun getNoBackupFilesDir(): File = throw IOException("no space")
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = throw IOException("no space")
        })
        assertArrayEquals(bytes.copyOf(3729), File(dir, "000007.log").readBytes())
        assertEquals(said, lines().size)
    }

    /** What was written of the end before the phone refused is deleted. */
    @Test
    fun aKeptEndThatIsNotSafeIsDeletedAndTheLogStillCut() {
        val log = put("000007.log", res("real-log-repaired-1.bin"))
        withFault("sync", log, on = "java/io/FileDescriptor")
        assertEquals(3729L, log.length())
        assertEquals(emptySet<String>(), setAside())
        assertTrue(lines().single(), " cut repaired unkept bytes=472 " in lines().single())
    }

    /** Our own failed look never takes a database away that the engine can open; a bad one goes, unrepaired. */
    @Test
    fun aLookBehindIsTriedTwiceAndThenLeavesTheAnswerToTheScan() {
        val real = res("real-log-repaired-1.bin")
        // Only behind a type 5, which LevelDB never writes, an unfinished end is read again; else the scan hands it on.
        val end = res("hand-type-5.bin")
        fun check(times: Int, bytes: ByteArray, said: String, left: Int?, version: String = "113.0.5672.136") {
            fresh()
            nothingSetAside()
            webView(version)
            val log = put("000007.log", bytes)
            Faults.unreadable = times
            withFault("readFully", log, calls = 2, on = "java/io/RandomAccessFile") // the look and the kept end
            Faults.unreadable = 0
            assertTrue("$said: ${lines().last()}", Regex(" shell log cut $said ms=\\d+$").containsMatchIn(lines().last()))
            assertEquals(said, left == null, File(aside, "wg-aside-1.leveldb").exists())
            if (left != null) assertArrayEquals(said, bytes.copyOf(left), log.readBytes())
            else assertArrayEquals(said, bytes, File(aside, "wg-aside-1.leveldb/000007.log").readBytes())
        }
        check(2, half, "cut bytes=60 size=224", 164)
        check(2, res("behind-save.bin"), "behind size=4533 aside bytes=\\d+", null)
        check(1, end, "cut bytes=37 size=144", 107)
        check(1, real, "repaired bytes=472 cleanups=1 size=4201", 3729)
        check(2, end, "cut bytes=37 size=144 look error IOException", 107)
        check(2, end, "unfinished size=144 look error IOException", 144, "160.0.8195.60")
        check(2, damaged, "bad size=271 aside bytes=\\d+", null)
        check(2, real, "bad size=4201 aside bytes=\\d+", null)
    }

    @Test
    fun aRepairThatCanNotCutSetsTheFolderAside() {
        val log = put("000007.log", res("real-log-repaired-1.bin"))
        val before = tree(dir)
        withFault("truncate", log)
        assertEquals(setOf("wg-aside-1.leveldb", "wg-aside-1.end"), setAside())
        assertEquals(before, tree(File(aside, "wg-aside-1.leveldb")))
        assertTrue(lines().last(), Regex(" shell log cut bad size=4201 aside bytes=4201 ms=\\d+$").containsMatchIn(lines().last()))
    }

    @Test
    fun aRepairWithABadManifestSetsTheWholeFolderAside() {
        put("000007.log", res("real-log-repaired-1.bin"))
        put("MANIFEST-000002", damaged)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val before = tree(dir)
        start()
        assertEquals(setOf("wg-aside-1.leveldb"), setAside())
        assertEquals(before, tree(File(aside, "wg-aside-1.leveldb")))
        assertTrue(lines().last(), Regex(" shell log cut bad size=4201 almost manifest aside bytes=\\d+ ms=\\d+$").containsMatchIn(lines().last()))
    }

    @Test
    fun aFixedWebViewGetsTheRepairAndTheLookBehindToo() {
        put("000007.log", res("real-log-repaired-1.bin"))
        webView("160.0.8195.60")
        start()
        assertEquals(3729L, File(dir, "000007.log").length())
        assertEquals(setOf("wg-aside-1.end"), setAside())
        put("000007.log", res("behind-save.bin"))
        start()
        assertEquals(setOf("wg-aside-1.end", "wg-aside-1.leveldb"), setAside())
        assertTrue(lines().last(), Regex(" shell log cut behind size=\\d+ aside bytes=\\d+ ms=\\d+$").containsMatchIn(lines().last()))
    }

    /** bd med-4kmt.28: the end of the one folder that was set aside for the engine's own "this save is undone". */
    @Test
    fun aMarkThatASaveIsUndoneIsNoSave() {
        val real = res("real-log-unfinished-clean-ups-1.bin")
        put("000007.log", real)
        start()
        assertArrayEquals(real.copyOf(12_066), File(dir, "000007.log").readBytes())
        assertTrue(lines().last(), " shell log cut cut bytes=283 size=12349 ms=" in lines().last())
        // From this version on an unfinished end is the engine's to pass over.
        put("000007.log", real)
        webView("161.0.8215.0")
        start()
        assertArrayEquals(real, File(dir, "000007.log").readBytes())
        assertTrue(lines().last(), " shell log cut unfinished size=12349 ms=" in lines().last())
        assertEquals(emptySet<String>(), setAside())
    }

    @Test
    fun aSecondDamagedDatabaseGetsItsOwnPlace() {
        for (n in 1..3) {
            fresh()
            put("000007.log", damaged + ByteArray(n))
            blob("$n")
            start()
        }
        assertEquals((1..3).flatMap { listOf("wg-aside-$it.leveldb", "wg-aside-$it.blob") }.toSet(), setAside())
        for (n in 1..3) {
            assertArrayEquals(damaged + ByteArray(n), File(aside, "wg-aside-$n.leveldb/000007.log").readBytes())
            assertEquals("$n", File(aside, "wg-aside-$n.blob/1/00/1").readText())
        }
    }

    /** Killed between the two moves: the next start finds the damaged log again, and both parts end under one number. */
    @Test
    fun aKillBetweenTheTwoMovesIsFinishedByTheNextStart() {
        File(aside, "wg-aside-1.blob").apply { mkdir(); File(this, "1").writeText("old") }
        put("000007.log", damaged)
        start()
        assertEquals(setOf("wg-aside-1.leveldb", "wg-aside-1.blob"), setAside())
        assertEquals("old", File(aside, "wg-aside-1.blob/1").readText())
        // Left there by a move that failed twice; the database made since has blobs of its own.
        fresh()
        File(aside, "wg-aside-1.leveldb").deleteRecursively()
        put("000007.log", damaged)
        blob("new")
        start()
        assertEquals(setOf("wg-aside-1.blob", "wg-aside-2.leveldb", "wg-aside-2.blob"), setAside())
        assertEquals("new", File(aside, "wg-aside-2.blob/1/00/1").readText())
    }

    /** [answers]: the folder for things set aside, asked again for every path; false = one that is not there. */
    private fun withAside(answers: () -> Boolean) = object : ContextWrapper(c) {
        override fun getNoBackupFilesDir(): File = if (answers()) aside else File(c.cacheDir, "not/there")
    }

    @Test
    fun aMoveThatFailsLeavesTheFolderWhereItIs() {
        put("000007.log", damaged)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        put("MANIFEST-000002", half)
        blob("b")
        val before = state()
        fun leftInPlace(what: String) {
            assertEquals(what, before, state())
            assertEquals(what, "b", File(blobs, "1/00/1").readText())
            assertEquals(what, emptySet<String>(), setAside())
            assertTrue("$what: ${lines()}", Regex("shell log cut bad size=271 aside failed NoSuchFileException ms=\\d+$").containsMatchIn(lines().last()))
        }
        start(withAside { false })
        leftInPlace("neither moves")
        assertEquals("one line, no second try", 1, lines().size)
        var after = 0
        start(withAside { !File(aside, "wg-aside-1.blob").exists() || after++ > 0 })
        leftInPlace("the database does not, and the blobs are back")
        // And when not even that works: an erase still finds them.
        start(withAside { !File(aside, "wg-aside-1.blob").exists() })
        assertEquals(before, state())
        assertEquals(setOf("wg-aside-1.blob"), setAside())
        assertTrue(LogCut.eraseAside(c))
        assertEquals(emptySet<String>(), setAside())
    }

    @Test
    fun aHeldLockSetsNothingAside() {
        put("000007.log", damaged)
        val before = state()
        otherProcess { start() }
        File(dir, "LOCK").delete()
        start()
        put("LOCK", ByteArray(0))
        assertEquals(before, state())
        assertEquals(emptySet<String>(), setAside())
        start()
        assertEquals("the control", setOf("wg-aside-1.leveldb"), setAside())
    }

    /** A write refused on a full phone damages the log there too: only the plain cut depends on the version. */
    @Test
    fun aFixedWebViewSetsADamagedDatabaseAsideToo() {
        for (inLog in listOf(true, false)) {
            fresh()
            nothingSetAside()
            webView("160.0.8195.60")
            put("000007.log", if (inLog) damaged else half)
            put("MANIFEST-000002", if (inLog) half else damaged)
            put("CURRENT", "MANIFEST-000002\n".toByteArray())
            val before = tree(dir)
            start()
            assertEquals(setOf("wg-aside-1.leveldb"), setAside())
            assertEquals(before, tree(File(aside, "wg-aside-1.leveldb")))
        }
    }

    /** The MANIFEST is read twice; what only the second read finds counts too. The log is cut by then. */
    @Test
    fun aDamagedManifestWhoseFirstReadFailedIsSetAside() {
        put("000007.log", half)
        val manifest = put("MANIFEST-000002", damaged)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        Faults.unreadableOnce = manifest
        withFault("open", File(dir, "none"), calls = 3)
        assertEquals("the read failed", null, Faults.unreadableOnce)
        assertEquals(setOf("wg-aside-1.leveldb"), setAside())
        val there = File(aside, "wg-aside-1.leveldb")
        assertArrayEquals(damaged, File(there, "MANIFEST-000002").readBytes())
        assertArrayEquals(half.copyOf(164), File(there, "000007.log").readBytes())
        assertTrue(lines().single(), " cut cut bytes=60 size=224 " in lines().single())
        assertTrue(lines("manifest").single(), Regex("shell manifest cut bad size=271 aside bytes=\\d+ ms=\\d+$").containsMatchIn(lines("manifest").single()))
    }

    /** Only what this set aside: no_backup also holds the vault on its way to an account (Move.kt). */
    @Test
    fun anEraseDeletesEverythingSetAsideAndNothingElse() {
        File(aside, "move").mkdir()
        assertTrue("nothing there", LogCut.eraseAside(c))
        for (n in 1..2) { fresh(); put("000007.log", damaged); blob("b"); start() }
        assertEquals(5, setAside().size)
        assertTrue(LogCut.eraseAside(c))
        assertEquals(setOf("move"), setAside())
        fun at(place: File) = object : ContextWrapper(c) { override fun getNoBackupFilesDir() = place }
        assertTrue("no folder yet", LogCut.eraseAside(at(File(c.cacheDir, "not/there"))))
        // A file in its place can't be listed, like a folder with a read error.
        assertFalse("can't be read: not said to be empty", LogCut.eraseAside(at(File(c.cacheDir, "unlisted").apply { writeText("x") })))
    }

    /** bd med-78aw: a backup's SQLite folder on a WebView that can't open it; a newer one may have it open. */
    @Test
    fun anEraseDeletesTheSqliteFolderOnlyWhereNoWebViewCanOpenIt() {
        val sqlite = File(c.dataDir, LogCut.SQLITE_DIR)
        val account = File(sqlite.parentFile, "https_a.example.com_0").apply { mkdirs() }
        try {
            for ((version, gone) in listOf("113.0.5672.136" to true, "139.0.7258.1" to true, "140.0.7339.1" to false, "161.0.8215.0" to false, null to false, "x" to false)) {
                for (levelDb in listOf(true, false)) {
                    fresh()
                    if (!levelDb) dir.deleteRecursively()
                    webView(version)
                    sqlite.mkdirs()
                    File(sqlite, "A".repeat(52)).writeText("s")
                    assertTrue("$version", LogCut.eraseAside(c))
                    assertEquals("$version, LevelDB $levelDb", !gone, File(sqlite, "A".repeat(52)).exists())
                    assertEquals("$version", !gone, sqlite.exists())
                    assertEquals("the engine's own is the page's to clear", levelDb, File(dir, "LOCK").exists())
                }
            }
            assertTrue("an account's stays", account.exists())
            webView("113.0.5672.136")
            sqlite.deleteRecursively()
            assertTrue("nothing there", LogCut.eraseAside(c))
        } finally {
            sqlite.deleteRecursively()
            account.deleteRecursively()
        }
    }

    /** Not deleted = not erased: the page then says that the erase did not finish. */
    @Test
    fun anUnreadSqliteFolderThatStaysIsNoErase() {
        val sqlite = File(c.dataDir, LogCut.SQLITE_DIR).apply { mkdirs() }
        val db = File(sqlite, "A".repeat(52)).apply { writeText("s") }
        webView("113.0.5672.136")
        try {
            assumeTrue("root deletes it anyway", sqlite.setWritable(false) && !File(sqlite, "y").let { runCatching { it.createNewFile() }.getOrDefault(false) })
            assertFalse(LogCut.eraseAside(c))
            assertTrue(db.exists())
        } finally {
            sqlite.setWritable(true)
            sqlite.deleteRecursively()
        }
    }

    private fun scan(b: ByteArray, size: Int = b.size): LogCut.Scan {
        val src = ByteBuffer.wrap(b, 0, size)
        return LogCut.scan { to ->
            // At most 1000 bytes a time, as a channel may do.
            val n = minOf(src.remaining(), to.remaining(), 1000)
            if (n == 0) -1 else { repeat(n) { to.put(src.get()) }; n }
        }
    }

    @Test
    fun cutAtEveryByteOfRealFiles() {
        val all = JSONObject(String(res("every-cut.json")))
        var checked = 0
        for (file in all.keys()) {
            val bytes = res(file)
            val rows = all.getJSONArray(file)
            for (r in 0 until rows.length()) {
                val row = rows.getJSONArray(r)
                for (n in row.getInt(0)..row.getInt(1)) {
                    val s = scan(bytes, n)
                    assertEquals("$file at $n", if (row.isNull(2)) null else row.getLong(2), s.good.takeIf { s.end == LogCut.End.UNFINISHED })
                    assertEquals("$file at $n", n.toLong(), s.size)
                    checked++
                }
            }
        }
        assertTrue("$checked", checked > 30_000)
    }

    @Test
    fun theScanNamesTheFirstDamagedPieceAndTheLastCompleteRecord() {
        for ((file, good, at) in listOf(Triple("hand-bad-middle.bin", 107L, 107L), Triple("hand-first-then-full.bin", 0L, 37L), Triple("hand-B1-first-zeros.bin", 107L, 144L))) {
            val s = scan(res(file))
            assertEquals(file, LogCut.End.BAD, s.end)
            assertEquals(file, good to at, s.good to s.at)
        }
    }

    @Test
    fun aLongLogIsReadOneBlockAtATime() {
        var left = 1024 // 32 MB
        var most = 0
        val s = LogCut.scan { to ->
            most = maxOf(most, to.capacity())
            if (left-- > 0) { to.put(block); block.size } else -1
        }
        assertEquals(LogCut.End.CLEAN, s.end)
        assertEquals(1024L * 32768, s.good)
        assertEquals(32768, most)
    }

    @Test
    fun onlyTheLogWithTheHighestNumberIsCut() {
        put("999999.log", half).setLastModified(1_700_000_000_000) // a later time and a higher text
        put("1000000.log", half)
        put("2000000.log.bak", half)
        put("99999999999999999999999.log", half) // no file number of the engine's
        val before = state()
        assertTrue(LogCut.cutIn(dir).startsWith("cut bytes=60"))
        assertEquals(before - "1000000.log", state() - "1000000.log")
        assertEquals(164L, File(dir, "1000000.log").length())
    }

    @Test
    fun aFolderOrLogThatIsNotThereSaysSo() {
        put("LOG", half)
        put("MANIFEST-000001", half)
        val before = state()
        assertEquals("no-log", LogCut.cutIn(dir))
        assertEquals(before, state())
        File(dir, "000009.log").mkdir() // can't be read
        val unreadable = state()
        assertTrue(LogCut.cutIn(dir).startsWith("error "))
        assertEquals(unreadable, state())
        dir.deleteRecursively()
        LogCut.beforeWebView(c)
        assertTrue(lines().single(), Regex("^\\S+Z shell log cut no-folder ms=\\d+$").matches(lines().single()))
        assertEquals("one line for both files", emptyList<String>(), lines("manifest"))
        assertFalse("nothing is made", dir.exists())
    }

    /** Two real MANIFESTs, cut at every byte: the file in the folder, by the script's answer. */
    @Test
    fun aRealManifestCutAtEveryByteIsShortenedAsTheScriptSays() {
        val all = JSONObject(String(res("every-cut.json")))
        var checked = 0
        for (file in all.keys().asSequence().filter { "manifest" in it }) {
            val bytes = res(file)
            val rows = all.getJSONArray(file)
            put("CURRENT", "MANIFEST-000003\n".toByteArray())
            for (n in 0..bytes.size) {
                val row = (0 until rows.length()).map { rows.getJSONArray(it) }.single { n in it.getInt(0)..it.getInt(1) }
                val keep = if (row.isNull(2)) n else row.getInt(2)
                put("MANIFEST-000003", bytes.copyOf(n))
                val before = state()
                val said = LogCut.cutManifest(dir)
                assertEquals("$file at $n", if (row.isNull(2)) "clean size=$n" else "cut bytes=${n - keep} size=$n", said)
                assertArrayEquals("$file at $n", bytes.copyOf(keep), File(dir, "MANIFEST-000003").readBytes())
                if (row.isNull(2)) assertEquals("$file at $n", before, state())
                assertEquals("$file at $n", before - "MANIFEST-000003", state() - "MANIFEST-000003")
                checked++
            }
        }
        assertEquals(119 + 1 + 4535 + 1, checked)
    }

    @Test
    fun onlyTheManifestThatCurrentNamesIsCut() {
        put("000007.log", half)
        for (n in listOf("MANIFEST-000001", "MANIFEST-000002", "MANIFEST-000003", "other")) put(n, half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val before = state()
        assertEquals("cut bytes=60 size=224", LogCut.cutManifest(dir))
        assertEquals(before - "MANIFEST-000002", state() - "MANIFEST-000002")
        assertEquals(164L, File(dir, "MANIFEST-000002").length())
        put("MANIFEST-000002", res("hand-bad-then-half.bin"))
        val bad = state()
        assertTrue(LogCut.cutManifest(dir).startsWith("bad size="))
        assertEquals(bad, state())
    }

    @Test
    fun aCurrentThatNamesNoManifestChangesNothing() {
        val outside = File(dir.parentFile, "MANIFEST-000001").apply { writeBytes(half) }
        File(dir, "sub").mkdir()
        for (n in listOf("MANIFEST-000001", "MANIFEST-", "other", "000007.log")) put(n, half)
        fun leftAlone(kind: String, what: String) {
            val before = state()
            assertEquals(what, kind, LogCut.cutManifest(dir))
            assertEquals(what, before, state())
            assertEquals(what, 224L, outside.length())
        }
        leftAlone("no-current", "no CURRENT")
        for (text in listOf(
            "", "\n", "MANIFEST-000001", "MANIFEST-000001\n\n", "MANIFEST-000001\r\n", " MANIFEST-000001\n", "MANIFEST-\n", "other\n", "000007.log\n",
            "../MANIFEST-000001\n", "sub/../MANIFEST-000001\n", "./MANIFEST-000001\n", "/MANIFEST-000001\n", "${outside.path}\n", "..\n", "MANIFEST-000001/\n",
            "MANIFEST-000001\nMANIFEST-000001\n", "MANIFEST-000001\u0000\n",
        )) {
            put("CURRENT", text.toByteArray())
            leftAlone("no-name", "CURRENT: $text")
        }
        put("CURRENT", "MANIFEST-000009\n".toByteArray())
        leftAlone("no-file", "an absent MANIFEST")
        outside.delete()
    }

    @Test
    fun bothFilesAreCutInOneStartEachWithItsOwnLine() {
        for (n in listOf("000006.log", "000007.log", "MANIFEST-000001", "MANIFEST-000002")) put(n, half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val before = state()
        LogCut.beforeWebView(c)
        assertEquals(before - "000007.log" - "MANIFEST-000002", state() - "000007.log" - "MANIFEST-000002")
        for ((file, name) in listOf("log" to "000007.log", "manifest" to "MANIFEST-000002")) {
            assertArrayEquals(half.copyOf(164), File(dir, name).readBytes())
            assertTrue(lines(file).single(), Regex("^\\S+Z shell $file cut cut bytes=60 size=224 ms=\\d+$").matches(lines(file).single()))
        }
    }

    /** A folder can be opened but not read. */
    @Test
    fun anErrorAtOneFileDoesNotStopTheOther() {
        File(dir, "000007.log").mkdir()
        put("MANIFEST-000002", half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        LogCut.beforeWebView(c)
        assertTrue(lines().single(), "shell log cut error " in lines().single())
        assertTrue(lines("manifest").single(), "shell manifest cut cut bytes=60 size=224 " in lines("manifest").single())
        assertEquals(164L, File(dir, "MANIFEST-000002").length())
        for (unreadable in listOf("CURRENT", "MANIFEST-000002")) {
            fresh()
            c.getSharedPreferences("diag", Context.MODE_PRIVATE).edit().clear().commit()
            put("000007.log", half)
            put("MANIFEST-000002", half)
            put("CURRENT", "MANIFEST-000002\n".toByteArray())
            File(dir, unreadable).apply { delete(); mkdir() }
            val before = state()
            LogCut.beforeWebView(c)
            assertEquals(before - "000007.log", state() - "000007.log")
            assertEquals(164L, File(dir, "000007.log").length())
            assertTrue(lines().single(), "shell log cut cut bytes=60 size=224 " in lines().single())
            assertTrue(lines("manifest").single(), "shell manifest cut error " in lines("manifest").single())
        }
    }

    @Test
    fun theVersionGateComparesAllFourNumbers() {
        for (v in listOf("113.0.5672.136", "124.0.6367.219", "99.9.9999.999", "160.0.8195.59", "160.0.8195.9", "160.0.999.99", "159.9.9999.99"))
            assertTrue(v, LogCut.needed(v))
        for (v in listOf("160.0.8195.60", "160.0.8195.100", "160.0.8196.0", "160.1.0.0", "161.0.0.0", "1000.0.0.0", "160.0.8195.60 (64-bit)"))
            assertFalse(v, LogCut.needed(v))
        for (v in listOf(null, "", "160", "161.0.0", "x161.0.0.0", "99999999999999999999.0.0.0")) assertTrue("$v", LogCut.needed(v))
    }

    @Test
    fun aFixedWebViewLeavesTheFileAloneAndAnUnknownOneDoesNot() {
        put("000007.log", half)
        put("MANIFEST-000002", half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val before = state()
        webView("160.0.8195.60")
        LogCut.beforeWebView(c)
        assertEquals(before, state())
        for (file in listOf("log", "manifest"))
            assertTrue("${lines(file)}", Regex("shell $file cut unfinished size=224 ms=\\d+$").containsMatchIn(lines(file).single()))
        fresh()
        put("000007.log", half)
        webView(null)
        LogCut.beforeWebView(c)
        assertEquals(164L, File(dir, "000007.log").length())
    }

    /** App.onCreate skipped, as while Android backs the app up: the first WebView's call cuts, a later one never. */
    @Test
    fun oncePerProcessWithoutAppOnCreate() {
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        for (n in listOf("000007.log", "MANIFEST-000002")) put(n, half)
        LogCut.beforeWebView(c)
        for (n in listOf("000007.log", "MANIFEST-000002")) assertEquals(164L, File(dir, n).length())
        for (n in listOf("000007.log", "MANIFEST-000002")) put(n, half) // the engine's own write, under way
        LogCut.beforeWebView(c)
        LogCut.atStart(c)
        for (n in listOf("000007.log", "MANIFEST-000002")) assertEquals(224L, File(dir, n).length())
        assertTrue(lines().single(), Regex("shell log cut cut bytes=60 size=224 ms=\\d+$").containsMatchIn(lines().single()))
    }

    @Test
    fun aSecondThreadWaitsForTheCut() {
        val log = put("000007.log", ByteArray(0))
        log.outputStream().use { o -> repeat(512) { o.write(block) }; o.write(half) } // 16 MB: takes a moment
        val go = CountDownLatch(1)
        val seen = java.util.Collections.synchronizedList(mutableListOf<Long>())
        val threads = List(8) { thread { go.await(); LogCut.beforeWebView(c); seen += log.length() } }
        go.countDown()
        threads.forEach { it.join() }
        assertEquals(List(8) { 512L * 32768 + 164 }, seen)
        assertEquals(1, lines().size)
    }

    /** A reminder's receiver starts the process on a still locked phone; the app then opens in the same one. */
    @Test
    fun aStartBeforeTheFirstUnlockLeavesTheCutToTheWebView() {
        put("000007.log", half)
        val users = shadowOf(c.getSystemService(UserManager::class.java))
        users.setUserUnlocked(false)
        try {
            LogCut.atStart(c)
            assertEquals(224L, File(dir, "000007.log").length())
        } finally {
            users.setUserUnlocked(true)
        }
        LogCut.beforeWebView(c)
        assertEquals(164L, File(dir, "000007.log").length())
    }

    @Test
    fun noErrorStopsTheStartAndItIsNotTriedAgain() {
        put("000007.log", half)
        for (e in listOf(OutOfMemoryError(), IllegalStateException("secret"), StackOverflowError())) {
            fresh()
            put("000007.log", half)
            c.getSharedPreferences("diag", Context.MODE_PRIVATE).edit().clear().commit()
            LogCut.beforeWebView(object : ContextWrapper(c) { override fun getDataDir(): File = throw e })
            assertTrue(lines().single(), Regex("shell log cut error ${e.javaClass.simpleName} ms=\\d+$").containsMatchIn(lines().single()))
            LogCut.beforeWebView(c)
            assertEquals(224L, File(dir, "000007.log").length())
        }
        fresh() // and when not even the line can be written
        LogCut.beforeWebView(object : ContextWrapper(c) {
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = throw OutOfMemoryError()
        })
    }

    /** A full disk or a crash of the settings file, as far as it reaches the caller. */
    @Test
    fun aLineThatCanNotBeStoredDoesNotStopTheStart() {
        put("000007.log", half)
        put("MANIFEST-000002", half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val p = c.getSharedPreferences("diag", Context.MODE_PRIVATE)
        LogCut.beforeWebView(object : ContextWrapper(c) {
            override fun getSharedPreferences(name: String?, mode: Int) = object : SharedPreferences by p {
                override fun edit(): SharedPreferences.Editor = throw IllegalStateException("disk full")
            }
        })
        assertEquals(164L, File(dir, "000007.log").length())
        assertEquals("the log's line does not stop the MANIFEST's cut", 164L, File(dir, "MANIFEST-000002").length())
        assertEquals(emptyList<String>(), lines())
    }

    /** Reminders start the process many times a day: they must not push out the line about a cut. */
    @Test
    fun threeHundredCleanStartsKeepTheLineAboutTheCut() {
        put("000007.log", half)
        put("MANIFEST-000002", half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        for (start in 0..300) {
            LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
            LogCut.atStart(c)
        }
        for (file in listOf("log", "manifest")) {
            val l = lines(file)
            assertEquals("$l", 2, l.size)
            assertTrue(l[0], Regex("shell $file cut cut bytes=60 size=224 ms=\\d+$").containsMatchIn(l[0]))
            assertTrue(l[1], Regex("^\\S+Z shell $file cut clean size=164 ms=\\d+$").matches(l[1]))
        }
    }

    /** The same with a WebView new enough to keep the unfinished end, after an update from one that was not. */
    @Test
    fun threeHundredUnfinishedStartsKeepTheLineAboutTheCut() {
        bothHalf()
        for (start in 0..301) {
            if (start == 2) { webView("160.0.8195.60"); bothHalf() }
            LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
            LogCut.atStart(c)
        }
        for (file in listOf("log", "manifest")) {
            assertEquals("${lines(file)}", 3, lines(file).size)
            for ((line, kind) in lines(file).zip(listOf("cut bytes=60 size=224", "clean size=164", "unfinished size=224")))
                assertTrue(line, Regex("^\\S+Z shell $file cut $kind ms=\\d+$").matches(line))
        }
    }

    /** What the changed copy of LogCut calls in place of FileChannel's own (see [withFault]). */
    object Faults {
        lateinit var log: File
        /** Another process writes on between the read and the cut. */
        @JvmStatic
        fun size(ch: FileChannel): Long { log.appendBytes(byteArrayOf(1, 2, 3)); return ch.size() }
        var atSync: () -> Unit = {}
        @JvmStatic
        fun force(@Suppress("UNUSED_PARAMETER") ch: FileChannel, @Suppress("UNUSED_PARAMETER") meta: Boolean) { atSync(); throw IOException("no space") }
        @JvmStatic
        fun truncate(@Suppress("UNUSED_PARAMETER") ch: FileChannel, @Suppress("UNUSED_PARAMETER") size: Long): FileChannel = throw IOException("no space")
        /** So many times what stands behind the damage can't be read. */
        var unreadable = 0
        @JvmStatic
        fun readFully(f: RandomAccessFile, to: ByteArray) { if (unreadable-- > 0) throw IOException("no read") else f.readFully(to) }
        /** The kept end is written, but not safe. */
        @JvmStatic
        fun sync(@Suppress("UNUSED_PARAMETER") fd: FileDescriptor): Unit = throw IOException("no space")
        var unreadableOnce: File? = null
        /** [log] can be read, but not opened for writing; any other file can. */
        @JvmStatic
        fun open(path: Path, vararg how: OpenOption): FileChannel =
            if (path == unreadableOnce?.toPath()) { unreadableOnce = null; throw IOException("this time") }
            else if (StandardOpenOption.WRITE in how && path == log.toPath()) throw AccessDeniedException("the log") else FileChannel.open(path, *how)
    }

    private val classes = File("build/tmp/kotlin-classes/debug/com/example/medtracker")

    /**
     * A new process with the app's own compiled LogCut, in which only the [calls] of FileChannel.[method] go to
     * [Faults]. So the cut needs no opening for tests.
     */
    private fun withFault(method: String, log: File, calls: Int = 1, on: String = CHANNEL) {
        Faults.log = log
        var changed = 0
        val loader = object : ClassLoader(LogCut::class.java.classLoader) {
            override fun loadClass(name: String, resolve: Boolean): Class<*> {
                val own = name.substringAfterLast('.')
                if (own != "LogCut" && !own.startsWith("LogCut$")) return super.loadClass(name, resolve)
                findLoadedClass(name)?.let { return it }
                val w = ClassWriter(0)
                ClassReader(File(classes, "$own.class").readBytes()).accept(object : ClassVisitor(Opcodes.ASM9, w) {
                    override fun visitMethod(access: Int, n: String?, d: String?, sig: String?, ex: Array<out String>?): MethodVisitor =
                        object : MethodVisitor(Opcodes.ASM9, super.visitMethod(access, n, d, sig, ex)) {
                            override fun visitMethodInsn(op: Int, owner: String, called: String, desc: String, itf: Boolean) {
                                if (owner != on || called != method) return super.visitMethodInsn(op, owner, called, desc, itf)
                                changed++
                                val static = if (op == Opcodes.INVOKESTATIC) desc else "(L$on;" + desc.drop(1)
                                super.visitMethodInsn(Opcodes.INVOKESTATIC, "com/example/medtracker/LogCutTest\$Faults", called, static, false)
                            }
                        }
                }, 0)
                val b = w.toByteArray()
                return defineClass(name, b, 0, b.size)
            }
        }
        val cut = loader.loadClass("com.example.medtracker.LogCut")
        cut.getMethod("beforeWebView", Context::class.java).invoke(cut.getField("INSTANCE").get(null), c)
        assertEquals("calls of $method replaced", calls, changed)
    }

    @Test
    fun aLogThatCanNotBeOpenedForWritingOrShortenedIsLeftAlone() {
        val log = put("000007.log", half)
        put("000006.log", half)
        val before = state()
        withFault("truncate", log) // returns, so the start goes on
        assertEquals(before, state())
        assertTrue(lines().single(), Regex("shell log cut error IOException ms=\\d+$").containsMatchIn(lines().single()))
        withFault("open", log, calls = 3) // LOCK, to read, to write
        assertEquals(before, state())
        assertTrue(lines().last(), Regex("shell log cut error AccessDeniedException ms=\\d+$").containsMatchIn(lines().last()))
    }

    @Test
    fun aManifestThatCanNotBeWrittenIsLeftAloneAndTheLogIsStillCut() {
        val log = put("000007.log", half)
        val manifest = put("MANIFEST-000002", half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val before = state()
        withFault("truncate", log) // fails at both: one error each
        assertEquals(before, state())
        for (file in listOf("log", "manifest"))
            assertTrue("${lines(file)}", Regex("shell $file cut error IOException ms=\\d+$").containsMatchIn(lines(file).single()))
        withFault("open", manifest, calls = 3)
        assertEquals(before - "000007.log", state() - "000007.log")
        assertArrayEquals(half.copyOf(164), log.readBytes())
        assertTrue(lines().last(), "shell log cut cut bytes=60 size=224 " in lines().last())
        assertTrue(lines("manifest").last(), Regex("shell manifest cut error AccessDeniedException ms=\\d+$").containsMatchIn(lines("manifest").last()))
    }

    @Test
    fun aLogThatGrewSinceTheReadIsLeftAlone() {
        val log = put("000007.log", half)
        put("000006.log", half)
        val before = state()
        withFault("size", log)
        assertArrayEquals(half + byteArrayOf(1, 2, 3), log.readBytes())
        assertEquals(before - "000007.log", state() - "000007.log")
        assertTrue(lines().single(), Regex("shell log cut changed size=224 ms=\\d+$").containsMatchIn(lines().single()))
    }

    @Test
    fun aFailingSyncLeavesTheShorterLogAndSaysSo() {
        val log = put("000007.log", half)
        withFault("force", log)
        assertArrayEquals(half.copyOf(164), log.readBytes())
        assertTrue(lines().single(), Regex("shell log cut cut bytes=60 size=224 unsynced IOException ms=\\d+$").containsMatchIn(lines().single()))
        LogCut.beforeWebView(c) // the next process
        assertTrue(lines().last(), "shell log cut clean size=164 " in lines().last())
        assertEquals(164L, log.length())
    }

    /** Another process that takes LOCK as the engine does, a record lock of the whole file. [use] runs while it lives. */
    private fun <T> otherProcess(use: (answer: String) -> T): T = holding { answer, _ -> use(answer) }
    private fun <T> holding(use: (answer: String, letGo: () -> Unit) -> T): T {
        val source = File(c.cacheDir, "Hold.java").apply {
            writeText("""
                class Hold { public static void main(String[] a) throws Exception {
                  try (var ch = java.nio.channels.FileChannel.open(java.nio.file.Path.of(a[0]), java.nio.file.StandardOpenOption.WRITE)) {
                    System.out.println(ch.tryLock() == null ? "busy" : "got it"); System.in.read(); } } }
            """)
        }
        val p = ProcessBuilder(System.getProperty("java.home") + "/bin/java", source.path, File(dir, "LOCK").path).redirectErrorStream(true).start()
        try {
            return use(p.inputStream.bufferedReader().readLine() ?: "nothing") { p.outputStream.close(); p.waitFor() }
        } finally {
            p.outputStream.close()
            p.waitFor()
        }
    }

    private fun bothHalf() {
        for (n in listOf("000007.log", "MANIFEST-000002")) put(n, half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
    }

    /** K8: an old process of the app that is still alive holds the engine's lock. */
    @Test
    fun nothingIsCutWhileAnotherProcessHasTheDatabaseOpen() {
        bothHalf()
        val before = state()
        otherProcess { answer ->
            assertEquals("got it", answer)
            LogCut.beforeWebView(c)
        }
        assertEquals(before, state())
        assertTrue("${lines()}", Regex("^\\S+Z shell log cut in-use ms=\\d+$").matches(lines().single()))
        assertEquals("one line for both files", emptyList<String>(), lines("manifest"))
        LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
        LogCut.beforeWebView(c) // the next process, the old one gone
        for (n in listOf("000007.log", "MANIFEST-000002")) assertEquals(164L, File(dir, n).length())
        assertEquals("LOCK as it was, its time too", before["LOCK"], state()["LOCK"])
    }

    /** bd med-4kmt.19: the process that app.restart ended may let go of the lock a moment after the new one's App.onCreate. */
    @Test
    fun afterARestartTheCutWaitsForTheOldProcessToLetGo() {
        bothHalf()
        holding { answer, letGo ->
            assertEquals("got it", answer)
            LogCut.atStart(c)
            assertEquals("no wait before the activity", 224L, File(dir, "000007.log").length())
            AppRestart.carried = 1
            val end = thread { Thread.sleep(300); letGo() }
            LogCut.beforeWebView(c)
            end.join()
        }
        assertEquals("the page goes on", 1, AppRestart.count)
        for (n in listOf("000007.log", "MANIFEST-000002")) assertEquals(164L, File(dir, n).length())
        assertTrue("${lines()}", " cut bytes=60 " in lines().last())
        put("000007.log", half)
        LogCut.beforeWebView(c) // the second WebView, over an engine
        assertEquals("once", 224L, File(dir, "000007.log").length())
    }

    @Test
    fun aLockThatIsNeverLetGoEndsTheWaitAndIsNotTriedAgain() {
        bothHalf()
        val before = state()
        otherProcess { _ ->
            AppRestart.carried = 0
            LogCut.atStart(c)
            LogCut.beforeWebView(c)
            assertEquals("no restart, no second try", 1, lines().size)
            assertEquals(0, AppRestart.count)
        }
        fresh()
        bothHalf()
        webView("160.0.8195.60") // the same on every version: unchecked is unchecked
        otherProcess { _ ->
            LogCut.atStart(c)
            AppRestart.carried = 1
            val t0 = System.nanoTime()
            LogCut.beforeWebView(c)
            val ms = (System.nanoTime() - t0) / 1_000_000
            assertTrue("waited $ms ms", ms in 900..10_000)
            assertEquals("the page stops at can't be opened and opens nothing", 3, AppRestart.count)
        }
        assertEquals(before.keys, state().keys)
        assertEquals(224L, File(dir, "000007.log").length())
        assertTrue("${lines()}", " in-use " in lines().last())
        LogCut.beforeWebView(c)
        assertEquals("the lock is free now, but an engine may be open", 224L, File(dir, "000007.log").length())
    }

    @Test
    fun theLockIsHeldOverBothCutsAndFreeAfterThem() {
        bothHalf()
        val during = mutableListOf<String>()
        Faults.atSync = { during += otherProcess { it } }
        try {
            withFault("force", File(dir, "000007.log"))
        } finally {
            Faults.atSync = {}
        }
        assertEquals("at each file's sync", listOf("busy", "busy"), during)
        assertEquals("got it", otherProcess { it })
    }

    /** Closing LOCK while our own engine has it would drop the engine's lock: no later call comes near the file. */
    @Test
    fun theEnginesOwnLockSurvivesEveryLaterCall() {
        bothHalf()
        LogCut.beforeWebView(c)
        val lock = File(dir, "LOCK").toPath()
        FileChannel.open(lock, StandardOpenOption.WRITE).use { engine ->
            engine.tryLock()!!
            LogCut.beforeWebView(c)
            LogCut.atStart(c)
            assertEquals("busy", otherProcess { it })
            FileChannel.open(lock, StandardOpenOption.WRITE).close()
            assertEquals("the danger is real, and this test sees it", "got it", otherProcess { it })
        }
    }

    @Test
    fun withoutTheLockNothingIsCut() {
        fun leftAlone(kind: String) {
            c.getSharedPreferences("diag", Context.MODE_PRIVATE).edit().clear().commit()
            LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
            val before = state()
            LogCut.beforeWebView(c)
            assertEquals(kind, before, state())
            assertTrue("$kind: ${lines()}", Regex("^\\S+Z shell log cut $kind ms=\\d+$").matches(lines().single()))
            assertEquals(kind, emptyList<String>(), lines("manifest"))
        }
        bothHalf()
        // Held in this process by another handle: an exception, not an answer.
        FileChannel.open(File(dir, "LOCK").toPath(), StandardOpenOption.WRITE).use { it.tryLock()!!; leftAlone("in-use") }
        File(dir, "LOCK").delete()
        leftAlone("no-lock") // and not made
        File(dir, "LOCK").mkdir()
        leftAlone("error \\w+") // can't be opened for writing
    }

    /** The clock stands still but for the two steps here: finding the folder and storing a line. */
    @Test
    fun theTwoTimesAddUpToTheWholeCheck() {
        val slow = object : ContextWrapper(c) {
            override fun getDataDir(): File { ShadowSystemClock.advanceBy(Duration.ofMillis(100)); return super.getDataDir() }
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences { ShadowSystemClock.advanceBy(Duration.ofMillis(7)); return super.getSharedPreferences(name, mode) }
        }
        bothHalf()
        LogCut.beforeWebView(slow)
        assertTrue(lines().single(), lines().single().endsWith(" ms=100"))
        assertTrue("storing the log's line counts too", lines("manifest").single().endsWith(" ms=7"))
        LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
        File(dir, "LOCK").delete()
        LogCut.beforeWebView(slow)
        assertTrue(lines().last(), lines().last().endsWith("shell log cut no-lock ms=100"))
    }

    /** K8, read from the compiled classes: one method names LOCK or takes a file lock, and only the once-per-process check calls it. */
    @Test
    fun onlyTheCheckBeforeTheFirstWebViewOpensTheLock() {
        val touches = mutableSetOf<String>()
        val callers = mutableSetOf<String>()
        val folder = mutableSetOf<String>()
        for (f in classes.walk().filter { it.extension == "class" && !it.name.startsWith("LocalSpikeActivity") }) {
            val name = f.name.removeSuffix(".class")
            ClassReader(f.readBytes()).accept(object : ClassVisitor(Opcodes.ASM9) {
                override fun visitMethod(access: Int, method: String?, d: String?, sig: String?, ex: Array<out String>?) = object : MethodVisitor(Opcodes.ASM9) {
                    override fun visitLdcInsn(value: Any?) {
                        if (value is String && Regex("(^|/)LOCK$").containsMatchIn(value)) touches += "$name.$method"
                        if (value is String && "indexeddb.leveldb" in value) folder += name
                    }
                    override fun visitMethodInsn(op: Int, owner: String, called: String, desc: String?, itf: Boolean) {
                        if (owner.startsWith("java/nio/channels/") && called in setOf("lock", "tryLock")) touches += "$name.$method"
                        if (owner == "com/example/medtracker/LogCut" && called.startsWith("cutBoth")) callers += "$name.$method"
                    }
                }
            }, 0)
        }
        assertEquals(setOf("LogCut.cutBoth"), touches)
        assertEquals(setOf("LogCut.once"), callers)
        assertEquals("who knows the folder", setOf("LogCut"), folder)
    }

    /**
     * Android backs up exactly these, in both files and all three lists (bd med-78aw): a changed path must neither turn the
     * cut off nor lose the records on a new phone, and nothing of an account or set aside may join them.
     */
    @Test
    fun theBackupRulesNameTheLocalDatabaseInBothEnginesAndNothingElse() {
        val want = listOf("root ${LogCut.DIR}", "root ${LogCut.DIR.removeSuffix("leveldb")}blob", "root ${LogCut.SQLITE_DIR}", "sharedpref wg_trial.xml")
        fun lists(file: String, tag: String) = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File("src/main/res/xml/$file.xml")).getElementsByTagName(tag).let { l -> (0 until l.length).map { l.item(it) as Element } }
        for ((file, tag) in listOf("backup_rules" to "full-backup-content", "data_extraction_rules" to "cloud-backup", "data_extraction_rules" to "device-transfer")) {
            val rules = lists(file, tag).single().childNodes.let { n -> (0 until n.length).mapNotNull { n.item(it) as? Element } }
            assertEquals(tag, want.map { "include $it" }, rules.map { "${it.tagName} ${it.getAttribute("domain")} ${it.getAttribute("path")}" })
        }
        assertEquals("no cloud copy without the phone's encryption", "true", lists("data_extraction_rules", "cloud-backup").single().getAttribute("disableIfNoEncryptionCapabilities"))
        assertEquals(2, lists("data_extraction_rules", "data-extraction-rules").single().childNodes.let { n -> (0 until n.length).count { n.item(it) is Element } })
    }

    /** bd med-78aw: the start says which engine's folder holds a database, and never touches the SQLite one. */
    @Test
    fun theStartNamesTheEngine() {
        fun said() = (c.getSharedPreferences("diag", Context.MODE_PRIVATE).getString("log", "") ?: "").lines().last { "shell engine" in it }.substringAfter(' ')
        val sqlite = File(c.dataDir, LogCut.SQLITE_DIR)
        sqlite.deleteRecursively()
        webView("113.0.5672.136")
        try {
            File(dir, "LOCK").delete()
            start()
            assertEquals("an empty folder is no database", "shell engine none webview=113.0.5672.136", said())
            sqlite.mkdirs()
            File(sqlite, "${"A".repeat(52)}-wal").writeText("w")
            File(sqlite, "x").writeText("x")
            start()
            assertEquals("shell engine none webview=113.0.5672.136", said())
            val db = File(sqlite, "NYC6Y27HFT4E3REXXGDXOKTFAGKTBC5GVQCIXPRAQRLHAMSPATRQ").apply { writeText("SQLite format 3") }
            val before = sqlite.walk().map { "$it ${it.length()} ${it.lastModified()}" }.toList()
            start()
            assertEquals("shell engine sqlite webview=113.0.5672.136", said())
            assertEquals(before, sqlite.walk().map { "$it ${it.length()} ${it.lastModified()}" }.toList())
            put("000003.log", half)
            start()
            assertEquals("shell engine both webview=113.0.5672.136", said())
            db.delete()
            start()
            assertEquals("shell engine leveldb webview=113.0.5672.136", said())
        } finally { sqlite.deleteRecursively() }
    }

    /**
     * Calls that need no cut before them. The first three don't start the engine; the rest is used only on a
     * WebView that exists, or in MainActivity after onCreate has made the cut. LocalSpikeActivity is a debug
     * page of its own, covered by App.onCreate.
     */
    private val reviewed = setOf(
        "MimeTypeMap", "URLUtil", "WebView.getCurrentWebViewPackage",
        "MainActivity CookieManager", "MainActivity WebViewFeature", "MainActivity WebViewCompat", "MainActivity WebSettingsCompat",
        "Files WebViewFeature", "Files WebViewCompat", "DebugHooks WebViewFeature", "DebugHooks WebViewCompat",
    )

    /**
     * K1 as an ordering, read from the compiled classes, so no spelling hides a call: every WebView made (also by a
     * subclass, which calls WebView's constructor itself) and every static call into the WebView libraries has
     * LogCut.beforeWebView before it in the same method, with no way in between past it. Else it is in [reviewed].
     */
    @Test
    fun everyStartOfTheEngineComesAfterTheCut() {
        val guarded = mutableListOf<String>()
        val bare = mutableListOf<String>()
        val files = classes.walk().filter { it.extension == "class" && !it.name.startsWith("LocalSpikeActivity") }.toList()
        for (f in files) ClassReader(f.readBytes()).accept(object : ClassVisitor(Opcodes.ASM9) {
            override fun visitMethod(access: Int, method: String?, d: String?, sig: String?, ex: Array<out String>?) = object : MethodVisitor(Opcodes.ASM9) {
                var cut = false
                val jumpedTo = mutableSetOf<Label>()
                override fun visitJumpInsn(op: Int, l: Label) { jumpedTo += l }
                override fun visitTableSwitchInsn(min: Int, max: Int, dflt: Label, vararg labels: Label) { jumpedTo += dflt; jumpedTo += labels }
                override fun visitLookupSwitchInsn(dflt: Label, keys: IntArray?, labels: Array<out Label>) { jumpedTo += dflt; jumpedTo += labels }
                override fun visitTryCatchBlock(start: Label?, end: Label?, handler: Label, type: String?) { jumpedTo += handler }
                override fun visitLabel(l: Label) { if (l in jumpedTo) cut = false }
                override fun visitMethodInsn(op: Int, owner: String, called: String, desc: String?, itf: Boolean) {
                    if (owner == "com/example/medtracker/LogCut" && called == "beforeWebView") cut = true
                    val made = op == Opcodes.INVOKESPECIAL && owner == "android/webkit/WebView" && called == "<init>"
                    val static = op == Opcodes.INVOKESTATIC && (owner.startsWith("android/webkit/") || owner.startsWith("androidx/webkit/"))
                    if (!made && !static) return
                    val lib = owner.substringAfterLast('/')
                    val file = f.name.substringBefore('.').substringBefore('$')
                    if (lib in reviewed || "$lib.$called" in reviewed || "$file $lib" in reviewed) return
                    (if (cut) guarded else bare) += "${f.name.removeSuffix(".class")}.$method $lib.$called"
                }
            }
        }, 0)
        assertEquals("without the cut before it", emptyList<String>(), bare)
        // The three WebViews and setWebContentsDebuggingEnabled: the check above did see them.
        assertTrue("$guarded", guarded.size >= 4 && guarded.any { "setWebContentsDebuggingEnabled" in it })
        val layouts = File("src").walk().filter { it.extension == "xml" && Regex("<[\\w.]*WebView\\b").containsMatchIn(it.readText()) }
        assertEquals("a WebView from a layout", emptyList<String>(), layouts.map { it.path }.toList())
        val app = File("src/main/java/com/example/medtracker/Push.kt").readText()
        assertTrue(Regex("super\\.onCreate\\(\\)\\s+LogCut\\.atStart\\(this\\)").containsMatchIn(app))
    }
}
