import Foundation
import Testing
@testable import Morndo

@MainActor
struct HubChatFilesTests {
    @Test(arguments: [
        "orchard.png", "orchard.jpg", "orchard.jpeg", "orchard.gif", "orchard.heic", "orchard.webp",
        "orchard.pdf", "orchard.txt", "orchard.md", "orchard.markdown", "orchard.csv", "orchard.json", "ORCHARD.PDF",
    ])
    func onlyListedDocumentTypesOpenDirectly(_ name: String) {
        #expect(HubChatFiles.disposition(name: name, quarantined: true) == .open)
        #expect(HubChatFiles.disposition(name: name, quarantined: false) == .reveal)
    }

    @Test(arguments: [
        "orchard.command", "orchard.sh", "orchard.app", "orchard.pkg", "orchard.dmg", "orchard.terminal",
        "orchard.webloc", "orchard.inetloc", "orchard.html", "orchard.svg", "orchard.zip", "orchard",
        "plan.pdf.command", "plan.command.pdf", "ORCHARD.COMMAND",
    ])
    func otherNamesOnlySelectTheFileInFinder(_ name: String) {
        #expect(HubChatFiles.disposition(name: name, quarantined: true) == .reveal)
    }

    @Test func writesAndQuarantinesBeforeChoosingTheHandoff() throws {
        let outer = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let parent = outer.appendingPathComponent("orchard-downloads")
        let files = HubChatFiles(parent: parent)
        defer { try? FileManager.default.removeItem(at: outer) }
        let bytes = Data("Orchard notes".utf8)
        var opened: [URL] = []
        var shown: [URL] = []
        let open: (URL) -> Bool = { opened.append($0); return true }
        let reveal: (URL) -> Void = { shown.append($0) }
        #expect(try files.present(bytes, named: "orchard.txt", open: open, reveal: reveal))
        let file = try #require(opened.first)
        #expect(try Data(contentsOf: file) == bytes)
        #expect(try file.resourceValues(forKeys: [.quarantinePropertiesKey]).quarantineProperties != nil)
        #expect(shown.isEmpty)

        #expect(try files.present(bytes, named: "orchard.txt", quarantine: { _ in false }, open: open, reveal: reveal))
        #expect(try files.present(bytes, named: "orchard.command", open: open, reveal: reveal))
        #expect(opened.count == 1)
        #expect(shown.map(\.lastPathComponent) == ["orchard.txt", "orchard.command"])
        let script = try #require(shown.last)
        #expect(try script.resourceValues(forKeys: [.quarantinePropertiesKey]).quarantineProperties != nil)
    }

    @Test func cleanupIsLimitedToDownloadFoldersUnderItsOwnParent() throws {
        let fm = FileManager.default
        let outer = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let parent = outer.appendingPathComponent("orchard-downloads")
        let elsewhere = outer.appendingPathComponent("spruce-keep")
        let unrelated = parent.appendingPathComponent("forge-keep")
        let link = parent.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: outer) }
        try fm.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        try fm.createDirectory(at: unrelated, withIntermediateDirectories: true)
        try fm.createSymbolicLink(at: link, withDestinationURL: elsewhere)
        let files = HubChatFiles(parent: parent)
        var saved: URL?
        #expect(try files.present(Data(), named: "orchard.txt", quarantine: { _ in false },
                                  open: { _ in false }, reveal: { saved = $0 }))
        let download = try #require(saved)
        #expect(fm.fileExists(atPath: download.path))
        files.removeDownloads()
        #expect(fm.fileExists(atPath: download.deletingLastPathComponent().path) == false)
        #expect(fm.fileExists(atPath: unrelated.path))
        #expect(fm.fileExists(atPath: elsewhere.path))
        #expect(fm.fileExists(atPath: link.path))
    }
}
