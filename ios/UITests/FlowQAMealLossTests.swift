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
    private let rounds = 9

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    /// As run 51639274629: a start per meal, the name typed, Save.
    func testNothing() throws { try run("nothing", startEach: true) { nil } }

    func testHome() throws {
        try run("home") {
            XCUIDevice.shared.press(.home)
            guard self.left() else { return "the app stayed in front after Home" }
            Thread.sleep(forTimeInterval: 2)
            return self.back()
        }
    }

    /// XCUIDevice has no public lock button; pressLockButton is the private one WebDriverAgent uses.
    func testLock() throws {
        try run("lock") {
            let lock = NSSelectorFromString("pressLockButton")
            guard XCUIDevice.shared.responds(to: lock) else { return "XCUIDevice has no pressLockButton" }
            XCUIDevice.shared.perform(lock)
            guard self.left() else { return "the app stayed in front after the lock button" }
            Thread.sleep(forTimeInterval: 2)
            self.picture("locked")
            XCUIDevice.shared.press(.home) // wakes the screen; without a passcode activate() then unlocks
            Thread.sleep(forTimeInterval: 1)
            return self.back()
        }
    }

    /// `act` returns why it could not be done: the test then ends with that as its row, and does not fail.
    private func run(_ kind: String, startEach: Bool = false, _ act: () -> String?) throws {
        QA.reset()
        for n in 1...rounds {
            if n == 1 || startEach { try launch() }
            _ = try page("form", n)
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
            if judged["ok"] as? Bool != true { picture("LOSS-\(kind)-\(n)") }
            var row = try XCTUnwrap(try page("form", n + 1)["last"] as? [String: Any], "no result of round \(n)")
            row["kind"] = kind
            write(row)
        }
    }

    private func left() -> Bool {
        let end = Date().addingTimeInterval(8)
        while app.state == .runningForeground, Date() < end { Thread.sleep(forTimeInterval: 0.2) }
        return app.state != .runningForeground
    }

    private func back() -> String? {
        for _ in 0..<3 {
            app.activate()
            if app.wait(for: .runningForeground, timeout: 10) { return nil }
        }
        return "the app did not come back to the front"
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

    /// The probe's node once it says `phase` of round `n`.
    private func page(_ phase: String, _ n: Int) throws -> [String: Any] {
        let node = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"meal\"")).firstMatch
        let end = Date().addingTimeInterval(180)
        var last = "none"
        repeat {
            if node.exists {
                last = node.label // WebKit appends the role
                if let brace = last.lastIndex(of: "}"),
                   let v = (try? JSONSerialization.jsonObject(with: Data(last[...brace].utf8))) as? [String: Any] {
                    if v["phase"] as? String == phase, v["meal"] as? Int == n { return v }
                    try need(v["phase"] as? String != "error", "the probe: \(last)")
                }
            }
            Thread.sleep(forTimeInterval: 0.3)
        } while Date() < end
        try need(false, "the page never said \(phase) \(n); last: \(last)")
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
