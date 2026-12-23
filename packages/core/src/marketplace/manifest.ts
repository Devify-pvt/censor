import { Marketplace } from "@opencode/schema/marketplace"
import { Schema, SchemaIssue } from "effect"

export namespace MarketplaceManifest {
  export interface Issue {
    readonly path: string
    readonly code: string
    readonly message: string
  }

  export type Result =
    | { readonly ok: true; readonly manifest: Marketplace.Manifest }
    | { readonly ok: false; readonly issues: ReadonlyArray<Issue> }

  const decode = Schema.decodeUnknownResult(Marketplace.Manifest, { onExcessProperty: "error" })
  const format = SchemaIssue.makeFormatterStandardSchemaV1()

  const id = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/
  const capabilityID = /^[a-z][a-z0-9-]*$/
  // semver.org's official expression: no leading zeros, optional prerelease and build parts.
  const semver =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

  /**
   * Validates an untrusted `plugin.json` once, at the boundary that owns it. The schema checks the
   * shape and rejects unknown properties; this function adds the policy a shape cannot express:
   * identifier and version formats, safe package paths, https-only remote servers, unique
   * capability ids, authentication references, and the permission every capability requires.
   */
  export function validate(input: unknown): Result {
    const decoded = decode(input)
    if (decoded._tag === "Failure") {
      return {
        ok: false,
        issues: format(decoded.failure.issue).issues.map((issue) => ({
          path: issue.path?.length ? issue.path.map(String).join(".") : "$",
          code: "schema",
          message: issue.message,
        })),
      }
    }
    const manifest = decoded.success
    const issues: Issue[] = []
    const fail = (path: string, code: string, message: string) => issues.push({ path, code, message })

    if (!id.test(manifest.id)) fail("id", "id", "Use a lowercase reverse-DNS id such as devify.google-workspace.")
    if (!semver.test(manifest.version)) fail("version", "semver", "Version is not a semantic version.")
    if (!semver.test(manifest.minCensorVersion))
      fail("minCensorVersion", "semver", "minCensorVersion is not a semantic version.")
    if (manifest.name.length === 0 || manifest.name.length > 100)
      fail("name", "length", "Name must be 1-100 characters.")
    if (manifest.description.length === 0 || manifest.description.length > 500)
      fail("description", "length", "Description must be 1-500 characters.")
    requirePath(manifest.logo, "logo", fail)
    if (new Set(manifest.platforms).size !== manifest.platforms.length)
      fail("platforms", "duplicate", "Platforms must be unique.")

    const permissions = new Set<Marketplace.Permission>()
    manifest.permissions.forEach((permission, index) => {
      if (permissions.has(permission)) fail(`permissions.${index}`, "duplicate", `${permission} is listed twice.`)
      permissions.add(permission)
    })

    const auth = new Set<string>()
    for (const [index, entry] of (manifest.authentication ?? []).entries()) {
      if (auth.has(entry.id)) fail(`authentication.${index}.id`, "duplicate", `Authentication id ${entry.id} is used twice.`)
      auth.add(entry.id)
      if (!capabilityID.test(entry.id))
        fail(`authentication.${index}.id`, "id", "Use a lowercase kebab-case id (max 64 characters).")
    }

    // One id space across capabilities: the UI keys every contribution by plugin id plus capability id.
    const seen = new Set<string>()
    const claim = (path: string, value: string) => {
      if (!capabilityID.test(value) || value.length > 64) {
        fail(`${path}.id`, "id", "Use a lowercase kebab-case id (max 64 characters).")
        return
      }
      if (seen.has(value)) fail(`${path}.id`, "duplicate", `Capability id ${value} is used more than once.`)
      seen.add(value)
    }

    const capabilities = manifest.capabilities
    for (const [index, server] of (capabilities.mcp ?? []).entries()) {
      claim(`capabilities.mcp.${index}`, server.id)
      if (server.auth !== undefined && !auth.has(server.auth))
        fail(`capabilities.mcp.${index}.auth`, "reference", `Unknown authentication id ${server.auth}.`)
      if (server.transport.type === "stdio") {
        if (server.transport.command.length === 0)
          fail(`capabilities.mcp.${index}.transport.command`, "required", "A stdio server needs a command.")
      } else {
        requireUrl(server.transport.url, `capabilities.mcp.${index}.transport.url`, fail)
      }
      for (const [toolIndex, tool] of (server.tools ?? []).entries()) {
        if (tool.trim().length === 0) fail(`capabilities.mcp.${index}.tools.${toolIndex}`, "empty", "Tool patterns cannot be empty.")
      }
    }
    for (const [index, skill] of (capabilities.skills ?? []).entries()) {
      claim(`capabilities.skills.${index}`, skill.id)
      requirePath(skill.path, `capabilities.skills.${index}.path`, fail)
    }
    for (const [index, agent] of (capabilities.agents ?? []).entries()) {
      claim(`capabilities.agents.${index}`, agent.id)
      requirePath(agent.instructions, `capabilities.agents.${index}.instructions`, fail)
    }
    for (const [index, rule] of (capabilities.rules ?? []).entries()) {
      claim(`capabilities.rules.${index}`, rule.id)
      requirePath(rule.path, `capabilities.rules.${index}.path`, fail)
      if (rule.scope === "language" && !rule.language)
        fail(`capabilities.rules.${index}.language`, "required", "A language-scoped rule needs a language.")
      if (rule.scope === "file" && !rule.glob)
        fail(`capabilities.rules.${index}.glob`, "required", "A file-scoped rule needs a glob.")
      if (rule.priority < -1000 || rule.priority > 1000)
        fail(`capabilities.rules.${index}.priority`, "range", "Priority must be between -1000 and 1000.")
    }
    for (const [index, hook] of (capabilities.hooks ?? []).entries()) {
      claim(`capabilities.hooks.${index}`, hook.id)
      if (hook.action === "inject_instructions" && hook.payload === undefined)
        fail(`capabilities.hooks.${index}.payload`, "required", "inject_instructions needs a payload file.")
      if (hook.payload !== undefined) requirePath(hook.payload, `capabilities.hooks.${index}.payload`, fail)
    }

    // Declaring a capability without its permission would install something the user never agreed to.
    for (const [capability, permission] of [
      ["mcp", "mcp.connect"],
      ["skills", "skills.use"],
      ["agents", "agents.use"],
      ["rules", "rules.use"],
      ["hooks", "hooks.use"],
    ] as const) {
      if ((capabilities[capability] ?? []).length > 0 && !permissions.has(permission))
        fail(`permissions`, "required", `Capability ${capability} requires the ${permission} permission.`)
    }

    const dependencies = new Set<string>()
    for (const [index, dependency] of (manifest.dependencies ?? []).entries()) {
      if (dependency.id === manifest.id) fail(`dependencies.${index}.id`, "self", "A plugin cannot depend on itself.")
      if (dependencies.has(dependency.id)) fail(`dependencies.${index}.id`, "duplicate", `${dependency.id} is listed twice.`)
      dependencies.add(dependency.id)
      if (!semver.test(dependency.version)) fail(`dependencies.${index}.version`, "semver", "Dependency version is not a semantic version.")
    }

    return issues.length ? { ok: false, issues } : { ok: true, manifest }
  }

  function requirePath(value: string, path: string, fail: (path: string, code: string, message: string) => void) {
    if (value.length === 0 || value.length > 512) {
      fail(path, "length", "Path must be 1-512 characters.")
      return
    }
    if (value.includes("\\")) fail(path, "separator", "Use forward slashes in package paths.")
    if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) fail(path, "absolute", "Package paths must be relative.")
    if (value.split("/").some((part) => part === ".." || part === "." || part.length === 0))
      fail(path, "traversal", "Package paths cannot contain empty, '.' or '..' segments.")
  }

  function requireUrl(value: string, path: string, fail: (path: string, code: string, message: string) => void) {
    const url = URL.parse(value)
    if (!url) {
      fail(path, "url", "Not a valid URL.")
      return
    }
    if (url.protocol === "https:") return
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    if (url.protocol === "http:" && local) return
    fail(path, "url", "Remote servers must use https (http is only allowed for localhost).")
  }
}
