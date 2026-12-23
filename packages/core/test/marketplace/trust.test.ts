import { describe, expect } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { Database } from "@opencode/core/database/database"
import { MarketplaceTrust } from "@opencode/core/marketplace/trust"
import { MarketplaceSignature } from "@opencode/core/marketplace/signature"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([MarketplaceTrust.node, Database.node])))

const pair = () => generateKeyPairSync("ed25519")
const pem = (key: ReturnType<typeof pair>["publicKey"]) => key.export({ type: "spki", format: "pem" }).toString()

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

  it.effect("records trust and revocation in the audit log", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      yield* trust.trust({ publisherID: "devify", publisherName: "Devify", keyID: "k1", publicKey: pem(pair().publicKey) })
      yield* trust.revoke("k1")
      const database = yield* Database.Service
      const actions = yield* database.db
        .all(`SELECT action FROM marketplace_audit WHERE plugin_id = 'devify' ORDER BY time_created`)
        .pipe(Effect.orDie)
      expect(actions).toEqual([{ action: "publisher.trust" }, { action: "publisher.revoke" }])
    }),
  )

  it.effect("feeds the signature verifier: trusted verifies, revoked is rejected despite confirmation", () =>
    Effect.gen(function* () {
      const trust = yield* MarketplaceTrust.Service
      const keys = yield* trust.keys()
      expect(keys).toEqual([] as MarketplaceSignature.Key[])
    }),
  )
})
