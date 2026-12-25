package com.example.medtracker

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Rect
import android.media.AudioFormat
import android.os.Handler
import android.os.HandlerThread
import android.speech.tts.SynthesisCallback
import android.speech.tts.SynthesisRequest
import android.speech.tts.TextToSpeech
import android.speech.tts.TextToSpeechService
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Debug source set only (bd med-mgbv): a voice that writes what it is told to say to the log (QaTts) and stays
 * silent. As the phone's default voice it gets every sentence TalkBack speaks, word for word.
 */
class QaVoice : TextToSpeechService() {
    override fun onIsLanguageAvailable(lang: String?, country: String?, variant: String?) = TextToSpeech.LANG_COUNTRY_AVAILABLE
    override fun onLoadLanguage(lang: String?, country: String?, variant: String?) = TextToSpeech.LANG_COUNTRY_AVAILABLE
    override fun onGetLanguage() = arrayOf("eng", "USA", "")
    override fun onStop() {}
    override fun onSynthesizeText(request: SynthesisRequest, callback: SynthesisCallback) {
        Log.i("QaTts", request.charSequenceText.toString().replace('\n', ' '))
        callback.start(16000, AudioFormat.ENCODING_PCM_16BIT, 1)
        val silence = ByteArray(minOf(3200, callback.maxBufferSize))
        callback.audioAvailable(silence, 0, silence.size)
        callback.done()
    }
}

/** Debug source set only (bd med-mgbv): logs (QaA11y) what Android hands an accessibility service. `dump` = every toggle. */
class QaA11y : AccessibilityService() {
    private val thread = HandlerThread("qa-a11y")
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            Handler(thread.looper).post {
                var n = 0
                val act = intent.getStringExtra("act")
                if (act != null) {
                    // focus / click = TalkBack's own two actions on the toggle called `name`; away = focus on some plain text
                    val name = intent.getStringExtra("name").orEmpty()
                    fun find(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
                        val text = "${node.text ?: ""}${node.contentDescription ?: ""}" // WebView 161 puts an aria-label in the second
                        if (if (act == "away") !node.isCheckable && node.isVisibleToUser && text.isNotBlank() else node.isCheckable && name in text) return node
                        for (i in 0 until node.childCount) node.getChild(i)?.let(::find)?.let { return it }
                        return null
                    }
                    val node = rootInActiveWindow?.let(::find)
                    val done = node?.performAction(if (act == "click") AccessibilityNodeInfo.ACTION_CLICK else AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS)
                    Log.i("QaA11y", "ACT $act $name on=${node?.text} done=$done")
                    return@post
                }
                fun walk(node: AccessibilityNodeInfo) {
                    n++
                    if (node.isCheckable || node.className?.contains(Regex("Check|Toggle|Switch|Radio|Button")) == true) log("NODE", node)
                    for (i in 0 until node.childCount) node.getChild(i)?.let(::walk)
                }
                rootInActiveWindow?.let(::walk)
                Log.i("QaA11y", "DUMP-END nodes=$n")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun log(what: String, n: AccessibilityNodeInfo) {
        val b = Rect().also(n::getBoundsInScreen)
        val extras = n.extras.keySet().filter { it.contains("role", true) }.joinToString { "$it=${n.extras.get(it)}" }
        Log.i("QaA11y", "$what class=${n.className} text=${n.text} desc=${n.contentDescription} checkable=${n.isCheckable} checked=${n.isChecked} " +
            "selected=${n.isSelected} state=${n.stateDescription} clickable=${n.isClickable} a11yFocused=${n.isAccessibilityFocused} bounds=${b.toShortString()} $extras")
    }

    override fun onServiceConnected() {
        thread.start()
        registerReceiver(receiver, IntentFilter("$packageName.QA_A11Y"), RECEIVER_EXPORTED_FLAG)
        Log.i("QaA11y", "CONNECTED")
    }

    override fun onAccessibilityEvent(e: AccessibilityEvent) {
        if (e.packageName != packageName) return
        Log.i("QaA11y", "EVENT ${AccessibilityEvent.eventTypeToString(e.eventType)} changes=${e.contentChangeTypes} class=${e.className} " +
            "checked=${e.isChecked} text=${e.text.toString().take(120)} desc=${e.contentDescription}")
    }

    override fun onInterrupt() {}

    override fun onDestroy() {
        runCatching { unregisterReceiver(receiver) }
        thread.quitSafely()
        super.onDestroy()
    }

    private companion object {
        const val RECEIVER_EXPORTED_FLAG = 2 // Context.RECEIVER_EXPORTED, API 33; the scenario runs on 34 and later
    }
}
