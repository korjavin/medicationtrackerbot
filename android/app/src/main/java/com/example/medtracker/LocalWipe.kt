package com.example.medtracker

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import java.io.File

/**
 * local.erase's wipe (bd med-r1j2.8): the local origin's storage, and only that origin's — the
 * joined account's origin shares the WebView profile and must survive. All of it or nothing (bd med-4kmt.34):
 *
 * 1. [mark]: from here on the end of the process does not end the erase; the next start does it again ([resume]).
 * 2. The database is moved out of the engine's reach (LogCut.takeStore), which works for one the engine can't open too.
 * 3. A throwaway WebView (no bridge) loads one page on the asset origin that clears Cache Storage, service workers and
 *    localStorage from inside it (sessionStorage: [SESSION_KEY]), and reports completion through its title.
 * 4. The databases set aside earlier, then [LocalState] = none, then the database moved in 2, then the app's own [LocalLog].
 *
 * A failure up to the state's write puts the database back; the state and the log are then as they were. A failure behind it
 * (a file that can't be deleted) leaves the state and the log, from which the page rebuilds the records.
 *
 * Where the engine still holds the database (LogCut.held) after [FREE_TRIES], it is open and not damaged in that way: moving
 * it would pull it from under the engine, so the page deletes it, as every erase did before.
 *
 * Nothing else: WebStorage.deleteOrigin leaves localStorage and can't be awaited (bd med-r1j2.12 —
 * a sweep still pending after [run]'s done could delete what a local page writes next), and androidx.webkit's
 * site deletion needs a newer WebView than the shell's minimum.
 * Main thread only. Until done has run, [gate] holds every local-origin load, so nothing written after a switch to
 * local mode is deleted.
 */
object LocalWipe {
    /** Process-wide: an activity recreated mid-wipe still waits for the old one's wipe. */
    val gate = WipeGate()

    /**
     * sessionStorage belongs to each WebView, so this one's is empty: the wipe leaves this
     * localStorage marker and [SESSION_JS], a document-start script in the shell's own WebView,
     * clears that view's local-origin sessionStorage (first-run step, leave/pickup keys) at its next
     * local page, before any app script (bd med-r1j2.14, iOS Shell.sessionWipeJS's twin).
     */
    const val SESSION_KEY = "wg-shell-session-wipe"
    const val SESSION_JS = """if (location.host === '${LocalOrigin.HOST}') try {
  if (localStorage.getItem('$SESSION_KEY')) {
    sessionStorage.clear();
    localStorage.removeItem('$SESSION_KEY');
  }
} catch (_) {}"""

    private const val PATH = "/__wg_local_wipe"
    private const val DATABASES = """
    for (const d of await indexedDB.databases()) {
      // Blocked: keep waiting for success; the native timeout fails it. An error fails the wipe.
      await new Promise((ok, fail) => { const q = indexedDB.deleteDatabase(d.name); q.onsuccess = ok; q.onerror = () => fail(q.error); });
    }"""
    /** localStorage last: a page that fails before it has cleared nothing the records' page would miss. */
    private fun page(databases: Boolean) = """<!doctype html><title>wiping</title><script>
(async () => {
  try {${if (databases) DATABASES else ""}
    if (self.caches) for (const k of await caches.keys()) await caches.delete(k);
    if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    localStorage.clear();
    localStorage.setItem('$SESSION_KEY', '1');
    document.title = 'wg-wiped';
  } catch (e) {
    document.title = 'wg-wipe-failed';
  }
})();
</script>"""

    /**
     * An empty file whose name counts the starts of this erase, up to [LAST]. A file, not a preference: a rename
     * and a deletion need no room. In no_backup: never on another phone.
     */
    private fun mark(c: Context, n: Int) = File(c.noBackupFilesDir, "wg-erasing-$n")
    /** The last start does without a page: one that ends the process each time must not lock the person out. */
    private const val LAST = 3
    private fun begun(c: Context) = (1..LAST).firstOrNull { mark(c, it).exists() } ?: 0

    /** [done] gets true when nothing is left; false otherwise, also when a wipe is already in flight. */
    fun run(context: Context, diag: (String) -> Unit = {}, done: (Boolean) -> Unit) {
        if (!gate.start()) return done(false)
        val was = begun(context)
        val n = minOf(was + 1, LAST)
        fun end(ok: Boolean, why: String? = null) {
            if (why != null) diag("shell wipe failed: $why")
            // Done: the mark goes behind the native share that [done] clears, a failure's before anyone is told.
            try {
                if (!ok) unmark(context)
                done(ok)
            } finally {
                if (ok) unmark(context)
                gate.end()
            }
        }
        val marked = runCatching {
            if (was == 0) mark(context, n).createNewFile() else mark(context, was).renameTo(mark(context, n))
            LogFile.SYNC(context.noBackupFilesDir)
        }.isSuccess
        if (!marked) return end(false, "no mark")
        LogCut.beforeWebView(context)
        whenFree { held ->
            val back = if (held) ({}) else LogCut.takeStore(context) ?: return@whenFree end(false, "database not moved")
            if (was + 1 >= LAST) return@whenFree rest(context, diag, back, ::end)
            load(context, held) { ok ->
                // A resumed erase goes on without its page: the database may have been moved before the kill, and [back] knows only this run's.
                if (!ok && (held || was == 0)) {
                    back()
                    end(false, "page")
                } else if (!held) rest(context, diag, back, ::end)
                else whenFree { still ->
                    if (!still) LogCut.takeStore(context) // the emptied folder; when it stays, the engine deleted its own
                    rest(context, diag, {}, ::end)
                }
            }
        }
    }

    /** A process that ended in the middle of [run]: finish it, before any local page. Without one [done] is not called. */
    fun resume(context: Context, diag: (String) -> Unit, done: (Boolean) -> Unit) {
        if (gate.busy || begun(context) == 0) return
        diag("shell wipe resumed ${begun(context)}")
        run(context, diag, done)
    }

    private fun unmark(c: Context) {
        // What this erase did reaches the disk no later than the mark's end.
        runCatching { File(c.dataDir, LogCut.SQLITE_DIR).parentFile?.takeIf { it.exists() }?.let(LogFile.SYNC) }
        runCatching { LogFile.SYNC(c.noBackupFilesDir) }
        for (n in 1..LAST) mark(c, n).delete()
        runCatching { LogFile.SYNC(c.noBackupFilesDir) }
    }

    /** 5 s: the engine lets a database go about 2 s after its last page. */
    private const val FREE_TRIES = 25

    private fun whenFree(tries: Int = FREE_TRIES, then: (Boolean) -> Unit) {
        val held = LogCut.held()
        if (!held || tries == 0) then(held) else Handler(Looper.getMainLooper()).postDelayed({ whenFree(tries - 1, then) }, 200)
    }

    private fun rest(c: Context, diag: (String) -> Unit, back: () -> Unit, end: (Boolean, String?) -> Unit) {
        val was = LocalState.get(c)
        if (!LogCut.eraseAside(c, butTaken = true)) {
            back()
            return end(false, "set aside not deleted")
        }
        if (!LocalState.set(c, LocalState.NONE)) {
            back()
            return end(false, "state not stored")
        }
        fun undone(why: String) {
            LocalState.set(c, was)
            end(false, why)
        }
        if (!LogCut.eraseAside(c)) return undone("database not deleted")
        LocalLog.erase(c, LocalOrigin.HOST) { gone ->
            if (!gone) return@erase undone("log not deleted")
            if (!LogCut.leaveToBackUp(c)) diag("shell wipe: nothing to back up")
            if (!LocalState.shown(c)) diag("shell restart message not cleared")
            end(true, null)
        }
    }

    private fun load(context: Context, databases: Boolean, done: (Boolean) -> Unit) {
        LogCut.beforeWebView(context)
        val web = WebView(context)
        val main = Handler(Looper.getMainLooper())
        var finished = false
        fun finish(ok: Boolean) {
            if (finished) return
            finished = true
            main.removeCallbacksAndMessages(web)
            web.destroy()
            done(ok)
        }
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.webViewClient = object : WebViewClient() {
            // Never the network, never the bundled app: the wipe page, else an empty 404.
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val ours = request.url.host == LocalOrigin.HOST && request.url.path == PATH
                return WebResourceResponse(
                    if (ours) "text/html" else "text/plain", "utf-8", if (ours) 200 else 404, if (ours) "OK" else "Not Found",
                    mapOf("Cache-Control" to "no-store"),
                    ByteArrayInputStream(if (ours) page(databases).toByteArray() else ByteArray(0)),
                )
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(view: WebView, title: String?) {
                if (title == "wg-wiped" || title == "wg-wipe-failed") main.post { finish(title == "wg-wiped") }
            }
        }
        main.postAtTime({ finish(false) }, web, android.os.SystemClock.uptimeMillis() + 10_000)
        web.loadUrl("https://${LocalOrigin.HOST}$PATH")
    }
}

/**
 * The in-flight wipe flag (bd med-r1j2.12): while [busy], [after] queues its action until [end];
 * otherwise it runs it now. The wipe page's 10 s timeout and the two waits for the engine (5 s each) cap only
 * their part of the wait: the deletion of [LocalLog] has no limit (bd med-4kmt.14.11). Main thread only.
 */
class WipeGate {
    private var waiters: MutableList<() -> Unit>? = null
    val busy: Boolean get() = waiters != null

    /** False when a wipe is already in flight. */
    fun start(): Boolean {
        if (busy) return false
        waiters = mutableListOf()
        return true
    }

    fun after(action: () -> Unit) {
        waiters?.add(action) ?: action()
    }

    fun end() {
        val w = waiters ?: return
        waiters = null
        w.forEach { it() }
    }
}
