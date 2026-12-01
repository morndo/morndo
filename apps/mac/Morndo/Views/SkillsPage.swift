import SwiftUI

/// Skills and setup (look round 09, the mock-up's `#v-skills`, `.doc.wide`): the skills in two columns of cards, and beside
/// them the connections and the guardrails' switches. Everything is the hub's `/skills` view.
struct SkillsPage: View {
    let model: AppModel

    private var skills: SkillsModel { model.skills }

    var body: some View {
        PageColumn(width: nil, spacing: 28, id: "skills.page", label: "Skills and setup") {
            PageHead(title: "Skills and setup", intro: skills.view?.intro ?? skills.failure, titleID: "skills.title")
            if let view = skills.view {
                MainAside(spacing: 28, main: 480, aside: 340) {
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        PageSectionHead(title: "Skills", note: SkillWords.skillsNote(view))
                        AutoFillGrid(minimum: 220, hSpacing: 10, vSpacing: 10, fit: true, stretch: true) {
                            ForEach(view.skills, id: \.id) { skill in SkillCard(skill: skill) { model.openPalette(query: skill.name + " ") } }
                            MakeYourOwn { model.openPalette(query: "") }
                        }
                    }
                    .landmark("skills.skills", label: "Skills")
                    VStack(alignment: .leading, spacing: 24) {
                        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                            PageSectionHead(title: "Connections", note: SkillWords.connectionsNote(view))
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(view.connections, id: \.id) { connection in
                                    ConnectionRow(connection: connection) { Task { await skills.connect(connection) } }
                                }
                            }
                            .padding(.vertical, 5)
                            .background(BoxGround())
                        }
                        .landmark("skills.connections", label: "Connections")
                        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 7) {
                                    IconView(name: "shield", size: 13)
                                    Text("Guardrails").style(Styles.label)
                                        .cssLine(size: Tokens.FontSize.fsXl, multiple: Tokens.LineHeight.lhTight, serif: true)
                                }
                                .foregroundStyle(Palette.text)
                                .accessibilityElement(children: .combine)
                                .accessibilityAddTraits(.isHeader)
                                Text(SkillWords.guardrailsLine).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                                    .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .padding(.horizontal, 2)
                            if !view.guardrails.isEmpty {
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(Array(view.guardrails.enumerated()), id: \.offset) { _, guardrail in
                                        HStack(spacing: 11) {
                                            RowText(title: guardrail.name, line: guardrail.detail)
                                                .frame(maxWidth: .infinity, alignment: .leading)
                                            OnOffSwitch(on: guardrail.on, label: "\(guardrail.name) guardrail", id: "skills.guardrail.\(guardrail.id ?? guardrail.name)") {
                                                Task { await skills.setGuardrail(guardrail, on: !guardrail.on) }
                                            }
                                        }
                                        .padding(.horizontal, 15)
                                        .frame(minHeight: 52)
                                    }
                                }
                                .padding(.vertical, 5)
                                .background(BoxGround())
                            }
                            if let note = SkillWords.rulesNote(view) {
                                // `.rulesnote`: the note and the way to Settings on one row when both fit, else the button
                                // under the note (`flex-wrap`).
                                let words = Text(note).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                                    .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                                let button = Button("Settings \u{203A} Who decides") { model.navigate(to: .settings) }
                                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                                    .accessibilityIdentifier("skills.rules")
                                ViewThatFits(in: .horizontal) {
                                    HStack(spacing: 16) {
                                        words.fixedSize()
                                        Spacer(minLength: 0)
                                        button
                                    }
                                    VStack(alignment: .leading, spacing: 10) {
                                        words.fixedSize(horizontal: false, vertical: true)
                                        button
                                    }
                                }
                                .padding(.horizontal, 19).padding(.vertical, 17)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(BoxGround())
                            }
                            PageFailure(words: skills.actionFailure, id: "skills.failure") { skills.dismissFailure() }
                        }
                        .landmark("skills.guardrails", label: "Guardrails")
                    }
                }
            }
        }
    }
}

/// The main column and the aside beside it (`.cols`): the aside 340 points and a thousandth of what is left, the main
/// the rest; on a page too narrow for both, the aside goes under the main.
struct MainAside: Layout {
    var spacing: CGFloat
    var main: CGFloat
    var aside: CGFloat

    private func widths(_ total: CGFloat) -> (main: CGFloat, aside: CGFloat)? {
        guard total >= main + spacing + aside else { return nil }
        let free = total - main - spacing - aside
        return (main + free * 0.999, aside + free * 0.001)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count == 2 else { return .zero }
        let total = proposal.finiteWidth ?? 1040
        if let (a, b) = widths(total) {
            let height = max(subviews[0].sizeThatFits(ProposedViewSize(width: a, height: nil)).height,
                             subviews[1].sizeThatFits(ProposedViewSize(width: b, height: nil)).height)
            return CGSize(width: total, height: height)
        }
        let height = subviews[0].sizeThatFits(ProposedViewSize(width: total, height: nil)).height + spacing
            + subviews[1].sizeThatFits(ProposedViewSize(width: total, height: nil)).height
        return CGSize(width: total, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 2 else { return }
        if let (a, b) = widths(bounds.width) {
            subviews[0].place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: a, height: nil))
            subviews[1].place(at: CGPoint(x: bounds.minX + a + spacing, y: bounds.minY), anchor: .topLeading, proposal: ProposedViewSize(width: b, height: nil))
        } else {
            let first = subviews[0].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)).height
            subviews[0].place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: nil))
            subviews[1].place(at: CGPoint(x: bounds.minX, y: bounds.minY + first + spacing), anchor: .topLeading,
                              proposal: ProposedViewSize(width: bounds.width, height: nil))
        }
    }
}

/// A skill (`.box.skill`): its command in mono with Run when pointed at, what it does, and where it works (or what it
/// still needs).
private struct SkillCard: View {
    let skill: Cockpit.Skill
    let run: () -> Void
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(skill.name).font(Fonts.mono(Tokens.FontSize.fsUi).weight(.semibold)).foregroundStyle(Palette.text)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if skill.enabled {
                    Button("Run", action: run)
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .opacity(hovering ? 1 : 0)
                        .accessibilityIdentifier("skills.\(skill.id).run")
                }
            }
            .frame(minHeight: 24)
            Text(skill.summary).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxHeight: .infinity, alignment: .topLeading)
            Group {
                if let needs = SkillWords.needs(skill) {
                    HStack(spacing: 6) {
                        IconView(name: "plug", size: 13).foregroundStyle(Palette.warn)
                        Text(needs).foregroundStyle(Palette.text2)
                    }
                } else {
                    Text(skill.topics).foregroundStyle(Palette.muted)
                }
            }
            .font(Fonts.sans(Tokens.FontSize.fs2xs))
            .cssLine(size: Tokens.FontSize.fs2xs, multiple: Tokens.LineHeight.lhUi)
        }
        .padding(.horizontal, 17).padding(.vertical, 15)
        .frame(maxWidth: .infinity, minHeight: 112, maxHeight: .infinity, alignment: .topLeading)
        .background(BoxGround())
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).strokeBorder(hovering ? Palette.edge : .clear, lineWidth: 1))
        .onHover { hovering = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(skill.name), \(skill.summary)")
        .accessibilityIdentifier("skills.\(skill.id)")
    }
}

/// "Make your own" (`.skill.own`): a dashed box with the plus, the words centred in its height.
private struct MakeYourOwn: View {
    let make: () -> Void

    var body: some View {
        Button(action: make) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    IconView(name: "plus", size: 16)
                    Text("Make your own").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600))
                }
                .foregroundStyle(Palette.text)
                Text("Say what you want in plain words. Morndo writes the skill and asks before the first run.")
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
            }
            .padding(.horizontal, 17).padding(.vertical, 15)
            .frame(maxWidth: .infinity, minHeight: 112, maxHeight: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).strokeBorder(Palette.edge2, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
            .contentShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("skills.make")
    }
}

/// A connection (`.list li`): its letter in a tile, its name and what it is for, and Connected or the button that connects
/// it.
private struct ConnectionRow: View {
    let connection: Cockpit.Connection
    let connect: () -> Void

    var body: some View {
        HStack(spacing: 11) {
            Text(SkillWords.letter(connection.name)).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 700)).foregroundStyle(Palette.text)
                .frame(width: 28, height: 28)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.fill))
                .accessibilityHidden(true)
            RowText(title: connection.name, line: SkillWords.purpose(connection))
                .frame(maxWidth: .infinity, alignment: .leading)
            switch SkillWords.state(connection) {
            case .done(let word):
                HStack(spacing: 5) {
                    IconView(name: "check", size: 13).foregroundStyle(Palette.ok)
                    Text(word)
                }
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
                .fixedSize()
            case .button(let words):
                Button(words, action: connect)
                    .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                    .accessibilityIdentifier("skills.connection.\(connection.id).connect")
            }
        }
        .padding(.horizontal, 15)
        .frame(minHeight: 52)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("skills.connection.\(connection.id)")
    }
}
