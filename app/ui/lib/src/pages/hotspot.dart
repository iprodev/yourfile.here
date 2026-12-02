import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../device.dart';
import '../format.dart';
import '../hotspot.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// A hotspot of this device's own (an Android phone, or a Windows computer)
/// for the other device to join, when the two share no Wi-Fi: made on the way
/// in, then its code to scan with a camera, its name and its password. It has
/// no internet behind it; once the other device has joined, the two connect
/// as on any network (Connect offline).
class HotspotPage extends StatefulWidget {
  const HotspotPage({super.key});

  @override
  State<HotspotPage> createState() => _HotspotPageState();
}

class _HotspotPageState extends State<HotspotPage> {
  Hotspot? _hotspot;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_hotspot != null) return;
    _hotspot = Services.of(context).hotspot;
    // After this frame: starting it tells the pages that listen.
    WidgetsBinding.instance.addPostFrameCallback((_) => _hotspot?.start());
  }

  Future<void> _copy(String password) async {
    final messenger = ScaffoldMessenger.of(context);
    await Services.of(context).device.copy(password);
    messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(t('Copied')), duration: const Duration(seconds: 2)));
  }

  @override
  Widget build(BuildContext context) {
    final hotspot = _hotspot!;
    return ListenableBuilder(
      listenable: hotspot,
      builder: (context, _) {
        final p = Palette.of(context);
        final body = type(15, 450, color: p.inkSoft, height: 1.45);
        final network = hotspot.network;
        final List<Widget> content;
        if (network != null) {
          content = [
            Text(
              t(
                'On the other device, point the camera at this code to join the hotspot, or choose it in the Wi-Fi settings.',
              ),
              style: body,
            ),
            const SizedBox(height: 16),
            Center(
              child: Semantics(label: t('Hotspot'), child: QrView(network.joinCode, size: 220)),
            ),
            const SizedBox(height: 16),
            _Fact(t('Network'), network.name),
            const SizedBox(height: 8),
            _Fact(t('Password'), network.password, onCopy: () => _copy(network.password)),
            const SizedBox(height: 14),
            Note(
              t('The hotspot has no internet. Once the other device has joined, go back and connect the two.'),
              icon: Icons.wifi_tethering,
            ),
            const SizedBox(height: 16),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                Pill(t('Done'), kind: PillKind.green, onPressed: () => Navigator.of(context).maybePop()),
                Pill(
                  t('Turn off the hotspot'),
                  kind: PillKind.quiet,
                  onPressed: () {
                    hotspot.stop();
                    Navigator.of(context).maybePop();
                  },
                ),
              ],
            ),
          ];
        } else if (hotspot.problem != null) {
          content = [
            Text(switch (hotspot.problem!) {
              HotspotProblem.permission => t(
                'Android asks for your OK before an app may make a hotspot. Allow it, then try again.',
              ),
              HotspotProblem.location => t(
                'Turn on Location in this phone’s settings, then try again. Android wants it on before an app may make a hotspot; the app never reads where you are.',
              ),
              HotspotProblem.unavailable =>
                Services.of(context).device.desktop
                    ? t('This computer couldn’t make a hotspot. Its Wi-Fi is off, or can’t make one.')
                    : t('This phone couldn’t make a hotspot. Turn one on in its settings instead.'),
            }, style: type(15, 600, color: p.alert, height: 1.4)),
            const SizedBox(height: 16),
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: Pill(t('Try again'), kind: PillKind.solid, onPressed: hotspot.start),
            ),
          ];
        } else {
          content = [
            Row(
              children: [
                const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2.5)),
                const SizedBox(width: 12),
                Expanded(child: Text(t('Making a hotspot…'), style: body)),
              ],
            ),
          ];
        }
        return Screen(
          back: true,
          children: [
            Text(t('Hotspot'), style: type(30, 800, color: p.ink, spacing: -0.8)),
            const SizedBox(height: 12),
            ...content,
          ],
        );
      },
    );
  }
}

/// The network's name or its password: what it is, then the thing itself,
/// left to right and selectable, to be read out or typed on the other device.
class _Fact extends StatelessWidget {
  const _Fact(this.label, this.value, {this.onCopy});

  final String label;
  final String value;
  final VoidCallback? onCopy;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Container(
      padding: const EdgeInsetsDirectional.fromSTEB(16, 10, 8, 10),
      decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(18)),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(label, style: type(13, 600, color: p.inkSoft)),
                const SizedBox(height: 2),
                Directionality(
                  textDirection: TextDirection.ltr,
                  child: Align(
                    alignment: AlignmentDirectional.centerStart,
                    child: SelectableText(value, style: type(17, 700, color: p.ink)),
                  ),
                ),
              ],
            ),
          ),
          if (onCopy != null)
            IconButton(
              onPressed: onCopy,
              icon: const Icon(Icons.copy_rounded),
              tooltip: t('Copy password'),
              color: p.ink,
            )
          else
            const SizedBox(height: 48),
        ],
      ),
    );
  }
}

/// On Connect offline's first step: the way to a hotspot of this phone's own,
/// or, while there is one, its name and the way back to how it's joined.
class HotspotOffer extends StatelessWidget {
  const HotspotOffer({super.key});

  @override
  Widget build(BuildContext context) {
    final services = Services.of(context);
    if (!services.device.canMakeHotspot) return const SizedBox.shrink();
    final hotspot = services.hotspot;
    void open() => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const HotspotPage()));
    return ListenableBuilder(
      listenable: hotspot,
      builder: (context, _) {
        final p = Palette.of(context);
        final network = hotspot.network;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const SizedBox(height: 28),
            Text(t('No Wi-Fi to share?'), style: type(17, 700, color: p.ink)),
            const SizedBox(height: 6),
            Text(
              services.device.desktop
                  ? t(
                      'This computer can make a hotspot for the other device to join. It has no internet: it only links the two.',
                    )
                  : t(
                      'This phone can make a hotspot for the other device to join. It has no internet: it only links the two.',
                    ),
              style: type(15, 450, color: p.inkSoft, height: 1.45),
            ),
            const SizedBox(height: 14),
            Pill(
              network == null ? t('Make a hotspot') : t('Hotspot on: {name}', {'name': isolate(network.name)}),
              kind: network == null ? PillKind.line : PillKind.quiet,
              icon: Icons.wifi_tethering,
              onPressed: open,
            ),
          ],
        );
      },
    );
  }
}
