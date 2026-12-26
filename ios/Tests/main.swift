// Self-check for AccountURL, LocalOrigin/LocalApp, LocalLock, ReminderPath, Move, LocalState, Diag, BasePost and Push, run by .github/workflows/ios.yml:
//   swiftc -D DEBUG App/AccountURL.swift App/LocalOrigin.swift App/LocalApp.swift App/LocalLock.swift App/ReminderPath.swift App/Move.swift App/LocalState.swiftApp/Diag.swift App/BasePost.swift App/Push.swift Tests/main.swift -o <bin> && <bin>
// Not part of the app target (project.yml sources only App/).
import Foundation

// `<bin> local-state-kill <file>`, started by the LocalState check below: the
// app, killed the moment local.state has answered.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "local-state-kill" {
    precondition(LocalState(file: URL(fileURLWithPath: CommandLine.arguments[2])).handle(["set": "lost"]).1 == nil)
    kill(getpid(), SIGKILL)
}
// `<bin> lock-kill <file>`, started by the LockStore check: the same for the
// App lock row's "on".
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "lock-kill" {
    let defaults = UserDefaults(suiteName: "wg-lock-kill-\(getpid())")!
    precondition(LockStore(file: URL(fileURLWithPath: CommandLine.arguments[2]), defaults: defaults).set(true))
    kill(getpid(), SIGKILL)
}

let base = "app.example.com"

func check(_ input: String, _ want: String?, base: String = base) {
    let got = AccountURL.parse(input, base: base)?.absoluteString
    precondition(got == want, "\(input.debugDescription): got \(got ?? "nil"), want \(want ?? "nil")")
}

check("https://abc.app.example.com/#claim=TOKEN", "https://abc.app.example.com/#claim=TOKEN")
check("https://abc.app.example.com/claim#slot.tk", "https://abc.app.example.com/claim#slot.tk")
check("abc.app.example.com", "https://abc.app.example.com/")
check("  https://ABC.App.Example.com  ", "https://abc.app.example.com/")
check("https://abc.app.example.com\nacct-123\nABCD-EFGH-JKMN", "https://abc.app.example.com/") // Emergency Kit QR
check("", nil)
check("http://abc.app.example.com/", nil)
check("https://app.example.com/", nil)
check("https://a.b.app.example.com/", nil)
check("https://evilapp.example.com/", nil)
check("https://abc.app.example.com.evil.com/", nil)
check("https://u:p@abc.app.example.com/", nil)
check("https://abc.app.example.com:8443/", nil)
check("javascript:alert(1)", nil)
check("https://abc.app.example.com/", nil, base: "")
// accountGone (bd med-w6gx.22): only the server's marked 404, header name in any case.
precondition(AccountURL.accountGone(404, ["X-Account-Gone": "1"]))
precondition(AccountURL.accountGone(404, ["x-account-gone": " 1 "]))
precondition(!AccountURL.accountGone(404, ["X-Account-Gone": "0"]))
precondition(!AccountURL.accountGone(503, ["X-Account-Gone": "1"]))
precondition(!AccountURL.accountGone(404, [:]))
// parseInvite (bd med-ta2n.11): landing and scheme forms → the claim URL; the old forms still pass.
// Shared vectors: [input, want ("" = rejected)], base "app.example.com". Android's
// AccountUrl.parseInvite test pins the same list (contract med-ta2n.7 §5).
let inviteVectors: [(String, String)] = [
    ("https://app.example.com/i/abc#0a1b2c", "https://abc.app.example.com/#claim=0a1b2c"),
    ("https://APP.example.com/i/ABC#0a1b2c", "https://abc.app.example.com/#claim=0a1b2c"),
    ("medtracker://i/abc#0a1b2c", "https://abc.app.example.com/#claim=0a1b2c"),
    ("MedTracker://I/abc#0a1b2c", "https://abc.app.example.com/#claim=0a1b2c"),
    ("medtracker://i/my-sub-9#00ff", "https://my-sub-9.app.example.com/#claim=00ff"),
    ("https://abc.app.example.com/#claim=0a1b2c", "https://abc.app.example.com/#claim=0a1b2c"),
    ("https://abc.app.example.com/#claim=0a1b2c&kit=1", "https://abc.app.example.com/#claim=0a1b2c&kit=1"),
    ("abc.app.example.com", "https://abc.app.example.com/"),
    ("https://app.example.com/i/abc", ""), // no token
    ("https://app.example.com/i/abc#", ""), // empty token
    ("https://app.example.com/i/#0a1b2c", ""), // no sub
    ("https://app.example.com/i/a/b#0a1b2c", ""),
    ("https://app.example.com/i/a.b#0a1b2c", ""),
    ("https://app.example.com/i/a_b#0a1b2c", ""),
    ("https://app.example.com/i/%61bc#0a1b2c", ""), // raw path: no percent-decoding
    ("https://app.example.com/i/abc#%30a1b", ""), // raw fragment
    ("https://app.example.com/i/abc#0A1B2C", ""), // token is lowercase hex
    ("https://app.example.com/i/abc#0a1g", ""),
    ("https://app.example.com/i/abc#0a-1b", ""),
    ("https://app.example.com/i/abc#0a1b&kit=1", ""),
    ("https://app.example.com/i/abc?x=1#0a1b2c", ""),
    ("https://app.example.com/i/abc?#0a1b2c", ""),
    ("https://app.example.com:8443/i/abc#0a1b2c", ""),
    ("https://u@app.example.com/i/abc#0a1b2c", ""),
    ("https://u:p@app.example.com/i/abc#0a1b2c", ""),
    ("http://app.example.com/i/abc#0a1b2c", ""),
    ("https://evil.com/i/abc#0a1b2c", ""),
    ("https://app.example.com.evil.com/i/abc#0a1b2c", ""),
    ("https://evilapp.example.com/i/abc#0a1b2c", ""),
    ("https://app.example.com/x/abc#0a1b2c", ""),
    ("medtracker://x/abc#0a1b2c", ""),
    ("medtracker://i/abc", ""),
    ("medtracker://i/#0a1b2c", ""),
    ("medtracker://i/a/b#0a1b2c", ""),
    ("medtracker://i:1/abc#0a1b2c", ""),
    ("medtracker://u@i/abc#0a1b2c", ""),
    ("medtracker://i/abc?x=1#0a1b2c", ""),
    ("otherapp://i/abc#0a1b2c", ""),
    ("wgapp://local/", ""),
    ("", ""),
    // The add-device hand-off (bd med-r1j2.7, web med-r1j2.4): /d/<sub>#<slot>.<TK> → /claim#<slot>.<TK>.
    ("https://app.example.com/d/abc#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA", "https://abc.app.example.com/claim#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA"),
    ("https://APP.example.com/d/ABC#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA", "https://abc.app.example.com/claim#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA"),
    ("medtracker://d/abc#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA", "https://abc.app.example.com/claim#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA"),
    ("MedTracker://D/my-sub-9#s.t", "https://my-sub-9.app.example.com/claim#s.t"),
    ("https://abc.app.example.com/claim#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA", "https://abc.app.example.com/claim#AbC_d-1234567890123456.QUJDREVGR0hJSktMTU5PUA"),
    ("https://app.example.com/d/abc", ""), // no code
    ("https://app.example.com/d/abc#", ""),
    ("https://app.example.com/d/abc#nodot", ""),
    ("https://app.example.com/d/abc#a.b.c", ""),
    ("https://app.example.com/d/abc#.b", ""),
    ("https://app.example.com/d/abc#a.", ""),
    ("https://app.example.com/d/abc#a+b.c", ""),
    ("https://app.example.com/d/abc#a%2Eb", ""), // raw fragment
    ("https://app.example.com/d/abc?x=1#s.t", ""),
    ("https://app.example.com/d/abc?#s.t", ""),
    ("https://app.example.com/d/#s.t", ""),
    ("https://app.example.com/d/a.b#s.t", ""),
    ("https://app.example.com/d/a/b#s.t", ""),
    ("https://app.example.com:8443/d/abc#s.t", ""),
    ("https://u@app.example.com/d/abc#s.t", ""),
    ("http://app.example.com/d/abc#s.t", ""),
    ("https://evil.com/d/abc#s.t", ""),
    ("https://app.example.com.evil.com/d/abc#s.t", ""),
    ("https://evilapp.example.com/d/abc#s.t", ""),
    ("https://app.example.com/i/abc#s.t", ""), // an invite token stays hex
    ("https://app.example.com/d/abc#0a1b2c", ""), // a hex invite token is no hand-off code
    ("medtracker://d/abc", ""),
    ("medtracker://d/abc?x=1#s.t", ""),
    ("medtracker://d:1/abc#s.t", ""),
    ("medtracker://u@d/abc#s.t", ""),
    ("medtracker://d/a/b#s.t", ""),
]
for (input, want) in inviteVectors {
    let got = AccountURL.parseInvite(input, base: base)?.absoluteString ?? ""
    precondition(got == want, "invite \(input.debugDescription): got \(got.debugDescription), want \(want.debugDescription)")
}
precondition(AccountURL.parseInvite("https://app.example.com/i/abc#0a1b2c", base: "") == nil)
let claim = "https://abc.app.example.com/#claim=0a1b2c"

// InviteSlot: empty, store, newest wins, clear.
let slotDefaults = UserDefaults(suiteName: "wg-invite-slot-test")!
slotDefaults.removePersistentDomain(forName: "wg-invite-slot-test")
precondition(InviteSlot.pending(slotDefaults) == nil)
InviteSlot.store(URL(string: claim)!, at: Date(timeIntervalSince1970: 1_700_000_000), slotDefaults)
InviteSlot.store(URL(string: "https://xyz.app.example.com/#claim=ff")!, at: Date(timeIntervalSince1970: 1_700_000_001.5), slotDefaults)
let slot = InviteSlot.pending(slotDefaults)
precondition(slot?["url"] as? String == "https://xyz.app.example.com/#claim=ff", "\(String(describing: slot))")
precondition(slot?["receivedAt"] as? Int64 == 1_700_000_001_500, "\(String(describing: slot))")
precondition(JSONSerialization.isValidJSONObject(slot!))
InviteSlot.clear(slotDefaults)
precondition(InviteSlot.pending(slotDefaults) == nil)
slotDefaults.removePersistentDomain(forName: "wg-invite-slot-test")

// JoinErase (bd med-r1j2.7): only the remembered host, only within the code's 10 minutes.
let eraseDefaults = UserDefaults(suiteName: "wg-join-erase-test")!
eraseDefaults.removePersistentDomain(forName: "wg-join-erase-test")
let t0 = Date(timeIntervalSince1970: 1_700_000_000)
precondition(!JoinErase.due("abc.app.example.com", at: t0, eraseDefaults), "nothing remembered")
JoinErase.remember("abc.app.example.com", at: t0, eraseDefaults)
precondition(JoinErase.due("abc.app.example.com", at: t0, eraseDefaults))
precondition(JoinErase.due("abc.app.example.com", at: t0 + 9 * 60, eraseDefaults))
precondition(!JoinErase.due("abc.app.example.com", at: t0 + 10 * 60, eraseDefaults), "expired with the code")
precondition(!JoinErase.due("abc.app.example.com", at: t0 - 1, eraseDefaults), "clock set back")
precondition(!JoinErase.due("xyz.app.example.com", at: t0, eraseDefaults), "another account")
precondition(!JoinErase.due(nil, at: t0, eraseDefaults))
// local.erase re-checks the intent it started with: a newer one (or none) stops it.
let held = JoinErase.stamp(eraseDefaults)
precondition(held == t0.timeIntervalSince1970)
precondition(JoinErase.due("abc.app.example.com", stamp: held, at: t0 + 60, eraseDefaults))
JoinErase.remember("abc.app.example.com", at: t0 + 30, eraseDefaults)
precondition(!JoinErase.due("abc.app.example.com", stamp: held, at: t0 + 60, eraseDefaults), "a newer intent")
precondition(!JoinErase.due("abc.app.example.com", stamp: held, at: t0 + 11 * 60, eraseDefaults), "expired mid-wipe")
JoinErase.clear(eraseDefaults)
precondition(JoinErase.stamp(eraseDefaults) == nil)
precondition(!JoinErase.due("abc.app.example.com", stamp: held, at: t0 + 60, eraseDefaults), "cancelled mid-wipe")
JoinErase.remember("abc.app.example.com", at: t0, eraseDefaults)
JoinErase.clear(eraseDefaults)
precondition(!JoinErase.due("abc.app.example.com", at: t0, eraseDefaults), "cleared")
// Nothing erased is never answered as done (bd med-4kmt.26); refusal nil = local.erase answers true.
precondition(JoinErase.refusal("abc.app.example.com", eraseDefaults) == nil, "nothing was asked for")
precondition(!JoinErase.held("abc.app.example.com", eraseDefaults))
JoinErase.remember("abc.app.example.com", at: t0, eraseDefaults)
for _ in 1...2 { // a second Try again gets the same answer
    precondition(!JoinErase.due("abc.app.example.com", at: t0 + 11 * 60, eraseDefaults), "expired")
    precondition(JoinErase.refusal("abc.app.example.com", eraseDefaults) == "erase expired", "asked for and not done")
    precondition(JoinErase.stamp(eraseDefaults) == t0.timeIntervalSince1970, "still held, its time unchanged")
}
precondition(JoinErase.refusal("xyz.app.example.com", eraseDefaults) == nil, "another account")
precondition(JoinErase.refusal(nil, eraseDefaults) == nil)
// settle: how a wipe that began for the leave's intent (t0) ends, `minutes` after the leave.
let leaveStamp = t0.timeIntervalSince1970
func settle(_ left: Int?, _ minutes: Double, here: Bool = true) -> (cleanUp: Bool, error: String?) {
    JoinErase.settle(left, "abc.app.example.com", stamp: leaveStamp, here: here, at: t0 + minutes * 60, eraseDefaults)
}
// Failed while due: the 10 minutes count from the failure.
precondition(settle(2, 9) == (false, "erase failed"))
precondition(JoinErase.due("abc.app.example.com", at: t0 + 11 * 60, eraseDefaults), "11 minutes after the leave, 2 after the failure")
precondition(!JoinErase.due("abc.app.example.com", at: t0 + 19 * 60, eraseDefaults), "10 minutes after the failure")
// That newer intent is not the old wipe's: nothing is spent, cleaned up or stamped again.
let newer = JoinErase.stamp(eraseDefaults)
for left in [0, 2, nil] {
    precondition(settle(left, 9.5) == (false, left == 2 ? "erase failed" : nil), "a newer intent, left \(String(describing: left))")
    precondition(JoinErase.stamp(eraseDefaults) == newer, "the newer intent stays, left \(String(describing: left))")
}
// Failed after the time ran out, or with the clock set back before the leave: no new time.
JoinErase.remember("abc.app.example.com", at: t0, eraseDefaults)
for minutes in [10.0, 180, -1] {
    precondition(settle(-1, minutes) == (false, "erase failed"))
    precondition(settle(nil, minutes) == (false, "erase expired"), "cancelled: nothing erased is not done")
    precondition(JoinErase.stamp(eraseDefaults) == leaveStamp, "an old intent is not revived")
}
// Another account open meanwhile: nothing is touched.
precondition(settle(0, 1, here: false) == (false, nil))
precondition(settle(nil, 1, here: false) == (false, nil))
precondition(settle(2, 1, here: false) == (false, "erase failed"))
precondition(JoinErase.stamp(eraseDefaults) == leaveStamp)
// Wiped, in time or not: spent, and the native share is cleaned up, once.
for minutes in [1.0, 180, -1] {
    JoinErase.remember("abc.app.example.com", at: t0, eraseDefaults)
    precondition(settle(0, minutes) == (true, nil), "wiped after \(minutes) minutes")
    precondition(!JoinErase.held("abc.app.example.com", eraseDefaults), "spent")
    precondition(settle(0, minutes) == (false, nil), "back in local mode (intent dropped): no cleanup")
}
eraseDefaults.removePersistentDomain(forName: "wg-join-erase-test")
print("AccountURL: ok")

// LocalOrigin (bd med-o7zq.4): request routing, CSP, the bridge's host list.
func route(_ path: String, _ want: String?) {
    let got = LocalOrigin.file(for: path)
    precondition(got == want, "\(path): got \(got ?? "nil"), want \(want ?? "nil")")
}
route("/", "index.html")
route("", "index.html") // wgapp://local without the slash
precondition(LocalOrigin.mime(LocalOrigin.file(for: "")!).hasPrefix("text/html"))
route("/static/js/core/utils.js", "static/js/core/utils.js")
route("/domain/bp.js", "domain/bp.js")
route("/js/apishim.js", "cloud/js/apishim.js")
route("/vendor/qrcode.mjs", "cloud/vendor/qrcode.mjs")
route("/index.html", "cloud/index.html") // as on an account host: "/" is the app document
route("/static/../../etc/passwd", nil)
route("/./js/a.js", nil)
route("/static/", nil)
route("relative.js", nil)

let csp = LocalOrigin.csp(["api.openai.com"])
precondition(csp.contains("connect-src 'self' https://api.openai.com wss://api.openai.com;"), csp)
precondition(!csp.contains("https:;") && !csp.contains("https: ") && !csp.contains("wss:;") && !csp.contains("wss: "), "wildcard in \(csp)")
precondition(LocalOrigin.csp([]).contains("connect-src 'self';"))
precondition(csp.contains("script-src 'self';") && csp.contains("object-src 'none'"))

precondition(LocalOrigin.validHosts(["api.openai.com", "api.anthropic.com"]) == ["api.openai.com", "api.anthropic.com"])
precondition(LocalOrigin.validHosts([String]()) == [])
for bad: Any? in [nil, "api.openai.com", [1], ["API.openai.com"], ["a.com b.com"], ["https://a.com"], ["a.com:443"],
                   ["a.com/x"], [".a.com"], ["a.com."], ["a..com"], ["-a.com"], ["*.a.com"], [""], ["[::1]"],
                   Array(repeating: "a.com", count: LocalOrigin.maxHosts + 1)] {
    precondition(LocalOrigin.validHosts(bad) == nil, "accepted \(String(describing: bad))")
}

let defaults = UserDefaults(suiteName: "wg-tests-\(UUID().uuidString)")!
let first = LocalOrigin.setEgressHosts(["hosts": ["api.openai.com"]], defaults: defaults)
precondition((first.0 as? [String: Bool])?["changed"] == true && first.1 == nil)
precondition((LocalOrigin.setEgressHosts(["hosts": ["api.openai.com"]], defaults: defaults).0 as? [String: Bool])?["changed"] == false)
let rejected = LocalOrigin.setEgressHosts(["hosts": ["evil.com 'unsafe-inline'"]], defaults: defaults)
precondition(rejected.0 == nil && rejected.1 != nil)
precondition(defaults.array(forKey: LocalOrigin.hostsKey) as? [String] == ["api.openai.com"], "a rejected list must not replace the stored one")

precondition(LocalOrigin.mime("/js/a.js").hasPrefix("text/javascript") && LocalOrigin.mime("/vendor/q.mjs").hasPrefix("text/javascript"))
precondition(LocalOrigin.mime("/static/fonts/x.woff2") == "font/woff2")
// Visual QA scene (bd med-y5xx.2): compiled with -D DEBUG, like the Debug app.
precondition(LocalOrigin.qaHome(scene: "food-add-sheet-keyboard")?.absoluteString == "wgapp://local/?qa=food-add-sheet-keyboard")
precondition(LocalOrigin.qaHome(scene: "today")?.host == LocalOrigin.host)
for bad: String? in [nil, "", "Today", "a b", "a&b=c", "a#b", "../x", "x/y", String(repeating: "a", count: 65)] {
    precondition(LocalOrigin.qaHome(scene: bad) == nil, "accepted \(String(describing: bad))")
}
print("LocalOrigin: ok")

// LocalApp's real response builder: the metadata must describe the CSP of
// this navigation, not the mutable native mirror a later bridge call sees.
MainActor.assumeIsolated {
    let suite = "wg-local-response-\(UUID().uuidString)"
    let mirror = UserDefaults(suiteName: suite)!
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(suite, isDirectory: true)
    try! FileManager.default.createDirectory(at: root.appendingPathComponent("static/js"), withIntermediateDirectories: true)
    defer {
        mirror.removePersistentDomain(forName: suite)
        try? FileManager.default.removeItem(at: root)
    }
    let document = "<!DOCTYPE html><html><head><title>Local app</title></head><body>Existing app</body></html>"
    try! Data(document.utf8).write(to: root.appendingPathComponent("index.html"))
    let asset = Data("console.log('asset');".utf8)
    try! asset.write(to: root.appendingPathComponent("static/js/app.js"))
    let loader = LocalApp(root: root, defaults: mirror)

    @MainActor func served(_ url: String = "wgapp://local/") -> (response: HTTPURLResponse, body: Data) {
        loader.response(for: URL(string: url)!)!
    }
    func origins(_ response: (response: HTTPURLResponse, body: Data)) -> [String] {
        let html = String(decoding: response.body, as: UTF8.self)
        let prefix = "<meta name=\"medtracker-connect-origins\" content=\""
        precondition(html.components(separatedBy: prefix).count == 2, "exactly one metadata element")
        let attribute = html.components(separatedBy: prefix)[1].components(separatedBy: "\"")[0]
        let json = attribute.replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&#39;", with: "'").replacingOccurrences(of: "&amp;", with: "&")
        let emitted = try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [String]
        let policy = response.response.value(forHTTPHeaderField: "Content-Security-Policy")!
        let connect = policy.components(separatedBy: ";").first { $0.trimmingCharacters(in: .whitespaces).hasPrefix("connect-src ") }!
        let admitted = connect.split(separator: " ").map(String.init).filter { $0.hasPrefix("https://") }
        precondition(emitted == admitted, "metadata \(emitted) differs from response CSP \(policy)")
        precondition(!emitted.contains("'self'") && !emitted.contains { $0.hasPrefix("wss:") })
        precondition(response.response.statusCode == 200)
        precondition(response.response.value(forHTTPHeaderField: "Content-Type") == "text/html; charset=utf-8")
        precondition(response.response.value(forHTTPHeaderField: "Cache-Control") == "no-store")
        precondition(response.response.value(forHTTPHeaderField: "X-Content-Type-Options") == "nosniff")
        precondition(html.contains("<title>Local app</title>") && html.contains("<body>Existing app</body>"))
        return emitted
    }

    for hosts in [[], ["api.openai.com"], ["api.openai.com", "api.anthropic.com"]] {
        mirror.set(hosts, forKey: LocalOrigin.hostsKey)
        precondition(origins(served()) == hosts.map { "https://" + $0 })
    }
    let captured = served()
    let capturedBody = captured.body
    mirror.set(["api.example.com"], forKey: LocalOrigin.hostsKey)
    precondition(origins(captured) == ["https://api.openai.com", "https://api.anthropic.com"])
    precondition(captured.body == capturedBody)
    precondition(origins(served()) == ["https://api.example.com"])
    for invalid: Any in [["api.openai.com", "evil.example\"/><script>bad</script>"], [1], "api.openai.com"] {
        mirror.set(invalid, forKey: LocalOrigin.hostsKey)
        let rejected = served()
        precondition(origins(rejected).isEmpty)
        precondition(rejected.response.value(forHTTPHeaderField: "Content-Security-Policy")!.contains("connect-src 'self';"))
        precondition(!String(decoding: rejected.body, as: UTF8.self).contains("<script>"))
    }
    mirror.removeObject(forKey: LocalOrigin.hostsKey)
    precondition(origins(served()).isEmpty)
    let script = served("wgapp://local/static/js/app.js")
    precondition(script.body == asset && script.response.statusCode == 200)
    precondition(script.response.value(forHTTPHeaderField: "Content-Type") == "text/javascript; charset=utf-8")
    precondition(script.response.value(forHTTPHeaderField: "Cache-Control") == "no-store")
    for missing in ["wgapp://other/", "wgapp://local/missing", "wgapp://local/static/../index.html"] {
        let response = served(missing)
        precondition(response.response.statusCode == 404 && response.body.isEmpty)
        precondition(response.response.value(forHTTPHeaderField: "Content-Type") == "text/plain")
        precondition(response.response.value(forHTTPHeaderField: "Cache-Control") == "no-store")
    }
    print("LocalApp responses: ok")
}

// LocalLock (bd med-o7zq.8): the lock's lifecycle without LocalAuthentication.
var lock = LocalLock(on: true)
precondition(lock.holds(local: true) && !lock.holds(local: false), "cold launch: locked, local mode only")
var attempt = lock.activate(local: true, setting: true)!
precondition(lock.activate(local: true, setting: true) == nil, "the prompt's own inactive -> active must not prompt again")
lock.finish(attempt, .failed, setting: true)
precondition(lock.holds(local: true) && lock.state == .locked && lock.failed, "a failure stays locked, with the note")
precondition(lock.activate(local: true, setting: true) == nil, "no prompt loop after a failure")
attempt = lock.begin()!
lock.finish(attempt, .cancelled, setting: true)
precondition(lock.state == .locked && !lock.failed, "a cancel stays locked, without the note")
attempt = lock.begin()!
precondition(lock.begin() == nil, "one prompt at a time")
lock.background()
let stale = attempt
attempt = lock.activate(local: true, setting: true)!
lock.finish(stale, .failed, setting: true)
precondition(lock.state == .unlocking, "a prompt from before the background must not end the current one")
lock.finish(stale, .ok, setting: true)
precondition(lock.state == .unlocking, "a prompt from before the background must not unlock")
lock.finish(attempt, .ok, setting: true)
precondition(!lock.holds(local: true), "unlocked")
lock.background()
precondition(lock.holds(local: true), "the background locks again")
precondition(lock.activate(local: true, setting: false) != nil && lock.on, "turning off waits for an unlock")
lock.finish(lock.attempt, .ok, setting: false)
precondition(!lock.on && !lock.holds(local: true), "off after the unlock")
lock.background()
precondition(!lock.holds(local: true), "off: the background does not lock")
// bd med-o7zq.51: unlocked, background, switched on in iPhone Settings, return.
attempt = lock.activate(local: true, setting: true)!
precondition(lock.on && lock.holds(local: true), "switched on in iPhone Settings: the return is closed and asks")
precondition(lock.activate(local: true, setting: true) == nil, "one prompt")
lock.finish(attempt, .cancelled, setting: true)
precondition(lock.holds(local: true) && lock.activate(local: true, setting: true) == nil, "a cancel stays locked, no prompt loop")
lock.finish(lock.begin()!, .ok, setting: true)
precondition(lock.on && !lock.holds(local: true), "Unlock opens")
precondition(lock.activate(local: true, setting: true) == nil, "inactive -> active without a background does not ask")
var account = LocalLock(on: false)
precondition(account.activate(local: false, setting: true) == nil && account.on && !account.holds(local: false), "an account never asks")
lock.background()
precondition(lock.activate(local: false, setting: false) == nil && lock.on, "no turning off from an account's mode")
attempt = lock.activate(local: true, setting: true)!
lock.finish(attempt, .notInteractive, setting: true)
precondition(lock.activate(local: true, setting: true) != nil, "not frontmost yet: ask on the next activation")
// Settings → App lock (Shell.setLock): the check's yes applies the choice.
var fresh = LocalLock(on: false)
precondition(try! fresh.confirmed(on: true,since: fresh.attempt) && fresh.on && !fresh.holds(local: true), "on, and the app stays open")
precondition(fresh.activate(local: true, setting: true) == nil, "the check's own inactive -> active does not ask again")
precondition(try! fresh.confirmed(on: false,since: fresh.attempt) && !fresh.on && !fresh.holds(local: true), "off")
// bd med-o7zq.48: check started, background, then the yes. Never open without being asked.
for wasOn in [true, false] {
    for returned in [false, true] { // the yes comes in the background, or only after the return
        var late = LocalLock(on: false)
        if wasOn { _ = try! late.confirmed(on: true, since: late.attempt) }
        let asked = late.attempt
        late.background()
        let prompt = returned ? late.activate(local: true, setting: wasOn) : nil
        precondition((prompt != nil) == (returned && wasOn), "the return asks only with the lock on")
        precondition(try! late.confirmed(on: true, since: asked), "late on: the choice is in force")
        precondition(late.on && late.holds(local: true), "late on (was \(wasOn)): on and closed")
        let next = late.activate(local: true, setting: true)
        precondition((prompt == nil) == (next != nil), "late on: one prompt, not two")
        precondition(late.activate(local: true, setting: true) == nil, "late on: no prompt loop")
        late.finish((prompt ?? next)!, .ok, setting: true)
        precondition(late.on && !late.holds(local: true), "late on: the prompt unlocks")
    }
}
for returned in [false, true] {
    var late = LocalLock(on: false)
    _ = try! late.confirmed(on: true, since: late.attempt)
    let asked = late.attempt
    late.background()
    let prompt = returned ? late.activate(local: true, setting: true) : nil
    precondition(try! !late.confirmed(on: false, since: asked), "late off: not applied")
    precondition(late.on && late.holds(local: true), "late off: still on and closed")
    let next = prompt ?? late.activate(local: true, setting: true)
    late.finish(next!, .ok, setting: true)
    precondition(late.on && !late.holds(local: true), "late off: the prompt unlocks, the lock stays on")
}
// Two lock.set at once: the second yes finds the first applied and changes nothing.
var twice = LocalLock(on: false)
let both = twice.attempt
precondition(try! twice.confirmed(on: true, since: both) && twice.confirmed(on: true, since: both) && !twice.holds(local: true), "on twice")
precondition(try! !twice.confirmed(on: false, since: both) && twice.on, "a stale off does not undo it")
print("LocalLock: ok")

// ReminderPath (bd med-w6gx.20): a tap opens only what sw.js reminderOpenUrl would.
func tap(_ raw: String?, _ want: String) {
    let got = ReminderPath.sanitize(raw)
    precondition(got == want, "\(raw.debugDescription): got \(got), want \(want)")
}
let dose = "/?action=medication_confirm&ids=2%2C5&scheduled=2026-01-01T09%3A00%3A00.000Z" // reminderDeeplink's shape
tap(dose, dose)
tap("/?action=medication_confirm&ids=2,5&scheduled=2026-01-01T09:00:00.000Z",
    "/?action=medication_confirm&ids=2,5&scheduled=2026-01-01T09:00:00.000Z")
tap("/?tab=meds", "/?tab=meds")
tap("/?tab=bp", "/?tab=bp")
tap("/?tab=settings&page=add-device", "/?tab=settings&page=add-device") // the claim push's tap (bd med-r1j2.16)
for bad in [nil, "", "/?", "/", "?tab=meds", "https://evil.com/?tab=meds", "//evil.com/?tab=meds", "/x?tab=meds",
            "/?tab=meds#claim=x", "/?tab=meds#", "/?tab=meds&next=https://evil.com", "/?reminder_action=bp_snooze",
            "/?tab=me\"ds", "/?tab=meds');alert(1)//\n", "javascript:alert(1)"] as [String?] {
    tap(bad, "/?tab=today")
}
precondition(ReminderPath.legacy("meds") == "/?tab=meds" && ReminderPath.legacy("workouts") == "/?tab=workouts")
precondition(ReminderPath.legacy("settings") == "/?tab=today" && ReminderPath.legacy(nil) == "/?tab=today")
precondition(ReminderPath.legacy(42) == "/?tab=today")
print("ReminderPath: ok")

// ReminderTag (bd med-inf4.7, bridge contract v1): row fields, shade cleanup, action queue.
for good in ["s:1767258000", "w:adhoc:abc_1-2", "bp:1", ":", "s:" + String(repeating: "a", count: 62)] {
    precondition(ReminderTag.tag(good) == good, good)
}
for bad in [nil, "", "s:" + String(repeating: "a", count: 63), "s 1", "s/1", "s:é", "s:1\n", 42,
            "transfer_claimed", String(repeating: "a", count: 64)] as [Any?] { // no ':' (a push kind): never a tag
    precondition(ReminderTag.tag(bad) == nil, "\(String(describing: bad))")
}
let fullRow = ReminderTag.row(["tag": "s:100", "slotUnix": 100, "medIds": ["m1", "m2"], "actions": ["take", "snooze"]])
precondition(fullRow == ReminderTag.Row(tag: "s:100", slotUnix: 100, medIds: ["m1", "m2"], actions: ["take", "snooze"]))
precondition(ReminderTag.row(["fireAtUnix": 1, "body": "x"]) == ReminderTag.Row(), "an old page's row stays plain")
precondition(ReminderTag.row(["tag": "s 1", "slotUnix": 100, "medIds": ["m1"], "actions": ["take"]]) == ReminderTag.Row(),
             "the fields ride only on a valid tag")
let badRow = ReminderTag.row(["tag": "s:1", "slotUnix": 1.5, "medIds": ["m1", String(repeating: "m", count: 65)], "actions": ["delete", 3] as [Any]])
precondition(badRow == ReminderTag.Row(tag: "s:1"), "each invalid field dropped alone")
precondition(ReminderTag.row(["tag": "s:1", "slotUnix": 1e300, "medIds": [7]]) == ReminderTag.Row(tag: "s:1"), "no trap past Int")
precondition(ReminderTag.row(["tag": "s:1", "actions": ["snooze", "take", "snooze", "delete"]]).actions == ["snooze", "take"],
             "actions filtered to take/snooze, as Android")
precondition(ReminderTag.row(["tag": "s:1", "medIds": [String]()]).medIds == [], "as Android: an empty list is kept")
// Request identifiers: unique per row, also for one tag and one second, and never a pending request's (bd med-lc8d).
var usedIDs: Set<String> = ["wg-s:1-100.0-0-local", "wg-3-local"] // as an older build named them
for (tag, at) in [("s:1", 100), ("s:1", 100), ("s:1", 100.5), (nil, 100), (nil, 100), ("s:1", 1e300)] as [(String?, Double)] {
    let id = ReminderTag.identifier(tag, at: at, vault: "local", used: usedIDs)
    precondition(usedIDs.insert(id).inserted, id)
}
precondition(usedIDs.contains("wg-s:1-100.0-2-local") && usedIDs.contains("wg--100.0-1-local"), "\(usedIDs)")
precondition(ReminderTag.openTags(nil) == nil && ReminderTag.openTags("s:1") == nil, "no openTags: no cleanup")
precondition(ReminderTag.openTags([String]()) == [] && ReminderTag.openTags(["s:1", "bad tag", 3, "s:1", "nocolon"] as [Any]) == ["s:1"])
precondition(ReminderTag.row(["tag": "s1", "slotUnix": 1]) == ReminderTag.Row(), "a colon-less tag keeps the row plain")
func delivered(_ id: String, _ tag: String, _ at: Double) -> ReminderTag.Delivered {
    ReminderTag.Delivered(id: id, tag: tag, date: Date(timeIntervalSince1970: 1_000 + at))
}
let shade = [delivered("a1", "s:1", 0), delivered("a2", "s:1", 1800), delivered("b1", "s:2", 0), delivered("c1", "w:x:1", 60)]
// removal set = delivered tags − (row tags ∪ openTags), and the newest per kept tag stays.
precondition(Set(ReminderTag.stale(shade, keep: ["s:1", "w:x:1"])) == ["a1", "b1"])
precondition(Set(ReminderTag.stale(shade, keep: [])) == ["a1", "a2", "b1", "c1"], "nothing open: all tagged go")
precondition(Set(ReminderTag.stale([delivered("a2", "s:1", 1800), delivered("a1", "s:1", 0)], keep: ["s:1"])) == ["a1"], "order-independent")
precondition(ReminderTag.stale([], keep: ["s:1"]).isEmpty)
let queueDefaults = UserDefaults(suiteName: "wg-reminder-tag-check")!
queueDefaults.removePersistentDomain(forName: "wg-reminder-tag-check")
precondition(ReminderTag.actions(queueDefaults, vault: "local").isEmpty, "an empty queue answers []")
queueDefaults.set([["id": "q1", "action": "take"], ["id": "q2", "action": "snooze"]], forKey: ReminderTag.queueKey("local"))
queueDefaults.set([["id": "q1", "action": "take"]], forKey: ReminderTag.queueKey("abc.app.example.com"))
ReminderTag.ack(queueDefaults, vault: "local", ids: ["q1", "zz"])
precondition(ReminderTag.actions(queueDefaults, vault: "local").map { $0["id"] as? String } == ["q2"])
precondition(ReminderTag.actions(queueDefaults, vault: "abc.app.example.com").count == 1, "per vault")
ReminderTag.ack(queueDefaults, vault: "local", ids: "q2") // not an array: no-op
precondition(ReminderTag.actions(queueDefaults, vault: "local").count == 1)
ReminderTag.ack(queueDefaults, vault: "local", ids: ["q2"])
precondition(queueDefaults.object(forKey: ReminderTag.queueKey("local")) == nil, "an emptied queue is removed")
ReminderTag.drop(queueDefaults, vault: "abc.app.example.com")
precondition(ReminderTag.actions(queueDefaults, vault: "abc.app.example.com").isEmpty)
queueDefaults.removePersistentDomain(forName: "wg-reminder-tag-check")
print("ReminderTag: ok")

// Take / Snooze 30 min (bd med-inf4.8): the same cases as Android's NotificationsTest (med-inf4.6).
func med(_ at: Double, tag: String = "s:100", meds: [String] = ["a", "b"]) -> [String: Any] {
    ["fireAtUnix": at, "body": "b", "tag": tag, "slotUnix": 100, "medIds": meds, "actions": ["take", "snooze"]]
}
func pressed(_ action: String, _ at: Int, meds: [String] = ["a", "b"], tag: String = "s:100") -> [String: Any] {
    var p: [String: Any] = ["id": "x", "action": action, "tag": tag, "slotUnix": 100, "medIds": meds, "atUnix": at]
    if action == "snooze" { p["row"] = med(Double(at), tag: tag) }
    return p
}
func times(_ rows: [[String: Any]], _ tag: String = "s:100") -> [Double] {
    rows.filter { $0["tag"] as? String == tag }.map { ($0["fireAtUnix"] as? NSNumber)?.doubleValue ?? -1 }
}
func same(_ a: [[String: Any]], _ b: [[String: Any]]) -> Bool { NSArray(array: a).isEqual(to: b) }
// take drops only rows whose meds lie within the press; another tag is untouched; idempotent.
let takeOut = ReminderTag.edit([med(1000, meds: ["a"]), med(2000), med(3000, meds: ["a", "c"]), med(1000, tag: "s:200")], pressed("take", 900))
precondition(times(takeOut) == [3000] && times(takeOut, "s:200") == [1000], "\(takeOut)")
precondition(same(ReminderTag.edit(takeOut, pressed("take", 900)), takeOut), "re-applying take changes nothing")
// snooze drops rows before +30 min and adds the pressed row once there.
let snoozeOut = ReminderTag.edit([med(1000), med(2000), med(2799), med(4000), med(1500, tag: "s:200")], pressed("snooze", 1000))
precondition(times(snoozeOut) == [4000, 2800] && times(snoozeOut, "s:200") == [1500], "\(snoozeOut)")
precondition((snoozeOut.last?["actions"] as? [String]) == ["take", "snooze"], "the snoozed row keeps its dose and buttons")
precondition(same(ReminderTag.edit(snoozeOut, pressed("snooze", 1000)), snoozeOut), "re-applying snooze changes nothing")
precondition(times(ReminderTag.edit([med(2000), med(4000)], pressed("snooze", 1000))) == [4000, 2800],
             "a schedule without the pressed row (it fired) still gets the one copy")
precondition(same(ReminderTag.edit([med(1), ["fireAtUnix": 1, "body": "plain"]], ["action": "take"]), [med(1), ["fireAtUnix": 1, "body": "plain"]]),
             "a press without a tag edits nothing")
precondition(ReminderTag.edit([["fireAtUnix": 5, "body": "plain"]], pressed("take", 1)).count == 1, "untagged rows are untouched")
// Buttons only on dose rows naming their slot and meds.
precondition(ReminderTag.buttons(ReminderTag.row(med(1))) == ["take", "snooze"])
precondition(ReminderTag.categoryOf(ReminderTag.buttons(ReminderTag.row(med(1)))) == "wg-dose", "a dose row: wg-dose as before")
precondition(ReminderTag.buttons(ReminderTag.row(med(1).merging(["actions": ["snooze", "open"]]) { $1 })) == ["snooze"])
for (what, row) in [("old page: no actions", med(1).filter { $0.key != "actions" }), ("no slotUnix", med(1).filter { $0.key != "slotUnix" }),
                    ("no tag", med(1).filter { $0.key != "tag" }), ("BP", ["fireAtUnix": 1, "body": "b", "tag": "bp:100"])] as [(String, [String: Any])] {
    precondition(ReminderTag.buttons(ReminderTag.row(row)).isEmpty, what)
}
// "take" without medIds: no Take; the category shows Snooze alone.
for row in [med(1).filter { $0.key != "medIds" }, med(1, meds: [])] {
    let b = ReminderTag.buttons(ReminderTag.row(row))
    precondition(b == ["snooze"] && ReminderTag.categoryOf(b) == "wg-snooze", "\(b)")
}
precondition(ReminderTag.titles.map(\.1) == ["Take", "Snooze 30 min", "Skip"], "fixed, name-free titles")
precondition(ReminderTag.categories.prefix(2).map(\.0) == ["wg-dose", "wg-measure"] && ReminderTag.categories[1].1 == ["snooze", "skip"])
// Every category shows exactly the buttons it is chosen for (Argus, Zulip 82905).
for (id, shown) in ReminderTag.categories { precondition(ReminderTag.categoryOf(shown) == id, id) }
precondition(Set(ReminderTag.categories.map(\.0)).count == ReminderTag.categories.count, "unique category ids")
precondition(ReminderTag.categoryOf(["take", "snooze", "skip"]) == nil && ReminderTag.categoryOf(["take", "skip"]) == nil
             && ReminderTag.categoryOf([]) == nil, "Take with Skip, or none: no category")
let skipOnly = ReminderTag.buttons(ReminderTag.row(["tag": "bp:1", "slotUnix": 1, "actions": ["skip"]]))
precondition(skipOnly == ["skip"] && ReminderTag.categoryOf(skipOnly) == "wg-skip", "a Skip-only row shows Skip alone")
// A press on a delivered reminder: only a button it has; the snooze carries the row it brings back.
let info: [AnyHashable: Any] = ["url": "/?tab=today", "vault": "local", "tag": "s:100", "slotUnix": 100, "medIds": ["a"], "actions": ["take", "snooze"]]
let snoozeEntry = ReminderTag.press(info, action: "snooze", title: "T", body: "B", at: 500, id: "id-1")
precondition(snoozeEntry?["atUnix"] as? Int == 500 && (snoozeEntry?["row"] as? [String: Any])?["body"] as? String == "B")
precondition(ReminderTag.press(info, action: "take", title: "T", body: "B", at: 500, id: "id-2")?["row"] == nil)
precondition(ReminderTag.press(info.filter { $0.key != "actions" as AnyHashable }, action: "take", title: "T", body: "B", at: 1, id: "i") == nil,
             "an old page's reminder has no buttons")
precondition(ReminderTag.press(info, action: "delete", title: "T", body: "B", at: 1, id: "i") == nil)

// Snooze 30 min + Skip on BP / weight rows (bd med-inf4.20): the row's actions decide, not the tag.
func measure(_ at: Double, tag: String = "wt:1700000000") -> [String: Any] {
    ["fireAtUnix": at, "title": "T", "body": "b", "tag": tag, "slotUnix": 1_700_000_000, "actions": ["snooze", "skip"]]
}
let measureRow = ReminderTag.row(measure(1))
precondition(measureRow.actions == ["snooze", "skip"] && measureRow.medIds == nil, "skip passes the row filter")
precondition(ReminderTag.buttons(measureRow) == ["snooze", "skip"] && ReminderTag.categoryOf(ReminderTag.buttons(measureRow)) == "wg-measure")
precondition(ReminderTag.buttons(ReminderTag.row(measure(1).filter { $0.key != "slotUnix" })).isEmpty, "no slotUnix: none")
precondition(ReminderTag.buttons(ReminderTag.row(measure(1).merging(["tag": "wt1700000000"]) { $1 })).isEmpty, "colon-less tag: none")
precondition(ReminderTag.buttons(ReminderTag.row(measure(1).merging(["tag": "s:1"]) { $1 })) == ["snooze", "skip"], "not by tag prefix")
// A measure press: tag, medIds [], no row for skip; take refused.
let measureInfo: [AnyHashable: Any] = ["url": "/?tab=health", "vault": "local", "tag": "wt:1700000000", "slotUnix": 1_700_000_000,
                                       "actions": ["snooze", "skip"]]
let skipEntry = ReminderTag.press(measureInfo, action: "skip", title: "T", body: "B", at: 500, id: "s-1")
precondition(skipEntry?["tag"] as? String == "wt:1700000000" && (skipEntry?["medIds"] as? [String]) == [] && skipEntry?["row"] == nil)
precondition(ReminderTag.press(measureInfo, action: "take", title: "T", body: "B", at: 500, id: "s-2") == nil, "no Take on a measure row")
precondition(ReminderTag.press(info, action: "skip", title: "T", body: "B", at: 500, id: "s-3") == nil, "no Skip on a dose row")
// skip drops every row of its tag at any time, only that tag; twice = once.
let skipped = ReminderTag.edit([measure(100), measure(5000), measure(99999), measure(100, tag: "bp:1700000000"), med(100)], skipEntry!)
precondition(times(skipped, "wt:1700000000").isEmpty && times(skipped, "bp:1700000000") == [100] && times(skipped) == [100], "\(skipped)")
precondition(same(ReminderTag.edit(skipped, skipEntry!), skipped), "re-applying skip changes nothing")
// An un-acked skip also edits an incoming schedule (schedule() reduces the queue over it).
let incoming = [skipEntry!].reduce([measure(4000), measure(4000, tag: "bp:1")], ReminderTag.edit)
precondition(times(incoming, "wt:1700000000").isEmpty && times(incoming, "bp:1") == [4000])
// Snooze on a measure row: one copy at +30 min with tag, slotUnix, both actions, no medIds; wg-measure again.
let measureSnooze = ReminderTag.press(measureInfo, action: "snooze", title: "T", body: "B", at: 1000, id: "s-4")!
let measureRowCopy = measureSnooze["row"] as? [String: Any]
precondition(measureRowCopy?["medIds"] == nil && (measureSnooze["medIds"] as? [String]) == [], "medIds only when the row had them")
let snoozedMeasure = ReminderTag.edit([measure(1000), measure(2799), measure(4000)], measureSnooze)
precondition(times(snoozedMeasure, "wt:1700000000") == [4000, 2800], "\(snoozedMeasure)")
let measureBack = snoozedMeasure.last!
precondition(measureBack["tag"] as? String == "wt:1700000000" && measureBack["slotUnix"] as? Int == 1_700_000_000
             && (measureBack["actions"] as? [String]) == ["snooze", "skip"])
precondition(ReminderTag.categoryOf(ReminderTag.buttons(ReminderTag.row(measureBack))) == "wg-measure", "the +30 min reminder has the buttons again")
precondition(same(ReminderTag.edit(snoozedMeasure, measureSnooze), snoozedMeasure))
// schedule() replays un-acked presses (bd med-inf4.25): with openTags, a snooze adds its row only while its tag is open.
let heldDose = pressed("snooze", 1000), wt = "wt:1700000000"
let loggedDose = ReminderTag.replay([med(1500, tag: "s:200")], [heldDose], openTags: ["s:200"])
precondition(times(loggedDose).isEmpty && times(loggedDose, "s:200") == [1500], "a logged dose stays gone: \(loggedDose)")
precondition(ReminderTag.replay([], [measureSnooze], openTags: []).isEmpty, "a logged weight stays gone")
for (what, items, press, openTags, tag, want) in [
    ("open dose, no row", [], heldDose, ["s:100"], "s:100", [2800]),
    ("open weight, no row", [], measureSnooze, [wt], wt, [2800]),
    ("only a row, not in openTags", [med(2000), med(4000)], heldDose, [], "s:100", [4000, 2800]),
    ("no openTags: as before", [], heldDose, nil, "s:100", [2800]),
] as [(String, [[String: Any]], [String: Any], Set<String>?, String, [Double])] {
    let out = ReminderTag.replay(items, [press], openTags: openTags)
    precondition(times(out, tag) == want, "\(what): \(out)")
    precondition(same(ReminderTag.replay(out, [press], openTags: openTags), out), "\(what): replaying changes nothing")
}
// "Open" is read before the presses edit the list: a take of one med dropped the only row, the snooze still counts it.
precondition(times(ReminderTag.replay([med(2000, meds: ["a"])], [pressed("take", 900, meds: ["a"]), heldDose], openTags: [])) == [2800])
print("ReminderTag replay: ok")
// The 64-row cut never takes a queued snooze's row (bd med-w6gx.45). A full page: rows at 10_001...10_063, then the lapse notice.
let lapseRow: [String: Any] = ["fireAtUnix": 10_123.0, "body": "lapse"]
let fullPage: [[String: Any]] = (1...63).map { med(Double(10_000 + $0), tag: "s:\($0)") } + [lapseRow]
func cutAfter(_ page: [[String: Any]], _ queue: [[String: Any]], openTags: Set<String>, now: Double = 1100, cap: Int = 64) -> [[String: Any]] {
    ReminderTag.capped(ReminderTag.replay(page, queue, openTags: openTags), page: page, queue: queue, now: now, cap: cap)
}
let heldA = pressed("snooze", 1000, tag: "s:900"), heldB = pressed("snooze", 1050, tag: "s:901")
let oneHeld = cutAfter(fullPage, [heldA], openTags: ["s:900"])
precondition(oneHeld.count == 64 && times(oneHeld, "s:900") == [2800], "the snoozed row stays")
precondition(same(Array(oneHeld.prefix(63)), Array(fullPage.prefix(62)) + [lapseRow]), "only the latest-firing row before the lapse notice goes")
let twoHeld = cutAfter(fullPage, [heldA, heldB], openTags: ["s:900", "s:901"])
precondition(twoHeld.count == 64 && times(twoHeld, "s:900") == [2800] && times(twoHeld, "s:901") == [2850], "both snoozed rows stay")
precondition(same(Array(twoHeld.prefix(62)), Array(fullPage.prefix(61)) + [lapseRow]))
// At the cap or below: the replayed list as is.
precondition(same(cutAfter(fullPage, [], openTags: []), fullPage))
precondition(same(cutAfter(Array(fullPage.suffix(63)), [heldA], openTags: ["s:900"]), Array(fullPage.suffix(63)) + [med(2800, tag: "s:900")]))
// A page row of another tag at the snooze's instant is an ordinary row.
let tied = cutAfter([med(2800, tag: "s:1"), lapseRow], [heldA], openTags: ["s:900"], cap: 2)
precondition(times(tied, "s:1").isEmpty && times(tied, "s:900") == [2800] && same([tied[0]], [lapseRow]), "\(tied)")
// The page already holds the snooze's row (same tag and instant): protected too. Its tag's later repeat is not.
let paged = cutAfter([med(2800, tag: "s:900"), med(9000, tag: "s:900"), lapseRow], [heldA, heldB], openTags: ["s:901"], cap: 3)
precondition(times(paged, "s:900") == [2800] && times(paged, "s:901") == [2850] && paged.count == 3, "\(paged)")
// A snooze already past never rings: it costs no other row its place.
precondition(same(cutAfter(fullPage, [heldA], openTags: ["s:900"], now: 2800), fullPage), "a past snooze goes first")
// More snoozes than droppable rows: never over the cap; the later snooze goes, the lapse notice stays.
let crowded = cutAfter([med(5000, tag: "s:1"), lapseRow], [heldA, heldB], openTags: ["s:900", "s:901"], cap: 2)
precondition(same(crowded, [lapseRow, med(2800, tag: "s:900")]), "\(crowded)")
print("ReminderTag cap: ok")

// Replacing the list (bd med-lc8d): what stays, what may still ring, what a press takes.
func shown(_ item: [String: Any], body: String = "b") -> [String: Any] { item.merging(["vault": "local", "title": "T", "body": body]) { $1 } }
let had = [shown(med(100)), shown(med(200)), shown(med(300)), shown(["fireAtUnix": 400.0])]
let asked = [shown(med(50)), shown(med(300)), shown(med(200), body: "new"), shown(med(100)), shown(["fireAtUnix": 400])]
precondition(ReminderTag.kept(asked, had) == [1: 2, 3: 0, 4: 3], "same instant and content, at any place in the list")
precondition(ReminderTag.kept([had[0], had[0]], [had[0]]) == [0: 0], "one request serves one row")
precondition(ReminderTag.kept([had[0]], [had[0], had[0]]).count == 1, "a double goes")
precondition(ReminderTag.kept([shown(med(100, meds: ["a"]))], had).isEmpty, "other meds: another row")
precondition(ReminderTag.kept([had[3]], [had[3].filter { $0.key != "fireAtUnix" }]).isEmpty, "an older build's untagged row is made anew once")
func ringing(_ info: [String: Any], live: Set<String>? = ["s:100"], _ queue: [[String: Any]] = [], now: Double = 101) -> Bool {
    ReminderTag.ringing(info, vault: "local", live: live, queue: queue, now: now)
}
precondition(ringing(had[0]) && ringing(had[0], live: nil) && ringing(had[3], now: 400), "just due: it stays")
precondition(!ringing(had[0], now: 99) && !ringing(had[0], now: 111), "not due yet, or long past: the page's list decides")
precondition(!ringing(had[0], live: ["s:200"]), "logged in the app: quiet")
precondition(!ringing(had[0], [pressed("take", 90)]) && !ringing(had[0], [pressed("snooze", 90)]), "pressed: quiet")
precondition(!ringing(had[0].merging(["vault": "abc.app.example.com"]) { $1 }) && !ringing(had[0].filter { $0.key != "fireAtUnix" }))
precondition(ReminderTag.pressed(had[0], [pressed("take", 90)]) && !ReminderTag.pressed(had[0], [pressed("take", 90, meds: ["a"])]))
precondition(!ReminderTag.pressed(had[0], [pressed("take", 90, tag: "s:200")]) && !ReminderTag.pressed(had[3], [pressed("take", 90)]))
let snoozeBack = shown(med(2800)) // a snooze's own +30 min copy is not taken by its press
precondition(!ReminderTag.pressed(snoozeBack, [pressed("snooze", 1000)]))
let rings = [had[0], had[1], shown(med(100, tag: "s:200")), had[3]].map { ReminderTag.ring($0, body: "b") }
precondition(Set(rings).count == 4 && !rings.contains(nil) && ReminderTag.ring(["vault": "local"], body: "b") == nil)
print("ReminderTag replace: ok")
// A dose snooze copy still carries its medIds; a dose press carries its tag.
precondition(((snoozeEntry?["row"] as? [String: Any])?["medIds"] as? [String]) == ["a"] && snoozeEntry?["tag"] as? String == "s:100")
// notifications.actions answers the tag, and medIds [] for a measure press.
queueDefaults.set([skipEntry!.merging(["row": ["x": 1]]) { $1 }], forKey: ReminderTag.queueKey("local"))
let measureAnswer = ReminderTag.actions(queueDefaults, vault: "local")
precondition(measureAnswer.count == 1 && Set(measureAnswer[0].keys) == ["id", "action", "tag", "slotUnix", "medIds", "atUnix"]
             && (measureAnswer[0]["medIds"] as? [String]) == [], "\(measureAnswer)")
queueDefaults.removeObject(forKey: ReminderTag.queueKey("local"))
// Queue bound and replace rule.
var q: [[String: Any]] = []
for i in 0..<60 { q = ReminderTag.enqueue(q, pressed("take", i, tag: "s:\(i)")) }
precondition(q.count == ReminderTag.queueCap && q.first?["tag"] as? String == "s:10", "the oldest go first")
q = ReminderTag.enqueue(q, pressed("snooze", 100, tag: "s:20"))
q = ReminderTag.enqueue(q, pressed("take", 101, tag: "s:20"))
precondition(q.filter { $0["tag"] as? String == "s:20" && $0["action"] as? String == "take" }.count == 1 && q.last?["atUnix"] as? Int == 101)
precondition(q.filter { $0["tag"] as? String == "s:20" && $0["action"] as? String == "snooze" }.count == 1, "a snooze of the tag stays")
// notifications.actions answers contract fields of entries with a valid id; the rest leaves storage (Archie, Zulip 80777).
let goodEntry: [String: Any] = ["id": "ok-1", "action": "take", "slotUnix": 1, "medIds": ["m"], "atUnix": 2, "tag": "s:1"]
queueDefaults.set([goodEntry,["action": "take"], "x", ["id": "bad id"], ["id": 7]] as [Any], forKey: ReminderTag.queueKey("local"))
let answered = ReminderTag.actions(queueDefaults, vault: "local")
precondition(answered.count == 1 && Set(answered[0].keys) == ReminderTag.fields && answered[0]["id"] as? String == "ok-1", "\(answered)")
precondition((queueDefaults.array(forKey: ReminderTag.queueKey("local")) as? [[String: Any]])?.map { $0["id"] as? String } == ["ok-1"],
             "the stored queue then holds only the good entry")
queueDefaults.set("not a list", forKey: ReminderTag.queueKey("local"))
precondition(ReminderTag.actions(queueDefaults, vault: "local").isEmpty && queueDefaults.object(forKey: ReminderTag.queueKey("local")) == nil)
precondition(ReminderTag.isID(UUID().uuidString) && !ReminderTag.isID(String(repeating: "a", count: 65)) && !ReminderTag.isID(""))
queueDefaults.removePersistentDomain(forName: "wg-reminder-tag-check")
print("ReminderTag buttons: ok")

// shell.ops (bd med-o7zq.35): per mode, the move ops on their own side.
let localOps = LocalOrigin.ops(local: true), accountOps = LocalOrigin.ops(local: false)
precondition(localOps.contains("move.stash") && !localOps.contains("move.take") && !localOps.contains("move.clear"))
precondition(accountOps.contains("move.take") && accountOps.contains("move.clear") && !accountOps.contains("move.stash"))
precondition(accountOps.contains("account.leave") && !localOps.contains("account.leave"))
precondition(localOps.contains("shell.ops") && accountOps.contains("shell.ops") && localOps == localOps.sorted())
precondition(accountOps.contains("leave.stash") && !accountOps.contains("leave.take") && !accountOps.contains("leave.clear"))
precondition(localOps.contains("leave.take") && localOps.contains("leave.clear") && !localOps.contains("leave.stash"))
// Settings → App lock (bd med-o7zq.39): local mode only, as on Android.
precondition(localOps.contains("lock.status") && localOps.contains("lock.set"))
precondition(!accountOps.contains("lock.status") && !accountOps.contains("lock.set"))
// base.post (bd med-ta2n.26): local only; an account page gets "unsupported: base.post".
precondition(localOps.contains("base.post") && !accountOps.contains("base.post"))
// local.state (bd med-4kmt.6): local only; an account page gets "unsupported: local.state".
precondition(localOps.contains("local.state") && !accountOps.contains("local.state"))
// push.token (bd med-erq1.4): account only; local mode never reports a token.
precondition(accountOps.contains("push.token") && !localOps.contains("push.token"))
precondition(accountOps.contains("local.erase") && localOps.contains("local.erase"), "invite.js probes it in local mode") // bd med-r1j2.7
// bd med-r1j2.18: app.openSettings in both modes; the forget marker on an account page only.
precondition(accountOps.contains("app.openSettings") && localOps.contains("app.openSettings"))
// bd med-w6gx.33: Food exists in both modes, so Gallery's PHPicker does too.
precondition(accountOps.contains("media.pickPhoto") && localOps.contains("media.pickPhoto"))
precondition(accountOps.contains("account.leave.forget") && !localOps.contains("account.leave.forget"))
// bd med-inf4.7: the action queue in both modes (shell.ops is the page's gate for repeats).
for op in ["notifications.actions", "notifications.ackActions"] {
    precondition(accountOps.contains(op) && localOps.contains(op), op)
}
precondition(!accountOps.contains("notifications.qaDelivered"), "the QA probe op is never listed")
print("LocalOrigin.ops: ok")

// account.leave without a url (bd med-r1j2.18): the no-arg and {then: "local"} landings unchanged.
precondition(LocalOrigin.leave([:]) == .invite)
precondition(LocalOrigin.leave(["forget": true]) == .invite) // forget alone: the plain leave already forgets
precondition(LocalOrigin.leave(["then": "local"]) == .local)
precondition(LocalOrigin.leave(["then": "local", "forget": false]) == .local)
precondition(LocalOrigin.leave(["then": "local", "forget": "true"]) == .local) // only a JSON true
precondition(LocalOrigin.leave(["then": "local", "forget": true]) == .forgetLocal)
precondition(LocalOrigin.leave(["then": "account", "forget": true]) == .invite)
print("LocalOrigin.leave: ok")

// local.reset {dropAttest} (bd med-egb3, Archie 4883): only a JSON true drops the key id and the
// attested mark; nothing else. The Keychain trial pass is out of resetAttest's reach by signature
// (no pass parameter, LocalOrigin never imports Security), so a dropAttest leaves it as it was.
let attestDefaults = UserDefaults(suiteName: "wg-test-reset-attest")!
attestDefaults.set("other", forKey: "wgUnrelated")
for args: [String: Any] in [[:], ["dropAttest": false], ["dropAttest": "true"], ["dropAttest": [true]]] {
    attestDefaults.set("kid", forKey: LocalOrigin.attestKeyIdKey)
    attestDefaults.set("kid", forKey: LocalOrigin.attestedKey)
    precondition(!LocalOrigin.resetAttest(args, defaults: attestDefaults), "\(args)")
    precondition(attestDefaults.string(forKey: LocalOrigin.attestKeyIdKey) == "kid" && attestDefaults.string(forKey: LocalOrigin.attestedKey) == "kid", "\(args) dropped")
}
precondition(LocalOrigin.resetAttest(["dropAttest": true], defaults: attestDefaults))
precondition(attestDefaults.string(forKey: LocalOrigin.attestKeyIdKey) == nil && attestDefaults.string(forKey: LocalOrigin.attestedKey) == nil)
precondition(attestDefaults.string(forKey: "wgUnrelated") == "other", "dropAttest touched more than the key")
attestDefaults.removePersistentDomain(forName: "wg-test-reset-attest")
// The erase's delete rides base.post (bd med-egb3).
precondition(LocalOrigin.basePostPaths.contains("/api/attest/delete"))
print("LocalOrigin.resetAttest: ok")

// The shell's own page and getUserMedia (bd med-r1j2.18).
let acct = "abc.app.example.com"
func own(_ scheme: String, _ host: String, port: Int = 0, main: Bool = true, local: Bool, account: String? = "abc.app.example.com") -> Bool {
    LocalOrigin.isOwn(scheme: scheme, host: host, port: port, mainFrame: main, local: local, account: account)
}
// The whole origin, port included (WKSecurityOrigin.port is 0 for the default).
precondition(own("https", acct, port: 443, local: false))
precondition(!own("https", acct, port: 8443, local: false))
precondition(!own("https", acct, port: 80, local: false))
precondition(!own("wgapp", "local", port: 8080, local: true))
precondition(own("https", acct, local: false))
precondition(own("https", "ABC.app.example.com", local: false))
precondition(!own("https", acct, main: false, local: false)) // subframe
precondition(!own("https", "evil.example.com", local: false)) // foreign host
precondition(!own("https", "app.example.com", local: false)) // the base domain is no account page
precondition(!own("https", "xyz.app.example.com", local: false)) // another account
precondition(!own("http", acct, local: false))
precondition(!own("https", acct, local: false, account: nil))
precondition(!own("https", acct, local: true)) // a stored host means nothing in local mode
precondition(own("wgapp", "local", local: true))
precondition(!own("wgapp", "local", main: false, local: true))
precondition(!own("wgapp", "local", local: false))
precondition(!own("wgapp", "other", local: true))
precondition(LocalOrigin.media(cameraOnly: true, own: true) == .grant)
precondition(LocalOrigin.media(cameraOnly: false, own: true) == .prompt) // microphone: WebKit's prompt, as before
precondition(LocalOrigin.media(cameraOnly: true, own: false) == .deny)
precondition(LocalOrigin.media(cameraOnly: false, own: false) == .deny)
print("LocalOrigin.media: ok")

// Push (bd med-erq1.4): the page event, the token encoding, the Diag fingerprint.
for kind in ["inbox-wake", "dry-queue", "transfer_claimed", "token"] {
    let js = Push.event(kind)!
    // Taken only when a listener cancelled it (onWake's receipt).
    precondition(js == "!document.dispatchEvent(new CustomEvent('wg:native-push',{detail:{kind:'\(kind)'},cancelable:true}))", js)
}
for kind in ["", "Inbox-wake", "inbox-wake'", "x');alert(1);('"] { precondition(Push.event(kind) == nil, kind) }
// The claim push's tap opens add-device (sw.js TRANSFER_CLAIMED_NOTIFICATION); other kinds fall to Today.
precondition(Push.path("transfer_claimed") == "/?tab=settings&page=add-device")
precondition(ReminderPath.sanitize(Push.path("transfer_claimed")) == "/?tab=settings&page=add-device")
let noPath: [Any?] = ["inbox-wake", "dry-queue", "token", "transfer-claimed", "", nil, 42]
for kind in noPath { precondition(Push.path(kind) == nil) }
precondition(Push.hex(Data([0x00, 0x0a, 0xff])) == "000aff")
let fp = Push.fingerprint("abcdef0123456789")
precondition(fp.count == 8 && fp != Push.fingerprint("abcdef012345678a"), fp)
precondition(Push.answer > 0 && Push.grace > 0 && Push.answer + Push.grace < 30) // under iOS's background budget
print("Push: ok")

// Move (bd med-o7zq.35): the stash file's lifecycle.
let moveDir = FileManager.default.temporaryDirectory.appendingPathComponent("wg-move-\(UUID().uuidString)")
let move = Move(dir: moveDir)
func failure(_ vault: Any?) -> String? {
    do { try move.stash(vault); return nil } catch { return (error as? Move.Failure)?.message ?? "other" }
}
precondition(!move.exists && (try! move.take()) == nil)
precondition(failure(nil) == "invalid vault" && failure("") == "invalid vault" && failure(42) == "invalid vault")
precondition(failure(String(repeating: "é", count: Move.maxBytes / 2 + 1)) == "too large") // UTF-8 bytes, not characters
precondition(!move.exists)
precondition(failure("{\"v\":1}") == nil && move.exists && (try! move.take()) == "{\"v\":1}")
precondition(failure("{\"v\":2}") == nil && (try! move.take()) == "{\"v\":2}") // replaced; take does not delete
precondition((try! moveDir.resourceValues(forKeys: [.isExcludedFromBackupKey])).isExcludedFromBackup == true)
move.clear()
precondition(!move.exists && (try! move.take()) == nil)
move.clear() // idempotent
// Two stashes on different dirs (move/, leave/; bd med-o7zq.36) are independent.
let leaveStash = Move(dir: FileManager.default.temporaryDirectory.appendingPathComponent("wg-leave-\(UUID().uuidString)"))
try! move.stash("{\"v\":3}")
leaveStash.clear()
precondition(move.exists && (try! move.take()) == "{\"v\":3}")
try! leaveStash.stash("{\"v\":4}")
move.clear()
precondition(!move.exists && leaveStash.exists && (try! leaveStash.take()) == "{\"v\":4}")
leaveStash.clear()
precondition(!leaveStash.exists)
print("Move: ok")

// LocalState (bd med-4kmt.6).
let stateDir = FileManager.default.temporaryDirectory.appendingPathComponent("wg-state-\(UUID().uuidString)")
let stateFile = stateDir.appendingPathComponent("local-state")
let localState = LocalState(file: stateFile)
func stateOp(_ args: [String: Any] = [:]) -> String {
    let (reply, error) = localState.handle(args)
    precondition((reply == nil) != (error == nil))
    return (reply as? [String: String])?["state"] ?? "error: \(error ?? "")"
}
func excluded(_ url: URL) -> Bool? { // a fresh URL: the old one caches its values
    (try? URL(fileURLWithPath: url.path).resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup
}
precondition(stateOp() == "none", "an unset value")
precondition(stateOp(["set": "none"]) == "none" && !FileManager.default.fileExists(atPath: stateFile.path))
for value in ["has-data", "lost", "has-data"] {
    precondition(stateOp(["set": value]) == value && stateOp() == value && LocalState(file: stateFile).handle([:]).1 == nil)
    precondition(excluded(stateFile) == true, "\(value): the file itself is out of the backup") // first write, and each replace
}
for bad in ["", "LOST", "has_data", "none ", 1, true, NSNull(), ["lost"], ["state": "lost"]] as [Any] {
    precondition(stateOp(["set": bad]) == "error: invalid state" && stateOp() == "has-data", "\(bad)")
}
precondition((try! FileManager.default.contentsOfDirectory(atPath: stateDir.path)) == ["local-state"], "no temp file left")
// A write that can't be made: the old value stays, and the state it already has is no write.
precondition(chmod(stateDir.path, 0o500) == 0)
precondition(stateOp(["set": "lost"]) == "error: write failed" && stateOp(["set": "none"]) == "error: write failed" && stateOp() == "has-data")
precondition(stateOp(["set": "has-data"]) == "has-data")
precondition(chmod(stateDir.path, 0o700) == 0)
// There but unreadable is an error, never a false none.
precondition(chmod(stateFile.path, 0) == 0)
precondition(stateOp() == "error: read failed")
precondition(chmod(stateFile.path, 0o600) == 0 && stateOp() == "has-data")
// SIGKILL right after the answer.
for _ in 0..<20 {
    precondition(stateOp(["set": "has-data"]) == "has-data")
    let killed = Process()
    killed.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
    killed.arguments = ["local-state-kill", stateFile.path]
    try! killed.run()
    killed.waitUntilExit()
    precondition(killed.terminationReason == .uncaughtSignal && killed.terminationStatus == SIGKILL)
    precondition(stateOp() == "lost" && excluded(stateFile) == true, "the state did not survive the kill")
}
precondition(stateOp(["set": "none"]) == "none" && stateOp() == "none" && !FileManager.default.fileExists(atPath: stateFile.path))
try! FileManager.default.removeItem(at: stateDir)
precondition(!LocalState.app.file.path.contains("WebKit") && LocalState.app.file.lastPathComponent == "local-state")
print("LocalState: ok")

// LockStore (bd med-o7zq.50): the lock is kept in two places, and is on if either says so.
let lockDir = FileManager.default.temporaryDirectory.appendingPathComponent("wg-lock-\(UUID().uuidString)")
try! FileManager.default.createDirectory(at: lockDir, withIntermediateDirectories: true)
let lockSuite = "wg-lock-\(UUID().uuidString)"
let lockDefaults = UserDefaults(suiteName: lockSuite)!
let lockStore = LockStore(file: lockDir.appendingPathComponent("local-lock"), defaults: lockDefaults)
var lockFile: Bool { FileManager.default.fileExists(atPath: lockStore.file.path) }
var lockKeys: [Bool] { [LocalLock.settingKey, LocalLock.onKey].map(lockDefaults.bool(forKey:)) }
/// The two places as a start finds them; nil = the key is not there.
func lockPlaces(file: Bool, setting: Bool?, on: Bool?) {
    try! CheckedFile.set(file ? "on" : nil, lockStore.file)
    for (key, value) in [(LocalLock.settingKey, setting), (LocalLock.onKey, on)] {
        if let value { lockDefaults.set(value, forKey: key) } else { lockDefaults.removeObject(forKey: key) }
    }
}
/// The app starts: as Shell makes its lock, then the first activation. Returns
/// whether it asked; the owner's yes follows.
func lockStart() -> (lock: LocalLock, asked: Bool) {
    var lock = LocalLock(on: lockStore.load(), store: { lockStore.set($0) })
    func setting() -> Bool { lockDefaults.bool(forKey: LocalLock.settingKey) }
    let prompt = lock.activate(local: true, setting: setting())
    precondition((prompt != nil) == lock.holds(local: true))
    if let prompt { lock.finish(prompt, .ok, setting: setting()) }
    precondition(!lock.holds(local: true), "the owner always gets in")
    return (lock, prompt != nil)
}
func lockWritable(_ yes: Bool) { precondition(chmod(lockDir.path, yes ? 0o700 : 0o500) == 0) }
/// The row's lock.set after the owner's yes: "true", "false" or the error.
func lockRow(_ lock: inout LocalLock, _ on: Bool) -> String {
    do { return "\(try lock.confirmed(on: on, since: lock.attempt))" } catch { return error.localizedDescription }
}

// Never on: nothing is written, nothing asks.
precondition(!lockStart().asked && !lockFile && lockKeys == [false, false])
// On and off, each still so at the next two starts.
var (row, _) = lockStart()
precondition(lockRow(&row, true) == "true" && row.on && lockFile && lockKeys == [true, true] && excluded(lockStore.file) == true)
precondition(lockStart().asked && lockStart().asked)
precondition(lockRow(&row, false) == "true" && !row.on && !lockFile && lockKeys == [false, false])
precondition(!lockStart().asked && !lockStart().asked)
// The write fails (a full phone), switching on: the error, and off before and after a restart.
lockWritable(false)
precondition(lockRow(&row, true) == "not stored" && !row.on && !lockFile && lockKeys == [false, false])
precondition(!lockStart().asked)
// The same with the yes after a background.
let lockAsked = row.attempt
row.background()
do {
    _ = try row.confirmed(on: true, since: lockAsked)
    preconditionFailure("a late yes that could not be stored answered as if it were")
} catch { precondition(!row.on && lockKeys == [false, false]) }
lockWritable(true)
// Switching off: the error, and on before and after a restart; then it works.
precondition(lockRow(&row, true) == "true")
lockWritable(false)
precondition(lockRow(&row, false) == "not stored" && row.on && !row.holds(local: true) && lockFile && lockKeys == [true, true])
var (still, stillAsked) = lockStart()
precondition(stillAsked && still.on)
lockWritable(true)
precondition(lockRow(&still, false) == "true" && !lockStart().asked)
// The update: only the old key is there. The file joins it at the first start,
// or at a later one when that write fails; the lock holds all along.
lockPlaces(file: false, setting: true, on: true)
lockWritable(false)
precondition(lockStart().asked && !lockFile)
lockWritable(true)
precondition(lockStart().asked && lockFile && lockStart().asked)
// UserDefaults lost the lock (nothing there, or the values from before it):
// asked, still on after the unlock, and at the next start.
for before in [nil, false] {
    lockPlaces(file: true, setting: before, on: before)
    precondition(lockStart().asked && lockFile && lockKeys == [true, true] && lockStart().asked)
}
// Killed between any two steps: on. Switching on (file, setting, key) …
for (setting, on) in [(false, false), (true, false), (true, true)] {
    lockPlaces(file: true, setting: setting, on: on)
    precondition(lockStart().asked && lockStart().asked, "on, killed with setting \(setting), key \(on)")
}
// … and off: after the file still on, after the setting asked once more, then off.
lockPlaces(file: false, setting: true, on: true)
precondition(lockStart().asked && lockStart().asked)
lockPlaces(file: false, setting: false, on: true)
precondition(lockStart().asked && !lockStart().asked && !lockFile)
// Switched off in iPhone Settings: one more unlock, then off for good, no loop.
lockPlaces(file: true, setting: false, on: true)
precondition(lockStart().asked && !lockFile && lockKeys == [false, false] && !lockStart().asked)
// The same when the file can't go: on, asked at each start, off once it can.
lockPlaces(file: true, setting: false, on: true)
lockWritable(false)
let kept = lockStart()
precondition(kept.asked && kept.lock.on && lockStart().asked)
lockWritable(true)
precondition(lockStart().asked && !lockStart().asked)
// Switched on in iPhone Settings while the app was closed (bd med-o7zq.51):
// locked before the first activation, asked at this start and the next; also
// without the file. Switched off there again: one more unlock, then off.
for writable in [true, false] {
    lockPlaces(file: false, setting: true, on: false)
    lockWritable(writable)
    precondition(LocalLock(on: lockStore.load()).holds(local: true), "closed before the first page loads")
    precondition(lockFile == writable && lockKeys == [true, true])
    lockPlaces(file: false, setting: true, on: false)
    precondition(lockStart().asked && lockStart().asked)
    lockWritable(true)
    lockDefaults.set(false, forKey: LocalLock.settingKey)
    precondition(lockStart().asked && !lockStart().asked && !lockFile)
}
// The same with the app in the background.
for writable in [true, false] {
    var (open, _) = lockStart()
    open.background()
    lockDefaults.set(true, forKey: LocalLock.settingKey)
    lockWritable(writable)
    precondition(open.activate(local: true, setting: true) != nil && open.holds(local: true))
    precondition(lockFile == writable && lockKeys == [true, true] && lockStart().asked)
    lockWritable(true)
    lockPlaces(file: false, setting: nil, on: nil)
}
// A file that can't be read is still there: on, and the row turns it off.
lockPlaces(file: true, setting: nil, on: nil)
precondition(chmod(lockStore.file.path, 0) == 0)
var (unread, unreadAsked) = lockStart()
precondition(unreadAsked && unread.on && lockRow(&unread, false) == "true" && !lockStart().asked)
// SIGKILL right after the answer "on", with nothing from UserDefaults.
for _ in 0..<20 {
    lockPlaces(file: false, setting: nil, on: nil)
    let killed = Process()
    killed.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
    killed.arguments = ["lock-kill", lockStore.file.path]
    try! killed.run()
    killed.waitUntilExit()
    precondition(killed.terminationReason == .uncaughtSignal && killed.terminationStatus == SIGKILL)
    precondition(lockStart().asked, "the lock did not survive the kill")
}
lockDefaults.removePersistentDomain(forName: lockSuite)
try! FileManager.default.removeItem(at: lockDir)
precondition(!LockStore.app.file.path.contains("WebKit") && LockStore.app.file.lastPathComponent == "local-lock")
print("LockStore: ok")

// Diag (bd med-w6gx.24): redaction and the cap, as Android's DiagTest.
let red = Diag.redact("page https://ABC.app.example.com/unlock rp=abc.app.example.com other=xyz.app.example.com base=app.example.com", base: base)
precondition(!red.lowercased().contains("abc") && !red.contains("xyz") && !red.contains("example"), red)
let subs = red.split(separator: " ").compactMap { w in w.range(of: "<sub-[0-9a-f]{6}>", options: .regularExpression).map { String(w[$0]) } }
precondition(subs.count == 3 && subs[0] == subs[1] && subs[1] != subs[2], red) // same account, same tag; another, another
precondition(red.hasSuffix("base=<base>"), red)
precondition(Diag.redact("abc.app.example.com", base: "") == "abc.app.example.com")
var diagLog = ""
for i in 1...(Diag.cap + 50) { diagLog = Diag.append(diagLog, "line \(i)\nnext", base: base, time: "T") }
let diagLines = diagLog.split(separator: "\n")
precondition(diagLines.count == Diag.cap && diagLines.first == "T line 51 next" && diagLines.last == "T line \(Diag.cap + 50) next")
// diag.read (bd med-vjxz.3): the feedback attachment, advertised in both modes.
precondition(LocalOrigin.ops(local: true).contains("diag.read") && LocalOrigin.ops(local: false).contains("diag.read"))
precondition(Diag.append("", String(repeating: "x", count: 5000), base: base, time: "T").count == Diag.maxLine)
print("Diag: ok")

// BasePost (bd med-ta2n.26, contract med-ta2n.24 A7; twin of Android BasePostTest.kt):
// against a scripted loopback HTTP/1.1 server on raw sockets. Plain http to
// 127.0.0.1: a command-line tool has no ATS; the app only ever builds https://.
signal(SIGPIPE, SIG_IGN)

func loopbackSocket() -> (Int32, Int) {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    precondition(withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) } } == 0)
    precondition(withUnsafeMutablePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) } } == 0)
    return (fd, Int(UInt16(bigEndian: addr.sin_port)))
}

final class Loopback {
    struct Request { let path: String; let headers: [String: String]; let body: Data }
    private let lock = NSLock()
    private var got: [Request] = []
    private var script: (Int32, Request) -> Void = { c, _ in Loopback.write(c, Loopback.raw(200)) }
    private let fd: Int32
    let port: Int

    var requests: [Request] { lock.lock(); defer { lock.unlock() }; return got }
    var root: String { "http://127.0.0.1:\(port)" }
    /// Answers each request: writes to the socket (or stalls); then the server closes it.
    func respond(_ f: @escaping (Int32, Request) -> Void) { lock.lock(); script = f; lock.unlock() }

    init() {
        let s = loopbackSocket()
        fd = s.0
        port = s.1
        precondition(listen(fd, 16) == 0)
        Thread.detachNewThread { [self] in
            while true {
                let c = accept(fd, nil, nil)
                if c < 0 { return }
                Thread.detachNewThread { self.serve(c) }
            }
        }
    }

    private func serve(_ c: Int32) {
        defer { close(c) }
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 65_536)
        let sep = Data("\r\n\r\n".utf8)
        while buf.range(of: sep) == nil {
            let n = read(c, &chunk, chunk.count)
            if n <= 0 { return }
            buf.append(contentsOf: chunk[0..<n])
        }
        let end = buf.range(of: sep)!
        let lines = String(decoding: buf[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        var headers: [String: String] = [:]
        for l in lines.dropFirst() {
            guard let i = l.firstIndex(of: ":") else { continue }
            headers[l[..<i].lowercased()] = l[l.index(after: i)...].trimmingCharacters(in: .whitespaces)
        }
        var body = Data(buf[end.upperBound...])
        let want = Int(headers["content-length"] ?? "0") ?? 0
        while body.count < want {
            let n = read(c, &chunk, chunk.count)
            if n <= 0 { break }
            body.append(contentsOf: chunk[0..<n])
        }
        let req = Request(path: lines[0].split(separator: " ").dropFirst().first.map(String.init) ?? "", headers: headers, body: body)
        lock.lock()
        got.append(req)
        let f = script
        lock.unlock()
        f(c, req)
    }

    static func raw(_ status: Int, _ headers: [String] = [], _ body: Data = Data()) -> Data {
        Data((["HTTP/1.1 \(status) X"] + headers + ["Content-Length: \(body.count)", "Connection: close", "", ""]).joined(separator: "\r\n").utf8) + body
    }

    static func write(_ c: Int32, _ data: Data) {
        data.withUnsafeBytes { p in
            var off = 0
            while off < data.count {
                let n = Darwin.write(c, p.baseAddress! + off, data.count - off)
                if n <= 0 { return }
                off += n
            }
        }
    }
}

/// One base.post call, waited for: the first answer, its latency, and how many answers
/// arrived by `settle` seconds later (exactly once is the contract).
func post(_ root: String, _ args: [String: Any], timeout: TimeInterval = BasePost.timeout,
          settle: TimeInterval = 0) -> (reply: BasePost.Reply?, error: String?, answers: Int, took: TimeInterval) {
    let lock = NSLock()
    var answers: [(BasePost.Reply?, String?)] = []
    let first = DispatchSemaphore(value: 0)
    let start = Date()
    BasePost.send(root: root, args: args, timeout: timeout) { r, e in
        lock.lock()
        answers.append((r, e))
        lock.unlock()
        first.signal()
    }
    precondition(first.wait(timeout: .now() + 60) == .success, "base.post never answered")
    let took = Date().timeIntervalSince(start)
    if settle > 0 { Thread.sleep(forTimeInterval: settle) }
    lock.lock()
    defer { lock.unlock() }
    precondition((answers[0].0 == nil) != (answers[0].1 == nil), "a reply or an error, not both")
    return (answers[0].0, answers[0].1, answers.count, took)
}

let server = Loopback()
// Allowlist: exact string, no query, no normalization; nothing reaches the server.
let badPaths: [Any?] = ["/api/attest/chat", "/api/invite-requests?x=1", "api/invite-requests", "/api/invite-requests/", nil, 7]
for p in badPaths {
    var args: [String: Any] = ["body": "{}"]
    args["path"] = p
    precondition(post(server.root, args).error == "invalid path", "\(String(describing: p))")
}
precondition(post(server.root, ["path": "/api/invite-requests"]).error == "invalid body")
precondition(post(server.root, ["path": "/api/invite-requests", "body": 42]).error == "invalid body")
precondition(post(server.root, ["path": "/api/attest/feedback", "body": String(repeating: "a", count: BasePost.maxBody + 1)]).error == "body too large")
let badHeaders: [Any] = [
    ["Cookie": "a=b"], ["Content-Type": "text/plain"], ["x-attest-key-id": "k"],
    ["X-Attest-Key-Id": String(repeating: "a", count: 9 * 1024)], ["X-Attest-Key-Id": 1],
    ["X-Attest-Key-Id": "a\r\nX-Evil: 1"], "X-Attest-Key-Id",
]
for h in badHeaders {
    precondition(post(server.root, ["path": "/api/attest/feedback", "body": "{}", "headers": h]).error == "invalid headers", "\(h)")
}
precondition(server.requests.isEmpty)
var noBase: String?
BasePost.call(base: "", args: ["path": "/api/invite-requests", "body": "{}"]) { _, e in noBase = e }
precondition(noBase == "no base")

// Verbatim body (non-ASCII, an escape, a number form a re-serializer would change, trailing
// spaces), the three response headers and not a fourth, shell-set Content-Type/Accept, no cookie.
server.respond { c, _ in
    Loopback.write(c, Loopback.raw(202, ["X-Attest-Challenge: c2", "X-Trial-Remaining: 3", "Retry-After: 5", "X-Other: no"], Data(#"{"ok":true}"#.utf8)))
}
let verbatim = "{\"text\":\"h\u{e9}llo \u{1F642}\",\"esc\":\"\\u00e9\",\"n\":1.50,\"x\":\"\u{2028}\"}  "
let ok = post(server.root, ["path": "/api/attest/feedback", "body": verbatim, "headers": ["X-Attest-Key-Id": "kid", "X-Attest-Assertion": "sig"]])
precondition(ok.reply?.status == 202 && ok.reply?.body == #"{"ok":true}"#, "\(String(describing: ok.error))")
precondition(ok.reply?.headers == ["X-Attest-Challenge": "c2", "X-Trial-Remaining": "3", "Retry-After": "5"], "\(String(describing: ok.reply?.headers))")
let received = server.requests
precondition(received.count == 1 && received[0].path == "/api/attest/feedback")
precondition(received[0].body == Data(verbatim.utf8)) // byte-equal, so the same SHA-256
precondition(received[0].headers["x-attest-key-id"] == "kid" && received[0].headers["x-attest-assertion"] == "sig")
precondition(received[0].headers["content-type"] == "application/json" && received[0].headers["accept"] == "application/json")
precondition(received[0].headers["cookie"] == nil && received[0].headers["origin"] == nil)

// A redirect is the reply, never followed.
server.respond { c, _ in Loopback.write(c, Loopback.raw(302, ["Location: \(server.root)/elsewhere"])) }
let redirect = post(server.root, ["path": "/api/invite-requests", "body": "{}"])
precondition(redirect.reply?.status == 302, "\(String(describing: redirect.error))")
Thread.sleep(forTimeInterval: 0.2)
precondition(server.requests.count == 2 && server.requests[1].path == "/api/invite-requests")

// Any HTTP status is a reply; 204 → "".
server.respond { c, _ in Loopback.write(c, Loopback.raw(429, ["Retry-After: 60"], Data(#"{"error":"busy"}"#.utf8))) }
let busy = post(server.root, ["path": "/api/invite-requests", "body": "{}"])
precondition(busy.reply?.status == 429 && busy.reply?.body == #"{"error":"busy"}"# && busy.reply?.headers == ["Retry-After": "60"])
server.respond { c, _ in Loopback.write(c, Data("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".utf8)) }
let empty = post(server.root, ["path": "/api/attest/feedback", "body": "{}"])
precondition(empty.reply?.status == 204 && empty.reply?.body == "")

// Response cap.
server.respond { c, _ in Loopback.write(c, Loopback.raw(200, [], Data(repeating: 0x61, count: BasePost.maxResponse + 1))) }
precondition(post(server.root, ["path": "/api/attest/challenge", "body": "{}"]).error == "response too large")

// The server took the whole POST and hung up without a status: "network", one request, no silent resend.
let before = server.requests.count
server.respond { _, _ in }
precondition(post(server.root, ["path": "/api/invite-requests", "body": "{}"]).error == "network")
Thread.sleep(forTimeInterval: 0.3)
precondition(server.requests.count == before + 1, "\(server.requests.count - before) requests")

// The whole-call deadline: a stalled server and a dripping one (each byte well inside any idle
// timeout) both end as "network" on time, answered exactly once; the late outcome is dropped.
server.respond { c, _ in Thread.sleep(forTimeInterval: 2); Loopback.write(c, Loopback.raw(200)) }
let stalled = post(server.root, ["path": "/api/attest/enroll", "body": "{}"], timeout: 0.5, settle: 2.5)
precondition(stalled.error == "network" && stalled.answers == 1 && stalled.took < 1.5, "\(stalled)")
server.respond { c, _ in
    Loopback.write(c, Data("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n".utf8))
    for _ in 0..<50 { Loopback.write(c, Data("a".utf8)); Thread.sleep(forTimeInterval: 0.1) }
}
let drip = post(server.root, ["path": "/api/attest/enroll", "body": ""], timeout: 1)
precondition(drip.error == "network" && drip.took < 3, "\(drip)")

// Nothing listening: "network".
let (closed, closedPort) = loopbackSocket()
close(closed)
precondition(post("http://127.0.0.1:\(closedPort)", ["path": "/api/attest/enroll", "body": "{}"]).error == "network")
print("BasePost: ok")

// The left-edge swipe (bd med-y7b4.4): far enough, or a clear flick; and back.state is advertised in both modes.
precondition(LocalOrigin.backFires(dx: 60, vx: 0) && LocalOrigin.backFires(dx: 25, vx: 800))
precondition(!LocalOrigin.backFires(dx: 59, vx: 100) && !LocalOrigin.backFires(dx: 10, vx: 2000) && !LocalOrigin.backFires(dx: -80, vx: -900))
precondition(LocalOrigin.ops(local: true).contains("back.state") && LocalOrigin.ops(local: false).contains("back.state"))
precondition(LocalOrigin.backJS.contains("'wg:native-back'") && LocalOrigin.backJS.hasPrefix("!document.dispatchEvent("))
print("NativeBack: ok")
