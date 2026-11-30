// The display options a unit test runs with: fixed, so a result never depends on the machine's Reduce Transparency or
// Increase Contrast. The tests that care pass their own.

import Foundation
@testable import Morndo

extension DisplayOptionsWatcher {
    /// Both options off, whatever the machine says.
    @MainActor static var plain: DisplayOptionsWatcher { fixed(reduceTransparency: false, increaseContrast: false) }

    @MainActor static func fixed(reduceTransparency: Bool, increaseContrast: Bool) -> DisplayOptionsWatcher {
        let options = DisplayOptions(reduceTransparency: reduceTransparency, increaseContrast: increaseContrast)
        return DisplayOptionsWatcher(read: { options }, center: NotificationCenter())
    }
}
