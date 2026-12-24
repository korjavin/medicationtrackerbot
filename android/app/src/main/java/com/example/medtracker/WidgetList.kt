package com.example.medtracker

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * The Today widget's list (bridge contract v1, epic med-3p2h B) and what it shows at a given moment
 * (screens-meds-widget.html WD1-WD10, WD16). No Android UI types, no clock and no storage in here:
 * [TodayWidget] owns those, WidgetListTest runs this on the JVM.
 */
object WidgetList {
    const val MAX_DAYS = 8
    const val MAX_ITEMS = 64
    const val MAX_DOSES = 20
    /** Year 9999: any later "time" is not one, and sums of two stay far from overflow. */
    private const val MAX_UNIX = 253_402_300_799L

    data class Dose(val medId: String, val name: String, val state: String)
    /** One planned time. [url] is the page's take-sheet link, already through ReminderPath.sanitize. */
    data class Item(val slotUnix: Long, val url: String, val doses: List<Dose>) {
        val open get() = doses.filter { it.state == "open" }
    }
    data class Day(val date: LocalDate, val items: List<Item>)
    data class Plan(
        val generatedAt: Long, val timeZone: String,
        /** The vault's own zone, not the phone's: the frame is drawn in it wherever the phone is. */
        val fixedZone: Boolean,
        val showBefore: Long, val missedAfter: Long, val logAfter: Long, val keepAfter: Long, val days: List<Day>,
    ) {
        /** What is stored: the fields and kinds this shell knows, never the page's JSON as it came. [parse] reads it back. */
        fun json(): JSONObject = JSONObject().put("v", 1).put("generatedAtUnix", generatedAt).put("timeZone", timeZone)
            .put("fixedZone", fixedZone)
            .put("rules", JSONObject().put("showBeforeSec", showBefore).put("missedAfterSec", missedAfter)
                .put("logAfterSec", logAfter).put("keepAfterSec", keepAfter))
            .put("days", JSONArray(days.map { d ->
                JSONObject().put("date", d.date.toString()).put("items", JSONArray(d.items.map { i ->
                    JSONObject().put("kind", "dose").put("slotUnix", i.slotUnix).put("url", i.url).put("doses", JSONArray(i.doses.map {
                        JSONObject().put("medId", it.medId).put("name", it.name).put("state", it.state)
                    }))
                }))
            }))
    }

    /** The whole list, or null on any breach of the grammar. Never log why with a value from it. */
    fun parse(o: JSONObject?): Plan? = runCatching {
        require(o!!.opt("v") == 1)
        val rules = o.getJSONObject("rules")
        Plan(
            unix(o, "generatedAtUnix"), text(o, "timeZone", 64),
            if (o.has("fixedZone")) o.get("fixedZone") as Boolean else false,
            unix(rules, "showBeforeSec"), unix(rules, "missedAfterSec"), unix(rules, "logAfterSec"), unix(rules, "keepAfterSec"),
            objects(o.getJSONArray("days"), MAX_DAYS).map { d ->
                // A kind this shell does not know is skipped, not a breach.
                Day(LocalDate.parse(text(d, "date", 10)), objects(d.getJSONArray("items"), MAX_ITEMS)
                    .filter { text(it, "kind", 64) == "dose" }.map(::item))
            },
        )
    }.getOrNull()

    private fun item(o: JSONObject) = Item(
        unix(o, "slotUnix"), ReminderPath.sanitize(o.opt("url") as? String),
        objects(o.getJSONArray("doses"), MAX_DOSES).map { d ->
            Dose(text(d, "medId", 64), text(d, "name", 120), text(d, "state", 16).also { require(it in setOf("open", "taken", "skipped")) })
        }.also { require(it.isNotEmpty()) },
    )

    /** opt + type checks: org.json's getters would coerce "5", 5.5 or a number into a name. */
    private fun unix(o: JSONObject, key: String): Long {
        val v = o.opt(key)
        require(v is Int || v is Long)
        return (v as Number).toLong().also { require(it in 0..MAX_UNIX) }
    }
    private fun text(o: JSONObject, key: String, max: Int) = (o.opt(key) as String).also { require(it.length in 1..max) }
    private fun objects(a: JSONArray, max: Int): List<JSONObject> {
        require(a.length() <= max)
        return (0 until a.length()).map { a.getJSONObject(it) }
    }

    enum class Kind { ROWS, LATER, DONE, EMPTY, STALE, SIGNED_OUT }

    /** One planned time on the widget: "Candecor", "Due" / "Next" / "Missed", "20:00" ("Mon 23:30" once its day is over). */
    data class Row(val names: String, val label: String, val time: String, val meds: Int) {
        val missed get() = label == "Missed"
    }

    /**
     * [title] is the count line on ROWS, else the message. [next] (unix) is when this frame stops being
     * true by the clock alone; null when only the app, a new time zone or a set clock can change it.
     */
    data class Frame(
        val kind: Kind, val title: String, val sub: String? = null, val updated: String? = null,
        val rows: List<Row> = emptyList(), val next: Long? = null,
    )

    private val HM = DateTimeFormatter.ofPattern("HH:mm", Locale.ENGLISH)
    private val DAY_HM = DateTimeFormatter.ofPattern("EEE HH:mm", Locale.ENGLISH)
    private val DATE = DateTimeFormatter.ofPattern("d MMM", Locale.ENGLISH)
    private val DAY_DATE = DateTimeFormatter.ofPattern("EEE d MMM", Locale.ENGLISH)

    /**
     * [listHost]: the vault the list came from; [host]: the vault the shell has open (Notifications.host).
     * [phone]: the phone's zone. A list with fixedZone uses its own for everything instead (which day is
     * today, midnight, every time shown); without it the two must agree, or the list is out of date.
     */
    fun frame(plan: Plan?, listHost: String?, host: String?, now: Long, phone: ZoneId): Frame {
        if (plan == null || host == null || listHost != host) {
            return Frame(Kind.SIGNED_OUT, "Open Med Tracker", "No doses on this phone")
        }
        val own = if (plan.fixedZone) runCatching { ZoneId.of(plan.timeZone) }.getOrNull() else phone.takeIf { sameZone(plan.timeZone, it) }
        val zone = own ?: phone
        fun at(unix: Long) = Instant.ofEpochSecond(unix).atZone(zone)
        val today = at(now).toLocalDate()
        val made = at(plan.generatedAt)
        val fresh = made.toLocalDate() == today
        val day = plan.days.firstOrNull { it.date == today }
        if (day == null || own == null) {
            return Frame(Kind.STALE, "Open the app to see today's doses", "This list is out of date", "Updated ${made.format(if (fresh) HM else DATE)}")
        }
        fun endOf(date: LocalDate) = date.plusDays(1).atStartOfDay(zone).toEpochSecond()

        // Every planned time with an open dose, and when it leaves: its own day's end or slot + logAfter, the later (WD16).
        val open = plan.days.flatMap { d ->
            d.items.filter { it.open.isNotEmpty() }.map { it to maxOf(endOf(d.date), it.slotUnix + plan.logAfter) }
        }.sortedBy { it.first.slotUnix }
        val next = (open.flatMap { (i, end) -> listOf(i.slotUnix - plan.showBefore, i.slotUnix, i.slotUnix + plan.missedAfter, end) } + endOf(today))
            .filter { it > now }.min()
        val updated = "Updated " + (if (fresh) "" else made.format(DATE) + " ") + made.format(HM)

        val doses = day.items.flatMap { it.doses }
        val taken = doses.count { it.state == "taken" }
        val skipped = doses.count { it.state == "skipped" }
        val count = "$taken of ${doses.size} ${if (doses.size == 1) "dose" else "doses"}"

        val rows = open.filter { (i, end) -> now >= i.slotUnix - plan.showBefore && now < end }.map { (i, _) ->
            val slot = at(i.slotUnix)
            Row(
                i.open.joinToString(", ") { it.name },
                when {
                    now < i.slotUnix -> "Next"
                    now < i.slotUnix + plan.missedAfter -> "Due"
                    else -> "Missed"
                },
                slot.format(if (slot.toLocalDate() < today) DAY_HM else HM), i.open.size,
            )
        }
        val later = day.items.filter { it.open.isNotEmpty() }.minOfOrNull { it.slotUnix }
        return when {
            rows.isNotEmpty() -> Frame(Kind.ROWS, if (doses.isEmpty()) "No doses today" else count, null, updated, rows, next)
            // No row, so today's open doses are all still ahead of their window.
            later != null -> Frame(Kind.LATER, "Nothing until ${at(later).format(HM)}", "$count taken", updated, next = next)
            // WD7 / WD8 name their date: a frame Android redraws late must not read as the new day's.
            doses.isEmpty() -> Frame(Kind.EMPTY, "Nothing planned today", today.format(DAY_DATE), updated, next = next)
            else -> Frame(Kind.DONE, "All done today", (listOf(today.format(DAY_DATE)) +
                listOf(taken to "taken", skipped to "skipped").filter { it.first > 0 }.map { "${it.first} ${it.second}" }).joinToString(" · "),
                updated, next = next)
        }
    }

    /**
     * By rules, not by name: the page's engine and Android may call one zone Asia/Calcutta and
     * Asia/Kolkata. An id Java does not know is another zone.
     */
    internal fun sameZone(id: String, zone: ZoneId): Boolean =
        id == zone.id || runCatching { ZoneId.of(id).rules == zone.rules }.getOrDefault(false)
}
