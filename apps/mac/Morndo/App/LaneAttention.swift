import AppKit
import UserNotifications

enum AttentionLedger {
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
    private let store: any SettingsStore

    init(store: any SettingsStore = DefaultsStore()) {
        self.store = store
        super.init()
    }

    /// The notification delegate has to be in place before launch finishes, or a click that opens the app is missed.
    func prepare(_ model: AppModel) {
        self.model = model
        UNUserNotificationCenter.current().delegate = self
    }

    func update(_ model: AppModel) {
        let module = model.module
        let loaded = model.sidebar.view != nil
        let lanes = loaded ? model.waitingLanes : []
        let keys = Set(lanes.map { key(module, $0.id) })
        let previous = waiting[module, default: []]
        let added = keys.subtracting(previous)
        let cleared = previous.subtracting(keys)
        let dropped = waiting.filter { $0.key != module }.values.flatMap { $0 }
        waiting = AttentionLedger.kept(waiting, module: module, lanes: keys)
        let count = waiting.values.reduce(0) { $0 + $1.count }
        NSApp.dockTile.badgeLabel = count == 0 ? nil : String(count)

        // Isolated launches use their own defaults and should leave the system notification permission alone.
        guard model.options.defaultsSuite == nil else { return }
        self.model = model
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: Array(cleared) + dropped)
        guard loaded, !added.isEmpty else { return }
        if permission == nil {
            permission = Task { (try? await center.requestAuthorization(options: [.alert])) == true }
        }
        guard !NSApp.isActive, let permission else { return }
        Task {
            guard await permission.value, !NSApp.isActive else { return }
            for lane in lanes {
                let id = key(module, lane.id)
                guard added.contains(id), waiting[module, default: []].contains(id) else { continue }
                let content = UNMutableNotificationContent()
                content.title = "Lane waiting for you"
                content.body = LaneApproval.label(lane.title)
                content.userInfo = ["morndoLane": lane.id.rawValue, "morndoModule": module.rawValue]
                try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
            }
        }
    }

    func updateBrief(_ model: AppModel) {
        guard model.options.defaultsSuite == nil, !model.needsSignIn,
              let edition = model.brief.view?.written, let address = model.briefNoticeAddress,
              briefTitle(model, edition: edition, address: address) != nil else { return }
        let center = UNUserNotificationCenter.current()
        if permission == nil {
            permission = Task { (try? await center.requestAuthorization(options: [.alert])) == true }
        }
        let permission = self.permission
        Task {
            guard await permission?.value == true, model.briefNoticeAddress == address,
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
        completionHandler(notification.request.content.userInfo["morndoBriefModule"] == nil ? [] : [.banner])
    }

    private func key(_ module: AppModel.Module, _ id: Cockpit.LaneId) -> String {
        "\(module.rawValue)/\(id.rawValue)"
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping @Sendable () -> Void) {
        let info = response.notification.request.content.userInfo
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
