import Foundation
import Testing
@testable import Morndo

struct LaunchOptionsTests {
    @Test func readsEveryLaunchArgument() {
        let options = LaunchOptions.parse([
            "/path/Morndo", "--hub-url", "http://127.0.0.1:5001", "--hub-url-dev", "http://127.0.0.1:5002",
            "--viewer", "lea-brandt", "--window-size", "1440x900", "--reset-state",
        ])
        #expect(options.hubURL == URL(string: "http://127.0.0.1:5001"))
        #expect(options.hubURLDev == URL(string: "http://127.0.0.1:5002"))
        #expect(options.viewer == "lea-brandt")
        #expect(options.windowSize == CGSize(width: 1440, height: 900))
        #expect(options.resetState)
    }

    @Test func withoutArgumentsEverythingIsEmpty() {
        let options = LaunchOptions.parse(["/path/Morndo"])
        #expect(options.hubURL == nil)
        #expect(options.hubURLDev == nil)
        #expect(options.viewer == nil)
        #expect(options.windowSize == nil)
        #expect(!options.resetState)
    }

    @Test func aBadValueIsIgnoredNotFatal() {
        let options = LaunchOptions.parse(["app", "--window-size", "huge", "--hub-url", "not a url", "--viewer"])
        #expect(options.windowSize == nil)
        #expect(options.hubURL == nil)
        #expect(options.viewer == nil)
    }

    #if DEBUG
    @Test func theMotionSlowFactorIsADebugLaunchOptionKeptBetween1And40() {
        #expect(LaunchOptions.parse(["--motion-slow", "40"]).motionSlow == 40)
        #expect(LaunchOptions.parse(["--motion-slow", "2.5"]).motionSlow == 2.5)
        #expect(LaunchOptions.parse([]).motionSlow == nil)
        #expect(LaunchOptions.parse(["--motion-slow", "0.5"]).motionSlow == nil, "a factor under 1 would speed the app up")
        #expect(LaunchOptions.parse(["--motion-slow", "400"]).motionSlow == nil)
        #expect(LaunchOptions.parse(["--motion-slow", "slow"]).motionSlow == nil)
        #expect(LaunchOptions.parse(["--motion-slow"]).motionSlow == nil)
    }
    #endif

    @Test func theSidebarStaysBetween224And380() {
        #expect(SidebarWidth.clamp(100) == 224)
        #expect(SidebarWidth.clamp(300) == 300)
        #expect(SidebarWidth.clamp(900) == 380)
        #expect(SidebarWidth.standard == 236)
        #expect(SidebarWidth.step == 12)
    }
}
