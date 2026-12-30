import AppKit

/// What the app does when it is told it will terminate: a sign-in with a phone that still waits ends on the hub, so no link
/// place stays held (S8b). The app makes one for its model at launch and keeps it; a test makes one on a center of its own and
/// posts the termination notice to it.
@MainActor
final class QuitHook {
    private let observer: any NSObjectProtocol

    init(model: AppModel, center: NotificationCenter = .default, downloads: HubChatFiles? = nil) {
        observer = center.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { _ in
            // AppKit posts it on the main thread, and a test posts it from the main actor.
            MainActor.assumeIsolated {
                downloads?.removeDownloads()
                Self.endLinkRequests(model)
            }
        }
    }

    /// Ends every request still waiting, whatever hub it is for, and waits a moment for the hubs' answers: the process is about
    /// to go. The cancels need nothing of the main actor, so it can wait here.
    static func endLinkRequests(_ model: AppModel) {
        let attempts = model.takeLinkRequests()
        guard !attempts.isEmpty else { return }
        let finished = DispatchSemaphore(value: 0)
        Task.detached {
            await withTaskGroup(of: Void.self) { group in
                for attempt in attempts { group.addTask { await attempt.cancel() } }
            }
            finished.signal()
        }
        _ = finished.wait(timeout: .now() + 2)
    }
}
