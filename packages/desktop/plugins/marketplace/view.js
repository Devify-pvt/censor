// The Plugins sidebar entry and dialog. Installed shows the server's lifecycle per plugin with
// real controls; Marketplace searches the catalog, shows details and installs published package
// versions; Publishers shows the persistent trust store. Nothing is invented: no Active badge
// without an active runtime, no verified publisher without the marketplace's own flag.

const ui = require("@opencode/ui");
const DEVIFY_LOGO = require("./devify_logo");
const LOCAL_ICONS = require("./plugin_icons");

// Keep every Marketplace card the same height regardless of description length.
const CARD_DESCRIPTION_LIMIT = 104;
function clampDescription(value) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    return text.length > CARD_DESCRIPTION_LIMIT ? text.slice(0, CARD_DESCRIPTION_LIMIT - 1).trimEnd() + "â€¦" : text;
}

const publisherLabel = (name) => {
    const text = String(name || "Devify");
    return text.toLowerCase() === "censor" ? "Devify" : text;
};

const NAME_ACRONYMS = new Set(["mcp", "vcs", "api", "url", "id", "ui", "sdk", "cli", "lsp", "http", "ssh", "css", "html"]);
// Built-in server plugins arrive as dotted ids (`opencode.tool.input.repair`); show them as
// friendly Censor names while keeping the raw id for enable/disable/uninstall calls.
function pluginDisplayName(plugin) {
    const raw = String((plugin && (plugin.name || plugin.id)) || "plugin");
    if (!/[._-]/.test(raw) && !/^opencode/i.test(raw)) return raw;
    return raw
        .split(/[._-]+/)
        .filter(Boolean)
        .map((segment, index) => {
            const lower = segment.toLowerCase();
            if (index === 0 && lower === "opencode") return "Censor";
            if (NAME_ACRONYMS.has(lower)) return lower.toUpperCase();
            return segment.charAt(0).toUpperCase() + segment.slice(1);
        })
        .join(" ");
}

const view = {};

// Typography matching the shell's 13 pt UI face, themed through the shared tokens.
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-chrome" });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome" });
const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.04, color: "text-muted" });
const FAINT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.04, color: "text-faint" });
const ENTRY = Object.freeze({ w: "full", gap: 10, px: 10, py: 6, radius: 6, align: "center" });
const RULE = Object.freeze({ w: "full", h: 0.5, fill: "border-weak" });
const EMPTY = Object.freeze({ w: "full", gap: 6, px: 16, py: 24 });
const ROW = Object.freeze({ w: "full", gap: 4, px: 16, py: 10 });
const CARD = Object.freeze({ w: "full", gap: 6, px: 12, py: 10, radius: 12, fill: "surface-1" });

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
        [ui.icon("plugins", { size: 14, color: "icon-weak" }), ui.text(env.I18n.T("sidebar.label"), BODY)],
    );
};

const HEADING = Object.freeze({ size: 20, weight: "medium", lineHeight: 26, tracking: -0.02, color: "text-chrome" });

view.render = (env) => {
    const s = env.state;
    const installedTab = { id: "installed", label: env.I18n.T("tab.installed") };
    if (s.installed.status === "ready") installedTab.badge = String(s.installed.items.length);
    const tabs = ui.row({ gap: 4, pad: 3, radius: 999, fill: "surface-1", shrink: true, minW: 0 }, [
        ui.button({ key: "tab-marketplace", text: env.I18n.T("tab.marketplace"), variant: s.tab === "marketplace" ? "neutral" : "ghost-muted", size: "small", onPress: () => env.setTab("marketplace") }),
        ui.button({ key: "tab-installed", text: env.I18n.T("tab.installed"), variant: s.tab === "installed" ? "neutral" : "ghost-muted", size: "small", onPress: () => env.setTab("installed") }),
        ui.button({ key: "tab-publishers", text: env.I18n.T("tab.publishers"), variant: s.tab === "publishers" ? "neutral" : "ghost-muted", size: "small", onPress: () => env.setTab("publishers") }),
    ]);
    const search = ui.box({ grow: 1, shrink: true, minW: 0, radius: 12 }, [
        ui.field({
            key: "marketplace-search",
            editor: env.search,
            placeholder: env.I18n.T("marketplace.search"),
            label: env.I18n.T("marketplace.search"),
            size: "large",
            grow: 1,
        }),
    ]);
    const clear = s.query
        ? ui.button({ text: env.I18n.T("action.clear"), variant: "ghost-muted", size: "small", onPress: () => env.clearSearch() })
        : null;
    const content =
        s.tab === "installed" ? installed(env) : s.tab === "publishers" ? publishers(env) : marketplace(env);
    // Central-page pattern: the heading and pill tabs sit on the top row, a full-width search
    // bar below it, and the categories/results in the same column pattern underneath. The results
    // scroll in their own viewport so the header and search stay put and overflow is reachable.
    return ui.col({ w: "full", h: "full", px: 28, py: 24, gap: 18, shrink: true, minW: 0, fill: "bg-base" }, [
        ui.row({ w: "full", gap: 12, align: "center", shrink: true, minW: 0 }, [
            ui.text(env.I18n.T("sidebar.label"), HEADING),
            ui.box({ grow: 1, shrink: true, minW: 0 }),
            tabs,
        ]),
        ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [search, clear]),
        ui.col({ key: "plugins-scroll", w: "full", grow: 1, minH: 0, shrink: true, minW: 0, ...(s.details ? {} : { scrollY: true }) }, [content]),
    ]);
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

function date(ms) {
    if (typeof ms !== "number" || ms <= 0) return "";
    return new Date(ms).toISOString().slice(0, 10);
}

// A minimal numeric semver comparison, only for labelling an action; the server decides.
function compare(a, b) {
    const parse = (value) => String(value || "").split("-")[0].split(".").map((part) => Number(part) || 0);
    const left = parse(a);
    const right = parse(b);
    for (let i = 0; i < 3; i++) {
        const delta = (left[i] || 0) - (right[i] || 0);
        if (delta !== 0) return delta;
    }
    return 0;
}

function installed(env) {
    const s = env.state;
    if (s.installed.status === "idle" || s.installed.status === "loading") return loading();
    if (s.installed.status === "failed") return failed(env, s.installed.error, () => env.refreshInstalled());
    if (s.installed.items.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("empty.installed"), TITLE), ui.text(env.I18n.T("empty.installed.hint"), MUTED)]);
    }
    const q = String(env.state.query || "").trim().toLowerCase();
    const items = q
        ? s.installed.items.filter((item) => {
              const plugin = item.plugin || {};
              return [plugin.id, plugin.name, plugin.description, item.lifecycle]
                  .some((value) => String(value || "").toLowerCase().includes(q));
          })
        : s.installed.items;
    if (items.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("marketplace.empty"), TITLE), ui.text(env.I18n.T("marketplace.empty.hint"), MUTED)]);
    }
    const rows = [];
    items.forEach((item, i) => {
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
    const meta = [String(plugin.version || ""), publisherLabel(publisher.name || publisher.id || "")].filter(Boolean).join(" Â· ");
    const operation = item.operation
        ? `${env.I18n.T("operation.label")}: ${item.operation.kind}${item.operation.target ? ` â†’ ${item.operation.target}` : ""}`
        : null;
    const canRevoke = lifecycle !== "Active" && lifecycle !== "Updating" && lifecycle !== "Uninstalling";
    const permissions = (plugin.permissions || []).map((permission, index) =>
        ui.row({ key: `permission-${i}-${index}`, gap: 6, align: "center" }, [
            ui.text(String(permission), FAINT),
            canRevoke
                ? ui.button({
                      text: env.I18n.T("action.revoke"),
                      variant: "ghost-muted",
                      size: "small",
                      disabled: busy,
                      onPress: () => env.revokePermission(plugin.id, permission),
                  })
                : null,
        ]),
    );
    return ui.col({ ...ROW, key: `plugin-${i}` }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(pluginDisplayName(plugin), TITLE),
            ui.badge({ text: env.I18n.T(STATE_KEY[lifecycle] || "state.installed"), variant: TONE[lifecycle] || "neutral" }),
            ui.spacer({ grow: 1 }),
            ...actions,
        ]),
        ui.text(meta, MUTED),
        permissions.length > 0
            ? ui.col({ w: "full", gap: 2 }, [ui.text(env.I18n.T("marketplace.permissions"), FAINT), ...permissions])
            : null,
        operation ? ui.text(operation, FAINT) : null,
        plugin.error ? ui.text(String(plugin.error), { ...FAINT, color: "status-danger" }) : null,
        actionError ? ui.text(String(actionError), { ...FAINT, color: "status-danger" }) : null,
        busy ? ui.row({ w: "full", gap: 6, align: "center" }, [ui.loader({ size: 12 }), ui.text(env.I18n.T("action.working"), FAINT)]) : null,
    ]);
}

function marketplace(env) {
    const s = env.state;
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
    return ui.col({ w: "full", gap: 12, shrink: true, minW: 0 }, [
        s.catalog.items.length > 1
            ? ui.row({ w: "full", gap: 6, shrink: true, minW: 0, wrap: true }, chips)
            : null,
        catalog(env),
    ]);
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
    const pairs = [];
    for (let i = 0; i < s.catalog.items.length; i += 2) {
        const left = catalogRow(env, s.catalog.items[i], i);
        const right = i + 1 < s.catalog.items.length ? catalogRow(env, s.catalog.items[i + 1], i + 1) : ui.spacer({ grow: 1 });
        pairs.push(ui.row({ key: `catalog-pair-${i}`, w: "full", gap: 24, align: "center", shrink: true, minW: 0 }, [left, right]));
    }
    return ui.col({ w: "full", gap: 12, shrink: true, minW: 0 }, pairs);
}

const PLUGIN_ICONS = Object.freeze({
    browser: "browser",
    btw: "message",
    context: "layers",
    debug: "bug",
    file: "folder",
    goal: "target",
    "microsoft-office": "file-text",
    pairing: "link",
    marketplace: "plugins",
    review: "git-compare",
    "rune-ui": "layout",
    details: "info",
    media: "image",
    sources: "globe",
    ssh: "terminal",
    terminal: "terminal",
    updater: "download",
    usage: "chart",
    wsl: "terminal",
});

function logo(env, item) {
    // The catalog's GitHub CDN icon is hardcoded white; the built-in vector mark
    // resolves its color from the active theme so it stays visible in light and dark.
    if (item.id === "github") {
        return ui.box({ w: 36, h: 36, center: true, radius: 10, fill: "surface-1" }, [
            ui.icon("github", { size: 22, color: "text-chrome" }),
        ]);
    }
    const iconId = env.iconIds && env.iconIds[item.id];
    const localIcon = LOCAL_ICONS[item.id];
    if (iconId != null || localIcon) {
        return ui.box({ w: 36, h: 36, center: true, radius: 10, fill: "surface-1" }, [
            iconId != null
                ? ui.image({ image: iconId, w: 28, h: 28, fit: "contain" })
                : ui.image({ src: localIcon, w: 28, h: 28, fit: "contain" }),
        ]);
    }
    const src = typeof item.icon === "string" && /^https?:\/\//.test(item.icon)
        ? item.icon
        : typeof item.logo === "string" && /^https?:\/\//.test(item.logo)
          ? item.logo
          : "";
    if (src) {
        return ui.box({ w: 36, h: 36, center: true, radius: 10, fill: "surface-1", clip: true }, [
            ui.image({ src, w: 28, h: 28, fit: "contain" }, ui.icon(PLUGIN_ICONS[item.id] || "plugins", { size: 18, color: "icon-weak" })),
        ]);
    }
    const name = PLUGIN_ICONS[item.id] || "plugins";
    return ui.box({ w: 36, h: 36, center: true, radius: 10, fill: "surface-1" }, [
        ui.icon(name, { size: 18, color: "icon-weak" }),
    ]);
}

function moreButton(env, item, i) {
    const dot = ui.box({ w: 2, h: 2, radius: 1, fill: "icon-weak" });
    return ui.row(
        {
            key: `catalog-action-${i}`,
            role: "button",
            label: env.I18n.T("action.manage", { provider: String(item.name) }),
            w: 24,
            h: 28,
            radius: 6,
            center: true,
            hover: "surface-hover",
            press: "surface-press",
            hoverTransition: "instant",
            menuTrigger: true,
            onPress: () => env.cardMenu(item, i),
        },
        [ui.col({ gap: 2, center: true }, [dot, dot, dot])],
    );
}

function catalogRow(env, item, i) {
    const linked =
        item.id === "github"
            ? Boolean(env.state && env.state.github && env.state.github.status === "connected")
            : Boolean(env.state && env.state.account && (env.state.account.linkedPlugin === item.name || env.state.account.linkedPlugin === item.id));
    const disabled = Boolean(env.isDisabled && env.isDisabled(item.id));
    const right = item.bundled
        ? ui.text(String(item.version || ""), FAINT)
        : ui.row({ gap: 8, align: "center", shrink: true }, [
                linked && !disabled ? ui.badge({ text: env.I18n.T("marketplace.linked"), variant: "success" }) : null,
                disabled ? ui.badge({ text: env.I18n.T("state.disabled"), variant: "neutral" }) : null,
                linked
                    ? moreButton(env, item, i)
                    : ui.iconButton({
                          key: `catalog-action-${i}`,
                          icon: "plus",
                          label: env.I18n.T("action.link", { provider: String(item.name) }),
                          variant: "ghost-muted",
                          size: "small",
                          onPress: () => env.cardMenu(item, i),
                      }),
            ]);
    return ui.row(
        {
            key: `catalog-${i}`,
            grow: 1,
            shrink: true,
            minW: 0,
            gap: 12,
            px: 12,
            py: 10,
            h: 92,
            radius: 12,
            align: "center",
            clip: true,
            role: "button",
            label: String(item.name),
            hover: "surface-hover",
            press: "surface-press",
            hoverTransition: "instant",
            onPress: () => env.loadDetails(item.id),
        },
        [
            logo(env, item),
            ui.col({ w: "full", gap: 2, grow: 1, shrink: true, minW: 0 }, [
                ui.row({ gap: 8, align: "center", shrink: true, minW: 0 }, [
                    ui.text(String(item.name), TITLE),
                    item.bundled ? ui.badge({ text: env.I18n.T("marketplace.bundled"), variant: "subtle" }) : null,
                    item.linkable ? ui.badge({ text: env.I18n.T("marketplace.integration"), variant: "accent" }) : null,
                ]),
                ui.text(clampDescription(item.description || item.tagline || ""), { ...MUTED, w: "full", shrink: true, minW: 0, wrap: true }),
            ]),
            right,
        ],
    );
}

function details(env, entry) {
    if (entry.catalog) return catalogDetails(env, entry.catalog);
    if (entry.bundled) return bundledDetails(env, entry.bundled);
    const plugin = entry.plugin || {};
    const publisher = plugin.publisher || {};
    const versions = entry.versions || [];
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
        plugin.latest
            ? ui.text(
                  `${env.I18n.T("marketplace.requires")}: Censor ${String(plugin.latest.minCensorVersion || "")} Â· ${(plugin.latest.platforms || []).join(", ")}`,
                  FAINT,
              )
            : null,
        versions.length > 0
            ? ui.col({ w: "full", gap: 4 }, [
                  ui.text(env.I18n.T("marketplace.versions"), TITLE),
                  ...versions.map((version, i) =>
                      ui.col({ key: `version-${i}`, w: "full", gap: 2 }, [
                          ui.row({ w: "full", gap: 8, align: "center" }, [
                              ui.text(String(version.version), BODY),
                              ui.text(String(version.publishedAt ? date(version.publishedAt) : ""), FAINT),
                              ui.spacer({ grow: 1 }),
                              ui.text((version.permissions || []).join(", "), FAINT),
                          ]),
                          version.changelog ? ui.text(String(version.changelog), MUTED) : null,
                      ]),
                  ),
              ])
            : null,
        packageSection(env),
    ]);
}

function catalogDetails(env, item) {
    if (String(item.id) === "github") return githubDetails(env, item);
    const publisher = item.publisher || {};
    const publisherName = publisherLabel(publisher.name || item.publisherName || publisher.id || item.publisher || "Devify");
    const scopes = Array.isArray(item.linkScopes) ? item.linkScopes : [];
    const linked = env.state && env.state.account && (env.state.account.linkedPlugin === item.name || env.state.account.linkedPlugin === item.id || env.state.account.pluginId === item.id);
    const linkErr = env.state && env.state.action && env.state.action.id === "link" && env.state.action.status === "failed"
        ? env.state.action.error
        : null;
    const linking = env.state && env.state.action && env.state.action.id === "link" && env.state.action.status === "running";
    return ui.col({ w: "full", gap: 10, px: 16, py: 12 }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.button({
                key: "details-back",
                text: env.I18n.T("action.back"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.clearDetails(),
            }),
            ui.text(String(item.name || item.id), TITLE),
            item.bundled ? ui.badge({ text: env.I18n.T("marketplace.bundled"), variant: "subtle" }) : null,
            item.linkable ? ui.badge({ text: env.I18n.T("marketplace.integration"), variant: "accent" }) : null,
            linked ? ui.badge({ text: env.I18n.T("marketplace.linked"), variant: "success" }) : null,
        ]),
        ui.text(String(item.description || item.tagline || ""), { ...BODY, w: "full", wrap: true }),
        ui.text(`${env.I18n.T("marketplace.publisher")}: ${publisherName}`, MUTED),
        item.version
            ? ui.text(`${env.I18n.T("marketplace.version")}: ${String(item.version || "")}`, FAINT)
            : null,
        scopes.length > 0
            ? ui.col({ w: "full", gap: 4 }, [
                ui.text(env.I18n.T("marketplace.scopes"), TITLE),
                ...scopes.map((s, i) =>
                    ui.col({ key: `scope-${i}`, w: "full", gap: 2 }, [
                        ui.text(String(s.title || ""), BODY),
                        ui.text(String(s.detail || ""), MUTED),
                    ]),
                ),
            ])
            : null,
        item.linkable
            ? ui.col({ w: "full", gap: 8 }, [
                ui.text(env.I18n.T("marketplace.link.hint"), MUTED),
                ui.row({ key: "link-code-row", w: "full", gap: 8, align: "center" }, [
                    ui.button({
                        key: "link-open",
                        text: env.I18n.T("action.link"),
                        variant: "neutral",
                        size: "small",
                        onPress: () => env.openLink(item),
                    }),
                    ui.box({ key: "link-code-wrap", grow: 1, shrink: true, minW: 0 }, [
                        ui.field({
                            key: "link-code",
                            editor: env.linkCode,
                            placeholder: env.I18n.T("marketplace.link.code"),
                            label: env.I18n.T("marketplace.link.code"),
                            size: "small",
                            w: "full",
                        }),
                    ]),
                    ui.button({
                        key: "link-exchange",
                        text: env.I18n.T("action.connect"),
                        variant: "neutral",
                        size: "small",
                        disabled: linking,
                        onPress: () => env.exchangeLinkCode(),
                    }),
                ]),
                linkErr ? ui.text(String(linkErr), { ...FAINT, color: "status-danger" }) : null,
            ])
            : ui.text(env.I18n.T("marketplace.bundled.hint"), MUTED),
    ]);
}

const SUCCESS = Object.freeze({ ...FAINT, color: "status-success" });
const DANGER = Object.freeze({ ...FAINT, color: "status-danger" });
const FIELD = Object.freeze({ size: "small", grow: 1 });

function githubDetails(env, item) {
    const g = env.state.github;
    const publisher = item.publisher || {};
    const publisherName = publisherLabel(publisher.name || item.publisherName || publisher.id || env.I18n.T("github.publisher"));
    const scopes = Array.isArray(item.linkScopes) ? item.linkScopes : [];
    const rows = [
        ui.row({ w: "full", gap: 8, align: "center", shrink: true }, [
            ui.button({
                key: "github-back",
                text: env.I18n.T("action.back"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.clearDetails(),
            }),
            ui.text(String(item.name || "GitHub"), TITLE),
            ui.badge({ text: env.I18n.T("marketplace.integration"), variant: "accent" }),
            g.status === "connected" ? ui.badge({ text: env.I18n.T("github.connected"), variant: "success" }) : null,
        ]),
        ui.text(String(item.description || env.I18n.T("github.description")), BODY),
        ui.text(`${env.I18n.T("marketplace.publisher")}: ${publisherName}`, MUTED),
    ];
    if (g.status === "checking") {
        rows.push(loading());
        return ui.col({ w: "full", gap: 10, px: 16, py: 12 }, rows);
    }
    if (g.status !== "connected") {
        rows.push(githubDisconnected(env));
    } else {
        rows.push(githubConnected(env));
    }
    if (scopes.length > 0) {
        rows.push(
            ui.col({ w: "full", gap: 4 }, [
                ui.text(env.I18n.T("marketplace.scopes"), TITLE),
                ...scopes.map((s, i) =>
                    ui.col({ key: `github-scope-${i}`, w: "full", gap: 2 }, [
                        ui.text(String(s.title || ""), BODY),
                        ui.text(String(s.detail || ""), MUTED),
                    ]),
                ),
            ]),
        );
    }
    return ui.col({ w: "full", gap: 10, px: 16, py: 12 }, rows);
}

function githubDisconnected(env) {
    const g = env.state.github;
    const connecting = g.oauth.status === "connecting";
    const oauthError = g.oauth.error || g.error;
    const linkError = env.state.action && env.state.action.id === "link" && env.state.action.status === "failed"
        ? env.state.action.error
        : null;
    return ui.col({ ...CARD, key: "github-disconnected", gap: 8 }, [
        ui.text(env.I18n.T("github.connect.title"), TITLE),
        ui.text(env.I18n.T("github.connect.hint"), MUTED),
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.button({
                key: "github-connect",
                text: connecting ? env.I18n.T("github.connecting") : env.I18n.T("github.connect"),
                variant: "neutral",
                size: "small",
                disabled: connecting,
                onPress: () => env.connectGithub(),
            }),
            connecting
                ? ui.button({
                      key: "github-connect-cancel",
                      text: env.I18n.T("action.cancel"),
                      variant: "ghost-muted",
                      size: "small",
                      onPress: () => env.cancelGithubConnect(),
                  })
                : null,
            connecting ? ui.loader({ size: 12 }) : null,
        ]),
        connecting ? ui.text(env.I18n.T("github.waiting"), MUTED) : null,
        oauthError ? ui.text(String(oauthError), DANGER) : null,
        connecting
            ? null
            : ui.col({ w: "full", gap: 10 }, [
                  ui.col({ w: "full", gap: 6 }, [
                      ui.text(env.I18n.T("github.link.hint"), MUTED),
                      linkError ? ui.text(String(linkError), DANGER) : null,
                      ui.row({ key: "github-link-row", w: "full", gap: 8, align: "center" }, [
                          ui.button({
                              key: "github-link-open",
                              text: env.I18n.T("action.link"),
                              variant: "neutral",
                              size: "small",
                              onPress: () => env.openLink({ id: "github" }),
                          }),
                          ui.box({ key: "github-link-code-wrap", grow: 1, shrink: true, minW: 0 }, [
                              ui.field({
                                  key: "github-link-code",
                                  editor: env.linkCode,
                                  placeholder: env.I18n.T("marketplace.link.code"),
                                  label: env.I18n.T("marketplace.link.code"),
                                  size: "small",
                                  w: "full",
                              }),
                          ]),
                          ui.button({
                              key: "github-link-exchange",
                              text: env.I18n.T("action.connect"),
                              variant: "neutral",
                              size: "small",
                              onPress: () => env.exchangeLinkCode(),
                          }),
                      ]),
                  ]),
                  ui.col({ w: "full", gap: 6 }, [
                      ui.text(env.I18n.T("github.token.title"), MUTED),
                      ui.field({
                          key: "github-token-field",
                          editor: env.githubTokenEditor,
                          placeholder: env.I18n.T("github.token.placeholder"),
                          secure: true,
                          onSubmit: () => env.connectGithubWithToken(),
                      }),
                      ui.button({
                          key: "github-token-connect",
                          text: env.I18n.T("github.token.connect"),
                          variant: "ghost-muted",
                          size: "small",
                          onPress: () => env.connectGithubWithToken(),
                      }),
                  ]),
              ]),
    ]);
}

function githubConnected(env) {
    const g = env.state.github;
    const selected = g.selected;
    const rows = [
        ui.col({ ...CARD, key: "github-account", gap: 8 }, [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(
                    g.login ? env.I18n.T("github.account", { login: `@${g.login}` }) : env.I18n.T("github.account.connected"),
                    TITLE,
                ),
                ui.spacer({ grow: 1 }),
                ui.button({
                    key: "github-refresh",
                    text: env.I18n.T("action.refresh"),
                    variant: "ghost-muted",
                    size: "small",
                    disabled: g.repos.status === "loading",
                    onPress: () => env.refreshGithubRepos(),
                }),
                ui.button({
                    key: "github-disconnect",
                    text: env.I18n.T("github.disconnect"),
                    variant: "ghost-muted",
                    size: "small",
                    onPress: () => env.disconnectGithub(),
                }),
            ]),
            g.error ? ui.text(String(g.error), DANGER) : null,
        ]),
    ];
    if (g.action.status === "running") {
        rows.push(ui.row({ w: "full", gap: 6, align: "center" }, [ui.loader({ size: 12 }), ui.text(env.I18n.T("action.working"), FAINT)]));
    } else if (g.action.status === "failed" && g.action.error) {
        rows.push(ui.text(String(g.action.error), DANGER));
    } else if (g.lastAction) {
        rows.push(ui.text(String(g.lastAction), SUCCESS));
    }
    if (selected) {
        rows.push(githubRepo(env, selected));
        return ui.col({ w: "full", gap: 10, shrink: true, minW: 0 }, rows);
    }
    const query = String(g.repoQuery || "").trim().toLowerCase();
    const repos = g.repos.items || [];
    const filtered = query
        ? repos.filter((repo) => {
              const haystack = `${repo.full_name || ""} ${repo.description || ""} ${repo.language || ""} ${repo.private ? "private" : ""}`;
              return haystack.toLowerCase().includes(query);
          })
        : repos;
    rows.push(
        ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [
            ui.field({
                key: "github-repo-search",
                editor: env.githubSearch,
                placeholder: env.I18n.T("github.repos.search"),
                label: env.I18n.T("github.repos.search"),
                ...FIELD,
            }),
            ui.text(env.I18n.T("github.repos.count", { count: String(filtered.length) }), FAINT),
        ]),
    );
    if (g.repos.status === "idle" || g.repos.status === "loading") {
        rows.push(loading());
    } else if (g.repos.status === "failed") {
        rows.push(failed(env, g.repos.error, () => env.refreshGithubRepos()));
    } else if (repos.length === 0) {
        rows.push(
            ui.col(EMPTY, [
                ui.text(env.I18n.T("github.repos.empty"), TITLE),
                ui.text(env.I18n.T("github.repos.empty.hint"), MUTED),
            ]),
        );
    } else if (filtered.length === 0) {
        rows.push(
            ui.col(EMPTY, [
                ui.text(env.I18n.T("github.repos.noMatch"), TITLE),
                ui.text(env.I18n.T("github.repos.noMatch.hint"), MUTED),
            ]),
        );
    } else {
        rows.push(
            ui.col(
                { w: "full", gap: 6, shrink: true, minW: 0 },
                filtered.slice(0, 100).map((repo, i) => githubRepoRow(env, repo, i)),
            ),
        );
    }
    return ui.col({ w: "full", gap: 10, shrink: true, minW: 0 }, rows);
}

function githubRepoRow(env, repo, i) {
    const meta = [
        repo.private ? env.I18n.T("github.private") : env.I18n.T("github.public"),
        repo.language || "",
        repo.updated_at ? String(repo.updated_at).slice(0, 10) : "",
    ]
        .filter(Boolean)
        .join(" Â· ");
    return ui.col(
        {
            key: `github-repo-${i}`,
            w: "full",
            gap: 3,
            px: 12,
            py: 8,
            radius: 8,
            fill: "surface-1",
            role: "button",
            label: String(repo.full_name || ""),
            onPress: () => env.openGithubRepo(repo, "issues"),
        },
        [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(String(repo.full_name || repo.name || ""), TITLE),
                repo.private ? ui.badge({ text: env.I18n.T("github.private"), variant: "subtle" }) : null,
                ui.spacer({ grow: 1 }),
                ui.text(meta, FAINT),
            ]),
            repo.description ? ui.text(String(repo.description), { ...MUTED, wrap: true }) : null,
        ],
    );
}

function githubRepo(env, selected) {
    const g = env.state.github;
    const tabs = [
        ["branches", env.I18n.T("github.tab.branches")],
        ["issues", env.I18n.T("github.tab.issues")],
        ["pulls", env.I18n.T("github.tab.pulls")],
        ["workflows", env.I18n.T("github.tab.workflows")],
    ];
    const rows = [
        ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [
            ui.button({
                key: "github-repos-back",
                text: env.I18n.T("github.repos.back"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.closeGithubRepo(),
            }),
            ui.text(selected.fullName, TITLE),
            selected.isPrivate ? ui.badge({ text: env.I18n.T("github.private"), variant: "subtle" }) : null,
            ui.spacer({ grow: 1 }),
            selected.htmlUrl
                ? ui.button({
                      key: "github-repo-open",
                      text: env.I18n.T("github.open"),
                      variant: "ghost-muted",
                      size: "small",
                      onPress: () => env.openUrl(selected.htmlUrl),
                  })
                : null,
        ]),
        ui.row({ w: "full", gap: 6, align: "center", shrink: true, minW: 0, wrap: true }, [
            ...tabs.map(([id, label]) =>
                ui.button({
                    key: `github-tab-${id}`,
                    text: label,
                    variant: selected.tab === id ? "neutral" : "ghost-muted",
                    size: "small",
                    onPress: () => env.setGithubTab(id),
                }),
            ),
            ui.spacer({ grow: 1 }),
            ui.text(env.I18n.T("github.defaultBranch", { branch: selected.defaultBranch }), FAINT),
        ]),
    ];
    if (selected.tab === "issues") rows.push(githubIssueForm(env, selected));
    if (selected.tab === "pulls") rows.push(githubPullForm(env, selected));
    rows.push(githubRepoItems(env, selected));
    return ui.col({ ...CARD, key: "github-repo", gap: 10 }, rows);
}

function githubIssueForm(env, selected) {
    return ui.col({ w: "full", gap: 6, key: "github-issue-form" }, [
        ui.text(env.I18n.T("github.issue.new"), TITLE),
        ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [
            ui.field({
                key: "github-issue-title",
                editor: env.issueTitle,
                placeholder: env.I18n.T("github.issue.title"),
                label: env.I18n.T("github.issue.title"),
                ...FIELD,
            }),
            ui.field({
                key: "github-issue-body",
                editor: env.issueBody,
                placeholder: env.I18n.T("github.issue.body"),
                label: env.I18n.T("github.issue.body"),
                ...FIELD,
            }),
            ui.button({
                key: "github-issue-create",
                text: env.I18n.T("github.issue.create"),
                variant: "neutral",
                size: "small",
                disabled: env.state.github.action.status === "running",
                onPress: () => env.createGithubIssue(),
            }),
        ]),
    ]);
}

function githubPullForm(env, selected) {
    return ui.col({ w: "full", gap: 6, key: "github-pull-form" }, [
        ui.text(env.I18n.T("github.pull.new"), TITLE),
        ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [
            ui.field({
                key: "github-pr-head",
                editor: env.prHead,
                placeholder: env.I18n.T("github.pull.head"),
                label: env.I18n.T("github.pull.head"),
                ...FIELD,
            }),
            ui.field({
                key: "github-pr-title",
                editor: env.prTitle,
                placeholder: env.I18n.T("github.pull.title"),
                label: env.I18n.T("github.pull.title"),
                ...FIELD,
            }),
            ui.field({
                key: "github-pr-body",
                editor: env.prBody,
                placeholder: env.I18n.T("github.pull.body"),
                label: env.I18n.T("github.pull.body"),
                ...FIELD,
            }),
            ui.button({
                key: "github-pr-create",
                text: env.I18n.T("github.pull.create"),
                variant: "neutral",
                size: "small",
                disabled: env.state.github.action.status === "running",
                onPress: () => env.createGithubPullRequest(),
            }),
        ]),
    ]);
}

function githubRepoItems(env, selected) {
    if (selected.status === "idle" || selected.status === "loading") return loading();
    if (selected.status === "failed") return failed(env, selected.error, () => env.loadGithubRepo());
    const items = selected.items || [];
    if (items.length === 0) {
        const key =
            selected.tab === "branches"
                ? "github.branches.empty"
                : selected.tab === "issues"
                  ? "github.issues.empty"
                  : selected.tab === "pulls"
                    ? "github.pulls.empty"
                    : "github.workflows.empty";
        return ui.col(EMPTY, [ui.text(env.I18n.T(key), TITLE), ui.text(env.I18n.T(`${key}.hint`), MUTED)]);
    }
    if (selected.tab === "branches") {
        return ui.col(
            { w: "full", gap: 2 },
            items.map((branch, i) =>
                ui.row({ key: `github-branch-${i}`, w: "full", gap: 8, align: "center", px: 8, py: 6 }, [
                    ui.text(String(branch.name || ""), BODY),
                    branch.protected ? ui.badge({ text: env.I18n.T("github.branch.protected"), variant: "subtle" }) : null,
                    ui.spacer({ grow: 1 }),
                    ui.text(String((branch.commit && branch.commit.sha) || "").slice(0, 7), FAINT),
                ]),
            ),
        );
    }
    if (selected.tab === "issues") {
        return ui.col(
            { w: "full", gap: 6 },
            items.map((issue, i) => githubIssueRow(env, selected, issue, i)),
        );
    }
    if (selected.tab === "pulls") {
        return ui.col(
            { w: "full", gap: 6 },
            items.map((pull, i) =>
                ui.col({ key: `github-pull-${i}`, w: "full", gap: 3, px: 10, py: 8, radius: 8, fill: "surface-1" }, [
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.text(`#${pull.number} ${String(pull.title || "")}`, TITLE),
                        pull.draft ? ui.badge({ text: env.I18n.T("github.draft"), variant: "subtle" }) : null,
                        ui.spacer({ grow: 1 }),
                        pull.html_url
                            ? ui.button({
                                  key: `github-pull-open-${i}`,
                                  text: env.I18n.T("github.open"),
                                  variant: "ghost-muted",
                                  size: "small",
                                  onPress: () => env.openUrl(pull.html_url),
                              })
                            : null,
                    ]),
                    ui.text(
                        `${(pull.user && pull.user.login) || ""} Â· ${(pull.head && pull.head.ref) || ""} â†’ ${(pull.base && pull.base.ref) || ""}`,
                        FAINT,
                    ),
                ]),
            ),
        );
    }
    return ui.col({ w: "full", gap: 6 }, [
        ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [
            ui.field({
                key: "github-workflow-ref",
                editor: env.workflowRef,
                placeholder: env.I18n.T("github.workflow.ref", { branch: selected.defaultBranch }),
                label: env.I18n.T("github.workflow.ref", { branch: selected.defaultBranch }),
                ...FIELD,
            }),
            ui.button({
                key: "github-workflows-refresh",
                text: env.I18n.T("action.refresh"),
                variant: "ghost-muted",
                size: "small",
                disabled: selected.status === "loading",
                onPress: () => env.loadGithubRepo(),
            }),
        ]),
        ...items.map((workflow, i) =>
            ui.row({ key: `github-workflow-${i}`, w: "full", gap: 8, align: "center", px: 10, py: 8, radius: 8, fill: "surface-1" }, [
                ui.col({ gap: 2, grow: 1, shrink: true, minW: 0 }, [
                    ui.text(String(workflow.name || workflow.path || workflow.id || env.I18n.T("github.workflow.unnamed")), TITLE),
                    ui.text(String(workflow.path || workflow.id || ""), FAINT),
                ]),
                workflow.state ? ui.badge({ text: String(workflow.state), variant: "subtle" }) : null,
                ui.button({
                    key: `github-workflow-run-${i}`,
                    text: env.I18n.T("github.workflow.run"),
                    variant: "neutral",
                    size: "small",
                    disabled: env.state.github.action.status === "running",
                    onPress: () => env.dispatchGithubWorkflow(workflow),
                }),
                workflow.html_url
                    ? ui.button({
                          key: `github-workflow-open-${i}`,
                          text: env.I18n.T("github.open"),
                          variant: "ghost-muted",
                          size: "small",
                          onPress: () => env.openUrl(workflow.html_url),
                      })
                    : null,
            ]),
        ),
    ]);
}

function githubIssueRow(env, selected, issue, i) {
    const open = selected.commentIssue === issue.number;
    return ui.col({ key: `github-issue-${i}`, w: "full", gap: 6, px: 10, py: 8, radius: 8, fill: "surface-1" }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(`#${issue.number} ${String(issue.title || "")}`, TITLE),
            ui.badge({
                text: issue.state === "closed" ? env.I18n.T("github.issue.closed") : env.I18n.T("github.issue.open"),
                variant: issue.state === "closed" ? "subtle" : "success",
            }),
            ui.spacer({ grow: 1 }),
            ui.button({
                key: `github-issue-toggle-${i}`,
                text: issue.state === "closed" ? env.I18n.T("github.issue.reopen") : env.I18n.T("github.issue.close"),
                variant: "ghost-muted",
                size: "small",
                disabled: env.state.github.action.status === "running",
                onPress: () => env.toggleGithubIssue(issue),
            }),
            ui.button({
                key: `github-issue-comment-${i}`,
                text: env.I18n.T("github.issue.comment"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.selectGithubIssue(issue.number),
            }),
            issue.html_url
                ? ui.button({
                      key: `github-issue-open-${i}`,
                      text: env.I18n.T("github.open"),
                      variant: "ghost-muted",
                      size: "small",
                      onPress: () => env.openUrl(issue.html_url),
                  })
                : null,
        ]),
        ui.text(
            [
                issue.user && issue.user.login ? `@${issue.user.login}` : "",
                typeof issue.comments === "number" ? env.I18n.T("github.issue.comments", { count: String(issue.comments) }) : "",
            ]
                .filter(Boolean)
                .join(" Â· "),
            FAINT,
        ),
        open
            ? ui.row({ w: "full", gap: 8, align: "center", shrink: true, minW: 0 }, [
                  ui.field({
                      key: `github-issue-comment-body-${i}`,
                      editor: env.commentBody,
                      placeholder: env.I18n.T("github.issue.commentPlaceholder"),
                      label: env.I18n.T("github.issue.commentPlaceholder"),
                      ...FIELD,
                  }),
                  ui.button({
                      key: `github-issue-comment-send-${i}`,
                      text: env.I18n.T("github.issue.commentSend"),
                      variant: "neutral",
                      size: "small",
                      disabled: env.state.github.action.status === "running",
                      onPress: () => env.commentOnGithubIssue(issue.number),
                  }),
              ])
            : null,
    ]);
}

function bundledDetails(env, item) {
    const publisher = item.publisher || {};
    return ui.col({ w: "full", gap: 10, px: 16, py: 12 }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.button({
                key: "details-back",
                text: env.I18n.T("action.back"),
                variant: "ghost-muted",
                size: "small",
                onPress: () => env.clearDetails(),
            }),
            ui.text(String(item.name || item.id), TITLE),
            ui.badge({ text: env.I18n.T("marketplace.bundled"), variant: "accent" }),
        ]),
        ui.text(String(item.description || ""), BODY),
        ui.text(`${env.I18n.T("marketplace.publisher")}: ${publisherLabel(publisher.name || publisher.id || "Devify")}`, MUTED),
        ui.text(
            [
                `${env.I18n.T("marketplace.requires")}: Censor ${String(item.contract || "")}`,
                `${env.I18n.T("marketplace.version")}: ${String(item.version || "")}`,
            ].join(" Â· "),
            FAINT,
        ),
        ui.row({ w: "full", gap: 6, align: "center" }, [
            ui.text(env.I18n.T("marketplace.bundled.hint"), MUTED),
        ]),
    ]);
}

function packageSection(env) {
    const s = env.state.packages;
    if (s.status === "loading") return ui.row({ w: "full", py: 12, center: true }, [ui.loader({ size: 14 })]);
    if (s.status === "failed") return ui.text(String(s.error || ""), FAINT);
    if (s.items.length === 0) {
        return ui.col(CARD, [ui.text(env.I18n.T("install.unavailable"), TITLE), ui.text(env.I18n.T("install.unavailable.hint"), MUTED)]);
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
    const error = env.state.action.status === "failed" && env.state.action.id === pkg.hash ? env.state.action.error : null;
    const tone = status === "published" ? "success" : status === "revoked" ? "danger" : "warning";
    const current = env.installedOf(pkg.pluginID);
    const installedVersion = current && current.plugin ? String(current.plugin.version || "") : null;
    const delta = installedVersion ? compare(pkg.version, installedVersion) : undefined;
    const action =
        status !== "published" || !entry.compatible
            ? null
            : delta === 0
              ? ui.badge({ text: env.I18n.T("package.installed"), variant: "neutral" })
              : delta !== undefined && delta < 0
                ? null
                : ui.button({
                      key: `install-package-${i}`,
                      text: delta === undefined ? env.I18n.T("action.install") : env.I18n.T("action.update"),
                      variant: "neutral",
                      size: "small",
                      disabled: busy,
                      onPress: () => env.installPackage(entry),
                  });
    return ui.col({ ...CARD, key: `package-${i}` }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(String(pkg.version || ""), TITLE),
            ui.badge({ text: status, variant: tone }),
            ui.badge({ text: String(pkg.channel || "stable"), variant: "subtle" }),
            entry.compatible ? null : ui.badge({ text: env.I18n.T("package.incompatible"), variant: "warning" }),
            ui.spacer({ grow: 1 }),
            action,
            busy ? ui.loader({ size: 12 }) : null,
        ]),
        ui.text([formatSize(pkg.size), String(pkg.keyID || "")].filter(Boolean).join(" Â· "), FAINT),
        entry.compatible ? null : ui.text((entry.reasons || []).join(" "), FAINT),
        error ? ui.text(String(error), { ...FAINT, color: "status-danger" }) : null,
    ]);
}

function publishers(env) {
    const s = env.state.publishers;
    if (s.status === "idle" || s.status === "loading") return loading();
    if (s.status === "failed") return failed(env, s.error, () => env.refreshPublishers());
    const q = String(env.state.query || "").trim().toLowerCase();
    const items = q
        ? s.items.filter((key) =>
              [key.publisherID, key.publisherName, key.source, key.fingerprint]
                  .some((value) => String(value || "").toLowerCase().includes(q)),
          )
        : s.items;
    if (items.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("publishers.empty"), TITLE), ui.text(env.I18n.T("publishers.empty.hint"), MUTED)]);
    }
    return ui.col({ w: "full" }, items.map((key, i) => publisherRow(env, key, i)));
}

// Devify's publisher card: emblem, name and all publisher data in one horizontal row,
// with no revoke control on desktop.
function publisherRow(env, key, i) {
    const revoked = key.status === "revoked";
    const data = [
        `${env.I18n.T("publisher.keyID")}: ${key.keyID}`,
        `${env.I18n.T("publisher.fingerprint")}: ${key.fingerprint}`,
        `${env.I18n.T("publisher.source")}: ${key.source}`,
        date(key.timeCreated),
        key.timeRevoked ? `${env.I18n.T("publisher.revokedAt")}: ${date(key.timeRevoked)}` : "",
    ].filter(Boolean);
    return ui.row(
        {
            ...ROW,
            key: `publisher-${i}`,
            gap: 12,
            align: "center",
            wrap: true,
            radius: 12,
            fill: "surface-1",
            hover: "surface-hover",
            hoverTransition: "instant",
        },
        [
            ui.box({ w: 36, h: 36, center: true, radius: 10, fill: "bg-base", shrink: false }, [
                env.devifyImage != null
                    ? ui.image({ image: env.devifyImage, w: 32, h: 32, fit: "contain", label: "Devify" })
                    : ui.image({ src: DEVIFY_LOGO, w: 32, h: 32, fit: "contain", label: "Devify" }),
            ]),
            ui.text(publisherLabel(key.publisherName), TITLE),
            ui.badge({ text: revoked ? env.I18n.T("publisher.revoked") : env.I18n.T("publisher.trusted"), variant: revoked ? "danger" : "success" }),
            ...data.map((value, at) => ui.text(value, FAINT, { key: `publisher-data-${at}` })),
        ],
    );
}

function formatSize(size) {
    if (typeof size !== "number" || size <= 0) return "";
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

module.exports = view;
