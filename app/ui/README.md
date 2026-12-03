# The app's interface

The yourfile.here app for Android and for computers (Linux, Windows, macOS; iOS later), in Flutter. It looks and reads like the web app, and everything it does with a file goes through the Rust core (`../core`), which it reaches through [flutter_rust_bridge](https://github.com/fzyzcjy/flutter_rust_bridge).

What it does, with a browser or another app on the other end:

- **Send by link**: choose files or write a text, get the link (copy, QR code, share), watch who's receiving; open a link that was pasted, scanned from its QR code or tapped in another app, see what's offered, save it.
- **Around you**: the devices on this network, paired with this one or in its room (other copies of the app on this network show up even without the server, and files between two apps go over QUIC, over the internet too when the site has a relay for apps); tap one to send it files or a message; what one sends shows the code to compare before it's accepted, except from a paired device, which is saved without asking (unless that's turned off on This device). Pairing and rooms are there too, and **Add a device by address** for a network where devices don't see each other by themselves: this device's address is on This device, and the addresses found before are asked again whenever the app opens.
- **Connect offline**: two devices on one Wi-Fi or hotspot with no internet find each other by scanning each other's code once, and then send as above.
- Files are read where they are (nothing is copied before it's sent), other apps can share to it, and a transfer goes on while the app is in the background.
- **History** (the clock at the top of each section): what this device sent and received in full, the newest first, under its day; an entry opens with its files' names and, for what was received and is still where it was saved, the way to it. Kept in a file in the app's private storage (`lib/src/history.dart`), without a text's words; cleared from the page, and turned off in This device, which also clears it.
- **This device**, the third section: its name, language, light or dark, whether a history is kept, its own relay (a TURN server, typed in or from a setup link or code such as YourTURN makes; alongside the site's relays, instead of them, or for everything), and About, with the site's Privacy and Terms of use.

QR codes are read on the device by the core (`yourfile_core::qr`, rqrr) from the camera's frames (the `camera` plugin): no scanning library that reports anything to anyone. The app's own relay is reached over UDP only (`turn:`, not `?transport=tcp` or `turns:`), which is what the WebRTC library under the core supports.

```
lib/main.dart            starts the core and the interface
lib/src/app.dart         the app's frame: theme, language, direction, what the pages reach (Services)
lib/src/pages/           shell (the three sections, and what the app is handed from outside), home, share,
                         receive, nearby (Around you), offline (Connect offline), scan (the camera),
                         device (This device), relay (its own relay), about
lib/src/nearby.dart      nearby mode as the pages see it: devices, what's being sent, what's been offered
lib/src/history.dart     what was sent and received, kept on the device: the list, and whether one is kept
lib/src/names.dart       a name for this device, as the web app makes one
lib/src/widgets.dart     Pip, the cards, pills, tiles, sheets and the QR code
lib/src/theme.dart       the web app's colours and type
lib/src/i18n.dart        t() and the language, as the web app does them
lib/src/format.dart      sizes, speeds and times
lib/src/device.dart      what the device does: picking files, what other apps hand over, the folder to save
                         into, staying alive during a transfer, sharing, the clipboard, a few settings
lib/src/backend.dart     the core, as the pages see it (and as the tests fake it)
lib/src/rust/            the bridge's Dart side, generated
rust/                    the bridge's Rust side: src/api/ is written by hand, frb_generated.rs is generated
rust_builder/            builds rust/ for each platform when Flutter builds the app (cargokit)
assets/i18n/             this app's texts in every language, made from the web app's catalogs
android/                 the Android project; its Kotlin (android/app/src/main/kotlin) is the other end of
                         device.dart: the file picker, shared content and links, and TransferService
linux/ windows/ macos/   the projects for computers: Flutter's own runners, with the app's name and icon
tool/build-apks.sh       a release's APKs and its bundle for Google Play
tool/build-desktop.sh    the app for the computer it runs on, packed as a release has it
test/                    the screens with a fake core behind them, the languages, and the bridge with the real core
```

## Working on it

Flutter (the version `.github/workflows/app.yml` names), Rust with the Android targets (`rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android`) and the Android SDK with the NDK `android/app/build.gradle.kts` names.

```sh
flutter run                                   # on a phone or an emulator
flutter analyze && flutter test               # the interface, with a fake core
make app-check                                # from the repository's root: those, and the bridge with the real core
tool/build-apks.sh                            # the four release APKs and the Play bundle, into build/apks
tool/build-desktop.sh                         # the app for this computer, into build/desktop
```

- After changing `rust/src/api/`, make the bridge again: `flutter_rust_bridge_codegen generate` here (`cargo install flutter_rust_bridge_codegen --version 2.13.0 --locked`). Both generated sides are committed.
- Every text goes through `t()`, in English, as in the web app, and is translated in the web app's catalogs (`web/src/i18n/`). `node web/scripts/i18n.mjs` checks them, and `node web/scripts/i18n.mjs app` then writes this app's own (`assets/i18n/`).
- `YOURFILE_SHOTS=/some/folder flutter test test/screens_test.dart` saves a picture of every screen there, which is how a change to a screen is looked at without a phone.
- The APKs are signed with the key `android/key.properties` names (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`), which is never committed, and with the debug key without it. Releases get theirs from the repository's secrets (`.github/workflows/release.yml`).

## On a phone

- **Files to send** come from Android's picker (or from another app's share) as content addresses, not paths. `MainActivity` opens each and hands the core the open file descriptor, which it reads in place; a source that isn't a plain file (some apps only give a stream) is copied into the cache first.
- **A folder to send** comes from Android's folder picker as a tree of documents. `MainActivity` lists it, folder by folder, and hands the core each file as an open descriptor named by its path from the folder up (`Trip/Day 1/beach.raw`), which is how the receiver gets the folders back. As many files as the core sends at once (1000; 400 before Android 9, where an app may hold about a thousand descriptors of every kind): a folder with more says so, and nothing is sent.
- **What a device offers** comes up in a sheet over whatever is on screen (`lib/src/pages/request.dart`), as on the web: the code to compare with Accept and Decline, then how saving goes, then where the files went. Put away without an answer (the way back, or a tap beside it), a request is declined; while it's saving, only Cancel puts it away.
- **A transfer in the background**: while one is under way (or a link is being shared), `TransferService` runs in the foreground with a notification, a wake lock and a Wi-Fi lock, so Android doesn't stop the app. Android 15 limits such a service to a few hours a day.
- **Links**: `https://yourfile.here/<code>#<key>` opens in the app. Android does that without asking only when the site vouches for the app: set `ANDROID_APP_FINGERPRINTS` in the server's `.env` to the signing certificate's SHA-256 fingerprint (`keytool -list -v -keystore … | grep SHA256`; with Play App Signing, Google's fingerprint for the app as well, from the Play Console), and the server answers `/.well-known/assetlinks.json` with it.
- **Received files** go to `Download/yourfile.here` (Android 11 and later); on Android 10 and older, to the app's own folder, from where Share hands them on. Once they're in, **Open** opens one in the app the phone has for it (through a `FileProvider`, `res/xml/file_paths.xml`, which gives that app this file alone), and **Show files**, like This device → **Received files**, lists everything there, the newest first.
- **A hotspot of the phone's own** (Connect offline, **Make a hotspot**; `lib/src/pages/hotspot.dart`, `lib/src/hotspot.dart`), for when the two devices share no Wi-Fi. `MainActivity` asks Android for a local-only hotspot (`WifiManager.startLocalOnlyHotspot`: a network with no internet behind it, whose name and password Android makes up), and where the phone won't make one, for a Wi-Fi Direct group it owns (`WifiP2pManager.createGroup`), which other devices join as the Wi-Fi network `DIRECT-…`. The page shows the network as a QR code a camera joins it by (`WIFI:T:WPA;S:…;P:…;;`), with its name and password. It lasts until it's turned off there or the app closes. The two devices then connect as on any network: Connect offline's codes with a browser, by themselves with another copy of the app. Android gives this only to an app that may look for nearby devices: it asks for **Nearby devices** from Android 13 on (declared `neverForLocation`), and for **Location** before that, where Location must also be on in the phone's settings; the app never reads a location. Compiled, and its screens tested with a fake device; **not yet tried on a phone**.
- **Permissions**: the camera (scanning a code), notifications (the one that says a transfer is running), Nearby devices or Location (only when a hotspot is made, see above), and nothing for files: the picker and Downloads need none.
- **Settings** (name, language, appearance, pairings, whether a paired device's files are taken without asking, the addresses devices were found at, its own relay) are in a file in the app's private storage, which other apps can't read.
- **The version** This device and About show comes from the build (`--dart-define=APP_VERSION=…`, which `tool/build-apks.sh` and the workflows pass); a build for working on it shows none.
- **Check for updates** (This device) is only in the APKs from GitHub (`--dart-define=UPDATES=stable`, or `pre` to see pre-releases too: the APKs of a pre-release and the workflow's test builds). It asks GitHub's API for the releases when tapped, and offers the newest newer one's APK for the phone's kind of processor (or the universal one), which the browser downloads. The bundle for Google Play has no such check: Play updates the app, and apps from Play may not update themselves.

## On a computer

The same app, in a window the shape of a phone's screen: `flutter run -d linux` (or `windows`, `macos`) to work on it, `tool/build-desktop.sh` for what a release has. Building needs what Flutter asks of each system: on Linux `ninja-build` and `libgtk-3-dev`, on Windows Visual Studio with the C++ desktop tools and Inno Setup 6 for the setup program (`windows/installer.iss`), on macOS Xcode and CocoaPods (and both Rust targets, `aarch64-apple-darwin` and `x86_64-apple-darwin`, for one app that runs on both kinds of Mac). Windows on Arm is built on Windows on Arm, with Flutter from its repository (its downloads for Windows are for Intel/AMD) and the Rust target `aarch64-pc-windows-msvc`.

- **Files and folders to send** are picked with the system's own dialogs and go to the core as paths; a folder as its path, which the core walks.
- **Received files** go to `Downloads/yourfile.here`, and **Show in folder** opens it (there's no share sheet to hand them to).
- **A hotspot from Windows** (Connect offline, **Make a hotspot**, as on Android): `windows/runner/hotspot.cpp` starts a Wi-Fi Direct group in its legacy mode (`WiFiDirectAdvertisementPublisher` with `LegacySettings`, the Windows Runtime API that took the hosted network's place), which other devices join as an ordinary Wi-Fi network, with a name and a password of the app's making and no internet behind it. It needs a Wi-Fi adapter that's on and does Wi-Fi Direct, and says so where there is none. `hotspot_check` (built with the app, not packed with it) makes one the same way and says how it went; the App workflow runs it on a machine with no Wi-Fi, where it has to answer "none" and end. **On a computer that has Wi-Fi it hasn't been tried.** macOS has no such thing: Apple gives apps no way to make a Wi-Fi network (the call that made computer-to-computer networks stopped working in macOS 11). On Linux NetworkManager could (`nmcli device wifi hotspot`); the app doesn't use it yet.
- **Running in the background**: closing the window leaves the app running, ready to receive (This device, **Keep running when the window is closed**: on unless turned off on Windows and macOS, off unless turned on on Linux). Windows keeps an icon in the notification area (click to open, right-click for Open and Quit; the first close says so in a note), macOS one in the menu bar (the Dock icon opens the window too), and where there's nowhere to show one (on Linux, often, or before Windows' taskbar is up, when the icon is added once it is), starting the app again brings the window back. **Start with the computer** starts it hidden, in the background, when the person signs in: Windows' Run entry for the person (which the uninstaller takes away), a LaunchAgent on macOS (`~/Library/LaunchAgents/app.yourfile.here.plist`, `open -g … --args --hidden`), an XDG autostart entry on Linux (`~/.config/autostart/app.yourfile.here.desktop`, which starts an AppImage from its own file: what runs is unpacked somewhere new each time). When something arrives while the window is hidden, it shows without taking the focus and asks for attention (the taskbar flashes, the Dock icon bounces, Linux marks it urgent). **Keep this window on top** does what it says (not on Wayland).
- **One copy at a time**: a second one hands its files to the first and ends (Windows: a named mutex, then `WM_COPYDATA` to the first copy's window, `main.cpp`; Linux: GApplication over the session bus, so not where there's none; macOS does it itself). That's how files come in from the system: Explorer's **Send to → yourfile.here** (the setup program adds it), **Open with** in a file manager, a file dropped on the Dock icon or sent from Finder's **Services → Send with yourfile.here** on macOS, and files dragged onto the window on all three. They come up as a phone's shared files do: a link for them, or a device nearby.
- **What a phone has and a computer doesn't**: links that open in the app, and the notification of a transfer in the background. A QR code is pasted as its link instead of scanned.
- **A release has** a setup program for Windows on Intel/AMD and one for Windows on Arm (`yourfile.here-<version>-windows-x64-setup.exe`, `-windows-arm64-setup.exe`), a disk image for macOS (`-macos.dmg`, with `yourfile.here.app` to drag into Applications), and for Linux on Intel/AMD and on Arm three kinds (`-linux-x64.…`, `-linux-arm64.…`): a folder to unpack (`.tar.gz`), a package for Debian, Ubuntu and the systems made from them (`.deb`: the app in `/opt/yourfile.here`, `yourfile.here` on the PATH, and an entry with its icon in the menu; `tool/package-linux.sh`), and an AppImage, one file to run. No zips. The setup program installs for the person running it without an administrator (or for everyone, if they choose), adds a Start menu entry, and a newer one installs over an older one, closing the app first. **Check for updates** offers the newer file of the same kind: on Windows on Arm its own, else the Intel/AMD one; on Linux the kind it came as (an AppImage says so in `APPIMAGE`, the package's app is in `/opt/yourfile.here`), for its processor.
- **None is signed with a developer's certificate**, so Windows (SmartScreen: More info, Run anyway) and macOS (System Settings, Privacy & Security, Open Anyway) ask before they open one the first time. macOS also asks once whether the app may find devices on the local network.
- **Nobody has tried them by hand yet.** The App workflow builds each one and uses it as a person would: on Windows (Intel/AMD and Arm) it runs the setup program, starts the installed app, sends it a file the way **Send to** does (a second copy, which must hand it over and end), closes its window (the app must keep running, hidden) and uninstalls it again, which must take **Send to** away too; on macOS it opens the disk image, copies the app out, starts it and opens a file with it (no second copy may start); on Linux (Intel/AMD and Arm) it starts the unpacked app, then a second copy with a file, which must hand it over and end, then installs the package, checks its menu entry, starts it from the PATH and removes it again, and starts the AppImage. Each must still be running some seconds later, and a picture of the screen is kept beside the build. The bridge and the core are tested on Linux (`make app-check`).

## On a TV and a Chromebook

- **The same app**: the APKs (and the bundle for Google Play) are the ones for phones. It says it works without a touch screen, a camera or Wi-Fi (`uses-feature … android:required="false"` in the manifest, including the camera plugin's `android.hardware.camera.any`), so a TV with a remote and a Chromebook with a keyboard and mouse can install it.
- **On a TV** (Android TV and Google TV; `Device.tv`, from Android's UI mode): it's in the TV's row of apps with its banner (`LEANBACK_LAUNCHER`, `res/drawable-xhdpi/banner.png`), opens on **Around you**, ready to receive, and other devices show it as a computer, since it stays where it is. The remote moves between buttons, and the one it's on has a ring; its middle button accepts what's offered, as Enter does on a computer, and Back declines. What arrived opens in the TV's own app for it (**Open**: photos, videos), and **Received files** (This device) lists everything in `Download/yourfile.here`. A TV has no file picker, so what it sends is chosen from what it received. There's no **Scan QR** (no camera) and no Share.
- **On a Chromebook**: Android apps run in windows. This one opens the shape of a phone's screen (480 by 860), can be resized, and works with a keyboard and mouse: Enter accepts what's offered, Escape declines. The web app installed from Chrome is the other way in, with ChromeOS's share menu and the Files app's **Open with** (`docs/ARCHITECTURE.md`).
- **Not tried on a TV or a Chromebook yet.** There's no TV emulator in the App workflow: Google's TV system images for x86 computers are 32-bit, which Flutter doesn't build for, and its arm64 runners can't run an emulator. It checks instead that the APK says what puts it on a TV and a Chromebook (`aapt2 dump badging`: in the TV's row of apps, with a banner, no hardware required, a window size), and the interface's tests go through it on a TV's screen with a remote (`test/nearby_test.dart`).

## Google Play

A release has `yourfile.here-<version>-android.aab` beside the APKs: the bundle Play takes, signed with the same key (which Play then treats as the upload key). In the Play Console: create the app with the package name `app.yourfile.here`, upload the bundle to a track, and fill in the listing. What the forms ask: the app collects no data and has no accounts; files go from one device to the other and aren't kept by the site; its privacy text is the site's (About → Privacy). The foreground service is of the "data sync" kind, for transfers the person started.

## Not yet

Two Android phones finding each other over Wi-Fi Direct with no network at all (one of them makes a hotspot instead, as above), carrying on a transfer after the app was closed in the middle of it (a connection that drops comes back by itself for up to two minutes, and the transfer goes on from where it was), a notification when something is offered while the app is in the background, and iOS.
