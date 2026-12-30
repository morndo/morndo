import SwiftUI

/// Where the hub is. Asked once, when no address was given at launch, and again from the menu.
struct AddressSetup: View {
    let model: AppModel

    var body: some View {
        VStack(spacing: 22) {
            IconView(name: "mark", size: 36).foregroundStyle(Palette.sun)
            Text("Connect to your hub").style(Styles.h1)
            Text("Morndo shows what your hub computes for you. Give it the hub's address to begin.")
                .style(Styles.prose).multilineTextAlignment(.center).frame(maxWidth: 420)
            AddressForm(model: model, confirm: "Connect")
                .frame(maxWidth: 420)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.bg)
        .landmark("setup.page", label: "Connect to your hub")
    }
}

struct AddressSheet: View {
    let model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Hub address").font(Fonts.serif(Tokens.FontSize.fsXl, italic: true)).foregroundStyle(Palette.text)
            AddressForm(model: model, confirm: "Save")
            HStack { Spacer(); Button("Cancel") { model.addressSheetOpen = false }.buttonStyle(PillButtonStyle(kind: .quiet)) }
        }
        .padding(24)
        .frame(width: 460)
        .background(Palette.raised)
        .accessibilityIdentifier("address.sheet")
    }
}

private struct AddressForm: View {
    let model: AppModel
    let confirm: String
    @State private var gtm = ""
    @State private var dev = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            field("Go-to-market hub", text: $gtm, placeholder: "https://hub.example.test", id: "address.gtm")
            field("Development hub (optional)", text: $dev, placeholder: "https://dev-hub.example.test", id: "address.dev")
            HStack {
                Spacer()
                Button(confirm) { Task { await model.setAddresses(gtm: gtm, dev: dev) } }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .disabled(URL(string: gtm.trimmingCharacters(in: .whitespaces))?.host == nil && URL(string: dev.trimmingCharacters(in: .whitespaces))?.host == nil)
                    .accessibilityIdentifier("address.save")
            }
        }
        .onAppear { gtm = model.savedAddress; dev = model.savedDevAddress }
        .blocksIdleUpdate(gtm != model.savedAddress || dev != model.savedDevAddress, reason: .unsentInput)
    }

    private func field(_ title: String, text: Binding<String>, placeholder: String, id: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            TextField(placeholder, text: text)
                .textFieldStyle(.plain)
                .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                .padding(.horizontal, 12).frame(height: 38)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.field))
                .accessibilityIdentifier(id)
            if let warning = HubAddressWarning.words(for: text.wrappedValue) {
                Text(warning).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.warn)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("\(id).warning")
            }
        }
    }
}
