import AppKit
import SwiftUI

@MainActor
public final class AppDelegate: NSObject, NSApplicationDelegate {
    private var panelController: FloatingPanelController?
    private var viewModel: VoicePanelViewModel?
    private var statusItem: NSStatusItem?
    private var hotKeyController: HotKeyController?

    public override init() {
        super.init()
    }

    public func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        installMainMenu()

        let apiBaseURL = URL(string: ProcessInfo.processInfo.environment["KHEF_API_URL"] ?? "http://localhost:3201")
            ?? URL(string: "http://localhost:3201")!
        let viewModel = VoicePanelViewModel(
            apiClient: KhefAPIClient(baseURL: apiBaseURL),
            speechClient: SpeechRecognizerClient()
        )

        let panelController = FloatingPanelController(viewModel: viewModel)
        installStatusItem()
        installHotKey()
        panelController.showPanel()
        self.panelController = panelController
        self.viewModel = viewModel
    }

    public func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    public func applicationWillTerminate(_ notification: Notification) {
        hotKeyController?.unregister()
    }

    @objc private func togglePanel(_ sender: Any?) {
        panelController?.togglePanel()
    }

    @objc private func toggleRecording(_ sender: Any?) {
        viewModel?.toggleRecordingFromMenuBar()
        panelController?.showPanel()
    }

    @objc private func refreshSessions(_ sender: Any?) {
        guard let viewModel else { return }
        Task { await viewModel.refreshSessions() }
    }

    @objc private func quitApp(_ sender: Any?) {
        NSApp.terminate(nil)
    }

    /// The SwiftUI app lifecycle used to supply the main menu. Without it the
    /// app would have no Cmd+Q, and the composer's TextEditor would lose
    /// Cmd+C / Cmd+V / Cmd+Z, which reach it only through Edit menu items.
    private func installMainMenu() {
        let mainMenu = NSMenu()

        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Hide Khef Voice", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(
            withTitle: "Hide Others",
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h"
        )
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit Khef Voice", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let appItem = NSMenuItem()
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let editItem = NSMenuItem()
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        NSApp.mainMenu = mainMenu
    }

    private func installStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.image = NSImage(systemSymbolName: "mic.circle.fill", accessibilityDescription: "Khef Voice")
            button.imagePosition = .imageOnly
            button.toolTip = "Khef Voice (Ctrl+Shift+V)"
        }

        let menu = NSMenu()
        menu.addItem(withTitle: "Show Voice Panel", action: #selector(togglePanel(_:)), keyEquivalent: "")
        menu.addItem(withTitle: "Start / Stop Recording", action: #selector(toggleRecording(_:)), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "Refresh Sessions", action: #selector(refreshSessions(_:)), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "Quit", action: #selector(quitApp(_:)), keyEquivalent: "q")
        menu.items.forEach { $0.target = self }
        item.menu = menu
        statusItem = item
    }

    private func installHotKey() {
        let controller = HotKeyController { [weak self] in
            self?.toggleRecording(nil)
        }
        controller.registerDefaultHotKey()
        hotKeyController = controller
    }
}
