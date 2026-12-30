import Foundation
import Testing
@testable import Morndo

struct ManagerChatPresentationTests {
    @Test func onlyTheNewestOwnMessageShowsAnArrivalButOtherStatesStay() {
        let newest = Cockpit.MessageId("spruce")
        let older = Cockpit.MessageId("orchard")
        #expect(ChatMessageCopy.showsDelivery("arrived", for: newest, newestOwn: newest))
        #expect(ChatMessageCopy.showsDelivery("arrived", for: older, newestOwn: newest) == false)
        for state in ["waiting", "failed", "uncertain"] {
            #expect(ChatMessageCopy.showsDelivery(state, for: older, newestOwn: newest))
        }
    }

    @Test func fileCaptionOmitsOnlyTheNameAlreadyInThePill() {
        #expect(ChatMessageCopy.words("orchard.pdf — Gate plans", fileName: "orchard.pdf") == "Gate plans")
        #expect(ChatMessageCopy.words("orchard.pdf", fileName: "orchard.pdf") == nil)
        #expect(ChatMessageCopy.words("orchard.pdf — ", fileName: "orchard.pdf") == nil)
        #expect(ChatMessageCopy.words("Use orchard.pdf.", fileName: "orchard.pdf") == "Use orchard.pdf.")
        #expect(ChatMessageCopy.words("orchard.pdf", fileName: nil) == "orchard.pdf")
    }

    @Test func toolRunsAndSameMinuteNotesShareQuietHeadings() {
        func note(_ text: String, kind: String = "activity", sender: String = "Manager", minute: String = "15") -> Cockpit.ManagerChatNote {
            .init(kind: kind, at: Cockpit.Timestamp("2026-01-01T07:\(minute):00+00:00"), sender: sender, text: text)
        }

        let sections = ChatMessageCopy.noteSections([
            note("Bash"), note("Bash"), note("Read", minute: "16"),
            note("The checklist is ready.", kind: "lane-event", minute: "16"),
            note("The gate is ready.", kind: "peer", sender: "Orchard"),
            note("The latch is ready.", kind: "peer", sender: "Orchard"),
        ])
        #expect(sections.map(\.heading) == ["Manager · 07:15", "Manager · 07:16", "Orchard · 07:15"])
        #expect(sections.map(\.lines) == [["Used Bash 2 times, Read"], ["The checklist is ready."], ["The gate is ready.", "The latch is ready."]])
    }
}
