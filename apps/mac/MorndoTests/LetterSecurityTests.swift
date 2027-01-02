import Foundation
import Testing
@testable import Morndo

@MainActor struct LetterSecurityTests {
    private let ownLine = "larch@fen#0123456789abcdefghjkmnpqrw"
    private let partnerLine = "reed@cove#wvtsrqpnmkjhgfedcba9876540"
    private let ownKey = Data([
        0x04, 0x4a, 0xcb, 0x61, 0xcb, 0x9d, 0xa7, 0xd5, 0x53, 0xd2, 0x93,
        0xa8, 0xe9, 0xa6, 0xd1, 0x03, 0x9f, 0x6a, 0x9f, 0xeb, 0x61, 0xf4,
        0x60, 0x28, 0x91, 0xee, 0x0d, 0x4b, 0xcb, 0xaf, 0xa2, 0xbb, 0xa5,
        0x76, 0x6d, 0x69, 0xd4, 0xbb, 0xf2, 0xc8, 0xf2, 0x4e, 0x34, 0xa3,
        0xb7, 0x90, 0xb8, 0xa1, 0x30, 0x5a, 0xc9, 0xb7, 0xfe, 0x0a, 0x75,
        0x1e, 0x09, 0xf6, 0xb8, 0x3c, 0xdf, 0x5b, 0xbb, 0x1d, 0xd0
    ]).base64EncodedString()
    private let partnerKey = Data([
        0x04, 0xb6, 0x0d, 0x5f, 0xcb, 0x4e, 0x7a, 0x21, 0xff, 0x98, 0xc9,
        0x39, 0x9a, 0xf5, 0xb1, 0x51, 0x3b, 0xe7, 0xf3, 0x1d, 0xd5, 0x02,
        0xb0, 0xf9, 0x16, 0xb2, 0xf9, 0xd4, 0xb7, 0x83, 0x18, 0x22, 0x5d,
        0xbb, 0xf8, 0x3a, 0x97, 0x5e, 0x10, 0xc4, 0xbb, 0x17, 0xe4, 0xfa,
        0x76, 0xf4, 0x21, 0xb4, 0x8e, 0x91, 0x39, 0xa7, 0x7d, 0xad, 0x63,
        0xb0, 0x9d, 0xae, 0x39, 0xbb, 0x03, 0xc6, 0xb3, 0xff, 0xc1
    ]).base64EncodedString()

    @Test func bothPartnersSeeTheProgramCode() throws {
        let pair = try LetterPartner(ownLine: ownLine, line: partnerLine, publicKey: partnerKey)
        let reverse = try LetterPartner(ownLine: partnerLine, line: ownLine, publicKey: ownKey)
        #expect(pair.code(ownerPublicKey: ownKey) == "fd29-8e7c-2008-7588-d0b1-a000-491e-cf52")
        #expect(reverse.code(ownerPublicKey: partnerKey) == pair.code(ownerPublicKey: ownKey))
    }

    @Test func partnerReplacementAndRemovalRequireFreshConsent() async throws {
        let device = SoftwareLetterDevice()
        let owner = OwnerKey(device: device)
        _ = try owner.enroll()
        let first = try LetterPartner(ownLine: ownLine, line: partnerLine, publicKey: partnerKey)
        let replacement = try LetterPartner(ownLine: ownLine, line: partnerLine, publicKey: ownKey)
        try await owner.confirmPartner(first, comparedCode: first.code(ownerPublicKey: owner.publicKey()))
        device.refusal = .cancelled
        await #expect(throws: SignerError.cancelled) {
            try await owner.confirmPartner(replacement, comparedCode: replacement.code(ownerPublicKey: owner.publicKey()))
        }
        await #expect(throws: SignerError.cancelled) {
            try await owner.removePartner(first)
        }
        #expect(try owner.partners() == [first])
    }

    @Test func aStaleResetDoesNotDeleteTheReplacement() throws {
        let owner = OwnerKey(device: SoftwareLetterDevice())
        _ = try owner.enroll()
        let held = try owner.resetReference()
        try owner.forget(held)
        let replacement = try owner.enroll()
        #expect(throws: SignerError.keyChanged) { try owner.forget(held) }
        #expect(try owner.publicKey() == replacement)
    }

    @Test func pendingApprovalIsProtectedScopedAndPurged() async throws {
        let device = SoftwareLetterDevice()
        let owner = OwnerKey(device: device)
        let storage = LetterOutbox.Storage(vault: owner.vault)
        let scope = LetterOutbox.Scope(origin: "https://fern.example", person: "reed", pin: "sample-pin", session: "sample-session")
        let foreign = LetterOutbox.Scope(origin: scope.origin, person: "larch", pin: scope.pin, session: scope.session)
        let otherPin = LetterOutbox.Scope(origin: scope.origin, person: scope.person, pin: "other-pin", session: scope.session)
        let nextSession = LetterOutbox.Scope(origin: scope.origin, person: scope.person, pin: scope.pin, session: "new-session")
        let outbox = LetterOutbox(storage: storage) { scope }
        let expires = UInt64(Date.now.timeIntervalSince1970) + 60
        let entry = LetterOutbox.Entry(command: .decisionChoose(.init(decisionId: "draft", option: "A")), key: "sample-attempt",
                                       expiresAt: expires, snapshot: Data([1]), ownerPublicKey: ownKey,
                                       partner: try LetterPartner(ownLine: ownLine, line: partnerLine, publicKey: partnerKey))
        try await outbox.save(entry, id: "draft")
        let reopened = LetterOutbox.Storage(vault: owner.vault)
        try await reopened.prepare()
        #expect(LetterOutbox(storage: reopened) { scope }["draft"]?.key == entry.key)
        #expect(LetterOutbox(storage: reopened) { foreign }["draft"] == nil)
        #expect(LetterOutbox(storage: reopened) { otherPin }["draft"] == nil)
        #expect(LetterOutbox(storage: reopened) { nextSession }["draft"] == nil)
        try await storage.sweep(at: Date(timeIntervalSince1970: TimeInterval(expires)))
        let purged = LetterOutbox.Storage(vault: owner.vault)
        try await purged.prepare()
        #expect(LetterOutbox(storage: purged) { scope }["draft"] == nil)
        let hub = MockHub.gtm()
        hub.reply(Path.decisions, fixture: "decisions") { json in
            var items = json["items"] as? [[String: Any]] ?? []
            items[0]["id"] = "draft"
            items[0]["state"] = "answered"
            items[0]["letterDelivery"] = ["state": "not_sent", "accepted_at": NSNull(), "reason": "declined"]
            json["items"] = items
        }
        try await outbox.save(entry, id: "draft")
        try await outbox.reconcileTerminalApprovals(hub: hub)
        #expect(outbox["draft"] == nil)
        try await outbox.save(entry, id: "draft")
        try await storage.purge(origin: scope.origin)
        let signedOut = LetterOutbox.Storage(vault: owner.vault)
        try await signedOut.prepare()
        #expect(LetterOutbox(storage: signedOut) { scope }["draft"] == nil)
    }

    @Test func unsignedReplyAndPossibleDeliveryRemainReadable() async throws {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") {
            $0["answers"] = ["subject": "Earlier trays", "opening": "A made-up opening."]
            $0["letterDelivery"] = ["state": "not_sent", "reason": NSNull(), "accepted_at": NSNull(),
                                    "deliverable_until": 1_900_000_000]
            $0["letterSummary"] = ["subject": "Seed trays", "sender_line": ownLine, "receiver_line": partnerLine]
        }
        let (detail, review) = try await LetterReview.read(hub: hub, id: "d1")
        #expect(review == nil)
        #expect(detail.answers?.subject == "Earlier trays")
        #expect(detail.answers?.opening == "A made-up opening.")
        #expect(detail.letterSummary?.subject == "Seed trays")
        #expect(detail.letterDelivery?.arrivalDeadline == Date(timeIntervalSince1970: 1_900_000_000))
    }

    @Test func hiddenWhitespaceCanBeInspectedWithoutChangingTheText() {
        let text = "One  \n\tTwo\n"
        #expect(LetterText.hasHiddenCharacters(text))
        #expect(LetterText.inspection(text) == "One··↵\n→Two↵\n")
        #expect(!LetterText.hasHiddenCharacters("One two"))
    }

    @Test func anUnmeasuredBarCannotCreditTheTailOfTheLetter() {
        let frame = CGRect(x: 0, y: 0, width: 500, height: 400)
        #expect(LetterVisibility.sample(frame: frame, viewport: CGRect(x: 0, y: 0, width: 500, height: 400), barTop: nil) == nil)
        #expect(LetterVisibility.sample(frame: frame, viewport: CGRect(x: 0, y: 0, width: 500, height: 400), barTop: 300)?.range == 0...300)
        let viewport = CGRect(x: 250, y: 140, width: 500, height: 400)
        let offsetFrame = CGRect(x: 250, y: 100, width: 500, height: 400)
        #expect(LetterVisibility.sample(frame: offsetFrame, viewport: viewport, barTop: 430)?.range == 40...330)
    }
}
