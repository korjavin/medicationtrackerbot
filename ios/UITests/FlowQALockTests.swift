import XCTest
import LocalAuthentication

/// Flow QA for local mode's lock (bd med-w6gx.23.2, docs/ios.md "Flow QA
/// (Simulator)"): the real LocalLock state machine and DeviceAuth with
/// simulated Face ID — no app hook. The Simulator has no passcode, so without
/// enrolled biometry DeviceAuth lets anyone in; the flow enrolls Face ID first.
///
/// testLocalLock is four flows as activities: they share the app's state (the
/// lock the first one turns on, the last one turns off), and the last leaves
/// the lock off for any flow that runs after it.
@MainActor
final class FlowQALockTests: XCTestCase {
    nonisolated override func setUp() {
        super.setUp()
        // bd med-w6gx.23.8: a clean slate, so one failed flow stays one red test.
        MainActor.assumeIsolated { QA.reset() } // XCTest runs setUp on the main thread
    }

    func testLocalLock() {
        continueAfterFailure = false
        Biometry.enroll()
        let app = XCUIApplication()
        let locked = app.staticTexts["Med Tracker is locked"]
        let unlock = app.buttons["Unlock"]

        XCTContext.runActivity(named: "opt-in") { _ in
            let flow = "lock-opt-in"
            // No account: local mode (bd med-ta2n.17, no native intro with its
            // lock toggle); the lock goes on from Settings → App lock.
            app.launchArguments = ["-wgAccountHost", "", "-wgQAScene", "settings-home"]
            app.launch()
            require(flow, QA.readyNode(app).waitForExistence(timeout: 90), "settings-home never published #wg-qa-ready")
            let row = app.webViews.switches["App lock"]
            require(flow, row.waitForExistence(timeout: 15), "Settings shows no \"App lock\" row: Face ID enrollment did not reach the app")
            // The Simulator's enrollment can land late (bd med-o7zq.45, runs
            // 39544114011, 39547677012: the system check came up as "Enter
            // iPhone Passcode", or failed, on a sha that had passed): wait
            // until the runner itself sees Face ID before the first prompt.
            let biometry = Biometry.waitEnrolled(timeout: 30)
            // A check the Simulator fails or falls back to the passcode for
            // is the user's retry: cancel it, the row turns back off, tap again.
            var attempt = 0
            while "\(row.value ?? "")" != "1" || !row.isEnabled, attempt < 3 {
                attempt += 1
                if row.isEnabled { row.tap() }
                Thread.sleep(forTimeInterval: 1.5)
                shot(flow, "face-id-sheet-\(attempt)")
                if matchUntil(app, timeout: 20, { row.isEnabled && "\(row.value ?? "")" == "1" }) { break }
                cancelPrompt(app)
                _ = matchUntil(app, timeout: 8) { row.isEnabled }
            }
            require(flow, row.isEnabled && "\(row.value ?? "")" == "1",
                    "the App lock row did not turn on after \(attempt) check(s) (runner biometry: \(biometry))")
            shot(flow, "row-on")
            // (Not asserted from the prefs plist: cfprefsd may not have
            // flushed it yet; the lock screen and the local app below prove it.)
            app.terminate()
            app.launchArguments = ["-wgQAScene", "today"]
            app.launch()
            require(flow, locked.waitForExistence(timeout: 30), "relaunch with the lock on showed no lock screen")
            XCTAssertEqual(app.webViews.count, 0, "the web view is in the hierarchy behind the lock")
            shot(flow, "lock-screen")
            require(flow, matchUntil(app, timeout: 30) { !locked.exists }, "the launch prompt's match did not unlock")
            require(flow, QA.readyNode(app).waitForExistence(timeout: 90), "the local app never published #wg-qa-ready")
            require(flow, QA.tabBarShows(app, timeout: 10), "after unlock the app shows no tab bar")
            shot(flow, "unlocked")
        }

        XCTContext.runActivity(named: "cancel holds") { _ in
            let flow = "lock-cancel"
            app.terminate()
            app.launch()
            require(flow, locked.waitForExistence(timeout: 30), "relaunch showed no lock screen")
            Thread.sleep(forTimeInterval: 2) // the launch prompt is up
            shot(flow, "face-id-sheet")
            failPrompt(app, until: { unlock.exists && unlock.isEnabled })
            Thread.sleep(forTimeInterval: 3) // no re-prompt loop
            require(flow, locked.exists, "a failed check let the app open")
            require(flow, unlock.isEnabled, "Unlock is not enabled after a failed check (a prompt still up?)")
            XCTAssertEqual(app.webViews.count, 0, "the web view is in the hierarchy behind the lock")
            shot(flow, "held")
            unlock.tap()
            require(flow, matchUntil(app, timeout: 30) { !locked.exists }, "Unlock's match did not unlock")
            require(flow, QA.tabBarShows(app, timeout: 60), "after unlock the app shows no tab bar")
            shot(flow, "unlocked")
        }

        XCTContext.runActivity(named: "background") { _ in
            let flow = "lock-background"
            XCUIDevice.shared.press(.home)
            Thread.sleep(forTimeInterval: 2)
            app.activate()
            require(flow, locked.waitForExistence(timeout: 15), "back from the background showed no lock screen")
            XCTAssertEqual(app.webViews.count, 0, "the web view is in the hierarchy behind the lock")
            shot(flow, "lock-screen")
            require(flow, matchUntil(app, timeout: 30) { !locked.exists }, "the return prompt's match did not unlock")
            require(flow, QA.tabBarShows(app, timeout: 30), "after unlock the app shows no tab bar")
            shot(flow, "unlocked")
        }

        XCTContext.runActivity(named: "lock off") { _ in
            let flow = "lock-off"
            app.terminate()
            app.launchArguments = ["-wgQAScene", "settings-home"]
            app.launch()
            require(flow, locked.waitForExistence(timeout: 30), "relaunch showed no lock screen")
            require(flow, matchUntil(app, timeout: 30) { !locked.exists }, "the launch prompt's match did not unlock")
            require(flow, QA.readyNode(app).waitForExistence(timeout: 90), "settings-home never published #wg-qa-ready")
            let row = app.webViews.switches["App lock"]
            require(flow, row.waitForExistence(timeout: 15), "Settings shows no \"App lock\" row")
            XCTAssertEqual("\(row.value ?? "")", "1", "the App lock row is not on")
            shot(flow, "row-on")
            row.tap()
            Thread.sleep(forTimeInterval: 1) // the row disables itself while lock.set runs
            require(flow, matchUntil(app, timeout: 30) { row.isEnabled && "\(row.value ?? "")" == "0" },
                          "the App lock row did not turn off")
            shot(flow, "row-off")

            app.terminate()
            app.launchArguments = []
            app.launch()
            require(flow, QA.tabBarShows(app, timeout: 60), "with the lock off the app did not open straight to the tab bar")
            XCTAssertFalse(locked.exists, "the lock screen showed with the lock off")
            shot(flow, "relaunch")
            app.terminate()
        }
    }

    /// bd med-o7zq.48: Home while Settings → App lock waits for the owner.
    /// Twice each way: with the system prompt still open, and with the yes
    /// held until the app is in the background (Debug-only `-wgQALockLate`).
    /// Whatever the order, the lock on never means the page open unasked, and
    /// the row shows the real state. Starts with the lock off (testLocalLock
    /// leaves it so) and leaves it off.
    func testLocalLockHome() {
        continueAfterFailure = false
        Biometry.enroll()
        let app = XCUIApplication()
        let locked = app.staticTexts["Med Tracker is locked"]
        let unlock = app.buttons["Unlock"]
        let row = app.webViews.switches["App lock"]
        /// "0" / "1", or nil while there is no row or a check still runs.
        func value() -> String? { row.exists && row.isEnabled ? "\(row.value ?? "")" : nil }
        func launch(_ flow: String, late: Bool, on: Bool) {
            app.terminate()
            app.launchArguments = ["-wgAccountHost", "", "-wgQAScene", "settings-home"] + (late ? ["-wgQALockLate", "YES"] : [])
            app.launch()
            if on {
                require(flow, locked.waitForExistence(timeout: 60), "relaunch with the lock on showed no lock screen")
                require(flow, matchUntil(app, timeout: 60) { !locked.exists }, "the launch prompt's match did not unlock")
            }
            require(flow, QA.readyNode(app).waitForExistence(timeout: 90), "settings-home never published #wg-qa-ready")
            require(flow, wait { value() == (on ? "1" : "0") }, "the App lock row does not start \(on ? "on" : "off")")
        }
        /// Taps the row, answers the check when `yes`, then Home and back.
        func homeDuringCheck(_ flow: String, yes: Bool) {
            row.tap()
            Thread.sleep(forTimeInterval: 2) // the prompt is up
            shot(flow, "face-id-sheet")
            if yes {
                _ = matchUntil(app, timeout: 5) { false }
                shot(flow, "answered")
            }
            XCUIDevice.shared.press(.home)
            Thread.sleep(forTimeInterval: 3)
            app.activate()
        }
        /// The return shows the lock screen and no page; the prompt opens the app.
        func closedThenUnlock(_ flow: String, button: Bool = false) {
            require(flow, locked.waitForExistence(timeout: 60), "back from the background showed no lock screen")
            XCTAssertEqual(app.webViews.count, 0, "the web view is in the hierarchy behind the lock")
            shot(flow, "lock-screen")
            if button {
                failPrompt(app, flow: flow, until: { unlock.exists && unlock.isEnabled })
                require(flow, locked.exists && unlock.isEnabled, "a failed check did not leave the lock screen with Unlock")
                unlock.tap()
            }
            require(flow, matchUntil(app, timeout: 60) { !locked.exists }, "the match did not unlock")
            require(flow, wait { value() == "1" }, "the App lock row does not show the lock still on")
            shot(flow, "row-on")
        }

        XCTContext.runActivity(named: "on, Home with the prompt open") { _ in
            let flow = "lock-home-on"
            launch(flow, late: false, on: false)
            _ = Biometry.waitEnrolled(timeout: 60)
            homeDuringCheck(flow, yes: false)
            if !wait({ locked.exists || value() != nil }) { cancelPrompt(app) } // the prompt outlived Home
            require(flow, wait { value() == "0" }, "an unconfirmed switch-on did not leave the row off")
            XCTAssertFalse(locked.exists, "the lock is on without a confirmed check")
            shot(flow, "row-off")
        }

        XCTContext.runActivity(named: "on, the yes comes in the background") { _ in
            let flow = "lock-late-on"
            launch(flow, late: true, on: false)
            // As in opt-in: a check the Simulator did not match is tried again.
            // Row on with the page open is the bug, never a retry.
            for _ in 0..<3 {
                homeDuringCheck(flow, yes: true)
                if !wait({ locked.exists || value() != nil }) { cancelPrompt(app) }
                require(flow, wait { locked.exists || value() != nil }, "neither the lock screen nor the row after the return")
                if locked.exists { break }
                require(flow, value() == "0", "the lock is on and the page is open without being asked")
            }
            closedThenUnlock(flow, button: true)
        }

        XCTContext.runActivity(named: "off, the yes comes in the background") { _ in
            let flow = "lock-late-off"
            homeDuringCheck(flow, yes: true)
            closedThenUnlock(flow)
        }

        XCTContext.runActivity(named: "off, Home with the prompt open") { _ in
            let flow = "lock-home-off"
            launch(flow, late: false, on: true)
            homeDuringCheck(flow, yes: false)
            closedThenUnlock(flow)
            // Uninterrupted, it goes off (and stays off for the next flow).
            row.tap()
            Thread.sleep(forTimeInterval: 1)
            require(flow, matchUntil(app, timeout: 60) { value() == "0" }, "the App lock row did not turn off")
            shot(flow, "row-off")
            app.terminate()
        }
    }

    /// bd med-o7zq.50: a choice the phone can't keep (Debug-only
    /// `-wgQALockUnstored`, the full phone) puts the row back and says so,
    /// both ways; the app stopped right after "on" is locked; and a lock from
    /// before LockStore's file (removed here) stays on over two starts.
    /// Starts with the lock off and leaves it off.
    func testLocalLockNotStored() throws {
        continueAfterFailure = false
        Biometry.enroll()
        let app = XCUIApplication()
        let locked = app.staticTexts["Med Tracker is locked"]
        let row = app.webViews.switches["App lock"]
        func value() -> String? { row.exists && row.isEnabled ? "\(row.value ?? "")" : nil }
        func message(_ way: String) -> XCUIElement {
            app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "The app lock couldn't be turned \(way).")).firstMatch
        }
        func fileThere() throws -> Bool {
            FileManager.default.fileExists(atPath: try XCTUnwrap(QA.appContainer()).appendingPathComponent(QA.lockFile).path)
        }
        func launch(_ flow: String, unstored: Bool = false, on: Bool) {
            app.terminate()
            app.launchArguments = ["-wgAccountHost", "", "-wgQAScene", "settings-home"] + (unstored ? ["-wgQALockUnstored", "YES"] : [])
            app.launch()
            if on {
                require(flow, locked.waitForExistence(timeout: 60), "a start with the lock on showed no lock screen")
                shot(flow, "lock-screen")
                require(flow, matchUntil(app, timeout: 60) { !locked.exists }, "the launch prompt's match did not unlock")
            }
            require(flow, QA.readyNode(app).waitForExistence(timeout: 90), "settings-home never published #wg-qa-ready")
            require(flow, wait { value() == (on ? "1" : "0") }, "the App lock row does not start \(on ? "on" : "off")")
        }
        /// Taps the row and answers the check; one the Simulator fails is the user's retry, as in opt-in.
        func tapRow(_ flow: String, _ done: () -> Bool) {
            for _ in 0..<3 {
                if row.isEnabled { row.tap() }
                Thread.sleep(forTimeInterval: 1.5)
                if matchUntil(app, timeout: 60, done) { return }
                cancelPrompt(app)
                _ = matchUntil(app, timeout: 60) { done() || row.isEnabled }
            }
            require(flow, done(), "the App lock row's check never ended as expected")
        }
        func refused(_ flow: String, _ way: String, stays: String) {
            tapRow(flow) { message(way).exists }
            shot(flow, "message")
            app.webViews.buttons["OK"].firstMatch.tap()
            require(flow, wait { !message(way).exists && value() == stays }, "the App lock row did not go back to \(stays)")
            shot(flow, "row-back")
        }

        XCTContext.runActivity(named: "on, not stored") { _ in
            let flow = "lock-unstored-on"
            launch(flow, unstored: true, on: false)
            _ = Biometry.waitEnrolled(timeout: 60)
            refused(flow, "on", stays: "0")
            launch(flow, on: false) // the restart agrees with the row
            XCTAssertFalse(locked.exists, "the lock is on after a refused switch-on")
        }

        try XCTContext.runActivity(named: "stopped right after on; the update") { _ in
            let flow = "lock-update"
            tapRow(flow) { value() == "1" }
            launch(flow, on: true)
            XCTAssertTrue(try fileThere(), "the lock is on without its file")
            app.terminate()
            try FileManager.default.removeItem(at: try XCTUnwrap(QA.appContainer()).appendingPathComponent(QA.lockFile))
            launch(flow, on: true)
            XCTAssertTrue(try fileThere(), "the first start did not add the file")
        }

        try XCTContext.runActivity(named: "off, not stored") { _ in
            let flow = "lock-unstored-off"
            launch(flow, unstored: true, on: true)
            refused(flow, "off", stays: "1")
            launch(flow, on: true) // the restart agrees with the row
            tapRow(flow) { value() == "0" }
            shot(flow, "row-off")
            XCTAssertFalse(try fileThere(), "the lock is off but its file is there")
            launch(flow, on: false)
            XCTAssertFalse(locked.exists, "the lock screen showed with the lock off")
            app.terminate()
        }
    }

    /// bd med-o7zq.51: Lock flipped on the real iOS Settings page (a stored
    /// value, not a launch argument) closes the very next opening, from the
    /// background and from a stopped app; flipped off, the app asks once more.
    /// Starts with the lock off and leaves it off.
    func testLocalLockFromSettings() {
        continueAfterFailure = false
        Biometry.enroll()
        let app = XCUIApplication()
        let locked = app.staticTexts["Med Tracker is locked"]
        let unlock = app.buttons["Unlock"]
        let row = app.webViews.switches["App lock"]
        func value() -> String? { row.exists && row.isEnabled ? "\(row.value ?? "")" : nil }
        /// iOS Settings → Apps → Med Tracker → Lock, left at `want`.
        func flip(_ flow: String, to want: String) {
            let toggle = IOSSettings.openAppPage().switches["Lock"].firstMatch
            IOSSettings.scroll(to: toggle)
            require(flow, IOSSettings.reachable(toggle), "no Lock switch on the app's Settings page")
            require(flow, "\(toggle.value ?? "")" != want, "the Lock switch is already \(want)")
            // The switch itself, at the row's right end: the row's middle may not flip it.
            toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
            require(flow, wait { "\(toggle.value ?? "")" == want }, "the Lock switch did not go to \(want)")
            shot(flow, "ios-settings")
        }
        /// The opening shows the lock screen and no page; a failed check holds
        /// it with no second prompt; Unlock opens.
        func closedThenUnlock(_ flow: String) {
            require(flow, locked.waitForExistence(timeout: 60), "the opening after the switch showed no lock screen")
            XCTAssertEqual(app.webViews.count, 0, "the web view is in the hierarchy behind the lock")
            Thread.sleep(forTimeInterval: 2) // the prompt is up
            shot(flow, "lock-screen")
            failPrompt(app, flow: flow, until: { unlock.exists && unlock.isEnabled })
            Thread.sleep(forTimeInterval: 3) // no re-prompt loop
            require(flow, locked.exists && unlock.isEnabled, "a failed check did not leave the lock screen with Unlock")
            shot(flow, "held")
            unlock.tap()
            require(flow, matchUntil(app, timeout: 60) { !locked.exists }, "Unlock's match did not unlock")
        }

        app.launchArguments = ["-wgAccountHost", "", "-wgQAScene", "settings-home"]
        app.launch()
        require("lock-settings", QA.readyNode(app).waitForExistence(timeout: 90), "settings-home never published #wg-qa-ready")
        require("lock-settings", wait { value() == "0" }, "the App lock row does not start off")
        _ = Biometry.waitEnrolled(timeout: 60)

        XCTContext.runActivity(named: "on, the app in the background") { _ in
            let flow = "lock-settings-warm"
            flip(flow, to: "1")
            app.activate()
            closedThenUnlock(flow)
            require(flow, wait { value() == "1" }, "the App lock row does not show the lock on")
            shot(flow, "row-on")
        }

        XCTContext.runActivity(named: "off, asked once more") { _ in
            let flow = "lock-settings-off"
            flip(flow, to: "0")
            app.activate()
            closedThenUnlock(flow)
            require(flow, wait { value() == "0" }, "the App lock row does not show the lock off")
            shot(flow, "row-off")
        }

        XCTContext.runActivity(named: "on, the app stopped") { _ in
            let flow = "lock-settings-cold"
            app.terminate()
            flip(flow, to: "1")
            app.launch()
            closedThenUnlock(flow)
            require(flow, QA.readyNode(app).waitForExistence(timeout: 90), "settings-home never published #wg-qa-ready")
            require(flow, wait { value() == "1" }, "the App lock row does not show the lock on")
            shot(flow, "row-on")
            row.tap()
            Thread.sleep(forTimeInterval: 1)
            require(flow, matchUntil(app, timeout: 60) { value() == "0" }, "the App lock row did not turn off")
            app.terminate()
        }
    }

    /// Up to 60 s for `done`, without answering any check.
    private func wait(_ done: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(60)
        while Date() < end {
            if done() { return true }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return done()
    }

    /// Posts a Face ID match every 2 s until `done` (a match with no sheet up
    /// is dropped), accepting the one-time "use Face ID?" permission alert.
    private func matchUntil(_ app: XCUIApplication, timeout: TimeInterval, _ done: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if done() { return true }
            allowFaceID(app)
            Biometry.post("com.apple.BiometricKit_Sim.pearl.match")
            Thread.sleep(forTimeInterval: 2)
        }
        return done()
    }

    /// A non-match, then the sheet's Cancel (the policy allows a retry or
    /// passcode, so a non-match alone may leave the sheet up).
    private func failPrompt(_ app: XCUIApplication, flow: String = "lock-cancel", until done: () -> Bool) {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let end = Date().addingTimeInterval(20)
        while Date() < end, !done() {
            Biometry.post("com.apple.BiometricKit_Sim.pearl.nomatch")
            Thread.sleep(forTimeInterval: 1.5)
            shot(flow, "face-id-nomatch")
            // "Face Not Recognized" → Try Face ID Again / Cancel (the sheet
            // exposes Cancel more than once).
            for owner in [app, springboard] where owner.buttons["Cancel"].firstMatch.exists {
                owner.buttons["Cancel"].firstMatch.tap()
                break
            }
            Thread.sleep(forTimeInterval: 1.5)
        }
    }

    /// Cancels whatever system check is up (Face ID retry alert or the
    /// passcode sheet); lock.set then answers false and the row re-enables.
    private func cancelPrompt(_ app: XCUIApplication) {
        for id in [nil, "com.apple.springboard", "com.apple.CoreAuthUI"] {
            let owner = id.map { XCUIApplication(bundleIdentifier: $0) } ?? app
            let cancel = owner.buttons["Cancel"].firstMatch
            if cancel.exists { cancel.tap(); return }
        }
    }

    private func allowFaceID(_ app: XCUIApplication) {
        for owner in [app, XCUIApplication(bundleIdentifier: "com.apple.springboard")] {
            let ok = owner.alerts.buttons["OK"]
            if ok.exists { ok.tap() }
        }
    }

    /// XCTAssertTrue that first attaches what the screen showed and puts the
    /// element tree, on one line, in the failure message (the job's log keeps
    /// only " error: " lines and the artifact only PNGs).
    private func require(_ flow: String, _ ok: Bool, _ message: String) {
        guard !ok else { return }
        shot(flow, "failed")
        let tree = XCUIApplication().debugDescription.split(separator: "\n").joined(separator: " | ")
        XCTFail("\(message) — tree: \(tree.prefix(6000))")
    }

    private func shot(_ flow: String, _ step: String) {
        let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
        attachment.name = "\(flow)-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

/// The Simulator's biometry, driven the way `xcrun simctl spawn <udid>
/// notifyutil` does: Darwin notifications, posted from the runner (it runs
/// inside the same Simulator). libnotify through dlsym: it is in libSystem,
/// but Swift has no module for notify.h.
private enum Biometry {
    private typealias Post = @convention(c) (UnsafePointer<CChar>) -> UInt32
    private typealias Register = @convention(c) (UnsafePointer<CChar>, UnsafeMutablePointer<Int32>) -> UInt32
    private typealias SetState = @convention(c) (Int32, UInt64) -> UInt32

    private static func sym<T>(_ name: String, _: T.Type) -> T {
        unsafeBitCast(dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)!, to: T.self) // RTLD_DEFAULT
    }

    static func post(_ name: String) {
        _ = sym("notify_post", Post.self)(name)
    }

    /// `notifyutil -s com.apple.BiometricKit.enrollmentChanged 1 -p com.apple.BiometricKit.enrollmentChanged`.
    static func enroll() {
        let name = "com.apple.BiometricKit.enrollmentChanged"
        var token: Int32 = 0
        _ = sym("notify_register_check", Register.self)(name, &token)
        _ = sym("notify_set_state", SetState.self)(token, 1)
        post(name)
        Thread.sleep(forTimeInterval: 1)
    }

    /// Re-enrolls until the runner (same Simulator) can evaluate Face ID;
    /// returns what it last saw, for the failure message.
    static func waitEnrolled(timeout: TimeInterval) -> String {
        let end = Date().addingTimeInterval(timeout)
        var state = ""
        repeat {
            let context = LAContext()
            var error: NSError?
            let ok = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
            state = "type=\(context.biometryType.rawValue) ok=\(ok) error=\(error?.code ?? 0)"
            if ok, context.biometryType == .faceID { return state }
            enroll()
        } while Date() < end
        return state
    }
}
