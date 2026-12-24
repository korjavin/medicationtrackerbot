package com.example.medtracker

import android.app.Activity
import android.appwidget.AppWidgetHost
import android.appwidget.AppWidgetManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.util.Log
import android.util.SizeF
import android.view.Gravity
import android.widget.LinearLayout

/**
 * Debug source set only (bd med-3p2h.2): a stand-in home screen for android-qa with two real Today
 * widgets, 4 x 2 and 2 x 2 (the spec frames' 358 x 176 and 171 x 176 dp), because uiautomator cannot
 * place one on the launcher reliably. Needs `appwidget grantbind --package <pkg> --user 0`.
 * `--ez remove true` takes both off again. QA build (qa.test base) only.
 */
class QaWidgetHost : Activity() {
    private val host by lazy { AppWidgetHost(applicationContext, 1) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!DebugHooks.qa()) return finish()
        if (intent.getBooleanExtra("remove", false)) {
            host.deleteHost()
            return finish()
        }
        val m = AppWidgetManager.getInstance(this)
        val info = m.getInstalledProvidersForPackage(packageName, null).first { it.provider.className == TodayWidget::class.java.name }
        val ids = host.appWidgetIds.takeIf { it.size == 2 } ?: IntArray(2) {
            host.allocateAppWidgetId().also { id -> if (!m.bindAppWidgetIdIfAllowed(id, info.provider)) Log.e("QaWidgetHost", "bind refused") }
        }
        val dp = resources.displayMetrics.density
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        val home = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(if (night) Color.DKGRAY else Color.LTGRAY)
        }
        for ((id, width) in ids.toList().zip(listOf(358f, 171f))) {
            val v = host.createView(this, id, info)
            v.setPadding(0, 0, 0, 0) // the launcher adds none either
            v.updateAppWidgetSize(Bundle(), listOf(SizeF(width, 176f)))
            home.addView(v, LinearLayout.LayoutParams((width * dp).toInt(), (176 * dp).toInt()).apply { bottomMargin = (16 * dp).toInt() })
        }
        setContentView(home)
    }

    override fun onStart() {
        super.onStart()
        if (!isFinishing) host.startListening()
    }

    override fun onStop() {
        super.onStop()
        if (!isFinishing) host.stopListening()
    }
}
