import AppKit
import SwiftUI

/// A borderless NSWindow that can still take key focus. AppKit defaults
/// `canBecomeKey` and `canBecomeMain` to `false` for `.borderless` windows,
/// which would prevent the SwiftUI TextField (session filter) from
/// receiving keyboard input. Overriding restores normal app-window
/// keyboard behavior while keeping the chromeless look.
final class FocusableBorderlessWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

final class FloatingPanelController: NSWindowController {
    var isPanelVisible: Bool {
        window?.isVisible == true
    }

    init(viewModel: VoicePanelViewModel) {
        let rootView = VoicePanelView(viewModel: viewModel)
        let hostingController = NSHostingController(rootView: rootView)
        // .preferredContentSize forces the window back toward SwiftUI's
        // preferred size, which fights external resizers like Magnet. Leave
        // it default so AX-driven resize requests stick.

        // Wider than the design's 400pt minimum: the panel now carries the
        // session list, a fixed-height composer with a five-button action row,
        // and the reply history at once. At 440 the buttons crowded and reply
        // text wrapped every few words.
        let defaultSize = NSSize(width: 560, height: 860)

        // Plain NSWindow so the app behaves like a regular Mac app:
        // appears in Mission Control + Cmd+Tab, Magnet can snap to any
        // half/third without hitting an artificial width cap. Trade-off
        // (chosen 2026-05-25): no always-on-top.
        //
        // styleMask intentionally omits .titled — even with
        // titlebarAppearsTransparent + fullSizeContentView + safe-area
        // ignored, AppKit reserves ~28pt of titlebar height above the
        // content. Dropping .titled removes that reservation so the
        // rounded dark surface sits flush with the top of the window.
        let window = FocusableBorderlessWindow(
            contentRect: NSRect(origin: .zero, size: defaultSize),
            styleMask: [.borderless, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )

        // .borderless windows default to non-key and non-main — opt in
        // explicitly so the window can receive focus and respond to keyboard
        // shortcuts inside the SwiftUI view.
        window.isMovableByWindowBackground = true
        window.backgroundColor = .clear
        window.isOpaque = false
        window.hasShadow = true
        window.contentViewController = hostingController
        window.minSize = NSSize(width: 400, height: 500)
        // No artificial maxSize — let Magnet / user resize freely.
        window.setContentSize(defaultSize)
        window.center()

        super.init(window: window)
    }

    func showPanel() {
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func hidePanel() {
        window?.orderOut(nil)
    }

    func togglePanel() {
        if isPanelVisible {
            hidePanel()
        } else {
            showPanel()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        nil
    }
}
