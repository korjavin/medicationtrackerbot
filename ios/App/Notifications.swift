import UIKit
import UserNotifications

/// Local notifications from the web app's reminder horizon (bd med-w6gx.5).
/// WKWebView has no Web Push, so the page hands its computed reminders to
/// `window.LocalNotifications` (web/static/js/native/local-notifications.js),
/// which reaches the `notifications.*` ops here through the wgNative bridge.
/// The page always sends the full, already-capped list, like the relay's
/// schedule: on every app open and every reminder-affecting edit. `schedule`
/// turns that into the difference (bd med-lc8d).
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
    #if DEBUG
    private var qaRang: [[String: Any]] = []
    #endif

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
                do {
                    reply(try await serially { try await self.schedule(items, openTags: openTags, for: owner) }, nil)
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
            // FlowQAReplaceTests (ios/qa/replace-probe.js, bd med-lc8d): every ring
            // while the app was open, and a button press on a row.
            case "notifications.qaRang":
                reply(qaRang, nil)
            case "notifications.qaPress":
                guard let owner, owner == vault, var info = args["item"] as? [String: Any], let action = args["action"] as? String else {
                    reply(nil, "stale"); return
                }
                info["vault"] = owner
                await press(action, info: info, title: "QA", body: "QA")
                reply(true, nil)
            #endif
            case "notifications.test":
                guard let owner, owner == vault else { reply(nil, "stale"); return }
                do {
                    let item: [String: Any] = ["fireAtUnix": Date().timeIntervalSince1970 + 1, "body": "Test notification", "url": ReminderPath.fallback]
                    if let test = content(item, vault: owner) { try await add(test.content, id: "wg-test-\(owner)", after: 1) }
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

    func permission() async -> String {
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .denied: return "denied"
        default: return "default"
        }
    }

    /// Makes the pending reminders the page's list; returns how many rows are
    /// scheduled. Requests the list still has stay as they are and only the
    /// difference is removed and added (bd med-lc8d): 64 adds take seconds, and
    /// a reminder due meanwhile must ring. Every check of `owner == vault` sits
    /// right before the request it guards, on the main actor: a vault switch
    /// between awaits stops the rest.
    private func schedule(_ items: [[String: Any]], openTags: Set<String>?, for owner: String?) async throws -> Int {
        guard let owner, owner == vault else { return 0 } // the page that asked is gone
        let granted = await permission() == "granted"
        let before = await center.pendingNotificationRequests()
        guard owner == vault else { return 0 }
        let start = Date().timeIntervalSince1970
        // Every press the page has not acked yet edits the new list too, or a
        // schedule built before the press would bring the taken / snoozed rows back.
        let queue = ReminderTag.queued(.standard, vault: owner)
        let live = openTags?.union(items.compactMap { ReminderTag.tag($0["tag"]) })
        let reset = clockMoved()
        let pending = before.map { Notifications.what($0.content) }
        let ringing = reset ? [] : pending.indices.filter {
            ReminderTag.ringing(pending[$0], vault: owner, live: live, queue: queue, now: start)
        }
        let edited = ReminderTag.replay(items, queue, openTags: openTags)
        let rows = ReminderTag.capped(edited, page: items, queue: queue, now: start, cap: Notifications.cap - ringing.count)
        let list = rows.compactMap { content($0, vault: owner) }
        let kept = reset ? [:] : ReminderTag.kept(list.map { Notifications.what($0.content) }, pending)
        // Without permission iOS refuses each add; the page re-schedules once it is granted.
        let stay = granted ? Set(kept.values).union(ringing) : []
        center.removePendingNotificationRequests(withIdentifiers: before.indices.filter { !stay.contains($0) }.map { before[$0].identifier })
        // Shade cleanup (contract v1 C): only a page that sends openTags asks for it.
        if let openTags {
            await tidy(keep: openTags.union(rows.compactMap { ReminderTag.row($0).tag })
                .union(ringing.compactMap { pending[$0]["tag"] as? String }), for: owner)
        }
        guard granted else { return 0 }
        var used = Set(before.map(\.identifier))
        var due: [(id: String, at: Double, content: UNNotificationContent)] =
            ringing.map { (before[$0].identifier, start, before[$0].content) }
        var count = 0
        for (i, (at, content)) in list.enumerated() where at > start - ReminderTag.grace {
            if let n = kept[i] {
                due.append((before[n].identifier, at, content))
                if at > start { count += 1 }
                continue
            }
            let id = ReminderTag.identifier(content.userInfo["tag"] as? String, at: at, vault: owner, used: used)
            used.insert(id)
            due.append((id, at, content))
            let left = at - Date().timeIntervalSince1970
            guard left > 0 else { continue } // due since the page built the list: ringMissed
            guard owner == vault else { return count }
            try await add(content, id: id, after: left)
            count += 1
        }
        await ringMissed(due, vault: owner)
        return count
    }

    /// Rings now what fell due during the replacement and did not ring. iOS
    /// sometimes loses a reminder, also one nobody touched, whose time comes
    /// while other requests are being added (bd med-lc8d).
    private func ringMissed(_ rows: [(id: String, at: Double, content: UNNotificationContent)], vault owner: String) async {
        let now = Date().timeIntervalSince1970
        let due = rows.filter { $0.at <= now }
        guard await !silent(due).isEmpty else { return }
        // A request added in its last second rings up to 1 s late.
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        for row in await silent(due) {
            guard owner == vault else { return }
            // Pressed since: a press on an earlier ring of the reminder counts for this one.
            if ReminderTag.pressed(Notifications.what(row.content), ReminderTag.queued(.standard, vault: owner)) { continue }
            try? await center.add(UNNotificationRequest(identifier: row.id, content: row.content, trigger: nil))
        }
    }

    /// Rings this process saw: a tapped or pressed one leaves the delivered list.
    private var rang: Set<String> = []

    /// Those of `rows` that neither showed nor were tapped.
    private func silent(_ rows: [(id: String, at: Double, content: UNNotificationContent)]) async -> [(id: String, at: Double, content: UNNotificationContent)] {
        guard !rows.isEmpty else { return [] }
        let shown = await center.deliveredNotifications().compactMap { ReminderTag.ring($0.request.content.userInfo, body: $0.request.content.body) }
        let known = rang.union(shown)
        return rows.filter { row in ReminderTag.ring(row.content.userInfo, body: row.content.body).map { !known.contains($0) } ?? false }
    }

    /// A request counts seconds from when it was added, so one that stays would
    /// not follow a clock the user set by hand. The wall clock against the time
    /// since boot tells; a restart looks the same, and also gets a whole new list.
    private func clockMoved() -> Bool {
        let key = "wgReminderClock"
        let offset = Date().timeIntervalSince1970 - Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1e9
        let last = UserDefaults.standard.object(forKey: key) as? Double
        if let last, abs(offset - last) < 60 { return false }
        UserDefaults.standard.set(offset, forKey: key)
        return last != nil
    }

    /// What a request shows and carries, comparable (ReminderTag.kept).
    private static func what(_ c: UNNotificationContent) -> [String: Any] {
        (c.userInfo as? [String: Any] ?? [:]).merging(["title": c.title, "body": c.body, "category": c.categoryIdentifier]) { $1 }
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
        for item in edited where item["id"] == nil && owner == openVault { // the snooze's copy
            let now = Date().timeIntervalSince1970
            guard let copy = content(item, vault: owner), copy.at > now else { continue }
            let id = ReminderTag.identifier(tag, at: copy.at, vault: owner, used: Set(pending.map(\.identifier)))
            try? await add(copy.content, id: id, after: copy.at - now)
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

    /// One schedule row's instant and content; nil without an instant or a body.
    private func content(_ item: [String: Any], vault owner: String) -> (at: Double, content: UNNotificationContent)? {
        guard let at = (item["fireAtUnix"] as? NSNumber)?.doubleValue, let body = item["body"] as? String else { return nil }
        let row = ReminderTag.row(item)
        let content = UNMutableNotificationContent()
        content.title = item["title"] as? String ?? "Med Tracker"
        content.body = body
        content.sound = .default
        // The url carries opaque ids, never names; it is sanitized on tap.
        // A press edits pending requests by fire time, and a schedule knows its
        // rows by it; a time-interval trigger's nextTriggerDate() counts from
        // now, so the instant rides here.
        var info: [String: Any] = ["url": item["url"] as? String ?? ReminderPath.legacy(item["section"]), "vault": owner, "fireAtUnix": at]
        if let tag = row.tag {
            info["tag"] = tag
            // iOS cannot replace a delivered local notification without running
            // code, so a reminder's repeats stack in one group; the next schedule tidies it.
            content.threadIdentifier = "\(tag)-\(owner)"
        }
        if let slot = row.slotUnix { info["slotUnix"] = slot }
        if let ids = row.medIds { info["medIds"] = ids }
        if let acts = row.actions { info["actions"] = acts }
        if let category = ReminderTag.categoryOf(ReminderTag.buttons(row)) { content.categoryIdentifier = category }
        content.userInfo = info
        return (at, content)
    }

    /// The identifier names the vault: a delivered reminder of one vault is
    /// never replaced or removed by the same slot of another's.
    private func add(_ content: UNNotificationContent, id: String, after seconds: TimeInterval) async throws {
        // An interval, not calendar components: fireAtUnix is an instant, so a
        // time-zone change on the phone does not move it.
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, seconds), repeats: false)
        try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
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
        let info = notification.request.content.userInfo
        if let ring = ReminderTag.ring(info, body: notification.request.content.body) { Task { @MainActor in rang.insert(ring) } }
        #if DEBUG
        if let tag = info["tag"] as? String, let due = info["fireAtUnix"] as? Double {
            let at = notification.date.timeIntervalSince1970
            Task { @MainActor in qaRang.append(["tag": tag, "fireAtUnix": due, "at": at]) }
        }
        #endif
        Task { @MainActor in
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
        if let ring = ReminderTag.ring(info, body: content.body) { Task { @MainActor in rang.insert(ring) } }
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
