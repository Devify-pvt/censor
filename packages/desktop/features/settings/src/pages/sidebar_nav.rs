//! Settings > Preferences navigation rows. The sidebar's own List options menu holds the
//! navigation settings (tabs or list, sort), so the page contributes none.

use opencode_ui::palette::Pal;
use opencode_ui::popup::PopupHost;
use rune::El;

use crate::host::SettingsHost;
use crate::preferences::PreferenceRow;

pub(crate) const PREFERENCES: &[PreferenceRow] = &[];

/// Navigation rows at the top of Settings > Preferences (none).
pub(crate) fn rows<H: SettingsHost + PopupHost + 'static>(_s: &H, _p: &Pal) -> Vec<(&'static str, El)> {
    Vec::new()
}
