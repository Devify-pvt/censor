import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema } from "effect"

/**
 * The lifecycle of an installed marketplace plugin. These are deliberately separate states:
 * a plugin can be enabled by the user while its runtime capabilities are not active (yet), and
 * an in-flight update or uninstall is its own state rather than a flag on another one.
 */
export namespace MarketplaceLifecycleState {
  export type Lifecycle =
    | { readonly _tag: "Installed" }
    | { readonly _tag: "Enabled" }
    | { readonly _tag: "Active" }
    | { readonly _tag: "Failed"; readonly error: string }
    | { readonly _tag: "Updating"; readonly from: string; readonly target: string }
    | { readonly _tag: "Uninstalling" }
    | { readonly _tag: "Removed" }

  export type Event =
    | { readonly type: "enable" }
    | { readonly type: "disable" }
    | { readonly type: "activate" }
    | { readonly type: "deactivate" }
    | { readonly type: "fail"; readonly error: string }
    | { readonly type: "retry" }
    | { readonly type: "update"; readonly from: string; readonly target: string }
    | { readonly type: "updated" }
    | { readonly type: "rollback" }
    | { readonly type: "uninstall" }
    | { readonly type: "uninstalled" }

  export class Illegal extends Schema.TaggedError<Illegal>()("MarketplaceLifecycleIllegal", {
    from: Schema.String,
    event: Schema.String,
  }) {}

  export const tag = (lifecycle: Lifecycle) => lifecycle._tag

  /** The lifecycle a stored row represents. `Removed` is never derived: the row would not exist. */
  export const derive = (input: {
    readonly state: Marketplace.State
    readonly active: boolean
    readonly operation?: string
    readonly from?: string
    readonly target?: string
    readonly error?: string
  }): Lifecycle => {
    if (input.state === "uninstalling") return { _tag: "Uninstalling" }
    if (input.operation === "updating")
      return { _tag: "Updating", from: input.from ?? "", target: input.target ?? "" }
    if (input.state === "failed") return { _tag: "Failed", error: input.error ?? "The last operation failed." }
    if (input.state === "enabled") return input.active ? { _tag: "Active" } : { _tag: "Enabled" }
    return { _tag: "Installed" }
  }

  /**
   * The allowed moves. Everything not listed is refused: enabling an uninstalling plugin,
   * activating a disabled one, or uninstalling mid-update would each break an invariant.
   */
  const moves: Readonly<Record<string, ReadonlyArray<Event["type"]>>> = {
    Installed: ["enable", "update", "uninstall"],
    Enabled: ["activate", "disable", "update", "uninstall", "fail"],
    Active: ["deactivate", "disable", "update", "uninstall", "fail"],
    Failed: ["retry", "disable", "update", "uninstall"],
    Updating: ["updated", "rollback", "fail"],
    Uninstalling: ["uninstalled"],
    Removed: [],
  }

  const next = (current: Lifecycle, event: Event): Lifecycle => {
    switch (event.type) {
      case "enable":
      case "retry":
        return { _tag: "Enabled" }
      case "disable":
        return { _tag: "Installed" }
      case "activate":
        return { _tag: "Active" }
      case "deactivate":
        return { _tag: "Enabled" }
      case "fail":
        return { _tag: "Failed", error: event.error }
      case "update":
        return { _tag: "Updating", from: event.from, target: event.target }
      case "updated":
      case "rollback":
        return { _tag: "Enabled" }
      case "uninstall":
        return { _tag: "Uninstalling" }
      case "uninstalled":
        return { _tag: "Removed" }
    }
  }

  export const allowed = (current: Lifecycle, event: Event) =>
    (moves[current._tag] ?? []).includes(event.type)

  /** Advances the lifecycle, or fails with `Illegal` without changing anything. */
  export const transition = (current: Lifecycle, event: Event): Effect.Effect<Lifecycle, Illegal> =>
    allowed(current, event)
      ? Effect.succeed(next(current, event))
      : Effect.fail(new Illegal({ from: current._tag, event: event.type }))
}
