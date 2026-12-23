import { describe, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { Database } from "@opencode/core/database/database"
import { MarketplacePackage } from "@opencode/core/marketplace/package"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"

// The persistent trust service over a fresh in-memory database: the same authority production uses.
const trustLayer = LayerNode.compile(LayerNode.group([MarketplaceTrust.node, Database.node]))
const run = <A, E>(effect: Effect.Effect<A, E, MarketplaceTrust.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(trustLayer)))

const bytes = (text: string) => new TextEncoder().encode(text)
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

const keypair = () => generateKeyPairSync("ed25519")
const pem = (publicKey: KeyObject) => publicKey.export({ type: "spki", format: "pem" }).toString()

const manifest = (overrides: Record<string, unknown> = {}) =>
  ({
    manifestVersion: 1,
    id: "devify.signed",
    name: "Signed",
    description: "A signed plugin.",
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

const source = (overrides: Record<string, unknown> = {}) => ({
  manifest: manifest(overrides),
  files: new Map([["logo.png", bytes("logo")]]),
})

const signed = (
  input: ReturnType<typeof source>,
  pair: ReturnType<typeof keypair>,
  identity: { publisher: string; keyID: string } = { publisher: "devify", keyID: "k1" },
) => {
  const checksums = new Map([...input.files].map(([path, data]) => [path, sha256(data)] as const))
  const payload = MarketplaceSignature.payload({ manifest: input.manifest, checksums })
  return {
    ...input,
    checksums,
    signature: {
      ...identity,
      publicKey: pem(pair.publicKey),
      signature: sign(null, Buffer.from(payload), pair.privateKey).toString("base64"),
    },
  }
}

const trustKey = (
  trust: MarketplaceTrust.Interface,
  pair: ReturnType<typeof keypair>,
  overrides: Partial<MarketplaceTrust.Input> = {},
) =>
  trust.trust({
    publisherID: "devify",
    publisherName: "Devify",
    keyID: "k1",
    publicKey: pem(pair.publicKey),
    ...overrides,
  })

describe("MarketplaceSignature", () => {
  test("accepts a package signed by a trusted publisher key", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const result = yield* MarketplacePackage.validate(signed(source(), pair))
        expect(String(result.manifest.id)).toBe("devify.signed")
      }),
    ))

  test("rejects a manifest modified after signing", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const input = signed(source(), pair)
        const tampered = { ...input, manifest: { ...input.manifest, name: "Tampered" } }
        expect((yield* MarketplacePackage.validate(tampered).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureInvalid")
      }),
    ))

  test("rejects package contents altered after signing, even with recomputed checksums", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const input = signed(source(), pair)
        const altered = {
          ...input,
          files: new Map([["logo.png", bytes("evil")]]),
          checksums: new Map([["logo.png", sha256(bytes("evil"))]]),
        }
        expect((yield* MarketplacePackage.validate(altered).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureInvalid")
      }),
    ))

  test("rejects an unknown publisher without confirmation", () =>
    run(
      Effect.gen(function* () {
        const input = signed(source(), keypair())
        expect((yield* MarketplacePackage.validate(input).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureUntrusted")
      }),
    ))

  test("confirms an unknown publisher once, persists it, and then trusts it without asking again", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        const input = signed(source(), pair)
        const seen: MarketplacePackage.Confirmation[] = []

        yield* MarketplacePackage.validate(input, {
          confirm: (request) =>
            Effect.sync(() => {
              seen.push(request)
              return true
            }),
        })
        expect(seen).toHaveLength(1)
        expect(seen[0]?.publisher.id).toBe("devify")
        expect(seen[0]?.keyID).toBe("k1")
        expect(seen[0]?.fingerprint).toBe(MarketplaceTrust.fingerprint(pem(pair.publicKey)))
        // The confirmation was persisted through the trust store.
        expect((yield* trust.history("devify")).map((entry) => [entry.keyID, entry.status, entry.source])).toEqual([
          ["k1", "trusted", "user"],
        ])
        // A later install verifies from the store without another confirmation.
        yield* MarketplacePackage.validate(input)

        const other = signed(source({ version: "1.0.1" }), keypair(), { publisher: "devify", keyID: "k2" })
        expect(
          (yield* MarketplacePackage.validate(other, { confirm: () => Effect.succeed(false) }).pipe(Effect.flip))._tag,
        ).toBe("MarketplaceSignatureUntrusted")
      }),
    ))

  test("does not remember a confirmed key when the signature is invalid", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        const input = signed(source(), pair)
        const tampered = { ...input, manifest: { ...input.manifest, name: "Tampered" } }
        expect(
          (yield* MarketplacePackage.validate(tampered, { confirm: () => Effect.succeed(true) }).pipe(Effect.flip))._tag,
        ).toBe("MarketplaceSignatureInvalid")
        expect(yield* trust.history("devify")).toEqual([])
      }),
    ))

  test("rejects a revoked key even with confirmation, and never asks about it", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        yield* trust.revoke("k1", { at: 1234 })
        let asked = 0
        const confirm = () =>
          Effect.sync(() => {
            asked++
            return true
          })

        expect((yield* MarketplacePackage.validate(signed(source(), pair), { confirm }).pipe(Effect.flip))._tag).toBe(
          "MarketplaceSignatureRevoked",
        )
        // Even a package offering a different key for the same id cannot resurrect it.
        const attacker = keypair()
        const forged = signed(source(), attacker, { publisher: "devify", keyID: "k1" })
        expect((yield* MarketplacePackage.validate(forged, { confirm }).pipe(Effect.flip))._tag).toBe(
          "MarketplaceSignatureRevoked",
        )
        expect(asked).toBe(0)
      }),
    ))

  test("a package's offered key cannot override a key in the persistent store", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const real = keypair()
        yield* trustKey(trust, real)
        let asked = 0
        const attacker = keypair()
        // Signed by the attacker, but claiming the trusted key id and offering its own key.
        const forged = signed(source(), attacker, { publisher: "devify", keyID: "k1" })
        const error = yield* MarketplacePackage.validate(forged, {
          confirm: () =>
            Effect.sync(() => {
              asked++
              return true
            }),
        }).pipe(Effect.flip)
        expect(error._tag).toBe("MarketplaceSignatureInvalid")
        expect(asked).toBe(0)
      }),
    ))

  test("rejects a key id that belongs to another publisher", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const other = keypair()
        yield* trustKey(trust, other, { publisherID: "other", publisherName: "Other" })
        const attacker = keypair()
        const forged = signed(source(), attacker, { publisher: "devify", keyID: "k1" })
        expect((yield* MarketplacePackage.validate(forged).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureInvalid")
      }),
    ))

  test("rejects a signature whose publisher is not the manifest's publisher", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair, { publisherID: "devify" })
        const mismatch = signed(source(), pair, { publisher: "someone-else", keyID: "k1" })
        const error = yield* MarketplacePackage.validate(mismatch).pipe(Effect.flip)
        expect(error._tag).toBe("MarketplacePackageInvalid")
        expect(error).toMatchObject({ code: "publisher" })
      }),
    ))

  test("rejects a rotated-out key while the rotated-in key still verifies", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const oldPair = keypair()
        const newPair = keypair()
        yield* trustKey(trust, oldPair, { keyID: "k1" })
        yield* trustKey(trust, newPair, { keyID: "k2" })
        yield* trust.revoke("k1")
        const rotated = signed(source({ version: "1.1.0" }), newPair, { publisher: "devify", keyID: "k2" })
        const stale = signed(source({ version: "1.1.0" }), oldPair, { publisher: "devify", keyID: "k1" })

        expect(String((yield* MarketplacePackage.validate(rotated)).manifest.version)).toBe("1.1.0")
        expect((yield* MarketplacePackage.validate(stale).pipe(Effect.flip))._tag).toBe("MarketplaceSignatureRevoked")
      }),
    ))

  test("rejects a downgrade or a same-version replacement", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const older = signed(source({ version: "1.5.0" }), pair)
        const same = signed(source({ version: "2.0.0" }), pair)
        const newer = signed(source({ version: "2.1.0" }), pair)

        expect((yield* MarketplacePackage.validate(older, { currentVersion: "2.0.0" }).pipe(Effect.flip))._tag).toBe(
          "MarketplaceSignatureDowngrade",
        )
        expect((yield* MarketplacePackage.validate(same, { currentVersion: "2.0.0" }).pipe(Effect.flip))._tag).toBe(
          "MarketplaceSignatureDowngrade",
        )
        expect(String((yield* MarketplacePackage.validate(newer, { currentVersion: "2.0.0" })).manifest.version)).toBe(
          "2.1.0",
        )
      }),
    ))

  test("does not treat checksums as publisher authentication", () =>
    run(
      Effect.gen(function* () {
        const unsigned = { ...source(), checksums: new Map([["logo.png", sha256(bytes("logo"))]]) }
        const error = yield* MarketplacePackage.validate(unsigned, { requireSignature: true }).pipe(Effect.flip)
        expect(error._tag).toBe("MarketplacePackageInvalid")
        expect(error).toMatchObject({ code: "signature" })
      }),
    ))

  test("rejects a malformed signature", () =>
    run(
      Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const input = signed(source(), pair)
        const malformed = { ...input, signature: { ...input.signature, signature: "not-base64!" } }
        expect((yield* MarketplacePackage.validate(malformed).pipe(Effect.flip))._tag).toBe(
          "MarketplaceSignatureInvalid",
        )
      }),
    ))

  test("orders versions numerically with prereleases below their release", () => {
    expect(MarketplaceSignature.compare("2.0.0", "1.9.9")).toBeGreaterThan(0)
    expect(MarketplaceSignature.compare("2.0.0", "2.0.0")).toBe(0)
    expect(MarketplaceSignature.compare("2.0.0-beta.1", "2.0.0")).toBeLessThan(0)
  })
})
