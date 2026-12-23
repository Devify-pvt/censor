# @opencode/plugin-sdk

Authoring SDK for Censor marketplace plugins. It publishes the `plugin.json` manifest
types, a shape validator, and helpers so a plugin can be written and checked before it is
submitted.

```ts
import { defineManifest, validate } from "@opencode/plugin-sdk"

const manifest = defineManifest({
  manifestVersion: 1,
  id: "devify.google-workspace",
  name: "Google Workspace",
  description: "Work with Gmail, Drive, Docs, Sheets, Slides, Calendar, Chat, Tasks and People.",
  version: "1.0.0",
  author: "Devify",
  publisher: { id: "devify", name: "Devify" },
  logo: "assets/logo.png",
  category: "productivity",
  minCensorVersion: "2.6.5",
  platforms: ["windows", "macos", "linux"],
  capabilities: {
    mcp: [
      {
        id: "gmail",
        name: "Gmail",
        transport: { type: "http", url: "https://gmailmcp.googleapis.com/mcp/v1" },
        auth: "google",
      },
    ],
  },
  authentication: [{ id: "google", type: "oauth", label: "Google account" }],
  permissions: ["mcp.connect"],
})

const result = validate(manifest)
```

`validate` checks the manifest shape. The marketplace repeats that check when a package is
submitted, and Censor applies the policy checks again before installing: safe relative
package paths, https-only remote servers (http is allowed for localhost), unique capability
ids, authentication references that exist, and the permission every capability requires.

## Manifest fields

| Field | Meaning |
| --- | --- |
| `manifestVersion` | Format version. Censor rejects versions it does not understand. |
| `id` | Reverse-DNS plugin id, lowercase, e.g. `devify.google-workspace`. |
| `name`, `description`, `author`, `publisher` | Display and ownership metadata. `publisher.verified` is set by the marketplace, never by the author. |
| `version`, `minCensorVersion` | Semantic versions. |
| `logo`, capability `path`/`instructions`/`payload` | Package-relative paths with `/` separators; no `..`, no absolute paths. |
| `category`, `tags` | Categories are marketplace data served by the catalog, not a closed list. |
| `platforms` | `windows`, `macos`, `linux` or `wasm`. |
| `capabilities` | Declarative contributions: `mcp`, `skills`, `agents`, `rules`, `hooks`. |
| `authentication` | Credential requirements the user is asked for at install time. OAuth scopes for Google are discovered from the server, not declared here. |
| `permissions` | Every capability's permission must be declared: `mcp.connect`, `skills.use`, `agents.use`, `rules.use`, `hooks.use`, `secrets.use`. |
| `dependencies` | Other plugins with a minimum semantic version. |
| `documentation`, `release` | Optional links and release channel metadata. |

## Hooks are declarative

A plugin never runs code inside Censor. A hook names one lifecycle event
(`before_agent`, `after_agent`, `before_tool`, `after_tool`, `before_file_modification`,
`after_file_modification`) and one bounded action: `inject_instructions`, `require_approval`,
`deny` or `emit_audit_event`. The host enforces the action, applies timeouts, and records it
in the audit log.
