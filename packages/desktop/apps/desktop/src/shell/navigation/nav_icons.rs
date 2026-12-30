//! Sidebar navigation action icons: clean outline glyphs matching the left
//! sidebar's curved, minimal visual style. Strokes use `currentColor` so each
//! row's ink tint (faint at rest, bright when active) applies.

use rune::Icon;

/// Rounded square with a diagonal pencil (New session).
pub(crate) static NEW_SESSION: Icon = Icon {
    name: "nav-new-session",
    view: 20.0,
    body: r##"<g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2.5" width="15" height="15" rx="3.5"/><path d="M13.5 6.5 8 12"/><path d="M8 12 6.8 15 9.8 13.8"/></g>"##,
};

/// Three narrow vertical rounded books of slightly different widths (Projects).
pub(crate) static PROJECTS: Icon = Icon {
    name: "nav-projects",
    view: 20.0,
    body: r##"<g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="3.4" height="12" rx="1.3"/><rect x="8" y="4" width="4" height="12" rx="1.3"/><rect x="13.8" y="4" width="3.2" height="12" rx="1.3"/></g>"##,
};

/// Circular plugin/connection symbol with an at-sign style swirl inside (automation).
pub(crate) static AUTOMATION: Icon = Icon {
    name: "nav-automation",
    view: 20.0,
    body: r##"<g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7.2"/><path d="M13 7.5v5a3 3 0 0 1-6 0v-2a3 3 0 0 1 6 0"/></g>"##,
};

/// Rounded window with three vertical bars (session details toggle).
pub(crate) static DETAILS: Icon = Icon {
    name: "nav-details",
    view: 20.0,
    body: r##"<g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="2.5" width="15" height="15" rx="3.5"/><path d="M7 13.5v-3M10 13.5V7M13 13.5v-5"/></g>"##,
};

/// Four hollow circles in a 2x2 grid (plugins).
pub(crate) static PLUGINS: Icon = Icon {
    name: "nav-plugins",
    view: 20.0,
    body: r##"<g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.3"/><circle cx="14" cy="6" r="2.3"/><circle cx="6" cy="14" r="2.3"/><circle cx="14" cy="14" r="2.3"/></g>"##,
};
