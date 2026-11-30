import SwiftUI

/// The signed-out state (sign-in part B): the hub's address and Sign in, with a line when something happened. The
/// mock-up has no sign-in screen, so this is drawn in the app's own language: the page's serif title and prose, and the
/// hub as a row in a box with its button at the right, as the brief's and Settings' rows are. Only Sign in opens the sheet.
struct SignInPage: View {
    let model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            IconView(name: "mark", size: 32).foregroundStyle(Palette.sun)
            PageHead(
                title: "Sign in to your hub",
                intro: "Morndo shows what your hub computes for you. Sign in on this Mac with your passkey; the sheet asks for it on the hub's own page.",
                titleID: "signin.title"
            )
            if let words = model.signInWords {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Dot(color: Palette.warn)
                    Text(words).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(words)
                .accessibilityIdentifier("signin.line")
            }
            HStack(spacing: 28) {
                RowText(title: model.hubName, line: "\(model.module.name) hub", lineSize: Tokens.FontSize.fsSm)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(model.hubName)
                    .accessibilityIdentifier("signin.hub")
                if model.keychainUnreadable {
                    Button("Try again") { Task { await model.tryReadAgain() } }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                        .accessibilityIdentifier("signin.tryagain")
                }
                Button(model.signingIn ? "Signing in\u{2026}" : "Sign in") { Task { await model.signIn() } }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .disabled(model.signingIn)
                    .accessibilityIdentifier("signin.button")
            }
            .padding(.horizontal, 19).padding(.vertical, 17)
            .background(BoxGround())
            HStack(spacing: 8) {
                Button("Hub address") { model.addressSheetOpen = true }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .accessibilityIdentifier("signin.address")
                ForEach(model.availableModules.filter { $0 != model.module }, id: \.self) { other in
                    Button("Open \(other.name)") { Task { await model.switchModule(to: other) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .accessibilityIdentifier("signin.module.\(other.rawValue)")
                }
            }
        }
        .frame(maxWidth: 560, alignment: .leading)
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.bg)
        .landmark("signin.page", label: "Sign in")
    }
}
