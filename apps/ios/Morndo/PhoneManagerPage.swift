import SwiftUI

struct PhoneManagerPage: View {
    let workspace: PhoneWorkspace
    @Binding var tabs: PhoneTabs
    let capture: Int?

    private var captureReady: Int? {
        guard tabs.selected == .manager, workspace.office != nil, workspace.manager.view != nil,
              workspace.manager.chat.thread != nil, capture == 15 || capture == 25 else { return nil }
        return capture
    }

    var body: some View {
        VStack(spacing: 0) {
            PhoneOfficeHeader(workspace: workspace)
            PhoneChatView(conversation: workspace.manager, zone: workspace.officeZone, me: workspace.office?.me.id,
                          capture: captureReady, selected: tabs.showsManager, topRequest: tabs.topRequest,
                          refresh: { await workspace.refresh() }) {
                heading
                if !workspace.manager.canWrite {
                    if let notice = workspace.manager.notice {
                        Text(notice).phoneSans(17).phoneWrap()
                    } else if let failure = workspace.sidebar.failure {
                        Text(failure).phoneSans(16).phoneWrap()
                    } else {
                        ProgressView()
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
            Text("Manager").phoneSerif(36).foregroundStyle(PhoneColor.white)
                .accessibilityAddTraits(.isHeader)
            if workspace.manager.canWrite {
                let intro = workspace.manager.view?.intro.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                Text(intro.isEmpty ? "Knows every agent. Comes to you only for decisions." : intro)
                    .phoneSans(17).lineSpacing(5).foregroundStyle(PhoneColor.prose).phoneWrap()
            }
        }
    }

}
