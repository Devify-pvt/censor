export * as MarketplaceRegistry from "./registry.js"

import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { and, asc, desc, eq, like, or } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { CategoryTable, PluginTable, VersionTable } from "./sql.js"

/** Where the marketplace service lives when nothing configures another address. */
export const DEFAULT_URL = "https://censor-ai.web.app/marketplace"
/** KV key of the last successful catalog sync. */
export const SYNC_KEY = "marketplace.sync"
const DEFAULT_TTL = 15 * 60_000
/** Short retry window after a failed sync, so a fresh install recovers without user action. */
const RETRY_AFTER_FAILURE = 30_000

export interface Sync {
  readonly url: string
  readonly etag?: string
  readonly fetchedAt: number
  /** When the last refresh failed, retry sooner than the normal TTL. */
  readonly failedAt?: number
}

/** The catalog document the marketplace service serves at `/v1/catalog.json`. */
export interface Catalog {
  readonly categories: ReadonlyArray<Marketplace.Category>
  readonly plugins: ReadonlyArray<Marketplace.Details>
}
const Catalog = Schema.Struct({
  categories: Schema.Array(Marketplace.Category),
  plugins: Schema.Array(Marketplace.Details),
})
const decode = Schema.decodeUnknownResult(Catalog)

export interface Interface {
  readonly categories: () => Effect.Effect<ReadonlyArray<Marketplace.Category>>
  readonly search: (query: Marketplace.Query) => Effect.Effect<ReadonlyArray<Marketplace.Summary>>
  readonly details: (id: Marketplace.ID) => Effect.Effect<Marketplace.Details | undefined>
  /** Replaces the cached catalog in one transaction. */
  readonly replace: (catalog: Catalog, options?: { url?: string; etag?: string }) => Effect.Effect<void>
  /**
   * Fetches the catalog when the cache is stale, keeping the cached copy when the fetch fails.
   * `url` and `ttl` override the service's own: the request's config is the documented source.
   */
  readonly refresh: (options?: { force?: boolean; url?: string; ttl?: number }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceRegistry") {}

export interface Options {
  readonly url?: string
  readonly ttl?: number
  readonly fetch?: typeof fetch
}

export function make(options: Options = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const kv = yield* KV.Service
      const url = options.url ?? globalThis.process?.env?.OPENCODE_MARKETPLACE_URL ?? DEFAULT_URL
      const ttl = options.ttl ?? DEFAULT_TTL
      const fetchFn = options.fetch ?? fetch

      const replace: Interface["replace"] = Effect.fn("MarketplaceRegistry.replace")(function* (catalog, input) {
        const now = Date.now()
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.delete(VersionTable).run()
              yield* tx.delete(PluginTable).run()
              yield* tx.delete(CategoryTable).run()
              if (catalog.categories.length > 0)
                yield* tx
                  .insert(CategoryTable)
                  .values(
                    catalog.categories.map((category) => ({
                      id: category.id,
                      name: category.name,
                      description: category.description,
                      position: category.order,
                    })),
                  )
                  .run()
              if (catalog.plugins.length === 0) return
              yield* tx
                .insert(PluginTable)
                .values(
                  catalog.plugins.map((details) => ({
                    id: details.plugin.id,
                    name: details.plugin.name,
                    description: details.plugin.description,
                    category: details.plugin.category,
                    publisher_id: details.plugin.publisher.id,
                    publisher_name: details.plugin.publisher.name,
                    publisher_verified: details.plugin.publisher.verified ?? false,
                    featured: details.plugin.featured ?? false,
                    summary: details.plugin,
                  })),
                )
                .run()
              const versions = catalog.plugins.flatMap((details) =>
                details.versions.map((version) => ({
                  plugin_id: details.plugin.id,
                  version: version.version,
                  info: version,
                })),
              )
              if (versions.length > 0) yield* tx.insert(VersionTable).values(versions).onConflictDoNothing().run()
            }),
          )
          .pipe(Effect.orDie)
        const sync: Sync = { url: input?.url ?? url, ...(input?.etag ? { etag: input.etag } : {}), fetchedAt: now }
        yield* kv.set(SYNC_KEY, sync as unknown as Schema.Json)
      })

      return Service.of({
        categories: Effect.fn("MarketplaceRegistry.categories")(function* () {
          const rows = yield* db
            .select({ id: CategoryTable.id, name: CategoryTable.name, description: CategoryTable.description, order: CategoryTable.position })
            .from(CategoryTable)
            .orderBy(asc(CategoryTable.position), asc(CategoryTable.name))
            .all()
            .pipe(Effect.orDie)
          return rows.map((row): Marketplace.Category => ({ id: row.id as Marketplace.CategoryID, name: row.name, ...(row.description ? { description: row.description } : {}), order: row.order }))
        }),
        search: Effect.fn("MarketplaceRegistry.search")(function* (query) {
          const text = query.query?.trim()
          const pattern = text ? `%${text.replaceAll("%", "\\%").replaceAll("_", "\\_")}%` : undefined
          const rows = yield* db
            .select({ summary: PluginTable.summary })
            .from(PluginTable)
            .where(
              and(
                query.category ? eq(PluginTable.category, query.category) : undefined,
                pattern
                  ? or(
                      like(PluginTable.name, pattern),
                      like(PluginTable.description, pattern),
                      like(PluginTable.publisher_name, pattern),
                    )
                  : undefined,
              ),
            )
            .orderBy(desc(PluginTable.featured), asc(PluginTable.name))
            .limit(Math.min(Math.max(Math.floor(query.limit ?? 50), 1), 200))
            .all()
            .pipe(Effect.orDie)
          return rows.map((row) => row.summary)
        }),
        details: Effect.fn("MarketplaceRegistry.details")(function* (id) {
          const row = yield* db
            .select({ summary: PluginTable.summary })
            .from(PluginTable)
            .where(eq(PluginTable.id, id))
            .get()
            .pipe(Effect.orDie)
          if (!row) return undefined
          const versions = yield* db
            .select({ info: VersionTable.info })
            .from(VersionTable)
            .where(eq(VersionTable.plugin_id, id))
            .orderBy(desc(VersionTable.version))
            .all()
            .pipe(Effect.orDie)
          return { plugin: row.summary, versions: versions.map((version) => version.info) }
        }),
        replace,
        refresh: Effect.fn("MarketplaceRegistry.refresh")(function* (input) {
          const target = input?.url ?? url
          const maxAge = input?.ttl ?? ttl
          const sync = (yield* kv.get(SYNC_KEY)) as Sync | undefined
          const same = sync?.url === target
          const now = Date.now()
          if (!input?.force && same) {
            // A failed sync does not retry on the immediately following request: wait one short
            // backoff window before trying the upstream again, even if TTL is shorter.
            if (sync.failedAt !== undefined) {
              if (now - sync.failedAt < Math.max(RETRY_AFTER_FAILURE, Math.min(maxAge, RETRY_AFTER_FAILURE))) return
            } else if (now - sync.fetchedAt < maxAge) return
          }
          const failed = () =>
            kv.set(SYNC_KEY, { url: target, ...(same && sync?.etag ? { etag: sync.etag } : {}), fetchedAt: sync?.fetchedAt ?? 0, failedAt: Date.now() } as unknown as Schema.Json)
          const response = yield* Effect.tryPromise({
            try: () =>
              fetchFn(`${target}/v1/catalog.json`, {
                headers: { accept: "application/json", ...(same && sync?.etag ? { "if-none-match": sync.etag } : {}) },
              }),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }).pipe(Effect.orElseSucceed(() => undefined))
          if (!response) {
            yield* Effect.logWarning("marketplace catalog unreachable; keeping the cached catalog")
            yield* failed()
            return
          }
          if (response.status === 304 && same && sync) {
            yield* kv.set(SYNC_KEY, { ...sync, failedAt: undefined, fetchedAt: Date.now() } as unknown as Schema.Json)
            return
          }
          if (!response.ok) {
            yield* Effect.logWarning("marketplace catalog request failed", { status: response.status })
            yield* failed()
            return
          }
          const body = yield* Effect.tryPromise({
            try: () => response.json() as Promise<unknown>,
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }).pipe(Effect.orElseSucceed(() => undefined))
          if (body === undefined) {
            yield* failed()
            return
          }
          const decoded = decode(body)
          if (decoded._tag === "Failure") {
            yield* Effect.logWarning("marketplace catalog is malformed; keeping the cached catalog")
            yield* failed()
            return
          }
          yield* replace(decoded.success, { url: target, etag: response.headers.get("etag") ?? undefined })
        }),
      })
    }),
  )
}

export const layer = make()

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, KV.node] })
