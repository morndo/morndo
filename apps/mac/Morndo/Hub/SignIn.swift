// The Mac signs in through the system's web authentication sheet (sign-in part B, H3.1-H3.2, H3.7). Apple's
// ASWebAuthenticationSession (init(url:callback:completionHandler:), macOS 14.4) opens the hub's page in the person's
// browser, private to this attempt, and hands back only the callback on the app's own `morndo` scheme. The app never
// shows a web view of its own and never sees the passkey.

import AppKit
import AuthenticationServices
import Foundation
import MorndoCore

/// One sign-in: the state its callback must bring back, the PKCE verifier its exchange proves, and the hub's page
/// `<hub>/pair/app?state&code_challenge&code_challenge_method=S256&device&install`.
struct SignInRequest: Sendable {
    let state: String
    let verifier: String
    let url: URL

    /// The hub keeps 40 characters of the device's name and refuses more than 80.
    static let deviceLimit = 40

    static func make(hub: URL, device: String, install: String,
                     state: String = generateCallbackState(), verifier: String = generatePkceVerifier()) -> SignInRequest? {
        // A hub under a path (https://host/prefix/) serves its pages under that path too.
        let page = hub.appending(path: "pair/app", directoryHint: .notDirectory)
        guard var parts = URLComponents(url: page, resolvingAgainstBaseURL: false) else { return nil }
        let name = String(device.trimmingCharacters(in: .whitespacesAndNewlines).prefix(deviceLimit))
        parts.queryItems = [
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: pkceS256Challenge(verifier: verifier)),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "device", value: name.isEmpty ? "Mac" : name),
        ] + (install.isEmpty ? [] : [URLQueryItem(name: "install", value: install)])
        guard let url = parts.url else { return nil }
        return SignInRequest(state: state, verifier: verifier, url: url)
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
    static func accepts(_ callback: URL, state: String) -> Bool {
        guard callback.scheme == AppScheme.name, callback.host() == "step-up" else { return false }
        return URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value == state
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

/// Apple's web authentication sheet, anchored on the app's window, in a private browser session (the passkey proves the
/// person; no cookie of the person's browser takes part).
@MainActor
final class WebAuthSheet: NSObject, AuthSheet, ASWebAuthenticationPresentationContextProviding {
    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let reply = OneReply(continuation)
            let session = ASWebAuthenticationSession(url: url, callback: .customScheme(callbackScheme)) { callback, error in
                if let callback {
                    reply.give(.success(callback))
                } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                    reply.give(.failure(AuthSheetFailure.cancelled))
                } else {
                    reply.give(.failure(AuthSheetFailure.failed))
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = true
            if !session.start() { reply.give(.failure(AuthSheetFailure.failed)) }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        NSApp.mainWindow ?? NSApp.keyWindow ?? NSApp.windows.first { $0.isVisible } ?? ASPresentationAnchor()
    }
}

/// Resumes a continuation once, whichever of the session's answers comes first.
private final class OneReply: @unchecked Sendable {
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
