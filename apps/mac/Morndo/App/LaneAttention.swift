import AppKit
import UserNotifications

enum AttentionLedger {
    static let authorizationOptions: UNAuthorizationOptions = [.alert, .badge]

    static func dockBadge(count: Int, isolated: Bool, signedIn: Bool) -> (label: String?, requestsPermission: Bool) {
        (count > 0 ? String(count) : nil, count > 0 && !isolated && signedIn)
    }

    static func laneNotices(_ waiting: [AppModel.Module: Set<String>], module: AppModel.Module, lanes: Set<String>,
                            isolated: Bool, signedIn: Bool)
        -> (waiting: [AppModel.Module: Set<String>], removed: Set<String>, added: Set<String>) {
        let current = signedIn ? lanes : []
        let next = kept(waiting, module: module, lanes: current)
        guard !isolated else { return (next, [], []) }
        let previous = waiting[module, default: []]
        let dropped = waiting.filter { $0.key != module }.values.flatMap { $0 }
        return (next, previous.subtracting(current).union(dropped), current.subtracting(previous))
    }

    /// Counts for the module on screen. Other modules are not refreshed, so their old counts do not stay.
    static func kept(_ waiting: [AppModel.Module: Set<String>], module: AppModel.Module, lanes: Set<String>) -> [AppModel.Module: Set<String>] {
        var next = waiting.filter { $0.key == module }
        next[module] = lanes
        return next
    }
}

@MainActor final class LaneAttention: NSObject, UNUserNotificationCenterDelegate {
    struct Delivery {
        var add: @MainActor (UNNotificationRequest) async -> Void
        var removePending: @MainActor ([String]) -> Void
        var removeDelivered: @MainActor ([String]) -> Void

        static let system = Self(
            add: { try? await UNUserNotificationCenter.current().add($0) },
            removePending: { UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: $0) },
            removeDelivered: { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: $0) }
        )
    }

    private var waiting: [AppModel.Module: Set<String>] = [:]
    private weak var model: AppModel?
    private var permission: Task<Bool, Never>?
    private var dockPermissionRefreshQueued = false
    private let store: any SettingsStore
    private let authorize: @MainActor (UNAuthorizationOptions) async -> Bool
    private let delivery: Delivery
    private let windowInFront: @MainActor () -> Bool
    private let activate: @MainActor () -> Void
    private lazy var questions = QuestionAttention(saved: store.string(for: .questionNotices))
    private var deferredQuestions: Set<String> = []
    private(set) var questionQueueRead: Task<Void, Never>?
    private var questionQueueRevision = 0
    var showWindow: (() -> Void)?

    init(store: any SettingsStore = DefaultsStore(),
         authorize: @escaping @MainActor (UNAuthorizationOptions) async -> Bool = { options in
             (try? await UNUserNotificationCenter.current().requestAuthorization(options: options)) == true
         }, delivery: Delivery = .system, windowInFront: @escaping @MainActor () -> Bool = {
             NSApp?.isActive == true && NSApp?.keyWindow?.isVisible == true
         },
         activate: @escaping @MainActor () -> Void = { NSApp?.activate() }) {
        self.store = store
        self.authorize = authorize
        self.delivery = delivery
        self.windowInFront = windowInFront
        self.activate = activate
        super.init()
    }

    /// The notification delegate has to be in place before launch finishes, or a click that opens the app is missed.
    func prepare(_ model: AppModel) {
        UNUserNotificationCenter.current().delegate = self
        observe(model)
    }

    func observe(_ model: AppModel) {
        self.model = model
        model.onLaneAttentionChange = { [weak self, weak model] in
            if let model { self?.updateLanes(model) }
        }
        model.onBriefAttentionChange = { [weak self, weak model] in
            if let model { self?.updateBrief(model) }
        }
        model.onQuestionAttentionChange = { [weak self, weak model] in
            guard let model else { return }
            if !model.signedIn { self?.updateLanes(model) }
            self?.updateQuestions(model)
        }
        model.onQuestionQueueInvalidated = { [weak self] in self?.invalidateQuestionQueue($0) }
        if model.options.defaultsSuite == nil {
            model.onQuestionSessionEnded = { [weak self] origin in
                self?.clearQuestionNotices { URL(string: $0).flatMap(HubOrigin.init) == origin }
            }
        }
    }

    private func updateLanes(_ model: AppModel) {
        let module = model.module
        let lanes = model.waitingLanes
        let keys = Set(lanes.map { key(module, $0.id) })
        let change = AttentionLedger.laneNotices(waiting, module: module, lanes: keys,
                                                 isolated: model.options.defaultsSuite != nil, signedIn: model.signedIn)
        waiting = change.waiting
        updateDock(model)

        guard !change.removed.isEmpty || !change.added.isEmpty else { return }
        if !change.removed.isEmpty { delivery.removeDelivered(Array(change.removed)) }
        guard !change.added.isEmpty else { return }
        let permission = requestPermission()
        guard !windowInFront() else { return }
        Task {
            guard await permission.value, !windowInFront() else { return }
            for lane in lanes {
                let id = key(module, lane.id)
                guard model.signedIn, change.added.contains(id), waiting[module, default: []].contains(id) else { continue }
                let content = UNMutableNotificationContent()
                content.title = "Lane waiting for you"
                content.body = LaneApproval.label(lane.title)
                content.userInfo = ["morndoLane": lane.id.rawValue, "morndoModule": module.rawValue]
                await delivery.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
                if !model.signedIn || !waiting[module, default: []].contains(id) {
                    delivery.removeDelivered([id])
                }
            }
        }
    }

    private func updateDock(_ model: AppModel) {
        let badge = dockBadge(model)
        NSApp?.dockTile.badgeLabel = badge.label
        guard badge.requestsPermission, !dockPermissionRefreshQueued else { return }
        dockPermissionRefreshQueued = true
        let permission = requestPermission()
        Task { [weak self, weak model] in
            _ = await permission.value
            guard let self, let model else { return }
            // Authorization may have enabled badges since the label was first set.
            NSApp?.dockTile.badgeLabel = self.dockBadge(model).label
        }
    }

    private func dockBadge(_ model: AppModel) -> (label: String?, requestsPermission: Bool) {
        let count = QuestionAttention.badgeCount(lanes: Set(model.waitingLanes.map(\.id)), rows: model.attentionDecisions ?? [])
        return AttentionLedger.dockBadge(count: count, isolated: model.options.defaultsSuite != nil, signedIn: model.signedIn)
    }

    private func requestPermission() -> Task<Bool, Never> {
        if let permission { return permission }
        let request = Task { [authorize] in await authorize(AttentionLedger.authorizationOptions) }
        permission = request
        return request
    }

    private func allowsQuestions(_ model: AppModel) -> Bool {
        QuestionAttention.enabled(isolated: model.options.defaultsSuite != nil, signedIn: model.signInState == .signedIn)
    }

    private func invalidateQuestionQueue(_ id: Cockpit.DecisionId?) {
        questionQueueRevision &+= 1
        if let id {
            deferredQuestions.remove(QuestionAttention.identity(id))
        } else {
            deferredQuestions.removeAll()
            questionQueueRead?.cancel()
            questionQueueRead = nil
        }
    }

    private func updateQuestions(_ model: AppModel) {
        updateDock(model)
        guard model.options.defaultsSuite == nil, let address = model.briefNoticeAddress else { return }
        guard model.signedIn else {
            clearQuestionNotices { $0 == address }
            return
        }
        guard let rows = model.attentionDecisions else { return }
        let missing = questions.missing(address: address, rows: rows)
        let firstMeeting = !questions.hasMet(address: address)
        if !firstMeeting { applyQuestions(model, address: address, rows: rows, deferred: missing) }
        guard firstMeeting || !missing.isSubset(of: deferredQuestions), questionQueueRead == nil else { return }

        // The brief omits Later. Check the full queue when seeding a hub or when a remembered row disappears.
        let hub = model.hub
        questionQueueRead = Task { [weak self, weak model] in
            defer { if !Task.isCancelled { self?.questionQueueRead = nil } }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
                guard let self, let model, self.allowsQuestions(model), model.briefNoticeAddress == address,
                      let snapshot = model.attentionDecisions else { return }
                let revision = self.questionQueueRevision
                let queue = try? await hub.read(Cockpit.DecisionQueueView.self, "/decisions")
                guard !Task.isCancelled, self.allowsQuestions(model), model.briefNoticeAddress == address,
                      let rows = model.attentionDecisions else { return }
                // Queue events and brief changes during the read can change which missing rows are still open.
                guard revision == self.questionQueueRevision, snapshot == rows else { continue }
                if let queue {
                    self.deferredQuestions = Set(queue.items
                        .filter { $0.state == .open && $0.canDecide && $0.need != .task && $0.laterUntil != nil }
                        .map { QuestionAttention.identity($0.id) })
                    self.applyQuestions(model, address: address, rows: rows, deferred: self.deferredQuestions)
                }
                return
            }
        }
    }

    private func applyQuestions(_ model: AppModel, address: String, rows: [Cockpit.BriefDecision], deferred: Set<String>) {
        let previous = questions
        let change = questions.update(address: address, rows: rows, page: model.page, front: windowInFront(), deferred: deferred)
        if questions != previous { store.set(questions.saved, for: .questionNotices) }
        removeQuestions(change.removed)
        guard !change.notices.isEmpty else { return }
        let permission = requestPermission()
        let module = model.module.rawValue
        Task {
            guard await permission.value else { return }
            for notice in change.notices {
                guard allowsQuestions(model), !windowInFront(), model.briefNoticeAddress == address,
                      model.attentionDecisions != nil,
                      questions.contains(noticeID: notice.id, address: address) else { continue }
                let content = UNMutableNotificationContent()
                content.title = notice.title
                content.body = notice.body
                var info = ["morndoQuestionAddress": address, "morndoQuestionModule": module]
                if case .decision(let id) = notice.page { info["morndoQuestionDecision"] = id.rawValue }
                content.userInfo = info
                await delivery.add(UNNotificationRequest(identifier: notice.id, content: content, trigger: nil))
                if !questions.contains(noticeID: notice.id, address: address) { removeQuestions([notice.id]) }
            }
        }
    }

    private func clearQuestionNotices(matching matches: (String) -> Bool) {
        let removed = questions.dismissNotices(matching: matches)
        guard !removed.isEmpty else { return }
        store.set(questions.saved, for: .questionNotices)
        removeQuestions(removed)
    }

    private func removeQuestions(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        delivery.removePending(Array(ids))
        delivery.removeDelivered(Array(ids))
    }

    private func updateBrief(_ model: AppModel) {
        guard model.options.defaultsSuite == nil, model.signedIn,
              let edition = model.brief.view?.written, let address = model.briefNoticeAddress,
              briefTitle(model, edition: edition, address: address) != nil else { return }
        let permission = requestPermission()
        Task {
            guard await permission.value, model.signedIn, model.briefNoticeAddress == address,
                  model.brief.view?.written?.slot == edition.slot,
                  let title = briefTitle(model, edition: edition, address: address) else { return }
            var posted = briefNotices()
            posted[address] = edition.slot
            if let data = try? JSONEncoder().encode(posted) {
                store.set(String(decoding: data, as: UTF8.self), for: .briefNotices)
            }
            let content = UNMutableNotificationContent()
            content.title = title
            content.userInfo = ["morndoBriefModule": model.module.rawValue]
            let id = "brief/\(address)/\(edition.slot)"
            await delivery.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
    }

    private func briefNotices() -> [String: String] {
        let data = Data((store.string(for: .briefNotices) ?? "").utf8)
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    private func briefTitle(_ model: AppModel, edition: Cockpit.WrittenBrief, address: String) -> String? {
        guard let now = model.brief.hubTime(at: Date()) else { return nil }
        return ScheduledBriefWords.notice(edition, now: now, front: windowInFront() && model.page == .brief,
                                          last: briefNotices()[address])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        let info = notification.request.content.userInfo
        if info["morndoQuestionAddress"] != nil || info["morndoLane"] != nil {
            Task { @MainActor in completionHandler(windowInFront() ? [] : [.banner, .list]) }
        } else {
            completionHandler(info["morndoBriefModule"] == nil ? [] : [.banner])
        }
    }

    private func key(_ module: AppModel.Module, _ id: Cockpit.LaneId) -> String {
        "\(module.rawValue)/\(id.rawValue)"
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping @Sendable () -> Void) {
        let request = response.notification.request
        let info = request.content.userInfo as? [String: String] ?? [:]
        let id = request.identifier
        let action = response.actionIdentifier
        Task { @MainActor in
            defer { completionHandler() }
            await openNotification(id: id, info: info, action: action)
        }
    }

    func openNotification(id: String, info: [String: String], action: String) async {
        if let address = info["morndoQuestionAddress"],
           let name = info["morndoQuestionModule"], let module = AppModel.Module(rawValue: name),
           action == UNNotificationDefaultActionIdentifier {
            guard let model, model.options.defaultsSuite == nil else { return }
            let page = info["morndoQuestionDecision"].map { Page.decision(.init($0)) } ?? .decide
            questions.dismiss(noticeID: id, address: address)
            store.set(questions.saved, for: .questionNotices)
            removeQuestions([id])
            activate()
            showWindow?()
            await model.openQuestionNotice(place: LinkPlace(module: module, page: page), address: address)
        } else if let module = info["morndoBriefModule"] {
            activate()
            showWindow?()
            await model?.open(place: LinkPlace(module: AppModel.Module(rawValue: module), page: .brief))
        } else if let lane = info["morndoLane"], let name = info["morndoModule"], let module = AppModel.Module(rawValue: name) {
            activate()
            showWindow?()
            await model?.open(place: LinkPlace(module: module, page: .lane(.init(lane))))
        }
    }
}
