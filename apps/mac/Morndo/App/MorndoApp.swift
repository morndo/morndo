import AppKit
import SwiftUI

@main
struct MorndoApp: App {
    @State private var model: AppModel
    @State private var attention: LaneAttention
    private let options: LaunchOptions
    private let store: DefaultsStore
    /// Under the unit tests the app is only a host: it draws nothing and reaches for no hub. (A UI test launches the app
    /// under the same test environment, but with launch arguments; that one is the real app.)
    private let hosting: Bool

    init() {
        // Launch arguments such as `--viewer lea-brandt` are ours; without this AppKit takes the bare word for a file to
        // open, finds none, and shows no window.
        UserDefaults.standard.register(defaults: ["NSTreatUnknownArgumentsAsOpen": "NO"])
        // On macOS 26 AppKit keeps restored window state in a service of its own, and a launch that LaunchServices did
        // not make (a shell, the UI test runner) restores the saved "no window" state: the Window scene never appears.
        // The app restores what it needs itself (its own store), so it opts out of AppKit's restoration (evidence: the
        // unified log shows launchedByLS=0 on those launches; with this default the window opens in every launch mode).
        UserDefaults.standard.register(defaults: ["ApplePersistenceIgnoreState": true])
        // The design's text is drawn without macOS's font smoothing (the mock-up's `-webkit-font-smoothing:
        // antialiased`): with it, every stroke of the same face, size and weight draws about a quarter heavier (look
        // round 07 measured the same word in the mock-up, the app, and Core Text with smoothing on and off). This is the
        // app's own default, in its registration domain, never the system's setting; a launch can still override it.
        UserDefaults.standard.register(defaults: ["AppleFontSmoothing": 0])
        #if DEBUG
        PerfProbe.startIfRequested()
        #endif
        Fonts.register()
        let options = LaunchOptions.parse(CommandLine.arguments)
        self.options = options
        hosting = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil && options.hubURL == nil && !options.resetState
        // Everything the app saves goes to the suite the launch names (the UI tests'), never to the person's own domain.
        // The unit-test host is not an app a person sees: no window, no Dock icon.
        if hosting { NSApplication.shared.setActivationPolicy(.prohibited) }
        let store = DefaultsStore(suiteName: options.defaultsSuite)
        self.store = store
        // The tokens live in the Keychain only; the sheet is Apple's web authentication session.
        let signIn = SignInModel(store: KeychainTokenStore(service: Self.keychainService(options)), sheet: Self.sheet(options),
                                 device: Self.deviceName(options), install: InstallID.current(store), notes: store,
                                 pending: KeychainTokenStore(service: Self.keychainService(options) + ".pending-sign-out"),
                                 pins: KeychainPinStore(service: Self.pinService(options)))
        let model = AppModel(options: options, store: store, makeHub: CoreHub.make, signIn: signIn)
        let attention = LaneAttention()
        attention.prepare(model)
        _model = State(initialValue: model)
        _attention = State(initialValue: attention)
    }

    var body: some Scene {
        Window("Morndo", id: "main") {
            if hosting {
                Color.clear
            } else {
                RootView(model: model)
                    .frame(minWidth: 860, minHeight: 560)
                    .background(WindowConfigurator(size: options.windowSize, store: store, restore: !options.resetState))
                    .preferredColorScheme(.dark)
                    .motionScope()
                    .onOpenURL { url in Task { await model.open(url: url) } }
                    // The app's quit ends a sign-in with a phone that still waits, so no link place stays held on the hub.
                    .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                        Self.endLinkRequestsBeforeQuit(model)
                    }
                    .onChange(of: model.waitingLanes, initial: true) { _, _ in attention.update(model) }
                    .task {
                        #if DEBUG
                        if options.forgetKeychain {
                            let origins = [options.hubURL, options.hubURLDev].compactMap { $0.flatMap(HubOrigin.init) }
                            await DebugForget.run(service: Self.keychainService(options), origins: origins)
                            return
                        }
                        #endif
                        await model.start()
                        #if DEBUG
                        DebugSnapshots.recordPressIfRequested()
                        DebugSnapshots.runIfRequested(model: model)
                        #endif
                    }
            }
        }
        .windowStyle(.hiddenTitleBar)
        // Under the unit tests the host shows no window at all.
        .defaultLaunchBehavior(hosting ? .suppressed : .automatic)
        .windowResizability(.contentMinSize)
        .defaultSize(options.windowSize ?? CGSize(width: 1360, height: 860))
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .textEditing) {
                Button("Command Palette") { model.togglePalette() }
                    .keyboardShortcut("k", modifiers: .command)
                Button("Chat") { model.toggleChat() }
                    .keyboardShortcut("j", modifiers: .command)
            }
            CommandGroup(after: .sidebar) {
                Button("Show or Hide Sidebar") { model.toggleSidebar() }
                    .keyboardShortcut("s", modifiers: [.command, .control])
            }
            CommandGroup(replacing: .appSettings) {
                Button("Hub Address\u{2026}") { model.addressSheetOpen = true }
                    .keyboardShortcut(",", modifiers: .command)
            }
            #if DEBUG
            if DebugConversation.commands {
                CommandMenu("Debug") {
                    Button("Stream a Long Answer") {
                        if let lane = model.conversationLane { Task { await DebugConversation.stream(into: lane) } }
                    }
                    .keyboardShortcut("l", modifiers: [.command, .option, .control])
                    Button("Sweep the Conversation") { DebugSweep.shared.start() }
                        .keyboardShortcut("w", modifiers: [.command, .option, .control])
                }
            }
            #endif
        }
    }
}

extension MorndoApp {
    /// Asks the hub to end a waiting request, and waits a moment for its answer: the process is about to go.
    @MainActor static func endLinkRequestsBeforeQuit(_ model: AppModel) {
        guard model.linkSheet != nil else { return }
        let finished = DispatchSemaphore(value: 0)
        Task.detached { await model.endLinkRequests(); finished.signal() }
        // The model is on the main actor, which this thread holds: let it run while waiting, for at most two seconds.
        let deadline = Date().addingTimeInterval(2)
        while finished.wait(timeout: .now()) == .timedOut, Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.02))
        }
    }

    /// The app's own Keychain service; a debug build's UI test names its own (`--keychain-service`).
    static func keychainService(_ options: LaunchOptions) -> String {
        #if DEBUG
        if let name = options.keychainService { return name }
        #endif
        return KeychainTokenStore.appService
    }

    /// The pin items' service: the app's own, `com.morndo.Morndo.pin`; a UI test's is its Keychain service plus ".pin".
    static func pinService(_ options: LaunchOptions) -> String {
        #if DEBUG
        if let name = options.keychainService { return name + ".pin" }
        #endif
        return KeychainPinStore.appService
    }

    /// Apple's sheet; a debug build's UI test has the hook instead (`--auth-sheet-hook`).
    @MainActor static func sheet(_ options: LaunchOptions) -> any AuthSheet {
        #if DEBUG
        if let hook = options.authSheetHook { return HookAuthSheet(cancels: hook == "cancel") }
        #endif
        return WebAuthSheet()
    }

    /// This Mac's name; a debug build's UI test gives a made-up one (`--device-name`).
    static func deviceName(_ options: LaunchOptions) -> String {
        #if DEBUG
        if let name = options.deviceName { return name }
        #endif
        return DeviceName.current()
    }
}

/// Makes the window the design's: no title bar, the frame colour behind it, the size the launch asked for, and the place
/// it was left (kept by the app's own store, so a launch argument can send it to a suite of its own).
private struct WindowConfigurator: NSViewRepresentable {
    let size: CGSize?
    let store: DefaultsStore
    let restore: Bool

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async { [weak view] in
            guard let window = view?.window else { return }
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.isMovableByWindowBackground = false
            window.backgroundColor = NSColor(Palette.frame.opacity(1))
            window.isRestorable = false
            // AppKit's own frame autosave would write into the app's domain; the store keeps the frame instead.
            window.setFrameAutosaveName("")
            let screens = NSScreen.screens.map(\.visibleFrame)
            let minimum = window.minSize
            if let size {
                window.setContentSize(size)
                window.center()
                // On a screen that holds the size asked for, when the active display (where AppKit opened it) does not.
                let placed = WindowFrames.placed(window.frame, on: screens)
                if placed != window.frame { window.setFrame(placed, display: true) }
            } else if restore, let frame = WindowFrames.decode(store.string(for: .windowFrame)) {
                window.setFrame(frame, display: true)
            }
            // Whatever was asked for (an argument, a restored frame, the default), the window ends inside its screen.
            let fitted = WindowFrames.fitted(window.frame, to: screens, minimum: minimum)
            if fitted != window.frame { window.setFrame(fitted, display: true) }
            context.coordinator.watch(window, store: store)
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor
    final class Coordinator {
        private var tasks: [Task<Void, Never>] = []

        func watch(_ window: NSWindow, store: DefaultsStore) {
            guard tasks.isEmpty else { return }
            for name in [NSWindow.didMoveNotification, NSWindow.didEndLiveResizeNotification] {
                tasks.append(Task { @MainActor [weak window] in
                    for await _ in NotificationCenter.default.notifications(named: name).map({ _ in () }) {
                        guard let window else { return }
                        store.set(WindowFrames.encode(window.frame), for: .windowFrame)
                    }
                })
            }
        }

        deinit { tasks.forEach { $0.cancel() } }
    }
}
