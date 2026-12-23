import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"
import { MarketplacePackage } from "./package.js"
import { MarketplacePackageFile } from "./package-file.js"
import { MarketplaceSignature } from "./signature.js"
import { MarketplaceStore } from "./store.js"
import { MarketplaceTrust } from "./trust.js"

/**
 * The server half of the publisher workflow. A publisher validates, hashes and signs on its own
 * machine (its private key never reaches Censor), then uploads the signed archive. This service
 * re-validates the manifest and package, re-verifies the Ed25519 signature against persistent
 * publisher trust (never a caller-supplied key list), and stores the immutable version.
 */
export namespace MarketplacePublish {
  export interface Input {
    readonly archive: Uint8Array
    readonly channel?: "stable" | "beta" | "dev"
    readonly notes?: string
  }

  export type Error =
    | MarketplacePackageFile.Invalid
    | MarketplacePackage.Invalid
    | MarketplaceSignature.Error
    | MarketplaceStore.Conflict

  export interface Interface {
    readonly publish: (input: Input) => Effect.Effect<Marketplace.Package, Error>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplacePublish") {}

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* MarketplaceStore.Service
      const trust = yield* MarketplaceTrust.Service

      return Service.of({
        publish: Effect.fn("MarketplacePublish.publish")(function* (input) {
          const decoded = yield* MarketplacePackageFile.decode(input.archive)
          const signature = decoded.source.signature
          if (!signature)
            return yield* new MarketplacePackage.Invalid({
              code: "signature",
              path: "$",
              message: "A published package must be signed by its publisher.",
            })
          // The same policy the installer uses: manifest, paths, sizes, publisher identity, trust.
          const pkg = yield* MarketplacePackage.validate(decoded.source, { requireSignature: true }).pipe(
            Effect.provideService(MarketplaceTrust.Service, trust),
          )
          return yield* store.put({
            archive: input.archive,
            manifest: pkg.manifest,
            keyID: signature.keyID,
            ...(signature.publicKey ? { publicKey: signature.publicKey } : {}),
            signature: signature.signature,
            ...(input.channel ? { channel: input.channel } : {}),
            ...(input.notes ? { notes: input.notes } : {}),
          })
        }),
      })
    }),
  )

  export const node = makeGlobalNode({
    service: Service,
    layer,
    deps: [MarketplaceStore.node, MarketplaceTrust.node],
  })
}

