import XCTest

/// Changing the Food log's day with real touches (bd med-v7g8; the Android twin
/// is android/qa/scenarios/food-swipe.mjs). The strip is a native scroll-snap
/// scroller that jumps back to its middle box after every step, so only a device
/// shows whether the page lands on the right day and stays there. Scene
/// flow-food-swipe: fifteen days of food, yesterday taller than the screen, one
/// entry 16 days ago and none on the days beside it; days are counted back from
/// today, flow.foodDay (driver.js) is what the user sees.
/// Once with the engine's scrollend and once with it hidden from the page.
@MainActor
final class FlowQAFoodSwipeTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private var table: [[String: Any]] = []
    private var seen: [String: Any] = [:]
    private var logs = ""

    nonisolated override func setUp() {
        super.setUp()
        MainActor.assumeIsolated { QA.reset() }
    }

    func testSwipeFoodDays() { run("flow-food-swipe") }

    func testSwipeFoodDaysWithoutScrollend() { run("flow-food-swipe-timer") }

    /// Every check runs even when one fails: this is the evidence table.
    private func run(_ scene: String) {
        continueAfterFailure = true
        app.launchArguments = ["-wgLocalMode", "YES", "-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO", "-wgQAScene", scene]
        app.launch()
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 120), "\(scene) did not become ready")
        XCTAssertEqual(QA.report(app)?["ok"] as? Bool, true, "\(scene): \(QA.json(QA.report(app)))")
        let start = settled()
        logs = trace(start)["logs"] as? String ?? ""
        XCTAssertTrue(logs.hasPrefix("67 logs"), "the food was not seeded: \(QA.json(start))")
        XCTAssertEqual(trace(start)["scrollend"] as? Bool, !scene.hasSuffix("timer"), "the page has the wrong kind of engine for \(scene)")
        note("iOS", ProcessInfo.processInfo.operatingSystemVersionString)
        day(0, "open")
        shot("open")

        // TEMPORARY (med-xmt0): step d only, many times, with what moved the strip each time.
        for i in 0..<30 {
            go(3)
            drag(0, width * 0.7, cardY(), [XCUIGestureVelocity.default, .fast, .slow][i % 3])
            _ = QA.waitFlow(app, timeout: 10) { $0["tab"] as? String != "food" }
            if i % 2 == 0 { Thread.sleep(forTimeInterval: 1) }
            openFood()
            Thread.sleep(forTimeInterval: 1)
            let s = day(3, "loop \(i)")
            table.append(["i": i, "pos": s?["pos"] ?? "", "hiddenAt": trace(s)["hiddenAt"] ?? "", "shown": trace(s)["shown"] ?? ""])
            if s?["pos"] as? Double != 1 { shot("loop-\(i)") }
        }
        seen["table"] = table
        let loop = XCTAttachment(string: QA.json(seen))
        loop.name = "food-swipe-\(scene).json"
        loop.lifetime = .keepAlways
        add(loop)
        if start != nil { return }

        // a. Slow swipes, no momentum; on today nothing follows.
        swipe(.back, .slow)
        day(1, "a. slow back")
        swipe(.back, .slow)
        day(2, "a. slow back")
        swipe(.on, .slow)
        day(1, "a. slow on")
        swipe(.on, .slow)
        day(0, "a. slow on to today")
        swipe(.on, .slow)
        day(0, "a. slow on from today")

        // a2. Held for 2 s before the middle, let go there: the engine sends it
        // back, the app goes by where the finger was lifted. WebKit's own slide can
        // still end after that and win (run 51406418192): then the day stays. Either
        // is fine (Miles, bd med-v7g8), two days never.
        for way in [Way.back, .on] {
            go(3)
            let y = cardY()
            QA.coordinate(app, CGRect(x: width * (way == .back ? 0.2 : 0.8), y: y, width: 0, height: 0))
                .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, CGRect(x: width * (way == .back ? 0.55 : 0.45), y: y, width: 0, height: 0)), withVelocity: .slow, thenHoldForDuration: 2)
            Thread.sleep(forTimeInterval: 1.5) // the step, or a second one, has happened by now
            day(way == .back ? 4 : 2, orStays: 3, "a2. held at a third, let go")
        }

        // b. Ten quick flicks: exactly one day each.
        go(3)
        var at = 3
        for way in [Way.back, .back, .back, .on, .on, .back, .on, .on, .back, .on] {
            swipe(way, .fast)
            at += way == .back ? 1 : -1
            day(at, "b. flick \(way == .back ? "back" : "on")")
        }

        // c. Two flicks as fast as XCUITest can (about 2 s apart).
        for _ in 0..<3 {
            go(3)
            swipe(.back, .fast)
            swipe(.back, .fast)
            let landed = settled()?["date"] as? Int ?? -1
            day(landed == 4 ? 4 : 5, "c. two flicks in a row")
        }

        // d. The shell's left-edge Back: leaves Food, the day stays.
        for speed in [XCUIGestureVelocity.default, .fast, .slow] {
            go(3)
            drag(0, width * 0.7, cardY(), speed)
            let (left, f) = QA.waitFlow(app, timeout: 10) { $0["tab"] as? String != "food" }
            XCTAssertTrue(left, "d. Back did not leave Food: \(QA.json(f?["foodDay"]))")
            Thread.sleep(forTimeInterval: 1)
            openFood()
            day(3, "d. left-edge Back, Food opened again")
        }

        // g. A swipe that starts on a food row opens its actions.
        go(3)
        if let row = rect(settled()?["row"]) {
            drag(width * 0.8, width * 0.3, row.midY, .fast)
            let open = day(3, "g. from a food row")
            XCTAssertEqual(open?["actions"] as? Int, 1, "g. the row's actions did not open")
            shot("g-row")
            drag(width * 0.25, width * 0.75, row.midY, .fast)
            let closed = day(3, "g. back on the row")
            XCTAssertEqual(closed?["actions"] as? Int, 0, "g. the row's actions did not close")
        } else { XCTFail("g. no food row on screen") }

        // f. Scrolled down in the long day.
        for way in [Way.back, .on] {
            go(1)
            vertical(0.75, 0.3)
            let down = settled()
            XCTAssertGreaterThan(down?["top"] as? Int ?? 0, 100, "f. the long day did not scroll: \(QA.json(down))")
            shot("f-scrolled")
            guard let head = rect(down?["head"]) else { XCTFail("f. no meal head on screen"); continue }
            swipe(way, .default, y: head.midY)
            day(way == .back ? 2 : 0, "f. scrolled down")
            shot("f-after-\(way == .back ? "back" : "on")")
        }

        // j. A swipe, then a scroll down as soon as XCUITest can.
        for _ in 0..<3 {
            go(2)
            swipe(.on, .fast)
            vertical(0.7, 0.4)
            day(1, "j. swipe, then scroll down")
        }

        // s. A day with one entry, an empty day: a swipe just above the tab bar.
        go(16)
        for (way, n) in [(Way.back, 17), (.back, 18), (.on, 17), (.on, 16), (.on, 15)] {
            let s = settled()
            guard let bar = rect(s?["bar"]) else { XCTFail("s. no tab bar on screen"); break }
            if way == .back { shot("s-day-\(n - 1)") }
            swipe(way, .default, y: bar.minY - 10)
            day(n, "s. \(s?["rows"] ?? "?") rows, just above the tab bar")
        }

        // k. The page frozen 150, 300 and 850 ms during the slide.
        go(3)
        for _ in 0..<3 {
            tapTitle()
            swipe(.back, .slow, short: true)
            Thread.sleep(forTimeInterval: 1)
            day(4, "k. frozen during the slide")
            go(3)
        }
        let froze = trace(settled())["froze"] as? [[Any]] ?? []
        note("k. froze [ms, where the strip stood]", froze)
        XCTAssertEqual(froze.count, 3, "k. the page did not freeze three times: \(froze)")

        // p. A pull down at the top: Food has no pull to refresh, nothing changes.
        go(3)
        QA.coordinate(app, CGRect(x: width / 2, y: cardY(), width: 0, height: 0))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, CGRect(x: width / 2 + 10, y: cardY() + 250, width: 0, height: 0)), withVelocity: .default, thenHoldForDuration: 0)
        day(3, "p. pull down at the top")

        // o. The page told it is offline (local mode asks no server anyway).
        tapTitle()
        XCTAssertEqual(trace(settled())["offline"] as? Bool, true, "o. the page was not told")
        swipe(.back, .fast)
        day(4, "o. offline, back")
        swipe(.on, .fast)
        day(3, "o. offline, on")

        note("day changes, ms with the old rows / no rows in view", trace(settled())["changes"] ?? "")
        seen["table"] = table
        let out = XCTAttachment(string: QA.json(seen))
        out.name = "food-swipe-\(scene).json"
        out.lifetime = .keepAlways
        add(out)
    }

    private enum Way { case back, on }

    private var width: CGFloat { app.webViews.firstMatch.frame.width }

    private func trace(_ s: [String: Any]?) -> [String: Any] { s?["trace"] as? [String: Any] ?? [:] }

    private func note(_ check: String, _ value: Any) {
        seen[check] = value
        XCTContext.runActivity(named: "\(check): \(QA.json(["saw": value]))") { _ in }
    }

    /// The Food log once two reads in a row agree.
    private func settled() -> [String: Any]? {
        var last = ""
        var s: [String: Any]?
        for _ in 0..<30 {
            Thread.sleep(forTimeInterval: 0.4)
            s = QA.flow(app)?["foodDay"] as? [String: Any]
            let now = ["shown", "date", "list", "pos", "top", "actions"].map { "\(s?[$0] ?? "nil")" }.joined(separator: "|")
            if s != nil, now == last { return s }
            last = now
        }
        return s
    }

    /// At rest on day `want` (or `orStays`): the data, the rows and the strip agree, no food log changed.
    @discardableResult
    private func day(_ want: Int, orStays: Int? = nil, _ what: String) -> [String: Any]? {
        let s = settled()
        let n = orStays != nil && s?["date"] as? Int == orStays ? orStays! : want
        let ok = s?["shown"] as? Bool == true && s?["date"] as? Int == n && s?["list"] as? Int == (n < 15 || n == 16 ? n : nil)
            && s?["pos"] as? Double == 1 && s?["boxes"] as? Int == (n > 0 ? 3 : 2) && trace(s)["logs"] as? String == logs
        let row: [String: Any] = ["what": what, "want": n, "data": s?["date"] ?? "", "shown": s?["list"] ?? "", "pos": s?["pos"] ?? "", "logs": trace(s)["logs"] ?? "", "ok": ok]
        table.append(row)
        XCTContext.runActivity(named: "\(what): \(QA.json(row))") { _ in }
        XCTAssertTrue(ok, "\(what): expected day \(n), logs \(logs), got \(QA.json(s))")
        return s
    }

    private func rect(_ value: Any?) -> CGRect? {
        guard let r = value as? [String: Any], let x = r["x"] as? Double, let y = r["y"] as? Double,
              let w = r["w"] as? Double, let h = r["h"] as? Double else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }

    /// A line in the day's card that holds no button; the page is at its top.
    private func cardY() -> CGFloat {
        guard let card = QA.target(QA.flow(app), "card") else { XCTFail("no day card on screen"); return 300 }
        return card.minY + card.height * 0.55
    }

    /// To day `n`, at the top, with the arrows. A strip left between two boxes is shown afresh.
    private func go(_ n: Int) {
        if settled()?["pos"] as? Double != 1 { leaveFood(); openFood() }
        if (settled()?["top"] as? Int ?? 0) > 0 { vertical(0.3, 0.8); vertical(0.3, 0.8) }
        for _ in 0..<18 {
            guard let at = settled()?["date"] as? Int else { break }
            if at == n { return }
            guard let arrow = QA.target(QA.flow(app), at < n ? "prev" : "next") else { break }
            QA.coordinate(app, arrow).tap()
        }
        XCTFail("could not reach day \(n): \(QA.json(settled()))")
    }

    private func leaveFood() {
        QA.tapLabel(app, "Today", until: { $0["tab"] as? String == "today" })
    }

    private func openFood() {
        QA.tapLabel(app, "Food", until: { $0["tab"] as? String == "food" })
    }

    private func tapTitle() {
        guard let title = QA.target(QA.flow(app), "title") else { return XCTFail("no title on screen") }
        QA.coordinate(app, title).tap()
    }

    private func drag(_ from: CGFloat, _ to: CGFloat, _ y: CGFloat, _ speed: XCUIGestureVelocity) {
        QA.coordinate(app, CGRect(x: from, y: y, width: 0, height: 0))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, CGRect(x: to, y: y, width: 0, height: 0)), withVelocity: speed, thenHoldForDuration: 0)
    }

    /// `short`: let go just past the middle, so the engine slides the rest.
    private func swipe(_ way: Way, _ speed: XCUIGestureVelocity, y: CGFloat? = nil, short: Bool = false) {
        let far: CGFloat = short ? 0.78 : 0.85
        drag(width * (way == .back ? 0.2 : 0.85), width * (way == .back ? far : 0.2), y ?? cardY(), speed)
    }

    private func vertical(_ from: CGFloat, _ to: CGFloat) {
        let h = app.webViews.firstMatch.frame.height
        QA.coordinate(app, CGRect(x: width / 2, y: h * from, width: 0, height: 0))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, CGRect(x: width / 2, y: h * to, width: 0, height: 0)), withVelocity: .default, thenHoldForDuration: 0)
    }

    private func shot(_ step: String) {
        let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
        attachment.name = "food-swipe-\(name.contains("Without") ? "timer" : "scrollend")-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
