import XCTest

/// "Join and erase" whose time ran out (bd med-4kmt.26,
/// testscenarios/common/join-erase-never-done-unerased.yaml): the shell erases
/// nothing and says so, at every Try again, and the phone's records are still
/// there. The account is a real one on the qa job's cmd/cloud, claimed with the
/// soft authenticator; `-wgQAJoinErase YES` (Shell.swift, Debug) stands in for
/// the join 11 minutes earlier. The invite is one-shot, so this class has its own part.
@MainActor
final class FlowQAJoinEraseTests: XCTestCase {
    nonisolated override func setUp() {
        super.setUp()
        MainActor.assumeIsolated { QA.reset() }
    }

    func testExpiredJoinEraseSaysSo() throws {
        continueAfterFailure = false
        let claim = try XCTUnwrap(ProcessInfo.processInfo.environment["WG_QA_OFFLINE_CLAIM_URL"].flatMap(URL.init(string:)))
        let sub = try XCTUnwrap(claim.host?.split(separator: ".").first)
        let token = try XCTUnwrap(claim.fragment?.split(separator: "=").last)
        let link = try XCTUnwrap(URL(string: "medtracker://i/\(sub)#\(token)"))
        let app = XCUIApplication()

        // Records on the phone, then an account.
        launch(app, ["-wgAccountHost", "", "-wgQAScene", "today"])
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 120), "the seeded local app never showed")
        let opened = Date(); app.open(link)
        let offer = app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Turn on sync'")).firstMatch
        XCTAssertTrue(offer.waitForExistence(timeout: 60), "the invite was not offered")
        QA.tapOffer(app, offer, ready: Date(), opened: opened)
        QA.claimContinue(app).tap()
        XCTAssertTrue(open(app, until: app.webViews.buttons["Train"]), "the claimed account never opened")

        // The boot after the claim, with the join's erase 11 minutes old.
        launch(app, ["-wgQAJoinErase", "YES"])
        let dialog = text(app, "Erase didn")
        XCTAssertTrue(open(app, until: dialog), "an expired erase was not reported")
        XCTAssertTrue(text(app, "could not be erased").exists)
        shot("dialog")
        app.webViews.buttons["Try again"].tap()
        Thread.sleep(forTimeInterval: 5) // the dialog closes, the shell answers, it comes back
        XCTAssertTrue(dialog.waitForExistence(timeout: 60), "Try again on an expired erase was answered as done")
        shot("try-again")
        let notNow = app.webViews.buttons["Not now"]
        for _ in 0..<3 where dialog.exists {
            notNow.tap()
            _ = dialog.waitForNonExistence(timeout: 10)
        }
        XCTAssertFalse(dialog.exists, "Not now did not close the dialog")

        // Nothing was erased: back without the account, the records are there.
        launch(app, ["-wgForgetAccount", "YES"])
        XCTAssertTrue(QA.inviteSheetShows(app, timeout: 60), "Switch account did not land in local mode")
        app.webViews.buttons["Not now"].tap()
        XCTAssertTrue(QA.tabBarShows(app, timeout: 60))
        let record = text(app, "Lisinopril")
        let timeline = QA.control(app, "Timeline")
        for _ in 0..<3 where !record.exists {
            app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Meds'")).firstMatch.tap()
            if timeline.waitForExistence(timeout: 10) { timeline.tap() }
            _ = record.waitForExistence(timeout: 20)
        }
        shot("records-kept")
        XCTAssertTrue(record.exists, "the phone's records are gone")
        app.terminate()
    }

    private func launch(_ app: XCUIApplication, _ extra: [String]) {
        if app.state != .notRunning {
            app.terminate()
            XCTAssertTrue(app.wait(for: .notRunning, timeout: 30), "the previous instance did not exit")
        }
        app.launchArguments = ["-wgLocalLockOn", "NO", "-wgLocalLock", "NO", "-wgQASoftAuthn", "YES"] + extra
        app.launch()
    }

    /// Passes the steps an account may show first, until `target` shows.
    private func open(_ app: XCUIApplication, until target: XCUIElement) -> Bool {
        let end = Date().addingTimeInterval(120)
        while Date() < end {
            if target.waitForExistence(timeout: 2) { return true }
            for label in ["Continue in browser anyway", "Unlock with passkey"] {
                let b = app.webViews.buttons[label]
                if b.exists { b.tap() }
            }
        }
        return false
    }

    private func text(_ app: XCUIApplication, _ value: String) -> XCUIElement {
        app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
    }

    private func shot(_ step: String) {
        let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
        attachment.name = "join-erase-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
