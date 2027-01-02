import CoreFoundation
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
        var id: String? = nil
        var thread: String? = nil
    }

    struct Metadata {
        struct Answers {
            let subject: String
            let opening: String
        }

        let answers: Answers?
        let deliverableUntil: Date?
        let summary: Words?

        init(json: [String: Any]) {
            if let parent = json["answers"] as? [String: Any],
               let subject = parent["subject"] as? String, let opening = parent["opening"] as? String {
                answers = Answers(subject: subject, opening: opening)
            } else {
                answers = nil
            }
            deliverableUntil = Self.deadline(json["letterDelivery"])
            if let item = json["letterSummary"] as? [String: Any],
               let subject = item["subject"] as? String, let sender = item["sender_line"] as? String,
               let recipient = item["receiver_line"] as? String {
                summary = Words(recipient: recipient, sender: sender, subject: subject, reply: nil, body: "")
            } else {
                summary = nil
            }
        }

        static func deadline(_ value: Any?) -> Date? {
            guard let delivery = value as? [String: Any],
                  let number = delivery["deliverable_until"] as? NSNumber,
                  CFGetTypeID(number) != CFBooleanGetTypeID(),
                  let seconds = UInt64(number.stringValue), seconds > 0 else { return nil }
            return Date(timeIntervalSince1970: TimeInterval(seconds))
        }

        static func recentDeliveryWindow(hub: any Hub) async throws -> Date? {
            let data = try await hub.get("/decisions")
            guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let items = json["items"] as? [[String: Any]] else {
                throw HubFailure.undecodable("The decisions could not be read.")
            }
            return items.compactMap { row -> Date? in
                guard let delivery = row["letterDelivery"] as? [String: Any],
                      delivery["state"] as? String == "not_sent" else { return nil }
                return deadline(delivery)
            }.max()
        }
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
                          reply: letter.reply, body: letter.body, id: letter.id, thread: letter.thread)
        } catch {
            snapshot = nil
            problem = (error as? SignerError) ?? .unsupportedLetter
            let fields = object as? [String: Any] ?? [:]
            words = Words(recipient: fields["receiver_line"] as? String ?? "", sender: fields["sender_line"] as? String ?? "",
                          subject: fields["subject"] as? String ?? "", reply: fields["reply"] as? String,
                          body: fields["body"] as? String ?? "", id: fields["id"] as? String, thread: fields["thread"] as? String)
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

    static func read(hub: any Hub, id: Cockpit.DecisionId) async throws -> (Cockpit.DecisionView, Self?, Metadata) {
        let bytes = try await hub.get("/decisions/\(id)")
        do {
            let decoder = JSONDecoder()
            guard var object = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
                throw SignerError.unsupportedLetter
            }
            let metadata = Metadata(json: object)
            guard let letter = object["letter"], !(letter is NSNull) else {
                return (try decoder.decode(Cockpit.DecisionView.self, from: bytes), nil, metadata)
            }
            let review = try Self(letter, digest: object["letterDigest"] as? String)
            // Future formats may change the shape of the letter itself.
            if let view = try? decoder.decode(Cockpit.DecisionView.self, from: bytes) { return (view, review, metadata) }
            object.removeValue(forKey: "letter")
            return (try decoder.decode(Cockpit.DecisionView.self, from: JSONSerialization.data(withJSONObject: object)), review, metadata)
        } catch {
            throw HubFailure.undecodable("The decision could not be read.")
        }
    }
}

/// A rectangle in the scroll view's coordinates, clipped by the measured
/// action bar. A layout without a bar measurement never counts as read.
struct LetterVisibility: Equatable {
    let range: ClosedRange<CGFloat>?
    let size: CGSize
    let viewport: CGSize

    static func sample(frame: CGRect, viewport: CGSize, barTop: CGFloat?) -> Self? {
        guard let barTop, frame.height > 0, viewport.height > 0 else { return nil }
        let bounds = CGSize(width: viewport.width, height: max(0, min(viewport.height, barTop)))
        let visible = CGRect(origin: .zero, size: bounds).intersection(frame)
        let range = !visible.isNull && visible.height > 0 && visible.width >= frame.width - 0.5
            ? (visible.minY - frame.minY)...(visible.maxY - frame.minY) : nil
        return Self(range: range, size: frame.size, viewport: bounds)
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
