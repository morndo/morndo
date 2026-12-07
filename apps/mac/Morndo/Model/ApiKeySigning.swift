// The two signing keys on an API-key transfer (ADR-0052 decision 4). The app keeps them in the Secure Enclave.
// The unit tests use software keys of the same algorithms and never call the enclave signer.
import CryptoKit
import Foundation

struct ApiKeySignature: Sendable {
    var mldsa: Data
    var p256: Data
}

@MainActor
protocol ApiKeySigning: AnyObject {
    /// Raw ML-DSA-65 public key, 1952 bytes.
    var mldsaPublic: Data { get }
    /// Uncompressed P-256 point, 65 bytes, 0x04 || x || y.
    var p256Public: Data { get }
    func sign(_ data: Data) throws -> ApiKeySignature
}

enum ApiKeyFingerprint {
    /// First 160 bits of SHA-256, five groups of eight hex digits (ADR-0052 decision 2).
    static func grouped(_ data: Data) -> String {
        let digest = Data(SHA256.hash(data: data).prefix(20))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return stride(from: 0, to: 40, by: 8).map { offset in
            let start = hex.index(hex.startIndex, offsetBy: offset)
            let end = hex.index(start, offsetBy: 8)
            return String(hex[start..<end])
        }.joined(separator: " ")
    }

    @MainActor
    static func mac(_ signer: any ApiKeySigning) -> String {
        grouped(signer.mldsaPublic + signer.p256Public)
    }
}

/// CryptoKit software keys. `ApiKeySheets.open` uses this so a unit test never touches the Secure Enclave.
@MainActor
final class SoftwareApiKeySigner: ApiKeySigning {
    private let mldsa: MLDSA65.PrivateKey
    private let p256: P256.Signing.PrivateKey

    init() throws {
        mldsa = try MLDSA65.PrivateKey()
        p256 = P256.Signing.PrivateKey()
    }

    var mldsaPublic: Data { mldsa.publicKey.rawRepresentation }
    var p256Public: Data { p256.publicKey.x963Representation }

    func sign(_ data: Data) throws -> ApiKeySignature {
        ApiKeySignature(mldsa: try mldsa.signature(for: data), p256: try p256.signature(for: data).rawRepresentation)
    }
}

/// Both keys live in the Secure Enclave, created once. Their handles stay in the app's defaults so the next launch
/// signs with the same keys. The handles are not the private keys.
@MainActor
final class EnclaveApiKeySigner: ApiKeySigning {
    private let mldsa: SecureEnclave.MLDSA65.PrivateKey
    private let p256: SecureEnclave.P256.Signing.PrivateKey

    init(store: UserDefaults) throws {
        mldsa = try Self.mldsaKey(store)
        p256 = try Self.p256Key(store)
    }

    var mldsaPublic: Data { mldsa.publicKey.rawRepresentation }
    var p256Public: Data { p256.publicKey.x963Representation }

    func sign(_ data: Data) throws -> ApiKeySignature {
        ApiKeySignature(mldsa: try mldsa.signature(for: data), p256: try p256.signature(for: data).rawRepresentation)
    }

    private static func mldsaKey(_ store: UserDefaults) throws -> SecureEnclave.MLDSA65.PrivateKey {
        let name = "morndo.apiKey.mldsa"
        if let saved = store.data(forKey: name), let existing = try? SecureEnclave.MLDSA65.PrivateKey(dataRepresentation: saved) {
            return existing
        }
        let created = try SecureEnclave.MLDSA65.PrivateKey()
        store.set(created.dataRepresentation, forKey: name)
        return created
    }

    private static func p256Key(_ store: UserDefaults) throws -> SecureEnclave.P256.Signing.PrivateKey {
        let name = "morndo.apiKey.p256"
        if let saved = store.data(forKey: name), let existing = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: saved) {
            return existing
        }
        let created = try SecureEnclave.P256.Signing.PrivateKey()
        store.set(created.dataRepresentation, forKey: name)
        return created
    }
}
