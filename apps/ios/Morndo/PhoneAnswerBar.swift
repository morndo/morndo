import SwiftUI
import UIKit

struct PhoneAnswerBarViewport<Content: View>: View {
    let screenHeight: CGFloat
    @ViewBuilder let content: Content

    var body: some View {
        let inset: CGFloat = 5
        FitHeight(limit: max(0, screenHeight * 0.6 - inset)) {
            ViewThatFits(in: .vertical) {
                content.fixedSize(horizontal: false, vertical: true)
                ScrollView { content }.scrollBounceBehavior(.basedOnSize)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, inset)
    }

    private struct FitHeight: Layout {
        let limit: CGFloat

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            // Measure at the actual width with no height pressure. A short
            // panel then leaves the rest of the available space to the list.
            let ideal = subviews[0].sizeThatFits(.init(width: proposal.width, height: nil))
            return CGSize(width: ideal.width, height: min(ideal.height, limit))
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            subviews[0].place(at: bounds.origin, anchor: .topLeading, proposal: .init(bounds.size))
        }
    }
}

struct PhoneAnswerLayout: Layout {
    enum Arrangement { case row, stack }

    static let spacing: CGFloat = 6
    static let inset: CGFloat = 14

    static func arrangement(width: CGFloat, labels: [String], size: DynamicTypeSize) -> Arrangement {
        let category: UIContentSizeCategory
        switch size {
        case .xSmall: category = .extraSmall
        case .small: category = .small
        case .medium: category = .medium
        case .large: category = .large
        case .xLarge: category = .extraLarge
        case .xxLarge: category = .extraExtraLarge
        case .xxxLarge: category = .extraExtraExtraLarge
        case .accessibility1: category = .accessibilityMedium
        case .accessibility2: category = .accessibilityLarge
        case .accessibility3: category = .accessibilityExtraLarge
        case .accessibility4: category = .accessibilityExtraExtraLarge
        case .accessibility5: category = .accessibilityExtraExtraExtraLarge
        @unknown default: category = .large
        }
        let traits = UITraitCollection(preferredContentSizeCategory: category)
        let points = UIFontMetrics(forTextStyle: .subheadline).scaledValue(for: 15, compatibleWith: traits)
        let font = Fonts.nsFont(Fonts.sansRegular, size: points, weight: 600, optical: false)
        let ideal = labels.map { label in
            max(44, ceil((label as NSString).size(withAttributes: [.font: font]).width) + 2 * inset)
        }
        return arrangement(width: width, ideal: ideal)
    }

    private static func arrangement(width: CGFloat, ideal: [CGFloat]) -> Arrangement {
        let gaps = CGFloat(max(0, ideal.count - 1)) * spacing
        return ideal.reduce(gaps, +) <= width ? .row : .stack
    }

    private func offers(width: CGFloat, subviews: Subviews) -> (Arrangement, [ProposedViewSize]) {
        let ideal = subviews.map { ceil($0.sizeThatFits(.unspecified).width) }
        let arrangement = Self.arrangement(width: width, ideal: ideal)
        if arrangement == .stack {
            return (arrangement, ideal.map { _ in ProposedViewSize(width: width, height: nil) })
        }
        let spare = width - ideal.reduce(0, +) - CGFloat(max(0, ideal.count - 1)) * Self.spacing
        let emphasized = subviews.indices.last { subviews[$0].priority > 0 }
        return (arrangement, ideal.enumerated().map { index, value in
            ProposedViewSize(width: value + (emphasized == index ? spare : 0), height: nil)
        })
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? subviews.reduce(0) { $0 + $1.sizeThatFits(.unspecified).width + Self.spacing }
        let (arrangement, proposals) = offers(width: width, subviews: subviews)
        let heights = zip(subviews, proposals).map { $0.sizeThatFits($1).height }
        let height = arrangement == .row ? heights.max() ?? 0
            : heights.reduce(0, +) + CGFloat(max(0, heights.count - 1)) * Self.spacing
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (arrangement, proposals) = offers(width: bounds.width, subviews: subviews)
        var point = bounds.origin
        for (subview, offer) in zip(subviews, proposals) {
            if arrangement == .row {
                subview.place(at: CGPoint(x: point.x, y: bounds.midY), anchor: .leading, proposal: offer)
                point.x += (offer.width ?? 0) + Self.spacing
            } else {
                subview.place(at: point, anchor: .topLeading, proposal: offer)
                point.y += subview.sizeThatFits(offer).height + Self.spacing
            }
        }
    }
}

struct PhoneAnswerBar: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let model: DecisionModel
    let view: Cockpit.DecisionView
    let refreshBrief: @MainActor () async -> Void

    private struct Answer: Identifiable {
        let id: String
        let label: String
        let emphasized: Bool
        let send: @MainActor () async -> Void
    }

    private var answers: [Answer] {
        if model.actions.contains(.undo) {
            return [.init(id: "take-back", label: "Take back", emphasized: false, send: model.undo)]
        }
        let options = model.options.filter { !$0.recommended }.reversed() + model.options.filter(\.recommended)
        if !options.isEmpty {
            return options.filter { !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.map { option in
                .init(id: option.recommended ? "recommended-answer" : option.key,
                      label: option.label, emphasized: option.recommended, send: { await model.choose(option) })
            }
        }
        var result: [Answer] = []
        if model.actions.contains(.decline) {
            result.append(.init(id: "decline", label: "Decline", emphasized: false, send: model.decline))
        }
        if model.actions.contains(.approve), !model.approveLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            result.append(.init(id: "recommended-answer", label: model.approveLabel, emphasized: true, send: model.approve))
        }
        return result
    }

    var offeredLabels: [String] { answers.map(\.label) }

    var sentence: String {
        switch view.state {
        case .open:
            if !view.canDecide { return model.whoDecides }
            if model.actions.contains(.change), offeredLabels.isEmpty {
                return "This one needs an answer in your own words. Answer it on your Mac."
            }
            return view.ifNoAnswer ?? ""
        case .answered, .declined, .approved:
            return view.doneNote.isEmpty ? model.stateWord : view.doneNote
        default:
            return model.stateWord
        }
    }

    var body: some View {
        let answers = answers
        VStack(alignment: .leading, spacing: 9) {
            if let failure = model.actionFailure {
                Text(failure).phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
                    .padding(.horizontal, 10)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            if !sentence.isEmpty {
                Group {
                    if view.state == .open, sentence == view.ifNoAnswer {
                        PhoneDecisionMarkdown(source: sentence, size: 14, color: PhoneColor.muted)
                    } else {
                        Text(sentence).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
                    }
                }
                .padding(.horizontal, 10)
            }
            if !answers.isEmpty {
                PhoneAnswerLayout {
                    ForEach(answers) { answer in
                        Button {
                            Task {
                                await answer.send()
                                await refreshBrief()
                            }
                        } label: {
                            PhonePill(title: answer.label, emphasized: answer.emphasized, fullWidth: true,
                                      inset: PhoneAnswerLayout.inset)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier(answer.id)
                        .layoutPriority(answer.emphasized ? 1 : 0)
                    }
                }
                .disabled(model.acting)
            }
        }
        .padding(.top, 11)
        .padding([.horizontal, .bottom], 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            let shape = RoundedRectangle(cornerRadius: 29)
            if reduceTransparency {
                shape.fill(PhoneColor.field)
            } else {
                shape.fill(.ultraThinMaterial)
                shape.fill(PhoneColor.field.opacity(0.9))
            }
        }
        .overlay { RoundedRectangle(cornerRadius: 29).strokeBorder(PhoneColor.rim) }
        .shadow(color: .black.opacity(0.5), radius: 22, y: 14)
    }
}
