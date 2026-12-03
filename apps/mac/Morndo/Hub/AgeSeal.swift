// Seals the one-time code of a server's CLI sign-in to the sign-in's own age X25519 recipient before it leaves the Mac
// (ADR-0039, FL14), as the web does. A stub until the implementation round: it seals nothing.

import Foundation

enum AgeSeal {
    enum Failure: Error, Equatable, Sendable {
        /// Not an `age1` X25519 recipient: another prefix, a broken checksum, or the wrong length.
        case badRecipient
        /// The code is empty or only whitespace.
        case emptyCode
        case notImplemented
    }

    /// The three random values a seal draws; fixed in tests, from the system's generator otherwise.
    struct Randomness: Sendable {
        /// The 32-byte X25519 secret of the ephemeral key.
        var ephemeralSecret: Data
        /// The 16-byte file key.
        var fileKey: Data
        /// The 16-byte payload nonce.
        var payloadNonce: Data

        static var system: Randomness { Randomness(ephemeralSecret: Data(), fileKey: Data(), payloadNonce: Data()) }
    }

    /// Base64 of the age v1 file holding `code` (trimmed) for `recipient`.
    static func seal(code: String, recipient: String, randomness: Randomness = .system) throws -> String {
        throw Failure.notImplemented
    }
}
