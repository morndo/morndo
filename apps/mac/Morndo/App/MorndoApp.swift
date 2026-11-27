import AppKit
import SwiftUI

@main
struct MorndoApp: App {
    @State private var model: AppModel
    private let options: LaunchOptions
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
        Fonts.register()
        let options = LaunchOptions.parse(CommandLine.arguments)
        self.options = options
        hosting = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil && options.hubURL == nil && !options.resetState
        _model = State(initialValue: AppModel(options: options, store: DefaultsStore(), makeHub: CoreHub.make))
    }

    var body: some Scene {
        Window("Morndo", id: "main") {
            if hosting {
                Color.clear
            } else {
                RootView(model: model)
                    .frame(minWidth: 860, minHeight: 560)
                    .background(WindowConfigurator(size: options.windowSize))
                    .preferredColorScheme(.dark)
                    .onOpenURL { url in Task { await model.open(url: url) } }
                    .task {
                        await model.start()
                        #if DEBUG
                        DebugSnapshots.runIfRequested(model: model)
                        #endif
                    }
            }
        }
        .windowStyle(.hiddenTitleBar)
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
                Button("Show or Hide Sidebar") { model.sidebarVisible.toggle() }
                    .keyboardShortcut("s", modifiers: [.command, .control])
            }
            CommandGroup(replacing: .appSettings) {
                Button("Hub Address\u{2026}") { model.addressSheetOpen = true }
                    .keyboardShortcut(",", modifiers: .command)
            }
        }
    }
}

/// Makes the window the design's: no title bar, the frame colour behind it, and the size the launch asked for.
private struct WindowConfigurator: NSViewRepresentable {
    let size: CGSize?

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async { [weak view] in
            guard let window = view?.window else { return }
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.isMovableByWindowBackground = false
            window.backgroundColor = NSColor(Palette.frame.opacity(1))
            window.isRestorable = false
            if let size { window.setContentSize(size); window.center() }
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}
