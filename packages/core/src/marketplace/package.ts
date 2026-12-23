import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema } from "effect"
import { MarketplaceManifest } from "./manifest.js"
import { MarketplaceSignature } from "./signature.js"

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

  export interface Options {
    /** Trusted publisher keys. An empty list means every signed package comes from an untrusted publisher. */
    readonly keys?: ReadonlyArray<MarketplaceSignature.Key>
    /** The installed version, for downgrade protection. */
    readonly currentVersion?: string
    /** Rejects an unsigned package; set wherever a signature is mandatory. */
    readonly requireSignature?: boolean
    /** Explicit user confirmation for a publisher that is not trusted yet. */
    readonly confirm?: (publisher: string, keyID: string) => Effect.Effect<boolean>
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

  const safe = (path: string) =>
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
      if (!safe(path)) return yield* new Invalid({ code: "path", path, message: "Unsafe package path." })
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
      yield* MarketplaceSignature.verify({
        manifest: source.manifest,
        checksums: hashes,
        signature: source.signature,
        keys: options.keys ?? [],
        confirm: options.confirm,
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
}
