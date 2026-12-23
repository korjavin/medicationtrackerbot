import XCTest

/// Swiping between a session's exercises with real touches (bd med-gvp5; the
/// Android twin is android/qa/scenarios/workout-swipe.mjs). The strip is a
/// native scroll-snap scroller, so only a device shows where a flick lands and
/// what the shell's left-edge Back does to it. Scene flow-workout-swipe: three
/// exercises, the second taller than the screen, then "What's next?" (box 3);
/// flow.session (driver.js) is what the user sees. Once with the engine's
/// scrollend and once with it hidden from the page, the path of older iPhones.
@MainActor
final class FlowQAWorkoutSwipeTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private var seen: [String: Any] = [:]
    private var done: [String] = []
    private var compared: [String: Any] = [:]

    nonisolated override func setUp() {
        super.setUp()
        MainActor.assumeIsolated { QA.reset() }
    }

    func testSwipeExercises() { run("flow-workout-swipe") }

    func testSwipeExercisesWithoutScrollend() { run("flow-workout-swipe-timer") }

    /// Every check runs even when one fails: this is the evidence table.
    private func run(_ scene: String) {
        continueAfterFailure = true
        app.launchArguments = ["-wgLocalMode", "YES", "-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO", "-wgQAScene", scene]
        app.launch()
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 120), "\(scene) did not become ready")
        XCTAssertEqual(QA.report(app)?["ok"] as? Bool, true, "\(scene): \(QA.json(QA.report(app)))")
        let start = settled()
        let sets = start?["sets"] as? [Int] ?? []
        XCTAssertEqual(sets.count, 3, "the session did not open: \(QA.json(start))")
        shot("open")
        done = start?["done"] as? [String] ?? []
        XCTAssertEqual(done.count, 3, "no done sets to compare")
        sameSets("open")

        // a. Slow swipe, one forward and one back. No momentum: past the middle goes on.
        swipe(0.85, 0.2, .slow)
        let forward = expect(1, sets, "a. slow swipe forward")
        shot("a-forward")
        swipe(0.2, 0.85, .slow)
        let back = expect(0, sets, "a. slow swipe back")
        note("a. slow swipe", [forward?["box"] ?? "", back?["box"] ?? ""])
        sameSets("a")

        // b. Quick flick: exactly one exercise each.
        var landed: [Int] = []
        for _ in 0..<3 {
            go(1)
            swipe(0.8, 0.3, .fast)
            landed.append(box())
            go(1)
            swipe(0.25, 0.75, .fast)
            landed.append(box())
        }
        note("b. quick flicks", landed)
        XCTAssertEqual(landed, [2, 0, 2, 0, 2, 0], "b. quick flicks from exercise 1")
        sameSets("b")

        // c. Two flicks in a row: one or two forward, at rest on a whole
        // exercise (a second flick begun before the first is halfway may
        // only finish it, Miles 100209). The gap between the two finger-downs is
        // the page's own measure (XCUITest idles about 2 s between them).
        var pairs: [[String: Any]] = []
        for _ in 0..<3 {
            go(0)
            drag(0.8, 0.3, .fast)
            drag(0.8, 0.3, .fast)
            let at = box()
            XCTAssertTrue(at == 1 || at == 2, "c. two flicks in a row landed on \(at)")
            let s = expect(at, sets, "c. after two flicks")
            pairs.append(["box": at, "gapMs": touches(s).last ?? -1])
        }
        note("c. two flicks", pairs)
        sameSets("c")

        // f. Scrolled down in the tall exercise, the next one starts at its top.
        go(1)
        for _ in 0..<2 { vertical() }
        let down = settled()
        XCTAssertEqual(down?["box"] as? Int, 1, "f. the vertical scroll left the exercise")
        XCTAssertGreaterThan(down?["top"] as? Int ?? 0, 100, "f. the tall exercise did not scroll: \(QA.json(down))")
        shot("f-scrolled")
        swipe(0.8, 0.3, .default)
        let next = expect(2, sets, "f. after the scroll")
        XCTAssertEqual(next?["top"] as? Int, 0, "f. the next exercise does not start at its top")
        note("f. scroll", ["scrolledTo": down?["top"] ?? "", "nextTop": next?["top"] ?? ""])
        shot("f-next")
        sameSets("f")

        // g. Across a set row, from the tick and onto it: nothing is ticked.
        for target in ["tick", "doneTick"] {
            for speed in [XCUIGestureVelocity.fast, .default] {
                go(0)
                dragTick(target, from: true, speed)
                expect(1, sets, "g. from the \(target)")
                go(2)
                dragTick(target, from: false, speed)
                expect(1, sets, "g. onto the \(target)")
            }
        }
        sameSets("g")

        // A note typed, then swiped away with the keyboard open, stays on its exercise.
        go(2)
        let field = app.webViews.textFields.matching(NSPredicate(format: "placeholderValue CONTAINS[c] 'note' OR label CONTAINS[c] 'note'")).firstMatch
        field.tap()
        QA.dismissKeyboardTip(app)
        field.typeText("swipenote")
        let keyboard = app.keyboards.firstMatch.exists
        shot("notes-typed")
        drag(0.25, 0.8, .fast, y: 0.2)
        let left = expect(1, sets, "notes. swipe with the keyboard open")
        shot("notes-next")
        go(2)
        let kept = field.value as? String
        note("notes", ["keyboard": keyboard, "box": left?["box"] ?? "", "kept": kept ?? ""])
        XCTAssertEqual(kept, "swipenote", "notes. the typed note was lost")
        sameSets("notes")

        // At rest assistive tech meets one exercise.
        go(1)
        let names = ["Swipe one", "Swipe two", "Swipe three"].filter {
            app.webViews.staticTexts.matching(NSPredicate(format: "label == %@", $0)).firstMatch.exists
        }
        note("accessibility tree at rest", names)
        XCTAssertEqual(names, ["Swipe two"], "the accessibility tree at rest")
        sameSets("accessibility")

        // d. The shell's left-edge Back on the second exercise: it minimises
        // and does not also change the exercise. Its pan and the strip both
        // see the touch (Shell.edgeBack), so look at both afterwards.
        var backs: [[String: Any]] = []
        for speed in [XCUIGestureVelocity.default, .fast, .slow] {
            go(1)
            drag(0.0, 0.7, speed)
            let (closed, _) = QA.waitFlow(app, timeout: 10) { ($0["session"] as? [String: Any])?["open"] as? Bool == false }
            shot("d-back-\(backs.count)")
            let s = reopen()
            backs.append(["minimised": closed, "exerciseAfter": s?["current"] as? Int ?? -1, "box": s?["box"] as? Int ?? -1])
        }
        note("d. left-edge Back on exercise 1", backs)
        for b in backs {
            XCTAssertEqual(b["minimised"] as? Bool, true, "d. Back did not minimise: \(QA.json(backs))")
            XCTAssertEqual(b["exerciseAfter"] as? Int, 1, "d. Back also changed the exercise: \(QA.json(backs))")
        }
        sameSets("d")

        // h. A tap on the tick right after a swipe works. It logs a set.
        go(2)
        let tick = QA.target(QA.flow(app), "tick")
        XCTAssertNotNil(tick, "h. no pending set on exercise 2")
        go(1)
        drag(0.8, 0.3, .fast)
        QA.coordinate(app, tick ?? .zero).tap()
        let (ticked, after) = QA.waitFlow(app, timeout: 10) {
            let s = $0["session"] as? [String: Any]
            return s?["sets"] as? [Int] == [sets[0], sets[1], sets[2] + 1] && s?["rest"] as? Bool == true
        }
        XCTAssertTrue(ticked, "h. the tap right after a swipe did not tick: \(QA.json(after?["session"]))")
        note("h. tap after a swipe, ms after the swipe's finger-down", touches(after?["session"] as? [String: Any]).last ?? -1)
        shot("h-ticked")
        sameSets("h", ticked: 2)

        // i. A tap on a done tick while the strip is not standing changes no
        // set. XCUITest can't touch within a real movement, so the page holds
        // the strip 10 px off for 12 s (driver.js, a tap on the title); the
        // Android twin taps into real movements.
        go(1)
        let was = settled()?["done"] as? [String] ?? []
        if let title = QA.target(QA.flow(app), "title"), let tick = QA.target(QA.flow(app), "doneTick") {
            QA.coordinate(app, title).tap()
            QA.coordinate(app, tick).tap()
        } else { XCTFail("i. no title or done tick on screen") }
        Thread.sleep(forTimeInterval: 13)
        let held = settled()
        let trace = held?["strip"] as? [String: Any]
        let ignored = trace?["ignored"] as? [String] ?? []
        note("i. taps while the strip is held off", ["pxOff": trace?["off"] ?? "", "ignored": ignored, "before": was, "after": held?["done"] ?? ""])
        XCTAssertFalse(ignored.isEmpty, "i. no tap met the tick while the strip was off: \(QA.json(trace))")
        XCTAssertEqual(held?["done"] as? [String], was, "i. DONE SETS changed by a tap on a moving exercise")
        XCTAssertEqual(held?["box"] as? Int, held?["current"] as? Int, "i. screen and state disagree")

        let strip = settled()?["strip"] as? [String: Any]
        note("frames while moving / with an empty exercise in view", [strip?["frames"] ?? "", strip?["blank"] ?? ""])
        XCTAssertEqual(strip?["blank"] as? Int, 0, "an empty exercise was in view")
        note("done sets after every check", compared)
        let table = XCTAttachment(string: QA.json(seen))
        table.name = "swipe-\(scene).json"
        table.lifetime = .keepAlways
        add(table)
    }

    private func note(_ check: String, _ value: Any) {
        seen[check] = value
        XCTContext.runActivity(named: "\(check): \(QA.json(["saw": value]))") { _ in }
    }

    /// All done sets are the ones the session opened with, and no tick got a
    /// click; `ticked`: the exercise whose tick the check tapped once.
    private func sameSets(_ check: String, ticked: Int? = nil) {
        let s = settled()
        let now = s?["done"] as? [String] ?? []
        let ticks = (s?["strip"] as? [String: Any])?["ticks"] as? [String] ?? ["not recorded"]
        let same = now.count == done.count && now.indices.allSatisfy { $0 == ticked ? now[$0].hasPrefix(done[$0] + " ") : now[$0] == done[$0] }
        let ok = same && ticks.count == (ticked == nil ? 0 : 1)
        compared[check] = ["done": now, "ticks": ticks, "asExpected": ok]
        XCTAssertTrue(ok, "\(check): DONE SETS were \(done), are \(now), clicks on ticks: \(ticks)")
    }

    /// The session once two reads in a row agree and it stands on a box.
    @discardableResult
    private func settled() -> [String: Any]? {
        var last = ""
        var s: [String: Any]?
        for _ in 0..<30 {
            Thread.sleep(forTimeInterval: 0.4)
            s = QA.flow(app)?["session"] as? [String: Any]
            let now = ["open", "box", "current", "top"].map { "\(s?[$0] ?? "nil")" }.joined(separator: "|")
            if now == last, s?["box"] is Int { return s }
            last = now
        }
        return s
    }

    private func box() -> Int { settled()?["box"] as? Int ?? -1 }

    private func touches(_ s: [String: Any]?) -> [Int] {
        (s?["strip"] as? [String: Any])?["touches"] as? [Int] ?? []
    }

    /// At rest on `n`: the only exercise with content, the only one not inert,
    /// and nothing logged, timed or asked by the swipe.
    @discardableResult
    private func expect(_ n: Int, _ sets: [Int], _ what: String) -> [String: Any]? {
        let s = settled()
        let ok = s?["current"] as? Int == n && s?["box"] as? Int == n
            && s?["filled"] as? [Int] == [n] && s?["live"] as? [Int] == [n]
            && s?["sets"] as? [Int] == sets && s?["rest"] as? Bool == false && s?["prompt"] as? Bool == false
        XCTAssertTrue(ok, "\(what): expected exercise \(n) alone with sets \(sets), got \(QA.json(s))")
        return s
    }

    /// To exercise `n` with the footer's own buttons.
    private func go(_ n: Int) {
        for _ in 0..<6 {
            guard let at = settled()?["current"] as? Int, at != n else { return }
            QA.control(app, at < n ? "Next" : "Prev").tap()
        }
        XCTFail("could not reach exercise \(n)")
    }

    private func reopen() -> [String: Any]? {
        QA.tapTarget(app, "continue") { ($0["session"] as? [String: Any])?["open"] as? Bool == true }
        return settled()
    }

    private func strip() -> CGRect { QA.target(QA.flow(app), "strip") ?? app.webViews.firstMatch.frame }

    private func drag(_ from: CGFloat, _ to: CGFloat, _ speed: XCUIGestureVelocity, y: CGFloat = 0.5) {
        let r = strip()
        QA.coordinate(app, r, at: CGPoint(x: from, y: y))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, r, at: CGPoint(x: to, y: y)), withVelocity: speed, thenHoldForDuration: 0)
    }

    private func swipe(_ from: CGFloat, _ to: CGFloat, _ speed: XCUIGestureVelocity) {
        drag(from, to, speed)
        settled()
    }

    private func vertical() {
        let r = strip()
        QA.coordinate(app, r, at: CGPoint(x: 0.5, y: 0.8))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, r, at: CGPoint(x: 0.5, y: 0.2)), withVelocity: .default, thenHoldForDuration: 0)
    }

    /// Along the row of the named tick: from it to the left, or over the cells onto it.
    private func dragTick(_ name: String, from: Bool, _ speed: XCUIGestureVelocity) {
        guard let r = QA.target(QA.flow(app), name) else { return XCTFail("no \(name) on screen") }
        let on = QA.coordinate(app, r)
        let off = on.withOffset(CGVector(dx: -strip().width * 0.6, dy: 0))
        (from ? on : off).press(forDuration: 0.02, thenDragTo: from ? off : on, withVelocity: speed, thenHoldForDuration: 0)
    }

    private func shot(_ step: String) {
        let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
        attachment.name = "swipe-\(name.contains("Without") ? "timer" : "scrollend")-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
