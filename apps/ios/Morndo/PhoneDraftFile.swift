import CryptoKit
import Foundation

/// One protected file per sign-in origin. Neither the address nor the draft
/// appears in a filename, preferences or an error presented to the reader.
struct PhoneDraftFile {
    let url: URL

    init(origin: String, root: URL = .applicationSupportDirectory) {
        url = root.appending(component: "ManagerDrafts", directoryHint: .isDirectory)
            .appending(component: Self.digest(origin))
    }

    private init(url: URL) { self.url = url }

    private static func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private var agents: URL {
        url.deletingLastPathComponent().deletingLastPathComponent()
            .appending(component: "AgentDrafts", directoryHint: .isDirectory)
            .appending(component: url.lastPathComponent, directoryHint: .isDirectory)
    }

    func agent(_ id: Cockpit.LaneId) -> Self {
        Self(url: agents.appending(component: Self.digest(id.rawValue)))
    }

    /// The first roster without a lane starts its absence. An inaccessible
    /// hub does not age drafts, and reappearance clears the absence date.
    func reconcileAgents(_ present: Set<Cockpit.LaneId>, now: Date) throws {
        let alive = Set(present.map { Self.digest($0.rawValue) })
        let files = FileManager.default
        let drafts: [URL]
        do {
            drafts = try files.contentsOfDirectory(at: agents, includingPropertiesForKeys: nil)
        } catch CocoaError.fileReadNoSuchFile {
            return
        }
        let names = Set(drafts.filter { $0.pathExtension.isEmpty }.map(\.lastPathComponent))
        for draft in drafts where draft.pathExtension == "absent" {
            if !names.contains(draft.deletingPathExtension().lastPathComponent) { try Self(url: draft).remove() }
        }
        let time = now.timeIntervalSince1970
        for draft in drafts where draft.pathExtension.isEmpty {
            let absence = Self(url: draft.appendingPathExtension("absent"))
            if alive.contains(draft.lastPathComponent) {
                try absence.remove()
            } else if let since = try Double(absence.read()) {
                if time - since >= 30 * 86_400 {
                    try Self(url: draft).remove()
                    try absence.remove()
                }
            } else {
                try absence.save(String(time))
            }
        }
    }

    func read() throws -> String {
        do {
            return try String(contentsOf: url, encoding: .utf8)
        } catch CocoaError.fileReadNoSuchFile {
            return ""
        }
    }

    func save(_ words: String) throws {
        guard !words.isEmpty else { return try remove() }
        var folder = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var settings = URLResourceValues()
        settings.isExcludedFromBackup = true
        try folder.setResourceValues(settings)
        try Data(words.utf8).write(to: url, options: [.atomic, .completeFileProtection])
    }

    func remove() throws {
        do {
            try FileManager.default.removeItem(at: url)
        } catch CocoaError.fileNoSuchFile {
            // An empty field has no file.
        }
    }
}
