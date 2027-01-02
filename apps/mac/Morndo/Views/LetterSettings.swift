import SwiftUI

struct LetterSettings: View {
    let owner: OwnerKey
    @State private var key: Result<String, SignerError>?
    @State private var working = false
    @State private var resetItem: Data?
    private var confirming: Bool { resetItem != nil }
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Letters")
            Text("With this key your Mac signs each letter you send. It never leaves this Mac and needs your fingerprint every time.")
                .style(Styles.prose)
                .fixedSize(horizontal: false, vertical: true)
            if case .success(let publicKey) = key {
                copyRow("Public key", value: publicKey, id: "public", size: Tokens.FontSize.fsSm, limit: 1)
                if !confirming { LetterPartners(owner: owner, publicKey: publicKey).id(publicKey) }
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
                        Button("Start over…", action: prepareReset)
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
            if ProcessInfo.processInfo.environment["MORNDO_DEBUG_LETTERS"] == "reset", canReset { prepareReset() }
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
                Button("Cancel", role: .cancel) { resetItem = nil }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                Button("Forget owner key", role: .destructive) {
                    guard let reference = resetItem else { return }
                    resetItem = nil
                    do {
                        try owner.forget(reference)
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

    private func prepareReset() {
        do { resetItem = try owner.resetReference() }
        catch { message = (error as? SignerError)?.localizedDescription ?? SignerError.unavailable.localizedDescription }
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

private struct LetterPartners: View {
    let owner: OwnerKey
    let publicKey: String
    @State private var partners: [LetterPartner] = []
    @State private var editing = false
    @State private var original: LetterPartner?
    @State private var ownLine = ""
    @State private var partnerLine = ""
    @State private var partnerKey = ""
    @State private var proposed: LetterPartner?
    @State private var removing: LetterPartner?
    @State private var busy = false
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Partners")
            ForEach(partners, id: \.address) { partner in
                let code = partner.code(ownerPublicKey: publicKey)
                SettingRow(title: partner.address, line: code, lineSize: Tokens.FontSize.fsTitle) {
                    FlowLayout(spacing: 8, wrapLabels: true) {
                        copyCode(code)
                        Button("Change…") { edit(partner) }.buttonStyle(PillButtonStyle(kind: .quiet))
                        Button("Remove…") { removing = partner }.buttonStyle(PillButtonStyle(kind: .quiet))
                    }
                }
            }
            if editing {
                editor
            } else {
                Button("Add partner…") { edit(nil) }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .accessibilityIdentifier("settings.letters.partners.add")
            }
            if let removing {
                Text("Remove \(removing.address)? You’ll need to compare keys again before sending another letter.")
                    .style(Styles.prose).fixedSize(horizontal: false, vertical: true)
                FlowLayout(spacing: 8, wrapLabels: true) {
                    Button("Cancel") { self.removing = nil }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                    Button("Remove partner", role: .destructive) {
                        Task { await change { try await owner.removePartner(removing); self.removing = nil } }
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                }
            }
            if busy { Text("Waiting for your fingerprint…").style(Styles.meta) }
            if let message { Text(verbatim: message).style(Styles.prose).fixedSize(horizontal: false, vertical: true) }
        }
        .disabled(busy)
        .blocksIdleUpdate(busy)
        .task {
            reload()
            #if DEBUG
            switch ProcessInfo.processInfo.environment["MORNDO_DEBUG_LETTERS"] {
            case "partner":
                edit(nil)
                ownLine = "reed@cove#" + String(repeating: "0", count: 26)
                partnerLine = "larch@fern#" + String(repeating: "4", count: 26)
                partnerKey = (try? OwnerKey(device: SoftwareLetterDevice()).enroll()) ?? ""
                try? await Task.sleep(for: .milliseconds(150))
                propose()
            case "partner-change":
                edit(partners.first)
            case "partner-removal":
                removing = partners.first
            default:
                break
            }
            #endif
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            field("Your full line", text: $ownLine, id: "ownLine")
            field("Partner’s full line", text: $partnerLine, id: "partnerLine")
            field("Partner’s public key", text: $partnerKey, id: "partnerKey")
            if let proposed {
                let code = proposed.code(ownerPublicKey: publicKey)
                Text(verbatim: code).font(Fonts.mono(Tokens.FontSize.fsXl)).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("settings.letters.partners.code")
                Text("Compare this code by phone. Only then tap ‘It matches’.").style(Styles.prose)
                    .fixedSize(horizontal: false, vertical: true)
                FlowLayout(spacing: 8, wrapLabels: true) {
                    copyCode(code)
                    Button("Cancel") { editing = false; self.proposed = nil }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                    Button("It matches") {
                        Task {
                            await change {
                                try await owner.confirmPartner(proposed, comparedCode: code, replacing: original)
                                editing = false
                                self.proposed = nil
                            }
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .accessibilityIdentifier("settings.letters.partners.confirm")
                }
            } else {
                FlowLayout(spacing: 8, wrapLabels: true) {
                    Button("Cancel") { editing = false }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                    Button("Show pair code") { propose() }
                        .buttonStyle(PillButtonStyle(kind: .ink))
                        .accessibilityIdentifier("settings.letters.partners.compare")
                }
            }
        }
        .padding(Tokens.Space.sp4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
        .onChange(of: ownLine) { proposed = nil }
        .onChange(of: partnerLine) { proposed = nil }
        .onChange(of: partnerKey) { proposed = nil }
    }

    private func field(_ label: String, text: Binding<String>, id: String) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
            Text(label).style(Styles.meta)
            TextField(label, text: text)
                .textFieldStyle(.plain)
                .font(Fonts.mono(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                .padding(.horizontal, Tokens.Space.sp3).frame(height: Tokens.Size.hCtlL)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd, style: .continuous).fill(Palette.field))
                .accessibilityLabel(label)
                .accessibilityIdentifier("settings.letters.partners." + id)
        }
    }

    private func copyCode(_ code: String) -> some View {
        Button("Copy") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(code, forType: .string)
        }
        .buttonStyle(PillButtonStyle(kind: .quiet))
        .accessibilityLabel("Copy pair code")
    }

    private func edit(_ partner: LetterPartner?) {
        original = partner
        ownLine = partner?.ownLine ?? partners.first?.ownLine ?? ""
        partnerLine = partner?.line ?? ""
        partnerKey = partner?.publicKey ?? ""
        proposed = nil
        message = nil
        editing = true
    }

    private func propose() {
        message = nil
        do {
            proposed = try LetterPartner(ownLine: ownLine.trimmingCharacters(in: .whitespacesAndNewlines),
                                         line: partnerLine.trimmingCharacters(in: .whitespacesAndNewlines),
                                         publicKey: partnerKey.trimmingCharacters(in: .whitespacesAndNewlines))
        } catch { message = error.localizedDescription }
    }

    private func reload() {
        do { partners = try owner.partners() }
        catch { message = "Morndo couldn’t read the confirmed partners." }
    }

    private func change(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        message = nil
        defer { busy = false }
        do { try await work(); reload() }
        catch SignerError.cancelled { message = "Cancelled. No partners changed." }
        catch { message = (error as? SignerError)?.localizedDescription ?? "Morndo couldn’t save the partner." }
    }
}
