// The API key sheet the unit tests drive. `open` stays nil until that sheet exists, so the tests fail on the
// behavior they name. The app will seal with Secure Enclave keys; these tests never touch the enclave or the keychain.
import Foundation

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
    /// Nil until the sheet is built. The unit tests stop here.
    static func open(hub _: any Hub, pins _: UserDefaults) -> (any ApiKeySheet)? {
        nil
    }
}
