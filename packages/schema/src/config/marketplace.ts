export * as ConfigMarketplace from "./marketplace.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  url: Schema.String.pipe(optional),
  /** How long a catalog read stays fresh before it is refetched, in milliseconds. */
  ttl: Schema.Int.pipe(optional),
}).annotate({ identifier: "Config.Marketplace" })
