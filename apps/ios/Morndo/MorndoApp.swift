import SwiftUI

@main
struct MorndoApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var session = PhoneSession()

    var body: some Scene {
        WindowGroup {
            Group {
                if let workspace = session.workspace {
                    PhoneBrief(workspace: workspace, session: session)
                } else {
                    signIn
                }
            }
            .preferredColorScheme(.dark)
            .task { await session.start() }
            .onChange(of: phase, initial: true) { _, value in
                Task { await session.sceneChanged(value) }
            }
        }
    }

    private var signIn: some View {
        @Bindable var session = session
        return ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Sign in to Morndo").font(.largeTitle).accessibilityAddTraits(.isHeader)
                TextField("Hub address", text: $session.addressText)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
                    .frame(minHeight: 44)
                    .disabled(session.busy)
                if let problem = session.signInMessage { Text(problem) }
                Button(session.isCheckingIdentity ? "Try again" : "Sign in") {
                    Task { await session.openAddress() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .disabled(session.busy)
                if session.busy { ProgressView() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(24)
        }
    }
}
