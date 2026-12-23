import { describe, expect, test } from "bun:test"
import { Channel, Effect } from "effect"
import { Tar } from "effect/encoding"
import { MarketplacePackageFile } from "@opencode/core/marketplace/package-file"

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)

const manifest = {
  manifestVersion: 1,
  id: "devify.packaged",
  name: "Packaged",
  description: "A packaged plugin.",
  version: "1.0.0",
  author: "Devify",
  publisher: { id: "devify", name: "Devify" },
  logo: "logo.png",
  category: "development",
  minCensorVersion: "2.6.5",
  platforms: ["windows"],
  capabilities: {},
  permissions: [],
}

const metadata: MarketplacePackageFile.Metadata = {
  format: 1,
  publisher: { id: "devify", name: "Devify" },
  keyID: "k1",
  publicKey: "pem",
  signature: "c2ln",
}

const files = () => new Map([
  ["logo.png", bytes("logo")],
  ["README.md", bytes("readme")],
])

const concat = (chunks: ReadonlyArray<Uint8Array>) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

// Builds an arbitrary archive, so a test can smuggle in what the encoder refuses to produce.
const archive = (entries: ReadonlyArray<Tar.Entry>) =>
  Effect.runPromise(
    Channel.runCollect(Channel.pipeTo(Channel.fromIterableArray(entries), Tar.encode())).pipe(
      Effect.map((chunks) => concat(chunks.flatMap((chunk) => chunk))),
    ),
  )

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

describe("MarketplacePackageFile", () => {
  test("round-trips a package and encodes deterministically", async () => {
    const first = await run(MarketplacePackageFile.encode({ manifest, files: files(), metadata }))
    const second = await run(MarketplacePackageFile.encode({ manifest, files: new Map([...files()].reverse()), metadata }))
    expect([...first]).toEqual([...second])

    const decoded = await run(MarketplacePackageFile.decode(first))
    expect(decoded.source.manifest).toEqual(manifest as never)
    expect([...decoded.source.files.keys()].sort()).toEqual(["README.md", "logo.png"])
    expect(decoded.source.checksums?.get("logo.png")).toBe(MarketplacePackageFile.checksum(bytes("logo")))
    expect(decoded.source.signature).toEqual({
      publisher: "devify",
      keyID: "k1",
      publicKey: "pem",
      signature: "c2ln",
    })
    expect(decoded.checksum).toBe(MarketplacePackageFile.checksum(first))
  })

  test("rejects path traversal and absolute paths", async () => {
    const traversal = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
      Tar.file("../escape.txt", bytes("x")),
    ])
    expect((await run(MarketplacePackageFile.decode(traversal).pipe(Effect.flip))).code).toBe("path")

    const absolute = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
      Tar.file("/etc/passwd", bytes("x")),
    ])
    expect((await run(MarketplacePackageFile.decode(absolute).pipe(Effect.flip))).code).toBe("path")
  })

  test("rejects duplicate paths", async () => {
    const duplicate = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
      Tar.file("logo.png", bytes("one")),
      Tar.file("logo.png", bytes("two")),
    ])
    expect((await run(MarketplacePackageFile.decode(duplicate).pipe(Effect.flip))).code).toBe("duplicate")
  })

  test("rejects symlinks and hardlinks", async () => {
    const symlink = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
      Tar.symlink("logo.png", "outside.png"),
    ])
    expect((await run(MarketplacePackageFile.decode(symlink).pipe(Effect.flip))).code).toBe("type")

    const hardlink = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
      Tar.file("logo.png", bytes("logo")),
      Tar.hardlink("copy.png", "logo.png"),
    ])
    expect((await run(MarketplacePackageFile.decode(hardlink).pipe(Effect.flip))).code).toBe("type")
  })

  test("rejects an oversized file before reading it", async () => {
    const oversized = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
      Tar.file("big.bin", new Uint8Array(8 * 1024 * 1024 + 1)),
    ])
    expect((await run(MarketplacePackageFile.decode(oversized).pipe(Effect.flip))).code).toBe("size")
  })

  test("rejects malformed metadata, a bad format version, and missing entries", async () => {
    const badManifest = await archive([
      Tar.file("plugin.json", bytes("{ not json")),
      Tar.file("signature.json", encoder.encode(JSON.stringify(metadata))),
    ])
    expect((await run(MarketplacePackageFile.decode(badManifest).pipe(Effect.flip))).code).toBe("json")

    const future = await archive([
      Tar.file("plugin.json", encoder.encode(JSON.stringify(manifest))),
      Tar.file("signature.json", encoder.encode(JSON.stringify({ ...metadata, format: 2 }))),
    ])
    expect((await run(MarketplacePackageFile.decode(future).pipe(Effect.flip))).code).toBe("format")

    const empty = await archive([])
    expect((await run(MarketplacePackageFile.decode(empty).pipe(Effect.flip))).code).toBe("missing")
  })
})


