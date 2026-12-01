# The yourfile.here app

The native app: a Rust core that speaks the same protocol as the web app (`docs/PROTOCOL.md`), with a Flutter interface to come. It works with yourfile.here in a browser on the other end, and between two apps it will use faster ways the browser can't (QUIC on the local network, and over the internet).

## So far

`core/` (`yourfile-core`):

- the protocol's bytes and arithmetic: data channel frames and acknowledgements, offers and the paths a receiver uses, link keys and link mode's sealed frames, and nearby mode's short code, checked by `core/tests/vectors.rs` against `protocol/vectors/`, the worked examples the web app's own code makes;
- the transfer, both ends, with no I/O of its own (`transfer/`), files on disk to send and a folder to receive into (`files.rs`);
- the connection (`net/`): the server's signaling, its ICE servers, and WebRTC with [webrtc-rs](https://github.com/webrtc-rs/webrtc), which brings in the site's relay only when a direct path doesn't work, and brings a dropped connection back, as the web app does;
- link mode, both ends (`share.rs`, `receive.rs`).

`cli/` (`yourfile-cli`) is the core from a terminal. It sends to and receives from the web app, and another of itself:

```sh
cd app
cargo build --release
./target/release/yourfile-cli send photo.jpg Trip/ --text "From the trip"   # prints a link
./target/release/yourfile-cli receive 'https://yourfile.here/abcde#…' --out ~/Downloads
```

`--site` makes the link on another copy of the site, `--once` stops after the first delivery, and `--json` prints one JSON object per line, which is how `web/e2e/native.mjs` drives it against real browsers, directly and through a relay of its own when coturn is installed (`make app && make e2e E2E_SUITES=native` from the repository's root).

Checks:

```sh
cd app
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

## Not yet

Lanes (the extra connections on a slow path), nearby mode, offline mode, a relay of one's own, and the Flutter interface, starting with Android. See the roadmap whiteboard for the order. Between two apps whose only way is through the relay at both ends, webrtc-rs's SCTP gets far less through than a browser's would (try it with `--relay-only` on both); two apps will talk over QUIC instead.
