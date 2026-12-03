/// The look of the app: the web app's colours and type (web/src/styles.css).
library;

import 'package:material_ui/material_ui.dart';

/// The colours that change between light and dark.
class Palette {
  const Palette({
    required this.bg,
    required this.surface,
    required this.ink,
    required this.inkSoft,
    required this.inkFaint,
    required this.line,
    required this.field,
    required this.fieldBorder,
    required this.quiet,
    required this.tileGrey,
    required this.rowIconBg,
    required this.accent,
    required this.alert,
    required this.track,
    required this.meter,
  });

  final Color bg, surface, ink, inkSoft, inkFaint, line, field, fieldBorder, quiet;
  final Color tileGrey, rowIconBg, accent, alert, track, meter;

  static const light = Palette(
    bg: Color(0xffffffff),
    surface: Color(0xfff3f5f2),
    ink: Color(0xff101511),
    inkSoft: Color(0xff525a53),
    inkFaint: Color(0xff6b736c),
    line: Color(0xffe2e6e1),
    field: Color(0xffffffff),
    fieldBorder: Color(0xffd3d9d2),
    quiet: Color(0xffe7ebe6),
    tileGrey: Color(0xffeef0ee),
    rowIconBg: Color(0xff101511),
    accent: Color(0xff1d8f52),
    alert: Color(0xffc0322b),
    track: Color(0xffe6eae5),
    meter: Color(0xff101511),
  );

  static const dark = Palette(
    bg: Color(0xff0f120f),
    surface: Color(0xff191d18),
    ink: Color(0xfff2f5f0),
    inkSoft: Color(0xbdf2f5f0),
    inkFaint: Color(0x94f2f5f0),
    line: Color(0x17ffffff),
    field: Color(0xff121612),
    fieldBorder: Color(0x24ffffff),
    quiet: Color(0xff242a23),
    tileGrey: Color(0xff242a23),
    rowIconBg: Color(0xff242a23),
    accent: Color(0xff3deb92),
    alert: Color(0xffff8a80),
    track: Color(0x1fffffff),
    meter: Color(0xff3deb92),
  );

  static Palette of(BuildContext context) => Theme.of(context).brightness == Brightness.dark ? dark : light;
}

/// The colours that are the same in both.
abstract final class Brand {
  static const green = Color(0xff3deb92);
  static const onGreen = Color(0xff0b140e);
  static const lime = Color(0xffc9f06a);
  static const onGradient = Color(0xff101511);
  static const onGradientSoft = Color(0xad101511);
  static const tilePeach = Color(0xffffe2d4);
  static const tileMint = Color(0xffd3f4e3);
  static const tileLime = Color(0xffeff7c6);
  static const fold = Color(0xffddf27e);
  static const cheek = Color(0xffffb4c2);

  /// The card everything starts from.
  static const gradient = LinearGradient(
    begin: Alignment(-0.9, -1),
    end: Alignment(0.9, 1),
    colors: [Color(0xffe9f542), Color(0xffb8f056), Color(0xff43e29c)],
    stops: [0, 0.46, 1],
  );
}

/// Manrope, and Vazirmatn for the scripts it doesn't have; `weight` is the
/// variable fonts' own (400 regular, 600 semibold, 800 extra bold).
TextStyle type(double size, double weight, {Color? color, double? height, double? spacing}) => TextStyle(
  fontFamily: 'Manrope',
  fontFamilyFallback: const ['Vazirmatn'],
  fontSize: size,
  fontWeight: FontWeight.lerp(FontWeight.w100, FontWeight.w900, (weight - 100) / 800),
  fontVariations: [FontVariation('wght', weight)],
  color: color,
  height: height,
  letterSpacing: spacing,
);

ThemeData themeFor(Brightness brightness) {
  final p = brightness == Brightness.dark ? Palette.dark : Palette.light;
  final scheme = ColorScheme.fromSeed(seedColor: Brand.green, brightness: brightness).copyWith(
    surface: p.bg,
    onSurface: p.ink,
    primary: brightness == Brightness.dark ? Brand.green : p.ink,
    onPrimary: brightness == Brightness.dark ? Brand.onGreen : p.bg,
    error: p.alert,
  );
  return ThemeData(
    brightness: brightness,
    colorScheme: scheme,
    scaffoldBackgroundColor: p.bg,
    fontFamily: 'Manrope',
    fontFamilyFallback: const ['Vazirmatn'],
    splashFactory: InkSparkle.splashFactory,
    // Where the focus is, plain to see: with a keyboard, or a TV's remote.
    focusColor: Brand.green.withValues(alpha: brightness == Brightness.dark ? 0.32 : 0.42),
    textSelectionTheme: TextSelectionThemeData(cursorColor: p.ink, selectionColor: Brand.lime.withValues(alpha: 0.55)),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      elevation: 0,
      backgroundColor: brightness == Brightness.dark ? const Color(0xff1b201a) : const Color(0xff121512),
      contentTextStyle: type(15, 500, color: const Color(0xfff2f5f0)),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
    ),
  );
}
