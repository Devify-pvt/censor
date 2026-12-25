// The Plugins entry in the left sidebar (`sidebar.section`) and the Plugins dialog it opens:
// Marketplace, Installed and Publishers tabs. Marketplace shows the real Censor website
// integration plugins (linkable OAuth integrations) plus the desktop's bundled feature plugins.
// Every state shown comes from the server/website: no fake badges or fake install states.

const plugin = require("@opencode/plugin");
// Real plugins bundled with this Censor Desktop build, from their plugin.toml manifests.
const BUNDLED = require("./catalog.json");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

const CATALOG_URL = "https://censor-ai.web.app/api/marketplace/catalog";
const LINK_URL = "https://censor-ai.web.app/marketplace/link";
const EXCHANGE_URL = "https://censor-ai.web.app/api/marketplace/link/exchange";
const ACCOUNT_STORE_KEY = "marketplace.account";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Theme = ctx.GetService("Theme");
    const Http = ctx.GetService("Http");
    const System = ctx.GetService("System");
    const Store = ctx.GetService("Store");

    const changed = ctx.CreateSignal();
    const search = ctx.CreateEditor("");
    const linkCode = ctx.CreateEditor("");
    // A newer request owns the state; an older in-flight answer is dropped.
    let generation = 0;
    let catalogGeneration = 0;
    let rawCatalog = null;

    const accountStore = Store && Store.Value ? Store.Value(ACCOUNT_STORE_KEY, null) : null;
    const savedAccount = accountStore && accountStore.Get ? accountStore.Get() : null;
    const initialAccount =
        savedAccount && typeof savedAccount === "object" && savedAccount.token
            ? { status: "linked", token: String(savedAccount.token), user: savedAccount.user || null, error: null }
            : { status: "unlinked", token: null, user: null, error: null };

    const state = {
        tab: "marketplace", // "marketplace" | "installed" | "publishers"
        installed: { status: "idle", items: [], error: null },
        catalog: { status: "idle", items: [], categories: [], error: null },
        packages: { status: "idle", items: [], error: null },
        publishers: { status: "idle", items: [], error: null },
        account: initialAccount,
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

    async function httpJson(method, url, body) {
        if (!Http || !Http.FetchAsync) throw new Error(I18n.T("error.server"));
        const headers = { accept: "application/json" };
        if (state.account.token) headers.authorization = `Bearer ${state.account.token}`;
        if (body !== undefined) headers["content-type"] = "application/json";
        const res = await Http.FetchAsync({
            url,
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            timeout: 20,
        });
        if (!res.ok) {
            const detail = res.json && (res.json.message || res.json.error || res.json._tag);
            throw Object.assign(new Error(detail || res.error || `HTTP ${res.status}`), {
                body: res.json,
                status: res.status,
            });
        }
        return res.json;
    }

    function normalizeEntry(entry) {
        if (!entry) return null;
        const p = entry.plugin ? entry.plugin : entry;
        if (!p || !p.id) return null;
        return {
            ...p,
            bundled: Boolean(entry.bundled || p.bundled),
            type: entry.type || p.type || "plugin",
            linkable: Boolean(entry.oauth || p.oauth || (entry.linkScopes && entry.linkScopes.length) || (p.linkScopes && p.linkScopes.length)),
            oauth: entry.oauth || p.oauth || null,
            linkScopes: entry.linkScopes || p.linkScopes || [],
        };
    }

    function mergeCatalogs(web, bundled) {
        const webEntries = Array.isArray(web) ? web : Array.isArray(web && web.entries) ? web.entries : [];
        const bundledEntries = Array.isArray(bundled && bundled.entries) ? bundled.entries : [];
        const seen = new Set();
        const entries = [];
        // Website integration plugins first (what the user links), then bundled desktop plugins.
        for (const entry of webEntries) {
            const n = normalizeEntry(entry);
            if (!n || seen.has(n.id)) continue;
            seen.add(n.id);
            entries.push(n);
        }
        for (const entry of bundledEntries) {
            const n = normalizeEntry(entry);
            if (!n || seen.has(n.id)) continue;
            seen.add(n.id);
            entries.push({ ...n, bundled: true });
        }
        const categories = [];
        const catSeen = new Set();
        const rawCats = []
            .concat(Array.isArray(web && web.categories) ? web.categories : [])
            .concat(Array.isArray(bundled && bundled.categories) ? bundled.categories : []);
        for (const c of rawCats) {
            if (!c || !c.id || catSeen.has(c.id)) continue;
            if (!entries.some((e) => e.category === c.id)) continue;
            catSeen.add(c.id);
            categories.push({ id: c.id, name: c.name || c.label || c.id });
        }
        return { entries, categories };
    }

    function filterCatalog(data) {
        const entries = Array.isArray(data && data.entries) ? data.entries : [];
        const categories = Array.isArray(data && data.categories) ? data.categories : [];
        const q = state.query.trim().toLowerCase();
        const cat = state.category;
        const items = entries.filter((p) => {
            if (!p) return false;
            if (cat && p.category !== cat) return false;
            if (!q) return true;
            const name = String(p.name || "").toLowerCase();
            const desc = String(p.description || p.tagline || "").toLowerCase();
            const id = String(p.id || "").toLowerCase();
            const pub = String((p.publisher && p.publisher.name) || p.publisherName || p.publisher || "").toLowerCase();
            return name.includes(q) || desc.includes(q) || id.includes(q) || pub.includes(q);
        });
        return { items, categories };
    }

    function applyCatalog(data) {
        rawCatalog = data;
        const filtered = filterCatalog(data);
        state.catalog.items = filtered.items;
        state.catalog.categories = filtered.categories;
        state.catalog.status = "ready";
        state.catalog.error = null;
        fire();
    }

    function refreshCatalog() {
        const gen = ++catalogGeneration;
        if (rawCatalog) {
            const filtered = filterCatalog(rawCatalog);
            state.catalog.items = filtered.items;
            state.catalog.categories = filtered.categories;
            state.catalog.status = "ready";
            state.catalog.error = null;
            fire();
            return;
        }
        state.catalog.status = "loading";
        state.catalog.error = null;
        // Show bundled immediately so the dialog is never empty.
        applyCatalog(mergeCatalogs(null, BUNDLED));
        fire();
        task.spawn(async () => {
            try {
                const web = await httpJson("GET", CATALOG_URL);
                if (gen !== catalogGeneration) return;
                applyCatalog(mergeCatalogs(web, BUNDLED));
            } catch (error) {
                if (gen !== catalogGeneration) return;
                // Keep bundled catalog visible; surface web error only if nothing loaded.
                if (!state.catalog.items.length) {
                    state.catalog.status = "failed";
                    state.catalog.error = message(error);
                    fire();
                }
            }
        });
    }

    function forceRefreshCatalog() {
        rawCatalog = null;
        refreshCatalog();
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
        const entry = state.catalog.items.find((item) => item.id === id);
        if (entry && (entry.bundled || entry.linkable)) {
            // Website integration / bundled plugin: details come from the catalog entry itself.
            state.details = { catalog: entry };
            state.detailsStatus = "ready";
            fire();
            return;
        }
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

    function openLink(item) {
        if (!System || !System.OpenInBrowser) return;
        const url = `${LINK_URL}?pluginId=${encodeURIComponent(item.id)}`;
        System.OpenInBrowser(url);
    }

    async function exchangeLinkCode() {
        const code = String(linkCode.GetText ? linkCode.GetText() : "").trim();
        if (!code) return;
        state.action = { status: "running", id: "link", error: null };
        fire();
        try {
            const result = await httpJson("POST", EXCHANGE_URL, { code });
            const account = {
                token: code,
                user: { email: result.email || "", uid: result.uid || "" },
                linkedPlugin: result.pluginName || result.pluginId || "",
                pluginId: result.pluginId || "",
                providerAccessToken: result.providerAccessToken || "",
                linkedAt: result.linkedAt || null,
            };
            state.account = {
                status: "linked",
                token: account.token,
                user: account.user,
                error: null,
                linkedPlugin: account.linkedPlugin,
                pluginId: account.pluginId,
            };
            // Store the exchanged link (including provider token when issued) so Censor can use it.
            if (accountStore && accountStore.Set) accountStore.Set(account);
            if (linkCode.SetText) linkCode.SetText("");
            state.action = { status: "idle", id: null, error: null };
        } catch (error) {
            state.action = { status: "failed", id: "link", error: message(error) };
        }
        fire();
    }

    function unlinkAccount() {
        state.account = { status: "unlinked", token: null, user: null, error: null };
        if (accountStore && accountStore.Set) accountStore.Set(null);
        fire();
    }

    function open() {
        // The Plugins entry toggles: clicking it while the dialog is open closes it.
        if (Dialog.IsOpen("plugins")) {
            Dialog.Close();
            return;
        }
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
        linkCode,
        open,
        refreshInstalled,
        refreshCatalog: forceRefreshCatalog,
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
        openLink,
        exchangeLinkCode,
        unlinkAccount,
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
        size: "fullscreen",
        render: (v) => {
            const version = `${changed.Version()}|${state.tab}|${state.account.status}|${state.installed.status}|${state.installed.items.length}|${state.catalog.status}|${state.catalog.items.length}|${state.packages.status}|${state.packages.items.length}|${state.publishers.status}|${state.publishers.items.length}|${state.detailsStatus}|${Theme.Current().id}|${I18n.Locale().id}`;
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
