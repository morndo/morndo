// The app's quit ends a sign-in with a phone that still waits (S8b): through the hook the app keeps, driven by the termination
// notice AppKit posts, not by calling the model. Made-up hub, names and tokens only.

import AppKit
import Foundation
import Testing
@testable import Morndo

@MainActor struct SignInQuitTests {
    @Test func quittingEndsEveryOpenLinkRequest() async throws {
        let script = SignInScript()
        let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let auth = SignInModel(store: MemoryTokenStore(), sheet: ScriptedSheet(), device: "Fixture Mac", install: "fixture-install", pins: MemoryPinStore())
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: auth, display: .plain)
        await model.start()
        let run = Task { @MainActor in await model.signInWithPhone() }
        let deadline = ContinuousClock.now + .seconds(2)
        while ContinuousClock.now < deadline, !(script.links.last?.collecting == true && model.linkSheet != nil) {
            try await Task.sleep(for: .milliseconds(10))
        }
        let link = try #require(script.links.last)
        #expect(link.cancels == 0 && model.linkSheet != nil)

        // The hook the app keeps, on a center of the test's own: AppKit's notice of termination reaches it.
        let center = NotificationCenter()
        let hook = QuitHook(model: model, center: center)
        center.post(name: NSApplication.willTerminateNotification, object: nil)
        #expect(link.cancels == 1, "the quit ended the request on the hub")
        #expect(model.linkSheet == nil)
        link.end(.cancelled) // only so a failing run does not wait for ever; a no-op once the request ended
        await run.value
        #expect(!model.signedIn)
        withExtendedLifetime(hook) {}
    }
}
