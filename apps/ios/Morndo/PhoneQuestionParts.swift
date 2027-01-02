import SwiftUI
import UIKit

/// The pieces the pages of the question path share.

/// A painting from the bundle, replaced by the brief's own when the hub serves it.
struct PhonePainting: View {
    nonisolated static let count = 14
    nonisolated static let seaport = 9

    let index: Int
    let artwork: Cockpit.Artwork?
    let hub: any Hub
    @State private var image: UIImage?

    var body: some View {
        GeometryReader { size in
            ZStack {
                PhoneColor.background
                if let image {
                    let crop = PhoneArtworkCrop.frame(image: image.size, viewport: size.size)
                    Image(uiImage: image)
                        .resizable()
                        .frame(width: crop.width, height: crop.height)
                        .position(x: crop.midX, y: crop.midY)
                }
            }
            .clipped()
        }
        .accessibilityHidden(true)
        .task(id: "\(index) \(artwork?.src ?? "")") { await load() }
    }

    private func load() async {
        let prefix = String(format: "%02d-", index)
        let files = Bundle.main.urls(forResourcesWithExtension: "webp", subdirectory: nil) ?? []
        image = files.first { $0.lastPathComponent.hasPrefix(prefix) }.flatMap { UIImage(contentsOfFile: $0.path) }
        let api = "/api/cockpit/"
        guard let artwork, Int(artwork.index) == index, artwork.src.hasPrefix(api),
              let data = try? await hub.get(String(artwork.src.dropFirst(api.count - 1))),
              let remote = UIImage(data: data), !Task.isCancelled else { return }
        image = remote
    }
}

enum PhoneArtworkCrop {
    static func frame(image: CGSize, viewport: CGSize) -> CGRect {
        guard image.width > 0, image.height > 0 else { return .zero }
        let scale = max(viewport.width / image.width, viewport.height / image.height)
        let width = image.width * scale
        let height = image.height * scale
        return CGRect(x: (viewport.width - width) / 2, y: (viewport.height - height) * 0.75,
                      width: width, height: height)
    }
}

/// The page colour over a painting, by distance from the top of the screen. The stills set how bright each page is.
enum PhoneVeil {
    /// The painting holds the page: only the header and the foot are veiled.
    case cover
    /// Reading, choosing and writing: a clear strip under the header (stills p2 to p4).
    case question
    /// A large title stands on the painting: "All done" and the list (stills p7 and p8).
    case title

    var stops: [(y: CGFloat, opacity: Double)] {
        switch self {
        case .cover: [(0, PhoneScrim.underWords), (130, PhoneScrim.underWords), (210, 0)]
        case .question: [(0, 0.8), (94, 0.73), (146, 0)]
        case .title: [(0, 0.8), (94, 0.73), (146, 0), (202, 0), (256, 0.87), (306, 1)]
        }
    }
}

struct PhoneBackdrop: View {
    let painting: PhonePainting
    let height: CGFloat
    var veil = PhoneVeil.cover

    var body: some View {
        painting
            .frame(height: height)
            .overlay(alignment: .top) {
                let end = veil.stops.last?.y ?? 1
                LinearGradient(stops: veil.stops.map {
                    .init(color: PhoneColor.background.opacity($0.opacity), location: $0.y / end)
                }, startPoint: .top, endPoint: .bottom)
                .frame(height: end)
            }
            .overlay(alignment: .bottom) {
                // A title page's veil already ends in the page colour.
                if veil != .title {
                    LinearGradient(colors: [PhoneColor.background.opacity(0), PhoneColor.background],
                                   startPoint: .top, endPoint: .bottom)
                        .frame(height: height * 0.3)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .ignoresSafeArea()
            .accessibilityHidden(true)
    }
}

extension View {
    /// Keeps words readable wherever the layout puts them over a painting. The veil rises over `ramp` points above them.
    func phoneScrim(ramp: CGFloat = 110) -> some View {
        background {
            VStack(spacing: 0) {
                LinearGradient(colors: [PhoneColor.background.opacity(0),
                                        PhoneColor.background.opacity(PhoneScrim.underWords)],
                               startPoint: .top, endPoint: .bottom)
                    .frame(height: ramp)
                LinearGradient(colors: [PhoneColor.background.opacity(PhoneScrim.underWords), PhoneColor.background],
                               startPoint: .top, endPoint: .bottom)
            }
            .padding(.top, -ramp)
            .padding(.bottom, -600)
            .padding(.horizontal, -24)
            .allowsHitTesting(false)
        }
    }

    /// Fades a page in and lifts it a little. Reduce Motion swaps at once.
    func phoneArrives() -> some View { modifier(PhoneArrival()) }
}

private struct PhoneArrival: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var arrived = false

    func body(content: Content) -> some View {
        content
            .opacity(arrived || reduceMotion ? 1 : 0)
            .offset(y: arrived || reduceMotion ? 0 : 8)
            .onAppear {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.28)) { arrived = true }
            }
    }
}

/// Who or where on the left, the brief's name in the middle, the place in the queue on the right.
struct PhonePathHeader<Leading: View, Trailing: View>: View {
    let title: String
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                leading.frame(maxWidth: .infinity, alignment: .leading)
                name.fixedSize()
                trailing.frame(maxWidth: .infinity, alignment: .trailing)
            }
            VStack(spacing: 2) {
                HStack(spacing: 8) {
                    leading
                    Spacer(minLength: 0)
                    trailing
                }
                name.multilineTextAlignment(.center).phoneWrap()
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .foregroundStyle(PhoneColor.white)
        .padding(.horizontal, 22)
        .frame(maxWidth: .infinity, minHeight: 52)
    }

    private var name: some View {
        Text(title).phoneSerif(21, italic: true, relativeTo: .body).accessibilityAddTraits(.isHeader)
    }
}

struct PhoneCountButton: View {
    let path: PhonePath
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 7) {
                VStack(spacing: 3) {
                    ForEach(0..<3, id: \.self) { _ in
                        HStack(spacing: 2) {
                            RoundedRectangle(cornerRadius: 1, style: .continuous).frame(width: 2, height: 2)
                            RoundedRectangle(cornerRadius: 1, style: .continuous).frame(width: 10, height: 2)
                        }
                    }
                }
                .accessibilityHidden(true)
                Text("\(path.position) of \(path.count)").phoneSans(15, weight: 600).monospacedDigit().fixedSize()
            }
            .padding(.horizontal, 12)
            .frame(minWidth: 44, minHeight: 44)
            .background(PhoneColor.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(PhoneColor.edge))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(path.position) of \(path.count)")
        .accessibilityHint("Shows the list of questions")
        .accessibilityIdentifier("question-count")
    }
}

struct PhoneSegments: View {
    let path: PhonePath

    var body: some View {
        Group {
            if path.segmented {
                HStack(spacing: 6) {
                    ForEach(Array(path.lit.enumerated()), id: \.offset) { _, lit in segment(lit) }
                }
            } else {
                GeometryReader { size in
                    segment(false).overlay(alignment: .leading) {
                        segment(true).frame(width: size.size.width * CGFloat(path.position) / CGFloat(max(1, path.count)))
                    }
                }
                .frame(height: 3)
            }
        }
        .padding(.horizontal, 26)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Question \(path.position) of \(path.count), \(path.otherOpen) still open")
    }

    private func segment(_ lit: Bool) -> some View {
        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
            .fill(lit ? PhoneColor.sun : PhoneColor.white.opacity(0.35))
            .frame(height: 3)
    }
}

struct PhoneActionButton: View {
    enum Tone { case sun, ink, quiet }

    let title: String
    var tone = Tone.sun
    var arrow = false
    var wide = true
    /// The quiet button beside a row.
    var small = false
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        HStack(spacing: 10) {
            Text(title).phoneSans(small ? 15 : 17, weight: small ? 500 : 600).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            if arrow && isEnabled { IconView(name: "arrow-right", size: 18).accessibilityHidden(true) }
        }
        .foregroundStyle(foreground)
        .padding(.horizontal, 18)
        .padding(.vertical, 8)
        .frame(maxWidth: wide ? .infinity : nil, minHeight: wide ? 56 : small ? 44 : 48)
        .background(background, in: RoundedRectangle(cornerRadius: wide ? PhoneRadius.primary : PhoneRadius.quiet, style: .continuous))
        .contentShape(Rectangle())
    }

    private var foreground: Color {
        guard isEnabled else { return PhoneColor.secondary }
        return tone == .quiet ? PhoneColor.text : PhoneColor.inkForeground
    }

    private var background: Color {
        guard isEnabled else { return PhoneColor.field }
        return switch tone {
        case .sun: PhoneColor.sun
        case .ink: PhoneColor.ink
        case .quiet: PhoneColor.field
        }
    }
}

struct PhoneCoverTitle: View {
    let title: String
    var size: CGFloat = 44

    var body: some View {
        PhoneCentredLines {
            Text(title)
                .phoneSerif(size, weight: 500, relativeTo: .largeTitle)
                .foregroundStyle(PhoneColor.white)
                .tracking(-0.8)
                .multilineTextAlignment(.center)
                .phoneWrap()
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }
}

/// `BalancedLines` for a centred title: equally long lines, in the middle.
private struct PhoneCentredLines: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let text = subviews.first else { return .zero }
        guard let width = proposal.width, width.isFinite else { return text.sizeThatFits(proposal) }
        return CGSize(width: width, height: text.sizeThatFits(ProposedViewSize(width: width, height: nil)).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let text = subviews.first else { return }
        let width = BalancedLines.balancedWidth(bounds.width) {
            text.sizeThatFits(ProposedViewSize(width: $0, height: nil)).height
        }
        text.place(at: CGPoint(x: bounds.midX, y: bounds.minY), anchor: .top,
                   proposal: ProposedViewSize(width: width, height: bounds.height))
    }
}

/// The accepted answer, at most three lines.
struct PhoneSavedWords: View {
    let words: String

    var body: some View {
        Text(words)
            .phoneSerif(42, weight: 500, relativeTo: .largeTitle)
            .foregroundStyle(PhoneColor.white)
            .tracking(-0.8)
            .multilineTextAlignment(.center)
            .lineLimit(3)
            .truncationMode(.tail)
    }
}

/// "Website · Today, 18:00", spoken as "Website, Due today, 18:00".
struct PhoneTopicLine: View {
    let topic: String
    let due: Cockpit.Timestamp?
    let now: Date
    let zone: TimeZone
    var note: String? = nil

    var body: some View {
        let words = note ?? due.flatMap { due in
            let display = Clock.dueDisplay(due, now: now, zone: zone)
            return display.words == "No deadline" ? nil : display.words
        }
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 18) {
                Text(topic)
                if let words {
                    Text("\u{B7}")
                    Text(words)
                }
            }
            .fixedSize()
            VStack(spacing: 2) {
                Text(topic).phoneWrap()
                if let words { Text(words).phoneWrap() }
            }
            .multilineTextAlignment(.center)
        }
        .phoneSerif(18, italic: true, relativeTo: .body)
        .foregroundStyle(PhoneColor.sun)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([topic, note ?? due.map { PhoneDue(due: $0, now: now, zone: zone).words }]
            .compactMap { $0 }.joined(separator: ", "))
    }
}
