package com.example.medtracker

import com.example.medtracker.WidgetList.Button
import com.example.medtracker.WidgetList.Kind
import com.example.medtracker.WidgetList.TakeState
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId

/** The Today widget's list grammar and frames (screens-meds-widget.html), from contract-shaped JSON (epic med-3p2h B). */
@RunWith(RobolectricTestRunner::class) // org.json only
@Config(sdk = [34], manifest = Config.NONE)
class WidgetListTest {
    private val zone = ZoneId.of("Europe/Berlin")
    private val mon = "2026-12-21"
    private val tue = "2026-12-22"

    private fun t(day: String, hm: String, z: ZoneId = zone) = LocalDateTime.parse("${day}T$hm:00").atZone(z).toEpochSecond()
    private fun dose(name: String, state: String = "open") = JSONObject().put("medId", "m-$name").put("name", name).put("state", state)
    private fun item(day: String, hm: String, vararg doses: JSONObject) = JSONObject().put("kind", "dose").put("slotUnix", t(day, hm))
        .put("url", "/?action=medication_confirm&ids=1&scheduled=2").put("doses", JSONArray(doses.toList()))
    private fun day(date: String, vararg items: JSONObject) = JSONObject().put("date", date).put("items", JSONArray(items.toList()))
    private fun list(made: Long, vararg days: JSONObject) = JSONObject().put("v", 1).put("generatedAtUnix", made).put("timeZone", zone.id)
        .put("rules", JSONObject().put("showBeforeSec", 7200).put("missedAfterSec", 300).put("logAfterSec", 14400).put("keepAfterSec", 7200))
        .put("days", JSONArray(days.toList()))
    private fun frame(list: JSONObject?, now: Long, z: ZoneId = zone, listHost: String? = "a.test", host: String? = "a.test",
                      takes: List<WidgetList.Take> = emptyList(), full: Boolean = false) =
        WidgetList.frame(list?.let { WidgetList.parse(it)!! }, listHost, host, now, z, takes, full)
    private fun take(day: String, slot: String, at: Long, state: TakeState, vararg names: String) =
        WidgetList.Take(t(day, slot), names.map { "m-$it" }, names.toList(), at * 1000, state)
    private fun WidgetList.Frame.buttons() = rows.map { it.button }
    private fun WidgetList.Frame.lines() = rows.map { "${it.names} | ${it.label} ${it.time}" }

    private val threeTaken = arrayOf(item(mon, "07:00", dose("A", "taken")), item(mon, "08:00", dose("B", "taken")), item(mon, "12:00", dose("C", "taken")))
    private val dueList = list(t(mon, "20:04"), day(mon, *threeTaken, item(mon, "20:00", dose("Candecor")), item(mon, "22:00", dose("Magnesium"))), day(tue))

    @Test
    fun wd1ADoseIsDue() {
        val f = frame(dueList, t(mon, "20:04"))
        assertEquals(Kind.ROWS, f.kind)
        assertEquals("3 of 5 doses", f.title)
        assertEquals("Updated 20:04", f.updated)
        assertEquals(listOf("Candecor | Due 20:00", "Magnesium | Next 22:00"), f.lines())
        assertFalse(f.rows[0].missed)
        assertEquals("Due turns Missed", t(mon, "20:05"), f.next)
        assertEquals("then the next slot is due", t(mon, "22:00"), frame(dueList, t(mon, "20:05")).next)
    }

    @Test
    fun wd3MissedAndDueOldestFirst() {
        val l = list(t(mon, "17:00"), day(mon, item(mon, "20:00", dose("Candecor")), item(mon, "18:00", dose("Metformin")), item(mon, "08:00", dose("A", "taken"))))
        val f = frame(l, t(mon, "20:04"))
        assertEquals(listOf("Metformin | Missed 18:00", "Candecor | Due 20:00"), f.lines())
        assertEquals(listOf(true, false), f.rows.map { it.missed })
        assertEquals("1 of 3 doses", f.title)
        assertEquals("Candecor turns Missed", t(mon, "20:05"), f.next)
        assertEquals("Metformin's Take turns into Log", t(mon, "22:00"), frame(l, t(mon, "20:05")).next)
        assertEquals("only midnight is left", t(tue, "00:00"), frame(l, t(mon, "22:00")).next)
        assertEquals("Missed starts at slot + 5 min", "Due", frame(l, t(mon, "18:05") - 1).rows[0].label)
        assertEquals("Missed", frame(l, t(mon, "18:05")).rows[0].label)
        assertEquals("a missed dose stays all day", "Metformin", frame(l, t(mon, "23:59")).rows[0].names)
    }

    @Test
    fun wd5OneRowPerTimeNamesOnlyTheOpenDoses() {
        val l = list(t(mon, "19:00"), day(mon,
            item(mon, "20:00", dose("Hydrochlorothiazide 12.5 mg"), dose("Done", "taken"), dose("Candecor"), dose("Metformin")),
            item(mon, "21:00", dose("Third")), item(mon, "22:00", dose("Magnesium glycinate 400 mg"))))
        val f = frame(l, t(mon, "20:01"))
        assertEquals("Hydrochlorothiazide 12.5 mg, Candecor, Metformin", f.rows[0].names)
        assertEquals(3, f.rows[0].meds)
        // +N on small, "N more" on medium: rows, one per time slot, due or upcoming.
        assertEquals(3, f.rows.size)
        assertEquals(t(mon, "20:05"), f.next)
        assertEquals("1 of 6 doses", f.title)
    }

    @Test
    fun wd6NothingUntilNamesNoMedicine() {
        val l = list(t(mon, "14:10"), day(mon, *threeTaken, item(mon, "20:00", dose("Candecor")), item(mon, "22:00", dose("Magnesium"))))
        val f = frame(l, t(mon, "14:10"))
        assertEquals(Kind.LATER, f.kind)
        assertEquals("Nothing until 20:00", f.title)
        assertEquals("3 of 5 doses taken", f.sub)
        assertTrue(f.rows.isEmpty())
        assertFalse(f.toString().contains("Candecor"))
        assertEquals("20:00 enters its window", t(mon, "18:00"), f.next)
        assertEquals(listOf("Candecor | Next 20:00"), frame(l, t(mon, "18:00")).lines())
    }

    @Test
    fun wd7AllDoneCarriesItsDate() {
        val done = list(t(mon, "22:03"), day(mon, *threeTaken, item(mon, "20:00", dose("D", "taken"), dose("E", "taken"))), day(tue, item(tue, "08:00", dose("A"))))
        val f = frame(done, t(mon, "22:03"))
        assertEquals(Kind.DONE, f.kind)
        assertEquals("All done today", f.title)
        assertEquals("Mon 21 Dec · 5 taken", f.sub)
        assertEquals("midnight", t(tue, "00:00"), f.next)
        val skipped = list(t(mon, "22:03"), day(mon, *threeTaken, item(mon, "20:00", dose("D", "taken"), dose("E", "skipped"))))
        assertEquals("Mon 21 Dec · 4 taken · 1 skipped", frame(skipped, t(mon, "22:03")).sub)
        assertEquals("Mon 21 Dec · 1 skipped", frame(list(t(mon, "09:00"), day(mon, item(mon, "08:00", dose("A", "skipped")))), t(mon, "09:00")).sub)
        // Redrawn after midnight: the new day's own frame, never yesterday's "All done".
        val after = frame(done, t(tue, "00:00"))
        assertEquals("Nothing until 08:00", after.title)
        assertEquals("0 of 1 dose taken", after.sub)
        assertEquals("Updated 21 Dec 22:03", after.updated)
        assertEquals("not covered after midnight", Kind.STALE, frame(skipped, t(tue, "00:00")).kind)
    }

    @Test
    fun wd8NothingPlannedCarriesItsDate() {
        val l = list(t(mon, "09:12"), day(mon), day(tue))
        val f = frame(l, t(mon, "09:12"))
        assertEquals(Kind.EMPTY, f.kind)
        assertEquals("Nothing planned today", f.title)
        assertEquals("Mon 21 Dec", f.sub)
        assertEquals("Updated 09:12", f.updated)
        assertEquals(t(tue, "00:00"), f.next)
        val after = frame(l, t(tue, "00:01"))
        assertEquals("redrawn after midnight", "Tue 22 Dec", after.sub)
        assertEquals("Updated 21 Dec 09:12", after.updated)
    }

    @Test
    fun wd9OutOfDateHasNoNameAndNoCount() {
        for (f in listOf(frame(dueList, t("2026-12-28", "20:04")), frame(dueList, t(mon, "20:04"), ZoneId.of("Asia/Tokyo")))) {
            assertEquals(Kind.STALE, f.kind)
            assertEquals("Open the app to see today's doses", f.title)
            assertEquals("This list is out of date", f.sub)
            assertTrue(f.rows.isEmpty())
            assertFalse(f.toString().contains("Candecor") || f.toString().contains("of 5"))
            assertNull("only the app or a set clock changes it", f.next)
        }
        assertEquals("Updated 21 Dec", frame(dueList, t("2026-12-28", "20:04")).updated)
        // Another zone, the same day there too: the time in the phone's zone.
        assertEquals("Updated 19:04", frame(dueList, t(mon, "20:04"), ZoneId.of("Europe/London")).updated)
    }

    /** A vault with its own zone (nearly every list): the phone's zone changes nothing on the widget. */
    @Test
    fun aFixedZoneListIsDrawnInItsOwnZoneWhereverThePhoneIs() {
        // Kiritimati (+14) is a day ahead of Berlin at 20:04, Honolulu (-10) a day behind it at 08:00.
        val l = list(t(mon, "20:04"), day(mon, item(mon, "08:00", dose("A")), item(mon, "20:00", dose("Candecor")), item(mon, "23:30", dose("Late"))),
            day(tue, item(tue, "08:00", dose("B")))).put("fixedZone", true)
        for (now in listOf("08:00", "20:04", "23:59").map { t(mon, it) } + listOf("00:00", "03:29", "03:30", "09:00").map { t(tue, it) }) {
            val home = frame(l, now)
            assertTrue("$now", home.kind != Kind.STALE)
            for (away in listOf("Pacific/Kiritimati", "Pacific/Honolulu", "UTC")) assertEquals("$now $away", home, frame(l, now, ZoneId.of(away)))
        }
        val away = ZoneId.of("Pacific/Kiritimati")
        val f = frame(l, t(mon, "20:04"), away)
        assertEquals(listOf("A | Missed 08:00", "Candecor | Due 20:00"), f.lines())
        assertEquals("the list's zone too", "Updated 20:04", f.updated)
        val quiet = list(t(mon, "20:04"), day(mon, item(mon, "20:00", dose("A", "taken"))), day(tue)).put("fixedZone", true)
        assertEquals("the redraw is at the list's midnight", t(tue, "00:00"), frame(quiet, t(mon, "20:04"), away).next)
        assertEquals("Mon 21 Dec · 1 taken", frame(quiet, t(mon, "23:59"), away).sub)
        assertEquals("Tue 22 Dec", frame(quiet, t(tue, "00:00"), away).sub)
        // Not covered in the list's own zone: out of date, its time in that zone too.
        val old = frame(list(t(mon, "20:04"), day("2026-12-20")).put("fixedZone", true), t(mon, "20:04"), away)
        assertEquals(Kind.STALE, old.kind)
        assertEquals("Updated 20:04", old.updated)
    }

    @Test
    fun aFixedZoneClockChangeDayEndsAtItsOwnMidnight() {
        // Berlin: 23 hours on 2026-03-29, 25 on 2026-10-25. The phone's zone has no clock change.
        for ((date, next, hours) in listOf(Triple("2026-03-29", "2026-03-30", 23), Triple("2026-10-25", "2026-10-26", 25))) {
            assertEquals(hours * 3600L, t(next, "00:00") - t(date, "00:00"))
            val l = list(t(date, "10:00"), day(date, item(date, "09:00", dose("A", "taken")), item(date, "20:00", dose("B")))).put("fixedZone", true)
            val tokyo = ZoneId.of("Asia/Tokyo")
            assertEquals("Nothing until 20:00", frame(l, t(date, "10:00"), tokyo).title)
            assertEquals(listOf("B | Missed 20:00"), frame(l, t(next, "00:00") - 1, tokyo).lines())
            assertEquals(t(next, "00:00"), frame(l, t(date, "21:00"), tokyo).next)
        }
    }

    @Test
    fun aFixedZoneAndroidDoesNotKnowIsOutOfDate() {
        val f = frame(JSONObject(dueList.toString()).put("timeZone", "Not/AZone").put("fixedZone", true), t(mon, "20:04"))
        assertEquals(Kind.STALE, f.kind)
        assertFalse(f.toString().contains("Candecor"))
        assertEquals("false is the same as no field", Kind.STALE,
            frame(JSONObject(dueList.toString()).put("fixedZone", false), t(mon, "20:04"), ZoneId.of("Asia/Tokyo")).kind)
    }

    /** A dose logged ahead comes on its day with its real state. */
    @Test
    fun aLaterDaysTakenDoseIsNeverOfferedAndCountsOnItsDay() {
        val l = list(t(mon, "22:00"), day(mon, item(mon, "20:00", dose("A", "taken"))),
            day(tue, item(tue, "00:30", dose("Ahead", "taken"), dose("Open")), item(tue, "01:00", dose("Skipped", "skipped")))).put("fixedZone", true)
        val f = frame(l, t(mon, "23:30"))
        assertEquals(listOf("Open | Next 00:30"), f.lines())
        assertEquals("tomorrow's do not count today", "1 of 1 dose", f.title)
        assertEquals("1 of 3 doses", frame(l, t(tue, "00:30")).title)
        val all = list(t(mon, "22:00"), day(mon, item(mon, "20:00", dose("A", "taken"))), day(tue, item(tue, "00:30", dose("Ahead", "taken")))).put("fixedZone", true)
        assertEquals("Mon 21 Dec · 1 taken", frame(all, t(mon, "23:30")).sub)
        assertEquals("All done today", frame(all, t(tue, "09:00")).title)
        assertEquals("Tue 22 Dec · 1 taken", frame(all, t(tue, "09:00")).sub)
    }

    @Test
    fun sameZoneUnderAnotherNameIsNotAZoneChange() {
        assertTrue(WidgetList.sameZone("Asia/Calcutta", ZoneId.of("Asia/Kolkata")))
        assertTrue(WidgetList.sameZone("UTC", ZoneId.of("Etc/UTC")))
        assertFalse(WidgetList.sameZone("Europe/Berlin", ZoneId.of("Europe/London")))
        assertFalse(WidgetList.sameZone("Not/AZone", zone))
    }

    @Test
    fun wd10NoListOrAnotherVaultsList() {
        val now = t(mon, "20:04")
        for (f in listOf(frame(dueList, now, host = null), frame(null, now, listHost = null, host = null))) {
            assertEquals(WidgetList.Frame(Kind.SIGNED_OUT, "Open Med Tracker", "No doses on this phone"), f)
        }
        // The page read the medicines and there are none (bd med-3p2h.12); a day without a dose is not that.
        assertEquals(WidgetList.Frame(Kind.SIGNED_OUT, "Open Med Tracker", "No doses on this phone"), frame(list(now), now))
        assertEquals(Kind.NO_LIST, frame(list(now), now, listHost = "b.test").kind)
        assertEquals("Nothing planned today", frame(list(now, day(mon), day(tue)), now).title)
        // Set up, but a full phone could not keep the list: not "No doses", and no name, also with a Take waiting.
        val waiting = listOf(take(mon, "20:00", now, TakeState.WAITING, "Candecor"))
        for (f in listOf(frame(null, now), frame(null, now, takes = waiting), frame(dueList, now, listHost = "b.test"), frame(dueList, now, listHost = null))) {
            assertEquals(WidgetList.Frame(Kind.NO_LIST, "Open the app to see today's doses"), f)
        }
    }

    @Test
    fun takeFromTheSlotOnAndLogAfterFourHoursOrWithoutRoom() {
        val l = list(t(mon, "17:00"), day(mon, item(mon, "18:00", dose("Metformin"), dose("Done", "taken"), dose("Omega")), item(mon, "20:00", dose("Candecor"))), day(tue))
        assertEquals("not before its time", listOf(Button.TAKE, Button.NONE), frame(l, t(mon, "20:00") - 1).buttons())
        val f = frame(l, t(mon, "20:00"))
        assertEquals(listOf(Button.TAKE, Button.TAKE), f.buttons())
        assertEquals("the open doses only", listOf("m-Metformin", "m-Omega"), f.rows[0].medIds)
        assertEquals(t(mon, "18:00"), f.rows[0].slotUnix)
        assertEquals("/?action=medication_confirm&ids=1&scheduled=2", f.rows[0].url)
        assertEquals(listOf(Button.TAKE, Button.TAKE), frame(l, t(mon, "22:00") - 1).buttons())
        assertEquals(listOf(Button.LOG, Button.TAKE), frame(l, t(mon, "22:00")).buttons())
        assertEquals(listOf(Button.LOG, Button.LOG), frame(l, t(mon, "20:00"), full = true).buttons())
        assertEquals("nothing to log yet", Button.NONE, frame(l, t(mon, "19:00"), full = true).buttons()[1])
    }

    @Test
    fun wd2ATakeCountsAtOnceAndItsRowLeavesAfterTheMinute() {
        val at = t(mon, "20:04") + 30
        val f = frame(dueList, at, takes = listOf(take(mon, "20:00", at, TakeState.UNDO, "Candecor")))
        assertEquals("4 of 5 doses", f.title)
        assertEquals(listOf("Candecor | Taken 20:04", "Magnesium | Next 22:00"), f.lines())
        assertEquals(listOf(Button.UNDO, Button.NONE), f.buttons())
        assertEquals("the end of the minute", at + 60, f.next)
        val stored = listOf(take(mon, "20:00", at, TakeState.STORED, "Candecor"))
        val g = frame(dueList, at + 60, takes = stored)
        assertEquals("4 of 5 doses", g.title)
        assertEquals(listOf("Magnesium | Next 22:00"), g.lines())
        val last = list(t(mon, "20:04"), day(mon, *threeTaken, item(mon, "20:00", dose("Candecor"))))
        assertEquals("All done today", frame(last, at + 60, takes = stored).title)
        assertEquals("Mon 21 Dec · 4 taken", frame(last, at + 60, takes = stored).sub)
        val later = list(t(mon, "20:04"), day(mon, item(mon, "20:00", dose("Candecor")), item(mon, "23:30", dose("Late"))))
        assertEquals("Nothing until 23:30", frame(later, at + 60, takes = stored).title)
        assertEquals("1 of 2 doses taken", frame(later, at + 60, takes = stored).sub)
        // A list that has the dose taken decides: counted once.
        val known = list(at + 5, day(mon, *threeTaken, item(mon, "20:00", dose("Candecor", "taken"))))
        assertEquals("Mon 21 Dec · 4 taken", frame(known, at + 60, takes = stored).sub)
    }

    @Test
    fun aTakeOfSomeDosesOfATimeLeavesTheOthersOpen() {
        val at = t(mon, "20:04")
        val l = list(at, day(mon, item(mon, "20:00", dose("A"), dose("B"), dose("C"))))
        val f = frame(l, at, takes = listOf(take(mon, "20:00", at, TakeState.UNDO, "A", "B"), take(mon, "20:00", at, TakeState.STORED, "B")))
        assertEquals("a queued Take cannot be undone", setOf("C | Due 20:00", "A | Taken 20:04"), f.lines().toSet())
        assertEquals("2 of 3 doses", f.title)
        assertEquals(listOf("m-C"), f.rows.single { it.button == Button.TAKE }.medIds)
    }

    /** Iris 119270: a Take a full phone could not queue stays, whatever the time, and the day is never "done". */
    @Test
    fun aWaitingTakeStaysPastMidnightAndIsNeverAllDone() {
        val waiting = listOf(take(mon, "20:00", t(mon, "20:06"), TakeState.WAITING, "Candecor"))
        val l = list(t(mon, "17:00"), day(mon, item(mon, "18:30", dose("Missed")), item(mon, "20:00", dose("Candecor")), item(mon, "22:00", dose("Magnesium"))),
            day(tue, item(tue, "08:00", dose("B", "taken"))), day("2026-12-23"))
        val f = frame(l, t(mon, "22:01"), takes = waiting)
        assertEquals("after missed, before due", listOf("Missed | Missed 18:30", "Candecor | Taken 20:06", "Magnesium | Due 22:00"), f.lines())
        assertEquals(listOf(false, true, false), f.rows.map { it.waiting })
        assertEquals("no Undo", Button.NONE, f.rows[1].button)
        assertEquals("before next", listOf("Candecor | Taken 20:06", "Magnesium | Next 22:00"),
            frame(list(t(mon, "19:00"), day(mon, item(mon, "20:00", dose("Candecor")), item(mon, "22:00", dose("Magnesium")))), t(mon, "20:08"), takes = waiting).lines())
        // Alone, on its own day, past midnight and its four hours, and on a day with nothing planned.
        val only = list(t(mon, "20:00"), day(mon, item(mon, "20:00", dose("Candecor"))), day(tue, item(tue, "08:00", dose("B", "taken"))), day("2026-12-23"))
        for ((now, time) in listOf(t(mon, "20:08") to "20:06", t(tue, "09:00") to "Mon 20:06", t("2026-12-23", "09:00") to "Mon 20:06")) {
            val g = frame(only, now, takes = waiting)
            assertEquals(Kind.ROWS, g.kind)
            assertEquals(listOf("Candecor | Taken $time"), g.lines())
        }
        assertEquals("once stored it is done", Kind.DONE, frame(only, t(mon, "20:08"), takes = listOf(waiting[0].copy(state = TakeState.STORED))).kind)
    }

    @Test
    fun aFixedZoneListsLaterDayAndLogLimitFollowItsZone() {
        val l = list(t(mon, "23:31"), day(mon, item(mon, "23:30", dose("Late")), item(mon, "23:00", dose("Candecor"))), day(tue)).put("fixedZone", true)
        val takes = listOf(take(mon, "23:00", t(mon, "23:32"), TakeState.WAITING, "Candecor"))
        for (phone in listOf(zone.id, "Pacific/Kiritimati", "Pacific/Honolulu")) {
            val z = ZoneId.of(phone)
            assertEquals(listOf("Late | Due 23:30", "Candecor | Taken 23:32"), frame(l, t(mon, "23:33"), z, takes = takes).lines().sorted().reversed())
            val f = frame(l, t(tue, "03:29"), z, takes = takes)
            assertEquals(phone, listOf("Late | Missed Mon 23:30", "Candecor | Taken Mon 23:32"), f.lines())
            assertEquals(phone, listOf(Button.TAKE, Button.NONE), f.buttons())
            assertEquals("its four hours are over", listOf("Candecor | Taken Mon 23:32"), frame(l, t(tue, "03:30"), z, takes = takes).lines())
            assertEquals("Log at the same moment", Button.LOG,
                frame(list(t(mon, "09:00"), day(mon, item(mon, "08:00", dose("A")))).put("fixedZone", true), t(mon, "12:00"), z).buttons().single())
        }
    }

    @Test
    fun wd16LateDoseStaysFourHoursPastMidnight() {
        val l = list(t(mon, "23:10"), day(mon, item(mon, "23:30", dose("Magnesium"))), day(tue, item(tue, "01:30", dose("Candecor")), item(tue, "12:00", dose("A"), dose("B"), dose("C"), dose("D"))))
        val f = frame(l, t(tue, "01:00"))
        assertEquals(listOf("Magnesium | Missed Mon 23:30", "Candecor | Next 01:30"), f.lines())
        assertEquals("the new day's count", "0 of 5 doses", f.title)
        assertEquals("Updated 21 Dec 23:10", f.updated)
        assertEquals(t(tue, "01:30"), f.next)
        assertEquals("the late dose leaves next", t(tue, "03:30"), frame(l, t(tue, "02:00")).next)
        assertEquals(2, frame(l, t(tue, "03:30") - 1).rows.size)
        assertEquals("gone at 03:30", listOf("Candecor | Missed 01:30"), frame(l, t(tue, "03:30")).lines())
        assertEquals("an earlier dose leaves with its day", emptyList<String>(),
            frame(list(t(mon, "19:00"), day(mon, item(mon, "18:00", dose("A"))), day(tue)), t(tue, "00:00")).lines())
        val other = frame(list(t(mon, "23:10"), day(mon, item(mon, "23:30", dose("Magnesium"))), day(tue)), t(tue, "01:00"))
        assertEquals("No doses today", other.title)
        assertEquals("before midnight the next day's early dose shows too", listOf("Magnesium | Due 23:30", "Candecor | Next 01:30"), frame(l, t(mon, "23:31")).lines())
    }

    @Test
    fun dayEndsAtLocalMidnightOnAClockChangeDay() {
        // 2026-10-25: 25 hours in Berlin.
        val l = list(t("2026-10-25", "10:00"), day("2026-10-25", item("2026-10-25", "09:00", dose("A", "taken"))))
        assertEquals(t("2026-10-26", "00:00"), frame(l, t("2026-10-25", "10:00")).next)
        assertEquals(25 * 3600L, t("2026-10-26", "00:00") - t("2026-10-25", "00:00"))
    }

    @Test
    fun grammarKeepsAValidListAndSkipsUnknownKinds() {
        val plan = WidgetList.parse(list(5, day(mon,
            JSONObject().put("kind", "workout").put("atUnix", 7).put("name", "Push day").put("state", "open").put("url", "/?tab=workouts"),
            item(mon, "08:00", dose("A")).put("url", "https://evil.example/?tab=today"))))!!
        assertEquals(LocalDate.parse(mon), plan.days.single().date)
        val only = plan.days.single().items.single()
        assertEquals("a url outside the allowlist falls back, like a reminder row's", ReminderPath.FALLBACK, only.url)
        assertEquals("m-A", only.doses.single().medId)
        assertEquals(7200L, plan.showBefore)
        assertEquals("the stored form reads back the same", plan, WidgetList.parse(JSONObject(plan.json().toString())))
        assertFalse(plan.fixedZone)
        val fixed = plan.copy(fixedZone = true)
        assertEquals("the fixed zone too", fixed, WidgetList.parse(JSONObject(fixed.json().toString())))
    }

    @Test
    fun aDoseSoonAfterMidnightShowsBeforeMidnight() {
        // The two-hour window is the item's own, whatever its day (bead: from showBeforeSec before its time).
        val f = frame(list(t(mon, "22:00"), day(mon), day(tue, item(tue, "00:30", dose("Candecor")))), t(mon, "23:00"))
        assertEquals(listOf("Candecor | Next 00:30"), f.lines())
        assertEquals("No doses today", f.title)
        assertEquals(t(tue, "00:00"), f.next)
    }

    @Test
    fun anyBreachRefusesTheWholeList() {
        val x = "x"
        fun one(change: JSONObject.() -> Unit) = list(5, day(mon, item(mon, "08:00", dose("ok")), item(mon, "09:00", dose("A").apply(change))))
        fun slot(change: JSONObject.() -> Unit) = list(5, day(mon, item(mon, "09:00", dose("A")).apply(change)))
        fun top(change: JSONObject.() -> Unit) = list(5, day(mon, item(mon, "09:00", dose("A")))).apply(change)
        assertNotNull(WidgetList.parse(top {}))
        assertNotNull("limits are inclusive", WidgetList.parse(one { put("name", x.repeat(120)).put("medId", x.repeat(64)) }))
        val bad = mapOf(
            "v 2" to top { put("v", 2) }, "v text" to top { put("v", "1") }, "no v" to top { remove("v") },
            "no generatedAt" to top { remove("generatedAtUnix") }, "text generatedAt" to top { put("generatedAtUnix", "5") },
            "fractional generatedAt" to top { put("generatedAtUnix", 5.5) }, "negative generatedAt" to top { put("generatedAtUnix", -1) },
            "empty zone" to top { put("timeZone", "") }, "long zone" to top { put("timeZone", x.repeat(65)) },
            "text fixedZone" to top { put("fixedZone", "true") }, "number fixedZone" to top { put("fixedZone", 1) },
            "null fixedZone" to top { put("fixedZone", JSONObject.NULL) },
            "no rules" to top { remove("rules") }, "missing rule" to top { getJSONObject("rules").remove("keepAfterSec") },
            "text rule" to top { getJSONObject("rules").put("showBeforeSec", "7200") },
            "no days" to top { remove("days") }, "9 days" to list(5, *Array(9) { day(mon) }), "day not an object" to top { getJSONArray("days").put(3) },
            "bad date" to list(5, day("2026-02-30")), "date form" to list(5, day("21.12.2026")),
            "65 items" to list(5, day(mon, *Array(65) { item(mon, "08:00", dose("A")) })),
            "21 doses" to list(5, day(mon, item(mon, "08:00", *Array(21) { dose("A$it") }))),
            "no doses" to list(5, day(mon, item(mon, "08:00"))),
            "no kind" to slot { remove("kind") }, "no slot" to slot { remove("slotUnix") }, "slot past year 9999" to slot { put("slotUnix", Long.MAX_VALUE) },
            "empty name" to one { put("name", "") }, "long name" to one { put("name", x.repeat(121)) }, "name number" to one { put("name", 7) },
            "empty medId" to one { put("medId", "") }, "long medId" to one { put("medId", x.repeat(65)) },
            "state" to one { put("state", "snoozed") }, "no state" to one { remove("state") },
        )
        for ((why, l) in bad) assertNull(why, WidgetList.parse(l))
        assertNull(WidgetList.parse(null))
    }

    @Test
    fun rowsNeedMoreHeightWithLargeText() {
        assertTrue("4 x 2 holds two rows", TodayWidget.height(2, 1f) <= 176f)
        assertTrue("and not three", TodayWidget.height(3, 1f) > 176f)
        assertTrue("large text: one row", TodayWidget.height(2, 2f) > 176f)
    }
}
