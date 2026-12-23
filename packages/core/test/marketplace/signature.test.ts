import { describe, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { MarketplacePackage } from "@opencode/core/marketplace/package"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { Effect } from "effect"

const bytes = (text: string) => new TextEncoder().encode(text)
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

const keypair = () => generateKeyPairSync("ed25519")
const pem = (publicKey: KeyObject) => publicKey.export({ type: "spki", format: "pem" }).toString()
const trusted = (pair: ReturnType<typeof keypair>, overrides: Partial<MarketplaceSignature.Key> = {}): MarketplaceSignature.Key => ({
  publisher: "devify",
  keyID: "k1",
  publicKey: pem(pair.publicKey),
  ...overrides,
})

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
    signature: { ...identity, signature: sign(null, Buffer.from(payload), pair.privateKey).toString("base64") },
  }
}

const failure = async (effect: Effect.Effect<unknown, unknown>) =>
  (await Effect.runPromise(Effect.flip(effect as Effect.Effect<unknown, never>))) as { _tag: string }

describe("MarketplaceSignature", () => {
  test("accepts a package signed by a trusted publisher key", async () => {
    const pair = keypair()
    const result = await Effect.runPromise(
      MarketplacePackage.validate(signed(source(), pair), { keys: [trusted(pair)] }),
    )
    expect(String(result.manifest.id)).toBe("devify.signed")
  })

  test("rejects a manifest modified after signing", async () => {
    const pair = keypair()
    const input = signed(source(), pair)
    const tampered = { ...input, manifest: { ...input.manifest, name: "Tampered" } }
    expect((await failure(MarketplacePackage.validate(tampered, { keys: [trusted(pair)] })))._tag).toBe(
      "MarketplaceSignatureInvalid",
    )
  })

  test("rejects package contents altered after signing, even with recomputed checksums", async () => {
    const pair = keypair()
    const input = signed(source(), pair)
    const files = new Map([["logo.png", bytes("evil")]])
    const altered = {
      ...input,
      files,
      checksums: new Map([["logo.png", sha256(bytes("evil"))]]),
    }
    expect((await failure(MarketplacePackage.validate(altered, { keys: [trusted(pair)] })))._tag).toBe(
      "MarketplaceSignatureInvalid",
    )
  })

  test("treats an unknown publisher as untrusted unless the user confirms it", async () => {
    const pair = keypair()
    const input = signed(source(), pair)
    expect((await failure(MarketplacePackage.validate(input, { keys: [] })))._tag).toBe("MarketplaceSignatureUntrusted")

    const confirmed = await Effect.runPromise(
      MarketplacePackage.validate(input, { keys: [], confirm: () => Effect.succeed(true) }),
    )
    expect(String(confirmed.manifest.id)).toBe("devify.signed")

    expect(
      (await failure(MarketplacePackage.validate(input, { keys: [], confirm: () => Effect.succeed(false) })))._tag,
    ).toBe("MarketplaceSignatureUntrusted")
  })

  test("rejects a revoked key even when the user would confirm it", async () => {
    const pair = keypair()
    const input = signed(source(), pair)
    const keys = [trusted(pair, { revoked: 1_798_000_000_000 })]
    expect((await failure(MarketplacePackage.validate(input, { keys, confirm: () => Effect.succeed(true) })))._tag).toBe(
      "MarketplaceSignatureRevoked",
    )
  })

  test("rejects a rotated-out key while the rotated-in key still verifies", async () => {
    const oldPair = keypair()
    const newPair = keypair()
    const keys = [
      trusted(oldPair, { keyID: "k1", revoked: 1_798_000_000_000 }),
      trusted(newPair, { keyID: "k2" }),
    ]
    const rotated = signed(source({ version: "1.1.0" }), newPair, { publisher: "devify", keyID: "k2" })
    const stale = signed(source({ version: "1.1.0" }), oldPair, { publisher: "devify", keyID: "k1" })

    expect(String((await Effect.runPromise(MarketplacePackage.validate(rotated, { keys }))).manifest.version)).toBe("1.1.0")
    expect((await failure(MarketplacePackage.validate(stale, { keys })))._tag).toBe("MarketplaceSignatureRevoked")
  })

  test("rejects a downgrade or a same-version replacement", async () => {
    const pair = keypair()
    const keys = [trusted(pair)]
    const older = signed(source({ version: "1.5.0" }), pair)
    const same = signed(source({ version: "2.0.0" }), pair)
    const newer = signed(source({ version: "2.1.0" }), pair)

    expect((await failure(MarketplacePackage.validate(older, { keys, currentVersion: "2.0.0" })))._tag).toBe(
      "MarketplaceSignatureDowngrade",
    )
    expect((await failure(MarketplacePackage.validate(same, { keys, currentVersion: "2.0.0" })))._tag).toBe(
      "MarketplaceSignatureDowngrade",
    )
    expect(
      String((await Effect.runPromise(MarketplacePackage.validate(newer, { keys, currentVersion: "2.0.0" }))).manifest.version),
    ).toBe("2.1.0")
  })

  test("does not treat checksums as publisher authentication", async () => {
    const pair = keypair()
    const unsigned = { ...source(), checksums: new Map([["logo.png", sha256(bytes("logo"))]]) }
    expect((await failure(MarketplacePackage.validate(unsigned, { keys: [trusted(pair)], requireSignature: true })))._tag).toBe(
      "MarketplacePackageInvalid",
    )
  })

  test("rejects a malformed signature", async () => {
    const pair = keypair()
    const input = signed(source(), pair)
    const malformed = { ...input, signature: { ...input.signature, signature: "not-base64!" } }
    expect((await failure(MarketplacePackage.validate(malformed, { keys: [trusted(pair)] })))._tag).toBe(
      "MarketplaceSignatureInvalid",
    )
  })

  test("orders versions numerically with prereleases below their release", () => {
    expect(MarketplaceSignature.compare("2.0.0", "1.9.9")).toBeGreaterThan(0)
    expect(MarketplaceSignature.compare("2.0.0", "2.0.0")).toBe(0)
    expect(MarketplaceSignature.compare("2.0.0-beta.1", "2.0.0")).toBeLessThan(0)
  })
})
