import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { provideBuild } from "./build-subject.js"
import { noteProcess } from "./diagnostics.js"
import { posixOnly } from "./platform.js"

const root = path.resolve(import.meta.dir, "..")
const script = path.join(root, "scripts/review-compaction-contracts.mjs")

function run(subject: string) {
  const env = { ...process.env }
  delete env.CURSOR_API_KEY
  delete env.OPENCODE_AUTH_CONTENT
  return noteProcess(`${path.basename(script)} ${subject}`, spawnSync(process.execPath, [script, subject], { cwd: root, encoding: "utf8", timeout: 30_000, env }))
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
  expect(result.stdout).toContain("COMPACTION_CONTRACT=classic-edit-rows:passed")
  expect(result.stdout).toContain("COMPACTION_CONTRACT=opencode2-edit-rows:passed")
  expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=COMPACTION_CONTRACTS:passed")
})

test.skipIf(posixOnly)("live compaction follows the live trust rule and a compaction diff", () => {
  const base = "b".repeat(40)
  const head = "a".repeat(40)
  const invoke = (diff: string | null, trust: boolean, extra: Record<string, string> = {}) => spawnSync("bash", ["-c", `
    set -euo pipefail
    source scripts/isolated-check.sh
    check_install_harness_deps() { return 0; }
    git() {
      case "$*" in
        *fetch*|*archive*) return 0 ;;
        *rev-parse*)
          count=0
          if [[ -n "\${REVPARSE_COUNT_FILE:-}" ]]; then
            if [[ -f "$REVPARSE_COUNT_FILE" ]]; then
              count="$(cat "$REVPARSE_COUNT_FILE")"
            fi
            count=$((count + 1))
            printf '%s\\n' "$count" > "$REVPARSE_COUNT_FILE"
          fi
          if [[ -n "\${MISMATCH_AFTER:-}" && "$count" -gt "$MISMATCH_AFTER" ]]; then
            printf '%s\\n' "$OTHER_SHA"
          else
            printf '%s\\n' "$CURSOR_REVIEW_TRUST_SHA"
          fi
          ;;
        *merge-base*) printf '%s\\n' "$BASE_SHA" ;;
        *diff*scripts/generate-cursor-pricing.ts*|*diff*src/shell-native.ts*|*diff*src/early-tool-rows.ts*|*diff*src/image-staging.ts*|*diff*src/image-input.ts*|*diff*src/errors.ts*|*diff*src/context/dynamic-catalog.ts*) return 0 ;;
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
      MISMATCH_AFTER: "",
      OTHER_SHA: "",
      ...extra,
    },
  })

  const docs = invoke("README.md", true)
  expect(docs.status, docs.stdout + docs.stderr).toBe(0)
  expect(docs.stdout).toContain("LIVE_PRICING=skipped (no pricing changes)")
  expect(docs.stdout).toContain("LIVE_COMPACTION_DIFF=none")
  expect(docs.stdout).toContain("LIVE_COMPACTION=skipped")
  expect(docs.stdout).not.toContain("COMPACTION_INVOKED")
  expect(docs.stdout).not.toContain("test-only-no-credential")

  // A needed live run that did not happen exits 3, not 0.
  const untrusted = invoke("src/language-model.ts", false)
  expect(untrusted.status, untrusted.stderr).toBe(3)
  expect(untrusted.stdout).toContain("live_needed=LIVE_COMPACTION")
  expect(untrusted.stdout).toContain("LIVE_COMPACTION=skipped")
  expect(untrusted.stdout).not.toContain("COMPACTION_INVOKED")

  const touched = invoke("src/language-model.ts", true)
  expect(touched.status, `${touched.stdout}\n${touched.stderr}`).toBe(0)
  expect(touched.stdout).toContain("COMPACTION_RETRY_CONTRACTS=passed")
  expect(touched.stdout, `${touched.stdout}\n${touched.stderr}`).toContain("LIVE_COMPACTION_DIFF=src/language-model.ts")
  expect(touched.stdout).toContain("COMPACTION_INVOKED")

  const mismatchSha = "c".repeat(40)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-trust-"))
  try {
    for (const changed of ["src/host-steer.ts", "src/host-history-rewrite.ts", "src/lost-request.ts", "src/protocol/turn-provenance.ts"]) {
      const history = invoke(changed, true)
      expect(history.status, `${changed}\n${history.stdout}\n${history.stderr}`).toBe(0)
      expect(history.stdout, changed).toContain(`LIVE_COMPACTION_DIFF=${changed}`)
      expect(history.stdout, changed).toContain("COMPACTION_INVOKED")
      expect(history.stdout, changed).toContain("KEY_PRESENT=1")
      expect(history.stdout + history.stderr, changed).not.toContain("test-only-no-credential")

      const withheld = invoke(changed, false)
      expect(withheld.status, `${changed}\n${withheld.stdout}\n${withheld.stderr}`).toBe(3)
      expect(withheld.stdout, changed).toContain("LIVE_COMPACTION=skipped")
      expect(withheld.stdout, changed).toContain("CURSOR_API_KEY was not passed")
      expect(withheld.stdout, changed).not.toContain("COMPACTION_INVOKED")
      expect(withheld.stdout, changed).not.toContain("KEY_PRESENT=1")
      expect(withheld.stdout + withheld.stderr, changed).not.toContain("test-only-no-credential")

      const mismatch = invoke(changed, true, {
        MISMATCH_AFTER: "1",
        OTHER_SHA: mismatchSha,
        REVPARSE_COUNT_FILE: path.join(scratch, changed.replaceAll("/", "-")),
      })
      expect(mismatch.status, `${changed}\n${mismatch.stdout}\n${mismatch.stderr}`).toBe(2)
      expect(mismatch.stderr, changed).toContain("Refusing to forward the key")
      expect(mismatch.stdout + mismatch.stderr, changed).not.toContain("COMPACTION_INVOKED")
      expect(mismatch.stdout + mismatch.stderr, changed).not.toContain("KEY_PRESENT=1")
      expect(mismatch.stdout + mismatch.stderr, changed).not.toContain("test-only-no-credential")
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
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

test("edit row contracts fail on each major when a row separates a call from its output or stays a call", () => {
  const directory = copySubject()
  try {
    for (const [file, scenario, unaffected, mutations] of [
      ["src/classic-tool-results.ts", "classic-edit-rows", "opencode2-edit-rows", [
        ["else parts.splice(firstCall++, 0, row)", "else parts.push(row)", "separates a host call"],
        ["providerID === CURSOR_PROVIDER_ID) return [...messages]", "providerID) return [...messages]", "still a tool call"],
      ]],
      ["src/opencode2/tool-results.ts", "opencode2-edit-rows", "classic-edit-rows", [
        ["else replay.splice(firstCall++, 0, row)", "else replay.push(row)", "separates a host call"],
        ["return replayCursorRows(msg, msg.content)", "return msg", "still a tool call"],
      ]],
    ] as const) {
      const target = path.join(directory, file)
      const source = fs.readFileSync(target, "utf8")
      for (const [before, after, reason] of mutations) {
        expect(source.split(before), before).toHaveLength(2)
        fs.writeFileSync(target, source.replace(before, after))
        const result = run(directory)
        expect(result.status, result.stdout + result.stderr).toBe(1)
        expect(result.stderr).toMatch(new RegExp(`COMPACTION_CONTRACT=${scenario}:failed .*${reason}`))
        expect(result.stdout).toContain(`COMPACTION_CONTRACT=${unaffected}:passed`)
      }
      fs.writeFileSync(target, source)
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("compaction contracts flag independent import failures even when ordinary replies work", async () => {
  const directory = copySubject()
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
    for (const file of ["tsconfig.json", "package.json"]) fs.copyFileSync(path.join(root, file), path.join(directory, file))
    await provideBuild(root, directory)
    const runRetryContract = () => spawnSync("node", [path.join(root, "scripts/review-compaction-retry.mjs"), directory], {
      cwd: root, encoding: "utf8", timeout: 20_000, env,
    })
    const baseline = runRetryContract()
    expect(baseline.status, baseline.stderr).toBe(0)
    for (const scenario of [
      "opencode2-foreground-hook", "import-replay-classic", "import-replay-hook", "import-setup-retry", "import-setup-shared-budget",
      "import-stop-during-backoff", "import-discarded-finish", "import-failed-refusal",
      "switch-own-repeat", "switch-same-words", "switch-same-request", "switch-classic-kept-tail",
      "switch-classic-after-summary", "switch-modern-summary", "switch-modern-after-summary",
      "switch-classic-other-summary", "switch-classic-same-request", "switch-modern-same-request",
      "pending-modern", "pending-classic", "stopped-classic", "stopped-modern", "pending-quoted-classic",
    ]) {
      expect(baseline.stdout).toContain(`COMPACTION_RETRY_CONTRACT=${scenario}:passed`)
    }
    expect(baseline.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=COMPACTION_RETRY_CONTRACTS:passed")

    const file = path.join(directory, "dist/language-model.js")
    const source = fs.readFileSync(file, "utf8")
    const regressions = [
      ["initialSession: await openInitialImport()", "initialSession: await openImport()"],
      ["await sleepForRetry(delayMs, retryOwner)", "await new Promise((resolve) => setTimeout(resolve, delayMs))"],
      ["if (streamClosed || !controller)", "if (!controller) return true;\n        if (streamClosed)"],
      ['await rejectExec(parsed, reason, "allowTools=false");',
        'try { await rejectExec(parsed, reason, "allowTools=false"); } catch (error) { if (!controller) return; throw error; }'],
    ] as const
    let subject = source
    for (const [before, after] of regressions) {
      expect(subject.split(before), before).toHaveLength(2)
      subject = subject.replace(before, after)
    }
    fs.writeFileSync(file, subject)

    // Reintroduce #319's joined-text matcher in the disposable build. It
    // crosses part boundaries and also erases examples in the user's text.
    const provenance = path.join(directory, "dist/protocol/turn-provenance.js")
    const original = fs.readFileSync(provenance, "utf8")
    const joined = original.replace(" && !isSystemReminder(part.text)", "")
      .replace("normalizeText(text);", String.raw`normalizeText(text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ""));`)
    expect(joined).not.toBe(original)
    fs.writeFileSync(provenance, joined)
    const result = runRetryContract()
    fs.writeFileSync(provenance, original)
    expect(result.status, result.stderr).toBe(1)
    expect(result.stdout).toContain("COMPACTION_RETRY_CONTRACT=import-replay-hook:passed")
    expect(result.stdout).toContain("COMPACTION_RETRY_CONTRACT=pending-modern:passed")
    expect(result.stdout).toContain("COMPACTION_RETRY_CONTRACT=pending-classic:passed")
    for (const host of ["classic", "modern"]) {
      expect(result.stderr).toContain(`COMPACTION_RETRY_CONTRACT=stopped-${host}:failed compaction replayed the stopped request`)
    }
    expect(result.stderr).toContain("COMPACTION_RETRY_CONTRACT=pending-quoted-classic:failed compaction dropped a different request")
    for (const scenario of [
      "import-setup-retry", "import-setup-shared-budget", "import-stop-during-backoff", "import-discarded-finish", "import-failed-refusal",
    ]) {
      expect(result.stderr).toContain(`COMPACTION_RETRY_CONTRACT=${scenario}:failed`)
    }
    expect(result.stdout.trimEnd()).toEndWith("REVIEW_CONTRACT_COMPLETE=COMPACTION_RETRY_CONTRACTS:failed")

    // Files written elsewhere under TMPDIR fail the Node TMPDIR guard and are removed.
    const leaky = source.replace(
      "export async function settleRunSavesForTests() {",
      'export async function settleRunSavesForTests() {\n  fs.writeFileSync(path.join(process.env.TMPDIR, "compaction-retry-stray"), "x");',
    )
    expect(leaky).not.toBe(source)
    fs.writeFileSync(file, leaky)
    const leaked = runRetryContract()
    expect(leaked.status, leaked.stdout + leaked.stderr).toBe(1)
    expect(leaked.stderr).toContain("left 1 entries in TMPDIR: compaction-retry-stray")
    expect(fs.readdirSync(scratch)).toEqual([])
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
  // The build limit plus all three contract runs at theirs.
}, 180_000)

test.skipIf(posixOnly)("isolated review boundary stages node-tmpdir.mjs alongside contract probes", () => {
  const result = spawnSync("bash", ["-c", `
    set -euo pipefail
    source scripts/isolated-check.sh
    trap check_cleanup EXIT
    check_supervise() {
      local bind=""
      while [[ "$#" -gt 0 ]]; do
        if [[ "$1" == "--ro-bind" ]]; then bind="$2"; shift 2; continue; fi
        shift
      done
      local host="\${bind%%:*}" dest="\${bind#*:}"
      printf 'DEST=%s\\n' "$dest"
      test -f "$host/scripts/review-compaction-retry.mjs"
      test -f "$host/scripts/review-mcp-name-contracts.mjs"
      test -f "$host/scripts/review-helper-isolation-contracts.mjs"
      test -f "$host/test/node-tmpdir.mjs"
      echo STAGED_OK
    }
    check_run_isolated true
  `], { cwd: root, encoding: "utf8" })
  expect(result.status, result.stdout + result.stderr).toBe(0)
  expect(result.stdout).toContain("DEST=/opt/harness")
  expect(result.stdout).toContain("STAGED_OK")
})
