import SwiftUI

struct PhoneBrief: View {
    let workspace: PhoneWorkspace
    let session: PhoneSession
    @State private var path: [Cockpit.DecisionId] = []

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let brief = workspace.brief.view {
                    Section {
                        Text(Clock.longDay(brief.at) ?? brief.at.rawValue)
                        Text(Clock.hourMinute(brief.at) ?? brief.at.rawValue)
                        Text(brief.lede)
                        if let line = BriefModel.nextBriefLine(brief) { Text(line) }
                    }
                    Section("Yours to decide") {
                        ForEach(brief.decisions, id: \.id) { row in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(row.topicName)
                                Text(row.title).font(.headline)
                                Text(row.context)
                                Button("Open brief") { path.append(row.id) }
                                    .frame(minHeight: 44)
                                    .accessibilityIdentifier("open-decision")
                            }
                        }
                    }
                    Section("What got done") {
                        ForEach(brief.overnight, id: \.id) { row in
                            Text(row.text)
                        }
                    }
                } else if workspace.brief.failure == nil {
                    ProgressView("Reading the brief")
                }
                if let failure = workspace.brief.readFailure {
                    Text(briefFailure(failure))
                    Button("Try again") { Task { await workspace.refresh() } }.frame(minHeight: 44)
                    Button("Change address") { session.changeAddress() }.frame(minHeight: 44)
                }
            }
            .navigationTitle("Brief")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await workspace.refresh() }
            .navigationDestination(for: Cockpit.DecisionId.self) { id in
                PlainDecision(workspace: workspace, id: id)
            }
        }
        .onChange(of: path) { _, path in
            if path.isEmpty { workspace.closeDecision() }
        }
    }

    private func briefFailure(_ failure: HubFailure) -> String {
        if case .unreachable = failure { return session.unreachableMessage }
        return failure.words(record: "brief")
    }
}

private struct PlainDecision: View {
    let workspace: PhoneWorkspace
    let id: Cockpit.DecisionId
    @State private var model: DecisionModel?

    var body: some View {
        List {
            if let model {
                Text(model.title).font(.title)
                if let view = model.view {
                    Text(view.contextLine)
                    if view.state != .open { Text(model.stateWord) }
                    if !view.canDecide { Text(model.whoDecides) }
                }
                if let failure = model.failure { Text(failure) }
                ForEach(model.options, id: \.key) { option in
                    action(option.label, id: option.recommended ? "recommended-answer" : option.key, model: model) {
                        await model.choose(option)
                    }
                }
                if model.actions.contains(.approve) {
                    action(model.approveLabel, id: "recommended-answer", model: model) { await model.approve() }
                }
                if model.actions.contains(.decline) {
                    action("Decline", id: "decline", model: model) { await model.decline() }
                }
                if model.actions.contains(.undo) {
                    action("Take back", id: "take-back", model: model) { await model.undo() }
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle(model?.view?.shortTitle ?? "Decision")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            let opened = workspace.decision(id)
            model = opened
            await opened.load()
        }
    }

    private func action(_ label: String, id: String, model: DecisionModel,
                        _ send: @escaping @MainActor () async -> Void) -> some View {
        Button(label) {
            Task {
                await send()
                await workspace.brief.load()
            }
        }
        .disabled(model.acting)
        .frame(minHeight: 44)
        .accessibilityIdentifier(id)
    }
}
