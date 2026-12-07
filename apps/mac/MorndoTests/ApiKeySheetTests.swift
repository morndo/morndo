import CryptoKit
import Foundation
import Testing
@testable import Morndo

/// The store is a test suite, never the app's defaults, the keychain, or the Secure Enclave.
@MainActor
struct ApiKeySheetTests {
    private static let sampleKey = "sk-sample-0000aaaa1111"

    @Test("a node key different from the pinned one is refused until the owner confirms it")
    func differentNodeKeyIsRefusedUntilTheOwnerConfirmsIt() async throws {
        let name = "com.morndo.Morndo.api-key-pin-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "finch-bay", byte: 0x11),
            transport(node: "finch-bay", byte: 0x22),
        ])
        let sheet = try openSheet(hub, pins)
        let first = Self.fingerprint(0x11)
        let second = Self.fingerprint(0x22)
        #expect(sheet.pinnedFingerprint == nil)
        #expect(sheet.needsConfirmation == false)
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.offeredFingerprint == first)
        #expect(sheet.needsConfirmation == false)
        sheet.confirmNodeKey()
        #expect(sheet.pinnedFingerprint == first)
        #expect(pinned(pins, "finch-bay") == Self.raw(0x11))

        let again = try openSheet(hub, pins)
        #expect(again.pinnedFingerprint == nil)
        await again.loadTransport(node: "finch-bay")
        #expect(again.pinnedFingerprint == first)
        #expect(again.offeredFingerprint == second)
        #expect(again.needsConfirmation)
        #expect(again.notice == "This node's key is not the one you confirmed. Compare \(second), then confirm it.")
        again.termsAcknowledged = true
        again.ownAccount = true
        again.capText = "12"
        again.keyField = Self.sampleKey
        again.termsRevisionName = "2026-10-25"
        #expect(again.canSend == false)
        let sent = hub.commands.count
        await again.send()
        #expect(hub.commands.count == sent)
        let asked = String(decoding: hub.commands.first ?? Data(), as: UTF8.self)
        #expect(asked.contains("account.apiKey.transport"))
        #expect(asked.contains("finch-bay"))

        again.confirmNodeKey()
        #expect(again.pinnedFingerprint == second)
        #expect(again.needsConfirmation == false)
        #expect(again.notice.isEmpty)
        #expect(again.canSend)
        #expect(pinned(pins, "finch-bay") == Self.raw(0x22))
        #expect(pins.string(forKey: "morndo.apiKey.pinned") == nil)
    }

    @Test("the pasted key is not kept in the app's state and the field is cleared once sent")
    func pastedKeyIsNotKeptAndTheFieldIsClearedOnceSent() async throws {
        let name = "com.morndo.Morndo.api-key-field-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "finch-bay", byte: 0x11),
            accepted(node: "finch-bay", lastFour: "1111"),
        ])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        sheet.confirmNodeKey()
        sheet.termsRevisionName = "2026-10-25"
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

    @Test("a hub answer whose fingerprint is not its key's is refused and nothing is pinned or sent")
    func lyingFingerprintIsRefused() async throws {
        let name = "com.morndo.Morndo.api-key-lie-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        let stated = "01234567 89abcdef 01234567 89abcdef 01234567"
        hub.scriptCommands([transport(node: "finch-bay", byte: 0x11, fingerprint: stated)])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.failure == ApiKeySheetModel.lied)
        #expect(sheet.failure?.contains("Nothing was pinned or sent") == true)
        #expect(sheet.offeredFingerprint == nil)
        #expect(sheet.pinnedFingerprint == nil)
        #expect(pinned(pins, "finch-bay") == nil)
        sheet.termsAcknowledged = true
        sheet.ownAccount = true
        sheet.capText = "12"
        sheet.keyField = Self.sampleKey
        sheet.termsRevisionName = "2026-10-25"
        let sent = hub.commands.count
        await sheet.send()
        #expect(hub.commands.count == sent)
        #expect(pinned(pins, "finch-bay") == nil)
    }

    @Test("the fingerprint the sheet shows for the sample node key is the one computed from its bytes")
    func sampleNodeKeyFingerprintIsComputed() async throws {
        let name = "com.morndo.Morndo.api-key-sample-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let raw = try decodeHex(SampleNodeKey.publicKeyHex)
        let computed = ApiKeyFingerprint.grouped(raw)
        #expect(computed == SampleNodeKey.fingerprint)
        let hub = MockHub()
        hub.scriptCommands([transport(node: "finch-bay", publicKey: raw, fingerprint: SampleNodeKey.fingerprint)])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.offeredFingerprint == computed)
        #expect(sheet.offeredFingerprint == SampleNodeKey.fingerprint)
    }

    @Test("with no pin, Add key stays off until the owner confirms, and send seals nothing")
    func firstAddWaitsForTheOwner() async throws {
        let name = "com.morndo.Morndo.api-key-first-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([transport(node: "finch-bay", byte: 0x11)])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        sheet.termsAcknowledged = true
        sheet.ownAccount = true
        sheet.capText = "12"
        sheet.keyField = Self.sampleKey
        sheet.termsRevisionName = "2026-10-25"
        #expect(sheet.awaitingOwner)
        #expect(sheet.canPressSend == false)
        #expect(sheet.canSend == false)
        let sent = hub.commands.count
        await sheet.send()
        #expect(hub.commands.count == sent)
        #expect(pinned(pins, "finch-bay") == nil)
        sheet.confirmNodeKey()
        #expect(pinned(pins, "finch-bay") == Self.raw(0x11))
        #expect(sheet.pinnedFingerprint == Self.fingerprint(0x11))
        #expect(sheet.canSend)
    }

    @Test("after a key to one node, the first add to another shows no changed notice")
    func firstAddToAnotherNodeIsNotAChange() async throws {
        let name = "com.morndo.Morndo.api-key-per-node-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "node-a", byte: 0x11),
            transport(node: "node-b", byte: 0x22),
        ])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "node-a")
        sheet.confirmNodeKey()
        await sheet.loadTransport(node: "node-b")
        #expect(sheet.needsConfirmation == false)
        #expect(sheet.notice.isEmpty)
        #expect(!sheet.notice.localizedCaseInsensitiveContains("changed"))
        #expect(sheet.awaitingOwner)
        #expect(pinned(pins, "node-a") == Self.raw(0x11))
        #expect(pinned(pins, "node-b") == nil)
        #expect(pins.string(forKey: "morndo.apiKey.pinned") == nil)
    }

    @Test("the introduction the Mac signs is the node id and both public keys, length-prefixed")
    func introductionMatchesTheNodeBytes() async throws {
        let name = "com.morndo.Morndo.api-key-intro-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([transport(node: "finch-bay", byte: 0x11, trusted: false)])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        let command = try JSONDecoder().decode(Cockpit.Command.self, from: try #require(hub.commands.first))
        guard case .accountApiKeyTransport(let body) = command else {
            Issue.record("the sheet did not ask for the node's key")
            return
        }
        let mldsa = try #require(Data(base64Encoded: body.mldsaPublic))
        let p256Raw = try #require(Data(base64Encoded: body.p256Public))
        let mldsaSignature = try #require(Data(base64Encoded: body.mldsaSignature))
        let p256Signature = try #require(Data(base64Encoded: body.p256Signature))
        var message = Data("morndo-mac-intro/v1\0".utf8)
        message.append(prefixed(Data(body.node.utf8)))
        message.append(prefixed(mldsa))
        message.append(prefixed(p256Raw))
        let mldsaKey = try MLDSA65.PublicKey(rawRepresentation: mldsa)
        let p256Key = try P256.Signing.PublicKey(x963Representation: p256Raw)
        let p256Sig = try P256.Signing.ECDSASignature(rawRepresentation: p256Signature)
        #expect(mldsaKey.isValidSignature(mldsaSignature, for: message))
        #expect(p256Key.isValidSignature(p256Sig, for: message))
        #expect(body.node == "finch-bay")
    }

    @Test("while the node has not trusted this Mac the key field waits, and asking again shows it")
    func untrustedMacHoldsTheKeyField() async throws {
        let name = "com.morndo.Morndo.api-key-trust-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "finch-bay", byte: 0x11, trusted: false),
            transport(node: "finch-bay", byte: 0x11, trusted: true),
        ])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.macTrusted == false)
        #expect(sheet.holdsKeyField)
        #expect(sheet.trustCommand == "morndo-node keys trust-mac \(sheet.macFingerprint)")
        #expect(sheet.canPressSend == false)
        await sheet.askAgain()
        #expect(sheet.macTrusted)
        #expect(sheet.holdsKeyField == false)
        #expect(sheet.offeredFingerprint == Self.fingerprint(0x11))
    }

    @Test("the sealed revision is the rules' revision for the chosen provider")
    func sealedRevisionIsTheRulesRevision() async throws {
        let name = "com.morndo.Morndo.api-key-revision-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let privateKey = try XWingMLKEM768X25519.PrivateKey()
        let publicKey = privateKey.publicKey.rawRepresentation
        let hub = MockHub()
        hub.scriptGet("/api-keys", rules([
            providerBody("anthropic", revision: "2026-10-25"),
            providerBody("openai", revision: ""),
        ]))
        hub.scriptCommands([
            transport(node: "finch-bay", publicKey: publicKey, fingerprint: ApiKeyFingerprint.grouped(publicKey)),
            accepted(node: "finch-bay", lastFour: "1111"),
        ])
        let sheet = try openSheet(hub, pins)
        await sheet.loadRules()
        let unnamed = try #require(sheet.rules?.providers.first { $0.id == "openai" })
        sheet.select(unnamed)
        #expect(sheet.providerId.isEmpty)
        let chosen = try #require(sheet.rules?.providers.first { $0.id == "anthropic" })
        sheet.select(chosen)
        #expect(sheet.termsRevisionName == "2026-10-25")
        await sheet.loadTransport(node: "finch-bay")
        sheet.confirmNodeKey()
        sheet.termsAcknowledged = true
        sheet.ownAccount = true
        sheet.capText = "12"
        sheet.keyField = Self.sampleKey
        await sheet.send()
        let command = try JSONDecoder().decode(Cockpit.Command.self, from: try #require(hub.commands.last))
        guard case .accountApiKeyTransfer(let body) = command else {
            Issue.record("the sheet did not send a transfer")
            return
        }
        let context = try #require(Data(base64Encoded: body.transfer.context))
        let enc = try #require(Data(base64Encoded: body.transfer.enc))
        let ciphertext = try #require(Data(base64Encoded: body.transfer.ciphertext))
        var recipient = try HPKE.Recipient(
            privateKey: privateKey,
            ciphersuite: .XWingMLKEM768X25519_SHA256_AES_GCM_256,
            info: context,
            encapsulatedKey: enc
        )
        let plain = try recipient.open(ciphertext, authenticating: context)
        let object = try #require(JSONSerialization.jsonObject(with: plain) as? [String: Any])
        #expect(object["termsRevision"] as? String == chosen.termsRevision)
        #expect(object["termsRevision"] as? String == "2026-10-25")
    }

    @Test("choosing the API key kind with a node already chosen asks that node")
    func choosingTheKindAsksTheChosenNode() async throws {
        let name = "com.morndo.Morndo.api-key-kind-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptGet("/api-keys", rules([providerBody("anthropic", revision: "2026-10-25")]))
        hub.scriptCommands([transport(node: "finch-bay", byte: 0x11)])
        let sheet = try openSheet(hub, pins)
        await sheet.prepare(node: "finch-bay")
        #expect(hub.reads.contains("/api-keys"))
        let asked = String(decoding: try #require(hub.commands.first), as: UTF8.self)
        #expect(asked.contains("account.apiKey.transport"))
        #expect(asked.contains("finch-bay"))
        #expect(sheet.offeredFingerprint == Self.fingerprint(0x11))
    }

    @Test("changing the provider clears the terms and own-account toggles")
    func changingProviderClearsTheToggles() async throws {
        let name = "com.morndo.Morndo.api-key-provider-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let sheet = try openSheet(MockHub(), pins)
        sheet.select(provider("anthropic", revision: "2026-10-25"))
        sheet.termsAcknowledged = true
        sheet.ownAccount = true
        sheet.select(provider("openai", revision: "2026-11-01"))
        #expect(sheet.providerId == "openai")
        #expect(sheet.termsRevisionName == "2026-11-01")
        #expect(sheet.termsAcknowledged == false)
        #expect(sheet.ownAccount == false)
    }

    @Test("an answer for a node other than the one now chosen is dropped")
    func answerForAnotherNodeIsDropped() async throws {
        let name = "com.morndo.Morndo.api-key-stale-tests"
        let pins = try suite(name)
        defer { pins.removePersistentDomain(forName: name) }
        let hub = MockHub()
        hub.scriptCommands([
            transport(node: "finch-bay", byte: 0x11),
            transport(node: "other-bay", byte: 0x22),
        ])
        let sheet = try openSheet(hub, pins)
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.offeredFingerprint == Self.fingerprint(0x11))
        await sheet.loadTransport(node: "finch-bay")
        #expect(sheet.offeredFingerprint == Self.fingerprint(0x11))
        #expect(sheet.offeredFingerprint != Self.fingerprint(0x22))
        #expect(sheet.failure == nil)
    }
}

@MainActor
private func openSheet(_ hub: MockHub, _ pins: UserDefaults) throws -> ApiKeySheetModel {
    try #require(ApiKeySheets.open(hub: hub, pins: pins) as? ApiKeySheetModel, "the API key sheet did not open")
}

private func suite(_ name: String) throws -> UserDefaults {
    let store = try #require(UserDefaults(suiteName: name))
    store.removePersistentDomain(forName: name)
    return store
}

private func kept(_ pins: UserDefaults) -> String {
    pins.dictionaryRepresentation().map { "\($0.key)=\($0.value)" }.joined(separator: "\n")
}

private func pinned(_ pins: UserDefaults, _ node: String) -> Data? {
    guard let text = pins.string(forKey: "morndo.apiKey.pin." + node) else { return nil }
    return Data(base64Encoded: text)
}

private func transport(node: String, byte: UInt8, fingerprint: String? = nil, trusted: Bool = true) -> [String: Any] {
    transport(node: node, publicKey: Data(repeating: byte, count: 1216), fingerprint: fingerprint, trusted: trusted)
}

private func transport(node: String, publicKey: Data, fingerprint: String? = nil, trusted: Bool = true) -> [String: Any] {
    commandResult([
        "node": node,
        "publicKey": publicKey.base64EncodedString(),
        "fingerprint": fingerprint ?? ApiKeyFingerprint.grouped(publicKey),
        "macTrusted": trusted,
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

private func providerBody(_ id: String, revision: String) -> [String: Any] {
    ["id": id, "label": id, "pool": false, "terms": "Sample terms for \(id).", "termsRevision": revision]
}

private func rules(_ providers: [[String: Any]]) -> [String: Any] {
    ["providers": providers, "poolName": "^[a-z][a-z0-9-]{0,30}$", "cap": ["greaterThan": 0, "finite": true]]
}

private func provider(_ id: String, revision: String) -> Cockpit.ApiKeyProvider {
    Cockpit.ApiKeyProvider(id: id, label: id, pool: false, terms: "Sample terms for \(id).", termsRevision: revision)
}

private func prefixed(_ body: Data) -> Data {
    var length = UInt16(body.count).bigEndian
    return withUnsafeBytes(of: &length) { Data($0) } + body
}

private func decodeHex(_ hex: String) throws -> Data {
    try #require(hex.count.isMultiple(of: 2))
    var data = Data()
    data.reserveCapacity(hex.count / 2)
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        data.append(try #require(UInt8(hex[index..<next], radix: 16)))
        index = next
    }
    return data
}

private extension ApiKeySheetTests {
    static func raw(_ byte: UInt8) -> Data { Data(repeating: byte, count: 1216) }
    static func fingerprint(_ byte: UInt8) -> String { ApiKeyFingerprint.grouped(raw(byte)) }
}
