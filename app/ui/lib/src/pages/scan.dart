import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../app.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// The camera, looking for a QR code. Closes with what the first one says,
/// or with what was pasted instead; with nothing if it's left.
class ScanPage extends StatefulWidget {
  const ScanPage({super.key, required this.title, required this.hint});

  final String title;

  /// What to point the camera at.
  final String hint;

  @override
  State<ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<ScanPage> {
  final _camera = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  bool _found = false;

  @override
  void dispose() {
    _camera.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    if (_found) return;
    for (final code in capture.barcodes) {
      final text = code.rawValue;
      if (text != null && text.isNotEmpty) {
        _found = true;
        Navigator.of(context).pop(text);
        return;
      }
    }
  }

  Future<void> _paste() async {
    final text = (await Services.of(context).device.clipboardText())?.trim() ?? '';
    if (!mounted || text.isEmpty) return;
    _found = true;
    Navigator.of(context).pop(text);
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Screen(
      back: true,
      children: [
        Text(widget.title, style: type(26, 800, color: p.ink, spacing: -0.6)),
        const SizedBox(height: 6),
        Text(widget.hint, style: type(15, 500, color: p.inkSoft, height: 1.4)),
        const SizedBox(height: 18),
        ClipRRect(
          borderRadius: BorderRadius.circular(28),
          child: AspectRatio(
            aspectRatio: 1,
            child: MobileScanner(
              controller: _camera,
              onDetect: _onDetect,
              // No camera, or it wasn't allowed: the code can still be pasted.
              errorBuilder: (context, error) => ColoredBox(
                color: p.surface,
                child: Center(child: Icon(Icons.no_photography_outlined, size: 40, color: p.inkFaint)),
              ),
            ),
          ),
        ),
        const SizedBox(height: 18),
        Center(
          child: Pill(
            t('Can’t scan? Paste the code'),
            kind: PillKind.line,
            icon: Icons.content_paste,
            onPressed: _paste,
          ),
        ),
      ],
    );
  }
}
