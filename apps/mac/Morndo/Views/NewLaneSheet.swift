import SwiftUI

struct NewLaneSheet: View {
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var topic: Cockpit.TopicId?
    @State private var engine: Cockpit.SessionEngine = .claude
    @State private var filing = false
    @State private var failure: String?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("New lane").font(Fonts.sans(23, weight: 650))
            TextField("What should this lane do?", text: $text, axis: .vertical)
                .textFieldStyle(.roundedBorder).lineLimit(3...7)
                .accessibilityIdentifier("newLane.text")
                .focused($focused)
            Picker("Topic", selection: $topic) {
                Text("Choose automatically").tag(nil as Cockpit.TopicId?)
                ForEach(model.sidebar.view?.groups ?? [], id: \.id) { group in
                    Text(group.name).tag(Optional(group.id))
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("newLane.topic")
            Picker("Engine", selection: $engine) {
                Text("Claude Code").tag(Cockpit.SessionEngine.claude)
                Text("Terminal").tag(Cockpit.SessionEngine.pty)
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("newLane.engine")
            if let failure { Text(verbatim: failure).foregroundStyle(Palette.bad) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(filing ? "Starting…" : "Start") { Task { await start() } }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .disabled(filing || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("newLane.start")
            }
        }
        .padding(24).frame(width: 460)
        .background(Palette.raised)
        .landmark("newLane.sheet", label: "New lane")
        .onAppear {
            text = model.newLaneText
            if case .topic(let active) = model.page { topic = active }
            focused = true
        }
    }

    private func start() async {
        guard !filing else { return }
        filing = true
        defer { filing = false }
        do {
            try await model.fileLane(text: text.trimmingCharacters(in: .whitespacesAndNewlines), topic: topic, engine: engine)
            dismiss()
        } catch {
            failure = (error as? HubFailure)?.words(record: "lane") ?? "The lane could not be started."
        }
    }
}
