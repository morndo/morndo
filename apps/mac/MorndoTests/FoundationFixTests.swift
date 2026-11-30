// The full-branch review's findings in the Mac app (round 1): what the existing surface must do. Made-up data only.

import Foundation
import Testing
@testable import Morndo

private func json(_ text: String) -> SessionAPI.JSONValue {
    try! JSONDecoder().decode(SessionAPI.JSONValue.self, from: Data(text.utf8))
}

// MARK: 4. Always allow says every rule it stores

struct AlwaysAllowExplainsEverythingTests {
    private let suggestions: [SessionAPI.JSONValue?] = [
        json(#"{"type":"addDirectories","directories":["/srv/data","/srv/logs"],"destination":"session"}"#),
        json(#"{"type":"removeDirectories","directories":["/srv/old"],"destination":"localSettings"}"#),
        json(#"{"type":"replaceRules","rules":[{"toolName":"Bash","ruleContent":"npm test"}],"behavior":"allow","destination":"projectSettings"}"#),
        json(#"{"type":"removeRules","rules":[{"toolName":"Write","ruleContent":"notes/**"}],"behavior":"deny","destination":"userSettings"}"#),
        json(#"{"type":"futureKind","what":"something new"}"#),
    ]

    @Test func everyKindOfSuggestionIsSaidBeforeTheButtonIsPressed() throws {
        let said = try #require(LaneGrant.explain(suggestions))
        #expect(said.contains("/srv/data") && said.contains("/srv/logs"), "the folders it adds: \(said)")
        #expect(said.contains("/srv/old"), "the folder it removes: \(said)")
        #expect(said.contains("npm test"), "the rules it replaces: \(said)")
        #expect(said.contains("notes/**"), "the rules it removes: \(said)")
        #expect(said.contains("futureKind"), "a kind this version does not know is named, not skipped: \(said)")
        #expect(said.components(separatedBy: "\n").count == suggestions.count, "one line for each suggestion it will store")
    }

    @Test func aSuggestionThatIsNotAnObjectIsStillSaid() throws {
        let said = try #require(LaneGrant.explain([json(#""allow everything""#)]))
        #expect(said.contains("allow everything"))
    }

    @Test func theButtonNamesNoGrantWhenItStoresMoreThanThatName() {
        let mode = json(#"{"type":"setMode","mode":"acceptEdits","destination":"session"}"#)
        let directory = json(#"{"type":"addDirectories","directories":["/srv/data"],"destination":"session"}"#)
        #expect(LaneGrant.short([mode]) == "accept edits")
        #expect(LaneGrant.short([mode, directory]) == nil, "a short label would hide the folder it also adds")
    }
}

// MARK: 6. A topic opened while another topic is read gets read

@MainActor struct TopicReadTests {
    @Test func aTopicOpenedWhileAnotherTopicsReadRunsIsRead() async {
        let hub = MockHub.gtm()
        hub.reply("/topics/paid", "topic-paid")
        hub.reply("/topics/seo", "topic-seo")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .topic("paid"))
        hub.readDelay = .milliseconds(300)
        let first = Task { await model.loadCurrentPage() }
        try? await Task.sleep(for: .milliseconds(100))
        model.navigate(to: .topic("seo"))
        await model.loadCurrentPage()
        await first.value
        #expect(hub.reads.contains("/topics/seo"), "the topic that is open is read")
        #expect(model.topic?.view?.id.rawValue == "seo")
    }
}

// MARK: 8. Words typed while a message sends stay

@MainActor struct ChatDraftWhileSendingTests {
    private func sending(_ first: String, then typed: String) async -> ChatModel {
        let hub = MockHub.gtm()
        hub.replyToCommands("result-send")
        hub.actDelay = .milliseconds(300)
        let chat = ChatModel(hub: hub)
        chat.open(.brief)
        chat.draft = first
        let send = Task { await chat.send() }
        try? await Task.sleep(for: .milliseconds(100))
        chat.draft = typed
        await send.value
        return chat
    }

    @Test func wordsAddedAfterTheSendBeganStayInTheField() async {
        let chat = await sending("Summarise the brief", then: "Summarise the brief and the drafts")
        #expect(chat.draft.trimmingCharacters(in: .whitespacesAndNewlines) == "and the drafts", "only what went out left the field (got \(chat.draft.debugDescription))")
    }

    @Test func wordsTypedInsteadOfWhatWentOutStayToo() async {
        let chat = await sending("Summarise the brief", then: "Something else entirely")
        #expect(chat.draft == "Something else entirely")
    }

    @Test func aSendWithNoNewWordsEmptiesTheField() async {
        let chat = await sending("Summarise the brief", then: "Summarise the brief")
        #expect(chat.draft == "")
    }
}
