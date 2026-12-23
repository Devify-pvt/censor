import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { asc, eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database.js"
import { MarketplaceSignature } from "./signature.js"
import { AuditTable, PublisherKeyTable } from "./sql.js"

/**
 * Durable publisher trust. Keys live in SQLite, so a restart keeps every trust decision and every
 * revocation. `keys()` deliberately includes revoked keys with their revocation time: the
 * signature verifier rejects a revoked key even when the user would confirm it, while a key that
 * is simply absent is only untrusted and can be confirmed.
 */
export namespace MarketplaceTrust {
  export class Revoked extends Schema.TaggedError<Revoked>()("MarketplaceTrustRevoked", {
    keyID: Schema.String,
    message: Schema.String,
  }) {}

  /** A key id that already belongs to another publisher or another public key. */
  export class Conflict extends Schema.TaggedError<Conflict>()("MarketplaceTrustConflict", {
    keyID: Schema.String,
    message: Schema.String,
  }) {}

  export interface Input {
    readonly publisherID: string
    readonly publisherName: string
    readonly keyID: string
    readonly publicKey: string
    readonly source?: "user" | "marketplace" | "admin"
  }

  export interface Interface {
    /** Every stored key, revoked ones included with their revocation time. */
    readonly keys: () => Effect.Effect<ReadonlyArray<MarketplaceSignature.Key>>
    /** Every stored key with its publisher identity, status, source and timestamps. */
    readonly list: () => Effect.Effect<ReadonlyArray<Marketplace.TrustKey>>
    /** Stores or refreshes a trusted key. A revoked key is refused unless `restore` is an admin action. */
    readonly trust: (input: Input & { readonly restore?: boolean }) => Effect.Effect<void, Revoked | Conflict>
    /** Revokes a key; it can never verify again. */
    readonly revoke: (keyID: string, options?: { readonly at?: number; readonly source?: "user" | "admin" }) => Effect.Effect<void>
    /** The publisher's keys, oldest first, including rotated and revoked ones. */
    readonly history: (publisherID: string) => Effect.Effect<ReadonlyArray<Marketplace.TrustKey>>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceTrust") {}

  export const fingerprint = MarketplaceSignature.fingerprint

  const toTrustKey = (row: typeof PublisherKeyTable.$inferSelect): Marketplace.TrustKey => ({
    publisherID: row.publisher_id,
    publisherName: row.publisher_name,
    keyID: row.key_id,
    publicKey: row.public_key,
    fingerprint: row.fingerprint,
    status: row.status,
    source: row.source,
    timeCreated: row.time_created,
    ...(row.time_revoked === null ? {} : { timeRevoked: row.time_revoked }),
    timeUpdated: row.time_updated,
  })

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const db = (yield* Database.Service).db

      const audit = (subject: string, action: string, detail: Schema.Json) =>
        db
          .insert(AuditTable)
          .values({ id: crypto.randomUUID(), plugin_id: subject, action, detail })
          .run()
          .pipe(Effect.orDie)

      return Service.of({
        keys: Effect.fn("MarketplaceTrust.keys")(function* () {
          const rows = yield* db.select().from(PublisherKeyTable).orderBy(asc(PublisherKeyTable.time_created)).all().pipe(Effect.orDie)
          return rows.map((row): MarketplaceSignature.Key => ({
            publisher: row.publisher_id,
            keyID: row.key_id,
            publicKey: row.public_key,
            ...(row.status === "revoked" ? { revoked: row.time_revoked ?? row.time_updated } : {}),
          }))
        }),
        list: Effect.fn("MarketplaceTrust.list")(function* () {
          const rows = yield* db
            .select()
            .from(PublisherKeyTable)
            .orderBy(asc(PublisherKeyTable.publisher_id), asc(PublisherKeyTable.time_created))
            .all()
            .pipe(Effect.orDie)
          return rows.map(toTrustKey)
        }),
        trust: Effect.fn("MarketplaceTrust.trust")(function* (input) {
          // One transaction: the decision below and its write must not interleave with another
          // writer, or an ordinary trust could revive a row another fiber just revoked.
          yield* db
            .transaction((tx) =>
              Effect.gen(function* () {
                const existing = yield* tx
                  .select()
                  .from(PublisherKeyTable)
                  .where(eq(PublisherKeyTable.key_id, input.keyID))
                  .get()
                // A key id names one publisher's one key. Rotating a key means a new id, and a
                // colliding id must never move trust to another publisher or swap the key material.
                if (existing && (existing.publisher_id !== input.publisherID || existing.public_key !== input.publicKey))
                  return yield* new Conflict({
                    keyID: input.keyID,
                    message: "The key id is already registered to another publisher or another public key.",
                  })
                if (existing?.status === "revoked" && !input.restore)
                  return yield* new Revoked({
                    keyID: input.keyID,
                    message: "The key is revoked; only an authorized administrator can restore it.",
                  })
                const source = input.restore ? "admin" : (input.source ?? "user")
                yield* tx
                  .insert(PublisherKeyTable)
                  .values({
                    key_id: input.keyID,
                    publisher_id: input.publisherID,
                    publisher_name: input.publisherName,
                    public_key: input.publicKey,
                    fingerprint: fingerprint(input.publicKey),
                    status: "trusted",
                    source,
                  })
                  .onConflictDoUpdate({
                    target: PublisherKeyTable.key_id,
                    set: { status: "trusted", source, time_revoked: null },
                  })
                  .run()
                yield* tx
                  .insert(AuditTable)
                  .values({
                    id: crypto.randomUUID(),
                    plugin_id: input.publisherID,
                    action: existing?.status === "revoked" ? "publisher.restore" : "publisher.trust",
                    detail: { keyID: input.keyID, source },
                  })
                  .run()
              }),
            )
            .pipe(
              Effect.catchTag("EffectDrizzleQueryError", (error) => Effect.die(error)),
              Effect.catchTag("SqlError", (error) => Effect.die(error)),
            )
        }),
        revoke: Effect.fn("MarketplaceTrust.revoke")(function* (keyID, options) {
          const at = options?.at ?? Date.now()
          const source = options?.source ?? "user"
          const row = yield* db
            .update(PublisherKeyTable)
            .set({ status: "revoked", time_revoked: at, source })
            .where(eq(PublisherKeyTable.key_id, keyID))
            .returning({ publisher: PublisherKeyTable.publisher_id })
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          yield* audit(row.publisher, "publisher.revoke", { keyID, at, source })
        }),
        history: Effect.fn("MarketplaceTrust.history")(function* (publisherID) {
          const rows = yield* db
            .select()
            .from(PublisherKeyTable)
            .where(eq(PublisherKeyTable.publisher_id, publisherID))
            .orderBy(asc(PublisherKeyTable.time_created))
            .all()
            .pipe(Effect.orDie)
          return rows.map(toTrustKey)
        }),
      })
    }),
  )

  export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
}
