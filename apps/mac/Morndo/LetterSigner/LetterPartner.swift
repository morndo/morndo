import CryptoKit
import Foundation

enum LetterVaultSlot: String {
    case partners, pending
}

protocol LetterVault: Sendable {
    func read(_ slot: LetterVaultSlot) throws -> Data?
    func write(_ data: Data?, to slot: LetterVaultSlot) throws
}

struct LetterPartner: Codable, Equatable, Sendable {
    let ownLine: String
    let line: String
    let publicKey: String

    init(ownLine: String, line: String, publicKey: String) throws {
        guard Self.validLine(ownLine), Self.validLine(line), Self.address(ownLine) != Self.address(line),
              let point = Data(base64Encoded: publicKey), point.base64EncodedString() == publicKey,
              point.count == 65, (try? P256.Signing.PublicKey(x963Representation: point)) != nil else {
            throw SignerError.invalidPartner
        }
        self.ownLine = ownLine
        self.line = line
        self.publicKey = publicKey
    }

    var address: String { Self.address(line) }

    static func address(_ line: String) -> String { String(line.prefix { $0 != "#" }) }

    static func validAddress(_ value: Substring) -> Bool {
        value.utf8.count <= 64 && value.wholeMatch(of: /[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9._-]*/) != nil
    }

    static func validLine(_ line: String) -> Bool {
        guard let separator = line.firstIndex(of: "#"), validAddress(line[..<separator]) else { return false }
        let code = line[line.index(after: separator)...]
        return code.wholeMatch(of: /[0-9abcdefghjkmnpqrstvwxyz]{25}[048cgmrw]/) != nil
    }

    func code(ownerPublicKey: String) -> String {
        let own = [ownLine, ownerPublicKey]
        let other = [line, publicKey]
        let ordered = ownLine < line ? own + other : other + own
        var bytes = Data()
        for field in ["morndo-post owner-pair"] + ordered {
            bytes.field(Data(field.utf8))
        }
        return SHA256.hash(data: bytes).prefix(16).enumerated().map { index, byte in
            (index > 0 && index.isMultiple(of: 2) ? "-" : "") + String(format: "%02x", byte)
        }.joined()
    }
}

extension OwnerKey {
    private struct PartnerRoster: Codable {
        let owner: String
        var partners: [LetterPartner] = []
    }

    private func roster(for publicKey: String) throws -> PartnerRoster {
        guard let data = try read(.partners) else { return PartnerRoster(owner: publicKey) }
        let saved = try JSONDecoder().decode(PartnerRoster.self, from: data)
        return saved.owner == publicKey ? saved : PartnerRoster(owner: publicKey)
    }

    func partners() throws -> [LetterPartner] { try roster(for: publicKey()).partners }

    func partner(for letter: LetterSnapshot.Letter) throws -> LetterPartner {
        guard let match = try partners().first(where: {
            $0.ownLine.utf8.elementsEqual(letter.senderLine.utf8) && $0.line.utf8.elementsEqual(letter.receiverLine.utf8)
        }) else { throw SignerError.unconfirmedPartner }
        return match
    }

    nonisolated(nonsending) func confirmPartner(_ partner: LetterPartner, comparedCode: String,
                                               replacing oldPartner: LetterPartner? = nil) async throws {
        let publicKey = try publicKey()
        guard comparedCode == partner.code(ownerPublicKey: publicKey) else { throw SignerError.keyChanged }
        let before = try roster(for: publicKey)
        let old = oldPartner ?? before.partners.first { $0.address == partner.address }
        if let old {
            guard before.partners.contains(old) else { throw SignerError.keyChanged }
            if old == partner { return }
            try await authorizePartnerChange()
        }
        try Task.checkCancellation()
        guard try self.publicKey() == publicKey, try roster(for: publicKey).partners == before.partners else {
            throw SignerError.keyChanged
        }
        var after = before
        if let old { after.partners.removeAll { $0 == old } }
        guard !after.partners.contains(where: { $0.address == partner.address }) else { throw SignerError.invalidPartner }
        after.partners.append(partner)
        after.partners.sort { $0.address < $1.address }
        try write(JSONEncoder().encode(after), to: .partners)
    }

    nonisolated(nonsending) func removePartner(_ partner: LetterPartner) async throws {
        let publicKey = try publicKey()
        guard try roster(for: publicKey).partners.contains(partner) else { throw SignerError.keyChanged }
        try await authorizePartnerChange()
        try Task.checkCancellation()
        guard try self.publicKey() == publicKey else { throw SignerError.keyChanged }
        var current = try roster(for: publicKey)
        guard let index = current.partners.firstIndex(of: partner) else { throw SignerError.keyChanged }
        current.partners.remove(at: index)
        try write(JSONEncoder().encode(current), to: .partners)
    }
}

#if DEBUG
extension OwnerKey {
    /// The synthetic pair used by the loopback stand-in. Release builds have no seed path.
    func addSamplePartner() throws {
        let publicKey = try publicKey()
        let sample = try LetterPartner(ownLine: "reed@cove#" + String(repeating: "0", count: 26),
                                       line: "larch@fern#" + String(repeating: "4", count: 26), publicKey: publicKey)
        try write(JSONEncoder().encode(PartnerRoster(owner: publicKey, partners: [sample])), to: .partners)
    }
}
#endif
