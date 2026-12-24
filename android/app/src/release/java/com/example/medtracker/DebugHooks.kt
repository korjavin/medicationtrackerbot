package com.example.medtracker

import android.app.Activity
import android.content.Context
import android.webkit.WebView

/** Release twin of src/debug's DebugHooks (bd med-nt9p.25): does nothing. */
internal object DebugHooks {
    @Suppress("UNUSED_PARAMETER")
    fun onWebView(activity: Activity, w: WebView, rules: Set<String>, diag: (String) -> Unit) = Unit

    @Suppress("UNUSED_PARAMETER")
    fun localMode(activity: Activity) = false

    @Suppress("UNUSED_PARAMETER")
    fun qaScene(activity: Activity): String? = null

    @Suppress("UNUSED_PARAMETER")
    fun qaLock(activity: Activity) = false

    @Suppress("UNUSED_PARAMETER")
    fun qaLockFailed(activity: Activity) = false

    @Suppress("UNUSED_PARAMETER")
    fun qaLocalError(activity: Activity) = false

    @Suppress("UNUSED_PARAMETER")
    fun qaLateAnswer(activity: Activity, arrived: Boolean, answer: () -> Unit) = answer()

    @Suppress("UNUSED_PARAMETER")
    fun qaPinScreen(activity: Activity, answer: (Boolean, Boolean) -> Unit) = false

    @Suppress("UNUSED_PARAMETER")
    fun qaFailLoads(activity: Activity) = 0

    @Suppress("UNUSED_PARAMETER")
    fun logCut(c: Context) = Unit

    @Suppress("UNUSED_PARAMETER")
    fun setAside(c: Context) = Unit

    @Suppress("UNUSED_PARAMETER")
    fun keepEnd(c: Context) = Unit
}
