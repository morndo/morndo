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
}
