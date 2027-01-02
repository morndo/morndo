import Foundation
import Observation

/// An approval belongs to one signed-in reader, server identity, and session.
@MainActor
final class LetterOutbox {
    struct Scope: Codable, Hashable, Sendable {
        let origin: String
        let person: String
        let pin: String
        let session: String

        static let software = Scope(origin: "http://127.0.0.1", person: "sample-owner", pin: "software", session: "software")
    }

    struct Entry: Codable, Sendable {
        let command: Cockpit.Command
        let key: String
        let expiresAt: UInt64
        let snapshot: Data
        let ownerPublicKey: String
        let partner: LetterPartner
        var acknowledged = false

        var expiry: Date { Date(timeIntervalSince1970: TimeInterval(expiresAt)) }
    }

    fileprivate struct Records: Codable, Sendable {
        var approvals: [Scope: [String: Entry]] = [:]
        var windows: [Scope: Date] = [:]
    }

    private actor ProtectedStore {
        private let vault: any LetterVault
        private var records: Records?

        init(vault: any LetterVault) { self.vault = vault }

        func update(at now: Date, _ change: (@Sendable (inout Records) -> Void)?) throws -> Records {
            if records == nil {
                records = try vault.read(.pending).map { try JSONDecoder().decode(Records.self, from: $0) } ?? Records()
            }
            guard let saved = records else { throw SignerError.unavailable }
            var next = saved
            var expired = false
            for (scope, entries) in saved.approvals {
                let current = entries.filter { $0.value.expiry > now }
                if current.count != entries.count {
                    expired = true
                    next.approvals[scope] = current.isEmpty ? nil : current
                }
            }
            next.windows = saved.windows.filter { $0.value.addingTimeInterval(1) > now }
            if change != nil || expired || next.windows.count != saved.windows.count {
                change?(&next)
                let data = next.approvals.isEmpty && next.windows.isEmpty ? nil : try JSONEncoder().encode(next)
                try vault.write(data, to: .pending)
                records = next
            }
            return next
        }
    }

    @MainActor @Observable
    final class Storage {
        private let store: ProtectedStore
        fileprivate private(set) var records = Records()
        @ObservationIgnored private var currentWrite: Task<Void, Error>?
        @ObservationIgnored private var expiryTask: Task<Void, Never>?

        init(vault: any LetterVault) { store = ProtectedStore(vault: vault) }

        func prepare() async throws { try await update() }

        fileprivate func update(at now: Date = .now, _ change: (@Sendable (inout Records) -> Void)? = nil) async throws {
            // Queue in caller order so a sign-out purge follows every already queued approval.
            let previous = currentWrite
            let write = Task {
                _ = await previous?.result
                records = try await store.update(at: now, change)
                scheduleExpiry()
            }
            currentWrite = write
            try await write.value
        }

        func sweep(at now: Date) async throws { try await update(at: now) }

        func purge(origin: String) async throws {
            try await update {
                $0.approvals = $0.approvals.filter { $0.key.origin != origin }
                $0.windows = $0.windows.filter { $0.key.origin != origin }
            }
        }

        private func scheduleExpiry() {
            expiryTask?.cancel()
            let dates = records.approvals.values.flatMap { $0.values.map(\.expiry) } + records.windows.values.map { $0.addingTimeInterval(1) }
            guard let next = dates.min() else { return }
            expiryTask = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow) + 0.01)) }
                catch { return }
                while !Task.isCancelled {
                    do {
                        try await self?.sweep(at: .now)
                        return
                    } catch {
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
    convenience init() { self.init(storage: Storage(vault: SoftwareLetterVault()), currentScope: { .software }) }
    #else
    convenience init() { self.init(storage: Storage(vault: OwnerKey().vault), currentScope: { nil }) }
    #endif

    func prepare() async throws {
        guard currentScope() != nil else { throw SignerError.letterSession }
        try await storage.prepare()
    }

    var scope: Scope? { currentScope() }
    var hasScope: Bool { scope != nil }

    subscript(id: Cockpit.DecisionId) -> Entry? {
        guard let scope = currentScope(), let entry = storage.records.approvals[scope]?[id.rawValue],
              entry.expiry > .now else { return nil }
        return entry
    }

    func save(_ entry: Entry?, id: Cockpit.DecisionId, replacing key: String? = nil) async throws {
        guard let scope = currentScope() else { throw SignerError.letterSession }
        try await storage.update { records in
            var entries = records.approvals[scope] ?? [:]
            guard entries[id.rawValue]?.key == key else { return }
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
        try await storage.update { records in
            var entries = records.approvals[scope] ?? [:]
            for item in finished {
                let id = item.id.rawValue
                if entries[id]?.key == approvals[id]?.key { entries[id] = nil }
            }
            records.approvals[scope] = entries.isEmpty ? nil : entries
        }
    }

    var deliveryWindow: Date? {
        guard let scope = currentScope(), let until = storage.records.windows[scope], until.addingTimeInterval(1) > .now else { return nil }
        return until
    }

    func noteDeliveryWindow(_ until: Date) async throws {
        guard until.addingTimeInterval(1) > .now, deliveryWindow.map({ $0 < until }) ?? true else { return }
        try await replaceDeliveryWindow(until)
    }

    func replaceDeliveryWindow(_ until: Date?) async throws {
        guard let scope = currentScope() else { return }
        let current = until.flatMap { $0.addingTimeInterval(1) > .now ? $0 : nil }
        guard current != storage.records.windows[scope] else { return }
        try await storage.update { $0.windows[scope] = current }
    }
}
