import Foundation
import Testing
@testable import Morndo

/// A window always lies inside the visible frame of its screen (pure geometry; no screen is touched).
struct WindowFitTests {
    private let minimum = CGSize(width: 860, height: 560)
    private let small = CGRect(x: 0, y: 25, width: 1024, height: 743)

    @Test func aRequestLargerThanTheScreenIsReducedAndMovedInside() {
        // The UI tests ask for 1440x900, centred by AppKit on a bigger imaginary screen: the frame hangs over both edges.
        let asked = CGRect(x: -208, y: -60, width: 1440, height: 900)
        #expect(WindowFrames.fitted(asked, to: [small], minimum: minimum) == small)
    }

    @Test func aFrameRestoredOffScreenComesBackInside() {
        let restored = CGRect(x: 3000, y: 2000, width: 900, height: 600)
        #expect(WindowFrames.fitted(restored, to: [small], minimum: minimum) == CGRect(x: 124, y: 168, width: 900, height: 600))
    }

    @Test func aRequestThatFitsStaysAsItIs() {
        let frame = CGRect(x: 40, y: 60, width: 900, height: 600)
        #expect(WindowFrames.fitted(frame, to: [small], minimum: minimum) == frame)
    }

    @Test func theMinimumSizeHoldsWhereTheScreenAllowsIt() {
        let tiny = CGRect(x: 100, y: 100, width: 500, height: 300)
        #expect(WindowFrames.fitted(tiny, to: [small], minimum: minimum) == CGRect(x: 100, y: 100, width: 860, height: 560))
    }

    @Test func theMinimumGivesWayWhereTheScreenIsSmaller() {
        let screen = CGRect(x: 0, y: 0, width: 800, height: 500)
        #expect(WindowFrames.fitted(CGRect(x: 0, y: 0, width: 1440, height: 900), to: [screen], minimum: minimum) == screen)
    }

    // A size asked for at launch (`--window-size`, the UI tests) on a Mac with a wide display and a portrait one beside
    // it: AppKit opens the window on the active display, which may be the narrow one (round 05: 1440 x 900 asked, 1080 x
    // 900 given, and the words over the chart wrapped).
    private let wide = CGRect(x: 0, y: 0, width: 1920, height: 1050)
    private let portrait = CGRect(x: -1080, y: -316, width: 1080, height: 1920)

    @Test func aSizeAskedForMovesToAScreenThatHoldsItWhenItsOwnDoesNot() {
        let onPortrait = CGRect(x: -1260, y: 180, width: 1440, height: 928)
        let placed = WindowFrames.placed(onPortrait, on: [wide, portrait])
        #expect(placed == CGRect(x: 240, y: 61, width: 1440, height: 928), "centred on the wide display: \(placed)")
        #expect(WindowFrames.fitted(placed, to: [wide, portrait], minimum: minimum) == placed, "and kept whole there")
    }

    @Test func aSizeAskedForStaysOnItsOwnScreenWhenThatHoldsIt() {
        let onWide = CGRect(x: 240, y: 61, width: 1440, height: 928)
        #expect(WindowFrames.placed(onWide, on: [wide, portrait]) == onWide)
        let smallOnPortrait = CGRect(x: -970, y: 350, width: 860, height: 588)
        #expect(WindowFrames.placed(smallOnPortrait, on: [wide, portrait]) == smallOnPortrait, "the active display holds it")
    }

    @Test func aSizeNoScreenHoldsStaysForTheFitToReduce() {
        let huge = CGRect(x: -100, y: -100, width: 2400, height: 1400)
        #expect(WindowFrames.placed(huge, on: [wide, portrait]) == huge)
    }
}
