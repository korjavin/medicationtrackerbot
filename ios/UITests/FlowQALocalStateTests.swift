import Darwin
import SQLite3
import XCTest

/// Flow QA: the lost local database (bd med-4kmt.6, docs/ios.md "Flow QA
/// (Simulator)"; testscenarios/common/local-database-lost.yaml). The shell's
/// local.state is real, and so is the damage: the runner deletes, overwrites or
/// SIGKILLs from outside (the Simulator's files and processes are this Mac's).
/// The page half is ios/qa/local-state-probe.js. Process and damage helpers
/// come from the evidence test of bd med-4kmt.4.
///
/// Kills make XCTest report "crashed", so continueAfterFailure stays on and a
/// failed step ends the flow by throwing (`need`).
@MainActor
final class FlowQALocalStateTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private var flow = "local-state"

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = true
        MainActor.assumeIsolated { QA.reset() }
    }

    /// The app is killed on purpose: XCTest's own reports of that are not failures.
    nonisolated override func record(_ issue: XCTIssue) {
        let text = issue.compactDescription
        if text.localizedCaseInsensitiveContains("crash") || text.localizedCaseInsensitiveContains("not running") {
            return print("dropped XCTest issue: \(text)")
        }
        super.record(issue)
    }

    // MARK: Flows

    /// Database gone → the loss screen at every start → Restore from the file
    /// Settings saved: every record back. Gone again → Start new → a first run.
    func testLostDatabase() throws {
        flow = "local-lost"
        try seed()
        // The file itself is out of the phone's backup; the check can tell one that is not.
        let beside = stateFile.deletingLastPathComponent().appendingPathComponent("qa-beside")
        try Data("x".utf8).write(to: beside)
        defer { try? FileManager.default.removeItem(at: beside) }
        try need(excluded(stateFile) == true && excluded(beside) == false, "backup flag: state \(String(describing: excluded(stateFile))), another file \(String(describing: excluded(beside)))")
        stopAll()
        launch(scene: "backup-audit")
        let before = try audit()
        let backup = try saveBackup()
        defer { try? FileManager.default.removeItem(at: backup) }

        stopAll()
        try loseDatabase()
        for start in 1...2 {
            launch()
            try held("are gone")
            try waitState("lost")
            shot("start-\(start)")
            if start == 1 { stopAll() }
        }
        try need(!app.webViews.buttons["Try again"].exists, "the loss screen offers Try again")
        let name = backup.lastPathComponent
        let file = app.cells.matching(NSPredicate(format: "identifier BEGINSWITH %@ OR label BEGINSWITH %@", name, name)).firstMatch
        try need(QA.tapUntil(button("Restore from a backup file"), shows: file, timeout: 60), "the native picker does not list \(name)")
        shot("picker")
        file.tap()
        try need(QA.tabBarShows(app, timeout: 120), "the app did not open after Restore")
        try waitState("has-data")
        shot("restored")
        stopAll()
        launch(scene: "backup-audit")
        let after = try audit()
        let sections = [before, after].map { $0["sections"] as? [String: String] ?? [:] }
        let changed = Set(sections[0].keys).union(sections[1].keys).filter { sections[0][$0] != sections[1][$0] }.sorted()
        try need(!sections[0].isEmpty && changed.isEmpty, "the restored records differ in \(changed)")
        try need(after as NSDictionary == before as NSDictionary, "the restored records differ: \(QA.json(after["counts"])) for \(QA.json(before["counts"]))")

        stopAll()
        try loseDatabase()
        launch()
        try held("are gone")
        try need(QA.tapUntil(button("Start new"), shows: webText("Start with an empty app?"), timeout: 60), "Start new asked nothing")
        shot("start-new")
        let confirm = app.webViews.buttons.matching(NSPredicate(format: "label == 'Start new'"))
        confirm.element(boundBy: confirm.count - 1).tap()
        try need(QA.w1Shows(app, timeout: 90), "Start new gave no first run")
        try waitState(nil)
        shot("first-run")
        stopAll()
        launch()
        try need(QA.w1Shows(app, timeout: 90), "the start after Start new is no first run")
    }

    /// "Join and erase"'s wipe (Shell.eraseLocalOrigin, by its QA lever) is no loss.
    func testShellWipeIsNoLoss() throws {
        flow = "local-wiped"
        try seed()
        stopAll()
        launch(extra: ["-wgQAEraseLocal", "YES"])
        try need(QA.w1Shows(app, timeout: 90), "no first run after the shell's wipe")
        try waitState(nil)
        shot("first-run")
    }

    func testUnreadableDatabase() throws { try damaged("local-unreadable", from: 0, to: 1) }
    func testMiddleDamagedDatabase() throws { try damaged("local-middle-damaged", from: 0.3, to: 0.7) }

    /// The file is there and can't be read: its own screen, no old numbers
    /// (without an account the read caches live in memory), nothing deleted,
    /// the state kept.
    private func damaged(_ name: String, from: Double, to: Double) throws {
        flow = name
        try seed()
        stopAll()
        launch(scene: "backup-audit")
        let before = try audit()
        stopAll()
        let main = try database()
        try checkpoint(main) // else the -wal still holds what the damage hits
        let good = try Data(contentsOf: main)
        var bad = good
        let range = Int(Double(good.count) * from)..<Int(Double(good.count) * to)
        bad.replaceSubrange(range, with: Data(range.map { _ in UInt8.random(in: 0...255) }))
        try bad.write(to: main)

        launch()
        try held("be opened right now")
        try need(!button("Start new").exists && !button("Restore from a backup file").exists, "the can't-open screen offers more than Try again")
        shot("held")
        let again = button("Try again")
        try need(again.exists, "no Try again")
        again.tap()
        Thread.sleep(forTimeInterval: 5)
        try held("be opened right now")
        try need(state() == "has-data", "the state is \(state() ?? "none")")
        stopAll()

        for suffix in ["-wal", "-shm"] { try? FileManager.default.removeItem(atPath: main.path + suffix) }
        try good.write(to: main)
        launch(scene: "backup-audit")
        try need(try audit() as NSDictionary == before as NSDictionary, "the records changed behind the can't-open screen")
    }

    /// WebKit's database process dies during saves, the app runs on: one
    /// reload, every record there, no loss screen, no second reload, and the
    /// entry whose save failed is there exactly once after the person's retry.
    /// The app says once that it had to reload (bd med-4kmt.18).
    func testDatabaseProcessKilledDuringSaves() throws {
        flow = "local-db-process"
        try seed()
        stopAll()
        var unconfirmed = 0
        for round in 1...5 {
            launch(scene: "state-kill-\(round)")
            try probe("round \(round) saves nothing") { ($0["saved"] as? Int ?? 0) >= 5 }
            Thread.sleep(forTimeInterval: .random(in: 0...0.5))
            let killed = sigkill(Self.processes().filter { $0.kind == "networking" })
            try need(killed.contains { $0.hasSuffix("SIGKILL") }, "no database process was killed: \(killed)")
            let ends: Set = ["checked", "held", "error"]
            try probe("round \(round): no reload") { ends.contains($0["phase"] as? String ?? "") }
            Thread.sleep(forTimeInterval: 15) // time for a second reload
            let seen = try probe("round \(round): the page went away") { ends.contains($0["phase"] as? String ?? "") }
            attach(seen, "round-\(round)")
            shot("round-\(round)")
            try need(seen["phase"] as? String == "checked" && seen["held"] as? Bool == false, "round \(round): \(QA.json(seen))")
            try need(seen["loads"] as? Int == 2, "round \(round): not one reload: \(QA.json(seen))")
            try need((seen["before"] as? Int ?? 0) > 0 && seen["missing"] as? Int == 0, "round \(round): records missing: \(QA.json(seen))")
            try need((seen["notOnce"] as? [Any])?.isEmpty == true, "round \(round): a save is not there exactly once: \(QA.json(seen))")
            try need(seen["notes"] as? Int == 1, "round \(round): the reload message is not there once: \(QA.json(seen))")
            try need(state() == "has-data", "round \(round): the state is \(state() ?? "none")")
            if seen["unconfirmed"] != nil { unconfirmed += 1 }
            stopAll()
        }
        try need(unconfirmed > 0, "no kill hit a save: the rounds prove nothing about a failed one")
    }

    /// The other side of that reload: a minute behind the home screen, where
    /// iOS suspends the app and its WebKit processes, must not cause one.
    func testHomeAndReturnDoesNotReload() throws {
        flow = "local-home-return"
        try seed()
        stopAll()
        launch(scene: "state-idle")
        let before = try probe("the store was not read") { $0["phase"] as? String == "read" }
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 60)
        app.activate()
        let after = try probe("the store does not answer after the return") { ($0["reads"] as? Int ?? 0) >= (before["reads"] as? Int ?? 0) + 5 }
        attach(after, "after")
        shot("after")
        try need(after["loads"] as? Int == 1 && after["held"] as? Bool == false, "the page reloaded: \(QA.json(after))")
        try need((before["records"] as? Int ?? 0) > 0 && (after["records"] as? Int ?? 0) >= (before["records"] as? Int ?? 0), "records: \(QA.json(before)), then \(QA.json(after))")
    }

    /// Set, answered, app killed at once: the next start reads the value.
    /// Anything but the three values is refused and the old one stays.
    func testStateSurvivesKill() throws {
        flow = "local-state-kill"
        var old = "none"
        for value in ["lost", "none", "has-data"] {
            launch(scene: "state-set-\(value)")
            let page = try probe("\(value): no answer") { ["answered", "error"].contains($0["phase"] as? String ?? "") }
            sigkill(Self.processes().filter { $0.kind == "app" })
            attach(page, value)
            try need(page["start"] as? String == old, "before \(value): \(QA.json(page))")
            let refused = page["refused"] as? [String] ?? []
            try need(refused.count == 8 && refused.allSatisfy { $0 == "error: invalid state" }, "not refused: \(refused)")
            try need(page["kept"] as? String == old && page["answer"] as? String == value, "\(value): \(QA.json(page))")
            try need((state() ?? "none") == value, "\(value) answered, \(state() ?? "none") on the disk")
            stopAll()
            old = value
        }
    }

    /// A reminder set before the loss still rings with the loss screen up.
    func testReminderRingsBehindTheLossScreen() throws {
        flow = "local-lost-reminder"
        try seed()
        stopAll()
        launch(scene: "state-remind")
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"]
        if allow.waitForExistence(timeout: 60) { allow.tap() }
        let set = try probe("no reminder scheduled") { ["scheduled", "error"].contains($0["phase"] as? String ?? "") }
        try need(set["permission"] as? String == "granted" && set["count"] as? Int == 1, "not scheduled: \(QA.json(set))")
        let fireAt = Date(timeIntervalSince1970: set["fireAt"] as? Double ?? 0)
        stopAll()
        try loseDatabase()
        launch(scene: "state-reminded")
        try held("are gone")
        let before = try probe("the reminder was not read") { $0["phase"] as? String == "read" }
        try need(Date() < fireAt, "the loss screen came after the reminder's time")
        try need(before["pending"] as? Bool == true, "the reminder is gone: \(QA.json(before))")
        shot("pending")
        try probe("the reminder did not ring", timeout: 240) { $0["delivered"] as? Bool == true }
        try held("are gone")
        shot("rang")
    }

    // MARK: Steps

    private func launch(scene: String? = nil, extra: [String] = []) {
        app.launchArguments = ["-wgLocalMode", "1", "-wgLocalLockOn", "0", "-wgLocalLock", "0"] + (scene.map { ["-wgQAScene", $0] } ?? []) + extra
        app.launch()
    }

    /// The golden fake vault in an empty store, and the shell told about it.
    private func seed() throws {
        launch(scene: "settings-backup")
        try need(QA.readyNode(app).waitForExistence(timeout: 120), "the fake vault was not imported")
        try waitState("has-data")
    }

    private func held(_ title: String) throws {
        try need(webText(title).waitForExistence(timeout: 60), "no screen \"\(title)\"")
        try need(!app.webViews.buttons["Train"].exists && !webText("Lisinopril").exists, "the app shows behind the screen")
    }

    private func audit() throws -> [String: Any] {
        try need(QA.readyNode(app).waitForExistence(timeout: 120), "backup audit not ready")
        let report = QA.report(app)
        try need(report?["ok"] as? Bool == true, "backup audit failed: \(QA.json(report))")
        return try XCTUnwrap(report?["vaultAudit"] as? [String: Any], "no vault audit")
    }

    /// Settings → Save a backup, plain, through the Files picker (as
    /// FlowQABackupTests.testBackupExportRestoreChain); the saved file.
    private func saveBackup() throws -> URL {
        let downloads = try container().appendingPathComponent("tmp/wg-downloads")
        let plain = button("Export without encryption"), confirm = button("Confirm"), save = button("Save to device")
        try need(QA.tapUntil(button("Save a backup"), shows: plain), "the passphrase sheet never showed")
        QA.dismissKeyboardTip(app)
        QA.hideKeyboard(app) // its Done bar can lie over the export button
        try tapUntilGone(plain)
        try need(confirm.waitForExistence(timeout: 60), "the plain-export confirm never showed")
        try tapUntilGone(confirm)
        try need(save.waitForExistence(timeout: 60), "Backup ready never showed")
        try tapUntilGone(save)
        let nativeSave = app.buttons["Save"].firstMatch
        try need(nativeSave.waitForExistence(timeout: 60), "no native Files Save")
        let name = try XCTUnwrap(files(downloads).first { $0.lastPathComponent.hasSuffix(".json.gz") }?.lastPathComponent, "no offered backup")
        nativeSave.tap()
        try need(waitUntil(60) { files(downloads).isEmpty }, "the export picker did not complete")
        let device = try container().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try XCTUnwrap(files(device).first { $0.lastPathComponent == name }, "Save left no file")
    }

    /// On the CI Simulator a tap now and then never reaches the page; a landed one closes the sheet.
    private func tapUntilGone(_ button: XCUIElement) throws {
        for _ in 0..<3 where button.exists {
            button.tap()
            if waitUntil(5, { !button.exists }) { return }
        }
        try need(!button.exists, "three taps did not close the sheet")
    }

    private func button(_ label: String) -> XCUIElement {
        app.webViews.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func webText(_ text: String) -> XCUIElement {
        app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// The probe's state once `ok` holds.
    @discardableResult
    private func probe(_ why: String, timeout: TimeInterval = 90, _ ok: ([String: Any]) -> Bool) throws -> [String: Any] {
        let node = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"probe\"")).firstMatch
        let end = Date().addingTimeInterval(timeout)
        var last: [String: Any]?
        repeat {
            if node.exists {
                let raw = node.label // WebKit appends the role
                if let brace = raw.lastIndex(of: "}"),
                   let page = (try? JSONSerialization.jsonObject(with: Data(raw[...brace].utf8))) as? [String: Any] {
                    last = page
                    if ok(page) { return page }
                }
            }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date() < end
        try need(false, "\(why): \(QA.json(last))")
        return [:]
    }

    private struct Failed: Error, CustomStringConvertible { let description: String }

    private func need(_ ok: @autoclosure () throws -> Bool, _ why: @autoclosure () -> String) throws {
        if try ok() { return }
        shot("failed")
        throw Failed(description: why())
    }

    private func waitUntil(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if condition() { return true }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return condition()
    }

    private func shot(_ step: String) {
        let attachment = XCTAttachment(screenshot: QA.stableScreenshot().0)
        attachment.name = "\(flow)-\(step).png"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func attach(_ page: [String: Any], _ step: String) {
        let attachment = XCTAttachment(data: Data(QA.json(page).utf8), uniformTypeIdentifier: "public.json")
        attachment.name = "\(flow)-\(step).json"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    // MARK: Files

    private func container() throws -> URL { try XCTUnwrap(QA.appContainer(), "no app container") }

    private var stateFile: URL {
        (QA.appContainer() ?? URL(fileURLWithPath: "/nowhere")).appendingPathComponent("Library/Application Support/local-state")
    }

    /// LocalState.swift's file; nil = none.
    private func state() -> String? { try? String(contentsOf: stateFile, encoding: .utf8) }

    private func waitState(_ want: String?) throws {
        try need(waitUntil(60) { state() == want }, "the state is \(state() ?? "none"), not \(want ?? "none")")
    }

    private func excluded(_ url: URL) -> Bool? {
        (try? URL(fileURLWithPath: url.path).resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup
    }

    private func files(_ dir: URL) -> [URL] {
        let all = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: [.isRegularFileKey])?.allObjects as? [URL] ?? []
        return all.filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
    }

    /// The records database (localdb.js "medtracker-cloud"), found by its name:
    /// WebKit keeps it in the file as UTF-16. Without an account it is normally
    /// the only one (web/static/js/db.js). The app must be stopped.
    private func database() throws -> URL {
        let name = Data("medtracker-cloud".utf16.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] })
        let all = files(try container().appendingPathComponent("Library/WebKit")).filter { $0.lastPathComponent == "IndexedDB.sqlite3" }
        let mine = all.filter { url in
            ["", "-wal"].contains { suffix in (try? Data(contentsOf: URL(fileURLWithPath: url.path + suffix)))?.range(of: name) != nil }
        }
        try need(mine.count == 1, "records databases: \(mine.count) of \(all.count)")
        return mine[0]
    }

    private func loseDatabase() throws {
        let main = try database()
        for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: main.path + suffix) }
        try need(!FileManager.default.fileExists(atPath: main.path), "the database is still there")
    }

    private func checkpoint(_ main: URL) throws {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        try need(sqlite3_open_v2(main.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK
                 && sqlite3_wal_checkpoint_v2(db, nil, SQLITE_CHECKPOINT_TRUNCATE, nil, nil) == SQLITE_OK, "checkpoint failed")
    }

    // MARK: Processes

    private struct Process { let pid: pid_t, kind: String }

    /// The app and the Simulator's WebKit processes on this Mac. libproc is
    /// not in the iOS SDK's headers, so its two calls are looked up by name.
    nonisolated private static func processes() -> [Process] {
        typealias List = @convention(c) (UnsafeMutableRawPointer?, Int32) -> Int32
        typealias Path = @convention(c) (Int32, UnsafeMutableRawPointer?, UInt32) -> Int32
        let any = UnsafeMutableRawPointer(bitPattern: -2) // RTLD_DEFAULT
        guard let l = dlsym(any, "proc_listallpids"), let p = dlsym(any, "proc_pidpath") else { return [] }
        let list = unsafeBitCast(l, to: List.self), path = unsafeBitCast(p, to: Path.self)
        var pids = [Int32](repeating: 0, count: 8192)
        let n = pids.withUnsafeMutableBytes { list($0.baseAddress, Int32($0.count)) }
        var found: [Process] = []
        for pid in pids.prefix(max(0, Int(n))) where pid > 0 {
            var buffer = [CChar](repeating: 0, count: 4096)
            guard buffer.withUnsafeMutableBytes({ path(pid, $0.baseAddress, UInt32($0.count)) }) > 0 else { continue }
            let name = String(cString: buffer)
            if name.hasSuffix("/MedTracker.app/MedTracker") {
                found.append(Process(pid: pid, kind: "app"))
            } else if name.contains("RuntimeRoot"), name.contains("WebKit"), (name as NSString).lastPathComponent.contains("Networking") {
                found.append(Process(pid: pid, kind: "networking")) // it holds IndexedDB
            }
        }
        return found
    }

    @discardableResult
    private func sigkill(_ targets: [Process]) -> [String] {
        targets.map { "\($0.kind) \($0.pid) \(kill($0.pid, SIGKILL) == 0 ? "SIGKILL" : "errno \(errno)")" }
    }

    /// The app and the database process killed and gone, so its files can be touched.
    private func stopAll() {
        for _ in 0..<60 {
            let left = Self.processes()
            if left.isEmpty { return }
            sigkill(left)
            Thread.sleep(forTimeInterval: 0.5)
        }
        XCTFail("still running: \(Self.processes().map(\.kind))")
    }
}
