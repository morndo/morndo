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
            if let stop = model.identityStop {
                VStack(alignment: .leading, spacing: 12) {
                    if let pinned = stop.pinned {
                        fingerprint("This Mac keeps this key for the hub", pinned, id: "signin.identity.pinned")
                    }
                    if let presented = stop.presented {
                        fingerprint("The hub showed this one", presented, id: "signin.identity.presented")
                    } else if stop.pinned != nil {
                        // An error status to the identity check: the hub showed no key at all, so there is nothing to compare.
                        VStack(alignment: .leading, spacing: 4) {
                            Text("The hub showed no identity key").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                            Text("Its answer to the check was not a key. Nothing was sent to it.")
                                .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text)
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("The hub showed no identity key")
                        .accessibilityIdentifier("signin.identity.notshown")
                    }
                }
                .padding(.horizontal, 19).padding(.vertical, 17)
                .background(BoxGround())
            }
            HStack(spacing: 28) {
                RowText(title: model.hubName, line: "\(model.module.name) hub", lineSize: Tokens.FontSize.fsSm)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(model.hubName)
                    .accessibilityIdentifier("signin.hub")
                if model.keychainUnreadable || model.identityStop != nil {
                    Button("Try again") { Task { await model.tryAgain() } }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                        .accessibilityIdentifier("signin.tryagain")
                }
                // The phone is the way to vouch for another key (S8b): a signed-in device approves, and its vouched key
                // replaces the pin. It is offered on the stop and on the plain page.
                Button(model.phoneSigningIn ? "Signing in with your phone\u{2026}" : "Sign in with your phone") { Task { await model.signInWithPhone() } }
                    .buttonStyle(PillButtonStyle(kind: model.identityStop == nil ? .quiet : .ink))
                    .disabled(model.signingIn)
                    .accessibilityLabel("Sign in with your phone")
                    .accessibilityIdentifier("signin.phone")
                // A hub that did not show its key gets no sheet: only Try again and the phone.
                if model.identityStop == nil {
                    Button(model.signingIn && !model.phoneSigningIn ? "Signing in\u{2026}" : "Sign in") { Task { await model.signIn() } }
                        .buttonStyle(PillButtonStyle(kind: .ink))
                        .disabled(model.signingIn)
                        .accessibilityIdentifier("signin.button")
                }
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

    /// A key as the console shows it: the caption, then the sixty-four digits in groups of four.
    private func fingerprint(_ caption: String, _ shown: String, id: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(caption).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            Text(shown).font(Fonts.mono(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(shown)
        .accessibilityIdentifier(id)
    }
}
