import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Timestamps } from "../database/schema.sql.js"
import type { Marketplace } from "@opencode/schema/marketplace"

export const CategoryTable = sqliteTable("marketplace_category", {
  id: text().primaryKey(),
  name: text().notNull(),
  description: text(),
  position: integer().notNull().default(0),
  ...Timestamps,
})

// The cached catalog card. Searchable columns are denormalized from `summary` so search and
// category filters stay plain SQLite queries (no JSON functions, SQLite 3.39.4 compatible).
export const PluginTable = sqliteTable(
  "marketplace_plugin",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    description: text().notNull(),
    category: text().notNull(),
    publisher_id: text().notNull(),
    publisher_name: text().notNull(),
    publisher_verified: integer({ mode: "boolean" }).notNull().default(false),
    featured: integer({ mode: "boolean" }).notNull().default(false),
    summary: text({ mode: "json" }).$type<Marketplace.Summary>().notNull(),
    ...Timestamps,
  },
  (table) => [index("marketplace_plugin_category_idx").on(table.category)],
)

export const VersionTable = sqliteTable(
  "marketplace_version",
  {
    plugin_id: text().notNull(),
    version: text().notNull(),
    info: text({ mode: "json" }).$type<Marketplace.VersionInfo>().notNull(),
    ...Timestamps,
  },
  (table) => [primaryKey({ columns: [table.plugin_id, table.version] })],
)

// One row per installed plugin. `state` is the lifecycle state; `manifest` keeps the exact
// manifest the user consented to so an update can compare permissions against it. `active` is
// separate from `state`: enabled means the user wants the plugin on, active means its runtime
// capabilities actually initialized. `operation` journals an in-flight update so a restart can
// reconcile files and records instead of guessing.
export const InstalledTable = sqliteTable("marketplace_installed", {
  id: text().primaryKey(),
  version: text().notNull(),
  name: text().notNull(),
  publisher_id: text().notNull(),
  publisher_name: text().notNull(),
  state: text().$type<Marketplace.State>().notNull(),
  error: text(),
  permissions: text({ mode: "json" }).$type<ReadonlyArray<Marketplace.Permission>>().notNull(),
  manifest: text({ mode: "json" }).$type<Marketplace.Manifest>().notNull(),
  active: integer({ mode: "boolean" }).notNull().default(false),
  /** The publisher key that signed the installed package, when it was signed. */
  key_id: text(),
  /** "updating" while an update is in flight; null when idle. */
  operation: text(),
  operation_from: text(),
  operation_target: text(),
  /** The credential cleanup policy an uninstall must follow if it is interrupted. */
  operation_credentials: text().$type<"keep" | "remove">(),
  ...Timestamps,
})

// The permissions the user granted, for the version they granted them at.
export const PermissionTable = sqliteTable(
  "marketplace_permission",
  {
    plugin_id: text().notNull(),
    permission: text().$type<Marketplace.Permission>().notNull(),
    version: text().notNull(),
    ...Timestamps,
  },
  (table) => [primaryKey({ columns: [table.plugin_id, table.permission] })],
)

// Publisher trust survives restarts. A rotated key is a new row for the same publisher id; a
// revoked key keeps its row so the verifier rejects it instead of treating it as unknown.
export const PublisherKeyTable = sqliteTable(
  "marketplace_publisher_key",
  {
    key_id: text().primaryKey(),
    publisher_id: text().notNull(),
    publisher_name: text().notNull(),
    public_key: text().notNull(),
    fingerprint: text().notNull(),
    status: text().$type<"trusted" | "revoked">().notNull(),
    source: text().$type<"user" | "marketplace" | "admin">().notNull(),
    time_revoked: integer(),
    ...Timestamps,
  },
  (table) => [index("marketplace_publisher_key_publisher_idx").on(table.publisher_id)],
)

export const AuditTable = sqliteTable(
  "marketplace_audit",
  {
    id: text().primaryKey(),
    plugin_id: text().notNull(),
    action: text().notNull(),
    detail: text({ mode: "json" }),
    ...Timestamps,
  },
  (table) => [index("marketplace_audit_plugin_idx").on(table.plugin_id)],
)

// An immutable published package version. `hash` is the SHA-256 of the archive, so the same
// bytes always have the same identity; (plugin_id, version) is unique so a version is never
// silently replaced. Withdrawal and revocation only change `status`, keeping the row's history.
export const PackageTable = sqliteTable(
  "marketplace_package",
  {
    hash: text().primaryKey(),
    plugin_id: text().notNull(),
    version: text().notNull(),
    publisher_id: text().notNull(),
    publisher_name: text().notNull(),
    key_id: text().notNull(),
    public_key: text(),
    signature: text().notNull(),
    manifest: text({ mode: "json" }).$type<Marketplace.Manifest>().notNull(),
    size: integer().notNull(),
    channel: text().$type<"stable" | "beta" | "dev">().notNull().default("stable"),
    status: text().$type<"published" | "withdrawn" | "revoked">().notNull().default("published"),
    notes: text(),
    time_withdrawn: integer(),
    ...Timestamps,
  },
  (table) => [
    uniqueIndex("marketplace_package_version_idx").on(table.plugin_id, table.version),
    index("marketplace_package_plugin_idx").on(table.plugin_id),
  ],
)
