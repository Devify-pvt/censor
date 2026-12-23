import { verify as cryptoVerify } from "node:crypto"
import { Effect, Schema } from "effect"

/**
 * Publisher authentication for marketplace packages. A signature is Ed25519 over the canonical
 * JSON of `{ manifest, files }`, where `files` maps every package path to its SHA-256. Checksums
 * alone prove integrity, never who published a package; only this signature does.
 */
export namespace MarketplaceSignature {
  /** One trusted publisher key. A key is revoked by setting `revoked` to a timestamp. */
  export interface Key extends Schema.Schema.Type<typeof Key> {}
  export const Key = Schema.Struct({
    publisher: Schema.String,
    keyID: Schema.String,
    /** Ed25519 public key, SPKI PEM or base64 SPKI DER. */
    publicKey: Schema.String,
    revoked: Schema.Number.pipe(Schema.optional),
  }).annotate({ identifier: "Marketplace.SignatureKey" })

  export interface Signature extends Schema.Schema.Type<typeof Signature> {}
  export const Signature = Schema.Struct({
    publisher: Schema.String,
    keyID: Schema.String,
    /**
     * The publisher's Ed25519 public key, SPKI PEM or base64 SPKI DER. It is only offered for an
     * unknown key: a key stored in the trust store always wins, so this can never override a
     * trusted or revoked key. It is persisted only after the user confirms it.
     */
    publicKey: Schema.String.pipe(Schema.optional),
    /** Base64 Ed25519 signature. */
    signature: Schema.String,
  }).annotate({ identifier: "Marketplace.Signature" })

  export class Invalid extends Schema.TaggedError<Invalid>()("MarketplaceSignatureInvalid", {
    publisher: Schema.String,
    keyID: Schema.String,
    message: Schema.String,
  }) {}

  export class Revoked extends Schema.TaggedError<Revoked>()("MarketplaceSignatureRevoked", {
    publisher: Schema.String,
    keyID: Schema.String,
  }) {}

  export class Untrusted extends Schema.TaggedError<Untrusted>()("MarketplaceSignatureUntrusted", {
    publisher: Schema.String,
    keyID: Schema.String,
  }) {}

  export class Downgrade extends Schema.TaggedError<Downgrade>()("MarketplaceSignatureDowngrade", {
    id: Schema.String,
    current: Schema.String,
    offered: Schema.String,
  }) {}

  export type Error = Invalid | Revoked | Untrusted | Downgrade

  /** Deterministic JSON: object keys sorted, so signer and verifier hash the same bytes. */
  export const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
    }
    return JSON.stringify(value)
  }

  /** The exact bytes a publisher signs: the manifest plus every file's hash. */
  export const payload = (input: {
    readonly manifest: unknown
    readonly checksums: ReadonlyMap<string, string>
  }): Uint8Array =>
    new TextEncoder().encode(
      canonical({ manifest: input.manifest, files: Object.fromEntries([...input.checksums].sort(([a], [b]) => (a < b ? -1 : 1))) }),
    )

  const decodeKey = (publicKey: string) =>
    publicKey.includes("BEGIN PUBLIC KEY") ? publicKey : Buffer.from(publicKey, "base64")

  export const verify = Effect.fn("MarketplaceSignature.verify")(function* (input: {
    readonly manifest: unknown
    readonly checksums: ReadonlyMap<string, string>
    readonly signature: Signature
    /**
     * The persistent trust store's view of every publisher key, revoked ones included. A stored
     * key always wins over the package's offered key, and a revoked one can never verify.
     */
    readonly stored: ReadonlyArray<Key>
    /**
     * The confirmation boundary for an unknown key: asks the user. Resolving true authorizes
     * verification against exactly that key; a revoked key fails instead of being offered.
     */
    readonly confirm?: (key: Key) => Effect.Effect<boolean, Invalid | Revoked>
    /**
     * Persists a key whose signature just verified. Only called for an unknown key the user
     * confirmed, so a package that fails verification never leaves trust behind.
     */
    readonly remember?: (key: Key) => Effect.Effect<void, Invalid | Revoked>
  }) {
    const known = input.stored.find((entry) => entry.keyID === input.signature.keyID)
    if (known && known.publisher !== input.signature.publisher)
      return yield* new Invalid({
        publisher: input.signature.publisher,
        keyID: input.signature.keyID,
        message: `Key ${input.signature.keyID} belongs to publisher ${known.publisher}, not ${input.signature.publisher}.`,
      })
    // Revocation comes before confirmation: no answer from the user can restore a revoked key.
    if (known?.revoked !== undefined)
      return yield* new Revoked({ publisher: known.publisher, keyID: known.keyID })

    const offered: Key | undefined =
      known ??
      (input.signature.publicKey
        ? {
            publisher: input.signature.publisher,
            keyID: input.signature.keyID,
            publicKey: input.signature.publicKey,
          }
        : undefined)
    if (!offered)
      return yield* new Untrusted({ publisher: input.signature.publisher, keyID: input.signature.keyID })
    if (!known) {
      const confirmed = input.confirm ? yield* input.confirm(offered) : false
      if (!confirmed)
        return yield* new Untrusted({ publisher: input.signature.publisher, keyID: input.signature.keyID })
    }

    const valid = yield* Effect.try({
      try: () =>
        cryptoVerify(
          null,
          Buffer.from(payload({ manifest: input.manifest, checksums: input.checksums })),
          decodeKey(offered.publicKey),
          Buffer.from(input.signature.signature, "base64"),
        ),
      catch: (error) =>
        new Invalid({
          publisher: input.signature.publisher,
          keyID: input.signature.keyID,
          message: error instanceof Error ? error.message : String(error),
        }),
    })
    if (!valid)
      return yield* new Invalid({
        publisher: input.signature.publisher,
        keyID: input.signature.keyID,
        message: "The signature does not match the package contents.",
      })
    // Trust is recorded only after the signature proved that the confirmed key signed this package.
    if (!known && input.remember) yield* input.remember(offered)
  })

  /** Numeric semver comparison; a prerelease sorts below its release. */
  export const compare = (a: string, b: string): number => {
    const parse = (value: string) => {
      const [core, rest] = value.split("+", 1)[0]!.split("-", 2) as [string, string | undefined]
      const numbers = core.split(".").map((part) => Number(part))
      return { numbers, prerelease: rest }
    }
    const left = parse(a)
    const right = parse(b)
    for (let i = 0; i < 3; i++) {
      const delta = (left.numbers[i] ?? 0) - (right.numbers[i] ?? 0)
      if (delta !== 0) return delta
    }
    if (left.prerelease === right.prerelease) return 0
    if (left.prerelease === undefined) return 1
    if (right.prerelease === undefined) return -1
    return left.prerelease < right.prerelease ? -1 : 1
  }

  /** Rejects installing a version at or below the installed one: no downgrade, no silent replacement. */
  export const noDowngrade = Effect.fn("MarketplaceSignature.noDowngrade")(function* (input: {
    readonly id: string
    readonly offered: string
    readonly current?: string
  }) {
    if (input.current !== undefined && compare(input.offered, input.current) <= 0)
      return yield* new Downgrade({ id: input.id, current: input.current, offered: input.offered })
  })
}
