import Foundation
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

        var words: String {
            switch self {
            case .reconnecting: "Reconnecting to the hub\u{2026}"
            case .unreachable: "The hub cannot be reached. Morndo keeps trying and shows it again as soon as it answers."
            case .cannotReach: "The hub cannot be reached. Check its address under Hub Address, then try again."
            case .noCockpit: "That address answers, but it does not serve a Morndo cockpit. Check the hub address."
            }
        }
    }

    let options: LaunchOptions
    private let store: any SettingsStore
    private let makeHub: (HubEndpoint) -> any Hub

    private(set) var module: Module = .gtm
    private(set) var page: Page = .brief
    private(set) var hub: any Hub = OfflineHub()
    private(set) var sidebar: SidebarModel
    private(set) var brief: BriefModel
    private(set) var queue: QueueModel
    private(set) var chat: ChatModel
    private(set) var palette: PaletteModel
    private(set) var decision: DecisionModel?
    private(set) var workspace: Cockpit.WorkspaceView?
    private(set) var connection: HubConnection = .connected
    private(set) var chatOpen = false
    private(set) var paletteOpen = false
    private(set) var toast: String?
    /// Said quietly when a link names a place the viewer may not open, or that is not there.
    private(set) var linkNotice: String?
    private(set) var sidebarWidth: Double
    var sidebarVisible = true
    var addressSheetOpen = false

    /// A place from a link that waits for the hub: it opens once the hub has answered.
    private(set) var pendingLink: LinkPlace?
    /// Whether the current hub has answered a read (a link is opened only after).
    private var hubAnswered = false
    /// The launch's `--open` place opens once, not again when the hub address changes.
    private var launchPlaceHandled = false
    private var readers: [FeedRouter.Views.RawValue: Task<Void, Never>] = [:]
    private var again = Set<FeedRouter.Views.RawValue>()

    private var subscription: (any FeedSubscription)?
    private var history: [Page] = [.brief]
    private var cursor = 0
    private var toastTask: Task<Void, Never>?

    init(options: LaunchOptions, store: any SettingsStore, makeHub: @escaping (HubEndpoint) -> any Hub) {
        self.options = options
        self.store = store
        self.makeHub = makeHub
        if options.resetState { store.reset() }
        sidebarWidth = SidebarWidth.clamp(store.double(for: .sidebarWidth) ?? SidebarWidth.standard)
        let offline = OfflineHub()
        sidebar = SidebarModel(hub: offline)
        brief = BriefModel(hub: offline)
        queue = QueueModel(hub: offline)
        chat = ChatModel(hub: offline)
        palette = PaletteModel(hub: offline)
        if !options.resetState, let saved = store.string(for: .module), let module = Module(rawValue: saved) { self.module = module }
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

    private func connect(_ module: Module) {
        subscription?.cancel()
        hub.close()
        self.module = module
        guard let url = url(for: module) else {
            hub = OfflineHub()
            sidebar = SidebarModel(hub: hub); brief = BriefModel(hub: hub); queue = QueueModel(hub: hub); chat = ChatModel(hub: hub); palette = PaletteModel(hub: hub)
            return
        }
        let next = makeHub(HubEndpoint(url: url, viewer: options.viewer))
        hub = next
        sidebar = SidebarModel(hub: next)
        brief = BriefModel(hub: next)
        queue = QueueModel(hub: next)
        chat = ChatModel(hub: next)
        palette = PaletteModel(hub: next)
        decision = nil
        workspace = nil
        connection = .connected
        hubAnswered = false
        page = .brief
        history = [.brief]
        cursor = 0
        chatOpen = false
        paletteOpen = false
    }

    func start() async {
        // A module that has a hub address: the saved one when it has, else the one that does.
        let usable = availableModules
        connect(usable.contains(module) ? module : (usable.first ?? module))
        guard !needsAddress else { return }
        await loadAll()
        listen()
        if !launchPlaceHandled, let text = options.open {
            launchPlaceHandled = true
            if let place = LinkPlace.parse(text) { await open(place: place) } else { linkNotice = Self.cannotOpen }
        }
        await openPending()
    }

    private func listen() {
        subscription?.cancel()
        subscription = hub.subscribe { [weak self] signal in
            Task { @MainActor in await self?.handle(signal) }
        }
    }

    func switchModule(to next: Module) async {
        guard next != module, availableModules.contains(next) else { return }
        store.set(next.rawValue, for: .module)
        connect(next)
        await loadAll()
        listen()
        await openPending()
    }

    /// Saves the hub addresses (Settings) and starts again with them.
    func setAddresses(gtm: String, dev: String) async {
        store.set(gtm.trimmingCharacters(in: .whitespaces).isEmpty ? nil : gtm.trimmingCharacters(in: .whitespaces), for: .hubURL)
        store.set(dev.trimmingCharacters(in: .whitespaces).isEmpty ? nil : dev.trimmingCharacters(in: .whitespaces), for: .hubURLDev)
        addressSheetOpen = false
        await start()
    }

    // MARK: Reading

    private func loadAll() async {
        async let side: Void = sidebar.load()
        async let work: Void = loadWorkspace()
        async let current: Void = loadCurrentPage()
        _ = await (side, work, current)
        hubAnswered = sidebar.view != nil
    }

    private func loadWorkspace() async {
        workspace = try? await hub.read(Cockpit.WorkspaceView.self, "/workspace")
    }

    /// Reads what the page in front needs.
    func loadCurrentPage() async {
        switch page {
        case .brief: await brief.load()
        case .decide: await queue.load()
        case .decision: await decision?.load()
        default: break
        }
        if chatOpen { await chat.load() }
    }

    // MARK: The feed

    func handle(_ signal: FeedSignal) async {
        switch signal {
        case .frame(let frame):
            await refresh(FeedRouter.affected(by: frame))
        case .unreadable:
            await refresh(.all)
        case .state(let state):
            let regained = state == .connected && connection != .connected
            connection = state
            if regained {
                await refresh(.all)
                await loadWorkspace()
                hubAnswered = hubAnswered || sidebar.view != nil
                await openPending()
            }
        }
    }

    /// Reads the views a change made stale. Each view is read at most once at a time; a frame that comes during a read
    /// asks for one more read when it ends, however many came (a backlog is one read, not hundreds).
    private func refresh(_ views: FeedRouter.Views) async {
        guard !views.isEmpty else { return }
        var tasks: [Task<Void, Never>] = []
        if views.contains(.sidebar) { tasks.append(request(.sidebar) { await self.sidebar.load() }) }
        if views.contains(.brief) { tasks.append(request(.brief) { await self.brief.load() }) }
        if views.contains(.queue), page == .decide { tasks.append(request(.queue) { await self.queue.load() }) }
        if views.contains(.decision), decision != nil { tasks.append(request(.decision) { await self.decision?.load() }) }
        if views.contains(.thread), chatOpen { tasks.append(request(.thread) { await self.chat.load() }) }
        for task in tasks { await task.value }
    }

    /// The read of one view: started if none is running; if one is, it is asked for one more read when it ends.
    private func request(_ view: FeedRouter.Views, _ work: @escaping @MainActor @Sendable () async -> Void) -> Task<Void, Never> {
        let key = view.rawValue
        if let running = readers[key] {
            again.insert(key)
            return running
        }
        let task = Task { @MainActor in
            repeat {
                self.again.remove(key)
                await work()
            } while self.again.contains(key)
            self.readers[key] = nil
        }
        readers[key] = task
        return task
    }

    func retry() async {
        await refresh(.all)
        if workspace == nil { await loadWorkspace() }
        hubAnswered = hubAnswered || sidebar.view != nil
        await openPending()
    }

    var notice: Notice? {
        switch connection {
        case .offline: return hub.retries ? .unreachable : .cannotReach
        case .reconnecting: return .reconnecting
        case .connected:
            guard sidebar.view == nil, sidebar.failure != nil else { return nil }
            if case .http(let status, _)? = sidebar.failureCause, status == 404 { return .noCockpit }
            return hub.retries ? .unreachable : .cannotReach
        }
    }

    // MARK: Navigation

    static let cannotOpen = "That link opens something you may not open, or that is not there any more."

    /// A `morndo://` link, followed while the app runs or at launch.
    func open(url: URL) async {
        guard let place = LinkPlace.parse(url: url) else { linkNotice = Self.cannotOpen; return }
        await open(place: place)
    }

    /// Opens a place. A link that comes before the hub has answered waits for it. Then the hub says whether this reader
    /// may: only a 403 or 404 means no (a quiet notice, nothing opens); a hub that cannot be reached or fails keeps the
    /// link, to be tried when it answers. A link into another module asks that module's hub first and switches only
    /// when it allows the place.
    func open(place: LinkPlace) async {
        guard hubAnswered else { pendingLink = place; return }
        await perform(place)
    }

    private func openPending() async {
        guard hubAnswered, let place = pendingLink else { return }
        await perform(place)
    }

    private enum Check { case allowed, closed, later }

    private func check(_ path: String, on hub: any Hub) async -> Check {
        do {
            _ = try await hub.get(path)
            return .allowed
        } catch HubFailure.http(let status, _) where status == 403 || status == 404 {
            return .closed
        } catch {
            return .later
        }
    }

    private func perform(_ place: LinkPlace) async {
        pendingLink = nil
        let target = place.module ?? module
        if target != module {
            guard availableModules.contains(target), let url = url(for: target) else { linkNotice = Self.cannotOpen; return }
            if let path = place.checkPath {
                let probe = makeHub(HubEndpoint(url: url, viewer: options.viewer))
                let answer = await check(path, on: probe)
                probe.close()
                switch answer {
                case .allowed: break
                case .closed: linkNotice = Self.cannotOpen; return
                case .later: pendingLink = place; return
                }
            }
            await switchModule(to: target)
        } else if let path = place.checkPath {
            switch await check(path, on: hub) {
            case .allowed: break
            case .closed: linkNotice = Self.cannotOpen; return
            case .later: pendingLink = place; return
            }
        }
        navigate(to: place.page)
        if case .decision = place.page { await decision?.load() }
    }

    func dismissLinkNotice() { linkNotice = nil }

    func navigate(to next: Page) {
        linkNotice = nil
        guard next != page else { closeOverlays(); return }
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
        page = next
        closeOverlays()
        if case .decision(let id) = next {
            if decision?.id != id { decision = DecisionModel(hub: hub, id: id) }
        } else {
            decision = nil
        }
    }

    private func closeOverlays() {
        chatOpen = false
        paletteOpen = false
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
        case .decision: decision?.breadcrumb ?? ["Decide", "Decision"]
        case .topic(let id): [module.name, sidebar.view?.groups.first(where: { $0.id == id })?.name ?? page.title]
        case .lane(let id): [module.name, sidebar.view?.groups.flatMap(\.lanes).first(where: { $0.id == id })?.title ?? page.title]
        default: [module.name, page.title]
        }
    }

    // MARK: Chat and palette

    func toggleChat() {
        if chatOpen { chatOpen = false; return }
        paletteOpen = false
        chat.open(page)
        chatOpen = true
        Task { await chat.load() }
    }

    func closeChat() { chatOpen = false }

    /// Opens the chat on the thread of a page (the decision page's "Change something").
    func openChat(on place: Page) {
        paletteOpen = false
        chat.open(place)
        chatOpen = true
        Task { await chat.load() }
    }

    func openPalette(query: String = "") {
        palette.query = query
        paletteOpen = true
        Task { await palette.load() }
    }

    func closePalette() { paletteOpen = false }

    func togglePalette() {
        if paletteOpen { closePalette() } else { openPalette() }
    }

    /// Escape: closes what is on top (the palette, then the chat). False when there was nothing to close.
    @discardableResult
    func escape() -> Bool {
        if paletteOpen { paletteOpen = false; return true }
        if chatOpen { chatOpen = false; return true }
        return false
    }

    /// Return in the palette.
    func runPalette() async {
        let outcome = await palette.run()
        switch outcome {
        case .filed, .ranSkill:
            paletteOpen = false
            if let receipt = palette.receipt { show(toast: receipt) }
            await refresh([.sidebar, .brief])
        case .pickedEngine, .needsWords, .failed, .busy:
            break
        }
    }

    func show(toast text: String) {
        toast = text
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            if !Task.isCancelled { self?.toast = nil }
        }
    }

    func dismissToast() { toast = nil }

    // MARK: Sidebar width

    func setSidebarWidth(_ width: Double) {
        sidebarWidth = SidebarWidth.clamp(width)
        store.set(sidebarWidth, for: .sidebarWidth)
    }

    func resetSidebarWidth() { setSidebarWidth(SidebarWidth.standard) }

    /// An arrow key on the focused edge: one step narrower (-1) or wider (+1).
    func nudgeSidebar(by direction: Double) { setSidebarWidth(sidebarWidth + direction * SidebarWidth.step) }
}
