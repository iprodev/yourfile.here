/// The site's announcements (news.dart), the app's own way, as the website
/// shows them (web/src/components/News.tsx): banners on top of a screen or at
/// the bottom, a toast that comes and goes, and a dialog, each where, as
/// large, as late and for as long as it says (News keeps the times). One meant
/// only for a list shows as a banner: there's no list.
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:notifycenter/notifycenter.dart' show NotificationBody, NotifyDisplay, NotifyItem, NotifyLevel;

import '../i18n.dart';
import '../news.dart';
import '../theme.dart';
import '../widgets.dart';

/// How long a toast stays when the announcement doesn't say.
const _toastFor = Duration(seconds: 6);

/// Its size, as the announcement says: small, medium or large.
double _scale(NotifyItem item) => switch (item.appearance.size) {
  'small' => 0.9,
  'large' => 1.15,
  _ => 1,
};

/// Opens one of its links (News.open), counted as a click.
void _open(News news, NotifyItem item, String url) {
  news.clicked(item.id);
  news.open(url);
}

Color _levelColor(NotifyLevel level, Palette p) => switch (level) {
  NotifyLevel.info => p.inkFaint,
  NotifyLevel.success => Brand.green,
  NotifyLevel.warning => const Color(0xffe2b100),
  NotifyLevel.error => p.alert,
};

/// One announcement: its kind in a stripe on the leading side, its words, its picture and its buttons.
class NewsCard extends StatelessWidget {
  const NewsCard({super.key, required this.news, required this.item, this.title = true, this.onClose, this.raised = false, this.after});

  final News news;
  final NotifyItem item;
  final bool title;

  /// Its close button, where it may be closed.
  final VoidCallback? onClose;

  /// Over the page (a toast) rather than in it.
  final bool raised;

  /// After one of its buttons did its thing.
  final VoidCallback? after;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final image = item.imageUrl;
    final scale = item.display == NotifyDisplay.inbox ? 1.0 : _scale(item);
    final actions = [for (final a in item.actions) if (a.url != null && a.url!.isNotEmpty) (label: a.label, url: a.url!)];
    if (actions.isEmpty && (item.url ?? '').isNotEmpty) actions.add((label: t('Open'), url: item.url!));
    return Material(
      color: raised ? p.bg : p.surface,
      elevation: raised ? 10 : 0,
      shadowColor: const Color(0x73000000),
      borderRadius: BorderRadius.circular(20),
      clipBehavior: Clip.antiAlias,
      child: IntrinsicHeight(
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Container(width: 4, color: _levelColor(item.level, p)),
            Expanded(
              child: Padding(
                padding: EdgeInsetsDirectional.fromSTEB(14, 12 * scale, onClose == null ? 14 : 4, 14 * scale),
                child: Directionality(
                  textDirection: item.direction,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(
                            child: title
                                ? Padding(
                                    padding: const EdgeInsets.only(top: 6),
                                    child: Text(item.title, style: type(16 * scale, 800, color: p.ink, height: 1.35)),
                                  )
                                : const SizedBox.shrink(),
                          ),
                          if (onClose != null)
                            IconButton(
                              onPressed: onClose,
                              icon: const Icon(Icons.close, size: 20),
                              color: p.inkSoft,
                              visualDensity: VisualDensity.compact,
                              // Over the page there's no overlay for a tooltip.
                              tooltip: raised ? null : t('Close'),
                            ),
                        ],
                      ),
                      Padding(
                        padding: EdgeInsets.only(top: title ? 2 : 0, right: onClose == null ? 0 : 10),
                        child: NotificationBody(
                          item: item,
                          style: type(15 * scale, 450, color: p.inkSoft, height: 1.5),
                          onLink: (uri) => _open(news, item, uri.toString()),
                        ),
                      ),
                      if (image != null && image.startsWith('https://'))
                        Padding(
                          padding: const EdgeInsets.only(top: 12, right: 10),
                          child: ClipRRect(
                            borderRadius: BorderRadius.circular(16),
                            child: Image.network(
                              image,
                              height: 180,
                              fit: BoxFit.cover,
                              errorBuilder: (_, _, _) => const SizedBox.shrink(),
                            ),
                          ),
                        ),
                      if (actions.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(top: 12),
                          child: Wrap(
                            spacing: 8,
                            runSpacing: 8,
                            children: [
                              for (final (i, a) in actions.indexed)
                                Pill(
                                  a.label,
                                  kind: i == 0 ? PillKind.green : PillKind.quiet,
                                  onPressed: () {
                                    _open(news, item, a.url);
                                    after?.call();
                                  },
                                ),
                            ],
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Banners on top of a screen, until closed (where they may be) or their time
/// is over. One meant for a list (inbox) is one of them too, and can always be
/// closed. (Those meant for the bottom are over every screen: NewsPopups.)
class NewsBanners extends StatelessWidget {
  const NewsBanners({super.key});

  @override
  Widget build(BuildContext context) {
    final news = NewsScope.of(context);
    if (news == null) return const SizedBox.shrink();
    final banners = news.banners();
    if (banners.isEmpty) return const SizedBox.shrink();
    _seen(news, banners);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final item in banners)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: _banner(news, item),
          ),
      ],
    );
  }
}

Widget _banner(News news, NotifyItem item, {bool raised = false}) => NewsCard(
  news: news,
  item: item,
  raised: raised,
  onClose: item.dismissible || item.display == NotifyDisplay.inbox ? () => news.dismiss(item.id) : null,
);

/// Shown: seen.
void _seen(News news, List<NotifyItem> shown) {
  for (final item in shown) {
    if (!item.state.seen) scheduleMicrotask(() => news.seen(item.id));
  }
}

/// Over every screen: a toast for each new one, one at a time, where it says;
/// banners meant for the bottom; and the dialog of one that asks for it.
class NewsPopups extends StatefulWidget {
  const NewsPopups({super.key, required this.news, required this.child});

  final News news;
  final Widget child;

  @override
  State<NewsPopups> createState() => _NewsPopupsState();
}

class _NewsPopupsState extends State<NewsPopups> {
  NotifyItem? _toast;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    widget.news.addListener(_changed);
  }

  @override
  void dispose() {
    _timer?.cancel();
    widget.news.removeListener(_changed);
    super.dispose();
  }

  void _changed() {
    if (!mounted) return;
    final news = widget.news;
    if (_toast == null) {
      final next = news.nextToast;
      if (next != null) {
        // Shown once: it's seen as soon as it's up. It stays for its time, or
        // until it's closed when that's none.
        _toast = next;
        news.seen(next.id);
        final stays = next.appearance.duration ?? _toastFor;
        if (stays > Duration.zero) _timer = Timer(stays, _hide);
      }
    }
    final dialog = news.dialog;
    if (dialog != null && !dialog.state.seen) news.seen(dialog.id);
    setState(() {});
  }

  void _hide() {
    _timer?.cancel();
    if (mounted) setState(() => _toast = null);
    // The next one, if one is waiting.
    if (mounted) _changed();
  }

  @override
  Widget build(BuildContext context) {
    final news = widget.news;
    final toast = _toast;
    final modal = news.dialog;
    final below = news.banners(bottom: true);
    _seen(news, below);
    final pad = MediaQuery.paddingOf(context);
    final wide = MediaQuery.sizeOf(context).width >= 700;
    final p = Palette.of(context);
    final position = toast?.appearance.position ?? 'bottom-end';
    final toastAtTop = position.startsWith('top');
    // On a wide screen a toast sits at the start, in the middle or at the end,
    // as wide as its size; on a phone, across.
    Widget? toastCard;
    if (toast != null) {
      toastCard = Align(
        alignment: !wide
            ? Alignment.center
            : position.endsWith('start')
            ? AlignmentDirectional.centerStart
            : position.endsWith('center')
            ? Alignment.center
            : AlignmentDirectional.centerEnd,
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxWidth: switch (toast.appearance.size) {
              'small' => 360,
              'large' => 620,
              _ => 520,
            },
          ),
          child: Semantics(
            liveRegion: true,
            child: NewsCard(
              news: news,
              item: toast,
              raised: true,
              after: _hide,
              onClose: () {
                news.dismiss(toast.id);
                _hide();
              },
            ),
          ),
        ),
      );
    }
    final bottom = [
      if (toastCard != null && !toastAtTop) toastCard,
      for (final item in below)
        Center(
          child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 640), child: _banner(news, item, raised: true)),
        ),
    ];
    final dialogAt = switch (modal?.appearance.position) {
      'top' => Alignment.topCenter,
      'bottom' => Alignment.bottomCenter,
      _ => Alignment.center,
    };
    return Stack(
      children: [
        widget.child,
        if (toastCard != null && toastAtTop) Positioned(left: 16, right: 16, top: pad.top + 64, child: toastCard),
        if (bottom.isNotEmpty)
          Positioned(
            left: 16,
            right: 16,
            bottom: pad.bottom + 96,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final (i, card) in bottom.indexed) Padding(padding: EdgeInsets.only(top: i == 0 ? 0 : 10), child: card),
              ],
            ),
          ),
        if (modal != null) ...[
          const Positioned.fill(child: ModalBarrier(color: Color(0x8a000000), dismissible: false)),
          Positioned.fill(
            child: SafeArea(
              child: Align(
                alignment: dialogAt,
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: ConstrainedBox(
                    constraints: BoxConstraints(
                      maxWidth: switch (modal.appearance.size) {
                        'small' => 360,
                        'large' => 600,
                        _ => 440,
                      },
                    ),
                    child: Material(
                      color: p.bg,
                      borderRadius: BorderRadius.circular(28),
                      clipBehavior: Clip.antiAlias,
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.fromLTRB(20, 20, 20, 20),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Directionality(
                              textDirection: modal.direction,
                              child: Text(modal.title, style: type(22 * _scale(modal), 750, color: p.ink, spacing: -0.3)),
                            ),
                            const SizedBox(height: 12),
                            NewsCard(news: news, item: modal, title: false),
                            if (modal.dismissible) ...[
                              const SizedBox(height: 14),
                              Pill(t('Close'), kind: PillKind.quiet, onPressed: () => news.dismiss(modal.id)),
                            ],
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ],
    );
  }
}
