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
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let onSignedIn: @MainActor () -> Void
    /// What the sheet says once the hub reports the sign-in done. Adding a login says "Signed in."; a direction keeps the longer line.
    @ObservationIgnored private let signedInWords: String

    /// The latest state the hub gave.
    private(set) var state: Cockpit.SignInState?
    /// What the sheet says besides the link: a refusal, a problem, or that the login is signed in.
    private(set) var words: String?
    /// Whether the flow has ended (signed in, cancelled, failed, expired, or refused to start).
    private(set) var finished = false
    /// Whether a command is on its way.
    private(set) var busy = false

    /// Whether `start` is still waiting for the hub.
    @ObservationIgnored private var starting = false
    /// Cancel was pressed while `start` was in flight: the cancel goes out as soon as the hub says which sign-in it made.
    @ObservationIgnored private var cancelRequested = false
    @ObservationIgnored private var cancelSent = false
    /// The sign-in the hub holds and nobody has ended: set while its last phase was waiting, checking or unknown.
    @ObservationIgnored private var liveId: Cockpit.SignInId?
    /// Whether the words on show came from a state's problem (they go when a later state has none).
    @ObservationIgnored private var problemShown = false

    static let expiredWords = "The sign-in ran out of time."

    init(
        hub: any Hub, target: Cockpit.SignInTarget,
        openLink: @escaping @MainActor (URL) -> Void,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        now: @escaping () -> Date = { Date() },
        signedInWords: String = "Signed in. Send it again.",
        onSignedIn: @escaping @MainActor () -> Void = {}
    ) {
        self.hub = hub
        self.target = target
        self.openLink = openLink
        self.sleep = sleep
        self.now = now
        self.signedInWords = signedInWords
        self.onSignedIn = onSignedIn
    }

    /// The approval link, while there is one.
    var link: URL? { state?.link.flatMap { URL(string: $0) } }
    var userCode: String? { state?.userCode }
    /// Whether the code field shows: the CLI expects a code and the flow is still going.
    var needsCode: Bool { !finished && state?.needsCode == true }

    /// The sheet's second line: the runtime's display word, as the web's sheet title says it.
    static func subtitle(for target: Cockpit.SignInTarget) -> String {
        switch target.runtime {
        case "claude": return target.account == "main" ? "Claude (main) on \(target.node)" : "Claude \(target.account) on \(target.node)"
        case "cursor": return "Cursor on \(target.node)"
        case "codex": return "ChatGPT Codex \(target.account) on \(target.node)"
        default: return "\(target.runtime) on \(target.node)"
        }
    }

    /// Sends `account.signIn.start` with the target, then follows the sign-in until it ends.
    func start() async {
        guard state == nil, !finished, !starting else { return }
        starting = true
        busy = true
        let hub = hub
        let command = Cockpit.Command.accountSignInStart(.init(account: target.account, node: target.node, runtime: target.runtime))
        // The call is a task of its own: closing the sheet ends the sheet's task, never the request, and the hub's answer
        // says which sign-in to cancel.
        let outcome = await Task { () -> Result<Cockpit.CommandResult?, Error> in
            do { return .success(try await hub.send(command)) } catch { return .failure(error) }
        }.value
        starting = false
        busy = false
        if cancelRequested {
            if case .success(let result) = outcome, let made = result?.signIn { await sendCancel(made.id) }
            return
        }
        switch outcome {
        case .success(let result):
            guard let next = result?.signIn else {
                end("The sign-in did not start. Try again.")
                return
            }
            take(next)
        case .failure(let error):
            end((error as? HubFailure)?.words() ?? "The hub cannot be reached.")
        }
    }

    /// Opens the link in the default browser.
    /// Only an https link opens; the hub takes any string, so anything else is refused here.
    func openTheLink() {
        guard let link else { return }
        guard link.scheme?.lowercased() == "https", link.host?.isEmpty == false else {
            words = "That sign-in link is not a secure web page, so it was not opened. Cancel and try again."
            return
        }
        openLink(link)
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
        } catch AgeSeal.Failure.codeTooLong {
            words = "The code is too long."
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

    /// Reads the sign-in until it is signed in, failed, expired or cancelled, sleeping between reads. A read that fails is
    /// tried again after a sleep; the third failure in a row ends the flow, and a 404 (the hub no longer knows the
    /// sign-in) ends it at once.
    func follow() async {
        guard let id = state?.id else { return }
        var failures = 0
        while !finished {
            do {
                let next = try await hub.read(Cockpit.SignInState.self, "/signins/\(id)")
                failures = 0
                take(next)
            } catch {
                if Task.isCancelled { return }
                let failure = error as? HubFailure
                if let failure, failure.isNotFound {
                    end(failure.words(record: "sign-in"))
                    return
                }
                failures += 1
                if failures >= 3 {
                    end(failure?.words() ?? "The hub cannot be reached.")
                    return
                }
                do { try await sleep(.seconds(2)) } catch { return }
                continue
            }
            guard !finished else { return }
            switch state?.phase {
            case .waiting, .checking:
                break
            case .unknown:
                // A phase a newer hub gave: keep following until the sign-in's own expiry.
                guard let expiry = state?.expiresAt.date, now() < expiry else {
                    end(Self.expiredWords)
                    return
                }
            default:
                return
            }
            do { try await sleep(.seconds(2)) } catch { return }
        }
    }

    /// Sends `account.signIn.cancel` for a sign-in the hub still holds, once, and ends the flow. Pressed while `start` is in
    /// flight, it ends the flow now and the cancel goes out when start answers.
    func cancel() async {
        if starting {
            cancelRequested = true
            finished = true
            return
        }
        guard !cancelSent, let id = liveId else {
            finished = true
            return
        }
        liveId = nil
        cancelSent = true
        do { _ = try await hub.send(.accountSignInCancel(.init(signInId: id))) } catch {
            if !finished { end((error as? HubFailure)?.words() ?? "The hub cannot be reached.") }
            return
        }
        finished = true
    }

    /// The cancel of a sign-in that was made after Cancel was pressed; the flow has ended, so a failure has no one to tell.
    private func sendCancel(_ id: Cockpit.SignInId) async {
        cancelSent = true
        _ = try? await hub.send(.accountSignInCancel(.init(signInId: id)))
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
        case .waiting, .checking, .unknown: liveId = next.id
        case .done, .failed, .expired, .cancelled: liveId = nil
        }
        switch next.phase {
        case .done:
            words = signedInWords
            finished = true
            onSignedIn()
        case .failed, .expired:
            words = next.problem ?? (next.phase == .failed ? "The sign-in failed." : "The sign-in ran out of time.")
            finished = true
        case .cancelled:
            words = next.problem ?? "The sign-in was cancelled."
            finished = true
        case .waiting, .checking:
            // A refused code the CLI lets the person retry: the hub's words stay up until a state has none.
            if let problem = next.problem {
                words = problem
                problemShown = true
            } else if problemShown {
                words = nil
                problemShown = false
            }
        case .unknown:
            break
        }
    }
}
