import { Flag } from "@opencode/core/flag"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { MarketplaceRegistry } from "@opencode/core/marketplace/registry"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import type { Marketplace } from "@opencode/schema/marketplace"
import { Effect } from "effect"

/**
 * Every marketplace route is behind the plugin_marketplace flag. The flag needs the request's
 * Location, which the endpoints get from LocationQuery, so a disabled marketplace answers 503
 * instead of touching the catalog or the installed records.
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

/** `marketplace.*` in the `server.experimental` group. */
export const makeMarketplace = Effect.gen(function* () {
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
          return yield* installed.list()
        }),
      ),
  }
})
