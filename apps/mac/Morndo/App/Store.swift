import Foundation

/// What the app remembers per user.
enum StoreKey: String, CaseIterable {
    case sidebarWidth
    case hubURL
    case hubURLDev
    case module
}

protocol SettingsStore: AnyObject {
    func double(for key: StoreKey) -> Double?
    func string(for key: StoreKey) -> String?
    func set(_ value: Double, for key: StoreKey)
    func set(_ value: String?, for key: StoreKey)
    /// Forgets everything (`--reset-state`).
    func reset()
}

final class MemoryStore: SettingsStore {
    private var values: [StoreKey: Any] = [:]
    func double(for key: StoreKey) -> Double? { values[key] as? Double }
    func string(for key: StoreKey) -> String? { values[key] as? String }
    func set(_ value: Double, for key: StoreKey) { values[key] = value }
    func set(_ value: String?, for key: StoreKey) { values[key] = value }
    func reset() { values = [:] }
}

final class DefaultsStore: SettingsStore {
    private let defaults: UserDefaults
    init(defaults: UserDefaults = .standard) { self.defaults = defaults }
    private func name(_ key: StoreKey) -> String { "morndo.\(key.rawValue)" }
    func double(for key: StoreKey) -> Double? { defaults.object(forKey: name(key)) as? Double }
    func string(for key: StoreKey) -> String? { defaults.string(forKey: name(key)) }
    func set(_ value: Double, for key: StoreKey) { defaults.set(value, forKey: name(key)) }
    func set(_ value: String?, for key: StoreKey) { defaults.set(value, forKey: name(key)) }
    func reset() {
        for key in StoreKey.allCases { defaults.removeObject(forKey: name(key)) }
        // The window's saved frame belongs to the same state.
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("NSWindow Frame") { defaults.removeObject(forKey: key) }
    }
}
