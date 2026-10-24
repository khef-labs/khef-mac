import AppKit
import KhefVoiceUI

// Plain AppKit entry point rather than a SwiftUI `App`. The app has no SwiftUI
// scenes of its own — the panel is an NSWindow built by AppDelegate — and the
// placeholder `Settings { EmptyView() }` scene the SwiftUI lifecycle requires
// was opened as an empty window at launch on macOS 27.
//
// NSApplication holds its delegate weakly; this top-level constant keeps it
// alive for the life of the process. Top-level code runs on the main thread,
// which `assumeIsolated` states to the compiler for the @MainActor delegate.
let delegate = MainActor.assumeIsolated { AppDelegate() }
MainActor.assumeIsolated {
    NSApplication.shared.delegate = delegate
}
NSApp.run()
