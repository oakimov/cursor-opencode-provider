import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-helper-isolation-contracts.mjs")

function run(subject: string, env: NodeJS.ProcessEnv = process.env) {
  const next = { ...env }
  delete next.CURSOR_API_KEY
  delete next.OPENCODE_AUTH_CONTENT
  return spawnSync("node", [script, subject], { cwd: root, encoding: "utf8", timeout: 90_000, env: next })
}

test("helper isolation contracts accept this tree", () => {
  const result = run(root)
  expect(result.status, result.stdout + result.stderr).toBe(0)
  for (const scenario of [
    "title-retry-keeps-parent", "reduced-catalog-retry-isolated", "parent-finishes-during-lookup",
    "late-helper-result-isolated", "helper-retry-budget-separate", "summary-retry-same-seed",
    "undrained-summary-keeps-result", "title-does-not-restore-parent-budget",
  ]) {
    expect(result.stdout).toContain(`HELPER_ISOLATION_CONTRACT=${scenario}:passed`)
  }
  expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=HELPER_ISOLATION_CONTRACTS:passed")
}, 90_000)

test("helper isolation contracts flag a recover that drops isolation, a shared retry budget and a lost side-run tombstone", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "helper-isolation-contract-"))
  try {
    const scratch = path.join(directory, "tmp")
    fs.mkdirSync(scratch)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_COMPILE_CACHE: path.join(directory, "node-cache"),
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
    }
    delete env.CURSOR_API_KEY
    delete env.OPENCODE_AUTH_CONTENT
    fs.cpSync(path.join(root, "src"), path.join(directory, "src"), { recursive: true })
    fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir")
    for (const file of ["tsconfig.json", "package.json"]) fs.copyFileSync(path.join(root, file), path.join(directory, file))
    const build = spawnSync(process.execPath, ["run", "build"], { cwd: directory, encoding: "utf8", timeout: 45_000, env })
    expect(build.status, build.stdout + build.stderr).toBe(0)

    const language = path.join(directory, "dist/language-model.js")
    const session = path.join(directory, "dist/session.js")
    const languageSource = fs.readFileSync(language, "utf8")
    const sessionSource = fs.readFileSync(session, "utf8")
    const mutations = [
      [language, languageSource, "recover: (recovery) => openSession({ recovery, isolate: activeSession.sideRun })",
        "recover: (recovery) => openSession({ recovery })", "title-retry-keeps-parent"],
      [language, languageSource, '(admission.sideRun ? "helper:" : "")', '("")', "helper-retry-budget-separate"],
      [session, sessionSource, "return this.getTombstone(this.key(result.sessionId, result.execId))?.sideRun === true;",
        "return false;", "late-helper-result-isolated"],
    ] as const
    for (const [file, source, before, after, scenario] of mutations) {
      expect(source.split(before), before).toHaveLength(2)
      fs.writeFileSync(file, source.replace(before, after))
      const result = run(directory, env)
      fs.writeFileSync(file, source)
      expect(result.status, result.stdout + result.stderr).toBe(1)
      expect(result.stderr).toContain(`HELPER_ISOLATION_CONTRACT=${scenario}:failed`)
      expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=HELPER_ISOLATION_CONTRACTS:failed")
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}, 120_000)
