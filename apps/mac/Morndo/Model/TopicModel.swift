import Foundation
import Observation

// A topic's or project's page (look round 09): the hub's `/topics/<id>` view, read when the page opens and again when the
// feed says it changed (FeedRouter), and the page's commands. What the page shows is what the hub computed.

/// A topic's or a project's page.
@MainActor @Observable
final class TopicModel {
    private let hub: any Hub
    let id: Cockpit.TopicId
    private(set) var view: Cockpit.TopicView?
    private(set) var failure: String?
    /// A command the page sent is on its way (the Needs you box's approve, a stuck lane's action).
    private(set) var acting = false
    private var inlineDecision: Cockpit.DecisionId?

    func offer(_ decision: Cockpit.GoalDecision) -> TopicWords.DecisionOffer {
        let offer = TopicWords.offer(decision)
        if case .approve(let id, _) = offer, inlineDecision != id { return .nothing }
        return offer
    }
    private(set) var actionFailure: String?

    init(hub: any Hub, id: Cockpit.TopicId) {
        self.hub = hub
        self.id = id
    }

    func load() async {
        do {
            let loaded = try await hub.read(Cockpit.TopicView.self, "/topics/\(id.rawValue)")
            if let decision = loaded.goal?.decision, case .approve(let id, _) = TopicWords.offer(decision),
               let (detail, letter) = try? await LetterReview.read(hub: hub, id: id), letter == nil, detail.letterSummary == nil, detail.letterDelivery == nil {
                inlineDecision = id
            } else {
                inlineDecision = nil
            }
            view = loaded
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words(record: "topic") ?? "The hub cannot be reached."
        }
    }

    /// The Needs you box's approve: the decision the topic's goal waits for.
    func approve(_ decision: Cockpit.DecisionId) async {
        guard inlineDecision == decision,
              let (detail, letter) = try? await LetterReview.read(hub: hub, id: decision), letter == nil, detail.letterSummary == nil else { return }
        await run(.decisionApprove(.init(decisionId: decision)))
    }

    /// A way on from the stuck box: the lane's act, done by the hub.
    func act(_ action: Cockpit.StuckAction) async {
        await run(.laneAct(.init(act: action.id.rawValue, laneId: action.laneId)))
    }

    /// Needs you's Undo once the decision is approved.
    func undo(_ decision: Cockpit.DecisionId) async {
        await run(.decisionUndo(.init(decisionId: decision)))
    }

    func dismissFailure() { actionFailure = nil }

    private func run(_ command: Cockpit.Command) async {
        guard !acting else { return }
        acting = true
        defer { acting = false }
        actionFailure = nil
        do {
            try await hub.send(command)
        } catch {
            actionFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
        await load()
    }

    /// The hub's now, for the words of times.
    var hubNow: Date { hub.hubNow ?? Date() }
}

// MARK: - Words

/// A number the hub measured, as the pages write it.
enum MeasuredWords {
    static func number(_ value: Double) -> String {
        value.rounded() == value ? Int64(value).formatted(.number.locale(Locale(identifier: "en_GB"))) : value.formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_GB")))
    }

    /// "1.2%", "standard 15%", "0 of 52", "40 leads", "€38", "Thu 19 Nov", or the hub's words.
    static func text(_ value: Cockpit.MeasuredValue) -> String {
        switch value {
        case .count(let count):
            var words = number(count.value)
            if let of = count.of { words += " of \(number(of))" }
            if let unit = count.unit, !unit.isEmpty { words += " \(unit)" }
            return words
        case .rate(let rate): return (rate.standard ? "standard " : "") + number(rate.percent) + "%"
        case .money(let money): return Money.text(money.money)
        case .time(let time): return Clock.shortDate(time.at) ?? ""
        case .policy(let policy): return policy.text
        case .unknown: return ""
        }
    }
}

/// The topic page's words, from the hub's records (the mock-up's `goalGlance` and `drawTopic`).
enum TopicWords {
    /// "Week 5 of 15" (the planning period counted in weeks), "next milestone Thu 19 Nov", or the count as it is.
    static func when(_ value: Cockpit.MeasuredValue?) -> String? {
        guard let value else { return nil }
        switch value {
        case .count(let count):
            if let unit = count.unit, let of = count.of, unit.hasSuffix("s"), unit.count > 1 {
                let one = unit.dropLast()
                return one.prefix(1).uppercased() + one.dropFirst() + " \(MeasuredWords.number(count.value)) of \(MeasuredWords.number(of))"
            }
            return MeasuredWords.text(value)
        case .time(let time): return Clock.shortDate(time.at).map { "next milestone \($0)" }
        default:
            let words = MeasuredWords.text(value)
            return words.isEmpty ? nil : words
        }
    }

    /// The line over the verdict: "Partnerships · Week 5 of 15 · updated 07:45, forecast unchanged since yesterday · agents
    /// €38 of €60 this week" (the spend against the topic's weekly cap, gtm-cockpit-v2's review fix).
    static func eyebrow(_ view: Cockpit.TopicView, goal: Cockpit.Goal) -> String {
        var updated = Clock.hourMinute(goal.updatedAt).map { "updated \($0)" } ?? ""
        if let note = goal.forecastNote?.trimmingCharacters(in: .whitespaces), !note.isEmpty {
            updated += updated.isEmpty ? note : ", \(note)"
        }
        var parts = [view.name, when(view.when), updated].compactMap { $0 }.filter { !$0.isEmpty }
        if let spend = view.spend { parts.append("agents \(Money.text(spend.spent)) of \(Money.text(spend.cap)) this week") }
        return parts.joined(separator: " \u{B7} ")
    }

    /// The verdict's quiet words beside it are in the warning colour while the topic needs action.
    static func actionIsUrgent(_ state: Cockpit.HealthState) -> Bool { state == .warn || state == .bad }

    /// A figure as the head shows it: its number, and "/3" after the first. A figure without a number reads "–".
    static func figure(_ figure: Cockpit.Figure) -> (value: String, of: String?) {
        (figure.value.map { MeasuredWords.number(Double($0)) } ?? "\u{2013}", figure.of.map { "/" + MeasuredWords.number(Double($0)) })
    }

    /// The rows' heading: the hub's, or "Deals" and "One for each of the 3 · replied to signed" from the goal's target
    /// and its milestones, as the mock-up writes it.
    static func rowsHeading(_ goal: Cockpit.Goal) -> (title: String, sub: String) {
        if let rows = goal.rows { return (rows.title, rows.sub) }
        var sub = "One for each of the \(MeasuredWords.number(Double(goal.target)))"
        if let first = goal.milestones.first, let last = goal.milestones.last, goal.milestones.count > 1 {
            sub += " \u{B7} \(first.lowercased()) to \(last.lowercased())"
        }
        return ("Deals", sub)
    }

    /// How a row's forecast word is drawn (`.cf-likely`, `-possible`, `-early`, `-done`, or plain words).
    enum Confidence: Equatable, Sendable { case likely, possible, early, done, words }

    /// The row's forecast word: the hub's confidence, or its cost per lead ("€80 a lead").
    static func confidence(_ deal: Cockpit.Deal) -> (word: String, kind: Confidence)? {
        if let word = deal.confidence, !word.isEmpty {
            let kind: Confidence = switch word.lowercased() {
            case "likely": .likely
            case "possible": .possible
            case "early": .early
            case "done": .done
            default: .words
            }
            return (word, kind)
        }
        if let cost = deal.costPerLead { return ("\(Money.text(cost)) a lead", .words) }
        return nil
    }

    /// Where a row stands on the goal's milestones: done before it, the one it is at, the rest to come. The hub sends
    /// the milestone a row is at as its `chartDay` (the mock-up's `at`).
    enum Milestone: Equatable, Sendable { case done, now, later }

    static func milestones(_ goal: Cockpit.Goal, deal: Cockpit.Deal) -> [Milestone]? {
        guard !goal.milestones.isEmpty, let at = deal.chartDay else { return nil }
        return goal.milestones.indices.map { $0 < at ? .done : ($0 == at ? .now : .later) }
    }

    /// Whether Needs you's decision is taken: the hub then names it by what it did ("Halden offer approved", its `done`)
    /// and offers no approve label.
    static func settled(_ decision: Cockpit.GoalDecision) -> Bool {
        guard let done = decision.done, !done.isEmpty else { return false }
        return decision.title == done && decision.approveLabel == nil
    }

    /// What Needs you's decision offers: Approve, in the hub's words, while the reader may take it; Undo once it is
    /// taken, and only to a reader the hub says may decide (`canDecide`); nothing when the hub gives the reader no label
    /// for an open decision (it is someone else's to take).
    enum DecisionOffer: Equatable {
        case approve(Cockpit.DecisionId, String)
        case undo(Cockpit.DecisionId)
        case nothing
    }

    static func offer(_ decision: Cockpit.GoalDecision) -> DecisionOffer {
        guard let id = decision.decisionId else { return .nothing }
        if settled(decision) { return decision.canDecide ? .undo(id) : .nothing }
        if let label = decision.approveLabel, !label.isEmpty { return .approve(id, label) }
        return .nothing
    }

    /// The team's blockers in Needs you: the first two, and how many more.
    static func blockers(_ goal: Cockpit.Goal) -> (shown: [Cockpit.Blocker], more: Int) {
        (Array(goal.blockers.prefix(2)), max(0, goal.blockers.count - 2))
    }

    /// "Since 19 October · change this week · rate against the plan".
    static func funnelSince(_ funnel: Cockpit.Funnel) -> String {
        let start = Clock.wall(funnel.sinceAt).map { wall -> String in
            let names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
            return "Since \(wall.day) \(names[wall.month - 1])"
        }
        return [start, funnel.since].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " \u{B7} ")
    }

    /// This week's change on a step: "+9".
    static func change(_ step: Cockpit.FunnelStep) -> String? {
        guard case .count(let count)? = step.change, count.value != 0 else { return nil }
        return (count.value > 0 ? "+" : "\u{2212}") + MeasuredWords.number(abs(count.value))
    }

    /// A step's rate against the plan: "21% · plan 15%", or the plan's count and day: "plan 2 by 30 Nov".
    static func rate(_ step: Cockpit.FunnelStep, zone: TimeZone? = nil) -> String? {
        guard let rate = step.rate else { return nil }
        if let percent = rate.percent {
            return MeasuredWords.number(percent) + "%" + (rate.planPercent.map { " \u{B7} plan \(MeasuredWords.number($0))%" } ?? "")
        }
        if let planned = rate.plannedCount {
            let deadline = rate.dueAt.flatMap { timestamp in
                zone.flatMap { zone in timestamp.date.flatMap { Clock.wall($0, in: zone) } } ?? Clock.wall(timestamp)
            }
            let day = deadline.map { " by \($0.day) \(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][$0.month - 1])" } ?? ""
            return "plan \(planned)\(day)"
        }
        return rate.planPercent.map { "plan \(MeasuredWords.number($0))%" }
    }

    /// Each step's bar, as a share of the largest count: at least 3%.
    static func funnelShares(_ steps: [Cockpit.FunnelStep]) -> [Double] {
        let top = Double(steps.map(\.count).max() ?? 0)
        return steps.map { top > 0 ? max(3, (Double($0.count) / top * 100).rounded()) / 100 : 0.03 }
    }

    /// One guardrail as the page draws it: its reading against a marked limit, or Held and Breached for a rule.
    struct Meter: Equatable, Sendable {
        var what: String
        var value: String
        /// The reading against the limit (1 is at the limit); nil for a yes-or-no rule.
        var ratio: Double?
        var over: Bool
        /// The words under it: "limit 4%", "none allowed", "close to the limit · cap €60…".
        var limit: String

        /// The track runs to 125% of the limit, or further when the reading does.
        var span: Double { max(1.25, ratio ?? 0) }
        var fill: Double { min(1, (ratio ?? 0) / span) }
        var mark: Double { 1 / span }
        var near: Bool { !over && (ratio ?? 0) >= 0.9 }
    }

    static func meters(_ goal: Cockpit.Goal, spend: Cockpit.AgentSpend?) -> [Meter] {
        var meters = (goal.guardrails?.items ?? []).map { item -> Meter in
            let over = item.state == .breached || (item.ratio ?? 0) > 1
            return Meter(what: item.what, value: MeasuredWords.text(item.value), ratio: item.ratio, over: over,
                         limit: prefix(item.ratio, over: over) + limitWords(item.limit))
        }
        // The topic's agents against their weekly cap (gtm-cockpit-v2): a meter like the others.
        if let spend, spend.cap.amountMinor > 0 {
            let ratio = Double(spend.spent.amountMinor) / Double(spend.cap.amountMinor)
            meters.append(Meter(what: "Agents this week", value: Money.text(spend.spent), ratio: ratio, over: ratio > 1,
                                limit: prefix(ratio, over: ratio > 1) + "cap \(Money.text(spend.cap)), then they pause and ask"))
        }
        // Breached ones first.
        return meters.enumerated().sorted { ($0.element.over ? 0 : 1, $0.offset) < ($1.element.over ? 0 : 1, $1.offset) }.map(\.element)
    }

    private static func prefix(_ ratio: Double?, over: Bool) -> String {
        guard let ratio else { return "" }
        if over { return "over the limit \u{B7} " }
        if ratio >= 1 { return "at the limit \u{B7} " }
        if ratio >= 0.9 { return "close to the limit \u{B7} " }
        return ""
    }

    /// A limit in words: "limit 4%", "none allowed", or the rule.
    static func limitWords(_ limit: Cockpit.MeasuredValue) -> String {
        switch limit {
        case .count(let count) where count.value == 0 && count.of == nil: return "none allowed"
        case .policy(let policy): return policy.text
        default: return "limit " + MeasuredWords.text(limit)
        }
    }

    /// "What reaching 3 must not cost · all held", or how many are breached.
    static func guardrailsSub(_ goal: Cockpit.Goal, meters: [Meter]) -> String {
        let breached = meters.filter(\.over).count
        return [goal.guardrails?.sub, breached > 0 ? "\(breached) breached" : "all held"].compactMap { $0 }.joined(separator: " \u{B7} ")
    }

    /// The recovery plan's fold: "3 steps to reach 3, and what each forecast rests on", or what the forecast rests on.
    static func recovery(_ goal: Cockpit.Goal) -> (title: String, note: String) {
        if let gap = goal.gap {
            return ("Recovery plan", "\(gap.steps.count) steps to reach \(MeasuredWords.number(Double(goal.target))), and what each forecast rests on")
        }
        return ("What the forecast rests on", goal.restSub ?? "The evidence behind each row")
    }

    /// The details fold: "8 lanes · 3 people, 6 agents".
    static func details(_ view: Cockpit.TopicView) -> String {
        let people = view.crew.filter { $0.kind == .person }.count, agents = view.crew.count - people
        var words = "\(view.lanes.count) \(view.lanes.count == 1 ? "lane" : "lanes")"
        words += " \u{B7} "
        if people > 0 { words += "\(people) \(people == 1 ? "person" : "people"), " }
        words += "\(agents) \(agents == 1 ? "agent" : "agents")"
        return words
    }

    /// The history fold: "14 new since yesterday at 18:20", or nothing new since then.
    static func history(_ page: Cockpit.HistoryPage, now: Date) -> String {
        let seen = page.seen.at.flatMap { at -> String? in
            guard let time = Clock.hourMinute(at), let ahead = Clock.daysAhead(at, now: now) else { return nil }
            switch -ahead {
            case ...0: return "today at \(time)"
            case 1: return "yesterday at \(time)"
            default: return Clock.shortDate(at).map { "\($0) at \(time)" }
            }
        }
        guard let seen else { return page.newSince > 0 ? "\(page.newSince) new" : "Nothing new" }
        return page.newSince > 0 ? "\(page.newSince) new since \(seen)" : "Nothing new since \(seen)"
    }

    /// A lane's line in the details: who leads it and when it reports next, or when it closed.
    static func laneLine(_ lane: Cockpit.TopicLane, now: Date) -> String {
        let lead = lane.leadName == "You" ? "You lead" : "\(lane.leadName) leads"
        if lane.state == .done { return lane.nextAt.flatMap(Clock.shortDate).map { "\(lead) \u{B7} closed \($0)" } ?? lead }
        let next = ManagerWords.next(lane.next, at: lane.nextAt, now: now)
        guard !next.isEmpty else { return lead }
        return "\(lead) \u{B7} next report " + Clock.inSentence(next)
    }

    /// The stuck box's line: "Red since 06:40 · blocks the shipment filters" (a report from a red run), else "Stuck since".
    static func stuckMeta(_ stuck: Cockpit.StuckReport) -> String {
        let since = Clock.hourMinute(stuck.sinceAt).map { "\(stuck.runId != nil ? "Red" : "Stuck") since \($0)" }
        return [since, stuck.blocks].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " \u{B7} ")
    }

    /// The failing test as the log box writes it, line by line.
    static func stuckLog(_ log: Cockpit.FailingTest) -> [String] {
        ["\u{2717} \(log.name)", "  expected \(log.expected), got \(log.got)",
         "  at \(log.location) \u{B7} \(log.runs) \(log.runs == 1 ? "run" : "runs"), \(log.failures) \(log.failures == 1 ? "failure" : "failures")"]
    }

    /// A task's next report: the hub's words, or its time ("Today, 11:30", "Thu 19 Nov").
    static func taskNext(_ task: Cockpit.TaskRow, now: Date) -> String {
        ManagerWords.next(task.next, at: task.nextAt, now: now)
    }
}
