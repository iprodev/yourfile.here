#ifndef RUNNER_FLUTTER_WINDOW_H_
#define RUNNER_FLUTTER_WINDOW_H_

#include <flutter/dart_project.h>
#include <flutter/encodable_value.h>
#include <flutter/flutter_view_controller.h>
#include <flutter/method_channel.h>
#include <flutter/method_result.h>

#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "file_drop.h"
#include "hotspot.h"
#include "win32_window.h"

// A window that hosts a Flutter view, and does what the interface asks of
// Windows through the "app.yourfile.here/device" channel (lib/src/device.dart):
// - hotspot / hotspotStop: a Wi-Fi network of this computer's own for another
//   device to join (hotspot.h).
// - opening / incoming: files to send that the app is handed: by a second
//   copy of it (Send to, Open with: main.cpp), or dragged onto the window.
// - background: closing the window leaves the app running, to receive, with
//   an icon in the notification area that opens it again or quits it.
// - startsWithSystem / startWithSystem: it starts, hidden, when the person
//   signs in.
// - onTop: the window stays above the others.
// - attention: something arrived; the window shows without taking the focus.
// - show, quit.
class FlutterWindow : public Win32Window {
 public:
  // What a second copy of the app sends the first (WM_COPYDATA's dwData):
  // its command line, each argument in UTF-8 and ended by a zero.
  static constexpr ULONG_PTR kHandOver = 0x5946;

  // Creates a new FlutterWindow hosting a Flutter view running |project|.
  // |hidden|: it isn't shown when it's ready (started with the computer).
  FlutterWindow(const flutter::DartProject& project, bool hidden);
  virtual ~FlutterWindow();

 protected:
  // Win32Window:
  bool OnCreate() override;
  void OnDestroy() override;
  LRESULT MessageHandler(HWND window, UINT const message, WPARAM const wparam,
                         LPARAM const lparam) noexcept override;

 private:
  // The project to run.
  flutter::DartProject project_;

  // The Flutter instance hosted by this window.
  std::unique_ptr<flutter::FlutterViewController> flutter_controller_;

  // What the hotspot's threads leave for the window's own to pass on.
  struct HotspotNews {
    std::mutex lock;
    Hotspot::Network network;
  };

  void StartHotspot(
      std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>> result);

  // Files to send, for the interface: kept until it asks (opening).
  void HandIn(std::vector<std::string> paths);
  void SetBackground(const flutter::EncodableValue* arguments);
  void SetTray(bool on);
  void TrayMenu(int x, int y);
  void Balloon(const std::wstring& text);
  // Shows the window and brings it to the front.
  void Reveal();
  // Shows the window without taking the focus, and flashes it in the taskbar.
  void Attention();
  // Ends the app, whether or not it runs in the background.
  void Quit();

  std::unique_ptr<flutter::MethodChannel<flutter::EncodableValue>>
      device_channel_;
  std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>>
      hotspot_asked_;
  std::shared_ptr<HotspotNews> hotspot_news_ = std::make_shared<HotspotNews>();
  Hotspot hotspot_;

  // Not shown yet, and not to be when it's ready.
  bool hidden_ = false;
  // Closing the window hides it; the app goes on, in the notification area
  // where there is one.
  bool background_ = false;
  bool quitting_ = false;
  bool tray_ = false;
  // Times the icon has been tried again since it last went in.
  int tray_tries_ = 0;
  HICON tray_icon_ = nullptr;
  // Explorer's message when it starts again: the icon is added again.
  UINT taskbar_created_ = 0;
  // The words of the icon's tip and menu, in the app's language, and what
  // the first close says (empty once said).
  std::wstring tip_;
  std::wstring open_label_;
  std::wstring quit_label_;
  std::wstring note_;

  FileDrop* drop_ = nullptr;
  // Whether the interface has asked for what the app was handed (after
  // which what comes is passed on as it comes), and what it hasn't had yet.
  bool listening_ = false;
  std::vector<std::string> pending_;
};

#endif  // RUNNER_FLUTTER_WINDOW_H_
