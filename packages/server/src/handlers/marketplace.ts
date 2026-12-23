import { Flag } from "@opencode/core/flag"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { MarketplaceLifecycle } from "@opencode/core/marketplace/lifecycle"
import { MarketplacePackage } from "@opencode/core/marketplace/package"
import { MarketplacePackageFile } from "@opencode/core/marketplace/package-file"
import { MarketplacePublish } from "@opencode/core/marketplace/publish"
import { MarketplaceRegistry } from "@opencode/core/marketplace/registry"
import { MarketplaceStore } from "@opencode/core/marketplace/store"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import {
  InvalidRequestError,
  MarketplaceConfirmationRequiredError,
  MarketplaceNotFoundError,
  MarketplaceOperationError,
  MarketplaceTrustError,
  ServiceUnavailableError,
} from "@opencode/protocol/errors"
import type {
  PackageInstallPayload,
  PackagePayload,
  PermissionPayload,
  PublishPayload,
  TrustPayload,
} from "@opencode/protocol/groups/marketplace"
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
      const decoded = yield* decodeField(encoded, path)
      files.set(path, decoded)
    }
    return {
      manifest: payload.manifest,
      files,
      ...(payload.checksums ? { checksums: new Map(Object.entries(payload.checksums)) } : {}),
      ...(payload.signature ? { signature: payload.signature } : {}),
    }
  })

const decodeField = (value: string, field: string) =>
  Effect.fromResult(Base64.decode(value)).pipe(
    Effect.mapError(
      () => new InvalidRequestError({ message: `Invalid base64 in ${field}.`, kind: "marketplace", field }),
    ),
  )

/** The catalog card for a stored package, with this build's compatibility verdict. */
const availability = (entry: Marketplace.Package, version: string): Marketplace.PackageAvailability => ({
  package: entry,
  ...MarketplacePackage.compatible(entry, { version, platform: MarketplacePackage.hostPlatform }),
  downloadURL: `/api/experimental/marketplace/packages/${entry.hash}/download`,
})

const packageFileError = (error: MarketplacePackageFile.Invalid) =>
  new InvalidRequestError({ message: error.message, kind: "marketplace", field: error.path })

const publishError = (error: MarketplacePublish.Error) => {
  switch (error._tag) {
    case "MarketplacePackageFileInvalid":
      return packageFileError(error)
    case "MarketplacePackageInvalid":
      return new InvalidRequestError({ message: error.message, kind: "marketplace", field: error.path })
    case "MarketplaceSignatureUntrusted":
    case "MarketplaceSignatureRevoked":
      return new MarketplaceTrustError({
        publisher: error.publisher,
        keyID: error.keyID,
        message: "The publisher key is not trusted, or it is revoked.",
      })
    case "MarketplaceSignatureInvalid":
      return new InvalidRequestError({ message: error.message, kind: "marketplace" })
    case "MarketplaceStoreConflict":
      return new MarketplaceOperationError({
        pluginID: error.pluginID,
        operation: "publish",
        message: error.message,
      })
    default:
      return new MarketplaceOperationError({
        pluginID: "unknown",
        operation: "publish",
        message: String((error as { message?: string }).message ?? error),
      })
  }
}

const packageNotFound = (hash: string) =>
  new MarketplaceNotFoundError({ pluginID: hash, message: `Package not found: ${hash}` })

/** Withdrawal and revocation keep the row; only its status moves. */
const movePackage = (hash: string, action: "withdraw" | "revoke") =>
  Effect.gen(function* () {
    const store = yield* MarketplaceStore.Service
    if (!(yield* store.metadata(hash))) return yield* packageNotFound(hash)
    if (action === "withdraw") yield* store.withdraw(hash)
    else yield* store.revoke(hash)
    return HttpApiSchema.NoContent.make()
  })

/** `marketplace.*` in the `server.marketplace` group. */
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

  // The catalog is a cache of the remote marketplace: refresh first (the TTL and a failed
  // refresh both keep the cached copy), so the desktop is never served an empty first run.
  // The request's config is the documented source of the catalog URL and its freshness.
  const catalog = <A, E>(use: (registry: MarketplaceRegistry.Interface) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const registry = yield* MarketplaceRegistry.Service
      const config = yield* Config.Service
      const marketplace = Config.latest(yield* config.entries(), "marketplace")
      yield* registry.refresh({
        ...(marketplace?.url === undefined ? {} : { url: marketplace.url }),
        ...(marketplace?.ttl === undefined ? {} : { ttl: marketplace.ttl }),
      })
      return yield* use(registry)
    })

  return {
    categories: () => guard(catalog((registry) => registry.categories())),
    search: (query: Marketplace.Query) => guard(catalog((registry) => registry.search(query))),
    details: (pluginID: Marketplace.ID) =>
      guard(catalog((registry) => Effect.map(registry.details(pluginID), (entry) => entry ?? null))),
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
    packages: (pluginID: Marketplace.ID) =>
      guard(
        Effect.gen(function* () {
          const store = yield* MarketplaceStore.Service
          const app = yield* App.Service
          const versions = yield* store.versions(pluginID)
          return versions.map((entry) => availability(entry, app.version))
        }),
      ),
    packageMetadata: (hash: string) =>
      guard(
        Effect.gen(function* () {
          const store = yield* MarketplaceStore.Service
          const app = yield* App.Service
          const entry = yield* store.metadata(hash)
          if (!entry) return yield* packageNotFound(hash)
          return availability(entry, app.version)
        }),
      ),
    packageDownload: (hash: string) =>
      guard(
        Effect.gen(function* () {
          const store = yield* MarketplaceStore.Service
          const bytes = yield* store.archive(hash).pipe(
            Effect.catchTag("MarketplaceStoreGone", (error) =>
              Effect.fail(new MarketplaceOperationError({ pluginID: hash, operation: "download", message: error.message })),
            ),
          )
          if (!bytes) return yield* packageNotFound(hash)
          return { data: { package: Base64.encode(bytes), checksum: hash, size: bytes.byteLength } }
        }),
      ),
    publishPackage: (payload: PublishPayload) =>
      guard(
        Effect.gen(function* () {
          const bytes = yield* decodeField(payload.package, "package")
          const publish = yield* MarketplacePublish.Service
          return yield* publish
            .publish({
              archive: bytes,
              ...(payload.channel ? { channel: payload.channel } : {}),
              ...(payload.notes ? { notes: payload.notes } : {}),
            })
            .pipe(Effect.catch((error) => Effect.fail(publishError(error))))
        }),
      ),
    installPackage: (hash: string, payload: PackageInstallPayload) =>
      guard(
        Effect.gen(function* () {
          const store = yield* MarketplaceStore.Service
          const bytes = yield* store.archive(hash).pipe(
            Effect.catchTag("MarketplaceStoreGone", (error) =>
              Effect.fail(new MarketplaceOperationError({ pluginID: hash, operation: "install", message: error.message })),
            ),
          )
          if (!bytes) return yield* packageNotFound(hash)
          const decoded = yield* MarketplacePackageFile
            .decode(bytes)
            .pipe(Effect.catch((error) => Effect.fail(packageFileError(error))))
          const lifecycle = yield* MarketplaceLifecycle.Service
          const record = yield* lifecycle
            .install({
              source: decoded.source,
              trust: {
                requireSignature: true,
                ...(payload.confirmPublisher ? { confirm: () => Effect.succeed(true) } : {}),
              },
              consent: () => Effect.succeed(payload.consent),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.fail(mapError((rawID(decoded.source.manifest) ?? "unknown") as Marketplace.ID, error)),
              ),
            )
          return yield* status(record.id)
        }),
      ),
    withdrawPackage: (hash: string) => guard(movePackage(hash, "withdraw")),
    revokePackage: (hash: string) => guard(movePackage(hash, "revoke")),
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
      .handle("marketplace.packages", (ctx) => marketplace.packages(ctx.params.pluginID))
      .handle("marketplace.package", (ctx) => marketplace.packageMetadata(ctx.params.hash))
      .handle("marketplace.package.download", (ctx) => marketplace.packageDownload(ctx.params.hash))
      .handle("marketplace.package.publish", (ctx) => marketplace.publishPackage(ctx.payload))
      .handle("marketplace.package.install", (ctx) => marketplace.installPackage(ctx.params.hash, ctx.payload))
      .handle("marketplace.package.withdraw", (ctx) => marketplace.withdrawPackage(ctx.params.hash))
      .handle("marketplace.package.revoke", (ctx) => marketplace.revokePackage(ctx.params.hash))
  }),
)
