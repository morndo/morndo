import SwiftUI

private func projectColor(_ state: String) -> Color {
    switch state {
    case "live", "ok": PhoneColor.ok
    case "dated", "day", "you": PhoneColor.sun
    case "stuck", "warn": PhoneColor.warn
    case "bad": PhoneColor.bad
    default: PhoneColor.secondary
    }
}

private struct PhoneStrip: View {
    let segments: [PhoneOverviewSheet.Segment]

    var body: some View {
        GeometryReader { area in
            HStack(spacing: 0) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                    Rectangle().fill(projectColor(segment.state))
                        .frame(width: area.size.width * min(1, max(0, segment.share)))
                }
                Spacer(minLength: 0)
            }
        }
        .frame(height: 6)
        .background(PhoneColor.fill)
        .clipShape(RoundedRectangle(cornerRadius: 3, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel(segments.map { "\($0.state) \($0.share.formatted(.percent))" }.joined(separator: ", "))
    }
}

struct PhoneProjectRow: View {
    let project: PhoneOverviewSheet.Project

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: project.name).phoneSans(18, weight: 600).foregroundStyle(PhoneColor.white)
                Text(verbatim: project.line).phoneSans(16).foregroundStyle(PhoneColor.secondary)
                if !project.strip.isEmpty { PhoneStrip(segments: project.strip) }
                let next = [project.next.word, project.next.day].compactMap { $0 }.filter { !$0.isEmpty }
                if !next.isEmpty {
                    Text(verbatim: next.joined(separator: " · ")).phoneSans(15)
                }
            }
            .phoneWrap().frame(maxWidth: .infinity, alignment: .leading)
            IconView(name: "right", size: 18).accessibilityHidden(true)
        }
        .frame(minHeight: 44).padding(.vertical, 12).contentShape(Rectangle())
    }
}

struct PhoneProjectPage: View {
    let project: PhoneOverviewSheet.Project
    let zone: TimeZone
    let back: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            Button(action: back) {
                HStack(spacing: 4) {
                    IconView(name: "left", size: 22).accessibilityHidden(true)
                    Text("Brief").phoneSans(16)
                }
                .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("project-back")
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 18)
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: project.name).phoneSerif(38).phoneWrap().foregroundStyle(PhoneColor.white)
                        .accessibilityAddTraits(.isHeader)
                    Text(verbatim: project.health.word).phoneSans(17, weight: 600).phoneWrap()
                        .foregroundStyle(projectColor(project.health.state))
                    Text(verbatim: project.line).phoneSerif(21, relativeTo: .body).phoneWrap()
                    Text("\(project.counts.live) live · \(project.counts.dated) dated · \(project.counts.undated) undated")
                        .phoneSans(16).phoneWrap()
                    if !project.strip.isEmpty { PhoneStrip(segments: project.strip) }
                    if !project.holds.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            phoneSection("What holds it up")
                            ForEach(Array(project.holds.enumerated()), id: \.offset) { _, hold in
                                overviewLine(hold.who, hold.what)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous))
                        .padding(.top, 12)
                    }
                    parts
                    if !project.done.isEmpty {
                        phoneSection("Just done").padding(.top, 14)
                        ForEach(Array(project.done.enumerated()), id: \.offset) { _, row in
                            overviewLine(row.what, row.line)
                            stamp(row.at)
                            phoneRule
                        }
                    }
                    if !project.numbers.isEmpty {
                        phoneSection("Numbers").padding(.top, 14)
                        ForEach(Array(project.numbers.enumerated()), id: \.offset) { _, number in
                            overviewLine([number.label, number.value].joined(separator: " · "), number.sub)
                        }
                    }
                    stamp(project.at)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(22)
            }
        }
        .background(PhoneColor.background.ignoresSafeArea())
        .accessibilityAction(.escape, back)
    }

    private func stamp(_ at: Cockpit.Timestamp) -> some View {
        Text(verbatim: at.date.map { PhonePage.stamp($0, zone: zone) } ?? at.rawValue)
            .phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
    }

    @ViewBuilder private var parts: some View {
        if !project.parts.isEmpty {
            phoneSection("Parts · \(project.parts.count)").padding(.top, 14)
            ForEach(Array(project.parts.enumerated()), id: \.offset) { _, part in
                VStack(alignment: .leading, spacing: 5) {
                    overviewLine(part.name, part.line)
                    if !project.steps.isEmpty {
                        HStack(spacing: 4) {
                            ForEach(project.steps.indices, id: \.self) { index in
                                RoundedRectangle(cornerRadius: 1, style: .continuous)
                                    .fill(index < part.step ? PhoneColor.ok : index == part.step ? PhoneColor.sun : PhoneColor.fill)
                                    .frame(height: 5)
                            }
                        }
                        .accessibilityHidden(true)
                    }
                    if project.steps.indices.contains(part.step) {
                        Text(verbatim: project.steps[part.step]).phoneSans(16, weight: 600).phoneWrap()
                    }
                    Text(verbatim: [part.word, part.day].compactMap { $0 }.joined(separator: " · "))
                        .phoneSans(15).phoneWrap().foregroundStyle(projectColor(part.state))
                }
                .padding(.bottom, 6)
                phoneRule
            }
        }
    }
}
