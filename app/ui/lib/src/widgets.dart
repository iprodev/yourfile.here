/// The pieces the screens are made of, after the web app's.
library;

import 'dart:math' as math;

import 'package:flutter/gestures.dart' show TapGestureRecognizer;
import 'package:material_ui/material_ui.dart';
import 'package:qr/qr.dart' as qr;

import 'theme.dart';

/// Pip, the app's mascot: a file with a folded corner and a face
/// (web/src/components/Pip.tsx, the same drawing).
class Pip extends StatelessWidget {
  const Pip({
    super.key,
    this.size = 104,
    this.happy = false,
    this.limbs = true,
    this.waving = true,
    this.glance = 0,
    this.blink = 1,
  });

  final double size;

  /// Eyes closed in a smile, for when something arrived.
  final bool happy;
  final bool limbs;

  /// One arm up, saying hello; down when Pip is watching or glad.
  final bool waving;

  /// Where the eyes look, sideways (-3 to 3), and how open they are (0 to 1):
  /// for a Pip that's watching.
  final double glance, blink;

  @override
  Widget build(BuildContext context) => SizedBox(
    width: size,
    height: size * 96 / 90,
    child: CustomPaint(
      painter: _PipPainter(
        happy: happy,
        limbs: limbs,
        waving: waving,
        glance: glance,
        blink: blink,
        // On the page in the dark theme Pip has no outline and pale arms, as
        // on the web; on a light card it keeps both.
        dark: Theme.of(context).brightness == Brightness.dark && !OnLight.of(context),
      ),
    ),
  );
}

/// A light card in either theme (the green one), where Pip keeps its outline.
class OnLight extends InheritedWidget {
  const OnLight({super.key, required super.child});

  static bool of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<OnLight>() != null;

  @override
  bool updateShouldNotify(OnLight oldWidget) => false;
}

class _PipPainter extends CustomPainter {
  const _PipPainter({
    required this.happy,
    required this.limbs,
    required this.waving,
    required this.glance,
    required this.blink,
    required this.dark,
  });

  final bool happy, limbs, waving, dark;
  final double glance, blink;

  static const _ink = Color(0xff101511);

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 90);
    Paint stroke(double width, [Color color = _ink]) => Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = width
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..color = color;
    final body = Path()
      ..moveTo(20, 6)
      ..lineTo(55, 6)
      ..lineTo(76, 27)
      ..lineTo(76, 84)
      ..quadraticBezierTo(76, 91, 69, 91)
      ..lineTo(20, 91)
      ..quadraticBezierTo(13, 91, 13, 84)
      ..lineTo(13, 13)
      ..quadraticBezierTo(13, 6, 20, 6)
      ..close();
    final fold = Path()
      ..moveTo(55, 6)
      ..lineTo(55, 20)
      ..quadraticBezierTo(55, 27, 62, 27)
      ..lineTo(76, 27)
      ..close();
    if (limbs) {
      final limb = stroke(4.5, dark ? const Color(0xfff2f5f0) : _ink);
      canvas.drawShadow(body.shift(const Offset(0, 3)), dark ? const Color(0x73000000) : const Color(0x38283c14), 5, false);
      if (waving) {
        canvas.drawLine(const Offset(77, 52), const Offset(86, 40), limb);
      } else {
        canvas.drawLine(const Offset(77, 57), const Offset(84, 65), limb);
      }
      canvas.drawLine(const Offset(13, 57), const Offset(6, 65), limb);
    }
    canvas.drawPath(body, Paint()..color = const Color(0xffffffff));
    if (!dark) canvas.drawPath(body, stroke(4));
    canvas.drawPath(fold, Paint()..color = Brand.fold);
    if (!dark) canvas.drawPath(fold, stroke(4));
    if (happy) {
      canvas.drawPath(
        Path()
          ..moveTo(29, 49)
          ..relativeQuadraticBezierTo(5, -6, 10, 0)
          ..moveTo(50, 49)
          ..relativeQuadraticBezierTo(5, -6, 10, 0),
        stroke(3.5),
      );
    } else {
      final eye = Paint()..color = _ink;
      final open = blink.clamp(0.1, 1.0);
      canvas.drawOval(Rect.fromCenter(center: Offset(34 + glance, 47), width: 8.4, height: 11.2 * open), eye);
      canvas.drawOval(Rect.fromCenter(center: Offset(55 + glance, 47), width: 8.4, height: 11.2 * open), eye);
    }
    final cheek = Paint()..color = Brand.cheek;
    canvas.drawCircle(const Offset(26, 59), 4.5, cheek);
    canvas.drawCircle(const Offset(63, 59), 4.5, cheek);
    canvas.drawPath(
      Path()
        ..moveTo(37, 59)
        ..quadraticBezierTo(44.5, 67, 52, 59),
      stroke(3.5),
    );
  }

  @override
  bool shouldRepaint(_PipPainter old) =>
      old.happy != happy ||
      old.limbs != limbs ||
      old.waving != waving ||
      old.glance != glance ||
      old.blink != blink ||
      old.dark != dark;
}

/// Pip in a small pale circle: the app's mark, at the top of every screen.
class PipMark extends StatelessWidget {
  const PipMark({super.key});

  @override
  Widget build(BuildContext context) => Container(
    width: 40,
    height: 40,
    decoration: const BoxDecoration(color: Brand.tileLime, shape: BoxShape.circle),
    alignment: Alignment.center,
    child: const OnLight(child: Pip(size: 21, limbs: false)),
  );
}

/// The card with the brand's gradient that every screen opens with.
class GradientCard extends StatelessWidget {
  const GradientCard({super.key, required this.child, this.padding = const EdgeInsets.all(20)});

  final Widget child;
  final EdgeInsets padding;

  @override
  Widget build(BuildContext context) => Container(
    width: double.infinity,
    padding: padding,
    decoration: BoxDecoration(gradient: Brand.gradient, borderRadius: BorderRadius.circular(32)),
    child: OnLight(
      child: DefaultTextStyle.merge(style: const TextStyle(color: Brand.onGradient), child: child),
    ),
  );
}

/// `ink` and `outline` are for the green card (dark on its gradient, in either
/// theme); `solid` and `line` are the same two on the page itself.
enum PillKind { ink, outline, green, quiet, solid, line }

class Pill extends StatelessWidget {
  const Pill(this.label, {super.key, required this.onPressed, this.kind = PillKind.ink, this.icon});

  final String label;
  final VoidCallback? onPressed;
  final PillKind kind;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final (Color bg, Color fg, BorderSide side) = switch (kind) {
      PillKind.ink => (Brand.onGradient, const Color(0xffffffff), BorderSide.none),
      PillKind.outline => (const Color(0x00000000), Brand.onGradient, const BorderSide(color: Brand.onGradientSoft)),
      PillKind.green => (Brand.green, Brand.onGreen, BorderSide.none),
      PillKind.quiet => (p.quiet, p.ink, BorderSide.none),
      PillKind.solid => (p.ink, p.bg, BorderSide.none),
      PillKind.line => (const Color(0x00000000), p.ink, BorderSide(color: p.inkFaint)),
    };
    // With a keyboard or a TV's remote, the button with the focus has a ring.
    final ring = BorderSide(color: kind == PillKind.solid || kind == PillKind.ink ? Brand.green : p.ink, width: 3);
    final style = FilledButton.styleFrom(
      backgroundColor: bg,
      foregroundColor: fg,
      disabledBackgroundColor: p.quiet,
      disabledForegroundColor: p.inkFaint,
      side: side,
      elevation: 0,
      minimumSize: const Size(0, 48),
      padding: const EdgeInsets.symmetric(horizontal: 24),
      shape: const StadiumBorder(),
      textStyle: type(16, 700),
    ).copyWith(side: WidgetStateProperty.resolveWith((states) => states.contains(WidgetState.focused) ? ring : side));
    final text = Text(label, maxLines: 1, overflow: TextOverflow.ellipsis);
    return icon == null
        ? FilledButton(onPressed: onPressed, style: style, child: text)
        : FilledButton.icon(onPressed: onPressed, style: style, icon: Icon(icon, size: 20), label: text);
  }
}

/// A coloured square with an icon and a word under it: one of a row of things to do.
class Tile extends StatelessWidget {
  const Tile({
    super.key,
    required this.icon,
    required this.label,
    required this.color,
    required this.onTap,
    this.ink = Brand.onGradient,
  });

  final IconData icon;
  final String label;
  final Color color;

  /// The icon's colour: dark on the pale tiles, the page's ink on a grey one.
  final Color ink;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Semantics(
      button: true,
      label: label,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(22),
        child: Padding(
          padding: const EdgeInsets.all(4),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 62,
                height: 62,
                decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(22)),
                child: Icon(icon, color: ink, size: 24),
              ),
              const SizedBox(height: 8),
              ExcludeSemantics(
                child: Text(
                  label,
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: type(14, 600, color: p.ink, height: 1.2),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// A dark square with an icon, a title and a line under it.
class IconRow extends StatelessWidget {
  const IconRow({super.key, required this.icon, required this.title, this.body, this.trailing, this.onTap});

  final IconData icon;
  final String title;
  final String? body;
  final Widget? trailing;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final row = Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 44,
            height: 44,
            decoration: BoxDecoration(color: p.rowIconBg, borderRadius: BorderRadius.circular(14)),
            child: Icon(icon, color: Brand.lime, size: 20),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: type(16, 650, color: p.ink, height: 1.3)),
                if (body != null) ...[
                  const SizedBox(height: 2),
                  Text(body!, style: type(14.5, 450, color: p.inkSoft, height: 1.4)),
                ],
              ],
            ),
          ),
          if (trailing != null) ...[const SizedBox(width: 12), trailing!],
        ],
      ),
    );
    return onTap == null ? row : InkWell(onTap: onTap, borderRadius: BorderRadius.circular(16), child: row);
  }
}

/// A grey note with an icon: something worth knowing, not something to do.
class Note extends StatelessWidget {
  const Note(this.text, {super.key, this.icon = Icons.schedule});

  final String text;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(22)),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 20, color: p.ink),
          const SizedBox(width: 12),
          Expanded(child: Text(text, style: type(15, 450, color: p.inkSoft, height: 1.45))),
        ],
      ),
    );
  }
}

/// How far a transfer is: a thin bar.
class Meter extends StatelessWidget {
  const Meter(this.fraction, {super.key, this.label});

  final double fraction;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Semantics(
      label: label,
      value: '${(fraction * 100).round()}%',
      child: ClipRRect(
        borderRadius: BorderRadius.circular(99),
        child: LinearProgressIndicator(
          value: fraction.clamp(0, 1).toDouble(),
          minHeight: 8,
          backgroundColor: p.track,
          color: p.meter,
        ),
      ),
    );
  }
}

/// A QR code of a text, dark on white whatever the theme, so every camera reads it.
class QrView extends StatelessWidget {
  const QrView(this.text, {super.key, this.size = 240});

  final String text;
  final double size;

  @override
  Widget build(BuildContext context) => Container(
    width: size,
    height: size,
    padding: EdgeInsets.all(size / 15),
    decoration: BoxDecoration(color: const Color(0xffffffff), borderRadius: BorderRadius.circular(20)),
    child: CustomPaint(painter: _QrPainter(text)),
  );
}

class _QrPainter extends CustomPainter {
  _QrPainter(this.text) : image = qr.QrImage(qr.QrCode(payload: qr.QrPayload.fromString(text)));

  final String text;
  final qr.QrImage image;

  @override
  void paint(Canvas canvas, Size size) {
    final n = image.moduleCount;
    final cell = math.min(size.width, size.height) / n;
    final dark = Paint()..color = const Color(0xff101511);
    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) {
        // A hair wider than a cell, so no seams show between them.
        if (image.isDark(y, x)) canvas.drawRect(Rect.fromLTWH(x * cell, y * cell, cell + 0.4, cell + 0.4), dark);
      }
    }
  }

  @override
  bool shouldRepaint(_QrPainter old) => old.text != text;
}

/// What a bottom sheet holds: a title and its content, clear of the keyboard.
class Sheet extends StatelessWidget {
  const Sheet({super.key, required this.title, required this.children});

  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.fromLTRB(20, 0, 20, 20 + MediaQuery.viewInsetsOf(context).bottom),
    child: SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(title, style: type(22, 750, color: Palette.of(context).ink, spacing: -0.3)),
          const SizedBox(height: 14),
          ...children,
        ],
      ),
    ),
  );
}

/// Opens a bottom sheet the app's way.
Future<T?> showSheet<T>(BuildContext context, Widget sheet) => showModalBottomSheet<T>(
  context: context,
  isScrollControlled: true,
  showDragHandle: true,
  backgroundColor: Palette.of(context).bg,
  builder: (_) => sheet,
);

/// A text field the app's way.
InputDecoration fieldDecoration(BuildContext context, {required String hint, String? error}) {
  final p = Palette.of(context);
  OutlineInputBorder border(Color color) =>
      OutlineInputBorder(borderRadius: BorderRadius.circular(18), borderSide: BorderSide(color: color));
  return InputDecoration(
    hintText: hint,
    hintStyle: type(16, 450, color: p.inkFaint),
    errorText: error,
    errorStyle: type(14, 550, color: p.alert),
    errorMaxLines: 3,
    filled: true,
    fillColor: p.field,
    contentPadding: const EdgeInsets.all(16),
    enabledBorder: border(p.fieldBorder),
    focusedBorder: border(p.ink),
    errorBorder: border(p.alert),
    focusedErrorBorder: border(p.alert),
  );
}

/// A translated sentence with links in it: `text` is what t() gave, with
/// each `{name}` of `links` left in it as written; each becomes its (label,
/// action), underlined and tappable.
class Linked extends StatefulWidget {
  const Linked(this.text, {super.key, required this.links, this.style});

  final String text;
  final Map<String, (String, VoidCallback)> links;
  final TextStyle? style;

  @override
  State<Linked> createState() => _LinkedState();
}

class _LinkedState extends State<Linked> {
  final _taps = <TapGestureRecognizer>[];

  @override
  void dispose() {
    for (final tap in _taps) {
      tap.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    for (final tap in _taps) {
      tap.dispose();
    }
    _taps.clear();
    final p = Palette.of(context);
    final spans = <InlineSpan>[];
    final pattern = RegExp(r'\{(\w+)\}');
    var at = 0;
    for (final match in pattern.allMatches(widget.text)) {
      final link = widget.links[match.group(1)];
      if (link == null) continue;
      spans.add(TextSpan(text: widget.text.substring(at, match.start)));
      final tap = TapGestureRecognizer()..onTap = link.$2;
      _taps.add(tap);
      spans.add(
        TextSpan(
          text: link.$1,
          recognizer: tap,
          style: TextStyle(color: p.ink, fontWeight: FontWeight.w700, decoration: TextDecoration.underline),
        ),
      );
      at = match.end;
    }
    spans.add(TextSpan(text: widget.text.substring(at)));
    return Text.rich(TextSpan(style: widget.style, children: spans));
  }
}
