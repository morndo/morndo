import SwiftUI

struct PhoneUsage: View {
    let view: Cockpit.UsageView
    let zone: TimeZone
    @State private var showsMissing = false

    static func agents(_ account: Cockpit.UsageAccount) -> String {
        UsageWords.lanes(account) { $0 == 1 ? "1 agent" : "\($0) agents" }
    }

    static func reading(_ account: Cockpit.UsageAccount) -> String? {
        UsageWords.state(account) ?? (account.meters.isEmpty ? "No reading yet" : nil)
    }

    static func ordered(_ accounts: [Cockpit.UsageAccount]) -> [Cockpit.UsageAccount] {
        accounts.sorted { left, right in
            (left.meters.map(\.used).max() ?? -1) > (right.meters.map(\.used).max() ?? -1)
        }
    }

    static func name(_ item: Cockpit.UsageAccount) -> String {
        ["Cursor · main (pc)", "Cursor · grok"].contains(item.name) ? "Cursor and Grok" : item.name
    }

    static func missing(_ kinds: [String]) -> [String] {
        var names: [String] = []
        for name in kinds.map(UsageWords.missingName) where !name.isEmpty && !names.contains(name) {
            names.append(name)
        }
        return names
    }

    static func updated(_ view: Cockpit.UsageView, zone: TimeZone) -> String {
        Clock.hourMinute(view.at, zone: zone).map { "Updated \($0)" } ?? ""
    }

    static func value(_ meter: Cockpit.Meter) -> String {
        let words = UsageWords.value(meter)
        return meter.count == nil && meter.spend == nil ? "\(words) used" : words
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(Self.updated(view, zone: zone)).phoneSans(14).foregroundStyle(PhoneColor.secondary)
                .padding(.top, 8)
            group("Subscriptions", "Flat rate", view.subscriptions)
            group("API keys", "Billed by use", view.keys)
            let names = Self.missing(view.missing)
            if !names.isEmpty {
                missing(names)
            } else if view.subscriptions.isEmpty && view.keys.isEmpty {
                Text("No readings yet.").phoneSans(16).padding(.top, 16)
            }
        }
    }

    @ViewBuilder private func group(_ title: String, _ detail: String, _ accounts: [Cockpit.UsageAccount]) -> some View {
        if !accounts.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    heading(title).fixedSize()
                    Spacer(minLength: 8)
                    billing(detail).fixedSize()
                }
                VStack(alignment: .leading) {
                    heading(title)
                    billing(detail)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .padding(.top, 24).padding(.bottom, 8)
            ForEach(Array(Self.ordered(accounts).enumerated()), id: \.offset) { _, item in
                account(item)
            }
        }
    }

    private func heading(_ title: String) -> some View {
        Text(title).phoneSerif(26.5, italic: true).foregroundStyle(PhoneColor.white).phoneWrap()
    }

    private func billing(_ detail: String) -> some View {
        Text(detail).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
    }

    private func missing(_ names: [String]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { showsMissing.toggle() } label: {
                HStack {
                    Text("Accounts not added").phoneSans(15).phoneWrap()
                    Spacer(minLength: 8)
                    Text(showsMissing ? "\u{2212}" : "+").phoneSans(20).accessibilityHidden(true)
                }
                .foregroundStyle(PhoneColor.secondary)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(showsMissing ? "Expanded" : "Collapsed")
            if showsMissing {
                ForEach(names, id: \.self) { name in
                    Text(name).phoneSans(15).foregroundStyle(PhoneColor.secondary).phoneWrap()
                }
            }
        }
        .padding(.top, 20)
    }

    /// An account without a reading stands in a card, with no bar to misread.
    private func account(_ item: Cockpit.UsageAccount) -> some View {
        let unread = item.meters.isEmpty
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(Self.name(item)).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
                Spacer(minLength: 0)
                Text(Self.agents(item)).phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
            }
            if let words = Self.reading(item) {
                Text(words).phoneSerif(19, relativeTo: .body).phoneWrap()
                    .foregroundStyle(UsageWords.pressure(item.state) == .calm ? PhoneColor.text : tone(item.state))
            }
            if !unread {
                if item.meters.count == 2 {
                    // Side by side only while each window keeps its label and value on one line.
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: 20) { meters(item).frame(minWidth: 165) }
                        VStack(alignment: .leading, spacing: 12) { meters(item) }
                    }
                } else {
                    VStack(alignment: .leading, spacing: 12) { meters(item) }
                }
            }
            if let note = UsageWords.note(item) {
                Text(note).phoneSans(13).phoneWrap().foregroundStyle(PhoneColor.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 14)
        .padding(.horizontal, unread ? 16 : 0)
        .background(unread ? PhoneColor.surface : .clear,
                    in: RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous))
        .overlay(alignment: .top) {
            if !unread { Rectangle().fill(PhoneColor.line2).frame(height: 1) }
        }
    }

    private func tone(_ state: Cockpit.UsageState) -> Color {
        UsageWords.pressure(state) == .full ? PhoneColor.bad : PhoneColor.warn
    }

    private func meters(_ item: Cockpit.UsageAccount) -> some View {
        ForEach(item.meters.indices, id: \.self) { index in
            meter(item.meters[index])
        }
    }

    private func meter(_ meter: Cockpit.Meter) -> some View {
        let pressure = UsageWords.pressure(meter.used)
        let color = pressure == .calm ? PhoneColor.text : pressure == .full ? PhoneColor.bad : PhoneColor.warn
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(meter.what).phoneSans(15).phoneWrap()
                Spacer(minLength: 0)
                Text(Self.value(meter)).phoneSans(15, weight: 600).monospacedDigit().phoneWrap()
            }
            GeometryReader { area in
                RoundedRectangle(cornerRadius: 3, style: .continuous).fill(.white.opacity(0.14))
                    .overlay(alignment: .leading) {
                        RoundedRectangle(cornerRadius: 3, style: .continuous).fill(color)
                            .frame(width: area.size.width * min(1, max(0, meter.used)))
                    }
            }
            .frame(height: 6)
            if let words = UsageWords.meterState(meter, now: view.at.date ?? Date(), zone: zone) {
                Text(words.prefix(1).uppercased() + words.dropFirst()).phoneSans(13).phoneWrap()
                    .foregroundStyle(pressure == .calm ? PhoneColor.secondary : color)
            }
            if let note = UsageWords.meterNote(meter) {
                Text(note).phoneSans(13).phoneWrap().foregroundStyle(PhoneColor.secondary)
            }
        }
        .foregroundStyle(color)
        .accessibilityElement(children: .combine)
    }
}
