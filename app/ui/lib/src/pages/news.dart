/// The site's announcements (news.dart), the app's own way, as the website
/// shows them (web/src/components/News.tsx): banners on top of a screen, a
/// toast that comes and goes, and a dialog. One meant only for a list shows as
/// a banner: there's no list.
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:notifycenter/notifycenter.dart' show NotificationBody, NotifyDisplay, NotifyItem, NotifyLevel;

import '../i18n.dart';
import '../news.dart';
import '../theme.dart';
import '../widgets.dart';

/// How long a toast stays when the announcement doesn't say.
const _toastFor = Duration(seconds: 8);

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
                padding: EdgeInsetsDirectional.fromSTEB(14, 12, onClose == null ? 14 : 4, 14),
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
                                    child: Text(item.title, style: type(16, 800, color: p.ink, height: 1.35)),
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
                          style: type(15, 450, color: p.inkSoft, height: 1.5),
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

/// Banners on top of a screen, until closed (where they may be). One meant for
/// a list (inbox) is one of them too, and can always be closed.
class NewsBanners extends StatelessWidget {
  const NewsBanners({super.key});

  @override
  Widget build(BuildContext context) {
    final news = NewsScope.of(context);
    if (news == null) return const SizedBox.shrink();
    final banners = news.banners;
    if (banners.isEmpty) return const SizedBox.shrink();
    // Shown: seen.
    for (final item in banners) {
      if (!item.state.seen) scheduleMicrotask(() => news.seen(item.id));
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final item in banners)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: NewsCard(
              news: news,
              item: item,
              onClose: item.dismissible || item.display == NotifyDisplay.inbox ? () => news.dismiss(item.id) : null,
            ),
          ),
      ],
    );
  }
}

/// Over every screen: a toast for each new one, one at a time, and the
/// dialog of one that asks for it.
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
      for (final item in news.items) {
        if (item.display == NotifyDisplay.toast && !item.state.seen && !item.state.dismissed) {
          // Shown once: it's seen as soon as it's up.
          _toast = item;
          news.seen(item.id);
          _timer = Timer(item.appearance.duration ?? _toastFor, _hide);
          break;
        }
      }
    }
    final modal = _modal;
    if (modal != null && !modal.state.seen) news.seen(modal.id);
    setState(() {});
  }

  void _hide() {
    _timer?.cancel();
    if (mounted) setState(() => _toast = null);
  }

  NotifyItem? get _modal {
    for (final i in widget.news.items) {
      if (i.display == NotifyDisplay.modal && !i.state.dismissed && !(i.dismissible && i.state.clicked)) return i;
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final news = widget.news;
    final toast = _toast;
    final modal = _modal;
    final pad = MediaQuery.paddingOf(context);
    final p = Palette.of(context);
    return Stack(
      children: [
        widget.child,
        if (toast != null)
          Positioned(
            left: 16,
            right: 16,
            top: toast.appearance.position?.startsWith('top') ?? false ? pad.top + 64 : null,
            bottom: toast.appearance.position?.startsWith('top') ?? false ? null : pad.bottom + 96,
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 520),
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
            ),
          ),
        if (modal != null) ...[
          const Positioned.fill(child: ModalBarrier(color: Color(0x8a000000), dismissible: false)),
          Positioned.fill(
            child: SafeArea(
              child: Center(
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 440),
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
                              child: Text(modal.title, style: type(22, 750, color: p.ink, spacing: -0.3)),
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
