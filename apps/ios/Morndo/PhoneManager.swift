import SwiftUI

@MainActor @Observable
final class PhoneManager {
    let chat: ChatModel
    private let hub: any Hub
    private let draftFile: PhoneDraftFile?
    @ObservationIgnored private var pendingSave: Task<Void, Never>?
    private(set) var draftWarning: String?
    private var visible = false
    private var stale: FeedRouter.Views = [.manager, .thread]
    private var reading = false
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

    init(hub: any Hub, draftFile: PhoneDraftFile? = nil) {
        self.draftFile = draftFile
        self.hub = hub
        chat = ChatModel(hub: hub, offersEngines: false, reloadAfterSend: false)
    }

    var draft: String {
        get { chat.draft }
        set {
            chat.draft = newValue
            guard draftFile != nil else { return }
            if newValue.isEmpty {
                saveDraft()
            } else {
                pendingSave?.cancel()
                pendingSave = Task { [weak self] in
                    do { try await Task.sleep(for: .milliseconds(500)) }
                    catch { return }
                    self?.flushDraft()
                }
            }
        }
    }

    // The timer and lifecycle callbacks run on the main actor. Read the
    // current field at flush time so no delayed task holds an older edit.
    func flushDraft() {
        if pendingSave != nil { saveDraft() }
    }

    private func saveDraft() {
        pendingSave?.cancel()
        pendingSave = nil
        guard let draftFile else { return }
        do {
            try draftFile.save(chat.draft)
            draftWarning = nil
        } catch {
            draftWarning = "This draft could not be saved on this phone."
        }
    }

    func adopt(_ next: Cockpit.ManagerRef?) {
        resolved = true
        guard next != reference else { return }
        reference = next
        view = nil
        failure = nil
        if canWrite {
            chat.open(.manager)
            stale = [.manager, .thread]
            if let draftFile, chat.draft.isEmpty {
                do {
                    chat.draft = try draftFile.read()
                } catch {
                    draftWarning = "The saved draft could not be opened."
                }
            }
            atBottom = true
        }
    }

    func setVisible(_ value: Bool) async {
        visible = value
        if visible { await refresh([]) }
    }

    // Consume a dirty bit only when its read starts. A feed event that
    // arrives during the read then requests one further pass.
    func refresh(_ views: FeedRouter.Views) async {
        stale.formUnion(views.intersection([.manager, .thread]))
        guard visible, canWrite, !reading else { return }
        reading = true
        defer { reading = false }
        while visible && canWrite && !stale.isEmpty {
            if stale.contains(.manager) {
                stale.remove(.manager)
                do {
                    view = try await hub.read(Cockpit.ManagerView.self, "/manager")
                    failure = nil
                } catch {
                    failure = "Could not read the Manager’s page."
                }
            }
            if visible && canWrite && stale.contains(.thread) {
                stale.remove(.thread)
                await chat.load()
            }
        }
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
        draft = words
        focusRequest += 1
    }

    func send() async -> Bool {
        guard canWrite, !chat.sending else { return false }
        if let failedDraft, failedDraft.text == chat.draft.trimmingCharacters(in: .whitespacesAndNewlines) {
            return await retry(failedDraft)
        }
        let accepted = await chat.sendReporting(keepFailedDraft: true)
        // The Brief has no loaded transcript. The command receipt itself
        // identifies the row, even when the next read is still pending.
        if let receipt = chat.failedReceipt { failedDraft = receipt }
        if accepted {
            saveDraft()
            failedDraft = nil
            atBottom = true
            sentRequest += 1
        } else {
            flushDraft()
        }
        if accepted || chat.failedReceipt != nil { await refresh(.thread) }
        return accepted
    }

    @discardableResult
    func retry(_ row: Cockpit.Message) async -> Bool {
        guard canWrite, !chat.sending else { return false }
        let before = chat.draft
        let accepted = await chat.retryReporting(row)
        guard accepted else {
            flushDraft()
            await refresh(.thread)
            return false
        }
        if failedDraft?.id == row.id {
            if chat.draft == before && before.trimmingCharacters(in: .whitespacesAndNewlines) == row.text {
                draft = ""
            }
            failedDraft = nil
        }
        await refresh(.thread)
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
