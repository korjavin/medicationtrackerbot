import Foundation

/// What local.leave/account.leave {url} accept (bd med-w6gx.3): an invite/claim link, a
/// device hand-off link, a bare account address, or the Emergency Kit QR
/// (origin, account id and recovery code on separate lines — only the first
/// line is read, the code is never touched). Foundation only, so CI can run
/// ios/Tests/main.swift against it without a simulator.
enum AccountURL {
    /// The URL to open, or nil when the input is not an account on this deployment.
    static func parse(_ raw: String, base: String) -> URL? {
        let base = base.lowercased()
        guard !base.isEmpty,
              let line = raw.split(whereSeparator: \.isNewline)
                  .map({ $0.trimmingCharacters(in: .whitespaces) })
                  .first(where: { !$0.isEmpty })
        else { return nil }
        guard var parts = URLComponents(string: line.contains("://") ? line : "https://" + line),
              parts.scheme?.lowercased() == "https",
              parts.user == nil, parts.password == nil, parts.port == nil,
              let host = parts.host?.lowercased(), isAccountHost(host, base: base)
        else { return nil }
        parts.scheme = "https"
        parts.host = host
        if parts.path.isEmpty { parts.path = "/" }
        return parts.url
    }

    /// An invite the app was opened with (bd med-ta2n.11, contract med-ta2n.7
    /// §1/§5) as the claim URL https://<sub>.<base>/#claim=<token>: the landing
    /// page https://<base>/i/<sub>#<token> (universal link), the scheme
    /// medtracker://i/<sub>#<token>, or anything parse() accepts. The add-device
    /// hand-off https://<base>/d/<sub>#<slot>.<TK> (and medtracker://d/…, bd
    /// med-r1j2.7) becomes https://<sub>.<base>/claim#<slot>.<TK>. nil otherwise.
    static func parseInvite(_ raw: String, base: String) -> URL? {
        let base = base.lowercased()
        let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !base.isEmpty, let parts = URLComponents(string: line) else { return nil }
        let scheme = parts.scheme?.lowercased(), host = parts.host?.lowercased()
        let landing = scheme == "https" && host == base && parts.port == nil
        let custom = scheme == "medtracker" && (host == "i" || host == "d")
        guard landing || custom else { return parse(raw, base: base) }
        // Landing path "/i/<sub>" or "/d/<sub>"; the scheme's host is the kind,
        // so its path is "/<sub>". RAW path and fragment (no percent-decoding):
        // sub ^[a-z0-9-]+$ after lowercasing; an invite token ^[0-9a-f]+$ (the
        // server's hex claim token, cloudserver.NewClaimToken), a hand-off code
        // ^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$ (<slot>.<TK>, web/cloud/js/transfer.js).
        // Twin: Android AccountUrl.parseInvite, web InviteSheet.parse.
        let path = parts.percentEncodedPath
        let kind = custom ? host ?? "" : (path.hasPrefix("/d/") ? "d" : "i")
        let prefix = landing ? "/\(kind)/" : "/"
        let sub = path.hasPrefix(prefix) ? String(path.dropFirst(prefix.count)).lowercased() : ""
        let tok = parts.percentEncodedFragment ?? ""
        let tokOK = kind == "d" ? isHandoffCode(tok)
            : !tok.isEmpty && tok.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) })
        guard parts.user == nil, parts.port == nil, parts.password == nil, parts.query == nil,
              !sub.isEmpty, sub.allSatisfy({ ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }),
              tokOK
        else { return nil }
        return parse(kind == "d" ? "https://\(sub).\(base)/claim#\(tok)" : "https://\(sub).\(base)/#claim=\(tok)", base: base)
    }

    /// <slot>.<TK>: two non-empty base64url runs joined by one dot.
    private static func isHandoffCode(_ s: String) -> Bool {
        let runs = s.split(separator: ".", omittingEmptySubsequences: false)
        return runs.count == 2 && runs.allSatisfy { run in
            !run.isEmpty && run.unicodeScalars.allSatisfy {
                $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-")
            }
        }
    }

    /// The server's own "no such account" 404 (bd med-w6gx.22, twin of Android's
    /// AccountUrl.accountGone): cmd/cloud marks it with X-Account-Gone: 1
    /// (internal/cloudserver/router.go). A bare 404 — a proxy's during a
    /// redeploy, an older server — is not proof the account is gone.
    static func accountGone(_ status: Int, _ headers: [AnyHashable: Any]) -> Bool {
        status == 404 && headers.contains { h in
            (h.key as? String)?.caseInsensitiveCompare("X-Account-Gone") == .orderedSame
                && (h.value as? String)?.trimmingCharacters(in: .whitespaces) == "1"
        }
    }

    /// Exactly one DNS label under base: what the webcredentials wildcard and
    /// the WKAppBoundDomains entry cover.
    static func isAccountHost(_ host: String, base: String) -> Bool {
        guard !base.isEmpty, host.hasSuffix("." + base) else { return false }
        let label = host.dropLast(base.count + 1)
        return !label.isEmpty && !label.contains(".")
    }
}

/// The pending-invite slot (bd med-ta2n.11, contract med-ta2n.7 §5): the last
/// invite the app was opened with, as its claim URL, persisted until the page
/// consumes it (local.leave/account.leave {url}) or drops it (invite.clear).
/// Newest wins; the shell never expires it — staleness is the web's call.
enum InviteSlot {
    static let key = "wgPendingInvite"

    /// invite.pending's reply: {url, receivedAt (epoch ms)}, or nil when empty.
    static func pending(_ defaults: UserDefaults = .standard) -> [String: Any]? {
        guard let slot = defaults.dictionary(forKey: key), let url = slot["url"] as? String,
              let at = (slot["receivedAt"] as? NSNumber)?.int64Value else { return nil }
        return ["url": url, "receivedAt": at]
    }

    static func store(_ url: URL, at: Date = Date(), _ defaults: UserDefaults = .standard) {
        defaults.set(["url": url.absoluteString, "receivedAt": Int64(at.timeIntervalSince1970 * 1000)], forKey: key)
    }

    static func clear(_ defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: key)
    }
}

/// "Join and erase" (bd med-r1j2.7, AD9; twin of Android med-r1j2.8): the
/// erase local.leave {url, erase: true} asked for, held for that claim URL's
/// host until the joined account's unlocked boot sends local.erase
/// (cloud-boot.js finishJoinErase). It lives only as long as the add-device
/// code (the transfer slot's 10-minute TTL), counted again from a failed wipe
/// (settle, bd med-4kmt.26), and is dropped on entering local
/// mode, on opening any account and once used: a later unlock never erases.
/// Run out, it stays held, only to answer `expired` instead of done.
enum JoinErase {
    static let key = "wgJoinErase"
    static let ttl: TimeInterval = 10 * 60

    static func remember(_ host: String, at: Date = Date(), _ defaults: UserDefaults = .standard) {
        defaults.set(["host": host, "at": at.timeIntervalSince1970], forKey: key)
    }

    /// Whether an intent for `host` is held, its time run out or not. `stamp`
    /// (from stamp()): only that same intent, not one remembered again since.
    static func held(_ host: String?, stamp: Double? = nil, _ defaults: UserDefaults = .standard) -> Bool {
        guard let host, let since = self.stamp(defaults) else { return false }
        return defaults.dictionary(forKey: key)?["host"] as? String == host && (stamp == nil || stamp == since)
    }

    /// Whether local.erase may wipe now, `host` being the open account. A clock
    /// set back to before the remember never counts. `stamp`: as in held().
    static func due(_ host: String?, stamp: Double? = nil, at: Date = Date(), _ defaults: UserDefaults = .standard) -> Bool {
        guard held(host, stamp: stamp, defaults), let since = self.stamp(defaults) else { return false }
        let age = at.timeIntervalSince1970 - since
        return age >= 0 && age < ttl
    }

    /// local.erase's error when it did not wipe: an erase asked for here and
    /// not done is never answered as done (bd med-4kmt.26; Android's twin text,
    /// med-4kmt.25). nil: nothing was asked for, the answer stays true.
    static func refusal(_ host: String?, stamp: Double? = nil, _ defaults: UserDefaults = .standard) -> String? {
        held(host, stamp: stamp, defaults) ? "erase expired" : nil
    }

    /// How a wipe that began for `host`'s intent `stamp` ends (bd med-4kmt.26):
    /// updates the intent, returns whether to clean up the erased vault's
    /// native share, and local.erase's error (nil = true). `left`: 0 wiped,
    /// nil cancelled before the delete, else failed; `here`: the shell still
    /// has that account open. After a switch or with a newer intent nothing is
    /// touched.
    static func settle(_ left: Int?, _ host: String, stamp: Double, here: Bool, at: Date = Date(),
                       _ defaults: UserDefaults = .standard) -> (cleanUp: Bool, error: String?) {
        let ours = here && held(host, stamp: stamp, defaults)
        guard let left else { return (false, ours ? refusal(host, stamp: stamp, defaults) : nil) }
        if left == 0 {
            // Spent, also when the time ran out during the wipe: the records are
            // gone, and no later call would finish the cleanup.
            if ours { clear(defaults) }
            return (ours, nil)
        }
        // The 10 minutes count from this failure. Only while still due, so a
        // wipe that iOS suspended for hours does not revive its intent.
        if ours, due(host, stamp: stamp, at: at, defaults) { remember(host, at: at, defaults) }
        return (false, "erase failed")
    }

    /// The held intent's identity (its remember time), or nil.
    static func stamp(_ defaults: UserDefaults = .standard) -> Double? {
        (defaults.dictionary(forKey: key)?["at"] as? NSNumber)?.doubleValue
    }

    static func clear(_ defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: key)
    }
}
