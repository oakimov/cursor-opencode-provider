import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-plan-contracts.mjs")

function run(subject: string) {
  const env = { ...process.env }
  delete env.CURSOR_API_KEY
  delete env.OPENCODE_AUTH_CONTENT
  return noteProcess(`${path.basename(script)} ${subject}`, spawnSync("bun", [script, subject], { cwd: root, encoding: "utf8", timeout: 30_000, env }))
}

function copySubject(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "plan-contract-"))
  fs.cpSync(path.join(root, "src"), path.join(directory, "src"), { recursive: true })
  fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  fs.copyFileSync(path.join(root, "package.json"), path.join(directory, "package.json"))
  return directory
}

const fixedMarker = "if (planWrite) session.planWrite = planWrite"
const treeKeepsLaterWrite = fs.readFileSync(path.join(root, "src/language-model.ts"), "utf8").includes(fixedMarker)

test("CreatePlan contracts match whether this tree keeps a later write outcome", () => {
  const result = run(root)
  if (!treeKeepsLaterWrite) {
    // Main still rewrites a later plan-write failure after a sibling refusal
    // and drops the Run when the remote closes during receipt persistence.
    // The contract has to flag that tree until the product fix lands.
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stderr).toContain("CREATE_PLAN_CONTRACT=parallel-refusal-keeps-write-error:failed later result lost its own outcome after a sibling refusal")
    expect(result.stderr).toContain("CREATE_PLAN_CONTRACT=close-during-receipt-keeps-terminal-frames:failed remote close during post-reply persistence dropped the Run")
    expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=CREATE_PLAN_CONTRACTS:failed")
    return
  }
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain("CREATE_PLAN_CONTRACT=parallel-refusal-keeps-write-error:passed")
  expect(result.stdout).toContain("CREATE_PLAN_CONTRACT=close-during-receipt-keeps-terminal-frames:passed")
  expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=CREATE_PLAN_CONTRACTS:passed")
})

test("CreatePlan contracts flag a later result rewritten by a sibling refusal and a Run dropped during receipt cleanup", () => {
  if (!treeKeepsLaterWrite) {
    const result = run(root)
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stderr).toContain("CREATE_PLAN_CONTRACT=parallel-refusal-keeps-write-error:failed later result lost its own outcome after a sibling refusal")
    expect(result.stderr).toContain("CREATE_PLAN_CONTRACT=close-during-receipt-keeps-terminal-frames:failed remote close during post-reply persistence dropped the Run")
    expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=CREATE_PLAN_CONTRACTS:failed")
    return
  }
  const directory = copySubject()
  try {
    const language = path.join(directory, "src/language-model.ts")
    const session = path.join(directory, "src/session.ts")
    let source = fs.readFileSync(language, "utf8")
    const regressions = [
      [
        `          planWrite = r.error !== undefined || r.interrupted || r.refusal
            ? { saved: false, reason: r.error?.trim() || r.refusal }
            : { saved: true }
          if (!planWrite.saved || session.planReviewDeclined) {
            completedPlanOperation = receiptHostCallId
            const reason = planWrite.saved ? CREATE_PLAN_NOT_APPROVED_REASON : planWrite.reason || "Failed to write plan file"`,
        `          if (reviewResult.error !== undefined || r.interrupted || r.refusal) {
            completedPlanOperation = receiptHostCallId
            const reason = reviewResult.error?.trim() || r.refusal
            planWrite = { saved: false, reason }`,
      ],
      [
        "if (planWrite) session.planWrite = planWrite",
        "if (planWrite && !session.planReviewDeclined) session.planWrite = planWrite",
      ],
      [
        "session.answeredContinuation = true\n      clearPlanOperation(session.openCodeSessionId, completedPlanOperation)",
        "clearPlanOperation(session.openCodeSessionId, completedPlanOperation)",
      ],
    ] as const
    for (const [before, after] of regressions) {
      expect(source.split(before), before).toHaveLength(2)
      source = source.replace(before, after)
    }
    fs.writeFileSync(language, source)
    const held = fs.readFileSync(session, "utf8")
    expect(held).toContain("or clears a plan receipt after replying")
    const result = run(directory)
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stderr).toContain("CREATE_PLAN_CONTRACT=parallel-refusal-keeps-write-error:failed later result lost its own outcome after a sibling refusal")
    expect(result.stderr).toContain("CREATE_PLAN_CONTRACT=close-during-receipt-keeps-terminal-frames:failed remote close during post-reply persistence dropped the Run")
    expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=CREATE_PLAN_CONTRACTS:failed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
