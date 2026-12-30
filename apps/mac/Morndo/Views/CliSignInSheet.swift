// The sheet that signs a server's agent CLI in where a lane was refused: the link, the user code, the code field, the
// flow's words, Cancel or Done. The flow is the model's; this only shows it.

import SwiftUI

struct CliSignInSheet: View {
    let model: AppModel
    let flow: CliSignInFlow
    @State private var code = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Sign in").font(Fonts.serif(Tokens.FontSize.fsXl, italic: true)).foregroundStyle(Palette.text)
            Text(CliSignInFlow.subtitle(for: flow.target))
                .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                .accessibilityIdentifier("clisignin.target")
            if !flow.finished {
                Button("Open the sign-in page") { flow.openTheLink() }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .disabled(flow.link == nil)
                    .accessibilityIdentifier("clisignin.open")
                if let userCode = flow.userCode {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Code to enter on the page").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                        Text(userCode).font(Fonts.mono(Tokens.FontSize.fsXl)).foregroundStyle(Palette.text)
                            .textSelection(.enabled)
                            .accessibilityIdentifier("clisignin.usercode")
                    }
                }
                if flow.needsCode {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Paste the code the page gives you").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                        TextField("Code", text: $code)
                            .textFieldStyle(.plain)
                            .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                            .padding(.horizontal, 12).frame(height: 38)
                            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                            .onSubmit(send)
                            .accessibilityIdentifier("clisignin.code")
                        HStack {
                            Spacer()
                            Button("Send code", action: send)
                                .buttonStyle(PillButtonStyle(kind: .ink))
                                .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || flow.busy)
                                .accessibilityIdentifier("clisignin.send")
                        }
                    }
                }
            }
            if let words = flow.words {
                Text(words).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("clisignin.words")
            }
            HStack {
                Spacer()
                Button(flow.finished ? "Done" : "Cancel") { Task { await close() } }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("clisignin.close")
            }
        }
        .padding(24)
        .frame(width: 460)
        .background(Palette.raised)
        // A container the tests can find whose lines keep their own identifiers (`clisignin.target` and the rest).
        .landmark("clisignin.sheet")
        .blocksIdleUpdate(!code.isEmpty, reason: .unsentInput)
        .task {
            await flow.start()
            await flow.follow()
        }
    }

    private func send() {
        let pasted = code
        code = ""
        Task { await flow.submit(code: pasted) }
    }

    private func close() async {
        await flow.cancel()
        model.endCliSignIn()
    }
}
