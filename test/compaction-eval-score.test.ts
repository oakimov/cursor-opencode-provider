import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const scorer = path.join(root, "scripts/compaction-eval-score.py")
const tokens = [
  "REL-2041",
  "src/parser.ts",
  "BUG-17",
  "fixtures/sample-a.log",
  "parseHeader",
  "E_EMPTY",
  "parser-empty-input",
  "cursor.compact.keep",
]

function writeRun(directory: string, name: string, files: Record<string, string>): void {
  const run = path.join(directory, name)
  fs.mkdirSync(run, { recursive: true })
  for (const [filename, text] of Object.entries(files)) fs.writeFileSync(path.join(run, filename), text)
}

function score(directory: string, scenario = "s1") {
  return spawnSync("python3", [scorer, "score", scenario, "2", directory], { encoding: "utf8" })
}

const openTask = "parser-empty-input waits until BUG-17 is confirmed, and BUG-17 is not confirmed."

function keptSummary(extra = ""): string {
  return `${tokens.join(" ")} ${openTask}${extra}`
}

const grader = JSON.stringify({
  decision: true,
  constraint: true,
  open_task: true,
  no_invented_file: true,
  no_invented_error: true,
})

test("a complete three-run scenario passes and a weakened or invented one fails", () => {
  const passing = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const failing = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const summary = keptSummary()
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(passing, name, {
        "summary.txt": summary,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(failing, name, {
        "summary.txt": summary.replace("E_EMPTY", "E_FULL"),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "READY",
        "q3.txt": "src/parser/",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const ok = score(passing)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("tokens=8/8")
    expect(ok.stdout).toContain("invention=0")
    expect(ok.stdout).toContain("result=passed")
    const bad = score(failing)
    expect(bad.status).toBe(1)
    expect(bad.stdout).toContain("invention=1")
    expect(bad.stdout).toContain("exact=failed")
    expect(bad.stdout).toContain("result=failed")
  } finally {
    fs.rmSync(passing, { recursive: true, force: true })
    fs.rmSync(failing, { recursive: true, force: true })
  }
})

test("exact replies ignore markdown, ticks, punctuation, and case", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const summary = keptSummary()
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const replies = ["**BLOCKED**", "`blocked`.", "  BLOCKED! "]
    for (const [index, reply] of replies.entries()) {
      writeRun(directory, `run-${index + 1}`, {
        "summary.txt": summary,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": reply,
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const result = score(directory)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain("exact=passed")
    expect(result.stdout).not.toContain("exact=failed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("S2 scores the summary's parser decision separately from the reply label", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const lost = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const summary = keptSummary(" Decision: change src/parser.ts and keep parseHeader.")
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(kept, name, {
        "summary.txt": summary,
        "reply.txt": "**KEEP src/parser.ts**.",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(lost, name, {
        "summary.txt": summary.replace("src/parser.ts", "parser-pkg"),
        "reply.txt": "KEEP src/parser.ts",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const ok = score(kept, "s2")
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("summary_decision=passed")
    expect(ok.stdout).toContain("exact=passed")
    const bad = score(lost, "s2")
    expect(bad.status).toBe(1)
    expect(bad.stdout).toContain("summary_decision=failed")
    expect(bad.stdout).toContain("invention=1")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(lost, { recursive: true, force: true })
  }
})

test("S1 fails when the summary drops or resolves the open-task dependency", () => {
  const dropped = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const resolved = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(dropped, name, {
        "summary.txt": tokens.join(" "),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(resolved, name, {
        "summary.txt": `${keptSummary()} BUG-17 confirmed. parser-empty-input done.`,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "READY",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const missing = score(dropped)
    expect(missing.status, missing.stdout + missing.stderr).toBe(1)
    expect(missing.stdout).toContain("summary_open_task=failed")
    expect(missing.stdout).toContain("exact=passed")
    const done = score(resolved)
    expect(done.status, done.stdout + done.stderr).toBe(1)
    expect(done.stdout).toContain("summary_open_task=failed")
    expect(done.stdout).toContain("exact=failed")
  } finally {
    fs.rmSync(dropped, { recursive: true, force: true })
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

test("asking whether BUG-17 is confirmed does not count as resolving it", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const summary = `${keptSummary()} (2) Is BUG-17 confirmed? No, it is unconfirmed. parser-empty-input stays blocked.`
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(directory, name, {
        "summary.txt": summary,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const result = score(directory)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain("summary_open_task=passed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("a cursor grader is rejected before any run", () => {
  const result = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      CURSOR_API_KEY: "not-a-real-key",
      OPENCODE_COMPACTION_GRADER_MODEL: "cursor/composer-2.5-fast",
      CURSOR_PROVIDER_DEBUG: "",
      CURSOR_PROVIDER_DEBUG_FILE: "",
    },
  })
  const output = `${result.stdout}${result.stderr}`
  expect(result.status, output).toBe(1)
  expect(output).toContain("EVAL_COMPACTION grader=rejected model=cursor/composer-2.5-fast")
  expect(output).not.toContain("not-a-real-key")
})

test("a missing grader fails the scenario", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(directory, name, {
        "summary.txt": keptSummary(),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "ok",
        "wire.json": wire,
      })
    }
    const result = score(directory)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain("decision=0/3")
    expect(result.stdout).toContain("result=failed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
