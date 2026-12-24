package com.example.medtracker

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.widget.Toast

/**
 * app.restart (bd med-4kmt.19): on a full phone the engine closes the database, and opening it again in
 * the same process can lose it. A new process makes the cut (LogCut) first. The page asks for it and
 * opens nothing until then; it gets an answer only when the op is refused.
 *
 * [count] = automatic restarts in a row. The page stops asking at [LIMIT]. It travels in the launch itself,
 * never on disk: a full phone refuses the write, and then nothing would end a loop. Main thread only.
 */
object AppRestart {
    const val LIMIT = 3
    private const val COUNT = "wgRestarts"
    private const val AT = "wgRestartAt"
    private const val NOTE = "wgRestartNote"
    private const val FULL = "wgRestartFull"
    private const val RANG = "wgRestartRang"
    /** A process younger than this at the call continues the row, an older one starts it again. */
    private const val ROW_MS = 60_000L
    private const val STAMP_MS = 10_000L

    /** Set by the process's first activity, then fixed: null = none yet. */
    internal var carried: Int? = null
    val count get() = carried ?: 0
    /** The launch says the message is still owed: a full phone may not have stored it ([LocalState.owed]). */
    internal var note = false
    /**
     * The no-room line of the owed message: shows if at least one of the owed messages came from a restart
     * with full. Only in the launch, so false after a mere end.
     */
    internal var full = false

    /** Every MainActivity.onCreate, before the page loads. [rebuilt]: Android made the activity again from its saved state. */
    fun atCreate(c: Context, intent: Intent?, rebuilt: Boolean) {
        if (carried != null) return
        val n = read(intent, rebuilt, Process.getStartElapsedRealtime())
        carried = n ?: 0
        note = n != null && intent?.getBooleanExtra(NOTE, false) == true
        full = note && intent?.getBooleanExtra(FULL, false) == true
        // An alarm that went off while the last process ended is lost, and with it the next one. Here, not in
        // local.state: the app may stay locked, or stop at "can't be opened", where no page sends a new list.
        if (count > 0 || LocalState.owed(c)) runCatching {
            Notifications.armAfterRestart(c, intent?.getLongExtra(RANG, 0L).takeIf { n != null })
        }
        keepNote(c)
    }

    /** Only the launch may hold the message (the disk refused it), and it ends with this process: tried again here and in onStop. */
    fun keepNote(c: Context) {
        if (note) runCatching { LocalState.owe(c) }
    }

    /**
     * The launch stays the task's own intent, so a later opening from Recents brings the old number back.
     * The stamp (time since boot) tells: this process must have started within [STAMP_MS] after it. Not
     * measured to now: a slow phone would drop every number, and the loop would never end.
     */
    internal fun read(intent: Intent?, rebuilt: Boolean, processStart: Long): Int? {
        val n = intent?.getIntExtra(COUNT, 0) ?: 0
        val at = intent?.getLongExtra(AT, -1) ?: -1
        return n.takeIf { !rebuilt && it in 0..LIMIT && at >= 0 && processStart - at in 0..STAMP_MS }
    }

    /** [fresh], the person's own Try again: one below [LIMIT], so one tap is one try. */
    internal fun next(count: Int, processAge: Long, fresh: Boolean) = when {
        fresh -> LIMIT - 1
        processAge < ROW_MS -> minOf(count + 1, LIMIT)
        else -> 1
    }

    /**
     * Ends the process; does not return. [inFront] starts the app again, else nothing is started: Android can
     * refuse it, and it would close a picker on top. Nor after the last of a row: the page does not ask then,
     * unless it never learned the number, and that must not go on forever. [quiet] counts, but owes no message:
     * no save was lost. From [stopPage] on nothing may stop the end.
     */
    fun run(
        a: Activity, fresh: Boolean, quiet: Boolean, full: Boolean, inFront: Boolean,
        shell: SharedPreferences, log: SharedPreferences, diag: (String) -> Unit, stopPage: () -> Unit,
    ) {
        val age = SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()
        val n = next(count, age, fresh)
        val owes = !fresh && !quiet
        val start = inFront && (fresh || count < LIMIT || age >= ROW_MS)
        runCatching(stopPage)
        runCatching {
            // An empty commit() writes what apply() left waiting. Best effort: the phone is full.
            if (!shell.edit().commit()) diag("shell restart settings not stored")
            if ((owes || note) && !LocalState.owe(a)) diag("shell restart message not stored")
            diag("shell restart ${if (start) "n=$n" else "end only"}")
            if (!log.edit().commit()) Log.w("AppRestart", "diagnostics not stored")
        }
        val t0 = SystemClock.elapsedRealtime()
        runCatching { Notifications.beforeEnd(a, last = !start) }
        Log.i("AppRestart", "reminders ms=${SystemClock.elapsedRealtime() - t0}")
        val rang = runCatching { Notifications.posted(a) }.getOrDefault(0L)
        if (start) runCatching {
            a.startActivity(
                Intent.makeRestartActivityTask(a.componentName).putExtra(COUNT, n)
                    .putExtra(NOTE, owes || LocalState.owed(a)).putExtra(FULL, full && owes || this.full).putExtra(RANG, rang).putExtra(AT, SystemClock.elapsedRealtime())
            )
        }.onFailure { Log.w("AppRestart", "not started again: ${it.javaClass.simpleName}") }
        // The app disappears in front of the person. Android itself draws this, also once our process is gone.
        else if (inFront) runCatching { Toast.makeText(a, "Your phone may be full. Free some space.", Toast.LENGTH_LONG).show() }
        Process.killProcess(Process.myPid())
    }
}
