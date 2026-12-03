#include <flutter/dart_project.h>
#include <flutter/flutter_view_controller.h>
#include <windows.h>

#include <ole2.h>

#include <algorithm>
#include <string>
#include <vector>

#include "flutter_window.h"
#include "utils.h"
#include "win32_window.h"

namespace {

// Hands this copy's command line to the copy that's already running, if its
// window is there yet: it opens its window, and takes the files in it as
// files to send (Send to, Open with).
bool HandOver(const std::vector<std::string>& arguments) {
  const HWND first = ::FindWindowW(kWindowClassName, nullptr);
  if (first == nullptr) {
    return false;
  }
  std::string joined;
  for (const auto& argument : arguments) {
    joined += argument;
    joined.push_back('\0');
  }
  COPYDATASTRUCT data{};
  data.dwData = FlutterWindow::kHandOver;
  data.cbData = static_cast<DWORD>(joined.size());
  data.lpData = joined.empty() ? nullptr : joined.data();
  // This copy was just started by the person, so it may bring a window to
  // the front: it lets the first copy bring its own.
  DWORD process = 0;
  ::GetWindowThreadProcessId(first, &process);
  ::AllowSetForegroundWindow(process);
  DWORD_PTR answer = 0;
  return ::SendMessageTimeoutW(first, WM_COPYDATA, 0,
                               reinterpret_cast<LPARAM>(&data),
                               SMTO_ABORTIFHUNG, 5000, &answer) != 0 &&
         answer == TRUE;
}

}  // namespace

int APIENTRY wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev,
                      _In_ wchar_t *command_line, _In_ int show_command) {
  std::vector<std::string> command_line_arguments = GetCommandLineArguments();

  // One copy runs for each person signed in: another one hands its command
  // line over to it and ends.
  HANDLE single = ::CreateMutexW(nullptr, FALSE, L"Local\\app.yourfile.here");
  if (single != nullptr && ::GetLastError() == ERROR_ALREADY_EXISTS) {
    // The first copy may still be starting: its window comes in a moment.
    bool handed = false;
    for (int tries = 0; tries < 100; tries++) {
      handed = HandOver(command_line_arguments);
      if (handed) {
        break;
      }
      ::Sleep(100);
    }
    ::CloseHandle(single);
    return handed ? EXIT_SUCCESS : EXIT_FAILURE;
  }

  // Attach to console when present (e.g., 'flutter run') or create a
  // new console when running with a debugger.
  if (!::AttachConsole(ATTACH_PARENT_PROCESS) && ::IsDebuggerPresent()) {
    CreateAndAttachConsole();
  }

  // COM for the library and plugins, with OLE for files dragged onto the
  // window (file_drop.h).
  ::OleInitialize(nullptr);

  flutter::DartProject project(L"data");

  // Started with the computer (flutter_window.cpp's StartWithWindows): in the
  // background, its window hidden.
  const bool hidden =
      std::find(command_line_arguments.begin(), command_line_arguments.end(),
                "--hidden") != command_line_arguments.end();

  project.set_dart_entrypoint_arguments(std::move(command_line_arguments));

  FlutterWindow window(project, hidden);
  Win32Window::Point origin(10, 10);
  Win32Window::Size size(480, 860);
  if (!window.Create(L"yourfile.here", origin, size)) {
    ::OleUninitialize();
    if (single != nullptr) {
      ::CloseHandle(single);
    }
    return EXIT_FAILURE;
  }
  window.SetQuitOnClose(true);

  ::MSG msg;
  while (::GetMessage(&msg, nullptr, 0, 0)) {
    ::TranslateMessage(&msg);
    ::DispatchMessage(&msg);
  }

  ::OleUninitialize();
  if (single != nullptr) {
    ::CloseHandle(single);
  }
  return EXIT_SUCCESS;
}
