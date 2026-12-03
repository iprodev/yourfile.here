import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)

    // What the interface asks of macOS, and files dragged onto the window
    // (AppDelegate.swift).
    (NSApp.delegate as? AppDelegate)?.attach(window: self, controller: flutterViewController)

    super.awakeFromNib()
  }
}
