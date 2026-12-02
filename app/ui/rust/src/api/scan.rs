//! Reading a QR code from the camera, on the device (yourfile_core::qr).

/// What the QR code in a camera frame says, if one reads: the frame's
/// brightness (the Y plane), `height` rows of `stride` bytes, `width` of each
/// the picture. Runs off the interface's thread.
pub fn read_qr(width: u32, height: u32, stride: u32, luma: Vec<u8>) -> Option<String> {
    yourfile_core::qr::read(width as usize, height as usize, stride as usize, &luma)
}
