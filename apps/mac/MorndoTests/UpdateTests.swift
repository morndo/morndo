import Foundation
import Testing
@testable import Morndo

@MainActor
struct UpdateTests {
    @Test func testIdleInstallRequiresAReadyUpdateAndThirtyMinutesWithoutWork() {
        var state = UpdateIdleState(idleSeconds: 1800, busyReasons: [], updateReady: false)
        #expect(!state.shouldInstall)
        state.updateReady = true
        state.idleSeconds = 1799.99
        #expect(!state.shouldInstall)
        state.idleSeconds = 1800
        #expect(state.shouldInstall)

        for reason in UpdateBusyReason.allCases {
            state.busyReasons = [reason]
            #expect(!state.shouldInstall, "Expected \(reason) to prevent installation")
        }
        state.busyReasons = []
        for unavailable in [Double.nan, .infinity, -1] {
            state.idleSeconds = unavailable
            #expect(!state.shouldInstall)
        }
    }

    @Test func testLaunchRequiresBothSettingsAndAnOrdinaryReleaseLaunch() {
        let options = LaunchOptions.parse([])
        let configured = ["SUFeedURL": "https://updates.example.invalid/feed.xml", "SUPublicEDKey": "sample"]
        #expect(UpdateConfiguration.allowsUpdates(info: configured, isDebug: false, isTesting: false, options: options))
        for setting in configured.keys {
            var empty = configured
            empty[setting] = " "
            #expect(!UpdateConfiguration.allowsUpdates(info: empty, isDebug: false, isTesting: false, options: options))
            empty[setting] = nil
            #expect(!UpdateConfiguration.allowsUpdates(info: empty, isDebug: false, isTesting: false, options: options))
        }
        #expect(!UpdateConfiguration.allowsUpdates(info: configured, isDebug: true, isTesting: false, options: options))
        #expect(!UpdateConfiguration.allowsUpdates(info: configured, isDebug: false, isTesting: true, options: options))

        let uiOptions = LaunchOptions.parse(["--reset-state", "--defaults-suite", "sample-tests"])
        #expect(!UpdateConfiguration.allowsUpdates(info: configured, isDebug: false, isTesting: false, options: uiOptions))
    }

    @Test func testMenuUsesManualCheckThenImmediateInstall() {
        let driver = TestUpdater()
        let updates = AppUpdates(updater: driver, idleSeconds: { 0 }, busyReasons: { [.unsentInput] })
        #expect(updates.menuTitle == "Check for Updates…")
        driver.canCheckForUpdates = false
        #expect(!updates.menuEnabled)
        updates.performMenuAction()
        #expect(driver.checks == 0)
        driver.canCheckForUpdates = true
        updates.performMenuAction()
        #expect(driver.checks == 1)

        var installs = 0
        updates.stageInstallation { installs += 1 }
        driver.canCheckForUpdates = false
        #expect(updates.menuTitle == "Restart to Update")
        #expect(updates.menuEnabled)
        updates.performMenuAction()
        #expect(installs == 1)
        updates.clearInstallation()
        #expect(updates.menuTitle == "Check for Updates…")
    }

    @Test func testIdlePollReadsActivityOnlyWhileWaitingAndRechecksBusyState() {
        let activity = TestActivity()
        let updates = AppUpdates(updater: TestUpdater(), idleSeconds: {
            activity.samples += 1
            return 1800
        }, busyReasons: { activity.busyReasons })
        updates.checkForIdleInstallation()
        #expect(activity.samples == 0)

        var installs = 0
        updates.stageInstallation { installs += 1 }
        updates.checkForIdleInstallation()
        #expect(installs == 0)
        activity.busyReasons = []
        updates.checkForIdleInstallation()
        #expect(installs == 1)
        updates.clearInstallation()
        updates.checkForIdleInstallation()
        #expect(activity.samples == 2)
    }
}

@MainActor
private final class TestUpdater: UpdateChecking {
    var canCheckForUpdates = true
    var checks = 0
    func checkForUpdates() { checks += 1 }
}

@MainActor
private final class TestActivity {
    var busyReasons: Set<UpdateBusyReason> = [.question]
    var samples = 0
}
