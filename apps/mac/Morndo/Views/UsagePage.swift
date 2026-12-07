import SwiftUI

/// Usage (accounts-usage, D6): the mock-up's usage popover as a page. Subscriptions and API keys stay in two groups.
/// Every word and figure comes from the hub's `/usage` view.
struct UsagePage: View {
    let model: AppModel

    private var usage: UsageModel { model.usage }

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "usage.page", label: "Usage") {
            PageHead(title: "Usage", intro: usage.view.map(UsageWords.intro), titleID: "usage.title")
            if let failure = usage.failure, usage.view == nil { Prose(text: failure) }
            if let view = usage.view {
                group("Subscriptions", note: "flat price \u{B7} limits reset on their own",
                      id: "usage.subscriptions", accounts: view.subscriptions)
                group("API keys", note: "your own keys \u{B7} billed by use",
                      id: "usage.keys", accounts: view.keys)
            }
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                if let missing = usage.view.flatMap({ UsageWords.missing($0.missing) }) {
                    Text(missing)
                        .font(Fonts.sans(Tokens.FontSize.fsXs))
                        .foregroundStyle(Palette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityLabel(missing)
                        .accessibilityIdentifier("usage.missing")
                } else {
                    Spacer(minLength: 0)
                }
                Button("Manage accounts") { model.navigate(to: .accounts) }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .fixedSize()
                    .accessibilityIdentifier("usage.manageAccounts")
            }
        }
    }

    private func group(_ title: String, note: String, id: String, accounts: [Cockpit.UsageAccount]) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: title, note: note)
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                ForEach(Array(accounts.enumerated()), id: \.offset) { _, account in
                    UsageAccountRow(account: account, now: usage.view?.at.date ?? .now)
                }
            }
        }
        .landmark(id, label: title)
    }
}

/// One account (`.uacct`): its name, its lanes or Standing by, its state when no meter says it, then its meters.
private struct UsageAccountRow: View {
    let account: Cockpit.UsageAccount
    /// When the hub read these numbers. A reset is today's, or another day's, against that.
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(account.name)
                    .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600))
                    .foregroundStyle(Palette.textHi)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(UsageWords.lanes(account))
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .foregroundStyle(Palette.muted)
                if let state = UsageWords.state(account) {
                    Text(state)
                        .font(Fonts.sans(Tokens.FontSize.fsXs))
                        .foregroundStyle(UsageTone.bar(UsageWords.pressure(account.state)))
                }
            }
            if !account.meters.isEmpty {
                HStack(alignment: .top, spacing: Tokens.Space.sp4) {
                    ForEach(Array(account.meters.enumerated()), id: \.offset) { index, meter in
                        UsageMeterRow(meter: meter, index: index, now: now)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            if let note = UsageWords.note(account) {
                Text(note)
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.top, Tokens.Space.sp3)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
        .landmark("usage.account.\(account.name)")
    }
}

/// One meter (`.um`): what it measures, the value, a bar of `used`, and under it how close the limit is and when it resets.
private struct UsageMeterRow: View {
    let meter: Cockpit.Meter
    let index: Int
    let now: Date

    private var pressure: UsageWords.Pressure { UsageWords.pressure(meter.used) }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(meter.what)
                    .font(Fonts.sans(Tokens.FontSize.fsSm))
                    .foregroundStyle(Palette.text2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(UsageWords.value(meter))
                    .font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600))
                    .foregroundStyle(UsageTone.value(pressure))
                    .monospacedDigit()
            }
            UsageMeterBar(used: meter.used, color: UsageTone.bar(pressure))
            if let state = UsageWords.meterState(meter, now: now) {
                Text(state)
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .foregroundStyle(UsageTone.note(pressure))
                    .accessibilityLabel(state)
                    .accessibilityIdentifier("usage.meter.reset")
            }
            if let note = UsageWords.meterNote(meter) {
                Text(note)
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .landmark("usage.meter.\(index)")
    }
}

/// The meter's bar (`.um > i`): the track, and `used` of it filled. Hidden from the tests' text, which reads the value.
private struct UsageMeterBar: View {
    let used: Double
    let color: Color

    var body: some View {
        Capsule()
            .fill(Palette.fill)
            .frame(height: 5)
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule()
                        .fill(color)
                        .frame(width: proxy.size.width * min(1, max(0, used.isFinite ? used : 0)))
                }
            }
            .accessibilityHidden(true)
    }
}

/// The mock-up's meter colours: the bar is the second text colour until the window is close, then warn, then bad.
/// The value stays the body colour until then. The reset line stays quiet until then.
private enum UsageTone {
    static func bar(_ pressure: UsageWords.Pressure) -> Color {
        switch pressure {
        case .calm: Palette.text2
        case .close: Palette.warn
        case .full: Palette.bad
        }
    }

    static func value(_ pressure: UsageWords.Pressure) -> Color {
        switch pressure {
        case .calm: Palette.text
        case .close: Palette.warn
        case .full: Palette.bad
        }
    }

    static func note(_ pressure: UsageWords.Pressure) -> Color {
        switch pressure {
        case .calm: Palette.muted
        case .close: Palette.warn
        case .full: Palette.bad
        }
    }
}
