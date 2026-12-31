import AppKit
import Observation
import SwiftUI
import WebKit

enum OwnPageLink: Equatable {
    case external(URL)
    case place(LinkPlace)
    case fragment(String)

    static func parse(_ href: String) -> Self? {
        if href.hasPrefix("#") { return href.dropFirst().removingPercentEncoding.map(Self.fragment) }
        guard let url = URL(string: href) else { return nil }
        if url.scheme?.lowercased() == "https", url.host?.isEmpty == false { return .external(url) }
        return LinkPlace.parse(url: url).map(Self.place)
    }
}

/// WebKit compiles the blocking rules once for all page views. A failed compilation also stays failed.
@MainActor final class OwnPageRules {
    static let shared = OwnPageRules()
    private var compilation: Task<WKContentRuleList, Error>?

    func list() async throws -> WKContentRuleList {
        if let compilation { return try await compilation.value }
        let task = Task {
            let rules = ["^http", "^ws", "^ftp", "^file", "^blob"].map {
                ["trigger": ["url-filter": $0], "action": ["type": "block"]]
            }
            let json = String(decoding: try JSONSerialization.data(withJSONObject: rules), as: UTF8.self)
            guard let list = try await WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: "morndo-own-pages-v1", encodedContentRuleList: json
            ) else { throw CocoaError(.fileReadUnknown) }
            return list
        }
        compilation = task
        return try await task.value
    }
}

@MainActor @Observable
final class OwnPageBrowser: NSObject, WKNavigationDelegate, WKUIDelegate {
    enum Failure: Equatable {
        case rules, load, process

        var words: String {
            switch self {
            case .rules: "The page could not open because its network rules could not be installed."
            case .load: "This page could not be opened."
            case .process: "The page stopped responding."
            }
        }
    }

    static let world = WKContentWorld.world(name: "Morndo own page")
    private static let channel = "ownPage"
    private let rules: () async throws -> WKContentRuleList
    private let copy: (String) -> Void
    var follow: (LinkPlace) -> Void
    let webView: WKWebView
    private(set) var failure: Failure?
    private var installed = false
    private var wanted: String?
    private var shown: String?
    private var loading: String?
    private var work: Task<Void, Never>?
    private var navigation: WKNavigation?
    private var expectsLoad = false
    private var recovered = false
    private var scroll = CGPoint.zero
    private var stopped = false

    init(
        copy: ((String) -> Void)? = nil,
        follow: @escaping (LinkPlace) -> Void = { _ in },
        rules: @escaping () async throws -> WKContentRuleList = { try await OwnPageRules.shared.list() }
    ) {
        self.rules = rules
        self.copy = copy ?? { Self.copyToClipboard($0) }
        self.follow = follow
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.userContentController.addUserScript(WKUserScript(
            source: Self.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.world
        ))
        webView = ClosedPageWebView(frame: .zero, configuration: config)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        #if !DEBUG
        webView.isInspectable = false
        #endif
        webView.underPageBackgroundColor = NSColor(Color(Tokens.Color.bg))
        webView.alphaValue = 0
        config.userContentController.add(OwnPageMessages(browser: self), contentWorld: Self.world, name: Self.channel)
    }

    func show(_ html: String) {
        guard wanted != html else { return }
        wanted = html
        loadNext()
    }

    func retry() {
        guard failure != .rules else { return }
        failure = nil
        recovered = false
        loadNext()
    }

    func stop() {
        stopped = true
        work?.cancel()
        webView.stopLoading()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.channel, contentWorld: Self.world)
    }

    private func loadNext() {
        guard !stopped, failure == nil, work == nil, navigation == nil, let wanted, wanted != shown else { return }
        work = Task { [weak self] in await self?.prepareLoad() }
    }

    private func prepareLoad() async {
        defer { work = nil }
        if !installed {
            do {
                let list = try await rules()
                guard !Task.isCancelled else { return }
                webView.configuration.userContentController.add(list)
                installed = true
            } catch {
                if !Task.isCancelled { failure = .rules }
                return
            }
        }
        if shown != nil,
           let point = try? await webView.callAsyncJavaScript("return [scrollX, scrollY];", arguments: [:], in: nil, contentWorld: Self.world) as? [Double],
           point.count == 2, point.allSatisfy(\.isFinite) {
            scroll = CGPoint(x: point[0], y: point[1])
        }
        guard !Task.isCancelled, failure == nil, let wanted else { return }
        // Keep the native ground visible until the new document is laid out and at the old offset.
        webView.alphaValue = 0
        shown = nil
        expectsLoad = true
        navigation = webView.loadHTMLString(Self.head + wanted, baseURL: nil)
        loading = wanted
        if navigation == nil { failedToLoad() }
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let own = expectsLoad && action.targetFrame?.isMainFrame == true && action.navigationType == .other
            && action.request.url?.absoluteString == "about:blank" && !action.shouldPerformDownload
        if own { expectsLoad = false }
        decisionHandler(own ? .allow : .cancel)
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        let own = navigation != nil && response.isForMainFrame && response.response.url?.absoluteString == "about:blank" && response.canShowMIMEType
        decisionHandler(own ? .allow : .cancel)
    }

    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    func webView(_ view: WKWebView, didFinish finished: WKNavigation!) {
        guard !stopped, let finished, finished === navigation else { return }
        expectsLoad = false
        let x = scroll.x
        let y = scroll.y
        Task { [weak self] in
            _ = try? await view.callAsyncJavaScript(
                "window.scrollTo({left: x, top: y, behavior: 'instant'});",
                arguments: ["x": x, "y": y], in: nil, contentWorld: Self.world
            )
            guard let self, !self.stopped, finished === self.navigation else { return }
            self.shown = self.loading
            self.navigation = nil
            self.webView.alphaValue = 1
            self.loadNext()
        }
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        if let navigation, navigation === self.navigation { failedToLoad() }
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        if let navigation, navigation === self.navigation { failedToLoad() }
    }

    private func failedToLoad() {
        expectsLoad = false
        navigation = nil
        shown = nil
        if !stopped { failure = .load }
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        guard !stopped else { return }
        expectsLoad = false
        navigation = nil
        shown = nil
        webView.alphaValue = 0
        if recovered { failure = .process }
        else {
            recovered = true
            loadNext()
        }
    }

    fileprivate func receive(_ message: WKScriptMessage) {
        guard !stopped, failure == nil, message.frameInfo.isMainFrame, message.world == Self.world,
              let body = message.body as? [String: String], let value = body["value"] else { return }
        switch body["kind"] {
        case "copy":
            copy(Self.copyText(value))
            NSAccessibility.post(element: webView, notification: .announcementRequested,
                                 userInfo: [.announcement: "Copied", .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        case "link":
            switch OwnPageLink.parse(value) {
            case .external(let url): NSWorkspace.shared.open(url)
            case .place(let place): follow(place)
            case .fragment(let id):
                Task { [weak self] in
                    guard let self, !self.stopped else { return }
                    _ = try? await self.webView.callAsyncJavaScript(
                        "if (id === '') window.scrollTo(0, 0); else document.getElementById(id)?.scrollIntoView();",
                        arguments: ["id": id], in: nil, contentWorld: Self.world
                    )
                }
            case nil: break
            }
        default: break
        }
    }

    private static func copyToClipboard(_ text: String) {
        #if DEBUG
        // The UI test clicks the real button but keeps the result off the general pasteboard.
        if let name = ProcessInfo.processInfo.environment["MORNDO_TEST_PAGE_PASTEBOARD"], !name.isEmpty {
            Clipboard.write(text, to: NSPasteboard(name: NSPasteboard.Name(name)))
            return
        }
        #endif
        Clipboard.write(text)
    }

    static func copyText(_ text: String) -> String { String(text.prefix(20_000)) }
}

@MainActor private final class OwnPageMessages: NSObject, WKScriptMessageHandler {
    weak var browser: OwnPageBrowser?

    init(browser: OwnPageBrowser) { self.browser = browser }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        browser?.receive(message)
    }
}

private final class ClosedPageWebView: WKWebView {
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        unregisterDraggedTypes()
    }

    override func menu(for event: NSEvent) -> NSMenu? { nil }
}
