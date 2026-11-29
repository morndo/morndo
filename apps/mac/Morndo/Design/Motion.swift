import SwiftUI

/// Every motion the app makes, and what Reduce Motion makes of it (LD6 of the look slice). This file is the only place
/// that builds an animation or a transition for a view: the views ask for a kind of motion by name, and the plan for the
/// current setting says what it is. With Reduce Motion off the plans are the app's motion as it was drawn (the durations
/// and curves below are those values, not new ones). With it on, travel and scale go (Apple's Human Interface Guidelines,
/// Accessibility: "reducing automatic and repetitive animations, including zooming, scaling, and peripheral motion" and
/// "Replacing transitions in x-, y-, and z-axes with fades to avoid motion"): a panel appears or goes at once, the floating
/// chat and a note fade for a moment, a press shows by its tint, a scroll jumps, the starting ring stands still.
///
/// The setting is the system's (`accessibilityReduceMotion`), read once at the window's root (`MotionScope`) and handed
/// down as `\.motion`; a debug build can force it for tests and captures, a release build cannot. System sheets,
/// popovers, menus and windows are AppKit's and follow the setting on their own.
enum Motion {
    /// The motions the app has, one per thing that moves.
    enum Kind: CaseIterable, Sendable {
        /// The sidebar collapsing or expanding.
        case sidebar
        /// The chat kept as a sidebar, opening or closing.
        case dockedChat
        /// The floating chat, opening or closing.
        case floatingChat
        /// The chat's scroll to a new message.
        case chatScroll
        /// The brief's done note replacing a decision's buttons, and back (Approve and Undo).
        case briefNote
        /// A press on a pill button or an action card.
        case press
        /// A disclosure row ("what it did", "Thinking") opening or closing its detail.
        case disclosure
        /// The ring while a lane starts.
        case spinner
        /// The decide bar moving to make room for the floating chat.
        case decisionBar
        /// The palette's own fade.
        case palette
        /// The brief's picture fading in when it has loaded.
        case picture
    }

    /// How long and in which curve a change runs.
    enum Timing: Equatable, Sendable {
        /// No animation: the change happens at once.
        case none
        /// SwiftUI's own default animation (`withAnimation { }`).
        case system
        case easeOut(Double)
        /// Linear and repeating, a full turn each time (the ring).
        case turning(Double)
        /// Ease in and out, to and fro, repeating (a ring that cannot turn).
        case pulsing(Double)
    }

    /// What a view does as it enters and leaves.
    enum Change: Equatable, Sendable {
        case none
        case fade
        case slide(Edge)
        case scaleFade(scale: Double, from: UnitPoint)
        /// A fade and a move from the edge together.
        case fadeSlide(Edge)
    }

    /// What a kind of motion is.
    struct Plan: Equatable, Sendable {
        var timing: Timing
        var change: Change = .none
        /// What a pressed control shrinks to; 1 is no scale.
        var pressScale = 1.0
        /// Whether a pressed control shows it by its tint.
        var pressTint = false
    }

    /// What a ring that cannot turn does: stand still, or fade slowly in and out.
    enum ReducedSpinner: Equatable, Sendable {
        case still, pulse
    }

    /// The setting a view reads: the system's Reduce Motion, or what a debug build forces.
    struct Setting: Equatable, Sendable {
        var reduced: Bool
        var reducedSpinner: ReducedSpinner = .still

        static let off = Setting(reduced: false)
        static let on = Setting(reduced: true)
    }

    /// The plan for a kind of motion under a setting.
    static func plan(_ kind: Kind, _ setting: Setting) -> Plan {
        guard setting.reduced else { return today(kind) }
        switch kind {
        case .sidebar, .dockedChat, .chatScroll, .disclosure, .decisionBar:
            // No slide, no animated width, no animated height, no animated scroll: the change happens at once.
            return Plan(timing: .none)
        case .floatingChat:
            return Plan(timing: .easeOut(0.2), change: .fade)
        case .briefNote:
            return Plan(timing: .easeOut(Tokens.Duration.tFast), change: .fade)
        case .press:
            return Plan(timing: .none, pressTint: true)
        case .spinner:
            return Plan(timing: setting.reducedSpinner == .pulse ? .pulsing(1.2) : .none)
        case .palette, .picture:
            return today(kind)
        }
    }

    /// The motion as the app has drawn it, with Reduce Motion off.
    private static func today(_ kind: Kind) -> Plan {
        switch kind {
        case .sidebar: Plan(timing: .easeOut(Tokens.Duration.tMove), change: .slide(.leading))
        case .dockedChat: Plan(timing: .easeOut(Tokens.Duration.tMove), change: .slide(.trailing))
        case .floatingChat:
            Plan(timing: .easeOut(Tokens.Duration.tMove), change: .scaleFade(scale: 0.96, from: .bottomTrailing))
        case .chatScroll: Plan(timing: .system)
        case .briefNote: Plan(timing: .easeOut(0.3), change: .fadeSlide(.top))
        case .press: Plan(timing: .easeOut(Tokens.Duration.tFast), pressScale: 0.97)
        case .disclosure: Plan(timing: .easeOut(Tokens.Duration.tFast), change: .fade)
        case .spinner: Plan(timing: .turning(0.8))
        case .decisionBar: Plan(timing: .easeOut(Tokens.Duration.tMove))
        case .palette, .picture: Plan(timing: .none, change: .fade)
        }
    }

    // MARK: Building

    /// A debug build can stretch every duration for a capture (`MORNDO_MOTION_SLOW=8` runs the motion eight times slower).
    /// A release build has no such thing.
    static let slow: Double = {
        #if DEBUG
        if let text = ProcessInfo.processInfo.environment["MORNDO_MOTION_SLOW"], let factor = Double(text), factor >= 1, factor <= 40 {
            return factor
        }
        #endif
        return 1
    }()

    /// The animation of a timing; nil where the change happens at once.
    static func animation(_ timing: Timing, slow: Double = Motion.slow) -> Animation? {
        let base: Animation
        switch timing {
        case .none: return nil
        case .system: base = .default
        case .easeOut(let seconds): base = .easeOut(duration: seconds)
        case .turning(let seconds): base = .linear(duration: seconds).repeatForever(autoreverses: false)
        case .pulsing(let seconds): base = .easeInOut(duration: seconds).repeatForever(autoreverses: true)
        }
        return slow == 1 ? base : base.speed(1 / slow)
    }

    /// The transition of a change.
    static func transition(_ change: Change) -> AnyTransition {
        switch change {
        case .none: .identity
        case .fade: .opacity
        case .slide(let edge): .move(edge: edge)
        case .scaleFade(let scale, let anchor): .scale(scale: scale, anchor: anchor).combined(with: .opacity)
        case .fadeSlide(let edge): .opacity.combined(with: .move(edge: edge))
        }
    }

    /// Runs a state change with a kind of motion (`withAnimation`): a click on a disclosure, the chat's scroll.
    @MainActor
    static func perform(_ kind: Kind, _ setting: Setting, _ body: () -> Void) {
        withAnimation(animation(plan(kind, setting).timing), body)
    }

    // MARK: The setting

    /// What a debug build was told to do about Reduce Motion (`MORNDO_REDUCE_MOTION`: `1` on, `0` off, `pulse` on with a
    /// ring that fades instead of standing still); nil when it was told nothing. A release build is never told.
    static func debugOverride(_ environment: [String: String]) -> Setting? {
        #if DEBUG
        switch environment["MORNDO_REDUCE_MOTION"] {
        case "1": return .on
        case "pulse": return Setting(reduced: true, reducedSpinner: .pulse)
        case "0": return .off
        default: return nil
        }
        #else
        return nil
        #endif
    }

    /// The system's setting, unless a debug build was told otherwise.
    static func resolve(system: Bool, override: Setting?) -> Setting {
        override ?? Setting(reduced: system)
    }
}

extension EnvironmentValues {
    /// Reduce Motion as the app reads it, set once at the window's root.
    @Entry var motion = Motion.Setting.off
}

/// Reads the system's Reduce Motion once and hands it down to every view (`\.motion`).
struct MotionScope: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var system

    func body(content: Content) -> some View {
        content.environment(\.motion, Motion.resolve(system: system, override: Motion.debugOverride(ProcessInfo.processInfo.environment)))
    }
}

/// The animation of a kind of motion, for a value.
private struct MotionAnimation<Value: Equatable>: ViewModifier {
    @Environment(\.motion) private var setting
    let kind: Motion.Kind
    let value: Value

    func body(content: Content) -> some View {
        content.animation(Motion.animation(Motion.plan(kind, setting).timing), value: value)
    }
}

/// The transition of a kind of motion.
private struct MotionTransition: ViewModifier {
    @Environment(\.motion) private var setting
    let kind: Motion.Kind

    func body(content: Content) -> some View {
        content.transition(Motion.transition(Motion.plan(kind, setting).change))
    }
}

/// A press: the control shrinks a little, or, with Reduce Motion on, does not.
private struct MotionPress: ViewModifier {
    @Environment(\.motion) private var setting
    let pressed: Bool

    func body(content: Content) -> some View {
        let plan = Motion.plan(.press, setting)
        content
            .scaleEffect(pressed ? plan.pressScale : 1)
            .animation(Motion.animation(plan.timing), value: pressed)
    }
}

/// The ring: it turns, or with Reduce Motion on it stands still or fades to and fro.
private struct MotionSpin: ViewModifier {
    @Environment(\.motion) private var setting
    @State private var started = false

    func body(content: Content) -> some View {
        let timing = Motion.plan(.spinner, setting).timing
        Group {
            switch timing {
            case .turning:
                content.rotationEffect(.degrees(started ? 360 : 0))
            case .pulsing:
                content.opacity(started ? 1 : 0.25)
            default:
                content
            }
        }
        .animation(Motion.animation(timing), value: started)
        .onAppear { started = true }
    }
}

extension View {
    /// Animates changes of `value` as a kind of motion does.
    func motionAnimation<Value: Equatable>(_ kind: Motion.Kind, value: Value) -> some View {
        modifier(MotionAnimation(kind: kind, value: value))
    }

    /// Enters and leaves as a kind of motion does.
    func motionTransition(_ kind: Motion.Kind) -> some View {
        modifier(MotionTransition(kind: kind))
    }

    /// Shrinks while pressed, as the press motion does.
    func motionPress(_ pressed: Bool) -> some View {
        modifier(MotionPress(pressed: pressed))
    }

    /// Turns, as the starting ring does.
    func motionSpin() -> some View {
        modifier(MotionSpin())
    }

    /// Hands the window's Reduce Motion down to every view.
    func motionScope() -> some View {
        modifier(MotionScope())
    }
}
