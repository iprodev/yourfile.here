#ifndef RUNNER_FLUTTER_WINDOW_H_
#define RUNNER_FLUTTER_WINDOW_H_

#include <flutter/dart_project.h>
#include <flutter/encodable_value.h>
#include <flutter/flutter_view_controller.h>
#include <flutter/method_channel.h>
#include <flutter/method_result.h>

#include <memory>
#include <mutex>

#include "hotspot.h"
#include "win32_window.h"

// A window that hosts a Flutter view, and does what the interface asks of
// Windows through the "app.yourfile.here/device" channel (lib/src/device.dart):
// hotspot / hotspotStop, a Wi-Fi network of this computer's own for another
// device to join (hotspot.h).
class FlutterWindow : public Win32Window {
 public:
  // Creates a new FlutterWindow hosting a Flutter view running |project|.
  explicit FlutterWindow(const flutter::DartProject& project);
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

  std::unique_ptr<flutter::MethodChannel<flutter::EncodableValue>>
      device_channel_;
  std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>>
      hotspot_asked_;
  std::shared_ptr<HotspotNews> hotspot_news_ = std::make_shared<HotspotNews>();
  Hotspot hotspot_;
};

#endif  // RUNNER_FLUTTER_WINDOW_H_
