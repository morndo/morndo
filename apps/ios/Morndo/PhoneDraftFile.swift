import CryptoKit
import Foundation

/// One protected file per sign-in origin. Neither the address nor the draft
/// appears in a filename, preferences or an error presented to the reader.
struct PhoneDraftFile {
    let url: URL

    init(origin: String, root: URL = .applicationSupportDirectory) {
        let digest = SHA256.hash(data: Data(origin.utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        url = root.appending(component: "ManagerDrafts", directoryHint: .isDirectory).appending(component: name)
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
