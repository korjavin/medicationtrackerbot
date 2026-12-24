import Foundation

/// Does the local origin hold records (bridge op local.state, bd med-4kmt.6,
/// twin of Android LocalState.kt): none | has-data | lost. A lost database
/// looks like a new install to the page, so the witness lives outside
/// Library/WebKit: one file in Application Support, excluded from backup (a
/// restored phone starts at none). The page decides every change
/// (web/cloud/js/local-state.js); the shell writes none itself in local.reset
/// and right before eraseLocalOrigin deletes. Foundation only, so
/// Tests/main.swift checks it.
struct LocalState {
    enum State: String { case empty = "none", hasData = "has-data", lost } // not `none`: Optional has one

    static let app = LocalState(file: Move.appDir.deletingLastPathComponent().appendingPathComponent("local-state"))

    let file: URL

    /// No file = none. A file that is there but can't be read is an error, never a false none.
    func get() throws -> State {
        do {
            return State(rawValue: String(decoding: try Data(contentsOf: file), as: UTF8.self)) ?? .empty
        } catch CocoaError.fileReadNoSuchFile {
            return .empty
        } catch {
            throw Move.Failure(message: "read failed") // the system error names the path
        }
    }

    /// Returns once the state is stored; throws with the old one still in place.
    /// None removes the file: a full disk must not refuse an erase.
    func set(_ state: State) throws {
        if (try? get()) == state { return }
        try CheckedFile.set(state == .empty ? nil : state.rawValue, file)
    }

    /// The op: no `set` → {state}; {set: one of the three} → stored, then {state}.
    func handle(_ args: [String: Any]) -> (Any?, String?) {
        do {
            guard let raw = args["set"] else { return (["state": try get().rawValue], nil) }
            guard let name = raw as? String, let state = State(rawValue: name) else { return (nil, "invalid state") }
            try set(state)
            return (["state": state.rawValue], nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}

/// A small file whose write is checked (LocalState, and LockStore in
/// LocalLock.swift), excluded from the phone's backup.
enum CheckedFile {
    /// Returns once `text` is stored (nil: once the file is gone); throws with
    /// the old file still in place. Temp file, flag, F_FULLFSYNC, rename(2):
    /// after the rename the kernel holds the new file, so killing the app at
    /// once can't undo it, and a cut anywhere before leaves the old file whole.
    /// The full sync puts the bytes on the disk itself (fsync alone may leave
    /// them in its cache).
    static func set(_ text: String?, _ file: URL) throws {
        let dir = file.deletingLastPathComponent()
        if let text {
            var temp = dir.appendingPathComponent(file.lastPathComponent + ".new")
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try Data().write(to: temp)
                // Before the rename: the flag is an attribute of the file and moves with it.
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try temp.setResourceValues(values)
                let out = try FileHandle(forWritingTo: temp)
                defer { try? out.close() }
                try out.write(contentsOf: Data(text.utf8))
                guard sync(out.fileDescriptor), rename(temp.path, file.path) == 0 else {
                    throw Move.Failure(message: "write failed")
                }
            } catch {
                try? FileManager.default.removeItem(at: temp)
                throw Move.Failure(message: "write failed")
            }
        } else {
            guard unlink(file.path) == 0 || errno == ENOENT else { throw Move.Failure(message: "write failed") }
        }
        // The rename or unlink itself, against a power cut. Not an error when it
        // fails: the new state is in place, and "write failed" would deny it.
        let fd = open(dir.path, O_RDONLY)
        if fd >= 0 {
            _ = sync(fd)
            close(fd)
        }
    }

    private static func sync(_ fd: Int32) -> Bool {
        fcntl(fd, F_FULLFSYNC) == 0 || fsync(fd) == 0 // a file system without the full one
    }
}
