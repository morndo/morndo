// What this Mac keeps of its sign-in to a hub (sign-in part B, H3.4): the device token, in the Keychain only, one item
// per hub origin.

import Foundation
import MorndoCore
import Security

/// A hub address's origin (scheme, host and port): what a sign-in belongs to. Two module addresses on one origin share
/// one token.
struct HubOrigin: Hashable, Sendable, CustomStringConvertible {
    /// `https://hub.example.test`, `http://127.0.0.1:4100`: the Keychain item's account.
    let value: String
    /// How the window names the hub: its host, with the port when the address has one.
    let name: String
    /// Whether a token may go to this hub: its address is https, or http on this Mac itself (localhost, 127.0.0.0/8, ::1:
    /// the stand-in, a local hub). Plain http anywhere else would send the code, the token and every request in clear.
    let isSecure: Bool

    init?(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host(percentEncoded: false)?.lowercased(), !host.isEmpty else { return nil }
        let standard = scheme == "https" ? 443 : 80
        let port = url.port.flatMap { $0 == standard ? nil : $0 }
        let shown = host.contains(":") ? "[\(host)]" : host
        name = shown + (port.map { ":\($0)" } ?? "")
        value = "\(scheme)://\(name)"
        isSecure = scheme == "https" || Self.isLoopback(host)
    }

    private static func isLoopback(_ host: String) -> Bool {
        if host == "localhost" || host == "::1" { return true }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        guard octets.count == 4, octets.allSatisfy({ !$0.isEmpty && $0.count <= 3 && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }),
              octets.allSatisfy({ Int($0).map { $0 <= 255 } ?? false }) else { return false }
        return octets[0] == "127"
    }

    var description: String { value }
}

/// What the address fields and the signed-out page say about an address that cannot carry a sign-in.
enum HubAddressWarning {
    static let insecure = "This hub's address is not secure. Use its https address."

    /// The line for an address as typed, or nil when it is fine or not an address yet.
    static func words(for text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let origin = HubOrigin(url), !origin.isSecure else { return nil }
        return insecure
    }
}

/// This Mac's device token for a hub. It never prints: a log line, a test's failure, a crash report or a dump that names
/// one shows no secret. Only the Keychain store and the core read `secret`.
struct DeviceToken: Sendable, Hashable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let secret: String

    init(_ secret: String) { self.secret = secret }

    var description: String { "DeviceToken(redacted)" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: [], displayStyle: .struct) }
}

/// Where the tokens are kept: the Keychain in the app, memory in the tests.
protocol TokenStore: Sendable {
    func load(_ origin: HubOrigin) async throws -> DeviceToken?
    func save(_ token: DeviceToken, for origin: HubOrigin) async throws
    func delete(_ origin: HubOrigin) async throws
}

/// A Keychain call that did not succeed, by its status alone (never the item's data).
struct KeychainFailure: Error, Equatable {
    let status: OSStatus
}

/// The Keychain: one generic password per hub origin, the service named for the app and the account the origin, readable
/// only while this Mac is unlocked (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) and never synchronizable.
///
/// Apple's `kSecAttrAccessible` applies on macOS only to the data protection keychain (`kSecUseDataProtectionKeychain`),
/// whose access groups come from entitlements a provisioning profile authorizes (TN3137). Every call asks for that
/// keychain first. A build without such a profile (an ad-hoc signed one, as this project builds today) is refused it
/// (`errSecMissingEntitlement` on an add); it then keeps the same item in the login keychain, which never synchronizes,
/// where `kSecAttrAccessible` does not apply and the item's access list, not an access group, decides which app reads it.
struct KeychainTokenStore: TokenStore {
    /// The app's own service. The tests name their own. `scripts/release.py isolate` finds the Mac's two literals by
    /// their exact lines, so a rehearsal never opens the real items.
    #if os(macOS)
    static let appService = "com.morndo.Morndo"
    #else
    static var appService: String { "com.morndo.Morndo.ios" }
    #endif

    let service: String
    private let backend: any KeychainBackend

    init(service: String = KeychainTokenStore.appService, backend: any KeychainBackend = SystemKeychain()) {
        self.service = service
        self.backend = backend
    }

    func load(_ origin: HubOrigin) async throws -> DeviceToken? {
        guard let data = try await KeychainItems.load(service: service, account: origin.value, backend: backend) else { return nil }
        guard let secret = String(data: data, encoding: .utf8), !secret.isEmpty else { throw KeychainFailure(status: errSecDecode) }
        return DeviceToken(secret)
    }

    func save(_ token: DeviceToken, for origin: HubOrigin) async throws {
        try await KeychainItems.save(Data(token.secret.utf8), service: service, account: origin.value, label: "Morndo sign-in", backend: backend)
    }

    func delete(_ origin: HubOrigin) async throws {
        try await KeychainItems.delete(service: service, account: origin.value, backend: backend)
    }
}

/// The Keychain calls the token and the pin both use, one item per origin. The system's (`SystemKeychain`) in the app; a
/// double in the tests, which can fail a write.
protocol KeychainBackend: Sendable {
    /// The item's data; nil when there is none; an error when it is there and cannot be read.
    func copy(service: String, account: String) throws -> Data?
    /// Replaces the item's data in place. False when there is no such item.
    func update(service: String, account: String, data: Data) throws -> Bool
    func add(service: String, account: String, data: Data, label: String) throws
    func delete(service: String, account: String) throws
}

/// The Keychain's generic passwords as the token and the pin both keep them (see `KeychainTokenStore`). The data is the
/// caller's; this knows no format. A write never deletes first: an item that is there is updated in place, one that is not
/// is added, so a write that fails leaves what was there.
enum KeychainItems {
    // SecItem calls block their thread (Apple: call them from an async function or a background queue), so each runs off
    // the main actor.
    static func load(service: String, account: String, backend: any KeychainBackend) async throws -> Data? {
        try await Task.detached { try backend.copy(service: service, account: account) }.value
    }

    static func save(_ data: Data, service: String, account: String, label: String, backend: any KeychainBackend) async throws {
        try await Task.detached {
            if try backend.update(service: service, account: account, data: data) { return }
            try backend.add(service: service, account: account, data: data, label: label)
        }.value
    }

    static func delete(service: String, account: String, backend: any KeychainBackend) async throws {
        try await Task.detached { try backend.delete(service: service, account: account) }.value
    }
}

/// The system Keychain: the data protection keychain first, the login keychain when this build may not use it.
struct SystemKeychain: KeychainBackend {
    func copy(service: String, account: String) throws -> Data? {
        var found: CFTypeRef?
        var query = Self.item(service, account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        #if os(macOS)
        // A build that may not use the data protection keychain finds nothing there (Security answers "not found",
        // not "missing entitlement", to a search): it then reads the login keychain.
        var status = SecItemCopyMatching(Self.protected(query) as CFDictionary, &found)
        if status == errSecItemNotFound || status == errSecMissingEntitlement {
            found = nil
            status = SecItemCopyMatching(query as CFDictionary, &found)
        }
        #else
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        #endif
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainFailure(status: status) }
        guard let data = found as? Data else { throw KeychainFailure(status: errSecDecode) }
        return data
    }

    func update(service: String, account: String, data: Data) throws -> Bool {
        let query = Self.item(service, account)
        let change: [String: Any] = [kSecValueData as String: data]
        #if os(macOS)
        var status = SecItemUpdate(Self.protected(query) as CFDictionary, change as CFDictionary)
        if status == errSecItemNotFound || status == errSecMissingEntitlement {
            status = SecItemUpdate(query as CFDictionary, change as CFDictionary)
        }
        #else
        let status = SecItemUpdate(query as CFDictionary, change as CFDictionary)
        #endif
        if status == errSecItemNotFound { return false }
        guard status == errSecSuccess else { throw KeychainFailure(status: status) }
        return true
    }

    func add(service: String, account: String, data: Data, label: String) throws {
        var item = Self.item(service, account)
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        item[kSecAttrLabel as String] = label
        #if os(macOS)
        var added = SecItemAdd(Self.protected(item) as CFDictionary, nil)
        if added == errSecMissingEntitlement { added = SecItemAdd(item as CFDictionary, nil) }
        #else
        let added = SecItemAdd(item as CFDictionary, nil)
        #endif
        guard added == errSecSuccess else { throw KeychainFailure(status: added) }
    }

    /// Deletes the origin's item from both keychains, so no copy is left anywhere.
    func delete(service: String, account: String) throws {
        let query = Self.item(service, account)
        #if os(macOS)
        let statuses = [SecItemDelete(Self.protected(query) as CFDictionary), SecItemDelete(query as CFDictionary)]
        #else
        let statuses = [SecItemDelete(query as CFDictionary)]
        #endif
        for status in statuses {
            guard status == errSecSuccess || status == errSecItemNotFound || status == errSecMissingEntitlement else {
                throw KeychainFailure(status: status)
            }
        }
    }

    /// The item of one origin: a generic password, the service and the account, never synchronizable.
    private static func item(_ service: String, _ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
    }

    #if os(macOS)
    /// The same query on the data protection keychain.
    private static func protected(_ query: [String: Any]) -> [String: Any] {
        var protected = query
        protected[kSecUseDataProtectionKeychain as String] = true
        return protected
    }
    #endif
}

#if DEBUG
/// Debug builds only, for the UI tests (`--forget-keychain`): removes the token, the owed sign-out and the pin that a run
/// kept under its own Keychain service, through the app's own Keychain code, so the run leaves nothing behind and no
/// dialog asks anyone.
enum DebugForget {
    static func run(service: String, origins: [HubOrigin]) async {
        let tokens = KeychainTokenStore(service: service)
        let pending = KeychainTokenStore(service: service + ".pending-sign-out")
        let pins = KeychainPinStore(service: service + ".pin")
        for origin in Set(origins) {
            try? await tokens.delete(origin)
            try? await pending.delete(origin)
            try? await pins.delete(origin)
        }
    }
}
#endif

/// Where the pins are kept: the Keychain in the app, memory in the tests. A pin is the hub's identity key and the newest
/// statement of the TLS keys it signed (S8a, H50, H51): not a secret, but a Mac must not lose or swap it unseen, so it
/// takes the token's rules.
protocol PinStore: Sendable {
    /// The pin kept for an origin; nil when there is none, and an error when the item is there and cannot be read.
    func load(_ origin: HubOrigin) async throws -> HubPin?
    func save(_ pin: HubPin, for origin: HubOrigin) async throws
    func delete(_ origin: HubOrigin) async throws
}

/// The pin items: one per hub origin, in a service of their own beside the token's. A pin outlives sign-out, revocation
/// and a lost token: only its own delete removes it, and the app never calls that for any of those.
struct KeychainPinStore: PinStore {
    /// The app's own pin service. The tests name their own.
    #if os(macOS)
    static let appService = "com.morndo.Morndo.pin"
    #else
    static var appService: String { "com.morndo.Morndo.ios.pin" }
    #endif

    let service: String
    private let backend: any KeychainBackend

    init(service: String = KeychainPinStore.appService, backend: any KeychainBackend = SystemKeychain()) {
        self.service = service
        self.backend = backend
    }

    func load(_ origin: HubOrigin) async throws -> HubPin? {
        guard let data = try await KeychainItems.load(service: service, account: origin.value, backend: backend) else { return nil }
        guard let pin = StoredPin.decode(data) else { throw KeychainFailure(status: errSecDecode) }
        return pin
    }

    func save(_ pin: HubPin, for origin: HubOrigin) async throws {
        try await KeychainItems.save(StoredPin.encode(pin), service: service, account: origin.value, label: "Morndo hub identity", backend: backend)
    }

    func delete(_ origin: HubOrigin) async throws {
        try await KeychainItems.delete(service: service, account: origin.value, backend: backend)
    }
}

/// A pin as the Keychain holds it: the four strings the core gave, as JSON.
enum StoredPin {
    private struct Fields: Codable {
        let publicKey: String
        let fingerprint: String
        let statement: String
        let statementSignature: String
    }

    static func encode(_ pin: HubPin) -> Data {
        let fields = Fields(publicKey: pin.publicKey, fingerprint: pin.fingerprint, statement: pin.statement, statementSignature: pin.statementSignature)
        return (try? JSONEncoder().encode(fields)) ?? Data()
    }

    static func decode(_ data: Data) -> HubPin? {
        guard let fields = try? JSONDecoder().decode(Fields.self, from: data), !fields.fingerprint.isEmpty else { return nil }
        return HubPin(publicKey: fields.publicKey, fingerprint: fields.fingerprint, statement: fields.statement, statementSignature: fields.statementSignature)
    }
}

/// Pins in memory, for the tests and for an app model made without the Keychain.
final class MemoryPinStore: PinStore, @unchecked Sendable {
    private let lock = NSLock()
    private var pins: [HubOrigin: HubPin] = [:]

    func load(_ origin: HubOrigin) async throws -> HubPin? { peek(origin) }
    func save(_ pin: HubPin, for origin: HubOrigin) async throws { lock.withLock { pins[origin] = pin } }
    func delete(_ origin: HubOrigin) async throws { _ = lock.withLock { pins.removeValue(forKey: origin) } }

    /// What is kept for an origin now.
    func peek(_ origin: HubOrigin) -> HubPin? { lock.withLock { pins[origin] } }
}

/// How a hub's key is shown: the console's form (`formatFingerprint`), sixty-four hex digits in groups of four.
enum HubFingerprint {
    /// `fingerprint` as the core names it. A TLS key the pinned statement does not list comes back as its SPKI hash in
    /// base64url: that is shown as it is. An empty answer is "none shown".
    static func display(_ fingerprint: String) -> String {
        if fingerprint.isEmpty { return "none shown" }
        guard fingerprint.count == 64, fingerprint.allSatisfy(\.isHexDigit) else { return fingerprint }
        let hex = Array(fingerprint.lowercased())
        return stride(from: 0, to: hex.count, by: 4).map { String(hex[$0..<min($0 + 4, hex.count)]) }.joined(separator: " ")
    }
}

/// Tokens in memory, for the tests and for an app model made without the Keychain.
final class MemoryTokenStore: TokenStore, @unchecked Sendable {
    private let lock = NSLock()
    private var tokens: [HubOrigin: DeviceToken] = [:]

    func load(_ origin: HubOrigin) async throws -> DeviceToken? { peek(origin) }
    func save(_ token: DeviceToken, for origin: HubOrigin) async throws { lock.withLock { tokens[origin] = token } }
    func delete(_ origin: HubOrigin) async throws { _ = lock.withLock { tokens.removeValue(forKey: origin) } }

    /// What is kept for an origin now.
    func peek(_ origin: HubOrigin) -> DeviceToken? { lock.withLock { tokens[origin] } }
}
