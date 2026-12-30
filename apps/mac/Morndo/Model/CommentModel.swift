import CoreGraphics
import Foundation
import Observation

// The comment mode (comments, slice 2; the owner approved the second sketch: "Comment mode is good as long as the bugs
// are fixed"): Comment in the toolbar or the key C turns it on; in it an item, a section or selected words take a
// comment in a box anchored where it sits; who it goes to shows before sending and can be changed; the box becomes the
// thread, where the agent's answer comes, with Reply and Resolve (and Undo). The Comments panel lists the page's
// comments where the chat docks. Outside the mode the marks stay and still open their threads. What the page shows is
// what the hub keeps: the app sends the contract's commands and reads the page's comments again when the feed says one
// changed.

/// What the page in front takes comments on: the contract's page, its name, what on it can be commented on in the order
/// it shows them, and who may be written to.
struct CommentSource: Equatable, Sendable {
    var page: Cockpit.CommentPage
    var name: String
    /// The mode's targets, each section before its items: the keyboard's order.
    var spots: [CommentSpot]
    /// Who a comment may go to: the Manager first, then the page's agents.
    var recipients: [Cockpit.Actor]
    /// Items whose words can be commented on that are not targets of their own (the stuck box's story).
    var words: [CommentSpot] = []
}

/// Selected words in a field of an item, offered a Comment bubble.
struct CommentSelection: Equatable, Sendable {
    var spot: CommentSpot
    var words: Cockpit.CommentWords
}

/// Words a highlight lights in a field: where they are now, and the comment they are for (nil: the box being written).
struct CommentLight: Equatable, Sendable {
    var range: NSRange
    var comment: Cockpit.CommentId?
}

/// The comment mode's own surfaces, whose controls can hold the keyboard (with keyboard navigation on): the box, the
/// mode's bar and the Comments panel.
enum CommentSurface: Hashable, Sendable {
    case box, bar, panel
}

/// Keep the command with its key so a retry can send exactly what the hub may already hold.
struct CommentCommandAttempt {
    let command: Cockpit.Command
    let key: String
}

@MainActor @Observable
final class CommentModel {
    enum Box: Equatable, Sendable {
        /// A new comment on a target, or on words in it.
        case draft(CommentSpot, words: Cockpit.CommentWords?)
        /// A comment's thread.
        case thread(Cockpit.CommentId)
    }

    private let hub: any Hub

    /// The page in front, when the mode works on it. A different page starts afresh.
    var source: CommentSource? {
        didSet {
            guard oldValue?.page != source?.page else { return }
            // Half-written words stay with their page, as closing the box keeps them.
            stash(page: oldValue?.page)
            threads = []
            visible = .zero
            frames = [:]
            loadFailure = nil
            box = nil
            selection = nil
            pointed = nil
            keyed = nil
            reveal = nil
            undo = nil
            failure = nil
            note = nil
            draft = ""
            recipient = nil
            // The panel belongs to the page it was opened on.
            panelOpen = false
        }
    }

    private(set) var on = false
    private(set) var panelOpen = false
    /// The page's comments as the hub lists them: open first, newest first within each.
    private(set) var threads: [Cockpit.CommentView] = []
    private(set) var loadFailure: String?
    /// The target under the pointer, and the one the keyboard is on.
    private(set) var pointed: String?
    private(set) var keyed: String?
    private(set) var lastInput: CommentInput = .pointer
    private(set) var box: Box? {
        // A thread the person had open has been read as far as it is: its answers were in front of them.
        didSet {
            if case .thread(let id)? = oldValue, let thread = thread(id) { seen[id] = thread.messages.count }
        }
    }
    /// What the box's field holds.
    var draft = ""
    var hasUnsentInput: Bool { !draft.isEmpty || !drafts.isEmpty }
    /// Someone chosen in the To menu; nil: the target's owner (or the thread's recipient).
    private(set) var recipient: Cockpit.Actor?
    private(set) var sending = false
    private(set) var failure: String?
    /// What failed when no box is open to say it (after Resolve closed it): a note on the page.
    private(set) var note: String?
    private(set) var selection: CommentSelection?
    /// The comment just resolved, while its note offers Undo.
    private(set) var undo: Cockpit.CommentId?
    /// The target the page should bring into view (a comment chosen in the panel).
    private(set) var reveal: String?
    /// Grows each time the box's field should take the keyboard.
    private(set) var fieldRequest = 0
    /// Grows each time the keyboard should go back to the target it is on (the box closed).
    private(set) var targetRequest = 0
    /// How many messages of each thread the person has seen, for the dot of a new answer.
    private var seen: [Cockpit.CommentId: Int] = [:]
    private var drafts: [String: String] = [:]
    /// What shows of the page, in the page's own coordinates (the layer keeps its badge and its box inside it).
    var visible: CGRect = .zero
    /// Where the page's targets stand, as the layer last saw them (for the first target in view and bringing one into
    /// view); not something a view draws from.
    @ObservationIgnored var frames: [String: CGRect] = [:]
    /// The surface of the mode (the box, the bar, the panel) that holds SwiftUI's keyboard focus, as the focused view
    /// reports it (`CommentFocusReader`); nil when the keyboard is anywhere else. Tab, Space and Return are then that
    /// surface's control's, not the mode's (`CommentKeys`). Not something a view draws from.
    @ObservationIgnored var keyboardIn: CommentSurface?
    private var loading = false
    private var loadAgain = false
    private var undoTask: Task<Void, Never>?
    /// Commands that wait for the one in flight to end (the note's Undo).
    private var turnWaiters: [CheckedContinuation<Void, Never>] = []
    /// The key of each command that may have reached the hub, with the command it was for, kept with the draft it belongs
    /// to (a new comment's box, a reply's thread, a resolve or a reopen's thread): pressing the same again sends the same
    /// key (the hub files it once), whatever other comment commands ran between; other words are a new key. A command
    /// that went through, or was refused for certain, is done with its key.
    private var keptKeys: [String: CommentCommandAttempt] = [:]

    init(hub: any Hub) {
        self.hub = hub
    }

    /// The hub's now, for the words of times.
    var hubNow: Date { hub.hubNow ?? Date() }

    /// Whether the page has anything to comment on.
    var hasTargets: Bool { source.map { !$0.spots.isEmpty || !$0.words.isEmpty } ?? false }

    /// The first target in view: what C lands on (the sketch's rule: its bottom more than 40 points into what shows).
    func firstInView() -> String? {
        guard let spots = source?.spots else { return nil }
        let shown = visible
        guard !shown.isEmpty else { return spots.first?.key }
        return spots.first { spot in
            guard let frame = frames["spot.\(spot.key)"] else { return false }
            return frame.maxY > shown.minY + 40 && frame.minY < shown.maxY
        }?.key ?? spots.first?.key
    }

    // MARK: The mode

    /// Comment in the toolbar, C or Done. From the key, the keyboard lands on the first target in view.
    func toggle(byKey: Bool = false, firstInView: String? = nil) {
        // C on a page with nothing to comment on does nothing (it still turns a mode that is on off).
        if byKey, !on, !hasTargets { return }
        on.toggle()
        if on {
            if byKey {
                lastInput = .keyboard
                keyed = firstInView ?? source?.spots.first?.key
            }
        } else {
            leaveMode()
        }
    }

    /// The bar's Done.
    func leave() {
        guard on else { return }
        on = false
        leaveMode()
    }

    private func leaveMode() {
        closeBox(keepFocus: false)
        selection = nil
        pointed = nil
        keyed = nil
    }

    /// Escape: the box, then a selection's bubble, then the mode, then the panel. False when there was nothing to close.
    @discardableResult
    func escape() -> Bool {
        if box != nil { closeBox(keepFocus: true); return true }
        if selection != nil { selection = nil; return true }
        if on { leave(); return true }
        if panelOpen { panelOpen = false; return true }
        return false
    }

    func togglePanel() { panelOpen.toggle() }
    func closePanel() { panelOpen = false }

    /// The pointer is over a target, or over none.
    func point(at key: String?) {
        if pointed != key { pointed = key }
        if key != nil, lastInput != .pointer { lastInput = .pointer }
    }

    /// The pointer left a target: it is over none, unless another target has said since that the pointer is over it (the
    /// page's hover and a section pill's arrive in either order; the one under the pointer stays named).
    func pointerLeft(_ key: String) {
        if pointed == key { pointed = nil }
    }

    /// Tab and Shift-Tab in the mode: the next or the previous target, round the page.
    func moveKey(_ step: Int) {
        guard let spots = source?.spots, !spots.isEmpty else { return }
        lastInput = .keyboard
        guard let current = keyed, let index = spots.firstIndex(where: { $0.key == current }) else {
            keyed = (step >= 0 ? spots.first : spots.last)?.key
            return
        }
        keyed = spots[(index + step % spots.count + spots.count) % spots.count].key
    }

    /// Puts the keyboard on a target (a click on one, VoiceOver's focus).
    func key(to key: String?) {
        keyed = key
        if key != nil { lastInput = .keyboard }
    }

    /// Return on the target the keyboard is on.
    func openKeyed() {
        guard let key = keyed, let spot = spot(key) else { return }
        open(spot, byKey: true)
    }

    func spot(_ key: String) -> CommentSpot? {
        guard let source else { return nil }
        return (source.spots + source.words).first { $0.key == key }
    }

    // MARK: Rings

    /// The target the box is about, ringed while the box is open. Words are lit in their text, not ringed as their item.
    var boxRing: String? { boxWords == nil ? boxSpot?.key : nil }

    /// The target ringed besides the box's: the one the pointer or the keyboard is on, whichever moved last. A target
    /// with a comment keeps its mark (its count or its margin marker), not a ring.
    var ringedKeys: [String] {
        guard let key = CommentBadge.named(pointed: pointed, keyed: keyed, last: lastInput), key != boxRing else { return [] }
        return [key]
    }

    /// The target the one badge names: what the pointer or keyboard is on, else the box's own target.
    var badgeKey: String? { CommentBadge.named(pointed: pointed, keyed: keyed, last: lastInput) ?? boxRing }

    // MARK: The box

    /// A click on a target, or Return on it: its open thread, else a new comment on it.
    func open(_ spot: CommentSpot, byKey: Bool = false) {
        if let thread = threads.first(where: { $0.state == .open && CommentAnchors.key(of: $0.target) == spot.key && !isWords($0) }) {
            openThread(thread.id)
            return
        }
        stash()
        selection = nil
        recipient = nil
        failure = nil
        box = .draft(spot, words: nil)
        draft = drafts.removeValue(forKey: draftKey(spot.key, page: source?.page)) ?? ""
        keyed = spot.key
        if byKey { lastInput = .keyboard }
        fieldRequest += 1
    }

    /// A mark, a highlight or the panel's entry: the thread where it sits.
    func openThread(_ id: Cockpit.CommentId) {
        stash()
        selection = nil
        recipient = nil
        failure = nil
        box = .thread(id)
        draft = drafts.removeValue(forKey: draftKey("thread.\(id.rawValue)", page: source?.page)) ?? ""
        if let thread = thread(id) {
            seen[id] = thread.messages.count
            if !isWords(thread) { keyed = CommentAnchors.key(of: thread.target) }
        }
        fieldRequest += 1
    }

    /// The panel's entry: its thread opens where it sits, and the page brings it into view.
    func choose(_ id: Cockpit.CommentId) {
        guard let thread = thread(id) else { return }
        openThread(id)
        reveal = CommentAnchors.key(of: thread.target)
    }

    /// The page brought the chosen comment into view.
    func revealed() { reveal = nil }

    /// The box's X, Escape, or a click elsewhere: what was written stays for the next time it opens.
    func closeBox(keepFocus: Bool = true) {
        guard box != nil else { return }
        stash()
        box = nil
        recipient = nil
        failure = nil
        draft = ""
        if keepFocus, keyed != nil { targetRequest += 1 }
    }

    private func stash(page: Cockpit.CommentPage? = nil) {
        guard let key = boxKey(page: page ?? source?.page) else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        drafts[key] = text.isEmpty ? nil : draft
    }

    /// What the box's words are kept under: the page and the target (or thread), so another page's box does not find them.
    private func boxKey(page: Cockpit.CommentPage?) -> String? {
        let local: String
        switch box {
        case .draft(let spot, let words?): local = "\(spot.key).words.\(words.field).\(words.start)"
        case .draft(let spot, nil): local = spot.key
        case .thread(let id): local = "thread.\(id.rawValue)"
        case nil: return nil
        }
        return draftKey(local, page: page)
    }

    private var boxKey: String? { boxKey(page: source?.page) }

    private func draftKey(_ local: String, page: Cockpit.CommentPage?) -> String {
        "\(page.map(CommentAnchors.query) ?? "")|\(local)"
    }

    /// The To menu's choice.
    func choose(_ actor: Cockpit.Actor) { recipient = actor }

    var recipients: [Cockpit.Actor] { source?.recipients ?? [CommentAnchors.manager] }

    /// Who the box's comment or reply goes to: the choice, else the target's owner, else the Manager; a thread's is its
    /// recipient.
    var recipientName: String {
        if let recipient { return recipient.name }
        switch box {
        case .draft(let spot, _): return spot.owner?.name ?? CommentAnchors.manager.name
        case .thread(let id): return thread(id)?.recipient.name ?? CommentAnchors.manager.name
        case nil: return CommentAnchors.manager.name
        }
    }

    /// Whether a To menu entry is the one the comment goes to: the person's choice, else the item's default recipient, whatever
    /// the entry's label (an agent's entry reads "<agent> \u{B7} <lane title>" and carries its lane's id, so the plain agent name
    /// of the default does not match it).
    func isRecipient(_ actor: Cockpit.Actor) -> Bool {
        if let recipient { return recipient.id == actor.id }
        func named(_ other: Cockpit.Actor) -> Bool {
            other.id == actor.id || other.name == actor.name || actor.name.hasPrefix(other.name + " \u{B7} ")
        }
        switch box {
        case .draft(let spot, _):
            guard let owner = spot.owner else { return actor.id == CommentAnchors.manager.id }
            // The item's own lane finds its entry; an agent who leads two lanes has an entry for each.
            if let lane = spot.lane, recipients.contains(where: { $0.id.rawValue == lane.rawValue }) { return actor.id.rawValue == lane.rawValue }
            return named(owner)
        case .thread(let id): return named(thread(id)?.recipient ?? CommentAnchors.manager)
        case nil: return actor.id == CommentAnchors.manager.id
        }
    }

    /// The box's target, whatever it holds.
    var boxSpot: CommentSpot? {
        switch box {
        case .draft(let spot, _): return spot
        case .thread(let id):
            guard let thread = thread(id) else { return nil }
            return spot(CommentAnchors.key(of: thread.target)) ?? CommentThreadWords.spot(thread)
        case nil: return nil
        }
    }

    /// The words the box is about, when it is about words.
    var boxWords: Cockpit.CommentWords? {
        switch box {
        case .draft(_, let words): return words
        case .thread(let id):
            if case .words(let target)? = thread(id)?.target { return target.words }
            return nil
        case nil: return nil
        }
    }

    var boxThread: Cockpit.CommentView? {
        if case .thread(let id) = box { return thread(id) }
        return nil
    }

    /// A reply goes in while the thread is open; a resolved one is reopened first.
    var canReply: Bool { boxThread?.state == .open }

    var canSend: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sending }

    func dismissFailure() { failure = nil }
    func dismissNote() { note = nil }

    // MARK: Words

    /// A selection in a field of an item, in the mode: the bubble offers Comment. An empty selection takes it away.
    func select(item: Cockpit.CommentItem, field: String, text: String, range: NSRange) {
        guard on, let words = CommentAnchors.words(item: item, field: field, text: text, selection: range) else {
            if selection != nil { selection = nil }
            return
        }
        let key = CommentAnchors.itemKey(item.kind, item.id)
        let spot = spot(key) ?? CommentSpot(kind: .item(item), type: CommentThreadWords.type(item.kind), owner: nil)
        let next = CommentSelection(spot: spot, words: words)
        if selection != next { selection = next }
    }

    func clearSelection() { if selection != nil { selection = nil } }

    /// The bubble: a new comment on the selected words.
    func commentOnSelection(byKey: Bool = false) {
        guard let selection else { return }
        stash()
        recipient = nil
        failure = nil
        box = .draft(selection.spot, words: selection.words)
        draft = drafts.removeValue(forKey: boxKey ?? "") ?? ""
        self.selection = nil
        if byKey { lastInput = .keyboard }
        fieldRequest += 1
    }

    /// The words lit in a field of an item: every open comment's on it, found again where they are now, and the words
    /// of the box being written.
    func lit(field: String, item key: String, text: String) -> [CommentLight] {
        var lights: [CommentLight] = []
        for thread in threads where thread.state == .open && !thread.wordsChanged {
            // A comment whose words changed lights nothing: other words that look the same are not the ones it was made on.
            guard case .words(let target) = thread.target, target.words.field == field,
                  CommentAnchors.itemKey(target.item.kind, target.item.id) == key,
                  let range = CommentAnchors.locate(target.words, in: text) else { continue }
            lights.append(CommentLight(range: range, comment: thread.id))
        }
        if case .draft(let spot, let words?) = box, spot.key == key, words.field == field,
           let range = CommentAnchors.locate(words, in: text) {
            lights.append(CommentLight(range: range, comment: nil))
        }
        return lights
    }

    // MARK: Reading

    func thread(_ id: Cockpit.CommentId) -> Cockpit.CommentView? { threads.first { $0.id == id } }

    var openCount: Int { threads.filter { $0.state == .open }.count }

    /// The messages of a target's open threads (its words' threads have their own marker).
    func messageCount(for key: String) -> Int {
        threads.filter { $0.state == .open && !isWords($0) && CommentAnchors.key(of: $0.target) == key }
            .reduce(0) { $0 + $1.messages.count }
    }

    /// The newest open thread on a target (not its words).
    func openThread(on key: String) -> Cockpit.CommentView? {
        threads.first { $0.state == .open && !isWords($0) && CommentAnchors.key(of: $0.target) == key }
    }

    /// Whether a thread has an answer the person has not seen.
    func unread(_ thread: Cockpit.CommentView) -> Bool {
        guard let last = thread.messages.last, last.author.kind == .agent, last.system != true else { return false }
        if case .thread(let id) = box, id == thread.id { return false }
        return thread.messages.count > (seen[thread.id] ?? thread.messages.count)
    }

    private func isWords(_ thread: Cockpit.CommentView) -> Bool {
        if case .words = thread.target { return true }
        return false
    }

    /// Reads the page's comments; a read asked for while one runs is made once more when it ends.
    func load() async {
        guard source != nil else { return }
        if loading { loadAgain = true; return }
        loading = true
        defer { loading = false }
        repeat {
            loadAgain = false
            guard let page = source?.page else { return }
            do {
                let view = try await hub.read(Cockpit.CommentsView.self, CommentAnchors.query(page))
                // The person moved to another page while this one was read: that page is read now, this answer is not its.
                guard source?.page == page else { loadAgain = true; continue }
                for thread in view.items where seen[thread.id] == nil { seen[thread.id] = thread.messages.count }
                threads = view.items
                markOpenThreadSeen()
                loadFailure = nil
            } catch {
                guard source?.page == page else { loadAgain = true; continue }
                loadFailure = (error as? HubFailure)?.words(record: "page") ?? "The hub cannot be reached."
            }
        } while loadAgain
    }

    /// An answer that comes while its thread is in the box is read there.
    private func markOpenThreadSeen() {
        if case .thread(let id)? = box, let thread = thread(id) { seen[id] = thread.messages.count }
    }

    /// The feed says a comment changed: the page in front reads its comments again; another page's change is not its.
    func changed(page: Cockpit.CommentPage) async {
        guard page == source?.page else { return }
        await load()
    }

    // MARK: Commands

    /// Sends the box's new comment: to the chosen agent, else as the hub's own choice of the target's owner.
    func send() async {
        guard canSend, case .draft(let spot, let words) = box, let page = source?.page else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let target: Cockpit.CommentTarget
        if let words, let item = spot.item {
            target = .words(.init(item: item, words: words))
        } else {
            target = spot.target
        }
        let key = boxKey
        await run(.commentCreate(.init(page: page, recipientId: recipient?.id, target: target, text: text)), origin: box,
                  slot: "create.\(key ?? "")") { comment, here in
            if let key { self.drafts[key] = nil }
            // An answer changes the box it was for; a box opened since keeps its words, its target and the keyboard.
            guard here else { return }
            self.draft = ""
            self.recipient = nil
            self.box = .thread(comment.id)
            self.seen[comment.id] = comment.messages.count
        }
    }

    /// Sends the box's reply into its thread.
    func reply() async {
        guard canSend, canReply, case .thread(let id) = box, let page = source?.page else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        await run(.commentReply(.init(commentId: id, text: text)), origin: box, slot: "reply.\(id.rawValue)") { comment, here in
            self.drafts[self.draftKey("thread.\(id.rawValue)", page: page)] = nil
            guard here else { return }
            self.draft = ""
            self.seen[comment.id] = comment.messages.count
        }
    }

    /// Return in the box: a new comment, or a reply.
    func submit() async {
        if case .thread = box { await reply() } else { await send() }
    }

    /// Resolve: the thread closes and a note offers Undo for a while.
    func resolve() async {
        guard case .thread(let id) = box, boxThread?.state == .open else { return }
        await run(.commentResolve(.init(commentId: id)), origin: box, slot: "resolve.\(id.rawValue)") { _, here in
            if here {
                self.box = nil
                self.draft = ""
                if self.keyed != nil { self.targetRequest += 1 }
            }
            self.offerUndo(id)
        }
    }

    /// A resolved thread in the box: open again.
    func reopen() async {
        guard case .thread(let id) = box, boxThread?.state == .resolved else { return }
        await run(.commentReopen(.init(commentId: id)), origin: box, slot: "reopen.\(id.rawValue)") { _, here in if here { self.fieldRequest += 1 } }
    }

    /// The note's Undo: the comment just resolved is open again. Pressed while another command is in flight, it is done
    /// after that one.
    func undoResolve() async {
        guard let id = undo else { return }
        undoTask?.cancel()
        undo = nil
        await run(.commentReopen(.init(commentId: id)), origin: nil, slot: "reopen.\(id.rawValue)", queued: true) { _, _ in }
    }

    func dismissUndo() {
        undoTask?.cancel()
        undo = nil
    }

    private func offerUndo(_ id: Cockpit.CommentId) {
        undo = id
        undoTask?.cancel()
        undoTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled, let self, self.undo == id else { return }
            self.undo = nil
        }
    }

    /// Runs one command at a time. `origin` is the box the press was made in (nil: none); `done` hears whether that box is
    /// still the one open on the same page, so an answer never acts on a box opened since.
    private func run(_ command: Cockpit.Command, origin: Box?, slot: String, queued: Bool = false,
                     done: @escaping (Cockpit.CommentView, _ here: Bool) -> Void) async {
        if queued {
            while sending { await withCheckedContinuation { turnWaiters.append($0) } }
        } else {
            guard !sending else { return }
        }
        let page = source?.page
        sending = true
        failure = nil
        note = nil
        defer {
            sending = false
            let waiting = turnWaiters
            turnWaiters = []
            for waiter in waiting { waiter.resume() }
        }
        // A key is for resending the same failed command: any other command on a thread (a resolve, a reopen or a reply)
        // clears the resolve's and the reopen's of that thread, so Resolve, Reopen, Resolve is a new Resolve.
        if let dot = slot.firstIndex(of: "."), ["resolve", "reopen", "reply"].contains(String(slot[..<dot])) {
            let thread = slot[slot.index(after: dot)...]
            for other in ["resolve.\(thread)", "reopen.\(thread)"] where other != slot { keptKeys[other] = nil }
        }
        let previous = keptKeys.removeValue(forKey: slot)
        let key = previous.flatMap { $0.command == command ? $0.key : nil } ?? hub.actionKeys.fresh()
        let attempt = CommentCommandAttempt(command: command, key: key)
        func here() -> Bool { origin != nil && box == origin && source?.page == page }
        do {
            let result = try await hub.send(attempt.command, key: attempt.key)
            if let comment = result?.comment {
                merge(comment)
                done(comment, here())
            } else {
                // A newer hub's answer this app cannot read: the command was done; the page's comments say how.
                await load()
            }
        } catch {
            // In doubt (the hub may have it): the same press again is the same key.
            if Self.inDoubt(error) { keptKeys[slot] = attempt }
            let words = (error as? HubFailure)?.words(record: "comment") ?? "The hub cannot be reached."
            // Said where the person is looking: in the box the press was made in, else a note on the page.
            if here() { failure = words } else if source?.page == page { note = words }
            // The page shows what the hub has.
            await load()
        }
    }

    /// Whether a failure leaves it open that the hub did the command: only a plain refusal is certain.
    private static func inDoubt(_ error: Error) -> Bool {
        guard let failure = error as? HubFailure else { return true }
        switch failure {
        case .unreachable, .undecodable: return true
        case .http(let status, _): return status >= 500
        case .stepUp, .identityMismatch: return false
        }
    }

    /// A comment as a command's answer has it, put where the list keeps it: open first, newest first.
    private func merge(_ comment: Cockpit.CommentView) {
        guard comment.page == source?.page else { return }
        var next = threads.filter { $0.id != comment.id }
        next.append(comment)
        threads = next.sorted(by: CommentThreadWords.listOrder)
        markOpenThreadSeen()
    }
}

/// The words a thread is shown with.
enum CommentThreadWords {
    /// What a comment on words that changed says, and the words it was made on.
    static func changedWords(_ thread: Cockpit.CommentView) -> (says: String, quote: String)? {
        guard thread.wordsChanged, case .words(let target) = thread.target else { return nil }
        return ("The words this comment was made on have changed.", target.words.quote)
    }

    enum State: Equatable, Sendable {
        case waiting(for: String)
        case answered(by: String)
        /// The last message is the hub's own notice (a comment not delivered): neither an answer nor a wait.
        case notice
        case resolved
    }

    static func state(_ thread: Cockpit.CommentView) -> State {
        if thread.state == .resolved { return .resolved }
        if let last = thread.messages.last, last.author.kind == .agent {
            // The hub's own notice (a comment not delivered) is not an answer.
            return last.system == true ? .notice : .answered(by: last.author.name)
        }
        return .waiting(for: thread.recipient.name)
    }

    /// An item's kind in a word, as its badge says.
    static func type(_ kind: Cockpit.CommentItemKind) -> String {
        switch kind {
        case .deal: "Deal"
        case .task: "Task"
        case .decision: "Decision"
        case .draft: "Draft"
        case .step: "Step"
        case .chart: "Chart"
        case .pull: "Pull request"
        case .briefLine: "Line"
        case .lane: "Lane"
        case .check: "Check"
        case .blocker: "Blocker"
        case .unknown: "Item"
        }
    }

    /// What a comment points at: "Words in Forecast vs goal", "Deal · Brightmoor Retail", "Section · Funnel".
    static func what(_ thread: Cockpit.CommentView) -> String {
        switch thread.target {
        case .item(let target): "\(type(target.item.kind)) \u{B7} \(target.item.label)"
        case .words(let target): "Words in \(target.item.label)"
        case .section(let target): "Section \u{B7} \(target.label)"
        }
    }

    /// The target of a thread whose spot the page does not show (any more): named as the comment names it.
    static func spot(_ thread: Cockpit.CommentView) -> CommentSpot {
        switch thread.target {
        case .item(let target): CommentSpot(kind: .item(target.item), type: type(target.item.kind), owner: nil)
        case .words(let target): CommentSpot(kind: .item(target.item), type: type(target.item.kind), owner: nil)
        case .section(let target): CommentSpot(kind: .section(id: target.sectionId, label: target.label), type: "Section", owner: nil)
        }
    }

    /// When a message came: "now", "4 min", else its time on the hub's clock ("07:45").
    static func when(_ at: Cockpit.Timestamp, now: Date) -> String {
        guard let date = date(at) else { return "" }
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60)) min" }
        return Clock.hourMinute(at) ?? ""
    }

    /// "Manager answered · 2 messages", "Sent to Sender", "Resolved · 4 messages".
    static func line(_ thread: Cockpit.CommentView) -> String {
        let count = thread.messages.count
        let messages = "\(count) \(count == 1 ? "message" : "messages")"
        switch state(thread) {
        case .resolved: return "Resolved \u{B7} \(messages)"
        case .answered(let name): return "\(name) answered \u{B7} \(messages)"
        case .notice: return "Notice \u{B7} \(messages)"
        case .waiting(let name): return "Sent to \(name)"
        }
    }

    /// The hub's order: open before resolved, newest first within each.
    static func listOrder(_ a: Cockpit.CommentView, _ b: Cockpit.CommentView) -> Bool {
        if a.state != b.state { return a.state == .open }
        return (date(a.at) ?? .distantPast) > (date(b.at) ?? .distantPast)
    }

    /// A timestamp as the hub writes it (RFC 3339, with or without fractions of a second).
    static func date(_ at: Cockpit.Timestamp) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: at.rawValue) ?? ISO8601DateFormatter().date(from: at.rawValue)
    }
}
