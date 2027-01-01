import SwiftUI
import UIKit

struct SignInForm {
    enum Line: Hashable {
        case heading, detail, message(String), button, address
    }

    let address: String
    var message: String?
    var editing = false

    var host: String? { URL(string: address).flatMap(HubOrigin.init)?.name }
    var showsField: Bool { editing || host == nil }
    var canSubmit: Bool { !address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var lines: [Line] {
        var result: [Line] = [.heading, .detail]
        if let message { result.append(.message(message)) }
        return result + [.button, .address]
    }

    /// The white laid over the page behind the address field; its hint has to stay readable on it.
    static let fieldTint = 0.1

    static func button(busy: Bool, checking: Bool) -> String {
        if busy { return "Waiting for your passkey…" }
        return checking ? "Try again" : "Sign in with your passkey"
    }
}

struct PhoneSignIn: View {
    @Bindable var session: PhoneSession
    @Environment(\.accessibilityReduceMotion) private var reduced
    @FocusState private var focused: Bool
    @State private var arrived = false

    private var form: SignInForm {
        SignInForm(address: session.addressText, message: session.signInMessage, editing: session.editingAddress)
    }

    static func greeting(hour: Int) -> String {
        if hour < 12 { return "Good morning." }
        if hour < 18 { return "Good afternoon." }
        return "Good evening."
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                mark.padding(.bottom, 18)
                ForEach(form.lines, id: \.self) { line in
                    switch line {
                    case .heading:
                        Text("By morning,\nit’s done.")
                            .phoneSerif(44, relativeTo: .largeTitle)
                            .tracking(-0.6)
                            .accessibilityAddTraits(.isHeader)
                    case .detail:
                        Text("Sign in to see what your agents did overnight and what needs you.")
                            .phoneSans(16).lineSpacing(4).foregroundStyle(PhoneColor.secondary)
                            .padding(.top, 12)
                    case .message(let text):
                        HStack(alignment: .firstTextBaseline, spacing: 9) {
                            Circle().frame(width: 8, height: 8).accessibilityHidden(true)
                            Text(text).phoneSans(16)
                        }
                        .foregroundStyle(PhoneColor.warn)
                        .padding(.top, 14)
                        .accessibilityElement(children: .combine)
                    case .button:
                        submit.padding(.top, 26)
                    case .address:
                        address
                    }
                }
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 26)
            .padding(.top, 44)
            .padding(.bottom, 24)
            .background(LinearGradient(colors: [.clear, PhoneColor.background.opacity(0.58), PhoneColor.background],
                                       startPoint: .top, endPoint: .bottom))
            .opacity(session.showGreeting || !arrived ? 0 : 1)
            .offset(y: reduced || arrived ? 0 : 16)
            .animation(.easeOut(duration: 0.4), value: session.showGreeting)
        }
        .defaultScrollAnchor(.bottom, for: .alignment)
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .allowsHitTesting(!session.showGreeting)
        .accessibilityHidden(session.showGreeting)
        .overlay(alignment: .bottomLeading) {
            if session.showGreeting {
                Text(Self.greeting(hour: Calendar.current.component(.hour, from: Date())))
                    .phoneSerif(44, relativeTo: .largeTitle).tracking(-0.6)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 26).padding(.bottom, 120)
                    .transition(.opacity)
                    .accessibilityAddTraits(.isHeader)
            }
        }
        .animation(.easeOut(duration: 0.4), value: session.showGreeting)
        .background {
            DawnPainting(waiting: session.busy, greeting: session.showGreeting)
                .ignoresSafeArea().accessibilityHidden(true)
        }
        .onAppear {
            if form.host == nil { session.editingAddress = true }
            withAnimation(reduced ? .easeIn(duration: 0.3) : .timingCurve(0.2, 0.7, 0.2, 1, duration: 0.9)) {
                arrived = true
            }
        }
    }

    private var mark: some View {
        Path { path in
            path.addRect(CGRect(x: 0, y: 0, width: 30, height: 30))
            path.addEllipse(in: CGRect(x: 5, y: 6.25, width: 20, height: 20))
            path.addRect(CGRect(x: 5, y: 16.875, width: 20, height: 3.75))
        }
        .fill(PhoneColor.sun, style: FillStyle(eoFill: true))
        .frame(width: 30, height: 30)
        .accessibilityHidden(true)
    }

    private var submit: some View {
        Button {
            focused = false
            Task { await session.openAddress() }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "key").accessibilityHidden(true)
                Text(SignInForm.button(busy: session.busy, checking: session.isCheckingIdentity))
                    .phoneSans(17, weight: 600).phoneWrap()
            }
            .foregroundStyle(Color.black)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 54)
            .background(.white, in: RoundedRectangle(cornerRadius: 27, style: .continuous))
        }
        .buttonStyle(DawnButtonStyle())
        // While the passkey is asked for, the button stays white and says so; it dims only with no address to use.
        .opacity(session.busy || form.canSubmit ? 1 : 0.55)
        .disabled(session.busy || !form.canSubmit)
    }

    @ViewBuilder private var address: some View {
        if form.showsField {
            TextField(text: $session.addressText, prompt: Text("Hub address").foregroundStyle(PhoneColor.secondary)) {
                Text("Hub address")
            }
                .textContentType(.URL)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .phoneSans(16)
                .padding(.horizontal, 16).padding(.vertical, 10)
                .frame(minHeight: 44)
                .background(.white.opacity(SignInForm.fieldTint), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .focused($focused)
                // A known address means the person asked to change it: the keyboard comes with the field.
                .onAppear { if form.host != nil { focused = true } }
                .submitLabel(.done)
                .onSubmit {
                    focused = false
                    if form.host != nil { session.editingAddress = false }
                }
                .padding(.top, 14)
                .disabled(session.busy)
        } else if let host = form.host {
            let name = Text(verbatim: host).foregroundStyle(PhoneColor.text)
            let change = Button("Change") { session.changeAddress() }
                .frame(minHeight: 44)
                .disabled(session.busy)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 4) {
                    Text("Your hub: \(name) ·").lineLimit(1)
                    change
                }
                VStack(spacing: 0) {
                    Text("Your hub: \(name)").multilineTextAlignment(.center)
                    change
                }
            }
            .phoneSans(13, relativeTo: .footnote)
            .foregroundStyle(PhoneColor.secondary)
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
        }
    }
}

/// The label as it is drawn: the system styles would dim it while the passkey is asked for.
private struct DawnButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.8 : 1)
    }
}

private struct DawnPainting: View {
    let waiting: Bool
    let greeting: Bool
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var painting: UIImage?
    @State private var drift = false

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            let height = proxy.size.height * 0.76
            ZStack {
                PhoneColor.artWait
                if let painting {
                    Image(uiImage: painting)
                        .resizable().scaledToFill()
                        .frame(width: width, height: height)
                        .scaleEffect(reduced ? 1 : (drift ? 1.1 : 1.02), anchor: UnitPoint(x: 0.49, y: 0.66))
                        .brightness(greeting ? 0.1 : 0)
                }
                RadialGradient(stops: [
                    .init(color: Color(red: 1, green: 0.47, blue: 0.16).opacity(0.34), location: 0),
                    .init(color: Color(red: 1, green: 0.37, blue: 0.12).opacity(0.12), location: 0.38),
                    .init(color: .clear, location: 1)
                ], center: .center, startRadius: 0, endRadius: 170)
                .frame(width: 340, height: 340)
                .phaseAnimator(reduced ? [true] : [false, true]) { light, high in
                    light.opacity(high ? 1 : 0.55)
                        .scaleEffect(reduced ? 1 : (high ? 1.06 : 0.94))
                } animation: { _ in
                    .easeInOut(duration: waiting ? 0.95 : 3.5)
                }
                .scaleEffect(reduced ? 1 : (greeting ? 2.6 : waiting ? 1.25 : 1))
                .blendMode(.screen)
                .position(x: width * 0.475, y: height * 0.664)
                LinearGradient(stops: [
                    .init(color: PhoneColor.background.opacity(0.42), location: 0),
                    .init(color: .clear, location: 0.19),
                    .init(color: .clear, location: 0.59),
                    .init(color: PhoneColor.background.opacity(0.72), location: 0.81),
                    .init(color: PhoneColor.background, location: 0.99)
                ], startPoint: .top, endPoint: .bottom)
            }
            .frame(width: width, height: height)
            .clipped()
            .animation(reduced ? nil : .timingCurve(0.2, 0.7, 0.2, 1, duration: 1.1), value: waiting)
            .animation(reduced ? .easeIn(duration: 0.7) : .timingCurve(0.2, 0.7, 0.2, 1, duration: 1.1), value: greeting)
        }
        .background(PhoneColor.background)
        .onAppear {
            if let url = Bundle.main.url(forResource: "09-seaport-1536", withExtension: "webp") {
                painting = UIImage(contentsOfFile: url.path)
            }
            if !reduced {
                withAnimation(.easeInOut(duration: 48).repeatForever(autoreverses: true)) { drift = true }
            }
        }
    }
}
