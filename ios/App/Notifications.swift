import UIKit
import UserNotifications

/// Local notifications from the web app's reminder horizon (bd med-w6gx.5).
/// WKWebView has no Web Push, so the page hands its computed reminders to
/// `window.LocalNotifications` (web/static/js/native/local-notifications.js),
/// which reaches the `notifications.*` ops here through the wgNative bridge.
/// Scheduling is replace-all, like the relay's schedule: every app open and
/// every reminder-affecting edit sends the full, already-capped list.
@MainActor
final class Notifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifications()
    /// iOS keeps at most 64 pending local notifications per app.
    static let cap = 64
    private let center = UNUserNotificationCenter.current()
    /// Set by Shell: (path to open, ReminderPath-sanitized; vault the reminder
    /// belongs to — nil from builds before bd med-o7zq.9). A tap that launched
    /// the app waits here until it is.
    var onOpen: ((String, String?) -> Void)? {
        didSet { if let tap = pending, let onOpen { pending = nil; onOpen(tap.0, tap.1) } }
    }
    private var pending: (String, String?)?

    /// The vault the shell has open: "local" or the account host, nil before
    /// the shell sets it (bd med-o7zq.9). Every reminder carries it.
    /// A change drops the pending schedule — the newly opened page sends its
    /// own — so only the active vault's reminders fire, and a schedule call
    /// still in flight from the previous page adds nothing.
    var vault: String? {
        didSet {
            if let oldValue, oldValue != vault {
                center.removeAllPendingNotificationRequests()
                ReminderTag.drop(.standard, vault: oldValue) // its queue goes with its rows (contract v1)
            }
        }
    }

    /// Before the app finishes launching, so a tap that cold-starts it is delivered.
    func install() {
        _ = Self.started
        center.delegate = self
        // Take / Snooze 30 min (bd med-inf4.8) and Skip (bd med-inf4.20): none
        // opens the app (no .foreground); only Take asks for the device unlock.
        // One call: it replaces the whole set.
        let title = Dictionary(uniqueKeysWithValues: ReminderTag.titles)
        center.setNotificationCategories(Set(ReminderTag.categories.map { category, ids in
            UNNotificationCategory(identifier: category, actions: ids.map { id in
                UNNotificationAction(identifier: id, title: title[id] ?? id, options: id == "take" ? [.authenticationRequired] : [])
            }, intentIdentifiers: [], options: [])
        }))
    }

    /// The bridge checked the caller is the open vault's page; `owner` pins
    /// that vault for the whole call.
    func handle(_ op: String, args: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        let owner = vault
        Task {
            switch op {
            case "notifications.permission":
                reply(await permission(), nil)
            case "notifications.requestPermission":
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
                reply(await permission(), nil)
            case "notifications.schedule":
                let items = args["items"] as? [[String: Any]] ?? [], openTags = ReminderTag.openTags(args["openTags"])
                let label = args["qaCase"] as? String ?? "app", wait = args["qaWaitMs"] as? Int ?? 0 // med-lc8d
                do {
                    reply(try await serially { try await self.schedule(items, openTags: openTags, for: owner, label: label, waitMs: wait) }, nil)
                } catch { reply(nil, error.localizedDescription) }
            // The native action queue (bridge contract v1, epic med-inf4): listed in
            // shell.ops, which is the page's gate for repeats. The Take / Snooze
            // buttons (didReceive, bd med-inf4.8) fill it.
            case "notifications.actions":
                guard let owner, owner == vault else { reply([Any](), nil); return }
                reply(ReminderTag.actions(.standard, vault: owner), nil)
            case "notifications.ackActions":
                if let owner, owner == vault { ReminderTag.ack(.standard, vault: owner, ids: args["ids"]) }
                reply(true, nil)
            #if DEBUG
            // FlowQARemindersTests (ios/qa/reminder-probe.js): the open vault's
            // delivered reminders that carry a tag. Not in shell.ops; never in Release.
            case "notifications.qaDelivered":
                guard let owner, owner == vault else { reply([Any](), nil); return }
                reply(await center.deliveredNotifications().compactMap { n -> [String: Any]? in
                    let c = n.request.content
                    guard c.userInfo["vault"] as? String == owner, let tag = c.userInfo["tag"] as? String else { return nil }
                    return ["tag": tag, "thread": c.threadIdentifier, "body": c.body, "at": n.date.timeIntervalSince1970,
                            "category": c.categoryIdentifier]
                }, nil)
            // Its pending ones (bd med-inf4.8): fire time and category per tagged request.
            case "notifications.qaPending":
                guard let owner, owner == vault else { reply([Any](), nil); return }
                reply(await center.pendingNotificationRequests().compactMap { r -> [String: Any]? in
                    let c = r.content
                    guard c.userInfo["vault"] as? String == owner, let tag = c.userInfo["tag"] as? String else { return nil }
                    return ["tag": tag, "body": c.body, "fireAtUnix": c.userInfo["fireAtUnix"] ?? 0, "category": c.categoryIdentifier]
                }, nil)
            #endif
            // med-lc8d measurement only: a line in the timing file; a press as `press` queues it.
            case "notifications.qaNote":
                Self.record(args)
                reply(true, nil)
            case "notifications.qaPress":
                guard let owner, let item = args["item"] as? [String: Any], let action = args["action"] as? String,
                      let entry = ReminderTag.press(item, action: action, title: item["title"] as? String ?? "", body: item["body"] as? String ?? "",
                                                    at: Int(Date().timeIntervalSince1970), id: UUID().uuidString)
                else { reply(0, nil); return }
                ReminderTag.store(.standard, vault: owner, ReminderTag.enqueue(ReminderTag.queued(.standard, vault: owner), entry))
                reply(ReminderTag.queued(.standard, vault: owner).count, nil)
            case "notifications.test":
                guard let owner, owner == vault else { reply(nil, "stale"); return }
                do {
                    try await add(id: "wg-test", after: 1, body: "Test notification", url: ReminderPath.fallback, vault: owner)
                    reply(true, nil)
                } catch { reply(nil, error.localizedDescription) }
            case "notifications.openSettings":
                // This app's page in iOS Settings → Notifications (iOS 16+; the target is 18).
                reply(await UIApplication.shared.open(URL(string: UIApplication.openNotificationSettingsURLString)!), nil)
            default:
                reply(nil, "unsupported: \(op)")
            }
        }
    }

    // med-lc8d measurement only.
    private static let started = ContinuousClock.now
    private var shade = -1 // tidy()'s delivered count in the running schedule
    static let timing = URL.documentsDirectory.appending(path: "lc8d.jsonl")
    static func record(_ line: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: line) else { return }
        data.append(10)
        if let file = try? FileHandle(forWritingTo: timing) {
            defer { try? file.close() }
            _ = try? file.seekToEnd()
            try? file.write(contentsOf: data)
        } else { try? data.write(to: timing) }
    }
    private static func ms(_ d: Duration) -> Double {
        Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15
    }

    func permission() async -> String {
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .denied: return "denied"
        default: return "default"
        }
    }

    /// Replaces every pending reminder; returns how many are now scheduled.
    /// Every check of `owner == vault` sits right before the request it
    /// guards, on the main actor: a vault switch between awaits stops the rest.
    private func schedule(_ items: [[String: Any]], openTags: Set<String>?, for owner: String?, label: String, waitMs: Int) async throws -> Int {
        guard let owner, owner == vault else { return 0 } // the page that asked is gone
        shade = -1
        let wall0 = Date().timeIntervalSince1970
        let t0 = ContinuousClock.now
        center.removeAllPendingNotificationRequests()
        // Every press the page has not acked yet edits the new list too, or a
        // schedule built before the press would bring the taken / snoozed rows back.
        let queue = ReminderTag.queued(.standard, vault: owner)
        let edited = ReminderTag.replay(items, queue, openTags: openTags)
        let rows = ReminderTag.capped(edited, page: items, queue: queue, now: Date().timeIntervalSince1970, cap: Notifications.cap)
            .map { ($0, ReminderTag.row($0)) }
        let tEdit = ContinuousClock.now
        // Shade cleanup (contract v1 C): only a page that sends openTags asks for it.
        if let openTags { await tidy(keep: openTags.union(rows.compactMap { $0.1.tag }), for: owner) }
        // Without permission iOS refuses each add; the page re-schedules once it is granted.
        let tTidy = ContinuousClock.now
        let allowed = await permission()
        guard allowed == "granted" else {
            Self.record(["case": label, "wall0": wall0, "permission": allowed, "rows": rows.count])
            return 0
        }
        if waitMs > 0 { try? await Task.sleep(for: .milliseconds(waitMs)) } // the control
        let now = Date().timeIntervalSince1970
        let t1 = ContinuousClock.now
        var tFirst = t1
        var count = 0
        for (i, (item, row)) in rows.enumerated() {
            guard owner == vault else { break }
            if try await add(item: item, row: row, index: i, now: now, vault: owner) { count += 1 }
            if i == 0 { tFirst = ContinuousClock.now }
        }
        let t2 = ContinuousClock.now
        var line: [String: Any] = ["case": label, "wall0": wall0, "wall1": now, "permission": allowed, "waitMs": waitMs, "delivered": shade]
        line["items"] = items.count
        line["rows"] = rows.count
        line["added"] = count
        line["queue"] = queue.count
        line["openTags"] = openTags?.count ?? -1
        line["pid"] = Int(ProcessInfo.processInfo.processIdentifier)
        line["state"] = UIApplication.shared.applicationState.rawValue
        line["up"] = Self.ms(t0 - Self.started)
        line["edit"] = Self.ms(tEdit - t0)
        line["tidy"] = Self.ms(tTidy - tEdit)
        line["perm"] = Self.ms(t1 - tTidy)
        line["first"] = Self.ms(tFirst - t1)
        line["t1"] = Self.ms(t1 - t0)
        line["t2"] = Self.ms(t2 - t0)
        Self.record(line)
        return count
    }

    /// One schedule row as a request; false when it is past or has no body.
    private func add(item: [String: Any], row: ReminderTag.Row, index: Int, now: Double, vault owner: String) async throws -> Bool {
        guard let at = (item["fireAtUnix"] as? NSNumber)?.doubleValue, at > now,
              let body = item["body"] as? String else { return false }
        try await add(id: ReminderTag.identifier(row.tag, at: at, index: index), after: at - now, at: at,
                      title: item["title"] as? String, body: body,
                      url: item["url"] as? String ?? ReminderPath.legacy(item["section"]), row: row, vault: owner)
        return true
    }

    /// The vault the shell has open, also before Shell exists: a button press
    /// can start the app in the background, where no scene (and no Shell) runs.
    private var openVault: String? {
        vault ?? (UserDefaults.standard.bool(forKey: LocalOrigin.modeKey) ? LocalOrigin.host
                  : UserDefaults.standard.string(forKey: Shell.hostKey))
    }

    /// A Take / Snooze / Skip press (bd med-inf4.8, med-inf4.20). Persist first (a background
    /// action gets a few seconds), then the tag's delivered reminders go and
    /// its pending ones take the press's edit; a live page hears of it.
    /// Never the vault, the web view or the network. Logs nothing.
    private func press(_ action: String, info: [AnyHashable: Any], title: String, body: String) async {
        guard let owner = info["vault"] as? String, owner == openVault,
              let entry = ReminderTag.press(info, action: action, title: title, body: body,
                                            at: Int(Date().timeIntervalSince1970), id: UUID().uuidString),
              let tag = entry["tag"] as? String else { return }
        ReminderTag.store(.standard, vault: owner, ReminderTag.enqueue(ReminderTag.queued(.standard, vault: owner), entry))
        _ = try? await serially { await self.apply(entry, tag: tag, owner: owner) }
        Shell.current?.notificationAction(owner)
    }

    /// The tail of the schedule / press-edit chain.
    private var tail: Task<Void, Never>?

    /// Schedules and press edits run one at a time (Argus, Zulip 81443): a press
    /// landing during a schedule's awaits edits the pending requests after it,
    /// never under it (the schedule would re-add the rows it snapshot before).
    private func serially<T: Sendable>(_ op: @escaping () async throws -> T) async throws -> T {
        let before = tail
        let run = Task { @MainActor in
            await before?.value
            return try await op()
        }
        tail = Task { _ = try? await run.value }
        return try await run.value
    }

    private func apply(_ entry: [String: Any], tag: String, owner: String) async {
        let mine = { (c: UNNotificationContent) in c.userInfo["vault"] as? String == owner && c.userInfo["tag"] as? String == tag }
        let shown = await center.deliveredNotifications().filter { mine($0.request.content) }
        center.removeDeliveredNotifications(withIdentifiers: shown.map(\.request.identifier))
        let pending = await center.pendingNotificationRequests().filter { mine($0.content) }
        let rows = pending.map { r -> [String: Any] in
            var row = r.content.userInfo as? [String: Any] ?? [:]
            row["id"] = r.identifier
            return row
        }
        let edited = ReminderTag.edit(rows, entry)
        let kept = Set(edited.compactMap { $0["id"] as? String })
        center.removePendingNotificationRequests(withIdentifiers: pending.map(\.identifier).filter { !kept.contains($0) })
        let now = Date().timeIntervalSince1970
        for item in edited where item["id"] == nil && owner == openVault { // the snooze's copy
            _ = try? await add(item: item, row: ReminderTag.row(item), index: 0, now: now, vault: owner)
        }
    }

    /// Removes this vault's delivered reminders whose tag is outside `keep`,
    /// and all but the newest of each kept tag (ReminderTag.stale). Reminders
    /// without a tag (native push alerts) and other vaults' are never touched.
    private func tidy(keep: Set<String>, for owner: String) async {
        let delivered = await center.deliveredNotifications().compactMap { n -> ReminderTag.Delivered? in
            let info = n.request.content.userInfo
            guard info["vault"] as? String == owner, let tag = info["tag"] as? String else { return nil }
            return ReminderTag.Delivered(id: n.request.identifier, tag: tag, date: n.date)
        }
        shade = delivered.count
        guard owner == vault else { return }
        center.removeDeliveredNotifications(withIdentifiers: ReminderTag.stale(delivered, keep: keep))
    }

    /// Local mode's erase (bridge op local.reset): this vault's pending and
    /// delivered notifications and its action queue go, any other vault's stay.
    func remove(vault owner: String) async {
        ReminderTag.drop(.standard, vault: owner)
        let mine = { (c: UNNotificationContent) in c.userInfo["vault"] as? String == owner }
        let queued = await center.pendingNotificationRequests().filter { mine($0.content) }
        center.removePendingNotificationRequests(withIdentifiers: queued.map(\.identifier))
        let delivered = await center.deliveredNotifications().filter { mine($0.request.content) }
        center.removeDeliveredNotifications(withIdentifiers: delivered.map(\.request.identifier))
    }

    private func add(id: String, after seconds: TimeInterval, at: Double? = nil, title: String? = nil, body: String, url: String,
                     row: ReminderTag.Row = ReminderTag.Row(), vault owner: String) async throws {
        let content = UNMutableNotificationContent()
        content.title = title ?? "Med Tracker"
        content.body = body
        content.sound = .default
        // The url carries opaque ids, never names; it is sanitized on tap.
        var info: [String: Any] = ["url": url, "vault": owner]
        if let tag = row.tag {
            info["tag"] = tag
            // iOS cannot replace a delivered local notification without running
            // code, so a reminder's repeats stack in one group; the next schedule tidies it.
            content.threadIdentifier = "\(tag)-\(owner)"
        }
        if let slot = row.slotUnix { info["slotUnix"] = slot }
        if let ids = row.medIds { info["medIds"] = ids }
        if let acts = row.actions { info["actions"] = acts }
        // A press edits pending requests by fire time; a time-interval
        // trigger's nextTriggerDate() counts from now, so the instant rides here.
        if row.tag != nil, let at { info["fireAtUnix"] = at }
        if let category = ReminderTag.categoryOf(ReminderTag.buttons(row)) { content.categoryIdentifier = category }
        content.userInfo = info
        // An interval, not calendar components: fireAtUnix is an instant, so a
        // time-zone change on the phone does not move it.
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, seconds), repeats: false)
        // Per vault: a delivered reminder of one vault is never replaced or
        // removed by the same slot of another's.
        try await center.add(UNNotificationRequest(identifier: "\(id)-\(owner)", content: content, trigger: trigger))
    }

    // MARK: UNUserNotificationCenterDelegate
    // Completion-handler variants, not the async ones: a nonisolated async
    // delegate method makes the ObjC thunk call UIKit's completion handler on a
    // Swift-concurrency thread, and UIKit aborts (bd med-w6gx.19). Both hop to
    // the main actor and complete there.

    /// A reminder due while the app is open still shows, like a Web Push does.
    /// A native push wake (bd med-erq1.4, Push.swift) goes to the page instead
    /// and shows only when no unlocked page took it — the SW's rule (sw.js).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let show: UNNotificationPresentationOptions = [.banner, .list, .sound]
        let kind = notification.request.trigger is UNPushNotificationTrigger
            ? notification.request.content.userInfo["kind"] as? String : nil
        let tag = notification.request.content.userInfo["tag"] as? String ?? "", at = Date().timeIntervalSince1970 // med-lc8d
        Task { @MainActor in
            Self.record(["note": "present", "tag": tag, "at": at])
            guard let kind, let shell = Shell.current else { return completionHandler(show) }
            shell.pushEvent(kind) { took in completionHandler(took ? [] : show) }
        }
    }

    /// A tap opens the reminder's url (bd med-w6gx.20): a dose's take sheet, else its section.
    /// A native push's alert has no url and no vault: its kind's Push.path
    /// (transfer_claimed → add-device), else Today (ReminderPath.fallback).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let content = response.notification.request.content
        let info = content.userInfo
        // Take / Snooze 30 min / Skip (bd med-inf4.8, med-inf4.20): handled without opening the app.
        let action = response.actionIdentifier
        if ReminderTag.titles.contains(where: { $0.0 == action }) {
            let title = content.title, body = content.body
            Task { @MainActor in
                await press(action, info: info, title: title, body: body)
                completionHandler()
            }
            return
        }
        let path = ReminderPath.sanitize(info["url"] as? String ?? Push.path(info["kind"]) ?? ReminderPath.legacy(info["section"]))
        let vault = info["vault"] as? String
        Task { @MainActor in
            if let onOpen { onOpen(path, vault) } else { pending = (path, vault) }
            completionHandler()
        }
    }
}
