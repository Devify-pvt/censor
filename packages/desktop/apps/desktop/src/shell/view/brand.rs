//! The Censor marks: the original app-menu logo and the chrome mascot used above the new-session composer.

use rune::{El, el};

/// The shared app-menu mark at `size` pt, left to right in every language.
pub(crate) fn mark(size: f32) -> El {
    static MARK: std::sync::OnceLock<rune::Image> = std::sync::OnceLock::new();
    image(size, &MARK, include_bytes!("../../../assets/censor-mark.png"))
}

/// The polished chrome mascot shown only above the new-session composer.
pub(crate) fn welcome_mark(size: f32) -> El {
    static MARK: std::sync::OnceLock<rune::Image> = std::sync::OnceLock::new();
    image(size, &MARK, include_bytes!("../../../assets/censor-welcome.png"))
}

fn image(size: f32, image: &std::sync::OnceLock<rune::Image>, bytes: &'static [u8]) -> El {
    let image = image.get_or_init(|| {
        let cache = rune::ImageCache::new(std::sync::Arc::new(|| {}));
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
