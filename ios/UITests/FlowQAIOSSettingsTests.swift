import XCTest

/// iOS Settings → Apps → Med Tracker as a user sees it (bd med-w6gx.40): our
/// switches, no test-only one (App Store guideline 2.2). Its QA part builds
/// in Release, so nothing here may need a Debug-only hook.
@MainActor
final class FlowQAIOSSettingsTests: XCTestCase {
    func testNoTestSwitchInIOSSettings() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 60))
        let preferences = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
        preferences.launch()
        // Clear of the floating search bar: a row under it counts as hittable, but the bar takes the tap.
        func reachable(_ e: XCUIElement) -> Bool { e.exists && e.isHittable && e.frame.midY < preferences.frame.height * 0.85 }
        func scroll(to e: XCUIElement) {
            _ = e.waitForExistence(timeout: 10)
            for _ in 0..<8 where !reachable(e) { preferences.swipeUp(); Thread.sleep(forTimeInterval: 1) }
        }
        for name in ["Apps", "Med Tracker"] {
            let row = preferences.buttons[name].firstMatch
            scroll(to: row)
            XCTAssertTrue(reachable(row), "no \(name) row in iOS Settings")
            row.tap()
        }
        let test = preferences.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'diagnostic' OR label CONTAINS[c] 'test build'")).firstMatch
        for name in ["Switch account", "Local mode", "Lock"] {
            let toggle = preferences.switches[name].firstMatch
            scroll(to: toggle)
            XCTAssertTrue(reachable(toggle), "no \(name) switch on the app's Settings page")
            XCTAssertFalse(test.exists, "a test-only entry on the app's Settings page")
            let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
            attachment.name = "ios-settings-\(name.lowercased().replacingOccurrences(of: " ", with: "-")).png"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }
}
