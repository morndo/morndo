import Foundation
import SwiftUI
import Testing
@testable import Morndo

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
        let queue = QueueModel(hub: hub)
        await queue.load()
        #expect(queue.approveLabel(for: "d1").isEmpty)
        let brief = BriefModel(hub: hub)
        await brief.load()
        #expect(brief.approveLabel(for: "d1").isEmpty)
        await brief.approve("d1", detail: view)
        #expect(hub.commands.isEmpty)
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
        let store = MemoryStore()
        let decision = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(store: store))
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        hub.failCommands(HubFailure.unreachable("lost reply"))
        await decision.signLetter(with: owner)
        #expect(decision.canRetryLetter)
        #expect(hub.commands.count == 2)
        await decision.signLetter(with: owner)
        #expect(hub.commands.count == 2)

        let reopened = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(store: store))
        await reopened.load()
        #expect(reopened.canRetryLetter)
        hub.replyToCommands("result-approve-d2")
        await reopened.retryLetter()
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

    @Test func signingWithUnreadTextDoesNotAskForAFingerprint() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let signer = SoftwareLetterDevice()
        let owner = OwnerKey(device: signer)
        _ = try await owner.setUp()
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...100, height: 400, width: 500)
        decision.showLetterRange(300...400, height: 400, width: 500)
        #expect(decision.letterCanSign == false)
        await decision.signLetter(with: owner)
        #expect(signer.prompts == 0)
        #expect(hub.commands.isEmpty)
    }

    @Test func pendingReceiptDoesNotSayTheLetterWasDelivered() {
        let delivery = Cockpit.LetterDelivery(accepted_at: nil, reason: "mailbox_receipt_pending", state: "on_its_way")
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

    @Test func expiredOrRefusedApprovalDoesNotBlockAnOpenLetter() async throws {
        let hub = MockHub.gtm()
        reply(hub, letter: letter())
        let owner = OwnerKey(device: SoftwareLetterDevice())
        _ = try await owner.setUp()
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
        let store = MemoryStore()
        let decision = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(store: store))
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        hub.failCommands(HubFailure.unreachable("lost reply"))
        await decision.signLetter(with: owner)
        let attempts = hub.commands.count
        #expect(attempts == 2)
        reply(hub, letter: letter(body: "A replacement draft.\n"))
        let reopened = DecisionModel(hub: hub, id: "d1", outbox: LetterOutbox(store: store))
        await reopened.load()
        #expect(reopened.canRetryLetter == false)
        await reopened.retryLetter()
        #expect(hub.commands.count == attempts)
        #expect(store.string(for: .letterOutbox) == nil)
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
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        decision.showLetterRange(0...400, height: 400, width: 500)
        await decision.signLetter(with: owner)
        #expect(hub.commands.count == 1)
        #expect(decision.canRetryLetter)
        #expect(signer.prompts == 1)
    }

    @Test func startingOverForgetsOnlyTheOldKey() async throws {
        let device = SoftwareLetterDevice()
        let owner = OwnerKey(device: device)
        let old = try await owner.setUp()
        device.enrollment = Data([2])
        #expect(throws: SignerError.keyLost) { try owner.publicKey() }
        try owner.forget()
        #expect(throws: SignerError.noKey) { try owner.publicKey() }
        let new = try await owner.setUp()
        #expect(new != old)
        #expect(device.setups == 2)
        #expect(OwnerKey.comparisonCode(for: new).split(separator: "-").map(\.count) == [4, 4, 4, 4])
    }
}
