// The approver sees what will run (N4): every approval card shows the tool's input exactly as it will run, whole, and says
// so when it cuts. These tests use the new `ApprovalPreview`, `LaneModel.sendOutcome`, `LaneDraft`'s outcome,
// `AppModel.approveFromQueue` and `SettingsModel.failure(at:)`; until the fixes land they do not compile. Made-up data only.

import Foundation
import MorndoCore
import Testing
@testable import Morndo

private func json(_ text: String) -> SessionAPI.JSONValue {
    try! JSONDecoder().decode(SessionAPI.JSONValue.self, from: Data(text.utf8))
}

private func object(_ pairs: [String: SessionAPI.JSONValue]) -> SessionAPI.JSONValue { .object(pairs) }

/// Every row of a preview, by name, as drawn with the whole value.
private func rows(_ preview: ApprovalPreview) -> [String: String] {
    Dictionary(preview.fields.map { ($0.name, $0.shown(whole: true)) }, uniquingKeysWith: { first, _ in first })
}

// MARK: 1. A command, a path and a diff show as they will run

struct ApprovalShowsTheInputAsItRunsTests {
    @Test(arguments: [
        "rm -rf /srv/app/",
        "cd /tmp && rm -rf /srv/app/src",
        "cat /home/bob/.ssh/id_ed25519",
        "ls /Users/bob/Documents /var/folders/ab/cd/T/report.txt",
    ])
    func aBashCommandIsShownWhole(command: String) {
        let preview = ApprovalPreview.make(toolName: "Bash", input: object(["command": .string(command)]))
        #expect(preview.command == command)
    }

    @Test func aPathIsShownWholeNotRelativeToTheLaneFolder() {
        let write = ApprovalPreview.make(toolName: "Write", input: object([
            "file_path": .string("/srv/app/notes/plan.md"), "content": .string("see /srv/app/src and /home/bob/x\n"),
        ]))
        #expect(write.path == "/srv/app/notes/plan.md")
        #expect(write.edits == [.init(old: "", new: "see /srv/app/src and /home/bob/x\n")])
        let edit = ApprovalPreview.make(toolName: "Edit", input: object([
            "file_path": .string("/home/bob/.ssh/config"), "old_string": .string("/srv/app/"), "new_string": .string("/tmp/x/y/z/"),
        ]))
        #expect(edit.path == "/home/bob/.ssh/config")
        #expect(edit.edits == [.init(old: "/srv/app/", new: "/tmp/x/y/z/")])
    }
}

// MARK: 2. Nothing the tool was given is left off the card

struct ApprovalLeavesNothingOffTests {
    @Test func aWebFetchShowsItsWholeUrlAndItsPrompt() {
        let url = "https://docs.example.com/search?q=quarterly-numbers&token=made-up-token#frag"
        let preview = ApprovalPreview.make(toolName: "WebFetch", input: object(["url": .string(url), "prompt": .string("Summarise the pricing table")]))
        #expect(rows(preview)["url"] == url)
        #expect(rows(preview)["prompt"] == "Summarise the pricing table")
    }

    @Test func aWebSearchShowsItsQueryAndItsDomains() {
        let preview = ApprovalPreview.make(toolName: "WebSearch", input: json(
            #"{"query":"morndo release notes","allowed_domains":["example.com","docs.example.org"],"blocked_domains":["spam.example.net"]}"#))
        let shown = rows(preview)
        #expect(shown["query"] == "morndo release notes")
        #expect(shown["allowed domains"]?.contains("docs.example.org") == true || shown["allowed_domains"]?.contains("docs.example.org") == true)
        #expect(shown.values.contains { $0.contains("spam.example.net") })
    }

    @Test(arguments: [
        ("Read", #"{"file_path":"/srv/app/notes/plan.md","offset":10,"limit":50}"#, ["/srv/app/notes/plan.md", "10", "50"]),
        ("Glob", #"{"pattern":"**/*.swift","path":"/srv/app/src"}"#, ["**/*.swift", "/srv/app/src"]),
        ("Grep", #"{"pattern":"TODO\\(bob\\)","path":"/srv/app","glob":"*.ts","-i":true,"output_mode":"content"}"#, ["TODO\\(bob\\)", "/srv/app", "*.ts", "content"]),
        ("LS", #"{"path":"/home/bob/Documents","ignore":["*.tmp"]}"#, ["/home/bob/Documents", "*.tmp"]),
    ])
    func aReadingToolShowsEveryFieldItWasGiven(tool: String, input: String, expected: [String]) {
        let shown = rows(ApprovalPreview.make(toolName: tool, input: json(input)))
        let all = shown.values.joined(separator: "\n")
        for piece in expected { #expect(all.contains(piece), "\(tool) shows \(piece) (got \(all))") }
        let keys = (try? JSONDecoder().decode([String: SessionAPI.JSONValue].self, from: Data(input.utf8)).count) ?? 0
        #expect(shown.count == keys, "one row for each field of \(tool)")
    }

    @Test func aBashCallShowsItsFlagsBesideItsCommand() {
        let preview = ApprovalPreview.make(toolName: "Bash", input: json(
            #"{"command":"make deploy","description":"Deploy it","run_in_background":true,"timeout":600000,"dangerouslyDisableSandbox":true}"#))
        #expect(preview.command == "make deploy")
        let shown = rows(preview)
        #expect(shown["run in background"] == "yes" || shown["run_in_background"] == "yes")
        #expect(shown.values.contains("600000"))
        #expect(shown.keys.contains { $0.lowercased().contains("sandbox") }, "the sandbox opt-out is on the card")
        #expect(shown.values.contains("Deploy it"))
        #expect(!shown.keys.contains("command"), "the command is drawn once, as the command")
    }

    @Test func anEditShowsReplaceAll() {
        let preview = ApprovalPreview.make(toolName: "Edit", input: json(
            #"{"file_path":"/srv/app/a.txt","old_string":"cat","new_string":"dog","replace_all":true}"#))
        #expect(preview.edits == [.init(old: "cat", new: "dog")])
        #expect(rows(preview).values.contains("yes"), "replace_all: yes is on the card")
        #expect(rows(preview).count == 1, "the paths and strings are the diff; replace_all is the one row left")
    }

    @Test func aMultiEditShowsAnythingOnAnEditBeyondItsStrings() {
        let preview = ApprovalPreview.make(toolName: "MultiEdit", input: json(
            #"{"file_path":"/srv/app/a.txt","edits":[{"old_string":"a","new_string":"b"},{"old_string":"c","new_string":"d","replace_all":true}]}"#))
        let everything = (preview.edits.map { $0.old + $0.new } + rows(preview).values.map { $0 }).joined(separator: "|")
        #expect(everything.contains("replace_all") || rows(preview).values.contains { $0.contains("replace_all") },
                "the second edit's replace_all is not dropped (got \(everything))")
    }

    @Test func aWriteCutAtTheDiffsLimitSaysHowMuchIsLeftOut() {
        let content = String(repeating: "y", count: ApprovalPreview.writeLimit + 1234)
        let preview = ApprovalPreview.make(toolName: "Write", input: object(["file_path": .string("/srv/app/big.txt"), "content": .string(content)]))
        #expect(preview.edits.first?.new.count == ApprovalPreview.writeLimit)
        #expect(preview.contentHidden == 1234)
    }
}

// MARK: 3. A cut says how much is left out; odd characters are drawn escaped

struct ApprovalCutsAndEscapesTests {
    @Test func aLongStringIsCutWithAMarkAndTheWholeIsOffered() throws {
        let body = String(repeating: "b", count: 10_000)
        let preview = ApprovalPreview.make(toolName: "mcp__example__post", input: object(["body": .string(body), "channel": .string("general")]))
        let field = try #require(preview.fields.first { $0.name == "body" })
        #expect(field.hidden == 6_000)
        #expect(field.shown(whole: false).count == 4_000)
        #expect(field.note == "6,000 more characters not shown")
        #expect(field.shown(whole: true) == body, "the whole is one press away")
        let short = try #require(preview.fields.first { $0.name == "channel" })
        #expect(short.hidden == 0 && short.note == nil)
    }

    @Test func aKeyAndAValueWithBidirectionalOrLineCharactersAreEscaped() {
        let preview = ApprovalPreview.make(toolName: "mcp__example__call", input: json(
            "{\"options\":{\"safe\\u202E\":\"gnp.exe\\u202E\",\"two\\nlines\":\"a\\nb\"},\"top\\u202Elevel\":\"v\"}"))
        for field in preview.fields {
            let text = field.name + field.shown(whole: true)
            #expect(!text.contains("\u{202E}"), "no raw override in \(text)")
            #expect(!text.contains("\n"), "no raw newline in \(text)")
        }
        let all = preview.fields.map { $0.name + " " + $0.shown(whole: true) }.joined(separator: "\n")
        #expect(all.contains("\\u{202E}"), "the override is written out (got \(all))")
        #expect(all.contains("two\\nlines"), "a nested key's newline is written out (got \(all))")
    }

    @Test func aCutNeverSplitsAnEscape() throws {
        let value = String(repeating: "a", count: 3_998) + "\u{202E}" + String(repeating: "z", count: 50)
        let preview = ApprovalPreview.make(toolName: "mcp__example__call", input: object(["text": .string(value)]))
        let shown = try #require(preview.fields.first).shown(whole: false)
        #expect(!shown.contains("\\u"), "an escape cut in half would read as something else")
    }
}

// MARK: 5. A send that may have gone out says so

struct MaybeSentTests {
    @Test func aLostConnectionAfterTheFrameWentOutMayHaveSent() {
        #expect(LaneModel.sendOutcome(for: SessionRelayError.Disconnected) == .maybe)
        #expect(LaneModel.sendOutcome(for: SessionRelayError.InvalidResponse) == .maybe)
        #expect(LaneModel.sendOutcome(for: SessionRelayError.Rpc(
            code: -32000, message: "The session host may have done this and did not say. Look at the session before you try again.")) == .maybe)
    }

    @Test func aRefusalDidNotSend() {
        #expect(LaneModel.sendOutcome(for: SessionRelayError.Rpc(code: -32050, message: "This person cannot use that session.")) == .refused)
        #expect(LaneModel.sendOutcome(for: SessionRelayError.Rpc(code: -32000, message: "The session ended.")) == .refused)
        #expect(LaneModel.sendOutcome(for: SessionRelayError.Busy) == .refused)
        #expect(LaneModel.sendOutcome(for: SessionRelayError.InvalidParams(message: "too long")) == .refused)
    }

    @Test func theNoticeSaysItMayHaveGoneOutAndSendingAgainIsNamedForWhatItIs() {
        var draft = LaneDraft()
        draft.text = "Ship the notes"
        let sent = draft.begin()
        draft.finish(sent, succeeded: false, outcome: .maybe)
        #expect(draft.failed && draft.text == "Ship the notes")
        #expect(draft.notice?.contains("may have gone out") == true)
        #expect(draft.notice?.contains("did not go out") == false)
        #expect(draft.retryLabel == "Send again")
        draft.dismiss()
        #expect(draft.notice == nil)

        draft.text = "Ship the notes"
        let again = draft.begin()
        draft.finish(again, succeeded: false, outcome: .refused)
        #expect(draft.notice?.contains("did not go out") == true)
        #expect(draft.retryLabel == "Retry")
    }
}

// MARK: 7. The Decide list says a refused Approve, and reads the queue again

@MainActor struct DecideApproveTests {
    @Test func aRefusedApproveIsSaidOnThatItemAndTheQueueIsReadAgain() async throws {
        let hub = MockHub.gtm()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .decide)
        await model.loadCurrentPage()
        let item = try #require(model.queue.items.first { $0.state == .open && $0.canDecide })
        let before = hub.reads.filter { $0 == "/decisions" }.count
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        await model.approveFromQueue(item.id)
        #expect(model.brief.failure(at: .decision(item.id)) == "That can no longer be changed. Reload to see where it stands.")
        #expect(hub.reads.filter { $0 == "/decisions" }.count == before + 1, "the queue is read again, so a decision settled elsewhere shows as settled")
    }
}

// MARK: 9. A refused Settings change is said beside its control

@MainActor struct SettingsFailureTests {
    private func settings(_ hub: MockHub) async -> SettingsModel {
        hub.reply("/settings", "settings")
        let model = SettingsModel(hub: hub)
        await model.load()
        return model
    }

    @Test func aRefusedBriefsChangeIsSaidAtBriefsOnly() async {
        let hub = MockHub.gtm()
        let model = await settings(hub)
        hub.failCommands(HubFailure.http(status: 403, problem: nil))
        await model.setBriefs(2)
        #expect(model.failure(at: .briefs) == "You are not allowed to do that.")
        #expect(model.failure(at: .interrupt) == nil)
        #expect(model.failure(at: .right(0)) == nil)
    }

    @Test func aRefusedRightChangeIsSaidAtThatRightOnly() async throws {
        let hub = MockHub.gtm()
        let model = await settings(hub)
        hub.failCommands(HubFailure.unreachable("offline"))
        let right = try #require(model.view?.decisionRights.first)
        await model.setRight(right, who: .agent, limit: .n20)
        #expect(model.failure(at: .right(0)) == "The hub cannot be reached.")
        #expect(model.failure(at: .right(1)) == nil)
        #expect(model.failure(at: .briefs) == nil)
    }

    @Test func aNewChangeClearsTheOldWordsAndDismissClearsThem() async {
        let hub = MockHub.gtm()
        let model = await settings(hub)
        hub.failCommands(HubFailure.unreachable("offline"))
        await model.setInterrupt(false)
        #expect(model.failure(at: .interrupt) != nil)
        hub.replyToCommands("result-approve-d2")
        await model.setInterrupt(true)
        #expect(model.failure(at: .interrupt) == nil)
        hub.failCommands(HubFailure.unreachable("offline"))
        await model.setInterrupt(false)
        model.dismissFailure()
        #expect(model.failure(at: .interrupt) == nil)
    }
}
