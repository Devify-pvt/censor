import { Integration } from "@opencode/schema/integration"
import { Marketplace } from "@opencode/schema/marketplace"
import { ServerConfig } from "@opencode/schema/mcp"
import type { Schema as SchemaTypes } from "effect"
import { Context, Effect, Exit, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Credential } from "../../credential.js"
import { Mcp } from "../../mcp/index.js"
import { MarketplaceInstalled } from "../installed.js"

/**
 * One marketplace plugin's MCP servers on the existing MCP service. Servers are registered under a
 * plugin-scoped name, so two plugins never share a connection, a tool namespace, or an OAuth
 * integration (MCP keys its integration on the server name and URL). Nothing connects until the
 * agent or the UI asks for the server's tools, which is MCP's own lazy behavior.
 */
export namespace MarketplaceMcp {
  export class Inactive extends Schema.TaggedError<Inactive>()("MarketplaceMcpInactive", {
    id: Schema.String,
    message: Schema.String,
  }) {}

  /**
   * A declared transport Censor cannot speak. The MCP service supports stdio, Streamable HTTP and
   * attached WebSockets; legacy SSE is not implemented, and is never silently dialed as HTTP.
   */
  export class Unsupported extends Schema.TaggedError<Unsupported>()("MarketplaceMcpUnsupportedTransport", {
    id: Schema.String,
    server: Schema.String,
    transport: Schema.String,
    message: Schema.String,
  }) {}

  export interface Interface {
    /**
     * Registers the plugin's MCP servers. Refused with `Inactive` when the plugin is not installed
     * and enabled, when the user has not granted `mcp.connect`, or when a declared API key is missing.
     * Registering twice is a no-op. A failure registers nothing: every server added by this call is
     * removed again before the error is returned.
     */
    readonly activate: (id: Marketplace.ID) => Effect.Effect<ReadonlyArray<string>, Inactive | Unsupported>
    /**
     * Removes the plugin's servers from the MCP service, keeping its stored credentials. This is
     * what an ordinary disable does: disabling never signs the user out.
     */
    readonly deactivate: (id: Marketplace.ID) => Effect.Effect<void>
    /**
     * Removes the plugin's servers and its stored credentials. Only an explicit uninstall (or an
     * explicit sign-out) runs this; the caller chooses the credential cleanup policy.
     */
    readonly purge: (id: Marketplace.ID) => Effect.Effect<void>
    /** Stores the credential an authentication requirement declared. */
    readonly authenticate: (id: Marketplace.ID, auth: string, value: Credential.Value) => Effect.Effect<void, Inactive>
    /** The MCP server names this plugin declares. */
    readonly servers: (id: Marketplace.ID) => Effect.Effect<ReadonlyArray<string>>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceMcp") {}

  /** A plugin-scoped MCP server name: stable, lowercase, and never equal to a user's own server. */
  export const serverName = (plugin: string, server: string) =>
    `plugin_${sanitize(plugin)}_${sanitize(server)}` as Mcp.ServerName

  /** The integration that holds this plugin's credentials for one authentication requirement. */
  export const integrationID = (plugin: string, auth: string) =>
    `marketplace_${sanitize(plugin)}_${sanitize(auth)}` as Integration.ID

  const sanitize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")

  const decodeConfig = Schema.decodeUnknownSync(ServerConfig)

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const mcp = yield* Mcp.Service
      const credentials = yield* Credential.Service
      const installed = yield* MarketplaceInstalled.Service
      // Names this process registered, per plugin. MCP registrations are runtime-only, so this
      // map has the same lifetime as they do; it is what lets a rollback remove exactly the
      // servers an earlier activation added, without guessing from name prefixes.
      const owned = new Map<Marketplace.ID, Set<string>>()

      const context = (id: Marketplace.ID) =>
        Effect.gen(function* () {
          const record = yield* installed.get(id)
          if (!record) return yield* new Inactive({ id, message: "The plugin is not installed." })
          if (record.state !== "enabled")
            return yield* new Inactive({ id, message: `The plugin is ${record.state.replaceAll("_", " ")}.` })
          const manifest = yield* installed.manifest(id)
          if (!manifest) return yield* new Inactive({ id, message: "The plugin's manifest is missing." })
          const permissions = yield* installed.permissions(id)
          return { record, manifest, permissions } as const
        })

      const secrets = (id: Marketplace.ID, auth: string) =>
        Effect.gen(function* () {
          const stored = yield* credentials.list(integrationID(id, auth))
          const active = stored.find((entry) => entry.value.type === "key") ?? stored[0]
          return active?.value
        })

      const servers: Interface["servers"] = Effect.fn("MarketplaceMcp.servers")(function* (id) {
        const manifest = yield* installed.manifest(id)
        return (manifest?.capabilities.mcp ?? []).map((server) => serverName(id, server.id))
      })

      const activate: Interface["activate"] = Effect.fn("MarketplaceMcp.activate")(function* (id) {
        const { manifest, permissions } = yield* context(id)
        // A plugin with no MCP servers has nothing to register and needs no MCP permission.
        if ((manifest.capabilities.mcp ?? []).length > 0 && !permissions.includes("mcp.connect"))
          return yield* new Inactive({ id, message: "The mcp.connect permission is not granted." })
        const registered = (yield* mcp.servers()).map((server) => String(server.name))
        // Resolve every server first: an activation that is refused must register nothing.
        const pending: Array<{ name: Mcp.ServerName; config: SchemaTypes.Schema.Type<typeof ServerConfig> }> = []
        const names: string[] = []
        for (const server of manifest.capabilities.mcp ?? []) {
          const name = serverName(id, server.id)
          // Never map one transport onto another: an SSE declaration is refused with a typed error.
          if (server.transport.type === "sse")
            return yield* new Unsupported({
              id,
              server: server.id,
              transport: "sse",
              message: "Legacy SSE MCP transport is not supported; the server must offer Streamable HTTP at its URL.",
            })
          if (registered.includes(name)) {
            names.push(name)
            continue
          }
          const auth = server.auth ? (manifest.authentication ?? []).find((entry) => entry.id === server.auth) : undefined
          const secret = server.auth ? yield* secrets(id, server.auth!) : undefined
          if (auth && auth.type === "api-key" && !secret)
            return yield* new Inactive({ id, message: `Sign in again: ${auth.label} has no stored key.` })
          const header = auth?.type === "api-key" ? (auth.header ?? "Authorization") : undefined
          const key = secret?.type === "key" ? secret.key : undefined
          const config =
            server.transport.type === "stdio"
              ? decodeConfig({
                  type: "local",
                  command: [...server.transport.command],
                  ...(server.transport.environment ? { environment: { ...server.transport.environment } } : {}),
                  ...(header && key ? { environment: { ...server.transport.environment, [header]: key } } : {}),
                })
              : decodeConfig({
                  type: "remote",
                  url: server.transport.url,
                  ...(server.transport.headers ? { headers: { ...server.transport.headers } } : {}),
                  ...(header && key ? { headers: { ...server.transport.headers, [header]: key } } : {}),
                  // A plugin server never shares a connection: its credential is its own.
                  pool: false,
                })
          pending.push({ name, config })
          names.push(name)
        }
        // Register one by one, but leave nothing behind if a later add fails or the fiber is
        // interrupted: activation is all-or-nothing for this plugin's servers.
        const registeredNow: Mcp.ServerName[] = []
        yield* Effect.gen(function* () {
          for (const entry of pending) {
            yield* mcp.add(entry.name, entry.config)
            registeredNow.push(entry.name)
          }
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? Effect.forEach(registeredNow, (name) => mcp.remove(name).pipe(Effect.ignore), { discard: true })
              : Effect.void,
          ),
        )
        const mine = owned.get(id) ?? new Set<string>()
        for (const name of names) mine.add(name)
        owned.set(id, mine)
        return names
      })

      const deactivate: Interface["deactivate"] = Effect.fn("MarketplaceMcp.deactivate")(function* (id) {
        // Both what the current manifest declares and what this process registered for the
        // plugin (which may be from a version that has since been rolled back).
        const names = new Set<string>([...(yield* servers(id)), ...(owned.get(id) ?? [])])
        for (const name of names) {
          yield* mcp.remove(name).pipe(Effect.ignore)
        }
        owned.delete(id)
      })

      const purge: Interface["purge"] = Effect.fn("MarketplaceMcp.purge")(function* (id) {
        yield* deactivate(id)
        const manifest = yield* installed.manifest(id)
        for (const auth of manifest?.authentication ?? []) {
          for (const entry of yield* credentials.list(integrationID(id, auth.id))) {
            yield* credentials.remove(entry.id)
          }
        }
      })

      const authenticate: Interface["authenticate"] = Effect.fn("MarketplaceMcp.authenticate")(function* (id, auth, value) {
        const { manifest } = yield* context(id)
        if (!(manifest.authentication ?? []).some((entry) => entry.id === auth))
          return yield* new Inactive({ id, message: `The plugin declares no ${auth} authentication.` })
        yield* credentials.create({ integrationID: integrationID(id, auth), value, label: auth })
      })

      return Service.of({ activate, deactivate, purge, authenticate, servers })
    }),
  )

  export const node = makeLocationNode({
    service: Service,
    layer,
    deps: [Mcp.node, Credential.node, MarketplaceInstalled.node],
  })
}
