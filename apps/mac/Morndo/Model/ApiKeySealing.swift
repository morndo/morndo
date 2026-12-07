// Seals one API key the way the node opens it (ADR-0052 decisions 3 and 6). The info and the associated data are the
// same context bytes. Both signatures cover the encapsulation, the ciphertext and that context.
import CryptoKit
import Foundation

enum ApiKeySealError: Error {
    case seal
}

@MainActor
enum ApiKeySealing {
    /// Five minutes, the lifetime the node accepts (ADR-0052 decision 6).
    static let lifetimeMs: UInt64 = 300_000

    /// The rules' revision for the provider. A provider with none, or with "unknown", cannot be sealed.
    static func revision(_ named: String) -> String? {
        let trimmed = named.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "unknown", trimmed.count <= 64, !trimmed.contains("\n") else { return nil }
        return trimmed
    }

    /// The bytes both of this Mac's keys sign when the sheet asks a node for its key.
    /// `morndo-mac-intro/v1\0`, then the node id, the ML-DSA-65 public key and the P-256 public key,
    /// each with a 2-byte big-endian length.
    nonisolated static func introduction(nodeId: String, mldsaPublic: Data, p256Public: Data) -> Data {
        var bytes = Data("morndo-mac-intro/v1\0".utf8)
        bytes.append(lengthPrefixed(Data(nodeId.utf8)))
        bytes.append(lengthPrefixed(mldsaPublic))
        bytes.append(lengthPrefixed(p256Public))
        return bytes
    }

    static func seal(
        key: String, recipient: Data, nodeId: String, provider: String, pool: String, nodeFingerprint: String,
        termsRevision: String, termsBy: String, cap: Double, signer: any ApiKeySigning, expiry: UInt64
    ) throws -> Cockpit.ApiKeyTransfer {
        let mldsaPublic = signer.mldsaPublic
        let p256Public = signer.p256Public
        guard mldsaPublic.count == 1952, p256Public.count == 65, p256Public.first == 0x04 else { throw ApiKeySealError.seal }
        guard cap.isFinite, cap > 0, !termsBy.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw ApiKeySealError.seal }
        let macFingerprint = ApiKeyFingerprint.grouped(mldsaPublic + p256Public)
        let transferId = randomId()
        let context = contextBytes(
            transferId: transferId, nodeId: nodeId, provider: provider, pool: pool,
            nodeFingerprint: nodeFingerprint, macFingerprint: macFingerprint, expiry: expiry
        )
        var plain = try plaintext(key: key, termsRevision: termsRevision, termsBy: termsBy, cap: cap)
        defer { plain.resetBytes(in: 0..<plain.count) }

        let recipientKey = try XWingMLKEM768X25519.PublicKey(rawRepresentation: recipient)
        var sender = try HPKE.Sender(
            recipientKey: recipientKey,
            ciphersuite: .XWingMLKEM768X25519_SHA256_AES_GCM_256,
            info: context
        )
        let ciphertext = try sender.seal(plain, authenticating: context)
        let enc = sender.encapsulatedKey
        guard enc.count == 1120, ciphertext.count == plain.count + 16 else { throw ApiKeySealError.seal }

        let signed = signedBytes(enc: enc, ciphertext: ciphertext, context: context)
        let signature = try signer.sign(signed)
        guard signature.mldsa.count == 3309, signature.p256.count == 64 else { throw ApiKeySealError.seal }

        return Cockpit.ApiKeyTransfer(
            id: "kt-\(hex(transferId))",
            ciphertext: ciphertext.base64EncodedString(),
            context: context.base64EncodedString(),
            enc: enc.base64EncodedString(),
            mldsaPublic: mldsaPublic.base64EncodedString(),
            mldsaSignature: signature.mldsa.base64EncodedString(),
            p256Public: p256Public.base64EncodedString(),
            p256Signature: signature.p256.base64EncodedString()
        )
    }

    private static func plaintext(key: String, termsRevision: String, termsBy: String, cap: Double) throws -> Data {
        let object: [String: Any] = [
            "v": 1,
            "key": key,
            "termsRevision": termsRevision,
            "termsBy": termsBy.trimmingCharacters(in: .whitespacesAndNewlines),
            "ownAccount": true,
            "cap": cap,
        ]
        return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }

    private static func contextBytes(
        transferId: Data, nodeId: String, provider: String, pool: String,
        nodeFingerprint: String, macFingerprint: String, expiry: UInt64
    ) -> Data {
        var context = Data("morndo-api-key/v1\0".utf8)
        context.append(transferId)
        for field in [nodeId, provider, pool, nodeFingerprint, macFingerprint] {
            context.append(u16(field))
        }
        context.append(be64(expiry))
        return context
    }

    private static func signedBytes(enc: Data, ciphertext: Data, context: Data) -> Data {
        var signed = Data("morndo-api-key-sig/v1\0".utf8)
        for part in [enc, ciphertext, context] {
            signed.append(be32(UInt32(part.count)))
            signed.append(part)
        }
        return signed
    }

    private static func randomId() -> Data {
        var bytes = [UInt8](repeating: 0, count: 16)
        for index in bytes.indices { bytes[index] = UInt8.random(in: .min ... .max) }
        return Data(bytes)
    }

    private static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    nonisolated private static func lengthPrefixed(_ body: Data) -> Data {
        be16(UInt16(body.count)) + body
    }

    private static func u16(_ text: String) -> Data {
        lengthPrefixed(Data(text.utf8))
    }

    nonisolated private static func be16(_ value: UInt16) -> Data {
        var be = value.bigEndian
        return withUnsafeBytes(of: &be) { Data($0) }
    }

    private static func be32(_ value: UInt32) -> Data {
        var be = value.bigEndian
        return withUnsafeBytes(of: &be) { Data($0) }
    }

    private static func be64(_ value: UInt64) -> Data {
        var be = value.bigEndian
        return withUnsafeBytes(of: &be) { Data($0) }
    }
}
