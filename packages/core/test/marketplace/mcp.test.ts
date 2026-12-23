import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Mcp } from "@opencode/core/mcp/index"
import { MarketplaceMcp } from "@opencode/core/marketplace/capabilities/mcp"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { Marketplace } from "@opencode/schema/marketplace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Layer } from "effect"
import { testEffect } from "../lib/effect"

// An in-memory MCP registry standing in for the real service at its boundary: the real
// connection, discovery and transport paths are covered by test/mcp. This suite checks what the
// marketplace registers, when it refuses, and that two plugins never share anything.
const registry = () => {
  const servers = new Map<string, { name: string; config: unknown }>()
  const refuse = new Set<string>()
  const layer = Layer.mock(Mcp.Service, {
    servers: () => Effect.succeed([...servers.values()].map((server) => ({ ...server, status: { status: "pending" } })) as never),
    add: (name: string, config: Parameters<Mcp.Interface["add"]>[1]) =>
      refuse.has(String(name))
        ? Effect.die(new Error(`refused ${name}`))
        : Effect.sync(() => {
            servers.set(String(name), { name: String(name), config })
          }),
    remove: (name: string) =>
      Effect.sync(() => {
        servers.delete(String(name))
      }),
  })
  return { servers, refuse, layer }
}

const mcp = registry()

const layer = MarketplaceMcp.layer.pipe(
  Layer.provide(mcp.layer),
  Layer.provideMerge(LayerNode.compile(LayerNode.group([MarketplaceInstalled.node, Credential.node, Bus.node, Database.node]))),
)
const it = testEffect(layer)

const manifest = (overrides: Record<string, unknown> = {}): Marketplace.Manifest =>
  ({
    manifestVersion: 1,
    id: "devify.mcp-test",
    name: "MCP Test",
    description: "A plugin with MCP servers.",
    version: "1.0.0",
    author: "Devify",
    publisher: { id: "devify", name: "Devify" },
    logo: "logo.png",
    category: "development",
    minCensorVersion: "2.6.5",
    platforms: ["windows"],
    capabilities: {
      mcp: [
        { id: "notes", name: "Notes", transport: { type: "stdio", command: ["notes-mcp", "--stdio"] } },
        {
          id: "remote",
          name: "Remote",
          transport: { type: "http", url: "https://mcp.example.com/mcp", headers: { "X-Static": "yes" } },
          auth: "key",
        },
      ],
    },
    authentication: [{ id: "key", type: "api-key", label: "API key", header: "Authorization" }],
    permissions: ["mcp.connect"],
    ...overrides,
  }) as unknown as Marketplace.Manifest

const id = "devify.mcp-test" as Marketplace.ID

describe("MarketplaceMcp", () => {
  it.effect("registers the plugin's servers under plugin-scoped names, idempotently", () =>
    Effect.gen(function* () {
      const capability = yield* MarketplaceMcp.Service
      const installed = yield* MarketplaceInstalled.Service
      yield* installed.record(manifest())
      yield* capability.authenticate(id, "key", { type: "key", key: "secret-a" })

      const names = yield* capability.activate(id)
      expect(names).toEqual(["plugin_devify_mcp_test_notes", "plugin_devify_mcp_test_remote"])
      expect(mcp.servers.has("plugin_devify_mcp_test_notes")).toBe(true)
      // The API key is injected into the declared header; static headers stay.
      const remote = mcp.servers.get("plugin_devify_mcp_test_remote")?.config as {
        headers: Record<string, string>
      }
      expect(remote.headers).toEqual({ "X-Static": "yes", Authorization: "secret-a" })

      // A second activation registers nothing twice and never overwrites.
      yield* capability.activate(id)
      expect(mcp.servers.size).toBe(2)
      yield* capability.deactivate(id)
      expect(mcp.servers.size).toBe(0)
    }),
  )

  it.effect("refuses without the permission grant, while disabled, or without a stored key", () =>
    Effect.gen(function* () {
      const capability = yield* MarketplaceMcp.Service
      const installed = yield* MarketplaceInstalled.Service
      yield* installed.record(manifest({ permissions: [] }))
      expect((yield* capability.activate(id).pipe(Effect.flip)).message).toContain("mcp.connect")

      yield* installed.record(manifest())
      yield* installed.apply(id, { type: "disable" })
      expect((yield* capability.activate(id).pipe(Effect.flip)).message).toContain("disabled")

      yield* installed.apply(id, { type: "enable" })
      expect((yield* capability.activate(id).pipe(Effect.flip)).message).toContain("no stored key")
      expect(mcp.servers.size).toBe(0)
    }),
  )

  it.effect("rejects legacy SSE with a typed error instead of mapping it to HTTP", () =>
    Effect.gen(function* () {
      const capability = yield* MarketplaceMcp.Service
      const installed = yield* MarketplaceInstalled.Service
      yield* installed.record(
        manifest({
          capabilities: {
            mcp: [
              { id: "notes", name: "Notes", transport: { type: "stdio", command: ["notes-mcp"] } },
              { id: "legacy", name: "Legacy", transport: { type: "sse", url: "https://legacy.example.com/sse" } },
            ],
          },
        }),
      )
      const error = yield* capability.activate(id).pipe(Effect.flip)
      expect(error._tag).toBe("MarketplaceMcpUnsupportedTransport")
      // All or nothing: the stdio server declared before the refused one is not registered either.
      expect([...mcp.servers.keys()].filter((name) => name.startsWith("plugin_devify_mcp_test_"))).toEqual([])
    }),
  )

  it.effect("keeps each plugin's credentials and servers isolated", () =>
    Effect.gen(function* () {
      const capability = yield* MarketplaceMcp.Service
      const installed = yield* MarketplaceInstalled.Service
      const other = "devify.other" as Marketplace.ID
      yield* installed.record(manifest())
      yield* installed.record(manifest({ id: "devify.other", name: "Other" }))
      yield* capability.authenticate(id, "key", { type: "key", key: "secret-a" })
      yield* capability.authenticate(other, "key", { type: "key", key: "secret-b" })

      yield* capability.activate(id)
      yield* capability.activate(other)
      const header = (plugin: string) =>
        (mcp.servers.get(`${plugin}_remote`)?.config as { headers: Record<string, string> }).headers.Authorization
      expect(header("plugin_devify_mcp_test")).toBe("secret-a")
      expect(header("plugin_devify_other")).toBe("secret-b")

      // Removing one plugin's servers keeps both plugins' credentials: disable never signs out.
      yield* capability.deactivate(id)
      expect(mcp.servers.has("plugin_devify_other_remote")).toBe(true)
      const credentials = yield* Credential.Service
      expect(yield* credentials.list(MarketplaceMcp.integrationID("devify.other", "key"))).toHaveLength(1)
      expect(yield* credentials.list(MarketplaceMcp.integrationID("devify.mcp-test", "key"))).toHaveLength(1)

      // Only the explicit purge removes this plugin's credentials, leaving the other plugin alone.
      yield* capability.purge(id)
      expect(yield* credentials.list(MarketplaceMcp.integrationID("devify.mcp-test", "key"))).toHaveLength(0)
      expect(yield* credentials.list(MarketplaceMcp.integrationID("devify.other", "key"))).toHaveLength(1)
    }),
  )

  it.effect("registers nothing when a server fails partway through activation", () =>
    Effect.gen(function* () {
      const capability = yield* MarketplaceMcp.Service
      const installed = yield* MarketplaceInstalled.Service
      const partial = "devify.partial" as Marketplace.ID
      yield* installed.record(
        manifest({
          id: partial,
          capabilities: {
            mcp: [
              { id: "first", name: "First", transport: { type: "stdio", command: ["first-mcp"] } },
              { id: "second", name: "Second", transport: { type: "stdio", command: ["second-mcp"] } },
            ],
          },
        }),
      )
      mcp.refuse.add(MarketplaceMcp.serverName(partial, "second"))
      const exit = yield* capability.activate(partial).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      // The first server was added, then removed again with the failed activation.
      expect(mcp.servers.has(MarketplaceMcp.serverName(partial, "first"))).toBe(false)
      mcp.refuse.clear()
    }),
  )
})
