import SwiftUI

@MainActor @Observable
final class PhoneWorkspace {
    let hub: any Hub
    let brief: BriefModel
    private(set) var currentDecision: DecisionModel?
    private var needsForegroundRead = true
    private var feed: (any FeedSubscription)?
    private var feedGeneration = 0
    private var refreshing = false
    private var refreshAgain = false

    init(hub: any Hub) {
        self.hub = hub
        brief = BriefModel(hub: hub)
    }

    func sceneChanged(_ phase: ScenePhase) async {
        switch phase {
        case .background:
            pause()
        case .active where needsForegroundRead:
            needsForegroundRead = false
            let generation = feedGeneration
            feed = hub.subscribe { [weak self] signal in
                Task { @MainActor in
                    guard let self, self.feedGeneration == generation else { return }
                    switch signal {
                    case .frame(.event(let event)):
                        let views = FeedRouter.affected(by: event.body)
                        if views.contains(.brief) { await self.refresh() }
                    case .unreadable:
                        await self.refresh()
                    default:
                        break
                    }
                }
            }
            await refresh()
        default:
            break
        }
    }

    func pause() {
        needsForegroundRead = true
        feedGeneration += 1
        feed?.cancel()
        feed = nil
    }

    func refresh() async {
        if refreshing {
            refreshAgain = true
            return
        }
        refreshing = true
        defer { refreshing = false }
        repeat {
            refreshAgain = false
            await brief.load()
            if let currentDecision, !currentDecision.acting { await currentDecision.load() }
        } while refreshAgain && !needsForegroundRead
    }

    func decision(_ id: Cockpit.DecisionId) -> DecisionModel {
        if let currentDecision, currentDecision.id == id { return currentDecision }
        let model = DecisionModel(hub: hub, id: id)
        currentDecision = model
        return model
    }

    static func quickAnswerLabel(for detail: Cockpit.DecisionView) -> String? {
        // A rule, budget change or monetary figures belong on the full decision page.
        // For owner asks the hub also clears the approval label when the filed case includes spend.
        guard detail.state == .open, detail.canDecide, detail.rule == nil,
              detail.blocks?.isEmpty != false, detail.goalChange?.budget == nil,
              !detail.numbers.contains(where: { $0.money != nil }),
              detail.options?.isEmpty != false || !detail.approveLabel.isEmpty else { return nil }
        let label = DecisionModel.inlineLabel(for: detail)
        return label.isEmpty ? nil : label
    }

    func answerQuickly(_ id: Cockpit.DecisionId, shownLabel: String) async -> String? {
        let model = DecisionModel(hub: hub, id: id)
        await model.load()
        if let failure = model.failure { return failure }
        guard let detail = model.view, Self.quickAnswerLabel(for: detail) == shownLabel else {
            return "This answer changed. Open the brief to review it."
        }
        let matchingOptions = model.options.filter { $0.label == shownLabel }
        if let option = matchingOptions.first(where: \.recommended) ?? matchingOptions.first {
            await model.choose(option)
        } else {
            await model.approve()
        }
        return model.failure
    }

    func closeDecision() { currentDecision = nil }
}
