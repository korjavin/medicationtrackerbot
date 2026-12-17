package com.example.medtracker

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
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
    }

    @Test
    fun actionQueueIsPerVaultAndAckRemoves() {
        val c = RuntimeEnvironment.getApplication()
        assertEquals(0, Notifications.actions(c, "a.test").length())
        c.getSharedPreferences("reminderActions", Context.MODE_PRIVATE).edit()
            .putString("a.test", """[{"id":"1"},{"id":"2"},{"id":"3"}]""").commit()
        assertEquals(0, Notifications.actions(c, "b.test").length())
        Notifications.ack(c, "a.test", JSONArray(listOf("1", "3", "9")))
        assertEquals("""[{"id":"2"}]""", Notifications.actions(c, "a.test").toString())
        Notifications.clear(c)
        assertEquals(0, Notifications.actions(c, "a.test").length())
    }
}
