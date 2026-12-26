import XCTest

/// Flow QA: reminders that fall due while the page replaces the list (bd
/// med-lc8d; testscenarios/ios/reminder-due-during-replace.yaml). The page
/// half, with the cases, is ios/qa/replace-probe.js; the shell is real.
@MainActor
final class FlowQAReplaceTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private static let rounds = 8

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = true
        MainActor.assumeIsolated { QA.reset() }
    }

    /// 64 rows, 8 rounds of 5 arms: every due reminder rings once.
    func testDueWhileTheListIsReplaced() throws {
        launch("settings-backup") // the golden fake vault
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 120), "the fake vault was not imported")
        launch("replace-\(Self.rounds)")
        // Settled first: tapped while the alert comes in, XCTest's own handler
        // closes it and the tap then finds no button (run 51867468059).
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"].firstMatch
        if allow.waitForExistence(timeout: 60) {
            let screen = app.frame
            for _ in 0..<20 {
                if HealthDiagnosticTests.tapIfSettled(allow, within: screen) { break }
                Thread.sleep(forTimeInterval: 0.5)
            }
        }

        let end = Date().addingTimeInterval(1500)
        var page: [String: Any] = [:]
        while Date() < end, !["done", "error"].contains(page["phase"] as? String ?? "") {
            Thread.sleep(forTimeInterval: 5)
            page = state() ?? page
        }
        let attachment = XCTAttachment(data: Data(QA.json(page).utf8), uniformTypeIdentifier: "public.json")
        attachment.name = "reminder-replace.json"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertEqual(page["phase"] as? String, "done", QA.json(page))
        XCTAssertEqual(page["permission"] as? String, "granted")
        let arms = page["arms"] as? [String: [String: Any]] ?? [:]
        XCTAssertEqual(arms.count, 5)
        for (name, arm) in arms.sorted(by: { $0.key < $1.key }) {
            XCTAssertEqual(arm["asked"] as? Int, Self.rounds * 8, name)
            for what in ["lost", "twice", "wrong"] {
                XCTAssertEqual(arm[what] as? [String], [], "\(name) \(what); slowest call \(arm["callMs"] ?? "?") ms, latest ring \(arm["lateMs"] ?? "?") ms")
            }
        }
    }

    private func launch(_ scene: String) {
        app.launchArguments = ["-wgLocalMode", "1", "-wgLocalLockOn", "0", "-wgLocalLock", "0", "-wgQAScene", scene]
        app.launch()
    }

    private func state() -> [String: Any]? {
        let node = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"probe\"")).firstMatch
        guard node.exists else { return nil }
        let raw = node.label // WebKit appends the role
        guard let brace = raw.lastIndex(of: "}") else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(raw[...brace].utf8))) as? [String: Any]
    }
}
