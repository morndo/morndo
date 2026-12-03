import CryptoKit
import Foundation
import Testing
@testable import Morndo

/// The sealer gives, from the vector's recipient, code and seed-derived randomness, exactly the bytes the vector holds.
/// The vector is proved on its own in apps/node-agent/test/age-seal-vector.test.ts: built from node:crypto alone and
/// opened by the node's `age-encryption`. Every secret is the SHA-256 of a seed; no key string is kept in the tree.
struct AgeSealTests {
    private struct Vector: Decodable {
        let ephemeralSeed: String
        let fileKeySeed: String
        let payloadNonceSeed: String
        let code: String
        let recipient: String
        let sealed: String
    }

    private let vector = Fixture.decode(Vector.self, "age-seal-vector")

    private func digest(_ seed: String, _ count: Int = 32) -> Data { Data(SHA256.hash(data: Data(seed.utf8)).prefix(count)) }

    private var randomness: AgeSeal.Randomness {
        AgeSeal.Randomness(
            ephemeralSecret: digest(vector.ephemeralSeed),
            fileKey: digest(vector.fileKeySeed, 16),
            payloadNonce: digest(vector.payloadNonceSeed, 16)
        )
    }

    @Test func theSealOfTheVectorsInputsIsTheVectorsBytes() throws {
        let sealed = try AgeSeal.seal(code: vector.code, recipient: vector.recipient, randomness: randomness)
        #expect(sealed == vector.sealed)
    }

    @Test func theCodeIsTrimmedAsTheWebTrimsIt() throws {
        let sealed = try AgeSeal.seal(code: "  \n\(vector.code) \t\n", recipient: vector.recipient, randomness: randomness)
        #expect(sealed == vector.sealed)
    }

    @Test func aRecipientWithAnotherPrefixIsRefused() {
        let other = "agf1" + vector.recipient.dropFirst(4)
        #expect(throws: AgeSeal.Failure.badRecipient) { try AgeSeal.seal(code: vector.code, recipient: other, randomness: randomness) }
    }

    @Test func aRecipientWithABrokenChecksumIsRefused() {
        let last = vector.recipient.last!
        let broken = vector.recipient.dropLast() + (last == "q" ? "p" : "q")
        #expect(throws: AgeSeal.Failure.badRecipient) { try AgeSeal.seal(code: vector.code, recipient: String(broken), randomness: randomness) }
    }

    @Test func aRecipientOfTheWrongLengthIsRefused() {
        let short = String(vector.recipient.dropLast(2))
        let long = vector.recipient + "qq"
        for recipient in [short, long, "age1", ""] {
            #expect(throws: AgeSeal.Failure.badRecipient) { try AgeSeal.seal(code: vector.code, recipient: recipient, randomness: randomness) }
        }
    }

    @Test func anEmptyOrBlankCodeIsRefused() {
        for code in ["", "   ", "\n\t \n"] {
            #expect(throws: AgeSeal.Failure.emptyCode) { try AgeSeal.seal(code: code, recipient: vector.recipient, randomness: randomness) }
        }
    }
}
