export * as Marketplace from "./marketplace.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { optional } from "./schema.js"

/** A marketplace plugin identifier, reverse-DNS style, e.g. `devify.google-workspace`. */
export const ID = Schema.String.pipe(Schema.brand("Marketplace.ID"), Schema.annotate({ identifier: "Marketplace.ID" }))
export type ID = typeof ID.Type

/** A capability-local identifier, e.g. an MCP server or skill id inside a plugin. */
export const CapabilityID = Schema.String.pipe(
  Schema.brand("Marketplace.CapabilityID"),
  Schema.annotate({ identifier: "Marketplace.CapabilityID" }),
)
export type CapabilityID = typeof CapabilityID.Type

/** A semantic version string. The manifest validator checks it with a strict semver parser. */
export const Version = Schema.String.pipe(
  Schema.brand("Marketplace.Version"),
  Schema.annotate({ identifier: "Marketplace.Version" }),
)
export type Version = typeof Version.Type

/**
 * Categories are marketplace data, never a closed UI list: the catalog serves them and the client
 * renders whatever it receives. The schema keeps the id opaque so adding a category needs no release.
 */
export const CategoryID = Schema.String.pipe(
  Schema.brand("Marketplace.CategoryID"),
  Schema.annotate({ identifier: "Marketplace.CategoryID" }),
)
export type CategoryID = typeof CategoryID.Type

export const Platform = Schema.Literals(["windows", "macos", "linux", "wasm"]).annotate({
  identifier: "Marketplace.Platform",
})
export type Platform = typeof Platform.Type

/** Every capability a plugin can request, and the permission that must be granted for it. */
export const Permission = Schema.Literals([
  "mcp.connect",
  "skills.use",
  "agents.use",
  "rules.use",
  "hooks.use",
  "secrets.use",
]).annotate({ identifier: "Marketplace.Permission" })
export type Permission = typeof Permission.Type

export interface Publisher extends Schema.Schema.Type<typeof Publisher> {}
export const Publisher = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** Set by the marketplace after publisher verification, never by the manifest author. */
  verified: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Marketplace.Publisher" })

export interface Authentication extends Schema.Schema.Type<typeof Authentication> {}
export const Authentication = Schema.Struct({
  id: CapabilityID,
  type: Schema.Literals(["oauth", "api-key", "none"]),
  label: Schema.String,
  /** OAuth scopes the user consents to. Google scopes are discovered at runtime, never required here. */
  scopes: Schema.Array(Schema.String).pipe(optional),
  /** Header an API key is sent in, e.g. `Authorization`. */
  header: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.Authentication" })

const HttpTransport = Schema.Struct({
  type: Schema.tag("http"),
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
})
const SseTransport = Schema.Struct({
  type: Schema.tag("sse"),
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
})
const StdioTransport = Schema.Struct({
  type: Schema.tag("stdio"),
  command: Schema.Array(Schema.String),
  environment: Schema.Record(Schema.String, Schema.String).pipe(optional),
})

export const McpTransport = Schema.Union([HttpTransport, SseTransport, StdioTransport]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Marketplace.McpTransport" }),
)
export type McpTransport = Schema.Schema.Type<typeof McpTransport>

export interface McpServer extends Schema.Schema.Type<typeof McpServer> {}
export const McpServer = Schema.Struct({
  id: CapabilityID,
  name: Schema.String,
  transport: McpTransport,
  /** Authentication requirement id from `authentication`, when the server needs a credential. */
  auth: CapabilityID.pipe(optional),
  /** Tool names the plugin can expose. Omitted means every tool the server publishes. */
  tools: Schema.Array(Schema.String).pipe(optional),
}).annotate({ identifier: "Marketplace.McpServer" })

export interface SkillContribution extends Schema.Schema.Type<typeof SkillContribution> {}
export const SkillContribution = Schema.Struct({
  id: CapabilityID,
  name: Schema.String,
  description: Schema.String.pipe(optional),
  /** Package-relative directory containing `SKILL.md`. */
  path: Schema.String,
}).annotate({ identifier: "Marketplace.SkillContribution" })

export interface AgentContribution extends Schema.Schema.Type<typeof AgentContribution> {}
export const AgentContribution = Schema.Struct({
  id: CapabilityID,
  name: Schema.String,
  description: Schema.String.pipe(optional),
  /** Third-party plugins can never register a primary agent. */
  mode: Schema.Literals(["subagent", "all"]),
  /** Package-relative markdown file with the agent's instructions. */
  instructions: Schema.String,
  /** Tool patterns the agent may use. Intersected with the plugin's own grants. */
  tools: Schema.Array(Schema.String).pipe(optional),
  model: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.AgentContribution" })

export interface RuleContribution extends Schema.Schema.Type<typeof RuleContribution> {}
export const RuleContribution = Schema.Struct({
  id: CapabilityID,
  scope: Schema.Literals(["global", "project", "language", "file"]),
  language: Schema.String.pipe(optional),
  glob: Schema.String.pipe(optional),
  /** Higher priority rules are applied later, so they win on conflict. */
  priority: Schema.Int,
  /** Package-relative markdown file with the rule text. */
  path: Schema.String,
}).annotate({ identifier: "Marketplace.RuleContribution" })

export const HookEvent = Schema.Literals([
  "before_agent",
  "after_agent",
  "before_tool",
  "after_tool",
  "before_file_modification",
  "after_file_modification",
]).annotate({ identifier: "Marketplace.HookEvent" })
export type HookEvent = typeof HookEvent.Type

/**
 * Hooks are declarative. A plugin never runs code inside Censor: it can inject text, force an
 * approval, deny an action, or write an audit record, and each action is bounded by the host.
 */
export const HookAction = Schema.Literals(["inject_instructions", "require_approval", "deny", "emit_audit_event"]).annotate({
  identifier: "Marketplace.HookAction",
})
export type HookAction = typeof HookAction.Type

export interface HookContribution extends Schema.Schema.Type<typeof HookContribution> {}
export const HookContribution = Schema.Struct({
  id: CapabilityID,
  event: HookEvent,
  action: HookAction,
  /** Tool patterns the hook applies to, for tool and file events. */
  tools: Schema.Array(Schema.String).pipe(optional),
  /** Package-relative markdown or JSON file holding the payload the action uses. */
  payload: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.HookContribution" })

export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}
export const Capabilities = Schema.Struct({
  mcp: Schema.Array(McpServer).pipe(optional),
  skills: Schema.Array(SkillContribution).pipe(optional),
  agents: Schema.Array(AgentContribution).pipe(optional),
  rules: Schema.Array(RuleContribution).pipe(optional),
  hooks: Schema.Array(HookContribution).pipe(optional),
}).annotate({ identifier: "Marketplace.Capabilities" })

export interface Dependency extends Schema.Schema.Type<typeof Dependency> {}
export const Dependency = Schema.Struct({
  id: ID,
  version: Version,
}).annotate({ identifier: "Marketplace.Dependency" })

export interface Documentation extends Schema.Schema.Type<typeof Documentation> {}
export const Documentation = Schema.Struct({
  homepage: Schema.String.pipe(optional),
  readme: Schema.String.pipe(optional),
  changelog: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.Documentation" })

export interface Release extends Schema.Schema.Type<typeof Release> {}
export const Release = Schema.Struct({
  channel: Schema.Literals(["stable", "beta", "dev"]).pipe(optional),
  publishedAt: Schema.String.pipe(optional),
  notes: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.Release" })

/**
 * The `plugin.json` manifest format. `manifestVersion` gates incompatible evolutions: a newer
 * Censor rejects manifests it does not understand instead of guessing.
 */
export interface Manifest extends Schema.Schema.Type<typeof Manifest> {}
export const Manifest = Schema.Struct({
  manifestVersion: Schema.Literal(1),
  id: ID,
  name: Schema.String,
  description: Schema.String,
  version: Version,
  author: Schema.String,
  publisher: Publisher,
  /** Package-relative image path. */
  logo: Schema.String,
  category: CategoryID,
  tags: Schema.Array(Schema.String).pipe(optional),
  minCensorVersion: Version,
  platforms: Schema.Array(Platform),
  capabilities: Capabilities,
  authentication: Schema.Array(Authentication).pipe(optional),
  permissions: Schema.Array(Permission),
  dependencies: Schema.Array(Dependency).pipe(optional),
  documentation: Documentation.pipe(optional),
  release: Release.pipe(optional),
}).annotate({ identifier: "Marketplace.Manifest" })

/** One catalog category. Categories are served by the marketplace, never compiled into the UI. */
export interface Category extends Schema.Schema.Type<typeof Category> {}
export const Category = Schema.Struct({
  id: CategoryID,
  name: Schema.String,
  description: Schema.String.pipe(optional),
  order: Schema.Int,
}).annotate({ identifier: "Marketplace.Category" })

/** One released version of a catalog plugin. */
export interface VersionInfo extends Schema.Schema.Type<typeof VersionInfo> {}
export const VersionInfo = Schema.Struct({
  version: Version,
  minCensorVersion: Version,
  platforms: Schema.Array(Platform),
  permissions: Schema.Array(Permission),
  /** SHA-256 of the package, lowercase hex. */
  checksum: Schema.String.pipe(optional),
  /** Where the signed package is served from; separate from the catalog metadata. */
  downloadUrl: Schema.String.pipe(optional),
  changelog: Schema.String.pipe(optional),
  publishedAt: Schema.Number.pipe(optional),
}).annotate({ identifier: "Marketplace.VersionInfo" })

/** A catalog card: the plugin plus its latest compatible version. */
export interface Summary extends Schema.Schema.Type<typeof Summary> {}
export const Summary = Schema.Struct({
  id: ID,
  name: Schema.String,
  description: Schema.String,
  logo: Schema.String.pipe(optional),
  category: CategoryID,
  publisher: Publisher,
  tags: Schema.Array(Schema.String).pipe(optional),
  featured: Schema.Boolean.pipe(optional),
  rating: Schema.Number.pipe(optional),
  latest: VersionInfo,
}).annotate({ identifier: "Marketplace.Summary" })

/** A plugin's detail page: the card plus every released version and its documentation. */
export interface Details extends Schema.Schema.Type<typeof Details> {}
export const Details = Schema.Struct({
  plugin: Summary,
  versions: Schema.Array(VersionInfo),
  documentation: Documentation.pipe(optional),
}).annotate({ identifier: "Marketplace.Details" })

/** A catalog search request. */
export interface Query extends Schema.Schema.Type<typeof Query> {}
export const Query = Schema.Struct({
  query: Schema.String.pipe(optional),
  category: CategoryID.pipe(optional),
  limit: Schema.Int.pipe(optional),
}).annotate({ identifier: "Marketplace.Query" })

/**
 * An installed plugin's lifecycle. Every variant carries only the data valid in it; a failed
 * plugin keeps the error that explains it, and an uninstall in progress is recovered on restart.
 */
export const State = Schema.Literals(["enabled", "disabled", "failed", "uninstalling"]).annotate({
  identifier: "Marketplace.State",
})
export type State = typeof State.Type

export interface Installed extends Schema.Schema.Type<typeof Installed> {}
export const Installed = Schema.Struct({
  id: ID,
  version: Version,
  name: Schema.String,
  publisher: Publisher,
  state: State,
  error: Schema.String.pipe(optional),
  /** Runtime capabilities are initialized. Enabled and active are deliberately different. */
  active: Schema.Boolean.pipe(optional),
  permissions: Schema.Array(Permission),
  timeInstalled: Schema.Number,
  timeUpdated: Schema.Number,
}).annotate({ identifier: "Marketplace.Installed" })

/** The explicit lifecycle of an installed plugin, derived from its record and operation journal. */
export const Lifecycle = Schema.Literals([
  "Installed",
  "Enabled",
  "Active",
  "Failed",
  "Updating",
  "Uninstalling",
]).annotate({ identifier: "Marketplace.Lifecycle" })
export type Lifecycle = typeof Lifecycle.Type

/** An in-flight update or uninstall, as the journal recorded it. */
export interface Operation extends Schema.Schema.Type<typeof Operation> {}
export const Operation = Schema.Struct({
  kind: Schema.String,
  from: Version.pipe(optional),
  target: Version.pipe(optional),
  /** The credential cleanup policy an interrupted uninstall follows. */
  credentials: Schema.Literals(["keep", "remove"]).pipe(optional),
}).annotate({ identifier: "Marketplace.Operation" })

/** One installed plugin with its lifecycle and in-flight operation. */
export interface Status extends Schema.Schema.Type<typeof Status> {}
export const Status = Schema.Struct({
  plugin: Installed,
  lifecycle: Lifecycle,
  operation: Operation.pipe(optional),
}).annotate({ identifier: "Marketplace.Status" })

/** A publisher key the verifier may accept. A revoked key stays listed so it is rejected, not unknown. */
export interface SignatureKey extends Schema.Schema.Type<typeof SignatureKey> {}
export const SignatureKey = Schema.Struct({
  publisher: Schema.String,
  keyID: Schema.String,
  /** Ed25519 public key, SPKI PEM or base64 SPKI DER. */
  publicKey: Schema.String,
  revoked: Schema.Number.pipe(optional),
}).annotate({ identifier: "Marketplace.SignatureKey" })

/** A publisher's Ed25519 signature over the canonical manifest and file hashes. */
export interface Signature extends Schema.Schema.Type<typeof Signature> {}
export const Signature = Schema.Struct({
  publisher: Schema.String,
  keyID: Schema.String,
  /**
   * The publisher's public key. Only used when the trust store has no key for this id, and only
   * persisted after the user confirms it; a stored key always wins.
   */
  publicKey: Schema.String.pipe(optional),
  signature: Schema.String,
}).annotate({ identifier: "Marketplace.Signature" })

/**
 * A publisher signing key as Censor stores it. A revoked key stays stored (and stays in the
 * verifier's key list, so it is rejected rather than treated as unknown).
 */
export interface TrustKey extends Schema.Schema.Type<typeof TrustKey> {}
export const TrustKey = Schema.Struct({
  publisherID: Schema.String,
  publisherName: Schema.String,
  keyID: Schema.String,
  publicKey: Schema.String,
  /** SHA-256 of the public key bytes, lowercase hex. */
  fingerprint: Schema.String,
  status: Schema.Literals(["trusted", "revoked"]),
  /** Who made the decision: an explicit user action, the marketplace, or an administrator. */
  source: Schema.Literals(["user", "marketplace", "admin"]),
  timeCreated: Schema.Number,
  timeRevoked: Schema.Number.pipe(optional),
  timeUpdated: Schema.Number,
}).annotate({ identifier: "Marketplace.TrustKey" })

/**
 * One immutable published package version. `hash` is the SHA-256 of the archive bytes, and a
 * plugin version can never be republished with different contents. Withdrawn and revoked rows
 * stay for history; they are only reported, never downloadable.
 */
export interface Package extends Schema.Schema.Type<typeof Package> {}
export const Package = Schema.Struct({
  hash: Schema.String,
  pluginID: ID,
  version: Version,
  publisher: Publisher,
  keyID: Schema.String,
  /** Archive size in bytes. */
  size: Schema.Int,
  channel: Schema.Literals(["stable", "beta", "dev"]),
  status: Schema.Literals(["published", "withdrawn", "revoked"]),
  permissions: Schema.Array(Permission),
  minCensorVersion: Version,
  platforms: Schema.Array(Platform),
  timePublished: Schema.Number,
  timeWithdrawn: Schema.Number.pipe(optional),
  notes: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.Package" })

/** A package plus whether this Censor build and platform can run it. */
export interface PackageAvailability extends Schema.Schema.Type<typeof PackageAvailability> {}
export const PackageAvailability = Schema.Struct({
  package: Package,
  compatible: Schema.Boolean,
  /** Why it is incompatible; empty when compatible. */
  reasons: Schema.Array(Schema.String),
  /** A short-lived URL to the archive through the authenticated API. */
  downloadURL: Schema.String,
}).annotate({ identifier: "Marketplace.PackageAvailability" })

const InstalledEvent = ephemeral({
  type: "marketplace.installed",
  schema: { id: ID, version: Version },
})
const UpdatedEvent = ephemeral({
  type: "marketplace.updated",
  schema: { id: ID, state: State },
})
const RemovedEvent = ephemeral({
  type: "marketplace.removed",
  schema: { id: ID },
})
export const Event = {
  Installed: InstalledEvent,
  Updated: UpdatedEvent,
  Removed: RemovedEvent,
  Definitions: inventory(InstalledEvent, UpdatedEvent, RemovedEvent),
}
