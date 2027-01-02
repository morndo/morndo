import Foundation
import Observation

/// An approval belongs to one signed-in reader, server identity, and session.
@MainActor
final class LetterOutbox {
    struct Scope: Codable, Hashable {
        let origin: String
        let person: String
        let pin: String
        let session: String

        static let software = Scope(origin: "http://127.0.0.1", person: "sample-owner", pin: "software", session: "software")
    }

    struct Entry: Codable {
        let command: Cockpit.Command
        let key: String
        let expiresAt: UInt64
        let snapshot: Data
        let ownerPublicKey: String
        let partner: LetterPartner
        var acknowledged = false

        var expiry: Date { Date(timeIntervalSince1970: TimeInterval(expiresAt)) }
    }

    @MainActor @Observable
    final class Storage {
        fileprivate struct Records: Codable {
            var approvals: [Scope: [String: Entry]] = [:]
            var windows: [Scope: Date] = [:]
        }

        private let vault: any LetterVault
        fileprivate private(set) var records = Records()
        private var loaded = false
        @ObservationIgnored private var expiryTask: Task<Void, Never>?

        init(vault: any LetterVault) { self.vault = vault }

        func prepare() throws {
            if !loaded {
                if let data = try vault.read(.pending) {
                    records = try JSONDecoder().decode(Records.self, from: data)
                }
                loaded = true
                scheduleExpiry()
            }
            try sweep(at: .now)
        }

        fileprivate func update(_ change: (inout Records) -> Void) throws {
            try prepare()
            var next = records
            change(&next)
            try save(next)
        }

        private func save(_ next: Records) throws {
            let data = next.approvals.isEmpty && next.windows.isEmpty ? nil : try JSONEncoder().encode(next)
            try vault.write(data, to: .pending)
            records = next
            scheduleExpiry()
        }

        func sweep(at now: Date) throws {
            guard loaded else { return }
            var next = records
            var changed = false
            for (scope, entries) in records.approvals {
                let current = entries.filter { $0.value.expiry > now }
                if current.count != entries.count {
                    changed = true
                    next.approvals[scope] = current.isEmpty ? nil : current
                }
            }
            next.windows = records.windows.filter { $0.value > now }
            if changed || next.windows.count != records.windows.count { try save(next) }
        }

        func purge(origin: String) throws {
            try update {
                $0.approvals = $0.approvals.filter { $0.key.origin != origin }
                $0.windows = $0.windows.filter { $0.key.origin != origin }
            }
        }

        private func scheduleExpiry() {
            expiryTask?.cancel()
            let dates = records.approvals.values.flatMap { $0.values.map(\.expiry) } + Array(records.windows.values)
            guard let next = dates.min() else { return }
            expiryTask = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow) + 0.01)) }
                catch { return }
                while !Task.isCancelled {
                    do {
                        try self?.sweep(at: .now)
                        self?.scheduleExpiry()
                        return
                    }
                    catch {
                        do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    }
                }
            }
        }
    }

    private let storage: Storage
    private let currentScope: () -> Scope?

    init(storage: Storage, currentScope: @escaping () -> Scope?) {
        self.storage = storage
        self.currentScope = currentScope
    }

    // Isolated DecisionModel unit tests use an in-memory protected-store stand-in.
    #if DEBUG
    convenience init() { self.init(storage: Storage(vault: SoftwareLetterDevice()), currentScope: { .software }) }
    #else
    convenience init() { self.init(storage: Storage(vault: OwnerKey()), currentScope: { nil }) }
    #endif

    func prepare() throws {
        guard currentScope() != nil else { throw SignerError.letterSession }
        try storage.prepare()
    }

    var scope: Scope? { currentScope() }
    var hasScope: Bool { scope != nil }

    subscript(id: Cockpit.DecisionId) -> Entry? {
        guard let scope = currentScope(), let entry = storage.records.approvals[scope]?[id.rawValue],
              entry.expiry > .now else { return nil }
        return entry
    }

    func save(_ entry: Entry?, id: Cockpit.DecisionId) throws {
        guard let scope = currentScope() else { throw SignerError.letterSession }
        try storage.update { records in
            var entries = records.approvals[scope] ?? [:]
            entries[id.rawValue] = entry
            records.approvals[scope] = entries.isEmpty ? nil : entries
        }
    }

    func reconcileTerminalApprovals(hub: any Hub) async throws {
        guard let scope = currentScope(), let approvals = storage.records.approvals[scope], !approvals.isEmpty else { return }
        let queue = try await hub.read(Cockpit.DecisionQueueView.self, "/decisions")
        guard currentScope() == scope else { return }
        let finished = queue.items.filter { $0.state != .open || $0.letterDelivery.map { $0.state != "open" } == true }
        guard finished.contains(where: { approvals[$0.id.rawValue] != nil }) else { return }
        try storage.update { records in
            var entries = records.approvals[scope] ?? [:]
            for item in finished {
                let id = item.id.rawValue
                if entries[id]?.key == approvals[id]?.key { entries[id] = nil }
            }
            records.approvals[scope] = entries.isEmpty ? nil : entries
        }
    }

    var deliveryWindow: Date? {
        guard let scope = currentScope(), let until = storage.records.windows[scope], until > .now else { return nil }
        return until
    }

    func noteDeliveryWindow(_ until: Date) throws {
        guard until > (deliveryWindow ?? .now) else { return }
        try replaceDeliveryWindow(until)
    }

    func replaceDeliveryWindow(_ until: Date?) throws {
        guard let scope = currentScope() else { return }
        let current = until.flatMap { $0 > .now ? $0 : nil }
        guard current != storage.records.windows[scope] else { return }
        try storage.update { $0.windows[scope] = current }
    }
}
