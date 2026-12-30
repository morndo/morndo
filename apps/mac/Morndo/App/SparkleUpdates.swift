import AppKit
import CoreGraphics
import Observation
import Sparkle

@MainActor @Observable
final class SparkleUpdates: NSObject, UpdateChecking, SPUUpdaterDelegate {
    @ObservationIgnored private lazy var controller = SPUStandardUpdaterController(
        startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil
    )
    @ObservationIgnored private var checkObservation: NSKeyValueObservation?
    @ObservationIgnored private weak var updates: AppUpdates?
    private(set) var canCheckForUpdates = false
    func checkForUpdates() { controller.updater.checkForUpdates() }

    static func start(options: LaunchOptions, model: AppModel) -> AppUpdates? {
        #if DEBUG
        let debug = true
        #else
        let debug = false
        #endif
        let testing = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
        guard UpdateConfiguration.allowsUpdates(
            info: Bundle.main.infoDictionary ?? [:], isDebug: debug, isTesting: testing, options: options
        ) else { return nil }

        let driver = SparkleUpdates()
        let updates = AppUpdates(updater: driver, idleSeconds: Self.idleSeconds, busyReasons: {
            let app = NSApplication.shared
            var reasons = model.updateBusyReasons
            if hasOpenSheet(windows: app.windows, modalWindow: app.modalWindow) {
                reasons.insert(.modalWindow)
            }
            return reasons
        }, confirmRestart: Self.confirmRestart, showOpenWindowNotice: Self.showOpenWindowNotice)
        driver.updates = updates
        driver.checkObservation = driver.controller.updater.observe(\.canCheckForUpdates, options: [.initial, .new]) { [weak driver] updater, _ in
            // Sparkle's updater and its KVO changes run on the main thread.
            MainActor.assumeIsolated { driver?.canCheckForUpdates = updater.canCheckForUpdates }
        }
        driver.controller.startUpdater()
        return updates
    }

    func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                 immediateInstallationBlock install: @escaping () -> Void) -> Bool {
        guard let updates else { return false }
        updates.stageInstallation(install)
        // Sparkle will still install on quit and leaves the immediate install callback usable.
        return true
    }

    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem,
                 untilInvokingBlock resume: @escaping () -> Void) -> Bool {
        guard updates?.shouldPostponeRelaunch(resume: resume) == true else { return false }
        controller.userDriver.dismissUpdateInstallation()
        return true
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
        // Accepting the handoff keeps the automatic driver alive until this cycle completes.
        // On completion Sparkle releases that driver, so its weak install callback can no longer install.
        updates?.clearInstallation()
    }

    static func hasOpenSheet(windows: [NSWindow], modalWindow: NSWindow?) -> Bool {
        modalWindow != nil || windows.contains { $0.attachedSheet != nil }
    }

    private static func confirmRestart() -> Bool {
        let alert = NSAlert()
        alert.messageText = "Restart Morndo now?"
        alert.informativeText = "Text you have not sent is lost."
        let cancel = alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Restart")
        cancel.keyEquivalent = "\r"
        return alert.runModal() == .alertSecondButtonReturn
    }

    private static func showOpenWindowNotice() {
        let alert = NSAlert()
        alert.messageText = "Close the open window first"
        alert.informativeText = "Then choose Restart to Update again."
        alert.addButton(withTitle: "OK")
        _ = alert.runModal()
    }

    private static func idleSeconds() -> TimeInterval {
        let events: [CGEventType] = [
            .mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
            .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
            .keyDown, .keyUp, .flagsChanged, .scrollWheel,
        ]
        let seconds = events.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }
        guard seconds.allSatisfy({ $0.isFinite && $0 >= 0 }) else { return 0 }
        return seconds.min() ?? 0
    }
}
