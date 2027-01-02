import SwiftUI

struct PhoneManagerPage: View {
    let workspace: PhoneWorkspace
    @Binding var tabs: PhoneTabs
    let capture: Int?
    let writing: Bool
    let done: () -> Void

    private var captureReady: Int? {
        guard tabs.selected == .manager, workspace.office != nil, workspace.manager.view != nil,
              workspace.manager.chat.thread != nil, capture == 15 || capture == 25 else { return nil }
        return capture
    }

    var body: some View {
        VStack(spacing: 0) {
            if writing { PhoneWritingBar(title: "Manager", serif: true, done: done) }
            else { PhoneOfficeHeader(workspace: workspace) }
            PhoneChatView(conversation: workspace.manager, zone: workspace.officeZone, me: workspace.office?.me.id,
                          office: workspace.office?.workspace.id ?? "",
                          capture: captureReady, selected: tabs.showsManager, topRequest: tabs.topRequest,
                          collapsed: writing, refresh: { await workspace.refresh() }) {
                if !writing { heading }
                if !workspace.manager.canWrite {
                    if let notice = workspace.manager.notice {
                        Text(notice).phoneSans(17).phoneWrap()
                    } else if let failure = workspace.sidebar.failure {
                        Text(failure).phoneSans(16).phoneWrap()
                    } else {
                        PhoneLoading(label: "Reading the Manager")
                    }
                }
            } footer: {
                EmptyView()
            }
        }
        .foregroundStyle(PhoneColor.text)
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Manager").phoneSerif(38).foregroundStyle(PhoneColor.white)
                .accessibilityAddTraits(.isHeader)
            let intro = workspace.manager.view?.intro.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            // The thread speaks for itself; only words of the workspace's own stand above it.
            if workspace.manager.canWrite && !intro.isEmpty {
                Text(intro).phoneSans(16).lineSpacing(4).foregroundStyle(PhoneColor.secondary).phoneWrap()
            }
        }
    }

}
