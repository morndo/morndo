import SwiftUI

enum TimelineFollow {
    /// Pin the end when new lines arrive, and when a card below the timeline covers the end the reader was following.
    static func pinToEnd(followsEnd: Bool, userScrolling: Bool, contentChanged: Bool, uncovered: Bool) -> Bool {
        followsEnd && !userScrolling && (contentChanged || uncovered)
    }

    /// A card under the timeline shrinks the visible area by more than a scroll animation's point or two.
    static func uncoveredByCard(contentChanged: Bool, previousVisible: CGFloat, nextVisible: CGFloat, remaining: CGFloat) -> Bool {
        !contentChanged && previousVisible - nextVisible > 20 && remaining > 28
    }
}

struct LaneTimeline: View {
    let lane: LaneModel
    @State private var position = ScrollPosition()
    @State private var followsEnd = true
    @State private var userScrolling = false
    @State private var anchor: Viewport?

    private struct Viewport: Equatable {
        let height: CGFloat
        let offset: CGFloat
        let remaining: CGFloat
        let visible: CGFloat
    }

    @State private var viewport = Viewport(height: 0, offset: 0, remaining: 0, visible: 0)

    var body: some View {
        let tree = ConversationTree(lane.transcript.items)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 13) {
                if lane.older {
                    Button(lane.paging ? "Loading…" : "Show earlier") {
                        followsEnd = false
                        anchor = viewport
                        Task {
                            let count = lane.transcript.items.count
                            await lane.history()
                            if lane.transcript.items.count == count { anchor = nil }
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .disabled(lane.paging)
                    .accessibilityIdentifier("lane.older")
                }
                ForEach(tree.roots) { entry in
                    TimelineNode(entry: entry, tree: tree, lane: lane)
                }
            }
            .padding(.horizontal, 26).padding(.vertical, 18)
            .frame(maxWidth: 850, alignment: .leading)
            .frame(maxWidth: .infinity)
            .background(NoBounce())
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollPosition($position)
        .onScrollPhaseChange { _, phase in
            userScrolling = phase == .interacting || phase == .decelerating
            if userScrolling { followsEnd = viewport.remaining < 28 }
        }
        .onScrollGeometryChange(for: Viewport.self) { geometry in
            Viewport(height: geometry.contentSize.height,
                     offset: geometry.contentOffset.y + geometry.contentInsets.top,
                     remaining: geometry.contentSize.height - geometry.visibleRect.maxY,
                     visible: geometry.visibleRect.height)
        } action: { previous, next in
            viewport = next
            if userScrolling { followsEnd = next.remaining < 28 }
            let contentChanged = previous.height != next.height
            let uncovered = TimelineFollow.uncoveredByCard(contentChanged: contentChanged,
                                                            previousVisible: previous.visible,
                                                            nextVisible: next.visible,
                                                            remaining: next.remaining)
            if !lane.paging, let anchor, contentChanged {
                position.scrollTo(y: max(0, anchor.offset + next.height - anchor.height))
                self.anchor = nil
            } else if TimelineFollow.pinToEnd(followsEnd: followsEnd, userScrolling: userScrolling,
                                              contentChanged: contentChanged, uncovered: uncovered) {
                position.scrollTo(edge: .bottom)
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if !followsEnd {
                Button("Jump to latest") {
                    followsEnd = true
                    position.scrollTo(edge: .bottom)
                }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .padding(12)
                .accessibilityIdentifier("lane.jump")
            }
        }
    }
}

private struct ConversationTree {
    let roots: [LaneTranscript.Entry]
    let children: [String: [LaneTranscript.Entry]]
    let results: [String: [LaneTranscript.Entry]]

    init(_ entries: [LaneTranscript.Entry]) {
        let tools = Set(entries.compactMap { entry -> String? in
            if case .tool(let tool) = entry.kind { return tool.toolUseId }
            return nil
        })
        var roots: [LaneTranscript.Entry] = []
        var children: [String: [LaneTranscript.Entry]] = [:]
        var results: [String: [LaneTranscript.Entry]] = [:]
        for entry in entries {
            if case .result(let result) = entry.kind, tools.contains(result.toolUseId) {
                results[result.toolUseId, default: []].append(entry)
            } else if let parent = entry.parent, tools.contains(parent) {
                children[parent, default: []].append(entry)
            } else {
                roots.append(entry)
            }
        }
        self.roots = roots
        self.children = children
        self.results = results
    }
}

private struct TimelineNode: View {
    let entry: LaneTranscript.Entry
    let tree: ConversationTree
    let lane: LaneModel
    @State private var expanded = false
    @State private var groupOpen = true

    private var identifier: String { "lane.item.\(entry.id)" }

    var body: some View {
        switch entry.kind {
        case .tool(let call):
            if call.toolName == "Agent" || call.toolName == "Task" {
                let label = LaneApproval.label(LaneApproval.target(in: call.input, keys: ["description", "prompt"]) ?? call.toolName)
                DisclosureGroup(isExpanded: $groupOpen) {
                    toolContent(call)
                } label: {
                    Text(verbatim: label).font(Fonts.sans(13, weight: 650)).accessibilityIdentifier(identifier)
                }
                .padding(11)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: 8))
                .landmark("lane.subagent.\(call.toolUseId)", label: label)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    let target = LaneApproval.target(in: call.input).map { LaneApproval.label($0) }
                    let title = [LaneApproval.label(call.toolName), target].compactMap { $0 }.joined(separator: " • ")
                    Text(verbatim: title)
                        .font(Fonts.sans(13, weight: 650))
                        .lineLimit(2)
                        .landmark(identifier, label: title)
                    toolContent(call)
                }
                .padding(11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: 8))
            }
        case .thinking:
            folded(title: "Thinking", kindID: identifier, accessText: "Thinking")
        case .compaction:
            folded(title: "Compacted", kindID: "lane.compaction.\(entry.id)", accessText: "Compacted")
        case .assistant:
            let markdown = LaneMarkdown(source: entry.text)
            VStack(alignment: .leading, spacing: 4) {
                markdown.landmark(identifier, label: markdown.plainText)
                showAll
            }
        case .result(let result):
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: entry.text)
                    .foregroundStyle(result.isError ? Palette.bad : Palette.text2)
                showAll
            }
            .landmark(identifier, label: result.isError ? "Tool error: \(entry.text)" : entry.text)
        case .notice, .user:
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: entry.text)
                    .foregroundStyle(entry.kind == .notice ? Palette.muted : Palette.text)
                showAll
            }
            .padding(entry.kind == .user ? 10 : 0)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(entry.kind == .user ? Palette.selected : .clear, in: RoundedRectangle(cornerRadius: 8))
            .landmark(entry.marker ?? identifier, label: entry.text)
        }
    }

    private func toolContent(_ call: SessionAPI.ItemToolUse) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            DisclosureGroup("Input", isExpanded: $expanded) { Text(verbatim: entry.text).font(.system(size: 12, design: .monospaced)) }
            showAll
            ForEach(tree.children[call.toolUseId] ?? []) { child in
                TimelineNode(entry: child, tree: tree, lane: lane)
            }
            ForEach(tree.results[call.toolUseId] ?? []) { result in
                TimelineNode(entry: result, tree: tree, lane: lane)
            }
        }
        .font(Fonts.sans(12))
        .padding(.leading, 6)
    }

    private func folded(title: String, kindID: String, accessText: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                expanded.toggle()
            } label: {
                Label(title, systemImage: expanded ? "chevron.down" : "chevron.right")
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(kindID)
            .accessibilityLabel(expanded ? "\(accessText) • \(entry.text)" : accessText)
            if expanded {
                Text(verbatim: entry.text).textSelection(.enabled)
                showAll
            }
        }
        .foregroundStyle(Palette.muted)
        .font(Fonts.sans(12))
        .ifCompactionEntry(entry.kind == .compaction, identifier: identifier, title: title)
    }

    @ViewBuilder private var showAll: some View {
        if entry.truncated {
            Button("Show all") { Task { await lane.expand(entry) } }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
        }
    }
}

private extension View {
    @ViewBuilder func ifCompactionEntry(_ applies: Bool, identifier: String, title: String) -> some View {
        if applies { landmark(identifier, label: title) }
        else { self }
    }
}
