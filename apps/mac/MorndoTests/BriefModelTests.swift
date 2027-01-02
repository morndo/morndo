import Foundation
import Testing
@testable import Morndo

@MainActor struct BriefModelTests {
    @Test func theHeadlineCountsWhatWaits() async {
        let hub = MockHub.gtm()
        let model = BriefModel(hub: hub)
        await model.load()
        #expect(model.headline == "4 open \u{B7} about 10 minutes")
        #expect(model.lede == "Four decisions need you and one thing is stuck. Everything else moved on its own while you slept.")
    }

    @Test func oneMinuteIsSingular() async {
        let model = BriefModel(hub: MockHub.gtm())
        await model.load()
        #expect(BriefModel.headline(open: 1, minutes: 1) == "1 open \u{B7} about 1 minute")
        #expect(BriefModel.headline(open: 0, minutes: 0) == "All decided. Nothing waits for you.")
        _ = model
    }

    @Test func approvingSendsTheCommandAndShowsTheHubsNewState() async {
        let hub = MockHub.gtm()
        hub.reply(Path.brief, "brief", "brief-d2-approved")
        let model = BriefModel(hub: hub)
        await model.load()
        await model.approve("d2")
        #expect(hub.sent.last as NSDictionary? == ["type": "decision.approve", "decisionId": "d2"] as NSDictionary)
        #expect(model.openCount == 3)
        #expect(model.headline.hasPrefix("3 open"))
        let d2 = model.view!.decisions.first { $0.id == "d2" }!
        #expect(model.isSettled(d2))
        #expect(model.doneNote(d2) == "Approved. The first 60 emails go out at 10:00.")
    }

    @Test func quickLabelsAndTaskActionsMatchMain() async throws {
        let hub = MockHub.gtm()
        let rows: [(String, Bool, String, String, String?)] = [
            ("plain", false, "Keep blue", "Keep blue", nil),
            ("ruled", true, "Approve", "Keep blue", nil),
            ("blocked", false, "", "", nil),
            ("ruled-blocked", true, "Approve", "", nil),
            ("words", false, "", "", nil),
            ("ruled-words", true, "Approve", "", nil),
            ("task", false, "Called", "Called", "Called"),
            ("ruled-task", true, "Approve", "Called", "Called"),
            ("task-options", false, "Keep blue", "Keep blue", nil),
            ("letter", true, "", "", nil),
        ]
        hub.reply(Path.brief, fixture: "brief") { brief in
            let template = (brief["decisions"] as! [[String: Any]])[0]
            brief["decisions"] = rows.map { id, ruled, label, _, completion in
                var row = template
                row["id"] = id
                row["approveLabel"] = label
                row["rule"] = ruled ? "overWeeklyCap" : NSNull()
                row["need"] = completion != nil || id == "task-options" ? "task" : "decision"
                row["doneLabel"] = completion
                return row
            }
        }
        hub.reply(Path.decisions, fixture: "decisions") { queue in
            let template = (queue["items"] as! [[String: Any]])[0]
            queue["items"] = rows.map { id, _, _, label, completion in
                var row = template
                row["id"] = id
                row["approveLabel"] = label
                row["need"] = completion != nil || id == "task-options" ? "task" : "decision"
                row["doneLabel"] = completion
                if id == "letter" { row["letterDelivery"] = ["state": "open", "reason": NSNull(), "accepted_at": NSNull()] }
                return row
            }
        }
        let brief = BriefModel(hub: hub)
        let queue = QueueModel(hub: hub)
        await brief.load()
        await queue.load()
        for (id, _, briefLabel, queueLabel, _) in rows {
            let key = Cockpit.DecisionId(id)
            #expect(brief.approveLabel(for: key) == briefLabel, "Brief: \(id)")
            #expect(queue.approveLabel(for: key) == queueLabel, "Decide: \(id)")
        }
        await brief.approve("ruled-task")
        await brief.approve("task")
        await brief.approve("letter")
        #expect(hub.sent.map { $0["type"] as? String } == ["decision.approve", "decision.change"])
        #expect(hub.sent.last?["text"] as? String == "Called")
    }

    @Test func undoSendsDecisionUndo() async {
        let hub = MockHub.gtm()
        hub.reply(Path.brief, "brief-d2-approved", "brief")
        let model = BriefModel(hub: hub)
        await model.load()
        await model.undo("d2")
        #expect(hub.sent.last?["type"] as? String == "decision.undo")
        #expect(model.openCount == 4)
    }

    @Test func aRefusedCommandSaysSoAndChangesNothing() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 403, problem: nil))
        let model = BriefModel(hub: hub)
        await model.load()
        await model.approve("d2")
        #expect(model.openCount == 4)
        #expect(model.failure == "You are not allowed to do that.")
    }

    @Test func overnightUndoThenRedo() async {
        let hub = MockHub.gtm()
        hub.reply(Path.brief, "brief", "brief-o2-undone", "brief")
        hub.replyToCommands("result-undo-o2", "result-redo-o2")
        let model = BriefModel(hub: hub)
        await model.load()
        let first = model.view!.overnight.first { $0.id == "o2" }!
        #expect(model.canUndo(first) && !model.canRedo(first))
        await model.undoOvernight("o2")
        #expect(hub.sent.last as NSDictionary? == ["type": "agentAction.undo", "actionId": "o2"] as NSDictionary)
        let undone = model.view!.overnight.first { $0.id == "o2" }!
        #expect(undone.undone && model.canRedo(undone) && !model.canUndo(undone))
        await model.redoOvernight("o2")
        #expect(hub.sent.last?["type"] as? String == "agentAction.redo")
        #expect(model.view!.overnight.first { $0.id == "o2" }!.undone == false)
    }

    @Test func anUndoTheHubRefusesIsShownInWordsAndChangesNothing() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let model = BriefModel(hub: hub)
        await model.load()
        await model.undoOvernight("o1")
        #expect(model.failure == "That can no longer be changed. Reload to see where it stands.")
        #expect(model.view!.overnight.first { $0.id == "o1" }!.undone == false)
    }

    @Test func aWindowThatHasPassedOffersNoUndoEvenIfTheHubStillSaysUndoable() async {
        let model = BriefModel(hub: MockHub.gtm())
        await model.load()
        // o1 is undoable by the hub's flag but its window closed at 07:00; the brief was written at 07:15.
        let expired = model.view!.overnight.first { $0.id == "o1" }!
        #expect(expired.undoable)
        #expect(!model.canUndo(expired))
    }

    @Test func undoIsJudgedByTheHubsClockNotTheDevices() async {
        let hub = MockHub.gtm()
        let model = BriefModel(hub: hub)
        await model.load()
        let row = model.view!.overnight.first { $0.id == "o2" }!  // window open until 2026-11-16 23:30 (+01:00)
        // The hub's clock reads 16 November 23:00 local: still open.
        let evening = Cockpit.Timestamp("2026-11-16T23:00:00+01:00").date!
        hub.clockOffset = evening.timeIntervalSinceNow
        #expect(model.canUndo(row))
        // Past the window by the hub's clock.
        let night = Cockpit.Timestamp("2026-11-16T23:45:00+01:00").date!
        hub.clockOffset = night.timeIntervalSinceNow
        #expect(!model.canUndo(row))
    }

    @Test func aRowSentOutsideOffersNoUndo() async {
        let model = BriefModel(hub: MockHub.gtm())
        await model.load()
        let outside = model.view!.overnight.first { $0.id == "o3" }!
        #expect(!model.canUndo(outside))
        let inside = model.view!.overnight.first { $0.id == "o2" }!
        #expect(model.canUndo(inside))
    }

    @Test func aTeammatesBriefHasTheirOwnLedeAndNoDecisions() async {
        let hub = MockHub()
        hub.reply(Path.brief, "brief-lea")
        let model = BriefModel(hub: hub)
        await model.load()
        #expect(model.lede == "No decisions need you. Your brief covers the work shared with you.")
        #expect(model.view!.decisions.isEmpty)
        #expect(model.headline == "All decided. Nothing waits for you.")
    }

    @Test func spendIsOmittedWhenTheHubSendsNone() async {
        let hub = MockHub()
        hub.reply(Path.brief, "brief-lea")
        let model = BriefModel(hub: hub)
        await model.load()
        #expect(model.spendLine == nil)
        let owner = BriefModel(hub: MockHub.gtm())
        await owner.load()
        #expect(owner.spendLine == "\u{20AC}21 overnight \u{B7} \u{20AC}117 of \u{20AC}220 this week")
    }
}
