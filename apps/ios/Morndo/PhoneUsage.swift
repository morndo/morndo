import SwiftUI

struct PhoneUsage: View {
    let view: Cockpit.UsageView
    let zone: TimeZone
    @Environment(\.dynamicTypeSize) private var size

    static func agents(_ account: Cockpit.UsageAccount) -> String {
        UsageWords.lanes(account) { $0 == 1 ? "1 agent" : "\($0) agents" }
    }

    static func reading(_ account: Cockpit.UsageAccount) -> String? {
        UsageWords.state(account) ?? (account.meters.isEmpty ? "No reading yet" : nil)
    }

    var body: some View {
        Text(UsageWords.intro(view, zone: zone)).phoneSans(15).foregroundStyle(PhoneColor.secondary).padding(.top, 7)
        group("Subscriptions", "flat price, limits reset", view.subscriptions)
        group("API keys", "billed by use", view.keys)
        if let missing = UsageWords.missing(view.missing) {
            Text(missing).phoneSans(15).foregroundStyle(PhoneColor.secondary).phoneWrap().padding(.top, 16)
        } else if view.subscriptions.isEmpty && view.keys.isEmpty {
            Text("No readings yet.").phoneSans(16).padding(.top, 16)
        }
    }

    @ViewBuilder private func group(_ title: String, _ detail: String, _ accounts: [Cockpit.UsageAccount]) -> some View {
        if !accounts.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    heading(title, detail)
                }.fixedSize()
                VStack(alignment: .leading) { heading(title, detail) }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .padding(.top, 20).padding(.bottom, 12)
            ForEach(accounts.indices, id: \.self) { index in
                account(accounts[index])
            }
        }
    }

    @ViewBuilder private func heading(_ title: String, _ detail: String) -> some View {
        Text(title).phoneSerif(28, italic: true).phoneWrap()
        Text(detail).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
    }

    private func account(_ item: Cockpit.UsageAccount) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline) {
                Text(item.name).phoneSans(16, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
                Spacer(minLength: 0)
                Text(Self.agents(item))
                    .phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
            }
            if let words = Self.reading(item) {
                Text(words).phoneSans(14).phoneWrap()
                    .foregroundStyle(UsageWords.pressure(item.state) == .calm ? PhoneColor.secondary : PhoneColor.warn)
            }
            let columns = size > .large || item.meters.count != 2 ? 1 : 2
            if !item.meters.isEmpty {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 18, alignment: .top), count: columns)) {
                    ForEach(item.meters.indices, id: \.self) { index in
                        meter(item.meters[index])
                    }
                }
            }
            if let note = UsageWords.note(item) {
                Text(note).phoneSans(13).phoneWrap().foregroundStyle(PhoneColor.secondary)
            }
        }
        .padding(.vertical, 13)
        .overlay(alignment: .top) { Rectangle().fill(PhoneColor.line2).frame(height: 1) }
    }

    private func meter(_ meter: Cockpit.Meter) -> some View {
        let color = UsageWords.pressure(meter.used) == .calm ? PhoneColor.text : PhoneColor.warn
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(meter.what).phoneSans(15).foregroundStyle(PhoneColor.secondary).phoneWrap()
                Spacer(minLength: 0)
                Text(UsageWords.value(meter)).phoneSans(15, weight: 600).monospacedDigit().phoneWrap()
            }
            GeometryReader { area in
                Capsule().fill(.white.opacity(0.1))
                    .overlay(alignment: .leading) {
                        Capsule().fill(color).frame(width: area.size.width * min(1, max(0, meter.used)))
                    }
            }.frame(height: 5)
            if let words = UsageWords.meterState(meter, now: view.at.date ?? Date(), zone: zone) {
                Text(words).phoneSans(13).phoneWrap()
            }
            if let note = UsageWords.meterNote(meter) {
                Text(note).phoneSans(13).phoneWrap().foregroundStyle(PhoneColor.secondary)
            }
        }
        .foregroundStyle(color)
        .accessibilityElement(children: .combine)
    }
}
