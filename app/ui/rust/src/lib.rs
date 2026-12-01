//! The app's core (`yourfile-core`) as the Flutter interface sees it. What's
//! in `api` is what Dart can call; `frb_generated.rs` is written by
//! `flutter_rust_bridge_codegen generate` (run it in `app/ui` after changing `api`).

pub mod api;
mod frb_generated;
