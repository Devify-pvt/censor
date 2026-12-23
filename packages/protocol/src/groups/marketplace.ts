import { Marketplace } from "@opencode/schema/marketplace"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../errors.js"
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

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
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
    success: Marketplace.Installed.pipe(Schema.Array),
    error: ServiceUnavailableError,
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(
      annotations("installed", "List installed marketplace plugins", "List installed marketplace plugins with their lifecycle state."),
    ),
]
