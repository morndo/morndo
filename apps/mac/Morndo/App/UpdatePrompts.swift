import SwiftUI

/// Prompts and draft input held in view state, including popovers that AppKit does not report as sheets.
@MainActor @Observable
final class UpdatePrompts {
    private var active: [UUID: UpdateBusyReason] = [:]
    var busyReasons: Set<UpdateBusyReason> { Set(active.values) }

    func set(_ id: UUID, reason: UpdateBusyReason?) {
        active[id] = reason
    }
}

private struct UpdatePrompt: ViewModifier {
    @Environment(UpdatePrompts.self) private var prompts: UpdatePrompts?
    @State private var id = UUID()
    let activeReason: UpdateBusyReason?

    func body(content: Content) -> some View {
        content
            .onAppear { prompts?.set(id, reason: activeReason) }
            .onChange(of: activeReason) { _, reason in prompts?.set(id, reason: reason) }
            .onDisappear { prompts?.set(id, reason: nil) }
    }
}

extension View {
    func blocksIdleUpdate(_ active: Bool, reason: UpdateBusyReason = .sheet) -> some View {
        modifier(UpdatePrompt(activeReason: active ? reason : nil))
    }
}
