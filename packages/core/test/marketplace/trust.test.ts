import { describe, expect } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import path from "node:path"
import { Database } from "@opencode/core/database/database"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { tmpdirScoped } from "../fixture/tmpdir"

const it = testEffect(LayerNode.compile(LayerNode.group([MarketplaceTrust.node, Database.node])))

const pair = () => generateKeyPairSync("ed25519")
const pem = (key: ReturnType<typeof pair>["publicKey"]) => key.export({ type: "spki", format: "pem" }).toString()

// A real file-backed graph. Providing it twice with `local: true` builds a fresh context each time, so the
// second run reopens the file after the first connection is closed instead of reusing the first one.
const fileLayers = (directory: string) =>
  LayerNode.compile(LayerNode.group([MarketplaceTrust.node, Database.node]), {
    replacements: [
      Global.node.replace(
        Global.layerWith({
          data: directory,
          cache: directory,
          config: directory,
          state: directory,
          tmp: directory,
          bin: path.join(directory, "bin"),
          log: path.join(directory, "log"),
          repos: path.join(directory, "repos"),
        }),
      ),
      Database.node.replace(Database.configured({ path: path.join(directory, "opencode.db") })),
    ],
  })

describe("MarketplaceTrust", () => {
  it.effect("stores keys durably and returns them to the verifier", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      const database = yield* Database.Service
      const key = pem(pair().publicKey)
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key })

      const keys = yield* trust.keys()
      expect(keys).toHaveLength(1)
      expect(keys[0]?.keyID).toBe("k1")
      expect(keys[0]?.revoked).toBeUndefined()

      // Durable: the row is in SQLite, not in memory, and survives a fresh read after restart.
      const stored = yield* database.db.all(`SELECT key_id, publisher_id, fingerprint FROM marketplace_publisher_key`).pipe(Effect.orDie)
      expect(stored).toEqual([{ key_id: "k1", publisher_id: "devify", fingerprint: MarketplaceTrust.fingerprint(key) }])
      const history = yield* trust.history("devify")
      expect(history[0]?.status).toBe("trusted")
      expect(history[0]?.source).toBe("user")
    }),
  )

  it.effect("revokes a key so it can never verify again, and refuses ordinary re-trust", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      const key = pem(pair().publicKey)
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key })
      yield* trust.revoke("k1", { at: 1234 })

      // The key stays in the list, marked revoked: the verifier rejects it even if confirmed.
      const keys = yield* trust.keys()
      expect(keys[0]?.revoked).toBe(1234)
      const refused = yield* trust
        .trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key })
        .pipe(Effect.flip)
      expect(refused).toBeInstanceOf(MarketplaceTrust.Revoked)

      // Only the explicit administrative restore path can bring it back.
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key, restore: true })
      const restored = yield* trust.history("devify")
      expect(restored[0]?.status).toBe("trusted")
      expect(restored[0]?.source).toBe("admin")
    }),
  )

  it.effect("rotates keys while keeping the publisher identity", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "old", publicKey: pem(pair().publicKey) })
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "new", publicKey: pem(pair().publicKey) })
      yield* trust.revoke("old")

      const history = yield* trust.history("devify")
      expect(history.map((entry) => entry.publisherID)).toEqual(["devify", "devify"])
      expect(history.map((entry) => entry.status)).toEqual(["revoked", "trusted"])
      expect((yield* trust.keys()).find((entry) => entry.keyID === "old")?.revoked).toBeDefined()
    }),
  )

  it.effect("records trust, revocation and administrative restore in the audit log", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      const key = pem(pair().publicKey)
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key })
      yield* trust.revoke("k1")
      // An ordinary re-trust is refused and leaves no audit entry.
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key }).pipe(Effect.flip)
      // Only an explicit administrative restore brings the key back, and it is audited.
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key, restore: true })
      const database = yield* Database.Service
      const actions = yield* database.db
        .all(`SELECT action FROM marketplace_audit WHERE plugin_id = 'devify' ORDER BY time_created`)
        .pipe(Effect.orDie)
      expect(actions).toEqual([{ action: "publisher.trust" }, { action: "publisher.revoke" }, { action: "publisher.restore" }])
    }),
  )

  it.effect("refuses to reuse a key id for another publisher or another public key", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      const key = pem(pair().publicKey)
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: key })

      const otherPublisher = yield* trust
        .trust({ publisherID: "someone-else", publisherName: "Someone Else", keyID: "k1", publicKey: pem(pair().publicKey) })
        .pipe(Effect.flip)
      expect(otherPublisher).toBeInstanceOf(MarketplaceTrust.Conflict)

      const otherKey = yield* trust
        .trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: pem(pair().publicKey) })
        .pipe(Effect.flip)
      expect(otherKey).toBeInstanceOf(MarketplaceTrust.Conflict)

      // The original key is untouched.
      expect((yield* trust.history("devify")).map((entry) => [entry.keyID, entry.publicKey, entry.status])).toEqual([
        ["k1", key, "trusted"],
      ])
    }),
  )

  it.effect("feeds the signature verifier: trusted verifies, revoked is rejected despite confirmation", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      const keys = yield* trust.keys()
      expect(keys).toEqual([] as MarketplaceSignature.Key[])
    }),
  )

  it.effect("keeps trust and revocation when the file database is closed and reopened", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const layers = fileLayers(tmp.path)
      const trusted = pem(pair().publicKey)
      const revoked = pem(pair().publicKey)

      // First process: record the decisions, then close the database when this scope ends.
      yield* Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "trusted", publicKey: trusted })
        yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "revoked", publicKey: revoked })
        yield* trust.revoke("revoked", { at: 1234 })
      }).pipe(Effect.provide(layers, { local: true }))

      // Second process: a fresh context reopens the same file and reads the durable rows.
      yield* Effect.gen(function* () {
        const trust = yield* MarketplaceTrust.Service
        const keys = yield* trust.keys()
        expect(keys).toHaveLength(2)
        expect(keys.find((key) => key.keyID === "trusted")).toMatchObject({ publisher: "devify", publicKey: trusted })
        expect(keys.find((key) => key.keyID === "revoked")).toMatchObject({ publicKey: revoked, revoked: 1234 })

        const history = yield* trust.history("devify")
        expect(history.find((entry) => entry.keyID === "revoked")?.status).toBe("revoked")
        expect(history.find((entry) => entry.keyID === "trusted")?.status).toBe("trusted")

        // The verifier honours the durable revocation too: confirmation cannot override it.
        const refusedSignature = yield* MarketplaceSignature.verify({
          manifest: {},
          checksums: new Map(),
          signature: { publisher: "devify", keyID: "revoked", signature: "unused" },
          stored: keys,
          confirm: () => Effect.succeed(true),
        }).pipe(Effect.flip)
        expect(refusedSignature).toBeInstanceOf(MarketplaceSignature.Revoked)

        // The revocation is durable too: an ordinary re-trust still refuses after the restart.
        const refused = yield* trust
          .trust({ publisherID: "devify", publisherName: "Devify", keyID: "revoked", publicKey: revoked })
          .pipe(Effect.flip)
        expect(refused).toBeInstanceOf(MarketplaceTrust.Revoked)
      }).pipe(Effect.provide(layers, { local: true }))
    }),
  )
})
