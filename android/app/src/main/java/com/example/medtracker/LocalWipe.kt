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

/**
 * local.erase's wipe (bd med-r1j2.8): the local origin's storage, and only that origin's — the
 * joined account's origin shares the WebView profile and must survive. A throwaway WebView (no
 * bridge) loads one page on the asset origin that clears localStorage, every IndexedDB database,
 * Cache Storage and service workers from inside it (sessionStorage: [SESSION_KEY]), and reports completion through its title.
 * Nothing else: WebStorage.deleteOrigin leaves localStorage and can't be awaited (bd med-r1j2.12 —
 * a sweep still pending after [done] could delete what a local page writes next), and androidx.webkit's
 * site deletion needs a newer WebView than the shell's minimum.
 * Main thread only. [done] gets true on success, false on a script error or the 10 s timeout, when a
 * database set aside or unread (LogCut.eraseAside) could not be deleted, when
 * a wipe is already in flight, or when [LocalLog] could not be deleted or then [LocalState] not be
 * set to none first (nothing wiped).
 * Until [done] has run, [gate] holds every local-origin load, so nothing written after a switch to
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
    private const val PAGE = """<!doctype html><title>wiping</title><script>
(async () => {
  try {
    localStorage.clear();
    localStorage.setItem('$SESSION_KEY', '1');
    for (const d of await indexedDB.databases()) {
      // Blocked: keep waiting for success; the native timeout fails it. An error fails the wipe.
      await new Promise((ok, fail) => { const q = indexedDB.deleteDatabase(d.name); q.onsuccess = ok; q.onerror = () => fail(q.error); });
    }
    if (self.caches) for (const k of await caches.keys()) await caches.delete(k);
    if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    document.title = 'wg-wiped';
  } catch (e) {
    document.title = 'wg-wipe-failed';
  }
})();
</script>"""

    @Suppress("UNUSED_PARAMETER") fun resume(context: Context, diag: (String) -> Unit, done: (Boolean) -> Unit) = Unit
    fun run(context: Context, diag: (String) -> Unit = {}, done: (Boolean) -> Unit) {
        if (!gate.start()) return done(false)
        // The app's own log first (bd med-4kmt.14.1, S9a): left over an emptied origin it would bring the
        // erased records back. Not deleted: nothing changes.
        LocalLog.erase(context, LocalOrigin.HOST) { gone ->
            // The state before the origin (bd med-4kmt.5): a kill mid-wipe must not leave has-data over an
            // emptied origin (the loss screen after a deliberate erase). If the wipe then fails, the next
            // local page finds its records and sets has-data again.
            if (gone && LocalState.set(context, LocalState.NONE)) wipe(context, diag, done)
            else try { done(false) } finally { gate.end() }
        }
    }

    private fun wipe(context: Context, diag: (String) -> Unit, done: (Boolean) -> Unit) {
        if (!LocalState.shown(context)) diag("shell restart message not cleared")
        LogCut.beforeWebView(context)
        val web = WebView(context)
        // After the cut, which may have set a damaged database aside just now (bd med-4kmt.22). The page can't reach those.
        val aside = LogCut.eraseAside(context)
        if (!aside) diag("shell set aside not deleted")
        val main = Handler(Looper.getMainLooper())
        var finished = false
        fun finish(ok: Boolean) {
            if (finished) return
            finished = true
            main.removeCallbacksAndMessages(web)
            web.destroy()
            try { done(ok && aside) } finally { gate.end() }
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
                    ByteArrayInputStream(if (ours) PAGE.toByteArray() else ByteArray(0)),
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
 * otherwise it runs it now. The wipe page's 10 s timeout caps only
 * its part of the wait: the deletion of [LocalLog] before it has no limit (bd med-4kmt.14.11). Main thread only.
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
