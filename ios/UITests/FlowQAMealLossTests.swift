import XCTest

/// Throwaway (med-4g8q), never merged: does a saved meal leave the day's list
/// after coming back to the app? ios.yml's `meal-loss` part runs each test in
/// two builds, without and with the fix; ios/qa/meal-loss-probe.js watches the
/// page. A lost meal is a row in shots/meals.jsonl, not a test failure: a red
/// test here means that the round could not be driven.
@MainActor
final class FlowQAMealLossTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private struct Failed: Error, CustomStringConvertible { let description: String }
    private let names = ["Alfa", "Bravo", "Kilo", "Delta", "Juliett", "Foxtrot", "Golf", "Hotel", "India", "Sierra"]
    private let rounds = 8
    private var formNow = 0

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    /// As run 51639274629: a start per meal, the name typed, Save.
    func testNothing() throws { try run("nothing") { nil } }

    func testHome() throws {
        try run("home") {
            XCUIDevice.shared.press(.home)
            self.spin(3)
            self.picture("home")
            return self.back()
        }
    }

    /// XCUIDevice has no public lock button; pressLockButton is the private one WebDriverAgent uses.
    func testLock() throws {
        try run("lock") {
            let lock = NSSelectorFromString("pressLockButton")
            guard XCUIDevice.shared.responds(to: lock) else { return "XCUIDevice has no pressLockButton" }
            XCUIDevice.shared.perform(lock)
            self.spin(3)
            self.picture("locked")
            XCUIDevice.shared.press(.home) // wakes the screen; without a passcode activate() then unlocks
            self.spin(1)
            self.picture("woken")
            return self.back()
        }
    }

    /// `act` returns why it could not be done: the test then ends with that as its row, and does not fail.
    private func run(_ kind: String, _ act: () -> String?) throws {
        QA.reset()
        for n in 1...rounds {
            try launch() // each round: a reloaded form has the keyboard up in Amount, and the name went there (run 51678974452)
            _ = try page("form", n)
            formNow = n
            let name = names[n - 1]
            let (focused, f) = QA.tapTarget(app, "name", until: { _ in app.keyboards.firstMatch.exists })
            try need(focused, "no keyboard for the name: \(QA.json(f))")
            QA.dismissKeyboardTip(app)
            app.typeText(name)
            let (typed, g) = QA.waitFlow(app, timeout: 5) { (($0["targets"] as? [String: Any])?["name"] as? [String: Any])?["value"] as? String == name }
            try need(typed, "the name is not \(name): \(QA.json(g))")
            if let why = act() {
                picture("\(kind)-not-possible")
                write(["kind": kind, "n": n, "notPossible": why])
                return
            }
            // One look at the page for the button's place, then the tap; again only while the form is still open.
            let (closed, h) = QA.tapTarget(app, "save", until: { !($0["modals"] as? [String] ?? []).contains("food-modal") })
            try need(closed, "Save did not close the form: \(QA.json(h))")
            let judged = try page("judged", n)
            if judged["ok"] as? Bool == false { picture("LOSS-\(kind)-\(n)") }
            var row = try XCTUnwrap(try page("form", n + 1)["last"] as? [String: Any], "no result of round \(n)")
            row["kind"] = kind
            write(row)
        }
    }

    /// Waits with the run loop turning: under Thread.sleep app.state stays what it was.
    private func spin(_ seconds: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

    /// Brings the app back. The page itself says whether it was hidden and is visible again;
    /// app.state called the app running in front with the home screen up (run 51673466206).
    private func back() -> String? {
        let away = app.state.rawValue
        let icon = XCUIApplication(bundleIdentifier: "com.apple.springboard").icons["Med Tracker"]
        for k in 1...3 {
            app.activate()
            spin(2)
            if k > 1, icon.exists, icon.isHittable { icon.tap() }
            let end = Date().addingTimeInterval(10)
            while Date() < end {
                if let v = probe(), v["phase"] as? String == "form", v["meal"] as? Int == formNow, v["left"] as? Bool == true { return nil }
                spin(0.3)
            }
        }
        return "the page never said that it was hidden and visible again; app.state away \(away), now \(app.state.rawValue)"
    }

    /// FlowQACoreLocalTests' own start of the meal step.
    private func launch() throws {
        if app.state != .notRunning {
            app.terminate()
            try need(app.wait(for: .notRunning, timeout: 30), "the previous instance did not exit")
        }
        app.launchArguments = ["-wgLocalMode", "YES", "-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO",
                               "-wgQAScene", "core-local-meal", "-wgQAClock", "10:05"]
        app.launch()
    }

    /// What the probe's node says now. Through snapshot(): it throws when the page reloads
    /// between the look and the read, where `label` fails the test.
    private func probe() -> [String: Any]? {
        let node = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"meal\"")).firstMatch
        guard node.exists, let label = (try? node.snapshot())?.label, let brace = label.lastIndex(of: "}") else { return nil } // WebKit appends the role
        return (try? JSONSerialization.jsonObject(with: Data(label[...brace].utf8))) as? [String: Any]
    }

    /// The probe's node once it says `phase` of round `n`.
    private func page(_ phase: String, _ n: Int) throws -> [String: Any] {
        let end = Date().addingTimeInterval(180)
        var last: [String: Any] = [:]
        repeat {
            if let v = probe() {
                last = v
                if v["phase"] as? String == phase, v["meal"] as? Int == n { return v }
                if phase == "judged", v["meal"] as? Int == n + 1 { return [:] } // reloaded between two looks; its row follows
                try need(v["phase"] as? String != "error", "the probe: \(QA.json(v))")
            }
            Thread.sleep(forTimeInterval: 0.3)
        } while Date() < end
        try need(false, "the page never said \(phase) \(n); last: \(QA.json(last))")
        return [:]
    }

    private var dir: URL { URL(fileURLWithPath: ProcessInfo.processInfo.environment["WG_MEAL_DIR"] ?? "/tmp") }
    private var build: String { ProcessInfo.processInfo.environment["WG_MEAL_BUILD"] ?? "unset" }

    private func write(_ row: [String: Any]) {
        var row = row
        row["version"] = build
        let line = QA.json(row) + "\n"
        print("MEAL \(line)")
        let url = dir.appendingPathComponent("meals.jsonl")
        if !FileManager.default.fileExists(atPath: url.path) { FileManager.default.createFile(atPath: url.path, contents: nil) }
        do {
            let file = try FileHandle(forWritingTo: url)
            try file.seekToEnd()
            try file.write(contentsOf: Data(line.utf8))
            try file.close()
        } catch { XCTFail("the row was not saved: \(error)") }
    }

    private func picture(_ step: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(build)-\(step).png"))
    }

    private func need(_ ok: Bool, _ why: @autoclosure () -> String) throws {
        if ok { return }
        picture("failed-\(name.filter(\.isLetter))")
        throw Failed(description: why())
    }
}
