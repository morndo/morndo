import Foundation
import Network
import Testing
import WebKit
@testable import Morndo

@MainActor struct OwnPageBrowserTests {
    @Test func theRuleListCompilesAndIsShared() async throws {
        let first = try await OwnPageRules.shared.list()
        let second = try await OwnPageRules.shared.list()
        #expect(first === second)
    }

    @Test func aFailedRuleListLeavesThePageUnopened() async throws {
        let page = OwnPageBrowser(rules: { throw CocoaError(.fileReadUnknown) })
        page.show("<h1 id='sample'>Sample stock</h1>")
        try await pageEventually { page.failure == .rules }
        #expect(page.webView.url == nil)
    }

    @Test func theClosedViewStaysQuietAndTheOpenViewReachesLoopback() async throws {
        let listener = try PageListener()
        defer { listener.stop() }
        try await pageEventually { listener.port != nil }
        let port = try #require(listener.port)
        let base = "http://127.0.0.1:\(port)"
        let html = """
        <!doctype html><title>Sample inventory</title>
        <meta http-equiv="refresh" content="1;url=\(base)/refresh">
        <link rel="stylesheet" href="\(base)/style">
        <style>@import url(\(base)/import); body { background-image: url(\(base)/background); }</style>
        <h1 id="sample">Sample stock</h1>
        <img src="\(base)/image" onerror="document.title='Sample handler ran'">
        <iframe src="\(base)/frame"></iframe>
        <form action="\(base)/form"><button>Submit sample</button></form>
        <script>document.title='Sample script ran';fetch('\(base)/script');</script>
        """
        let closed = OwnPageBrowser()
        #expect(closed.webView.configuration.websiteDataStore.isPersistent == false)
        #expect(closed.webView.configuration.defaultWebpagePreferences.allowsContentJavaScript == false)
        closed.show(html)
        try await pageEventually { try await self.words(in: closed.webView, "document.getElementById('sample')?.textContent") == "Sample stock" }
        try await Task.sleep(for: .milliseconds(1300))
        #expect(try await words(in: closed.webView, "document.title") == "Sample inventory")
        #expect(try await words(in: closed.webView, "document.compatMode") == "CSS1Compat")
        #expect(closed.webView.url?.absoluteString == "about:blank")
        #expect(listener.requests == 0)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let open = WKWebView(frame: NSRect(x: 0, y: 0, width: 600, height: 400), configuration: configuration)
        open.loadHTMLString(html, baseURL: nil)
        try await pageEventually { listener.requests > 0 }
        open.stopLoading()
    }

    @Test func untrustedClicksCopyNothingAndTheButtonReadsTheNamedText() async throws {
        var copied: [String] = []
        let page = OwnPageBrowser(copy: { copied.append($0) })
        page.show("""
        <pre id="code">BIR-12 &amp; JUN-04</pre>
        <button id="sample" data-copy-from="code">Copy</button>
        <button id="direct" data-copy="FIR-01">Copy</button>
        """)
        try await pageEventually { try await self.words(in: page.webView, "document.getElementById('sample')?.textContent") == "Copy" }
        _ = try await page.webView.callAsyncJavaScript(
            "document.getElementById('sample').click(); document.getElementById('direct').click();",
            arguments: [:], in: nil, contentWorld: OwnPageBrowser.world
        )
        #expect(copied.isEmpty)
        #expect(try await words(in: page.webView, "morndoCopyWords(document.getElementById('sample'))") == "BIR-12 & JUN-04")
        #expect(try await words(in: page.webView, "morndoCopyWords(document.getElementById('direct'))") == "FIR-01")
    }

    @Test func copyingNamedTextKeepsParagraphsBreaksPreformattedAndHiddenWords() async throws {
        let page = OwnPageBrowser()
        page.show("""
        <div id="letter"><p>Dear Quill,</p><p>line one<br>line two</p></div>
        <pre id="pre">  first
          second</pre>
        <div id="hidden" style="visibility:hidden">Sample hidden words</div>
        <div id="hidden-break" style="visibility:hidden">  Sample<br>hidden words  </div>
        <button id="sample" data-copy-from="letter">Copy</button>
        <button id="sample-pre" data-copy-from="pre">Copy</button>
        <button id="sample-hidden" data-copy-from="hidden">Copy</button>
        <button id="sample-hidden-break" data-copy-from="hidden-break">Copy</button>
        """)
        try await pageEventually {
            try await self.words(in: page.webView, "document.getElementById('sample')?.textContent") == "Copy"
        }
        let cases = [
            ("sample", "Dear Quill,\n\nline one\nline two"),
            ("sample-pre", "  first\n  second"),
            ("sample-hidden", "Sample hidden words"),
            ("sample-hidden-break", "Samplehidden words"),
        ]
        for (button, expected) in cases {
            #expect(try await words(in: page.webView, "morndoCopyWords(document.getElementById('\(button)'))") == expected)
        }
    }

    @Test func theCopyLimitDoesNotSplitTheLastCharacter() {
        let limit = String(repeating: "🪵", count: 20_000)
        #expect(OwnPageBrowser.copyText(limit + "x") == limit)
    }

    @Test func onlyHTTPSMorndoAndFragmentsHaveAnAction() {
        let external = URL(string: "https://stock.example.test/planks")!
        #expect(OwnPageLink.parse(external.absoluteString) == .external(external))
        #expect(OwnPageLink.parse("morndo://page/sample-stock") == .place(.init(module: nil, page: .ownPage("sample-stock"))))
        #expect(OwnPageLink.parse("#sample%20stock") == .fragment("sample stock"))
        for href in ["http://stock.example.test", "javascript:void(0)", "file:///sample/stock.html",
                     "data:text/html,sample", "mailto:quill@example.test", "morndo://unknown", "//stock.example.test"] {
            #expect(OwnPageLink.parse(href) == nil)
        }
    }

    @Test func reloadingTheDocumentKeepsItsScrollPosition() async throws {
        let page = OwnPageBrowser()
        page.webView.frame = NSRect(x: 0, y: 0, width: 600, height: 400)
        func html(_ heading: String) -> String { "<main style='min-height:3200px'><h1>\(heading)</h1></main>" }
        page.show(html("First stock"))
        let heading = "document.querySelector('h1')?.textContent"
        try await pageEventually {
            guard page.webView.alphaValue == 1 else { return false }
            return try await self.words(in: page.webView, heading) == "First stock"
        }
        _ = try await page.webView.callAsyncJavaScript("window.scrollTo(0, 620);", arguments: [:], in: nil, contentWorld: OwnPageBrowser.world)
        let offset = "String(window.scrollY)"
        try await pageEventually { try await self.words(in: page.webView, offset) == "620" }
        page.show(html("Revised stock"))
        try await pageEventually { try await self.words(in: page.webView, heading) == "Revised stock" }
        try await pageEventually { try await self.words(in: page.webView, offset) == "620" }
    }

    @Test func theReadingColumnKeepsItsGutterAndHidesEmbeddedFrames() async throws {
        let page = OwnPageBrowser()
        page.webView.frame = NSRect(x: 0, y: 0, width: 1000, height: 400)
        page.show("""
        <h2 id="sample">Sample stock</h2><table><tr><td><img></td></tr></table>
        <iframe></iframe><object></object><embed>
        """)
        try await pageEventually { try await self.words(in: page.webView, "document.getElementById('sample')?.textContent") == "Sample stock" }
        let edge = "String(document.body.getBoundingClientRect().left)"
        #expect(try await words(in: page.webView, "getComputedStyle(document.body).maxWidth") == "\(Int(DecisionLayout.column))px")
        #expect(try await words(in: page.webView, edge) == "120")
        #expect(try await words(in: page.webView, "['iframe','object','embed'].map(k => { const e=document.createElement(k); document.body.append(e); return getComputedStyle(e).display; }).join(',')") == "none,none,none")
        #expect(try await words(in: page.webView, "['td','img'].map(k => getComputedStyle(document.querySelector(k)).verticalAlign).join(',')") == "middle,middle")
        page.webView.frame.size.width = 360
        try await pageEventually { try await self.words(in: page.webView, edge) == "\(Int(DecisionLayout.side))" }
        page.webView.frame.size.width = 1000
        page.show("<style>body { max-width: none; }</style><h2 id='wide'>Wide sample</h2>")
        try await pageEventually { try await self.words(in: page.webView, "document.getElementById('wide')?.textContent") == "Wide sample" }
        #expect(try await words(in: page.webView, edge) == "\(Int(DecisionLayout.side))")
    }

    private func words(in view: WKWebView, _ script: String) async throws -> String? {
        try await view.callAsyncJavaScript("return (\(script));", arguments: [:], in: nil, contentWorld: OwnPageBrowser.world) as? String
    }
}

@MainActor private func pageEventually(_ condition: () async throws -> Bool) async throws {
    let end = ContinuousClock.now + .seconds(8)
    repeat {
        if (try? await condition()) == true { return }
        try await Task.sleep(for: .milliseconds(30))
    } while ContinuousClock.now < end
    try #require(try await condition())
}

private final class PageListener: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var boundPort: UInt16?
    private var count = 0

    var port: UInt16? { lock.withLock { boundPort } }
    var requests: Int { lock.withLock { count } }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.stateUpdateHandler = { [weak self] state in
            guard case .ready = state, let self else { return }
            self.lock.withLock { self.boundPort = self.listener.port?.rawValue }
        }
        let queue = DispatchQueue(label: "sample-page-listener")
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, _ in
                if let self, data?.isEmpty == false { self.lock.withLock { self.count += 1 } }
                let response = Data("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".utf8)
                connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        listener.start(queue: queue)
    }

    func stop() { listener.cancel() }
}
