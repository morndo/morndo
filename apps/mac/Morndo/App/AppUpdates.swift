import Foundation
import Observation

enum UpdateBusyReason: CaseIterable, Hashable {
    case unsentInput
    case sheet
    case signIn
    case command
}

struct UpdateIdleState {
    var idleSeconds: TimeInterval
    var busyReasons: Set<UpdateBusyReason>
    var updateReady: Bool

    var shouldInstall: Bool {
        updateReady && busyReasons.isEmpty && idleSeconds.isFinite && idleSeconds >= 30 * 60
    }
}

enum UpdateConfiguration {
    static func allowsUpdates(info: [String: Any], isDebug: Bool, isTesting: Bool, options: LaunchOptions) -> Bool {
        guard !isDebug, !isTesting, options.defaultsSuite == nil, !options.resetState else { return false }
        return ["SUPublicEDKey", "SUFeedURL"].allSatisfy {
            guard let value = info[$0] as? String else { return false }
            return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }
}

@MainActor
protocol UpdateChecking: AnyObject {
    var canCheckForUpdates: Bool { get }
    func checkForUpdates()
}

@MainActor @Observable
final class AppUpdates {
    private let updater: any UpdateChecking
    private let idleSeconds: () -> TimeInterval
    private let busyReasons: () -> Set<UpdateBusyReason>
    private let confirmRestart: () -> Bool
    private var install: (() -> Void)?
    @ObservationIgnored private var polling: Task<Void, Never>?

    init(updater: any UpdateChecking, idleSeconds: @escaping () -> TimeInterval,
         busyReasons: @escaping () -> Set<UpdateBusyReason>, confirmRestart: @escaping () -> Bool = { false }) {
        self.updater = updater
        self.idleSeconds = idleSeconds
        self.busyReasons = busyReasons
        self.confirmRestart = confirmRestart
    }

    var menuTitle: String { install == nil ? "Check for Updates…" : "Restart to Update" }
    var menuEnabled: Bool { install != nil || updater.canCheckForUpdates }

    func performMenuAction() {
        guard install != nil else {
            if updater.canCheckForUpdates { updater.checkForUpdates() }
            return
        }
        let reasons = busyReasons()
        if reasons.contains(.unsentInput) || reasons.contains(.command) {
            guard confirmRestart() else { return }
        }
        install?()
    }

    func shouldPostponeRelaunch(resume: @escaping () -> Void) -> Bool {
        false
    }

    func stageInstallation(_ install: @escaping () -> Void) {
        self.install = install
        guard polling == nil else { return }
        polling = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) }
                catch { return }
                guard let self else { return }
                checkForIdleInstallation()
            }
        }
    }

    func clearInstallation() {
        install = nil
        polling?.cancel()
        polling = nil
    }

    func checkForIdleInstallation() {
        guard let install else { return }
        let state = UpdateIdleState(idleSeconds: idleSeconds(), busyReasons: busyReasons(), updateReady: true)
        if state.shouldInstall { install() }
    }
}
