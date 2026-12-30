import SwiftUI

/// Lays its text out at the narrowest width that keeps the number of lines it takes at the width offered, so its
/// lines come out about equally long (CSS's `text-wrap: balance`, which SwiftUI does not have). It still takes the
/// whole width offered; the text stands at its leading edge.
struct BalancedLines: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let text = subviews.first else { return .zero }
        guard let width = proposal.width, width.isFinite else { return text.sizeThatFits(proposal) }
        return CGSize(width: width, height: text.sizeThatFits(ProposedViewSize(width: width, height: nil)).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let text = subviews.first else { return }
        let width = Self.balancedWidth(bounds.width) { text.sizeThatFits(ProposedViewSize(width: $0, height: nil)).height }
        text.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: width, height: bounds.height))
    }

    /// The narrowest width, to a quarter point, at which the text is no taller than at `width`.
    static func balancedWidth(_ width: CGFloat, height: (CGFloat) -> CGFloat) -> CGFloat {
        guard width > 0 else { return width }
        let tall = height(width)
        var low: CGFloat = 0, high = width
        while high - low > 0.25 {
            let mid = (low + high) / 2
            if height(mid) <= tall + 0.5 { high = mid } else { low = mid }
        }
        return high
    }
}
