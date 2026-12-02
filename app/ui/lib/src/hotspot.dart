/// A Wi-Fi network this phone makes for another device to join, when the two
/// share none (Connect offline): whether there is one, and its name and
/// password. One for as long as the app is open; the pages listen to it.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'device.dart';

class Hotspot extends ChangeNotifier {
  Hotspot(this._device) {
    _ended = _device.hotspotEnded.listen((_) {
      if (network == null) return;
      network = null;
      notifyListeners();
    });
  }

  final Device _device;
  StreamSubscription<void>? _ended;

  /// The network, while there is one.
  WifiNetwork? network;
  bool starting = false;

  /// Why the last try made none.
  HotspotProblem? problem;

  Future<void> start() async {
    if (starting || network != null) return;
    starting = true;
    problem = null;
    notifyListeners();
    try {
      network = await _device.startHotspot();
    } on HotspotProblem catch (why) {
      problem = why;
    }
    starting = false;
    notifyListeners();
  }

  Future<void> stop() async {
    network = null;
    problem = null;
    notifyListeners();
    await _device.stopHotspot();
  }

  @override
  void dispose() {
    _ended?.cancel();
    if (network != null) _device.stopHotspot();
    super.dispose();
  }
}
