export * as MarketplaceInstalled from "./installed.js"

import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { asc, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { AuditTable, InstalledTable, PermissionTable } from "./sql.js"

/** What can happen to an installed plugin. */
export type Event =
  | { readonly type: "enable" }
  | { readonly type: "disable" }
  | { readonly type: "fail"; readonly error: string }
  | { readonly type: "uninstall" }
  /** The process restarted while the plugin was mid-uninstall. */
  | { readonly type: "restart" }

/**
 * The installed-plugin lifecycle, as one pure transition. An uninstall in progress is the only
 * absorbing state: nothing but a restart recovery may change it, so a plugin can never look
 * enabled while its files are being removed.
 */
export function transition(state: Marketplace.State, event: Event): Marketplace.State {
  if (state === "uninstalling") return event.type === "restart" ? "failed" : "uninstalling"
  switch (event.type) {
    case "enable":
      return "enabled"
    case "disable":
      return "disabled"
    case "fail":
      return "failed"
    case "uninstall":
      return "uninstalling"
    case "restart":
      return state
  }
}

export interface AuditEntry {
  readonly id: string
  readonly action: string
  readonly detail?: unknown
  readonly time: number
}

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Marketplace.Installed>>
  readonly get: (id: Marketplace.ID) => Effect.Effect<Marketplace.Installed | undefined>
  /** The exact manifest the user consented to, for permission comparisons and rollback. */
  readonly manifest: (id: Marketplace.ID) => Effect.Effect<Marketplace.Manifest | undefined>
  /** Records a validated manifest as installed and grants the permissions it declares. */
  readonly record: (manifest: Marketplace.Manifest) => Effect.Effect<Marketplace.Installed>
  /** Applies one lifecycle event, persists the result, audits it, and publishes it. */
  readonly apply: (id: Marketplace.ID, event: Event) => Effect.Effect<Marketplace.Installed | undefined>
  /** Deletes the plugin's record and grants. Audit history stays. */
  readonly remove: (id: Marketplace.ID) => Effect.Effect<void>
  readonly permissions: (id: Marketplace.ID) => Effect.Effect<ReadonlyArray<Marketplace.Permission>>
  readonly audit: (id: Marketplace.ID) => Effect.Effect<ReadonlyArray<AuditEntry>>
  /** After a restart, turns interrupted uninstalls into retryable failures. */
  readonly recover: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceInstalled") {}

const toInstalled = (row: typeof InstalledTable.$inferSelect): Marketplace.Installed => ({
  id: row.id as Marketplace.ID,
  version: row.version as Marketplace.Version,
  name: row.name,
  publisher: { id: row.publisher_id, name: row.publisher_name },
  state: row.state,
  ...(row.error ? { error: row.error } : {}),
  permissions: row.permissions,
  timeInstalled: row.time_created,
  timeUpdated: row.time_updated,
})

const INTERRUPTED = "The uninstall was interrupted by a restart; run it again."

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service

    const get: Interface["get"] = Effect.fn("MarketplaceInstalled.get")(function* (id) {
      const row = yield* db.select().from(InstalledTable).where(eq(InstalledTable.id, id)).get().pipe(Effect.orDie)
      return row ? toInstalled(row) : undefined
    })

    const apply: Interface["apply"] = Effect.fn("MarketplaceInstalled.apply")(function* (id, event) {
      const next = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const row = yield* tx.select().from(InstalledTable).where(eq(InstalledTable.id, id)).get()
            if (!row) return undefined
            const state = transition(row.state, event)
            if (state === row.state && event.type !== "restart") return state
            const error = event.type === "fail" ? event.error : event.type === "restart" ? INTERRUPTED : null
            yield* tx
              .update(InstalledTable)
              .set({ state, error })
              .where(eq(InstalledTable.id, id))
              .run()
            yield* tx
              .insert(AuditTable)
              .values({ id: crypto.randomUUID(), plugin_id: id, action: event.type, detail: error ? { error } : null })
              .run()
            return state
          }),
        )
        .pipe(Effect.orDie)
      if (next === undefined) return undefined
      yield* bus.publish(Marketplace.Event.Updated, { id, state: next })
      return yield* get(id)
    })

    const recover: Interface["recover"] = Effect.fn("MarketplaceInstalled.recover")(function* () {
      const rows = yield* db
        .select({ id: InstalledTable.id })
        .from(InstalledTable)
        .where(eq(InstalledTable.state, "uninstalling"))
        .all()
        .pipe(Effect.orDie)
      for (const row of rows) {
        yield* apply(row.id as Marketplace.ID, { type: "restart" })
      }
    })

    return Service.of({
      list: Effect.fn("MarketplaceInstalled.list")(function* () {
        const rows = yield* db.select().from(InstalledTable).orderBy(asc(InstalledTable.name)).all().pipe(Effect.orDie)
        return rows.map(toInstalled)
      }),
      get,
      manifest: Effect.fn("MarketplaceInstalled.manifest")(function* (id) {
        const row = yield* db
          .select({ manifest: InstalledTable.manifest })
          .from(InstalledTable)
          .where(eq(InstalledTable.id, id))
          .get()
          .pipe(Effect.orDie)
        return row?.manifest
      }),
      record: Effect.fn("MarketplaceInstalled.record")(function* (manifest) {
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .insert(InstalledTable)
                .values({
                  id: manifest.id,
                  version: manifest.version,
                  name: manifest.name,
                  publisher_id: manifest.publisher.id,
                  publisher_name: manifest.publisher.name,
                  state: "enabled",
                  permissions: manifest.permissions,
                  manifest,
                })
                .onConflictDoUpdate({
                  target: InstalledTable.id,
                  set: {
                    version: manifest.version,
                    name: manifest.name,
                    publisher_id: manifest.publisher.id,
                    publisher_name: manifest.publisher.name,
                    state: "enabled",
                    error: null,
                    permissions: manifest.permissions,
                    manifest,
                  },
                })
                .run()
              yield* tx.delete(PermissionTable).where(eq(PermissionTable.plugin_id, manifest.id)).run()
              if (manifest.permissions.length > 0)
                yield* tx
                  .insert(PermissionTable)
                  .values(manifest.permissions.map((permission) => ({ plugin_id: manifest.id, permission, version: manifest.version })))
                  .run()
              yield* tx
                .insert(AuditTable)
                .values({ id: crypto.randomUUID(), plugin_id: manifest.id, action: "install", detail: { version: manifest.version } })
                .run()
            }),
          )
          .pipe(Effect.orDie)
        yield* bus.publish(Marketplace.Event.Installed, { id: manifest.id, version: manifest.version })
        const installed = yield* get(manifest.id)
        if (!installed) return yield* Effect.die(new Error(`installed plugin ${manifest.id} vanished`))
        return installed
      }),
      apply,
      remove: Effect.fn("MarketplaceInstalled.remove")(function* (id) {
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.delete(PermissionTable).where(eq(PermissionTable.plugin_id, id)).run()
              yield* tx.delete(InstalledTable).where(eq(InstalledTable.id, id)).run()
              yield* tx.insert(AuditTable).values({ id: crypto.randomUUID(), plugin_id: id, action: "remove" }).run()
            }),
          )
          .pipe(Effect.orDie)
        yield* bus.publish(Marketplace.Event.Removed, { id })
      }),
      permissions: Effect.fn("MarketplaceInstalled.permissions")(function* (id) {
        const rows = yield* db
          .select({ permission: PermissionTable.permission })
          .from(PermissionTable)
          .where(eq(PermissionTable.plugin_id, id))
          .orderBy(asc(PermissionTable.permission))
          .all()
          .pipe(Effect.orDie)
        return rows.map((row) => row.permission)
      }),
      audit: Effect.fn("MarketplaceInstalled.audit")(function* (id) {
        const rows = yield* db
          .select()
          .from(AuditTable)
          .where(eq(AuditTable.plugin_id, id))
          .orderBy(asc(AuditTable.time_created))
          .all()
          .pipe(Effect.orDie)
        return rows.map((row): AuditEntry => ({ id: row.id, action: row.action, ...(row.detail == null ? {} : { detail: row.detail }), time: row.time_created }))
      }),
      recover,
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })
