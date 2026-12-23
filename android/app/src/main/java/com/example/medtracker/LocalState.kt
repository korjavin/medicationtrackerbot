package com.example.medtracker

import android.content.Context
import org.json.JSONObject

/**
 * local.state (bd med-4kmt.5): does the local origin hold records? The WebView can delete a damaged
 * database, and an empty one looks like a new install to the page; this value sits outside the
 * WebView, so that loss does not take it along. The page decides every change (med-4kmt.2); the
 * shell stores it, and writes [NONE] itself only where the origin is wiped (LocalWipe.run) or reset
 * (local.reset). Its own prefs file, never in the backup include lists: a restored phone starts at
 * [NONE]. commit(), never apply(): the subject is a killed process, so nothing answers before the
 * value is on disk. Main thread only.
 */
object LocalState {
    const val NONE = "none"
    const val HAS_DATA = "has-data"
    const val LOST = "lost"
    private val STATES = setOf(NONE, HAS_DATA, LOST)
    const val FILE = "wg_local_state"
    private const val KEY = "state"

    private fun prefs(c: Context) = c.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    /** Absent (a fresh install, or an app updated from before this op) = [NONE]. */
    fun get(c: Context): String = prefs(c).getString(KEY, null)?.takeIf { it in STATES } ?: NONE

    /**
     * False when it did not reach the disk; then [get] keeps answering the old value. Nothing is written
     * when it is the state already: a full disk must not refuse a reset or a wipe that changes nothing.
     * [NONE] first deletes the second copy of the records ([Copy.clear], bd med-4kmt.8), also when the
     * state is none already; a copy that can't be deleted fails the call and the state stays.
     */
    fun set(c: Context, state: String): Boolean = if (state == NONE) Copy(c).clear { store(c, state) } else store(c, state)

    private fun store(c: Context, state: String): Boolean {
        if (state == get(c)) return true
        val p = prefs(c)
        val old = p.getString(KEY, null)
        if (p.edit().putString(KEY, state).commit()) return true
        p.edit().putString(KEY, old).apply() // a failed commit still changed the in-memory copy
        return false
    }

    /**
     * {} → {state}; {set} → stored, then {state}; any other set is an error and stores nothing.
     * Every [LOST] answer arms the reminder alarm again from the stored rows: a force-stop dropped it,
     * and behind the loss screen no page sends a new list. A failure there never hides the state.
     */
    fun handle(
        c: Context, args: JSONObject?, diag: (String) -> Unit,
        arm: (Context) -> Unit = { Notifications.arm(it) }, reply: (Any?, String?) -> Unit,
    ) {
        if (args?.has("set") == true) {
            val state = (args.opt("set") as? String)?.takeIf { it in STATES } ?: return reply(null, "invalid state")
            if (!set(c, state)) return reply(null, "write failed")
        }
        val state = get(c)
        if (state == LOST) runCatching { arm(c) }.onFailure { diag("shell local state arm failed ${it.javaClass.simpleName}") }
        reply(JSONObject().put("state", state), null)
    }
}
