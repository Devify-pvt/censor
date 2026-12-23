import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Marketplace } from "../src/marketplace.js"

const manifest = {
  manifestVersion: 1,
  id: "devify.google-workspace",
  name: "Google Workspace",
  description: "Work with Gmail, Drive, Docs, Sheets, Slides, Calendar, Chat, Tasks and Contacts.",
  version: "1.0.0",
  author: "Devify",
  publisher: { id: "devify", name: "Devify", verified: true },
  logo: "assets/logo.png",
  category: "productivity",
  tags: ["google", "email"],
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
      { id: "notes", name: "Notes", transport: { type: "stdio", command: ["notes-mcp", "--stdio"] } },
    ],
    skills: [{ id: "compose", name: "Compose", path: "skills/compose" }],
    rules: [{ id: "style", scope: "project", priority: 10, path: "rules/style.md" }],
    hooks: [{ id: "approve-send", event: "before_tool", action: "require_approval", tools: ["gmail_send*"] }],
  },
  authentication: [{ id: "google", type: "oauth", label: "Google account" }],
  permissions: ["mcp.connect", "skills.use", "rules.use", "hooks.use"],
  dependencies: [{ id: "devify.core", version: "1.2.3" }],
  documentation: { homepage: "https://censor.dev" },
  release: { channel: "stable", publishedAt: "2026-12-23T00:00:00Z" },
} as const

describe("Marketplace.Manifest", () => {
  test("decodes a complete manifest", () => {
    const value = Schema.decodeUnknownSync(Marketplace.Manifest)(manifest)
    expect(value.id).toBe("devify.google-workspace" as Marketplace.ID)
    expect(value.capabilities.mcp?.[0]?.transport.type).toBe("http")
    expect(value.capabilities.mcp?.[1]?.transport.type).toBe("stdio")
  })

  test("omits absent optional properties when encoding", () => {
    const value = Schema.decodeUnknownSync(Marketplace.Manifest)({
      manifestVersion: 1,
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      author: manifest.author,
      publisher: manifest.publisher,
      logo: manifest.logo,
      category: manifest.category,
      minCensorVersion: manifest.minCensorVersion,
      platforms: manifest.platforms,
      capabilities: {},
      permissions: [],
    })
    const encoded = Schema.encodeSync(Marketplace.Manifest)(value)
    expect(encoded).not.toHaveProperty("tags")
    expect(encoded).not.toHaveProperty("authentication")
    expect(encoded).not.toHaveProperty("dependencies")
    expect(encoded).not.toHaveProperty("documentation")
    expect(encoded).not.toHaveProperty("release")
  })

  test("rejects an unknown manifest version", () => {
    expect(() => Schema.decodeUnknownSync(Marketplace.Manifest)({ ...manifest, manifestVersion: 2 })).toThrow()
  })

  test("keeps public identifiers stable", () => {
    expect(Schema.resolveAnnotations(Marketplace.Manifest)?.identifier).toBe("Marketplace.Manifest")
    expect(Schema.resolveAnnotations(Marketplace.McpServer)?.identifier).toBe("Marketplace.McpServer")
    expect(Schema.resolveAnnotations(Marketplace.Permission)?.identifier).toBe("Marketplace.Permission")
  })
})
