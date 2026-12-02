//! Reading a QR code from a camera frame, on the device: a link's code, a
//! Connect offline code, a relay's setup code. Only the frame's brightness is
//! needed (the Y plane a camera gives).

/// What the QR code in a grayscale frame says, if there's one that reads:
/// `luma` is `height` rows of `stride` bytes, the first `width` of each the
/// picture. The first code found that reads as text.
pub fn read(width: usize, height: usize, stride: usize, luma: &[u8]) -> Option<String> {
    if width == 0 || height == 0 || stride < width || luma.len() < stride * (height - 1) + width {
        return None;
    }
    let mut image = rqrr::PreparedImage::prepare_from_greyscale(width, height, |x, y| luma[y * stride + x]);
    image
        .detect_grids()
        .into_iter()
        .find_map(|grid| grid.decode().ok().map(|(_, text)| text))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A code as a camera might see it: on a page, in a bigger grey frame,
    /// each module some pixels wide, with rows padded past the picture.
    fn frame(text: &str, scale: usize) -> (usize, usize, usize, Vec<u8>) {
        let code = qrcode::QrCode::new(text.as_bytes()).unwrap();
        let modules = code.width();
        let colors = code.to_colors();
        let (margin, page) = (40, 4 * scale);
        let side = modules * scale + 2 * page;
        let (width, height, stride) = (side + 2 * margin, side + 2 * margin + 10, side + 2 * margin + 16);
        let mut luma = vec![120u8; stride * height];
        for y in 0..side {
            for x in 0..side {
                let (mx, my) = (x as isize - page as isize, y as isize - page as isize);
                let dark = mx >= 0
                    && my >= 0
                    && (mx as usize) < modules * scale
                    && (my as usize) < modules * scale
                    && colors[(my as usize / scale) * modules + mx as usize / scale] == qrcode::Color::Dark;
                luma[(y + margin) * stride + x + margin] = if dark { 20 } else { 235 };
            }
        }
        (width, height, stride, luma)
    }

    #[test]
    fn codes_the_app_shows() {
        for text in [
            "https://yourfile.here/a8d6w#EBESExQVFhcYGRobHB0eHw",
            // A Connect offline invitation, about as long as they get.
            "YF1|o|AbCd|0123456789abcdefABCDEF+/|AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHv8|p|0|192.168.1.20 5003,2001:db8::5 5001,203.0.113.7 5002,10.0.0.4 5004,fd00::9 5005",
            "https://yourfile.here/#device/relay=eyJ1IjpbInR1cm46MTkyLjE2OC4xLjEwOjM0NzgiXSwibiI6Im1lIiwicCI6InBhc3MiLCJtIjoiYWxvbmdzaWRlIn0",
        ] {
            let (w, h, stride, luma) = frame(text, 4);
            assert_eq!(read(w, h, stride, &luma).as_deref(), Some(text));
        }
    }

    #[test]
    fn nothing_to_read() {
        assert_eq!(read(64, 48, 64, &vec![128u8; 64 * 48]), None);
        assert_eq!(read(64, 48, 64, &[0u8; 10]), None);
        assert_eq!(read(0, 0, 0, &[]), None);
    }
}
