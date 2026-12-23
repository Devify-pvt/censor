import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema } from "effect"
import { MarketplaceManifest } from "./manifest.js"

export namespace MarketplacePackage {
  /** An untrusted package before validation: the parsed `plugin.json` and its files. */
  export interface Source {
    readonly manifest: unknown
    readonly files: ReadonlyMap<string, Uint8Array>
    /** SHA-256 hex per package-relative path, when the package ships checksums. */
    readonly checksums?: ReadonlyMap<string, string>
  }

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
  export const validate = Effect.fn("MarketplacePackage.validate")(function* (source: Source) {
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

    if (source.checksums) {
      for (const [path, bytes] of source.files) {
        const expected = source.checksums.get(path)
        if (!expected) return yield* new Invalid({ code: "checksum", path, message: "The package has no checksum for this file." })
        if ((yield* sha256(bytes)) !== expected.toLowerCase())
          return yield* new Invalid({ code: "checksum", path, message: "Checksum mismatch." })
      }
    }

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
