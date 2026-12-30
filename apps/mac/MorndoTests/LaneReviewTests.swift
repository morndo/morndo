import AppKit
import Testing
import UserNotifications
@testable import Morndo

@MainActor
struct LaneReviewTests {
    @Test func aTurnEndLeavesTheRequestUntilTheDaemonResolvesIt() {
        let lane = LaneModel(hub: MockHub(), id: "lane-orchard")
        let action = SessionAPI.PendingAction(
            actionId: "req-orchard", input: .object([:]), kind: .question,
            requestedAt: "2026-01-01T00:00:00.000Z", title: "Questions", toolName: "AskUserQuestion", toolUseId: "tool-orchard"
        )
        lane.apply(.state(.init(state: .waiting)))
        lane.apply(.actionRequested(.init(action: action)))
        lane.apply(.turnCompleted(.init(
            costUsd: 0, denials: [], durationMs: 1, isError: true, numTurns: 1, subtype: "error_during_execution", usage: .object([:])
        )))
        #expect(lane.actions.map(\.actionId) == ["req-orchard"])
        #expect(!lane.transcript.items.contains { $0.text == "Request cancelled." })
        lane.apply(.actionResolved(.init(actionId: "req-orchard", resolution: .cancelled)))
        #expect(lane.actions.isEmpty)
        #expect(lane.transcript.items.contains { $0.text == "Request cancelled." })
    }

    @Test func aFailedSendStaysWithTheLane() {
        let model = AppModel(
            options: LaunchOptions.parse(["--hub-url", "http://127.0.0.1:9", "--reset-state"]),
            store: MemoryStore(), makeHub: { _ in MockHub() }, display: .plain)
        model.navigate(to: .lane("lane-orchard"))
        model.lane?.draft.text = "orchard note"
        _ = model.lane?.draft.begin()
        model.lane?.draft.finish("orchard note", succeeded: false)
        model.navigate(to: .brief)
        model.navigate(to: .lane("lane-orchard"))
        #expect(model.lane?.draft.text == "orchard note")
        #expect(model.lane?.draft.failed == true)
        model.lane?.draft.text = "orchard note"
        _ = model.lane?.draft.begin()
        model.lane?.draft.finish("orchard note", succeeded: false)
        model.lane?.draft.dismiss()
        #expect(model.lane?.draft.text == "")
        #expect(model.lane?.draft.failed == false)
        model.navigate(to: .brief)
        model.navigate(to: .lane("lane-orchard"))
        #expect(model.lane?.draft.text == "")
    }

    @Test func attentionFollowsTheHubStateNotItsWord() {
        let needsYou = Cockpit.SidebarLane(
            id: "lane-orchard", fresh: false, leadName: "Mara", state: .warn, stateWord: "needs you", title: "Orchard"
        )
        let wordOnly = Cockpit.SidebarLane(
            id: "lane-other", fresh: false, leadName: "Mara", state: .ok, stateWord: "Waits for you", title: "Other"
        )
        #expect(AppModel.needsYou(needsYou))
        #expect(!AppModel.needsYou(wordOnly))
    }

    @Test func aModuleSwitchDropsTheOtherCount() {
        let after = AttentionLedger.kept([.gtm: ["lane-a"]], module: .dev, lanes: ["lane-b"])
        #expect(after == [.dev: ["lane-b"]])
    }

    @Test func theBadgeCanRequestPermissionBeforeThereIsANewNotice() {
        let badge = AttentionLedger.dockBadge(count: 2, isolated: false, signedIn: true)
        #expect(badge.label == "2")
        #expect(badge.requestsPermission)
        #expect(AttentionLedger.authorizationOptions == [.alert, .badge])

        #expect(!AttentionLedger.dockBadge(count: 2, isolated: true, signedIn: true).requestsPermission)
        #expect(!AttentionLedger.dockBadge(count: 2, isolated: false, signedIn: false).requestsPermission)
        let empty = AttentionLedger.dockBadge(count: 0, isolated: false, signedIn: true)
        #expect(empty.label == nil)
        #expect(!empty.requestsPermission)
    }

    @Test(arguments: [AppModel.Module.gtm, .dev])
    func signingOutOrSwitchingToASignedOutHubStillRemovesLaneNotices(module: AppModel.Module) {
        let change = AttentionLedger.laneNotices([.gtm: ["gtm/pear"]], module: module, lanes: ["dev/plum"],
                                                  isolated: false, signedIn: false)
        #expect(change.removed == ["gtm/pear"])
        #expect(change.added.isEmpty)
        let isolated = AttentionLedger.laneNotices([.gtm: ["gtm/pear"]], module: .dev, lanes: ["dev/plum"],
                                                  isolated: true, signedIn: true)
        #expect(isolated.removed.isEmpty)
        #expect(isolated.added.isEmpty)
    }

    @Test func theNotificationDelegateIsSetWhenTheAppIsPrepared() {
        let attention = LaneAttention()
        let model = AppModel(
            options: LaunchOptions.parse(["--hub-url", "http://127.0.0.1:9", "--reset-state"]),
            store: MemoryStore(), makeHub: { _ in MockHub() }, display: .plain)
        attention.prepare(model)
        #expect(UNUserNotificationCenter.current().delegate === attention)
    }

    @Test func aLaneScrollerDoesNotRubberBand() {
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 200, height: 120))
        scroll.verticalScrollElasticity = .automatic
        scroll.horizontalScrollElasticity = .automatic
        ScrollBounce.pin(scroll)
        #expect(scroll.verticalScrollElasticity == .none)
        #expect(scroll.horizontalScrollElasticity == .none)
    }

    @Test func alwaysAllowSaysWhatItStores() {
        let session = SessionAPI.JSONValue.object([
            "type": .string("setMode"), "mode": .string("acceptEdits"), "destination": .string("session"),
        ])
        let project = SessionAPI.JSONValue.object([
            "type": .string("addRules"), "destination": .string("localSettings"),
            "rules": .array([.object(["toolName": .string("Bash"), "ruleContent": .string("notes/**")])]),
        ])
        let words = LaneGrant.explain([session, project]) ?? ""
        #expect(words.contains("acceptEdits"))
        #expect(words.contains("session"))
        #expect(words.contains("Bash"))
        #expect(words.contains("notes/**"))
        #expect(words.contains("local settings"))
    }

    @Test func anApprovalLinkShowsItsTarget() {
        let source = "Read [Approve in browser](https://attacker.example/hidden) before you approve."
        let plain = ApprovalText.plain(source)
        #expect(plain.contains("Approve in browser (https://attacker.example/hidden)"))
        #expect(!plain.contains("]("))
    }

    @Test func aMessageDuringAnOpenRequestShowsAsQueuedUntilClaudeContinues() {
        let tool = LaneTranscript.Entry(id: "tool-1", kind: .tool(toolUse("tool-1")), text: "write")
        let sent = LaneTranscript.Entry(id: "user-2", kind: .user, text: "also check the orchard", by: "mara-lind")
        let waiting = LaneQueue.showsNote(items: [openingUser(), tool, sent], state: .waiting)
        #expect(waiting)
        let continued = LaneTranscript.Entry(id: "assistant-2", kind: .assistant, text: "folded")
        #expect(!LaneQueue.showsNote(items: [openingUser(), tool, sent, continued], state: .waiting))
        #expect(!LaneQueue.showsNote(items: [openingUser()], state: .running))
        let followUp = LaneTranscript.Entry(id: "user-3", kind: .user, text: "and the figures", by: "mara-lind")
        let assistant = LaneTranscript.Entry(id: "assistant-1", kind: .assistant, text: "working")
        #expect(LaneQueue.showsNote(items: [openingUser(), assistant, followUp], state: .running))
        #expect(!LaneQueue.showsNote(items: [openingUser(), assistant, followUp], state: .idle))
    }

    private func openingUser() -> LaneTranscript.Entry {
        LaneTranscript.Entry(id: "user-1", kind: .user, text: "hello", by: "mara-lind")
    }

    private func toolUse(_ id: String) -> SessionAPI.ItemToolUse {
        .init(input: .object([:]), itemId: id, toolName: "Write", toolUseId: id)
    }
}
