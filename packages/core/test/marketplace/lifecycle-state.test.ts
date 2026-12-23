import { describe, expect, test } from "bun:test"
import { MarketplaceLifecycleState } from "@opencode/core/marketplace/lifecycle-state"
import { Effect, Exit } from "effect"

const lifecycles: Record<MarketplaceLifecycleState.Lifecycle["_tag"], MarketplaceLifecycleState.Lifecycle> = {
  Installed: { _tag: "Installed" },
  Enabled: { _tag: "Enabled" },
  Active: { _tag: "Active" },
  Failed: { _tag: "Failed", error: "boom" },
  Updating: { _tag: "Updating", from: "1.0.0", target: "2.0.0" },
  Uninstalling: { _tag: "Uninstalling" },
  Removed: { _tag: "Removed" },
}

const events: ReadonlyArray<MarketplaceLifecycleState.Event> = [
  { type: "enable" },
  { type: "disable" },
  { type: "activate" },
  { type: "deactivate" },
  { type: "fail", error: "boom" },
  { type: "retry" },
  { type: "update", from: "1.0.0", target: "2.0.0" },
  { type: "updated" },
  { type: "rollback" },
  { type: "uninstall" },
  { type: "uninstalled" },
]

// Written independently from the implementation: the full legal table, every pair checked.
const legal: Record<MarketplaceLifecycleState.Lifecycle["_tag"], ReadonlyArray<MarketplaceLifecycleState.Event["type"]>> = {
  Installed: ["enable", "update", "uninstall"],
  Enabled: ["activate", "disable", "update", "uninstall", "fail"],
  Active: ["deactivate", "disable", "update", "uninstall", "fail"],
  Failed: ["retry", "disable", "update", "uninstall"],
  Updating: ["updated", "rollback", "fail"],
  Uninstalling: ["uninstalled"],
  Removed: [],
}

describe("MarketplaceLifecycleState", () => {
  test("accepts exactly the legal transitions and refuses every other pair", async () => {
    for (const [tag, lifecycle] of Object.entries(lifecycles)) {
      for (const event of events) {
        const exit = await Effect.runPromise(Effect.exit(MarketplaceLifecycleState.transition(lifecycle, event)))
        const expected = legal[tag as MarketplaceLifecycleState.Lifecycle["_tag"]].includes(event.type)
        expect(Exit.isSuccess(exit), `${tag} + ${event.type}`).toBe(expected)
        if (!expected) expect(exit._tag === "Failure" && exit.cause.toString()).toContain("MarketplaceLifecycleIllegal")
      }
    }
  })

  test("derives every stored shape into one lifecycle", () => {
    expect(MarketplaceLifecycleState.derive({ state: "enabled", active: false })).toEqual({ _tag: "Enabled" })
    expect(MarketplaceLifecycleState.derive({ state: "enabled", active: true })).toEqual({ _tag: "Active" })
    expect(MarketplaceLifecycleState.derive({ state: "disabled", active: false })).toEqual({ _tag: "Installed" })
    expect(MarketplaceLifecycleState.derive({ state: "failed", active: false, error: "boom" })).toEqual({
      _tag: "Failed",
      error: "boom",
    })
    expect(
      MarketplaceLifecycleState.derive({ state: "enabled", active: false, operation: "updating", from: "1.0.0", target: "2.0.0" }),
    ).toEqual({ _tag: "Updating", from: "1.0.0", target: "2.0.0" })
    expect(MarketplaceLifecycleState.derive({ state: "uninstalling", active: false })).toEqual({ _tag: "Uninstalling" })
  })

  test("update and uninstall are terminal until they commit or roll back", () => {
    const updating: MarketplaceLifecycleState.Lifecycle = { _tag: "Updating", from: "1.0.0", target: "2.0.0" }
    expect(Effect.runSyncExit(MarketplaceLifecycleState.transition(updating, { type: "disable" }))._tag).toBe("Failure")
    expect(Effect.runSyncExit(MarketplaceLifecycleState.transition(updating, { type: "updated" }))._tag).toBe("Success")
    expect(Effect.runSync(MarketplaceLifecycleState.transition(updating, { type: "rollback" }))).toEqual({ _tag: "Enabled" })
  })
})
