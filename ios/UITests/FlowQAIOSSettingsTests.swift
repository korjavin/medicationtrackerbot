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
        let preferences = IOSSettings.openAppPage()
        let test = preferences.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'diagnostic' OR label CONTAINS[c] 'test build'")).firstMatch
        for name in ["Switch account", "Local mode", "Lock"] {
            let toggle = preferences.switches[name].firstMatch
            IOSSettings.scroll(to: toggle)
            XCTAssertTrue(IOSSettings.reachable(toggle), "no \(name) switch on the app's Settings page")
            XCTAssertFalse(test.exists, "a test-only entry on the app's Settings page")
            let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
            attachment.name = "ios-settings-\(name.lowercased().replacingOccurrences(of: " ", with: "-")).png"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }
}

/// The app's page in iOS Settings, driven as a user does (also by
/// FlowQALockTests.testLocalLockFromSettings).
@MainActor
enum IOSSettings {
    static let preferences = XCUIApplication(bundleIdentifier: "com.apple.Preferences")

    /// iOS Settings from its first page → Apps → Med Tracker.
    static func openAppPage() -> XCUIApplication {
        preferences.launch()
        for name in ["Apps", "Med Tracker"] {
            let row = preferences.buttons[name].firstMatch
            scroll(to: row)
            XCTAssertTrue(reachable(row), "no \(name) row in iOS Settings")
            row.tap()
        }
        return preferences
    }

    // Clear of the navigation bar and the floating search bar: a row under either can
    // count as hittable, but the bar takes the tap.
    static func reachable(_ e: XCUIElement) -> Bool {
        let height = preferences.frame.height
        return e.exists && e.isHittable && e.frame.midY > height * 0.15 && e.frame.midY < height * 0.85
    }

    // A slow drag held at its end leaves no fling, and moves less than the reachable
    // band is tall, so a row cannot jump over it (a whole swipe did, by luck).
    static func scroll(to e: XCUIElement) {
        func place(_ e: XCUIElement) -> String { e.exists ? "\(Int(e.frame.midY))" : "not loaded" }
        _ = e.waitForExistence(timeout: 10)
        for _ in 0..<20 where !reachable(e) {
            let before = place(e)
            let back = e.exists && e.frame.midY < preferences.frame.height * 0.5
            let from = preferences.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: back ? 0.4 : 0.7))
            let to = preferences.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: back ? 0.7 : 0.4))
            from.press(forDuration: 0.1, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.5)
            Thread.sleep(forTimeInterval: 1)
            XCTContext.runActivity(named: "scroll: row midY \(before) → \(place(e))") { _ in }
        }
    }
}
