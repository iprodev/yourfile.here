#ifndef RUNNER_HOTSPOT_H_
#define RUNNER_HOTSPOT_H_

#include <functional>
#include <memory>
#include <string>

// A Wi-Fi network of this computer's own for another device to join, with no
// internet behind it (Connect offline, Make a hotspot). It is a Wi-Fi Direct
// group in its "legacy" mode, which other devices see and join as an ordinary
// Wi-Fi network: the WinRT API that took the hosted network's place. It needs
// a Wi-Fi adapter that's on and whose driver does Wi-Fi Direct; where there
// is none, starting says so and nothing else happens.
class Hotspot {
 public:
  struct Network {
    bool made = false;
    // Both UTF-8.
    std::string name;
    std::string password;
  };

  Hotspot();
  ~Hotspot();

  Hotspot(const Hotspot&) = delete;
  Hotspot& operator=(const Hotspot&) = delete;

  // Starts one, off the calling thread. |started| is called once, on another
  // thread, with the network or with made == false. |ended| is called, on
  // another thread too, if a network that was made goes away by itself.
  void Start(std::function<void(Network)> started, std::function<void()> ended);

  // Ends it, or a start under way. Neither function is called after this.
  void Stop();

 private:
  struct State;
  std::shared_ptr<State> state_;
};

#endif  // RUNNER_HOTSPOT_H_
