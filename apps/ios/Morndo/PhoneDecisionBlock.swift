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
                if includeTitle, let title = block.title { Text(title).phoneSans(16, weight: 600).phoneWrap() }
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
            switch value {
            case .text(let block):
                sideName(title).accessibilityHidden(block.figure != nil)
                passage(block.text, title: nil)
                if let figure = block.figure { sideDetails(title, figure: figure, showsName: false) }
            case .picture(let item):
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: item.caption.isEmpty ? title : item.caption)
                        .phoneSans(17, weight: 600).phoneWrap()
                        .accessibilityHidden(item.figure != nil)
                    PhonePicture(item: item, hub: hub, decision: decision, showsCaption: false)
                    sideDetails(title, caption: item.caption, figure: item.figure, showsCaption: false)
                }
            case .unknown(let tag, let text):
                sideName(title)
                Text(Self.fallback(tag, text: text)).phoneSans(15).textSelection(.enabled).phoneWrap()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @MainActor private func sideName(_ text: String) -> some View {
        Text(verbatim: text).phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap()
    }

    @MainActor @ViewBuilder private func sideDetails(_ title: String, caption: String? = nil,
                                                     figure: Cockpit.DecisionFigure?, showsName: Bool = true,
                                                     showsCaption: Bool = true) -> some View {
        let caption = caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let details = VStack(alignment: .leading, spacing: 3) {
            if showsName && showsCaption { sideName(title) }
            if showsCaption && !caption.isEmpty {
                Text(verbatim: caption).phoneSans(14).foregroundStyle(PhoneColor.prose).phoneWrap()
            }
            if let figure {
                Text(verbatim: figure.value).phoneSerif(21, weight: 500, relativeTo: .body).phoneWrap()
                if let note = figure.note { sideName(note) }
            }
        }
        if let figure {
            details.accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: figure.label(for: title)))
                .accessibilityValue(Text(verbatim: caption))
        } else {
            details
        }
    }

    @MainActor private func passage(_ words: String, title: String?) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            if let title { Text(title).phoneSans(16, weight: 600).phoneWrap() }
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

struct PhonePendingPictures: PreferenceKey {
    static let defaultValue = 0
    static func reduce(value: inout Int, nextValue: () -> Int) { value += nextValue() }
}

private struct PhonePicture: View {
    let item: any Illustrated
    let hub: any Hub
    let decision: Cockpit.DecisionId
    var showsCaption = true
    @State private var loader = DecisionPictureLoad()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if loader.failed {
                Text(item.alt).phoneSans(16).foregroundStyle(PhoneColor.secondary).phoneWrap()
                Text("Picture not available").phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
            } else {
                GeometryReader { geometry in
                    Group {
                        if let image = loader.image {
                            Image(image, scale: 1, label: Text(item.alt))
                                .resizable().scaledToFit()
                        } else {
                            ProgressView().accessibilityLabel("Loading picture")
                        }
                    }
                    .frame(width: geometry.size.width, height: geometry.size.height)
                }
                .aspectRatio(CGFloat(max(1, item.width)) / CGFloat(max(1, item.height)), contentMode: .fit)
                .frame(maxHeight: 420)
                .background(PhoneColor.field)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            if showsCaption && !item.caption.isEmpty {
                Text(item.caption).phoneSans(14).foregroundStyle(PhoneColor.prose).phoneWrap()
            }
        }
        .preference(key: PhonePendingPictures.self, value: loader.image == nil && !loader.failed ? 1 : 0)
        .task(id: item.id) {
            loader.reset()
            await loader.load(hub: hub, path: "/decisions/\(decision)/pictures/\(item.id)",
                              width: Int(item.width), height: Int(item.height), pixels: 1250)
        }
    }
}
