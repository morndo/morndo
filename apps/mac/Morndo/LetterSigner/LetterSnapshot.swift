import CryptoKit
import Foundation

/// The review page retains this value, reads its fields literally and asks it to sign.
struct LetterSnapshot: Sendable {
    let letter: Letter

    struct Letter: Codable, Sendable {
        let purpose: String
        let version: UInt32
        let senderLine: String
        let receiverLine: String
        let id: String
        let thread: String
        let subject: String
        let reply: String?
        let body: String

        enum CodingKeys: String, CodingKey, CaseIterable {
            case purpose, version, id, thread, subject, reply, body
            case senderLine = "sender_line"
            case receiverLine = "receiver_line"
        }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            purpose = try fields.decode(String.self, forKey: .purpose)
            version = try fields.decode(UInt32.self, forKey: .version)
            senderLine = try fields.decode(String.self, forKey: .senderLine)
            receiverLine = try fields.decode(String.self, forKey: .receiverLine)
            id = try fields.decode(String.self, forKey: .id)
            thread = try fields.decode(String.self, forKey: .thread)
            subject = try fields.decode(String.self, forKey: .subject)
            // A missing field is a malformed draft. An explicit null is a new thread.
            reply = try fields.decode(String?.self, forKey: .reply)
            body = try fields.decode(String.self, forKey: .body)
            for value in [purpose, senderLine, receiverLine, id, thread, subject, reply ?? ""] {
                try Self.validate(value, multiline: false)
            }
            try Self.validate(body, multiline: true)
            guard purpose == "letter-send", version == 1 else { throw SignerError.unsupportedLetter }
        }

        func encode(to encoder: Encoder) throws {
            var fields = encoder.container(keyedBy: CodingKeys.self)
            try fields.encode(purpose, forKey: .purpose)
            try fields.encode(version, forKey: .version)
            try fields.encode(senderLine, forKey: .senderLine)
            try fields.encode(receiverLine, forKey: .receiverLine)
            try fields.encode(id, forKey: .id)
            try fields.encode(thread, forKey: .thread)
            try fields.encode(subject, forKey: .subject)
            try fields.encode(reply, forKey: .reply)
            try fields.encode(body, forKey: .body)
        }

        // Match wire.rs. Keep the byte encoder total over null and empty
        // reply for the protocol check, but only sign real references.
        func validateReferences() throws {
            func address(_ value: Substring) -> Bool {
                value.utf8.count <= 64 && value.wholeMatch(of: /[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9._-]*/) != nil
            }
            func line(_ value: String) -> Bool {
                guard let separator = value.firstIndex(of: "#"), address(value[..<separator]) else { return false }
                let code = value[value.index(after: separator)...]
                return code.wholeMatch(of: /[0-9abcdefghjkmnpqrstvwxyz]{25}[048cgmrw]/) != nil
            }
            func reference(_ value: String) -> Bool {
                let pieces = value.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
                return (pieces.count == 1 || address(pieces[0])) && pieces.last?.wholeMatch(of: /[a-fA-F0-9]{16}/) != nil
            }
            guard line(senderLine), line(receiverLine), id.wholeMatch(of: /[a-fA-F0-9]{16}/) != nil,
                  reference(thread), reply.map(reference) ?? true else { throw SignerError.unsupportedLetter }
        }

        // Match post/src/text.rs. Refuse anything it would strip or replace.
        private static func validate(_ text: String, multiline: Bool) throws {
            for scalar in text.unicodeScalars {
                switch scalar.value {
                case 9, 10:
                    if !multiline { throw SignerError.unsafeText }
                case 0...31, 127...159, 0x061C, 0x200B, 0x200E, 0x200F, 0x2028...0x202E,
                     0x2060, 0x2066...0x2069, 0xFEFF:
                    throw SignerError.unsafeText
                default: continue
                }
            }
        }
    }

    init(letterJSON: Data, digest: String? = nil) throws {
        guard let object = try JSONSerialization.jsonObject(with: letterJSON) as? [String: Any],
              Set(object.keys) == Set(Letter.CodingKeys.allCases.map(\.rawValue)) else {
            throw SignerError.unsupportedLetter
        }
        letter = try JSONDecoder().decode(Letter.self, from: letterJSON)
        if let digest {
            // The program's draft digest covers only these four fields.
            let encoder = JSONEncoder()
            encoder.outputFormatting = .withoutEscapingSlashes
            let draft = try encoder.encode([letter.receiverLine, letter.subject, letter.reply, letter.body])
            let local = SHA256.hash(data: draft).map { String(format: "%02x", $0) }.joined()
            guard local == digest else { throw SignerError.digestMismatch }
        }
    }

    var fields: Data {
        var data = Data()
        data.field(Data(letter.purpose.utf8))
        data.field(Data(bigEndian: letter.version))
        data.field(Data(letter.senderLine.utf8))
        data.field(Data(letter.receiverLine.utf8))
        data.field(Data(letter.id.utf8))
        data.field(Data(letter.thread.utf8))
        data.field(Data(letter.subject.utf8))
        data.field(letter.reply.map { Data([1]) + Data($0.utf8) } ?? Data([0]))
        data.field(Data(letter.body.utf8))
        return data
    }

    func bytes(nonce: Data, expiresAt: UInt64) -> Data {
        var result = fields
        result.field(nonce)
        result.field(Data(bigEndian: expiresAt))
        return result
    }
}

struct LetterApproval: Codable, Sendable {
    let letter: LetterSnapshot.Letter
    let nonce: Data
    let expiresAt: UInt64
    let signature: Data

    enum CodingKeys: String, CodingKey {
        case letter, nonce, signature
        case expiresAt = "expires_at"
    }
}

private extension Data {
    init<T: FixedWidthInteger>(bigEndian number: T) {
        self = Swift.withUnsafeBytes(of: number.bigEndian) { Data($0) }
    }

    mutating func field(_ value: Data) {
        append(Data(bigEndian: UInt32(value.count)))
        append(value)
    }
}
