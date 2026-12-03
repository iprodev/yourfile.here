#include "flutter_window.h"

#include <flutter/standard_method_codec.h>
#include <shellapi.h>

#include <cstring>
#include <optional>
#include <string>
#include <utility>

#include "flutter/generated_plugin_registrant.h"
#include "resource.h"
#include "utils.h"

namespace {

// The hotspot's threads tell the window's own with these.
constexpr UINT kHotspotStarted = WM_APP + 0x59;
constexpr UINT kHotspotEnded = WM_APP + 0x5a;
// What the notification area icon tells the window.
constexpr UINT kTrayMessage = WM_APP + 0x5b;
// The app ends, after whatever asked for it has had its answer.
constexpr UINT kQuitMessage = WM_APP + 0x5c;
constexpr UINT kTrayId = 1;
constexpr UINT kOpenCommand = 1;
constexpr UINT kQuitCommand = 2;
// Explorer busy, or not there yet: the icon is tried again, every few
// seconds for a while.
constexpr UINT_PTR kTrayTimer = 1;
constexpr UINT kTrayRetryMs = 3000;
constexpr int kTrayTries = 20;

// Where Windows keeps the programs it starts when the person signs in.
constexpr wchar_t kRunKey[] =
    L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
constexpr wchar_t kRunValue[] = L"yourfile.here";

// A coordinate packed into a message's parameter, as Windows packs them.
int LowCoordinate(WPARAM value) {
  return static_cast<int>(static_cast<short>(LOWORD(value)));
}

int HighCoordinate(WPARAM value) {
  return static_cast<int>(static_cast<short>(HIWORD(value)));
}

flutter::EncodableValue NoHotspot() {
  return flutter::EncodableValue(flutter::EncodableMap{
      {flutter::EncodableValue("problem"),
       flutter::EncodableValue("unavailable")},
  });
}

std::wstring Utf16FromUtf8(const std::string& text) {
  if (text.empty()) {
    return std::wstring();
  }
  const int length = ::MultiByteToWideChar(
      CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (length <= 0) {
    return std::wstring();
  }
  std::wstring wide(static_cast<size_t>(length), L'\0');
  ::MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
                        wide.data(), length);
  return wide;
}

// An argument of a method call: a map's value by its name, if there's one.
const flutter::EncodableValue* Argument(
    const flutter::EncodableValue* arguments, const char* name) {
  const auto* map = std::get_if<flutter::EncodableMap>(arguments);
  if (map == nullptr) {
    return nullptr;
  }
  const auto found = map->find(flutter::EncodableValue(name));
  return found == map->end() ? nullptr : &found->second;
}

std::wstring TextArgument(const flutter::EncodableValue* arguments,
                          const char* name) {
  const auto* text = std::get_if<std::string>(Argument(arguments, name));
  return text == nullptr ? std::wstring() : Utf16FromUtf8(*text);
}

bool FlagArgument(const flutter::EncodableValue* arguments, const char* name) {
  const auto* on = std::get_if<bool>(Argument(arguments, name));
  return on != nullptr && *on;
}

flutter::EncodableValue PathsValue(const std::vector<std::string>& paths) {
  flutter::EncodableList list;
  for (const auto& path : paths) {
    list.push_back(flutter::EncodableValue(path));
  }
  return flutter::EncodableValue(flutter::EncodableMap{
      {flutter::EncodableValue("paths"), flutter::EncodableValue(list)},
  });
}

bool StartsWithWindows() {
  DWORD size = 0;
  return ::RegGetValueW(HKEY_CURRENT_USER, kRunKey, kRunValue, RRF_RT_REG_SZ,
                        nullptr, nullptr, &size) == ERROR_SUCCESS;
}

// The app starts when the person signs in (hidden: it goes on in the
// notification area), or no longer does. The uninstaller takes the entry
// away too (installer.iss).
void StartWithWindows(bool on) {
  if (!on) {
    ::RegDeleteKeyValueW(HKEY_CURRENT_USER, kRunKey, kRunValue);
    return;
  }
  std::wstring program(MAX_PATH, L'\0');
  for (;;) {
    const DWORD length = ::GetModuleFileNameW(
        nullptr, program.data(), static_cast<DWORD>(program.size()));
    if (length == 0) {
      return;
    }
    if (length < program.size()) {
      program.resize(length);
      break;
    }
    if (program.size() >= 32768) {
      return;
    }
    program.resize(program.size() * 2);
  }
  const std::wstring command = L"\"" + program + L"\" --hidden";
  ::RegSetKeyValueW(HKEY_CURRENT_USER, kRunKey, kRunValue, REG_SZ,
                    command.c_str(),
                    static_cast<DWORD>((command.size() + 1) * sizeof(wchar_t)));
}

}  // namespace

FlutterWindow::FlutterWindow(const flutter::DartProject& project, bool hidden)
    : project_(project), hidden_(hidden) {}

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

  taskbar_created_ = ::RegisterWindowMessageW(L"TaskbarCreated");
  // Run as an administrator, it still hears Explorer's, which isn't.
  ::ChangeWindowMessageFilterEx(GetHandle(), taskbar_created_, MSGFLT_ALLOW,
                                nullptr);

  // Files dragged onto the window are files to send.
  drop_ = new FileDrop(
      [this](std::vector<std::string> paths) { HandIn(std::move(paths)); });
  if (::RegisterDragDrop(flutter_controller_->view()->GetNativeWindow(),
                         drop_) != S_OK) {
    drop_->Release();
    drop_ = nullptr;
  }

  device_channel_ =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          flutter_controller_->engine()->messenger(),
          "app.yourfile.here/device",
          &flutter::StandardMethodCodec::GetInstance());
  device_channel_->SetMethodCallHandler(
      [this](const flutter::MethodCall<flutter::EncodableValue>& call,
             std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>>
                 result) {
        const std::string& method = call.method_name();
        if (method == "hotspot") {
          StartHotspot(std::move(result));
        } else if (method == "hotspotStop") {
          hotspot_.Stop();
          result->Success();
        } else if (method == "opening") {
          listening_ = true;
          std::vector<std::string> handed;
          handed.swap(pending_);
          result->Success(PathsValue(handed));
        } else if (method == "background") {
          SetBackground(call.arguments());
          result->Success();
        } else if (method == "startsWithSystem") {
          result->Success(flutter::EncodableValue(StartsWithWindows()));
        } else if (method == "startWithSystem") {
          StartWithWindows(FlagArgument(call.arguments(), "on"));
          result->Success(flutter::EncodableValue(StartsWithWindows()));
        } else if (method == "onTop") {
          ::SetWindowPos(GetHandle(),
                         FlagArgument(call.arguments(), "on") ? HWND_TOPMOST
                                                              : HWND_NOTOPMOST,
                         0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
          result->Success();
        } else if (method == "attention") {
          Attention();
          result->Success();
        } else if (method == "show") {
          Reveal();
          result->Success();
        } else if (method == "quit") {
          result->Success();
          ::PostMessage(GetHandle(), kQuitMessage, 0, 0);
        } else {
          result->NotImplemented();
        }
      });

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    // Started with the computer: it stays in the background until opened.
    if (!hidden_) {
      this->Show();
    }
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

void FlutterWindow::HandIn(std::vector<std::string> paths) {
  if (paths.empty()) {
    return;
  }
  if (!listening_ || !device_channel_) {
    pending_.insert(pending_.end(), paths.begin(), paths.end());
    return;
  }
  device_channel_->InvokeMethod(
      "incoming", std::make_unique<flutter::EncodableValue>(PathsValue(paths)));
}

// Whether closing the window leaves the app running, with the words the
// icon shows in the app's language.
void FlutterWindow::SetBackground(const flutter::EncodableValue* arguments) {
  background_ = FlagArgument(arguments, "on");
  tip_ = TextArgument(arguments, "tip");
  open_label_ = TextArgument(arguments, "open");
  quit_label_ = TextArgument(arguments, "quit");
  note_ = TextArgument(arguments, "note");
  SetTray(background_);
  // Started hidden with nothing left to open it again from: it shows.
  if (!background_ && hidden_) {
    Reveal();
  }
}

void FlutterWindow::SetTray(bool on) {
  NOTIFYICONDATAW icon{};
  icon.cbSize = sizeof(icon);
  icon.hWnd = GetHandle();
  icon.uID = kTrayId;
  if (!on) {
    if (tray_ && icon.hWnd != nullptr) {
      ::Shell_NotifyIconW(NIM_DELETE, &icon);
    }
    if (icon.hWnd != nullptr) {
      ::KillTimer(icon.hWnd, kTrayTimer);
    }
    tray_ = false;
    tray_tries_ = 0;
    return;
  }
  if (icon.hWnd == nullptr) {
    return;
  }
  if (tray_icon_ == nullptr) {
    tray_icon_ = static_cast<HICON>(::LoadImageW(
        ::GetModuleHandle(nullptr), MAKEINTRESOURCEW(IDI_APP_ICON), IMAGE_ICON,
        ::GetSystemMetrics(SM_CXSMICON), ::GetSystemMetrics(SM_CYSMICON),
        LR_DEFAULTCOLOR));
  }
  icon.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_SHOWTIP;
  icon.uCallbackMessage = kTrayMessage;
  icon.hIcon = tray_icon_;
  wcsncpy_s(icon.szTip, tip_.empty() ? L"yourfile.here" : tip_.c_str(),
            _TRUNCATE);
  if (tray_) {
    ::Shell_NotifyIconW(NIM_MODIFY, &icon);
    return;
  }
  if (!::Shell_NotifyIconW(NIM_ADD, &icon)) {
    if (tray_tries_ < kTrayTries) {
      tray_tries_++;
      ::SetTimer(icon.hWnd, kTrayTimer, kTrayRetryMs, nullptr);
    }
    return;
  }
  icon.uVersion = NOTIFYICON_VERSION_4;
  ::Shell_NotifyIconW(NIM_SETVERSION, &icon);
  tray_ = true;
  tray_tries_ = 0;
}

void FlutterWindow::TrayMenu(int x, int y) {
  HMENU menu = ::CreatePopupMenu();
  if (menu == nullptr) {
    return;
  }
  ::AppendMenuW(menu, MF_STRING, kOpenCommand,
                open_label_.empty() ? L"Open" : open_label_.c_str());
  ::AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  ::AppendMenuW(menu, MF_STRING, kQuitCommand,
                quit_label_.empty() ? L"Quit" : quit_label_.c_str());
  ::SetMenuDefaultItem(menu, kOpenCommand, FALSE);
  const HWND window = GetHandle();
  // So that the menu goes away when the person clicks somewhere else.
  ::SetForegroundWindow(window);
  const UINT align = ::GetSystemMetrics(SM_MENUDROPALIGNMENT) != 0
                         ? TPM_RIGHTALIGN
                         : TPM_LEFTALIGN;
  const auto chosen = static_cast<UINT>(::TrackPopupMenuEx(
      menu, align | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON | TPM_RETURNCMD |
                TPM_NONOTIFY,
      x, y, window, nullptr));
  ::DestroyMenu(menu);
  ::PostMessage(window, WM_NULL, 0, 0);
  if (chosen == kOpenCommand) {
    Reveal();
  } else if (chosen == kQuitCommand) {
    ::PostMessage(window, kQuitMessage, 0, 0);
  }
}

void FlutterWindow::Balloon(const std::wstring& text) {
  if (!tray_ || text.empty()) {
    return;
  }
  NOTIFYICONDATAW icon{};
  icon.cbSize = sizeof(icon);
  icon.hWnd = GetHandle();
  icon.uID = kTrayId;
  icon.uFlags = NIF_INFO;
  icon.dwInfoFlags = NIIF_INFO;
  wcsncpy_s(icon.szInfoTitle, L"yourfile.here", _TRUNCATE);
  wcsncpy_s(icon.szInfo, text.c_str(), _TRUNCATE);
  ::Shell_NotifyIconW(NIM_MODIFY, &icon);
}

void FlutterWindow::Reveal() {
  const HWND window = GetHandle();
  if (window == nullptr) {
    return;
  }
  hidden_ = false;
  ::ShowWindow(window, ::IsIconic(window) ? SW_RESTORE : SW_SHOW);
  ::SetForegroundWindow(window);
}

void FlutterWindow::Attention() {
  const HWND window = GetHandle();
  if (window == nullptr) {
    return;
  }
  hidden_ = false;
  if (!::IsWindowVisible(window) || ::IsIconic(window)) {
    ::ShowWindow(window, SW_SHOWNOACTIVATE);
  }
  if (::GetForegroundWindow() != window) {
    FLASHWINFO flash{};
    flash.cbSize = sizeof(flash);
    flash.hwnd = window;
    flash.dwFlags = FLASHW_TRAY | FLASHW_TIMERNOFG;
    ::FlashWindowEx(&flash);
  }
}

void FlutterWindow::Quit() {
  quitting_ = true;
  const HWND window = GetHandle();
  if (window != nullptr) {
    // WM_DESTROY follows, and the app ends with the window (main.cpp).
    ::DestroyWindow(window);
  }
}

void FlutterWindow::OnDestroy() {
  hotspot_.Stop();
  hotspot_asked_ = nullptr;
  device_channel_ = nullptr;
  if (tray_icon_ != nullptr) {
    ::DestroyIcon(tray_icon_);
    tray_icon_ = nullptr;
  }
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

  // Explorer started again, or only now (the app started with Windows
  // before it): its notification area is new, without the icon.
  if (taskbar_created_ != 0 && message == taskbar_created_) {
    tray_ = false;
    tray_tries_ = 0;
    if (background_) {
      SetTray(true);
    }
    return 0;
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
    case WM_CLOSE:
      // In the background, closing the window only hides it. The icon in
      // the notification area opens it again or quits, and so does starting
      // the app again (main.cpp hands over to this copy), which is the way
      // back where there's no notification area.
      if (background_ && !quitting_) {
        ::ShowWindow(hwnd, SW_HIDE);
        if (tray_ && !note_.empty()) {
          Balloon(note_);
          note_.clear();
          if (device_channel_) {
            device_channel_->InvokeMethod("noted", nullptr);
          }
        }
        return 0;
      }
      break;
    case WM_TIMER:
      if (wparam == kTrayTimer) {
        ::KillTimer(hwnd, kTrayTimer);
        if (background_ && !tray_) {
          SetTray(true);
        }
        return 0;
      }
      break;
    case WM_ENDSESSION:
      // Windows signs out or shuts down, or the setup program replaces the
      // app (Restart Manager): it ends now, background or not.
      if (wparam) {
        Quit();
      }
      return 0;
    case WM_DESTROY:
      // While the window is still there to say which icon is going.
      SetTray(false);
      if (drop_ != nullptr) {
        if (flutter_controller_ && flutter_controller_->view()) {
          ::RevokeDragDrop(flutter_controller_->view()->GetNativeWindow());
        }
        drop_->Release();
        drop_ = nullptr;
      }
      break;
    case WM_COPYDATA: {
      // A second copy of the app handed over its command line (main.cpp).
      const auto* data = reinterpret_cast<const COPYDATASTRUCT*>(lparam);
      if (data == nullptr || data->dwData != kHandOver) {
        break;
      }
      std::vector<std::string> arguments;
      const char* at = static_cast<const char*>(data->lpData);
      const char* end = at == nullptr ? nullptr : at + data->cbData;
      while (at != nullptr && at < end) {
        const auto* zero = static_cast<const char*>(
            std::memchr(at, '\0', static_cast<size_t>(end - at)));
        if (zero == nullptr) {
          break;
        }
        arguments.emplace_back(at, zero);
        at = zero + 1;
      }
      bool hidden = false;
      std::vector<std::string> paths;
      for (auto& argument : arguments) {
        if (argument == "--hidden") {
          hidden = true;
        } else if (!argument.empty() && argument[0] != '-') {
          paths.push_back(std::move(argument));
        }
      }
      // Started again by the person: the window comes up. Started with the
      // computer while already running: nothing changes.
      if (!hidden || !paths.empty()) {
        Reveal();
      }
      HandIn(std::move(paths));
      return TRUE;
    }
    case kTrayMessage:
      switch (LOWORD(lparam)) {
        case NIN_SELECT:
        case NIN_KEYSELECT:
        case WM_LBUTTONDBLCLK:
          Reveal();
          break;
        case WM_CONTEXTMENU:
          TrayMenu(LowCoordinate(wparam), HighCoordinate(wparam));
          break;
      }
      return 0;
    case kQuitMessage:
      Quit();
      return 0;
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
