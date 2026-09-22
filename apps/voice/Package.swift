// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "KhefVoiceApp",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .executable(name: "KhefVoiceApp", targets: ["KhefVoiceApp"]),
    ],
    targets: [
        // Pure logic: no AppKit, no SwiftUI, no Speech. Testable anywhere.
        .target(
            name: "KhefVoiceCore",
            path: "Sources/KhefVoiceCore"
        ),
        // The feature code, including the real VoicePanelViewModel. macOS-specific
        // by design; it exists as a library so tests can construct the production
        // view model instead of a facade that merely resembles it.
        .target(
            name: "KhefVoiceUI",
            dependencies: ["KhefVoiceCore"],
            path: "Sources/KhefVoiceUI"
        ),
        // Thin @main shim. A test target cannot import an executable, so this
        // holds nothing worth testing.
        .executableTarget(
            name: "KhefVoiceApp",
            dependencies: ["KhefVoiceUI"],
            path: "Sources/KhefVoiceApp"
        ),
        .testTarget(
            name: "KhefVoiceCoreTests",
            dependencies: ["KhefVoiceCore"],
            path: "Tests/KhefVoiceCoreTests"
        ),
        .testTarget(
            name: "KhefVoiceUITests",
            dependencies: ["KhefVoiceUI"],
            path: "Tests/KhefVoiceUITests"
        ),
    ]
)
