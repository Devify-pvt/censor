import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Marketplace, defineManifest, parse, validate } from "../src/index.js"

const manifest = {
  manifestVersion: 1,
  id: "devify.example",
  name: "Example",
  description: "An example plugin.",
  version: "0.1.0",
  author: "Devify",
  publisher: { id: "devify", name: "Devify" },
  logo: "logo.png",
  category: "development",
  minCensorVersion: "2.6.5",
  platforms: ["windows"],
  capabilities: { skills: [{ id: "helper", name: "Helper", path: "skills/helper" }] },
  permissions: ["skills.use"],
}

describe("plugin-sdk", () => {
  test("defineManifest keeps the literal types", () => {
    const decoded = Schema.decodeUnknownSync(Marketplace.Manifest)(manifest)
    const defined = defineManifest({ ...decoded, id: "devify.literal" as Marketplace.ID })
    expect(String(defined.id)).toBe("devify.literal")
  })

  test("validate accepts a shaped manifest", () => {
    const result = validate(manifest)
    expect(result.ok).toBe(true)
  })

  test("validate reports a schema issue with its path", () => {
    const version = validate({ ...manifest, version: 1 })
    if (version.ok) throw new Error("expected failure")
    expect(version.issues.map((issue) => issue.path)).toContain("version")

    const platform = validate({ ...manifest, platforms: ["amiga"] })
    if (platform.ok) throw new Error("expected failure")
    expect(platform.issues.map((issue) => issue.path)).toContain("platforms.0")
  })

  test("parse reports invalid JSON as one issue at the root", () => {
    const result = parse("{ not json")
    if (result.ok) throw new Error("expected failure")
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.path).toBe("$")
    expect(result.issues[0]?.code).toBe("json")
  })

  test("parse round-trips a valid manifest", () => {
    const result = parse(JSON.stringify(manifest))
    expect(result.ok).toBe(true)
  })
})
