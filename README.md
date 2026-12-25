# Censor

<p align="center">Agentic AI coding workspace — terminal, desktop, and plugins in one place.</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-2.6.5-161616?style=flat-square" />
  <img alt="Runtime" src="https://img.shields.io/badge/runtime-Bun%201.4.4-161616?style=flat-square" />
  <img alt="Desktop" src="https://img.shields.io/badge/desktop-Rust%20%2F%20Rune-161616?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-161616?style=flat-square" />
</p>

Censor is an AI-powered development tool with a fast terminal interface, a native Rust desktop app, and an extensible plugin marketplace. It works across model providers and gives agents the tools to explore, edit, run, and review code.

## Screenshots

### Desktop

<p align="center">
  <img src="assets/desktop-home.png" alt="Censor desktop home screen" width="49%" />
  <img src="assets/desktop-session.png" alt="Censor desktop active session with shell output" width="49%" />
</p>

### Mobile

<p align="center">
  <img src="assets/mobile-previews.jpeg" alt="See screenshots and previews in the chat" width="40%" />
  <img src="assets/mobile-subagents.jpeg" alt="Watch subagents and shells as they run" width="40%" />
</p>

<p align="center">
  <img src="assets/mobile-voice-call.jpeg" alt="Call your agent and talk it through hands-free" width="40%" />
  <img src="assets/mobile-sessions.jpeg" alt="Pick up any session right where you left it" width="40%" />
</p>

## Features

- **Terminal UI** — side tabs, session timeline, built-in terminal pane, split diffs, and configurable themes.
- **Agents** — switch between a full-access `build` agent, a read-only `plan` agent for exploration, and a `general` subagent for multistep tasks.
- **Native desktop app** — Rust/Rune-based UI on Windows, macOS, and Linux, with GPU-rendered views and live-reloading JS plugins.
- **Plugin marketplace** — discover, install, and manage signed plugin packages with lifecycle recovery.
- **Model & provider support** — configurable providers and models through the session and model layer.
- **Developer tooling** — LSP support, formatters, permissions, and local session history.

## Quick start

Requirements: [Bun](https://bun.sh) `1.4.4` (see `packageManager` in `package.json`), and [Rust](https://rustup.rs) for the desktop app.

```bash
bun install
bun dev [directory]
```

Other entry points from the repository root:

```bash
bun dev serve --port 4096        # backend server
bun run dev:desktop              # native desktop app (Cargo)
bun run dev:site                 # site service
bun run check                    # lint + typecheck
```

To work on the native desktop workspace, run Cargo and Rune scripts from `packages/desktop`:

```powershell
cd packages/desktop
pwsh scripts/dev-fast.ps1
pwsh scripts/web.ps1 -NoServe
```

Windows installer builds are produced under `Censor-EXE` (`.exe` installer, `.zip`, and `.tar.zst` packages).

## Repository layout

| Path | Purpose |
| --- | --- |
| `packages/cli` | CLI and terminal UI entry point |
| `packages/core` | Core session, agent, and execution logic |
| `packages/server` | HTTP API and server runtime |
| `packages/desktop` | Rust/Rune native desktop workspace and plugins |
| `packages/plugins` | Bundled plugins |
| `services/site` | Website service |
| `specs` | Architecture and protocol specifications |
| `script` | Build, lint, and maintenance scripts |

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before submitting a pull request.

## License

MIT — see [LICENSE](./LICENSE).
