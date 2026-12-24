import XCTest

/// Throwaway probe (bd med-25pa), never merged: the records of a local-mode
/// person across an install of the 1.0 candidate over the current build.
/// ios.yml's `upgrade` part runs A in the old build, installs the new one over
/// it, runs B, then uninstalls and runs C as the control. No QA.reset() after
/// the seed. The page half (a read-only dump of every stored record, on plain
/// starts too) is in that step of ios.yml.
@MainActor
final class FlowQAUpgradeTests: XCTestCase {
    private lazy var app = XCUIApplication() // lazy: XCTestCase's init is not on the main actor
    private var flow = "upgrade"

    /// type, id, live|deleted, clientTs, hash of the whole record; a dose also has status, taken_at.
    private typealias Row = [String]
    private struct Dump { let rows: [Row], digest: String, build: String, held: Bool }
    private struct Diff { var missing: [String] = [], changed: [String] = [], added: [String] = [], derived = true
        var clean: Bool { missing.isEmpty && changed.isEmpty && derived }
        var json: [String: Any] { ["missing": missing, "changed": changed, "added": added, "addedAreDerived": derived] }
    }
    private struct Failed: Error, CustomStringConvertible { let description: String }

    nonisolated override func setUp() {
        super.setUp()
        continueAfterFailure = true
    }

    // MARK: Phases

    func testAOldBuildSeeds() throws {
        flow = "A"
        QA.reset()
        // As FlowQABackupTests.testErase: no account means local mode, kept for the plain starts below.
        app.launchArguments = ["-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO", "-wgQAScene", "settings-backup"]
        app.launch()
        try need(QA.readyNode(app).waitForExistence(timeout: 180), "the fake vault was not imported")
        try need(waitUntil(60) { state() == "has-data" }, "the state is \(state() ?? "none")")
        stop()
        plainStart()
        let first = try dump("first")
        stop()
        plainStart()
        let a = try dump("records")
        try need(a.build == env("OLD"), "phase A runs \(a.build)")
        // What a restart alone changes in the old build: the baseline for B.
        let own = diff(first, a)
        save(own.json, "old-restart-diff")
        try need(own.clean, "the old build's own restart changed records: \(QA.json(own.json))")
        try need(a.rows.filter { $0[0] == "intake" }.count >= 4 && a.rows.count > 50, "too little seeded: \(a.rows.count)")
        try showsDoses()
        stop()
        try Data("left by \(a.build)".utf8).write(to: container().appendingPathComponent("Library/upgrade-marker"))
    }

    func testBNewBuildKeepsRecords() throws {
        flow = "B"
        let a = try saved("A-records")
        // Before the first start: the old build's container, nothing seeded or wiped here.
        try need(marker() == "left by \(env("OLD"))", "not an install over: marker \(marker() ?? "none")")
        try need(state() == "has-data", "the state before the first start is \(state() ?? "none")")

        for start in ["1", "2"] {
            flow = "B\(start)"
            plainStart()
            let b = try dump("records")
            let d = diff(a, b)
            save(d.json, "diff-to-A")
            print("UPGRADE \(flow): \(b.rows.count) records, digest \(b.digest); A: \(a.rows.count), \(a.digest); \(QA.json(d.json))")
            check(b.build == env("NEW"), "\(flow) runs \(b.build)")
            check(!b.held, "\(flow): a loss or can't-open screen holds the app")
            check(d.clean, "\(flow): records differ from A: \(QA.json(d.json))")
            check(d.added.isEmpty == (a.digest == b.digest) || !d.clean, "\(flow): the digest and the row comparison disagree")
            check(!QA.w1Shows(app, timeout: 2), "\(flow): the first run shows")
            try showsDoses()
            check(state() == "has-data", "\(flow): the state is \(state() ?? "none")")
            if start == "1" { stop() }

            // The comparison can fail: one dose dropped, one dose's status changed.
            guard let i = b.rows.firstIndex(where: { $0[0] == "intake" && $0[5] == "TAKEN" }) else { return XCTFail("no taken dose") }
            var fewer = b.rows, other = b.rows
            fewer.remove(at: i)
            other[i][5] = "PENDING"
            let lost = diff(a, Dump(rows: fewer, digest: "", build: "", held: false)), edited = diff(a, Dump(rows: other, digest: "", build: "", held: false))
            save(["dropped": lost.json, "edited": edited.json], "self-check")
            check(!lost.clean && lost.missing.count == 1 && !edited.clean && edited.changed.count == 1, "the comparison missed a manipulated dump")
        }
        try extraDose()
        stop()
    }

    /// Control: the same start and comparison after an uninstall must find the loss.
    func testCControlFindsTheLoss() throws {
        flow = "C"
        let a = try saved("A-records")
        check(marker() == nil && state() == nil, "the uninstall kept the container")
        app.launchArguments = ["-wgAccountHost", "", "-wgLocalLockOn", "NO", "-wgLocalLock", "NO"]
        app.launch()
        let c = try dump("records")
        let d = diff(a, c)
        save(d.json, "diff-to-A")
        print("UPGRADE C: \(c.rows.count) records, digest \(c.digest); missing \(d.missing.count)")
        check(!d.clean && d.missing.contains { $0.hasPrefix("intake ") } && c.digest != a.digest, "the comparison did not find the loss")
        check(!webText("Lisinopril").exists, "the medicine shows after an uninstall")
        shot("control")
        stop()
    }

    // MARK: Steps

    /// As a person's own start: no scene, no local-mode argument.
    private func plainStart() {
        app.launchArguments = ["-wgLocalLock", "NO"]
        app.launch()
    }

    private func stop() {
        app.terminate()
        check(app.wait(for: .notRunning, timeout: 30), "the app did not exit")
        Thread.sleep(forTimeInterval: 2)
    }

    /// Today, then Meds → Timeline with the seed's two doses of yesterday, then My meds.
    private func showsDoses() throws {
        try need(QA.tabBarShows(app, timeout: 60), "no tab bar")
        shot("today")
        let timeline = QA.control(app, "Timeline"), mine = QA.control(app, "My meds")
        try need(QA.tapUntil(meds, shows: timeline), "no Meds tab")
        timeline.tap()
        for dose in ["15:32", "07:00"] {
            check(row(dose, "Taken").waitForExistence(timeout: 20), "the \(dose) dose is not shown as taken")
        }
        shot("timeline")
        mine.tap()
        check(webText("Lisinopril").waitForExistence(timeout: 20), "the medicine is not listed")
        shot("my-meds")
    }

    /// A dose logged by hand, then "Not taken": in the timeline, not due (the candidate's one change).
    private func extraDose() throws {
        flow = "extra"
        let before = try dump("before")
        let due = meds.label
        QA.control(app, "My meds").tap()
        let more = QA.control(app, "More actions for Lisinopril"), action = QA.control(app, "Log"), save = QA.control(app, "Update")
        let item = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Log a dose")).firstMatch
        try need(QA.tapUntil(more, shows: item), "no More menu")
        try need(QA.tapUntil(item, shows: action), "no Log sheet")
        shot("log-sheet")
        action.tap()
        try need(waitUntil(20) { !action.exists }, "the Log sheet stayed")
        let logged = try dump("logged")
        let manual = logged.rows.filter { r in r[0] == "intake" && !before.rows.contains { $0[1] == r[1] } }
        try need(manual.count == 1 && manual[0][1].hasPrefix("intake-manual-") && manual[0][5] == "TAKEN", "not one new taken dose: \(manual)")
        // The page shows its zone's time; the Simulator is in the Mac's (UTC on the runner).
        let taken = manual[0][6]
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let at = try XCTUnwrap(iso.date(from: taken) ?? ISO8601DateFormatter().date(from: taken), "taken_at \(taken)")
        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_US_POSIX")
        clock.dateFormat = "HH:mm"
        let time = clock.string(from: at)
        QA.control(app, "Timeline").tap()
        try need(row(time, "Taken").waitForExistence(timeout: 20), "the logged \(time) dose is not in the timeline")
        shot("logged")
        Thread.sleep(forTimeInterval: 2) // meds.js ignores taps for 1.5 s after a dose write
        let not = QA.control(app, "Not taken")
        try need(QA.tapUntil(row(time, "Taken"), shows: not), "no edit sheet")
        not.tap()
        shot("edit-sheet")
        save.tap()
        try need(waitUntil(20) { !save.exists }, "the edit sheet stayed")
        let undone = try dump("undone")
        let now = undone.rows.first { $0[1] == manual[0][1] }
        check(now?[5] == "UNTAKEN", "stored as \(now ?? [])")
        shot("undone")
        check(row(time, "Skipped").exists, "the \(time) dose is not shown as skipped")
        check(!row(time, "Due").exists && !row(time, "Take").exists, "the \(time) dose is shown as due")
        check(meds.label == due, "the badge went from \(due) to \(meds.label)")
        let today = QA.control(app, "Today")
        today.tap()
        Thread.sleep(forTimeInterval: 3)
        shot("undone-today")
    }

    private var meds: XCUIElement { app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Meds'")).firstMatch }

    /// A timeline row: a role=button whose label is its text.
    private func row(_ time: String, _ state: String) -> XCUIElement {
        let words = ["Lisinopril", state]
        return app.webViews.buttons.matching(NSCompoundPredicate(andPredicateWithSubpredicates:
            [NSPredicate(format: "label BEGINSWITH %@", time)] + words.map { NSPredicate(format: "label CONTAINS %@", $0) })).firstMatch
    }

    private func webText(_ text: String) -> XCUIElement {
        app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    // MARK: Records

    /// Every stored record, once two reads 8 s apart agree; saved with counts per type.
    private func dump(_ step: String) throws -> Dump {
        let end = Date().addingTimeInterval(180)
        var last: Dump?
        repeat {
            if let now = read() {
                if let last, last.digest == now.digest {
                    var counts: [String: Int] = [:]
                    for r in now.rows { counts["\(r[0]) \(r[2])", default: 0] += 1 }
                    save(["build": now.build, "digest": now.digest, "held": now.held, "total": now.rows.count, "counts": counts, "rows": now.rows,
                          "container": QA.appContainer()?.path ?? "none", "marker": marker() ?? "none", "state": state() ?? "none"], step)
                    print("UPGRADE \(flow)-\(step): \(now.build) \(now.rows.count) records, digest \(now.digest)")
                    return now
                }
                last = now
                Thread.sleep(forTimeInterval: 8)
            } else {
                Thread.sleep(forTimeInterval: 1)
            }
        } while Date() < end
        try need(false, "\(flow)-\(step): no steady dump of the records")
        throw Failed(description: "unreachable")
    }

    /// The probe's nodes, all of one digest; nil while the app starts or writes.
    private func read() -> Dump? {
        let nodes = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "{\"upg\""))
        var pages: [Int: [String: Any]] = [:]
        for node in nodes.allElementsBoundByIndex where node.exists {
            let raw = node.label // WebKit appends the role
            guard let brace = raw.lastIndex(of: "}"),
                  let page = (try? JSONSerialization.jsonObject(with: Data(raw[...brace].utf8))) as? [String: Any],
                  let i = page["upg"] as? Int else { continue }
            pages[i] = page
        }
        guard let head = pages[0], let parts = head["parts"] as? Int, parts > 0, let digest = head["digest"] as? String,
              head["ready"] as? Bool == true || head["held"] as? Bool == true else { return nil }
        var rows: [Row] = []
        for i in 0..<parts {
            guard let page = pages[i], page["digest"] as? String == digest, let some = page["rows"] as? [Row] else { return nil }
            rows += some
        }
        guard rows.count == head["n"] as? Int else { return nil }
        return Dump(rows: rows, digest: digest, build: head["build"] as? String ?? "none", held: head["held"] as? Bool ?? true)
    }

    /// `derived`: every added record is one a start may write itself (clientTs 0).
    private func diff(_ a: Dump, _ b: Dump) -> Diff {
        let key = { (r: Row) in "\(r[0]) \(r[1])" }
        let old = Dictionary(a.rows.map { (key($0), $0) }, uniquingKeysWith: { x, _ in x })
        let new = Dictionary(b.rows.map { (key($0), $0) }, uniquingKeysWith: { x, _ in x })
        var d = Diff()
        d.missing = old.keys.filter { new[$0] == nil }.sorted()
        d.changed = old.keys.filter { new[$0] != nil && new[$0] != old[$0] }.sorted().map { "\(old[$0] ?? []) -> \(new[$0] ?? [])" }
        let added = new.keys.filter { old[$0] == nil }.sorted()
        d.added = added.map { "\(new[$0] ?? [])" }
        d.derived = added.allSatisfy { new[$0]?[3] == "0" }
        return d
    }

    // MARK: Files

    private func env(_ name: String) -> String { ProcessInfo.processInfo.environment["WG_UPGRADE_\(name)"] ?? "unset" }

    /// ios.yml's shots/ on the Mac: it carries A's records to B and C.
    private func out(_ name: String) -> URL { URL(fileURLWithPath: env("DIR")).appendingPathComponent(name) }

    private func save(_ value: [String: Any], _ step: String) {
        do { try Data(QA.json(value).utf8).write(to: out("\(flow)-\(step).json")) } catch { XCTFail("not saved: \(error)") }
    }

    private func saved(_ name: String) throws -> Dump {
        let v = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: out("\(name).json"))) as? [String: Any])
        return Dump(rows: try XCTUnwrap(v["rows"] as? [Row]), digest: try XCTUnwrap(v["digest"] as? String), build: v["build"] as? String ?? "", held: false)
    }

    private func shot(_ step: String) {
        do { try QA.stableScreenshot().0.pngRepresentation.write(to: out("\(flow)-\(step).png")) } catch { XCTFail("no shot: \(error)") }
    }

    private func container() throws -> URL { try XCTUnwrap(QA.appContainer(), "no app container") }

    private func text(_ path: String) -> String? {
        QA.appContainer().flatMap { try? String(contentsOf: $0.appendingPathComponent(path), encoding: .utf8) }
    }

    /// LocalState.swift's file; nil = none.
    private func state() -> String? { text("Library/Application Support/local-state") }
    private func marker() -> String? { text("Library/upgrade-marker") }

    // MARK: Checks

    /// Recorded, and the phase goes on to collect the rest.
    private func check(_ ok: Bool, _ why: String) {
        if !ok { XCTFail(why) }
    }

    private func need(_ ok: Bool, _ why: @autoclosure () -> String) throws {
        if ok { return }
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
}
