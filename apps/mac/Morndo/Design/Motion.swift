import AppKit
import QuartzCore
import SwiftUI

/// Every motion the app makes, and what Reduce Motion makes of it (LD6 of the look slice). This file is the only place
/// that builds an animation or a transition for a view: the views ask for a kind of motion by name, and the plan for the
/// current setting, and for what started the change, says what it is.
///
/// With Reduce Motion off (LD7, the owner's choice of 29 November): a panel moved from the keyboard (the sidebar by ⌃⌘S,
/// the chat by ⌘J, Escape) snaps into place, and the same move started by a click eases out strongly in 180 ms
/// (`timingCurve(0.23, 1, 0.32, 1)`; it replaced the 0.28 s width animation); the chat's scroll to someone else's new
/// message takes 180 ms on the same curve, and is at the person's own message at once; the brief's done note fades in
/// 150 ms and does not travel. The rest is the motion as it was drawn. Apple's Human Interface Guidelines, Motion: "Aim
/// for brevity and precision in feedback animations" and "generally avoid adding motion to UI interactions that occur
/// frequently".
///
/// With Reduce Motion on, travel and scale go (the guidelines, Accessibility: "reducing automatic and repetitive
/// animations, including zooming, scaling, and peripheral motion" and "Replacing transitions in x-, y-, and z-axes with
/// fades to avoid motion"): a panel appears or goes at once, the floating chat (from a click) and a note fade for a
/// moment, a press shows by its tint, a scroll jumps, the starting ring stands still.
///
/// The setting is the system's (`accessibilityReduceMotion`), read once at the window's root (`MotionScope`) and handed
/// down as `\.motion`; a debug build can force it for tests and captures, a release build cannot. What started a panel's
/// move is AppKit's current event, noted by the model as the move is made (`AppModel.panelTrigger`). System sheets,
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
        /// The chat's scroll to a new message someone else wrote.
        case chatScroll
        /// The chat's scroll to the person's own message (or change request), as they send it.
        case sentScroll
        /// The chat's scroll to an ask the page sends it to ("Answer in the chat"): SwiftUI's own animated scroll.
        case askScroll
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

        /// A panel that moves: the sidebar, the chat kept as a sidebar, the floating chat, and the decide bar that
        /// makes room for it.
        var isPanel: Bool { [.sidebar, .dockedChat, .floatingChat, .decisionBar].contains(self) }

        /// The chat's scroll to its newest message: at once to the person's own (`own`), else the chat's scroll.
        static func scroll(toOwn own: Bool) -> Kind { own ? .sentScroll : .chatScroll }
    }

    /// What started a change.
    enum Trigger: Equatable, Sendable, CaseIterable {
        /// A click, or any change no key started.
        case click
        /// A key: a shortcut (⌘J, ⌃⌘S), Escape, or Return or Space on a control.
        case keyboard

        /// What started the change being made now: the event AppKit is handling (`NSApplication.currentEvent`, "the last
        /// event object that the app retrieved from the event queue"). A menu's shortcut, a button pressed with Space and
        /// Escape run while a key's event is handled; a click on a button or in the menu bar while a mouse event is.
        @MainActor static func current() -> Trigger { of(NSApp.currentEvent?.type) }

        /// A key's events are the keyboard's; a click, and anything that is not a key, is not.
        static func of(_ type: NSEvent.EventType?) -> Trigger {
            switch type {
            case .keyDown?, .keyUp?, .flagsChanged?: .keyboard
            default: .click
            }
        }
    }

    /// How long and in which curve a change runs.
    enum Timing: Equatable, Sendable {
        /// No animation: the change happens at once.
        case none
        /// SwiftUI's own default animation (`withAnimation { }`).
        case system
        case easeOut(Double)
        /// A cubic Bézier curve, as CSS writes it, and how long it runs (`Animation.timingCurve`).
        case curve(CubicBezier, Double)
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

    /// The strong ease-out a panel moves with when a click starts it (LD7: `timingCurve(0.23, 1, 0.32, 1)`).
    static let strongEaseOut = CubicBezier(0.23, 1, 0.32, 1)
    /// How long a panel's move takes when a click starts it (LD7: 160 to 200 ms).
    static let panelSeconds = 0.18
    /// How long the chat's scroll to a new message takes (LD7: about 180 ms).
    static let scrollSeconds = 0.18

    /// The plan for a kind of motion under a setting, started by a click or by a key.
    static func plan(_ kind: Kind, _ setting: Setting, by trigger: Trigger = .click) -> Plan {
        // A panel moved from the keyboard snaps, with the setting off or on: on, that is less than its fade.
        if trigger == .keyboard, kind.isPanel { return Plan(timing: .none) }
        guard setting.reduced else { return drawn(kind) }
        switch kind {
        case .sidebar, .dockedChat, .chatScroll, .sentScroll, .askScroll, .disclosure, .decisionBar:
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
            return drawn(kind)
        }
    }

    /// The motion with Reduce Motion off: a click's panel moves, the chat's scroll and the brief's note as LD7 has them,
    /// the rest as the app drew it. A panel's `change` is its click's: with no animation, as from a key, it does not run.
    private static func drawn(_ kind: Kind) -> Plan {
        let panel = Timing.curve(strongEaseOut, panelSeconds)
        return switch kind {
        case .sidebar: Plan(timing: panel, change: .slide(.leading))
        case .dockedChat: Plan(timing: panel, change: .slide(.trailing))
        case .floatingChat: Plan(timing: panel, change: .scaleFade(scale: 0.96, from: .bottomTrailing))
        case .chatScroll: Plan(timing: .curve(strongEaseOut, scrollSeconds))
        case .sentScroll: Plan(timing: .none)
        case .askScroll: Plan(timing: .system)
        case .briefNote: Plan(timing: .easeOut(Tokens.Duration.tFast), change: .fade)
        case .press: Plan(timing: .easeOut(Tokens.Duration.tFast), pressScale: 0.97)
        case .disclosure: Plan(timing: .easeOut(Tokens.Duration.tFast), change: .fade)
        case .spinner: Plan(timing: .turning(0.8))
        case .decisionBar: Plan(timing: panel)
        case .palette, .picture: Plan(timing: .none, change: .fade)
        }
    }

    // MARK: The dock's glow

    /// The glow under the brief's composer in a colour theme (shell.html `.dock::after` and `@keyframes breathe`): opacity .3
    /// to .13 and scaleX 1 to .84, 5 s ease-in-out, infinite, alternate. With Reduce Motion on it stands at its start.
    struct Breath: Equatable, Sendable {
        var opacity: Double
        var scaleX: Double
        /// The animation of a change to the resting end, nil when it stands still.
        var seconds: Double?

        static let resting = Breath(opacity: 0.3, scaleX: 1, seconds: nil)
        static let drawn = (opacity: 0.13, scaleX: 0.84, seconds: 5.0)

        /// What the glow shows: `inhaled` false is the start of the cycle, true its far end.
        static func plan(_ setting: Setting, inhaled: Bool) -> Breath {
            guard !setting.reduced else { return resting }
            return inhaled ? Breath(opacity: drawn.opacity, scaleX: drawn.scaleX, seconds: drawn.seconds) : Breath(opacity: 0.3, scaleX: 1, seconds: drawn.seconds)
        }
    }

    // MARK: The terminal's bell

    /// The bell of a lane's terminal (the terminal slice): the box's border lights in the workspace's colour at once and
    /// fades back in under a third of a second, with no sound. With Reduce Motion on it does not flash.
    struct Bell: Equatable, Sendable {
        /// How long the light takes to fade.
        var seconds: Double

        static let drawn = Bell(seconds: 0.3)

        /// The flash, or nil where there is none.
        static func plan(_ setting: Setting) -> Bell? { setting.reduced ? nil : drawn }
    }

    // MARK: Building

    /// A debug build can stretch every duration for a capture or a test (`--motion-slow 8`, or `MORNDO_MOTION_SLOW=8`, runs
    /// the motion eight times slower). A release build has no such thing.
    static let slow: Double = {
        #if DEBUG
        if let factor = LaunchOptions.parse(CommandLine.arguments).motionSlow { return factor }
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
        case .curve(let c, let seconds): base = .timingCurve(c.x1, c.y1, c.x2, c.y2, duration: seconds)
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

    /// Runs a state change with a kind of motion (`withAnimation`): a click on a disclosure, the scroll to an ask.
    @MainActor
    static func perform(_ kind: Kind, _ setting: Setting, by trigger: Trigger = .click, _ body: () -> Void) {
        withAnimation(animation(plan(kind, setting, by: trigger).timing), body)
    }

    /// Scrolls a scroll view's content so that `y` is at the top of what shows, as a kind of motion does. On macOS
    /// SwiftUI's `scrollTo` inside `withAnimation` runs AppKit's own smooth scroll, whatever the animation's curve and
    /// length (look round 08: 108 to 140 ms on a symmetric ease-in-out for a 0.18 s strong ease-out, and the same with
    /// every duration stretched four times), so a scroll with a curve is AppKit's animation of the clip view's origin:
    /// `NSAnimationContext` with its `duration` and `timingFunction`, and the clip view's `animator()`. Without one it
    /// is at `y` at once. The scroller (`reflectScrolledClipView`) and SwiftUI's scroll geometry follow the clip view.
    @MainActor
    static func scroll(_ scrollView: NSScrollView, toY y: CGFloat, _ kind: Kind, _ setting: Setting) {
        let clip = scrollView.contentView
        var bounds = clip.bounds
        bounds.origin.y = y
        // No further than the content's end, nor above its top.
        let target = clip.constrainBoundsRect(bounds).origin
        guard target != clip.bounds.origin else { return }
        let curve: (CAMediaTimingFunction, Double)? = switch plan(kind, setting).timing {
        case .curve(let c, let seconds):
            (CAMediaTimingFunction(controlPoints: Float(c.x1), Float(c.y1), Float(c.x2), Float(c.y2)), seconds)
        case .easeOut(let seconds): (CAMediaTimingFunction(name: .easeOut), seconds)
        case .none, .system, .turning, .pulsing: nil
        }
        if let (function, seconds) = curve {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = seconds * slow
                context.timingFunction = function
                clip.animator().setBoundsOrigin(target)
            }
        } else {
            clip.scroll(to: target)
        }
        scrollView.reflectScrolledClipView(clip)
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
    let trigger: Motion.Trigger

    func body(content: Content) -> some View {
        content.animation(Motion.animation(Motion.plan(kind, setting, by: trigger).timing), value: value)
    }
}

/// The transition of a kind of motion. A panel keeps its click's transition whatever started the move: a key's move
/// carries no animation, so the transition does not run, and a panel that leaves goes the way it came in.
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
            case .none, .system, .easeOut, .curve:
                break
            }
        }
    }
}

extension View {
    /// Animates changes of `value` as a kind of motion does, started by a click or by a key (`trigger`).
    func motionAnimation<Value: Equatable>(_ kind: Motion.Kind, value: Value, by trigger: Motion.Trigger = .click) -> some View {
        modifier(MotionAnimation(kind: kind, value: value, trigger: trigger))
    }

    /// Enters and leaves as a kind of motion does.
    func motionTransition(_ kind: Motion.Kind) -> some View {
        modifier(MotionTransition(kind: kind))
    }

    /// Shrinks while pressed, as the press motion does.
    func motionPress(_ pressed: Bool) -> some View {
        modifier(MotionPress(pressed: pressed))
    }

    /// Breathes as the dock's glow does; still at its start with Reduce Motion on.
    func motionBreathing() -> some View {
        modifier(MotionBreathing())
    }

    /// Lights the border of `shape` in `color` each time `rings` grows (the terminal's bell, `Motion.Bell`); nothing with
    /// Reduce Motion on.
    func motionBell<S: InsettableShape>(_ rings: Int, in shape: S, color: Color) -> some View {
        modifier(MotionBell(rings: rings, shape: shape, color: color))
    }

    /// Hands the window's Reduce Motion down to every view.
    func motionScope() -> some View {
        modifier(MotionScope())
    }
}

/// The dock glow's breathing: opacity and width go to the far end and back, forever, unless Reduce Motion is on.
private struct MotionBreathing: ViewModifier {
    @Environment(\.motion) private var setting
    @State private var inhaled = false

    func body(content: Content) -> some View {
        let breath = Motion.Breath.plan(setting, inhaled: inhaled)
        content
            .opacity(breath.opacity)
            .scaleEffect(x: breath.scaleX, y: 1)
            .onAppear { start() }
            .onChange(of: setting) { _, _ in start() }
    }

    private func start() {
        guard !setting.reduced else { inhaled = false; return }
        withAnimation(Animation.easeInOut(duration: Motion.Breath.drawn.seconds * Motion.slow).repeatForever(autoreverses: true)) { inhaled = true }
    }
}

/// The terminal's bell on its box: each ring lights the border at once and lets it fade as `Motion.Bell` says. With
/// Reduce Motion on there is no flash, and no overlay at all.
private struct MotionBell<S: InsettableShape>: ViewModifier {
    @Environment(\.motion) private var setting
    let rings: Int
    let shape: S
    let color: Color

    func body(content: Content) -> some View {
        // The same view tree whatever Reduce Motion says (a branch would rebuild what is under it, a terminal's
        // scroll-back with it): with it on the flash is simply not drawn.
        let bell = Motion.Bell.plan(setting)
        return content.keyframeAnimator(initialValue: 0.0, trigger: rings) { view, light in
            view.overlay(shape.strokeBorder(color, lineWidth: 1.5).opacity(bell == nil ? 0 : light).allowsHitTesting(false).accessibilityHidden(true))
        } keyframes: { _ in
            MoveKeyframe(1.0)
            LinearKeyframe(0.0, duration: (bell?.seconds ?? 0.01) * Motion.slow, timingCurve: .easeOut)
        }
    }
}
