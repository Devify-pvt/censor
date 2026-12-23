import { Marketplace } from "@opencode/schema/marketplace"
import { Context, Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, OpenApi } from "effect/http-api"
import {
  InvalidRequestError,
  MarketplaceConfirmationRequiredError,
  MarketplaceNotFoundError,
  MarketplaceOperationError,
  MarketplaceTrustError,
  ServiceUnavailableError,
} from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const EXPERIMENTAL =
  "Experimental: may change without compatibility guarantees. Requires the plugin_marketplace flag."
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.marketplace.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    // The routes share the `server.experimental` group with the persistent PTY prototype; tag them on their own.
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const SearchQuery = Schema.Struct({
  ...LocationQuery.fields,
  ...Marketplace.Query.fields,
}).annotate({ identifier: "Marketplace.SearchQuery" })
export type SearchQuery = typeof SearchQuery.Type

export const PackagePayload = Schema.Struct({
  manifest: Schema.Unknown,
  /** Package-relative path to base64 contents. Limits are enforced by the package validator. */
  files: Schema.Record(Schema.String, Schema.String),
  checksums: Schema.Record(Schema.String, Schema.String).pipe(Schema.optional),
  signature: Marketplace.Signature.pipe(Schema.optional),
  /** The user accepted the manifest's permissions. */
  consent: Schema.Boolean,
  /**
   * The user confirmed an unknown publisher key. It never overrides a revoked key, and the key is
   * persisted only if its signature verifies.
   */
  confirmPublisher: Schema.Boolean.pipe(Schema.optional),
}).annotate({ identifier: "Marketplace.PackagePayload" })
export type PackagePayload = typeof PackagePayload.Type

export const TrustPayload = Schema.Struct({
  publisherID: Schema.String,
  publisherName: Schema.String,
  /** The publisher's key id; one id names one publisher's one key. */
  keyID: Schema.String,
  /** Ed25519 public key, SPKI PEM or base64 SPKI DER. */
  publicKey: Schema.String,
  /** Explicit administrative restoration of a revoked key; audited. */
  restore: Schema.Boolean.pipe(Schema.optional),
}).annotate({ identifier: "Marketplace.TrustPayload" })
export type TrustPayload = typeof TrustPayload.Type

export const UninstallQuery = Schema.Struct({
  ...LocationQuery.fields,
  /** `remove` (default) deletes stored credentials; `keep` leaves them for a reinstall. */
  credentials: Schema.Literals(["keep", "remove"]).pipe(Schema.optional),
}).annotate({ identifier: "Marketplace.UninstallQuery" })
export type UninstallQuery = typeof UninstallQuery.Type

export const PermissionPayload = Schema.Struct({
  permission: Marketplace.Permission,
}).annotate({ identifier: "Marketplace.PermissionPayload" })
export type PermissionPayload = typeof PermissionPayload.Type

/** A package archive's content address. */
export const PackageHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).annotate({
  identifier: "Marketplace.PackageHash",
})

export const PublishPayload = Schema.Struct({
  /** Base64 signed package archive (format 1: plugin.json, signature.json and the files). */
  package: Schema.String,
  channel: Schema.Literals(["stable", "beta", "dev"]).pipe(Schema.optional),
  notes: Schema.String.pipe(Schema.optional),
}).annotate({ identifier: "Marketplace.PublishPayload" })
export type PublishPayload = typeof PublishPayload.Type

export const PackageInstallPayload = Schema.Struct({
  consent: Schema.Boolean,
  confirmPublisher: Schema.Boolean.pipe(Schema.optional),
}).annotate({ identifier: "Marketplace.PackageInstallPayload" })
export type PackageInstallPayload = typeof PackageInstallPayload.Type

export const PackageDownload = Schema.Struct({
  package: Schema.String,
  checksum: Schema.String,
  size: Schema.Int,
}).annotate({ identifier: "Marketplace.PackageDownload" })

const status = Schema.Struct({ data: Marketplace.Status })
const operation = Schema.Struct({
  data: Schema.Struct({
    lifecycle: Marketplace.Lifecycle,
    operation: Marketplace.Operation.pipe(Schema.optional),
  }),
})

const lifecycleErrors = [
  InvalidRequestError,
  MarketplaceNotFoundError,
  MarketplaceOperationError,
  MarketplaceTrustError,
  MarketplaceConfirmationRequiredError,
] as const

/** Lives in its own group so every route gets the Location middleware (flag, lifecycle, trust). */
export const MarketplaceEndpoints = [
  HttpApiEndpoint.get("marketplace.categories", "/api/experimental/marketplace/categories", {
    query: LocationQuery,
    success: Marketplace.Category.pipe(Schema.Array),
    error: ServiceUnavailableError,
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(annotations("categories", "List marketplace categories", "List the catalog's categories, in display order.")),
  HttpApiEndpoint.get("marketplace.search", "/api/experimental/marketplace/plugins", {
    query: SearchQuery,
    success: Marketplace.Summary.pipe(Schema.Array),
    error: ServiceUnavailableError,
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "search",
        "Search marketplace plugins",
        "Search the cached catalog by text and category. The catalog is refreshed in the background; a failed refresh keeps the cached copy.",
      ),
    ),
  HttpApiEndpoint.get("marketplace.details", "/api/experimental/marketplace/plugins/:pluginID", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    success: Schema.NullOr(Marketplace.Details),
    error: ServiceUnavailableError,
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("details", "Get marketplace plugin", "Read one catalog plugin with every released version, or null."),
    ),
  HttpApiEndpoint.get("marketplace.installed", "/api/experimental/marketplace/installed", {
    query: LocationQuery,
    success: Marketplace.Status.pipe(Schema.Array),
    error: ServiceUnavailableError,
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("installed", "List installed marketplace plugins", "List installed marketplace plugins with their lifecycle state."),
    ),
  HttpApiEndpoint.get("marketplace.status", "/api/experimental/marketplace/installed/:pluginID", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "status",
        "Get installed plugin",
        "Read one installed plugin's record, lifecycle (Installed, Enabled, Active, Failed, Updating, Uninstalling) and in-flight operation. Active is only reported when the runtime capabilities actually initialized.",
      ),
    ),
  HttpApiEndpoint.get("marketplace.operation", "/api/experimental/marketplace/installed/:pluginID/status", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    success: operation,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(annotations("operation", "Get lifecycle operation", "Poll the in-flight update or uninstall for one installed plugin.")),
  HttpApiEndpoint.post("marketplace.install", "/api/experimental/marketplace/install", {
    query: LocationQuery,
    payload: PackagePayload,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "install",
        "Install a marketplace plugin",
        "Validate the manifest and package, verify the publisher against persistent trust, apply the signature policy, obtain consent and confirmation, then install and activate transactionally. Never accepts a caller-supplied trusted-key list.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.update", "/api/experimental/marketplace/installed/:pluginID/update", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    payload: PackagePayload,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "update",
        "Update a marketplace plugin",
        "Verify the new package and publisher again, enforce publisher continuity and downgrade protection, keep the old version until the new one is active, and restore it on failure.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.enable", "/api/experimental/marketplace/installed/:pluginID/enable", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "enable",
        "Enable a marketplace plugin",
        "Re-check the installed signing key's trust and revocation, the existing permission grants, then activate the declared capabilities. Credentials are preserved.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.disable", "/api/experimental/marketplace/installed/:pluginID/disable", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "disable",
        "Disable a marketplace plugin",
        "Remove the plugin's runtime registrations while preserving its credentials and permission grants.",
      ),
    ),
  HttpApiEndpoint.delete("marketplace.uninstall", "/api/experimental/marketplace/installed/:pluginID", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: UninstallQuery,
    success: HttpApiSchema.NoContent,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "uninstall",
        "Uninstall a marketplace plugin",
        "Deactivate the plugin, apply the explicit credential cleanup policy, and remove its files and records. Audit history is preserved.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.permission.grant", "/api/experimental/marketplace/installed/:pluginID/permissions", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    payload: PermissionPayload,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "permissionGrant",
        "Grant a plugin permission",
        "Grant one permission the manifest declares. It takes effect on the next activation.",
      ),
    ),
  HttpApiEndpoint.delete(
    "marketplace.permission.revoke",
    "/api/experimental/marketplace/installed/:pluginID/permissions/:permission",
    {
      params: Schema.Struct({ pluginID: Marketplace.ID, permission: Marketplace.Permission }),
      query: LocationQuery,
      success: status,
      error: [...lifecycleErrors, ServiceUnavailableError],
    },
  )
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "permissionRevoke",
        "Revoke a plugin permission",
        "Revoke one permission grant. The plugin must be inactive first, so a running capability never keeps a permission the user removed.",
      ),
    ),
  HttpApiEndpoint.get("marketplace.publishers", "/api/experimental/marketplace/publishers", {
    query: LocationQuery,
    success: Marketplace.TrustKey.pipe(Schema.Array),
    error: [ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("publishers", "List trusted publishers", "List every publisher key with its status, revocation time and source."),
    ),
  HttpApiEndpoint.post("marketplace.publisher.trust", "/api/experimental/marketplace/publishers", {
    query: LocationQuery,
    payload: TrustPayload,
    success: Marketplace.TrustKey,
    error: [InvalidRequestError, MarketplaceTrustError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "publisherTrust",
        "Trust a publisher key",
        "Store or refresh a publisher key. A revoked key is refused unless an explicit administrative restore is requested, which is audited.",
      ),
    ),
  HttpApiEndpoint.delete("marketplace.publisher.revoke", "/api/experimental/marketplace/publishers/:keyID", {
    params: Schema.Struct({ keyID: Schema.String }),
    query: LocationQuery,
    success: HttpApiSchema.NoContent,
    error: [MarketplaceTrustError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("publisherRevoke", "Revoke a publisher key", "Revoke a key: it can never verify again, even with confirmation."),
    ),
  HttpApiEndpoint.get("marketplace.packages", "/api/experimental/marketplace/plugins/:pluginID/packages", {
    params: Schema.Struct({ pluginID: Marketplace.ID }),
    query: LocationQuery,
    success: Marketplace.PackageAvailability.pipe(Schema.Array),
    error: ServiceUnavailableError,
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "packages",
        "List published package versions",
        "List every published, withdrawn or revoked package version of a plugin with its checksum, size, channel and compatibility.",
      ),
    ),
  HttpApiEndpoint.get("marketplace.package", "/api/experimental/marketplace/packages/:hash", {
    params: Schema.Struct({ hash: PackageHash }),
    query: LocationQuery,
    success: Marketplace.PackageAvailability,
    error: [MarketplaceNotFoundError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(annotations("package", "Get package metadata", "Read one package version's metadata, status and compatibility.")),
  HttpApiEndpoint.get("marketplace.package.download", "/api/experimental/marketplace/packages/:hash/download", {
    params: Schema.Struct({ hash: PackageHash }),
    query: LocationQuery,
    success: Schema.Struct({ data: PackageDownload }),
    error: [MarketplaceNotFoundError, MarketplaceOperationError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "packageDownload",
        "Download a package",
        "Download a published package archive as base64 with its checksum. Withdrawn and revoked versions are refused. The caller must verify the checksum before handing it to the installer.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.package.publish", "/api/experimental/marketplace/packages", {
    query: LocationQuery,
    payload: PublishPayload,
    success: Marketplace.Package,
    error: [InvalidRequestError, MarketplaceOperationError, MarketplaceTrustError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "packagePublish",
        "Publish a package version",
        "Validate the signed archive, verify its Ed25519 signature against persistent publisher trust, and store it immutably. A version is never replaced; withdraw or revoke it instead.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.package.install", "/api/experimental/marketplace/packages/:hash/install", {
    params: Schema.Struct({ hash: PackageHash }),
    query: LocationQuery,
    payload: PackageInstallPayload,
    success: status,
    error: [...lifecycleErrors, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations(
        "packageInstall",
        "Install a published package",
        "Decode the stored archive and run the normal lifecycle install with mandatory signature verification, consent and the unknown-publisher confirmation boundary.",
      ),
    ),
  HttpApiEndpoint.post("marketplace.package.withdraw", "/api/experimental/marketplace/packages/:hash/withdraw", {
    params: Schema.Struct({ hash: PackageHash }),
    query: LocationQuery,
    success: HttpApiSchema.NoContent,
    error: [MarketplaceNotFoundError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("packageWithdraw", "Withdraw a package version", "Stop downloads while keeping the version's history and metadata."),
    ),
  HttpApiEndpoint.post("marketplace.package.revoke", "/api/experimental/marketplace/packages/:hash/revoke", {
    params: Schema.Struct({ hash: PackageHash }),
    query: LocationQuery,
    success: HttpApiSchema.NoContent,
    error: [MarketplaceNotFoundError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("packageRevoke", "Revoke a package version", "A stronger withdrawal: the version can never be downloaded again."),
    ),
] as const

/** `server.marketplace`: every route runs inside the request's Location. */
export const makeMarketplaceGroup = <LocationId extends HttpApiMiddleware.AnyId, LocationService>(
  locationMiddleware: Context.Key<LocationId, LocationService>,
) =>
  HttpApiGroup.make("server.marketplace")
    .add(...MarketplaceEndpoints)
    .middleware(locationMiddleware)
