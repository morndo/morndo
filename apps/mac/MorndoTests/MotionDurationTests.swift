import SwiftUI
import Testing
@testable import Morndo

/// LD7's lengths and curves (look round 08; the owner, 29 Nov: "Apply what each session proposes"), written only with
/// what the helper had before LD7 (`Motion.plan(_:_:)`, `Motion.animation`, `Animation`'s equality), so that they read the
/// same against the app before it: a panel moved by a click eases out strongly in 180 ms
/// (`timingCurve(0.23, 1, 0.32, 1)`, in place of the 0.28 s width animation), the chat's scroll to someone else's new
/// message takes 180 ms on the same curve, the brief's done note fades in 150 ms with no travel; with Reduce Motion on,
/// round 05's plans. What started a move (a key snaps it) is `MotionTriggerTests`'.
struct MotionDurationTests {
    private let strong = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.18)
    private let panels: [Motion.Kind] = [.sidebar, .dockedChat, .floatingChat, .decisionBar]

    @Test func aPanelMovedByAClickEasesOutStronglyIn180Milliseconds() {
        for kind in panels {
            let animation = Motion.animation(Motion.plan(kind, .off).timing, slow: 1)
            #expect(animation == strong, "\(kind)")
            #expect(animation != .easeOut(duration: 0.28), "\(kind): no longer the 0.28 s width animation")
        }
    }

    @Test func aPanelStillSlidesOrGrowsAsItDidWhenItMoves() {
        #expect(Motion.plan(.sidebar, .off).change == .slide(.leading))
        #expect(Motion.plan(.dockedChat, .off).change == .slide(.trailing))
        #expect(Motion.plan(.floatingChat, .off).change == .scaleFade(scale: 0.96, from: .bottomTrailing))
        #expect(Motion.plan(.decisionBar, .off).change == .none, "the decide bar moves with the chat it makes room for")
    }

    @Test func theChatScrollsToSomeoneElsesNewMessageIn180Milliseconds() {
        let animation = Motion.animation(Motion.plan(.chatScroll, .off).timing, slow: 1)
        #expect(animation == strong)
        #expect(animation != .default, "no longer SwiftUI's default")
    }

    @Test func theBriefsDoneNoteFadesIn150MillisecondsWithNoTravel() {
        #expect(Motion.plan(.briefNote, .off) == .init(timing: .easeOut(0.15), change: .fade))
        #expect(Motion.plan(.briefNote, .on) == .init(timing: .easeOut(0.15), change: .fade), "with the setting on too")
    }

    @Test func withReduceMotionOnTheyKeepRoundFivesPlans() {
        for kind in [Motion.Kind.sidebar, .dockedChat, .decisionBar, .chatScroll] {
            #expect(Motion.plan(kind, .on) == .init(timing: .none), "\(kind): at once")
        }
        #expect(Motion.plan(.floatingChat, .on) == .init(timing: .easeOut(0.2), change: .fade), "a fade, no scale")
    }

    @Test func aCapturesSlowMotionStretchesTheCurve() {
        #expect(Motion.animation(Motion.plan(.sidebar, .off).timing, slow: 8) == strong.speed(1.0 / 8))
    }
}
