package com.example.medtracker

import android.app.Activity
import android.content.Context
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File

/**
 * Debug source set only (bd med-nt9p.25, docs/android.md → Agent QA harness): the
 * emulator harness's soft authenticator. Injected only when the launch intent carries
 * the extra `qaSoftAuthn`, which only `adb shell am start … --ez qaSoftAuthn true` can
 * set (a launcher tap never does), and only in the QA build whose base is the placeholder
 * qa.test: MainActivity is exported, so another app could send the extra too, but a debug
 * APK built for the real deployment (the owner's sideload) never honours it. Release builds
 * compile src/release's no-op twin and have neither this code nor the asset.
 */
internal object DebugHooks {
    private const val QA_BASE = "qa.test"

    fun onWebView(activity: Activity, w: WebView, rules: Set<String>, diag: (String) -> Unit) {
        if (!BuildConfig.DEBUG || BuildConfig.BASE_DOMAIN != QA_BASE) return
        // med-4kmt.1, throwaway branch: log every IndexedDB open of the page. Read-only.
        // Is this process our App, or the base class Android uses while it backs up (then App.onCreate never ran)?
        android.util.Log.i("dbl", "webview in ${activity.application.javaClass.name}")
        // The control arm: `--ez dblNoWrite true` refuses the scratch database of med-4kmt.13, nothing else.
        val off = if (activity.intent?.getBooleanExtra("dblNoWrite", false) == true) "window.__dblNoWrite = true;\n" else ""
        val hold = activity.intent?.getStringExtra("dblHold")?.takeIf { it.matches(Regex("\\w{1,20}")) }?.let { "window.__dblHold = '$it';\n" } ?: ""
        // files/dblWrites: log every write of the page. A file, so that it holds over a restart by the app itself.
        val writes = if (File(activity.filesDir, "dblWrites").exists()) "window.__dblWrites = true;\n" else ""
        WebViewCompat.addDocumentStartJavaScript(w, off + hold + writes +activity.assets.open("dbl-spy.js").bufferedReader().use { it.readText() }, rules)
        if (activity.intent?.getBooleanExtra("qaSoftAuthn", false) != true) return
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        runCatching {
            val js = activity.assets.open("qa-softauthn.js").bufferedReader().use { it.readText() }
            WebViewCompat.addDocumentStartJavaScript(w, js, rules)
        }.onSuccess { diag("shell qa soft authenticator ON") }
            .onFailure { diag("shell qa soft authenticator failed: ${it.javaClass.simpleName}") }
    }

    /**
     * Local-mode QA entry (bd med-nt9p.32.4): the launch extra `wgLocalMode`
     * (`am start … --ez wgLocalMode true`) enters local mode as a fresh install does
     * (persisted), so android-qa.yml gets the full app without a passkey. Same gate as
     * qaSoftAuthn: debug and the qa.test placeholder base only.
     */
    fun localMode(activity: Activity): Boolean =
        qa() && activity.intent?.getBooleanExtra("wgLocalMode", false) == true

    /** `--es wgQAScene <name>`: the visual QA scene; LocalOrigin.qaHome validates the name. */
    fun qaScene(activity: Activity): String? =
        if (qa()) activity.intent?.getStringExtra("wgQAScene") else null

    /** `--ez wgQALock true`: shows the native lock screen without a lock (android-qa native-lock). */
    fun qaLock(activity: Activity): Boolean =
        qa() && activity.intent?.getBooleanExtra("wgQALock", false) == true

    /** `--ez wgQALockFailed true`: the lock screen's failed-attempt note (N3 · failed). */
    fun qaLockFailed(activity: Activity): Boolean =
        qa() && activity.intent?.getBooleanExtra("wgQALockFailed", false) == true

    /** `--ez wgQALocalError true`: the local-mode load error (N4 · local), which a real bundle never hits. */
    fun qaLocalError(activity: Activity): Boolean =
        qa() && activity.intent?.getBooleanExtra("wgQALocalError", false) == true

    /**
     * `--ei wgQAFailLoads <n>` (bd med-wcpg, android-qa load-retry): the next n main-frame loads of the
     * account fail as error -1 · net::ERR_FAILED, so the shell's quiet-retry cycle runs on demand.
     */
    fun qaFailLoads(activity: Activity): Int =
        if (qa()) activity.intent?.getIntExtra("wgQAFailLoads", 0) ?: 0 else 0

    /**
     * files/wgQALogCut holding `throw` or `oom` (bd med-4kmt.13, written with run-as while the app is
     * stopped): the log cut fails that way at the next start. A file, because App.onCreate has no intent.
     */
    fun logCut(c: Context) {
        if (!qa()) return
        val f = File(c.filesDir, "wgQALogCut")
        when (if (f.exists()) f.readText().trim() else "") {
            "throw" -> throw IllegalStateException("wgQALogCut")
            "oom" -> { val hog = ArrayList<LongArray>(); while (true) hog += LongArray(4 shl 20) } // the heap's own error
        }
    }

    fun qa() = BuildConfig.DEBUG && BuildConfig.BASE_DOMAIN == QA_BASE
}
