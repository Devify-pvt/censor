use super::*;

/// Whether the new-session Easter egg is live and requires mounting the composer inline outside
/// `RetainedRegion`.
pub(super) fn egg_live(s: &App) -> bool {
    #[cfg(not(target_arch = "wasm32"))]
    {
        s.kernel.slots.untracked(&crate::egg::EGG).live.is_some()
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = s;
        false
    }
}

/// Untracked inputs shared between `draft` and its nested `draft-composer` region.
pub(super) fn composer_stamp(s: &App, p: &Pal) -> u64 {
    use std::hash::{Hash, Hasher};
    let missing = crate::location_missing::replaces_composer(s);
    let slot = s.kernel.slots.try_untracked(&super::composer::COMPOSER_EDITOR_REGION);
    let retained = !missing && !egg_live(s) && slot.is_some();
    // Refresh during every `Route::Draft` full view pass (including `draft_region` cache hits)
    // so `composer_on_change` re-arms `retained_only` once the sidebar has rendered the new title.
    if let Some(slot) = slot {
        slot.last_draft_title_hash
            .set(retained.then(|| super::composer::draft_title_hash(s)));
    }
    // When falling back to a plain inline composer (egg active or region slot absent), keep
    // stamping raw `s.composer` version because `composer_edit` reads it untracked.
    let fallback_edit_ver = (!missing && !retained).then(|| rune::Tracked::version(&s.composer));
    let mut h = std::hash::DefaultHasher::new();
    (
        super::shell_region_stamp(p),
        session_view::style::dock_w().to_bits(),
        (s.narrow(), s.layout.narrow.sm()),
        crate::speech::listening(s),
        super::project_servers_stamp(),
        (
            crate::plugin_host::composer_surfaces_version(s),
            crate::plugin_host::ui::tooltip::slot_version_any(s, &["pill:"]),
            crate::plugin_host::services::composer_state::ghost_version(s),
        ),
        (
            s.kernel.slots.version(&crate::egg::EGG),
            s.kernel.slots.version(&crate::new_worktree::NEW_WORKTREE),
            s.kernel.slots.version(&crate::location_missing::LOCATION_MISSING),
            missing,
            retained,
            super::draft_location::used_state(),
            s.draft_project().is_some_and(|proj| opencode_kit::model::project_git(&proj.id)),
        ),
        super::composer::selected_model_badge(s),
        (
            super::composer::composer_chrome_stamp_hash(s),
            super::composer::composer_draft_body_hash(s, p),
            fallback_edit_ver,
            super::composer::composer_launch_token(s),
        ),
    )
        .hash(&mut h);
    h.finish()
}

/// Only the swap that launches the session retires the draft this way. Rune has already
/// lifted the prompt and matched the composer, leaving the wordmark and location below
/// them. Clear the old ink before the dock passes it, so it can't reappear above the dock.
pub(crate) fn draft_handoff(s: &App, panel: El) -> El {
    use rune::{Curve, Easing, Transition};
    if let Route::Session { id, .. } = rune::Tracked::untracked(&s.route)
        && !s.settings_open()
        && rune::Tracked::untracked(&s.queue.starts).header_launching(id)
        && super::composer::composer_launch_token(s).is_some()
    {
        // The tray clears first. A broad feather passes up through the wordmark
        // as the whole page drifts down and slightly across, under the prompt.
        let mut exit = Transition::offset(1.5, 6.0).combined(Transition::opacity());
        exit.removal.reveal = Some(rune::Reveal { edge: rune::Edge::Top, feather: 288.0 });
        panel.child_exit(exit).child_exit_motion(Curve::tween(0.14, Easing::LINEAR))
    } else {
        panel
    }
}

fn draft_heading() -> El {
    el().key("draft-heading")
        .absolute(0.0, 0.0)
        .w_full()
        .h(1.0)
        .role("heading")
        .level(1)
        .label_static(opencode_i18n::t!("command.session.new"))
}

/// The person's name from the system account, first word, title-cased.
fn system_user_name() -> String {
    let raw = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_default();
    let first = raw.split_whitespace().next().unwrap_or("");
    let mut chars = first.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().chain(chars.flat_map(|c| c.to_lowercase())).collect(),
        None => "there".to_owned(),
    }
}

/// The Censor mark over the new-session greeting, the same logo the titlebar's app menu shows.
fn logo() -> El {
    super::brand::mark(56.0)
}

fn greeting(p: &Pal) -> El {
    let font = TextStyle { size: H2.size + 5.0, ..H2 };
    text(format!("Welcome back, {}. Where should we pick up?", system_user_name()))
        .key("draft-greeting")
        .font(font)
        .color(p.text)
        .align(Align::Center)
}

/// The new-session page, as Desktop's `new-session/view.tsx`: the greeting in the middle and
/// the composer below it, with where the session will start inside the composer's card, and the
/// wordmark's Easter egg (`egg`) about them while it's out.
pub(crate) fn draft_page(s: &App, p: &Pal, _panel_sz: (f32, f32)) -> El {
    // A server that refused our credentials or runs an incompatible version covers the draft
    // (`new-session/route.tsx:42-102`); one that's away leaves it mounted and editable.
    if let Route::Draft(id) = &*s.route
        && let Some(tab) = s.tab(id)
        && let Some(cover) = super::server_unavailable::cover(&tab.server)
    {
        if let Some(slot) = s.kernel.slots.try_untracked(&super::composer::COMPOSER_EDITOR_REGION) {
            slot.last_draft_chrome_stamp.set(None);
            slot.last_draft_submit_flags.set(None);
            slot.last_draft_multiline_fade.set(false);
            slot.last_draft_title_hash.set(None);
        }
        return col()
            .key("draft")
            .transition(rune::Transition::none())
            .grow(1.0)
            .w_full()
            .children(crate::speech::listening(s).then(draft_heading))
            .child(super::server_unavailable::panel(p, cover, &tab.server, Some(id)));
    }
    // The wordmark that used to sit 25.375% down the panel is removed. The composer keeps the
    // location row inside its card (the App's `composer_header`), so nothing is threaded here
    // for it: isolate the subtree from raw `panel_sz` and reuse it across sidebar toggles.
    let missing = crate::location_missing::replaces_composer(s);
    let egg = egg_live(s);
    if let Some(slot) = s.kernel.slots.try_untracked(&super::composer::COMPOSER_EDITOR_REGION) {
        let retained = !missing && !egg;
        slot.last_draft_chrome_stamp
            .set(retained.then(|| super::composer::composer_chrome_stamp_hash(s)));
        if !retained {
            slot.last_draft_submit_flags.set(None);
            slot.last_draft_multiline_fade.set(false);
        }
    }
    let wrap = rune::region_with("draft-composer", composer_stamp(s, p), || {
        // Desktop's dock width (`--container-session` less its sides), the same the session
        // page's composer takes, rather than a wider page-only cap.
        let primary = if missing {
            crate::location_missing::panel(s, p).max_w(session_view::style::dock_w())
        } else if !egg
            && let Some(slot) = s.kernel.slots.try_untracked(&super::composer::COMPOSER_EDITOR_REGION)
        {
            composer_retained(s, p, &slot.draft_region, &slot.draft_submit_region).max_w(session_view::style::dock_w())
        } else {
            composer(s, p).max_w(session_view::style::dock_w())
        };
        #[cfg(not(target_arch = "wasm32"))]
        {
            let composer = crate::egg::view::composer_part(s, primary);
            let composer = if egg { composer.paint_order(1) } else { composer };
            let wrap = col()
                .key("draft-composer")
                .w_full()
                .mt(32.0)
                .child(composer)
                .children(crate::egg::view::front(s));
            crate::egg::view::composer_wrap(s, wrap)
        }
        #[cfg(target_arch = "wasm32")]
        col().key("draft-composer").w_full().mt(32.0).child(primary)
    });
    let draft_pills = match &*s.route {
        Route::Draft(id) => crate::plugin_host::draft_pill_views(s, p, id),
        _ => Vec::new(),
    };
    let after = crate::plugin_host::draft_composer_after_slots(s, p);
    let content = col()
        .key("draft-content")
        .w_full()
        .max_w(session_view::style::dock_w())
        .children((!draft_pills.is_empty()).then(|| {
            row().key("activity-lane").w_full().mt(16.0).mb(-24.0).gap(6.0).center_y().children(draft_pills)
        }))
        .children({
            let before = crate::plugin_host::composer_before_slots(s, p, true);
            (!before.is_empty()).then(|| col().key("plugin-composer-before").w_full().mt(16.0).mb(-20.0).gap(6.0).children(before))
        })
        .child(wrap)
        .children((!after.is_empty()).then(|| col().key("plugin-draft-composer-after").w_full().mt(12.0).gap(8.0).children(after)));
    let above = col()
        .key("above")
        .grow(1.0)
        .justify_center()
        .items_center()
        .px(24.0)
        .gap(18.0)
        .child(logo())
        .child(greeting(p));
    let root = col()
        .key("draft")
        .paint_order(-1)
        .transition(rune::Transition::none())
        .grow(1.0)
        .w_full()
        .children(crate::speech::listening(s).then(draft_heading));
    #[cfg(not(target_arch = "wasm32"))]
    let root = root.children(crate::egg::view::under(s).into_iter().flatten());
    let header = row().key("header").h(48.0).pl(14.0).center_y().child(collapsed_slot(s));
    let header = if chrome().sidebar_header() { header.window_drag_thresholded() } else { header };
    let root = root
        .child(header)
        .child(above)
        .child(col().key("draft-column").w_full().px(24.0).center().mb(24.0).child(content))
        .children(super::home::tip::new_session(s, p));
    #[cfg(not(target_arch = "wasm32"))]
    let root = root.children(crate::egg::view::over(s, p));
    root
}
