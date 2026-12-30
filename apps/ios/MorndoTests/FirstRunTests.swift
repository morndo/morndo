import Foundation
import MorndoCore
import SwiftUI
import Testing
@testable import Morndo

@MainActor struct FirstRunTests {
    @Test func theAppLinksTheSharedModels() {
        let hub = OfflineHub()
        #expect(BriefModel(hub: hub).view == nil)
        #expect(DecisionModel(hub: hub, id: "sample").id == "sample")
        #expect(DeviceName.current() == "iPhone")
        #expect(KeychainTokenStore.appService == "com.morndo.Morndo.ios")
    }

    @Test func callbackForAnotherStateCannotExchangeItsCode() async throws {
        let url = try #require(URL(string: "https://hub.example.test"))
        let origin = try #require(HubOrigin(url))
        let hub = TestHub()
        let store = MemoryTokenStore()
        let auth = SignInModel(store: store, sheet: WrongStateSheet(), device: "iPhone", install: "sample-install")
        #expect(await !auth.signIn(hub: hub, address: url, origin: origin))
        #expect(auth.state(origin) == .signedOut(.notThisRequest))
        #expect(await hub.exchanges == 0)
        #expect(store.peek(origin) == nil)
    }

    @Test func returningToTheForegroundReadsOnce() async {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        await app.sceneChanged(.inactive)
        await app.sceneChanged(.active)
        #expect(await hub.briefReads == 1)
        await app.sceneChanged(.background)
        await app.sceneChanged(.inactive)
        await app.sceneChanged(.active)
        await app.sceneChanged(.active)
        #expect(await hub.briefReads == 2)
    }

    @Test func thePhoneUsesTheMacsWordAndTheHubsReadFirstPolicy() async throws {
        let hub = TestHub()
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        var detail = try #require(model.view)
        detail.approveLabel = "Send the draft"
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == DecisionModel.inlineLabel(for: detail))
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == "Send the draft")

        detail.blocks = [.example(.init(text: "Read this first."))]
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == nil)

        detail.blocks = []
        detail.approveLabel = ""
        detail.options = [.init(key: "wait", label: "Wait", recommended: true)]
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == nil)
    }

    @Test func aChangedQuickAnswerSendsNothingAndExplainsWhy() async throws {
        let hub = TestHub(holdFirstChoice: false)
        let workspace = PhoneWorkspace(hub: hub)
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        let detail = try #require(model.view)
        let shownLabel = try #require(PhoneWorkspace.quickAnswerLabel(for: detail))

        await hub.changeApproveLabel(to: "Wait for the next brief")
        let problem = await workspace.answerQuickly("sample", shownLabel: shownLabel)
        #expect(problem == "This answer changed. Open the brief to review it.")
        #expect(await hub.commands.isEmpty)
    }

    @Test func anUnchangedQuickAnswerSendsTheOptionNamedOnTheButton() async {
        let hub = TestHub(holdFirstChoice: false)
        let workspace = PhoneWorkspace(hub: hub)
        let problem = await workspace.answerQuickly("sample", shownLabel: "Ship the sample")
        #expect(problem == nil)
        #expect(await hub.commands == ["decision.choose"])
        #expect(await hub.chosenOption == "ship")
    }

    @Test func doubleTapSendsOnceAndTakeBackReopensTheDecision() async throws {
        let hub = TestHub()
        let workspace = PhoneWorkspace(hub: hub)
        let model = workspace.decision("sample")
        await model.load()
        let option = try #require(model.options.first)
        let answer = Task { await model.choose(option) }
        await hub.waitForCommand()
        await model.choose(option)
        await hub.releaseCommand()
        await answer.value
        #expect(model.stateWord == "Answer recorded.")
        #expect(model.actions == [.undo])
        #expect(await hub.commands == ["decision.choose"])
        await model.undo()
        #expect(model.stateWord == "Open")
        #expect(await hub.commands == ["decision.choose", "decision.undo"])
    }
}

@MainActor private final class WrongStateSheet: AuthSheet {
    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        try #require(URL(string: "morndo://auth?state=another-request&code=sample-code"))
    }
}

private actor TestHub: Hub {
    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    private(set) var exchanges = 0
    private(set) var briefReads = 0
    private(set) var commands: [String] = []
    private var waiting: CheckedContinuation<Void, Never>?
    private var started: CheckedContinuation<Void, Never>?
    private var answered = false
    private var approveLabel = "Ship the sample"
    private let holdFirstChoice: Bool
    private(set) var chosenOption: String?

    init(holdFirstChoice: Bool = true) {
        self.holdFirstChoice = holdFirstChoice
    }

    func changeApproveLabel(to label: String) { approveLabel = label }

    func get(_ path: String) async throws -> Data {
        if path == "/brief" {
            briefReads += 1
            throw HubFailure.unreachable("fixture")
        }
        let state = answered ? "answered" : "open"
        return Data("""
            {"id":"sample","approveLabel":"\(approveLabel)","canDecide":true,"canUndo":\(answered),
            "cardContext":"The sample is ready.","changeRequest":null,"context":null,"contextLine":"Ready to send.",
            "doneNote":"Answer recorded.","dueAt":"2026-12-30T18:00:00Z","goalChange":null,"guardrail":null,
            "ifNoAnswer":null,"laneId":null,"minutes":2,"nextSteps":[],"numbers":[],"opportunity":null,
            "options":[{"key":"ship","label":"Ship the sample","recommended":true}],"position":{"index":1,"of":1,"open":1},
            "proof":null,"proposer":null,"provenance":null,"release":null,"risk":null,"rule":null,"shortTitle":"Ship",
            "state":"\(state)","suggestion":null,"title":"Ship the sample","topicId":"sample","topicName":"Samples","whyYours":null}
            """.utf8)
    }

    func act(_ data: Data, key: String) async throws -> Data {
        let command = try JSONDecoder().decode(Cockpit.Command.self, from: data)
        switch command {
        case .decisionChoose(let choice):
            chosenOption = choice.option
            commands.append("decision.choose")
            if holdFirstChoice && commands.count == 1 {
                await withCheckedContinuation { continuation in
                    waiting = continuation
                    started?.resume()
                    started = nil
                }
            }
            answered = true
        case .decisionUndo:
            commands.append("decision.undo")
            answered = false
        default:
            Issue.record("Unexpected command")
        }
        return Data("{}".utf8)
    }

    func waitForCommand() async {
        if waiting == nil { await withCheckedContinuation { started = $0 } }
    }

    func releaseCommand() {
        waiting?.resume()
        waiting = nil
    }

    nonisolated func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { NoSubscription() }
    nonisolated func close() {}

    func proveIdentity(pin: HubPin?) async throws -> HubPin {
        HubPin(publicKey: "sample-key", fingerprint: "sample-fingerprint",
               statement: "sample-statement", statementSignature: "sample-signature")
    }

    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL {
        try #require(URL(string: "https://hub.example.test/pair/app?flow=sample"))
    }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        exchanges += 1
        throw SignInFailure.refused
    }
}
