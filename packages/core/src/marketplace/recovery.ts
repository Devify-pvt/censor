import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"
import { Credential } from "../credential.js"
import { MarketplaceMcp } from "./capabilities/mcp.js"
import { MarketplaceInstall } from "./install.js"
import { MarketplaceInstalled } from "./installed.js"

/**
 * Durable marketplace recovery after a restart. It reconciles installed records, package files,
 * operation journals and the credential cleanup policy an interrupted uninstall persisted.
 * Runtime registrations are per Location and are rebuilt by `MarketplaceLifecycle.recover`.
 */
export namespace MarketplaceRecovery {
  export interface Interface {
    /**
     * Idempotent. Returns the snapshot taken before recovery so the caller can rebuild runtime
     * state (previously active plugins, interrupted updates).
     */
    readonly recover: () => Effect.Effect<MarketplaceInstalled.Recovery>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceRecovery") {}

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const install = yield* MarketplaceInstall.Service
      const credentials = yield* Credential.Service

      return Service.of({
        recover: Effect.fn("MarketplaceRecovery.recover")(function* () {
          const snapshot = yield* installed.recover()
          // Finish interrupted uninstalls with the policy they persisted. Credentials are global
          // even though MCP servers are per Location, so they are removed here.
          for (const entry of snapshot.uninstalling) {
            if (entry.credentials === "remove") {
              const manifest = yield* installed.manifest(entry.plugin.id)
              for (const auth of manifest?.authentication ?? []) {
                for (const credential of yield* credentials.list(MarketplaceMcp.integrationID(entry.plugin.id, auth.id))) {
                  yield* credentials.remove(credential.id)
                }
              }
            }
            yield* install.uninstall(entry.plugin.id).pipe(Effect.ignore)
          }
          const broken = yield* install.recover()
          for (const id of broken) {
            yield* installed
              .apply(id, { type: "fail", error: "The plugin files are missing after a restart." })
              .pipe(Effect.ignore)
          }
          // The record is the committed truth of an interrupted update; its journal is done.
          for (const entry of snapshot.updating) {
            yield* installed.endUpdate(entry.id)
            yield* installed.note(entry.id, "update.recovered", { target: entry.target ?? "" })
          }
          return snapshot
        }),
      })
    }),
  )

  export const node = makeGlobalNode({
    service: Service,
    layer,
    deps: [MarketplaceInstalled.node, MarketplaceInstall.node, Credential.node],
  })
}
