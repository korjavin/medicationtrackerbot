package com.example.medtracker

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.UserManager
import android.util.Log
import android.util.SizeF
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.time.ZoneId

/**
 * The home-screen "Today" widget (epic med-3p2h, bd med-3p2h.2, med-3p2h.3; screens-meds-widget.html). Shows
 * the list the page last handed over (bridge op widget.set). [WidgetList.frame] decides what it says; this
 * class stores, draws and re-arms.
 *
 * Take saves a press here for a minute, so Undo only has to forget it. Then [commit] hands it to
 * [Notifications.press], the notification buttons' own path and the only way out: never the vault, the
 * WebView, the network or a second queue. A press leaves [PRESSES] only when it is on the queue's disk,
 * undone, void (another vault) or settled by a newer list; never by age.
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
            ACTION_TAKE -> take(context, intent)
            ACTION_UNDO -> undo(context, intent)
            ACTION_REDRAW, Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED -> { refresh(context) }
            else -> super.onReceive(context, intent)
        }
    }

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) { refresh(context) }

    /** The last widget left the home screen, and with it Undo: a saved Take goes to the queue now. */
    override fun onDisabled(context: Context) {
        guarded { hand(context, all = true) }
        drop(context)
    }

    companion object {
        private const val ACTION_REDRAW = "com.example.medtracker.REDRAW_WIDGET"
        private const val ACTION_TAKE = "com.example.medtracker.WIDGET_TAKE"
        private const val ACTION_UNDO = "com.example.medtracker.WIDGET_UNDO"
        private const val EXTRA_SLOT = "slot"
        private const val EXTRA_MEDS = "meds"
        private const val EXTRA_AT = "at"
        internal const val PREFS = "widget"
        /**
         * Saved Takes: a file of their own, so nothing that drops the list (a full phone, the last widget gone)
         * can drop one. Gone with the last press. Same storage and backup rules as [PREFS].
         */
        internal const val PRESSES = "widget-presses"
        private const val SAVED = "saved"
        /** On a saved Take: the reminder that came due meanwhile and did not ring. */
        private const val SILENCED = "silenced"
        /** Takes the page has replayed since the stored list was made. */
        private const val ACKED = "acked"
        /** From this many presses on Take becomes Log: the queue drops its oldest at [Notifications.QUEUE_CAP]. */
        private const val MAX_QUEUED = 40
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
        /** Tests move it. */
        internal var clock: () -> Long = System::currentTimeMillis
        private fun now() = clock() / 1000
        /** The live page replays the queue and then sends a new list. Tests move it. */
        internal var tellPage: (String) -> Unit = { Push.live?.get()?.notificationAction(it) }

        /**
         * widget.set from [host]'s page (MainActivity checked the caller): true = stored, false = nothing
         * kept (no widget on the home screen, no room on the phone), null = refused, the stored list stays. Nothing of a
         * refused list is logged.
         */
        fun set(c: Context, host: String, args: JSONObject?): Boolean? {
            // notifications.schedule writes HOST just before the page sends this. Without it the vault was
            // cleared in between (erase, switch): a list still in flight must not bring the names back.
            if (!unlocked(c) || ids(c).isEmpty() || Notifications.host(c) != host) {
                hide(c)
                return false
            }
            val plan = WidgetList.parse(args) ?: return null.also { Log.w("TodayWidget", "list refused") }
            val stored = plan(c)?.takeIf { store(c).getString(HOST, null) == host }?.generatedAt
            // A stored time far ahead of the clock was made before the clock was corrected: void, or it would
            // refuse every list until real time catches up (contract note on med-3p2h.2).
            if (stored != null && plan.generatedAt < stored && stored <= now() + CLOCK_AHEAD) return null.also { Log.w("TodayWidget", "older list refused") }
            settle(c, plan)
            // Same second: whole seconds do not tell whether the list is from before the replay, so the Take still
            // counts. An ack far ahead is void like a list.
            val acked = acked(c).filter { it.getLong("ackUnix").let { t -> t >= plan.generatedAt && t <= now() + CLOCK_AHEAD } }
            if (!store(c).edit().putString(LIST, plan.json().toString()).putString(HOST, host).putLong(ARRIVED, now())
                    .putString(ACKED, JSONArray(acked).toString()).commit()) {
                // Full phone: the new list is in memory only, the old one is on the disk and would be back with the
                // next process, perhaps as "All done today". Deleting takes both away and needs no room.
                hide(c)
                return false
            }
            refresh(c)
            // Such a list with the dose open may also be the page's answer that it did not log the Take: its next
            // list, a second later, decides. That one is newer than the ack, so this asks once.
            val open = plan.days.flatMap { it.items }.flatMap { i -> i.open.map { i.slotUnix to it.medId } }.toSet()
            if (acked.any { a -> a.getLong("ackUnix") == plan.generatedAt && strings(a, "medIds").any { (a.getLong("slotUnix") to it) in open } }) {
                Handler(Looper.getMainLooper()).postDelayed({ tellPage(host) }, 1000)
            }
            return true
        }

        /**
         * Sign-out, erase, account or mode switch: the names go from the phone, then from the drawn widgets (WD10).
         * Never throws: the caller is in the middle of a wipe.
         */
        fun clear(c: Context) {
            guarded { if (unlocked(c)) delete(c, PRESSES) }
            hide(c)
        }

        /** The list goes; a saved Take stays. */
        private fun hide(c: Context) {
            guarded { drop(c) }
            // Not drawn: the names would stay on the home screen, and drop() took the alarm away.
            if (!refresh(c)) guarded { arm(c, now() + RETRY) }
        }

        /**
         * Redraws every widget and arms the next redraw; without a widget (a missed removal broadcast) drops the list.
         * Never throws: it also runs at app start. False: it failed.
         */
        fun refresh(c: Context): Boolean = guarded { redraw(c, all = false) }

        /**
         * Hands the saved Takes to the queue: those whose minute is over, or [all] (the app is in front, a boot).
         * Then redraws. Nothing saved: nothing happens.
         */
        fun commit(c: Context, all: Boolean) { guarded { if (unlocked(c) && saved(c).isNotEmpty()) redraw(c, all) } }

        /** The exception's class only: a message could carry a name. */
        private fun guarded(block: () -> Unit): Boolean =
            runCatching(block).onFailure { Log.w("TodayWidget", "failed: ${it.javaClass.simpleName}") }.isSuccess

        private fun redraw(c: Context, all: Boolean) {
            if (!unlocked(c)) return
            val ids = ids(c)
            // Always first: arm() below replaces the alarm that would have handed over a Take now due.
            // One clock for both: a minute ending in between would read as "phone full", with no alarm left.
            val at = now()
            hand(c, all || ids.isEmpty(), at)
            if (ids.isEmpty()) return drop(c)
            val f = frame(c, at)
            manager(c)?.updateAppWidget(ids, views(c, f))
            arm(c, f.next)
            Log.i("TodayWidget", "drew ${f.kind} rows=${f.rows.size} next=${f.next}")
        }

        private fun drop(c: Context) {
            if (!unlocked(c)) return
            delete(c, PREFS)
            arm(c, null)
        }

        /** A file that cannot be deleted is emptied instead; that also empties the copy in memory if the write fails. False: still there. */
        private fun delete(c: Context, prefs: String): Boolean =
            (c.deleteSharedPreferences(prefs) || c.getSharedPreferences(prefs, Context.MODE_PRIVATE).edit().clear().commit())
                .also { if (!it) Log.e("TodayWidget", "$prefs is still on the phone") }

        // MARK: Take and Undo

        private fun saved(c: Context): List<JSONObject> = list(c.getSharedPreferences(PRESSES, Context.MODE_PRIVATE).getString(SAVED, null))
        private fun acked(c: Context): List<JSONObject> = list(store(c).getString(ACKED, null))
        private fun list(json: String?) = runCatching { JSONArray(json ?: "[]").let { a -> (0 until a.length()).map(a::getJSONObject) } }.getOrDefault(emptyList())
        private fun strings(o: JSONObject, key: String) = o.optJSONArray(key).let { a -> (0 until (a?.length() ?: 0)).map { a!!.getString(it) } }
        private fun tag(slotUnix: Long) = "s:$slotUnix"

        /** False: not on the disk. With [undoable] the copy in memory is then as it was too (as [Notifications.press]). */
        private fun save(c: Context, presses: List<JSONObject>, undoable: Boolean): Boolean {
            fun prefs() = c.getSharedPreferences(PRESSES, Context.MODE_PRIVATE)
            val old = prefs().getString(SAVED, null)
            // Deleting needs no room: the last press handed over or undone is gone, also on a full phone.
            if (if (presses.isEmpty()) delete(c, PRESSES) else prefs().edit().putString(SAVED, JSONArray(presses).toString()).commit()) return true
            if (undoable) prefs().edit().putString(SAVED, old).commit()
            return false
        }

        /** Before the press is over: a clock set back ends the minute, or it could last for hours. */
        private fun undoable(press: JSONObject, now: Long) = now - press.getLong("atMs") / 1000 in 0 until WidgetList.UNDO_FOR

        /** The Takes the stored list does not know: saved here, queued for the page, or replayed since. */
        private fun takes(c: Context, host: String, now: Long): List<WidgetList.Take> {
            fun of(o: JSONObject, atMs: Long, state: WidgetList.TakeState) = WidgetList.Take(o.getLong("slotUnix"), strings(o, "medIds"), strings(o, "names"), atMs, state)
            return saved(c).filter { it.getString("host") == host }.map {
                of(it, it.getLong("atMs"), if (undoable(it, now)) WidgetList.TakeState.UNDO else WidgetList.TakeState.WAITING)
            } + (Notifications.queued(c, host).filter { Notifications.isTake(it) } + acked(c)).map { of(it, 0, WidgetList.TakeState.STORED) }
        }

        /**
         * Take: the doses the button named that are still open now, never one the person did not see. A tap on a
         * widget Android has not redrawn yet may find Log's time come, or no such row.
         */
        private fun take(c: Context, intent: Intent) {
            if (!unlocked(c)) return
            val host = Notifications.host(c) ?: return refresh(c).let {}
            val slot = intent.getLongExtra(EXTRA_SLOT, 0)
            val row = frame(c).rows.firstOrNull { it.slotUnix == slot && it.button != WidgetList.Button.NONE && it.button != WidgetList.Button.UNDO }
            val asked = intent.getStringArrayExtra(EXTRA_MEDS)?.toSet() ?: emptySet()
            val item = plan(c)?.days?.flatMap { it.items }?.firstOrNull { it.slotUnix == slot }
            val doses = item?.open?.filter { it.medId in asked && row != null && it.medId in row.medIds }
            if (row == null || doses.isNullOrEmpty()) return refresh(c).let {}
            // The vault's host first: with it only in memory, a restart would void the Take as another vault's.
            val stored = row.button == WidgetList.Button.TAKE && Notifications.onDisk(c) && save(c, saved(c) + JSONObject().put("host", host).put("slotUnix", slot)
                .put("medIds", JSONArray(doses.map { it.medId })).put("names", JSONArray(doses.map { it.name })).put("atMs", clock()), undoable = true)
            Log.i("TodayWidget", "take stored=$stored")
            refresh(c)
            // Not stored: nothing counts as taken, the dose stays open and the app opens on it, as Log does.
            if (!stored) guarded { c.startActivity(Notifications.tapIntent(c, host, row.url)) }
        }

        /** Undo, as long as the press is still here. In its first second a tap is the second half of a double tap. */
        private fun undo(c: Context, intent: Intent) {
            if (!unlocked(c)) return
            val slot = intent.getLongExtra(EXTRA_SLOT, 0)
            val at = intent.getLongExtra(EXTRA_AT, 0)
            if (clock() - at in 0 until 1000) return
            val all = saved(c)
            val (undone, left) = all.partition { it.getLong("slotUnix") == slot && it.getLong("atMs") == at }
            // Before the press goes: ended in between, it is silenced once more and the next Undo has it again.
            // Not if one of its doses was taken elsewhere since (settle): its text names that one too.
            undone.forEach { p -> p.optJSONObject(SILENCED)?.takeIf { covers(p, it) }?.let { Notifications.again(c, p.getString("host"), it) } }
            if (left.size < all.size) Log.i("TodayWidget", "undo stored=${save(c, left, undoable = true)}")
            refresh(c)
        }

        /**
         * The one way out: [Notifications.press] with the press's own time, then the live page is told, as
         * [Notifications.Act] does. A press of another vault is void. Not stored (a full phone), or no room in the
         * queue but by dropping another press: it stays for the next time. Ended between the two writes it is handed over twice, and the queue keeps one.
         */
        private fun hand(c: Context, all: Boolean, now: Long = now()) {
            val host = Notifications.host(c)
            val presses = saved(c)
            var queued = false
            val left = presses.filter { p ->
                if (p.getString("host") != host) return@filter false
                if (!all && undoable(p, now)) return@filter true
                val slot = p.getLong("slotUnix")
                val row = JSONObject().put("tag", tag(slot)).put("slotUnix", slot).put("medIds", p.getJSONArray("medIds")).put("actions", JSONArray().put("take"))
                !(roomFor(c, host) && Notifications.press(c, host, "take", row, p.getLong("atMs") / 1000)).also { if (it) queued = true }
            }
            if (left.size == presses.size) return
            save(c, left, undoable = false)
            Log.i("TodayWidget", "handed over ${presses.size - left.size}, left ${left.size}")
            if (queued && host != null) tellPage(host)
        }

        /** The queue takes one more without dropping its oldest. Everything that queues runs on the main thread. */
        private fun roomFor(c: Context, host: String) = Notifications.queued(c, host).size < Notifications.QUEUE_CAP

        /** A newer list has these doses taken or skipped: a saved Take of them is over and is not sent. */
        private fun settle(c: Context, plan: WidgetList.Plan) {
            val done = plan.days.flatMap { it.items }.flatMap { i -> i.doses.filter { it.state != "open" }.map { i.slotUnix to it.medId } }.toSet()
            val presses = saved(c)
            val left = presses.mapNotNull { p ->
                val meds = strings(p, "medIds").zip(strings(p, "names")).filter { (p.getLong("slotUnix") to it.first) !in done }
                if (meds.isEmpty()) null else JSONObject(p.toString()).put("medIds", JSONArray(meds.map { it.first })).put("names", JSONArray(meds.map { it.second }))
            }
            if (left.map { it.toString() } != presses.map { it.toString() }) save(c, left, undoable = false)
        }

        /**
         * The page replayed these Takes: still taken here until its next list, which decides. False: not on the disk,
         * and after a restart the stored list would offer them again; they must stay in the queue.
         */
        internal fun acked(c: Context, host: String, takes: List<JSONObject>): Boolean {
            if (takes.isEmpty()) return true
            var safe = false
            guarded {
                safe = unlocked(c) && (ids(c).isEmpty() || store(c).getString(HOST, null) != host || store(c).edit().putString(ACKED, JSONArray(
                    acked(c) + takes.map { JSONObject().put("slotUnix", it.getLong("slotUnix")).put("medIds", it.getJSONArray("medIds")).put("ackUnix", now()) }
                ).toString()).commit())
            }
            return safe
        }

        private fun covers(press: JSONObject, row: JSONObject) =
            tag(press.getLong("slotUnix")) == row.optString("tag") && strings(press, "medIds").containsAll(strings(row, "medIds"))

        /**
         * A saved Take has every dose of this reminder: it is not to ring. The press keeps it for [undo], since the
         * page's next list no longer has it; when a full phone refuses that, it rings: once too often, not lost after an Undo.
         * Not once the minute is over: a Take that waits for room is taken, and a ring would ask for a second dose.
         * Never opens the store while locked.
         */
        internal fun silences(c: Context, host: String, row: JSONObject): Boolean = runCatching {
            if (!unlocked(c)) return false
            val presses = saved(c)
            val press = presses.firstOrNull { it.getString("host") == host && covers(it, row) } ?: return false
            press.put(SILENCED, row)
            // Noted after the minute too: until Android redraws the widget, its Undo still works.
            save(c, presses, undoable = true) || !undoable(press, now())
        }.getOrDefault(false)

        private fun plan(c: Context) = store(c).getString(LIST, null)
            ?.let { WidgetList.parse(runCatching { JSONObject(it) }.getOrNull()) }

        internal fun frame(c: Context, now: Long = now()): WidgetList.Frame {
            val host = Notifications.host(c)
            return WidgetList.frame(plan(c), store(c).getString(HOST, null), host, now, ZoneId.systemDefault(),
                host?.let { takes(c, it, now) } ?: emptyList(), host != null && Notifications.queued(c, host).size + saved(c).size >= MAX_QUEUED)
        }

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
            val scale = c.resources.configuration.fontScale
            val host = Notifications.host(c)!! // else no rows
            // Waiting: the name and up to two lines of the note, no button.
            val roomy = if (f.rows.first().waiting) 34 + 93 * scale else 90 + 57 * scale
            val sizes = mutableMapOf(
                SizeF(0f, 0f) to small(c, host, f, roomy = false).tappable(),
                SizeF(0f, roomy) to small(c, host, f, roomy = true).tappable(),
                SizeF(MEDIUM_WIDTH, 0f) to medium(c, host, f, 1).tappable(),
                // The same once more: the launcher takes the nearest size, and on a tall one that would be small's.
                SizeF(MEDIUM_WIDTH, roomy) to medium(c, host, f, 1).tappable(),
            )
            for (n in 2..minOf(f.rows.size, MAX_ROWS)) sizes[SizeF(MEDIUM_WIDTH, height(n, scale, f.rows.take(n).count { it.waiting }))] = medium(c, host, f, n).tappable()
            return RemoteViews(sizes)
        }

        /**
         * dp a medium widget needs for [n] rows: 28 padding, the 18sp head, and per row 40sp of text or the
         * 48dp a button takes, plus 8. From the third row on 8 more, so the default 4 x 2 stays at two. Large
         * text needs more height, so it drops to one row before it clips. [waiting] rows may wrap once more.
         */
        internal fun height(n: Int, scale: Float, waiting: Int = 0) = 28 + 18 * scale + n * (maxOf(40 * scale, 48f) + if (n > 2) 16 else 8) +
            waiting * (maxOf(58 * scale, 48f) - maxOf(40 * scale, 48f))

        private fun message(c: Context, f: WidgetList.Frame, sub: String?) = RemoteViews(c.packageName, R.layout.widget_message).apply {
            setTextViewText(R.id.wd_title, f.title)
            setTextViewText(R.id.wd_sub, sub)
            show(R.id.wd_sub, sub != null)
            setTextViewText(R.id.wd_updated, f.updated)
            show(R.id.wd_updated, f.updated != null)
        }

        private fun RemoteViews.show(id: Int, on: Boolean) = setViewVisibility(id, if (on) View.VISIBLE else View.GONE)

        /** [roomy]: high enough for the button under the name. Lower there is none: never Take without the name. */
        private fun small(c: Context, host: String, f: WidgetList.Frame, roomy: Boolean) = RemoteViews(c.packageName, R.layout.widget_small).apply {
            val r = f.rows.first()
            setTextViewText(R.id.wd_updated, f.updated)
            show(R.id.wd_updated, roomy || !r.waiting) // in large text the note needs its line
            // "Missed Mon 23:30" does not fit: the colour and the spoken label keep "Missed" (WD16).
            setTextViewText(R.id.wd_time, if (' ' in r.time && (r.missed || r.take != null)) r.time else "${r.label} ${r.time}")
            setContentDescription(R.id.wd_time, "${r.label} ${r.time}")
            colour(r)
            setTextViewText(R.id.wd_more, if (f.rows.size > 1) "+${f.rows.size - 1}" else "")
            setTextViewText(R.id.wd_name, r.names)
            show(R.id.wd_name, roomy || !r.waiting)
            show(R.id.wd_note, r.waiting)
            setTextViewText(R.id.wd_note, note(c, host).replaceFirstChar(Char::uppercase))
            // The whole small widget is one row and one tap target.
            if (r.waiting) setContentDescription(android.R.id.background, spoken(c, host, r))
            button(c, host, r, first = true, room = roomy)
        }

        private fun medium(c: Context, host: String, f: WidgetList.Frame, n: Int) = RemoteViews(c.packageName, R.layout.widget_medium).apply {
            setTextViewText(R.id.wd_title, f.title + if (f.rows.size > n) " · ${f.rows.size - n} more" else "")
            setTextViewText(R.id.wd_updated, f.updated)
            removeAllViews(R.id.wd_rows)
            val first = f.rows.firstOrNull { it.button == WidgetList.Button.TAKE }
            for (r in f.rows.take(n)) addView(R.id.wd_rows, RemoteViews(c.packageName, R.layout.widget_row).apply {
                setTextViewText(R.id.wd_name, r.names)
                setTextViewText(R.id.wd_time, "${r.label} ${r.time}" + if (r.meds > 1 && r.take == null) " · ${r.meds} meds" else "")
                colour(r)
                show(R.id.wd_note, r.waiting)
                setTextViewText(R.id.wd_note, "· ${note(c, host)}")
                if (r.waiting) setContentDescription(R.id.wd_row, spoken(c, host, r))
                button(c, host, r, r === first, room = true)
            })
        }

        private fun RemoteViews.colour(r: WidgetList.Row) =
            setColor(R.id.wd_time, "setTextColor", if (r.missed) R.color.wd_danger else if (r.take != null) R.color.wd_ok else R.color.wd_fg_2)

        /** Why a Take waits: a full phone, or a full queue, which the app empties. */
        internal fun note(c: Context, host: String) = if (roomFor(c, host)) "phone full, not saved yet" else "open the app to save it"
        private fun spoken(c: Context, host: String, r: WidgetList.Row) = "${r.names}, taken at ${r.time}. " +
            if (roomFor(c, host)) "Your phone is full, so this isn't saved yet. Opens the app." else "Open the app to save it."

        /** Only the [first] Take is sun. */
        private fun RemoteViews.button(c: Context, host: String, r: WidgetList.Row, first: Boolean, room: Boolean) {
            show(R.id.wd_btn, room && r.button != WidgetList.Button.NONE)
            val (word, tap) = when (r.button) {
                WidgetList.Button.NONE -> return
                WidgetList.Button.TAKE -> "Take" to PendingIntent.getBroadcast(c, 0, takeIntent(c, r), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
                WidgetList.Button.UNDO -> "Undo" to PendingIntent.getBroadcast(c, 0, undoIntent(c, r), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
                WidgetList.Button.LOG -> "Log" to Notifications.tap(c, host, r.url)
            }
            val sun = first && r.button == WidgetList.Button.TAKE
            setTextViewText(R.id.wd_btn, if (r.button == WidgetList.Button.TAKE && r.meds > 1) "$word ${r.meds}" else word)
            setContentDescription(R.id.wd_btn, "$word ${r.names}")
            setInt(R.id.wd_btn, "setBackgroundResource", if (sun) R.drawable.widget_btn_sun else R.drawable.widget_btn)
            setColor(R.id.wd_btn, "setTextColor", if (sun) R.color.wg_on_sun else R.color.wd_fg_1)
            setOnClickPendingIntent(R.id.wd_btn, tap)
        }

        /** The data URI is the intent's identity: one per slot and action (Undo: per press), never another row's extras. */
        private fun intent(c: Context, action: String, r: WidgetList.Row) =
            Intent(action, Uri.fromParts("wgwidget", "${r.slotUnix}", "${r.take?.atMs ?: 0}"), c, TodayWidget::class.java).putExtra(EXTRA_SLOT, r.slotUnix)
        internal fun takeIntent(c: Context, r: WidgetList.Row): Intent = intent(c, ACTION_TAKE, r).putExtra(EXTRA_MEDS, r.medIds.toTypedArray())
        internal fun undoIntent(c: Context, r: WidgetList.Row): Intent = intent(c, ACTION_UNDO, r).putExtra(EXTRA_AT, r.take!!.atMs)

        /** Today through the reminder-tap path (another vault's tap is ignored there); no vault yet: the launcher entry. */
        private fun tap(c: Context): PendingIntent = Notifications.host(c)?.let { Notifications.tap(c, it, ReminderPath.FALLBACK) }
            ?: PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}
