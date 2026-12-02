import Foundation

/// What the app remembers per user.
enum StoreKey: String, CaseIterable {
    case sidebarWidth
    case hubURL
    case hubURLDev
    case module
    /// The main window's frame, as `WindowFrames.encode` writes it.
    case windowFrame
    /// This install's random id (`InstallID`), made once. Not a secret, and never reset.
    case installID
    /// The hub origins whose Keychain item could not be deleted, one per line (`SignInModel`). No token, never reset.
    case keychainDeletesOwed
    /// The hub origins whose token was saved together with a pin (S8a), one per line, never reset: a token of such an origin
    /// whose pin is gone is a stop, not a first use. No secret.
    case pinnedSignIns
}

extension StoreKey {
    /// What `--reset-state` forgets: where the window and the sidebar were, and which module.
    static let resettable: [StoreKey] = [.sidebarWidth, .module, .windowFrame]
}

/// A window frame as one string, for the store.
enum WindowFrames {
    static func encode(_ frame: CGRect) -> String {
        "\(frame.origin.x) \(frame.origin.y) \(frame.size.width) \(frame.size.height)"
    }

    static func decode(_ text: String?) -> CGRect? {
        guard let words = text?.split(separator: " "), words.count == 4 else { return nil }
        let parts = words.compactMap { Double($0) }
        guard parts.count == 4, parts.allSatisfy(\.isFinite), parts[2] > 0, parts[3] > 0 else { return nil }
        return CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
    }

    /// Keep the most-overlapped screen, or the nearest one when the saved screen is gone. The frame is reduced to the
    /// screen's visible bounds and moved inside them; `minimum` holds wherever the screen is large enough for it.
    static func fitted(_ frame: CGRect, to screens: [CGRect], minimum: CGSize = .zero) -> CGRect {
        func overlap(_ screen: CGRect) -> CGFloat {
            let area = screen.intersection(frame)
            return area.isNull ? 0 : area.width * area.height
        }
        func distance(_ screen: CGRect) -> CGFloat {
            let x = max(screen.minX - frame.midX, 0, frame.midX - screen.maxX)
            let y = max(screen.minY - frame.midY, 0, frame.midY - screen.maxY)
            return x * x + y * y
        }
        guard let screen = screens.filter({ !$0.isEmpty }).max(by: { left, right in
            let a = overlap(left), b = overlap(right)
            return a == b ? distance(left) > distance(right) : a < b
        }) else { return frame }
        let width = min(max(frame.width, minimum.width), screen.width)
        let height = min(max(frame.height, minimum.height), screen.height)
        return CGRect(
            x: min(max(frame.minX, screen.minX), screen.maxX - width),
            y: min(max(frame.minY, screen.minY), screen.maxY - height),
            width: width, height: height
        )
    }
}

protocol SettingsStore: AnyObject {
    func double(for key: StoreKey) -> Double?
    func string(for key: StoreKey) -> String?
    func set(_ value: Double, for key: StoreKey)
    func set(_ value: String?, for key: StoreKey)
    /// Forgets the window, the sidebar and the module (`--reset-state`); the hub addresses stay.
    func reset()
}

final class MemoryStore: SettingsStore {
    private var values: [StoreKey: Any] = [:]
    func double(for key: StoreKey) -> Double? { values[key] as? Double }
    func string(for key: StoreKey) -> String? { values[key] as? String }
    func set(_ value: Double, for key: StoreKey) { values[key] = value }
    func set(_ value: String?, for key: StoreKey) { values[key] = value }
    func reset() { for key in StoreKey.resettable { values[key] = nil } }
}

final class DefaultsStore: SettingsStore, @unchecked Sendable {
    /// The suite the UI tests keep the app's state in (their launch passes it as `--defaults-suite`).
    static let suiteForUITests = "com.morndo.Morndo.ui-tests"

    private let defaults: UserDefaults
    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    /// A store in a suite of its own; nil is the app's own domain.
    convenience init(suiteName: String?) {
        self.init(defaults: suiteName.flatMap { UserDefaults(suiteName: $0) } ?? .standard)
    }
    private func name(_ key: StoreKey) -> String { "morndo.\(key.rawValue)" }
    func double(for key: StoreKey) -> Double? { defaults.object(forKey: name(key)) as? Double }
    func string(for key: StoreKey) -> String? { defaults.string(forKey: name(key)) }
    func set(_ value: Double, for key: StoreKey) { defaults.set(value, forKey: name(key)) }
    func set(_ value: String?, for key: StoreKey) { defaults.set(value, forKey: name(key)) }
    func reset() {
        for key in StoreKey.resettable { defaults.removeObject(forKey: name(key)) }
    }
}
