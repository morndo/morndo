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

    func start() async {
        guard address == nil, !addressText.isEmpty else { return }
        await openAddress(presentSignIn: false)
    }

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
        busy = true
        defer { busy = false }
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
        if auth.token(origin) == nil, presentSignIn {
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
        let workspace = PhoneWorkspace(hub: hub, draftFile: file)
        self.workspace = workspace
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
        disconnect()
        address = nil
        origin = nil
        problem = nil
    }

    private func disconnect() {
        generation += 1
        workspace?.retire()
        workspace?.hub.clearToken()
        workspace = nil
    }
}
