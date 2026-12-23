// The Plugins sidebar entry and dialog, drawn with the host's own widgets: a compact sidebar
// row, then Marketplace and Installed tabs. Installed lists the server's plugin inventory with
// its source and state; the Marketplace tab is an honest empty state until the catalog service
// is configured (categories are marketplace data, never a hardcoded list).

const ui = require("@opencode/ui");

const view = {};

// Typography matching the shell's 13 pt UI face.
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-chrome" });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome" });
const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.04, color: "text-weak" });
const ENTRY = Object.freeze({ w: "full", gap: 10, px: 10, py: 6, radius: 6, align: "center" });
const RULE = Object.freeze({ w: "full", h: 0.5, fill: "border-base" });
const EMPTY = Object.freeze({ w: "full", gap: 6, px: 16, py: 24 });

view.entry = (env) => {
    return ui.row(
        { ...ENTRY, key: "plugins-entry-row", role: "button", label: env.I18n.T("sidebar.label"), onPress: () => env.open() },
        [ui.icon("extensions", { size: 14, color: "icon-weak" }), ui.text(env.I18n.T("sidebar.label"), BODY)],
    );
};

view.render = (env) => {
    const s = env.state;
    const installedTab = { id: "installed", label: env.I18n.T("tab.installed") };
    if (s.status === "ready") {
        installedTab.badge = String(s.plugins.length);
    }
    const tabs = ui.tabs({
        items: [{ id: "marketplace", label: env.I18n.T("tab.marketplace") }, installedTab],
        value: s.tab,
        variant: "underline",
        onChange: (event) => env.setTab(event && event.value),
    });
    return ui.col({ w: "full", gap: 12 }, [tabs, s.tab === "installed" ? installed(env) : marketplace(env)]);
};

function installed(env) {
    const s = env.state;
    if (s.status === "idle" || s.status === "loading") {
        return ui.row({ w: "full", py: 32, center: true }, [ui.loader({ size: 16 })]);
    }
    if (s.status === "failed") {
        return ui.col({ w: "full", gap: 10, px: 16, py: 16 }, [
            ui.text(env.I18n.T("error.load"), TITLE),
            ui.text(String(s.error || ""), MUTED),
            ui.button({
                text: env.I18n.T("action.retry"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.refresh(),
            }),
        ]);
    }
    if (s.plugins.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("empty.installed"), TITLE), ui.text(env.I18n.T("empty.installed.hint"), MUTED)]);
    }
    const rows = [];
    s.plugins.forEach((p, i) => {
        if (i > 0) {
            rows.push(ui.box({ ...RULE, key: `rule-${i}` }));
        }
        rows.push(row(env, p, i));
    });
    return ui.col({ w: "full" }, rows);
}

function marketplace(env) {
    return ui.col(EMPTY, [
        ui.text(env.I18n.T("marketplace.empty"), TITLE),
        ui.text(env.I18n.T("marketplace.empty.hint"), MUTED),
    ]);
}

function name(p) {
    if (p && typeof p.id === "string" && p.id !== "") {
        return p.id;
    }
    const source = p && p.source ? p.source : {};
    return source.target || source.path || source.type || "plugin";
}

function sourceLabel(p) {
    const source = p && p.source ? p.source : {};
    if (source.type === "package") {
        return source.version ? `${source.target}@${source.version}` : String(source.target);
    }
    if (source.type === "local") {
        return String(source.path);
    }
    return String(source.type || "");
}

function stateLabel(env, p) {
    const state = p && p.state ? p.state : {};
    return state.status === "active" ? env.I18n.T("state.active") : env.I18n.T("state.failed");
}

function row(env, p, i) {
    return ui.col({ key: `plugin-${i}`, w: "full", gap: 4, px: 16, py: 10 }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [ui.text(name(p), TITLE), ui.text(stateLabel(env, p), MUTED)]),
        ui.text(sourceLabel(p), MUTED),
    ]);
}

module.exports = view;
