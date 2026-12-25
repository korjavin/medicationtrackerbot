package com.example.medtracker

import android.content.Context
import android.content.SharedPreferences
import android.text.TextUtils
import android.util.Log
import java.io.File
import java.io.RandomAccessFile

/**
 * Settings that must reach a full phone's disk (bd med-ehnp, med-sph6). commit() writes a new file beside the old
 * one, which needs room; refused, the new values live only in memory and the next process reads the old ones.
 * Then the old file is overwritten where it is, which needs none.
 */
internal object FullDisk {
    /**
     * Commits [e], an editor of [c]'s settings [name]. False: the disk still has the old values, or no file at all.
     * [trim] makes the disk's copy smaller where even the old file's place is too small, false when it can't;
     * the values in memory stay whole, and the next commit with room writes them all.
     */
    fun save(c: Context, name: String, e: SharedPreferences.Editor, trim: (MutableMap<String, Any?>) -> Boolean = { false }): Boolean {
        if (e.commit()) return true
        // The next process reads the .bak first: after a refused write it is the only file.
        val file = listOf("$name.xml.bak", "$name.xml").map { File(File(c.dataDir, "shared_prefs"), it) }.firstOrNull { it.isFile }
        val saved = file != null && overwrite(file, HashMap(c.getSharedPreferences(name, Context.MODE_PRIVATE).all), trim)
        Log.w("FullDisk", "$name refused, written in place: $saved")
        return saved
    }

    /** A power cut in the middle can leave the file unreadable, which reads as empty: the price of needing no room. */
    internal fun overwrite(file: File, all: MutableMap<String, Any?>, trim: (MutableMap<String, Any?>) -> Boolean, write: (File, ByteArray) -> Unit = ::inPlace): Boolean {
        val old = runCatching { file.readBytes() }.getOrNull() ?: return false
        while (true) {
            val xml = xml(all) ?: return false
            if (runCatching { write(file, xml.toByteArray()) }.isSuccess) return true
            if (!trim(all)) {
                runCatching { write(file, old) } // a refused write may have got halfway
                return false
            }
        }
    }

    private fun inPlace(file: File, bytes: ByteArray) = RandomAccessFile(file, "rw").use {
        it.write(bytes)
        it.setLength(bytes.size.toLong())
        it.fd.sync()
    }

    /** Android's own format of a settings file; null for a type our files don't have. */
    private fun xml(all: Map<String, Any?>): String? {
        val out = StringBuilder("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n")
        for ((key, value) in all) {
            val name = "name=\"${TextUtils.htmlEncode(key)}\""
            out.append(when (value) {
                is String -> "<string $name>${TextUtils.htmlEncode(value)}</string>\n"
                is Int -> "<int $name value=\"$value\" />\n"
                is Long -> "<long $name value=\"$value\" />\n"
                is Boolean -> "<boolean $name value=\"$value\" />\n"
                else -> return null
            })
        }
        return out.append("</map>\n").toString()
    }
}
