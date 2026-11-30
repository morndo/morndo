import AppKit
import QuartzCore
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

/// The ring (`.spin`): three quarters of a circle that turns, or with Reduce Motion on stands still or fades to and fro.
/// Core Animation turns it, in the render server, so a ring on screen costs the main thread nothing from frame to frame.
/// (Turned by SwiftUI, each frame of the turn was a transaction, and beside a chat kept as a sidebar each one laid the
/// whole conversation out again: the main thread stayed busy for as long as an ask waited: look round 07.)
struct MotionRing: NSViewRepresentable {
    let color: Color
    var lineWidth: CGFloat = 1.5
    @Environment(\.motion) private var setting

    func makeNSView(context: Context) -> RingView { RingView() }

    func updateNSView(_ view: RingView, context: Context) {
        view.show(color: NSColor(color), lineWidth: lineWidth, timing: Motion.plan(.spinner, setting).timing)
    }

    /// The layer the ring is drawn and turned in.
    final class RingView: NSView {
        private let ring = CAShapeLayer()
        private var shown: (color: NSColor, lineWidth: CGFloat, timing: Motion.Timing)?
        private var running: Motion.Timing?

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            ring.fillColor = nil
            ring.lineCap = .round
            layer?.addSublayer(ring)
            setAccessibilityElement(false)
        }

        required init?(coder: NSCoder) { nil }

        /// Clicks go to what the ring stands in (a row, a button).
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            ring.frame = bounds
            // From three o'clock clockwise to twelve, the gap at the top right, as SwiftUI's trimmed circle drew it.
            let path = CGMutablePath()
            path.addArc(center: CGPoint(x: bounds.midX, y: bounds.midY), radius: min(bounds.width, bounds.height) / 2,
                        startAngle: 0, endAngle: -1.5 * .pi, clockwise: true)
            ring.path = path
            CATransaction.commit()
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            // A layer leaving a window loses its animations; it turns again when it is back.
            running = nil
            if let shown { show(color: shown.color, lineWidth: shown.lineWidth, timing: shown.timing) }
        }

        func show(color: NSColor, lineWidth: CGFloat, timing: Motion.Timing) {
            shown = (color, lineWidth, timing)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            ring.strokeColor = color.cgColor
            ring.lineWidth = lineWidth
            CATransaction.commit()
            guard window != nil, running != timing else { return }
            running = timing
            ring.removeAllAnimations()
            switch timing {
            case .turning(let seconds):
                // Clockwise: a layer's angles turn the other way round from a flipped view's.
                let turn = CABasicAnimation(keyPath: "transform.rotation.z")
                turn.fromValue = 0
                turn.toValue = -2 * Double.pi
                turn.duration = seconds * Motion.slow
                turn.repeatCount = .infinity
                ring.add(turn, forKey: "turn")
            case .pulsing(let seconds):
                let fade = CABasicAnimation(keyPath: "opacity")
                fade.fromValue = 0.25
                fade.toValue = 1
                fade.duration = seconds * Motion.slow
                fade.autoreverses = true
                fade.repeatCount = .infinity
                fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                ring.add(fade, forKey: "pulse")
            case .none, .system, .easeOut:
                break
            }
        }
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

    /// Hands the window's Reduce Motion down to every view.
    func motionScope() -> some View {
        modifier(MotionScope())
    }
}
