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
    private var waiting: [AppModel.Module: Set<String>] = [:]
    private weak var model: AppModel?
    private var permission: Task<Bool, Never>?
    private var dockPermissionRefreshQueued = false
    private let store: any SettingsStore
    private let authorize: @MainActor (UNAuthorizationOptions) async -> Bool
    private lazy var questions = QuestionAttention(saved: store.string(for: .questionNotices))
    private var deferredQuestions: Set<String> = []
    private(set) var questionQueueRead: Task<Void, Never>?
    private var questionQueueRevision = 0
    var showWindow: (() -> Void)?

    init(store: any SettingsStore = DefaultsStore(),
         authorize: @escaping @MainActor (UNAuthorizationOptions) async -> Bool = { options in
             (try? await UNUserNotificationCenter.current().requestAuthorization(options: options)) == true
         }) {
        self.store = store
        self.authorize = authorize
        super.init()
    }

    /// The notification delegate has to be in place before launch finishes, or a click that opens the app is missed.
    func prepare(_ model: AppModel) {
        self.model = model
        UNUserNotificationCenter.current().delegate = self
        observe(model)
    }

    func observe(_ model: AppModel) {
        model.onQuestionAttentionChange = { [weak self, weak model] in
            guard let model else { return }
            if !model.signedIn { self?.update(model) }
            self?.updateQuestions(model)
        }
        model.onQuestionQueueInvalidated = { [weak self] in self?.invalidateQuestionQueue($0) }
    }

    func update(_ model: AppModel) {
        let module = model.module
        let lanes = model.waitingLanes
        let keys = Set(lanes.map { key(module, $0.id) })
        let change = AttentionLedger.laneNotices(waiting, module: module, lanes: keys,
                                                 isolated: model.options.defaultsSuite != nil, signedIn: model.signedIn)
        waiting = change.waiting
        updateDock(model)

        guard !change.removed.isEmpty || !change.added.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        if !change.removed.isEmpty { center.removeDeliveredNotifications(withIdentifiers: Array(change.removed)) }
        guard !change.added.isEmpty else { return }
        let permission = requestPermission()
        guard !NSApp.isActive else { return }
        Task {
            guard await permission.value, !NSApp.isActive else { return }
            for lane in lanes {
                let id = key(module, lane.id)
                guard model.signedIn, change.added.contains(id), waiting[module, default: []].contains(id) else { continue }
                let content = UNMutableNotificationContent()
                content.title = "Lane waiting for you"
                content.body = LaneApproval.label(lane.title)
                content.userInfo = ["morndoLane": lane.id.rawValue, "morndoModule": module.rawValue]
                try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
                if !model.signedIn || !waiting[module, default: []].contains(id) {
                    center.removeDeliveredNotifications(withIdentifiers: [id])
                }
            }
        }
    }

    private func updateDock(_ model: AppModel) {
        let badge = dockBadge(model)
        NSApp.dockTile.badgeLabel = badge.label
        guard badge.requestsPermission, !dockPermissionRefreshQueued else { return }
        dockPermissionRefreshQueued = true
        let permission = requestPermission()
        Task { [weak self, weak model] in
            _ = await permission.value
            guard let self, let model else { return }
            // Authorization may have enabled badges since the label was first set.
            NSApp.dockTile.badgeLabel = self.dockBadge(model).label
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

    private var questionsInFront: Bool { NSApp.isActive && NSApp.keyWindow?.isVisible == true }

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
        guard allowsQuestions(model), let rows = model.attentionDecisions, let address = model.briefNoticeAddress else { return }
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
                } else if firstMeeting {
                    self.applyQuestions(model, address: address, rows: rows, deferred: [])
                }
                return
            }
        }
    }

    private func applyQuestions(_ model: AppModel, address: String, rows: [Cockpit.BriefDecision], deferred: Set<String>) {
        let previous = questions
        let change = questions.update(address: address, rows: rows, page: model.page, front: questionsInFront, deferred: deferred)
        if questions != previous { store.set(questions.saved, for: .questionNotices) }
        let center = UNUserNotificationCenter.current()
        removeQuestions(change.removed, center: center)
        guard !change.notices.isEmpty else { return }
        let permission = requestPermission()
        let module = model.module.rawValue
        Task {
            guard await permission.value else { return }
            for notice in change.notices {
                guard allowsQuestions(model), !questionsInFront, model.briefNoticeAddress == address,
                      model.attentionDecisions != nil,
                      questions.contains(noticeID: notice.id, address: address) else { continue }
                let content = UNMutableNotificationContent()
                content.title = notice.title
                content.body = notice.body
                var info = ["morndoQuestionAddress": address, "morndoQuestionModule": module]
                if case .decision(let id) = notice.page { info["morndoQuestionDecision"] = id.rawValue }
                content.userInfo = info
                try? await center.add(UNNotificationRequest(identifier: notice.id, content: content, trigger: nil))
                if !questions.contains(noticeID: notice.id, address: address) { removeQuestions([notice.id], center: center) }
            }
        }
    }

    private func removeQuestions(_ ids: Set<String>, center: UNUserNotificationCenter) {
        guard !ids.isEmpty else { return }
        center.removePendingNotificationRequests(withIdentifiers: Array(ids))
        center.removeDeliveredNotifications(withIdentifiers: Array(ids))
    }

    func updateBrief(_ model: AppModel) {
        guard model.options.defaultsSuite == nil, model.signedIn,
              let edition = model.brief.view?.written, let address = model.briefNoticeAddress,
              briefTitle(model, edition: edition, address: address) != nil else { return }
        let center = UNUserNotificationCenter.current()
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
            try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
    }

    private func briefNotices() -> [String: String] {
        let data = Data((store.string(for: .briefNotices) ?? "").utf8)
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    private func briefTitle(_ model: AppModel, edition: Cockpit.WrittenBrief, address: String) -> String? {
        guard let now = model.brief.hubTime(at: Date()) else { return nil }
        return ScheduledBriefWords.notice(edition, now: now, front: NSApp.isActive && model.page == .brief,
                                          last: briefNotices()[address])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        let info = notification.request.content.userInfo
        if info["morndoQuestionAddress"] != nil {
            Task { @MainActor in completionHandler(questionsInFront ? [] : [.banner, .list]) }
        } else {
            completionHandler(info["morndoBriefModule"] == nil ? [] : [.banner])
        }
    }

    private func key(_ module: AppModel.Module, _ id: Cockpit.LaneId) -> String {
        "\(module.rawValue)/\(id.rawValue)"
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping @Sendable () -> Void) {
        let info = response.notification.request.content.userInfo
        if let address = info["morndoQuestionAddress"] as? String,
           let name = info["morndoQuestionModule"] as? String, let module = AppModel.Module(rawValue: name),
           response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            let id = response.notification.request.identifier
            let page = (info["morndoQuestionDecision"] as? String).map { Page.decision(.init($0)) } ?? .decide
            Task { @MainActor in
                defer { completionHandler() }
                guard let model, model.options.defaultsSuite == nil else { return }
                questions.dismiss(noticeID: id, address: address)
                store.set(questions.saved, for: .questionNotices)
                removeQuestions([id], center: UNUserNotificationCenter.current())
                NSApp.activate()
                showWindow?()
                await model.openQuestionNotice(place: LinkPlace(module: module, page: page), address: address)
            }
            return
        }
        if let module = info["morndoBriefModule"] as? String {
            Task { @MainActor in
                defer { completionHandler() }
                NSApp.activate()
                await model?.open(place: LinkPlace(module: AppModel.Module(rawValue: module), page: .brief))
            }
            return
        }
        guard let lane = info["morndoLane"] as? String, let module = info["morndoModule"] as? String else {
            completionHandler()
            return
        }
        Task { @MainActor in
            defer { completionHandler() }
            guard let module = AppModel.Module(rawValue: module) else { return }
            NSApp.activate()
            await model?.open(place: LinkPlace(module: module, page: .lane(.init(lane))))
        }
    }
}
