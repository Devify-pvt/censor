// The Plugins sidebar entry and dialog, drawn with the host's own widgets. Installed shows the
// server's lifecycle status per plugin with real controls; Marketplace searches the catalog and
// shows details. Nothing is invented: no Active badge without an active runtime, no verified
// publisher without the marketplace's own flag, and no install button while no signed package
// source exists.

const ui = require("@opencode/ui");

const view = {};

// Typography matching the shell's 13 pt UI face.
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-chrome" });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome" });
const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.04, color: "text-weak" });
const FAINT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.04, color: "text-faint" });
const ENTRY = Object.freeze({ w: "full", gap: 10, px: 10, py: 6, radius: 6, align: "center" });
const RULE = Object.freeze({ w: "full", h: 0.5, fill: "border-base" });
const EMPTY = Object.freeze({ w: "full", gap: 6, px: 16, py: 24 });
const ROW = Object.freeze({ w: "full", gap: 4, px: 16, py: 10 });

const TONE = Object.freeze({
    Active: "success",
    Enabled: "accent",
    Installed: "neutral",
    Failed: "danger",
    Updating: "warning",
    Uninstalling: "warning",
});

const STATE_KEY = Object.freeze({
    Active: "state.active",
    Enabled: "state.enabled",
    Installed: "state.installed",
    Failed: "state.failed",
    Updating: "state.updating",
    Uninstalling: "state.uninstalling",
});

view.entry = (env) => {
    return ui.row(
        { ...ENTRY, key: "plugins-entry-row", role: "button", label: env.I18n.T("sidebar.label"), onPress: () => env.open() },
        [ui.icon("extensions", { size: 14, color: "icon-weak" }), ui.text(env.I18n.T("sidebar.label"), BODY)],
    );
};

view.render = (env) => {
    const s = env.state;
    const installedTab = { id: "installed", label: env.I18n.T("tab.installed") };
    if (s.installed.status === "ready") installedTab.badge = String(s.installed.items.length);
    const tabs = ui.tabs({
        items: [{ id: "marketplace", label: env.I18n.T("tab.marketplace") }, installedTab],
        value: s.tab,
        variant: "underline",
        onChange: (event) => env.setTab(event && event.value),
    });
    return ui.col({ w: "full", gap: 12 }, [tabs, s.tab === "installed" ? installed(env) : marketplace(env)]);
};

function loading() {
    return ui.row({ w: "full", py: 32, center: true }, [ui.loader({ size: 16 })]);
}

function failed(env, error, retry) {
    return ui.col({ w: "full", gap: 10, px: 16, py: 16 }, [
        ui.text(env.I18n.T("error.load"), TITLE),
        ui.text(String(error || ""), MUTED),
        ui.button({ text: env.I18n.T("action.retry"), variant: "ghost-muted", size: "small", onPress: retry }),
    ]);
}

function installed(env) {
    const s = env.state;
    if (s.installed.status === "idle" || s.installed.status === "loading") return loading();
    if (s.installed.status === "failed") return failed(env, s.installed.error, () => env.refreshInstalled());
    if (s.installed.items.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("empty.installed"), TITLE), ui.text(env.I18n.T("empty.installed.hint"), MUTED)]);
    }
    const rows = [];
    s.installed.items.forEach((item, i) => {
        if (i > 0) rows.push(ui.box({ ...RULE, key: `rule-${i}` }));
        rows.push(installedRow(env, item, i));
    });
    return ui.col({ w: "full" }, rows);
}

function installedRow(env, item, i) {
    const plugin = item.plugin || {};
    const lifecycle = item.lifecycle || "Installed";
    const busy = env.state.action.status === "running" && env.state.action.id === plugin.id;
    const actionError = env.state.action.status === "failed" && env.state.action.id === plugin.id ? env.state.action.error : null;
    const actions = [];
    if (lifecycle === "Installed" || lifecycle === "Failed" || lifecycle === "Enabled") {
        actions.push(
            ui.button({
                key: `enable-${i}`,
                text: env.I18n.T("action.enable"),
                variant: "neutral",
                size: "small",
                disabled: busy,
                onPress: () => env.act(plugin.id, "enable"),
            }),
        );
    }
    if (lifecycle === "Active" || lifecycle === "Enabled") {
        actions.push(
            ui.button({
                key: `disable-${i}`,
                text: env.I18n.T("action.disable"),
                variant: "ghost-muted",
                size: "small",
                disabled: busy,
                onPress: () => env.act(plugin.id, "disable"),
            }),
        );
    }
    if (lifecycle !== "Updating" && lifecycle !== "Uninstalling") {
        actions.push(
            ui.button({
                key: `uninstall-${i}`,
                text: env.I18n.T("action.uninstall"),
                variant: "ghost-muted",
                size: "small",
                disabled: busy,
                onPress: () => env.act(plugin.id, "uninstall"),
            }),
        );
    }
    const publisher = plugin.publisher || {};
    const meta = [String(plugin.version || ""), publisher.name || publisher.id || ""].filter(Boolean).join(" · ");
    const operation = item.operation
        ? `${env.I18n.T("operation.label")}: ${item.operation.kind}${item.operation.target ? ` → ${item.operation.target}` : ""}`
        : null;
    return ui.col({ ...ROW, key: `plugin-${i}` }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(String(plugin.name || plugin.id || "plugin"), TITLE),
            ui.badge({ text: env.I18n.T(STATE_KEY[lifecycle] || "state.installed"), variant: TONE[lifecycle] || "neutral" }),
            ui.spacer({ grow: 1 }),
            ...actions,
        ]),
        ui.text(meta, MUTED),
        plugin.permissions && plugin.permissions.length > 0
            ? ui.text(`${env.I18n.T("marketplace.permissions")}: ${plugin.permissions.join(", ")}`, FAINT)
            : null,
        operation ? ui.text(operation, FAINT) : null,
        plugin.error ? ui.text(String(plugin.error), { ...FAINT, color: "status-danger" }) : null,
        actionError ? ui.text(String(actionError), { ...FAINT, color: "status-danger" }) : null,
        busy ? ui.row({ w: "full", gap: 6, align: "center" }, [ui.loader({ size: 12 }), ui.text(env.I18n.T("action.working"), FAINT)]) : null,
    ]);
}

function marketplace(env) {
    const s = env.state;
    const search = ui.field({
        key: "marketplace-search",
        editor: env.search,
        variant: "bare",
        placeholder: env.I18n.T("marketplace.search"),
        label: env.I18n.T("marketplace.search"),
        grow: 1,
    });
    const clear = s.query
        ? ui.button({ text: env.I18n.T("action.clear"), variant: "ghost-muted", size: "small", onPress: () => env.clearSearch() })
        : null;
    const chips = [
        ui.button({
            key: "category-all",
            text: env.I18n.T("marketplace.all"),
            variant: s.category === null ? "neutral" : "ghost-muted",
            size: "small",
            onPress: () => env.setCategory(null),
        }),
        ...s.catalog.categories.map((category, i) =>
            ui.button({
                key: `category-${i}`,
                text: String(category.name),
                variant: s.category === category.id ? "neutral" : "ghost-muted",
                size: "small",
                onPress: () => env.setCategory(category.id),
            }),
        ),
    ];
    return ui.col({ w: "full", gap: 12 }, [ui.row({ w: "full", gap: 8, align: "center" }, [search, clear]), ui.row({ w: "full", gap: 6, wrap: true }, chips), catalog(env)]);
}

function catalog(env) {
    const s = env.state;
    if (s.details) return details(env, s.details);
    if (s.detailsStatus === "loading") return loading();
    if (s.catalog.status === "idle" || s.catalog.status === "loading") return loading();
    if (s.catalog.status === "failed") return failed(env, s.catalog.error, () => env.refreshCatalog());
    if (s.catalog.items.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("marketplace.empty"), TITLE), ui.text(env.I18n.T("marketplace.empty.hint"), MUTED)]);
    }
    const rows = [];
    s.catalog.items.forEach((item, i) => {
        if (i > 0) rows.push(ui.box({ ...RULE, key: `catalog-rule-${i}` }));
        rows.push(
            ui.row(
                {
                    key: `catalog-${i}`,
                    w: "full",
                    gap: 10,
                    px: 16,
                    py: 10,
                    radius: 6,
                    role: "button",
                    label: String(item.name),
                    onPress: () => env.loadDetails(item.id),
                },
                [
                    ui.col({ gap: 2, grow: 1 }, [
                        ui.row({ gap: 8, align: "center" }, [
                            ui.text(String(item.name), TITLE),
                            item.publisher && item.publisher.verified === true
                                ? ui.badge({ text: env.I18n.T("marketplace.verified"), variant: "accent" })
                                : null,
                            item.featured ? ui.badge({ text: env.I18n.T("marketplace.featured"), variant: "subtle" }) : null,
                        ]),
                        ui.text(String(item.description || ""), MUTED),
                        ui.text(
                            [String(item.publisher && item.publisher.name ? item.publisher.name : ""), String(item.latest ? item.latest.version : "")]
                                .filter(Boolean)
                                .join(" · "),
                            FAINT,
                        ),
                    ]),
                    ui.icon("chevron-right", { size: 14, color: "icon-weaker" }),
                ],
            ),
        );
    });
    return ui.col({ w: "full" }, rows);
}

function details(env, entry) {
    const plugin = entry.plugin || {};
    const publisher = plugin.publisher || {};
    const versions = entry.versions || [];
    const latest = plugin.latest || versions[0] || {};
    return ui.col({ w: "full", gap: 10, px: 16, py: 12 }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.button({
                key: "details-back",
                text: env.I18n.T("action.back"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.clearDetails(),
            }),
            ui.text(String(plugin.name || plugin.id), TITLE),
            publisher.verified === true ? ui.badge({ text: env.I18n.T("marketplace.verified"), variant: "accent" }) : null,
        ]),
        ui.text(String(plugin.description || ""), BODY),
        ui.text(`${env.I18n.T("marketplace.publisher")}: ${String(publisher.name || publisher.id || "")}`, MUTED),
        latest.version
            ? ui.text(
                  `${env.I18n.T("marketplace.versions")}: ${versions.map((version) => String(version.version)).join(", ")}`,
                  FAINT,
              )
            : null,
        latest.permissions && latest.permissions.length > 0
            ? ui.text(`${env.I18n.T("marketplace.permissions")}: ${latest.permissions.join(", ")}`, FAINT)
            : null,
        packageSection(env, plugin),
    ]);
}

const cards = Object.freeze({ w: "full", gap: 6, px: 12, py: 10, radius: 6, fill: "surface-1" });

function formatSize(size) {
    if (typeof size !== "number" || size <= 0) return "";
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// Published versions of this plugin, from the server's immutable package store. The install
// action goes through the server lifecycle: signature and persistent trust are re-checked there.
function packageSection(env, plugin) {
    const s = env.state.packages;
    if (s.status === "loading") return ui.row({ w: "full", py: 12, center: true }, [ui.loader({ size: 14 })]);
    if (s.status === "failed") return ui.text(String(s.error || ""), FAINT);
    if (s.items.length === 0) {
        return ui.col(cards, [
            ui.text(env.I18n.T("install.unavailable"), TITLE),
            ui.text(env.I18n.T("install.unavailable.hint"), MUTED),
        ]);
    }
    return ui.col({ w: "full", gap: 6 }, [
        ui.text(env.I18n.T("package.available"), TITLE),
        ...s.items.map((entry, i) => packageRow(env, entry, i)),
    ]);
}

function packageRow(env, entry, i) {
    const pkg = entry.package || {};
    const status = pkg.status || "published";
    const busy = env.state.action.status === "running" && env.state.action.id === pkg.hash;
    const error =
        env.state.action.status === "failed" && env.state.action.id === pkg.hash ? env.state.action.error : null;
    const tone = status === "published" ? "success" : status === "revoked" ? "danger" : "warning";
    return ui.col({ ...cards, key: `package-${i}` }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(String(pkg.version || ""), TITLE),
            ui.badge({ text: status, variant: tone }),
            ui.badge({ text: String(pkg.channel || "stable"), variant: "subtle" }),
            entry.compatible ? null : ui.badge({ text: env.I18n.T("package.incompatible"), variant: "warning" }),
            ui.spacer({ grow: 1 }),
            status === "published" && entry.compatible
                ? ui.button({
                      key: `install-package-${i}`,
                      text: env.I18n.T("action.install"),
                      variant: "neutral",
                      size: "small",
                      disabled: busy,
                      onPress: () => env.installPackage(entry),
                  })
                : null,
            busy ? ui.loader({ size: 12 }) : null,
        ]),
        ui.text([formatSize(pkg.size), String(pkg.keyID || "")].filter(Boolean).join(" · "), FAINT),
        entry.compatible ? null : ui.text((entry.reasons || []).join(" "), FAINT),
        error ? ui.text(String(error), { ...FAINT, color: "status-danger" }) : null,
    ]);
}

module.exports = view;
