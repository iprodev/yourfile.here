# The yourfile.here app

The native app: a Rust core that speaks the same protocol as the web app (`docs/PROTOCOL.md`), and a Flutter interface on it, for Android, Windows, macOS and Linux. It works with yourfile.here in a browser on the other end, and between two apps it uses a faster way the browser can't: QUIC, on the local network and over the internet.

## So far

`core/` (`yourfile-core`):

- the protocol's bytes and arithmetic: data channel frames and acknowledgements, offers and the paths a receiver uses, link keys and link mode's sealed frames, and nearby mode's short code, checked by `core/tests/vectors.rs` against `protocol/vectors/`, the worked examples the web app's own code makes;
- the transfer, both ends, with no I/O of its own (`transfer/`), files on disk to send and a folder to receive into (`files.rs`);
- the connection (`net/`): the server's signaling, its ICE servers, and WebRTC with [webrtc-rs](https://github.com/webrtc-rs/webrtc), which brings in the site's relay only when a direct path doesn't work, and brings a dropped connection back, as the web app does;
- link mode, both ends (`share.rs`, `receive.rs`);
- lanes, both ends (`net/lanes.rs`; `transfer/outgoing.rs` decides what goes on which, `net/sending.rs` hands it over): on a path that isn't local, up to seven more connections, opened and answered as the web app does it, with what a lane that goes away carried sent again on the others;
- nearby mode (`nearby.rs`): this device among the others on its network, paired with it or in its room, sending to one and taking what one sends, with the six-digit code both screens show;
- between two apps (`direct.rs`, `net/mdns.rs`, `net/p2p.rs`): a transfer between two apps goes over QUIC with [iroh](https://iroh.computer) and BBR's congestion control, short code and all. Nearby, each announces itself on the network over mDNS and finds the others without the server; over the internet, the site's relay for apps introduces the two so they can connect directly (hole punching) and carries their connection where they can't. Through the server over WebRTC if QUIC can't reach the other (`--no-direct` turns it off). Across a path of 50 ms that loses 0.5% of its packets it's about 12 times as fast as WebRTC with all its lanes, and 1.5 times with no loss (`web/e2e/p2p-bench.mjs`);
- Connect offline (`offline.rs`): two devices on one Wi-Fi or hotspot, with no server, by the codes they show each other; transfers between them are nearby mode's;
- this device's own relay (`net/relay.rs`), as the web app has it: alongside the site's relays, instead of them, or for everything; setup links; and a check that asks it for a session (and tells a wrong password from no answer);
- reading a QR code from a camera frame (`qr.rs`);
- what it says it speaks, and reads of the other side (`speaks.rs`): the protocol's version and capabilities.

`cli/` (`yourfile-cli`) is the core from a terminal. It sends to and receives from the web app, and another of itself, with a link, nearby, or with no server at all (Connect offline):

```sh
cd app
cargo build --release
./target/release/yourfile-cli send photo.jpg Trip/ --text "From the trip"   # prints a link
./target/release/yourfile-cli receive 'https://yourfile.here/abcde#…' --out ~/Downloads
./target/release/yourfile-cli nearby --name "Desk" --out ~/Downloads              # seen by devices nearby; saves what they send
./target/release/yourfile-cli nearby --to "Quiet Otter" photo.jpg                # sends to the device with that name
./target/release/yourfile-cli offline --out ~/Downloads                          # no server: prints an invitation, reads the answer
./target/release/yourfile-cli offline --join 'YF1|o|…' photo.jpg                 # joins one, prints the answer, sends
```

`--relay` (with `--relay-user`, `--relay-password` and `--relay-use alongside|instead|always`, or a setup link alone) gives it its own relay, and `relay-check` asks that relay for a session. `--site` uses another copy of the site, `--once` stops after the first delivery, `nearby --room CODE` (or `--room new`) joins a room, `nearby --p2p-port N` gives its QUIC endpoint that port and `--to-addr IP:PORT` reaches the other app at that address only, `--no-mdns` doesn't look for other apps on the network, so they meet through the site's relay for apps (and with `--relay-only` stay on it), `nearby --find 192.168.1.20` finds another app at that address on its network, for one where they don't see each other by themselves (its own address is in the `me` event), and in nearby mode it says how it stands with that relay and, when a transfer ends, which way it went (QUIC through the relay or directly, or WebRTC) and how fast, and `--json` prints one JSON object per line (in nearby mode a script then answers each request on stdin: `accept <sid>` or `decline <sid>`; a request says `"paired": true` when it's from a device this one paired with that proved it, which the app saves without asking; and `pair` asks it on stdin whether the other device shows the same code: `confirm` or `cancel`), which is how `web/e2e/native.mjs` drives it against real browsers, directly and through a relay of its own when coturn is installed (`make app && make e2e E2E_SUITES=native` from the repository's root), and how `web/e2e/live-p2p.mjs` checks the live site's relay for apps (the **Live check** workflow runs it from outside).


**Always ready to receive.** A home server, a NAS or a Raspberry Pi can take what your devices send, and nothing from anyone else: pair it once with each of them, then leave it in nearby mode with `--paired`.

```sh
yourfile-cli pair --name "Home server"            # shows a code: type it on the other device, under Pair a device
yourfile-cli pair --name "Home server" 123456     # or type the code the other device shows
yourfile-cli nearby --name "Home server" --paired --out ~/Inbox
yourfile-cli pair --list                          # the devices it's paired with; pair --forget NAME (or all) ends a pairing
```

Once the code is typed, both show a second code, made from what the two sent each other: `pair` asks whether the other device shows the same one (answer `y`), and the other device's **Pair** confirms it there. The pairings are kept in a file only its owner can read: `--state`, or `YOURFILE_STATE`, or else `yourfile.here/cli.json` in the settings folder (`~/.config` on Linux, `~/Library/Application Support` on macOS, `%APPDATA%` on Windows), each with the secret only the two devices know. With `--paired`, what a paired device sends is saved without asking, and anything else is turned down; a paired device is one that proves it knows that secret, never one the server only says is paired, as for the web app and the app (`docs/PROTOCOL.md`, "Pairing"). One paired with a version from before 0.15.0 has no secret, so `--paired` turns it down until the two pair again (`pair --list` says which). Before it takes anything, it checks there's room on the disk for it, with 64 MB to spare.

A release has the program for Linux on Intel/AMD, 64-bit Arm, 32-bit Arm and RISC-V, each one static program that needs nothing else (`yourfile.here-cli-<version>-linux-x64.tar.gz`, `-linux-arm64`, `-linux-armv7`, `-linux-riscv64`), one for both kinds of Mac (`-macos.tar.gz`; one downloaded with a browser is stopped by Gatekeeper until `xattr -d com.apple.quarantine yourfile-cli`), and Windows on Intel/AMD and on Arm (`-windows-x64.exe`, `-windows-arm64.exe`). `tool/build-cli.sh` builds them (Linux's with cargo-zigbuild), and `yourfile-cli --version` says which version it is. CI builds each one on every change and starts it (Linux's other kinds under QEMU).

As a service that starts with the computer (systemd), for the person whose files they'll be, after pairing as that person:

```ini
# /etc/systemd/system/yourfile.service
[Unit]
Description=yourfile.here, ready to receive from paired devices
Wants=network-online.target
After=network-online.target

[Service]
User=pi
ExecStart=/usr/local/bin/yourfile-cli nearby --name "Home server" --paired --out /home/pi/Inbox
Restart=always

[Install]
WantedBy=multi-user.target
```

Or with Docker (a NAS's, say), from the image each release has for those four kinds of Linux processor, `ghcr.io/iprodev/yourfile-cli` (`app/cli/Dockerfile`: the program alone, with its pairings in `/state` and what arrives in `/inbox`). On the host's network, so devices nearby find it:

```sh
mkdir -p ~/yourfile ~/Inbox
docker run --rm -it --network host --user "$(id -u):$(id -g)" -v ~/yourfile:/state \
  ghcr.io/iprodev/yourfile-cli pair --name "Home server"   # -it: it asks whether the codes match
docker run -d --name yourfile --restart unless-stopped --network host --user "$(id -u):$(id -g)" \
  -v ~/yourfile:/state -v ~/Inbox:/inbox ghcr.io/iprodev/yourfile-cli
```

`ui/` (`yourfile`) is the app itself, in Flutter, for Android (phones, TVs and Chromebooks), Windows, macOS and Linux, with the core underneath through `ui/rust`, the bridge between the two: sending by link and opening one, the devices around you, and Connect offline, as the web app has them, and what an app adds (other apps and the system hand it files, links open in it on a phone, transfers go on in the background, files are read where they are, and on a computer it keeps running to receive). See `ui/README.md`. A release has its APKs (arm64-v8a, armeabi-v7a, x86_64 and a universal one), the bundle for Google Play, and the setup programs, disk image and Linux packages (for Intel/AMD and Arm) for computers, and every change to the app builds them to try (the **App** workflow's artifacts).

Checks:

```sh
cd app
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
make -C .. app-check        # the interface and the bridge; needs Flutter
```

## Not yet

The interface for iOS. In link mode the core tells the other side this device's own addresses, which a browser keeps behind `.local` names (in nearby mode it tells only devices on its network, as the web app does). See the roadmap whiteboard for the order, and `ui/README.md` for what the Android app doesn't do yet. Between two apps whose only way is through the TURN relay at both ends, webrtc-rs's SCTP gets less through on one connection than a browser's would (try it with `--no-direct --relay-only` on both); lanes make up for much of that, and two apps talk over QUIC instead wherever the site has a relay for apps. Hole punching between two apps behind real home and mobile routers hasn't been tried yet, only in the test suites.
