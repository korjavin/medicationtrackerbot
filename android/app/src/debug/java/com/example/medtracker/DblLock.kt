package com.example.medtracker

import android.content.BroadcastReceiver
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Process
import android.util.Log
import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import kotlin.concurrent.thread

/**
 * med-4kmt.13, throwaway branch only: do Java's file lock and the engine's lock on LOCK respect each other?
 * The receiver lives in its own process (":qalock") and tries the lock once, or holds it for `hold` ms.
 */
class DblLock : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!DebugHooks.qa()) return
        val hold = intent.getIntExtra("hold", 0).toLong()
        val done = goAsync()
        val watch = intent.getIntExtra("watch", 0).toLong()
        thread {
            if (watch > 0) watch(context, watch) else take(context, hold)
            done.finish()
        }
    }

    /** Asks every 25 ms for `ms` and says every change: does the engine's lock go away while the app has it open? */
    private fun watch(context: Context, ms: Long) {
        var last = ""
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) {
            val now = try {
                FileChannel.open(File(context.dataDir, STORE).toPath(), StandardOpenOption.WRITE).use { c ->
                    val lock = c.tryLock()
                    lock?.release()
                    if (lock == null) "in-use" else "free"
                }
            } catch (e: Exception) {
                "error ${e.javaClass.simpleName}"
            }
            if (now != last) Log.i("dbl", "watch $now pid=${Process.myPid()}")
            last = now
            Thread.sleep(25)
        }
        Log.i("dbl", "watch over pid=${Process.myPid()}")
    }

    companion object {
        private const val STORE = "app_webview/Default/IndexedDB/https_appassets.androidplatform.net_0.indexeddb.leveldb/LOCK"

        /** Open for writing, never create; try without waiting; let go. */
        fun take(context: Context, hold: Long) {
            val said = try {
                FileChannel.open(File(context.dataDir, STORE).toPath(), StandardOpenOption.WRITE).use { channel ->
                    val lock = channel.tryLock()
                    if (lock != null && hold > 0) {
                        Log.i("dbl", "lock holding pid=${Process.myPid()}")
                        Thread.sleep(hold)
                    }
                    lock?.release()
                    if (lock == null) "in-use" else "free"
                }
            } catch (e: Exception) {
                "error ${e.javaClass.simpleName}"
            }
            Log.i("dbl", "lock $said pid=${Process.myPid()}")
        }
    }
}

/** The same in the app's own process, before App.onCreate and any WebView, when files/dblLockAtStart exists. */
class DblLockAtStart : ContentProvider() {
    override fun onCreate(): Boolean {
        val c = context ?: return true
        if (DebugHooks.qa() && File(c.filesDir, "dblLockAtStart").exists()) DblLock.take(c, 0)
        return true
    }

    override fun query(uri: Uri, p: Array<String>?, s: String?, a: Array<String>?, o: String?) = null
    override fun getType(uri: Uri) = null
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun delete(uri: Uri, s: String?, a: Array<String>?) = 0
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<String>?) = 0
}
