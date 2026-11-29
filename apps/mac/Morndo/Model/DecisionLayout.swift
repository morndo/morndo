import AppKit
import Foundation

/// The decision page's column and the decide bar's room (docs/design/cockpit/src/shell.html: `.doc`, `.decidebar` and
/// its container rules, `.chat`). The document is 832 points wide with 36 at each side, so its column is 760; the bar is
/// that column's width at its foot. While the chat floats open the bar ends 12 points left of the chat, as the mock-up's
/// `margin-right: max(0, min(430, 846 - 50cqw))` does, and it is never under the chat: where the page is too narrow for
/// the bar beside the chat, the chat stands above the bar instead.
enum DecisionLayout {
    /// The page's column (`.doc`: 832 with 36 at each side).
    static let column: CGFloat = 760
    static let side: CGFloat = 36
    /// The floating chat (`.chat`): at most 440 wide, 14 from the page's right and bottom edges.
    static let chatWidth: CGFloat = 440
    static let chatInset: CGFloat = 14
    /// Between the bar's end and the chat.
    static let gap: CGFloat = 12
    /// The narrowest the bar gets beside the chat: Approve on a row of its own, Decline and Change something under it.
    static let narrowestBar: CGFloat = 300

    /// How the bar lays out its sentence and buttons at a width (`@container bar`).
    enum BarLayout: Equatable, Sendable {
        /// The sentence, then Decline, Change something and Approve on one row.
        case oneRow
        /// At 620 or less: the sentence on its own line, the buttons on the row below, Approve on the right.
        case twoRows
        /// At 420 or less: the sentence, Approve on a row of its own, Decline and Change something sharing the last.
        case threeRows

        static func at(width: CGFloat) -> BarLayout {
            if width <= 420 { return .threeRows }
            if width <= 620 { return .twoRows }
            return .oneRow
        }
    }

    struct BarPlacement: Equatable, Sendable {
        /// The column's width on this page: the bar's width when nothing stands beside it.
        var column: CGFloat
        /// How far the bar ends short of the column's right edge.
        var trailing: CGFloat
        var layout: BarLayout
        /// The chat floats above the bar rather than beside it (a page too narrow for both side by side).
        var chatAbove: Bool

        var width: CGFloat { column - trailing }
    }

    /// The page's column at this page width: 760, or what is left inside the 36-point sides.
    static func columnWidth(page: CGFloat) -> CGFloat {
        max(0, min(column, page - 2 * side))
    }

    /// Where the bar stands on a page `page` points wide, with the chat floating open or not (kept as a sidebar, the
    /// chat is beside the page and takes nothing from it).
    static func bar(page: CGFloat, chatFloating: Bool) -> BarPlacement {
        // Not measured yet: the full column, on one row.
        guard page > 0 else { return BarPlacement(column: column, trailing: 0, layout: .oneRow, chatAbove: false) }
        let width = columnWidth(page: page)
        guard chatFloating, width > 0 else { return BarPlacement(column: width, trailing: 0, layout: .at(width: width), chatAbove: false) }
        let right = (page + width) / 2
        let chatLeft = page - chatInset - min(chatWidth, max(0, page - 2 * chatInset))
        let trailing = max(0, right - (chatLeft - gap))
        guard width - trailing >= narrowestBar else {
            return BarPlacement(column: width, trailing: 0, layout: .at(width: width), chatAbove: true)
        }
        return BarPlacement(column: width, trailing: trailing, layout: .at(width: width - trailing), chatAbove: false)
    }

    // MARK: The numbers row

    /// `.grid` of `.stat` boxes, `repeat(auto-fit, minmax(150px, 1fr))` with 10 between them.
    static let statMinimum: CGFloat = 150
    static let statSpacing: CGFloat = 10
    /// A box's sides (`padding: 15px 16px`) and its 1-point border at each side.
    static let statInset: CGFloat = 2 * 16 + 2

    /// The narrowest a box may be so every label and value stays on one line: 150, or the widest of them with the
    /// box's sides.
    static func statMinimumWidth(labels: [String], values: [String]) -> CGFloat {
        let label = Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsXs, weight: 400, optical: false)
        let value = Fonts.nsFont(Fonts.serifRegular, size: Tokens.FontSize.fs2xl, weight: 500, optical: true)
        let widths = labels.map { width($0, label, tracking: 0) } + values.map { width($0, value, tracking: -0.4) }
        return max(statMinimum, ((widths.max() ?? 0) + statInset).rounded(.up))
    }

    /// How many equal columns of at least `minimum` fit in `width`, never more than there are boxes.
    static func statColumns(width: CGFloat, minimum: CGFloat, count: Int) -> Int {
        guard count > 0 else { return 1 }
        let fit = Int(((width + statSpacing) / (minimum + statSpacing)).rounded(.down))
        return max(1, min(count, fit))
    }

    private static func width(_ text: String, _ font: NSFont, tracking: CGFloat) -> CGFloat {
        let attributed = NSAttributedString(string: text, attributes: [.font: font, .kern: tracking])
        return attributed.size().width
    }
}
