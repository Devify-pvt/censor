import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { MarketplaceInstall } from "@opencode/core/marketplace/install"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { MarketplacePackage } from "@opencode/core/marketplace/package"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { Marketplace } from "@opencode/schema/marketplace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"

const encoder = new TextEncoder()
const bytes = (text: string) => encoder.encode(text)
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

const manifest = (overrides: Record<string, unknown> = {}): Marketplace.Manifest =>
  ({
    manifestVersion: 1,
    id: "devify.test",
    name: "Test",
    description: "A test plugin.",
    version: "1.0.0",
    author: "Devify",
    publisher: { id: "devify", name: "Devify" },
    logo: "logo.png",
    category: "development",
    minCensorVersion: "2.6.5",
    platforms: ["windows"],
    capabilities: {},
    permissions: ["mcp.connect"],
    ...overrides,
  }) as unknown as Marketplace.Manifest

const files = () => new Map([["logo.png", bytes("logo")]])

const source = (overrides: Record<string, unknown> = {}, checksums?: boolean): MarketplacePackage.Source => {
  const contents = files()
  return {
    manifest: manifest(overrides),
    files: contents,
    ...(checksums
      ? { checksums: new Map([...contents].map(([name, data]) => [name, sha256(data)] as const)) }
      : {}),
  }
}

const consent = () => Effect.succeed(true)

const keypair = () => generateKeyPairSync("ed25519")
const pem = (pair: ReturnType<typeof keypair>) => pair.publicKey.export({ type: "spki", format: "pem" }).toString()

// The publisher signs the manifest plus every file hash, exactly as the package format requires.
const signed = (input: MarketplacePackage.Source, pair: ReturnType<typeof keypair>): MarketplacePackage.Source => {
  const contents = input.files
  const checksums = new Map([...contents].map(([name, data]) => [name, sha256(data)] as const))
  const payload = MarketplaceSignature.payload({ manifest: input.manifest, checksums })
  return {
    ...input,
    checksums,
    signature: {
      publisher: "devify",
      keyID: "k1",
      publicKey: pem(pair),
      signature: sign(null, Buffer.from(payload), pair.privateKey).toString("base64"),
    },
  }
}

// A fresh temp root and service graph per test: the installer writes only below it.
const run = <A, E>(
  body: (root: string) => Effect.Effect<A, E, MarketplaceInstall.Service | MarketplaceInstalled.Service | MarketplaceTrust.Service>,
) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const dependencies = LayerNode.compile(
      LayerNode.group([MarketplaceInstalled.node, Bus.node, Database.node, MarketplaceTrust.node]),
    )
    const layer = MarketplaceInstall.make(tmp.path).pipe(Layer.provideMerge(dependencies))
    // The layer provides every dependency; Effect v4 keeps the requirement union invariant, so pin it.
    return yield* body(tmp.path).pipe(Effect.provide(layer)) as Effect.Effect<A, E, never>
  }).pipe(Effect.scoped, Effect.runPromise)

describe("MarketplacePackage.validate", () => {
  test("accepts a well-formed package and rejects unsafe or incomplete ones", () =>
    run((root) => Effect.gen(function* () {
      const installer = yield* MarketplaceInstall.Service
      const valid = yield* MarketplacePackage.validate(source({}, true))
      expect(valid.manifest.id).toBe("devify.test" as Marketplace.ID)

      const traversal = yield* MarketplacePackage.validate({
        manifest: manifest(),
        files: new Map([["../escape.txt", bytes("x")]]),
      }).pipe(Effect.flip)
      expect(traversal).toBeInstanceOf(MarketplacePackage.Invalid)
      expect((traversal as MarketplacePackage.Invalid).code).toBe("path")

      const mismatch = yield* MarketplacePackage.validate({
        manifest: manifest(),
        files: files(),
        checksums: new Map([["logo.png", "0".repeat(64)]]),
      }).pipe(Effect.flip)
      expect((mismatch as MarketplacePackage.Invalid).code).toBe("checksum")

      const missing = yield* MarketplacePackage.validate({ manifest: manifest(), files: new Map() }).pipe(Effect.flip)
      expect((missing as MarketplacePackage.Invalid).code).toBe("missing")

      const badManifest = yield* MarketplacePackage.validate({ manifest: { ...manifest(), id: "Bad" }, files: files() }).pipe(
        Effect.flip,
      )
      expect((badManifest as MarketplacePackage.Invalid).code).toBe("manifest")
      expect(yield* Effect.promise(() => fs.readdir(root))).toEqual([])
      void installer
    })),
  )
})

describe("MarketplaceInstall", () => {
  test("installs a package, writes its files and records it", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const installed = yield* MarketplaceInstalled.Service
        const record = yield* installer.install({ source: source({}, true), consent })

        expect(record.state).toBe("enabled")
        const dir = installer.directory(record.id, record.version)
        expect(dir.startsWith(root)).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(path.join(dir, "logo.png"), "utf8"))).toBe("logo")
        expect(yield* installed.permissions(record.id)).toEqual(["mcp.connect"] as Marketplace.Permission[])
      }),
    ),
  )

  test("changes nothing when the user declines", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const installed = yield* MarketplaceInstalled.Service
        const error = yield* installer
          .install({ source: source(), consent: () => Effect.succeed(false) })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(MarketplaceInstall.Failed)
        expect((error as MarketplaceInstall.Failed).phase).toBe("consent")
        expect(yield* installed.list()).toEqual([])
        // A declined install writes nothing at all, not even the plugin directory.
        const created = yield* Effect.promise(() =>
          fs.readdir(path.join(root, "marketplace", "plugins")).catch(() => [] as string[]),
        )
        expect(created).toEqual([])
      }),
    ),
  )

  test("rolls back the files and the record when initialization fails", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const installed = yield* MarketplaceInstalled.Service
        const error = yield* installer
          .install({
            source: source(),
            consent,
            initialize: () => Effect.fail(new MarketplaceInstall.Failed({ id: "devify.test", phase: "initialize", message: "capability failed" })),
          })
          .pipe(Effect.flip)
        expect((error as MarketplaceInstall.Failed).phase).toBe("initialize")
        expect(yield* installed.list()).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(path.join(root, "marketplace", "plugins", "devify.test")))).toEqual([])
      }),
    ),
  )

  test("updates to a new version and removes the old files", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        yield* installer.install({ source: source(), consent })
        const updated = yield* installer.install({ source: source({ version: "2.0.0" }), consent })

        expect(String(updated.version)).toBe("2.0.0")
        const versions = yield* Effect.promise(() => fs.readdir(path.join(root, "marketplace", "plugins", "devify.test")))
        expect(versions).toEqual(["2.0.0"])
      }),
    ),
  )

  test("restores the previous version when an update fails", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const installed = yield* MarketplaceInstalled.Service
        yield* installer.install({ source: source(), consent })
        yield* installer
          .install({
            source: source({ version: "2.0.0" }),
            consent,
            initialize: () => Effect.fail(new MarketplaceInstall.Failed({ id: "devify.test", phase: "initialize", message: "nope" })),
          })
          .pipe(Effect.flip)

        expect(String((yield* installed.get("devify.test" as Marketplace.ID))?.version)).toBe("1.0.0")
        const versions = yield* Effect.promise(() => fs.readdir(path.join(root, "marketplace", "plugins", "devify.test")))
        expect(versions).toEqual(["1.0.0"])
      }),
    ),
  )

  test("rejects reinstalling the same version and keeps the current files", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        yield* installer.install({ source: source(), consent })
        const error = yield* installer
          .install({ source: source({ description: "changed" }), consent })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(MarketplaceSignature.Downgrade)

        const dir = installer.directory("devify.test" as Marketplace.ID, "1.0.0" as Marketplace.Version)
        expect(yield* Effect.promise(() => fs.readFile(path.join(dir, "logo.png"), "utf8"))).toBe("logo")
      }),
    ),
  )

  test("rejects a downgrade of an installed plugin", () =>
    run(() =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        yield* installer.install({ source: source({ version: "2.0.0" }), consent })
        const error = yield* installer.install({ source: source({ version: "1.0.0" }), consent }).pipe(Effect.flip)
        expect(error).toBeInstanceOf(MarketplaceSignature.Downgrade)
      }),
    ),
  )

  test("rejects an update that changes the publisher", () =>
    run(() =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        yield* installer.install({ source: source(), consent })
        const error = yield* installer
          .install({
            source: source({ version: "2.0.0", publisher: { id: "someone-else", name: "Someone Else" } }),
            consent,
          })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(MarketplaceInstall.PublisherChanged)
        expect(error).toMatchObject({ id: "devify.test", installed: "devify", offered: "someone-else" })
      }),
    ),
  )

  test("rejects an unsigned package when the policy requires a signature", () =>
    run(() =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const error = yield* installer
          .install({ source: source(), consent, trust: { requireSignature: true } })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(MarketplacePackage.Invalid)
        expect((error as MarketplacePackage.Invalid).code).toBe("signature")
      }),
    ),
  )

  test("verifies a signed package against the persistent trust store and keeps a confirmed publisher", () =>
    run(() =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        let asked = 0
        const confirm = () =>
          Effect.sync(() => {
            asked++
            return true
          })

        yield* installer.install({ source: signed(source(), pair), consent, trust: { confirm } })
        expect(asked).toBe(1)
        expect((yield* trust.history("devify")).map((entry) => [entry.keyID, entry.status])).toEqual([["k1", "trusted"]])

        // The stored key is now authoritative: the update needs no confirmation.
        yield* installer.install({ source: signed(source({ version: "2.0.0" }), pair), consent })
        expect(asked).toBe(1)
      }),
    ),
  )

  test("uninstalls the files and the record", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const installed = yield* MarketplaceInstalled.Service
        const record = yield* installer.install({ source: source(), consent })
        yield* installer.uninstall(record.id)

        expect(yield* installed.get(record.id)).toBeUndefined()
        expect(yield* Effect.promise(() => fs.readdir(path.join(root, "marketplace", "plugins", "devify.test")))).toEqual([])
      }),
    ),
  )

  test("reconciles files with records after a crash", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const installed = yield* MarketplaceInstalled.Service
        const record = yield* installer.install({ source: source(), consent })
        const plugins = path.join(root, "marketplace", "plugins")
        const pluginRoot = path.join(plugins, "devify.test")
        // A crashed update: staged and renamed files for a version the record never adopted.
        yield* Effect.promise(() => fs.mkdir(path.join(pluginRoot, "2.0.0.staging-crash"), { recursive: true }))
        yield* Effect.promise(() => fs.mkdir(path.join(pluginRoot, "2.0.0"), { recursive: true }))
        // A crashed same-version reinstall: the recorded version was moved aside.
        yield* Effect.promise(() => fs.rename(path.join(pluginRoot, "1.0.0"), path.join(pluginRoot, "1.0.0.previous-crash")))
        // A plugin directory whose record is gone is left alone: recovery never deletes unknown files.
        yield* Effect.promise(() => fs.mkdir(path.join(plugins, "devify.orphan", "1.0.0"), { recursive: true }))

        expect(yield* installer.recover()).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(pluginRoot))).toEqual(["1.0.0"])
        expect(yield* Effect.promise(() => fs.readFile(path.join(pluginRoot, "1.0.0", "logo.png"), "utf8"))).toBe("logo")
        expect((yield* Effect.promise(() => fs.readdir(plugins))).sort()).toEqual(["devify.orphan", "devify.test"])
        expect(String((yield* installed.get(record.id))?.version)).toBe("1.0.0")
      }),
    ),
  )

  test("reports a record whose files cannot be reconciled", () =>
    run((root) =>
      Effect.gen(function* () {
        const installer = yield* MarketplaceInstall.Service
        const record = yield* installer.install({ source: source(), consent })
        yield* Effect.promise(() => fs.rm(path.join(root, "marketplace", "plugins", "devify.test"), { recursive: true }))
        expect(yield* installer.recover()).toEqual([record.id])
      }),
    ),
  )
})
