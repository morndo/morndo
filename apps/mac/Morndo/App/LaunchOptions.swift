import CoreGraphics
import Foundation

/// What the app was started with (the UI tests use every one of these).
struct LaunchOptions: Equatable {
    /// The go-to-market module's hub (`--hub-url`).
    var hubURL: URL?
    /// The development module's hub (`--hub-url-dev`).
    var hubURLDev: URL?
    /// Read and act as this person (`--viewer`).
    var viewer: String?
    /// The window's content size (`--window-size 1440x900`).
    var windowSize: CGSize?
    /// Start without saved window, sidebar or chat state (`--reset-state`).
    var resetState: Bool
    /// A place to open once the hub has answered (`--open decision/d1`): see `LinkPlace`.
    var open: String? = nil
    /// Keep everything the app saves in this defaults suite, window frames included, never in the app's own domain
    /// (`--defaults-suite <name>`): a UI run on a person's Mac does not touch their settings.
    var defaultsSuite: String? = nil
    #if DEBUG
    /// Debug builds only, for the UI tests: the Keychain service the tokens are kept under (`--keychain-service <name>`),
    /// so a run never touches the app's own items.
    var keychainService: String? = nil
    /// Debug builds only, for the UI tests: the sign-in sheet's stand-in (`--auth-sheet-hook`, or `--auth-sheet-hook
    /// cancel`): it hands the app the hub page's callback without the system sheet.
    var authSheetHook: String? = nil
    /// Debug builds only, for the UI tests: the name this Mac gives the hub (`--device-name <name>`), a made-up one.
    var deviceName: String? = nil
    /// Debug builds only, for the UI tests: remove what a run kept in the Keychain under its service and quit working
    /// (`--forget-keychain`), through the app's own Keychain code.
    var forgetKeychain = false
    /// Debug builds only, for the capture: Reduce Transparency on for this run (`--reduce-transparency`), never the system setting.
    var reduceTransparency = false
    /// Debug builds only, for the UI tests and the capture: every animation runs this many times slower (`--motion-slow <n>`,
    /// 1 to 40), so a sample taken a moment into a move lands mid-way on a slow machine. Release builds ignore it.
    var motionSlow: Double? = nil
    #endif

    /// A value that is missing or does not make sense is ignored, not fatal.
    static func parse(_ arguments: [String]) -> LaunchOptions {
        func value(_ name: String) -> String? {
            guard let index = arguments.firstIndex(of: name), arguments.indices.contains(index + 1) else { return nil }
            let next = arguments[index + 1]
            return next.hasPrefix("--") ? nil : next
        }
        func url(_ name: String) -> URL? {
            guard let text = value(name), let url = URL(string: text), ["http", "https"].contains(url.scheme), url.host != nil else { return nil }
            return url
        }
        var size: CGSize?
        if let text = value("--window-size") {
            let parts = text.split(separator: "x").compactMap { Double($0) }
            if parts.count == 2, parts[0] > 0, parts[1] > 0 { size = CGSize(width: parts[0], height: parts[1]) }
        }
        var options = LaunchOptions(hubURL: url("--hub-url"), hubURLDev: url("--hub-url-dev"), viewer: value("--viewer"), windowSize: size, resetState: arguments.contains("--reset-state"), open: value("--open"), defaultsSuite: value("--defaults-suite"))
        #if DEBUG
        options.keychainService = value("--keychain-service")
        if arguments.contains("--auth-sheet-hook") { options.authSheetHook = value("--auth-sheet-hook") ?? "callback" }
        options.deviceName = value("--device-name")
        options.forgetKeychain = arguments.contains("--forget-keychain")
        options.reduceTransparency = arguments.contains("--reduce-transparency")
        if let text = value("--motion-slow"), let factor = Double(text), factor >= 1, factor <= 40 { options.motionSlow = factor }
        #endif
        return options
    }
}

/// The sidebar's width: between 224 and 380 points, 236 to start, moved 12 at a time by the arrow keys.
enum SidebarWidth {
    static let minimum = 224.0
    static let maximum = 380.0
    static let standard = 236.0
    static let step = 12.0

    static func clamp(_ width: Double) -> Double {
        min(maximum, max(minimum, width))
    }
}
