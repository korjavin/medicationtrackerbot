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
        let timer = scene.hasSuffix("timer")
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
        note("iOS", ProcessInfo.processInfo.operatingSystemVersionString)
        XCTAssertEqual((start?["strip"] as? [String: Any])?["scrollend"] as? Bool, !timer, "the page has the wrong kind of engine for \(scene)")

        // a. Slow swipe, one forward and one back. No momentum: past the middle goes on.
        swipe(0.85, 0.2, .slow)
        let forward = expect(1, sets, "a. slow swipe forward")
        smooth(forward, "a. slow swipe forward")
        note("a. how a swipe's touch ended", ends(forward))
        shot("a-forward")
        swipe(0.2, 0.85, .slow)
        let back = expect(0, sets, "a. slow swipe back")
        smooth(back, "a. slow swipe back")
        note("a. slow swipe", [forward?["box"] ?? "", back?["box"] ?? ""])
        sameSets("a")

        // a2. Held half way for 2 s: the page stays under the finger until it lifts.
        go(1)
        let area = self.strip()
        QA.coordinate(app, area, at: CGPoint(x: 0.85, y: 0.5))
            .press(forDuration: 0.02, thenDragTo: QA.coordinate(app, area, at: CGPoint(x: 0.45, y: 0.5)), withVelocity: .default, thenHoldForDuration: 2)
        let released = settled()
        let hold = gesture(released)
        let lift = hold["ms"] as? Double ?? 0
        let under = path(hold).filter { $0.t < lift - 1500 }.last?.x ?? -1
        note("a2. held half way", ["heldAt": under, "touch": hold])
        XCTAssertTrue(under > 1.1 && under < 1.9, "a2. the page was not between two exercises: \(QA.json(hold))")
        XCTAssertTrue(path(hold).filter { $0.t >= lift - 1500 && $0.t < lift - 20 }.allSatisfy { abs($0.x - under) <= 0.03 }, "a2. the page moved under a resting finger: \(QA.json(hold))")
        XCTAssertTrue(released?["box"] is Int, "a2. not on a whole exercise after the lift: \(QA.json(released))")
        sameSets("a2")

        // b. Quick flick: exactly one exercise each.
        var landed: [Int] = []
        for _ in 0..<3 {
            for (from, to) in [(0.8, 0.3), (0.25, 0.75)] as [(CGFloat, CGFloat)] {
                go(1)
                swipe(from, to, .fast)
                let s = settled()
                landed.append(s?["box"] as? Int ?? -1)
                smooth(s, "b. quick flick \(landed.count)")
            }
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

        // j. A swipe, then a scroll down as soon as XCUITest can (gapMs).
        var downs: [[String: Any]] = []
        for _ in 0..<3 {
            go(1)
            drag(0.8, 0.3, .fast)
            vertical()
            let s = settled()
            downs.append(["box": s?["box"] ?? "none", "gapMs": touches(s).last ?? -1])
            XCTAssertEqual(s?["box"] as? Int, 2, "j. scrolled down after a swipe: \(QA.json(s))")
        }
        note("j. swipe, then scroll down", downs)
        sameSets("j")

        // k. The app's own way back where no scrollend comes: the page left
        // between two exercises with no snap (driver.js, the first tap on the
        // title) stays there, and goes to the nearest once a scroll down has
        // lifted. XCUITest's touches are too far apart to stop a real slide.
        if timer {
            go(1)
            if let title = QA.target(QA.flow(app), "title") { QA.coordinate(app, title).tap() } else { XCTFail("k. no title on screen") }
            Thread.sleep(forTimeInterval: 1.5)
            let parked = QA.flow(app)?["session"] as? [String: Any]
            XCTAssertFalse(parked?["box"] is Int, "k. the page did not stay between two exercises: \(QA.json(parked))")
            vertical()
            let s = expect(1, sets, "k. between two exercises, then a scroll down")
            let g = gesture(s)
            note("k. the app brings the page back", g)
            XCTAssertEqual(path(g).first?.x ?? 0, 1.3, accuracy: 0.03, "k. the scroll did not begin between two exercises: \(QA.json(g))")
            sameSets("k")
        }

        // h. A tap on the tick right after a swipe works. It logs a set. Leave the
        // exercise first: check j scrolled it, and a swipe opens it at its top, so
        // a tick measured now would be 39 pt off (run 51297056019).
        go(1)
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
        // Without scrollend every swipe settles by the app's quiet time (100 ms).
        let quiet = strip?["settled"] as? [Int] ?? []
        note("ms from the last movement to the exercise change", quiet)
        XCTAssertFalse(quiet.isEmpty, "no swipe changed the exercise")
        if timer { XCTAssertTrue(quiet.allSatisfy { $0 >= 95 }, "a swipe settled without the quiet time: \(quiet)") }
        note("what the clicks carried", strip?["clicks"] ?? "")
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

    private func gesture(_ s: [String: Any]?) -> [String: Any] {
        (s?["strip"] as? [String: Any])?["gesture"] as? [String: Any] ?? [:]
    }

    /// Where the strip stood, in widths, by ms since the finger-down.
    private func path(_ g: [String: Any]) -> [(t: Double, x: Double)] {
        (g["at"] as? [[Any]] ?? []).compactMap { p in
            guard p.count == 2, let t = p[0] as? Double, let x = p[1] as? Double else { return nil }
            return (t, x)
        }
    }

    private func ends(_ s: [String: Any]?) -> [String: Any] {
        let g = gesture(s)
        return ["touch": g["end"] ?? "", "pointer": g["pointer"] ?? "", "ms": g["ms"] ?? "", "moves": g["moves"] ?? ""]
    }

    /// From the lift on the page goes one way to the exercise it lands on: not
    /// past it, not back, no leap of half a page between two frames.
    private func smooth(_ s: [String: Any]?, _ what: String) {
        let g = gesture(s)
        let lift = g["ms"] as? Double ?? 0
        let after = path(g).filter { $0.t >= lift }
        guard let first = after.first, let box = s?["box"] as? Int else { return XCTFail("\(what): no positions after the lift: \(QA.json(g))") }
        let way = Double(box) >= first.x ? 1.0 : -1.0
        for (a, b) in zip(after, after.dropFirst()) {
            XCTAssertGreaterThan((b.x - a.x) * way, -0.05, "\(what): sprang back: \(QA.json(g))")
            XCTAssertFalse(abs(b.x - a.x) > 0.5 && b.t - a.t < 40, "\(what): leapt: \(QA.json(g))")
        }
        XCTAssertFalse(after.contains { ($0.x - Double(box)) * way > 0.05 }, "\(what): went past the exercise: \(QA.json(g))")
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

    /// To exercise `n` with the footer's own buttons, also when it is current
    /// but not on screen: a failed check must not fail the next one.
    private func go(_ n: Int) {
        for _ in 0..<8 {
            let s = settled()
            guard let at = s?["current"] as? Int else { break }
            if at == n, s?["box"] is Int { return }
            QA.control(app, at < n || at == 0 ? "Next" : "Prev").tap()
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
