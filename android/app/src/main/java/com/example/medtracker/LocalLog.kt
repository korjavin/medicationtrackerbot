package com.example.medtracker

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.channels.FileChannel
import java.nio.charset.CharacterCodingException
import java.nio.file.StandardOpenOption
import java.util.UUID
import java.util.concurrent.Executors
import java.util.zip.CRC32

/**
 * The app's own log of the local records (bd med-4kmt.14.1): the WebView can delete the database that
 * holds the only copy, so the page also sends every stored row here (med-4kmt.14.3) and a lost database
 * is rebuilt from it (med-4kmt.14.5). One append-only file per address, noBackupFilesDir/log/<address>/,
 * never in a backup list (BackupRulesTest). The shell never parses or logs a body, an id or a type.
 *
 * Everything runs on [worker], in the order asked: whatever was queued before an erase or a new
 * generation is written before it, and what comes after finds no log or another generation.
 */
object LocalLog {
    /** The release gate: off = no op is listed or answered and no directory is made. Only tests set it. */
    internal var on = BuildConfig.LOCAL_LOG

    /** The one op answered behind the app lock: it returns nothing but {done} or an error. */
    const val APPEND = "log.append"
    /** Their answers show the content; one that is ready after the app locked is withheld. */
    val SHOWS = setOf("log.info", "log.read")

    fun isOp(op: String) = op.startsWith("log.")

    /** The one writer; process-wide, so an activity recreated meanwhile shares it. */
    internal val worker = Executors.newSingleThreadExecutor()
    private val logs = HashMap<File, LogFile>() // worker only
    internal val told = HashSet<String>() // worker only: the failure kinds that already have their line

    /** Tests, on [worker]: the next op looks at the files again, as after a start. */
    internal fun forget() = logs.clear()

    private fun dir(c: Context, address: String): File {
        require(LocalOrigin.validHost(address)) // one directory name, whatever the caller
        return File(File(c.noBackupFilesDir, "log"), address)
    }

    /** Only tests set it: a disk that does not confirm. */
    @Volatile internal var sync = LogFile.SYNC

    private fun log(c: Context, address: String) = dir(c, address).let { d -> logs.getOrPut(d) { LogFile(d, sync = { sync(it) }) } }

    /**
     * The id of a log.append message as the page writes it, {op, args, id} (native/index.js call), read
     * without parsing the rows in between: up to [LogFile.MAX] characters must not hold the main thread.
     * Null for any other message, which is parsed as usual, so another order only costs time.
     */
    fun appendId(data: String?): Long? =
        if (data?.startsWith("{\"op\":\"$APPEND\",") == true) APPEND_END.find(data.takeLast(32))?.groupValues?.get(1)?.toLong() else null
    private val APPEND_END = Regex(",\"id\":(\\d{1,15})\\}$")

    /** [address]: the host of the calling page. [read], [diag] and [reply] run on [worker]. */
    fun handle(c: Context, address: String, op: String, read: () -> JSONObject?, diag: (String) -> Unit, reply: (Any?, String?) -> Unit) {
        worker.execute {
            var args: JSONObject? = null
            // Throwable: a log too big for the heap is an OutOfMemoryError, which must not end the app.
            runCatching {
                args = read()
                val log = log(c, address)
                try {
                    answer(log, op, args)
                } finally {
                    log.trouble?.let { diag("shell log $it") } // no op fails for it
                    log.trouble = null
                }
            }.fold({ reply(it, null) }) { e ->
                val error = (e as? LogFile.Refused)?.message ?: when (op) {
                    "log.info", "log.read" -> "read failed"
                    "log.erase" -> "erase failed"
                    else -> "write failed"
                }
                val line = "shell $op $error ${e.javaClass.simpleName}"
                if (told.add(line)) diag(if (op == APPEND) "$line rows ${args?.optJSONArray("rows")?.length() ?: 0}" else line)
                reply(null, error)
            }
        }
    }

    /**
     * The argument [name], its first [values] when absent. Any other value is refused, never ignored: that
     * would drop a log the page asked to keep, or pass one answer off as another.
     */
    private fun <T : Any> choice(args: JSONObject?, name: String, vararg values: T): T {
        val v = args?.opt(name) ?: return values[0]
        return values.find { it == v } ?: throw LogFile.Refused("unsupported: $name")
    }

    /** local.reset's {keepLog}. Null: refused, also with the gate off, where no log is kept. */
    fun keepLog(args: JSONObject?): Boolean? =
        runCatching { choice(args, "keepLog", false, true) }.getOrNull()?.takeIf { on || !it }

    private fun answer(log: LogFile, op: String, args: JSONObject?): JSONObject {
        val gen = args?.opt("gen")
        val out = JSONObject()
        when (op) {
            "log.info" -> log.info().let {
                out.put("gen", it.gen ?: JSONObject.NULL).put("complete", it.complete)
                    .put("entries", it.entries).put("chars", it.chars)
                    .put("max", LogFile.MAX).put("maxAppend", LogFile.MAX_APPEND)
                    .put("damaged", it.damaged).put("kept", log.kept())
            }
            "log.begin" -> log.begin(gen, choice(args, "old", LogFile.DROP, LogFile.ASIDE, LogFile.KEEP))
            APPEND -> out.put("done", log.append(gen, entries(args?.opt("rows"))))
            "log.complete" -> log.complete(gen)
            "log.read" -> log.read(choice(args, "damaged", false, true)).let { (g, bodies) -> out.put("gen", g).put("rows", JSONArray(bodies)) }
            "log.erase" -> if (!log.erase()) throw IOException()
            else -> throw LogFile.Refused("unsupported: $op")
        }
        return out
    }

    /** Null when any row is not {id, type, ts, del, body, clean?} of the right kinds. */
    private fun entries(rows: Any?): List<LogFile.Entry>? {
        if (rows !is JSONArray) return null
        return List(rows.length()) {
            val r = rows.opt(it) as? JSONObject ?: return null
            LogFile.Entry(
                r.opt("id") as? String ?: return null,
                r.opt("type") as? String ?: return null,
                (r.opt("ts") as? Number)?.toDouble()?.takeIf { ts -> ts.isFinite() } ?: return null,
                r.opt("del") as? Boolean ?: return null,
                r.opt("body") as? String ?: return null,
                (r.opt("clean") ?: false) as? Boolean ?: return null,
            )
        }
    }

    /**
     * For local.reset and LocalWipe, from the main thread: [done] runs there, true only when no file of
     * this address's log is left; with [keep], when the active one is set aside as a kept log. Without a log
     * to delete and with the gate off it runs at once.
     */
    fun erase(c: Context, address: String, keep: Boolean = false, done: (Boolean) -> Unit) {
        // Not the address's own folder: after an erase the disk did not confirm it is gone, and still to be confirmed (S9b).
        if (!on && !dir(c, address).parentFile!!.exists()) return done(true)
        worker.execute {
            val gone = runCatching { log(c, address).run { if (keep) keep().let { true } else erase() } }.getOrDefault(false)
            Handler(Looper.getMainLooper()).post { done(gone) }
        }
    }
}

/**
 * One address's log: `active` in [dir], a run of records, each
 *   magic (4) · kind (1) · payload length (4) · CRC-32 over kind, length and payload (4) · payload
 * The first is [GEN]; [COMPLETE] marks the log complete (both: format version, [tag]). An entry is
 * [MORE], or [LAST] when it ends its append: an append whose LAST is not there is no part of the log, so
 * a stop in the middle leaves all of its rows or none. The magic starts with a byte UTF-8 never has: the
 * next record can be found behind a broken one. No Android types: LogFileTest runs it on the JVM.
 * Not thread-safe.
 *
 * Beside it (bd med-4kmt.14.2): `keep-*`, logs the page asked to keep, which only [erase] deletes, and
 * `aside-*`, which go once the log that took their place is complete. Nothing reads either.
 */
class LogFile(
    private val dir: File,
    /** Returns only when a directory's names are on the disk. Tests: one that fails. */
    private val sync: (File) -> Unit = SYNC,
    /** Returns only when the bytes are on the disk. Tests: a write that fails halfway. */
    private val write: (RandomAccessFile, ByteArray) -> Unit = { f, bytes -> f.write(bytes); f.fd.sync() },
) {
    /** The answer is [message]. */
    open class Refused(message: String) : Exception(message)
    /** Broken elsewhere than at an end a stop cut short (S2): nothing is cut, appended or thrown away. */
    class Damaged : Refused("damaged")

    /** [clean]: like a deletion, what it replaces leaves the file at the next start (S12); the page says which rows. */
    class Entry(val id: String, val type: String, val ts: Double, val del: Boolean, val body: String, val clean: Boolean = false)

    /** [entries] and [chars]: one per type and id, the highest stamp. [end]: behind the last whole append. */
    data class State(val gen: String?, val complete: Boolean, val damaged: Boolean, val end: Long, val entries: Int, val chars: Long)

    /** [at]: where its record starts. [again]: the file holds an older entry of it too. */
    private class Row(val ts: Double, val flags: Int, val chars: Int, val body: String?, val at: Long, val size: Int, var again: Boolean)
    /** [stale]: the bytes of the entries another one of the same key replaces. */
    private class Seen(val state: State, val rows: Collection<Row>, val stale: Long)

    private val file = File(dir, "active")
    /** The next `active` while it is written. */
    private val tmp = File(dir, "active.tmp")
    /** Whether this process has looked for something to rewrite. */
    private var swept = false
    /** What failed without failing an op (a rewrite, [hurt]), until [LocalLog] has told it. */
    internal var trouble: String? = null
    /** The log a [begin] replaces, until the new one is on the disk: as long as it is there, it is the log. */
    private val replaced = File(dir, "active.replaced")
    /** The generation, a dot and what tells this one log from every other, also of the same generation; [scan] reads it. */
    private var tag = ""
    /** An empty file, there since [complete] answered: the "complete" line alone could be lost with the file's end. */
    private val completed get() = File(dir, COMPLETED + tag)
    /**
     * An empty file: answered rows of the log [its] went bad (S11). The next process would take them for a stop's
     * end and cut them. Its name ends with where the answered part ended: what a failed append left behind that is none of it.
     */
    private fun hurt(its: String): File? = dir.listFiles().orEmpty().find { it.name.startsWith("$HURT$its-") }
    /** What the file held when it was last looked at; [State.entries] is -1 after an append. */
    private var known: State? = null
    /** The log ([tag]) this process last found whole or wrote to, and up to where. Unlike [known] it outlives a begin, keep or erase that failed. */
    private var answered = "" to 0L
    /** Whether the disk is known to have the names in [dir] as they are; asked before the first "done". */
    private var named = false

    /** Takes back a begin that failed or was stopped. Until that works nothing is answered. */
    private fun takeBack() {
        if (!replaced.exists()) return
        known = null
        named = false
        if (!replaced.renameTo(file)) throw IOException()
    }

    /** The first call reads and checks the whole file; everything here waits for it. */
    private fun state(): State {
        takeBack()
        if (!file.isFile) return NONE.also { known = null }
        val before = known
        if (before != null && file.length() >= before.end) return before
        val its = tag
        val seen = scan(Long.MAX_VALUE)
        var s = seen.state
        if (before != null) s = spoiled(s, its) // shorter than what this process answered
        else if (answered.let { (log, end) -> log == tag && s.end < end }) s = spoiled(s, tag)
        // A stop between the "complete" line and its file. Reading must work without room for it, so it is only tried.
        if (s.complete && !s.damaged) runCatching { if (completed.createNewFile()) sync(dir) }
        if (!swept) {
            tmp.delete() // a stopped rewrite's: it would outlive a deletion
            if (!s.damaged) {
                if (s.complete) dropAside() // stopped before it
                if (seen.stale * 2 > s.end || seen.rows.any { it.flags != 0 && it.again }) s = rewrite(seen)
            }
            swept = true
        }
        if (!s.damaged) answered = tag to s.end
        known = s
        return s
    }

    /** Writes [tmp]; returns only when its bytes are on the disk. */
    private fun create(fill: (OutputStream) -> Unit) = FileOutputStream(tmp).use { out ->
        BufferedOutputStream(out, 1 shl 16).also(fill).flush()
        out.fd.sync()
    }

    /**
     * One entry per type and id, the highest stamp, delete entries too, in a new file that replaces the old
     * one: what a deleted or changed record held before is gone. A stop leaves the old or the new file. A
     * failure (a full phone) leaves the old one, and the next start tries again.
     */
    private fun rewrite(seen: Seen): State {
        val s = seen.state
        try {
            val stay = seen.rows.mapTo(HashSet()) { it.at }
            create { to ->
                to.write(records(listOf(GEN to mark(tag))))
                DataInputStream(BufferedInputStream(FileInputStream(file), 1 shl 16)).use { input ->
                    var at = 0L
                    while (at < s.end) {
                        val (_, payload) = next(input, s.end - at) ?: throw IOException()
                        if (at in stay) to.write(records(listOf(LAST to payload)))
                        at += HEAD + payload.size
                    }
                }
                if (s.complete) to.write(records(listOf(COMPLETE to mark(tag))))
            }
            named = false // a power loss may still bring the old file back: [add] syncs the name before a "done"
            if (!tmp.renameTo(file)) throw IOException()
        } catch (e: Throwable) {
            tmp.delete()
            trouble = "rewrite failed ${e.javaClass.simpleName}" // the old file is whole, the next start tries again
            return s
        }
        runCatching { sync(dir) }
        return s.copy(end = file.length())
    }

    /** [state] of a log that is whole up to its end; [Damaged] otherwise, so nobody takes it for one to throw away. */
    private fun whole(): State = state().also { if (it.damaged) throw Damaged() }

    /** Of a damaged log: what can be read of it; no generation when that can't. */
    fun info(): State {
        val s = state()
        if (s.entries >= 0) return s
        // Damaged since it was last looked at: said like any other damage, never as an error.
        return try { again(s).state.also { known = it } } catch (_: Damaged) { state() }
    }

    /** What was whole when it was last looked at. If its end can't be read now, that is damage too: see [spoiled]. */
    private fun again(s: State, bodies: Boolean = false): Seen {
        val its = tag
        return scan(s.end, bodies).also {
            if (it.state.damaged || it.state.end != s.end) {
                known = spoiled(it.state, its)
                throw Damaged()
            }
        }
    }

    /**
     * Rows this process answered are bad or gone: no stop's end that may be cut, also not after a restart (S11),
     * so the mark ([hurt]) is on the disk before anyone hears of it. [its]: [tag] from before the scan, which may no
     * longer find it. Without room for it the damage lasts as long as this process, see [answered].
     */
    private fun spoiled(s: State, its: String): State {
        try {
            val end = if (answered.first == its) answered.second else known?.end ?: 0L
            if (hurt(its) == null) File(dir, "$HURT$its-$end").createNewFile()
            sync(dir)
        } catch (e: Throwable) {
            trouble = "damage not kept ${e.javaClass.simpleName}"
        }
        return s.copy(damaged = true)
    }

    private fun beside(kind: String) = dir.listFiles().orEmpty().filter { it.name.startsWith("$kind-") }

    /** How many logs are kept. */
    fun kept(): Int = beside(KEEP).size

    private fun dropAside() {
        beside(ASIDE).forEach { it.delete() } // not deleted: the next start tries again
        dropMarks()
    }

    private fun isMark(f: File) = f.name.startsWith(COMPLETED) || f.name.startsWith(HURT)

    /** What told that a log which is gone was complete or damaged. With logs kept or set aside all stay: one may be theirs. */
    private fun dropMarks() {
        if (beside(KEEP).isEmpty() && beside(ASIDE).isEmpty()) dir.listFiles().orEmpty().forEach { if (isMark(it) && it != completed && !it.name.startsWith("$HURT$tag-")) it.delete() }
    }

    /**
     * Logs set aside become kept ones, under their own random ids, so none meets another. Always before the
     * active log moves: after a stop in between it is still there, and no new one can complete and delete them.
     */
    private fun keepAside() = beside(ASIDE).forEach { if (!it.renameTo(File(dir, KEEP + it.name.removePrefix(ASIDE)))) throw IOException() }

    /**
     * The active log and those set aside become kept ones; every log kept before stays. Throws, and the active
     * one is still active, unless the disk has confirmed it. Never reads it: what nobody can read is kept too.
     */
    fun keep() {
        takeBack()
        known = null
        named = false
        keepAside()
        val to = File(dir, "$KEEP-${UUID.randomUUID()}")
        try {
            if (file.exists() && !file.renameTo(to)) throw IOException()
            // Also without a file: an erase the disk did not confirm.
            listOf(dir, dir.parentFile!!).forEach { if (it.exists()) sync(it) }
        } catch (e: Throwable) {
            to.renameTo(file)
            throw e
        }
    }

    /**
     * Starts a new log. [how]: the old one goes ([DROP], never a damaged one), stays as a kept log ([KEEP], and
     * so do those set aside before), or stays until the new one is complete ([ASIDE]). One that
     * can't be read stays as it is. A stop leaves the old one or the new one, a failure the old one.
     */
    fun begin(gen: Any?, how: String = DROP) {
        if (gen !is String || !GEN_FORM.matches(gen)) throw Refused("invalid gen")
        if (how == DROP) whole() else state()
        if (how == KEEP) keepAside()
        val old = file.isFile
        val stays = File(dir, "$how-${UUID.randomUUID()}")
        dir.mkdirs()
        known = null
        named = false
        try {
            create { it.write(records(listOf(GEN to mark("$gen.${UUID.randomUUID()}")))) }
            if (old && !file.renameTo(replaced)) throw IOException()
            if (!tmp.renameTo(file)) throw IOException()
            // The names are on the disk too: active, <address>, log.
            generateSequence(dir) { it.parentFile }.take(3).forEach(sync)
            // From here on the new one is the log. A power loss may still undo this; [add] syncs it first.
            if (old && how == DROP && !replaced.delete()) throw IOException()
            if (old && how != DROP) {
                if (!replaced.renameTo(stays)) throw IOException()
                sync(dir) // else a power loss after the answer makes it the active log again, which the next begin may drop
            }
        } catch (e: Throwable) {
            tmp.delete()
            if (!old) file.delete()
            stays.renameTo(replaced)
            runCatching { takeBack() } // if it fails, the next op tries again
            throw e
        }
    }

    /** All [rows] or none; null = a row was not valid. */
    fun append(gen: Any?, rows: List<Entry>?): Int {
        val s = of(gen)
        if (rows == null) throw Refused("invalid rows")
        // One row alone may be as large as a whole log (S10): it can't be split.
        if (rows.sumOf { it.body.length.toLong() } > if (rows.size == 1) MAX else MAX_APPEND) throw Refused("too large")
        if (rows.isEmpty()) return 0
        val bytes = try {
            records(rows.mapIndexed { i, e -> (if (i == rows.lastIndex) LAST else MORE) to payload(e) })
        } catch (e: CharacterCodingException) {
            throw Refused("invalid rows") // half a surrogate pair: UTF-8 would change it silently
        }
        add(s, bytes) { it.copy(entries = -1) }
        return rows.size
    }

    fun complete(gen: Any?) {
        val s = of(gen)
        if (!s.complete) add(s, records(listOf(COMPLETE to mark(tag)))) { it.copy(complete = true) }
        completed.createNewFile()
        sync(dir)
        dropAside()
    }

    /** The generation and one body per type and id. [damagedToo]: of a damaged log what can be read. */
    fun read(damagedToo: Boolean = false): Pair<String, List<String>> {
        val s = info()
        if (s.damaged && !damagedToo) throw Damaged()
        if (!s.damaged && s.gen == null) throw Refused("no log")
        if (!s.complete) throw Refused("not complete")
        if (s.chars > MAX) throw Refused("too large")
        val seen = if (s.damaged) scan(Long.MAX_VALUE, bodies = true) else again(s, bodies = true)
        return s.gen!! to seen.rows.map { it.body!! }
    }

    /**
     * True only when nothing is left, also after a power loss. False leaves the active log as it was (S9): what
     * can fail comes before its deletion. Only when the disk can't confirm that deletion this throws with the
     * log gone; the page then writes it again from the store (S9a). Never reads the file: a damaged or
     * unreadable log goes the same way.
     */
    fun erase(): Boolean {
        known = null
        named = false
        if (dir.exists()) {
            val log = if (replaced.exists()) replaced else file
            val (marks, others) = (dir.listFiles() ?: return false).partition(::isMark)
            if (!(others - log).all { it.delete() }) return false
            val gone = runCatching {
                sync(dir) // a disk that can't confirm says so before the log is touched
                !log.exists() || log.delete()
            }.getOrDefault(false)
            if (!gone) return false
            // What tells that the log was complete or damaged goes only when no power loss can bring the log back without it.
            if (marks.isNotEmpty()) sync(dir)
            if (!marks.all { it.delete() }) throw IOException()
            if (!dir.delete()) sync(dir) // no file is in it any more
        }
        dir.parentFile!!.let { if (it.exists()) sync(it) }
        return true
    }

    private fun of(gen: Any?): State = whole().also { if (it.gen == null || it.gen != gen) throw Refused("wrong generation") }

    /**
     * Whatever lies behind the last whole append (a stop, a write that failed) is cut off first. A failed
     * write is taken back at once; if that fails too, [known] still ends before it and the next one cuts it.
     */
    private fun add(s: State, bytes: ByteArray, then: (State) -> State) {
        if (!named) {
            sync(dir)
            // Only now no power loss brings a replaced log back: what told that it was complete can go.
            dropMarks()
        }
        named = true
        RandomAccessFile(file, "rw").use { f ->
            if (f.length() > s.end) f.setLength(s.end)
            f.seek(s.end)
            try {
                write(f, bytes)
            } catch (e: Throwable) {
                runCatching { f.setLength(s.end) }
                throw e
            }
        }
        known = then(s.copy(end = s.end + bytes.size)).also { answered = tag to it.end }
    }

    /** Reads the file up to [limit]. An IOException is not a broken record: it is thrown, nothing is judged. */
    private fun scan(limit: Long, bodies: Boolean = false): Seen {
        var gen: String? = null
        var itsTag = ""
        var stale = 0L
        var complete = false
        var broken = false
        var damaged = false
        var end = 0L
        var upTo: Long? = null
        val rows = LinkedHashMap<Pair<String, String>, Row>()
        val append = ArrayList<Pair<Long, ByteArray>>()
        fun take() {
            for ((start, p) in append) {
                val b = ByteBuffer.wrap(p)
                val ts = b.double
                val flags = b.get().toInt()
                if (flags and (DEL or CLEAN).inv() != 0) throw IOException() // a newer app's row: hands off
                val chars = b.int
                val idSize = b.int
                val typeSize = b.int
                // An entry's key is its type and its id, both as text (S10): 1 and "1" are two rows.
                val key = String(p, FIXED + idSize, typeSize) to String(p, FIXED, idSize)
                val old = rows[key]
                if (old != null && old.ts > ts) {
                    old.again = true
                    stale += HEAD + p.size
                    continue
                }
                if (old != null) stale += old.size
                val from = FIXED + idSize + typeSize
                rows[key] = Row(ts, flags, chars, if (bodies) String(p, from, p.size - from) else null, start, HEAD + p.size, again = old != null)
            }
            append.clear()
        }
        RandomAccessFile(file, "r").use { f ->
            var size = minOf(f.length(), limit)
            fun from(pos: Long): DataInputStream {
                f.seek(pos)
                return DataInputStream(BufferedInputStream(FileInputStream(f.fd), 1 shl 16))
            }
            var at = 0L
            var input = from(at)
            while (at < size) {
                val r = next(input, size - at)
                if (r == null) {
                    broken = true
                    at = magicFrom(from(at + 1), at + 1, size)
                    input = from(at)
                    continue
                }
                val (kind, payload) = r
                val start = at
                at += HEAD + payload.size
                when (kind) {
                    MORE, LAST -> append += start to payload
                    GEN, COMPLETE -> {
                        if (payload[0] != VERSION) throw IOException() // a newer app's file: hands off
                        itsTag = String(payload, 1, payload.size - 1)
                        gen = itsTag.substringBefore('.')
                        if (kind == COMPLETE) complete = true
                        // What this log's rows are known to end with. Behind it is what a failed append left, whole or
                        // not, when it could not be taken back: never looked at.
                        upTo = hurt(itsTag)?.name?.substringAfterLast('-')?.toLong() ?: answered.second.takeIf { answered.first == itsTag }
                        upTo?.let { size = minOf(size, it) }
                    }
                    else -> throw IOException()
                }
                if (broken) damaged = true
                if (kind == MORE) continue
                end = at
                take()
            }
        }
        // A broken end is a stop's and is cut (S2), but not these two lines: the first is there from the start
        // (begin renames a synced file), and [completed] tells of a "complete" line that can't be read any more.
        // Cut, a good log would pass for none, or for one that never got complete.
        tag = itsTag // only now: a read that failed halfway must not leave [complete] another one
        val was = gen != null && completed.exists()
        if (gen == null || (!complete && was) || hurt(tag) != null) damaged = true
        // An append without its last row is a stop's and was never answered. Before a known end it was: that row went bad, the others count.
        if (upTo != null) take()
        return Seen(State(gen, complete || was, damaged, end, rows.size, rows.values.sumOf { it.chars.toLong() }), rows.values, stale)
    }

    companion object {
        /** In characters of bodies: log.read's largest answer and the largest single row; the largest append of several rows. */
        const val MAX = 5_000_000
        const val MAX_APPEND = 500_000
        /** Puts a directory's names on the disk. */
        internal val SYNC: (File) -> Unit = { d -> FileChannel.open(d.toPath(), StandardOpenOption.READ).use { it.force(true) } }

        /** What [begin] does with the old log; the last two also start the names of the files. */
        const val DROP = "drop"
        const val ASIDE = "aside"
        const val KEEP = "keep"

        private const val COMPLETED = "complete-"
        private const val HURT = "damaged-"
        /** No dot: [tag] ends the generation with one. */
        private val GEN_FORM = Regex("[A-Za-z0-9_-]{8,64}")
        private val NONE = State(null, complete = false, damaged = false, end = 0, entries = 0, chars = 0)
        private const val MAGIC = 0xFF574C67.toInt()
        private const val HEAD = 13
        private const val VERSION: Byte = 1
        private const val GEN: Byte = 1
        private const val COMPLETE: Byte = 2
        private const val MORE: Byte = 3
        private const val LAST: Byte = 4
        /** The bits of a row's flag byte. */
        private const val DEL = 1
        private const val CLEAN = 2
        /** ts, flags, the body's characters, the bytes of id and type. */
        private const val FIXED = 8 + 1 + 4 + 4 + 4

        private fun mark(tag: String) = byteArrayOf(VERSION) + tag.toByteArray()

        private fun utf8(s: String): ByteBuffer = Charsets.UTF_8.newEncoder().encode(CharBuffer.wrap(s))

        private fun payload(e: Entry): ByteArray {
            val (id, type, body) = listOf(e.id, e.type, e.body).map(::utf8)
            return ByteBuffer.allocate(FIXED + id.remaining() + type.remaining() + body.remaining())
                .putDouble(e.ts).put(((if (e.del) DEL else 0) or (if (e.clean) CLEAN else 0)).toByte()).putInt(e.body.length).putInt(id.remaining()).putInt(type.remaining())
                .put(id).put(type).put(body).array()
        }

        private fun check(kind: Byte, payload: ByteArray): Int = CRC32().run {
            update(ByteBuffer.allocate(5).put(kind).putInt(payload.size).array())
            update(payload)
            value.toInt()
        }

        private fun records(all: List<Pair<Byte, ByteArray>>): ByteArray = ByteBuffer.allocate(all.sumOf { HEAD + it.second.size }).run {
            for ((kind, payload) in all) putInt(MAGIC).put(kind).putInt(payload.size).putInt(check(kind, payload)).put(payload)
            array()
        }

        /** The record that starts here, or null: incomplete, or its check number is wrong. */
        private fun next(input: DataInputStream, left: Long): Pair<Byte, ByteArray>? {
            if (left < HEAD || input.readInt() != MAGIC) return null
            val kind = input.readByte()
            val size = input.readInt()
            val sum = input.readInt()
            if (size < 0 || size > left - HEAD) return null
            val payload = ByteArray(size).also(input::readFully)
            return if (check(kind, payload) == sum) kind to payload else null
        }

        /** Where the next magic starts, or [size]. */
        private fun magicFrom(input: DataInputStream, pos: Long, size: Long): Long {
            var last = 0
            for (at in pos until size) {
                last = (last shl 8) or input.readUnsignedByte()
                if (last == MAGIC) return at - 3
            }
            return size
        }
    }
}
