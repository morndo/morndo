// A message sent from a lane's composer shows in the thread at once, marked as waiting, until the conversation has it;
// then it sits where the conversation puts it, once. A send that failed stays in the composer and shows nothing in the
// thread. Made-up names and text only.

import Foundation
import MorndoCore
import Testing
@testable import Morndo

private actor WaitSendAcceptingRelay: LaneRelay {
    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data { Data("{}".utf8) }
    nonisolated func close() {}
}

private actor WaitSendRefusingRelay: LaneRelay {
    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        if method == "session.send" { throw SessionRelayError.Rpc(code: -32602, message: "No.") }
        return Data("{}".utf8)
    }
    nonisolated func close() {}
}

@MainActor
struct WaitingMessageTests {
    private func attachedLane(relay: any LaneRelay) async throws -> LaneModel {
        let hub = MockHub(["/lanes/lane-orchard-call": "lane-session"])
        hub.laneRelay = relay
        let lane = LaneModel(hub: hub, id: "lane-orchard-call")
        await lane.load()
        let receive = try #require(hub.laneReceiver)
        receive(.state(.connected))
        let snapshot = try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: Data("""
        {"items":[],"pendingActions":[],"session":{"createdAt":"2026-01-01T00:00:00.000Z","cwd":"/example/orchard","engine":"claude","lastSeq":1,"pendingActions":0,"sessionId":"session-orchard","state":"idle","title":"Orchard notes"}}
        """.utf8))
        receive(.snapshot("session-orchard", snapshot))
        return lane
    }

    private func userItem(_ id: String, _ text: String) throws -> SessionAPI.Event {
        let item = try JSONDecoder().decode(SessionAPI.Item.self, from: Data(
            #"{"kind":"user","itemId":"\#(id)","at":"2026-01-01T00:00:01.000Z","text":"\#(text)","by":"client-a"}"#.utf8))
        return .itemCompleted(.init(item: item))
    }

    private func words(_ lane: LaneModel) -> (said: [String], waiting: [String]) {
        var said: [String] = [], waiting: [String] = []
        for group in lane.conversation(me: nil, people: PersonNames()).groups {
            for block in group.blocks {
                switch block {
                case .said(let entry): said.append(entry.text)
                case .waiting(let entry, _): waiting.append(entry.text)
                default: break
                }
            }
        }
        return (said, waiting)
    }

    @Test func aMessageSentToTheManagerShowsAsWaitingAtOnce() async throws {
        let lane = try await attachedLane(relay: WaitSendAcceptingRelay())
        defer { lane.close() }
        lane.noteSent("Park the webinar lane", waiting: "Waiting for the Manager", by: nil)
        let shown = words(lane)
        #expect(shown.waiting == ["Park the webinar lane"], "the thread shows it before the conversation has it")
        #expect(shown.said.isEmpty)
        let block = try #require(lane.conversation(me: nil, people: PersonNames()).groups.flatMap(\.blocks).first)
        if case .waiting(_, let note) = block { #expect(note == "Waiting for the Manager") } else { Issue.record("not a waiting block: \(block)") }
    }

    @Test func onceTheConversationHasItItShowsOnceNotTwice() async throws {
        let lane = try await attachedLane(relay: WaitSendAcceptingRelay())
        defer { lane.close() }
        lane.noteSent("Park the webinar lane", waiting: "Waiting for the Manager", by: nil)
        lane.apply(try userItem("u1", "Park the webinar lane"), sessionId: "session-orchard")
        let shown = words(lane)
        #expect(shown.said == ["Park the webinar lane"], "the conversation's own line stands")
        #expect(shown.waiting.isEmpty, "and the waiting one is gone: never twice")
        // The same event again changes nothing.
        lane.apply(try userItem("u1", "Park the webinar lane"), sessionId: "session-orchard")
        #expect(words(lane).said == ["Park the webinar lane"])
        #expect(words(lane).waiting.isEmpty)
    }

    @Test func theSameWordsSentTwiceWaitTwiceAndArriveOneByOne() async throws {
        let lane = try await attachedLane(relay: WaitSendAcceptingRelay())
        defer { lane.close() }
        lane.noteSent("Go on", waiting: "Waiting for the Manager", by: nil)
        lane.noteSent("Go on", waiting: "Waiting for the Manager", by: nil)
        #expect(words(lane).waiting == ["Go on", "Go on"])
        lane.apply(try userItem("u1", "Go on"), sessionId: "session-orchard")
        #expect(words(lane).said == ["Go on"])
        #expect(words(lane).waiting == ["Go on"], "one has arrived, one still waits")
        lane.apply(try userItem("u2", "Go on"), sessionId: "session-orchard")
        #expect(words(lane).said == ["Go on", "Go on"])
        #expect(words(lane).waiting.isEmpty)
    }

    @Test func wordsTheConversationHadAlreadyDoNotAnswerForANewMessage() async throws {
        let lane = try await attachedLane(relay: WaitSendAcceptingRelay())
        defer { lane.close() }
        lane.apply(try userItem("u0", "Go on"), sessionId: "session-orchard")
        lane.noteSent("Go on", waiting: "Waiting for the Manager", by: nil)
        #expect(words(lane).waiting == ["Go on"], "an earlier message with the same words is not this one")
    }

    @Test func aMessageSentFromTheComposerShowsAtOnceAndOnceWhenTheSessionHasIt() async throws {
        let lane = try await attachedLane(relay: WaitSendAcceptingRelay())
        defer { lane.close() }
        lane.draft.text = "Save the orchard note"
        await lane.send()
        #expect(lane.draft.text.isEmpty)
        #expect(words(lane).waiting == ["Save the orchard note"], "shown the moment the send went through")
        lane.apply(try userItem("u1", "Save the orchard note"), sessionId: "session-orchard")
        #expect(words(lane).said == ["Save the orchard note"])
        #expect(words(lane).waiting.isEmpty)
    }

    @Test func aSendThatFailedShowsNothingAndStaysInTheComposer() async throws {
        let lane = try await attachedLane(relay: WaitSendRefusingRelay())
        defer { lane.close() }
        lane.draft.text = "Save the orchard note"
        await lane.send()
        #expect(lane.draft.text == "Save the orchard note")
        #expect(words(lane).waiting.isEmpty)
        #expect(words(lane).said.isEmpty)
    }
}
