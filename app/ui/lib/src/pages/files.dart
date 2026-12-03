import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../device.dart';
import '../format.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// Picks what to send from what this device received (a TV, which has no
/// file picker): the ticked files, or none.
Future<List<SendItem>> pickReceived(BuildContext context) async =>
    await Navigator.of(context).push<List<SendItem>>(
      MaterialPageRoute<List<SendItem>>(builder: (_) => const ReceivedPage(picking: true)),
    ) ??
    const [];

/// Opens a received file in an app that shows it, or says no app here does.
Future<void> openReceived(BuildContext context, String path) async {
  final messenger = ScaffoldMessenger.of(context);
  if (await Services.of(context).device.openFile(path)) return;
  messenger
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(t('No app on this device opens this file.'))));
}

/// What this device has received, the newest first: each opens in an app
/// that shows it. Picking, each can be ticked instead, and the ticked ones
/// are what's sent.
class ReceivedPage extends StatefulWidget {
  const ReceivedPage({super.key, this.picking = false});

  final bool picking;

  @override
  State<ReceivedPage> createState() => _ReceivedPageState();
}

class _ReceivedPageState extends State<ReceivedPage> {
  List<ReceivedFile>? _files;
  String _folder = '';
  final _ticked = <String>{};

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_files == null) _load();
  }

  Future<void> _load() async {
    final device = Services.of(context).device;
    final folder = await device.saveFolder();
    final files = await device.received();
    if (mounted) {
      setState(() {
        _files = files;
        _folder = folder.shown;
      });
    }
  }

  void _tap(ReceivedFile file) {
    if (!widget.picking) {
      openReceived(context, file.path);
      return;
    }
    setState(() => _ticked.contains(file.path) ? _ticked.remove(file.path) : _ticked.add(file.path));
  }

  static IconData _icon(String name) {
    final dot = name.lastIndexOf('.');
    final kind = dot < 0 ? '' : name.substring(dot + 1).toLowerCase();
    return switch (kind) {
      'jpg' || 'jpeg' || 'png' || 'gif' || 'webp' || 'heic' || 'heif' || 'avif' || 'bmp' => Icons.image_outlined,
      'mp4' || 'mov' || 'm4v' || 'mkv' || 'webm' || 'avi' || '3gp' => Icons.movie_outlined,
      'mp3' || 'm4a' || 'aac' || 'wav' || 'ogg' || 'opus' || 'flac' => Icons.audiotrack_outlined,
      'apk' => Icons.android,
      'zip' || 'rar' || '7z' || 'gz' || 'tar' => Icons.folder_zip_outlined,
      _ => Icons.insert_drive_file_outlined,
    };
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final files = _files;
    final body = type(15, 450, color: p.inkSoft, height: 1.4);
    return Screen(
      back: true,
      children: [
        Text(
          widget.picking ? t('Choose from what you received') : t('Received files'),
          style: type(30, 800, color: p.ink, spacing: -0.8),
        ),
        const SizedBox(height: 8),
        if (_folder.isNotEmpty) Text(t('Saved in {folder}.', {'folder': isolate(_folder)}), style: body),
        const SizedBox(height: 16),
        if (files == null)
          const Center(child: CircularProgressIndicator())
        else if (files.isEmpty) ...[
          Text(t('Nothing here yet.'), style: type(19, 750, color: p.ink)),
          const SizedBox(height: 6),
          Text(t('What other devices send this one is saved here.'), style: body),
        ] else ...[
          if (widget.picking) ...[
            Pill(
              _ticked.length == 1 ? t('Send 1 file') : t('Send {n} files', {'n': _ticked.length}),
              kind: PillKind.green,
              icon: Icons.send,
              onPressed: _ticked.isEmpty
                  ? null
                  : () => Navigator.of(context).pop([
                      for (final file in files)
                        if (_ticked.contains(file.path)) itemAt(file.path),
                    ]),
            ),
            const SizedBox(height: 14),
          ],
          for (final file in files) ...[
            Material(
              color: p.surface,
              borderRadius: BorderRadius.circular(20),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                onTap: () => _tap(file),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
                  child: Row(
                    children: [
                      Icon(_icon(file.name), color: p.accent, size: 24),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              isolate(file.name),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: type(15.5, 650, color: p.ink),
                            ),
                            const SizedBox(height: 2),
                            Text(formatBytes(file.size), style: type(13.5, 500, color: p.inkFaint)),
                          ],
                        ),
                      ),
                      if (widget.picking)
                        // The row is what the focus stops at (a TV's remote), not its box too.
                        ExcludeFocus(
                          child: Checkbox(
                            value: _ticked.contains(file.path),
                            onChanged: (_) => _tap(file),
                            activeColor: Brand.green,
                            checkColor: Brand.onGreen,
                          ),
                        )
                      else
                        Icon(Icons.open_in_new, size: 20, color: p.inkFaint),
                    ],
                  ),
                ),
              ),
            ),
            const SizedBox(height: 8),
          ],
        ],
      ],
    );
  }
}
