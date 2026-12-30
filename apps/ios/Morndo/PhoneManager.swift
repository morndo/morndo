import SwiftUI

@MainActor @Observable
final class PhoneManager {
    let chat: ChatModel
    private let hub: any Hub
    // A retry names its original receipt, including when pressed on the Brief.
    private var failedDraft: Cockpit.Message?
    private var reference: Cockpit.ManagerRef?
    private var resolved = false
    private(set) var view: Cockpit.ManagerView?
    private(set) var focusRequest = 0
    private(set) var sentRequest = 0
    private(set) var failure: String?
    var atBottom = true {
        didSet { chat.setNearBottom(atBottom) }
    }
    var followNewest: Bool { chat.shouldFollowNewest(nearBottom: atBottom) }
    var canWrite: Bool { reference?.kind == .window }
    var records: [String] { Self.records(in: view) }

    static func records(in view: Cockpit.ManagerView?) -> [String] {
        view?.since.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? []
    }

    var notice: String? {
        guard resolved else { return nil }
        switch reference?.kind {
        case nil: return "No Manager is running."
        case .window: return nil
        default: return "Chat with this Manager comes in a later version."
        }
    }

    init(hub: any Hub) {
        self.hub = hub
        chat = ChatModel(hub: hub, offersEngines: false)
    }

    func adopt(_ next: Cockpit.ManagerRef?) {
        resolved = true
        guard next != reference else { return }
        reference = next
        view = nil
        failure = nil
        if canWrite {
            chat.open(.manager)
            atBottom = true
        }
    }

    func refresh(_ views: FeedRouter.Views) async {
        guard canWrite else { return }
        if views.contains(.manager) {
            do {
                view = try await hub.read(Cockpit.ManagerView.self, "/manager")
                failure = nil
            } catch {
                failure = "Could not read the Manager’s page."
            }
        }
        if canWrite && views.contains(.thread) { await chat.load() }
    }

    static func readsChat(_ body: Cockpit.FeedEventBody) -> Bool {
        switch body {
        case .messagePosted(let event): event.threadId == "manager"
        case .threadChanged(let event): event.threadId == "manager"
        default: true
        }
    }

    func suggest(_ words: String) {
        guard canWrite, chat.draft.isEmpty else { return }
        chat.draft = words
        focusRequest += 1
    }

    func send() async -> Bool {
        guard canWrite, !chat.sending else { return false }
        if let failedDraft, failedDraft.text == chat.draft.trimmingCharacters(in: .whitespacesAndNewlines) {
            return await retry(failedDraft)
        }
        let accepted = await chat.sendReporting(keepFailedDraft: true)
        if !accepted, let id = chat.sentMessage {
            failedDraft = chat.messages.first { $0.id == id && $0.delivery?.state == "failed" }
        }
        if accepted {
            failedDraft = nil
            atBottom = true
            sentRequest += 1
        }
        return accepted
    }

    @discardableResult
    func retry(_ row: Cockpit.Message) async -> Bool {
        guard canWrite, !chat.sending else { return false }
        let before = chat.draft
        guard await chat.retryReporting(row) else { return false }
        if failedDraft?.id == row.id {
            if chat.draft == before && before.trimmingCharacters(in: .whitespacesAndNewlines) == row.text {
                chat.draft = ""
            }
            failedDraft = nil
        }
        return true
    }

    static func delivery(_ state: String) -> String {
        switch state {
        case "waiting": "Sending"
        case "arrived": "Arrived"
        case "failed": "Could not be sent"
        default: "Not confirmed"
        }
    }

    static func reply(_ text: String) -> PhoneDecisionMarkdown {
        PhoneDecisionMarkdown(source: text)
    }
}
