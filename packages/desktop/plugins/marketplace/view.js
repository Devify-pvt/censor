// The Plugins sidebar entry and dialog. Installed shows the server's lifecycle per plugin with
// real controls; Marketplace searches the catalog, shows details and installs published package
// versions; Publishers shows the persistent trust store. Nothing is invented: no Active badge
// without an active runtime, no verified publisher without the marketplace's own flag.

const ui = require("@opencode/ui");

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
const CARD = Object.freeze({ w: "full", gap: 6, px: 12, py: 10, radius: 8, fill: "surface-1" });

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
    const tabs = ui.row({ gap: 4, shrink: true, minW: 0 }, [
        ui.button({ key: "tab-marketplace", text: env.I18n.T("tab.marketplace"), variant: s.tab === "marketplace" ? "neutral" : "ghost-muted", size: "small", onPress: () => env.setTab("marketplace") }),
        ui.button({ key: "tab-installed", text: env.I18n.T("tab.installed"), variant: s.tab === "installed" ? "neutral" : "ghost-muted", size: "small", onPress: () => env.setTab("installed") }),
        ui.button({ key: "tab-publishers", text: env.I18n.T("tab.publishers"), variant: s.tab === "publishers" ? "neutral" : "ghost-muted", size: "small", onPress: () => env.setTab("publishers") }),
    ]);
    const search = ui.field({
        key: "marketplace-search",
        editor: env.search,
        placeholder: env.I18n.T("marketplace.search"),
        label: env.I18n.T("marketplace.search"),
        size: "large",
        grow: 1,
    });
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
        ui.col({ key: "plugins-scroll", w: "full", grow: 1, minH: 0, shrink: true, minW: 0, scrollY: true }, [content]),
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
            ui.text(String(plugin.name || plugin.id || "plugin"), TITLE),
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
        ui.row({ w: "full", gap: 6, shrink: true, minW: 0, wrap: true }, chips),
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

function logo(item) {
    const src = typeof item.icon === "string" && /^https?:\/\//.test(item.icon)
        ? item.icon
        : typeof item.logo === "string" && /^https?:\/\//.test(item.logo)
          ? item.logo
          : "";
    if (src) {
        return ui.box({ w: 36, h: 36, center: true, radius: 8, fill: "surface-1", clip: true }, [
            ui.image({ src, w: 36, h: 36, fit: "contain" }, ui.icon(PLUGIN_ICONS[item.id] || "plugins", { size: 18, color: "icon-weak" })),
        ]);
    }
    const name = PLUGIN_ICONS[item.id] || "plugins";
    return ui.box({ w: 36, h: 36, center: true, radius: 8, fill: "surface-1" }, [
        ui.icon(name, { size: 18, color: "icon-weak" }),
    ]);
}

function catalogRow(env, item, i) {
    const isInstalled = Boolean(env.installedOf && env.installedOf(item.id));
    const linked = env.state && env.state.account && env.state.account.linkedPlugin === item.name;
    const right = item.bundled
        ? ui.text(String(item.version || ""), FAINT)
        : item.linkable
          ? ui.row({ gap: 8, align: "center", shrink: true }, [
                linked ? ui.badge({ text: env.I18n.T("marketplace.linked"), variant: "success" }) : null,
                ui.icon("open", { size: 14, color: "icon-weak" }),
            ])
          : ui.icon(isInstalled ? "more-vertical" : "plus", { size: 16, color: "icon-weak" });
    return ui.row(
        {
            key: `catalog-${i}`,
            grow: 1,
            shrink: true,
            minW: 0,
            gap: 12,
            px: 12,
            py: 10,
            radius: 8,
            align: "center",
            role: "button",
            label: String(item.name),
            onPress: () => env.loadDetails(item.id),
        },
        [
            logo(item),
            ui.col({ w: "full", gap: 2, grow: 1, shrink: true, minW: 0 }, [
                ui.row({ gap: 8, align: "center", shrink: true, minW: 0 }, [
                    ui.text(String(item.name), TITLE),
                    item.bundled ? ui.badge({ text: env.I18n.T("marketplace.bundled"), variant: "subtle" }) : null,
                    item.linkable ? ui.badge({ text: env.I18n.T("marketplace.integration"), variant: "accent" }) : null,
                ]),
                ui.text(String(item.description || item.tagline || ""), { ...MUTED, w: "full", shrink: true, minW: 0, wrap: true }),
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
                  `${env.I18n.T("marketplace.requires")}: Censor ${String(plugin.latest.minCensorVersion || "")} · ${(plugin.latest.platforms || []).join(", ")}`,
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
    const publisher = item.publisher || {};
    const publisherName = String(publisher.name || item.publisherName || publisher.id || item.publisher || "Censor");
    const scopes = Array.isArray(item.linkScopes) ? item.linkScopes : [];
    const linked = env.state && env.state.account && env.state.account.linkedPlugin === item.name;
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
        ui.text(String(item.description || item.tagline || ""), BODY),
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
                ui.row({ gap: 8, align: "center", shrink: true }, [
                    ui.button({
                        key: "link-open",
                        text: env.I18n.T("action.link"),
                        variant: "neutral",
                        size: "small",
                        onPress: () => env.openLink(item),
                    }),
                    ui.field({
                        key: "link-code",
                        editor: env.linkCode,
                        placeholder: env.I18n.T("marketplace.link.code"),
                        label: env.I18n.T("marketplace.link.code"),
                        size: "small",
                        grow: 1,
                    }),
                    ui.button({
                        key: "link-exchange",
                        text: env.I18n.T("action.connect"),
                        variant: "ghost-muted",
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
        ui.text(`${env.I18n.T("marketplace.publisher")}: ${String(publisher.name || publisher.id || "Censor")}`, MUTED),
        ui.text(
            [
                `${env.I18n.T("marketplace.requires")}: Censor ${String(item.contract || "")}`,
                `${env.I18n.T("marketplace.version")}: ${String(item.version || "")}`,
            ].join(" · "),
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
        ui.text([formatSize(pkg.size), String(pkg.keyID || "")].filter(Boolean).join(" · "), FAINT),
        entry.compatible ? null : ui.text((entry.reasons || []).join(" "), FAINT),
        error ? ui.text(String(error), { ...FAINT, color: "status-danger" }) : null,
    ]);
}

function publishers(env) {
    const s = env.state.publishers;
    if (s.status === "idle" || s.status === "loading") return loading();
    if (s.status === "failed") return failed(env, s.error, () => env.refreshPublishers());
    if (s.items.length === 0) {
        return ui.col(EMPTY, [ui.text(env.I18n.T("publishers.empty"), TITLE), ui.text(env.I18n.T("publishers.empty.hint"), MUTED)]);
    }
    return ui.col({ w: "full" }, s.items.map((key, i) => publisherRow(env, key, i)));
}

function publisherRow(env, key, i) {
    const busy = env.state.action.status === "running" && env.state.action.id === key.keyID;
    const error = env.state.action.status === "failed" && env.state.action.id === key.keyID ? env.state.action.error : null;
    const revoked = key.status === "revoked";
    return ui.col({ ...ROW, key: `publisher-${i}` }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(`${key.publisherName} (${key.publisherID})`, TITLE),
            ui.badge({ text: revoked ? env.I18n.T("publisher.revoked") : env.I18n.T("publisher.trusted"), variant: revoked ? "danger" : "success" }),
            ui.spacer({ grow: 1 }),
            revoked
                ? null
                : ui.button({
                      text: env.I18n.T("action.revoke"),
                      variant: "ghost-muted",
                      size: "small",
                      disabled: busy,
                      onPress: () => env.revokePublisher(key.keyID, `${key.publisherName} (${key.publisherID})`),
                  }),
            busy ? ui.loader({ size: 12 }) : null,
        ]),
        ui.text(`${env.I18n.T("publisher.keyID")}: ${key.keyID}`, FAINT),
        ui.text(`${env.I18n.T("publisher.fingerprint")}: ${key.fingerprint}`, FAINT),
        ui.text(
            [
                `${env.I18n.T("publisher.source")}: ${key.source}`,
                date(key.timeCreated),
                key.timeRevoked ? `${env.I18n.T("publisher.revokedAt")}: ${date(key.timeRevoked)}` : "",
            ]
                .filter(Boolean)
                .join(" · "),
            FAINT,
        ),
        error ? ui.text(String(error), { ...FAINT, color: "status-danger" }) : null,
    ]);
}

function formatSize(size) {
    if (typeof size !== "number" || size <= 0) return "";
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

module.exports = view;
