package com.example.medtracker

import android.app.Activity
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout

/** Debug source set only (bd med-ntfw): stands for a phone whose PIN check is an activity of its own. DebugHooks.qaPinScreen. */
class QaPinScreen : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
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
        answer?.invoke(ok, !ok)
        answer = null
    }

    companion object {
        var answer: ((Boolean, Boolean) -> Unit)? = null
    }
}
