import SwiftUI
import UIKit

enum PhoneDecisionBlock {
    case example(Cockpit.DecisionBlockExample)
    case copy(Cockpit.DecisionBlockCopy)
    case comparison(Cockpit.DecisionBlockComparison)
    case picture(Cockpit.DecisionBlockPicture)
    case unknown(String, text: String?)

    enum Kind { case example, copy, comparison, picture, unknown }

    init(_ block: Cockpit.DecisionBlock) {
        switch block {
        case .example(let value): self = .example(value)
        case .copy(let value): self = .copy(value)
        case .comparison(let value): self = .comparison(value)
        case .picture(let value): self = .picture(value)
        case .unknown(let tag, let text): self = .unknown(tag, text: text)
        }
    }

    var kind: Kind {
        switch self {
        case .example: .example
        case .copy: .copy
        case .comparison: .comparison
        case .picture: .picture
        case .unknown: .unknown
        }
    }

    var fallbackText: String? {
        guard case .unknown(let tag, let text) = self else { return nil }
        return Self.fallback(tag, text: text)
    }

    private static func fallback(_ tag: String, text: String?) -> String {
        text ?? "This brief includes a \(tag) block."
    }

    @MainActor @ViewBuilder func content(hub: any Hub, decision: Cockpit.DecisionId, includeTitle: Bool) -> some View {
        switch self {
        case .example(let block):
            passage(block.text, title: block.title)
        case .copy(let block):
            VStack(alignment: .leading, spacing: 8) {
                passage(block.text, title: block.title)
                Button {
                    UIPasteboard.general.string = block.text
                } label: {
                    PhonePill(title: "Copy")
                }
                .buttonStyle(.plain)
            }
        case .comparison(let block):
            VStack(alignment: .leading, spacing: 10) {
                if includeTitle, let title = block.title { Text(title).phoneSans(16, weight: 600) }
                PhoneColumns {
                    side(block.today, title: "Today", hub: hub, decision: decision)
                    side(block.after, title: "After", hub: hub, decision: decision)
                }
            }
        case .picture(let item):
            PhonePicture(item: item, hub: hub, decision: decision)
        case .unknown:
            passage(fallbackText ?? "", title: nil)
        }
    }

    @MainActor @ViewBuilder private func side(_ value: Cockpit.DecisionSide, title: String, hub: any Hub,
                                   decision: Cockpit.DecisionId) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).phoneSans(13).foregroundStyle(PhoneColor.muted)
            switch value {
            case .text(let block):
                Text(block.text).phoneSerif(21, relativeTo: .body).textSelection(.enabled)
            case .picture(let item):
                PhonePicture(item: item, hub: hub, decision: decision)
            case .unknown(let tag, let text):
                Text(Self.fallback(tag, text: text)).phoneSans(15).textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 12))
    }

    @MainActor private func passage(_ words: String, title: String?) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            if let title { Text(title).phoneSans(16, weight: 600) }
            Text(words).phoneSans(16).foregroundStyle(PhoneColor.prose)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct PhoneColumns<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @ViewBuilder let content: Content

    var body: some View {
        let columns = typeSize >= .xxLarge ? 1 : 2
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: columns),
                  alignment: .leading, spacing: 10) {
            content
        }
    }
}

private struct PhonePicture: View {
    let item: any Illustrated
    let hub: any Hub
    let decision: Cockpit.DecisionId
    @State private var loader = DecisionPictureLoad()

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let image = loader.image {
                Image(decorative: image, scale: 1)
                    .resizable().scaledToFit()
                    .accessibilityLabel(item.alt)
            } else {
                Text(item.alt).phoneSans(16).foregroundStyle(PhoneColor.secondary)
                if loader.failed {
                    Text("Picture not available").phoneSans(14).foregroundStyle(PhoneColor.muted)
                } else {
                    ProgressView().accessibilityLabel("Loading picture")
                }
            }
            if !item.caption.isEmpty {
                Text(item.caption).phoneSans(14).foregroundStyle(PhoneColor.prose)
            }
        }
        .task(id: item.id) {
            loader.reset()
            await loader.load(hub: hub, path: "/decisions/\(decision)/pictures/\(item.id)",
                              width: Int(item.width), height: Int(item.height), pixels: 1250)
        }
    }
}
