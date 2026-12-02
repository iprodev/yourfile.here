import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../format.dart';
import '../history.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// The button on the first screens that opens History.
class HistoryButton extends StatelessWidget {
  const HistoryButton({super.key});

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return IconButton(
      onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const HistoryPage())),
      icon: const Icon(Icons.history),
      tooltip: t('History'),
      color: p.ink,
      style: IconButton.styleFrom(backgroundColor: p.surface, fixedSize: const Size(40, 40)),
    );
  }
}

/// History: what this device sent and received, the newest first, under the
/// day it happened. Only what's kept on this device (lib/src/history.dart).
class HistoryPage extends StatelessWidget {
  const HistoryPage({super.key});

  @override
  Widget build(BuildContext context) {
    final history = Services.of(context).history;
    return ListenableBuilder(
      listenable: history,
      builder: (context, _) {
        final p = Palette.of(context);
        final hint = type(15, 500, color: p.inkSoft, height: 1.4);
        final entries = history.entries;
        final now = DateTime.now();
        // Each entry under its day's heading, the first of a day right below it.
        final rows = <Widget>[];
        String? under;
        for (final entry in entries) {
          final day = _day(context, entry.at, now);
          if (day != under) {
            rows.add(
              Padding(
                padding: EdgeInsets.only(top: under == null ? 4 : 18, bottom: 8),
                child: Text(day, style: type(14, 700, color: p.inkSoft)),
              ),
            );
            under = day;
          } else {
            rows.add(const SizedBox(height: 8));
          }
          rows.add(_Row(entry));
        }
        return Screen(
          back: true,
          children: [
            Text(t('History'), style: type(30, 800, color: p.ink, spacing: -0.8)),
            const SizedBox(height: 12),
            if (!history.on)
              Text(t('History is off. You can turn it on in This device.'), style: hint)
            else if (entries.isEmpty)
              Text(t('Nothing here yet. What you send and receive will show up here.'), style: hint)
            else ...[
              ...rows,
              const SizedBox(height: 22),
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: Pill(t('Clear history'), kind: PillKind.quiet, onPressed: history.clear),
              ),
            ],
          ],
        );
      },
    );
  }
}

/// The day an entry belongs under: Today, Yesterday, or the date.
String _day(BuildContext context, DateTime at, DateTime now) {
  final days = DateTime(now.year, now.month, now.day).difference(DateTime(at.year, at.month, at.day)).inDays;
  if (days <= 0) return t('Today');
  if (days == 1) return t('Yesterday');
  return MaterialLocalizations.of(context).formatMediumDate(at);
}

String _clock(BuildContext context, DateTime at) => MaterialLocalizations.of(
  context,
).formatTimeOfDay(TimeOfDay.fromDateTime(at), alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context));

String _title(HistoryEntry entry) {
  if (entry.text) return t('Text');
  if (entry.files == 1 && entry.names.isNotEmpty) return isolate(baseName(entry.names.first));
  return entry.files == 1 ? t('1 file') : t('{n} files', {'n': entry.files});
}

String _who(HistoryEntry entry) {
  final peer = entry.peer;
  if (peer != null) {
    return entry.sent
        ? t('Sent to {name}', {'name': isolate(peer)})
        : t('Received from {name}', {'name': isolate(peer)});
  }
  return entry.sent ? t('Sent by link') : t('Received by link');
}

String _meta(BuildContext context, HistoryEntry entry) =>
    entry.text ? _clock(context, entry.at) : '${formatBytes(entry.bytes)} · ${_clock(context, entry.at)}';

class _Row extends StatelessWidget {
  const _Row(this.entry);

  final HistoryEntry entry;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final soft = type(14, 500, color: p.inkSoft, height: 1.35);
    // Its files' names, and where what was received is, open in a sheet.
    final more = !entry.text && (entry.files > 1 || entry.saved.isNotEmpty);
    return Material(
      color: p.surface,
      borderRadius: BorderRadius.circular(22),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: more ? () => showSheet<void>(context, _EntrySheet(entry)) : null,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: entry.sent ? Brand.tilePeach : Brand.tileMint,
                  borderRadius: BorderRadius.circular(13),
                ),
                child: Icon(
                  entry.sent ? Icons.arrow_upward_rounded : Icons.arrow_downward_rounded,
                  size: 22,
                  color: Brand.onGradient,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      _title(entry),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: type(16, 700, color: p.ink, height: 1.3),
                    ),
                    Text(_who(entry), style: soft),
                    Text(_meta(context, entry), style: soft),
                  ],
                ),
              ),
              if (more) Icon(Icons.adaptive.arrow_forward, size: 18, color: p.inkFaint),
            ],
          ),
        ),
      ),
    );
  }
}

/// One entry in full: its files' names and, for what was received and is
/// still where it was saved, the way to it.
class _EntrySheet extends StatefulWidget {
  const _EntrySheet(this.entry);

  final HistoryEntry entry;

  @override
  State<_EntrySheet> createState() => _EntrySheetState();
}

class _EntrySheetState extends State<_EntrySheet> {
  /// The saved files that are still there.
  List<String> _there = const [];
  bool _looked = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_looked) return;
    _looked = true;
    _look();
  }

  Future<void> _look() async {
    final device = Services.of(context).device;
    final there = [
      for (final path in widget.entry.saved)
        if (await device.stillThere(path)) path,
    ];
    if (mounted) setState(() => _there = there);
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final entry = widget.entry;
    final device = Services.of(context).device;
    final soft = type(15, 500, color: p.inkSoft, height: 1.4);
    final unlisted = entry.files - entry.names.length;
    return Sheet(
      title: _title(entry),
      children: [
        Text(_who(entry), style: soft),
        Text(_meta(context, entry), style: soft),
        if (entry.files > 1) ...[
          const SizedBox(height: 14),
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.4),
            child: ListView(
              shrinkWrap: true,
              padding: EdgeInsets.zero,
              children: [
                for (final name in entry.names)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Text(isolate(name), style: type(15, 550, color: p.ink, height: 1.35)),
                  ),
                if (unlisted > 0) Text(t('and {n} more', {'n': unlisted}), style: soft),
              ],
            ),
          ),
        ],
        if (_there.isNotEmpty) ...[
          const SizedBox(height: 18),
          Pill(
            device.desktop ? t('Show in folder') : t('Share'),
            kind: PillKind.green,
            icon: device.desktop ? Icons.folder_open : Icons.ios_share,
            onPressed: () => device.shareFiles(_there),
          ),
        ],
      ],
    );
  }
}
