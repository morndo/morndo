import Foundation
import Observation

@MainActor @Observable
final class SidebarModel {
    /// The colour mark of a row, said in words for VoiceOver.
    enum Mark: String, Sendable {
        case stuck, waiting, working

        init?(hub value: String?) {
            switch value {
            case "bad": self = .stuck
            case "warn": self = .waiting
            case "ok": self = .working
            default: return nil
            }
        }
    }

    private let hub: any Hub
    private(set) var view: Cockpit.SidebarView?
    private(set) var actionFailure: String?
    private(set) var acting = false
    private(set) var readFailure: HubFailure?
    var failure: String? { actionFailure ?? readFailure?.words() }
    private var expanded: Set<Cockpit.TopicId> = []
    private var known: Set<Cockpit.TopicId> = []

    init(hub: any Hub) {
        self.hub = hub
    }

    init(hub: any Hub, decoded: Cockpit.SidebarView) {
        self.hub = hub
        adopt(decoded)
    }

    func load() async {
        do {
            adopt(try await hub.read(Cockpit.SidebarView.self, "/sidebar"))
            readFailure = nil
        } catch {
            readFailure = (error as? HubFailure) ?? .unreachable("sidebar read failed")
        }
    }

    private func adopt(_ next: Cockpit.SidebarView) {
        view = next
        // A group opens where the hub says so the first time it is seen; after that it stays as the person left it.
        for group in next.groups where !known.contains(group.id) {
            known.insert(group.id)
            if group.open { expanded.insert(group.id) }
        }
    }

    /// The Manager's own lane: when the Manager runs as a session the hub lists that session as the lane "manager" among
    /// the lanes the Manager keeps. A window Manager has no such row.
    static func isManager(_ lane: Cockpit.SidebarLane) -> Bool {
        lane.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "manager"
    }

    /// The Manager's session lane, when the roster has one.
    var managerLaneId: Cockpit.LaneId? { view?.managerLanes.first(where: Self.isManager)?.id }

    /// The lanes the Manager keeps, as the sidebar lists them: the Manager's own session is the Manager row, not a lane.
    var visibleManagerLanes: [Cockpit.SidebarLane] { view?.managerLanes.filter { !Self.isManager($0) } ?? [] }

    /// The hub's pins, never more than twelve (four by three).
    var pins: [Cockpit.Pin] {
        guard let view else { return [] }
        return Array(view.pins.prefix(min(12, max(0, Int(view.pinLimit)))))
    }

    func dismissFailure() { actionFailure = nil }

    func isExpanded(_ id: Cockpit.TopicId) -> Bool { expanded.contains(id) }

    func toggle(_ id: Cockpit.TopicId) {
        if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) }
    }

    /// A closed group carries its mark; an open group's lanes do. Topics and projects that are open carry none.
    func mark(forGroup id: Cockpit.TopicId) -> Mark? {
        guard !isExpanded(id), let group = view?.groups.first(where: { $0.id == id }) else { return nil }
        return Mark(hub: group.mark)
    }

    func mark(forLane laneId: Cockpit.LaneId, in groupId: Cockpit.TopicId) -> Mark? {
        guard isExpanded(groupId), let lane = view?.groups.first(where: { $0.id == groupId })?.lanes.first(where: { $0.id == laneId }) else { return nil }
        return Self.mark(for: lane.state)
    }

    /// Lanes under the Manager are always in view, so they always carry their mark.
    func mark(forManagerLane lane: Cockpit.SidebarLane) -> Mark? { Self.mark(for: lane.state) }

    static func mark(for state: Cockpit.LaneState) -> Mark? {
        switch state {
        case .bad: .stuck
        case .warn: .waiting
        case .ok: .working
        default: nil
        }
    }

    /// The name over the tree's groups: the hub's word for a group in the plural ("Topic" becomes "Topics", "Project"
    /// "Projects"); where the hub gives another word, the module's own.
    static func sectionTitle(kindWord: String, module: AppModel.Module) -> String {
        switch kindWord.lowercased() {
        case "topic": "Topics"
        case "project": "Projects"
        default: module == .dev ? "Projects" : "Topics"
        }
    }

    /// What a lane's row says when it is pointed at: who leads it ("Sender leads", "You lead"). Its state is its mark,
    /// and the mark's words are what VoiceOver reads (docs/design/cockpit/src/shell.html, `kidRow` and `leads`).
    static func leads(_ lane: Cockpit.SidebarLane) -> String {
        lane.leadName == "You" ? "You lead" : "\(lane.leadName) leads"
    }

    /// The word for a row's state: for screen readers and for pointing at the row, never on the row itself.
    func stateWord(forLane laneId: Cockpit.LaneId, in groupId: Cockpit.TopicId) -> String? {
        view?.groups.first(where: { $0.id == groupId })?.lanes.first(where: { $0.id == laneId })?.stateWord
    }

    func stateWord(forGroup id: Cockpit.TopicId) -> String? {
        view?.groups.first(where: { $0.id == id })?.stateWord
    }

    func unpin(_ id: Cockpit.PinId) async {
        guard !acting else { return }
        acting = true
        defer { acting = false }
        actionFailure = nil
        do {
            try await hub.send(.pinRemove(.init(pinId: id)))
        } catch {
            actionFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
        await load()
    }
}
