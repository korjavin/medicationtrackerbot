package com.example.medtracker

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors

/**
 * The second copy of the local records (bd med-4kmt.8): copy.put / copy.info / copy.take. The WebView
 * can delete the local origin's whole database after an ordinary stop; the page writes the vault JSON
 * here (med-4kmt.9) and the loss screen offers it (med-4kmt.10). Two files, noBackupFilesDir/copy/latest
 * and older, plus tooLarge in the prefs file [FILE]: none of it is ever backed up (BackupRulesTest).
 * The shell never reads, judges or logs the text.
 *
 * The first put of a page load moves the latest copy to older, every other put replaces only the
 * latest: a damaged store lasts one page load, so its copies can't push out the last good one.
 *
 * Deleted in one place, [clear], by the one writer of [LocalState.NONE]. Nothing else deletes a copy.
 */
class Copy(
    private val c: Context,
    private val now: () -> Long = System::currentTimeMillis,
    private val rename: (File, File) -> Boolean = File::renameTo,
    /** Tests: the text is written, the lock for the rename not yet taken. */
    private val written: () -> Unit = {},
) {
    private val dir = File(c.noBackupFilesDir, "copy")
    private val latest = File(dir, "latest")
    private val older = File(dir, "older")
    private fun prefs() = c.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    /**
     * The bridge ops, called on the main thread. All work and [reply] run on [worker], in the order
     * asked; [args] is read there too. A put counts only if the state is has-data when it arrives and no
     * [clear] ran since.
     */
    fun handle(op: String, args: () -> JSONObject?, reply: (Any?, String?) -> Unit) {
        val asked = if (LocalState.get(c) == LocalState.HAS_DATA) clears else -1
        worker.execute {
            // Throwable: a vault too big for the heap is an OutOfMemoryError, which must not end the app.
            val r = runCatching {
                when (op) {
                    "copy.put" -> put(args(), asked)
                    "copy.info" -> info()
                    else -> take(args()?.opt("which"))
                }
            }
            r.fold(
                { reply(it, null) },
                { reply(null, (it as? Move.Failure)?.message ?: if (op == "copy.put") "write failed" else "read failed") },
            )
        }
    }

    /** [block] under the lock [clear] takes, only while the records asked about are still there. */
    private fun <T> guarded(asked: Int, block: () -> T): T = synchronized(lock) {
        if (asked != clears || LocalState.get(c) != LocalState.HAS_DATA) throw Move.Failure("no data")
        block()
    }

    private fun setTooLarge() = prefs().edit().putBoolean(TOO_LARGE, true).commit()

    private fun put(args: JSONObject?, asked: Int): JSONObject {
        val vault = args?.opt("vault")
        // The page measured the text and did not send it.
        if (vault == null && args?.opt("tooLarge") == true) {
            if (!guarded(asked, ::setTooLarge)) throw Move.Failure("write failed")
            return JSONObject()
        }
        guarded(asked) {
            if (vault !is String || vault.isEmpty()) throw Move.Failure("invalid vault")
            if (vault.length > MAX_CHARS) {
                setTooLarge()
                throw Move.Failure(Move.TOO_LARGE)
            }
        }
        val load = (args?.opt("load") as? String)?.takeIf { LOAD.matches(it) }
        // The text is written outside the lock, so an erase never waits for it; the temp file is created
        // and renamed inside: an erase in between deletes it by name, and the check before the rename
        // finds the erase. A kill between the two renames leaves the former latest as the older one.
        val fill = { out: FileOutputStream ->
            out.bufferedWriter().run { write(vault as String); flush() }
            written()
        }
        Move.write(latest, fill, { step -> guarded(asked, step) }) { tmp ->
            tmp.setLastModified(now())
            if (load != null && load != lastLoad) {
                // Before the rename, and also without a latest file: this load's own copy is never promoted.
                lastLoad = load
                if (latest.isFile && !rename(latest, older)) throw Move.Failure("write failed")
            }
            if (!rename(tmp, latest)) throw Move.Failure("write failed")
            if (prefs().contains(TOO_LARGE)) prefs().edit().remove(TOO_LARGE).commit()
        }
        return JSONObject().put("at", latest.lastModified())
    }

    /** A file's time is when it was written as the latest; the rename to older keeps it. */
    private fun info(): JSONObject {
        fun at(f: File): Any = if (f.isFile) JSONObject().put("at", f.lastModified()) else JSONObject.NULL
        return JSONObject().put("latest", at(latest)).put("older", at(older))
            .put("tooLarge", prefs().getBoolean(TOO_LARGE, false)).put("max", MAX_CHARS)
    }

    private fun take(which: Any?): Any {
        val f = when (which) {
            "latest" -> latest
            "older" -> older
            else -> throw Move.Failure("invalid which")
        }
        return if (f.isFile) JSONObject().put("vault", f.readText()) else JSONObject.NULL
    }

    /**
     * Deletes both copies, any temp file and tooLarge, then runs [commit] (storing none) under the same
     * lock; false when any of it is still there, without running [commit]. Called only by
     * [LocalState.set], on the main thread. A put still queued or being written finds [clears] changed.
     */
    fun clear(commit: () -> Boolean): Boolean = synchronized(lock) {
        clears++
        dir.listFiles()?.forEach { it.delete() }
        // Only an empty directory can be deleted, so this is also the check that no file is left.
        val gone = !dir.exists() || dir.delete()
        c.deleteSharedPreferences(FILE) && gone && commit()
    }

    companion object {
        /** Never in a backup include list (BackupRulesTest). */
        const val FILE = "wg_local_copy"
        /** The longest vault text, in characters: copy.info's max. */
        const val MAX_CHARS = 64 * 1024 * 1024
        private const val TOO_LARGE = "tooLarge"
        private val LOAD = Regex("[A-Za-z0-9_-]{8,64}")
        private val PUT_END = Regex(",\"id\":(\\d{1,15})\\}$")

        /**
         * The id of a copy.put message as the page writes it, {op, args, id} (native/index.js call), read
         * without parsing the vault in between: that takes up to a second and must not hold the main
         * thread. Null for any other message, which is parsed as usual, so another order only costs time.
         */
        fun putId(data: String?): Long? =
            if (data?.startsWith("{\"op\":\"copy.put\",") == true) PUT_END.find(data.takeLast(32))?.groupValues?.get(1)?.toLong() else null

        // Process-wide: an activity recreated mid-put shares them with the old one.
        private val lock = Any()
        /** How often [clear] ran; written on the main thread only, under [lock]. */
        @Volatile private var clears = 0
        /** The page load that last had its promotion. In memory: a page load can't outlive the process. */
        private var lastLoad: String? = null
        /** The one writer. */
        internal val worker = Executors.newSingleThreadExecutor()
    }
}
