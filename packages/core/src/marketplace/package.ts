import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema } from "effect"
import { MarketplaceManifest } from "./manifest.js"
import { MarketplaceSignature } from "./signature.js"
import { MarketplaceTrust } from "./trust.js"

export namespace MarketplacePackage {
  /** An untrusted package before validation: the parsed `plugin.json` and its files. */
  export interface Source {
    readonly manifest: unknown
    readonly files: ReadonlyMap<string, Uint8Array>
    /** SHA-256 hex per package-relative path, when the package ships checksums. */
    readonly checksums?: ReadonlyMap<string, string>
    /** The publisher's Ed25519 signature over the manifest and file hashes. */
    readonly signature?: MarketplaceSignature.Signature
  }

  /**
   * The confirmation boundary: everything a user needs to decide whether to trust an unknown
   * publisher key. It is only raised for a key the persistent trust store has never seen.
   */
  export interface Confirmation {
    readonly id: Marketplace.ID
    readonly version: Marketplace.Version
    readonly publisher: Marketplace.Publisher
    readonly keyID: string
    /** SHA-256 of the offered public key, lowercase hex. */
    readonly fingerprint: string
  }

  export interface Options {
    /** The installed version, for downgrade protection. */
    readonly currentVersion?: string
    /** Rejects an unsigned package; set wherever a signature is mandatory. */
    readonly requireSignature?: boolean
    /**
     * Explicit user confirmation for a publisher key the persistent trust store does not know.
     * A true answer persists the key through `MarketplaceTrust`; a revoked key is never offered.
     */
    readonly confirm?: (request: Confirmation) => Effect.Effect<boolean>
  }

  export type Error = Invalid | MarketplaceSignature.Error

  export interface Package {
    readonly manifest: Marketplace.Manifest
    readonly files: ReadonlyMap<string, Uint8Array>
  }

  export class Invalid extends Schema.TaggedError<Invalid>()("MarketplacePackageInvalid", {
    code: Schema.String,
    path: Schema.String,
    message: Schema.String,
  }) {}

  export const MAX_FILES = 2_000
  export const MAX_FILE_BYTES = 8 * 1024 * 1024
  export const MAX_TOTAL_BYTES = 32 * 1024 * 1024

  export const safePath = (path: string) =>
    path.length > 0 &&
    path.length <= 512 &&
    !path.includes("\\") &&
    !path.startsWith("/") &&
    !/^[a-zA-Z]:/.test(path) &&
    !path.split("/").some((part) => part === "" || part === "." || part === "..")

  const sha256 = (bytes: Uint8Array) =>
    Effect.promise(async () => {
      const digest = await crypto.subtle.digest("SHA-256", bytes)
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("")
    })

  /**
   * Validates an untrusted package once, before anything is written. The manifest goes through
   * the same policy validator the server uses; this adds package-level integrity: safe relative
   * paths, size limits, optional per-file SHA-256 checksums, and every asset the manifest names
   * actually being present.
   */
  export const validate = Effect.fn("MarketplacePackage.validate")(function* (source: Source, options: Options = {}) {
    const trust = yield* MarketplaceTrust.Service
    const result = MarketplaceManifest.validate(source.manifest)
    if (!result.ok)
      return yield* new Invalid({
        code: "manifest",
        path: result.issues[0]?.path ?? "$",
        message: result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "),
      })
    const manifest = result.manifest
    if (source.files.size > MAX_FILES)
      return yield* new Invalid({ code: "files", path: "$", message: `A package holds at most ${MAX_FILES} files.` })

    let total = 0
    for (const [path, bytes] of source.files) {
      if (!safePath(path)) return yield* new Invalid({ code: "path", path, message: "Unsafe package path." })
      if (bytes.byteLength > MAX_FILE_BYTES)
        return yield* new Invalid({ code: "size", path, message: "File is larger than 8 MiB." })
      total += bytes.byteLength
    }
    if (total > MAX_TOTAL_BYTES)
      return yield* new Invalid({ code: "size", path: "$", message: "The package is larger than 32 MiB." })

    // File hashes feed both integrity and the signed payload, so compute them once.
    const hashes = new Map<string, string>()
    if (source.checksums || source.signature || options.requireSignature) {
      for (const [path, bytes] of source.files) hashes.set(path, yield* sha256(bytes))
    }
    if (source.checksums) {
      for (const [path] of source.files) {
        const expected = source.checksums.get(path)
        if (!expected) return yield* new Invalid({ code: "checksum", path, message: "The package has no checksum for this file." })
        if (hashes.get(path) !== expected.toLowerCase())
          return yield* new Invalid({ code: "checksum", path, message: "Checksum mismatch." })
      }
    }

    // Checksums prove integrity, not authorship: only the publisher signature names who published.
    if (!source.signature) {
      if (options.requireSignature)
        return yield* new Invalid({ code: "signature", path: "$", message: "The package is not signed by a publisher." })
    } else {
      // The signature's publisher and the manifest's publisher must be the same identity; a
      // signature from one publisher must never vouch for a manifest claiming another.
      if (source.signature.publisher !== manifest.publisher.id)
        return yield* new Invalid({
          code: "publisher",
          path: "publisher.id",
          message: `The signature names publisher ${source.signature.publisher}, but the manifest claims ${manifest.publisher.id}.`,
        })
      // Resolved from the persistent store at verification time, never from the caller.
      const stored = yield* trust.keys()
      const confirm = options.confirm
      yield* MarketplaceSignature.verify({
        manifest: source.manifest,
        checksums: hashes,
        signature: source.signature,
        stored,
        confirm: confirm
          ? (key) =>
              Effect.map(
                confirm({
                  id: manifest.id,
                  version: manifest.version,
                  publisher: manifest.publisher,
                  keyID: key.keyID,
                  fingerprint: MarketplaceTrust.fingerprint(key.publicKey),
                }),
                (accepted) => accepted,
              )
          : undefined,
        // Persist exactly the confirmed key, and only after its signature verified. The store
        // refuses revoked keys and key ids that belong to another publisher or public key.
        remember: (key) =>
          trust
            .trust({
              publisherID: manifest.publisher.id,
              publisherName: manifest.publisher.name,
              keyID: key.keyID,
              publicKey: key.publicKey,
              source: "user",
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "MarketplaceTrustConflict"
                  ? new MarketplaceSignature.Invalid({
                      publisher: key.publisher,
                      keyID: key.keyID,
                      message: error.message,
                    })
                  : new MarketplaceSignature.Revoked({ publisher: key.publisher, keyID: key.keyID }),
              ),
            ),
      })
    }
    yield* MarketplaceSignature.noDowngrade({
      id: manifest.id,
      offered: manifest.version,
      current: options.currentVersion,
    })

    const file = (path: string) => {
      if (source.files.has(path)) return undefined
      return new Invalid({ code: "missing", path, message: "The manifest names this file, but the package does not contain it." })
    }
    const missing =
      file(manifest.logo) ??
      (manifest.capabilities.skills ?? [])
        .map((skill) =>
          [...source.files.keys()].some((path) => path.startsWith(`${skill.path}/`))
            ? undefined
            : new Invalid({ code: "missing", path: skill.path, message: `Skill ${skill.id} has no files under its path.` }),
        )
        .find((issue) => issue !== undefined) ??
      (manifest.capabilities.agents ?? []).map((agent) => file(agent.instructions)).find((issue) => issue !== undefined) ??
      (manifest.capabilities.rules ?? []).map((rule) => file(rule.path)).find((issue) => issue !== undefined) ??
      (manifest.capabilities.hooks ?? [])
        .map((hook) => (hook.payload ? file(hook.payload) : undefined))
        .find((issue) => issue !== undefined)
    if (missing) return yield* missing

    return { manifest, files: source.files }
  })

  /**
   * Whether this Censor build and platform can run a package. Compatibility is advisory: the
   * installer still validates the package, and a registry entry may be stale.
   */
  export const compatible = (
    target: { readonly platforms: ReadonlyArray<Marketplace.Platform>; readonly minCensorVersion: string },
    host: { readonly version: string; readonly platform: Marketplace.Platform },
  ) => {
    const reasons: string[] = []
    if (!target.platforms.includes(host.platform)) reasons.push(`This plugin does not support ${host.platform}.`)
    if (host.version !== "unknown" && MarketplaceSignature.compare(host.version, target.minCensorVersion) < 0)
      reasons.push(`Requires Censor ${target.minCensorVersion} or newer.`)
    return { compatible: reasons.length === 0, reasons }
  }

  /** The platform this process runs on, in manifest terms. */
  export const hostPlatform: Marketplace.Platform =
    process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
}
