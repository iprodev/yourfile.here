pub mod nearby;
pub mod relay;
pub mod scan;
pub mod transfer;

#[flutter_rust_bridge::frb(init)]
pub fn init_app() {
    flutter_rust_bridge::setup_default_user_utils();
}
