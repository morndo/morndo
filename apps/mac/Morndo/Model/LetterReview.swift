import Foundation
import Observation

/// Keep the signed fields and the words on the page together. For an unknown
/// format, display the familiar fields while withholding the signing path.
struct LetterReview {
    struct Words {
        let recipient: String
        let sender: String
        let subject: String
        let reply: String?
        let body: String
    }

    let words: Words
    let snapshot: LetterSnapshot?
    let problem: SignerError?
    private let raw: Data

    init(_ object: Any, digest: String?) throws {
        raw = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .fragmentsAllowed])
        do {
            let frozen = try LetterSnapshot(letterJSON: raw, digest: digest)
            try frozen.letter.validateReferences()
            snapshot = frozen
            problem = nil
            let letter = frozen.letter
            words = Words(recipient: letter.receiverLine, sender: letter.senderLine, subject: letter.subject,
                          reply: letter.reply, body: letter.body)
        } catch {
            snapshot = nil
            problem = (error as? SignerError) ?? .unsupportedLetter
            let fields = object as? [String: Any] ?? [:]
            words = Words(recipient: fields["receiver_line"] as? String ?? "", sender: fields["sender_line"] as? String ?? "",
                          subject: fields["subject"] as? String ?? "", reply: fields["reply"] as? String,
                          body: fields["body"] as? String ?? "")
        }
    }

    func matches(_ other: Self) -> Bool {
        raw == other.raw && problem == other.problem
    }

    static func address(_ line: String) -> (name: String, code: String?) {
        guard let separator = line.firstIndex(of: "#") else { return (line, nil) }
        let code = line[line.index(after: separator)...]
        guard code.count == 26, code.allSatisfy({ "0123456789abcdefghjkmnpqrstvwxyz".contains($0) }) else {
            return (line, nil)
        }
        let groups = code.enumerated().map { index, character in
            index > 0 && index.isMultiple(of: 4) ? " " + String(character) : String(character)
        }.joined()
        return (String(line[..<separator]), "#" + groups)
    }

    static func read(hub: any Hub, id: Cockpit.DecisionId) async throws -> (Cockpit.DecisionView, Self?) {
        let bytes = try await hub.get("/decisions/\(id)")
        do {
            let decoder = JSONDecoder()
            guard var object = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  let letter = object["letter"], !(letter is NSNull) else {
                return (try decoder.decode(Cockpit.DecisionView.self, from: bytes), nil)
            }
            let review = try Self(letter, digest: object["letterDigest"] as? String)
            // Future formats may change the shape of the letter itself.
            if let view = try? decoder.decode(Cockpit.DecisionView.self, from: bytes) { return (view, review) }
            object.removeValue(forKey: "letter")
            return (try decoder.decode(Cockpit.DecisionView.self, from: JSONSerialization.data(withJSONObject: object)), review)
        } catch {
            throw HubFailure.undecodable("The decision could not be read.")
        }
    }
}

/// Keep the request and its key together until the hub reports delivery or a
/// terminal refusal. Reopening the app can replay the same approval.
@MainActor @Observable
final class LetterOutbox {
    struct Entry: Codable {
        let command: Cockpit.Command
        let key: String
        let expiresAt: UInt64
        var acknowledged = false
    }

    private typealias Records = [String: [String: Entry]]
    private let store: (any SettingsStore)?
    private let scope: String
    private var entries: [String: Entry]

    init(store: (any SettingsStore)? = nil, scope: String = "") {
        self.store = store
        self.scope = scope
        entries = Self.records(in: store)[scope] ?? [:]
    }

    private static func records(in store: (any SettingsStore)?) -> Records {
        guard let saved = store?.string(for: .letterOutbox) else { return [:] }
        return (try? JSONDecoder().decode(Records.self, from: Data(saved.utf8))) ?? [:]
    }

    subscript(id: Cockpit.DecisionId) -> Entry? {
        get { entries[id.rawValue] }
        set {
            entries[id.rawValue] = newValue
            guard let store else { return }
            var records = Self.records(in: store)
            records[scope] = entries.isEmpty ? nil : entries
            let encoded = try? JSONEncoder().encode(records)
            store.set(encoded.map { String(decoding: $0, as: UTF8.self) }, for: .letterOutbox)
        }
    }
}

enum LetterDeliveryWords {
    static func title(_ delivery: Cockpit.LetterDelivery?, state: Cockpit.DecisionState) -> String? {
        switch delivery?.state {
        case "open": nil
        case "on_its_way": "On its way"
        case "sent": "Letter sent"
        case "not_sent": "Not sent"
        case nil where state == .open: nil
        default: "Delivery status unavailable"
        }
    }

    static func detail(_ reason: String?) -> String? {
        switch reason {
        case "draft_changed": "The draft changed. Ask the Manager to file the new letter for review."
        case "signature_expired": "The signature expired before delivery. Ask the Manager to file a new letter."
        case "stopped": "Letters are paused. Delivery can continue when the mailbox starts again."
        case "mailbox_unreachable": "The mailbox cannot be reached. It will try again."
        case "mailbox_busy": "The mailbox reached a limit. It will try again."
        case "mailbox_receipt_pending": "The mailbox hasn't confirmed it yet."
        case "unanswered": "The question expired before anyone answered. Ask the Manager to file it again if you still want to send it."
        case "declined": "The answer closed the question without sending the letter."
        case "wrong_owner": "The mailbox did not accept the owner key. Compare the key with your partner before asking for a new letter."
        case "approval_refused": "The mailbox refused the signed approval. Ask the Manager to check before trying again."
        case nil: nil
        default: "Ask the Manager to check what happened to the letter."
        }
    }
}


extension HubFailure {
    /// Keep server errors and compatibility instructions out of the signed-letter page.
    var letterWords: String {
        switch self {
        case .unreachable, .stepUp(.unreachable):
            "Morndo's server couldn't be reached. Try again."
        case .undecodable:
            "Morndo couldn't read the server's reply."
        case .identityMismatch:
            "Morndo couldn't verify the server's identity."
        case .stepUp(.cancelled):
            "You cancelled the sign-in check. You can try the same approval again."
        case .stepUp:
            "The sign-in check couldn't finish. Try again."
        case .http(_, let problem) where problem?.code == .letterApprovalMismatch || problem?.code == .letterSignatureRequired:
            "The server didn't accept this approval. Open the letter again to check it."
        case .http(401, _):
            "Sign in to Morndo again to continue."
        case .http(403, _):
            "You don't have permission to answer this letter."
        case .http(404, _), .http(409, _):
            "This question changed or closed. Open it again to see where it stands."
        case .http(429, _):
            "Too many requests. Wait a moment and try again."
        case .http:
            "The server didn't accept this answer. Try opening the letter again."
        }
    }
}
