package com.example.medtracker

import android.app.AlarmManager
import android.app.NotificationManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.SharedPreferences
import android.os.UserManager
import android.widget.RemoteViews
import com.example.medtracker.WidgetList.Kind
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadow.api.Shadow
import java.io.File
import java.time.LocalDate
import java.time.ZoneId

/** The Today widget's store, its clear path and its alarm (bd med-3p2h.2). The frames: WidgetListTest. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE, shadows = [TodayWidgetTest.Widgets::class])
class TodayWidgetTest {
    /** The home screen: which widget ids exist, and what was pushed to them (Robolectric's own would inflate). */
    @Implements(AppWidgetManager::class)
    class Widgets {
        @Implementation fun getAppWidgetIds(provider: ComponentName): IntArray = ids
        @Implementation fun updateAppWidget(to: IntArray, views: RemoteViews) {
            if (broken) throw IllegalStateException("no home screen")
            drawn += to.toList()
        }

        companion object {
            var ids = intArrayOf()
            val drawn = mutableListOf<List<Int>>()
            var broken = false
            @JvmStatic @Implementation fun getInstance(c: Context): AppWidgetManager = Shadow.newInstanceOf(AppWidgetManager::class.java)
        }
    }

    private val c: Context = RuntimeEnvironment.getApplication()
    private val now = System.currentTimeMillis() / 1000
    private val alarms get() = shadowOf(c.getSystemService(AlarmManager::class.java)).scheduledAlarms
        .filter { shadowOf(it.operation).savedIntent.component?.className == TodayWidget::class.java.name }
    private val file get() = File(c.dataDir, "shared_prefs/${TodayWidget.PREFS}.xml")

    private fun list(made: Long = now, name: String = "Candecor") = JSONObject().put("v", 1).put("generatedAtUnix", made)
        .put("timeZone", ZoneId.systemDefault().id)
        .put("rules", JSONObject().put("showBeforeSec", 7200).put("missedAfterSec", 300).put("logAfterSec", 14400).put("keepAfterSec", 7200))
        .put("days", JSONArray().put(JSONObject().put("date", LocalDate.now().toString()).put("items", JSONArray().put(
            JSONObject().put("kind", "dose").put("slotUnix", now).put("url", "/?tab=today")
                .put("doses", JSONArray().put(JSONObject().put("medId", "m").put("name", name).put("state", "open")))))))
    private fun shown() = TodayWidget.frame(c).rows.map { it.names }

    @Before
    fun placed() {
        Widgets.ids = intArrayOf(4, 9)
        Widgets.drawn.clear()
        Widgets.broken = false
        Notifications.schedule(c, "a.test", JSONArray()) // reminders off: still the vault's host
    }

    @After
    fun cleared() = Notifications.clear(c)

    @Test
    fun setStoresDrawsEveryWidgetAndArmsItsOwnInexactAlarm() {
        assertEquals(true, TodayWidget.set(c, "a.test", list()))
        assertTrue(file.exists())
        assertEquals(listOf("Candecor"), shown())
        assertEquals(listOf(listOf(4, 9)), Widgets.drawn)
        val alarm = alarms.single()
        assertEquals(TodayWidget.frame(c).next!! * 1000, alarm.triggerAtMs)
        assertTrue("allow while idle", alarm.isAllowWhileIdle)
        // The reminders re-arm their own alarm only.
        Notifications.schedule(c, "a.test", JSONArray())
        assertEquals(1, alarms.size)
        TodayWidget().onReceive(c, shadowOf(alarm.operation).savedIntent)
        TodayWidget().onReceive(c, Intent(Intent.ACTION_TIMEZONE_CHANGED))
        TodayWidget().onReceive(c, Intent(Intent.ACTION_TIME_CHANGED))
        assertEquals("the alarm, a new zone and a set clock redraw", 4, Widgets.drawn.size)
        assertEquals("one alarm at a time", 1, alarms.size)
    }

    @Test
    fun onlyKnownFieldsAndKindsReachTheFile() {
        val l = list().put("extra", "reading 120")
        val day = l.getJSONArray("days").getJSONObject(0)
        day.getJSONArray("items").put(JSONObject().put("kind", "bp").put("atUnix", now).put("value", "reading 121")).getJSONObject(0)
            .put("note", "reading 122").getJSONArray("doses").getJSONObject(0).put("stock", "reading 123")
        assertEquals(true, TodayWidget.set(c, "a.test", l))
        assertEquals(listOf("Candecor"), shown())
        assertTrue(file.readText().contains("Candecor"))
        assertFalse(file.readText().contains("reading") || file.readText().contains("bp"))
    }

    @Test
    fun withoutAWidgetNothingIsStored() {
        Widgets.ids = intArrayOf()
        assertEquals(false, TodayWidget.set(c, "a.test", list()))
        assertFalse(file.exists())
        assertEquals("even an invalid list answers stored: false", false, TodayWidget.set(c, "a.test", null))
        assertTrue(Widgets.drawn.isEmpty() && alarms.isEmpty())
    }

    /** Without a widget the reminders are what they were before there was one: rows, mark, shade and alarm. */
    @Test
    fun withoutAWidgetTheRemindersAreUntouched() {
        Widgets.ids = intArrayOf()
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        val am = c.getSystemService(AlarmManager::class.java)
        Notifications.schedule(c, "a.test", JSONArray()
            .put(JSONObject().put("fireAtUnix", now + 3).put("body", "b").put("tag", "s:1"))
            .put(JSONObject().put("fireAtUnix", now + 900).put("body", "b").put("tag", "s:2")))
        Notifications.Fire().onReceive(c, Intent()) // s:1 is in the shade, the alarm is at s:2
        fun reminders() = listOf(
            c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).all.toMap(),
            nm.activeNotifications.map { it.tag },
            shadowOf(am).scheduledAlarms.map { shadowOf(it.operation).savedIntent.component?.className to it.triggerAtMs },
        )
        val before = reminders()
        assertEquals(listOf("s:1"), before[1])
        assertEquals("only the reminders' alarm", listOf(Notifications.Fire::class.java.name to (now + 900) * 1000), before[2])
        TodayWidget.refresh(c) // app start
        assertEquals(false, TodayWidget.set(c, "a.test", list()))
        TodayWidget().onReceive(c, Intent(Intent.ACTION_TIMEZONE_CHANGED))
        TodayWidget().onReceive(c, Intent(Intent.ACTION_TIME_CHANGED))
        TodayWidget.clear(c)
        assertEquals(before, reminders())
        assertFalse(file.exists())
        assertTrue(Widgets.drawn.isEmpty())
    }

    @Test
    fun removingTheLastWidgetDeletesTheFile() {
        TodayWidget.set(c, "a.test", list())
        TodayWidget().onDisabled(c)
        assertFalse(file.exists())
        assertTrue(alarms.isEmpty())
        // A missed removal broadcast: the next app start or list finds no widget.
        TodayWidget.set(c, "a.test", list())
        assertTrue(file.exists())
        Widgets.ids = intArrayOf()
        TodayWidget.refresh(c)
        assertFalse(file.exists())
        assertTrue(alarms.isEmpty())
    }

    @Test
    fun aRefusedListKeepsTheOldOne() {
        TodayWidget.set(c, "a.test", list(made = now - 10))
        assertNull(TodayWidget.set(c, "a.test", list(name = "")))
        assertNull(TodayWidget.set(c, "a.test", null))
        assertNull("older", TodayWidget.set(c, "a.test", list(made = now - 11, name = "Old")))
        assertEquals(listOf("Candecor"), shown())
        assertEquals("the same second is not older", true, TodayWidget.set(c, "a.test", list(made = now - 10, name = "Same")))
        assertEquals(true, TodayWidget.set(c, "a.test", list(name = "New")))
        assertEquals(listOf("New"), shown())
    }

    @Test
    fun aStoredListFarAheadOfTheClockNoLongerRefusesOlderOnes() {
        // The clock went back a little: a delayed older list still loses.
        TodayWidget.set(c, "a.test", list(made = now + 240, name = "Ahead 4 min"))
        assertNull(TodayWidget.set(c, "a.test", list(name = "Older")))
        assertEquals(listOf("Ahead 4 min"), shown())
        // It ran ahead and was corrected: the stored list shows until the next one, which is taken.
        TodayWidget.set(c, "a.test", list(made = now + 360, name = "Ahead 6 min"))
        assertEquals(listOf("Ahead 6 min"), shown())
        assertEquals(true, TodayWidget.set(c, "a.test", list(name = "After the correction")))
        assertEquals(listOf("After the correction"), shown())
    }

    @Test
    fun clearDeletesTheListAndDrawsSignedOut() {
        TodayWidget.set(c, "a.test", list())
        Widgets.drawn.clear()
        Notifications.clear(c)
        assertFalse(file.exists())
        assertEquals("every widget is redrawn", listOf(listOf(4, 9)), Widgets.drawn)
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
        assertTrue(alarms.isEmpty())
        // A list still in flight when the vault was cleared, or from another vault.
        assertEquals(false, TodayWidget.set(c, "a.test", list()))
        assertFalse(file.exists())
        Notifications.schedule(c, "b.test", JSONArray())
        assertEquals(false, TodayWidget.set(c, "a.test", list()))
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
    }

    /** A failed commit() leaves the new list in memory and the old one on the disk, as the backup file. */
    @Test
    fun aListAFullPhoneCannotStoreLeavesNoOldListBehind() {
        TodayWidget.set(c, "a.test", list(made = now - 10, name = "Old"))
        val backup = File(file.path + ".bak")
        val full = object : ContextWrapper(c) {
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences {
                val real = super.getSharedPreferences(name, mode)
                if (name != TodayWidget.PREFS) return real
                return object : SharedPreferences by real {
                    override fun edit(): SharedPreferences.Editor {
                        val e = real.edit()
                        return object : SharedPreferences.Editor by e {
                            override fun putString(key: String?, value: String?) = apply { e.putString(key, value) }
                            override fun putLong(key: String?, value: Long) = apply { e.putLong(key, value) }
                            override fun commit(): Boolean {
                                val old = file.readBytes()
                                e.commit()
                                file.delete()
                                backup.writeBytes(old)
                                return false
                            }
                        }
                    }
                }
            }
        }
        Widgets.drawn.clear()
        assertEquals(false, TodayWidget.set(full, "a.test", list(name = "New")))
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
        assertEquals("redrawn", listOf(listOf(4, 9)), Widgets.drawn)
        assertFalse("nothing for the next process to read", file.exists() || backup.exists())
        assertTrue(alarms.isEmpty())
        // Room again: the next list is taken.
        assertEquals(true, TodayWidget.set(c, "a.test", list(name = "New")))
        assertEquals(listOf("New"), shown())
    }

    @Test
    fun aWidgetThatCannotBeDrawnDoesNotStopAWipe() {
        Notifications.schedule(c, "a.test", JSONArray().put(JSONObject().put("fireAtUnix", now + 900).put("body", "b").put("tag", "s:1")))
        TodayWidget.set(c, "a.test", list())
        Widgets.broken = true
        Notifications.clear(c)
        assertFalse("the names are gone", file.exists())
        assertNull(Notifications.host(c))
        val retry = shadowOf(c.getSystemService(AlarmManager::class.java)).scheduledAlarms.single()
        assertTrue("within about a minute", retry.triggerAtMs / 1000 - now in 55..75)
        TodayWidget.refresh(c) // app start
        Widgets.broken = false
        Widgets.drawn.clear()
        TodayWidget().onReceive(c, shadowOf(retry.operation).savedIntent)
        assertEquals("the retry takes the names off the home screen", listOf(listOf(4, 9)), Widgets.drawn)
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
    }

    @Test
    fun aListThatCannotBeDeletedIsEmptied() {
        TodayWidget.set(c, "a.test", list())
        assertTrue(file.readText().contains("Candecor"))
        val stuck = object : ContextWrapper(c) {
            override fun deleteSharedPreferences(name: String) = false
        }
        TodayWidget.clear(stuck)
        assertFalse(file.readText().contains("Candecor"))
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
    }

    /** Erase / Start new, sign-out, account and mode switch: each drops the list through [Notifications.clear]. */
    @Test
    fun everyWayOutOfAVaultClears() {
        val src = File("src/main/java/com/example/medtracker/MainActivity.kt").readText()
        fun body(from: String, to: String) = src.substringAfter(from, "").substringBefore(to)
        // Join and erase enters the account first (enterAccount): the wipe afterwards must not touch that account's list.
        for ((from, to) in listOf(
            "private fun enterAccount(" to "\n    }", "private fun forget(" to "\n    }", "private fun setLocal(" to "\n    }",
            "\"local.reset\" -> {" to "\n            }",
        )) assertTrue(from, "Notifications.clear(this)" in body(from, to))
        // The mode and the open account change nowhere else than here and in leave.clear {back}, which goes through setLocal.
        assertEquals(1, Regex("""putBoolean\(LocalOrigin\.MODE_KEY""").findAll(src).count())
        assertTrue("setLocal(false)" in body("\"leave.clear\" -> {", "\n            }"))
    }

    @Test
    fun beforeTheFirstUnlockNothingOpensTheWidgetStore() {
        TodayWidget.set(c, "a.test", list())
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        Notifications.schedule(c, "a.test", JSONArray().put(JSONObject().put("fireAtUnix", now + 3).put("body", "b").put("tag", "s:1")))
        // Credential-encrypted storage throws while locked; counted, because the widget swallows what it throws.
        var opened = 0
        val locked = object : ContextWrapper(c) {
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences =
                if (name == TodayWidget.PREFS) { opened++; throw IllegalStateException("locked") } else super.getSharedPreferences(name, mode)
            override fun deleteSharedPreferences(name: String): Boolean { opened++; throw IllegalStateException("locked") }
        }
        val user = shadowOf(c.getSystemService(UserManager::class.java))
        user.setUserUnlocked(false)
        try {
            Notifications.Rearm().onReceive(locked, Intent(Intent.ACTION_LOCKED_BOOT_COMPLETED))
            Notifications.Fire().onReceive(locked, Intent())
            assertEquals("the reminder posts as before", listOf("s:1"), nm.activeNotifications.map { it.tag })
            TodayWidget.refresh(locked)
            TodayWidget.clear(locked)
            assertEquals(false, TodayWidget.set(locked, "a.test", list()))
            assertEquals(0, opened)
        } finally {
            user.setUserUnlocked(true)
        }
        assertEquals("the list survived", listOf("Candecor"), shown())
    }
}
