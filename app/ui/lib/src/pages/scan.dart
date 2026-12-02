import 'package:camera/camera.dart';
import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// The camera, looking for a QR code. Closes with what the first one says,
/// or with what was pasted instead; with nothing if it's left. Each frame is
/// read on the device (the core's QR reader): nothing is recorded or sent.
class ScanPage extends StatefulWidget {
  const ScanPage({super.key, required this.title, required this.hint});

  final String title;

  /// What to point the camera at.
  final String hint;

  @override
  State<ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<ScanPage> {
  CameraController? _camera;
  bool _failed = false;

  /// A frame is being read: the ones that come meanwhile are skipped.
  bool _reading = false;
  bool _found = false;

  @override
  void initState() {
    super.initState();
    _open();
  }

  @override
  void dispose() {
    final camera = _camera;
    _camera = null;
    if (camera != null) {
      if (camera.value.isStreamingImages) camera.stopImageStream().catchError((_) {});
      camera.dispose();
    }
    super.dispose();
  }

  Future<void> _open() async {
    CameraController? camera;
    try {
      final cameras = await availableCameras();
      if (cameras.isEmpty) throw StateError('no camera');
      final back = cameras.firstWhere((c) => c.lensDirection == CameraLensDirection.back, orElse: () => cameras.first);
      camera = CameraController(
        back,
        ResolutionPreset.high,
        enableAudio: false,
        imageFormatGroup: ImageFormatGroup.yuv420,
      );
      await camera.initialize();
      if (!mounted) {
        await camera.dispose();
        return;
      }
      setState(() => _camera = camera);
      await camera.startImageStream(_onFrame);
    } catch (_) {
      // No camera, or it wasn't allowed: the code can still be pasted.
      await camera?.dispose();
      if (mounted) {
        setState(() {
          _camera = null;
          _failed = true;
        });
      }
    }
  }

  void _onFrame(CameraImage image) {
    if (_reading || _found || !mounted || image.planes.isEmpty) return;
    _reading = true;
    final brightness = image.planes.first;
    Services.of(context).backend
        .readQr(image.width, image.height, brightness.bytesPerRow, brightness.bytes)
        .then((text) {
          if (text == null || text.isEmpty || _found || !mounted) return;
          _found = true;
          Navigator.of(context).pop(text);
        })
        .catchError((_) {})
        .whenComplete(() => _reading = false);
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
    final camera = _camera;
    final size = camera?.value.previewSize;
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
            child: camera != null && camera.value.isInitialized && size != null
                // The camera's picture, cropped to a square (it comes sideways: height is its width).
                ? FittedBox(
                    fit: BoxFit.cover,
                    clipBehavior: Clip.hardEdge,
                    child: SizedBox(width: size.height, height: size.width, child: CameraPreview(camera)),
                  )
                : ColoredBox(
                    color: p.surface,
                    child: Center(
                      child: _failed
                          ? Icon(Icons.no_photography_outlined, size: 40, color: p.inkFaint)
                          : const CircularProgressIndicator(),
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
