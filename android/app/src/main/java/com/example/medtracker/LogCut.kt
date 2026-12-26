package com.example.medtracker

import android.app.Application
import android.content.Context
import android.os.SystemClock
import android.os.UserManager
import android.webkit.WebView
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.channels.FileChannel
import java.nio.channels.OverlappingFileLockException
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.time.Instant

/**
 * The cut (bd med-4kmt.13, docs/android.md → The cut of the database log). A stop can leave half a
 * record at the end of the local origin's LevelDB log. WebView below [Tables.FIXED] writes on behind it, and
 * the start after that finds a damaged log and deletes the whole database: the person's only copy.
 * So before the engine opens the file, the shell takes the unfinished end off, which the engine's own
 * reader would drop anyway. From that version on it stays; everything else here is for every version, because a
 * write refused on a full phone still damages the log there. In every other case the file is not changed. The
 * MANIFEST has the same format and the same fault, so the one that CURRENT names gets the same cut.
 *
 * Where one of the two is damaged in a way the engine reports ([End.BAD]), it would delete the whole database.
 * So the folder is moved out of its reach, as it is (bd med-4kmt.22, [setAside]); the engine starts an empty
 * one, which the page tells from a new install (LocalState). Only an erase deletes what was set aside.
 *
 * Two answers for the log take a look at what stands behind the half entry (bd med-4kmt.24, [entriesBehind]). A full
 * phone refuses a write at a multiple of 4,096, and the engine's own clean-up goes through behind it: [End.BAD], but
 * nothing of the person's is there, so the log is cut after all, its end kept in a file ([repair]). The other way
 * round, an unfinished end with a whole save behind it is set aside like a bad one: the engine would open the
 * database without that save, and say nothing.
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
        val SQLITE = Regex("0|[A-Z2-7]{52}")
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
    /** Where a newer WebView may keep the same database in SQLite instead (bd med-78aw); in the backup rules too. Only looked at. */
    const val SQLITE_DIR = "app_webview/Default/IndexedDB/https_${LocalOrigin.HOST}_0"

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
            try { diag(c, "shell engine ${engine(c)} webview=${webViewVersion()}") } catch (_: Throwable) {}
            val t0 = SystemClock.elapsedRealtime()
            val neither = try {
                var answer = cutBoth(c, t0)
                var tries = if (AppRestart.count > 0) 20 else 0
                while (answer == IN_USE && tries-- > 0) {
                    Thread.sleep(50)
                    answer = cutBoth(c, t0)
                }
                // Unchecked, the page must not open the database: it reads the last number and stops there.
                if (answer == IN_USE && AppRestart.count > 0) AppRestart.carried = AppRestart.LIMIT
                answer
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
        val cuts = needed(webViewVersion())
        val lock = File(dir, "LOCK")
        if (!lock.exists()) return "no-lock" // nothing to take, so cut nothing: the safe side
        // WRITE alone neither creates nor empties the file. Closing it lets the lock go.
        val ch = FileChannel.open(lock.toPath(), StandardOpenOption.WRITE)
        val (t1, manifest) = try {
            val held = try { ch.tryLock() } catch (_: OverlappingFileLockException) { null }
            if (held == null) return IN_USE
            bad = false
            look = null
            // Read before either is cut: when one of them is damaged, the folder goes as it is.
            val read = cutManifest(dir, write = false)
            val manifestBad = bad
            // The hook is acceptance 11's forced failure.
            var log = guarded { DebugHooks.logCut(c); cutIn(dir, write = cuts && !manifestBad) }
            look?.let {
                // Whatever fails in here leaves it at bad: set aside.
                try {
                    val almost = it.almost(manifestBad)
                    if (almost != null) log += " almost $almost" else {
                        log = repair(c, it)
                        bad = false
                    }
                } catch (_: Throwable) {}
            }
            look = null // its bytes
            if (bad) {
                val aside = setAside(c, dir)
                said(c, "log", t0, ifBad(log, aside)) to ifBad(read, aside)
            } else {
                val since = said(c, "log", t0, log)
                // An error can have ended the first read, and this one finds the damage.
                val again = cutManifest(dir, write = cuts)
                since to if (bad) ifBad(again, setAside(c, dir)) else again
            }
        } finally {
            try { ch.close() } catch (_: Throwable) {}
        }
        said(c, "manifest", t1, manifest)
        return null
    }

    private fun ifBad(kind: String, aside: String) = if (kind.startsWith(End.BAD.kind) || kind.startsWith(BEHIND)) kind + aside else kind

    /** Whether the database must not stay where it is: [cut] found a file [End.BAD], or a save behind the log's end. Only under [once]'s lock. */
    private var bad = false
    /** What stands behind a bad log's first damaged piece, if there is anything whole. Only under [once]'s lock. */
    private var look: Look? = null
    private const val BEHIND = "behind"

    /**
     * Cuts a bad log that [Look.almost] has nothing against. The end goes into a file of its own first, under a new
     * number each time: evidence, not a way back, so on a phone without any room the log is cut all the same. Throws
     * while the log is still as it was; the folder is then set aside.
     */
    private fun repair(c: Context, l: Look): String {
        val unkept = if (keepEnd(c, l)) "" else " unkept"
        val unsynced = shorten(l.file, l.size, l.scan.good) ?: throw IllegalStateException("changed")
        return "repaired$unkept bytes=${l.size - l.scan.good} cleanups=${l.entries.size} size=${l.size}$unsynced"
    }

    private fun keepEnd(c: Context, l: Look): Boolean {
        var kept: File? = null
        return try {
            DebugHooks.keepEnd(c)
            val end = RandomAccessFile(l.file, "r").use { f ->
                ByteArray(Math.toIntExact(l.size - l.scan.good)).also { f.seek(l.scan.good); f.readFully(it) }
            }
            val file = generateSequence(1) { it + 1 }.map { File(c.noBackupFilesDir, "$ASIDE$it.end") }.first { !it.exists() }
            kept = file
            FileOutputStream(file).use { it.write(end); it.fd.sync() }
            true
        } catch (_: Throwable) {
            try { kept?.delete() } catch (_: Throwable) {} // a part of it is no evidence; left over, an erase finds it
            false
        }
    }

    /**
     * To no_backup, which no backup takes: by name only, so it needs no room, and never as a copy. Each time a new
     * number. The blobs first: next to a fresh database the engine deletes them, so a kill in between must leave the
     * damaged one, and the next start then finds it and moves the rest to the same number. LOCK goes along, still held.
     * A move that fails leaves the start as it was without it: the engine deletes the database.
     */
    private fun setAside(c: Context, dir: File): String = try {
        val blobs = File(dir.path.removeSuffix("leveldb") + "blob")
        fun place(n: Int, kind: String) = File(c.noBackupFilesDir, "$ASIDE$n.$kind")
        val n = generateSequence(1) { it + 1 }.first { !place(it, "leveldb").exists() && !(blobs.exists() && place(it, "blob").exists()) }
        // For the line only: names and lengths, no contents.
        val size = try {
            " bytes=" + listOf(dir, blobs).sumOf { d -> d.walk().onFail { _, e -> throw e }.filter { it.isFile }.sumOf { it.length() } }
        } catch (_: Throwable) { "" }
        val withBlobs = blobs.exists()
        if (withBlobs) move(blobs, place(n, "blob"))
        try {
            DebugHooks.setAside(c)
            move(dir, place(n, "leveldb"))
        } catch (e: Throwable) {
            if (withBlobs) try { move(place(n, "blob"), blobs) } catch (_: Throwable) {} // else an erase finds them
            throw e
        }
        " aside$size"
    } catch (e: Throwable) {
        " aside failed ${e.javaClass.simpleName}"
    }

    private fun move(from: File, to: File) {
        Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE)
    }

    private const val ASIDE = "wg-aside-"

    /** The first WebView with any code that opens [SQLITE_DIR], behind a switch that is off (bucket_context.cc). */
    private const val SQLITE_SINCE = 140

    /**
     * An erase: everything [setAside] ever moved and [repair] ever kept, and records an Android backup brought in SQLite
     * to a WebView that can't open them (bd med-78aw). From [SQLITE_SINCE] on, or when the version can't be read, that
     * folder may be the open database: left alone. False when something is left, or when a folder that is there can't be read.
     * [butTaken]: not yet what [takeStore] moved, which can still go back.
     */
    fun eraseAside(c: Context, butTaken: Boolean = false): Boolean {
        val major = webViewVersion()?.substringBefore('.')?.toIntOrNull()
        val unread = major == null || major >= SQLITE_SINCE || File(c.dataDir, SQLITE_DIR).deleteRecursively()
        return eraseMoved(c, butTaken) && unread
    }

    private fun eraseMoved(c: Context, butTaken: Boolean): Boolean {
        val place = c.noBackupFilesDir
        val all = place.listFiles { f -> f.name.startsWith(ASIDE) } ?: return !place.exists()
        return all.count { !(butTaken && it.name.startsWith(TAKEN)) && !it.deleteRecursively() } == 0
    }

    /** What an erase moved out of the engine's reach; [ASIDE], so that every later erase finds a left-over one. */
    private const val TAKEN = "${ASIDE}erase-"

    /**
     * An erase (bd med-4kmt.34): the local origin's database, in either engine's folder, to no_backup by name. That needs nothing
     * readable inside it, where the engine can't delete a database it can't open. Answers what puts it back, or null:
     * nothing has moved. Never while the engine holds it ([held]).
     */
    fun takeStore(c: Context): (() -> Unit)? {
        val moved = mutableListOf<Pair<File, File>>()
        val back = { moved.asReversed().forEach { (from, to) -> try { move(to, from) } catch (_: Throwable) {} } }
        return try {
            for (path in listOf(DIR.removeSuffix("leveldb") + "blob", DIR, SQLITE_DIR)) {
                val from = File(c.dataDir, path)
                if (!from.exists()) continue
                // A folder nobody may write in can't be moved to another one.
                from.setReadable(true)
                from.setWritable(true)
                from.setExecutable(true)
                val to = generateSequence(1) { it + 1 }.map { File(c.noBackupFilesDir, "$TAKEN$it") }.first { !it.exists() }
                DebugHooks.setAside(c)
                move(from, to)
                moved += from to to
            }
            back
        } catch (_: Throwable) {
            back()
            null
        }
    }

    /**
     * After an erase: the blobs' folder, empty, which holds no database for any engine but is in the backup's list. With nothing to
     * back up the transport refuses the app, and the last backup would keep the erased records.
     */
    fun leaveToBackUp(c: Context): Boolean = File(c.dataDir, DIR.removeSuffix("leveldb") + "blob").let { it.mkdirs() || it.isDirectory }

    /**
     * Whether this process, and so the engine in it, has a file of the local origin's database open. A database that can't be
     * opened never is. Can't tell counts as held.
     */
    fun held(fds: File = File("/proc/self/fd")): Boolean = try {
        fds.list()!!.any { n ->
            try {
                Files.readSymbolicLink(File(fds, n).toPath()).toString().contains("/$SQLITE_DIR") // [DIR] starts with it
            } catch (_: NoSuchFileException) { false } // closed meanwhile
        }
    } catch (_: Throwable) { true }

    /** One file's line, its time counted from [since]; answers up to when. An error here does not reach the other file. */
    private fun said(c: Context, file: String, since: Long, kind: String): Long {
        val now = SystemClock.elapsedRealtime()
        try { diag(c, "shell $file cut $kind ms=${now - since}") } catch (_: Throwable) {}
        return now
    }

    /**
     * Which kind of database this start finds, as the WebView itself tells it (bucket_context.cc, bd med-78aw): anything in
     * the LevelDB folder, a file named like a database (0, or a hash in base32) in the SQLite one. Names only, nothing is opened.
     * "both", or "sqlite" on a WebView before 159, says that records lie there unread (docs/android.md, Local mode backup).
     */
    fun engine(c: Context): String {
        val levelDb = !File(c.dataDir, DIR).list().isNullOrEmpty()
        val sqlite = File(c.dataDir, SQLITE_DIR).list()?.any { Tables.SQLITE.matches(it) } == true
        return if (levelDb && sqlite) "both" else if (levelDb) "leveldb" else if (sqlite) "sqlite" else "none"
    }

    /** From the package, which does not start the engine. */
    private fun webViewVersion(): String? =
        try { WebView.getCurrentWebViewPackage()?.versionName } catch (_: Throwable) { null }

    /** Whether an unfinished end must be cut, and nothing else. A version that can't be read needs it: a wrong skip costs the database. */
    fun needed(version: String?): Boolean {
        val v = Tables.VERSION.find(version ?: "")
            ?.groupValues?.drop(1)?.map { it.toLongOrNull() ?: return true } ?: return true
        val fixed = Tables.FIXED
        for (i in fixed.indices) if (v[i] != fixed[i]) return v[i] < fixed[i]
        return false
    }

    /** The log. Answers the kind (never a path or content) for the diagnostics line. */
    fun cutIn(dir: File, write: Boolean = true): String {
        val names = dir.list() ?: return "error list"
        // By number, never by time: a restored backup has any times. Only this one is written on.
        val newest = names.filter { Tables.LOG.matches(it) }
            .mapNotNull { n -> n.removeSuffix(".log").toULongOrNull()?.let { it to n } }
            .maxByOrNull { it.first }?.second
        return if (newest == null) "no-log" else guarded { cut(File(dir, newest), write, log = true) }
    }

    /** The MANIFEST that CURRENT names, and no other. CURRENT is only read. */
    fun cutManifest(dir: File, write: Boolean = true): String = guarded {
        val current = File(dir, "CURRENT")
        if (!current.exists()) return@guarded "no-current"
        val name = Tables.CURRENT.matchEntire(current.readText())?.groupValues?.get(1) ?: return@guarded "no-name"
        val file = File(dir, name)
        if (file.exists()) cut(file, write) else "no-file"
    }

    private fun guarded(f: () -> String) = try { f() } catch (e: Throwable) { "error ${e.javaClass.simpleName}" }

    /** One shortening plus a sync, or nothing. Never CREATE: a file that vanished stays away. */
    private fun cut(file: File, write: Boolean = true, log: Boolean = false): String {
        val s = FileChannel.open(file.toPath(), StandardOpenOption.READ).use { ch -> scan { ch.read(it) } }
        if (s.end == End.BAD) {
            bad = true
            // A look that fails leaves it at bad.
            if (log) look = try { lookBehind(file, s).takeIf { it.entries.isNotEmpty() } } catch (_: Throwable) { null }
        }
        var failed = ""
        if (log && s.end == End.UNFINISHED) {
            // A look that fails says nothing bad about the file: on as if nothing stood behind.
            val behind = try {
                lookBehind(file, s).perhapsASave()
            } catch (e: Throwable) {
                failed = " look error ${e.javaClass.simpleName}"
                false
            }
            if (behind) {
                bad = true
                return "$BEHIND size=${s.size}"
            }
        }
        if (s.end != End.UNFINISHED || !write) return "${s.end.kind} size=${s.size}$failed"
        val unsynced = shorten(file, s.size, s.good) ?: return "changed size=${s.size}"
        return "cut bytes=${s.size - s.good} size=${s.size}$unsynced$failed"
    }

    /** Twice, for an error that passes. */
    private fun lookBehind(file: File, s: Scan) = try { Look(file, s) } catch (_: Throwable) { Look(file, s) }

    /** Null: not [from] bytes long any more, so left alone. Else what the line says of the sync, "" if all went well. */
    private fun shorten(file: File, from: Long, to: Long): String? =
        FileChannel.open(file.toPath(), StandardOpenOption.WRITE).use { ch ->
            if (ch.size() != from) return null
            ch.truncate(to)
            // The file is shorter from here on, so the line must not say "error", which means left alone.
            try { ch.force(true); "" } catch (e: Throwable) { " unsynced ${e.javaClass.simpleName}" }
        }

    /**
     * A whole entry behind a half one (or in place of its second part), [start] and [end] counted from the half one's start.
     * [undone]: a clean-up by L2r, the only one that puts.
     */
    class Entry(val start: Int, val end: Int, val cleanUp: Boolean, val undone: Boolean)

    /** What stands behind the piece at which the reading of [file] ended. */
    private class Look(val file: File, val scan: Scan) {
        val size = file.length() // for [End.BAD] the scan's is only up to that block
        private val tail = scan.tail ?: RandomAccessFile(file, "r").use { f ->
            ByteArray(Math.toIntExact(size - scan.at)).also { f.seek(scan.at); f.readFully(it) }
        }
        val entries = entriesBehind(tail)

        /**
         * Behind an unfinished end: a whole entry that is no clean-up. The mark that an undo is over is one here only if no
         * part of a split entry stands there too. With deletes alone such a part is not seen (a named limit, bd med-4kmt.31).
         */
        fun perhapsASave() = entries.any { !it.cleanUp } || (entries.any { it.undone } && pieceBehind())

        /** Whether a whole piece that is none of [entries] stands there: a part of a split entry, perhaps a confirmed save. */
        private fun pieceBehind(): Boolean {
            var q = 1
            var i = 0
            while (q + HEADER <= tail.size) {
                if (q == entries.getOrNull(i)?.start) q = entries[i++].end
                else if (pieceEnd(tail, q, tail.size) != null) return true
                else q++
            }
            return false
        }

        /** decide in leveldb-log.mjs: why this is not the one shape that is repaired, in a word for the line; null: it is. */
        fun almost(manifestBad: Boolean): String? {
            fun onGrid(e: Entry) = (scan.at + e.start) % GRID == 0L
            fun toTheEnd(from: List<Entry>) = from.indices.all { from[it].end == (from.getOrNull(it + 1)?.start ?: tail.size) }
            val p = entries[0].start
            // Right at the start: a whole entry where an open record should go on. The refused entry lay across a block's
            // border: its first part is whole up to there, the second is missing altogether.
            val secondPart = p == 0 && scan.open
            return when {
                manifestBad -> "manifest"
                // The half entry's header is whole and one that LevelDB writes: type 1 to 4, a length that ends inside the block.
                !secondPart && (p < HEADER || tail[6] !in 1..4 || scan.at % BLOCK + HEADER + length(tail, 0) > BLOCK) -> "header"
                // A chain that starts right further on: what stands before it is not the half entry alone.
                !(if (secondPart) scan.at % BLOCK == 0L else onGrid(entries[0])) -> if ((1 until entries.size).any { i ->
                        onGrid(entries[i]) && entries.subList(i, entries.size).let { rest -> toTheEnd(rest) && rest.all { it.cleanUp } }
                    }) "between" else "grid"
                !secondPart && p >= HEADER + length(tail, 0) -> "whole"
                // Any whole piece before the first entry: part of a split one, perhaps a confirmed save.
                (1 until p).any { pieceEnd(tail, it, p) != null } -> "between"
                !toTheEnd(entries) -> "gap"
                !entries.all { it.cleanUp } -> "other"
                else -> null
            }
        }
    }

    /** A full phone refuses a write at a multiple of this. */
    private const val GRID = 4096L

    private fun length(b: ByteArray, at: Int) = (b[at + 4].toInt() and 255) or ((b[at + 5].toInt() and 255) shl 8)

    /** Where the piece at [q] ends, null if there is none: type 1 to 4, all of it before [to], its check number right. */
    private fun pieceEnd(b: ByteArray, q: Int, to: Int): Int? {
        if (q + HEADER > to || b[q + 6] !in 1..4) return null
        val end = q + HEADER + length(b, q)
        return end.takeIf { it <= to && mask(crc32c(b, q + 6, it)) == ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getInt(q) }
    }

    /** Every whole entry in [b], which starts at a damaged or half piece, found byte by byte (entriesBehind in leveldb-log.mjs). */
    fun entriesBehind(b: ByteArray): List<Entry> {
        val buf = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
        val found = mutableListOf<Entry>()
        var q = 0
        while (q + HEADER <= b.size) {
            val end = q + HEADER + length(b, q)
            // The content first: it costs a few bytes, the check number the whole length.
            val only = if (b[q + 6] == 1.toByte() && end <= b.size) cleanUp(buf, q + HEADER, end) else null
            if (only == null || pieceEnd(b, q, b.size) == null) { q++; continue }
            val op = q + HEADER + 12 // behind the batch's own header: 1 is a put
            found += Entry(q, end, only, undone = only && op < end && b[op] == 1.toByte())
            q = end
        }
        return found
    }

    /**
     * A write batch, whole and with nothing left over: does it only delete, and only under the engine's own prefix
     * (IndexedDB's notes for undoing a save, 00 00 00 00 32)? Then it is a clean-up: it confirms nothing, and the
     * engine does it again at its next start. Null: no batch.
     * L2r (bd med-4kmt.28): so is the one put that says an undo is over, alone in its entry: key 00 00 00 00 32 01 and
     * the save's number (one varint), value 10 01. A commit's mark has an empty value; with undo writes in the same
     * entry it is none.
     */
    private fun cleanUp(b: ByteBuffer, from: Int, end: Int): Boolean? {
        if (end - from < 12) return null
        var i = from + 12
        /** A length and that many bytes: where they start, [i] then behind them; -1: not in here. */
        fun bytes(): Int {
            var n = 0
            var shift = 0
            while (true) {
                if (i >= end || shift > 28) return -1
                val x = b.get(i++).toInt()
                n = n or ((x and 127) shl shift)
                if (x >= 0) break
                shift += 7
            }
            if (n < 0 || n > end - i) return -1
            i += n
            return i - n
        }
        var ops = 0
        var only = true
        var undone = false
        while (i < end) {
            val tag = b.get(i++).toInt()
            if (tag != 0 && tag != 1) return null
            val key = bytes()
            if (key < 0) return null
            val keyEnd = i
            val own = keyEnd - key >= 5 && b.getInt(key) == 0 && b.get(key + 4) == 0x32.toByte()
            only = only && tag == 0 && own
            if (tag == 1) {
                val value = bytes()
                if (value < 0) return null
                undone = own && keyEnd - key > 6 && b.get(key + 5) == 1.toByte() && oneVarint(b, key + 6, keyEnd) &&
                    i - value == 2 && b.get(value) == 0x10.toByte() && b.get(value + 1) == 1.toByte()
            }
            ops++
        }
        return if (ops == b.getInt(from + 8)) only || (ops == 1 && undone) else null
    }

    /** One varint and nothing more: at most 10 bytes, only the last without the high bit. */
    private fun oneVarint(b: ByteBuffer, from: Int, to: Int) = to - from in 1..10 && (from until to).all { (b.get(it) >= 0) == (it == to - 1) }

    enum class End(val kind: String) { CLEAN("clean"), UNFINISHED("unfinished"), BAD("bad") }

    /**
     * [good]: where the last complete record ends. [size]: the bytes read, for [End.BAD] only up to that block.
     * [at]: where the piece starts that ended the reading, for [End.BAD] the first damaged one.
     * [open]: bad only because at [at] another record starts while one with content is still open.
     * [tail]: of an unfinished log the bytes from [at] on, so that they need no second reading; null where they were not kept.
     */
    class Scan(val end: End, val good: Long, val size: Long, val at: Long, val open: Boolean = false, val tail: ByteArray? = null)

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
        var held = false // the open record has content already
        while (true) {
            buf.clear()
            while (buf.hasRemaining()) if (read(buf) < 0) break
            val n = buf.position()
            val size = start + n
            var off = 0
            while (off < n && BLOCK - off >= HEADER) {
                val at = start + off
                if (n - off < HEADER) return Scan(End.UNFINISHED, good, size, at, tail = b.copyOfRange(off, n))
                val len = length(b, off)
                val type = b[off + 6].toInt() and 255
                if (type == 0 && len == 0) { // a zeroed rest of the block
                    if (inRecord) return Scan(End.BAD, good, size, at)
                    break
                }
                val end = off + HEADER + len
                // In the last, partly filled block the file ends here for the engine, whatever type and length say.
                if (end > n && n < BLOCK) return Scan(End.UNFINISHED, good, size, at, tail = b.copyOfRange(off, n))
                if (end > BLOCK) return Scan(End.BAD, good, size, at)
                if (mask(crc32c(b, off + 6, end)) != buf.getInt(off)) return Scan(End.BAD, good, size, at)
                // Never written, but the engine's own numbers for "end of file" and, outside a record, "pass over".
                if (type == 5) {
                    var all = size // [cut] wants the whole file's
                    do { buf.clear(); val r = read(buf); all += maxOf(r, 0) } while (r >= 0)
                    return Scan(End.UNFINISHED, good, all, at)
                }
                if (type == 6 && !inRecord) { off = end; continue }
                if (type !in 1..4) return Scan(End.BAD, good, size, at)
                // A first or full piece inside a record that has content, or a middle or last one outside.
                if (if (type <= 2) held else !inRecord) return Scan(End.BAD, good, size, at, open = type <= 2)
                inRecord = type == 2 || type == 3
                held = inRecord && (len > 0 || held)
                off = end
                if (!inRecord) good = start + end
            }
            start = size
            if (n < BLOCK) return Scan(if (inRecord) End.UNFINISHED else End.CLEAN, good, size, size, tail = ByteArray(0))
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
