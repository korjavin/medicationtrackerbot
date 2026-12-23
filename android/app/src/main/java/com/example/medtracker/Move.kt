package com.example.medtracker

import java.io.File
import java.io.FileOutputStream

/**
 * The local → cloud move's stash (bd med-nt9p.32.17): the vault v1 JSON the local origin exported
 * (move.stash), picked up by the new account's page (move.take, move.clear). The two origins share
 * no storage, so the shell carries it in one app-private file: [dir] is noBackupFilesDir/move, never
 * backed up (and outside the Auto Backup include-list anyway), in the same sandbox as the local
 * origin's plaintext IndexedDB, so no new exposure. Never log the contents. No Android types, so
 * MoveTest runs it on the JVM. The op names and semantics are the contract for the iOS shell's
 * twin (not built yet; iOS epic).
 */
class Move(private val dir: File) {
    class Failure(message: String) : Exception(message)

    private val file get() = File(dir, "vault.json")

    val exists get() = file.isFile

    /** One stash at a time: a new one replaces the old, via a temp file + rename. */
    fun stash(vault: Any?) {
        if (vault !is String || vault.isEmpty()) throw Failure("invalid vault")
        val bytes = vault.toByteArray()
        if (bytes.size > MAX_BYTES) throw Failure(TOO_LARGE)
        write(file, { it.write(bytes) })
    }

    /** The stash, or null when there is none; the page clears it once imported. */
    fun take(): String? = if (exists) file.readText() else null

    fun clear() {
        dir.listFiles()?.forEach { it.delete() } // the stash and any leftover temp file
    }

    companion object {
        const val MAX_BYTES = 64 * 1024 * 1024
        const val TOO_LARGE = "too large"

        /**
         * What [fill] writes into [file], through a temp file beside it that is on disk before [finish]
         * renames it. Any failure deletes the temp file. [step] wraps the two moments another thread's
         * delete must not fall into (Copy): creating the temp file, and [finish].
         */
        fun write(
            file: File, fill: (FileOutputStream) -> Unit, step: (() -> Unit) -> Unit = { it() },
            finish: (File) -> Unit = { if (!it.renameTo(file)) throw Failure("write failed") },
        ) {
            val tmp = File(file.path + ".tmp")
            try {
                lateinit var out: FileOutputStream
                step {
                    file.parentFile!!.mkdirs()
                    out = FileOutputStream(tmp)
                }
                out.use {
                    fill(it)
                    it.fd.sync()
                }
                step { finish(tmp) }
            } catch (e: Throwable) {
                tmp.delete()
                throw e
            }
        }
    }
}
