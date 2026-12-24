package com.example.medtracker

import android.app.Activity
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * med-4kmt.1, throwaway branch only: the empty page of the database-loss measurement. Same package and
 * WebView profile as the app, so one force-stop hits it the same way; its own origin, so its own LevelDB.
 */
class BareDbActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(true)
        val web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val js = request.url.path == "/dbl-spy.js"
                if (!js && request.url.path != "/") return WebResourceResponse("text/plain", "utf-8", null)
                return WebResourceResponse(if (js) "text/javascript" else "text/html", "utf-8", assets.open(if (js) "dbl-spy.js" else "dbl-bare.html"))
            }
        }
        setContentView(web)
        web.loadUrl("https://bare.qa.test/")
    }
}
