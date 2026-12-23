import { describe, expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { MarketplaceInstalled } from "@opencode/core/marketplace/installed"
import { Marketplace } from "@opencode/schema/marketplace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([MarketplaceInstalled.node, Bus.node, Database.node])))

const manifest = (id: string, version = "1.0.0", permissions: Marketplace.Permission[] = ["mcp.connect"]): Marketplace.Manifest => ({
  manifestVersion: 1,
  id: id as Marketplace.ID,
  name: id,
  description: `${id} plugin`,
  version: version as Marketplace.Version,
  author: "Devify",
  publisher: { id: "devify", name: "Devify" },
  logo: "logo.png",
  category: "development" as Marketplace.CategoryID,
  minCensorVersion: "2.6.5" as Marketplace.Version,
  platforms: ["windows"],
  capabilities: {},
  permissions,
})

describe("MarketplaceInstalled", () => {
  it.effect("records a manifest with its permissions and audit trail", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const record = yield* installed.record(manifest("devify.alpha"))

      expect(record.state).toBe("enabled")
      expect(String(record.version)).toBe("1.0.0")
      expect(record.permissions.map(String)).toEqual(["mcp.connect"])
      expect(yield* installed.permissions("devify.alpha" as Marketplace.ID)).toEqual(["mcp.connect"])
      expect((yield* installed.audit("devify.alpha" as Marketplace.ID)).map((entry) => entry.action)).toEqual(["install"])
      expect(yield* installed.get("devify.alpha" as Marketplace.ID)).toEqual(record)
    }),
  )

  it.effect("walks the lifecycle and refuses to leave an uninstall", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const id = "devify.beta" as Marketplace.ID
      yield* installed.record(manifest("devify.beta"))

      expect((yield* installed.apply(id, { type: "disable" }))?.state).toBe("disabled")
      expect((yield* installed.apply(id, { type: "enable" }))?.state).toBe("enabled")
      expect((yield* installed.apply(id, { type: "fail", error: "boom" }))?.state).toBe("failed")
      expect((yield* installed.get(id))?.error).toBe("boom")
      expect((yield* installed.apply(id, { type: "uninstall" }))?.state).toBe("uninstalling")
      expect((yield* installed.apply(id, { type: "enable" }))?.state).toBe("uninstalling")
      expect((yield* installed.get(id))?.state).toBe("uninstalling")
    }),
  )

  it.effect("reports an interrupted uninstall and cleared activation after a restart", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const id = "devify.gamma" as Marketplace.ID
      yield* installed.record(manifest("devify.gamma"))
      yield* installed.setActive(id, true)
      yield* installed.apply(id, { type: "uninstall" })

      // A restart runs recover() before anything else: runtime state is gone, and the
      // interrupted uninstall is reported for the lifecycle to finish.
      const recovery = yield* installed.recover()
      expect(recovery.uninstalling.map((entry) => entry.plugin.id)).toEqual([id])
      expect(recovery.uninstalling[0]?.credentials).toBe("keep")
      expect(recovery.active).toEqual([])
      expect((yield* installed.get(id))?.state).toBe("uninstalling")
      expect((yield* installed.get(id))?.active).toBe(false)
    }),
  )

  it.effect("journals an update, keeps the signing key, and exposes activation separately from state", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const id = "devify.epsilon" as Marketplace.ID
      const record = yield* installed.record(manifest("devify.epsilon"), { keyID: "k1" })
      expect(record.state).toBe("enabled")
      expect(record.active).toBe(false)
      expect(yield* installed.signingKey(id)).toBe("k1")

      yield* installed.beginUpdate(id, { from: "1.0.0" as Marketplace.Version, target: "2.0.0" as Marketplace.Version })
      const recovery = yield* installed.recover()
      expect(recovery.updating).toEqual([
        { id, from: "1.0.0" as Marketplace.Version, target: "2.0.0" as Marketplace.Version },
      ])
      yield* installed.endUpdate(id)
      expect((yield* installed.recover()).updating).toEqual([])

      expect((yield* installed.setActive(id, true))?.active).toBe(true)
      expect((yield* installed.audit(id)).map((entry) => entry.action)).toEqual([
        "install",
        "update.start",
        "activate",
      ])
    }),
  )

  it.effect("replaces a version and its grants on reinstall", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const id = "devify.delta" as Marketplace.ID
      yield* installed.record(manifest("devify.delta", "1.0.0", ["mcp.connect"]))
      const updated = yield* installed.record(manifest("devify.delta", "2.0.0", ["mcp.connect", "skills.use"]))

      expect(String(updated.version)).toBe("2.0.0")
      expect(yield* installed.permissions(id)).toEqual(["mcp.connect", "skills.use"])
      expect((yield* installed.list()).filter((plugin) => plugin.id === id)).toHaveLength(1)
    }),
  )

  it.effect("refuses to change the publisher or overwrite an uninstalling record", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      const id = "devify.zeta" as Marketplace.ID
      yield* installed.record(manifest("devify.zeta"))

      const changed = yield* installed
        .record({ ...manifest("devify.zeta"), publisher: { id: "other", name: "Other" } })
        .pipe(Effect.flip)
      expect(changed).toBeInstanceOf(MarketplaceInstalled.PublisherChanged)

      yield* installed.apply(id, { type: "uninstall" })
      const locked = yield* installed.record(manifest("devify.zeta")).pipe(Effect.flip)
      expect(locked).toBeInstanceOf(MarketplaceInstalled.Locked)
    }),
  )

  it.effect("keeps independent records for several plugins and removes one without touching the rest", () =>
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      yield* installed.record(manifest("devify.one"))
      yield* installed.record(manifest("devify.two"))
      yield* installed.record(manifest("devify.three"))

      expect((yield* installed.list()).map((plugin) => String(plugin.id))).toEqual(["devify.one", "devify.three", "devify.two"])
      yield* installed.remove("devify.two" as Marketplace.ID)
      expect((yield* installed.list()).map((plugin) => String(plugin.id))).toEqual(["devify.one", "devify.three"])
      expect(yield* installed.permissions("devify.two" as Marketplace.ID)).toEqual([])
      // The audit history of a removed plugin stays.
      expect((yield* installed.audit("devify.two" as Marketplace.ID)).map((entry) => entry.action)).toEqual([
        "install",
        "remove",
      ])
    }),
  )
})
