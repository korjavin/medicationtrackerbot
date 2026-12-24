package com.example.medtracker

import android.content.Context
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebView as Page

/** DO NOT MERGE: starts of the engine that the old text search did not see. */
object Faulty {
    class Sub(c: Context) : WebView(c)

    fun brokenOverLines(c: Context) = WebView(
        c,
    )

    fun renamed(c: Context) = Page(c)

    fun reference(): (Context) -> WebView = ::WebView

    fun otherStatic(c: Context): String = WebSettings.getDefaultUserAgent(c)

    fun cutInOneBranchOnly(c: Context, b: Boolean): WebView {
        if (b) LogCut.beforeWebView(c)
        return WebView(c)
    }
}
