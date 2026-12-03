// The Mac signs a server's Claude CLI in where a lane was refused: start, the link, the code, the wait, done or Cancel.
// A stub until the implementation round: it does nothing.

import Foundation
import Observation

@MainActor @Observable
final class CliSignInFlow {
    private let hub: any Hub
    let target: Cockpit.SignInTarget
    @ObservationIgnored private let openLink: @MainActor (URL) -> Void
    @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void

    /// The latest state the hub gave.
    private(set) var state: Cockpit.SignInState?
    /// What the sheet says besides the link: a refusal, a problem, or "Signed in. Send it again.".
    private(set) var words: String?
    /// Whether the flow has ended (signed in, cancelled, failed, expired, or refused to start).
    private(set) var finished = false

    init(
        hub: any Hub, target: Cockpit.SignInTarget,
        openLink: @escaping @MainActor (URL) -> Void,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        onSignedIn: @escaping @MainActor () -> Void = {}
    ) {
        self.hub = hub
        self.target = target
        self.openLink = openLink
        self.sleep = sleep
    }

    var link: URL? { nil }
    var userCode: String? { nil }
    var needsCode: Bool { false }

    /// Sends `account.signIn.start` with the target.
    func start() async {}
    /// Opens the link in the default browser.
    func openTheLink() {}
    /// Seals the code to the state's recipient and sends `account.signIn.code`.
    func submit(code: String) async {}
    /// Reads the sign-in until it is signed in, failed, expired or cancelled.
    func follow() async {}
    /// Sends `account.signIn.cancel` and ends the flow.
    func cancel() async {}
}
