import 'package:material_ui/material_ui.dart';

import 'src/app.dart';
import 'src/backend.dart';
import 'src/device.dart';
import 'src/i18n.dart';
import 'src/rust/frb_generated.dart';

Future<void> main(List<String> arguments) async {
  WidgetsFlutterBinding.ensureInitialized();
  // On a computer: files to send, and whether it started with the computer.
  Device.arguments = arguments;
  await RustLib.init();
  final device = Device();
  await device.detect();
  // The language the person chose, or the device's when the app has it.
  final chosen = await device.chosenLanguage();
  await i18n.setLanguage(chosen ?? detectLanguage(WidgetsBinding.instance.platformDispatcher.locales));
  appearance.value = themeModeOf(await device.appearance());
  const backend = CoreBackend();
  // This device's own relay, if it has one, for every connection from the start.
  final relay = await device.relay();
  if (relay != null && backend.relayUsable(relay)) backend.useRelay(relay);
  runApp(YourfileApp(backend: backend, device: device));
}
