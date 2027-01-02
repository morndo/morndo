import SwiftUI

private struct PhoneStrip: View {
    let segments: [Cockpit.OverviewStrip]

    private func color(_ state: Cockpit.OverviewStripState) -> Color {
        switch state {
        case .live: PhoneColor.ok
        case .dated: PhoneColor.sun
        case .stuck: PhoneColor.warn
        default: PhoneColor.secondary
        }
    }

    var body: some View {
        GeometryReader { area in
            let total = segments.reduce(0) { $0 + $1.share }
            let gaps = max(0, segments.count - 1) + (total < 1 ? 1 : 0)
            let space = max(0, area.size.width - CGFloat(gaps) * 2)
            HStack(spacing: 2) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                    Capsule().fill(color(segment.state))
                        .frame(width: space * segment.share / max(1, total))
                }
                if total < 1 { Capsule().fill(PhoneColor.fill) }
            }
        }
        .frame(height: 6)
        .accessibilityHidden(true)
    }
}

struct PhoneProjectRow: View {
    let project: Cockpit.OverviewProject
    let year: Int
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let stack = type.isAccessibilitySize
        VStack(alignment: .leading, spacing: 5) {
            let layout = stack ? AnyLayout(VStackLayout(alignment: .leading, spacing: 5)) : AnyLayout(HStackLayout(spacing: 8))
            layout {
                Text(verbatim: project.name).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white)
                    .lineLimit(stack ? nil : 1).frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 7) {
                    if !project.strip.isEmpty { PhoneStrip(segments: project.strip).frame(width: 84) }
                    if let day = project.next.day {
                        Text(PhoneDates.day(day, year: year)).phoneSans(14).foregroundStyle(PhoneColor.secondary).fixedSize()
                    }
                    if stack { Spacer(minLength: 0) }
                    IconView(name: "right", size: 16).accessibilityHidden(true)
                }
            }
            Text(verbatim: project.line).phoneSans(15).foregroundStyle(PhoneColor.secondary)
                .lineLimit(stack ? nil : 1).truncationMode(.tail)
        }
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, minHeight: 62, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint(project.next.word)
    }
}

struct PhoneProjectPage: View {
    let project: Cockpit.OverviewProject
    let zone: TimeZone
    let now: Date
    @Environment(\.dynamicTypeSize) private var type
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
                    Text(verbatim: project.line).phoneSerif(21, relativeTo: .body).phoneWrap()
                    counts
                    if !project.strip.isEmpty { PhoneStrip(segments: project.strip) }
                    if !project.next.word.isEmpty || project.next.day != nil {
                        overviewLine("Next", [project.next.word, project.next.day.map { PhoneDates.day($0, year: year) }]
                            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                    }
                    if !project.holds.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            phoneSection("What holds it up")
                            ForEach(Array(project.holds.enumerated()), id: \.offset) { _, hold in
                                overviewLine(hold.who, hold.what)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                        .background(PhoneColor.field, in: RoundedRectangle(cornerRadius: PhoneRadius.primary))
                        .padding(.top, 20)
                    }
                    parts
                    if !project.done.isEmpty {
                        phoneSection("Just done").padding(.top, 20)
                        ForEach(Array(project.done.enumerated()), id: \.offset) { _, row in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                IconView(name: "check", size: 18).foregroundStyle(PhoneColor.ok).accessibilityHidden(true)
                                overviewLine(row.what, row.line)
                                Spacer(minLength: 0)
                                Text(Clock.hourMinute(row.at, zone: zone) ?? "").phoneSans(14).foregroundStyle(PhoneColor.secondary)
                            }
                            phoneRule
                        }
                    }
                    if !project.numbers.isEmpty {
                        phoneSection("Numbers").padding(.top, 20)
                        ForEach(Array(project.numbers.enumerated()), id: \.offset) { _, number in
                            overviewLine([number.label, number.value].joined(separator: " · "), number.sub)
                        }
                    }
                    Text("From \(PhoneDates.stamp(project.at, now: now, zone: zone))")
                        .phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(22)
            }
        }
        .background(PhoneColor.background.ignoresSafeArea())
        .accessibilityAction(.escape, back)
    }

    private var year: Int { Clock.wall(now, in: zone)?.year ?? 0 }

    private var counts: some View {
        let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 14))
        return layout {
            if project.counts.live > 0 { Text("\(project.counts.live) Live").foregroundStyle(PhoneColor.ok) }
            if project.counts.dated > 0 { Text("\(project.counts.dated) With a day").foregroundStyle(PhoneColor.sun) }
            if project.counts.undated > 0 { Text("\(project.counts.undated) No day yet").foregroundStyle(PhoneColor.secondary) }
        }
        .phoneSans(14, weight: 600).phoneWrap().padding(.top, 8)
    }

    @ViewBuilder private var parts: some View {
        if !project.parts.isEmpty {
            phoneSection("Parts · \(project.parts.count)").padding(.top, 20)
            ForEach(Array(project.parts.enumerated()), id: \.offset) { _, part in
                let step = Int(clamping: part.step)
                let word = project.steps.indices.contains(step) ? project.steps[step] : part.word
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: part.name).phoneSans(17, weight: 600).phoneWrap()
                    let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                    layout {
                        if !project.steps.isEmpty {
                            HStack(spacing: 3) {
                                ForEach(project.steps.indices, id: \.self) { index in
                                    Capsule().fill(index < step ? PhoneColor.ok : index == step ? PhoneColor.sun : PhoneColor.fill)
                                }
                            }
                            .frame(width: 60, height: 5).accessibilityHidden(true)
                        }
                        if !word.isEmpty {
                            Text("Next · \(word)").phoneSans(15).phoneWrap().foregroundStyle(PhoneColor.secondary)
                        }
                        if !type.isAccessibilitySize { Spacer(minLength: 0) }
                        if let day = part.day {
                            Text(PhoneDates.day(day, year: year)).phoneSans(14).fixedSize()
                        }
                    }
                }
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
                .accessibilityHint([part.line, part.word].joined(separator: ". "))
                phoneRule
            }
        }
    }
}
