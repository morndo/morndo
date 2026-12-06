// The API key sheet (ADR-0052). The paste lives only in `keyField`. `open` uses software signing keys, so the unit
// tests never touch the Secure Enclave. The accounts sheet uses `live`, which keeps both keys in the enclave.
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

struct ApiKeyRules: Decodable, Equatable, Sendable {
    struct Provider: Decodable, Equatable, Identifiable, Sendable {
        var id: String
        var label: String
        var pool: Bool
        var terms: String
        /// Set when the hub names the catalog revision. Today's rules do not.
        var termsRevision: String?
    }

    struct Cap: Decodable, Equatable, Sendable {
        var greaterThan: Double
        var finite: Bool
    }

    var providers: [Provider]
    /// The pool-name rule, as a regular expression.
    var poolName: String
    var cap: Cap
}

/// What the sheet keeps while the owner adds a key. The paste lives only in `keyField`.
@MainActor
protocol ApiKeySheet: AnyObject {
    /// The node key the owner has confirmed, read back from the store `open` was given.
    var pinnedFingerprint: String? { get }
    /// The node key the hub last returned for this sheet.
    var offeredFingerprint: String? { get }
    /// The hub's key is not the one the owner confirmed.
    var needsConfirmation: Bool { get }
    /// What the sheet says while it refuses that key. Empty when it does not.
    var notice: String { get }
    /// Asks the hub for the node's key-transport key.
    func loadTransport(node: String) async
    /// The owner confirms the key the hub just offered. The first one is kept; a later confirmation replaces it.
    func confirmNodeKey()
    /// The secure field. Empty once `send` has taken the key.
    var keyField: String { get set }
    /// The key kept outside that field. There is none.
    func retainedKey() -> String?
    var termsAcknowledged: Bool { get set }
    var ownAccount: Bool { get set }
    /// Empty until the owner types a cap. There is no default.
    var capText: String { get set }
    /// The offered key is confirmed, the terms and own-account lines are acknowledged, the cap is a positive amount,
    /// and the field holds a key.
    var canSend: Bool { get }
    /// Seals and sends the field, then clears it. Does nothing while `canSend` is false.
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

/// One add of an API key. The node key the owner confirms is kept in the defaults it was given.
@MainActor @Observable
final class ApiKeySheetModel: ApiKeySheet {
    private static let pinnedKey = "morndo.apiKey.pinned"
    private static let pinPrefix = "morndo.apiKey.pin."
    private static let materialPrefix = "morndo.apiKey.material."

    private let hub: any Hub
    private let pins: UserDefaults
    private let signer: any ApiKeySigning
    private let termsBy: String
    private let onAdded: (@MainActor () -> Void)?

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
    var termsText = ""
    var termsRevisionName: String?
    private(set) var rules: ApiKeyRules?
    private(set) var rulesFailure: String?
    private(set) var failure: String?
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
        pinnedFingerprint = pins.string(forKey: Self.pinnedKey)
    }

    /// The app's sheet: both signing keys are created in the Secure Enclave, once, and kept.
    static func live(hub: any Hub, pins: UserDefaults, termsBy: String, onAdded: @escaping @MainActor () -> Void) -> ApiKeySheetModel? {
        guard let signer = try? EnclaveApiKeySigner(store: pins) else { return nil }
        return ApiKeySheetModel(hub: hub, pins: pins, signer: signer, termsBy: termsBy, onAdded: onAdded)
    }

    var needsConfirmation: Bool {
        guard let offeredFingerprint, let pinnedFingerprint else { return false }
        if offeredFingerprint != pinnedFingerprint { return true }
        if let offeredRaw, let pinnedRaw, offeredRaw != pinnedRaw { return true }
        return false
    }

    var notice: String {
        guard needsConfirmation, let offeredFingerprint else { return "" }
        return "This node's key is not the one you confirmed. Compare \(offeredFingerprint), then confirm it."
    }

    var trustCommand: String { "morndo-node keys trust-mac \(macFingerprint)" }

    /// The terms, the own-account line and a cap are set, and this node's key is not waiting for a confirmation.
    /// The paste is still required before `send` will seal.
    var canPressSend: Bool {
        guard offeredFingerprint != nil, !needsConfirmation, acceptableCap != nil else { return false }
        return termsAcknowledged && ownAccount
    }

    var canSend: Bool {
        guard canPressSend, !keyField.isEmpty, pinnedFingerprint == offeredFingerprint else { return false }
        return true
    }

    /// The comparison block: a node key is in hand, and the pool name matches the hub's rule when this provider uses one.
    var showsSeal: Bool {
        guard offeredFingerprint != nil else { return false }
        if providerUsesPool { return poolAccepted }
        return !providerId.isEmpty
    }

    func loadRules() async {
        do {
            rules = try JSONDecoder().decode(ApiKeyRules.self, from: try await hub.get("/api-keys"))
            rulesFailure = nil
        } catch {
            rules = nil
            rulesFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    func loadTransport(node: String) async {
        self.node = node
        if let saved = pins.string(forKey: Self.pinPrefix + node) {
            pinnedFingerprint = saved
            pinnedRaw = Data(base64Encoded: pins.string(forKey: Self.materialPrefix + node) ?? "")
        }
        do {
            let reply = try await act(.accountApiKeyTransport(.init(node: node)))
            guard let key = Self.readTransport(reply) else {
                offeredFingerprint = nil
                offeredRaw = nil
                failure = "This node did not answer with a key."
                return
            }
            offeredFingerprint = key.fingerprint
            offeredRaw = key.publicKey
            failure = nil
        } catch {
            offeredFingerprint = nil
            offeredRaw = nil
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    func confirmNodeKey() {
        guard let offeredFingerprint, let offeredRaw, !node.isEmpty else { return }
        pins.set(offeredFingerprint, forKey: Self.pinnedKey)
        pins.set(offeredFingerprint, forKey: Self.pinPrefix + node)
        pins.set(offeredRaw.base64EncodedString(), forKey: Self.materialPrefix + node)
        pinnedFingerprint = offeredFingerprint
        pinnedRaw = offeredRaw
    }

    func retainedKey() -> String? { nil }

    func send() async {
        if pinnedFingerprint == nil { confirmNodeKey() }
        guard canSend, let offeredRaw, let cap = acceptableCap else { return }
        let secret = keyField
        let transfer: Cockpit.ApiKeyTransfer
        do {
            let now = hub.hubNow ?? Date()
            let expiry = UInt64(max(0, now.timeIntervalSince1970 * 1000)) + ApiKeySealing.lifetimeMs
            transfer = try ApiKeySealing.seal(
                key: secret, recipient: offeredRaw, nodeId: node, provider: providerId,
                pool: providerUsesPool ? poolText : "", nodeFingerprint: offeredFingerprint ?? "",
                termsRevision: ApiKeySealing.revision(named: termsRevisionName, terms: termsText),
                termsBy: termsBy, cap: cap, signer: signer, expiry: expiry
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

    private var poolAccepted: Bool {
        guard let pattern = rules?.poolName, let regex = try? NSRegularExpression(pattern: pattern) else { return false }
        let range = NSRange(poolText.startIndex..., in: poolText)
        guard let match = regex.firstMatch(in: poolText, range: range) else { return false }
        return match.range.location == 0 && match.range.length == range.length
    }

    private var acceptableCap: Double? {
        let floor = rules?.cap.greaterThan ?? 0
        guard let value = Double(capText.trimmingCharacters(in: .whitespacesAndNewlines)), value.isFinite, value > floor else { return nil }
        return value
    }

    private func act(_ command: Cockpit.Command) async throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try await hub.act(try encoder.encode(command), key: hub.actionKeys.fresh())
    }

    private static func readTransport(_ data: Data) -> (fingerprint: String, publicKey: Data)? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let apiKey = object["apiKey"] as? [String: Any],
              let fingerprint = apiKey["fingerprint"] as? String,
              let publicKey = apiKey["publicKey"] as? String,
              let raw = Data(base64Encoded: publicKey),
              raw.count == 1216, !fingerprint.isEmpty
        else { return nil }
        return (fingerprint, raw)
    }

    private static func wasAccepted(_ data: Data) -> Bool {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let apiKey = object["apiKey"] as? [String: Any]
        else { return false }
        return apiKey["outcome"] as? String == "accepted"
    }
}
