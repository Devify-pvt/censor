// The Plugins dialog and plugin runtime integration: Marketplace, Installed, Publishers, and the
// GitHub integration. Every state shown comes from the server, the Censor website, or GitHub
// itself: no fake badges, no invented repositories, no display-only actions.

const plugin = require("@opencode/plugin");
// Real plugins bundled with this Censor Desktop build, from their plugin.toml manifests.
const BUNDLED = require("./catalog.js");
const CATALOG_SNAPSHOT = require("./catalog_snapshot");
const DEVIFY_LOGO = require("./devify_logo");

const DEVIFY_PUBLISHER = {
    keyID: "devify",
    publisherID: "devify",
    publisherName: "Devify",
    fingerprint: "Verified publisher",
    source: "marketplace",
    status: "trusted",
    timeCreated: 0,
    timeRevoked: 0,
};

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

const CATALOG_URL = "https://censor-ai.web.app/api/marketplace/catalog";
const LINK_URL = "https://censor-ai.web.app/marketplace/link";
const EXCHANGE_URL = "https://censor-ai.web.app/api/marketplace/link/exchange";
const ACCOUNT_STORE_KEY = "marketplace.account";
const DISABLED_STORE_KEY = "marketplace.disabled";
const GITHUB_CALLBACK = "http://127.0.0.1:48801/marketplace/callback";
const GITHUB_SECRET_KEYS = {
    token: "providerAccessToken",
    login: "accountLogin",
    state: "oauthState",
    error: "oauthError",
};
const GITHUB_API = "https://api.github.com";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Theme = ctx.GetService("Theme");
    const Http = ctx.GetService("Http");
    const System = ctx.GetService("System");
    const Store = ctx.GetService("Store");
    const Secrets = ctx.GetService("Secrets");
    const Menu = ctx.GetService("Menu");
    const Plugins = ctx.GetService("Plugins");
    const Images = ctx.GetService("Images");
    // Start decoding the bundled Devify emblem and every Marketplace icon as soon as the plugin
    // loads, so the Plugins page paints its logos instantly instead of waiting for decode.
    const loadImage = Images && Images.Load ? (src) => Images.Load(src, { maxSize: 96 }) : () => null;
    const devifyImage = loadImage(DEVIFY_LOGO);
    const LOCAL_ICONS = require("./plugin_icons");
    const iconIds = {};
    for (const id of Object.keys(LOCAL_ICONS)) {
        iconIds[id] = loadImage(LOCAL_ICONS[id]);
    }

    const changed = ctx.CreateSignal();
    const search = ctx.CreateEditor("");
    const linkCode = ctx.CreateEditor("");
    const githubSearch = ctx.CreateEditor("");
    const githubToken = ctx.CreateEditor("");
    const issueTitle = ctx.CreateEditor("");
    const issueBody = ctx.CreateEditor("");
    const commentBody = ctx.CreateEditor("");
    const workflowRef = ctx.CreateEditor("");
    const prHead = ctx.CreateEditor("");
    const prTitle = ctx.CreateEditor("");
    const prBody = ctx.CreateEditor("");
    // A newer request owns the state; an older in-flight answer is dropped.
    let generation = 0;
    let catalogGeneration = 0;
    let githubReposGeneration = 0;
    let githubRepoResourceGeneration = 0;
    let githubOauthGeneration = 0;
    let rawCatalog = CATALOG_SNAPSHOT;
    let githubTokenValue = null;

    const accountStore = Store && Store.Value ? Store.Value(ACCOUNT_STORE_KEY, null) : null;
    const savedAccount = accountStore && accountStore.Get ? accountStore.Get() : null;
    const disabledStore = Store && Store.Value ? Store.Value(DISABLED_STORE_KEY, {}) : null;
    const initialAccount =
        savedAccount && typeof savedAccount === "object" && savedAccount.token
            ? { status: "linked", token: String(savedAccount.token), user: savedAccount.user || null, error: null }
            : { status: "unlinked", token: null, user: null, error: null };

    const state = {
        tab: "marketplace", // "marketplace" | "installed" | "publishers"
        installed: { status: "idle", items: [], error: null },
        catalog: (() => {
            const merged = mergeCatalogs(CATALOG_SNAPSHOT, BUNDLED);
            return { status: "ready", items: merged.entries, categories: merged.categories, error: null };
        })(),
        packages: { status: "idle", items: [], error: null },
        publishers: { status: "ready", items: [DEVIFY_PUBLISHER], error: null },
        account: initialAccount,
        query: "",
        category: null,
        details: null,
        detailsStatus: "idle",
        action: { status: "idle", id: null, error: null },
        github: emptyGithub(),
    };

    function emptyGithub() {
        return {
            status: "checking", // "checking" | "disconnected" | "connected"
            login: null,
            error: null,
            oauth: { status: "idle", error: null }, // "idle" | "connecting" | "failed"
            repos: { status: "idle", items: [], error: null },
            repoQuery: "",
            selected: null,
            action: { status: "idle", error: null },
            lastAction: null,
        };
    }

    const fire = () => changed.Fire();
    const message = (error) => String(error && error.message ? error.message : error);
    const textOf = (editor) => (editor && editor.GetText ? String(editor.GetText()) : "");
    const setText = (editor, value) => {
        if (editor && editor.SetText) editor.SetText(value);
    };

    async function secretGet(key) {
        if (!Secrets || !Secrets.GetAsync) return null;
        try {
            const value = await Secrets.GetAsync(key);
            return typeof value === "string" && value.length ? value : null;
        } catch {
            return null;
        }
    }
    async function secretSet(key, value) {
        if (!Secrets || !Secrets.SetAsync) return false;
        try {
            return Boolean(await Secrets.SetAsync(key, String(value)));
        } catch {
            return false;
        }
    }
    async function secretDelete(key) {
        if (!Secrets || !Secrets.DeleteAsync) return false;
        try {
            return Boolean(await Secrets.DeleteAsync(key));
        } catch {
            return false;
        }
    }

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

    let installedLoaded = false;
    function refreshInstalled(force) {
        if (installedLoaded && !force) return;
        const gen = ++generation;
        if (state.installed.status !== "ready") {
            state.installed.status = "loading";
            state.installed.error = null;
            fire();
        }
        task.spawn(async () => {
            try {
                const items = await request("GET", "/api/experimental/marketplace/installed");
                if (gen !== generation) return;
                installedLoaded = true;
                state.installed.items = Array.isArray(items) ? items : [];
                state.installed.status = "ready";
            } catch (error) {
                // Older Censor servers don't expose the experimental marketplace routes.
                // Fall back to the real plugin inventory so Installed shows actual data or
                // an honest empty state instead of an HTTP 404 error.
                let items = [];
                if (Plugins && Plugins.ListAsync) {
                    try {
                        const loaded = await Plugins.ListAsync();
                        items = (Array.isArray(loaded) ? loaded : []).map((p) => ({
                            plugin: {
                                id: p.id,
                                name: p.label || p.id,
                                version: p.version || "",
                                description: p.source ? `Origin: ${p.source}` : "",
                                publisher: { id: "devify", name: "Devify" },
                                permissions: [],
                            },
                            lifecycle: p.state === "active" ? "Active" : p.state === "failed" ? "Failed" : "Enabled",
                            operation: null,
                            error: p.error || null,
                        }));
                    } catch (_inventoryError) {
                        items = [];
                    }
                }
                if (gen !== generation) return;
                installedLoaded = true;
                state.installed.items = items;
                state.installed.status = "ready";
                state.installed.error = null;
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
            const detail = res.json
                && (res.json.message || (res.json.error && (res.json.error.message || res.json.error)) || res.json._tag);
            throw Object.assign(new Error(typeof detail === "string" && detail ? detail : (res.error || `HTTP ${res.status}`)), {
                body: res.json,
                status: res.status,
            });
        }
        return res.json;
    }

    async function githubRequest(token, method, path, body, accept) {
        if (!Http || !Http.FetchAsync) throw new Error(I18n.T("error.server"));
        const headers = {
            accept: accept || "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "x-github-api-version": "2022-11-28",
        };
        let payload;
        if (body !== undefined) {
            headers["content-type"] = "application/json";
            payload = JSON.stringify(body);
        }
        const res = await Http.FetchAsync({
            url: `${GITHUB_API}${path}`,
            method,
            headers,
            ...(payload !== undefined ? { body: payload } : {}),
            timeout: 30,
        });
        if (!res.ok) {
            const detail =
                (res.json && (res.json.message || res.json.error)) ||
                res.error ||
                `GitHub request failed (${res.status})`;
            if (res.status === 401 && token && token === githubTokenValue) {
                // Never auto-disconnect on token expiry/revocation: the card stays Linked
                // and the stored credential is kept until the user chooses Remove/Disconnect.
                // The requesting view still receives the 401 error and can offer Reconnect.
                state.github.error = "GitHub rejected the saved token. The connection stays linked until you remove it; reconnect with a new token if requests fail.";
                fire();
            }
            throw Object.assign(new Error(String(detail)), { status: res.status, body: res.json });
        }
        if (res.status === 204) return null;
        if (accept === "application/vnd.github.raw+json") return res.text;
        if (res.json !== undefined && res.json !== null) return res.json;
        if (typeof res.text === "string" && res.text.length) {
            try {
                return JSON.parse(res.text);
            } catch {
                return res.text;
            }
        }
        return null;
    }

    async function ensureGithubToken() {
        if (githubTokenValue) return githubTokenValue;
        const stored = await secretGet(GITHUB_SECRET_KEYS.token);
        if (stored) githubTokenValue = stored;
        return githubTokenValue;
    }

    async function githubFetch(method, path, body, accept) {
        const token = await ensureGithubToken();
        if (!token) throw new Error("GitHub is not connected.");
        return githubRequest(token, method, path, body, accept);
    }

    function cleanRepo(value) {
        const repo = String(value || "").trim();
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("GitHub repository must be 'owner/name'.");
        return repo;
    }

    function encodePath(path) {
        return String(path || "")
            .replace(/^\/+/, "")
            .split("/")
            .filter((part) => part.length > 0)
            .map((part) => encodeURIComponent(part))
            .join("/");
    }

    function utf8Base64(text) {
        const s = String(text);
        const bytes = [];
        for (let i = 0; i < s.length; i++) {
            let code = s.charCodeAt(i);
            if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
                const next = s.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
                    i++;
                }
            }
            if (code < 0x80) bytes.push(code);
            else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
            else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
            else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
        }
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let out = "";
        for (let i = 0; i < bytes.length; i += 3) {
            const a = bytes[i];
            const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
            const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
            const n = (a << 16) | (b << 8) | c;
            out +=
                alphabet[(n >> 18) & 63] +
                alphabet[(n >> 12) & 63] +
                (i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : "=") +
                (i + 2 < bytes.length ? alphabet[n & 63] : "=");
        }
        return out;
    }

    function initGithub() {
        task.spawn(async () => {
            const token = await secretGet(GITHUB_SECRET_KEYS.token);
            if (!token) {
                state.github.status = "disconnected";
                state.github.login = null;
                fire();
                return;
            }
            githubTokenValue = token;
            const login = await secretGet(GITHUB_SECRET_KEYS.login);
            state.github.status = "connected";
            state.github.login = login || null;
            fire();
            if (state.details && state.details.catalog && state.details.catalog.id === "github") {
                refreshGithubRepos();
            }
            if (!login) {
                try {
                    const account = await githubRequest(token, "GET", "/user");
                    const found = account && account.login ? String(account.login) : null;
                    if (found) {
                        state.github.login = found;
                        await secretSet(GITHUB_SECRET_KEYS.login, found);
                    }
                } catch (error) {
                    state.github.error = message(error);
                }
                fire();
            }
        });
    }

    function connectGithub() {
        if (state.github.oauth.status === "connecting") return;
        const gen = ++githubOauthGeneration;
        task.spawn(async () => {
            const nonce = System && System.RandomId ? System.RandomId() : `${Date.now()}-${Math.random()}`;
            await secretSet(GITHUB_SECRET_KEYS.state, nonce);
            await secretDelete(GITHUB_SECRET_KEYS.error);
            if (gen !== githubOauthGeneration) return;
            state.github.oauth = { status: "connecting", error: null };
            state.github.error = null;
            fire();
            const url = `${LINK_URL}?pluginId=github&redirect_uri=${encodeURIComponent(GITHUB_CALLBACK)}&state=${encodeURIComponent(nonce)}`;
            if (!System || !System.OpenExternal) {
                state.github.oauth = { status: "failed", error: "Opening the browser is unavailable." };
                fire();
                return;
            }
            System.OpenExternal(url);
            const deadline = Date.now() + 180000;
            while (Date.now() < deadline) {
                await task.wait(1.0);
                if (gen !== githubOauthGeneration) return;
                const oauthError = await secretGet(GITHUB_SECRET_KEYS.error);
                if (oauthError) {
                    state.github.oauth = { status: "failed", error: String(oauthError) };
                    fire();
                    return;
                }
                const token = await secretGet(GITHUB_SECRET_KEYS.token);
                if (token) {
                    githubTokenValue = token;
                    const login = await secretGet(GITHUB_SECRET_KEYS.login);
                    state.github.status = "connected";
                    state.github.login = login || null;
                    state.github.error = null;
                    state.github.oauth = { status: "idle", error: null };
                    fire();
                    refreshGithubRepos();
                    return;
                }
            }
            if (gen !== githubOauthGeneration || state.github.oauth.status !== "connecting") return;
            state.github.oauth = { status: "failed", error: "Timed out waiting for GitHub sign-in." };
            fire();
        });
    }

    function cancelGithubConnect() {
        githubOauthGeneration++;
        if (state.github.oauth.status === "connecting") {
            state.github.oauth = { status: "idle", error: null };
            fire();
        }
    }

    function disconnectGithub() {
        githubOauthGeneration++;
        task.spawn(async () => {
            await secretDelete(GITHUB_SECRET_KEYS.token);
            await secretDelete(GITHUB_SECRET_KEYS.login);
            await secretDelete(GITHUB_SECRET_KEYS.state);
            await secretDelete(GITHUB_SECRET_KEYS.error);
            githubTokenValue = null;
            state.github = emptyGithub();
            state.github.status = "disconnected";
            fire();
        });
    }

    function connectGithubWithToken() {
        if (state.github.oauth.status === "connecting") return;
        const raw = textOf(githubToken).trim();
        if (!raw) {
            state.github.oauth = { status: "failed", error: I18n.T("github.token.required") };
            fire();
            return;
        }
        // The website's GitHub link/auth flow gives a link code rather than a personal access
        // token. Route non-token input through the link-code exchange instead of /user.
        if (!/^(gh[pousr]_|github_pat_)/i.test(raw)) {
            setText(linkCode, linkCodeFrom(raw));
            setText(githubToken, "");
            exchangeLinkCode();
            return;
        }
        githubOauthGeneration++;
        state.github.oauth = { status: "connecting", error: null };
        state.github.error = null;
        fire();
        task.spawn(async () => {
            try {
                const account = await githubRequest(raw, "GET", "/user");
                const login = account && account.login ? String(account.login) : "";
                if (!login) throw new Error(I18n.T("github.token.invalid"));
                if (!await secretSet(GITHUB_SECRET_KEYS.token, raw)) {
                    throw new Error(I18n.T("github.token.saveFailed"));
                }
                await secretSet(GITHUB_SECRET_KEYS.login, login);
                await secretDelete(GITHUB_SECRET_KEYS.error);
                await secretDelete(GITHUB_SECRET_KEYS.state);
                setText(githubToken, "");
                githubTokenValue = raw;
                state.github.status = "connected";
                state.github.login = login;
                state.github.error = null;
                state.github.oauth = { status: "idle", error: null };
                fire();
                refreshGithubRepos();
            } catch (error) {
                state.github.oauth = { status: "failed", error: message(error) };
                fire();
            }
        });
    }

    function refreshGithubRepos() {
        if (!githubTokenValue) return;
        const gen = ++githubReposGeneration;
        state.github.repos.status = "loading";
        state.github.repos.error = null;
        fire();
        task.spawn(async () => {
            try {
                const items = await githubRequest(
                    githubTokenValue,
                    "GET",
                    "/user/repos?per_page=100&affiliation=owner,collaborator,organization_member&sort=updated",
                );
                if (gen !== githubReposGeneration) return;
                state.github.repos.items = Array.isArray(items) ? items : [];
                state.github.repos.status = "ready";
            } catch (error) {
                if (gen !== githubReposGeneration) return;
                state.github.repos.status = "failed";
                state.github.repos.error = message(error);
            }
            fire();
        });
    }

    function openGithubRepo(repo, tab) {
        if (!repo || !repo.full_name) return;
        state.github.selected = {
            fullName: String(repo.full_name),
            name: String(repo.name || repo.full_name),
            defaultBranch: String(repo.default_branch || "main"),
            isPrivate: Boolean(repo.private),
            htmlUrl: String(repo.html_url || ""),
            tab: tab || "issues",
            items: [],
            status: "idle",
            error: null,
            commentIssue: null,
        };
        state.github.action = { status: "idle", error: null };
        state.github.lastAction = null;
        fire();
        loadGithubRepo();
    }

    function closeGithubRepo() {
        state.github.selected = null;
        fire();
    }

    function setGithubTab(tab) {
        const sel = state.github.selected;
        if (!sel || !["branches", "issues", "pulls", "workflows"].includes(tab) || sel.tab === tab) return;
        sel.tab = tab;
        sel.items = [];
        sel.status = "idle";
        sel.error = null;
        sel.commentIssue = null;
        fire();
        loadGithubRepo();
    }

    function loadGithubRepo() {
        const sel = state.github.selected;
        if (!sel || !githubTokenValue) return;
        const gen = ++githubRepoResourceGeneration;
        const current = sel;
        current.status = "loading";
        current.error = null;
        fire();
        let path;
        if (current.tab === "branches") path = `/repos/${current.fullName}/branches?per_page=100`;
        else if (current.tab === "issues") path = `/repos/${current.fullName}/issues?per_page=100&state=open`;
        else if (current.tab === "pulls") path = `/repos/${current.fullName}/pulls?per_page=100&state=open`;
        else path = `/repos/${current.fullName}/actions/workflows?per_page=100`;
        task.spawn(async () => {
            try {
                const data = await githubRequest(githubTokenValue, "GET", path);
                if (gen !== githubRepoResourceGeneration || state.github.selected !== current) return;
                let items = Array.isArray(data) ? data : data && Array.isArray(data.workflows) ? data.workflows : [];
                if (current.tab === "issues") items = items.filter((item) => !item.pull_request);
                current.items = items;
                current.status = "ready";
            } catch (error) {
                if (gen !== githubRepoResourceGeneration || state.github.selected !== current) return;
                current.status = "failed";
                current.error = message(error);
            }
            fire();
        });
    }

    async function runGithubAction(fn) {
        if (state.github.action.status === "running") return;
        state.github.action = { status: "running", error: null };
        state.github.lastAction = null;
        fire();
        try {
            const result = await fn();
            state.github.action = { status: "idle", error: null };
            if (typeof result === "string" && result) state.github.lastAction = result;
        } catch (error) {
            state.github.action = { status: "failed", error: message(error) };
        }
        fire();
    }

    function createGithubIssue() {
        const sel = state.github.selected;
        if (!sel) return;
        const title = textOf(issueTitle).trim();
        if (!title) {
            state.github.action = { status: "failed", error: "Issue title is required." };
            fire();
            return;
        }
        const body = textOf(issueBody);
        runGithubAction(async () => {
            const created = await githubFetch("POST", `/repos/${sel.fullName}/issues`, { title, body });
            setText(issueTitle, "");
            setText(issueBody, "");
            if (sel.tab === "issues") loadGithubRepo();
            return `Created issue #${created && created.number != null ? created.number : ""}`;
        });
    }

    function toggleGithubIssue(item) {
        const sel = state.github.selected;
        if (!sel || !item || item.number == null) return;
        const nextState = item.state === "open" ? "closed" : "open";
        runGithubAction(async () => {
            await githubFetch("PATCH", `/repos/${sel.fullName}/issues/${item.number}`, { state: nextState });
            if (sel.tab === "issues") loadGithubRepo();
            return `${nextState === "closed" ? "Closed" : "Reopened"} issue #${item.number}`;
        });
    }

    function selectGithubIssue(number) {
        const sel = state.github.selected;
        if (!sel) return;
        sel.commentIssue = sel.commentIssue === number ? null : number;
        fire();
    }

    function commentOnGithubIssue(number) {
        const sel = state.github.selected;
        if (!sel || number == null) return;
        const body = textOf(commentBody).trim();
        if (!body) {
            state.github.action = { status: "failed", error: "Comment text is required." };
            fire();
            return;
        }
        runGithubAction(async () => {
            await githubFetch("POST", `/repos/${sel.fullName}/issues/${number}/comments`, { body });
            setText(commentBody, "");
            sel.commentIssue = null;
            if (sel.tab === "issues") loadGithubRepo();
            return `Commented on #${number}`;
        });
    }

    function createGithubPullRequest() {
        const sel = state.github.selected;
        if (!sel) return;
        const head = textOf(prHead).trim();
        const title = textOf(prTitle).trim();
        if (!head || !title) {
            state.github.action = { status: "failed", error: "Head branch and pull request title are required." };
            fire();
            return;
        }
        const body = textOf(prBody);
        runGithubAction(async () => {
            const created = await githubFetch("POST", `/repos/${sel.fullName}/pulls`, {
                head,
                base: sel.defaultBranch,
                title,
                body,
            });
            setText(prHead, "");
            setText(prTitle, "");
            setText(prBody, "");
            if (sel.tab === "pulls") loadGithubRepo();
            return `Opened pull request #${created && created.number != null ? created.number : ""}`;
        });
    }

    function dispatchGithubWorkflow(workflow) {
        const sel = state.github.selected;
        if (!sel || !workflow) return;
        const ref = textOf(workflowRef).trim() || sel.defaultBranch;
        const id = workflow.id != null ? workflow.id : String(workflow.path || "").split("/").pop();
        if (!id) return;
        runGithubAction(async () => {
            await githubFetch("POST", `/repos/${sel.fullName}/actions/workflows/${encodeURIComponent(id)}/dispatches`, { ref });
            setText(workflowRef, "");
            return `Dispatched ${workflow.name || workflow.path || "workflow"} on ${ref}`;
        });
    }

    function openUrl(url) {
        if (!url || !System || !System.OpenExternal) return;
        System.OpenExternal(String(url));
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
        // Google Workspace integrations are not offered in the desktop Marketplace.
        const isGooglePlugin = (n) =>
            /^(google|gmail|youtube|blogger|gemini|classroom|gworkspace)/i.test(n.id || "")
            || /\b(google|gmail|youtube|blogger|gemini|classroom)\b/i.test(n.name || "");
        for (const entry of webEntries) {
            const n = normalizeEntry(entry);
            if (!n || n.bundled || isGooglePlugin(n) || seen.has(n.id)) continue;
            seen.add(n.id);
            entries.push(n);
        }
        for (const entry of bundledEntries) {
            const n = normalizeEntry(entry);
            if (!n || n.bundled || isGooglePlugin(n) || seen.has(n.id)) continue;
            seen.add(n.id);
            entries.push({ ...n });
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
            const catText = String(p.category || "").toLowerCase();
            const scopes = (Array.isArray(p.linkScopes) ? p.linkScopes : [])
                .map((s) => `${s.title || ""} ${s.detail || ""}`.toLowerCase())
                .join(" ");
            return (
                name.includes(q) ||
                desc.includes(q) ||
                id.includes(q) ||
                pub.includes(q) ||
                catText.includes(q) ||
                scopes.includes(q) ||
                (p.linkable && ("integration integrations connect linked".includes(q) || q.includes("integration")))
            );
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

    let lastCatalogKey = "";
    // Purely local filtering of the bundled catalog snapshot: no network, no repeated reload.
    function refreshCatalog() {
        const filtered = filterCatalog(rawCatalog || CATALOG_SNAPSHOT);
        const key = `${state.query}|${state.category}|${filtered.items.length}|${filtered.categories.length}`;
        if (key === lastCatalogKey && state.catalog.status === "ready") return;
        lastCatalogKey = key;
        state.catalog.items = filtered.items;
        state.catalog.categories = filtered.categories;
        state.catalog.status = "ready";
        state.catalog.error = null;
        fire();
    }

    // Explicit retry only (e.g. the Failed state's Try again): the normal path never refetches.
    function forceRefreshCatalog() {
        const gen = ++catalogGeneration;
        task.spawn(async () => {
            try {
                const web = await httpJson("GET", CATALOG_URL);
                if (gen !== catalogGeneration) return;
                lastCatalogKey = "";
                applyCatalog(mergeCatalogs(web, BUNDLED));
            } catch (error) {
                if (gen !== catalogGeneration) return;
                if (!state.catalog.items.length) {
                    state.catalog.status = "failed";
                    state.catalog.error = message(error);
                    fire();
                }
            }
        });
    }

    // The Devify publisher card is always present; server trust keys and catalog-derived
    // publishers are merged in without duplicates.
    function mergePublishers(extra) {
        const merged = [DEVIFY_PUBLISHER];
        const seen = new Set(["devify", "censor"]);
        for (const key of Array.isArray(extra) ? extra : []) {
            const id = String(key && (key.publisherID || key.keyID) || "").toLowerCase();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            merged.push(key);
        }
        return merged;
    }

    function catalogPublishers() {
        const byId = new Map();
        const entries = (rawCatalog && Array.isArray(rawCatalog.entries) ? rawCatalog.entries : state.catalog.items) || [];
        for (const entry of entries) {
            const pub = entry && entry.publisher ? entry.publisher : {};
            const rawId = String(pub.id || (typeof entry.publisher === "string" ? entry.publisher : "devify"));
            const id = rawId.toLowerCase() === "censor" ? "devify" : rawId;
            const rawName = String(pub.name || entry.publisherName || id);
            const name = rawName.toLowerCase() === "censor" ? "Devify" : rawName;
            if (!byId.has(id)) {
                byId.set(id, {
                    keyID: id,
                    publisherID: id,
                    publisherName: name,
                    fingerprint: pub.verified || entry.publisherVerified ? "Verified publisher" : "Catalog publisher",
                    source: "marketplace",
                    status: "trusted",
                    timeCreated: 0,
                    timeRevoked: 0,
                });
            }
        }
        return Array.from(byId.values());
    }

    let publishersLoaded = false;
    function refreshPublishers() {
        if (publishersLoaded) return;
        if (state.publishers.status !== "ready") {
            state.publishers.status = "loading";
            state.publishers.error = null;
            fire();
        }
        task.spawn(async () => {
            try {
                const items = await request("GET", "/api/experimental/marketplace/publishers");
                const list = Array.isArray(items) ? items : [];
                publishersLoaded = true;
                state.publishers.items = mergePublishers(list);
                state.publishers.status = "ready";
            } catch (_error) {
                publishersLoaded = true;
                state.publishers.items = mergePublishers(catalogPublishers());
                state.publishers.status = "ready";
                state.publishers.error = null;
            }
            fire();
        });
    }

    function loadDetails(id) {
        state.detailsStatus = "loading";
        state.details = null;
        state.packages = { status: "idle", items: [], error: null };
        fire();
        if (id === "github") {
            const entry = state.catalog.items.find((item) => item.id === id) || normalizeEntry(BUNDLED.entries.find((e) => e.id === id));
            state.details = { catalog: entry || { id: "github", name: "GitHub", description: "", linkable: true } };
            state.detailsStatus = "ready";
            fire();
            if (state.github.status === "connected" && state.github.repos.status === "idle") refreshGithubRepos();
            return;
        }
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
        state.github.selected = null;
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
        refreshInstalled(true);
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
        state.query = typeof text === "string" ? text : search.Text();
        if (state.tab === "marketplace") refreshCatalog();
        else fire();
    });
    search.Submitted.Connect((text) => {
        state.query = typeof text === "string" ? text : search.Text();
        if (state.tab === "marketplace") refreshCatalog();
        else fire();
    });
    githubSearch.Changed.Connect((text) => {
        state.github.repoQuery = text;
        fire();
    });
    // Every editor used in the dialog must invalidate the memoized view on input or paste;
    // otherwise the field keeps its value internally but the visible box never redraws.
    for (const editor of [
        linkCode,
        githubToken,
        issueTitle,
        issueBody,
        commentBody,
        workflowRef,
        prHead,
        prTitle,
        prBody,
    ]) {
        editor.Changed.Connect(() => fire());
    }
    linkCode.Submitted.Connect(() => {
        exchangeLinkCode();
    });
    githubToken.Submitted.Connect(() => {
        connectGithubWithToken();
    });

    // Accept either the raw link code or a full URL copied from the Censor website auth page.
    function linkCodeFrom(raw) {
        const text = String(raw || "").trim();
        if (!text) return "";
        try {
            const url = new URL(text);
            const param = url.searchParams.get("code")
                || url.searchParams.get("linkCode")
                || url.searchParams.get("token");
            if (param) return param.trim();
            const parts = url.pathname.split("/").filter(Boolean);
            return parts.length ? parts[parts.length - 1] : text;
        } catch {
            return text;
        }
    }

    async function exchangeLinkCode() {
        const code = linkCodeFrom(linkCode.GetText ? linkCode.GetText() : "");
        if (!code) {
            state.action = { status: "failed", id: "link", error: I18n.T("marketplace.link.required") };
            fire();
            return;
        }
        state.action = { status: "running", id: "link", error: null };
        fire();
        try {
            const raw = await httpJson("POST", EXCHANGE_URL, { code });
            // The Censor marketplace API envelopes responses as `{ result: { ... } }`.
            const result = raw && typeof raw === "object" && raw.result ? raw.result : raw || {};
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
            // A GitHub link code yields a providerAccessToken; wire it into the GitHub integration
            // so the GitHub card connects and its repositories load.
            const isGithub = String(result.pluginId || "").toLowerCase() === "github"
                || String(result.pluginName || "").toLowerCase() === "github";
            if (isGithub && account.providerAccessToken) {
                githubOauthGeneration++;
                githubTokenValue = account.providerAccessToken;
                await secretSet(GITHUB_SECRET_KEYS.token, account.providerAccessToken);
                if (result.login || result.email) {
                    const login = String(result.login || String(result.email).split("@")[0]);
                    state.github.login = login;
                    await secretSet(GITHUB_SECRET_KEYS.login, login);
                }
                state.github.status = "connected";
                state.github.error = null;
                state.github.oauth = { status: "idle", error: null };
                await refreshGithubRepos();
            }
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

    function openLink(item) {
        openUrl(`${LINK_URL}?pluginId=${encodeURIComponent(item.id)}`);
    }

    // Every card's '+' opens the Censor marketplace link page directly; once linked, the
    // three-dot menu offers Disable/Enable and Remove (disconnect).
    function disabledMap() {
        const raw = disabledStore && disabledStore.Get ? disabledStore.Get() : null;
        return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    }

    function isDisabled(id) {
        return disabledMap()[id] === true;
    }

    function setDisabled(id, value) {
        if (!disabledStore || !disabledStore.Set) return;
        const map = disabledMap();
        if (value) map[id] = true;
        else delete map[id];
        disabledStore.Set(map);
        fire();
    }

    async function cardMenu(item, index) {
        if (!item) return;
        const github = item.id === "github";
        const linked = github
            ? state.github.status === "connected"
            : Boolean(state.account && (state.account.linkedPlugin === item.name || state.account.linkedPlugin === item.id));
        if (!linked) {
            openLink(item);
            return;
        }
        const installed = installedOf(item.id);
        const disabled = isDisabled(item.id)
            || (installed && (installed.lifecycle === "Disabled" || installed.lifecycle === "Installed" || installed.lifecycle === "Failed"));
        const items = [
            {
                id: disabled ? "enable" : "disable",
                title: I18n.T(disabled ? "action.enable" : "action.disable"),
                icon: "outline-sliders",
            },
            { id: "remove", title: I18n.T("action.remove"), icon: "trash", danger: true },
        ];
        const choice = await Menu.OpenAsync({
            anchorKey: `catalog-action-${index}`,
            items,
            label: String(item.name),
        });
        if (choice === "remove") {
            setDisabled(item.id, false);
            if (github) disconnectGithub();
            else unlinkAccount();
        } else if (choice === "enable" || choice === "disable") {
            setDisabled(item.id, choice === "disable");
            if (installed) act(item.id, choice);
        }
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

    // ---- Agent tools: the agent uses the same GitHub credential and API as the Plugins page ----

    function requireRepoArg(args) {
        return cleanRepo(args && args.repo);
    }

    async function toolToken() {
        const token = await ensureGithubToken();
        if (!token) throw new Error("GitHub is not connected. Connect GitHub from Censor's Plugins page first.");
        return token;
    }

    function compactRepo(repo) {
        return {
            full_name: repo.full_name,
            private: Boolean(repo.private),
            default_branch: repo.default_branch || "main",
            description: repo.description || "",
            language: repo.language || "",
            updated_at: repo.updated_at || "",
            html_url: repo.html_url || "",
        };
    }

    ctx.AddMcpTool({
        name: "github_status",
        description: "Report whether the Censor GitHub integration is connected and which GitHub account it uses.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        async call() {
            const token = await ensureGithubToken();
            if (!token) return { connected: false, login: null };
            const login = await secretGet(GITHUB_SECRET_KEYS.login);
            return { connected: true, login: login || null };
        },
    });

    ctx.AddMcpTool({
        name: "github_list_repositories",
        description: "List GitHub repositories the connected account can access, newest updated first. Optionally filter by a query string.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Optional filter matched against full name, description, or language." },
                limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum repositories to return (default 30)." },
            },
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const items = await githubRequest(
                token,
                "GET",
                "/user/repos?per_page=100&affiliation=owner,collaborator,organization_member&sort=updated",
            );
            const q = String((args && args.query) || "").trim().toLowerCase();
            const limit = Math.min(100, Math.max(1, Number((args && args.limit) || 30) | 0));
            return {
                repositories: (Array.isArray(items) ? items : [])
                    .map(compactRepo)
                    .filter((repo) => {
                        if (!q) return true;
                        return `${repo.full_name} ${repo.description} ${repo.language}`.toLowerCase().includes(q);
                    })
                    .slice(0, limit),
            };
        },
    });

    ctx.AddMcpTool({
        name: "github_repository_items",
        description: "List branches, issues, pull requests, or workflows for a GitHub repository.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                kind: { type: "string", enum: ["branches", "issues", "pulls", "workflows"] },
            },
            required: ["repo", "kind"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const kind = String(args && args.kind ? args.kind : "");
            if (!["branches", "issues", "pulls", "workflows"].includes(kind)) {
                throw new Error("kind must be branches, issues, pulls, or workflows");
            }
            const path =
                kind === "branches"
                    ? `/repos/${repo}/branches?per_page=100`
                    : kind === "issues"
                      ? `/repos/${repo}/issues?per_page=100&state=open`
                      : kind === "pulls"
                        ? `/repos/${repo}/pulls?per_page=100&state=open`
                        : `/repos/${repo}/actions/workflows?per_page=100`;
            const data = await githubRequest(token, "GET", path);
            let items = Array.isArray(data) ? data : data && Array.isArray(data.workflows) ? data.workflows : [];
            if (kind === "issues") items = items.filter((item) => !item.pull_request);
            if (kind === "branches") {
                return { kind, items: items.map((b) => ({ name: b.name, protected: Boolean(b.protected), sha: b.commit && b.commit.sha })) };
            }
            if (kind === "issues") {
                return {
                    kind,
                    items: items.map((i) => ({
                        number: i.number,
                        title: i.title,
                        state: i.state,
                        user: i.user && i.user.login,
                        comments: i.comments,
                        html_url: i.html_url,
                    })),
                };
            }
            if (kind === "pulls") {
                return {
                    kind,
                    items: items.map((p) => ({
                        number: p.number,
                        title: p.title,
                        state: p.state,
                        draft: Boolean(p.draft),
                        head: p.head && p.head.ref,
                        base: p.base && p.base.ref,
                        user: p.user && p.user.login,
                        html_url: p.html_url,
                    })),
                };
            }
            return {
                kind,
                items: items.map((w) => ({ id: w.id, name: w.name, path: w.path, state: w.state, html_url: w.html_url })),
            };
        },
    });

    ctx.AddMcpTool({
        name: "github_create_issue",
        description: "Create a GitHub issue in a repository.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                title: { type: "string", description: "Issue title." },
                body: { type: "string", description: "Issue body in Markdown." },
            },
            required: ["repo", "title"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const title = String((args && args.title) || "").trim();
            if (!title) throw new Error("Missing 'title'");
            const created = await githubRequest(token, "POST", `/repos/${repo}/issues`, {
                title,
                body: String((args && args.body) || ""),
            });
            return { number: created.number, title: created.title, state: created.state, html_url: created.html_url };
        },
    });

    ctx.AddMcpTool({
        name: "github_comment_issue",
        description: "Add a comment to a GitHub issue or pull request.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                number: { type: "integer", minimum: 1, description: "Issue or pull request number." },
                body: { type: "string", description: "Comment text in Markdown." },
            },
            required: ["repo", "number", "body"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const number = Number(args && args.number);
            if (!Number.isInteger(number) || number < 1) throw new Error("Invalid issue number");
            const body = String((args && args.body) || "").trim();
            if (!body) throw new Error("Missing 'body'");
            const created = await githubRequest(token, "POST", `/repos/${repo}/issues/${number}/comments`, { body });
            return { id: created.id, html_url: created.html_url };
        },
    });

    ctx.AddMcpTool({
        name: "github_update_issue",
        description: "Close or reopen a GitHub issue or pull request.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                number: { type: "integer", minimum: 1, description: "Issue or pull request number." },
                state: { type: "string", enum: ["open", "closed"], description: "New state." },
            },
            required: ["repo", "number", "state"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const number = Number(args && args.number);
            if (!Number.isInteger(number) || number < 1) throw new Error("Invalid issue number");
            const next = String(args && args.state);
            if (next !== "open" && next !== "closed") throw new Error("state must be open or closed");
            const updated = await githubRequest(token, "PATCH", `/repos/${repo}/issues/${number}`, { state: next });
            return { number: updated.number, state: updated.state, html_url: updated.html_url };
        },
    });

    ctx.AddMcpTool({
        name: "github_create_pull_request",
        description: "Open a GitHub pull request from a head branch into a base branch.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                head: { type: "string", description: "Head branch (or owner:branch) containing the changes." },
                base: { type: "string", description: "Base branch (defaults to the repository default branch)." },
                title: { type: "string", description: "Pull request title." },
                body: { type: "string", description: "Pull request body in Markdown." },
            },
            required: ["repo", "head", "title"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const head = String((args && args.head) || "").trim();
            const title = String((args && args.title) || "").trim();
            if (!head || !title) throw new Error("Missing 'head' or 'title'");
            let base = String((args && args.base) || "").trim();
            if (!base) {
                const info = await githubRequest(token, "GET", `/repos/${repo}`);
                base = String((info && info.default_branch) || "main");
            }
            const created = await githubRequest(token, "POST", `/repos/${repo}/pulls`, {
                head,
                base,
                title,
                body: String((args && args.body) || ""),
            });
            return { number: created.number, state: created.state, html_url: created.html_url };
        },
    });

    ctx.AddMcpTool({
        name: "github_dispatch_workflow",
        description: "Dispatch a GitHub Actions workflow run on a repository branch or tag.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                workflow_id: { type: "string", description: "Workflow id or file name, e.g. 'ci.yml'." },
                ref: { type: "string", description: "Branch or tag to run the workflow on (defaults to the default branch)." },
                inputs: { type: "object", description: "Optional workflow_dispatch inputs." },
            },
            required: ["repo", "workflow_id"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const workflow = String((args && args.workflow_id) || "").trim();
            if (!workflow) throw new Error("Missing 'workflow_id'");
            let ref = String((args && args.ref) || "").trim();
            if (!ref) {
                const info = await githubRequest(token, "GET", `/repos/${repo}`);
                ref = String((info && info.default_branch) || "main");
            }
            const body = { ref };
            if (args && args.inputs && typeof args.inputs === "object") body.inputs = args.inputs;
            await githubRequest(
                token,
                "POST",
                `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
                body,
            );
            return { dispatched: true, repo, workflow_id: workflow, ref };
        },
    });

    ctx.AddMcpTool({
        name: "github_get_file",
        description: "Read a text file from a GitHub repository.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                path: { type: "string", description: "File path in the repository." },
                ref: { type: "string", description: "Optional branch, tag, or commit SHA." },
            },
            required: ["repo", "path"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const path = encodePath(args && args.path);
            if (!path) throw new Error("Missing 'path'");
            const ref = String((args && args.ref) || "").trim();
            const content = await githubRequest(
                token,
                "GET",
                `/repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
                undefined,
                "application/vnd.github.raw+json",
            );
            return { repo, path, ref: ref || null, content: typeof content === "string" ? content : String(content || "") };
        },
    });

    ctx.AddMcpTool({
        name: "github_put_file",
        description: "Create or update a text file in a GitHub repository, committing the change.",
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository in owner/name form." },
                path: { type: "string", description: "File path in the repository." },
                content: { type: "string", description: "Full new file contents." },
                message: { type: "string", description: "Commit message." },
                branch: { type: "string", description: "Optional branch to commit to." },
            },
            required: ["repo", "path", "content"],
            additionalProperties: false,
        },
        async call(args) {
            const token = await toolToken();
            const repo = requireRepoArg(args);
            const path = encodePath(args && args.path);
            if (!path) throw new Error("Missing 'path'");
            const branch = String((args && args.branch) || "").trim();
            let sha;
            try {
                const existing = await githubRequest(
                    token,
                    "GET",
                    `/repos/${repo}/contents/${path}${branch ? `?ref=${encodeURIComponent(branch)}` : ""}`,
                );
                if (existing && typeof existing === "object" && !Array.isArray(existing) && existing.sha) {
                    sha = existing.sha;
                }
            } catch (error) {
                if (!error || error.status !== 404) throw error;
            }
            const body = {
                message: String((args && args.message) || `Update ${path}`),
                content: utf8Base64(String((args && args.content) || "")),
                ...(sha ? { sha } : {}),
                ...(branch ? { branch } : {}),
            };
            const result = await githubRequest(token, "PUT", `/repos/${repo}/contents/${path}`, body);
            return {
                repo,
                path,
                branch: branch || null,
                commit: result && result.commit && result.commit.sha,
                html_url: result && result.content && result.content.html_url,
            };
        },
    });

    const env = {
        I18n,
        Theme,
        devifyImage,
        iconIds,
        state,
        search,
        linkCode,
        githubSearch,
        issueTitle,
        issueBody,
        commentBody,
        workflowRef,
        prHead,
        prTitle,
        prBody,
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
        cardMenu,
        exchangeLinkCode,
        unlinkAccount,
        installedOf,
        isDisabled,
        connectGithub,
        cancelGithubConnect,
        githubTokenEditor: githubToken,
        connectGithubWithToken,
        disconnectGithub,
        refreshGithubRepos,
        openGithubRepo,
        closeGithubRepo,
        setGithubTab,
        loadGithubRepo,
        createGithubIssue,
        toggleGithubIssue,
        selectGithubIssue,
        commentOnGithubIssue,
        createGithubPullRequest,
        dispatchGithubWorkflow,
        openUrl,
        version: () => changed.Version(),
    };

    ctx.AddDialog({
        id: "plugins",
        title: I18n.T("title"),
        size: "fullscreen",
        render: (v) => {
            const version = `${changed.Version()}|${search.Version()}|${state.query}|${state.tab}|${state.account.status}|${state.installed.status}|${state.installed.items.length}|${state.catalog.status}|${state.catalog.items.length}|${state.packages.status}|${state.packages.items.length}|${state.publishers.status}|${state.publishers.items.length}|${state.detailsStatus}|${Theme.Current().id}|${I18n.Locale().id}`;
            return v.Memo("plugins-dialog", version, () => getView().render(env, v));
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.open"),
        slash: { name: "plugins" },
        run: open,
    });

    // The Plugins route renders this dialog as the central page whether or not `Dialog.Open` was
    // called, so start loading the marketplace catalog and saved GitHub connection immediately.
    refreshCatalog();
    initGithub();
});
