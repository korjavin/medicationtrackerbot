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
        var actions: [String]? // the buttons: `buttons(_:)`
    }

    static func row(_ item: [String: Any]) -> Row {
        guard let tag = Self.tag(item["tag"]) else { return Row() }
        let ids = item["medIds"] as? [String]
        var actions: [String] = []
        for case let a as String in item["actions"] as? [Any] ?? [] where titles.contains(where: { $0.0 == a }) && !actions.contains(a) {
            actions.append(a)
        }
        return Row(
            tag: tag,
            slotUnix: (item["slotUnix"] as? NSNumber).flatMap { Int(exactly: $0.doubleValue) },
            medIds: ids.flatMap { $0.allSatisfy({ (1...64).contains($0.utf16.count) }) ? $0 : nil },
            actions: actions.isEmpty ? nil : actions)
    }

    /// A new row's request identifier: tag + instant + the first number that
    /// `used` (every pending identifier) does not have. Never the row's place in
    /// the list: requests stay over several schedules (bd med-lc8d), and one
    /// added under a kept request's identifier would replace it. The instant
    /// keeps it apart from a delivered row, which it would otherwise replace too.
    static func identifier(_ tag: String?, at: Double, vault: String, used: Set<String>) -> String {
        var n = 0
        while true {
            let id = "wg-\(tag ?? "")-\(at)-\(n)-\(vault)"
            if !used.contains(id) { return id }
            n += 1
        }
    }

    // MARK: Replacing the list (bd med-lc8d)

    /// A row due this many seconds ago or less may still have to ring: the page
    /// gives a schedule call 10 s, and a request rings up to 1 s late (`max(1, …)`).
    static let grace = 10.0

    private static func instant(_ info: [AnyHashable: Any]) -> Double? { (info["fireAtUnix"] as? NSNumber)?.doubleValue }

    /// Which pending request each row already has (row index → pending index):
    /// the same instant and content, each request for one row. Never by
    /// identifier, so requests an older build made count as well.
    static func kept(_ rows: [[String: Any]], _ pending: [[String: Any]]) -> [Int: Int] {
        let pool = pending.map { NSDictionary(dictionary: $0) }
        var free = Array(pool.indices), out: [Int: Int] = [:]
        for (i, row) in rows.enumerated() {
            let row = NSDictionary(dictionary: row)
            guard let n = free.firstIndex(where: { pool[$0] == row }) else { continue }
            out[i] = free.remove(at: n)
        }
        return out
    }

    /// A pending request just due and about to ring: the page's list has no
    /// row for it any more. It stays, unless its tag is closed or a press took it.
    static func ringing(_ info: [String: Any], vault: String, live: Set<String>?, queue: [[String: Any]], now: Double) -> Bool {
        guard info["vault"] as? String == vault, let at = instant(info), at <= now, at > now - grace else { return false }
        if let live, let tag = info["tag"] as? String, !live.contains(tag) { return false }
        return !pressed(info, queue)
    }

    /// An un-acked press takes this row away.
    static func pressed(_ info: [String: Any], _ queue: [[String: Any]]) -> Bool {
        !queue.reduce([info], edit).contains { $0["tag"] as? String == info["tag"] as? String && instant($0) == instant(info) }
    }

    /// One ring: vault, reminder (its tag, else its text) and instant. nil for
    /// a notification without an instant (a push, an older build's untagged row).
    static func ring(_ info: [AnyHashable: Any], body: String) -> String? {
        instant(info).map { "\(info["vault"] as? String ?? "")|\(info["tag"] as? String ?? body)|\($0)" }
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

    // MARK: Take / Snooze 30 min (bd med-inf4.8, twin of Android's med-inf4.6)

    /// The dose category (Take, Snooze 30 min).
    static let category = "wg-dose"
    /// The measure category (Snooze 30 min, Skip; bd med-inf4.20): BP / weight rows.
    static let measureCategory = "wg-measure"
    /// Each category's buttons, all registered in one setNotificationCategories call.
    /// A category shows exactly its buttons, so a row asking for one of them
    /// alone gets its own (Argus, Zulip 82905); Take with Skip gets none.
    static let categories = [(category, ["take", "snooze"]), (measureCategory, ["snooze", "skip"]),
                             ("wg-take", ["take"]), ("wg-snooze", ["snooze"]), ("wg-skip", ["skip"])]
    /// Button order, action identifiers and fixed, name-free titles (lock screen too).
    static let titles = [("take", "Take"), ("snooze", "Snooze 30 min"), ("skip", "Skip")]
    static let snooze = 1800.0
    /// Queue bound: the oldest press goes first.
    static let queueCap = 50
    /// What notifications.actions answers per press (bridge contract v1).
    static let fields: Set<String> = ["id", "action", "tag", "slotUnix", "medIds", "atUnix"]
    private static let idChars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")

    /// The buttons a row gets: a row naming its tag and slot, only what its
    /// actions ask for; Take also needs its meds. The row's actions decide,
    /// never the tag's prefix. An old page's rows never get any.
    static func buttons(_ row: Row) -> [String] {
        guard row.tag != nil, (row.slotUnix ?? 0) > 0 else { return [] }
        let meds = !(row.medIds ?? []).isEmpty
        return titles.map(\.0).filter { row.actions?.contains($0) == true && ($0 != "take" || meds) }
    }

    /// The category showing exactly a row's buttons (in `titles` order), else
    /// none: Take + Snooze → wg-dose, Snooze + Skip → wg-measure.
    static func categoryOf(_ buttons: [String]) -> String? {
        categories.first { $0.1 == buttons }?.0
    }

    /// A press on a delivered reminder (its userInfo, title and body): the
    /// queue entry, or nil when that reminder has no such button. A snooze
    /// carries the row it brings back. `id` is shell-minted.
    static func press(_ info: [AnyHashable: Any], action: String, title: String, body: String,
                      at now: Int, id: String) -> [String: Any]? {
        var item: [String: Any] = [:]
        for (k, v) in info { if let k = k as? String { item[k] = v } }
        let r = row(item)
        guard buttons(r).contains(action), let tag = r.tag, let slot = r.slotUnix else { return nil }
        var entry: [String: Any] = ["id": id, "action": action, "tag": tag, "slotUnix": slot, "medIds": r.medIds ?? [], "atUnix": now]
        if action == "snooze" {
            var copy: [String: Any] = ["title": title, "body": body, "url": item["url"] as? String ?? ReminderPath.fallback,
                                       "tag": tag, "slotUnix": slot, "actions": r.actions ?? []]
            if let meds = r.medIds { copy["medIds"] = meds } // a measure row has none
            entry["row"] = copy
        }
        return entry
    }

    /// The one edit a press makes to a row list (schedule items, or pending
    /// requests as their userInfo), shared by the press handler and schedule().
    /// Only rows of the press's tag change. take: drop those whose medIds all
    /// lie within the press's. snooze: drop those before atUnix + 30 min and
    /// add the pressed row once at that time. skip: drop them all. Idempotent.
    static func edit(_ rows: [[String: Any]], _ press: [String: Any]) -> [[String: Any]] {
        guard let tag = press["tag"] as? String else { return rows }
        let at = { (r: [String: Any]) in (r["fireAtUnix"] as? NSNumber)?.doubleValue ?? 0 }
        let back = ((press["atUnix"] as? NSNumber)?.doubleValue ?? 0) + snooze
        let meds = Set(press["medIds"] as? [String] ?? [])
        let action = press["action"] as? String
        let snoozing = action == "snooze"
        var out = rows.filter { r in
            guard r["tag"] as? String == tag else { return true }
            if action == "skip" { return false }
            return snoozing ? at(r) >= back : !meds.isSuperset(of: r["medIds"] as? [String] ?? [])
        }
        if snoozing, var copy = press["row"] as? [String: Any],
           !out.contains(where: { $0["tag"] as? String == tag && at($0) == back }) {
            copy["fireAtUnix"] = back
            out.append(copy)
        }
        return out
    }

    /// An incoming schedule with every un-acked press applied, oldest first.
    /// With `openTags`, a snooze adds its row back only while its tag is still
    /// open: in openTags or on one of the page's own rows, taken before any
    /// press edits them. Else the dose / reading was logged after the press
    /// (offline, so the page has not acked it) and must not ring again (bd
    /// med-inf4.25). nil (an old page): always added.
    static func replay(_ items: [[String: Any]], _ queue: [[String: Any]], openTags: Set<String>?) -> [[String: Any]] {
        let live = openTags?.union(items.compactMap { $0["tag"] as? String })
        return queue.reduce(items) { rows, press in
            var press = press
            if let live, let tag = press["tag"] as? String, !live.contains(tag) { press["row"] = nil }
            return edit(rows, press)
        }
    }

    /// The replayed list cut to `cap` rows, order kept; a list that fits is
    /// returned as is (bd med-w6gx.45). Dropped first: rows already past (they
    /// never ring), then the latest-firing ones. A queued snooze's row (its tag
    /// at press + 30 min) goes only after every other row, and the page's
    /// final row (the lapse notice) last of all.
    static func capped(_ rows: [[String: Any]], page: [[String: Any]], queue: [[String: Any]], now: Double, cap: Int) -> [[String: Any]] {
        guard rows.count > cap else { return rows }
        let num = { (v: Any?) -> Double in (v as? NSNumber)?.doubleValue ?? 0 }
        let lapse = page.last.flatMap { last in rows.lastIndex { NSDictionary(dictionary: $0).isEqual(to: last) } }
        let order = rows.enumerated().map { i, r -> (Int, Double, Int) in
            let at = num(r["fireAtUnix"]), tag = r["tag"] as? String
            let held = tag != nil && queue.contains {
                $0["action"] as? String == "snooze" && $0["tag"] as? String == tag && num($0["atUnix"]) + snooze == at
            }
            return (at <= now ? 0 : i == lapse ? 3 : held ? 2 : 1, -at, -i)
        }
        let cut = Set(order.sorted(by: <).prefix(rows.count - cap).map { -$0.2 })
        return rows.enumerated().filter { !cut.contains($0.offset) }.map(\.element)
    }

    /// Appends a press; a newer one replaces the same tag's un-acked press of
    /// the same action; at most `queueCap`.
    static func enqueue(_ queue: [[String: Any]], _ press: [String: Any]) -> [[String: Any]] {
        let same = { (a: [String: Any]) in a["tag"] as? String == press["tag"] as? String && a["action"] as? String == press["action"] as? String }
        return Array((queue.filter { !same($0) } + [press]).suffix(queueCap))
    }

    /// The native action queue, per vault ([{ id, action, tag, slotUnix, medIds, atUnix }
    /// plus a snooze's row]).
    static func queueKey(_ vault: String) -> String { "wgReminderActions." + vault }

    /// A shell-minted id: 1-64 of [A-Za-z0-9_-].
    static func isID(_ value: Any?) -> Bool {
        guard let s = value as? String else { return false }
        return (1...64).contains(s.unicodeScalars.count) && s.unicodeScalars.allSatisfy { idChars.contains($0) }
    }

    /// The vault's stored presses, oldest first. Only objects with a valid id:
    /// ackActions removes by id, so any other entry (or an unreadable queue)
    /// would stay forever; it is removed from storage here, never logged.
    static func queued(_ defaults: UserDefaults, vault: String) -> [[String: Any]] {
        guard let raw = defaults.object(forKey: queueKey(vault)) else { return [] }
        let list = raw as? [Any] ?? []
        let good = list.compactMap { $0 as? [String: Any] }.filter { isID($0["id"]) }
        if good.count != list.count || list.isEmpty { store(defaults, vault: vault, good) }
        return good
    }

    static func store(_ defaults: UserDefaults, vault: String, _ queue: [[String: Any]]) {
        if queue.isEmpty { drop(defaults, vault: vault) } else { defaults.set(queue, forKey: queueKey(vault)) }
    }

    /// notifications.actions: the contract fields only.
    static func actions(_ defaults: UserDefaults, vault: String) -> [[String: Any]] {
        queued(defaults, vault: vault).map { $0.filter { fields.contains($0.key) } }
    }

    static func ack(_ defaults: UserDefaults, vault: String, ids: Any?) {
        guard let list = ids as? [String] else { return }
        let gone = Set(list)
        store(defaults, vault: vault, queued(defaults, vault: vault).filter { !gone.contains($0["id"] as? String ?? "") })
    }

    static func drop(_ defaults: UserDefaults, vault: String) {
        defaults.removeObject(forKey: queueKey(vault))
    }
}
