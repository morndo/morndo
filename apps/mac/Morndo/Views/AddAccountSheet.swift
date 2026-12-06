// Add account: a kind, a node, and a name for a new Claude or Codex login. Cursor has its main login only.
// Starting hands the target to the existing CLI sign-in sheet.

import SwiftUI

struct AddAccountSheet: View {
    let accounts: [Cockpit.AccountItem]
    let onStart: (Cockpit.SignInTarget) -> Void
    let onCancel: () -> Void

    @State private var kind: AddKind?
    @State private var node = ""
    @State private var name = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Add account").font(Fonts.serif(Tokens.FontSize.fsXl, italic: true)).foregroundStyle(Palette.text)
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
            VStack(alignment: .leading, spacing: 8) {
                Text("Node").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                if nodes.isEmpty {
                    Text("No node is connected.").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                } else {
                    HStack(spacing: 8) {
                        ForEach(nodes, id: \.self) { item in
                            Button(item) { node = item }
                                .buttonStyle(PillButtonStyle(kind: node == item ? .ink : .quiet, small: true))
                                .accessibilityIdentifier("accounts.add.node.\(item)")
                        }
                    }
                }
            }
            if kind?.namesALogin == true {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Name").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    TextField("Name", text: $name)
                        .textFieldStyle(.plain)
                        .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                        .padding(.horizontal, 12).frame(height: 38)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                        .accessibilityIdentifier("accounts.add.name")
                }
            }
            HStack {
                Spacer()
                Button("Cancel") { onCancel() }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .keyboardShortcut(.cancelAction)
                Button("Start") { start() }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .disabled(!ready)
                    .accessibilityIdentifier("accounts.add.start")
            }
        }
        .padding(24)
        .frame(width: 460)
        .background(Palette.raised)
        .landmark("accounts.add.sheet")
    }

    private var nodes: [String] {
        var seen: [String] = []
        for account in accounts where !seen.contains(account.node) { seen.append(account.node) }
        return seen.sorted()
    }

    private var ready: Bool {
        guard let kind, !node.isEmpty else { return false }
        if !kind.namesALogin { return true }
        return loginName(name) != nil
    }

    private func start() {
        guard let kind, ready else { return }
        let account = kind.namesALogin ? (loginName(name) ?? "") : "main"
        guard !account.isEmpty else { return }
        onStart(Cockpit.SignInTarget(account: account, node: node, runtime: kind.rawValue))
    }
}

private enum AddKind: String, CaseIterable, Identifiable {
    case claude, codex, cursor

    var id: String { rawValue }

    var title: String {
        switch self {
        case .claude: "Claude plan"
        case .codex: "ChatGPT Codex"
        case .cursor: "Cursor"
        }
    }

    /// Cursor keeps one login, the main one. A Claude or Codex login takes a name.
    var namesALogin: Bool { self != .cursor }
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
        if !digit && !letter && c != "-" && c != "_" { return nil }
    }
    return name
}
