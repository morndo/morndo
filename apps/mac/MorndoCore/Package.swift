// swift-tools-version: 6.0
// The Mac core (crates/morndo-core) for Swift. `apps/mac/scripts/build-core.sh` builds the Rust library, generates
// Sources/MorndoCore/morndo_core.swift with UniFFI and assembles MorndoCoreFFI.xcframework; both are ignored by git.
import PackageDescription

let package = Package(
    name: "MorndoCore",
    platforms: [.macOS("26.0"), .iOS("26.0")],
    products: [.library(name: "MorndoCore", targets: ["MorndoCore"])],
    targets: [
        .binaryTarget(name: "MorndoCoreFFI", path: "MorndoCoreFFI.xcframework"),
        .target(
            name: "MorndoCore",
            dependencies: ["MorndoCoreFFI"],
            linkerSettings: [
                .linkedFramework("SystemConfiguration"),
                .linkedFramework("Security"),
                .linkedFramework("CoreFoundation"),
            ]
        ),
    ],
    swiftLanguageModes: [.v5]
)
