import Foundation
import Observation

@MainActor @Observable
final class OwnPagesModel {
    private static let olderHub = "This hub has no pages yet."
    private static let missingPage = "This page is not there any more."

    private let hub: any Hub
    private var selected: Cockpit.PageSlug?
    private var selection = UUID()
    private(set) var list: Cockpit.PagesView?
    private(set) var listMessage: String?
    private(set) var detail: Cockpit.PageView?
    private(set) var detailMessage: String?

    init(hub: any Hub) { self.hub = hub }

    func select(_ page: Page) {
        let slug: Cockpit.PageSlug? = if case .ownPage(let slug) = page { slug } else { nil }
        guard slug != selected else { return }
        selected = slug
        selection = UUID()
        detail = nil
        detailMessage = nil
    }

    /// The workspace names its contract. The two routes first appeared together in 1.24.
    private static func isOlder(_ version: String?) -> Bool {
        guard let version else { return false }
        let parts = version.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 3 else { return false }
        return parts[0] < 1 || (parts[0] == 1 && parts[1] < 24)
    }

    func loadList(version: String?) async {
        if Self.isOlder(version) {
            list = nil
            listMessage = Self.olderHub
            return
        }
        do {
            let view = try await hub.read(Cockpit.PagesView.self, "/pages")
            guard !Task.isCancelled else { return }
            list = view
            listMessage = nil
        } catch {
            guard !Task.isCancelled else { return }
            let failure = error as? HubFailure
            if failure?.isNotFound == true { list = nil; listMessage = Self.olderHub }
            else {
                if case .http(status: 403, problem: _) = failure { list = nil }
                listMessage = failure?.words(record: "page list") ?? "The pages could not be opened."
            }
        }
    }

    func loadDetail(version: String?) async {
        guard let selected else { return }
        let selection = self.selection
        if Self.isOlder(version) {
            detail = nil
            detailMessage = Self.olderHub
            return
        }
        do {
            let view = try await hub.read(Cockpit.PageView.self, "/pages/\(selected)")
            guard !Task.isCancelled, self.selection == selection else { return }
            detail = view
            detailMessage = nil
        } catch {
            guard !Task.isCancelled, self.selection == selection else { return }
            let failure = error as? HubFailure
            if failure?.isNotFound == true {
                detail = nil
                detailMessage = Self.missingPage
            } else {
                if case .http(let status, _) = failure, status == 400 || status == 403 { detail = nil }
                detailMessage = failure?.words() ?? "This page could not be opened."
            }
        }
    }
}
