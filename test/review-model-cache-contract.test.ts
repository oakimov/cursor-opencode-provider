import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildSubject, emitSubject, freshBuild } from "./build-subject.js"

const root = path.resolve(import.meta.dir, "..")
const windows = process.platform === "win32"

test("the trusted Run check detects cache-root and file-generation mutants", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-cache-contract-"))
  try {
    const env = { ...process.env, NODE_COMPILE_CACHE: path.join(directory, "node-cache"), XDG_CACHE_HOME: path.join(directory, "cache") }
    fs.cpSync(path.join(root, "src"), path.join(directory, "src"), { recursive: true })
    for (const file of ["tsconfig.json", "package.json"]) fs.copyFileSync(path.join(root, file), path.join(directory, file))
    fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), windows ? "junction" : "dir")
    // The contract tests skip the type check, so their JavaScript has to be a real build's.
    let built = freshBuild(root)
    if (!built) {
      await buildSubject(directory, env)
      built = path.join(directory, "built")
      fs.renameSync(path.join(directory, "dist"), built)
    }
    await emitSubject(directory)
    const emitted = path.join(directory, "dist")
    const differing = (fs.readdirSync(emitted, { recursive: true }) as string[]).filter((name) => name.endsWith(".js"))
      .filter((name) => fs.readFileSync(path.join(emitted, name), "utf8") !== fs.readFileSync(path.join(built, name), "utf8"))
    expect(differing).toEqual([])
    expect(fs.existsSync(path.join(emitted, "language-model.js"))).toBe(true)
    const file = path.join(directory, "dist/language-model.js")
    const original = fs.readFileSync(file, "utf8")
    const condition = "availableModelsCache?.filePath === filePath && availableModelsCache.generation === generation"
    expect(original).toContain(condition)
    const snapshot = "const modelInfo = availableModels?.find"
    expect(original).toContain(snapshot)
    for (const [target, replacement, diagnostic] of [
      [condition, condition, ""],
      [condition, 'availableModelsCache?.generation.split(":")[3] === generation.split(":")[3]', "equal-time-other-root:failed"],
      [condition, 'availableModelsCache?.filePath === filePath && availableModelsCache.generation.split(":")[3] === generation.split(":")[3]', "equal-time-replacement:failed"],
      [snapshot, "const modelInfo = availableModelsCache?.models?.find", "inflight-snapshot:failed"],
    ]) {
      fs.writeFileSync(file, original.replace(target!, replacement!))
      // Each variant starts a fresh Node process against a freshly built module graph.
      const result = spawnSync("node", [path.join(root, "scripts/review-model-cache-contract.mjs"), directory], {
        encoding: "utf8", timeout: windows ? 30_000 : 15_000, env,
      })
      expect(result.signal, `${diagnostic || "baseline"}: ${result.stdout}${result.stderr}`).toBeNull()
      expect(result.status, result.stderr).toBe(diagnostic ? 1 : 0)
      if (diagnostic) expect(result.stderr).toContain(diagnostic)
      else {
        expect(result.stdout.match(/MODEL_CACHE_CONTRACT=.*:passed/g)).toHaveLength(9)
        expect(result.stdout).toContain("MODEL_CACHE_CONTRACT=invalid-replacement:passed refused=true")
        expect(result.stdout).toContain("MODEL_CACHE_CONTRACT=recovered-after-invalid:passed")
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
  // The build limit plus all four contract runs at theirs.
}, windows ? 240_000 : 180_000)
