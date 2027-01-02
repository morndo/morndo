import CryptoKit
import Foundation

/// Order comes from the merged transcript, including rows with the same timestamp.
struct PhoneJumps: Equatable {
    typealias ID = Cockpit.MessageId
    let own: [ID]
    let answer: Cockpit.Message?

    init(_ messages: [Cockpit.Message], me: Cockpit.PersonId?) {
        var questions: [ID] = []
        var reply: Cockpit.Message?
        for row in messages where row.notes?.isEmpty != false && row.decisionId == nil {
            switch row.author.kind {
            case .person where row.author.id == me:
                questions.append(row.id)
                reply = nil
            case .agent where !row.text.isEmpty || row.attachment != nil:
                reply = row
            default: break
            }
        }
        own = questions
        answer = reply
    }

    func previous(_ current: ID?) -> ID? {
        guard let current, let index = own.firstIndex(of: current) else { return own.last }
        return own[..<index].last
    }

    // Only opaque fingerprints leave memory. The same row can grow after the app closes.
    var mark: String {
        guard let answer else { return "waiting" }
        let parts = [answer.id.rawValue, answer.text, answer.attachment?.name ?? ""]
        return Data(SHA256.hash(data: Data(parts.joined(separator: "\0").utf8))).base64EncodedString()
    }

    func unread(since seen: String?) -> ID? {
        guard let seen, answer != nil, seen != mark else { return nil }
        return own.last
    }
}
