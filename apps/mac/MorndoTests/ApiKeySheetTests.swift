import Foundation
import Testing
@testable import Morndo

/// The sheet does not exist yet, so these tests stop when `ApiKeySheets.open` returns nil. The assertions under that
/// are the behavior the sheet has to grow into. The store is a test suite, never the app's defaults, the keychain, or
/// the Secure Enclave.
@MainActor
struct ApiKeySheetTests {
    private static let sampleKey = "sk-sample-0000aaaa1111"
    private static let first = "01234567 89abcdef 01234567 89abcdef 01234567"
    private static let second = "89abcdef 01234567 89abcdef 01234567 89abcdef"

    @Test("a node key different from the pinned one is refused until the owner confirms it")
    func differentNodeKeyIsRefusedUntilTheOwnerConfirmsIt() async throws {
        let name = "com.morndo.Morndo.api-key-pin-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "finch-bay", fingerprint: Self.first, byte: 0x11),
            transport(node: "finch-bay", fingerprint: Self.second, byte: 0x22),
        ])
        let sheet = try #require(
            ApiKeySheets.open(hub: hub, pins: pins),
            "the API key sheet is not built yet, so a node key different from the pinned one cannot be refused"
        )
        #expect(sheet.pinnedFingerprint == nil)
        #expect(sheet.needsConfirmation == false)
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.offeredFingerprint == Self.first)
        #expect(sheet.needsConfirmation == false)
        sheet.confirmNodeKey()
        #expect(sheet.pinnedFingerprint == Self.first)
        #expect(kept(pins).contains(Self.first))

        let again = try #require(ApiKeySheets.open(hub: hub, pins: pins), "the sheet did not open again")
        #expect(again.pinnedFingerprint == Self.first)
        await again.loadTransport(node: "finch-bay")
        #expect(again.offeredFingerprint == Self.second)
        #expect(again.pinnedFingerprint == Self.first)
        #expect(again.needsConfirmation)
        #expect(again.notice == "This node's key is not the one you confirmed. Compare \(Self.second), then confirm it.")
        again.termsAcknowledged = true
        again.ownAccount = true
        again.capText = "12"
        again.keyField = Self.sampleKey
        #expect(again.canSend == false)
        let sent = hub.commands.count
        await again.send()
        #expect(hub.commands.count == sent)
        let asked = String(decoding: hub.commands.first ?? Data(), as: UTF8.self)
        #expect(asked.contains("account.apiKey.transport"))
        #expect(asked.contains("finch-bay"))

        again.confirmNodeKey()
        #expect(again.pinnedFingerprint == Self.second)
        #expect(again.needsConfirmation == false)
        #expect(again.notice.isEmpty)
        #expect(again.canSend)
        #expect(kept(pins).contains(Self.second))
    }

    @Test("the pasted key is not kept in the app's state and the field is cleared once sent")
    func pastedKeyIsNotKeptAndTheFieldIsClearedOnceSent() async throws {
        let name = "com.morndo.Morndo.api-key-field-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "finch-bay", fingerprint: Self.first, byte: 0x11),
            accepted(node: "finch-bay", lastFour: "1111"),
        ])
        let sheet = try #require(
            ApiKeySheets.open(hub: hub, pins: pins),
            "the API key sheet is not built yet, so the pasted key cannot be shown to leave the field"
        )
        await sheet.loadTransport(node: "finch-bay")
        sheet.confirmNodeKey()
        sheet.keyField = Self.sampleKey
        #expect(sheet.keyField == Self.sampleKey)
        #expect(sheet.retainedKey() == nil)
        #expect(!kept(pins).contains(Self.sampleKey))
        sheet.termsAcknowledged = true
        sheet.ownAccount = true
        sheet.capText = "12"
        #expect(sheet.capText == "12")
        #expect(sheet.canSend)
        await sheet.send()
        #expect(sheet.keyField.isEmpty)
        #expect(sheet.retainedKey() == nil)
        #expect(!kept(pins).contains(Self.sampleKey))
        let sent = hub.commands.map { String(decoding: $0, as: UTF8.self) }.joined(separator: "\n")
        #expect(sent.contains("account.apiKey.transfer"))
        #expect(!sent.contains(Self.sampleKey))
    }
}

private func suite(_ name: String) throws -> UserDefaults {
    let store = try #require(UserDefaults(suiteName: name))
    store.removePersistentDomain(forName: name)
    return store
}

private func kept(_ pins: UserDefaults) -> String {
    pins.dictionaryRepresentation().map { "\($0.key)=\($0.value)" }.joined(separator: "\n")
}

private func transport(node: String, fingerprint: String, byte: UInt8) -> [String: Any] {
    commandResult([
        "node": node,
        "publicKey": Data(repeating: byte, count: 1216).base64EncodedString(),
        "fingerprint": fingerprint,
    ])
}

private func accepted(node: String, lastFour: String) -> [String: Any] {
    commandResult(["node": node, "outcome": "accepted", "lastFour": lastFour])
}

private func commandResult(_ apiKey: [String: Any]) -> [String: Any] {
    [
        "ok": true,
        "events": [Any](),
        "laneId": NSNull(),
        "message": NSNull(),
        "receipt": NSNull(),
        "apiKey": apiKey,
    ]
}
