import Foundation
import Testing

/// The app carries its icon: `Resources/AppIcon.icon` from Icon Composer, which the asset catalog compiler builds into the
/// bundle because the target names it (`ASSETCATALOG_COMPILER_APPICON_NAME` in project.yml).
struct AppIconTests {
    @Test func theAppBundleCarriesItsIcon() {
        #expect(Bundle.main.object(forInfoDictionaryKey: "CFBundleIconName") as? String == "AppIcon")
        #expect(Bundle.main.url(forResource: "AppIcon", withExtension: "icns") != nil, "the compiled icon, for Finder and the Dock")
    }
}
