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
import android.provider.Settings
import android.widget.RemoteViews
import com.example.medtracker.WidgetList.Button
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
    private val presses get() = File(c.dataDir, "shared_prefs/${TodayWidget.PRESSES}.xml")
    private fun shown() = TodayWidget.frame(c).rows.map { it.names }

    @Before
    fun placed() {
        Widgets.ids = intArrayOf(4, 9)
        Widgets.broken = false
        Notifications.schedule(c, "a.test", JSONArray()) // reminders off: still the vault's host
        Widgets.drawn.clear()
    }

    @After
    fun cleared() {
        TodayWidget.clock = System::currentTimeMillis
        TodayWidget.tellPage = {}
        Notifications.clear(c)
    }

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

    /** Between sign-in and the first list the phone is set up: not "No doses on this phone". */
    @Test
    fun signingInRedrawsBeforeTheFirstList() {
        Notifications.clear(c)
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
        Widgets.drawn.clear()
        Notifications.schedule(c, "a.test", JSONArray())
        assertEquals(listOf(listOf(4, 9)), Widgets.drawn)
        assertEquals(WidgetList.Frame(Kind.NO_LIST, "Open the app to see today's doses"), TodayWidget.frame(c))
        Notifications.schedule(c, "a.test", JSONArray())
        assertEquals("only when the vault is new", 1, Widgets.drawn.size)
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
        assertEquals(Kind.NO_LIST, TodayWidget.frame(c).kind)
    }

    /** Bd med-3p2h.12: after an erase the page starts again on the empty vault and says so with a list without a day. */
    @Test
    fun aVaultWithoutMedicinesReadsSignedOutAndKeepsNoName() {
        fun none(made: Long) = list(made).put("days", JSONArray())
        TodayWidget.set(c, "a.test", list(made = now - 10))
        Notifications.clear(c)
        Notifications.schedule(c, "a.test", JSONArray())
        assertEquals(true, TodayWidget.set(c, "a.test", none(now - 9)))
        assertEquals(WidgetList.Frame(Kind.SIGNED_OUT, "Open Med Tracker", "No doses on this phone"), TodayWidget.frame(c))
        assertTrue(alarms.isEmpty())
        // Without an erase: the last medicine deleted.
        TodayWidget.set(c, "a.test", list(made = now - 8))
        assertTrue(file.readText().contains("Candecor"))
        assertEquals(true, TodayWidget.set(c, "a.test", none(now - 7)))
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
        assertFalse(file.readText().contains("Candecor"))
        assertNull("an older list does not bring the name back", TodayWidget.set(c, "a.test", list(made = now - 8)))
        assertFalse(file.readText().contains("Candecor"))
        assertEquals(true, TodayWidget.set(c, "a.test", list(name = "New")))
        assertEquals(listOf("New"), shown())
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
        assertEquals("not \"No doses\": the app is set up", Kind.NO_LIST, TodayWidget.frame(c).kind)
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
        TodayWidget().onReceive(c, TodayWidget.takeIntent(c, TodayWidget.frame(c).rows.single()))
        assertTrue(presses.readText().contains("Candecor"))
        TodayWidget.clear(stuck)
        assertFalse(file.readText().contains("Candecor"))
        assertFalse(presses.readText().contains("Candecor"))
        assertTrue(TodayWidget.frame(c).rows.isEmpty())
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
        // Each ends in the write that reaches a full phone's disk too, after the host's (bd med-ehnp).
        for ((from, to, last) in listOf(
            Triple("private fun enterAccount(", "\n    }", "setInvite(null)"), Triple("private fun setInvite(", "\n    }", "save(prefs.edit()"),
            Triple("private fun forget(", "\n    }", "save(prefs.edit().remove(HOST_KEY)"), Triple("\"leave.clear\" -> {", "\n            }", "save(prefs.edit().putString(HOST_KEY"),
        )) assertTrue(from, last in body(from, to).substringAfterLast(".apply()\n"))
    }

    // The shell with a vault open; not created (no WebView here), as in LocalLogTest.
    private fun shell(account: String?): MainActivity {
        val a = org.robolectric.Robolectric.buildActivity(MainActivity::class.java).get()
        fun field(name: String, v: Any?) = MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.set(a, v)
        field("local", account == null)
        field("host", account)
        return a
    }
    private fun call(a: MainActivity, method: String, vararg args: Any?) {
        MainActivity::class.java.declaredMethods.single { it.name == method }.apply { isAccessible = true }.invoke(a, *args)
    }
    /** The page of [from] sends [op]: its answer. */
    private fun page(a: MainActivity, from: String, op: String, args: JSONObject? = null): JSONObject {
        val out = mutableListOf<String>()
        val reply = { s: String -> out += s; Unit }
        val left = runCatching {
            call(a, "onBridge", JSONObject().put("op", op).put("id", 1).put("args", args).toString(), android.net.Uri.parse("https://$from/"), true, reply)
        }
        // Leaving an account ends in loading the next page, and there is no WebView: everything before that has run.
        if (op != "account.leave") left.getOrThrow()
        LocalLog.worker.submit(Runnable {}).get()
        shadowOf(android.os.Looper.getMainLooper()).idle()
        return JSONObject(out.single())
    }

    /**
     * Bd med-3p2h.12: the note "no medicines" may stay after an erase, but not the address of the account erased
     * or left, also when its page still sends a list. Through the shell's own bridge and exits.
     */
    @Test
    fun noAddressOfAnErasedOrLeftAccountStaysInTheFile() {
        val none = list().put("days", JSONArray())
        val local = LocalOrigin.HOST
        val exits = listOf<Triple<String, String, (MainActivity) -> Unit>>(
            // Account deleted, or signed out by Switch account: account.leave without args.
            Triple("a.test", local) { page(it, "a.test", "account.leave") },
            Triple("a.test", local) { page(it, "a.test", "account.leave", JSONObject().put("then", "local")) },
            Triple("a.test", local) { page(it, "a.test", "account.leave", JSONObject().put("then", "local").put("forget", true)) },
            // Another account opened; it ends in loading that page, as above.
            Triple("a.test", "b.test") { runCatching { call(it, "enterAccount", "https://b.test/", "b.test", false) } },
            // Erase data on this phone: its address is the same on every phone.
            Triple(local, local) { assertTrue(page(it, local, "local.reset").getBoolean("result")) },
        )
        for ((n, exit) in exits.withIndex()) {
            val (old, new, leave) = exit
            val a = shell(old.takeIf { it != local })
            page(a, old, "notifications.schedule")
            assertTrue("$n", page(a, old, "widget.set", list()).getJSONObject("result").getBoolean("stored"))
            assertTrue("$n", file.readText().let { "Candecor" in it && old in it })

            leave(a)
            assertFalse("$n: the file is gone", file.exists())
            // The old page's list, still on its way.
            val late = page(a, old, "widget.set", list())
            if (old != new) assertEquals("$n", "forbidden", late.getString("error"))
            else assertFalse("$n", late.getJSONObject("result").getBoolean("stored"))
            if (old != new) assertEquals("$n", "forbidden", page(a, old, "notifications.schedule").getString("error"))
            assertFalse("$n: a late list brings nothing back", file.exists())

            // The next page has no medicines: only its own note is there.
            page(a, new, "notifications.schedule")
            assertTrue("$n", page(a, new, "widget.set", none).getJSONObject("result").getBoolean("stored"))
            val text = file.readText()
            assertTrue("$n", new in text)
            if (old != new) assertFalse("$n: the old address", old in text)
            assertFalse("$n: a medicine or a dose", "Candecor" in text || "medId" in text || "slotUnix" in text)
            assertEquals("$n", Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
            if (old != new) assertEquals("$n", "forbidden", page(a, old, "widget.set", list()).getString("error"))
            assertEquals("$n", text, file.readText())
            Notifications.clear(c)
        }
    }

    @Test
    fun beforeTheFirstUnlockNothingOpensTheWidgetStore() {
        TodayWidget.set(c, "a.test", list())
        TodayWidget().onReceive(c, TodayWidget.takeIntent(c, TodayWidget.frame(c).rows.single()))
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        Notifications.schedule(c, "a.test", JSONArray().put(JSONObject().put("fireAtUnix", now + 3).put("body", "b").put("tag", "s:1")))
        // Credential-encrypted storage throws while locked; counted, because the widget swallows what it throws.
        var opened = 0
        val press = Intent(c, TodayWidget::class.java).setAction("com.example.medtracker.WIDGET_TAKE")
        val locked = object : ContextWrapper(c) {
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences =
                if (name == TodayWidget.PREFS || name == TodayWidget.PRESSES) { opened++; throw IllegalStateException("locked") } else super.getSharedPreferences(name, mode)
            override fun deleteSharedPreferences(name: String): Boolean { opened++; throw IllegalStateException("locked") }
        }
        val user = shadowOf(c.getSystemService(UserManager::class.java))
        user.setUserUnlocked(false)
        try {
            Notifications.Rearm().onReceive(locked, Intent(Intent.ACTION_LOCKED_BOOT_COMPLETED))
            Notifications.Fire().onReceive(locked, Intent())
            assertEquals("the reminder posts as before", listOf("s:1"), nm.activeNotifications.map { it.tag })
            TodayWidget.refresh(locked)
            TodayWidget.commit(locked, all = true)
            TodayWidget().onReceive(locked, press)
            TodayWidget.clear(locked)
            assertEquals(false, TodayWidget.set(locked, "a.test", list()))
            assertEquals(0, opened)
        } finally {
            user.setUserUnlocked(true)
        }
        assertEquals("the list survived", listOf("Candecor"), shown())
    }

    // MARK: Take and Undo (bd med-3p2h.3). At noon, so no minute crosses midnight.

    private val noon = LocalDate.now().atTime(12, 0).atZone(ZoneId.systemDefault()).toEpochSecond()
    private fun at(sec: Long) { TodayWidget.clock = { (noon + sec) * 1000 } }
    /** One time, 12:00, with these doses to state. */
    private fun doses(made: Long, vararg doses: Pair<String, String>) = list(noon + made).apply {
        getJSONArray("days").getJSONObject(0).getJSONArray("items").getJSONObject(0).put("slotUnix", noon).put("url", "/?tab=meds")
            .put("doses", JSONArray(doses.map { (id, state) -> JSONObject().put("medId", id).put("name", "Med $id").put("state", state) }))
    }
    private fun put(made: Long, vararg doses: Pair<String, String>) = assertEquals(true, TodayWidget.set(c, "a.test", doses(made, *doses)))
    private fun row() = TodayWidget.frame(c).rows.single()
    private fun send(i: Intent) = TodayWidget().onReceive(c, i)
    private fun take() = send(TodayWidget.takeIntent(c, row()))
    private fun undo() = send(TodayWidget.undoIntent(c, row()))
    private fun queue(host: String = "a.test") = Notifications.queued(c, host)
    private fun meds(o: JSONObject) = o.getJSONArray("medIds").let { a -> (0 until a.length()).map(a::getString) }
    private fun reminder(tag: String, fire: Long, vararg meds: String) = JSONObject().put("fireAtUnix", fire).put("body", "b").put("tag", tag)
        .put("slotUnix", noon).put("medIds", JSONArray(meds.toList())).put("actions", JSONArray(listOf("take", "snooze")))

    /** A phone without room: a file where the prefs directory is, so every write fails. [de]: the reminders' storage, else the widget's. */
    private fun full(de: Boolean, block: () -> Unit) {
        val dir = File((if (de) c.createDeviceProtectedStorageContext() else c).dataDir, "shared_prefs")
        val kept = File(dir.path + ".kept")
        assertTrue(dir.renameTo(kept) && dir.createNewFile())
        try { block() } finally { assertTrue(dir.delete() && kept.renameTo(dir)) }
    }

    @Test
    fun takeWaitsAMinuteAndGoesToTheQueueOnceWithItsOwnTime() {
        at(0)
        put(0, "m" to "open")
        assertEquals(Button.TAKE, row().button)
        take()
        assertTrue("on the disk", presses.readText().contains("${noon * 1000}"))
        assertTrue("not in the queue", queue().isEmpty())
        assertEquals("Taken" to Button.UNDO, row().label to row().button)
        assertEquals("1 of 1 dose", TodayWidget.frame(c).title)
        val alarm = alarms.single()
        assertEquals((noon + 60) * 1000, alarm.triggerAtMs)
        at(59)
        TodayWidget.refresh(c)
        TodayWidget.commit(c, all = false)
        assertTrue("still in its minute", queue().isEmpty())
        at(60)
        send(shadowOf(alarm.operation).savedIntent)
        val a = queue().single()
        assertEquals(listOf("take", "s:$noon", noon, noon), listOf(a.getString("action"), a.getString("tag"), a.getLong("slotUnix"), a.getLong("atUnix")))
        assertEquals(listOf("m"), meds(a))
        assertFalse("handed over", presses.exists())
        assertEquals("All done today", TodayWidget.frame(c).title)
        TodayWidget.refresh(c)
        TodayWidget.commit(c, all = true)
        assertEquals("once", 1, queue().size)

        // The page replayed it: taken here until its next list, which decides.
        at(70)
        Notifications.ack(c, "a.test", JSONArray().put(a.getString("id")))
        assertTrue(queue().isEmpty())
        assertEquals("All done today", TodayWidget.frame(c).title)
        put(65, "m" to "open")
        assertEquals("a list from before the replay", "All done today", TodayWidget.frame(c).title)
        put(71, "m" to "open")
        assertEquals("the page did not take it", Button.TAKE, row().button)
    }

    /** Bd med-3p2h.12: the list goes, the press does not. */
    @Test
    fun deletingTheLastMedicineKeepsASavedTake() {
        at(0)
        put(0, "m" to "open")
        take()
        at(10)
        assertEquals(true, TodayWidget.set(c, "a.test", list(noon + 10).put("days", JSONArray())))
        assertEquals(Kind.SIGNED_OUT, TodayWidget.frame(c).kind)
        assertTrue(presses.exists() && queue().isEmpty())
        val alarm = alarms.single()
        assertEquals("the minute still ends", (noon + 60) * 1000, alarm.triggerAtMs)
        at(60)
        send(shadowOf(alarm.operation).savedIntent)
        assertEquals(listOf(noon), queue().map { it.getLong("atUnix") })
        assertFalse(presses.exists())
        assertTrue(alarms.isEmpty())
    }

    /** Whole seconds: a list from just before the replay may arrive after it. The page's next one decides. */
    @Test
    fun aListOfTheAcksOwnSecondDoesNotOfferTheTakeAgainAndThePageIsAskedOnceMore() {
        var asked = 0
        TodayWidget.tellPage = { asked++ }
        fun wait() = shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(2))
        at(0)
        put(0, "m" to "open")
        take()
        at(60)
        TodayWidget.refresh(c)
        at(70)
        Notifications.ack(c, "a.test", JSONArray().put(queue().single().getString("id")))
        asked = 0
        put(70, "m" to "open")
        assertEquals("All done today", TodayWidget.frame(c).title)
        wait()
        assertEquals("a refused Take must not stay taken", 1, asked)
        put(70, "m" to "taken")
        wait()
        assertEquals("logged: nothing to ask", 1, asked)
        // Undone in the app: the mark does not stick.
        at(72)
        put(72, "m" to "open")
        assertEquals(Button.TAKE, row().button)
        wait()
        assertEquals(1, asked)
    }

    @Test
    fun undoForgetsThePressAndASecondTapOfADoubleTapDoesNothing() {
        at(0)
        put(0, "m" to "open")
        val tap = TodayWidget.takeIntent(c, row())
        send(tap)
        send(tap) // the button Android had not redrawn yet
        assertEquals(1, Regex("atMs").findAll(presses.readText()).count())
        undo()
        assertEquals("the first second", Button.UNDO, row().button)
        at(1)
        val late = TodayWidget.undoIntent(c, row())
        undo()
        assertFalse(presses.exists())
        assertEquals(Button.TAKE, row().button)
        at(90)
        TodayWidget.commit(c, all = true)
        assertTrue("nothing was sent", queue().isEmpty())
        take()
        send(late)
        assertEquals("an old Undo is not for a new Take", Button.UNDO, row().button)
        at(150)
        TodayWidget.refresh(c)
        send(late)
        assertEquals("too late", noon + 90, queue().single().getLong("atUnix"))
    }

    @Test
    fun takeTakesOnlyWhatTheButtonShowedAndIsStillOpen() {
        at(0)
        put(0, "a" to "open", "b" to "open")
        val tap = TodayWidget.takeIntent(c, row())
        put(1, "a" to "open", "b" to "taken", "new" to "open")
        send(tap)
        TodayWidget.commit(c, all = true)
        assertEquals(listOf("a"), meds(queue().single()))
        put(2, "a" to "taken", "b" to "taken", "new" to "taken")
        send(tap)
        assertFalse("nothing open: nothing saved", presses.exists())
        assertNull("and the app stays closed", shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity)
    }

    /** app.restart ends the process; what the minute needs is on the disk and in Android's alarm list. */
    @Test
    fun theUndoMinuteSurvivesAnAppRestart() {
        for (last in listOf(false, true)) {
            at(0)
            put(0, "m" to "open")
            take()
            val before = presses.readText()
            Notifications.beforeEnd(c, last)
            Notifications.armAfterRestart(c, null)
            TodayWidget.refresh(c) // the new process
            assertEquals(before, presses.readText())
            assertEquals((noon + 60) * 1000, alarms.single().triggerAtMs)
            at(5)
            undo()
            assertEquals(Button.TAKE, row().button)
            take()
            at(65)
            send(shadowOf(alarms.single().operation).savedIntent)
            assertEquals(noon + 5, queue().single().getLong("atUnix"))
            Notifications.clear(c)
            Notifications.schedule(c, "a.test", JSONArray())
        }
    }

    /** Archie 119265: a full phone at the end of the minute. */
    @Test
    fun aFullPhoneKeepsThePressWithItsTimeUntilACommitPointHasRoom() {
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        at(0)
        put(0, "m" to "open")
        Notifications.schedule(c, "a.test", JSONArray().put(reminder("s:$noon", now + 900, "m")))
        nm.notify("s:$noon", 0, android.app.Notification.Builder(c, Notifications.CHANNEL).setSmallIcon(android.R.drawable.ic_popup_reminder).build())
        val reminders = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        val before = reminders.all.toMap()
        take()
        at(60)
        full(de = true) {
            send(shadowOf(alarms.single().operation).savedIntent)
            assertEquals("queue and rows untouched", before, reminders.all.toMap())
            assertEquals("the shade too", listOf("s:$noon"), nm.activeNotifications.map { it.tag })
            val r = row()
            assertTrue(r.waiting)
            assertEquals("Taken 12:00", "${r.label} ${r.time}")
            assertEquals("no Undo", Button.NONE, r.button)
            assertFalse("no alarm of its own", alarms.any { it.triggerAtMs <= (noon + 3600) * 1000 })
            at(3 * 86_400)
            TodayWidget.commit(c, all = false)
            assertTrue("never dropped by age", presses.readText().contains("${noon * 1000}"))
        }
        TodayWidget.commit(c, all = false)
        assertEquals("one entry, its first time", listOf(noon), queue().map { it.getLong("atUnix") })
        assertFalse(presses.exists())
        assertEquals(0, nm.activeNotifications.size)
    }

    @Test
    fun aNewerListWithTheDoseTakenOrSkippedEndsAWaitingTake() {
        for (state in listOf("taken", "skipped")) {
            at(0)
            put(0, "a" to "open", "b" to "open")
            take()
            at(60)
            full(de = true) {
                TodayWidget.refresh(c)
                put(61, "a" to state, "b" to "open")
                assertEquals("b still waits", "Med b", row().names)
                put(62, "a" to state, "b" to state)
                assertFalse(presses.exists())
            }
            TodayWidget.commit(c, all = true)
            assertTrue("$state: nothing is sent", queue().isEmpty())
            Notifications.clear(c)
            Notifications.schedule(c, "a.test", JSONArray())
        }
    }

    /** The list is deleted then, the Take is not: without a list no name, and it is back with the next one. */
    @Test
    fun aListAFullPhoneCannotStoreLeavesAWaitingTake() {
        at(0)
        put(0, "m" to "open")
        take()
        at(60)
        full(de = true) {
            val noRoom = object : ContextWrapper(c) {
                override fun getSharedPreferences(name: String, mode: Int): SharedPreferences {
                    val real = super.getSharedPreferences(name, mode)
                    return if (name != TodayWidget.PREFS) real else object : SharedPreferences by real {
                        override fun edit(): SharedPreferences.Editor {
                            val e = real.edit()
                            return object : SharedPreferences.Editor by e {
                                override fun putString(key: String?, value: String?) = apply { e.putString(key, value) }
                                override fun putLong(key: String?, value: Long) = apply { e.putLong(key, value) }
                                override fun commit() = false
                            }
                        }
                    }
                }
            }
            assertEquals(false, TodayWidget.set(noRoom, "a.test", doses(61, "m" to "open")))
            assertEquals(WidgetList.Frame(Kind.NO_LIST, "Open the app to see today's doses"), TodayWidget.frame(c))
            assertTrue("the Take stays", presses.exists())
            put(62, "m" to "open")
            assertTrue("its row is back", row().waiting)
        }
        TodayWidget.commit(c, all = true)
        assertEquals(listOf(noon), queue().map { it.getLong("atUnix") })
    }

    @Test
    fun aFullPhoneAtTheTapSavesNothingAndOpensTheApp() {
        at(0)
        put(0, "m" to "open")
        full(de = false) {
            take()
            assertEquals("still open", Button.TAKE, row().button)
        }
        val app = shadowOf(RuntimeEnvironment.getApplication())
        assertEquals("on the item's own page", "https://a.test/?tab=meds", app.nextStartedActivity.dataString)
        at(60)
        TodayWidget.commit(c, all = true)
        assertTrue(queue().isEmpty() && !presses.exists())
    }

    /** The queue drops its oldest press at its cap: near it Take turns into Log, which writes nothing. */
    @Test
    fun withFortyPressesQueuedTakeBecomesLog() {
        at(0)
        put(0, "m" to "open")
        val tap = TodayWidget.takeIntent(c, row())
        for (i in 1..39L) assertTrue(Notifications.press(c, "a.test", "take", reminder("s:$i", noon, "x").put("slotUnix", i), noon))
        assertEquals(Button.TAKE, row().button)
        assertTrue(Notifications.press(c, "a.test", "take", reminder("s:40", noon, "x").put("slotUnix", 40L), noon))
        assertEquals(Button.LOG, row().button)
        send(tap) // drawn before
        assertFalse(presses.exists())
        assertEquals(40, queue().size)
        assertEquals("https://a.test/?tab=meds", shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity.dataString)
    }

    /** Between the tap and the end of the minute other buttons may fill the queue: no press is dropped for the Take. */
    @Test
    fun aQueueFullAtTheHandOverKeepsEveryPressAndTheTake() {
        at(0)
        put(0, "m" to "open")
        take()
        for (i in 1..50L) assertTrue(Notifications.press(c, "a.test", "take", reminder("s:$i", noon, "x").put("slotUnix", i), noon))
        at(60)
        TodayWidget.refresh(c)
        assertEquals("the oldest is still there", (1..50L).toList(), queue().map { it.getLong("slotUnix") })
        assertTrue(presses.readText().contains("${noon * 1000}"))
        assertTrue(row().waiting)
        assertEquals("the phone is not full", "open the app to save it", TodayWidget.note(c, "a.test"))
        // The page replayed one: there is room now.
        Notifications.ack(c, "a.test", JSONArray().put(queue().first().getString("id")))
        assertEquals((2..50L) + noon, queue().map { it.getLong("slotUnix") })
        assertEquals("its own time", noon, queue().last().getLong("atUnix"))
        assertFalse(presses.exists())
    }

    /** The process ends: what only the memory had is gone. */
    private fun restart() = Class.forName("android.app.ContextImpl").getDeclaredField("sSharedPrefsCache").run { isAccessible = true; set(null, null) }

    @Test
    fun anAckTheWidgetCannotStoreLeavesTheTakeInTheQueue() {
        at(0)
        put(0, "m" to "open")
        take()
        at(60)
        TodayWidget.refresh(c)
        val id = queue().single().getString("id")
        full(de = false) { Notifications.ack(c, "a.test", JSONArray().put(id)) }
        restart()
        assertEquals("the same press, for the page's next replay", listOf(id), queue().map { it.getString("id") })
        assertEquals("the old list does not offer it again", "All done today", TodayWidget.frame(c).title)
        Notifications.ack(c, "a.test", JSONArray().put(id))
        restart()
        assertTrue(queue().isEmpty())
        assertEquals("All done today", TodayWidget.frame(c).title)
    }

    /** The page's own test reads the same file (reminders.local-notifications.test.js). */
    private fun queuedTakes(kind: String) = JSONObject(File("../../web/cloud/js/tests/fixtures/queued-takes.json").readText()).getJSONArray(kind)
        .let { a -> (0 until a.length()).map { a.getJSONObject(it).getString("why") to a.getJSONObject(it).getJSONObject("press") } }

    @Test
    fun aQueuedTakeIsOneExactlyWhenThePageAcceptsIt() {
        for ((why, press) in queuedTakes("accepted")) assertTrue(why, Notifications.isTake(press))
        for ((why, press) in queuedTakes("refused")) assertFalse(why, Notifications.isTake(press))
    }

    /** What the page refuses and only acknowledges was never logged: it counts nowhere and holds nothing back. */
    @Test
    fun aRefusedTakeLeavesTheQueueAndOnlyTheValidOneIsCovered() {
        // Each names the open dose "n" where it names a medicine at all.
        val refused = queuedTakes("refused").map { it.second }.filter { it.opt("id") == "p1" }.mapIndexed { i, a ->
            if (a.optLong("slotUnix") > 0 && a.opt("slotUnix") is Int) a.put("slotUnix", noon)
            a.optJSONArray("medIds")?.let { if (it.length() > 0) it.put(0, "n") }
            a.put("id", "b$i")
        }
        assertTrue(refused.size > 10)
        at(0)
        put(0, "m" to "open")
        take()
        at(60)
        TodayWidget.refresh(c)
        val valid = queue().single()
        put(61, "m" to "open", "n" to "open")
        at(62)
        assertTrue(c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).edit()
            .putString("actions@a.test", JSONArray(refused + valid).toString()).commit())
        assertEquals(refused.size + 1, queue().size)
        assertEquals("only the valid one counts", "1 of 2 doses", TodayWidget.frame(c).title)
        Notifications.ack(c, "a.test", JSONArray(queue().map { it.getString("id") }))
        assertEquals(emptyList<String>(), queue().map { it.getString("id") })
        restart()
        assertEquals("and stays covered", "1 of 2 doses", TodayWidget.frame(c).title)
        assertEquals(listOf("n"), row().medIds)
    }

    /** Else a restart would hand over a Take the person has undone. */
    @Test
    fun anUndoThatDoesNotReachTheDiskIsNotShown() {
        at(0)
        put(0, "m" to "open")
        take()
        at(5)
        val dir = presses.parentFile!!
        assertTrue(dir.setWritable(false))
        try {
            undo()
            assertTrue(presses.exists())
            assertEquals(Button.UNDO, row().button)
        } finally { dir.setWritable(true) }
        undo()
        assertFalse(presses.exists())
        assertEquals(Button.TAKE, row().button)
    }

    /** Signed in on a full phone: a restart forgets the vault, and with it the Take. */
    @Test
    fun noTakeWhileTheVaultItselfIsNotOnTheDisk() {
        at(0)
        full(de = true) {
            Notifications.schedule(c, "b.test", JSONArray())
            assertEquals(true, TodayWidget.set(c, "b.test", doses(0, "m" to "open")))
            take()
            assertFalse(presses.exists())
            assertEquals("still open", Button.TAKE, row().button)
        }
        take()
        restart()
        at(60)
        TodayWidget.refresh(c)
        assertEquals(listOf(noon), queue("b.test").map { it.getLong("atUnix") })
    }

    @Test
    fun theSameDoseTakenInTheShadeAndOnTheWidgetIsOneEntry() {
        val shade = reminder("s:$noon", now + 900, "m")
        at(0)
        put(0, "m" to "open")
        assertTrue(Notifications.press(c, "a.test", "take", shade, noon))
        TodayWidget.refresh(c)
        assertEquals("no Take is left on the widget", "All done today", TodayWidget.frame(c).title)
        Notifications.clear(c)
        Notifications.schedule(c, "a.test", JSONArray())
        put(0, "m" to "open")
        take()
        assertTrue(Notifications.press(c, "a.test", "take", shade, noon + 20))
        at(60)
        TodayWidget.refresh(c)
        assertEquals(1, queue().size)
        assertFalse(presses.exists())
    }

    @Test
    fun aReminderIsQuietInTheMinuteOnlyWhenTheTakeHasAllItsDoses() {
        val nm = c.getSystemService(NotificationManager::class.java)
        shadowOf(nm).setNotificationsEnabled(true)
        at(0)
        put(0, "m" to "open")
        take()
        fun rings(vararg meds: String): List<String> {
            Notifications.schedule(c, "a.test", JSONArray().put(reminder("s:$noon", System.currentTimeMillis() / 1000 + 3, *meds)))
            Notifications.Fire().onReceive(c, Intent())
            return nm.activeNotifications.map { it.tag }
        }
        assertEquals(emptyList<String>(), rings("m"))
        assertTrue("its row stays for an Undo", rows().contains("s:$noon"))
        at(60)
        TodayWidget.refresh(c)
        assertFalse("the Take takes the row with it", rows().contains("s:$noon"))
        Notifications.clear(c)
        Notifications.schedule(c, "a.test", JSONArray())
        at(0)
        put(0, "m" to "open")
        take()
        assertEquals(listOf("s:$noon"), rings("m", "other"))
    }
    private val system get() = System.currentTimeMillis() / 1000
    private val shade get() = c.getSystemService(NotificationManager::class.java).activeNotifications.map { it.tag }
    private fun fire() = Notifications.Fire().onReceive(c, Intent())
    private fun schedule(vararg rows: JSONObject) { Notifications.schedule(c, "a.test", JSONArray(rows.toList()), JSONArray().put("s:$noon")) }
    private fun emptyShade() = c.getSystemService(NotificationManager::class.java).cancelAll()

    /** Take, and its reminder comes due in the minute (bd med-3p2h.9). Nothing in the shade yet. */
    private fun silenced(vararg meds: String = arrayOf("m")) {
        due(*meds)
        fire()
        assertEquals(emptyList<String>(), shade)
    }

    private fun due(vararg meds: String = arrayOf("m")) {
        shadowOf(c.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(true)
        at(0)
        put(0, *meds.map { it to "open" }.toTypedArray())
        take()
        schedule(reminder("s:$noon", system + 3, *meds))
        at(5)
    }

    @Test
    fun undoBringsTheSilencedReminderBackOnceAlsoAfterARestart() {
        // A list of the page behind the widget no longer has the past row; it may come before the Undo or right after it.
        for (between in listOf<() -> Unit>({ }, { restart() }, { schedule() })) {
            silenced()
            between()
            undo()
            between()
            val alarm = shadowOf(c.getSystemService(AlarmManager::class.java)).scheduledAlarms
                .single { shadowOf(it.operation).savedIntent.component?.className == Notifications.Fire::class.java.name }
            assertTrue("rings at once", alarm.triggerAtMs / 1000 <= system + 5)
            fire()
            assertEquals(listOf("s:$noon"), shade)
            emptyShade()
            fire()
            undoAgainAndFire()
            assertEquals("once", emptyList<String>(), shade)
            Notifications.clear(c)
            schedule()
        }
    }

    /** bd med-wxc5. The test can't set the clock: set back by 10 minutes, every stored time is that much further ahead. */
    @Test
    fun withTheClockSetBackASilencedReminderRingsAndOneAnUndoRangStaysQuiet() {
        Settings.Global.putInt(c.contentResolver, Settings.Global.BOOT_COUNT, 6)
        val prefs = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE)
        /** The clock goes back and the page sends the dose, open, and its repeat; in how many seconds the next alarm is. */
        fun nextAfterBack(own: Long): Long {
            for (key in listOf("rows", "heard")) {
                val stored = JSONArray(prefs.getString(key, "[]"))
                for (i in 0 until stored.length()) stored.getJSONObject(i).let { it.put("fireAtUnix", it.getLong("fireAtUnix") + 600) }
                prefs.edit().putString(key, stored.toString()).commit()
            }
            prefs.edit().putLong("postedThrough", prefs.getLong("postedThrough", 0) + 600).commit()
            schedule(reminder("s:$noon", own + 600, "m"), reminder("s:$noon", own + 4200, "m"))
            return shadowOf(c.getSystemService(AlarmManager::class.java)).scheduledAlarms
                .single { shadowOf(it.operation).savedIntent.component?.className == Notifications.Fire::class.java.name }.triggerAtMs / 1000 - own
        }
        fun due() = JSONArray(rows()).getJSONObject(0).getLong("fireAtUnix")

        silenced()
        val first = due()
        at(60)
        TodayWidget.refresh(c)
        prefs.edit().remove("actions@a.test").commit() // the page has the Take; then it is un-taken in the app
        assertEquals("it never made a sound", 600L, nextAfterBack(first))

        Notifications.clear(c)
        schedule()
        silenced()
        val second = due()
        undo()
        fire()
        assertEquals(listOf("s:$noon"), shade)
        assertEquals("the Undo rang for it: only the repeat", 4200L, nextAfterBack(second))

        Notifications.clear(c)
        schedule()
        silenced()
        undo()
        val put = JSONArray(rows()).let { it.getJSONObject(it.length() - 1) }
        assertTrue(put.has("again"))
        fire()
        val end = system + 5 // the snooze's: after the Undo's ring, within the 5 s Fire looks ahead
        assertTrue(Notifications.press(c, "a.test", "snooze", put, end - Notifications.SNOOZE))
        assertEquals(emptyList<String>(), shade)
        fire()
        assertEquals("the snooze ends", listOf("s:$noon"), shade)
        prefs.edit().remove("actions@a.test").commit() // the page has the Snooze
        assertEquals("a Snooze of the Undo's ring rang at its own time: only the repeat", 4200L, nextAfterBack(end))
    }

    /** Neither may lose the reminder: the note on the press, or the reminders' own mark, refused by a full phone. */
    @Test
    fun aFullPhoneThatCannotNoteTheSilencedReminderRingsIt() {
        for (restarted in listOf(false, true)) {
            due()
            full(de = false) { fire() }
            assertEquals("not noted: it rings", listOf("s:$noon"), shade)
            if (restarted) restart()
            emptyShade()
            undo()
            fire()
            assertEquals("and Undo brings no second one", emptyList<String>(), shade)
            Notifications.clear(c)
            schedule()
        }
    }

    @Test
    fun undoRingsOnceWhenAFullPhoneLostTheMarkOfTheSilencedReminder() {
        due()
        full(de = true) { fire() }
        restart()
        assertEquals(emptyList<String>(), shade)
        val am = c.getSystemService(AlarmManager::class.java)
        shadowOf(am).scheduledAlarms.clear()
        undo()
        assertTrue("armed", shadowOf(am).scheduledAlarms.any { shadowOf(it.operation).savedIntent.component?.className == Notifications.Fire::class.java.name })
        fire()
        assertEquals(listOf("s:$noon"), shade)
        emptyShade()
        fire()
        assertEquals("once", emptyList<String>(), shade)
    }

    @Test
    fun aTakePastItsMinuteStaysSilentOnAFullPhoneAndALateUndoStillRings() {
        due()
        at(61)
        full(de = false) { fire() }
        assertEquals("taken, it waits for room", emptyList<String>(), shade)
        schedule(reminder("s:$noon", system + 4, "m")) // put back it is due a second later, still within the 5 s Fire looks ahead
        fire()
        assertEquals("the next repeat too", emptyList<String>(), shade)
        undoAgainAndFire() // a widget not redrawn yet
        assertEquals(listOf("s:$noon"), shade)
    }

    private fun undoAgainAndFire() {
        send(Intent(c, TodayWidget::class.java).setAction("com.example.medtracker.WIDGET_UNDO").putExtra("slot", noon).putExtra("at", noon * 1000))
        fire()
    }

    @Test
    fun aTakeThatStaysOrIsRepeatedKeepsTheReminderSilent() {
        silenced()
        at(60)
        TodayWidget.refresh(c)
        fire()
        assertEquals("handed over", emptyList<String>(), shade)
        Notifications.clear(c)
        schedule()
        silenced()
        undo()
        at(6)
        take()
        fire()
        assertEquals("taken again before it rang", emptyList<String>(), shade)
        at(66)
        TodayWidget.refresh(c)
        fire()
        assertEquals(emptyList<String>(), shade)
    }

    @Test
    fun undoRingsForNoDoseTakenElsewhereAndNotBesideAReminderAboutToRing() {
        silenced("m", "n")
        put(6, "m" to "taken", "n" to "open")
        undo()
        fire()
        assertEquals("the text names a taken dose", emptyList<String>(), shade)
        Notifications.clear(c)
        schedule()
        silenced()
        schedule(reminder("s:$noon", system + 30, "m"))
        undo()
        fire()
        assertEquals("the page's own rings in a moment", emptyList<String>(), shade)
        Notifications.clear(c)
        schedule()
        silenced()
        undo()
        schedule(reminder("s:$noon", system + 30, "m")) // the page's own arrives before the ring
        fire()
        assertEquals(emptyList<String>(), shade)
    }

    private fun rows() = c.createDeviceProtectedStorageContext().getSharedPreferences("reminders", Context.MODE_PRIVATE).getString("rows", "") ?: ""

    /** Archie 119407, 2: the wipe takes a saved Take along, also on a full phone; another vault's is void. */
    @Test
    fun anotherVaultOrAWipeDropsASavedTake() {
        at(0)
        put(0, "m" to "open")
        take()
        full(de = true) { Notifications.clear(c) }
        assertFalse("the names are gone", presses.exists())
        Notifications.clear(c)
        Notifications.schedule(c, "a.test", JSONArray())
        put(0, "m" to "open")
        take()
        // Without a clear in between: the stored host alone decides.
        Notifications.schedule(c, "b.test", JSONArray())
        TodayWidget.commit(c, all = true)
        assertFalse(presses.exists())
        assertTrue(queue().isEmpty() && queue("b.test").isEmpty())
    }

    /** Archie 119407, 3. */
    @Test
    fun removingTheLastWidgetHandsTheTakeOverAtOnceOrKeepsItOnAFullPhone() {
        at(0)
        put(0, "m" to "open")
        take()
        at(10)
        Widgets.ids = intArrayOf()
        full(de = true) {
            TodayWidget().onDisabled(c)
            assertTrue("no room: it stays", presses.exists())
            assertFalse("the list does not", file.exists())
            assertEquals(false, TodayWidget.set(c, "a.test", list()))
            assertTrue(presses.exists())
        }
        TodayWidget.commit(c, all = false)
        assertEquals("with no widget left", listOf(noon), queue().map { it.getLong("atUnix") })
        assertFalse(presses.exists())

        Notifications.clear(c)
        Notifications.schedule(c, "a.test", JSONArray())
        Widgets.ids = intArrayOf(4)
        at(0)
        put(0, "m" to "open")
        take()
        at(10)
        Widgets.ids = intArrayOf()
        TodayWidget().onDisabled(c)
        assertEquals(listOf(noon), queue().map { it.getLong("atUnix") })
        assertFalse(presses.exists() || file.exists())
        assertTrue(alarms.isEmpty())
    }

    @Test
    fun aBootAClockSetBackAndTheOpenAppEndTheMinute() {
        val ends = mapOf<String, () -> Unit>(
            "boot" to { Notifications.Rearm().onReceive(c, Intent(Intent.ACTION_BOOT_COMPLETED)) },
            "clock set back" to { at(-3600); TodayWidget().onReceive(c, Intent(Intent.ACTION_TIME_CHANGED)) },
            "the app in front asks for the presses" to {
                val activity = org.robolectric.Robolectric.buildActivity(android.app.Activity::class.java).setup().get()
                var got = 0
                Notifications(activity, inFront = { true }) { "a.test" }.handle("notifications.actions", null) { r, _ -> got = (r as JSONArray).length() }
                assertEquals("it is in the answer", 1, got)
            },
        )
        for ((why, end) in ends) {
            at(0)
            put(0, "m" to "open")
            take()
            at(5)
            end()
            assertEquals(why, listOf(noon), queue().map { it.getLong("atUnix") })
            assertFalse(why, presses.exists())
            Notifications.clear(c)
            Notifications.schedule(c, "a.test", JSONArray())
        }
    }

    /** Archie 119407, 1: neither file is in a backup (the exact lists: LogCutTest). The lock: the test above. */
    @Test
    fun neitherFileIsBackedUp() {
        for (rules in listOf("backup_rules", "data_extraction_rules")) assertFalse(rules, File("src/main/res/xml/$rules.xml").readText().contains("path=\"widget"))
    }
}
