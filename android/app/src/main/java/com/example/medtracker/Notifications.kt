package com.example.medtracker

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.os.UserManager
import android.provider.Settings
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * Local notifications from the web app's reminder horizon (bd med-nt9p.7),
 * twin of ios/App/Notifications.swift. WebView has no Web Push, so the page
 * hands its computed reminders to window.LocalNotifications
 * (web/static/js/native/local-notifications.js), which reaches the
 * `notifications.*` ops here through the wgNative bridge. Scheduling is
 * replace-all: every app open and every reminder-affecting edit sends the
 * full, already-capped list (the page appends the "Open the app…" notice).
 *
 * The rows persist in app-private, device-protected storage ([store]),
 * plaintext like iOS's pending requests. One exact alarm (AlarmManager.setExactAndAllowWhileIdle) is armed
 * at a time, for the next row: when it fires, [Fire] posts every row now due
 * and arms the next. Doze rate-limits allow-while-idle alarms per app, so one
 * alarm per instant (several meds at 08:00 are one wake) and a late wake still
 * posts all it missed. Alarms are dropped on reboot, app update and a revoked
 * grant — [Rearm] arms again from the stored rows. An app update also empties
 * the shade: [restore] puts the open reminders back (bd med-7o4h).
 */
class Notifications(private val activity: Activity, private val diag: (String) -> Unit = {}, private val inFront: () -> Boolean = { false }, private val host: () -> String?) {
    private val waiting = mutableListOf<(String) -> Unit>()
    private var stage = 0
    private val back = ReturnGate()
    /** openSettings: the first step opens the settings screen even with notifications allowed. */
    private var settings = false

    /** The bridge already checked the caller is the account's own page. */
    fun handle(op: String, args: JSONObject?, reply: (Any?, String?) -> Unit) {
        when (op) {
            "notifications.permission" -> reply(permission(activity), null)
            "notifications.requestPermission" -> {
                waiting += { reply(it, null) }
                if (waiting.size == 1) { stage = 0; step() }
            }
            // The denied note's "Open Android Settings" (bd med-ckm5.16): the app's notification
            // settings, never the runtime prompt, then Alarms & reminders when that is missing too —
            // permission() needs both. Replies permission() once the user is back.
            "notifications.openSettings" -> {
                waiting += { reply(it, null) }
                if (waiting.size == 1) { stage = 0; settings = true; step() }
            }
            "notifications.schedule" -> {
                val h = host() ?: return reply(0, null)
                TodayWidget.commit(activity, all = inFront())
                reply(schedule(activity, h, args?.optJSONArray("items") ?: JSONArray(), args?.optJSONArray("openTags")), null)
            }
            "notifications.test" -> {
                val h = host() ?: return reply(null, "stale")
                if (!notifying(activity)) return reply(null, "Notifications are off for Med Tracker.")
                post(activity, h, null, TEST_ID, JSONObject().put("body", "Test notification").put("section", "today"))
                reply(true, null)
            }
            // The page's "Your phone may stop reminders" hint (bd med-nt9p.78); read again on every return to the page.
            "notifications.restriction" -> reply(JSONObject().put("restricted", restricted(activity))
                .put("canOpenSettings", batteryScreens(activity).any { it.resolveActivity(activity.packageManager) != null }), null)
            // Replies once launched, not on return; false when no screen opened.
            "notifications.openRestriction" -> reply(batteryScreens(activity).any { runCatching { activity.startActivity(it) }.isSuccess }, null)
            // The native action queue (bridge contract v1, epic med-inf4): listed in shell.ops, which is the
            // page's gate for repeats. [Act] (the Take / Snooze buttons, med-inf4.6) fills it.
            // A widget Take still in its Undo minute goes first: an app in front must not show that dose open (bd med-3p2h.3).
            "notifications.actions" -> TodayWidget.commit(activity, all = inFront()).also { reply(host()?.let { actions(activity, it) } ?: JSONArray(), null) }
            "notifications.ackActions" -> {
                host()?.let { ack(activity, it, args?.optJSONArray("ids")) }
                reply(true, null)
            }
            else -> reply(null, "unsupported: $op")
        }
    }

    /**
     * Enable walks both system grants: the notification permission (the
     * runtime prompt, or the app's / the Reminders channel's notification
     * settings once refused), then Alarms & reminders — off by default on
     * Android 14. The reply waits for the user to come back from each screen.
     */
    private fun step() {
        val enabled = notifying(activity)
        // Android 12 has no POST_NOTIFICATIONS (API 33): nothing to prompt for, only the settings switch.
        val granted = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) manager(activity).areNotificationsEnabled()
            else activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        val exact = alarms(activity).canScheduleExactAlarms()
        fun exit(result: String) = diag("shell notifications step stage=$stage granted=$granted enabled=$enabled canScheduleExactAlarms=$exact result=$result")
        val forced = settings
        settings = false
        // Forced with notifications on: their settings only when the alarms page has nothing to fix.
        if ((!enabled || forced && exact) && stage < 1) {
            stage = 1
            val prefs = store(activity)
            val pkg = activity.packageName
            // Below 33 the settings round trip is the ask: back with them still off reads 'denied', as on 14+.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU && !forced) prefs.edit().putBoolean(ASKED, true).apply()
            when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !forced && !granted && (!prefs.getBoolean(ASKED, false) ||
                    activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) -> {
                    prefs.edit().putBoolean(ASKED, true).apply()
                    exit("runtime-prompt")
                    activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), PERMISSION_REQUEST)
                }
                // Allowed for the app, but the Reminders channel was switched off.
                !enabled && manager(activity).areNotificationsEnabled() -> {
                    exit("channel-settings")
                    open(Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, pkg).putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL))
                }
                else -> {
                    exit("app-settings")
                    open(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg))
                }
            }
            return
        }
        if (enabled && !exact && stage < 2) {
            stage = 2
            exit("exact-alarm-settings")
            open(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${activity.packageName}")))
            return
        }
        val result = permission(activity)
        exit(result)
        val replies = waiting.toList()
        waiting.clear()
        replies.forEach { it(result) }
    }

    private fun open(intent: Intent) {
        if (runCatching { activity.startActivity(intent) }.isSuccess) back.opened() else step()
    }

    /** MainActivity.onRequestPermissionsResult: true when it was this one's. */
    fun onRequestPermissionsResult(requestCode: Int, grantResults: IntArray): Boolean {
        if (requestCode != PERMISSION_REQUEST) return false
        if (waiting.isNotEmpty()) {
            // Android can refuse without a prompt (no rationale / don't ask again). Keep Enable
            // pending through the settings round trip, where the user can actually allow it.
            // Only API 33+ ever asks (step()).
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                grantResults.firstOrNull() != PackageManager.PERMISSION_GRANTED &&
                !activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
                stage = 0
                settings = true
            }
            step()
        }
        return true
    }

    /** MainActivity.onPause: a settings screen this opened may be covering the app now. */
    fun onPause() = back.paused()

    /**
     * MainActivity.onResume: the user came back from a settings screen. Not the resume right after
     * the permission dialog, which may already have opened Alarms & reminders (bd med-nt9p.56).
     */
    fun onResume() {
        if (back.resumed() && waiting.isNotEmpty()) step()
    }

    /** The alarm: posts the rows now due, then arms the next. Not exported — only our alarm reaches it. */
    class Fire : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val s = store(context)
            val h = s.getString(HOST, null) ?: return
            val now = System.currentTimeMillis() / 1000
            val posted = mark(context, now)
            val rows = rows(context)
            val up = SystemClock.elapsedRealtime() / 1000
            val known = heard(context)
            // Due (the alarm may wake a little early), not posted yet, not stale after a long power-off.
            // Early: at its time [QUIET] is over, these seconds before it is not. It waits for its time, so the mark stays
            // before it; a row of the same time that rings now is in [HEARD].
            val (early, due) = toRing(context, objects(rows), now).filter { it.optLong("fireAtUnix") in now - STALE..now + SLACK }
                .partition { quiet(known, it, up) }
            val last = minOf(maxOf(posted, due.maxOfOrNull { it.optLong("fireAtUnix") } ?: 0L), (early.minOfOrNull { it.optLong("fireAtUnix") } ?: Long.MAX_VALUE) - 1)
            // A row without a tag gets its own id, so none replaces another still in the shade; a tagged
            // row posts under its tag, so a repeat replaces its predecessor (and alerts again).
            var id = s.getInt(NEXT_ID, 1)
            // Taken on the widget a moment ago: no ring, unless an Undo asks for it ([again]).
            val (silenced, shown) = latestPerTag(due).partition { TodayWidget.silences(context, h, it) }
            for (row in shown) {
                val tag = row.optString("tag").ifEmpty { null }
                post(context, h, tag, if (tag != null) 0 else id, row)
                if (tag == null) id = id % 1_000_000 + 1
            }
            Log.i("Notifications", "fire posted ${shown.size} of ${due.size} due through=$last of ${rows.length()} rows")
            val fresh = shown.filter { it.has("tag") }
            val still = inShade(s).filter { old -> fresh.none { it.getString("tag") == old.optString("tag") } }
            // Not what the widget silenced: it made no sound. Its Undo did, for the dose's own row.
            val rang = due.filter { d -> silenced.none { it.optString("tag") == d.optString("tag") } }
            val heard = known.filter { up - it.optLong(UP) <= QUIET + STALE } + rang.map {
                JSONObject().put("fireAtUnix", ownTime(it)).put("tag", it.optString("tag")).put("medIds", it.optJSONArray("medIds"))
                    .put(UP, up).put(BOOT_NO, boot(context))
            }
            save(context, s.edit().putLong(POSTED, last).putInt(NEXT_ID, id).putString(SHOWN, JSONArray(still + fresh).toString())
                .putString(HEARD, JSONArray(heard).toString())
                // An Undo's ring is over: with the clock set back it would come again beside the dose's own row.
                .putString(ROWS, JSONArray(objects(rows).filterNot { it.has(AGAIN) && it in due }).toString()))
            arm(context)
        }
    }

    /**
     * Boot, app update and the exact-alarm grant clear or allow alarms, and a clock set back moves [mark]: arm again
     * from the stored rows.
     * Direct-boot aware: LOCKED_BOOT_COMPLETED arms before the first unlock; BOOT_COMPLETED after it
     * re-arms the same alarm (a no-op). A tap on a reminder posted while locked asks for the unlock
     * first — MainActivity (WebView, vault) is not direct-boot aware.
     */
    class Rearm : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_LOCKED_BOOT_COMPLETED, Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIME_CHANGED,
                AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> arm(context)
            }
            // The boot took the alarm of a Take in its Undo minute with it.
            if (intent.action == Intent.ACTION_BOOT_COMPLETED) TodayWidget.commit(context, all = true)
        }
    }

    /**
     * A Take / Snooze 30 min / Skip press (med-inf4.6, med-inf4.19). Not exported: only our own immutable
     * PendingIntents reach it. The press is complete here — queued for the page, the tag's notification
     * gone, the rows edited and re-armed, or, when it cannot be stored, nothing changed ([press]); never the vault, the WebView, an activity (Android 12+ forbids
     * trampolines) or the network. Direct-boot aware: Snooze and Skip work before the first unlock;
     * Take asks for the unlock first (setAuthenticationRequired). A reminder swiped away also comes here,
     * only to be forgotten ([prune]).
     */
    class Act : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == ACTION_SWIPED) return prune(context, intent.data?.schemeSpecificPart)
            val host = intent.getStringExtra(EXTRA_HOST) ?: return
            val action = intent.getStringExtra(EXTRA_ACTION) ?: return
            val row = runCatching { JSONObject(intent.getStringExtra(EXTRA_ROW) ?: "") }.getOrNull() ?: return
            val queued = press(context, host, action, row, System.currentTimeMillis() / 1000)
            // The action name only: no tag, med ids or text.
            Log.i("Notifications", "button $action queued=$queued")
            if (queued) Push.live?.get()?.notificationAction(host)
            if (queued && action == "take") TodayWidget.refresh(context)
        }
    }

    companion object {
        /** No 64 cap like iOS; a sane ceiling anyway (the page sends at most 64). */
        const val CAP = 200
        private const val ACTION_TAP = "com.example.medtracker.OPEN_REMINDER"
        private const val ACTION_SWIPED = "com.example.medtracker.REMINDER_SWIPED"
        /** Also native push's fallback notification (Push.kt) and FCM's default channel (manifest). */
        const val CHANNEL = "reminders"
        private const val PERMISSION_REQUEST = 7001
        /** Outside the reminders' ids (1..1_000_000). */
        private const val TEST_ID = 0
        private const val NEXT_ID = "nextId"
        private const val HOST = "host"
        private const val ROWS = "rows"
        private const val ASKED = "askedPermission"
        /** The last posted row's fireAtUnix: a re-armed alarm never posts a row twice. Read through [mark]. */
        private const val POSTED = "postedThrough"
        /** The rows that rang lately (tag, time, medicines) with [UP], for [toRing]: once the clock is set back, [POSTED] no longer covers them. */
        private const val HEARD = "heard"
        /** When a row of [HEARD] rang, in seconds since the boot: a clock nobody sets. */
        private const val UP = "up"
        /** The boot [UP] counts from: a row of [HEARD] says nothing after a restart. */
        private const val BOOT_NO = "boot"
        /** With the clock set back, a dose does not ring again this soon after it rang (bd med-wxc5). */
        private const val QUIET = 1800L
        /**
         * The tagged rows now in the shade, for [restore]: [ROWS] loses a row that has rung with the page's next list.
         * Rows without a tag are not kept: nothing tells when they are done.
         */
        private const val SHOWN = "shown"
        /** The package's lastUpdateTime [restore] has dealt with; none = the version before had no [SHOWN]. */
        private const val RESTORED = "restoredFor"
        /** How far back [restore] goes by [ROWS] without [SHOWN]: as long as the page keeps a dose's reminder open (web/domain/reminders.js). */
        private const val WEEK = 7 * 86_400L
        private const val SLACK = 5L
        /** Rows missed by more than this (the phone was off) are dropped, not posted late. */
        private const val STALE = 3600L
        /**
         * How far back [schedule] trusts [POSTED] when it says a due row has not rung: a full phone may have
         * refused the mark, and the row then rings again at each start within this time. Slow starts fit in.
         */
        private const val CARRY = 300L
        /** On a row [again] put back: the time of the dose's own row (1.1 stored only `true`). */
        private const val AGAIN = "again"
        private fun ownTime(row: JSONObject) = row.optLong(AGAIN, row.optLong("fireAtUnix"))
        /** A row this close says the same as the one [again] puts back. */
        private const val SOON = 60L
        /** [armAfterRestart]'s look back. */
        private const val LOST = 60L
        /** Until then after a boot nothing may have armed the rows that came due meanwhile. */
        private const val BOOT = 120L

        private const val PREFS = "reminders"
        /**
         * The native action queue, one key per vault host ("actions@<host>") in [store] beside the rows:
         * a Snooze must queue before the first unlock. Only what the shade showed: the dose slot, its
         * med ids, the press time and, for a Snooze, the row it brings back.
         */
        private const val QUEUE = "actions@"
        /** Queue bound: the oldest press goes first. */
        const val QUEUE_CAP = 50
        /** Snooze 30 min. */
        const val SNOOZE = 1800L
        /** What notifications.actions answers per press (bridge contract v1). */
        private val FIELDS = listOf("id", "action", "tag", "slotUnix", "medIds", "atUnix")
        /** A queued press's id (bridge contract v1): shell-minted, 1-64 of [A-Za-z0-9_-] (a UUID here). */
        private val ID = Regex("[A-Za-z0-9_-]{1,64}")
        /** A BP / weight reminder (MEASURE_TAG_RE in web/cloud/js/reminders.js). */
        private val MEASURE_TAG = Regex("(bp|wt):[0-9]{1,12}")
        private const val EXTRA_HOST = "host"
        private const val EXTRA_ACTION = "action"
        private const val EXTRA_ROW = "row"
        /** A reminder tag (bridge contract v1): 1-64 of [A-Za-z0-9:_-] with at least one ':', which a push kind (Push.kt) never has, so a tag never takes a push's (kind, 0) slot. */
        private val TAG = Regex("(?=[^:]*:)[A-Za-z0-9:_-]{1,64}")
        /** Button order and fixed, name-free labels (lock screen at Detailed too). */
        private val BUTTONS = linkedMapOf("take" to "Take", "snooze" to "Snooze 30 min", "skip" to "Skip")
        private var migrated = false

        /**
         * Device-protected storage (bd med-nt9p.57): [Rearm] runs at LOCKED_BOOT_COMPLETED and
         * [Fire] posts while the phone is still locked after a reboot, before credential-encrypted
         * storage opens. Only this file lives there — the schedule the shade shows anyway; never
         * vault data, keys or other prefs. Once per process after the first unlock, an install from
         * before moves its credential-encrypted file over (deleting it there); with nothing left to
         * move that is a no-op, and a failed move retries on the next call.
         */
        private fun store(c: Context): SharedPreferences {
            val de = c.createDeviceProtectedStorageContext()
            if (!migrated && c.getSystemService(UserManager::class.java).isUserUnlocked) {
                migrated = de.moveSharedPreferencesFrom(c, PREFS)
            }
            return de.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        }

        /**
         * Every write of [store] whose loss would ring for a dose already taken, or for a vault that was left, goes
         * through here: it reaches a full phone's disk too ([FullDisk]). Not a press: its person can press again ([press]).
         */
        private fun save(c: Context, e: SharedPreferences.Editor): Boolean = FullDisk.save(c, store(c), e)

        /**
         * [POSTED] for a clock at [now]. Ahead of the clock (beyond [Fire]'s early wake), the clock was set back: rows up
         * to it are to come again, so it is lowered (bd med-wxc5). By [SLACK] more than to now, for a row that came due
         * before Android told us; what has rung is in [HEARD].
         */
        private fun mark(c: Context, now: Long): Long {
            val s = store(c)
            val posted = s.getLong(POSTED, 0)
            if (posted <= now + SLACK) return posted
            save(c, s.edit().putLong(POSTED, now - SLACK))
            Log.i("Notifications", "clock set back: mark $posted lowered now=$now")
            return now - SLACK
        }

        /**
         * Those of [rows] still to ring: after the [mark], and not one whose medicines all rang at the same tag and time
         * less than [QUIET] before the clock, set back, reaches that time again.
         */
        private fun toRing(c: Context, rows: List<JSONObject>, now: Long): List<JSONObject> {
            val posted = mark(c, now)
            val up = SystemClock.elapsedRealtime() / 1000
            val heard = heard(c)
            return rows.filter { row ->
                val at = row.optLong("fireAtUnix")
                at > posted && !quiet(heard, row, up + at - now)
            }
        }

        /** Ringing [row] at the uptime [up] would be less than [QUIET] after all its medicines rang at the same tag and time. */
        private fun quiet(heard: List<JSONObject>, row: JSONObject, up: Long) = heard.any {
            it.optLong("fireAtUnix") == row.optLong("fireAtUnix") && it.optString("tag") == row.optString("tag") && up - it.optLong(UP) < QUIET &&
                strings(it.optJSONArray("medIds")).containsAll(strings(row.optJSONArray("medIds")))
        }

        private fun boot(c: Context) = Settings.Global.getInt(c.contentResolver, Settings.Global.BOOT_COUNT, 0)
        /** Of this boot; a phone without the counter (0) has none: rather twice than never. */
        private fun heard(c: Context) = objects(runCatching { JSONArray(store(c).getString(HEARD, "[]")) }.getOrNull())
            .filter { it.optInt(BOOT_NO) > 0 && it.optInt(BOOT_NO) == boot(c) }

        private fun manager(c: Context) = c.getSystemService(NotificationManager::class.java)
        private fun alarms(c: Context) = c.getSystemService(AlarmManager::class.java)
        private fun rows(c: Context) = runCatching { JSONArray(store(c).getString(ROWS, "[]")) }.getOrDefault(JSONArray())

        /** 'granted' needs both grants; until then 'default', or 'denied' once notifications were refused. */
        fun permission(c: Context): String = when {
            !notifying(c) -> if (store(c).getBoolean(ASKED, false) || manager(c).areNotificationsEnabled()) "denied" else "default"
            !alarms(c).canScheduleExactAlarms() -> "default"
            else -> "granted"
        }

        /**
         * The app's battery use is set to "Restricted" (bd med-nt9p.78): Android then holds our alarm,
         * exact or not, until the user lifts it (measured, docs/android.md). Not
         * isIgnoringBatteryOptimizations: false for nearly every app, and our alarms fire regardless.
         * Not the RESTRICTED standby bucket: it delays only without the exact-alarm grant, which
         * [permission] already reports, and opening the app lifts it, so the page could never read it.
         */
        internal fun restricted(c: Context): Boolean = c.getSystemService(ActivityManager::class.java).isBackgroundRestricted

        /**
         * Where the user lifts it, best first: the app's battery page (an AOSP Settings action the SDK
         * does not name), then the app's details page, one tap away from it. Both are in the manifest's queries.
         */
        private fun batteryScreens(c: Context) = listOf("android.settings.VIEW_ADVANCED_POWER_USAGE_DETAIL", Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
            .map { Intent(it, Uri.fromParts("package", c.packageName, null)) }

        /** Notifications allowed for the app and its Reminders channel not switched off. */
        private fun notifying(c: Context): Boolean {
            val nm = manager(c)
            channel(nm)
            return nm.areNotificationsEnabled() &&
                nm.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
        }

        /** Idempotent: an existing channel keeps the user's changes. */
        private fun channel(nm: NotificationManager) =
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH))
        fun channel(c: Context) = channel(manager(c))

        /**
         * Replaces every pending reminder; returns how many are now scheduled. With openTags (a page
         * that saw notifications.actions in shell.ops) a posted reminder whose tag is in neither the
         * new rows nor openTags is done and leaves the shade; an old page sends none and cancels nothing.
         */
        fun schedule(c: Context, host: String, items: JSONArray, openTags: JSONArray? = null): Int {
            val now = System.currentTimeMillis() / 1000
            val keep = JSONArray()
            for (i in 0 until items.length()) {
                if (keep.length() >= CAP) break
                row(items.optJSONObject(i) ?: continue, now)?.let { keep.put(it) }
            }
            val s = store(c)
            // Android fires an alarm set again some 5 s later at the earliest: a list that comes in between must
            // not drop a dose that is due, has not rung and is still open (bd med-9chj). The page may have built
            // it before the dose was due: its tag is then among the items, not in openTags.
            // Beyond [CAP] these are at most the rows of the last [CARRY] seconds: storage only, there is one alarm.
            val carried = if (openTags == null || s.getString(HOST, null) != host) emptyList() else {
                val live = tags(openTags) + objects(items).mapNotNull { tag(it.opt("tag")) }
                val from = now - CARRY
                val new = toRing(c, objects(keep), now)
                toRing(c, objects(rows(c)), now).filter {
                    val again = it.has(AGAIN) // may be due a few seconds ahead
                    it.optLong("fireAtUnix") in from..(if (again) now + SLACK + 1 else now) && it.optString("tag") in live && !(again && soon(new, it, from, now))
                }
            }
            carried.forEach { keep.put(it) }
            // Counts only: tells a page's list from the other callers of [arm].
            Log.i("Notifications", "schedule items=${items.length()} openTags=${openTags?.length() ?: "none"} carried=${carried.size}")
            // Every press the page has not acked yet edits the new list too, or a schedule built before
            // the press would bring the taken / snoozed rows back. A snooze adds its row only for a
            // tag the page still has (read before the edits): a dose logged since must not ring again.
            val open = openTags?.let { tags(it) + rowTags(keep) }
            val rows = queued(s, host).fold(keep) { list, a -> edit(list, a, open) }
            val before = s.getString(HOST, null)
            save(c, s.edit().putString(HOST, host).putString(ROWS, rows.toString()))
            // Signed in: the widget asks to open the app, until its first list comes (kit WD9, WD10).
            if (before != host) TodayWidget.refresh(c)
            if (openTags != null) {
                // A list built before a dose's time that arrives after its ring names it only as a past item (bd med-yrpo).
                val past = objects(items).filter { it.optLong("fireAtUnix") <= now }.mapNotNull { tag(it.opt("tag")) }
                val live = tags(openTags) + rowTags(rows) + past
                val nm = manager(c)
                stale(nm.activeNotifications.map { it.tag }, live).forEach { nm.cancel(it, 0); prune(c, it) }
            }
            prune(c)
            return arm(c)
        }

        /**
         * A page item as a stored row; null when it cannot fire. The repeat fields (bridge contract v1)
         * ride only on a valid tag: a bad tag keeps the row plain, a bad slotUnix / medIds / actions is
         * dropped alone. Rejected values are never logged.
         */
        internal fun row(item: JSONObject, now: Long): JSONObject? {
            val at = item.optLong("fireAtUnix")
            val body = item.optString("body").takeIf { it.isNotEmpty() } ?: return null
            if (at <= now) return null
            val row = JSONObject().put("fireAtUnix", at).put("title", item.optString("title")).put("body", body)
                .put("section", item.optString("section", "today")).put("url", item.optString("url"))
            row.put("tag", tag(item.opt("tag")) ?: return row)
            when (val slot = item.opt("slotUnix")) { is Int, is Long -> row.put("slotUnix", (slot as Number).toLong()) }
            (item.opt("medIds") as? JSONArray)?.let { a ->
                val ids = (0 until a.length()).map { a.opt(it) }
                if (ids.all { it is String && it.length in 1..64 }) row.put("medIds", JSONArray(ids))
            }
            (item.opt("actions") as? JSONArray)?.let { a ->
                val acts = (0 until a.length()).mapNotNull { a.opt(it) as? String }.filter { it in BUTTONS.keys }.distinct()
                if (acts.isNotEmpty()) row.put("actions", JSONArray(acts))
            }
            return row
        }

        private fun tag(v: Any?): String? = (v as? String)?.takeIf { TAG.matches(it) }

        /** The valid tags of a page's openTags. */
        internal fun tags(a: JSONArray?): Set<String> = (0 until (a?.length() ?: 0)).mapNotNull { tag(a?.opt(it)) }.toSet()

        /** Several due rows of one tag (after Doze or a reboot): only the latest posts. Rows without a tag all do. */
        internal fun latestPerTag(due: List<JSONObject>): List<JSONObject> {
            val latest = due.filter { it.has("tag") }.groupBy { it.getString("tag") }.values
                .map { rows -> rows.maxBy { it.optLong("fireAtUnix") } }.toSet()
            return due.filter { !it.has("tag") || it in latest }
        }

        /**
         * The posted tags to cancel: reminder tags (with ':') outside the live set (new rows ∪ openTags).
         * Untagged notifications (old rows, the test) and push kinds (Push.kt, tag = kind) are left alone.
         */
        internal fun stale(posted: List<String?>, live: Set<String>): Set<String> =
            posted.filterNotNull().filter { ':' in it && it !in live }.toSet()

        private fun objects(a: JSONArray?) = (0 until (a?.length() ?: 0)).mapNotNull { a?.optJSONObject(it) }
        private fun rowTags(rows: JSONArray) = objects(rows).mapNotNull { it.optString("tag").ifEmpty { null } }
        private fun strings(a: JSONArray?) = (0 until (a?.length() ?: 0)).mapNotNull { a?.opt(it) as? String }

        internal fun queued(c: Context, host: String) = queued(store(c), host)

        /**
         * A Take the page accepts: exactly the rules of `refuseReason` in web/cloud/js/notification-actions.js, and
         * the one check wherever the widget counts, covers or acknowledges a queued Take. One the page refuses is
         * acknowledged without being logged. Both sides read web/cloud/js/tests/fixtures/queued-takes.json; change them together.
         */
        internal fun isTake(a: JSONObject): Boolean {
            fun unix(key: String) = (a.opt(key) as? Number)?.toDouble()?.let { it > 0 && it % 1.0 == 0.0 } == true
            val meds = a.opt("medIds") as? JSONArray ?: return false
            return a.opt("action") == "take" && (a.opt("id") as? String)?.let(ID::matches) == true &&
                (a.opt("tag") as? String)?.let(MEASURE_TAG::matches) != true && unix("slotUnix") && unix("atUnix") &&
                meds.length() in 1..50 && (0 until meds.length()).all { (meds.opt(it) as? String)?.length in 1..64 }
        }

        /** Writes what a full phone refused earlier; false: still not on the disk. */
        internal fun onDisk(c: Context): Boolean = store(c).edit().commit()

        /** The vault's stored presses, oldest first, with their edit fields (tag, row). */
        private fun queued(s: SharedPreferences, host: String): List<JSONObject> =
            objects(runCatching { JSONArray(s.getString(QUEUE + host, "[]")) }.getOrNull())

        /**
         * notifications.actions: the open vault's queued button presses, oldest first, contract fields only.
         * Only objects with a shell-minted id (1-64 of [A-Za-z0-9_-]): ackActions removes by id, so any
         * other stored entry (or an unparsable queue) would stay forever — it is removed here, logged by count only.
         */
        fun actions(c: Context, host: String): JSONArray {
            val s = store(c)
            val raw = runCatching { JSONArray(s.getString(QUEUE + host, "[]")) }.getOrNull()
            val good = objects(raw).filter { (it.opt("id") as? String)?.let(ID::matches) == true }
            if (raw == null || good.size != raw.length()) {
                s.edit().putString(QUEUE + host, JSONArray(good).toString()).commit()
                Log.w("Notifications", "dropped ${(raw?.length() ?: 1) - good.size} malformed queued action(s)")
            }
            return JSONArray(good.map { a -> JSONObject().apply { FIELDS.forEach { put(it, a.opt(it)) } } })
        }

        /** notifications.ackActions: the page replayed these ids; drop them, and with them their edits. */
        fun ack(c: Context, host: String, ids: JSONArray?) {
            val drop = strings(ids).toSet()
            if (drop.isEmpty()) return
            val s = store(c)
            val all = queued(s, host)
            val takes = all.filter { it.optString("id") in drop && isTake(it) }
            // Not covered on the widget's disk: these stay, and the page's next replay of them writes nothing.
            val stay = if (TodayWidget.acked(c, host, takes)) emptyList() else takes
            save(c, s.edit().putString(QUEUE + host, JSONArray(all.filter { it.optString("id") !in drop || it in stay }).toString()))
            TodayWidget.commit(c, all = false) // a Take that found the queue full
        }

        /**
         * The buttons a posted row gets: what its actions ask for, on a row naming its slot (tag, slotUnix);
         * Take also needs the dose's medIds. The shell never reads the tag's meaning (bp: / wt:).
         */
        internal fun buttons(row: JSONObject): List<String> {
            if (tag(row.opt("tag")) == null || row.optLong("slotUnix") <= 0) return emptyList()
            val asked = strings(row.optJSONArray("actions"))
            val meds = strings(row.optJSONArray("medIds")).isNotEmpty()
            return BUTTONS.keys.filter { it in asked && (it != "take" || meds) }
        }

        /**
         * The one edit a press makes to a row list, shared by [press] and [schedule] (an incoming list
         * gets every un-acked press again). Only rows of the press's tag change. take: drop those whose
         * medIds all lie within the press's. skip: drop them all. snooze: drop those before atUnix +
         * [SNOOZE] and add the pressed row once at that time — only if its tag is in [live] (null: always,
         * a press or a page without openTags). Applying it again to its own result changes nothing.
         */
        internal fun edit(rows: JSONArray, a: JSONObject, live: Set<String>? = null): JSONArray {
            val tag = a.optString("tag")
            val back = a.optLong("atUnix") + SNOOZE
            val meds = strings(a.optJSONArray("medIds")).toSet()
            val action = a.optString("action")
            val snooze = action == "snooze"
            val out = JSONArray(objects(rows).filterNot { r ->
                r.optString("tag") == tag && when (action) {
                    "snooze" -> r.optLong("fireAtUnix") < back
                    "skip" -> true
                    else -> meds.containsAll(strings(r.optJSONArray("medIds")))
                }
            })
            val copy = a.optJSONObject("row")
            if (snooze && copy != null && (live == null || tag in live) && objects(out).none { it.optString("tag") == tag && it.optLong("fireAtUnix") == back }) {
                out.put(JSONObject(copy.toString()).put("fireAtUnix", back).apply { remove(AGAIN) }) // a row of its own time, not an Undo's
            }
            return out
        }

        /**
         * Appends a press; it replaces the same tag's un-acked press of the same action only when it names all of
         * that one's meds (a widget Take may name others of the slot); at most [QUEUE_CAP].
         */
        internal fun enqueue(queue: List<JSONObject>, a: JSONObject): List<JSONObject> {
            val meds = strings(a.optJSONArray("medIds")).toSet()
            return (queue.filterNot {
                it.optString("tag") == a.optString("tag") && it.optString("action") == a.optString("action") && meds.containsAll(strings(it.optJSONArray("medIds")))
            } + a).takeLast(QUEUE_CAP)
        }

        /**
         * A button press ([Act]): queue it for the vault the row came from, take the tag's notification
         * out of the shade, edit the rows and re-arm. False (nothing done) for another vault's row
         * (switched since it posted), an action the row has no button for, or a press that did not reach the
         * disk (a full phone, bd med-5zu8): the reminder and the alarm then stay as they were, so the person
         * can press again. medIds is [] on a measure row.
         */
        internal fun press(c: Context, host: String, action: String, row: JSONObject, now: Long): Boolean {
            val s = store(c)
            if (s.getString(HOST, null) != host || action !in buttons(row)) return false
            val tag = row.getString("tag")
            val a = JSONObject().put("id", UUID.randomUUID().toString()).put("action", action).put("tag", tag)
                .put("slotUnix", row.getLong("slotUnix")).put("medIds", JSONArray(strings(row.optJSONArray("medIds"))))
                .put("atUnix", now)
            if (action == "snooze") a.put("row", row)
            val oldQueue = s.getString(QUEUE + host, null)
            val oldRows = s.getString(ROWS, null)
            val oldShown = s.getString(SHOWN, null)
            if (!s.edit().putString(QUEUE + host, JSONArray(enqueue(queued(s, host), a)).toString())
                    .putString(ROWS, edit(rows(c), a).toString())
                    .putString(SHOWN, JSONArray(inShade(s).filterNot { it.optString("tag") == tag }).toString()).commit()) {
                // A failed commit still changed the in-memory copy (as [LocalState]); null removes the key.
                s.edit().putString(QUEUE + host, oldQueue).putString(ROWS, oldRows).putString(SHOWN, oldShown).apply()
                Log.w("Notifications", "button $action not stored; the reminder stays")
                return false
            }
            manager(c).cancel(tag, 0)
            arm(c)
            return true
        }

        /** [rows], those [toRing], has a reminder of [row]'s tag for all its doses, from [from] on and due within [SOON]. */
        private fun soon(rows: List<JSONObject>, row: JSONObject, from: Long, now: Long) = rows.any {
            it.optString("tag") == row.optString("tag") && it.optLong("fireAtUnix") in from..now + SOON &&
                strings(it.optJSONArray("medIds")).containsAll(strings(row.optJSONArray("medIds")))
        }

        /**
         * Undo of a widget Take that silenced [row]: back in the list as due now, so [Fire] posts it once, also after
         * a restart. Not another vault's, not one missed by more than [STALE], not for doses since taken, skipped or snoozed
         * in the shade, and not beside a row that says the same within [SOON].
         */
        internal fun again(c: Context, host: String, row: JSONObject) {
            val s = store(c)
            val now = System.currentTimeMillis() / 1000
            val rows = rows(c)
            val from = mark(c, now) + 1
            if (s.getString(HOST, null) != host || row.optLong("fireAtUnix") < now - STALE) return
            if (soon(toRing(c, objects(rows), now), row, now - STALE, now)) return arm(c).let {} // no alarm when a full phone lost the mark
            val back = JSONObject(row.toString()).put("fireAtUnix", maxOf(now, from)).put(AGAIN, ownTime(row))
            val open = queued(s, host).fold(JSONArray().put(back)) { list, a -> edit(list, a, emptySet()) }
            if (open.length() == 0) return
            save(c, s.edit().putString(ROWS, rows.put(back).toString()))
            arm(c)
        }

        /**
         * Account or mode switch, local erase: the previous vault's reminders go — the scheduled
         * rows, the ones already in the shade (their text and tap belong to that vault) and its
         * queued button presses; the new page sends its own. Reminders are the app's only notifications.
         * The Today widget's list goes here too, not at the callers, so no caller can forget it.
         * On a full phone too (bd med-sph6): what [save] can't write is deleted, with the marks that are not the vault's.
         */
        fun clear(c: Context) {
            manager(c).cancelAll()
            val s = store(c)
            val e = s.edit().remove(HOST).remove(ROWS).remove(POSTED).remove(SHOWN).remove(HEARD)
            s.all.keys.filter { it.startsWith(QUEUE) }.forEach { e.remove(it) }
            if (!save(c, e)) c.createDeviceProtectedStorageContext().deleteSharedPreferences(PREFS)
            if (!migrated) c.deleteSharedPreferences(PREFS) // else a later [store] would still move the old list here
            arm(c)
            TodayWidget.clear(c)
        }

        private fun inShade(s: SharedPreferences) = objects(runCatching { JSONArray(s.getString(SHOWN, "[]")) }.getOrNull())

        /** Forgets the reminders no longer in the shade, and [gone], which may only just be leaving it. */
        private fun prune(c: Context, gone: String? = null) {
            val s = store(c)
            val all = inShade(s)
            if (all.isEmpty()) return
            val live = manager(c).activeNotifications.mapNotNull { it.tag } - setOfNotNull(gone)
            val kept = all.filter { it.optString("tag") in live }
            if (kept.size < all.size) save(c, s.edit().putString(SHOWN, JSONArray(kept).toString()))
        }

        /** The activity's start or new intent: a tapped reminder leaves the shade. Recents hands over the old tap again; the tag may have rung since. */
        fun tapped(c: Context, intent: Intent?) {
            if (intent?.action != ACTION_TAP || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
            intent.identifier?.let { prune(c, it) }
        }

        /**
         * App.onCreate, so before any receiver or page (bd med-7o4h). An app update empties the shade: the first
         * process after one, which MY_PACKAGE_REPLACED starts at once unless the person opens the app sooner, puts
         * back what was there, without a sound (updates are installed at night). Once: the update is marked first, and
         * a full phone that refuses the mark gets nothing. Not a reminder a saved widget Take covers; taken, skipped
         * and snoozed ones have left [SHOWN] and [ROWS] already. With notifications off nothing was in the shade and nothing comes.
         * The first update from a version without [SHOWN] goes by the rows that have rung since the boot, a week back at
         * most: it can't tell one swiped away, nor know one the page's last list has dropped.
         */
        fun restore(c: Context) {
            runCatching {
                val update = c.packageManager.getPackageInfo(c.packageName, 0).lastUpdateTime
                val s = store(c)
                val before = s.getLong(RESTORED, 0)
                if (before == update) return prune(c)
                val host = s.getString(HOST, null)
                val now = System.currentTimeMillis() / 1000
                val from = maxOf(now - WEEK, now - SystemClock.elapsedRealtime() / 1000)
                val was = if (before != 0L) inShade(s) else
                    latestPerTag(objects(rows(c)).filter { it.has("tag") && it.optLong("fireAtUnix") in from..mark(c, now) })
                val open = if (host == null || !notifying(c)) emptyList() else was.filterNot { TodayWidget.silences(c, host, it) }
                val marked = s.edit().putLong(RESTORED, update).putString(SHOWN, JSONArray(open).toString()).commit()
                if (marked) open.forEach { post(c, host!!, it.getString("tag"), 0, it, quiet = true) }
                Log.i("Notifications", "update marked=$marked reminders back=${if (marked) open.size else 0} of ${was.size}")
            }.onFailure { Log.w("Notifications", "reminders not put back: ${it.javaClass.simpleName}") }
        }

        /** The last row this process knows as posted; a full phone may have refused to store it. */
        internal fun posted(c: Context) = store(c).getLong(POSTED, 0)

        /**
         * Before [AppRestart] ends the process: an empty commit() writes the list and mark a full phone refused
         * earlier. [last]: nothing starts again, so an alarm lost to a busy main thread is set here.
         */
        internal fun beforeEnd(c: Context, last: Boolean) {
            store(c).edit().commit()
            if (last) arm(c)
        }

        /**
         * [arm] in a process that follows a restart (bd med-4kmt.19), [rang] being the old one's [posted], null
         * if no restart started this one. On a
         * full phone neither that nor the page's newer rows may have reached the disk, so a past row there may
         * have rung and been taken already: it must not ring again. Two kinds still have to ring: a row of the
         * last [LOST] seconds, whose alarm may have gone off while the old process ended, and one that was due
         * while the phone was off, which the boot receiver may not have reached yet ([BOOT]). The rest leaves
         * the list, in memory too, for every later arm and [Fire]. Without exact alarms a past row may still be
         * waiting for its late alarm: then [rang] alone tells. Never beyond now: another app can forge it.
         */
        internal fun armAfterRestart(c: Context, rang: Long?) {
            val s = store(c)
            val now = System.currentTimeMillis() / 1000
            val boot = now - SystemClock.elapsedRealtime() / 1000
            val all = objects(rows(c))
            val kept = if (rang != null && !alarms(c).canScheduleExactAlarms()) all else all.filterNot { it.optLong("fireAtUnix") in boot + BOOT..now - LOST }
            val e = s.edit()
            if (kept.size < all.size) e.putString(ROWS, JSONArray(kept).toString())
            if (rang != null && rang > posted(c)) e.putLong(POSTED, minOf(rang, now))
            save(c, e)
            arm(c)
        }

        /**
         * (Re)arms the one alarm at the next unposted row — in the past after a
         * reboot, so missed rows post at once. Returns how many rows are still
         * to come; 0 without both grants (nothing armed without notifications; [Rearm] retries).
         * Also [LocalState]'s: a lost answer arms what a force-stop dropped (bd med-4kmt.5).
         */
        internal fun arm(c: Context): Int {
            val pi = PendingIntent.getBroadcast(c, 0, Intent(c, Fire::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            alarms(c).cancel(pi)
            val rows = rows(c)
            val now = System.currentTimeMillis() / 1000
            val due = toRing(c, objects(rows), now).map { it.optLong("fireAtUnix") }.filter { it > now - STALE }
            val next = due.minOrNull()
            if (!notifying(c) || next == null) return 0
            // Exact when AlarmManager allows it. After a reboot it refuses exact alarms for a while
            // even with the grant — before the first unlock and at BOOT_COMPLETED (API 34 emulator,
            // bd med-nt9p.57) — and without the grant always: then an inexact allow-while-idle alarm,
            // which needs no grant, is late by at most ~3/4 of the lead and fires at once when due.
            // An instant, not a wall-clock time: a time-zone change does not move it.
            val exact = runCatching { alarms(c).setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next * 1000, pi) }.isSuccess
            if (!exact) alarms(c).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next * 1000, pi)
            // No text, only counts and times: the only trace of a locked-boot arm.
            Log.i("Notifications", "arm ${if (exact) "exact" else "inexact"} next=$next now=$now rows=${rows.length()} " +
                "unlocked=${c.getSystemService(UserManager::class.java).isUserUnlocked}")
            return if (permission(c) == "granted") due.count { it > now } else 0
        }

        /** Posts under (tag, id): a reminder row's tag with id 0, else no tag and the given id. [quiet]: back after an update, with the time it rang. */
        private fun post(c: Context, host: String, tag: String?, id: Int, row: JSONObject, quiet: Boolean = false) {
            val nm = manager(c)
            channel(nm)
            // A row from a page before med-9d1a has no url: its section.
            val path = ReminderPath.sanitize(row.optString("url").ifEmpty { ReminderPath.legacy(row.optString("section")) })
            val body = row.optString("body")
            val n = Notification.Builder(c, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(row.optString("title").takeIf { it.isNotEmpty() } ?: "Med Tracker")
                .setContentText(body)
                .setStyle(Notification.BigTextStyle().bigText(body))
                .setCategory(Notification.CATEGORY_REMINDER)
                .setAutoCancel(true)
                .setContentIntent(tap(c, host, path, tag))
            if (tag != null) {
                buttons(row).forEach { n.addAction(button(c, host, tag, it, row)) }
                n.setDeleteIntent(PendingIntent.getBroadcast(c, 0, Intent(ACTION_SWIPED, Uri.fromParts("wgreminder", tag, null), c, Act::class.java),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
            }
            // NotificationCompat.setSilent's way; the tag's next ring replaces it and is heard.
            if (quiet) n.setGroup("silent").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY).setWhen(row.optLong("fireAtUnix") * 1000)
            nm.notify(tag, id, n.build())
        }

        /** Opens [host]'s vault on a sanitized [path] ([tappedPath]); also the Today widget's tap. */
        internal fun tap(c: Context, host: String, path: String, tag: String? = null): PendingIntent =
            PendingIntent.getActivity(c, 0, tapIntent(c, host, path).setIdentifier(tag), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

        /** The URL and the tag ([tapped]) are the intent's identity, so each row target keeps its own PendingIntent. */
        internal fun tapIntent(c: Context, host: String, path: String): Intent =
            Intent(ACTION_TAP, Uri.parse("https://$host$path"), c, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

        /** The vault the last schedule came from; null after [clear]. */
        internal fun host(c: Context): String? = store(c).getString(HOST, null)

        /**
         * Take (behind the device unlock) / Snooze 30 min / Skip (no unlock) for [Act]. The data URI (tag +
         * action) is the intent's identity and the request code differs per (tag, action), so no two
         * buttons share a PendingIntent and one press never carries another row's extras.
         */
        private fun button(c: Context, host: String, tag: String, action: String, row: JSONObject): Notification.Action {
            val i = Intent(c, Act::class.java).setData(Uri.fromParts("wgreminder", tag, action))
                .putExtra(EXTRA_HOST, host).putExtra(EXTRA_ACTION, action).putExtra(EXTRA_ROW, row.toString())
            val pi = PendingIntent.getBroadcast(c, "$tag/$action".hashCode(), i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            return Notification.Action.Builder(null as Icon?, BUTTONS.getValue(action), pi)
                .setAuthenticationRequired(action == "take")
                .build()
        }

        /** A reminder tap for this vault: the sanitized "/?…" path it opens, else null (another vault's, or not a tap). */
        fun tappedPath(intent: Intent?, host: String?): String? {
            if (intent?.action != ACTION_TAP || host == null) return null
            val uri = intent.data ?: return null
            if (uri.host?.lowercase() != host) return null
            return ReminderPath.sanitize("/?" + (uri.encodedQuery ?: ""))
        }
    }
}
