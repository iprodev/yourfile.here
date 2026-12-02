#include "hotspot.h"

#include <windows.h>

#include <combaseapi.h>

#include <winrt/Windows.Devices.Enumeration.h>
#include <winrt/Windows.Devices.WiFiDirect.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Security.Credentials.h>

#include <chrono>
#include <mutex>
#include <random>
#include <thread>
#include <utility>
#include <vector>

namespace {

using winrt::Windows::Devices::WiFiDirect::WiFiDirectAdvertisementPublisher;
using winrt::Windows::Devices::WiFiDirect::WiFiDirectAdvertisementPublisherStatus;
using winrt::Windows::Devices::WiFiDirect::
    WiFiDirectAdvertisementPublisherStatusChangedEventArgs;
using winrt::Windows::Devices::WiFiDirect::WiFiDirectConnectionListener;
using winrt::Windows::Devices::WiFiDirect::
    WiFiDirectConnectionRequestedEventArgs;
using winrt::Windows::Devices::WiFiDirect::WiFiDirectDevice;

// How long a start may take before it counts as not made.
constexpr auto kStartWithin = std::chrono::seconds(20);

// |length| characters of |alphabet|, picked by the system's random numbers.
std::wstring Random(const wchar_t* alphabet, size_t length) {
  const size_t letters = wcslen(alphabet);
  std::random_device device;
  std::uniform_int_distribution<size_t> pick(0, letters - 1);
  std::wstring text;
  for (size_t i = 0; i < length; i++) {
    text.push_back(alphabet[pick(device)]);
  }
  return text;
}

// What a network is made of, to let go of together.
struct Parts {
  WiFiDirectAdvertisementPublisher publisher{nullptr};
  WiFiDirectConnectionListener listener{nullptr};
  winrt::event_token status{};
  winrt::event_token requested{};
  // The devices that joined: each stays connected while its object is kept.
  std::vector<WiFiDirectDevice> joined;
};

// Ends a network. Not on the window's thread: these calls may wait.
void LetGo(Parts parts) {
  try {
    if (parts.listener) {
      parts.listener.ConnectionRequested(parts.requested);
    }
  } catch (...) {
  }
  try {
    if (parts.publisher) {
      parts.publisher.StatusChanged(parts.status);
      parts.publisher.Stop();
    }
  } catch (...) {
  }
  for (auto& device : parts.joined) {
    try {
      device.Close();
    } catch (...) {
    }
  }
}

}  // namespace

struct Hotspot::State {
  std::mutex lock;
  // Each Start and each Stop is a new turn: what an earlier one's callbacks
  // still have to say is no longer wanted.
  int turn = 0;
  bool answered = false;
  bool made = false;
  Parts parts;
  CO_MTA_USAGE_COOKIE apartment = nullptr;
};

Hotspot::Hotspot() : state_(std::make_shared<State>()) {
  // The threads this works on, and the system's that call back, are in the
  // process's multithreaded apartment: this keeps one there (the window's
  // own thread has an apartment to itself).
  ::CoIncrementMTAUsage(&state_->apartment);
}

Hotspot::~Hotspot() {
  Stop();
  // The apartment stays for whatever thread is still letting a network go:
  // the process is closing when a window's hotspot is destroyed.
}

void Hotspot::Start(std::function<void(Network)> started,
                    std::function<void()> ended) {
  Stop();
  auto state = state_;
  int turn = 0;
  {
    std::lock_guard<std::mutex> guard(state->lock);
    turn = ++state->turn;
    state->answered = false;
    state->made = false;
  }

  // Says how the start went, once, unless a later Start or a Stop came first.
  auto answer = [state, turn, started = std::move(started)](Network network) {
    {
      std::lock_guard<std::mutex> guard(state->lock);
      if (state->turn != turn || state->answered) {
        return;
      }
      state->answered = true;
      state->made = network.made;
    }
    started(std::move(network));
  };

  // A start that never says how it went wasn't made.
  std::thread([state, turn, answer]() {
    std::this_thread::sleep_for(kStartWithin);
    Parts stale;
    {
      std::lock_guard<std::mutex> guard(state->lock);
      if (state->turn != turn || state->answered) {
        return;
      }
      stale = std::move(state->parts);
      state->parts = Parts{};
    }
    answer(Network{});
    LetGo(std::move(stale));
  }).detach();

  std::thread([state, turn, answer, ended = std::move(ended)]() {
    Parts parts;
    try {
      // A name and a password of its own making: the name says whose it is,
      // the password has no letters that read alike.
      const std::wstring name = L"yourfile-" + Random(L"0123456789", 4);
      const std::wstring password =
          Random(L"abcdefghjkmnpqrstuvwxyz23456789", 10);
      Network network;
      network.made = true;
      network.name = winrt::to_string(name);
      network.password = winrt::to_string(password);

      parts.publisher = WiFiDirectAdvertisementPublisher();
      auto advertisement = parts.publisher.Advertisement();
      advertisement.IsAutonomousGroupOwnerEnabled(true);
      auto legacy = advertisement.LegacySettings();
      legacy.IsEnabled(true);
      legacy.Ssid(name);
      winrt::Windows::Security::Credentials::PasswordCredential credential;
      credential.Password(password);
      legacy.Passphrase(credential);

      // A device that joins asks to connect; it's taken in, and kept.
      parts.listener = WiFiDirectConnectionListener();
      parts.requested = parts.listener.ConnectionRequested(
          [state, turn](WiFiDirectConnectionListener const&,
                        WiFiDirectConnectionRequestedEventArgs const& asked) {
            try {
              auto request = asked.GetConnectionRequest();
              auto device = WiFiDirectDevice::FromIdAsync(
                                request.DeviceInformation().Id())
                                .get();
              if (!device) {
                return;
              }
              std::lock_guard<std::mutex> guard(state->lock);
              if (state->turn == turn) {
                state->parts.joined.push_back(device);
              }
            } catch (...) {
            }
          });

      parts.status = parts.publisher.StatusChanged(
          [state, turn, answer, ended, network](
              WiFiDirectAdvertisementPublisher const&,
              WiFiDirectAdvertisementPublisherStatusChangedEventArgs const&
                  changed) {
            try {
              const auto now = changed.Status();
              if (now == WiFiDirectAdvertisementPublisherStatus::Started) {
                answer(network);
              } else if (now ==
                             WiFiDirectAdvertisementPublisherStatus::Aborted ||
                         now ==
                             WiFiDirectAdvertisementPublisherStatus::Stopped) {
                bool was_made = false;
                {
                  std::lock_guard<std::mutex> guard(state->lock);
                  if (state->turn != turn) {
                    return;
                  }
                  was_made = state->made;
                  state->made = false;
                }
                if (was_made) {
                  ended();
                } else {
                  answer(Network{});
                }
              }
            } catch (...) {
            }
          });

      auto publisher = parts.publisher;
      {
        std::lock_guard<std::mutex> guard(state->lock);
        if (state->turn != turn) {
          // Stopped meanwhile: nothing is started.
          return;
        }
        state->parts = std::move(parts);
      }
      publisher.Start();
    } catch (...) {
      // No Wi-Fi Direct on this computer, or it's off.
      Parts stale;
      {
        std::lock_guard<std::mutex> guard(state->lock);
        if (state->turn == turn) {
          stale = std::move(state->parts);
          state->parts = Parts{};
        }
      }
      answer(Network{});
      LetGo(std::move(stale));
    }
  }).detach();
}

void Hotspot::Stop() {
  Parts parts;
  {
    std::lock_guard<std::mutex> guard(state_->lock);
    state_->turn++;
    state_->made = false;
    parts = std::move(state_->parts);
    state_->parts = Parts{};
  }
  if (!parts.publisher && !parts.listener && parts.joined.empty()) {
    return;
  }
  std::thread([stale = std::move(parts)]() mutable {
    LetGo(std::move(stale));
  }).detach();
}
