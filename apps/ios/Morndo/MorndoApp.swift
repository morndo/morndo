import SwiftUI

@main
struct MorndoApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var session = PhoneSession()

    var body: some Scene {
        WindowGroup {
            ZStack {
                if let workspace = session.workspace {
                    PhoneHome(workspace: workspace, session: session)
                        .accessibilityHidden(session.showGreeting)
                        .allowsHitTesting(!session.showGreeting)
                }
                if session.restoring && session.workspace == nil {
                    PhoneColor.background.ignoresSafeArea()
                } else if session.workspace == nil || session.showGreeting {
                    PhoneSignIn(session: session)
                        .transition(.opacity)
                }
            }
            .preferredColorScheme(.dark)
            .task { await session.start() }
            .onChange(of: phase, initial: true) { _, value in
                Task { await session.sceneChanged(value) }
            }
        }
    }
}
