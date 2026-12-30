// Add account: a kind, a node, and a name for a new Claude or Codex login. Cursor has its main login only.
// An API key is the other kind: the provider, the node, the pool, both fingerprints, and the owner's confirmations.
// Starting a login hands the target to the existing CLI sign-in sheet.

import AppKit
import SwiftUI

struct AddAccountSheet: View {
    let accounts: [Cockpit.AccountItem]
    let onStart: (Cockpit.SignInTarget) -> Void
    let onCancel: () -> Void
    let makeApiKeys: () -> ApiKeySheetModel?

    @State private var kind: AddKind?
    @State private var node = ""
    @State private var name = ""
    @State private var apiKeys: ApiKeySheetModel?
    /// Set once the enclave signer has been asked for, so a slow create is not reported as a failure.
    @State private var apiKeyReady = false
    /// The window this sheet is attached to. The body scrolls inside it, so the sheet never grows past that window.
    @State private var windowHeight: CGFloat = 640

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Add account").font(Fonts.serif(Tokens.FontSize.fsXl, italic: true)).foregroundStyle(Palette.text)
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    kindRow
                    formBody
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: max(280, windowHeight - 220))
            if kind == .apiKey, let apiKeys, !node.isEmpty, apiKeys.showsSeal {
                HStack {
                    Spacer()
                    Button("Add key") { Task { await apiKeys.send() } }
                        .buttonStyle(PillButtonStyle(kind: .ink))
                        .disabled(!apiKeys.canPressSend)
                        .accessibilityIdentifier("accounts.add.send")
                }
            }
            HStack {
                Spacer()
                Button("Cancel") { onCancel() }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .keyboardShortcut(.cancelAction)
                if kind != .apiKey {
                    Button("Start") { start() }
                        .buttonStyle(PillButtonStyle(kind: .ink))
                        .disabled(!ready)
                        .accessibilityIdentifier("accounts.add.start")
                }
            }
        }
        .padding(24)
        .frame(width: kind == .apiKey ? 520 : 460)
        .frame(maxHeight: max(480, windowHeight - 24))
        .background(Palette.raised)
        .background(HostWindowHeight(height: $windowHeight))
        .landmark("accounts.add.sheet")
        .blocksIdleUpdate(!name.isEmpty || apiKeys?.hasUnsentInput == true, reason: .unsentInput)
        .task(id: kind) { await prepareApiKey() }
    }

    private var kindRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Kind").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            HStack(spacing: 8) {
                ForEach(AddKind.allCases) { item in
                    Button(item.title) { kind = item }
                        .buttonStyle(PillButtonStyle(kind: kind == item ? .ink : .quiet, small: true))
                        .accessibilityIdentifier("accounts.add.kind.\(item.rawValue)")
                }
            }
        }
    }

    @ViewBuilder private var formBody: some View {
        if kind == .apiKey, !ApiKeyMac.allows() {
            Text(ApiKeyMac.unavailable)
                .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                .fixedSize(horizontal: false, vertical: true)
        } else if kind == .apiKey, apiKeys == nil {
            Text(apiKeyReady ? ApiKeyMac.enclave : "Reading the rules\u{2026}")
                .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            if kind == .apiKey, let apiKeys { providerRow(apiKeys) }
            nodeRow
            if kind == .apiKey, let apiKeys {
                ApiKeyAddForm(model: apiKeys, nodeName: node, chooseNode: node.isEmpty)
            } else if kind?.namesALogin == true {
                nameField
            }
        }
    }

    private var nodes: [String] {
        var seen: [String] = []
        for account in accounts where !seen.contains(account.node) { seen.append(account.node) }
        return seen.sorted()
    }

    private var nodeRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Node").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            if nodes.isEmpty {
                Text("No node is connected.").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
            } else {
                FlowLayout(spacing: 8) {
                    ForEach(nodes, id: \.self) { item in
                        Button(item) { choose(item) }
                            .buttonStyle(PillButtonStyle(kind: node == item ? .ink : .quiet, small: true))
                            .fixedSize(horizontal: true, vertical: false)
                            .accessibilityIdentifier("accounts.add.node.\(item)")
                    }
                }
            }
        }
    }

    private var nameField: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Name").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            TextField("Name", text: $name)
                .textFieldStyle(.plain)
                .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                .padding(.horizontal, 12).frame(height: 38)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                .accessibilityIdentifier("accounts.add.name")
            Text(AccountWords.nameHint(node: node))
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("accounts.add.nameHint")
        }
    }

    private func providerRow(_ model: ApiKeySheetModel) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Provider").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            if let failure = model.rulesFailure {
                Text(failure).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            } else if model.rules == nil {
                Text("Reading the rules\u{2026}").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
            } else {
                FlowLayout(spacing: 8) {
                    ForEach(model.rules?.providers ?? [], id: \.id) { provider in
                        Button(provider.label) { model.select(provider) }
                            .buttonStyle(PillButtonStyle(kind: model.providerId == provider.id ? .ink : .quiet, small: true))
                            .fixedSize(horizontal: true, vertical: false)
                            .disabled(ApiKeySealing.revision(provider.termsRevision) == nil)
                            .accessibilityIdentifier("accounts.add.provider.\(provider.id)")
                    }
                }
            }
        }
    }

    private var ready: Bool {
        guard let kind, kind != .apiKey, !node.isEmpty else { return false }
        if !kind.namesALogin { return true }
        return loginName(name) != nil
    }

    private func start() {
        guard let kind, kind != .apiKey, ready else { return }
        let account = kind.namesALogin ? (loginName(name) ?? "") : "main"
        guard !account.isEmpty else { return }
        onStart(Cockpit.SignInTarget(account: account, node: node, runtime: kind.rawValue))
    }

    private func choose(_ item: String) {
        node = item
        guard kind == .apiKey, let apiKeys else { return }
        Task { await apiKeys.loadTransport(node: item) }
    }

    private func prepareApiKey() async {
        guard kind == .apiKey, ApiKeyMac.allows() else { return }
        if apiKeys == nil { apiKeys = makeApiKeys() }
        apiKeyReady = true
        await apiKeys?.prepare(node: node)
    }
}

/// The API key fields under the node. The paste is a secure field and is cleared once it is sent.
private struct ApiKeyAddForm: View {
    @Bindable var model: ApiKeySheetModel
    /// The node the owner chose. The trust step names it.
    var nodeName: String
    /// True until a node is chosen, so the pool and the comparison stay put until then.
    var chooseNode: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if model.providerUsesPool {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Pool").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    TextField("Pool", text: $model.poolText)
                        .textFieldStyle(.plain)
                        .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                        .padding(.horizontal, 12).frame(height: 38)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                        .accessibilityIdentifier("accounts.add.pool")
                }
            }
            if !chooseNode, model.offeredFingerprint != nil {
                comparison
                if !model.macTrusted {
                    Button("Ask again") { Task { await model.askAgain() } }
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .accessibilityIdentifier("accounts.add.askAgain")
                }
                if model.awaitingOwner {
                    Text("Run this on that machine.")
                        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    Text(model.fingerprintCommand)
                        .font(Fonts.mono(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("accounts.add.fingerprintCommand")
                        .accessibilityLabel(model.fingerprintCommand)
                    Button("They match") { model.confirmNodeKey() }
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .accessibilityIdentifier("accounts.add.match")
                }
            }
            if !chooseNode, model.showsSeal {
                if !model.termsText.isEmpty {
                    Text(model.termsText)
                        .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("accounts.add.terms")
                        .accessibilityLabel(model.termsText)
                }
                Toggle("I acknowledge these terms.", isOn: $model.termsAcknowledged)
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text)
                    .accessibilityIdentifier("accounts.add.termsAck")
                Toggle("This key is from my own account.", isOn: $model.ownAccount)
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text)
                    .accessibilityIdentifier("accounts.add.ownAccount")
                    .accessibilityLabel("This key is from my own account.")
                VStack(alignment: .leading, spacing: 8) {
                    Text("Spending cap").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    TextField("Cap", text: $model.capText)
                        .textFieldStyle(.plain)
                        .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                        .padding(.horizontal, 12).frame(height: 38)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                        .accessibilityIdentifier("accounts.add.cap")
                }
                if !model.holdsKeyField {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("API key").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                        SecureField("API key", text: $model.keyField)
                            .textFieldStyle(.plain)
                            .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                            .padding(.horizontal, 12).frame(height: 38)
                            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                            .accessibilityIdentifier("accounts.add.key")
                    }
                }
                if model.needsConfirmation {
                    Text(model.notice)
                        .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Confirm this key") { model.confirmNodeKey() }
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                }
                if let failure = model.failure, !failure.isEmpty {
                    Text(failure)
                        .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("accounts.add.failure")
                        .accessibilityLabel(failure)
                }
            } else if !chooseNode, let failure = model.failure, !failure.isEmpty {
                Text(failure)
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("accounts.add.failure")
                    .accessibilityLabel(failure)
            }
        }
    }

    private var comparison: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 16) {
                fingerprint("This node", model.offeredFingerprint ?? "", id: "accounts.add.nodeFingerprint")
                fingerprint("This Mac", model.macFingerprint, id: "accounts.add.macFingerprint")
            }
            if !model.macTrusted {
                Text("Run this on \(nodeName) to trust this Mac, then ask again.")
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("accounts.add.trustHint")
                Text(model.trustCommand)
                    .font(Fonts.mono(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("accounts.add.trustCommand")
                    .accessibilityLabel(model.trustCommand)
            }
        }
    }

    private func fingerprint(_ title: String, _ value: String, id: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            Text(value)
                .font(Fonts.mono(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .accessibilityIdentifier(id)
                .accessibilityLabel(value)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private enum AddKind: String, CaseIterable, Identifiable {
    case claude, codex, cursor, apiKey

    var id: String { rawValue }

    var title: String {
        switch self {
        case .claude: "Claude plan"
        case .codex: "ChatGPT Codex"
        case .cursor: "Cursor"
        case .apiKey: "API key"
        }
    }

    /// Cursor keeps one login, the main one. A Claude or Codex login takes a name. An API key is not a login.
    var namesALogin: Bool { self == .claude || self == .codex }
}

/// The height of the window the sheet is attached to, so the sheet can stay inside it.
private struct HostWindowHeight: NSViewRepresentable {
    @Binding var height: CGFloat

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        DispatchQueue.main.async {
            let host = view.window?.sheetParent ?? NSApp.mainWindow ?? view.window
            let content = host?.contentLayoutRect.height ?? 0
            guard content > 1, abs(content - height) > 1 else { return }
            height = content
        }
    }
}

/// The pool's account name: "main", or a short name of letters, digits, dashes and underscores.
private func loginName(_ raw: String) -> String? {
    let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1...31).contains(name.count) else { return nil }
    var first = true
    for scalar in name.unicodeScalars {
        let c = Character(scalar)
        let digit = ("0"..."9").contains(c)
        let letter = ("a"..."z").contains(c)
        if first {
            if !digit && !letter { return nil }
            first = false
            continue
        }
        // A node starts no lane under a name with an underscore (SESSION_ACCOUNT), so such a login could never be used.
        if !digit && !letter && c != "-" { return nil }
    }
    return name
}
