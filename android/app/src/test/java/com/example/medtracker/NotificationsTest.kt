package com.example.medtracker

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlarmManager
import org.robolectric.shadows.ShadowSystemClock
import java.io.File
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class NotificationsTest {
    class PermissionActivity : Activity() {
        var rationale = false
        override fun shouldShowRequestPermissionRationale(permission: String) = rationale
    }

    @Test
    fun autoDeniedRequestWaitsForSettingsReturnAndRepliesCurrentPermission() {
        val activity = Robolectric.buildActivity(PermissionActivity::class.java).setup().get()
        val nm = activity.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(false)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val diagnostics = mutableListOf<String>()
        val replies = mutableListOf<Any?>()
        val notifications = Notifications(activity, diagnostics::add) { "qa.test" }
        notifications.handle("notifications.requestPermission", null) { value, error ->
            assertNull(error)
            replies += value
        }
        assertEquals("runtime-prompt", diagnostics.last().substringAfter("result="))
        assertTrue(replies.isEmpty())
        shadowOf(activity).nextStartedActivity // consume Robolectric's runtime-permission activity
        assertTrue(notifications.onRequestPermissionsResult(7001, intArrayOf(PackageManager.PERMISSION_DENIED)))
        val intent = shadowOf(activity).nextStartedActivity
        assertEquals(Settings.ACTION_APP_NOTIFICATION_SETTINGS, intent.action)
        assertEquals(activity.packageName, intent.getStringExtra(Settings.EXTRA_APP_PACKAGE))
        assertTrue("no reply while settings covers Enable", replies.isEmpty())
        notifications.onResume() // the permission dialog's resume is not the settings return
        assertTrue(replies.isEmpty())
        notifications.onPause()
        shadowOf(activity).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        shadowOf(nm).setNotificationsEnabled(true)
        notifications.onResume()
        assertEquals(listOf(Notifications.permission(activity)), replies)
        assertEquals(listOf("granted"), replies)
        assertEquals(listOf("runtime-prompt", "app-settings", "granted"), diagnostics.map { it.substringAfter("result=") })
        notifications.onResume()
        assertEquals("reply once", 1, replies.size)
    }

    @Test
    @Config(sdk = [31])
    fun android12EnableOpensSettingsWithoutARuntimePrompt() {
        val activity = Robolectric.buildActivity(PermissionActivity::class.java).setup().get()
        val nm = activity.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(false)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val diagnostics = mutableListOf<String>()
        val replies = mutableListOf<Any?>()
        val notifications = Notifications(activity, diagnostics::add) { "qa.test" }
        notifications.handle("notifications.requestPermission", null) { value, _ -> replies += value }
        assertEquals(Settings.ACTION_APP_NOTIFICATION_SETTINGS, shadowOf(activity).nextStartedActivity.action)
        assertEquals("still off after the round trip reads denied, as on 14+", "denied", Notifications.permission(activity))
        notifications.onPause()
        shadowOf(nm).setNotificationsEnabled(true)
        notifications.onResume()
        assertEquals(listOf("granted"), replies)
        assertEquals(listOf("app-settings", "granted"), diagnostics.map { it.substringAfter("result=") })
    }

    @Test
    fun denialWithRationaleRepliesDeniedWithoutOpeningSettings() {
        val activity = Robolectric.buildActivity(PermissionActivity::class.java).setup().get()
        shadowOf(activity.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(false)
        val replies = mutableListOf<Any?>()
        val notifications = Notifications(activity) { "qa.test" }
        notifications.handle("notifications.requestPermission", null) { value, _ -> replies += value }
        shadowOf(activity).nextStartedActivity // inspect only activities started after the callback
        activity.rationale = true
        assertFalse(notifications.onRequestPermissionsResult(42, intArrayOf(PackageManager.PERMISSION_DENIED)))
        assertTrue(replies.isEmpty())
        notifications.onRequestPermissionsResult(7001, intArrayOf(PackageManager.PERMISSION_DENIED))
        assertEquals(listOf("denied"), replies)
        assertNull(shadowOf(activity).nextStartedActivity)
    }

    // bd med-nt9p.78: the battery setting "Restricted", and the system screen that lifts it.
    @Test
    fun restrictionReadsTheBatterySettingAndOpensItsScreen() {
        val battery = "android.settings.VIEW_ADVANCED_POWER_USAGE_DETAIL"
        val details = Settings.ACTION_APPLICATION_DETAILS_SETTINGS
        val activity = Robolectric.buildActivity(PermissionActivity::class.java).setup().get()
        shadowOf(activity.application).checkActivities(true) // startActivity throws when nothing handles it
        val pm = shadowOf(activity.packageManager)
        val notifications = Notifications(activity) { "qa.test" }
        fun call(op: String): Any? {
            val replies = mutableListOf<Any?>()
            notifications.handle(op, null) { value, error -> assertNull(error); replies += value }
            return replies.single()
        }
        fun status() = (call("notifications.restriction") as JSONObject).let { it.getBoolean("restricted") to it.getBoolean("canOpenSettings") }
        fun install(action: String) {
            val settings = ComponentName("com.android.settings", action)
            pm.addActivityIfNotPresent(settings)
            pm.addIntentFilterForActivity(settings, IntentFilter(action).apply { addDataScheme("package"); addCategory(Intent.CATEGORY_DEFAULT) })
        }

        assertEquals("unrestricted, no settings screen", false to false, status())
        assertEquals("nothing handles it: never a success", false, call("notifications.openRestriction"))
        assertNull(shadowOf(activity).nextStartedActivity)

        shadowOf(activity.getSystemService(ActivityManager::class.java)).setBackgroundRestricted(true)
        install(details)
        assertEquals(true to true, status())
        assertEquals(true, call("notifications.openRestriction"))
        assertEquals("no battery page: the app's details", details, shadowOf(activity).nextStartedActivity.action)

        install(battery)
        assertEquals(true, call("notifications.openRestriction"))
        val opened = shadowOf(activity).nextStartedActivity
        assertEquals(battery, opened.action)
        assertEquals("package:${activity.packageName}", opened.dataString)
        assertNull("one screen only", shadowOf(activity).nextStartedActivity)

        shadowOf(activity.getSystemService(ActivityManager::class.java)).setBackgroundRestricted(false)
        assertEquals("read live", false to true, status())
    }

    // Bridge contract v1 (epic med-inf4, bd med-inf4.4): the repeat fields ride only on a valid tag.
    @Test
    fun rowKeepsValidRepeatFieldsAndDropsBadOnes() {
        val now = 1_000L
        fun item(vararg kv: Pair<String, Any>) = JSONObject().put("fireAtUnix", now + 60).put("body", "b").apply { kv.forEach { put(it.first, it.second) } }
        val full = Notifications.row(item("tag" to "s:1700000000", "slotUnix" to 1_700_000_000L,
            "medIds" to JSONArray(listOf("m1", "m2")), "actions" to JSONArray(listOf("take", "open", "snooze", "take"))), now)!!
        assertEquals("s:1700000000", full.getString("tag"))
        assertEquals(1_700_000_000L, full.getLong("slotUnix"))
        assertEquals("""["m1","m2"]""", full.getJSONArray("medIds").toString())
        assertEquals("""["take","snooze"]""", full.getJSONArray("actions").toString())
        for (bad in listOf("", "a b", "x".repeat(65), "s:1/2", "dry-queue", 42)) {
            val plain = Notifications.row(item("tag" to bad, "slotUnix" to 1L, "medIds" to JSONArray(listOf("m")), "actions" to JSONArray(listOf("take"))), now)!!
            assertFalse("bad tag $bad → plain row", listOf("tag", "slotUnix", "medIds", "actions").any(plain::has))
            assertEquals("b", plain.getString("body"))
        }
        val partial = Notifications.row(item("tag" to "w:g:20261217", "slotUnix" to 1.5,
            "medIds" to JSONArray(listOf("m", "x".repeat(65))), "actions" to JSONArray(listOf("open"))), now)!!
        assertEquals("w:g:20261217", partial.getString("tag"))
        assertFalse(listOf("slotUnix", "medIds", "actions").any(partial::has))
        assertNull("past", Notifications.row(item("tag" to "s:1").put("fireAtUnix", now), now))
        assertEquals(setOf("s:1", "bp:2"), Notifications.tags(JSONArray(listOf("s:1", "bad tag", "dry-queue", 3, "bp:2"))))
    }

    @Test
    fun latestDueRowPerTagPosts() {
        fun row(at: Long, tag: String? = null) = JSONObject().put("fireAtUnix", at).apply { tag?.let { put("tag", it) } }
        val a1 = row(100, "s:1"); val a2 = row(300, "s:1"); val b = row(200, "s:2"); val p1 = row(100); val p2 = row(150)
        assertEquals(listOf(a2, b, p1, p2).toSet(), Notifications.latestPerTag(listOf(a1, p1, b, a2, p2)).toSet())
        assertEquals("rows without a tag all post", 2, Notifications.latestPerTag(listOf(p1, p2)).size)
    }

    @Test
    fun cancelSetIsPostedReminderTagsOutsideRowsAndOpenTags() {
        val posted = listOf("s:1", "s:2", "s:3", null, "dry-queue", "s:1")
        assertEquals(setOf("s:1"), Notifications.stale(posted, setOf("s:2", "s:3")))
        assertEquals(setOf("s:1", "s:2", "s:3"), Notifications.stale(posted, emptySet()))
    }

    @Test
    fun scheduleCancelsDoneTagsOnlyWithOpenTags() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        val n = Notification.Builder(c, Notifications.CHANNEL).setSmallIcon(android.R.drawable.ic_popup_reminder).build()
        for (tag in listOf("s:1", "s:2", "s:3", "dry-queue")) nm.notify(tag, 0, n)
        nm.notify(5, n)
        fun active() = nm.activeNotifications.map { it.tag to it.id }.toSet()
        val future = System.currentTimeMillis() / 1000 + 3600
        val rows = JSONArray().put(JSONObject().put("fireAtUnix", future).put("body", "b").put("tag", "s:2"))
        Notifications.schedule(c, "qa.test", rows)
        assertEquals("an old page cancels nothing", 5, active().size)
        Notifications.schedule(c, "qa.test", rows, JSONArray().put("s:3"))
        assertEquals(setOf("s:2" to 0, "s:3" to 0, "dry-queue" to 0, null to 5), active())
        // Built before s:3 was due, arriving after its ring (bd med-yrpo): the past item keeps it in the shade, and stores nothing.
        val past = JSONObject().put("fireAtUnix", future - 3605).put("body", "b").put("tag", "s:3")
        Notifications.schedule(c, "qa.test", JSONArray().put(past), JSONArray())
        assertEquals("s:2 is named nowhere", setOf("s:3" to 0, "dry-queue" to 0, null to 5), active())
        assertEquals(0, JSONArray(c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).getString("rows", "[]")).length())
        Notifications.schedule(c, "qa.test", JSONArray(), JSONArray())
        assertEquals("the next list doesn't name it any more", setOf("dry-queue" to 0, null to 5), active())
    }

    @Test
    fun actionQueueIsPerVaultAndAckRemoves() {
        val c = RuntimeEnvironment.getApplication()
        assertEquals(0, Notifications.actions(c, "a.test").length())
        c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).edit()
            .putString("actions@a.test", """[{"id":"1"},{"id":"2"},{"id":"3"}]""").commit()
        assertEquals(0, Notifications.actions(c, "b.test").length())
        Notifications.ack(c, "a.test", JSONArray(listOf("1", "3", "9")))
        assertEquals("""[{"id":"2"}]""", Notifications.actions(c, "a.test").toString())
        Notifications.clear(c)
        assertEquals(0, Notifications.actions(c, "a.test").length())
    }

    @Test
    fun actionsAnswersOnlyEntriesWithAnIdAndPrunesTheRest() {
        val c = RuntimeEnvironment.getApplication()
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val good = """{"id":"ok-1","action":"take","slotUnix":1,"medIds":["m"],"atUnix":2}"""
        prefs.edit().putString("actions@a.test", """[$good,{"action":"take"},"x",{"id":"bad id"},{"id":7}]""").commit()
        assertEquals("[$good]", Notifications.actions(c, "a.test").toString())
        assertEquals("[$good]", prefs.getString("actions@a.test", null))
        prefs.edit().putString("actions@a.test", "not json").commit()
        assertEquals(0, Notifications.actions(c, "a.test").length())
        assertEquals("[]", prefs.getString("actions@a.test", null))
    }

    // Take / Snooze 30 min (bd med-inf4.6).
    private fun med(at: Long, tag: String = "s:100", meds: List<String> = listOf("a", "b"), body: String = "b") =
        JSONObject().put("fireAtUnix", at).put("body", body).put("tag", tag).put("slotUnix", 100L)
            .put("medIds", JSONArray(meds)).put("actions", JSONArray(listOf("take", "snooze")))
    private fun press(action: String, at: Long, meds: List<String> = listOf("a", "b"), tag: String = "s:100") =
        JSONObject().put("id", "x").put("action", action).put("tag", tag).put("slotUnix", 100L)
            .put("medIds", JSONArray(meds)).put("atUnix", at).apply { if (action == "snooze") put("row", med(at, tag)) }
    private fun times(rows: JSONArray, tag: String = "s:100") =
        (0 until rows.length()).map { rows.getJSONObject(it) }.filter { it.optString("tag") == tag }.map { it.getLong("fireAtUnix") }

    @Test
    fun takeDropsOnlyRowsWhoseMedsAreInsideThePress() {
        val rows = JSONArray(listOf(med(1000, meds = listOf("a")), med(2000), med(3000, meds = listOf("a", "c")), med(1000, tag = "s:200")))
        val out = Notifications.edit(rows, press("take", 900))
        assertEquals(listOf(3000L), times(out))
        assertEquals("another tag is untouched", listOf(1000L), times(out, "s:200"))
        assertEquals("re-applying changes nothing", out.toString(), Notifications.edit(out, press("take", 900)).toString())
    }

    @Test
    fun snoozeDropsRowsBeforeThirtyMinutesAndAddsOne() {
        val rows = JSONArray(listOf(med(1000), med(2000), med(2799), med(4000), med(1500, tag = "s:200")))
        val out = Notifications.edit(rows, press("snooze", 1000))
        assertEquals(listOf(4000L, 2800L), times(out))
        assertEquals(listOf(1500L), times(out, "s:200"))
        val back = (0 until out.length()).map { out.getJSONObject(it) }.single { it.getLong("fireAtUnix") == 2800L }
        assertEquals("the snoozed row keeps its dose and buttons", """["take","snooze"]""", back.getJSONArray("actions").toString())
        assertEquals(out.toString(), Notifications.edit(out, press("snooze", 1000)).toString())
        // An incoming schedule without the pressed row (it fired already) still gets the one copy.
        assertEquals(listOf(4000L, 2800L), times(Notifications.edit(JSONArray(listOf(med(2000), med(4000))), press("snooze", 1000))))
    }

    @Test
    fun buttonsAreWhatTheRowAsksForOnARowNamingItsSlot() {
        assertEquals(listOf("take", "snooze"), Notifications.buttons(med(1)))
        assertEquals(listOf("snooze"), Notifications.buttons(med(1).put("actions", JSONArray(listOf("snooze", "open")))))
        assertTrue("old page: no actions", Notifications.buttons(med(1).apply { remove("actions") }).isEmpty())
        assertEquals("no medIds: no Take", listOf("snooze"), Notifications.buttons(med(1).apply { remove("medIds") }))
        assertEquals("empty medIds: no Take", listOf("snooze"), Notifications.buttons(med(1, meds = emptyList())))
        assertTrue("no slotUnix", Notifications.buttons(med(1).apply { remove("slotUnix") }).isEmpty())
        assertTrue("no tag", Notifications.buttons(med(1).apply { remove("tag") }).isEmpty())
        val plain = JSONObject().put("fireAtUnix", 1).put("body", "b").put("tag", "bp:100")
        assertTrue("a measure row asking for nothing gets none", Notifications.buttons(plain).isEmpty())
        // A BP / weight row (med-inf4.19): Snooze + Skip, in the fixed order, without medIds.
        assertEquals(listOf("snooze", "skip"), Notifications.buttons(measure(1).put("actions", JSONArray(listOf("skip", "snooze")))))
        assertTrue("no slotUnix", Notifications.buttons(measure(1).apply { remove("slotUnix") }).isEmpty())
        assertTrue("colon-less tag", Notifications.buttons(measure(1).put("tag", "bp1700000000")).isEmpty())
        assertEquals("take asked without medIds", listOf("snooze", "skip"),
            Notifications.buttons(measure(1).put("actions", JSONArray(listOf("take", "snooze", "skip")))))
    }

    // Snooze 30 min + Skip on BP / weight reminders (bd med-inf4.19).
    private fun measure(at: Long, tag: String = "bp:1700000000") =
        JSONObject().put("fireAtUnix", at).put("body", "bp").put("tag", tag).put("slotUnix", 1_700_000_000L)
            .put("actions", JSONArray(listOf("snooze", "skip")))
    private fun measurePress(action: String, at: Long, tag: String = "bp:1700000000") =
        JSONObject().put("id", "y").put("action", action).put("tag", tag).put("slotUnix", 1_700_000_000L)
            .put("medIds", JSONArray()).put("atUnix", at).apply { if (action == "snooze") put("row", measure(at, tag)) }

    @Test
    fun rowKeepsSkipAction() {
        val r = Notifications.row(measure(2_000).put("actions", JSONArray(listOf("snooze", "skip", "open"))), 1_000)!!
        assertEquals("""["snooze","skip"]""", r.getJSONArray("actions").toString())
        assertFalse(r.has("medIds"))
    }

    @Test
    fun skipDropsEveryRowOfItsTagAndOnlyThose() {
        val rows = JSONArray(listOf(measure(1000), measure(5000), measure(90_000), measure(1000, tag = "wt:1700000000"), med(1000)))
        val out = Notifications.edit(rows, measurePress("skip", 900))
        assertEquals(emptyList<Long>(), times(out, "bp:1700000000"))
        assertEquals(listOf(1000L), times(out, "wt:1700000000"))
        assertEquals(listOf(1000L), times(out))
        assertEquals("re-applying changes nothing", out.toString(), Notifications.edit(out, measurePress("skip", 900)).toString())
    }

    @Test
    fun snoozeOnAMeasureRowAddsOneRowWithItsButtons() {
        val rows = JSONArray(listOf(measure(1000), measure(2000), measure(5000)))
        val out = Notifications.edit(rows, measurePress("snooze", 1000))
        assertEquals(listOf(5000L, 2800L), times(out, "bp:1700000000"))
        val back = (0 until out.length()).map { out.getJSONObject(it) }.single { it.getLong("fireAtUnix") == 2800L }
        assertEquals("bp:1700000000", back.getString("tag"))
        assertEquals(1_700_000_000L, back.getLong("slotUnix"))
        assertEquals(listOf("snooze", "skip"), Notifications.buttons(back))
    }

    @Test
    fun skipPressQueuesTagAndEmptyMedIdsAndScheduleDropsTheTagUntilAck() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        val now = System.currentTimeMillis() / 1000
        val incoming = { JSONArray(listOf(measure(now + 600), measure(now + 7200), med(now + 600))) }
        Notifications.schedule(c, "a.test", incoming())
        nm.notify("bp:1700000000", 0, Notification.Builder(c, Notifications.CHANNEL).setSmallIcon(android.R.drawable.ic_popup_reminder).build())
        assertFalse("take is no button on a measure row", Notifications.press(c, "a.test", "take", measure(now), now))
        assertTrue(Notifications.press(c, "a.test", "skip", measure(now), now))
        assertEquals("the tag left the shade", 0, nm.activeNotifications.size)
        val a = Notifications.actions(c, "a.test").getJSONObject(0)
        assertEquals(setOf("id", "action", "tag", "slotUnix", "medIds", "atUnix"), a.keys().asSequence().toSet())
        assertEquals("skip", a.getString("action"))
        assertEquals("bp:1700000000", a.getString("tag"))
        assertEquals(1_700_000_000L, a.getLong("slotUnix"))
        assertEquals("[]", a.getJSONArray("medIds").toString())
        val stored = { JSONArray(c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).getString("rows", "[]")) }
        assertEquals(emptyList<Long>(), times(stored(), "bp:1700000000"))
        Notifications.schedule(c, "a.test", incoming())
        assertEquals("un-acked skip drops the tag's incoming rows", emptyList<Long>(), times(stored(), "bp:1700000000"))
        assertEquals("other tags untouched", listOf(now + 600), times(stored()))
        Notifications.ack(c, "a.test", JSONArray(listOf(a.getString("id"))))
        Notifications.schedule(c, "a.test", incoming())
        assertEquals("ack lifts the edit", listOf(now + 600, now + 7200), times(stored(), "bp:1700000000"))
        Notifications.clear(c)
    }

    @Test
    fun queueIsBoundedAndANewerPressReplacesTheSameTagAndAction() {
        var q = emptyList<JSONObject>()
        for (i in 0 until 60) q = Notifications.enqueue(q, press("take", i.toLong(), tag = "s:$i"))
        assertEquals(Notifications.QUEUE_CAP, q.size)
        assertEquals("the oldest go first", "s:10", q.first().getString("tag"))
        q = Notifications.enqueue(q, press("snooze", 100, tag = "s:20"))
        q = Notifications.enqueue(q, press("take", 101, tag = "s:20"))
        assertEquals(1, q.count { it.getString("tag") == "s:20" && it.getString("action") == "take" })
        assertEquals(101L, q.last().getLong("atUnix"))
        assertEquals("a snooze of the tag stays", 1, q.count { it.getString("tag") == "s:20" && it.getString("action") == "snooze" })
        // A Take of other meds of the slot (the widget, bd med-3p2h.3) must not push this one out.
        fun meds(vararg presses: List<String>) = presses.fold(listOf<JSONObject>()) { all, m -> Notifications.enqueue(all, press("take", 1, meds = m)) }
            .map { a -> a.getJSONArray("medIds").let { m -> (0 until m.length()).map(m::getString) } }
        assertEquals(listOf(listOf("a"), listOf("b")), meds(listOf("a"), listOf("b")))
        assertEquals(listOf(listOf("a", "b"), listOf("a")), meds(listOf("a", "b"), listOf("a")))
        assertEquals(listOf(listOf("a", "b")), meds(listOf("a"), listOf("a", "b")))
    }

    @Test
    fun pressQueuesCancelsAndEditsAndScheduleReappliesUntilAck() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        val now = System.currentTimeMillis() / 1000
        Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 600), med(now + 3600))))
        nm.notify("s:100", 0, Notification.Builder(c, Notifications.CHANNEL).setSmallIcon(android.R.drawable.ic_popup_reminder).build())
        assertFalse("another vault's row does nothing", Notifications.press(c, "b.test", "take", med(now), now))
        assertFalse("a row without buttons does nothing", Notifications.press(c, "a.test", "take", med(now).apply { remove("actions") }, now))
        assertEquals(1, nm.activeNotifications.size)
        assertTrue(Notifications.press(c, "a.test", "snooze", med(now), now))
        assertEquals("the tag left the shade", 0, nm.activeNotifications.size)
        val q = Notifications.actions(c, "a.test")
        assertEquals(1, q.length())
        val a = q.getJSONObject(0)
        assertEquals(setOf("id", "action", "tag", "slotUnix", "medIds", "atUnix"), a.keys().asSequence().toSet())
        assertEquals("a med press carries its tag too", "s:100", a.getString("tag"))
        assertEquals("snooze", a.getString("action"))
        assertEquals(now, a.getLong("atUnix"))
        assertEquals(0, Notifications.actions(c, "b.test").length())
        // A schedule built before the press (still holding now + 600) is edited again.
        Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 600), med(now + 3600))))
        val stored = { JSONArray(c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).getString("rows", "[]")) }
        assertEquals(listOf(now + 3600, now + Notifications.SNOOZE), times(stored()))
        Notifications.ack(c, "a.test", JSONArray(listOf(a.getString("id"))))
        Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 600), med(now + 3600))))
        assertEquals("ack lifts the edit", listOf(now + 600, now + 3600), times(stored()))
        Notifications.press(c, "a.test", "take", med(now), now)
        Notifications.clear(c)
        assertEquals("the queue does not survive clear()", 0, Notifications.actions(c, "a.test").length())
    }

    /** bd med-5zu8: a press a full phone cannot store changes nothing; pressed again with room it counts once. */
    @Test
    fun aPressThatDoesNotReachTheDiskKeepsTheReminderAndCountsOnceWhenPressedAgain() {
        val c = RuntimeEnvironment.getApplication()
        val de = c.createDeviceProtectedStorageContext()
        val prefs = de.getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val dir = File(de.dataDir, "shared_prefs")
        val file = File(dir, "reminders.xml")
        val nm = c.getSystemService(NotificationManager::class.java)
        val alarms = shadowOf(c.getSystemService(AlarmManager::class.java))
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val now = System.currentTimeMillis() / 1000
        val back = now + Notifications.SNOOZE
        /** after: the tag's rows once the press is stored. */
        data class Case(val action: String, val row: JSONObject, val repeats: List<Long>, val after: List<Long>)
        val cases = listOf(
            Case("take", med(now), listOf(now + 600), emptyList()),
            Case("skip", measure(now), listOf(now + 600), emptyList()),
            Case("snooze", med(now), listOf(now + 600, now + 3600), listOf(now + 3600, back)),
            Case("snooze", measure(now), emptyList(), listOf(back)), // the last repeat: only the shade has it
        )
        for ((action, row, repeats, after) in cases) {
            val tag = row.getString("tag")
            val name = "$action $tag"
            Notifications.clear(c)
            val other = med(now + 7200, tag = "s:900")
            Notifications.schedule(c, "a.test", JSONArray(repeats.map { JSONObject(row.toString()).put("fireAtUnix", it) } + other))
            assertTrue(Notifications.press(c, "a.test", "take", med(now, tag = "s:800"), now)) // an earlier press, stored
            nm.notify(tag, 0, Notification.Builder(c, Notifications.CHANNEL).setSmallIcon(android.R.drawable.ic_popup_reminder).build())
            val all = prefs.all.toMap()
            val alarm = alarms.peekNextScheduledAlarm()!!.triggerAtTime
            // A file where the prefs directory should be: every write fails, root or not (LocalStateTest).
            assertTrue("the prefs are where the test breaks them", file.exists())
            dir.deleteRecursively()
            assertTrue(dir.createNewFile())
            try {
                assertFalse(name, Notifications.press(c, "a.test", action, row, now))
                assertEquals("$name: the reminder stays", listOf(tag), nm.activeNotifications.map { it.tag })
                assertEquals("$name: queue and rows as before", all, prefs.all.toMap())
                assertEquals("$name: the alarm as before", alarm, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
            } finally {
                assertTrue(dir.delete())
            }
            // Room again: a later write of the file must not carry the failed press to the disk.
            assertTrue(prefs.edit().putBoolean("qa", true).commit())
            assertEquals("$name: on disk", 1, Regex("&quot;atUnix&quot;").findAll(file.readText()).count())
            assertTrue(name, Notifications.press(c, "a.test", action, row, now))
            assertEquals("$name: the reminder is gone", 0, nm.activeNotifications.size)
            val q = Notifications.actions(c, "a.test")
            assertEquals("$name: queued once", listOf("s:800", tag), (0 until q.length()).map { q.getJSONObject(it).getString("tag") })
            val stored = JSONArray(prefs.getString("rows", "[]"))
            assertEquals("$name: its rows", after, times(stored, tag))
            assertEquals("$name: another tag's row stays", listOf(now + 7200), times(stored, "s:900"))
            assertEquals("$name: the next alarm", (after + listOf(now + 7200)).min() * 1000, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
        }
        prefs.edit().remove("qa").commit()
        Notifications.clear(c)
    }

    /** bd med-9chj: a dose that came due and has not rung stays in the list a page sends before the alarm goes off. */
    @Test
    fun scheduleCarriesADueDoseThatHasNotRungWhileThePageHasItOpen() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val alarms = shadowOf(c.getSystemService(AlarmManager::class.java))
        val now = System.currentTimeMillis() / 1000
        val due = now - 3
        val open = JSONArray(listOf("s:100"))
        val next = med(now + 7200, tag = "s:900")
        /** The rows due by now, after the stored [row] and a list of the page. */
        fun after(row: JSONObject, posted: Long = 0, openTags: JSONArray? = open, host: String = "a.test", items: List<JSONObject> = listOf(next)): List<Long> {
            Notifications.clear(c)
            prefs.edit().putString("host", "a.test").putString("rows", JSONArray(listOf(row)).toString()).putLong("postedThrough", posted).commit()
            Notifications.schedule(c, host, JSONArray(items), openTags)
            val rows = JSONArray(prefs.getString("rows", "[]"))
            return (0 until rows.length()).map { rows.getJSONObject(it).getLong("fireAtUnix") }.filter { it <= now }
        }
        val none = emptyList<Long>()
        assertEquals("taken, skipped or deleted: not open", none, after(med(due), openTags = JSONArray()))
        assertEquals("moved: open under its new time only", none, after(med(due), openTags = JSONArray(listOf("s:200")), items = listOf(med(now + 600, tag = "s:200"), next)))
        assertEquals("rang already", none, after(med(due), posted = due))
        // 4 and 6 minutes: also what a new process sees on a full phone that refused the "has rung" mark.
        assertEquals("inside the 5 minutes", listOf(now - 240), after(med(now - 240)))
        assertEquals("too long ago", none, after(med(now - 360)))
        assertEquals("a page without openTags: as before", none, after(med(due), openTags = null))
        assertEquals("another vault's row", none, after(med(due), host = "b.test"))
        assertEquals("a row without a tag", none, after(med(due).apply { remove("tag") }))
        assertEquals("the page built its list before the time", listOf(due), after(med(due), openTags = JSONArray(), items = listOf(med(due), next)))
        assertEquals("open", listOf(due), after(med(due)))
        /** The rows of the pressed tag once a list came while the press waits in the queue. */
        fun pressed(row: JSONObject, a: JSONObject, items: List<JSONObject> = listOf(next)): List<Long> {
            val tag = row.getString("tag")
            assertEquals("open before the press", listOf(due), after(row, openTags = JSONArray(listOf(tag))))
            prefs.edit().putString("actions@a.test", JSONArray(listOf(a)).toString()).commit()
            Notifications.schedule(c, "a.test", JSONArray(items), JSONArray(listOf(tag)))
            assertEquals("a list posts nothing", 0, nm.activeNotifications.size)
            return times(JSONArray(prefs.getString("rows", "[]")), tag)
        }
        assertEquals("a Take not yet replayed removes it", none, pressed(med(due), press("take", now)))
        assertEquals("so does a Skip", none, pressed(measure(due), measurePress("skip", now)))
        assertEquals("a Snooze brings it back in 30 minutes, not now", listOf(now + Notifications.SNOOZE), pressed(med(due), press("snooze", now)))
        // The same when the list was built before the dose was due and has it as a past item (bd med-yrpo).
        assertEquals("a Take", none, pressed(med(due), press("take", now), listOf(med(due), next)))
        assertEquals("a Snooze", listOf(now + Notifications.SNOOZE), pressed(med(due), press("snooze", now), listOf(med(due), next)))

        // Snoozed in the app while the late ring waits: the dose stays open, so it rings; the snooze end comes too.
        val snoozeEnd = med(now + 600)
        assertEquals("open", listOf(due), after(med(due), items = listOf(snoozeEnd, next)))
        Notifications.Fire().onReceive(c, android.content.Intent())
        Notifications.schedule(c, "a.test", JSONArray(listOf(snoozeEnd, next)), open)
        assertEquals("the snooze end stays, once", listOf(now + 600), times(JSONArray(prefs.getString("rows", "[]"))))
        assertEquals("and has the alarm", (now + 600) * 1000, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
        nm.cancelAll()

        Notifications.clear(c)
        prefs.edit().putString("host", "a.test").putString("rows", JSONArray(listOf(med(due), med(due, tag = "s:200"), med(due, tag = "s:300"))).toString()).commit()
        Notifications.schedule(c, "a.test", JSONArray(listOf(next)), JSONArray(listOf("s:100", "s:200")))
        Notifications.Fire().onReceive(c, android.content.Intent())
        assertEquals("doses due together: each open one rings", setOf("s:100", "s:200"), nm.activeNotifications.map { it.tag }.toSet())

        val repeat = med(due + 3600)
        assertEquals("open again", listOf(due), after(med(due)))
        Notifications.schedule(c, "a.test", JSONArray(listOf(repeat, next)), open)
        Notifications.schedule(c, "a.test", JSONArray(listOf(repeat, next)), open)
        assertEquals("more lists before the alarm: one row, the repeat as planned", listOf(due + 3600, due), times(JSONArray(prefs.getString("rows", "[]"))))
        assertEquals("the alarm is set for it", due * 1000, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
        Notifications.Fire().onReceive(c, android.content.Intent())
        assertEquals("rings", listOf("s:100"), nm.activeNotifications.map { it.tag })
        assertEquals("then the repeat", (due + 3600) * 1000, alarms.peekNextScheduledAlarm()!!.triggerAtTime)
        nm.cancelAll()
        Notifications.schedule(c, "a.test", JSONArray(listOf(repeat, next)), open)
        assertEquals("still one repeat", listOf(due + 3600), times(JSONArray(prefs.getString("rows", "[]"))))
        Notifications.Fire().onReceive(c, android.content.Intent())
        assertEquals("not twice", 0, nm.activeNotifications.size)
        Notifications.clear(c)
    }

    /** bd med-wxc5. The test can't set the clock: set back by N, every stored time is N further ahead. */
    @Test
    fun aClockSetBackSilencesNoDoseAndRingsNoneTwiceWithinHalfAnHour() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val alarms = shadowOf(c.getSystemService(AlarmManager::class.java))
        var now = 0L // of each case: the real clock runs on
        fun alarm() = alarms.peekNextScheduledAlarm()?.let { it.triggerAtTime / 1000 - now }
        fun told(action: String = Intent.ACTION_TIME_CHANGED) = Notifications.Rearm().onReceive(c, Intent(action))
        fun back(by: Long) {
            fun moved(key: String) = JSONArray(prefs().getString(key, "[]")).let { a ->
                JSONArray((0 until a.length()).map { i -> a.getJSONObject(i).let { it.put("fireAtUnix", it.getLong("fireAtUnix") + by) } }).toString()
            }
            prefs().edit().putString("rows", moved("rows")).putString("heard", moved("heard")).putLong("postedThrough", prefs().getLong("postedThrough", 0) + by).commit()
            told()
        }
        /** The dose rings, its repeat is an hour later; then the clock goes back. */
        fun rangThenBack(by: Long) {
            now = System.currentTimeMillis() / 1000
            Notifications.clear(c)
            nm.cancelAll()
            Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 2), med(now + 3602))))
            Notifications.Fire().onReceive(c, Intent())
            assertEquals(listOf("s:100"), nm.activeNotifications.map { it.tag })
            nm.cancelAll()
            back(by)
        }
        fun page(vararg rows: JSONObject) = Notifications.schedule(c, "a.test", JSONArray(rows.toList()), JSONArray())
        fun boots(n: Int) = Settings.Global.putInt(c.contentResolver, Settings.Global.BOOT_COUNT, n)

        boots(6)
        rangThenBack(600)
        assertEquals("10 minutes: not again, the repeat comes", 4202L, alarm())
        page(med(now + 300, tag = "s:200"), med(now + 602), med(now + 4202))
        assertEquals("the next open dose", 300L, alarm())
        page(med(now + 602), med(now + 4202))
        assertEquals("a new list changes nothing for the one that rang", 4202L, alarm())
        page(med(now + 602, meds = listOf("a", "b", "c")))
        assertEquals("a medicine added at its time has not rung", 602L, alarm())

        rangThenBack(600)
        ShadowSystemClock.advanceBy(Duration.ofMinutes(30))
        back(-1800) // half an hour goes by: its time came 20 minutes ago
        assertEquals("nor late", 2402L, alarm())
        rangThenBack(600)
        back(1500)
        assertEquals("and back again: 35 minutes after the ring", 2102L, alarm())
        rangThenBack(600)
        boots(7)
        told()
        assertEquals("a restart of the phone, even one the app was not told of: rather twice than never", 602L, alarm())
        boots(0)
        rangThenBack(600)
        assertEquals("a phone that does not count its restarts: the same", 602L, alarm())
        boots(7)
        for (by in listOf(2400L, 5 * 3600L)) {
            rangThenBack(by)
            assertEquals("$by s: the dose at its real time", by + 2, alarm())
        }

        // Rang 4 s early; back by 1799 s, another dose's alarm looks at it 4 s early again: 1799 s after its ring, 1803 at its time.
        now = System.currentTimeMillis() / 1000
        Notifications.clear(c)
        nm.cancelAll()
        page(med(now + 4))
        Notifications.Fire().onReceive(c, Intent())
        assertEquals(listOf("s:100"), nm.activeNotifications.map { it.tag })
        nm.cancelAll()
        back(1799)
        ShadowSystemClock.advanceBy(Duration.ofSeconds(1799))
        back(-1799)
        page(med(now + 4), med(now + 4, tag = "s:200"))
        Notifications.Fire().onReceive(c, Intent())
        assertEquals("not within the half hour", listOf("s:200"), nm.activeNotifications.map { it.tag })
        assertEquals("but at its own time", 4L, alarm())
        nm.cancelAll()
        ShadowSystemClock.advanceBy(Duration.ofSeconds(1))
        Notifications.Fire().onReceive(c, Intent())
        assertEquals("half an hour is over; the other one does not come again", listOf("s:100"), nm.activeNotifications.map { it.tag })
        assertNull(alarm())

        /** A mark this far ahead of the clock and nothing known of what rang. */
        fun ahead(by: Long, at: Long) {
            now = System.currentTimeMillis() / 1000
            Notifications.clear(c)
            nm.cancelAll()
            prefs().edit().putString("host", "a.test").putString("rows", JSONArray(listOf(med(now + at))).toString()).putLong("postedThrough", now + by).commit()
        }
        ahead(600, at = -2)
        told()
        assertEquals("due before Android told of the change", -2L, alarm())
        Notifications.Fire().onReceive(c, Intent())
        assertEquals(1, nm.activeNotifications.size)
        ahead(2, at = 2)
        told()
        assertNull("a correction of seconds: rang already", alarm())
        ahead(600, at = 300)
        told()
        prefs().edit().putLong("postedThrough", now + 600).commit() // a full phone lost the lowered mark, the process ended
        told(Intent.ACTION_MY_PACKAGE_REPLACED)
        assertEquals("lowered again at the next start", 300L, alarm())
        ahead(18_000, at = 3600)
        assertTrue(Notifications.press(c, "a.test", "snooze", med(now), now))
        assertEquals("a Snooze", Notifications.SNOOZE, alarm())
        ahead(18_000, at = 3600)
        Notifications.again(c, "a.test", med(now - 10))
        assertTrue("the widget's Undo rings now, not at the old mark: ${alarm()}", alarm()!! in 0..5)
        Notifications.Fire().onReceive(c, Intent())
        assertEquals("rang", listOf("s:100"), nm.activeNotifications.map { it.tag })
        assertEquals("and leaves only the dose's own row", listOf(now + 3600), times(JSONArray(prefs().getString("rows", "[]")), "s:100"))
        Notifications.clear(c)
    }

    // A Snooze still queued adds its row back only for a tag the page still has (bd med-inf4.24).
    @Test
    fun scheduleAddsAQueuedSnoozeOnlyForATagThePageStillHas() {
        val c = RuntimeEnvironment.getApplication()
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val now = System.currentTimeMillis() / 1000
        val back = now + Notifications.SNOOZE
        fun schedule(queued: JSONObject, rows: List<JSONObject>, openTags: List<String>?): List<Long> {
            prefs.edit().putString("actions@a.test", JSONArray(listOf(queued)).toString()).commit()
            Notifications.schedule(c, "a.test", JSONArray(rows), openTags?.let { JSONArray(it) })
            assertEquals("the press stays queued until the page acks it", 1, Notifications.actions(c, "a.test").length())
            return times(JSONArray(prefs.getString("rows", "[]")), queued.getString("tag"))
        }
        val dose = press("snooze", now)
        val none = emptyList<Long>()
        assertEquals("logged: no row, not open", none, schedule(dose, emptyList(), emptyList()))
        assertEquals("still open", listOf(back), schedule(dose, emptyList(), listOf("s:100")))
        assertEquals("the page's rows keep the tag live", listOf(back),
            schedule(dose, listOf(med(now + 600), med(now + 900)), emptyList()))
        assertEquals("no openTags: as before", listOf(back), schedule(dose, emptyList(), null))
        val bp = measurePress("snooze", now)
        assertEquals("a logged reading, another tag open", none, schedule(bp, listOf(med(now + 600)), listOf("s:100")))
        assertEquals(listOf(back), schedule(bp, emptyList(), listOf("bp:1700000000")))
        Notifications.clear(c)
    }

    /** bd med-7o4h: an app update empties the shade; the reminders that were in it come back, silently and once. */
    @Test
    fun anUpdatePutsBackWhatWasInTheShadeOnce() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        ShadowSystemClock.advanceBy(Duration.ofDays(3)) // the phone has been on for so long
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val pkg = shadowOf(c.packageManager).getInternalMutablePackageInfo(c.packageName)
        val now = System.currentTimeMillis() / 1000
        val later = med(now + 7200, tag = "s:900")
        fun shade() = nm.activeNotifications.mapNotNull { it.tag }.toSet()
        fun fire() = Notifications.Fire().onReceive(c, Intent())
        /** What Android does with an update; then the new version's process starts. */
        fun update(): Set<String> {
            nm.cancelAll()
            pkg.lastUpdateTime += 1000
            Notifications.restore(c)
            return shade()
        }
        /** Each tag has just rung, with nothing else known. */
        fun rang(vararg rows: JSONObject) {
            Notifications.clear(c)
            nm.cancelAll()
            prefs.edit().putString("host", "a.test").putString("rows", JSONArray(rows.toList() + later).toString()).commit()
            fire()
            assertEquals(rows.map { it.getString("tag") }.toSet(), shade())
        }
        val two = setOf("s:1", "bp:1700000000")
        pkg.lastUpdateTime = 1000
        Notifications.restore(c)
        assertEquals("a fresh install", emptySet<String>(), shade())

        rang(med(now - 5, tag = "s:1", body = "one"), measure(now - 5))
        val loud = nm.activeNotifications.first { it.tag == "s:1" }.notification
        assertEquals(two, update())
        val back = nm.activeNotifications.first { it.tag == "s:1" }.notification
        assertEquals("the same text", "one", back.extras.getString(Notification.EXTRA_TEXT))
        assertEquals("and buttons", listOf("Take", "Snooze 30 min"), back.actions.map { it.title.toString() })
        assertEquals("the time it rang", (now - 5) * 1000, back.`when`)
        assertEquals("silent", Notification.GROUP_ALERT_SUMMARY, back.groupAlertBehavior)
        assertEquals("a ring is not", Notification.GROUP_ALERT_ALL, loud.groupAlertBehavior)
        nm.cancelAll()
        Notifications.restore(c)
        assertEquals("a later start of the same version", emptySet<String>(), shade())
        assertEquals("nor with the next update: it was gone before", emptySet<String>(), update())

        // The app was opened after the ring: the page's list has no row for the open dose any more.
        rang(med(now - 5, tag = "s:1"), measure(now - 5))
        Notifications.schedule(c, "a.test", JSONArray(listOf(later)), JSONArray(two.toList()))
        assertEquals(two, update())
        assertEquals("and again with the next update", two, update())
        Notifications.schedule(c, "a.test", JSONArray(listOf(later)), JSONArray(listOf("s:1")))
        assertEquals("done in the app", setOf("s:1"), update())

        for (action in listOf("take", "snooze")) {
            rang(med(now - 5, tag = "s:1"), measure(now - 5))
            assertTrue(Notifications.press(c, "a.test", action, med(now - 5, tag = "s:1"), now))
            assertEquals(action, setOf("bp:1700000000"), update())
        }
        rang(med(now - 5, tag = "s:1"), measure(now - 5))
        assertTrue(Notifications.press(c, "a.test", "skip", measure(now - 5), now))
        assertEquals("skip", setOf("s:1"), update())

        rang(med(now - 5, tag = "s:1"), measure(now - 5))
        val swipe = shadowOf(nm.activeNotifications.first { it.tag == "s:1" }.notification.deleteIntent).savedIntent
        assertEquals(Notifications.Act::class.java.name, swipe.component!!.className)
        Notifications.Act().onReceive(c, swipe)
        assertEquals("swiped away", setOf("bp:1700000000"), update())

        rang(med(now - 5, tag = "s:1"), measure(now - 5))
        nm.cancel("s:1", 0)
        Notifications.restore(c)
        assertEquals("tapped, then the app started", setOf("bp:1700000000"), update())

        rang(med(now - 5, tag = "s:1"), measure(now - 5))
        val tap = shadowOf(nm.activeNotifications.first { it.tag == "s:1" }.notification.contentIntent).savedIntent
        Notifications.tapped(c, Intent(tap).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        assertEquals("an old tap from Recents, the reminder still there", two, update())
        Notifications.tapped(c, tap) // Android may take it out of the shade a moment later
        assertEquals("tapped, before the page sent a list", setOf("bp:1700000000"), update())

        rang(med(now - 5, tag = "s:1"))
        Notifications.clear(c)
        assertEquals("another account, or erased", emptySet<String>(), update())

        rang(med(now - 5, tag = "s:1"))
        shadowOf(nm).setNotificationsEnabled(false)
        assertEquals("notifications off", emptySet<String>(), update())
        shadowOf(nm).setNotificationsEnabled(true)
        Notifications.restore(c)
        assertEquals("on again", emptySet<String>(), shade())
        Notifications.clear(c)
    }

    /** The first update from a version that kept no list of the shade (1.0): from the stored rows. */
    @Test
    fun theFirstUpdateGoesByTheRowsThatHaveRung() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val pkg = shadowOf(c.packageManager).getInternalMutablePackageInfo(c.packageName)
        fun first(up: Duration): Map<String?, String?> {
            Notifications.clear(c)
            ShadowSystemClock.advanceBy(up)
            val now = System.currentTimeMillis() / 1000
            val rows = listOf(med(now - 7200, tag = "s:1", body = "first"), med(now - 3600, tag = "s:1", body = "repeat"), med(now + 60, tag = "s:1"),
                med(now - 8 * 86_400, tag = "s:2"), med(now - 30 * 3600, tag = "s:5", body = "yesterday"), med(now - 60, tag = "s:3"), med(now - 3600, tag = "s:4").apply { remove("tag") })
            prefs.edit().remove("restoredFor").putString("host", "a.test").putString("rows", JSONArray(rows).toString()).putLong("postedThrough", now - 600).commit()
            pkg.lastUpdateTime += 1000
            Notifications.restore(c)
            return nm.activeNotifications.associate { it.tag to it.notification.extras.getString(Notification.EXTRA_TEXT) }
        }
        assertEquals("the phone started after they rang: the shade was empty", emptyMap<String?, String?>(), first(Duration.ofMinutes(30)))
        assertEquals("not one over a week old, nor one that has not rung", mapOf<String?, String?>("s:1" to "repeat", "s:5" to "yesterday"), first(Duration.ofDays(9)))
        nm.cancelAll()
        Notifications.restore(c)
        assertEquals("once", 0, nm.activeNotifications.size)
        Notifications.clear(c)
    }

    private val file get() = File(RuntimeEnvironment.getApplication().createDeviceProtectedStorageContext().dataDir, "shared_prefs/reminders.xml")
    private fun prefs() = RuntimeEnvironment.getApplication().createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)

    /** A full phone as the settings meet it: the old list is the .bak and every write of the file beside it fails. */
    private fun full(spare: Boolean = true, block: () -> Unit) {
        assertTrue(prefs().edit().putBoolean("qa", true).commit())
        val phone = FullPhone(file, spare)
        try {
            assertFalse("the disk takes nothing", prefs().edit().putBoolean("qa", false).commit())
            block()
        } finally {
            phone.end()
        }
    }

    /** bd med-sph6: sign-out, erase or an account switch on a full phone, then the process ends. */
    @Test
    fun aVaultLeftOnAFullPhoneStaysGoneInTheNextProcess() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val pkg = shadowOf(c.packageManager).getInternalMutablePackageInfo(c.packageName)
        for (spare in listOf(true, false)) {
            val name = if (spare) "the spare's room" else "no spare: deleted"
            val now = System.currentTimeMillis() / 1000
            Notifications.clear(c)
            pkg.lastUpdateTime += 1000
            Notifications.restore(c)
            prefs().edit().putBoolean("askedPermission", true).commit()
            Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 2, tag = "s:1", body = "Candecor"), med(now + 3, tag = "s:2", body = "Candecor"), med(now + 600, tag = "s:3", body = "Candecor"))))
            Notifications.Fire().onReceive(c, Intent())
            assertTrue(Notifications.press(c, "a.test", "take", med(now, tag = "s:1"), now))
            assertEquals(setOf("s:2"), nm.activeNotifications.map { it.tag }.toSet())
            full(spare) { Notifications.clear(c) }
            val left = listOf(file, File(file.path + ".bak")).filter { it.exists() }.joinToString { it.readText() }
            assertFalse("$name: a text on the disk", "Candecor" in left)
            assertFalse("$name: the account on the disk", "a.test" in left)
            assertNull(name, Notifications.host(c))
            assertEquals("$name: queued presses", 0, Notifications.actions(c, "a.test").length())
            if (spare) assertTrue("the marks that are not the vault's stay", prefs().getBoolean("askedPermission", false) && prefs().contains("restoredFor"))
            pkg.lastUpdateTime += 1000
            Notifications.restore(c)
            Notifications.Rearm().onReceive(c, Intent(Intent.ACTION_LOCKED_BOOT_COMPLETED))
            Notifications.Fire().onReceive(c, Intent())
            assertEquals("$name: nothing comes back", 0, nm.activeNotifications.size)
            assertEquals("$name: nothing is to come", 0, Notifications.arm(c))
        }
        Notifications.clear(c)
    }

    /** bd med-ehnp: the page's list after a dose was taken, and the mark that one rang, on a full phone; then the process ends. */
    @Test
    fun aTakenDoseStaysQuietInTheNextProcessOfAFullPhone() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val pkg = shadowOf(c.packageManager).getInternalMutablePackageInfo(c.packageName)
        fun shade() = nm.activeNotifications.map { it.tag }.toSet()
        fun fire() = Notifications.Fire().onReceive(c, Intent())
        fun rows() = JSONArray(prefs().getString("rows", "[]"))
        val now = System.currentTimeMillis() / 1000
        Notifications.clear(c)
        pkg.lastUpdateTime += 1000 // not 0, which is no mark: later updates go by what is in the shade
        Notifications.restore(c)
        nm.cancelAll()
        val other = med(now + 3, tag = "s:200")
        val far = med(now + 7200, tag = "s:300")
        Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 2), med(now + 600), other, far)), JSONArray(listOf("s:100", "s:200", "s:300")))
        // s:100 is taken in the app: the page's new list has no row of it.
        full { Notifications.schedule(c, "a.test", JSONArray(listOf(other, far)), JSONArray(listOf("s:200", "s:300"))) }
        assertEquals("the taken dose", emptyList<Long>(), times(rows()))
        assertEquals("a dose to come is kept", listOf(now + 7200), times(rows(), "s:300"))
        full { fire() }
        assertEquals("only the open one rings", setOf("s:200"), shade())
        nm.cancelAll()
        Notifications.Rearm().onReceive(c, Intent(Intent.ACTION_LOCKED_BOOT_COMPLETED))
        fire()
        assertEquals("nor does it ring twice", emptySet<String>(), shade())
        assertEquals("the next alarm", (now + 7200) * 1000, shadowOf(c.getSystemService(AlarmManager::class.java)).peekNextScheduledAlarm()!!.triggerAtTime)

        // In the shade, then taken in the app; an update puts back only what is still open (bd med-7o4h).
        Notifications.clear(c)
        Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 2), other)))
        fire()
        assertEquals(setOf("s:100", "s:200"), shade())
        full { Notifications.schedule(c, "a.test", JSONArray(listOf(far)), JSONArray(listOf("s:200", "s:300"))) }
        nm.cancelAll()
        pkg.lastUpdateTime += 1000
        Notifications.restore(c)
        assertEquals("the taken one does not come back", setOf("s:200"), shade())
        Notifications.clear(c)
    }

    @Test
    fun postedMedRowCarriesTakeBehindUnlockAndSnoozeWithout() {
        val c = RuntimeEnvironment.getApplication()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        ShadowAlarmManager.setCanScheduleExactAlarms(true)
        val now = System.currentTimeMillis() / 1000
        val bp = JSONObject().put("fireAtUnix", now + 2).put("body", "bp").put("tag", "bp:100")
        Notifications.schedule(c, "a.test", JSONArray(listOf(med(now + 2), bp, med(now + 2, tag = "s:300").apply { remove("actions") },
            measure(now + 2, tag = "wt:1700000000"))))
        Notifications.Fire().onReceive(c, android.content.Intent())
        val byTag = nm.activeNotifications.associate { it.tag to it.notification }
        val buttons = byTag.getValue("s:100").actions
        assertEquals(listOf("Take", "Snooze 30 min"), buttons.map { it.title.toString() })
        assertTrue(buttons[0].isAuthenticationRequired)
        assertFalse(buttons[1].isAuthenticationRequired)
        val (t, s) = buttons.map { shadowOf(it.actionIntent) }
        assertTrue("broadcasts", t.isBroadcastIntent && s.isBroadcastIntent)
        assertNotEquals("one request code per (tag, action)", t.requestCode, s.requestCode)
        assertNotEquals("one intent identity per (tag, action)", t.savedIntent.data, s.savedIntent.data)
        assertEquals(listOf("take", "snooze"), listOf(t, s).map { it.savedIntent.getStringExtra("action") })
        assertNull("a BP row asking for nothing gets no buttons", byTag.getValue("bp:100").actions)
        val measured = byTag.getValue("wt:1700000000").actions
        assertEquals(listOf("Snooze 30 min", "Skip"), measured.map { it.title.toString() })
        assertTrue("neither asks for the unlock", measured.none { it.isAuthenticationRequired })
        assertEquals(listOf("snooze", "skip"), measured.map { shadowOf(it.actionIntent).savedIntent.getStringExtra("action") })
        assertNull("an old page's row gets no buttons", byTag.getValue("s:300").actions)
    }
}
