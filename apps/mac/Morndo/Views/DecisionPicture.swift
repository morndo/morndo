import ImageIO
import SwiftUI

@MainActor @Observable
final class DecisionPictureLoad {
    private(set) var image: CGImage?
    @ObservationIgnored private(set) var data: Data?
    @ObservationIgnored private var decodedPixels = 0
    var failed = false
    var large = false

    func open() { large = image != nil }

    func reset() {
        data = nil
        decodedPixels = 0
        image = nil
        failed = false
        large = false
    }

    func close() { large = false }

    nonisolated static func needsDecode(previous: Int, requested: Int) -> Bool {
        requested > previous + previous / 10
    }

    func grow(width: Int, height: Int, pixels: Int) async {
        guard let data, Self.needsDecode(previous: decodedPixels, requested: min(pixels, max(width, height))) else { return }
        await decode(data, width: width, height: height, pixels: pixels)
    }

    func load(hub: any Hub, path: String, width: Int, height: Int, pixels: Int) async {
        failed = false
        guard Self.valid(width, height), pixels > 0 else { failed = true; image = nil; return }
        do {
            let bytes: Data
            if let data {
                bytes = data
            } else {
                bytes = try await hub.get(path)
            }
            await decode(bytes, width: width, height: height, pixels: pixels)
        } catch {
            if !Task.isCancelled { failed = true; image = nil }
        }
    }

    func decode(_ bytes: Data, width: Int, height: Int, pixels: Int) async {
        guard !Task.isCancelled else { return }
        let task = Task.detached(priority: .userInitiated) {
            Self.thumbnail(bytes, width: width, height: height, pixels: pixels)
        }
        let result = await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
        guard !Task.isCancelled else { return }
        if let result {
            data = bytes
            image = result
            decodedPixels = max(result.width, result.height)
        } else if image == nil {
            failed = true
        }
    }

    nonisolated static func valid(_ width: Int, _ height: Int) -> Bool {
        (1...8192).contains(width) && (1...8192).contains(height) && width * height <= 16_000_000
    }

    private nonisolated static func thumbnail(_ data: Data, width: Int, height: Int, pixels: Int) -> CGImage? {
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard !Task.isCancelled, data.count <= 4 * 1024 * 1024,
              let source = CGImageSourceCreateWithData(data as CFData, options),
              CGImageSourceGetStatus(source) == .statusComplete,
              let type = CGImageSourceGetType(source) as String?, ["public.png", "public.jpeg"].contains(type),
              CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, options) as? [CFString: Any],
              properties[kCGImagePropertyPixelWidth] as? Int == width,
              properties[kCGImagePropertyPixelHeight] as? Int == height,
              !Task.isCancelled else { return nil }
        let settings: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: min(pixels, max(width, height)),
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let decoded = CGImageSourceCreateThumbnailAtIndex(source, 0, settings as CFDictionary)
        guard CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { return nil }
        return decoded
    }
}

protocol Illustrated {
    var id: String { get }
    var caption: String { get }
    var alt: String { get }
    var width: UInt32 { get }
    var height: UInt32 { get }
}
extension Cockpit.DecisionBlockPicture: Illustrated {}
extension Cockpit.DecisionSidePicture: Illustrated {}

#if os(macOS)
struct DecisionPicture: View {
    private let item: any Illustrated
    private let label: String?
    private let figure: Cockpit.DecisionFigure?
    private let number: Int
    private let hub: any Hub
    private let decision: Cockpit.DecisionId
    @Environment(\.displayScale) private var scale
    @State private var model = DecisionPictureLoad()
    @State private var attempt = 0
    @State private var column: CGFloat = 0
    @FocusState private var focused: Bool
    @State private var parentSize: CGSize = .zero

    private func showLarge() {
        // Pressed from VoiceOver or in the background, the app has no key window.
        let window = NSApp.keyWindow ?? NSApp.orderedWindows.first { $0.isVisible && $0.canBecomeMain }
        parentSize = window?.frame.size ?? .zero
        model.open()
    }

    init(_ item: some Illustrated, label: String?, figure: Cockpit.DecisionFigure? = nil, number: Int, hub: any Hub, decision: Cockpit.DecisionId) {
        self.item = item
        self.label = label
        self.figure = figure
        self.number = number
        self.hub = hub
        self.decision = decision
    }

    nonisolated static func valid(_ width: Int, _ height: Int) -> Bool {
        DecisionPictureLoad.valid(width, height)
    }

    nonisolated static func sheetSize(width: Int, height: Int, window: CGSize, chrome: CGSize) -> CGSize {
        let limit = CGSize(width: max(480, window.width - 80), height: max(320, window.height - 80))
        let w = CGFloat(width)
        let h = CGFloat(height)
        let ratio = max(0, min(1, (limit.width - chrome.width) / w, (limit.height - chrome.height) / h))
        return CGSize(width: min(limit.width, max(480, ceil(w * ratio) + chrome.width)),
                      height: min(limit.height, max(320, ceil(h * ratio) + chrome.height)))
    }

    nonisolated static func size(width: Int, height: Int, column: CGFloat) -> CGSize {
        guard valid(width, height), column > 0 else { return .zero }
        let ratio = min(1, column / CGFloat(width), 420 / CGFloat(height))
        return CGSize(width: CGFloat(width) * ratio, height: CGFloat(height) * ratio)
    }

    private var width: Int { Int(item.width) }
    private var height: Int { Int(item.height) }
    private var path: String { "/decisions/\(decision)/pictures/\(item.id)" }
    private var title: String { [label, item.alt].compactMap { $0 }.joined(separator: ", ") }
    private var caption: some View {
        Text(verbatim: item.caption).style(Styles.prose)
            .fixedSize(horizontal: false, vertical: true)
    }

    var body: some View {
        @Bindable var load = model
        let box = Self.size(width: width, height: height, column: column)
        let pixels = Int(ceil(max(box.width, box.height) * scale))
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            if let label { Text(verbatim: label).style(Styles.itemTitle).accessibilityAddTraits(.isHeader) }
            Group {
                if model.failed {
                    unavailable
                } else if let image = model.image {
                    Button { showLarge() } label: {
                        Image(decorative: image, scale: scale).resizable()
                            .frame(width: box.width, height: box.height)
                    }
                    .buttonStyle(.plain)
                    .focused($focused)
                    .onKeyPress(.return) { showLarge(); return .handled }
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityAddTraits(.isImage)
                } else {
                    Color.clear.frame(width: box.width, height: box.height)
                }
            }
            .frame(maxWidth: .infinity, minHeight: box.height, alignment: .leading)
            caption
            if let figure, let label { ComparisonFigure(figure: figure, side: label) }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { column = $0 }
        .padding(Tokens.Space.sp4)
        .background(BoxGround())
        .landmark("decision.picture.\(number)", label: title)
        .onDisappear { model.reset() }
        .task(id: column > 0 ? attempt : nil) {
            guard column > 0 else { return }
            // The id is a single path component supplied by the hub.
            guard item.id.wholeMatch(of: /[A-Za-z0-9_-]+(?:\.(?:jpg|png))?/) != nil else { model.failed = true; return }
            await model.load(hub: hub, path: path, width: width, height: height, pixels: pixels)
        }
        // Keep the first request alive through a resize, then catch up from memory.
        .task(id: model.image == nil ? nil : pixels) {
            await model.grow(width: width, height: height, pixels: pixels)
        }
        .sheet(isPresented: $load.large, onDismiss: { focused = true }) {
            if let bytes = model.data {
                DecisionLargePicture(bytes: bytes, window: parentSize, width: width, height: height, alt: title, caption: item.caption)
            }
        }
    }

    private var unavailable: some View {
        VStack(spacing: Tokens.Space.sp3) {
            Text(verbatim: item.alt).style(Styles.prose)
            Text("Picture not available").style(Styles.itemTitle)
            Button("Try again") { model.reset(); attempt += 1 }.buttonStyle(LinkButtonStyle())
        }
    }
}

private struct DecisionLargePicture: View {
    let bytes: Data
    let window: CGSize
    let width: Int
    let height: Int
    let alt: String
    let caption: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.displayScale) private var scale
    @State private var model = DecisionPictureLoad()
    @State private var full = false
    @State private var footerHeight: CGFloat = 0
    @State private var attempt = 0

    var body: some View {
        let gap = Tokens.Space.sp4
        let chrome = CGSize(width: 2 * gap, height: 3 * gap + footerHeight)
        let sheet = DecisionPicture.sheetSize(width: width, height: height, window: window, chrome: chrome)
        let action = Text(verbatim: full ? "Fit to window" : "Show full size")
        VStack(spacing: gap) {
            GeometryReader { area in
                let ratio = full ? 1 : min(1, area.size.width / CGFloat(width), area.size.height / CGFloat(height))
                let size = CGSize(width: CGFloat(width) * ratio, height: CGFloat(height) * ratio)
                ScrollView(full ? [.horizontal, .vertical] : []) {
                    VStack(spacing: gap) {
                        if let image = model.image {
                            Button { full.toggle() } label: {
                                Image(decorative: image, scale: scale).resizable().frame(width: size.width, height: size.height)
                            }
                            .buttonStyle(.plain)
                            .help(action)
                            .accessibilityHint(action)
                            .accessibilityLabel(Text(verbatim: alt))
                            .accessibilityAddTraits(.isImage)
                        } else if model.failed {
                            Text(verbatim: alt).style(Styles.prose)
                            Text("Picture not available").style(Styles.itemTitle)
                            Button("Try again") { model.reset(); attempt += 1 }.buttonStyle(LinkButtonStyle())
                        }
                    }
                    .frame(minWidth: area.size.width, minHeight: area.size.height, alignment: .center)
                }
                .frame(width: area.size.width, height: area.size.height)
                .task(id: "\(attempt)-\(size)") {
                    guard size.width > 0, size.height > 0 else { return }
                    await model.decode(bytes, width: width, height: height, pixels: Int(ceil(max(size.width, size.height) * scale)))
                }
            }
            VStack(spacing: gap) {
                Text(verbatim: caption).style(Styles.prose).fixedSize(horizontal: false, vertical: true)
                Button("Close") { dismiss() }.buttonStyle(PillButtonStyle(kind: .quiet)).keyboardShortcut(.cancelAction)
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footerHeight = $0 }
        }
        .padding(gap)
        .frame(width: sheet.width, height: sheet.height)
        .onDisappear { model.reset() }
        .landmark("decision.picture.large", label: alt)
    }
}
#endif
