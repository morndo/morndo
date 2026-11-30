// What this Mac keeps of its sign-in to a hub (sign-in part B, H3.4): the device token, in the Keychain only, one item
// per hub origin.

import Foundation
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
    /// The app's own service. The tests name their own.
    static let appService = "com.morndo.Morndo"

    let service: String

    init(service: String = KeychainTokenStore.appService) {
        self.service = service
    }

    // SecItem calls block their thread (Apple: call them from an async function or a background queue), so each runs off
    // the main actor.
    func load(_ origin: HubOrigin) async throws -> DeviceToken? {
        let (service, account) = (service, origin.value)
        return try await Task.detached {
            var found: CFTypeRef?
            var query = Self.item(service, account)
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            // A build that may not use the data protection keychain finds nothing there (Security answers "not found",
            // not "missing entitlement", to a search): it then reads the login keychain.
            var status = SecItemCopyMatching(Self.protected(query) as CFDictionary, &found)
            if status == errSecItemNotFound || status == errSecMissingEntitlement {
                found = nil
                status = SecItemCopyMatching(query as CFDictionary, &found)
            }
            if status == errSecItemNotFound { return nil }
            guard status == errSecSuccess else { throw KeychainFailure(status: status) }
            guard let data = found as? Data, let secret = String(data: data, encoding: .utf8), !secret.isEmpty else {
                throw KeychainFailure(status: errSecDecode)
            }
            return DeviceToken(secret)
        }.value
    }

    func save(_ token: DeviceToken, for origin: HubOrigin) async throws {
        let (service, account) = (service, origin.value)
        try await Task.detached {
            // One item per origin: a new sign-in replaces the old one, wherever it was kept.
            try Self.remove(service, account)
            var item = Self.item(service, account)
            item[kSecValueData as String] = Data(token.secret.utf8)
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            item[kSecAttrLabel as String] = "Morndo sign-in"
            var added = SecItemAdd(Self.protected(item) as CFDictionary, nil)
            if added == errSecMissingEntitlement { added = SecItemAdd(item as CFDictionary, nil) }
            guard added == errSecSuccess else { throw KeychainFailure(status: added) }
        }.value
    }

    func delete(_ origin: HubOrigin) async throws {
        let (service, account) = (service, origin.value)
        try await Task.detached { try Self.remove(service, account) }.value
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

    /// The same query on the data protection keychain.
    private static func protected(_ query: [String: Any]) -> [String: Any] {
        var protected = query
        protected[kSecUseDataProtectionKeychain as String] = true
        return protected
    }

    /// Deletes the origin's item from both keychains, so no copy is left anywhere.
    private static func remove(_ service: String, _ account: String) throws {
        let query = item(service, account)
        for status in [SecItemDelete(protected(query) as CFDictionary), SecItemDelete(query as CFDictionary)] {
            guard status == errSecSuccess || status == errSecItemNotFound || status == errSecMissingEntitlement else {
                throw KeychainFailure(status: status)
            }
        }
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
