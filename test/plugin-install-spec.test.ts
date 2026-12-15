import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")
const PACKAGE = "cursor-opencode-provider"
const GUIDES = ["README.md", ...readdirSync(path.join(ROOT, "docs")).filter(name => name.endsWith(".md")).map(name => `docs/${name}`)]

/** Entries for this package in every documented `"plugin"` (1.x) or `"plugins"` list. */
function documentedSpecs(text: string): string[] {
  return [...text.matchAll(/"plugins?":\s*\[([^\]]*)\]/g)]
    .flatMap(list => [...list[1].matchAll(/"([^"]*)"/g)].map(entry => entry[1]))
    .filter(spec => spec.startsWith(PACKAGE))
}

// Both hosts hand a configured package to npm, which reads `name/sub/path` as a
// local directory and `name/sub` as a GitHub repository, so a subpath never
// installs (#282). OpenCode 2.x then resolves the package's `./server` export.
describe("npm plugin install", () => {
  test("every documented plugin entry is the package name with an optional version", () => {
    const specs = GUIDES.flatMap(file =>
      documentedSpecs(readFileSync(path.join(ROOT, file), "utf8")).map(spec => ({ file, spec })))
    for (const file of ["README.md", "docs/opencode-2.md"]) expect(specs.map(item => item.file)).toContain(file)
    expect(specs.filter(item => !/^cursor-opencode-provider(?:@[^/\s]+)?$/.test(item.spec))).toEqual([])
  })

  test("./server resolves to the 2.x plugin", async () => {
    const { exports } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
    expect(exports["./server"]).toEqual(exports["./plugin/opencode2"])
    expect(exports["./server"].import).toBe("./dist/plugin-opencode2.js")
    const plugin = (await import("../src/plugin-opencode2.js")).default
    expect(plugin.id).toBe("cursor.provider")
    expect(plugin.setup).toBeFunction()
  })
})
