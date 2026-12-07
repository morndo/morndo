import SwiftUI

/// Accounts (accounts-usage, D1 and D6): the logins grouped by kind. A signed-out Claude or Cursor row opens the
/// CLI sign-in sheet for that login on that node. Add account starts a new login in that same sheet.
/// Everything else is the hub's `/accounts` view.
struct AccountsPage: View {
    let model: AppModel
    @State private var adding = false
    @State private var pending: Cockpit.SignInTarget?

    private var accounts: AccountsModel { model.accounts }

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "accounts.page", label: "Accounts") {
            HStack(alignment: .top, spacing: 16) {
                PageHead(title: "Accounts", intro: accounts.view.map(AccountWords.intro) ?? accounts.failure, titleID: "accounts.title")
                Spacer(minLength: 12)
                Button("Add account") { adding = true }
                    .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                    .accessibilityIdentifier("accounts.add")
                    .padding(.top, 4)
            }
            if let view = accounts.view {
                let groups = AccountWords.groups(view.accounts)
                if groups.isEmpty {
                    Prose(text: "No accounts on the nodes yet.")
                }
                ForEach(groups) { group in
                    AccountGroup(group: group, accounts: view.accounts) { target in
                        model.beginCliSignIn(target: target)
                    }
                }
            }
        }
        .sheet(isPresented: $adding, onDismiss: beginPending) {
            AddAccountSheet(accounts: accounts.view?.accounts ?? [], onStart: { target in
                pending = target
                adding = false
            }, onCancel: { adding = false }, makeApiKeys: {
                guard ApiKeyMac.allows(), let pins = model.deviceDomain else { return nil }
                return ApiKeySheetModel.live(hub: model.hub, pins: pins, termsBy: model.workspace?.me.id.rawValue ?? "owner") {
                    Task { await model.accounts.load() }
                    adding = false
                }
            })
        }
    }

    /// The add sheet and the CLI sheet cannot show at once. The sign-in starts once the add sheet has gone.
    private func beginPending() {
        guard let target = pending else { return }
        pending = nil
        model.beginCliSignIn(target: target)
    }
}

/// One kind (Claude plans, ChatGPT Codex plans, Cursor, Mistral, API keys, or a kind this reader does not know).
private struct AccountGroup: View {
    let group: AccountWords.Group
    let accounts: [Cockpit.AccountItem]
    let signIn: (Cockpit.SignInTarget) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: group.title)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(group.accounts.enumerated()), id: \.offset) { index, account in
                    if index > 0 { Rectangle().fill(Palette.line).frame(height: 1) }
                    AccountRow(account: account, accounts: accounts, signIn: signIn)
                }
            }
            .padding(.vertical, 5)
            .background(BoxGround())
        }
        .landmark("accounts.group.\(group.id)", label: group.title)
    }
}

/// One login: its name and node, email, plan, state, lanes, and the other login of the same subscription.
private struct AccountRow: View {
    let account: Cockpit.AccountItem
    let accounts: [Cockpit.AccountItem]
    let signIn: (Cockpit.SignInTarget) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(account.name)
                    .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600))
                    .foregroundStyle(Palette.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(AccountWords.state(account.state))
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .foregroundStyle(stateColor)
            }
            Text(AccountWords.detail(account))
                .font(Fonts.sans(Tokens.FontSize.fsSm))
                .foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
            Text(AccountWords.lanes(account.lanes))
                .font(Fonts.sans(Tokens.FontSize.fsXs))
                .foregroundStyle(Palette.text2)
            if let same = AccountWords.sameAs(account, in: accounts) {
                Text(same)
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .foregroundStyle(Palette.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("accounts.sameAs")
            }
            if let target = AccountWords.signInTarget(account) {
                Button("Sign in") { signIn(target) }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .accessibilityIdentifier("accounts.signIn")
            }
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .landmark("accounts.row.\(account.id)")
    }

    private var stateColor: Color {
        switch account.state {
        case .limit: Palette.bad
        case .signedOut: Palette.warn
        case .retired: Palette.muted
        default: Palette.text2
        }
    }
}
