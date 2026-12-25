import Foundation
import LocalAuthentication

/// Local mode's optional lock (bd med-o7zq.8): Face ID / Touch ID with the
/// passcode as fallback before the on-device app shows. A UI lock, not
/// encryption: while it holds, Shell keeps the web view out of the window
/// (the page stays hidden, so no visibility-triggered work runs), defers
/// every load, and the bridge answers "locked".
///
/// Pure state; LockStore keeps `on` and Shell runs DeviceAuth. Checked by
/// ios/Tests/main.swift.
struct LocalLock {
    enum State { case locked, unlocking, unlocked }
    /// iPhone Settings → Med Tracker → Lock: what the user asks for.
    static let settingKey = "wgLocalLock"
    /// Whether the lock is in force. Turning it off takes an unlock, so the
    /// setting alone never lowers this.
    static let onKey = "wgLocalLockOn"

    private(set) var on: Bool
    private(set) var state: State
    /// Armed at launch, on going to the background, and by an activation that
    /// finds Lock newly switched on in iPhone Settings (`apply`): the next
    /// activation, there the same one, prompts once. Never re-armed by the prompt's own inactive → active
    /// round trip, so a cancel leaves the app locked with no prompt loop.
    private(set) var promptDue: Bool
    /// Bumped by every prompt and every background, also with the lock off (a
    /// check to turn it on may be open): a result from before it is stale.
    private(set) var attempt = 0
    /// The last prompt failed (not cancelled): the lock screen's warn note (N3).
    private(set) var failed = false
    /// LockStore.set: keeps a new `on` before it applies; false = not stored.
    private let store: (Bool) -> Bool

    init(on: Bool, store: @escaping (Bool) -> Bool = { _ in true }) {
        self.store = store
        self.on = on
        state = on ? .locked : .unlocked
        promptDue = on
    }

    /// Concealed and bridge closed. Local mode only: an account has its own passkey unlock.
    func holds(local: Bool) -> Bool { local && on && state != .unlocked }

    mutating func background() {
        attempt += 1
        guard on else { return }
        state = .locked
        failed = false
        promptDue = true
    }

    /// The app became active: applies the setting, returns the attempt to
    /// prompt for, or nil.
    mutating func activate(local: Bool, setting: Bool) -> Int? {
        apply(setting)
        guard holds(local: local), promptDue, state == .locked else { return nil }
        promptDue = false
        return begin()
    }

    /// The Unlock button (or activate): nil while a prompt is already up or nothing is locked.
    mutating func begin() -> Int? {
        guard state == .locked else { return nil }
        state = .unlocking
        attempt += 1
        return attempt
    }

    mutating func finish(_ attempt: Int, _ result: DeviceAuth.Result, setting: Bool) {
        guard attempt == self.attempt, state == .unlocking else { return }
        failed = result == .failed
        switch result {
        case .ok:
            state = .unlocked
            apply(setting)
        case .failed, .cancelled:
            state = .locked
        case .notInteractive: // asked before the app was frontmost: ask on the next activation
            state = .locked
            promptDue = true
        }
    }

    /// Settings → App lock, after a successful check begun at `attempt`. A yes
    /// that comes after a background never opens the app (bd med-o7zq.48):
    /// turning on leaves the lock on and closed, turning off does nothing.
    /// Returns whether the choice is in force; throws `not stored`, with
    /// nothing changed, when the phone could not keep it (bd med-o7zq.50).
    mutating func confirmed(on: Bool, since attempt: Int) throws -> Bool {
        if attempt == self.attempt {
            guard store(on) else { throw Move.Failure(message: "not stored") }
            self.on = on
            state = .unlocked
            self.attempt += 1
        } else if on, !self.on {
            guard store(true) else { throw Move.Failure(message: "not stored") }
            self.on = true
            background()
        }
        return self.on == on
    }

    /// iPhone Settings → Lock. Turning on is immediate, also when it could not
    /// be stored: that switch already shows on. It closes the app too (bd
    /// med-o7zq.51): the switch was flipped after the background that would
    /// have. Turning off only once unlocked and stored; until then every
    /// unlock tries it again.
    private mutating func apply(_ setting: Bool) {
        if setting, !on {
            _ = store(true)
            on = true
            background()
        } else if !setting, on, state == .unlocked, store(false) {
            on = false
        }
    }
}

/// Where LocalLock.on is kept (bd med-o7zq.50): UserDefaults, which reports no
/// failed write, and a file whose write is checked (there = on). The lock is on
/// if either says so, and every order below leaves one of them on when the app
/// dies halfway. Turning off can fail to reach the disk only in UserDefaults,
/// which nobody can see; then the lock is back on after a restart of the phone.
struct LockStore {
    static var app: LockStore {
        LockStore(file: Move.appDir.deletingLastPathComponent().appendingPathComponent("local-lock"), defaults: .standard)
    }

    let file: URL
    let defaults: UserDefaults

    /// At launch; brings the place that lags behind up to date. Only whether
    /// the file is there counts, never its content, and a doubt counts as on:
    /// the lock always opens for the phone's owner.
    func load() -> Bool {
        let kept = access(file.path, F_OK) == 0 || errno != ENOENT
        if defaults.bool(forKey: LocalLock.onKey) {
            // The update from a version without the file, or a restored backup.
            if !kept { try? CheckedFile.set("on", file) } // failed: the next launch tries again
            return true
        }
        // UserDefaults lost the lock, so its setting says nothing either: left
        // as it is, the first unlock would take it for a switch-off.
        if kept { remember(true) }
        // Switched on in iPhone Settings while the app was closed: locked
        // before the first page loads (bd med-o7zq.51), stored or not.
        else if defaults.bool(forKey: LocalLock.settingKey) {
            _ = set(true)
            return true
        }
        return kept
    }

    /// Returns whether `on` is stored; if not, the lock stays as it was. The
    /// file goes first both ways: its failure is the one that shows.
    func set(_ on: Bool) -> Bool {
        do {
            #if DEBUG
            // Flow QA (Debug only): `-wgQALockUnstored YES` is the full phone.
            if defaults.bool(forKey: "wgQALockUnstored") { throw Move.Failure(message: "write failed") }
            #endif
            if !on || access(file.path, F_OK) != 0 { try CheckedFile.set(on ? "on" : nil, file) }
        } catch {
            // Turned on in iPhone Settings: that holds without the file, as before it.
            if on, defaults.bool(forKey: LocalLock.settingKey) { defaults.set(true, forKey: LocalLock.onKey) }
            return false
        }
        remember(on)
        return true
    }

    /// The setting first: onKey true beside a setting that is false must only
    /// ever mean "switched off in iPhone Settings, waiting for an unlock".
    private func remember(_ on: Bool) {
        defaults.set(on, forKey: LocalLock.settingKey)
        defaults.set(on, forKey: LocalLock.onKey)
    }
}

enum DeviceAuth {
    enum Result { case ok, failed, cancelled, notInteractive }

    /// The phone can check its owner (a passcode is set).
    static var available: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    /// "Face ID", "Touch ID" or "passcode", for the copy.
    static var method: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        default: return "passcode"
        }
    }

    static func check(reason: String) async -> Result {
        #if DEBUG
        // Visual QA (Debug only): `-wgQALock failed|cancelled` holds the lock screen
        // on a Simulator with no passcode, where the check otherwise lets anyone in.
        switch UserDefaults.standard.string(forKey: "wgQALock") {
        case "failed": return .failed
        case "cancelled": return .cancelled
        default: break
        }
        #endif
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            // The passcode was removed after the lock went on: there is nothing
            // to check against, and the lock must not strand the user's only copy.
            return error?.code == LAError.passcodeNotSet.rawValue ? .ok : .failed
        }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) ? .ok : .failed
        } catch let e as LAError where e.code == .notInteractive {
            return .notInteractive
        } catch let e as LAError where [.userCancel, .systemCancel, .appCancel].contains(e.code) {
            return .cancelled // not an error: the plain locked state (N3)
        } catch {
            return .failed
        }
    }
}
