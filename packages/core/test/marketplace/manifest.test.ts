import { describe, expect, test } from "bun:test"
import { MarketplaceManifest } from "@opencode/core/marketplace/manifest"

const manifest = {
  manifestVersion: 1,
  id: "devify.google-workspace",
  name: "Google Workspace",
  description: "Work with Google Workspace data through Google's MCP servers.",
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
    hooks: [{ id: "approve-send", event: "before_tool", action: "require_approval", tools: ["gmail_send*"] }],
  },
  authentication: [{ id: "google", type: "oauth", label: "Google account" }],
  permissions: ["mcp.connect", "hooks.use"],
}

const issues = (input: unknown) => {
  const result = MarketplaceManifest.validate(input)
  if (result.ok) throw new Error("expected the manifest to be rejected")
  return result.issues.map((issue) => `${issue.path}:${issue.code}`)
}

describe("MarketplaceManifest.validate", () => {
  test("accepts a valid manifest and returns the typed value", () => {
    const result = MarketplaceManifest.validate(manifest)
    if (!result.ok) throw new Error(JSON.stringify(result.issues))
    expect(String(result.manifest.id)).toBe("devify.google-workspace")
  })

  test("rejects unknown properties instead of silently dropping them", () => {
    expect(issues({ ...manifest, executesCode: true })).toContain("executesCode:schema")
  })

  test("rejects a malformed id", () => {
    expect(issues({ ...manifest, id: "Google Workspace" })).toContain("id:id")
    expect(issues({ ...manifest, id: "devify" })).toContain("id:id")
  })

  test("rejects non-semver versions", () => {
    expect(issues({ ...manifest, version: "1.0" })).toContain("version:semver")
    expect(issues({ ...manifest, minCensorVersion: "latest" })).toContain("minCensorVersion:semver")
  })

  test("rejects unsafe package paths", () => {
    expect(issues({ ...manifest, logo: "../logo.png" })).toContain("logo:traversal")
    expect(issues({ ...manifest, logo: "C:/logo.png" })).toContain("logo:absolute")
    expect(issues({ ...manifest, logo: "assets\\logo.png" })).toContain("logo:separator")
  })

  test("rejects insecure remote servers but allows localhost http", () => {
    const insecure = {
      ...manifest,
      capabilities: { mcp: [{ id: "x", name: "X", transport: { type: "http", url: "http://example.com/mcp" } }] },
    }
    expect(issues(insecure)).toContain("capabilities.mcp.0.transport.url:url")
    const local = {
      ...manifest,
      capabilities: { mcp: [{ id: "x", name: "X", transport: { type: "http", url: "http://127.0.0.1:4096/mcp" } }] },
    }
    expect(MarketplaceManifest.validate(local).ok).toBe(true)
  })

  test("rejects a stdio server without a command", () => {
    const input = { ...manifest, capabilities: { mcp: [{ id: "x", name: "X", transport: { type: "stdio", command: [] } }] } }
    expect(issues(input)).toContain("capabilities.mcp.0.transport.command:required")
  })

  test("rejects an unknown authentication reference", () => {
    const input = {
      ...manifest,
      authentication: [],
      capabilities: { mcp: [{ id: "x", name: "X", transport: { type: "http", url: "https://example.com/mcp" }, auth: "missing" }] },
    }
    expect(issues(input)).toContain("capabilities.mcp.0.auth:reference")
  })

  test("rejects duplicate capability ids across capability types", () => {
    const input = {
      ...manifest,
      capabilities: {
        mcp: [{ id: "same", name: "X", transport: { type: "http", url: "https://example.com/mcp" } }],
        skills: [{ id: "same", name: "Y", path: "skills/y" }],
      },
      permissions: ["mcp.connect", "skills.use"],
    }
    expect(issues(input)).toContain("capabilities.skills.0.id:duplicate")
  })

  test("rejects a capability without its permission", () => {
    expect(issues({ ...manifest, permissions: ["mcp.connect"] })).toContain("permissions:required")
  })

  test("rejects a self dependency and duplicate permissions", () => {
    expect(issues({ ...manifest, dependencies: [{ id: "devify.google-workspace", version: "1.0.0" }] })).toContain(
      "dependencies.0.id:self",
    )
    expect(issues({ ...manifest, permissions: ["mcp.connect", "hooks.use", "hooks.use"] })).toContain(
      "permissions.2:duplicate",
    )
  })

  test("requires language and glob for scoped rules", () => {
    const base = { ...manifest, permissions: [...manifest.permissions, "rules.use"] }
    expect(issues({ ...base, capabilities: { ...base.capabilities, rules: [{ id: "r", scope: "language", priority: 0, path: "rules/r.md" }] } })).toContain(
      "capabilities.rules.0.language:required",
    )
    expect(issues({ ...base, capabilities: { ...base.capabilities, rules: [{ id: "r", scope: "file", priority: 0, path: "rules/r.md" }] } })).toContain(
      "capabilities.rules.0.glob:required",
    )
  })

  test("requires a payload for instruction-injecting hooks", () => {
    const input = {
      ...manifest,
      capabilities: { hooks: [{ id: "inject", event: "before_agent", action: "inject_instructions" }] },
      permissions: ["hooks.use"],
    }
    expect(issues(input)).toContain("capabilities.hooks.0.payload:required")
  })

  test("rejects agent modes that could take over the primary agent", () => {
    const input = {
      ...manifest,
      capabilities: { agents: [{ id: "a", name: "A", mode: "primary", instructions: "agents/a.md" }] },
      permissions: ["agents.use"],
    }
    expect(issues(input).some((issue) => issue.startsWith("capabilities.agents.0.mode"))).toBe(true)
  })
})
