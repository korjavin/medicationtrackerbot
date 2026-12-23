package com.example.medtracker

import android.app.Activity
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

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

    /**
     * THROWAWAY (bd med-4kmt.8 step 0): how long the main thread keeps a posted ping waiting, and the
     * Java heap's peak. Logs "gap ms=" for each wait over 100 ms (also one still running) and "heap mb=" at a new peak.
     */
    private var probing = false
    private fun probe() {
        if (probing) return
        probing = true
        val main = android.os.Handler(android.os.Looper.getMainLooper())
        val rt = Runtime.getRuntime()
        android.util.Log.i("wgprobe", "max heap mb=${rt.maxMemory() shr 20}")
        Thread {
            var peak = 0L
            while (true) {
                val sent = android.os.SystemClock.elapsedRealtime()
                val back = java.util.concurrent.CountDownLatch(1)
                main.post { back.countDown() }
                while (!back.await(10, java.util.concurrent.TimeUnit.MILLISECONDS)) {
                    val used = (rt.totalMemory() - rt.freeMemory()) shr 20
                    if (used > peak + 3) { peak = used; android.util.Log.i("wgprobe", "heap mb=$peak") }
                }
                val gap = android.os.SystemClock.elapsedRealtime() - sent
                if (gap > 100) android.util.Log.i("wgprobe", "gap ms=$gap")
                val used = (rt.totalMemory() - rt.freeMemory()) shr 20
                if (used > peak + 3) { peak = used; android.util.Log.i("wgprobe", "heap mb=$peak") }
                Thread.sleep(10)
            }
        }.apply { isDaemon = true }.start()
    }

    fun onWebView(activity: Activity, w: WebView, rules: Set<String>, diag: (String) -> Unit) {
        if (!BuildConfig.DEBUG || BuildConfig.BASE_DOMAIN != QA_BASE) return
        probe()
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

    fun qa() = BuildConfig.DEBUG && BuildConfig.BASE_DOMAIN == QA_BASE
}
