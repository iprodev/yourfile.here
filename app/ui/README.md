# The app's interface

The yourfile.here app for Android (iOS and the desktops later), in Flutter. It looks and reads like the web app, and everything it does with a file goes through the Rust core (`../core`), which it reaches through [flutter_rust_bridge](https://github.com/fzyzcjy/flutter_rust_bridge).

So far it sends by link and opens a link it was given, with a browser or another app on the other end: choose files or write a text, get the link (copy, QR code, share), watch who's receiving; paste a link, see what's offered, save it.

```
lib/main.dart            starts the core and the interface
lib/src/app.dart         the app's frame: theme, language, direction, what the pages reach (Services)
lib/src/pages/           home, share (sending by link), receive (opening a link)
lib/src/widgets.dart     Pip, the cards, pills, tiles and the QR code
lib/src/theme.dart       the web app's colours and type
lib/src/i18n.dart        t() and the language, as the web app does them
lib/src/format.dart      sizes, speeds and times
lib/src/device.dart      what the device does: picking files, the folder to save into, sharing, the clipboard
lib/src/backend.dart     the core, as the pages see it (and as the tests fake it)
lib/src/rust/            the bridge's Dart side, generated
rust/                    the bridge's Rust side: src/api/ is written by hand, frb_generated.rs is generated
rust_builder/            builds rust/ for each platform when Flutter builds the app (cargokit)
assets/i18n/             this app's texts in every language, made from the web app's catalogs
android/                 the Android project
tool/build-apks.sh       a release's APKs
test/                    the screens with a fake core behind them, the languages, and the bridge with the real core
```

## Working on it

Flutter (the version `.github/workflows/app.yml` names), Rust with the Android targets (`rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android`) and the Android SDK with the NDK `android/app/build.gradle.kts` names.

```sh
flutter run                                   # on a phone or an emulator
flutter analyze && flutter test               # the interface, with a fake core
make app-check                                # from the repository's root: those, and the bridge with the real core
tool/build-apks.sh                            # the four release APKs, into build/apks
```

- After changing `rust/src/api/`, make the bridge again: `flutter_rust_bridge_codegen generate` here (`cargo install flutter_rust_bridge_codegen --version 2.13.0 --locked`). Both generated sides are committed.
- Every text goes through `t()`, in English, as in the web app, and is translated in the web app's catalogs (`web/src/i18n/`). `node web/scripts/i18n.mjs` checks them, and `node web/scripts/i18n.mjs app` then writes this app's own (`assets/i18n/`).
- `YOURFILE_SHOTS=/some/folder flutter test test/screens_test.dart` saves a picture of every screen there, which is how a change to a screen is looked at without a phone.
- The APKs are signed with the key `android/key.properties` names (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`), which is never committed, and with the debug key without it. Releases get theirs from the repository's secrets (`.github/workflows/release.yml`).

## Not yet

Reading a picked file where it is (Android hands the app a copy for now, so sending something big needs that much free space), going on while the app is in the background, scanning a QR code, opening `https://yourfile.here/…` links straight in the app, receiving what another app shares, and nearby mode. On Android 10 and older, what's received is saved in the app's own folder rather than in Downloads.
