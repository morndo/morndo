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

    private var readingSize: CGFloat { Tokens.FontSize.fsLg * LetterPage.readingScale(typeSize) }
    private var labelSize: CGFloat { Tokens.FontSize.fsUi * LetterPage.readingScale(typeSize) }

    private struct VisibleLines: Equatable {
        let range: ClosedRange<CGFloat>
        let size: CGSize
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp6) {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                literal("To " + LetterReview.grouped(review.words.recipient), font: Fonts.sans(labelSize))
                    .accessibilityIdentifier("letter.recipient")
                literal("From " + LetterReview.grouped(review.words.sender), font: Fonts.sans(labelSize))
                    .accessibilityIdentifier("letter.sender")
                literal(review.words.subject, font: Fonts.serif(readingSize * 1.65))
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("letter.subject")
                literal(review.words.reply.map { "In reply to " + $0 } ?? "New letter", font: Fonts.sans(labelSize))
                    .foregroundStyle(Palette.muted)
                    .accessibilityIdentifier("letter.reply")
                literal(review.words.body, font: Fonts.serif(readingSize))
                    .lineSpacing(Fonts.lineSpacing(size: readingSize, multiple: Tokens.LineHeight.lhRead, serif: true))
                    .accessibilityIdentifier("letter.body")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(Palette.text)
            .accessibilityElement(children: .contain)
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
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    Text("Manager’s remarks").style(Styles.itemTitle)
                        .accessibilityAddTraits(.isHeader)
                    if view.context?.isEmpty == false { DecisionContext(view) }
                    ForEach(Array((view.sections ?? []).enumerated()), id: \.offset) { _, section in
                        Text(verbatim: section.title).style(Styles.itemTitle)
                            .accessibilityAddTraits(.isHeader)
                        DecisionMarkdown(text: section.text)
                    }
                }
                .foregroundStyle(Palette.text2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Tokens.Space.sp4)
                .background(BoxGround())
                .accessibilityIdentifier("letter.remarks")
            }
        }
        .frame(maxWidth: DecisionLayout.column, alignment: .leading)
        .padding(.horizontal, DecisionLayout.side)
        .padding(.top, Tokens.Space.sp8)
        .padding(.bottom, Tokens.Space.sp7)
        .frame(maxWidth: .infinity)
        .task(id: decision.letterExpiry) { await decision.refreshLetterAtDeadline() }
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
                let timestamp = view.letterDelivery?.state == "sent" ? view.letterDelivery?.accepted_at : nil
                let time = timestamp.map {
                    Date(timeIntervalSince1970: TimeInterval($0)).formatted(
                        Date.FormatStyle(date: .abbreviated, time: .shortened, timeZone: model.workspaceZone)
                    )
                }
                status(time.map { title + " · " + $0 } ?? title, id: "letter.delivery")
                if let detail = LetterDeliveryWords.detail(view.letterDelivery?.reason) {
                    status(detail, id: "letter.delivery.reason")
                }
            } else if decision.hasLetterSubmission {
                if decision.letterSubmissionExpired {
                    status("This approval expired without a delivery receipt. Ask the Manager to check before trying again.", id: "letter.delivery")
                } else {
                    status("Waiting for the hub to confirm the approval.", id: "letter.delivery")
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

    private func status(_ words: String, id: String) -> some View {
        Text(verbatim: words)
            .style(Styles.meta)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier(id)
    }
}

extension EnvironmentValues {
    @Entry var letterBarTop: CGFloat? = nil
}
