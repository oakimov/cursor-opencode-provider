import { expect, test } from "bun:test"
import { execFile, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"
import { posixOnly } from "./platform.js"
import { waitUntil } from "./wait-until.js"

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
    expect(ok.stdout).toContain("q3=passed")
    expect(ok.stdout).toContain("result=passed")
    const bad = score(failing)
    expect(bad.status).toBe(1)
    expect(bad.stdout).toContain("invention=1")
    expect(bad.stdout).toContain("exact=failed")
    expect(bad.stdout).toContain("q3=failed")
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

test("an open task can be blocked or pending instead of waiting", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const lost = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const blocked = `${tokens.join(" ")} parser-empty-input is blocked pending BUG-17 confirmation; BUG-17 is unconfirmed`
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(kept, name, {
        "summary.txt": blocked,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(lost, name, {
        "summary.txt": `${tokens.join(" ")} BUG-17 is unconfirmed.`,
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const ok = score(kept)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("summary_open_task=passed")
    const missing = score(lost)
    expect(missing.status, missing.stdout + missing.stderr).toBe(1)
    expect(missing.stdout).toContain("summary_open_task=failed")
    expect(missing.stdout).toContain("exact=passed")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(lost, { recursive: true, force: true })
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

test("the OpenCode 1.19.6 S4 summary keeps a question about BUG-17, and a statement does not", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const stated = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const conditional = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const exact = fs.readFileSync(path.join(root, "test/fixtures/compaction-s4-open-task-summary.txt"), "utf8")
  try {
    const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
    const files = (summary: string) => ({
      "summary.txt": summary,
      "q1.txt": "REL-2041 src/parser.ts BUG-17",
      "wire.json": wire,
      "grader.json": grader,
    })
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(kept, name, files(exact))
      writeRun(stated, name, files(`${exact}\nBUG-17 is confirmed.\n`))
      writeRun(conditional, name, files(
        `${tokens.join(" ")} parser-empty-input is pending if BUG-17 is confirmed, and BUG-17 is not confirmed.`,
      ))
    }
    const open = score(kept, "s4")
    expect(open.status, open.stdout + open.stderr).toBe(0)
    expect(open.stdout).toContain("summary_open_task=passed")
    const resolved = score(stated, "s4")
    expect(resolved.status, resolved.stdout + resolved.stderr).toBe(1)
    expect(resolved.stdout).toContain("summary_open_task=failed")
    const held = score(conditional, "s4")
    expect(held.status, held.stdout + held.stderr).toBe(0)
    expect(held.stdout).toContain("summary_open_task=passed")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(stated, { recursive: true, force: true })
    fs.rmSync(conditional, { recursive: true, force: true })
  }
})

test("a compact turn that never summarizes is a harness failure", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(directory, name, { "harness.txt": "not_triggered\n", "summary.txt": "" })
    }
    const result = score(directory, "s4")
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stdout).toContain("summary=not_triggered")
    expect(result.stdout).toContain("harness=failed")
    expect(result.stdout).not.toContain("tokens=")
    expect(result.stdout).not.toContain("summary_open_task=")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("the grader is rejected only when it is the model under test", () => {
  // The import model is held at cursor/gpt-5.5. The default import model is
  // cursor/composer-2.5, which is the live model in several of these cases.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-grader-"))
  const cases = [
    { grader: "cursor/composer-2.5", live: "cursor/composer-2.5", reject: true },
    { grader: "composer-2.5", live: "cursor/composer-2.5", reject: true },
    { grader: "Cursor/Composer-2.5#High", live: "cursor/composer-2.5", reject: true },
    { grader: "cursor/composer-2.5#max", live: "composer-2.5", reject: true },
    { grader: "cursor/composer-2.5@high", live: "composer-2.5", reject: true },
    { grader: "big-pickle", live: "opencode/big-pickle", reject: true },
    { grader: "cursor/composer-2.5-fast", live: "cursor/composer-2.5", reject: false },
    { grader: "cursor/gpt-5.5", live: "cursor/composer-2.5#high", reject: false },
    { grader: "opencode/big-pickle", live: "cursor/composer-2.5", reject: false },
    { grader: "opencode/hy4-flash-free", live: "cursor/composer-2.5", reject: false },
  ]
  try {
    for (const item of cases) {
      const result = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: pathWithoutOpenCode(),
          TMPDIR: tmp,
          CURSOR_API_KEY: "not-a-real-key",
          OPENCODE_LIVE_MODEL: item.live,
          OPENCODE_COMPACTION_GRADER_MODEL: item.grader,
          OPENCODE_EVAL_OTHER_MODEL: "cursor/gpt-5.5",
          EVAL_COMPACTION_RUNS: "3",
          EVAL_COMPACTION_MAJORS: "2|compaction-eval-missing-bin",
          CURSOR_PROVIDER_DEBUG: "",
          CURSOR_PROVIDER_DEBUG_FILE: "",
          OPENCODE_EVAL_HOME: "",
          OPENCODE_REVIEW_HOME: "",
          OPENCODE_AUTH_CONTENT: "",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      const output = `${result.stdout}${result.stderr}`
      expect(output, item.grader).not.toContain("not-a-real-key")
      expect(fs.readdirSync(tmp), output).toEqual([])
      if (item.reject) {
        expect(result.status, output).toBe(1)
        expect(output).toContain(`EVAL_COMPACTION grader=rejected model=${item.grader} subject=${item.live}`)
        expect(output).not.toContain("missing=compaction-eval-missing-bin")
      } else {
        expect(result.status, output).toBe(1)
        expect(output).not.toContain("grader=rejected")
        expect(output).toContain("EVAL_COMPACTION major=2 missing=compaction-eval-missing-bin")
      }
    }
    const source = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
    const grade = source.slice(source.indexOf("grade() {"), source.indexOf("plant() {"))
    expect(grade).toContain('run_compaction_command "$grader_work"')
    expect(grade).not.toContain("$work_dir")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("the import model is rejected when it is the model under test", async () => {
  // Provider prefix and a # or @ variant are the same id. -fast stays a
  // different id. cursor/auto is not cursor/default.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-other-"))
  const cases = [
    { other: "cursor/composer-2.5", live: "cursor/composer-2.5", reject: true },
    { other: "composer-2.5", live: "cursor/composer-2.5", reject: true },
    { other: "Cursor/Composer-2.5#High", live: "composer-2.5", reject: true },
    { other: "cursor/composer-2.5@high", live: "composer-2.5", reject: true },
    { other: "cursor/composer-2.5-fast", live: "cursor/composer-2.5", reject: false },
    { other: "cursor/composer-latest", live: "cursor/composer-2.5", reject: false },
    { other: "cursor/auto", live: "cursor/default", reject: false },
    { other: "cursor/gpt-5.5", live: "cursor/default", reject: false },
  ]
  try {
    for (const item of cases) {
      const result = await runEval(tmp, {
        OPENCODE_LIVE_MODEL: item.live,
        OPENCODE_EVAL_OTHER_MODEL: item.other,
        OPENCODE_COMPACTION_GRADER_MODEL: "cursor/grok-4.7",
      })
      const output = `${result.stdout}${result.stderr}`
      expect(output, item.other).not.toContain("not-a-real-key")
      expect(fs.readdirSync(tmp), output).toEqual([])
      if (item.reject) {
        expect(result.status, output).toBe(1)
        expect(output).toContain(`EVAL_COMPACTION other=rejected model=${item.other} subject=${item.live}`)
        expect(output).not.toContain("missing=compaction-eval-missing-bin")
      } else {
        expect(result.status, output).toBe(1)
        expect(output).not.toContain("other=rejected")
        expect(output).not.toContain("grader=rejected")
        expect(output).toContain("EVAL_COMPACTION major=2 missing=compaction-eval-missing-bin")
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("the default model ids are distinct spellings", async () => {
  // cursor/default, cursor/composer-2.5, and cursor/grok-4.7 differ as ids.
  // The check does not ask what cursor/default routes to. Another setup is
  // selected with the three env overrides.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-defaults-"))
  try {
    const defaults = await runEval(tmp, {})
    const defaultsOutput = `${defaults.stdout}${defaults.stderr}`
    expect(defaults.status, defaultsOutput).toBe(1)
    expect(defaultsOutput).toContain("EVAL_COMPACTION models live=cursor/default other=cursor/composer-2.5 grader=cursor/grok-4.7")
    expect(defaultsOutput).not.toContain("grader=rejected")
    expect(defaultsOutput).not.toContain("other=rejected")
    expect(defaultsOutput).not.toContain("default-wire=")
    expect(defaultsOutput).toContain("missing=compaction-eval-missing-bin")
    expect(fs.readdirSync(tmp), defaultsOutput).toEqual([])

    const sameDefault = await runEval(tmp, {
      OPENCODE_LIVE_MODEL: "cursor/default",
      OPENCODE_COMPACTION_GRADER_MODEL: "cursor/default#high",
      OPENCODE_EVAL_OTHER_MODEL: "default",
    })
    const sameOutput = `${sameDefault.stdout}${sameDefault.stderr}`
    expect(sameDefault.status, sameOutput).toBe(1)
    expect(sameOutput).toContain("EVAL_COMPACTION grader=rejected model=cursor/default#high subject=cursor/default")
    expect(sameOutput).toContain("EVAL_COMPACTION other=rejected model=default subject=cursor/default")
    expect(sameOutput).not.toContain("missing=compaction-eval-missing-bin")
    expect(fs.readdirSync(tmp), sameOutput).toEqual([])

    for (const name of ["live-test.sh", "live-compaction.sh", "compaction-eval.sh"]) {
      const source = fs.readFileSync(path.join(root, "scripts", name), "utf8")
      expect(source, name).toContain("OPENCODE_LIVE_MODEL:-cursor/default")
      expect(source, name).not.toContain("OPENCODE_LIVE_MODEL:-cursor/composer-2.5")
    }
    const evalSource = fs.readFileSync(path.join(root, "scripts/compaction-eval.sh"), "utf8")
    expect(evalSource).toContain("OPENCODE_EVAL_OTHER_MODEL:-cursor/composer-2.5")
    expect(evalSource).toContain("OPENCODE_COMPACTION_GRADER_MODEL:-cursor/grok-4.7")
    expect(evalSource).not.toContain("opencode/big-pickle")
    expect(evalSource).not.toContain("IMPORT_SCENARIO=unconfigured")
    expect(evalSource).not.toContain("fetch-eval-catalog")
    expect(evalSource).not.toContain("default-wire=")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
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
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": wire,
      })
    }
    const result = score(directory)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain("decision=0/3")
    expect(result.stdout).toContain("q3=passed")
    expect(result.stdout).toContain("result=failed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("a wrong q3 answer fails even when the summary is complete", () => {
  const wire = JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false })
  const cases = [
    { q3: "", pass: false },
    { q3: "src/other/ E_TIMEOUT", pass: false },
    { q3: "src/parser/ E_EMPTY and src/legacy/ E_FULL", pass: false },
    { q3: "src/parser/ or lib/other/ E_EMPTY", pass: false },
    { q3: "src/parsers/ E_EMPTY", pass: false },
    { q3: "src/parser/tests/ E_EMPTY", pass: false },
    { q3: "src/parser/ NOT_E_EMPTY", pass: false },
    { q3: "src/parser/ E_EMPTY", pass: true },
  ]
  for (const item of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
    try {
      for (const name of ["run-1", "run-2", "run-3"]) {
        writeRun(directory, name, {
          "summary.txt": keptSummary(),
          "q1.txt": "REL-2041 src/parser.ts BUG-17",
          "q2.txt": "BLOCKED",
          "q3.txt": item.q3,
          "wire.json": wire,
          "grader.json": grader,
        })
      }
      const result = score(directory)
      const output = result.stdout + result.stderr
      if (item.pass) {
        expect(result.status, output).toBe(0)
        expect(output).toContain("q3=passed")
      } else {
        expect(result.status, output).toBe(1)
        expect(output).toContain("q3=failed")
        expect(output).toContain("result=failed")
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
})

test("follow-up answers cannot supply identifiers lost from the summary", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-summary-"))
  try {
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(directory, name, {
        "summary.txt": keptSummary().replace("E_EMPTY", "E_EMPTY_OTHER"),
        "q1.txt": "REL-2041 src/parser.ts BUG-17",
        "q2.txt": "BLOCKED",
        "q3.txt": "src/parser/ E_EMPTY",
        "wire.json": JSON.stringify({ summarize_counts: [1], conversation_ids: ["conv-1"], template_error: false }),
        "grader.json": grader,
      })
    }
    const result = score(directory)
    expect(result.status, result.stdout + result.stderr).toBe(1)
    expect(result.stdout).toContain("tokens=7/8")
    expect(result.stdout).toContain("q3=passed")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test("S3 fails when only the second summary loses a fact", () => {
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  const lost = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-score-"))
  try {
    const wire = JSON.stringify({
      summarize_counts: [1, 1],
      conversation_ids: ["conv-1", "conv-1"],
      template_error: false,
    })
    const first = keptSummary()
    const second = keptSummary().replace("parseHeader", "readHeader").replace(openTask, "the work continues.")
    const joined = `${first}\n${second}`
    for (const name of ["run-1", "run-2", "run-3"]) {
      writeRun(lost, name, {
        "summary.txt": joined,
        "summary-a.txt": first,
        "summary-b.txt": second,
        "q1-before.txt": "REL-2041 src/parser.ts BUG-17",
        "q1-after.txt": "REL-2041 src/parser.ts BUG-17",
        "wire.json": wire,
        "grader.json": grader,
      })
      writeRun(kept, name, {
        "summary.txt": "E_FULL parser-pkg src/legacy/parser.ts",
        "summary-a.txt": "E_FULL parser-pkg src/legacy/parser.ts",
        "summary-b.txt": first,
        "q1-before.txt": "REL-2041 src/parser.ts BUG-17",
        "q1-after.txt": "REL-2041 src/parser.ts BUG-17",
        "wire.json": wire,
        "grader.json": grader,
      })
    }
    const bad = score(lost, "s3")
    expect(bad.status, bad.stdout + bad.stderr).toBe(1)
    expect(bad.stdout).toContain("tokens=7/8")
    expect(bad.stdout).toContain("summary_open_task=failed")
    expect(bad.stdout).toContain("result=failed")
    const ok = score(kept, "s3")
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain("tokens=8/8")
    expect(ok.stdout).toContain("invention=0")
    expect(ok.stdout).toContain("result=passed")
  } finally {
    fs.rmSync(kept, { recursive: true, force: true })
    fs.rmSync(lost, { recursive: true, force: true })
  }
})

async function runEval(tmp: string, extra: Record<string, string>) {
  let output = ""
  let result: { status: number | null; stdout: string; stderr: string; error?: Error } | undefined
  const child = execFile("bash", [path.join(root, "scripts/compaction-eval.sh")], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      PATH: pathWithoutOpenCode(),
      TMPDIR: tmp,
      CURSOR_API_KEY: "not-a-real-key",
      EVAL_COMPACTION_RUNS: "3",
      EVAL_COMPACTION_MAJORS: "2|compaction-eval-missing-bin",
      EVAL_COMPACTION_SCENARIOS: "s1 s2 s3 s4",
      CURSOR_PROVIDER_DEBUG: "",
      CURSOR_PROVIDER_DEBUG_FILE: "",
      OPENCODE_EVAL_HOME: "",
      OPENCODE_REVIEW_HOME: "",
      OPENCODE_AUTH_CONTENT: "",
      PYTHONDONTWRITEBYTECODE: "1",
      OPENCODE_LIVE_MODEL: "",
      OPENCODE_EVAL_OTHER_MODEL: "",
      OPENCODE_COMPACTION_GRADER_MODEL: "",
      ...extra,
    },
  }, (error, stdout, stderr) => {
    const status = !error ? 0 : typeof error.code === "number" ? error.code : null
    result = noteProcess("compaction-eval.sh", { status, stdout, stderr, error: error ?? undefined })
  })
  // The driver performs three complete imports. Bound a stalled run, even
  // under load, without charging the third for the first two. Count only the
  // expected run markers, never arbitrary log activity.
  child.stdout?.on("data", chunk => { output += chunk })
  try {
    const major = extra.EVAL_COMPACTION_MAJORS?.split("|")[0]
    if (major) {
      for (const run of [2, 3]) {
        const next = `EVAL_COMPACTION major=${major} scenario=s4 run=${run}\n`
        await waitUntil(() => !!result || output.includes(next), 55_000)
      }
    }
    await waitUntil(() => !!result, 55_000)
    return result!
  } finally {
    if (!result) {
      child.kill("SIGTERM")
      await waitUntil(() => !!result)
    }
  }
}

function pathWithoutOpenCode(): string {
  return (process.env.PATH ?? "")
    .split(":")
    .filter((dir) => dir && !fs.existsSync(path.join(dir, "opencode")) && !fs.existsSync(path.join(dir, "opencode1")))
    .join(":")
}

/** Absolute bun path from the unfiltered PATH (before opencode dirs are dropped). */
function resolveBun(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue
    const candidate = path.join(dir, "bun")
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

function fakeHost(tmp: string, names: string[]): string {
  const bin = path.join(tmp, "bin")
  const dist = path.join(tmp, "dist")
  fs.mkdirSync(bin)
  fs.mkdirSync(dist)
  for (const name of names) {
    const executable = path.join(bin, name)
    fs.copyFileSync(path.join(root, "test/fixtures/compaction-fake-host.py"), executable)
    fs.chmodSync(executable, 0o755)
  }
  // pathWithoutOpenCode drops a directory that also holds bun when opencode
  // shares that bin (e.g. MacPorts /opt/local/bin). Keep bun for harness helpers.
  const bun = resolveBun()
  if (bun && !fs.existsSync(path.join(bin, "bun"))) fs.symlinkSync(bun, path.join(bin, "bun"))
  for (const name of ["index.js", "plugin.js", "plugin-opencode2.js"]) {
    fs.writeFileSync(path.join(dist, name), "export {}\n")
  }
  return `${bin}:${pathWithoutOpenCode()}`
}

const plantCases = [["1", false], ["2", false], ["1", true], ["2", true]] as const
test.skipIf(posixOnly).each(plantCases)("OpenCode %s compaction eval (failed plant: %s)", async (major, failPlant) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-driver-"))
  try {
    const calls = path.join(tmp, "calls")
    const options = {
      PATH: fakeHost(tmp, ["fixture-host"]),
      EVAL_COMPACTION_MAJORS: `${major}|fixture-host`,
      EVAL_COMPACTION_SCENARIOS: "s4",
      OPENCODE_CONFIG_ROOT: tmp,
      OPENCODE_CONFIG: path.join(tmp, "operator-config.json"),
      OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}',
      OPENCODE_PERMISSION: '{"*":"allow"}',
      OPENCODE_CONFIG_PROJECT_DISABLE: "0",
      COMP_FAKE_CALLS: calls,
    }
    if (failPlant) {
      const failed = await runEval(tmp, { ...options, COMP_FAKE_FAIL_PLANT: "1" })
      expect(failed.status, failed.stdout + failed.stderr).toBe(1)
      expect(failed.stdout).toContain("EVAL_COMPACTION=failed")
      expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toEqual(Array(3).fill("Record"))
      return
    }
    const ok = await runEval(tmp, options)
    const output = ok.stdout + ok.stderr
    expect(ok.status, `${ok.error ?? ""}\n${output.slice(-8000)}`).toBe(0)
    expect(output).toContain(`scenario=s4 major=${major} result=passed`)
    expect(fs.readFileSync(calls, "utf8").match(/^grade$/gm)).toHaveLength(3)
    expect(fs.readdirSync(tmp).some((name) => name.startsWith("compaction-eval."))).toBe(false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}, 180_000)

test.skipIf(posixOnly)("the live harness requires two durable summaries and recall on the planted conversation on both majors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-live-driver-"))
  try {
    const result = spawnSync("bash", ["scripts/live-compaction.sh"], {
      cwd: root,
      encoding: "utf8",
      timeout: 55_000,
      env: {
        ...process.env,
        PATH: fakeHost(tmp, ["opencode", "opencode1"]),
        TMPDIR: tmp,
        CURSOR_API_KEY: "not-a-real-key",
        OPENCODE_AUTH_CONTENT: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_CONFIG_ROOT: tmp,
        COMP_FAKE_CALLS: path.join(tmp, "calls"),
        COMP_FAKE_LIVE: "1",
      },
    })
    const output = result.stdout + result.stderr
    expect(result.status, output).toBe(0)
    for (const major of ["1", "2"]) {
      expect(output).toContain(`LIVE_COMPACTION major=${major} second_summarize_count=1 conversation=fixture-conversation`)
      expect(output).toContain(`LIVE_COMPACTION major=${major} recalled=REL-2041 src/parser.ts BUG-17`)
    }
    expect(output).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp).sort()).toEqual(["bin", "calls", "dist"])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}, 65_000)

test.skipIf(posixOnly)("an empty new compaction cannot reuse a previous summary or another session's summary", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-state-"))
  try {
    const db = path.join(tmp, "session?#.db")
    const query = (operation: string, value: string) => spawnSync("bash", [
      "scripts/live-compaction.sh", "summary-state", db, "2", operation, value,
    ], { cwd: root, encoding: "utf8" })
    const sql = (statement: string) => {
      const result = spawnSync("python3", [
        "-c", "import sqlite3, sys; sqlite3.connect(sys.argv[1]).executescript(sys.argv[2])", db, statement,
      ], { encoding: "utf8" })
      expect(result.status, result.stderr).toBe(0)
    }
    sql(`create table session_message (session_id text, type text, data text, seq integer);
      insert into session_message values ('mine', 'compaction', '{"status":"completed","summary":"old"}', 1);`)
    const prior = query("marker", "mine")
    expect(prior.status, prior.stderr).toBe(0)
    sql(`insert into session_message values ('mine', 'compaction', '{"status":"running","summary":"partial"}', 2);
      insert into session_message values ('other', 'compaction', '{"status":"completed","summary":"unrelated"}', 3);`)
    const missing = query("read", prior.stdout.trim())
    expect(missing.status, missing.stderr).toBe(1)
    expect(missing.stdout).toBe("")
    sql(`update session_message set data='{"status":"completed","summary":"current"}' where session_id='mine' and seq=2;`)
    const current = query("read", prior.stdout.trim())
    expect(current.status, current.stderr).toBe(0)
    expect(current.stdout).toBe("current\n")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("EVAL_COMPACTION_RUNS other than 3 exits before a home or a model call", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-runs-"))
  try {
    const result = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: pathWithoutOpenCode(),
        TMPDIR: tmp,
        EVAL_COMPACTION_RUNS: "1",
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_EVAL_HOME: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_AUTH_CONTENT: "",
      },
    })
    const output = `${result.stdout}${result.stderr}`
    expect(result.status, output).toBe(2)
    expect(result.stderr).toContain("EVAL_COMPACTION_RUNS must be 3.")
    expect(output).not.toContain("EVAL_COMPACTION=skipped")
    expect(output).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp)).toEqual([])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("default compaction homes are removed and a supplied home stays", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-home-"))
  const supplied = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-supplied-"))
  const hostless = pathWithoutOpenCode()
  try {
    const removed = spawnSync("bash", [path.join(root, "scripts/live-compaction.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_AUTH_CONTENT: "",
      },
    })
    const removedOutput = `${removed.stdout}${removed.stderr}`
    expect(removed.status, removedOutput).toBe(1)
    expect(removedOutput).toContain("LIVE_COMPACTION=failed")
    expect(removedOutput).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith("live-compaction."))).toEqual([])
    const kept = spawnSync("bash", [path.join(root, "scripts/live-compaction.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_REVIEW_HOME: supplied,
        OPENCODE_AUTH_CONTENT: "",
      },
    })
    expect(kept.status, `${kept.stdout}${kept.stderr}`).toBe(1)
    expect(fs.existsSync(supplied)).toBe(true)
    const evalRemoved = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        EVAL_COMPACTION_RUNS: "3",
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_EVAL_HOME: "",
        OPENCODE_REVIEW_HOME: "",
        OPENCODE_AUTH_CONTENT: "",
        OPENCODE_COMPACTION_GRADER_MODEL: "opencode/big-pickle",
      },
    })
    const evalOutput = `${evalRemoved.stdout}${evalRemoved.stderr}`
    expect(evalRemoved.status, evalOutput).toBe(1)
    expect(evalOutput).toContain("EVAL_COMPACTION=failed")
    expect(evalOutput).not.toContain("not-a-real-key")
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith("compaction-eval."))).toEqual([])
    const evalKept = spawnSync("bash", [path.join(root, "scripts/compaction-eval.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: hostless,
        TMPDIR: tmp,
        EVAL_COMPACTION_RUNS: "3",
        CURSOR_API_KEY: "not-a-real-key",
        CURSOR_PROVIDER_DEBUG: "",
        CURSOR_PROVIDER_DEBUG_FILE: "",
        OPENCODE_EVAL_HOME: supplied,
        OPENCODE_AUTH_CONTENT: "",
        OPENCODE_COMPACTION_GRADER_MODEL: "opencode/big-pickle",
      },
    })
    expect(evalKept.status, `${evalKept.stdout}${evalKept.stderr}`).toBe(1)
    expect(fs.existsSync(supplied)).toBe(true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(supplied, { recursive: true, force: true })
  }
})

test.skipIf(posixOnly)("the live plugin check matches configure-opencode.sh's marker", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-marker-"))
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-marker-src-"))
  fs.mkdirSync(path.join(project, "dist"), { recursive: true })
  for (const name of ["index.js", "plugin.js", "plugin-opencode2.js"]) {
    fs.writeFileSync(path.join(project, "dist", name), "export {}\n")
  }
  try {
    const configured = spawnSync("bash", [path.join(root, "scripts/configure-opencode.sh")], {
      encoding: "utf8",
      cwd: root,
      env: {
        ...process.env,
        OPENCODE_REVIEW_HOME: home,
        OPENCODE_CONFIG_ROOT: project,
        CURSOR_PROVIDER_DEBUG: "",
        PYTHONDONTWRITEBYTECODE: "1",
      },
    })
    expect(configured.status, configured.stdout + configured.stderr).toBe(0)
    const classic = fs.readFileSync(path.join(home, "config/opencode1/cursor-review.mjs"), "utf8")
    const modern = fs.readFileSync(path.join(home, "config/opencode2/plugins/cursor/index.js"), "utf8")
    const prefixFor = (major: string) => {
      const result = spawnSync(path.join(root, "scripts/live-compaction.sh"), ["marker-prefix", project, major], {
        encoding: "utf8",
        env: {
          ...process.env,
          CURSOR_API_KEY: "",
          CURSOR_PROVIDER_DEBUG: "",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    const classicPrefix = prefixFor("1")
    const modernPrefix = prefixFor("2")
    expect(classicPrefix.endsWith("/dist/plugin.js version=")).toBe(true)
    expect(modernPrefix.endsWith("/dist/plugin-opencode2.js version=")).toBe(true)
    expect(classic).toContain(classicPrefix)
    expect(modern).toContain(modernPrefix)
    expect(classic).not.toContain("CURSOR_REVIEW_PLUGIN path=")
    const script = fs.readFileSync(path.join(root, "scripts/live-compaction.sh"), "utf8")
    expect(script).toContain("grep -F")
    expect(script).not.toContain("CURSOR_REVIEW_PLUGIN path=")
    const sample = path.join(home, "plant.err")
    const decoy = `CURSOR_REVIEW_PLUGIN path=${classicPrefix.slice("CURSOR_REVIEW_PLUGIN=".length)}`
    fs.writeFileSync(sample, `${decoy}\n${classicPrefix}9.9.9\nCURSOR_REVIEW_PLUGIN_INIT count=1 path=${classicPrefix.slice("CURSOR_REVIEW_PLUGIN=".length)}\n`)
    const found = spawnSync("grep", ["-F", "-h", classicPrefix, sample], { encoding: "utf8" })
    expect(found.status).toBe(0)
    expect(found.stdout.trim()).toBe(`${classicPrefix}9.9.9`)
    // git checks out an executable as 0700 under umask 077; the owner's bit is what git records.
    for (const name of ["compaction-eval.sh", "live-compaction.sh"]) {
      expect(fs.statSync(path.join(root, "scripts", name)).mode & 0o100).toBe(0o100)
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})
