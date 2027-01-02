import SwiftUI

struct LetterSettings: View {
    let owner: OwnerKey
    @State private var key: Result<String, SignerError>?
    @State private var working = false
    @State private var confirming = false
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Letters")
            Text("With this key your Mac signs each letter you send. It never leaves this Mac and needs your fingerprint every time.")
                .style(Styles.prose)
                .fixedSize(horizontal: false, vertical: true)
            if case .success(let publicKey) = key {
                copyRow("Public key", value: publicKey, id: "public", size: Tokens.FontSize.fsSm, limit: 1)
                let code = OwnerKey.comparisonCode(for: publicKey)
                copyRow("Code to compare by phone", value: code, id: "code", size: Tokens.FontSize.fsTitle)
                Text("Share the public key with your partner and read the code aloud when you compare keys.")
                    .style(Styles.prose)
                    .fixedSize(horizontal: false, vertical: true)
            } else if case .failure(let why) = key {
                Text(why.localizedDescription).style(Styles.prose)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("settings.letters.status")
            }

            if confirming {
                resetConfirmation
            } else {
                FlowLayout(spacing: 8, wrapLabels: true) {
                    if case .failure(.noKey) = key {
                        Button("Set up owner key") { Task { await setUp() } }
                            .buttonStyle(PillButtonStyle(kind: .ink))
                            .accessibilityIdentifier("settings.letters.setup")
                    }
                    if canReset {
                        Button("Start over…") { confirming = true }
                            .buttonStyle(PillButtonStyle(kind: .quiet))
                            .accessibilityIdentifier("settings.letters.reset")
                    }
                }
                .disabled(working)
            }
            if working { Text("Waiting for your fingerprint…").style(Styles.meta) }
            if let message { Text(verbatim: message).style(Styles.meta).fixedSize(horizontal: false, vertical: true) }
        }
        .landmark("settings.letters", label: "Letters")
        .task {
            key = owner.status()
            #if DEBUG
            if ProcessInfo.processInfo.environment["MORNDO_DEBUG_LETTERS"] == "reset", canReset { confirming = true }
            #endif
        }
        .blocksIdleUpdate(confirming || working)
    }

    private var resetConfirmation: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            Text("Forget this owner key?").style(Styles.itemTitle)
                .accessibilityAddTraits(.isHeader)
            Text("This Mac will forget the old owner key. After you set up a new one, your partner must take the new public key and compare it with you before you send letters again.")
                .style(Styles.prose)
                .fixedSize(horizontal: false, vertical: true)
            FlowLayout(spacing: 8, wrapLabels: true) {
                Button("Cancel", role: .cancel) { confirming = false }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                Button("Forget owner key", role: .destructive) {
                    confirming = false
                    do {
                        try owner.forget()
                        key = owner.status()
                        message = "The old key was forgotten. Set up a new one when you’re ready."
                    } catch {
                        message = (error as? SignerError)?.localizedDescription ?? SignerError.unavailable.localizedDescription
                    }
                }
                .buttonStyle(PillButtonStyle(kind: .quiet))
            }
        }
        .padding(Tokens.Space.sp4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
        .landmark("settings.letters.confirm")
    }

    private var canReset: Bool {
        switch key {
        case .success, .failure(.keyLost): true
        default: false
        }
    }

    private func setUp() async {
        guard !working else { return }
        working = true
        message = nil
        defer { working = false }
        do {
            key = .success(try await owner.setUp())
        } catch SignerError.cancelled {
            message = "Setup cancelled. No owner key was created."
        } catch {
            key = owner.status()
            message = (error as? SignerError)?.localizedDescription ?? SignerError.unavailable.localizedDescription
        }
    }

    private func copyRow(_ title: String, value: String, id: String, size: CGFloat, limit: Int? = nil) -> some View {
        SettingRow(title: title, line: value, lineSize: size, lineLimit: limit) {
            Button("Copy") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value, forType: .string)
            }
            .buttonStyle(PillButtonStyle(kind: .quiet))
            .accessibilityLabel("Copy " + title.lowercased())
            .accessibilityIdentifier("settings.letters.\(id).copy")
        }
    }
}
