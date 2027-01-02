import CryptoKit
#if DEBUG
import Synchronization
#endif
import Foundation

/// Order comes from the merged transcript, including rows with the same timestamp.
struct PhoneJumps: Equatable {
    #if DEBUG
    static let work = Mutex((scans: 0, hashes: 0))
    #endif
    typealias ID = Cockpit.MessageId
    let own: [ID]
    let answer: Cockpit.Message?
    let newestPerson: ID?
    let mark: String

    init(_ messages: [Cockpit.Message], me: Cockpit.PersonId?) {
        #if DEBUG
        Self.work.withLock { $0.scans += 1 }
        #endif
        var questions: [ID] = []
        var reply: Cockpit.Message?
        for row in messages where row.notes?.isEmpty != false && row.decisionId == nil {
            guard row.delivery == nil || row.delivery?.state == "arrived" else { continue }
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
        newestPerson = messages.last { $0.author.kind == .person }?.id
        mark = Self.fingerprint(reply)
    }

    func previous(_ current: ID?) -> ID? {
        guard let current, let index = own.firstIndex(of: current) else { return own.last }
        return own[..<index].last
    }

    // Only opaque fingerprints leave memory. The same row can grow after the app closes.
    private static func fingerprint(_ answer: Cockpit.Message?) -> String {
        guard let answer else { return "waiting" }
        #if DEBUG
        Self.work.withLock { $0.hashes += 1 }
        #endif
        let parts = [answer.id.rawValue, answer.text, answer.attachment?.name ?? ""]
        return Data(SHA256.hash(data: Data(parts.joined(separator: "\0").utf8))).base64EncodedString()
    }

    func unread(since seen: String?) -> ID? {
        guard let seen, answer != nil, seen != mark else { return nil }
        return own.last
    }
}

/// An office has one bounded list for each reader. Only digests go into
/// preferences. Manager and lane drafts put the origin in different places.
@MainActor enum PhoneReadHistory {
    private static let prefix = "phone.read."

    static func remember(_ mark: String, key: String) {
        let defaults = UserDefaults.standard
        let group = String(key.prefix(while: { $0 != ":" }))
        let index = group + ".order"
        var keys = defaults.stringArray(forKey: index) ?? []
        guard defaults.string(forKey: key) != mark || !keys.contains(key) else { return }
        keys.removeAll { $0 == key }
        keys.append(key)
        while keys.count > 50 { defaults.removeObject(forKey: keys.removeFirst()) }
        defaults.set(keys, forKey: index)
        defaults.set(mark, forKey: key)
    }

    static func clear(originDigest: String) {
        let office = prefix + originDigest + "."
        let defaults = UserDefaults.standard
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
            // Previous releases had opaque, unscoped keys that cannot be
            // attributed to one office. Retire those on the first sign-out.
            if key.hasPrefix(office) || !key.dropFirst(prefix.count).contains(".") {
                defaults.removeObject(forKey: key)
            }
        }
    }
}
