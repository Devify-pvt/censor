//! Fallback panel shown when the bundled Plugins marketplace plugin is unavailable.
//! The real Plugins page is the marketplace plugin's `plugins` dialog rendered by
//! `plugin_host::ui::panel_dialog` for `Route::Plugins`.

use opencode_ui::palette::Pal;
use rune::{El, TextStyle, col, text};

use crate::App;

const PAGE_BG: fn(&Pal) -> rune::Color = |p| p.bg_base;

pub fn page(s: &App, p: &Pal, panel_sz: [f32; 2]) -> El {
    let hint = s
        .plugins
        .find("marketplace")
        .and_then(|i| s.plugins.list[i].life.why())
        .filter(|why| !why.is_empty())
        .map(|why| format!("Marketplace failed to load: {why}"))
        .unwrap_or_else(|| "If the Marketplace does not appear, reload it from Settings → Extensions → Plugins.".to_owned());
    col()
        .key("plugins-panel")
        .w_full()
        .h(panel_sz[1].max(1.0))
        .px(32.0)
        .py(28.0)
        .gap(8.0)
        .fill(PAGE_BG(p))
        .child(text("Plugins").font(TextStyle::new(22.0, 500.0).lh(28.0)).color(p.text))
        .child(text(hint).font(TextStyle::new(13.0, 440.0).lh(18.0)).color(p.muted))
}
