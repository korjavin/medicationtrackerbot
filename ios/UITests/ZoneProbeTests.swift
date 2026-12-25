import Darwin
import XCTest

/// THROWAWAY (bd med-lqu0): the phone's zone changes while the app waits in
/// memory, a dose is marked, the app restarts, and a dose of the new zone
/// really rings (QA Ring). "Open" opens the app then; "TakeOnReminder" presses
/// Take on the reminder first. Records what the page, the list and the
/// reminders say at every step and judges nothing: read the ZONE lines, the
/// JSON, the pictures, and the ZONE SUMMARY table at the end. A step that
/// could not be read says "not measured".
/// The page half is ios/qa/zone-probe.js, the zone is changed by ios/qa/zone-helper.sh.
@MainActor
final class ZoneProbeTests: XCTestCase {
    private lazy var app = XCUIApplication()
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private var flow = ""
    private var asked = 0
    private var persisted = false
    private let berlin = "Europe/Berlin", newYork = "America/New_York"

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = true
        MainActor.assumeIsolated { QA.reset() }
    }

    func testBerlinToNewYorkOpen() { run("west-open", berlin, newYork, press: false) }
    func testBerlinToNewYorkTakeOnReminder() { run("west-take", berlin, newYork, press: true) }
    func testNewYorkToBerlinOpen() { run("east-open", newYork, berlin, press: false) }
    func testNewYorkToBerlinTakeOnReminder() { run("east-take", newYork, berlin, press: true) }

    /// QA Second taken at home before the flight, QA Early marked after it.
    func testBerlinToNewYorkTakenAtHome() { run("west-taken-home", berlin, newYork, press: false, takeAtHome: true) }

    /// As west-take, but the app has really ended before the reminder comes: iOS
    /// starts it in the background for the press. West, QA Early stays open.
    func testBerlinToNewYorkEndedTakeOnReminder() { run("west-ended-take", berlin, newYork, press: true, ended: true) }

    /// A medicine changed shortly before the flight (CHANGED in ios/qa/zone-probe.js).
    func testChangedBerlinToNewYork() { changed("changed-west", berlin, newYork) }
    func testChangedNewYorkToBerlin() { changed("changed-east", newYork, berlin) }

    private func changed(_ name: String, _ home: String, _ away: String) {
        flow = name
        defer { app.terminate() }
        guard start(home) else { return }
        openTimeline()
        Thread.sleep(forTimeInterval: 5)
        record("0-home", fresh())
        shot("0-home")
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 20)
        helper("set", away, step: "1-after-change")
        Thread.sleep(forTimeInterval: 5)
        app.activate()
        record("2-back-now", since(Date(), 20, list: false))
        Thread.sleep(forTimeInterval: 10)
        shot("2-back-10s")
        record("2-back-16s", fresh())
        shot("2-back-16s")
        app.terminate()
        Thread.sleep(forTimeInterval: 2)
        launch()
        _ = ready()
        Thread.sleep(forTimeInterval: 8)
        openTimeline()
        record("4-restart-10s", fresh())
        shot("4-restart-timeline")
    }

    // MARK: The part zone-clock: the Mac's clock moves (zone-helper.sh clock)

    /// Webb's case: 20:00 daily in Berlin, changed on 6 January 08:30 to 08:00 and
    /// 20:00, New York from 13:00 on. Take only on reminders. Times are UTC.
    func testClockChangedMedicine() {
        flow = "clock-changed"
        defer { app.terminate() }
        clock("2027-01-06T07:20:00Z")
        guard start(berlin) else { return }
        openTimeline()
        record("0-before", fresh())
        clock("2027-01-06T07:30:05Z") // 08:30 in Berlin: the page changes the medicine
        _ = page(30) { $0["changed"] is [String: Any] }
        Thread.sleep(forTimeInterval: 8)
        record("0-home", fresh())
        shot("0-home")
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 20)
        clock("2027-01-06T18:00:00Z")
        helper("set", newYork, step: "1-new-york")
        Thread.sleep(forTimeInterval: 3)
        look("1-1300")
        stop("2-1400", "2027-01-06T18:59:40Z", rings: false)
        stop("3-2000", "2027-01-07T00:59:40Z", rings: true)
        stop("4-0200", "2027-01-07T06:59:40Z", rings: false)
        stop("5-0800", "2027-01-07T12:59:40Z", rings: true)
        reopen("6-reopened")
    }

    /// A dose missed at home (17:34) and moved by Berlin - New York - Berlin
    /// within half a minute: the planned hour 23:34, Take, and the day after.
    func testClockMovedDose() {
        flow = "clock-moved"
        defer { app.terminate() }
        clock("2027-01-08T18:36:00Z")
        guard start(berlin) else { return }
        openTimeline()
        record("0-home", fresh())
        for (i, to) in [newYork, berlin].enumerated() {
            helper("flip", to, step: "\(i + 1)")
            Thread.sleep(forTimeInterval: 15)
            record("\(i + 1)-15s", page(2) { _ in true })
            shot("\(i + 1)-15s")
        }
        Thread.sleep(forTimeInterval: 5)
        record("3-before-ring", fresh())
        XCUIDevice.shared.press(.home)
        stop("4-ring", "2027-01-08T22:33:40Z", rings: true, lookFirst: true)
        stop("5-repeat", "2027-01-08T23:33:40Z", rings: false)
        stop("6-next-day", "2027-01-09T16:33:40Z", rings: true)
        stop("7-next-night", "2027-01-09T22:33:40Z", rings: false)
        reopen("8-reopened")
    }

    private func clock(_ utc: String, early: TimeInterval = 0) {
        guard let at = ISO8601DateFormatter().date(from: utc)?.addingTimeInterval(-early) else { return XCTFail("no time \(utc)") }
        helper("clock", "\(Int(at.timeIntervalSince1970))", step: "clock")
        let off = Date().timeIntervalSince(at)
        if abs(off) > 20 { XCTFail("the clock did not move: \(off) s off") }
    }

    /// Opens the app, reads reminders and list, and goes back to the home screen.
    private func look(_ step: String) {
        let opened = Date()
        app.activate()
        record("\(step)-now", since(opened, 20, list: false))
        Thread.sleep(forTimeInterval: 16)
        record("\(step)-list", fresh())
        shot("\(step)-list")
        // An open timeline is not repainted by the clock: "list" is it as it
        // stood after the return, "tabs" after Today and Meds were tapped.
        tab("Today")
        openTimeline()
        Thread.sleep(forTimeInterval: 2)
        record("\(step)-tabs", page(5) { $0["timeline"] is String })
        shot("\(step)-tabs")
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 4)
    }

    private func reopen(_ step: String) {
        app.terminate()
        launch()
        _ = ready()
        openTimeline()
        Thread.sleep(forTimeInterval: 3)
        record(step, fresh())
        shot(step)
    }

    /// Moves the clock to 90 s before a full moment (`utc` is 20 s before it) and
    /// waits past it on the home screen. iOS counts a reminder's seconds and does
    /// not follow a moved clock, so the app is opened for a moment first, which
    /// hands iOS the plan anew. `rings`: Take is pressed on the reminder.
    private func stop(_ step: String, _ utc: String, rings: Bool, lookFirst: Bool = false) {
        clock(utc, early: 70)
        let opened = Date()
        app.activate()
        _ = since(opened, 20, list: false)
        Thread.sleep(forTimeInterval: 12)
        record("\(step)-plan", page(5) { _ in true })
        XCUIDevice.shared.press(.home)
        let rang = reminder().waitForExistence(timeout: 110)
        record("\(step)-rang", nil, want: rang ? "rang: \(reminder().label)" : rings ? "nothing rang" : "silent")
        shot("\(step)-screen")
        helper("store", "-", step: "\(step)-rang")
        if lookFirst { look("\(step)-before-take") }
        if rings {
            let pressed = pressTakeOnReminder {}
            record("\(step)-take", nil, want: pressed ? "pressed" : "not pressed")
            Thread.sleep(forTimeInterval: 5)
            helper("store", "-", step: "\(step)-take")
        }
        look(step)
    }

    /// Ten returns to the front with the zone switched meanwhile, after short
    /// and long stays in the background. Nothing is marked or tapped.
    func testReturns() {
        flow = "returns"
        defer { app.terminate() }
        guard start(berlin) else { return }
        Thread.sleep(forTimeInterval: 5)
        let atHome = fresh()
        record("0-home", atHome)
        let ring = Double((atHome?["ring"] as? [String: Any])?["at"] as? Int ?? 0)
        for i in 1...10 {
            let to = i % 2 == 1 ? newYork : berlin, long = [3, 4, 7, 8].contains(i), step = String(format: "%02d", i)
            XCUIDevice.shared.press(.home)
            Thread.sleep(forTimeInterval: long ? 30 : 4) // the page is hidden before the zone changes
            // QA Ring rings at `ring`, and a reminder could make the app plan again. Stay away over it.
            let left = ring - Date().timeIntervalSince1970
            if to == newYork, left > -5, left < 60 { Thread.sleep(forTimeInterval: left + 10) }
            helper("flip", to, step: step)
            let opened = Date()
            app.activate()
            record("\(step)-now", since(opened, 20, list: false), want: to)
            record("\(step)-16s", since(opened.addingTimeInterval(1), 40), want: to)
            shot("\(step)-16s")
        }
    }

    /// Meds, Timeline stays open with every shown day unfolded and nobody touches
    /// it; the zone changes three times. The list is read off the screen (the
    /// page's `frozen`, 10 s after it saw the zone) and as a picture. From the
    /// third start on the probe asks the app for no list.
    func testOpenScreen() { openScreen("screen", berlin, [newYork, berlin, newYork]) }
    func testOpenScreenEast() { openScreen("screen-east", newYork, [berlin]) }

    private func openScreen(_ name: String, _ home: String, _ zones: [String]) {
        flow = name
        defer { app.terminate() }
        guard start(home) else { return }
        record("0-home", fresh())
        app.terminate()
        launch()
        _ = ready()
        openTimeline()
        for _ in 0..<4 {
            guard let rect = QA.target(page(3) { QA.target($0, "fold") != nil }, "fold") else { break }
            QA.coordinate(app, rect).tap()
            Thread.sleep(forTimeInterval: 1)
        }
        Thread.sleep(forTimeInterval: 5)
        record("0-ready", since(Date(), 20, list: false))
        shot("0-ready")
        for (i, to) in zones.enumerated() {
            Thread.sleep(forTimeInterval: 5)
            let from = Date().timeIntervalSince1970 * 1000
            helper("flip", to, step: "\(i + 1)")
            Thread.sleep(forTimeInterval: 10)
            let read = page(20) {
                let f = $0["frozen"] as? [String: Any]
                return f?["zone"] as? String == to && f?["zoneAt"] as? Double ?? 0 >= from
            }
            shot("\(i + 1)-10s")
            record("\(i + 1)-10s", read ?? page(2) { _ in true }, want: to)
        }
    }

    /// Seeds the app at home and starts it again.
    private func start(_ home: String) -> Bool {
        helper("set", home)
        launch()
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 60) { allow.tap() }
        // A touch while the alert is still coming in lands on the page behind it.
        var seeded = false
        for _ in 0..<12 where !seeded {
            seeded = page(10) { $0["phase"] as? String == "seeded" } != nil
            if !seeded, allow.exists { allow.tap() }
        }
        guard seeded else {
            record("seed", page(1) { _ in true })
            XCTFail("the page was not seeded: nothing measured")
            return false
        }
        app.terminate()
        launch()
        _ = ready()
        return true
    }

    private func run(_ name: String, _ home: String, _ away: String, press pressTake: Bool, takeAtHome: Bool = false, ended: Bool = false) {
        flow = name
        persisted = ended
        Self.table.append((name, Self.fields.map { ($0, "not measured") }))
        defer { app.terminate(); Self.printTable(only: name) }
        guard start(home) else { return }
        openTimeline()
        if takeAtHome { take("0-take-at-home") }
        Thread.sleep(forTimeInterval: 5)
        let atHome = fresh()
        record("0-home", atHome)
        shot("0-home")
        put("0 older doses at home", (atHome?["past"] as? [String]).map(Self.pastText))
        // ring = the moment of QA Ring's dose, rings = when its reminder comes (west: a repeat, two hours later).
        guard let r = atHome?["ring"] as? [String: Any], let ring = r["unix"] as? Int, let rings = r["at"] as? Int else { return XCTFail("no ring time: nothing measured") }
        put("0 QA Ring rings at", "\(Self.utc(rings)), dose of \(Self.utc(ring))")

        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 20)
        helper("store", "-", step: "1-before-change")
        helper("set", away, step: "1-after-change")
        Thread.sleep(forTimeInterval: 5)

        app.activate()
        record("2-back-now", since(Date(), 20, list: false))
        shot("2-back-now")
        Thread.sleep(forTimeInterval: 10)
        record("2-back-10s", since(Date(), 20, list: false))
        shot("2-back-10s")
        let back = fresh() // the page's first list read, 15 s after the return
        record("2-back-16s", back)
        put("2 back: list / reminders, next 31 h", Self.compare(back))

        take("3-taken-now")
        shot("3-taken-now")
        Thread.sleep(forTimeInterval: 8)
        let marked = fresh()
        record("3-taken-10s", marked)
        put("3 dose marked: list / reminders", Self.compare(marked))

        app.terminate()
        Thread.sleep(forTimeInterval: 2)
        launch()
        record("4-restart-now", ready())
        Thread.sleep(forTimeInterval: 8)
        let restarted = fresh()
        record("4-restart-10s", restarted)
        put("4 restart: list / reminders", Self.compare(restarted))
        put("4 restart: taken, open again same day", Self.askedAgain(restarted))
        put("4 restart: QA Later today", Self.medicine("QA Later", restarted))
        put("4 restart: QA Ring at its time", Self.ringState(restarted, ring, rings: rings))
        openTimeline()
        shot("4-restart-timeline")
        helper("store", "-", step: "4-restart")

        // The reminder of QA Ring, with the app waiting in the background.
        let left = Double(rings) - Date().timeIntervalSince1970
        print("ZONE \(flow) 5-ring in \(Int(left)) s")
        guard left > 5 else { return put("5 rang", "not measured: its time had passed \(Int(-left)) s before") }
        XCUIDevice.shared.press(.home)
        if ended {
            Thread.sleep(forTimeInterval: 3)
            app.terminate()
            _ = app.wait(for: .notRunning, timeout: 20)
            Thread.sleep(forTimeInterval: 2)
            // A press on an ended app finds its vault by this stored setting.
            record("5-ended", nil, want: "wgLocalMode \(QA.appDefaults()?["wgLocalMode"] as? Bool == true)")
        }
        let note = reminder()
        let rang = note.waitForExistence(timeout: left + 60)
        put("5 rang", rang ? "yes, \(Int(Date().timeIntervalSince1970) - rings) s after its time" : "no reminder on the screen in 60 s")
        print("ZONE \(flow) 5-ring \(rang) \(rang ? note.label : "") runner \(QA.json(native()))")
        shot("5-ring")
        if !pressTake { helper("store", "-", step: "5-ring") } // the banner stays a few seconds only
        if pressTake {
            let pressed = rang && pressTakeOnReminder { if ended { self.record("5-at-press", nil) } }
            record("5-take", nil, want: pressed ? "pressed" : "not pressed")
            put("5 Take on the reminder", pressed ? "pressed" : rang ? "not measured: no Take button" : "not measured: nothing rang")
            Thread.sleep(forTimeInterval: 5)
            shot("5-after-take")
            helper("store", "-", step: "5-after-take")
            if ended, pressed { // iOS has to start the app for the press: read on, the app stays closed
                let press = Date().addingTimeInterval(-6)
                var answer = ""
                for s in [20, 50, 120] {
                    Thread.sleep(forTimeInterval: max(0, press.addingTimeInterval(Double(s)).timeIntervalSinceNow))
                    answer = helper("store", "\(ring)", step: "5-after-take-\(s)s")
                    record("5-after-take-\(s)s", nil)
                }
                if !answer.contains("waits=0") { // the taken dose's next repeat: does it ring?
                    let next = Double(rings + 3600) - Date().timeIntervalSince1970
                    Thread.sleep(forTimeInterval: max(0, next - 30))
                    let again = reminder().waitForExistence(timeout: 120)
                    record("5-repeat-hour", nil, want: again ? "rang: \(reminder().label)" : "nothing rang")
                    shot("5-repeat-hour")
                    helper("store", "\(ring)", step: "5-repeat-hour")
                }
            }
        } else {
            put("5 Take on the reminder", "not part of this case")
        }

        let opened = Date()
        app.activate()
        let now = since(opened, ended ? 60 : 20) // an ended app starts anew
        record("6-open-now", now)
        shot("6-open-now")
        put("6 opened, at once: QA Ring", Self.ringState(now, ring))
        put("6 reminders shown just before", Self.shownAtOpening(now, opened, ring))
        Thread.sleep(forTimeInterval: 10)
        let later = fresh()
        record("6-open-10s", later)
        shot("6-open-10s")
        put("6 opened, after 10 s: QA Ring", Self.ringState(later, ring))
        put("6 presses waiting / message", later.map { "\(($0["actions"] as? [Any])?.count ?? -1) / \((($0["dialogs"] as? [[Any]])?.last?.last as? String) ?? "none")" })
        put("6 opened, after 10 s: list / reminders", Self.compare(later))
        helper("store", "-", step: "6-open")
        if later?["dialog"] is String { return } // the message covers the lists
        openTimeline()
        shot("6-open-timeline")
        tab("Today")
        record("6-open-today", fresh())
        shot("6-open-today")
    }

    // MARK: The summary, one line per flow and field

    private static let fields = [
        "0 older doses at home", "0 QA Ring rings at",
        "2 back: list / reminders, next 31 h", "3 dose marked: which", "3 dose marked: list / reminders",
        "4 restart: list / reminders", "4 restart: taken, open again same day", "4 restart: QA Later today",
        "4 restart: QA Ring at its time", "5 rang", "5 Take on the reminder",
        "6 reminders shown just before", "6 opened, at once: QA Ring", "6 opened, after 10 s: QA Ring",
        "6 presses waiting / message", "6 opened, after 10 s: list / reminders",
    ]
    private static var table: [(flow: String, rows: [(String, String)])] = []

    private func put(_ field: String, _ value: String?) {
        guard let value, let f = Self.table.firstIndex(where: { $0.flow == flow }) else { return }
        guard let r = Self.table[f].rows.firstIndex(where: { $0.0 == field }) else { return XCTFail("no summary field \(field)") }
        Self.table[f].rows[r].1 = value
    }

    private static func printTable(only: String? = nil) {
        for (flow, rows) in table where only == nil || flow == only {
            for (field, value) in rows { print("ZONE SUMMARY\(only == nil ? " (all)" : "") | \(flow) | \(field) | \(value)") }
        }
    }

    nonisolated override class func tearDown() {
        MainActor.assumeIsolated { printTable() }
        super.tearDown()
    }

    nonisolated private static func utc(_ unix: Int) -> String {
        String(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: Double(unix))).dropFirst(5).dropLast(4)) + "Z"
    }

    /// A row of the page's `doses`: name, day, time, zone, state, instant.
    private struct Dose { let name, day, time, zone, state: String; let unix: Int }
    nonisolated private static func doses(_ page: [String: Any]) -> [Dose] {
        let iso = ISO8601DateFormatter()
        return (page["doses"] as? [[Any]] ?? []).compactMap { r in
            guard r.count > 5, let name = r[0] as? String, let planned = r[5] as? String,
                  let at = iso.date(from: planned.replacingOccurrences(of: #"\.\d+"#, with: "", options: .regularExpression)) else { return nil }
            return Dose(name: name, day: r[1] as? String ?? "?", time: r[2] as? String ?? "?", zone: r[3] as? String ?? "?",
                        state: r[4] as? String ?? "?", unix: Int(at.timeIntervalSince1970))
        }
    }
    /// [slot, when, body] of the page's `pending` or `delivered`.
    private static func reminders(_ page: [String: Any], _ key: String) -> [(slot: Int, at: Int, body: String)] {
        (page[key] as? [[Any]] ?? []).compactMap { r in
            guard r.count > 2, let slot = r[0] as? Int, let at = r[1] as? Int else { return nil }
            return (slot, at, r[2] as? String ?? "")
        }
    }

    nonisolated private static func pastText(_ past: [String]) -> String {
        let taken = past.filter { $0.hasSuffix(" taken") }.count
        return "\(past.count) on \(Set(past.map { $0.prefix(10) }).count) days, \(taken) taken"
    }

    /// The doses still to come in 31 h (both are read 32 h ahead): the list's against the waiting reminders'.
    private static func compare(_ page: [String: Any]?) -> String? {
        guard let page, page["doses"] is [Any], page["pending"] is [Any], let ms = page["now"] as? Double else { return nil }
        let now = Int(ms / 1000), end = now + 31 * 3600
        let list = Set(doses(page).filter { $0.state == "upcoming" && $0.unix > now && $0.unix < end }.map(\.unix))
        let ringing = Set(reminders(page, "pending").map(\.slot).filter { $0 > now && $0 < end })
        if list == ringing { return "same, \(list.count) doses" }
        let text = { (s: Set<Int>) in s.isEmpty ? "none" : s.sorted().map(utc).joined(separator: " ") }
        return "DIFFER, only in the list: \(text(list.subtracting(ringing))); only as reminders: \(text(ringing.subtracting(list)))"
    }

    /// Medicines with a taken dose of a day and another, open one of that day.
    private static func askedAgain(_ page: [String: Any]?) -> String? {
        guard let page, page["doses"] is [Any] else { return nil }
        let all = doses(page)
        let again = all.filter { d in d.state != "taken" && all.contains { $0.name == d.name && $0.day == d.day && $0.state == "taken" } }
        return again.isEmpty ? "none" : again.map { "\($0.name) \($0.day) \($0.time) \($0.state)" }.joined(separator: ", ")
    }

    /// A medicine's doses of today (the page's clock) in the list and its waiting reminders of the next 12 h.
    private static func medicine(_ name: String, _ page: [String: Any]?) -> String? {
        guard let page, page["doses"] is [Any], let ms = page["now"] as? Double, let zone = page["zone"] as? String else { return nil }
        let now = Int(ms / 1000), f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd"; f.timeZone = TimeZone(identifier: zone)
        let today = f.string(from: Date(timeIntervalSince1970: ms / 1000))
        let list = doses(page).filter { $0.name == name && $0.day == today }.map { "\($0.time) \($0.zone) \($0.state)" }
        let ringing = Set(reminders(page, "pending").filter { $0.body.contains(name) && $0.slot > now - 43200 && $0.slot < now + 43200 }.map(\.slot)).sorted().map(utc)
        return "list: \(list.isEmpty ? "none" : list.joined(separator: ", ")); reminders in 12 h: \(ringing.isEmpty ? "none" : ringing.joined(separator: " "))"
    }

    /// The dose of the ring instant: its state in the list, its shown reminder, its repeats.
    private static func ringState(_ page: [String: Any]?, _ ring: Int, rings: Int? = nil) -> String? {
        guard let page, page["doses"] is [Any] else { return nil }
        let state = doses(page).first { $0.name == "QA Ring" && $0.unix == ring }?.state ?? "NOT IN THE LIST"
        let waiting = reminders(page, "pending").filter { $0.slot == ring }
        let shown = reminders(page, "delivered").contains { $0.slot == ring }
        if let rings { return "list: \(state); reminder waiting: \(waiting.contains { $0.at == rings } ? "yes" : "NO"); repeats: \(waiting.filter { $0.at > rings }.count)" }
        return "list: \(state); reminder still shown: \(shown ? "yes" : "no"); repeats waiting: \(waiting.count)"
    }

    /// What the page read when it came to the front, before the app's own replan.
    private static func shownAtOpening(_ page: [String: Any]?, _ opened: Date, _ ring: Int) -> String? {
        let events = page?["events"] as? [[String: Any]] ?? []
        guard let e = events.last(where: { $0["what"] as? String == "visible" && $0["at"] as? Double ?? 0 >= opened.timeIntervalSince1970 * 1000 - 500 }),
              let shown = e["delivered"] as? [Int] else { return nil }
        return "QA Ring \(shown.contains(ring) ? "yes" : "no"), presses waiting \((e["actions"] as? [Any])?.count ?? -1)"
    }

    // MARK: Steps

    private func launch() {
        // `persisted`: no account = local mode, which the shell then stores itself;
        // given as an argument it is not stored (FlowQABackupTests.testErase).
        app.launchArguments = (persisted ? ["-wgAccountHost", ""] : ["-wgLocalMode", "1"]) + ["-wgLocalLockOn", "0", "-wgLocalLock", "0"]
        app.launch()
    }

    private func ready() -> [String: Any]? {
        page(90) { $0["phase"] as? String == "ready" && $0["reads"] as? Int ?? 0 >= 1 }
    }

    /// The first state the page read wholly after `from`; `list: false` = the
    /// reminders only (the page reads no list for 15 s after a return on its
    /// second start, zone-probe.js `quiet`).
    private func since(_ from: Date, _ timeout: TimeInterval, list: Bool = true) -> [String: Any]? {
        page(timeout) { $0[list ? "listAskedAt" : "askedAt"] as? Double ?? 0 >= from.timeIntervalSince1970 * 1000 }
    }

    private func fresh() -> [String: Any]? { since(Date(), 25) }

    private func openTimeline() {
        tab("Meds")
        let timeline = app.webViews.buttons["Timeline"].firstMatch
        if timeline.waitForExistence(timeout: 10) { timeline.tap() }
        if page(15, { $0["timeline"] is String }) == nil { print("ZONE \(flow) the timeline did not open") }
    }

    private func tab(_ label: String) {
        let button = app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch
        if button.waitForExistence(timeout: 10) { button.tap() } else { print("ZONE \(flow) no tab \(label)") }
        Thread.sleep(forTimeInterval: 1)
    }

    /// A real touch on Take of the list's pending card (QA Second, the latest due dose).
    private func take(_ step: String) {
        func taken(_ p: [String: Any]?) -> [Dose] { p.map(Self.doses)?.filter { $0.state == "taken" } ?? [] }
        let before = fresh()
        record("\(step)-before", before)
        for attempt in 1...3 {
            guard let p = page(10, { QA.target($0, "take") != nil }), let rect = QA.target(p, "take") else {
                print("ZONE \(flow) \(step) not measured: no Take button")
                return record(step, fresh())
            }
            print("ZONE \(flow) \(step) tap \(attempt) at \(rect)")
            QA.coordinate(app, rect).tap()
            if let after = page(8, { taken($0).count > taken(before).count }) {
                let old = Set(taken(before).map { "\($0.name)\($0.unix)" })
                put("3 dose marked: which", taken(after).filter { !old.contains("\($0.name)\($0.unix)") }.map { "\($0.name) \($0.day) \($0.time) \($0.zone)" }.joined(separator: ", "))
                return record(step, after)
            }
        }
        print("ZONE \(flow) \(step) not measured: three taps, no dose taken")
        record(step, fresh())
    }

    private func reminder() -> XCUIElement {
        springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "QA Ring")).firstMatch
    }

    /// A long press on the reminder (its banner, else its row in the
    /// notification centre) and a touch on Take, as FlowQARemindersTests.press.
    private func pressTakeOnReminder(_ before: () -> Void) -> Bool {
        let button = springboard.buttons["Take"]
        let center = { (from: Double, to: Double) in
            self.springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: from))
                .press(forDuration: 0.1, thenDragTo: self.springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: to)))
        }
        var opened = false
        for attempt in 0..<4 where !button.exists {
            if attempt > 0 || !reminder().exists { center(0.01, 0.7); opened = true }
            let note = reminder()
            guard note.waitForExistence(timeout: 10) else { continue }
            note.press(forDuration: [1.5, 1.5, 3, 5][attempt])
            shot("5-press-\(attempt)")
            _ = button.waitForExistence(timeout: 10)
        }
        if !button.exists { print("ZONE \(flow) 5-take no button; the screen: \(springboard.debugDescription.replacingOccurrences(of: "\n", with: " | "))") }
        shot("5-take-button")
        guard button.exists else { return false }
        before()
        button.tap()
        if opened { center(0.99, 0.1) }
        return true
    }

    // MARK: Reading

    private func page(_ timeout: TimeInterval, _ ok: ([String: Any]) -> Bool) -> [String: Any]? {
        let node = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"probe\":\"zone\"")).firstMatch
        let end = ProcessInfo.processInfo.systemUptime + timeout // the wall clock may be moved
        repeat {
            if node.exists {
                let raw = node.label // WebKit appends the role
                if let brace = raw.lastIndex(of: "}"),
                   let page = (try? JSONSerialization.jsonObject(with: Data(raw[...brace].utf8))) as? [String: Any], ok(page) { return page }
            }
            Thread.sleep(forTimeInterval: 0.1)
        } while ProcessInfo.processInfo.systemUptime < end
        return nil
    }

    /// iOS's zone as a native process of the Simulator sees it: this runner,
    /// not the app (the app has no way to ask it). `cached` = without a reset.
    private func native() -> [String: Any] {
        let cached = TimeZone.current.identifier
        NSTimeZone.resetSystemTimeZone()
        return ["cached": cached, "zone": TimeZone.current.identifier, "utc": ISO8601DateFormatter().string(from: Date())]
    }

    private func record(_ step: String, _ page: [String: Any]?, want: String = "") {
        var all: [String: Any] = ["step": step, "ios": native(), "appPid": Self.appPids(), "appState": app.state.rawValue, "want": want]
        if let page { all["page"] = page } else { all["page"] = "not measured" }
        let json = QA.json(all)
        print("ZONE \(flow) \(step) \(json)")
        let attachment = XCTAttachment(data: Data(json.utf8), uniformTypeIdentifier: "public.json")
        attachment.name = "\(flow)-\(step).json"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func shot(_ step: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "\(flow)-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// One request to ios/qa/zone-helper.sh and its answer.
    @discardableResult
    private func helper(_ verb: String, _ arg: String, step: String = "start") -> String {
        asked += 1
        let id = "\(flow)-\(asked)-\(step)", dir = "/tmp/zone-probe"
        do {
            try "\(id) \(verb) \(arg)\n".write(toFile: "\(dir)/req.tmp", atomically: false, encoding: .utf8)
            try FileManager.default.moveItem(atPath: "\(dir)/req.tmp", toPath: "\(dir)/req")
        } catch { XCTFail("no helper: \(error)"); return "" }
        let end = ProcessInfo.processInfo.systemUptime + 90
        while ProcessInfo.processInfo.systemUptime < end {
            if let answer = try? String(contentsOfFile: "\(dir)/ans-\(id)", encoding: .utf8) {
                print("ZONE \(flow) \(step) helper \(verb) \(arg): \(answer.replacingOccurrences(of: "\n", with: " | ")) runner \(QA.json(native()))")
                return answer
            }
            Thread.sleep(forTimeInterval: 0.2)
        }
        XCTFail("the helper did not answer \(id)")
        return ""
    }

    /// The app's process ids on this Mac (FlowQALocalStateTests.processes).
    nonisolated private static func appPids() -> [Int] {
        typealias List = @convention(c) (UnsafeMutableRawPointer?, Int32) -> Int32
        typealias Path = @convention(c) (Int32, UnsafeMutableRawPointer?, UInt32) -> Int32
        let any = UnsafeMutableRawPointer(bitPattern: -2) // RTLD_DEFAULT
        guard let l = dlsym(any, "proc_listallpids"), let p = dlsym(any, "proc_pidpath") else { return [] }
        let list = unsafeBitCast(l, to: List.self), path = unsafeBitCast(p, to: Path.self)
        var pids = [Int32](repeating: 0, count: 8192)
        let n = pids.withUnsafeMutableBytes { list($0.baseAddress, Int32($0.count)) }
        return pids.prefix(max(0, Int(n))).filter { pid in
            guard pid > 0 else { return false }
            var buffer = [CChar](repeating: 0, count: 4096)
            guard buffer.withUnsafeMutableBytes({ path(pid, $0.baseAddress, UInt32($0.count)) }) > 0 else { return false }
            return String(cString: buffer).hasSuffix("/MedTracker.app/MedTracker")
        }.map(Int.init)
    }
}
