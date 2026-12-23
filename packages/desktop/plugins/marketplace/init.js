// The Plugins entry in the left sidebar (`sidebar.section`) and the Plugins dialog it opens:
// Marketplace, Installed and Publishers tabs over the server's marketplace API. Every state
// shown comes from the server: a plugin is only Active when its runtime actually initialized,
// and a publisher is only Verified when the catalog says so.

const plugin = require("@opencode/plugin");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Theme = ctx.GetService("Theme");

    const changed = ctx.CreateSignal();
    const search = ctx.CreateEditor("");
    // A newer request owns the state; an older in-flight answer is dropped.
    let generation = 0;
    let catalogGeneration = 0;

    const state = {
        tab: "installed", // "marketplace" | "installed" | "publishers"
        installed: { status: "idle", items: [], error: null },
        catalog: { status: "idle", items: [], categories: [], error: null },
        packages: { status: "idle", items: [], error: null },
        publishers: { status: "idle", items: [], error: null },
        query: "",
        category: null,
        details: null,
        detailsStatus: "idle",
        action: { status: "idle", id: null, error: null },
    };

    const fire = () => changed.Fire();
    const message = (error) => String(error && error.message ? error.message : error);

    async function request(method, path, body) {
        if (!Server.IsLive()) throw new Error(I18n.T("error.server"));
        const res = await Server.RequestAsync(method, path, body === undefined ? null : body, { timeout: 20 });
        if (!res.ok) {
            const detail = res.json && (res.json.message || res.json._tag);
            throw Object.assign(new Error(detail || res.error || `HTTP ${res.status}`), {
                body: res.json,
                status: res.status,
            });
        }
        return res.json;
    }

    function refreshInstalled() {
        const gen = ++generation;
        state.installed.status = "loading";
        state.installed.error = null;
        fire();
        task.spawn(async () => {
            try {
                const items = await request("GET", "/api/experimental/marketplace/installed");
                if (gen !== generation) return;
                state.installed.items = Array.isArray(items) ? items : [];
                state.installed.status = "ready";
            } catch (error) {
                if (gen !== generation) return;
                state.installed.status = "failed";
                state.installed.error = message(error);
            }
            fire();
        });
    }

    function refreshCatalog() {
        const gen = ++catalogGeneration;
        state.catalog.status = "loading";
        state.catalog.error = null;
        fire();
        task.spawn(async () => {
            try {
                const parts = [];
                if (state.query) parts.push(`query=${encodeURIComponent(state.query)}`);
                if (state.category) parts.push(`category=${encodeURIComponent(state.category)}`);
                const suffix = parts.length > 0 ? `?${parts.join("&")}` : "";
                const [items, categories] = await Promise.all([
                    request("GET", `/api/experimental/marketplace/plugins${suffix}`),
                    state.catalog.categories.length > 0
                        ? Promise.resolve(state.catalog.categories)
                        : request("GET", "/api/experimental/marketplace/categories"),
                ]);
                if (gen !== catalogGeneration) return;
                state.catalog.items = Array.isArray(items) ? items : [];
                state.catalog.categories = Array.isArray(categories) ? categories : [];
                state.catalog.status = "ready";
            } catch (error) {
                if (gen !== catalogGeneration) return;
                state.catalog.status = "failed";
                state.catalog.error = message(error);
            }
            fire();
        });
    }

    function refreshPublishers() {
        state.publishers.status = "loading";
        state.publishers.error = null;
        fire();
        task.spawn(async () => {
            try {
                const items = await request("GET", "/api/experimental/marketplace/publishers");
                state.publishers.items = Array.isArray(items) ? items : [];
                state.publishers.status = "ready";
            } catch (error) {
                state.publishers.status = "failed";
                state.publishers.error = message(error);
            }
            fire();
        });
    }

    function loadDetails(id) {
        state.detailsStatus = "loading";
        state.details = null;
        state.packages = { status: "idle", items: [], error: null };
        fire();
        task.spawn(async () => {
            try {
                const details = await request("GET", `/api/experimental/marketplace/plugins/${encodeURIComponent(id)}`);
                state.details = details;
                state.detailsStatus = details ? "ready" : "missing";
                if (details) {
                    state.packages = { status: "loading", items: [], error: null };
                    fire();
                    try {
                        const items = await request(
                            "GET",
                            `/api/experimental/marketplace/plugins/${encodeURIComponent(id)}/packages`,
                        );
                        state.packages = { status: "ready", items: Array.isArray(items) ? items : [], error: null };
                    } catch (error) {
                        state.packages = { status: "failed", items: [], error: message(error) };
                    }
                }
            } catch (error) {
                state.detailsStatus = "failed";
                state.catalog.error = message(error);
            }
            fire();
        });
    }

    function clearDetails() {
        state.details = null;
        state.detailsStatus = "idle";
        state.packages = { status: "idle", items: [], error: null };
        fire();
    }

    const installedOf = (id) => state.installed.items.find((item) => item.plugin && item.plugin.id === id);

    // Installs one published version. An unknown publisher key is a two-step decision: the
    // server answers ConfirmationRequired with its fingerprint, and only an explicit second
    // confirmation retries with confirmPublisher. Revoked keys never reach that retry.
    async function installPackage(entry) {
        const pkg = entry.package || {};
        const publisher = pkg.publisher || {};
        const current = installedOf(pkg.pluginID);
        const granted = (current && current.plugin && current.plugin.permissions) || [];
        const added = (pkg.permissions || []).filter((permission) => !granted.includes(permission));
        const accepted = await Dialog.ConfirmAsync({
            title: I18n.T("confirm.install.title"),
            body: I18n.T("confirm.install.body", {
                publisher: `${publisher.name || publisher.id || ""} (${publisher.id || ""})`,
                version: String(pkg.version || ""),
                keyID: String(pkg.keyID || ""),
                permissions:
                    pkg.permissions && pkg.permissions.length > 0
                        ? I18n.List(pkg.permissions.map(String))
                        : I18n.T("permissions.none"),
                added: added.length > 0 ? I18n.List(added.map(String)) : I18n.T("permissions.none"),
            }),
            confirmLabel: current ? I18n.T("action.update") : I18n.T("action.install"),
        });
        if (!accepted) return;

        const install = (confirmPublisher) =>
            request("POST", `/api/experimental/marketplace/packages/${encodeURIComponent(pkg.hash)}/install`, {
                consent: true,
                ...(confirmPublisher ? { confirmPublisher: true } : {}),
            });

        state.action = { status: "running", id: pkg.hash, error: null };
        fire();
        try {
            try {
                await install(false);
            } catch (error) {
                const failure = error && error.body;
                if (!failure || failure._tag !== "MarketplaceConfirmationRequiredError") throw error;
                const trusted = await Dialog.ConfirmAsync({
                    title: I18n.T("confirm.publisher.title"),
                    body: I18n.T("confirm.publisher.body", {
                        publisher: failure.publisher,
                        keyID: failure.keyID,
                        fingerprint: failure.fingerprint,
                    }),
                    confirmLabel: I18n.T("action.trust"),
                    destructive: true,
                });
                if (!trusted) {
                    state.action = { status: "idle", id: null, error: null };
                    fire();
                    return;
                }
                await install(true);
            }
            state.action = { status: "idle", id: null, error: null };
            refreshInstalled();
            refreshPublishers();
        } catch (error) {
            state.action = { status: "failed", id: pkg.hash, error: message(error) };
        }
        fire();
    }

    async function revokePublisher(keyID, publisher) {
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("confirm.revoke.title"),
            body: I18n.T("confirm.revoke.body", { publisher }),
            confirmLabel: I18n.T("action.revoke"),
            destructive: true,
        });
        if (!confirmed) return;
        state.action = { status: "running", id: keyID, error: null };
        fire();
        try {
            await request("DELETE", `/api/experimental/marketplace/publishers/${encodeURIComponent(keyID)}`);
            state.action = { status: "idle", id: null, error: null };
            refreshPublishers();
            refreshInstalled();
        } catch (error) {
            state.action = { status: "failed", id: keyID, error: message(error) };
        }
        fire();
    }

    async function revokePermission(id, permission) {
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("confirm.permission.title"),
            body: I18n.T("confirm.permission.body", { permission }),
            confirmLabel: I18n.T("action.revoke"),
            destructive: true,
        });
        if (!confirmed) return;
        state.action = { status: "running", id, error: null };
        fire();
        try {
            await request(
                "DELETE",
                `/api/experimental/marketplace/installed/${encodeURIComponent(id)}/permissions/${encodeURIComponent(permission)}`,
            );
            state.action = { status: "idle", id: null, error: null };
            refreshInstalled();
        } catch (error) {
            state.action = { status: "failed", id, error: message(error) };
        }
        fire();
    }

    async function act(id, action) {
        state.action = { status: "running", id, error: null };
        fire();
        try {
            const base = `/api/experimental/marketplace/installed/${encodeURIComponent(id)}`;
            if (action === "enable") await request("POST", `${base}/enable`);
            if (action === "disable") await request("POST", `${base}/disable`);
            if (action === "uninstall") {
                const confirmed = await Dialog.ConfirmAsync({
                    title: I18n.T("confirm.uninstall.title"),
                    body: I18n.T("confirm.uninstall.body"),
                    confirmLabel: I18n.T("action.uninstall"),
                    destructive: true,
                });
                if (!confirmed) {
                    state.action = { status: "idle", id: null, error: null };
                    fire();
                    return;
                }
                await request("DELETE", `${base}?credentials=remove`);
            }
            state.action = { status: "idle", id: null, error: null };
        } catch (error) {
            state.action = { status: "failed", id, error: message(error) };
        }
        refreshInstalled();
    }

    function setTab(tab) {
        if (!["marketplace", "installed", "publishers"].includes(tab) || state.tab === tab) return;
        state.tab = tab;
        fire();
        if (tab === "installed") refreshInstalled();
        if (tab === "marketplace") refreshCatalog();
        if (tab === "publishers") refreshPublishers();
    }

    function setCategory(category) {
        state.category = state.category === category ? null : category;
        refreshCatalog();
    }

    function clearSearch() {
        search.SetText("");
        state.query = "";
        refreshCatalog();
    }

    search.Changed.Connect((text) => {
        state.query = text;
        if (state.tab === "marketplace") refreshCatalog();
    });
    search.Submitted.Connect(() => {
        if (state.tab === "marketplace") refreshCatalog();
    });

    function open() {
        Dialog.Open("plugins");
        // The installed list is the source of truth for actions on every tab, so it is always fresh.
        refreshInstalled();
        if (state.tab === "marketplace") refreshCatalog();
        if (state.tab === "publishers") refreshPublishers();
    }

    const env = {
        I18n,
        Theme,
        state,
        search,
        open,
        refreshInstalled,
        refreshCatalog,
        refreshPublishers,
        loadDetails,
        clearDetails,
        installPackage,
        revokePublisher,
        revokePermission,
        act,
        setTab,
        setCategory,
        clearSearch,
        installedOf,
        version: () => changed.Version(),
    };

    ctx.AddSlot({
        id: "entry",
        at: "sidebar.section",
        order: 10,
        render: (v) =>
            v.Memo("plugins-entry", `${changed.Version()}|${Theme.Current().id}|${I18n.Locale().id}`, () =>
                getView().entry(env, v),
            ),
    });

    ctx.AddDialog({
        id: "plugins",
        title: I18n.T("title"),
        size: "large",
        render: (v) => {
            const version = `${changed.Version()}|${state.tab}|${state.installed.status}|${state.installed.items.length}|${state.catalog.status}|${state.catalog.items.length}|${state.packages.status}|${state.packages.items.length}|${state.publishers.status}|${state.publishers.items.length}|${state.detailsStatus}|${Theme.Current().id}|${I18n.Locale().id}`;
            return v.Memo("plugins-dialog", version, () => getView().render(env, v));
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.open"),
        slash: { name: "plugins" },
        run: open,
    });
});
