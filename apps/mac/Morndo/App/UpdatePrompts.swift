import SwiftUI

/// Prompts and draft input held in view state, including popovers that AppKit does not report as sheets.
@MainActor @Observable
final class UpdatePrompts {
    private var presented: Set<UUID> = []
    var isPresenting: Bool { !presented.isEmpty }

    func set(_ id: UUID, presenting: Bool) {
        if presenting { presented.insert(id) }
        else { presented.remove(id) }
    }
}

private struct UpdatePrompt: ViewModifier {
    @Environment(UpdatePrompts.self) private var prompts: UpdatePrompts?
    @State private var id = UUID()
    let active: Bool

    func body(content: Content) -> some View {
        content
            .onAppear { prompts?.set(id, presenting: active) }
            .onChange(of: active) { _, open in prompts?.set(id, presenting: open) }
            .onDisappear { prompts?.set(id, presenting: false) }
    }
}

extension View {
    func blocksIdleUpdate(_ active: Bool) -> some View {
        modifier(UpdatePrompt(active: active))
    }
}
