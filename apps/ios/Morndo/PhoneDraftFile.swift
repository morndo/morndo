import CryptoKit
import Foundation

/// One protected file per sign-in origin. Neither the address nor the draft
/// appears in a filename, preferences or an error presented to the reader.
struct PhoneDraftFile {
    let url: URL
    let originDigest: String

    init(origin: String, root: URL = .applicationSupportDirectory) {
        originDigest = Self.digest(origin)
        url = root.appending(component: "ManagerDrafts", directoryHint: .isDirectory)
            .appending(component: Self.digest(origin))
    }

    private init(url: URL, originDigest: String) {
        self.url = url
        self.originDigest = originDigest
    }

    static func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private var agents: URL {
        url.deletingLastPathComponent().deletingLastPathComponent()
            .appending(component: "AgentDrafts", directoryHint: .isDirectory)
            .appending(component: url.lastPathComponent, directoryHint: .isDirectory)
    }

    func agent(_ id: Cockpit.LaneId) -> Self {
        Self(url: agents.appending(component: Self.digest(id.rawValue)), originDigest: originDigest)
    }

    /// An answer in the person's own words, kept by question.
    func decision(_ id: Cockpit.DecisionId) -> Self {
        Self(url: url.deletingLastPathComponent().deletingLastPathComponent()
            .appending(component: "DecisionDrafts", directoryHint: .isDirectory)
            .appending(component: url.lastPathComponent, directoryHint: .isDirectory)
            .appending(component: Self.digest(id.rawValue)), originDigest: originDigest)
    }

    /// The first roster without a lane starts its absence. An inaccessible
    /// hub does not age drafts, and reappearance clears the absence date.
    func reconcileAgents(_ present: Set<Cockpit.LaneId>, now: Date, didExpire: (String) -> Void = { _ in }) throws {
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
            if !names.contains(draft.deletingPathExtension().lastPathComponent) { try Self(url: draft, originDigest: originDigest).remove() }
        }
        let time = now.timeIntervalSince1970
        for draft in drafts where draft.pathExtension.isEmpty {
            let absence = Self(url: draft.appendingPathExtension("absent"), originDigest: originDigest)
            if alive.contains(draft.lastPathComponent) {
                try absence.remove()
            } else if let since = try Double(absence.read()) {
                if time - since >= 30 * 86_400 {
                    try Self(url: draft, originDigest: originDigest).remove()
                    didExpire(draft.lastPathComponent)
                    try absence.remove()
                }
            } else {
                try absence.save(String(time))
            }
        }
    }

    struct Draft: Codable {
        let words: String
        let attempt: ChatDraftAttempt?
    }

    // Every old draft was valid UTF-8. This prefix cannot be mistaken for its words.
    private static let recordPrefix = Data([0xff, 0x01])

    func read() throws -> String { try load().words }

    func load() throws -> Draft {
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch CocoaError.fileReadNoSuchFile {
            return Draft(words: "", attempt: nil)
        }
        if data.starts(with: Self.recordPrefix) {
            return try JSONDecoder().decode(Draft.self, from: data.dropFirst(Self.recordPrefix.count))
        }
        guard let words = String(data: data, encoding: .utf8) else {
            throw CocoaError(.fileReadInapplicableStringEncoding)
        }
        return Draft(words: words, attempt: nil)
    }

    func save(_ words: String, attempt: ChatDraftAttempt? = nil) throws {
        guard !words.isEmpty || attempt != nil else { return try remove() }
        let data: Data
        if let attempt {
            data = try Self.recordPrefix + JSONEncoder().encode(Draft(words: words, attempt: attempt))
        } else {
            data = Data(words.utf8)
        }
        var folder = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var settings = URLResourceValues()
        settings.isExcludedFromBackup = true
        try folder.setResourceValues(settings)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
    }

    func remove() throws {
        do {
            try FileManager.default.removeItem(at: url)
        } catch CocoaError.fileNoSuchFile {
            // An empty field has no file.
        }
    }
}
