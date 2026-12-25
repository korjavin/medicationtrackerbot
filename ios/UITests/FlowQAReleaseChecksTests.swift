import XCTest

/// Two checks of the iPhone 1.0 release candidate (bd med-so2m, part
/// `release-checks`), in local mode. The page half is
/// ios/qa/release-checks-probe.js: it does the steps and publishes what it read
/// (its header lists the scenes); every judgement is here.
/// A broken set-up throws (`need`); a wrong outcome is asserted, so one run
/// shows all that is wrong.
@MainActor
final class FlowQAReleaseChecksTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private lazy var springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private var flow = ""

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = true
        MainActor.assumeIsolated { QA.reset() }
    }

    /// "I took it at 12:00", told to the voice assistant at 12:30 with the 11:00
    /// dose open (twin of android/qa voice-dose.mjs, bd med-ls9g and med-xdze).
    /// The account is in Europe/Berlin, the phone in UTC: 12:00 is Berlin's.
    func testVoiceDose() throws {
        flow = "voice-dose"
        try launch("voice-seed", clock: "07:00")
        try probe("the medicine was not set up", phase: "done")

        try launch("voice-take", clock: "12:30")
        let page = try probe("the assistant's calls did not finish", timeout: 180, phase: "done")
        attach(page, "take")
        shot("taken")
        let clock = Self.dict(page["clock"]), before = Self.dict(page["before"])
        try need(clock["pinned"] as? Bool == true && clock["offset"] as? Int == 0 && (clock["now"] as? String)?.contains("T12:3") == true,
                 "the phone is not at 12:30 UTC: \(QA.json(clock))")
        try need(Self.doses(before).isEmpty && before["stock"] as? Int == 20 && (before["due"] as? [String])?.count == 1,
                 "not one open dose and 20 in stock before the call: \(QA.json(before))")

        // The tempting call: an extra dose beside the planned one. Refused, nothing stored.
        XCTAssertEqual(Self.dict(page["logPast"])["code"] as? String, "planned_medicine", "medications.log_past was not refused: \(QA.json(page["logPast"]))")
        XCTAssertEqual(QA.json(page["afterLogPast"]), QA.json(before), "medications.log_past changed the records")

        let listed = Self.dict(page["list"])["result"] as? [[String: Any]] ?? []
        try need(!listed.isEmpty, "medications.doses.list gives no dose: \(QA.json(page["list"]))")
        XCTAssertEqual(listed.count, 1, "medications.doses.list for today gives other days too: \(QA.json(page["list"]))")
        let id = try XCTUnwrap(listed[0]["occId"] as? String, "no occId: \(QA.json(listed))")
        let planned = try XCTUnwrap(Self.date(listed[0]["plannedAt"]), "no plannedAt: \(QA.json(listed))")
        var berlin = Calendar(identifier: .gregorian)
        berlin.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Berlin"))
        let time = berlin.dateComponents([.hour, .minute], from: planned)
        try need(time.hour == 11 && time.minute == 0 && Self.date(clock["now"]).map { berlin.isDate($0, inSameDayAs: planned) } == true,
                 "the planned dose is not today's 11:00 in Berlin: \(QA.json(listed))")
        XCTAssertEqual(listed[0]["state"] as? String, "due", "the planned dose is not open: \(QA.json(listed))")
        XCTAssertEqual(Self.dict(Self.dict(page["act"])["result"])["updated"] as? Int, 1, "medications.doses.act did not take it: \(QA.json(page["act"]))")
        expectTaken(Self.dict(page["after"]), id: id, planned: planned, "after the call")

        // The first view after a new start, before any tab switch.
        try launch("voice-after", clock: "12:30")
        let again = try probe("no Next up after the restart", timeout: 120) { $0["phase"] as? String == "done" && $0["nextUp"] is String }
        attach(again, "after-restart")
        shot("after-restart")
        expectTaken(Self.dict(again["after"]), id: id, planned: planned, "after the restart")
        let view = read(timeout: 30) { ($0["nextUp"] as? String)?.contains("Ibuprofen") == false }
        XCTAssertTrue(view.ok, "Next up still offers the taken dose: \(QA.json(view.last?["nextUp"]))")
    }

    /// A course entered in the medicine form with today as its last day and a
    /// dose still to come: it rings, and nothing is planned for tomorrow (bd
    /// med-69lj). By the real clock; within 8 minutes of midnight the page waits
    /// for the new day first, and a dose that comes too soon fails the test.
    func testCourseEndingToday() throws {
        flow = "course-last-day"
        try launch("course-seed")
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 60) { allow.tap() }
        let seeded = try probe("notifications were not set up", phase: "done")
        try need(seeded["permission"] as? String == "granted", "no permission to notify: \(QA.json(seeded))")

        try launch("course-form")
        let form = try probe("the medicine form did not open", timeout: 15 * 60, phase: "form")
        let slot = try XCTUnwrap(form["slot"] as? Double, "no dose time")
        let controlSlot = try XCTUnwrap(form["controlSlot"] as? Double, "no control time")
        let today = try XCTUnwrap(form["today"] as? String), tomorrow = try XCTUnwrap(form["tomorrow"] as? String)
        try tap("name", "a tap on the name opened no keyboard") { _ in self.app.keyboards.firstMatch.exists }
        QA.dismissKeyboardTip(app)
        let name = "QA Course \(Int(slot))" // this run's own: a reminder of an earlier one is not taken for it
        app.typeText(name)
        try probe("the name was not typed", timeout: 60) { Self.dict(Self.dict($0["targets"])["name"])["value"] as? String == name }
        shot("form")
        try tap("save", "Save did not keep the course") { $0["course"] != nil && $0["formOpen"] as? Bool == false }
        let saved = Self.dict(try probe("no saved course") { $0["course"] != nil }["course"])
        try need((saved["end_date"] as? String)?.hasPrefix(today) == true
                 && saved["schedule"] as? String == "{\"type\":\"daily\",\"times\":[\"\(Self.clock(slot))\"]}",
                 "not saved as a daily \(Self.clock(slot)) ending \(today): \(QA.json(saved))")

        // The control medicine, the same but without an end, shows that the
        // phone is scheduled through tomorrow; both come in one schedule.
        let dose = "\(today) \(Self.clock(slot))", controlDoses = ["\(today) \(Self.clock(controlSlot))", "\(tomorrow) \(Self.clock(controlSlot))"]
        let scheduled = try probe("the control medicine is not scheduled for today and tomorrow", timeout: 60) {
            Set(controlDoses).isSubset(of: Self.rows($0, "controlRows", "pending"))
        }
        attach(scheduled, "scheduled")
        shot("scheduled")
        let settled = read(timeout: 30) { Self.rows($0, "courseRows", "pending") == [dose] }.last ?? scheduled
        try need(Self.rows(settled, "courseRows", "pending") == [dose],
                 "the course's reminders are not exactly today's \(dose), its last day: \(QA.json(settled))")
        try need(slot - Date().timeIntervalSince1970 > 20, "too slow: the dose of \(dose) comes before the app can be closed; nothing was proven")

        app.terminate()
        try need(app.wait(for: .notRunning, timeout: 30), "the app did not exit")
        let banner = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        var rang = banner.waitForExistence(timeout: max(0, slot - Date().timeIntervalSince1970) + 120)
        if !rang { // a missed banner is in the notification centre, until the app's next start tidies it
            springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.01))
                .press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)))
            rang = banner.waitForExistence(timeout: 30)
        }
        shot("rang")
        XCTAssertTrue(rang, "the reminder of \(dose) did not ring")

        try launch("course-after")
        let after = try probe("the reminders were not read again", timeout: 120) {
            ($0["reads"] as? Int ?? 0) >= 5 && Self.rows($0, "controlRows", "pending").contains(controlDoses[1])
        }
        attach(after, "after")
        let other = (Self.rows(after, "courseRows", "pending") + Self.rows(after, "courseRows", "delivered")).filter { $0 != dose }
        XCTAssertEqual(other, [], "the course has reminders after its last day: \(QA.json(after))")
    }

    // MARK: Steps

    private func launch(_ scene: String, clock: String? = nil) throws {
        app.terminate()
        try need(app.wait(for: .notRunning, timeout: 30), "the previous instance did not exit")
        app.launchArguments = ["-wgLocalMode", "YES", "-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO",
                               "-wgQAScene", "release-\(scene)"] + (clock.map { ["-wgQAClock", $0] } ?? [])
        app.launch()
    }

    /// One dose, the planned one, taken at 12:00; one less in stock; none open.
    private func expectTaken(_ stored: [String: Any], id: String, planned: Date, _ when: String) {
        let doses = Self.doses(stored)
        XCTAssertEqual(doses.count, 1, "\(when): not exactly one dose: \(QA.json(stored))")
        XCTAssertEqual(doses.first?["id"] as? String, id, "\(when): not the planned dose: \(QA.json(stored))")
        XCTAssertEqual(doses.first?["status"] as? String, "TAKEN", when)
        XCTAssertEqual(Self.date(doses.first?["scheduled_at"]), planned, "\(when): the planned time moved: \(QA.json(stored))")
        XCTAssertEqual(Self.date(doses.first?["taken_at"]), planned.addingTimeInterval(3600), "\(when): not taken at 12:00 Berlin: \(QA.json(stored))")
        XCTAssertEqual(stored["stock"] as? Int, 19, "\(when): stock")
        XCTAssertEqual(stored["due"] as? [String], [], "\(when): a dose is still open")
    }

    /// Taps a target of the page until `done`, at most three times, each only while it is there.
    private func tap(_ target: String, _ why: String, until done: ([String: Any]) -> Bool) throws {
        for _ in 0..<3 {
            let page = try probe("\(why): no \(target)", timeout: 60) { done($0) || QA.target($0, target) != nil }
            if done(page) { return }
            guard let rect = QA.target(page, target) else { continue }
            QA.coordinate(app, rect).tap()
            if read(timeout: 15, done).ok { return }
        }
        try need(false, why)
    }

    // MARK: The page's state

    /// The probe's state once `ok` holds, or the last one seen.
    private func read(timeout: TimeInterval, _ ok: ([String: Any]) -> Bool) -> (ok: Bool, last: [String: Any]?) {
        let node = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"probe\"")).firstMatch
        let end = Date().addingTimeInterval(timeout)
        var last: [String: Any]?
        repeat {
            if node.exists {
                let raw = node.label // WebKit appends the role
                if let brace = raw.lastIndex(of: "}"),
                   let page = (try? JSONSerialization.jsonObject(with: Data(raw[...brace].utf8))) as? [String: Any] {
                    last = page
                    if ok(page) { return (true, page) }
                    if page["phase"] as? String == "error" { break }
                }
            }
            Thread.sleep(forTimeInterval: 0.2)
        } while Date() < end
        return (false, last)
    }

    @discardableResult
    private func probe(_ why: String, timeout: TimeInterval = 120, _ ok: ([String: Any]) -> Bool) throws -> [String: Any] {
        let (held, last) = read(timeout: timeout, ok)
        try need(held, "\(why): \(QA.json(last))")
        return last ?? [:]
    }

    @discardableResult
    private func probe(_ why: String, timeout: TimeInterval = 120, phase: String) throws -> [String: Any] {
        try probe(why, timeout: timeout) { $0["phase"] as? String == phase }
    }

    private static func dict(_ value: Any?) -> [String: Any] { value as? [String: Any] ?? [:] }
    private static func doses(_ stored: [String: Any]) -> [[String: Any]] { stored["doses"] as? [[String: Any]] ?? [] }
    private static func rows(_ page: [String: Any], _ medicine: String, _ kind: String) -> [String] { dict(page[medicine])[kind] as? [String] ?? [] }

    /// "HH:MM" in the phone's zone, the runner's too.
    private static func clock(_ unix: Double) -> String {
        let time = Calendar.current.dateComponents([.hour, .minute], from: Date(timeIntervalSince1970: unix))
        return String(format: "%02d:%02d", time.hour ?? 0, time.minute ?? 0)
    }

    private static func date(_ value: Any?) -> Date? {
        guard let text = value as? String else { return nil }
        let parser = ISO8601DateFormatter()
        if let date = parser.date(from: text) { return date }
        parser.formatOptions.insert(.withFractionalSeconds)
        return parser.date(from: text)
    }

    private struct Failed: Error, CustomStringConvertible { let description: String }

    private func need(_ ok: Bool, _ why: @autoclosure () -> String) throws {
        if ok { return }
        shot("failed")
        throw Failed(description: why())
    }

    private func shot(_ step: String) {
        let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
        attachment.name = "\(flow)-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func attach(_ page: [String: Any], _ step: String) {
        let attachment = XCTAttachment(data: Data(QA.json(page).utf8), uniformTypeIdentifier: "public.json")
        attachment.name = "\(flow)-\(step).json"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
