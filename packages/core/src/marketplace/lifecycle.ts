import { Marketplace } from "@opencode/schema/marketplace"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Exit, Layer, Schema } from "effect"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { MarketplaceMcp } from "./capabilities/mcp.js"
import { MarketplaceInstall } from "./install.js"
import { MarketplaceInstalled } from "./installed.js"
import { MarketplaceLifecycleState } from "./lifecycle-state.js"
import { MarketplaceSignature } from "./signature.js"
import { MarketplaceTrust } from "./trust.js"

/**
 * One authoritative lifecycle for marketplace plugins: install, enable, disable, update,
 * uninstall and restart recovery. It coordinates the transactional installer (files and
 * records), persistent publisher trust, MCP capability registration, permission grants and the
 * audit trail. It never runs plugin code, and every plugin-scoped operation is serialized.
 */
export namespace MarketplaceLifecycle {
  export class NotInstalled extends Schema.TaggedError<NotInstalled>()("MarketplaceLifecycleNotInstalled", {
    id: Schema.String,
  }) {}

  export class PermissionMissing extends Schema.TaggedError<PermissionMissing>()(
    "MarketplaceLifecyclePermissionMissing",
    { id: Schema.String, permissions: Schema.Array(Marketplace.Permission) },
  ) {}

  export type Error =
    | MarketplaceInstall.Error
    | MarketplaceMcp.Inactive
    | MarketplaceMcp.Unsupported
    | MarketplaceSignature.Untrusted
    | MarketplaceSignature.Revoked
    | MarketplaceLifecycleState.Illegal
    | NotInstalled
    | PermissionMissing

  /** The installer request; capability initialization belongs to this service, not the caller. */
  export type Request = Omit<MarketplaceInstall.Request, "initialize">

  export interface UninstallOptions {
    /** `remove` (default) deletes stored credentials; `keep` leaves them for a later reinstall. */
    readonly credentials?: "keep" | "remove"
  }

  export interface Interface {
    /** Installs and activates a plugin, rolling files, records and registrations back on failure. */
    readonly install: (request: Request) => Effect.Effect<Marketplace.Installed, Error>
    /** Enables and activates an installed plugin. Already active is a no-op. */
    readonly enable: (id: Marketplace.ID) => Effect.Effect<Marketplace.Installed, Error>
    /** Deactivates a plugin and marks it disabled, keeping its credentials and grants. */
    readonly disable: (id: Marketplace.ID) => Effect.Effect<Marketplace.Installed, Error>
    /** Replaces an installed version, keeping the old one until the new one is active. */
    readonly update: (request: Request) => Effect.Effect<Marketplace.Installed, Error>
    /** Deactivates, optionally purges credentials, and removes files and records. Idempotent. */
    readonly uninstall: (id: Marketplace.ID, options?: UninstallOptions) => Effect.Effect<void, Error>
    /** The lifecycle of an installed plugin, derived from its record and journal. */
    readonly lifecycle: (id: Marketplace.ID) => Effect.Effect<MarketplaceLifecycleState.Lifecycle | undefined>
    /** Reconciles interrupted operations and rebuilds runtime registrations after a restart. */
    readonly recover: () => Effect.Effect<void>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceLifecycle") {}

  const field = (manifest: unknown, key: "id" | "version"): string => {
    const value = manifest && typeof manifest === "object" ? (manifest as Record<string, unknown>)[key] : undefined
    return typeof value === "string" ? value : ""
  }

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const install = yield* MarketplaceInstall.Service
      const mcp = yield* MarketplaceMcp.Service
      const trust = yield* MarketplaceTrust.Service
      const locks = KeyedMutex.makeUnsafe<Marketplace.ID>()

      const require = (id: Marketplace.ID) =>
        Effect.gen(function* () {
          const record = yield* installed.get(id)
          if (!record) return yield* new NotInstalled({ id })
          return record
        })

      const lifecycleOf = (record: Marketplace.Installed) =>
        Effect.gen(function* () {
          const journal = yield* installed.journal(record.id)
          return MarketplaceLifecycleState.derive({
            state: record.state,
            active: record.active ?? false,
            operation: journal?.operation,
            from: journal?.from,
            target: journal?.target,
            error: record.error,
          })
        })

      // The installed signature's key must still be trusted and not revoked.
      const verifyTrust = (record: Marketplace.Installed) =>
        Effect.gen(function* () {
          const keyID = yield* installed.signingKey(record.id)
          if (!keyID) return
          const key = (yield* trust.keys()).find((entry) => entry.keyID === keyID)
          if (!key || key.publisher !== record.publisher.id)
            return yield* new MarketplaceSignature.Untrusted({ publisher: record.publisher.id, keyID })
          if (key.revoked !== undefined)
            return yield* new MarketplaceSignature.Revoked({ publisher: key.publisher, keyID: key.keyID })
        })

      const verifyPermissions = (record: Marketplace.Installed, manifest: Marketplace.Manifest) =>
        Effect.gen(function* () {
          const granted = yield* installed.permissions(record.id)
          const missing = manifest.permissions.filter((permission) => !granted.includes(permission))
          if (missing.length > 0) return yield* new PermissionMissing({ id: record.id, permissions: missing })
        })

      // The installer owns the file/record transaction; this is the runtime half of it. Dropping
      // the previous registrations first keeps an update from leaving the old version connected.
      const initialize = (manifest: Marketplace.Manifest) =>
        Effect.gen(function* () {
          yield* mcp.deactivate(manifest.id)
          yield* mcp.activate(manifest.id)
        }).pipe(
          Effect.mapError(
            (error) => new MarketplaceInstall.Failed({ id: manifest.id, phase: "initialize", message: error.message }),
          ),
        )

      // A failed install/update already restored the previous record; put the runtime back too.
      const restore = (id: Marketplace.ID, wasActive: boolean) =>
        Effect.gen(function* () {
          yield* mcp.deactivate(id).pipe(Effect.ignore)
          yield* installed.setActive(id, false).pipe(Effect.ignore)
          if (!wasActive) return
          const record = yield* installed.get(id)
          if (!record || record.state !== "enabled") return
          const active = yield* mcp.activate(id).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
          if (active) yield* installed.setActive(id, true).pipe(Effect.ignore)
          else
            yield* installed
              .apply(id, { type: "fail", error: "The previous version could not be reactivated." })
              .pipe(Effect.ignore)
        })

      const activate = (record: Marketplace.Installed) =>
        Effect.gen(function* () {
          const manifest = yield* installed.manifest(record.id)
          if (!manifest)
            return yield* new MarketplaceMcp.Inactive({ id: record.id, message: "The plugin's manifest is missing." })
          yield* verifyPermissions(record, manifest)
          yield* mcp
            .activate(record.id)
            .pipe(Effect.tapError((error) => installed.apply(record.id, { type: "fail", error: error.message })))
          yield* installed.setActive(record.id, true)
          return yield* require(record.id)
        })

      const installPlugin: Interface["install"] = Effect.fn("MarketplaceLifecycle.install")(function* (request) {
        const id = field(request.source.manifest, "id") as Marketplace.ID
        return yield* locks.withLock(id)(
          Effect.gen(function* () {
            const previous = yield* installed.get(id)
            if (previous) {
              const state = yield* lifecycleOf(previous)
              yield* MarketplaceLifecycleState.transition(state, {
                type: "update",
                from: String(previous.version),
                target: field(request.source.manifest, "version"),
              })
            }
            const wasActive = previous?.active === true
            yield* install.install({ ...request, initialize }).pipe(
              Effect.onExit((exit) => (Exit.isFailure(exit) ? restore(id, wasActive) : Effect.void)),
            )
            yield* installed.setActive(id, true)
            return yield* require(id)
          }),
        )
      })

      const enable: Interface["enable"] = Effect.fn("MarketplaceLifecycle.enable")(function* (id) {
        return yield* locks.withLock(id)(
          Effect.gen(function* () {
            const record = yield* require(id)
            const state = yield* lifecycleOf(record)
            if (state._tag === "Active") return record
            yield* verifyTrust(record)
            const manifest = yield* installed.manifest(id)
            if (manifest) yield* verifyPermissions(record, manifest)
            if (state._tag !== "Enabled")
              yield* MarketplaceLifecycleState.transition(state, state._tag === "Failed" ? { type: "retry" } : { type: "enable" })
            if (record.state !== "enabled") yield* installed.apply(id, { type: "enable" })
            return yield* activate(record)
          }),
        )
      })

      const disable: Interface["disable"] = Effect.fn("MarketplaceLifecycle.disable")(function* (id) {
        return yield* locks.withLock(id)(
          Effect.gen(function* () {
            const record = yield* require(id)
            const state = yield* lifecycleOf(record)
            if (state._tag === "Installed") return record
            yield* MarketplaceLifecycleState.transition(state, { type: "disable" })
            // Ordinary disable keeps credentials and grants; only the servers go away.
            yield* mcp.deactivate(id).pipe(Effect.ignore)
            yield* installed.setActive(id, false)
            yield* installed.apply(id, { type: "disable" })
            return yield* require(id)
          }),
        )
      })

      const update: Interface["update"] = Effect.fn("MarketplaceLifecycle.update")(function* (request) {
        const id = field(request.source.manifest, "id") as Marketplace.ID
        return yield* locks.withLock(id)(
          Effect.gen(function* () {
            const previous = yield* require(id)
            const state = yield* lifecycleOf(previous)
            yield* MarketplaceLifecycleState.transition(state, {
              type: "update",
              from: String(previous.version),
              target: field(request.source.manifest, "version"),
            })
            const wasActive = previous.active === true
            yield* installed.beginUpdate(id, {
              from: previous.version,
              target: field(request.source.manifest, "version") as Marketplace.Version,
            })
            const exit = yield* install.install({ ...request, initialize }).pipe(Effect.ensuring(installed.endUpdate(id)), Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* restore(id, wasActive)
              yield* installed.note(id, "update.failed", { cause: String(exit.cause) })
              return yield* Effect.failCause(exit.cause)
            }
            yield* installed.setActive(id, true)
            yield* installed.note(id, "update.complete", { version: String(exit.value.version) })
            return yield* require(id)
          }),
        )
      })

      const uninstall: Interface["uninstall"] = Effect.fn("MarketplaceLifecycle.uninstall")(function* (id, options) {
        return yield* locks.withLock(id)(
          Effect.gen(function* () {
            const record = yield* installed.get(id)
            if (!record) return
            const state = yield* lifecycleOf(record)
            if (state._tag !== "Uninstalling")
              yield* MarketplaceLifecycleState.transition(state, { type: "uninstall" })
            yield* mcp.deactivate(id).pipe(Effect.ignore)
            if ((options?.credentials ?? "remove") === "remove") yield* mcp.purge(id).pipe(Effect.ignore)
            yield* install.uninstall(id)
          }),
        )
      })

      const recover: Interface["recover"] = Effect.fn("MarketplaceLifecycle.recover")(function* () {
        const snapshot = yield* installed.recover()
        // Finish interrupted uninstalls. Recovery keeps credentials: the original policy is
        // gone with the process, and deleting them silently would not be recoverable.
        for (const record of snapshot.uninstalling) {
          yield* locks.withLock(record.id)(
            Effect.gen(function* () {
              yield* mcp.deactivate(record.id).pipe(Effect.ignore)
              yield* install.uninstall(record.id).pipe(Effect.ignore)
            }),
          )
        }
        const broken = yield* install.recover()
        for (const id of broken) {
          yield* installed
            .apply(id, { type: "fail", error: "The plugin files are missing after a restart." })
            .pipe(Effect.ignore)
        }
        // Interrupted updates: the record is the committed truth; activation is rebuilt below.
        for (const entry of snapshot.updating) {
          yield* locks.withLock(entry.id)(
            Effect.gen(function* () {
              yield* installed.endUpdate(entry.id)
              yield* installed.note(entry.id, "update.recovered", { target: entry.target ?? "" })
            }),
          )
        }
        // Runtime registrations never survive a restart: rebuild the ones that were active.
        for (const record of snapshot.active) {
          yield* locks.withLock(record.id)(
            Effect.gen(function* () {
              const current = yield* installed.get(record.id)
              if (!current || current.state !== "enabled") return
              const exit = yield* mcp.activate(record.id).pipe(Effect.exit)
              if (Exit.isSuccess(exit)) yield* installed.setActive(record.id, true)
              else
                yield* installed
                  .apply(record.id, { type: "fail", error: "Activation after a restart failed." })
                  .pipe(Effect.ignore)
            }),
          )
        }
      })

      return Service.of({
        install: installPlugin,
        enable,
        disable,
        update,
        uninstall,
        lifecycle: Effect.fn("MarketplaceLifecycle.lifecycle")(function* (id) {
          const record = yield* installed.get(id)
          if (!record) return undefined
          return yield* lifecycleOf(record)
        }),
        recover,
      })
    }),
  )

  export const node = makeLocationNode({
    service: Service,
    layer,
    deps: [MarketplaceInstall.node, MarketplaceMcp.node, MarketplaceInstalled.node, MarketplaceTrust.node],
  })
}
