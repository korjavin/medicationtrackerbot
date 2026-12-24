package com.example.medtracker

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.UserManager
import android.util.Log
import android.util.SizeF
import android.widget.RemoteViews
import org.json.JSONObject
import java.time.ZoneId

/**
 * The home-screen "Today" widget (epic med-3p2h, bd med-3p2h.2; screens-meds-widget.html). Shows the
 * list the page last handed over (bridge op widget.set) and writes nothing back: never the vault, the
 * WebView or the network. [WidgetList.frame] decides what it says; this class stores, draws and re-arms.
 *
 * The list holds medicine names in plaintext, so it lives in its own prefs file ([PREFS]) in
 * credential-encrypted storage (unlike the reminders' file), outside the backup include lists, and only
 * while a widget is on the home screen. [Notifications.clear] (sign-out, erase, account switch) drops it.
 *
 * Not direct-boot aware: before the first unlock nothing here opens the store ([unlocked]); Android
 * sends APPWIDGET_UPDATE after the unlock and after an app update, which also re-arms the alarm.
 */
class TodayWidget : AppWidgetProvider() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_REDRAW, Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED -> { refresh(context) }
            else -> super.onReceive(context, intent)
        }
    }

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) { refresh(context) }

    /** The last widget left the home screen. */
    override fun onDisabled(context: Context) = drop(context)

    companion object {
        private const val ACTION_REDRAW = "com.example.medtracker.REDRAW_WIDGET"
        internal const val PREFS = "widget"
        private const val LIST = "list"
        private const val HOST = "host"
        /** When the list reached the phone, unix seconds. */
        private const val ARRIVED = "arrivedAt"
        /** Seconds a stored list may be ahead of the clock and still refuse an older one. */
        private const val CLOCK_AHEAD = 300L
        /** Seconds until a cleared widget that could not be drawn is tried again; after that updatePeriodMillis. */
        private const val RETRY = 60L
        private const val MAX_ROWS = 8
        /** dp: narrower than this is the small widget (2 cells). */
        private const val MEDIUM_WIDTH = 250f

        private fun unlocked(c: Context) = c.getSystemService(UserManager::class.java).isUserUnlocked
        private fun store(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        /** getInstance is null on a device without widgets. */
        private fun manager(c: Context): AppWidgetManager? = AppWidgetManager.getInstance(c)
        private fun ids(c: Context) = manager(c)?.getAppWidgetIds(ComponentName(c, TodayWidget::class.java)) ?: IntArray(0)
        private fun now() = System.currentTimeMillis() / 1000

        /**
         * widget.set from [host]'s page (MainActivity checked the caller): true = stored, false = nothing
         * kept (no widget on the home screen, no room on the phone), null = refused, the stored list stays. Nothing of a
         * refused list is logged.
         */
        fun set(c: Context, host: String, args: JSONObject?): Boolean? {
            // notifications.schedule writes HOST just before the page sends this. Without it the vault was
            // cleared in between (erase, switch): a list still in flight must not bring the names back.
            if (!unlocked(c) || ids(c).isEmpty() || Notifications.host(c) != host) {
                clear(c)
                return false
            }
            val plan = WidgetList.parse(args) ?: return null.also { Log.w("TodayWidget", "list refused") }
            val stored = plan(c)?.takeIf { store(c).getString(HOST, null) == host }?.generatedAt
            // A stored time far ahead of the clock was made before the clock was corrected: void, or it would
            // refuse every list until real time catches up (contract note on med-3p2h.2).
            if (stored != null && plan.generatedAt < stored && stored <= now() + CLOCK_AHEAD) return null.also { Log.w("TodayWidget", "older list refused") }
            if (!store(c).edit().putString(LIST, plan.json().toString()).putString(HOST, host).putLong(ARRIVED, now()).commit()) {
                // Full phone: the new list is in memory only, the old one is on the disk and would be back with the
                // next process, perhaps as "All done today". Deleting takes both away and needs no room.
                clear(c)
                return false
            }
            refresh(c)
            return true
        }

        /**
         * Sign-out, erase, account or mode switch: the names go from the phone, then from the drawn widgets (WD10).
         * Never throws: the caller is in the middle of a wipe.
         */
        fun clear(c: Context) {
            guarded { drop(c) }
            // Not drawn: the names would stay on the home screen, and drop() took the alarm away.
            if (!refresh(c)) guarded { arm(c, now() + RETRY) }
        }

        /**
         * Redraws every widget and arms the next redraw; without a widget (a missed removal broadcast) drops the list.
         * Never throws: it also runs at app start. False: it failed.
         */
        fun refresh(c: Context): Boolean = guarded { redraw(c) }

        /** The exception's class only: a message could carry a name. */
        private fun guarded(block: () -> Unit): Boolean =
            runCatching(block).onFailure { Log.w("TodayWidget", "failed: ${it.javaClass.simpleName}") }.isSuccess

        private fun redraw(c: Context) {
            if (!unlocked(c)) return
            val ids = ids(c)
            if (ids.isEmpty()) return drop(c)
            val f = frame(c)
            manager(c)?.updateAppWidget(ids, views(c, f))
            arm(c, f.next)
            Log.i("TodayWidget", "drew ${f.kind} rows=${f.rows.size} next=${f.next}")
        }

        private fun drop(c: Context) {
            if (!unlocked(c)) return
            // A file that cannot be deleted is emptied instead; that also empties the copy in memory if the write fails.
            if (!c.deleteSharedPreferences(PREFS) && !store(c).edit().clear().commit()) Log.e("TodayWidget", "the list is still on the phone")
            arm(c, null)
        }

        private fun plan(c: Context) = store(c).getString(LIST, null)
            ?.let { WidgetList.parse(runCatching { JSONObject(it) }.getOrNull()) }

        internal fun frame(c: Context) =
            WidgetList.frame(plan(c), store(c).getString(HOST, null), Notifications.host(c), now(), ZoneId.systemDefault())

        /**
         * One inexact allow-while-idle alarm at the frame's next boundary: needs no Alarms & reminders
         * grant. Its own PendingIntent, never the reminders' one. updatePeriodMillis is the backstop.
         */
        private fun arm(c: Context, next: Long?) {
            val alarms = c.getSystemService(AlarmManager::class.java)
            val pi = PendingIntent.getBroadcast(c, 0, Intent(ACTION_REDRAW, null, c, TodayWidget::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            alarms.cancel(pi)
            if (next != null) alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next * 1000, pi)
        }

        // MARK: drawing

        /** The launcher picks the largest of these that fits, also while the user resizes. */
        private fun views(c: Context, f: WidgetList.Frame): RemoteViews {
            val tap = tap(c)
            fun RemoteViews.tappable() = apply { setOnClickPendingIntent(android.R.id.background, tap) }
            if (f.kind != WidgetList.Kind.ROWS) {
                // WD9 on the small widget: the shorter line.
                val short = if (f.kind == WidgetList.Kind.STALE) "List is out of date" else f.sub
                return RemoteViews(mapOf(
                    SizeF(0f, 0f) to message(c, f, short).tappable(),
                    SizeF(MEDIUM_WIDTH, 0f) to message(c, f, f.sub).tappable(),
                ))
            }
            val sizes = mutableMapOf(SizeF(0f, 0f) to small(c, f).tappable())
            val scale = c.resources.configuration.fontScale
            for (n in 1..minOf(f.rows.size, MAX_ROWS)) sizes[SizeF(MEDIUM_WIDTH, if (n == 1) 0f else height(n, scale))] = medium(c, f, n).tappable()
            return RemoteViews(sizes)
        }

        /**
         * dp a medium widget needs for [n] rows: 28 padding, the 18sp head, and per row 40sp of text or the
         * 48dp a button takes, plus 8. From the third row on 8 more, so the default 4 x 2 stays at two. Large
         * text needs more height, so it drops to one row before it clips.
         */
        internal fun height(n: Int, scale: Float) = 28 + 18 * scale + n * (maxOf(40 * scale, 48f) + if (n > 2) 16 else 8)

        private fun message(c: Context, f: WidgetList.Frame, sub: String?) = RemoteViews(c.packageName, R.layout.widget_message).apply {
            setTextViewText(R.id.wd_title, f.title)
            setTextViewText(R.id.wd_sub, sub)
            setTextViewText(R.id.wd_updated, f.updated)
            setViewVisibility(R.id.wd_updated, if (f.updated == null) android.view.View.GONE else android.view.View.VISIBLE)
        }

        private fun small(c: Context, f: WidgetList.Frame) = RemoteViews(c.packageName, R.layout.widget_small).apply {
            val r = f.rows.first()
            setTextViewText(R.id.wd_updated, f.updated)
            // "Missed Mon 23:30" does not fit: the colour and the spoken label keep "Missed" (WD16).
            setTextViewText(R.id.wd_time, if (r.missed && ' ' in r.time) r.time else "${r.label} ${r.time}")
            setContentDescription(R.id.wd_time, "${r.label} ${r.time}")
            setColor(R.id.wd_time, "setTextColor", if (r.missed) R.color.wd_danger else R.color.wd_fg_2)
            setTextViewText(R.id.wd_more, if (f.rows.size > 1) "+${f.rows.size - 1}" else "")
            setTextViewText(R.id.wd_name, r.names)
        }

        private fun medium(c: Context, f: WidgetList.Frame, n: Int) = RemoteViews(c.packageName, R.layout.widget_medium).apply {
            setTextViewText(R.id.wd_title, f.title + if (f.rows.size > n) " · ${f.rows.size - n} more" else "")
            setTextViewText(R.id.wd_updated, f.updated)
            removeAllViews(R.id.wd_rows)
            for (r in f.rows.take(n)) addView(R.id.wd_rows, RemoteViews(c.packageName, R.layout.widget_row).apply {
                setTextViewText(R.id.wd_name, r.names)
                setTextViewText(R.id.wd_time, "${r.label} ${r.time}" + if (r.meds > 1) " · ${r.meds} meds" else "")
                setColor(R.id.wd_time, "setTextColor", if (r.missed) R.color.wd_danger else R.color.wd_fg_2)
            })
        }

        /** Today through the reminder-tap path (another vault's tap is ignored there); no vault yet: the launcher entry. */
        private fun tap(c: Context): PendingIntent = Notifications.host(c)?.let { Notifications.tap(c, it, ReminderPath.FALLBACK) }
            ?: PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}
