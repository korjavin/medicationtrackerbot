import XCTest

/// Food entries right after a day swipe (bd med-v7g8; the Android twin is
/// android/qa/scenarios/food-swipe-entries.mjs). An edit or a delete goes to the
/// day that was on screen when the finger went down, an added entry to the day
/// and time its sheet shows. The finger here swipes and taps; the scene
/// (driver.js foodGate) finishes the sheet through its own buttons, compares all
/// stored logs and reports each entry. The first mismatch ends the test.
/// XCUITest waits for the page between two touches, so a tap during the slide
/// stays with Android.
@MainActor
final class FlowQAFoodEntriesTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private var table: [Any] = []

    nonisolated override func setUp() {
        super.setUp()
        MainActor.assumeIsolated { QA.reset() }
    }

    func testFoodEntriesAfterSwipe() { run("flow-food-entries") }

    func testFoodEntriesAfterSwipeWithoutScrollend() { run("flow-food-entries-timer") }

    private enum Op: String, CaseIterable { case edit, delete, add }

    private func run(_ scene: String) {
        continueAfterFailure = false
        app.launchArguments = ["-wgLocalMode", "YES", "-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO", "-wgQAScene", scene]
        app.launch()
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 120), "\(scene) did not become ready")
        XCTAssertEqual(QA.report(app)?["ok"] as? Bool, true, "\(scene): \(QA.json(QA.report(app)))")
        XCTAssertEqual((settled()?["trace"] as? [String: Any])?["scrollend"] as? Bool, !scene.hasSuffix("timer"), "the page has the wrong kind of engine for \(scene)")

        // Three entries each; the days differ, a day holds three rows.
        for op in Op.allCases { entry(op, "a swipe past today", from: 0) { self.swipe(on: true) } }
        for op in Op.allCases { entry(op, "a swipe back", from: 2) { self.swipe() } }
        for op in Op.allCases { entry(op, "there and back", from: 4) { self.swipe(); self.swipe(on: true) } }
        for op in Op.allCases { entry(op, "two swipes one way", from: 4) { self.swipe(); self.swipe() } }
        for op in Op.allCases { entry(op, "a swipe back", from: 6) { self.swipe() } }
        for op in Op.allCases { entry(op, "on to a day", from: 9) { self.swipe(on: true) } }
        for op in Op.allCases { entry(op, "sent back, then the app steps", from: 13) { self.shortDrag() } }
        tapTitle() // every food read 700 ms slower
        for op in Op.allCases { entry(op, "list still loading", from: 9) { self.swipe() } }
        tapTitle() // the page told it is offline
        for op in Op.allCases { entry(op, "offline", from: 10) { self.swipe() } }
        for op in Op.allCases { entry(op, "offline, on to a day", from: 13) { self.swipe(on: true) } }
        press("week")
        for op in Op.allCases { entry(op, "weekly range", from: 5, week: true) { self.swipe() } }
        XCTAssertEqual(table.count, 33)
        let out = XCTAttachment(string: QA.json(["entries": table])) // a failed run has them as activities
        out.name = "food-entries-\(scene).json"
        out.lifetime = .keepAlways
        add(out)
    }

    /// Start on day `from`, make the swipes, tap at once, wait for the scene's verdict.
    private func entry(_ op: Op, _ situation: String, from: Int, week: Bool = false, _ move: () -> Void) {
        if week { press("daily") }
        go(from)
        if week { press("week") }
        let before = settled()
        guard let target = op == .add ? QA.target(QA.flow(app), "add") : rect(before?[op == .edit ? "row" : "more"]) else {
            return XCTFail("\(situation), \(op.rawValue): nothing to tap: \(QA.json(before))")
        }
        let n = gate()["n"] as? Int ?? -1
        move()
        var done = false
        // A tap on a list not drawn yet, or drawn anew under it, opens nothing: the finger comes again.
        for _ in 0..<5 where !done {
            QA.coordinate(app, target).tap()
            if op == .add { swipe(); swipe(on: true) } // over the open sheet: no day may change
            let end = Date().addingTimeInterval(op == .add ? 40 : 35) // a delete is stored when its Undo toast ends
            while Date() < end, !done {
                Thread.sleep(forTimeInterval: 0.5)
                done = gate()["n"] as? Int == n + 1
                if !done, op != .add, QA.flow(app).map({ ($0["modals"] as? [String] ?? []).isEmpty }) == true, Date() > end.addingTimeInterval(-15) { break }
            }
        }
        XCTAssertTrue(done, "\(situation), \(op.rawValue): no entry was made: \(QA.json(settled()))")
        var last = gate()["last"] as? [String: Any] ?? [:]
        last["situation"] = situation
        table.append(last)
        XCTContext.runActivity(named: "\(situation): \(QA.json(last))") { _ in }
        let bad = gate()["bad"] as? [Any] ?? []
        XCTAssertEqual(last["op"] as? String, op.rawValue, "\(situation): another entry than asked for: \(QA.json(last))")
        XCTAssertTrue(bad.isEmpty, "MISMATCH \(situation): \(QA.json(["bad": bad]))")
    }

    private func state() -> [String: Any]? { QA.flow(app)?["foodDay"] as? [String: Any] }

    private func gate() -> [String: Any] { (state()?["trace"] as? [String: Any])?["gate"] as? [String: Any] ?? [:] }

    /// The Food log once two reads in a row agree.
    private func settled() -> [String: Any]? {
        var last = ""
        var s: [String: Any]?
        for _ in 0..<30 {
            Thread.sleep(forTimeInterval: 0.4)
            s = state()
            let now = ["shown", "date", "list", "rows", "pos", "sheet"].map { "\(s?[$0] ?? "nil")" }.joined(separator: "|")
            if s != nil, now == last { return s }
            last = now
        }
        return s
    }

    private func rect(_ value: Any?) -> CGRect? {
        guard let r = value as? [String: Any], let x = r["x"] as? Double, let y = r["y"] as? Double,
              let w = r["w"] as? Double, let h = r["h"] as? Double else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }

    private func press(_ name: String) {
        guard let r = QA.target(QA.flow(app), name) else { return XCTFail("no \(name) on screen") }
        QA.coordinate(app, r).tap()
        _ = settled()
    }

    private func tapTitle() { press("title") }

    /// To day `n` with the arrows.
    private func go(_ n: Int) {
        for _ in 0..<20 {
            guard let at = settled()?["date"] as? Int else { break }
            if at == n { return }
            press(at < n ? "prev" : "next")
        }
        XCTFail("could not reach day \(n): \(QA.json(settled()))")
    }

    private func swipe(on: Bool = false) {
        let width = app.webViews.firstMatch.frame.width
        let y = cardY
        QA.coordinate(app, CGRect(x: width * (on ? 0.85 : 0.2), y: y, width: 0, height: 0))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, CGRect(x: width * (on ? 0.2 : 0.85), y: y, width: 0, height: 0)), withVelocity: .fast, thenHoldForDuration: 0)
    }

    /// A third of the width, held still: the engine sends the page back.
    private func shortDrag() {
        let width = app.webViews.firstMatch.frame.width
        let y = cardY
        QA.coordinate(app, CGRect(x: width * 0.2, y: y, width: 0, height: 0))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, CGRect(x: width * 0.55, y: y, width: 0, height: 0)), withVelocity: .default, thenHoldForDuration: 0.5)
    }

    private lazy var cardY: CGFloat = {
        guard let card = QA.target(QA.flow(app), "card") else { XCTFail("no day card on screen"); return 300 }
        return card.minY + card.height * 0.55
    }()
}
