# The yourfile.here app

The native app: a Rust core that speaks the same protocol as the web app (`docs/PROTOCOL.md`), with a Flutter interface to come. It works with yourfile.here in a browser on the other end, and between two apps it will use faster ways the browser can't (QUIC on the local network, and over the internet).

## So far

`core/` (`yourfile-core`) has the parts of the protocol that are bytes and arithmetic: data channel frames and acknowledgements, offers and the paths a receiver uses, link keys and link mode's sealed frames, and nearby mode's short code. `core/tests/vectors.rs` checks them against `protocol/vectors/`, the worked examples the web app's own code makes, so the two say the same thing byte for byte.

```sh
cd app
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

Next: the connection (WebRTC through the site's signaling, with webrtc-rs) and the transfer itself, so the core can send to and receive from a browser. See the roadmap whiteboard for the phases after that.
