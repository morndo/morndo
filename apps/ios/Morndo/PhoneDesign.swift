import SwiftUI
import UIKit

private typealias Ink = Tokens.Color

enum PhoneColor {
    static let background = color(Ink.bg)
    static let surface = color(Ink.surface)
    static let field = color(Ink.field)
    static let fill = color(Ink.fill)
    static let rim = color(Ink.rim)
    static let line = color(Ink.line)
    static let line2 = color(Ink.line2)
    static let text = color(Ink.text)
    static let white = color(Ink.textHi)
    static let secondary = color(Ink.text2)
    static let muted = color(Ink.muted)
    static let prose = color(Ink.prose)
    static let sun = color(Ink.sun)
    static let ok = color(Ink.ok)
    static let warn = color(Ink.warn)
    static let bad = color(Ink.bad)
    static let ink = color(Ink.ink)
    static let inkForeground = color(Ink.inkFg)
    static let artWait = color(Ink.artWait)
    static let edge = color(Ink.edge)

    private static func color(_ rgba: RGBA) -> Color {
        Color(.sRGB, red: rgba.red / 255, green: rgba.green / 255, blue: rgba.blue / 255, opacity: rgba.alpha)
    }
}

private struct PhoneType: ViewModifier {
    enum Face { case serif, italic, sans, mono }
    let face: Face
    let weight: CGFloat
    @ScaledMetric private var size: CGFloat

    init(_ face: Face, size: CGFloat, weight: CGFloat, relativeTo style: Font.TextStyle) {
        self.face = face
        self.weight = weight
        _size = ScaledMetric(wrappedValue: size, relativeTo: style)
    }

    func body(content: Content) -> some View {
        content.font(font)
    }

    private var font: Font {
        switch face {
        case .serif: Fonts.serif(size, weight: weight)
        case .italic: Fonts.serif(size, weight: weight, italic: true)
        case .sans: Fonts.sans(size, weight: weight)
        case .mono: Fonts.mono(size)
        }
    }
}

extension View {
    func phoneWrap() -> some View {
        lineLimit(nil).fixedSize(horizontal: false, vertical: true)
    }

    func phoneSerif(_ size: CGFloat, weight: CGFloat = 400, italic: Bool = false,
                    relativeTo: Font.TextStyle = .title) -> some View {
        modifier(PhoneType(italic ? .italic : .serif, size: size, weight: weight, relativeTo: relativeTo))
    }

    func phoneSans(_ size: CGFloat, weight: CGFloat = 400, relativeTo: Font.TextStyle = .body) -> some View {
        modifier(PhoneType(.sans, size: size, weight: weight, relativeTo: relativeTo))
    }

    func phoneMono(_ size: CGFloat) -> some View {
        modifier(PhoneType(.mono, size: size, weight: 400, relativeTo: .caption))
    }
}

/// The shape of a page that is still being read.
struct PhoneLoading: View {
    let label: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach([1, 0.86, 0.6], id: \.self) { share in
                Rectangle().fill(PhoneColor.fill).frame(height: 14)
                    .scaleEffect(x: share, anchor: .leading)
                    .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement()
        .accessibilityLabel(label)
    }
}

struct PhonePill: View {
    let title: String
    var emphasized = false
    var fullWidth = false
    var inset: CGFloat = 14

    var body: some View {
        Text(title)
            .phoneSans(15, weight: emphasized ? 600 : 500, relativeTo: .subheadline)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, inset)
            .padding(.vertical, 6)
            .frame(minWidth: 44, minHeight: 44)
            .frame(maxWidth: fullWidth ? .infinity : nil)
            .foregroundStyle(emphasized ? PhoneColor.inkForeground : PhoneColor.text)
            .background(emphasized ? PhoneColor.ink : PhoneColor.fill, in: RoundedRectangle(cornerRadius: PhoneRadius.quiet, style: .continuous))
            .contentShape(Rectangle())
    }
}

struct PhoneSuggestedLabel: View {
    var body: some View {
        Text("Suggested").phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap()
    }
}

struct PhoneDue: View {
    let due: Cockpit.Timestamp
    let now: Date
    var compact = false
    var minutes: Int64? = nil
    var zone: TimeZone = .current

    private var display: Clock.DueDisplay {
        Clock.dueDisplay(due, now: now, zone: zone)
    }

    var words: String { Self.line(display.label, compact: compact, minutes: minutes) }
    var showsWarning: Bool { display.today || display.words == "Overdue" }

    var body: some View {
        HStack(spacing: 6) {
            if showsWarning {
                Circle().fill(PhoneColor.warn).frame(width: 7, height: 7).accessibilityHidden(true)
            }
            Text(words).phoneWrap()
        }
        .accessibilityElement(children: .combine)
    }

    static func line(_ due: String, compact: Bool, minutes: Int64?) -> String {
        let when = compact && due.hasPrefix("Due today") ? "Today" : due
        guard let minutes, minutes > 0 else { return when }
        return when.isEmpty ? "\(minutes) min" : "\(when) · \(minutes) min"
    }
}

/// The corners of the approved stills: flatter than a capsule, and continuous.
enum PhoneRadius {
    static let primary: CGFloat = 16
    static let quiet: CGFloat = 13
    static let bar: CGFloat = 18
}
