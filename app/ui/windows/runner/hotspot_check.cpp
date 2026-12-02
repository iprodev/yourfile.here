// Makes a hotspot the way the app does (hotspot.h), says how it went, and
// ends it: "made <name>" where the computer's Wi-Fi can, "none" where it
// can't. Either is a pass; what it's run for is that it ends by itself.
#include <chrono>
#include <condition_variable>
#include <iostream>
#include <mutex>
#include <utility>

#include "hotspot.h"

int main() {
  std::mutex lock;
  std::condition_variable told;
  bool answered = false;
  Hotspot::Network network;

  Hotspot hotspot;
  hotspot.Start(
      [&](Hotspot::Network made) {
        std::lock_guard<std::mutex> guard(lock);
        network = std::move(made);
        answered = true;
        told.notify_all();
      },
      []() {});

  {
    std::unique_lock<std::mutex> guard(lock);
    if (!told.wait_for(guard, std::chrono::seconds(40),
                       [&] { return answered; })) {
      std::cout << "no answer" << std::endl;
      return 1;
    }
  }
  if (network.made) {
    std::cout << "made " << network.name << std::endl;
  } else {
    std::cout << "none" << std::endl;
  }
  hotspot.Stop();
  return 0;
}
