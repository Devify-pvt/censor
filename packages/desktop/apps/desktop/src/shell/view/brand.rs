//! The Censor mark (`assets/censor-mark.png`), shared by the new-session wordmark and the
//! titlebar's app-menu trigger so both draw the same logo from one decoded image.

use rune::{El, el};

/// The Censor mark at `size` pt, left to right in every language (it is a logo, not text).
pub(crate) fn mark(size: f32) -> El {
    static MARK: std::sync::OnceLock<rune::Image> = std::sync::OnceLock::new();
    let image = MARK.get_or_init(|| {
        let cache = rune::ImageCache::new(std::sync::Arc::new(|| {}));
        let bytes: &'static [u8] = include_bytes!("../../../assets/censor-mark.png");
        let owned: std::sync::Arc<[u8]> = std::sync::Arc::from(bytes);
        let image = cache.load(owned);
        let _ = image.wait();
        image
    });
    el()
        .size(size, size)
        .pixels_fit(image.pixels(), rune::SurfaceFit::Fit)
        .dir(rune::Direction::Ltr)
        .unmirrored()
        .a11y_hidden()
}
