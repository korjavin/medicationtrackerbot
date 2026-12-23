package com.example.medtracker

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * The second copy of the local records (bd med-4kmt.8): copy.put / copy.info / copy.take. The WebView
 * can delete the local origin's whole database after an ordinary stop; the page writes the vault JSON
 * here (med-4kmt.9) and the loss screen offers it (med-4kmt.10). Two files, noBackupFilesDir/copy/latest
 * and older, plus the last promotion's time and tooLarge in the prefs file [FILE]: none of it is ever
 * backed up (BackupRulesTest). The shell never reads, judges or logs the text.
 *
 * Deleted in one place, [clear], by the one writer of [LocalState.NONE]. Nothing else deletes a copy.
 */
class Copy(
    private val c: Context,
    private val now: () -> Long = System::currentTimeMillis,
    private val rename: (File, File) -> Boolean = File::renameTo,
) {
    private val dir = File(c.noBackupFilesDir, "copy")
    private val latest = File(dir, "latest")
    private val older = File(dir, "older")
    private fun prefs() = c.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    /**
     * The bridge ops, called on the main thread. All work and [reply] run on [worker], in the order
     * asked. A put counts only if the state is has-data when it arrives and no [clear] ran since.
     */
    fun handle(op: String, args: JSONObject?, reply: (Any?, String?) -> Unit) {
        val asked = if (LocalState.get(c) == LocalState.HAS_DATA) clears else -1
        worker.execute {
            // Throwable: a vault too big for the heap is an OutOfMemoryError, which must not end the app.
            val r = runCatching {
                when (op) {
                    "copy.put" -> JSONObject().put("at", put(args?.opt("vault"), asked))
                    "copy.info" -> info()
                    else -> take(args?.opt("which"))
                }
            }
            r.fold(
                { reply(it, null) },
                { reply(null, (it as? Move.Failure)?.message ?: if (op == "copy.put") "write failed" else "read failed") },
            )
        }
    }

    /**
     * Stores the vault as the latest copy and returns its time. The former latest becomes the older one
     * when there is no older one or the last promotion is a day or more ago: gated on the promotion, not
     * on a file's age, so quick puts from a damaged store can't push out the last good copy.
     * The new text is on disk first, then the promotion time, then the two renames: a kill in between
     * leaves both files, or the former latest as the older one. The time goes before its rename: a kill
     * (or a full disk) between them would otherwise promote twice within the day. [PROMOTED_FILE] lets
     * the next put finish a promotion that got no further than its time.
     */
    private fun put(vault: Any?, asked: Int): Long = synchronized(lock) {
        // Again at the time of writing: the state may have become lost, or gone through none, meanwhile.
        if (asked != clears || LocalState.get(c) != LocalState.HAS_DATA) throw Move.Failure("no data")
        val bytes = try {
            Move.bytes(vault)
        } catch (e: Move.Failure) {
            if (e.message == Move.TOO_LARGE) prefs().edit().putBoolean(TOO_LARGE, true).commit()
            throw e
        }
        Move.write(latest, bytes, rename) { tmp ->
            val at = now()
            tmp.setLastModified(at)
            val last = if (prefs().contains(PROMOTED)) prefs().getLong(PROMOTED, 0) else null
            val interrupted = latest.lastModified() == prefs().getLong(PROMOTED_FILE, -1)
            if (latest.isFile && (!older.isFile || last == null || at - last >= DAY_MS || interrupted)) {
                if (!storePromoted(at, latest.lastModified()) || !rename(latest, older)) {
                    storePromoted(last, -1)
                    throw Move.Failure("write failed")
                }
            }
        }
        if (prefs().contains(TOO_LARGE)) prefs().edit().remove(TOO_LARGE).commit()
        latest.lastModified()
    }

    /** [file]: the promoted file's time; a latest that still has it was not renamed (a kill in between). */
    private fun storePromoted(at: Long?, file: Long) =
        prefs().edit().apply { if (at == null) remove(PROMOTED) else putLong(PROMOTED, at) }.putLong(PROMOTED_FILE, file).commit()

    /** A file's time is when it was written as the latest; the rename to older keeps it. */
    private fun info(): JSONObject {
        fun at(f: File): Any = if (f.isFile) JSONObject().put("at", f.lastModified()) else JSONObject.NULL
        return JSONObject().put("latest", at(latest)).put("older", at(older)).put("tooLarge", prefs().getBoolean(TOO_LARGE, false))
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
     * Both copies, any temp file, the promotion time and tooLarge; false when any of it is still there.
     * Called only by [LocalState.set], before none is stored. Main thread. A put still queued finds
     * [clears] changed and writes nothing.
     * ponytail: waits for a put being written (at most one, 64 MB); make that write cancellable if an erase ever janks.
     */
    fun clear(): Boolean {
        clears++
        return synchronized(lock) {
            dir.listFiles()?.forEach { it.delete() }
            // Only an empty directory can be deleted, so this is also the check that no file is left.
            val gone = !dir.exists() || dir.delete()
            c.deleteSharedPreferences(FILE) && gone
        }
    }

    companion object {
        /** Never in a backup include list (BackupRulesTest). */
        const val FILE = "wg_local_copy"
        private const val PROMOTED = "promotedAt"
        private const val PROMOTED_FILE = "promotedFile"
        private const val TOO_LARGE = "tooLarge"
        private const val DAY_MS = 24 * 60 * 60 * 1000L

        // Process-wide: an activity recreated mid-put shares them with the old one.
        private val lock = Any()
        /** How often [clear] ran; written on the main thread only. */
        @Volatile private var clears = 0
        /** The one writer. */
        internal val worker = Executors.newSingleThreadExecutor()
    }
}
