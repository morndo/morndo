import AppKit
import UserNotifications

@MainActor final class LaneAttention: NSObject, UNUserNotificationCenterDelegate {
    private var waiting: [AppModel.Module: Set<String>] = [:]
    private weak var model: AppModel?
    private var permission: Task<Bool, Never>?

    func update(_ model: AppModel) {
        let module = model.module
        guard model.sidebar.view != nil else { return }
        let lanes = model.waitingLanes
        let keys = Set(lanes.map { key(module, $0.id) })
        let previous = waiting[module, default: []]
        let added = keys.subtracting(previous)
        let cleared = previous.subtracting(keys)
        waiting[module] = keys
        let count = waiting.values.reduce(0) { $0 + $1.count }
        NSApp.dockTile.badgeLabel = count == 0 ? nil : String(count)

        // Isolated launches use their own defaults and should leave the system notification permission alone.
        guard model.options.defaultsSuite == nil else { return }
        self.model = model
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.removeDeliveredNotifications(withIdentifiers: Array(cleared))
        guard !added.isEmpty else { return }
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

    private func key(_ module: AppModel.Module, _ id: Cockpit.LaneId) -> String {
        "\(module.rawValue)/\(id.rawValue)"
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping @Sendable () -> Void) {
        let info = response.notification.request.content.userInfo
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
