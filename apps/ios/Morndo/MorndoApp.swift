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
                switch session.front {
                case .cover:
                    PhoneColor.background.ignoresSafeArea()
                case .signIn:
                    PhoneSignIn(session: session)
                        .transition(.opacity)
                case .home:
                    EmptyView()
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
