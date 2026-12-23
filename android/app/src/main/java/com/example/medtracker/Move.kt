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
    fun stash(vault: Any?) = write(file, bytes(vault))

    /** The stash, or null when there is none; the page clears it once imported. */
    fun take(): String? = if (exists) file.readText() else null

    fun clear() {
        dir.listFiles()?.forEach { it.delete() } // the stash and any leftover temp file
    }

    companion object {
        const val MAX_BYTES = 64 * 1024 * 1024
        const val TOO_LARGE = "too large"

        /** The vault text as the bytes to store, or a [Failure]. */
        fun bytes(vault: Any?): ByteArray {
            if (vault !is String || vault.isEmpty()) throw Failure("invalid vault")
            return vault.toByteArray().also { if (it.size > MAX_BYTES) throw Failure(TOO_LARGE) }
        }

        /**
         * [bytes] into [file] through a temp file beside it, on disk before the rename; [ready] runs
         * between the two. Any failure deletes the temp file and leaves [file] as it was.
         */
        fun write(file: File, bytes: ByteArray, rename: (File, File) -> Boolean = File::renameTo, ready: (File) -> Unit = {}) {
            file.parentFile!!.mkdirs()
            val tmp = File(file.path + ".tmp")
            try {
                FileOutputStream(tmp).use {
                    it.write(bytes)
                    it.fd.sync()
                }
                ready(tmp)
                if (!rename(tmp, file)) throw Failure("write failed")
            } catch (e: Throwable) {
                tmp.delete()
                throw e
            }
        }
    }
}
