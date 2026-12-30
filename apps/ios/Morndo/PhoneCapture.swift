import SwiftUI

extension View {
    @ViewBuilder func phoneCaptureReady(_ screen: Int?) -> some View {
        #if DEBUG
        task(id: screen) {
            guard let screen else { return }
            // Let the scroll position and the native navigation bar settle before capture.
            try? await Task.sleep(for: .milliseconds(650))
            guard !Task.isCancelled else { return }
            let marker = FileManager.default.temporaryDirectory.appendingPathComponent("phone-capture-\(screen)")
            try? Data().write(to: marker, options: .atomic)
        }
        #else
        self
        #endif
    }
}
