import XCTest

/// med-lc8d, throwaway: how long Notifications.schedule leaves the phone
/// without its pending reminders. The page half is ios/qa/latency-probe.js; the
/// numbers come from the shell's own file (Documents/lc8d.jsonl).
@MainActor
final class FlowQALatencyTests: XCTestCase {
    private lazy var app = XCUIApplication()
    private var events: [[String: Any]] = []

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = false
        MainActor.assumeIsolated {
            QA.reset()
            if let dir = QA.appContainer() { try? FileManager.default.removeItem(at: dir.appendingPathComponent("Documents/lc8d.jsonl")) }
        }
    }

    func testScheduleGap() throws {
        defer { save() }
        launch("settings-backup") // the golden demo vault
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 180), "the demo vault was not imported")
        Thread.sleep(forTimeInterval: 3)
        launch("lat-seed")
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 60) { allow.tap() }
        try wait("seed", 180) { $0["note"] as? String == "seed-done" }

        launch("lat-bench")
        try wait("bench", 900) { $0["note"] as? String == "bench-done" }
        save("bench")

        for _ in 0..<15 {
            app.terminate()
            Thread.sleep(forTimeInterval: 1)
            try own("cold") { launch(nil) }
        }
        for _ in 0..<15 {
            XCUIDevice.shared.press(.home)
            Thread.sleep(forTimeInterval: 4)
            try own("foreground") { app.activate() }
        }
        save("launches")
        for _ in 0..<10 {
            launch("lat-fill")
            let from = Date().timeIntervalSince1970
            try wait("fill", 90) { $0["note"] as? String == "fill-done" && ($0["at"] as? Double ?? 0) > from }
            app.terminate()
            Thread.sleep(forTimeInterval: 1)
            try own("cold-delivered") { launch(nil) }
        }
    }

    func testDueDuringReplace() throws {
        defer { save("due") }
        launch("settings-backup")
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 180), "the demo vault was not imported")
        Thread.sleep(forTimeInterval: 3)
        launch("lat-seed")
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 60) { allow.tap() }
        try wait("seed", 180) { $0["note"] as? String == "seed-done" }
        launch("lat-due")
        try wait("due", 2100) { $0["note"] as? String == "due-done" }
    }

    func testRepeatAfterLostRing() throws {
        defer { save("repeat") }
        launch("settings-backup")
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 180), "the demo vault was not imported")
        Thread.sleep(forTimeInterval: 3)
        launch("lat-ask")
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 60) { allow.tap() }
        try wait("ask", 120) { $0["note"] as? String == "seed-done" }
        launch("lat-repeat")
        try wait("repeat", 2500) { $0["note"] as? String == "repeat-done" }
    }

    private func launch(_ scene: String?) {
        app.launchArguments = ["-wgLocalMode", "1", "-wgLocalLockOn", "0", "-wgLocalLock", "0"] + (scene.map { ["-wgQAScene", $0] } ?? [])
        app.launch()
    }

    /// Runs `start` and waits for the app's own schedule, then for any that follow it.
    private func own(_ kind: String, _ start: () -> Void) throws {
        let at = Date().timeIntervalSince1970
        events.append(["event": kind, "at": at])
        start()
        try wait(kind, 60) { $0["case"] as? String == "app" && ($0["wall0"] as? Double ?? 0) > at }
        Thread.sleep(forTimeInterval: 4)
        events.append(["event": "end", "at": Date().timeIntervalSince1970])
    }

    private func lines() -> [[String: Any]] {
        guard let file = QA.appContainer()?.appendingPathComponent("Documents/lc8d.jsonl"),
              let text = try? String(contentsOf: file, encoding: .utf8) else { return [] }
        return text.split(separator: "\n").compactMap { (try? JSONSerialization.jsonObject(with: Data($0.utf8))) as? [String: Any] }
    }

    private func wait(_ what: String, _ timeout: TimeInterval, _ ok: ([String: Any]) -> Bool) throws {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            let all = lines()
            if let bad = all.first(where: { $0["note"] as? String == "error" }) { throw Failed(description: "\(what): \(QA.json(bad))") }
            if all.contains(where: ok) { return }
            Thread.sleep(forTimeInterval: 1)
        }
        throw Failed(description: "\(what): nothing after \(timeout) s; last \(QA.json(lines().last))")
    }

    private struct Failed: Error, CustomStringConvertible { let description: String }

    private func save(_ step: String = "raw") {
        let env = ProcessInfo.processInfo.environment
        let all: [String: Any] = ["lines": lines(), "events": events, "simulator": env["SIMULATOR_DEVICE_NAME"] ?? "",
                                  "model": env["SIMULATOR_MODEL_IDENTIFIER"] ?? "", "os": ProcessInfo.processInfo.operatingSystemVersionString]
        let attachment = XCTAttachment(data: Data(QA.json(all).utf8), uniformTypeIdentifier: "public.json")
        attachment.name = "lc8d-\(step).json"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
