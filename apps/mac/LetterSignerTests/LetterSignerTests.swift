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

    func create() throws -> Data { Data([7]) }

    func insert(_ record: OwnerRecord) throws {
        guard self.record == nil else { throw SignerError.alreadyEnrolled }
        self.record = record
    }

    func publicPoint(_ wrapped: Data) throws -> Data { key.publicKey.x963Representation }

    func sign(_ bytes: Data, wrapped: Data) throws -> Data {
        prompts += 1
        onPrompt()
        if let failure { throw failure }
        signatures += 1
        return try key.signature(for: bytes).derRepresentation
    }
}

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
        try LetterSnapshot(letterJSON: draft(changes))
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
        let snapshot = try snapshot()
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
            refused(.unsafeText, try snapshot([field: "a\tb\n"]))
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

    func testTwoApprovalsAskTwiceAndVerifyAgainstDisplayedCopy() throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        let point = try owner.enroll()
        XCTAssertEqual(point, device.key.publicKey.x963Representation.base64EncodedString())
        let frozen = try snapshot(["reply": "0123456789abcdef"])
        let start = UInt64(Date().timeIntervalSince1970)
        let first = try frozen.sign(with: owner, current: { frozen })
        let second = try frozen.sign(with: owner, current: { frozen })
        XCTAssertEqual(device.prompts, 2)
        XCTAssertNotEqual(first.nonce, second.nonce)
        for approval in [first, second] {
            XCTAssertEqual(approval.nonce.count, 32)
            XCTAssertTrue((start...UInt64(Date().timeIntervalSince1970)).contains(approval.expiresAt - 86400))
            XCTAssertEqual(approval.letter.body, frozen.letter.body)
            let signature = try P256.Signing.ECDSASignature(derRepresentation: approval.signature)
            let bytes = frozen.bytes(nonce: approval.nonce, expiresAt: approval.expiresAt)
            XCTAssertTrue(device.key.publicKey.isValidSignature(signature, for: bytes))
            XCTAssertFalse(device.key.publicKey.isValidSignature(signature, for: SHA256.hash(data: bytes).withUnsafeBytes { Data($0) }))
        }
    }

    func testChangedDraftBeforeOrDuringApproval() throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        _ = try owner.enroll()
        let frozen = try snapshot(["subject": "é"])
        var current = try snapshot(["subject": "e\u{301}"])
        refused(.changed, try frozen.sign(with: owner, current: { current }))
        XCTAssertEqual(device.prompts, 0)
        XCTAssertEqual(device.signatures, 0)
        let changed = try snapshot(["sender_line": "fern@fen"])
        current = frozen
        device.onPrompt = { current = changed }
        refused(.changed, try frozen.sign(with: owner, current: { current }))
    }

    func testNoSilentReplacementAndCancellationSignsNothing() throws {
        let device = TestDevice()
        let owner = OwnerKey(device: device)
        for error in [SignerError.noEnclave, .noTouchID, .unprovisioned, .lockedOut] {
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
        refused(.cancelled, try frozen.sign(with: owner, current: { frozen }))
        XCTAssertEqual(device.prompts, 1)
        XCTAssertEqual(device.signatures, 0)
        device.failure = nil
        device.enrollment = Data([2])
        refused(.keyLost, try owner.publicKey())
        refused(.keyLost, try frozen.sign(with: owner, current: { frozen }))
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
