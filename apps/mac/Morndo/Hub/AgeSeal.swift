// Seals the one-time code of a server's CLI sign-in to the sign-in's own age X25519 recipient before it leaves the Mac
// (ADR-0039, FL14), as the web does. age v1 (https://age-encryption.org/format) for one X25519 recipient, CryptoKit only.
// Never logs or returns the code, the file key or a derived key; no error carries them.

import CryptoKit
import Foundation
import Security

enum AgeSeal {
    enum Failure: Error, Equatable, Sendable {
        /// Not an `age1` X25519 recipient: another prefix, a broken checksum, or the wrong length.
        case badRecipient
        /// The code is empty or only whitespace.
        case emptyCode
        /// The sealed file, as base64, would be longer than the hub takes (4096 characters).
        case codeTooLong
        /// The system could not give random bytes, or the key agreement gave nothing usable.
        case sealFailed
    }

    /// The longest sealed form the hub takes, in base64 characters (the command's `sealed` field).
    static let maxSealedCharacters = 4096

    /// The three random values a seal draws; fixed in tests, from the system's generator otherwise.
    struct Randomness: Sendable {
        /// The 32-byte X25519 secret of the ephemeral key.
        var ephemeralSecret: Data
        /// The 16-byte file key.
        var fileKey: Data
        /// The 16-byte payload nonce.
        var payloadNonce: Data

        static var system: Randomness {
            Randomness(
                ephemeralSecret: Curve25519.KeyAgreement.PrivateKey().rawRepresentation,
                fileKey: secureRandom(16),
                payloadNonce: secureRandom(16)
            )
        }

        private static func secureRandom(_ count: Int) -> Data {
            var bytes = [UInt8](repeating: 0, count: count)
            guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else {
                // Never seal with weak bytes: an empty value fails the seal's length check.
                return Data()
            }
            return Data(bytes)
        }
    }

    /// Base64 of the age v1 file holding `code` (trimmed) for `recipient`.
    static func seal(code: String, recipient: String, randomness: Randomness = .system) throws -> String {
        let recipientKey = try decodeRecipient(recipient)
        let plain = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !plain.isEmpty else { throw Failure.emptyCode }
        guard randomness.fileKey.count == 16, randomness.payloadNonce.count == 16, randomness.ephemeralSecret.count == 32 else {
            throw Failure.sealFailed
        }

        do {
            // The stanza: the file key wrapped under a key both sides derive from the X25519 shared secret.
            let ephemeral = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: randomness.ephemeralSecret)
            let share = ephemeral.publicKey.rawRepresentation
            let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: recipientKey)
            let shared = try ephemeral.sharedSecretFromKeyAgreement(with: peer)
            guard shared.withUnsafeBytes({ $0.contains { $0 != 0 } }) else { throw Failure.sealFailed }
            let wrapKey = shared.hkdfDerivedSymmetricKey(
                using: SHA256.self, salt: share + recipientKey, sharedInfo: Data("age-encryption.org/v1/X25519".utf8),
                outputByteCount: 32)
            let box = try ChaChaPoly.seal(randomness.fileKey, using: wrapKey, nonce: ChaChaPoly.Nonce(data: Data(count: 12)))
            let body = box.ciphertext + box.tag

            // The header, and its MAC under a key from the file key.
            var header = "age-encryption.org/v1\n-> X25519 \(unpadded(share))\n"
            var rest = unpadded(body)
            while rest.count > 64 {
                header += rest.prefix(64) + "\n"
                rest = String(rest.dropFirst(64))
            }
            header += rest + "\n---"
            let macKey = HKDF<SHA256>.deriveKey(
                inputKeyMaterial: SymmetricKey(data: randomness.fileKey), salt: Data(), info: Data("header".utf8), outputByteCount: 32)
            let mac = Data(HMAC<SHA256>.authenticationCode(for: Data(header.utf8), using: macKey))
            header += " \(unpadded(mac))\n"

            // The payload: one chunk, the last.
            let payloadKey = HKDF<SHA256>.deriveKey(
                inputKeyMaterial: SymmetricKey(data: randomness.fileKey), salt: randomness.payloadNonce,
                info: Data("payload".utf8), outputByteCount: 32)
            let nonce = try ChaChaPoly.Nonce(data: Data(count: 11) + Data([1]))
            let chunk = try ChaChaPoly.seal(Data(plain.utf8), using: payloadKey, nonce: nonce)

            var file = Data(header.utf8)
            file.append(randomness.payloadNonce)
            file.append(chunk.ciphertext)
            file.append(chunk.tag)
            let sealed = file.base64EncodedString()
            guard sealed.count <= maxSealedCharacters else { throw Failure.codeTooLong }
            return sealed
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure.sealFailed
        }
    }

    private static func unpadded(_ data: Data) -> String {
        var text = data.base64EncodedString()
        while text.hasSuffix("=") { text.removeLast() }
        return text
    }

    // MARK: Bech32 (BIP-173, the original checksum constant)

    private static let alphabet = Array("qpzry9x8gf2tvdw0s3jn54khce6mua7l")

    /// The 32 key bytes of an `age1…` recipient.
    private static func decodeRecipient(_ text: String) throws -> Data {
        // Lowercase only: a mixed or upper-case string is refused, not folded.
        guard text == text.lowercased(), text.count <= 90, let separator = text.lastIndex(of: "1") else { throw Failure.badRecipient }
        let hrp = String(text[..<separator])
        let dataPart = text[text.index(after: separator)...]
        guard hrp == "age", dataPart.count >= 6 else { throw Failure.badRecipient }
        var values: [UInt32] = []
        for character in dataPart {
            guard let index = alphabet.firstIndex(of: character) else { throw Failure.badRecipient }
            values.append(UInt32(index))
        }
        guard polymod(expand(hrp) + values) == 1 else { throw Failure.badRecipient }
        guard let key = convertBits(Array(values.dropLast(6)), from: 5, to: 8), key.count == 32 else { throw Failure.badRecipient }
        return Data(key)
    }

    private static func expand(_ hrp: String) -> [UInt32] {
        let bytes = hrp.utf8.map { UInt32($0) }
        return bytes.map { $0 >> 5 } + [0] + bytes.map { $0 & 31 }
    }

    private static func polymod(_ values: [UInt32]) -> UInt32 {
        let generator: [UInt32] = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3]
        var checksum: UInt32 = 1
        for value in values {
            let top = checksum >> 25
            checksum = (checksum & 0x1ff_ffff) << 5 ^ value
            for index in 0..<5 where (top >> UInt32(index)) & 1 == 1 { checksum ^= generator[index] }
        }
        return checksum
    }

    /// Regroups bits without padding: nil when bits are left over that are not zero or do not fill a group.
    private static func convertBits(_ values: [UInt32], from: UInt32, to: UInt32) -> [UInt8]? {
        var accumulator: UInt32 = 0
        var bits: UInt32 = 0
        var output: [UInt8] = []
        for value in values {
            guard value >> from == 0 else { return nil }
            accumulator = (accumulator << from) | value
            bits += from
            while bits >= to {
                bits -= to
                output.append(UInt8((accumulator >> bits) & ((1 << to) - 1)))
            }
            accumulator &= (1 << bits) - 1
        }
        // No leftover bits at all: 52 characters of 5 bits are 260 bits, 32 bytes use 256, so 4 bits must remain zero.
        // age recipients carry them as zero padding; any other leftover is refused.
        guard bits < from, accumulator == 0 else { return nil }
        return output
    }
}
