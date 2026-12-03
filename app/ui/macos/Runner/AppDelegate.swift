import Cocoa
import FlutterMacOS

/// The app, and what the interface asks of macOS through the
/// "app.yourfile.here/device" channel (lib/src/device.dart):
/// - opening / incoming: files to send that the app is handed: opened with
///   it in Finder, dropped on its Dock icon, sent from the Services menu
///   ("Send with yourfile.here"), or dragged onto its window (DropView).
/// - background: closing the window leaves the app running, to receive, with
///   an icon in the menu bar that opens it again or quits it.
/// - onTop: the window floats above the others.
/// - attention: something arrived; the window comes forward without taking
///   the focus, and the Dock icon bounces once.
/// - show, quit.
@main
class AppDelegate: FlutterAppDelegate {
  private var window: NSWindow?
  private var channel: FlutterMethodChannel?
  // Whether the interface has asked for what the app was handed (after which
  // what comes is passed on as it comes), and what it hasn't had yet.
  private var listening = false
  private var pending: [String] = []
  private var background = false
  private var statusItem: NSStatusItem?
  private var openLabel = "Open yourfile.here"
  private var quitLabel = "Quit yourfile.here"
  // Started with the computer (a LaunchAgent the app writes): in the
  // background until it's opened.
  private var hidden = CommandLine.arguments.contains("--hidden")

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return !background
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }

  override func applicationDidFinishLaunching(_ notification: Notification) {
    if window == nil, let main = mainFlutterWindow,
      let controller = main.contentViewController as? FlutterViewController
    {
      attach(window: main, controller: controller)
    }
    NSApp.servicesProvider = self
    // The window isn't shown by itself (MainMenu.xib): only when the app
    // wasn't started in the background.
    if !hidden {
      window?.makeKeyAndOrderFront(nil)
    }
  }

  // The Dock icon clicked while the window is closed: it opens again.
  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag {
      reveal()
    }
    return true
  }

  // Opened with the app in Finder, or dropped on its Dock icon.
  override func application(_ application: NSApplication, open urls: [URL]) {
    let paths = urls.filter { $0.isFileURL }.map { $0.path }
    if paths.isEmpty {
      super.application(application, open: urls)
      return
    }
    reveal()
    hand(paths)
  }

  /// The Services menu's "Send with yourfile.here" (Info.plist's NSServices).
  @objc func sendFiles(
    _ pasteboard: NSPasteboard, userData: String?, error: AutoreleasingUnsafeMutablePointer<NSString?>
  ) {
    let urls =
      pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    let paths = urls.map { $0.path }
    guard !paths.isEmpty else { return }
    reveal()
    hand(paths)
  }

  /// The window and its Flutter view: the channel, and files dragged onto it.
  func attach(window: NSWindow, controller: FlutterViewController) {
    self.window = window
    let channel = FlutterMethodChannel(
      name: "app.yourfile.here/device", binaryMessenger: controller.engine.binaryMessenger)
    channel.setMethodCallHandler { [weak self] call, result in
      self?.handle(call, result: result)
    }
    self.channel = channel
    let drop = DropView(frame: controller.view.bounds)
    drop.autoresizingMask = [.width, .height]
    drop.dropped = { [weak self] paths in self?.hand(paths) }
    controller.view.addSubview(drop)
  }

  private func handle(_ call: FlutterMethodCall, result: FlutterResult) {
    let arguments = call.arguments as? [String: Any] ?? [:]
    switch call.method {
    case "opening":
      listening = true
      let handed = pending
      pending = []
      result(["paths": handed])
    case "background":
      background = arguments["on"] as? Bool ?? false
      openLabel = arguments["open"] as? String ?? openLabel
      quitLabel = arguments["quit"] as? String ?? quitLabel
      setStatusItem(background)
      // Started hidden with nothing left to open it again from: it shows.
      if !background && hidden {
        reveal()
      }
      result(nil)
    case "onTop":
      window?.level = (arguments["on"] as? Bool ?? false) ? .floating : .normal
      result(nil)
    case "attention":
      attention()
      result(nil)
    case "show":
      reveal()
      result(nil)
    case "quit":
      result(nil)
      DispatchQueue.main.async { NSApp.terminate(nil) }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  /// Files to send, for the interface: kept until it asks (opening).
  private func hand(_ paths: [String]) {
    guard !paths.isEmpty else { return }
    if listening, let channel = channel {
      channel.invokeMethod("incoming", arguments: ["paths": paths])
    } else {
      pending.append(contentsOf: paths)
    }
  }

  private func reveal() {
    hidden = false
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
  }

  private func attention() {
    hidden = false
    if let window = window, !window.isVisible || window.isMiniaturized {
      if window.isMiniaturized {
        window.deminiaturize(nil)
      }
      window.orderFront(nil)
    }
    NSApp.requestUserAttention(.informationalRequest)
  }

  private func setStatusItem(_ on: Bool) {
    guard on else {
      if let item = statusItem {
        NSStatusBar.system.removeStatusItem(item)
      }
      statusItem = nil
      return
    }
    let item = statusItem ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let button = item.button {
      let image = NSImage(
        systemSymbolName: "dot.radiowaves.left.and.right", accessibilityDescription: "yourfile.here")
      image?.isTemplate = true
      button.image = image
      button.toolTip = "yourfile.here"
    }
    let menu = NSMenu()
    let open = NSMenuItem(title: openLabel, action: #selector(openFromMenu), keyEquivalent: "")
    open.target = self
    menu.addItem(open)
    menu.addItem(NSMenuItem.separator())
    let quit = NSMenuItem(title: quitLabel, action: #selector(quitFromMenu), keyEquivalent: "")
    quit.target = self
    menu.addItem(quit)
    item.menu = menu
    statusItem = item
  }

  @objc private func openFromMenu() {
    reveal()
  }

  @objc private func quitFromMenu() {
    NSApp.terminate(nil)
  }
}

/// Files dragged onto the window: their paths go to `dropped`. It lies over
/// the Flutter view; what it doesn't take (clicks, the pointer) goes on to it.
final class DropView: NSView {
  var dropped: (([String]) -> Void)?

  override init(frame: NSRect) {
    super.init(frame: frame)
    registerForDraggedTypes([.fileURL])
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    registerForDraggedTypes([.fileURL])
  }

  private func files(_ info: NSDraggingInfo) -> [URL] {
    return info.draggingPasteboard.readObjects(
      forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
  }

  override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
    return files(sender).isEmpty ? [] : .copy
  }

  override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
    return files(sender).isEmpty ? [] : .copy
  }

  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    let paths = files(sender).map { $0.path }
    guard !paths.isEmpty else { return false }
    dropped?(paths)
    return true
  }
}
