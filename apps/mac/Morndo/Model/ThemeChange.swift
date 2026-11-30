import Foundation

// The workspace colour as a person changes it (mac-foundation-theming): a theme, its Strength, its Glass. Each is a
// `prefs.set` with a ThemePatch (packages/cockpit-api/schema/cockpit.schema.json); the app applies it at once and follows
// the hub's answer (`AppModel.setTheme`).

enum ThemeChange: Equatable, Sendable {
    /// A theme from the grid or the quick picker.
    case choose(ThemeChoice)
    /// Strength, 0 (subtle) to 100 (bold).
    case strength(Int)
    /// The person's own Glass, 0 to 100; nil goes back to the theme's default and clears it at the hub.
    case glass(Int?)

    /// What the hub is sent. From Ink a colour starts at the default strength, and from another colour it keeps the person's
    /// own, as the mock-up's `theme.k` does; the glass is left out unless it is what changes, and null clears it.
    func patch(from theme: Cockpit.Theme) -> Cockpit.ThemePatch {
        switch self {
        case .choose(let choice):
            if choice == .ink { return .init(id: .some(choice.known)) }
            let strength = ThemeChoice(theme.id).map { $0 != .ink } ?? false ? theme.strength : Int64(ThemeChoice.defaultStrength)
            return .init(id: .some(choice.known), strength: .some(strength))
        case .strength(let value):
            return .init(strength: .some(Int64(min(100, max(0, value)))))
        case .glass(let value):
            return .init(glass: .some(value.map { min(100, max(0, $0)) }))
        }
    }
}

extension Cockpit.Theme {
    /// The theme as the person's change leaves it, as the hub will keep it: shown before the hub has answered.
    func applying(_ change: ThemeChange) -> Cockpit.Theme {
        var next = self
        switch change {
        case .choose(let choice):
            if choice == ThemeChoice(id) { return self }
            let fromInk = ThemeChoice(id).map { $0 == .ink } ?? true
            next.id = choice.themeId
            next.name = choice.name
            if choice != .ink, fromInk { next.strength = Int64(ThemeChoice.defaultStrength) }
        case .strength(let value):
            next.strength = Int64(min(100, max(0, value)))
        case .glass(let value):
            next.glass = value.map { min(100, max(0, $0)) }
        }
        next.effectiveGlass = Int64(next.glass ?? (ThemeChoice(next.id) ?? .ink).defaultGlass)
        return next
    }

    /// The Strength a control shows: Ink has no colour to turn up, so the control rests at the default.
    var shownStrength: Int {
        ThemeChoice(id) == .ink || ThemeChoice(id) == nil ? ThemeChoice.defaultStrength : Int(strength)
    }
}

/// How a slider with a marked default behaves: the thumb settles on the default when it comes close (`.tick`).
enum SliderRule {
    struct Settled: Equatable {
        var value: Int
        var atDefault: Bool
    }

    /// The value for a raw position 0 to 100, and whether it is the default.
    static func settled(_ raw: Int, standard: Int) -> Settled {
        let clamped = min(100, max(0, raw))
        return abs(clamped - standard) <= 4 ? Settled(value: standard, atDefault: true) : Settled(value: clamped, atDefault: false)
    }
}
