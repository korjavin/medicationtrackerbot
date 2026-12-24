package com.example.medtracker

import android.app.Activity
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout

/** Debug source set only (bd med-ntfw): stands for a phone whose PIN check is an activity of its own. DebugHooks.qaPinScreen. */
class QaPinScreen : Activity() {
    /** This screen's own: it stops after the app already opened the next one. */
    private var mine: ((Boolean, Boolean) -> Unit)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        mine = answer
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 400, 0, 0)
            for ((label, ok) in listOf("QA confirm" to true, "QA cancel" to false)) {
                addView(Button(context).apply {
                    isAllCaps = false
                    text = label
                    setOnClickListener { reply(ok); finish() }
                })
            }
        })
    }

    /** Home on it cancels, as the system's prompt does. */
    override fun onStop() {
        super.onStop()
        reply(false)
        finish()
    }

    private fun reply(ok: Boolean) {
        val reply = mine
        mine = null
        reply?.invoke(ok, !ok)
    }

    companion object {
        var answer: ((Boolean, Boolean) -> Unit)? = null
    }
}
