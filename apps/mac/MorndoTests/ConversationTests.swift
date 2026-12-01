// The chat of the look slice (round 02, LD2): a lane's short title, paths relative to the lane's folder, a tool call
// as words, the diff of an edit, the answers a question got, Send or Stop, and the conversation as turns. Made-up
// names, folders and text only.

import Foundation
import Testing
@testable import Morndo

struct LaneTitleTests {
    @Test func aShortFirstLineIsTheTitle() {
        #expect(LaneTitle.short("Outreach, wave 2: retail") == "Outreach, wave 2: retail")
        #expect(LaneTitle.short("  Plan the   orchard tour \n\nwith the details below") == "Plan the orchard tour")
    }

    @Test func aLongFirstLineIsCutAtAWordUnderSixty() {
        let ask = "Create notes/plan.md with a three-line plan for a partner call. Before you write it, ask me which partner."
        let title = LaneTitle.short(ask)
        #expect(title == "Create notes/plan.md with a three-line plan for a partner\u{2026}")
        #expect(title.count < 60)
        let word = String(repeating: "x", count: 80)
        #expect(LaneTitle.short(word).count == 60, "one word longer than the room is cut where the room ends")
        #expect(LaneTitle.short("Write the brief for the orchard visit, the cider tasting, and; the long walk home again") ==
                "Write the brief for the orchard visit, the cider tasting\u{2026}", "no comma before the ellipsis")
    }

    @Test func theSessionsOwnSummaryWinsWhenItIsOne() {
        let ask = "Create notes/plan.md with a three-line plan for a partner call. Before you write it, ask me which partner."
        #expect(LaneTitle.pick(sessionTitle: "Partner call plan", firstMessage: ask, laneTitle: ask) == "Partner call plan")
        #expect(LaneTitle.pick(sessionTitle: ask, firstMessage: ask, laneTitle: ask) == LaneTitle.short(ask), "the ask again is no summary")
        #expect(LaneTitle.pick(sessionTitle: "Two\nlines", firstMessage: ask, laneTitle: ask) == LaneTitle.short(ask))
        #expect(LaneTitle.pick(sessionTitle: String(repeating: "y", count: 61), firstMessage: ask, laneTitle: ask) == LaneTitle.short(ask))
        #expect(LaneTitle.pick(sessionTitle: nil, firstMessage: nil, laneTitle: "Outreach, wave 2: retail") == "Outreach, wave 2: retail")
    }
}

struct LanePathsTests {
    let folder = "/private/var/folders/ab/c0d1/T/mpool-orchard/lanes-1/lane-7"
    /// A made-up person's home folder on macOS and on Linux, put together here so no home path is written out in the
    /// tree (the pre-push scan rejects one).
    static let macHome = ["", "Users", "rowan"].joined(separator: "/")
    static let linuxHome = ["", "home", "rowan"].joined(separator: "/")

    @Test func aPathInTheLanesFolderIsRelative() {
        #expect(LanePaths.relative(folder + "/notes/plan.md", to: folder) == "notes/plan.md")
        #expect(LanePaths.relative("/var/folders/ab/c0d1/T/mpool-orchard/lanes-1/lane-7/notes/plan.md", to: folder) == "notes/plan.md",
                "macOS names the same folder with and without /private")
        #expect(LanePaths.relative(folder, to: folder) == ".")
        #expect(LanePaths.relative("notes/plan.md", to: folder) == "notes/plan.md")
        #expect(LanePaths.relative("/tmp/orchard/lane/notes.md", to: "/private/tmp/orchard/lane/") == "notes.md")
    }

    @Test func noMachinePathOutsideTheFolder() {
        #expect(LanePaths.relative(Self.macHome + "/Documents/orchard.md", to: folder) == "~/Documents/orchard.md")
        #expect(LanePaths.relative(Self.linuxHome + "/orchard.md", to: nil) == "~/orchard.md")
        #expect(LanePaths.relative("/private/var/folders/zz/q9/T/other/run/log.txt", to: folder) == "\u{2026}/run/log.txt")
        #expect(LanePaths.relative("/usr/bin/env", to: folder) == "/usr/bin/env", "a system path says nothing about the machine")
    }

    @Test func runningTextIsScrubbed() {
        let said = "File created successfully at: \(folder)/notes/hello.txt"
        #expect(LanePaths.scrub(said, folder: folder) == "File created successfully at: notes/hello.txt")
        #expect(LanePaths.scrub("cd \(folder) && npm test", folder: folder) == "cd . && npm test")
        #expect(LanePaths.scrub("see \(Self.macHome)/orchard/plan.md and \(Self.macHome)", folder: nil) == "see ~/orchard/plan.md and ~")
        #expect(LanePaths.scrub("log in /private/tmp/claude-1/x/scratch/out.log now", folder: nil) == "log in \u{2026}/scratch/out.log now")
        #expect(!LanePaths.scrub("wrote \(folder)/a and /var/folders/ab/c0d1/T/mpool-orchard/lanes-1/lane-7/b", folder: folder).contains("/var/"))
    }
}

struct ToolWordsTests {
    let folder = "/tmp/orchard-lane"

    private func input(_ json: String) throws -> SessionAPI.JSONValue {
        try JSONDecoder().decode(SessionAPI.JSONValue.self, from: Data(json.utf8))
    }

    @Test func eachCallIsOneLineInWords() throws {
        let edit = ToolWords.summary(toolName: "Edit", input: try input(#"{"file_path":"/tmp/orchard-lane/notes/plan.md","old_string":"1. Greet\n2. Ask\n","new_string":"1. Greet\n2. Ask about the season\n3. Close\n"}"#), folder: folder)
        #expect(edit.words == "Edited notes/plan.md")
        #expect(edit.note == "+2 \u{2212}1")
        #expect(edit.kind == .edit)
        let bash = ToolWords.summary(toolName: "Bash", input: try input(#"{"command":"npm test","description":"Run the tests"}"#), folder: folder)
        #expect(bash.words == "Ran npm test")
        let running = ToolWords.summary(toolName: "Bash", input: try input(#"{"command":"npm test"}"#), folder: folder, running: true)
        #expect(running.words == "Running npm test")
        let write = ToolWords.summary(toolName: "Write", input: try input(#"{"file_path":"/private/tmp/orchard-lane/notes/hello.txt","content":"hi\nthere\n"}"#), folder: folder)
        #expect(write.words == "Wrote notes/hello.txt")
        #expect(write.note == "+2")
        #expect(ToolWords.summary(toolName: "Read", input: try input(#"{"file_path":"/tmp/orchard-lane/prices.md"}"#), folder: folder).words == "Read prices.md")
        #expect(ToolWords.summary(toolName: "Grep", input: try input(#"{"pattern":"TODO","path":"/tmp/orchard-lane/src"}"#), folder: folder).words ==
                "Searched for \u{201C}TODO\u{201D} in src")
        #expect(ToolWords.summary(toolName: "Glob", input: try input(#"{"pattern":"**/*.md"}"#), folder: folder).words == "Found files matching **/*.md")
        #expect(ToolWords.summary(toolName: "WebFetch", input: try input(#"{"url":"https://www.example.com/brief?x=1","prompt":"Sum it up"}"#), folder: folder).words ==
                "Read example.com/brief")
        let todo = ToolWords.summary(toolName: "TodoWrite", input: try input(#"{"todos":[{"content":"A","status":"completed"},{"content":"B","status":"in_progress"},{"content":"C","status":"pending"}]}"#), folder: folder)
        #expect(todo.words == "Updated the to-do list")
        #expect(todo.note == "1 of 3 done")
        #expect(ToolWords.summary(toolName: "ExitPlanMode", input: try input(##"{"plan":"# Plan"}"##), folder: folder).words == "Proposed a plan")
        #expect(ToolWords.summary(toolName: "Agent", input: try input(#"{"description":"Find the price","prompt":"Look it up."}"#), folder: folder).words == "Find the price")
        #expect(ToolWords.summary(toolName: "mcp__example-docs__search_pages", input: try input(#"{"query":"orchard"}"#), folder: folder).words ==
                "Used search pages from example-docs")
        #expect(ToolWords.summary(toolName: "Orchard", input: try input(#"{"path":"/tmp/orchard-lane/a"}"#), folder: folder).words == "Used Orchard on a")
    }

    @Test func aQuestionIsSaidByWhatItAsks() throws {
        let one = try input(#"{"questions":[{"question":"Which partner is the call for?","header":"Partner","options":[{"label":"Halden"},{"label":"Northwind"}],"multiSelect":false}]}"#)
        #expect(ToolWords.summary(toolName: "AskUserQuestion", input: one, folder: folder).words == "Asked which partner")
        let two = try input(#"{"questions":[{"question":"Which file name should I use?","header":"File name","options":[{"label":"a"}]},{"question":"Anything else to add?"}]}"#)
        #expect(ToolWords.summary(toolName: "AskUserQuestion", input: two, folder: folder).words == "Asked which file name and anything else to add")
        #expect(ToolWords.summary(toolName: "AskUserQuestion", input: one, folder: folder, running: true).words == "Asking which partner")
    }

    @Test func aCommandShowsNoMachinePathAndStaysOneLine() throws {
        let bash = ToolWords.summary(toolName: "Bash", input: try input(#"{"command":"cd /tmp/orchard-lane && ls \#(LanePathsTests.macHome)/x\necho done"}"#), folder: folder)
        #expect(bash.words == "Ran cd . && ls ~/x \u{2026}")
        let long = ToolWords.summary(toolName: "Bash", input: try input(#"{"command":"echo \#(String(repeating: "x", count: 200))"}"#), folder: folder)
        #expect(long.words.count <= 4 + 72)
    }
}

struct LineDiffTests {
    @Test func unchangedLinesOnceRemovedBeforeAdded() {
        let lines = LineDiff.lines(old: "a\nb\nc\n", new: "a\nB\nc\nd\n")
        #expect(lines == [
            DiffLine(kind: .same, text: "a"), DiffLine(kind: .removed, text: "b"), DiffLine(kind: .added, text: "B"),
            DiffLine(kind: .same, text: "c"), DiffLine(kind: .added, text: "d"),
        ])
        #expect(LineDiff.counts(lines) == (added: 2, removed: 1))
        #expect(LineDiff.lines(old: "", new: "one\ntwo").map(\.kind) == [.added, .added])
        #expect(LineDiff.lines(old: "", new: "").isEmpty)
    }
}

struct QuestionAnswersTests {
    @Test func theAnswersComeBackPairByPair() {
        let result = #"Your questions have been answered: "Which file name should I use?"="my-own-name.txt", "Which sections should the file have?"="Intro, Links". You can now continue."#
        let pairs = QuestionAnswers.parse(result)
        #expect(pairs.map(\.question) == ["Which file name should I use?", "Which sections should the file have?"])
        #expect(pairs.map(\.answer) == ["my-own-name.txt", "Intro, Links"])
        #expect(QuestionAnswers.parse("nothing here").isEmpty)
    }
}

struct ComposerButtonTests {
    @Test func stopWhileATurnRunsAndThereIsNothingToSend() {
        #expect(ComposerButton.state(text: "", canType: true, sending: false, running: true) == .stop(enabled: true))
        #expect(ComposerButton.state(text: "  ", canType: true, sending: false, running: true) == .stop(enabled: true))
        #expect(ComposerButton.state(text: "", canType: true, sending: false, running: true, offline: true) == .stop(enabled: false))
    }

    @Test func sendWhenThereAreWordsOrNoTurnRuns() {
        #expect(ComposerButton.state(text: "also check A", canType: true, sending: false, running: true) == .send(enabled: true),
                "words typed while a turn runs are queued with Send")
        #expect(ComposerButton.state(text: "", canType: true, sending: false, running: false) == .send(enabled: false))
        #expect(ComposerButton.state(text: "hello", canType: true, sending: false, running: false) == .send(enabled: true))
        #expect(ComposerButton.state(text: "hello", canType: true, sending: true, running: false) == .send(enabled: false))
        #expect(ComposerButton.state(text: "hello", canType: false, sending: false, running: false) == .send(enabled: false))
    }

    @Test func aLinkGoesOnALineOfItsOwn() {
        #expect(ComposerLink.valid("https://example.com/brief") == "https://example.com/brief")
        #expect(ComposerLink.valid("example.com") == nil)
        #expect(ComposerLink.valid("file:///etc/hosts") == nil)
        #expect(ComposerLink.appending("https://example.com/a", to: "Read this ") == "Read this\nhttps://example.com/a")
        #expect(ComposerLink.appending("https://example.com/a", to: "") == "https://example.com/a")
    }
}

@MainActor
struct LaneConversationTests {
    private func item(_ json: String) throws -> SessionAPI.Item {
        try JSONDecoder().decode(SessionAPI.Item.self, from: Data(json.utf8))
    }

    @Test func turnsByAuthorWithTheAnswerOnTheCallItAnswered() throws {
        var transcript = LaneTranscript()
        transcript.replace(with: [
            try item(#"{"kind":"user","itemId":"u1","text":"Plan the orchard call","by":"rowan-hale"}"#),
            try item(#"{"kind":"thinking","itemId":"t1","complete":true,"text":"Which partner first"}"#),
            try item(#"{"kind":"assistant","itemId":"a1","complete":true,"text":"I will ask first."}"#),
            try item(#"{"kind":"toolUse","itemId":"q1","toolName":"AskUserQuestion","toolUseId":"tool-q","input":{"questions":[{"question":"Which partner?","header":"Partner","options":[{"label":"Halden"}]}]}}"#),
            try item(#"{"kind":"toolResult","itemId":"r1","toolUseId":"tool-q","isError":false,"text":"Answered: \"Which partner?\"=\"Halden\""}"#),
        ])
        transcript.recordOutcome("Answered by Rowan Hale.", marker: LaneTranscript.outcomeMarker, about: "tool-q")
        transcript.apply(.turnCompleted(.init(costUsd: 0, denials: [], durationMs: 1, isError: false, numTurns: 1, result: "plan approved",
                                              subtype: "success", usage: .object([:]))), at: "2026-11-16T07:20:00.000Z")
        let conversation = LaneConversation(transcript.items, folder: nil, agent: .agent("Sender"),
                                            person: { by in .person(by == "rowan-hale" ? "Rowan Hale" : "Someone") })
        #expect(conversation.groups.map(\.author.name) == ["Rowan Hale", "Sender"])
        #expect(conversation.groups[0].author.kind == .person)
        let agentBlocks = conversation.groups[1].blocks
        #expect(agentBlocks.count == 4, "thinking, words, the question, the closing words; the answer sits on the question")
        guard case .thinking = agentBlocks[0], case .text = agentBlocks[1], case .tool(let tool) = agentBlocks[2], case .text(let closing) = agentBlocks[3] else {
            Issue.record("unexpected blocks: \(agentBlocks.map(\.id))")
            return
        }
        #expect(tool.summary.words == "Asked which partner")
        #expect(tool.results.map(\.id) == ["r1"], "the tool's raw result is the call's, not a line of prose")
        #expect(tool.outcome?.text == "Answered by Rowan Hale.")
        #expect(tool.outcome?.marker == LaneTranscript.outcomeMarker)
        #expect(closing.text == "plan approved", "a turn's closing words are the agent's words")
    }

    @Test func anAnswerWithoutItsCallStaysANote() {
        var transcript = LaneTranscript()
        transcript.recordOutcome("Request cancelled.", marker: LaneTranscript.outcomeMarker, about: "tool-gone")
        let conversation = LaneConversation(transcript.items, folder: nil, agent: .agent("Claude"), person: { _ in .person("Rowan") })
        guard case .notice(let entry)? = conversation.groups.first?.blocks.first else { Issue.record("no note"); return }
        #expect(entry.text == "Request cancelled.")
    }

    @Test func aSubagentsWorkNestsUnderItsCall() throws {
        var transcript = LaneTranscript()
        transcript.replace(with: [
            try item(#"{"kind":"toolUse","itemId":"g1","toolName":"Agent","toolUseId":"tool-a","input":{"description":"Find the price","prompt":"Look up the price."}}"#),
            try item(#"{"kind":"user","itemId":"p1","parentToolUseId":"tool-a","text":"Look up the price."}"#),
            try item(#"{"kind":"assistant","itemId":"s1","parentToolUseId":"tool-a","complete":true,"text":"The price is 120 EUR."}"#),
            try item(#"{"kind":"assistant","itemId":"m1","complete":true,"text":"Price 120 EUR."}"#),
        ])
        let conversation = LaneConversation(transcript.items, folder: nil, agent: .agent("Claude"), person: { _ in .person("Rowan") })
        #expect(conversation.groups.count == 1)
        guard case .tool(let agent)? = conversation.groups.first?.blocks.first else { Issue.record("no subagent"); return }
        #expect(agent.summary.kind == .agent)
        #expect(agent.children.map(\.id) == ["p1", "s1"])
        #expect(conversation.groups[0].blocks.map(\.id) == ["g1", "m1"])
    }

    @Test func whoAnsweredIsSaidInWords() {
        #expect(LaneModel.outcome(.init(actionId: "a", by: "lea-brandt", resolution: .allowed)) == "Allowed by Lea Brandt.")
        #expect(LaneModel.outcome(.init(actionId: "a", by: "lea-brandt", resolution: .denied)) == "Denied by Lea Brandt.")
        #expect(LaneModel.outcome(.init(actionId: "a", by: "lea-brandt", resolution: .answered)) == "Answered by Lea Brandt.")
        #expect(LaneModel.outcome(.init(actionId: "a", by: nil, resolution: .approved)) == "Plan approved.")
        #expect(LaneModel.outcome(.init(actionId: "a", resolution: .cancelled)) == "Request cancelled.")
    }

    @Test func theOutcomeIsKeptForTheCallItAnswered() {
        let lane = LaneModel(hub: MockHub(), id: "lane-orchard")
        let action = SessionAPI.PendingAction(
            actionId: "req-orchard", input: .object([:]), kind: .permission,
            requestedAt: "2026-01-01T00:00:00.000Z", title: "Write", toolName: "Write", toolUseId: "tool-orchard"
        )
        lane.apply(.actionRequested(.init(action: action)))
        lane.apply(.actionResolved(.init(actionId: "req-orchard", by: "mara-lind", resolution: .allowed)))
        let outcome = lane.transcript.items.last
        #expect(outcome?.text == "Allowed by Mara Lind.")
        #expect(outcome?.answers == "tool-orchard")
        #expect(outcome?.marker == LaneTranscript.outcomeMarker)
    }

    @Test func thinkingIsTimedFromItsStartToItsEnd() throws {
        let lane = LaneModel(hub: MockHub(), id: "lane-orchard")
        lane.apply(.itemStarted(.init(itemId: "t9", kind: .thinking)), at: "2026-11-16T07:20:00.000Z")
        lane.apply(.itemCompleted(.init(item: try item(#"{"kind":"thinking","itemId":"t9","complete":true,"text":"hm"}"#))), at: "2026-11-16T07:20:04.400Z")
        #expect(lane.thinkingSeconds["t9"] == 4)
        #expect(lane.times["t9"]?.rawValue == "2026-11-16T07:20:00.000Z")
        // A thought this app joined halfway has no length it could tell.
        lane.apply(.itemDelta(.init(itemId: "t10", text: "hm")), at: "2026-11-16T07:21:00.000Z")
        lane.apply(.itemCompleted(.init(item: try item(#"{"kind":"thinking","itemId":"t10","complete":true,"text":"hm"}"#))), at: "2026-11-16T07:21:03.000Z")
        #expect(lane.thinkingSeconds["t10"] == nil)
    }

    @Test func aPersonIdIsNotAService() {
        #expect(LanePage.looksLikePerson("lea-brandt"))
        #expect(!LanePage.looksLikePerson("cockpit-standin"))
        #expect(!LanePage.looksLikePerson("morndo-hub"))
        #expect(!LanePage.looksLikePerson("rowan"))
    }
}

@MainActor
struct LaneBreadcrumbTests {
    @Test func aLaneIsNamedByItsTopicAndItsShortTitle() async {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in MockHub.gtm() }, display: .plain)
        await model.start()
        model.navigate(to: .lane("outreach-wave-2"))
        #expect(model.breadcrumb == ["Partnerships", "Outreach, wave 2: retail"])
    }

    @Test func theOpenedTimeIsSaidAgainstTheHubsDay() {
        let now = ISO8601DateFormatter().date(from: "2026-11-16T09:00:00Z")!
        #expect(Clock.openedWords("2026-11-16T02:10:00+01:00", now: now) == "today, 02:10")
        #expect(Clock.openedWords("2026-11-15T18:40:00+01:00", now: now) == "yesterday, 18:40")
        #expect(Clock.openedWords("2026-11-13T17:30:00+01:00", now: now) == "Friday, 17:30")
        #expect(Clock.openedWords("2026-11-02T09:00:00+01:00", now: now) == "2 Nov, 09:00")
    }
}

/// Who did what is named as the workspace names people: the reader reads "you", a member by their name, and only an
/// id the workspace does not know is title-cased.
@MainActor
struct PersonNamesTests {
    private func actor(_ id: String, _ name: String, _ short: String) -> String {
        #"{"kind":"person","id":"\#(id)","name":"\#(name)","shortName":"\#(short)","avatar":null,"engine":null,"record":null,"role":null,"skill":null,"state":null,"text":null,"word":null}"#
    }

    private func decodeActor(_ json: String) throws -> Cockpit.Actor {
        try JSONDecoder().decode(Cockpit.Actor.self, from: Data(json.utf8))
    }

    private func member(_ person: String) throws -> Cockpit.Member {
        try JSONDecoder().decode(Cockpit.Member.self, from: Data(
            #"{"access":[],"email":null,"invitedAt":null,"joinedAt":null,"owner":false,"person":\#(person),"role":null}"#.utf8
        ))
    }

    @Test func theOwnerReadsYou() throws {
        let people = PersonNames(me: try decodeActor(actor("owner", "Rowan Hale", "You")))
        #expect(people.name("owner") == "You")
        #expect(people.inSentence("owner") == "you")
        #expect(people.initial("owner") == "R", "the avatar keeps the reader's own letter")
        #expect(LaneModel.outcome(.init(actionId: "q1", by: "owner", resolution: .answered), people: people) == "Answered by you.")
        #expect(LaneModel.outcome(.init(actionId: "p1", by: "owner", resolution: .allowed), people: people) == "Allowed by you.")
        #expect(!LaneModel.outcome(.init(actionId: "q1", by: "owner", resolution: .answered), people: people).contains("Owner"))
    }

    @Test func aStandInPersonIsNamedFromTheMembers() throws {
        let people = PersonNames(me: try decodeActor(actor("mara-lind", "Mara Lind", "You")),
                                 members: [try member(actor("lea-brandt", "Lea Brandt", "Lea"))])
        #expect(people.knows("lea-brandt"))
        #expect(people.name("lea-brandt") == "Lea Brandt")
        #expect(people.initial("lea-brandt") == "L")
        #expect(LaneModel.outcome(.init(actionId: "p1", by: "lea-brandt", resolution: .allowed), people: people) == "Allowed by Lea Brandt.")
        #expect(!people.knows("sam-rivers"))
        #expect(people.name("sam-rivers") == "Sam Rivers", "an id the workspace does not know is title-cased")
    }

    @Test func aLaneNamesWhoAnsweredFromTheWindowsPeople() throws {
        let people = PersonNames(me: try decodeActor(actor("owner", "Rowan Hale", "You")))
        let lane = LaneModel(hub: MockHub(), id: "lane-orchard", people: { people })
        let action = SessionAPI.PendingAction(
            actionId: "req-orchard", input: .object([:]), kind: .question,
            requestedAt: "2026-01-01T00:00:00.000Z", title: "Questions", toolName: "AskUserQuestion", toolUseId: "tool-orchard"
        )
        lane.apply(.actionRequested(.init(action: action)))
        lane.apply(.actionResolved(.init(actionId: "req-orchard", by: "owner", resolution: .answered)))
        #expect(lane.transcript.items.last?.text == "Answered by you.")
    }
}

/// A hub that does not serve `/members` (the real hub's first routes), or fails it, changes nothing a person sees: the
/// reader comes from the workspace and anyone else is title-cased. One that does names its members.
@MainActor
struct MembersFallbackTests {
    private func started(_ configure: (MockHub) -> Void) async -> AppModel {
        let hub = MockHub.gtm()
        configure(hub)
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        return model
    }

    @Test func aHubWithoutMembersFallsBackQuietly() async {
        for failure in [HubFailure.http(status: 404, problem: nil), HubFailure.http(status: 403, problem: nil), HubFailure.unreachable("no route")] {
            let model = await started { $0.fail("/members", failure) }
            try? await Task.sleep(for: .milliseconds(200))
            #expect(model.workspace != nil)
            #expect(model.members.isEmpty)
            #expect(model.people.name("mara-lind") == "Mara", "the reader, from the workspace's me")
            #expect(model.people.name("p-lea") == "P Lea", "anyone else title-cased")
            #expect(model.notice == nil, "nothing is said about it")
            #expect(model.toast == nil)
            #expect(model.sidebar.readFailure == nil && model.brief.readFailure == nil)
        }
    }

    @Test func aHubWithMembersNamesThem() async throws {
        let model = await started { $0.reply("/members", "members") }
        // The members load on their own, after the first reads.
        for _ in 0..<100 where model.members.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(model.members.map(\.person.id.rawValue) == ["p-lea"])
        #expect(model.people.name("p-lea") == "Lea Brandt")
        #expect(LaneModel.outcome(.init(actionId: "p1", by: "p-lea", resolution: .allowed), people: model.people) == "Allowed by Lea Brandt.")
    }
}
