import Foundation
import Observation

@MainActor @Observable
final class QueueModel {
    private let hub: any Hub
    private(set) var view: Cockpit.DecisionQueueView?
    private(set) var failure: String?
    private var details: [Cockpit.DecisionId: Cockpit.DecisionView] = [:]
    private(set) var offersReadAt: Date?
    var nextFocus: Cockpit.DecisionId?

    struct Group: Identifiable {
        enum Kind: String, CaseIterable {
            case decisions, tasks, later

            var title: String {
                switch self {
                case .decisions: "Decisions"
                case .tasks: "Only you can do"
                case .later: "Later"
                }
            }

            func contains(_ item: Cockpit.QueueItem) -> Bool {
                if item.laterUntil != nil { return self == .later }
                return self == (item.need == .task ? .tasks : .decisions)
            }
        }

        let kind: Kind
        let items: [Cockpit.QueueItem]
        var id: Kind { kind }
        var count: Int { items.count }
    }

    init(hub: any Hub) {
        self.hub = hub
    }

    func load() async {
        let requestedAt = Date.now
        do {
            let loaded = try await hub.read(Cockpit.DecisionQueueView.self, "/decisions")
            let active = loaded.items.filter { $0.state == .open && $0.laterUntil == nil && $0.canDecide }
            #if os(macOS)
            // Only tasks need their detailed Later offers. Decisions carry their inline label on the row.
            let ids = active.filter { $0.need == .task && $0.letterDelivery == nil }.map(\.id)
            #else
            let ids = active.map(\.id)
            #endif
            details = await DecisionModel.readDetails(for: ids, hub: hub)
            view = loaded
            offersReadAt = hub.now(at: requestedAt) ?? requestedAt
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    func laterRefreshAt(in zone: TimeZone) -> Date? {
        guard let offersReadAt else { return nil }
        let instants = details.values.filter { $0.need == .task && DecisionModel.offersLater($0) }
            .flatMap { ($0.laterChoices ?? []).map(\.until) }
        return Clock.laterRefreshAt(instants, now: offersReadAt, zone: zone)
    }

    var items: [Cockpit.QueueItem] { view?.items ?? [] }
    var openCount: Int { Int(view?.open ?? 0) }
    var showsGroupHeadings: Bool { groups.count > 1 }

    var groups: [Group] {
        Group.Kind.allCases.compactMap { kind in
            let rows = items.filter(kind.contains)
            return rows.isEmpty ? nil : Group(kind: kind, items: rows)
        }
    }

    func detail(for id: Cockpit.DecisionId) -> Cockpit.DecisionView? { details[id] }

    func approveLabel(for id: Cockpit.DecisionId) -> String {
        #if os(macOS)
        guard let row = items.first(where: { $0.id == id }), row.letterDelivery == nil,
              row.state == .open, row.laterUntil == nil, row.canDecide else { return "" }
        if let label = row.approveLabel { return label }
        #endif
        guard let detail = details[id] else { return "" }
        return DecisionModel.inlineLabel(for: detail)
    }

    func focusAfterLater(_ id: Cockpit.DecisionId, formerPosition: Int) {
        let active = items.filter { $0.state == .open && $0.laterUntil == nil && $0.id != id }
        nextFocus = active.dropFirst(max(0, formerPosition - 1)).first?.id ?? active.first?.id
    }

}

@MainActor @Observable
final class DecisionModel {
    enum Section: Hashable, Sendable { case context, examples, filed(Int), proof, numbers, scenarios, suggestion, nextSteps }
    enum Action: Hashable, Sendable { case approve, decline, change, undo }

    let id: Cockpit.DecisionId
    let questions: DecisionQuestionsModel
    private(set) var offersReadAt: Date?
    private let hub: any Hub
    private(set) var view: Cockpit.DecisionView?
    private var readFailure: String?
    #if os(macOS)
    private let outbox: LetterOutbox
    private var letterAcceptance = 0
    private(set) var letterReview: LetterReview?
    private var supersededLetter: LetterReview?
    private var supersededApproval = false
    private var letterRemoved = false
    private var coverage: [ClosedRange<CGFloat>] = []
    private var readingSize: CGSize = .zero
    private var readingViewport: CGSize = .zero
    private(set) var approvalWarning: LetterReview.DeliveryWindow?
    var inspectsLetter = false {
        didSet { if inspectsLetter != oldValue { showLetterVisibility(nil) } }
    }
    private var letterStoreError: String?
    var previousDeliveryWindow: Date? { outbox.deliveryWindow }
    private(set) var didReadLetter = false
    private(set) var letterMessage: String?
    private(set) var waitingForFingerprint = false
    private(set) var letterSigningUnavailable = false

    var canRetryLetter: Bool {
        guard let entry = outbox[id] else { return false }
        guard let snapshot = letterReview?.snapshot, snapshot.fields == entry.snapshot else { return false }
        return !entry.acknowledged && !letterRemoved && supersededLetter == nil
            && view?.state == .open && canDecide && !letterExpired && entry.expiry > .now
    }

    var hasLetterSubmission: Bool { outbox[id] != nil }
    var canReviewReplacement: Bool { supersededLetter != nil && !hasLetterSubmission }

    var letterBlock: String? {
        guard let review = letterReview else { return nil }
        if letterRemoved {
            return hasLetterSubmission ? "This question is no longer available." : "This question is no longer available. Nothing was signed."
        }
        if supersededLetter != nil {
            return supersededApproval ? "Review the new draft." : "The letter changed. Nothing was signed. Review the new draft."
        }
        if view?.state == .expired || (view?.state == .open && letterExpired) {
            return "This question expired. Nothing was signed."
        }
        if let problem = review.problem { return problem.localizedDescription }
        if let letterStoreError { return letterStoreError }
        if view?.state == .open, view?.letterDelivery?.state != "open", view?.letterDelivery != nil {
            return "This version of Morndo cannot confirm that this letter is open for signing."
        }
        if view?.letterDelivery == nil { return "Morndo's server needs an update before you can sign here." }
        if !outbox.hasScope { return SignerError.letterSession.localizedDescription }
        if letterSigningUnavailable { return "Check the owner key in Settings → Letters before signing again." }
        if readError != nil { return "The current letter could not be checked. Try again when the server answers." }
        return nil
    }

    private var letterExpired: Bool {
        _ = letterClockTick
        guard let due = view?.dueAt.date else { return true }
        return due <= hubNow(at: .now)
    }

    var letterCanAnswer: Bool {
        view?.state == .open && canDecide && !letterExpired && !letterRemoved && supersededLetter == nil && !hasLetterSubmission
    }

    var letterCanSign: Bool {
        letterCanAnswer && letterReview?.snapshot != nil && letterBlock == nil
            && view?.letterDelivery?.state == "open" && didReadLetter && !inspectsLetter
    }

    var letterExpiry: Date? {
        guard view?.state == .open else { return view?.letterDelivery?.arrivalDeadline?.addingTimeInterval(1) }
        guard letterReview != nil else { return nil }
        return [view?.dueAt.date, outbox[id]?.expiry].compactMap { $0 }.min()
    }
    private(set) var letterClockTick = 0

    var letterDeliverableUntil: Date? {
        _ = letterClockTick
        return view?.letterDelivery?.liveArrivalDeadline(at: hubNow(at: .now))
    }

    func refreshLetterAtDeadline() async {
        guard let expiry = letterExpiry else { return }
        let delay = expiry.timeIntervalSince(hubNow(at: .now))
        if delay > 0 {
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
        }
        guard !Task.isCancelled else { return }
        letterClockTick += 1
        await load()
    }

    func showLetterVisibility(_ sample: LetterVisibility?) {
        guard let sample else {
            coverage = []
            didReadLetter = false
            readingSize = .zero
            readingViewport = .zero
            return
        }
        showLetterRange(sample.range, height: sample.size.height, width: sample.size.width, viewport: sample.viewport)
    }

    func showLetterRange(_ range: ClosedRange<CGFloat>?, height: CGFloat, width: CGFloat, viewport: CGSize? = nil) {
        guard height > 0, width > 0 else { return }
        let size = CGSize(width: width, height: height)
        let bounds = viewport ?? size
        // Layout conversion can vary by a fraction of a point during scrolling.
        // Clip each sample to its measured bounds, but only reset on a real layout change.
        if readingSize != size || abs(readingViewport.width - bounds.width) >= 0.5
            || abs(readingViewport.height - bounds.height) >= 0.5 {
            coverage = []
            didReadLetter = false
            readingSize = size
            readingViewport = bounds
        }
        guard !didReadLetter, let range, !inspectsLetter else { return }
        // Merge only touching ranges. Jumping straight to the end leaves a gap.
        var span = range
        coverage.removeAll { seen in
            guard seen.lowerBound <= span.upperBound + 0.5, span.lowerBound <= seen.upperBound + 0.5 else { return false }
            span = min(seen.lowerBound, span.lowerBound)...max(seen.upperBound, span.upperBound)
            return true
        }
        coverage.append(span)
        didReadLetter = span.lowerBound <= 0.5 && span.upperBound >= height - 0.5
    }

    func reviewReplacement() {
        guard canReviewReplacement, let next = supersededLetter else { return }
        letterReview = next
        supersededLetter = nil
        supersededApproval = false
        inspectsLetter = false
        showLetterVisibility(nil)
        letterMessage = nil
        letterSigningUnavailable = false
        letterEpoch += 1
    }

    private(set) var letterEpoch = 0
    #endif
    private var readError: HubFailure?
    private var actionError: HubFailure?
    var actionFailure: String? {
        #if os(macOS)
        if isLetter { return actionError?.letterWords }
        #endif
        return actionError?.words(record: "decision")
    }
    var actionRefusal: String? {
        if case .http(let status, let problem) = actionError,
           status == 404 || status == 409, let detail = problem?.detail, !detail.isEmpty {
            return detail
        }
        return actionFailure
    }
    private(set) var acting = false
    var failure: String? { actionFailure ?? readFailure }

    enum FailureKind: Equatable {
        case refused(status: Int)
        case uncertain
        case retryable
    }

    var readFailureKind: FailureKind? { Self.failureKind(readError, sending: false) }
    var commandFailureKind: FailureKind? { Self.failureKind(actionError, sending: true) }

    private static func failureKind(_ error: HubFailure?, sending: Bool) -> FailureKind? {
        switch error {
        case nil: return nil
        case .http(let status, _) where status == 404 || status == 409: return .refused(status: status)
        case .http(let status, _) where sending && (500...599).contains(status): return .uncertain
        case .unreachable where sending: return .uncertain
        default: return .retryable
        }
    }

    #if os(macOS)
    init(hub: any Hub, id: Cockpit.DecisionId, outbox: LetterOutbox = LetterOutbox()) {
        self.hub = hub
        self.outbox = outbox
        self.id = id
        questions = DecisionQuestionsModel(hub: hub, id: id, title: "")
    }
    #else
    init(hub: any Hub, id: Cockpit.DecisionId) {
        self.hub = hub
        self.id = id
        questions = DecisionQuestionsModel(hub: hub, id: id, title: "")
    }
    #endif

    var isLetter: Bool {
        #if os(macOS)
        letterReview != nil || view?.letterSummary != nil || view?.letterDelivery != nil
        #else
        false
        #endif
    }

    var page: Page { .decision(id) }

    func load() async {
        let requestedAt = Date.now
        do {
            #if os(macOS)
            let (loaded, review) = try await LetterReview.read(hub: hub, id: id)
            guard await accept(loaded, review: review) else { return }
            #else
            let loaded = try await hub.read(Cockpit.DecisionView.self, "/decisions/\(id)")
            view = loaded
            #endif
            offersReadAt = hubNow(at: requestedAt)
            questions.title = loaded.title
            readFailure = nil
            readError = nil
        } catch {
            readError = (error as? HubFailure) ?? .unreachable("decision read failed")
            if readError?.isNotFound == true {
                #if os(macOS)
                if isLetter { letterRemoved = true } else { view = nil }
                await discardPending()
                #else
                view = nil
                #endif
            }
            readFailure = (error as? HubFailure)?.words(record: "decision") ?? "The hub cannot be reached."
        }
    }

    func dismissFailure() { actionError = nil }

    /// A next step's "By when", judged by the hub's now: "Done 09:10", "Today, 17:00", "Tomorrow", "Wednesday", "20 Nov",
    /// "Overdue", or "After your answer" when it has no time yet.
    func dueWords(_ step: Cockpit.NextStep, now: Date, zone: TimeZone? = nil) -> String {
        if let done = step.doneAt { return "Done \(Clock.hourMinute(done, zone: zone) ?? "")" }
        guard let due = step.dueAt else { return "After your answer" }
        return Clock.dueWords(due, now: now, here: zone)
    }

    /// The hub's now as this device's clock reads `device`.
    func hubNow(at device: Date) -> Date { hub.now(at: device) ?? device }

    var title: String { view?.title ?? "" }
    var approveLabel: String {
        view.flatMap(Self.completionWord) ?? view?.approveLabel ?? "Approve"
    }

    var questionSubject: String { view?.need == .task ? "task" : "decision" }
    var changeLabel: String { isLetter || view?.need == .task || !options.isEmpty ? "Answer in my own words" : "Change something" }

    static func taskConsequence(_ text: String?) -> String? {
        guard let text, !text.isEmpty else { return nil }
        return "If you do nothing: \(text)"
    }

    var offersLater: Bool { view.map(Self.offersLater) ?? false }

    func laterRefreshAt(in zone: TimeZone) -> Date? {
        guard offersLater, let offersReadAt else { return nil }
        return Clock.laterRefreshAt((view?.laterChoices ?? []).map(\.until), now: offersReadAt, zone: zone)
    }

    static func offersLater(_ view: Cockpit.DecisionView) -> Bool {
        guard view.state == .open, view.laterUntil == nil, let choices = view.laterChoices else { return false }
        return !choices.isEmpty || view.laterDates != nil
    }
    var canDecide: Bool { view?.canDecide ?? false }
    var openLaneTarget: Page? {
        guard let view, view.state == .open else { return nil }
        return Self.laneTarget(canDecide: view.canDecide, laneId: view.laneId)
    }

    static func laneTarget(canDecide: Bool, laneId: Cockpit.LaneId?) -> Page? {
        guard !canDecide else { return nil }
        return laneId.map(Page.lane)
    }

    static func approvalLabels(for ids: [Cockpit.DecisionId], hub: any Hub) async -> [Cockpit.DecisionId: String] {
        let details = await readDetails(for: ids, hub: hub)
        return Dictionary(uniqueKeysWithValues: ids.map { id in
            (id, details[id].map(inlineLabel) ?? "")
        })
    }

    static func completionWord(for detail: Cockpit.DecisionView) -> String? {
        guard detail.need == .task, (detail.options ?? []).isEmpty else { return nil }
        return detail.doneLabel ?? "Done"
    }

    static func inlineLabel(for detail: Cockpit.DecisionView) -> String {
        #if os(macOS)
        guard detail.letter == nil, detail.letterDelivery == nil else { return "" }
        #endif
        if let word = completionWord(for: detail) { return word }
        return (detail.blocks ?? []).isEmpty ? detail.approveLabel : ""
    }

    static func readDetails(for ids: [Cockpit.DecisionId], hub: any Hub) async -> [Cockpit.DecisionId: Cockpit.DecisionView] {
        await withTaskGroup(of: (Cockpit.DecisionId, Cockpit.DecisionView?).self) { group in
            for id in ids {
                group.addTask { (id, try? await hub.read(Cockpit.DecisionView.self, "/decisions/\(id)")) }
            }
            var details: [Cockpit.DecisionId: Cockpit.DecisionView] = [:]
            for await (id, detail) in group { details[id] = detail }
            return details
        }
    }
    /// Where a reader who may not decide is told who does: the hub's own sentence.
    var whoDecides: String { view?.whyYours ?? "Someone else decides this." }
    var breadcrumb: [String] {
        #if os(macOS)
        if let letterReview {
            let subject = letterReview.words.subject
            return ["Decide", subject.isEmpty ? "Letter" : subject]
        }
        #endif
        return ["Decide", view?.shortTitle ?? "Decision"]
    }

    var stateWord: String {
        guard let view else { return "" }
        #if os(macOS)
        if isLetter {
            if view.state == .open && letterExpired { return "Expired" }
            return LetterDeliveryWords.title(view.letterDelivery, state: view.state) ?? "Open"
        }
        #endif
        return switch view.state {
        case .open: "Open"
        case .answered: view.doneNote.isEmpty ? "Answered" : view.doneNote
        case .approved: "Approved"
        case .declined: "Declined"
        case .expired: "Expired"
        case .unknown(let value): value.capitalized
        }
    }

    /// The sections this decision has, in the order the page shows them.
    var sections: [Section] { view.map(Self.sections(of:)) ?? [] }

    var examples: [Cockpit.DecisionBlock] { view?.blocks ?? [] }

    nonisolated static func sections(of view: Cockpit.DecisionView) -> [Section] {
        var found: [Section] = []
        if view.context != nil { found.append(.context) }
        let filed = view.sections ?? []
        let hasNumbers = !view.numbers.isEmpty
        if hasNumbers && !filed.isEmpty { found.append(.numbers) }
        let hasExamples = view.blocks?.isEmpty == false
        let consequence = view.need == .task ? filed.lastIndex(where: { $0.title == "If you do nothing" }) : nil
        if hasExamples && consequence == nil { found.append(.examples) }
        for index in filed.indices {
            if hasExamples && index == consequence { found.append(.examples) }
            found.append(.filed(index))
        }
        // A development decision's proof (tests, a fresh review, the staging run, checks), from the decision's own data.
        if let proof = view.proof, !proof.items.isEmpty || !proof.meta.isEmpty || proof.unchecked != nil { found.append(.proof) }
        if hasNumbers && filed.isEmpty { found.append(.numbers) }
        if view.opportunity != nil || view.risk != nil { found.append(.scenarios) }
        if view.suggestion != nil { found.append(.suggestion) }
        if !view.nextSteps.isEmpty { found.append(.nextSteps) }
        return found
    }

    /// A part of a proof's line that the page sets in the monospaced face, as the mock-up does: a reference ("#412") or a
    /// change's size ("9 files, +312 −87").
    nonisolated static func proofPartIsCode(_ part: String) -> Bool {
        part.trimmingCharacters(in: .whitespaces).wholeMatch(of: /#\d+/) != nil || part.firstMatch(of: /\+\d+\s*[\x{2212}-]\d+/) != nil
    }

    var options: [Cockpit.DecisionOption] {
        guard !isLetter, let view, view.state == .open, view.canDecide else { return [] }
        return view.options ?? []
    }

    var showsBar: Bool {
        if isLetter { return true }
        switch view?.state {
        case .open, .approved, .declined: return true
        case .answered: return actions.contains(.undo)
        default: return false
        }
    }

    var showsQuestions: Bool { view?.state == .open || view?.state == .answered }

    var actions: [Action] {
        guard !isLetter, let view else { return [] }
        if view.state == .answered { return view.canUndo == true ? [.undo] : [] }
        guard view.canDecide else { return [] }
        switch view.state {
        case .open:
            if view.need == .task { return options.isEmpty ? [.approve, .change] : [.change] }
            if !options.isEmpty || approveLabel.isEmpty { return [.change] }
            return view.topicId == "owner-asks" ? [.approve, .change] : [.approve, .decline, .change]
        case .approved, .declined: return [.undo]
        default: return []
        }
    }

    func choose(_ option: Cockpit.DecisionOption) async {
        guard options.contains(where: { $0.key == option.key }) else { return }
        await run(.decisionChoose(.init(decisionId: id, option: option.key)))
    }

    func approve() async {
        guard !isLetter else { return }
        if view?.need == .task { await completeTask() }
        else { await run(.decisionApprove(.init(decisionId: id))) }
    }

    func completeTask() async {
        guard !isLetter, let view, view.canDecide, view.state == .open, let word = Self.completionWord(for: view) else { return }
        await run(.decisionChange(.init(decisionId: id, text: word)))
    }

    func putLater(_ choice: Cockpit.LaterChoice) async -> Bool {
        await run(.decisionLater(.init(choice: choice, decisionId: id)))
    }

    func bringBack() async { await run(.decisionBringBack(.init(decisionId: id))) }
    func decline() async { await run(.decisionDecline(.init(decisionId: id))) }
    func undo() async { await run(.decisionUndo(.init(decisionId: id))) }

    #if os(macOS)
    private func accept(_ loaded: Cockpit.DecisionView, review: LetterReview?) async -> Bool {
        letterAcceptance += 1
        let acceptance = letterAcceptance
        let wasOpen = view?.state == .open
        view = loaded
        letterRemoved = letterReview != nil && review == nil && loaded.letterSummary == nil
        if review != nil || loaded.letterSummary != nil || loaded.letterDelivery != nil {
            if outbox.hasScope {
                do {
                    try await outbox.prepare()
                    guard acceptance == letterAcceptance else { return false }
                    if let until = loaded.letterDelivery?.liveArrivalDeadline(at: hubNow(at: .now)) {
                        try await outbox.noteDeliveryWindow(until)
                    }
                    guard acceptance == letterAcceptance else { return false }
                    letterStoreError = nil
                } catch SignerError.unprovisioned {
                    guard acceptance == letterAcceptance else { return false }
                    letterSigningUnavailable = true
                    letterStoreError = SignerError.unprovisioned.localizedDescription
                } catch {
                    guard acceptance == letterAcceptance else { return false }
                    letterStoreError = "Morndo can’t open its saved approvals right now."
                }
            }
        }
        let pending = outbox[id]
        if let pending {
            if loaded.state != .open || loaded.letterDelivery?.state != "open" {
                await discardPending()
                guard acceptance == letterAcceptance else { return false }
            } else if review?.snapshot?.fields != pending.snapshot {
                await discardPending()
                guard acceptance == letterAcceptance else { return false }
                supersededApproval = true
                letterMessage = "The letter changed. The previous approval can’t be retried."
                showLetterVisibility(nil)
            }
        }
        if let review {
            if let frozen = letterReview {
                if !frozen.matches(review) { supersededLetter = review }
                if wasOpen && loaded.state != .open && pending == nil && !acting {
                    if loaded.letterDelivery?.reason == "unanswered" || loaded.state == .expired {
                        letterMessage = ReviewEnded.expired.rawValue
                    } else {
                        letterMessage = "This question has already been answered."
                    }
                }
            } else {
                letterReview = review
            }
        } else if loaded.letterSummary != nil {
            letterReview = nil
            supersededLetter = nil
            supersededApproval = false
        }
        return true
    }

    private func discardPending() async {
        guard let key = outbox[id]?.key else { return }
        do { try await outbox.save(nil, id: id, replacing: key) }
        catch { letterStoreError = "Morndo can’t clear the saved approval right now." }
    }

    private enum ReviewEnded: String, LocalizedError {
        case missing = "This question is no longer available. Nothing was signed."
        case answered = "This question was answered elsewhere. Nothing was signed."
        case expired = "This question expired. Nothing was signed."
        case changed = "The letter changed. Nothing was signed. Review the new draft."
        case unreadable = "The current letter could not be checked. Nothing was signed."

        var errorDescription: String? { rawValue }
    }

    private func currentLetter(matching frozen: LetterReview) async throws -> LetterSnapshot {
        let loaded: Cockpit.DecisionView
        let review: LetterReview?
        do {
            (loaded, review) = try await LetterReview.read(hub: hub, id: id)
        } catch let error as HubFailure where error.isNotFound {
            letterRemoved = true
            await discardPending()
            throw ReviewEnded.missing
        } catch {
            throw ReviewEnded.unreadable
        }
        try Task.checkCancellation()
        guard loaded.id == id, supersededLetter == nil else { throw ReviewEnded.changed }
        guard !letterRemoved else { throw ReviewEnded.missing }
        if view?.state != .open { throw ReviewEnded.answered }
        guard await accept(loaded, review: review) else { throw ReviewEnded.changed }
        if loaded.letterDelivery?.reason == "unanswered" || loaded.state == .expired { throw ReviewEnded.expired }
        guard loaded.state == .open, loaded.canDecide else { throw ReviewEnded.answered }
        guard !letterExpired else { throw ReviewEnded.expired }
        guard loaded.letterDelivery?.state == "open", let review, frozen.matches(review),
              let snapshot = review.snapshot, loaded.options?.contains(where: { $0.key == "A" }) == true else {
            throw ReviewEnded.changed
        }
        return snapshot
    }

    func signLetter(with owner: OwnerKey, acknowledging warning: LetterReview.DeliveryWindow? = nil, isViewing: () -> Bool = { true }) async {
        guard !acting, letterCanSign, let frozen = letterReview, let snapshot = frozen.snapshot,
              let scope = outbox.scope else { return }
        acting = true
        approvalWarning = nil
        letterMessage = nil
        defer { acting = false; waitingForFingerprint = false }
        do {
            try await outbox.prepare()
            guard outbox.scope == scope else { throw CancellationError() }
            let partner = try owner.partner(for: snapshot.letter)
            let ownerPublicKey = try owner.publicKey()
            let window = try await LetterReview.recentDeliveryWindow(hub: hub, at: hubNow(at: .now))
            guard outbox.scope == scope else { throw CancellationError() }
            try await outbox.replaceDeliveryWindow(window?.until)
            guard outbox.scope == scope else { throw CancellationError() }
            if let window, warning != window {
                approvalWarning = window
                return
            }
            guard isViewing(), letterCanSign, outbox.scope == scope else { return }
            waitingForFingerprint = true
            let approval = try await snapshot.sign(with: owner) {
                guard isViewing(), self.outbox.scope == scope else { throw CancellationError() }
                let current = try await self.currentLetter(matching: frozen)
                guard isViewing(), self.outbox.scope == scope else { throw CancellationError() }
                guard try owner.publicKey() == ownerPublicKey, try owner.partner(for: current.letter) == partner else {
                    throw SignerError.keyChanged
                }
                return current
            }
            guard outbox.scope == scope else { throw CancellationError() }
            let proof = try JSONDecoder().decode(Cockpit.LetterApproval.self, from: JSONEncoder().encode(approval))
            let command = Cockpit.Command.decisionChoose(.init(decisionId: id, letterApproval: proof, option: "A"))
            waitingForFingerprint = false
            let entry = LetterOutbox.Entry(command: command, key: hub.actionKeys.fresh(), expiresAt: approval.expiresAt,
                                           snapshot: snapshot.fields, ownerPublicKey: ownerPublicKey, partner: partner)
            try await outbox.save(entry, id: id)
            guard isViewing(), outbox.scope == scope else {
                await discardPending()
                throw CancellationError()
            }
            guard supersededLetter == nil, !letterRemoved, !letterExpired,
                  view?.state == .open, view?.letterDelivery?.state == "open" else {
                await discardPending()
                throw ReviewEnded.changed
            }
            if await sendLetter(entry) { await retryValidated(entry, with: owner) }
        } catch is CancellationError {
            letterMessage = SignerError.cancelled.localizedDescription
        } catch let error as SignerError {
            letterMessage = error == .changed ? ReviewEnded.changed.rawValue : error.localizedDescription
            letterSigningUnavailable = [.noKey, .keyLost, .noTouchID, .noEnclave, .notEnrolled, .unprovisioned].contains(error)
        } catch let failure as HubFailure {
            letterMessage = failure.letterWords
        } catch {
            letterMessage = (error as? ReviewEnded)?.rawValue ?? "Morndo couldn't sign this letter."
        }
    }

    func dismissApprovalWarning() { approvalWarning = nil }

    func retryLetter(with owner: OwnerKey) async {
        guard !acting, canRetryLetter, let entry = outbox[id] else { return }
        acting = true
        defer { acting = false }
        await retryValidated(entry, with: owner)
    }

    private func retryValidated(_ entry: LetterOutbox.Entry, with owner: OwnerKey) async {
        guard canRetryLetter, let frozen = letterReview, frozen.snapshot?.fields == entry.snapshot else { return }
        do {
            let current = try await currentLetter(matching: frozen)
            guard outbox[id]?.key == entry.key, entry.expiry > .now, current.fields == entry.snapshot else { return }
            guard try owner.publicKey() == entry.ownerPublicKey, try owner.partner(for: current.letter) == entry.partner else {
                throw SignerError.keyChanged
            }
            await sendLetter(entry)
        } catch ReviewEnded.unreadable {
            letterMessage = "Morndo couldn’t check the current letter. Try the same approval again when the server answers."
        } catch {
            await discardPending()
            letterMessage = "The letter or its confirmed partner changed. The previous approval can’t be retried."
        }
    }

    @discardableResult private func sendLetter(_ entry: LetterOutbox.Entry) async -> Bool {
        var replyLost = false
        guard outbox[id]?.key == entry.key, entry.expiry > .now else { return false }
        do {
            try await hub.send(entry.command, key: entry.key)
            if outbox[id]?.key == entry.key {
                var acknowledged = entry
                acknowledged.acknowledged = true
                try await outbox.save(acknowledged, id: id, replacing: entry.key)
            }
            letterMessage = nil
        } catch let failure as HubFailure {
            guard outbox[id]?.key == entry.key else { return false }
            switch failure {
            case .unreachable, .undecodable, .http(500...599, _):
                replyLost = true
                letterMessage = "The server's reply was lost. Try the same approval again."
            case .stepUp, .http(429, _):
                // Wait for the owner's next press after a passkey refusal or a rate limit.
                letterMessage = failure.letterWords
            default:
                await discardPending()
                letterMessage = failure.letterWords
            }
        } catch {
            letterMessage = "Morndo couldn’t save the confirmation. It is checking the letter’s status."
        }
        await load()
        if outbox[id] == nil, view?.letterDelivery?.state != "open" { letterMessage = nil }
        return replyLost && canRetryLetter
    }

    func doNotSendLetter() async {
        guard letterCanAnswer, view?.options?.contains(where: { $0.key == "B" }) == true else { return }
        await run(.decisionChoose(.init(decisionId: id, option: "B")))
    }

    #endif

    @discardableResult private func run(_ command: Cockpit.Command) async -> Bool {
        guard !acting else { return false }
        acting = true
        defer { acting = false }
        actionError = nil
        do {
            try await hub.send(command)
        } catch {
            actionError = (error as? HubFailure) ?? .unreachable("decision command failed")
        }
        await load()
        return actionError == nil
    }
}

extension Cockpit.DecisionSide {
    var figure: Cockpit.DecisionFigure? {
        switch self {
        case .text(let item): item.figure
        case .picture(let item): item.figure
        case .unknown: nil
        }
    }
}

extension Cockpit.DecisionFigure {
    func label(for side: String) -> String {
        [side, value, note].compactMap { $0 }.joined(separator: ", ")
    }
}

enum DecisionLinks {
    static func allows(_ url: URL) -> Bool {
        #if os(macOS)
        if LinkPlace.parse(url: url) != nil { return true }
        #endif
        return url.scheme?.lowercased() == "https" && url.host?.isEmpty == false
    }

    static func attributed(_ words: String) -> AttributedString {
        var text = LaneMarkdownParser.inline(words)
        let blocked = text.runs.compactMap { run in
            run.link.map { allows($0) } == false ? run.range : nil
        }
        for range in blocked { text[range].link = nil }
        return text
    }
}
