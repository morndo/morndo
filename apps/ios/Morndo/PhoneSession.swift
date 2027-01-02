import Foundation
import SwiftUI

@MainActor @Observable
final class PhoneSession {
    private let store: any SettingsStore
    private let auth: SignInModel
    private var phase: ScenePhase = .inactive
    private var address: URL?
    private var origin: HubOrigin?
    private var generation = 0
    private(set) var workspace: PhoneWorkspace?
    private(set) var busy = false
    private(set) var problem: String?
    private(set) var restoring = true
    private(set) var showGreeting = false
    var editingAddress = false
    var addressText: String
    let captureScreen: Int?

    #if DEBUG
    private var draftToClear: HubOrigin?
    #endif

    func prepareDraft(for origin: HubOrigin, root: URL = .applicationSupportDirectory) -> PhoneDraftFile {
        let file = PhoneDraftFile(origin: origin.value, root: root)
        #if DEBUG
        if origin == draftToClear {
            draftToClear = nil
            try? file.remove()
        }
        #endif
        return file
    }

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        #if DEBUG
        let debugAddress = arguments.firstIndex(of: "--hub-url")
            .flatMap { arguments.dropFirst($0 + 1).first }
        if arguments.contains("--clear-manager-draft"), let debugAddress, let url = Self.validatedAddress(debugAddress) {
            draftToClear = HubOrigin(url)
        }
        let debugAuth = arguments.contains("--auth-sheet-hook")
        captureScreen = arguments.firstIndex(of: "--capture-screen")
            .flatMap { arguments.dropFirst($0 + 1).first }.flatMap(Int.init)
        #else
        let debugAddress: String? = nil
        captureScreen = nil
        #endif
        let store: any SettingsStore = debugAddress == nil ? DefaultsStore() : MemoryStore()
        self.store = store
        addressText = debugAddress ?? store.string(for: .hubURL) ?? ""
        let sheet: any AuthSheet
        #if DEBUG
        sheet = debugAuth ? HookAuthSheet(cancels: false) : WebAuthSheet()
        #else
        sheet = WebAuthSheet()
        #endif
        auth = SignInModel(store: KeychainTokenStore(), sheet: sheet,
                           device: DeviceName.current(), install: InstallID.current(store), notes: store,
                           pending: KeychainTokenStore(service: KeychainTokenStore.appService + ".pending"),
                           pins: KeychainPinStore())
    }

    static func validatedAddress(_ words: String) -> URL? {
        let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let origin = HubOrigin(url), origin.isSecure,
              url.user() == nil, url.password() == nil, url.fragment() == nil else { return nil }
        return url
    }

    /// What is on top: the bare background while a saved sign-in is looked up, the brief, or the sign-in page (which also
    /// carries the greeting, over the brief).
    enum Front { case cover, home, signIn }

    static func front(restoring: Bool, hasWorkspace: Bool, greeting: Bool) -> Front {
        if hasWorkspace { return greeting ? .signIn : .home }
        return restoring ? .cover : .signIn
    }

    var front: Front { Self.front(restoring: restoring, hasWorkspace: workspace != nil, greeting: showGreeting) }

    static func greetingDuration(presentSignIn: Bool) -> Duration {
        presentSignIn ? .milliseconds(900) : .zero
    }

    func start() async {
        defer { restoring = false }
        #if DEBUG
        if showPicture(ProcessInfo.processInfo.arguments) { return }
        #endif
        guard address == nil, !addressText.isEmpty else { return }
        await openAddress(presentSignIn: false)
    }

    #if DEBUG
    /// Holds one state of the sign-in page still, for a picture of it: `--dawn-picture waiting`.
    private func showPicture(_ arguments: [String]) -> Bool {
        guard let item = arguments.firstIndex(of: "--dawn-picture")
            .flatMap({ arguments.dropFirst($0 + 1).first }) else { return false }
        busy = item == "waiting"
        if item == "message" { problem = "The hub cannot be reached." }
        editingAddress = item == "change"
        showGreeting = item == "greeting"
        return true
    }
    #endif

    func sceneChanged(_ value: ScenePhase) async {
        phase = value
        await workspace?.sceneChanged(value)
    }

    func openAddress(presentSignIn: Bool = true) async {
        guard !busy else { return }
        guard let url = Self.validatedAddress(addressText), let origin = HubOrigin(url) else {
            problem = "Enter the hub’s HTTPS address."
            return
        }
        editingAddress = false
        busy = true
        var connecting = true
        defer { if connecting { busy = false } }
        problem = nil
        if address != url {
            disconnect()
            address = url
            self.origin = origin
            store.set(url.absoluteString, for: .hubURL)
            await auth.load([origin])
        }
        let unsigned = CoreHub.make(.init(url: url, viewer: nil))
        if case .identityMismatch = auth.state(origin), presentSignIn {
            await auth.retryIdentity(hub: unsigned, origin: origin)
        }
        if case .identityMismatch = auth.state(origin) { return }
        let needsSignIn = auth.token(origin) == nil && presentSignIn
        if needsSignIn {
            guard await auth.signIn(hub: unsigned, address: url, origin: origin) else { return }
        }
        disconnect()
        let connected = generation
        let base = CoreHub.make(.init(url: url, viewer: nil, token: auth.token(origin), pin: auth.pin(origin)))
        let hub = SignedInHub(base: base, events: HubAuthEvents(
            signedOut: { [weak self] in
                guard let self, self.generation == connected else { return }
                self.auth.ended(origin)
                self.disconnect()
            },
            stepUp: { [weak self] in
                guard let self, self.generation == connected else { throw HubFailure.stepUp(.cancelled) }
                try await self.auth.stepUp(hub: base, origin: origin)
            },
            identityChanged: { [weak self] pinned, presented in
                guard let self, self.generation == connected else { return }
                self.auth.stopForIdentity(origin, pinned: pinned, presented: presented)
                self.disconnect()
            }
        ))
        let file = captureScreen == nil ? prepareDraft(for: origin) : nil
        let workspace = PhoneWorkspace(hub: hub, origin: origin.value, draftFile: file)
        let duration = Self.greetingDuration(presentSignIn: needsSignIn)
        showGreeting = duration > .zero
        self.workspace = workspace
        // The person has a screen to act on from here. What follows only reads and may hang: it holds neither the cover
        // nor the button, and a later attempt's `busy` is not this one's to clear.
        restoring = false
        busy = false
        connecting = false
        if showGreeting {
            Task { [weak self] in
                // The fade into the brief is part of the greeting's time, not on top of it.
                let fade = Duration.milliseconds(250)
                try? await Task.sleep(for: duration - fade)
                guard let self, self.generation == connected else { return }
                withAnimation(.easeOut(duration: fade / .seconds(1))) { self.showGreeting = false }
            }
        }
        await workspace.sceneChanged(phase)
        await auth.keepPin(from: base, origin: origin)
    }

    var signInMessage: String? {
        if let problem { return problem }
        guard let origin else { return nil }
        switch auth.state(origin) {
        case .signedOut(.unreachable):
            return unreachableMessage
        case .signedOut(let line):
            return line?.words(hub: origin.name).replacingOccurrences(of: "this Mac", with: "this iPhone")
        case .identityMismatch:
            return "The hub’s identity could not be verified."
        default:
            return nil
        }
    }

    var unreachableMessage: String {
        if let host = address?.host(), host.hasSuffix(".ts.net") {
            return "The hub is only reachable over your private network."
        }
        return "The hub cannot be reached."
    }

    var isCheckingIdentity: Bool {
        guard let origin, case .identityMismatch = auth.state(origin) else { return false }
        return true
    }

    func changeAddress() {
        editingAddress = true
        disconnect()
        address = nil
        origin = nil
        problem = nil
    }

    private func disconnect() {
        showGreeting = false
        generation += 1
        workspace?.retire()
        workspace?.hub.clearToken()
        workspace = nil
    }
}
