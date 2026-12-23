export * as MarketplaceInstall from "./install.js"

import fs from "node:fs/promises"
import path from "node:path"
import { Marketplace } from "@opencode/schema/marketplace"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Exit, Layer, Schema } from "effect"
import { MarketplaceInstalled } from "./installed.js"
import { MarketplacePackage } from "./package.js"
import { MarketplaceSignature } from "./signature.js"
import { MarketplaceTrust } from "./trust.js"

/** The step a failure happened in; a failed install never reports a later phase. */
export const Phase = Schema.Literals(["validate", "consent", "stage", "commit", "record", "initialize", "uninstall"]).annotate({
  identifier: "Marketplace.InstallPhase",
})
export type Phase = typeof Phase.Type

export class Failed extends Schema.TaggedError<Failed>()("MarketplaceInstallFailed", {
  id: Schema.String,
  phase: Phase,
  message: Schema.String,
}) {}

/** An update tried to hand a plugin id to a different publisher than the installed one. */
export class PublisherChanged extends Schema.TaggedError<PublisherChanged>()("MarketplaceInstallPublisherChanged", {
  id: Schema.String,
  installed: Schema.String,
  offered: Schema.String,
}) {}
export type Error =
  | Failed
  | PublisherChanged
  | MarketplacePackage.Invalid
  | MarketplaceSignature.Error

export interface Request {
  readonly source: MarketplacePackage.Source
  /** Publisher trust, downgrade protection and whether a signature is mandatory. */
  readonly trust?: MarketplacePackage.Options
  /** Asks the user to accept the manifest's permissions. A declined install changes nothing. */
  readonly consent: (manifest: Marketplace.Manifest) => Effect.Effect<boolean>
  /** Registers the plugin's capabilities; a failure rolls the whole install back. */
  readonly initialize?: (manifest: Marketplace.Manifest) => Effect.Effect<void, Failed>
}

export interface Interface {
  readonly install: (request: Request) => Effect.Effect<Marketplace.Installed, Error>
  readonly uninstall: (id: Marketplace.ID) => Effect.Effect<void, Failed>
  /**
   * Reconciles package files with installed records after a crash: restores the recorded
   * version from a backup when it is missing, drops staged or superseded versions, and removes
   * plugin directories with no record. Skips plugins mid-uninstall, which the caller finishes.
   * Returns the ids whose files could not be reconciled.
   */
  readonly recover: () => Effect.Effect<ReadonlyArray<Marketplace.ID>>
  /** Where an installed version's files live. */
  readonly directory: (id: Marketplace.ID, version: Marketplace.Version) => string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MarketplaceInstall") {}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const build = (root: Effect.Effect<string, never, Global.Service>) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const installed = yield* MarketplaceInstalled.Service
      // The package validator resolves publisher trust from this service; the installer provides
      // the same instance to every validation so install and update share one policy.
      const trust = yield* MarketplaceTrust.Service
      const base = path.join(yield* root, "marketplace", "plugins")
      const directory: Interface["directory"] = (id, version) => path.join(base, id, version)

      const io = <A>(id: string, phase: Phase, operation: string, run: () => Promise<A>) =>
        Effect.tryPromise({
          try: run,
          catch: (error) => new Failed({ id, phase, message: `${operation}: ${message(error)}` }),
        })

      const write = (id: string, staging: string, files: ReadonlyMap<string, Uint8Array>) =>
        io(id, "stage", "write package", async () => {
          await fs.mkdir(staging, { recursive: true })
          for (const [relative, bytes] of files) {
            const file = path.join(staging, ...relative.split("/"))
            await fs.mkdir(path.dirname(file), { recursive: true })
            await fs.writeFile(file, bytes)
          }
        })

      const remove = (id: string, target: string, phase: Phase = "stage") =>
        io(id, phase, `remove ${target}`, () => fs.rm(target, { recursive: true, force: true }))

      const install: Interface["install"] = Effect.fn("MarketplaceInstall.install")(function* (request) {
        const pkg = yield* MarketplacePackage.validate(request.source, request.trust).pipe(
          Effect.provideService(MarketplaceTrust.Service, trust),
        )
        const id = pkg.manifest.id
        const version = pkg.manifest.version
        const previous = yield* installed.get(id)
        // The same policy for install and update: an update may rotate keys, never publishers,
        // and may never move backwards or silently replace the installed version.
        if (previous && previous.publisher.id !== pkg.manifest.publisher.id)
          return yield* new PublisherChanged({
            id,
            installed: previous.publisher.id,
            offered: pkg.manifest.publisher.id,
          })
        yield* MarketplaceSignature.noDowngrade({ id, offered: version, current: previous?.version })
        if (!(yield* request.consent(pkg.manifest)))
          return yield* new Failed({ id, phase: "consent", message: "The user declined the requested permissions." })

        const target = directory(id, version)
        const staging = `${target}.staging-${crypto.randomUUID()}`
        const backup = `${target}.previous-${crypto.randomUUID()}`
        const previousManifest = previous ? yield* installed.manifest(id) : undefined
        const previousKeyID = previous ? yield* installed.signingKey(id) : undefined

        // Undo, in reverse order of the steps below: the new files, the moved-aside copy, the record.
        const rollback = Effect.gen(function* () {
          yield* remove(id, staging).pipe(Effect.ignore)
          yield* remove(id, target, "commit").pipe(Effect.ignore)
          yield* io(id, "commit", "restore previous files", () => fs.rename(backup, target)).pipe(Effect.ignore)
          if (previousManifest)
            yield* installed
              .record(previousManifest, previousKeyID ? { keyID: previousKeyID } : {})
              .pipe(Effect.ignore)
          else yield* installed.remove(id).pipe(Effect.ignore)
        })

        const body = Effect.gen(function* () {
          yield* write(id, staging, pkg.files)
          const exists = yield* Effect.promise(() =>
            fs.stat(target).then(
              () => true,
              () => false,
            ),
          )
          if (exists) yield* io(id, "commit", "move the current version aside", () => fs.rename(target, backup))
          yield* io(id, "commit", "commit the new version", () => fs.rename(staging, target))
          const record = yield* installed.record(
            pkg.manifest,
            request.source.signature ? { keyID: request.source.signature.keyID } : {},
          )
          if (request.initialize)
            yield* request.initialize(pkg.manifest).pipe(
              Effect.mapError((error) => new Failed({ id, phase: "initialize", message: error.message })),
            )
          if (exists) yield* remove(id, backup, "commit")
          if (previous && previous.version !== version) yield* remove(id, directory(id, previous.version), "commit")
          return record
        })

        return yield* body.pipe(Effect.catchCause((cause) => rollback.pipe(Effect.andThen(Effect.failCause(cause)))))
      })

      return Service.of({
        install,
        recover: Effect.fn("MarketplaceInstall.recover")(function* () {
          const records = yield* installed.list()
          const known = new Set(records.map((record) => String(record.id)))
          const roots = yield* io("$", "validate", "list plugins", () => fs.readdir(base)).pipe(Effect.orElseSucceed(() => [] as string[]))
          // A plugin directory with no record is a crashed install or a finished removal.
          for (const root of roots) {
            if (!known.has(root)) yield* remove(root, path.join(base, root)).pipe(Effect.ignore)
          }
          const broken: Marketplace.ID[] = []
          for (const record of records) {
            // The lifecycle finishes an uninstall; its files are removed there.
            if (record.state === "uninstalling") continue
            const root = path.join(base, record.id)
            const current = String(record.version)
            const entries = yield* io(record.id, "validate", "list versions", () => fs.readdir(root)).pipe(
              Effect.orElseSucceed(() => [] as string[]),
            )
            for (const entry of entries) {
              if (entry.includes(".staging-")) yield* remove(record.id, path.join(root, entry)).pipe(Effect.ignore)
            }
            if (!entries.includes(current)) {
              // The recorded version is gone: restore the newest backup taken from it, if any.
              const backup = entries
                .filter((entry) => entry.startsWith(`${current}.previous-`))
                .sort()
                .at(-1)
              if (!backup) {
                broken.push(record.id)
                continue
              }
              yield* io(record.id, "commit", "restore the recorded version", () =>
                fs.rename(path.join(root, backup), path.join(root, current)),
              ).pipe(Effect.ignore)
            }
            const after = yield* io(record.id, "validate", "list versions", () => fs.readdir(root)).pipe(
              Effect.orElseSucceed(() => [] as string[]),
            )
            for (const entry of after) {
              if (entry === current) continue
              yield* remove(record.id, path.join(root, entry)).pipe(Effect.ignore)
            }
          }
          return broken
        }),
        uninstall: Effect.fn("MarketplaceInstall.uninstall")(function* (id) {
          const record = yield* installed.get(id)
          if (!record) return
          yield* installed.apply(id, { type: "uninstall" })
          const exit = yield* remove(id, directory(id, record.version), "uninstall").pipe(Effect.exit)
          if (Exit.isFailure(exit))
            return yield* new Failed({ id, phase: "uninstall", message: "Could not remove the plugin files." })
          yield* installed.remove(id)
        }),
        directory,
      })
    }),
  )

/** An installer rooted at an explicit directory (tests, sandboxes). */
export const make = (root: string) => build(Effect.succeed(root))

export const layer = build(Effect.map(Global.Service, (global) => global.data))

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [MarketplaceInstalled.node, MarketplaceTrust.node, Global.node],
})
