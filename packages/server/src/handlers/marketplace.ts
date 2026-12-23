import { Flag } from "@opencode/core/flag"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { MarketplaceLifecycle } from "@opencode/core/marketplace/lifecycle"
import { MarketplaceRegistry } from "@opencode/core/marketplace/registry"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import {
  InvalidRequestError,
  MarketplaceConfirmationRequiredError,
  MarketplaceNotFoundError,
  MarketplaceOperationError,
  MarketplaceTrustError,
  ServiceUnavailableError,
} from "@opencode/protocol/errors"
import type { PackagePayload, PermissionPayload, TrustPayload } from "@opencode/protocol/groups/marketplace"
import type { Marketplace } from "@opencode/schema/marketplace"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Effect } from "effect"
import { Base64 } from "effect/encoding"
import { Api } from "../api"

/**
 * Every marketplace route is behind the plugin_marketplace flag. The flag needs the request's
 * Location, which the endpoints get from LocationQuery, so a disabled marketplace answers 503
 * instead of touching the catalog, trust store, or installed records.
 */
const guard = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (!(yield* Flag.enabled("plugin_marketplace")))
      return yield* new ServiceUnavailableError({
        service: "marketplace",
        message: "The plugin marketplace is disabled (enable experimental.plugin_marketplace).",
      })
    return yield* effect
  })

const notFound = (pluginID: Marketplace.ID) =>
  new MarketplaceNotFoundError({ pluginID, message: `Marketplace plugin not installed: ${pluginID}` })

const rawID = (manifest: unknown): string | undefined => {
  const id = manifest && typeof manifest === "object" ? (manifest as { id?: unknown }).id : undefined
  return typeof id === "string" ? id : undefined
}

/** Maps every lifecycle/signature/package failure onto a typed, actionable HTTP error. */
const mapError = (
  pluginID: Marketplace.ID,
  error:
    | MarketplaceLifecycle.Error
    | MarketplaceTrust.Revoked
    | MarketplaceTrust.Conflict,
) => {
  switch (error._tag) {
    case "MarketplaceSignatureUntrusted":
      return new MarketplaceConfirmationRequiredError({
        publisher: error.publisher,
        keyID: error.keyID,
        fingerprint: error.fingerprint ?? "",
        message:
          "The publisher key is not trusted yet. Review its identity and fingerprint, then retry with confirmPublisher.",
      })
    case "MarketplaceSignatureRevoked":
      return new MarketplaceTrustError({
        publisher: error.publisher,
        keyID: error.keyID,
        message: "The publisher key is revoked. Confirmation cannot override a revocation.",
      })
    case "MarketplaceTrustRevoked":
      return new MarketplaceTrustError({
        publisher: "",
        keyID: error.keyID,
        message: "The publisher key is revoked. Confirmation cannot override a revocation.",
      })
    case "MarketplaceTrustConflict":
      return new MarketplaceTrustError({ publisher: "", keyID: error.keyID, message: error.message })
    case "MarketplaceLifecycleNotInstalled":
      return notFound(pluginID)
    case "MarketplaceLifecyclePermissionUndeclared":
      return new MarketplaceOperationError({
        pluginID,
        operation: "permission",
        message: `The manifest does not declare ${error.permission}.`,
      })
    case "MarketplaceLifecyclePermissionActive":
      return new MarketplaceOperationError({
        pluginID,
        operation: "permission",
        message: `Disable the plugin before revoking ${error.permission}.`,
      })
    case "MarketplaceLifecyclePermissionMissing":
      return new MarketplaceOperationError({
        pluginID,
        operation: "permission",
        message: `The plugin no longer has permission grants: ${error.permissions.join(", ")}. Grant them again.`,
      })
    case "MarketplaceLifecycleIllegal":
      return new MarketplaceOperationError({
        pluginID,
        operation: error.event,
        message: `The plugin is ${error.from} and cannot ${error.event} now.`,
      })
    case "MarketplaceSignatureDowngrade":
      return new MarketplaceOperationError({
        pluginID,
        operation: "update",
        message: `The package is version ${error.offered}, not newer than the installed ${error.current}.`,
      })
    case "MarketplaceInstallPublisherChanged":
    case "MarketplaceInstalledPublisherChanged":
      return new MarketplaceOperationError({
        pluginID,
        operation: "update",
        message: `The package names publisher ${error.offered}, but the installed plugin belongs to ${error.installed}.`,
      })
    case "MarketplaceInstalledLocked":
      return new MarketplaceOperationError({
        pluginID,
        operation: error.state,
        message: `The plugin is ${error.state}; finish or remove it first.`,
      })
    case "MarketplacePackageInvalid":
      return new InvalidRequestError({ message: error.message, kind: "marketplace", field: error.path })
    case "MarketplaceSignatureInvalid":
      return new InvalidRequestError({ message: error.message, kind: "marketplace" })
    case "MarketplaceInstallFailed":
      return new MarketplaceOperationError({ pluginID, operation: error.phase, message: error.message })
    case "MarketplaceMcpInactive":
    case "MarketplaceMcpUnsupportedTransport":
      return new MarketplaceOperationError({ pluginID, operation: "activate", message: error.message })
    default:
      return new MarketplaceOperationError({
        pluginID,
        message: `The marketplace operation failed: ${String((error as { _tag?: unknown })._tag ?? error)}`,
      })
  }
}

/** Decodes the base64 file map into package bytes; the package validator owns every limit. */
const decodePackage = (payload: PackagePayload) =>
  Effect.gen(function* () {
    const files = new Map<string, Uint8Array>()
    for (const [path, encoded] of Object.entries(payload.files)) {
      const decoded = yield* Effect.fromResult(Base64.decode(encoded)).pipe(
        Effect.mapError(
          () => new InvalidRequestError({ message: `File ${path} is not valid base64.`, kind: "marketplace", field: path }),
        ),
      )
      files.set(path, decoded)
    }
    return {
      manifest: payload.manifest,
      files,
      ...(payload.checksums ? { checksums: new Map(Object.entries(payload.checksums)) } : {}),
      ...(payload.signature ? { signature: payload.signature } : {}),
    }
  })

/** `marketplace.*` in the `server.experimental` group. */
export const makeMarketplace = Effect.gen(function* () {
  const status = (pluginID: Marketplace.ID) =>
    Effect.gen(function* () {
      const lifecycle = yield* MarketplaceLifecycle.Service
      const current = yield* lifecycle.status(pluginID)
      if (!current) return yield* notFound(pluginID)
      return { data: current }
    })

  const mutate = (pluginID: Marketplace.ID, operation: string) =>
    Effect.fn(`marketplace.${operation}`)(function* (
      action: (lifecycle: MarketplaceLifecycle.Interface) => Effect.Effect<unknown, MarketplaceLifecycle.Error>,
    ) {
      const lifecycle = yield* MarketplaceLifecycle.Service
      yield* action(lifecycle).pipe(Effect.catch((error) => Effect.fail(mapError(pluginID, error))))
      return yield* status(pluginID)
    })

  return {
    categories: () =>
      guard(
        Effect.gen(function* () {
          const registry = yield* MarketplaceRegistry.Service
          return yield* registry.categories()
        }),
      ),
    search: (query: Marketplace.Query) =>
      guard(
        Effect.gen(function* () {
          const registry = yield* MarketplaceRegistry.Service
          return yield* registry.search(query)
        }),
      ),
    details: (pluginID: Marketplace.ID) =>
      guard(
        Effect.gen(function* () {
          const registry = yield* MarketplaceRegistry.Service
          return (yield* registry.details(pluginID)) ?? null
        }),
      ),
    installed: () =>
      guard(
        Effect.gen(function* () {
          const installed = yield* MarketplaceInstalled.Service
          const lifecycle = yield* MarketplaceLifecycle.Service
          const records = yield* installed.list()
          const statuses = yield* Effect.forEach(records, (record) => lifecycle.status(record.id), {
            concurrency: 1,
          })
          return statuses.filter((entry) => entry !== undefined)
        }),
      ),
    status: (pluginID: Marketplace.ID) => guard(status(pluginID)),
    operation: (pluginID: Marketplace.ID) =>
      guard(
        Effect.gen(function* () {
          const lifecycle = yield* MarketplaceLifecycle.Service
          const current = yield* lifecycle.status(pluginID)
          if (!current) return yield* notFound(pluginID)
          return {
            data: {
              lifecycle: current.lifecycle,
              ...(current.operation ? { operation: current.operation } : {}),
            },
          }
        }),
      ),
    install: (payload: PackagePayload) =>
      guard(
        Effect.gen(function* () {
          const lifecycle = yield* MarketplaceLifecycle.Service
          const source = yield* decodePackage(payload)
          const record = yield* lifecycle
            .install({
              source,
              trust: {
                requireSignature: true,
                ...(payload.confirmPublisher ? { confirm: () => Effect.succeed(true) } : {}),
              },
              consent: () => Effect.succeed(payload.consent),
            })
            .pipe(Effect.catch((error) => Effect.fail(mapError((rawID(payload.manifest) ?? "unknown") as Marketplace.ID, error))))
          return yield* status(record.id)
        }),
      ),
    update: (pluginID: Marketplace.ID, payload: PackagePayload) =>
      guard(
        Effect.gen(function* () {
          if (rawID(payload.manifest) !== pluginID)
            return yield* new InvalidRequestError({
              message: "The package id does not match the plugin in the path.",
              kind: "marketplace",
              field: "manifest.id",
            })
          const lifecycle = yield* MarketplaceLifecycle.Service
          const source = yield* decodePackage(payload)
          yield* lifecycle
            .update({
              source,
              trust: {
                requireSignature: true,
                ...(payload.confirmPublisher ? { confirm: () => Effect.succeed(true) } : {}),
              },
              consent: () => Effect.succeed(payload.consent),
            })
            .pipe(Effect.catch((error) => Effect.fail(mapError(pluginID, error))))
          return yield* status(pluginID)
        }),
      ),
    enable: (pluginID: Marketplace.ID) =>
      guard(mutate(pluginID, "enable")((lifecycle) => lifecycle.enable(pluginID))),
    disable: (pluginID: Marketplace.ID) =>
      guard(mutate(pluginID, "disable")((lifecycle) => lifecycle.disable(pluginID))),
    uninstall: (pluginID: Marketplace.ID, credentials?: "keep" | "remove") =>
      guard(
        Effect.gen(function* () {
          const lifecycle = yield* MarketplaceLifecycle.Service
          if (!(yield* lifecycle.status(pluginID))) return yield* notFound(pluginID)
          yield* lifecycle
            .uninstall(pluginID, { ...(credentials ? { credentials } : {}) })
            .pipe(Effect.catch((error) => Effect.fail(mapError(pluginID, error))))
          return HttpApiSchema.NoContent.make()
        }),
      ),
    grant: (pluginID: Marketplace.ID, payload: PermissionPayload) =>
      guard(mutate(pluginID, "grant")((lifecycle) => lifecycle.grant(pluginID, payload.permission))),
    revoke: (pluginID: Marketplace.ID, permission: Marketplace.Permission) =>
      guard(mutate(pluginID, "revoke")((lifecycle) => lifecycle.revoke(pluginID, permission))),
    publishers: () =>
      guard(
        Effect.gen(function* () {
          const trust = yield* MarketplaceTrust.Service
          return yield* trust.list()
        }),
      ),
    trustPublisher: (payload: TrustPayload) =>
      guard(
        Effect.gen(function* () {
          const trust = yield* MarketplaceTrust.Service
          yield* trust
            .trust({
              publisherID: payload.publisherID,
              publisherName: payload.publisherName,
              keyID: payload.keyID,
              publicKey: payload.publicKey,
              source: "user",
              ...(payload.restore ? { restore: true } : {}),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.fail(
                  new MarketplaceTrustError({
                    publisher: payload.publisherID,
                    keyID: payload.keyID,
                    message:
                      error._tag === "MarketplaceTrustRevoked"
                        ? "The key is revoked; only an explicit administrative restore can bring it back."
                        : error.message,
                  }),
                ),
              ),
            )
          return yield* trust.list().pipe(
            Effect.map((keys) => keys.find((entry) => entry.keyID === payload.keyID)),
            Effect.flatMap((entry) =>
              entry
                ? Effect.succeed(entry)
                : Effect.fail(new MarketplaceTrustError({ publisher: payload.publisherID, message: "The key was not stored." })),
            ),
          )
        }),
      ),
    revokePublisher: (keyID: string) =>
      guard(
        Effect.gen(function* () {
          const trust = yield* MarketplaceTrust.Service
          yield* trust.revoke(keyID, { source: "user" })
          return HttpApiSchema.NoContent.make()
        }),
      ),
  }
})


/** `server.marketplace`: the lifecycle and trust API. */
export const MarketplaceHandler = HttpApiBuilder.group(Api, "server.marketplace", (handlers) =>
  Effect.gen(function* () {
    const marketplace = yield* makeMarketplace
    return handlers
      .handle("marketplace.categories", () => marketplace.categories())
      .handle("marketplace.search", (ctx) => marketplace.search(ctx.query))
      .handle("marketplace.details", (ctx) => marketplace.details(ctx.params.pluginID))
      .handle("marketplace.installed", () => marketplace.installed())
      .handle("marketplace.status", (ctx) => marketplace.status(ctx.params.pluginID))
      .handle("marketplace.operation", (ctx) => marketplace.operation(ctx.params.pluginID))
      .handle("marketplace.install", (ctx) => marketplace.install(ctx.payload))
      .handle("marketplace.update", (ctx) => marketplace.update(ctx.params.pluginID, ctx.payload))
      .handle("marketplace.enable", (ctx) => marketplace.enable(ctx.params.pluginID))
      .handle("marketplace.disable", (ctx) => marketplace.disable(ctx.params.pluginID))
      .handle("marketplace.uninstall", (ctx) => marketplace.uninstall(ctx.params.pluginID, ctx.query.credentials))
      .handle("marketplace.permission.grant", (ctx) => marketplace.grant(ctx.params.pluginID, ctx.payload))
      .handle("marketplace.permission.revoke", (ctx) => marketplace.revoke(ctx.params.pluginID, ctx.params.permission))
      .handle("marketplace.publishers", () => marketplace.publishers())
      .handle("marketplace.publisher.trust", (ctx) => marketplace.trustPublisher(ctx.payload))
      .handle("marketplace.publisher.revoke", (ctx) => marketplace.revokePublisher(ctx.params.keyID))
  }),
)
