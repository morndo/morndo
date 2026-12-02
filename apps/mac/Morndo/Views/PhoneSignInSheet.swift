import AppKit
import CoreImage.CIFilterBuiltins
import SwiftUI

/// The sheet of the sign-in with a phone (S8b): a QR of the hub's approve page and the six digits, while the core waits for a
/// signed-in device of the person to approve. Closing it ends the request on the hub.
/// The words of the sheet. The key in the QR's address binds the approval to this Mac, so the sheet never shows the address as
/// text, never copies it and asks for no typing of it: the camera is the only way it travels.
enum PhoneSignInWords {
    static func instructions(hub: String) -> String {
        "On a phone, or another device, where you are signed in to Morndo, scan this code with its camera. Check that it shows the same six digits, then approve it with your passkey."
    }

    static let noDevice = "No such device? Close this and use Sign in, the passkey sign-in on this Mac."
}

struct PhoneSignInSheet: View {
    let model: AppModel
    let shown: PhoneSheet

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Sign in with your phone").font(Fonts.serif(Tokens.FontSize.fsXl, italic: true)).foregroundStyle(Palette.text)
            if let problem = shown.problem {
                Text(problem.words(hub: model.hubName))
                    .style(Styles.prose)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("signin.link.problem")
            } else {
                Text(PhoneSignInWords.instructions(hub: model.hubName))
                    .style(Styles.prose)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("signin.link.words")
                HStack(alignment: .center, spacing: 24) {
                    QRImage(text: shown.qrURL)
                        .frame(width: 176, height: 176)
                        // The address the QR draws is the element's value (AXValue): a text field's is its text, which is how a
                        // reader without a camera (a test) gets it. It is not visible, and the picture itself is not read out.
                        .accessibilityRepresentation {
                            TextField("QR code for signing in with your phone", text: .constant(shown.qrURL))
                        }
                        .accessibilityIdentifier("signin.link.qr")
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Code").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                        Text(shown.code).font(Fonts.mono(Tokens.FontSize.fsXl)).foregroundStyle(Palette.text)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(shown.code)
                            .accessibilityIdentifier("signin.link.code")
                        Text("Waiting for the other device\u{2026}").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    }
                }
                Text(PhoneSignInWords.noDevice)
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("signin.link.nodevice")
            }
            HStack {
                Spacer()
                Button(shown.problem == nil ? "Cancel" : "Close") { Task { await model.closeLinkSheet() } }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("signin.link.close")
            }
        }
        .padding(24)
        .frame(width: 500)
        .background(Palette.raised)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("signin.link.sheet")
    }
}

/// A QR code, drawn crisp at any size: white modules on the page's own light, as scanners read best.
private struct QRImage: View {
    let text: String

    var body: some View {
        if let image = Self.render(text) {
            Image(nsImage: image).interpolation(.none).resizable().scaledToFit()
                .padding(8).background(Color.white).clipShape(RoundedRectangle(cornerRadius: 8))
        } else {
            Color.clear
        }
    }

    private static func render(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let rep = NSCIImageRep(ciImage: scaled)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }
}
