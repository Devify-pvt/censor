import { Marketplace } from "@opencode/schema/marketplace"
import { createHash } from "node:crypto"
import { Channel, Effect, Schema, Stream } from "effect"
import { Tar } from "effect/encoding"
import { MarketplacePackage } from "./package.js"
import { MarketplaceSignature } from "./signature.js"

/**
 * The signed plugin package: one deterministic USTAR archive holding the manifest, the publisher's
 * signature metadata, and every package file at its package-relative path. The signature covers
 * the canonical manifest and the SHA-256 of every decoded file (never a hash list shipped in the
 * archive), so the existing `MarketplaceSignature` verification is the only verifier.
 *
 * Layout (format 1):
 *   plugin.json     the manifest, canonical JSON
 *   signature.json  { format, publisher, keyID, publicKey?, signature }
 *   <path>          every other regular file, at its package-relative path
 *
 * Decoding is strict: regular files only (no symlinks, hardlinks or devices), unique safe paths,
 * and explicit entry, per-file, total and archive limits.
 */
export namespace MarketplacePackageFile {
  export const FORMAT = 1
  export const MANIFEST = "plugin.json"
  export const METADATA = "signature.json"

  export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
  export const MAX_ENTRIES = MarketplacePackage.MAX_FILES + 2
  export const MAX_MANIFEST_BYTES = 1024 * 1024
  export const MAX_METADATA_BYTES = 64 * 1024

  export class Invalid extends Schema.TaggedError<Invalid>()("MarketplacePackageFileInvalid", {
    code: Schema.String,
    path: Schema.String,
    message: Schema.String,
  }) {}

  export interface Metadata extends Schema.Schema.Type<typeof Metadata> {}
  export const Metadata = Schema.Struct({
    format: Schema.Int,
    publisher: Marketplace.Publisher,
    keyID: Schema.String,
    /** The publisher's Ed25519 public key; only used for an unknown key after confirmation. */
    publicKey: Schema.String.pipe(Schema.optional),
    /** Base64 Ed25519 signature over the canonical manifest and file hashes. */
    signature: Schema.String,
  }).annotate({ identifier: "Marketplace.PackageMetadata" })

  /** A decoded package: the existing installer source plus the metadata it came with. */
  export interface Decoded {
    readonly source: MarketplacePackage.Source
    readonly metadata: Metadata
    /** SHA-256 of the archive bytes, lowercase hex. */
    readonly checksum: string
  }

  const encoder = new TextEncoder()

  const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

  export const checksum = sha256

  const concat = (chunks: ReadonlyArray<Uint8Array>) => {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    const output = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      output.set(chunk, offset)
      offset += chunk.byteLength
    }
    return output
  }

  // Fixed metadata keeps the archive byte-for-byte deterministic for the same input.
  const FIXED = { mode: 0o644, uid: 0, gid: 0, uname: "", gname: "", mtime: new Date(0) } as const

  const reserved = (path: string) => path === MANIFEST || path === METADATA

  export const encode = Effect.fn("MarketplacePackageFile.encode")(function* (input: {
    readonly manifest: unknown
    readonly files: ReadonlyMap<string, Uint8Array>
    readonly metadata: Metadata
  }) {
    const files = [...input.files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    let total = 0
    for (const [path, bytes] of files) {
      if (!MarketplacePackage.safePath(path)) return yield* new Invalid({ code: "path", path, message: "Unsafe package path." })
      if (reserved(path))
        return yield* new Invalid({ code: "reserved", path, message: `${path} is package metadata, not a file.` })
      if (bytes.byteLength > MarketplacePackage.MAX_FILE_BYTES)
        return yield* new Invalid({ code: "size", path, message: "File is larger than 8 MiB." })
      total += bytes.byteLength
    }
    if (files.length > MarketplacePackage.MAX_FILES)
      return yield* new Invalid({
        code: "files",
        path: "$",
        message: `A package holds at most ${MarketplacePackage.MAX_FILES} files.`,
      })
    if (total > MarketplacePackage.MAX_TOTAL_BYTES)
      return yield* new Invalid({ code: "size", path: "$", message: "The package is larger than 32 MiB." })

    const entries = [
      Tar.file(METADATA, encoder.encode(MarketplaceSignature.canonical(input.metadata)), FIXED),
      Tar.file(MANIFEST, encoder.encode(MarketplaceSignature.canonical(input.manifest)), FIXED),
      ...files.map(([path, bytes]) => Tar.file(path, bytes, FIXED)),
    ]
    const chunks = yield* Channel.runCollect(Channel.pipeTo(Channel.fromIterableArray(entries), Tar.encode()))
    return concat(chunks.flatMap((chunk) => chunk))
  })

  export const decode = Effect.fn("MarketplacePackageFile.decode")(function* (archive: Uint8Array) {
    if (archive.byteLength > MAX_ARCHIVE_BYTES)
      return yield* new Invalid({
        code: "size",
        path: "$",
        message: `The package archive is larger than ${MAX_ARCHIVE_BYTES} bytes.`,
      })
    const files = new Map<string, Uint8Array>()
    const seen = new Set<string>()
    let manifest: unknown
    let metadataBytes: Uint8Array | undefined
    let total = 0
    let count = 0

    // Entry bodies are streams that must be drained before the decoder advances, so the archive
    // is consumed entry by entry rather than collected first.
    const consume = (entry: Tar.Entry<Tar.TarError>) =>
      Effect.gen(function* () {
        const path = entry.header.path
        if (entry.header.type === "Directory") return
        if (entry.header.type !== "File")
          return yield* new Invalid({
            code: "type",
            path,
            message: `Only regular files are allowed; ${entry.header.type} entries are rejected.`,
          })
        if (!MarketplacePackage.safePath(path))
          return yield* new Invalid({ code: "path", path, message: "Unsafe package path." })
        if (seen.has(path))
          return yield* new Invalid({ code: "duplicate", path, message: "The package contains this path twice." })
        seen.add(path)
        count++
        if (count > MAX_ENTRIES)
          return yield* new Invalid({ code: "files", path: "$", message: `A package holds at most ${MAX_ENTRIES} entries.` })

        if (path === MANIFEST && entry.header.size > MAX_MANIFEST_BYTES)
          return yield* new Invalid({ code: "size", path, message: "The manifest is too large." })
        if (path === METADATA && entry.header.size > MAX_METADATA_BYTES)
          return yield* new Invalid({ code: "size", path, message: "The signature metadata is too large." })
        if (path !== MANIFEST && path !== METADATA) {
          if (entry.header.size > MarketplacePackage.MAX_FILE_BYTES)
            return yield* new Invalid({ code: "size", path, message: "File is larger than 8 MiB." })
          total += entry.header.size
          if (total > MarketplacePackage.MAX_TOTAL_BYTES)
            return yield* new Invalid({ code: "size", path: "$", message: "The package is larger than 32 MiB." })
        }

        const bytes = concat([...(yield* Stream.runCollect(entry.body))])
        if (path === MANIFEST) {
          manifest = yield* parse(bytes, path)
          return
        }
        if (path === METADATA) {
          metadataBytes = bytes
          return
        }
        files.set(path, bytes)
      })

    yield* Channel
      .runForEach(Channel.pipeTo(Channel.fromIterableArray([archive]), Tar.decode()), (entries) =>
        Effect.forEach(entries, consume, { discard: true, concurrency: 1 }),
      )
      .pipe(
        Effect.catchTag("TarError", (error) =>
          Effect.fail(new Invalid({ code: "archive", path: "$", message: error.message })),
        ),
      )

    if (manifest === undefined)
      return yield* new Invalid({ code: "missing", path: MANIFEST, message: "The package has no manifest." })
    if (!metadataBytes)
      return yield* new Invalid({ code: "missing", path: METADATA, message: "The package has no signature metadata." })
    const metadata = yield* Schema.decodeUnknownEffect(Metadata)(yield* parse(metadataBytes, METADATA)).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({ code: "metadata", path: METADATA, message: `Invalid signature metadata: ${error.message}` }),
      ),
    )
    if (metadata.format !== FORMAT)
      return yield* new Invalid({
        code: "format",
        path: METADATA,
        message: `Unsupported package format ${metadata.format}; this build reads format ${FORMAT}.`,
      })

    const checksums = new Map([...files].map(([path, bytes]) => [path, sha256(bytes)] as const))
    return {
      source: {
        manifest,
        files,
        checksums,
        signature: {
          publisher: metadata.publisher.id,
          keyID: metadata.keyID,
          ...(metadata.publicKey ? { publicKey: metadata.publicKey } : {}),
          signature: metadata.signature,
        },
      },
      metadata,
      checksum: sha256(archive),
    } satisfies Decoded
  })

  const parse = (bytes: Uint8Array, path: string) =>
    Effect.gen(function* () {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      const decoded = yield* Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: () => new Invalid({ code: "json", path, message: "The entry is not valid JSON." }),
      })
      return decoded
    })
}




