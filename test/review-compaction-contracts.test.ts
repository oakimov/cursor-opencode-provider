import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-compaction-contracts.mjs")

function run(subject: string) {
  return spawnSync(process.execPath, [script, subject], { cwd: root, encoding: "utf8", timeout: 30_000 })
}

function copySubject(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-contract-"))
  fs.cpSync(path.join(root, "src"), path.join(directory, "src"), { recursive: true })
  fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  return directory
}

test("compaction contracts accept this tree", () => {
  const result = run(root)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain("COMPACTION_CONTRACT=summarize-action:passed")
  expect(result.stdout).toContain("COMPACTION_CONTRACT=prepend-cap:passed")
  expect(result.stdout).toContain("COMPACTION_CONTRACT=template-stripped:passed")
  expect(result.stdout).toContain("COMPACTION_CONTRACT=provisional-field:passed")
  expect(result.stdout).toContain("COMPACTION_CONTRACT=classic-entrypoint:passed")
  expect(result.stdout).toContain("COMPACTION_CONTRACT=opencode2-entrypoint:passed")
  expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=COMPACTION_CONTRACTS:passed")
})

test("live compaction follows the live trust rule and a compaction diff", () => {
  const base = "b".repeat(40)
  const head = "a".repeat(40)
  const invoke = (diff: string | null, trust: boolean) => spawnSync("bash", ["-c", `
    set -euo pipefail
    source scripts/isolated-check.sh
    git() {
      case "$*" in
        *fetch*|*archive*) return 0 ;;
        *rev-parse*) printf '%s\\n' "$CURSOR_REVIEW_TRUST_SHA" ;;
        *merge-base*) printf '%s\\n' "$BASE_SHA" ;;
        *diff*scripts/generate-cursor-pricing.ts*) return 0 ;;
        *diff*) [[ "$DIFF_NAMES" != unavailable ]] && printf '%s\\n' "$DIFF_NAMES" ;;
        *) return 1 ;;
      esac
    }
    tar() { return 0; }
    check_step() {
      if [[ "$1" == MODEL_CONTRACTS ]]; then check_base_commit="$BASE_SHA"; fi
      printf '%s=passed\\n' "$1"
    }
    check_pr_base_sha() { printf '%s\\n' "$BASE_SHA"; }
    check_run_live_compaction() {
      if [[ -n "\${CURSOR_API_KEY:-}" ]]; then printf '%s\\n' KEY_PRESENT=1; fi
      printf '%s\\n' COMPACTION_INVOKED
      return 0
    }
    check_main 156 --live-compaction
  `], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      BASE_SHA: base,
      DIFF_NAMES: diff ?? "unavailable",
      CURSOR_REVIEW_TRUST: trust ? "1" : "",
      CURSOR_REVIEW_TRUST_SHA: head,
      CURSOR_API_KEY: "test-only-no-credential",
    },
  })

  const docs = invoke("README.md", true)
  expect(docs.status, docs.stdout + docs.stderr).toBe(0)
  expect(docs.stdout).toContain("LIVE_PRICING=skipped (no pricing changes)")
  expect(docs.stdout).toContain("LIVE_COMPACTION_DIFF=none")
  expect(docs.stdout).toContain("LIVE_COMPACTION=skipped")
  expect(docs.stdout).not.toContain("COMPACTION_INVOKED")
  expect(docs.stdout).not.toContain("test-only-no-credential")

  const untrusted = invoke("src/language-model.ts", false)
  expect(untrusted.status, untrusted.stderr).toBe(0)
  expect(untrusted.stdout).toContain("LIVE_COMPACTION=skipped")
  expect(untrusted.stdout).not.toContain("COMPACTION_INVOKED")

  const touched = invoke("src/language-model.ts", true)
  expect(touched.status, `${touched.stdout}\n${touched.stderr}`).toBe(0)
  expect(touched.stdout, `${touched.stdout}\n${touched.stderr}`).toContain("LIVE_COMPACTION_DIFF=src/language-model.ts")
  expect(touched.stdout).toContain("COMPACTION_INVOKED")

  for (const path of ["src/host-steer.ts", "src/host-history-rewrite.ts", "src/lost-request.ts", "src/protocol/turn-provenance.ts"]) {
    const history = invoke(path, true)
    expect(history.status, `${path}\n${history.stdout}\n${history.stderr}`).toBe(0)
    expect(history.stdout, path).toContain(`LIVE_COMPACTION_DIFF=${path}`)
    expect(history.stdout, path).toContain("COMPACTION_INVOKED")
  }
  expect(touched.stdout).toContain("KEY_PRESENT=1")
  expect(touched.stdout).not.toContain("test-only-no-credential")

  const unavailable = invoke(null, true)
  expect(unavailable.status, unavailable.stdout + unavailable.stderr).toBe(1)
  expect(unavailable.stdout).toContain("LIVE_COMPACTION_DIFF=unavailable")
  expect(unavailable.stdout).not.toContain("COMPACTION_INVOKED")
})

test("compaction contracts fail when the prepend cap or the summarize action changes", () => {
  const directory = copySubject()
  try {
    const request = path.join(directory, "src/protocol/request.ts")
    const source = fs.readFileSync(request, "utf8")
    fs.writeFileSync(request, source.replace("MAX_PREPENDED_HISTORY_PARTS = 5", "MAX_PREPENDED_HISTORY_PARTS = 9"))
    const cap = run(directory)
    expect(cap.status, cap.stderr).toBe(1)
    expect(cap.stderr).toContain("COMPACTION_CONTRACT=prepend-cap:failed")
    expect(cap.stdout).toContain("COMPACTION_CONTRACT=summarize-action:passed")
    expect(cap.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=COMPACTION_CONTRACTS:failed")

    fs.writeFileSync(request, source.replace('input.action === "summarize"', 'input.action === "summarize-disabled"'))
    const action = run(directory)
    expect(action.status, action.stderr).toBe(1)
    expect(action.stderr).toContain("COMPACTION_CONTRACT=summarize-action:failed")
    expect(action.stdout).toContain("COMPACTION_CONTRACT=prepend-cap:passed")

    fs.writeFileSync(request, source)
    const messages = path.join(directory, "src/protocol/messages.ts")
    const descriptor = fs.readFileSync(messages, "utf8")
    const mutated = descriptor.replace('id: 4, name: "summarize_action"', 'id: 6, name: "summarize_action"')
    expect(mutated).not.toBe(descriptor)
    fs.writeFileSync(messages, mutated)
    const wrongTag = run(directory)
    expect(wrongTag.status, wrongTag.stderr).toBe(1)
    expect(wrongTag.stderr).toContain("COMPACTION_CONTRACT=summarize-action:failed")
    expect(wrongTag.stdout).toContain("COMPACTION_CONTRACT=prepend-cap:passed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
