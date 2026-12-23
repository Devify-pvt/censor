export * as MarketplaceInstalled from "./installed.js"

import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { and, asc, eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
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

/** What a restart found: runtime state is gone, and some operations were interrupted. */
export interface Recovery {
  /** Rows caught mid-uninstall, with the credential policy the operation persisted. */
  readonly uninstalling: ReadonlyArray<{
    readonly plugin: Marketplace.Installed
    readonly credentials: "keep" | "remove"
  }>
  /** Rows that were active; the runtime registrations must be rebuilt after a restart. */
  readonly active: ReadonlyArray<Marketplace.Installed>
  /** Rows caught mid-update, with the versions the journal recorded. */
  readonly updating: ReadonlyArray<{
    readonly id: Marketplace.ID
    readonly from?: Marketplace.Version
    readonly target?: Marketplace.Version
  }>
}

export class PublisherChanged extends Schema.TaggedError<PublisherChanged>()("MarketplaceInstalledPublisherChanged", {
  id: Schema.String,
  installed: Schema.String,
  offered: Schema.String,
}) {}

/** The record is mid-uninstall; it must be finished or removed, never overwritten. */
export class Locked extends Schema.TaggedError<Locked>()("MarketplaceInstalledLocked", {
  id: Schema.String,
  state: Schema.String,
}) {}

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Marketplace.Installed>>
  readonly get: (id: Marketplace.ID) => Effect.Effect<Marketplace.Installed | undefined>
  /** The exact manifest the user consented to, for permission comparisons and rollback. */
  readonly manifest: (id: Marketplace.ID) => Effect.Effect<Marketplace.Manifest | undefined>
  /**
   * Records a validated manifest as installed and grants the permissions it declares. `keyID`
   * is the publisher key that signed the package, kept so a later enable can re-check trust.
   */
  readonly record: (
    manifest: Marketplace.Manifest,
    options?: { readonly keyID?: string },
  ) => Effect.Effect<Marketplace.Installed, PublisherChanged | Locked>
  /** Applies one lifecycle event, persists the result, audits it, and publishes it. */
  readonly apply: (id: Marketplace.ID, event: Event) => Effect.Effect<Marketplace.Installed | undefined>
  /** Marks the plugin's runtime capabilities as initialized (or gone), audited. */
  readonly setActive: (id: Marketplace.ID, active: boolean) => Effect.Effect<Marketplace.Installed | undefined>
  /** Journals an update before any files move, so a restart can reconcile it. */
  readonly beginUpdate: (
    id: Marketplace.ID,
    input: { readonly from: Marketplace.Version; readonly target: Marketplace.Version },
  ) => Effect.Effect<void>
  /** Journals an uninstall's credential policy before anything is removed. */
  readonly beginUninstall: (id: Marketplace.ID, credentials: "keep" | "remove") => Effect.Effect<void>
  /** Clears the update journal after the update committed or rolled back. */
  readonly endUpdate: (id: Marketplace.ID) => Effect.Effect<void>
  /** The operation journal, for deriving the current lifecycle state and recovering it. */
  readonly journal: (id: Marketplace.ID) => Effect.Effect<
    | {
        readonly operation?: string
        readonly from?: string
        readonly target?: string
        readonly credentials?: "keep" | "remove"
      }
    | undefined
  >
  /** Appends an audit entry for an operation that is not a plain state change. */
  readonly note: (id: Marketplace.ID, action: string, detail?: unknown) => Effect.Effect<void>
  /** The publisher key that signed the installed package, when it was signed. */
  readonly signingKey: (id: Marketplace.ID) => Effect.Effect<string | undefined>
  /** Deletes the plugin's record and grants. Audit history stays. */
  readonly remove: (id: Marketplace.ID) => Effect.Effect<void>
  readonly permissions: (id: Marketplace.ID) => Effect.Effect<ReadonlyArray<Marketplace.Permission>>
  /** Adds one permission grant for the installed version, audited. */
  readonly grant: (id: Marketplace.ID, permission: Marketplace.Permission) => Effect.Effect<void>
  /** Removes one permission grant, audited. */
  readonly revoke: (id: Marketplace.ID, permission: Marketplace.Permission) => Effect.Effect<void>
  readonly audit: (id: Marketplace.ID) => Effect.Effect<ReadonlyArray<AuditEntry>>
  /**
   * After a restart: clears every `active` flag (runtime registrations do not survive a
   * restart) and reports the rows an interrupted uninstall, update, or activation left behind.
   * The caller reconciles files, registrations and records.
   */
  readonly recover: () => Effect.Effect<Recovery>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceInstalled") {}

const toInstalled = (row: typeof InstalledTable.$inferSelect): Marketplace.Installed => ({
  id: row.id as Marketplace.ID,
  version: row.version as Marketplace.Version,
  name: row.name,
  publisher: { id: row.publisher_id, name: row.publisher_name },
  state: row.state,
  ...(row.error ? { error: row.error } : {}),
  active: row.active,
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

    const note = (id: Marketplace.ID, action: string, detail?: Schema.Json) =>
      db
        .insert(AuditTable)
        .values({ id: crypto.randomUUID(), plugin_id: id, action, ...(detail === undefined ? {} : { detail }) })
        .run()
        .pipe(Effect.orDie)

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
      const rows = yield* db.select().from(InstalledTable).all().pipe(Effect.orDie)
      // Runtime registrations never survive a restart: the flag must not claim they do.
      yield* db.update(InstalledTable).set({ active: false }).where(eq(InstalledTable.active, true)).run().pipe(Effect.orDie)
      return {
        uninstalling: rows
          .filter((row) => row.state === "uninstalling" || row.operation === "uninstalling")
          .map((row) => ({ plugin: toInstalled(row), credentials: row.operation_credentials ?? "keep" })),
        active: rows.filter((row) => row.active && row.state === "enabled").map(toInstalled),
        updating: rows
          .filter((row) => row.operation === "updating")
          .map((row) => ({
            id: row.id as Marketplace.ID,
            ...(row.operation_from ? { from: row.operation_from as Marketplace.Version } : {}),
            ...(row.operation_target ? { target: row.operation_target as Marketplace.Version } : {}),
          })),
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
      record: Effect.fn("MarketplaceInstalled.record")(function* (manifest, options) {
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const existing = yield* tx.select().from(InstalledTable).where(eq(InstalledTable.id, manifest.id)).get()
              // The installer is the only path allowed to move a plugin between publishers, and it
              // checks continuity first. A direct record call must never do it silently.
              if (existing && existing.publisher_id !== manifest.publisher.id)
                return yield* new PublisherChanged({
                  id: manifest.id,
                  installed: existing.publisher_id,
                  offered: manifest.publisher.id,
                })
              if (existing?.state === "uninstalling")
                return yield* new Locked({ id: manifest.id, state: existing.state })
              yield* tx
                .insert(InstalledTable)
                .values({
                  id: manifest.id,
                  version: manifest.version,
                  name: manifest.name,
                  publisher_id: manifest.publisher.id,
                  publisher_name: manifest.publisher.name,
                  state: "enabled",
                  key_id: options?.keyID ?? null,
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
                    key_id: options?.keyID ?? null,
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
          .pipe(
            Effect.catchTag("EffectDrizzleQueryError", (error) => Effect.die(error)),
            Effect.catchTag("SqlError", (error) => Effect.die(error)),
          )
        yield* bus.publish(Marketplace.Event.Installed, { id: manifest.id, version: manifest.version })
        const installed = yield* get(manifest.id)
        if (!installed) return yield* Effect.die(new Error(`installed plugin ${manifest.id} vanished`))
        return installed
      }),
      setActive: Effect.fn("MarketplaceInstalled.setActive")(function* (id, active) {
        const row = yield* db
          .update(InstalledTable)
          .set({ active })
          .where(eq(InstalledTable.id, id))
          .returning({ state: InstalledTable.state })
          .get()
          .pipe(Effect.orDie)
        if (!row) return undefined
        yield* note(id, active ? "activate" : "deactivate")
        yield* bus.publish(Marketplace.Event.Updated, { id, state: row.state })
        return yield* get(id)
      }),
      beginUpdate: Effect.fn("MarketplaceInstalled.beginUpdate")(function* (id, input) {
        yield* db
          .update(InstalledTable)
          .set({ operation: "updating", operation_from: input.from, operation_target: input.target })
          .where(eq(InstalledTable.id, id))
          .run()
          .pipe(Effect.orDie)
        yield* note(id, "update.start", { from: input.from, target: input.target })
      }),
      beginUninstall: Effect.fn("MarketplaceInstalled.beginUninstall")(function* (id, credentials) {
        // Persisted before any file or credential is touched: a restart must follow the same policy.
        yield* db
          .update(InstalledTable)
          .set({ operation: "uninstalling", operation_credentials: credentials })
          .where(eq(InstalledTable.id, id))
          .run()
          .pipe(Effect.orDie)
        yield* note(id, "uninstall.start", { credentials })
      }),
      endUpdate: Effect.fn("MarketplaceInstalled.endUpdate")(function* (id) {
        yield* db
          .update(InstalledTable)
          .set({ operation: null, operation_from: null, operation_target: null, operation_credentials: null })
          .where(eq(InstalledTable.id, id))
          .run()
          .pipe(Effect.orDie)
      }),
      journal: Effect.fn("MarketplaceInstalled.journal")(function* (id) {
        const row = yield* db
          .select({
            operation: InstalledTable.operation,
            from: InstalledTable.operation_from,
            target: InstalledTable.operation_target,
            credentials: InstalledTable.operation_credentials,
          })
          .from(InstalledTable)
          .where(eq(InstalledTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (!row?.operation) return undefined
        return {
          operation: row.operation,
          ...(row.from ? { from: row.from } : {}),
          ...(row.target ? { target: row.target } : {}),
          ...(row.credentials ? { credentials: row.credentials } : {}),
        }
      }),
      note: Effect.fn("MarketplaceInstalled.note")(function* (id, action, detail) {
        yield* note(id, action, detail as Schema.Json | undefined)
      }),
      signingKey: Effect.fn("MarketplaceInstalled.signingKey")(function* (id) {
        const row = yield* db
          .select({ key: InstalledTable.key_id })
          .from(InstalledTable)
          .where(eq(InstalledTable.id, id))
          .get()
          .pipe(Effect.orDie)
        return row?.key ?? undefined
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
      grant: Effect.fn("MarketplaceInstalled.grant")(function* (id, permission) {
        const record = yield* db
          .select({ version: InstalledTable.version })
          .from(InstalledTable)
          .where(eq(InstalledTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (!record) return
        yield* db
          .insert(PermissionTable)
          .values({ plugin_id: id, permission, version: record.version })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        yield* note(id, "permission.grant", { permission })
      }),
      revoke: Effect.fn("MarketplaceInstalled.revoke")(function* (id, permission) {
        yield* db
          .delete(PermissionTable)
          .where(and(eq(PermissionTable.plugin_id, id), eq(PermissionTable.permission, permission)))
          .run()
          .pipe(Effect.orDie)
        yield* note(id, "permission.revoke", { permission })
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
