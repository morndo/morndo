import AppKit
import CoreServices
import Foundation
import UniformTypeIdentifiers

/// Files downloaded through chat are isolated from the app's other temporary files.
struct HubChatFiles: Sendable {
    enum Disposition { case open, reveal }

    let parent: URL
    static let shared = Self(parent: FileManager.default.temporaryDirectory
        .appendingPathComponent("com.morndo.Morndo.chat-downloads", isDirectory: true))

    private static let markdown = UTType(importedAs: "net.daringfireball.markdown", conformingTo: .plainText)
    private static let readableTypes: Set<UTType> = [
        .png, .jpeg, .gif, .heic, .webP, .pdf, .plainText, markdown, .commaSeparatedText, .json,
    ]

    static func disposition(name: String, quarantined: Bool) -> Disposition {
        guard quarantined else { return .reveal }
        let parts = name.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else { return .reveal }

        let suffix = parts[1].lowercased()
        // The system can lack a registration for Markdown. These two suffixes still name that format.
        let type = suffix == "md" || suffix == "markdown" ? markdown : UTType(filenameExtension: suffix)
        return type.map { readableTypes.contains($0) } == true ? .open : .reveal
    }

    /// The caller supplies both handoffs. The quarantine attempt always happens after the file exists.
    func present(_ data: Data, named name: String, quarantine: (URL) -> Bool = Self.markQuarantined,
                 open: (URL) -> Bool, reveal: (URL) -> Void) throws -> Bool {
        let fm = FileManager.default
        if !isDirectory(parent) {
            try fm.createDirectory(at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        guard isDirectory(parent) else { throw CocoaError(.fileWriteNoPermission) }
        let folder = parent.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let leaf = (name as NSString).lastPathComponent
        let safeName = leaf.isEmpty || leaf == "." || leaf == ".." || leaf == "/" ? "File" : leaf
        let local = folder.appendingPathComponent(safeName, isDirectory: false)
        do {
            try data.write(to: local, options: .atomic)
        } catch {
            try? fm.removeItem(at: folder)
            throw error
        }

        switch Self.disposition(name: safeName, quarantined: quarantine(local)) {
        case .open: return open(local)
        case .reveal: reveal(local); return true
        }
    }

    func removeDownloads() {
        let fm = FileManager.default
        guard isDirectory(parent),
              let entries = try? fm.contentsOfDirectory(at: parent,
                includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return }
        for folder in entries where UUID(uuidString: folder.lastPathComponent) != nil && isDirectory(folder) {
            try? fm.removeItem(at: folder)
        }
    }

    private func isDirectory(_ url: URL) -> Bool {
        guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return false }
        return values.isDirectory == true && values.isSymbolicLink == false
    }

    private static func markQuarantined(_ url: URL) -> Bool {
        var local = url
        var values = URLResourceValues()
        values.quarantineProperties = [kLSQuarantineTypeKey as String: kLSQuarantineTypeOtherDownload as String]
        do {
            try local.setResourceValues(values)
            let saved = try URL(fileURLWithPath: local.path).resourceValues(forKeys: [.quarantinePropertiesKey])
            return saved.quarantineProperties != nil
        } catch {
            return false
        }
    }
}

extension ChatModel {
    func openFile(_ file: Cockpit.Attachment) async {
        await openFile(file) { data, name in
            try HubChatFiles.shared.present(data, named: name,
                open: { NSWorkspace.shared.open($0) },
                reveal: { NSWorkspace.shared.activateFileViewerSelecting([$0]) })
        }
    }
}
