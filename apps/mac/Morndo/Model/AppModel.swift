import AppKit
import CryptoKit
import Foundation
import MorndoCore
import Observation

/// The window's state: which module, which page, the chat and the palette, and the live connection. It holds no
/// business rules; every view is what the hub computed for this reader (ADR-0045, decision 3).
@MainActor @Observable
final class AppModel {
    enum Module: String, CaseIterable, Sendable {
        case gtm, dev

        var name: String { self == .gtm ? "Go-to-market" : "Development" }
    }

    enum Notice: Equatable, Sendable {
        case reconnecting
        /// The hub does not answer and Morndo is trying again.
        case unreachable
        /// The hub does not answer and nothing is trying (the address is not one a hub can have).
        case cannotReach
        /// The address answers, but every cockpit read is "not found": a server that is not a cockpit.
        case noCockpit
        case sidebarUnavailable

        var words: String {
            switch self {
            case .reconnecting: "Reconnecting to the hub\u{2026}"
            case .unreachable: "The hub cannot be reached. Morndo keeps trying and shows it again as soon as it answers."
            case .cannotReach: "The hub cannot be reached. Check its address under Hub Address, then try again."
            case .noCockpit: "That address answers, but it does not serve a Morndo cockpit. Check the hub address."
            case .sidebarUnavailable: "The hub could not load the sidebar."
            }
        }
    }

    let options: LaunchOptions
    /// Reduce Transparency and Increase Contrast, read from the system and followed while the app runs.
    let display: DisplayOptionsWatcher
    private let store: any SettingsStore
    /// The defaults the install id and the API-key pins share. Nil for a memory store.
    var deviceDomain: UserDefaults? { store.deviceDomain }
    private let makeHub: (HubEndpoint) -> any Hub
    /// This Mac's sign-in to each hub (sign-in part B).
    let auth: SignInModel
    let ownerKey: OwnerKey
    var lettersSettingsOpen = false
    private let letterStorage: LetterOutbox.Storage
    private let sampleLetters: Bool

    private func letterOutbox() -> LetterOutbox {
        let session = self.session
        return LetterOutbox(storage: letterStorage) { [weak self] in
            guard let self, self.session == session else { return nil }
            if self.sampleLetters { return .software }
            guard self.hubHasToken, let origin = self.currentOrigin,
                  let pin = self.auth.pin(origin), let token = self.auth.token(origin),
                  let workspace = self.workspace else { return nil }
            let address = self.url(for: self.module)?.absoluteString ?? origin.value
            let sessionID = Data(SHA256.hash(data: Data((address + "\n" + token.secret).utf8))).base64EncodedString()
            return LetterOutbox.Scope(origin: origin.value, person: workspace.me.id.rawValue,
                                      pin: pin.fingerprint, session: sessionID)
        }
    }

    /// The app's own startup, including launches that open on a page other than Letters.
    func startLetterMaintenance() {
        Task { try? await letterStorage.prepare() }
    }

    private(set) var module: Module = .gtm
    private(set) var page: Page = .brief {
        didSet { if page != oldValue { onQuestionAttentionChange?() } }
    }
    private(set) var hub: any Hub = OfflineHub()
    private(set) var sidebar: SidebarModel
    private(set) var brief: BriefModel
    private(set) var attentionDecisions: [Cockpit.BriefDecision]?
    @ObservationIgnored var onLaneAttentionChange: (() -> Void)?
    @ObservationIgnored var onBriefAttentionChange: (() -> Void)?
    @ObservationIgnored var onQuestionAttentionChange: (() -> Void)?
    @ObservationIgnored var onQuestionQueueInvalidated: ((Cockpit.DecisionId?) -> Void)?
    @ObservationIgnored var onQuestionSessionEnded: ((HubOrigin) -> Void)?
    private(set) var queue: QueueModel
    private(set) var manager: ManagerModel
    /// The open topic's or project's page, while one is open (look round 09).
    private(set) var topic: TopicModel?
    private(set) var drafts: DraftsModel
    private(set) var pulls: PullsModel
    private(set) var skills: SkillsModel
    private(set) var settings: SettingsModel
    private(set) var usage: UsageModel
    private(set) var accounts: AccountsModel
    private(set) var ownPages: OwnPagesModel
    private(set) var chat: ChatModel
    private(set) var palette: PaletteModel
    /// The comment mode, the page's comments and the box (comments, slice 2).
    private(set) var comments: CommentModel
    private(set) var decision: DecisionModel?
    private(set) var lane: LaneModel?
    enum LaneCloseSource: Equatable { case page, sidebar, palette }
    private struct LaneCloseRequest {
        enum Action { case close, stop }

        let id: Cockpit.LaneId
        let source: LaneCloseSource
        let page: Page
        let row: (title: String, working: Bool)?
        var action: Action = .close

        var button: String { action == .stop ? "Stop" : "Close" }
    }
    private var pendingLaneClose: LaneCloseRequest?
    private var laneCloseError: (request: LaneCloseRequest, words: String)?
    private var closingLanes: Set<Cockpit.LaneId> = []
    private var laneCloseKeys: [Cockpit.LaneId: String] = [:]
    var laneCloseConfirmation: String? {
        guard let request = pendingLaneClose else { return nil }
        let (title, working) = laneCloseDetails(request)
        let question = if working, let title { "\(title) is still working. \(request.button) it?" }
        else { "\(request.button) \(title ?? "this lane")?" }
        return request.action == .stop ? question : "\(question) The agent stops."
    }
    var laneCloseConfirmationButton: String? { pendingLaneClose?.button }
    /// The Manager's session lane while the Manager page is open and the hub's roster says the Manager is a session (M6).
    private(set) var managerLane: LaneModel?
    private var managerMonitor: Task<Void, Never>?
    private var composerClaim = 0
    private(set) var workspace: Cockpit.WorkspaceView? {
        didSet { if oldValue?.workspace.theme != workspace?.workspace.theme { showTheme() } }
    }
    /// The workspace colour as the person chose it here, until the hub's answer replaces it.
    private var themeHere: Cockpit.Theme?
    /// The colour a slider shows while it is dragged, before the person lets go.
    private var themePreview: Cockpit.Theme?
    /// The workspace menu (the quick picker of the workspace colour) under the workspace's name.
    private(set) var workspaceMenuOpen = false
    private var themeSends = 0
    private let themeState: ThemeState
    /// Everyone in the workspace (`/members`), when this reader may read it (only the owner may); empty otherwise.
    private(set) var members: [Cockpit.Member] = []
    private(set) var connection: HubConnection = .connected
    private(set) var chatOpen = false {
        didSet { if chatOpen && !oldValue { chatOpening &+= 1 } }
    }
    private(set) var chatOpening = 0
    /// The chat kept as a sidebar beside the page, as the workspace's setting says (`chatMode`), until the hub says.
    private var chatDockedHere: Bool?
    /// The dock changes sent and not yet settled: while one is on its way, the panel keeps the choice made here.
    private var chatDockSends = 0
    /// The words of the brief's composer, and whether they are on their way to the hub.
    var directionDraft = ""
    /// What runs the lane the brief's composer files: Auto (the hub chooses), or one of the hub's models the lanes can run.
    var directionEngine: PaletteEngine = .auto
    private(set) var filingDirection = false
    private(set) var directionFailure: String?
    /// The server's CLI to sign in, kept beside `directionFailure` when the hub refused the lane with `signInNeeded`.
    private(set) var directionSignIn: Cockpit.SignInTarget?
    /// The sign-in the sheet runs, from `directionSignIn`.
    private(set) var cliSignIn: CliSignInFlow?
    private(set) var paletteOpen = false
    private(set) var toast: String?
    /// The lane a receipt toast opens ("Open"), when it is about one.
    private(set) var toastLane: Cockpit.LaneId?
    /// Said quietly when a link names a place the viewer may not open, or that is not there.
    private(set) var linkNotice: String?
    private(set) var linkCheckNotice: String?
    private(set) var sidebarWidth: Double
    var sidebarVisible = true
    var addressSheetOpen = false
    /// What started the latest move of a panel (the sidebar, the chat): a key snaps it, a click eases it (LD7).
    private(set) var panelTrigger: Motion.Trigger = .click
    /// Reads what started the change being made now (the event AppKit is handling); a test sets its own.
    @ObservationIgnored var input: @MainActor () -> Motion.Trigger = { Motion.Trigger.current() }

    private struct LinkRequest {
        let id = UUID()
        let place: LinkPlace
        let received: Date
        let questionAddress: String?
        var started: ContinuousClock.Instant?
        var nextRetry = 0
        var checking = false
    }

    var pendingLink: LinkPlace? { linkRequest?.place }
    private var linkRequest: LinkRequest?
    private var linkRetry: Task<Void, Never>?
    private var linkExpiry: Task<Void, Never>?
    let updatePrompts = UpdatePrompts()
    private let commandActivity = ActionKeys()
    private let linkNow: () -> Date
    private let linkRetryDelays: [Duration]
    /// The waits between the tries to tell a hub of a sign-out it has not heard; the last repeats.
    private let signOutRetryDelays: [Duration]
    private var tellingHub: [HubOrigin: Task<Void, Never>] = [:]
    private static let linkLifetime: TimeInterval = 120
    private static let linkCheckWindow: Duration = .seconds(30)
    /// Whether the current hub has answered a read (a link is opened only after).
    private var hubAnswered = false
    /// The launch's `--open` place opens once, not again when the hub address changes.
    private var launchPlaceHandled = false
    private var readers: [FeedRouter.Views.RawValue: Task<Void, Never>] = [:]
    private var again = Set<FeedRouter.Views.RawValue>()

    private var subscription: (any FeedSubscription)?
    private var session = UUID()
    /// Whether the current hub was made with this Mac's token: a 401 from one made without says nothing about a token.
    private var hubHasToken = false
    private var workspaceReadFailure: HubFailure?
    private var feedUpgradeStatus: Int?
    private var actionRecovery: Task<Void, Never>?
    private var history: [Page] = [.brief]
    private var cursor = 0
    /// A send that failed, kept per lane until it is sent or dismissed.
    private var keptDrafts: [Cockpit.LaneId: LaneDraft] = [:]
    private var toastTask: Task<Void, Never>?

    init(
        options: LaunchOptions, store: any SettingsStore, makeHub: @escaping (HubEndpoint) -> any Hub,
        linkNow: @escaping () -> Date = { Date() }, linkRetryDelays: [Duration] = [.seconds(2), .seconds(8), .seconds(24)],
        themeState: ThemeState = .shared,
        signIn: SignInModel? = nil, signOutRetryDelays: [Duration] = [.seconds(10), .seconds(60), .seconds(300)],
        display: DisplayOptionsWatcher? = nil, ownerKey: OwnerKey? = nil, sampleLetters: Bool = false
    ) {
        #if DEBUG
        let ownerKey = ownerKey ?? OwnerKey(device: SoftwareLetterDevice())
        #else
        let ownerKey = ownerKey ?? OwnerKey()
        #endif
        self.themeState = themeState
        self.signOutRetryDelays = signOutRetryDelays
        self.options = options
        self.ownerKey = ownerKey
        letterStorage = LetterOutbox.Storage(vault: ownerKey.vault)
        self.sampleLetters = sampleLetters
        // Discard the old plaintext cache. It has no authenticated scope and cannot be migrated.
        store.set(nil, for: .letterOutbox)
        if let display {
            self.display = display
        } else {
            #if DEBUG
            self.display = DisplayOptionsWatcher(read: { DisplayOptions.system.forcing(options) })
            #else
            self.display = DisplayOptionsWatcher()
            #endif
        }
        self.store = store
        self.makeHub = makeHub
        self.auth = signIn ?? SignInModel(store: MemoryTokenStore(), sheet: UnavailableSheet(), device: "Mac", install: "")
        self.linkNow = linkNow
        self.linkRetryDelays = linkRetryDelays
        if options.resetState { store.reset() }
        sidebarWidth = SidebarWidth.clamp(store.double(for: .sidebarWidth) ?? SidebarWidth.standard)
        let offline = OfflineHub()
        sidebar = SidebarModel(hub: offline)
        brief = BriefModel(hub: offline)
        queue = QueueModel(hub: offline)
        manager = ManagerModel(hub: offline)
        drafts = DraftsModel(hub: offline)
        pulls = PullsModel(hub: offline)
        skills = SkillsModel(hub: offline)
        settings = SettingsModel(hub: offline)
        usage = UsageModel(hub: offline)
        accounts = AccountsModel(hub: offline)
        ownPages = OwnPagesModel(hub: offline)
        chat = ChatModel(hub: offline)
        palette = PaletteModel(hub: offline)
        comments = CommentModel(hub: offline)
        if !options.resetState, let saved = store.string(for: .module), let module = Module(rawValue: saved) { self.module = module }
    }

    var updateBusyReasons: Set<UpdateBusyReason> {
        var reasons = updatePrompts.busyReasons
        if chat.hasUnsentInput || !directionDraft.isEmpty || comments.hasUnsentInput
            || decision?.questions.draft.isEmpty == false || (paletteOpen && !palette.query.isEmpty)
            || lane?.hasUnsentInput == true || managerLane?.hasUnsentInput == true
            || keptDrafts.contains(where: { $0.key != lane?.id && !$0.value.text.isEmpty }) {
            reasons.insert(.unsentInput)
        }
        if addressSheetOpen || laneCloseConfirmation != nil || cliSignIn != nil || workspaceMenuOpen
            || comments.box != nil {
            reasons.insert(.sheet)
        }
        if auth.hasActiveSignIn { reasons.insert(.signIn) }
        if commandActivity.hasCommandsInFlight { reasons.insert(.command) }
        return reasons
    }

    // MARK: Hubs

    private func url(for module: Module) -> URL? {
        switch module {
        case .gtm: options.hubURL ?? store.string(for: .hubURL).flatMap(URL.init(string:))
        case .dev: options.hubURLDev ?? store.string(for: .hubURLDev).flatMap(URL.init(string:))
        }
    }

    var availableModules: [Module] { Module.allCases.filter { url(for: $0) != nil } }

    /// True until a hub address is known, from the launch arguments or from Settings.
    var needsAddress: Bool { url(for: .gtm) == nil && url(for: .dev) == nil }

    var savedAddress: String { url(for: .gtm)?.absoluteString ?? "" }
    var savedDevAddress: String { url(for: .dev)?.absoluteString ?? "" }

    /// The one place a hub that may carry a token is built: from the token and its origin's pin. nil when the pin cannot
    /// be read or was lost: that token is not sent. Without a token, a hub of its own, which carries nothing.
    private func makeTokenHub(address: URL, origin: HubOrigin?, token: DeviceToken?) -> (any Hub)? {
        guard let token else { return makeHub(HubEndpoint(url: address, viewer: options.viewer)) }
        var pin: HubPin?
        if let origin {
            switch auth.pinGuard(origin) {
            case .blocked: return nil
            case .pin(let kept): pin = kept
            case .none: pin = nil
            }
        }
        return makeHub(HubEndpoint(url: address, viewer: options.viewer, token: token, pin: pin))
    }

    private func connect(_ module: Module) {
        resetLaneClose()
        lane?.close()
        lane = nil
        closeManagerLane()
        subscription?.cancel()
        subscription = nil
        hub.actionKeys.observeUnreachable(nil)
        hub.close()
        actionRecovery?.cancel()
        actionRecovery = nil
        readers.values.forEach { $0.cancel() }
        readers.removeAll()
        again.removeAll()

        let session = UUID()
        self.session = session
        self.module = module
        let next: any Hub
        if let address = url(for: module) {
            // The token kept for this hub's origin goes to the core, which sends it on every request and upgrade.
            let origin = HubOrigin(address)
            let token = origin.flatMap { auth.token($0) }
            let built = makeTokenHub(address: address, origin: origin, token: token)
            let base = built ?? makeHub(HubEndpoint(url: address, viewer: options.viewer))
            hubHasToken = built != nil && token != nil
            next = origin.map { SignedInHub(base: base, events: events(origin: $0, base: base, session: session, hadToken: token != nil)) } ?? base
        } else {
            hubHasToken = false
            next = OfflineHub()
        }
        hub = next
        next.actionKeys.observeUnreachable { [weak self] in
            guard let self, self.session == session else { return }
            self.recoverAfterAction()
        }
        sidebar = SidebarModel(hub: next)
        brief = BriefModel(hub: next)
        attentionDecisions = nil
        onQuestionQueueInvalidated?(nil)
        brief.onReadDecisions = { [weak self] rows in
            guard let self, self.session == session else { return }
            self.attentionDecisions = rows
            self.onQuestionAttentionChange?()
        }
        brief.onWrittenChange = { [weak self] in
            guard let self, self.session == session else { return }
            self.onBriefAttentionChange?()
        }
        queue = QueueModel(hub: next)
        manager = ManagerModel(hub: next)
        ownPages = OwnPagesModel(hub: next)
        drafts = DraftsModel(hub: next)
        pulls = PullsModel(hub: next)
        skills = SkillsModel(hub: next)
        settings = SettingsModel(hub: next)
        usage = UsageModel(hub: next)
        accounts = AccountsModel(hub: next)
        topic = nil
        chat = ChatModel(hub: next)
        palette = PaletteModel(hub: next, module: module)
        comments = CommentModel(hub: next)
        decision = nil
        workspace = nil
        members = []
        workspaceReadFailure = nil
        feedUpgradeStatus = nil
        connection = .connected
        hubAnswered = false
        page = .brief
        history = [.brief]
        cursor = 0
        chatOpen = false
        paletteOpen = false
        // The brief's composer starts fresh: a filing running for the old session never touches this one.
        filingDirection = false
        directionFailure = nil
        directionSignIn = nil
        dropCliSignIn()
        directionDraft = ""
        directionEngine = .auto
        chatDockedHere = nil
        onLaneAttentionChange?()
        onQuestionAttentionChange?()
    }

    func start() async {
        // The tokens this Mac keeps, loaded before any hub is asked anything.
        await auth.load(Module.allCases.compactMap { origin(for: $0) })
        // A sign-out the hub never heard, kept from before the quit, goes first; one it still does not hear is tried again.
        for module in Module.allCases {
            guard let address = url(for: module), let origin = origin(for: module), auth.unheardToken(origin) != nil else { continue }
            if await !tellHubOnce(origin, address: address) { tellHubLater(origin, address: address) }
        }
        // A module that has a hub address: the saved one when it has, else the one that does.
        let usable = availableModules
        if !launchPlaceHandled, let text = options.open {
            launchPlaceHandled = true
            if let place = LinkPlace.parse(text) { queueLink(place) } else { linkNotice = Self.cannotOpen }
        }
        await startSession(usable.contains(module) ? module : (usable.first ?? module))
        await openPending()
    }

    private func startSession(_ module: Module, opening link: UUID? = nil) async {
        // A sign-in with a phone that waits on another hub (the address or the module changed) ends there, and no approval of
        // it stores anything.
        await auth.endPhoneRequests(except: origin(for: module))
        connect(module)
        guard !needsAddress, !needsSignIn else { return }
        if let link, let request = currentLink(link) {
            navigate(to: request.place.page)
        }
        let session = self.session
        await refresh(.all)
        // A hub that refused this Mac shows the signed-out state, and nothing follows its feed.
        guard self.session == session, !needsSignIn else { return }
        // A token from before the pin existed pins the key the core proved on this first read; a newer statement of the
        // pinned key is kept too.
        if let origin = currentOrigin { await auth.keepPin(from: hub, origin: origin) }
        listen()
    }

    private func listen() {
        let session = self.session
        subscription = hub.subscribe { [weak self] signal in
            // Rust calls this on the outbox thread. Hold that delivery until the actor is done with the signal.
            let handled = DispatchSemaphore(value: 0)
            Task { @MainActor in
                defer { handled.signal() }
                guard let self, self.session == session else { return }
                await self.handle(signal)
            }
            handled.wait()
        }
    }

    func switchModule(to next: Module) async {
        guard next != module, availableModules.contains(next) else { return }
        dismissLinkNotice()
        if servesBothModules { await switchOnTheHub(to: next) } else { await activateModule(next) }
    }

    /// One hub serves both modules (the usual setup): the two addresses name the same hub. The module is the caller's own
    /// at the hub (`module.switch`), so the hub's answer decides it and the Mac follows. A module with an address of its
    /// own is a hub of its own, and a switch changes hubs.
    private var servesBothModules: Bool {
        guard let gtm = url(for: .gtm), let dev = url(for: .dev), let gtmOrigin = HubOrigin(gtm), let devOrigin = HubOrigin(dev) else { return false }
        // The same origin and the same path: two paths on one origin are two hubs behind one address.
        func path(_ url: URL) -> String { url.path.split(separator: "/").joined(separator: "/") }
        return gtmOrigin == devOrigin && path(gtm) == path(dev)
    }

    private func switchOnTheHub(to next: Module) async {
        let session = self.session
        do {
            try await hub.send(.moduleSwitch(.init(moduleId: next == .dev ? .dev : .gtm)))
        } catch {
            return
        }
        guard self.session == session else { return }
        takeModule(next)
        await refresh(.all)
    }

    /// The Mac's module becomes the one the hub holds for this person, so the header, the sidebar and Settings agree.
    private func adoptHubModule() {
        guard servesBothModules, let id = workspace?.module.id else { return }
        let held: Module
        switch id {
        case .gtm: held = .gtm
        case .dev: held = .dev
        case .unknown: return
        }
        if held != module { takeModule(held) }
    }

    /// Moves to another module of the same hub: its brief first, nothing of the other module's pages kept.
    private func takeModule(_ next: Module) {
        guard next != module else { return }
        cancelLaneClose()
        dismissLaneCloseFailure()
        module = next
        store.set(next.rawValue, for: .module)
        palette = PaletteModel(hub: hub, module: next)
        // Nothing of the other module's pages stays standing: a lane page, the Manager's session, the chat.
        lane?.close()
        lane = nil
        closeManagerLane()
        chatOpen = false
        chat = ChatModel(hub: hub)
        topic = nil
        decision = nil
        page = .brief
        history = [.brief]
        cursor = 0
        paletteOpen = false
    }

    private func activateModule(_ next: Module, opening link: UUID? = nil) async {
        store.set(next.rawValue, for: .module)
        await startSession(next, opening: link)
    }

    /// Saves the hub addresses (Settings) and starts again with them.
    func setAddresses(gtm: String, dev: String) async {
        if !needsAddress { dismissLinkNotice() }
        store.set(gtm.trimmingCharacters(in: .whitespaces).isEmpty ? nil : gtm.trimmingCharacters(in: .whitespaces), for: .hubURL)
        store.set(dev.trimmingCharacters(in: .whitespaces).isEmpty ? nil : dev.trimmingCharacters(in: .whitespaces), for: .hubURLDev)
        addressSheetOpen = false
        await start()
    }

    // MARK: Signing in

    private func origin(for module: Module) -> HubOrigin? { url(for: module).flatMap(HubOrigin.init) }

    private var currentOrigin: HubOrigin? { origin(for: module) }

    var briefNoticeAddress: String? { url(for: module)?.absoluteString }

    /// Where this Mac stands with the current module's hub.
    var signInState: SignInModel.State { currentOrigin.map { auth.state($0) } ?? .unknown }

    /// The window shows the signed-out state: the hub refused this Mac, or the sheet is open.
    var needsSignIn: Bool {
        switch signInState {
        case .signedOut, .signingIn, .identityMismatch: true
        case .unknown, .signedIn: false
        }
    }

    /// A sign-in with a phone is starting or waiting for the current hub.
    var phoneSigningIn: Bool { currentOrigin.map { auth.phoneActive[$0, default: 0] > 0 } ?? false }

    /// One sign-in at a time: the passkey's sheet is open or being exchanged, or one with a phone starts or waits.
    var signingIn: Bool { signInState == .signingIn || phoneSigningIn }

    /// The Keychain item could not be read: the window offers Try again.
    var keychainUnreadable: Bool { signInState == .signedOut(.keychainUnreadable) }

    /// Try again after the Keychain could not be read: reads the item again, and starts with its token when it is there.
    func tryReadAgain() async {
        guard let origin = currentOrigin, keychainUnreadable else { return }
        await auth.reread(origin)
        guard currentOrigin == origin, !needsSignIn else { return }
        await startSession(module)
        await openPending()
    }

    /// Try again, from either stop page: the Keychain read again, or the hub asked to prove its key again. The token goes
    /// out only if the core is satisfied with the key.
    func tryAgain() async {
        if keychainUnreadable { await tryReadAgain(); return }
        guard let address = url(for: module), let origin = currentOrigin, identityStop != nil else { return }
        // The hub proves its key first, from a hub object that carries no token; the stop clears only when it does.
        let looking = makeHub(HubEndpoint(url: address, viewer: options.viewer))
        await auth.retryIdentity(hub: looking, origin: origin)
        looking.close()
        guard currentOrigin == origin, identityStop == nil, !keychainUnreadable else { return }
        await startSession(module)
        await openPending()
    }

    /// Signed in with a token this Mac keeps (Settings offers Sign out).
    var signedIn: Bool { signInState == .signedIn }

    /// The hub as the window names it: its host, and the port when its address has one.
    var hubName: String { currentOrigin?.name ?? "" }

    /// The stop for another identity key, when the hub is stopped for one: what this Mac keeps (nil when it keeps no key:
    /// a first sign-in, or a pin that was lost) and what the hub showed, in the console's form (S8a).
    struct IdentityStop: Equatable, Sendable {
        var pinned: String?
        /// What the hub showed; nil when it showed no key at all (an error status to the identity check).
        var presented: String?
    }

    var identityStop: IdentityStop? {
        guard case .identityMismatch(let pinned, let presented) = signInState else { return nil }
        return IdentityStop(pinned: pinned.isEmpty ? nil : HubFingerprint.display(pinned), presented: presented.isEmpty ? nil : HubFingerprint.display(presented))
    }

    /// What the stop offers: Try again, and Sign in with your phone, the one way to vouch for another key (S8b, H52). It
    /// never offers to trust the hub anyway, nor a sheet.
    enum StopOffer: Equatable, Sendable { case tryAgain, phone }
    var identityStopOffers: [StopOffer] { identityStop == nil ? [] : [.tryAgain, .phone] }

    /// What the sign-in with a phone shows while it waits: the code and the QR address. nil when none is waiting.
    var linkSheet: PhoneSheet? { currentOrigin.flatMap { auth.phoneSheets[$0] } }

    /// The pinned hub key as Settings shows it: the console's form, sixty-four hex digits in groups of four.
    var pinDisplay: String? { currentOrigin.flatMap { auth.pin($0) }.map { HubFingerprint.display($0.fingerprint) } }

    /// The signed-out state's line, when something happened to say.
    var signInWords: String? {
        if let origin = currentOrigin, !origin.isSecure, needsSignIn { return HubAddressWarning.insecure }
        // Why the last sign-in with a phone did not sign this Mac in is said first; a stop stays a stop under it.
        if let origin = currentOrigin, needsSignIn, let line = auth.phoneLine(origin) { return line.words(hub: hubName) }
        if let stop = identityStop, let origin = currentOrigin {
            if !auth.holdsToken(origin) { return "\(hubName) could not confirm its identity key. Nothing was sent to it. Try again." }
            if stop.presented == nil, stop.pinned != nil {
                return "\(hubName) did not prove its identity key. Nothing was sent to it, and this Mac stays signed in. Try again, or sign in with your phone."
            }
            if stop.pinned == nil {
                return "This Mac no longer has the identity key it kept for \(hubName), so nothing is sent to it. The sign-in is kept."
            }
            return "\(hubName) did not show the identity key this Mac keeps for it. Nothing was sent to it, and this Mac stays signed in."
        }
        if case .signedOut(let line?) = signInState { return line.words(hub: hubName) }
        return nil
    }

    /// Sign in: the sheet, then the exchange on a hub without a token; signed in, the window starts again with the token.
    func signIn() async {
        guard let address = url(for: module), let origin = HubOrigin(address) else { return }
        // A hub that did not prove its key gets no sheet from here: only Try again.
        guard identityStop == nil, !signingIn else { return }
        let exchanging = makeHub(HubEndpoint(url: address, viewer: options.viewer))
        defer { exchanging.close() }
        guard await auth.signIn(hub: exchanging, address: address, origin: origin) else { return }
        // The token reaches every hub on this origin at once: the module in front now, which may not be the one that asked
        // (the person switched while the sheet was open), starts again with it.
        guard currentOrigin == origin else { return }
        await startSession(self.module)
        await openPending()
    }

    /// Sign in with your phone (S8b): the Mac shows a QR and a code, and a signed-in device of the person approves. The
    /// request is made on a client that carries no token (H52's recovery), and on approval the new token and the vouched pin
    /// go to a fresh client together; the old client, with the old pin, is let go. The hub holds the new token pending until its
    /// first request and lets it lapse after 60 seconds, so the first request is made at once; a 401 to it shows the sign-in
    /// again with a plain sentence.
    func signInWithPhone() async {
        guard let address = url(for: module), let origin = HubOrigin(address), !(signInState == .signingIn) else { return }
        // The request is made on a client that carries no token, but the pin this Mac keeps: the core checks the vouched
        // statement against it (H52's version rule), and starts, collects and cancels over the platform's TLS check alone.
        let asking = makeHub(HubEndpoint(url: address, viewer: options.viewer, token: nil, pin: auth.pin(origin)))
        defer { asking.close() }
        guard await auth.signInWithPhone(hub: asking, origin: origin) else { return }
        // The first request with the new token, from a client made with the token and the vouched pin. The hub activates the
        // new token (and replaces this install's old session) only at this request.
        if let first = makeTokenHub(address: address, origin: origin, token: auth.token(origin)) {
            defer { first.close() }
            do {
                _ = try await first.get("/workspace")
                await auth.newSignInUsed(origin)
            } catch let failure as HubFailure where failure.isSignedOut {
                auth.lapsed(origin)
                // A sign-out the hub never heard is still owed: it goes on being told.
                tellHubLater(origin, address: address)
                return
            } catch {
                // Any other answer: the window starts and says what it finds; an owed sign-out goes on being told.
                tellHubLater(origin, address: address)
            }
        }
        guard currentOrigin == origin else { return }
        await startSession(self.module)
        await openPending()
    }

    /// The sheet's close: the request ends on the hub, so no link place stays held.
    func closeLinkSheet() async {
        guard let origin = currentOrigin else { return }
        await auth.closePhoneSheet(origin)
    }

    /// Every request still waiting, whatever hub it is for, taken for the app's quit to end (see `QuitHook`).
    func takeLinkRequests() -> [any LinkAttempt] { auth.takePhoneRequests() }

    /// Ends every request still waiting.
    func endLinkRequests() async { await auth.endPhoneRequests() }

    /// Settings' Sign out: the feed and the relay stop, the hub ends this Mac's session, and the token goes.
    func signOut() async {
        guard let origin = currentOrigin, auth.state(origin) == .signedIn else { return }
        let ending = hub
        let address = url(for: module)
        stopHub()
        try? await letterStorage.purge(origin: origin.value)
        await auth.signOut(hub: ending, origin: origin)
        onQuestionSessionEnded?(origin)
        onQuestionAttentionChange?()
        if let address { tellHubLater(origin, address: address) }
    }

    /// One try at telling the hub: true once it has heard it (a 401 counts as heard) and the pending item is gone.
    private func tellHubOnce(_ origin: HubOrigin, address: URL) async -> Bool {
        guard let token = auth.unheardToken(origin) else { return true }
        // The owed token goes only with the pin that guards it; without it, it waits.
        guard let hub = makeTokenHub(address: address, origin: origin, token: token) else { return false }
        defer { hub.close() }
        do {
            try await hub.signOut()
        } catch let failure as HubFailure where failure.isSignedOut {
        } catch HubFailure.identityMismatch {
            // The hub does not show the key this Mac pinned: the sign-out can never be sent, and is not tried again.
            await auth.abandoned(origin)
            return true
        } catch {
            return false
        }
        await auth.heard(origin)
        return true
    }

    /// A sign-out the hub could not hear is sent when it answers: tried again on a growing wait, with the token held only
    /// for that, until the hub has it (or says the session ended already).
    private func tellHubLater(_ origin: HubOrigin, address: URL) {
        guard tellingHub[origin] == nil, auth.unheardToken(origin) != nil else { return }
        tellingHub[origin] = Task { [weak self] in
            var attempt = 0
            while !Task.isCancelled {
                guard let self else { return }
                let delays = self.signOutRetryDelays
                let wait = delays.isEmpty ? Duration.seconds(60) : delays[min(attempt, delays.count - 1)]
                attempt += 1
                do { try await Task.sleep(for: wait) } catch { break }
                guard self.auth.unheardToken(origin) != nil else { break }
                if await self.tellHubOnce(origin, address: address) { break }
            }
            self?.tellingHub[origin] = nil
        }
    }

    /// The events a hub of this session reports about the sign-in (for the current hub, as `connect` binds them).
    func authEvents(for origin: HubOrigin) -> HubAuthEvents {
        events(origin: origin, base: (hub as? SignedInHub)?.base ?? hub, session: session, hadToken: hubHasToken)
    }

    private func events(origin: HubOrigin, base: any Hub, session: UUID, hadToken: Bool) -> HubAuthEvents {
        HubAuthEvents(
            signedOut: { [weak self] in self?.hubSignedOut(origin, session: session, hadToken: hadToken) },
            stepUp: { [weak self] in
                guard let self else { throw HubFailure.stepUp(.failed) }
                do {
                    try await self.auth.stepUp(hub: base, origin: origin)
                } catch HubFailure.identityMismatch(let pinned, let presented) {
                    self.hubIdentityChanged(origin, session: session, pinned: pinned, presented: presented)
                    throw HubFailure.stepUp(.failed)
                } catch let failure as HubFailure where failure.isSignedOut {
                    // The hub ended the session while the step-up was asked for: signed out, as from any request.
                    self.hubSignedOut(origin, session: session, hadToken: hadToken)
                    throw failure
                }
            },
            identityChanged: { [weak self] pinned, presented in
                self?.hubIdentityChanged(origin, session: session, pinned: pinned, presented: presented)
            },
            commandActivity: commandActivity
        )
    }

    /// The hub ended this Mac's session (401 `unauthorized` from any request, or a socket closed 4401): its token goes,
    /// the feed and the relay stop, and the window shows the signed-out state. Nothing reconnects and no sheet opens.
    private func hubSignedOut(_ origin: HubOrigin, session: UUID, hadToken: Bool) {
        guard self.session == session else { return }
        if !hadToken {
            // A hub made before this Mac had a token: its 401 ends nothing that was saved since. The token reaches every hub
            // on the origin, so a sign-in that has finished starts this module again with it, and one under way goes on.
            if auth.token(origin) != nil {
                stopHub()
                let module = self.module
                Task { await self.startSession(module) }
                return
            }
            if auth.state(origin) == .signingIn { stopHub(); return }
        }
        auth.ended(origin)
        Task { try? await letterStorage.purge(origin: origin.value) }
        hub.clearToken()
        onQuestionSessionEnded?(origin)
        stopHub()
    }

    /// The hub did not prove the identity key this Mac pinned (a read, a command, the feed or the relay): the window stops,
    /// the feed and the relay end as on 4401, the token stays stored and nothing more is sent to it. Not a sign-out: the
    /// token is kept, and only Try again (and, from S8b, a vouched key) goes on.
    private func hubIdentityChanged(_ origin: HubOrigin, session: UUID, pinned: String, presented: String) {
        guard self.session == session else { return }
        if case .identityMismatch = auth.state(origin) { return }
        if auth.state(origin) == .signingIn { return }
        auth.stopForIdentity(origin, pinned: pinned, presented: presented)
        stopHub()
    }

    /// Lets the current hub go: its feed, its lane relay and its reads end, and whatever of it is still under way is
    /// ignored from now on.
    private func stopHub() {
        session = UUID()
        attentionDecisions = nil
        onQuestionQueueInvalidated?(nil)
        onQuestionAttentionChange?()
        resetLaneClose()
        dropCliSignIn()
        paletteOpen = false
        chatOpen = false
        lane?.close()
        lane = nil
        closeManagerLane()
        subscription?.cancel()
        subscription = nil
        hub.actionKeys.observeUnreachable(nil)
        hub.close()
        actionRecovery?.cancel()
        actionRecovery = nil
        readers.values.forEach { $0.cancel() }
        readers.removeAll()
        again.removeAll()
    }

    // MARK: Reading

    /// The workspace's people, to name who answered or wrote: the reader and the members.
    var people: PersonNames { PersonNames(me: workspace?.me, members: members) }

    private func loadMembers() async {
        let session = self.session
        guard let view = try? await hub.read(Cockpit.MembersView.self, "/members"), self.session == session else { return }
        members = view.items
    }

    private func loadWorkspace() async {
        // The members come on their own: the first reads, and the feed that follows them, keep their pace.
        Task { await self.loadMembers() }
        let session = self.session
        do {
            let next = try await hub.read(Cockpit.WorkspaceView.self, "/workspace")
            guard self.session == session else { return }
            workspace = next
            workspaceReadFailure = nil
            adoptHubModule()
            if themeSends == 0, themeHere != nil { themeHere = nil; showTheme() }
            if chatDockSends == 0, chatDockedHere != nil { chatDockedHere = nil }
            if chatDocked && !chatOpen {
                chat.open(page)
                chatOpen = true
                Task { await chat.load() }
            }
        } catch {
            guard self.session == session else { return }
            workspaceReadFailure = (error as? HubFailure) ?? .unreachable("workspace read failed")
        }
    }

    /// Reads what the page in front needs.
    func loadCurrentPage() async {
        var views: FeedRouter.Views = chatOpen ? [.thread] : []
        switch page {
        case .brief: views.insert(.brief)
        // The Decide list's cards take their words from the brief.
        case .decide: views.formUnion([.queue, .brief])
        case .decision: views.insert(.decision)
        case .manager: views.insert(.manager)
        case .topic: views.insert(.topic)
        case .drafts: views.insert(.drafts)
        case .pulls: views.insert(.pulls)
        case .skills: views.insert(.skills)
        case .settings: views.insert(.settings)
        case .usage: views.insert(.usage)
        case .accounts: views.insert(.accounts)
        case .ownPages: views.insert(.ownPages)
        case .ownPage: views.insert(.ownPage)
        default: break
        }
        if CommentAnchors.page(page) != nil { views.insert(.comments) }
        await refresh(views)
    }

    // MARK: The feed

    func handle(_ signal: FeedSignal) async {
        switch signal {
        case .frame(let frame):
            if case .event(let event) = frame {
                switch event.body {
                case .decisionChanged(let change): onQuestionQueueInvalidated?(change.decisionId)
                case .decisionExpired(let change): onQuestionQueueInvalidated?(change.decisionId)
                default: break
                }
            }
            if case .event(let event) = frame, case .laneRemoved(let change) = event.body {
                leaveClosedLane(change.laneId)
            }
            // A comment's change: the page in front reads its comments again when it is that comment's page.
            if case .event(let event) = frame, case .commentChanged(let change) = event.body {
                await comments.changed(page: change.page)
                if let decision, decision.showsQuestions { await decision.questions.changed(page: change.page) }
            } else if case .event(let event) = frame, case .pageChanged(let change) = event.body {
                var views = FeedRouter.affected(by: frame)
                if page != .ownPage(change.slug) { views.remove(.ownPage) }
                await refresh(views)
            } else {
                await refresh(FeedRouter.affected(by: frame))
            }
        case .unreadable:
            await refresh(.all)
        case .signedOut:
            if let origin = currentOrigin { hubSignedOut(origin, session: session, hadToken: hubHasToken) }
        case .identityChanged(let pinned, let presented):
            if let origin = currentOrigin { hubIdentityChanged(origin, session: session, pinned: pinned, presented: presented) }
        case .state(let state):
            let regained = state == .connected && connection != .connected
            feedUpgradeStatus = hub.feedUpgradeStatus
            connection = state
            if regained {
                hubAnswered = true
                let session = self.session
                await refresh(.all)
                if self.session == session { await openPending() }
            }
        }
    }

    /// Reads the views a change made stale. Each view is read at most once at a time; an overlapping request asks for
    /// one more read when it ends.
    private func refresh(_ views: FeedRouter.Views) async {
        guard !views.isEmpty, !needsSignIn else { return }
        if views == .all { onQuestionQueueInvalidated?(nil) }
        let session = self.session
        var tasks: [Task<Void, Never>] = []
        if views.contains(.sidebar) { tasks.append(request(.sidebar) {
            async let sidebar: Void = self.sidebar.load()
            // Members changing comes to the sidebar (FeedRouter); the names follow.
            async let members: Void = self.loadMembers()
            await self.lane?.load()
            await sidebar
            if self.session == session {
                self.onLaneAttentionChange?()
                self.onQuestionAttentionChange?()
            }
            // The roster may have moved the Manager between its window and its session.
            self.reconcileManagerLane()
            await self.managerLane?.load()
            await members
        }) }
        if views.contains(.brief) { tasks.append(request(.brief) { await self.brief.load() }) }
        if views.contains(.queue), page == .decide { tasks.append(request(.queue) { await self.queue.load() }) }
        if views.contains(.manager), page == .manager { tasks.append(request(.manager) { await self.manager.load() }) }
        // The topic that is open when the read runs, not the one open when it was asked for: a read already running for
        // another topic runs again for this one.
        if views.contains(.topic), topic != nil { tasks.append(request(.topic) { await self.topic?.load(); self.syncComments() }) }
        if views.contains(.comments), comments.source != nil { tasks.append(request(.comments) { await self.comments.load() }) }
        if views.contains(.drafts), page == .drafts { tasks.append(request(.drafts) { await self.drafts.load() }) }
        if views.contains(.pulls), page == .pulls { tasks.append(request(.pulls) { await self.pulls.load() }) }
        if views.contains(.skills), page == .skills { tasks.append(request(.skills) { await self.skills.load() }) }
        if views.contains(.settings), page == .settings { tasks.append(request(.settings) { await self.settings.load() }) }
        if views.contains(.usage), page == .usage { tasks.append(request(.usage) { await self.usage.load() }) }
        if views.contains(.accounts), page == .accounts { tasks.append(request(.accounts) { await self.accounts.load() }) }
        if views.contains(.decision), decision != nil { tasks.append(request(.decision) {
            guard let decision = self.decision else { return }
            await decision.load()
            if self.decision === decision, decision.showsQuestions { await decision.questions.load() }
        }) }
        if views.contains(.thread), chatOpen { tasks.append(request(.thread) { await self.chat.load() }) }
        if views.contains(.workspace) {
            let workspaceRead = request(.workspace) { await self.loadWorkspace() }
            // Pages uses the workspace's contract version. A reconnect can bring the upgrade it was waiting for.
            if views.contains(.ownPages) || views.contains(.ownPage) {
                await workspaceRead.value
                guard self.session == session else { return }
            } else {
                tasks.append(workspaceRead)
            }
        }
        if views.contains(.ownPages), page == .ownPages || ownPages.list != nil {
            tasks.append(request(.ownPages) { await self.ownPages.loadList(version: self.workspace?.contractVersion) })
        }
        if views.contains(.ownPage), case .ownPage = page {
            tasks.append(request(.ownPage) { await self.ownPages.loadDetail(version: self.workspace?.contractVersion) })
        }
        for task in tasks { await task.value }
        if self.session == session {
            if views.contains(.queue) { try? await letterOutbox().reconcileTerminalApprovals(hub: hub) }
            guard self.session == session else { return }
            hubAnswered = hubAnswered || sidebar.view != nil || brief.view != nil || workspace != nil
                || [sidebar.readFailure, brief.readFailure, workspaceReadFailure].contains {
                    if case .http = $0 { return true }
                    return false
                }
        }
    }

    /// The read of one view: started if none is running; if one is, it is asked for one more read when it ends.
    private func request(_ view: FeedRouter.Views, _ work: @escaping @MainActor @Sendable () async -> Void) -> Task<Void, Never> {
        let key = view.rawValue
        if let running = readers[key] {
            again.insert(key)
            return running
        }
        let session = self.session
        let task = Task { @MainActor in
            while !Task.isCancelled {
                self.again.remove(key)
                await work()
                if self.session != session || !self.again.contains(key) { break }
            }
            if self.session == session { self.readers[key] = nil }
        }
        readers[key] = task
        return task
    }

    /// Approve on the Decide list: the brief's approve (its refusal is said on that decision's item), then the queue is read
    /// again, so a decision settled elsewhere shows as settled and Approve is not left live.
    func approveFromQueue(_ id: Cockpit.DecisionId) async {
        guard !queue.approveLabel(for: id).isEmpty else { return }
        let session = self.session
        await brief.approve(id, detail: queue.detail(for: id))
        guard self.session == session else { return }
        await refresh(.queue)
    }

    var workspaceZone: TimeZone {
        TimeZone(identifier: workspace?.timezone ?? "UTC") ?? .gmt
    }

    func refreshLaterOffers(on shownPage: Page) async {
        guard page == shownPage else { return }
        await refresh(page == .decide ? .queue : .decision)
    }

    func laterFromQueue(_ id: Cockpit.DecisionId, choice: Cockpit.LaterChoice) async {
        let session = self.session
        await brief.putLater(id, choice: choice)
        if self.session == session { await refresh([.queue, .sidebar]) }
    }

    func bringBackFromQueue(_ id: Cockpit.DecisionId) async {
        let session = self.session
        await brief.bringBack(id)
        if self.session == session { await refresh([.queue, .sidebar]) }
    }

    func laterFromDecision(_ decision: DecisionModel, choice: Cockpit.LaterChoice) async {
        let session = self.session
        let position = Int(decision.view?.position.index ?? 1)
        guard await decision.putLater(choice), self.session == session, page == decision.page else { return }
        navigate(to: .decide)
        await refresh(.queue)
        if self.session == session, page == .decide { queue.focusAfterLater(decision.id, formerPosition: position) }
    }

    func retry() async {
        let session = self.session
        await refresh(.all)
        if self.session == session { await openPending() }
    }

    /// A lost reply may leave the feed up. Read again on a bounded backoff until the hub answers.
    private func recoverAfterAction() {
        guard actionRecovery == nil, hub.retries else { return }
        let session = self.session
        actionRecovery = Task { [weak self] in
            var delay = 1
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                guard let self, self.session == session else { return }
                await self.refresh(.all)
                guard self.session == session else { return }
                let stillUnreachable = [self.sidebar.readFailure, self.brief.readFailure, self.workspaceReadFailure].contains {
                    if case .unreachable = $0 { return true }
                    return false
                }
                if !stillUnreachable {
                    self.actionRecovery = nil
                    return
                }
                delay = min(delay * 2, 15)
            }
        }
    }

    var notice: Notice? {
        if sidebar.readFailure?.isNotFound == true, brief.readFailure?.isNotFound == true,
           workspaceReadFailure?.isNotFound == true, feedUpgradeStatus == nil || feedUpgradeStatus == 404 {
            return .noCockpit
        }
        switch connection {
        case .offline: return hub.retries ? .unreachable : .cannotReach
        case .reconnecting: return .reconnecting
        case .connected:
            guard sidebar.view == nil, sidebar.readFailure != nil else { return nil }
            if hubAnswered { return .sidebarUnavailable }
            return actionRecovery == nil ? .cannotReach : .unreachable
        }
    }

    // MARK: Navigation

    static let cannotOpen = "That link opens something you may not open, or that is not there any more."

    /// A `morndo://` link, followed while the app runs or at launch.
    func open(url: URL) async {
        // A sign-in's or a step-up's callback belongs to the sheet that asked for it, which takes it itself.
        if url.scheme == AppScheme.name, ["auth", "step-up"].contains(url.host()) { return }
        guard let place = LinkPlace.parse(url: url) else {
            dismissLinkNotice()
            linkNotice = Self.cannotOpen
            return
        }
        await open(place: place)
    }

    func open(place: LinkPlace) async {
        queueLink(place)
        await openPending()
    }

    func openQuestionNotice(place: LinkPlace, address: String) async {
        queueLink(place, questionAddress: address)
        await openPending()
    }

    private func queueLink(_ place: LinkPlace, questionAddress: String? = nil) {
        dismissLinkNotice()
        let request = LinkRequest(place: place, received: linkNow(), questionAddress: questionAddress)
        linkRequest = request
        let id = request.id
        linkExpiry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(Self.linkLifetime)) } catch { return }
            if self?.linkRequest?.id == id { self?.dropUncheckedLink() }
        }
    }

    private func currentLink(_ id: UUID) -> LinkRequest? {
        guard let request = linkRequest, request.id == id else { return nil }
        if linkNow().timeIntervalSince(request.received) >= Self.linkLifetime {
            dropUncheckedLink()
            return nil
        }
        return request
    }

    private func openPending() async {
        guard let id = linkRequest?.id, var request = currentLink(id), !request.checking, hubAnswered else { return }
        var place = request.place
        var target = place.module ?? module
        guard let address = url(for: target) else {
            dismissLinkNotice()
            linkNotice = Self.cannotOpen
            return
        }

        linkRetry?.cancel()
        linkRetry = nil
        request.checking = true
        let started = request.started ?? .now
        request.started = started
        linkRequest = request

        if let expected = request.questionAddress {
            guard address.absoluteString == expected else {
                dismissLinkNotice()
                linkNotice = Self.cannotOpen
                return
            }
            if briefNoticeAddress != expected {
                await activateModule(target)
                guard currentLink(id) != nil else { return }
            }
            target = module
            place.page = QuestionAttention.currentPage(for: place.page, rows: attentionDecisions ?? [])
        }

        if let path = place.checkPath {
            // The other module's hub is a hub of its own origin's token: signed in there, its 401 is not the answer.
            var probe: (any Hub)?
            if target != module {
                let origin = HubOrigin(address)
                probe = makeTokenHub(address: address, origin: origin, token: origin.flatMap { auth.token($0) })
                if probe == nil {
                    // A token whose pin cannot be read is not sent: the check waits, and the link is tried again.
                    guard let request = currentLink(id) else { return }
                    scheduleLinkRetry(request, after: started)
                    return
                }
            }
            defer { probe?.close() }
            do {
                try await (probe ?? hub).checkLink(path)
            } catch HubFailure.http(let status, _) where status == 403 || status == 404 {
                guard currentLink(id) != nil else { return }
                dismissLinkNotice()
                linkNotice = Self.cannotOpen
                return
            } catch {
                guard let request = currentLink(id) else { return }
                scheduleLinkRetry(request, after: started)
                return
            }
        }

        guard currentLink(id) != nil else { return }
        guard ContinuousClock.now < started + Self.linkCheckWindow else { dropUncheckedLink(); return }
        if target != module {
            // The target hub already verified the record. Open it as its session connects so unrelated reads cannot hold the link.
            if !servesBothModules, place.checkPath != nil {
                await activateModule(target, opening: id)
                return
            }
            await activateModule(target)
            guard currentLink(id) != nil else { return }
        }
        navigate(to: place.page)
        if case .decision = place.page { await refresh(.decision) }
    }

    private func scheduleLinkRetry(_ failed: LinkRequest, after started: ContinuousClock.Instant) {
        var request = failed
        guard linkRetryDelays.indices.contains(request.nextRetry), ContinuousClock.now < started + Self.linkCheckWindow else {
            dropUncheckedLink()
            return
        }
        let deadline = started + linkRetryDelays[request.nextRetry]
        request.nextRetry += 1
        request.checking = false
        linkRequest = request
        linkCheckNotice = "Could not check the link. Morndo will try again."
        let id = request.id
        linkRetry = Task { [weak self] in
            do { try await ContinuousClock().sleep(until: deadline) } catch { return }
            guard let self, self.linkRequest?.id == id else { return }
            self.linkRetry = nil
            await self.openPending()
        }
    }

    private func dropUncheckedLink() {
        dismissLinkNotice()
        linkCheckNotice = "Could not check the link. Open it again to retry."
    }

    func dismissLinkNotice() {
        linkRequest = nil
        linkRetry?.cancel()
        linkRetry = nil
        linkExpiry?.cancel()
        linkExpiry = nil
        linkNotice = nil
        linkCheckNotice = nil
    }

    func navigate(to next: Page) {
        guard next != page else {
            dismissLinkNotice()
            closeOverlays()
            return
        }
        if cursor < history.count - 1 { history.removeSubrange((cursor + 1)...) }
        history.append(next)
        cursor = history.count - 1
        show(next)
    }

    var canGoBack: Bool { cursor > 0 }
    var canGoForward: Bool { cursor < history.count - 1 }

    func goBack() { if canGoBack { cursor -= 1; show(history[cursor]) } }
    func goForward() { if canGoForward { cursor += 1; show(history[cursor]) } }

    private func show(_ next: Page) {
        rememberDraft()
        if let lane { cancelLaneClose(for: lane.id) }
        dismissLinkNotice()
        page = next
        ownPages.select(next)
        chat.open(next)
        closeOverlays()
        lane?.close()
        if case .lane(let id) = next {
            let opened = LaneModel(hub: hub, id: id, onUnavailable: { [weak self] in self?.laneUnavailable($0) },
                                   onSessionEnded: { [weak self] lane in
                                       if self?.pendingLaneClose?.action == .stop { self?.cancelLaneClose(for: lane.id) }
                                   },
                                   onStopRequested: { [weak self] in await self?.requestLaneStop($0) },
                                   people: { [weak self] in self?.people ?? PersonNames() })
            if let kept = keptDrafts[id] { opened.draft = kept }
            lane = opened
        } else {
            lane = nil
        }
        reconcileManagerLane()
        if case .decision(let id) = next {
            if decision?.id != id { decision = DecisionModel(hub: hub, id: id, outbox: letterOutbox()) }
        } else {
            decision = nil
        }
        if case .topic(let id) = next {
            if topic?.id != id { topic = TopicModel(hub: hub, id: id) }
        } else {
            topic = nil
        }
        if !canToggleComments { comments.leave() }
        syncComments()
    }

    /// Puts the Manager page's chat where the hub's roster says the Manager is (M6): on its session lane while the Manager
    /// is a session, on the hub's Manager thread while it is a window. The chat's own state (its place, its drafts) is the
    /// chat model's and stays whichever the Manager is, so a switch while the chat is open loses neither.
    func reconcileManagerLane() {
        guard page == .manager, !needsSignIn else { closeManagerLane(); return }
        // A failed sidebar read says nothing about where the Manager is.
        guard sidebar.view != nil else { return }
        guard let id = sidebar.managerLaneId else { closeManagerLane(); return }
        if managerLane?.id == id { return }
        closeManagerLane()
        let opened = LaneModel(hub: hub, id: id, onUnavailable: { [weak self] in self?.managerLaneUnavailable($0) },
                               people: { [weak self] in self?.people ?? PersonNames() })
        managerLane = opened
        managerMonitor = Task { await opened.monitor() }
    }

    private func closeManagerLane() {
        guard let closing = managerLane else { return }
        managerMonitor?.cancel()
        managerMonitor = nil
        closing.close()
        managerLane = nil
        // Back on the hub's thread: read it again, as the chat shows it now.
        if chatOpen, chat.place?.page.kind == .manager { Task { await chat.load() } }
    }

    private func managerLaneUnavailable(_ unavailable: LaneModel) {
        guard managerLane === unavailable else { return }
        closeManagerLane()
        Task { await refresh(.sidebar) }
    }

    private func laneUnavailable(_ unavailable: LaneModel) {
        guard lane === unavailable else { return }
        let denied = Page.lane(unavailable.id)
        let previous = history[..<cursor].filter { $0 != denied }
        let upcoming = history.dropFirst(cursor + 1).filter { $0 != denied }
        history = (previous.isEmpty ? [.brief] : previous) + upcoming
        cursor = max(0, previous.count - 1)
        show(history[cursor])
        linkNotice = Self.cannotOpen
        Task { await refresh(.sidebar) }
    }

    func requestLaneClose(_ lane: LaneModel) async {
        await requestLaneClose(lane, source: .page)
    }

    private func requestLaneClose(_ lane: LaneModel, source: LaneCloseSource) async {
        guard self.lane === lane else { return }
        let request = LaneCloseRequest(id: lane.id, source: source, page: page, row: nil)
        await requestLaneClose(request, ask: lane.closeNeedsConfirmation)
    }

    func requestLaneClose(id: Cockpit.LaneId, title: String, state: Cockpit.LaneState, source: LaneCloseSource) async {
        let row = (title: LaneTitle.short(title), working: state == .ok || state == .warn)
        await requestLaneClose(LaneCloseRequest(id: id, source: source, page: page, row: row))
    }

    private func requestLaneStop(_ lane: LaneModel) async {
        guard self.lane === lane, lane.closeNeedsConfirmation else { return }
        await requestLaneClose(LaneCloseRequest(id: lane.id, source: .page, page: page, row: nil, action: .stop))
    }

    private func requestLaneClose(_ request: LaneCloseRequest, ask: Bool = true) async {
        guard !needsSignIn, pendingLaneClose == nil, !closingLanes.contains(request.id) else { return }
        laneCloseError = nil
        if ask { pendingLaneClose = request }
        else { await performLaneClose(request) }
    }

    private func laneCloseDetails(_ request: LaneCloseRequest) -> (title: String?, working: Bool) {
        if let row = request.row { return (row.title, row.working) }
        guard let lane, lane.id == request.id, lane.view != nil else { return (nil, false) }
        return (lane.title, lane.closeState == .working)
    }

    func confirmLaneClose() async {
        guard let request = pendingLaneClose else { return }
        cancelLaneClose()
        switch request.action {
        case .close: await performLaneClose(request)
        case .stop:
            if let lane, lane.id == request.id { await lane.stopAfterConfirmation() }
        }
    }

    func cancelLaneClose() { pendingLaneClose = nil }

    private func cancelLaneClose(for id: Cockpit.LaneId) {
        if pendingLaneClose?.id == id { cancelLaneClose() }
    }

    func laneCloseFailure(at source: LaneCloseSource) -> String? {
        guard let failure = laneCloseError, failure.request.source == source,
              source == .sidebar || failure.request.page == page else { return nil }
        return failure.words
    }

    func dismissLaneCloseFailure() { laneCloseError = nil }

    private func resetLaneClose() {
        cancelLaneClose()
        dismissLaneCloseFailure()
        closingLanes.removeAll()
        laneCloseKeys.removeAll()
    }

    private func performLaneClose(_ request: LaneCloseRequest) async {
        let current = session
        let id = request.id
        let title = laneCloseDetails(request).title ?? "lane"
        guard closingLanes.insert(id).inserted else { return }
        defer { if current == session { closingLanes.remove(id) } }
        let key = laneCloseKeys[id] ?? hub.actionKeys.fresh()
        laneCloseKeys[id] = key
        do {
            try await hub.send(.laneAct(.init(act: "close", laneId: id)), key: key)
            guard current == session else { return }
            laneCloseKeys[id] = nil
            if request.source == .palette, page == request.page { closePalette() }
            leaveClosedLane(id)
            show(toast: "Closed \(title)")
            await refresh([.sidebar, .brief, .manager, .topic])
        } catch {
            guard current == session else { return }
            let words: String
            if case HubFailure.http(_, let problem) = error, let detail = problem?.detail, !detail.isEmpty {
                words = detail
            } else {
                words = (error as? HubFailure)?.words(record: "lane") ?? "The lane could not be closed."
            }
            laneCloseError = (request, words)
        }
    }

    private func leaveClosedLane(_ id: Cockpit.LaneId) {
        cancelLaneClose(for: id)
        let closed = Page.lane(id)
        if page == closed {
            let previous = history[..<cursor].filter { $0 != closed }
            let upcoming = history.dropFirst(cursor + 1).filter { $0 != closed }
            history = (previous.isEmpty ? [.manager] : previous) + upcoming
            cursor = max(0, previous.count - 1)
            show(history[cursor])
        } else if history.contains(closed) {
            cursor -= history[..<cursor].filter { $0 == closed }.count
            history.removeAll { $0 == closed }
        }
        keptDrafts[id] = nil
        if toastLane == id { dismissToast() }
    }

    private func rememberDraft() {
        guard let lane else { return }
        if lane.draft.failed { keptDrafts[lane.id] = lane.draft }
        else { keptDrafts[lane.id] = nil }
    }

    private func closeOverlays() {
        if chatOpen || chatDocked { notePanelMove() }
        paletteOpen = false
        // A chat kept as a sidebar stays, on the new page's thread.
        if chatDocked {
            chat.open(page)
            chatOpen = true
            Task { await chat.load() }
        } else {
            chatOpen = false
        }
    }

    /// A pin: a page, a skill macro (opens New lane with the skill filled in), or a link.
    func open(pin: Cockpit.Pin) {
        if pin.kind == .skill, let run = pin.run {
            openPalette(query: run + " ")
        } else if let target = pin.target {
            // A page pin that points at a decision is the Decide queue; the decision is only where it was last pointing.
            navigate(to: pin.kind == .page && target.kind == .decision ? .decide : Page(target: target))
        }
    }

    var breadcrumb: [String] {
        switch page {
        // "Brief / Monday 16 November": the edition's day, on the workspace's clock.
        case .brief: ["Brief"] + (brief.view.flatMap { Clock.longDay($0.at) }.map { [$0] } ?? [])
        case .decision: decision?.breadcrumb ?? ["Decide", "Decision"]
        // "Partnerships / Big-brand partners": the topic, then what it is about (its crumb), as the mock-up says it.
        case .topic(let id): topicCrumb(id)
        // "Drafts / 4 waiting in your mail", "Skills / Skills and setup", "Settings / Workspace".
        case .drafts: ["Drafts"] + (drafts.view.map { [DraftWords.crumb($0.count)] } ?? [])
        case .pulls: [page.title] + (pulls.view.map { [PullWords.crumb($0)] } ?? [])
        case .skills: ["Skills", "Skills and setup"]
        case .settings: ["Settings", lettersSettingsOpen ? "Letters" : "Workspace"]
        case .usage: ["Usage"]
        case .accounts: ["Accounts"]
        case .ownPages: ["Pages"]
        case .ownPage: ["Pages", ownPages.detail?.title ?? page.title]
        // "Partnerships / Outreach, wave 2: retail": the lane's topic (or the Manager), then its short title.
        case .lane(let id): [laneTopic(id) ?? "Manager", laneTitle(id) ?? page.title]
        // "Manager / Everything in motion", as the mock-up's page says where it is.
        case .manager: ["Manager", "Everything in motion"]
        default: [module.name, page.title]
        }
    }

    /// A topic's page in the breadcrumb: its name, then its crumb once the page is read.
    private func topicCrumb(_ id: Cockpit.TopicId) -> [String] {
        let name = topic?.view?.name ?? sidebar.view?.groups.first(where: { $0.id == id })?.name ?? page.title
        guard let crumb = topic?.view?.crumb, !crumb.isEmpty else { return [name] }
        return [name, crumb]
    }

    /// The topic a lane is filed under, as the sidebar names it.
    func laneTopic(_ id: Cockpit.LaneId) -> String? {
        sidebar.view?.groups.first { $0.lanes.contains { $0.id == id } }?.name
    }

    /// A lane's title as its page shows it: the open lane's own, else the sidebar's, cut short the same way.
    func laneTitle(_ id: Cockpit.LaneId) -> String? {
        if let lane, lane.id == id, lane.view != nil { return lane.title }
        let row = sidebar.view.flatMap { tree in (tree.managerLanes + tree.groups.flatMap(\.lanes)).first { $0.id == id } }
        return row.map { LaneTitle.short($0.title) }
    }

    // MARK: Chat and palette

    /// The sidebar's button and ⌃⌘S: it goes, or comes back.
    func toggleSidebar() {
        notePanelMove()
        sidebarVisible.toggle()
    }

    /// Notes what started the panel move being made now, for the views' motion: a key snaps, a click eases (LD7).
    private func notePanelMove() {
        let trigger = input()
        if panelTrigger != trigger { panelTrigger = trigger }
    }

    /// Whether the chat stays open as a sidebar beside the page (the mock-up's "Keep as a sidebar").
    var chatDocked: Bool { chatDockedHere ?? (workspace?.chatMode == .sidebar) }

    /// Keeps the chat as a sidebar, or lets it float again; the workspace remembers the choice.
    func setChatDocked(_ docked: Bool) {
        notePanelMove()
        chatDockedHere = docked
        if docked {
            paletteOpen = false
            chat.open(page)
            chatOpen = true
            Task { await chat.load() }
        }
        chatDockSends += 1
        let current = session
        Task {
            do {
                _ = try await hub.send(.prefsSet(.init(chatMode: docked ? .sidebar : .floating)))
            } catch {
                chatDockSends -= 1
                guard current == session else { return }
                show(toast: (error as? HubFailure)?.words(record: "setting") ?? "The hub cannot be reached.")
                // Refused: the panel goes back to what the hub has at once, unless a later choice is on its way.
                if chatDockSends == 0 { chatDockedHere = nil }
                await refresh(.workspace)
                return
            }
            // Kept: the choice stays through the read that follows, so the panel never shows the old mode in between.
            // When that read fails, the next read that succeeds hands over (loadWorkspace).
            if current == session { await refresh(.workspace) }
            chatDockSends -= 1
            if chatDockSends == 0, current == session, workspaceReadFailure == nil { chatDockedHere = nil }
        }
    }

    // MARK: The workspace colour

    /// The workspace's colour, Strength and Glass: what the person just chose here, else what the hub keeps.
    var theme: Cockpit.Theme? { themePreview ?? themeHere ?? workspace?.workspace.theme }

    /// The sidebar's glass: from the colour in force, so it moves with a drag and an applied choice as the rest does.
    var sidebarInk: SidebarInk { SidebarInk(theme: theme).applying(display.options) }

    /// The theme the hub holds, or the person's last choice that is still on its way to it: what a change starts from.
    private var committedTheme: Cockpit.Theme? { themeHere ?? workspace?.workspace.theme }

    /// A slider being dragged: the window follows it at once, and nothing is sent until the person lets go (`nil`).
    func previewTheme(_ change: ThemeChange?) {
        themePreview = change.flatMap { committedTheme?.applying($0) }
        showTheme()
    }

    func toggleWorkspaceMenu() { workspaceMenuOpen.toggle() }
    func closeWorkspaceMenu() { workspaceMenuOpen = false }

    /// Draws the colour in force; with no workspace read yet the window keeps the colour it has.
    private func showTheme() { if let theme { themeState.apply(theme) } }

    /// Applies a change of the workspace colour at once, sends it (`prefs.set`) and follows the hub's answer: a refusal or an
    /// unreachable hub is said in the toast and the colour goes back to the hub's.
    func setTheme(_ change: ThemeChange) async {
        if themePreview != nil { themePreview = nil; showTheme() }
        guard let current = committedTheme else { return }
        let next = current.applying(change)
        guard next != current else { return }
        let patch = change.patch(from: current)
        themeHere = next
        themeSends += 1
        showTheme()
        let session = self.session
        var kept = false
        do {
            _ = try await hub.send(.prefsSet(.init(theme: patch)))
            kept = true
        } catch {
            if session == self.session {
                show(toast: (error as? HubFailure)?.words(record: "setting") ?? "The hub cannot be reached.")
            }
        }
        if session == self.session { await refresh(.workspace) }
        themeSends -= 1
        // A choice the hub kept stays when the re-read fails: the next read that succeeds hands over to the hub's.
        if themeSends == 0, !(kept && workspaceReadFailure != nil) {
            themeHere = nil
            showTheme()
        }
    }

    func toggleChat() {
        notePanelMove()
        if chatOpen {
            // The chat open behind the Comments panel: the first press brings it forward; the next closes it.
            if comments.panelOpen { comments.closePanel() } else { chatOpen = false }
            return
        }
        guard !needsSignIn else { return }
        #if DEBUG
        if conversationLane?.attached == true { PerfProbe.begin(.chatOpen) }
        #endif
        paletteOpen = false
        // Chat shows the chat: the Comments panel does not take its place.
        comments.closePanel()
        chat.open(page)
        chat.stopChange(focus: false)
        chatOpen = true
        Task { await chat.load() }
        // On a coding-agent lane the chat is the lane's conversation: its composer takes the keyboard, as the chat's does.
        if conversationLane != nil { scheduleComposerFocus() }
    }

    /// The open lane when the chat holds its conversation: a lane run by a coding agent (look round 06, LD2a). Other
    /// pages, a lane without a session and a terminal lane keep the hub's thread in the chat.
    var conversationLane: LaneModel? {
        if let lane { return lane.converses ? lane : nil }
        // The Manager page's chat, while the Manager is a session (M6).
        if page == .manager, let managerLane, managerLane.converses { return managerLane }
        return nil
    }

    /// Whether the chat holds the Manager's session conversation: what is written there goes through the hub's Manager
    /// queue (the chat model's send), never into the session by this app.
    var chatIsManagerSession: Bool { page == .manager && conversationLane != nil && conversationLane === managerLane }

    /// The page's "Answer in the chat": the chat opens (floating, or kept as a sidebar as the workspace keeps it) on the
    /// lane's conversation at its newest, with the first open ask in view. The page never answers an ask itself.
    func answerInChat() {
        guard let lane = conversationLane else { return }
        paletteOpen = false
        comments.closePanel()
        if !chatOpen {
            notePanelMove()
            chat.open(page)
            chat.stopChange(focus: false)
            chatOpen = true
            Task { await chat.load() }
        }
        lane.requestAnswer()
    }

    /// The chat's width kept as a sidebar: the workspace's (`--chat-w`), or on a coding-agent lane at least the width its
    /// conversation needs while the window keeps the page's minimum beside it (`room`: the page and the chat together).
    func dockedChatWidth(room: CGFloat? = nil) -> CGFloat {
        ChatWidth.docked(lane: conversationLane != nil, workspace: CGFloat(workspace?.layout.chatWidth ?? 380), room: room)
    }

    func closeChat() {
        notePanelMove()
        if chatDocked { setChatDocked(false) }
        chatOpen = false
    }

    /// The decision page's Change something: the decision's chat beside the decision (kept as a sidebar, or floating with
    /// the decide bar ending left of it), its composer writing the decision's change request, with the keyboard.
    func changeSomething(on decision: DecisionModel) {
        notePanelMove()
        decision.dismissFailure()
        paletteOpen = false
        chat.open(decision.page)
        chat.startChange(decision.id)
        chatOpen = true
        Task { await chat.load() }
    }

    /// New lane: the palette, from the sidebar's row, ⌘K or a skill's pin (its command filled in). On a topic's page
    /// it starts with that topic chosen.
    func openPalette(query: String = "") {
        // Nothing that needs the hub opens while this Mac is signed out of it.
        guard !needsSignIn else { return }
        workspaceMenuOpen = false
        let topic: Cockpit.TopicId? = if case .topic(let id) = page { id } else { nil }
        palette.open(query: query, topic: topic, groups: sidebar.view?.groups ?? [], canCloseLane: lane != nil)
        paletteOpen = true
        Task { await palette.load() }
    }

    func closePalette() { paletteOpen = false }

    func togglePalette() {
        if paletteOpen { closePalette() } else { openPalette() }
    }

    /// Escape: closes what is on top (the palette, then the comment box, the bubble, the mode and the panel, then the
    /// chat). False when there was nothing to close.
    @discardableResult
    func escape() -> Bool {
        if pendingLaneClose != nil { cancelLaneClose(); return true }
        if workspaceMenuOpen { workspaceMenuOpen = false; return true }
        if paletteOpen { paletteOpen = false; return true }
        if comments.box != nil || comments.selection != nil || comments.on {
            if comments.box == nil, comments.selection == nil { notePanelMove() }
            return comments.escape()
        }
        if comments.panelOpen { notePanelMove(); comments.closePanel(); return true }
        if chatOpen && !chatDocked { notePanelMove(); chatOpen = false; return true }
        return false
    }

    // MARK: Comments

    /// What the page in front takes comments on: a topic's or a project's page, with what it shows; nothing elsewhere yet.
    func syncComments() {
        guard let commentPage = CommentAnchors.page(page) else {
            comments.source = nil
            return
        }
        let next: CommentSource
        if let view = topic?.view {
            next = CommentSource(page: commentPage, name: view.name, spots: CommentAnchors.spots(view), recipients: CommentAnchors.recipients(view),
                                 words: CommentAnchors.wordSpots(view))
        } else {
            next = CommentSource(page: commentPage, name: breadcrumb.first ?? page.title, spots: [], recipients: [CommentAnchors.manager])
        }
        if comments.source != next { comments.source = next }
    }

    var canToggleComments: Bool {
        guard !needsSignIn, lane == nil else { return false }
        switch page {
        case .ownPages, .ownPage: return false
        default: return true
        }
    }

    /// Comment in the toolbar, or C: the mode goes on or off. From the key the keyboard lands on the first target in view.
    func toggleComments(byKey: Bool = false) {
        guard canToggleComments else { return }
        notePanelMove()
        paletteOpen = false
        workspaceMenuOpen = false
        comments.toggle(byKey: byKey, firstInView: byKey ? comments.firstInView() : nil)
    }

    /// The bar's Done.
    func leaveComments() {
        notePanelMove()
        comments.leave()
    }

    /// The page's count, the bar's All comments, the panel's X: the Comments panel where the chat docks.
    func toggleCommentsPanel() {
        notePanelMove()
        comments.togglePanel()
    }

    /// The box's X.
    func closeCommentBox() { comments.closeBox() }

    /// A comment chosen in the panel: its thread opens where it sits.
    func chooseComment(_ id: Cockpit.CommentId) { comments.choose(id) }

    /// Return in the palette, or a click on one of its rows. A lane filed (or a skill run) is said in a receipt with a
    /// way to open it, and the palette stays open for the next one: Escape closes it.
    func runPalette(row: String? = nil) async {
        let current = session
        let outcome = if let row { await palette.run(row: row) } else { await palette.run() }
        guard current == session else { return }
        switch outcome {
        case .openPages:
            navigate(to: .ownPages)
        case .closeLane:
            if let lane { await requestLaneClose(lane, source: .palette) }
        case .filed, .ranSkill:
            show(toast: palette.receipt.map(receiptWords) ?? "Filed as its own lane. It shows in the sidebar.", lane: palette.filedLane)
            await refresh([.sidebar, .brief])
        case .choseEngine, .choseTopic, .needsWords, .failed, .busy, .unavailable, .noSkill:
            break
        }
    }

    /// The brief's composer: the words become a lane, filed where they belong, as the palette files them.
    func fileDirection() async {
        let text = directionDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !filingDirection else { return }
        let current = session
        filingDirection = true
        directionFailure = nil
        directionSignIn = nil
        defer { if current == session { filingDirection = false } }
        do {
            guard let command = PaletteModel.laneCommand(engine: directionEngine, text: text, topic: nil) else {
                directionFailure = "\(directionEngineName) does not run in lanes yet. Choose another."
                return
            }
            let result = try await hub.send(.laneFile(command))
            guard current == session else { return }
            if directionDraft.trimmingCharacters(in: .whitespacesAndNewlines) == text { directionDraft = "" }
            show(toast: result?.receipt.map(receiptWords) ?? "Filed. It shows in the sidebar.")
            await refresh([.sidebar, .brief])
        } catch {
            guard current == session else { return }
            let failure = error as? HubFailure
            directionFailure = failure?.words(record: "lane") ?? "The hub cannot be reached."
            directionSignIn = failure?.signInTarget
        }
    }

    func dismissDirectionFailure() {
        directionFailure = nil
        directionSignIn = nil
    }

    /// Begins the sign-in the sheet shows. With no `target`, it is the brief's refusal (`directionSignIn`). Accounts
    /// passes the signed-out login. The link opens in the default browser.
    func beginCliSignIn(
        target: Cockpit.SignInTarget? = nil,
        openLink: @escaping @MainActor (URL) -> Void = { NSWorkspace.shared.open($0) },
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        guard let chosen = target ?? directionSignIn else { return }
        let current = session
        let fromDirection = target == nil
        cliSignIn = CliSignInFlow(
            hub: hub, target: chosen, openLink: openLink, sleep: sleep,
            signedInWords: fromDirection ? "Signed in. Send it again." : "Signed in.",
            onSignedIn: { [weak self] in
            // A flow of an old session never touches the new one.
            guard let self, self.session == current else { return }
            if fromDirection {
                self.directionSignIn = nil
                self.directionFailure = nil
            }
            if self.page == .usage || self.page == .accounts {
                let views: FeedRouter.Views = self.page == .usage ? .usage : .accounts
                Task { await self.refresh(views) }
            }
        })
    }

    /// Closes the sign-in sheet; a sign-in still live on the hub is cancelled, without waiting for the answer.
    func endCliSignIn() { dropCliSignIn() }

    private func dropCliSignIn() {
        guard let flow = cliSignIn else { return }
        cliSignIn = nil
        Task { await flow.cancel() }
    }

    /// The models the brief's composer offers, as the palette does.
    var directionChoices: [PaletteModel.EngineChoice] { PaletteModel.engineChoices(of: chat.engines) }

    /// The chosen engine's name, for the composer's menu.
    var directionEngineName: String {
        switch directionEngine {
        case .auto: "Auto"
        case .terminal: "Terminal"
        case .model(let id): chat.engines.first { $0.id == id }?.name ?? id.rawValue
        }
    }

    /// A choice of the composer's menu; one the lanes cannot run chooses nothing.
    func chooseDirectionEngine(_ choice: PaletteModel.EngineChoice) {
        guard choice.enabled else { return }
        directionEngine = choice.engine
    }

    /// "Filed under Partnerships. Sender leads."
    private func receiptWords(_ receipt: Cockpit.Receipt) -> String {
        if let place = receipt.filedUnder, place.kind == .topic, let id = place.id,
           let topic = sidebar.view?.groups.first(where: { $0.id.rawValue == id })?.name {
            return "Filed under \(topic). \(receipt.lead.shortName) leads."
        }
        return "Filed. The Manager keeps it until it knows where it belongs."
    }

    /// The receipt's Open: the lane it filed, with the keyboard in its composer.
    func openToastLane() {
        guard let id = toastLane else { return }
        dismissToast()
        navigate(to: .lane(id))
        scheduleComposerFocus()
    }

    private func scheduleComposerFocus() {
        composerClaim += 1
        let claim = composerClaim
        let laneID = conversationLane?.id
        conversationLane?.armComposer()
        Task { [weak self] in
            for delay in [0.05, 0.25] {
                try? await Task.sleep(for: .seconds(delay))
                guard let self, self.composerClaim == claim, self.conversationLane?.id == laneID else { return }
                self.conversationLane?.armComposer()
            }
        }
    }

    /// A lane needs this reader when the hub marks it `warn`. The sidebar word is not that mark: one hub says
    /// "Waits for you" and another says "needs you".
    static func needsYou(_ lane: Cockpit.SidebarLane) -> Bool {
        lane.state == .warn
    }

    var waitingLanes: [Cockpit.SidebarLane] {
        guard let tree = sidebar.view else { return [] }
        return (tree.managerLanes + tree.groups.flatMap(\.lanes)).filter(Self.needsYou)
    }

    func show(toast text: String, lane: Cockpit.LaneId? = nil) {
        toast = text
        toastLane = lane
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(lane == nil ? 5 : 8))
            if !Task.isCancelled { self?.toast = nil; self?.toastLane = nil }
        }
    }

    func dismissToast() {
        toast = nil
        toastLane = nil
    }

    // MARK: Sidebar width

    func setSidebarWidth(_ width: Double) {
        sidebarWidth = SidebarWidth.clamp(width)
        store.set(sidebarWidth, for: .sidebarWidth)
    }

    func resetSidebarWidth() { setSidebarWidth(SidebarWidth.standard) }

    /// An arrow key on the focused edge: one step narrower (-1) or wider (+1).
    func nudgeSidebar(by direction: Double) { setSidebarWidth(sidebarWidth + direction * SidebarWidth.step) }
}
