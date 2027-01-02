import SwiftUI

struct LetterPage: View {
    let model: AppModel
    let decision: DecisionModel
    let review: LetterReview

    var body: some View {
        #if DEBUG
        if ProcessInfo.processInfo.environment["MORNDO_DEBUG_LETTERS"] != nil,
           ProcessInfo.processInfo.environment["MORNDO_DEBUG_LETTER_LARGE_TEXT"] != nil {
            content.environment(\.dynamicTypeSize, .accessibility5)
        } else {
            content
        }
        #else
        content
        #endif
    }

    /// The app's bundled reading faces use fixed point sizes on macOS.
    static func readingScale(_ size: DynamicTypeSize) -> CGFloat {
        switch size {
        case .xSmall: 0.85
        case .small: 0.9
        case .medium: 0.95
        case .large: 1
        case .xLarge: 1.15
        case .xxLarge: 1.3
        case .xxxLarge: 1.45
        case .accessibility1: 1.6
        case .accessibility2: 1.8
        case .accessibility3: 2
        case .accessibility4: 2.25
        case .accessibility5: 2.5
        @unknown default: 1
        }
    }

    private var content: some View {
        LetterDocument(model: model, decision: decision, review: review)
    }
}

private struct LetterDocument: View {
    let model: AppModel
    let decision: DecisionModel
    let review: LetterReview
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.letterBarTop) private var barTop
    @Environment(\.letterBarClearance) private var barClearance

    private var scale: CGFloat { LetterPage.readingScale(typeSize) }
    private var readingSize: CGFloat { Tokens.FontSize.fsLg * scale }
    private var addressSize: CGFloat { Tokens.FontSize.fsUi * scale }
    private var metaSize: CGFloat { Tokens.FontSize.fsXs * scale }

    private struct VisibleLines: Equatable {
        let range: ClosedRange<CGFloat>
        let size: CGSize
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp8) {
            letter
            .onGeometryChange(for: VisibleLines?.self) { [barTop] proxy in
                let frame = proxy.frame(in: .scrollView(axis: .vertical))
                guard let bounds = proxy.bounds(of: .scrollView(axis: .vertical)) else { return nil }
                let coveredFrom = barTop.map { $0 - proxy.frame(in: .global).minY + frame.minY } ?? bounds.height
                let viewport = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, min(bounds.height, coveredFrom)))
                let visible = viewport.intersection(frame)
                guard !visible.isNull, visible.height > 0, visible.width >= frame.width - 0.5 else { return nil }
                return VisibleLines(range: (visible.minY - frame.minY)...(visible.maxY - frame.minY), size: frame.size)
            } action: { visible in
                guard let visible, !model.chatOpen || model.chatDocked else { return }
                decision.showLetterRange(visible.range, height: visible.size.height, width: visible.size.width)
            }
            .id(decision.letterEpoch)
            if let view = decision.view, view.context?.isEmpty == false || view.sections?.isEmpty == false {
                remarks(view)
            }
        }
        .frame(maxWidth: DecisionLayout.column, alignment: .leading)
        .padding(.horizontal, DecisionLayout.side)
        .padding(.top, Tokens.Space.sp8)
        .padding(.bottom, Tokens.Space.sp7 + barClearance)
        .frame(maxWidth: .infinity)
        .task(id: decision.letterExpiry) { await decision.refreshLetterAtDeadline() }
    }

    private var letter: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp5) {
            Grid(alignment: .leading, horizontalSpacing: Tokens.Space.sp4, verticalSpacing: Tokens.Space.sp3) {
                address("To", line: review.words.recipient, id: "letter.recipient")
                address("From", line: review.words.sender, id: "letter.sender")
            }
            Rectangle().fill(Palette.lineSoft).frame(height: 1)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                literal(review.words.subject, font: Fonts.serif(readingSize * 1.65))
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("letter.subject")
                literal(review.words.reply.map { "In reply to " + $0 } ?? "New letter", font: Fonts.sans(metaSize))
                    .foregroundStyle(Palette.muted)
                    .accessibilityIdentifier("letter.reply")
            }
            literal(review.words.body, font: Fonts.serif(readingSize))
                .lineSpacing(Fonts.lineSpacing(size: readingSize, multiple: Tokens.LineHeight.lhRead, serif: true))
                .accessibilityIdentifier("letter.body")
        }
        .foregroundStyle(Palette.text)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Tokens.Space.sp6)
        .background {
            let shape = RoundedRectangle(cornerRadius: Tokens.Radius.rLg, style: .continuous)
            shape.fill(Palette.field).overlay(shape.strokeBorder(Palette.lineSoft, lineWidth: 1))
        }
        .accessibilityElement(children: .contain)
    }

    private func address(_ label: String, line: String, id: String) -> some View {
        let address = LetterReview.address(line)
        return GridRow(alignment: .firstTextBaseline) {
            Text(label).font(Fonts.sans(metaSize)).foregroundStyle(Palette.muted)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
                literal(address.name, font: Fonts.sans(addressSize))
                if let code = address.code {
                    literal(code, font: Fonts.mono(metaSize))
                        .foregroundStyle(Palette.muted)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: [label, address.name, address.code].compactMap { $0 }.joined(separator: " ")))
            .accessibilityIdentifier(id)
        }
    }

    private func remarks(_ view: Cockpit.DecisionView) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            Text("Manager’s remarks").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600))
                .foregroundStyle(Palette.muted)
                .accessibilityAddTraits(.isHeader)
            if view.context?.isEmpty == false { DecisionContext(view) }
            ForEach(Array((view.sections ?? []).enumerated()), id: \.offset) { _, section in
                Text(verbatim: section.title).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600))
                    .foregroundStyle(Palette.muted)
                    .accessibilityAddTraits(.isHeader)
                DecisionMarkdown(text: section.text)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Tokens.Space.sp4)
        .background(BoxGround())
        .accessibilityIdentifier("letter.remarks")
    }

    private func literal(_ text: String, font: Font) -> some View {
        Text(verbatim: text)
            .font(font)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// The letter uses the decision bar's padding and surface, with its own
/// explicit send action and no default keyboard action.
struct LetterActions: View {
    let model: AppModel
    let decision: DecisionModel
    let view: Cockpit.DecisionView

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
            if let title = LetterDeliveryWords.title(view.letterDelivery, state: view.state) {
                deliveryStatus(title)
            } else if decision.hasLetterSubmission {
                if decision.letterSubmissionExpired {
                    status("This approval expired before the server confirmed it. Ask the Manager to check before trying again.", id: "letter.delivery")
                } else {
                    status("Waiting for the server to confirm the approval.", id: "letter.delivery")
                }
            }
            if decision.waitingForFingerprint {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small).accessibilityHidden(true)
                    status("Waiting for your fingerprint…", id: "letter.waiting")
                }
            } else if let message = decision.letterMessage {
                status(message, id: "letter.message")
            }
            if let block = decision.letterBlock, block != decision.letterMessage {
                status(block, id: "letter.block")
            } else if view.state == .open, !decision.didReadLetter, !decision.hasLetterSubmission, !decision.waitingForFingerprint {
                status("Read the whole letter to sign it.", id: "letter.read")
            }
            FlowLayout(spacing: 8, wrapLabels: true, alignTrailing: true) {
                if decision.canReviewReplacement {
                    Button("Review new draft") { decision.reviewReplacement() }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                }
                if decision.letterSigningUnavailable && decision.letterCanAnswer {
                    Button("Open Letters settings") {
                        model.lettersSettingsOpen = true
                        model.navigate(to: .settings)
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                }
                if decision.canRetryLetter {
                    Button("Retry approval") { Task { await decision.retryLetter() } }
                        .buttonStyle(PillButtonStyle(kind: .ink))
                        .accessibilityIdentifier("letter.retry")
                }
                if decision.letterCanAnswer {
                    Button("Do not send") { Task { await decision.doNotSendLetter() } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, height: Tokens.Size.hCtlL))
                        .disabled(view.options?.contains(where: { $0.key == "B" }) != true)
                        .accessibilityIdentifier("letter.decline")
                    Button("Answer in my own words") { model.changeSomething(on: decision) }
                        .buttonStyle(PillButtonStyle(kind: .quiet, height: Tokens.Size.hCtlL))
                        .accessibilityIdentifier("decision.change")
                    Button("Sign and send") {
                        Task {
                            await decision.signLetter(with: model.ownerKey) { model.decision === decision && !model.needsSignIn }
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .ink, height: Tokens.Size.hCtlL))
                    .disabled(!decision.letterCanSign)
                    .accessibilityIdentifier("letter.sign")
                }
            }
        }
    }

    private func deliveryStatus(_ title: String) -> some View {
        let delivery = view.letterDelivery
        let date = delivery?.state == "sent" ? delivery?.accepted_at.map {
            Date(timeIntervalSince1970: TimeInterval($0)).formatted(
                Date.FormatStyle(date: .abbreviated, time: .shortened, timeZone: model.workspaceZone)
            )
        } : nil
        let annotation = date.map { " · " + $0 }
        let heading = delivery?.reason == "mailbox_receipt_pending" ? title + "." : title
        let headline = Text(verbatim: heading)
            .font(Fonts.sans(Tokens.FontSize.fsLg, weight: 600)).foregroundStyle(Palette.text)
        let time = Text(verbatim: annotation ?? "")
            .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
        return HStack(alignment: .top, spacing: Tokens.Space.sp2) {
            deliveryMark(delivery?.state)
                .frame(width: 16, height: Tokens.Space.sp5)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
                Text("\(headline)\(time)")
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("letter.delivery")
                if let detail = LetterDeliveryWords.detail(delivery?.reason) {
                    Text(verbatim: detail)
                        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("letter.delivery.reason")
                }
            }
        }
        .padding(.horizontal, Tokens.Space.sp2)
    }

    @ViewBuilder private func deliveryMark(_ state: String?) -> some View {
        switch state {
        case "sent": StateMark(mark: .check)
        case "not_sent": StateMark(mark: .dot(.warn))
        case "on_its_way": StateMark(mark: .ring)
        default: StateMark(mark: .hollow)
        }
    }

    private func status(_ words: String, id: String) -> some View {
        Text(verbatim: words)
            .style(Styles.meta)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier(id)
    }
}

extension EnvironmentValues {
    @Entry var letterBarTop: CGFloat? = nil
    @Entry var letterBarClearance: CGFloat = 0
}
