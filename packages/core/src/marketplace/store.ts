import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { asc, eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Database } from "../database/database.js"
import { MarketplacePackageFile } from "./package-file.js"
import { PackageTable } from "./sql.js"

/**
 * Immutable package storage. Archives are content-addressed by their SHA-256 and written under
 * the marketplace data directory; the database row carries the published metadata. A plugin
 * version is unique, so republishing it with different bytes is refused instead of replaced.
 * Withdrawal and revocation keep the row (and the archive) for history but stop downloads.
 */
export namespace MarketplaceStore {
  export const HASH = /^[a-f0-9]{64}$/

  export class Conflict extends Schema.TaggedError<Conflict>()("MarketplaceStoreConflict", {
    pluginID: Schema.String,
    version: Schema.String,
    message: Schema.String,
  }) {}

  export class Gone extends Schema.TaggedError<Gone>()("MarketplaceStoreGone", {
    hash: Schema.String,
    status: Schema.String,
    message: Schema.String,
  }) {}

  export interface Put {
    readonly archive: Uint8Array
    readonly manifest: Marketplace.Manifest
    readonly keyID: string
    readonly publicKey?: string
    readonly signature: string
    readonly channel?: "stable" | "beta" | "dev"
    readonly notes?: string
  }

  export interface Interface {
    /** Stores an archive and its metadata once; the same bytes are idempotent, a version is not. */
    readonly put: (input: Put) => Effect.Effect<Marketplace.Package, Conflict>
    readonly metadata: (hash: string) => Effect.Effect<Marketplace.Package | undefined>
    /** Archive bytes of a published version; withdrawn and revoked versions are refused. */
    readonly archive: (hash: string) => Effect.Effect<Uint8Array | undefined, Gone>
    readonly versions: (pluginID: Marketplace.ID) => Effect.Effect<ReadonlyArray<Marketplace.Package>>
    readonly withdraw: (hash: string, at?: number) => Effect.Effect<void>
    /** Stronger than withdrawal: the version can never be downloaded again. */
    readonly revoke: (hash: string, at?: number) => Effect.Effect<void>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceStore") {}

  const toPackage = (row: typeof PackageTable.$inferSelect): Marketplace.Package => ({
    hash: row.hash,
    pluginID: row.plugin_id as Marketplace.ID,
    version: row.version as Marketplace.Version,
    publisher: { id: row.publisher_id, name: row.publisher_name },
    keyID: row.key_id,
    size: row.size,
    channel: row.channel,
    status: row.status,
    permissions: row.manifest.permissions,
    minCensorVersion: row.manifest.minCensorVersion,
    platforms: row.manifest.platforms,
    timePublished: row.time_created,
    ...(row.time_withdrawn === null ? {} : { timeWithdrawn: row.time_withdrawn }),
    ...(row.notes ? { notes: row.notes } : {}),
  })

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const base = path.join((yield* Global.Service).data, "marketplace", "packages")
      const file = (hash: string) => path.join(base, hash)

      const put: Interface["put"] = Effect.fn("MarketplaceStore.put")(function* (input) {
        const hash = MarketplacePackageFile.checksum(input.archive)
        const pluginID = input.manifest.id
        const version = input.manifest.version

        const same = yield* db.select().from(PackageTable).where(eq(PackageTable.hash, hash)).get().pipe(Effect.orDie)
        if (same) {
          if (same.plugin_id !== pluginID || same.version !== version)
            return yield* new Conflict({
              pluginID,
              version,
              message: `The archive ${hash} is already published as ${same.plugin_id}@${same.version}.`,
            })
          return toPackage(same)
        }
        const taken = yield* db
          .select()
          .from(PackageTable)
          .where(eq(PackageTable.plugin_id, pluginID))
          .all()
          .pipe(Effect.orDie)
        if (taken.some((row) => row.version === version))
          return yield* new Conflict({
            pluginID,
            version,
            message: `${pluginID}@${version} is already published and is never replaced. Bump the version.`,
          })

        // The archive is written first, under its content address, so an interrupted write leaves
        // no row and the next publish of the same bytes simply finds the file.
        yield* Effect.tryPromise({
          try: async () => {
            await fs.mkdir(base, { recursive: true })
            const existing = await fs.readFile(file(hash)).catch(() => undefined)
            if (existing) {
              if (MarketplacePackageFile.checksum(existing) !== hash)
                throw new Error(`The stored archive ${hash} does not match its content address.`)
              return
            }
            const temporary = `${file(hash)}.${crypto.randomUUID()}`
            await fs.writeFile(temporary, input.archive)
            await fs.rename(temporary, file(hash))
          },
          catch: (error) => error,
        }).pipe(Effect.orDie)

        const inserted = yield* db
          .insert(PackageTable)
          .values({
            hash,
            plugin_id: pluginID,
            version,
            publisher_id: input.manifest.publisher.id,
            publisher_name: input.manifest.publisher.name,
            key_id: input.keyID,
            public_key: input.publicKey ?? null,
            signature: input.signature,
            manifest: input.manifest,
            size: input.archive.byteLength,
            channel: input.channel ?? "stable",
            notes: input.notes ?? null,
          })
          .returning()
          .get()
          .pipe(Effect.exit)
        if (inserted._tag === "Failure") {
          // A concurrent publish won the version; never leave an unreferenced archive behind.
          const row = yield* db.select().from(PackageTable).where(eq(PackageTable.hash, hash)).get().pipe(Effect.orDie)
          if (!row) yield* Effect.promise(() => fs.rm(file(hash), { force: true }))
          return yield* new Conflict({
            pluginID,
            version,
            message: `${pluginID}@${version} is already published and is never replaced. Bump the version.`,
          })
        }
        return toPackage(inserted.value)
      })

      return Service.of({
        put,
        metadata: Effect.fn("MarketplaceStore.metadata")(function* (hash) {
          if (!HASH.test(hash)) return undefined
          const row = yield* db.select().from(PackageTable).where(eq(PackageTable.hash, hash)).get().pipe(Effect.orDie)
          return row ? toPackage(row) : undefined
        }),
        archive: Effect.fn("MarketplaceStore.archive")(function* (hash) {
          if (!HASH.test(hash)) return undefined
          const row = yield* db.select().from(PackageTable).where(eq(PackageTable.hash, hash)).get().pipe(Effect.orDie)
          if (!row) return undefined
          if (row.status !== "published")
            return yield* new Gone({
              hash,
              status: row.status,
              message: `The package is ${row.status} and cannot be downloaded.`,
            })
          const bytes = yield* Effect.promise(() => fs.readFile(file(hash)).catch(() => undefined))
          if (!bytes) return undefined
          return new Uint8Array(bytes)
        }),
        versions: Effect.fn("MarketplaceStore.versions")(function* (pluginID) {
          const rows = yield* db
            .select()
            .from(PackageTable)
            .where(eq(PackageTable.plugin_id, pluginID))
            .orderBy(asc(PackageTable.time_created))
            .all()
            .pipe(Effect.orDie)
          return rows.map(toPackage)
        }),
        withdraw: Effect.fn("MarketplaceStore.withdraw")(function* (hash, at) {
          yield* db
            .update(PackageTable)
            .set({ status: "withdrawn", time_withdrawn: at ?? Date.now() })
            .where(eq(PackageTable.hash, hash))
            .run()
            .pipe(Effect.orDie)
        }),
        revoke: Effect.fn("MarketplaceStore.revoke")(function* (hash, at) {
          yield* db
            .update(PackageTable)
            .set({ status: "revoked", time_withdrawn: at ?? Date.now() })
            .where(eq(PackageTable.hash, hash))
            .run()
            .pipe(Effect.orDie)
        }),
      })
    }),
  )

  export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Global.node] })
}

