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
    static let ink = color(Ink.ink)
    static let inkForeground = color(Ink.inkFg)
    static let artWait = color(Ink.artWait)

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

enum PhoneSpacing {
    static let topLine: CGFloat = 46
    static let briefSubtitle: CGFloat = 6
    static let firstDecision: CGFloat = 20
    static let betweenDecisions: CGFloat = 25
    static let firstOvernight: CGFloat = 15
    static let overnightNumber: CGFloat = 62 / 3
    static let overnightGap: CGFloat = 32 - overnightNumber
    static let overnightRow: CGFloat = 34
    static let decisionParts: CGFloat = 31
    static let answerFade: CGFloat = 44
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
            .background(emphasized ? PhoneColor.ink : PhoneColor.fill, in: Capsule())
            .contentShape(Capsule())
    }
}

struct PhoneSuggestedLabel: View {
    var body: some View {
        Text("Suggested").phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap()
    }
}

struct PhoneBreadcrumb: View {
    let title: String
    var origin = "Brief"

    var body: some View {
        HStack(spacing: 6) {
            Text("\(origin) /").foregroundStyle(PhoneColor.muted).phoneWrap()
            Text(title).foregroundStyle(PhoneColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .phoneSans(16)
        .accessibilityElement(children: .combine)
    }
}

struct PhoneTopLine: View {
    let title: String
    var back: (() -> Void)? = nil
    var origin = "Brief"

    var body: some View {
        HStack(spacing: 0) {
            if let back {
                Button(action: back) {
                    IconView(name: "left", size: 22)
                        .offset(x: 2)
                        .foregroundStyle(PhoneColor.text)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Back to \(origin)")
                .accessibilityIdentifier("decision-back")
            }
            PhoneBreadcrumb(title: title, origin: origin)
                .padding(.leading, back == nil ? 16 : 0)
                .padding(.trailing, 16)
                .padding(.vertical, 5)
        }
        .frame(maxWidth: .infinity, minHeight: PhoneSpacing.topLine, alignment: .leading)
        .background(PhoneColor.background.ignoresSafeArea(edges: .top))
        .overlay(alignment: .bottom) {
            Rectangle().fill(PhoneColor.line).frame(height: 1).allowsHitTesting(false)
        }
    }
}

struct PhoneDue: View {
    let due: Cockpit.Timestamp
    let now: Date
    var compact = false
    var minutes: Int64? = nil
    var zone: TimeZone = .current

    private var display: Clock.DueDisplay {
        Clock.dueDisplay(due, now: now, zone: Clock.zone(of: due, here: zone))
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
