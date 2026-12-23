// The Plugins entry in the left sidebar (`sidebar.section`) and the Plugins dialog it opens:
// Marketplace and Installed tabs over the server's plugin inventory (`GET /api/plugin`).
// The marketplace catalog is served by the marketplace service; until it is configured the
// Marketplace tab says so instead of inventing plugins.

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
    // A newer refresh owns the state; an older in-flight answer is dropped.
    let generation = 0;

    const state = {
        tab: "installed", // "marketplace" | "installed"
        status: "idle", // "idle" | "loading" | "ready" | "failed"
        plugins: [],
        error: null,
    };

    function refresh() {
        if (!Server.IsLive()) {
            state.status = "failed";
            state.error = I18n.T("error.server");
            changed.Fire();
            return;
        }
        const gen = ++generation;
        state.status = "loading";
        state.error = null;
        changed.Fire();
        task.spawn(async () => {
            const res = await Server.RequestAsync("GET", "/api/plugin", null, { timeout: 15 });
            if (gen !== generation) {
                return;
            }
            if (!res.ok) {
                state.status = "failed";
                state.error = res.error || `HTTP ${res.status}`;
            } else {
                // `/api/plugin` answers `{ location, data }`; older servers answered the bare list.
                const body = res.json;
                state.plugins = Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : [];
                state.status = "ready";
            }
            changed.Fire();
        });
    }

    function setTab(tab) {
        if ((tab !== "marketplace" && tab !== "installed") || state.tab === tab) {
            return;
        }
        state.tab = tab;
        changed.Fire();
        if (tab === "installed" && state.status !== "loading") {
            refresh();
        }
    }

    function open() {
        Dialog.Open("plugins");
        if (state.status === "idle") {
            refresh();
        }
    }

    const env = {
        I18n,
        Theme,
        state,
        open,
        refresh,
        setTab,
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
            const version = `${changed.Version()}|${state.tab}|${state.status}|${state.plugins.length}|${Theme.Current().id}|${I18n.Locale().id}`;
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
