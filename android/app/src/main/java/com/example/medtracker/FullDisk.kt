package com.example.medtracker

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import java.io.File

/**
 * Settings that must reach a full phone's disk (bd med-ehnp, med-sph6). commit() writes a new file beside the old
 * one, which needs room; refused, the new values live only in memory and the next process reads the old ones.
 * So a spare file holds some room while there is any: a refused write gives it up and Android writes again, its own
 * safe way, then the spare takes the room back.
 */
internal object FullDisk {
    /** Far more than a full reminder list, as others may take some of what is freed. */
    internal const val SPARE = 1 shl 20
    /** The spare never takes the last room from the person's records. */
    private const val PLENTY = 32L * SPARE

    /** Readable before the first unlock too, and in no backup. Replaced only by tests. */
    internal var spare: (Context) -> File = { File(it.createDeviceProtectedStorageContext().noBackupFilesDir, "spare") }

    /** Commits [e], an editor of [s]. False: refused with the spare's room too (or without a spare), the disk keeps the old values. */
    @Synchronized // one spare for all files
    fun save(c: Context, s: SharedPreferences, e: SharedPreferences.Editor): Boolean {
        val file = spare(c)
        val had = file.length().toInt()
        var saved = e.commit()
        val freed = !saved && file.delete()
        if (freed) saved = s.edit().commit() // memory has the values already: this writes them all
        if (!saved || freed) Log.w("FullDisk", "refused, spare=$freed saved=$saved")
        // After a refusal it takes back at most what it gave; where that no longer fits, a part is worth keeping.
        val want = if (freed) had else if (had < SPARE && (file.parentFile?.usableSpace ?: 0) > PLENTY) SPARE else 0
        if (want > 0) runCatching { file.writeBytes(ByteArray(want)) }
        return saved
    }
}
