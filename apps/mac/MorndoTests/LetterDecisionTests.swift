import Foundation
import SwiftUI
import Synchronization
import Testing
@testable import Morndo

private final class ObservedApprovalVault: LetterVault, Sendable {
    struct Access {
        let onMainThread: Bool
        let sent: Int
    }

    private let data = Mutex<Data?>(nil)
    private let accesses = Mutex<[Access]>([])
    private let hub: MockHub

    init(hub: MockHub) { self.hub = hub }

    var history: [Access] { accesses.withLock { $0 } }

    func read(_ slot: LetterVaultSlot) throws -> Data? {
        record()
        return data.withLock { $0 }
    }

    func write(_ value: Data?, to slot: LetterVaultSlot) throws {
        record()
        data.withLock { $0 = value }
    }

    private func record() {
        let access = Access(onMainThread: Thread.isMainThread, sent: hub.commands.count)
        accesses.withLock { $0.append(access) }
    }
}

@MainActor struct LetterDecisionTests {
    private let path = "/decisions/d1"

    private func letter(version: Int = 1, body: String = "**Seed trays**\nhttps://fern.example/trays\n") -> [String: Any] {
        ["purpose": "letter-send", "version": version, "sender_line": "reed@cove#" + String(repeating: "0", count: 26),
         "receiver_line": "larch@fern#" + String(repeating: "4", count: 26), "id": "0000000000000001",
         "thread": "reed@cove/0000000000000000", "reply": "reed@cove/0000000000000000", "subject": "Seed trays", "body": body]
    }

    private func reply(_ hub: MockHub, letter: [String: Any], delivery: String? = "open", state: String = "open",
                       due: String = "2099-01-01T00:00:00Z") {
        hub.reply(path, fixture: "decision-d1") {
            $0["letter"] = letter
            $0["letterDelivery"] = delivery.map { state -> [String: Any] in
                ["state": state, "accepted_at": NSNull(), "reason": NSNull()]
            }
            $0["state"] = state
            $0["dueAt"] = due
            $0["approveLabel"] = "Send it"
            $0["options"] = [["key": "A", "label": "Send it", "recommended": true],
                             ["key": "B", "label": "Do not send", "recommended": false]]
            $0["doneNote"] = "Sent: Send it"
            $0["blocks"] = []
        }
    }

    private func confirmSamplePartner(_ owner: OwnerKey) async throws {
        let local = try owner.publicKey()
        let partner = try LetterPartner(ownLine: "reed@cove#" + String(repeating: "0", count: 26),
                                        line: "larch@fern#" + String(repeating: "4", count: 26), publicKey: local)
        try await owner.confirmPartner(partner, comparedCode: partner.code(ownerPublicKey: local))
    }

    @Test func genericApprovalAndChoiceCannotSendALetter() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        let view = try #require(decision.view)
        #expect(DecisionModel.inlineLabel(for: view).isEmpty)
        #expect(decision.options.isEmpty)
        await decision.approve()
        await decision.choose(try #require(view.options?.first))
        // A letter's row says so in two ways, and each alone keeps the quick button away.
        let delivery: [String: Any] = ["state": "open", "reason": NSNull(), "accepted_at": NSNull()]
        let rows: [[String: Any]] = [["approveLabel": ""], ["approveLabel": "Send it", "letterDelivery": delivery]]
        for row in rows {
            hub.reply(Path.decisions, fixture: "decisions") { queue in
                var items = queue["items"] as! [[String: Any]]
                items[0].merge(row) { $1 }
                queue["items"] = items
            }
            let queue = QueueModel(hub: hub)
            await queue.load()
            #expect(queue.approveLabel(for: "d1").isEmpty)
        }
        hub.reply(Path.brief, fixture: "brief") { brief in
            var decisions = brief["decisions"] as! [[String: Any]]
            decisions[0]["approveLabel"] = ""
            brief["decisions"] = decisions
        }
        let brief = BriefModel(hub: hub)
        await brief.load()
        #expect(brief.approveLabel(for: "d1").isEmpty)
        await brief.approve("d1", detail: view)
        #expect(hub.commands.isEmpty)
    }

    @Test func listsReadApprovalLabelsWithoutOpeningLetterQuestions() async {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        hub.reply(Path.brief, fixture: "brief") { brief in
            var decisions = brief["decisions"] as! [[String: Any]]
            decisions[0]["approveLabel"] = ""
            decisions[1]["approveLabel"] = "Send the sample"
            brief["decisions"] = decisions
        }
        hub.reply(Path.decisions, fixture: "decisions") { queue in
            var items = queue["items"] as! [[String: Any]]
            items[0]["approveLabel"] = ""
            items[0]["letterDelivery"] = ["state": "open", "reason": NSNull(), "accepted_at": NSNull()]
            items[1]["approveLabel"] = "Send the sample"
            queue["items"] = items
        }
        let brief = BriefModel(hub: hub)
        let queue = QueueModel(hub: hub)
        await brief.load()
        await queue.load()
        #expect(hub.reads == [Path.brief, Path.decisions])
        #expect(brief.approveLabel(for: "d1").isEmpty)
        #expect(queue.approveLabel(for: "d1").isEmpty)
        #expect(brief.approveLabel(for: "d2") == "Send the sample")
        #expect(queue.approveLabel(for: "d2") == "Send the sample")
    }

    @Test func storedApprovalIsNotDelivery() async {
        let hub = MockHub.gtm()
        reply(hub, letter: letter(), delivery: "on_its_way", state: "answered")
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        #expect(decision.stateWord == "On its way")
    }

    @Test(arguments: [1, 2])
    func literalDraftIsReadableWithoutACompatibleHub(version: Int) async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter(version: version), delivery: version == 1 ? nil : "open")
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        let review = try #require(decision.letterReview)
        #expect(review.words.body == "**Seed trays**\nhttps://fern.example/trays\n")
        #expect(review.words.subject == "Seed trays")
        decision.showLetterRange(0...400, height: 400, width: 500)
        #expect(decision.letterBlock != nil)
        #expect(!decision.letterCanSign)
    }

    @Test func lostReplyReusesProofAndKeyWithoutPromptingAgain() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let storage = LetterOutbox.Storage(vault: owner.vault)
        let decision = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(storage: storage) { .software })
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        hub.failCommands(HubFailure.unreachable("lost reply"))
        await decision.signLetter(with: owner)
        #expect(decision.canRetryLetter)
        #expect(hub.commands.count == 2)
        await decision.signLetter(with: owner)
        #expect(hub.commands.count == 2)

        let reopened = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(storage: LetterOutbox.Storage(vault: owner.vault)) { .software })
        await reopened.load()
        #expect(reopened.canRetryLetter)
        hub.replyToCommands("result-approve-d2")
        await reopened.retryLetter(with: owner)
        #expect(hub.commands.count == 3)
        #expect(Set(hub.commands).count == 1)
        #expect(Set(hub.sentKeys).count == 1)
        #expect(signer.prompts == 1)
        let command = try #require(hub.commands.first)
        guard case .decisionChoose(let choice) = try JSONDecoder().decode(Cockpit.Command.self, from: command) else {
            Issue.record("Expected a signed option")
            return
        }
        #expect(choice.option == "A")
        #expect(choice.letterApproval?.letter.body == "**Seed trays**\nhttps://fern.example/trays\n")
    }

    @Test(arguments: ["edit", "answer", "expiry", "cancel"])
    func promptCannotSendAChangedOrCancelledLetter(outcome: String) async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        signer.onPrompt = {
            switch outcome {
            case "edit": reply(hub, letter: letter(body: "Different words.\n"))
            case "answer": reply(hub, letter: letter(), delivery: "on_its_way", state: "answered")
            case "expiry": reply(hub, letter: letter(), due: "2000-01-01T00:00:00Z")
            default: signer.refusal = .cancelled
            }
        }
        await decision.signLetter(with: owner)
        #expect(signer.prompts == 1)
        #expect(signer.signatures == 0)
        #expect(hub.commands.isEmpty)
        #expect(decision.letterMessage?.contains(outcome == "cancel" ? "Not signed. Nothing was sent." : "Nothing was signed.") == true)
    }

    @Test func jumpingPastTextLeavesAnUnreadGap() async {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...100, height: 400, width: 500)
        decision.showLetterRange(300...400, height: 400, width: 500)
        #expect(!decision.didReadLetter)
        decision.showLetterRange(99...301, height: 400, width: 500)
        #expect(decision.didReadLetter)
        decision.showLetterRange(0...100, height: 500, width: 400)
        #expect(decision.didReadLetter == false)
    }

    @Test func scrollGeometryRoundingDoesNotEraseReadCoverage() {
        let decision = DecisionModel(hub: MockHub.gtm(), id: "d1")
        decision.showLetterRange(0...280, height: 800, width: 500, viewport: CGSize(width: 520, height: 280))
        decision.showLetterRange(260...540, height: 800, width: 500, viewport: CGSize(width: 520, height: 280.1))
        decision.showLetterRange(520...800, height: 800, width: 500, viewport: CGSize(width: 520, height: 279.9))
        #expect(decision.didReadLetter)
        decision.showLetterRange(520...800, height: 800, width: 500, viewport: CGSize(width: 520, height: 259))
        #expect(!decision.didReadLetter)
    }

    @Test func signingWithUnreadTextDoesNotAskForAFingerprint() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...100, height: 400, width: 500)
        decision.showLetterRange(300...400, height: 400, width: 500)
        #expect(decision.letterCanSign == false)
        await decision.signLetter(with: owner)
        #expect(signer.prompts == 0)
        #expect(hub.commands.isEmpty)
    }

    @Test func pendingReceiptDoesNotSayTheLetterWasDelivered() throws {
        let json = #"{"accepted_at":null,"deliverable_until":null,"reason":"mailbox_receipt_pending","state":"on_its_way"}"#
        let delivery = try JSONDecoder().decode(Cockpit.LetterDelivery.self, from: Data(json.utf8))
        let title = LetterDeliveryWords.title(delivery, state: .answered)
        let detail = LetterDeliveryWords.detail(delivery.reason)
        #expect([title, detail].compactMap { $0 }.joined(separator: ". ") == "On its way. The mailbox hasn't confirmed it yet.")
    }

    @Test func unconfirmedPartnerCannotReceiveAnApproval() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        await decision.signLetter(with: owner)
        #expect(signer.prompts == 0)
        #expect(hub.commands.isEmpty)
    }

    @Test(arguments: ["sender_line", "receiver_line"])
    func bothFullLinesMustMatchTheConfirmedPair(field: String) async throws {
        let hub = MockHub.gtm()
        var changed = letter()
        let original = try #require(changed[field] as? String)
        changed[field] = String(original.dropLast()) + "8"
        reply(hub, letter: changed)
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        #expect(decision.letterCanSign)
        await decision.signLetter(with: owner)
        #expect(decision.letterMessage == SignerError.unconfirmedPartner.localizedDescription)
        #expect(signer.prompts == 0)
        #expect(hub.commands.isEmpty)
    }

    @Test func expiredOrRefusedApprovalDoesNotBlockAnOpenLetter() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let owner = OwnerKey(device: SoftwareLetterDevice())
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        hub.failCommands(HubFailure.http(status: 403, problem: nil))
        await decision.signLetter(with: owner)
        #expect(hub.commands.count == 1)
        #expect(decision.letterCanAnswer)
    }

    @Test func aReopenedChangedDraftNeverRetriesTheOldApproval() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let owner = OwnerKey(device: SoftwareLetterDevice())
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let storage = LetterOutbox.Storage(vault: owner.vault)
        let decision = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(storage: storage) { .software })
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        hub.failCommands(HubFailure.unreachable("lost reply"))
        await decision.signLetter(with: owner)
        let attempts = hub.commands.count
        #expect(attempts == 2)
        reply(hub, letter: letter(body: "A replacement draft.\n"))
        let reopened = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(storage: LetterOutbox.Storage(vault: owner.vault)) { .software })
        await reopened.load()
        #expect(reopened.canRetryLetter == false)
        await reopened.retryLetter(with: owner)
        #expect(hub.commands.count == attempts)
    }

    @Test func largestTextUsesTheFullReadingScale() {
        #expect(LetterPage.readingScale(.large) == 1)
        #expect(LetterPage.readingScale(.accessibility5) == 2.5)
    }

    @Test func aCancelledPasskeyCheckDoesNotAutomaticallyRepeatTheCommand() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        hub.failCommands(HubFailure.stepUp(.cancelled))
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        await decision.signLetter(with: owner)
        #expect(hub.commands.count == 1)
        #expect(decision.canRetryLetter)
        #expect(signer.prompts == 1)
    }

    @Test func protectedApprovalIsStoredOffTheMainThreadBeforeTransmission() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let owner = OwnerKey(device: SoftwareLetterDevice())
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let vault = ObservedApprovalVault(hub: hub)
        let storage = LetterOutbox.Storage(vault: vault)
        let decision = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(storage: storage) { .software })
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        await decision.signLetter(with: owner)
        #expect(hub.commands.count == 1)
        #expect(vault.history.count >= 3)
        #expect(vault.history.prefix(2).allSatisfy { $0.sent == 0 })
        #expect(vault.history.allSatisfy { !$0.onMainThread })
    }

    @Test(arguments: ["underway", "stopped", "failed"])
    func earlierDeliveryWindowIsShownBeforeTheSignerIsPrompted(state: String) async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let deliveries = Fixture.json("letter-delivery-hub")
        let delivery = try #require(deliveries[state] as? [String: Any])
        let until = try #require(delivery["deliverable_until"] as? UInt64)
        hub.reply("/decisions", fixture: "decisions") {
            var items = $0["items"] as? [[String: Any]] ?? []
            items[0]["letterDelivery"] = delivery
            $0["items"] = items
        }
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        try await confirmSamplePartner(owner)
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        await decision.signLetter(with: owner)
        #expect(decision.approvalWarning?.until == Date(timeIntervalSince1970: TimeInterval(until)))
        #expect(decision.approvalWarning?.count == 1)
        #expect(signer.prompts == 0)
        #expect(hub.commands.isEmpty)
        await decision.signLetter(with: owner, acknowledging: decision.approvalWarning)
        #expect(signer.prompts == 1)
        #expect(hub.commands.count == 1)
    }

    @Test func arrivalWarningCountsEachLiveDeadline() async throws {
        let hub = MockHub.gtm()
        let deliveries = Fixture.json("letter-delivery-hub")
        hub.reply(Path.decisions, fixture: "decisions") { json in
            var items = json["items"] as? [[String: Any]] ?? []
            for (index, key) in ["underway", "stopped", "failed"].enumerated() {
                items[index]["letterDelivery"] = deliveries[key]
            }
            var expired = items[0]
            expired["id"] = "previous-expired"
            expired["letterDelivery"] = ["state": "not_sent", "reason": "draft_changed",
                                         "accepted_at": NSNull(), "deliverable_until": 1_900_000_000]
            items.append(expired)
            json["items"] = items
        }
        let window = try await LetterReview.recentDeliveryWindow(hub: hub, at: Date(timeIntervalSince1970: 1_950_000_000))
        #expect(window?.count == 3)
        #expect(window?.until == Date(timeIntervalSince1970: 2_000_000_300))
        let lastSecond = try await LetterReview.recentDeliveryWindow(hub: hub, at: Date(timeIntervalSince1970: 2_000_000_300.9))
        #expect(lastSecond?.count == 3)
        let ended = try await LetterReview.recentDeliveryWindow(hub: hub, at: Date(timeIntervalSince1970: 2_000_000_301))
        #expect(ended == nil)
    }

    @Test func startingOverForgetsOnlyTheOldKey() async throws {
        let device = SoftwareLetterDevice()
        let owner = OwnerKey(device: device)
        let old = try await owner.setUp()
        device.enrollment = Data([2])
        #expect(throws: SignerError.keyLost) { try owner.publicKey() }
        try owner.forget(owner.resetReference())
        #expect(throws: SignerError.noKey) { try owner.publicKey() }
        let new = try await owner.setUp()
        #expect(new != old)
        #expect(device.setups == 2)
        #expect(try owner.partners().isEmpty)
    }
}
