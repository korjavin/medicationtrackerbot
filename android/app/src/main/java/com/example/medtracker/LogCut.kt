package com.example.medtracker

import android.app.Application
import android.content.Context
import android.os.SystemClock
import android.os.UserManager
import android.webkit.WebView
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.channels.FileChannel
import java.nio.channels.OverlappingFileLockException
import java.nio.file.StandardOpenOption
import java.time.Instant

/**
 * The cut (bd med-4kmt.13, docs/android.md → The cut of the database log). A stop can leave half a
 * record at the end of the local origin's LevelDB log. WebView below [Tables.FIXED] writes on behind it, and
 * the start after that finds a damaged log and deletes the whole database: the person's only copy.
 * So before the engine opens the file, the shell takes the unfinished end off, which the engine's own
 * reader would drop anyway. In every other case the file is not changed. The MANIFEST has the same format
 * and the same fault, so the one that CURRENT names gets the same cut.
 *
 * Once per process and finished before its first WebView: an ordering, never a timer. Nothing else in
 * that folder is ever written, renamed or deleted. The engine's LOCK file is opened in one place only,
 * [cutBoth], while this process has no engine yet: closing it later would drop the engine's own lock.
 *
 * After app.restart (bd med-4kmt.19) the old process may still hold that lock, and an engine opened over the
 * uncut log is the very loss the restart is there to prevent. So such a start tries again for about a second,
 * still before its first WebView.
 */
internal object LogCut {
    /** Whatever takes memory to set up: loaded by its first use, inside the try, not with [LogCut] at the call site. */
    private object Tables {
        /** The first WebView that no longer writes behind a half record. */
        val FIXED = longArrayOf(160, 0, 8195, 60)
        val VERSION = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)\\.(\\d+)")
        val LOG = Regex("[0-9]+\\.log")
        /** All of CURRENT, as the engine wants it: a name with no path in it and the line's end. */
        val CURRENT = Regex("(MANIFEST-[0-9]+)\n")
        val CRC = IntArray(256) { i ->
            var c = i
            repeat(8) { c = if (c and 1 != 0) (c ushr 1) xor 0x82f63b78.toInt() else c ushr 1 }
            c
        }
    }

    /** The local origin's database, as named in data_extraction_rules.xml; never an account's. */
    const val DIR = "app_webview/Default/IndexedDB/https_${LocalOrigin.HOST}_0.indexeddb.leveldb"

    private var done = false
    /** [atStart] found the lock held. Whether a restart brought this process is known only later, from the activity's intent. */
    private var retry = false
    private const val IN_USE = "in-use"

    /** App.onCreate. Before the first unlock the folder can't be read and no WebView can open: left to [beforeWebView]. */
    fun atStart(app: Application) {
        // Can't tell counts as locked: a try on an unreadable folder would use up the one cut.
        val unlocked = try { app.getSystemService(UserManager::class.java).isUserUnlocked } catch (_: Throwable) { false }
        if (unlocked) retry = once(app) == IN_USE
    }

    /**
     * Right before every WebView(...): App.onCreate does not run while Android backs the app up.
     * The lock makes a second caller wait for the first; the mark is set first, so that no failure
     * can bring the cut back once a WebView has the file open.
     */
    @Synchronized
    fun beforeWebView(c: Context) {
        // [atStart] cut nothing and no WebView came since: every one passes here first, and only the first finds retry set.
        if (retry && AppRestart.count > 0) done = false
        retry = false
        once(c)
    }

    /** What stood in the way of both files, or null. */
    @Synchronized
    private fun once(c: Context): String? {
        if (done) return null
        done = true
        // Every start runs this, so nothing in it may stop one: Throwable, out-of-memory included.
        try {
            val t0 = SystemClock.elapsedRealtime()
            val neither = try {
                if (!needed(webViewVersion())) "not-needed" else {
                    var answer = cutBoth(c, t0)
                    var tries = if (AppRestart.count > 0) 20 else 0
                    while (answer == IN_USE && tries-- > 0) {
                        Thread.sleep(50)
                        answer = cutBoth(c, t0)
                    }
                    // Uncut, the page must not open the database: it reads the last number and stops there.
                    if (answer == IN_USE && AppRestart.count > 0) AppRestart.carried = AppRestart.LIMIT
                    answer
                }
            } catch (e: Throwable) {
                "error ${e.javaClass.simpleName}"
            }
            if (neither != null) diag(c, "shell log cut $neither ms=${SystemClock.elapsedRealtime() - t0}")
            return neither
        } catch (_: Throwable) {
            return null
        }
    }

    /**
     * Both files under the engine's own lock, or neither and why: an old process of the app that still writes
     * would finish its record behind our cut, and that damages a healthy database. Only [once] may call
     * this: once an engine of ours is open, closing LOCK here would take its lock away.
     * The two lines' ms add up to all the time since [t0], the lock's release included.
     */
    private fun cutBoth(c: Context, t0: Long): String? {
        val dir = File(c.dataDir, DIR)
        if (!dir.isDirectory) return "no-folder"
        val lock = File(dir, "LOCK")
        if (!lock.exists()) return "no-lock" // nothing to take, so cut nothing: the safe side
        // WRITE alone neither creates nor empties the file. Closing it lets the lock go.
        val ch = FileChannel.open(lock.toPath(), StandardOpenOption.WRITE)
        val (t1, manifest) = try {
            val held = try { ch.tryLock() } catch (_: OverlappingFileLockException) { null }
            if (held == null) return IN_USE
            // The hook is acceptance 11's forced failure.
            said(c, "log", t0, guarded { DebugHooks.logCut(c); cutIn(dir) }) to cutManifest(dir)
        } finally {
            try { ch.close() } catch (_: Throwable) {}
        }
        said(c, "manifest", t1, manifest)
        return null
    }

    /** One file's line, its time counted from [since]; answers up to when. An error here does not reach the other file. */
    private fun said(c: Context, file: String, since: Long, kind: String): Long {
        val now = SystemClock.elapsedRealtime()
        try { diag(c, "shell $file cut $kind ms=${now - since}") } catch (_: Throwable) {}
        return now
    }

    /** From the package, which does not start the engine. */
    private fun webViewVersion(): String? =
        try { WebView.getCurrentWebViewPackage()?.versionName } catch (_: Throwable) { null }

    /** A version that can't be read needs it: a wrong skip costs the database. */
    fun needed(version: String?): Boolean {
        val v = Tables.VERSION.find(version ?: "")
            ?.groupValues?.drop(1)?.map { it.toLongOrNull() ?: return true } ?: return true
        val fixed = Tables.FIXED
        for (i in fixed.indices) if (v[i] != fixed[i]) return v[i] < fixed[i]
        return false
    }

    /** The log. Answers the kind (never a path or content) for the diagnostics line. */
    fun cutIn(dir: File): String {
        val names = dir.list() ?: return "error list"
        // By number, never by time: a restored backup has any times. Only this one is written on.
        val newest = names.filter { Tables.LOG.matches(it) }
            .mapNotNull { n -> n.removeSuffix(".log").toULongOrNull()?.let { it to n } }
            .maxByOrNull { it.first }?.second
        return if (newest == null) "no-log" else guarded { cut(File(dir, newest)) }
    }

    /** The MANIFEST that CURRENT names, and no other. CURRENT is only read. */
    fun cutManifest(dir: File): String = guarded {
        val current = File(dir, "CURRENT")
        if (!current.exists()) return@guarded "no-current"
        val name = Tables.CURRENT.matchEntire(current.readText())?.groupValues?.get(1) ?: return@guarded "no-name"
        val file = File(dir, name)
        if (file.exists()) cut(file) else "no-file"
    }

    private fun guarded(f: () -> String) = try { f() } catch (e: Throwable) { "error ${e.javaClass.simpleName}" }

    /** One shortening plus a sync, or nothing. Never CREATE: a file that vanished stays away. */
    private fun cut(file: File): String {
        val s = FileChannel.open(file.toPath(), StandardOpenOption.READ).use { ch -> scan { ch.read(it) } }
        if (s.end != End.UNFINISHED) return "${s.end.kind} size=${s.size}"
        val said = "cut bytes=${s.size - s.good} size=${s.size}"
        FileChannel.open(file.toPath(), StandardOpenOption.WRITE).use { ch ->
            if (ch.size() != s.size) return "changed size=${s.size}"
            ch.truncate(s.good)
            // The file is shorter from here on, so the line must not say "error", which means left alone.
            try { ch.force(true) } catch (e: Throwable) { return "$said unsynced ${e.javaClass.simpleName}" }
        }
        return said
    }

    enum class End(val kind: String) { CLEAN("clean"), UNFINISHED("unfinished"), BAD("bad") }

    /** [good]: where the last complete record ends. [size]: the bytes read, for [End.BAD] only up to that block. */
    class Scan(val end: End, val good: Long, val size: Long)

    private const val BLOCK = 32768
    private const val HEADER = 7

    /**
     * android/qa/leveldb-log.mjs (parseLog) block by block; that script's answer is right by
     * definition, and LogCutTest holds this one to it. A log is 32 KB blocks of pieces: masked CRC32C
     * (4), length (2), type (1: full, 2: first, 3: middle, 4: last), payload; under 7 bytes at a
     * block's end are padding. [read] fills the buffer as a channel does, -1 at the end.
     */
    fun scan(read: (ByteBuffer) -> Int): Scan {
        val b = ByteArray(BLOCK)
        val buf = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
        var start = 0L
        var good = 0L
        var inRecord = false
        while (true) {
            buf.clear()
            while (buf.hasRemaining()) if (read(buf) < 0) break
            val n = buf.position()
            val size = start + n
            var off = 0
            while (off < n && BLOCK - off >= HEADER) {
                if (n - off < HEADER) return Scan(End.UNFINISHED, good, size)
                val len = (b[off + 4].toInt() and 255) or ((b[off + 5].toInt() and 255) shl 8)
                val type = b[off + 6].toInt() and 255
                if (type == 0 && len == 0) { // a zeroed rest of the block
                    if (inRecord) return Scan(End.BAD, good, size)
                    break
                }
                val end = off + HEADER + len
                if (type !in 1..4 || end > BLOCK) return Scan(End.BAD, good, size)
                if (end > n) return Scan(End.UNFINISHED, good, size)
                if (mask(crc32c(b, off + 6, end)) != buf.getInt(off)) return Scan(End.BAD, good, size)
                // A first or full piece inside a record, or a middle or last one outside.
                if ((type <= 2) == inRecord) return Scan(End.BAD, good, size)
                inRecord = type == 2 || type == 3
                off = end
                if (!inRecord) good = start + end
            }
            start = size
            if (n < BLOCK) return Scan(if (inRecord) End.UNFINISHED else End.CLEAN, good, size)
        }
    }

    /** java.util.zip.CRC32C needs Android 14. */
    private fun crc32c(b: ByteArray, from: Int, to: Int): Int {
        val table = Tables.CRC
        var c = -1
        for (i in from until to) c = table[(c xor b[i].toInt()) and 255] xor (c ushr 8)
        return c.inv()
    }

    private fun mask(c: Int) = ((c ushr 15) or (c shl 17)) + 0xa282ead8.toInt()

    /** Into the log Copy diagnostics gives (MainActivity.diag's file and key). */
    private fun diag(c: Context, line: String) {
        val p = c.getSharedPreferences("diag", Context.MODE_PRIVATE)
        p.edit().putString("log", Diag.append(p.getString("log", "") ?: "", line, BuildConfig.BASE_DOMAIN, Instant.now().toString())).apply()
    }
}
