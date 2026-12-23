import { describe, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { Database } from "@opencode/core/database/database"
import { MarketplacePackage } from "@opencode/core/marketplace/package"
import { MarketplacePackageFile } from "@opencode/core/marketplace/package-file"
import { MarketplacePublish } from "@opencode/core/marketplace/publish"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { MarketplaceStore } from "@opencode/core/marketplace/store"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { TestDatabase } from "../lib/database"
import { tmpdirScoped } from "../fixture/tmpdir"

const keypair = () => generateKeyPairSync("ed25519")
const pem = (publicKey: KeyObject) => publicKey.export({ type: "spki", format: "pem" }).toString()
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const bytes = (text: string) => new TextEncoder().encode(text)

const manifest = (overrides: Record<string, unknown> = {}) =>
  ({
    manifestVersion: 1,
    id: "devify.published",
    name: "Published",
    description: "A published plugin.",
    version: "1.0.0",
    author: "Devify",
    publisher: { id: "devify", name: "Devify" },
    logo: "logo.png",
    category: "development",
    minCensorVersion: "2.6.5",
    platforms: ["windows"],
    capabilities: {},
    permissions: [],
    ...overrides,
  }) as Record<string, unknown>

// Builds a signed archive exactly as a publisher would: hashes, canonical payload, Ed25519.
const packageOf = (input: {
  readonly pair: ReturnType<typeof keypair>
  readonly manifest?: Record<string, unknown>
  readonly files?: ReadonlyMap<string, Uint8Array>
  readonly keyID?: string
  readonly signature?: (payload: Uint8Array) => string
}) =>
  Effect.gen(function* () {
    const definition = input.manifest ?? manifest()
    const files = input.files ?? new Map([["logo.png", bytes("logo")]])
    const checksums = new Map([...files].map(([name, data]) => [name, sha256(data)] as const))
    const payload = MarketplaceSignature.payload({ manifest: definition, checksums })
    const signature = input.signature
      ? input.signature(payload)
      : sign(null, Buffer.from(payload), input.pair.privateKey).toString("base64")
    return yield* MarketplacePackageFile.encode({
      manifest: definition,
      files,
      metadata: {
        format: 1,
        publisher: { id: "devify", name: "Devify" },
        keyID: input.keyID ?? "k1",
        publicKey: pem(input.pair.publicKey),
        signature,
      },
    })
  })

type Services = MarketplacePublish.Service | MarketplaceTrust.Service | MarketplaceStore.Service

const run = <A, E>(body: () => Effect.Effect<A, E, Services>) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const layers = LayerNode.compile(LayerNode.group([MarketplacePublish.node, MarketplaceTrust.node, MarketplaceStore.node]), {
      replacements: [
        Database.node.replace(TestDatabase.layer),
        Global.node.replace(Global.layerWith({ data: tmp.path })),
      ],
    })
    return yield* body().pipe(Effect.provide(layers, { local: true }), Effect.orDie)
  }).pipe(Effect.scoped, Effect.runPromise)

const trusted = (pair: ReturnType<typeof keypair>, keyID = "k1") =>
  MarketplaceTrust.Service.use((trust) =>
    trust.trust({ publisherID: "devify", publisherName: "Devify", keyID, publicKey: pem(pair.publicKey) }),
  )

describe("MarketplacePublish", () => {
  test("publishes a signed package and stores it immutably", () =>
    run(() =>
      Effect.gen(function* () {
        const publish = yield* MarketplacePublish.Service
        const store = yield* MarketplaceStore.Service
        const pair = keypair()
        yield* trusted(pair)
        const archive = yield* packageOf({ pair })

        const published = yield* publish.publish({ archive, channel: "beta", notes: "First" })
        expect(published.pluginID).toBe("devify.published" as never)
        expect(published.version).toBe("1.0.0" as never)
        expect(published.hash).toBe(MarketplacePackageFile.checksum(archive))
        expect(published.size).toBe(archive.byteLength)
        expect(published.channel).toBe("beta")
        expect(published.status).toBe("published")
        expect(published.permissions).toEqual([])

        expect(yield* store.archive(published.hash)).toEqual(archive)
        expect((yield* store.versions("devify.published" as never)).map((entry) => entry.hash)).toEqual([published.hash])
      }),
    ))

  test("is idempotent for identical bytes and refuses to replace a version", () =>
    run(() =>
      Effect.gen(function* () {
        const publish = yield* MarketplacePublish.Service
        const pair = keypair()
        yield* trusted(pair)
        const archive = yield* packageOf({ pair })
        const first = yield* publish.publish({ archive })
        const again = yield* publish.publish({ archive })
        expect(again.hash).toBe(first.hash)

        // Same version, different contents: signed by the same publisher, still refused.
        const replaced = yield* packageOf({ pair, files: new Map([["logo.png", bytes("different")]]) })
        const error = yield* publish.publish({ archive: replaced }).pipe(Effect.flip)
        expect(error._tag).toBe("MarketplaceStoreConflict")
        expect((yield* MarketplaceStore.Service).metadata(first.hash)).toBeDefined()
      }),
    ))

  test("rejects a modified archive, an invalid signature and a bad signer", () =>
    run(() =>
      Effect.gen(function* () {
        const publish = yield* MarketplacePublish.Service
        const pair = keypair()
        yield* trusted(pair)

        // Contents changed after signing: the file hashes no longer match the signed payload.
        const original = yield* packageOf({ pair })
        const decoded = yield* MarketplacePackageFile.decode(original)
        const tampered = yield* MarketplacePackageFile.encode({
          manifest: decoded.source.manifest,
          files: new Map([["logo.png", bytes("evil")]]),
          metadata: decoded.metadata,
        })
        expect((yield* publish.publish({ archive: tampered }).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureInvalid")

        // A signature made by a different key.
        const attacker = keypair()
        const forged = yield* packageOf({
          pair,
          signature: (payload) => sign(null, Buffer.from(payload), attacker.privateKey).toString("base64"),
        })
        expect((yield* publish.publish({ archive: forged }).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureInvalid")
      }),
    ))

  test("rejects an unknown or revoked publisher", () =>
    run(() =>
      Effect.gen(function* () {
        const publish = yield* MarketplacePublish.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        const archive = yield* packageOf({ pair })

        const unknown = yield* publish.publish({ archive }).pipe(Effect.flip)
        expect(unknown._tag).toBe("MarketplaceSignatureUntrusted")

        yield* trusted(pair)
        yield* trust.revoke("k1")
        const revoked = yield* publish.publish({ archive }).pipe(Effect.flip)
        expect(revoked._tag).toBe("MarketplaceSignatureRevoked")
      }),
    ))

  test("rejects a malformed manifest", () =>
    run(() =>
      Effect.gen(function* () {
        const publish = yield* MarketplacePublish.Service
        const pair = keypair()
        yield* trusted(pair)
        const archive = yield* packageOf({ pair, manifest: manifest({ id: "Not an id" }) })
        const error = yield* publish.publish({ archive }).pipe(Effect.flip)
        expect(error._tag).toBe("MarketplacePackageInvalid")
      }),
    ))

  test("withdrawal and revocation stop downloads but keep history", () =>
    run(() =>
      Effect.gen(function* () {
        const publish = yield* MarketplacePublish.Service
        const store = yield* MarketplaceStore.Service
        const pair = keypair()
        yield* trusted(pair)
        const published = yield* publish.publish({ archive: yield* packageOf({ pair }) })

        yield* store.withdraw(published.hash, 1234)
        expect((yield* store.metadata(published.hash))?.status).toBe("withdrawn")
        expect((yield* store.archive(published.hash).pipe(Effect.flip))._tag).toBe("MarketplaceStoreGone")

        yield* store.revoke(published.hash, 5678)
        expect((yield* store.metadata(published.hash))?.status).toBe("revoked")
        expect((yield* store.archive(published.hash).pipe(Effect.flip))._tag).toBe("MarketplaceStoreGone")
        expect((yield* store.versions("devify.published" as never)).map((entry) => entry.status)).toEqual(["revoked"])
      }),
    ))

  test("compatibility follows the Censor version and the platform", () => {
    const target = { platforms: ["windows" as const], minCensorVersion: "2.6.5" }
    expect(MarketplacePackage.compatible(target, { version: "2.6.5", platform: "windows" })).toEqual({
      compatible: true,
      reasons: [],
    })
    expect(MarketplacePackage.compatible(target, { version: "2.6.4", platform: "windows" }).compatible).toBe(false)
    expect(MarketplacePackage.compatible(target, { version: "3.0.0", platform: "linux" })).toEqual({
      compatible: false,
      reasons: ["This plugin does not support linux."],
    })
  })
})
