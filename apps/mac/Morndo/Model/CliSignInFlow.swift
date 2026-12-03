// The Mac signs a server's agent CLI in where a lane was refused: start, the link, the code, the wait, done or Cancel.
// Every call goes through the app's own hub client, so a command that needs a fresh passkey takes the step-up path like
// any other. The pasted code is sealed to the sign-in's recipient before it is sent and is never kept.

import Foundation
import Observation

@MainActor @Observable
final class CliSignInFlow {
    private let hub: any Hub
    let target: Cockpit.SignInTarget
    @ObservationIgnored private let openLink: @MainActor (URL) -> Void
    @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private let onSignedIn: @MainActor () -> Void

    /// The latest state the hub gave.
    private(set) var state: Cockpit.SignInState?
    /// What the sheet says besides the link: a refusal, a problem, or "Signed in. Send it again.".
    private(set) var words: String?
    /// Whether the flow has ended (signed in, cancelled, failed, expired, or refused to start).
    private(set) var finished = false
    /// Whether a command is on its way.
    private(set) var busy = false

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
        self.onSignedIn = onSignedIn
    }

    /// The approval link, while there is one.
    var link: URL? { state?.link.flatMap { URL(string: $0) } }
    var userCode: String? { state?.userCode }
    /// Whether the code field shows: the CLI expects a code and the flow is still going.
    var needsCode: Bool { !finished && state?.needsCode == true }

    /// Sends `account.signIn.start` with the target, then follows the sign-in until it ends.
    func start() async {
        guard state == nil, !finished else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await hub.send(.accountSignInStart(.init(account: target.account, node: target.node, runtime: target.runtime)))
            guard let next = result?.signIn else {
                end("The sign-in did not start. Try again.")
                return
            }
            take(next)
        } catch {
            end((error as? HubFailure)?.words() ?? "The hub cannot be reached.")
        }
    }

    /// Opens the link in the default browser.
    func openTheLink() {
        if let link { openLink(link) }
    }

    /// Seals the code to the state's recipient and sends `account.signIn.code`.
    func submit(code: String) async {
        guard let state, !finished else { return }
        guard let recipient = state.recipient else {
            words = "This sign-in cannot take a code yet. Wait a moment."
            return
        }
        let sealed: String
        do {
            sealed = try AgeSeal.seal(code: code, recipient: recipient)
        } catch AgeSeal.Failure.emptyCode {
            words = "Paste the code first."
            return
        } catch {
            words = "The code could not be sealed for this sign-in."
            return
        }
        busy = true
        defer { busy = false }
        do {
            let result = try await hub.send(.accountSignInCode(.init(sealed: sealed, signInId: state.id)))
            if let next = result?.signIn { take(next) }
        } catch {
            words = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    /// Reads the sign-in until it is signed in, failed, expired or cancelled, sleeping between reads.
    func follow() async {
        guard let id = state?.id else { return }
        while !finished {
            do {
                take(try await hub.read(Cockpit.SignInState.self, "/signins/\(id)"))
            } catch {
                end((error as? HubFailure)?.words() ?? "The hub cannot be reached.")
                return
            }
            guard !finished, state?.phase == .waiting || state?.phase == .checking else { return }
            do { try await sleep(.seconds(2)) } catch { return }
        }
    }

    /// Sends `account.signIn.cancel` and ends the flow.
    func cancel() async {
        guard !finished else { return }
        if let id = state?.id {
            do { _ = try await hub.send(.accountSignInCancel(.init(signInId: id))) } catch {
                end((error as? HubFailure)?.words() ?? "The hub cannot be reached.")
                return
            }
        }
        finished = true
    }

    private func end(_ message: String) {
        words = message
        finished = true
    }

    /// Takes a state the hub gave: the phase decides the words and whether the flow is over.
    private func take(_ next: Cockpit.SignInState) {
        // A repeat answers with no link or user code; keep what the person is still using.
        var kept = next
        if next.phase == .waiting || next.phase == .checking {
            if kept.link == nil { kept.link = state?.link }
            if kept.userCode == nil { kept.userCode = state?.userCode }
            if kept.recipient == nil { kept.recipient = state?.recipient }
        }
        state = kept
        switch next.phase {
        case .done:
            words = "Signed in. Send it again."
            finished = true
            onSignedIn()
        case .failed, .expired:
            words = next.problem ?? (next.phase == .failed ? "The sign-in failed." : "The sign-in ran out of time.")
            finished = true
        case .cancelled:
            words = next.problem ?? "The sign-in was cancelled."
            finished = true
        case .waiting, .checking, .unknown:
            break
        }
    }
}
