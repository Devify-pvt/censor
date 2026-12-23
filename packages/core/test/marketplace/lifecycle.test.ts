import { describe, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { MarketplaceMcp } from "@opencode/core/marketplace/capabilities/mcp"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { MarketplaceInstall } from "@opencode/core/marketplace/install"
import { MarketplaceLifecycle } from "@opencode/core/marketplace/lifecycle"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { PermissionTable } from "@opencode/core/marketplace/sql"
import { Mcp } from "@opencode/core/mcp/index"
import { Marketplace } from "@opencode/schema/marketplace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestDatabase } from "../lib/database"
import { tmpdirScoped } from "../fixture/tmpdir"

// The real installer, installed records, trust store and MCP capability over the test database and
// temp filesystem. Only the MCP registry and the credential store are in-memory boundaries.
const mcpRegistry = () => {
  const servers = new Map<string, { name: string; config: unknown }>()
  const refuse = new Set<string>()
  const layer = Layer.mock(Mcp.Service, {
    servers: () =>
      Effect.succeed([...servers.values()].map((server) => ({ ...server, status: { status: "pending" } })) as never),
    add: (name: string, config: Parameters<Mcp.Interface["add"]>[1]) =>
      refuse.has(String(name))
        ? Effect.die(new Error(`refused ${name}`))
        : Effect.sync(() => {
            servers.set(String(name), { name: String(name), config })
          }),
    remove: (name: string) =>
      Effect.sync(() => {
        servers.delete(String(name))
      }),
  })
  return { servers, refuse, layer }
}

const credentialRegistry = () => {
  const store = new Map<string, Credential.Info>()
  let sequence = 0
  const layer = Layer.mock(Credential.Service, {
    list: (integrationID) =>
      Effect.sync(() => [...store.values()].filter((entry) => entry.integrationID === integrationID)),
    create: (input) =>
      Effect.sync(() => {
        const info = new Credential.Info({
          id: Credential.ID.make(`cred_${++sequence}`),
          integrationID: input.integrationID,
          label: input.label ?? "",
          value: input.value,
        })
        store.set(info.id, info)
        return info
      }),
    remove: (id) =>
      Effect.sync(() => {
        store.delete(id)
      }),
  })
  return { store, layer }
}

interface Toolkit {
  readonly root: string
  readonly mcp: ReturnType<typeof mcpRegistry>
  readonly credentials: ReturnType<typeof credentialRegistry>
}

type Services =
  | MarketplaceLifecycle.Service
  | MarketplaceTrust.Service
  | MarketplaceInstalled.Service
  | Credential.Service
  | Database.Service

const run = <A, E>(body: (toolkit: Toolkit) => Effect.Effect<A, E, Services>) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const toolkit: Toolkit = { root: tmp.path, mcp: mcpRegistry(), credentials: credentialRegistry() }
    const layers = LayerNode.compile(
      LayerNode.group([
        MarketplaceLifecycle.node,
        MarketplaceTrust.node,
        MarketplaceInstalled.node,
        Credential.node,
        Database.node,
      ]),
      {
        replacements: [
          Database.node.replace(TestDatabase.layer),
          Global.node.replace(
            Global.layerWith({
              data: tmp.path,
              cache: tmp.path,
              config: tmp.path,
              state: tmp.path,
              tmp: tmp.path,
              bin: path.join(tmp.path, "bin"),
              log: path.join(tmp.path, "log"),
              repos: path.join(tmp.path, "repos"),
            }),
          ),
          Mcp.node.replace(toolkit.mcp.layer),
          Credential.node.replace(toolkit.credentials.layer),
        ],
      },
    )
    // A test that does not handle an error itself fails with it instead of passing silently.
    return yield* body(toolkit).pipe(Effect.provide(layers, { local: true }), Effect.orDie)
  }).pipe(Effect.scoped, Effect.runPromise)

const bytes = (text: string) => new TextEncoder().encode(text)
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

const keypair = () => generateKeyPairSync("ed25519")
const pem = (publicKey: KeyObject) => publicKey.export({ type: "spki", format: "pem" }).toString()

const manifest = (overrides: Record<string, unknown> = {}): Marketplace.Manifest =>
  ({
    manifestVersion: 1,
    id: "devify.life",
    name: "Life",
    description: "A lifecycle plugin.",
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
  }) as unknown as Marketplace.Manifest

const source = (overrides: Record<string, unknown> = {}) => ({
  manifest: manifest(overrides),
  files: new Map([["logo.png", bytes("logo")]]),
})

const signed = (
  input: ReturnType<typeof source>,
  pair: ReturnType<typeof keypair>,
  identity: { publisher: string; keyID: string } = { publisher: "devify", keyID: "k1" },
) => {
  const checksums = new Map([...input.files].map(([name, data]) => [name, sha256(data)] as const))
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

const trustKey = (trust: MarketplaceTrust.Interface, pair: ReturnType<typeof keypair>, keyID = "k1") =>
  trust.trust({ publisherID: "devify", publisherName: "Devify", keyID, publicKey: pem(pair.publicKey) })

const consent = () => Effect.succeed(true)
const id = "devify.life" as Marketplace.ID
const pluginRoot = (root: string) => path.join(root, "marketplace", "plugins", id)
const notes = { id: "notes", name: "Notes", transport: { type: "stdio", command: ["notes-mcp"] } }
const remote = { id: "remote", name: "Remote", transport: { type: "http", url: "https://mcp.example.com/mcp" } }
const legacy = { id: "legacy", name: "Legacy", transport: { type: "sse", url: "https://legacy.example.com/sse" } }

describe("MarketplaceLifecycle", () => {
  test("installs, activates and records a signed plugin", () =>
    run(({ mcp }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)

        const record = yield* lifecycle.install({
          source: signed(source({ capabilities: { mcp: [notes] }, permissions: ["mcp.connect"] }), pair),
          consent,
        })
        expect(record.state).toBe("enabled")
        expect(record.active).toBe(true)
        expect(mcp.servers.has(MarketplaceMcp.serverName(id, "notes"))).toBe(true)
        expect((yield* lifecycle.lifecycle(id))?._tag).toBe("Active")
      }),
    ))

  test("rolls files, records and registrations back when activation fails", () =>
    run(({ mcp, root }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)

        const exit = yield* lifecycle
          .install({
            source: signed(source({ capabilities: { mcp: [legacy] }, permissions: ["mcp.connect"] }), pair),
            consent,
          })
          .pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        expect(yield* installed.get(id)).toBeUndefined()
        expect(mcp.servers.size).toBe(0)
        const versions = yield* Effect.promise(() => fs.readdir(pluginRoot(root)).catch(() => [] as string[]))
        expect(versions).toEqual([])
      }),
    ))

  test("disable keeps credentials and grants, enable reactivates", () =>
    run(({ mcp }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const credentials = yield* Credential.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const input = signed(
          source({
            authentication: [{ id: "key", type: "api-key", label: "API key", header: "Authorization" }],
            capabilities: { mcp: [{ ...remote, auth: "key" }] },
            permissions: ["mcp.connect"],
          }),
          pair,
        )
        yield* credentials.create({
          integrationID: MarketplaceMcp.integrationID(id, "key"),
          value: { type: "key", key: "secret" },
        })
        yield* lifecycle.install({ source: input, consent })
        const server = MarketplaceMcp.serverName(id, "remote")

        const disabled = yield* lifecycle.disable(id)
        expect(disabled.state).toBe("disabled")
        expect(disabled.active).toBe(false)
        expect(mcp.servers.has(server)).toBe(false)
        expect(yield* credentials.list(MarketplaceMcp.integrationID(id, "key"))).toHaveLength(1)
        expect(yield* installed.permissions(id)).toEqual(["mcp.connect"])

        const enabled = yield* lifecycle.enable(id)
        expect(enabled.active).toBe(true)
        expect(mcp.servers.has(server)).toBe(true)
        expect(yield* credentials.list(MarketplaceMcp.integrationID(id, "key"))).toHaveLength(1)
      }),
    ))

  test("refuses to enable when a permission grant is missing", () =>
    run(() =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const database = yield* Database.Service
        yield* lifecycle.install({ source: source({ permissions: ["mcp.connect"] }), consent })
        yield* lifecycle.disable(id)
        // The grant disappeared behind the lifecycle's back (a manual edit or a failed migration).
        yield* database.db.delete(PermissionTable).where(eq(PermissionTable.plugin_id, id)).run().pipe(Effect.orDie)

        const error = yield* lifecycle.enable(id).pipe(Effect.flip)
        expect(error).toBeInstanceOf(MarketplaceLifecycle.PermissionMissing)
        expect((error as MarketplaceLifecycle.PermissionMissing).permissions).toEqual(["mcp.connect"])
        expect((yield* lifecycle.lifecycle(id))?._tag).toBe("Installed")
      }),
    ))

  test("uninstall honors the credential cleanup policy", () =>
    run(() =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const credentials = yield* Credential.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const input = signed(
          source({
            authentication: [{ id: "key", type: "api-key", label: "API key" }],
            capabilities: { mcp: [{ ...notes, auth: "key" }] },
            permissions: ["mcp.connect"],
          }),
          pair,
        )
        yield* credentials.create({
          integrationID: MarketplaceMcp.integrationID(id, "key"),
          value: { type: "key", key: "secret" },
        })

        yield* lifecycle.install({ source: input, consent })
        yield* lifecycle.uninstall(id, { credentials: "keep" })
        expect(yield* installed.get(id)).toBeUndefined()
        expect(yield* credentials.list(MarketplaceMcp.integrationID(id, "key"))).toHaveLength(1)

        // A later reinstall can still use the kept credential, and an explicit remove clears it.
        yield* lifecycle.install({ source: input, consent })
        yield* lifecycle.uninstall(id)
        expect(yield* credentials.list(MarketplaceMcp.integrationID(id, "key"))).toHaveLength(0)
      }),
    ))

  test("update switches the package and the runtime registrations", () =>
    run(({ mcp, root }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        yield* lifecycle.install({
          source: signed(source({ capabilities: { mcp: [notes] }, permissions: ["mcp.connect"] }), pair),
          consent,
        })

        const updated = yield* lifecycle.update({
          source: signed(source({ version: "2.0.0", capabilities: { mcp: [remote] }, permissions: ["mcp.connect"] }), pair),
          consent,
        })
        expect(String(updated.version)).toBe("2.0.0")
        expect(updated.active).toBe(true)
        expect([...mcp.servers.keys()]).toEqual([MarketplaceMcp.serverName(id, "remote")])
        expect(yield* Effect.promise(() => fs.readdir(pluginRoot(root)))).toEqual(["2.0.0"])
        expect((yield* installed.audit(id)).map((entry) => entry.action)).toContain("update.start")
        expect((yield* installed.audit(id)).map((entry) => entry.action)).toContain("update.complete")
      }),
    ))

  test("update restores the previous package and runtime when activation fails", () =>
    run(({ mcp }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        yield* lifecycle.install({
          source: signed(source({ capabilities: { mcp: [notes] }, permissions: ["mcp.connect"] }), pair),
          consent,
        })

        const exit = yield* lifecycle
          .update({
            source: signed(source({ version: "2.0.0", capabilities: { mcp: [legacy] }, permissions: ["mcp.connect"] }), pair),
            consent,
          })
          .pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        const record = yield* installed.get(id)
        expect(String(record?.version)).toBe("1.0.0")
        expect(record?.active).toBe(true)
        expect([...mcp.servers.keys()]).toEqual([MarketplaceMcp.serverName(id, "notes")])
        expect((yield* installed.audit(id)).map((entry) => entry.action)).toContain("update.failed")
      }),
    ))

  test("rejects a publisher change and a revoked publisher", () =>
    run(() =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        yield* lifecycle.install({ source: signed(source(), pair), consent })

        const changed = yield* lifecycle
          .update({
            source: source({ version: "2.0.0", publisher: { id: "someone-else", name: "Someone Else" } }),
            consent,
          })
          .pipe(Effect.flip)
        expect(changed).toBeInstanceOf(MarketplaceInstall.PublisherChanged)

        yield* lifecycle.disable(id)
        yield* trust.revoke("k1")
        const revoked = yield* lifecycle.enable(id).pipe(Effect.flip)
        expect(revoked).toBeInstanceOf(MarketplaceSignature.Revoked)
      }),
    ))

  test("recover finishes an interrupted uninstall and rebuilds an interrupted update", () =>
    run(({ mcp, root }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        yield* lifecycle.install({
          source: signed(source({ capabilities: { mcp: [notes] }, permissions: ["mcp.connect"] }), pair),
          consent,
        })

        // A crash mid-update: the journal is durable, the runtime is gone.
        yield* installed.beginUpdate(id, { from: "1.0.0" as Marketplace.Version, target: "2.0.0" as Marketplace.Version })
        mcp.servers.clear()
        yield* lifecycle.recover()
        expect(yield* installed.journal(id)).toBeUndefined()
        expect((yield* installed.get(id))?.active).toBe(true)
        expect(mcp.servers.has(MarketplaceMcp.serverName(id, "notes"))).toBe(true)

        // A crash mid-uninstall: files and record must both go, credentials stay.
        yield* installed.apply(id, { type: "uninstall" })
        mcp.servers.clear()
        yield* lifecycle.recover()
        expect(yield* installed.get(id)).toBeUndefined()
        const versions = yield* Effect.promise(() => fs.readdir(pluginRoot(root)).catch(() => [] as string[]))
        expect(versions).toEqual([])
      }),
    ))

  test("serializes operations on one plugin", () =>
    run(({ mcp }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        yield* lifecycle.install({
          source: signed(source({ capabilities: { mcp: [notes] }, permissions: ["mcp.connect"] }), pair),
          consent,
        })

        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const updating = yield* lifecycle
          .update({
            source: signed(source({ version: "2.0.0", capabilities: { mcp: [notes] }, permissions: ["mcp.connect"] }), pair),
            consent: () =>
              Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.as(true)),
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(entered)

        // The disable waits for the update's lock instead of interleaving with it.
        const disabling = yield* lifecycle.disable(id).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(disabling.pollUnsafe()).toBeUndefined()
        expect((yield* installed.get(id))?.active).toBe(true)

        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(updating)
        yield* Fiber.join(disabling)
        expect((yield* installed.get(id))?.state).toBe("disabled")
        expect(mcp.servers.size).toBe(0)
      }),
    ))

  test("registers nothing when one MCP server fails during install", () =>
    run(({ mcp }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        mcp.refuse.add(MarketplaceMcp.serverName(id, "remote"))

        const exit = yield* lifecycle
          .install({
            source: signed(source({ capabilities: { mcp: [notes, remote] }, permissions: ["mcp.connect"] }), pair),
            consent,
          })
          .pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
        expect(yield* installed.get(id)).toBeUndefined()
        expect(mcp.servers.size).toBe(0)
      }),
    ))

  test("recover follows the credential policy an interrupted uninstall persisted", () =>
    run(({ mcp, root }) =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service
        const credentials = yield* Credential.Service
        const trust = yield* MarketplaceTrust.Service
        const pair = keypair()
        yield* trustKey(trust, pair)
        const input = signed(
          source({
            authentication: [{ id: "key", type: "api-key", label: "API key" }],
            capabilities: { mcp: [{ ...notes, auth: "key" }] },
            permissions: ["mcp.connect"],
          }),
          pair,
        )
        yield* credentials.create({
          integrationID: MarketplaceMcp.integrationID(id, "key"),
          value: { type: "key", key: "secret" },
        })
        yield* lifecycle.install({ source: input, consent })

        // A crash after the policy was journaled and the state moved, before anything was removed.
        yield* installed.beginUninstall(id, "remove")
        yield* installed.apply(id, { type: "uninstall" })
        mcp.servers.clear()

        yield* lifecycle.recover()
        expect(yield* installed.get(id)).toBeUndefined()
        expect(yield* credentials.list(MarketplaceMcp.integrationID(id, "key"))).toHaveLength(0)
        expect(yield* Effect.promise(() => fs.readdir(pluginRoot(root)).catch(() => [] as string[]))).toEqual([])
        // Recovery is idempotent.
        yield* lifecycle.recover()
      }),
    ))

  test("is idempotent for enable, disable and uninstall, and keeps the audit history", () =>
    run(() =>
      Effect.gen(function* () {
        const lifecycle = yield* MarketplaceLifecycle.Service
        const installed = yield* MarketplaceInstalled.Service

        yield* lifecycle.install({ source: source(), consent })
        expect((yield* lifecycle.disable(id)).state).toBe("disabled")
        expect((yield* lifecycle.disable(id)).state).toBe("disabled")
        expect((yield* lifecycle.enable(id)).active).toBe(true)
        expect((yield* lifecycle.enable(id)).active).toBe(true)
        yield* lifecycle.uninstall(id)
        yield* lifecycle.uninstall(id)
        expect(yield* installed.get(id)).toBeUndefined()
        // Audit history outlives the record.
        expect((yield* installed.audit(id)).map((entry) => entry.action)).toEqual(
          expect.arrayContaining(["install", "deactivate", "activate", "uninstall"]),
        )
      }),
    ))
})






