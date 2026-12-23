import SQLite3
import XCTest

/// EVIDENCE BRANCH ONLY (bd med-4kmt.4), never merged: can the web view lose
/// the local-mode database, and what does the app show then? Fake data only.
/// The page half is ios/qa/idb-probe.js. Every step is one JSON line of
/// $WG_IDB_DIR/idb.jsonl; screenshots land next to it.
///
/// Every stop is a real SIGKILL sent with kill(2) from the test runner (the
/// Simulator's processes are processes of this Mac), never
/// XCUIApplication.terminate(), except where a line says so.
@MainActor
final class FlowQAIDBLossTests: XCTestCase {
    /// Rounds per way of stopping in the counted run, fixed before it starts.
    private static let countedRounds = 40

    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    nonisolated private static let dir = URL(fileURLWithPath: ProcessInfo.processInfo.environment["WG_IDB_DIR"] ?? "/tmp/wg-idb")
    private var saved: URL { URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("idb-snapshot") }

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = true
        try? FileManager.default.createDirectory(at: Self.dir, withIntermediateDirectories: true)
    }

    /// The app is killed on purpose: XCTest's own "crashed" reports are logged, not failures.
    nonisolated override func record(_ issue: XCTIssue) {
        let text = issue.compactDescription
        Self.log("xctest-issue", ["text": text])
        if text.localizedCaseInsensitiveContains("crash") || text.localizedCaseInsensitiveContains("not running") { return }
        super.record(issue)
    }

    // MARK: 1. Positive control

    func testControl() throws {
        try seed()
        write(round: 1, atLeast: 150)
        stopAll("SIGKILL app + WebKit during saves")
        try snapshot()
        let main = try XCTUnwrap(database(), "no medtracker-cloud database under the app's container")
        let wal = URL(fileURLWithPath: main.path + "-wal"), shm = URL(fileURLWithPath: main.path + "-shm")
        let fm = FileManager.default
        Self.log("pragma", sqliteFacts(main))

        let healthy = control("healthy", main) {}
        let full = total(healthy.last ?? nil)
        XCTAssertGreaterThanOrEqual(full, 150, "the undamaged copy does not show its records")

        control("main-overwritten", main) { self.overwrite(main, from: 0, to: 1) }
        control("main-header-zeroed", main) { self.overwrite(main, bytes: 0..<100, zero: true) }
        control("main-middle-overwritten", main) { self.overwrite(main, from: 0.3, to: 0.7) }
        control("main-emptied-wal-kept", main) { try? Data().write(to: main) }
        control("main-emptied-wal-removed", main) { try? Data().write(to: main); try? fm.removeItem(at: wal); try? fm.removeItem(at: shm) }
        control("main-removed-wal-kept", main) { try? fm.removeItem(at: main) }
        let gone = control("all-three-removed", main) { for f in [main, wal, shm] { try? fm.removeItem(at: f) } }
        control("wal-overwritten", main) { self.overwrite(wal, from: 0, to: 1) }
        control("wal-second-half-overwritten", main) { self.overwrite(wal, from: 0.5, to: 1) }
        control("wal-removed", main) { try? fm.removeItem(at: wal); try? fm.removeItem(at: shm) }
        control("website-data-removed", main) {
            if let c = QA.appContainer() { try? fm.removeItem(at: c.appendingPathComponent("Library/WebKit")) }
        }
        XCTAssertEqual(gone.count, 2)
        for report in gone { XCTAssertLessThan(total(report), full, "the test does not see a removed database") }
    }

    /// Damage, then two relaunches that write nothing; the page's reports.
    @discardableResult
    private func control(_ name: String, _ main: URL, _ damage: () -> Void) -> [[String: Any]?] {
        restore()
        Self.log("control-before", ["case": name, "disk": audit(main)])
        damage()
        Self.log("control-damaged", ["case": name, "files": files(main)])
        var reports: [[String: Any]?] = []
        for start in 1...2 {
            let report = check(round: 1)
            shot("control-\(name)-start\(start)")
            stopAll("SIGKILL app + WebKit")
            reports.append(report)
            Self.log("control-after", ["case": name, "start": start, "page": report ?? "no report", "files": files(main), "disk": audit(main)])
        }
        return reports
    }

    // MARK: 2. Counted rounds

    private enum Stop: String, CaseIterable {
        case duringSave = "app killed during saves"
        case afterSave = "app killed right after a save shown as done"
        case idle = "app killed while idle"
        case network = "WebKit networking process killed during saves"
        case everything = "app and all WebKit processes killed together during saves"
    }

    func testTrialRounds() throws { try rounds(2) }
    func testCountedRounds() throws { try rounds(Self.countedRounds) }

    private func rounds(_ n: Int) throws {
        for stop in Stop.allCases { try rounds(stop, n) }
    }

    private func rounds(_ stop: Stop, _ n: Int) throws {
        var expected = 0, losses = 0, damaged = 0, unread = 0, records = 0
        for r in 1...n {
            // A fresh store every ten rounds: a write round saves a thousand readings.
            if r % 10 == 1 { try seed(); expected = 0 }
            let began = Date()
            var line: [String: Any] = ["stop": stop.rawValue, "round": r, "expected": expected]
            let ends = stop == .afterSave || stop == .idle
            launch("idb-\(ends ? "save" : "write")-\(r)")
            // The page reads the whole store before its first save: the second
            // start after the round before.
            let first = wait(60) { ends ? $0["phase"] as? String == "saved" : ($0["saved"] as? Int ?? 0) >= 1 }
            let before = total(first)
            line["secondStart"] = before
            if first == nil { unread += 1 } else if before != expected { losses += 1; line["LOSS"] = "second start" }

            var seen = first
            switch stop {
            case .duringSave, .network, .everything:
                Thread.sleep(forTimeInterval: .random(in: 0.2...1.5))
                seen = QA.report(app) ?? first
                Thread.sleep(forTimeInterval: .random(in: 0...0.1))
            case .afterSave: break
            case .idle:
                if r % 2 == 0 { XCUIDevice.shared.press(.home) }
                line["home"] = r % 2 == 0
                Thread.sleep(forTimeInterval: 5)
            }
            line["killedAfterLastShownSaveMs"] = Int(Date().timeIntervalSince1970 * 1000) - (seen?["savedAt"] as? Int ?? 0)
            switch stop {
            case .everything:
                line["killed"] = sigkill(Self.processes())
            case .network:
                line["killed"] = sigkill(Self.processes().filter { $0.kind == "networking" })
                Thread.sleep(forTimeInterval: 3)
                line["pageAfterKill"] = QA.report(app) ?? "no report"
                line["appAlive"] = Self.processes().contains { $0.kind == "app" }
                seen = QA.report(app) ?? seen
                line["killedLater"] = sigkill(Self.processes().filter { $0.kind == "app" })
            default:
                line["killed"] = sigkill(Self.processes().filter { $0.kind == "app" })
            }
            let shown = seen?["saved"] as? Int ?? 0
            line["shownSaved"] = shown
            if shown > 0 { line["averageSaveMs"] = (seen?["saveMs"] as? Double ?? 0) / Double(shown) }
            // The networking process outlives the app for a moment: say how long, then make sure.
            line["webkitGoneAfterS"] = settle()
            if let main = database() {
                let disk = audit(main)
                line["disk"] = disk
                if disk["integrity"] as? String != "ok" { damaged += 1; line["DAMAGED"] = true }
            } else { damaged += 1; line["DAMAGED"] = "no database file" }

            let after = check(round: r)
            stopAll("SIGKILL app + WebKit")
            let mine = after?["seen"] as? [String: Any]
            let count = mine?["count"] as? Int ?? -1, max = mine?["max"] as? Int ?? -1
            line["firstStart"] = mine ?? after ?? "no report"
            if after == nil {
                unread += 1
            } else if total(after) != expected + count || count != max || max < shown || !(mine?["holes"] as? [Int] ?? [-1]).isEmpty {
                losses += 1
                line["LOSS"] = "first start"
                shot("loss-\(stop)-\(r)")
            }
            if after != nil { expected = total(after) }
            if r % 10 == 0 || r == n { // no next round to be this one's second start
                let last = check(round: r)
                shot("rounds-\(stop)-\(r)")
                stopAll("SIGKILL app + WebKit")
                line["lastStart"] = total(last)
                if last == nil { unread += 1 } else if total(last) != expected { losses += 1; line["LOSS"] = "last start" }
                records += expected
            }
            line["seconds"] = Int(Date().timeIntervalSince(began))
            Self.log("round", line)
        }
        Self.log("rounds-end", ["stop": stop.rawValue, "rounds": n, "records": records, "losses": losses, "damagedFiles": damaged, "noReport": unread])
        XCTAssertEqual(losses, 0, "\(stop.rawValue): records lost")
        XCTAssertEqual(damaged, 0, "\(stop.rawValue): integrity_check")
        XCTAssertEqual(unread, 0, "\(stop.rawValue): rounds without a report prove nothing")
    }

    // MARK: 3. The 7-day / 30-day rule (Intelligent Tracking Prevention)

    /// WebKit keeps the last touch per site and the days the app was used in
    /// observations.db. Real days cannot pass here, so the stopped app's file
    /// is edited: `touched` days since the last touch, 31 earlier days of use.
    func testTracking() throws {
        try seed()
        launch("idb-save-1")
        XCTAssertNotNil(wait(60) { $0["phase"] as? String == "saved" })
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap() // the header: a touch, no action
        Thread.sleep(forTimeInterval: 15)
        shot("tracking-touched")
        app.terminate() // gently: the statistics must reach the disk
        settle()
        guard let db = observations() else {
            Self.log("tracking", ["observations.db": "not found", "webkit": listing()])
            return
        }
        Self.log("tracking", ["file": relative(db), "domains": query(db, "SELECT * FROM ObservedDomains"), "days": query(db, "SELECT * FROM OperatingDates")])
        try snapshot()
        let now = Date().timeIntervalSince1970
        for (name, touched, had) in [("touched-2-hours-ago", 2.0 / 24, 1), ("touched-40-days-ago", 40.0, 1), ("never-touched", 0, 0)] {
            restore()
            var sql = "UPDATE ObservedDomains SET grandfathered = 0, hadUserInteraction = \(had), mostRecentUserInteractionTime = \(had == 1 ? now - touched * 86400 : 0);"
            for day in 1...31 {
                let c = Calendar(identifier: .gregorian).dateComponents(in: TimeZone(identifier: "UTC")!, from: Date(timeIntervalSince1970: now - Double(day) * 86400))
                sql += "INSERT OR IGNORE INTO OperatingDates (year, month, monthDay) VALUES (\(c.year!), \(c.month! - 1), \(c.day!));" // WebKit's months start at 0
            }
            let edited = execute(db, sql)
            Self.log("tracking-edited", ["case": name, "sqlite": edited, "domains": query(db, "SELECT * FROM ObservedDomains"), "days": query(db, "SELECT count(*), min(year * 10000 + month * 100 + monthDay) FROM OperatingDates")])
            for start in 1...2 {
                let page = check(round: 1)
                // The second start is touched, as a person coming back does: a touch makes WebKit go over its list.
                if start == 2 { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap() }
                Thread.sleep(forTimeInterval: 60)
                shot("tracking-\(name)-start\(start)")
                let later = QA.report(app)
                stopAll("SIGKILL app + WebKit")
                Self.log("tracking-after", ["case": name, "start": start, "page": page ?? "no report", "pageAfter60s": later ?? "no report",
                                            "disk": database().map { audit($0) } ?? "no database file",
                                            "domains": query(db, "SELECT * FROM ObservedDomains")])
            }
        }
    }

    // MARK: 4. An app update

    func testZBeforeUpdate() throws {
        try seed()
        write(round: 1, atLeast: 50)
        stopAll("SIGKILL app + WebKit during saves")
        let report = check(round: 1)
        stopAll("SIGKILL app + WebKit")
        Self.log("update-before", ["page": report ?? "no report", "container": QA.appContainer()?.lastPathComponent ?? "", "backupFlag": backupFlags()])
        try "\(total(report))".write(to: Self.dir.appendingPathComponent("before-update.txt"), atomically: true, encoding: .utf8)
    }

    func testZZAfterUpdate() throws {
        let before = try XCTUnwrap(Int(String(contentsOf: Self.dir.appendingPathComponent("before-update.txt"), encoding: .utf8)))
        for start in 1...2 {
            let report = check(round: 1)
            shot("update-after-start\(start)")
            stopAll("SIGKILL app + WebKit")
            Self.log("update-after", ["start": start, "before": before, "page": report ?? "no report", "container": QA.appContainer()?.lastPathComponent ?? ""])
            XCTAssertEqual(total(report), before)
        }
    }

    // MARK: Launches

    private func launch(_ scene: String) {
        app.launchArguments = ["-wgLocalMode", "YES", "-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO", "-wgQAScene", scene]
        app.launch()
    }

    /// An empty app, then the golden fake vault through the QA driver.
    private func seed() throws {
        QA.reset()
        launch("today")
        XCTAssertTrue(QA.readyNode(app).waitForExistence(timeout: 120), "the fake vault was not imported")
        Thread.sleep(forTimeInterval: 2)
        stopAll("SIGKILL app + WebKit")
    }

    private func write(round: Int, atLeast: Int) {
        launch("idb-write-\(round)")
        XCTAssertNotNil(wait(120) { ($0["saved"] as? Int ?? 0) >= atLeast }, "the page did not save \(atLeast) readings: \(QA.json(QA.report(app)))")
    }

    /// A start that writes nothing; the page's report, nil when it never came.
    private func check(round: Int) -> [String: Any]? {
        launch("idb-check-\(round)")
        return wait(75) { $0["phase"] as? String == "checked" } ?? QA.report(app)
    }

    private func wait(_ seconds: TimeInterval, _ ok: ([String: Any]) -> Bool) -> [String: Any]? {
        let end = Date().addingTimeInterval(seconds)
        repeat {
            if let r = QA.report(app), ok(r) { return r }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date() < end
        return nil
    }

    private func total(_ report: [String: Any]?) -> Int { (report?["seen"] as? [String: Any])?["total"] as? Int ?? -1 }

    private func shot(_ name: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: Self.dir.appendingPathComponent("idb-\(name).png"))
    }

    // MARK: Processes

    struct Process { let pid: pid_t, path: String, kind: String }

    /// The app and the Simulator's WebKit processes on this Mac. libproc is
    /// not in the iOS SDK's headers, so its two calls are looked up by name.
    nonisolated static func processes() -> [Process] {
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
                found.append(Process(pid: pid, path: name, kind: "app"))
            } else if name.contains("RuntimeRoot"), name.contains("WebKit") {
                let last = (name as NSString).lastPathComponent
                let kind = last.contains("Networking") ? "networking" : last.contains("WebContent") ? "webcontent" : last.contains("GPU") ? "gpu" : ""
                if !kind.isEmpty { found.append(Process(pid: pid, path: name, kind: kind)) }
            }
        }
        return found
    }

    @discardableResult
    private func sigkill(_ targets: [Process]) -> [String] {
        targets.map { "\($0.kind) \($0.pid) \(kill($0.pid, SIGKILL) == 0 ? "SIGKILL" : "errno \(errno)")" }
    }

    private func stopAll(_ why: String) {
        let killed = sigkill(Self.processes())
        if !killed.contains(where: { $0.hasPrefix("app") && $0.hasSuffix("SIGKILL") }) { Self.log("stop", ["why": why, "NOT KILLED": killed]) }
        settle()
    }

    /// Waits until no app or WebKit process is left (after 10 s it kills the rest); seconds waited.
    @discardableResult
    private func settle() -> Double {
        let from = Date()
        var forced = false
        while Date().timeIntervalSince(from) < 30 {
            let left = Self.processes().filter { $0.kind == "app" || $0.kind == "networking" }
            if left.isEmpty { break }
            if !forced, Date().timeIntervalSince(from) > 10 {
                forced = true
                Self.log("settle-forced", ["left": sigkill(left), "paths": left.map(\.path)])
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return (Date().timeIntervalSince(from) * 100).rounded() / 100
    }

    // MARK: Files

    private var webkit: URL? { QA.appContainer()?.appendingPathComponent("Library/WebKit") }

    private func relative(_ url: URL) -> String {
        url.path.components(separatedBy: "/Library/WebKit/").last ?? url.lastPathComponent
    }

    private func all(named name: String) -> [URL] {
        guard let webkit, let walk = FileManager.default.enumerator(at: webkit, includingPropertiesForKeys: nil) else { return [] }
        return walk.compactMap { $0 as? URL }.filter { $0.lastPathComponent == name }
    }

    private func listing() -> [String] {
        guard let webkit, let walk = FileManager.default.enumerator(at: webkit, includingPropertiesForKeys: nil) else { return [] }
        return walk.compactMap { ($0 as? URL).map(relative) }
    }

    private func observations() -> URL? { all(named: "observations.db").first }

    /// The app's records database (localdb.js "medtracker-cloud") among the origin's.
    private func database() -> URL? {
        // WebKit stores the name as a blob of UTF-16 code units.
        let name = "medtracker-cloud".utf16.map { String(format: "%02X%02X", Int($0 & 0xFF), Int($0 >> 8)) }.joined()
        return all(named: "IndexedDB.sqlite3").first { url in
            onCopy(url) { query($0, "SELECT hex(value) FROM IDBDatabaseInfo WHERE key = 'DatabaseName'") }.first == name
        }
    }

    private func snapshot() throws {
        try? FileManager.default.removeItem(at: saved)
        try FileManager.default.copyItem(at: try XCTUnwrap(webkit), to: saved)
    }

    private func restore() {
        guard let webkit else { return XCTFail("no container") }
        try? FileManager.default.removeItem(at: webkit)
        do { try FileManager.default.copyItem(at: saved, to: webkit) } catch { XCTFail("restore: \(error)") }
    }

    private func files(_ main: URL) -> [String: Int] {
        var sizes: [String: Int] = [:]
        for suffix in ["", "-wal", "-shm"] {
            let a = try? FileManager.default.attributesOfItem(atPath: main.path + suffix)
            sizes["main" + suffix] = a?[.size] as? Int ?? -1 // -1 = no such file
        }
        return sizes
    }

    /// Random bytes (or zeros) over part of a file, in place.
    private func overwrite(_ url: URL, from: Double, to: Double) {
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int ?? 0
        overwrite(url, bytes: Int(Double(size) * from)..<Int(Double(size) * to), zero: false)
    }

    private func overwrite(_ url: URL, bytes: Range<Int>, zero: Bool) {
        guard let h = try? FileHandle(forWritingTo: url) else { return XCTFail("cannot damage \(url.lastPathComponent)") }
        defer { try? h.close() }
        try? h.seek(toOffset: UInt64(bytes.lowerBound))
        try? h.write(contentsOf: Data((0..<bytes.count).map { _ in zero ? 0 : UInt8.random(in: 0...255) }))
    }

    private func backupFlags() -> [String: Bool] {
        var flags: [String: Bool] = [:]
        guard let webkit, let walk = FileManager.default.enumerator(at: webkit, includingPropertiesForKeys: nil) else { return flags }
        for case let url as URL in walk {
            if (try? url.resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup == true { flags[relative(url)] = true }
        }
        return flags
    }

    // MARK: SQLite, on copies

    private func onCopy<T>(_ main: URL, _ body: (URL) -> T) -> T {
        let fm = FileManager.default
        let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("copy-\(UUID().uuidString)")
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let copy = dir.appendingPathComponent("db")
        for suffix in ["", "-wal"] {
            try? fm.copyItem(atPath: main.path + suffix, toPath: copy.path + suffix)
        }
        return body(copy)
    }

    private func audit(_ main: URL) -> [String: Any] {
        guard FileManager.default.fileExists(atPath: main.path) else { return ["files": files(main), "integrity": "no database file"] }
        return onCopy(main) { copy in
            ["files": files(main),
             "integrity": query(copy, "PRAGMA integrity_check").prefix(3).joined(separator: "; "),
             "rows": query(copy, "SELECT count(*) FROM Records").first ?? ""]
        }
    }

    private func sqliteFacts(_ main: URL) -> [String: Any] {
        onCopy(main) { copy in
            ["library": String(cString: sqlite3_libversion()), "journal": query(copy, "PRAGMA journal_mode"), "synchronous": query(copy, "PRAGMA synchronous"),
             "options": query(copy, "PRAGMA compile_options").filter { $0.contains("SYNC") || $0.contains("WAL") || $0.contains("FULLFSYNC") },
             "fullfsync": query(copy, "PRAGMA fullfsync"), "checkpoint_fullfsync": query(copy, "PRAGMA checkpoint_fullfsync")]
        }
    }

    /// Rows as "a|b|c"; an SQLite error is a row of its own.
    private func query(_ url: URL, _ sql: String) -> [String] {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK else { return ["error \(String(cString: sqlite3_errmsg(db)))"] }
        // The indexes are ordered by WebKit's own collation (IDBSerialization.cpp).
        sqlite3_create_collation_v2(db, "IDBKEY", SQLITE_UTF8, nil, { _, an, a, bn, b in
            compareIDBKeys(UnsafeRawBufferPointer(start: a, count: Int(an)), UnsafeRawBufferPointer(start: b, count: Int(bn)))
        }, nil)
        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { return ["error \(String(cString: sqlite3_errmsg(db)))"] }
        var rows: [String] = []
        while true {
            let code = sqlite3_step(statement)
            if code == SQLITE_DONE { return rows }
            guard code == SQLITE_ROW else { return rows + ["error \(String(cString: sqlite3_errmsg(db)))"] }
            rows.append((0..<sqlite3_column_count(statement)).map { i in sqlite3_column_text(statement, i).map { String(cString: $0) } ?? "NULL" }.joined(separator: "|"))
        }
    }

    private func execute(_ url: URL, _ sql: String) -> String {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK,
              sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { return String(cString: sqlite3_errmsg(db)) }
        return "ok, \(sqlite3_total_changes(db)) rows"
    }

    // MARK: Log

    nonisolated static func log(_ event: String, _ fields: [String: Any]) {
        var line = fields
        line["event"] = event
        line["at"] = ISO8601DateFormatter().string(from: Date())
        guard JSONSerialization.isValidJSONObject(line),
              var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys, .withoutEscapingSlashes]) else { return print("unloggable \(event)") }
        data.append(10)
        let file = dir.appendingPathComponent("idb.jsonl")
        if let h = try? FileHandle(forWritingTo: file) {
            h.seekToEndOfFile()
            h.write(data)
            try? h.close()
        } else {
            try? data.write(to: file)
        }
    }
}

/// WebKit's idbKeyCollate for its serialized keys: a version byte, then
/// [type][data], little endian; number < date < string < binary < array.
private func compareIDBKeys(_ a: UnsafeRawBufferPointer, _ b: UnsafeRawBufferPointer) -> Int32 {
    func little(_ p: UnsafeRawBufferPointer, _ at: inout Int, _ bytes: Int) -> UInt64 {
        var v: UInt64 = 0
        for i in 0..<bytes where at + i < p.count { v |= UInt64(p[at + i]) << UInt64(8 * i) }
        at += bytes
        return v
    }
    func order<T: Comparable>(_ x: T, _ y: T) -> Int32 { x == y ? 0 : (x < y ? -1 : 1) }
    func key(_ i: inout Int, _ j: inout Int) -> Int32 {
        let s = little(a, &i, 1), t = little(b, &j, 1)
        if s != t { return order(s, t) }
        switch s {
        case 0x20, 0x40:
            return order(Double(bitPattern: little(a, &i, 8)), Double(bitPattern: little(b, &j, 8)))
        case 0x60, 0x80:
            let head = s == 0x60 ? 4 : 8, unit = s == 0x60 ? 2 : 1
            let n = little(a, &i, head), m = little(b, &j, head)
            for _ in 0..<min(n, m) {
                let c = order(little(a, &i, unit), little(b, &j, unit))
                if c != 0 { return c }
            }
            return order(n, m)
        case 0xA0:
            let n = little(a, &i, 8), m = little(b, &j, 8)
            for _ in 0..<min(n, m) {
                let c = key(&i, &j)
                if c != 0 { return c }
            }
            return order(n, m)
        default:
            return 0
        }
    }
    var i = 1, j = 1
    return key(&i, &j)
}
