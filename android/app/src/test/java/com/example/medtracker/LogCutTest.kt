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
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowWebView
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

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
    private val block = res("hand-clean-block-end.bin") // one whole record, exactly 32 KB

    private fun put(name: String, bytes: ByteArray) = File(dir, name).apply { writeBytes(bytes); setLastModified(1_600_000_000_000) }
    /** Every file with its bytes and time: what the cut may not change. */
    private fun state() = dir.listFiles()!!.associate { it.name to (it.readBytes().toList() to it.lastModified()) }
    private fun lines() = (c.getSharedPreferences("diag", Context.MODE_PRIVATE).getString("log", "") ?: "").lines().filter { "shell log cut" in it }
    private fun webView(version: String?) = ShadowWebView.setCurrentWebViewPackage(version?.let { PackageInfo().apply { packageName = "w"; versionName = it } })

    /** A new process. */
    @Before
    fun fresh() {
        LogCut::class.java.getDeclaredField("done").apply { isAccessible = true }.setBoolean(LogCut, false)
        dir.deleteRecursively()
        dir.mkdirs()
        webView("113.0.5672.136")
    }

    @After
    fun noWebViewPackage() = webView(null)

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

            val keep = case.getInt("keep")
            assertArrayEquals(file, bytes.copyOf(keep), File(dir, "000007.log").readBytes())
            if (case.getString("kind") == "unfinished") {
                assertEquals(file, "cut bytes=${bytes.size - keep} size=${bytes.size}", said)
                assertEquals(file, before - "000007.log", state() - "000007.log")
                assertTrue("$file: a second start finds a clean end", LogCut.cutIn(dir).startsWith("clean"))
            } else {
                assertTrue("$file: $said", said.startsWith(case.getString("kind")))
                assertEquals(file, before, state())
            }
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
        assertEquals("no-folder", LogCut.cutIn(File(dir, "gone")))
        assertFalse("nothing is made", File(dir, "gone").exists())
        File(dir, "000009.log").mkdir() // can't be read
        assertTrue(LogCut.cutIn(dir).startsWith("error "))
    }

    /** Built, and off until acceptance 10 of the bead has shown the loss. */
    @Test
    fun theManifestIsLeftAloneUnlessSwitchedOn() {
        put("000007.log", block)
        for (n in listOf("MANIFEST-000001", "MANIFEST-000002", "other")) put(n, half)
        put("CURRENT", "MANIFEST-000002\n".toByteArray())
        val before = state()
        assertEquals("clean size=32768", LogCut.cutIn(dir))
        assertEquals(before, state())
        assertEquals("clean size=32768 manifest cut bytes=60 size=224", LogCut.cutIn(dir, manifest = true))
        assertEquals(before - "MANIFEST-000002", state() - "MANIFEST-000002")
        put("CURRENT", "other\n".toByteArray())
        val named = state()
        assertEquals("clean size=32768 manifest no-name", LogCut.cutIn(dir, manifest = true))
        assertEquals(named, state())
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
        webView("160.0.8195.60")
        LogCut.beforeWebView(c)
        assertEquals(224L, File(dir, "000007.log").length())
        assertTrue(lines().single().contains("shell log cut not-needed"))
        fresh()
        put("000007.log", half)
        webView(null)
        LogCut.beforeWebView(c)
        assertEquals(164L, File(dir, "000007.log").length())
    }

    /** App.onCreate skipped, as while Android backs the app up: the first WebView's call cuts, a later one never. */
    @Test
    fun oncePerProcessWithoutAppOnCreate() {
        put("000007.log", half)
        LogCut.beforeWebView(c)
        assertEquals(164L, File(dir, "000007.log").length())
        put("000007.log", half) // the engine's own write, under way
        LogCut.beforeWebView(c)
        LogCut.atStart(c)
        assertEquals(224L, File(dir, "000007.log").length())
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

    /**
     * A size that differs between the read and the cut: left alone. This kernel file does so every time: it
     * reads as two bytes ("0\n", an unfinished header) and says its size is 0. Not covered here: a failing sync.
     */
    @Test
    fun aLogWhoseSizeChangedSinceTheReadIsLeftAlone() {
        val odd = File("/proc/self/oom_score_adj")
        assumeTrue(odd.canWrite())
        val was = odd.readText()
        java.nio.file.Files.createSymbolicLink(File(dir, "000007.log").toPath(), odd.toPath())
        LogCut.beforeWebView(c)
        val line = lines().single()
        assertTrue(line, Regex("shell log cut changed size=${was.length} ms=\\d+$").containsMatchIn(line))
        assertEquals(was, odd.readText())
    }

    /** The folder is the one the backup rules name: a changed path must not turn the cut off. */
    @Test
    fun theFolderIsTheOneInTheBackupRules() {
        val rules = File("src/main/res/xml/data_extraction_rules.xml").readText()
        assertTrue(rules.contains("path=\"${LogCut.DIR}\""))
    }

    /** K1 as an ordering: the call stands on the line before every WebView the app makes, and in App.onCreate. */
    @Test
    fun everyWebViewComesRightAfterTheCut() {
        val made = File("src/main/java").walk().filter { it.extension == "kt" }.flatMap { f ->
            val l = f.readLines()
            l.indices.filter { Regex("(?<![A-Za-z.])WebView\\([a-z]").containsMatchIn(l[it]) && "fun " !in l[it] && !l[it].trim().startsWith("*") }
                .map { Triple(f.name, l[it].trim(), l[it - 1].trim()) }
        }.toList()
        assertEquals("$made", 3, made.size)
        for ((file, line, above) in made) assertTrue("$file: $line", above.startsWith("LogCut.beforeWebView("))
        // This static call starts the engine too.
        val main = File("src/main/java/com/example/medtracker/MainActivity.kt").readText()
        assertTrue(Regex("LogCut\\.beforeWebView\\(this\\)[^\\n]*\\n\\s+WebView\\.setWebContentsDebuggingEnabled").containsMatchIn(main))
        val app = File("src/main/java/com/example/medtracker/Push.kt").readText()
        assertTrue(Regex("super\\.onCreate\\(\\)\\s+LogCut\\.atStart\\(this\\)").containsMatchIn(app))
    }
}
