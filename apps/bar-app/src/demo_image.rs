//! Test JPEG for `--demo-alert` (no service).

use image::codecs::jpeg::JpegEncoder;
use image::{ColorType, ImageBuffer, Rgb};

/// Solid reception-like colour JPEG (640×360).
pub fn demo_jpeg_bytes() -> Vec<u8> {
    let width: u32 = 640;
    let height: u32 = 360;
    let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_fn(width, height, |x, y| {
        Rgb([
            40,
            90 + u8::try_from(x % 80).unwrap_or(0),
            120 + u8::try_from(y % 40).unwrap_or(0),
        ])
    });
    let mut out = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut out, 85);
    enc.encode(img.as_raw(), width, height, ColorType::Rgb8.into())
        .expect("jpeg encode");
    out
}
