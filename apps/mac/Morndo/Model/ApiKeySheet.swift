// The API key sheet (ADR-0052). The paste lives only in `keyField`. `open` uses software signing keys, so the unit
// tests never touch the Secure Enclave. The accounts sheet uses `live`, which keeps both keys in the enclave.
// A pin is the node's key bytes, kept per node. The fingerprint is computed from those bytes. The hub's stated
// fingerprint is accepted only when it is that value. The first pin is the owner's, and `send` never pins.
import Foundation
import Observation

/// Adding an API key needs macOS 26 (ADR-0052 decision 10). On an older system the sheet says so and offers nothing.
enum ApiKeyMac {
    static let unavailable = "Adding an API key needs macOS 26."
    static let enclave = "This Mac could not keep a signing key in the Secure Enclave."

    static func allows(_ version: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion) -> Bool {
        version.majorVersion >= 26
    }
}

/// What the sheet keeps while the owner adds a key. The paste lives only in `keyField`.
@MainActor
protocol ApiKeySheet: AnyObject {
    /// The node key the owner has confirmed for the node this sheet is on, computed from the pinned bytes.
    var pinnedFingerprint: String? { get }
    /// The node key the hub last returned for this sheet, computed from the key bytes.
    var offeredFingerprint: String? { get }
    /// This node already has a pin, and the key just offered is different bytes.
    var needsConfirmation: Bool { get }
    /// What the sheet says while it refuses that key. Empty when it does not.
    var notice: String { get }
    /// Asks the hub for the node's key-transport key, and introduces this Mac.
    func loadTransport(node: String) async
    /// The owner says the computed fingerprint matches the one printed on the node. This is the only way a pin is written.
    func confirmNodeKey()
    /// The secure field. Empty once `send` has taken the key.
    var keyField: String { get set }
    /// The key kept outside that field. There is none.
    func retainedKey() -> String?
    var termsAcknowledged: Bool { get set }
    var ownAccount: Bool { get set }
    /// Empty until the owner types a cap. There is no default.
    var capText: String { get set }
    /// The offered key is the pinned bytes, the terms and own-account lines are acknowledged, the cap is a positive amount,
    /// and the field holds a key.
    var canSend: Bool { get }
    /// Seals and sends the field, then clears it. Does nothing while `canSend` is false, and never pins.
    func send() async
}

@MainActor
enum ApiKeySheets {
    /// A sheet that signs with software keys. The accounts page uses `ApiKeySheetModel.live` instead.
    static func open(hub: any Hub, pins: UserDefaults) -> (any ApiKeySheet)? {
        guard let signer = try? SoftwareApiKeySigner() else { return nil }
        return ApiKeySheetModel(hub: hub, pins: pins, signer: signer, termsBy: "owner", onAdded: nil)
    }
}

/// One add of an API key. The node key the owner confirms is kept, per node, as the key bytes.
@MainActor @Observable
final class ApiKeySheetModel: ApiKeySheet {
    private static let pinPrefix = "morndo.apiKey.pin."
    static let lied = "This node's fingerprint is not the one its key computes. Nothing was pinned or sent."

    private let hub: any Hub
    private let pins: UserDefaults
    private let signer: any ApiKeySigning
    private let termsBy: String
    private let onAdded: (@MainActor () -> Void)?
    private var transportGeneration = 0

    private(set) var pinnedFingerprint: String?
    private(set) var offeredFingerprint: String?
    private var offeredRaw: Data?
    private var pinnedRaw: Data?
    private var node = ""

    var keyField = ""
    var termsAcknowledged = false
    var ownAccount = false
    var capText = ""
    var providerId = ""
    var providerUsesPool = false
    var poolText = ""
    var hasUnsentInput: Bool { !keyField.isEmpty || !capText.isEmpty || !poolText.isEmpty }
    var termsText = ""
    var termsRevisionName: String?
    private(set) var rules: Cockpit.ApiKeyRules?
    private(set) var rulesFailure: String?
    private(set) var failure: String?
    /// The node has said this Mac is trusted. Until then the key field waits.
    private(set) var macTrusted = false
    /// This Mac's signing-key fingerprint, from the two public keys the node will check.
    let macFingerprint: String

    init(hub: any Hub, pins: UserDefaults, signer: any ApiKeySigning, termsBy: String, onAdded: (@MainActor () -> Void)?) {
        self.hub = hub
        self.pins = pins
        self.signer = signer
        let who = termsBy.trimmingCharacters(in: .whitespacesAndNewlines)
        self.termsBy = who.isEmpty ? "owner" : who
        self.onAdded = onAdded
        macFingerprint = ApiKeyFingerprint.mac(signer)
    }

    /// The app's sheet: both signing keys are created in the Secure Enclave, once, and kept.
    static func live(hub: any Hub, pins: UserDefaults, termsBy: String, onAdded: @escaping @MainActor () -> Void) -> ApiKeySheetModel? {
        guard let signer = try? EnclaveApiKeySigner(store: pins) else { return nil }
        return ApiKeySheetModel(hub: hub, pins: pins, signer: signer, termsBy: termsBy, onAdded: onAdded)
    }

    var needsConfirmation: Bool {
        guard let offeredRaw, let pinnedRaw else { return false }
        return offeredRaw != pinnedRaw
    }

    /// The first add to this node: a key is in hand, the Mac is trusted, and nothing is pinned yet.
    var awaitingOwner: Bool {
        macTrusted && offeredRaw != nil && pinnedRaw == nil
    }

    /// The key field stays put until the node says this Mac is trusted.
    var holdsKeyField: Bool { !macTrusted }

    var notice: String {
        guard needsConfirmation, let offeredFingerprint else { return "" }
        return "This node's key is not the one you confirmed. Compare \(offeredFingerprint), then confirm it."
    }

    var trustCommand: String { "morndo-node keys trust-mac \(macFingerprint)" }

    /// Printed on the node, so the owner can compare it with the fingerprint this Mac computed.
    var fingerprintCommand: String { "morndo-node keys fingerprint" }

    /// The terms, the own-account line and a cap are set, this Mac is trusted, and the pinned bytes are the offered bytes.
    /// The paste is still required before `send` will seal.
    var canPressSend: Bool {
        guard macTrusted, pinMatches, acceptableCap != nil else { return false }
        return termsAcknowledged && ownAccount
    }

    var canSend: Bool {
        canPressSend && !keyField.isEmpty
    }

    /// The comparison block: a node key is in hand, and the pool name matches the hub's rule when this provider uses one.
    var showsSeal: Bool {
        guard offeredFingerprint != nil else { return false }
        if providerUsesPool { return poolAccepted }
        return !providerId.isEmpty
    }

    func loadRules() async {
        do {
            rules = try JSONDecoder().decode(Cockpit.ApiKeyRules.self, from: try await hub.get("/api-keys"))
            rulesFailure = nil
        } catch {
            rules = nil
            rulesFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    /// The API key kind was chosen. When a node is already chosen, ask it.
    func prepare(node: String) async {
        await loadRules()
        if !node.isEmpty { await loadTransport(node: node) }
    }

    /// A provider whose rules carry no revision cannot be chosen. Changing provider clears the two toggles.
    func select(_ provider: Cockpit.ApiKeyProvider) {
        guard let revision = ApiKeySealing.revision(provider.termsRevision) else { return }
        let changing = !providerId.isEmpty && providerId != provider.id
        providerId = provider.id
        providerUsesPool = provider.pool
        termsText = provider.terms
        termsRevisionName = revision
        if !provider.pool { poolText = "" }
        if changing {
            termsAcknowledged = false
            ownAccount = false
        }
    }

    func loadTransport(node: String) async {
        transportGeneration += 1
        let generation = transportGeneration
        let asked = node
        if self.node != asked {
            offeredFingerprint = nil
            offeredRaw = nil
            macTrusted = false
            failure = nil
        }
        self.node = asked
        readPin(for: asked)
        let introduction: Cockpit.CommandAccountApiKeyTransport
        do { introduction = try signedIntroduction(for: asked) }
        catch {
            guard generation == transportGeneration, self.node == asked else { return }
            offeredFingerprint = nil
            offeredRaw = nil
            macTrusted = false
            failure = "This Mac could not introduce itself."
            return
        }
        do {
            let reply = try await act(.accountApiKeyTransport(introduction))
            guard generation == transportGeneration, self.node == asked else { return }
            switch Self.readTransport(reply, for: asked) {
            case .key(let raw, let fingerprint, let trusted):
                offeredRaw = raw
                offeredFingerprint = fingerprint
                macTrusted = trusted
                failure = nil
            case .lie:
                offeredRaw = nil
                offeredFingerprint = nil
                macTrusted = false
                failure = Self.lied
            case .dropped:
                break
            case .unreadable:
                offeredRaw = nil
                offeredFingerprint = nil
                macTrusted = false
                failure = "This node did not answer with a key."
            }
        } catch {
            guard generation == transportGeneration, self.node == asked else { return }
            offeredFingerprint = nil
            offeredRaw = nil
            macTrusted = false
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    func askAgain() async {
        let asked = node
        guard !asked.isEmpty else { return }
        await loadTransport(node: asked)
    }

    func confirmNodeKey() {
        guard let offeredRaw, !node.isEmpty else { return }
        pins.set(offeredRaw.base64EncodedString(), forKey: Self.pinKey(node))
        pinnedRaw = offeredRaw
        pinnedFingerprint = ApiKeyFingerprint.grouped(offeredRaw)
    }

    func retainedKey() -> String? { nil }

    func send() async {
        guard canSend, let offeredRaw, let offeredFingerprint, let cap = acceptableCap else { return }
        guard let revision = ApiKeySealing.revision(termsRevisionName ?? "") else { return }
        let secret = keyField
        let transfer: Cockpit.ApiKeyTransfer
        do {
            let now = hub.hubNow ?? Date()
            let expiry = UInt64(max(0, now.timeIntervalSince1970 * 1000)) + ApiKeySealing.lifetimeMs
            transfer = try ApiKeySealing.seal(
                key: secret, recipient: offeredRaw, nodeId: node, provider: providerId,
                pool: providerUsesPool ? poolText : "", nodeFingerprint: offeredFingerprint,
                termsRevision: revision, termsBy: termsBy, cap: cap, signer: signer, expiry: expiry
            )
        } catch {
            failure = "The key could not be sealed."
            return
        }
        keyField = ""
        do {
            let reply = try await act(.accountApiKeyTransfer(.init(node: node, transfer: transfer)))
            failure = nil
            if Self.wasAccepted(reply) { onAdded?() }
        } catch let error as HubFailure {
            failure = error.words()
        } catch {
            failure = "The hub cannot be reached."
        }
    }

    private var pinMatches: Bool {
        guard let offeredRaw, let pinnedRaw else { return false }
        return offeredRaw == pinnedRaw
    }

    private var poolAccepted: Bool {
        guard let pattern = rules?.poolName, let regex = try? NSRegularExpression(pattern: pattern) else { return false }
        let range = NSRange(poolText.startIndex..., in: poolText)
        guard let match = regex.firstMatch(in: poolText, range: range) else { return false }
        return match.range.location == 0 && match.range.length == range.length
    }

    private var acceptableCap: Double? {
        let floor = Double(rules?.cap.greaterThan ?? 0)
        guard rules?.cap.finite != false else { return nil }
        guard let value = Double(capText.trimmingCharacters(in: .whitespacesAndNewlines)), value.isFinite, value > floor else { return nil }
        return value
    }

    private func signedIntroduction(for node: String) throws -> Cockpit.CommandAccountApiKeyTransport {
        let mldsa = signer.mldsaPublic
        let p256 = signer.p256Public
        let signed = ApiKeySealing.introduction(nodeId: node, mldsaPublic: mldsa, p256Public: p256)
        let signature = try signer.sign(signed)
        return Cockpit.CommandAccountApiKeyTransport(
            mldsaPublic: mldsa.base64EncodedString(),
            mldsaSignature: signature.mldsa.base64EncodedString(),
            node: node,
            p256Public: p256.base64EncodedString(),
            p256Signature: signature.p256.base64EncodedString()
        )
    }

    private func readPin(for node: String) {
        pinnedRaw = nil
        pinnedFingerprint = nil
        guard let text = pins.string(forKey: Self.pinKey(node)),
              let raw = Data(base64Encoded: text), raw.count == 1216
        else { return }
        pinnedRaw = raw
        pinnedFingerprint = ApiKeyFingerprint.grouped(raw)
    }

    private static func pinKey(_ node: String) -> String { pinPrefix + node }

    private func act(_ command: Cockpit.Command) async throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try await hub.act(try encoder.encode(command), key: hub.actionKeys.fresh())
    }

    private enum TransportRead {
        case key(Data, String, Bool)
        case lie
        case dropped
        case unreadable
    }

    private static func readTransport(_ data: Data, for node: String) -> TransportRead {
        guard let answer = (try? JSONDecoder().decode(Cockpit.CommandResult.self, from: data))?.apiKey else { return .unreadable }
        guard case .transport(let transport) = answer else { return .unreadable }
        guard transport.node == node else { return .dropped }
        guard let raw = Data(base64Encoded: transport.publicKey), raw.count == 1216 else { return .unreadable }
        let computed = ApiKeyFingerprint.grouped(raw)
        guard computed == transport.fingerprint else { return .lie }
        return .key(raw, computed, transport.macTrusted)
    }

    private static func wasAccepted(_ data: Data) -> Bool {
        guard let answer = (try? JSONDecoder().decode(Cockpit.CommandResult.self, from: data))?.apiKey,
              case .accepted(let accepted) = answer
        else { return false }
        return accepted.outcome == .accepted
    }
}
