import { afterAll, describe, expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { MarketplaceRegistry } from "@opencode/core/marketplace/registry"
import { Marketplace } from "@opencode/schema/marketplace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"

type Catalog = MarketplaceRegistry.Catalog

const version = (value: string): Marketplace.VersionInfo => ({
  version: value as Marketplace.Version,
  minCensorVersion: "2.6.5" as Marketplace.Version,
  platforms: ["windows"],
  permissions: ["mcp.connect"],
})

const details = (id: string, name: string, category: string): Marketplace.Details => ({
  plugin: {
    id: id as Marketplace.ID,
    name,
    description: `${name} connects things.`,
    category: category as Marketplace.CategoryID,
    publisher: { id: "devify", name: "Devify", verified: true },
    latest: version("1.0.0"),
  },
  versions: [version("1.0.0"), version("0.9.0")],
})

let catalog: Catalog = {
  categories: [
    { id: "development" as Marketplace.CategoryID, name: "Development & Programming", order: 2 },
    { id: "productivity" as Marketplace.CategoryID, name: "Google Workspace & Productivity", order: 1 },
  ],
  plugins: [details("devify.google-workspace", "Google Workspace", "productivity"), details("devify.figma", "Figma", "development")],
}
let broken = false
let hits = 0
const etag = '"catalog-1"'

const server = Bun.serve({
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname !== "/v1/catalog.json") return new Response("not found", { status: 404 })
    hits++
    if (broken) return new Response("unavailable", { status: 500 })
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304 })
    return new Response(JSON.stringify(catalog), { headers: { "content-type": "application/json", etag } })
  },
})
afterAll(() => server.stop(true))

const layer = MarketplaceRegistry.make({ url: `http://127.0.0.1:${server.port}`, ttl: 0 }).pipe(
  Layer.provideMerge(LayerNode.compile(LayerNode.group([KV.node, Database.node]))),
)
const it = testEffect(layer)

describe("MarketplaceRegistry", () => {
  it.effect("refreshes and caches the catalog", () =>
    Effect.gen(function* () {
      const registry = yield* MarketplaceRegistry.Service
      yield* registry.refresh({ force: true })

      const categories = yield* registry.categories()
      expect(categories.map((category) => String(category.id))).toEqual(["productivity", "development"])

      const all = yield* registry.search({})
      expect(all.map((plugin) => String(plugin.id))).toEqual(["devify.figma", "devify.google-workspace"])

      const detail = yield* registry.details("devify.google-workspace" as Marketplace.ID)
      expect(detail?.versions.map((entry) => String(entry.version))).toEqual(["1.0.0", "0.9.0"])
      expect(yield* registry.details("devify.missing" as Marketplace.ID)).toBeUndefined()
    }),
  )

  it.effect("searches by text and category", () =>
    Effect.gen(function* () {
      const registry = yield* MarketplaceRegistry.Service
      yield* registry.replace(catalog)

      expect((yield* registry.search({ query: "figma" })).map((plugin) => String(plugin.id))).toEqual(["devify.figma"])
      expect((yield* registry.search({ query: "Connects" })).map((plugin) => String(plugin.id))).toEqual([
        "devify.figma",
        "devify.google-workspace",
      ])
      expect((yield* registry.search({ query: "Devify" }))).toHaveLength(2)
      expect((yield* registry.search({ category: "productivity" as Marketplace.CategoryID })).map((plugin) => String(plugin.id))).toEqual([
        "devify.google-workspace",
      ])
      expect(yield* registry.search({ query: "nothing matches" })).toEqual([])
    }),
  )

  it.effect("keeps the cached catalog when the service is unavailable or the document is malformed", () =>
    Effect.gen(function* () {
      const registry = yield* MarketplaceRegistry.Service
      yield* registry.replace(catalog)

      broken = true
      yield* registry.refresh({ force: true })
      expect(yield* registry.search({})).toHaveLength(2)
      broken = false

      const saved = catalog
      catalog = { categories: [], plugins: [{ plugin: { id: "bad" } }] } as unknown as Catalog
      yield* registry.refresh({ force: true })
      expect(yield* registry.search({})).toHaveLength(2)
      catalog = saved
    }),
  )

  it.effect("revalidates with the stored ETag", () =>
    Effect.gen(function* () {
      const registry = yield* MarketplaceRegistry.Service
      yield* registry.refresh({ force: true })
      const before = hits
      yield* registry.refresh({ force: true })
      expect(hits).toBe(before + 1)
      expect(yield* registry.search({})).toHaveLength(2)
    }),
  )

  it.effect("keeps the cached catalog and records a failure for retry", () =>
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const registry = yield* MarketplaceRegistry.Service
      yield* registry.refresh({ force: true })
      const healthy = hits
      broken = true
      yield* registry.refresh({ force: true })
      expect(hits).toBe(healthy + 1)
      expect(yield* registry.search({})).toHaveLength(2)
      const sync = (yield* kv.get(MarketplaceRegistry.SYNC_KEY)) as unknown as MarketplaceRegistry.Sync
      expect(sync.failedAt).toEqual(expect.any(Number))
      // The failure marker suppresses immediate hammering regardless of a short TTL.
      yield* registry.refresh({ ttl: 0 })
      expect(hits).toBe(healthy + 1)
      broken = false
      yield* registry.refresh({ force: true })
      expect(hits).toBe(healthy + 2)
      expect(yield* registry.search({})).toHaveLength(2)
    }),
  )
})
