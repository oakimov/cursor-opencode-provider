import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")
const ENTRY = path.join(ROOT, "src/gui/index.ts")
const OUT_DIR = path.join(ROOT, "dist/gui-experimental")
const LEGACY_BUNDLE = path.join(ROOT, "dist/gui-experimental.cjs")

const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
  readonly version: string
}

const manifest = [
  'id = "cursor-usage"',
  'name = "Cursor Usage"',
  `version = "${pkg.version}"`,
  'contract = "1.22"',
  'description = "Show Cursor plan allowance and recent spend for Cursor sessions"',
  'entry = "init.js"',
  'capabilities = ["server-rpc"]',
  "",
].join("\n")

const built = await Bun.build({
  entrypoints: [ENTRY],
  format: "cjs",
  target: "browser",
  external: ["@opencode/plugin", "@opencode/ui"],
})

if (!built.success) {
  for (const log of built.logs) console.error(log)
  process.exit(1)
}

const code = await built.outputs[0]!.text()
// OpenCode Desktop's Psychoscript loader (`verify_module_half`) expects
// `module.exports` itself to be the value returned by `plugin.defineWindow(...)`,
// whereas CJS transpilation of `export default` places it on `exports.default`.
const unwrapped = `${code}\nif (module.exports && module.exports.default) module.exports = module.exports.default;\n`

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(path.join(OUT_DIR, "init.js"), unwrapped, "utf8")
writeFileSync(path.join(OUT_DIR, "plugin.toml"), manifest, "utf8")
if (existsSync(LEGACY_BUNDLE)) rmSync(LEGACY_BUNDLE)
