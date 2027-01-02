import CryptoKit
import XCTest

private final class TestDevice: OwnerKeyDevice {
    let key = P256.Signing.PrivateKey()
    var record: OwnerRecord?
    var enrollment = Data([1])
    var failure: SignerError?
    var prompts = 0
    var signatures = 0
    var onPrompt: () -> Void = {}

    func currentEnrollment() throws -> Data {
        if let failure { throw failure }
        return enrollment
    }

    func read() throws -> OwnerRecord? { record }

    func reference() throws -> Data? { record?.wrapped }
    func delete(_ reference: Data) throws -> Bool {
        guard record?.wrapped == reference else { return false }
        record = nil
        return true
    }

    func read(_ slot: LetterVaultSlot) throws -> Data? { nil }
    func write(_ data: Data?, to slot: LetterVaultSlot) throws {}
    nonisolated(nonsending) func authorizePartnerChange() async throws {}

    nonisolated(nonsending) func authorizeSetup() async throws {}

    func create() throws -> Data { Data([7]) }

    func insert(_ record: OwnerRecord) throws {
        guard self.record == nil else { throw SignerError.alreadyEnrolled }
        self.record = record
    }

    func publicPoint(_ wrapped: Data) throws -> Data { key.publicKey.x963Representation }

    nonisolated(nonsending) func sign(_ bytes: Data, wrapped: Data, check: () async throws -> Void) async throws -> Data {
        prompts += 1
        onPrompt()
        if let failure { throw failure }
        try await check()
        signatures += 1
        return try key.signature(for: bytes).derRepresentation
    }
}

@MainActor
final class LetterSignerTests: XCTestCase {
    private struct Vector: Decodable {
        let approval: LetterApproval
        let bytes_hex: String
        let public_sec1: String
    }

    private func fixture() throws -> Data {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "approval-v1", withExtension: "json"))
        return try Data(contentsOf: url)
    }

    private func draft(_ changes: [String: Any] = [:]) throws -> Data {
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture()) as? [String: Any])
        let approval = try XCTUnwrap(root["approval"] as? [String: Any])
        var letter = try XCTUnwrap(approval["letter"] as? [String: Any])
        for (field, value) in changes { letter[field] = value }
        return try JSONSerialization.data(withJSONObject: letter)
    }

    private func snapshot(_ changes: [String: Any] = [:]) throws -> LetterSnapshot {
        var current: [String: Any] = ["thread": "0123456789abcdef"]
        current.merge(changes) { _, value in value }
        return try LetterSnapshot(letterJSON: draft(current))
    }

    private func refused<T>(_ reason: SignerError, _ operation: @autoclosure () throws -> T,
                            file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try operation(), file: file, line: line) {
            XCTAssertEqual($0 as? SignerError, reason, file: file, line: line)
        }
    }

    func testProgramVectorAndWireFormat() throws {
        let vector = try JSONDecoder().decode(Vector.self, from: fixture())
        let approval = vector.approval
        let snapshot = try LetterSnapshot(letterJSON: draft())
        let bytes = snapshot.bytes(nonce: Data(0..<32), expiresAt: 1_900_000_900)
        XCTAssertEqual(bytes.map { String(format: "%02x", $0) }.joined(), vector.bytes_hex)
        let key = try P256.Signing.PublicKey(x963Representation: XCTUnwrap(Data(base64Encoded: vector.public_sec1)))
        let signature = try P256.Signing.ECDSASignature(derRepresentation: approval.signature)
        XCTAssertTrue(key.isValidSignature(signature, for: bytes))
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(approval)) as? NSDictionary
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture()) as? [String: Any])
        XCTAssertEqual(encoded, root["approval"] as? NSDictionary)
    }

    func testEveryFieldBindsIncludingNullVsEmptyAndExactUTF8() throws {
        let nonce = Data(0..<32)
        let original = try snapshot()
        let bytes = original.bytes(nonce: nonce, expiresAt: 10)
        for field in ["sender_line", "receiver_line", "id", "thread", "subject", "reply", "body"] {
            XCTAssertNotEqual(try snapshot([field: "changed"]).bytes(nonce: nonce, expiresAt: 10), bytes, field)
        }
        XCTAssertNotEqual(try snapshot(["reply": ""]).bytes(nonce: nonce, expiresAt: 10), bytes)
        XCTAssertNotEqual(original.bytes(nonce: Data(1...32), expiresAt: 10), bytes)
        XCTAssertNotEqual(original.bytes(nonce: nonce, expiresAt: 11), bytes)
        XCTAssertNotEqual(try snapshot(["body": "é"]).bytes(nonce: nonce, expiresAt: 10),
                          try snapshot(["body": "e\u{301}"]).bytes(nonce: nonce, expiresAt: 10))
        refused(.unsupportedLetter, try snapshot(["purpose": "other"]))
        refused(.unsupportedLetter, try snapshot(["version": 2]))
        XCTAssertThrowsError(try LetterSnapshot(letterJSON: draft().removingReply()))
    }

    func testRefusesControlHiddenAndDirectionCharactersInEveryField() throws {
        let blocked = Array(0...31).filter { ![9, 10].contains($0) } + Array(127...159)
            + [0x61C, 0x200B, 0x200E, 0x200F, 0x2028, 0x2029, 0x2060, 0xFEFF]
            + Array(0x202A...0x202E) + Array(0x2066...0x2069)
        for code in blocked {
            refused(.unsafeText, try snapshot(["body": "a\(String(UnicodeScalar(code)!))b"]))
        }
        for field in ["purpose", "sender_line", "receiver_line", "id", "thread", "subject", "reply", "body"] {
            refused(.unsafeText, try snapshot([field: "a\u{202E}b"]))
            if field == "body" {
                XCTAssertEqual(try snapshot([field: "a\tb\n"]).letter.body, "a\tb\n")
            } else {
                refused(.unsafeText, try snapshot([field: "a\tb\n"]))
            }
        }
        refused(.unsafeText, try snapshot(["body": "a\u{1b}[31mred\u{1b}[0m b\u{1b}]0;title\u{7}c \u{9b}2Jd\re\u{8}f \u{202e}gpj.exe\u{2066}x\u{200f}y"]))
        refused(.unsafeText, try snapshot(["subject": "s\u{1b}[2J\n0000000000000000\tfake@lab\tline\t1B\u{202e}"]))
        let text = "Grüße [31m] ~ 漢字 مرحبا 🦀\n\tindented [2J"
        XCTAssertEqual(try snapshot(["body": text]).letter.body, text)
    }

    func testDraftDigestIsOnlyACheck() throws {
        let digest = "287cd9e91af2fd835f125514c65ec65efb7ec9f77e664fbe35ecc58f7920f0fa"
        XCTAssertNoThrow(try LetterSnapshot(letterJSON: draft(), digest: digest))
        refused(.digestMismatch, try LetterSnapshot(letterJSON: draft(["body": "changed"]), digest: digest))
        refused(.digestMismatch, try LetterSnapshot(letterJSON: draft(), digest: ""))
    }

    func testTwoApprovalsAskTwiceAndVerifyAgainstDisplayedCopy() async throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        let point = try owner.enroll()
        XCTAssertEqual(point, device.key.publicKey.x963Representation.base64EncodedString())
        let frozen = try snapshot(["reply": "0123456789abcdef"])
        let start = UInt64(Date().timeIntervalSince1970)
        let first = try await frozen.sign(with: owner, current: { frozen })
        let second = try await frozen.sign(with: owner, current: { frozen })
        XCTAssertEqual(device.prompts, 2)
        XCTAssertEqual(device.signatures, 2)
        XCTAssertNotEqual(first.nonce, second.nonce)
        for approval in [first, second] {
            XCTAssertEqual(approval.nonce.count, 32)
            XCTAssertTrue((start...UInt64(Date().timeIntervalSince1970)).contains(approval.expiresAt - 3_300))
            XCTAssertEqual(approval.letter.body, frozen.letter.body)
            let signature = try P256.Signing.ECDSASignature(derRepresentation: approval.signature)
            let bytes = frozen.bytes(nonce: approval.nonce, expiresAt: approval.expiresAt)
            XCTAssertTrue(device.key.publicKey.isValidSignature(signature, for: bytes))
            XCTAssertFalse(device.key.publicKey.isValidSignature(signature, for: Data(SHA256.hash(data: bytes))))
        }
    }

    private func refusesSigning(_ reason: SignerError, _ review: LetterSnapshot, _ owner: OwnerKey,
                                current: () async throws -> LetterSnapshot) async {
        do {
            _ = try await review.sign(with: owner, current: current)
            XCTFail("Unexpected approval")
        } catch {
            XCTAssertEqual(error as? SignerError, reason)
        }
    }

    func testApprovalsLeaveFiveMinutesForClockDifference() async throws {
        let owner = OwnerKey(device: TestDevice())
        _ = try owner.enroll()
        let frozen = try snapshot()
        let before = UInt64(Date.now.timeIntervalSince1970)
        let approval = try await frozen.sign(with: owner) { frozen }
        XCTAssertGreaterThanOrEqual(approval.expiresAt, before + 3_300)
        XCTAssertLessThanOrEqual(approval.expiresAt, UInt64(Date.now.timeIntervalSince1970) + 3_300)
    }

    func testNewThreadMustEqualLetterID() throws {
        let draft = try snapshot(["thread": "0000000000000000", "reply": NSNull()])
        XCTAssertThrowsError(try draft.letter.validateReferences())
    }

    func testRefusesUnicodePropertiesAndBlankGlyphs() throws {
        for invisible in ["\u{200D}", "\u{00AD}", "\u{FE0F}", "\u{2800}", "\u{1D159}", "\u{0600}", "\u{E000}", "\u{F0000}", "\u{10FFFD}"] {
            XCTAssertThrowsError(try snapshot(["body": "before\(invisible)after\n"]))
        }
    }

    func testProgramPairCodeVector() throws {
        struct Vector: Decodable {
            struct Pair: Decodable {
                let line: String
                let public_key: String
            }
            let pairs: [Pair]
            let compare_code: String
        }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "pair-code-v1", withExtension: "json"))
        let vector = try JSONDecoder().decode(Vector.self, from: Data(contentsOf: url))
        XCTAssertEqual(vector.pairs.count, 2)
        for (own, partner) in zip(vector.pairs, vector.pairs.reversed()) {
            let pair = try LetterPartner(ownLine: own.line, line: partner.line, publicKey: partner.public_key)
            XCTAssertEqual(pair.code(ownerPublicKey: own.public_key), vector.compare_code)
        }
    }

    func testProgramRefusedCharacterRanges() throws {
        let bundle = Bundle(for: Self.self)
        let directory = ProcessInfo.processInfo.environment["MORNDO_POST_VECTOR_DIRECTORY"]
        let shared = directory.map { URL(fileURLWithPath: $0).appending(path: "refused-characters.json") }
        guard let url = shared ?? bundle.url(forResource: "refused-characters", withExtension: "json") else {
            throw XCTSkip("The program fixture is available when the branches are joined.")
        }
        let ranges = try JSONDecoder().decode([[UInt32]].self, from: Data(contentsOf: url))
        guard !ranges.isEmpty else { throw XCTSkip("The program has not generated its character ranges yet.") }
        var range = 0
        for value in 0...UInt32(0x10FFFF) {
            guard let scalar = UnicodeScalar(value) else { continue }
            while range < ranges.count && ranges[range][1] < value { range += 1 }
            let expected = range < ranges.count && ranges[range][0] <= value
            if LetterText.refuses(scalar, multiline: false) != expected {
                XCTFail(String(format: "Program and Swift disagree at U+%04X", value))
                return
            }
        }
        XCTAssertFalse(LetterText.refuses("\n", multiline: true))
        XCTAssertFalse(LetterText.refuses("\t", multiline: true))
    }

    func testBuildNeedsThePrivateAppID() throws {
        refused(.unprovisioned, try OwnerKey.accessGroup(appID: nil))
        refused(.unprovisioned, try OwnerKey.accessGroup(appID: "com.morndo.Morndo"))
        refused(.unprovisioned, try OwnerKey.accessGroup(appID: "FAKEPREFIX.com.sample.Other"))
        let appID = "FAKEPREFIX.com.morndo.Morndo"
        XCTAssertEqual(try OwnerKey.accessGroup(appID: appID), appID)
    }

    func testUnrecognizedFieldsCannotHideInTheReview() throws {
        refused(.unsupportedLetter, try snapshot(["signature": "from elsewhere"]))
        refused(.unsupportedLetter, try snapshot(["nonce": "from elsewhere"]))
        refused(.unsupportedLetter, try snapshot(["digest": "from elsewhere"]))
        refused(.unsupportedLetter, try snapshot(["version": 0]))
    }

    func testInvalidReferencesAndMissingCurrentDraftNeverPrompt() async throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        _ = try owner.enroll()
        for edit in [["reply": ""], ["reply": "broken"], ["reply": "bad name/0123456789abcdef"],
                     ["reply": "fern@fen/0"], ["thread": "missing"], ["id": "??"], ["receiver_line": "no pin"]] {
            let letter = try snapshot(edit)
            await refusesSigning(.unsupportedLetter, letter, owner) { letter }
        }
        let letter = try snapshot()
        await refusesSigning(.unavailable, letter, owner) { throw SignerError.unavailable }
        XCTAssertEqual(device.prompts, 0)
        XCTAssertEqual(device.signatures, 0)
    }

    func testLosingTheLastFingerprintAndTemporaryLockout() async throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        _ = try owner.enroll()
        let letter = try snapshot()
        device.failure = .lockedOut
        await refusesSigning(.lockedOut, letter, owner) { letter }
        device.failure = .noTouchID
        await refusesSigning(.noTouchID, letter, owner) { letter }
        device.failure = .notEnrolled
        await refusesSigning(.keyLost, letter, owner) { letter }
        XCTAssertEqual(device.prompts, 0)
        XCTAssertEqual(device.signatures, 0)
    }

    func testEditAfterSigningDropsTheResult() async throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        _ = try owner.enroll()
        let letter = try snapshot()
        let changed = try snapshot(["thread": "fern@fen/0123456789abcdef"])
        await refusesSigning(.changed, letter, owner) {
            device.signatures == 0 ? letter : changed
        }
        XCTAssertEqual(device.signatures, 1)
    }

    func testChangedDraftBeforeOrDuringApproval() async throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        _ = try owner.enroll()
        let frozen = try snapshot(["subject": "é"])
        var current = try snapshot(["subject": "e\u{301}"])
        await refusesSigning(.changed, frozen, owner) { current }
        XCTAssertEqual(device.prompts, 0)
        XCTAssertEqual(device.signatures, 0)
        let changed = try snapshot(["sender_line": "fern@fen#0123456789abcdefghjkmnpqrw"])
        current = frozen
        device.onPrompt = { current = changed }
        await refusesSigning(.changed, frozen, owner) { current }
        XCTAssertEqual(device.signatures, 0)
    }

    func testNoSilentReplacementAndCancellationSignsNothing() async throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        for error in [SignerError.noEnclave, .noTouchID, .notEnrolled, .unprovisioned, .lockedOut, .unavailable] {
            device.failure = error
            refused(error, try owner.enroll())
            XCTAssertNil(device.record)
        }
        device.failure = nil
        refused(.noKey, try owner.publicKey())
        let point = try owner.enroll()
        refused(.alreadyEnrolled, try owner.enroll())
        XCTAssertEqual(try owner.publicKey(), point)
        let frozen = try snapshot()
        device.onPrompt = { device.failure = .cancelled }
        await refusesSigning(.cancelled, frozen, owner) { frozen }
        XCTAssertEqual(device.prompts, 1)
        XCTAssertEqual(device.signatures, 0)
        device.failure = nil
        device.enrollment = Data([2])
        refused(.keyLost, try owner.publicKey())
        await refusesSigning(.keyLost, frozen, owner) { frozen }
        refused(.alreadyEnrolled, try owner.enroll())
        XCTAssertEqual(device.prompts, 1)
    }
}

private extension Data {
    func removingReply() throws -> Data {
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: self) as? [String: Any])
        object.removeValue(forKey: "reply")
        return try JSONSerialization.data(withJSONObject: object)
    }
}
