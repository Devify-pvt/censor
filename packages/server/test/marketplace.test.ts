import { afterAll, describe, expect, setDefaultTimeout } from "bun:test"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { Credential } from "@opencode/core/credential"
import { MarketplaceMcp } from "@opencode/core/marketplace/capabilities/mcp"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { MarketplacePackageFile } from "@opencode/core/marketplace/package-file"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { Marketplace } from "@opencode/schema/marketplace"
import { Context, Effect, Scope } from "effect"
import { Base64 } from "effect/encoding"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { recoverMarketplace } from "../src/process"

// Every test here boots a full Location and route graph; the default 5 s is too tight on Windows.
setDefaultTimeout(60_000)

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const bytes = (text: string) => new TextEncoder().encode(text)
const keypair = () => generateKeyPairSync("ed25519")
const pem = (publicKey: KeyObject) => publicKey.export({ type: "spki", format: "pem" }).toString()

const manifest = (overrides: Record<string, unknown> = {}) =>
  ({
    manifestVersion: 1,
    id: "devify.api",
    name: "API plugin",
    description: "A plugin installed through the API.",
    version: "1.0.0",
    author: "Devify",
    publisher: { id: "devify", name: "Devify" },
    logo: "logo.png",
    category: "development",
    minCensorVersion: "2.6.5",
    platforms: ["windows"],
    capabilities: {
      mcp: [{ id: "notes", name: "Notes", transport: { type: "stdio", command: ["notes-mcp"] } }],
    },
    permissions: ["mcp.connect"],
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

const body = (input: ReturnType<typeof signed>, options: { confirm?: boolean } = {}) => ({
  manifest: input.manifest,
  files: Object.fromEntries([...input.files].map(([name, data]) => [name, Base64.encode(data)])),
  ...(input.checksums ? { checksums: Object.fromEntries(input.checksums) } : {}),
  signature: input.signature,
  consent: true,
  ...(options.confirm ? { confirmPublisher: true } : {}),
})

// A signed package archive, exactly as the publisher workflow produces it.
const packageOf = (pair: ReturnType<typeof keypair>, overrides: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const input = source(overrides)
    const checksums = new Map([...input.files].map(([name, data]) => [name, sha256(data)] as const))
    const payload = MarketplaceSignature.payload({ manifest: input.manifest, checksums })
    return yield* MarketplacePackageFile.encode({
      manifest: input.manifest,
      files: input.files,
      metadata: {
        format: 1,
        publisher: { id: "devify", name: "Devify" },
        keyID: "k1",
        publicKey: pem(pair.publicKey),
        signature: sign(null, Buffer.from(payload), pair.privateKey).toString("base64"),
      },
    })
  })

interface Server {
  readonly handler: (request: Request) => Promise<Response>
  readonly trust: MarketplaceTrust.Interface
  readonly installed: MarketplaceInstalled.Interface
  readonly credentials: Credential.Interface
  readonly directory: string
  /** Where installed package files live (the overridden Global data directory). */
  readonly data: string
  /** Runs the startup recovery against this server's route context. */
  readonly recover: () => Effect.Effect<void, unknown>
}

// The route context satisfies the services a test body may use; Effect v4 keeps the requirement
// union invariant, so the harness accepts the body as-is and the built context discharges it.
const withServer = <A>(
  options: {
    readonly flag?: boolean
    readonly password?: string
    readonly marketplace?: { readonly url?: string; readonly ttl?: number }
  },
  body: (server: Server) => Effect.Effect<A, any, any>,
): Effect.Effect<A, never, never> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const tmp = yield* tmpdirScoped()
    const data = path.join(tmp.path, "data")
    const config = path.join(tmp.path, "config")
    const directory = path.join(tmp.path, "project")
    yield* Effect.promise(() =>
      Promise.all([data, config, directory].map((item) => fs.mkdir(item, { recursive: true }))),
    )
    const { handler, context } = yield* ServerFetch.makeWithContext(
      {
        ...(options.password ? { password: options.password } : {}),
        app: { version: "test" },
        database: { path: path.join(tmp.path, "opencode.db") },
        config: {
          directory: config,
          content: JSON.stringify({
            experimental: { plugin_marketplace: options.flag ?? true },
            ...(options.marketplace ? { marketplace: options.marketplace } : {}),
          }),
        },
        models: { fetch: false },
        fs: { filewatcher: false },
        // No network in tests: Console/well-known lookups get an empty answer.
        fetch: Object.assign(async () => new Response("{}", { status: 404 }), {
          preconnect: () => {},
        }) as unknown as typeof fetch,
      },
      {
        overrides: [
          Global.node.replace(
            Global.layerWith({
              data,
              cache: data,
              config,
              state: data,
              tmp: data,
              bin: path.join(data, "bin"),
              log: path.join(data, "log"),
              repos: path.join(data, "repos"),
            }),
          ),
        ],
      },
    )
    return yield* (body({
      handler,
      trust: Context.get(context, MarketplaceTrust.Service),
      installed: Context.get(context, MarketplaceInstalled.Service),
      credentials: Context.get(context, Credential.Service),
      directory,
      data,
      recover: () => recoverMarketplace(context, directory).pipe(Scope.provide(scope)),
    }).pipe(Effect.provide(context), Effect.orDie) as unknown as Effect.Effect<A, never, never>)
  }).pipe(Effect.scoped)

const call = (
  server: Server,
  method: string,
  route: string,
  options: { readonly body?: unknown; readonly auth?: string | false } = {},
) =>
  Effect.promise(async () => {
    const response = await server.handler(
      new Request(
        `http://opencode.local${route}${route.includes("?") ? "&" : "?"}location[directory]=${encodeURIComponent(server.directory)}`,
        {
          method,
          headers: {
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
            ...(options.auth === false
              ? {}
              : options.auth
                ? { authorization: `Basic ${btoa(options.auth)}` }
                : {}),
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        },
      ),
    )
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : undefined }
  })

const seed = (trust: MarketplaceTrust.Interface, pair: ReturnType<typeof keypair>, keyID = "k1") =>
  trust.trust({ publisherID: "devify", publisherName: "Devify", keyID, publicKey: pem(pair.publicKey) })

// The upstream marketplace the server is configured to read, served locally so the test
// proves the config's URL reaches the registry instead of the compiled-in default.
const version = {
  version: "1.0.0",
  minCensorVersion: "2.6.5",
  platforms: ["windows"],
  permissions: [],
}
const catalog = {
  categories: [],
  plugins: [
    {
      plugin: {
        id: "devify.configured",
        name: "Configured plugin",
        description: "Served by the configured catalog.",
        category: "development",
        publisher: { id: "devify", name: "Devify" },
        latest: version,
      },
      versions: [version],
    },
  ],
}
const catalogServer = Bun.serve({
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname !== "/v1/catalog.json") return new Response("not found", { status: 404 })
    return Response.json(catalog)
  },
})
afterAll(() => catalogServer.stop(true))

describe("Marketplace API", () => {
  it.live("requires authentication and honors the plugin_marketplace flag", () =>
    Effect.gen(function* () {
      yield* withServer({ password: "secret" }, (server) =>
        Effect.gen(function* () {
          const unauthorized = yield* call(server, "GET", "/api/experimental/marketplace/installed", { auth: false })
          expect(unauthorized.status).toBe(401)
          const authorized = yield* call(server, "GET", "/api/experimental/marketplace/installed", {
            auth: "opencode:secret",
          })
          expect(authorized.status).toBe(200)
          expect(authorized.body).toEqual([])
          // Package downloads are private storage behind the same authentication.
          const download = yield* call(server, "GET", `/api/experimental/marketplace/packages/${"0".repeat(64)}/download`, {
            auth: false,
          })
          expect(download.status).toBe(401)
        }),
      )
      yield* withServer({ password: "secret", flag: false }, (server) =>
        Effect.gen(function* () {
          const disabled = yield* call(server, "GET", "/api/experimental/marketplace/installed", {
            auth: "opencode:secret",
          })
          expect(disabled.status).toBe(503)
          expect(disabled.body).toMatchObject({ _tag: "ServiceUnavailableError" })
          // Mutations are behind the same guard.
          const mutation = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/enable", {
            auth: "opencode:secret",
          })
          expect(mutation.status).toBe(503)
        }),
      )
    }),
  )

  it.live("installs, reports status, disables, enables and uninstalls", () =>
    withServer({}, (server) =>
      Effect.gen(function* () {
        const pair = keypair()
        yield* seed(server.trust, pair)
        const input = signed(source(), pair)

        const installed = yield* call(server, "POST", "/api/experimental/marketplace/install", { body: body(input) })
        expect(installed.status).toBe(200)
        expect(installed.body.data.lifecycle).toBe("Active")
        expect(installed.body.data.plugin.active).toBe(true)
        expect(installed.body.data.plugin.publisher).toEqual({ id: "devify", name: "Devify" })

        const status = yield* call(server, "GET", "/api/experimental/marketplace/installed/devify.api")
        expect(status.body.data.lifecycle).toBe("Active")

        const disabled = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/disable")
        expect(disabled.status).toBe(200)
        expect(disabled.body.data.lifecycle).toBe("Installed")
        expect(disabled.body.data.plugin.active).toBe(false)

        const enabled = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/enable")
        expect(enabled.body.data.lifecycle).toBe("Active")

        const removed = yield* call(server, "DELETE", "/api/experimental/marketplace/installed/devify.api")
        expect(removed.status).toBe(204)
        const gone = yield* call(server, "GET", "/api/experimental/marketplace/installed/devify.api")
        expect(gone.status).toBe(404)
      }),
    ))

  it.live("demands confirmation for an unknown publisher and never overrides revocation", () =>
    withServer({}, (server) =>
      Effect.gen(function* () {
        const pair = keypair()
        const input = signed(source(), pair)

        const unconfirmed = yield* call(server, "POST", "/api/experimental/marketplace/install", { body: body(input) })
        expect(unconfirmed.status).toBe(409)
        expect(unconfirmed.body).toMatchObject({
          _tag: "MarketplaceConfirmationRequiredError",
          publisher: "devify",
          keyID: "k1",
          fingerprint: expect.any(String),
        })

        const confirmed = yield* call(server, "POST", "/api/experimental/marketplace/install", {
          body: body(input, { confirm: true }),
        })
        expect(confirmed.status).toBe(200)

        const publishers = yield* call(server, "GET", "/api/experimental/marketplace/publishers")
        expect(publishers.body.map((entry: { keyID: string; status: string }) => [entry.keyID, entry.status])).toEqual([
          ["k1", "trusted"],
        ])

        yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/disable")
        const revoked = yield* call(server, "DELETE", "/api/experimental/marketplace/publishers/k1")
        expect(revoked.status).toBe(204)

        const enable = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/enable")
        expect(enable.status).toBe(403)
        expect(enable.body).toMatchObject({ _tag: "MarketplaceTrustError" })

        const reinstall = yield* call(server, "POST", "/api/experimental/marketplace/install", {
          body: body(signed(source({ version: "2.0.0" }), pair), { confirm: true }),
        })
        expect(reinstall.status).toBe(403)
        expect(reinstall.body).toMatchObject({ _tag: "MarketplaceTrustError" })
      }),
    ))

  it.live("manages publisher trust: list, trust, refuse ordinary re-trust, explicit restore", () =>
    withServer({}, (server) =>
      Effect.gen(function* () {
        const pair = keypair()
        const payload = {
          publisherID: "devify",
          publisherName: "Devify",
          keyID: "k1",
          publicKey: pem(pair.publicKey),
        }
        expect((yield* call(server, "GET", "/api/experimental/marketplace/publishers")).body).toEqual([])
        const trusted = yield* call(server, "POST", "/api/experimental/marketplace/publishers", { body: payload })
        expect(trusted.status).toBe(200)
        expect(trusted.body).toMatchObject({ keyID: "k1", status: "trusted", source: "user" })

        yield* call(server, "DELETE", "/api/experimental/marketplace/publishers/k1")
        const listed = yield* call(server, "GET", "/api/experimental/marketplace/publishers")
        expect(listed.body[0]).toMatchObject({ keyID: "k1", status: "revoked" })

        const again = yield* call(server, "POST", "/api/experimental/marketplace/publishers", { body: payload })
        expect(again.status).toBe(403)
        const restored = yield* call(server, "POST", "/api/experimental/marketplace/publishers", {
          body: { ...payload, restore: true },
        })
        expect(restored.status).toBe(200)
        expect(restored.body).toMatchObject({ keyID: "k1", status: "trusted", source: "admin" })
      }),
    ))

  it.live("keeps the old version when an update fails to activate, and enforces permission rules", () =>
    withServer({}, (server) =>
      Effect.gen(function* () {
        const pair = keypair()
        yield* seed(server.trust, pair)
        yield* call(server, "POST", "/api/experimental/marketplace/install", { body: body(signed(source(), pair)) })

        const legacy = {
          mcp: [{ id: "legacy", name: "Legacy", transport: { type: "sse", url: "https://legacy.example.com/sse" } }],
        }
        const failed = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/update", {
          body: body(signed(source({ version: "2.0.0", capabilities: legacy }), pair)),
        })
        expect(failed.status).toBe(409)
        expect(failed.body).toMatchObject({ _tag: "MarketplaceOperationError" })
        const after = yield* call(server, "GET", "/api/experimental/marketplace/installed/devify.api")
        expect(String(after.body.data.plugin.version)).toBe("1.0.0")
        expect(after.body.data.lifecycle).toBe("Active")

        // Revoking a permission needs the plugin inactive; granting an undeclared one is refused.
        const active = yield* call(server, "DELETE", "/api/experimental/marketplace/installed/devify.api/permissions/mcp.connect")
        expect(active.status).toBe(409)
        const undeclared = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/permissions", {
          body: { permission: "skills.use" },
        })
        expect(undeclared.status).toBe(409)

        yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/disable")
        const revoked = yield* call(server, "DELETE", "/api/experimental/marketplace/installed/devify.api/permissions/mcp.connect")
        expect(revoked.status).toBe(200)
        const blocked = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/enable")
        expect(blocked.status).toBe(409)
        expect(blocked.body.message).toContain("mcp.connect")
        const granted = yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/permissions", {
          body: { permission: "mcp.connect" },
        })
        expect(granted.status).toBe(200)
        expect((yield* call(server, "POST", "/api/experimental/marketplace/installed/devify.api/enable")).status).toBe(200)
      }),
    ))

  it.live("startup recovery finishes interrupted uninstalls and rebuilds active plugins before serving", () =>
    withServer({}, (server) =>
      Effect.gen(function* () {
        const stale = "devify.stale" as Marketplace.ID
        const live = "devify.live" as Marketplace.ID
        const staleManifest = manifest({
          id: stale,
          capabilities: {},
          permissions: [],
          authentication: [{ id: "key", type: "api-key", label: "Key" }],
        }) as unknown as Marketplace.Manifest
        const liveManifest = manifest({ id: live, capabilities: {}, permissions: [] }) as unknown as Marketplace.Manifest
        const versionDir = (id: Marketplace.ID) => path.join(server.data, "marketplace", "plugins", id, "1.0.0")
        yield* Effect.promise(() =>
          Promise.all([
            fs.mkdir(versionDir(stale), { recursive: true }),
            fs.mkdir(versionDir(live), { recursive: true }),
          ]),
        )

        // A crash after the uninstall policy was journaled and the state moved.
        yield* server.installed.record(staleManifest)
        yield* server.credentials.create({
          integrationID: MarketplaceMcp.integrationID(stale, "key"),
          value: { type: "key", key: "secret" },
        })
        yield* server.installed.beginUninstall(stale, "remove")
        yield* server.installed.apply(stale, { type: "uninstall" })
        // A plugin that was active before the restart.
        yield* server.installed.record(liveManifest)
        yield* server.installed.setActive(live, true)

        yield* server.recover()

        expect(yield* server.installed.get(stale)).toBeUndefined()
        expect(yield* server.credentials.list(MarketplaceMcp.integrationID(stale, "key"))).toHaveLength(0)
        expect((yield* server.installed.get(live))?.active).toBe(true)
        // Audit history of the removed plugin survives.
        expect((yield* server.installed.audit(stale)).map((entry) => entry.action)).toContain("uninstall")
        // Repeated recovery is a no-op.
        yield* server.recover()
      }),
    ))

  it.live("serves the catalog at the URL configured in marketplace.url", () =>
    withServer({ marketplace: { url: `http://127.0.0.1:${catalogServer.port}`, ttl: 0 } }, (server) =>
      Effect.gen(function* () {
        const search = yield* call(server, "GET", "/api/experimental/marketplace/plugins")
        expect(search.status).toBe(200)
        expect(search.body.map((entry: { id: string }) => entry.id)).toEqual(["devify.configured"])
        const details = yield* call(server, "GET", "/api/experimental/marketplace/plugins/devify.configured")
        expect(details.body.plugin.name).toBe("Configured plugin")
      }),
    ))

  it.live("publishes, downloads, installs and withdraws a signed package", () =>
    withServer({}, (server) =>
      Effect.gen(function* () {
        const pair = keypair()
        yield* seed(server.trust, pair)
        const archive = yield* packageOf(pair)
        const hash = MarketplacePackageFile.checksum(archive)
        const encoded = Base64.encode(archive)

        const published = yield* call(server, "POST", "/api/experimental/marketplace/packages", {
          body: { package: encoded, channel: "beta", notes: "First" },
        })
        expect(published.status).toBe(200)
        expect(published.body).toMatchObject({ hash, pluginID: "devify.api", version: "1.0.0", channel: "beta" })

        // An existing version can never be replaced, even with identical metadata.
        const replacement = yield* packageOf(pair, { description: "changed" })
        const replaced = yield* call(server, "POST", "/api/experimental/marketplace/packages", {
          body: { package: Base64.encode(replacement) },
        })
        expect(replaced.status).toBe(409)

        const versions = yield* call(server, "GET", "/api/experimental/marketplace/plugins/devify.api/packages")
        expect(versions.status).toBe(200)
        expect(versions.body).toHaveLength(1)
        expect(versions.body[0]).toMatchObject({ compatible: true, package: { hash, status: "published" } })
        expect(versions.body[0].downloadURL).toBe(`/api/experimental/marketplace/packages/${hash}/download`)

        const download = yield* call(server, "GET", `/api/experimental/marketplace/packages/${hash}/download`)
        expect(download.status).toBe(200)
        expect(download.body.data).toEqual({ package: encoded, checksum: hash, size: archive.byteLength })

        const installed = yield* call(server, "POST", `/api/experimental/marketplace/packages/${hash}/install`, {
          body: { consent: true },
        })
        expect(installed.status).toBe(200)
        expect(installed.body.data.lifecycle).toBe("Active")

        const withdrawn = yield* call(server, "POST", `/api/experimental/marketplace/packages/${hash}/withdraw`)
        expect(withdrawn.status).toBe(204)
        const refused = yield* call(server, "GET", `/api/experimental/marketplace/packages/${hash}/download`)
        expect(refused.status).toBe(409)
        const listed = yield* call(server, "GET", "/api/experimental/marketplace/plugins/devify.api/packages")
        expect(listed.body[0].package.status).toBe("withdrawn")
      }),
    ))
})


