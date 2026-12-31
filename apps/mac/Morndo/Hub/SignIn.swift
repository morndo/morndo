// The Mac signs in through the system's web authentication sheet (sign-in part B, H3.1-H3.2, H3.7). Apple's
// ASWebAuthenticationSession (init(url:callback:completionHandler:), macOS 14.4) opens the hub's page in the person's
// default browser and hands back only the callback on the app's own `morndo` scheme. The app never shows a web view of
// its own and never sees the passkey.

#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif
import AuthenticationServices
import Foundation
import MorndoCore

/// One sign-in: the state its callback must bring back, the PKCE verifier its exchange proves, and what the registration
/// carries (S8a, H53): the challenge, this Mac's name and its install id. The hub keeps them and answers the page the
/// sheet opens, `<hub>/pair/app?flow=<id>`; the page's address carries none of them.
struct SignInRequest: Sendable {
    let state: String
    let verifier: String
    /// The name the registration carries, as the exchange repeats it.
    let device: String
    let install: String

    /// The hub keeps 40 characters of the device's name and refuses more than 80.
    static let deviceLimit = 40

    static func make(device: String, install: String,
                     state: String = generateCallbackState(), verifier: String = generatePkceVerifier()) -> SignInRequest {
        let name = String(device.trimmingCharacters(in: .whitespacesAndNewlines).prefix(deviceLimit))
        return SignInRequest(state: state, verifier: verifier, device: name.isEmpty ? DeviceName.fallback : name, install: install)
    }

    /// The S256 challenge of this request's verifier, which the registration carries.
    var challenge: String { pkceS256Challenge(verifier: verifier) }

    /// Whether a callback is the hub's page saying the person cancelled (`morndo://auth?error=cancelled`). Before the hub
    /// answered, the page has no state to carry; after, it carries the registered one. Another state is not ours.
    func isCancel(_ callback: URL) -> Bool {
        guard callback.scheme == AppScheme.name, callback.host() == "auth" else { return false }
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard items.first(where: { $0.name == "error" })?.value == "cancelled", !items.contains(where: { $0.name == "code" }) else { return false }
        let state = items.first { $0.name == "state" }?.value
        return state == nil || state == self.state
    }

    /// The one-time code of a callback that is this request's own (`morndo://auth?code=…&state=<ours>`); nil for any
    /// other: another state, another place, no code.
    func code(from callback: URL) -> String? {
        guard callback.scheme == AppScheme.name, callback.host() == "auth" else { return nil }
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard items.first(where: { $0.name == "state" })?.value == state,
              let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty else { return nil }
        return code
    }
}

/// A step-up's callback (`morndo://step-up?state=<ours>`).
enum StepUpCallback {
    /// A finished step-up names our state and no error: the page's Cancel carries `error=cancelled`.
    static func accepts(_ callback: URL, state: String) -> Bool {
        guard callback.scheme == AppScheme.name, callback.host() == "step-up" else { return false }
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard !items.contains(where: { $0.name == "error" }) else { return false }
        return items.first { $0.name == "state" }?.value == state
    }

    /// Whether a callback is the step-up page saying the person cancelled this step-up
    /// (`morndo://step-up?error=cancelled&state=<ours>`).
    static func isCancel(_ callback: URL, state: String) -> Bool {
        guard callback.scheme == AppScheme.name, callback.host() == "step-up" else { return false }
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return items.first { $0.name == "error" }?.value == "cancelled" && items.first { $0.name == "state" }?.value == state
    }
}

/// The app's own URL scheme, declared in its Info (project.yml, CFBundleURLTypes).
enum AppScheme {
    static let name = "morndo"
}

/// What the exchange of a code can answer instead of a token.
enum SignInFailure: Error, Equatable, Sendable {
    /// A refused or spent code.
    case refused
    case unreachable
    /// An answer this app cannot read.
    case unreadable
    /// The hub did not prove the identity key this Mac pinned: nothing was sent (S8a, H52).
    case identityMismatch(pinned: String, presented: String)
    /// The page the hub registered is not on the hub's own origin: the sheet opens nothing.
    case offOrigin
    /// The hub holds three sign-in requests already (409 on a link's start).
    case linkFull
    /// Too many tries (429 on a link's start).
    case tooManyTries
}

/// How the sheet ended without a callback.
enum AuthSheetFailure: Error, Equatable, Sendable {
    case cancelled
    case failed
}

/// The sheet: shows a hub page and answers the callback it ends on.
@MainActor
protocol AuthSheet: AnyObject {
    func present(_ url: URL, callbackScheme: String) async throws -> URL
}

/// Apple's web authentication sheet, anchored on the app's window, in the person's default browser. Not a private
/// session: macOS passes over a default browser that cannot do one and opens Safari instead. Nothing of the browser's
/// data decides the sign-in: the hub's page for the sheet sets no cookie and asks for the passkey every time, and the
/// code it hands back is bound to this Mac's PKCE verifier.
@MainActor
final class WebAuthSheet: NSObject, AuthSheet, ASWebAuthenticationPresentationContextProviding {
    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        #if os(iOS)
        guard let anchor = Self.activeWindow else { throw AuthSheetFailure.failed }
        self.anchor = anchor
        defer { self.anchor = nil; self.running = nil }
        #endif
        return try await withCheckedThrowingContinuation { continuation in
            let reply = OneReply(continuation)
            let session = Self.session(url, callbackScheme: callbackScheme, completion: Self.answer(reply))
            session.presentationContextProvider = self
            #if os(iOS)
            running = session
            #endif
            if !session.start() { reply.give(.failure(AuthSheetFailure.failed)) }
        }
    }

    /// The session for one sheet, not yet started.
    static func session(_ url: URL, callbackScheme: String,
                        completion: @escaping @Sendable (URL?, (any Error)?) -> Void) -> ASWebAuthenticationSession {
        let session = ASWebAuthenticationSession(url: url, callback: .customScheme(callbackScheme), completionHandler: completion)
        session.prefersEphemeralWebBrowserSession = false
        return session
    }

    /// The session's answer, however the sheet ends. AuthenticationServices calls it on a queue of its own (Safari's
    /// answer arrives on an XPC reply queue), so it must not belong to the main actor: Swift 6 checks a closure's actor
    /// when the closure runs, and a handler written inline in `present` inherits the main actor and traps there.
    nonisolated static func answer(_ reply: OneReply) -> @Sendable (URL?, (any Error)?) -> Void {
        { callback, error in
            if let callback {
                reply.give(.success(callback))
            } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                reply.give(.failure(AuthSheetFailure.cancelled))
            } else {
                reply.give(.failure(AuthSheetFailure.failed))
            }
        }
    }

    #if os(iOS)
    private var running: ASWebAuthenticationSession?
    private var anchor: UIWindow?

    private static var activeWindow: UIWindow? {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive && $0.keyWindow != nil }?.keyWindow
    }
    #endif

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        #if os(macOS)
        NSApp.mainWindow ?? NSApp.keyWindow ?? NSApp.windows.first { $0.isVisible } ?? ASPresentationAnchor()
        #else
        guard let anchor else { preconditionFailure("An iPhone web session starts with a window.") }
        return anchor
        #endif
    }
}

/// Resumes a continuation once, whichever of the session's answers comes first, on whichever queue it arrives.
final class OneReply: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<URL, Error>?

    init(_ continuation: CheckedContinuation<URL, Error>) { self.continuation = continuation }

    func give(_ result: Result<URL, Error>) {
        let waiting = lock.withLock { () -> CheckedContinuation<URL, Error>? in
            defer { continuation = nil }
            return continuation
        }
        waiting?.resume(with: result)
    }
}

/// No sheet: an app model made without one (the unit tests that are not about signing in).
@MainActor
final class UnavailableSheet: AuthSheet {
    func present(_ url: URL, callbackScheme: String) async throws -> URL { throw AuthSheetFailure.failed }
}

#if DEBUG
/// Debug builds only, for the UI tests (`--auth-sheet-hook`, sign-in part B item 7): the sheet's stand-in. It asks for the
/// page itself and takes the one redirect to the app's scheme as the callback, as the sheet does after the person's
/// passkey: the stand-in's auth mode hands the known test code (or a step-up's completion) back that way. With
/// `--auth-sheet-hook cancel` it is the person closing the sheet. Never compiled into a Release build.
@MainActor
final class HookAuthSheet: AuthSheet {
    private let cancels: Bool

    init(cancels: Bool) { self.cancels = cancels }

    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        if cancels { throw AuthSheetFailure.cancelled }
        let session = URLSession(configuration: .ephemeral, delegate: KeepRedirect(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        guard let (_, response) = try? await session.data(from: url),
              let location = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Location"),
              let callback = URL(string: location), callback.scheme == callbackScheme else { throw AuthSheetFailure.failed }
        return callback
    }
}

/// Stops at the page's redirect instead of following it.
private final class KeepRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}
#endif
