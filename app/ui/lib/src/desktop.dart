/// Starting with a computer: the entries macOS and Linux start the app from
/// when the person signs in (Windows keeps its own, in the registry:
/// windows/runner/flutter_window.cpp). Either way it starts with `--hidden`,
/// in the background.
library;

/// The app's id, as each system knows it.
const appId = 'app.yourfile.here';

/// The app's bundle (…/yourfile.here.app) from the program inside it.
String macBundle(String program) {
  const inside = '.app/Contents/MacOS/';
  final at = program.indexOf(inside);
  return at < 0 ? program : program.substring(0, at + '.app'.length);
}

/// A LaunchAgent that opens the app in the background when the person signs
/// in, the way Finder opens it, so that opening it later finds it running.
String launchAgent(String bundle) => '''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$appId</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/bin/open</string>
		<string>-g</string>
		<string>-a</string>
		<string>${_xml(bundle)}</string>
		<string>--args</string>
		<string>--hidden</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
</dict>
</plist>
''';

/// An autostart entry (XDG) that starts the app in the background.
String autostartEntry(String program) =>
    '''[Desktop Entry]
Type=Application
Name=yourfile.here
Exec=${_exec(program)} --hidden
Terminal=false
X-GNOME-Autostart-enabled=true
''';

String _xml(String text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/// A program's path as the first argument of an Exec key: in quotes, with
/// what the specification asks escaped inside them, then the file format's
/// own escaping on top (each backslash doubled), and percent signs doubled.
String _exec(String program) {
  final quoted = program.replaceAllMapped(RegExp(r'["`$\\]'), (m) => '\\${m[0]}');
  return '"${quoted.replaceAll(r'\', r'\\').replaceAll('%', '%%')}"';
}
