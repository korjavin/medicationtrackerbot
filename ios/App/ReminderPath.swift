import Foundation

/// What a reminder tap may open (bd med-w6gx.20): the app's own root with only
/// the query keys of web/cloud/js/reminder-deeplink.js — the same allowlist as
/// web/cloud/sw.js reminderOpenUrl. Never an arbitrary string out of userInfo.
/// Foundation only, so ios/Tests/main.swift checks it without a simulator.
enum ReminderPath {
    static let fallback = "/?tab=today"
    /// 'page': the Settings sub-page of ?tab=settings&page=… (deeplink-router.js
    /// routes only a fixed list), e.g. Push.paths' add-device.
    static let keys: Set<String> = ["tab", "action", "ids", "scheduled", "page"]
    /// An already-encoded query: no space, quote, fragment or non-ASCII.
    private static let allowed = CharacterSet.urlQueryAllowed.union(CharacterSet(charactersIn: "%"))

    /// A relative "/?…" path, re-encoded, or `fallback`.
    static func sanitize(_ raw: String?) -> String {
        // Checked here, not left to URLComponents, which percent-encodes invalid
        // characters instead of failing on newer SDKs.
        guard let raw, raw.hasPrefix("/?"),
              raw.unicodeScalars.allSatisfy({ allowed.contains($0) }),
              let parts = URLComponents(string: raw),
              parts.scheme == nil, parts.host == nil, parts.path == "/", parts.fragment == nil,
              let items = parts.queryItems, !items.isEmpty,
              items.allSatisfy({ keys.contains($0.name) }),
              let query = parts.percentEncodedQuery
        else { return fallback }
        return "/?" + query
    }

    /// The sections a reminder without a url — from a page or build before bd
    /// med-w6gx.20 — may open (stable section ids, CLAUDE.md rule 6).
    static let sections: Set<String> = ["today", "meds", "bp", "weight", "workouts", "health"]

    static func legacy(_ section: Any?) -> String {
        guard let section = section as? String, sections.contains(section) else { return fallback }
        return "/?tab=" + section
    }
}

/// Reminder repeats (epic med-inf4, bridge contract v1; bd med-inf4.7): the
/// optional fields of a notifications.schedule row, which delivered reminders
/// the next schedule removes, and the per-vault action queue. Foundation only,
/// so ios/Tests/main.swift checks it without a simulator.
enum ReminderTag {
    private static let chars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:_-")

    /// 1-64 of [A-Za-z0-9:_-] with at least one ':' (the page's callback stem,
    /// e.g. s:<slotUnix>; a push kind never has one, as on Android), else nil.
    static func tag(_ value: Any?) -> String? {
        guard let s = value as? String, (1...64).contains(s.unicodeScalars.count), s.contains(":"),
              s.unicodeScalars.allSatisfy({ chars.contains($0) }) else { return nil }
        return s
    }

    /// A row's checked optional fields, as Android's Notifications.row: they
    /// ride only on a valid tag (a bad tag keeps the row plain); a bad
    /// slotUnix / medIds / actions is dropped alone. Rejected values are never logged.
    struct Row: Equatable {
        var tag: String?
        var slotUnix: Int?
        var medIds: [String]?
        var actions: [String]? // the buttons are bd med-inf4.8
    }

    static func row(_ item: [String: Any]) -> Row {
        guard let tag = Self.tag(item["tag"]) else { return Row() }
        let ids = item["medIds"] as? [String]
        var actions: [String] = []
        for case let a as String in item["actions"] as? [Any] ?? [] where ["take", "snooze"].contains(a) && !actions.contains(a) {
            actions.append(a)
        }
        return Row(
            tag: tag,
            slotUnix: (item["slotUnix"] as? NSNumber).flatMap { Int(exactly: $0.doubleValue) },
            medIds: ids.flatMap { $0.allSatisfy({ (1...64).contains($0.utf16.count) }) ? $0 : nil },
            actions: actions.isEmpty ? nil : actions)
    }

    /// A row's request identifier (before the "-<vault>" suffix). Untagged:
    /// "wg-<index>", as before. Tagged: unique per row (tag + instant + index),
    /// never the tag alone — a reused one would replace the tag's earlier
    /// pending row; the instant keeps it apart from a delivered row of an
    /// earlier schedule, which it would otherwise replace once it fires.
    static func identifier(_ tag: String?, at: Double, index: Int) -> String {
        tag.map { "wg-\($0)-\(at)-\(index)" } ?? "wg-\(index)"
    }

    /// The schedule's top-level openTags; nil when absent (a page from before
    /// the contract: nothing delivered is touched). Invalid entries are dropped.
    static func openTags(_ value: Any?) -> Set<String>? {
        guard let list = value as? [Any] else { return nil }
        return Set(list.compactMap { tag($0) })
    }

    /// A delivered reminder of the open vault that carries a tag.
    struct Delivered {
        let id: String
        let tag: String
        let date: Date
    }

    /// Identifiers to remove: every tag outside `keep` (row tags ∪ openTags),
    /// and all but the newest of each kept tag.
    static func stale(_ delivered: [Delivered], keep: Set<String>) -> [String] {
        var newest: [String: Delivered] = [:]
        for d in delivered where keep.contains(d.tag) {
            if let n = newest[d.tag], n.date >= d.date { continue }
            newest[d.tag] = d
        }
        let kept = Set(newest.values.map(\.id))
        return delivered.map(\.id).filter { !kept.contains($0) }
    }

    /// The native action queue, per vault ([{ id, action, slotUnix, medIds, atUnix }]).
    /// Nothing appends to it yet (the buttons are bd med-inf4.8).
    static func queueKey(_ vault: String) -> String { "wgReminderActions." + vault }

    static func actions(_ defaults: UserDefaults, vault: String) -> [[String: Any]] {
        defaults.array(forKey: queueKey(vault)) as? [[String: Any]] ?? []
    }

    static func ack(_ defaults: UserDefaults, vault: String, ids: Any?) {
        guard let list = ids as? [String] else { return }
        let gone = Set(list)
        let left = actions(defaults, vault: vault).filter { !gone.contains($0["id"] as? String ?? "") }
        if left.isEmpty { drop(defaults, vault: vault) } else { defaults.set(left, forKey: queueKey(vault)) }
    }

    static func drop(_ defaults: UserDefaults, vault: String) {
        defaults.removeObject(forKey: queueKey(vault))
    }
}
