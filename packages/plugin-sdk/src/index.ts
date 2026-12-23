/**
 * Censor marketplace plugin authoring SDK.
 *
 * A plugin is a signed package with a `plugin.json` manifest. The manifest declares everything the
 * plugin can do (MCP servers, skills, agents, rules, declarative hooks) and every permission it
 * needs; Censor shows those permissions to the user and grants nothing implicitly.
 *
 * `validate` here checks the manifest shape while you author it. The marketplace repeats the check
 * on submission and Censor applies the policy checks (safe paths, https-only servers, permission
 * coverage) again before installing, so a malformed manifest can never install.
 */
import { Marketplace } from "@opencode/schema/marketplace"
import { Schema, SchemaIssue } from "effect"

export { Marketplace }

export type Manifest = Marketplace.Manifest
export type Permission = Marketplace.Permission
export type CapabilityID = Marketplace.CapabilityID

export interface Issue {
  readonly path: string
  readonly code: string
  readonly message: string
}

export type Result =
  | { readonly ok: true; readonly manifest: Manifest }
  | { readonly ok: false; readonly issues: ReadonlyArray<Issue> }

const decode = Schema.decodeUnknownResult(Marketplace.Manifest, { onExcessProperty: "error" })
const format = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * Identity with a type check: `defineManifest` keeps literal types (so `id` stays a string literal)
 * while making sure the manifest matches the published contract.
 */
export function defineManifest<const M extends Schema.Schema.Type<typeof Marketplace.Manifest>>(manifest: M): M {
  return manifest
}

/** Checks a manifest's shape and reports the schema issue with its path. */
export function validate(input: unknown): Result {
  const decoded = decode(input)
  if (decoded._tag === "Success") return { ok: true, manifest: decoded.success }
  return {
    ok: false,
    issues: format(decoded.failure.issue).issues.map((issue) => ({
      path: issue.path?.length ? issue.path.map(String).join(".") : "$",
      code: "schema",
      message: issue.message,
    })),
  }
}

/** Decodes a `plugin.json` string. Invalid JSON is one issue at `$`. */
export function parse(text: string): Result {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (error) {
    return { ok: false, issues: [{ path: "$", code: "json", message: error instanceof Error ? error.message : String(error) }] }
  }
  return validate(input)
}
