#include "flutter_window.h"

#include <flutter/standard_method_codec.h>

#include <optional>
#include <string>
#include <utility>

#include "flutter/generated_plugin_registrant.h"

namespace {

// The hotspot's threads tell the window's own with these.
constexpr UINT kHotspotStarted = WM_APP + 0x59;
constexpr UINT kHotspotEnded = WM_APP + 0x5a;

flutter::EncodableValue NoHotspot() {
  return flutter::EncodableValue(flutter::EncodableMap{
      {flutter::EncodableValue("problem"),
       flutter::EncodableValue("unavailable")},
  });
}

}  // namespace

FlutterWindow::FlutterWindow(const flutter::DartProject& project)
    : project_(project) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());
  SetChildContent(flutter_controller_->view()->GetNativeWindow());

  device_channel_ =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          flutter_controller_->engine()->messenger(),
          "app.yourfile.here/device",
          &flutter::StandardMethodCodec::GetInstance());
  device_channel_->SetMethodCallHandler(
      [this](const flutter::MethodCall<flutter::EncodableValue>& call,
             std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>>
                 result) {
        if (call.method_name() == "hotspot") {
          StartHotspot(std::move(result));
        } else if (call.method_name() == "hotspotStop") {
          hotspot_.Stop();
          result->Success();
        } else {
          result->NotImplemented();
        }
      });

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    this->Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

// Makes the network on other threads; they leave what came of it in
// hotspot_news_ and post the window a message, and the answer to the
// interface is given from the window's own thread (MessageHandler).
void FlutterWindow::StartHotspot(
    std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>> result) {
  if (hotspot_asked_) {
    result->Success(NoHotspot());
    return;
  }
  hotspot_asked_ = std::move(result);
  const HWND window = GetHandle();
  auto news = hotspot_news_;
  hotspot_.Start(
      [window, news](Hotspot::Network network) {
        {
          std::lock_guard<std::mutex> guard(news->lock);
          news->network = std::move(network);
        }
        ::PostMessage(window, kHotspotStarted, 0, 0);
      },
      [window]() { ::PostMessage(window, kHotspotEnded, 0, 0); });
}

void FlutterWindow::OnDestroy() {
  hotspot_.Stop();
  hotspot_asked_ = nullptr;
  device_channel_ = nullptr;
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
    case kHotspotStarted:
      if (hotspot_asked_) {
        Hotspot::Network network;
        {
          std::lock_guard<std::mutex> guard(hotspot_news_->lock);
          network = hotspot_news_->network;
        }
        auto asked = std::move(hotspot_asked_);
        if (network.made) {
          asked->Success(flutter::EncodableValue(flutter::EncodableMap{
              {flutter::EncodableValue("name"),
               flutter::EncodableValue(network.name)},
              {flutter::EncodableValue("password"),
               flutter::EncodableValue(network.password)},
          }));
        } else {
          asked->Success(NoHotspot());
        }
      }
      return 0;
    case kHotspotEnded:
      if (device_channel_) {
        device_channel_->InvokeMethod("hotspotEnded", nullptr);
      }
      return 0;
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}
