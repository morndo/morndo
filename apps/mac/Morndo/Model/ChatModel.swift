import Foundation
import Observation

@MainActor @Observable
final class ChatModel {
    private let hub: any Hub
    private(set) var place: ChatPlace?
    private(set) var thread: Cockpit.ThreadView?
    private(set) var readFailure: String?
    private(set) var actionFailure: String?
    var failure: String? { actionFailure ?? readFailure }
    /// Unsent words, kept per thread.
    private var drafts: [String: String] = [:]
    /// The engines the composer offers, and the one picked (nil is Auto).
    private(set) var engines: [Cockpit.Model] = []
    var engine: Cockpit.ModelId?

    init(hub: any Hub) {
        self.hub = hub
    }

    private var key: String { place?.threadId.rawValue ?? "" }

    var draft: String {
        get { drafts[key] ?? "" }
        set { drafts[key] = newValue }
    }

    var canSend: Bool {
        place != nil && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Puts the chat on a page's thread. The messages follow with `load`.
    func open(_ page: Page) {
        let next = page.chatPlace
        if next != place {
            place = next
            thread = nil
            readFailure = nil
            actionFailure = nil
        }
    }

    func dismissFailure() { actionFailure = nil }

    /// The engines the workspace connected, for the composers' engine menus.
    func loadEngines() async {
        if engines.isEmpty, let models = try? await hub.read(Cockpit.ModelsView.self, "/models") { engines = models.items }
    }

    func load() async {
        guard let place else { return }
        await loadEngines()
        do {
            let loaded = try await hub.read(Cockpit.ThreadView.self, "/threads/\(place.threadId)")
            // The answer may arrive after the person moved on.
            if self.place == place {
                thread = loaded
                readFailure = nil
            }
        } catch {
            if self.place == place {
                readFailure = (error as? HubFailure)?.words(record: "conversation") ?? "The hub cannot be reached."
            }
        }
    }

    /// Oldest first.
    var messages: [Cockpit.Message] {
        guard let thread else { return [] }
        return thread.messages.enumerated().sorted { left, right in
            if let a = left.element.at.date, let b = right.element.at.date, a != b { return a < b }
            return left.offset < right.offset
        }.map(\.element)
    }

    /// True from Send until the hub has answered: a second press in between is the same press.
    private(set) var sending = false

    func send() async {
        guard canSend, !sending, let place else { return }
        sending = true
        defer { sending = false }
        actionFailure = nil
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            try await hub.send(.messageSend(.init(model: engine, page: place.page, text: text, threadId: place.threadId)))
        } catch {
            if self.place == place {
                actionFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
                await load()
            }
            return
        }
        drafts[place.threadId.rawValue] = ""
        if self.place == place { await load() }
    }
}
