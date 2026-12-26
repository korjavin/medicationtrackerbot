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
    private var taps = 0 // the finger's taps on the strip and on Add, as the scene counts them
    private var left: [Any] = [] // the app left Food by its own late Back: counted and printed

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
        Thread.sleep(forTimeInterval: 8) // an Undo toast nobody asked for would end now
        onlyAsked("at the end")
        XCTContext.runActivity(named: "left Food by the app's own late Back: \(left.count) times \(QA.json(["left": left]))") { _ in }
        let out = XCTAttachment(string: QA.json(["entries": table, "leftFood": left])) // a failed run has them as activities
        out.name = "food-entries-\(scene).json"
        out.lifetime = .keepAlways
        add(out)
    }

    /// Start on day `from`, make the swipes, tap at once, wait for the scene's verdict.
    private func entry(_ op: Op, _ situation: String, from: Int, week: Bool = false, _ move: () -> Void) {
        onlyAsked(situation)
        var before: [String: Any]?
        for _ in 0..<3 {
            openFood(situation)
            if week { press("daily") }
            go(from)
            if week { press("week") }
            before = settled()
            if before?["shown"] as? Bool == true { break }
        }
        guard let target = op == .add ? QA.target(QA.flow(app), "add") : rect(before?[op == .edit ? "row" : "more"]) else {
            return XCTFail("\(situation), \(op.rawValue): nothing to tap: \(QA.json(before))")
        }
        let n = table.count + 1
        move()
        var done = false
        // A tap on a list not drawn yet, or drawn anew under it, opens nothing: the finger comes
        // again. Only once the page has got the last tap and has run on for 12 s of its own since
        // then with nothing open: a frozen page's report looks idle too (runs 51421820134, 51444676736).
        for i in 0..<5 where i == 0 || !done && state()?["shown"] as? Bool == true {
            QA.coordinate(app, target).tap()
            taps += 1
            if op == .add { swipe(); swipe(on: true) } // over the open sheet: no day may change
            let end = Date().addingTimeInterval(150)
            var idleFrom: Int?
            var rested = false
            while !done, Date() < end {
                Thread.sleep(forTimeInterval: 0.5)
                let flow = QA.flow(app)
                let g = gate()
                done = (g["n"] as? Int ?? 0) >= n // more than one: onlyAsked fails
                let idle = g["busy"] as? String == nil && (g["taps"] as? Int ?? 0) >= taps && (flow?["modals"] as? [String])?.isEmpty == true
                let beats = g["beats"] as? Int ?? 0
                idleFrom = idle ? idleFrom ?? beats : nil
                rested = idleFrom.map { beats - $0 >= 12 } ?? false
                if rested { break }
            }
            if !rested { break } // done, or never idle for long enough: no second tap
        }
        XCTAssertTrue(done, "\(situation), \(op.rawValue): no entry was made: \(QA.json(settled()))")
        var last = gate()["last"] as? [String: Any] ?? [:]
        last["situation"] = situation
        last["nav"] = gate()["nav"]
        table.append(last)
        XCTContext.runActivity(named: "\(situation): \(QA.json(last))") { _ in }
        let bad = gate()["bad"] as? [Any] ?? []
        XCTAssertEqual(last["op"] as? String, op.rawValue, "\(situation): another entry than asked for: \(QA.json(last))")
        XCTAssertTrue(bad.isEmpty, "MISMATCH \(situation): \(QA.json(["bad": bad]))")
    }

    /// As many entries as the finger asked for, and nothing else stored: a double tap can't pass.
    private func onlyAsked(_ when: String) {
        let end = Date().addingTimeInterval(60)
        var g = gate()
        let first = g["beats"] as? Int ?? 0
        var stored = ""
        repeat {
            Thread.sleep(forTimeInterval: 0.5)
            let s = state()
            g = (s?["trace"] as? [String: Any])?["gate"] as? [String: Any] ?? [:]
            stored = (s?["trace"] as? [String: Any])?["logs"] as? String ?? "?"
        } while Date() < end && (g["busy"] as? String != nil || g["logs"] as? String != stored || (g["beats"] as? Int ?? 0) < first + 2)
        XCTAssertEqual(g["n"] as? Int, table.count, "\(when): entries nobody asked for, the last one \(QA.json(g))")
        XCTAssertEqual(g["logs"] as? String, stored, "\(when): the food logs changed without an entry: \(QA.json(g))")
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
            if s != nil, now == last, (s?["trace"] as? [String: Any])?["frames"] as? Int == 2 { return s } // drawn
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
        if name == "week" || name == "daily" { taps += 1 } // on the card, so on the strip
        _ = settled()
    }

    private func tapTitle() { press("title") }

    /// After a long freeze the app can take its own late history.back() for a user's Back and
    /// leave Food (run 51421820134). Food is opened again, and the report says so.
    private func openFood(_ situation: String) {
        guard let s = settled(), s["shown"] as? Bool != true else { return }
        let nav = gate()["nav"] as? [[Any]] ?? []
        let seen: [String: Any] = ["before": situation, "nav": nav]
        // Only the known fault: a popstate right after an own back(), over 10 s late, then the tab.
        let marks = nav.compactMap { n -> (at: Double, what: String)? in
            guard n.count == 2, let at = n[0] as? Double, let what = n[1] as? String else { return nil }
            return (at, what)
        }
        let steps = marks.filter { ["back()", "answered", "popstate"].contains($0.what) }
        let i = steps.lastIndex { $0.what == "popstate" } ?? 0
        let late = i > 0 && steps[i - 1].what == "back()" && steps[i].at - steps[i - 1].at > 10_000
            && marks.last { $0.what.hasPrefix("tab ") }.map { $0.what == "tab today" && abs($0.at - steps[i].at) < 1000 } == true
        guard late else { return XCTFail("\(situation): the app left Food: \(QA.json(seen)), \(QA.json(s))") }
        left.append(seen)
        XCTContext.runActivity(named: "LEFT FOOD: \(QA.json(seen))") { _ in }
        QA.tapLabel(app, "Food", until: { $0["tab"] as? String == "food" })
    }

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
