import Foundation
import Observation

@MainActor @Observable
final class DecisionQuestionsModel {
    private let hub: any Hub
    private let page: Cockpit.CommentPage
    private let id: Cockpit.DecisionId
    var title: String
    var draft = ""
    private var threads: [Cockpit.CommentView] = []
    private var loadFailure: String?
    private var sendFailure: String?
    private var sending = false
    private var loading = false
    private var loadAgain = false
    private var retry: (text: String, attempt: CommentCommandAttempt)?

    init(hub: any Hub, id: Cockpit.DecisionId, title: String) {
        self.hub = hub
        self.id = id
        self.title = title
        page = .decision(.init(id: id))
    }

    var messages: [Cockpit.CommentMessage] { threads.reversed().flatMap(\.messages) }
    var failure: String? { sendFailure ?? loadFailure }
    private var text: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    var canSend: Bool { !text.isEmpty && !sending && !loading }

    func changed(page: Cockpit.CommentPage) async {
        guard page == self.page else { return }
        await load()
    }

    func load() async {
        // A feed read during a send follows the command's result, so it cannot overwrite it with an older thread.
        if loading || sending { loadAgain = true; return }
        loading = true
        defer { loading = false }
        repeat {
            loadAgain = false
            do {
                let view = try await hub.read(Cockpit.CommentsView.self, CommentAnchors.query(page))
                threads = view.items.filter(isDecisionThread)
                loadFailure = nil
            } catch {
                loadFailure = (error as? HubFailure)?.words(record: "decision") ?? "The hub cannot be reached."
            }
        } while loadAgain
    }

    func send() async {
        guard canSend else { return }
        let original = draft
        let words = text
        // A feed update may already show the effect of this press. Retry the original command, even if a thread now exists.
        let previous = retry.flatMap { $0.text == words ? $0.attempt : nil }
        let attempt = previous ?? CommentCommandAttempt(command: command(for: words), key: hub.actionKeys.fresh())
        sending = true
        sendFailure = nil
        do {
            let result = try await hub.send(attempt.command, key: attempt.key)
            if let comment = result?.comment, isDecisionThread(comment) {
                // A cached result from a retry may be older than a thread already read from the feed.
                let known = threads.first { $0.id == comment.id }
                if previous == nil || known == nil || comment.messages.count > (known?.messages.count ?? 0) {
                    threads.removeAll { $0.id == comment.id }
                    threads.append(comment)
                    threads.sort(by: CommentThreadWords.listOrder)
                }
            } else {
                loadAgain = true
            }
            if draft == original { draft = "" }
            retry = nil
        } catch {
            retry = (words, attempt)
            sendFailure = (error as? HubFailure)?.words(record: "comment") ?? "The hub cannot be reached."
        }
        sending = false
        if loadAgain { await load() }
    }

    private func command(for words: String) -> Cockpit.Command {
        if let thread = threads.first(where: { $0.state == .open }) {
            return .commentReply(.init(commentId: thread.id, text: words))
        }
        let item = Cockpit.CommentItem(kind: .decision, id: id.rawValue, label: title)
        return .commentCreate(.init(page: page, recipientId: nil, target: .item(.init(item: item)), text: words))
    }

    private func isDecisionThread(_ thread: Cockpit.CommentView) -> Bool {
        guard thread.page == page, case .item(let target) = thread.target else { return false }
        return target.item.kind == .decision && target.item.id == id.rawValue
    }
}
