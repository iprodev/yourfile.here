import 'package:material_ui/material_ui.dart';

import 'src/app.dart';
import 'src/backend.dart';
import 'src/device.dart';
import 'src/i18n.dart';
import 'src/rust/frb_generated.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await RustLib.init();
  final device = Device();
  // The language the person chose, or the device's when the app has it.
  final chosen = await device.chosenLanguage();
  await i18n.setLanguage(chosen ?? detectLanguage(WidgetsBinding.instance.platformDispatcher.locales));
  runApp(YourfileApp(backend: const CoreBackend(), device: device));
}
