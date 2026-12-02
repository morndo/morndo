// A sign-in UI test keeps its token and its hub's identity pin in Keychain services of its own. At the end of each test
// the app is started once more with `--forget-keychain`, which removes them through the app's own Keychain code (so no
// dialog asks anyone, as a delete from this runner would), and the run leaves nothing behind.

import XCTest

extension XCTestCase {
    /// Removes what a test kept under `service` (the token, an owed sign-out and the pin) for each hub it used.
    @MainActor func forgetKeychain(service: String, hubs: [URL]) {
        guard let first = hubs.first else { return }
        let app = XCUIApplication()
        var arguments = ["--hub-url", first.absoluteString, "--window-size", "1440x900", "--defaults-suite", "com.morndo.Morndo.ui-tests",
                         "--keychain-service", service, "--forget-keychain"]
        if hubs.count > 1 { arguments += ["--hub-url-dev", hubs[1].absoluteString] }
        app.launchArguments = arguments
        app.launchInForeground()
        // The app removes the items before anything else when it starts; a moment is all that takes.
        Thread.sleep(forTimeInterval: 2)
        app.terminate()
        _ = app.wait(for: .notRunning, timeout: 10)
    }
}
