import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import '../backend.dart';
import '../i18n.dart';
import '../nearby.dart';
import '../theme.dart';
import '../widgets.dart';

/// You in the middle, the devices around you (the web app's radar,
/// web/src/components/Nearby.tsx). It's a picture of the list under it:
/// tapping a device does what tapping its row does, and screen readers use
/// the list.
class Radar extends StatefulWidget {
  const Radar({super.key, required this.devices, required this.outgoing, required this.onTap});

  final List<DeviceEntry> devices;
  final Map<String, Outgoing> outgoing;
  final ValueChanged<DeviceEntry> onTap;

  /// Where devices sit around you, as % of the radar's width and height.
  static const slots = [(23, 27), (77, 31), (72, 76), (27, 74), (50, 13), (90, 55)];

  static const height = 312.0;

  @override
  State<Radar> createState() => _RadarState();
}

/// The radar's own colours (--radar-* in web/src/styles.css).
class _Colors {
  const _Colors({required this.bg, required this.ring, required this.me, required this.shadow});

  final Color bg, ring, me, shadow;

  static const light = _Colors(
    bg: Color(0xfff2f6cf),
    ring: Color(0xffd2dc93),
    me: Color(0xffffffff),
    shadow: Color(0x2e506414),
  );

  static const dark = _Colors(
    bg: Color(0xff181e14),
    ring: Color(0x38c9f06a),
    me: Color(0xff242a23),
    shadow: Color(0x59000000),
  );
}

/// A device's colour, the same one it has on the web.
const _hues = [Color(0xffffd9c6), Color(0xffcdefd9), Color(0xffe3dcff), Color(0xffeaf3b5)];
const _avatarInk = Color(0xff101511);

/// A stable colour per device, so it keeps its colour while you use it.
int _hueOf(String id) {
  var h = 0;
  for (final unit in id.codeUnits) {
    h = (h * 31 + unit) & 0xffffffff;
  }
  return h % _hues.length;
}

/// How what's being sent to a device shows on it.
enum _Look { idle, waiting, sending, sent, problem }

_Look _lookOf(Outgoing? sent) {
  if (sent == null) return _Look.idle;
  if (sent.unsent != null) return _Look.problem;
  final state = sent.state;
  if (state == null) return _Look.waiting;
  return switch (state.phase) {
    TransferPhase.connecting || TransferPhase.asking || TransferPhase.waiting => _Look.waiting,
    TransferPhase.moving => _Look.sending,
    TransferPhase.done => _Look.sent,
    TransferPhase.declined || TransferPhase.failed => _Look.problem,
    TransferPhase.stopped => _Look.idle,
  };
}

class _RadarState extends State<Radar> with SingleTickerProviderStateMixin {
  // One clock for all that moves: a wave leaves you every 2 seconds and rolls
  // out for 10; a device that's waiting pulses 7 times in that time, and Pip
  // looks around twice and blinks three times.
  late final _clock = AnimationController(vsync: this, duration: const Duration(seconds: 10));
  var _still = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _still = MediaQuery.disableAnimationsOf(context);
    if (_still) {
      _clock.stop();
    } else if (!_clock.isAnimating) {
      _clock.repeat();
    }
  }

  @override
  void dispose() {
    _clock.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final c = Theme.of(context).brightness == Brightness.dark ? _Colors.dark : _Colors.light;
    final devices = widget.devices;
    final shown = devices.take(Radar.slots.length).toList();
    final more = devices.length - shown.length;
    return ExcludeSemantics(
      child: ClipRRect(
        borderRadius: BorderRadius.circular(28),
        child: ColoredBox(
          color: c.bg,
          child: SizedBox(
            height: Radar.height,
            child: LayoutBuilder(
              builder: (context, box) {
                final w = box.maxWidth;
                const h = Radar.height;
                return Stack(
                  children: [
                    Positioned.fill(
                      child: RepaintBoundary(
                        child: CustomPaint(painter: _Waves(clock: _clock, color: c.ring, still: _still)),
                      ),
                    ),
                    Positioned(
                      left: w / 2 - 36,
                      top: h / 2 - 36,
                      child: Container(
                        width: 72,
                        height: 72,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(
                          color: c.me,
                          shape: BoxShape.circle,
                          boxShadow: [BoxShadow(color: c.shadow, offset: const Offset(0, 10), blurRadius: 26)],
                        ),
                        child: devices.isNotEmpty || _still
                            ? Pip(size: 40, happy: devices.isNotEmpty, waving: false)
                            : AnimatedBuilder(
                                animation: _clock,
                                builder: (context, _) =>
                                    Pip(size: 40, waving: false, glance: _glance(_clock.value), blink: _blink(_clock.value)),
                              ),
                      ),
                    ),
                    Positioned(
                      left: 0,
                      right: 0,
                      top: h / 2 + 44,
                      child: Text(t('You'), textAlign: TextAlign.center, style: type(12, 800, color: p.ink, height: 1.2)),
                    ),
                    for (final (i, device) in shown.indexed)
                      Positioned(
                        left: Radar.slots[i].$1 / 100 * w - 52,
                        top: Radar.slots[i].$2 / 100 * h - 30,
                        width: 104,
                        child: _Peer(
                          device: device,
                          sent: widget.outgoing[device.id],
                          clock: _clock,
                          still: _still,
                          colors: c,
                          onTap: () => widget.onTap(device),
                        ),
                      ),
                    if (more > 0)
                      PositionedDirectional(
                        end: 16,
                        bottom: 16,
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                          decoration: BoxDecoration(color: c.me, borderRadius: BorderRadius.circular(999)),
                          child: Text('+${num_(more)}', style: type(12, 800, color: p.ink, height: 1.2)),
                        ),
                      ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }

  /// Pip looking left, then right (the web's pip-look, twice in a turn).
  static double _glance(double clock) {
    final u = clock * 2 % 1;
    double ease(double x) => Curves.easeInOut.transform(x);
    if (u < 0.25) return -3 * ease(u / 0.25);
    if (u < 0.6) return -3 + 6 * ease((u - 0.25) / 0.35);
    return 3 - 3 * ease((u - 0.6) / 0.4);
  }

  /// Pip's eyes closing for a moment (the web's pip-blink, three times a turn).
  static double _blink(double clock) {
    final u = clock * 3 % 1;
    if (u < 0.92) return 1;
    if (u < 0.95) return 1 - 0.9 * (u - 0.92) / 0.03;
    return 0.1 + 0.9 * (u - 0.95) / 0.05;
  }
}

/// One device on the radar: its colour, what it is, its name; a pulse while
/// it's being asked, a ring that fills as files go, a tick when they're there.
class _Peer extends StatelessWidget {
  const _Peer({
    required this.device,
    required this.sent,
    required this.clock,
    required this.still,
    required this.colors,
    required this.onTap,
  });

  final DeviceEntry device;
  final Outgoing? sent;
  final Animation<double> clock;
  final bool still;
  final _Colors colors;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final look = _lookOf(sent);
    final state = sent?.state;
    final fraction = look == _Look.sending && state != null && state.total > 0
        ? (state.moved / state.total).clamp(0.0, 1.0)
        : 0.0;
    BoxDecoration avatar(double pulse) => BoxDecoration(
      color: _hues[_hueOf(device.id)],
      shape: BoxShape.circle,
      border: Border.all(color: look == _Look.problem ? p.alert : colors.me, width: 3),
      boxShadow: [
        if (pulse > 0) BoxShadow(color: Brand.green.withValues(alpha: 0.45 * pulse), spreadRadius: 6 * pulse),
        BoxShadow(color: colors.shadow, offset: const Offset(0, 8), blurRadius: 20),
      ],
    );
    final glyph = CustomPaint(size: const Size.square(28), painter: _Glyph(device.kind));
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: (sent?.active ?? false) ? null : onTap,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox.square(
            dimension: 64,
            child: Stack(
              clipBehavior: Clip.none,
              children: [
                Positioned.fill(
                  child: look == _Look.waiting && !still
                      ? AnimatedBuilder(
                          animation: clock,
                          builder: (context, child) =>
                              DecoratedBox(decoration: avatar(_pulse(clock.value)), child: child),
                          child: Center(child: glyph),
                        )
                      : DecoratedBox(decoration: avatar(0), child: Center(child: glyph)),
                ),
                if (look == _Look.sending)
                  Positioned(
                    left: -8,
                    top: -8,
                    width: 80,
                    height: 80,
                    child: CustomPaint(painter: _Ring(fraction: fraction, color: p.ink)),
                  ),
                if (look == _Look.sent)
                  PositionedDirectional(
                    top: -4.8,
                    end: -4.8,
                    child: Container(
                      width: 24,
                      height: 24,
                      alignment: Alignment.center,
                      decoration: const BoxDecoration(color: Color(0xff101511), shape: BoxShape.circle),
                      child: CustomPaint(size: const Size.square(14), painter: const _Tick(Brand.lime)),
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 6),
          Text(
            device.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: type(12, 800, color: p.ink, height: 1.2),
          ),
          const SizedBox(height: 2),
          Text(
            device.type,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: type(11, 600, color: p.inkSoft, height: 1.2),
          ),
        ],
      ),
    );
  }

  /// 0 to 1 and back, seven times a turn of the clock (the web's peer-wait, 1.4 s).
  static double _pulse(double clock) {
    final u = clock * 7 % 1;
    return Curves.easeInOut.transform(u < 0.5 ? u * 2 : 2 - u * 2);
  }
}

/// The waves: rings that leave you one after another and roll out past the
/// edges, fading in as they start and out as they go. With animations off,
/// still rings at fixed distances.
class _Waves extends CustomPainter {
  _Waves({required this.clock, required this.color, required this.still}) : super(repaint: clock);

  final Animation<double> clock;
  final Color color;
  final bool still;

  static const _from = 72.0, _to = 608.0, _line = 1.3;
  static const _stillSizes = [104.0, 208.0, 312.0, 416.0, 520.0];

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _line;
    if (still) {
      paint.color = color;
      for (final d in _stillSizes) {
        canvas.drawCircle(center, d / 2 - _line / 2, paint);
      }
      return;
    }
    for (var i = 0; i < 5; i++) {
      final u = (clock.value + i * 0.2) % 1;
      final shown = u < 0.06 ? u / 0.06 : (u < 0.7 ? 1.0 : (1 - u) / 0.3);
      paint.color = color.withValues(alpha: color.a * shown);
      canvas.drawCircle(center, (_from + (_to - _from) * u) / 2 - _line / 2, paint);
    }
  }

  @override
  bool shouldRepaint(_Waves old) => old.color != color || old.still != still || old.clock != clock;
}

/// What kind of device it is, drawn as the web app draws it (DeviceGlyph).
class _Glyph extends CustomPainter {
  const _Glyph(this.kind);

  final String kind;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 48);
    final line = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.8
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..color = _avatarInk;
    RRect box(double x, double y, double w, double h, double r) =>
        RRect.fromRectAndRadius(Rect.fromLTWH(x, y, w, h), Radius.circular(r));
    switch (kind) {
      case 'mobile':
        canvas.drawRRect(box(15, 6, 18, 36, 3.5), line);
        canvas.drawLine(const Offset(21, 37), const Offset(27, 37), line);
      case 'tablet':
        canvas.drawRRect(box(9, 7, 30, 34, 3.5), line);
        canvas.drawLine(const Offset(21, 36), const Offset(27, 36), line);
      default:
        canvas.drawRRect(box(7, 10, 34, 22, 2.5), line);
        canvas.drawLine(const Offset(3, 38), const Offset(45, 38), line);
        canvas.drawLine(const Offset(18, 32), const Offset(16, 38), line);
        canvas.drawLine(const Offset(30, 32), const Offset(32, 38), line);
    }
  }

  @override
  bool shouldRepaint(_Glyph old) => old.kind != kind;
}

/// How much has gone, as a ring around the device, filling clockwise from the top.
class _Ring extends CustomPainter {
  const _Ring({required this.fraction, required this.color});

  final double fraction;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    if (fraction <= 0) return;
    const width = 3.0;
    final rect = Offset.zero & size;
    canvas.drawArc(
      rect.deflate(width / 2),
      -math.pi / 2,
      2 * math.pi * fraction,
      false,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = width
        ..color = color,
    );
  }

  @override
  bool shouldRepaint(_Ring old) => old.fraction != fraction || old.color != color;
}

/// A tick, as the web app's check icon draws it.
class _Tick extends CustomPainter {
  const _Tick(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 24);
    canvas.drawPath(
      Path()
        ..moveTo(4.5, 12.5)
        ..lineTo(9.5, 17.5)
        ..lineTo(19.5, 7),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = color,
    );
  }

  @override
  bool shouldRepaint(_Tick old) => old.color != color;
}
