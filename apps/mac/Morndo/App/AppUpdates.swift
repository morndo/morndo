import Foundation
import Observation

enum UpdateBusyReason: CaseIterable, Hashable {
    case unsentInput
    case sheet
    case modalWindow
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
    private let showOpenWindowNotice: () -> Void
    private var install: (() -> Void)?
    @ObservationIgnored private var polling: Task<Void, Never>?

    init(updater: any UpdateChecking, idleSeconds: @escaping () -> TimeInterval,
         busyReasons: @escaping () -> Set<UpdateBusyReason>, confirmRestart: @escaping () -> Bool = { false },
         showOpenWindowNotice: @escaping () -> Void = {}) {
        self.updater = updater
        self.idleSeconds = idleSeconds
        self.busyReasons = busyReasons
        self.confirmRestart = confirmRestart
        self.showOpenWindowNotice = showOpenWindowNotice
    }

    var menuTitle: String { install == nil ? "Check for Updates…" : "Restart to Update" }
    var menuEnabled: Bool { install != nil || updater.canCheckForUpdates }

    func performMenuAction() {
        guard install != nil else {
            if updater.canCheckForUpdates { updater.checkForUpdates() }
            return
        }
        if allowsRestart() { install?() }
    }

    private func allowsRestart() -> Bool {
        let reasons = busyReasons()
        if reasons.contains(.modalWindow) {
            showOpenWindowNotice()
            return false
        }
        return reasons.isDisjoint(with: [.unsentInput, .command]) || confirmRestart()
    }

    func shouldPostponeRelaunch(resume: @escaping () -> Void) -> Bool {
        // A staged install reaches this hook through the menu or the idle check, which already gated it.
        guard install == nil, !allowsRestart() else { return false }
        stageInstallation(resume)
        return true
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
