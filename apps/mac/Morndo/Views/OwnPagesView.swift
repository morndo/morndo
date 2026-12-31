import SwiftUI
import WebKit

struct OwnPagesList: View {
    let model: AppModel

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: Tokens.Space.sp6, id: "pages.list", label: "Pages") {
            PageHead(title: "Pages", intro: model.ownPages.listMessage, titleID: "pages.title")
            if let list = model.ownPages.list {
                if list.items.isEmpty { Prose(text: "There are no pages yet.") }
                ForEach(list.items, id: \.slug) { page in
                    Button { model.navigate(to: .ownPage(page.slug)) } label: {
                        HStack(alignment: .firstTextBaseline, spacing: Tokens.Space.sp3) {
                            Text(page.title).style(Styles.prose)
                            Spacer()
                            Text(OwnPageByline.words(by: page.by, at: page.updatedAt, zone: model.workspaceZone))
                                .font(Fonts.sans(Tokens.FontSize.fsXs))
                                .foregroundStyle(Palette.muted)
                        }
                        .padding(.vertical, Tokens.Space.sp2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("pages.row.\(page.slug)")
                    Rectangle().fill(Palette.lineSoft).frame(height: 1)
                }
            } else if model.ownPages.listMessage == nil {
                Prose(text: "Loading pages…")
            }
        }
    }
}

struct OwnPageView: View {
    let model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp4) {
            if let page = model.ownPages.detail {
                heading(page.title, OwnPageByline.words(by: page.by, at: page.updatedAt, zone: model.workspaceZone))
                if let message = model.ownPages.detailMessage { Prose(text: message).ownPageColumn() }
                OwnPageDocumentView(html: page.html) { place in Task { await model.open(place: place) } }
            } else {
                heading("Page", model.ownPages.detailMessage ?? "Loading page…")
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.bg)
        .landmark("page.view")
    }

    private func heading(_ title: String, _ intro: String) -> some View {
        PageHead(title: title, intro: intro, titleID: "page.title")
            .ownPageColumn()
            .padding(.top, Tokens.Space.sp8)
    }
}

enum OwnPageByline {
    static func words(by: String, at: Cockpit.Timestamp, zone: TimeZone) -> String {
        guard let day = Clock.dayMonthYear(at, zone: zone), let time = Clock.hourMinute(at, zone: zone) else {
            return "by \(by), updated \(at.rawValue)"
        }
        return "by \(by), updated \(day) at \(time)"
    }
}

private struct OwnPageDocumentView: View {
    let html: String
    let follow: (LinkPlace) -> Void
    @State private var browser = OwnPageBrowser()

    var body: some View {
        ZStack(alignment: .topLeading) {
            OwnPageWebView(browser: browser, html: html, follow: follow)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityHidden(browser.failure != nil)
            if let failure = browser.failure {
                VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
                    Prose(text: failure.words)
                    if failure != .rules {
                        Button("Try again") { browser.retry() }
                            .buttonStyle(.plain)
                    }
                }
                .ownPageColumn()
            }
        }
    }
}

private extension View {
    func ownPageColumn() -> some View {
        frame(maxWidth: DecisionLayout.column, alignment: .leading)
            .padding(.horizontal, DecisionLayout.side)
            .frame(maxWidth: .infinity)
    }
}

private struct OwnPageWebView: NSViewRepresentable {
    let browser: OwnPageBrowser
    let html: String
    let follow: (LinkPlace) -> Void

    func makeCoordinator() -> OwnPageBrowser { browser }
    func makeNSView(context: Context) -> WKWebView { browser.webView }

    func updateNSView(_ view: WKWebView, context: Context) {
        browser.follow = follow
        browser.show(html)
    }

    static func dismantleNSView(_ view: WKWebView, coordinator: OwnPageBrowser) { coordinator.stop() }
}
