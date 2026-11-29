import SwiftUI
import Testing
@testable import Morndo

/// Reduce Motion (look round 05, LD6): for each kind of motion, the plan with the setting off is the app's motion as it was
/// drawn and the plan with it on is the reduced one. The values compared are the helper's own (`Motion.Plan`) and
/// `Animation`'s equality; an `AnyTransition` cannot be compared.
struct MotionTests {
    private func plan(_ kind: Motion.Kind, reduced: Bool) -> Motion.Plan {
        Motion.plan(kind, reduced ? .on : .off)
    }

    // MARK: Off: today's motion

    @Test func withTheSettingOffEveryKindIsTheMotionTheAppHadBefore() {
        #expect(plan(.sidebar, reduced: false) == .init(timing: .easeOut(0.28), change: .slide(.leading)))
        #expect(plan(.dockedChat, reduced: false) == .init(timing: .easeOut(0.28), change: .slide(.trailing)))
        #expect(plan(.floatingChat, reduced: false) == .init(timing: .easeOut(0.28), change: .scaleFade(scale: 0.96, from: .bottomTrailing)))
        #expect(plan(.chatScroll, reduced: false) == .init(timing: .system))
        #expect(plan(.briefNote, reduced: false) == .init(timing: .easeOut(0.3), change: .fadeSlide(.top)))
        #expect(plan(.press, reduced: false) == .init(timing: .easeOut(0.15), pressScale: 0.97))
        #expect(plan(.disclosure, reduced: false) == .init(timing: .easeOut(0.15), change: .fade))
        #expect(plan(.spinner, reduced: false) == .init(timing: .turning(0.8)))
        #expect(plan(.decisionBar, reduced: false) == .init(timing: .easeOut(0.28)))
        #expect(plan(.palette, reduced: false) == .init(timing: .none, change: .fade))
        #expect(plan(.picture, reduced: false) == .init(timing: .none, change: .fade))
        #expect(Motion.Kind.allCases.count == 11, "a new kind of motion needs its row here")
    }

    @Test func theDurationsAreTheTokensTheViewsUsedBefore() {
        #expect(Tokens.Duration.tMove == 0.28)
        #expect(Tokens.Duration.tFast == 0.15)
    }

    @Test func theAnimationsAreTheOnesTheViewsBuiltBefore() {
        #expect(Motion.animation(.easeOut(0.28), slow: 1) == .easeOut(duration: Tokens.Duration.tMove))
        #expect(Motion.animation(.easeOut(0.15), slow: 1) == .easeOut(duration: Tokens.Duration.tFast))
        #expect(Motion.animation(.easeOut(0.3), slow: 1) == .easeOut(duration: 0.3))
        #expect(Motion.animation(.system, slow: 1) == .default, "withAnimation { } without an animation")
        #expect(Motion.animation(.turning(0.8), slow: 1) == .linear(duration: 0.8).repeatForever(autoreverses: false))
        #expect(Motion.animation(.none, slow: 1) == nil)
    }

    // MARK: On: the reduced motion

    @Test func withTheSettingOnThePanelsAppearAtOnceWithoutSlideOrAnimatedWidth() {
        for kind in [Motion.Kind.sidebar, .dockedChat] {
            #expect(plan(kind, reduced: true) == .init(timing: .none), "\(kind): no slide, no animation")
            #expect(Motion.animation(plan(kind, reduced: true).timing) == nil)
        }
    }

    @Test func withTheSettingOnTheFloatingChatFadesForAMomentAndDoesNotScale() {
        #expect(plan(.floatingChat, reduced: true) == .init(timing: .easeOut(0.2), change: .fade))
    }

    @Test func withTheSettingOnTheChatJumpsToANewMessage() {
        #expect(plan(.chatScroll, reduced: true) == .init(timing: .none))
        #expect(Motion.animation(plan(.chatScroll, reduced: true).timing) == nil, "no animated scroll")
    }

    @Test func withTheSettingOnTheBriefNoteFadesAndDoesNotMove() {
        #expect(plan(.briefNote, reduced: true) == .init(timing: .easeOut(0.15), change: .fade))
    }

    @Test func withTheSettingOnAPressDoesNotScaleAndShowsByItsTint() {
        #expect(plan(.press, reduced: true) == .init(timing: .none, pressTint: true))
        #expect(plan(.press, reduced: true).pressScale == 1)
        #expect(!plan(.press, reduced: false).pressTint, "off: the shrink is the sign, as before")
    }

    @Test func withTheSettingOnADisclosureOpensAtOnce() {
        #expect(plan(.disclosure, reduced: true) == .init(timing: .none), "no animated height")
    }

    @Test func withTheSettingOnTheStartingRingDoesNotTurn() {
        #expect(plan(.spinner, reduced: true) == .init(timing: .none), "a still ring")
        #expect(Motion.plan(.spinner, Motion.Setting(reduced: true, reducedSpinner: .pulse)) == .init(timing: .pulsing(1.2)), "or a slow fade")
        #expect(Motion.plan(.spinner, Motion.Setting(reduced: false, reducedSpinner: .pulse)) == .init(timing: .turning(0.8)), "off turns whatever the ring is told")
    }

    @Test func withTheSettingOnTheDecideBarMovesAtOnce() {
        #expect(plan(.decisionBar, reduced: true) == .init(timing: .none))
    }

    @Test func fadesThatWereOnlyFadesStayAsTheyAre() {
        for kind in [Motion.Kind.palette, .picture] { #expect(plan(kind, reduced: true) == plan(kind, reduced: false)) }
    }

    @Test func nothingReducedTravelsScalesOrRunsLongerThanAFadeShould() {
        for kind in Motion.Kind.allCases {
            let reduced = plan(kind, reduced: true)
            switch reduced.change {
            case .none, .fade: break
            default: Issue.record("\(kind) still travels or scales with the setting on: \(reduced.change)")
            }
            switch reduced.timing {
            case .none: break
            case .easeOut(let seconds): #expect(seconds <= 0.2, "\(kind) fades for \(seconds) s")
            case .pulsing: #expect(kind == .spinner)
            case .system, .turning: Issue.record("\(kind) keeps a system or repeating animation with the setting on")
            }
            #expect(reduced.pressScale == 1, "\(kind) scales")
        }
    }

    @Test func theSettingChangesNothingForTheSetOff() {
        for kind in Motion.Kind.allCases {
            #expect(Motion.plan(kind, .off) == Motion.plan(kind, Motion.Setting(reduced: false, reducedSpinner: .pulse)))
        }
    }

    // MARK: Where the setting comes from

    @Test func theSystemsSettingCountsWhenNothingForcesIt() {
        #expect(Motion.resolve(system: true, override: nil) == .on)
        #expect(Motion.resolve(system: false, override: nil) == .off)
    }

    @Test func aDebugOverrideForcesTheSettingEitherWay() {
        #expect(Motion.resolve(system: false, override: .on) == .on)
        #expect(Motion.resolve(system: true, override: .off) == .off)
    }

    @Test func theOverrideIsReadFromTheLaunchEnvironmentInADebugBuild() {
        #if DEBUG
        #expect(Motion.debugOverride(["MORNDO_REDUCE_MOTION": "1"]) == .on)
        #expect(Motion.debugOverride(["MORNDO_REDUCE_MOTION": "0"]) == .off)
        #expect(Motion.debugOverride(["MORNDO_REDUCE_MOTION": "pulse"]) == Motion.Setting(reduced: true, reducedSpinner: .pulse))
        #expect(Motion.debugOverride(["MORNDO_REDUCE_MOTION": "maybe"]) == nil)
        #expect(Motion.debugOverride([:]) == nil, "unset: the system's setting")
        #else
        #expect(Motion.debugOverride(["MORNDO_REDUCE_MOTION": "1"]) == nil, "a release build ignores it")
        #endif
    }

    @Test func theSlowFactorOnlyStretchesAndNeverRunsWithoutOne() {
        let base = Motion.animation(.easeOut(0.28), slow: 1)
        #expect(base == .easeOut(duration: 0.28), "a factor of 1 leaves the animation as it is")
        #expect(Motion.animation(.easeOut(0.28), slow: 8) != base)
        #expect(Motion.animation(.none, slow: 8) == nil, "a change that happens at once still does")
        #expect(Motion.slow == 1, "a test run sets no slow-motion factor")
    }
}
