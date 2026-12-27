import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { provideBuild } from "./build-subject.js"
import { noteProcess } from "./diagnostics.js"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-helper-isolation-contracts.mjs")

function run(subject: string, env: NodeJS.ProcessEnv) {
  const next = { ...env }
  delete next.CURSOR_API_KEY
  delete next.OPENCODE_AUTH_CONTENT
  return noteProcess(`${path.basename(script)} ${subject}`, spawnSync("node", [script, subject], { cwd: root, encoding: "utf8", timeout: 20_000, env: next }))
}

test("helper isolation contracts accept this tree and flag each missed bug by what it broke", async () => {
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
    await provideBuild(root, directory)

    const baseline = run(directory, env)
    expect(baseline.status, baseline.stdout + baseline.stderr).toBe(0)
    for (const scenario of [
      "title-retry-keeps-parent", "reduced-catalog-retry-isolated", "parent-finishes-during-lookup",
      "late-helper-result-isolated", "helper-retry-budget-separate", "summary-retry-same-seed",
      "undrained-summary-keeps-result", "title-does-not-restore-parent-budget",
    ]) {
      expect(baseline.stdout).toContain(`HELPER_ISOLATION_CONTRACT=${scenario}:passed`)
    }
    expect(baseline.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=HELPER_ISOLATION_CONTRACTS:passed")

    const language = path.join(directory, "dist/language-model.js")
    const session = path.join(directory, "dist/session.js")
    const languageSource = fs.readFileSync(language, "utf8")
    const sessionSource = fs.readFileSync(session, "utf8")
    const mutations = [
      [language, languageSource, "recover: (recovery) => openSession({ recovery, isolate: activeSession.sideRun })",
        "recover: (recovery) => openSession({ recovery })", "title-retry-keeps-parent", "parent conversation stays bound"],
      [language, languageSource, '(admission.sideRun ? "helper:" : "")', '("")', "title-does-not-restore-parent-budget", "Missing expected rejection: parent keeps its spent retry allowance"],
      [language, languageSource, '(admission.sideRun ? "helper:" : "")', '("")', "helper-retry-budget-separate", "Cursor Run failed after 2 attempts: Cursor API error (code=capacity_limit)"],
      [language, languageSource, "if (reducedHelper || (busyPrior", "if ((busyPrior",
        "parent-finishes-during-lookup", "Run 1 leaves the parent conversation"],
      [language, languageSource, "const replayHelper = sideRun", "const replayHelper = false",
        "summary-retry-same-seed", "helper retry resends the same seed"],
      [language, languageSource, "admission.includePriorResults = true", "admission.includePriorResults = false",
        "undrained-summary-keeps-result", "helper seed holds build output"],
      [session, sessionSource, "return this.sideRunIds.has(result.sessionId);",
        "return false;", "late-helper-result-isolated", "parent conversation stays bound"],
      [language, languageSource, "return isProperCatalogSubset(incomingTools, prior.toolCatalog ?? []);",
        "return false;", "reduced-catalog-retry-isolated", "parent conversation stays bound"],
    ] as const
    for (const [file, source, before, after, scenario, claim] of mutations) {
      expect(source.split(before), before).toHaveLength(2)
      fs.writeFileSync(file, source.replace(before, after))
      const result = run(directory, env)
      fs.writeFileSync(file, source)
      expect(result.status, result.stdout + result.stderr).toBe(1)
      // The base comparison reads this line only, so it has to name the failed claim.
      expect(result.stderr.split("\n")).toContain(`HELPER_ISOLATION_CONTRACT=${scenario}:failed ${claim}`)
      expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=HELPER_ISOLATION_CONTRACTS:failed")
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
  // All nine contract runs at their limit, and the emit before them.
}, 210_000)
