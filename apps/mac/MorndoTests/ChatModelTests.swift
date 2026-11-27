import Foundation
import Testing
@testable import Morndo

@MainActor struct ChatModelTests {
    @Test func theBriefsChatIsTheGeneralThreadWithTheBriefAsPage() {
        let place = Page.brief.chatPlace
        #expect(place.threadId == "general")
        #expect(place.page.kind == .brief)
        #expect(place.page.id == nil)
    }

    @Test func everyPageHasAThread() {
        #expect(Page.decide.chatPlace.threadId == "general")
        #expect(Page.manager.chatPlace.threadId == "manager")
        #expect(Page.topic("paid").chatPlace.threadId == "topic:paid")
        #expect(Page.lane("webinar").chatPlace.threadId == "lane:webinar")
        #expect(Page.decision("d4").chatPlace.threadId == "decision:d4")
    }

    @Test func sendStaysOffUntilThereIsText() async {
        let chat = ChatModel(hub: MockHub.gtm())
        chat.open(.brief)
        #expect(!chat.canSend)
        chat.draft = "   \n"
        #expect(!chat.canSend)
        chat.draft = "What is stuck?"
        #expect(chat.canSend)
    }

    @Test func sendingPostsToThePagesThreadAndClearsTheDraft() async {
        let hub = MockHub.gtm()
        hub.reply(Path.thread("general"), "thread-general", "thread-general-after")
        hub.replyToCommands("result-send")
        let chat = ChatModel(hub: hub)
        chat.open(.brief)
        await chat.load()
        #expect(chat.messages.count == 1)
        chat.draft = "Summarise the brief for me"
        await chat.send()
        let command = hub.sent.last!
        #expect(command["type"] as? String == "message.send")
        #expect(command["threadId"] as? String == "general")
        #expect(command["text"] as? String == "Summarise the brief for me")
        #expect((command["page"] as? [String: Any])?["kind"] as? String == "brief")
        #expect(chat.draft == "")
        #expect(chat.messages.map(\.id.rawValue) == ["m3", "m9005", "m9006"], "the thread is read again, so the Manager's answer shows")
    }

    @Test func aFailedSendKeepsTheWordsAndSaysWhy() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.unreachable("offline"))
        let chat = ChatModel(hub: hub)
        chat.open(.brief)
        chat.draft = "Hello"
        await chat.send()
        #expect(chat.draft == "Hello")
        #expect(chat.failure == "The hub cannot be reached.")
    }

    @Test func openingAnotherPageSwitchesTheThreadAndEmptiesTheDraftOfTheOldOne() async {
        let chat = ChatModel(hub: MockHub.gtm())
        chat.open(.brief)
        chat.draft = "half a thought"
        chat.open(.decision("d1"))
        #expect(chat.place?.threadId == "decision:d1")
        chat.open(.brief)
        #expect(chat.draft == "half a thought", "each thread keeps its own unsent words")
    }

    @Test func messagesShowOldestFirstWithTheirAuthors() async {
        let hub = MockHub.gtm()
        hub.reply(Path.thread("general"), "thread-general-after")
        let chat = ChatModel(hub: hub)
        chat.open(.brief)
        await chat.load()
        #expect(chat.messages.map(\.author.name) == ["Manager", "Mara Lind", "Manager"])
        #expect(chat.messages[1].text == "Summarise the brief for me")
    }
}
